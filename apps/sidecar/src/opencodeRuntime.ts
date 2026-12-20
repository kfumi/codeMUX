import { normalizeAgentInputPayload, type AgentInputPayload } from './agentInputPayload.js';
import { normalizeAskUserQuestionAnswers, ASK_USER_QUESTION_IGNORED_MESSAGE } from './askUserQuestionCancel.js';
import { emit } from './streamEventBatcher.js';
import { OpenCodePermissionRegistry, type OpenCodePermissionResponse } from './opencodePermissions.js';
import {
  getOpenCodeEventIdentity,
  isOpenCodeSessionScopedEvent,
  isTerminalOpenCodeEvent,
  getOpenCodeEventSessionId,
  getOpenCodePayloadKey,
  getOpenCodeToolId,
  getOpenCodeToolStatus,
  getOpenCodePermissionMetadata,
  toCodeMuxEvent,
} from './opencodeEvents.js';
import type { OpenCodeEventSubscription, OpenCodePermissionUpdate } from './opencodeSdk.js';
import type { AgentPlanMode, SidecarPermissionConfig } from './agentPermissions.js';
import { isOpenCodeAutoApproveEnabled } from './agentPermissions.js';
import type { OpenCodeSessionConfig, OpenCodeSessionMapping } from './types.js';
import type { CodeMuxSubagentEvent } from './codeMuxProtocol.js';
import { OpenCodeSubagentSource } from './opencodeSubagentSource.js';
import {
  closeOpenCodeServerWithTimeout,
  mapOpenCodeImages,
  officialOpenCodeSdkPort,
  type OpenCodeClientPort,
  type OpenCodeSdkPort,
  type OpenCodeSdkReadyResources,
  type OpenCodeSdkStartFailure,
  type OpenCodeSdkStartResources,
  type OpenCodeServerHandle,
} from './opencodeSdk.js';
import { DEBUG_OPENCODE_EVENTS, setLogCtx, writeLog } from './writeLog.js';
import { resolveTurnTimeouts, type ResolvedTurnTimeouts } from './turnTimeouts.js';
import { createTurnIdleGuard, type TurnIdleGuard } from './turnIdleGuard.js';
import { resolveMutationKind, TurnArtifactAggregator } from './turnArtifactSummary.js';
import { isSteerBlockedPrompt, SteerUnavailableError } from './steer.js';
import { buildSessionTitleEvent, isOpenCodePlaceholderTitle } from './sessionTitleEvent.js';
import fs from 'node:fs';
import path from 'node:path';

type RuntimeState = 'idle' | 'starting' | 'started' | 'disposing' | 'cleanup_failed' | 'disposed';

export const DEFAULT_ACTIVE_TASK_TIMEOUT_MS = 30_000;
export const DEFAULT_SERVER_CLOSE_TIMEOUT_MS = 10_000;
const MAX_SEEN_EVENT_IDS = 2_048;
const MAX_SEEN_PAYLOAD_KEYS = 2_048;
const MAX_SEEN_PAYLOAD_CACHE_BYTES = 512 * 1024;

export interface OpenCodeRuntimeOptions {
  activeTaskTimeoutMs?: number;
  serverCloseTimeoutMs?: number;
  agentId?: string;
  emitEvent?: (event: unknown) => void;
  eventIdFactory?: () => string;
  permissionTimeoutMs?: number;
  nativeResponseTimeoutMs?: number;
}

export class OpenCodeRuntime {
  private readonly config: OpenCodeSessionConfig;
  private readonly sdk: OpenCodeSdkPort;
  private readonly activeTaskTimeoutMs: number;
  private readonly serverCloseTimeoutMs: number;
  private readonly agentId: string;
  private readonly emitEvent: (event: unknown) => void;
  private readonly eventIdFactory: () => string;
  readonly permissions: OpenCodePermissionRegistry;
  private readonly timeouts: ResolvedTurnTimeouts;
  private turnIdleGuard: TurnIdleGuard | undefined;
  private idleTimedOut = false;
  private providerFailed = false;
  private readonly questionTimeouts = new Map<string, ReturnType<typeof setTimeout>>();
  private server: OpenCodeServerHandle | undefined;
  private client: OpenCodeClientPort | undefined;
  private agentSessionId: string | undefined;
  private activeTask: Promise<void> | undefined;
  private lifecycleTail: Promise<void> = Promise.resolve();
  private startPromise: Promise<OpenCodeSessionMapping> | undefined;
  private shutdownPromise: Promise<void> | undefined;
  private state: RuntimeState = 'idle';
  private eventSubscription: OpenCodeEventSubscription | undefined;
  private readonly seenEventIds = new Map<string, true>();
  private readonly seenPayloadKeys = new Map<string, true>();
  private seenPayloadKeyBytes = 0;
  private readonly terminalSessionIds = new Set<string>();
  private readonly terminalToolIds = new Set<string>();
  private readonly compactionBoundarySessionIds = new Set<string>();
  private readonly compactionSummaryMessageIds = new Set<string>();
  private compactionSummaryInFlight = false;
  private readonly assistantMessageIdsBeforeCompaction = new Set<string>();
  /** Compaction part ids already used to arm {@link compactionSummaryInFlight} this turn. */
  private readonly compactionPartIds = new Set<string>();
  /** Tool call ids currently in the `running` state. Drives the idle guard: while any tool is running, the guard is suspended so long-running tool execution (e.g. builds, installs) is not mistaken for a hang. The tool layer is authoritative for its own timeouts. */
  private readonly runningToolIds = new Set<string>();
  private readonly pendingQuestionIds = new Set<string>();
  private readonly pendingFormFieldKeys = new Map<string, string[]>();
  private pendingTurnCompletion: { resolve: () => void; reject: (reason: unknown) => void; sessionId: string } | undefined;
  private manualCompactionInFlight = false;
  private readonly pendingTaskToolCallIds = new Set<string>();
  private readonly childTaskToolIds = new Map<string, string>();
  private readonly subagents: OpenCodeSubagentSource;
  private readonly assistantMessageIds = new Set<string>();
  private readonly userMessageIds = new Set<string>();
  private readonly streamingParts = new Map<string, import('./opencodeEvents.js').StreamingPartState>();
  private readonly toolNamesById = new Map<string, string>();
  private readonly nextSection: { kind: import('./opencodeEvents.js').NextSectionKind } = { kind: 'idle' };
  private readonly idleStreamKind: { kind: 'thinking' | 'text' } = { kind: 'thinking' };
  private eventSequence = 0;
  private turnStartedAt = 0;
  private turnFirstSdkEventLogged = false;
  private turnFirstMessageEventLogged = false;
  private turnId = 0;
  private permissionCancellationEpoch = 0;
  private permissionClosing = false;
  private permissionConfig: SidecarPermissionConfig | undefined;
  private planMode: AgentPlanMode = 'off';
  /**
   * 原生会话当前生效的 agent。仅在**确定**时赋值：新建会话服务端默认 'build'，
   * 或会话响应里带回 agent 字段。冷 server 上首次 switchAgent 实测 4374ms（热态 21ms），
   * 已知相同时跳过可以省掉这一整段。
   */
  private nativeAgent: string | undefined;
  private readonly turnArtifactAggregator: TurnArtifactAggregator;
  /** 最近一次已上报的原生标题（变化才上报；占位标题不参与）。 */
  private lastEmittedNativeTitle: string | null = null;

  constructor(
    config: OpenCodeSessionConfig,
    sdk: OpenCodeSdkPort = officialOpenCodeSdkPort,
    options: OpenCodeRuntimeOptions = {},
  ) {
    this.config = config;
    this.sdk = sdk;
    setLogCtx({ sessionId: config.sessionId });
    this.activeTaskTimeoutMs = options.activeTaskTimeoutMs ?? DEFAULT_ACTIVE_TASK_TIMEOUT_MS;
    this.serverCloseTimeoutMs = options.serverCloseTimeoutMs ?? DEFAULT_SERVER_CLOSE_TIMEOUT_MS;
    this.agentId = options.agentId ?? config.sessionId;
    this.emitEvent = options.emitEvent ?? emit;
    this.eventIdFactory = options.eventIdFactory ?? (() => crypto.randomUUID());
    this.timeouts = resolveTurnTimeouts(config.timeouts);
    this.permissions = new OpenCodePermissionRegistry({
      timeoutMs:
        options.permissionTimeoutMs
        ?? (this.timeouts.approval_timeout_ms > 0 ? this.timeouts.approval_timeout_ms : undefined),
      nativeResponseTimeoutMs: options.nativeResponseTimeoutMs,
    });
    if (!Number.isFinite(this.activeTaskTimeoutMs) || this.activeTaskTimeoutMs <= 0) {
      throw new RangeError('OpenCode active task timeout must be a positive finite number');
    }
    if (!Number.isFinite(this.serverCloseTimeoutMs) || this.serverCloseTimeoutMs <= 0) {
      throw new RangeError('OpenCode server close timeout must be a positive finite number');
    }
    this.agentSessionId = config.agentSessionId;
    this.subagents = new OpenCodeSubagentSource(this.eventIdFactory);
    this.turnArtifactAggregator = new TurnArtifactAggregator(config.cwd);
  }

  /**
   * Returns whether an ensure command can reuse this live runtime.
   *
   * `runtimeGeneration` is deliberately excluded: Rust advances it for every
   * lifecycle command, including the duplicate ensure issued when a newly
   * created session becomes visible in the frontend. The native session ID is
   * checked against the runtime's actual mapping instead.
   */
  canReuse(nextConfig: OpenCodeSessionConfig): boolean {
    if (this.state !== 'started' || !this.client || !this.agentSessionId) {
      return false;
    }
    if (
      this.config.sessionId !== nextConfig.sessionId
      || this.config.cwd !== nextConfig.cwd
      || this.config.provider !== nextConfig.provider
      || this.config.model !== nextConfig.model
      || this.config.credentialSource !== nextConfig.credentialSource
      || this.config.apiKey !== nextConfig.apiKey
      || this.config.baseUrl !== nextConfig.baseUrl
      || JSON.stringify(this.config.runtimeRef) !== JSON.stringify(nextConfig.runtimeRef)
      || JSON.stringify(this.config.timeouts) !== JSON.stringify(nextConfig.timeouts)
      || JSON.stringify(this.config.modelLimits) !== JSON.stringify(nextConfig.modelLimits)
      || JSON.stringify(this.config.additionalDirectories ?? null) !==
        JSON.stringify(nextConfig.additionalDirectories ?? null)
    ) {
      return false;
    }
    return !nextConfig.agentSessionId || nextConfig.agentSessionId === this.agentSessionId;
  }

  start(): Promise<OpenCodeSessionMapping> {
    if (this.startPromise) {
      return this.startPromise;
    }
    if (this.shutdownPromise || this.state === 'disposed' || this.state === 'disposing' || this.state === 'cleanup_failed') {
      return Promise.reject(new Error(`OpenCode runtime cannot start in state ${this.state}`));
    }

    const startPromise = this.enqueueLifecycle(() => this.startInternal());
    this.startPromise = startPromise;
    void startPromise.then(
      () => this.clearStartPromise(startPromise),
      () => this.clearStartPromise(startPromise),
    );
    return startPromise;
  }

  async sendInput(prompt: string, inputPayload?: AgentInputPayload): Promise<void> {
    const client = this.client;
    const sessionId = this.agentSessionId;
    if (this.shutdownPromise || this.state === 'disposing' || this.state === 'cleanup_failed') {
      throw new Error('OpenCode runtime is shutting down');
    }
    if (this.state !== 'started' || !client || !sessionId) {
      throw new Error('OpenCode runtime is not started');
    }
    if (this.activeTask) {
      throw new Error('OpenCode runtime already has an active task');
    }

    const normalizedPayload = normalizeAgentInputPayload(prompt, inputPayload);
    const normalizedPrompt = normalizedPayload.text;
    if (normalizedPrompt.trim() === '/compact' && (normalizedPayload.images?.length ?? 0) === 0) {
      await this.compactSession();
      return;
    }
    // 新的一轮（一条 User Message）：产物基线从这里重置。steer 与手动 compact
    // 不经过这里，产物在轮内继续累积。
    this.turnArtifactAggregator.reset();
    this.beginTurnEventState();
    setLogCtx({ sessionId: this.config.sessionId });
    writeLog('[opencode-task]', `sendInput START model=${this.config.provider}/${this.config.model} prompt_preview=${normalizedPrompt.slice(0, 120)}`);
    const task = (async () => {
      const turnCompletion = new Promise<void>((resolve, reject) => {
        this.pendingTurnCompletion = { resolve, reject, sessionId };
      });
        try {
          const agent = this.planMode === 'on' ? 'plan' : 'build';
          if (client.switchAgent && agent !== this.nativeAgent) {
            const switchStartedAt = Date.now();
            const applied = await client.switchAgent({ sessionId, agent });
            writeLog('[opencode-task]', `[perf] opencode send switchAgent agent=${agent} applied=${applied !== false} elapsed_ms=${Date.now() - switchStartedAt}`);
            if (applied !== false) {
              this.nativeAgent = agent;
            }
          } else if (client.switchAgent) {
            writeLog('[opencode-task]', `[perf] switchAgent SKIPPED (native agent already ${agent})`);
          }
          await client.prompt({
            sessionId,
            prompt: normalizedPrompt,
            inputPayload: normalizedPayload,
            images: mapOpenCodeImages(normalizedPayload),
            provider: this.config.provider,
            model: this.config.model,
            agent,
          });
      } catch (error) {
        this.pendingTurnCompletion = undefined;
        writeLog('[opencode-task]', `sendInput promptAsync FAILED error=${errorMessage(error)}`);
        throw error;
      }
      if (!this.eventSubscription) {
        if (this.pendingTurnCompletion?.sessionId === sessionId) {
          this.pendingTurnCompletion.resolve();
          this.pendingTurnCompletion = undefined;
        }
      }
      try {
        await turnCompletion;
      } catch {
        // turn completed externally (abort/timeout/error)
      }
    })();
    const handledTask = task.catch((error) => {
      if (isAbortError(error) || this.idleTimedOut || this.providerFailed) {
        writeLog('[opencode-task]', `sendInput settled (abort, idle timeout, or provider failure): ${errorMessage(error)}`);
        return;
      }
      writeLog('[opencode-task]', `sendInput ERROR propagating: ${errorMessage(error)}`);
      throw error;
    });
    this.activeTask = handledTask;
    try {
      this.idleTimedOut = false;
      this.providerFailed = false;
      this.turnIdleGuard = createTurnIdleGuard({
        idleTimeoutMs: this.timeouts.idle_timeout_ms,
        onExpired: () => {
          this.idleTimedOut = true;
          writeLog('[opencode-task]', `turn idle timeout after ${this.timeouts.idle_timeout_ms}ms; aborting session`);
          void this.client?.abort(sessionId).catch(() => undefined);
          this.handleSdkEvent({ type: 'session.error', properties: { sessionID: sessionId, error: { name: 'OpenCodeIdleTimeoutError', data: { message: `No progress events for ${this.timeouts.idle_timeout_ms}ms; turn idle timed out` } } } });
        },
      });
      this.turnIdleGuard.reset();
      await handledTask;
      writeLog('[opencode-task]', 'sendInput COMPLETE');
    } finally {
      this.turnIdleGuard?.dispose();
      this.turnIdleGuard = undefined;
      this.idleTimedOut = false;
      this.providerFailed = false;
      if (this.pendingTurnCompletion?.sessionId === sessionId) {
        this.pendingTurnCompletion = undefined;
      }
      if (this.activeTask === handledTask) {
        this.activeTask = undefined;
      }
    }
  }

  async steerActiveTurn(prompt: string, inputPayload?: AgentInputPayload): Promise<void> {
    const client = this.client;
    const sessionId = this.agentSessionId;
    if (this.shutdownPromise || this.state === 'disposing' || this.state === 'cleanup_failed') {
      throw new SteerUnavailableError('OpenCode runtime is shutting down');
    }
    if (this.state !== 'started' || !client || !sessionId || !this.activeTask) {
      throw new SteerUnavailableError('no active OpenCode turn to steer');
    }
    const payload = normalizeAgentInputPayload(prompt, inputPayload);
    if (isSteerBlockedPrompt(payload.text)) {
      throw new SteerUnavailableError('slash commands cannot steer an active OpenCode turn');
    }
    const agent = this.planMode === 'on' ? 'plan' : 'build';
    try {
      await client.prompt({
        sessionId,
        prompt: payload.text,
        inputPayload: payload,
        images: mapOpenCodeImages(payload),
        provider: this.config.provider,
        model: this.config.model,
        agent,
      });
    } catch (error) {
      if (isOpenCodeSteerRejection(error)) {
        throw new SteerUnavailableError(error instanceof Error ? error.message : String(error));
      }
      throw error;
    }
    writeLog('[opencode-task]', `steer QUEUED prompt_preview=${payload.text.slice(0, 120)}`);
  }

  private async compactSession(): Promise<void> {
    const client = this.client;
    const sessionId = this.agentSessionId;
    if (!client || !sessionId) {
      throw new Error('OpenCode runtime is not started');
    }
    if (!client.compactSession) {
      throw new Error('OpenCode runtime does not support native session compaction');
    }
    if (this.activeTask) {
      throw new Error('OpenCode runtime already has an active task');
    }

    this.beginTurnEventState();
    this.manualCompactionInFlight = true;
    setLogCtx({ sessionId: this.config.sessionId });
    writeLog('[opencode-task]', `native compact START model=${this.config.provider}/${this.config.model}`);
    const turnCompletion = new Promise<void>((resolve, reject) => {
      this.pendingTurnCompletion = { resolve, reject, sessionId };
    });
    const task = (async () => {
      try {
        await client.compactSession!({
          cwd: this.config.cwd,
          sessionId,
          provider: this.config.provider,
          model: this.config.model,
        });
      } catch (error) {
        this.pendingTurnCompletion = undefined;
        this.manualCompactionInFlight = false;
        throw error;
      }
      if (!this.eventSubscription) {
        if (this.pendingTurnCompletion?.sessionId === sessionId) {
          this.pendingTurnCompletion.resolve();
          this.pendingTurnCompletion = undefined;
        }
        return;
      }
      await turnCompletion;
    })();
    this.activeTask = task;
    try {
      this.idleTimedOut = false;
      this.turnIdleGuard = createTurnIdleGuard({
        idleTimeoutMs: this.timeouts.idle_timeout_ms,
        onExpired: () => {
          this.idleTimedOut = true;
          writeLog('[opencode-task]', `native compact idle timeout after ${this.timeouts.idle_timeout_ms}ms`);
          void this.client?.abort(sessionId).catch(() => undefined);
          this.handleSdkEvent({
            type: 'session.error',
            properties: {
              sessionID: sessionId,
              error: {
                name: 'OpenCodeIdleTimeoutError',
                data: { message: `No progress events for ${this.timeouts.idle_timeout_ms}ms; native compaction timed out` },
              },
            },
          });
        },
      });
      this.turnIdleGuard.reset();
      await task;
      writeLog('[opencode-task]', 'native compact COMPLETE');
    } finally {
      this.turnIdleGuard?.dispose();
      this.turnIdleGuard = undefined;
      this.idleTimedOut = false;
      this.manualCompactionInFlight = false;
      if (this.pendingTurnCompletion?.sessionId === sessionId) {
        this.pendingTurnCompletion = undefined;
      }
      if (this.activeTask === task) {
        this.activeTask = undefined;
      }
    }
  }

  interrupt(): Promise<void> {
    return this.enqueueLifecycle(() => this.interruptInternal());
  }

  /** Stores CodeMUX compatibility settings for per-request permission handling. */
  updatePermissions(input: OpenCodePermissionUpdate): void {
    if (input.permissionConfig !== undefined) {
      this.permissionConfig = input.permissionConfig;
    }
    if (input.planMode !== undefined) {
      this.planMode = input.planMode;
    }
  }

  respondToPermission(requestId: string, response: OpenCodePermissionResponse, codeMuxSessionId = this.config.sessionId): Promise<void> {
    return this.permissions.respond(requestId, codeMuxSessionId, response)
      .finally(() => this.syncGuardWithInteractiveState());
  }

  async respondToQuestion(requestId: string, answers: string[][]): Promise<void> {
    const timer = this.questionTimeouts.get(requestId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.questionTimeouts.delete(requestId);
    }
    const client = this.client;
    const { cancelled } = normalizeAskUserQuestionAnswers(answers.length, answers);
    try {
      if (client?.respondToQuestion) {
        // OpenCode's native question.reject settles the tool as aborted and stops the
        // turn (the agent never gets to react). Reply instead, with an answer that tells
        // the model the user ignored the card and to keep going on its own judgement —
        // that is the only path that keeps the conversation alive, matching Claude's deny.
        const payload = cancelled
          ? answers.map(() => [ASK_USER_QUESTION_IGNORED_MESSAGE])
          : answers;
        const fieldKeys = this.pendingFormFieldKeys.get(requestId);
        this.pendingFormFieldKeys.delete(requestId);
        if (cancelled && fieldKeys && client.cancelQuestion) {
          await client.cancelQuestion({
            sessionId: this.agentSessionId,
            requestId,
          });
        } else {
          const answerMap = fieldKeys
            ? Object.fromEntries(
                fieldKeys.map((key, idx) => {
                  const entry = payload[idx] ?? [];
                  return [key, entry.length <= 1 ? (entry[0] ?? '') : entry];
                }),
              )
            : undefined;
          await client.respondToQuestion({
            sessionId: this.agentSessionId,
            requestId,
            answers: payload,
            ...(answerMap ? { answerMap } : {}),
            directory: this.config.cwd,
          });
        }
        this.emitToolFinished(requestId, JSON.stringify(cancelled ? { cancelled: true } : { answers }));
      }
    } finally {
      this.pendingQuestionIds.delete(requestId);
      this.syncGuardWithInteractiveState();
    }
  }

  isPendingQuestion(requestId: string): boolean {
    return this.pendingQuestionIds.has(requestId);
  }

  resetSession(): Promise<void> {
    return this.enqueueLifecycle(async () => {
      const cancellation = this.beginPermissionCancellation();
      try {
        await this.interruptInternal();
        await this.waitForActiveTaskIfPresent();
        this.clearEventState();
        this.agentSessionId = undefined;
        await this.permissions.cancelAll(this.config.sessionId);
      } finally {
        this.finishPermissionCancellation(cancellation);
      }
    });
  }

  deleteSession(sessionId: string): Promise<void> {
    return this.enqueueLifecycle(async () => {
      const client = this.client;
      if (!client) {
        throw new Error('OpenCode client is not initialized');
      }
      await this.interruptInternal();
      await this.waitForActiveTaskIfPresent();
      await client.deleteSession({ cwd: this.config.cwd, sessionId });
    });
  }

  async forkSession(
    sourceAgentSessionId?: string,
    _sourceProviderTurnId?: string,
    _sourceProviderTurnOrdinal?: number,
    sourceProviderMessageId?: string,
  ): Promise<string> {
    const client = this.client;
    const sessionId = sourceAgentSessionId ?? this.agentSessionId;
    if (this.state !== 'started' || !client || !sessionId) {
      throw new Error('OpenCode runtime is not started');
    }
    if (this.activeTask) {
      throw new Error('Cannot fork while an OpenCode turn is active');
    }

    const child = await client.forkSession({
      cwd: this.config.cwd,
      sessionId,
      messageId: sourceProviderMessageId,
    });
    return child.id;
  }

  /**
   * 会话内回退(回退到 boundary 消息起及其后的全部内容):调 opencode 原生
   * `session.revert`,由 server 在会话记录上打 revert 标记 —— 不删存储、
   * 会话 id 与本运行时的绑定都保持不变,回退后的 warm resend 天然可用。
   * 下一次 prompt 会触发 opencode 的 cleanup 永久丢弃被回退的消息。
   */
  rewindConversation(input: { providerMessageId: string }): Promise<string> {
    return this.enqueueLifecycle(async () => {
      const client = this.client;
      const sessionId = this.agentSessionId;
      if (this.shutdownPromise || this.state === 'disposing' || this.state === 'cleanup_failed') {
        throw new Error('OpenCode runtime is shutting down');
      }
      if (this.state !== 'started' || !client || !sessionId) {
        throw new Error('OpenCode runtime is not started');
      }
      if (this.activeTask) {
        throw new Error('Cannot rewind while an OpenCode turn is active');
      }
      const boundaryMessageId = input.providerMessageId?.trim();
      if (!boundaryMessageId) {
        throw new Error('OpenCode rewind requires the boundary message id');
      }

      // 中断后 opencode server 可能仍在收尾上一个 runner(abort API 返回 ≠
      // runner 停止)。revert 属于 runner-affecting 操作,先等 status 复核为
      // idle 再动手(参考 paseo awaitRunnerQuiescence)。
      await this.waitForProviderIdle(client, sessionId);

      setLogCtx({ sessionId: this.config.sessionId });
      writeLog(
        '[opencode-task]',
        `rewindConversation START sessionId=${sessionId} boundary=${boundaryMessageId}`,
      );
      const revertStartedAt = Date.now();
      await client.revertSession({ sessionId, messageId: boundaryMessageId });
      writeLog(
        '[opencode-task]',
        `[perf] opencode rewindConversation elapsed_ms=${Date.now() - revertStartedAt}`,
      );
      return sessionId;
    });
  }

  private async waitForProviderIdle(client: OpenCodeClientPort, sessionId: string): Promise<void> {
    if (!client.sessionStatus) {
      return;
    }
    const idleTimeoutMs = 15_000;
    const deadline = Date.now() + idleTimeoutMs;
    let delayMs = 100;
    for (;;) {
      const status = await client.sessionStatus({ sessionId });
      if (status !== 'busy') {
        return;
      }
      if (Date.now() >= deadline) {
        writeLog(
          '[opencode-task]',
          `rewindConversation provider still busy after ${idleTimeoutMs}ms; proceeding with revert`,
        );
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      delayMs = Math.min(delayMs * 2, 1_000);
    }
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }
    if (this.state === 'disposed') {
      return Promise.resolve();
    }

    const shutdownPromise = this.enqueueLifecycle(() => this.disposeResources());
    this.shutdownPromise = shutdownPromise;
    void shutdownPromise.then(
      () => this.clearShutdownPromise(shutdownPromise),
      () => this.clearShutdownPromise(shutdownPromise),
    );
    return shutdownPromise;
  }

  dispose(): Promise<void> {
    return this.shutdown();
  }

  private enqueueLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.lifecycleTail.then(operation, operation);
    this.lifecycleTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private clearStartPromise(startPromise: Promise<OpenCodeSessionMapping>): void {
    if (this.startPromise === startPromise) {
      this.startPromise = undefined;
    }
  }

  private clearShutdownPromise(shutdownPromise: Promise<void>): void {
    if (this.shutdownPromise === shutdownPromise) {
      this.shutdownPromise = undefined;
    }
  }

  private async startInternal(): Promise<OpenCodeSessionMapping> {
    if (this.state === 'disposed' || this.state === 'disposing' || this.state === 'cleanup_failed') {
      throw new Error(`OpenCode runtime cannot start in state ${this.state}`);
    }
    if (this.state === 'started' && this.agentSessionId && this.client) {
      return this.mapping();
    }

    this.state = 'starting';
    const startInternalStartedAt = Date.now();
    if (!this.client) {
      let resources: OpenCodeSdkReadyResources;
      try {
        resources = await this.sdk.start({
          cwd: this.config.cwd,
          provider: this.config.provider,
          model: this.config.model,
          apiKey: this.config.apiKey,
          baseUrl: this.config.baseUrl,
          credentialSource: this.config.credentialSource,
          serverCloseTimeoutMs: this.serverCloseTimeoutMs,
          runtimeRef: this.config.runtimeRef,
          mcpServers: this.config.mcpServers,
          modelLimits: this.config.modelLimits,
          additionalDirectories: this.config.additionalDirectories,
        });
      } catch (error) {
        writeLog('[opencode-task]', `SDK start FAILED error=${errorMessage(error)}`);
        this.retainStartResources(getStartFailureResources(error));
        const cleanupError = await this.closeServerAfterStartFailure();
        this.state = cleanupError ? 'cleanup_failed' : 'idle';
        if (cleanupError) {
          throw aggregateErrors('OpenCode SDK start and cleanup failed', [error, cleanupError]);
        }
        throw error;
      }
      this.server = resources.server;
      this.client = resources.client;
      writeLog('[opencode-task]', `[perf] opencode sdk.start (server boot + client) elapsed_ms=${Date.now() - startInternalStartedAt}`);
    }

    const client = this.client;
    if (!client) {
      this.state = 'idle';
      throw new Error('OpenCode client is unavailable after server startup');
    }

    try {
      const sessionCreateStartedAt = Date.now();
      const restoredSession = Boolean(this.agentSessionId);
      const session = this.agentSessionId
        ? await client.restoreSession({ cwd: this.config.cwd, sessionId: this.agentSessionId })
        : await client.createSession({ cwd: this.config.cwd });
      writeLog('[opencode-task]', `[perf] opencode session ${restoredSession ? 'restored' : 'created'} elapsed_ms=${Date.now() - sessionCreateStartedAt}`);
      this.agentSessionId = session.id;
      // 记录原生会话的 agent：响应带 agent 字段就直接采用（恢复会话也适用），
      // 否则新建会话按服务端默认 'build'，恢复会话留空（未知，交由 sendInput 兜底切换）。
      const nativeAgentFromSession = readString((session as { agent?: unknown })?.agent);
      this.nativeAgent = nativeAgentFromSession ?? (restoredSession ? undefined : 'build');
      this.state = 'started';
      // 恢复的会话可能已在底层生成过标题（新建会话为占位标题，被过滤）。
      this.emitNativeSessionTitle(readString((session as { title?: unknown })?.title));
      // 冷 server 上首次 switchAgent 要 4s+。需要切换时在 ensure 阶段先做掉，让「打开会话即预热」
      // 把它吸收；SDK 只在 2xx 时返回 true，据此回写 nativeAgent，不确定时留给 sendInput 兜底。
      const desiredAgent = this.planMode === 'on' ? 'plan' : 'build';
      if (client.switchAgent && desiredAgent !== this.nativeAgent) {
        const preSwitchStartedAt = Date.now();
        const applied = await client.switchAgent({ sessionId: this.agentSessionId, agent: desiredAgent });
        writeLog('[opencode-task]', `[perf] opencode init switchAgent agent=${desiredAgent} applied=${applied !== false} elapsed_ms=${Date.now() - preSwitchStartedAt}`);
        if (applied !== false) {
          this.nativeAgent = desiredAgent;
        }
      }
      const subscribeStartedAt = Date.now();
      await this.subscribeToEvents();
      writeLog('[opencode-task]', `[perf] opencode event subscription established elapsed_ms=${Date.now() - subscribeStartedAt} startInternal_total_ms=${Date.now() - startInternalStartedAt}`);
      return this.mapping();
    } catch (error) {
      const requestedSessionId = this.config.agentSessionId;
      const cleanupError = await this.closeServerAfterStartFailure();
      this.state = cleanupError ? 'cleanup_failed' : 'idle';
      const startError = requestedSessionId
        ? new Error(`Failed to restore OpenCode session "${requestedSessionId}": ${String(errorMessage(error))}`)
        : error;
      if (cleanupError) {
        throw aggregateErrors('OpenCode start failed and cleanup failed', [startError, cleanupError]);
      }
      throw startError;
    }
  }

  isStarted(): boolean {
    return this.state === 'started' && !!this.agentSessionId;
  }

  buildSessionMapping(runtimeGeneration: number): OpenCodeSessionMapping {
    const mapping = this.mapping();
    return {
      ...mapping,
      runtimeGeneration,
    };
  }

  private mapping(): OpenCodeSessionMapping {
    if (!this.agentSessionId) {
      throw new Error('OpenCode session mapping is unavailable');
    }
    return {
      sessionId: this.config.sessionId,
      agentSessionId: this.agentSessionId,
      runtimeGeneration: this.config.runtimeGeneration,
    };
  }

  private syncNativeSessionTitle(event: unknown): void {
    // 只同步主会话的标题；子会话（subagent/child）标题不进父会话侧栏。
    const eventSessionId = getOpenCodeEventSessionId(event);
    if (eventSessionId && this.agentSessionId && eventSessionId !== this.agentSessionId) return;
    const record = asRecord(event);
    const data = asRecord(record?.data);
    const properties = asRecord(record?.properties);
    const title = readString(data?.title) ?? readString(asRecord(properties?.info)?.title);
    this.emitNativeSessionTitle(title);
  }

  private emitNativeSessionTitle(title: unknown): void {
    if (typeof title !== 'string') return;
    const value = title.trim();
    if (!value || isOpenCodePlaceholderTitle(value) || value === this.lastEmittedNativeTitle) return;
    this.lastEmittedNativeTitle = value;
    this.emitEvent(buildSessionTitleEvent({
      appSessionId: this.config.sessionId,
      agentKind: 'opencode',
      title: value,
      runtimeGeneration: this.config.runtimeGeneration,
    }));
  }

  private retainStartResources(resources: OpenCodeSdkStartResources | undefined): void {
    if (resources?.server) {
      this.server = resources.server;
    }
    if (resources?.client) {
      this.client = resources.client;
    }
  }

  private async subscribeToEvents(): Promise<void> {
    const client = this.client;
    if (!client?.subscribe || this.eventSubscription) {
      return;
    }
    if (DEBUG_OPENCODE_EVENTS) {
      process.stderr.write(`[opencode-debug] subscribeToEvents starting...\n`);
    }
    try {
      this.eventSubscription = await client.subscribe({
        cwd: this.config.cwd,
        onEvent: (event) => this.handleSdkEvent(event),
        onError: (error) => this.handleSdkEvent({ type: 'server.error', properties: { error, sessionID: this.agentSessionId } }),
        onRetry: (error) => this.handleSdkEvent({ type: 'server.retry', properties: { error, sessionID: this.agentSessionId } }),
        onDisconnect: (error) => this.handleSdkEvent({ type: 'server.error', properties: { error, sessionID: this.agentSessionId } }),
      });
    } catch (error) {
      throw error;
    }
  }

  private syncGuardWithInteractiveState(): void {
    const hasPendingInteraction =
      this.pendingQuestionIds.size > 0 || this.permissions.hasPending(this.config.sessionId);
    // Tools own their own timeouts. While any tool is executing, treat the turn as busy
    // rather than idle so the idle guard does not abort long-running commands (builds,
    // installs, long tests). The tool layer is authoritative for its own timeouts.
    // Running subagents count the same way: their child sessions stream on the
    // same bus, and aborting the parent turn under them would be wrong.
    const hasRunningTool = this.runningToolIds.size > 0 || this.subagents.hasRunningTasks();
    if (hasPendingInteraction || hasRunningTool) {
      this.turnIdleGuard?.suspend();
    } else {
      this.turnIdleGuard?.resume();
    }
  }

  private subagentContext(): { sessionId: string } {
    return { sessionId: this.config.sessionId };
  }

  private emitSubagentEvents(events: CodeMuxSubagentEvent[]): void {
    for (const event of events) {
      this.emitEvent(event);
    }
  }

  /** Mirror child tool lifecycle into the running-tool set that suspends the idle guard. */
  private trackChildSubagentToolActivity(events: CodeMuxSubagentEvent[]): void {
    let changed = false;
    for (const event of events) {
      if (event.type !== 'subagent_timeline') continue;
      const inner = event.event;
      if (inner.type === 'tool_started' && typeof inner.tool_use_id === 'string') {
        this.runningToolIds.add(inner.tool_use_id);
        changed = true;
      }
      if (inner.type === 'tool_finished' && typeof inner.tool_use_id === 'string') {
        this.runningToolIds.delete(inner.tool_use_id);
        changed = true;
      }
    }
    if (changed) this.syncGuardWithInteractiveState();
  }

  private handleSdkEvent(event: unknown): void {
    const eventSessionId = getOpenCodeEventSessionId(event);
    const activeSessionId = this.agentSessionId;
    const eventProperties = (event as { properties?: Record<string, unknown> })?.properties;
    const eventMessageId = typeof eventProperties?.messageID === 'string' ? eventProperties.messageID : undefined;
    if (eventMessageId) {
      setLogCtx({ sessionId: this.config.sessionId, messageId: eventMessageId });
    }
    const type = typeof (event as { type?: unknown })?.type === 'string' ? (event as { type: string }).type : '';
    if (type === 'server.heartbeat') {
      return;
    }
    if (type === 'session.updated' || type === 'session.renamed') {
      // OpenCode 首条用户消息后由后台 title agent 生成标题并通过 session.renamed（2.x）
      // 或 session.updated（1.x）推送。在此提前消费，不走时间线投影。
      this.syncNativeSessionTitle(event);
    }
    const eventLower = type.toLowerCase();
    const isCompactionCompletedEvent =
      type === 'session.compaction.ended'
      || type === 'session.next.compaction.ended'
      || type === 'session.compacted';
    if (DEBUG_OPENCODE_EVENTS) {
      const eventJson = (() => { try { return JSON.stringify(event).slice(0, 2000) } catch { return String(event).slice(0, 2000) } })();
      process.stderr.write(`[opencode-debug] handleSdkEvent type=${type} sessionId=${eventSessionId ?? 'null'} activeSessionId=${activeSessionId ?? 'null'} event=${eventJson}\n`);
    }
    if (eventLower.includes('cancel') || eventLower.includes('abort') || eventLower.includes('interrupt') || type === 'session.error') {
      writeLog('[opencode-task]', `handleSdkEvent type=${type} eventSessionId=${eventSessionId ?? 'null'} activeSessionId=${activeSessionId ?? 'null'} event=${JSON.stringify(event).slice(0, 500)}`);
    }
    if ((type === 'permission.updated' || type === 'permission.asked') && this.permissionClosing) {
      return;
    }
    this.syncGuardWithInteractiveState();
    const identity = getOpenCodeEventIdentity(event, this.turnId);
    const payloadKey = identity ? undefined : getOpenCodePayloadKey(event);
    if ((identity && this.seenEventIds.has(identity)) || (payloadKey && this.seenPayloadKeys.has(payloadKey))) {
      return;
    }
    if (!this.turnFirstSdkEventLogged && this.activeTask) {
      this.turnFirstSdkEventLogged = true;
      writeLog('[opencode-task]', `[perf] first sdk event after sendInput type=${type} elapsed_ms=${Date.now() - this.turnStartedAt}`);
    }
    if (!this.turnFirstMessageEventLogged && this.activeTask && type.toLowerCase().includes('message')) {
      this.turnFirstMessageEventLogged = true;
      writeLog('[opencode-task]', `[perf] first message event after sendInput type=${type} elapsed_ms=${Date.now() - this.turnStartedAt}`);
    }
    if (isOpenCodeSessionScopedEvent(type) && !eventSessionId) {
      if (identity) {
        this.rememberSeenEventId(identity);
      } else if (payloadKey) {
        this.rememberSeenPayloadKey(payloadKey);
      }
      const diagnosticEvents = toCodeMuxEvent(event, {
        agentId: this.agentId,
        sessionId: this.config.sessionId,
        agentSessionId: this.agentSessionId,
        sequence: this.eventSequence,
        durationMs: this.turnStartedAt > 0 ? Date.now() - this.turnStartedAt : 0,
        terminalSessionIds: this.terminalSessionIds,
        terminalToolIds: this.terminalToolIds,
        compactionBoundarySessionIds: this.compactionBoundarySessionIds,
        compactionSummaryMessageIds: this.compactionSummaryMessageIds,
        compactionSummaryInFlight: this.compactionSummaryInFlight,
        assistantMessageIdsBeforeCompaction: this.compactionSummaryInFlight
          ? this.assistantMessageIdsBeforeCompaction
          : undefined,
        assistantMessageIds: this.assistantMessageIds,
        userMessageIds: this.userMessageIds,
        turnId: this.turnId,
        eventIdFactory: this.eventIdFactory,
        streamingParts: this.streamingParts,
        toolNamesById: this.toolNamesById,
        nextSection: this.nextSection,
        idleStreamKind: this.idleStreamKind,
      });
      for (const diagnosticEvent of diagnosticEvents) {
        this.emitEvent(diagnosticEvent);
      }
      this.eventSequence += diagnosticEvents.length;
      return;
    }

    // Handle permission and question events from ANY session (including subagents)
    // These must be processed before the session filter below.
    if (type === 'permission.updated' || type === 'permission.asked') {
      this.handlePermissionEvent(event, eventSessionId, identity, payloadKey);
      if (identity) {
        this.rememberSeenEventId(identity);
      } else if (payloadKey) {
        this.rememberSeenPayloadKey(payloadKey);
      }
      return;
    }
    if (type === 'question.asked' || type === 'form.created') {
      this.handleQuestionEvent(event, eventSessionId, identity, payloadKey);
      if (identity) {
        this.rememberSeenEventId(identity);
      } else if (payloadKey) {
        this.rememberSeenPayloadKey(payloadKey);
      }
      return;
    }

    const toolId = getOpenCodeToolId(event);
    const toolStatus = getOpenCodeToolStatus(event);
    this.captureChildTaskSession(event, type, toolId, toolStatus);
    if (!eventSessionId || eventSessionId === activeSessionId) {
      // Parent-session declaration signals (subtask part, Task tool part) must
      // be observed before the parent timeline projection renders the card.
      this.emitSubagentEvents(this.subagents.observeParentEvent(event, this.subagentContext()));
    }
    if (eventSessionId && eventSessionId !== activeSessionId) {
      if (eventSessionId && isFreeTierLimitRetry(event) && this.childTaskToolIds.has(eventSessionId)) {
        this.failParentTurnForChildProviderError(eventSessionId, event);
      } else if (this.subagents.isChildSession(eventSessionId)) {
        const subagentEvents = this.subagents.observeChildEvent(event, eventSessionId, this.subagentContext());
        this.trackChildSubagentToolActivity(subagentEvents);
        this.emitSubagentEvents(subagentEvents);
        if (isChildTerminalEventType(type)) {
          this.childTaskToolIds.delete(eventSessionId);
        }
        if (identity) {
          this.rememberSeenEventId(identity);
        } else if (payloadKey) {
          this.rememberSeenPayloadKey(payloadKey);
        }
      } else if (isChildTerminalEventType(type)) {
        this.childTaskToolIds.delete(eventSessionId);
      }
      return;
    }
    if ((type === 'session.idle' || type === 'session.execution.succeeded') && this.childTaskToolIds.size > 0) {
      writeLog(
        '[opencode-task]',
        `ignoring parent ${type} while child tasks are active count=${this.childTaskToolIds.size}`,
      );
      return;
    }
    const terminalSessionId = eventSessionId ?? activeSessionId;
    if (terminalSessionId && this.terminalSessionIds.has(terminalSessionId) && isTerminalEventType(type)) {
      return;
    }
    if (type === 'message.part.updated') {
      const properties = asRecord(asRecord(event)?.properties);
      const part = asRecord(properties?.part);
      const partId = readString(part?.id);
      // OpenCode emits `message.part.updated` for the compaction marker both when
      // the part is created (compaction start) and again when it is finalized
      // (compaction end). The final emit can land *after* the summary's
      // `message.updated` has already cleared the gate, which would re-arm it with
      // no later clear and suppress the entire post-compaction answer. Arm once per
      // part id so the trailing update cannot resurrect the gate.
      if (readString(part?.type) === 'compaction' && partId && !this.compactionPartIds.has(partId)) {
        this.compactionPartIds.add(partId);
        this.assistantMessageIdsBeforeCompaction.clear();
        for (const id of this.assistantMessageIds) {
          this.assistantMessageIdsBeforeCompaction.add(id);
        }
        this.compactionSummaryInFlight = true;
      }
    }
    if (type === 'session.next.compaction.started' || type === 'session.compaction.started') {
      this.assistantMessageIdsBeforeCompaction.clear();
      for (const id of this.assistantMessageIds) {
        this.assistantMessageIdsBeforeCompaction.add(id);
      }
      this.compactionSummaryInFlight = true;
    }
    if (type === 'session.compaction.ended' || type === 'session.compaction.failed') {
      this.compactionSummaryInFlight = false;
      this.assistantMessageIdsBeforeCompaction.clear();
    }
    if (type === 'message.updated') {
      const properties = asRecord(asRecord(event)?.properties);
      const info = asRecord(properties?.info);
      const messageId = readString(info?.id);
      if (messageId && readString(info?.role) === 'assistant') this.assistantMessageIds.add(messageId);
      if (messageId && readString(info?.role) === 'user') this.userMessageIds.add(messageId);
      if (
        messageId
        && readString(info?.role) === 'assistant'
        && readString(info?.mode) === 'compaction'
        && info?.summary === true
      ) {
        this.compactionSummaryMessageIds.add(messageId);
        const completedTime = asRecord(info?.time)?.completed;
        if (completedTime != null || readString(info?.finish) === 'stop') {
          this.compactionSummaryInFlight = false;
          this.assistantMessageIdsBeforeCompaction.clear();
        }
      }
    }
    if (toolId && this.terminalToolIds.has(toolId)) {
      return;
    }

    if (identity) {
      this.rememberSeenEventId(identity);
    } else if (payloadKey) {
      this.rememberSeenPayloadKey(payloadKey);
    }
    if ((type === 'session.idle' || type === 'session.execution.succeeded') && this.pendingTaskToolCallIds.size > 0 && activeSessionId) {
      for (const taskId of this.pendingTaskToolCallIds) {
        this.emitToolFinished(taskId, '', activeSessionId);
      }
      this.pendingTaskToolCallIds.clear();
      // Pending Task tools were also tracked as running; ensure the guard reconsiders.
      this.syncGuardWithInteractiveState();
    }
    const events = toCodeMuxEvent(event, {
      agentId: this.agentId,
      sessionId: this.config.sessionId,
      agentSessionId: this.agentSessionId,
      sequence: this.eventSequence,
      durationMs: this.turnStartedAt > 0 ? Date.now() - this.turnStartedAt : 0,
      terminalSessionIds: this.terminalSessionIds,
      terminalToolIds: this.terminalToolIds,
      compactionBoundarySessionIds: this.compactionBoundarySessionIds,
      compactionSummaryMessageIds: this.compactionSummaryMessageIds,
      compactionSummaryInFlight: this.compactionSummaryInFlight,
      assistantMessageIdsBeforeCompaction: this.compactionSummaryInFlight
        ? this.assistantMessageIdsBeforeCompaction
        : undefined,
      assistantMessageIds: this.assistantMessageIds,
      userMessageIds: this.userMessageIds,
      turnId: this.turnId,
      eventIdFactory: this.eventIdFactory,
      streamingParts: this.streamingParts,
      toolNamesById: this.toolNamesById,
      nextSection: this.nextSection,
      idleStreamKind: this.idleStreamKind,
    });
    const serialized = JSON.stringify(event);
    if (serialized.toLowerCase().includes('cancelled') || serialized.includes('Task cancelled') || serialized.includes('task was cancelled')) {
      process.stderr.write(`[opencode-task][error] CANCELLED_DETECTED type=${type} sessionId=${eventSessionId ?? this.agentSessionId ?? 'null'} preview=${serialized.slice(0, 800)}\n`);
    }
    for (const normalizedEvent of events) {
      const toEmit = normalizedEvent.type === 'stream_event'
        ? { ...normalizedEvent, session_id: this.config.sessionId }
        : normalizedEvent;
      this.emitTimelineEvent(toEmit as Record<string, unknown>);
    }
    this.eventSequence += events.length;

    if (isCompactionCompletedEvent && this.manualCompactionInFlight && activeSessionId) {
      // V2 compaction completion is not guaranteed to be followed by session.idle.
      // Feed the normal terminal path so the frontend also leaves its running state.
      this.handleSdkEvent({ type: 'session.idle', properties: { sessionID: activeSessionId } });
      return;
    }

    for (const normalizedEvent of events) {
      if (
        normalizedEvent.type === 'tool_started'
        && typeof normalizedEvent.tool_use_id === 'string'
      ) {
        this.runningToolIds.add(normalizedEvent.tool_use_id);
        if (normalizedEvent.name === 'Task' || normalizedEvent.name === 'Agent') {
          this.pendingTaskToolCallIds.add(normalizedEvent.tool_use_id);
        }
      }
      if (
        normalizedEvent.type === 'tool_finished'
        && typeof normalizedEvent.tool_use_id === 'string'
      ) {
        this.runningToolIds.delete(normalizedEvent.tool_use_id);
      }
    }
    // Tool lifecycle changed running state; recompute guard suspension.
    this.syncGuardWithInteractiveState();

    if (terminalSessionId && isTerminalEventType(type)) {
      if (events.some((eventItem) => eventItem.type === 'turn_finished')) {
        this.terminalSessionIds.add(terminalSessionId);
        this.turnStartedAt = 0;
      }
      const pending = this.pendingTurnCompletion;
      if (pending && pending.sessionId === terminalSessionId) {
        writeLog('[opencode-task]', `handleSdkEvent RESOLVE_TURN type=${type}`);
        this.pendingTurnCompletion = undefined;
        if (type === 'session.error' || type === 'session.execution.failed') {
          const record = asRecord(event);
          const payload = asRecord(record?.data) ?? asRecord(record?.properties);
          const errorData = payload?.error;
          const errorMsg = errorData instanceof Error
            ? errorData.message
            : typeof errorData === 'object' && errorData !== null
              ? readString((errorData as Record<string, unknown>).message) ?? JSON.stringify(errorData)
              : errorData ? String(errorData) : 'Session error';
          pending.reject(errorData instanceof Error ? errorData : new Error(errorMsg));
        } else {
          pending.resolve();
        }
      }
    }
    if (toolId && (toolStatus === 'completed' || toolStatus === 'error')) {
      this.terminalToolIds.add(toolId);
    }
  }

  private captureChildTaskSession(
    event: unknown,
    type: string,
    toolId: string | undefined,
    toolStatus: string | undefined,
  ): void {
    const isToolRunningEvent =
      (type === 'message.part.updated' && (toolStatus === 'pending' || toolStatus === 'running'))
      || type === 'session.tool.called'
      || type === 'session.tool.progress';
    if (!isToolRunningEvent || !toolId) {
      return;
    }
    const record = asRecord(event);
    const data = asRecord(record?.data);
    const properties = asRecord(record?.properties);
    const part = asRecord(properties?.part);
    const state = asRecord(part?.state);
    const metadata = asRecord(data?.metadata) ?? asRecord(state?.metadata);
    const childSessionId =
      readString(metadata?.sessionId)
      ?? readString(metadata?.sessionID)
      ?? readString(metadata?.session_id);
    if (childSessionId) {
      this.childTaskToolIds.set(childSessionId, toolId);
    }
  }

  private failParentTurnForChildProviderError(childSessionId: string, event: unknown): void {
    const parentSessionId = this.agentSessionId;
    if (!parentSessionId || this.providerFailed || (!this.activeTask && !this.pendingTurnCompletion)) {
      return;
    }

    const message = providerFailureMessage(event);
    const toolId = this.childTaskToolIds.get(childSessionId);
    this.providerFailed = true;
    this.childTaskToolIds.delete(childSessionId);
    writeLog(
      '[opencode-task]',
      `child provider failure childSessionId=${childSessionId} toolId=${toolId ?? 'unknown'} error=${message}`,
    );
    if (toolId) {
      this.pendingTaskToolCallIds.delete(toolId);
      this.emitToolFinished(toolId, message, parentSessionId, true);
    }
    this.emitSubagentEvents(this.subagents.failSession(childSessionId, this.subagentContext()));
    this.syncGuardWithInteractiveState();
    void this.client?.abort(parentSessionId).catch(() => undefined);
    this.handleSdkEvent({
      type: 'session.error',
      properties: {
        sessionID: parentSessionId,
        error: {
          name: 'OpenCodeProviderQuotaError',
          data: {
            code: 'free_tier_limit',
            childSessionId,
            message,
          },
        },
      },
    });
  }

  private buildMutationFileSnapshot(
    toolUseId: string,
    toolName: string,
    input: Record<string, unknown>,
  ): Record<string, unknown> | null {
    // 写入/编辑类工具在执行前读取磁盘作为变更前基线。补丁类工具自带完整
    // 内容，不需要快照。工具名经归一化表判定，大小写与命名变体都能命中。
    const kind = resolveMutationKind(toolName);
    if (kind !== 'write' && kind !== 'edit') return null;

    const filePath = typeof input.file_path === 'string'
      ? input.file_path
      : typeof input.filePath === 'string'
        ? input.filePath
        : null;
    if (!filePath) return null;

    const absolutePath = path.isAbsolute(filePath)
      ? filePath
      : path.join(this.config.cwd, filePath);
    const normalizedPath = absolutePath.replace(/\\/g, '/');

    try {
      const original = fs.readFileSync(absolutePath, 'utf-8');
      return {
        type: 'file_snapshot',
        session_id: this.config.sessionId,
        file_path: normalizedPath,
        original_content: original,
        is_new: false,
        tool_use_id: toolUseId,
        event_id: this.eventIdFactory(),
      };
    } catch {
      return {
        type: 'file_snapshot',
        session_id: this.config.sessionId,
        file_path: normalizedPath,
        original_content: '',
        is_new: true,
        tool_use_id: toolUseId,
        event_id: this.eventIdFactory(),
      };
    }
  }

  private emitTimelineEvent(event: Record<string, unknown>): void {
    const eventsToEmit: Record<string, unknown>[] = [];

    if (event.type === 'tool_started' && typeof event.tool_use_id === 'string' && typeof event.name === 'string') {
      const input = event.input && typeof event.input === 'object' && !Array.isArray(event.input)
        ? event.input as Record<string, unknown>
        : {};
      const snapshot = this.buildMutationFileSnapshot(event.tool_use_id, event.name, input);
      if (snapshot) {
        eventsToEmit.push(snapshot);
        this.turnArtifactAggregator.observe(snapshot);
      }
      this.turnArtifactAggregator.observe(event);
    } else if (event.type === 'turn_finished') {
      // 产物汇总按「轮」累积：只发射累计，不在内部 turn 收尾时清空；
      // 清空发生在下一次 sendInput（新的一轮）。
      const summary = this.turnArtifactAggregator.flushSummary(this.config.sessionId);
      if (summary) {
        eventsToEmit.push(summary as Record<string, unknown>);
      }
    } else if (event.type === 'tool_finished') {
      this.turnArtifactAggregator.observe(event);
    }

    eventsToEmit.push(event);
    for (const timelineEvent of eventsToEmit) {
      if (DEBUG_OPENCODE_EVENTS) {
        const emitJson = (() => { try { return JSON.stringify(timelineEvent).slice(0, 1000) } catch { return String(timelineEvent).slice(0, 1000) } })();
        process.stderr.write(`[opencode-debug] EMIT to frontend type=${timelineEvent.type ?? '(no type)'} preview=${emitJson}\n`);
      }
      this.emitEvent(timelineEvent);
    }
  }

  private beginTurnEventState(): void {
    this.turnId += 1;
    this.terminalSessionIds.clear();
    this.terminalToolIds.clear();
    this.toolNamesById.clear();
    this.compactionBoundarySessionIds.clear();
    this.compactionSummaryMessageIds.clear();
    this.compactionSummaryInFlight = false;
    this.assistantMessageIdsBeforeCompaction.clear();
    this.compactionPartIds.clear();
    this.runningToolIds.clear();
    this.pendingTaskToolCallIds.clear();
    this.childTaskToolIds.clear();
    this.assistantMessageIds.clear();
    this.userMessageIds.clear();
    this.streamingParts.clear();
    this.nextSection.kind = 'idle';
    this.idleStreamKind.kind = 'thinking';
    this.turnStartedAt = Date.now();
    this.turnFirstSdkEventLogged = false;
    this.turnFirstMessageEventLogged = false;
  }

  private rememberSeenEventId(identity: string): void {
    this.seenEventIds.set(identity, true);
    while (this.seenEventIds.size > MAX_SEEN_EVENT_IDS) {
      const oldest = this.seenEventIds.keys().next().value;
      if (oldest === undefined) break;
      this.seenEventIds.delete(oldest);
    }
  }

  private rememberSeenPayloadKey(key: string): void {
    if (this.seenPayloadKeys.has(key)) return;
    this.seenPayloadKeys.set(key, true);
    this.seenPayloadKeyBytes += Buffer.byteLength(key, 'utf8');
    while (this.seenPayloadKeys.size > MAX_SEEN_PAYLOAD_KEYS || this.seenPayloadKeyBytes > MAX_SEEN_PAYLOAD_CACHE_BYTES) {
      const oldest = this.seenPayloadKeys.keys().next().value;
      if (oldest === undefined) break;
      this.seenPayloadKeys.delete(oldest);
      this.seenPayloadKeyBytes -= Buffer.byteLength(oldest, 'utf8');
    }
  }

  private clearEventState(): void {
    for (const timer of this.questionTimeouts.values()) {
      clearTimeout(timer);
    }
    this.questionTimeouts.clear();
    this.turnArtifactAggregator.reset();
    this.seenEventIds.clear();
    this.seenPayloadKeys.clear();
    this.seenPayloadKeyBytes = 0;
    this.subagents.reset();
    this.terminalSessionIds.clear();
    this.terminalToolIds.clear();
    this.compactionBoundarySessionIds.clear();
    this.compactionSummaryMessageIds.clear();
    this.compactionSummaryInFlight = false;
    this.assistantMessageIdsBeforeCompaction.clear();
    this.compactionPartIds.clear();
    this.runningToolIds.clear();
    this.childTaskToolIds.clear();
    this.assistantMessageIds.clear();
    this.userMessageIds.clear();
    this.streamingParts.clear();
    this.nextSection.kind = 'idle';
    this.idleStreamKind.kind = 'thinking';
    this.turnStartedAt = 0;
  }

  private handlePermissionEvent(event: unknown, eventSessionId: string | undefined, nativeRequestIdentity: string | undefined, nativePayloadFingerprint: string | undefined): void {
    const record = asRecord(event);
    const payload = asRecord(record?.data) ?? asRecord(record?.properties);
    const requestId = readString(payload?.id);
    if (!requestId) {
      return;
    }
    const permissionType = readString(payload?.action) ?? readString(payload?.type) ?? readString(payload?.permission) ?? 'unknown';
    const description = readString(payload?.message) ?? readString(payload?.title) ?? permissionType;
    const metadata = getOpenCodePermissionMetadata(payload);
    const openCodeSessionId = eventSessionId ?? readString(payload?.sessionID);
    const rawPermission = payload ?? event;
    const registration = this.permissions.upsert({
      requestId,
      openCodeSessionId,
      codeMuxSessionId: this.config.sessionId,
      permissionType,
      description,
      metadata,
      raw: rawPermission,
      nativeRequestIdentity,
      nativePayloadFingerprint,
      respond: async (response) => {
        const client = this.client;
        if (!client || !openCodeSessionId) {
          throw new Error('OpenCode permission response session is unavailable');
        }
        await client.respondToPermission({ sessionId: openCodeSessionId, requestId, response });
      },
    });
    if (!registration.accepted) {
      return;
    }
    if (isOpenCodeAutoApproveEnabled(this.permissionConfig)) {
      void this.permissions.respond(requestId, this.config.sessionId, 'once').catch((error: unknown) => {
        writeLog('[opencode-task]', `auto-approve permission FAILED requestId=${requestId} error=${errorMessage(error)}`);
      });
      return;
    }
    this.emitEvent({
      type: 'permission_requested',
      agent_id: this.agentId,
      session_id: this.config.sessionId,
      ...(openCodeSessionId ? { agent_session_id: openCodeSessionId, opencode_session_id: openCodeSessionId } : {}),
      sequence: this.eventSequence,
      request_id: requestId,
      permission_id: requestId,
      permission_type: permissionType,
      description,
      ...(metadata ? { metadata } : {}),
      event_id: this.eventIdFactory(),
    });
    this.eventSequence += 1;
    this.syncGuardWithInteractiveState();
  }

  private handleQuestionEvent(event: unknown, eventSessionId: string | undefined, nativeRequestIdentity: string | undefined, nativePayloadFingerprint: string | undefined): void {
    const record = asRecord(event);
    const data = asRecord(record?.data);
    const form = asRecord(data?.form);
    const properties = asRecord(record?.properties);
    const requestId = readString(form?.id) ?? readString(properties?.id);
    if (!requestId) {
      return;
    }
    let normalizedQuestions: Array<{
      question: string;
      header?: string;
      options: Array<{ label: string; description?: string }>;
      multiSelect: boolean;
    }> = [];
    if (form) {
      const formTitle = readString(form.title);
      const rawFields = form.fields;
      const entries: Array<[string, Record<string, unknown> | undefined]> = Array.isArray(rawFields)
        ? rawFields.map((f, idx) => {
            const fr = asRecord(f);
            return [readString(fr?.id) ?? readString(fr?.name) ?? String(idx), fr];
          })
        : rawFields && typeof rawFields === 'object'
          ? Object.entries(rawFields as Record<string, unknown>).map(([key, value]) => [key, asRecord(value)])
          : [];
      const fieldKeys: string[] = [];
      for (const [key, fr] of entries) {
        fieldKeys.push(key);
        const opts = Array.isArray(fr?.options)
          ? (fr.options as Array<Record<string, unknown>>).map((opt) => ({
              label: String(opt.label ?? opt.value ?? ''),
              ...(opt.description ? { description: String(opt.description) } : {}),
            }))
          : [];
        normalizedQuestions.push({
          question: readString(fr?.label) ?? readString(fr?.question) ?? readString(fr?.prompt) ?? formTitle ?? key,
          header: readString(fr?.header) ?? formTitle,
          options: opts,
          multiSelect: fr?.multiple === true || readString(fr?.type) === 'multiselect',
        });
      }
      if (fieldKeys.length > 0) {
        this.pendingFormFieldKeys.set(requestId, fieldKeys);
      }
    } else {
      const questions = readArray(properties?.questions);
      if (!questions || questions.length === 0) {
        return;
      }
      normalizedQuestions = questions.map((q: unknown) => {
        const qr = asRecord(q);
        const options = Array.isArray(qr?.options) ? (qr.options as Array<Record<string, unknown>>).map((opt) => ({
          label: String(opt.label ?? ''),
          ...(opt.description ? { description: String(opt.description) } : {}),
        })) : [];
        return {
          question: readString(qr?.question) ?? '',
          header: readString(qr?.header),
          options,
          multiSelect: qr?.multiple === true,
        };
      });
    }
    if (normalizedQuestions.length === 0) {
      return;
    }
    this.pendingQuestionIds.add(requestId);
    const openCodeSessionId = eventSessionId ?? readString(form?.sessionID) ?? readString(properties?.sessionID);
    this.emitToolStarted(requestId, 'request_user_input', { questions: normalizedQuestions }, openCodeSessionId);
    this.emitEvent({
      type: 'user_input_requested',
      agent_id: this.agentId,
      session_id: this.config.sessionId,
      ...(openCodeSessionId ? { agent_session_id: openCodeSessionId, opencode_session_id: openCodeSessionId } : {}),
      tool_use_id: requestId,
      questions: normalizedQuestions,
      sequence: this.eventSequence,
      event_id: this.eventIdFactory(),
    });
    this.eventSequence += 1;
    if (this.timeouts.question_timeout_ms > 0) {
      const timer = setTimeout(() => {
        this.questionTimeouts.delete(requestId);
        void this.respondToQuestion(requestId, []).catch(() => undefined);
      }, this.timeouts.question_timeout_ms);
      timer.unref?.();
      this.questionTimeouts.set(requestId, timer);
    }
    this.syncGuardWithInteractiveState();
  }

  private emitToolStarted(
    toolUseId: string,
    name: string,
    input: Record<string, unknown>,
    agentSessionId?: string,
  ): void {
    this.emitEvent({
      type: 'tool_started',
      session_id: this.config.sessionId,
      tool_use_id: toolUseId,
      name,
      input,
      event_id: this.eventIdFactory(),
      sequence: this.eventSequence,
      ...(agentSessionId ? { agent_session_id: agentSessionId, opencode_session_id: agentSessionId } : {}),
    });
    this.eventSequence += 1;
  }

  private emitToolFinished(toolUseId: string, content: string, agentSessionId?: string, isError = false): void {
    this.runningToolIds.delete(toolUseId);
    this.pendingTaskToolCallIds.delete(toolUseId);
    this.emitEvent({
      type: 'tool_finished',
      session_id: this.config.sessionId,
      tool_use_id: toolUseId,
      content,
      is_error: isError,
      event_id: this.eventIdFactory(),
      sequence: this.eventSequence,
      ...(agentSessionId ? { agent_session_id: agentSessionId, opencode_session_id: agentSessionId } : {}),
    });
    this.eventSequence += 1;
  }

  private async closeEventSubscription(errors: unknown[]): Promise<void> {
    const subscription = this.eventSubscription;
    this.eventSubscription = undefined;
    if (!subscription) {
      return;
    }
    try {
      await subscription.close();
    } catch (error) {
      errors.push(error);
    }
  }
  private async interruptInternal(): Promise<void> {
    writeLog('[opencode-task]', `interruptInternal START state=${this.state} hasActiveTask=${!!this.activeTask}`);
    const cancellation = this.beginPermissionCancellation();
    try {
      await this.permissions.cancelAll(this.config.sessionId);
      const client = this.client;
      const sessionId = this.agentSessionId;
      if (client && sessionId && this.activeTask) {
        try {
          writeLog('[opencode-task]', 'interruptInternal calling client.abort');
          await client.abort(sessionId);
          writeLog('[opencode-task]', 'interruptInternal client.abort DONE');
        } catch (error) {
          writeLog('[opencode-task]', `interruptInternal client.abort ERROR error=${errorMessage(error)} isAbort=${isAbortError(error)}`);
          if (!isAbortError(error)) {
            throw error;
          }
        }
        this.handleSdkEvent({ type: 'session.interrupted', properties: { sessionID: sessionId } });
      }
      // Stop means stop: child sessions run independently of the parent, so
      // abort them too, then surface every running child as failed.
      for (const childSessionId of [...this.childTaskToolIds.keys()]) {
        void client?.abort(childSessionId).catch(() => undefined);
      }
      if (this.subagents.hasRunningTasks()) {
        this.emitSubagentEvents(this.subagents.failRunningTasks(this.subagentContext()));
      }
      await this.permissions.cancelAll(this.config.sessionId);
    } finally {
      this.finishPermissionCancellation(cancellation);
    }
    writeLog('[opencode-task]', 'interruptInternal END');
  }

  private async disposeResources(): Promise<void> {
    this.state = 'disposing';
    const cancellation = this.beginPermissionCancellation();
    const errors: unknown[] = [];
    try {
      await this.permissions.cancelAll(this.config.sessionId);
      try {
        await this.interruptInternal();
      } catch (error) {
        errors.push(error);
      }

      try {
        await this.waitForActiveTaskIfPresent();
      } catch (error) {
        errors.push(error);
      }
      this.activeTask = undefined;

      this.pendingTurnCompletion = undefined;
      this.pendingTaskToolCallIds.clear();
      for (const timer of this.questionTimeouts.values()) {
        clearTimeout(timer);
      }
      this.questionTimeouts.clear();

      await this.closeEventSubscription(errors);
      await this.permissions.cancelAll(this.config.sessionId);
      this.agentSessionId = undefined;
      this.client = undefined;

      const server = this.server;
      if (server) {
        try {
          await this.closeServerWithTimeout(server);
          this.server = undefined;
        } catch (error) {
          errors.push(error);
        }
      }

      if (errors.length > 0) {
        throw aggregateErrors('OpenCode runtime cleanup failed', errors);
      }
      this.state = 'disposed';
    } catch (error) {
      this.state = 'cleanup_failed';
      throw error;
    } finally {
      this.finishPermissionCancellation(cancellation, true);
    }
  }

  private beginPermissionCancellation(): { epoch: number; owner: boolean } {
    if (this.permissionClosing) {
      return { epoch: this.permissionCancellationEpoch, owner: false };
    }
    this.permissionCancellationEpoch += 1;
    this.permissionClosing = true;
    return { epoch: this.permissionCancellationEpoch, owner: true };
  }

  private finishPermissionCancellation(cancellation: { epoch: number; owner: boolean }, keepClosed = false): void {
    if (cancellation.owner && cancellation.epoch === this.permissionCancellationEpoch && !keepClosed) {
      this.permissionClosing = false;
    }
  }

  private async waitForActiveTaskIfPresent(): Promise<void> {
    const activeTask = this.activeTask;
    if (!activeTask) {
      return;
    }
    await this.waitForActiveTask(activeTask);
  }

  private async waitForActiveTask(activeTask: Promise<void>): Promise<void> {
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        reject(new Error(`OpenCode active task cleanup timed out after ${this.activeTaskTimeoutMs}ms`));
      }, this.activeTaskTimeoutMs);
    });

    try {
      await Promise.race([activeTask, timeout]);
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
    }
  }

  private async closeServerAfterStartFailure(): Promise<unknown | undefined> {
    this.client = undefined;
    const server = this.server;
    if (!server) {
      return undefined;
    }
    try {
      await this.closeServerWithTimeout(server);
      this.server = undefined;
      return undefined;
    } catch (error) {
      return error;
    }
  }

  private async closeServerWithTimeout(server: OpenCodeServerHandle): Promise<void> {
    await closeOpenCodeServerWithTimeout(server, this.serverCloseTimeoutMs);
  }
}

function getStartFailureResources(error: unknown): OpenCodeSdkStartResources | undefined {
  if (!isOpenCodeSdkStartFailure(error)) {
    return undefined;
  }
  return error.resources;
}

function isOpenCodeSdkStartFailure(error: unknown): error is OpenCodeSdkStartFailure {
  return typeof error === 'object' && error !== null && 'resources' in error;
}

function aggregateErrors(message: string, errors: unknown[]): Error {
  return new AggregateError(errors, message);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === 'string') {
    return error;
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function isAbortError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'AbortError') {
    return true;
  }
  const message = errorMessage(error).toLowerCase();
  return (
    message.includes('aborterror') ||
    message.includes('operation was aborted') ||
    message.includes('aborted') ||
    message.includes('cancelled') ||
    message.includes('canceled')
  );
}

function isFreeTierLimitRetry(event: unknown): boolean {
  const properties = asRecord(asRecord(event)?.properties);
  const status = asRecord(properties?.status);
  const action = asRecord(status?.action);
  return [readString(action?.reason), readString(status?.reason)]
    .filter(Boolean)
    .some((reason) => reason?.toLowerCase() === 'free_tier_limit');
}

function providerFailureMessage(event: unknown): string {
  const properties = asRecord(asRecord(event)?.properties);
  const status = asRecord(properties?.status);
  return readString(status?.message)
    ?? readString(asRecord(status?.action)?.message)
    ?? 'OpenCode 子任务因免费额度限制失败，请检查账户额度或订阅状态';
}

function isOpenCodeSteerRejection(error: unknown): boolean {
  const message = String(error).toLowerCase();
  return message.includes('404')
    || message.includes('409')
    || message.includes('not found')
    || message.includes('busy')
    || message.includes('not running');
}

function isChildTerminalEventType(type: string): boolean {
  return type === 'session.idle'
    || type === 'session.execution.succeeded'
    || type === 'session.execution.failed'
    || type === 'session.execution.interrupted'
    || type === 'session.error'
    || type === 'session.interrupted'
    || type === 'session.aborted';
}

function isTerminalEventType(type: string): boolean {
  return isTerminalOpenCodeEvent(type);
}

function readArray(value: unknown): unknown[] | undefined {
  return Array.isArray(value) && value.length > 0 ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
