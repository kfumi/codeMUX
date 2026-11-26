import { Clock, Folder, GitBranch } from 'lucide-react';

import { useRepoBranch } from '../../hooks/useRepoBranch';
import { formatRelativeTime } from '../../lib/relativeTime';
import { cn } from '../../lib/utils';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '../ui/hover-card';

interface ProjectLocationBadgeProps {
  /** 项目名（通常是工作目录最后一段）。 */
  projectName: string;
  /** 会话实际工作目录：worktree 会话是 worktree 路径，其余是项目主根。 */
  path: string;
  /** 会话最后活动时间（ISO 字符串）。 */
  updatedAt: string;
  /** 会话建立时所在分支；为空才回退实时查询。 */
  storedBranch?: string | null;
  className?: string;
}

/**
 * 顶栏标题左侧的位置入口：只显示一个文件夹图标，悬停/聚焦展开详细信息
 * （项目名、完整路径、最近活动、当前分支）。
 *
 * 用 `<button>` 而不是任意元素：标题栏整条是窗口拖拽区，拖拽区内的 button
 * 已被全局样式挖成 no-drag，指针事件才能落到 HoverCard 的触发器上。
 */
export function ProjectLocationBadge({
  projectName,
  path,
  updatedAt,
  storedBranch,
  className,
}: ProjectLocationBadgeProps) {
  return (
    <HoverCard openDelay={200} closeDelay={120}>
      <HoverCardTrigger asChild>
        <button
          type="button"
          aria-label={`项目 ${projectName} 的详细信息`}
          className={cn(
            'flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-fast hover:bg-foreground/8 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/45',
            className,
          )}
        >
          <Folder className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </HoverCardTrigger>
      <HoverCardContent side="bottom" align="start" className="w-80">
        <ProjectLocationDetails
          projectName={projectName}
          path={path}
          updatedAt={updatedAt}
          storedBranch={storedBranch}
        />
      </HoverCardContent>
    </HoverCard>
  );
}

/**
 * 卡片正文。Radix 的 HoverCard 只在打开时才挂载 content，所以把实时分支查询
 * 放在这一层：顶栏常驻，不能因为「每个会话都开一次」就白白发 Git 请求。
 */
function ProjectLocationDetails({
  projectName,
  path,
  updatedAt,
  storedBranch,
}: Omit<ProjectLocationBadgeProps, 'className'>) {
  const { branch: liveBranch } = useRepoBranch(storedBranch ? null : path);
  const branch = storedBranch?.trim() || liveBranch;
  const activityLabel = formatRelativeTime(updatedAt);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-start gap-2.5">
        <Folder className="mt-0.5 h-4 w-4 shrink-0 text-foreground/70" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="truncate text-ui-body font-semibold leading-snug text-foreground">
            {projectName}
          </p>
          <p className="mt-1 break-all font-mono text-code leading-snug text-muted-foreground">
            {path}
          </p>
        </div>
      </div>

      {activityLabel ? (
        <div className="flex items-center gap-2.5 text-ui-body text-foreground/85">
          <Clock className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span>最近活动 {activityLabel}</span>
        </div>
      ) : null}

      {branch ? (
        <>
          <div className="h-px bg-border/55" />
          <div className="flex items-center gap-2.5 text-ui-body text-foreground/85">
            <GitBranch className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{branch}</span>
          </div>
        </>
      ) : null}
    </div>
  );
}
