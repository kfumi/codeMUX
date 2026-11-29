//! 主窗口「显示并提到最前」契约测试。
//!
//! 钉死的是 Windows 前台锁那条退路:只 show+focus 会被系统静默拒绝,窗口停在
//! 别的软件底下;临时置顶再取消才是把 Z 序抬上来的那一步(旧 Tauri 壳的
//! `HWND_TOPMOST → HWND_NOTOPMOST` 的 Electron 等价物)。
import { describe, expect, it } from 'vitest';

import { raiseWindowToFront, showAndRaiseWindow, type RaisableWindow } from '../src/window-raise';

interface FakeWindow extends RaisableWindow {
  /** 按调用顺序记录的动作,顺序本身就是被测行为。 */
  readonly calls: string[];
  readonly topFlags: boolean[];
  minimized: boolean;
  throwOnTop?: boolean;
  throwOnMoveTop?: boolean;
}

function createWindow(overrides: Partial<FakeWindow> = {}): FakeWindow {
  const calls: string[] = [];
  const topFlags: boolean[] = [];
  const window: FakeWindow = {
    calls,
    topFlags,
    minimized: false,
    isMinimized: () => window.minimized,
    restore: () => {
      calls.push('restore');
      window.minimized = false;
    },
    show: () => {
      calls.push('show');
    },
    setAlwaysOnTop: (flag: boolean) => {
      if (window.throwOnTop) throw new Error('setAlwaysOnTop failed');
      calls.push(`alwaysOnTop:${flag}`);
      topFlags.push(flag);
    },
    moveTop: () => {
      if (window.throwOnMoveTop) throw new Error('moveTop failed');
      calls.push('moveTop');
    },
    focus: () => {
      calls.push('focus');
    },
    ...overrides,
  };
  return window;
}

describe('showAndRaiseWindow', () => {
  it('raises the window above other apps on Windows, then drops the always-on-top flag', () => {
    const window = createWindow();

    showAndRaiseWindow(window, 'win32');

    // 顺序:显示 → 临时置顶 → 取消置顶 → 移到最前 → 聚焦。
    expect(window.calls).toEqual(['show', 'alwaysOnTop:true', 'alwaysOnTop:false', 'moveTop', 'focus']);
    // 关键不变量:结束时不能停在置顶层,否则主窗口会压住所有别的应用。
    expect(window.topFlags[window.topFlags.length - 1]).toBe(false);
  });

  it('restores a minimized window before raising it', () => {
    const window = createWindow();
    window.minimized = true;

    showAndRaiseWindow(window, 'win32');

    expect(window.calls.slice(0, 2)).toEqual(['restore', 'show']);
  });

  it('does not touch always-on-top off Windows', () => {
    for (const platform of ['darwin', 'linux'] as const) {
      const window = createWindow();

      showAndRaiseWindow(window, platform);

      // macOS 上切置顶会干扰全屏窗口的空间行为,那里 focus 本来就够用。
      expect(window.calls).toEqual(['show', 'focus']);
    }
  });

  it('still focuses when raising fails', () => {
    const window = createWindow();
    window.throwOnTop = true;

    expect(() => showAndRaiseWindow(window, 'win32')).not.toThrow();
    expect(window.calls).toContain('focus');
  });

  it('still focuses when moveTop fails', () => {
    const window = createWindow();
    window.throwOnMoveTop = true;

    expect(() => showAndRaiseWindow(window, 'win32')).not.toThrow();
    expect(window.calls).toEqual(['show', 'alwaysOnTop:true', 'alwaysOnTop:false', 'focus']);
  });

  it('swallows a focus failure on a destroyed window instead of throwing into the IPC handler', () => {
    const window = createWindow();
    window.focus = () => {
      throw new Error('Object has been destroyed');
    };

    expect(() => showAndRaiseWindow(window, 'win32')).not.toThrow();
  });
});

describe('raiseWindowToFront', () => {
  it('never leaves the window pinned on top when re-raising the flag fails', () => {
    const window = createWindow();
    // 第一次置顶成功、取消置顶失败:重试必须把 false 送进去。
    let call = 0;
    window.setAlwaysOnTop = (flag: boolean) => {
      call += 1;
      window.calls.push(`alwaysOnTop:${flag}`);
      window.topFlags.push(flag);
      if (call === 2) throw new Error('unpin failed');
    };

    raiseWindowToFront(window);

    expect(window.topFlags).toEqual([true, false, false]);
  });

  it('gives up quietly when the window is already gone', () => {
    const window = createWindow();
    window.setAlwaysOnTop = () => {
      throw new Error('Object has been destroyed');
    };

    expect(() => raiseWindowToFront(window)).not.toThrow();
    expect(window.calls).not.toContain('moveTop');
  });
});
