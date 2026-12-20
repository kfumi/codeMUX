// SDK 动态加载器：只从 CodeMUX 托管 Runtime 路径加载 Provider SDK 模块。
// sidecar 本身不包含 SDK，也不允许从 PATH 或自身 node_modules 回退加载。

import type { RuntimeLoadResult } from './runtimeLoader.js';

/** Claude Agent SDK 模块导出。 */
export interface ClaudeSdkModule {
  query: typeof import('@anthropic-ai/claude-agent-sdk').query;
  startup: typeof import('@anthropic-ai/claude-agent-sdk').startup;
  /**
   * 非破坏 fork:`forkSession(sessionId, { upToMessageId })` 按消息 UUID 切片
   * 复制出一个新会话(原 transcript 不动)。会话回退(rewind)依赖此原语;
   * 旧版 Runtime 没有该导出,调用方需给出可理解的升级提示。
   */
  forkSession?: typeof import('@anthropic-ai/claude-agent-sdk').forkSession;
  /**
   * 模块级原生会话元数据读取器（`SDKSessionInfo`），非 `Query` 实例方法。
   * 原生标题同步依赖它；旧版 Runtime 缺该导出时为 undefined，调用方静默跳过。
   */
  getSessionInfo?: typeof import('@anthropic-ai/claude-agent-sdk').getSessionInfo;
}

/** OpenCode 2.x `@opencode/client` Promise 客户端最小类型契约。 */
export interface OpenCodeV2Client {
  session: {
    create(input?: {
      location?: { directory: string };
      model?: { providerID: string; id: string; variant?: string };
      agent?: string;
    }): Promise<{ id: string; agent?: string }>;
    get(input: { sessionID: string }): Promise<{ id: string; agent?: string }>;
    remove(input: { sessionID: string }): Promise<void>;
    fork(input: { sessionID: string; before?: string }): Promise<{ id: string }>;
    prompt(input: {
      sessionID: string;
      text: string;
      files?: Array<{
        uri: string;
        source?: { type: 'inline' } | { type: 'uri'; uri: string };
        name?: string;
      }>;
      delivery?: 'steer' | 'queue';
    }): Promise<{ id: string }>;
    compact(input: { sessionID: string; delivery?: 'steer' | 'queue' }): Promise<unknown>;
    interrupt(input: { sessionID: string; resume?: boolean }): Promise<unknown>;
    switchAgent(input: { sessionID: string; agent: string }): Promise<void>;
    switchModel(input: {
      sessionID: string;
      model: { providerID: string; id: string; variant?: string };
    }): Promise<void>;
    revert: {
      stage(input: { sessionID: string; messageID: string; files?: boolean }): Promise<unknown>;
      commit(input: { sessionID: string }): Promise<void>;
      clear(input: { sessionID: string }): Promise<void>;
    };
    active(): Promise<Record<string, { type: string }>>;
    form: {
      reply(input: {
        sessionID: string;
        formID: string;
        answer: Record<string, string | number | boolean | ReadonlyArray<string>>;
      }): Promise<void>;
      cancel(input: { sessionID: string; formID: string }): Promise<void>;
    };
  };
  message: {
    list(input: {
      sessionID: string;
      limit?: number;
      order?: 'asc' | 'desc';
      cursor?: string;
    }): Promise<{ data: Array<{ id: string; type?: string }> }>;
  };
  permission: {
    reply(input: {
      sessionID: string;
      requestID: string;
      decision: 'once' | 'always' | 'reject';
      message?: string;
    }): Promise<void>;
  };
  event: {
    subscribe(options?: {
      signal?: AbortSignal;
      onActivity?: () => void;
    }): AsyncIterable<unknown>;
  };
}

/** OpenCode 2.x `@opencode/client` 模块导出。 */
export interface OpenCodeClientSdkModule {
  OpenCode: {
    make(options: {
      baseUrl: string;
      headers?: Record<string, string>;
    }): OpenCodeV2Client;
  };
}

/** 从托管 Runtime 加载指定 SDK 模块。 */
async function loadSdkModule<T>(
  loaded: RuntimeLoadResult | null,
  pkg: string,
  providerLabel: string,
): Promise<T> {
  if (!loaded) {
    throw new Error(`${providerLabel} Runtime is required before loading ${pkg}`);
  }
  process.stderr.write(
    `[runtime] provider=${loaded.ref.provider} sdk=${pkg} runtime=${loaded.ref.runtimePath} version=${loaded.ref.runtimeVersion} node=${process.execPath}\n`,
  );
  try {
    return loaded.runtimeRequire(pkg) as T;
  } catch (requireError) {
    try {
      return (await loaded.runtimeImport(pkg)) as T;
    } catch (importError) {
      const requireMessage = requireError instanceof Error ? requireError.message : String(requireError);
      const importMessage = importError instanceof Error ? importError.message : String(importError);
      throw new Error(`${providerLabel} Runtime 加载 ${pkg} 失败（require: ${requireMessage}; import: ${importMessage}）`);
    }
  }
}

/** 从托管 Runtime 加载 Claude Agent SDK。 */
export function loadClaudeSdk(loaded: RuntimeLoadResult | null): Promise<ClaudeSdkModule> {
  return loadSdkModule<ClaudeSdkModule>(loaded, '@anthropic-ai/claude-agent-sdk', 'Claude Code');
}

/** 从托管 Runtime 加载 OpenCode 2.x `@opencode/client`。 */
export function loadOpenCodeClientSdk(
  loaded: RuntimeLoadResult | null,
): Promise<OpenCodeClientSdkModule> {
  return loadSdkModule<OpenCodeClientSdkModule>(loaded, '@opencode/client', 'OpenCode');
}
