import type { AppConfig } from '../types/provider';
import type { AgentKind } from '../types/session';

/**
 * Resolve the configured default `permission_config` for an Agent Kind.
 * Centralizes the per-kind branching shared by `AgentPanel` and
 * `NewSessionPanel` so no panel can silently omit a kind (e.g. `opencode`).
 */
export function resolveConfiguredPermissionConfig(
  config: AppConfig | null | undefined,
  agentKind: AgentKind,
): unknown {
  if (!config) return undefined;
  switch (agentKind) {
    case 'codex':
      return config.agent_configs.codex?.permission_config;
    case 'opencode':
      return config.agent_configs.opencode?.permission_config;
    case 'pi':
      return config.agent_configs.pi?.permission_config;
    default:
      return config.agent_configs.claude_code.permission_config;
  }
}

/**
 * Resolve the advisory context window for the active selection (ADR 0015 / 0017).
 * Never guesses a fallback denominator when free-model catalog entries are missing.
 */
export function resolveConfiguredContextWindow(params: {
  agentKind: AgentKind;
  isFreeModel: boolean;
  freeCatalogContextWindow: number | null;
  freeListContextWindow: number | null;
  profileContextWindow: number | null;
}): number | null {
  const {
    agentKind,
    isFreeModel,
    freeCatalogContextWindow,
    freeListContextWindow,
    profileContextWindow,
  } = params;
  if (agentKind !== 'codex' && agentKind !== 'opencode' && agentKind !== 'pi') {
    return null;
  }
  if (isFreeModel) {
    return freeCatalogContextWindow ?? freeListContextWindow ?? null;
  }
  return profileContextWindow;
}
