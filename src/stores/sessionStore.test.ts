import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Session } from '../types/session';

// 前台判定在 node 环境没有 document,这里用可切换的替身(默认前台,保持既有用例语义)。
const appFocused = vi.hoisted(() => ({ value: true }));
vi.mock('../lib/appActivity', () => ({
  isAppFocused: () => appFocused.value,
}));

// 静态导入:如果在 it() 内 await import,首次模块图加载会计入测试超时(15s)。
import { useSessionStore } from './sessionStore';
import { useSettingsStore } from './settingsStore';

const {
  createMock,
  touchMock,
  archiveMock,
  unarchiveMock,
  updatePermissionsMock,
  deleteSessionMock,
  deleteNativeFilesMock,
  shutdownAgentMock,
  resetAgentSessionMock,
  forkSessionMock,
  clearEventsMock,
  patchSessionViaDaemonMock,
  listSessionsMock,
} = vi.hoisted(() => ({
  createMock: vi.fn<(...args: unknown[]) => Promise<Session>>(),
  touchMock: vi.fn<(...args: unknown[]) => Promise<void>>(),
  archiveMock: vi.fn<(...args: unknown[]) => Promise<void>>(),
  unarchiveMock: vi.fn<(...args: unknown[]) => Promise<void>>(),
  updatePermissionsMock: vi.fn<(...args: unknown[]) => Promise<void>>(),
  deleteSessionMock: vi.fn<(...args: unknown[]) => Promise<void>>(),
  deleteNativeFilesMock: vi.fn<(...args: unknown[]) => Promise<string[]>>(),
  shutdownAgentMock: vi.fn<(...args: unknown[]) => Promise<void>>(),
  resetAgentSessionMock: vi.fn<(...args: unknown[]) => Promise<void>>(),
  forkSessionMock: vi.fn<(...args: unknown[]) => Promise<Session>>(),
  clearEventsMock: vi.fn(),
  patchSessionViaDaemonMock: vi.fn<(...args: unknown[]) => Promise<void>>(),
  listSessionsMock: vi.fn<(...args: unknown[]) => Promise<Session[]>>(),
}));

vi.mock('./agentStore', () => ({
  useAgentStore: {
    getState: () => ({
      sessionWorkingPaths: {},
      clearEvents: clearEventsMock,
      setSessionWorkingPath: vi.fn(),
    }),
  },
}));

vi.mock('../lib/facades/daemon-facade', () => ({
  daemonFacade: {
    shutdownAgent: shutdownAgentMock,
    session: {
      create: createMock,
      list: listSessionsMock,
      listArchived: vi.fn(() => Promise.resolve([])),
      fork: forkSessionMock,
      resetAgent: resetAgentSessionMock,
      delete: deleteSessionMock,
      deleteNativeFiles: deleteNativeFilesMock,
      archive: archiveMock,
      unarchive: unarchiveMock,
      patch: patchSessionViaDaemonMock,
      updatePermissions: updatePermissionsMock,
      touch: touchMock,
    },
  },
}));

/** deleteNative 用例共用的最小 Session 字面量，差异字段由用例自行覆写。 */
const makeNativeDeleteSession = (
  overrides: Partial<Session> & Pick<Session, 'id' | 'title' | 'agent_kind'>,
): Session => ({
  provider_id: null,
  model: null,
  reasoning_effort: null,
  mode: 'agent',
  project_id: null,
  permission_config: null,
  plan_mode: null,
  created_at: '2026-06-20T00:00:00.000Z',
  updated_at: '2026-06-20T00:00:00.000Z',
  is_archived: false,
  is_pinned: false,
  ...overrides,
});

describe('session store createSession', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    shutdownAgentMock.mockResolvedValue(undefined);
    deleteSessionMock.mockResolvedValue(undefined);
    deleteNativeFilesMock.mockResolvedValue([]);
    resetAgentSessionMock.mockResolvedValue(undefined);
    touchMock.mockResolvedValue(undefined);
    useSessionStore.setState({
      sessions: [],
      archivedSessions: [],
      activeSessionId: null,
      isLoading: false,
      isArchivedLoading: false,
      error: null,
    });
    useSettingsStore.setState({
      config: {
        providers: [],
        active_provider_id: null,
        agent_defaults: {
          default_agent_kind: 'claude_code',
        },
        agent_configs: {
          claude_code: {
            executable_mode: 'auto',
            resume_sessions: true,
          },
          codex: {
          },
          gemini_cli: {},
          opencode: {},
        },
        theme: 'System',
        compact_ai_output: false,
        default_open_target: 'file_explorer',
      },
      isLoading: false,
      error: null,
    });
  });

  it('creates and activates a Claude fork without sharing the parent events', async () => {
    const parent: Session = {
      id: 'parent',
      title: 'Parent',
      agent_kind: 'claude_code',
      provider_id: null,
      model: 'claude-sonnet',
      mode: 'agent',
      project_id: null,
      created_at: '',
      updated_at: '',
    };
    const child: Session = {
      ...parent,
      id: 'child',
      title: '分支 · Parent',
      parent_session_id: 'parent',
    };
    forkSessionMock.mockResolvedValue(child);

    useSessionStore.setState({ sessions: [parent], activeSessionId: parent.id });

    const result = await useSessionStore.getState().forkSession('parent', 'assistant-1', 'provider-1');

    expect(result).toEqual(child);
    expect(forkSessionMock).toHaveBeenCalledWith(
      'parent',
      'claude_code',
      'assistant-1',
      'provider-1',
      undefined,
      undefined,
    );
    expect(useSessionStore.getState().activeSessionId).toBe('child');
    expect(useSessionStore.getState().sessions[0]).toEqual(child);
  });

  it('routes a Codex fork through the Codex session command', async () => {
    const parent: Session = {
      id: 'codex-parent',
      title: 'Codex Parent',
      agent_kind: 'codex',
      provider_id: null,
      model: 'gpt-5',
      mode: 'agent',
      project_id: null,
      created_at: '',
      updated_at: '',
    };
    const child: Session = {
      ...parent,
      id: 'codex-child',
      title: '分支 · Codex Parent',
      parent_session_id: parent.id,
    };
    forkSessionMock.mockResolvedValue(child);

    useSessionStore.setState({ sessions: [parent], activeSessionId: parent.id });

    await useSessionStore.getState().forkSession(parent.id, 'assistant-2', 'item-2', 'turn-2', 1);

    expect(forkSessionMock).toHaveBeenCalledWith(
      parent.id,
      'codex',
      'assistant-2',
      'item-2',
      'turn-2',
      1,
    );
  });

  it('routes an OpenCode fork through the OpenCode session command', async () => {
    const parent: Session = {
      id: 'opencode-parent',
      title: 'OpenCode Parent',
      agent_kind: 'opencode',
      provider_id: null,
      model: 'gpt-5',
      mode: 'agent',
      project_id: null,
      created_at: '',
      updated_at: '',
    };
    const child: Session = {
      ...parent,
      id: 'opencode-child',
      title: '分支 · OpenCode Parent',
      parent_session_id: parent.id,
    };
    forkSessionMock.mockResolvedValue(child);

    useSessionStore.setState({ sessions: [parent], activeSessionId: parent.id });

    await useSessionStore.getState().forkSession(parent.id, 'assistant-3', 'message-3');

    expect(forkSessionMock).toHaveBeenCalledWith(
      parent.id,
      'opencode',
      'assistant-3',
      'message-3',
      undefined,
      undefined,
    );
  });

  it('keeps the legacy createSession(title, mode, projectId) call shape', async () => {
    const session: Session = {
      id: 'session-legacy',
      title: 'Legacy',
      agent_kind: 'claude_code',
      provider_id: null,
      model: null,
      mode: 'agent',
      project_id: 'project-1',
      created_at: '',
      updated_at: '',
    };
    createMock.mockResolvedValue(session);

    const created = await useSessionStore.getState().createSession('Legacy', 'agent', 'project-1');

    expect(created).toEqual(session);
    expect(createMock).toHaveBeenCalledWith({
      title: 'Legacy',
      agentKind: 'claude_code',
      mode: 'agent',
      projectId: 'project-1',
      permissionConfig: null,
      planMode: null,
      model: null,
    });
  });

  it('uses the persisted default agent for legacy createSession(title, mode, projectId)', async () => {
    const session: Session = {
      id: 'session-default-agent',
      title: 'Legacy Codex',
      agent_kind: 'codex',
      provider_id: null,
      model: null,
      mode: 'agent',
      project_id: 'project-3',
      created_at: '',
      updated_at: '',
    };
    createMock.mockResolvedValue(session);

    useSettingsStore.setState((state) => ({
      config: state.config
        ? {
            ...state.config,
            agent_defaults: {
              default_agent_kind: 'codex',
            },
          }
        : null,
    }));

    const created = await useSessionStore.getState().createSession('Legacy Codex', 'agent', 'project-3');

    expect(created).toEqual(session);
    expect(createMock).toHaveBeenCalledWith({
      title: 'Legacy Codex',
      agentKind: 'codex',
      mode: 'agent',
      projectId: 'project-3',
      permissionConfig: null,
      planMode: null,
      model: null,
    });
  });

  it('supports createSession(title, agentKind, mode, projectId)', async () => {
    const session: Session = {
      id: 'session-new',
      title: 'New',
      agent_kind: 'codex',
      provider_id: null,
      model: null,
      mode: 'agent',
      project_id: 'project-2',
      created_at: '',
      updated_at: '',
    };
    createMock.mockResolvedValue(session);

    const created = await useSessionStore.getState().createSession('New', 'codex', 'agent', 'project-2');

    expect(created).toEqual(session);
    expect(createMock).toHaveBeenCalledWith({
      title: 'New',
      agentKind: 'codex',
      mode: 'agent',
      projectId: 'project-2',
      permissionConfig: null,
      planMode: null,
      model: null,
    });
  });

  it('persists the selected model when creating a session', async () => {
    const session: Session = {
      id: 'session-opencode',
      title: 'OpenCode',
      agent_kind: 'opencode',
      provider_id: null,
      model: 'opencode/north-mini-code-free',
      reasoning_effort: 'medium',
      mode: 'agent',
      project_id: null,
      permission_config: null,
      plan_mode: 'off',
      created_at: '',
      updated_at: '',
      is_archived: false,
      is_pinned: false,
    };
    createMock.mockResolvedValue(session);

    await useSessionStore.getState().createSession(
      'OpenCode',
      'opencode',
      'agent',
      undefined,
      undefined,
      'off',
      'opencode/north-mini-code-free',
    );

    expect(createMock).toHaveBeenCalledWith({
      title: 'OpenCode',
      agentKind: 'opencode',
      mode: 'agent',
      projectId: null,
      permissionConfig: null,
      planMode: 'off',
      model: 'opencode/north-mini-code-free',
    });
  });

  it('moves a touched historical session to the front of the local list', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-20T08:00:00.000Z'));
    touchMock.mockResolvedValue(undefined);

    const oldSession: Session = {
      id: 'session-old',
      title: 'Old',
      agent_kind: 'claude_code',
      provider_id: null,
      model: null,
      reasoning_effort: null,
      mode: 'agent',
      project_id: 'project-1',
      created_at: '2026-06-18T00:00:00.000Z',
      updated_at: '2026-06-18T00:00:00.000Z',
    };
    const recentSession: Session = {
      id: 'session-recent',
      title: 'Recent',
      agent_kind: 'claude_code',
      provider_id: null,
      model: null,
      reasoning_effort: null,
      mode: 'agent',
      project_id: 'project-1',
      created_at: '2026-06-19T00:00:00.000Z',
      updated_at: '2026-06-19T00:00:00.000Z',
    };

    useSessionStore.setState({
      sessions: [recentSession, oldSession],
      activeSessionId: oldSession.id,
      isLoading: false,
      error: null,
    });

    useSessionStore.getState().touchSession(oldSession.id);

    expect(useSessionStore.getState().sessions.map((session) => session.id)).toEqual([
      'session-old',
      'session-recent',
    ]);
    expect(useSessionStore.getState().sessions[0].updated_at).toBe('2026-06-20T08:00:00.000Z');
    expect(touchMock).toHaveBeenCalledWith('session-old');

    vi.useRealTimers();
  });

  it('deletes the app session through the daemon client, including OpenCode', async () => {
    const session: Session = {
      id: 'session-opencode-delete',
      title: 'OpenCode',
      agent_kind: 'opencode',
      provider_id: null,
      model: null,
      reasoning_effort: null,
      mode: 'agent',
      project_id: null,
      created_at: '2026-06-20T00:00:00.000Z',
      updated_at: '2026-06-20T00:00:00.000Z',
    };
    useSessionStore.setState({
      sessions: [session],
      archivedSessions: [],
      activeSessionId: session.id,
      isLoading: false,
      isArchivedLoading: false,
      error: null,
    });

    await useSessionStore.getState().deleteSession(session.id);

    expect(deleteSessionMock).toHaveBeenCalledWith(session.id);
    expect(clearEventsMock).toHaveBeenCalledWith(session.id);
    expect(shutdownAgentMock).not.toHaveBeenCalled();
    expect(resetAgentSessionMock).not.toHaveBeenCalled();
  });

  it('deletes native session files first when deleteNative is requested', async () => {
    const session = makeNativeDeleteSession({ id: 'session-native-delete', title: 'Claude', agent_kind: 'claude_code' });
    useSessionStore.setState({
      sessions: [session],
      archivedSessions: [],
      activeSessionId: session.id,
      isLoading: false,
      isArchivedLoading: false,
      error: null,
    });

    const result = await useSessionStore.getState().deleteSession(session.id, { deleteNative: true });

    expect(result).toBe(true);
    expect(deleteNativeFilesMock).toHaveBeenCalledWith(session.id, 'claude_code');
    expect(deleteSessionMock).toHaveBeenCalledWith(session.id);
    expect(useSessionStore.getState().sessions).toHaveLength(0);
  });

  it('aborts deletion and keeps the local session when the native delete fails', async () => {
    const session = makeNativeDeleteSession({ id: 'session-native-failed', title: 'Codex', agent_kind: 'codex' });
    deleteNativeFilesMock.mockRejectedValueOnce(new Error('native delete failed'));
    useSessionStore.setState({
      sessions: [session],
      archivedSessions: [],
      activeSessionId: session.id,
      isLoading: false,
      isArchivedLoading: false,
      error: null,
    });

    const result = await useSessionStore.getState().deleteSession(session.id, { deleteNative: true });

    expect(result).toBe(false);
    expect(deleteSessionMock).not.toHaveBeenCalled();
    expect(useSessionStore.getState().sessions).toHaveLength(1);
    expect(useSessionStore.getState().sessions[0].id).toBe(session.id);
  });

  it('skips the native delete for kinds without native session storage', async () => {
    const session = makeNativeDeleteSession({ id: 'session-pi-native-skip', title: 'pi', agent_kind: 'pi' });
    useSessionStore.setState({
      sessions: [session],
      archivedSessions: [],
      activeSessionId: session.id,
      isLoading: false,
      isArchivedLoading: false,
      error: null,
    });

    const result = await useSessionStore.getState().deleteSession(session.id, { deleteNative: true });

    expect(result).toBe(true);
    expect(deleteNativeFilesMock).not.toHaveBeenCalled();
    expect(deleteSessionMock).toHaveBeenCalledWith(session.id);
  });

  it('defers batched deletion state updates and preserves active-session semantics', async () => {
    const first: Session = {
      id: 'batch-a',
      title: 'Batch A',
      agent_kind: 'opencode',
      provider_id: null,
      model: null,
      reasoning_effort: null,
      mode: 'agent',
      project_id: null,
      created_at: '',
      updated_at: '',
    };
    const second = { ...first, id: 'batch-b' };
    const failed = { ...first, id: 'batch-failed' };
    deleteSessionMock
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async () => { throw new Error('batch delete failed'); });
    useSessionStore.setState({
      sessions: [first, second, failed],
      archivedSessions: [first, second],
      activeSessionId: second.id,
      isLoading: false,
      error: null,
    });

    const results = await Promise.all([
      useSessionStore.getState().deleteSession(first.id, { deferLocalUpdate: true }),
      useSessionStore.getState().deleteSession(second.id, { deferLocalUpdate: true }),
      useSessionStore.getState().deleteSession(failed.id, { deferLocalUpdate: true }),
    ]);

    expect(results).toEqual([true, true, false]);
    expect(useSessionStore.getState().sessions).toHaveLength(3);
    expect(useSessionStore.getState().archivedSessions).toHaveLength(2);

    useSessionStore.getState().removeDeletedSessions([first.id, second.id]);

    expect(useSessionStore.getState().sessions.map((session) => session.id)).toEqual([failed.id]);
    expect(useSessionStore.getState().archivedSessions).toEqual([]);
    expect(useSessionStore.getState().activeSessionId).toBe(failed.id);
    expect(clearEventsMock).toHaveBeenCalledWith(first.id);
    expect(clearEventsMock).toHaveBeenCalledWith(second.id);
  });

  it('archives a session and removes it from the active sidebar list', async () => {
    archiveMock.mockResolvedValue(undefined);
    const activeSession: Session = {
      id: 'session-active',
      title: 'Active',
      agent_kind: 'codex',
      provider_id: null,
      model: null,
      reasoning_effort: null,
      mode: 'agent',
      project_id: null,
      created_at: '2026-06-20T00:00:00.000Z',
      updated_at: '2026-06-20T00:00:00.000Z',
    };
    const nextSession: Session = {
      id: 'session-next',
      title: 'Next',
      agent_kind: 'claude_code',
      provider_id: null,
      model: null,
      reasoning_effort: null,
      mode: 'agent',
      project_id: null,
      created_at: '2026-06-19T00:00:00.000Z',
      updated_at: '2026-06-19T00:00:00.000Z',
    };

    useSessionStore.setState({
      sessions: [activeSession, nextSession],
      archivedSessions: [],
      activeSessionId: activeSession.id,
      isLoading: false,
      isArchivedLoading: false,
      error: null,
    });

    await useSessionStore.getState().archiveSession(activeSession.id);

    expect(archiveMock).toHaveBeenCalledWith(activeSession.id);
    expect(useSessionStore.getState().sessions.map((session) => session.id)).toEqual(['session-next']);
    expect(useSessionStore.getState().archivedSessions[0]).toMatchObject({
      id: 'session-active',
      is_archived: true,
    });
    expect(useSessionStore.getState().activeSessionId).toBe('session-next');
  });

  it('unarchives a session and returns it to the active sidebar list', async () => {
    unarchiveMock.mockResolvedValue(undefined);
    const archivedSession: Session = {
      id: 'session-archived',
      title: 'Archived',
      agent_kind: 'codex',
      provider_id: null,
      model: null,
      reasoning_effort: null,
      mode: 'agent',
      project_id: 'project-1',
      created_at: '2026-06-18T00:00:00.000Z',
      updated_at: '2026-06-19T00:00:00.000Z',
      is_archived: true,
    };

    useSessionStore.setState({
      sessions: [],
      archivedSessions: [archivedSession],
      activeSessionId: null,
      isLoading: false,
      isArchivedLoading: false,
      error: null,
    });

    await useSessionStore.getState().unarchiveSession(archivedSession.id);

    expect(unarchiveMock).toHaveBeenCalledWith(archivedSession.id);
    expect(useSessionStore.getState().archivedSessions).toEqual([]);
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      id: 'session-archived',
      is_archived: false,
    });
  });

  it('updates plan mode without overwriting the permission snapshot', async () => {
    updatePermissionsMock.mockResolvedValue(undefined);
    const permissionConfig = '{"kind":"claude_code","permissionMode":"bypassPermissions"}';
    const session: Session = {
      id: 'session-permissions',
      title: 'Permissioned',
      agent_kind: 'claude_code',
      provider_id: null,
      model: null,
      reasoning_effort: null,
      mode: 'agent',
      permission_config: permissionConfig,
      plan_mode: 'on',
      project_id: null,
      created_at: '2026-06-20T00:00:00.000Z',
      updated_at: '2026-06-20T00:00:00.000Z',
    };

    useSessionStore.setState({
      sessions: [session],
      activeSessionId: session.id,
      isLoading: false,
      error: null,
    });

    await useSessionStore.getState().updateSessionPermissions(session.id, undefined, 'off');

    expect(updatePermissionsMock).toHaveBeenCalledWith(session.id, undefined, 'off');
    expect(useSessionStore.getState().sessions[0].permission_config).toBe(permissionConfig);
    expect(useSessionStore.getState().sessions[0].plan_mode).toBe('off');
  });

  it('does not mark the active session as unread while the app is focused', async () => {
    const activeSession: Session = {
      id: 'session-active',
      title: 'Active',
      agent_kind: 'codex',
      provider_id: null,
      model: null,
      reasoning_effort: null,
      mode: 'agent',
      project_id: null,
      created_at: '2026-06-20T00:00:00.000Z',
      updated_at: '2026-06-20T00:00:00.000Z',
    };

    useSessionStore.setState({
      sessions: [activeSession],
      archivedSessions: [],
      activeSessionId: activeSession.id,
      unreadSessions: new Set<string>(),
      autoMarkedUnreadSessions: new Set<string>(),
      isLoading: false,
      isArchivedLoading: false,
      error: null,
    });

    useSessionStore.getState().markSessionUnread(activeSession.id);

    expect(useSessionStore.getState().unreadSessions.has(activeSession.id)).toBe(false);
  });

  it('marks the active session unread when the window is in the background', async () => {
    // 工单 04:用户正开着这个会话但窗口在后台时,那一刻确实没在看 —— 该标就标。
    const activeSession: Session = {
      id: 'session-active',
      title: 'Active',
      agent_kind: 'codex',
      provider_id: null,
      model: null,
      reasoning_effort: null,
      mode: 'agent',
      project_id: null,
      created_at: '2026-06-20T00:00:00.000Z',
      updated_at: '2026-06-20T00:00:00.000Z',
    };

    useSessionStore.setState({
      sessions: [activeSession],
      archivedSessions: [],
      activeSessionId: activeSession.id,
      unreadSessions: new Set<string>(),
      autoMarkedUnreadSessions: new Set<string>(),
      isLoading: false,
      isArchivedLoading: false,
      error: null,
    });

    appFocused.value = false;
    try {
      useSessionStore.getState().markSessionUnread(activeSession.id);
    } finally {
      appFocused.value = true;
    }

    expect(useSessionStore.getState().unreadSessions.has(activeSession.id)).toBe(true);
    // 记入自动标记集合,回焦时可被清掉。
    expect(useSessionStore.getState().autoMarkedUnreadSessions.has(activeSession.id)).toBe(true);
  });

  it('still marks an inactive session as unread', async () => {
    const activeSession: Session = {
      id: 'session-active',
      title: 'Active',
      agent_kind: 'codex',
      provider_id: null,
      model: null,
      reasoning_effort: null,
      mode: 'agent',
      project_id: null,
      created_at: '2026-06-20T00:00:00.000Z',
      updated_at: '2026-06-20T00:00:00.000Z',
    };
    const inactiveSession: Session = {
      id: 'session-inactive',
      title: 'Inactive',
      agent_kind: 'claude_code',
      provider_id: null,
      model: null,
      reasoning_effort: null,
      mode: 'agent',
      project_id: null,
      created_at: '2026-06-19T00:00:00.000Z',
      updated_at: '2026-06-19T00:00:00.000Z',
    };

    useSessionStore.setState({
      sessions: [activeSession, inactiveSession],
      archivedSessions: [],
      activeSessionId: activeSession.id,
      unreadSessions: new Set<string>(),
      isLoading: false,
      isArchivedLoading: false,
      error: null,
    });

    useSessionStore.getState().markSessionUnread(inactiveSession.id);

    expect(useSessionStore.getState().unreadSessions.has(inactiveSession.id)).toBe(true);
  });

  it('exposes maintenance updates to a second daemon client via listSessions', async () => {
    const session: Session = {
      id: 'session-shared',
      title: 'Shared Session',
      agent_kind: 'claude_code',
      provider_id: null,
      model: null,
      reasoning_effort: null,
      mode: 'agent',
      project_id: null,
      is_pinned: false,
      is_archived: false,
      created_at: '2026-06-20T00:00:00.000Z',
      updated_at: '2026-06-20T00:00:00.000Z',
    };

    let sharedSession = { ...session };
    patchSessionViaDaemonMock.mockImplementation(async (sessionId: string, patch: Record<string, unknown>) => {
      if (sessionId !== sharedSession.id) {
        throw new Error('Session not found');
      }
      if (typeof patch.pinned === 'boolean') {
        sharedSession = { ...sharedSession, is_pinned: patch.pinned };
      }
      if (typeof patch.title === 'string') {
        sharedSession = { ...sharedSession, title: patch.title };
      }
    });
    listSessionsMock.mockImplementation(async () => [sharedSession]);

    useSessionStore.setState({
      sessions: [sharedSession],
      archivedSessions: [],
      activeSessionId: sharedSession.id,
      unreadSessions: new Set<string>(),
      isLoading: false,
      isArchivedLoading: false,
      error: null,
    });

    await useSessionStore.getState().setSessionPinned(sharedSession.id, true);
    await useSessionStore.getState().updateSessionTitle(sharedSession.id, 'Renamed by desktop');

    const secondClientSessions = await listSessionsMock();
    expect(secondClientSessions).toEqual([
      {
        ...session,
        is_pinned: true,
        title: 'Renamed by desktop',
      },
    ]);
    expect(patchSessionViaDaemonMock).toHaveBeenCalledWith('session-shared', { pinned: true });
    expect(patchSessionViaDaemonMock).toHaveBeenCalledWith('session-shared', { title: 'Renamed by desktop' });
  });

  it('marks the title locked for manual renames but not for auto seeds', async () => {
    patchSessionViaDaemonMock.mockResolvedValue(undefined);
    const session: Session = {
      id: 'session-title',
      title: 'Seed',
      agent_kind: 'claude_code',
      provider_id: null,
      model: null,
      reasoning_effort: null,
      mode: 'agent',
      project_id: null,
      created_at: '2026-06-20T00:00:00.000Z',
      updated_at: '2026-06-20T00:00:00.000Z',
    };

    useSessionStore.setState({
      sessions: [session],
      archivedSessions: [],
      activeSessionId: session.id,
      isLoading: false,
      error: null,
    });

    // 自动播种（首条用户消息）：不锁定，原生标题晚到仍可替换
    await useSessionStore.getState().updateSessionTitle(session.id, 'First user message…');
    expect(patchSessionViaDaemonMock).toHaveBeenLastCalledWith('session-title', {
      title: 'First user message…',
    });

    // 手动改名：锁定
    await useSessionStore.getState().updateSessionTitle(session.id, 'My name', { titleLocked: true });
    expect(patchSessionViaDaemonMock).toHaveBeenLastCalledWith('session-title', {
      title: 'My name',
      titleLocked: true,
    });
    expect(useSessionStore.getState().sessions[0].title).toBe('My name');
  });

  it('applies a daemon-pushed title change to active and archived lists locally', () => {
    const session: Session = {
      id: 'session-native-title',
      title: 'Seed',
      agent_kind: 'opencode',
      provider_id: null,
      model: null,
      reasoning_effort: null,
      mode: 'agent',
      project_id: null,
      created_at: '2026-06-20T00:00:00.000Z',
      updated_at: '2026-06-20T00:00:00.000Z',
    };
    const archived: Session = { ...session, id: 'session-archived-title', is_archived: true };

    return import('./sessionStore').then(({ useSessionStore }) => {
      useSessionStore.setState({
        sessions: [session],
        archivedSessions: [archived],
        activeSessionId: null,
        isLoading: false,
        error: null,
      });

      useSessionStore.getState().applySessionTitle(session.id, 'Generated title');

      expect(useSessionStore.getState().sessions[0].title).toBe('Generated title');
      expect(patchSessionViaDaemonMock).not.toHaveBeenCalled();

      useSessionStore.getState().applySessionTitle(archived.id, 'Generated archived title');
      expect(useSessionStore.getState().archivedSessions[0].title).toBe('Generated archived title');
    });
  });
});

describe('session store first load', () => {
  // hasLoadedOnce 让侧边栏能区分「还没拉到」与「确实没有会话」:首屏据此渲染骨架,
  // 不用空态占位(那会在数据回来时闪一下)。
  beforeEach(() => {
    vi.clearAllMocks();
    useSessionStore.setState({ sessions: [], isLoading: false, hasLoadedOnce: false, error: null });
  });

  it('marks the first load as settled once sessions arrive', async () => {
    listSessionsMock.mockResolvedValue([]);

    expect(useSessionStore.getState().hasLoadedOnce).toBe(false);

    await useSessionStore.getState().fetchSessions();

    expect(useSessionStore.getState().hasLoadedOnce).toBe(true);
    expect(useSessionStore.getState().isLoading).toBe(false);
  });

  it('also marks it as settled when the first load fails, so the skeleton cannot stick', async () => {
    listSessionsMock.mockRejectedValue(new Error('daemon down'));

    await useSessionStore.getState().fetchSessions();

    expect(useSessionStore.getState().hasLoadedOnce).toBe(true);
    expect(useSessionStore.getState().isLoading).toBe(false);
  });
});
