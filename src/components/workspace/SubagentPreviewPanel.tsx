import { ArrowDown, Bot, Loader2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  buildAssistantCollapseInfoMap,
  getCollapseInfoForSourceIndices,
  omitLatestTurnCollapse,
} from '@/components/agent/assistant-ui/assistantCollapse';
import {
  CodeMuxTranscriptMessage,
  shouldShowTranscriptFooter,
} from '@/components/agent/assistant-ui/CodeMuxTranscriptMessage';
import {
  convertAgentEventsToAssistantMessages,
  type CodeMuxAssistantMessage,
} from '@/components/agent/assistant-ui/convertAgentEvents';
import { RunningElapsedTimer, formatElapsed } from '@/components/agent/assistant-ui/RunningElapsed';
import { TooltipHint } from '@/components/ui/tooltip';
import { useTranscriptFollowLatest } from '@/hooks/useTranscriptFollowLatest';
import { parseAgentEvent, useAgentStore, type AgentMessage } from '@/stores/agentStore';
import {
  activityGroupScopeKey,
  deriveActivityRunGroup,
  readActivityGroupDisclosure,
  useActivityGroupStore,
} from '@/stores/activityGroupStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { subagentTabTitle, useSubagentStore } from '@/stores/subagentStore';
import {
  EMPTY_ACTIVITY_RUNS,
  buildActivityRuns,
  thinkingTailLine,
  type ActivityRun,
  type ActivityRunPlacement,
} from '@/lib/activityRuns';
import { buildConversationTurns } from '../../lib/timeline/turns';
import { subagentModelFromEvents, subagentStatusLabel } from '@/lib/subagentActivity';
import { supplementSubagentMessagesWithParentSummary } from '@/lib/subagentParentSummary';
import { subagentLiveTail } from '@/lib/subagentStreamingTail';
import { SUBAGENT_STATUS_TONES } from '@/lib/subagentStatusTone';
import {
  isPureActivityStepMessage,
  planActivityRunGroups,
  type ActivityRunGroupEntry,
  type ActivityRunRowMeta,
} from '@/lib/activityRunGroups';
import {
  ActivityRunChromeContext,
  ActivityRunGroupContainer,
  ActivityRunGroupHead,
  type ActivityRunChrome,
} from '@/components/assistant-ui/activity-run';
import { cn } from '@/lib/utils';
import { SubagentLiveTailView } from './SubagentLiveTail';

interface SubagentPreviewPanelProps {
  sessionId: string;
  subagentId: string;
}

const EMPTY_PARENT_EVENTS: AgentMessage[] = [];

type SubagentMessageRow = {
  message: CodeMuxAssistantMessage;
  collapseInfo: ReturnType<typeof getCollapseInfoForSourceIndices>;
  run: ActivityRun | undefined;
  runPlacement: ActivityRunPlacement | undefined;
  runGroup: ReturnType<typeof deriveActivityRunGroup>;
  liveThinkingAttached: boolean;
};

type SubagentMessagePlan =
  | { kind: 'row'; index: number }
  | {
    kind: 'group';
    runKey: string;
    indices: number[];
    controlsId: string;
    open: boolean;
    live: boolean;
    stepCount: number;
    completedText: string;
    activeToolSummary?: string;
    tail: string;
    /** 未提交实时思考并入运行尾段时的组头摘要（子智能体没有 agentStore 实时缓冲）。 */
    liveThinkingPresent: boolean;
    liveThinkingSummary?: string;
    chrome: ActivityRunChrome;
  };

/**
 * 子智能体时间线的行归拢：与主线程同一套 `planActivityRunGroups`。
 *
 * 与主线程的差别只在「行身份」：这里没有 assistant-ui 的消息 id，用下标即可
 * （渲染循环就是按下标取的），其余门槛、纯度、开合判定完全共用。
 */
function buildSubagentMessagePlan(
  rows: readonly SubagentMessageRow[],
  isRunning: boolean,
  liveThinkingPresent: boolean,
  liveThinkingSummary: string,
): SubagentMessagePlan[] {
  const metas: ActivityRunRowMeta[] = rows.map((row, index) => ({
    id: String(index),
    sourceEventIndex: row.message.metadata.sourceEventIndex,
    pureSteps: isPureActivityStepMessage(
      {
        role: row.message.role,
        content: row.message.content as readonly { type?: string; toolName?: string | null }[],
      },
      // footer 会画出来时这一行有恒可见内容，不能进滚动面板（与面板渲染同一判据）。
      shouldShowTranscriptFooter({
        role: row.message.role,
        isFinalAssistantMessage: row.message.metadata.isFinalAssistantMessage,
        isTimelineRunning: isRunning && index === rows.length - 1,
      }),
    ),
    // 整轮收起时这一行本来就不渲染；把它算作隐藏，整段退回平铺（与主线程同口径）。
    hidden: Boolean(row.collapseInfo && !row.collapseInfo.hideReasoningOnly),
  }));

  const plan = planActivityRunGroups({
    rows: metas,
    getRunKey: (sourceEventIndex) => rows
      .find((row) => row.message.metadata.sourceEventIndex === sourceEventIndex)?.run?.runKey,
    isRunGrouped: (runKey) => rows.some((row) => (
      row.run?.runKey === runKey && row.runGroup.eligible
    )),
    getRunView: (runKey) => {
      const row = rows.find((candidate) => candidate.run?.runKey === runKey);
      return {
        open: row?.runGroup.open ?? false,
        ...(row?.runGroup.activeToolSummary !== undefined
          ? { activeToolSummary: row.runGroup.activeToolSummary }
          : {}),
        tail: row?.run?.tail ?? '',
        live: row?.run?.live === true,
        completedText: row?.runGroup.completedText ?? '',
        stepCount: row?.run?.stepCount ?? 0,
      };
    },
  });

  return plan.entries.map((entry: ActivityRunGroupEntry): SubagentMessagePlan => {
    if (entry.kind === 'row') {
      return { kind: 'row', index: Number(entry.id) };
    }
    return {
      kind: 'group',
      runKey: entry.runKey,
      indices: entry.ids.map(Number),
      controlsId: entry.controlsId,
      open: entry.open,
      live: entry.live,
      stepCount: entry.stepCount,
      completedText: entry.completedText,
      ...(entry.activeToolSummary !== undefined ? { activeToolSummary: entry.activeToolSummary } : {}),
      tail: entry.tail,
      // 只有运行尾段才把未提交思考算进组头（与行内 deriveActivityRunGroup 同口径）。
      liveThinkingPresent: entry.live && liveThinkingPresent,
      ...(entry.live && liveThinkingPresent && liveThinkingSummary
        ? { liveThinkingSummary }
        : {}),
      chrome: { headerIds: new Set([entry.headId]), toggleIds: new Set() },
    };
  });
}

/**
 * Read-only real-time preview of one subagent's timeline. There is no
 * Composer, no queued messages, no Stop button: approvals stay in the parent
 * conversation. Loading / footer / auto-scroll follow the main thread.
 */
const EMPTY_RAW_EVENTS: Record<string, unknown>[] = [];

function isTrailingStreamingRawEvent(event: Record<string, unknown> | undefined): boolean {
  const type = event?.type;
  return type === 'text_delta'
    || type === 'reasoning_delta'
    || type === 'tool_input_delta'
    || type === 'content_started'
    || type === 'content_finished';
}

export function SubagentPreviewPanel({ sessionId, subagentId }: SubagentPreviewPanelProps) {
  const descriptor = useSubagentStore((state) => state.sessions[sessionId]?.descriptors[subagentId]);
  const rawEvents = useSubagentStore((state) => state.sessions[sessionId]?.events[subagentId]);
  const parentEvents = useAgentStore((state) => state.events[sessionId] ?? EMPTY_PARENT_EVENTS);
  const compactAiOutput = useSettingsStore((state) => state.config?.compact_ai_output ?? false);
  const [expandedTurnKeys, setExpandedTurnKeys] = useState<Set<string>>(() => new Set());
  // 过程组的展开状态在应用运行期 store 里：按「会话 + 子智能体」分作用域，
  // 切换子智能体 / 会话 / 精简设置都不清除；未接管的组一律默认折叠。
  const activityGroups = useActivityGroupStore((state) => state.openByKey);
  const setActivityRunOpen = useActivityGroupStore((state) => state.setRunOpen);
  const activityScopeKey = activityGroupScopeKey(sessionId, subagentId);

  const isRunning = descriptor?.status === 'running';
  const eventCount = rawEvents?.length ?? 0;

  // 表头第一行取智能体名（`title`，如 `explore`），退回任务描述：参考实现里第一行是
  // 智能体名、第二行才是模型，任务文本留在正文里，不占表头。
  const headerName = useMemo(
    () => descriptor?.title?.trim() || subagentTabTitle(descriptor),
    [descriptor],
  );
  // 将「已提交前缀」与「尾部流式增量」切分：流式输出每帧只推进尾部增量，
  // 已提交前缀的数组引用保持不变，避免 60fps 全量重跑 parseAgentEvent /
  // convertAgentEventsToAssistantMessages / buildActivityRuns 以及历史行重渲。
  const committedRawCacheRef = useRef<Record<string, unknown>[]>(EMPTY_RAW_EVENTS);
  const { committedRawEvents, trailingRawEvents } = useMemo(() => {
    const list = rawEvents ?? EMPTY_RAW_EVENTS;
    let split = list.length;
    while (split > 0 && isTrailingStreamingRawEvent(list[split - 1])) {
      split -= 1;
    }
    const prev = committedRawCacheRef.current;
    let committed: Record<string, unknown>[];
    if (
      prev.length === split
      && (split === 0 || (prev[0] === list[0] && prev[split - 1] === list[split - 1]))
    ) {
      let same = true;
      for (let i = 1; i < split - 1; i += 1) {
        if (prev[i] !== list[i]) {
          same = false;
          break;
        }
      }
      committed = same ? prev : list.slice(0, split);
    } else {
      committed = split === 0 ? EMPTY_RAW_EVENTS : list.slice(0, split);
    }
    committedRawCacheRef.current = committed;
    const trailing = split < list.length ? list.slice(split) : EMPTY_RAW_EVENTS;
    return { committedRawEvents: committed, trailingRawEvents: trailing };
  }, [rawEvents]);

  // 模型名来自时间线事件（sidecar 在 `assistant_message` 上补的 `modelID`）；拿不到就
  // 退回 provider（`opencode` / `claude`），与节点卡同一个兜底规则。
  const headerModel = useMemo(() => {
    const fromEvents = subagentModelFromEvents(committedRawEvents);
    return fromEvents
      ? { value: fromEvents, source: 'event' as const }
      : { value: descriptor?.provider ?? '', source: 'provider' as const };
  }, [committedRawEvents, descriptor?.provider]);
  const statusLabel = subagentStatusLabel(descriptor?.status ?? 'running');

  useEffect(() => {
    setExpandedTurnKeys(new Set());
    // 过程组的手动状态不随设置/切换重置（工单 06：切换「精简 AI 输出」只改外层显隐）。
  }, [sessionId, subagentId, compactAiOutput]);

  const toggleExpandedTurn = useCallback((turnKey: string) => {
    setExpandedTurnKeys((current) => {
      const next = new Set(current);
      if (next.has(turnKey)) {
        next.delete(turnKey);
      } else {
        next.add(turnKey);
      }
      return next;
    });
  }, []);

  /** `currentlyOpen` 是这一行当前生效的开合状态：写入即接管（store 的语义）。 */
  const toggleRun = useCallback((runKey: string, currentlyOpen: boolean) => {
    setActivityRunOpen(activityScopeKey, runKey, !currentlyOpen);
  }, [activityScopeKey, setActivityRunOpen]);

  const { messages, timestampsByMessage, parsedEvents, timestamps } = useMemo(() => {
    // parseAgentEvent accepts the raw object directly; the old
    // JSON.stringify round-trip re-serialized every subagent event only for the
    // parser to deserialize it again.
    const parsed = committedRawEvents.map((event) => parseAgentEvent(event));
    const parsedTimestamps = parsed.map((_message, index) => {
      const raw = committedRawEvents[index] as { timestamp?: unknown } | undefined;
      const ts = typeof raw?.timestamp === 'string' ? Date.parse(raw.timestamp) : NaN;
      return Number.isFinite(ts) ? ts : 0;
    });
    const byMessage = new Map<CodeMuxAssistantMessage, number | undefined>();
    const converted = convertAgentEventsToAssistantMessages(parsed);
    for (const message of converted) {
      const ts = parsedTimestamps[message.metadata.sourceEventIndex];
      byMessage.set(message, ts > 0 ? ts : undefined);
    }
    return {
      messages: converted,
      timestampsByMessage: byMessage,
      parsedEvents: parsed,
      timestamps: parsedTimestamps,
    };
  }, [committedRawEvents]);

  // 子智能体的处理段（连续思考 + 工具）——与主线程同一套投影。
  const activityRuns = useMemo(() => {
    if (parsedEvents.length === 0) {
      return EMPTY_ACTIVITY_RUNS;
    }
    return buildActivityRuns(
      parsedEvents,
      buildConversationTurns(parsedEvents, { isRunning }),
      timestamps,
      { isRunning },
    );
  }, [parsedEvents, timestamps, isRunning]);

  const displayMessages = useMemo(
    () => supplementSubagentMessagesWithParentSummary(
      messages,
      parentEvents,
      descriptor?.toolCallId ?? subagentId,
      { isRunning },
    ),
    [messages, parentEvents, descriptor?.toolCallId, subagentId, isRunning],
  );

  const collapseInfoByEventIndex = useMemo(() => {
    if (!compactAiOutput) {
      return new Map();
    }
    const map = buildAssistantCollapseInfoMap(parsedEvents, timestamps, {
      allowImplicitResult: !isRunning,
    });
    // The live turn must keep looking alive — collapsing it into "已处理"
    // reads as finished even though this subagent is still running.
    return isRunning ? omitLatestTurnCollapse(map, parsedEvents) : map;
  }, [compactAiOutput, parsedEvents, timestamps, isRunning]);

  /**
   * 未提交的正文尾部。
   *
   * 时间线里同时存着「已提交正文」和「还在流式到达的增量」（daemon 为了历史可回放把
   * 每条 delta 都落了库），而 `convertAgentEventsToAssistantMessages` 只投影已提交的那
   * 一半。没有这一段时，子智能体正文要等 provider 的 `assistant_message` 信封到达才整段
   * 出现 —— 也就是这条消息结束的那一刻。信封一到，尾部清空、文字挪进已提交消息。
   */
  const liveTail = useMemo(() => {
    if (trailingRawEvents.length === 0) return subagentLiveTail([]);
    return subagentLiveTail(trailingRawEvents.map((event) => parseAgentEvent(event)));
  }, [trailingRawEvents]);

  // 运行尾段：未提交实时思考作为它的附加可见步骤参与成组与开合（与主线程同款）。
  const tailRun = useMemo(() => {
    for (let index = activityRuns.runs.length - 1; index >= 0; index -= 1) {
      const run = activityRuns.runs[index]!;
      if (run.live) {
        return run;
      }
    }
    return undefined;
  }, [activityRuns]);
  const liveThinkingPresent = Boolean(liveTail.thinking);
  const liveThinkingSummary = liveThinkingPresent ? thinkingTailLine(liveTail.thinking) : '';
  const tailGroup = useMemo(() => {
    if (!tailRun || tailRun.delegation) {
      return undefined;
    }
    const group = deriveActivityRunGroup({
      run: tailRun,
      disclosure: readActivityGroupDisclosure(activityGroups, activityScopeKey, tailRun.runKey),
      // 实时思考并入运行尾段（tailRun.live 恒真）。
      liveThinkingAttached: liveThinkingPresent,
    });
    return { eligible: group.eligible, open: group.open };
  }, [tailRun, activityGroups, activityScopeKey, liveThinkingPresent]);

  const viewportRef = useRef<HTMLDivElement>(null);
  const { isAtBottom, scrollToBottom } = useTranscriptFollowLatest({
    viewportRef,
    followKey: `${eventCount}:${isRunning ? 'running' : 'idle'}`,
  });

  // 计时与主线程对齐：从首条事件起算（重开标签页不清零）。运行中的时长由表头计时器
  // 每秒推进；已结束的直接取首末事件之差，不挂计时器（终态不会再变）。
  const timelineBounds = useMemo(() => {
    let first: number | undefined;
    let last: number | undefined;
    for (const ts of timestamps) {
      if (ts <= 0) continue;
      if (first === undefined) first = ts;
      last = ts;
    }
    return { first, last };
  }, [timestamps]);
  const finishedDuration = timelineBounds.first !== undefined && timelineBounds.last !== undefined
    ? formatElapsed(Math.max(0, timelineBounds.last - timelineBounds.first))
    : '';

  const isEmpty = displayMessages.length === 0;

  // 每一条展示消息的行级派生（开合 / 折叠 / 是否纯步骤），渲染循环与归拢计划共用。
  const messageRows = useMemo(
    () => displayMessages.map((message) => {
      const collapseInfo = compactAiOutput
        ? getCollapseInfoForSourceIndices(
          message.metadata.sourceEventIndices,
          collapseInfoByEventIndex,
          {
            hasReasoning: message.content.some((part) => part.type === 'reasoning'),
            isSplitHead: message.metadata.isSplitHead,
          },
        )
        : undefined;
      const runPlacement = activityRuns.placementByEventIndex.get(message.metadata.sourceEventIndex);
      const run: ActivityRun | undefined = runPlacement
        ? activityRuns.runByKey.get(runPlacement.runKey)
        : undefined;
      const liveThinkingAttached = run != null
        && run.live
        && run === tailRun
        && liveThinkingPresent;
      const runGroup = deriveActivityRunGroup({
        run,
        disclosure: readActivityGroupDisclosure(activityGroups, activityScopeKey, run?.runKey ?? ''),
        hasDelegationCard: true,
        liveThinkingAttached,
      });
      return { message, collapseInfo, run, runPlacement, runGroup, liveThinkingAttached };
    }),
    [
      displayMessages,
      compactAiOutput,
      collapseInfoByEventIndex,
      activityRuns,
      tailRun,
      liveThinkingPresent,
      activityGroups,
      activityScopeKey,
    ],
  );

  const messagePlans = useMemo(
    () => buildSubagentMessagePlan(messageRows, isRunning, liveThinkingPresent, liveThinkingSummary),
    [messageRows, isRunning, liveThinkingPresent, liveThinkingSummary],
  );
  const externalHeaderIds = useMemo(
    () => new Set(
      messagePlans.flatMap((plan) => (plan.kind === 'group' ? [messageRows[plan.indices[0]!]!.message.id] : [])),
    ),
    [messagePlans, messageRows],
  );

  const renderTranscriptMessage = (index: number) => {
    const row = messageRows[index]!;
    const { message, collapseInfo, run, runPlacement, runGroup, liveThinkingAttached } = row;
    return (
      <CodeMuxTranscriptMessage
        key={message.id}
        message={message}
        sessionId={sessionId}
        timestamp={timestampsByMessage.get(message)}
        showFooter={shouldShowTranscriptFooter({
          role: message.role,
          isFinalAssistantMessage: message.metadata.isFinalAssistantMessage,
          isTimelineRunning: isRunning && index === displayMessages.length - 1,
        })}
        footerVariant="minimal"
        userMode="prompt"
        run={run}
        runPlacement={runPlacement}
        runOpen={runGroup.open}
        onToggleRun={run ? () => toggleRun(run.runKey, runGroup.open) : undefined}
        runGroupEligible={runGroup.eligible}
        runPartsVisible={runGroup.partsVisible}
        runCompletedText={runGroup.completedText}
        runActiveToolSummary={runGroup.activeToolSummary}
        runTail={run?.tail}
        liveThinkingPresent={liveThinkingAttached}
        liveThinkingSummary={liveThinkingAttached ? liveThinkingSummary : undefined}
        collapseInfo={collapseInfo}
        collapseExpanded={collapseInfo ? expandedTurnKeys.has(collapseInfo.turnKey) : false}
        onToggleCollapse={collapseInfo
          ? () => toggleExpandedTurn(collapseInfo.turnKey)
          : undefined}
        runHeaderExternal={externalHeaderIds.has(message.id)}
      />
    );
  };

  return (
    <div className="relative flex h-full min-h-0 flex-col text-ui-body">
      {/* 表头对齐参考实现：第一行智能体名、第二行模型，右侧状态胶囊 + 时长。时长原先
          另画在时间线底部，与这里的胶囊重复，已合并到表头这一处。 */}
      <div className="flex shrink-0 items-center gap-2 border-b border-border/25 px-4 py-2.5">
        <Bot className="h-3.5 w-3.5 shrink-0 text-muted-foreground/70" />
        <div className="min-w-0 flex-1">
          <div
            data-slot="subagent-panel-title"
            className="truncate text-ui-compact font-semibold text-foreground"
          >
            {headerName}
          </div>
          {headerModel.value ? (
            <div
              data-slot="subagent-panel-model"
              data-model-source={headerModel.source}
              className="truncate text-ui-micro text-muted-foreground"
              title={headerModel.value}
            >
              {headerModel.value}
            </div>
          ) : null}
        </div>
        <span
          data-slot="subagent-panel-status"
          className={cn(
            'shrink-0 rounded-sm px-1.5 py-0.5 text-ui-micro font-medium',
            SUBAGENT_STATUS_TONES[descriptor?.status ?? 'running'].pill,
          )}
        >
          {statusLabel}
        </span>
        <span
          data-slot="subagent-panel-duration"
          className="shrink-0 text-ui-micro text-muted-foreground tabular-nums"
        >
          {isRunning && timelineBounds.first !== undefined ? (
            <RunningElapsedTimer label="" startTime={timelineBounds.first} />
          ) : (
            finishedDuration
          )}
        </span>
      </div>

      <div
        ref={viewportRef}
        data-testid="subagent-viewport"
        className="min-h-0 flex-1 overflow-y-auto px-4 pt-3"
      >
        {isEmpty ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
            {isRunning ? (
              <>
                <Loader2 className="h-5 w-5 animate-spin text-muted-foreground/60" />
                <p className="text-ui-meta text-muted-foreground">子智能体启动中…</p>
              </>
            ) : (
              <>
                <Bot className="h-6 w-6 text-muted-foreground/40" />
                <p className="text-ui-meta text-muted-foreground">没有可显示的子智能体记录</p>
              </>
            )}
          </div>
        ) : (
          /* 底部留白放在内容列表上（而不是滚动容器上）：空状态是 `h-full` 居中的，
             滚动容器带不对称内边距会把它顶偏。留白取 56px（pb-14）是为了让开浮起的
             「回到底部」按钮：它 `bottom-4` + `h-8`，占住离底 16–48px 那条带，
             留白比它小时最后一行会被按钮压住。 */
          <div className="space-y-2 pb-14">
            {messagePlans.map((plan) => {
              if (plan.kind === 'row') {
                return renderTranscriptMessage(plan.index);
              }
              return (
                <ActivityRunGroupContainer
                  key={`run-${plan.runKey}`}
                  runKey={plan.runKey}
                  open={plan.open}
                  controlsId={plan.controlsId}
                  bodyClassName="mt-2 space-y-2"
                  header={(
                    <ActivityRunGroupHead
                      stepCount={plan.stepCount}
                      live={plan.live}
                      open={plan.open}
                      onToggle={() => toggleRun(plan.runKey, plan.open)}
                      completedText={plan.completedText}
                      activeToolSummary={plan.activeToolSummary}
                      fallbackTail={plan.tail}
                      liveThinkingPresent={plan.liveThinkingPresent}
                      liveThinkingSummary={plan.liveThinkingSummary}
                      controlsId={plan.controlsId}
                    />
                  )}
                >
                  <ActivityRunChromeContext.Provider value={plan.chrome}>
                    {plan.indices.map(renderTranscriptMessage)}
                  </ActivityRunChromeContext.Provider>
                </ActivityRunGroupContainer>
              );
            })}
            {/* 未提交正文尾部：已到达、但信封还没来的那段。门槛只看「尾部非空」而
                不看 `isRunning`：终态却仍带着未提交 delta 是可能的（信封与终态之间
                有竞态），此时正文只存在于 delta 里，按运行态过滤会把这段直接弄丢。
                `streaming` 只影响光标与分帧绘制，不影响内容。 */}
            {liveTail.streaming ? (
              <SubagentLiveTailView
                tail={liveTail}
                streaming={isRunning}
                thinkingInGroup={tailGroup}
              />
            ) : null}
          </div>
        )}
      </div>

      {!isAtBottom && !isEmpty ? (
        <TooltipHint content="回到底部">
          <button
            type="button"
            aria-label="滚动到底部"
            onClick={scrollToBottom}
            className="absolute bottom-4 left-1/2 z-10 flex h-8 w-8 -translate-x-1/2 items-center justify-center rounded-full border border-border/50 bg-background/95 text-muted-foreground shadow-md transition-colors hover:text-foreground"
          >
            <ArrowDown className="h-4 w-4" />
          </button>
        </TooltipHint>
      ) : null}
    </div>
  );
}
