// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDaemonConnectionStore } from '../../stores/daemonConnectionStore';
import { useSettingsStore } from '../../stores/settingsStore';
// 静态导入:如果在 it() 内 await import,首次模块图加载会计入测试超时(15s)。
import { AboutSettings } from './AboutSettings';

// vi.mock 工厂会被提升到文件顶部执行,这里必须用 vi.hoisted 声明,
// 否则 desktop-bridge 被更早的导入链(host-form → daemonConnectionStore)拉取时会踩到 TDZ。
const currentVersionMock = vi.hoisted(() => vi.fn(async () => '1.0.0'));

type MockUpdaterContext = {
  stage: 'idle' | 'checking' | 'available' | 'latest' | 'downloading' | 'ready' | 'installing' | 'error';
  version?: string;
  progress?: { totalBytes: number | null; downloadedBytes: number };
  error?: string;
  checkForUpdates: ReturnType<typeof vi.fn>;
  startUpdate: ReturnType<typeof vi.fn>;
  installUpdate: ReturnType<typeof vi.fn>;
};

let mockUpdaterContext: MockUpdaterContext;

vi.mock('../../lib/desktop-bridge', async () => {
  const actual = await vi.importActual<typeof import('../../lib/desktop-bridge')>('../../lib/desktop-bridge');
  return {
    ...actual,
    desktopBridge: { currentVersion: currentVersionMock },
  };
});

vi.mock('../../features/update/UpdaterProvider', () => ({
  useUpdaterContext: () => mockUpdaterContext,
}));

const shellFacadeMock = vi.hoisted(() => ({
  getLogDirectory: vi.fn(async () => 'D:\\CodeMUX\\logs'),
  openInExplorer: vi.fn(async () => undefined),
  toggleDevtools: vi.fn(async () => undefined),
}));

vi.mock('../../lib/facades/shell-facade', () => ({ shellFacade: shellFacadeMock }));

/** 诊断/开发者模式用例共用的最小 config，差异字段由用例覆写。 */
const aboutConfig = (overrides: Record<string, unknown> = {}) => ({
  model_providers: [],
  active_provider_id: null,
  agent_defaults: { default_agent_kind: 'claude_code' },
  agent_configs: { claude_code: {}, codex: {}, gemini_cli: {}, opencode: {} },
  compact_ai_output: false,
  debug_logging: false,
  developer_mode: false,
  theme: 'System',
  ...overrides,
});

describe('AboutSettings', () => {
  beforeEach(() => {
    // 自动更新是壳独占能力:下面的用例断言桌面壳行为。
    useDaemonConnectionStore.setState({ hostForm: 'desktop' });
    mockUpdaterContext = {
      stage: 'idle',
      version: undefined,
      progress: undefined,
      error: undefined,
      checkForUpdates: vi.fn(async () => null),
      startUpdate: vi.fn(),
      installUpdate: vi.fn(),
    };
  });

  afterEach(() => {
    cleanup();
  });

  it('诊断分区提供调试日志开关,点击后写回 store', () => {
    const setDebugLogging = vi.fn();
    useSettingsStore.setState({
      config: aboutConfig(),
      setDebugLogging,
    } as Partial<ReturnType<typeof useSettingsStore.getState>>);

    render(<AboutSettings />);

    expect(screen.getByText('调试日志')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('调试日志'));
    expect(setDebugLogging).toHaveBeenCalledWith(true);
  });

  it('开发者模式开启后显示「打开控制台」并调用壳桥', () => {
    const setDeveloperMode = vi.fn();
    useSettingsStore.setState({
      config: aboutConfig({ developer_mode: true }),
      setDeveloperMode,
    } as Partial<ReturnType<typeof useSettingsStore.getState>>);

    render(<AboutSettings />);

    expect(screen.getByText('开发者模式')).toBeTruthy();
    expect(screen.getByText('打开控制台')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '打开控制台' }));
    expect(shellFacadeMock.toggleDevtools).toHaveBeenCalledTimes(1);
  });

  it('开发者模式关闭时不显示控制台入口', () => {
    useSettingsStore.setState({
      config: aboutConfig(),
    } as Partial<ReturnType<typeof useSettingsStore.getState>>);

    render(<AboutSettings />);

    expect(screen.getByText('开发者模式')).toBeTruthy();
    expect(screen.queryByText('打开控制台')).toBeNull();
  });


  it('点击检查更新时调用交互式更新检查', async () => {
    render(<AboutSettings />);

    await screen.findByText('CodeMUX');

    fireEvent.click(screen.getByRole('button', { name: '检查更新' }));

    expect(mockUpdaterContext.checkForUpdates).toHaveBeenCalledWith({
      interactive: true,
      announceNoUpdate: true,
      throwOnError: true,
    });
  });

  it('手动检查发现更新后弹出确认窗，确认后只下载(安装留给安装指引)', async () => {
    mockUpdaterContext.checkForUpdates.mockResolvedValueOnce({
      version: '1.2.3',
      download: vi.fn(async () => {}),
    });
    mockUpdaterContext.version = '1.2.3';

    render(<AboutSettings />);

    await screen.findByText('CodeMUX');

    fireEvent.click(screen.getByRole('button', { name: '检查更新' }));

    expect(await screen.findByText('下载更新 1.2.3？')).toBeTruthy();
    expect(mockUpdaterContext.startUpdate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '开始下载' }));

    expect(mockUpdaterContext.startUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdaterContext.installUpdate).not.toHaveBeenCalled();
  });

  it('手动检查没有更新时弹出最新版本提示', async () => {
    render(<AboutSettings />);

    await screen.findByText('CodeMUX');

    fireEvent.click(screen.getByRole('button', { name: '检查更新' }));

    expect(await screen.findByText('已经是最新版本')).toBeTruthy();
    expect(screen.getByText('当前已是最新版本')).toBeTruthy();
  });

  it('手动检查失败时弹出失败提示且不展示底层错误原因', async () => {
    mockUpdaterContext.checkForUpdates.mockRejectedValueOnce(new Error('network down'));

    render(<AboutSettings />);

    await screen.findByText('CodeMUX');

    fireEvent.click(screen.getByRole('button', { name: '检查更新' }));

    await vi.waitFor(() => {
      expect(mockUpdaterContext.checkForUpdates).toHaveBeenCalled();
    });

    expect(await screen.findByText('检查更新失败')).toBeTruthy();
    expect(screen.getByText('暂时无法检查更新，请确认网络可访问 GitHub')).toBeTruthy();
    expect(screen.queryByText('network down')).toBeNull();
    expect(screen.queryByText('已经是最新版本')).toBeNull();
    expect(screen.queryByText('安装更新')).toBeNull();
  });

  it('检查中展示加载态并禁用按钮', async () => {
    mockUpdaterContext.stage = 'checking';

    render(<AboutSettings />);

    const button = await screen.findByRole('button', { name: '检查中...' });
    expect(button).toHaveProperty('disabled', true);
    fireEvent.click(button);
    expect(mockUpdaterContext.checkForUpdates).not.toHaveBeenCalled();
  });

  it.each([
    ['downloading'],
    ['installing'],
  ] as const)('更新处于 %s 阶段时禁用检查更新按钮且不允许再次触发', async (stage) => {
    mockUpdaterContext.stage = stage;

    render(<AboutSettings />);

    const button = await screen.findByRole('button', { name: '检查更新' });
    expect(button).toHaveProperty('disabled', true);

    fireEvent.click(button);

    expect(mockUpdaterContext.checkForUpdates).not.toHaveBeenCalled();
  });

  it('读取应用信息失败时仍显示规范品牌名', async () => {
    currentVersionMock.mockRejectedValueOnce(new Error('unavailable'));

    render(<AboutSettings />);

    expect(await screen.findByText('CodeMUX')).toBeTruthy();
  });

  it('浏览器形态隐藏「检查更新」并标注当前宿主形态', async () => {
    useDaemonConnectionStore.setState({ hostForm: 'browser' });

    render(<AboutSettings />);

    expect(await screen.findByText('CodeMUX')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '检查更新' })).toBeNull();
    expect(screen.getByText('PC 浏览器')).toBeTruthy();
  });

  it('下载中展示百分比进度条与字节数(回归:本页此前完全没有进度反馈)', async () => {
    mockUpdaterContext.stage = 'downloading';
    mockUpdaterContext.progress = { totalBytes: 2 * 1024 * 1024, downloadedBytes: 1024 * 1024 };

    render(<AboutSettings />);
    await screen.findByText('CodeMUX');

    const bar = screen.getByRole('progressbar', { name: '更新下载进度' });
    expect(bar.getAttribute('aria-valuenow')).toBe('50');
    expect(screen.getByText('50%')).toBeTruthy();
    expect(screen.getByText('1.0 MB / 2.0 MB')).toBeTruthy();
  });

  it('总量未知时不显示假百分比,退化为不确定态', async () => {
    mockUpdaterContext.stage = 'downloading';
    mockUpdaterContext.progress = { totalBytes: null, downloadedBytes: 2048 };

    render(<AboutSettings />);
    await screen.findByText('CodeMUX');

    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBeNull();
    expect(screen.queryByText('%')).toBeNull();
    expect(screen.getByText('已下载 2 KB')).toBeTruthy();
  });

  it('安装中展示阶段文案', async () => {
    mockUpdaterContext.stage = 'installing';
    render(<AboutSettings />);
    await screen.findByText('CodeMUX');
    expect(screen.getByText('安装中')).toBeTruthy();
  });

  it('下载完成后展示待安装状态,点「安装」打开安装指引', async () => {
    mockUpdaterContext.stage = 'ready';
    mockUpdaterContext.version = '1.2.3';

    render(<AboutSettings />);
    await screen.findByText('CodeMUX');

    expect(screen.getByText('待安装')).toBeTruthy();
    expect(screen.getByText('更新包已下载，退出应用后按安装向导完成安装')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '安装' }));

    expect(screen.getByText('保存正在编辑的内容')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /退出并安装/ }));

    expect(mockUpdaterContext.installUpdate).toHaveBeenCalledTimes(1);
  });

  it('更新失败时展示原因与日志指引,而不是静默', async () => {
    mockUpdaterContext.stage = 'error';
    mockUpdaterContext.error = 'Cannot download "CodeMUX-Setup-0.4.6.exe", status 404';

    render(<AboutSettings />);
    await screen.findByText('CodeMUX');

    expect(screen.getByText('更新失败')).toBeTruthy();
    expect(screen.getByText(/status 404/)).toBeTruthy();
    expect(screen.getByText(/logs\/updater\.log/)).toBeTruthy();
  });

  it('idle 状态不展示进度区', async () => {
    render(<AboutSettings />);
    await screen.findByText('CodeMUX');
    expect(screen.queryByRole('progressbar')).toBeNull();
  });
});
