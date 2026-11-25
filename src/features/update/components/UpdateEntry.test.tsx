// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDaemonConnectionStore } from '@/stores/daemonConnectionStore';

// 静态导入:如果在 it() 内 await import,首次模块图加载会计入测试超时(15s)。
import { UpdateEntry } from './UpdateEntry';

type MockUpdaterState = {
  stage: 'idle' | 'checking' | 'available' | 'latest' | 'downloading' | 'ready' | 'installing' | 'error';
  version?: string;
  progress?: {
    totalBytes: number | null;
    downloadedBytes: number;
  };
  error?: string;
  checkForUpdates: ReturnType<typeof vi.fn>;
  startUpdate: ReturnType<typeof vi.fn>;
  installUpdate: ReturnType<typeof vi.fn>;
  resetToIdle: ReturnType<typeof vi.fn>;
};

let mockUpdaterState: MockUpdaterState;

vi.mock('../UpdaterProvider', () => ({
  useUpdaterContext: () => mockUpdaterState,
}));

vi.mock('@/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

describe('UpdateEntry', () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    // 自动更新是壳独占能力:这些用例覆盖壳内入口行为。
    useDaemonConnectionStore.setState({ hostForm: 'desktop' });
    mockUpdaterState = {
      stage: 'idle',
      version: undefined,
      progress: undefined,
      error: undefined,
      checkForUpdates: vi.fn(),
      startUpdate: vi.fn(),
      installUpdate: vi.fn(),
      resetToIdle: vi.fn(),
    };
  });

  it('没有可用更新时不渲染入口按钮', async () => {

    render(<UpdateEntry />);

    expect(screen.queryByRole('button', { name: /更新/ })).toBeNull();
  });

  it('发现新版本时展示置底更新图标，确认后才开始下载', async () => {
    mockUpdaterState.stage = 'available';
    mockUpdaterState.version = '1.2.3';

    render(<UpdateEntry />);

    fireEvent.click(screen.getByRole('button', { name: '更新' }));

    expect(screen.getByText('下载更新 1.2.3？')).toBeTruthy();
    expect(mockUpdaterState.startUpdate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '开始下载' }));

    expect(mockUpdaterState.startUpdate).toHaveBeenCalledTimes(1);
  });

  it('桌面形态是强调色圆 + 反色图标,名称走 aria-label', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    mockUpdaterState.stage = 'available';

    render(<UpdateEntry />);

    const button = screen.getByRole('button', { name: '更新' });
    // 图标格不露文字，可访问名由 aria-label 承担。
    expect(button.textContent).toBe('');
    expect(button.className).toContain('h-10');
    expect(button.className).toContain('w-10');
    // 圆形底走强调色 token（Codex 的蓝圆），图标取反色前景。
    const circle = button.querySelector('span');
    expect(circle?.className).toContain('rounded-full');
    expect(circle?.className).toContain('bg-primary');
    expect(circle?.className).toContain('text-primary-foreground');
  });

  it('下载阶段桌面格显示与相邻图标同尺寸的进度环,百分比走 aria-label 与 tooltip', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    mockUpdaterState.stage = 'downloading';
    mockUpdaterState.progress = { totalBytes: 100, downloadedBytes: 42 };

    render(<UpdateEntry />);

    const button = screen.getByRole('button', { name: '下载中 42%' });
    expect(button.disabled).toBe(true);
    const ring = screen.getByRole('progressbar', { name: '更新下载进度' });
    expect(ring.getAttribute('aria-valuenow')).toBe('42');
    // 环与图标轨邻居同尺寸(18px),环心不放文字 —— 图标格里没有任何文字。
    expect(ring.style.width).toBe('18px');
    expect(button.textContent).toBe('');
    // 精确百分比在 tooltip 里。
    expect(screen.getByText('正在下载更新 42%')).toBeTruthy();
  });

  it('下载阶段窄屏行保留文字百分比', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    mockUpdaterState.stage = 'downloading';
    mockUpdaterState.progress = { totalBytes: 100, downloadedBytes: 42 };

    render(<UpdateEntry />);

    const button = screen.getByRole('button', { name: '下载中 42%' });
    expect(button.textContent).toBe('下载中 42%');
    expect(screen.getByRole('progressbar', { name: '更新下载进度' }).getAttribute('aria-valuenow')).toBe('42');
  });

  it('总量未知时环进入不确定态,不显示假百分比', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    mockUpdaterState.stage = 'downloading';
    mockUpdaterState.progress = { totalBytes: null, downloadedBytes: 2048 };

    render(<UpdateEntry />);

    const button = screen.getByRole('button', { name: '下载中' });
    expect(button.textContent).toBe('');
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBeNull();
  });

  it('安装阶段展示不可重复点击的进度入口', async () => {
    mockUpdaterState.stage = 'installing';

    render(<UpdateEntry />);

    expect(screen.getByRole<HTMLButtonElement>('button', { name: '安装中' }).disabled).toBe(true);
  });

  it('下载完成后入口变成「待安装」,点开安装指引并确认后才退出安装', async () => {
    mockUpdaterState.stage = 'ready';
    mockUpdaterState.version = '1.2.3';

    render(<UpdateEntry />);

    const button = screen.getByRole<HTMLButtonElement>('button', { name: '待安装' });
    expect(button.disabled).toBe(false);
    expect(mockUpdaterState.installUpdate).not.toHaveBeenCalled();

    fireEvent.click(button);

    expect(screen.getByText('安装更新 1.2.3')).toBeTruthy();
    // 指引把步骤讲清楚:保存内容 → 退出并打开向导 → 按向导完成。
    expect(screen.getByText('保存正在编辑的内容')).toBeTruthy();
    expect(screen.getByText('应用退出并打开安装向导')).toBeTruthy();
    expect(screen.getByText('按向导完成安装')).toBeTruthy();
    expect(mockUpdaterState.installUpdate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /退出并安装/ }));

    expect(mockUpdaterState.installUpdate).toHaveBeenCalledTimes(1);
  });

  it('安装指引可以「稍后」关掉,不触发安装', async () => {
    mockUpdaterState.stage = 'ready';

    render(<UpdateEntry />);
    fireEvent.click(screen.getByRole('button', { name: '待安装' }));
    fireEvent.click(screen.getByRole('button', { name: '稍后' }));

    expect(screen.queryByText('保存正在编辑的内容')).toBeNull();
    expect(mockUpdaterState.installUpdate).not.toHaveBeenCalled();
  });

  it('更新失败时**保留**入口并展示原因与重试(回归:此前 error 返回 null,按钮凭空消失)', async () => {
    mockUpdaterState.stage = 'error';
    mockUpdaterState.error = 'Cannot download CodeMUX-Setup-0.4.6.exe, status 404';

    render(<UpdateEntry />);

    const button = screen.getByRole('button', { name: '更新失败' });
    expect(button).toBeTruthy();
    // tooltip 走 mock 渲染,原因对用户可见。
    expect(screen.getByText(/status 404/)).toBeTruthy();
    // 静默检查失败走的是 idle,error 态一定来自用户交互,可安全重试。
    expect(mockUpdaterState.checkForUpdates).not.toHaveBeenCalled();
  });

  it('点击「更新失败」重新检查,拿到新版本后回到确认框', async () => {
    mockUpdaterState.stage = 'error';
    mockUpdaterState.error = 'status 404';
    // 确认框标题取 context 的 version(真实运行时 checkForUpdates 会写入 state)。
    mockUpdaterState.version = '1.2.4';
    mockUpdaterState.checkForUpdates.mockResolvedValue({
      version: '1.2.4',
      download: vi.fn(async () => {}),
    });

    render(<UpdateEntry />);
    fireEvent.click(screen.getByRole('button', { name: '更新失败' }));

    await vi.waitFor(() => {
      expect(screen.getByText('下载更新 1.2.4？')).toBeTruthy();
    });
    expect(mockUpdaterState.checkForUpdates).toHaveBeenCalledWith(
      expect.objectContaining({ interactive: true, throwOnError: true }),
    );
  });

  it('重新检查仍失败时停留在失败态并展示新原因', async () => {
    mockUpdaterState.stage = 'error';
    mockUpdaterState.error = 'status 404';
    mockUpdaterState.checkForUpdates.mockRejectedValue(new Error('network down'));

    render(<UpdateEntry />);
    fireEvent.click(screen.getByRole('button', { name: '更新失败' }));

    // 失败原因由 hook 自己写进 state,组件不吞异常、不弹确认框。
    await vi.waitFor(() => {
      expect(mockUpdaterState.checkForUpdates).toHaveBeenCalled();
    });
    expect(screen.queryByText(/下载更新/)).toBeNull();
  });

  it('浏览器形态隐藏壳独占的更新入口', async () => {
    useDaemonConnectionStore.setState({ hostForm: 'browser' });
    mockUpdaterState.stage = 'available';
    mockUpdaterState.version = '1.2.3';

    render(<UpdateEntry />);

    expect(screen.queryByRole('button', { name: /更新/ })).toBeNull();
  });
});
