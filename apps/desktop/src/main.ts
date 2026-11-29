//! CodeMUX Electron 壳入口(工单 05:日常路径跑通)。
//!
//! - userData 显式指到 `%APPDATA%/com.codemux.desktop`(与 Tauri identifier
//!   完全同一目录)→ 会话/配置/配对/Local Daemon Token 零迁移;
//! - 同一 supervisor 契约的 TS 版拉起/附着独立 daemon(codemux-daemon);
//! - 生产渲染层经自定义 `app://` scheme 加载(SPA fallback 到 index.html),
//!   开发态用 CODEMUX_DEV_SERVER_URL(默认脚本注入 http://localhost:1420);
//! - 渲染层 console 追加落盘到 logs/renderer.log(接替 Tauri log 插件);
//! - 关窗到托盘;托盘「打开 CodeMUX / 退出」;退出时 stopManaged 停掉自有 daemon。
//!
//! 打包形态注意:渲染层 dist 在打包态指向随包分发的 renderer-dist/(打包前
//! 由 scripts/copy-renderer-dist.mjs 从仓库根 dist/ 拷入)。更新器经
//! electron-updater + GitHub Releases(工单 06)。

import { app, BrowserWindow, globalShortcut, Menu, protocol, Tray, nativeImage } from 'electron';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import { createBrowserGuestTracker, guardWebviewAttach, type BrowserGuestTracker } from './browser-host';
import { createAgentOpenCoordinator, type AgentOpenCoordinator } from './browser-agent-open';
import { createBrowserAutomationService, type BrowserAutomationService } from './browser-automation';
import { createComputerUseArming, type ComputerUseArming } from './computer-use-arming';
import { createEstopEndpoint, DaemonHttpError } from './computer-use-estop';
import { readLocalDaemonToken } from './daemon-token';
import { createControlBannerService, type ControlBannerService } from './control-banner';
import { createControlBannerWindow } from './control-banner-window';
import { createDesktopCaptureHost } from './desktop-capture-host';
import { COMPUTER_USE_ACTIVITY_EVENT, parseComputerUseActivity } from './desktop-events';
import { createEmergencyStopService, type EmergencyStopService } from './emergency-stop';
import { parseByteRange } from './http-range';
import { ensureNotificationIdentity } from './notification-identity';
import { createRendererLogRecorder, type RendererLogRecorder } from './renderer-log';
import { createSupervisor, type DaemonLifecycleEvent } from './supervisor';
import { registerShellBridge } from './shell-bridge';
import { createUnreadBadgeSync } from './unread-badge-wiring';
import { createUpdaterService } from './updater';
import { isVendorAssetPath } from './vendor-assets';
import { showAndRaiseWindow } from './window-raise';
import { attachWindowStatePersistence, loadWindowState } from './window-state';

const APP_ID = 'com.codemux.desktop';
/** 通知归属区(应用名左侧)显示的名字,写入 HKCU 的 AppUserModelId 键。 */
const APP_DISPLAY_NAME = 'CodeMUX';
const DEV_SERVER_URL = process.env.CODEMUX_DEV_SERVER_URL;
const MAIN_WINDOW_WIDTH = 1280;
const MAIN_WINDOW_HEIGHT = 820;

/** 编译产物目录(dist-electron)。 */
const moduleDir = __dirname;
/** 仓库根(dev 态 = apps/desktop/ 的上两级;打包态由 app.getAppPath() 决定)。 */
const appRoot = path.resolve(moduleDir, '..');
const repoRoot = path.resolve(appRoot, '..', '..');

// ---------------------------------------------------------------------------
// 路径解析
// ---------------------------------------------------------------------------

/** 与 Tauri app_data_dir 完全一致:%APPDATA%/com.codemux.desktop。 */
function resolveAppDataDir(): string {
  return path.join(app.getPath('appData'), APP_ID);
}

/** 壳与 daemon 共用的日志目录。 */
function resolveLogDir(): string {
  return path.join(resolveAppDataDir(), 'logs');
}

/**
 * daemon 二进制解析(对齐 Rust resolve_daemon_exe 的候选顺序):
 * 环境变量 → 打包资源 daemon/ → dev 构建目录(target/debug|release)→ PATH。
 */
function resolveDaemonExe(): string {
  const binaryName = process.platform === 'win32' ? 'codemux-daemon.exe' : 'codemux-daemon';
  const candidates: string[] = [];
  if (process.env.CODEMUX_DAEMON_BIN) {
    candidates.push(process.env.CODEMUX_DAEMON_BIN);
  }
  if (app.isPackaged && process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, 'daemon', binaryName));
  }
  candidates.push(path.join(repoRoot, 'crates', 'daemon', 'target', 'debug', binaryName));
  candidates.push(path.join(repoRoot, 'crates', 'daemon', 'target', 'release', binaryName));
  const found = candidates.find((candidate) => existsSync(candidate));
  return found ?? binaryName;
}

/** 托盘图标:打包资源 icons/icon.ico → 仓库 apps/desktop/build/icons/icon.ico。 */
function resolveTrayIcon(): string | null {
  const candidates: string[] = [];
  if (process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, 'icons', 'icon.ico'));
  }
  candidates.push(path.join(appRoot, 'build', 'icons', 'icon.ico'));
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

/** 通知身份图标(归属区小图标读 png;托盘/任务栏仍用 ico)。 */
function resolveNotificationIcon(): string | null {
  const candidates: string[] = [];
  if (process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, 'icons', 'Square150x150Logo.png'));
  }
  candidates.push(path.join(appRoot, 'build', 'icons', 'Square150x150Logo.png'));
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

// ---------------------------------------------------------------------------
// app:// 静态协议(生产渲染层)
// ---------------------------------------------------------------------------

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
};

/**
 * 生产渲染层目录:dev 态指向仓库根 dist/(`npm run build` 产物);
 * 打包态指向随安装包分发的 renderer-dist/(构建脚本在打包前把仓库根 dist/
 * 拷入 apps/desktop/renderer-dist,见 scripts/copy-renderer-dist.mjs)。
 */
function resolveRendererDist(): string {
  if (app.isPackaged) {
    return path.join(app.getAppPath(), 'renderer-dist');
  }
  return path.join(repoRoot, 'dist');
}

function registerAppProtocol(): void {
  // standard + secure + supportFetchAPI:让 app:// 下的 fetch/WS 与 http 一致。
  protocol.handle('app', async (request) => {
    const distRoot = resolveRendererDist();
    const { pathname } = new URL(request.url);
    const relative = decodeURIComponent(pathname).replace(/^\/+/, '');
    let filePath = path.join(distRoot, relative);
    const isRootRequest = relative === '';
    const missing = !existsSync(filePath) || statSync(filePath).isDirectory();
    if (missing) {
      // vendor 资源(Monaco 的 /vs/**)不参与 SPA 回退。回退会把它变成
      // 200 + index.html,Monaco 的 AMD loader 于是拿入口页当脚本执行,报出的
      // 语法错误与「少了一个文件」这个真因完全脱节。真实 404 才能直接定位。
      // 同一判定在 daemon 侧:crates/daemon/src/companion/server.rs。
      if (isVendorAssetPath(relative)) {
        return new Response(`vendor asset not found: ${relative}`, { status: 404 });
      }
      // SPA fallback:非根路径一律回落 index.html(对齐 Vite history 路由)。
      filePath = path.join(distRoot, 'index.html');
      if (!existsSync(filePath)) {
        return new Response('renderer dist not found; run `npm run build` in repo root', { status: 404 });
      }
    }
    const ext = path.extname(filePath).toLowerCase();
    const contentType = CONTENT_TYPES[ext]
      ?? (isRootRequest ? 'text/html; charset=utf-8' : 'application/octet-stream');
    // 媒体元素(设置页「试听」/ 任务提示音)会发 Range 请求,并依赖 Content-Length
    // 决定能否缓冲;缺 Content-Length 时,超过 Chromium 缓冲阈值的 wav(实测 >26KB
    // 的几个)会被判成 MEDIA_ELEMENT_ERROR: Format error,生产态哑火 —— dev 走 Vite
    // 的 http 静态服务则正常。这里补齐 Content-Length 与 206 分段响应,语义对齐
    // daemon 侧 tower-http 的 ServeDir。
    const total = statSync(filePath).size;
    const headers: Record<string, string> = {
      'content-type': contentType,
      'accept-ranges': 'bytes',
      'cache-control': isRootRequest || missing ? 'no-cache' : 'public, max-age=3600',
    };
    const range = parseByteRange(request.headers.get('range'), total);
    if (range) {
      const body = readFileSync(filePath).subarray(range.start, range.end + 1);
      return new Response(body, {
        status: 206,
        headers: {
          ...headers,
          'content-range': `bytes ${range.start}-${range.end}/${total}`,
          'content-length': String(body.byteLength),
        },
      });
    }
    const body = readFileSync(filePath);
    return new Response(body, {
      status: 200,
      headers: { ...headers, 'content-length': String(body.byteLength) },
    });
  });
}

function loadRenderer(window: BrowserWindow): void {
  if (DEV_SERVER_URL) {
    void window.loadURL(DEV_SERVER_URL);
    return;
  }
  // 标准 scheme 形如 app://bundle/index.html(SPA fallback 在协议处理器内完成)。
  void window.loadURL('app://bundle/index.html');
}

// ---------------------------------------------------------------------------
// 主窗口 / 托盘
// ---------------------------------------------------------------------------

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
/** 主动退出标记:close 事件据此区分「关窗到托盘」与「退出应用」。 */
let quitting = false;
let unregisterBridge: (() => void) | null = null;
/** Browser Host(工单 07)guest 登记表(webview webContentsId → browserId)。 */
let browserGuests: BrowserGuestTracker | null = null;
/** browser_open 的渲染层往返协调器(daemon open op → 渲染层开标签 → 回 browserId)。 */
let agentOpen: AgentOpenCoordinator | null = null;
/** 浏览器自动化接缝(工单 08):daemon → 壳内页面的自动化执行客户端。 */
let automation: BrowserAutomationService | null = null;
/** 全局 Esc 急停(工单 06):有回合在跑且系统级执行开着时武装。 */
let emergencyStop: EmergencyStopService | null = null;
/** 控制中提示条(工单 10):显示与否跟随急停的武装状态。 */
let controlBanner: ControlBannerService | null = null;
/** 电脑控制「武装」真值(工单 03/04):提示条显隐与全局 Esc 的唯一出口(只认 daemon 活动)。 */
let computerUseArming: ComputerUseArming | null = null;
/** 渲染层 console 落盘器(窗口可能重建,记录器本身无状态可复用)。 */
let rendererLog: RendererLogRecorder | null = null;

/**
 * 壳直连 daemon 的 JSON POST(工单 06 急停):与自动化回包同一套回环 +
 * Local Daemon Token。失败返回 rejected,由调用方决定是否吞掉。
 */
function postDaemonJson(path: string, body: Record<string, unknown>): Promise<void> {
  const port = supervisor?.getPort() ?? null;
  const token = readLocalDaemonToken(resolveAppDataDir());
  if (!port || !token) {
    return Promise.reject(new Error('daemon 未就绪'));
  }
  const payload = JSON.stringify(body);
  return new Promise<void>((resolve, reject) => {
    const request = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          authorization: `Bearer ${token}`,
        },
      },
      (response) => {
        response.resume();
        if (response.statusCode && response.statusCode >= 200 && response.statusCode < 300) {
          resolve();
        } else {
          reject(new DaemonHttpError(response.statusCode ?? 0));
        }
      },
    );
    request.on('error', reject);
    request.end(payload);
  });
}

/**
 * 全局 Esc 的收尾动作(工单 03):一次调用让 daemon 把驱动、限时授权、有活动的回合一起
 * 停下(工单 02 的 `/api/computer-use/estop`);旧 daemon 退回 driver/estop + 渲染层通知。
 * 判定与兜底都在 `computer-use-estop.ts` 里(Node 可测),这里只接壳自己的两个出口。
 */
function estopEverything(): Promise<void> {
  return createEstopEndpoint({
    post: postDaemonJson,
    notifyRenderer: () => sendToRenderer('emergency-stop', {}),
    log: (level, message) => {
      if (level === 'error') console.error(`[computer-use-estop] ${message}`);
      else if (level === 'warn') console.warn(`[computer-use-estop] ${message}`);
      else console.log(`[computer-use-estop] ${message}`);
    },
  }).estopEverything();
}

function getRendererLog(): RendererLogRecorder {
  rendererLog ??= createRendererLogRecorder(resolveLogDir());
  return rendererLog;
}

function sendToRenderer(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createMainWindow();
    return;
  }
  // Windows 上只 show+focus 会被前台锁拒掉(窗口压在别的软件底下),
  // 这里补一次临时置顶的 Z 序提升,见 window-raise.ts。
  showAndRaiseWindow(mainWindow);
}

function createMainWindow(): BrowserWindow {
  // 恢复用户上次调整的窗口尺寸/位置(缺失或显示器变化时按工作区钳制/居中)。
  const windowState = loadWindowState({ width: MAIN_WINDOW_WIDTH, height: MAIN_WINDOW_HEIGHT });
  const window = new BrowserWindow({
    title: 'CodeMUX',
    width: windowState.width,
    height: windowState.height,
    ...(windowState.x !== null && windowState.y !== null ? { x: windowState.x, y: windowState.y } : {}),
    show: false,
    frame: false, // 与现 Tauri 窗口一致(自绘标题栏)。
    resizable: true,
    fullscreenable: true,
    // 窗口创建到渲染层首帧之间的底色。渲染层在 index.html <head> 里有一段同步的
    // 主题引导(见 src/lib/appearance/boot.ts),首帧就按用户主题上色并接管 #boot 加载画面,
    // 所以这里取深色与深色主题无接缝;浅色主题只在这之前露一两帧,随后被浅色覆盖。
    // 取值与 colorDerivation 的深色 surface 种子一致(#111111)。
    backgroundColor: '#111111',
    webPreferences: {
      preload: path.join(moduleDir, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      // Browser Host(工单 07):内置浏览由渲染层 <webview> 标签托管。
      webviewTag: true,
      // 这里**刻意不设置** `backgroundThrottling`，也就是保留 Electron 的默认值
      // `true`：窗口被遮挡或失焦时，Chromium 把渲染进程当成后台页面处理——
      // rAF 暂停，定时器先对齐到 1s、长时间后台后进一步降频。
      //
      // 这正是我们要的：agent 跑几分钟、用户切去别处时，不该继续全速合成、跑
      // 那些 1s/10s/15s 的轮询与所有常驻动画。
      //
      // 曾经这里写的是 `backgroundThrottling: false`，理由是"计时器冻结"。复核后
      // 确认那个理由站不住：`RunningElapsedTimer` / `useLiveNow` 的显示值一直按
      // `Date.now() - base` 绝对时间算，节流只推迟**刷新时机**，不会算错。为了一个
      // 显示时机问题而关掉整窗节流，等于把遮挡期间的全部合成与轮询恢复全速，
      // 代价远超收益。改法是把补刷做在恢复可见的那一帧
      // （`src/hooks/useRefreshOnVisible.ts`），节流保持默认。
      //
      // 注意：dev 性能浮层在窗口被遮挡时会读出个位数 FPS、长任务为 0——那是节流，
      // 不是渲染慢。要做性能对照，必须让窗口保持前台上屏。
      //
      // 一个已知取舍：`agentStore` 的 `backgroundPolls`（1s）是"没有实时流的会话何时跑完"
      // 的**唯一**通道，也是原生"跑完了"通知的触发源。窗口长时间在后台时，intensive
      // throttling 最坏会把它压到分钟级，那条通知因此可能被推迟。是否真会被压，取决于
      // Chromium 对"持有 WebSocket 的页面"的豁免规则——需要用真实壳实测确认，再决定是
      // 保留默认节流，还是只给这条轮询单独开豁免。
    },
  });

  // 渲染层 console → logs/renderer.log(工单 09:接替 Tauri log 插件的
  // 打包态文件日志;webview guest 的 console 不在此列,由 browser-host 管)。
  window.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    getRendererLog().record(level, message, line, sourceId);
  });
  // 开发态右键菜单:WebView2/Tauri dev 默认带「刷新/检查」,Electron 需自建。
  // 仅开发态注册;打包态不注册(页面内的自定义 React onContextMenu 不受影响)。
  if (!app.isPackaged) {
    window.webContents.on('context-menu', (_event, params) => {
      const items: Electron.MenuItemConstructorOptions[] = [
        { label: '刷新', accelerator: 'CmdOrCtrl+R', click: () => window.webContents.reload() },
        { label: '强制刷新', click: () => window.webContents.reloadIgnoringCache() },
      ];
      if (params.selectionText || params.isEditable) {
        items.push(
          { type: 'separator' },
          { label: '复制', enabled: params.selectionText.length > 0, click: () => window.webContents.copy() },
        );
      }
      if (params.isEditable) {
        items.push({ label: '粘贴', click: () => window.webContents.paste() });
      }
      items.push(
        { type: 'separator' },
        { label: '检查元素', click: () => window.webContents.inspectElement(params.x, params.y) },
      );
      Menu.buildFromTemplate(items).popup({ window });
    });

    // 开发态 devtools 快捷键(Tauri dev 默认有 F12;Electron 不内置)。
    window.webContents.on('before-input-event', (_event, input) => {
      if (input.type !== 'keyDown') return;
      const isF12 = input.key === 'F12';
      const isCtrlShiftI = input.control && input.shift && input.key.toLowerCase() === 'i';
      if (isF12 || isCtrlShiftI) {
        window.webContents.toggleDevTools();
      }
    });
  }

  // 关窗 → 隐藏到托盘(与 Tauri 版行为一致);真正的退出走托盘菜单。
  window.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    window.hide();
  });

  // 用户调整过的尺寸/位置持久化(Tauri window-state 插件的 Electron 等价物)。
  attachWindowStatePersistence(window);
  // 上次关窗时是最大化:先按存储的正常尺寸创建,再重放最大化。
  if (windowState.maximized) {
    window.maximize();
  }

  // 窗口最大化状态变化 → 渲染层(TitleBar 自绘窗口控制按钮据此切换图标,
  // 行为对齐 Tauri getCurrentWindow().onResized)。
  const sendMaximizeState = () => {
    sendToRenderer('window-maximize-changed', window.isMaximized());
  };
  window.on('maximize', sendMaximizeState);
  window.on('unmaximize', sendMaximizeState);

  // 首帧绘制完成即显示:启动加载画面由渲染层 index.html 内嵌的 #boot 承担
  // (bundle 解析期间就有 logo 扫光),窗口尽早可见 = 任务栏/层级/焦点行为
  // 与普通窗口一致,不再是「先出假窗口再换真窗口」。
  window.once('ready-to-show', () => {
    window.show();
    // 渲染层可能早于窗口就绪就同步过未读数(角标要先有窗口才能画);这里补一次,
    // 避免「启动时已有未读却要等下一个 Turn 才亮」。内部走平台分叉,否则
    // macOS / Linux 上的应用级角标同样会漏掉。
    unreadBadgeSync.reapply();
  });

  // Browser Host(工单 07):<webview> guest 附挂前校验 —— 剥 preload、禁 Node、
  // partition 必须带 cmx- 前缀(独立会话),否则销毁 guest(guest 无任何应用桥)。
  window.webContents.on('will-attach-webview', (event, webPreferences, params) => {
    if (!guardWebviewAttach(webPreferences, params)) {
      event.preventDefault();
    }
  });

  // 阻止导航离开渲染层(外链交工单 06 的 openExternal;先就地拦截)。
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => {
    const allowed = DEV_SERVER_URL
      ? url.startsWith(DEV_SERVER_URL)
      : url.startsWith('app://');
    if (!allowed) {
      event.preventDefault();
    }
  });

  loadRenderer(window);
  return window;
}

/**
 * 应用菜单:重建一份**去掉 View → Zoom In/Out/Actual Size** 的默认菜单。
 *
 * 原因(工单:界面缩放快捷键):
 * - Electron 默认菜单给这三项注册了 `CommandOrControl+Plus` / `CommandOrControl+-`
 *   / `CommandOrControl+0`。在 Windows 上 `+` 必须按 Shift,所以默认的 Zoom In
 *   在 `Ctrl+=`(以及不少键盘布局下的 `Ctrl++`)上根本不命中;
 * - 这三条现在由渲染层可配置快捷键接管(`keyboardShortcuts.ts` → `appZoom.ts`
 *   → `adjustAppZoom`),若默认菜单还在,一次按键会同时触发菜单角色和渲染层命令,
 *   缩放步进翻倍。
 *
 * 其余默认项(reload / fullscreen / 编辑角色 / 窗口角色)照旧保留;frameless
 * 窗口在 Windows 上看不到菜单栏,它们仍以 accelerator 形式生效。
 */
function installApplicationMenu(): void {
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(process.platform === 'darwin'
      ? [{ role: 'appMenu' } as Electron.MenuItemConstructorOptions]
      : []),
    { role: 'fileMenu' },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createTray(onQuit: () => void): void {
  const iconPath = resolveTrayIcon();
  if (!iconPath) {
    // 无图标也可用(托盘仅是恢复入口);开发环境找不到 ico 时不阻塞启动。
    tray = null;
    return;
  }
  trayBaseImage = nativeImage.createFromPath(iconPath);
  tray = new Tray(trayBaseImage);
  tray.setToolTip('CodeMUX');
  const menu = Menu.buildFromTemplate([
    { label: '打开 CodeMUX', click: () => showMainWindow() },
    { type: 'separator' },
    { label: '退出', click: () => onQuit() },
  ]);
  tray.setContextMenu(menu);
  tray.on('double-click', () => showMainWindow());
  // 托盘晚于渲染层首次同步时,把当前值补到托盘上(任务栏由窗口 ready-to-show 补)。
  unreadBadgeSync.reapplyToTray();
}

// ---------------------------------------------------------------------------
// 未读角标(spec: docs/specs/2026-10-21-desktop-unread-badge.md)
// ---------------------------------------------------------------------------

/** 托盘原始图标:合成红点后靠它恢复原样。 */
let trayBaseImage: Electron.NativeImage | null = null;

/** 未读数同步的壳侧接线;像素与平台分叉在 unread-badge.ts / unread-badge-wiring.ts。 */
const unreadBadgeSync = createUnreadBadgeSync({
  platform: process.platform,
  getAllWindows: () => BrowserWindow.getAllWindows(),
  createImage: () => nativeImage.createEmpty(),
  setBadgeCount: (count) => app.setBadgeCount(count),
  getTray: () => tray,
  getTrayBaseImage: () => trayBaseImage,
});

// ---------------------------------------------------------------------------
// supervisor 装配
// ---------------------------------------------------------------------------

let supervisor: ReturnType<typeof createSupervisor> | null = null;

function forwardLifecycle(event: DaemonLifecycleEvent): void {
  sendToRenderer('daemon-lifecycle', event);
}

function startSupervisor(): void {
  supervisor = createSupervisor({
    appDataDir: resolveAppDataDir(),
    exePath: resolveDaemonExe(),
    // 开发态不传 --resource-dir(对齐 Rust:仅打包环境传);打包态指向资源根。
    resourceDir: app.isPackaged && process.resourcesPath ? process.resourcesPath : null,
    managedBy: 'desktop',
    // 版本配对:壳期望的 daemon 版本默认 = 壳自身版本(发版流程把 package.json
    // / apps/desktop/package.json / Cargo.toml 同步到同一版本,见
    // scripts/prepare-release.mjs)。env 显式覆盖,便于本地调试旧 daemon。
    expectedDaemonVersion: process.env.CODEMUX_EXPECTED_DAEMON_VERSION ?? app.getVersion(),
    onEvent: forwardLifecycle,
  });

  void supervisor
    .ensureDaemon()
    .then((decision) => {
      console.info(`[supervisor] daemon ensured (${decision})`);
    })
    .catch((error: unknown) => {
      console.error('[supervisor] failed to ensure daemon:', error);
      // 与 Tauri 壳一致:启动失败向渲染层发 start-failed(overlay 提供重试)。
      forwardLifecycle({ status: 'start-failed', error: error instanceof Error ? error.message : String(error) });
    });
}

async function quitApplication(): Promise<void> {
  quitting = true;
  // 自动化客户端先行断开(不重连),再停自有 daemon。
  automation?.stop();
  automation = null;
  // 开页协调器收口:还在等的 open 一律按失败返回,不留悬挂 promise。
  agentOpen?.dispose();
  agentOpen = null;
  // 解除全局 Esc:退出后不该再占着这个键(也避免重入时残留注册)。
  emergencyStop?.setArmed(false);
  emergencyStop = null;
  // 提示条跟着收掉:它是独立窗口,不该比应用活得久(这里是真销毁,不是隐藏)。
  controlBanner?.dispose();
  controlBanner = null;
  // 武装真值自己不带资源(窗口在 controlBanner 里),置空只为让退出后的一切合成路径
  // 都无处可去(控制面链路的迟到回调也不该再去碰已经销毁的提示条)。
  computerUseArming = null;
  // 只停自有 child;attach 的外部 daemon 绝不动(stopManaged 语义保证)。
  try {
    await supervisor?.stopManaged();
  } catch (error) {
    console.error('[supervisor] stopManaged failed:', error);
  }
  supervisor?.dispose();
  app.quit();
}

// ---------------------------------------------------------------------------
// 应用生命周期
// ---------------------------------------------------------------------------

// 必须在 ready 前设置:与 Tauri 共用同一数据目录(零迁移)。
app.setPath('userData', path.join(app.getPath('appData'), APP_ID));
// 通知身份(工单 06):Windows 通知中心按 AppUserModelID 归组;该 ID 必须与
// electron-builder.yml 的 appId 一致(NSIS 快捷方式 AUMID 由此派生),否则
// 从快捷方式启动时通知会被 Windows 拒投或归到未知应用。
// 仅打包态设置:任务栏图标按 AUMID 反查开始菜单快捷方式,dev 态没有对应
// 快捷方式,设置了反而导致任务栏不显示图标(dev 态用 Electron 默认 AUMID)。
if (app.isPackaged) {
  app.setAppUserModelId(APP_ID);
  // 通知归属区(应用名左侧)的名字/图标来自 HKCU\Software\Classes\AppUserModelId\<AUMID>:
  // 旧 Tauri 写入的 IconUri 指向 dev 产物路径,不刷新就只显示名字、不显示图标。
  // AUMID 是 Windows 概念(AppUserModelId + 注册表 IconUri),mac/linux 没有对应机制,
  // 那里会退化成普通通知;ensureNotificationIdentity 内部是 reg.exe,非 Windows 上
  // 必然失败,所以在这里就挡掉。
  if (process.platform === 'win32') {
    void ensureNotificationIdentity({
      appId: APP_ID,
      displayName: APP_DISPLAY_NAME,
      iconPath: resolveNotificationIcon(),
    });
  }
}

// app:// 需要在 ready 前声明特权(fetch/标准 scheme)。
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
]);

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  // 二次启动:交给已有实例,自身退出。
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });

  void app.whenReady().then(() => {
    registerAppProtocol();
    // 先换掉默认菜单:默认的缩放加速键由渲染层可配置快捷键接管,保留会双触发。
    installApplicationMenu();
    // Browser Host(工单 07):guest 弹窗兜底(webContents 创建即注册,先于主窗口)。
    const guests = createBrowserGuestTracker({ sendToRenderer });
    browserGuests = guests;
    app.on('web-contents-created', guests.onWebContentsCreated);
    mainWindow = createMainWindow();
    startSupervisor();
    if (!supervisor) {
      throw new Error('supervisor not initialized');
    }
    // 浏览器自动化接缝(工单 08):main 进程 WS 客户端连 daemon 控制面,
    // 端口来自 supervisor(supervisor 出口/daemonStatus 同源)。连接失败仅
    // 退避重连,不崩溃(降级为无自动化能力)。同一连接上的 daemon ui-event
    // 帧(工单 09:sessions-changed / scheduled-tasks-changed /
    // runtime-install-progress*)以同名事件名转发渲染层 —— Tauri 壳删除后
    // 这些事件的原投递方(app.emit)由本 sink 接管。
    // 这条连接同时是电脑控制的链路(工单 03):daemon 的活动事件决定提示条与全局 Esc,
    // 连接状态决定 fail-hidden(见 computer-use-arming.ts)。
    // browser_open 的渲染层往返协调器(自举对):daemon 的 open op 经 WS 到这里,
    // 再以 browser-agent-open 事件请渲染层开标签;渲染层的回包走 shell-bridge 的
    // browserAgentOpenResult 通道回到协调器(见 registerShellBridge 接线)。
    agentOpen = createAgentOpenCoordinator({
      sendOpenRequest: (payload) => {
        if (!mainWindow || mainWindow.isDestroyed()) return false;
        mainWindow.webContents.send('browser-agent-open', payload);
        return true;
      },
    });
    automation = createBrowserAutomationService({
      getPort: () => supervisor?.getPort() ?? null,
      readToken: () => readLocalDaemonToken(resolveAppDataDir()),
      resolveTarget: (browserId) => guests.resolveTarget(browserId),
      resolveMostRecent: () => guests.resolveMostRecent(),
      listTargets: () => guests.list(),
      openViaRenderer: (url) => agentOpen!.open(url),
      // 工单 03:`computer-use-activity` 不只是转发 —— 壳自己也要据此武装全局 Esc 与
      // 显隐提示条。「这台机器正在被驱动」的权威在 daemon:没人开界面、渲染层从没加载、
      // 浏览器/手机客户端在用,这些形态下渲染层都算不出来。
      onUiEvent: (name, payload) => {
        if (name === COMPUTER_USE_ACTIVITY_EVENT) {
          const active = parseComputerUseActivity(payload);
          // 认不出形状就什么都不做(旧 daemon 的其它事件撞名、载荷改版):宁可不动,
          // 也不拿半个载荷去撤掉别人的武装。
          if (active !== null) computerUseArming?.setDaemonActivity(active);
        }
        sendToRenderer(name, payload);
      },
      // 控制面链路状态(工单 03):断开即 fail-hidden(不挂一条按不动的急停提示)。
      onConnectionChange: (connected) => computerUseArming?.setDaemonLinkUp(connected),
      // 桌面只读观测(工单 04):窗口清单/截图/活动窗口。
      desktop: createDesktopCaptureHost(),
    });
    automation.start();
    // 全局 Esc 急停(工单 06;工单 03 起触发动作收敛成一次 daemon 急停调用):
    // 有电脑控制在飞时武装,按下去让 daemon 把驱动、限时授权与有活动的回合一起停下。
    const emergencyStopService = createEmergencyStopService({
      registerShortcut: (accelerator, handler) => globalShortcut.register(accelerator, handler),
      unregisterShortcut: (accelerator) => globalShortcut.unregister(accelerator),
      estopEverything: () => estopEverything(),
      log: (level, message) => {
        if (level === 'error') console.error(message);
        else if (level === 'warn') console.warn(message);
        else console.log(message);
      },
    });
    emergencyStop = emergencyStopService;
    // 控制中提示条(工单 10):屏幕上写明「电脑正在被控制,按 Esc 急停」。
    // 显示与否由武装真值合成后的结果决定(见 computer-use-arming.ts)。
    controlBanner = createControlBannerService({
      open: () => createControlBannerWindow({
        // 窗口层自己也补不回来时(系统关窗 + 重建失败)如实上报:否则服务层会一直记着
        // 「已显示」,把后面的显示请求全短路掉,这一整段操作里提示条再也回不来。
        onVisibilityLost: () => controlBanner?.setVisible(false),
      }),
      log: (level, message) => {
        if (level === 'error') console.error(message);
        else if (level === 'warn') console.warn(message);
        else console.log(message);
      },
    });
    // 电脑控制「武装」真值(工单 03/04):提示条显隐与全局 Esc 的唯一出口 —— 只认
    // daemon 的活动事件;链路断开即 fail-hidden(渲染层那条旧路径已退役,活性判据是
    // 控制面链路本身:见 browser-automation.ts 的 Ping/Pong 保活与连接状态回调)。
    const computerUseArmingService = createComputerUseArming({
      emergencyStop: emergencyStopService,
      controlBanner,
      log: (level, message) => {
        if (level === 'error') console.error(`[computer-use-arming] ${message}`);
        else if (level === 'warn') console.warn(`[computer-use-arming] ${message}`);
        else console.log(`[computer-use-arming] ${message}`);
      },
    });
    computerUseArming = computerUseArmingService;
    // 连接早于武装真值创建也不丢状态:用当前连接状态补一次(幂等,已在连线时是 no-op)。
    computerUseArmingService.setDaemonLinkUp(automation.isConnected());
    // 应用内更新器(工单 06):electron-updater(GitHub Releases);
    // 开发/未打包环境在服务内部自动禁用(check → unavailable)。
    const updater = createUpdaterService({
      isPackaged: () => app.isPackaged,
      sendToRenderer,
      // 更新器全过程落盘 logs/updater.log:失败原因原先只存在于内存里。
      logDir: resolveLogDir(),
    });
    unregisterBridge = registerShellBridge({
      getAppDataDir: resolveAppDataDir,
      getLogDir: resolveLogDir,
      getMainWindow: () => mainWindow,
      showMainWindow,
      supervisor,
      updater,
      sendToRenderer,
      browserGuests: guests,
      agentOpenResult: (payload) => agentOpen?.submitResult(payload) ?? false,
      syncUnreadBadge: unreadBadgeSync.sync,
    });
    createTray(() => {
      void quitApplication();
    });
  });

  // 关窗到托盘:window-all-closed 不退出(除非正在退出)。
  app.on('window-all-closed', () => {
    if (quitting) {
      app.quit();
    }
  });

  app.on('before-quit', (event) => {
    if (!quitting) {
      // 兜底:任何非托盘路径触发的 quit 也先停自有 daemon。
      event.preventDefault();
      void quitApplication();
    }
  });

  app.on('quit', () => {
    unregisterBridge?.();
    unregisterBridge = null;
    if (browserGuests) {
      app.off('web-contents-created', browserGuests.onWebContentsCreated);
      browserGuests = null;
    }
  });
}
