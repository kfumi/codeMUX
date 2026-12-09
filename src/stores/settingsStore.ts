import { create } from 'zustand';
import type {
  AgentConfigMap,
  AgentConfigUpdateMap,
  AppConfig,
  GitSettings,
  ImageRecognitionConfig,
  KeybindingsSettings,
  ModelProvider,
  NotificationSettings,
  Theme,
  BrowserControlSettings,
  ImmediateRunMode,
} from '../types/provider';
import { daemonFacade } from '../lib/facades/daemon-facade';
import { useNewSessionStore } from './newSessionStore';
import { getDefaultAgentKind } from '../lib/agentKind';
import type { AgentKind } from '../types/session';
import { normalizeNotificationSettings } from '../lib/notificationSettings';
import { normalizeGitSettings } from '../lib/gitSettings';
import { normalizeBrowserControl } from '../lib/browserControl';
import { normalizeComputerUse, type ComputerUseSettings } from '../lib/computerUseSettings';
import { normalizeOpenTarget, type OpenTarget } from '../lib/openTargets';
import { normalizeImmediateRunMode } from '../lib/agentSteer';
import { getActiveModelProvider } from '../lib/modelProviders';
import { setTheme as setAppearanceTheme } from '../lib/appearance';

/**
 * 把主题交给外观模块。主题是 daemon 配置的一部分，但**应用**外观不是 ——
 * 模块自己知道怎么合并 theme 与 prefs、怎么在配置未到时回落。
 *
 * 曾经这里有一份 `applyThemeLocally`：自己判深浅、自己同步 chrome、自己缓存。
 * 那是「明暗是什么」的第三份实现（另两份在 appearance.ts 与 themeBoot.ts），
 * 且它不看 boot 缓存 —— 配置未到时按系统偏好算，而 prefs 那条路径按 boot 缓存算，
 * 于是会出现深色 class + 亮色强调色。
 */
export function applyThemeLocally(theme: Theme) {
  setAppearanceTheme(theme);
}

interface SettingsState {
  config: AppConfig | null;
  isLoading: boolean;
  error: string | null;
  fetchConfig: () => Promise<void>;
  setTheme: (theme: Theme) => Promise<void>;
  setCompactAiOutput: (enabled: boolean) => Promise<void>;
  setDebugLogging: (enabled: boolean) => Promise<void>;
  setDeveloperMode: (enabled: boolean) => Promise<void>;
  setImmediateRunMode: (mode: ImmediateRunMode) => Promise<void>;
  setAttachmentEnrichment: (enrichment: ImageRecognitionConfig) => Promise<void>;
  setDefaultOpenTarget: (target: OpenTarget) => Promise<void>;
  setNotificationSettings: (settings: NotificationSettings) => Promise<void>;
  setGitSettings: (settings: GitSettings) => Promise<void>;
  setKeybindings: (keybindings: KeybindingsSettings) => Promise<void>;
  setBrowserControl: (settings: BrowserControlSettings) => Promise<void>;
  setComputerUse: (settings: ComputerUseSettings) => Promise<void>;
  setActiveProvider: (providerId: string) => Promise<void>;
  upsertModelProvider: (provider: ModelProvider) => Promise<void>;
  deleteModelProvider: (providerId: string) => Promise<void>;
  setModelProviderEnabled: (providerId: string, enabled: boolean) => Promise<void>;
  instantiateBuiltinTemplate: (templateId: string) => Promise<ModelProvider>;
  testModelProvider: (apiKey: string, baseUrl: string) => Promise<string>;
  getActiveProvider: () => ModelProvider | null;
  getDefaultAgentKind: () => AgentKind;
  setDefaultAgentKind: (agentKind: AgentKind) => Promise<void>;
  updateAgentConfig: <T extends keyof AgentConfigMap>(agentKind: T, config: AgentConfigUpdateMap[T]) => Promise<void>;
}

type SettingsSet = (
  partial: Partial<SettingsState> | ((state: SettingsState) => Partial<SettingsState>),
) => void;
type SettingsGet = () => SettingsState;

/**
 * 通用乐观更新：先把新值落进本地 config，写入 daemon 失败时回滚旧值并记录
 * error。compact_ai_output / debug_logging / developer_mode 这类布尔开关共用
 * 同一个「乐观更新 + 失败回滚」形状，抽到这里避免逐字段复制。
 */
async function optimisticUpdate<K extends keyof AppConfig>(
  set: SettingsSet,
  get: SettingsGet,
  key: K,
  value: AppConfig[K],
  persist: (value: AppConfig[K]) => Promise<void>,
): Promise<void> {
  const previous = get().config?.[key];
  set((state) => ({
    config: state.config ? ({ ...state.config, [key]: value } as AppConfig) : state.config,
    error: null,
  }));
  try {
    await persist(value);
  } catch (error) {
    set((state) => ({
      config: state.config ? ({ ...state.config, [key]: previous } as AppConfig) : state.config,
      error: String(error),
    }));
  }
}

export const useSettingsStore = create<SettingsState>((set, get) => ({
  config: null,
  isLoading: false,
  error: null,

  fetchConfig: async () => {
    set({ isLoading: true, error: null });
    try {
      const rawConfig = await daemonFacade.config.get();
      const config: AppConfig = {
        ...rawConfig,
        model_providers: rawConfig.model_providers ?? [],
        default_open_target: normalizeOpenTarget(rawConfig.default_open_target),
        immediate_run_mode: normalizeImmediateRunMode(rawConfig.immediate_run_mode),
        notifications: normalizeNotificationSettings(rawConfig.notifications),
        git: normalizeGitSettings(rawConfig.git),
        browser: normalizeBrowserControl(rawConfig.browser),
      };
      useNewSessionStore.getState().setSelectedAgentKind(config.agent_defaults.default_agent_kind);
      set({ config, isLoading: false });
      // 在 store 里就落一次主题:useTheme() 的 effect 还要等一次 commit,
      // 而这里正好是「配置到手」的时刻。幂等,重复调用无副作用。
      applyThemeLocally(config.theme);
    } catch (error) {
      set({ error: String(error), isLoading: false });
    }
  },

  setTheme: async (theme: Theme) => {
    const previousTheme = get().config?.theme ?? 'System';
    applyThemeLocally(theme);
    set((state) => ({
      config: state.config ? { ...state.config, theme } : state.config,
      error: null,
    }));

    try {
      await daemonFacade.config.setTheme(theme);
    } catch (error) {
      applyThemeLocally(previousTheme);
      set((state) => ({
        config: state.config ? { ...state.config, theme: previousTheme } : state.config,
        error: String(error),
      }));
    }
  },

  setCompactAiOutput: async (enabled: boolean) => {
    await optimisticUpdate(set, get, 'compact_ai_output', enabled, (value) =>
      daemonFacade.config.setCompactAiOutput(value));
  },
  setDebugLogging: async (enabled: boolean) => {
    await optimisticUpdate(set, get, 'debug_logging', enabled, (value) =>
      daemonFacade.config.setDebugLogging(value));
  },

  setDeveloperMode: async (enabled: boolean) => {
    await optimisticUpdate(set, get, 'developer_mode', enabled, (value) =>
      daemonFacade.config.setDeveloperMode(value));
  },

  setImmediateRunMode: async (mode: ImmediateRunMode) => {
    const previous = normalizeImmediateRunMode(get().config?.immediate_run_mode);
    const next = normalizeImmediateRunMode(mode);
    set((state) => ({
      config: state.config ? { ...state.config, immediate_run_mode: next } : state.config,
      error: null,
    }));
    try {
      await daemonFacade.config.setImmediateRunMode(next);
    } catch (error) {
      set((state) => ({
        config: state.config ? { ...state.config, immediate_run_mode: previous } : state.config,
        error: String(error),
      }));
    }
  },

  setAttachmentEnrichment: async (enrichment: ImageRecognitionConfig) => {
    const previous = get().config?.attachment_enrichment;
    set((state) => ({
      config: state.config ? { ...state.config, attachment_enrichment: enrichment } : state.config,
      error: null,
    }));
    try {
      await daemonFacade.config.setAttachmentEnrichment(enrichment);
    } catch (error) {
      set((state) => ({
        config: state.config ? { ...state.config, attachment_enrichment: previous } : state.config,
        error: String(error),
      }));
    }
  },

  setDefaultOpenTarget: async (target: OpenTarget) => {
    const previous = get().config?.default_open_target ?? 'file_explorer';
    set((state) => ({
      config: state.config ? { ...state.config, default_open_target: target } : state.config,
      error: null,
    }));
    try {
      await daemonFacade.config.setDefaultOpenTarget(target);
    } catch (error) {
      set((state) => ({
        config: state.config ? { ...state.config, default_open_target: previous } : state.config,
        error: String(error),
      }));
    }
  },

  setNotificationSettings: async (settings: NotificationSettings) => {
    const previousNotifications = get().config?.notifications;
    const nextSettings = normalizeNotificationSettings(settings);
    set((state) => ({
      config: state.config ? { ...state.config, notifications: nextSettings } : state.config,
      error: null,
    }));

    try {
      await daemonFacade.config.setNotificationSettings(nextSettings);
    } catch (error) {
      set((state) => ({
        config: state.config && previousNotifications
          ? { ...state.config, notifications: previousNotifications }
          : state.config,
        error: String(error),
      }));
    }
  },

  setGitSettings: async (settings: GitSettings) => {
    const previousGit = get().config?.git;
    const nextSettings = normalizeGitSettings(settings);
    set((state) => ({
      config: state.config ? { ...state.config, git: nextSettings } : state.config,
      error: null,
    }));

    try {
      await daemonFacade.config.setGitSettings(nextSettings);
    } catch (error) {
      set((state) => ({
        config: state.config && previousGit
          ? { ...state.config, git: previousGit }
          : state.config,
        error: String(error),
      }));
    }
  },

  setKeybindings: async (keybindings: KeybindingsSettings) => {
    const previousKeybindings = get().config?.keybindings;
    set((state) => ({
      config: state.config ? { ...state.config, keybindings } : state.config,
      error: null,
    }));

    try {
      await daemonFacade.config.setKeybindings(keybindings);
    } catch (error) {
      set((state) => ({
        config: state.config
          ? { ...state.config, keybindings: previousKeybindings }
          : state.config,
        error: String(error),
      }));
      throw error;
    }
  },

  setBrowserControl: async (settings: BrowserControlSettings) => {
    const previous = get().config?.browser;
    const nextSettings = normalizeBrowserControl(settings);
    set((state) => ({
      config: state.config ? { ...state.config, browser: nextSettings } : state.config,
      error: null,
    }));
    try {
      await daemonFacade.config.setBrowserControl(nextSettings);
    } catch (error) {
      set((state) => ({
        config: state.config
          ? { ...state.config, browser: previous }
          : state.config,
        error: String(error),
      }));
    }
  },

  setComputerUse: async (settings: ComputerUseSettings) => {
    const previous = get().config?.computer_use;
    const nextSettings = normalizeComputerUse(settings);
    // 乐观更新 + 失败回滚(与浏览器控制同一套)。
    set((state) => ({
      config: state.config ? { ...state.config, computer_use: nextSettings } : state.config,
      error: null,
    }));
    try {
      await daemonFacade.config.setComputerUse(nextSettings);
    } catch (error) {
      set((state) => ({
        config: state.config
          ? { ...state.config, computer_use: previous }
          : state.config,
        error: String(error),
      }));
      throw error;
    }
  },

  setActiveProvider: async (providerId: string) => {
    try {
      await daemonFacade.provider.setActive(providerId);
      set((state) => ({
        config: state.config ? { ...state.config, active_provider_id: providerId } : null,
      }));
    } catch (error) {
      set({ error: String(error) });
      throw error;
    }
  },

  upsertModelProvider: async (provider: ModelProvider) => {
    try {
      await daemonFacade.provider.upsert(provider);
      await get().fetchConfig();
    } catch (error) {
      set({ error: String(error) });
      throw error;
    }
  },

  deleteModelProvider: async (providerId: string) => {
    try {
      await daemonFacade.provider.delete(providerId);
      await get().fetchConfig();
    } catch (error) {
      set({ error: String(error) });
      throw error;
    }
  },

  setModelProviderEnabled: async (providerId: string, enabled: boolean) => {
    try {
      await daemonFacade.provider.setEnabled(providerId, enabled);
      await get().fetchConfig();
    } catch (error) {
      set({ error: String(error) });
      throw error;
    }
  },

  instantiateBuiltinTemplate: async (templateId: string) => {
    const provider = await daemonFacade.provider.instantiateTemplate(templateId);
    await get().fetchConfig();
    return provider as ModelProvider;
  },

  testModelProvider: async (apiKey: string, baseUrl: string) => {
    return daemonFacade.provider.test(apiKey, baseUrl);
  },

  getActiveProvider: () => {
    const config = get().config;
    if (!config) return null;
    return getActiveModelProvider(config.model_providers, config.active_provider_id);
  },

  getDefaultAgentKind: () => {
    const config = get().config;
    return config?.agent_defaults.default_agent_kind ?? getDefaultAgentKind();
  },

  setDefaultAgentKind: async (agentKind: AgentKind) => {
    try {
      await daemonFacade.config.setDefaultAgentKind(agentKind);
      useNewSessionStore.getState().setSelectedAgentKind(agentKind);
      set((state) => ({
        config: state.config
          ? {
              ...state.config,
              agent_defaults: {
                ...state.config.agent_defaults,
                default_agent_kind: agentKind,
              },
            }
          : null,
      }));
    } catch (error) {
      set({ error: String(error) });
    }
  },

  updateAgentConfig: async <T extends keyof AgentConfigMap>(agentKind: T, config: AgentConfigUpdateMap[T]) => {
    try {
      await daemonFacade.config.updateAgentConfig(agentKind, config);
      set((state) => ({
        config: state.config
          ? {
              ...state.config,
              agent_configs: {
                ...state.config.agent_configs,
                [agentKind]: {
                  ...state.config.agent_configs[agentKind],
                  ...config,
                },
              },
            }
          : null,
      }));
    } catch (error) {
      set({ error: String(error) });
    }
  },
}));
