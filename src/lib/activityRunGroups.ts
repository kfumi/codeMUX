/**
 * 过程组的**行级归拢**：把同一个处理段跨的多条消息行收进一个组容器，
 * 组头移到容器上方（不参与滚动），只有组内的步骤面板设最大高度并内部滚动。
 *
 * 为什么需要归拢：消息转换是「一个事件一行」（`convertAgentEvents.ts`），所以一个
 * 连续过程段往往横跨多行——组头却只画在段首行。若把最大高度加在段首行的步骤容器上，
 * 段内后续行不跟着滚；只有把整段的行收进同一个容器，「组头固定、面板滚动」才成立。
 *
 * 归拢是**纯展示投影**：不改变消息顺序、不改变行身份，只决定渲染时套不套组容器。
 */

import { isAskUserQuestionToolName } from '@/lib/askUserQuestionTools';
import { isSubagentToolName } from '@/lib/subagentTools';

/** 组容器里步骤面板的 id 前缀（组头的 `aria-controls` 指向它）。 */
export const ACTIVITY_RUN_BODY_ID_PREFIX = 'activity-run-body-';

export function activityRunBodyId(runKey: string): string {
  return `${ACTIVITY_RUN_BODY_ID_PREFIX}${runKey}`;
}

/** 整轮「已处理」开关：精简 AI 输出展开后，它随过程组头一起固定在面板上方。 */
export type ActivityRunToggleInfo = {
  turnKey: string;
  durationMs?: number;
  stepCount: number;
  expanded: boolean;
};

export type ActivityRunRowMeta = {
  /** 消息行 id（assistant-ui 的消息身份）。 */
  id: string;
  /** 绝对来源事件下标：用它查处理段归属。 */
  sourceEventIndex?: number;
  /** 这一行只画过程步骤（思考 / 普通工具），不含正文、数据卡、footer 等恒可见内容。 */
  pureSteps: boolean;
  /** 这一行当前被整轮折叠藏起来了（精简 AI 输出收起态）。 */
  hidden: boolean;
  /** 这一行是否承载整轮「已处理」开关。 */
  toggle?: ActivityRunToggleInfo;
};

export type ActivityRunGroupEntry =
  | { kind: 'row'; id: string }
  | {
    kind: 'group';
    runKey: string;
    ids: string[];
    /** 段首行 id：组头由它原来的行内位置移到固定区。 */
    headId: string;
    /** 受控步骤面板的 id。 */
    controlsId: string;
    /** 组的开合状态（与行内同一份语义）。 */
    open: boolean;
    /** 实时组头的未决工具摘要。 */
    activeToolSummary?: string;
    /** 实时组头无活动项时的兜底：段尾步骤单行摘要。 */
    tail: string;
    /** 段是否仍在运行。 */
    live: boolean;
    /** 组头的分类统计文案。 */
    completedText: string;
    /** 段内已提交步骤数（组头再叠加实时思考粗判）。 */
    stepCount: number;
    /** 整轮「已处理」开关（只有段首行承载时才外置）。 */
    toggle?: ActivityRunToggleInfo;
  };

export type ActivityRunRenderPlan = {
  entries: ActivityRunGroupEntry[];
  /** 组头已由组容器渲染、行内必须跳过的消息 id。 */
  externalHeaderIds: ReadonlySet<string>;
  /** 整轮「已处理」开关已由组容器渲染、行内必须跳过的消息 id。 */
  externalToggleIds: ReadonlySet<string>;
};

export const EMPTY_ACTIVITY_RUN_RENDER_PLAN: ActivityRunRenderPlan = {
  entries: [],
  externalHeaderIds: new Set(),
  externalToggleIds: new Set(),
};

export type ActivityRunGroupView = {
  open: boolean;
  activeToolSummary?: string;
  tail: string;
  live: boolean;
  completedText: string;
  stepCount: number;
};

export type PlanActivityRunGroupsInput = {
  /** 按渲染顺序排列的消息行。 */
  rows: readonly ActivityRunRowMeta[];
  /** 事件属于哪个处理段；非过程事件返回 `undefined`。 */
  getRunKey: (sourceEventIndex: number) => string | undefined;
  /** 段是否满足成组门槛（≥2 个可见步骤、非委派）。 */
  isRunGrouped: (runKey: string) => boolean;
  /** 段的展示字段（组头文案 / 实时摘要 / 步骤数）。 */
  getRunView: (runKey: string) => ActivityRunGroupView;
};

/**
 * 把行序列切成「组」与「单行」两类。
 *
 * 一个段只有在**所有**行都是纯步骤行且都可见时才成组：段里若夹着正文 / 数据卡 /
 * footer 行，把它们一起塞进滚动面板会让本来「恒可见」的内容变成要滚动才能看到，
 * 与既有语义冲突。这类段保持平铺，行为与归拢前完全一致。
 *
 * 归拢只要求「成组」，不要求「展开」：收起时面板为空，组头留在固定区；展开后同一个
 * 组头节点继续留在固定区。若只在展开时归拢，点开的那一刻组头会被换成一个新节点，
 * 焦点与滚动锚点都会丢。
 */
export function planActivityRunGroups(
  input: PlanActivityRunGroupsInput,
): ActivityRunRenderPlan {
  const { rows, getRunKey, isRunGrouped, getRunView } = input;

  // 段的整体纯度：任意一行不纯或隐藏，整段都不成组（避免同一个 runKey 被切成两个容器）。
  const purityByRun = new Map<string, boolean>();
  for (const row of rows) {
    if (row.sourceEventIndex === undefined) {
      continue;
    }
    const runKey = getRunKey(row.sourceEventIndex);
    if (runKey === undefined) {
      continue;
    }
    const pure = row.pureSteps && !row.hidden;
    purityByRun.set(runKey, (purityByRun.get(runKey) ?? true) && pure);
  }
  const grouped = (runKey: string) => purityByRun.get(runKey) === true && isRunGrouped(runKey);

  const entries: ActivityRunGroupEntry[] = [];
  const externalHeaderIds = new Set<string>();
  const externalToggleIds = new Set<string>();
  let current: { runKey: string; rows: ActivityRunRowMeta[] } | null = null;

  const flush = () => {
    if (!current) {
      return;
    }
    const headId = current.rows[0]!.id;
    const view = getRunView(current.runKey);
    // 整轮开关只在它就是段首行时才外置：固定区只按段首行取绑定，其他行取不到。
    const headToggle = current.rows[0]!.toggle;
    entries.push({
      kind: 'group',
      runKey: current.runKey,
      ids: current.rows.map((row) => row.id),
      headId,
      controlsId: activityRunBodyId(current.runKey),
      open: view.open,
      ...(view.activeToolSummary !== undefined ? { activeToolSummary: view.activeToolSummary } : {}),
      tail: view.tail,
      live: view.live,
      completedText: view.completedText,
      stepCount: view.stepCount,
      ...(headToggle ? { toggle: headToggle } : {}),
    });
    externalHeaderIds.add(headId);
    if (headToggle) {
      externalToggleIds.add(headId);
    }
    current = null;
  };

  for (const row of rows) {
    const runKey = row.sourceEventIndex === undefined
      ? undefined
      : getRunKey(row.sourceEventIndex);
    if (runKey !== undefined && grouped(runKey)) {
      if (current && current.runKey === runKey) {
        current.rows.push(row);
      } else {
        flush();
        current = { runKey, rows: [row] };
      }
      continue;
    }
    flush();
    entries.push({ kind: 'row', id: row.id });
  }
  flush();

  return { entries, externalHeaderIds, externalToggleIds };
}

type MessagePartLike = {
  type?: string;
  toolName?: string | null;
};

type MessageLike = {
  role?: string;
  content?: readonly MessagePartLike[];
};

/**
 * 这一条消息是否**只画过程步骤**（思考 / 普通工具），且不含任何恒可见内容。
 *
 * 归拢进滚动面板的前提：面板里的东西全部是「组收起时本来就会藏起来」的步骤。
 * 正文、数据卡、问询卡、委派工具都不满足——它们必须留在面板外，否则会变成
 * 「要滚动才能看到」。
 *
 * `hasFooter` 必须传**实际会不会画 footer**（而不是「是不是最终助手消息」）：
 * 段的最后一行经常就是最终助手消息，但只有回合真的收尾了才画 footer；用前者判断
 * 会把绝大多数多行段判成不纯，归拢等于没生效。
 */
export function isPureActivityStepMessage(
  message: MessageLike,
  hasFooter: boolean,
): boolean {
  if (message.role !== 'assistant' || hasFooter) {
    return false;
  }
  const content = message.content;
  if (!Array.isArray(content) || content.length === 0) {
    return false;
  }

  let steps = 0;
  for (const part of content) {
    if (part?.type === 'reasoning') {
      steps += 1;
      continue;
    }
    if (part?.type === 'tool-call') {
      const toolName = typeof part.toolName === 'string' ? part.toolName : '';
      // 问询卡与委派卡有独立的展示与交互，不随过程组收起，也就不能进滚动面板。
      if (isAskUserQuestionToolName(toolName) || isSubagentToolName(toolName)) {
        return false;
      }
      steps += 1;
      continue;
    }
    // 文本、数据卡等一律视为「有恒可见内容」。
    return false;
  }
  return steps > 0;
}

