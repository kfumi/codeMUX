import { describe, expect, it } from 'vitest';
import {
  getOpenCodeEventIdentity,
  getOpenCodePayloadKey,
  toCodeMuxEvent,
  type OpenCodeEventContext,
  type OpenCodeTurnUsage,
  type StreamingPartState,
} from './opencodeEvents.js';

function createContext(overrides: Partial<OpenCodeEventContext> = {}): OpenCodeEventContext {
  let seq = 0;
  return {
    agentId: 'agent-1',
    sessionId: 'codemux-session-1',
    agentSessionId: 'opencode-session-1',
    sequence: 1,
    durationMs: 42,
    eventIdFactory: () => `event-${++seq}`,
    ...overrides,
  };
}

describe('opencodeEvents (OpenCode 2.x)', () => {
  it('streams reasoning and text independently even when both use ordinal 0', () => {
    const streamingParts = new Map<string, StreamingPartState>();
    const ctx = createContext({ streamingParts });

    expect(toCodeMuxEvent({
      id: 'e1',
      type: 'session.reasoning.started',
      data: { sessionID: 'opencode-session-1', assistantMessageID: 'msg-1', ordinal: 0 },
    }, ctx)).toEqual([]);

    const rDelta = toCodeMuxEvent({
      id: 'e2',
      type: 'session.reasoning.delta',
      data: { sessionID: 'opencode-session-1', assistantMessageID: 'msg-1', ordinal: 0, delta: 'Thinking...' },
    }, ctx);
    expect(rDelta.map((e) => e.type)).toEqual(['content_started', 'reasoning_delta']);
    expect(rDelta[0]).toMatchObject({ session_id: 'codemux-session-1', content_kind: 'reasoning' });
    expect(rDelta[1]).toMatchObject({ type: 'reasoning_delta', text: 'Thinking...' });

    const rEnd = toCodeMuxEvent({
      id: 'e3',
      type: 'session.reasoning.ended',
      data: { sessionID: 'opencode-session-1', assistantMessageID: 'msg-1', ordinal: 0, text: 'Thinking...' },
    }, ctx);
    expect(rEnd.map((e) => e.type)).toEqual(['content_finished', 'assistant_message']);
    expect(rEnd[1]).toMatchObject({
      type: 'assistant_message',
      agent_id: 'agent-1',
      session_id: 'codemux-session-1',
      agent_session_id: 'opencode-session-1',
      content: [{ type: 'thinking', thinking: 'Thinking...' }],
      provider_message_id: 'msg-1',
    });

    const tDelta = toCodeMuxEvent({
      id: 'e4',
      type: 'session.text.delta',
      data: { sessionID: 'opencode-session-1', assistantMessageID: 'msg-1', ordinal: 0, delta: 'Hello!' },
    }, ctx);
    expect(tDelta.map((e) => e.type)).toEqual(['content_started', 'text_delta']);
    expect(tDelta[1]).toMatchObject({ type: 'text_delta', text: 'Hello!' });

    const tEnd = toCodeMuxEvent({
      id: 'e5',
      type: 'session.text.ended',
      data: { sessionID: 'opencode-session-1', assistantMessageID: 'msg-1', ordinal: 0, text: 'Hello!' },
    }, ctx);
    expect(tEnd.map((e) => e.type)).toEqual(['content_finished', 'assistant_message']);
    expect(tEnd[1]).toMatchObject({
      type: 'assistant_message',
      content: [{ type: 'text', text: 'Hello!' }],
      provider_message_id: 'msg-1',
    });
  });

  it('does not emit assistant_message for whitespace-only text parts', () => {
    const streamingParts = new Map<string, StreamingPartState>();
    const ctx = createContext({ streamingParts });
    const events = toCodeMuxEvent({
      id: 'e1',
      type: 'session.text.ended',
      data: { sessionID: 'opencode-session-1', assistantMessageID: 'msg-1', ordinal: 0, text: '   \n\t  ' },
    }, ctx);
    expect(events).toEqual([]);
  });

  it('flushes streamed narration before tool events and supersedes it on late finalization', () => {
    const streamingParts = new Map<string, StreamingPartState>();
    const toolNamesById = new Map<string, string>();
    const ctx = createContext({ streamingParts, toolNamesById });

    toCodeMuxEvent({
      id: 'e1',
      type: 'session.text.delta',
      data: { sessionID: 'opencode-session-1', assistantMessageID: 'msg-1', ordinal: 0, delta: 'Let me check' },
    }, ctx);

    toCodeMuxEvent({
      id: 'e2',
      type: 'session.tool.input.started',
      data: { sessionID: 'opencode-session-1', assistantMessageID: 'msg-1', id: 'call-1', name: 'read' },
    }, ctx);

    const called = toCodeMuxEvent({
      id: 'e3',
      type: 'session.tool.called',
      data: { sessionID: 'opencode-session-1', assistantMessageID: 'msg-1', id: 'call-1', input: { filePath: 'a.ts' } },
    }, ctx);

    expect(called.map((e) => e.type)).toEqual(['assistant_message', 'tool_started']);
    expect(called[0]).toMatchObject({
      type: 'assistant_message',
      content: [{ type: 'text', text: 'Let me check' }],
      provider_message_id: 'msg-1:msg-1:text:0',
    });

    const ended = toCodeMuxEvent({
      id: 'e4',
      type: 'session.text.ended',
      data: { sessionID: 'opencode-session-1', assistantMessageID: 'msg-1', ordinal: 0, text: 'Let me check a.ts' },
    }, ctx);
    expect(ended.map((e) => e.type)).toEqual(['content_finished', 'assistant_message']);
    expect(ended[1]).toMatchObject({
      type: 'assistant_message',
      content: [{ type: 'text', text: 'Let me check a.ts' }],
      provider_message_id: 'msg-1',
      supersedes_provider_message_ids: ['msg-1:msg-1:text:0'],
    });
  });

  it('resolves tool name from session.tool.input.started and formats tool success/failed', () => {
    const toolNamesById = new Map<string, string>();
    const ctx = createContext({ toolNamesById });

    expect(toCodeMuxEvent({
      id: 't1',
      type: 'session.tool.input.started',
      data: { sessionID: 'opencode-session-1', assistantMessageID: 'msg-1', id: 'call-1', name: 'read' },
    }, ctx)).toEqual([]);

    const started = toCodeMuxEvent({
      id: 't2',
      type: 'session.tool.called',
      data: { sessionID: 'opencode-session-1', assistantMessageID: 'msg-1', id: 'call-1', input: { filePath: 'README.md' } },
    }, ctx);
    expect(started).toEqual([
      expect.objectContaining({
        type: 'tool_started',
        tool_use_id: 'call-1',
        name: 'read',
        input: { filePath: 'README.md' },
      }),
    ]);

    const finished = toCodeMuxEvent({
      id: 't3',
      type: 'session.tool.success',
      data: {
        sessionID: 'opencode-session-1',
        id: 'call-1',
        content: [{ type: 'text', text: '# Hello' }],
      },
    }, ctx);
    expect(finished).toEqual([
      expect.objectContaining({
        type: 'tool_finished',
        tool_use_id: 'call-1',
        content: '# Hello',
        is_error: false,
      }),
    ]);

    const failed = toCodeMuxEvent({
      id: 't4',
      type: 'session.tool.failed',
      data: {
        sessionID: 'opencode-session-1',
        id: 'call-2',
        error: { message: 'ENOENT' },
      },
    }, ctx);
    expect(failed).toEqual([
      expect.objectContaining({
        type: 'tool_finished',
        tool_use_id: 'call-2',
        content: 'ENOENT',
        is_error: true,
      }),
    ]);
  });

  it('suppresses terminal tool states supplied by context', () => {
    const ctx = createContext({ terminalToolIds: new Set(['call-done']) });
    expect(toCodeMuxEvent({
      id: 't1',
      type: 'session.tool.success',
      data: { sessionID: 'opencode-session-1', id: 'call-done', content: [{ type: 'text', text: 'ok' }] },
    }, ctx)).toEqual([]);
  });

  it('skips built-in question/form tools on session.tool.called', () => {
    const toolNamesById = new Map<string, string>([['call-form', 'form']]);
    const ctx = createContext({ toolNamesById });
    expect(toCodeMuxEvent({
      id: 't1',
      type: 'session.tool.called',
      data: { sessionID: 'opencode-session-1', id: 'call-form', input: {} },
    }, ctx)).toEqual([]);
  });

  it('captures token usage from session.step.ended and session.usage.updated onto turn_finished and compact_boundary', () => {
    const latestUsage: { current: OpenCodeTurnUsage | null } = { current: null };
    const ctx = createContext({ latestUsage });

    expect(toCodeMuxEvent({
      id: 'u1',
      type: 'session.step.ended',
      data: {
        sessionID: 'opencode-session-1',
        assistantMessageID: 'msg-1',
        finish: 'stop',
        cost: 0.01,
        tokens: { input: 1200, output: 300, reasoning: 50, cache: { read: 400, write: 10 } },
      },
    }, ctx)).toEqual([]);
    expect(latestUsage.current).toEqual({
      input_tokens: 1200,
      output_tokens: 300,
      cached_input_tokens: 400,
      reasoning_output_tokens: 50,
    });

    expect(toCodeMuxEvent({
      id: 'u2',
      type: 'session.usage.updated',
      data: {
        sessionID: 'opencode-session-1',
        cost: 0.02,
        tokens: { input: 2000, output: 500, reasoning: 80, cache: { read: 600, write: 0 } },
      },
    }, ctx)).toEqual([]);

    const compact = toCodeMuxEvent({
      id: 'c1',
      type: 'session.compaction.ended',
      data: { sessionID: 'opencode-session-1', reason: 'auto' },
    }, ctx);
    expect(compact[0]).toMatchObject({
      type: 'system_event',
      subtype: 'compact_boundary',
      compact_metadata: { trigger: 'auto', pre_tokens: 2600 },
    });

    const finished = toCodeMuxEvent({
      id: 'f1',
      type: 'session.execution.succeeded',
      data: { sessionID: 'opencode-session-1' },
    }, ctx);
    expect(finished[0]).toMatchObject({
      type: 'turn_finished',
      outcome: 'completed',
      usage: {
        input_tokens: 2000,
        output_tokens: 500,
        cached_input_tokens: 600,
        reasoning_output_tokens: 80,
      },
    });
  });

  it('converts 2.x compaction lifecycle and suppresses summary stream while in flight', () => {
    const streamingParts = new Map<string, StreamingPartState>();
    const compactionBoundarySessionIds = new Set<string>();
    const ctx = createContext({
      streamingParts,
      compactionBoundarySessionIds,
      compactionSummaryInFlight: true,
      assistantMessageIdsBeforeCompaction: new Set(['old-msg']),
    });

    const started = toCodeMuxEvent({
      id: 'c1',
      type: 'session.compaction.started',
      data: { sessionID: 'opencode-session-1', reason: 'manual' },
    }, ctx);
    expect(started[0]).toMatchObject({ type: 'system_event', subtype: 'status', status: 'compacting' });

    // New assistant message during compaction summary is suppressed.
    expect(toCodeMuxEvent({
      id: 'c2',
      type: 'session.text.delta',
      data: { sessionID: 'opencode-session-1', assistantMessageID: 'summary-msg', ordinal: 0, delta: 'Summary...' },
    }, ctx)).toEqual([]);

    const ended = toCodeMuxEvent({
      id: 'c3',
      type: 'session.compaction.ended',
      data: { sessionID: 'opencode-session-1', reason: 'manual' },
    }, ctx);
    expect(ended[0]).toMatchObject({ type: 'system_event', subtype: 'compact_boundary' });

    // Duplicate compaction ended is deduplicated per session.
    expect(toCodeMuxEvent({
      id: 'c4',
      type: 'session.compaction.ended',
      data: { sessionID: 'opencode-session-1', reason: 'manual' },
    }, ctx)).toEqual([]);
  });

  it('maps session.execution.succeeded/failed/interrupted and silently ignores benign 2.x events', () => {
    const ctx = createContext();

    const ok = toCodeMuxEvent({
      id: 'x1',
      type: 'session.execution.succeeded',
      data: { sessionID: 'opencode-session-1' },
    }, ctx);
    expect(ok).toEqual([expect.objectContaining({ type: 'turn_finished', outcome: 'completed' })]);

    const fail = toCodeMuxEvent({
      id: 'x2',
      type: 'session.execution.failed',
      data: { sessionID: 'opencode-session-1', error: { message: 'rate limit' } },
    }, ctx);
    expect(fail.map((e) => e.type)).toEqual(['error', 'turn_finished']);
    expect(fail[0]).toMatchObject({ type: 'error', error: 'rate limit' });

    const interrupted = toCodeMuxEvent({
      id: 'x3',
      type: 'session.execution.interrupted',
      data: { sessionID: 'opencode-session-1' },
    }, ctx);
    expect(interrupted).toEqual([expect.objectContaining({ type: 'turn_finished', outcome: 'interrupted' })]);

    expect(toCodeMuxEvent({ id: 'hb', type: 'server.heartbeat' }, ctx)).toEqual([]);
    expect(toCodeMuxEvent({ id: 'x4', type: 'artifact.updated', data: { sessionID: 'opencode-session-1' } }, ctx)).toEqual([]);
    expect(toCodeMuxEvent({ id: 'x5', type: 'session.inbox.enqueued', data: { sessionID: 'opencode-session-1' } }, ctx)).toEqual([]);
    expect(toCodeMuxEvent({ id: 'x6', type: 'experimental.job.updated', data: {} }, ctx)).toEqual([]);
  });

  it('projects 2.x permission.asked with action and resources', () => {
    const ctx = createContext();
    const events = toCodeMuxEvent({
      id: 'p1',
      type: 'permission.asked',
      data: {
        id: 'perm-99',
        sessionID: 'opencode-session-1',
        action: 'bash',
        resources: ['npm test'],
        save: ['npm *'],
        message: 'Run npm test',
      },
    }, ctx);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'permission_requested',
        request_id: 'perm-99',
        permission_id: 'perm-99',
        permission_type: 'bash',
        description: 'Run npm test',
        metadata: { resources: ['npm test'], save: ['npm *'] },
      }),
    ]);
  });

  it('diagnoses session-scoped events without sessionID and unknown events', () => {
    const ctx = createContext();
    const missing = toCodeMuxEvent({ type: 'session.idle', data: {} }, ctx);
    expect(missing).toEqual([
      expect.objectContaining({ type: 'diagnostic', subtype: 'missing_session_id', event_type: 'session.idle' }),
    ]);

    const unknown = toCodeMuxEvent({ id: 'u1', type: 'brand.new.event', data: {} }, ctx);
    expect(unknown).toEqual([
      expect.objectContaining({ type: 'diagnostic', subtype: 'unknown_event', event_type: 'brand.new.event' }),
    ]);
  });

  it('computes stable identities and payload keys for deduplication', () => {
    const e1 = { id: 'evt-1', type: 'session.text.delta', data: { sessionID: 's1', delta: 'a' } };
    expect(getOpenCodeEventIdentity(e1, 1)).toBe('session.text.delta:s1:id:evt-1');

    const term = { type: 'session.execution.succeeded', data: { sessionID: 's1' } };
    expect(getOpenCodeEventIdentity(term, 3)).toBe('session.execution.succeeded:s1:turn:3');

    const k1 = getOpenCodePayloadKey({ type: 'session.text.delta', data: { sessionID: 's1', delta: 'a' } });
    const k2 = getOpenCodePayloadKey({ type: 'session.text.delta', data: { sessionID: 's1', delta: 'b' } });
    expect(k1).not.toBe(k2);
  });
});
