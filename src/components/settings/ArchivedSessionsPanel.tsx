import { useEffect, useMemo, useState } from 'react';
import { Archive, FolderOpen, Search, Trash2, Undo2 } from 'lucide-react';

import { AgentBrandIcon } from '../agent/AgentBrandIcon';
import {
  getSessionDisplayTitle,
  resolveSessionTitle,
  shouldResolveStoredSessionTitle,
} from '../../lib/sessionTitle';
import { useProjectStore } from '../../stores/projectStore';
import { useSessionStore } from '../../stores/sessionStore';
import { allKinds, describeKind, supports } from '../../lib/agentKind';
import type { AgentKind } from '../../types/session';
import type { Session } from '../../types/session';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import { ConfirmDialog } from '../ui/confirm-dialog';
import { Input } from '../ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';

type SortMode = 'updated_at' | 'created_at' | 'title';


const ARCHIVED_DELETE_CONCURRENCY = 3;

export async function settleWithConcurrency<T, TResult>(
  items: readonly T[],
  concurrency: number,
  task: (item: T, index: number) => Promise<TResult>,
): Promise<PromiseSettledResult<TResult>[]> {
  if (items.length === 0) return [];

  const results = new Array<PromiseSettledResult<TResult>>(items.length);
  const normalizedConcurrency = Number.isFinite(concurrency) ? Math.floor(concurrency) : 1;
  const workerCount = Math.min(items.length, Math.max(1, normalizedConcurrency));
  let nextIndex = 0;

  const worker = async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      try {
        results[index] = { status: 'fulfilled', value: await task(items[index], index) };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}
function formatDateTime(value: string | null | undefined): string {
  if (!value) return '未知时间';
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(value));
}


function sortSessions(sessions: Session[], sortMode: SortMode): Session[] {
  return [...sessions].sort((a, b) => {
    if (sortMode === 'title') {
      return getSessionDisplayTitle(a.title).localeCompare(getSessionDisplayTitle(b.title), 'zh-Hans-CN');
    }
    const left = Date.parse(sortMode === 'created_at' ? a.created_at : a.updated_at);
    const right = Date.parse(sortMode === 'created_at' ? b.created_at : b.updated_at);
    return right - left;
  });
}

export function ArchivedSessionsPanel() {
  const archivedSessions = useSessionStore((state) => state.archivedSessions);
  const fetchArchivedSessions = useSessionStore((state) => state.fetchArchivedSessions);
  const unarchiveSession = useSessionStore((state) => state.unarchiveSession);
  const deleteSession = useSessionStore((state) => state.deleteSession);
  const removeDeletedSessions = useSessionStore((state) => state.removeDeletedSessions);
  const updateSessionTitle = useSessionStore((state) => state.updateSessionTitle);
  const projects = useProjectStore((state) => state.projects);
  const fetchProjects = useProjectStore((state) => state.fetchProjects);

  const [keyword, setKeyword] = useState('');
  const [sortMode, setSortMode] = useState<SortMode>('updated_at');
  const [projectId, setProjectId] = useState('all');
  const [agentKind, setAgentKind] = useState<'all' | AgentKind>('all');
  const [deleteTarget, setDeleteTarget] = useState<Session | null>(null);
  const [deleteNative, setDeleteNative] = useState(false);
  const [clearConfirm, setClearConfirm] = useState(false);
  const [clearDeleteNative, setClearDeleteNative] = useState(false);
  const [isClearing, setIsClearing] = useState(false);
  const [clearError, setClearError] = useState<string | null>(null);
  const [resolvedTitles, setResolvedTitles] = useState<Record<string, string>>({});

  useEffect(() => {
    fetchArchivedSessions();
    fetchProjects();
  }, [fetchArchivedSessions, fetchProjects]);

  useEffect(() => {
    let cancelled = false;
    const sessionsToResolve = archivedSessions.filter((session) => shouldResolveStoredSessionTitle(session.title));
    if (sessionsToResolve.length === 0) return undefined;

    void (async () => {
      const entries = await Promise.all(
        sessionsToResolve.map(async (session) => {
          const resolved = await resolveSessionTitle(session.id, session.agent_kind, session.title);
          if (resolved !== getSessionDisplayTitle(session.title)) {
            void updateSessionTitle(session.id, resolved);
          }
          return [session.id, resolved] as const;
        }),
      );
      if (!cancelled) {
        setResolvedTitles((current) => ({
          ...current,
          ...Object.fromEntries(entries),
        }));
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [archivedSessions, updateSessionTitle]);

  const filteredSessions = useMemo(() => {
    const query = keyword.trim().toLowerCase();
    const result = archivedSessions.filter((session) => {
      const displayTitle = resolvedTitles[session.id] ?? getSessionDisplayTitle(session.title);
      const agentLabel = describeKind(session.agent_kind)?.label ?? session.agent_kind;
      const matchesKeyword =
        !query ||
        displayTitle.toLowerCase().includes(query) ||
        session.id.toLowerCase().includes(query) ||
        agentLabel.toLowerCase().includes(query);
      const matchesProject = projectId === 'all' || session.project_id === projectId;
      const matchesAgent = agentKind === 'all' || session.agent_kind === agentKind;
      return matchesKeyword && matchesProject && matchesAgent;
    });
    return sortSessions(result, sortMode);
  }, [archivedSessions, keyword, projectId, agentKind, sortMode, resolvedTitles]);

  const clearSupportsNativeDelete = useMemo(
    () => filteredSessions.some((session) => supports(session.agent_kind, 'supports_native_delete')),
    [filteredSessions],
  );

  const handleDelete = async (session: Session) => {
    const success = await deleteSession(session.id, { deleteNative });
    if (success) {
      setDeleteTarget(null);
      setDeleteNative(false);
    }
  };

  const handleClearAll = async () => {
    setIsClearing(true);
    setClearError(null);
    const sessionsToDelete = [...filteredSessions];
    try {
      const results = await settleWithConcurrency(
        sessionsToDelete,
        ARCHIVED_DELETE_CONCURRENCY,
        (session) => deleteSession(session.id, { deferLocalUpdate: true, deleteNative: clearDeleteNative }),
      );
      const deletedIds = results.flatMap((result, index) =>
        result.status === 'fulfilled' && result.value ? [sessionsToDelete[index].id] : [],
      );
      const failedSessions = results.flatMap((result, index) =>
        result.status === 'rejected' || !result.value ? [sessionsToDelete[index]] : [],
      );

      removeDeletedSessions(deletedIds);
      if (failedSessions.length > 0) {
        const failedTitles = failedSessions.map((session) => `“${getSessionDisplayTitle(session.title)}”`);
        setClearError(
          `已删除 ${deletedIds.length} 个，${failedSessions.length} 个删除失败：${failedTitles.join('、')}`,
        );
      } else {
        setClearConfirm(false);
        setClearDeleteNative(false);
      }
    } finally {
      setIsClearing(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-end">
        <Button
          variant="destructive"
          size="sm"
          className="gap-2"
          onClick={() => setClearConfirm(true)}
          disabled={filteredSessions.length === 0}
        >
          <Trash2 className="h-4 w-4" />
          全部删除
        </Button>
      </div>

      {clearError && (
        <div role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-ui-caption text-destructive">
          {clearError}
        </div>
      )}

      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
        <div className="relative md:col-span-2 xl:col-span-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            placeholder="搜索已归档对话"
            className="h-8 pl-8"
          />
        </div>
        <Select value={agentKind} onValueChange={(value) => setAgentKind(value as 'all' | AgentKind)}>
          <SelectTrigger size="sm" className="w-full">
            <SelectValue placeholder="智能体" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">全部智能体</SelectItem>
            {/* 归档筛选覆盖历史：含未接入的 kind（导入的历史会话可能是它们）。 */}
            {allKinds().map((agent) => (
              <SelectItem key={agent.kind} value={agent.kind}>
                {agent.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={sortMode} onValueChange={(value) => setSortMode(value as SortMode)}>
          <SelectTrigger size="sm" className="w-full">
            <SelectValue placeholder="排序方式" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="updated_at">更新时间</SelectItem>
            <SelectItem value="created_at">创建时间</SelectItem>
            <SelectItem value="title">按字母顺序</SelectItem>
          </SelectContent>
        </Select>
        <Select value={projectId} onValueChange={setProjectId}>
          <SelectTrigger size="sm" className="w-full">
            <SelectValue placeholder="项目" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">全部项目</SelectItem>
            {projects.map((project) => (
              <SelectItem key={project.id} value={project.id}>
                {project.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="overflow-hidden rounded-xl border border-border bg-[hsl(var(--surface-1))]">
        <div className="flex items-center justify-between border-b border-border/40 px-4 py-3 text-sm text-foreground">
          <span>{filteredSessions.length} 个对话</span>
          <span className="flex items-center gap-1.5">
            <FolderOpen className="h-4 w-4" />
            归档列表
          </span>
        </div>

        <div className="max-h-[52vh] overflow-auto">
          {filteredSessions.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 px-4 py-12 text-sm text-muted-foreground">
              <Archive className="h-8 w-8 text-muted-foreground" />
              没有匹配的已归档对话
            </div>
          ) : (
            filteredSessions.map((session) => {
              const displayTitle = resolvedTitles[session.id] ?? getSessionDisplayTitle(session.title);
              const agentDef = describeKind(session.agent_kind);
              const agentLabel = agentDef?.label ?? session.agent_kind;

              return (
                <div key={session.id} className="border-b border-border/55 px-4 py-3 last:border-b-0">
                  <div className="flex min-w-0 items-center gap-3">
                    <div
                      className="min-w-0 flex-1 truncate text-sm font-medium text-foreground"
                      title={displayTitle}
                    >
                      {displayTitle}
                    </div>
                    <div className="flex shrink-0 items-center">
                      <Button variant="ghost" size="sm" className="gap-1.5 text-destructive hover:text-destructive" onClick={() => setDeleteTarget(session)}>
                        <Trash2 className="h-4 w-4" />
                      </Button>
                      <Button variant="ghost" size="sm" className="gap-1.5" onClick={() => unarchiveSession(session.id)}>
                        <Undo2 className="h-4 w-4" />
                        取消归档
                      </Button>
                    </div>
                  </div>
                  <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                    <span className="inline-flex min-w-0 items-center gap-1">
                      {agentDef ? (
                        <>
                          <AgentBrandIcon brandIcon={agentDef.brandIcon} fallbackLabel={agentDef.label} size="sm" />
                          <span className="truncate">{agentLabel}</span>
                        </>
                      ) : (
                        <span className="truncate">{agentLabel}</span>
                      )}
                    </span>
                    <span>创建 {formatDateTime(session.created_at)}</span>
                    <span>更新 {formatDateTime(session.updated_at)}</span>
                    {session.project_id && (
                      <span className="inline-flex items-center gap-1">
                        <FolderOpen className="h-3 w-3" />
                        {projects.find((project) => project.id === session.project_id)?.name ?? session.project_id}
                      </span>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      <ConfirmDialog
        open={!!deleteTarget}
        onOpenChange={(open) => {
          if (!open) {
            setDeleteTarget(null);
            setDeleteNative(false);
          }
        }}
        title="删除归档对话"
        description={`确定要删除"${deleteTarget ? (resolvedTitles[deleteTarget.id] ?? getSessionDisplayTitle(deleteTarget.title)) : ''}"吗？此操作不可撤销。`}
        bodyContent={
          deleteTarget && supports(deleteTarget.agent_kind, 'supports_native_delete') ? (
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
        onConfirm={() => deleteTarget ? handleDelete(deleteTarget) : undefined}
        overlayClassName="z-230"
      />

      <ConfirmDialog
        open={clearConfirm}
        onOpenChange={(open) => {
          if (!open && !isClearing) {
            setClearConfirm(false);
            setClearDeleteNative(false);
          }
        }}
        title="全部删除"
        description={`确定要删除当前筛选结果中的 ${filteredSessions.length} 个已归档对话吗？此操作不可撤销。`}
        bodyContent={
          clearSupportsNativeDelete ? (
            <label className="flex cursor-pointer items-center gap-2 text-ui-compact text-foreground">
              <Checkbox
                checked={clearDeleteNative}
                onCheckedChange={(checked) => setClearDeleteNative(checked === true)}
              />
              同时删除原生会话记录
            </label>
          ) : null
        }
        confirmLabel="全部删除"
        variant="destructive"
        onConfirm={handleClearAll}
        loading={isClearing}
        overlayClassName="z-230"
      />
    </div>
  );
}
