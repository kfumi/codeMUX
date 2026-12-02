// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, act, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Project } from '../../types/project';
import type { Session } from '../../types/session';
import { TooltipProvider } from '../ui/tooltip';
import { useProjectStore } from '../../stores/projectStore';
import { useSessionStore } from '../../stores/sessionStore';
import { useSidebarExpansionStore } from '../../stores/sidebarExpansionStore';
import { useDaemonConnectionStore } from '../../stores/daemonConnectionStore';
import { SessionList } from './SessionList';
// 静态导入:如果在 it() 内 await import,首次模块图加载会计入测试超时(15s)。
import { daemonFacade } from '../../lib/facades/daemon-facade';

const initDaemonClientMock = vi.hoisted(() => vi.fn(() => Promise.resolve()));
const getDaemonStartupErrorMock = vi.hoisted(() => vi.fn(() => null as string | null));

vi.mock('../../lib/daemon-bootstrap', () => ({
  initDaemonClient: initDaemonClientMock,
  getDaemonStartupError: () => getDaemonStartupErrorMock(),
}));

vi.mock('../../hooks/useCompanionStatus', () => ({
  useCompanionStatus: () => ({
    status: null,
    loading: false,
    busy: false,
    error: null,
    loadStatus: vi.fn(),
    setEnabled: vi.fn(),
    refreshPairingCode: vi.fn(),
    setRelayEnabled: vi.fn(),
    setRelayConfig: vi.fn(),
  }),
}));

vi.mock('../../lib/facades/daemon-facade', () => ({
  daemonFacade: {
    getInitError: vi.fn(() => null),
    resetClient: vi.fn(),
    ensureClient: vi.fn(() => Promise.resolve({})),
    session: {
      list: vi.fn(() => Promise.resolve([])),
      listArchived: vi.fn(() => Promise.resolve([])),
    },
    project: {
      list: vi.fn(() => Promise.resolve([])),
      create: vi.fn(),
      delete: vi.fn(),
      rename: vi.fn(),
      reorder: vi.fn(() => Promise.resolve()),
    },
  },
  getDaemonClientInitError: vi.fn(() => null),
  ensureDaemonClient: vi.fn(() => Promise.resolve({
    listSessions: vi.fn(() => Promise.resolve([])),
    listArchivedSessions: vi.fn(() => Promise.resolve([])),
  })),
  resetDaemonClient: vi.fn(),
}));


function makeSession(overrides: Partial<Session>): Session {
  return {
    id: 'session-active',
    title: 'Active Session',
    agent_kind: 'codex',
    provider_id: null,
    model: null,
    reasoning_effort: null,
    mode: 'agent',
    project_id: null,
    is_archived: false,
    is_pinned: false,
    created_at: '2026-06-20T00:00:00.000Z',
    updated_at: '2026-06-20T00:00:00.000Z',
    ...overrides,
  };
}

function makeProject(overrides: Partial<Project>): Project {
  return {
    id: 'project-1',
    name: 'codeMUX',
    roots: [{ path: 'D:\\project\\ai-code\\codeMUX', position: 0, isPrimary: true }],
    created_at: '2026-06-20T00:00:00.000Z',
    updated_at: '2026-06-20T00:00:00.000Z',
    ...overrides,
  };
}

describe('SessionList', () => {
  const defaultProps = {
    onNewSession: vi.fn(),
    onNewSessionInProject: vi.fn(),
    onAddProject: vi.fn(),
    onSelectSession: vi.fn(),
  };

  // describe 体在所有 it() 之前求值,这里拿到的是真 action —— 「重试 daemon」用例
  // 会把 fetchSessions 换成 mock,不还原的话后续用例的加载流程根本不会发生。
  const realFetchSessions = useSessionStore.getState().fetchSessions;
  const realFetchArchivedSessions = useSessionStore.getState().fetchArchivedSessions;
  const realFetchProjects = useProjectStore.getState().fetchProjects;

  beforeEach(() => {
    useDaemonConnectionStore.setState({ hostForm: 'browser' });
    getDaemonStartupErrorMock.mockReturnValue(null);
    vi.mocked(daemonFacade.session.list).mockImplementation(() => Promise.resolve([]));
    vi.mocked(daemonFacade.session.listArchived).mockImplementation(() => Promise.resolve([]));
    vi.mocked(daemonFacade.project.list).mockImplementation(() => Promise.resolve([]));
    useSessionStore.setState({
      sessions: [makeSession({ id: 'session-active', title: 'Active Session' })],
      archivedSessions: [
        makeSession({
          id: 'session-archived',
          title: 'Archived Session',
          is_archived: true,
        }),
      ],
      activeSessionId: null,
      isLoading: false,
      isArchivedLoading: false,
      hasLoadedOnce: true,
      error: null,
      unreadSessions: new Set<string>(),
      fetchSessions: realFetchSessions,
      fetchArchivedSessions: realFetchArchivedSessions,
    });
    useProjectStore.setState({
      projects: [],
      activeProjectId: null,
      isLoading: false,
      hasLoadedOnce: true,
      error: null,
      fetchProjects: realFetchProjects,
    });
    useSidebarExpansionStore.setState({
      pinnedExpanded: true,
      projectsExpanded: true,
      conversationsExpanded: true,
      collapsedProjects: new Set<string>(),
      visibleSessionLimits: {},
    });
  });

  afterEach(() => {
    cleanup();
  });

  function renderSessionList(overrides: Partial<React.ComponentProps<typeof SessionList>> = {}) {
    return render(
      <TooltipProvider>
        <SessionList {...defaultProps} {...overrides} />
      </TooltipProvider>,
    );
  }

  it('renders the recent view as one flat list ordered by update time', () => {
    useProjectStore.setState({
      projects: [makeProject({ id: 'project-1', name: 'codeMUX' })],
      activeProjectId: null,
      isLoading: false,
      error: null,
    });
    useSessionStore.setState({
      sessions: [
        makeSession({ id: 'older', title: 'Older Session', project_id: 'project-1', updated_at: '2026-06-20T00:00:00.000Z' }),
        makeSession({ id: 'newer', title: 'Newer Session', updated_at: '2026-06-22T00:00:00.000Z' }),
      ],
      archivedSessions: [],
      activeSessionId: null,
      isLoading: false,
      isArchivedLoading: false,
      error: null,
      unreadSessions: new Set<string>(),
    });

    const { container } = renderSessionList({ view: 'recent' });

    // 最近更新视图不再有项目/置顶分区标题，只有一条扁平列表 + 日期段标题。
    expect(screen.queryByRole('button', { name: 'toggle-projects-section' })).toBeNull();
    expect(screen.getByText('Newer Session')).toBeTruthy();
    expect(screen.getByText('Older Session')).toBeTruthy();
    expect(container.querySelector('[data-timeline-date-heading]')).toBeTruthy();

    // 新会话排在旧会话之前。
    const titles = screen.getAllByText(/Session$/).map((node) => node.textContent);
    expect(titles).toEqual(['Newer Session', 'Older Session']);
  });

  it('does not render archived sessions in the left sidebar history', () => {
    renderSessionList();

    expect(screen.getByText('Active Session')).toBeTruthy();
    expect(screen.queryByText('Archived Session')).toBeNull();
  });

  it('moves pinned sessions into the pinned section without duplicating them', () => {
    useProjectStore.setState({
      projects: [makeProject({ id: 'project-1', name: 'codeMUX' })],
      activeProjectId: null,
      isLoading: false,
      error: null,
    });
    useSessionStore.setState({
      sessions: [
        makeSession({ id: 'pinned-project', title: 'Pinned Project Session', project_id: 'project-1', is_pinned: true }),
        makeSession({ id: 'regular-project', title: 'Regular Project Session', project_id: 'project-1' }),
        makeSession({ id: 'pinned-chat', title: 'Pinned Chat', is_pinned: true }),
        makeSession({ id: 'regular-chat', title: 'Regular Chat' }),
      ],
      archivedSessions: [],
      activeSessionId: null,
      isLoading: false,
      isArchivedLoading: false,
      error: null,
      unreadSessions: new Set<string>(),
    });

    renderSessionList();

    expect(screen.getByText('置顶')).toBeTruthy();
    expect(screen.getAllByText('Pinned Project Session')).toHaveLength(1);
    expect(screen.getAllByText('Pinned Chat')).toHaveLength(1);
    expect(screen.getByText('Regular Project Session')).toBeTruthy();
    expect(screen.getByText('Regular Chat')).toBeTruthy();
  });

  it('collapses and expands the pinned section from its header', () => {
    useSessionStore.setState({
      sessions: [
        makeSession({ id: 'pinned-project', title: 'Pinned Project Session', is_pinned: true }),
        makeSession({ id: 'pinned-chat', title: 'Pinned Chat', is_pinned: true }),
      ],
      archivedSessions: [],
      activeSessionId: null,
      isLoading: false,
      isArchivedLoading: false,
      error: null,
      unreadSessions: new Set<string>(),
    });

    renderSessionList();

    expect(screen.getByText('Pinned Project Session')).toBeTruthy();
    expect(screen.getByText('Pinned Chat')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'toggle-pinned-section' }));

    expect(screen.queryByText('Pinned Project Session')).toBeNull();
    expect(screen.queryByText('Pinned Chat')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'toggle-pinned-section' }));

    expect(screen.getByText('Pinned Project Session')).toBeTruthy();
    expect(screen.getByText('Pinned Chat')).toBeTruthy();
  });

  it('collapses and expands the entire projects section from its header', () => {
    useProjectStore.setState({
      projects: [makeProject({ id: 'project-1', name: 'codeMUX' })],
      activeProjectId: null,
      isLoading: false,
      error: null,
    });
    useSessionStore.setState({
      sessions: [makeSession({ id: 'session-in-project', title: 'Project Session', project_id: 'project-1' })],
      archivedSessions: [],
      activeSessionId: null,
      isLoading: false,
      isArchivedLoading: false,
      error: null,
      unreadSessions: new Set<string>(),
    });

    renderSessionList();

    expect(screen.getByText('codeMUX')).toBeTruthy();
    expect(screen.getByText('Project Session')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'toggle-projects-section' }));

    expect(screen.queryByText('codeMUX')).toBeNull();
    expect(screen.queryByText('Project Session')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'toggle-projects-section' }));

    expect(screen.getByText('codeMUX')).toBeTruthy();
    expect(screen.getByText('Project Session')).toBeTruthy();
  });

  it('expands and collapses every project from the projects section header', () => {
    useProjectStore.setState({
      projects: [
        makeProject({ id: 'project-1', name: 'codeMUX' }),
        makeProject({ id: 'project-2', name: 'fumi-git' }),
      ],
      activeProjectId: null,
      isLoading: false,
      error: null,
    });
    useSessionStore.setState({
      sessions: [
        makeSession({ id: 'session-codemux', title: 'CodeMUX Session', project_id: 'project-1' }),
        makeSession({ id: 'session-fumi', title: 'Fumi Session', project_id: 'project-2' }),
      ],
      archivedSessions: [],
      activeSessionId: null,
      isLoading: false,
      isArchivedLoading: false,
      error: null,
      unreadSessions: new Set<string>(),
    });
    useSidebarExpansionStore.setState({
      collapsedProjects: new Set(['project-1', 'project-2']),
    });

    renderSessionList();

    // 项目行仍在，只是组内会话收起；有任一项目收起时按钮就是「展开全部项目」。
    expect(screen.getByText('codeMUX')).toBeTruthy();
    expect(screen.queryByText('CodeMUX Session')).toBeNull();
    expect(screen.queryByText('Fumi Session')).toBeNull();
    // 展开态与收起态各用对应的官方图标：朝外=展开，朝内=收起。
    expect(
      screen.getByRole('button', { name: '展开全部项目' }).querySelector('.lucide-list-chevrons-up-down'),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '展开全部项目' }));

    expect(screen.getByText('CodeMUX Session')).toBeTruthy();
    expect(screen.getByText('Fumi Session')).toBeTruthy();
    expect(useSidebarExpansionStore.getState().collapsedProjects.size).toBe(0);
    expect(screen.getByRole('button', { name: '收起全部项目' })).toBeTruthy();
    expect(
      screen.getByRole('button', { name: '收起全部项目' }).querySelector('.lucide-list-chevrons-down-up'),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '收起全部项目' }));

    expect(screen.queryByText('CodeMUX Session')).toBeNull();
    expect(screen.queryByText('Fumi Session')).toBeNull();
    expect(useSidebarExpansionStore.getState().collapsedProjects).toEqual(new Set(['project-1', 'project-2']));
    expect(screen.getByRole('button', { name: '展开全部项目' })).toBeTruthy();
    expect(
      screen.getByRole('button', { name: '展开全部项目' }).querySelector('.lucide-list-chevrons-up-down'),
    ).toBeTruthy();
  });

  it('offers expand-all while only some projects are collapsed', () => {
    useProjectStore.setState({
      projects: [
        makeProject({ id: 'project-1', name: 'codeMUX' }),
        makeProject({ id: 'project-2', name: 'fumi-git' }),
      ],
      activeProjectId: null,
      isLoading: false,
      error: null,
    });
    useSessionStore.setState({
      sessions: [
        makeSession({ id: 'session-codemux', title: 'CodeMUX Session', project_id: 'project-1' }),
        makeSession({ id: 'session-fumi', title: 'Fumi Session', project_id: 'project-2' }),
      ],
      archivedSessions: [],
      activeSessionId: null,
      isLoading: false,
      isArchivedLoading: false,
      error: null,
      unreadSessions: new Set<string>(),
    });
    useSidebarExpansionStore.setState({
      collapsedProjects: new Set(['project-2']),
    });

    renderSessionList();

    expect(screen.getByText('CodeMUX Session')).toBeTruthy();
    expect(screen.queryByText('Fumi Session')).toBeNull();
    expect(screen.getByRole('button', { name: '展开全部项目' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '展开全部项目' }));

    expect(screen.getByText('Fumi Session')).toBeTruthy();
    expect(screen.getByRole('button', { name: '收起全部项目' })).toBeTruthy();
  });

  function setTwoProjects() {
    useProjectStore.setState({
      projects: [
        makeProject({ id: 'project-1', name: 'codeMUX' }),
        makeProject({ id: 'project-2', name: 'fumi-git' }),
      ],
      activeProjectId: null,
      isLoading: false,
      error: null,
    });
    useSessionStore.setState({
      sessions: [],
      archivedSessions: [],
      activeSessionId: null,
      isLoading: false,
      isArchivedLoading: false,
      error: null,
      unreadSessions: new Set<string>(),
    });
  }

  function projectRow(name: string): HTMLElement {
    const row = screen.getByText(name).closest<HTMLElement>('[data-project-row]');
    expect(row).toBeTruthy();
    return row!;
  }

  it('reorders projects with Alt+ArrowDown while the row has focus', async () => {
    setTwoProjects();
    renderSessionList();

    const row = projectRow('codeMUX');
    row.focus();
    fireEvent.keyDown(row, { key: 'ArrowDown', altKey: true });

    await waitFor(() => {
      expect(useProjectStore.getState().projects.map((project) => project.id))
        .toEqual(['project-2', 'project-1']);
    });
    expect(daemonFacade.project.reorder).toHaveBeenCalledWith(['project-2', 'project-1']);
  });

  it('still toggles expansion from a plain row click', () => {
    setTwoProjects();
    renderSessionList();

    fireEvent.click(projectRow('codeMUX'));

    expect(useSidebarExpansionStore.getState().collapsedProjects.has('project-1')).toBe(true);
  });

  it('disables project drag sorting on mobile while keeping tap expansion', () => {
    setTwoProjects();
    useDaemonConnectionStore.setState({ hostForm: 'mobile' });
    vi.mocked(daemonFacade.project.reorder).mockClear();
    renderSessionList();

    const row = projectRow('codeMUX');
    expect(row.getAttribute('tabindex')).toBeNull();
    expect(row.getAttribute('aria-keyshortcuts')).toBeNull();
    expect(row.className).not.toContain('touch-none');

    fireEvent.keyDown(row, { key: 'ArrowDown', altKey: true });
    expect(daemonFacade.project.reorder).not.toHaveBeenCalled();

    fireEvent.click(row);
    expect(useSidebarExpansionStore.getState().collapsedProjects.has('project-1')).toBe(true);
  });

  it('reveals the add-project action only on hover or keyboard focus', () => {
    useDaemonConnectionStore.setState({ hostForm: 'desktop' });
    useProjectStore.setState({
      projects: [makeProject({ id: 'project-1', name: 'codeMUX' })],
      activeProjectId: null,
      isLoading: false,
      error: null,
    });

    renderSessionList();

    const addButton = screen.getByRole('button', { name: '添加项目' });
    const actions = addButton.parentElement;
    expect(actions?.className).toContain('opacity-0');
    expect(actions?.className).toContain('group-hover:opacity-100');
    // 键盘可达但鼠标点完不赖着：这里必须钉 `focus-visible`，不能退回
    // `focus-within` —— 鼠标点过之后按钮仍持有焦点，会在指针离开后继续常显。
    expect(actions?.className).toContain('group-has-focus-visible:opacity-100');
    expect(actions?.className).not.toContain('group-focus-within:opacity-100');
  });

  it('lazily expands project session history in fixed increments', () => {
    useProjectStore.setState({
      projects: [makeProject({ id: 'project-1', name: 'codeMUX' })],
      activeProjectId: null,
      isLoading: false,
      error: null,
    });
    useSessionStore.setState({
      sessions: Array.from({ length: 16 }, (_, index) => makeSession({
        id: `project-session-${index + 1}`,
        title: `Project Session ${String(index + 1).padStart(2, '0')}`,
        project_id: 'project-1',
      })),
      archivedSessions: [],
      activeSessionId: null,
      isLoading: false,
      isArchivedLoading: false,
      error: null,
      unreadSessions: new Set<string>(),
    });

    renderSessionList();

    expect(screen.getByText('Project Session 01')).toBeTruthy();
    expect(screen.getByText('Project Session 05')).toBeTruthy();
    expect(screen.queryByText('Project Session 06')).toBeNull();
    expect(screen.getByRole('button', { name: '展开显示项目 codeMUX 的更多对话' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '折叠显示项目 codeMUX 的对话' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '展开显示项目 codeMUX 的更多对话' }));

    expect(screen.getByText('Project Session 15')).toBeTruthy();
    expect(screen.queryByText('Project Session 16')).toBeNull();
    expect(screen.getByRole('button', { name: '展开显示项目 codeMUX 的更多对话' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '折叠显示项目 codeMUX 的对话' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '展开显示项目 codeMUX 的更多对话' }));

    expect(screen.getByText('Project Session 16')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '展开显示项目 codeMUX 的更多对话' })).toBeNull();
    expect(screen.getByRole('button', { name: '折叠显示项目 codeMUX 的对话' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '折叠显示项目 codeMUX 的对话' }));

    expect(screen.getByText('Project Session 05')).toBeTruthy();
    expect(screen.queryByText('Project Session 06')).toBeNull();
  });

  it('collapses and expands the entire conversations section from its header', () => {
    useSessionStore.setState({
      sessions: [makeSession({ id: 'session-active', title: 'Active Session' })],
      archivedSessions: [],
      activeSessionId: null,
      isLoading: false,
      isArchivedLoading: false,
      error: null,
      unreadSessions: new Set<string>(),
    });

    renderSessionList();

    expect(screen.getByText('Active Session')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'toggle-conversations-section' }));

    expect(screen.queryByText('Active Session')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'toggle-conversations-section' }));

    expect(screen.getByText('Active Session')).toBeTruthy();
  });

  it('starts a project-less conversation from the conversations header shortcut', () => {
    // 分区标题右侧的快捷入口与顶部「新对话」是同一条路径：不关联任何项目。
    useSessionStore.setState({
      sessions: [makeSession({ id: 'session-active', title: 'Active Session' })],
      archivedSessions: [],
      activeSessionId: null,
      isLoading: false,
      isArchivedLoading: false,
      error: null,
      unreadSessions: new Set<string>(),
    });

    renderSessionList();

    fireEvent.click(screen.getByRole('button', { name: '新建对话' }));

    expect(defaultProps.onNewSession).toHaveBeenCalledTimes(1);
    expect(defaultProps.onNewSessionInProject).not.toHaveBeenCalled();
  });

  it('keeps the conversations section visible with an empty hint when only projects exist', async () => {
    // 回归用例：此前整个「对话」分区在无未分组会话时整块消失，分区会随会话状态
    // 忽隐忽现；应像项目分组一样展开并展示「暂无对话」。
    useSessionStore.setState({
      sessions: [makeSession({ id: 'session-in-project', title: 'Project Session', project_id: 'project-1' })],
      archivedSessions: [],
      activeSessionId: null,
      isLoading: false,
      isArchivedLoading: false,
      error: null,
      hasLoadedOnce: true,
      unreadSessions: new Set<string>(),
    });
    useProjectStore.setState({
      projects: [makeProject({ id: 'project-1', name: 'codeMUX' })],
      hasLoadedOnce: true,
    });

    renderSessionList();

    // 分区标题还在（不再是整块消失），且展开时给出「暂无对话」提示。
    expect(screen.getByRole('button', { name: 'toggle-conversations-section' })).toBeTruthy();
    await waitFor(() => expect(screen.getByText('暂无对话')).toBeTruthy());
  });

  it('retries daemon connection from the sidebar alert', async () => {
    getDaemonStartupErrorMock.mockReturnValue('连接失败');
    useSessionStore.setState({
      isLoading: false,
      fetchSessions: vi.fn(async () => {}),
      fetchArchivedSessions: vi.fn(async () => {}),
    });
    useProjectStore.setState({
      fetchProjects: vi.fn(async () => {}),
    });

    renderSessionList();

    expect(screen.getByText('连接失败')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重试连接 Daemon' }));

    expect(vi.mocked(daemonFacade.resetClient)).toHaveBeenCalled();
    expect(initDaemonClientMock).toHaveBeenCalled();
  });

  it('renders a skeleton instead of the empty state before the first list arrives', async () => {
    // 回归用例：首屏「还没加载」被当成「确实没有会话」，会先闪一下空态再换成列表。
    let resolveSessions: (sessions: Session[]) => void = () => {};
    vi.mocked(daemonFacade.session.list).mockImplementation(() => new Promise((resolve) => {
      resolveSessions = resolve;
    }));
    useSessionStore.setState({ sessions: [], hasLoadedOnce: false });
    useProjectStore.setState({ projects: [], hasLoadedOnce: false });

    renderSessionList();

    expect(screen.queryByText('暂无对话')).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('正在加载会话列表');

    await act(async () => {
      resolveSessions([makeSession({ id: 'session-loaded', title: 'Loaded Session' })]);
    });

    expect(screen.getByText('Loaded Session')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('shows the empty state once the first load settled with no sessions', async () => {
    useSessionStore.setState({ sessions: [], hasLoadedOnce: true });
    useProjectStore.setState({ projects: [], hasLoadedOnce: true });

    renderSessionList();

    expect(screen.getByText('暂无对话')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('leaves the skeleton when the first load fails so the alert can take over', async () => {
    vi.mocked(daemonFacade.session.list).mockImplementation(() => Promise.reject(new Error('daemon down')));
    vi.mocked(daemonFacade.project.list).mockImplementation(() => Promise.reject(new Error('daemon down')));
    useSessionStore.setState({ sessions: [], hasLoadedOnce: false });
    useProjectStore.setState({ projects: [], hasLoadedOnce: false });

    renderSessionList();

    expect(screen.getByRole('status')).toBeTruthy();

    await act(async () => {
      await Promise.resolve();
    });

    // 失败也必须结束「首屏加载中」，否则骨架屏会永远停住。
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByRole('alert')).toBeTruthy();
  });
});
