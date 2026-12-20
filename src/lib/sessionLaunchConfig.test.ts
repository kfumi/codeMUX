import { describe, expect, it } from 'vitest';
import type { AppConfig } from '../types/config';
import {
  resolveConfiguredContextWindow,
  resolveConfiguredPermissionConfig,
} from './sessionLaunchConfig';

const mockConfig = {
  agent_configs: {
    claude_code: { permission_config: { mode: 'default' } },
    codex: { permission_config: { workflowMode: 'auto' } },
    opencode: { permission_config: { permission: 'ask' } },
    pi: { permission_config: { executionMode: 'confirm_before_edit' } },
  },
} as unknown as AppConfig;

describe('sessionLaunchConfig', () => {
  it('resolves configured permission_config for every Agent Kind including opencode', () => {
    expect(resolveConfiguredPermissionConfig(mockConfig, 'claude_code')).toEqual({ mode: 'default' });
    expect(resolveConfiguredPermissionConfig(mockConfig, 'codex')).toEqual({ workflowMode: 'auto' });
    expect(resolveConfiguredPermissionConfig(mockConfig, 'opencode')).toEqual({ permission: 'ask' });
    expect(resolveConfiguredPermissionConfig(mockConfig, 'pi')).toEqual({ executionMode: 'confirm_before_edit' });
    expect(resolveConfiguredPermissionConfig(null, 'opencode')).toBeUndefined();
  });

  it('resolves advisory context windows without inventing a fallback for free models', () => {
    expect(
      resolveConfiguredContextWindow({
        agentKind: 'claude_code',
        isFreeModel: false,
        freeCatalogContextWindow: 128_000,
        freeListContextWindow: 64_000,
        profileContextWindow: 200_000,
      }),
    ).toBeNull();

    expect(
      resolveConfiguredContextWindow({
        agentKind: 'opencode',
        isFreeModel: true,
        freeCatalogContextWindow: null,
        freeListContextWindow: 64_000,
        profileContextWindow: 200_000,
      }),
    ).toBe(64_000);

    expect(
      resolveConfiguredContextWindow({
        agentKind: 'opencode',
        isFreeModel: true,
        freeCatalogContextWindow: null,
        freeListContextWindow: null,
        profileContextWindow: 200_000,
      }),
    ).toBeNull();

    expect(
      resolveConfiguredContextWindow({
        agentKind: 'codex',
        isFreeModel: false,
        freeCatalogContextWindow: null,
        freeListContextWindow: null,
        profileContextWindow: 272_000,
      }),
    ).toBe(272_000);
  });
});
