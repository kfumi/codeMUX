import { describe, expect, it, vi } from 'vitest';
import type { AgentInputPayload } from './agentInputPayload.js';
import type { OpenCodeSessionConfig, OpenCodeSessionMapping } from './types.js';
import { OpenCodeRuntime } from './opencodeRuntime.js';
import {
  officialOpenCodeSdkPort,
  openCodeServerLauncher,
  type OpenCodeSdkPort,
  type OpenCodeSdkStartFailure,
} from './opencodeSdk.js';
import { ASK_USER_QUESTION_IGNORED_MESSAGE } from './askUserQuestionCancel.js';

const sdkMocks = vi.hoisted(() => {
  const prompt = vi.fn().mockResolvedValue({ id: 'inbox-1' });
  const switchModel = vi.fn().mockResolvedValue(undefined);
  const switchAgent = vi.fn().mockResolvedValue(undefined);
  const session = {
    create: vi.fn().mockResolvedValue({ id: 'mock-session' }),
    get: vi.fn().mockResolvedValue({ id: 'mock-session' }),
    fork: vi.fn().mockResolvedValue({ id: 'mock-forked-session' }),
    remove: vi.fn().mockResolvedValue(undefined),
    prompt,
    switchModel,
    switchAgent,
    interrupt: vi.fn().mockResolvedValue({ interrupted: true }),
    active: vi.fn().mockResolvedValue({}),
  };
  const client = { session };
  const createClient = vi.fn().mockReturnValue(client);
  const createServer = vi.fn().mockResolvedValue({
    url: 'http://127.0.0.1:4097',
    password: 'mock-password',
    close: vi.fn().mockResolvedValue(undefined),
  });
  const runtimeRef = {
    provider: 'opencode',
    runtimeRoot: 'D:/runtimes',
    runtimePath: 'D:/runtimes/opencode/2.6.6',
    runtimeVersion: '2.6.6',
  };
  const runtimeLoaded = {
    ref: runtimeRef,
    nodeModulesPath: 'D:/runtimes/opencode/2.6.6/node_modules',
    runtimeRequire: vi.fn((packageName: string) => {
      if (packageName === '@opencode/client') return { OpenCode: { make: createClient } };
      throw new Error(`unexpected runtime package: ${packageName}`);
    }),
  };
  return { prompt, switchModel, switchAgent, createClient, createServer, client, runtimeRef, runtimeLoaded };
});

vi.mock('./runtimeLoader.js', () => ({
  loadProviderRuntime: vi.fn().mockReturnValue(sdkMocks.runtimeLoaded),
  isRuntimeError: vi.fn().mockReturnValue(false),
}));
vi.mock('./opencodeExecutable.js', () => ({
  prepareOpenCodeExecutable: vi.fn().mockReturnValue({
    executablePath: 'D:/runtimes/opencode/2.6.6/node_modules/@opencode/cli/bin/opencode.exe',
    pathEntry: 'D:/runtimes/opencode/2.6.6/node_modules/@opencode/cli/bin',
    source: 'runtime',
  }),
}));

function createConfig(overrides: Partial<OpenCodeSessionConfig> = {}): OpenCodeSessionConfig {
  return {
    cwd: 'D:/workspace/demo',
    sessionId: 'codemux-session-1',
    runtimeGeneration: 1,
    provider: 'codemux-openai',
    model: 'gpt-5',
    credentialSource: 'codemux',
    apiKey: 'secret-key',
    baseUrl: 'https://provider.example/v1',
    runtimeRef: sdkMocks.runtimeRef,
    ...overrides,
  };
}

function createPort() {
  const server = { close: vi.fn() };
  const client = {
    createSession: vi.fn().mockResolvedValue({ id: 'opencode-new' }),
    restoreSession: vi.fn().mockResolvedValue({ id: 'opencode-existing' }),
    forkSession: vi.fn().mockResolvedValue({ id: 'opencode-forked' }),
    deleteSession: vi.fn().mockResolvedValue(undefined),
    prompt: vi.fn().mockResolvedValue(undefined),
    compactSession: vi.fn().mockResolvedValue(undefined),
    abort: vi.fn().mockResolvedValue(true),
    revertSession: vi.fn().mockResolvedValue(undefined),
    sessionStatus: vi.fn().mockResolvedValue('idle' as const),
    respondToPermission: vi.fn().mockResolvedValue(true),
    switchAgent: vi.fn().mockResolvedValue(true),
  };
  const port: OpenCodeSdkPort = {
    start: vi.fn().mockResolvedValue({ server, client }),
  };
  return { port, server, client };
}

function flushAsync(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

describe('OpenCodeRuntime', () => {
  it('rewinds the conversation via native revert after the provider goes idle', async () => {
    const { port, client } = createPort();
    const statuses: Array<'busy' | 'idle'> = ['busy', 'idle'];
    client.sessionStatus.mockImplementation(async () => statuses.shift() ?? 'idle');
    const runtime = new OpenCodeRuntime(createConfig(), port);
    await runtime.start();

    const agentSessionId = await runtime.rewindConversation({ providerMessageId: 'msg_boundary' });

    expect(agentSessionId).toBe('opencode-new');
    expect(client.sessionStatus).toHaveBeenCalled();
    expect(client.revertSession).toHaveBeenCalledWith({
      sessionId: 'opencode-new',
      messageId: 'msg_boundary',
    });
  });

  it('rejects rewindConversation without a boundary message id and never calls revert', async () => {
    const { port, client } = createPort();
    const runtime = new OpenCodeRuntime(createConfig(), port);
    await runtime.start();

    await expect(runtime.rewindConversation({ providerMessageId: '   ' })).rejects.toThrow(
      /boundary message id/i,
    );
    expect(client.revertSession).not.toHaveBeenCalled();
  });

  it('reuses a started runtime across lifecycle generation updates', async () => {
    const { port } = createPort();
    const runtime = new OpenCodeRuntime(createConfig(), port);
    await runtime.start();

    expect(runtime.canReuse(createConfig({
      agentSessionId: 'opencode-new',
      runtimeGeneration: 2,
    }))).toBe(true);
    expect(runtime.canReuse(createConfig({
      agentSessionId: 'opencode-new',
      model: 'gpt-5-mini',
      runtimeGeneration: 2,
    }))).toBe(false);

    expect(runtime.isStarted()).toBe(true);
    expect(runtime.buildSessionMapping(2)).toEqual({
      sessionId: 'codemux-session-1',
      agentSessionId: 'opencode-new',
      runtimeGeneration: 2,
    });

    await runtime.shutdown();
  });

  it('ignores OpenCode heartbeat events without emitting diagnostics or logs', async () => {
    const { port, client } = createPort();
    const emitted: unknown[] = [];
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
      onEvent = input.onEvent;
      return { close: vi.fn() };
    });
    const runtime = new OpenCodeRuntime(createConfig(), port, {
      emitEvent: (event) => emitted.push(event),
    });

    await runtime.start();
    const stderr = (globalThis as unknown as {
      process: { stderr: { write: (...args: unknown[]) => boolean } };
    }).process.stderr;
    const stderrWrite = vi.spyOn(stderr, 'write').mockImplementation(() => true);
    try {
      onEvent({ type: 'server.heartbeat', data: {} });

      expect(emitted).toEqual([]);
      expect(stderrWrite).not.toHaveBeenCalled();
    } finally {
      stderrWrite.mockRestore();
      await runtime.shutdown();
    }
  });

  it('merges partial compatibility permission updates without changing omitted fields', () => {
    const { port } = createPort();
    const runtime = new OpenCodeRuntime(createConfig(), port);

    runtime.updatePermissions({ permissionConfig: { kind: 'codex', approvalPolicy: 'never' }, planMode: 'on' });
    runtime.updatePermissions({ planMode: 'off' });

    expect((runtime as unknown as { permissionConfig: unknown }).permissionConfig).toEqual({ kind: 'codex', approvalPolicy: 'never' });
    expect((runtime as unknown as { planMode: string }).planMode).toBe('off');
  });

  it('auto-approves OpenCode tool permissions without emitting a UI prompt', async () => {
    const { port, client } = createPort();
    const emitted: unknown[] = [];
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
      onEvent = input.onEvent;
      return { close: vi.fn() };
    });
    const runtime = new OpenCodeRuntime(createConfig(), port, { emitEvent: (event) => emitted.push(event) });
    runtime.updatePermissions({ permissionConfig: { kind: 'opencode', autoApprovePermissions: true } });
    await runtime.start();

    onEvent({
      type: 'permission.asked',
      data: {
        id: 'permission-auto-1',
        sessionID: 'opencode-new',
        action: 'bash',
        resources: [],
        save: [],
        message: 'Run command',
      },
    });
    await flushAsync();

    expect(emitted.filter((event) => (event as { type?: string }).type === 'permission_requested')).toEqual([]);
    expect(client.respondToPermission).toHaveBeenCalledWith({
      sessionId: 'opencode-new',
      requestId: 'permission-auto-1',
      response: 'once',
    });
    await runtime.shutdown();
  });

  it('stores OpenCode permission config without writing project config files', async () => {
    const { port } = createPort();
    const runtime = new OpenCodeRuntime(createConfig(), port);

    runtime.updatePermissions({
      permissionConfig: { kind: 'opencode', autoApprovePermissions: true },
      planMode: 'off',
    });
    runtime.updatePermissions({ permissionConfig: { kind: 'opencode', autoApprovePermissions: false } });
    runtime.updatePermissions({ planMode: 'on' });

    expect((runtime as unknown as { permissionConfig: unknown }).permissionConfig).toEqual({
      kind: 'opencode',
      autoApprovePermissions: false,
    });
    expect((runtime as unknown as { planMode: string }).planMode).toBe('on');
  });

  it('emits a CodeMUX lifecycle around an OpenCode user question', async () => {
    const { port, client } = createPort();
    Object.assign(client, { respondToQuestion: vi.fn().mockResolvedValue(true) });
    const emitted: Array<Record<string, unknown>> = [];
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
      onEvent = input.onEvent;
      return { close: vi.fn() };
    });
    const runtime = new OpenCodeRuntime(createConfig(), port, {
      emitEvent: (event) => emitted.push(event as Record<string, unknown>),
      eventIdFactory: () => 'event-1',
    });

    await runtime.start();
    onEvent({
      type: 'form.created',
      data: {
        form: {
          id: 'question-1',
          sessionID: 'opencode-new',
          title: '继续吗？',
          fields: [{ id: 'q1', label: '继续吗？', multiple: true, options: [{ label: '继续' }] }],
        },
      },
    });
    await runtime.respondToQuestion('question-1', [['继续']]);

    expect(emitted).toMatchObject([
      {
        type: 'tool_started', tool_use_id: 'question-1', name: 'request_user_input', sequence: 0,
      },
      {
        type: 'user_input_requested',
        tool_use_id: 'question-1',
        sequence: 1,
        questions: [{ question: '继续吗？', multiSelect: true }],
      },
      {
        type: 'tool_finished', tool_use_id: 'question-1', content: '{"answers":[["继续"]]}', sequence: 2,
      },
    ]);
    await runtime.shutdown();
  });

  it('answers with an ignore instruction when the user ignores the card, keeping the turn alive', async () => {
    const { port, client } = createPort();
    const respondToQuestion = vi.fn().mockResolvedValue(true);
    Object.assign(client, { respondToQuestion });
    const emitted: Array<Record<string, unknown>> = [];
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
      onEvent = input.onEvent;
      return { close: vi.fn() };
    });
    const runtime = new OpenCodeRuntime(createConfig(), port, {
      emitEvent: (event) => emitted.push(event as Record<string, unknown>),
      eventIdFactory: () => 'event-1',
    });

    await runtime.start();
    onEvent({
      type: 'form.created',
      data: {
        form: {
          id: 'question-1',
          sessionID: 'opencode-new',
          title: '继续吗？',
          fields: [{ id: 'q1', label: '继续吗？', multiple: true, options: [{ label: '继续' }] }],
        },
      },
    });
    await runtime.respondToQuestion('question-1', [['__cancelled__']]);

    expect(respondToQuestion).toHaveBeenCalledWith({
      sessionId: 'opencode-new',
      requestId: 'question-1',
      answers: [[ASK_USER_QUESTION_IGNORED_MESSAGE]],
      answerMap: { q1: ASK_USER_QUESTION_IGNORED_MESSAGE },
      directory: 'D:/workspace/demo',
    });
    expect(emitted.at(-1)).toMatchObject({
      type: 'tool_finished', tool_use_id: 'question-1', content: '{"cancelled":true}', sequence: 2,
    });
    await runtime.shutdown();
  });

  it('finishes OpenCode subtasks before the terminal outcome', async () => {
    const { port, client } = createPort();
    const emitted: Array<Record<string, unknown>> = [];
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
      onEvent = input.onEvent;
      return { close: vi.fn() };
    });
    const runtime = new OpenCodeRuntime(createConfig(), port, {
      emitEvent: (event) => emitted.push(event as Record<string, unknown>),
      eventIdFactory: () => 'event-1',
    });

    await runtime.start();
    onEvent({
      type: 'session.tool.input.started',
      data: {
        sessionID: 'opencode-new',
        assistantMessageID: 'message-1',
        id: 'task-1',
        name: 'Task',
      },
    });
    onEvent({
      type: 'session.tool.called',
      data: {
        sessionID: 'opencode-new',
        assistantMessageID: 'message-1',
        id: 'task-1',
        input: { prompt: '检查测试', description: '检查测试', subagent_type: 'explore' },
      },
    });
    onEvent({ type: 'session.execution.succeeded', data: { sessionID: 'opencode-new' } });

    expect(emitted.map((event) => event.type)).toEqual([
      'tool_started', 'tool_finished', 'turn_finished',
    ]);
    expect(emitted.map((event) => event.sequence)).toEqual([0, 1, 2]);
    await runtime.shutdown();
  });

  it('routes subtask declarations and child-session traffic into subagent events', async () => {
    const { port, client } = createPort();
    const emitted: Array<Record<string, unknown>> = [];
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
      onEvent = input.onEvent;
      return { close: vi.fn() };
    });
    const runtime = new OpenCodeRuntime(createConfig(), port, {
      emitEvent: (event) => emitted.push(event as Record<string, unknown>),
      eventIdFactory: () => 'event-1',
    });

    await runtime.start();
    // Parent announces the task; tool progress binds the child session.
    onEvent({
      type: 'session.tool.input.started',
      data: {
        sessionID: 'opencode-new',
        assistantMessageID: 'message-1',
        id: 'task-1',
        name: 'Task',
      },
    });
    onEvent({
      type: 'session.tool.called',
      data: {
        sessionID: 'opencode-new',
        assistantMessageID: 'message-1',
        id: 'task-1',
        input: { prompt: '检查测试', description: '检查测试', subagent_type: 'explore' },
      },
    });
    onEvent({
      type: 'session.tool.progress',
      data: {
        sessionID: 'opencode-new',
        assistantMessageID: 'message-1',
        id: 'task-1',
        metadata: { sessionId: 'child-session-1' },
      },
    });
    // Child session streams reasoning/text.
    onEvent({
      type: 'session.reasoning.delta',
      data: { sessionID: 'child-session-1', assistantMessageID: 'cm1', ordinal: 0, delta: '正在检查' },
    });
    // Child finishes; the parent turn may now complete.
    onEvent({ type: 'session.execution.succeeded', data: { sessionID: 'child-session-1' } });
    onEvent({ type: 'session.execution.succeeded', data: { sessionID: 'opencode-new' } });

    const subagentEvents = emitted.filter((event) => String(event.type).startsWith('subagent_'));
    const upserts = subagentEvents.filter((event) => event.type === 'subagent_upsert');
    expect(upserts[0]).toMatchObject({
      subagent_id: 'task-1',
      provider: 'opencode',
      title: 'explore',
      status: 'running',
      session_id: 'codemux-session-1',
    });
    expect(upserts[upserts.length - 1]).toMatchObject({ subagent_id: 'task-1', status: 'completed' });
    const timelines = subagentEvents.filter((event) => event.type === 'subagent_timeline');
    expect(timelines.length).toBeGreaterThanOrEqual(1);
    expect(timelines.every((event) => (event as { subagent_id?: string }).subagent_id === 'task-1')).toBe(true);
    expect(timelines.some((event) => (event as { event?: { type?: string } }).event?.type === 'reasoning_delta')).toBe(true);
    // The parent timeline still ends with its own turn_finished; child traffic
    // never leaks into the parent stream.
    const parentTurnFinished = emitted.filter((event) => event.type === 'turn_finished');
    expect(parentTurnFinished).toHaveLength(1);
    expect(parentTurnFinished[0]).toMatchObject({ outcome: 'completed', session_id: 'codemux-session-1' });
    await runtime.shutdown();
  });

  it('fails running subagents when the runtime is interrupted', async () => {
    const { port, client } = createPort();
    const emitted: Array<Record<string, unknown>> = [];
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
      onEvent = input.onEvent;
      return { close: vi.fn() };
    });
    const runtime = new OpenCodeRuntime(createConfig(), port, {
      emitEvent: (event) => emitted.push(event as Record<string, unknown>),
      eventIdFactory: () => 'event-1',
    });

    await runtime.start();
    onEvent({
      type: 'session.tool.input.started',
      data: {
        sessionID: 'opencode-new',
        assistantMessageID: 'message-1',
        id: 'task-1',
        name: 'Task',
      },
    });
    onEvent({
      type: 'session.tool.called',
      data: {
        sessionID: 'opencode-new',
        assistantMessageID: 'message-1',
        id: 'task-1',
        input: { prompt: '检查测试', description: '检查测试', subagent_type: 'explore' },
        metadata: { sessionId: 'child-session-1' },
      },
    });

    await runtime.interrupt();

    // Stop also aborts the child session itself.
    expect(client.abort).toHaveBeenCalledWith('child-session-1');
    const failUpserts = emitted.filter((event) => event.type === 'subagent_upsert' && (event as { status?: string }).status === 'failed');
    expect(failUpserts).toHaveLength(1);
    expect(failUpserts[0]).toMatchObject({ subagent_id: 'task-1' });
    await runtime.shutdown();
  });

  it('aborts and emits a terminal timeout error when no progress events arrive before the idle timeout', async () => {
    vi.useFakeTimers();
    try {
      const { port, client } = createPort();
      client.prompt.mockResolvedValue(undefined);
      client.subscribe = vi.fn().mockResolvedValue({ close: vi.fn() });
      const emitted: unknown[] = [];
      const runtime = new OpenCodeRuntime(createConfig({ timeouts: { idle_timeout_ms: 25 } }), port, {
        emitEvent: (event) => emitted.push(event),
        eventIdFactory: () => 'event-timeout',
      } as any);

      await runtime.start();
      const sendPromise = runtime.sendInput('hello');
      await vi.advanceTimersByTimeAsync(25);
      await sendPromise;

      expect(client.abort).toHaveBeenCalledWith('opencode-new');
      expect(emitted).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'error', subtype: 'timeout' }),
        expect.objectContaining({ type: 'turn_finished', outcome: 'failed' }),
      ]));
    } finally {
      vi.useRealTimers();
    }
  });
  it('promotes a child free-tier failure to the active parent turn', async () => {
    vi.useFakeTimers();
    try {
      const { port, client } = createPort();
      client.prompt.mockResolvedValue(undefined);
      let onEvent: (event: unknown) => void = () => undefined;
      client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
        onEvent = input.onEvent;
        return { close: vi.fn() };
      });
      const emitted: Array<Record<string, unknown>> = [];
      const runtime = new OpenCodeRuntime(createConfig({ timeouts: { idle_timeout_ms: 25 } }), port, {
        emitEvent: (event) => emitted.push(event as Record<string, unknown>),
        eventIdFactory: () => 'event-provider-quota',
      } as any);

      await runtime.start();
      const sendPromise = runtime.sendInput('delegate research');
      onEvent({
        type: 'session.tool.input.started',
        data: {
          sessionID: 'opencode-new',
          assistantMessageID: 'msg-1',
          id: 'task-1',
          name: 'Task',
        },
      });
      onEvent({
        type: 'session.tool.called',
        data: {
          sessionID: 'opencode-new',
          assistantMessageID: 'msg-1',
          id: 'task-1',
          input: {},
          metadata: { parentSessionId: 'opencode-new', sessionId: 'child-session-1' },
        },
      });
      onEvent({ type: 'session.idle', data: { sessionID: 'opencode-new' } });
      onEvent({
        type: 'session.status',
        data: {
          sessionID: 'child-session-1',
          status: {
            type: 'retry',
            attempt: 1,
            message: 'Free usage exceeded, subscribe to Go',
            action: { reason: 'free_tier_limit' },
          },
        },
      });
      await Promise.resolve();

      try {
        expect(client.abort).toHaveBeenCalledWith('opencode-new');
        expect(emitted).toEqual(expect.arrayContaining([
          expect.objectContaining({
            type: 'tool_finished',
            tool_use_id: 'task-1',
            is_error: true,
            content: expect.stringContaining('Free usage exceeded'),
          }),
          expect.objectContaining({
            type: 'error',
            subtype: 'provider_quota',
            error: expect.stringContaining('Free usage exceeded'),
          }),
          expect.objectContaining({ type: 'turn_finished', outcome: 'failed' }),
        ]));
        expect(emitted).not.toEqual(expect.arrayContaining([
          expect.objectContaining({ type: 'turn_finished', outcome: 'completed' }),
        ]));
      } finally {
        onEvent({ type: 'session.execution.interrupted', data: { sessionID: 'opencode-new' } });
        await sendPromise;
      }
    } finally {
      vi.useRealTimers();
    }
  });
  it('re-arms the idle guard after progress events in the active session', async () => {
    vi.useFakeTimers();
    try {
      const { port, client } = createPort();
      client.prompt.mockResolvedValue(undefined);
      let onEvent: (event: unknown) => void = () => undefined;
      client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
        onEvent = input.onEvent;
        return { close: vi.fn() };
      });
      const runtime = new OpenCodeRuntime(createConfig({ timeouts: { idle_timeout_ms: 25 } }), port, {
        emitEvent: (event) => undefined,
      } as any);

      await runtime.start();
      const sendPromise = runtime.sendInput('keep streaming');
      await vi.advanceTimersByTimeAsync(20);
      onEvent({
        type: 'session.status',
        data: { sessionID: 'opencode-new', status: { type: 'busy' } },
      });
      await vi.advanceTimersByTimeAsync(10);

      expect(client.abort).not.toHaveBeenCalled();
      onEvent({ type: 'session.idle', data: { sessionID: 'opencode-new' } });
      await sendPromise;
    } finally {
      vi.useRealTimers();
    }
  });
  it('does not expire the turn while a permission is awaiting approval', async () => {
    vi.useFakeTimers();
    try {
      const { port, client } = createPort();
      client.prompt.mockResolvedValue(undefined);
      client.respondToPermission.mockResolvedValue(true);
      let onEvent: (event: unknown) => void = () => undefined;
      client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
        onEvent = input.onEvent;
        return { close: vi.fn() };
      });
      const emitted: unknown[] = [];
      const runtime = new OpenCodeRuntime(createConfig({ timeouts: { idle_timeout_ms: 25, approval_timeout_ms: 0 } }), port, {
        emitEvent: (event) => emitted.push(event),
        eventIdFactory: () => 'event-id',
      } as any);

      await runtime.start();
      const sendPromise = runtime.sendInput('hello');
      onEvent({
        type: 'permission.asked',
        data: { id: 'perm-1', sessionID: 'opencode-new', action: 'write', resources: [], save: [], message: 'edit file' },
      });

      await vi.advanceTimersByTimeAsync(2000);
      expect(client.abort).not.toHaveBeenCalled();
      expect(emitted.some((event) => (event as { type?: string }).type === 'turn_finished')).toBe(false);

      onEvent({ type: 'session.idle', data: { sessionID: 'opencode-new' } });
      await sendPromise;
    } finally {
      vi.useRealTimers();
    }
  });
  it('does not expire the turn while a tool is running, then re-arms the guard when it finishes', async () => {
    vi.useFakeTimers();
    try {
      const { port, client } = createPort();
      client.prompt.mockResolvedValue(undefined);
      let onEvent: (event: unknown) => void = () => undefined;
      client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
        onEvent = input.onEvent;
        return { close: vi.fn() };
      });
      const emitted: unknown[] = [];
      const runtime = new OpenCodeRuntime(createConfig({ timeouts: { idle_timeout_ms: 25 } }), port, {
        emitEvent: (event) => emitted.push(event),
        eventIdFactory: () => 'event-tool',
      } as any);

      await runtime.start();
      const sendPromise = runtime.sendInput('hello');

      // A long-running tool starts. This is the scenario where a build/install
      // produces no SSE progress for far longer than the idle window.
      onEvent({
        type: 'session.tool.input.started',
        data: {
          sessionID: 'opencode-new',
          assistantMessageID: 'msg-1',
          id: 'call-1',
          name: 'bash',
        },
      });
      onEvent({
        type: 'session.tool.called',
        data: {
          sessionID: 'opencode-new',
          assistantMessageID: 'msg-1',
          id: 'call-1',
          input: { command: 'cargo build' },
        },
      });

      // Far past the idle window, but the tool is still running: the guard
      // must stay suspended and must NOT abort the session.
      await vi.advanceTimersByTimeAsync(2000);
      expect(client.abort).not.toHaveBeenCalled();
      expect(emitted.some((event) => (event as { type?: string }).type === 'turn_finished')).toBe(false);

      // The tool finishes. The guard re-arms; with no further progress and no
      // terminal event, the idle window now elapses and the turn is aborted.
      onEvent({
        type: 'session.tool.success',
        data: {
          sessionID: 'opencode-new',
          assistantMessageID: 'msg-1',
          id: 'call-1',
          content: [{ type: 'text', text: 'done' }],
        },
      });

      await vi.advanceTimersByTimeAsync(26);
      expect(client.abort).toHaveBeenCalledWith('opencode-new');
      expect(emitted.some((event) => (event as { type?: string }).type === 'turn_finished')).toBe(true);

      await sendPromise;
    } finally {
      vi.useRealTimers();
    }
  });
  it('re-arms the idle guard after an answered permission expires the turn', async () => {
    vi.useFakeTimers();
    try {
      const { port, client } = createPort();
      client.prompt.mockResolvedValue(undefined);
      client.respondToPermission.mockResolvedValue(true);
      let onEvent: (event: unknown) => void = () => undefined;
      client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
        onEvent = input.onEvent;
        return { close: vi.fn() };
      });
      const emitted: unknown[] = [];
      const runtime = new OpenCodeRuntime(createConfig({ timeouts: { idle_timeout_ms: 25, approval_timeout_ms: 0 } }), port, {
        emitEvent: (event) => emitted.push(event),
        eventIdFactory: () => 'event-rearm',
      } as any);

      await runtime.start();
      const sendPromise = runtime.sendInput('hello');
      onEvent({
        type: 'permission.asked',
        data: { id: 'perm-1', sessionID: 'opencode-new', action: 'write', resources: [], save: [], message: 'edit file' },
      });

      await vi.advanceTimersByTimeAsync(100);
      expect(client.abort).not.toHaveBeenCalled();

      await runtime.respondToPermission('perm-1', 'once', 'codemux-session-1');

      await vi.advanceTimersByTimeAsync(26);
      expect(client.abort).toHaveBeenCalledWith('opencode-new');
      expect(emitted.some((event) => (event as { type?: string }).type === 'turn_finished')).toBe(true);

      await sendPromise;
    } finally {
      vi.useRealTimers();
    }
  });

  it('registers native permission requests before emitting a unified permission event', async () => {
    const { port, client } = createPort();
    const emitted: unknown[] = [];
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
      onEvent = input.onEvent;
      return { close: vi.fn() };
    });
    const runtime = new OpenCodeRuntime(createConfig(), port, { agentId: 'agent-1', emitEvent: (event) => emitted.push(event), eventIdFactory: () => 'event-1' });
    await runtime.start();

    const rawPermission = { id: 'permission-1', sessionID: 'opencode-new', action: 'future_permission', message: 'Do something', resources: ['a.txt'], save: [], metadata: { path: 'a.txt' } };
    onEvent({ type: 'permission.asked', data: rawPermission });

    expect(runtime.permissions.get('permission-1')).toMatchObject({ permissionType: 'future_permission', raw: rawPermission });
    expect(emitted).toContainEqual(expect.objectContaining({
      type: 'permission_requested',
      request_id: 'permission-1',
      agent_id: 'agent-1',
      session_id: 'codemux-session-1',
      opencode_session_id: 'opencode-new',
      permission_type: 'future_permission',
      description: 'Do something',
      metadata: { path: 'a.txt', resources: ['a.txt'] },
    }));
    await runtime.respondToPermission('permission-1', { approved: true });
    expect(client.respondToPermission).toHaveBeenCalledWith({ sessionId: 'opencode-new', requestId: 'permission-1', response: 'once' });
    await runtime.shutdown();
  });

  it('registers and responds to the permission.asked event emitted by current OpenCode runtimes', async () => {
    const { port, client } = createPort();
    const emitted: unknown[] = [];
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
      onEvent = input.onEvent;
      return { close: vi.fn() };
    });
    const runtime = new OpenCodeRuntime(createConfig(), port, { emitEvent: (event) => emitted.push(event) });
    await runtime.start();

    const rawPermission = {
      id: 'permission-asked-1',
      sessionID: 'opencode-new',
      action: 'external_directory',
      metadata: { filepath: 'C:\\Users\\user\\.agents' },
      resources: ['C:\\Users\\user\\.agents\\**'],
      save: ['*'],
      tool: { messageID: 'message-1', callID: 'call-1' },
    };
    onEvent({ type: 'permission.asked', data: rawPermission });

    expect(runtime.permissions.get('permission-asked-1')).toMatchObject({
      permissionType: 'external_directory',
      raw: rawPermission,
    });
    expect(emitted).toContainEqual(expect.objectContaining({
      type: 'permission_requested',
      request_id: 'permission-asked-1',
      permission_type: 'external_directory',
      description: 'external_directory',
      metadata: {
        ...rawPermission.metadata,
        resources: rawPermission.resources,
        save: rawPermission.save,
        tool: rawPermission.tool,
      },
    }));
    await runtime.respondToPermission('permission-asked-1', 'once');
    expect(client.respondToPermission).toHaveBeenCalledWith({
      sessionId: 'opencode-new',
      requestId: 'permission-asked-1',
      response: 'once',
    });
    await runtime.shutdown();
  });

  it('cancels pending permissions during interrupt without calling native response twice', async () => {
    const { port, client } = createPort();
    const emitted: unknown[] = [];
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
      onEvent = input.onEvent;
      return { close: vi.fn() };
    });
    const runtime = new OpenCodeRuntime(createConfig(), port, { emitEvent: (event) => emitted.push(event) });
    await runtime.start();
    onEvent({ type: 'permission.asked', data: { id: 'permission-1', sessionID: 'opencode-new', action: 'read', resources: [], save: [], message: 'Read' } });
    await runtime.interrupt();
    expect(runtime.permissions.size).toBe(0);
    expect(client.respondToPermission).toHaveBeenCalledTimes(1);
    await runtime.shutdown();
    expect(client.respondToPermission).toHaveBeenCalledTimes(1);
  });

  it('blocks new permission registrations during interrupt and leaves no pending requests', async () => {
    const { port, client } = createPort();
    let onEvent!: (event: unknown) => void;
    let resolveCancellation!: () => void;
    const cancellation = new Promise<boolean>((resolve) => { resolveCancellation = () => resolve(true); });
    client.respondToPermission = vi.fn().mockReturnValue(cancellation);
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
      onEvent = input.onEvent;
      return { close: vi.fn() };
    });
    const runtime = new OpenCodeRuntime(createConfig(), port);
    await runtime.start();
    onEvent({ type: 'permission.asked', data: { id: 'permission-1', sessionID: 'opencode-new', action: 'read', resources: [], save: [], message: 'Read' } });

    const interrupt = runtime.interrupt();
    await vi.waitFor(() => expect(client.respondToPermission).toHaveBeenCalledTimes(1));
    onEvent({ type: 'permission.asked', data: { id: 'permission-2', sessionID: 'opencode-new', action: 'write', resources: [], save: [], message: 'Write' } });
    expect(runtime.permissions.size).toBe(0);
    resolveCancellation();
    await interrupt;
    expect(runtime.permissions.size).toBe(0);
    await runtime.shutdown();
  });

  it('updates changed permission payloads and emits one event per changed payload', async () => {
    const { port, client } = createPort();
    const emitted: unknown[] = [];
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
      onEvent = input.onEvent;
      return { close: vi.fn() };
    });
    const runtime = new OpenCodeRuntime(createConfig(), port, { emitEvent: (event) => emitted.push(event) });
    await runtime.start();
    const first = { type: 'permission.asked', data: { id: 'permission-1', sessionID: 'opencode-new', action: 'read', resources: ['a.txt'], save: [], message: 'Read' } };
    const changed = { type: 'permission.asked', data: { id: 'permission-1', sessionID: 'opencode-new', action: 'write', resources: ['b.txt'], save: [], message: 'Write' } };
    onEvent(first);
    onEvent(first);
    onEvent(changed);

    expect(emitted.filter((event) => (event as { type?: string }).type === 'permission_requested')).toHaveLength(2);
    expect(runtime.permissions.get('permission-1')).toMatchObject({ permissionType: 'write', description: 'Write', raw: changed.data });
    await runtime.shutdown();
  });

  it('re-registers a changed payload without native identity after timeout while suppressing the old replay', async () => {
    vi.useFakeTimers();
    try {
      const { port, client } = createPort();
      const emitted: unknown[] = [];
      let onEvent!: (event: unknown) => void;
      client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
        onEvent = input.onEvent;
        return { close: vi.fn() };
      });
      const runtime = new OpenCodeRuntime(createConfig(), port, {
        emitEvent: (event) => emitted.push(event),
        permissionTimeoutMs: 25,
      });
      await runtime.start();

      const payloadA = { id: 'permission-1', sessionID: 'opencode-new', action: 'read', resources: ['a.txt'], save: [], message: 'Read' };
      const payloadB = { id: 'permission-1', sessionID: 'opencode-new', action: 'write', resources: ['b.txt'], save: [], message: 'Write' };
      onEvent({ type: 'permission.asked', data: payloadA });
      await vi.advanceTimersByTimeAsync(25);
      expect(runtime.permissions.size).toBe(0);

      onEvent({ type: 'permission.asked', data: payloadA });
      expect(emitted.filter((event) => (event as { type?: string }).type === 'permission_requested')).toHaveLength(1);
      expect(runtime.permissions.size).toBe(0);

      onEvent({ type: 'permission.asked', data: payloadB });
      expect(emitted.filter((event) => (event as { type?: string }).type === 'permission_requested')).toHaveLength(2);
      expect(runtime.permissions.get('permission-1')).toMatchObject({
        permissionType: 'write',
        raw: payloadB,
      });
      await runtime.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps permission registration closed until reset cleanup completes', async () => {
    const { port, client } = createPort();
    let onEvent!: (event: unknown) => void;
    let resolveCancellation!: () => void;
    const cancellation = new Promise<boolean>((resolve) => { resolveCancellation = () => resolve(true); });
    client.respondToPermission = vi.fn().mockReturnValue(cancellation);
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
      onEvent = input.onEvent;
      return { close: vi.fn() };
    });
    const runtime = new OpenCodeRuntime(createConfig(), port);
    await runtime.start();
    onEvent({ type: 'permission.asked', data: { id: 'permission-1', sessionID: 'opencode-new', action: 'read', resources: [], save: [], message: 'Read' } });

    const reset = runtime.resetSession();
    await vi.waitFor(() => expect(client.respondToPermission).toHaveBeenCalledTimes(1));
    onEvent({ type: 'permission.asked', data: { id: 'permission-2', sessionID: 'opencode-new', action: 'write', resources: [], save: [], message: 'Write' } });
    expect(runtime.permissions.size).toBe(0);
    resolveCancellation();
    await reset;
    expect(runtime.permissions.size).toBe(0);
    await runtime.shutdown();
  });

  it('bounds shutdown while native permission rejection hangs', async () => {
    const { port, client } = createPort();
    let onEvent!: (event: unknown) => void;
    client.respondToPermission = vi.fn().mockImplementation(() => new Promise<boolean>(() => {}));
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
      onEvent = input.onEvent;
      return { close: vi.fn() };
    });
    const runtime = new OpenCodeRuntime(createConfig(), port, { nativeResponseTimeoutMs: 20 });
    await runtime.start();
    onEvent({ type: 'permission.asked', data: { id: 'permission-1', sessionID: 'opencode-new', action: 'read', resources: [], save: [], message: 'Read' } });

    await expect(runtime.shutdown()).resolves.toBeUndefined();
    expect(runtime.permissions.size).toBe(0);
    expect(client.respondToPermission).toHaveBeenCalledTimes(1);
  });

  it('subscribes to SDK events, normalizes them, and deduplicates repeated events', async () => {
    const { port, client } = createPort();
    const emitted: unknown[] = [];
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
      onEvent = input.onEvent;
      return { close: vi.fn().mockResolvedValue(undefined) };
    });
    const runtime = new OpenCodeRuntime(createConfig(), port, { agentId: 'agent-1', emitEvent: (event) => emitted.push(event) });

    await runtime.start();
    const event = { type: 'session.text.ended', id: 'event-1', data: { sessionID: 'opencode-new', assistantMessageID: 'message-1', ordinal: 0, text: 'hi' } };
    onEvent(event);
    onEvent(event);

    await vi.waitFor(() => expect(emitted).toHaveLength(1));
    expect(emitted[0]).toMatchObject({ type: 'assistant_message', agent_id: 'agent-1', session_id: 'codemux-session-1', agent_session_id: 'opencode-new', sequence: 0 });
    await runtime.shutdown();
    expect(client.subscribe).toHaveBeenCalledWith(expect.objectContaining({ cwd: 'D:/workspace/demo' }));
  });
  it('starts an isolated server before creating a new session and returns the mapping', async () => {
    const { port, client } = createPort();
    const runtime = new OpenCodeRuntime(createConfig(), port);

    const mapping = await runtime.start();

    expect(port.start).toHaveBeenCalledWith({ cwd: 'D:/workspace/demo', provider: 'codemux-openai', model: 'gpt-5', apiKey: 'secret-key', baseUrl: 'https://provider.example/v1', credentialSource: 'codemux', runtimeRef: sdkMocks.runtimeRef, serverCloseTimeoutMs: 10_000 });
    expect(client.createSession).toHaveBeenCalledWith({ cwd: 'D:/workspace/demo' });
    expect(mapping).toEqual<OpenCodeSessionMapping>({
      sessionId: 'codemux-session-1',
      agentSessionId: 'opencode-new',
      runtimeGeneration: 1,
    });
  });

  it('forwards declared input modalities to the SDK port via modelLimits', async () => {
    const { port } = createPort();
    const runtime = new OpenCodeRuntime(createConfig({
      modelLimits: { inputModalities: ['text', 'image'] },
    }), port);

    await runtime.start();

    expect(port.start).toHaveBeenCalledWith(expect.objectContaining({
      modelLimits: { inputModalities: ['text', 'image'] },
    }));
    await runtime.shutdown();
  });

  it('reuses one start promise for concurrent start calls', async () => {
    const { port, server, client } = createPort();
    const startResources = deferred<{ server: typeof server; client: typeof client }>();
    port.start.mockReturnValueOnce(startResources.promise);
    const runtime = new OpenCodeRuntime(createConfig(), port);

    const firstStart = runtime.start();
    const secondStart = runtime.start();
    expect(secondStart).toBe(firstStart);
    expect(port.start).toHaveBeenCalledTimes(0);

    startResources.resolve({ server, client });
    await expect(firstStart).resolves.toEqual({
      sessionId: 'codemux-session-1',
      agentSessionId: 'opencode-new',
      runtimeGeneration: 1,
    });
    expect(port.start).toHaveBeenCalledTimes(1);
  });

  it('serializes shutdown after an in-flight start without reviving the runtime', async () => {
    const { port, server, client } = createPort();
    const startResources = deferred<{ server: typeof server; client: typeof client }>();
    port.start.mockReturnValueOnce(startResources.promise);
    const runtime = new OpenCodeRuntime(createConfig(), port);

    const startPromise = runtime.start();
    const shutdownPromise = runtime.shutdown();
    startResources.resolve({ server, client });

    await expect(startPromise).resolves.toBeDefined();
    await expect(shutdownPromise).resolves.toBeUndefined();
    expect(server.close).toHaveBeenCalledTimes(1);
    await expect(runtime.start()).rejects.toThrow('OpenCode runtime cannot start in state disposed');
    expect(port.start).toHaveBeenCalledTimes(1);
  });

  it('rejects new prompts once shutdown has been requested', async () => {
    const { port, server } = createPort();
    const runtime = new OpenCodeRuntime(createConfig(), port);
    await runtime.start();

    const shutdownPromise = runtime.shutdown();
    await expect(runtime.sendInput('late prompt')).rejects.toThrow('OpenCode runtime is shutting down');
    await expect(shutdownPromise).resolves.toBeUndefined();
    expect(server.close).toHaveBeenCalledTimes(1);
  });
  it('fails start and runs cleanup when event subscription initialization rejects', async () => {
    const { port, client, server } = createPort();
    client.subscribe = vi.fn().mockRejectedValue(new Error('subscribe unavailable'));
    const runtime = new OpenCodeRuntime(createConfig(), port);
    await expect(runtime.start()).rejects.toThrow('subscribe unavailable');
    expect(server.close).toHaveBeenCalledTimes(1);
  });
  it('restores an existing session and never creates a replacement when restoration fails', async () => {
    const { port, client } = createPort();
    client.restoreSession.mockRejectedValue(new Error('session not found'));
    const runtime = new OpenCodeRuntime(createConfig({ agentSessionId: 'opencode-missing' }), port);

    await expect(runtime.start()).rejects.toThrow(
      'Failed to restore OpenCode session "opencode-missing": session not found',
    );
    expect(client.createSession).not.toHaveBeenCalled();
    await expect(runtime.start()).rejects.toThrow('Failed to restore OpenCode session "opencode-missing": session not found');
    expect(client.createSession).not.toHaveBeenCalled();
  });

  it('normalizes conflicting prompt and payload text using the command prompt as the source of truth', async () => {
    const { port, client } = createPort();
    const runtime = new OpenCodeRuntime(createConfig(), port);
    await runtime.start();
    const inputPayload: AgentInputPayload = { text: 'payload text', images: [] };

    await runtime.sendInput('prompt text', inputPayload);

    expect(client.prompt).toHaveBeenCalledWith({
      sessionId: 'opencode-new',
      prompt: 'prompt text',
      inputPayload: {
        text: 'prompt text',
        attachments: [],
        images: [],
      },
      images: [],
      provider: 'codemux-openai',
      model: 'gpt-5',
      agent: 'build',
    });
  });

  it('routes /compact through the native OpenCode compaction API and waits for completion', async () => {
    const { port, client } = createPort();
    const emitted: unknown[] = [];
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
      onEvent = input.onEvent;
      return { close: vi.fn() };
    });
    const runtime = new OpenCodeRuntime(createConfig(), port, { emitEvent: (event) => emitted.push(event) });
    await runtime.start();

    const compactPromise = runtime.sendInput('/compact');
    await vi.waitFor(() => expect(client.compactSession).toHaveBeenCalledWith({
      cwd: 'D:/workspace/demo',
      sessionId: 'opencode-new',
      provider: 'codemux-openai',
      model: 'gpt-5',
    }));
    expect(client.prompt).not.toHaveBeenCalled();

    onEvent({
      type: 'session.compaction.started',
      data: { sessionID: 'opencode-new', reason: 'manual' },
    });
    onEvent({
      type: 'session.compaction.ended',
      data: { sessionID: 'opencode-new', reason: 'manual' },
    });
    await compactPromise;

    expect(emitted).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'system_event', subtype: 'compact_boundary' }),
      expect.objectContaining({ type: 'turn_finished', outcome: 'completed' }),
    ]));
    await runtime.shutdown();
  });

  it('deletes the native OpenCode session through the client port', async () => {
    const { port, client } = createPort();
    const runtime = new OpenCodeRuntime(createConfig(), port);
    await runtime.start();

    await runtime.deleteSession('opencode-new');

    expect(client.deleteSession).toHaveBeenCalledWith({ cwd: 'D:/workspace/demo', sessionId: 'opencode-new' });
  });

  it('forks the native OpenCode session at a provider message', async () => {
    const { port, client } = createPort();
    const runtime = new OpenCodeRuntime(createConfig(), port);
    await runtime.start();

    await expect(runtime.forkSession(
      'opencode-new',
      undefined,
      undefined,
      'assistant-message-1',
    )).resolves.toBe('opencode-forked');

    expect(client.forkSession).toHaveBeenCalledWith({
      cwd: 'D:/workspace/demo',
      sessionId: 'opencode-new',
      messageId: 'assistant-message-1',
    });
  });

  it('rejects an OpenCode fork while a turn is active', async () => {
    const { port, client } = createPort();
    const runtime = new OpenCodeRuntime(createConfig(), port);
    await runtime.start();
    const pending = deferred<void>();
    client.prompt.mockReturnValueOnce(pending.promise);

    const input = runtime.sendInput('keep running');
    await vi.waitFor(() => expect(client.prompt).toHaveBeenCalled());

    await expect(runtime.forkSession(undefined, undefined, undefined, 'assistant-message-1'))
      .rejects.toThrow('Cannot fork while an OpenCode turn is active');
    pending.resolve();
    await input;
  });

  it('sends text and image payloads to the adapter without exposing SDK objects', async () => {
    const { port, client } = createPort();
    const runtime = new OpenCodeRuntime(createConfig(), port);
    await runtime.start();
    const inputPayload: AgentInputPayload = {
      text: 'hello',
      images: [{ name: 'diagram.png', mediaType: 'image/png', dataUrl: 'data:image/png;base64,abc' }],
    };

    await expect(runtime.sendInput('hello', inputPayload)).resolves.toBeUndefined();
    expect(client.prompt).toHaveBeenCalledWith({
      sessionId: 'opencode-new',
      prompt: 'hello',
      inputPayload: {
        text: 'hello',
        attachments: [{
          type: 'image',
          name: 'diagram.png',
          mediaType: 'image/png',
          dataUrl: 'data:image/png;base64,abc',
          size: undefined,
        }],
        images: [{
          name: 'diagram.png',
          mediaType: 'image/png',
          dataUrl: 'data:image/png;base64,abc',
          size: undefined,
        }],
      },
      images: [{
        name: 'diagram.png',
        mediaType: 'image/png',
        dataUrl: 'data:image/png;base64,abc',
        size: undefined,
      }],
      provider: 'codemux-openai',
      model: 'gpt-5',
      agent: 'build',
    });
  });

  it('bounds official adapter startup cleanup and preserves the server for runtime retry', async () => {
    const serverClose = vi.fn(() => new Promise<void>(() => undefined));
    openCodeServerLauncher.spawn = sdkMocks.createServer;
    sdkMocks.createServer.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4098',
      password: 'mock-password',
      close: serverClose,
    });
    sdkMocks.createClient.mockImplementationOnce(() => {
      throw new Error('client initialization failed');
    });
    const runtime = new OpenCodeRuntime(createConfig(), officialOpenCodeSdkPort, {
      serverCloseTimeoutMs: 10,
    });

    const startedAt = Date.now();
    const startError = await runtime.start().catch((error: unknown) => error);
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(500);
    expect(startError).toBeInstanceOf(AggregateError);
    expect(serverClose).toHaveBeenCalledTimes(1);
    await runtime.shutdown().catch(() => undefined);
    expect(serverClose).toHaveBeenCalledTimes(2);
  });
  it('maps the official adapter prompt body and images to OpenCode 2.x prompt files', async () => {
    openCodeServerLauncher.spawn = sdkMocks.createServer;
    sdkMocks.prompt.mockClear();
    sdkMocks.switchModel.mockClear();
    const resources = await officialOpenCodeSdkPort.start({ cwd: 'D:/workspace/demo', provider: 'codemux-openai', model: 'model-1', credentialSource: 'none', runtimeRef: sdkMocks.runtimeRef });

    await resources.client.prompt({
      sessionId: 'opencode-new',
      prompt: 'fallback text',
      inputPayload: { text: 'payload text', images: [] },
      images: [{ name: 'diagram.png', mediaType: 'image/png', dataUrl: 'data:image/png;base64,abc' }],
      provider: 'codemux-openai',
      model: 'gpt-5',
    });

    expect(sdkMocks.switchModel).toHaveBeenCalledWith({
      sessionID: 'opencode-new',
      model: { providerID: 'codemux-openai', id: 'gpt-5' },
    });
    expect(sdkMocks.prompt).toHaveBeenCalledWith({
      sessionID: 'opencode-new',
      text: 'payload text',
      files: [
        { uri: 'data:image/png;base64,abc', source: { type: 'inline' }, name: 'diagram.png' },
      ],
    });
  });

  it('propagates SDK errors from session.create', async () => {
    openCodeServerLauncher.spawn = sdkMocks.createServer;
    sdkMocks.client.session.create.mockRejectedValueOnce(new Error('session unavailable'));
    const resources = await officialOpenCodeSdkPort.start({ cwd: 'D:/workspace/demo', provider: 'codemux-openai', model: 'model-1', credentialSource: 'none', runtimeRef: sdkMocks.runtimeRef });

    await expect(resources.client.createSession({ cwd: 'D:/workspace/demo' })).rejects.toThrow(
      'session unavailable',
    );
  });
  it('interrupts an active task and treats abort rejection as an expected interruption', async () => {
    const { port, client } = createPort();
    let rejectPrompt!: (reason: unknown) => void;
    client.prompt.mockReturnValueOnce(new Promise<void>((_, reject) => { rejectPrompt = reject; }));
    const runtime = new OpenCodeRuntime(createConfig(), port);
    await runtime.start();

    const sendPromise = runtime.sendInput('long task');
    await vi.waitFor(() => expect(client.prompt).toHaveBeenCalled());
    await expect(runtime.interrupt()).resolves.toBeUndefined();
    rejectPrompt(new DOMException('The operation was aborted', 'AbortError'));
    await expect(sendPromise).resolves.toBeUndefined();
    expect(client.abort).toHaveBeenCalledWith('opencode-new');
  });

  it('steers an active task with a second prompt without replacing the active task', async () => {
    const { port, client } = createPort();
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
      onEvent = input.onEvent;
      return { close: vi.fn() };
    });
    const runtime = new OpenCodeRuntime(createConfig(), port);
    await runtime.start();

    const sendPromise = runtime.sendInput('long task');
    await vi.waitFor(() => expect(client.prompt).toHaveBeenCalledTimes(1));
    await runtime.steerActiveTurn('focus on tests');
    expect(client.prompt).toHaveBeenCalledTimes(2);
    expect(client.prompt.mock.calls[1]?.[0]).toMatchObject({
      sessionId: 'opencode-new',
      prompt: 'focus on tests',
      agent: 'build',
    });
    await expect(runtime.sendInput('another turn')).rejects.toThrow(/already has an active task/);

    onEvent({ type: 'session.idle', id: 'idle-1', data: { sessionID: 'opencode-new' } });
    await sendPromise;
    await runtime.shutdown();
  });

  it('continues cleanup after interrupt and active task failures, then aggregates errors', async () => {
    const { port, server, client } = createPort();
    let rejectPrompt!: (reason: unknown) => void;
    client.prompt.mockReturnValueOnce(new Promise<void>((_, reject) => { rejectPrompt = reject; }));
    client.abort.mockRejectedValueOnce(new Error('interrupt failed'));
    server.close.mockRejectedValueOnce(new Error('server close failed'));
    const runtime = new OpenCodeRuntime(createConfig(), port);
    await runtime.start();

    void runtime.sendInput('long task').catch(() => undefined);
    await vi.waitFor(() => expect(client.prompt).toHaveBeenCalled());
    rejectPrompt(new Error('active task failed'));

    const cleanupError = await runtime.shutdown().catch((error: unknown) => error);
    expect(cleanupError).toBeInstanceOf(AggregateError);
    expect(String(cleanupError)).toContain('OpenCode runtime cleanup failed');
    expect(server.close).toHaveBeenCalledTimes(1);

    await expect(runtime.shutdown()).resolves.toBeUndefined();
    expect(server.close).toHaveBeenCalledTimes(2);
  });

  it('bounds cleanup when the active task never settles and abort fails', async () => {
    const { port, server, client } = createPort();
    client.prompt.mockReturnValueOnce(new Promise<void>(() => undefined));
    client.abort.mockRejectedValueOnce(new Error('abort failed'));
    const runtime = new OpenCodeRuntime(createConfig(), port, {
      activeTaskTimeoutMs: 10,
    });
    await runtime.start();
    void runtime.sendInput('never ending task');
    await vi.waitFor(() => expect(client.prompt).toHaveBeenCalled());

    const startedAt = Date.now();
    const cleanupError = await runtime.shutdown().catch((error: unknown) => error);
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(500);
    expect(cleanupError).toBeInstanceOf(AggregateError);
    const cleanupMessages = (cleanupError as AggregateError).errors.map((error) => String(error)).join('\n');
    expect(cleanupMessages).toContain('OpenCode active task cleanup timed out after 10ms');
    expect(cleanupMessages).toContain('abort failed');
    expect(server.close).toHaveBeenCalledTimes(1);
  });

  it('times out a hanging server close, retains it, and retries cleanup', async () => {
    const { port, server } = createPort();
    server.close
      .mockImplementationOnce(() => new Promise<void>(() => undefined))
      .mockResolvedValueOnce(undefined);
    const runtime = new OpenCodeRuntime(createConfig(), port, {
      serverCloseTimeoutMs: 10,
    });
    await runtime.start();

    const cleanupError = await runtime.shutdown().catch((error: unknown) => error);
    expect(cleanupError).toBeInstanceOf(AggregateError);
    expect((cleanupError as AggregateError).errors.map(String).join('\n')).toContain(
      'OpenCode server close timed out after 10ms',
    );
    expect(server.close).toHaveBeenCalledTimes(1);

    await expect(runtime.shutdown()).resolves.toBeUndefined();
    expect(server.close).toHaveBeenCalledTimes(2);
    await expect(runtime.start()).rejects.toThrow('OpenCode runtime cannot start in state disposed');
  });

  it('does not start a new server after dispose and remains idempotent', async () => {
    const { port, server, client } = createPort();
    const runtime = new OpenCodeRuntime(createConfig(), port);
    await runtime.start();

    await runtime.shutdown();
    await runtime.dispose();
    await runtime.shutdown();

    expect(client.abort).not.toHaveBeenCalled();
    expect(server.close).toHaveBeenCalledTimes(1);
    expect(port.start).toHaveBeenCalledTimes(1);
    await expect(runtime.start()).rejects.toThrow('OpenCode runtime cannot start in state disposed');
    await expect(runtime.sendInput('after dispose')).rejects.toThrow('OpenCode runtime is not started');
  });

  it('recovers to a retryable state when sdk.start fails after creating partial resources', async () => {
    const { port, server, client } = createPort();
    const startFailure = Object.assign(new Error('client creation failed'), {
      resources: { server, client },
    }) as OpenCodeSdkStartFailure;
    port.start
      .mockRejectedValueOnce(startFailure)
      .mockResolvedValueOnce({ server, client });
    const runtime = new OpenCodeRuntime(createConfig(), port);

    await expect(runtime.start()).rejects.toThrow('client creation failed');
    expect(server.close).toHaveBeenCalledTimes(1);
    await expect(runtime.start()).resolves.toEqual({
      sessionId: 'codemux-session-1',
      agentSessionId: 'opencode-new',
      runtimeGeneration: 1,
    });
    expect(port.start).toHaveBeenCalledTimes(2);
  });

  it('retains a server when session startup and its close both fail, then shuts it down on retry', async () => {
    const { port, server, client } = createPort();
    client.createSession.mockRejectedValueOnce(new Error('session creation failed'));
    server.close
      .mockRejectedValueOnce(new Error('server close failed'))
      .mockResolvedValue(undefined);
    const runtime = new OpenCodeRuntime(createConfig(), port);

    await expect(runtime.start()).rejects.toThrow('OpenCode start failed and cleanup failed');
    expect(port.start).toHaveBeenCalledTimes(1);
    await expect(runtime.start()).rejects.toThrow('OpenCode runtime cannot start in state cleanup_failed');

    await expect(runtime.shutdown()).resolves.toBeUndefined();
    expect(server.close).toHaveBeenCalledTimes(2);
    expect(port.start).toHaveBeenCalledTimes(1);
  });

  it('resetSession clears the current session and allows a new one on the next start', async () => {
    const { port, client } = createPort();
    const runtime = new OpenCodeRuntime(createConfig(), port);
    await runtime.start();

    await runtime.resetSession();
    await runtime.start();

    expect(client.createSession).toHaveBeenCalledTimes(2);
  });

  it('filters events from old and unrelated OpenCode sessions', async () => {
    const { port, client } = createPort();
    const emitted: unknown[] = [];
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => { onEvent = input.onEvent; return { close: vi.fn() }; });
    const runtime = new OpenCodeRuntime(createConfig(), port, { emitEvent: (event) => emitted.push(event) });
    await runtime.start();
    onEvent({ type: 'session.text.ended', data: { sessionID: 'old-session', assistantMessageID: 'm', ordinal: 0, text: 'old' } });
    onEvent({ type: 'session.text.ended', data: { sessionID: 'other-session', assistantMessageID: 'm', ordinal: 0, text: 'other' } });
    onEvent({ type: 'session.text.ended', data: { sessionID: 'opencode-new', assistantMessageID: 'm', ordinal: 0, text: 'current' } });
    await vi.waitFor(() => expect(emitted).toHaveLength(1));
    expect(emitted[0]).toMatchObject({ type: 'assistant_message', content: [{ text: 'current' }] });
    await runtime.shutdown();
  });

  it('suppresses compaction summary stream output until session.compaction.ended clears the gate', async () => {
    const { port, client } = createPort();
    const emitted: unknown[] = [];
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => { onEvent = input.onEvent; return { close: vi.fn() }; });
    const runtime = new OpenCodeRuntime(createConfig(), port, { emitEvent: (event) => emitted.push(event) });
    await runtime.start();

    onEvent({ type: 'session.step.started', data: { sessionID: 'opencode-new', assistantMessageID: 'assistant-before' } });
    onEvent({ type: 'session.compaction.started', data: { sessionID: 'opencode-new', reason: 'auto' } });
    onEvent({ type: 'session.text.delta', data: { sessionID: 'opencode-new', assistantMessageID: 'assistant-summary', ordinal: 0, delta: 'SUMMARY' } });
    onEvent({ type: 'session.text.ended', data: { sessionID: 'opencode-new', assistantMessageID: 'assistant-summary', ordinal: 0, text: 'SUMMARY' } });
    onEvent({ type: 'session.compaction.ended', data: { sessionID: 'opencode-new', reason: 'auto' } });
    onEvent({ type: 'session.text.ended', data: { sessionID: 'opencode-new', assistantMessageID: 'assistant-answer', ordinal: 0, text: 'ANSWER' } });

    await vi.waitFor(() => expect(emitted.some((event) => JSON.stringify(event).includes('ANSWER'))).toBe(true));
    expect(emitted.some((event) => JSON.stringify(event).includes('SUMMARY'))).toBe(false);
    await runtime.shutdown();
  });

  it('emits one terminal result and ignores late tool starts and duplicate interruption', async () => {
    const { port, client } = createPort();
    const emitted: unknown[] = [];
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => { onEvent = input.onEvent; return { close: vi.fn() }; });
    const runtime = new OpenCodeRuntime(createConfig(), port, { emitEvent: (event) => emitted.push(event) });
    await runtime.start();
    const complete = { type: 'session.execution.succeeded', data: { sessionID: 'opencode-new' } };
    onEvent(complete);
    onEvent({ type: 'session.execution.failed', data: { sessionID: 'opencode-new', error: { name: 'UnknownError', data: { message: 'late error' } } } });
    onEvent({ type: 'session.tool.success', data: { sessionID: 'opencode-new', assistantMessageID: 'm', id: 'call-1', content: [{ type: 'text', text: 'done' }] } });
    onEvent({ type: 'session.tool.called', data: { sessionID: 'opencode-new', assistantMessageID: 'm', id: 'call-1', name: 'bash', input: {} } });
    await vi.waitFor(() => expect(emitted.filter((event) => (event as { type?: string }).type === 'turn_finished')).toHaveLength(1));
    expect(emitted.filter((event) => (event as { type?: string }).type === 'tool_started')).toHaveLength(0);
    await runtime.shutdown();
  });

  it('clears event state when resetting to a new OpenCode session', async () => {
    const { port, client } = createPort();
    const emitted: unknown[] = [];
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => { onEvent = input.onEvent; return { close: vi.fn() }; });
    const runtime = new OpenCodeRuntime(createConfig(), port, { emitEvent: (event) => emitted.push(event) });
    await runtime.start();
    const oldEvent = { type: 'session.text.ended', data: { sessionID: 'opencode-new', assistantMessageID: 'm', ordinal: 0, text: 'first' } };
    onEvent(oldEvent);
    await runtime.resetSession();
    client.createSession.mockResolvedValueOnce({ id: 'opencode-reset' });
    await runtime.start();
    onEvent({ type: 'session.text.ended', data: { sessionID: 'opencode-reset', assistantMessageID: 'm', ordinal: 0, text: 'first' } });
    await vi.waitFor(() => expect(emitted.filter((event) => (event as { type?: string }).type === 'assistant_message')).toHaveLength(2));
    await runtime.shutdown();
  });

  it('allows two prompt turns in one OpenCode session to emit separate terminal results', async () => {
    const { port, client } = createPort();
    const emitted: unknown[] = [];
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
      onEvent = input.onEvent;
      return { close: vi.fn() };
    });
    const runtime = new OpenCodeRuntime(createConfig(), port, { emitEvent: (event) => emitted.push(event) });
    await runtime.start();

    const firstSend = runtime.sendInput('first turn');
    onEvent({ type: 'session.idle', id: 'idle-1', data: { sessionID: 'opencode-new' } });
    await firstSend;
    await vi.waitFor(() => expect(emitted.filter((event) => (event as { type?: string }).type === 'turn_finished')).toHaveLength(1));

    const secondSend = runtime.sendInput('second turn');
    onEvent({ type: 'session.status', data: { sessionID: 'opencode-new', status: { type: 'busy' } } });
    onEvent({ type: 'session.idle', id: 'idle-2', data: { sessionID: 'opencode-new' } });
    await secondSend;
    await vi.waitFor(() => expect(emitted.filter((event) => (event as { type?: string }).type === 'turn_finished')).toHaveLength(2));

    await runtime.shutdown();
  });

  it('turns an adapter disconnect signal into one disconnected terminal result', async () => {
    const { port, client } = createPort();
    const emitted: unknown[] = [];
    let onDisconnect!: (error: unknown) => void;
    client.subscribe = vi.fn().mockImplementation(async (input: { onDisconnect: (error: unknown) => void }) => { onDisconnect = input.onDisconnect; return { close: vi.fn() }; });
    const runtime = new OpenCodeRuntime(createConfig(), port, { emitEvent: (event) => emitted.push(event) });
    await runtime.start();

    const disconnectError = new Error('socket lost');
    onDisconnect(disconnectError);
    onDisconnect(disconnectError);
    await vi.waitFor(() => expect(emitted.filter((event) => (event as { type?: string }).type === 'turn_finished')).toHaveLength(1));
    expect(emitted).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'error', subtype: 'disconnected', error: 'socket lost' })]));
    await runtime.shutdown();
  });

  it('suppresses a cross-turn replay until the new turn has observable activity', async () => {
    const { port, client } = createPort();
    const emitted: unknown[] = [];
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => { onEvent = input.onEvent; return { close: vi.fn() }; });
    const runtime = new OpenCodeRuntime(createConfig(), port, { emitEvent: (event) => emitted.push(event) });
    await runtime.start();
    const idle = { type: 'session.idle', id: 'idle-1', data: { sessionID: 'opencode-new' } };
    onEvent(idle);
    await vi.waitFor(() => expect(emitted.filter((event) => (event as { type?: string }).type === 'turn_finished')).toHaveLength(1));

    const secondSend = runtime.sendInput('second turn');
    onEvent({ type: 'session.status', data: { sessionID: 'opencode-new', status: { type: 'busy' } } });
    onEvent(idle);
    expect(emitted.filter((event) => (event as { type?: string }).type === 'turn_finished')).toHaveLength(1);
    onEvent({ type: 'session.idle', id: 'idle-2', data: { sessionID: 'opencode-new' } });
    await secondSend;
    await vi.waitFor(() => expect(emitted.filter((event) => (event as { type?: string }).type === 'turn_finished')).toHaveLength(2));
    await runtime.shutdown();
  });

  it('preserves text deltas and tool state transitions when part IDs repeat', async () => {
    const { port, client } = createPort();
    const emitted: unknown[] = [];
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
      onEvent = input.onEvent;
      return { close: vi.fn() };
    });
    const runtime = new OpenCodeRuntime(createConfig(), port, { emitEvent: (event) => emitted.push(event) });
    await runtime.start();

    const textDelta = (delta: string) => ({
      type: 'session.text.delta',
      data: { sessionID: 'opencode-new', assistantMessageID: 'message-1', ordinal: 0, delta },
    });
    onEvent(textDelta('first'));
    onEvent(textDelta('first'));
    onEvent(textDelta('second'));
    onEvent({
      type: 'session.tool.input.started',
      data: { sessionID: 'opencode-new', assistantMessageID: 'message-1', id: 'call-1', name: 'search' },
    });
    const toolCalled = {
      type: 'session.tool.called',
      data: { sessionID: 'opencode-new', assistantMessageID: 'message-1', id: 'call-1', input: {} },
    };
    onEvent(toolCalled);
    onEvent(toolCalled);
    onEvent({
      type: 'session.tool.success',
      data: {
        sessionID: 'opencode-new',
        assistantMessageID: 'message-1',
        id: 'call-1',
        content: [{ type: 'text', text: '{"matches":["a"]}' }],
      },
    });
    onEvent(toolCalled);

    await vi.waitFor(() => expect(emitted.filter((event) => (event as { type?: string }).type === 'tool_finished')).toHaveLength(1));
    expect(emitted.filter((event) => (event as { type?: string }).type === 'text_delta').map((e) => (e as { text?: string }).text)).toEqual(['first', 'second']);
    expect(emitted.filter((event) => (event as { type?: string }).type === 'tool_started')).toHaveLength(1);
    expect(emitted.filter((event) => (event as { type?: string }).type === 'tool_finished')).toMatchObject([{
      tool_use_id: 'call-1', content: '{"matches":["a"]}', is_error: false,
    }]);
    await runtime.shutdown();
  });
  it('suppresses identical unknown event replays without suppressing changed payloads', async () => {
    const { port, client } = createPort();
    const emitted: unknown[] = [];
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
      onEvent = input.onEvent;
      return { close: vi.fn() };
    });
    const runtime = new OpenCodeRuntime(createConfig(), port, { emitEvent: (event) => emitted.push(event) });
    await runtime.start();
    onEvent({ type: 'future.event', data: { sessionID: 'opencode-new', value: 1 } });
    onEvent({ type: 'future.event', data: { sessionID: 'opencode-new', value: 1 } });
    onEvent({ type: 'future.event', data: { sessionID: 'opencode-new', value: 2 } });
    await vi.waitFor(() => expect(emitted.filter((event) => (event as { subtype?: string }).subtype === 'unknown_event')).toHaveLength(2));
    await runtime.shutdown();
  });
  it('does not let sessionless usage events contaminate the active session result', async () => {
    const { port, client } = createPort();
    const emitted: unknown[] = [];
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
      onEvent = input.onEvent;
      return { close: vi.fn() };
    });
    const runtime = new OpenCodeRuntime(createConfig(), port, { emitEvent: (event) => emitted.push(event) });
    await runtime.start();
    onEvent({ type: 'session.step.ended', data: { tokens: { input: 99, output: 88, reasoning: 77, cache: { read: 66, write: 55 } } } });
    onEvent({ type: 'session.idle', data: { sessionID: 'opencode-new' } });
    await vi.waitFor(() => expect(emitted.filter((event) => (event as { type?: string }).type === 'turn_finished')).toHaveLength(1));
    expect(emitted).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'diagnostic', subtype: 'missing_session_id' })]));
    expect(emitted.find((event) => (event as { type?: string }).type === 'turn_finished')).toMatchObject({ type: 'turn_finished', outcome: 'completed' });
    expect(emitted.find((event) => (event as { type?: string }).type === 'turn_finished')).not.toHaveProperty('usage');
    await runtime.shutdown();
  });

  it('deduplicates sessionless diagnostics by event or payload identity', async () => {
    const { port, client } = createPort();
    const emitted: unknown[] = [];
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
      onEvent = input.onEvent;
      return { close: vi.fn() };
    });
    const runtime = new OpenCodeRuntime(createConfig(), port, { emitEvent: (event) => emitted.push(event) });
    await runtime.start();
    const sessionlessUsage = (value: number) => ({ type: 'session.step.ended', data: { tokens: { input: value, output: value } } });
    onEvent(sessionlessUsage(1));
    onEvent(sessionlessUsage(1));
    onEvent(sessionlessUsage(2));
    onEvent({ type: 'future.sessionless', data: { value: 'same' } });
    onEvent({ type: 'future.sessionless', data: { value: 'same' } });
    onEvent({ type: 'future.sessionless', data: { value: 'changed' } });
    await vi.waitFor(() => expect(emitted.filter((event) => (event as { subtype?: string }).subtype === 'missing_session_id')).toHaveLength(2));
    expect(emitted.filter((event) => (event as { subtype?: string }).subtype === 'unknown_event')).toHaveLength(2);
    await runtime.shutdown();
  });
  it('allows the official ID-less session.idle fixture to complete two prompt turns', async () => {
    const { port, client } = createPort();
    const emitted: unknown[] = [];
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
      onEvent = input.onEvent;
      return { close: vi.fn() };
    });
    const runtime = new OpenCodeRuntime(createConfig(), port, { emitEvent: (event) => emitted.push(event) });
    await runtime.start();
    const idle = { type: 'session.idle', data: { sessionID: 'opencode-new' } };

    const firstSend = runtime.sendInput('first turn');
    onEvent(idle);
    await firstSend;
    await vi.waitFor(() => expect(emitted.filter((event) => (event as { type?: string }).type === 'turn_finished')).toHaveLength(1));

    const secondSend = runtime.sendInput('second turn');
    onEvent(idle);
    await secondSend;
    await vi.waitFor(() => expect(emitted.filter((event) => (event as { type?: string }).type === 'turn_finished')).toHaveLength(2));
    await runtime.shutdown();
  });

  it('does not terminate on a recoverable SSE retry and resumes event handling', async () => {
    const { port, client } = createPort();
    const emitted: unknown[] = [];
    let onRetry!: (error: unknown) => void;
    let onDisconnect!: (error: unknown) => void;
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void; onRetry: (error: unknown) => void; onDisconnect: (error: unknown) => void }) => {
      onEvent = input.onEvent;
      onRetry = input.onRetry;
      onDisconnect = input.onDisconnect;
      return { close: vi.fn() };
    });
    const runtime = new OpenCodeRuntime(createConfig(), port, { emitEvent: (event) => emitted.push(event) });
    await runtime.start();

    onRetry(new Error('temporary socket failure'));
    onEvent({ type: 'session.text.ended', data: { sessionID: 'opencode-new', assistantMessageID: 'm', ordinal: 0, text: 'resumed' } });
    await vi.waitFor(() => expect(emitted.some((event) => (event as { type?: string }).type === 'assistant_message')).toBe(true));
    expect(emitted.some((event) => (event as { type?: string }).type === 'turn_finished')).toBe(false);

    onDisconnect(new Error('stream ended'));
    await vi.waitFor(() => expect(emitted.filter((event) => (event as { type?: string }).type === 'turn_finished')).toHaveLength(1));
    await runtime.shutdown();
  });

  it('emits session_summary from write tool events at turn completion', async () => {
    const { port, client } = createPort();
    const emitted: unknown[] = [];
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
      onEvent = input.onEvent;
      return { close: vi.fn() };
    });
    const runtime = new OpenCodeRuntime(createConfig({ cwd: 'D:/project/demo' }), port, {
      emitEvent: (event) => emitted.push(event),
    });
    await runtime.start();

    const send = runtime.sendInput('write sql file');
    onEvent({
      type: 'session.tool.input.started',
      data: {
        sessionID: 'opencode-new',
        assistantMessageID: 'assistant-1',
        id: 'call-write-1',
        name: 'write',
      },
    });
    onEvent({
      type: 'session.tool.called',
      data: {
        sessionID: 'opencode-new',
        assistantMessageID: 'assistant-1',
        id: 'call-write-1',
        input: {
          filePath: 'D:/project/demo/query.sql',
          content: 'SELECT 1;\n',
        },
      },
    });
    onEvent({
      type: 'session.tool.success',
      data: {
        sessionID: 'opencode-new',
        assistantMessageID: 'assistant-1',
        id: 'call-write-1',
        content: [{ type: 'text', text: 'Wrote file successfully.' }],
      },
    });
    onEvent({ type: 'session.execution.succeeded', data: { sessionID: 'opencode-new' } });
    await send;

    const summaryIndex = emitted.findIndex((event) => (event as { type?: string; subtype?: string }).subtype === 'session_summary');
    const turnFinishedIndex = emitted.findIndex((event) => (event as { type?: string }).type === 'turn_finished');
    expect(summaryIndex).toBeGreaterThanOrEqual(0);
    expect(turnFinishedIndex).toBeGreaterThan(summaryIndex);
    expect(emitted[summaryIndex]).toMatchObject({
      type: 'system_event',
      subtype: 'session_summary',
      diffs: [expect.objectContaining({
        file: 'D:/project/demo/query.sql',
        additions: 1,
      })],
    });

    await runtime.shutdown();
  });

  it('emits agent_session_title once when session.renamed carries a generated title', async () => {
    const { port, client } = createPort();
    const emitted: unknown[] = [];
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
      onEvent = input.onEvent;
      return { close: vi.fn() };
    });
    const runtime = new OpenCodeRuntime(createConfig(), port, { emitEvent: (event) => emitted.push(event) });
    await runtime.start();

    onEvent({
      type: 'session.renamed',
      data: { sessionID: 'opencode-new', title: 'New session - 2026-09-15T00:00:00.000Z' },
    });
    // 占位标题不采纳
    expect(emitted.filter((event) => (event as { type?: string }).type === 'agent_session_title')).toEqual([]);

    onEvent({
      type: 'session.renamed',
      data: { sessionID: 'opencode-new', title: 'Refactor auth module' },
    });
    onEvent({
      type: 'session.renamed',
      data: { sessionID: 'opencode-new', title: 'Refactor auth module' },
    });
    await runtime.shutdown();

    const titleEvents = emitted.filter((event) => (event as { type?: string }).type === 'agent_session_title');
    expect(titleEvents).toHaveLength(1);
    expect(titleEvents[0]).toMatchObject({
      type: 'agent_session_title',
      app_session_id: 'codemux-session-1',
      agent_kind: 'opencode',
      title: 'Refactor auth module',
      runtime_generation: 1,
    });
  });

  it('ignores child-session titles emitted for subagent sessions', async () => {
    const { port, client } = createPort();
    const emitted: unknown[] = [];
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn().mockImplementation(async (input: { onEvent: (event: unknown) => void }) => {
      onEvent = input.onEvent;
      return { close: vi.fn() };
    });
    const runtime = new OpenCodeRuntime(createConfig(), port, { emitEvent: (event) => emitted.push(event) });
    await runtime.start();

    onEvent({
      type: 'session.renamed',
      data: { sessionID: 'child-session-1', title: 'Child generated title' },
    });
    await runtime.shutdown();

    expect(emitted.filter((event) => (event as { type?: string }).type === 'agent_session_title')).toEqual([]);
  });

  it('skips switchAgent when a fresh session already runs the desired agent', async () => {
    const { port, client } = createPort();
    const runtime = new OpenCodeRuntime(createConfig(), port);
    await runtime.start();

    // 新建会话服务端默认 'build'：init 与 send 都不该为「切到 build」付冷启动代价（实测 4.4s）。
    expect(client.switchAgent).not.toHaveBeenCalled();

    await runtime.sendInput('hello');

    expect(client.switchAgent).not.toHaveBeenCalled();
    expect(client.prompt).toHaveBeenCalledWith(expect.objectContaining({ agent: 'build' }));
    await runtime.shutdown().catch(() => undefined);
  });

  it('switches to plan during start, then skips the send-path switch', async () => {
    const { port, client } = createPort();
    const runtime = new OpenCodeRuntime(createConfig(), port);
    runtime.updatePermissions({ planMode: 'on' });
    await runtime.start();

    expect(client.switchAgent).toHaveBeenCalledWith({ sessionId: 'opencode-new', agent: 'plan' });

    client.switchAgent.mockClear();
    await runtime.sendInput('hello');

    expect(client.switchAgent).not.toHaveBeenCalled();
    expect(client.prompt).toHaveBeenCalledWith(expect.objectContaining({ agent: 'plan' }));
    await runtime.shutdown().catch(() => undefined);
  });

  it('retries the switch on send when the start-time switch failed', async () => {
    const { port, client } = createPort();
    const runtime = new OpenCodeRuntime(createConfig(), port);
    runtime.updatePermissions({ planMode: 'on' });
    client.switchAgent.mockResolvedValueOnce(false);
    await runtime.start();

    await runtime.sendInput('hello');

    // 首次（init 内）失败不记账，send 必须重试，避免会话默认 agent 停留在旧值。
    expect(client.switchAgent).toHaveBeenCalledTimes(2);
    expect(client.prompt).toHaveBeenCalledWith(expect.objectContaining({ agent: 'plan' }));
    await runtime.shutdown().catch(() => undefined);
  });

  it('propagates 2.x toolNamesById through main event stream so session.tool.called keeps real tool name', async () => {
    const emitted: Array<Record<string, unknown>> = [];
    const { port, client } = createPort();
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn(async ({ onEvent: cb }) => {
      onEvent = cb;
      return { close: vi.fn() };
    });
    client.prompt = vi.fn(async () => {
      onEvent({ id: 'ev-1', type: 'session.tool.input.started', data: { sessionID: 'opencode-new', assistantMessageID: 'msg-1', id: 'call-v2-1', name: 'read_file' } });
      onEvent({ id: 'ev-2', type: 'session.tool.called', data: { sessionID: 'opencode-new', assistantMessageID: 'msg-1', id: 'call-v2-1', input: { path: 'README.md' }, executed: false } });
      onEvent({ id: 'ev-3', type: 'session.tool.success', data: { sessionID: 'opencode-new', assistantMessageID: 'msg-1', id: 'call-v2-1', content: [{ type: 'text', text: 'ok' }], executed: true } });
      onEvent({ id: 'ev-4', type: 'session.execution.succeeded', data: { sessionID: 'opencode-new' } });
    });

    const runtime = new OpenCodeRuntime(createConfig(), port, { emitEvent: (e) => emitted.push(e as Record<string, unknown>) });
    await runtime.start();
    await runtime.sendInput('read readme');

    const toolStarted = emitted.find((e) => e.type === 'tool_started' && e.tool_use_id === 'call-v2-1');
    expect(toolStarted).toMatchObject({ name: 'read_file', input: { path: 'README.md' } });
    await runtime.shutdown().catch(() => undefined);
  });

  it('maps 2.x form.created fields to answerMap on reply and calls cancelQuestion on cancel', async () => {
    const { port, client } = createPort();
    const cancelQuestion = vi.fn().mockResolvedValue(undefined);
    const respondToQuestion = vi.fn().mockResolvedValue(undefined);
    client.cancelQuestion = cancelQuestion;
    client.respondToQuestion = respondToQuestion;
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn(async ({ onEvent: cb }) => {
      onEvent = cb;
      return { close: vi.fn() };
    });

    const runtime = new OpenCodeRuntime(createConfig(), port);
    await runtime.start();

    onEvent({
      id: 'ev-form-1',
      type: 'form.created',
      data: {
        form: {
          id: 'form-1',
          sessionID: 'opencode-new',
          title: 'Deploy target',
          fields: {
            env: { label: 'Environment', options: [{ label: 'staging' }, { label: 'prod' }] },
          },
        },
      },
    });
    await runtime.respondToQuestion('form-1', [['staging']]);
    expect(respondToQuestion).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'opencode-new',
      requestId: 'form-1',
      answerMap: { env: 'staging' },
    }));

    onEvent({
      id: 'ev-form-2',
      type: 'form.created',
      data: {
        form: {
          id: 'form-2',
          sessionID: 'opencode-new',
          title: 'Confirm',
          fields: [{ id: 'confirm', label: 'Proceed?' }],
        },
      },
    });
    await runtime.respondToQuestion('form-2', [['__cancelled__']]);
    expect(cancelQuestion).toHaveBeenCalledWith({ sessionId: 'opencode-new', requestId: 'form-2' });
    await runtime.shutdown().catch(() => undefined);
  });

  it('propagates 2.x session.step.ended and session.usage.updated token usage onto turn_finished and resets per turn', async () => {
    const emitted: Array<Record<string, unknown>> = [];
    const { port, client } = createPort();
    let onEvent!: (event: unknown) => void;
    client.subscribe = vi.fn(async ({ onEvent: cb }) => {
      onEvent = cb;
      return { close: vi.fn() };
    });

    const runtime = new OpenCodeRuntime(createConfig(), port, {
      emitEvent: (e) => emitted.push(e as Record<string, unknown>),
    });
    await runtime.start();

    const firstTurn = runtime.sendInput('turn 1');
    onEvent({
      type: 'session.step.ended',
      data: {
        sessionID: 'opencode-new',
        tokens: { input: 120, output: 45, reasoning: 10, cache: { read: 30, write: 5 } },
      },
    });
    onEvent({
      type: 'session.usage.updated',
      data: {
        sessionID: 'opencode-new',
        tokens: { input: 200, output: 80, reasoning: 15, cache: { read: 50 } },
      },
    });
    onEvent({ type: 'session.execution.succeeded', data: { sessionID: 'opencode-new' } });
    await firstTurn;

    const secondTurn = runtime.sendInput('turn 2');
    onEvent({ type: 'session.execution.succeeded', data: { sessionID: 'opencode-new' } });
    await secondTurn;

    const turnFinished = emitted.filter((e) => e.type === 'turn_finished');
    expect(turnFinished).toHaveLength(2);
    expect(turnFinished[0]).toMatchObject({
      outcome: 'completed',
      usage: {
        input_tokens: 200,
        output_tokens: 80,
        cached_input_tokens: 50,
        reasoning_output_tokens: 15,
      },
    });
    expect(turnFinished[1]).not.toHaveProperty('usage');
    await runtime.shutdown();
  });
});
