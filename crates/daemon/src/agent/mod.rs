pub mod attachments;
pub mod claude_history;
pub(crate) mod claude_subagent_history;
pub mod codex_history;
pub mod codex_proxy;
pub(crate) mod codex_subagent_history;
pub mod commands;
pub mod context_usage;
pub(crate) mod fork;
pub(crate) mod history_events;
pub mod history_import;
pub(crate) mod native_cleanup;
pub(crate) mod native_jsonl;
pub(crate) mod opencode_history;
pub(crate) mod opencode_subagent_history;
pub mod pi_history;
pub(crate) mod rewind;
pub(crate) mod session_lifecycle;
pub mod sidecar_events;
pub mod subagent_persist;
pub(crate) mod timeline_persist;
pub(crate) mod turn_artifact_summary;

use crate::paths::PathRoots;
use log::{debug, info, warn};
use std::io;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, Mutex as AsyncMutex};

const SIDECAR_RELATIVE_DIR: &str = "sidecar";
const SIDECAR_ENTRYPOINT: &str = "dist/index.js";
const SIDECAR_STDERR_CAPTURE_LIMIT: usize = 200;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum BuildEnvironment {
    Development,
    Release,
}

/// Handle to a running sidecar process.
pub struct SidecarHandle {
    child: Child,
    stdin_tx: mpsc::Sender<String>,
    /// The event binding used by the forwarding task. Re-bound when the sidecar
    /// is reused for a new `start` command so events reach the new frontend sink.
    binding: sidecar_events::SidecarEventBinding,
    /// Captured stderr lines from the sidecar process.
    pub stderr_lines: Arc<AsyncMutex<Vec<String>>>,
}

impl SidecarHandle {
    pub fn command_sender(&self) -> mpsc::Sender<String> {
        self.stdin_tx.clone()
    }

    pub fn event_binding(&self) -> sidecar_events::SidecarEventBinding {
        self.binding.clone()
    }

    /// Send a command string to the sidecar's stdin.
    pub async fn send_command(&self, cmd: &str) -> Result<(), String> {
        self.stdin_tx
            .send(cmd.to_string())
            .await
            .map_err(|_| "Failed to send command to sidecar".to_string())
    }

    /// Kill the sidecar process.
    pub async fn shutdown(&mut self) {
        let command = crate::agent_runtime::opencode::OpenCodeCommands::shutdown_command();
        let _ = self.send_command(&command.to_string()).await;
        let _ = self.child.wait().await;
    }
}

/// 向所有存活 sidecar 广播 `set_debug_logging`(设置页开关热生效)。
/// 正在退出的 sidecar 发送失败不算错误,只留 debug 痕迹。
pub async fn broadcast_sidecar_debug_logging(
    agent_state: &session_lifecycle::AgentState,
    enabled: bool,
) {
    // 命令 JSON 用 serde 构造,与仓内其他 sidecar 命令的构造方式保持一致。
    let command =
        serde_json::json!({ "type": "set_debug_logging", "enabled": enabled }).to_string();
    let sidecars = agent_state.sidecars.lock().await;
    for handle in sidecars.values() {
        if let Err(error) = handle.send_command(&command).await {
            debug!(target: "agent", "set_debug_logging broadcast failed: {}", error);
        }
    }
}

fn build_environment() -> BuildEnvironment {
    if cfg!(debug_assertions) {
        BuildEnvironment::Development
    } else {
        BuildEnvironment::Release
    }
}

fn sidecar_relative_path() -> PathBuf {
    PathBuf::from(SIDECAR_RELATIVE_DIR).join(SIDECAR_ENTRYPOINT)
}

fn resolve_sidecar_script_path(
    resource_dir: Option<&Path>,
    manifest_dir: &Path,
    environment: BuildEnvironment,
) -> Result<PathBuf, String> {
    let sidecar_rel = sidecar_relative_path();

    if environment == BuildEnvironment::Development {
        // Dev 布局:sidecar 是仓库根下的独立包(apps/sidecar),daemon crate 在
        // crates/daemon。仓库根按标记目录解析——布局重构后 manifest_dir 的父
        // 目录只是 `crates/`,拼出来的 crates/apps/sidecar 并不存在。
        let repo_root = crate::paths::repo_root_from_or_two_up(manifest_dir);
        return Ok(repo_root.join("apps").join(sidecar_rel));
    }

    if let Some(resource_dir) = resource_dir {
        let resource_path = resource_dir.join(&sidecar_rel);
        if resource_path.exists() {
            return Ok(resource_path);
        }
    }

    Err(format!(
        "Bundled sidecar was not found at {}. Rebuild the installer with bundle.resources including the sidecar directory.",
        sidecar_rel.display()
    ))
}

fn resolve_node_runtime_path(
    resource_dir: Option<&Path>,
    _environment: BuildEnvironment,
) -> Result<PathBuf, String> {
    // 随包 Node 运行时优先(资源根 `node/`),未随包时回落 PATH 中的 `node`。
    // 详见 `crate::toolchain`:这是「不依赖用户机器 Node 环境」的落点。
    Ok(crate::toolchain::resolve_node_binary(resource_dir))
}

fn missing_node_prerequisite_error(node_command: &str, script_path: &str) -> String {
    format!(
        "Node.js 18+ is required to run agent sessions. Install Node.js from https://nodejs.org/, make sure `{}` is available in PATH, then restart CodeMUX. Sidecar script: {}",
        node_command, script_path
    )
}

fn configure_sidecar_command(command: &mut Command) -> &mut Command {
    #[cfg(target_os = "windows")]
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW

    command
}

/// 把 `dir` 放到子进程 PATH 最前,让 sidecar 内部的 `node`/`npx`(如 MCP server、
/// pi 运行时)命中随包运行时,而不是用户 PATH 里的旧 Node。
fn prepend_to_child_path(dir: &Path) -> Option<std::ffi::OsString> {
    let mut paths = vec![dir.to_path_buf()];
    if let Some(existing) = std::env::var_os("PATH") {
        paths.extend(std::env::split_paths(&existing));
    }
    std::env::join_paths(paths).ok()
}

/// Strip Windows extended-length prefixes before passing paths to Node.js.
/// Packaged resource paths often use `\\?\`; Node's module loader mishandles them
/// and fails with `EISDIR: lstat 'D:'`.
fn normalize_windows_verbatim_path(path: PathBuf) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let text = path.to_string_lossy();
        if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{}", rest));
        }
        if let Some(rest) = text.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    path
}

/// sidecar stderr 一行的日志去向。
enum SidecarStderrLevel {
    /// 已知的 abort 清理噪音：进捕获缓冲但不进日志。
    Suppressed,
    Info,
    Warn,
    Debug,
}

/// sidecar stderr 行分级。`[claude-debug]`（CODEMUX_MESSAGE_DEBUG 调试行）
/// 必须提升为 info：daemon 日志上限默认 Info，debug 级会整体消失——调试
/// 开关「开了像没开」的根因之一。标签与 sidecar 的 `claudeDebugLog.ts` 同步维护。
fn classify_sidecar_stderr_line(line: &str) -> SidecarStderrLevel {
    if line.contains("Stream closed") || line.contains("Error in hook callback") {
        return SidecarStderrLevel::Suppressed;
    }
    if line.contains("[claude-debug]")
        || line.contains("[codex][compact")
        || line.contains("[opencode-task]")
        || line.contains("[perf]")
    {
        return SidecarStderrLevel::Info;
    }
    if line.to_ascii_lowercase().contains("error") {
        return SidecarStderrLevel::Warn;
    }
    SidecarStderrLevel::Debug
}

/// Spawn the sidecar process and return a handle + event receiver.
///
/// Events are raw JSON strings (one per line) from the sidecar's stdout.
/// The first event MUST be `{"type":"sidecar_ready"}`.
pub async fn spawn_sidecar(
    roots: &PathRoots,
    binding: sidecar_events::SidecarEventBinding,
) -> Result<(SidecarHandle, mpsc::Receiver<String>), String> {
    let resource_dir = roots.resource_dir.clone();
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let environment = build_environment();
    let script_path = normalize_windows_verbatim_path(resolve_sidecar_script_path(
        resource_dir.as_deref(),
        &manifest_dir,
        environment,
    )?);
    let node_path = resolve_node_runtime_path(resource_dir.as_deref(), environment)?;

    info!(target: "agent", "Spawning sidecar from {}", script_path.display());
    info!(target: "agent", "Using node runtime {}", node_path.display());

    let spawn_started = std::time::Instant::now();
    let mut command = Command::new(&node_path);
    configure_sidecar_command(
        command
            .arg(&script_path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped()),
    );
    // 随包运行时:把 node/npm/npx 所在目录放到子进程 PATH 最前,让 sidecar 内部
    // 的 node 调用与 sidecar 自身用同一份运行时。PATH 回落(裸 node 名)时不动。
    if let Some(bin_dir) = node_path.parent().filter(|_| node_path.is_absolute()) {
        if let Some(path) = prepend_to_child_path(bin_dir) {
            command.env("PATH", path);
        }
    }
    if crate::logging::debug_logging_enabled() {
        // 设置页「调试日志」开关:给 sidecar 注入逐条消息日志的环境变量。
        // 新 spawn 的 sidecar 立即生效;存量 sidecar 由 set_debug_logging 命令热切换。
        command.env("CODEMUX_MESSAGE_DEBUG", "1");
    }
    let mut child = command.spawn().map_err(|e| {
        if e.kind() == io::ErrorKind::NotFound {
            return missing_node_prerequisite_error(
                &node_path.display().to_string(),
                &script_path.display().to_string(),
            );
        }
        format!(
            "Failed to spawn sidecar with node={} script={}: {}",
            node_path.display(),
            script_path.display(),
            e
        )
    })?;

    // Set up stdin writer
    let stdin = child.stdin.take().ok_or("Failed to open sidecar stdin")?;
    let (stdin_tx, mut stdin_rx) = mpsc::channel::<String>(64);

    tokio::spawn(async move {
        use tokio::io::AsyncWriteExt;
        let mut stdin = stdin;
        while let Some(msg) = stdin_rx.recv().await {
            // 命令管道曾是全静默路径：write/flush 失败只会悄悄 break，之后所有
            // 命令 ok=true 入队却永远不被消费（2026-09-20 opencode rewind 后
            // warm resend 蒸发事故的观测盲区）。这里必须把失败与成功都留下痕迹。
            let command_type = serde_json::from_str::<serde_json::Value>(&msg)
                .ok()
                .and_then(|value| {
                    value
                        .get("type")
                        .and_then(|item| item.as_str())
                        .map(ToOwned::to_owned)
                })
                .unwrap_or_else(|| "unknown".to_string());
            let line = format!("{}\n", msg);
            if let Err(error) = stdin.write_all(line.as_bytes()).await {
                warn!(
                    target: "agent",
                    "Sidecar stdin write FAILED command_type={} error={} — all later commands will be lost until the sidecar restarts",
                    command_type,
                    error
                );
                break;
            }
            if let Err(error) = stdin.flush().await {
                warn!(
                    target: "agent",
                    "Sidecar stdin flush FAILED command_type={} error={} — all later commands will be lost until the sidecar restarts",
                    command_type,
                    error
                );
                break;
            }
            debug!(
                target: "agent",
                "Sidecar stdin command written command_type={}",
                command_type
            );
        }
    });

    // Set up stdout reader — uses oneshot to signal when the first event (ready) arrives
    let stdout = child.stdout.take().ok_or("Failed to open sidecar stdout")?;
    let stderr = child.stderr.take().ok_or("Failed to open sidecar stderr")?;
    let (event_tx, event_rx) = mpsc::channel::<String>(256);
    let (ready_tx, ready_rx) = tokio::sync::oneshot::channel::<Result<(), String>>();

    let stderr_lines = Arc::new(AsyncMutex::new(Vec::<String>::new()));
    let stderr_lines_for_task = stderr_lines.clone();

    tokio::spawn(async move {
        let reader = BufReader::new(stderr);
        let mut lines = reader.lines();
        while let Ok(Some(line)) = lines.next_line().await {
            {
                let mut captured = stderr_lines_for_task.lock().await;
                captured.push(line.clone());
                if captured.len() > SIDECAR_STDERR_CAPTURE_LIMIT {
                    let overflow = captured.len() - SIDECAR_STDERR_CAPTURE_LIMIT;
                    captured.drain(0..overflow);
                }
            }

            match classify_sidecar_stderr_line(&line) {
                SidecarStderrLevel::Suppressed => {
                    debug!(target: "sidecar_stderr", "(suppressed abort cleanup) {}", line);
                }
                SidecarStderrLevel::Info => {
                    info!(target: "sidecar_stderr", "{}", line);
                }
                SidecarStderrLevel::Warn => {
                    warn!(target: "sidecar_stderr", "{}", line);
                }
                SidecarStderrLevel::Debug => {
                    debug!(target: "sidecar_stderr", "{}", line);
                }
            }
        }
    });

    tokio::spawn(async move {
        let reader = BufReader::new(stdout);
        let mut lines = reader.lines();
        let mut ready_tx = Some(ready_tx);

        while let Ok(Some(line)) = lines.next_line().await {
            if let Some(tx) = ready_tx.take() {
                if line.contains("\"type\":\"sidecar_error\"") {
                    let _ = tx.send(Err(format!("Sidecar error: {}", line)));
                    return;
                }
                if !line.contains("\"type\":\"sidecar_ready\"") {
                    let _ = tx.send(Err(format!(
                        "Sidecar did not signal readiness before emitting: {}",
                        line
                    )));
                    return;
                }
                let _ = tx.send(Ok(()));
            }
            if event_tx.send(line).await.is_err() {
                break;
            }
        }
    });

    // Wait for sidecar to signal ready
    match ready_rx.await {
        Ok(Ok(())) => {
            info!(target: "agent", "Sidecar reported ready");
            info!(target: "perf", "[perf] sidecar spawn->ready elapsed_ms={}", spawn_started.elapsed().as_millis());
        }
        Ok(Err(e)) => return Err(e),
        Err(_) => {
            let stderr_summary = {
                let captured = stderr_lines.lock().await;
                captured
                    .iter()
                    .rev()
                    .take(5)
                    .cloned()
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect::<Vec<_>>()
                    .join(" | ")
            };

            if stderr_summary.is_empty() {
                return Err("Sidecar died before signaling ready".to_string());
            }

            return Err(format!(
                "Sidecar died before signaling ready. Recent stderr: {}",
                stderr_summary
            ));
        }
    }

    debug!(target: "agent", "Sidecar spawn completed successfully");
    let handle = SidecarHandle {
        child,
        stdin_tx,
        binding,
        stderr_lines,
    };
    Ok((handle, event_rx))
}

#[cfg(test)]
mod tests {
    use super::{
        classify_sidecar_stderr_line, missing_node_prerequisite_error, resolve_node_runtime_path,
        resolve_sidecar_script_path, BuildEnvironment, SidecarStderrLevel,
    };
    use std::path::Path;
    // 下面两个只在 #[cfg(target_os = "windows")] 的 verbatim 路径测试里用到;
    // 不隔离的话 unix 上 clippy 报 unused_imports。
    #[cfg(target_os = "windows")]
    use super::normalize_windows_verbatim_path;
    #[cfg(target_os = "windows")]
    use std::path::PathBuf;

    #[test]
    fn release_build_requires_bundled_sidecar_resources() {
        let manifest_dir = Path::new("manifest-root");
        let err = resolve_sidecar_script_path(None, manifest_dir, BuildEnvironment::Release)
            .expect_err("release builds should not fall back to the source tree");

        assert!(err.contains("Bundled sidecar was not found"));
    }

    #[test]
    fn development_build_falls_back_to_source_sidecar() {
        // 按真仓库布局断言(crates/daemon → 仓库根/apps/sidecar),而不是拿假路径
        // 数层数:布局重构把 crate 挪进 crates/ 后,旧的「父目录即仓库根」会拼出
        // 并不存在的 crates/apps/sidecar。
        let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        let path = resolve_sidecar_script_path(None, manifest_dir, BuildEnvironment::Development)
            .expect("dev builds should fall back to the source tree");

        let repo_root = crate::paths::repo_root_from_or_two_up(manifest_dir);
        let expected = repo_root
            .join("apps")
            .join("sidecar")
            .join("dist")
            .join("index.js");
        assert_eq!(path, expected);
        assert!(path.ends_with("apps/sidecar/dist/index.js"));
        assert!(
            !path.to_string_lossy().contains("crates"),
            "dev sidecar path must not be resolved under crates/: {}",
            path.display()
        );
    }

    #[test]
    fn development_build_prefers_source_sidecar_over_bundled_resource_copy() {
        let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        let resource_dir = Path::new("resource-root");
        let path = resolve_sidecar_script_path(
            Some(resource_dir),
            manifest_dir,
            BuildEnvironment::Development,
        )
        .expect("dev builds should always use the source tree sidecar");

        assert!(path.ends_with("apps/sidecar/dist/index.js"));
    }

    #[test]
    fn falls_back_to_path_node_command_when_not_bundled() {
        // 测试构建关闭 dev 回落,也没有随包运行时 → 裸 `node`,由 PATH 解析。
        let path = resolve_node_runtime_path(None, BuildEnvironment::Release)
            .expect("no bundled runtime should fall back to PATH node");

        assert_eq!(
            path,
            std::path::PathBuf::from(crate::toolchain::node_binary_name())
        );
    }

    #[test]
    fn prefers_bundled_node_runtime_from_resource_dir() {
        let temp = tempfile::tempdir().expect("tempdir");
        let node_dir = temp.path().join("node");
        std::fs::create_dir_all(&node_dir).expect("mkdir");
        let binary = crate::toolchain::node_binary_in(&node_dir);
        std::fs::create_dir_all(binary.parent().expect("binary parent")).expect("mkdir bin");
        std::fs::write(&binary, b"stub").expect("write stub");

        let path = resolve_node_runtime_path(Some(temp.path()), BuildEnvironment::Release)
            .expect("bundled runtime should resolve");

        assert_eq!(path, binary);
        assert!(path.is_absolute());
    }

    #[test]
    fn missing_node_error_tells_user_how_to_recover() {
        let message = missing_node_prerequisite_error("node.exe", "sidecar/dist/index.js");

        assert!(message.contains("Node.js 18+ is required"));
        assert!(message.contains("https://nodejs.org/"));
        assert!(message.contains("restart CodeMUX"));
    }

    #[test]
    #[cfg(target_os = "windows")]
    fn strips_windows_verbatim_prefix_from_sidecar_script_path() {
        let path = PathBuf::from(r"\\?\D:\CodeMUX\sidecar\dist\index.js");
        let normalized = normalize_windows_verbatim_path(path);

        assert_eq!(
            normalized,
            PathBuf::from(r"D:\CodeMUX\sidecar\dist\index.js")
        );
    }

    #[test]
    fn classifies_claude_debug_lines_as_info() {
        // 调试行即使 preview 里带 "error" 也归 info——未知行才落 debug 级。
        let line = "[claude-debug] message #1 type=system preview={\"error\":\"x\"}";
        assert!(matches!(
            classify_sidecar_stderr_line(line),
            SidecarStderrLevel::Info
        ));
    }

    #[test]
    fn keeps_known_noise_suppressed_and_perf_lines_info() {
        assert!(matches!(
            classify_sidecar_stderr_line("Stream closed"),
            SidecarStderrLevel::Suppressed
        ));
        assert!(matches!(
            classify_sidecar_stderr_line("[sidecar] [perf] claude ensure elapsed_ms=12"),
            SidecarStderrLevel::Info
        ));
    }

    #[test]
    fn keeps_error_lines_warn_and_plain_lines_debug() {
        assert!(matches!(
            classify_sidecar_stderr_line("boom: Error: provider rejected"),
            SidecarStderrLevel::Warn
        ));
        assert!(matches!(
            classify_sidecar_stderr_line("[sidecar] Captured Claude session ID: 123"),
            SidecarStderrLevel::Debug
        ));
    }
}
