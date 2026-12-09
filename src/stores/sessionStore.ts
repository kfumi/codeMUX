import { create } from 'zustand';
import type { AgentKind, Session, SessionMode } from '../types/session';
import type { AgentPermissionConfig, AgentPlanMode } from '../lib/agentKind';
import { isAppFocused } from '../lib/appActivity';
import { isValidWorkingPath } from '../lib/sessionCwd';
import { daemonFacade } from '../lib/facades/daemon-facade';
import { useAgentStore } from './agentStore';
import { useSettingsStore } from './settingsStore';
import { getDefaultAgentKind, supports } from '../lib/agentKind';

interface SessionState {
  sessions: Session[];
  archivedSessions: Session[];
  activeSessionId: string | null;
  isLoading: boolean;
  isArchivedLoading: boolean;
  /**
   * 首屏列表加载是否已结束(成功或失败都算)。
   * 用来区分「还没拉到数据」与「确实一条会话都没有」:侧边栏在两者之间切
   * 换时会把空态(暂无对话)闪一下再换成真实列表。首屏改为渲染骨架行。
   */
  hasLoadedOnce: boolean;
  error: string | null;
  /** Session IDs that have unread status (completed or errored since last viewed) */
  unreadSessions: Set<string>;
  /**
   * 「活跃但应用在后台」时被自动标上的未读(工单 04)。它不是第二个未读真值,
   * 只是标记来源的元数据:窗口重新聚焦且仍停在该 Session 上时自动清除这些,
   * 手动标记的未读不在其中,因此不会被回焦误清。
   */
  autoMarkedUnreadSessions: Set<string>;
  fetchSessions: () => Promise<void>;
  fetchArchivedSessions: () => Promise<void>;
  createSession: CreateSessionAction;
  forkSession: (
    sessionId: string,
    forkEventId: string,
    forkProviderMessageId?: string,
    forkProviderTurnId?: string,
    forkProviderTurnOrdinal?: number,
  ) => Promise<Session>;
  deleteSession: (sessionId: string, options?: DeleteSessionOptions) => Promise<boolean>;
  removeDeletedSessions: (sessionIds: string[]) => void;
  archiveSession: (sessionId: string) => Promise<void>;
  unarchiveSession: (sessionId: string) => Promise<void>;
  setSessionPinned: (sessionId: string, pinned: boolean) => Promise<void>;
  setSessionReadOnly: (sessionId: string, readOnly: boolean) => Promise<void>;
  setActiveSession: (sessionId: string | null) => void;
  updateSessionTitle: (sessionId: string, title: string, options?: { titleLocked?: boolean }) => Promise<void>;
  applySessionTitle: (sessionId: string, title: string) => void;
  updateSessionModel: (sessionId: string, model: string) => void;
  updateSessionPermissions: (sessionId: string, permissionConfig?: AgentPermissionConfig, planMode?: AgentPlanMode) => Promise<void>;
  touchSession: (sessionId: string) => void;
  markSessionRead: (sessionId: string) => void;
  /**
   * 标记未读。`source` 区分来源(默认 `auto`):
   * - `auto`:Turn 完成 / 会话变更后的自动标记。应用在前台且正看着该会话时跳过
   *   (工单 04),其余情况记入后台补记集合,回焦时自动清除。
   * - `manual`:用户从菜单显式标记。任何情况下都生效,且不进后台补记集合,
   *   回焦不会误清 —— 工单 01 的手工验收入口就靠它。
   */
  markSessionUnread: (sessionId: string, source?: UnreadSource) => void;
  /**
   * 回焦自动清除(工单 04):只清「自动标记」的未读。用户离开期间切去看过
   * 别的 Session 时调用方不调它,未读因此保留作为回来处理的提醒。
   */
  clearAutoMarkedUnread: (sessionId: string) => void;
}

type CreateSessionAction = {
  (
    title: string,
    agentKindOrMode?: AgentKind | SessionMode,
    modeOrProjectId?: SessionMode | string,
    projectIdOrPermissionConfig?: string | AgentPermissionConfig,
  permissionConfigOrPlanMode?: AgentPermissionConfig | AgentPlanMode,
  planMode?: AgentPlanMode,
  model?: string,
): Promise<Session>;
};

type DeleteSessionOptions = {
  deferLocalUpdate?: boolean;
  /**
   * 同时删除底层智能体的原生会话记录（Claude JSONL / Codex sessions / OpenCode 官方删除）。
   * 原生删除失败时**中止整条链路**并保留本地会话——原生文件还在而本地记录没了，
   * 会让 CLI 侧残留孤儿会话且无法再从 CodeMUX 定位清理。
   */
  deleteNative?: boolean;
};
let sessionsRequestGeneration = 0;
let archivedSessionsRequestGeneration = 0;

function resolveDefaultAgentKind(): AgentKind {
  return useSettingsStore.getState().config?.agent_defaults.default_agent_kind ?? getDefaultAgentKind();
}

function normalizeCreateSessionArgs(
  title: string,
  agentKindOrMode?: AgentKind | SessionMode,
  modeOrProjectId?: SessionMode | string,
  projectId?: string,
  permissionConfig?: AgentPermissionConfig,
  planMode?: AgentPlanMode,
): [string, AgentKind, SessionMode | undefined, string | undefined, AgentPermissionConfig | undefined, AgentPlanMode | undefined] {
  if (
    agentKindOrMode === 'claude_code' ||
    agentKindOrMode === 'codex' ||
    agentKindOrMode === 'gemini_cli' ||
    agentKindOrMode === 'opencode' ||
    agentKindOrMode === 'pi'
  ) {
    return [title, agentKindOrMode, modeOrProjectId as SessionMode | undefined, projectId, permissionConfig, planMode];
  }

  const legacyMode = agentKindOrMode;
  return [title, resolveDefaultAgentKind(), legacyMode, modeOrProjectId as string | undefined, permissionConfig, planMode];
}

function createSessionAction(
  set: (partial: Partial<SessionState> | ((state: SessionState) => Partial<SessionState>)) => void,
): CreateSessionAction {
  async function createSession(
    title: string,
    agentKindOrMode?: AgentKind | SessionMode,
    modeOrProjectId?: SessionMode | string,
    projectIdOrPermissionConfig?: string | AgentPermissionConfig,
    permissionConfigOrPlanMode?: AgentPermissionConfig | AgentPlanMode,
    planMode?: AgentPlanMode,
    model?: string,
  ): Promise<Session> {
    set({ isLoading: true, error: null });
    try {
      const projectId = typeof projectIdOrPermissionConfig === 'string' ? projectIdOrPermissionConfig : undefined;
      const permissionConfig = typeof projectIdOrPermissionConfig === 'object'
        ? projectIdOrPermissionConfig
        : typeof permissionConfigOrPlanMode === 'object'
          ? permissionConfigOrPlanMode
          : undefined;
      const resolvedInputPlanMode = typeof permissionConfigOrPlanMode === 'string'
        ? permissionConfigOrPlanMode
        : planMode;
      const [, agentKind, mode, resolvedProjectId, resolvedPermissionConfig, resolvedPlanMode] = normalizeCreateSessionArgs(
        title,
        agentKindOrMode,
        modeOrProjectId,
        projectId,
        permissionConfig,
        resolvedInputPlanMode,
      );
      const session = await daemonFacade.session.create({
        title,
        agentKind,
        mode: mode ?? 'chat',
        projectId: resolvedProjectId ?? null,
        permissionConfig: resolvedPermissionConfig ? JSON.stringify(resolvedPermissionConfig) : null,
        planMode: resolvedPlanMode ?? null,
        model: model ?? null,
      }) as Session;
      set((state) => ({
        sessions: [session, ...state.sessions],
        activeSessionId: session.id,
        isLoading: false,
      }));
      return session;
    } catch (error) {
      set({ error: String(error), isLoading: false });
      throw error;
    }
  }

  return createSession;
}

/** 未读标记的来源:自动(Turn 完成 / 会话变更)或用户从菜单显式标记。 */
type UnreadSource = 'auto' | 'manual';

type UnreadPatch = Pick<SessionState, 'unreadSessions' | 'autoMarkedUnreadSessions'>;

/**
 * 未读集合的单一写入口:从两份集合里同时剔除若干 Session。
 * 无变化时返回 null —— 调用方原样返回 `state`,zustand 靠 `Object.is` 跳过通知;
 * 返回一个新建的空对象会白推一次通知。
 */
function withoutUnread(state: SessionState, sessionIds: string[]): UnreadPatch | null {
  const removed = sessionIds.filter(
    (sessionId) => state.unreadSessions.has(sessionId) || state.autoMarkedUnreadSessions.has(sessionId),
  );
  if (removed.length === 0) return null;

  const unreadSessions = new Set(state.unreadSessions);
  const autoMarkedUnreadSessions = new Set(state.autoMarkedUnreadSessions);
  for (const sessionId of removed) {
    unreadSessions.delete(sessionId);
    autoMarkedUnreadSessions.delete(sessionId);
  }
  return { unreadSessions, autoMarkedUnreadSessions };
}

/**
 * 新增一条未读。只有 `auto` 来源、且该 Session 正是活跃 Session 时才记入后台补记
 * 集合 —— 「活跃但应用在后台」标上的未读才该被回焦自动清除,手动标记的不算。
 * 无变化时返回 null(见 `withoutUnread`)。
 */
function withUnread(state: SessionState, sessionId: string, source: UnreadSource): UnreadPatch | null {
  const alreadyUnread = state.unreadSessions.has(sessionId);
  const shouldAutoMark = source === 'auto' && state.activeSessionId === sessionId;
  const autoMarked = state.autoMarkedUnreadSessions.has(sessionId);
  if (alreadyUnread && shouldAutoMark === autoMarked) return null;

  const unreadSessions = alreadyUnread
    ? state.unreadSessions
    : new Set(state.unreadSessions).add(sessionId);

  let autoMarkedUnreadSessions = state.autoMarkedUnreadSessions;
  if (shouldAutoMark !== autoMarked) {
    autoMarkedUnreadSessions = new Set(autoMarkedUnreadSessions);
    if (shouldAutoMark) {
      autoMarkedUnreadSessions.add(sessionId);
    } else {
      autoMarkedUnreadSessions.delete(sessionId);
    }
  }
  return { unreadSessions, autoMarkedUnreadSessions };
}

export const useSessionStore = create<SessionState>((set, get) => ({
  sessions: [],
  archivedSessions: [],
  activeSessionId: null,
  isLoading: false,
  isArchivedLoading: false,
  hasLoadedOnce: false,
  error: null,
  unreadSessions: new Set<string>(),
  autoMarkedUnreadSessions: new Set<string>(),
  fetchSessions: async () => {
    const requestGeneration = ++sessionsRequestGeneration;
    set({ isLoading: true, error: null });
    try {
      const rememberedPaths = useAgentStore.getState().sessionWorkingPaths;
      const fetched = await daemonFacade.session.list();
      const sessions = fetched.map((session) => {
        const remembered = rememberedPaths[session.id]?.trim();
        if (isValidWorkingPath(remembered) && remembered !== session.working_path) {
          return { ...session, working_path: remembered };
        }
        return session;
      });
      if (requestGeneration !== sessionsRequestGeneration) return;
      set({ sessions, isLoading: false, hasLoadedOnce: true });
      for (const session of sessions) {
        const remembered = rememberedPaths[session.id]?.trim();
        if (isValidWorkingPath(remembered) && remembered !== session.working_path) {
          useAgentStore.getState().setSessionWorkingPath(session.id, remembered);
        }
      }
    } catch (error) {
      if (requestGeneration !== sessionsRequestGeneration) return;
      // 失败同样算「加载结束」:否则请求失败/挂住时侧边栏会永远停在骨架屏。
      set({ error: String(error), isLoading: false, hasLoadedOnce: true });
    }
  },
  fetchArchivedSessions: async () => {
    const requestGeneration = ++archivedSessionsRequestGeneration;
    set({ isArchivedLoading: true, error: null });
    try {
      const archivedSessions = await daemonFacade.session.listArchived();
      if (requestGeneration !== archivedSessionsRequestGeneration) return;
      set({ archivedSessions, isArchivedLoading: false });
    } catch (error) {
      if (requestGeneration !== archivedSessionsRequestGeneration) return;
      set({ error: String(error), isArchivedLoading: false });
    }
  },
  createSession: createSessionAction(set),
  forkSession: async (
    sessionId,
    forkEventId,
    forkProviderMessageId,
    forkProviderTurnId,
    forkProviderTurnOrdinal,
  ) => {
    set({ isLoading: true, error: null });
    try {
      const sourceSession = get().sessions.find((entry) => entry.id === sessionId)
        ?? get().archivedSessions.find((entry) => entry.id === sessionId);
      const session = await daemonFacade.session.fork(
        sessionId,
        sourceSession?.agent_kind ?? 'claude_code',
        forkEventId,
        forkProviderMessageId,
        forkProviderTurnId,
        forkProviderTurnOrdinal,
      );
      useAgentStore.getState().clearEvents(session.id);
      set((state) => ({
        sessions: [session, ...state.sessions.filter((entry) => entry.id !== session.id)],
        activeSessionId: session.id,
        isLoading: false,
      }));
      return session;
    } catch (error) {
      set({ error: String(error), isLoading: false });
      throw error;
    }
  },
  deleteSession: async (sessionId: string, options?: DeleteSessionOptions) => {
    const deferLocalUpdate = options?.deferLocalUpdate ?? false;
    const deleteNative = options?.deleteNative ?? false;
    if (!deferLocalUpdate) {
      set({ isLoading: true, error: null });
    }
    try {
      if (deleteNative) {
        // 先删原生、成功后才删本地：失败即中止，保留本地会话以便重试或手动清理。
        const session = get().sessions.find((entry) => entry.id === sessionId)
          ?? get().archivedSessions.find((entry) => entry.id === sessionId);
        const agentKind = session?.agent_kind;
        if (agentKind && supports(agentKind, 'supports_native_delete')) {
          await daemonFacade.session.deleteNativeFiles(sessionId, agentKind);
        }
      }
      if (!deferLocalUpdate) {
        useAgentStore.getState().clearEvents(sessionId);
      }
      await daemonFacade.session.delete(sessionId);
      if (deferLocalUpdate) {
        return true;
      }
      set((state) => {
        const newSessions = state.sessions.filter((s) => s.id !== sessionId);
        const newArchivedSessions = state.archivedSessions.filter((s) => s.id !== sessionId);
        const newActiveId = state.activeSessionId === sessionId ? (newSessions[0]?.id ?? null) : state.activeSessionId;
        return {
          sessions: newSessions,
          archivedSessions: newArchivedSessions,
          activeSessionId: newActiveId,
          ...(withoutUnread(state, [sessionId]) ?? {}),
          isLoading: false,
        };
      });
      return true;
    } catch (error) {
      set({
        error: String(error),
        ...(!deferLocalUpdate ? { isLoading: false } : {}),
      });
      return false;
    }
  },
  removeDeletedSessions: (sessionIds: string[]) => {
    if (sessionIds.length === 0) return;
    const deletedIds = new Set(sessionIds);
    for (const sessionId of sessionIds) {
      useAgentStore.getState().clearEvents(sessionId);
    }
    set((state) => {
      const sessions = state.sessions.filter((session) => !deletedIds.has(session.id));
      return {
        sessions,
        archivedSessions: state.archivedSessions.filter((session) => !deletedIds.has(session.id)),
        activeSessionId: state.activeSessionId && deletedIds.has(state.activeSessionId)
          ? (sessions[0]?.id ?? null)
          : state.activeSessionId,
        // 工单 05:被删掉的会话不能再留在未读集合里,否则角标会留下点不掉的幽灵。
        ...(withoutUnread(state, sessionIds) ?? {}),
        isLoading: false,
      };
    });
  },
  archiveSession: async (sessionId: string) => {
    try {
      await daemonFacade.session.archive(sessionId);
      set((state) => {
        const session = state.sessions.find((entry) => entry.id === sessionId);
        const remainingSessions = state.sessions.filter((entry) => entry.id !== sessionId);
        const nextArchivedSessions = session
          ? [{ ...session, is_archived: true }, ...state.archivedSessions.filter((entry) => entry.id !== sessionId)]
          : state.archivedSessions;
        const nextActiveId = state.activeSessionId === sessionId ? (remainingSessions[0]?.id ?? null) : state.activeSessionId;
        return {
          sessions: remainingSessions,
          archivedSessions: nextArchivedSessions,
          activeSessionId: nextActiveId,
          // 工单 05:归档区不参与常驻提醒,归档即清掉未读。
          ...(withoutUnread(state, [sessionId]) ?? {}),
        };
      });
    } catch (error) {
      set({ error: String(error) });
    }
  },
  unarchiveSession: async (sessionId: string) => {
    try {
      await daemonFacade.session.unarchive(sessionId);
      set((state) => {
        const session = state.archivedSessions.find((entry) => entry.id === sessionId);
        if (!session) return state;
        const restored = { ...session, is_archived: false };
        const nextArchivedSessions = state.archivedSessions.filter((entry) => entry.id !== sessionId);
        const nextSessions = [restored, ...state.sessions.filter((entry) => entry.id !== sessionId)];
        return {
          sessions: nextSessions.sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at)),
          archivedSessions: nextArchivedSessions,
        };
      });
    } catch (error) {
      set({ error: String(error) });
    }
  },
  setSessionPinned: async (sessionId: string, pinned: boolean) => {
    try {
      await daemonFacade.session.patch(sessionId, { pinned });
      set((state) => ({
        sessions: state.sessions.map((session) => session.id === sessionId ? { ...session, is_pinned: pinned } : session),
        archivedSessions: state.archivedSessions.map((session) => session.id === sessionId ? { ...session, is_pinned: pinned } : session),
      }));
    } catch (error) {
      set({ error: String(error) });
    }
  },
  setSessionReadOnly: async (sessionId: string, readOnly: boolean) => {
    try {
      await daemonFacade.session.patch(sessionId, { readOnly });
      set((state) => ({
        sessions: state.sessions.map((session) => session.id === sessionId ? { ...session, is_read_only: readOnly } : session),
        archivedSessions: state.archivedSessions.map((session) => session.id === sessionId ? { ...session, is_read_only: readOnly } : session),
      }));
    } catch (error) {
      set({ error: String(error) });
      throw error;
    }
  },
  setActiveSession: (sessionId: string | null) => {
    set((state) => {
      if (!sessionId) return { activeSessionId: null };
      return { activeSessionId: sessionId, ...withoutUnread(state, [sessionId]) };
    });
  },
  updateSessionTitle: async (sessionId: string, title: string, options?: { titleLocked?: boolean }) => {
    try {
      await daemonFacade.session.patch(
        sessionId,
        options?.titleLocked ? { title, titleLocked: true } : { title },
      );
      set((state) => ({
        sessions: state.sessions.map((s) => s.id === sessionId ? { ...s, title } : s),
        archivedSessions: state.archivedSessions.map((s) => s.id === sessionId ? { ...s, title } : s),
      }));
    } catch (error) {
      set({ error: String(error) });
    }
  },
  /** daemon 推送的原生标题变更（agent_session_title / 其他端改名）：本地原地更新，不发请求。 */
  applySessionTitle: (sessionId: string, title: string) => {
    set((state) => ({
      sessions: state.sessions.map((s) => s.id === sessionId ? { ...s, title } : s),
      archivedSessions: state.archivedSessions.map((s) => s.id === sessionId ? { ...s, title } : s),
    }));
  },
  updateSessionModel: (sessionId: string, model: string) => {
    set((state) => ({
      sessions: state.sessions.map((s) => s.id === sessionId ? { ...s, model } : s),
    }));
  },
  updateSessionPermissions: async (sessionId: string, permissionConfig?: AgentPermissionConfig, planMode?: AgentPlanMode) => {
    try {
      await daemonFacade.session.updatePermissions(sessionId, permissionConfig, planMode);
      set((state) => ({
        sessions: state.sessions.map((session) => session.id === sessionId
          ? {
              ...session,
              permission_config: permissionConfig ? JSON.stringify(permissionConfig) : session.permission_config,
              plan_mode: planMode ?? session.plan_mode,
            }
          : session),
      }));
    } catch (error) {
      set({ error: String(error) });
      throw error;
    }
  },
  touchSession: (sessionId: string) => {
    const now = new Date().toISOString();
    set((state) => ({
      sessions: state.sessions
        .map((s) => s.id === sessionId ? { ...s, updated_at: now } : s)
        .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at)),
    }));
    daemonFacade.session.touch(sessionId).catch(() => {});
  },
  markSessionRead: (sessionId: string) => {
    set((state) => withoutUnread(state, [sessionId]) ?? state);
  },
  markSessionUnread: (sessionId: string, source: UnreadSource = 'auto') => {
    set((state) => {
      // 工单 04:自动标记只在「应用在前台且正看着这个会话」时跳过 —— 窗口在后台
      // 时用户其实没在看,该标就标,那正是最需要提醒的场景。
      // 手动标记是用户的显式意图,不吃这个守卫:否则「标记为未读」菜单挂在活跃
      // 会话上,永远点不出未读,工单 01 的手工验收也走不通。
      if (source === 'auto' && state.activeSessionId === sessionId && isAppFocused()) return state;
      return withUnread(state, sessionId, source) ?? state;
    });
  },
  clearAutoMarkedUnread: (sessionId: string) => {
    set((state) => (
      state.autoMarkedUnreadSessions.has(sessionId) ? withoutUnread(state, [sessionId]) ?? state : state
    ));
  },
}));

/**
 * 未读角标计数(工单 01):与侧栏状态点同源 —— 只数仍在会话列表里、且未归档的
 * 未读 Session。被删除的会话即使还残留在集合里也不计入(兜底),归档同理。
 */
export function selectUnreadBadgeCount(
  state: Pick<SessionState, 'sessions' | 'unreadSessions'>,
): number {
  if (state.unreadSessions.size === 0) return 0;
  let count = 0;
  for (const session of state.sessions) {
    if (session.is_archived) continue;
    if (state.unreadSessions.has(session.id)) count += 1;
  }
  return count;
}
