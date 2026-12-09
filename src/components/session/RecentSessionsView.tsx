import { Fragment, useMemo } from 'react';

import type { Session } from '../../types/session';
import { timelineDateHeadings } from '../../lib/sidebarTimeline';
import { SessionItem } from './SessionItem';

interface RecentSessionsViewProps {
  sessions: readonly Session[];
  activeSessionId: string | null;
  onSelectSession: (sessionId: string) => void;
  onToggleSessionPinned: (sessionId: string, pinned: boolean) => void;
  onArchiveSession: (sessionId: string) => void;
  onDeleteSession: (sessionId: string, options?: { deleteNative?: boolean }) => void;
  onRenameSession: (sessionId: string, title: string) => void;
}

/**
 * 「最近更新」视图：把全部未归档会话压成一条按 `updated_at` 倒序的扁平列表，
 * 并在日期段之间插入标题。置顶不再单独分区 —— 这一视图只表达「最近动过」，
 * 行的置顶/归档/重命名等操作仍与项目视图一致。
 */
export function RecentSessionsView({
  sessions,
  activeSessionId,
  onSelectSession,
  onToggleSessionPinned,
  onArchiveSession,
  onDeleteSession,
  onRenameSession,
}: RecentSessionsViewProps) {
  const ordered = useMemo(
    () => [...sessions]
      .filter((session) => !session.is_archived)
      .sort((left, right) => Date.parse(right.updated_at) - Date.parse(left.updated_at)),
    [sessions],
  );

  const headings = useMemo(
    () => timelineDateHeadings(ordered.map((session) => Date.parse(session.updated_at))),
    [ordered],
  );

  if (ordered.length === 0) {
    return (
      <p className="px-2.5 py-1 text-ui-compact text-[hsl(var(--sidebar-fg-tertiary))]">
        暂无对话
      </p>
    );
  }

  return (
    <div className="space-y-0.5">
      {ordered.map((session, index) => (
        <Fragment key={session.id}>
          {headings[index] ? (
            <h3
              data-timeline-date-heading={headings[index]!.key}
              className="px-2.5 pb-1 pt-2 text-ui-caption font-medium text-[hsl(var(--sidebar-fg-tertiary))]"
            >
              {headings[index]!.label}
            </h3>
          ) : null}
          <SessionItem
            session={session}
            isActive={session.id === activeSessionId}
            onClick={() => onSelectSession(session.id)}
            onTogglePinned={(pinned) => onToggleSessionPinned(session.id, pinned)}
            onArchive={() => onArchiveSession(session.id)}
            onDelete={(options) => onDeleteSession(session.id, options)}
            onRename={(title) => onRenameSession(session.id, title)}
          />
        </Fragment>
      ))}
    </div>
  );
}
