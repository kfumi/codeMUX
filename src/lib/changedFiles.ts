import { countDiffLines } from './diffStats';
import { normalizeFilePath } from '../stores/previewStore';
import type { ChangedFile } from '../types/agent';
import type { AgentMessage } from '../stores/agentStore';

export type FileOriginalSnapshot = { content: string; isNew: boolean; toolUseId?: string };

function findOriginalSnapshotKey(
  originals: Record<string, FileOriginalSnapshot>,
  filePath: string,
): string | undefined {
  const normalized = normalizeFilePath(filePath).toLowerCase();
  for (const key of Object.keys(originals)) {
    if (normalizeFilePath(key).toLowerCase() === normalized) {
      return key;
    }
  }
  return undefined;
}

export function preserveFirstOriginalSnapshot(
  originals: Record<string, FileOriginalSnapshot>,
  filePath: string,
  snapshot: FileOriginalSnapshot,
): Record<string, FileOriginalSnapshot> {
  const existingKey = findOriginalSnapshotKey(originals, filePath);
  if (existingKey) return originals;
  return {
    ...originals,
    [filePath]: snapshot,
  };
}

/**
 * Un-acknowledge any files touched by new edits/writes since last save and
 * persist the updated set in `localStorage`. Returns the original Set
 * reference when nothing changed.
 */
export function unacknowledgeChangedFilePaths(
  sessionId: string,
  acknowledged: Set<string> | undefined,
  rawPaths: ReadonlyArray<string | undefined>,
): Set<string> | undefined {
  if (!acknowledged || acknowledged.size === 0 || rawPaths.length === 0) {
    return acknowledged;
  }
  let next: Set<string> | undefined;
  for (const rawPath of rawPaths) {
    if (!rawPath) continue;
    const normalized = normalizeFilePath(rawPath);
    if ((next ?? acknowledged).has(normalized)) {
      if (!next) next = new Set(acknowledged);
      next.delete(normalized);
    }
  }
  if (!next) return acknowledged;
  try {
    localStorage.setItem(`acknowledged-files-${sessionId}`, JSON.stringify(Array.from(next)));
  } catch {
    // Ignore storage quota/access errors.
  }
  return next;
}

/**
 * Normalizes an edit tool's hunks. Handles pi's `{ edits: [{ oldText, newText }] }`
 * shape alongside the flat `old_string`/`new_string` (Claude/OpenCode) shape.
 */
export function extractEditHunks(
  input: Record<string, unknown> | undefined,
): Array<{ oldString: string; newString: string }> | null {
  if (!input) return null;

  const edits = input.edits;
  if (Array.isArray(edits)) {
    const hunks: Array<{ oldString: string; newString: string }> = [];
    for (const entry of edits) {
      if (!entry || typeof entry !== 'object') continue;
      const record = entry as Record<string, unknown>;
      const oldString = record.oldText ?? record.old_string ?? record.oldString;
      const newString = record.newText ?? record.new_string ?? record.newString;
      if (typeof oldString !== 'string' || typeof newString !== 'string') continue;
      hunks.push({ oldString, newString });
    }
    return hunks.length ? hunks : null;
  }

  const oldString = input.old_string ?? input.oldString;
  const newString = input.new_string ?? input.newString;
  if (typeof oldString === 'string' && typeof newString === 'string') {
    return [{ oldString, newString }];
  }

  return null;
}

export function extractChangedFilesFromEvents(
  events: AgentMessage[],
  acknowledged?: Set<string>,
  originals?: Record<string, FileOriginalSnapshot>,
): ChangedFile[] {
  const fileMap = new Map<string, ChangedFile>();
  let effectiveOriginals = originals;

  for (const evt of events) {
    if (evt.kind !== 'file_snapshot') continue;
    effectiveOriginals = preserveFirstOriginalSnapshot(
      effectiveOriginals || {},
      evt.data.file_path,
      {
        content: evt.data.original_content,
        isNew: evt.data.is_new,
        toolUseId: evt.data.tool_use_id,
      },
    );
  }

  const normalizedOriginals = new Map<string, FileOriginalSnapshot>();
  const originalsByToolId = new Map<string, { content: string; isNew: boolean }>();
  const originalsBySuffix = new Map<string, FileOriginalSnapshot>();
  if (effectiveOriginals) {
    for (const [k, v] of Object.entries(effectiveOriginals)) {
      const normalized = normalizeFilePath(k);
      normalizedOriginals.set(normalized, v);
      if (v.toolUseId) {
        originalsByToolId.set(v.toolUseId, v);
      }
      const lower = normalized.toLowerCase();
      originalsBySuffix.set(lower, v);
      const driveMatch = lower.match(/^[a-z]:\\(.+)$/);
      if (driveMatch) {
        originalsBySuffix.set(driveMatch[1], v);
      }
    }
  }

  const findSnapshot = (filePath: string, toolUseId?: string) => {
    const normalized = normalizeFilePath(filePath);
    const exact = normalizedOriginals.get(normalized);
    if (exact) return exact;
    if (toolUseId) {
      const byId = originalsByToolId.get(toolUseId);
      if (byId) return byId;
    }
    const lower = normalized.toLowerCase();
    for (const [suffix, val] of originalsBySuffix) {
      if (suffix.endsWith(lower) || lower.endsWith(suffix)) return val;
    }
    return undefined;
  };

  for (const evt of events) {
    if (evt.kind !== 'assistant') continue;
    const blocks = Array.isArray(evt.data?.message?.content) ? evt.data.message.content : [];

    for (const block of blocks) {
      if (block?.type !== 'tool_use' || !block.name) continue;
      const input = block.input as Record<string, unknown>;
      const toolName = block.name.toLowerCase();

      if (toolName === 'write') {
        const rawPath = (input?.file_path ?? input?.filePath ?? input?.path) as string;
        const fileContent = input?.content as string;
        if (!rawPath || typeof fileContent !== 'string') continue;
        const filePath = normalizeFilePath(rawPath);
        const toolUseId = block.id as string | undefined;

        const existing = fileMap.get(filePath);
        if (existing) {
          existing.currentContent = fileContent;
          existing._pendingEdits = undefined;
          const orig = existing.originalContent ?? '';
          const { additions, deletions } = countDiffLines(orig, fileContent);
          existing.additions = additions;
          existing.deletions = deletions;
        } else {
          const snapshot = findSnapshot(rawPath, toolUseId);
          const origContent = snapshot?.content ?? '';
          const isNew = snapshot?.isNew ?? true;
          const { additions, deletions } = countDiffLines(origContent, fileContent);
          fileMap.set(filePath, {
            path: filePath,
            isNew,
            originalContent: origContent,
            currentContent: fileContent,
            additions,
            deletions,
          });
        }
      }

      if (toolName === 'edit') {
        const rawPath = (input?.file_path ?? input?.filePath ?? input?.path) as string;
        const hunks = extractEditHunks(input);
        if (!rawPath || !hunks) continue;
        const filePath = normalizeFilePath(rawPath);
        const toolUseId = block.id as string | undefined;

        const applyHunks = (content: string) => {
          let next = content;
          for (const { oldString, newString } of hunks) {
            const idx = next.indexOf(oldString);
            if (idx !== -1) {
              next = next.slice(0, idx) + newString + next.slice(idx + oldString.length);
            }
          }
          return next;
        };

        const existing = fileMap.get(filePath);
        if (existing) {
          if (existing.currentContent) {
            existing.currentContent = applyHunks(existing.currentContent);
            const orig = existing.originalContent ?? '';
            const { additions, deletions } = countDiffLines(orig, existing.currentContent);
            existing.additions = additions;
            existing.deletions = deletions;
          } else {
            (existing._pendingEdits ||= []).push(...hunks);
          }
        } else {
          const snapshot = findSnapshot(rawPath, toolUseId);
          if (snapshot) {
            const current = applyHunks(snapshot.content);
            const { additions, deletions } = countDiffLines(snapshot.content, current);
            fileMap.set(filePath, {
              path: filePath,
              isNew: false,
              originalContent: snapshot.content,
              currentContent: current,
              additions,
              deletions,
            });
          } else {
            fileMap.set(filePath, {
              path: filePath,
              isNew: false,
              originalContent: undefined,
              currentContent: '',
              additions: 0,
              deletions: 0,
              _pendingEdits: [...hunks],
            });
          }
        }
      }
    }
  }

  const allFiles = Array.from(fileMap.values());
  if (acknowledged && acknowledged.size > 0) {
    return allFiles.filter((f) => !acknowledged.has(f.path));
  }
  return allFiles;
}
