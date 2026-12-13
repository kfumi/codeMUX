import type { ReactNode } from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { DndContext, PointerSensor, closestCenter, useSensor, useSensors } from '@dnd-kit/core';
import type { DragEndEvent } from '@dnd-kit/core';
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { ChevronRight, ListChevronsDownUp, ListChevronsUpDown, MessageSquarePlus, Plus } from 'lucide-react';

import type { Project } from '../../types/project';
import { getProjectRootPaths } from '../../lib/projectRoot';
import { getDaemonStartupError, initDaemonClient } from '../../lib/daemon-bootstrap';
import { daemonFacade } from '../../lib/facades/daemon-facade';
import { useCompanionStatus } from '../../hooks/useCompanionStatus';
import { useHostCapabilities } from '../../hooks/useHostCapabilities';
import { useIsNarrowViewport } from '../../hooks/useIsNarrowViewport';
import { useSessionStore } from '../../stores/sessionStore';
import { useProjectStore } from '../../stores/projectStore';
import { useSidebarExpansionStore } from '../../stores/sidebarExpansionStore';
import { buildSidebarProjection } from '../../lib/sidebarProjection';
import { ImportSessionsDialog } from '../layout/ImportSessionsDialog';
import { ProjectGroup } from './ProjectGroup';
import { moveProjectToIndex, reorderFromDragEnd } from './projectReorder';
import { RecentSessionsView } from './RecentSessionsView';
import { SessionItem } from './SessionItem';
import type { SidebarView } from '../../stores/sidebarViewStore';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import { Button } from '../ui/button';
import { cn } from '../../lib/utils';

interface SessionListProps {
  onNewSessionInProject: (projectId: string) => void;
  /** 新建一条不关联项目的对话 —— 与侧栏顶部「新对话」按钮同一条路径。 */
  onNewSession: () => void;
  onOpenProjectFiles?: (project: import('../../types/project').Project) => void;
  onAddProject: () => void;
  onSelectSession: (sessionId: string, projectId: string | null) => void;
  /** 当前列表视图；缺省为按项目。 */
  view?: SidebarView;
}

/**
 * 首屏骨架：会话/项目的首帧数据还没回来时占位。
 *
 * 为什么不用空态占位：空态是一块 `py-16` 的居中提示块,数据回来后被真实列表
 * 顶掉 —— 侧边栏整块从「居中大块」跳成「顶对齐行列表」,视觉上就是一次闪烁。
 * 骨架行的行高、图标位、右侧时间位都对着 SessionItem 摆,替换时几乎不跳。
 * 纯静态色块(无扫光):扫光是装饰性循环动画,项目动效规范不允许。
 */
function SessionListSkeleton() {
  return (
    <div aria-hidden="true" className="space-y-1">
      <div className="h-4 w-14 rounded-sm bg-[hsl(var(--sidebar-muted))]" />
      {(['w-[68%]', 'w-[52%]', 'w-[60%]'] as const).map((width, index) => (
        <div key={index} className="flex h-6 items-center gap-2.5 rounded-md px-1.5">
          <span className="h-4 w-4 shrink-0 rounded-full bg-[hsl(var(--sidebar-muted))]" />
          <span className={`h-3 min-w-0 flex-1 rounded-sm bg-[hsl(var(--sidebar-muted))] ${width}`} />
          <span className="h-3 w-9 shrink-0 rounded-sm bg-[hsl(var(--sidebar-muted))]" />
        </div>
      ))}
    </div>
  );
}

function SectionHeader({
  title,
  expanded,
  toggleLabel,
  onToggle,
  actions,
}: {
  title: string;
  expanded: boolean;
  toggleLabel: string;
  onToggle: () => void;
  actions?: ReactNode;
}) {

  const isNarrow = useIsNarrowViewport();

  return (
    // 标题左缘对齐**项目行的图标列**（侧栏内 18px）：外层不再留 `pl-2`，
    // 只靠按钮自身的 `pl-2.5`。此前多垫了 8px，标题比下面的项目图标靠右一格，
    // 读起来像「标题是缩进过的子项」。
    <div className="group flex h-7 items-center gap-1">
      <button
        type="button"
        aria-label={toggleLabel}
        aria-expanded={expanded}
        onClick={onToggle}
        className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md pl-2.5 pr-1 text-left transition-colors hover:text-[hsl(var(--sidebar-fg))]"
      >
        {/* 分区标题是「目录」而不是「内容」：比会话标题浅一档，让眼睛先落在
            条目上。此前用满墨色，比会话标题还重，读起来像标题才是主体
            （参考 ZCode 的 text-foreground-subtlest 分法）。 */}
        <span className="min-w-0 truncate text-sm font-medium text-[hsl(var(--sidebar-fg-tertiary))]">
          {title}
        </span>
        {/* 展开/收起箭头跟在标题右侧,悬停该行才出现;窄屏(触摸)没有 hover,常显。
            默认折起时朝右、展开后朝下 —— 与 ZCode 的 purpose section 同一套。 */}
        <ChevronRight
          className={cn(
            'h-3.5 w-3.5 shrink-0 text-[hsl(var(--sidebar-fg-tertiary))] transition-all duration-normal',
            isNarrow ? 'opacity-100' : 'opacity-0 group-hover:opacity-100',
            expanded && 'rotate-90',
          )}
        />
      </button>
      {actions ? (
        <div
          className={cn(
            'flex shrink-0 items-center gap-0.5 transition-opacity duration-fast',
            // 分区操作按钮跟展开箭头一致：宽屏悬停（或键盘聚焦）才出现，窄屏触摸常显。
            //
            // 焦点这一档必须用 `focus-visible` 而不是 `focus-within`：鼠标点完按钮后
            // 按钮仍持有焦点，`focus-within` 会让整簇操作赖着不走 —— 用户看到的就是
            // 「点了新建对话，按钮不消失」。`focus-visible` 只在键盘导航时成立，
            // 鼠标点完随指针离开一起淡出，键盘用户依然能 Tab 出来。
            isNarrow
              ? 'opacity-100'
              : 'pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-has-focus-visible:pointer-events-auto group-has-focus-visible:opacity-100',
          )}
        >
          {actions}
        </div>
      ) : null}
    </div>
  );
}

export function SessionList({
  onNewSessionInProject,
  onNewSession,
  onOpenProjectFiles = () => {},
  onAddProject,
  onSelectSession,
  view = 'projects',
}: SessionListProps) {
  // 工单 02:添加项目依赖壳的原生目录选择框,浏览器/移动形态隐藏入口而不是
  // 让用户点到一个必然报错的按钮。
  const hostCapabilities = useHostCapabilities();
  const canPickDirectory = hostCapabilities.has('dialog.directory');
  // 移动端以点击和纵向滚动为主；整行拖拽会禁用触摸滚动，也容易与轻扫冲突。
  const canReorderProjects = hostCapabilities.form !== 'mobile';
  const sessions = useSessionStore((state) => state.sessions);
  const archivedSessions = useSessionStore((state) => state.archivedSessions);
  const activeSessionId = useSessionStore((state) => state.activeSessionId);
  const sessionError = useSessionStore((state) => state.error);
  const isLoading = useSessionStore((state) => state.isLoading);
  const sessionsLoaded = useSessionStore((state) => state.hasLoadedOnce);
  const fetchSessions = useSessionStore((state) => state.fetchSessions);
  const fetchArchivedSessions = useSessionStore((state) => state.fetchArchivedSessions);
  const archiveSession = useSessionStore((state) => state.archiveSession);
  const setSessionPinned = useSessionStore((state) => state.setSessionPinned);
  const deleteSession = useSessionStore((state) => state.deleteSession);
  const updateSessionTitle = useSessionStore((state) => state.updateSessionTitle);
  const projects = useProjectStore((state) => state.projects);
  const activeProjectId = useProjectStore((state) => state.activeProjectId);
  const projectsLoaded = useProjectStore((state) => state.hasLoadedOnce);
  const fetchProjects = useProjectStore((state) => state.fetchProjects);
  const deleteProject = useProjectStore((state) => state.deleteProject);
  const reorderProjects = useProjectStore((state) => state.reorderProjects);
  const pinnedExpanded = useSidebarExpansionStore((state) => state.pinnedExpanded);
  const projectsExpanded = useSidebarExpansionStore((state) => state.projectsExpanded);
  const conversationsExpanded = useSidebarExpansionStore((state) => state.conversationsExpanded);
  const collapsedProjects = useSidebarExpansionStore((state) => state.collapsedProjects);
  const visibleSessionLimits = useSidebarExpansionStore((state) => state.visibleSessionLimits);
  const toggleSection = useSidebarExpansionStore((state) => state.toggleSection);
  const setSectionExpanded = useSidebarExpansionStore((state) => state.setSectionExpanded);
  const setAllProjectsExpanded = useSidebarExpansionStore((state) => state.setAllProjectsExpanded);
  const toggleProject = useSidebarExpansionStore((state) => state.toggleProject);
  const showMoreProjectSessions = useSidebarExpansionStore((state) => state.showMoreProjectSessions);
  const collapseProjectSessions = useSidebarExpansionStore((state) => state.collapseProjectSessions);
  const { status: companionStatus } = useCompanionStatus({ pollIntervalMs: 15_000, polling: true });
  const [importProject, setImportProject] = useState<Project | null>(null);

  useEffect(() => {
    fetchSessions();
    fetchArchivedSessions();
    fetchProjects();
  }, [fetchSessions, fetchArchivedSessions, fetchProjects]);

  const projection = useMemo(
    () => buildSidebarProjection(sessions, archivedSessions, projects, {
      pinnedExpanded,
      projectsExpanded,
      conversationsExpanded,
      collapsedProjects,
      visibleSessionLimits,
    }),
    [
      sessions,
      archivedSessions,
      projects,
      pinnedExpanded,
      projectsExpanded,
      conversationsExpanded,
      collapsedProjects,
      visibleSessionLimits,
    ],
  );
  const {
    pinnedSessions,
    ungroupedSessions,
    projects: projectSections,
    sections: sidebarSections,
    allProjectsExpanded,
  } = projection;

  // 项目拖拽排序：ids 顺序即 daemon 返回顺序，拖拽只提交一次完整顺序。
  const projectOrder = useMemo(() => projects.map((project) => project.id), [projects]);
  const handleReorderProjects = useCallback((ids: string[]) => {
    void reorderProjects(ids).catch(() => {
      // store 已回滚并重新拉取；这里只避免未处理的 rejection。
    });
  }, [reorderProjects]);
  const handleProjectDragEnd = useCallback((event: DragEndEvent) => {
    const next = reorderFromDragEnd(projectOrder, String(event.active.id), event.over ? String(event.over.id) : null);
    if (next !== projectOrder) handleReorderProjects(next);
  }, [handleReorderProjects, projectOrder]);
  const handleMoveProject = useCallback((projectId: string, direction: -1 | 1) => {
    const from = projectOrder.indexOf(projectId);
    const next = moveProjectToIndex(projectOrder, projectId, from + direction);
    if (next !== projectOrder) handleReorderProjects(next);
  }, [handleReorderProjects, projectOrder]);
  // 与参考实现一致：移动 6px 才进入拖拽，未移动的按下仍然是点击。
  const projectSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
  );

  const daemonIssue = useMemo(() => {
    const startupError = getDaemonStartupError();
    if (startupError) return startupError;
    if (companionStatus?.daemonError) return companionStatus.daemonError;
    if (companionStatus && !companionStatus.daemonReady) {
      return '本机 Daemon 未就绪，请稍后重试或重启应用。';
    }
    return sessionError;
  }, [companionStatus, sessionError]);

  const showDaemonIssue = Boolean(daemonIssue) && !isLoading;
  // 首帧三个来源(会话/归档/项目)都还没落定 —— 此时「空列表」只是「还没加载」,
  // 不能当空态渲染,否则先闪一下「暂无对话」再换成真实列表。
  // 任一来源失败即算加载结束(见 store 的 hasLoadedOnce),不会卡在骨架屏。
  const showInitialSkeleton = !sessionsLoaded && !projectsLoaded && !showDaemonIssue;
  const showEmptyState = sessions.length === 0 && projects.length === 0
    && !showDaemonIssue && !showInitialSkeleton;

  const toggleProjectsExpanded = useCallback(
    () => toggleSection('projectsExpanded'),
    [toggleSection],
  );

  // 「展开全部项目」在还有项目收起时出现；全部展开后按钮翻成「收起全部项目」。
  const allProjectsToggleLabel = allProjectsExpanded ? '收起全部项目' : '展开全部项目';

  const toggleAllProjectsExpanded = useCallback(() => {
    const nextExpanded = !allProjectsExpanded;
    setAllProjectsExpanded(nextExpanded, projectOrder);
    // 分区本身收着时，展开全部项目若只改组状态用户什么也看不到。
    if (nextExpanded && !projectsExpanded) {
      setSectionExpanded('projectsExpanded', true);
    }
  }, [allProjectsExpanded, projectOrder, projectsExpanded, setAllProjectsExpanded, setSectionExpanded]);

  const togglePinnedExpanded = useCallback(
    () => toggleSection('pinnedExpanded'),
    [toggleSection],
  );

  const toggleConversationsExpanded = useCallback(
    () => toggleSection('conversationsExpanded'),
    [toggleSection],
  );

  const handleOpenImportSessions = useCallback((project: Project) => {
    setImportProject(project);
  }, []);

  const handleImportDialogOpenChange = useCallback((open: boolean) => {
    if (!open) {
      setImportProject(null);
    }
  }, []);

  const handleRetryDaemon = useCallback(async () => {
    daemonFacade.resetClient();
    await initDaemonClient();
    await fetchSessions();
  }, [fetchSessions]);

  return (
    // 分区之间用 12px 呼吸（ZCode 的 `gap-3`），分区内部 2px。此前整列统一
    // `space-y-1`，项目与会话挤在一起，读不出「这是三个分区」。
    <div className="space-y-3 stagger-children" aria-busy={showInitialSkeleton || undefined}>
      {showInitialSkeleton && (
        <>
          <span className="sr-only" role="status">正在加载会话列表…</span>
          <SessionListSkeleton />
        </>
      )}
      {showDaemonIssue && (
        <div
          role="alert"
          className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-ui-caption leading-relaxed text-destructive"
        >
          <p>{daemonIssue}</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="mt-2"
            onClick={() => void handleRetryDaemon()}
          >
            重试连接 Daemon
          </Button>
        </div>
      )}
      {view === 'recent' && !showInitialSkeleton && !showDaemonIssue && (
        <RecentSessionsView
          sessions={sessions}
          activeSessionId={activeSessionId}
          onSelectSession={(sessionId) => {
            const session = sessions.find((entry) => entry.id === sessionId);
            onSelectSession(sessionId, session?.project_id ?? null);
          }}
          onToggleSessionPinned={(sessionId, pinned) => void setSessionPinned(sessionId, pinned)}
          onArchiveSession={archiveSession}
          onDeleteSession={(sessionId, options) => void deleteSession(sessionId, options)}
          onRenameSession={(sessionId, title) => updateSessionTitle(sessionId, title, { titleLocked: true })}
        />
      )}

      {view === 'projects' && pinnedSessions.length > 0 && (
        <div className="space-y-0.5">
          <SectionHeader
            title="置顶"
            expanded={sidebarSections.pinnedExpanded}
            toggleLabel="toggle-pinned-section"
            onToggle={togglePinnedExpanded}
          />
          {sidebarSections.pinnedExpanded && (
            // 与 ProjectGroup 的会话区同款 `pl-2` 缩进：置顶、项目下、对话三处
            // 的会话图标落在同一垂直列上（分区标题仍在原列，不跟随缩进）。
            <div className="space-y-0.5 pl-2">
              {pinnedSessions.map((session) => (
                <SessionItem
                  key={session.id}
                  session={session}
                  isActive={session.id === activeSessionId}
                  onClick={() => {
                    onSelectSession(session.id, session.project_id ?? null);
                  }}
                  onTogglePinned={(pinned) => void setSessionPinned(session.id, pinned)}
                  onArchive={() => archiveSession(session.id)}
                  onDelete={(options) => void deleteSession(session.id, options)}
                  onRename={(title) => updateSessionTitle(session.id, title, { titleLocked: true })}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {view === 'projects' && projects.length > 0 && (
        <div>
          <SectionHeader
            title="项目"
            expanded={sidebarSections.projectsExpanded}
            toggleLabel="toggle-projects-section"
            onToggle={toggleProjectsExpanded}
            actions={(
              <>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label={allProjectsToggleLabel}
                      className="rounded-md p-1 text-[hsl(var(--sidebar-fg-tertiary))] transition-colors hover:bg-[hsl(var(--sidebar-muted))] hover:text-[hsl(var(--sidebar-fg))]"
                      onClick={toggleAllProjectsExpanded}
                    >
                      {allProjectsExpanded
                        ? <ListChevronsDownUp className="h-3.5 w-3.5" />
                        : <ListChevronsUpDown className="h-3.5 w-3.5" />}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="right"><p>{allProjectsToggleLabel}</p></TooltipContent>
                </Tooltip>
                {canPickDirectory ? (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        aria-label="添加项目"
                        className="rounded-md p-1 text-[hsl(var(--sidebar-fg-tertiary))] transition-colors hover:bg-[hsl(var(--sidebar-muted))] hover:text-[hsl(var(--sidebar-fg))]"
                        onClick={onAddProject}
                      >
                        <Plus className="h-3.5 w-3.5" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="right"><p>添加项目</p></TooltipContent>
                  </Tooltip>
                ) : null}
              </>
            )}
          />

          {sidebarSections.projectsExpanded && (
            <DndContext
              sensors={projectSensors}
              collisionDetection={closestCenter}
              onDragEnd={handleProjectDragEnd}
            >
              <SortableContext items={projectOrder} strategy={verticalListSortingStrategy}>
                {/* 项目行本身在 `ProjectGroup` 里已经是 `pl-2.5`，容器不再额外留白 ——
                    分区标题、项目图标、会话图标三者的左缘因此能落在同一套列上。 */}
                <div className="space-y-0.5">
                  {projectSections.map((section) => (
                    <ProjectGroup
                      key={section.project.id}
                      project={section.project}
                      section={section}
                      activeSessionId={activeSessionId}
                      isActiveProject={section.project.id === activeProjectId}
                      onToggleExpanded={() => toggleProject(section.project.id)}
                      onShowMoreSessions={() =>
                        showMoreProjectSessions(section.project.id, section.totalSessions)}
                      onCollapseSessions={() => collapseProjectSessions(section.project.id)}
                      onSelectSession={(id) => {
                        onSelectSession(id, section.project.id);
                      }}
                      onArchiveSession={archiveSession}
                      onToggleSessionPinned={(sessionId, pinned) => void setSessionPinned(sessionId, pinned)}
                      onDeleteSession={(sessionId, options) => void deleteSession(sessionId, options)}
                      onRenameSession={(sessionId, title) => updateSessionTitle(sessionId, title, { titleLocked: true })}
                      onNewSessionInProject={onNewSessionInProject}
                      onOpenProjectFiles={onOpenProjectFiles}
                      onOpenImportSessions={handleOpenImportSessions}
                      onDeleteProject={deleteProject}
                      dragEnabled={canReorderProjects}
                      onMoveProject={handleMoveProject}
                    />
                  ))}
                </div>
              </SortableContext>
            </DndContext>
          )}
        </div>
      )}

      {/* 「对话」分区恒定渲染，与「项目」一致：分区本身是目录结构的一部分，
          没有条目时展示「暂无对话」，而不是整块消失 —— 后者会让分区在不同会话
          状态下忽隐忽现，读起来像布局在抖。项目分组内部也是同样的处理
          （见 ProjectGroup 的 `section.sessions.length === 0`）。

          但只有「列表已落定且确实为空」才展示分区：首屏加载中显示骨架屏、
          全新空工作区显示下面的大空态块、daemon 异常显示告警 —— 这三种都不是
          「没有对话」，再叠一行「暂无对话」会误导用户。 */}
      {view === 'projects' && !showEmptyState && !showInitialSkeleton && !showDaemonIssue && (
      <div className="space-y-0.5">
        <SectionHeader
          title="对话"
          expanded={sidebarSections.conversationsExpanded}
          toggleLabel="toggle-conversations-section"
          onToggle={toggleConversationsExpanded}
          actions={(
            // 与项目行那个「在此项目中创建对话」同一套交互，只是这条不关联项目，
            // 等价于顶部的「新对话」。悬停或键盘聚焦时才出现（见 SectionHeader）。
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-label="新建对话"
                  className="rounded-md p-1 text-[hsl(var(--sidebar-fg-tertiary))] transition-all duration-normal hover:bg-[hsl(var(--sidebar-glow)/0.06)] hover:text-[hsl(var(--sidebar-glow))]"
                  onClick={onNewSession}
                >
                  <MessageSquarePlus className="h-3.5 w-3.5" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="right"><p>新建对话</p></TooltipContent>
            </Tooltip>
          )}
        />
        {sidebarSections.conversationsExpanded && (
          // 与 ProjectGroup 的会话区同款 `pl-2` 缩进：未分组对话与置顶、
          // 项目下的会话图标对齐；空态提示也随之与项目分组内部一致。
          <div className="space-y-0.5 pl-2">
            {ungroupedSessions.length === 0 ? (
              <p className="px-2.5 py-1 text-ui-compact text-[hsl(var(--sidebar-fg-tertiary))]">
                暂无对话
              </p>
            ) : (
              ungroupedSessions.map((session) => (
                <SessionItem
                  key={session.id}
                  session={session}
                  isActive={session.id === activeSessionId}
                  onClick={() => {
                    onSelectSession(session.id, null);
                  }}
                  onTogglePinned={(pinned) => void setSessionPinned(session.id, pinned)}
                  onArchive={() => archiveSession(session.id)}
                  onDelete={(options) => void deleteSession(session.id, options)}
                  onRename={(title) => updateSessionTitle(session.id, title, { titleLocked: true })}
                />
              ))
            )}
          </div>
        )}
      </div>
      )}

      {view === 'projects' && showEmptyState && (
        <div className="flex flex-col items-center justify-center py-16 text-center">
          <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-2xl border border-[hsl(var(--sidebar-border))] bg-[hsl(var(--sidebar-accent))]/18 text-[hsl(var(--sidebar-accent))]">
            <MessageSquarePlus className="h-4 w-4" />
          </div>
          <p className="text-ui-compact leading-relaxed text-[hsl(var(--sidebar-fg))]/70">
            暂无对话
            <br />
            <span className="text-ui-caption">点击上方新建</span>
          </p>
          {canPickDirectory && (
            <button
              type="button"
              onClick={onAddProject}
              className="mt-4 flex items-center gap-2 rounded-lg border border-[hsl(var(--sidebar-border))]/60 bg-[hsl(var(--sidebar-bg))]/70 px-3 py-1.5 text-ui-compact text-[hsl(var(--sidebar-fg))]/70 transition-colors duration-fast hover:bg-[hsl(var(--sidebar-muted))]/86 hover:text-[hsl(var(--sidebar-fg))]"
            >
              <Plus className="h-3.5 w-3.5" />
              添加项目
            </button>
          )}
        </div>
      )}

      {view === 'projects' && canPickDirectory && projects.length === 0 && sessions.length > 0 && (
        <button
          type="button"
          onClick={onAddProject}
          className="mt-1 flex w-full items-center gap-2.5 rounded-lg border border-[hsl(var(--sidebar-border))]/60 bg-[hsl(var(--sidebar-bg))]/70 px-2.5 py-1.75 text-ui-compact text-[hsl(var(--sidebar-fg))]/70 transition-colors duration-fast hover:bg-[hsl(var(--sidebar-muted))]/86 hover:text-[hsl(var(--sidebar-fg))]"
        >
          <Plus className="h-3.5 w-3.5" />
          添加项目
        </button>
      )}
      {importProject && (
        <ImportSessionsDialog
          open
          onOpenChange={handleImportDialogOpenChange}
          projectId={importProject.id}
          projectRoots={getProjectRootPaths(importProject)}
          projectName={importProject.name}
        />
      )}
    </div>
  );
}
