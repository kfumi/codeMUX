import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => {
  const emitted: Array<Record<string, unknown>> = [];
  return { emitted };
});

vi.mock('./streamEventBatcher.js', () => ({
  emit: (event: unknown) => {
    harness.emitted.push(event as Record<string, unknown>);
  },
  resetStreamEventSequences: () => {},
  syncStreamSessionContext: () => {},
  flushStreamEvents: () => {},
}));

vi.mock('./runtimeLoader.js', () => ({
  loadProviderRuntime: () => ({
    ref: { provider: 'claude_code', runtimePath: '/fake/runtime', runtimeVersion: 'test' },
    nodeModulesPath: '/fake/runtime/node_modules',
    runtimeRequire: () => ({}),
    runtimeImport: async () => ({}),
  }),
  isRuntimeError: () => false,
}));

vi.mock('./claudeExecutable.js', () => ({
  resolveClaudeExecutable: () => '/fake/runtime/claude',
}));

type SdkMessage = Record<string, unknown>;

class FakeQuery {
  prompts: Array<Record<string, unknown>> = [];
  closed = false;
  interrupted = 0;
  private queue: SdkMessage[] = [];
  private waiters: Array<() => void> = [];

  constructor(promptStream: AsyncIterable<Record<string, unknown>>) {
    void this.drainPromptStream(promptStream);
  }

  private async drainPromptStream(stream: AsyncIterable<Record<string, unknown>>): Promise<void> {
    try {
      for await (const message of stream) {
        this.prompts.push(message);
      }
    } catch {
      // Stream aborted; nothing to record.
    }
  }

  pushMessage(message: SdkMessage): void {
    this.queue.push(message);
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) waiter();
  }

  close(): void {
    this.closed = true;
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) waiter();
  }

  interrupt(): Promise<void> {
    this.interrupted += 1;
    this.pushMessage({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'interrupted by user' });
    return Promise.resolve();
  }

  mcpServerStatus(): Promise<Array<{ name: string; status: string }>> {
    return Promise.resolve([]);
  }

  [Symbol.asyncIterator]() {
    return {
      next: async (): Promise<IteratorResult<SdkMessage>> => {
        while (this.queue.length === 0) {
          if (this.closed) return { done: true, value: undefined };
          await new Promise<void>((resolve) => {
            this.waiters.push(resolve);
          });
        }
        return { done: false, value: this.queue.shift()! };
      },
    };
  }
}

const harness2 = vi.hoisted(() => ({
  sdkRef: { current: null as { query: (args: { prompt: AsyncIterable<Record<string, unknown>> }) => FakeQuery } | null },
  lastQueryOptions: { current: null as Record<string, unknown> | null },
}));

vi.mock('./sdkLoader.js', () => ({
  loadClaudeSdk: async () => ({
    query: (args: { prompt: AsyncIterable<Record<string, unknown>> }) => harness2.sdkRef.current!.query(args),
    startup: () => Promise.reject(new Error('warmup disabled in test')),
  }),
}));

import { SessionRuntime } from './claudeRuntime.js';
import type { CodeMuxSubagentUpsertEvent } from './codeMuxProtocol.js';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};


function upsertEvents(): CodeMuxSubagentUpsertEvent[] {
  return harness.emitted.filter((event) => event.type === 'subagent_upsert') as CodeMuxSubagentUpsertEvent[];
}

describe('SessionRuntime subagent query lifecycle', () => {
  let runtime: SessionRuntime;
  let query: FakeQuery;

  const ensure = async (overrides: Record<string, unknown> = {}): Promise<void> => {
    await runtime.ensure({
      type: 'ensure_session',
      sessionId: 'app-1',
      agentKind: 'claude_code',
      cwd: process.cwd(),
      runtimeGeneration: 1,
      runtimeRef: { provider: 'claude_code', runtimePath: '/fake/runtime', runtimeVersion: 'test' },
      ...overrides,
    } as never);
  };

  /** Install a fake SDK query that records the options CodeMUX passes to query(). */
  const installFakeSdk = (): void => {
    harness2.sdkRef.current = {
      query: (args: { prompt: AsyncIterable<Record<string, unknown>>; options?: Record<string, unknown> }) => {
        harness2.lastQueryOptions.current = args.options ?? null;
        query = new FakeQuery(args.prompt);
        return query;
      },
    };
  };

  beforeEach(async () => {
    harness.emitted.length = 0;
    runtime = new SessionRuntime();
    await ensure();
    query = new FakeQuery({ [Symbol.asyncIterator]: async function* () {} } as never);
    installFakeSdk();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps the query open after the parent result and reuses it for the next turn', async () => {
    await runtime.sendInput('first prompt');
    await flush();
    expect(query.prompts).toHaveLength(1);

    query.pushMessage({ type: 'result', subtype: 'success', is_error: false, result: 'done' });
    await flush();
    expect(query.closed).toBe(false);

    await runtime.sendInput('second prompt');
    await flush();
    // The second prompt was pushed into the SAME query's stream.
    expect(query.prompts).toHaveLength(2);
    expect(query.closed).toBe(false);

    runtime.shutdown();
  });

  it('does not close the query for a new turn while a backgrounded child is running', async () => {
    await runtime.sendInput('launch agent');
    await flush();

    query.pushMessage({
      type: 'system',
      subtype: 'task_started',
      task_id: 'task-1',
      tool_use_id: 'toolu_1',
      task_type: 'local_agent',
      subagent_type: 'Explore',
      prompt: 'explore',
    });
    query.pushMessage({ type: 'system', subtype: 'task_updated', task_id: 'task-1', patch: { is_backgrounded: true } });
    query.pushMessage({ type: 'result', subtype: 'success', is_error: false, result: 'launched' });
    await flush();

    expect(query.closed).toBe(false);
    expect(upsertEvents().some((event) => event.status === 'running')).toBe(true);

    await runtime.sendInput('did it finish?');
    await flush();
    expect(query.prompts).toHaveLength(2);
    expect(query.closed).toBe(false);
    expect(upsertEvents().some((event) => event.status === 'canceled')).toBe(false);

    runtime.shutdown();
  });

  it('cancels explicitly-foreground children on result and keeps backgrounded ones running', async () => {
    await runtime.sendInput('launch two');
    await flush();

    query.pushMessage({
      type: 'system',
      subtype: 'task_started',
      task_id: 'task-1',
      tool_use_id: 'toolu_1',
      task_type: 'local_agent',
      subagent_type: 'Explore',
      prompt: 'foreground',
    });
    query.pushMessage({ type: 'system', subtype: 'task_updated', task_id: 'task-1', patch: { is_backgrounded: false } });
    query.pushMessage({
      type: 'system',
      subtype: 'task_started',
      task_id: 'task-2',
      tool_use_id: 'toolu_2',
      task_type: 'local_agent',
      subagent_type: 'Explore',
      prompt: 'background',
    });
    query.pushMessage({ type: 'system', subtype: 'task_updated', task_id: 'task-2', patch: { is_backgrounded: true } });
    query.pushMessage({ type: 'result', subtype: 'success', is_error: false, result: 'launched' });
    await flush();

    const statuses = Object.fromEntries(upsertEvents()
      .filter((event) => event.status)
      .map((event) => [event.subagent_id, event.status]));
    expect(statuses).toEqual({ toolu_1: 'canceled', toolu_2: 'running' });

    runtime.shutdown();
  });

  it('fails all running children on user stop', async () => {
    await runtime.sendInput('launch agent');
    await flush();

    query.pushMessage({
      type: 'system',
      subtype: 'task_started',
      task_id: 'task-1',
      tool_use_id: 'toolu_1',
      task_type: 'local_agent',
      subagent_type: 'Explore',
      prompt: 'explore',
    });
    await flush();

    await runtime.interrupt();
    await flush();

    expect(query.interrupted).toBe(1);
    expect(upsertEvents().some((event) => event.status === 'failed')).toBe(true);
    // User Stop ends the whole query; the next turn opens a fresh one.
    expect(query.closed).toBe(true);

    runtime.shutdown();
  });

  it('projects a notification-woken continuation turn arriving between parent turns', async () => {
    await runtime.sendInput('launch agent');
    await flush();
    query.pushMessage({ type: 'result', subtype: 'success', is_error: false, result: 'launched' });
    await flush();
    const emittedAfterFirstTurn = harness.emitted.length;

    // A task notification wakes the model: assistant content + a result arrive
    // while the parent turn is already over.
    query.pushMessage({
      type: 'assistant',
      uuid: 'assistant-continuation',
      session_id: 'native-1',
      message: { role: 'assistant', content: [{ type: 'text', text: 'All three subagents completed, here is the summary' }] },
    });
    query.pushMessage({ type: 'result', subtype: 'success', is_error: false, result: 'summary done' });
    await flush();

    const kinds = harness.emitted.slice(emittedAfterFirstTurn).map((event) => event.type);
    expect(kinds).toContain('assistant_message');
    expect(kinds).toContain('turn_finished');
    const summary = harness.emitted.find((event) => event.type === 'assistant_message') as { content?: Array<{ text?: string }> } | undefined;
    expect(JSON.stringify(summary?.content)).toContain('summary');

    runtime.shutdown();
  });

  it('synthesizes turn_finished when a continuation turn goes quiet without a CLI result', async () => {
    runtime.continuationQuiescenceMs = 250;
    await runtime.sendInput('launch agent');
    await flush();
    query.pushMessage({ type: 'result', subtype: 'success', is_error: false, result: 'launched' });
    await flush();
    const emittedAfterFirstTurn = harness.emitted.length;

    // A task notification wakes the model, but the CLI never sends a result
    // for the woken turn (observed with gateway providers).
    query.pushMessage({
      type: 'assistant',
      uuid: 'assistant-continuation',
      session_id: 'native-1',
      message: { role: 'assistant', content: [{ type: 'text', text: 'All subagents completed, here is the summary' }] },
    });
    await flush();
    // Silence past the quiescence window closes the woken turn explicitly.
    // Wait for that synthetic boundary instead of racing it with wall-clock
    // sleeps: under load the timer can fire inside the flush window.
    await vi.waitFor(() => {
      expect(
        harness.emitted.slice(emittedAfterFirstTurn).filter((event) => event.type === 'turn_finished'),
      ).toHaveLength(1);
    }, { timeout: 5_000 });

    const continuationEvents = harness.emitted.slice(emittedAfterFirstTurn);
    const assistantIndex = continuationEvents.findIndex((event) => event.type === 'assistant_message');
    const finishes = continuationEvents
      .filter((event) => event.type === 'turn_finished') as Array<{ outcome?: string; synthetic?: boolean }>;
    // Exactly one boundary, and it trails the content it closes.
    expect(assistantIndex).toBeGreaterThanOrEqual(0);
    expect(finishes).toHaveLength(1);
    expect(continuationEvents.indexOf(finishes[0] as Record<string, unknown>)).toBeGreaterThan(assistantIndex);
    expect(finishes[0]?.outcome).toBe('completed');
    expect(finishes[0]?.synthetic).toBe(true);

    runtime.shutdown();
  });

  it('still synthesizes the continuation boundary when non-content frames trail the summary', async () => {
    runtime.continuationQuiescenceMs = 250;
    await runtime.sendInput('launch agent');
    await flush();
    query.pushMessage({ type: 'result', subtype: 'success', is_error: false, result: 'launched' });
    await flush();
    const emittedAfterFirstTurn = harness.emitted.length;

    query.pushMessage({
      type: 'assistant',
      uuid: 'assistant-continuation',
      session_id: 'native-1',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Both subagents completed, here is the summary' }] },
    });
    // A second subagent finishes right after the summary content: its
    // protocol frames reach the consume loop but project nothing
    // parent-visible. They must not cancel the pending quiescence timer.
    query.pushMessage({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'task-2',
      tool_use_id: 'toolu_2',
      status: 'completed',
    });
    query.pushMessage({
      type: 'assistant',
      uuid: 'sidechain-frame',
      session_id: 'native-1',
      parent_tool_use_id: 'toolu_2',
      message: { role: 'assistant', content: [{ type: 'text', text: 'sidechain tail' }] },
    });
    await flush();
    // The trailing sidechain frames must not cancel the pending quiescence
    // timer, so wait for the synthesized boundary instead of racing it with
    // wall-clock sleeps.
    await vi.waitFor(() => {
      expect(
        harness.emitted.slice(emittedAfterFirstTurn).filter((event) => event.type === 'turn_finished'),
      ).toHaveLength(1);
    }, { timeout: 5_000 });

    const continuationEvents = harness.emitted.slice(emittedAfterFirstTurn);
    const assistantIndex = continuationEvents.findIndex((event) => event.type === 'assistant_message');
    const finishes = continuationEvents
      .filter((event) => event.type === 'turn_finished') as Array<{ outcome?: string; synthetic?: boolean }>;
    expect(assistantIndex).toBeGreaterThanOrEqual(0);
    expect(finishes).toHaveLength(1);
    expect(continuationEvents.indexOf(finishes[0] as Record<string, unknown>)).toBeGreaterThan(assistantIndex);
    expect(finishes[0]?.outcome).toBe('completed');
    expect(finishes[0]?.synthetic).toBe(true);

    runtime.shutdown();
  });

  it('does not synthesize a continuation boundary while a tool is still running', async () => {
    // 回归:10s 静默窗口只看「内容事件」。一个跑超过 10s 的 Bash 调用在
    // tool_started → tool_finished 之间没有任何事件,计时器曾在工具执行中途
    // 把回合判死 —— 之后到达的正文全部落在「已结束」回合之外,界面没有
    // loading、整轮被折叠成「已处理」,而 agent 其实还在干活。
    runtime.continuationQuiescenceMs = 120;
    await runtime.sendInput('launch agent');
    await flush();
    query.pushMessage({ type: 'result', subtype: 'success', is_error: false, result: 'launched' });
    await flush();
    const emittedAfterFirstTurn = harness.emitted.length;

    // 续跑轮开始干活:先出一条正文,再发起一个长工具调用。
    query.pushMessage({
      type: 'assistant',
      uuid: 'assistant-continuation',
      session_id: 'native-1',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Running the test suite' }] },
    });
    query.pushMessage({
      type: 'assistant',
      uuid: 'assistant-continuation-tool',
      session_id: 'native-1',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_long', name: 'Bash', input: { command: 'npm test' } }],
      },
    });
    await flush();

    // 工具执行期间静默远超静默窗口:此时不能合成回合边界。
    await new Promise((resolve) => setTimeout(resolve, 400));
    const duringTool = harness.emitted.slice(emittedAfterFirstTurn)
      .filter((event) => event.type === 'turn_finished');
    expect(duringTool).toHaveLength(0);

    // 工具结束、再出一段正文后,静默才真正代表续跑轮结束。
    query.pushMessage({
      type: 'user',
      uuid: 'tool-result-long',
      session_id: 'native-1',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_long', content: 'all green' }],
      },
    });
    query.pushMessage({
      type: 'assistant',
      uuid: 'assistant-continuation-2',
      session_id: 'native-1',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Tests pass' }] },
    });
    await flush();

    await vi.waitFor(() => {
      expect(
        harness.emitted.slice(emittedAfterFirstTurn).filter((event) => event.type === 'turn_finished'),
      ).toHaveLength(1);
    }, { timeout: 5_000 });

    // 边界必须在工具结束之后,而不是插在工具中间。
    const continuation = harness.emitted.slice(emittedAfterFirstTurn);
    const toolFinishedIndex = continuation.findIndex(
      (event) => event.type === 'tool_finished' && event.tool_use_id === 'toolu_long',
    );
    const finishIndex = continuation.findIndex((event) => event.type === 'turn_finished');
    expect(toolFinishedIndex).toBeGreaterThanOrEqual(0);
    expect(finishIndex).toBeGreaterThan(toolFinishedIndex);

    runtime.shutdown();
  });

  it('closes a pending continuation turn before pushing the next prompt', async () => {
    runtime.continuationQuiescenceMs = 60_000;
    await runtime.sendInput('launch agent');
    await flush();
    query.pushMessage({ type: 'result', subtype: 'success', is_error: false, result: 'launched' });
    await flush();

    query.pushMessage({
      type: 'assistant',
      uuid: 'assistant-continuation',
      session_id: 'native-1',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Frontend done, waiting for backend' }] },
    });
    await flush();
    expect(harness.emitted.some((event) => event.type === 'turn_finished')).toBe(true);
    const finishesAfterContent = harness.emitted.filter((event) => event.type === 'turn_finished');
    expect(finishesAfterContent).toHaveLength(1);

    await runtime.sendInput('summarize now');
    await flush();
    // The pending continuation was closed before the new prompt turn started.
    const finishes = harness.emitted.filter((event) => event.type === 'turn_finished');
    expect(finishes).toHaveLength(2);
    expect((finishes[1] as { synthetic?: boolean }).synthetic).toBe(true);
    expect(query.prompts).toHaveLength(2);
    expect(query.closed).toBe(false);

    runtime.shutdown();
  });

  it('emits turn_finished when a manual /compact boundary completes', async () => {
    await runtime.sendInput('/compact');
    await flush();
    expect(query.prompts).toHaveLength(1);

    query.pushMessage({
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'compact-1',
      compact_metadata: { trigger: 'manual', pre_tokens: 272_500, post_tokens: 1_000 },
    });
    await flush();

    // The compact divider itself is emitted...
    const boundaries = harness.emitted.filter(
      (event) => event.type === 'system_event' && event.subtype === 'compact_boundary',
    ) as Array<{ compact_metadata?: { status?: string } }>;
    expect(boundaries.some((event) => event.compact_metadata?.status === 'completed')).toBe(true);

    // ...and the turn must close with turn_finished, which is the only terminal
    // event the daemon's turn state machine honours. Without it the session
    // stays "running" forever after a manual compaction.
    const finishes = harness.emitted.filter((event) => event.type === 'turn_finished') as Array<{ outcome?: string }>;
    expect(finishes).toHaveLength(1);
    expect(finishes[0]?.outcome).toBe('completed');
    expect((runtime as unknown as { turnActive: boolean }).turnActive).toBe(false);

    // A result that trails the boundary must not produce a second boundary.
    query.pushMessage({ type: 'result', subtype: 'success', is_error: false, result: 'compacted' });
    await flush();
    expect(harness.emitted.filter((event) => event.type === 'turn_finished')).toHaveLength(1);

    runtime.shutdown();
  });

  it('closes a manual /compact turn on a reused persistent query too', async () => {
    await runtime.sendInput('first prompt');
    await flush();
    query.pushMessage({ type: 'result', subtype: 'success', is_error: false, result: 'done' });
    await flush();
    const emittedAfterFirstTurn = harness.emitted.length;

    // Same query handle is reused: this skips startPersistentQuery entirely.
    await runtime.sendInput('/compact');
    await flush();
    expect(query.prompts).toHaveLength(2);

    const placeholders = harness.emitted.slice(emittedAfterFirstTurn).filter(
      (event) => event.type === 'system_event' && event.subtype === 'compact_boundary',
    ) as Array<{ compact_metadata?: { status?: string; trigger?: string } }>;
    expect(placeholders.some((event) => event.compact_metadata?.status === 'compacting')).toBe(true);

    query.pushMessage({
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'compact-reuse',
      compact_metadata: { trigger: 'manual', pre_tokens: 100_000, post_tokens: 2_000 },
    });
    await flush();

    const finishes = harness.emitted.slice(emittedAfterFirstTurn).filter((event) => event.type === 'turn_finished');
    expect(finishes).toHaveLength(1);
    expect((runtime as unknown as { turnActive: boolean }).turnActive).toBe(false);

    runtime.shutdown();
  });

  it('does not end an auto compaction turn at the boundary; waits for result', async () => {
    await runtime.sendInput('long task');
    await flush();

    // Auto compaction: status frame, then the boundary lands mid-turn.
    query.pushMessage({ type: 'system', subtype: 'status', status: 'compacting' });
    query.pushMessage({
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'compact-auto',
      compact_metadata: { trigger: 'auto', pre_tokens: 200_000 },
    });
    await flush();

    // The turn is still active and no terminal event has been emitted yet.
    expect((runtime as unknown as { turnActive: boolean }).turnActive).toBe(true);
    expect(harness.emitted.filter((event) => event.type === 'turn_finished')).toHaveLength(0);

    // The real result closes the turn exactly once.
    query.pushMessage({ type: 'result', subtype: 'success', is_error: false, result: 'done' });
    await flush();
    const finishes = harness.emitted.filter((event) => event.type === 'turn_finished');
    expect(finishes).toHaveLength(1);

    runtime.shutdown();
  });

  it('pins CLI model-alias env vars to the session model for gateway sessions', async () => {
    runtime = new SessionRuntime();
    await ensure({ model: 'glm-5.3-flash', baseUrl: 'https://gateway.example/anthropic', apiKey: 'k' });
    installFakeSdk();

    await runtime.sendInput('hello');
    await flush();

    const env = harness2.lastQueryOptions.current?.env as Record<string, string | undefined>;
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('glm-5.3-flash');
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('glm-5.3-flash');
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('glm-5.3-flash');
    expect(env.ANTHROPIC_DEFAULT_FABLE_MODEL).toBe('glm-5.3-flash');
    expect(env.ANTHROPIC_SMALL_FAST_MODEL).toBe('glm-5.3-flash');
    expect(env.CLAUDE_CODE_SUBAGENT_MODEL).toBe('glm-5.3-flash');

    const settingsEnv = (harness2.lastQueryOptions.current?.settings as { env?: Record<string, string> } | undefined)?.env;
    expect(settingsEnv?.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('glm-5.3-flash');
    expect(settingsEnv?.CLAUDE_CODE_SUBAGENT_MODEL).toBe('glm-5.3-flash');

    runtime.shutdown();
  });

  it('clears user-settings context env so it cannot cap the 1M window', async () => {
    const previous = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
    process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = '272000';
    try {
      runtime = new SessionRuntime();
      await ensure({ model: 'opencode-go/deepseek-v4.1-flash[1m]', baseUrl: 'https://gateway.example/anthropic', apiKey: 'k' });
      installFakeSdk();

      await runtime.sendInput('hello');
      await flush();

      const env = harness2.lastQueryOptions.current?.env as Record<string, string | undefined>;
      expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('');
      expect(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('');
      expect(env.CLAUDE_CODE_DISABLE_1M_CONTEXT).toBe('');

      const settingsEnv = (harness2.lastQueryOptions.current?.settings as { env?: Record<string, string> } | undefined)?.env;
      expect(settingsEnv?.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('');
      expect(settingsEnv?.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('');
      expect(settingsEnv?.CLAUDE_CODE_DISABLE_1M_CONTEXT).toBe('');

      runtime.shutdown();
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
      else process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = previous;
    }
  });

  it('leaves model-alias env untouched for direct Anthropic sessions', async () => {
    runtime = new SessionRuntime();
    await ensure({ model: 'claude-sonnet-4-5' });
    installFakeSdk();

    await runtime.sendInput('hello');
    await flush();

    const env = harness2.lastQueryOptions.current?.env as Record<string, string | undefined>;
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL ?? '').toBe('');

    runtime.shutdown();
  });
});
