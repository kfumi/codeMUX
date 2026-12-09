import { useState } from 'react';
import { shellFacade } from '../../lib/facades/shell-facade';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { ChevronDown, ChevronUp, Download, Folder, FolderOpen, FolderTree, Folders, MessageSquarePlus, MoreHorizontal, Pencil, Trash2 } from 'lucide-react';

import type { Project } from '../../types/project';
import { getPrimaryProjectRoot } from '../../lib/projectRoot';
import { useSessionStore } from '../../stores/sessionStore';
import type { ProjectSidebarSection } from '../../lib/sidebarProjection';
import { useHostCapabilities } from '../../hooks/useHostCapabilities';
import { useIsNarrowViewport } from '../../hooks/useIsNarrowViewport';
import { SessionItem } from './SessionItem';
import { ProjectEditorDialog } from './ProjectEditorDialog';
import { Button } from '../ui/button';
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from '../ui/dropdown-menu';
import { ConfirmDialog } from '../ui/confirm-dialog';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import { FoldersOpenIcon } from '../ui/folders-open-icon';
import { cn } from '../../lib/utils';
import { resolveProjectDropPosition } from './projectReorder';

// 与 --motion-duration-normal 对齐；easing 直接用令牌，避免手写曲线。
const PROJECT_SORT_TRANSITION = { duration: 200, easing: 'var(--motion-ease-standard)' };

interface ProjectGroupProps {
  project: Project;
  /** 由侧栏投影一次算好的项目分组：可见行、计数与展开态。 */
  section: ProjectSidebarSection;
  activeSessionId: string | null;
  isActiveProject: boolean;
  onToggleExpanded: () => void;
  onShowMoreSessions: () => void;
  onCollapseSessions: () => void;
  onSelectSession: (sessionId: string) => void;
  onArchiveSession: (sessionId: string) => void;
  onToggleSessionPinned: (sessionId: string, pinned: boolean) => void;
  onDeleteSession: (sessionId: string, options?: { deleteNative?: boolean }) => void;
  onRenameSession: (sessionId: string, title: string) => void;
  onNewSessionInProject: (projectId: string) => void;
  onOpenProjectFiles: (project: Project) => void;
  onOpenImportSessions: (project: Project) => void;
  onDeleteProject: (projectId: string) => void;
  /** 启用侧栏整行拖拽排序；缺省时不注册 sortable（ProjectGroup 仍可独立复用）。 */
  dragEnabled?: boolean;
  /** 键盘 Alt+↑/↓ 平移项目；由列表层负责计算新顺序。 */
  onMoveProject?: (projectId: string, direction: -1 | 1) => void;
}

export function ProjectGroup({
  project,
  section,
  activeSessionId,
  isActiveProject,
  onToggleExpanded,
  onShowMoreSessions,
  onCollapseSessions,
  onSelectSession,
  onArchiveSession,
  onToggleSessionPinned,
  onDeleteSession,
  onRenameSession,
  onNewSessionInProject,
  onOpenProjectFiles,
  onOpenImportSessions,
  onDeleteProject,
  dragEnabled = false,
  onMoveProject,
}: ProjectGroupProps) {
  // 窄屏抽屉没有 hover:项目行操作按钮(更多/文件树/新建对话)常显,否则触屏上
  // 根本点不到;桌面保持 hover 展开不变。资源管理器入口按宿主能力隐藏。
  const isNarrow = useIsNarrowViewport();
  const canOpenExplorer = useHostCapabilities().has('shell.explorer');
  const expanded = section.expanded;
  // 项目折叠后，子会话整行都不可见——把「已完成但未读」的绿点提升到项目名旁，
  // 收起状态也能看出该项目里有待查看的对话。
  const hasUnreadSessions = useSessionStore((state) =>
    section.sessions.some((session) => state.unreadSessions.has(session.id)),
  );
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const visibleSessions = section.visibleSessions;
  const hasHiddenSessions = section.hasHiddenSessions;
  const {
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
    isOver,
    activeIndex,
    index,
  } = useSortable({
    id: project.id,
    disabled: !dragEnabled,
    transition: PROJECT_SORT_TRANSITION,
  });
  // 落点线跟随 sortable 的 over 项；被拖项自身与无 active 状态不画线。
  const dropPosition = dragEnabled
    ? resolveProjectDropPosition(isOver, isDragging, activeIndex, index)
    : null;
  const canCollapseSessions = section.canCollapseSessions;
  // 多根项目用叠放的文件夹图标区分；展开时换成打开版，单根同样切到 FolderOpen。
  // 图标与项目名同档（`sidebar-fg-secondary`）—— ZCode 的文件夹图标与项目名
  // 都是 `text-foreground-subtle`，一个分组只有一种「分组色」。
  const projectIconClass = cn(
    'h-3.5 w-3.5 shrink-0 transition-colors duration-normal',
    isActiveProject
      ? 'text-[hsl(var(--sidebar-glow))]'
      : 'text-[hsl(var(--sidebar-fg-secondary))]',
  );

  return (
    <div
      ref={setNodeRef}
      data-project-group={project.id}
      style={{
        // 项目高度不一致时 dnd-kit 会缩放活动项；只保留排序位移。
        transform: transform
          ? CSS.Transform.toString({ ...transform, scaleX: 1, scaleY: 1 })
          : undefined,
        // 让位动画由 sortable 提供：拖拽中才有过渡，落位时不会二次位移。
        transition,
        position: 'relative',
        zIndex: isDragging ? 10 : dropPosition ? 20 : undefined,
      }}
      className="mb-0.5"
    >      <div
        data-project-row={project.id}
        tabIndex={dragEnabled ? 0 : undefined}
        aria-keyshortcuts={dragEnabled ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
        className={cn(
          // 行度量对齐 ZCode 的 project row：`h-8`、`rounded-lg`、左内缩 10px / 右 4px。
          // 展开/收起不再有单独的箭头图标 —— ZCode 用文件夹图标本身的开合态表达，
          // 少一个图形，项目名左侧也就少一层缩进。
          'group relative flex h-8 min-h-8 select-none items-center gap-2 rounded-lg border border-transparent pl-2.5 pr-1 text-sm transition-colors duration-fast',
          'text-[hsl(var(--sidebar-fg-secondary))] hover:bg-[hsl(var(--sidebar-muted))]/78 hover:text-[hsl(var(--sidebar-fg))]',
          'dark:hover:border-[hsl(var(--sidebar-glow))]/14 dark:hover:bg-[hsl(var(--surface-3))]/74',
          isActiveProject && 'bg-[hsl(var(--sidebar-muted))] text-[hsl(var(--sidebar-fg))] dark:border-[hsl(var(--sidebar-border))]/70 dark:bg-[hsl(var(--foreground)/0.09)]',
          'cursor-pointer',
          dragEnabled && 'touch-none',
          isDragging && 'cursor-grabbing',
        )}
        onClick={onToggleExpanded}
        {...(dragEnabled ? listeners : {})}
        onKeyDown={(event) => {
          if (!dragEnabled || !onMoveProject) return;
          if (!event.altKey) return;
          if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
          event.preventDefault();
          onMoveProject(project.id, event.key === 'ArrowUp' ? -1 : 1);
        }}
      >
        {dropPosition ? (
          <span
            aria-hidden="true"
            className={cn(
              'pointer-events-none absolute inset-x-1 h-0.5 rounded-full bg-[hsl(var(--sidebar-glow))]',
              dropPosition === 'before' ? '-top-px' : '-bottom-px',
            )}
          />
        ) : null}
        {project.roots.length > 1 ? (
          expanded
            ? <FoldersOpenIcon className={projectIconClass} />
            : <Folders className={projectIconClass} />
        ) : (
          expanded
            ? <FolderOpen className={projectIconClass} />
            : <Folder className={projectIconClass} />
        )}
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          {/* 项目名不加粗（默认 430）：ZCode 的 `text-foreground-subtle` 也是默认字重，
              只有分区标题才 `font-medium`。三层全加粗会让项目名读起来和会话标题一样
              「粗亮」，层级只剩颜色差。 */}
          <span className="min-w-0 truncate text-sm">{project.name}</span>
          {/* 折叠时子会话不可见，未读绿点改挂在项目名右侧；展开时仍由会话行自己
              展示，避免同一个状态在层级里出现两次。 */}
          {!expanded && hasUnreadSessions ? (
            <span className="flex shrink-0 items-center" data-project-unread-dot>
              <span
                aria-hidden="true"
                className="h-2 w-2 rounded-full bg-[hsl(var(--success-vivid))]"
              />
              <span className="sr-only">有未读对话</span>
            </span>
          ) : null}
        </span>
        {project.roots.length > 1 ? (
          <span className="sr-only">{project.roots.length} 个源文件夹</span>
        ) : null}
        <div
          className={cn(
            'flex items-center gap-0.5 transition-opacity duration-normal',
            isNarrow ? 'opacity-100' : 'opacity-0 group-hover:opacity-100',
          )}
          onClick={(event) => event.stopPropagation()}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                aria-label={`项目 ${project.name} 的更多操作`}
                className="h-6 w-6 rounded-md text-[hsl(var(--sidebar-fg-tertiary))] hover:bg-[hsl(var(--sidebar-muted))] hover:text-[hsl(var(--sidebar-fg))]"
              >
                <MoreHorizontal className="h-3 w-3" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                icon={<Download className="h-3.5 w-3.5" />}
                onSelect={() => onOpenImportSessions(project)}
              >
                导入外部会话
              </DropdownMenuItem>
              <DropdownMenuItem
                icon={<Pencil className="h-3.5 w-3.5" />}
                onSelect={() => setEditorOpen(true)}
              >
                编辑项目
              </DropdownMenuItem>
              {canOpenExplorer ? (
                <DropdownMenuItem
                  icon={<FolderOpen className="h-3.5 w-3.5" />}
                  onClick={() => {
                    const primaryRoot = getPrimaryProjectRoot(project);
                    if (primaryRoot) {
                      shellFacade.openInExplorer(primaryRoot);
                    }
                  }}
                >
                  在资源管理器中打开
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem
                icon={<Trash2 className="h-3.5 w-3.5" />}
                danger
                onClick={() => window.setTimeout(() => setConfirmOpen(true), 0)}
              >
                移除
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label={`打开项目 ${project.name} 的文件`}
                className="rounded-md p-1 text-[hsl(var(--sidebar-fg-tertiary))] transition-all duration-normal hover:bg-[hsl(var(--sidebar-glow)/0.06)] hover:text-[hsl(var(--sidebar-glow))]"
                onClick={() => onOpenProjectFiles(project)}
              >
                <FolderTree className="h-3.5 w-3.5" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="right"><p>打开项目文件</p></TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                className="rounded-md p-1 text-[hsl(var(--sidebar-fg-tertiary))] transition-all duration-normal hover:bg-[hsl(var(--sidebar-glow)/0.06)] hover:text-[hsl(var(--sidebar-glow))]"
                onClick={() => onNewSessionInProject(project.id)}
              >
                <MessageSquarePlus className="h-3.5 w-3.5" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="right"><p>在此项目中创建对话</p></TooltipContent>
          </Tooltip>
        </div>
      </div>
      {expanded && (
        <div
          data-project-sessions={project.id}
          // 会话区不画左侧竖线，但**保留一层缩进**：ZCode 的项目下任务容器是
          // `pl-2`，任务行再 `pl-2.5`，所以会话图标比项目图标多缩进 8px ——
          // 两级层次靠这一格表达。整行仍占满侧栏宽度（不再有 `ml-2.5` 和竖线）。
          className="space-y-0.5 pb-0.5 pl-2 pt-1"
        >
          {section.sessions.length === 0 ? (
            <p className="px-2.5 py-1 text-ui-compact text-[hsl(var(--sidebar-fg-tertiary))]">
              暂无对话
            </p>
          ) : null}
          {visibleSessions.map((session) => (
            <SessionItem
              key={session.id}
              session={session}
              isActive={session.id === activeSessionId}
              onClick={() => onSelectSession(session.id)}
              onTogglePinned={(pinned) => onToggleSessionPinned(session.id, pinned)}
              onArchive={() => onArchiveSession(session.id)}
              onDelete={(options) => onDeleteSession(session.id, options)}
              onRename={(title) => onRenameSession(session.id, title)}
            />
          ))}
          {(hasHiddenSessions || canCollapseSessions) && (
            <div className="flex h-7 items-center gap-1.5">
              {/* 「展开显示 / 折叠显示」是会话区的**附属动作**，文字与上方的
                  会话标题同列：行内左内缩 10px（与 SessionItem 一致）+ 图标 16px
                  + 间距 6px，文字正好落在会话标题那一列。此前只给 `px-1.5`，
                  文字挤在图标列上，比上方的智能体图标还靠左。 */}
              {hasHiddenSessions && (
                <button
                  type="button"
                  aria-label={`展开显示项目 ${project.name} 的更多对话`}
                  onClick={onShowMoreSessions}
                  className="flex h-7 min-w-0 flex-1 items-center justify-start gap-1.5 rounded-lg pl-2.5 pr-1 text-ui-compact text-[hsl(var(--sidebar-fg-secondary))] transition-colors hover:bg-[hsl(var(--sidebar-muted))]/72 hover:text-[hsl(var(--sidebar-fg))]"
                >
                  <ChevronDown className="h-4 w-4 shrink-0" />
                  展开显示
                </button>
              )}
              {canCollapseSessions && (
                <button
                  type="button"
                  aria-label={`折叠显示项目 ${project.name} 的对话`}
                  onClick={onCollapseSessions}
                  className="flex h-7 min-w-0 flex-1 items-center justify-start gap-1.5 rounded-lg pl-2.5 pr-1 text-ui-compact text-[hsl(var(--sidebar-fg-secondary))] transition-colors hover:bg-[hsl(var(--sidebar-muted))]/72 hover:text-[hsl(var(--sidebar-fg))]"
                >
                  <ChevronUp className="h-4 w-4 shrink-0" />
                  折叠显示
                </button>
              )}
            </div>
          )}
        </div>
      )}

      <ProjectEditorDialog
        project={project}
        open={editorOpen}
        onOpenChange={setEditorOpen}
      />

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="移除项目"
        description={`确定要移除“${project.name}”吗？其名下 ${section.sessionCount} 条会话会被一并删除。`}
        confirmLabel="移除"
        variant="destructive"
        onConfirm={() => onDeleteProject(project.id)}
      />
    </div>
  );
}
