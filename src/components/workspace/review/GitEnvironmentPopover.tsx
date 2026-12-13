import { useEffect, useMemo, useState } from 'react';
import {
  Bot,
  ChevronDown,
  ChevronRight,
  GitBranch,
  GitCommitHorizontal,
  GitGraph,
  Plus,
  Search,
  SlidersHorizontal,
} from 'lucide-react';

import type { SubagentStatus } from '../../../lib/codeMuxProtocol';
import { daemonFacade } from '../../../lib/facades/daemon-facade';
import { formatErrorMessage } from '../../../lib/errorMessage';
import type { GitRepositoryState } from '../../../lib/gitTypes';
import { cn } from '../../../lib/utils';
import {
  useGitEnvironmentStore,
  type GitEnvironmentLoadState,
  type GitEnvironmentTotals,
} from '../../../stores/gitEnvironmentStore';
import { useSessionStore } from '../../../stores/sessionStore';
import { useSidePanelStore } from '../../../stores/sidePanelStore';
import { subagentTabTitle, useSubagentStore } from '../../../stores/subagentStore';
import { summaryPanelViewOf, useSummaryPanelStore } from '../../../stores/summaryPanelStore';
import { Button } from '../../ui/button';
import { Input } from '../../ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/popover';
import { TooltipHint } from '../../ui/tooltip';
import type { TodoItem } from '../../../types/agent';
import { GitBranchDialog } from './GitBranchDialog';
import { canCommitOrPush, GitCommitOrPushDialog } from './GitCommitOrPushDialog';
import { GitGraphDialog } from './GitGraphDialog';
import { GitPushConfirmDialog } from './GitPushConfirmDialog';
import { TodoStatusIcon } from '../../agent/TodoStatusIcon';

/** 超过该数量时折叠前面的条目，仅展示最后 N 条 */
const MAX_VISIBLE_LIST_ITEMS = 3;

function TodoSection({ todos }: { todos: TodoItem[] }) {
  const [collapsed, setCollapsed] = useState(true);

  if (todos.length === 0) return null;

  const completed = todos.filter((todo) => todo.status === 'completed').length;
  const total = todos.length;
  const hiddenCount = todos.length - MAX_VISIBLE_LIST_ITEMS;
  const hasOverflow = hiddenCount > 0;
  const visibleTodos = hasOverflow && collapsed ? todos.slice(-MAX_VISIBLE_LIST_ITEMS) : todos;

  return (
    <div className="mt-1.5 border-t border-border/45 pt-1.5" data-testid="git-environment-todos">
      <div className="flex items-center justify-between px-1.5 py-1">
        <span className="text-xs font-medium text-muted-foreground">任务</span>
        <span className="text-ui-meta text-muted-foreground/50 tabular-nums">{completed}/{total}</span>
      </div>
      {hasOverflow && collapsed && (
        <button
          type="button"
          data-testid="git-environment-todos-expand"
          onClick={() => setCollapsed(false)}
          className="flex w-full items-center gap-1.5 rounded-md px-2.5 py-1 text-xs text-muted-foreground/70 transition-colors hover:bg-foreground/8 hover:text-foreground"
        >
          <ChevronDown className="h-3 w-3 rotate-[-90deg] transition-transform" />
          展示前面 {hiddenCount} 条已完成/更早的任务
        </button>
      )}
      <div className="space-y-0.5 px-1.5 pb-1">
        {visibleTodos.map((todo, i) => (
          <div key={i} className="flex items-start gap-2.5 rounded-md px-1 py-1 text-xs leading-relaxed">
            <TodoStatusIcon status={todo.status} className="mt-0.5" />
            <span className={
              todo.status === 'completed'
                ? 'text-muted-foreground/40 line-through'
                : todo.status === 'in_progress'
                  ? 'text-foreground/90 font-medium'
                  : 'text-foreground/60'
            }>
              {todo.status === 'in_progress' && todo.activeForm
                ? todo.activeForm
                : todo.content}
            </span>
          </div>
        ))}
        {hasOverflow && !collapsed && (
          <button
            type="button"
            data-testid="git-environment-todos-collapse"
            onClick={() => setCollapsed(true)}
            className="flex w-full items-center gap-1.5 rounded-md px-2.5 py-1 text-xs text-muted-foreground/70 transition-colors hover:bg-foreground/8 hover:text-foreground"
          >
            <ChevronDown className="h-3 w-3 rotate-[-90deg] transition-transform" />
            收起前面 {hiddenCount} 条
          </button>
        )}
      </div>
    </div>
  );
}

function getSubagentStatusIcon(status: SubagentStatus) {
  switch (status) {
    case 'running':
      return (
        <span className="relative flex h-4 w-4 items-center justify-center">
          <span className="animate-ping absolute inline-flex h-3 w-3 rounded-full bg-[hsl(var(--warning-vivid)/0.4)]" />
          <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-[hsl(var(--warning-vivid))]" />
        </span>
      );
    case 'completed':
      return (
        <span className="flex h-4 w-4 items-center justify-center rounded-full bg-[hsl(var(--success-vivid)/0.12)] text-[hsl(var(--success-vivid))]">
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="2 5.5 4 7.5 8 3" />
          </svg>
        </span>
      );
    case 'failed':
      return (
        <span className="flex h-4 w-4 items-center justify-center rounded-full bg-[hsl(var(--destructive-vivid)/0.12)] text-[hsl(var(--destructive-vivid))]">
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 3L7 7M7 3L3 7" />
          </svg>
        </span>
      );
    case 'canceled':
      return (
        <span className="flex h-4 w-4 items-center justify-center">
          <span className="h-2 w-2 rounded-full bg-muted-foreground/35" />
        </span>
      );
  }
}

function SubagentSection({ sessionId, onOpenSubagent }: { sessionId: string | null; onOpenSubagent: () => void }) {
  const [collapsed, setCollapsed] = useState(true);
  const subagentMetaRevision = useSubagentStore((state) => (
    sessionId ? (state.sessions[sessionId]?.metaRevision ?? 0) : 0
  ));
  const openInSidePanel = useSubagentStore((state) => state.openInSidePanel);

  const subagents = useMemo(() => {
    void subagentMetaRevision;
    const sessionSubagents = sessionId ? useSubagentStore.getState().sessions[sessionId] : undefined;
    if (!sessionSubagents) return [];
    return sessionSubagents.order
      .map((id) => sessionSubagents.descriptors[id])
      .filter((descriptor): descriptor is NonNullable<typeof descriptor> => Boolean(descriptor));
  }, [sessionId, subagentMetaRevision]);

  if (subagents.length === 0) return null;

  const completed = subagents.filter((subagent) => subagent.status === 'completed').length;
  const total = subagents.length;
  const hiddenCount = subagents.length - MAX_VISIBLE_LIST_ITEMS;
  const hasOverflow = hiddenCount > 0;
  const visibleSubagents = hasOverflow && collapsed ? subagents.slice(-MAX_VISIBLE_LIST_ITEMS) : subagents;

  return (
    <div className="mt-1.5 border-t border-border/45 pt-1.5" data-testid="git-environment-subagents">
      <div className="flex items-center justify-between px-1.5 py-1">
        <span className="text-xs font-medium text-muted-foreground">子智能体</span>
        <span className="text-ui-meta text-muted-foreground/50 tabular-nums">{completed}/{total}</span>
      </div>
      {hasOverflow && collapsed && (
        <button
          type="button"
          data-testid="git-environment-subagents-expand"
          onClick={() => setCollapsed(false)}
          className="flex w-full items-center gap-1.5 rounded-md px-2.5 py-1 text-xs text-muted-foreground/70 transition-colors hover:bg-foreground/8 hover:text-foreground"
        >
          <ChevronDown className="h-3 w-3 -rotate-90 transition-transform" />
          展示前面 {hiddenCount} 个更早的子智能体
        </button>
      )}
      <div className="space-y-0.5 px-1.5 pb-1">
        {visibleSubagents.map((subagent) => (
          <button
            key={subagent.subagentId}
            type="button"
            data-testid={`git-environment-subagent-${subagent.subagentId}`}
            onClick={() => {
              if (!sessionId) return;
              openInSidePanel(sessionId, subagent.subagentId);
              onOpenSubagent();
            }}
            className="flex w-full items-start gap-2.5 rounded-md px-1 py-1 text-left text-xs leading-relaxed transition-colors hover:bg-foreground/8"
          >
            <span className="mt-0.5 shrink-0">{getSubagentStatusIcon(subagent.status)}</span>
            <span className="min-w-0 flex-1">
              <span className={cn(
                'block truncate',
                subagent.status === 'running'
                  ? 'font-medium text-foreground/90'
                  : subagent.status === 'failed'
                    ? 'text-destructive/85'
                    : subagent.status === 'canceled'
                      ? 'text-muted-foreground/45 line-through'
                      : 'text-foreground/70',
              )}>
                {subagentTabTitle(subagent)}
              </span>
            </span>
            <Bot className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground/45" />
          </button>
        ))}
        {hasOverflow && !collapsed && (
          <button
            type="button"
            data-testid="git-environment-subagents-collapse"
            onClick={() => setCollapsed(true)}
            className="flex w-full items-center gap-1.5 rounded-md px-2.5 py-1 text-xs text-muted-foreground/70 transition-colors hover:bg-foreground/8 hover:text-foreground"
          >
            <ChevronDown className="h-3 w-3 -rotate-90 transition-transform" />
            收起前面 {hiddenCount} 个
          </button>
        )}
      </div>
    </div>
  );
}

function formatDelta(value: number): string {
  return value.toLocaleString('en-US');
}

function EnvironmentRowSkeleton() {
  return (
    <div className="flex w-full items-center gap-2 rounded-md px-1.5 py-1.5" aria-hidden>
      <span className="h-6 w-6 shrink-0 animate-pulse rounded-md bg-muted/60" />
      <span className="h-3 flex-1 animate-pulse rounded bg-muted/50" />
      <span className="h-3 w-12 shrink-0 animate-pulse rounded bg-muted/40" />
    </div>
  );
}

function EnvironmentSection({
  gitLoadState,
  unavailableMessage,
  totals,
  currentBranch,
  branchOpen,
  onBranchOpenChange,
  branchQuery,
  onBranchQueryChange,
  filteredBranches,
  branchLoading,
  branchError,
  onCheckoutBranch,
  onOpenReview,
  onOpenBranchDialog,
  commitOrPushEnabled,
  onCommitOrPush,
  onOpenGitGraph,
}: {
  gitLoadState: GitEnvironmentLoadState;
  unavailableMessage: string | null;
  totals: GitEnvironmentTotals;
  currentBranch: string;
  branchOpen: boolean;
  onBranchOpenChange: (open: boolean) => void;
  branchQuery: string;
  onBranchQueryChange: (value: string) => void;
  filteredBranches: GitRepositoryState['branches'];
  branchLoading: boolean;
  branchError: string | null;
  onCheckoutBranch: (branchName: string) => void;
  onOpenReview: () => void;
  onOpenBranchDialog: () => void;
  commitOrPushEnabled: boolean;
  onCommitOrPush: () => void;
  onOpenGitGraph: () => void;
}) {
  return (
    <div data-testid="git-environment-section">
      <div className="flex items-center justify-between px-1.5 py-1">
        <span className="text-xs font-medium text-muted-foreground">环境信息</span>
      </div>

      {gitLoadState === 'loading' ? (
        <div data-testid="git-environment-loading" className="space-y-0.5">
          <EnvironmentRowSkeleton />
          <EnvironmentRowSkeleton />
        </div>
      ) : null}

      {gitLoadState === 'ready' ? (
        <>
          <button
            type="button"
            data-testid="git-environment-changes"
            onClick={onOpenReview}
            className="flex w-full items-center gap-2 rounded-md px-1.5 py-1.5 text-left transition-colors hover:bg-foreground/8"
          >
            <span className="flex h-6 w-6 items-center justify-center rounded-md bg-primary/10 text-primary">
              <GitCommitHorizontal className="h-3 w-3" />
            </span>
            <span className="min-w-0 flex-1 text-xs text-muted-foreground">变更</span>
            <span className="shrink-0 text-ui-caption tabular-nums">
              <span className="text-diff-added">+{formatDelta(totals.additions)}</span>
              <span className="ml-2 text-diff-removed">-{formatDelta(totals.deletions)}</span>
            </span>
            <ChevronRight className="h-4 w-4 text-muted-foreground/55" />
          </button>

          <Popover open={branchOpen} onOpenChange={onBranchOpenChange}>
            <PopoverTrigger asChild>
              <button
                type="button"
                data-testid="git-environment-branch"
                className="flex w-full items-center gap-2 rounded-md px-1.5 py-1.5 text-left transition-colors hover:bg-foreground/8"
              >
                <span className="flex h-6 w-6 items-center justify-center rounded-md bg-muted/65 text-muted-foreground">
                  <GitBranch className="h-3 w-3" />
                </span>
                <span className="min-w-0 flex-1">
                  <TooltipHint content={currentBranch}>
                    <span className="block truncate text-xs text-foreground/88">{currentBranch}</span>
                  </TooltipHint>
                </span>
                <ChevronRight className="h-4 w-4 text-muted-foreground/55" />
              </button>
            </PopoverTrigger>
            <PopoverContent
              align="start"
              side="left"
              sideOffset={8}
              className="w-64 rounded-xl border-border/70 bg-popover/98 p-1.5 shadow-elevation"
            >
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/65" />
                <Input
                  value={branchQuery}
                  onChange={(event) => onBranchQueryChange(event.target.value)}
                  placeholder="搜索分支"
                  aria-label="搜索分支"
                  className="h-8 rounded-lg pl-8 text-xs"
                  autoFocus
                />
              </div>
              <div className="mt-2 max-h-56 overflow-y-auto border-t border-border pt-1.5">
                {filteredBranches.map((branch) => (
                  <button
                    key={branch.name}
                    type="button"
                    disabled={branchLoading || branch.current}
                    onClick={() => onCheckoutBranch(branch.name)}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground/82 transition-colors hover:bg-foreground/8 disabled:cursor-not-allowed disabled:opacity-55"
                  >
                    <GitBranch className={cn('h-3.5 w-3.5', branch.current ? 'text-primary' : 'text-muted-foreground')} />
                    <TooltipHint content={branch.name}>
                      <span className={cn('min-w-0 flex-1 truncate', branch.current && 'font-medium text-primary')}>
                        {branch.name}
                      </span>
                    </TooltipHint>
                    {branch.current && <span className="text-ui-micro text-muted-foreground">当前</span>}
                  </button>
                ))}
              </div>
              {branchError ? <p className="px-2 py-1 text-xs text-destructive">{branchError}</p> : null}
              <div className="mt-1.5 border-t border-border pt-1.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 w-full justify-start gap-2 px-2 text-xs"
                  onClick={onOpenBranchDialog}
                >
                  <Plus className="h-3.5 w-3.5" />
                  创建并检出新分支...
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="git-environment-graph"
                  className="mt-0.5 h-7 w-full justify-start gap-2 px-2 text-xs"
                  onClick={onOpenGitGraph}
                >
                  <GitGraph className="h-3.5 w-3.5" />
                  Git 图谱
                </Button>
              </div>
            </PopoverContent>
          </Popover>

          <button
            type="button"
            data-testid="git-environment-commit"
            onClick={onCommitOrPush}
            disabled={!commitOrPushEnabled}
            className="flex w-full items-center gap-2 rounded-md px-1.5 py-1.5 text-left transition-colors hover:bg-foreground/8 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <span className="flex h-6 w-6 items-center justify-center rounded-md bg-muted/65 text-muted-foreground">
              <GitCommitHorizontal className="h-3 w-3" />
            </span>
            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">提交或推送</span>
            <ChevronRight className="h-4 w-4 text-muted-foreground/55" />
          </button>
        </>
      ) : null}

      {gitLoadState === 'unavailable' ? (
        <p
          data-testid="git-environment-unavailable"
          className="px-2.5 py-2 text-xs leading-relaxed text-muted-foreground/70"
        >
          {unavailableMessage ?? '当前项目不是 Git 仓库'}
        </p>
      ) : null}
    </div>
  );
}

/** 面板里的动作（打开变更、点子智能体）在浮层档下要把浮层收起；钉住的档位不收。 */
function closeSummaryPopover() {
  useSummaryPanelStore.getState().setPopoverOpen(false);
}

const EMPTY_TOTALS: GitEnvironmentTotals = { additions: 0, deletions: 0 };

/** 摘要面板的正文：环境信息 / 任务 / 子智能体。
 *
 * 它被两张面共用 —— 窄档的浮层（`GitEnvironmentPopover` 的 PopoverContent）与
 * 宽档钉在对话右侧的内联面（`SummaryPanelSurface`）。环境信息不再跟着正文挂载
 * 走，而是从按项目缓存的应用级 store 读（见 `gitEnvironmentStore`）：正文挂载时
 * 只 `ensure` 一次（无缓存才取），因此两种面、反复开关都复用同一份快照。
 */
export function SummaryPanelBody({
  projectPath,
  todos = [],
  onOpenReview,
  onOpenSubagent,
}: {
  projectPath: string;
  todos?: TodoItem[];
  /** 打开「变更」之后要做的动作；缺省什么都不做（钉住的面板留在原地）。 */
  onOpenReview?: () => void;
  /** 点开某个子智能体之后要做的动作；缺省什么都不做。 */
  onOpenSubagent?: () => void;
}) {
  const activeSessionId = useSessionStore((state) => state.activeSessionId);
  const openReviewTab = useSidePanelStore((state) => state.openReviewTab);
  const [branchOpen, setBranchOpen] = useState(false);
  const [branchQuery, setBranchQuery] = useState('');
  const [branchLoading, setBranchLoading] = useState(false);
  const [branchDialogOpen, setBranchDialogOpen] = useState(false);
  const [commitDialogOpen, setCommitDialogOpen] = useState(false);
  const [pushDialogOpen, setPushDialogOpen] = useState(false);
  const [graphDialogOpen, setGraphDialogOpen] = useState(false);
  const [branchError, setBranchError] = useState<string | null>(null);
  const ensureEnvironment = useGitEnvironmentStore((state) => state.ensure);
  const refreshEnvironment = useGitEnvironmentStore((state) => state.refresh);
  const environmentEntry = useGitEnvironmentStore((state) =>
    projectPath ? state.entries[projectPath] : undefined,
  );

  // 挂载 / 项目切换时 ensure：命中缓存立刻秒显，未缓存才取一次。
  useEffect(() => {
    void ensureEnvironment(projectPath);
  }, [ensureEnvironment, projectPath]);

  const repositoryState = environmentEntry?.repositoryState ?? null;
  const totals = environmentEntry?.totals ?? EMPTY_TOTALS;
  const gitLoadState: GitEnvironmentLoadState = environmentEntry?.status ?? 'loading';
  const unavailableMessage = environmentEntry?.unavailableMessage ?? null;

  const currentBranch = repositoryState?.detached
    ? 'detached HEAD'
    : repositoryState?.currentBranch ?? '无分支';
  const filteredBranches = useMemo(() => {
    const query = branchQuery.trim().toLowerCase();
    if (!query) return repositoryState?.branches ?? [];
    return (repositoryState?.branches ?? []).filter((branch) => branch.name.toLowerCase().includes(query));
  }, [branchQuery, repositoryState?.branches]);

  const checkoutBranch = async (branchName: string) => {
    if (!projectPath || branchName === repositoryState?.currentBranch) return;
    setBranchLoading(true);
    setBranchError(null);
    try {
      await daemonFacade.git.checkoutBranch(projectPath, branchName);
      setBranchOpen(false);
      await refreshEnvironment(projectPath);
    } catch (err) {
      setBranchError(formatErrorMessage(err));
    } finally {
      setBranchLoading(false);
    }
  };

  const createBranch = async (branchName: string, checkout: boolean) => {
    if (!projectPath) return;
    setBranchLoading(true);
    setBranchError(null);
    try {
      await daemonFacade.git.createBranch(projectPath, branchName, checkout);
      setBranchDialogOpen(false);
      setBranchOpen(false);
      await refreshEnvironment(projectPath);
    } catch (err) {
      setBranchError(formatErrorMessage(err));
    } finally {
      setBranchLoading(false);
    }
  };

  return (
    <>
      <EnvironmentSection
        gitLoadState={gitLoadState}
        unavailableMessage={unavailableMessage}
        totals={totals}
        currentBranch={currentBranch}
        branchOpen={branchOpen}
        onBranchOpenChange={setBranchOpen}
        branchQuery={branchQuery}
        onBranchQueryChange={setBranchQuery}
        filteredBranches={filteredBranches}
        branchLoading={branchLoading}
        branchError={branchError}
        onCheckoutBranch={(branchName) => void checkoutBranch(branchName)}
        onOpenReview={() => {
          openReviewTab(projectPath);
          onOpenReview?.();
        }}
        onOpenBranchDialog={() => {
          setBranchOpen(false);
          setBranchDialogOpen(true);
        }}
        commitOrPushEnabled={canCommitOrPush(repositoryState)}
        onCommitOrPush={() => setCommitDialogOpen(true)}
        onOpenGitGraph={() => {
          setBranchOpen(false);
          setGraphDialogOpen(true);
        }}
      />

      <TodoSection todos={todos} />

      <SubagentSection sessionId={activeSessionId} onOpenSubagent={() => onOpenSubagent?.()} />

      <GitBranchDialog
        open={branchDialogOpen}
        loading={branchLoading}
        error={branchError}
        onOpenChange={setBranchDialogOpen}
        onCreate={(branchName, checkout) => void createBranch(branchName, checkout)}
      />

      <GitCommitOrPushDialog
        projectPath={projectPath}
        state={repositoryState}
        totals={totals}
        open={commitDialogOpen}
        onOpenChange={setCommitDialogOpen}
        onRequestPush={() => {
          setCommitDialogOpen(false);
          setPushDialogOpen(true);
        }}
        onCompleted={() => void refreshEnvironment(projectPath)}
      />

      <GitPushConfirmDialog
        projectPath={projectPath}
        state={repositoryState}
        open={pushDialogOpen}
        onOpenChange={setPushDialogOpen}
        onCompleted={() => void refreshEnvironment(projectPath)}
      />

      <GitGraphDialog
        projectPath={projectPath}
        open={graphDialogOpen}
        onOpenChange={setGraphDialogOpen}
      />
    </>
  );
}

export function GitEnvironmentPopover({ projectPath, todos = [] }: { projectPath: string; todos?: TodoItem[] }) {
  // 档位决定这个按钮是「钉住」还是「开浮层」—— 与 Codex 的 HeaderButton 同构：
  // overlay 档渲染带 Popover 的按钮，其余档渲染一个纯粹的切换按钮。
  const availableWidth = useSummaryPanelStore((state) => state.availableWidth);
  const contentWidth = useSummaryPanelStore((state) => state.contentWidth);
  const panelWidth = useSummaryPanelStore((state) => state.panelWidth);
  const isPinned = useSummaryPanelStore((state) => state.isPinned);
  const isPopoverOpen = useSummaryPanelStore((state) => state.isPopoverOpen);
  const toggle = useSummaryPanelStore((state) => state.toggle);
  const setPopoverOpen = useSummaryPanelStore((state) => state.setPopoverOpen);

  const { displayMode } = useMemo(
    () => summaryPanelViewOf({ availableWidth, contentWidth, panelWidth, isPinned, isPopoverOpen }),
    [availableWidth, contentWidth, panelWidth, isPinned, isPopoverOpen],
  );

  const isOverlay = displayMode === 'overlay';
  const hint = isOverlay
    ? (isPopoverOpen ? '收起摘要' : '展开摘要')
    : (isPinned ? '取消钉住摘要' : '钉住摘要');

  const triggerButton = (
    <button
      type="button"
      data-testid="git-environment-trigger"
      aria-label={hint}
      aria-pressed={isOverlay ? isPopoverOpen : isPinned}
      onClick={toggle}
      className={cn(
        'flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-foreground transition-colors duration-fast hover:bg-foreground/8 hover:text-foreground data-[state=open]:bg-foreground/8 data-[state=open]:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/40',
        !isOverlay && isPinned && 'bg-foreground/8',
      )}
    >
      <SlidersHorizontal className="h-3.5 w-3.5" />
    </button>
  );

  return (
    <>
      {isOverlay ? (
        <Popover open={isPopoverOpen} onOpenChange={setPopoverOpen}>
          <TooltipHint content={hint}>
            <PopoverTrigger asChild>{triggerButton}</PopoverTrigger>
          </TooltipHint>
          <PopoverContent
            align="end"
            side="bottom"
            sideOffset={8}
            collisionPadding={8}
            // 宽度与内联面同源（store 里的 panelWidth = Codex 的 300）：
            // 跨档切换时面板只挪位置、不变宽窄。
            style={{ width: panelWidth }}
            data-testid="git-environment-popover"
            className="flex max-h-[var(--radix-popover-content-available-height)] flex-col overflow-hidden rounded-xl border-border/70 bg-popover/98 p-1.5 shadow-elevation"
          >
            <div
              data-testid="git-environment-scroll"
              className="min-h-0 overflow-y-auto overscroll-contain"
            >
              <SummaryPanelBody
                projectPath={projectPath}
                todos={todos}
                onOpenReview={closeSummaryPopover}
                onOpenSubagent={closeSummaryPopover}
              />
            </div>
          </PopoverContent>
        </Popover>
      ) : (
        <TooltipHint content={hint}>{triggerButton}</TooltipHint>
      )}
    </>
  );
}
