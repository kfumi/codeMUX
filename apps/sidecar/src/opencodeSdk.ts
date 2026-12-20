import { spawn, type ChildProcess } from 'node:child_process';
import * as path from 'node:path';
import type { PiMcpServers } from './piMcp.js';
import { formatAdditionalDirectoriesPrompt } from './additionalDirectories.js';
import { prepareOpenCodeExecutable } from './opencodeExecutable.js';
import type { AgentInputImage, AgentInputPayload } from './agentInputPayload.js';
import type { OpenCodeNativePermissionResponse } from './opencodePermissions.js';
import type { AgentPlanMode, SidecarPermissionConfig } from './agentPermissions.js';
import { loadProviderRuntime, isRuntimeError, type RuntimeLoadResult } from './runtimeLoader.js';
import { loadOpenCodeClientSdk, type OpenCodeV2Client } from './sdkLoader.js';
import type { ProviderRuntimeRef } from './runtimeContract.js';
import { DEBUG_OPENCODE_EVENTS } from './writeLog.js';

export interface OpenCodeV2ProviderModelConfig {
  id?: string;
  name?: string;
  limit?: {
    context?: number;
    input?: number;
    output?: number;
  };
  modalities?: {
    input: string[];
    output: string[];
  };
}

export interface OpenCodeV2ProviderConfig {
  name?: string;
  package?: string;
  env?: string[];
  settings?: Record<string, unknown>;
  models?: Record<string, OpenCodeV2ProviderModelConfig>;
  [key: string]: unknown;
}

export interface OpenCodeV2McpConfig {
  servers?: Record<string, unknown>;
  [key: string]: unknown;
}

/** OpenCode 2.x `opencode.json` / `OPENCODE_CONFIG_CONTENT` 最小配置契约。 */
export interface OpenCodeV2Config {
  model?: string | { providerID: string; model: string; variant?: string };
  providers?: Record<string, OpenCodeV2ProviderConfig>;
  mcp?: OpenCodeV2McpConfig;
  instructions?: string[];
  [key: string]: unknown;
}

export interface OpenCodeServerHandle {
  url?: string;
  password?: string;
  close(): void | Promise<void>;
}

export interface OpenCodeSpawnedServer extends OpenCodeServerHandle {
  url: string;
  password: string;
}

export interface OpenCodeSessionHandle {
  id: string;
  agent?: string;
}

export interface OpenCodeImageInput {
  name: string;
  mediaType: string;
  dataUrl: string;
}

export interface OpenCodePermissionUpdate {
  permissionConfig?: SidecarPermissionConfig;
  planMode?: AgentPlanMode;
}

export interface OpenCodePromptInput {
  sessionId: string;
  prompt: string;
  inputPayload?: AgentInputPayload;
  images: OpenCodeImageInput[];
  provider: string;
  model: string;
  agent?: string;
}

export interface OpenCodeCompactInput {
  cwd: string;
  sessionId: string;
  provider: string;
  model: string;
}

export interface OpenCodeEventSubscription {
  close(): void | Promise<void>;
}

export interface OpenCodeClientPort {
  createSession(input: { cwd: string }): Promise<OpenCodeSessionHandle>;
  restoreSession(input: { cwd: string; sessionId: string }): Promise<OpenCodeSessionHandle>;
  forkSession(input: { cwd: string; sessionId: string; messageId?: string }): Promise<OpenCodeSessionHandle>;
  deleteSession(input: { cwd?: string; sessionId: string }): Promise<void>;
  prompt(input: OpenCodePromptInput): Promise<void>;
  compactSession?(input: OpenCodeCompactInput): Promise<void>;
  abort(sessionId: string): Promise<boolean | void>;
  /** 会话内回退：OpenCode 2.x 通过 `session.revert.stage` 在 `session_v2.revert` 打回退标记。 */
  revertSession(input: { sessionId: string; messageId: string }): Promise<void>;
  /**
   * OpenCode 2.x server 侧会话运行状态：查询 `session.active()`，
   * 在活跃表里即视为 `busy`，否则视为 `idle`。
   */
  sessionStatus?(input: { sessionId: string }): Promise<'busy' | 'idle'>;
  respondToPermission(input: { sessionId: string; requestId: string; response: OpenCodeNativePermissionResponse }): Promise<boolean | void>;
  respondToQuestion?(input: {
    sessionId?: string;
    requestId: string;
    answers: string[][];
    answerMap?: Record<string, string | number | boolean | ReadonlyArray<string>>;
    directory?: string;
  }): Promise<boolean | void>;
  cancelQuestion?(input: { sessionId?: string; requestId: string }): Promise<void>;
  subscribe?(input: {
    cwd: string;
    onEvent: (event: unknown) => void;
    onError: (error: unknown) => void;
    onRetry?: (error: unknown) => void;
    onDisconnect?: (error: unknown) => void;
  }): Promise<OpenCodeEventSubscription>;
  /** true = 原生会话已切到该 agent；false = 失败（已记日志），调用方需自行兜底。 */
  switchAgent?(input: { sessionId: string; agent: string }): Promise<boolean>;
}

export interface OpenCodeSdkStartResources {
  server?: OpenCodeServerHandle;
  client?: OpenCodeClientPort;
}

export interface OpenCodeSdkStartFailure extends Error {
  resources?: OpenCodeSdkStartResources;
}

export interface OpenCodeSdkReadyResources {
  server: OpenCodeServerHandle;
  client: OpenCodeClientPort;
}

export interface OpenCodeSdkStartInput {
  cwd: string;
  provider: string;
  model: string;
  apiKey?: string;
  baseUrl?: string;
  credentialSource: 'codemux' | 'environment' | 'opencode' | 'none';
  serverCloseTimeoutMs?: number;
  /**
   * 等待 `opencode serve` 打印 "server listening" 与 "server password" 的上限。
   * `@opencode/cli` 二进制体积较大（Windows 约 270 MB），冷启动或磁盘繁忙时常超过 5s，放宽至 60s。
   */
  serverStartTimeoutMs?: number;
  /** 外部托管 Runtime 引用。 */
  runtimeRef?: ProviderRuntimeRef;
  /** daemon 随会话下发的 MCP 服务器（落 server config 的 `mcp.servers` 段）。 */
  mcpServers?: PiMcpServers;
  modelLimits?: {
    contextWindow?: number;
    maxInputTokens?: number;
    maxOutputTokens?: number;
    inputModalities?: string[];
  };
  /** 项目附加目录（绝对路径）。写成临时说明文件，经 `Config.instructions` 注入。 */
  additionalDirectories?: string[];
}

export function normalizeOpenCodeModelReference(model: string): { provider: string; model: string } {
  const separator = model.indexOf('/');
  if (separator <= 0 || separator === model.length - 1) {
    return { provider: 'openai', model };
  }
  return { provider: model.slice(0, separator), model: model.slice(separator + 1) };
}

export interface OpenCodeSdkPort {
  start(input: OpenCodeSdkStartInput): Promise<OpenCodeSdkReadyResources>;
}

export const DEFAULT_OPENCODE_SERVER_CLOSE_TIMEOUT_MS = 10_000;
export const DEFAULT_OPENCODE_SERVER_START_TIMEOUT_MS = 60_000;
const DEFAULT_OPENCODE_OUTPUT_TOKENS = 65_536;

export interface OpenCodeServerConfigInput {
  provider: string;
  model: string;
  apiKey?: string;
  baseUrl?: string;
  credentialSource: 'codemux' | 'environment' | 'opencode' | 'none';
  existingConfig?: OpenCodeV2Config;
  /** daemon 随会话下发的 MCP 服务器（stdio，覆盖同名用户配置）。 */
  mcpServers?: PiMcpServers;
  modelLimits?: {
    contextWindow?: number;
    maxInputTokens?: number;
    maxOutputTokens?: number;
    inputModalities?: string[];
  };
  /** 附加目录说明文件的绝对路径（start 时写入临时文件）。 */
  instructionFiles?: string[];
}

/** CodeMUX MCP spec → OpenCode 2.x `mcp.servers` 段（local stdio server）。 */
export function toOpenCodeMcpConfig(servers: PiMcpServers): Record<string, unknown> {
  const mcp: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(servers)) {
    if (typeof spec.command !== 'string' || !spec.command.trim()) continue;
    mcp[name] = {
      type: 'local',
      command: [spec.command, ...(Array.isArray(spec.args) ? spec.args : [])],
      ...(spec.env && typeof spec.env === 'object' && !Array.isArray(spec.env)
        ? { environment: spec.env }
        : {}),
    };
  }
  return mcp;
}

function mergeMcpServers(
  existingMcp: OpenCodeV2McpConfig | undefined,
  sessionMcp: Record<string, unknown> | undefined,
): { mcp?: OpenCodeV2McpConfig } {
  if (!sessionMcp || Object.keys(sessionMcp).length === 0) {
    return {};
  }
  const existingServers = existingMcp && typeof existingMcp.servers === 'object' && existingMcp.servers !== null
    ? existingMcp.servers
    : {};
  return {
    mcp: {
      ...(existingMcp ?? {}),
      servers: {
        ...existingServers,
        ...sessionMcp,
      },
    },
  };
}

export function buildOpenCodeServerConfig(input: OpenCodeServerConfigInput): OpenCodeV2Config {
  const sessionMcp = input.mcpServers && Object.keys(input.mcpServers).length > 0
    ? toOpenCodeMcpConfig(input.mcpServers)
    : undefined;
  const instructionFiles = input.instructionFiles?.filter((file) => file.trim().length > 0) ?? [];
  const mergedInstructions = instructionFiles.length > 0
    ? { instructions: [...(input.existingConfig?.instructions ?? []), ...instructionFiles] }
    : {};

  if (input.provider === 'opencode') {
    const { providers: existingProviders, ...rest } = input.existingConfig ?? {};
    const opencodeProvider = existingProviders?.opencode;
    return {
      ...rest,
      ...(opencodeProvider ? { providers: { opencode: opencodeProvider } } : {}),
      model: `opencode/${input.model}`,
      ...mergeMcpServers(rest.mcp, sessionMcp),
      ...mergedInstructions,
    };
  }

  const adapter = resolveOpenCodeAdapter(input);
  const existingProvider = input.existingConfig?.providers?.[input.provider];
  const settings: Record<string, unknown> = {
    ...(existingProvider?.settings ?? {}),
  };
  if (input.credentialSource === 'codemux' && input.apiKey) {
    settings.apiKey = input.apiKey;
  }
  if (input.baseUrl) {
    settings.baseURL = normalizeOpenCodeBaseUrl(input.baseUrl);
  }
  const providerConfig: OpenCodeV2ProviderConfig = {
    ...(existingProvider ?? {}),
    models: {
      ...(existingProvider?.models ?? {}),
      [input.model]: {
        name: input.model,
        ...buildOpenCodeModelLimit(input.modelLimits),
        ...buildOpenCodeModelModalities(input.modelLimits),
      },
    },
    ...(adapter
      ? {
          package: adapter,
          name: adapter === '@ai-sdk/openai-compatible' ? 'CodeMUX OpenAI-compatible' : 'CodeMUX Anthropic',
        }
      : {}),
  };
  if (Object.keys(settings).length > 0) {
    providerConfig.settings = settings;
  }
  return {
    ...input.existingConfig,
    providers: {
      ...input.existingConfig?.providers,
      [input.provider]: providerConfig,
    },
    ...mergeMcpServers(input.existingConfig?.mcp, sessionMcp),
    ...mergedInstructions,
  };
}

function resolveOpenCodeAdapter(input: OpenCodeServerConfigInput): '@ai-sdk/openai-compatible' | '@ai-sdk/anthropic' | undefined {
  if (!input.baseUrl) {
    return undefined;
  }
  if (input.provider === 'codemux-anthropic') {
    return '@ai-sdk/anthropic';
  }
  if (input.provider !== 'codemux-openai') {
    return undefined;
  }
  return '@ai-sdk/openai-compatible';
}

function buildOpenCodeModelLimit(modelLimits: OpenCodeServerConfigInput['modelLimits']): {
  limit?: { context?: number; input?: number; output?: number };
} {
  if (!modelLimits) {
    return {};
  }
  const limit: { context?: number; input?: number; output?: number } = {};
  if (typeof modelLimits.contextWindow === 'number' && modelLimits.contextWindow > 0) {
    limit.context = Math.floor(modelLimits.contextWindow);
  }
  if (typeof modelLimits.maxInputTokens === 'number' && modelLimits.maxInputTokens > 0) {
    limit.input = Math.floor(modelLimits.maxInputTokens);
  }
  if (typeof modelLimits.maxOutputTokens === 'number' && modelLimits.maxOutputTokens > 0) {
    limit.output = Math.floor(modelLimits.maxOutputTokens);
  }
  if (Object.keys(limit).length > 0 && limit.output === undefined) {
    limit.output = DEFAULT_OPENCODE_OUTPUT_TOKENS;
  }
  return Object.keys(limit).length > 0 ? { limit } : {};
}

const OPENCODE_INPUT_MODALITIES = new Set(['text', 'audio', 'image', 'video', 'pdf']);

export function buildOpenCodeModelModalities(modelLimits: OpenCodeServerConfigInput['modelLimits']): {
  modalities?: { input: string[]; output: string[] };
} {
  const input: string[] = [];
  for (const modality of modelLimits?.inputModalities ?? []) {
    const normalized = modality.trim().toLowerCase();
    if (normalized && OPENCODE_INPUT_MODALITIES.has(normalized) && !input.includes(normalized)) {
      input.push(normalized);
    }
  }
  if (input.length === 0) {
    return {};
  }
  if (!input.includes('text')) {
    input.unshift('text');
  }
  return { modalities: { input, output: ['text'] } };
}

function normalizeOpenCodeBaseUrl(baseUrl: string): string {
  let normalized = baseUrl.trim().replace(/\/+$/, '');
  let lowerCase = normalized.toLowerCase();
  for (const suffix of ['/chat/completions', '/responses', '/messages']) {
    if (lowerCase.endsWith(suffix)) {
      normalized = normalized.slice(0, -suffix.length);
      lowerCase = normalized.toLowerCase();
      break;
    }
  }
  normalized = normalized.replace(/\/+$/, '');

  if (!hasApiVersionPath(normalized)) {
    normalized = `${normalized}/v1`;
  }
  return normalized;
}

function hasApiVersionPath(baseUrl: string): boolean {
  try {
    const pathname = new URL(baseUrl).pathname.replace(/\/+$/, '');
    const lastSegment = pathname.split('/').filter(Boolean).at(-1) ?? '';
    return /^v\d+[a-z0-9-]*$/i.test(lastSegment);
  } catch {
    return /\/v\d+[a-z0-9-]*$/i.test(baseUrl);
  }
}

export interface SpawnOpenCodeServerOptions {
  executablePath: string;
  cwd: string;
  hostname?: string;
  port?: number;
  config: OpenCodeV2Config;
  timeout?: number;
}

/**
 * 启动 OpenCode 2.x 独立 server 进程并解析监听地址与随机口令。
 *
 * OpenCode 2.x `serve` 启动后在 stdout 打印：
 * - `server listening on http://127.0.0.1:<port>`
 * - `server password <token>`
 *
 * 严禁将 `server password` 或 Basic Auth 头写入任何日志。
 */
export async function spawnOpenCodeServer(
  options: SpawnOpenCodeServerOptions,
): Promise<OpenCodeSpawnedServer> {
  const hostname = options.hostname ?? '127.0.0.1';
  const port = options.port ?? 0;
  const timeoutMs = options.timeout ?? DEFAULT_OPENCODE_SERVER_START_TIMEOUT_MS;
  const child: ChildProcess = spawn(
    options.executablePath,
    ['serve', '--hostname', hostname, '--port', String(port)],
    {
      cwd: options.cwd,
      env: {
        ...process.env,
        OPENCODE_CONFIG_CONTENT: JSON.stringify(options.config),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );

  let stdoutBuffer = '';
  let stderrBuffer = '';

  const sanitizeForDiagnostic = (text: string): string =>
    text.replace(/server password \S+/gi, 'server password [REDACTED]');

  const ready = new Promise<{ url: string; password: string }>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const timer = setTimeout(() => {
      finish(() => {
        try {
          child.kill();
        } catch {
          // ignore
        }
        reject(
          new Error(
            `Timeout waiting for OpenCode 2.x server to start after ${timeoutMs}ms`
            + (stderrBuffer.trim() ? `\nstderr: ${sanitizeForDiagnostic(stderrBuffer.trim()).slice(-500)}` : ''),
          ),
        );
      });
    }, timeoutMs);

    const tryResolve = () => {
      const urlMatch = stdoutBuffer.match(/server listening on (https?:\/\/[^\s]+)/i);
      const pwdMatch = stdoutBuffer.match(/server password (\S+)/i);
      if (urlMatch && pwdMatch) {
        finish(() => resolve({ url: urlMatch[1], password: pwdMatch[1] }));
      }
    };

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdoutBuffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (stdoutBuffer.length > 32_768) {
        stdoutBuffer = stdoutBuffer.slice(-16_384);
      }
      tryResolve();
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderrBuffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (stderrBuffer.length > 32_768) {
        stderrBuffer = stderrBuffer.slice(-16_384);
      }
    });

    child.once('error', (error) => {
      finish(() => reject(error));
    });

    child.once('exit', (code, signal) => {
      finish(() => {
        const detail = sanitizeForDiagnostic(`${stderrBuffer}\n${stdoutBuffer}`).trim().slice(-500);
        reject(
          new Error(
            `OpenCode 2.x server exited before ready (code=${code ?? 'null'}, signal=${signal ?? 'null'})`
            + (detail ? `: ${detail}` : ''),
          ),
        );
      });
    });
  });

  const { url, password } = await ready;

  return {
    url,
    password,
    async close() {
      if (child.exitCode !== null || child.killed) {
        return;
      }
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(forceTimer);
          resolve();
        };
        const forceTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          finish();
        }, 3_000);
        child.once('exit', finish);
        try {
          child.kill();
        } catch {
          finish();
        }
      });
    },
  };
}

export function buildOpenCodeBasicAuthHeader(password: string, username = 'opencode'): Record<string, string> {
  const token = Buffer.from(`${username}:${password}`, 'utf8').toString('base64');
  return { authorization: `Basic ${token}` };
}

/** 可在测试中替换 server 启动实现。 */
export const openCodeServerLauncher = {
  spawn: spawnOpenCodeServer,
};

const pendingServerClosePromises = new WeakMap<OpenCodeServerHandle, Promise<void>>();

export function closeOpenCodeServerWithTimeout(
  server: OpenCodeServerHandle,
  timeoutMs: number = DEFAULT_OPENCODE_SERVER_CLOSE_TIMEOUT_MS,
): Promise<void> {
  let closePromise = pendingServerClosePromises.get(server);
  if (!closePromise) {
    const rawClosePromise = Promise.resolve().then(() => server.close());
    let trackedClosePromise: Promise<void>;
    trackedClosePromise = rawClosePromise.catch((error) => {
      if (pendingServerClosePromises.get(server) === trackedClosePromise) {
        pendingServerClosePromises.delete(server);
      }
      throw error;
    });
    closePromise = trackedClosePromise;
    pendingServerClosePromises.set(server, trackedClosePromise);
  }

  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(() => {
      reject(new Error('OpenCode server close timed out after ' + timeoutMs + 'ms'));
    }, timeoutMs);
  });

  return Promise.race([closePromise, timeout])
    .catch((error) => {
      if (pendingServerClosePromises.get(server) === closePromise) {
        pendingServerClosePromises.delete(server);
      }
      throw error;
    })
    .finally(() => {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
    });
}

async function resolveForkBoundaryMessageId(
  client: OpenCodeV2Client,
  sessionId: string,
  targetMessageId: string,
): Promise<string | undefined> {
  const response = await client.message.list({
    sessionID: sessionId,
    order: 'asc',
  });
  const messages = Array.isArray(response?.data) ? response.data : [];
  const targetIndex = messages.findIndex((message) => message?.id === targetMessageId);
  if (targetIndex < 0) {
    throw new Error(`OpenCode Fork target message "${targetMessageId}" was not found`);
  }
  const nextMessage = messages[targetIndex + 1];
  return typeof nextMessage?.id === 'string' && nextMessage.id.length > 0
    ? nextMessage.id
    : undefined;
}

function isNotFoundError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    const message = String(error ?? '').toLowerCase();
    return message.includes('404') || message.includes('not found');
  }
  const record = error as Record<string, unknown>;
  if (record.status === 404 || record.statusCode === 404 || record._tag === 'NotFoundError') {
    return true;
  }
  const message = String(record.message ?? '').toLowerCase();
  return message.includes('404') || message.includes('not found');
}

async function deleteWithOfficialOpenCodeSdk(input: { cwd?: string; sessionId: string; runtimeRef: ProviderRuntimeRef }): Promise<void> {
  const cwd = input.cwd?.trim() || process.cwd();
  const resources = await officialOpenCodeSdkPort.start({
    cwd,
    provider: 'opencode',
    model: 'default',
    credentialSource: 'opencode',
    runtimeRef: input.runtimeRef,
  });
  let operationError: unknown;
  try {
    await resources.client.deleteSession(input);
  } catch (error) {
    operationError = error;
  }
  try {
    await closeOpenCodeServerWithTimeout(resources.server);
  } catch (closeError) {
    if (!operationError) operationError = closeError;
  }
  if (operationError) throw operationError;
}

export async function deleteOpenCodeSessionWithOfficialSdk(input: { cwd?: string; sessionId: string; runtimeRef: ProviderRuntimeRef }): Promise<void> {
  return deleteWithOfficialOpenCodeSdk(input);
}

function toOpenCodeImage(image: AgentInputImage): OpenCodeImageInput {
  return {
    name: image.name,
    mediaType: image.mediaType,
    dataUrl: image.dataUrl,
  };
}

function loadRuntime(runtimeRef?: ProviderRuntimeRef): RuntimeLoadResult {
  if (!runtimeRef) {
    throw new Error('OpenCode Runtime is required before starting a session');
  }
  const result = loadProviderRuntime(runtimeRef);
  if (isRuntimeError(result)) {
    throw new Error(`OpenCode Runtime 加载失败: ${result.message}`);
  }
  return result;
}

export const officialOpenCodeSdkPort: OpenCodeSdkPort = {
  async start({
    cwd,
    provider,
    model,
    apiKey,
    baseUrl,
    credentialSource,
    serverStartTimeoutMs = DEFAULT_OPENCODE_SERVER_START_TIMEOUT_MS,
    runtimeRef,
    mcpServers,
    modelLimits,
    additionalDirectories,
  }) {
    const perfStartedAt = Date.now();
    const runtimeLoaded = loadRuntime(runtimeRef);
    const executable = prepareOpenCodeExecutable({ runtimePath: runtimeLoaded.ref.runtimePath });
    const cliPath = executable?.executablePath ?? '(托管 Runtime CLI 路径未解析)';
    process.stderr.write(
      `[runtime] provider=opencode cli=${cliPath} runtime=${runtimeLoaded.ref.runtimePath} version=${runtimeLoaded.ref.runtimeVersion} node=${process.execPath}\n`,
    );

    const { OpenCode } = await loadOpenCodeClientSdk(runtimeLoaded);
    process.stderr.write(`[opencode-task] [perf] opencode 2.x client loaded elapsed_ms=${Date.now() - perfStartedAt}\n`);

    const existingConfig = await readNativeOpenCodeConfig();
    const instructionsFile = await writeAdditionalDirectoriesInstructionFile(additionalDirectories);
    const serverConfig = buildOpenCodeServerConfig({
      provider,
      model,
      apiKey,
      baseUrl,
      credentialSource,
      existingConfig,
      mcpServers,
      modelLimits,
      ...(instructionsFile ? { instructionFiles: [instructionsFile.filePath] } : {}),
    });

    const serverBootStartedAt = Date.now();
    let server: OpenCodeSpawnedServer;
    try {
      server = await openCodeServerLauncher.spawn({
        executablePath: executable.executablePath,
        cwd,
        hostname: '127.0.0.1',
        port: 0,
        config: serverConfig,
        timeout: serverStartTimeoutMs,
      });
    } catch (error) {
      await instructionsFile?.cleanup().catch(() => {});
      throw error;
    }

    if (instructionsFile) {
      const originalClose = server.close.bind(server);
      server.close = async () => {
        try {
          await originalClose();
        } finally {
          await instructionsFile.cleanup().catch(() => {});
        }
      };
    }
    process.stderr.write(`[opencode-task] [perf] opencode 2.x serve booted elapsed_ms=${Date.now() - serverBootStartedAt}\n`);

    try {
      const client = OpenCode.make({
        baseUrl: server.url,
        headers: buildOpenCodeBasicAuthHeader(server.password),
      });
      const lastModelBySession = new Map<string, string>();

      return {
        server,
        client: {
          async createSession({ cwd: sessionCwd }) {
            const created = await client.session.create({
              location: { directory: sessionCwd },
              model: { providerID: provider, id: model },
            });
            lastModelBySession.set(created.id, `${provider}/${model}`);
            return created;
          },
          async restoreSession({ sessionId }) {
            return await client.session.get({ sessionID: sessionId });
          },
          async forkSession({ sessionId, messageId }) {
            const before = messageId
              ? await resolveForkBoundaryMessageId(client, sessionId, messageId)
              : undefined;
            return await client.session.fork({
              sessionID: sessionId,
              ...(before ? { before } : {}),
            });
          },
          async deleteSession({ sessionId }) {
            try {
              await client.session.remove({ sessionID: sessionId });
            } catch (error) {
              if (isNotFoundError(error)) return;
              throw error;
            }
          },
          async switchAgent({ sessionId, agent }) {
            const startedAt = Date.now();
            process.stderr.write(`[opencode-task] switchAgent CALL sessionId=${sessionId} agent=${agent}\n`);
            try {
              await client.session.switchAgent({ sessionID: sessionId, agent });
              process.stderr.write(`[opencode-task] switchAgent OK sessionId=${sessionId} agent=${agent} elapsed_ms=${Date.now() - startedAt}\n`);
              return true;
            } catch (err) {
              process.stderr.write(`[opencode-task] switchAgent ERROR sessionId=${sessionId} agent=${agent} error=${err instanceof Error ? err.message : String(err)}\n`);
              return false;
            }
          },
          async prompt({ sessionId, prompt, inputPayload, images, provider: targetProvider, model: targetModel, agent }) {
            const text = inputPayload?.text ?? prompt;
            const modelKey = `${targetProvider}/${targetModel}`;
            if (lastModelBySession.get(sessionId) !== modelKey) {
              await client.session.switchModel({
                sessionID: sessionId,
                model: { providerID: targetProvider, id: targetModel },
              });
              lastModelBySession.set(sessionId, modelKey);
            }
            if (agent) {
              await client.session.switchAgent({ sessionID: sessionId, agent }).catch(() => {});
            }
            const files = images.map((image) => ({
              uri: image.dataUrl,
              source: { type: 'inline' as const },
              ...(image.name ? { name: image.name } : {}),
            }));
            const promptStartedAt = Date.now();
            process.stderr.write(`[opencode-task] SDK 2.x prompt CALL sessionId=${sessionId} model=${modelKey} agent=${agent ?? 'default'} prompt_len=${text.length} files=${files.length}\n`);
            await client.session.prompt({
              sessionID: sessionId,
              text,
              ...(files.length > 0 ? { files } : {}),
            });
            process.stderr.write(`[opencode-task] SDK 2.x prompt ACCEPTED sessionId=${sessionId} elapsed_ms=${Date.now() - promptStartedAt}\n`);
          },
          async compactSession({ sessionId }) {
            await client.session.compact({ sessionID: sessionId });
            process.stderr.write(`[opencode-task] native 2.x session compaction admitted sessionId=${sessionId}\n`);
          },
          async subscribe({ onEvent, onError, onDisconnect }) {
            let closed = false;
            const abortController = new AbortController();
            const stream = client.event.subscribe({
              signal: abortController.signal,
            });
            const reportDisconnect = (error: unknown) => {
              if (!closed) (onDisconnect ?? onError)(error);
            };
            void (async () => {
              try {
                for await (const event of stream) {
                  if (closed) break;
                  if (DEBUG_OPENCODE_EVENTS && typeof event === 'object' && event !== null) {
                    const eventType = (event as Record<string, unknown>).type;
                    if (eventType !== 'server.heartbeat') {
                      const preview = (() => {
                        try { return JSON.stringify(event).slice(0, 2000); } catch { return String(event); }
                      })();
                      process.stderr.write(`[opencode-debug] RAW 2.x SSE event type=${String(eventType ?? '(none)')} preview=${preview}\n`);
                    }
                  }
                  onEvent(event);
                }
                reportDisconnect(new Error('OpenCode SSE stream ended'));
              } catch (error) {
                if (!closed && !abortController.signal.aborted) {
                  reportDisconnect(error);
                }
              }
            })();
            return {
              async close() {
                closed = true;
                abortController.abort();
              },
            };
          },
          async abort(sessionId) {
            await client.session.interrupt({ sessionID: sessionId });
            return true;
          },
          async revertSession({ sessionId, messageId }) {
            await client.session.revert.stage({
              sessionID: sessionId,
              messageID: messageId,
              files: false,
            });
          },
          async sessionStatus({ sessionId }) {
            try {
              const active = await client.session.active();
              return active && Object.prototype.hasOwnProperty.call(active, sessionId) ? 'busy' : 'idle';
            } catch {
              return 'idle';
            }
          },
          async respondToPermission({ sessionId, requestId, response }) {
            await client.permission.reply({
              sessionID: sessionId,
              requestID: requestId,
              decision: response,
            });
            return true;
          },
          async respondToQuestion({ sessionId, requestId, answers, answerMap }) {
            if (!sessionId) {
              throw new Error('OpenCode 2.x form reply requires sessionId');
            }
            const answer: Record<string, string | number | boolean | ReadonlyArray<string>> =
              answerMap ?? Object.fromEntries(
                (Array.isArray(answers) ? answers : []).map((entry, idx) => [
                  String(idx),
                  Array.isArray(entry) ? (entry.length === 1 ? entry[0] : entry) : String(entry),
                ]),
              );
            await client.session.form.reply({
              sessionID: sessionId,
              formID: requestId,
              answer,
            });
            return true;
          },
          async cancelQuestion({ sessionId, requestId }) {
            if (!sessionId) {
              throw new Error('OpenCode 2.x form cancel requires sessionId');
            }
            await client.session.form.cancel({
              sessionID: sessionId,
              formID: requestId,
            });
          },
        },
      };
    } catch (error) {
      const failure = (error instanceof Error ? error : new Error(String(error))) as OpenCodeSdkStartFailure;
      failure.resources = { server };
      throw failure;
    }
  },
};

async function readNativeOpenCodeConfig(): Promise<OpenCodeV2Config | undefined> {
  const configPath = path.join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.config', 'opencode', 'opencode.json');
  if (!configPath || configPath.startsWith('.config')) return undefined;
  try {
    const fs = await import('node:fs/promises');
    return JSON.parse(await fs.readFile(configPath, 'utf8')) as OpenCodeV2Config;
  } catch {
    return undefined;
  }
}

type InstructionFileHandle = {
  filePath: string;
  cleanup: () => Promise<void>;
};

/** 附加目录清单 → 临时说明文件（OpenCode 的 `Config.instructions` 只接收文件路径）。 */
async function writeAdditionalDirectoriesInstructionFile(
  directories: string[] | undefined,
): Promise<InstructionFileHandle | null> {
  const prompt = formatAdditionalDirectoriesPrompt(directories);
  if (!prompt) {
    return null;
  }
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codemux-instructions-'));
  const filePath = path.join(directory, 'additional-directories.md');
  try {
    await fs.writeFile(filePath, `${prompt}\n`, 'utf8');
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  return {
    filePath,
    cleanup: async () => {
      await fs.rm(directory, { recursive: true, force: true });
    },
  };
}

export function mapOpenCodeImages(payload?: AgentInputPayload): OpenCodeImageInput[] {
  return (payload?.images ?? []).map(toOpenCodeImage);
}
