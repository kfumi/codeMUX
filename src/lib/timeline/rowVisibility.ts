import type { AgentMessage } from '../../stores/agentStore';
import {
  isClaudeTaskNotificationUserEvent,
  isCodexCompactSummaryText,
} from './agentEventParsing';

export type CodeMuxVisibleEventKind = Extract<
  AgentMessage['kind'],
  | 'additional_directories_unavailable'
  | 'api_retry'
  | 'compact'
  | 'error'
  | 'native_session_rebuilt'
  | 'permission_update_deferred'
  | 'stream_status'
  | 'session_summary'
>;

/**
 * 会作为独立系统事件行落地的 kind 白名单（`convertAgentEvents` 与 `activityRuns`
 * 共用同一份判据源，新 kind 落地成行时只在这里登记）。
 */
export const visibleEventKinds = [
  'additional_directories_unavailable',
  'api_retry',
  'compact',
  'error',
  'native_session_rebuilt',
  'permission_update_deferred',
  'stream_status',
  'session_summary',
] as const satisfies readonly CodeMuxVisibleEventKind[];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True when a `user` event carries only `tool_result` blocks (no visible prompt). */
export function isToolResultOnlyUserEvent(event: AgentMessage): boolean {
  if (event.kind !== 'user') return false;
  const data = event.data as Record<string, unknown>;
  const message = data.message;
  if (!isRecord(message) || !Array.isArray(message.content) || message.content.length === 0) {
    return false;
  }
  return message.content.every((block) => isRecord(block) && block.type === 'tool_result');
}

/** True when a `user` event is hidden metadata / tool carrier and renders no row. */
export function isHiddenAssistantThreadUserEvent(
  event: Extract<AgentMessage, { kind: 'user' }>,
): boolean {
  const text = typeof event.data.content === 'string' ? event.data.content.trim() : '';
  const data = event.data as Record<string, unknown>;
  return (
    isClaudeTaskNotificationUserEvent(data) ||
    isToolResultOnlyUserEvent(event) ||
    data.isCompactSummary === true ||
    data.isVisibleInTranscriptOnly === true ||
    isCodexCompactSummaryText(text) ||
    text === '/compact' ||
    /^<local-command-stdout>\s*Compacted\s*<\/local-command-stdout>$/i.test(text)
  );
}

/** Codex 的 compact 摘要助手事件整个不落地成行（转换分派直接 return）。 */
export function isCodexCompactSummaryAssistantEvent(
  event: Extract<AgentMessage, { kind: 'assistant' }>,
): boolean {
  return event.data.message.content.some(
    (block) =>
      isRecord(block) &&
      block.type === 'text' &&
      typeof block.text === 'string' &&
      isCodexCompactSummaryText(block.text),
  );
}
