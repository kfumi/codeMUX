import { Archive, Copy, Download, FolderOpen, Mail, MoreHorizontal, Pencil, Pin, PinOff, RotateCw, Timer } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import { daemonFacade } from '../../lib/facades/daemon-facade';
import { shellFacade } from '../../lib/facades/shell-facade';
import { useHostCapabilities } from '../../hooks/useHostCapabilities';
import { resolveSessionWorkingPath } from '../../lib/sessionCwd';
import { useProjectStore } from '../../stores/projectStore';
import { useSessionStore } from '../../stores/sessionStore';
import type { AgentMessage } from '../../stores/agentStore';
import { useAgentStore } from '../../stores/agentStore';
import { useSessionFlowActive } from '../../hooks/useSessionFlowActive';
import { getPrimaryProjectRoot, projectRootName } from '../../lib/projectRoot';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog';
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from '../ui/dropdown-menu';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { TooltipHint } from '../ui/tooltip';
import { ProjectLocationBadge } from './ProjectLocationBadge';

interface SessionHeaderProps {
  sessionId: string;
}

const EMPTY_SESSION_EVENTS: AgentMessage[] = [];

export function SessionHeader({ sessionId }: SessionHeaderProps) {
  const session = useSessionStore((state) => state.sessions.find((entry) => entry.id === sessionId));
  const updateSessionTitle = useSessionStore((state) => state.updateSessionTitle);
  const setSessionPinned = useSessionStore((state) => state.setSessionPinned);
  const archiveSession = useSessionStore((state) => state.archiveSession);
  const markSessionUnread = useSessionStore((state) => state.markSessionUnread);
  const projects = useProjectStore((state) => state.projects);
  // 资源管理器是桌面壳概念,浏览器/移动形态隐藏入口(免留必然报错的操作)。
  const canOpenExplorer = useHostCapabilities().has('shell.explorer');

  const project = session?.project_id ? projects.find((entry) => entry.id === session.project_id) : null;
  const primaryProjectRoot = getPrimaryProjectRoot(project);
  // CLI 同步要求会话完全空闲:后台子智能体流未收尾同样要拦。
  const flowActive = useSessionFlowActive(sessionId);
  const resyncSessionFromNative = useAgentStore((state) => state.resyncSessionFromNative);
  // 在 selector 内直接派生 workingPath 字符串：避免每次追加事件都触发顶栏重渲染。
  const workingPath = useAgentStore((state) => (
    session
      ? resolveSessionWorkingPath(session, projects, {
        events: state.events[sessionId] ?? EMPTY_SESSION_EVENTS,
        rememberedPath: state.sessionWorkingPaths[sessionId] ?? null,
      })
      : null
  ));
  // 位置入口优先用会话实际工作目录（worktree 会话即 worktree），否则退回项目主根。
  const locationPath = workingPath ?? primaryProjectRoot;

  const [renameOpen, setRenameOpen] = useState(false);
  const [renameValue, setRenameValue] = useState('');

  const handleRenameOpen = () => {
    setRenameValue(session?.title || '');
    setRenameOpen(true);
  };

  const handleRenameSave = async () => {
    const trimmed = renameValue.trim();
    if (trimmed && trimmed !== session?.title) {
      await updateSessionTitle(sessionId, trimmed, { titleLocked: true });
    }
    setRenameOpen(false);
  };

  const copyText = async (value: string | null | undefined, missingMessage = '没有可复制的内容') => {
    if (!value) {
      toast.error(missingMessage);
      return;
    }
    await navigator.clipboard.writeText(value);
    toast.success('已复制');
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

  const copyAgentSessionValue = async (field: 'agentSessionId' | 'messagePath') => {
    if (!session) return;
    try {
      const info = await daemonFacade.session.getInfo(session.id, session.agent_kind);
      await copyText(info[field], field === 'messagePath' ? '未找到任务路径' : '未找到原生会话ID');
    } catch (error) {
      toast.error(`复制失败：${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const handleArchive = async () => {
    await archiveSession(sessionId);
  };

  const canResyncFromCli = Boolean(
    session
    && !session.is_read_only
    && session.agent_kind !== 'gemini_cli',
  );

  const handleResyncFromCli = async () => {
    if (!canResyncFromCli) {
      return;
    }
    if (flowActive) {
      toast.error('会话正在运行，请先停止后再同步');
      return;
    }

    const toastId = toast.loading('正在从 CLI 同步历史…');
    try {
      const eventCount = await resyncSessionFromNative(sessionId);
      toast.success(`已从 CLI 同步 ${eventCount} 条历史消息`, { id: toastId });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '从 CLI 同步历史失败', { id: toastId });
    }
  };

  return (
    <>
      {/* 文件夹图标在标题左侧，只作为位置入口；详细信息收进悬停卡片，
          避免长路径把标题挤掉。 */}
      {session?.project_id && locationPath ? (
        <ProjectLocationBadge
          projectName={projectRootName(locationPath)}
          path={locationPath}
          updatedAt={session.updated_at}
          storedBranch={session.git_branch}
        />
      ) : null}
      <span className="min-w-0 truncate text-ui-title font-semibold text-foreground/88" data-app-drag-region>
        {session?.title || '新对话'}
      </span>
      {session?.origin === 'scheduled' && (
        <span className="flex shrink-0 items-center gap-1 rounded-md border border-primary/25 bg-primary/8 px-1.5 py-0.5 text-ui-micro font-medium text-primary">
          <Timer className="h-3 w-3" /> 定时
        </span>
      )}
      {session?.origin === 'imported' && (
        <TooltipHint content={session.is_read_only ? '外部会话恢复失败，当前为只读快照' : '来自外部 CLI，可继续原生会话'}>
          <span className="flex shrink-0 items-center gap-1 rounded-md border border-amber-500/25 bg-amber-500/8 px-1.5 py-0.5 text-ui-micro font-medium text-amber-700 dark:text-amber-300">
            <Download className="h-3 w-3" /> {session.is_read_only ? '只读' : '外部'}
          </span>
        </TooltipHint>
      )}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <button
            aria-label="任务菜单"
            className="rounded-lg p-1 text-muted-foreground transition-colors hover:bg-muted/55 hover:text-foreground"
          >
            <MoreHorizontal className="h-4 w-4" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem
            icon={session?.is_pinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
            onClick={() => session && void setSessionPinned(session.id, !session.is_pinned)}
          >
            {session?.is_pinned ? '取消置顶任务' : '置顶任务'}
          </DropdownMenuItem>
          <DropdownMenuItem
            icon={<Pencil className="h-3.5 w-3.5" />}
            onSelect={(event) => {
              event.preventDefault();
              window.setTimeout(() => handleRenameOpen(), 0);
            }}
          >
            重命名任务
          </DropdownMenuItem>
          <DropdownMenuItem icon={<Archive className="h-3.5 w-3.5" />} onClick={() => void handleArchive()}>
            归档任务
          </DropdownMenuItem>
          <DropdownMenuItem icon={<Mail className="h-3.5 w-3.5" />} onClick={() => markSessionUnread(sessionId, 'manual')}>
            标记为未读
          </DropdownMenuItem>
          {canResyncFromCli ? (
            <DropdownMenuItem
              icon={<RotateCw className="h-3.5 w-3.5" />}
              onClick={() => void handleResyncFromCli()}
            >
              从 CLI 同步历史
            </DropdownMenuItem>
          ) : null}
          {workingPath ? (
            <>
              {canOpenExplorer ? (
                <DropdownMenuItem
                  icon={<FolderOpen className="h-3.5 w-3.5" />}
                  onClick={() => void handleOpenInExplorer()}
                >
                  在资源管理器中打开
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem icon={<Copy className="h-3.5 w-3.5" />} onClick={() => void copyText(workingPath)}>
                复制路径
              </DropdownMenuItem>
            </>
          ) : null}
          {session?.agent_kind !== 'opencode' && (
            <DropdownMenuItem icon={<Copy className="h-3.5 w-3.5" />} onClick={() => void copyAgentSessionValue('messagePath')}>
              复制任务路径
            </DropdownMenuItem>
          )}
          <DropdownMenuItem icon={<Copy className="h-3.5 w-3.5" />} onClick={() => void copyAgentSessionValue('agentSessionId')}>
            复制原生会话ID
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog open={renameOpen} onOpenChange={setRenameOpen}>
        <DialogContent overlayClassName="z-[170]" className="sm:max-w-100">
          <DialogHeader>
            <DialogTitle>重命名对话</DialogTitle>
          </DialogHeader>
          <Input
            value={renameValue}
            onChange={(event) => setRenameValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void handleRenameSave();
            }}
            autoFocus
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setRenameOpen(false)}>取消</Button>
            <Button onClick={() => void handleRenameSave()}>保存</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
