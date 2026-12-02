// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Sidebar } from './Sidebar';
import { TooltipProvider } from '../ui/tooltip';

// 平台固定成 win32：断言的键位文案与 aria 键名才与运行机器无关。
vi.mock('../../lib/shortcuts/shortcutPlatform', () => ({
  getShortcutPlatform: () => 'win32',
}));

// 这个文件只关心侧栏里各入口的键位提示与存在性，子面板各自有测试。
vi.mock('../session/SessionList', () => ({ SessionList: () => <div /> }));
vi.mock('../workspace/ProjectExplorer', () => ({ ProjectExplorer: () => <div /> }));
vi.mock('./ChatSearchDialog', () => ({ ChatSearchDialog: () => <div /> }));
vi.mock('../session/ProjectCreateDialog', () => ({ ProjectCreateDialog: () => <div /> }));
vi.mock('../companion/CompanionDialog', () => ({ CompanionDialog: () => <div /> }));
vi.mock('../../hooks/useCompanionStatus', () => ({
  useCompanionStatus: () => ({ status: null, busy: false, loading: false, setEnabled: () => {} }),
}));
vi.mock('../../hooks/useHostCapabilities', () => ({
  useHostCapabilities: () => ({ has: () => true, presentation: { windowControls: false } }),
}));
vi.mock('../../stores/projectStore', () => ({
  useProjectStore: (selector: (state: { fetchProjects: () => void }) => unknown) =>
    selector({ fetchProjects: () => {} }),
}));
vi.mock('../../stores/workTaskStore', () => ({
  useWorkTaskStore: Object.assign(
    (selector: (state: { tasks: unknown[] }) => unknown) => selector({ tasks: [] }),
    { getState: () => ({ fetchTasks: () => {} }) },
  ),
  selectAttentionCount: () => 0,
}));

const noop = () => {};

function renderSidebar() {
  return render(
    <TooltipProvider>
      <Sidebar
        onNewSession={noop}
        onNewSessionInProject={noop}
        onSelectSession={noop}
        onOpenSettings={noop}
        onOpenAutomation={noop}
        onOpenTodoBoard={noop}
      />
    </TooltipProvider>,
  );
}

/** 行按钮：文案 span 所属的那个 button。 */
function rowButton(label: string): HTMLButtonElement {
  const button = screen.getByText(label).closest('button');
  if (!button) throw new Error(`没有找到「${label}」按钮`);
  return button as HTMLButtonElement;
}

describe('Sidebar 的键位提示', () => {
  afterEach(() => {
    cleanup();
  });

  it('新对话把当前键位显示在按钮右侧', () => {
    renderSidebar();

    // 键位必须能被发现：改键后提示跟着变（ADR 0013）。
    expect(rowButton('新对话').textContent).toContain('Ctrl+N');
    // 默认隐藏，鼠标移到那一行才出现（键盘聚焦时也要能看到）。
    const hint = screen.getByText('Ctrl+N');
    expect(hint.className).toContain('opacity-0');
    expect(hint.className).toContain('group-hover:opacity-100');
    expect(hint.className).toContain('group-focus-visible:opacity-100');
  });

  it('搜索收进任务列表标题栏，仍是可访问的图标入口', () => {
    renderSidebar();

    expect(rowButton('新对话').getAttribute('aria-keyshortcuts')).toBe('Control+N');
    // 搜索不再占一整行，而是列表标题栏里的图标按钮。
    const searchButton = screen.getByRole('button', { name: '搜索' });
    expect(searchButton.getAttribute('aria-keyshortcuts')).toBe('Control+K');
    expect(screen.getByTestId('sidebar-view-menu')).toBeTruthy();
  });

  it('顶层导航都在侧栏里：自动化 / 待办任务 / 设置各有一处入口', () => {
    renderSidebar();

    // 外壳回退后不再有最左侧的图标轨，这几项重新长在侧栏里 ——
    // 同一个入口只能出现一次，用户不该看到两个去处。
    expect(rowButton('自动化')).toBeTruthy();
    expect(rowButton('待办任务')).toBeTruthy();
    expect(rowButton('设置')).toBeTruthy();
    for (const label of ['自动化', '待办任务', '设置']) {
      expect(screen.getAllByText(label), label).toHaveLength(1);
    }
  });

  it('页脚左侧是移动伴侣，设置靠右，不再有 Proxy 状态', () => {
    const { container } = renderSidebar();

    const companion = screen.getByRole('button', { name: '移动伴侣' });
    expect(companion.textContent).toContain('移动伴侣');
    expect(rowButton('设置')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
    // 页脚自己一条上边框，把常驻入口与上方的会话树分开。
    expect(container.querySelectorAll('.border-t').length).toBeGreaterThan(0);
  });
});
