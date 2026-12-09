import { useState } from 'react';
import { Archive, Loader2, LockKeyhole, FolderOpen, Pencil, Pin, PinOff, Trash2, Undo2 } from 'lucide-react';
import { toast } from 'sonner';

import { resolveSessionWorkingPath } from '../../lib/sessionCwd';
import { shellFacade } from '../../lib/facades/shell-facade';
import { useHostCapabilities } from '../../hooks/useHostCapabilities';
import { useIsNarrowViewport } from '../../hooks/useIsNarrowViewport';
import { useSessionFlowActive } from '../../hooks/useSessionFlowActive';
import { AgentBrandIcon } from '../agent/AgentBrandIcon';
import { Checkbox } from '../ui/checkbox';
import { ConfirmDialog } from '../ui/confirm-dialog';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '../ui/context-menu';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '../ui/hover-card';
import { SessionInfoCard } from './SessionInfoCard';
import { OverflowMarqueeText } from '../ui/overflow-marquee-text';
import { TooltipHint } from '../ui/tooltip';
import { sessionAwaitsUserConfirmation } from '../../lib/pendingUserInput';
import { cn } from '../../lib/utils';
import type { AgentPermissionRequest } from '../../types/agent';
import { describeKind, supports, type AgentKindDescriptor } from '../../lib/agentKind';
import { useAgentStore, type AgentMessage } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';
import { useSessionStore } from '../../stores/sessionStore';
import type { Session } from '../../types/session';

const EMPTY_EVENTS: AgentMessage[] = [];
const EMPTY_PERMISSIONS: AgentPermissionRequest[] = [];

interface SessionItemProps {
  session: Session;
  isActive: boolean;
  onClick: () => void;
  onTogglePinned: (pinned: boolean) => void;
  onArchive: () => void;
  onDelete: (options?: { deleteNative?: boolean }) => void;
  archiveLabel?: string;
  archiveIcon?: 'archive' | 'unarchive';
  onRename: (title: string) => void;
}

function formatRelativeTime(dateStr: string): string {
  const date = new Date(dateStr);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMin = Math.floor(diffMs / 60_000);
  const diffHour = Math.floor(diffMs / 3_600_000);
  const diffDay = Math.floor(diffMs / 86_400_000);
  const diffMonth = Math.floor(diffDay / 30);
  const diffYear = Math.floor(diffDay / 365);

  if (diffMin < 1) return '刚刚';
  if (diffMin < 60) return `${diffMin}分`;
  if (diffHour < 24) return `${diffHour}时`;
  if (diffMonth < 12) return `${diffDay}天`;
  if (diffYear < 1) return `${diffMonth}月`;
  return `${diffYear}年`;
}

function SessionStatusIcon({
  session,
  isActive,
  agentDef,
}: {
  session: Session;
  isActive: boolean;
  agentDef: AgentKindDescriptor | undefined;
}) {
  // 状态点跟随智能体图标右下角(参考 圆点头像徽章):进行中=黄色、出错=红色、
  // 未读=绿色;"进行中"的转圈统一放到行右侧(时间/操作区域)。
  const flowActive = useSessionFlowActive(session.id);
  const hasError = useAgentStore((s) => !!s.error[session.id]);
  const isUnread = useSessionStore((s) => s.unreadSessions.has(session.id));

  const dotColor = flowActive
    ? 'bg-[hsl(var(--warning-vivid))]'
    : hasError
      ? 'bg-[hsl(var(--destructive-vivid))]'
      : isUnread
        ? 'bg-[hsl(var(--success-vivid))]'
        : null;

  return (
    <span className={cn('relative flex h-4 w-4 shrink-0 transition-opacity duration-normal', isActive ? 'opacity-100' : 'opacity-70')}>
      {agentDef ? (
        <AgentBrandIcon brandIcon={agentDef.brandIcon} fallbackLabel={agentDef.label} size="sm" />
      ) : (
        <span className={cn(
          'inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-sm text-ui-micro font-semibold tracking-normal',
          isActive ? 'text-[hsl(var(--sidebar-glow))]' : 'text-[hsl(var(--sidebar-fg-tertiary))]',
        )}>
          {session.agent_kind?.slice(0, 2).toUpperCase() || '??'}
        </span>
      )}
      {dotColor && (
        <span
          className={cn(
            'absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full border-[1.5px] border-[hsl(var(--sidebar-bg))]',
            dotColor,
          )}
        />
      )}
    </span>
  );
}

export function SessionItem({
  session,
  isActive,
  onClick,
  onTogglePinned,
  onArchive,
  onDelete,
  archiveLabel = '归档',
  archiveIcon = 'archive',
  onRename,
}: SessionItemProps) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [deleteNative, setDeleteNative] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState('');
  // 窄屏抽屉没有 hover:右侧置顶/归档按钮簇不渲染(免得 opacity-0 的幽灵触控区
  // 拦截点击),操作统一走长按/右键菜单;桌面保持 hover 展开不变。
  const isNarrow = useIsNarrowViewport();
  const canOpenExplorer = useHostCapabilities().has('shell.explorer');
  const agentDef = describeKind(session.agent_kind);
  const flowActive = useSessionFlowActive(session.id);
  const awaitsConfirmation = useAgentStore((state) => sessionAwaitsUserConfirmation(
    state.events[session.id] ?? EMPTY_EVENTS,
    state.pendingPermissions[session.id] ?? EMPTY_PERMISSIONS,
  ));
  const sessionEvents = useAgentStore((state) => state.events[session.id] ?? EMPTY_EVENTS);
  const rememberedWorkingPath = useAgentStore((state) => state.sessionWorkingPaths[session.id] ?? null);
  const projects = useProjectStore((state) => state.projects);
  const workingPath = resolveSessionWorkingPath(session, projects, {
    events: sessionEvents,
    rememberedPath: rememberedWorkingPath,
  });
  const timeLabel = formatRelativeTime(session.updated_at);
  const ArchiveIcon = archiveIcon === 'archive' ? Archive : Undo2;
  const PinIcon = session.is_pinned ? PinOff : Pin;

  const handleRenameStart = () => {
    setRenameValue(session.title || '');
    setRenaming(true);
  };

  const handleRenameCommit = () => {
    const trimmed = renameValue.trim();
    if (trimmed && trimmed !== session.title) {
      onRename(trimmed);
    }
    setRenaming(false);
  };

  const handleArchive = () => {
    onArchive();
  };

  const handleTogglePinned = () => {
    onTogglePinned(!session.is_pinned);
  };

  const handleDelete = () => {
    setDeleteNative(false);
    window.setTimeout(() => setConfirmOpen(true), 0);
  };

  const handleConfirmDelete = () => {
    onDelete({ deleteNative });
  };

  const handleOpenInExplorer = async () => {
    if (!workingPath) {
      return;
    }
    try {
      await shellFacade.openInExplorer(workingPath);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <>
      <HoverCard
        openDelay={400}
        closeDelay={120}
        open={isNarrow || renaming ? false : undefined}
      >
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <HoverCardTrigger asChild>
              <div
                data-marquee-hover-target="true"
                className={cn(
                  // 行度量对齐 ZCode 的 task row：固定 28px 高、`rounded-lg`、
                  // 左内缩 10px / 右 4px。此前是 `py-0.5` + 21px 行高（约 25px），
                  // 比 ZCode 矮一截，整列读起来更挤。
                  'group relative flex h-7 min-h-7 items-center gap-2 rounded-lg border border-transparent pl-2.5 pr-1 text-sm transition-colors duration-fast select-none [-webkit-touch-callout:none]',
                  // 标题用满墨，不给透明度后缀：`/86` 会把浅色满墨 13 稀释成灰 46，
                  // 与项目名（灰 69）只差 23 级，侧栏三档层级当场被抹平（深色受影响
                  // 较小，所以此前只在深色下看得出效果）。活动/非活动的区别由行底色
                  // 承担，与 ZCode 一致；AGENTS.md 也明令禁止给文字叠透明度。
                  'cursor-pointer text-[hsl(var(--sidebar-fg))]',
                  'hover:bg-[hsl(var(--sidebar-muted))]/78 hover:text-[hsl(var(--sidebar-fg))]',
                  'dark:hover:border-[hsl(var(--sidebar-glow))]/14 dark:hover:bg-[hsl(var(--surface-3))]/74',
                  isActive && 'bg-[hsl(var(--sidebar-muted))] text-[hsl(var(--sidebar-fg))] dark:border-[hsl(var(--sidebar-border))]/70 dark:bg-[hsl(var(--foreground)/0.105)]',
                )}
                onClick={onClick}
              >
                <SessionStatusIcon session={session} isActive={isActive} agentDef={agentDef} />

                {renaming ? (
                  <input
                    autoFocus
                    value={renameValue}
                    onChange={(event) => setRenameValue(event.target.value)}
                    onBlur={handleRenameCommit}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') handleRenameCommit();
                      if (event.key === 'Escape') setRenaming(false);
                    }}
                    onClick={(event) => event.stopPropagation()}
                    className="flex-1 min-w-0 rounded-md border border-[hsl(var(--sidebar-border))] bg-[hsl(var(--sidebar-muted))] px-2 py-1 text-ui-title text-[hsl(var(--sidebar-fg))] outline-none transition-colors focus:border-[hsl(var(--sidebar-glow))]/35"
                  />
                ) : (
                  <>
                    {/* 会话标题不加粗（默认 430），与 ZCode 的 `text-foreground` 一致；
                        层级由颜色档位承担，不靠字重叠加。 */}
                    <OverflowMarqueeText className="transition-colors duration-normal">
                      {session.title || '未命名对话'}
                    </OverflowMarqueeText>
                    {session.is_read_only && (
                      <TooltipHint content="导入的只读快照">
                        <LockKeyhole className="h-3 w-3 shrink-0 text-[hsl(var(--sidebar-fg))]/42" aria-label="只读会话" />
                      </TooltipHint>
                    )}
                    <span className="relative flex h-5 shrink-0 items-center justify-end transition-[width] duration-fast group-hover:w-12">
                      <span className={cn('inline-flex h-full items-center transition-opacity duration-fast', 'group-hover:opacity-0')}>
                        {awaitsConfirmation ? (
                          <span className="inline-flex h-4 items-center rounded-full bg-[hsl(var(--success))] px-1.5 text-ui-micro font-medium leading-4 text-white">
                            等待确认
                          </span>
                        ) : flowActive ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-[hsl(var(--warning-vivid))]" />
                        ) : (
                          <span className="text-ui-compact tabular-nums text-[hsl(var(--sidebar-fg-tertiary))]">
                            {timeLabel}
                          </span>
                        )}
                      </span>
                      {/* 窄屏没有 hover:按钮簇不渲染,免得 opacity-0 的幽灵触控区拦截点击。 */}
                      {isNarrow ? null : (
                        <span className="absolute right-0 top-1/2 flex -translate-y-1/2 items-center gap-0.5 opacity-0 transition-opacity duration-fast group-hover:opacity-100">
                          <TooltipHint content={session.is_pinned ? '取消置顶对话' : '置顶对话'}>
                            <button
                              className={cn(
                                'rounded-md p-1 transition-colors duration-fast',
                                session.is_pinned ? 'text-[hsl(var(--sidebar-glow))]' : 'text-[hsl(var(--sidebar-fg))]/42',
                                'hover:bg-[hsl(var(--sidebar-bg))] hover:text-[hsl(var(--sidebar-fg))]',
                              )}
                              aria-label={session.is_pinned ? '取消置顶对话' : '置顶对话'}
                              onClick={(event) => {
                                event.stopPropagation();
                                handleTogglePinned();
                              }}
                            >
                              <PinIcon className="h-3.5 w-3.5" />
                            </button>
                          </TooltipHint>
                          <TooltipHint content={archiveLabel}>
                            <button
                              className={cn(
                                'rounded-md p-1 text-[hsl(var(--sidebar-fg))]/42 transition-colors duration-fast',
                                'hover:bg-[hsl(var(--sidebar-bg))] hover:text-[hsl(var(--sidebar-fg))]',
                              )}
                              aria-label={archiveLabel}
                              onClick={(event) => {
                                event.stopPropagation();
                                handleArchive();
                              }}
                            >
                              <ArchiveIcon className="h-3.5 w-3.5" />
                            </button>
                          </TooltipHint>
                        </span>
                      )}
                    </span>
                  </>
                )}
              </div>
            </HoverCardTrigger>
          </ContextMenuTrigger>
          <ContextMenuContent className="surface-panel z-180 rounded-lg border border-border/70 bg-popover/98 p-1.5 shadow-elevation backdrop-blur-md animate-in fade-in fill-mode-both duration-normal ease-motion-out">
            <ContextMenuItem icon={<PinIcon className="h-3.5 w-3.5" />} onClick={handleTogglePinned}>
              {session.is_pinned ? '取消置顶' : '置顶'}
            </ContextMenuItem>
            <ContextMenuItem icon={<Pencil className="h-3.5 w-3.5" />} onClick={handleRenameStart}>
              重命名
            </ContextMenuItem>
            {workingPath && canOpenExplorer ? (
              <ContextMenuItem icon={<FolderOpen className="h-3.5 w-3.5" />} onClick={handleOpenInExplorer}>
                在资源管理器中打开
              </ContextMenuItem>
            ) : null}
            <ContextMenuItem icon={<ArchiveIcon className="h-3.5 w-3.5" />} onClick={handleArchive}>
              {archiveLabel}
            </ContextMenuItem>
            <ContextMenuItem icon={<Trash2 className="h-3.5 w-3.5" />} danger onClick={handleDelete}>
              删除
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
        <HoverCardContent>
          <SessionInfoCard session={session} workingPath={workingPath} />
        </HoverCardContent>
      </HoverCard>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="删除对话"
        description={`确定要删除“${session.title || '未命名对话'}”吗？此操作不可撤销。`}
        bodyContent={
          supports(session.agent_kind, 'supports_native_delete') ? (
            <label className="flex cursor-pointer items-center gap-2 text-ui-compact text-foreground">
              <Checkbox
                checked={deleteNative}
                onCheckedChange={(checked) => setDeleteNative(checked === true)}
              />
              同时删除原生会话记录
            </label>
          ) : null
        }
        confirmLabel="删除"
        variant="destructive"
        onConfirm={handleConfirmDelete}
      />
    </>
  );
}
