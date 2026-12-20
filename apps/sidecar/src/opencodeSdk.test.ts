import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildOpenCodeBasicAuthHeader,
  buildOpenCodeServerConfig,
  DEFAULT_OPENCODE_SERVER_START_TIMEOUT_MS,
  normalizeOpenCodeModelReference,
  officialOpenCodeSdkPort,
  openCodeServerLauncher,
} from './opencodeSdk.js';

const sdkMocks = vi.hoisted(() => {
  const eventSubscribe = vi.fn();
  const client = {
    event: { subscribe: eventSubscribe },
    message: {
      list: vi.fn().mockResolvedValue({
        data: [
          { id: 'user-message-1', type: 'user' },
          { id: 'assistant-message-1', type: 'assistant' },
          { id: 'user-message-2', type: 'user' },
        ],
      }),
    },
    permission: {
      reply: vi.fn().mockResolvedValue(undefined),
    },
    session: {
      create: vi.fn().mockResolvedValue({ id: 'opencode-session' }),
      get: vi.fn().mockResolvedValue({ id: 'opencode-session' }),
      fork: vi.fn().mockResolvedValue({ id: 'opencode-forked-session' }),
      remove: vi.fn().mockResolvedValue(undefined),
      compact: vi.fn().mockResolvedValue({ id: 'pending-compaction', sessionID: 'opencode-session', type: 'compaction' }),
      prompt: vi.fn().mockResolvedValue({ id: 'inbox-1' }),
      interrupt: vi.fn().mockResolvedValue({ interrupted: true }),
      switchAgent: vi.fn().mockResolvedValue(undefined),
      switchModel: vi.fn().mockResolvedValue(undefined),
      active: vi.fn().mockResolvedValue({}),
      revert: {
        stage: vi.fn().mockResolvedValue({ messageID: 'user-message-1' }),
        commit: vi.fn().mockResolvedValue(undefined),
        clear: vi.fn().mockResolvedValue(undefined),
      },
      form: {
        reply: vi.fn().mockResolvedValue(undefined),
        cancel: vi.fn().mockResolvedValue(undefined),
      },
    },
  };
  const makeClient = vi.fn().mockReturnValue(client);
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
      if (packageName === '@opencode/client') return { OpenCode: { make: makeClient } };
      throw new Error(`unexpected runtime package: ${packageName}`);
    }),
  };
  return { client, eventSubscribe, makeClient, runtimeRef, runtimeLoaded };
});

vi.mock('./opencodeExecutable.js', () => ({
  prepareOpenCodeExecutable: vi.fn().mockReturnValue({
    executablePath: 'D:/runtimes/opencode/2.6.6/node_modules/@opencode/cli/bin/opencode.exe',
    pathEntry: 'D:/runtimes/opencode/2.6.6/node_modules/@opencode/cli/bin',
    source: 'runtime',
  }),
}));

vi.mock('./runtimeLoader.js', () => ({
  loadProviderRuntime: vi.fn().mockReturnValue(sdkMocks.runtimeLoaded),
  isRuntimeError: vi.fn().mockReturnValue(false),
}));

describe('official OpenCode 2.x SDK adapter', () => {
  const spawnMock = vi.fn();

  beforeEach(() => {
    spawnMock.mockReset();
    spawnMock.mockResolvedValue({
      url: 'http://127.0.0.1:4097',
      password: 'test-password',
      close: vi.fn(),
    });
    openCodeServerLauncher.spawn = spawnMock;
    sdkMocks.makeClient.mockClear();
    sdkMocks.client.session.create.mockClear();
    sdkMocks.client.session.fork.mockClear();
    sdkMocks.client.session.remove.mockClear();
    sdkMocks.client.session.compact.mockClear();
    sdkMocks.client.session.switchAgent.mockClear();
    sdkMocks.client.session.switchModel.mockClear();
    sdkMocks.client.session.prompt.mockClear();
    sdkMocks.client.session.interrupt.mockClear();
    sdkMocks.client.session.revert.stage.mockClear();
    sdkMocks.client.session.form.reply.mockClear();
    sdkMocks.client.permission.reply.mockClear();
    sdkMocks.client.message.list.mockClear();
    sdkMocks.eventSubscribe.mockReset();
  });

  it('starts the server with the relaxed startup timeout and Basic Auth header', async () => {
    await officialOpenCodeSdkPort.start({
      cwd: 'D:/workspace/demo',
      provider: 'opencode',
      model: 'default',
      credentialSource: 'opencode',
      runtimeRef: sdkMocks.runtimeRef,
    });

    expect(spawnMock).toHaveBeenCalledWith(expect.objectContaining({
      timeout: DEFAULT_OPENCODE_SERVER_START_TIMEOUT_MS,
      hostname: '127.0.0.1',
      port: 0,
    }));
    expect(DEFAULT_OPENCODE_SERVER_START_TIMEOUT_MS).toBeGreaterThan(5000);
    expect(sdkMocks.makeClient).toHaveBeenCalledWith({
      baseUrl: 'http://127.0.0.1:4097',
      headers: buildOpenCodeBasicAuthHeader('test-password'),
    });
  });

  it('forks a session at the requested provider message using before boundary', async () => {
    const resources = await officialOpenCodeSdkPort.start({
      cwd: 'D:/workspace/demo',
      provider: 'opencode',
      model: 'default',
      credentialSource: 'opencode',
      runtimeRef: sdkMocks.runtimeRef,
    });

    await expect(resources.client.forkSession({
      cwd: 'D:/workspace/demo',
      sessionId: 'opencode-session',
      messageId: 'assistant-message-1',
    })).resolves.toEqual({ id: 'opencode-forked-session' });

    expect(sdkMocks.client.message.list).toHaveBeenCalledWith({
      sessionID: 'opencode-session',
      order: 'asc',
    });
    expect(sdkMocks.client.session.fork).toHaveBeenCalledWith({
      sessionID: 'opencode-session',
      before: 'user-message-2',
    });
  });

  it('deletes a session through session.remove', async () => {
    const resources = await officialOpenCodeSdkPort.start({
      cwd: 'D:/workspace/demo',
      provider: 'opencode',
      model: 'default',
      credentialSource: 'opencode',
      runtimeRef: sdkMocks.runtimeRef,
    });

    await resources.client.deleteSession({ cwd: 'D:/workspace/demo', sessionId: 'opencode-session' });

    expect(sdkMocks.client.session.remove).toHaveBeenCalledWith({
      sessionID: 'opencode-session',
    });
  });

  it('triggers native 2.x session compaction through session.compact', async () => {
    const resources = await officialOpenCodeSdkPort.start({
      cwd: 'D:/workspace/demo',
      provider: 'codemux-openai',
      model: 'gpt-5',
      credentialSource: 'none',
      runtimeRef: sdkMocks.runtimeRef,
    });

    await expect(resources.client.compactSession?.({
      cwd: 'D:/workspace/demo',
      sessionId: 'opencode-session',
      provider: 'codemux-openai',
      model: 'gpt-5',
    })).resolves.toBeUndefined();

    expect(sdkMocks.client.session.compact).toHaveBeenCalledWith({
      sessionID: 'opencode-session',
    });
  });

  it('treats a native 404 as an idempotent delete', async () => {
    sdkMocks.client.session.remove.mockRejectedValueOnce(Object.assign(new Error('Not found'), { _tag: 'NotFoundError' }));
    const resources = await officialOpenCodeSdkPort.start({
      cwd: 'D:/workspace/demo',
      provider: 'opencode',
      model: 'default',
      credentialSource: 'opencode',
      runtimeRef: sdkMocks.runtimeRef,
    });

    await expect(resources.client.deleteSession({ sessionId: 'already-deleted' })).resolves.toBeUndefined();
  });

  it('propagates non-404 deletion failures', async () => {
    sdkMocks.client.session.remove.mockRejectedValueOnce(new Error('database unavailable'));
    const resources = await officialOpenCodeSdkPort.start({
      cwd: 'D:/workspace/demo',
      provider: 'opencode',
      model: 'default',
      credentialSource: 'opencode',
      runtimeRef: sdkMocks.runtimeRef,
    });

    await expect(resources.client.deleteSession({ sessionId: 'session-with-error' })).rejects.toThrow('database unavailable');
  });

  it('splits the default free model reference into provider and model id', () => {
    expect(normalizeOpenCodeModelReference('opencode/north-mini-code-free')).toEqual({
      provider: 'opencode',
      model: 'north-mini-code-free',
    });
  });

  it('does not shadow the built-in OpenCode provider for free models', () => {
    const config = buildOpenCodeServerConfig({
      provider: 'opencode',
      model: 'north-mini-code-free',
      credentialSource: 'opencode',
    });

    expect(config.model).toBe('opencode/north-mini-code-free');
    expect(config.providers?.opencode).toBeUndefined();
  });

  it('builds provider config with credentials using OpenCode 2.x providers/settings schema', () => {
    expect(buildOpenCodeServerConfig({
      provider: 'provider-1',
      model: 'model-1',
      baseUrl: 'https://provider.example/v1',
      apiKey: 'secret-key',
      credentialSource: 'codemux',
    })).toEqual({
      providers: {
        'provider-1': {
          settings: {
            apiKey: 'secret-key',
            baseURL: 'https://provider.example/v1',
          },
          models: {
            'model-1': { name: 'model-1' },
          },
        },
      },
    });
  });

  it('writes OpenCode model limit metadata when provided', () => {
    expect(buildOpenCodeServerConfig({
      provider: 'provider-1',
      model: 'model-1',
      credentialSource: 'codemux',
      modelLimits: {
        contextWindow: 200000,
        maxInputTokens: 180000,
        maxOutputTokens: 65536,
      },
    })).toMatchObject({
      providers: {
        'provider-1': {
          models: {
            'model-1': {
              name: 'model-1',
              limit: {
                context: 200000,
                input: 180000,
                output: 65536,
              },
            },
          },
        },
      },
    });
  });

  it('maps session mcpServers into mcp.servers (local stdio)', () => {
    const config = buildOpenCodeServerConfig({
      provider: 'codemux-openai',
      model: 'model-1',
      credentialSource: 'codemux',
      mcpServers: {
        'codemux-control': {
          command: 'D:/bin/codemux-daemon.exe',
          args: ['mcp-control', '--app-data-dir', 'D:/data'],
          env: { A: '1' },
        },
        bad: { url: 'https://x' },
      },
    });
    expect(config.mcp).toEqual({
      servers: {
        'codemux-control': {
          type: 'local',
          command: ['D:/bin/codemux-daemon.exe', 'mcp-control', '--app-data-dir', 'D:/data'],
          environment: { A: '1' },
        },
      },
    });
    const merged = buildOpenCodeServerConfig({
      provider: 'codemux-openai',
      model: 'model-1',
      credentialSource: 'codemux',
      existingConfig: { mcp: { servers: { mine: { type: 'local', command: ['x'] } } } },
      mcpServers: { 'codemux-control': { command: 'daemon' } },
    });
    expect(Object.keys(merged.mcp?.servers ?? {})).toEqual(['mine', 'codemux-control']);
  });

  it('includes a default output limit when only the context window is configured', () => {
    expect(buildOpenCodeServerConfig({
      provider: 'codemux-openai',
      model: 'deepseek-v4-flash-free',
      credentialSource: 'codemux',
      modelLimits: { contextWindow: 1_000_000 },
    })).toMatchObject({
      providers: {
        'codemux-openai': {
          models: {
            'deepseek-v4-flash-free': {
              limit: { context: 1_000_000, output: 65_536 },
            },
          },
        },
      },
    });
  });

  it('declares input modalities on the model entry for vision-capable models', () => {
    expect(buildOpenCodeServerConfig({
      provider: 'codemux-openai',
      model: 'glm-4.7-flash',
      credentialSource: 'codemux',
      modelLimits: { inputModalities: ['text', 'image'] },
    })).toMatchObject({
      providers: {
        'codemux-openai': {
          models: {
            'glm-4.7-flash': {
              modalities: { input: ['text', 'image'], output: ['text'] },
            },
          },
        },
      },
    });
  });

  it('normalizes input modalities and always keeps text first', () => {
    expect(buildOpenCodeServerConfig({
      provider: 'codemux-openai',
      model: 'glm-4.7-flash',
      credentialSource: 'codemux',
      modelLimits: { inputModalities: ['IMAGE', 'weird', '  ', 'image'] },
    })).toMatchObject({
      providers: {
        'codemux-openai': {
          models: {
            'glm-4.7-flash': {
              modalities: { input: ['text', 'image'], output: ['text'] },
            },
          },
        },
      },
    });
  });

  it('omits modalities when the model declares none', () => {
    const config = buildOpenCodeServerConfig({
      provider: 'codemux-openai',
      model: 'glm-4.7-flash',
      credentialSource: 'codemux',
    });
    expect(config.providers?.['codemux-openai']?.models?.['glm-4.7-flash']).toEqual({
      name: 'glm-4.7-flash',
    });
  });

  it('uses the OpenAI-compatible AI SDK adapter for a custom OpenAI endpoint', () => {
    expect(buildOpenCodeServerConfig({
      provider: 'codemux-openai',
      model: 'glm-4.7-flash',
      baseUrl: 'https://provider.example/v1',
      apiKey: 'secret-key',
      credentialSource: 'codemux',
    })).toMatchObject({
      providers: {
        'codemux-openai': {
          package: '@ai-sdk/openai-compatible',
          name: 'CodeMUX OpenAI-compatible',
          settings: { baseURL: 'https://provider.example/v1', apiKey: 'secret-key' },
        },
      },
    });
  });

  it('strips a full chat completions endpoint before passing baseURL to OpenCode', () => {
    expect(buildOpenCodeServerConfig({
      provider: 'codemux-openai',
      model: 'glm-4.7-flash',
      baseUrl: 'https://provider.example/v1/chat/completions',
      credentialSource: 'none',
    })).toMatchObject({
      providers: {
        'codemux-openai': {
          settings: { baseURL: 'https://provider.example/v1' },
        },
      },
    });
  });

  it('adds the OpenAI-compatible v1 path when a provider gives only its API root', () => {
    expect(buildOpenCodeServerConfig({
      provider: 'codemux-openai',
      model: 'deepseek-v4-flash-free',
      baseUrl: 'https://opencode.ai/zen',
      credentialSource: 'codemux',
    })).toMatchObject({
      providers: {
        'codemux-openai': {
          settings: { baseURL: 'https://opencode.ai/zen/v1' },
        },
      },
    });
  });

  it('preserves an existing versioned OpenAI-compatible path', () => {
    expect(buildOpenCodeServerConfig({
      provider: 'codemux-openai',
      model: 'glm-4.7-flash',
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      credentialSource: 'none',
    })).toMatchObject({
      providers: {
        'codemux-openai': {
          settings: { baseURL: 'https://open.bigmodel.cn/api/paas/v4' },
        },
      },
    });
  });

  it('does not inject an API key when credentials come from the environment', () => {
    expect(buildOpenCodeServerConfig({
      provider: 'provider-1',
      model: 'model-1',
      baseUrl: 'https://provider.example/v1',
      apiKey: 'secret-key',
      credentialSource: 'environment',
    })).toEqual({
      providers: {
        'provider-1': {
          settings: { baseURL: 'https://provider.example/v1' },
          models: {
            'model-1': { name: 'model-1' },
          },
        },
      },
    });
  });

  it('excludes non-opencode custom providers when selecting the built-in free model', () => {
    const config = buildOpenCodeServerConfig({
      provider: 'opencode',
      model: 'deepseek-v4-flash-free',
      credentialSource: 'opencode',
      existingConfig: {
        providers: {
          glm: {
            package: '@ai-sdk/openai-compatible',
            settings: { apiKey: 'custom-key', baseURL: 'http://localhost:3002/v1' },
            models: { 'glm-5.1': { name: 'GLM 5.1' } },
          },
        },
      },
    });

    expect(config.model).toBe('opencode/deepseek-v4-flash-free');
    expect(config.providers?.glm).toBeUndefined();
    expect(config.providers?.opencode).toBeUndefined();
  });

  it('preserves the native OpenCode config while selecting the built-in free model', () => {
    expect(buildOpenCodeServerConfig({
      provider: 'opencode',
      model: 'north-mini-code-free',
      credentialSource: 'opencode',
      existingConfig: {
        providers: {
          opencode: {
            package: '@opencode-ai/provider',
            settings: { apiKey: 'native-secret' },
            models: { 'north-mini-code-free': { name: 'North Mini Code Free' } },
          },
        },
      },
    })).toMatchObject({
      model: 'opencode/north-mini-code-free',
      providers: {
        opencode: {
          package: '@opencode-ai/provider',
          settings: { apiKey: 'native-secret' },
        },
      },
    });
  });

  it('subscribes to 2.x event AsyncIterable and reports disconnect after stream ends', async () => {
    let resolveStream!: () => void;
    const stream = (async function* () {
      await new Promise<void>((resolve) => { resolveStream = resolve; });
      yield { id: 'ev-1', created: 1, type: 'server.connected', data: {} };
    })();
    sdkMocks.eventSubscribe.mockReturnValueOnce(stream);
    const disconnects: unknown[] = [];
    const received: unknown[] = [];
    const resources = await officialOpenCodeSdkPort.start({
      cwd: 'D:/workspace/demo',
      provider: 'codemux-openai',
      model: 'model-1',
      credentialSource: 'none',
      runtimeRef: sdkMocks.runtimeRef,
    });
    const subscription = await resources.client.subscribe!({
      cwd: 'D:/workspace/demo',
      onEvent: (event) => received.push(event),
      onError: vi.fn(),
      onDisconnect: (error) => disconnects.push(error),
    });

    expect(sdkMocks.eventSubscribe).toHaveBeenCalledTimes(1);
    resolveStream();
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]).toMatchObject({ id: 'ev-1', type: 'server.connected' });
    await vi.waitFor(() => expect(disconnects).toHaveLength(1));
    expect(disconnects[0]).toMatchObject({ message: 'OpenCode SSE stream ended' });
    await subscription.close();
  });

  it('loads additional directories through a temporary Config.instructions file', async () => {
    const fs = await import('node:fs/promises');

    const resources = await officialOpenCodeSdkPort.start({
      cwd: 'D:/workspace/demo',
      provider: 'opencode',
      model: 'default',
      credentialSource: 'opencode',
      runtimeRef: sdkMocks.runtimeRef,
      additionalDirectories: ['D:/work/backend', 'D:/work/shared'],
    });

    const call = spawnMock.mock.calls.at(-1)?.[0] as {
      config?: { instructions?: string[] };
    };
    expect(call.config?.instructions).toHaveLength(1);
    const instructionPath = call.config!.instructions![0];
    const content = await fs.readFile(instructionPath, 'utf8');
    expect(content).toContain('Additional directories (outside the working directory):');
    expect(content).toContain('  - D:/work/backend');
    expect(content).toContain('  - D:/work/shared');

    await resources.server.close();
    await expect(fs.access(instructionPath)).rejects.toThrow();
  });

  it('does not add an instructions file when there are no additional directories', async () => {
    await officialOpenCodeSdkPort.start({
      cwd: 'D:/workspace/demo',
      provider: 'opencode',
      model: 'default',
      credentialSource: 'opencode',
      runtimeRef: sdkMocks.runtimeRef,
    });

    const call = spawnMock.mock.calls.at(-1)?.[0] as {
      config?: { instructions?: string[] };
    };
    expect(call.config?.instructions).toBeUndefined();
  });
});
