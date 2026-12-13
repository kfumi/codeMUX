/**
 * Capability classification for the Daemon / Shell boundary.
 * Each capability maps to exactly one facade — daemon or shell.
 */
export type FacadeOwner = 'daemon' | 'shell';

export interface CapabilityEntry {
  id: string;
  owner: FacadeOwner;
  /** Companion route when owner is daemon and protocol-backed */
  companionRoute?: string;
  /** Daemon facade path, e.g. `session.list` or `git` */
  daemonMethod?: string;
  /** Shell facade method name */
  shellMethod?: string;
}

export const CAPABILITY_MANIFEST: CapabilityEntry[] = [
  // Session & Timeline
  { id: 'session.list', owner: 'daemon', companionRoute: 'GET /api/sessions', daemonMethod: 'session.list' },
  { id: 'session.archived', owner: 'daemon', companionRoute: 'GET /api/sessions/archived', daemonMethod: 'session.listArchived' },
  { id: 'session.create', owner: 'daemon', companionRoute: 'POST /api/sessions', daemonMethod: 'session.create' },
  { id: 'session.import', owner: 'daemon', companionRoute: 'GET|POST /api/sessions/import', daemonMethod: 'historyImport' },
  { id: 'session.timeline', owner: 'daemon', companionRoute: 'GET /api/sessions/:id/timeline', daemonMethod: 'timeline.get' },
  { id: 'session.archive', owner: 'daemon', companionRoute: 'POST /api/sessions/:id/archive', daemonMethod: 'session.archive' },
  { id: 'session.fork', owner: 'daemon', companionRoute: 'POST /api/sessions/:id/fork', daemonMethod: 'session.fork' },
  { id: 'session.rewind', owner: 'daemon', companionRoute: 'POST /api/sessions/:id/rewind', daemonMethod: 'session.rewind' },
  { id: 'session.settings', owner: 'daemon', companionRoute: 'PATCH /api/sessions/:id/settings', daemonMethod: 'session.updateSettings' },

  // Agent / messaging
  { id: 'agent.send', owner: 'daemon', companionRoute: 'POST /api/sessions/:id/messages', daemonMethod: 'session.sendMessage' },
  { id: 'agent.runtime-state', owner: 'daemon', companionRoute: 'GET /api/sessions/:id/state', daemonMethod: 'session.isTurnActive' },
  { id: 'agent.permission', owner: 'daemon', companionRoute: 'POST /api/permissions/respond', daemonMethod: 'session.respondToPermission' },
  { id: 'agent.computer-use-approval', owner: 'daemon', companionRoute: 'POST /api/computer-use/approval', daemonMethod: 'computerUse.respondToApproval' },
  { id: 'computer.control', owner: 'daemon', companionRoute: 'GET|POST /api/computer-use/*', daemonMethod: 'computerUse' },
  { id: 'agent.interactive', owner: 'daemon', companionRoute: 'POST /api/interactive/user-input', daemonMethod: 'session.respondToInteractive' },

  // Bootstrap & projects
  { id: 'bootstrap', owner: 'daemon', companionRoute: 'GET /api/bootstrap', daemonMethod: 'getBootstrap' },
  { id: 'project.list', owner: 'daemon', companionRoute: 'GET /api/projects', daemonMethod: 'project.list' },
  { id: 'project.create', owner: 'daemon', companionRoute: 'POST /api/projects', daemonMethod: 'project.create' },
  { id: 'project.delete', owner: 'daemon', companionRoute: 'DELETE /api/projects/:id', daemonMethod: 'project.delete' },
  { id: 'project.rename', owner: 'daemon', companionRoute: 'PATCH /api/projects/:id', daemonMethod: 'project.rename' },
  { id: 'project.reorder', owner: 'daemon', companionRoute: 'POST /api/projects/reorder', daemonMethod: 'project.reorder' },

  // Config / control plane
  { id: 'config.app', owner: 'daemon', companionRoute: 'GET|PATCH /api/config', daemonMethod: 'config.get' },
  { id: 'provider.manage', owner: 'daemon', companionRoute: 'GET|POST /api/providers', daemonMethod: 'provider.upsert' },
  { id: 'mcp.manage', owner: 'daemon', companionRoute: 'GET|POST /api/mcp', daemonMethod: 'mcp' },
  { id: 'skills.manage', owner: 'daemon', companionRoute: 'GET|POST /api/skills', daemonMethod: 'skills' },
  { id: 'scheduled.manage', owner: 'daemon', companionRoute: 'GET|POST /api/scheduled-tasks', daemonMethod: 'scheduledTasks' },
  { id: 'runtime.diagnostics', owner: 'daemon', companionRoute: 'GET /api/runtime/managed', daemonMethod: 'runtime.check' },
  { id: 'runtime.manage', owner: 'daemon', companionRoute: 'GET|POST|DELETE /api/runtime/managed/*', daemonMethod: 'runtime' },
  { id: 'usage.stats', owner: 'daemon', companionRoute: 'GET /api/usage/stats', daemonMethod: 'usage' },
  { id: 'workspace.files', owner: 'daemon', companionRoute: 'GET|POST /api/workspace/files', daemonMethod: 'workspace.list' },
  { id: 'workspace.git', owner: 'daemon', companionRoute: 'GET|POST /api/workspace/git', daemonMethod: 'git' },
  { id: 'terminal.pty', owner: 'daemon', companionRoute: 'WS /api/ws (terminal frames)', daemonMethod: 'terminal' },

  // Shell-only(dialog:工单 09 终态 —— lib/desktopDialogs.ts 直连壳桥,桥缺失显式报错)
  { id: 'browser.host', owner: 'shell', shellMethod: 'browser' },
  // computer.capture(工单 04):手动贴屏截主屏,只读且由用户主动发起,
  // 浏览器/移动形态没有桌面可截,入口据此隐藏。
  { id: 'computer.capture', owner: 'shell', shellMethod: 'captureDesktopScreen' },
  { id: 'dialog.file', owner: 'shell', shellMethod: 'openDialog' },
  { id: 'dialog.directory', owner: 'shell', shellMethod: 'openDialog' },
  // window.manage(工单 09 终态):窗口命令在 shellFacade(minimizeWindow 等),
  // 最大化态经 desktopBridge.onDesktopEvent('window-maximize-changed') 订阅。
  { id: 'window.manage', owner: 'shell', shellMethod: 'minimizeWindow' },
  // tray.manage:main 进程托盘,无渲染层方法面(托盘菜单/行为全在壳侧)。
  { id: 'tray.manage', owner: 'shell', shellMethod: 'tray' },
  // notification.badge(工单 01):未读角标由壳画到任务栏 / 托盘;渲染层只同步计数,
  // 浏览器 / 移动形态没有任务栏,据此跳过同步而不是留一个必然失败的调用。
  { id: 'notification.badge', owner: 'shell', shellMethod: 'syncUnreadBadgeCount' },
  // updater(工单 09 终态:features/update/electronUpdaterAdapter.ts 直连壳桥更新器通道)
  { id: 'updater', owner: 'shell', shellMethod: 'updater' },
  { id: 'open.external', owner: 'shell', shellMethod: 'openExternal' },
  // browser.control 的「配置写入」走 daemon PATCH /api/config;浏览器宿主
  // (WebView 托管)仍是 shell 能力(browser.host)。
  { id: 'browser.control', owner: 'daemon', companionRoute: 'PATCH /api/config', daemonMethod: 'config.setBrowserControl' },

  // 本机资源(工单 02 回归):这些方法只能由壳进程回答 —— 应用数据目录、
  // Electron 日志文件、本机 PATH 环境探测、外部 CLI 安装/升级。浏览器/移动
  // 形态没有对应后端,设置页据此隐藏入口而不是留一个必然失败的控件。
  { id: 'host.app-paths', owner: 'shell', shellMethod: 'getAppDataDirectory' },
  { id: 'host.logs', owner: 'shell', shellMethod: 'readLogFile' },
  // shell.explorer:资源管理器是桌面壳的概念,浏览器/移动形态没有对应后端,
  // 会话/项目菜单据此隐藏「在资源管理器中打开」而不是留一个必然报错的入口。
  { id: 'shell.explorer', owner: 'shell', shellMethod: 'openInExplorer' },
  // open.project-path(工单 02 回归):用本机默认程序/编辑器打开路径(资源管理器、
  // VS Code 等)。同为桌面壳概念,浏览器/移动形态没有对应后端,项目菜单与
  // 「打开项目」按钮据此隐藏,而不是留一个必然失败的入口。
  { id: 'open.project-path', owner: 'shell', shellMethod: 'openProjectPath' },
  // shell.open-path:用系统默认应用打开单个文件(Electron shell.openPath)。
  // 会话产物行的「使用默认应用打开」据此隐藏,浏览器/移动形态没有对应后端。
  { id: 'shell.open-path', owner: 'shell', shellMethod: 'openPath' },
  // companion.manage:「移动伴侣」管理本机对外的配对码 / 局域网 / 中继暴露,
  // daemon 管理面只接受回环来源(见 daemon-boundary/10),浏览器/移动形态点开
  // 必然报错 → 归为壳独占,图标轨与抽屉页脚据此隐藏入口。
  { id: 'companion.manage', owner: 'shell' },
  { id: 'host.git-check', owner: 'shell', shellMethod: 'checkGitEnvironment' },
  { id: 'host.agent-cli', owner: 'shell', shellMethod: 'checkAgentRuntimes' },
  // fs.ensure-directory:会话默认工作目录(~/CodemuxProject)的落盘创建。
  // 浏览器/移动形态没有壳桥,由 sidecar 侧 cwd 预检兜底报出明确错误。
  { id: 'fs.ensure-directory', owner: 'shell', shellMethod: 'ensureDirectory' },
];

/**
 * Daemon 门面的全部域。每个域都只能经 Daemon Client → Companion Server,
 * 不允许出现 invoke 回退(守卫测试扫描 `facades/daemon/` 源码)。
 */
export const PROTOCOL_BACKED_DAEMON_METHODS = [
  'session',
  'timeline',
  'project',
  'git',
  'provider',
  'config',
  'workspace',
  'terminal',
  'mcp',
  'skills',
  'scheduledTasks',
  'workTasks',
  'historyImport',
  'usage',
  'runtime',
  'computerUse',
  'companion',
] as const;

export const DAEMON_CAPABILITIES = CAPABILITY_MANIFEST.filter((entry) => entry.owner === 'daemon');
export const SHELL_CAPABILITIES = CAPABILITY_MANIFEST.filter((entry) => entry.owner === 'shell');

/** Methods that must never appear on the shell facade */
export const FORBIDDEN_SHELL_METHODS = [
  'sendMessage',
  'sendInput',
  'interruptSession',
  'respondToPermission',
  'respondToInteractive',
  'startAgentSession',
] as const;
