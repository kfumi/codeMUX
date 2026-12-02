import { ListTodo, MessageSquarePlus, Search, Settings, Smartphone, Timer } from 'lucide-react';
import { useEffect, useState } from 'react';

import { useShortcutAriaKeyshortcuts, useShortcutHint } from '../../hooks/useShortcutHint';
import { useChatSearchStore } from '../../stores/chatSearchStore';
import { useProjectStore } from '../../stores/projectStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { selectAttentionCount, useWorkTaskStore } from '../../stores/workTaskStore';
import type { Project } from '../../types/project';
import { cn } from '../../lib/utils';
import { ProjectCreateDialog } from '../session/ProjectCreateDialog';
import { SessionList } from '../session/SessionList';
import { ChatSearchDialog } from './ChatSearchDialog';
import { ProjectExplorer } from '../workspace/ProjectExplorer';
import { CompanionDialog } from '../companion/CompanionDialog';
import { useCompanionStatus } from '../../hooks/useCompanionStatus';
import { useHostCapabilities } from '../../hooks/useHostCapabilities';
import { getCompanionVisualState, companionVisualStateLabel } from '../../lib/companion';
import { Tooltip, TooltipContent, TooltipHint, TooltipTrigger } from '../ui/tooltip';

interface SidebarProps {
  onNewSession: () => void;
  onNewSessionInProject: (projectId: string) => void;
  onSelectSession: (sessionId: string, projectId: string | null) => void;
  onOpenSettings: () => void;
  onOpenAutomation: () => void;
  onOpenTodoBoard: () => void;
}

/**
 * 侧栏 —— 左侧一整条，承载**全部**入口。
 *
 * 顶部依次是：新对话 / 搜索（带键位提示）、自动化、待办任务；
 * 中部是项目/会话两级树；页脚是 Proxy 状态、移动伴侣、设置。
 *
 * 这四项全局入口（自动化 / 待办 / 设置 / Proxy+伴侣）曾经被提到最左侧的图标轨
 * （`NavRail`），现在随外壳回退重新收进侧栏 —— 它们是「顶层导航」，和会话树一起
 * 长在同一条常驻侧栏里，不再需要一条 56px 的轨去承载。
 */
export function Sidebar({
  onNewSession,
  onNewSessionInProject,
  onSelectSession,
  onOpenSettings,
  onOpenAutomation,
  onOpenTodoBoard,
}: SidebarProps) {
  const fetchProjects = useProjectStore((state) => state.fetchProjects);
  const attentionCount = useWorkTaskStore((state) => selectAttentionCount(state.tasks));
  const chatSearchOpen = useChatSearchStore((state) => state.isOpen);
  const setChatSearchOpen = useChatSearchStore((state) => state.setOpen);
  // 搜索框挂在侧边栏里：切到设置页时侧边栏被替换、搜索框随之卸载，
  // 但开合状态在 store 里；不在这里收掉，回到会话视图会凭空弹出搜索框。
  useEffect(() => () => useChatSearchStore.getState().close(), []);

  // 搜索是「搜索聊天或运行命令」的唯一入口，键位直接显示在按钮上
  const searchShortcutHint = useShortcutHint('openSearch');
  const newSessionHint = useShortcutHint('newSession');
  const newSessionAria = useShortcutAriaKeyshortcuts('newSession');
  const searchAria = useShortcutAriaKeyshortcuts('openSearch');
  const settingsHint = useShortcutHint('openSettings');
  const settingsAria = useShortcutAriaKeyshortcuts('openSettings');
  const [explorerProject, setExplorerProject] = useState<Project | null>(null);
  const [createProjectOpen, setCreateProjectOpen] = useState(false);

  useEffect(() => {
    fetchProjects();
  }, [fetchProjects]);

  // 侧边栏徽章数据：挂载时拉一次待办任务，之后靠事件桥/看板轮询刷新。
  useEffect(() => {
    void useWorkTaskStore.getState().fetchTasks();
  }, []);

  const handleAddProject = () => {
    setCreateProjectOpen(true);
  };

  if (explorerProject) {
    return (
      <ProjectExplorer
        project={explorerProject}
        onBack={() => setExplorerProject(null)}
      />
    );
  }

  return (
    <div className="flex h-full flex-col">
      {/* pt-11 给侧栏左上角那条浮动控制条（收起/后退/前进/更新入口）让位。
          导航行度量对齐 ZCode 的 `ProjectSidebarNavigation`：容器 `px-2 py-3`、
          行 `h-8 rounded-lg`，行内只有 hover 底色、不再带一圈描边 —— 描边让四条
          按钮读成四个盒子，ZCode 里它们是四行轻量导航。 */}
      <div className="flex flex-col gap-1 px-2 pb-2 pt-11">
        <button
          type="button"
          onClick={onNewSession}
          aria-keyshortcuts={newSessionAria ?? undefined}
          className="group flex h-8 w-full items-center gap-2 rounded-lg pl-2.5 pr-2 text-sm text-[hsl(var(--sidebar-fg))] transition-colors duration-fast hover:bg-[hsl(var(--sidebar-muted))] hover:text-[hsl(var(--sidebar-fg))]"
        >
          <MessageSquarePlus className="h-4 w-4 shrink-0" />
          <span className="flex-1 truncate text-left">新对话</span>
          {newSessionHint && (
            <span className="shrink-0 text-ui-caption text-[hsl(var(--sidebar-fg-tertiary))] opacity-0 transition-opacity duration-fast group-hover:opacity-100 group-focus-visible:opacity-100">
              {newSessionHint}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => setChatSearchOpen(true)}
          aria-keyshortcuts={searchAria ?? undefined}
          className="group flex h-8 w-full items-center gap-2 rounded-lg pl-2.5 pr-2 text-sm text-[hsl(var(--sidebar-fg))] transition-colors duration-fast hover:bg-[hsl(var(--sidebar-muted))] hover:text-[hsl(var(--sidebar-fg))]"
        >
          <Search className="h-4 w-4 shrink-0" />
          <span className="flex-1 truncate text-left">搜索</span>
          {searchShortcutHint && (
            <span className="shrink-0 text-ui-caption text-[hsl(var(--sidebar-fg-tertiary))] opacity-0 transition-opacity duration-fast group-hover:opacity-100 group-focus-visible:opacity-100">
              {searchShortcutHint}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={onOpenAutomation}
          className="flex h-8 w-full items-center gap-2 rounded-lg pl-2.5 pr-2 text-sm text-[hsl(var(--sidebar-fg))] transition-colors duration-fast hover:bg-[hsl(var(--sidebar-muted))] hover:text-[hsl(var(--sidebar-fg))]"
        >
          <Timer className="h-4 w-4 shrink-0" />
          <span className="flex-1 truncate text-left">自动化</span>
        </button>

        <button
          type="button"
          onClick={onOpenTodoBoard}
          className="flex h-8 w-full items-center gap-2 rounded-lg pl-2.5 pr-2 text-sm text-[hsl(var(--sidebar-fg))] transition-colors duration-fast hover:bg-[hsl(var(--sidebar-muted))] hover:text-[hsl(var(--sidebar-fg))]"
        >
          <ListTodo className="h-4 w-4 shrink-0" />
          <span className="flex-1 truncate text-left">待办任务</span>
          {attentionCount > 0 && (
            <span className="flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-destructive px-1 text-destructive-foreground text-ui-caption font-medium">
              {attentionCount > 99 ? '99+' : attentionCount}
            </span>
          )}
        </button>
      </div>

      {/* 会话列表区与顶部导航之间用一条半透明分隔线 + 12px 间距分开 ——
          对齐 ZCode 的 `border-t border-border/50 pt-3`。 */}
      <div className="flex min-h-0 flex-1 flex-col border-t border-[hsl(var(--sidebar-border))]/50 pt-3">
        <div className="flex-1 overflow-auto px-2 pb-3 scroll-smooth">
          <SessionList
            onNewSessionInProject={onNewSessionInProject}
            onNewSession={onNewSession}
            onOpenProjectFiles={setExplorerProject}
            onAddProject={handleAddProject}
            onSelectSession={onSelectSession}
          />
        </div>
      </div>

      <div className="flex items-center gap-1 border-t border-[hsl(var(--sidebar-border))]/45 px-2 py-2">
        <ProxyStatus />
        <div className="flex-1" />
        <CompanionButton />
        <TooltipHint content={`打开设置${settingsHint ? ` · ${settingsHint}` : ''}`}>
          <button
            type="button"
            onClick={onOpenSettings}
            aria-keyshortcuts={settingsAria ?? undefined}
            className="flex shrink-0 items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm text-[hsl(var(--sidebar-fg))] transition-colors duration-fast hover:bg-[hsl(var(--sidebar-muted))] hover:text-[hsl(var(--sidebar-fg))] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[hsl(var(--sidebar-bg))]"
          >
            <Settings className="h-3.5 w-3.5" />
            <span>设置</span>
          </button>
        </TooltipHint>
      </div>

      <ChatSearchDialog
        open={chatSearchOpen}
        onOpenChange={setChatSearchOpen}
        onSelectSession={onSelectSession}
      />
      <ProjectCreateDialog open={createProjectOpen} onOpenChange={setCreateProjectOpen} />
    </div>
  );
}

/**
 * 页脚的 Proxy 状态灯：圆点 + 「Proxy :4312」，来源与地址进 tooltip。
 *
 * 只读状态、不是按钮（点它没有去处），但保留 `tabIndex` + `role="status"`，
 * 键盘用户也能聚焦读到 tooltip。
 */
function ProxyStatus() {
  const proxyRunning = useSettingsStore((state) => state.proxyRunning);
  const proxyUrl = useSettingsStore((state) => state.proxyUrl);
  const port = proxyUrl?.match(/:(\d+)$/)?.[1];

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          role="status"
          tabIndex={0}
          aria-label={proxyRunning ? `Proxy 运行中${port ? ` · :${port}` : ''}` : 'Proxy 未运行'}
          className="flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-ui-caption text-[hsl(var(--sidebar-fg))]/70 outline-none focus-visible:ring-1 focus-visible:ring-ring/40"
        >
          <span
            className={cn(
              'inline-block h-1.5 w-1.5 rounded-full',
              proxyRunning ? 'bg-[hsl(var(--success))]' : 'bg-[hsl(var(--sidebar-fg))]/30',
            )}
          />
          <span>{proxyRunning ? `Proxy :${port ?? '...'}` : 'Proxy'}</span>
        </span>
      </TooltipTrigger>
      <TooltipContent side="top">
        <p>
          {proxyRunning ? `由当前 Codex 会话自动运行 (${proxyUrl})` : '由 Codex 档案在会话启动时按需运行'}
        </p>
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * 页脚的移动伴侣入口：图标颜色承担状态（绿 = 已配对 / 琥珀 = 等待或重连 /
 * 次级 = 未启用），文字与状态进 tooltip。
 */
function CompanionButton() {
  // 「移动伴侣」管理本机对外的配对/中继暴露(daemon 只接受回环来源),
  // 浏览器/移动形态没有意义:入口隐藏,也不再轮询状态。
  const canManageCompanion = useHostCapabilities().has('companion.manage');
  const [open, setOpen] = useState(false);
  const controller = useCompanionStatus({ pollIntervalMs: 12_000, polling: canManageCompanion });
  const visualState = getCompanionVisualState(controller.status);

  if (!canManageCompanion) {
    return null;
  }

  const handleOpen = () => {
    setOpen(true);
    if (!controller.status?.enabled && !controller.busy && !controller.loading) {
      void controller.setEnabled(true);
    }
  };

  return (
    <>
      <TooltipHint side="top" content={visualState === 'idle' ? '移动伴侣' : `移动伴侣：${companionVisualStateLabel(visualState)}`}>
        <button
          type="button"
          onClick={handleOpen}
          aria-label="移动伴侣"
          className={cn(
            'flex shrink-0 items-center rounded-md p-2 transition-colors duration-fast hover:bg-[hsl(var(--sidebar-muted))]/78 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[hsl(var(--sidebar-bg))]',
            visualState === 'paired' && 'text-[hsl(var(--success-vivid))]',
            (visualState === 'waiting' || visualState === 'reconnecting') && 'text-[hsl(var(--warning-vivid))]',
            visualState === 'idle' && 'text-[hsl(var(--sidebar-fg))]/66',
          )}
        >
          <Smartphone className="h-4 w-4" />
        </button>
      </TooltipHint>
      <CompanionDialog open={open} onOpenChange={setOpen} controller={controller} />
    </>
  );
}
