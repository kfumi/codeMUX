import { Brain, ChevronRight, Sparkles } from 'lucide-react';
import { createContext, useContext, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Streamdown } from 'streamdown';

import { useAgentStore, type AgentMessage } from '@/stores/agentStore';
import { resolveLiveStreamContent } from '@/components/agent/assistant-ui/liveStreamContent';
import { thinkingTailLine } from '@/lib/activityRuns';
import { CODEMUX_MARKDOWN_STREAMDOWN_PROPS } from '@/components/assistant-ui/markdown-text';
import { useMarkdownLinkEpoch } from '@/components/assistant-ui/markdown-link';
import { useIsNarrowViewport } from '@/hooks/useIsNarrowViewport';
import { cn } from '@/lib/utils';

/**
 * 过程步骤的展示件：思考行压缩成「思考 + 单行摘要」，展开后是这段思考的 Markdown 正文。
 * 过程组（Activity Run）的组头也在本文件：段首一行轻量组头，展开后步骤缩进。
 */

/**
 * 过程组展开后步骤行的缩进：与组头图标左缘对齐的旧节奏（组头自带 5px 内边距 + 15px 图标）。
 * 主线程与子智能体时间线共用同一个值，两边的步骤列才在同一条竖直线上。
 */
export const ACTIVITY_RUN_STEP_INDENT_CLASS = 'ml-[5px] pl-4 space-y-0.5 min-w-0';

/**
 * 过程组展开面板的滚动类：组头在面板**外面**，只有步骤面板设最大高度并内部滚动。
 * 高度取 `max-h-120`（30rem）——比工具卡详情（`max-h-90`）更宽裕，因为一段常含十几步；
 * 内容不足时自然撑开，不出现空滚动条。不设 `overscroll-contain`：滚到端点后继续带动
 * 外层对话滚动，而不是把滚轮困在面板里。
 *
 * 不额外加 `space-y-*`：每条消息行自带行尾间距（`mb-2` 等），再加一层会凭空多出 4px，
 * 与归拢前展开时的行距对不上。
 */
export const ACTIVITY_RUN_GROUP_BODY_CLASS = [
  'min-w-0 max-h-120 overflow-y-auto scrollbar-gutter-stable',
].join(' ');

/**
 * 行内 chrome 外置标记：某个消息行原本要画的「过程组组头 / 整轮已处理开关」已经由
 * 外层组容器接管，这一行必须跳过它们，避免重复。
 *
 * 用 context 而不是逐行传参：组容器包住的是 assistant-ui 的 `MessageById` 子树，
 * 中间隔着运行时自己的 Provider，没法直接给每一行注入 prop。
 */
export type ActivityRunChrome = {
  headerIds: ReadonlySet<string>;
  toggleIds: ReadonlySet<string>;
};

export const ActivityRunChromeContext = createContext<ActivityRunChrome | null>(null);

export type ActivityRunChromeMode = {
  headerExternal: boolean;
  toggleExternal: boolean;
};

export function useActivityRunChrome(messageId: string | undefined): ActivityRunChromeMode {
  const chrome = useContext(ActivityRunChromeContext);
  return {
    headerExternal: messageId != null && chrome?.headerIds.has(messageId) === true,
    toggleExternal: messageId != null && chrome?.toggleIds.has(messageId) === true,
  };
}

/**
 * 一个过程组的外壳：固定的组头 + 可滚动的步骤面板。
 *
 * 为什么需要外壳：一个处理段可以跨多条消息行（每个事件一行），而组头只画在段首行。
 * 若把最大高度加在段首行的步骤容器上，段内后续行不会跟着滚——只有把整段的行收进
 * 同一个面板，折叠组的「组头固定、内容滚动」才成立。
 *
 * 组头放在面板**外面**（而不是面板里加 `position: sticky`）：粘性元素只能在自己
 * 父盒的范围内粘住，而段首行只包住它自己那一步；滚过该行后组头就会跟着走。
 *
 * 间距：组头原来住在消息行里，靠消息行自己的行尾间距与下一步拉开。搬出来后必须由
 * 容器补回同一份节奏，否则组头会贴住上下文（收起时尤其明显——面板为空，组头下方
 * 一点空隙都没有）。固定区内部按 `space-y-1`（4px，与消息行内原有节奏一致）处理
 * 「整轮开关 → 过程组头」这一对；组头与步骤面板之间的距离由调用方的 `bodyClassName` 给。
 */
export function ActivityRunGroupContainer({
  runKey,
  open,
  header,
  controlsId,
  className,
  bodyClassName,
  children,
}: {
  runKey: string;
  /** 展开时才渲染面板：收起态组头下方不该留一层空壳。 */
  open: boolean;
  /** 固定区：过程组组头（＋精简模式下的整轮开关），不参与滚动。 */
  header: ReactNode;
  /** 受控步骤面板的 id（供组头 `aria-controls` 关联）。 */
  controlsId?: string;
  /** 容器自身的外边距（主线程用它接住消息行的行尾间距）。 */
  className?: string;
  /** 面板内部的额外排布（子智能体面板的列表用 `space-y-2`）。 */
  bodyClassName?: string;
  /** 段内各行（仍由调用方按消息行渲染）。 */
  children: ReactNode;
}) {
  return (
    <div
      data-slot="activity-run-group"
      data-run-key={runKey}
      data-open={open ? 'true' : 'false'}
      className={cn('flex min-w-0 flex-col', className)}
    >
      <div
        data-slot="activity-run-group-header"
        className="flex min-w-0 flex-col space-y-1"
      >
        {header}
      </div>
      {open ? (
        <div
          data-slot="activity-run-group-body"
          {...(controlsId ? { id: controlsId } : {})}
          className={cn(ACTIVITY_RUN_GROUP_BODY_CLASS, bodyClassName)}
        >
          {children}
        </div>
      ) : null}
    </div>
  );
}

const EMPTY_EVENTS: AgentMessage[] = [];

/**
 * 思考步骤的单行摘要：取**开头**那一段（对齐参考实现的 ThinkingRow——它把整段思考压成
 * 单行后由 CSS 截断，读者看到的是思考的起点）。
 */
export function thinkingSummaryLine(text: string): string {
  return text
    // 去掉行首的 Markdown 标题标记与强调标记，保留文字本身。
    .replace(/^#+\s*|\*\*/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 流式摘要只需要尾部一小段参与归一化：摘要压成单行，流式时还会横向跟随尾部。
 * 否则实时思考每 50ms 一次 flush，都要对整段积累文本跑两遍全文正则。
 */
const SUMMARY_SOURCE_MAX_CHARS = 2_048;

/**
 * 思考步骤行。行壳与工具行同形（图标 + 动作词 + 摘要 + 箭头），展开后是这段思考的
 * Markdown；`data-slot="reasoning-trigger*"` 与既有断言、既有测试保持同名。
 * 动作词与摘要放在同一个按**基线**对齐的内层（两截字号不同、ascent/descent 比例也不同，
 * 纯几何居中会让摘要偏高约 1px）；行本身仍整体居中，图标与箭头的位置因此不变。
 * 展开后的思考正文按全局 UI 字号渲染（正文跟设置走），只有动作词与单行摘要比正文小一号。
 * 流式期间默认收起，摘要逐字揭示并在超出单行宽度时跟随最新文字；用户展开后摘要隐藏，
 * 正文在面板里继续流式展示。流结束时自动收起，之后用户仍可手动展开查看完整内容。
 */
export function ActivityStepThinking({
  text,
  streaming = false,
  previewText,
  body,
}: {
  text: string;
  streaming?: boolean;
  /** 实时摘要使用与正文一致的逐帧揭示文本。 */
  previewText?: string;
  /** 自定义正文：实时思考用它渲染被节流揭示的纯文本切片，不重新解析 Markdown。 */
  body?: ReactNode;
}) {
  const detailsId = useId();
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const previousStreamingRef = useRef(streaming);
  const summaryViewportRef = useRef<HTMLSpanElement>(null);
  const open = userOpen ?? false;
  const isNarrow = useIsNarrowViewport();
  // 展开正文里的 markdown 链接化依赖文件树 / 注册项目 store；就绪状态翻转时
  // 重挂载正文，让链接化插件按最新 store 重跑。
  const linkEpoch = useMarkdownLinkEpoch();
  // 展开时摘要不渲染，也就不必计算（实时思考现在保留全文，全文正则不再免费）。
  const summarySource = streaming
    ? (previewText ?? text).slice(-SUMMARY_SOURCE_MAX_CHARS)
    : text;
  const summary = open ? '' : thinkingSummaryLine(summarySource);

  // 流开始或结束都重置当前展开选择：新思考默认收起，正在查看的实时思考结束后也收起。
  // useLayoutEffect 在浏览器绘制前同步关闭面板，避免结束瞬间闪出已完成的展开内容。
  useLayoutEffect(() => {
    if (previousStreamingRef.current === streaming) return;
    previousStreamingRef.current = streaming;
    setUserOpen(null);
  }, [streaming]);

  // 实时摘要保持单行；文字超出可视区域时横向跟随尾部，完成后回到摘要开头。
  useLayoutEffect(() => {
    const viewport = summaryViewportRef.current;
    if (!viewport) return;
    viewport.scrollLeft = streaming && !open ? viewport.scrollWidth : 0;
  }, [summary, streaming, open]);

  return (
    <div data-slot="activity-step" data-step-kind="thinking" className="tool-row thinking min-w-0">
      <button
        type="button"
        data-slot="reasoning-trigger"
        aria-expanded={open}
        aria-controls={detailsId}
        aria-label={open ? '收起思考内容' : '展开思考内容'}
        onClick={() => setUserOpen(!open)}
        className={cn(
          'group/trigger -mx-1 inline-flex min-h-6 max-w-full items-center gap-1 rounded-sm px-1',
          'text-start text-ui-compact text-muted-foreground transition-colors',
          'hover:bg-[hsl(var(--surface-2))]/60 hover:text-foreground',
        )}
      >
        <span
          data-slot="reasoning-trigger-icon"
          className="inline-flex size-[1.08em] shrink-0 items-center justify-center text-muted-foreground -translate-y-[0.035em]"
        >
          <Brain aria-hidden className="size-full" />
        </span>
        <span
          data-slot="reasoning-trigger-label"
          className={cn(
            'relative inline-flex min-w-0 items-baseline font-medium',
            streaming && 'text-muted-foreground',
          )}
        >
          {/* 动作词不能被摘要挤到换行：它不参与收缩，长摘要在它右边截断。 */}
          <span className="shrink-0 whitespace-nowrap">思考</span>
          {streaming ? (
            <span
              data-slot="reasoning-trigger-pulse"
              aria-hidden
              className="ml-[6px] inline-block size-1 shrink-0 self-center animate-pulse rounded-full bg-current motion-reduce:animate-none"
            />
          ) : null}
          {summary && !open ? (
            <span
              ref={summaryViewportRef}
              data-slot="reasoning-trigger-summary"
              className="ml-1 min-w-0 max-w-full overflow-hidden whitespace-nowrap text-ui-meta font-normal text-muted-foreground"
            >
              {summary}
            </span>
          ) : null}
        </span>
        <ChevronRight
          data-slot="reasoning-trigger-chevron"
          aria-hidden
          className={cn(
            'size-3.5 shrink-0 self-center',
            'transition-transform duration-normal ease-motion-standard motion-reduce:transition-none',
            isNarrow
              ? 'opacity-100'
              : 'opacity-0 group-hover/trigger:opacity-100 group-focus-visible/trigger:opacity-100',
            open && 'rotate-90 opacity-100',
          )}
        />
      </button>
      {open ? (
        <div
          id={detailsId}
          data-slot="activity-step-body"
          className="mt-0.5 pl-6 text-ui-body leading-relaxed text-muted-foreground"
        >
          {body ?? (
            <Streamdown key={linkEpoch} mode="static" {...CODEMUX_MARKDOWN_STREAMDOWN_PROPS}>
              {text}
            </Streamdown>
          )}
        </div>
      ) : null}
    </div>
  );
}

export type ActivityRunGroupHeadProps = {
  /** 段内已提交的可见步骤数（实时思考的附加步骤由组头自己判定）。 */
  stepCount: number;
  /** 该段是否是运行中的尾段。 */
  live: boolean;
  open: boolean;
  onToggle: () => void;
  /** 汇总统计文案：完成态的段，以及**展开中的实时段**都用它（展开时组内已有实时步骤）。 */
  completedText: string;
  /** 实时态的活动工具摘要（未决调用，投影已按最新参数解析）；无未决调用时为空。 */
  activeToolSummary?: string;
  /** 实时态在无活动项时的兜底：段尾步骤单行摘要。 */
  fallbackTail: string;
  /** 主线程需要读实时缓冲；子智能体时间线自己算好摘要后可直接走完成态分支。 */
  sessionId?: string;
  /** 实时思考摘要的替代来源（子智能体：来自未提交尾部投影，不走 agentStore）。 */
  liveThinkingSummary?: string;
  liveThinkingPresent?: boolean;
  /** 受控步骤区的 id（段首行步骤缩进容器），供 aria-controls 关联。 */
  controlsId?: string;
};

/**
 * 过程组组头：段首承载唯一一行。两个可见步骤起才有组头。
 *
 * 组头文案按「组是否展开」取，与 ZCode 的 `ConsecutiveSummaryGroup` 同口径：
 * - 展开 → 分类统计汇总（`已探索 2 次，已执行 11 命令`）：组内步骤已经实时铺开，
 *   组头再滚一遍「正在读取 xx」既重复又抢注意力；
 * - 收起 → 实时段显示最近活动项摘要（实时思考 → 未决工具 → 段尾步骤兜底），
 *   完成段显示同一份分类统计。
 *
 * 实时态拆成独立子组件：只有运行中的尾段组头会订阅实时缓冲（每条 flush 重渲染的
 * 只有这一个叶子），历史组的组头不吃任何流式订阅。
 */
export function ActivityRunGroupHead(props: ActivityRunGroupHeadProps) {
  if (!props.live) {
    if (props.stepCount < 2) {
      return null;
    }
    return (
      <ActivityRunHeader
        open={props.open}
        onToggle={props.onToggle}
        label={props.completedText}
        live={false}
        controlsId={props.controlsId}
      />
    );
  }
  return <LiveActivityRunGroupHead {...props} />;
}

function LiveActivityRunGroupHead(props: ActivityRunGroupHeadProps) {
  // 子智能体时间线没有 agentStore 实时缓冲：摘要由调用方算好传入。
  const buffered = useLiveStreamThinking(props.sessionId ?? '');
  const thinkingPresent = props.liveThinkingPresent ?? buffered.present;
  const thinkingSummary = props.liveThinkingSummary ?? buffered.summary;
  const effectiveCount = props.stepCount + (thinkingPresent ? 1 : 0);
  if (effectiveCount < 2) {
    // 还不满足成组门槛（比如只有一个已提交步骤、实时思考也还没来）：保持单行现状。
    return null;
  }
  // 展开的组只报汇总：组内正在跑什么，步骤行自己会讲。
  const label = props.open
    ? props.completedText
    : thinkingPresent && thinkingSummary
      ? thinkingSummary
      : props.activeToolSummary || props.fallbackTail;
  return (
    <ActivityRunHeader
      open={props.open}
      onToggle={props.onToggle}
      label={label}
      live
      controlsId={props.controlsId}
    />
  );
}

/**
 * 组头行壳：图标 + 单行文案 + chevron。
 * 完成态传分类统计，实时态传最近活动项摘要，两个可见步骤起才渲染。
 * 运行状态由实时摘要本身与「工作中」状态行表达，这里不画装饰动画
 * （动效公约：连续动画集中豁免，`prefers-reduced-motion` 全局处理）。
 */
export function ActivityRunHeader({
  open,
  onToggle,
  label,
  live,
  controlsId,
}: {
  open: boolean;
  onToggle: () => void;
  /** 单行文案：实时=最近活动项摘要，完成=分类统计。 */
  label: string;
  live: boolean;
  /** 受控步骤区的 id（段首行的步骤缩进容器），供 aria-controls 关联。 */
  controlsId?: string;
}) {
  const isNarrow = useIsNarrowViewport();

  return (
    <div className="w-full min-w-0">
      <button
        type="button"
        data-slot="activity-run-trigger"
        data-live={live ? 'true' : 'false'}
        aria-expanded={open}
        aria-label={label}
        {...(controlsId ? { 'aria-controls': controlsId } : {})}
        onClick={onToggle}
        className={cn(
          'group/trigger -mx-[3px] inline-flex min-h-[26px] max-w-full items-center gap-[5px] rounded-sm px-[5px]',
          'text-start text-ui-body text-muted-foreground transition-colors',
          'hover:bg-[hsl(var(--surface-2))]/60 hover:text-foreground',
        )}
      >
        <span
          data-slot="activity-run-icon"
          className="inline-flex size-[15px] shrink-0 items-center justify-center text-muted-foreground"
        >
          <Sparkles aria-hidden className="size-[15px]" />
        </span>
        {/* 图标居中、文字共基线（与思考步骤行同规则）：两截字号不同时按基线对齐。 */}
        <span
          data-slot="activity-run-text"
          className="inline-flex min-w-0 items-baseline gap-[5px]"
        >
          <span
            data-slot="activity-run-label"
            className="relative inline-flex min-w-0 items-baseline font-medium"
          >
            <span className="min-w-0 max-w-full truncate">{label}</span>
          </span>
        </span>
        <ChevronRight
          data-slot="activity-run-caret"
          aria-hidden
          className={cn(
            'size-3.5 shrink-0 self-center',
            'transition-transform duration-normal ease-motion-standard',
            isNarrow
              ? 'opacity-100'
              : 'opacity-0 group-hover/trigger:opacity-100 group-focus-visible/trigger:opacity-100',
            open && 'rotate-90 opacity-100',
          )}
        />
      </button>
    </div>
  );
}

/** 主线程实时缓冲的窄订阅：只给运行中的尾段组头用（同屏最多一个实例）。 */
function useLiveStreamThinking(sessionId: string): { present: boolean; summary: string } {
  // 子智能体调用方不传 sessionId：不订阅主线程事件流。
  const events = useAgentStore((state) => (sessionId ? state.events[sessionId] ?? EMPTY_EVENTS : EMPTY_EVENTS));
  const thinking = useAgentStore((state) => (sessionId ? state.streamingThinking[sessionId] ?? '' : ''));
  const text = useAgentStore((state) => (sessionId ? state.streamingText[sessionId] ?? '' : ''));
  const thinkingEpoch = useAgentStore((state) => (sessionId ? state.streamingThinkingStartEventCount[sessionId] ?? 0 : 0));
  const stopped = useAgentStore((state) => (sessionId ? state.forceStopped[sessionId] ?? false : false));

  return useMemo(() => {
    if (stopped) {
      return { present: false, summary: '' };
    }
    const { visibleThinking } = resolveLiveStreamContent(events, {
      thinking,
      text,
      thinkingEpoch,
      stopped,
    });
    if (!visibleThinking) {
      return { present: false, summary: '' };
    }
    // 实时摘要取思考的尾部一行：流式时跟随最新文字，语义与思考步骤行的实时预览一致。
    return { present: true, summary: thinkingTailLine(visibleThinking) };
  }, [events, thinking, text, thinkingEpoch, stopped]);
}
