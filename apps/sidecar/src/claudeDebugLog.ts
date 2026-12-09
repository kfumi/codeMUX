/**
 * Claude 消息调试日志的统一出口。
 *
 * 背景:`CODEMUX_MESSAGE_DEBUG=1` 打出的行曾直接以 `[claude-debug]` 前缀写
 * stderr,但 daemon 的 sidecar_stderr 分类器把未特判的行记在 debug 级,被
 * daemon 的 Info 日志上限吞掉——开关「开了像没开」。现在:标签、确认行、
 * 行构造集中在这里;daemon 侧(`crates/daemon/src/agent/mod.rs` 的
 * `classify_sidecar_stderr_line`)对 `[claude-debug]` 标签特判提升为 info,
 * 两处标签必须同步维护。
 */
const CLAUDE_DEBUG_TAG = '[claude-debug]';

/** `CODEMUX_MESSAGE_DEBUG=1`(或 `true`)时开启逐条消息日志。 */
export function debugLogEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.CODEMUX_MESSAGE_DEBUG;
  return value === '1' || value === 'true';
}

/** 包上 `[claude-debug]` 标签并补换行,供 daemon 分类器识别。 */
export function claudeDebugLine(message: string): string {
  return `${CLAUDE_DEBUG_TAG} ${message}\n`;
}

/** 运行期开关:env 决定初值,`set_debug_logging` 命令热切换(设置页开关)。 */
let runtimeDebugLogs = debugLogEnabled();

/** 当前的逐条消息日志开关(初值来自 env,可被设置页热切换覆盖)。 */
export function isClaudeDebugLogging(): boolean {
  return runtimeDebugLogs;
}

/** 设置页「调试日志」开关热切换。切换瞬间落一行确认日志——开/关在 daemon
 *  日志里都有迹可循,不会出现「开了像没开」的观测盲区。 */
export function setClaudeDebugLogging(enabled: boolean): void {
  if (runtimeDebugLogs === enabled) {
    return;
  }
  runtimeDebugLogs = enabled;
  process.stderr.write(claudeDebugLine(`debug logging ${enabled ? 'enabled' : 'disabled'} (settings toggle)`));
}
