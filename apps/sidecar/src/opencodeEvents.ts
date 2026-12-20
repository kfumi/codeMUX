import { createHash } from 'node:crypto';
import type { RuntimeEventContext } from './types.js';
import { toCodeMuxStreamEvent } from './codeMuxProtocol.js';
import { DEBUG_OPENCODE_EVENTS } from './writeLog.js';
import {
  type AssistantContentBlock,
} from './runtimeEvents.js';

export type CodeMuxEvent = Record<string, unknown>;

export type StreamingPartState = {
  kind: 'text' | 'thinking';
  index: number;
  started: boolean;
  messageId?: string;
  /** Text streamed through delta events so far (may still be growing). */
  streamedText?: string;
  /** Text already committed into an assistant_message envelope for this part. */
  envelopeEmittedText?: string;
  /** Synthetic provider_message_id of a provisional envelope that the final envelope supersedes. */
  provisionalEnvelopeId?: string;
};

export type OpenCodeTurnUsage = {
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number;
  reasoning_output_tokens: number;
};

export interface OpenCodeEventContext extends RuntimeEventContext {
  durationMs?: number;
  seenEventIds?: ReadonlySet<string>;
  seenPayloadKeys?: ReadonlySet<string>;
  terminalSessionIds?: ReadonlySet<string>;
  terminalToolIds?: ReadonlySet<string>;
  compactionBoundarySessionIds?: Set<string>;
  /** Assistant messages that carry OpenCode compaction summaries (must not render). */
  compactionSummaryMessageIds?: ReadonlySet<string>;
  /** While OpenCode generates a compaction summary, suppress new assistant stream output. */
  compactionSummaryInFlight?: boolean;
  /** Assistant message ids that existed before compaction started. */
  assistantMessageIdsBeforeCompaction?: ReadonlySet<string>;
  turnId?: number;
  assistantMessageIds?: ReadonlySet<string>;
  userMessageIds?: ReadonlySet<string>;
  eventIdFactory: () => string;
  streamingParts?: Map<string, StreamingPartState>;
  /** OpenCode 2.x `session.tool.input.started` 携带工具名，后续 `session.tool.called` 仅带 id 与 input。 */
  toolNamesById?: Map<string, string>;
  /** Latest token usage snapshot reported by 2.x `session.step.ended` / `session.usage.updated`. */
  latestUsage?: { current: OpenCodeTurnUsage | null };
}

export function getOpenCodeEventIdentity(event: unknown, turnId = 0): string | undefined {
  const record = asRecord(event);
  const explicitId = [
    record?.id,
    record?.eventId,
    record?.event_id,
  ].find((value): value is string => typeof value === 'string' && value.length > 0);
  const type = typeof record?.type === 'string' ? record.type : 'unknown';
  const sessionId = getOpenCodeEventSessionId(event);
  if (explicitId) {
    return `${type}:${sessionId ?? 'session'}:id:${explicitId}`;
  }
  if (sessionId && isTerminalSessionEvent(type)) {
    return `${type}:${sessionId}:turn:${turnId}`;
  }
  return undefined;
}

export function getOpenCodePayloadKey(event: unknown): string {
  const record = asRecord(event);
  const data = asRecord(record?.data);
  const type = typeof record?.type === 'string' ? record.type : 'unknown';
  const sessionId = getOpenCodeEventSessionId(event) ?? '';
  const identifiers = [
    readString(data?.id),
    readString(data?.assistantMessageID),
    readString(data?.messageID),
  ].filter((value): value is string => value !== undefined);
  const canonical = Buffer.from(stableStringify(event), 'utf8');
  const fingerprint = createHash('sha256').update(canonical).digest('hex');
  return `${type}:session:${sessionId}:ids:${identifiers.join('|')}:payload_sha256:${fingerprint}`;
}

export function getOpenCodeEventSessionId(event: unknown): string | undefined {
  const record = asRecord(event);
  const data = asRecord(record?.data);
  const form = asRecord(data?.form);
  return readString(data?.sessionID)
    ?? readString(form?.sessionID);
}

export function getOpenCodeToolId(event: unknown): string | undefined {
  const record = asRecord(event);
  const type = typeof record?.type === 'string' ? record.type : '';
  if (type.startsWith('session.tool.')) {
    const data = asRecord(record?.data);
    return readString(data?.id);
  }
  return undefined;
}

export function getOpenCodeToolStatus(event: unknown): string | undefined {
  const record = asRecord(event);
  const type = typeof record?.type === 'string' ? record.type : '';
  if (type === 'session.tool.input.started' || type === 'session.tool.called' || type === 'session.tool.progress') {
    return 'running';
  }
  if (type === 'session.tool.success') {
    return 'completed';
  }
  if (type === 'session.tool.failed') {
    return 'error';
  }
  return undefined;
}

/**
 * OpenCode permission.asked keeps useful approval details beside metadata.
 * Keep those fields when projecting the event to the frontend permission model.
 */
export function getOpenCodePermissionMetadata(
  properties: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const metadata = asRecord(properties?.metadata);
  const patterns = readArray(properties?.patterns);
  const always = readArray(properties?.always);
  const resources = readArray(properties?.resources);
  const save = readArray(properties?.save);
  const tool = asRecord(properties?.tool);
  const source = asRecord(properties?.source);
  const normalized: Record<string, unknown> = { ...(metadata ?? {}) };

  if (normalized.patterns === undefined && patterns) normalized.patterns = patterns;
  if (normalized.always === undefined && always) normalized.always = always;
  if (normalized.resources === undefined && resources) normalized.resources = resources;
  if (normalized.save === undefined && save) normalized.save = save;
  if (normalized.tool === undefined && tool) normalized.tool = tool;
  if (normalized.source === undefined && source) normalized.source = source;

  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export function toCodeMuxEvent(event: unknown, context: OpenCodeEventContext): CodeMuxEvent[] {
  const identity = getOpenCodeEventIdentity(event, context.turnId);
  const payloadKey = identity ? undefined : getOpenCodePayloadKey(event);
  if ((identity && context.seenEventIds?.has(identity)) || (payloadKey && context.seenPayloadKeys?.has(payloadKey))) return [];

  const record = asRecord(event);
  const type = typeof record?.type === 'string' ? record.type : 'unknown';
  if (type === 'server.heartbeat') return [];
  const data = asRecord(record?.data) ?? {};
  const eventSessionId = getOpenCodeEventSessionId(event);
  const sessionId = eventSessionId;
  if (isTerminalSessionEvent(type) && sessionId && context.terminalSessionIds?.has(sessionId)) return [];

  if (DEBUG_OPENCODE_EVENTS) {
    const allData = Object.keys(data).length > 0 ? (() => { try { return JSON.stringify(data).slice(0, 1500) } catch { return String(data) } })() : '(no data)';
    process.stderr.write(`[opencode-debug] toCodeMuxEvent type=${type} sessionId=${sessionId ?? 'null'} data=${allData}\n`);
  }

  const events: CodeMuxEvent[] = [];
  if (isOpenCodeSessionScopedEvent(type) && !eventSessionId) {
    events.push(buildEnvelope({ type: 'diagnostic', subtype: 'missing_session_id', event_type: type }, context, undefined));
    return events.map((output, index) => ({ ...output, sequence: context.sequence + index }));
  }
  switch (type) {
    // ── OpenCode 2.x 类型化流式与生命周期事件 ─────────────────────────────
    case 'session.reasoning.started':
    case 'session.text.started': {
      const kind = type === 'session.reasoning.started' ? 'thinking' : 'text';
      const messageId = readString(data.assistantMessageID);
      const ordinal = readNumber(data.ordinal) ?? 0;
      if (shouldSuppressCompactionSummaryStream(context, messageId)) break;
      const partKey = `${messageId ?? 'msg'}:${kind}:${ordinal}`;
      if (context.streamingParts && !context.streamingParts.has(partKey)) {
        const index = context.streamingParts.size;
        context.streamingParts.set(partKey, {
          kind,
          index,
          started: false,
          ...(messageId ? { messageId } : {}),
        });
      }
      break;
    }
    case 'session.reasoning.delta':
    case 'session.text.delta': {
      const kind = type === 'session.reasoning.delta' ? 'thinking' : 'text';
      const messageId = readString(data.assistantMessageID);
      const ordinal = readNumber(data.ordinal) ?? 0;
      const delta = readString(data.delta);
      if (shouldSuppressCompactionSummaryStream(context, messageId) || !delta || !context.streamingParts) break;
      const partKey = `${messageId ?? 'msg'}:${kind}:${ordinal}`;
      let partState = context.streamingParts.get(partKey);
      if (!partState) {
        partState = {
          kind,
          index: context.streamingParts.size,
          started: false,
          ...(messageId ? { messageId } : {}),
        };
        context.streamingParts.set(partKey, partState);
      }
      if (!partState.started) {
        partState.started = true;
        events.push(buildStreamEvent(context.sessionId, {
          type: 'content_block_start',
          index: partState.index,
          content_block: kind === 'thinking'
            ? { type: 'thinking', thinking: '' }
            : { type: 'text', text: '' },
        }));
      }
      partState.streamedText = (partState.streamedText ?? '') + delta;
      events.push(buildStreamEvent(context.sessionId, {
        type: 'content_block_delta',
        index: partState.index,
        delta: kind === 'thinking'
          ? { type: 'thinking_delta', thinking: delta }
          : { type: 'text_delta', text: delta },
      }));
      break;
    }
    case 'session.reasoning.ended':
    case 'session.text.ended': {
      const kind = type === 'session.reasoning.ended' ? 'thinking' : 'text';
      const messageId = readString(data.assistantMessageID) ?? '';
      const ordinal = readNumber(data.ordinal) ?? 0;
      if (shouldSuppressCompactionSummaryStream(context, messageId || undefined)) break;
      const partKey = `${messageId || 'msg'}:${kind}:${ordinal}`;
      const partState = context.streamingParts?.get(partKey);
      if (partState?.started) {
        events.push(buildStreamEvent(context.sessionId, { type: 'content_block_stop', index: partState.index }));
      }
      const text = readString(data.text) ?? partState?.streamedText ?? '';
      finalizeStreamedPart(context, sessionId, partState, messageId, kind, text, events);
      break;
    }
    case 'session.tool.input.started': {
      const callId = readString(data.id);
      const name = readString(data.name);
      if (callId && name) {
        context.toolNamesById?.set(callId, name);
      }
      break;
    }
    case 'session.tool.called': {
      const messageId = readString(data.assistantMessageID);
      flushUnfinalizedStreamedParts(context, sessionId, messageId, events);
      const callId = readString(data.id) ?? 'unknown-tool';
      if (context.terminalToolIds?.has(callId)) break;
      const toolName = readString(data.name) ?? context.toolNamesById?.get(callId) ?? 'unknown';
      const isQuestionTool = toolName === 'question'
        || toolName === 'request_user_input'
        || toolName === 'AskUserQuestion'
        || toolName === 'askUserQuestion'
        || toolName === 'ask_user_question'
        || toolName === 'form';
      if (isQuestionTool) break;
      events.push(buildToolStartedEvent(context, callId, toolName, asRecord(data.input) ?? {}));
      break;
    }
    case 'session.tool.success':
    case 'session.tool.failed': {
      const callId = readString(data.id) ?? 'unknown-tool';
      if (context.terminalToolIds?.has(callId)) break;
      const isError = type === 'session.tool.failed';
      const contentText = formatV2ToolResultContent(data.content, isError ? data.error : undefined);
      events.push(buildToolFinishedEvent(context, callId, contentText, isError));
      break;
    }
    case 'session.compaction.started':
      events.push(buildEnvelope({
        type: 'system_event',
        subtype: 'status',
        status: 'compacting',
      }, context, sessionId));
      break;
    case 'session.compaction.ended': {
      if (sessionId && context.compactionBoundarySessionIds?.has(sessionId)) break;
      if (sessionId) context.compactionBoundarySessionIds?.add(sessionId);
      const usage = context.latestUsage?.current;
      const preTokens = usage ? usage.input_tokens + usage.cached_input_tokens : 0;
      events.push(buildEnvelope({
        type: 'system_event',
        subtype: 'compact_boundary',
        content: 'Conversation compacted',
        compact_metadata: {
          trigger: readString(data.reason) === 'auto' ? 'auto' : 'manual',
          pre_tokens: preTokens,
        },
      }, context, sessionId));
      break;
    }
    case 'session.compaction.failed':
      events.push(buildEnvelope({
        type: 'system_event',
        subtype: 'compact_failed',
        status: 'compact_failed',
      }, context, sessionId));
      break;
    case 'session.execution.succeeded':
      events.push(buildTurnFinishedEvent(context, 'completed', sessionId));
      break;
    case 'session.execution.failed': {
      const error = data.error ?? data;
      const outcome = isInterruptedError(error) ? 'interrupted' : 'failed';
      const errorText = errorMessage(error);
      const isTimeout = isTimeoutError(error);
      const isProviderQuota = isProviderQuotaError(error);
      events.push(buildTurnErrorEvent(context, isTimeout ? 'timeout' : isProviderQuota ? 'provider_quota' : outcome, errorText, sessionId));
      events.push(buildTurnFinishedEvent(context, outcome, sessionId, errorText));
      break;
    }
    case 'session.execution.interrupted':
      events.push(buildTurnFinishedEvent(context, 'interrupted', sessionId, 'OpenCode session interrupted by user'));
      break;
    case 'session.retry.scheduled': {
      const errorText = errorMessage(data.error ?? data);
      events.push(buildEnvelope({
        type: 'system_event',
        subtype: 'api_retry',
        attempt: readNumber(data.attempt) ?? 0,
        max_retries: readNumber(data.maxRetries) ?? 5,
        error: errorText,
      }, context, sessionId));
      break;
    }
    case 'session.step.ended':
    case 'session.usage.updated': {
      const parsedUsage = parseOpenCodeV2Usage(data.tokens);
      if (parsedUsage && context.latestUsage) {
        context.latestUsage.current = parsedUsage;
      }
      break;
    }
    case 'session.status': {
      const status = asRecord(data.status);
      const statusType = readString(status?.type) ?? 'unknown';
      if (statusType === 'retry') {
        const retryDelayMs = status!.next ? Math.max(0, Number(status!.next) - Date.now()) : undefined;
        events.push(buildEnvelope({
          type: 'system_event',
          subtype: 'api_retry',
          attempt: Number(status!.attempt) || 0,
          max_retries: Number(status!.max_retries) || 5,
          ...(retryDelayMs !== undefined ? { retry_delay_ms: retryDelayMs } : {}),
          error_status: Number(status!.error_status) || 429,
          error: String(status!.message ?? 'Rate limit exceeded'),
        }, context, sessionId));
      } else {
        events.push(buildEnvelope({ type: 'system_event', subtype: statusType, status: statusType }, context, sessionId));
      }
      break;
    }
    case 'session.idle':
      events.push(buildTurnFinishedEvent(context, 'completed', sessionId));
      break;
    case 'permission.asked': {
      const permissionType = readString(data.action) ?? readString(data.type) ?? readString(data.permission) ?? 'unknown';
      const metadata = getOpenCodePermissionMetadata(data);
      events.push(buildEnvelope({
        type: 'permission_requested',
        request_id: readString(data.id) ?? `permission-${context.sequence}`,
        permission_id: readString(data.id),
        permission_type: permissionType,
        description: readString(data.message) ?? readString(data.title) ?? permissionType,
        ...(metadata ? { metadata } : {}),
        event_id: context.eventIdFactory(),
      }, context, sessionId));
      break;
    }
    case 'server.connected':
      events.push(buildEnvelope({ type: 'system_event', subtype: 'connected', status: 'connected' }, context, sessionId));
      break;
    case 'server.disconnected':
    case 'server.error':
    case 'disconnect':
    case 'connection.error': {
      const error = record?.error ?? data.error ?? record;
      const errorText = errorMessage(error);
      events.push(buildTurnErrorEvent(context, 'disconnected', errorText, sessionId));
      events.push(buildTurnFinishedEvent(context, 'failed', sessionId, errorText));
      break;
    }
    case 'session.execution.started':
    case 'session.step.started':
    case 'session.step.first-token':
    case 'session.step.streamed':
    case 'session.step.failed':
    case 'session.inbox.enqueued':
    case 'session.inbox.delivered':
    case 'session.inbox.cancelled':
    case 'session.inbox.delivery.changed':
    case 'session.instructions.updated':
    case 'session.renamed':
    case 'session.created':
    case 'session.deleted':
    case 'session.forked':
    case 'session.archived':
    case 'session.unarchived':
    case 'session.moved':
    case 'session.viewed':
    case 'session.asset.added':
    case 'session.asset.removed':
    case 'session.asset.updated':
    case 'session.shell.started':
    case 'session.shell.ended':
    case 'session.skill.activated':
    case 'session.synthetic':
    case 'session.agent.selected':
    case 'session.model.selected':
    case 'session.metadata.updated':
    case 'session.permissions':
    case 'session.revert.staged':
    case 'session.revert.committed':
    case 'session.revert.cleared':
    case 'session.tool.input.delta':
    case 'session.tool.input.ended':
    case 'session.tool.progress':
    case 'session.tool.durable':
    case 'session.compaction.delta':
    case 'permission.replied':
    case 'form.replied':
    case 'form.cancelled':
    case 'integration.updated':
    case 'provider.updated':
    case 'model.updated':
    case 'agent.updated':
    case 'command.updated':
    case 'skill.updated':
    case 'artifact.updated':
    case 'websearch.updated':
    case 'reference.updated':
    case 'plugin.updated':
    case 'models-dev.refreshed':
    case 'config.updated':
    case 'mcp.status.changed':
    case 'mcp.resources.changed':
    case 'filesystem.changed':
    case 'vcs.branch.updated':
    case 'worktree.resolved':
    case 'worktree.updated':
    case 'credential.switched':
    case 'credential.updated':
    case 'env_secret.updated':
    case 'experimental.job.updated':
    case 'experimental.mcp.event':
    case 'experimental.push.updated':
    case 'installation.update-available':
    case 'installation.updated':
    case 'location.shutdown':
    case 'pty.created':
    case 'pty.deleted':
    case 'pty.exited':
    case 'pty.updated':
    case 'persistent-pty.added':
    case 'persistent-pty.removed':
    case 'persistent-pty.updated':
    case 'project.updated':
    case 'shell.created':
    case 'shell.deleted':
    case 'shell.exited':
    case 'tui.command.execute':
    case 'tui.prompt.append':
    case 'tui.session.select':
    case 'tui.toast.show':
      break;
    default:
      events.push(buildEnvelope({ type: 'diagnostic', subtype: 'unknown_event', event_type: type }, context, sessionId));
      break;
  }

  return events.map((output, index) => ({ ...output, sequence: context.sequence + index }));
}

function buildToolStartedEvent(
  context: OpenCodeEventContext,
  toolUseId: string,
  name: string,
  input: Record<string, unknown>,
): CodeMuxEvent {
  return {
    type: 'tool_started',
    session_id: context.sessionId,
    tool_use_id: toolUseId,
    name,
    input,
    event_id: context.eventIdFactory(),
  };
}

function buildToolFinishedEvent(
  context: OpenCodeEventContext,
  toolUseId: string,
  content: string,
  isError: boolean,
): CodeMuxEvent {
  return {
    type: 'tool_finished',
    session_id: context.sessionId,
    tool_use_id: toolUseId,
    content,
    is_error: isError,
    event_id: context.eventIdFactory(),
  };
}

function buildTurnFinishedEvent(
  context: OpenCodeEventContext,
  outcome: 'completed' | 'failed' | 'interrupted',
  sessionId?: string,
  reason?: string,
): CodeMuxEvent {
  const usage = context.latestUsage?.current;
  return {
    type: 'turn_finished',
    session_id: context.sessionId,
    outcome,
    ...(reason ? { reason } : {}),
    ...(usage ? { usage } : {}),
    duration_ms: context.durationMs ?? 0,
    event_id: context.eventIdFactory(),
    ...routingMetadata(context, sessionId),
  };
}

function parseOpenCodeV2Usage(tokens: unknown): OpenCodeTurnUsage | null {
  const record = asRecord(tokens);
  if (!record) return null;
  const input = readNumber(record.input);
  const output = readNumber(record.output);
  const reasoning = readNumber(record.reasoning);
  const cache = asRecord(record.cache);
  const cacheRead = readNumber(cache?.read);
  if (input === undefined && output === undefined && reasoning === undefined && cacheRead === undefined) {
    return null;
  }
  return {
    input_tokens: input ?? 0,
    output_tokens: output ?? 0,
    cached_input_tokens: cacheRead ?? 0,
    reasoning_output_tokens: reasoning ?? 0,
  };
}

function buildTurnErrorEvent(
  context: OpenCodeEventContext,
  subtype: string,
  error: string,
  sessionId?: string,
): CodeMuxEvent {
  return {
    type: 'error',
    session_id: context.sessionId,
    subtype,
    error,
    event_id: context.eventIdFactory(),
    ...routingMetadata(context, sessionId),
  };
}

function buildAssistantEnvelope(
  context: OpenCodeEventContext,
  sessionId: string | undefined,
  content: Array<Record<string, unknown>>,
  providerMessageId?: string,
  supersedesProviderMessageIds?: string[],
): CodeMuxEvent {
  return {
    type: 'assistant_message',
    session_id: context.sessionId,
    content: content as AssistantContentBlock[],
    ...(providerMessageId ? { provider_message_id: providerMessageId } : {}),
    ...(supersedesProviderMessageIds?.length ? { supersedes_provider_message_ids: supersedesProviderMessageIds } : {}),
    event_id: context.eventIdFactory(),
    ...routingMetadata(context, sessionId),
  };
}

function buildStreamEvent(sessionId: string | undefined, event: unknown): CodeMuxEvent {
  return toCodeMuxStreamEvent(sessionId, event) ?? {
    type: 'diagnostic',
    subtype: 'unsupported_stream_event',
    ...(sessionId ? { session_id: sessionId } : {}),
    event_id: crypto.randomUUID(),
  };
}

/**
 * OpenCode can finalize a text/reasoning part AFTER tool parts of the same
 * message have already been emitted (the SDK event order disagrees with the
 * stored part order). Left alone, the narration text lands after the tools.
 * Before emitting tool lifecycle events, commit whatever text has already
 * streamed for the message as a provisional assistant_message envelope so it
 * keeps its chronological position; the final part.updated supersedes it.
 */
function flushUnfinalizedStreamedParts(
  context: OpenCodeEventContext,
  sessionId: string | undefined,
  messageId: string | undefined,
  events: CodeMuxEvent[],
): void {
  if (!messageId || !context.streamingParts) return;
  for (const [partId, partState] of context.streamingParts) {
    // Delta streaming can begin before part.updated binds messageId; still flush
    // when the part has no message yet or already belongs to this message.
    if (partState.messageId != null && partState.messageId !== messageId) continue;
    if (partState.envelopeEmittedText != null) continue;
    const text = partState.streamedText ?? '';
    if (!hasVisibleContent(text)) continue;
    const provisionalId = `${messageId}:${partId}`;
    events.push(buildAssistantEnvelope(context, sessionId, [{
      type: partState.kind,
      ...(partState.kind === 'thinking' ? { thinking: text } : { text }),
    }], provisionalId));
    partState.envelopeEmittedText = text;
    partState.provisionalEnvelopeId = provisionalId;
  }
}

/**
 * Commit the final text of a text/reasoning part. Emits nothing when the text
 * was already fully committed (e.g. by a provisional flush); otherwise emits
 * the full text, superseding any provisional envelope so the frontend can
 * replace it in place instead of appending a duplicate.
 */
function finalizeStreamedPart(
  context: OpenCodeEventContext,
  sessionId: string | undefined,
  partState: StreamingPartState | undefined,
  messageId: string,
  kind: 'thinking' | 'text',
  text: string,
  events: CodeMuxEvent[],
): void {
  if (partState) {
    partState.kind = kind;
    partState.messageId = messageId;
  }
  if (!hasVisibleContent(text)) return;
  const committed = partState?.envelopeEmittedText;
  if (committed != null && text === committed) return;
  const provisionalId = partState?.provisionalEnvelopeId;
  events.push(buildAssistantEnvelope(context, sessionId, [{
    type: kind,
    ...(kind === 'thinking' ? { thinking: text } : { text }),
  }], messageId, provisionalId ? [provisionalId] : undefined));
  if (partState) partState.envelopeEmittedText = text;
}

function buildEnvelope(event: CodeMuxEvent, context: OpenCodeEventContext, sessionId: string | undefined): CodeMuxEvent {
  const eventId = context.eventIdFactory();
  return { ...event, ...routingMetadata(context, sessionId), event_id: eventId, uuid: eventId };
}

function routingMetadata(context: OpenCodeEventContext, sessionId: string | undefined): CodeMuxEvent {
  const openCodeSessionId = sessionId;
  return {
    agent_id: context.agentId,
    session_id: context.sessionId,
    ...(openCodeSessionId ? { agent_session_id: openCodeSessionId, opencode_session_id: openCodeSessionId } : {}),
  };
}

function shouldSuppressCompactionSummaryStream(
  context: OpenCodeEventContext,
  messageId: string | undefined,
): boolean {
  if (!messageId) return false;
  if (context.compactionSummaryMessageIds?.has(messageId)) return true;
  if (
    context.compactionSummaryInFlight
    && context.assistantMessageIdsBeforeCompaction
    && !context.assistantMessageIdsBeforeCompaction.has(messageId)
  ) {
    return true;
  }
  return false;
}

export function isOpenCodeSessionScopedEvent(type: string): boolean {
  return type.startsWith('session.') || type.startsWith('permission.');
}

export function isTerminalOpenCodeEvent(type: string): boolean {
  return type === 'session.idle'
    || type === 'session.execution.succeeded'
    || type === 'session.execution.failed'
    || type === 'session.execution.interrupted'
    || type === 'server.disconnected'
    || type === 'server.error'
    || type === 'disconnect'
    || type === 'connection.error';
}

function isTerminalSessionEvent(type: string): boolean {
  return isTerminalOpenCodeEvent(type);
}

function formatV2ToolResultContent(content: unknown, error: unknown): string {
  if (Array.isArray(content) && content.length > 0) {
    const texts: string[] = [];
    for (const item of content) {
      const rec = asRecord(item);
      if (rec && rec.type === 'text' && typeof rec.text === 'string') {
        texts.push(rec.text);
      } else if (item !== undefined) {
        texts.push(serializeToolValue(item));
      }
    }
    if (texts.length > 0) {
      return texts.join('\n');
    }
  }
  if (error !== undefined) {
    return errorMessage(error);
  }
  return '';
}

function serializeToolValue(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return stableStringify(value);
  } catch {
    return String(value);
  }
}

function isTimeoutError(error: unknown): boolean {
  const text = `${readString(asRecord(error)?.name) ?? ''} ${errorMessage(error)}`.toLowerCase();
  return text.includes('timeout') || text.includes('timed out');
}

function isProviderQuotaError(error: unknown): boolean {
  const record = asRecord(error);
  const data = asRecord(record?.data);
  const text = [
    readString(record?.name),
    readString(record?.code),
    readString(data?.code),
    errorMessage(error),
  ].filter(Boolean).join(' ').toLowerCase();
  return text.includes('free_tier_limit')
    || text.includes('free tier')
    || text.includes('usage exceeded')
    || text.includes('quota exceeded');
}

function isInterruptedError(error: unknown): boolean {
  const text = `${readString(asRecord(error)?.name) ?? ''} ${errorMessage(error)}`.toLowerCase();
  return text.includes('abort') || text.includes('interrupt') || text.includes('cancel');
}

function errorMessage(error: unknown): string {
  if (typeof error === 'string') return error;
  const record = asRecord(error);
  const data = asRecord(record?.data);
  return readString(data?.message) ?? readString(record?.message) ?? readString(record?.name) ?? 'OpenCode event error';
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function hasVisibleContent(text: string): boolean {
  return text.trim().length > 0;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readArray(value: unknown): unknown[] | undefined {
  return Array.isArray(value) && value.length > 0 ? value : undefined;
}

function stableStringify(value: unknown, seen = new WeakSet<object>()): string {
  if (typeof value === 'object' && value !== null) {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item, seen)).join(',')}]`;
  const record = asRecord(value);
  if (record) return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(record[key], seen)}`).join(',')}}`;
  return JSON.stringify(value) ?? String(value);
}
