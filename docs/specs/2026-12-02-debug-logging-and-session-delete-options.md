# 调试日志开关、开发者模式与会话删除勾选

- 日期：2026-12-02
- 状态：已实现（随 2026-12 工作区改动落地）
- 关联代码：`crates/daemon/src/logging.rs`、`crates/daemon/src/config/types.rs`、`crates/daemon/src/services/provider.rs`、`crates/daemon/src/agent/mod.rs`、`apps/sidecar/src/claudeDebugLog.ts`、`apps/sidecar/src/claudeSubagentIdleHold.ts`、`src/components/settings/AboutSettings.tsx`、`src/components/session/SessionItem.tsx`、`src/components/settings/ArchivedSessionsPanel.tsx`

## 背景

排障时长期依赖环境变量（`CODEMUX_LOG_LEVEL`、`CODEMUX_MESSAGE_DEBUG`），需要重启才能生效，且桌面用户没有便捷入口；同时删除 Claude 会话时，是否连带删除原生会话记录此前是固定行为，用户没有选择权。本批改动把两者做成显式开关/勾选，并补上子智能体长审查被空闲守卫误杀的防护。

## 设计

### 1. 「调试日志」开关（`debug_logging`）

一条开关同时放开两层日志，两端都不需要重启：

- **daemon 侧**：`logging::set_debug_logging_enabled` 用 `AtomicBool` 记录进程内镜像，并提升 `log::max_level` 到 Debug——`log::max_level` 是静态分发闸门，只放宽 logger 的 enabled 不提升 max_level，debug 记录仍会被短路，所以两处必须同时改。守护启动时从 `config.debug_logging` 初始化。
- **sidecar 侧**：`claudeDebugLog.ts` 是 `[claude-debug]` 行的统一出口（标签、确认行、行构造）。daemon 向所有存活 sidecar 广播 `set_debug_logging` 命令热切换（存量 sidecar 不重启）；新 spawn 的 sidecar 在 `debug_logging_enabled()` 时注入 `CODEMUX_MESSAGE_DEBUG=1`。
- **可见性**：sidecar stderr 分类器（`classify_sidecar_stderr_line`）把 `[claude-debug]` 行提升为 info——否则默认 Info 上限会把它们整体吞掉，「开了像没开」。`[claude-debug]` 标签由 sidecar 的 `CLAUDE_DEBUG_TAG` 与 daemon 分类器**两处手工同步维护**（跨语言无法共享常量，改动标签必须同时改 `apps/sidecar/src/claudeDebugLog.ts` 与 `crates/daemon/src/agent/mod.rs`）。
- **环境变量杠杆并存**：`CODEMUX_LOG_LEVEL=debug|trace` 仍可放宽 daemon 级别且优先级更高（env 放宽后关开关不会收紧）。

链路：设置页开关 → `settingsStore.setDebugLogging`（乐观更新+失败回滚）→ companion `PATCH /app/config` 的 `debug_logging` 字段 → `set_debug_logging_for_companion`（写配置 + 进程内镜像）→ 广播 sidecar 命令。

### 2. 「开发者模式」开关（`developer_mode`）

关于页开关，控制「打开控制台」入口可见性（`shellFacade.toggleDevtools`）。daemon 仅持久化布尔值，无运行时行为。链路与上同（`developer_mode` patch 字段 → `set_developer_mode_for_companion`）。

### 3. 删除会话的「同时删除原生会话记录」勾选

删除确认框（`ConfirmDialog` 的 `bodyContent`）在 `supports(agent_kind, 'supports_native_delete')` 时提供勾选行：勾选后删除应用会话前先删原生会话文件（`deleteNativeFiles`），原生删除失败则中止整个删除并保留本地会话；不勾选只删应用侧记录。不支持原生删除的 kind（如 pi）不显示勾选。侧栏会话与归档面板共用同一交互。

### 4. 子智能体空闲守卫挂起（`SubagentIdleHold`）

forked/ambient 子智能体（如 `/review` 的 forked code-review）可在父会话里数分钟不产生任何帧，把回合空闲超时当心跳会误杀正常长审查。子智能体运行期间挂起回合空闲守卫，全部结算后恢复；设兜底上限（cap），超过后不再挂起，恢复的守卫在下一个静默窗口正常回收回合，防 SDK 挂死。

## 配置字段

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `debug_logging` | bool | `false` | daemon debug 日志 + sidecar 逐条消息日志 |
| `developer_mode` | bool | `false` | 关于页调试入口可见性 |

两个字段均 `#[serde(default)]`，旧配置文件缺字段时安全回落。

## 验收

- 开关「调试日志」后，daemon 立即出现 debug 级日志（含 sidecar stderr 未特判行），无需重启。
- 存量 sidecar 收到广播命令，`[claude-debug]` 行出现在 daemon 日志（info 级）；开关关闭后 `debug logging disabled (settings toggle)` 确认行可见。
- 删除 Claude 会话时勾选「同时删除原生会话记录」，原生会话文件与应用记录一并删除；取消勾选或 kind 不支持时原生文件保留。
- 开发者模式开启后关于页出现「打开控制台」，点击唤起 DevTools。
- 子智能体运行中的长审查不再触发回合空闲超时；超过兜底上限后守卫恢复回收。
