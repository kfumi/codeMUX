import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushStreamEvents, emit, resetStreamEventSequences, syncStreamSessionContext } from './streamEventBatcher.js';

describe('stream event transport batching', () => {
  afterEach(() => {
    flushStreamEvents();
    resetStreamEventSequences();
    syncStreamSessionContext({ clear: true });
    vi.restoreAllMocks();
  });

  it('batches consecutive CodeMUX deltas without serializing legacy projections', () => {
    const writes: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      writes.push(String(chunk));
      return true;
    });

    emit({ type: 'text_delta', session_id: 'session-1', index: 0, text: 'a', event_id: 'event-1' });
    emit({ type: 'text_delta', session_id: 'session-1', index: 0, text: 'b', event_id: 'event-2' });
    flushStreamEvents();

    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[0])).toEqual({
      type: 'codemux_event_batch',
      session_id: 'session-1',
      events: [
        { type: 'text_delta', session_id: 'session-1', index: 0, text: 'a', event_id: 'event-1', sequence: expect.any(Number), timestamp: expect.any(String) },
        { type: 'text_delta', session_id: 'session-1', index: 0, text: 'b', event_id: 'event-2', sequence: expect.any(Number), timestamp: expect.any(String) },
      ],
    });
  });

  it('converts tool input deltas into the same batched protocol', () => {
    const writes: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      writes.push(String(chunk));
      return true;
    });

    emit({
      type: 'stream_event',
      session_id: 'session-1',
      event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    });
    emit({
      type: 'stream_event',
      session_id: 'session-1',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } },
    });
    emit({
      type: 'stream_event',
      session_id: 'session-1',
      event: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{' } },
    });
    flushStreamEvents();

    expect(writes.map((line) => JSON.parse(line))).toEqual([
      {
        type: 'content_started',
        session_id: 'session-1',
        index: 0,
        content_kind: 'text',
        event_id: expect.any(String),
        sequence: expect.any(Number),
        timestamp: expect.any(String),
      },
      {
        type: 'codemux_event_batch',
        session_id: 'session-1',
        events: [
          { type: 'text_delta', session_id: 'session-1', index: 0, text: 'hello', event_id: expect.any(String), sequence: expect.any(Number), timestamp: expect.any(String) },
          { type: 'tool_input_delta', session_id: 'session-1', index: 1, partial_json: '{', event_id: expect.any(String), sequence: expect.any(Number), timestamp: expect.any(String) },
        ],
      },
    ]);
  });

  it('does not append expected provider control events as diagnostics', () => {
    const writes: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      writes.push(String(chunk));
      return true;
    });

    emit({
      type: 'stream_event',
      session_id: 'session-1',
      event: { type: 'message_start', message: { id: 'message-1' } },
    });
    emit({
      type: 'stream_event',
      session_id: 'session-1',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } },
    });
    flushStreamEvents();

    expect(writes).toEqual([]);
  });

  it('assigns a monotonic envelope to non-batched CodeMUX events', () => {
    const writes: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      writes.push(String(chunk));
      return true;
    });

    emit({ type: 'assistant_message', session_id: 'envelope-session', content: [{ type: 'text', text: 'ok' }] });
    emit({ type: 'diagnostic', session_id: 'envelope-session', subtype: 'gap_detected' });

    const events = writes.map((line) => JSON.parse(line));
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ type: 'assistant_message', event_id: expect.any(String), sequence: expect.any(Number), timestamp: expect.any(String) });
    expect(events[1]).toMatchObject({ type: 'diagnostic', event_id: expect.any(String), sequence: expect.any(Number), timestamp: expect.any(String) });
    expect(events[1].sequence).toBe(events[0].sequence + 1);
  });

  it('envelopes user messages with timestamps', () => {
    const writes: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      writes.push(String(chunk));
      return true;
    });

    emit({ type: 'user_message', session_id: 'session-1', content: 'hello' });

    expect(JSON.parse(writes[0])).toMatchObject({
      type: 'user_message',
      session_id: 'session-1',
      content: 'hello',
      event_id: expect.any(String),
      sequence: expect.any(Number),
      timestamp: expect.any(String),
    });
  });

  it('rewrites provider stream session ids to the app session id', () => {
    const writes: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      writes.push(String(chunk));
      return true;
    });

    syncStreamSessionContext({
      appSessionId: 'app-session-1',
      providerSessionId: 'claude-session-1',
    });

    emit({
      type: 'stream_event',
      session_id: 'claude-session-1',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } },
    });
    flushStreamEvents();

    expect(JSON.parse(writes[0])).toMatchObject({
      type: 'codemux_event_batch',
      session_id: 'app-session-1',
      events: [
        expect.objectContaining({
          type: 'text_delta',
          session_id: 'app-session-1',
          text: 'hello',
        }),
      ],
    });
  });

  it('batches consecutive subagent_timeline streaming deltas and flushes before semantic subagent frames', () => {
    const writes: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      writes.push(String(chunk));
      return true;
    });

    emit({
      type: 'subagent_timeline',
      session_id: 'session-1',
      subagent_id: 'sub-1',
      event_id: 'w-1',
      timestamp: '2026-09-22T00:00:00Z',
      event: { type: 'text_delta', index: 0, text: 'hello ', event_id: 'e-1' },
    });
    emit({
      type: 'subagent_timeline',
      session_id: 'session-1',
      subagent_id: 'sub-1',
      event_id: 'w-2',
      timestamp: '2026-09-22T00:00:00Z',
      event: { type: 'text_delta', index: 0, text: 'world', event_id: 'e-2' },
    });
    emit({
      type: 'subagent_timeline',
      session_id: 'session-1',
      subagent_id: 'sub-1',
      event_id: 'w-3',
      timestamp: '2026-09-22T00:00:01Z',
      event: { type: 'tool_started', tool_use_id: 't-1', name: 'Grep', input: {} },
    });

    expect(writes).toHaveLength(2);
    const first = JSON.parse(writes[0]);
    expect(first.type).toBe('codemux_event_batch');
    expect(first.events).toHaveLength(2);
    expect(first.events[0]).toMatchObject({
      type: 'subagent_timeline',
      subagent_id: 'sub-1',
      event_id: 'w-1',
      event: { type: 'text_delta', text: 'hello ' },
    });
    expect(first.events[0].sequence).toBeUndefined();
    expect(JSON.parse(writes[1])).toMatchObject({
      type: 'subagent_timeline',
      subagent_id: 'sub-1',
      event_id: 'w-3',
      event: { type: 'tool_started', tool_use_id: 't-1' },
    });
  });
});
