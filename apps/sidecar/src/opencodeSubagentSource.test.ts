import { describe, expect, it } from 'vitest';
import { OpenCodeSubagentSource } from './opencodeSubagentSource.js';
import type { CodeMuxSubagentEvent, CodeMuxSubagentTimelineEvent, CodeMuxSubagentUpsertEvent } from './codeMuxProtocol.js';

function isUpsert(event: CodeMuxSubagentEvent): event is CodeMuxSubagentUpsertEvent {
  return event.type === 'subagent_upsert';
}

function isTimeline(event: CodeMuxSubagentEvent): event is CodeMuxSubagentTimelineEvent {
  return event.type === 'subagent_timeline';
}

function declareV2Subagent(
  source: OpenCodeSubagentSource,
  options: {
    toolUseId?: string;
    messageId?: string;
    childSessionId?: string;
    toolName?: string;
    agent?: string;
    description?: string;
    prompt?: string;
    sessionId?: string;
  } = {},
): CodeMuxSubagentEvent[] {
  const toolUseId = options.toolUseId ?? 'task-1';
  const messageId = options.messageId ?? 'message-1';
  const childSessionId = options.childSessionId ?? 'child-session-1';
  const toolName = options.toolName ?? 'Task';
  const ctx = options.sessionId ? { sessionId: options.sessionId } : {};

  source.observeParentEvent({
    type: 'session.tool.input.started',
    data: { sessionID: 'opencode-parent', assistantMessageID: messageId, id: toolUseId, name: toolName },
  }, ctx);
  source.observeParentEvent({
    type: 'session.tool.called',
    data: {
      sessionID: 'opencode-parent',
      assistantMessageID: messageId,
      id: toolUseId,
      input: {
        description: options.description ?? '检查测试',
        prompt: options.prompt ?? '检查测试',
        subagent_type: options.agent ?? 'explore',
      },
    },
  }, ctx);
  return source.observeParentEvent({
    type: 'session.tool.progress',
    data: {
      sessionID: 'opencode-parent',
      assistantMessageID: messageId,
      id: toolUseId,
      metadata: { sessionID: childSessionId },
    },
  }, ctx);
}

function childEvent(type: string, data: Record<string, unknown>, childSessionId = 'child-session-1'): Record<string, unknown> {
  return { type, data: { sessionID: childSessionId, ...data } };
}

describe('OpenCodeSubagentSource declarations', () => {
  it('declares and binds a subagent from 2.x parent tool.input.started/called/progress', () => {
    const source = new OpenCodeSubagentSource(() => 'event-1');
    const events = declareV2Subagent(source, { sessionId: 'app-1' });

    const upserts = events.filter(isUpsert);
    expect(upserts).toHaveLength(1);
    expect(upserts[0]).toMatchObject({
      type: 'subagent_upsert',
      session_id: 'app-1',
      subagent_id: 'task-1',
      provider: 'opencode',
      title: 'explore',
      description: '检查测试',
      status: 'running',
      tool_call_id: 'task-1',
    });
    const timeline = events.filter(isTimeline);
    expect(timeline).toHaveLength(1);
    expect(timeline[0].event).toMatchObject({ type: 'user_message', content: '检查测试' });
    expect(source.isChildSession('child-session-1')).toBe(true);
  });

  it('ignores non-task tools and non-tool events', () => {
    const source = new OpenCodeSubagentSource(() => 'event-1');
    const bashEvents = declareV2Subagent(source, { toolUseId: 'b1', toolName: 'bash', childSessionId: 'c1' });
    expect(bashEvents).toHaveLength(0);
    expect(source.observeParentEvent({ type: 'session.idle', data: { sessionID: 'opencode-parent' } }, {})).toHaveLength(0);
    expect(source.isChildSession('c1')).toBe(false);
  });

  it('re-announcing the same tool progress merges stickily without duplicate upserts', () => {
    const source = new OpenCodeSubagentSource(() => 'event-1');
    declareV2Subagent(source);
    const repeat = source.observeParentEvent({
      type: 'session.tool.progress',
      data: {
        sessionID: 'opencode-parent',
        assistantMessageID: 'message-1',
        id: 'task-1',
        metadata: { sessionID: 'child-session-1' },
      },
    }, {});
    expect(repeat.filter(isUpsert)).toHaveLength(0);
    expect(repeat.filter(isTimeline)).toHaveLength(0);
  });
});

describe('OpenCodeSubagentSource child routing', () => {
  it('streams child text deltas and finalization into the subagent timeline', () => {
    const source = new OpenCodeSubagentSource(() => 'event-1');
    declareV2Subagent(source);

    const deltaEvents = source.observeChildEvent(
      childEvent('session.text.delta', { assistantMessageID: 'cm1', ordinal: 0, delta: '正在检查' }),
      'child-session-1',
      {},
    );
    expect(deltaEvents.filter(isTimeline)).toHaveLength(2);
    expect(deltaEvents.filter(isTimeline)[0].event).toMatchObject({ type: 'content_started', content_kind: 'text' });
    expect(deltaEvents.filter(isTimeline)[1].event).toMatchObject({ type: 'text_delta', text: '正在检查' });

    const finalEvents = source.observeChildEvent(
      childEvent('session.text.ended', { assistantMessageID: 'cm1', ordinal: 0, text: '正在检查代码' }),
      'child-session-1',
      {},
    );
    const finalTimeline = finalEvents.filter(isTimeline);
    expect(finalTimeline.some((event) => event.event.type === 'assistant_message')).toBe(true);
  });

  it('carries the child message model recorded from session.step.started', () => {
    const source = new OpenCodeSubagentSource(() => 'event-1');
    declareV2Subagent(source);

    source.observeChildEvent(
      childEvent('session.step.started', {
        assistantMessageID: 'cm1',
        model: { providerID: 'codemux-openai', id: 'gpt-5' },
      }),
      'child-session-1',
      {},
    );
    const events = source.observeChildEvent(
      childEvent('session.text.ended', { assistantMessageID: 'cm1', ordinal: 0, text: '正在检查代码' }),
      'child-session-1',
      {},
    );

    const assistant = events
      .filter(isTimeline)
      .find((event) => event.event.type === 'assistant_message');
    expect(assistant?.event).toMatchObject({ type: 'assistant_message', model: 'gpt-5' });
  });

  it('maps child terminal events onto lifecycle statuses without a child turn_finished', () => {
    const source = new OpenCodeSubagentSource(() => 'event-1');
    declareV2Subagent(source);

    const completed = source.observeChildEvent(childEvent('session.execution.succeeded', {}), 'child-session-1', {});
    const completedUpserts = completed.filter(isUpsert);
    expect(completedUpserts).toHaveLength(1);
    expect(completedUpserts[0]).toMatchObject({ subagent_id: 'task-1', status: 'completed' });
    expect(completed.filter(isTimeline).some((event) => event.event.type === 'turn_finished')).toBe(false);
  });

  it('puts a child session failure into the timeline and marks the descriptor failed', () => {
    const source = new OpenCodeSubagentSource(() => 'event-1');
    declareV2Subagent(source);

    const events = source.observeChildEvent(
      childEvent('session.execution.failed', { error: { name: 'ProviderError', data: { message: 'quota exceeded' } } }),
      'child-session-1',
      {},
    );
    expect(events.filter(isTimeline).some((event) => event.event.type === 'error')).toBe(true);
    expect(events.filter(isUpsert)[0]).toMatchObject({ status: 'failed' });
  });

  it('marks a child canceled on session.execution.interrupted', () => {
    const source = new OpenCodeSubagentSource(() => 'event-1');
    declareV2Subagent(source);
    const events = source.observeChildEvent(childEvent('session.execution.interrupted', {}), 'child-session-1', {});
    expect(events.filter(isUpsert)[0]).toMatchObject({ status: 'canceled' });
  });

  it('resolves child tool name from session.tool.input.started before session.tool.called', () => {
    const source = new OpenCodeSubagentSource(() => 'event-1');
    declareV2Subagent(source);

    source.observeChildEvent(
      childEvent('session.tool.input.started', { assistantMessageID: 'cm1', id: 'call-1', name: 'read' }),
      'child-session-1',
      {},
    );
    const calledEvents = source.observeChildEvent(
      childEvent('session.tool.called', { assistantMessageID: 'cm1', id: 'call-1', input: { filePath: 'D:/demo/package.json' } }),
      'child-session-1',
      {},
    );
    const started = calledEvents.filter(isTimeline);
    expect(started).toHaveLength(1);
    expect(started[0].event).toMatchObject({
      type: 'tool_started',
      tool_use_id: 'call-1',
      name: 'read',
      input: { filePath: 'D:/demo/package.json' },
    });
  });

  it('drops events from unbound child sessions', () => {
    const source = new OpenCodeSubagentSource(() => 'event-1');
    const events = source.observeChildEvent(
      childEvent('session.text.delta', { assistantMessageID: 'cm1', ordinal: 0, delta: 'hello' }, 'unknown-child'),
      'unknown-child',
      {},
    );
    expect(events).toHaveLength(0);
  });

  it('keeps a terminal descriptor terminal even if the child reports progress again', () => {
    const source = new OpenCodeSubagentSource(() => 'event-1');
    declareV2Subagent(source);
    source.observeChildEvent(childEvent('session.execution.failed', { error: { message: 'boom' } }), 'child-session-1', {});

    const events = source.observeChildEvent(
      childEvent('session.text.delta', { assistantMessageID: 'cm2', ordinal: 0, delta: 'late' }),
      'child-session-1',
      {},
    );
    expect(events.filter(isUpsert)).toHaveLength(0);
  });
});

describe('OpenCodeSubagentSource lifecycle', () => {
  it('failRunningTasks marks running descriptors failed and is sticky afterwards', () => {
    const source = new OpenCodeSubagentSource(() => 'event-1');
    declareV2Subagent(source, { sessionId: 'app-1' });

    const failed = source.failRunningTasks({ sessionId: 'app-1' });
    expect(failed.filter(isUpsert)).toHaveLength(1);
    expect(failed.filter(isUpsert)[0]).toMatchObject({ subagent_id: 'task-1', status: 'failed', session_id: 'app-1' });
    expect(source.hasRunningTasks()).toBe(false);
    expect(source.failRunningTasks({})).toHaveLength(0);
  });

  it('failSession marks only the requested child session', () => {
    const source = new OpenCodeSubagentSource(() => 'event-1');
    declareV2Subagent(source);
    declareV2Subagent(source, { toolUseId: 'task-2', messageId: 'message-2', childSessionId: 'child-session-2' });

    const failed = source.failSession('child-session-2', {});
    expect(failed.filter(isUpsert)).toHaveLength(1);
    expect(failed.filter(isUpsert)[0]).toMatchObject({ subagent_id: 'task-2', status: 'failed' });
    expect(source.hasRunningTasks()).toBe(true);
  });

  it('reset clears declarations, bindings and running state', () => {
    const source = new OpenCodeSubagentSource(() => 'event-1');
    declareV2Subagent(source);
    source.reset();

    expect(source.isChildSession('child-session-1')).toBe(false);
    expect(source.hasRunningTasks()).toBe(false);
    expect(source.observeChildEvent(childEvent('session.idle', {}), 'child-session-1', {})).toHaveLength(0);
  });
});

describe('OpenCodeSubagentSource assistant envelopes', () => {
  it('keeps both reasoning and text parts of a shared assistantMessageID with ordinal 0', () => {
    const source = new OpenCodeSubagentSource(() => 'event-1');
    declareV2Subagent(source);

    source.observeChildEvent(
      childEvent('session.reasoning.ended', { assistantMessageID: 'msg-1', ordinal: 0, text: '先想想' }),
      'child-session-1',
      {},
    );
    const textEvents = source.observeChildEvent(
      childEvent('session.text.ended', { assistantMessageID: 'msg-1', ordinal: 0, text: '结论如下' }),
      'child-session-1',
      {},
    );

    const envelopes = textEvents.filter(isTimeline).filter((event) => event.event.type === 'assistant_message');
    expect(envelopes).toHaveLength(1);
    expect(envelopes[0].event).toMatchObject({
      content: [{ type: 'text', text: '结论如下' }],
    });
  });
});
