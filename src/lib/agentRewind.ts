import { isInterruptMarker } from './timeline/agentEventParsing';
import type { AgentUserMessageLocator } from '../types/agent';
import type { AgentKind } from '../types/session';
import type { AgentMessage } from '../stores/agentStore';

/** Static rewind capability declaration per agent kind (files/both reserved for a later phase). */
export type RewindMode = 'conversation' | 'files' | 'both';

export const AGENT_REWIND_CAPABILITIES: Record<
  AgentKind,
  {
    conversation: boolean;
    files: boolean;
    both: boolean;
  }
> = {
  claude_code: { conversation: true, files: true, both: true },
  codex: { conversation: true, files: false, both: false },
  gemini_cli: { conversation: false, files: false, both: false },
  opencode: { conversation: true, files: false, both: false },
  // pi 经 sidecar 原生 fork 实现会话树 rewind（无文件快照，不支持 files/both）。
  pi: { conversation: true, files: false, both: false },
};

export function supportsRewindMode(agentKind: AgentKind | undefined, mode: RewindMode): boolean {
  if (!agentKind) {
    return false;
  }
  return AGENT_REWIND_CAPABILITIES[agentKind][mode];
}

export function isRewindableUserEvent(
  event: AgentMessage,
): event is Extract<AgentMessage, { kind: 'user' }> {
  if (event.kind !== 'user') {
    return false;
  }
  if (isInterruptMarker(event.data.content)) {
    return false;
  }
  return event.data.content.trim().length > 0 || (event.data.attachments?.length ?? 0) > 0;
}

export function getRewindableUserIndex(events: AgentMessage[]): number {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (isRewindableUserEvent(event)) {
      return index;
    }
  }
  return -1;
}

export function hasStrongRewindLocator(locator: AgentUserMessageLocator | undefined): boolean {
  return Boolean(
    locator?.providerMessageId?.trim() ||
      typeof locator?.lineIndex === 'number' ||
      typeof locator?.sourceEventIndex === 'number',
  );
}

export function isMissingRewindTargetError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : String((error as { message?: unknown })?.message ?? error);
  return /Target rewind user message not found/i.test(message);
}
