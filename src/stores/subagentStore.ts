import { create } from 'zustand';

import { isCodeMuxSubagentTimelineEvent, isCodeMuxSubagentUpsertEvent, type SubagentStatus } from '@/lib/codeMuxProtocol';
import { SUBAGENT_LIVE_TAIL_MAX_CHARS } from '@/lib/subagentStreamingTail';
import { useSidePanelStore } from './sidePanelStore';

export type { SubagentStatus };

export interface SubagentDescriptor {
  subagentId: string;
  provider: string;
  title?: string | null;
  description?: string | null;
  status: SubagentStatus;
  toolCallId?: string | null;
  subtitle?: string | null;
  updatedAt: number;
}

export interface SessionSubagentsState {
  /** Insertion order of descriptor arrival. */
  order: string[];
  descriptors: Record<string, SubagentDescriptor>;
  /** Raw inner CodeMUX events keyed by subagent id, in timeline order. */
  events: Record<string, Record<string, unknown>[]>;
  /** event_id dedupe across hydration + live delivery. */
  seenEventIds: Record<string, Set<string>>;
  /**
   * Monotonic revision bumped ONLY on metadata / committed-timeline changes
   * (upserts, hydration, non-streaming timeline events, or the first event of
   * a subagent). Pure streaming deltas after the first event leave this
   * unchanged so main-thread cards and popovers do not re-render per token.
   */
  metaRevision: number;
}

interface SubagentState {
  sessions: Record<string, SessionSubagentsState>;
  /**
   * Monotonic revision bumped ONLY when any subagent descriptor's running
   * status changes (upsert status transition, hydrate, clear). Consumers like
   * `useAgentNotifications` subscribe to this primitive instead of `sessions`.
   */
  runningStatusRevision: number;
  /**
   * True while the async flow is unsettled even though no descriptor is
   * running anymore: the last child just went terminal and the parent is
   * about to be woken for its summary turn. Cleared by the flow's terminal
   * event (real or synthesized) or by a new prompt.
   */
  continuationPending: Record<string, boolean>;
  applyUpsert: (sessionId: string, event: { subagent_id: string; provider?: string; title?: string | null; description?: string | null; status?: SubagentStatus; tool_call_id?: string | null; subtitle?: string | null }) => void;
  markContinuationSettled: (sessionId: string) => void;
  appendEvent: (sessionId: string, subagentId: string, event: Record<string, unknown>, eventId?: string) => void;
  replaceSession: (sessionId: string, payload: { subagents: Array<Record<string, unknown>>; timelines: Record<string, Array<Record<string, unknown>>> }) => void;
  clearSession: (sessionId: string) => void;
  openInSidePanel: (sessionId: string, subagentId: string) => void;
  routeSubagentSidecarEvent: (raw: string | Record<string, unknown>, sessionId: string) => boolean;
}

function emptySessionState(): SessionSubagentsState {
  return { order: [], descriptors: {}, events: {}, seenEventIds: {}, metaRevision: 0 };
}

function sessionState(sessions: Record<string, SessionSubagentsState>, sessionId: string): SessionSubagentsState {
  return sessions[sessionId] ?? emptySessionState();
}

export function subagentTabTitle(descriptor: SubagentDescriptor | undefined): string {
  return descriptor?.description || descriptor?.title || '子智能体';
}

function isTerminalSubagentStatus(status: SubagentStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'canceled';
}

/** 工具帧的 `tool_use_id`（缺失或非字符串记空串）。 */
function toolUseIdOf(event: Record<string, unknown> | undefined): string {
  const value = event?.tool_use_id;
  return typeof value === 'string' && value.length > 0 ? value : '';
}

function isPureStreamingTimelineEvent(event: Record<string, unknown>): boolean {
  const type = event.type;
  return type === 'text_delta'
    || type === 'reasoning_delta'
    || type === 'tool_input_delta'
    || type === 'content_started'
    || type === 'content_finished';
}

function deltaPayloadField(type: unknown): 'text' | 'partial_json' | undefined {
  if (type === 'text_delta' || type === 'reasoning_delta') return 'text';
  if (type === 'tool_input_delta') return 'partial_json';
  return undefined;
}

function canCoalesceDeltaEvents(
  previous: Record<string, unknown> | undefined,
  incoming: Record<string, unknown>,
): 'text' | 'partial_json' | undefined {
  if (!previous) return undefined;
  const field = deltaPayloadField(incoming.type);
  if (!field || previous.type !== incoming.type) return undefined;
  if (previous.index !== incoming.index) return undefined;
  if (typeof previous[field] !== 'string' || typeof incoming[field] !== 'string') return undefined;
  return field;
}

function mergeDeltaEvents(
  previous: Record<string, unknown>,
  incoming: Record<string, unknown>,
  field: 'text' | 'partial_json',
): Record<string, unknown> {
  const combined = (previous[field] as string) + (incoming[field] as string);
  const capped = field === 'text' && combined.length > SUBAGENT_LIVE_TAIL_MAX_CHARS
    ? combined.slice(-SUBAGENT_LIVE_TAIL_MAX_CHARS)
    : combined;
  return {
    ...previous,
    [field]: capped,
  };
}

/**
 * 同一个 `tool_use_id` 的重复工具帧是**输入刷新**，不是新的一步。
 *
 * OpenCode 对同一个 tool part 先发 `input: {}` 的 pending 帧、再发补全 input 的 running 帧
 * （各自新 `event_id`），渲染层据此刷新已有卡片的参数而不是多画一张卡
 * （`convertAgentEvents` 的 `resolveExistingToolCallPart`）。时间线若把两帧都留下，
 * 卡片上的步骤数就会翻倍，所以这里就地刷新、不追加。
 *
 * 只认 `tool_started`：`tool_finished` 一次调用只来一条，重复到达由 `event_id` 去重兜住。
 */
function findToolRefreshIndex(
  timeline: Record<string, unknown>[],
  event: Record<string, unknown>,
): number {
  if (event.type !== 'tool_started') return -1;
  const toolUseId = toolUseIdOf(event);
  if (toolUseId.length === 0) return -1;
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    const entry = timeline[index];
    if (entry?.type === 'tool_started' && toolUseIdOf(entry) === toolUseId) return index;
  }
  return -1;
}

/** 就地刷新：保住原位置与原 `event_id`（一次调用一个身份），工具参数按新帧合并。 */
function mergeToolRefresh(
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  const existingInput = existing.input;
  const incomingInput = incoming.input;
  const isMergeable = (value: unknown): value is Record<string, unknown> => (
    typeof value === 'object' && value !== null && !Array.isArray(value)
  );
  return {
    ...existing,
    ...incoming,
    input: isMergeable(existingInput) && isMergeable(incomingInput)
      ? { ...existingInput, ...incomingInput }
      : incoming.input,
    event_id: existing.event_id ?? incoming.event_id,
  };
}

type QueuedSubagentDelta = {
  sessionId: string;
  subagentId: string;
  event: Record<string, unknown>;
  eventIds: string[];
};

/**
 * Frame-level batcher for live `subagent_timeline` streaming deltas (inspired by
 * PI-Desktop's `createFrameBatcher`): coalesces high-frequency token deltas into
 * at most one Zustand store commit per animation frame while preserving strict
 * ordering by flushing immediately before any semantic event.
 */
const pendingDeltaQueue = new Map<string, QueuedSubagentDelta>();
let pendingFrameHandle: number | null = null;
let pendingUsesRaf = false;

function cancelScheduledDeltaFlush(): void {
  if (pendingFrameHandle === null) return;
  if (pendingUsesRaf && typeof globalThis.cancelAnimationFrame === 'function') {
    globalThis.cancelAnimationFrame(pendingFrameHandle);
  } else {
    globalThis.clearTimeout(pendingFrameHandle);
  }
  pendingFrameHandle = null;
}

function scheduleDeltaFlush(): void {
  if (pendingFrameHandle !== null) return;
  if (typeof globalThis.requestAnimationFrame === 'function') {
    pendingUsesRaf = true;
    pendingFrameHandle = globalThis.requestAnimationFrame(() => {
      pendingFrameHandle = null;
      flushPendingSubagentDeltas();
    });
    return;
  }
  pendingUsesRaf = false;
  pendingFrameHandle = globalThis.setTimeout(() => {
    pendingFrameHandle = null;
    flushPendingSubagentDeltas();
  }, 16) as unknown as number;
}

function applyOneEventToSession(
  current: SessionSubagentsState,
  subagentId: string,
  event: Record<string, unknown>,
  dedupeIds: readonly string[],
): SessionSubagentsState | null {
  let seen = current.seenEventIds[subagentId];
  if (seen && dedupeIds.length > 0 && dedupeIds.every((id) => seen!.has(id))) {
    return null;
  }
  if (!seen) {
    seen = new Set<string>();
  }
  // Mutate the internal dedupe Set in place instead of cloning the whole Set
  // on every delta (O(N^2) allocations). No React selector reads `seenEventIds`.
  for (const id of dedupeIds) {
    seen.add(id);
  }

  const timeline = current.events[subagentId] ?? [];
  const wasEmpty = timeline.length === 0;
  let nextTimeline: Record<string, unknown>[];

  const coalesceField = canCoalesceDeltaEvents(timeline[timeline.length - 1], event);
  if (coalesceField) {
    nextTimeline = timeline.slice();
    nextTimeline[nextTimeline.length - 1] = mergeDeltaEvents(
      timeline[timeline.length - 1]!,
      event,
      coalesceField,
    );
  } else {
    const refreshIndex = findToolRefreshIndex(timeline, event);
    nextTimeline = refreshIndex >= 0
      ? timeline.map((entry, index) => (index === refreshIndex ? mergeToolRefresh(entry, event) : entry))
      : [...timeline, event];
  }

  const hasModelField = typeof event.model === 'string' && event.model.trim().length > 0;
  const bumpMeta = wasEmpty || !isPureStreamingTimelineEvent(event) || hasModelField;

  return {
    ...current,
    events: {
      ...current.events,
      [subagentId]: nextTimeline,
    },
    seenEventIds: current.seenEventIds[subagentId] === seen
      ? current.seenEventIds
      : { ...current.seenEventIds, [subagentId]: seen },
    metaRevision: bumpMeta ? current.metaRevision + 1 : current.metaRevision,
  };
}

/** Flush all frame-batched subagent streaming deltas in a single store commit. */
export function flushPendingSubagentDeltas(): void {
  cancelScheduledDeltaFlush();
  if (pendingDeltaQueue.size === 0) return;
  const items = [...pendingDeltaQueue.values()];
  pendingDeltaQueue.clear();

  useSubagentStore.setState((state) => {
    let nextSessions: Record<string, SessionSubagentsState> | null = null;
    for (const item of items) {
      const sourceSessions = nextSessions ?? state.sessions;
      const current = sessionState(sourceSessions, item.sessionId);
      const updated = applyOneEventToSession(current, item.subagentId, item.event, item.eventIds);
      if (updated) {
        if (!nextSessions) {
          nextSessions = { ...state.sessions };
        }
        nextSessions[item.sessionId] = updated;
      }
    }
    return nextSessions ? { sessions: nextSessions } : state;
  });
}

function enqueueStreamingDelta(
  sessionId: string,
  subagentId: string,
  event: Record<string, unknown>,
  eventId?: string,
): void {
  const dedupeId = typeof eventId === 'string' && eventId.length > 0
    ? eventId
    : typeof (event as { event_id?: unknown }).event_id === 'string'
      ? (event as { event_id: string }).event_id
      : undefined;
  const field = deltaPayloadField(event.type);
  if (!field) {
    flushPendingSubagentDeltas();
    useSubagentStore.getState().appendEvent(sessionId, subagentId, event, eventId);
    return;
  }
  const key = `${sessionId}\0${subagentId}\0${String(event.type)}\0${String(event.index ?? '')}`;
  const existing = pendingDeltaQueue.get(key);
  if (existing && canCoalesceDeltaEvents(existing.event, event)) {
    existing.event = mergeDeltaEvents(existing.event, event, field);
    if (dedupeId) existing.eventIds.push(dedupeId);
  } else {
    pendingDeltaQueue.set(key, {
      sessionId,
      subagentId,
      event,
      eventIds: dedupeId ? [dedupeId] : [],
    });
  }
  scheduleDeltaFlush();
}

export const useSubagentStore = create<SubagentState>((set, get) => ({
  sessions: {},
  runningStatusRevision: 0,
  continuationPending: {},

  markContinuationSettled: (sessionId) => {
    set((state) => state.continuationPending[sessionId]
      ? { continuationPending: { ...state.continuationPending, [sessionId]: false } }
      : state);
  },

  applyUpsert: (sessionId, event) => {
    if (!sessionId || !event.subagent_id) return;
    flushPendingSubagentDeltas();
    set((state) => {
      const current = sessionState(state.sessions, sessionId);
      const existing = current.descriptors[event.subagent_id];
      // Sticky rule: a terminal descriptor never goes back to running
      // (mirrors the Rust upsert semantics).
      const status: SubagentStatus = existing
        && isTerminalSubagentStatus(existing.status)
        && (event.status === 'running' || event.status === undefined)
        ? existing.status
        : event.status ?? existing?.status ?? 'running';
      const descriptor: SubagentDescriptor = {
        subagentId: event.subagent_id,
        provider: existing?.provider ?? event.provider ?? 'claude',
        title: event.title !== undefined ? event.title : existing?.title ?? null,
        description: event.description !== undefined ? event.description : existing?.description ?? null,
        status,
        toolCallId: event.tool_call_id !== undefined ? event.tool_call_id : existing?.toolCallId ?? event.subagent_id,
        subtitle: event.subtitle !== undefined ? event.subtitle : existing?.subtitle ?? null,
        updatedAt: Date.now(),
      };
      const nextDescriptors = { ...current.descriptors, [event.subagent_id]: descriptor };
      // Arm the continuation wait when the last running child goes terminal:
      // the parent is about to be woken for its summary turn. A new (or still
      // running) child disarms it. 只有正常完成才等待汇总——失败/取消(用户
      // 停止、子智能体挂掉)不会触发汇总回合,继续等待只会卡住后续发送。
      const hadRunning = Object.values(current.descriptors).some((entry) => entry?.status === 'running');
      const hasRunning = Object.values(nextDescriptors).some((entry) => entry?.status === 'running');
      const lastChildCompleted = event.status === 'completed';
      const continuationPending = hasRunning
        ? false
        : hadRunning
          ? lastChildCompleted
          : state.continuationPending[sessionId] ?? false;
      const statusChanged = !existing || existing.status !== status;
      return {
        sessions: {
          ...state.sessions,
          [sessionId]: {
            ...current,
            order: existing ? current.order : [...current.order, event.subagent_id],
            descriptors: nextDescriptors,
            events: current.events,
            seenEventIds: current.seenEventIds,
            metaRevision: current.metaRevision + 1,
          },
        },
        runningStatusRevision: statusChanged ? state.runningStatusRevision + 1 : state.runningStatusRevision,
        continuationPending: { ...state.continuationPending, [sessionId]: continuationPending },
      };
    });
  },

  appendEvent: (sessionId, subagentId, event, eventId) => {
    if (!sessionId || !subagentId) return;
    flushPendingSubagentDeltas();
    const dedupeId = typeof eventId === 'string' && eventId.length > 0
      ? eventId
      : typeof (event as { event_id?: unknown }).event_id === 'string'
        ? (event as { event_id: string }).event_id
        : undefined;
    set((state) => {
      const current = sessionState(state.sessions, sessionId);
      const updated = applyOneEventToSession(current, subagentId, event, dedupeId ? [dedupeId] : []);
      if (!updated) return state;
      return {
        sessions: {
          ...state.sessions,
          [sessionId]: updated,
        },
      };
    });
  },

  replaceSession: (sessionId, payload) => {
    flushPendingSubagentDeltas();
    const descriptors: Record<string, SubagentDescriptor> = {};
    const order: string[] = [];
    for (const raw of Array.isArray(payload?.subagents) ? payload.subagents : []) {
      const subagentId = typeof (raw as { subagentId?: unknown }).subagentId === 'string'
        ? (raw as { subagentId: string }).subagentId
        : typeof (raw as { subagent_id?: unknown }).subagent_id === 'string'
          ? (raw as { subagent_id: string }).subagent_id
          : undefined;
      if (!subagentId) continue;
      order.push(subagentId);
      descriptors[subagentId] = {
        subagentId,
        provider: typeof (raw as { provider?: unknown }).provider === 'string' ? (raw as { provider: string }).provider : 'claude',
        title: ((raw as { title?: unknown }).title as string | null | undefined) ?? null,
        description: ((raw as { description?: unknown }).description as string | null | undefined) ?? null,
        status: ((raw as { status?: unknown }).status as SubagentStatus) ?? 'failed',
        toolCallId: ((raw as { toolCallId?: unknown }).toolCallId as string | null | undefined) ?? subagentId,
        subtitle: ((raw as { subtitle?: unknown }).subtitle as string | null | undefined) ?? null,
        updatedAt: Date.now(),
      };
    }
    const events: Record<string, Record<string, unknown>[]> = {};
    const seenEventIds: Record<string, Set<string>> = {};
    for (const [subagentId, list] of Object.entries(payload?.timelines ?? {})) {
      if (!Array.isArray(list)) continue;
      events[subagentId] = list;
      const ids = new Set<string>();
      for (const event of list) {
        const id = (event as { event_id?: unknown }).event_id;
        if (typeof id === 'string') ids.add(id);
      }
      seenEventIds[subagentId] = ids;
    }
    set((state) => ({
      sessions: {
        ...state.sessions,
        [sessionId]: {
          order,
          descriptors: { ...descriptors },
          events,
          seenEventIds,
          metaRevision: (state.sessions[sessionId]?.metaRevision ?? 0) + 1,
        },
      },
      runningStatusRevision: state.runningStatusRevision + 1,
      // Hydrated history is settled by definition — only live upserts may arm
      // the continuation wait.
      continuationPending: { ...state.continuationPending, [sessionId]: false },
    }));
  },

  clearSession: (sessionId) => {
    // Drop any queued deltas belonging to this session before clearing.
    for (const [key, item] of pendingDeltaQueue) {
      if (item.sessionId === sessionId) {
        pendingDeltaQueue.delete(key);
      }
    }
    set((state) => {
      const nextPending = { ...state.continuationPending };
      delete nextPending[sessionId];
      if (!state.sessions[sessionId]) {
        return Object.keys(nextPending).length === Object.keys(state.continuationPending).length
          ? state
          : { continuationPending: nextPending };
      }
      const sessions = { ...state.sessions };
      delete sessions[sessionId];
      return {
        sessions,
        runningStatusRevision: state.runningStatusRevision + 1,
        continuationPending: nextPending,
      };
    });
  },

  openInSidePanel: (sessionId, subagentId) => {
    const descriptor = get().sessions[sessionId]?.descriptors[subagentId];
    useSidePanelStore.getState().openSubagentTab(sessionId, subagentId, subagentTabTitle(descriptor), descriptor?.status);
  },

  /**
   * Route a raw sidecar event string into this store. Returns true when the
   * event was a subagent event (caller must not append it to the parent
   * timeline). Unknown event shapes are ignored.
   */
  routeSubagentSidecarEvent: (raw, sessionId) => {
    // Callers on the WebSocket path already hold the parsed event; only the
    // legacy string producers need a parse here.
    let data: unknown;
    if (typeof raw === 'string') {
      try {
        data = JSON.parse(raw);
      } catch {
        return false;
      }
    } else {
      data = raw;
    }
    if (isCodeMuxSubagentUpsertEvent(data)) {
      get().applyUpsert(sessionId, data);
      return true;
    }
    if (isCodeMuxSubagentTimelineEvent(data)) {
      if (deltaPayloadField(data.event.type)) {
        enqueueStreamingDelta(sessionId, data.subagent_id, data.event, data.event_id);
      } else {
        get().appendEvent(sessionId, data.subagent_id, data.event, data.event_id);
      }
      return true;
    }
    return false;
  },
}));
