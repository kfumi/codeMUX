//! 主窗口「显示并提到最前」的壳侧实现(通知点击 / 托盘 / 二次启动共用)。
//!
//! 为什么不能只 `show() + focus()`:Windows 的 `SetForegroundWindow` 受**前台锁定**
//! (foreground lock)约束 —— 用户正在用别的软件时,系统会静默拒绝这次请求(不抛错),
//! 窗口既拿不到前台,也不会被抬到 Z 序最前。表现就是「点了通知,CodeMUX 在被遮挡的
//! 那一层闪了一下又没了」。
//!
//! 旧 Tauri 壳用 `HWND_TOPMOST → HWND_NOTOPMOST → BringWindowToTop →
//! SetForegroundWindow` 绕过这条限制,Electron 迁移时丢了这一段(见提交 a6801e3)。
//! 这里的顺序与旧实现一一对应:临时置顶只为拿一次 Z 序提升,**随即取消** ——
//! 不能留下常驻置顶,否则主窗口会压住所有别的应用(那是 `control-banner-window.ts`
//! 才需要的行为)。
//!
//! 只在 Windows 上做这套动作:macOS 切置顶会干扰全屏窗口的空间行为,而那里
//! `focus()` 本来就够用。
//!
//! 本文件不 import electron:窄接口 + 注入 platform,行为在 Node 里可测。

/** 这里只用到窗口的一小部分能力;窄接口让假窗口能在 Node 里完整替代它。 */
export interface RaisableWindow {
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  setAlwaysOnTop(flag: boolean, level?: 'screen-saver'): void;
  moveTop(): void;
  focus(): void;
}

/**
 * 显示窗口并把它提到最前。
 *
 * 提升失败(平台拒绝、窗口在调用途中被销毁)不能连 `focus()` 一起丢掉 ——
 * 那会把「至少把焦点要回来」这条退路也堵死,所以每一步单独兜底。
 */
export function showAndRaiseWindow(window: RaisableWindow, platform: NodeJS.Platform = process.platform): void {
  if (window.isMinimized()) {
    window.restore();
  }
  window.show();
  if (platform === 'win32') {
    raiseWindowToFront(window);
  }
  try {
    window.focus();
  } catch {
    // 窗口已销毁:调用方下次会走重建分支。
  }
}

/**
 * Windows 的 Z 序提升:置顶 → 取消置顶 → 移到最前。
 *
 * 置顶再取消这两步是绕过前台锁的关键(与旧 Tauri 壳的 `SetWindowPos` 对)。
 * 取消置顶单独兜底:它失败会留下**常驻置顶**,比不提升更糟,所以即使后面
 * 两步都失败也要确保它被撤销。
 */
export function raiseWindowToFront(window: RaisableWindow): void {
  try {
    window.setAlwaysOnTop(true);
    window.setAlwaysOnTop(false);
  } catch {
    // 置顶或取消置顶失败:尽力再撤销一次,不让窗口停在置顶层。
    try {
      window.setAlwaysOnTop(false);
    } catch {
      // 窗口很可能已经销毁。
    }
    return;
  }
  try {
    window.moveTop();
  } catch {
    // moveTop 失败不影响 focus;能拿到前台也算达成目的。
  }
}
