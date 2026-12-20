/**
 * Canonical write-operation kinds used by sidecar runtimes when deciding
 * whether a tool call needs a pre-mutation `file_snapshot` baseline read.
 *
 * Turn artifact aggregation itself lives solely in the Rust daemon
 * (`crates/daemon/src/agent/turn_artifact_summary.rs`).
 */
export type MutationKind = 'write' | 'edit' | 'apply_patch';

const TOOL_NAME_ALIASES: Record<string, MutationKind> = {
  write: 'write',
  write_file: 'write',
  writefile: 'write',
  write_to_file: 'write',
  create_file: 'write',
  save_file: 'write',

  edit: 'edit',
  edit_file: 'edit',
  editfile: 'edit',
  update_file: 'edit',
  replace_in_file: 'edit',
  str_replace: 'edit',
  multiedit: 'edit',
  multi_edit: 'edit',
  batch_edit: 'edit',

  apply_patch: 'apply_patch',
  applypatch: 'apply_patch',
  patch: 'apply_patch',
  apply_diff: 'apply_patch',
};

const MUTATION_TOOL_PATTERN =
  /^(write|edit|multi_?edit|apply[_\s-]?patch|applypatch|patch|create_?file)$/;

function canonicalizeToolName(name: string): string {
  const trimmed = name.trim().toLowerCase();
  if (!trimmed) return '';
  return trimmed
    .replace(/[\s-]+/g, '_')
    .replace(/^mcp__[^_]+__/, '')
    .replace(/[^a-z0-9_]/g, '');
}

export function resolveMutationKind(toolName: string): MutationKind | null {
  const canonical = canonicalizeToolName(toolName);
  if (!canonical) return null;
  const direct = TOOL_NAME_ALIASES[canonical];
  if (direct) return direct;
  const match = MUTATION_TOOL_PATTERN.exec(canonical);
  if (!match) return null;
  const token = match[1];
  if (token.startsWith('apply') || token === 'patch') return 'apply_patch';
  if (token.startsWith('edit') || token.startsWith('multi')) return 'edit';
  return 'write';
}
