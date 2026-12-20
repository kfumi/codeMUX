//! Session runtime lifecycle: sidecar management, runtime configuration
//! resolution, session mapping persistence, and the core agent commands.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::Arc;

use crate::config::types::AgentKind;
use crate::daemon::DaemonState;
use crate::db::operations;
use crate::model_providers::{
    effective_api_key, is_provider_usable, pi_thinking_level, required_protocol,
    resolve_thinking_levels, select_agent_endpoint, strip_context_1m_suffix,
    with_context_1m_suffix, Protocol, ProviderModel,
};
use crate::provider_profiles::types::AgentTimeouts;
use log::{debug, info, warn};

use tokio::sync::{oneshot, Mutex};

use super::claude_history::find_claude_session_jsonl;
use super::codex_history::find_codex_session_jsonl;
use super::context_usage::{
    latest_claude_usage_from_values, latest_codex_usage_from_values, ThreadTokenUsageSnapshot,
};
use super::native_jsonl::read_json_stream_values;
use super::{spawn_sidecar, SidecarHandle};
use crate::agent_runtime::opencode::OpenCodeCommands;

pub(crate) fn home_dir() -> Result<PathBuf, String> {
    std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .map(PathBuf::from)
        .map_err(|_| "Cannot determine home directory".to_string())
}

pub(crate) fn get_agent_session_id(
    state: &crate::AppState,
    app_session_id: &str,
    agent_kind: AgentKind,
) -> Result<Option<String>, String> {
    let db = state.db.lock().unwrap();
    operations::get_agent_session_mapping(&db, app_session_id, agent_kind)
        .map(|mapping| mapping.map(|record| record.agent_session_id))
        .map_err(|err| err.to_string())
}

pub(crate) fn is_imported_session(
    state: &crate::AppState,
    session_id: &str,
) -> Result<bool, String> {
    let db = state.db.lock().unwrap();
    db.query_row(
        "SELECT origin FROM sessions WHERE id = ?1 LIMIT 1",
        [session_id],
        |row| row.get::<_, String>(0),
    )
    .map(|origin| origin == "imported")
    .map_err(|error| error.to_string())
}

pub(crate) fn reject_read_only_session(
    state: &crate::AppState,
    session_id: &str,
) -> Result<(), String> {
    let db = state.db.lock().unwrap();
    let is_read_only: i32 = db
        .query_row(
            "SELECT is_read_only FROM sessions WHERE id = ?1",
            [session_id],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())?;
    if is_read_only != 0 {
        return Err("会话为只读，原生会话无法恢复".to_string());
    }
    Ok(())
}

fn resolve_session_agent_kind(state: &crate::AppState, session_id: &str) -> Result<String, String> {
    let db = state.db.lock().unwrap();
    crate::agent_runtime::factory::session_runtime_kind_name(&db, session_id)
}

/// OpenCode 免费模型的虚拟供应商 id(sessions.provider_id)。不对应
/// ModelProvider 记录,由 resolve_active_runtime_config 专门识别(ADR 0017)。
const OPENCODE_FREE_PROVIDER_ID: &str = "opencode-free";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ResolvedRuntimeConfig {
    /// Model Provider id (sessions.provider_id).
    pub(crate) profile_id: String,
    pub(crate) api_key: Option<String>,
    pub(crate) base_url: Option<String>,
    pub(crate) model: Option<String>,
    pub(crate) provider: Option<String>,
    pub(crate) credential_source: Option<String>,
    pub(crate) timeouts: Option<AgentTimeouts>,
    /// Optional per-model limits forwarded to sidecar (Codex / OpenCode).
    pub(crate) model_limits: Option<serde_json::Value>,
}

fn agent_timeouts(
    config: &crate::config::types::AppConfig,
    agent_kind: AgentKind,
) -> Option<AgentTimeouts> {
    match agent_kind {
        AgentKind::ClaudeCode => config.agent_configs.claude_code.timeouts.clone(),
        AgentKind::Codex => config.agent_configs.codex.timeouts.clone(),
        AgentKind::Opencode => config.agent_configs.opencode.timeouts.clone(),
        AgentKind::Pi => config.agent_configs.pi.timeouts.clone(),
        AgentKind::GeminiCli => None,
    }
}

/// pi 额外要求 `thinkingLevelMap` 有显式条目的档位（pi 词表）。
///
/// pi-ai `getSupportedThinkingLevels` 对 `xhigh` / `max` 的判定是
/// `mapped !== undefined`——没有条目就不列为可用，请求会被静默降级到 `high`。
/// 其余档位在 `reasoning: true` 下默认可用。
const PI_LEVELS_REQUIRING_EXPLICIT_ENTRY: [&str; 2] = ["xhigh", "max"];

fn resolve_model_input_modalities(provider_model: &ProviderModel) -> Vec<String> {
    let mut modalities = vec!["text".to_string()];
    let mut has_image = false;

    if let Some(configured) = provider_model.input_modalities.as_ref() {
        for modality in configured {
            let normalized = modality.trim().to_ascii_lowercase();
            if normalized.is_empty() || normalized == "text" {
                continue;
            }
            if normalized == "image" {
                has_image = true;
            }
            if !modalities.iter().any(|entry| entry == &normalized) {
                modalities.push(normalized);
            }
        }
    } else if provider_model.supports_vision == Some(true) {
        has_image = true;
        modalities.push("image".to_string());
    }

    if has_image && !modalities.iter().any(|entry| entry == "image") {
        modalities.push("image".to_string());
    }
    modalities
}

fn resolve_active_runtime_config(
    state: &crate::AppState,
    session_id: &str,
) -> Result<ResolvedRuntimeConfig, String> {
    let agent_kind = resolve_session_agent_kind(state, session_id)?
        .parse::<AgentKind>()
        .map_err(|error| format!("无法解析会话智能体类型: {}", error))?;

    if required_protocol(agent_kind).is_none() {
        return Err(format!(
            "智能体 {} 暂不支持 Model Provider 运行时注入",
            agent_kind.as_str()
        ));
    }

    let config = state.config.lock().unwrap();
    let (persisted_provider_id, persisted_model): (Option<String>, Option<String>) = {
        let db = state.db.lock().unwrap();
        db.query_row(
            "SELECT provider_id, model FROM sessions WHERE id = ?1 LIMIT 1",
            [session_id],
            |row| {
                let pid: Option<String> = row.get(0)?;
                let model: Option<String> = row.get(1)?;
                Ok((pid, model))
            },
        )
        .map_err(|error| format!("无法读取会话供应商快照: {}", error))?
    };
    let session_model = persisted_model
        .as_deref()
        .map(str::trim)
        .filter(|model| !model.is_empty());

    let provider_id = persisted_provider_id
        .as_deref()
        .filter(|id| !id.is_empty())
        .or(config.active_provider_id.as_deref())
        .ok_or_else(|| "尚未配置可用的模型供应商".to_string())?;

    // OpenCode 免费模型绑定虚拟供应商 `opencode-free`,不对应 ModelProvider
    // 记录:发送直接落到 opencode 原生 `opencode` provider(Zen),凭据走本机
    // opencode 登录态(credential_source=opencode),不注入 CodeMUX 供应商的
    // key/baseUrl。免费层有「仅限 OpenCode 内使用」的客户端门禁,该路径天然
    // 满足;见 ADR 0017。
    if agent_kind == AgentKind::Opencode && provider_id == OPENCODE_FREE_PROVIDER_ID {
        let model = session_model
            .ok_or_else(|| "尚未选择模型，请重新选择免费模型".to_string())?
            .to_string();
        return Ok(ResolvedRuntimeConfig {
            profile_id: OPENCODE_FREE_PROVIDER_ID.to_string(),
            api_key: None,
            base_url: None,
            model: Some(model),
            provider: Some("opencode".to_string()),
            credential_source: Some("opencode".to_string()),
            timeouts: agent_timeouts(&config, agent_kind),
            model_limits: None,
        });
    }

    let provider = config
        .model_providers
        .iter()
        .find(|item| item.id == provider_id)
        .ok_or_else(|| format!("会话绑定的供应商不存在，请重新选择供应商（id={provider_id}）"))?;

    if !is_provider_usable(provider, agent_kind) {
        let hint = match agent_kind {
            AgentKind::ClaudeCode => "缺少可用的 Anthropic 端点或 API Key / 默认模型",
            AgentKind::Opencode => "缺少可用的 OpenAI 兼容端点或 API Key / 默认模型",
            AgentKind::Codex => "缺少可用的 OpenAI Responses 端点 / API Key / 默认模型",
            AgentKind::Pi => "缺少可用的 Anthropic 或 OpenAI 兼容端点 / API Key / 默认模型",
            AgentKind::GeminiCli => "暂不支持 Model Provider 运行时注入",
        };
        return Err(format!(
            "供应商「{}」对 {} 不可用：{}（或已禁用）",
            provider.name,
            agent_kind.as_str(),
            hint
        ));
    }

    let endpoint = select_agent_endpoint(provider, agent_kind).ok_or_else(|| {
        format!(
            "供应商「{}」缺少 {} 可用端点",
            provider.name,
            agent_kind.as_str()
        )
    })?;

    let api_key = effective_api_key(provider, endpoint);
    if api_key.is_empty() {
        return Err(format!("供应商「{}」未配置 API Key", provider.name));
    }

    let model = session_model
        .map(str::to_string)
        .or_else(|| {
            let default_model = provider.default_model.trim();
            (!default_model.is_empty()).then(|| default_model.to_string())
        })
        .ok_or_else(|| format!("供应商「{}」没有可用模型", provider.name))?;

    let model_base = strip_context_1m_suffix(&model);
    let provider_model = provider
        .models
        .iter()
        .find(|entry| strip_context_1m_suffix(entry.id.trim()) == model_base)
        .ok_or_else(|| format!("模型 `{model}` 不在供应商「{}」的模型列表中", provider.name))?;

    let model = match agent_kind {
        AgentKind::ClaudeCode => {
            if provider_model.context_1m.unwrap_or(false) {
                with_context_1m_suffix(&model_base)
            } else {
                model_base
            }
        }
        // Codex / OpenCode should never receive Claude's `[1m]` request marker.
        _ => model_base,
    };

    let model_limits = match agent_kind {
        AgentKind::Codex | AgentKind::Opencode => {
            let mut limits = serde_json::Map::new();
            if let Some(context_window) = provider_model.context_window.filter(|value| *value > 0) {
                limits.insert(
                    "contextWindow".to_string(),
                    serde_json::Value::Number(context_window.into()),
                );
            }
            if matches!(agent_kind, AgentKind::Codex | AgentKind::Opencode) {
                let modalities = resolve_model_input_modalities(provider_model);
                limits.insert(
                    "inputModalities".to_string(),
                    serde_json::Value::Array(
                        modalities
                            .into_iter()
                            .map(serde_json::Value::String)
                            .collect(),
                    ),
                );
            }
            if agent_kind == AgentKind::Opencode {
                if let Some(max_input) = provider_model.max_input_tokens.filter(|value| *value > 0)
                {
                    limits.insert(
                        "maxInputTokens".to_string(),
                        serde_json::Value::Number(max_input.into()),
                    );
                }
                if let Some(max_output) =
                    provider_model.max_output_tokens.filter(|value| *value > 0)
                {
                    limits.insert(
                        "maxOutputTokens".to_string(),
                        serde_json::Value::Number(max_output.into()),
                    );
                }
            }
            (!limits.is_empty()).then_some(serde_json::Value::Object(limits))
        }
        // pi models.json 的模型条目：contextWindow / maxTokens（输出上限），
        // reasoning / thinkingLevelMap（是否声明支持思考），input（输入模态）。
        AgentKind::Pi => {
            let mut limits = serde_json::Map::new();
            if let Some(context_window) = provider_model.context_window.filter(|value| *value > 0) {
                limits.insert(
                    "contextWindow".to_string(),
                    serde_json::Value::Number(context_window.into()),
                );
            }
            if let Some(max_output) = provider_model.max_output_tokens.filter(|value| *value > 0) {
                limits.insert(
                    "maxTokens".to_string(),
                    serde_json::Value::Number(max_output.into()),
                );
            }
            // `reasoning` 是 pi 是否认为该模型支持思考的开关：不声明时 pi 取
            // `definition.reasoning ?? false`，于是可用档位只有 `off`，任何请求都被
            // 钳回 `off`，且不会向供应商发送 thinking 参数。只在用户明确声明支持时
            // 写，避免对非推理模型发出无效参数。
            if let Some(levels) = resolve_thinking_levels(provider_model) {
                limits.insert("reasoning".to_string(), serde_json::Value::Bool(true));
                // 逐档精确声明：勾选的档写自己的名字（pi 用它作为线路上的
                // reasoning effort），未勾选的写 `null` —— pi 的
                // `getSupportedThinkingLevels` 会把 `null` 档从可用列表剔除，于是
                // 选择器只留下用户勾过的那几档。
                //
                // `xhigh` / `max` 是 pi 的硬要求：这两个档没有显式条目就不存在，
                // 请求会被降级到 `high`。此前我们无条件给这两档补条目，等于对所有
                // 声明支持的模型强行开到最高档；现在只在用户真的勾了它们时才写。
                let thinking_level_map: serde_json::Map<String, serde_json::Value> =
                    // 先把需要显式条目但未勾选的档写成 null，勾上的再覆盖回去。
                    PI_LEVELS_REQUIRING_EXPLICIT_ENTRY
                        .iter()
                        .map(|name| (name.to_string(), serde_json::Value::Null))
                        .chain(levels.iter().map(|level| {
                            let name = pi_thinking_level(level)
                                .expect("resolve_thinking_levels 只返回已归一化的档位");
                            (name.to_string(), serde_json::Value::String(name.to_string()))
                        }))
                        .collect();
                limits.insert(
                    "thinkingLevelMap".to_string(),
                    serde_json::Value::Object(thinking_level_map),
                );
            }
            // pi 的模型条目默认 `input: ["text"]`，未声明图像的模型会被 pi 把图片块
            // 换成「(image omitted: ...)」占位符。pi 的 input 只接受 text / image，
            // 其它模态写进去会让整份 models.json 校验失败，故在此过滤。
            let input: Vec<serde_json::Value> = resolve_model_input_modalities(provider_model)
                .into_iter()
                .filter(|modality| modality == "text" || modality == "image")
                .map(serde_json::Value::String)
                .collect();
            limits.insert("input".to_string(), serde_json::Value::Array(input));
            (!limits.is_empty()).then_some(serde_json::Value::Object(limits))
        }
        _ => None,
    };

    let (opencode_provider, credential_source) = match agent_kind {
        AgentKind::Opencode => (
            Some(
                provider
                    .opencode_provider_key
                    .clone()
                    .unwrap_or_else(|| "codemux-openai".to_string()),
            ),
            Some("codemux".to_string()),
        ),
        // pi 的供应商命名空间跟随所选端点协议：Anthropic 端点 → `anthropic`
        // （ANTHROPIC_* 环境变量），OpenAI 兼容端点 → `openai`（OPENAI_*）。
        AgentKind::Pi => {
            let provider_key = match endpoint.protocol {
                Protocol::Anthropic => "anthropic",
                _ => "openai",
            };
            (Some(provider_key.to_string()), Some("codemux".to_string()))
        }
        _ => (None, None),
    };

    let resolved = ResolvedRuntimeConfig {
        profile_id: provider.id.clone(),
        api_key: Some(api_key),
        base_url: Some(endpoint.base_url.clone()),
        model: Some(model),
        provider: opencode_provider,
        credential_source,
        timeouts: agent_timeouts(&config, agent_kind),
        model_limits,
    };
    drop(config);

    if persisted_provider_id.is_none() {
        let db = state.db.lock().unwrap();
        operations::update_session_provider(
            &db,
            session_id,
            Some(&resolved.profile_id),
            resolved.model.as_deref().unwrap_or_default(),
            None,
        )
        .map_err(|error| format!("无法保存会话供应商快照: {}", error))?;
    }

    Ok(resolved)
}

pub(crate) type SessionLifecycleLock = Arc<Mutex<()>>;
pub(crate) type SessionLifecycleLocks = Arc<Mutex<HashMap<String, SessionLifecycleLock>>>;
pub(crate) type SessionGenerations = Arc<Mutex<HashMap<String, u64>>>;
pub(crate) type SessionDeleteWaiters =
    Arc<Mutex<HashMap<String, oneshot::Sender<Result<(), String>>>>>;
pub(crate) type SessionForkWaiters =
    Arc<Mutex<HashMap<String, oneshot::Sender<Result<String, String>>>>>;
pub(crate) type SessionRewindFilesWaiters =
    Arc<Mutex<HashMap<String, oneshot::Sender<Result<Vec<String>, String>>>>>;
pub(crate) type SessionRewindConversationWaiters =
    Arc<Mutex<HashMap<String, oneshot::Sender<Result<String, String>>>>>;

pub struct AgentState {
    pub sidecars: Arc<Mutex<HashMap<String, SidecarHandle>>>,
    pub session_startup_locks: SessionLifecycleLocks,
    pub session_generations: SessionGenerations,
    pub session_delete_waiters: SessionDeleteWaiters,
    pub session_fork_waiters: SessionForkWaiters,
    pub session_rewind_files_waiters: SessionRewindFilesWaiters,
    pub session_rewind_conversation_waiters: SessionRewindConversationWaiters,
    /// Port of the running codex compat proxy, if any.
    pub proxy_port: Arc<Mutex<Option<u16>>>,
}

impl Default for AgentState {
    fn default() -> Self {
        Self {
            sidecars: Arc::new(Mutex::new(HashMap::new())),
            session_startup_locks: Arc::new(Mutex::new(HashMap::new())),
            session_generations: Arc::new(Mutex::new(HashMap::new())),
            session_delete_waiters: Arc::new(Mutex::new(HashMap::new())),
            session_fork_waiters: Arc::new(Mutex::new(HashMap::new())),
            session_rewind_files_waiters: Arc::new(Mutex::new(HashMap::new())),
            session_rewind_conversation_waiters: Arc::new(Mutex::new(HashMap::new())),
            proxy_port: Arc::new(Mutex::new(None)),
        }
    }
}

pub(crate) async fn session_lifecycle_lock(
    agent_state: &AgentState,
    session_id: &str,
) -> SessionLifecycleLock {
    let mut locks = agent_state.session_startup_locks.lock().await;
    locks
        .entry(session_id.to_string())
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

pub(crate) async fn begin_session_generation(agent_state: &AgentState, session_id: &str) -> u64 {
    let mut generations = agent_state.session_generations.lock().await;
    let generation = generations.entry(session_id.to_string()).or_insert(0);
    *generation = generation
        .checked_add(1)
        .expect("session runtime generation exhausted");
    *generation
}

async fn opencode_runtime_generation(agent_state: &AgentState, session_id: &str) -> u64 {
    if agent_state.sidecars.lock().await.contains_key(session_id) {
        let generations = agent_state.session_generations.lock().await;
        if let Some(&generation) = generations.get(session_id) {
            return generation;
        }
    }
    begin_session_generation(agent_state, session_id).await
}

pub(crate) async fn invalidate_session_generation(agent_state: &AgentState, session_id: &str) {
    let _ = begin_session_generation(agent_state, session_id).await;
}

async fn mapping_generation_is_current(
    session_generations: &SessionGenerations,
    session_id: &str,
    generation: u64,
) -> bool {
    session_generations.lock().await.get(session_id).copied() == Some(generation)
}

struct AgentSessionTitleEvent {
    app_session_id: String,
    agent_kind: AgentKind,
    title: String,
    runtime_generation: Option<u64>,
}

fn parse_agent_session_title_event(event: &str) -> Result<Option<AgentSessionTitleEvent>, String> {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(event) else {
        if event.contains("\"type\"") && event.contains("agent_session_title") {
            return Err("Invalid agent session title event: malformed JSON".to_string());
        }
        return Ok(None);
    };

    if value.get("type").and_then(|entry| entry.as_str()) != Some("agent_session_title") {
        return Ok(None);
    }

    let app_session_id = value
        .get("app_session_id")
        .and_then(|entry| entry.as_str())
        .ok_or_else(|| "Invalid agent session title event: missing app_session_id".to_string())?;
    let agent_kind_str = value
        .get("agent_kind")
        .and_then(|entry| entry.as_str())
        .ok_or_else(|| "Invalid agent session title event: missing agent_kind".to_string())?;
    let title = value
        .get("title")
        .and_then(|entry| entry.as_str())
        .ok_or_else(|| "Invalid agent session title event: missing title".to_string())?;
    let agent_kind = AgentKind::from_str(agent_kind_str).map_err(|_| {
        format!(
            "Invalid agent session title event: unknown agent_kind={}",
            agent_kind_str
        )
    })?;

    Ok(Some(AgentSessionTitleEvent {
        app_session_id: app_session_id.to_string(),
        agent_kind,
        title: title.to_string(),
        runtime_generation: value
            .get("runtime_generation")
            .and_then(|entry| entry.as_u64()),
    }))
}

/// 原生标题事件落库（`refresh_auto_session_title`：锁定跳过 / 未变跳过），
/// 变化时向 companion 广播 `session_title_changed`。返回是否为标题事件。
async fn handle_agent_session_title_event(
    state: &crate::AppState,
    session_generations: &SessionGenerations,
    companion_state: &Arc<crate::companion::CompanionState>,
    event: &str,
) -> Result<bool, String> {
    let Some(title_event) = parse_agent_session_title_event(event)? else {
        return Ok(false);
    };

    // OpenCode 事件带代际：会话被 reset/重建后代际过期，旧代际的标题丢弃。
    if title_event.agent_kind == AgentKind::Opencode {
        if let Some(generation) = title_event.runtime_generation {
            if !mapping_generation_is_current(
                session_generations,
                &title_event.app_session_id,
                generation,
            )
            .await
            {
                debug!(
                    target: "agent",
                    "Dropping stale OpenCode session title after reset app_session_id={}",
                    title_event.app_session_id
                );
                return Ok(true);
            }
        }
    }

    let changed = {
        let db = state.db.lock().unwrap();
        let session_exists: bool = db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sessions WHERE id = ?1)",
                [&title_event.app_session_id],
                |row| row.get::<_, bool>(0),
            )
            .unwrap_or(false);
        if !session_exists {
            debug!(
                target: "agent",
                "Ignoring agent session title for unknown app_session_id={}",
                title_event.app_session_id
            );
            return Ok(true);
        }
        operations::refresh_auto_session_title(&db, &title_event.app_session_id, &title_event.title)
            .map_err(|error| {
                format!(
                    "Failed to refresh session title app_session_id={}: {}",
                    title_event.app_session_id, error
                )
            })?
    };

    if changed {
        info!(
            target: "agent",
            "Refreshed native session title app_session_id={} agent_kind={}",
            title_event.app_session_id,
            title_event.agent_kind.as_str()
        );
        crate::companion::events::broadcast_session_title_changed(
            companion_state,
            &title_event.app_session_id,
            &operations::normalize_session_title(&title_event.title),
        );
    }

    Ok(true)
}

async fn ensure_sidecar_for_session(
    app_state: Arc<crate::AppState>,
    agent_state: Arc<AgentState>,
    companion_state: Arc<crate::companion::CompanionState>,
    roots: crate::paths::PathRoots,
    session_id: &str,
    sink: Arc<dyn super::sidecar_events::SidecarEventSink>,
    replace_event_channel: bool,
) -> Result<(), String> {
    let existing_binding = {
        let sidecars = agent_state.sidecars.lock().await;
        sidecars.get(session_id).map(SidecarHandle::event_binding)
    };
    if let Some(binding) = existing_binding {
        if replace_event_channel {
            binding.bind(sink).await;
        }
        info!(target: "agent", "Reusing existing sidecar for session_id={}", session_id);
        return Ok(());
    }

    let binding = super::sidecar_events::SidecarEventBinding::unbound();
    binding.bind(sink).await;
    let (handle, mut rx) = spawn_sidecar(&roots, binding).await?;
    let event_binding = handle.binding.clone();
    let session_startup_locks = agent_state.session_startup_locks.clone();
    let session_generations = agent_state.session_generations.clone();
    let session_delete_waiters = agent_state.session_delete_waiters.clone();
    let session_fork_waiters = agent_state.session_fork_waiters.clone();
    let session_rewind_files_waiters = agent_state.session_rewind_files_waiters.clone();
    let session_rewind_conversation_waiters =
        agent_state.session_rewind_conversation_waiters.clone();
    let session_id_clone = session_id.to_string();
    let agent_state_task = agent_state.clone();
    tokio::spawn(async move {
        while let Some(event) = rx.recv().await {
            // sidecar_error 不在 CodeMUX domain 事件集合里：不落库、不广播、
            // 也没有任何日志 —— sidecar 报的错就这样消失（含 stdin JSON 解析
            // 失败这类关键线索）。至少留一行 warn。
            if event.contains("\"type\":\"sidecar_error\"") {
                let preview: String = event.chars().take(500).collect();
                warn!(target: "agent", "Sidecar reported sidecar_error for session_id={}: {}", session_id_clone, preview);
            }
            if let Some(result) = parse_session_delete_result_event(&event) {
                if let Some(waiter) = session_delete_waiters
                    .lock()
                    .await
                    .remove(&result.request_id)
                {
                    let _ = waiter.send(result.result);
                }
                continue;
            }
            if let Some(result) = parse_session_fork_result_event(&event) {
                if let Some(waiter) = session_fork_waiters.lock().await.remove(&result.request_id) {
                    let _ = waiter.send(result.result);
                }
                continue;
            }
            if let Some(result) = parse_session_rewind_files_result_event(&event) {
                if let Some(waiter) = session_rewind_files_waiters
                    .lock()
                    .await
                    .remove(&result.request_id)
                {
                    let _ = waiter.send(result.result);
                }
                continue;
            }
            if let Some(result) = parse_session_rewind_conversation_result_event(&event) {
                if let Some(waiter) = session_rewind_conversation_waiters
                    .lock()
                    .await
                    .remove(&result.request_id)
                {
                    let _ = waiter.send(result.result);
                }
                continue;
            }
            match handle_agent_session_mapping_event(
                &app_state,
                &session_startup_locks,
                &session_generations,
                &event,
            )
            .await
            {
                Ok(true) => continue,
                Ok(false) => {
                    match handle_agent_session_title_event(
                        &app_state,
                        &session_generations,
                        &companion_state,
                        &event,
                    )
                    .await
                    {
                        Ok(true) => continue,
                        Ok(false) => {}
                        Err(error) => {
                            let error_event = serde_json::json!({
                                "type": "sidecar_error",
                                "error": error,
                            })
                            .to_string();
                            event_binding.send(error_event).await;
                            continue;
                        }
                    }
                    // 持久化独占一个阻塞线程：这条路径会取 DB 互斥锁并同步写
                    // SQLite（默认 journal 模式下每个事务两次 fsync），跑在 tokio
                    // worker 上会把该会话后续所有 delta 广播一起堵住 —— 表现就是
                    // "突发卡顿 + 随后脉冲式补发"。解析也只做一次。
                    let persist_started = std::time::Instant::now();
                    let broadcast_events = {
                        let state_for_persist = app_state.clone();
                        let raw_event = event.clone();
                        tokio::task::spawn_blocking(move || {
                            crate::agent::timeline_persist::ingest_sidecar_event(
                                &state_for_persist,
                                &raw_event,
                            )
                        })
                        .await
                        .unwrap_or_else(|error| {
                            log::warn!(
                                target: "agent",
                                "Sidecar persistence task failed for session_id={}: {}",
                                session_id_clone,
                                error
                            );
                            Vec::new()
                        })
                    };
                    let persist_elapsed_ms = persist_started.elapsed().as_millis();
                    if persist_elapsed_ms >= 100 {
                        log::warn!(target: "perf", "[perf] slow sidecar event persist blocked broadcast elapsed_ms={persist_elapsed_ms} session_id={session_id_clone}");
                    }
                    crate::companion::handle_sidecar_event_for_companion(
                        &app_state,
                        &agent_state_task,
                        &companion_state,
                        &roots,
                        broadcast_events,
                    );
                    event_binding.send(event).await;
                }
                Err(error) => {
                    let error_event = serde_json::json!({
                        "type": "sidecar_error",
                        "error": error,
                    })
                    .to_string();
                    event_binding.send(error_event).await;
                }
            }
        }
        info!(target: "agent", "Sidecar stream closed for session_id={}", session_id_clone);
        // 流关掉 = 这条 sidecar 不会再有任何事件(工单 05)。只有它**仍是**这个会话的
        // 当前 sidecar 时才允许对账:会话若已经换了新的 sidecar(新回合在跑),这条泵的
        // 关闭是陈旧信号,拿它去收新回合的真值会把活着的回合作废。要不要收口由
        // companion 侧再判一次(回合是否还挂着,见 handle_agent_stream_closed_for_companion)。
        let still_current = {
            let sidecars = agent_state_task.sidecars.lock().await;
            sidecars
                .get(&session_id_clone)
                .map(|handle| handle.event_binding().same_channel(&event_binding))
                .unwrap_or(false)
        };
        if still_current {
            crate::companion::handle_agent_stream_closed_for_companion(
                &app_state,
                &agent_state_task,
                &companion_state,
                &roots,
                &session_id_clone,
            );
        }
    });

    let mut sidecars = agent_state.sidecars.lock().await;
    sidecars.insert(session_id.to_string(), handle);

    Ok(())
}

struct AgentSessionMappingEvent {
    app_session_id: String,
    agent_kind: AgentKind,
    agent_session_id: String,
    runtime_generation: Option<u64>,
}

pub(crate) struct SessionDeleteResultEvent {
    pub request_id: String,
    pub result: Result<(), String>,
}

pub(crate) struct SessionForkResultEvent {
    pub request_id: String,
    pub result: Result<String, String>,
}

pub(crate) fn parse_session_delete_result_event(event: &str) -> Option<SessionDeleteResultEvent> {
    let value = serde_json::from_str::<serde_json::Value>(event).ok()?;
    if value.get("type").and_then(|entry| entry.as_str()) != Some("session_delete_result") {
        return None;
    }
    let request_id = value.get("request_id")?.as_str()?.to_string();
    let ok = value
        .get("ok")
        .and_then(|entry| entry.as_bool())
        .unwrap_or(false);
    let result = if ok {
        Ok(())
    } else {
        Err(value
            .get("error")
            .and_then(|entry| entry.as_str())
            .unwrap_or("OpenCode session deletion failed")
            .to_string())
    };
    Some(SessionDeleteResultEvent { request_id, result })
}

pub(crate) fn parse_session_fork_result_event(event: &str) -> Option<SessionForkResultEvent> {
    let value = serde_json::from_str::<serde_json::Value>(event).ok()?;
    if value.get("type").and_then(|entry| entry.as_str()) != Some("session_fork_result") {
        return None;
    }
    let request_id = value.get("request_id")?.as_str()?.to_string();
    let result = if value
        .get("ok")
        .and_then(|entry| entry.as_bool())
        .unwrap_or(false)
    {
        value
            .get("agent_session_id")
            .and_then(|entry| entry.as_str())
            .filter(|entry| !entry.is_empty())
            .map(ToOwned::to_owned)
            .ok_or_else(|| "Provider fork result did not include an agent session ID".to_string())
    } else {
        Err(value
            .get("error")
            .and_then(|entry| entry.as_str())
            .unwrap_or("Provider session fork failed")
            .to_string())
    };
    Some(SessionForkResultEvent { request_id, result })
}

pub(crate) struct SessionRewindFilesResultEvent {
    pub request_id: String,
    pub result: Result<Vec<String>, String>,
}

pub(crate) fn parse_session_rewind_files_result_event(
    event: &str,
) -> Option<SessionRewindFilesResultEvent> {
    let value = serde_json::from_str::<serde_json::Value>(event).ok()?;
    if value.get("type").and_then(|entry| entry.as_str()) != Some("session_rewind_files_result") {
        return None;
    }
    let request_id = value.get("request_id")?.as_str()?.to_string();
    let result = if value
        .get("ok")
        .and_then(|entry| entry.as_bool())
        .unwrap_or(false)
    {
        let files_changed = value
            .get("files_changed")
            .and_then(|entry| entry.as_array())
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| item.as_str().map(str::to_string))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        Ok(files_changed)
    } else {
        Err(value
            .get("error")
            .and_then(|entry| entry.as_str())
            .unwrap_or("Provider file rewind failed")
            .to_string())
    };
    Some(SessionRewindFilesResultEvent { request_id, result })
}

pub(crate) struct SessionRewindConversationResultEvent {
    pub request_id: String,
    /// 成功时携带 fork 后的新原生会话文件路径（pi 会话树 rewind）。
    pub result: Result<String, String>,
}

pub(crate) fn parse_session_rewind_conversation_result_event(
    event: &str,
) -> Option<SessionRewindConversationResultEvent> {
    let value = serde_json::from_str::<serde_json::Value>(event).ok()?;
    if value.get("type").and_then(|entry| entry.as_str())
        != Some("session_rewind_conversation_result")
    {
        return None;
    }
    let request_id = value.get("request_id")?.as_str()?.to_string();
    let result = if value
        .get("ok")
        .and_then(|entry| entry.as_bool())
        .unwrap_or(false)
    {
        value
            .get("agent_session_id")
            .and_then(|entry| entry.as_str())
            .filter(|entry| !entry.is_empty())
            .map(str::to_string)
            .ok_or_else(|| {
                "Provider conversation rewind did not include the new session".to_string()
            })
    } else {
        Err(value
            .get("error")
            .and_then(|entry| entry.as_str())
            .unwrap_or("Provider conversation rewind failed")
            .to_string())
    };
    Some(SessionRewindConversationResultEvent { request_id, result })
}

fn parse_agent_session_mapping_event(
    event: &str,
) -> Result<Option<AgentSessionMappingEvent>, String> {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(event) else {
        if event.contains("\"type\"") && event.contains("agent_session_mapping") {
            return Err("Invalid agent session mapping event: malformed JSON".to_string());
        }
        return Ok(None);
    };

    if value.get("type").and_then(|entry| entry.as_str()) != Some("agent_session_mapping") {
        return Ok(None);
    }

    let app_session_id = value
        .get("app_session_id")
        .and_then(|entry| entry.as_str())
        .ok_or_else(|| "Invalid agent session mapping event: missing app_session_id".to_string())?;
    let agent_kind_str = value
        .get("agent_kind")
        .and_then(|entry| entry.as_str())
        .ok_or_else(|| "Invalid agent session mapping event: missing agent_kind".to_string())?;
    let agent_session_id = value
        .get("agent_session_id")
        .and_then(|entry| entry.as_str())
        .ok_or_else(|| {
            "Invalid agent session mapping event: missing agent_session_id".to_string()
        })?;
    let agent_kind = AgentKind::from_str(agent_kind_str).map_err(|_| {
        format!(
            "Invalid agent session mapping event: unknown agent_kind={}",
            agent_kind_str
        )
    })?;

    let runtime_generation = if agent_kind == AgentKind::Opencode {
        Some(
            value
                .get("runtime_generation")
                .and_then(|entry| entry.as_u64())
                .ok_or_else(|| {
                    "Invalid agent session mapping event: missing runtime_generation".to_string()
                })?,
        )
    } else {
        None
    };

    Ok(Some(AgentSessionMappingEvent {
        app_session_id: app_session_id.to_string(),
        agent_kind,
        agent_session_id: agent_session_id.to_string(),
        runtime_generation,
    }))
}

fn persist_agent_session_mapping_event(
    db: &rusqlite::Connection,
    event: &str,
) -> Result<bool, String> {
    let Some(mapping) = parse_agent_session_mapping_event(event)? else {
        return Ok(false);
    };

    operations::upsert_agent_session_mapping(
        db,
        &mapping.app_session_id,
        mapping.agent_kind,
        &mapping.agent_session_id,
    )
    .map_err(|error| {
        format!(
            "Failed to persist agent session mapping app_session_id={} agent_kind={} agent_session_id={}: {}",
            mapping.app_session_id,
            mapping.agent_kind.as_str(),
            mapping.agent_session_id,
            error
        )
    })?;

    Ok(true)
}

async fn handle_agent_session_mapping_event(
    state: &crate::AppState,
    session_startup_locks: &SessionLifecycleLocks,
    session_generations: &SessionGenerations,
    event: &str,
) -> Result<bool, String> {
    let Some(mapping) = parse_agent_session_mapping_event(event)? else {
        return Ok(false);
    };

    let session_lock = {
        let mut locks = session_startup_locks.lock().await;
        locks
            .entry(mapping.app_session_id.clone())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    };
    let _lifecycle_guard = session_lock.lock().await;

    let session_exists = {
        let db = state.db.lock().unwrap();
        db.query_row(
            "SELECT EXISTS(SELECT 1 FROM sessions WHERE id = ?1)",
            [&mapping.app_session_id],
            |row| row.get::<_, bool>(0),
        )
        .map_err(|error| {
            format!(
                "Failed to verify app session for agent session mapping app_session_id={}: {}",
                mapping.app_session_id, error
            )
        })?
    };
    if !session_exists {
        return Err(format!(
            "Session not found for agent session mapping app_session_id={}",
            mapping.app_session_id
        ));
    }

    if mapping.agent_kind == AgentKind::Opencode
        && !mapping_generation_is_current(
            session_generations,
            &mapping.app_session_id,
            mapping
                .runtime_generation
                .expect("OpenCode mapping generation missing"),
        )
        .await
    {
        debug!(
            target: "agent",
            "Dropping stale OpenCode session mapping after reset app_session_id={}",
            mapping.app_session_id
        );
        return Ok(true);
    }

    let db = state.db.lock().unwrap();
    let persisted = persist_agent_session_mapping_event(&db, event)?;
    if persisted {
        info!(
            target: "agent",
            "Persisted agent session mapping app_session_id={} agent_kind={}",
            mapping.app_session_id,
            mapping.agent_kind.as_str()
        );
    }

    Ok(persisted)
}

/// 会话工作目录解析的唯一权威实现。
///
/// 优先级：imported 会话取原生存储的 cwd → `sessions.working_path` → 项目主根 →
/// 调用方给的兜底目录（通常是 home）。落回主根时目录必须存在：主根不可用就拒绝
/// 启动会话，避免在一个没有落点的目录里开工。
pub(crate) fn resolve_session_cwd(
    state: &crate::AppState,
    session_id: &str,
    fallback: &str,
) -> Result<String, String> {
    let db = state.db.lock().map_err(|error| error.to_string())?;
    let (working_path, origin, imported_cwd, project_id) = db
        .query_row(
            "SELECT s.working_path, s.origin, ss.cwd, s.project_id FROM sessions s LEFT JOIN session_sources ss ON ss.app_session_id = s.id WHERE s.id = ?1 LIMIT 1",
            [session_id],
            |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            },
        )
        .map_err(|error| format!("无法读取会话工作目录: {}", error))?;

    if origin == "imported" {
        if let Some(imported_cwd) = imported_cwd.filter(|value| !value.trim().is_empty()) {
            return Ok(imported_cwd);
        }
    }

    if let Some(working_path) = working_path.filter(|value| !value.trim().is_empty()) {
        // 主根在创建时写进 working_path；目录被移走后必须拒绝重建，
        // 否则会把一个不存在的 cwd 交给 sidecar 换一个含糊的 spawn 错误。
        if !Path::new(&working_path).is_dir() {
            return Err(format!("会话工作目录不可用: {}", working_path));
        }
        return Ok(working_path);
    }

    if let Some(project_id) = project_id {
        if let Some(primary_root) = operations::get_primary_root(&db, &project_id)
            .map_err(|error| format!("无法读取项目主根: {}", error))?
        {
            if !Path::new(&primary_root).is_dir() {
                return Err(format!("项目主根目录不可用: {}", primary_root));
            }
            return Ok(primary_root);
        }
    }

    Ok(fallback.to_string())
}

/// 该会话当前可访问的附加目录，以及因目录不存在被跳过的条目。
///
/// 普通会话按项目当前根现算（全部根 − 会话自己的工作目录）；生成型会话
/// （定时任务 / Work Task）直接使用创建时冻结的 `directory_scope`。
pub(crate) fn resolve_additional_directories(
    state: &crate::AppState,
    session_id: &str,
    cwd: &str,
) -> Result<(Vec<String>, Vec<String>), String> {
    let db = state.db.lock().map_err(|error| error.to_string())?;
    let (project_id, directory_scope) = db
        .query_row(
            "SELECT project_id, directory_scope FROM sessions WHERE id = ?1 LIMIT 1",
            [session_id],
            |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, Option<String>>(1)?,
                ))
            },
        )
        .map_err(|error| format!("无法读取会话目录范围: {}", error))?;

    let candidates: Vec<String> = match directory_scope.filter(|value| !value.trim().is_empty()) {
        Some(scope) => serde_json::from_str::<Vec<String>>(&scope)
            .map_err(|error| format!("会话目录范围格式错误: {}", error))?,
        None => match project_id {
            Some(project_id) => operations::get_project_roots(&db, &project_id)
                .map_err(|error| format!("无法读取项目根: {}", error))?
                .into_iter()
                .map(|root| root.path)
                .collect(),
            None => Vec::new(),
        },
    };

    let cwd_key = directory_scope_key(cwd);
    let mut additional = Vec::new();
    let mut unavailable = Vec::new();
    let mut seen = HashSet::new();
    for path in candidates {
        let key = directory_scope_key(&path);
        if key.is_empty() || key == cwd_key || !seen.insert(key) {
            continue;
        }
        if Path::new(&path).is_dir() {
            additional.push(path);
        } else {
            unavailable.push(path);
        }
    }
    Ok((additional, unavailable))
}

fn directory_scope_key(path: &str) -> String {
    let unified = path.trim().replace('\\', "/");
    let unified = unified.trim_end_matches('/');
    if cfg!(windows) {
        unified.to_lowercase()
    } else {
        unified.to_string()
    }
}

/// 项目 Skill 的扫描目录恒为主根：附加目录与 worktree cwd 都不贡献项目配置，
/// 预热与 ensure 必须用同一个键，否则缓存永远命中不了。
fn resolve_skill_cwd(
    state: &crate::AppState,
    session_id: &str,
    cwd: &str,
) -> Result<String, String> {
    let resolved = resolve_session_cwd(state, session_id, cwd)?;
    let db = state.db.lock().map_err(|error| error.to_string())?;
    let project_id: Option<String> = db
        .query_row(
            "SELECT project_id FROM sessions WHERE id = ?1 LIMIT 1",
            [session_id],
            |row| row.get(0),
        )
        .map_err(|error| format!("无法读取会话所属项目: {}", error))?;
    if let Some(project_id) = project_id {
        if let Some(primary_root) = operations::get_primary_root(&db, &project_id)
            .map_err(|error| format!("无法读取项目主根: {}", error))?
        {
            return Ok(primary_root);
        }
    }
    Ok(resolved)
}

async fn preload_project_skills(project_root: String, agent_kind: &str) -> Result<(), String> {
    let Ok(agent_kind) = AgentKind::from_str(agent_kind) else {
        return Ok(());
    };
    tokio::task::spawn_blocking(move || {
        let _ = crate::skills::project::resolve_project_skills(
            std::path::Path::new(&project_root),
            agent_kind,
        );
    })
    .await
    .map_err(|error| format!("Failed to preload project skills: {}", error))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_ensure_session_command(
    state: &crate::AppState,
    session_id: &str,
    agent_kind: &str,
    cwd: String,
    api_key: Option<String>,
    base_url: Option<String>,
    model: Option<String>,
    reasoning_effort: Option<String>,
    provider: Option<String>,
    credential_source: Option<String>,
    runtime_generation: Option<u64>,
    timeouts: Option<AgentTimeouts>,
    model_limits: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let cwd = resolve_session_cwd(state, session_id, &cwd)?;
    let mut cmd = serde_json::json!({
        "type": "ensure_session",
        "agentKind": agent_kind,
        "cwd": cwd.clone(),
        "sessionId": session_id,
    });

    // 会话必须使用 CodeMUX 托管 Runtime，禁止省略引用后由 sidecar 回退到内置 SDK。
    let runtime_provider = crate::runtime::Provider::from_str(agent_kind)
        .ok_or_else(|| format!("不支持的 Agent Runtime: {}", agent_kind))?;
    let runtime_ref = state
        .runtime_resolver
        .resolve_runtime_ref(runtime_provider)
        .ok_or_else(|| {
            format!(
                "{} Runtime 未安装或不可用，请先在设置中安装",
                runtime_provider.label()
            )
        })?;
    if runtime_provider == crate::runtime::Provider::OpenCode
        && crate::runtime::types::opencode_is_legacy_v1(&runtime_ref.runtime_version)
    {
        let err = crate::runtime::RuntimeError::compatibility_failed(
            Some(crate::runtime::Provider::OpenCode),
            format!(
                "当前已安装的 OpenCode {} 为 1.x 旧版本，与新版 CodeMUX 不兼容，请升级到 OpenCode 2.x",
                runtime_ref.runtime_version
            ),
        );
        return Err(format!("[{}] {}", err.kind.as_str(), err.message));
    }
    cmd["runtimeRef"] = serde_json::to_value(runtime_ref).map_err(|error| {
        format!(
            "无法序列化 {} Runtime 引用: {}",
            runtime_provider.label(),
            error
        )
    })?;

    let session_origin = {
        let db = state.db.lock().unwrap();
        db.query_row(
            "SELECT origin FROM sessions WHERE id = ?1 LIMIT 1",
            [session_id],
            |row| row.get::<_, String>(0),
        )
        .map_err(|error| format!("无法读取会话来源信息: {}", error))?
    };
    if session_origin == "imported" {
        cmd["resumeOnly"] = serde_json::Value::Bool(true);
    }

    // 附加目录只经提示词声明，不启用任何原生多目录能力（ADR 0020）。
    // 不可用的目录跳过并记录；会话照常启动，主根不可用的拒绝在 cwd 解析里。
    let (additional_directories, unavailable_directories) =
        resolve_additional_directories(state, session_id, &cwd)?;
    if !additional_directories.is_empty() {
        cmd["additionalDirectories"] = serde_json::json!(additional_directories);
    }
    if !unavailable_directories.is_empty() {
        warn!(
            target: "agent",
            "Skipping unavailable additional directories session_id={} dirs={:?}",
            session_id,
            unavailable_directories
        );
        // sidecar 收到后发一条系统事件（已持久化去重），界面据此提示。
        cmd["unavailableAdditionalDirectories"] = serde_json::json!(unavailable_directories);
    }

    if agent_kind == "opencode" || agent_kind == "pi" {
        if let Some(generation) = runtime_generation {
            cmd["runtimeGeneration"] = serde_json::json!(generation);
        }
        if let Some(provider) = provider {
            cmd["provider"] = serde_json::Value::String(provider);
        }
        if let Some(credential_source) = credential_source {
            cmd["credentialSource"] = serde_json::Value::String(credential_source);
        }
        if agent_kind == "pi" {
            // pi 的配置目录重定向到 CodeMUX 托管目录（PI_CODING_AGENT_DIR）：
            // models.json / auth.json / 会话文件都与用户 ~/.pi 硬隔离（ADR 0005），
            // CodeMUX 端点凭据由 sidecar 写入该目录的 models.json。
            let pi_config_dir = state
                .runtime_resolver
                .root()
                .parent()
                .ok_or_else(|| "无法解析 pi 托管配置目录".to_string())?
                .join("pi-agent");
            cmd["piConfigDir"] =
                serde_json::Value::String(pi_config_dir.to_string_lossy().into_owned());
        }
    }

    if let Some(key) = api_key {
        cmd["apiKey"] = serde_json::Value::String(key);
    }
    if let Some(url) = base_url {
        cmd["baseUrl"] = serde_json::Value::String(url);
    }
    if let Some(m) = model {
        cmd["model"] = serde_json::Value::String(m);
    }
    if let Some(effort) = reasoning_effort {
        cmd["reasoningEffort"] = serde_json::Value::String(effort);
    }
    if let Some(timeouts) = timeouts {
        cmd["timeouts"] = serde_json::to_value(timeouts)
            .map_err(|error| format!("无法序列化 Agent 超时配置: {}", error))?;
    }
    if let Some(limits) = model_limits {
        cmd["modelLimits"] = limits;
    }
    let permission_snapshot = {
        let db = state.db.lock().unwrap();
        db.query_row(
            "SELECT permission_config, plan_mode FROM sessions WHERE id = ?1 LIMIT 1",
            [session_id],
            |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, Option<String>>(1)?,
                ))
            },
        )
        .map_err(|error| {
            format!(
                "Failed to load session permissions for session_id={}: {}",
                session_id, error
            )
        })?
    };
    let (permission_config, plan_mode) = permission_snapshot;
    let permission_config =
        resolve_effective_permission_config(state, agent_kind, permission_config);
    apply_permission_snapshot_to_command(&mut cmd, session_id, permission_config, plan_mode);
    if let Ok(parsed_agent_kind) = AgentKind::from_str(agent_kind) {
        match get_agent_session_id(state, session_id, parsed_agent_kind) {
            Ok(Some(agent_session_id)) => {
                cmd["agentSessionId"] = serde_json::Value::String(agent_session_id);
            }
            Ok(None) => {}
            Err(error) => {
                return Err(format!(
                    "Failed to load agent session mapping for session_id={} agent_kind={}: {}",
                    session_id, agent_kind, error
                ))
            }
        }
    }

    let app = match agent_kind {
        "claude_code" => "claude",
        "codex" => "codex",
        "gemini_cli" => "gemini",
        "opencode" => "opencode",
        "pi" => "pi",
        _ => "claude",
    };
    let mut enabled_skills = {
        let db = state.db.lock().unwrap();
        crate::skills::db::get_enabled_skill_names_for_app(&db, app).map_err(|error| {
            format!(
                "Failed to load enabled skills for session_id={} agent_kind={}: {}",
                session_id, agent_kind, error
            )
        })?
    };
    if let Ok(parsed_agent_kind) = AgentKind::from_str(agent_kind) {
        if parsed_agent_kind == AgentKind::ClaudeCode {
            // 项目 Skill 扫描只服务主根：附加目录不贡献项目配置（ADR 0020）。
            let project_root = {
                let db = state.db.lock().unwrap();
                db.query_row(
                    "SELECT project_id FROM sessions WHERE id = ?1 LIMIT 1",
                    [session_id],
                    |row| row.get::<_, Option<String>>(0),
                )
                .ok()
                .flatten()
                .and_then(|project_id| {
                    operations::get_primary_root(&db, &project_id)
                        .ok()
                        .flatten()
                })
            }
            .unwrap_or_else(|| cwd.clone());
            let project_skills = crate::skills::project::cached_project_skills(
                std::path::Path::new(&project_root),
                parsed_agent_kind,
            )
            .unwrap_or_default();
            let mut seen_names = HashSet::new();
            let mut merged_skills = Vec::with_capacity(project_skills.len() + enabled_skills.len());
            for skill in project_skills {
                let key = skill.name.trim().to_lowercase();
                if seen_names.insert(key) {
                    merged_skills.push(skill.name);
                }
            }
            for skill in enabled_skills {
                if seen_names.insert(skill.trim().to_lowercase()) {
                    merged_skills.push(skill);
                }
            }
            enabled_skills = merged_skills;
            cmd["settingSources"] = serde_json::json!(["user", "project"]);
        }
    }
    if !enabled_skills.is_empty() {
        cmd["skills"] = serde_json::json!(enabled_skills);
    }

    // 内置电脑控制工具(设置 → 浏览器控制 / 电脑控制):开启时随会话命令下发
    // stdio MCP server(daemon 二进制的 mcp-control 子命令)。pi 在此合并用户
    // DB 配置,claude/codex/opencode 由 sidecar 各自落到 SDK/覆盖面;端点闸门
    // 对已在途的会话兜底。
    //
    // 条件是**运行时**而不是会话行里的 kind 字符串:`gemini_cli` 一类认不出的
    // kind 由 factory 回退到 ClaudeCodeRuntime、sidecar 的 getRuntimeFlavor 也
    // 回退到 claude —— 若这里按字符串排除,就会出现「按 claude 跑却拿不到内置
    // MCP 工具」的静默缺失(工单 07 铺开时发现)。
    if mcp_tooling_applies_to(agent_kind) {
        let mut mcp_map = serde_json::Map::new();
        if agent_kind == "pi" {
            let mcp_servers = {
                let db = state.db.lock().unwrap();
                crate::mcp::db::get_servers_enabled_for_app(&db, "pi").map_err(|error| {
                    format!(
                        "Failed to load enabled MCP servers for session_id={} agent_kind=pi: {}",
                        session_id, error
                    )
                })?
            };
            for server in mcp_servers {
                mcp_map.insert(server.name, server.server);
            }
        }
        // 浏览器控制或电脑控制任一开启即注入这一份内置 MCP server(04 票起
        // 它同时承载桌面只读工具);关闭的开关在 daemon 端点按 op 分别闸门。
        let builtin_enabled = {
            let config = state.config.lock().unwrap();
            config.browser.enabled || config.computer_use.enabled
        };
        if builtin_enabled {
            let current_exe = std::env::current_exe()
                .unwrap_or_else(|_| std::path::PathBuf::from("codemux-daemon"));
            mcp_map.insert(
                crate::builtin_mcp::SERVER_NAME.to_string(),
                crate::builtin_mcp::builtin_server_spec_for_session(
                    &current_exe,
                    &state.app_data_dir,
                    session_id,
                ),
            );
        }
        if !mcp_map.is_empty() {
            cmd["mcpServers"] = serde_json::Value::Object(mcp_map);
        }
    }

    Ok(cmd)
}

/// 会话 kind 是否吃 `mcpServers` 注入面。
///
/// 按**运行时**判而不是按 kind 字符串判:问 factory 这个 kind 最终由哪个运行时
/// 承载,四个运行时都消费 `cmd["mcpServers"]`(pi 在此合并用户 DB 配置,
/// claude/codex/opencode 由 sidecar 各自落地)。`gemini_cli` 与未知值回退到
/// ClaudeCodeRuntime,因此同样拿到工具面 —— 这正是按字符串排除时静默丢工具
/// 的那个缺口。新增运行时若不消费 `mcpServers`,这条断言会先失败。
fn mcp_tooling_applies_to(agent_kind: &str) -> bool {
    let runtime_kind = crate::agent_runtime::factory::runtime_kind_for(agent_kind).as_str();
    matches!(runtime_kind, "claude_code" | "codex" | "opencode" | "pi")
}

/// 会话落库的 permission_config 为空时，以「智能体运行时」当前设置补齐。
///
/// 导入会话（以及早期遗留会话）以空 permission_config 落库；若原样丢弃，
/// sidecar 会回落到各运行时自己的默认档位（pi 为 confirm_before_edit），
/// 而界面在空配置时回显设置默认——于是出现「界面显示完全访问、运行时却逐次
/// 弹审批」的分歧。空配置时按当前设置物化一份快照，让运行时与 UI 保持一致。
fn resolve_effective_permission_config(
    state: &crate::AppState,
    agent_kind: &str,
    permission_config: Option<String>,
) -> Option<String> {
    if let Some(value) = permission_config.filter(|value| !value.trim().is_empty()) {
        return Some(value);
    }
    AgentKind::from_str(agent_kind).ok().and_then(|kind| {
        state
            .config
            .lock()
            .ok()
            .and_then(|config| config.agent_configs.default_permission_config_json(kind))
    })
}

fn apply_permission_snapshot_to_command(
    cmd: &mut serde_json::Value,
    session_id: &str,
    permission_config: Option<String>,
    plan_mode: Option<String>,
) {
    if let Some(permission_config) = permission_config.filter(|value| !value.trim().is_empty()) {
        match serde_json::from_str::<serde_json::Value>(&permission_config) {
            Ok(value) => {
                cmd["permissionConfig"] = value;
            }
            Err(error) => warn!(
                target: "agent",
                "Ignoring invalid permission_config for session_id={} error={}",
                session_id,
                error
            ),
        }
    }
    if let Some(plan_mode) = plan_mode.filter(|value| value == "on" || value == "off") {
        cmd["planMode"] = serde_json::Value::String(plan_mode);
    }
}

fn build_update_permissions_command_from_snapshot(
    session_id: &str,
    agent_kind: &str,
    permission_config: Option<String>,
    plan_mode: Option<String>,
) -> serde_json::Value {
    let mut cmd = serde_json::json!({
        "type": "update_permissions",
        "sessionId": session_id,
        "agentKind": agent_kind,
    });
    apply_permission_snapshot_to_command(&mut cmd, session_id, permission_config, plan_mode);
    cmd
}

fn build_update_permissions_command(
    state: &crate::AppState,
    session_id: &str,
) -> Result<serde_json::Value, String> {
    let (agent_kind, permission_config, plan_mode) = {
        let db = state.db.lock().unwrap();
        db.query_row(
            "SELECT agent_kind, permission_config, plan_mode FROM sessions WHERE id = ?1 LIMIT 1",
            [session_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            },
        )
        .map_err(|error| error.to_string())?
    };

    let permission_config =
        resolve_effective_permission_config(state, &agent_kind, permission_config);
    Ok(build_update_permissions_command_from_snapshot(
        session_id,
        &agent_kind,
        permission_config,
        plan_mode,
    ))
}

pub(crate) async fn send_command_to_session(
    agent_state: &AgentState,
    session_id: &str,
    cmd: serde_json::Value,
) -> Result<(), String> {
    let command_sender = {
        let sidecars = agent_state.sidecars.lock().await;
        sidecars.get(session_id).map(SidecarHandle::command_sender)
    };
    let command_sender =
        command_sender.ok_or_else(|| format!("No sidecar found for session_id={}", session_id))?;
    command_sender
        .send(cmd.to_string())
        .await
        .map_err(|_| "Failed to send command to sidecar".to_string())
}

pub async fn send_permission_update_to_session(
    state: &crate::AppState,
    agent_state: &AgentState,
    session_id: &str,
) -> Result<bool, String> {
    let cmd = build_update_permissions_command(state, session_id)?;
    let command_sender = {
        let sidecars = agent_state.sidecars.lock().await;
        sidecars.get(session_id).map(SidecarHandle::command_sender)
    };
    if let Some(command_sender) = command_sender {
        command_sender
            .send(cmd.to_string())
            .await
            .map_err(|_| "Failed to send command to sidecar".to_string())?;
        info!(target: "agent", "Runtime permission update sent for session_id={}", session_id);
        Ok(true)
    } else {
        debug!(target: "agent", "Runtime permission update skipped; no active sidecar for session_id={}", session_id);
        Ok(false)
    }
}

pub async fn interrupt_agent_session_for_companion(
    state: &crate::AppState,
    agent_state: &AgentState,
    session_id: &str,
) -> Result<(), String> {
    reject_read_only_session(state, session_id)?;
    let ctx = crate::log_ctx::LogCtx::with_session(session_id);
    crate::log_ctx::with_ctx(ctx, || async {
        crate::log_ctx!(info, target: "agent", "Companion interrupt requested");
        let lifecycle_lock = session_lifecycle_lock(agent_state, session_id).await;
        let _lifecycle_guard = lifecycle_lock.lock().await;
        invalidate_session_generation(agent_state, session_id).await;
        let sidecar = {
            let mut sidecars = agent_state.sidecars.lock().await;
            sidecars.remove(session_id)
        };
        if let Some(handle) = sidecar {
            let _ = handle
                .send_command(&OpenCodeCommands::interrupt_command().to_string())
                .await;
            agent_state
                .sidecars
                .lock()
                .await
                .insert(session_id.to_string(), handle);
            crate::log_ctx!(info, target: "agent", "Companion interrupt command sent");
        } else {
            crate::log_ctx!(info, target: "agent", "Companion interrupt skipped; no active sidecar");
        }
        Ok(())
    })
    .await
}

pub async fn ensure_agent_session_for_companion(
    daemon: &DaemonState,
    session_id: &str,
    cwd: String,
    reasoning_effort: Option<String>,
) -> Result<(), String> {
    let state = &daemon.app;
    let agent_state = &daemon.agent;
    reject_read_only_session(state, session_id)?;
    let lifecycle_lock = session_lifecycle_lock(agent_state, session_id).await;
    let _lifecycle_guard = lifecycle_lock.lock().await;
    let agent_kind = resolve_session_agent_kind(state, session_id)?;
    let runtime_config = resolve_active_runtime_config(state, session_id)?;
    let runtime_generation = if agent_kind == "opencode" {
        Some(opencode_runtime_generation(agent_state, session_id).await)
    } else {
        None
    };
    let skill_cwd = resolve_skill_cwd(state, session_id, &cwd)?;
    preload_project_skills(skill_cwd, &agent_kind).await?;
    let ensure_cmd = build_ensure_session_command(
        state,
        session_id,
        &agent_kind,
        cwd,
        runtime_config.api_key,
        runtime_config.base_url,
        runtime_config.model,
        reasoning_effort,
        runtime_config.provider,
        runtime_config.credential_source,
        runtime_generation,
        runtime_config.timeouts,
        runtime_config.model_limits,
    )?;
    let sink = super::sidecar_events::null_sink();
    ensure_sidecar_for_session(
        daemon.app.clone(),
        daemon.agent.clone(),
        daemon.companion.clone(),
        daemon.roots.clone(),
        session_id,
        sink,
        false,
    )
    .await?;
    send_command_to_session(agent_state, session_id, ensure_cmd).await
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSessionInfo {
    pub agent_session_id: Option<String>,
    pub message_path: Option<String>,
}

fn resolve_agent_session_info(
    home: &Path,
    agent_kind: AgentKind,
    agent_session_id: Option<String>,
) -> Result<AgentSessionInfo, String> {
    let Some(agent_session_id) = agent_session_id else {
        return Ok(AgentSessionInfo {
            agent_session_id: None,
            message_path: None,
        });
    };

    if agent_kind == AgentKind::Pi {
        let (session_id, message_path) =
            super::pi_history::resolve_pi_agent_session_info(agent_session_id);
        return Ok(AgentSessionInfo {
            agent_session_id: session_id,
            message_path,
        });
    }

    let message_path = match agent_kind {
        AgentKind::ClaudeCode => {
            find_claude_session_jsonl(&home.join(".claude"), &agent_session_id)
        }
        AgentKind::Codex => {
            find_codex_session_jsonl(&home.join(".codex").join("sessions"), &agent_session_id)
        }
        AgentKind::GeminiCli | AgentKind::Opencode => None,
        AgentKind::Pi => None,
    }
    .map(|path| path.to_string_lossy().to_string());

    Ok(AgentSessionInfo {
        agent_session_id: Some(agent_session_id),
        message_path,
    })
}

fn load_latest_token_usage_for_agent_session(
    home: &Path,
    agent_kind: AgentKind,
    agent_session_id: &str,
    freshness: &str,
) -> Result<Option<ThreadTokenUsageSnapshot>, String> {
    if agent_kind == AgentKind::Opencode {
        return super::opencode_history::load_latest_opencode_token_usage(
            home,
            agent_session_id,
            freshness,
        );
    }

    if agent_kind == AgentKind::Pi {
        if !super::pi_history::looks_like_pi_session_path(agent_session_id) {
            return Ok(None);
        }
        let history_path = Path::new(agent_session_id);
        if !history_path.exists() {
            return Ok(None);
        }
        let values = read_json_stream_values(history_path)?;
        return Ok(super::pi_history::latest_pi_usage_from_session_values(
            &values, freshness,
        ));
    }

    let history_path = match agent_kind {
        AgentKind::ClaudeCode => find_claude_session_jsonl(&home.join(".claude"), agent_session_id),
        AgentKind::Codex => {
            find_codex_session_jsonl(&home.join(".codex").join("sessions"), agent_session_id)
        }
        AgentKind::GeminiCli | AgentKind::Opencode | AgentKind::Pi => None,
    };
    let Some(history_path) = history_path else {
        return Ok(None);
    };

    let values = read_json_stream_values(&history_path)?;
    let snapshot = match agent_kind {
        AgentKind::ClaudeCode => latest_claude_usage_from_values(&values, freshness),
        AgentKind::Codex => latest_codex_usage_from_values(&values, freshness),
        AgentKind::GeminiCli | AgentKind::Opencode | AgentKind::Pi => None,
    };

    Ok(snapshot)
}

pub fn get_agent_session_info_for_companion(
    state: &crate::AppState,
    app_session_id: String,
    agent_kind: String,
) -> Result<AgentSessionInfo, String> {
    let agent_kind = AgentKind::from_str(&agent_kind)?;
    let agent_session_id = get_agent_session_id(state, &app_session_id, agent_kind)?;
    if agent_session_id.is_none() {
        let db = state.db.lock().unwrap();
        let source = db
            .query_row(
                "SELECT agent_session_id, source_locator FROM session_sources WHERE app_session_id = ?1 AND agent_kind = ?2 LIMIT 1",
                rusqlite::params![app_session_id, agent_kind.as_str()],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .ok();
        if let Some((agent_session_id, source_locator)) = source {
            return Ok(AgentSessionInfo {
                agent_session_id: Some(agent_session_id),
                message_path: Some(source_locator),
            });
        }
    }
    resolve_agent_session_info(&home_dir()?, agent_kind, agent_session_id)
}

pub(crate) async fn load_latest_token_usage_for_session(
    state: &crate::AppState,
    app_session_id: &str,
    agent_kind: AgentKind,
    freshness: &str,
) -> Result<Option<ThreadTokenUsageSnapshot>, String> {
    let Some(agent_session_id) = get_agent_session_id(state, app_session_id, agent_kind)? else {
        return Ok(None);
    };
    let home = home_dir()?;
    let freshness = freshness.to_string();

    tokio::task::spawn_blocking(move || {
        load_latest_token_usage_for_agent_session(&home, agent_kind, &agent_session_id, &freshness)
    })
    .await
    .map_err(|err| format!("Failed to join token usage loader: {}", err))?
}

/// Daemon-core session start shared by the shell-agnostic companion routes
/// action path. Takes owned Arc handles so spawned forwarding tasks stay
/// `'static`.
#[allow(clippy::too_many_arguments)]
pub async fn start_agent_session_core(
    state: Arc<crate::AppState>,
    agent_state: Arc<AgentState>,
    companion_state: Arc<crate::companion::CompanionState>,
    roots: crate::paths::PathRoots,
    session_id: String,
    prompt: String,
    cwd: String,
    sink: Arc<dyn super::sidecar_events::SidecarEventSink>,
    reasoning_effort: Option<String>,
    input_payload: Option<serde_json::Value>,
    display_content: Option<String>,
    replace_event_channel: bool,
) -> Result<(), String> {
    reject_read_only_session(&state, &session_id)?;
    let ctx = crate::log_ctx::LogCtx::with_session(&session_id);
    crate::log_ctx::with_ctx(ctx, || async {
        crate::log_ctx!(info, target: "agent", "Starting agent session wrapper");
        let perf_started = std::time::Instant::now();

        let lifecycle_lock = session_lifecycle_lock(&agent_state, &session_id).await;
        let _lifecycle_guard = lifecycle_lock.lock().await;
        let agent_kind = resolve_session_agent_kind(&state, &session_id)?;
        let runtime_config = resolve_active_runtime_config(&state, &session_id)?;
        let runtime_generation = if agent_kind == "opencode" {
            Some(opencode_runtime_generation(&agent_state, &session_id).await)
        } else {
            None
        };
        let skill_cwd = resolve_skill_cwd(&state, &session_id, &cwd)?;
        preload_project_skills(skill_cwd, &agent_kind).await?;

        let ensure_cmd = build_ensure_session_command(
            &state,
            &session_id,
            &agent_kind,
            cwd,
            runtime_config.api_key,
            runtime_config.base_url,
            runtime_config.model,
            reasoning_effort,
            runtime_config.provider,
            runtime_config.credential_source,
            runtime_generation,
            runtime_config.timeouts,
            runtime_config.model_limits,
        )?;
        log::info!(target: "perf", "[perf] cold prep (agent kind/config/skills/ensure cmd) elapsed_ms={} session_id={}", perf_started.elapsed().as_millis(), session_id);

        ensure_sidecar_for_session(
            state,
            agent_state.clone(),
            companion_state,
            roots,
            &session_id,
            sink,
            replace_event_channel,
        )
        .await?;
        log::info!(target: "perf", "[perf] ensure_sidecar done (incl. spawn+ready when cold) elapsed_ms={} session_id={}", perf_started.elapsed().as_millis(), session_id);

        send_command_to_session(&agent_state, &session_id, ensure_cmd).await?;

        let mut input_cmd =
            OpenCodeCommands::send_input_command(&session_id, prompt, display_content.as_deref());
        if let Some(payload) = input_payload {
            input_cmd["inputPayload"] = payload;
        }
        let send_result = send_command_to_session(&agent_state, &session_id, input_cmd).await;
        log::info!(target: "perf", "[perf] cold path commands dispatched total_elapsed_ms={} session_id={}", perf_started.elapsed().as_millis(), session_id);
        send_result
    })
    .await
}

pub async fn shutdown_agent_for_companion(
    state: &crate::AppState,
    agent_state: &AgentState,
    session_id: &str,
) -> Result<(), String> {
    reject_read_only_session(state, session_id)?;
    let ctx = crate::log_ctx::LogCtx::with_session(session_id);
    crate::log_ctx::with_ctx(ctx, || async {
        crate::log_ctx!(info, target: "agent", "Shutdown requested");
        let lifecycle_lock = session_lifecycle_lock(agent_state, session_id).await;
        let _lifecycle_guard = lifecycle_lock.lock().await;
        invalidate_session_generation(agent_state, session_id).await;
        let sidecar = {
            let mut sidecars = agent_state.sidecars.lock().await;
            sidecars.remove(session_id)
        };
        if let Some(mut handle) = sidecar {
            handle.shutdown().await;
        } else {
            crate::log_ctx!(info, target: "agent", "Shutdown skipped; no active sidecar");
        }
        Ok(())
    })
    .await
}

pub async fn reset_agent_session_for_companion(
    state: &crate::AppState,
    agent_state: &AgentState,
    session_id: &str,
) -> Result<(), String> {
    reject_read_only_session(state, session_id)?;
    let ctx = crate::log_ctx::LogCtx::with_session(session_id);
    crate::log_ctx::with_ctx(ctx, || async {
        crate::log_ctx!(info, target: "agent", "Reset requested");
        let lifecycle_lock = session_lifecycle_lock(agent_state, session_id).await;
        let _lifecycle_guard = lifecycle_lock.lock().await;
        let agent_kind = resolve_session_agent_kind(state, session_id)?;
        invalidate_session_generation(agent_state, session_id).await;
        let cmd = OpenCodeCommands::reset_session_command(session_id);

        let command_sender = {
            let sidecars = agent_state.sidecars.lock().await;
            sidecars.get(session_id).map(SidecarHandle::command_sender)
        };
        if let Some(command_sender) = command_sender {
            command_sender
                .send(cmd.to_string())
                .await
                .map_err(|_| "Failed to send command to sidecar".to_string())?;
        } else {
            crate::log_ctx!(info, target: "agent", "Reset skipped; no active sidecar");
        }

        if agent_kind == "opencode" && !is_imported_session(state, session_id)? {
            let db = state.db.lock().unwrap();
            operations::delete_agent_session_mapping(&db, session_id, AgentKind::Opencode)
                .map_err(|error| {
                    format!(
                        "Failed to clear OpenCode session mapping for session_id={}: {}",
                        session_id, error
                    )
                })?;
        }

        Ok(())
    })
    .await
}

#[cfg(test)]
#[allow(clippy::items_after_test_module)]
mod tests {
    use super::{
        begin_session_generation, build_ensure_session_command,
        build_update_permissions_command_from_snapshot, handle_agent_session_mapping_event,
        handle_agent_session_title_event, invalidate_session_generation,
        load_latest_token_usage_for_agent_session, mapping_generation_is_current,
        mcp_tooling_applies_to, parse_agent_session_mapping_event, parse_agent_session_title_event,
        persist_agent_session_mapping_event, resolve_active_runtime_config,
        resolve_additional_directories, resolve_agent_session_info,
        resolve_effective_permission_config, resolve_session_cwd, resolve_skill_cwd,
        session_lifecycle_lock, AgentState,
    };
    use crate::config::types::AgentKind;

    fn test_model_provider(
        id: &str,
        protocol: crate::model_providers::Protocol,
        base_url: &str,
        api_key: &str,
        default_model: &str,
        models: &[&str],
    ) -> crate::model_providers::ModelProvider {
        crate::model_providers::ModelProvider {
            id: id.to_string(),
            name: id.to_string(),
            enabled: true,
            api_key: api_key.to_string(),
            api_key_configured: false,
            endpoints: vec![crate::model_providers::ProtocolEndpoint {
                protocol,
                base_url: base_url.to_string(),
                api_key_override: None,
            }],
            models: models
                .iter()
                .map(|model| crate::model_providers::ProviderModel {
                    id: (*model).to_string(),
                    name: None,
                    context_1m: None,
                    context_window: None,
                    max_input_tokens: None,
                    max_output_tokens: None,
                    input_modalities: None,
                    supports_vision: None,
                    thinking_levels: None,
                    supports_reasoning: None,
                })
                .collect(),
            default_model: default_model.to_string(),
            builtin_template_id: None,
            opencode_provider_key: None,
            opencode_npm: None,
        }
    }

    #[test]
    fn resolve_agent_session_info_returns_codex_id_and_message_path() {
        let temp =
            std::env::temp_dir().join(format!("codemux-agent-info-test-{}", uuid::Uuid::new_v4()));
        let sessions_dir = temp.join(".codex").join("sessions").join("2026").join("06");
        std::fs::create_dir_all(&sessions_dir).unwrap();
        let jsonl = sessions_dir.join("rollout.jsonl");
        std::fs::write(
            &jsonl,
            r#"{"type":"session_meta","payload":{"id":"codex-session-1"}}"#,
        )
        .unwrap();

        let info = resolve_agent_session_info(
            &temp,
            AgentKind::Codex,
            Some("codex-session-1".to_string()),
        )
        .unwrap();

        assert_eq!(info.agent_session_id.as_deref(), Some("codex-session-1"));
        assert_eq!(
            info.message_path.as_deref(),
            Some(jsonl.to_string_lossy().as_ref())
        );

        let _ = std::fs::remove_dir_all(&temp);
    }

    #[test]
    fn resolve_agent_session_info_splits_pi_session_path_and_id() {
        let temp = std::env::temp_dir().join(format!(
            "codemux-pi-agent-info-test-{}",
            uuid::Uuid::new_v4()
        ));
        let session_file =
            temp.join("2026-09-05T09-17-57-962Z_01a070dc-4149-734f-ac29-b192160ab52e.jsonl");
        std::fs::create_dir_all(&temp).unwrap();
        std::fs::write(&session_file, r#"{"type":"session","id":"pi-session-1"}"#).unwrap();

        let info = resolve_agent_session_info(
            &temp,
            AgentKind::Pi,
            Some(session_file.to_string_lossy().to_string()),
        )
        .unwrap();

        assert_eq!(info.agent_session_id.as_deref(), Some("pi-session-1"));
        assert_eq!(
            info.message_path.as_deref(),
            Some(session_file.to_string_lossy().as_ref())
        );

        let _ = std::fs::remove_dir_all(&temp);
    }

    #[test]
    fn loads_latest_claude_token_usage_from_agent_session_file() {
        let temp = std::env::temp_dir().join(format!(
            "codemux-claude-usage-test-{}",
            uuid::Uuid::new_v4()
        ));
        let project_dir = temp.join(".claude").join("projects").join("d--project");
        std::fs::create_dir_all(&project_dir).unwrap();
        std::fs::write(
            project_dir.join("claude-session-1.jsonl"),
            concat!(
                "{\"type\":\"assistant\",\"message\":{\"role\":\"assistant\",\"usage\":{\"input_tokens\":10,\"cache_read_input_tokens\":20,\"output_tokens\":3}}}\n",
                "{\"type\":\"assistant\",\"message\":{\"role\":\"assistant\",\"usage\":{\"input_tokens\":30,\"cache_read_input_tokens\":40,\"output_tokens\":5}}}\n"
            ),
        )
        .unwrap();

        let usage = load_latest_token_usage_for_agent_session(
            &temp,
            AgentKind::ClaudeCode,
            "claude-session-1",
            "restored",
        )
        .expect("load should not fail")
        .expect("usage should exist");

        assert_eq!(usage.last.total_tokens, 70);
        assert_eq!(usage.last.input_tokens, 30);
        assert_eq!(usage.last.cached_input_tokens, 40);
        assert_eq!(usage.last.output_tokens, 5);

        let _ = std::fs::remove_dir_all(&temp);
    }

    #[test]
    fn loads_latest_codex_token_usage_from_agent_session_file() {
        let temp =
            std::env::temp_dir().join(format!("codemux-codex-usage-test-{}", uuid::Uuid::new_v4()));
        let sessions_dir = temp
            .join(".codex")
            .join("sessions")
            .join("2026")
            .join("07")
            .join("11");
        std::fs::create_dir_all(&sessions_dir).unwrap();
        std::fs::write(
            sessions_dir.join("rollout.jsonl"),
            concat!(
                "{\"type\":\"session_meta\",\"payload\":{\"id\":\"codex-session-1\"}}\n",
                "{\"type\":\"event_msg\",\"payload\":{\"type\":\"token_count\",\"info\":{\"last_token_usage\":{\"input_tokens\":20,\"cached_input_tokens\":7,\"output_tokens\":5},\"model_context_window\":200000}}}\n"
            ),
        )
        .unwrap();

        let usage = load_latest_token_usage_for_agent_session(
            &temp,
            AgentKind::Codex,
            "codex-session-1",
            "live_synced",
        )
        .expect("load should not fail")
        .expect("usage should exist");

        assert_eq!(usage.last.total_tokens, 25);
        assert_eq!(usage.last.cached_input_tokens, 7);
        assert_eq!(usage.model_context_window, Some(200_000));

        let _ = std::fs::remove_dir_all(&temp);
    }

    #[test]
    fn loads_latest_pi_token_usage_from_session_jsonl_path() {
        let temp =
            std::env::temp_dir().join(format!("codemux-pi-usage-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&temp).unwrap();
        let session_file = temp.join("pi-session-1.jsonl");
        std::fs::write(
            &session_file,
            concat!(
                "{\"type\":\"session\",\"id\":\"pi-session-1\"}\n",
                "{\"type\":\"message\",\"id\":\"assistant-1\",\"message\":{\"role\":\"assistant\",\"usage\":{\"input\":20,\"output\":5,\"cacheRead\":7,\"cacheWrite\":0}}}\n"
            ),
        )
        .unwrap();

        let usage = load_latest_token_usage_for_agent_session(
            &temp,
            AgentKind::Pi,
            session_file.to_string_lossy().as_ref(),
            "restored",
        )
        .expect("load should not fail")
        .expect("usage should exist");

        assert_eq!(usage.last.input_tokens, 20);
        assert_eq!(usage.last.cached_input_tokens, 7);
        assert_eq!(usage.last.output_tokens, 5);
        assert_eq!(usage.last.total_tokens, 27);
        assert_eq!(usage.context_usage_freshness, "restored");

        let _ = std::fs::remove_dir_all(&temp);
    }

    #[test]
    fn loads_latest_opencode_token_usage_from_sqlite_message_history() {
        let temp = std::env::temp_dir().join(format!(
            "codemux-opencode-usage-test-{}",
            uuid::Uuid::new_v4()
        ));
        let db_dir = temp.join("AppData").join("Local").join("opencode");
        std::fs::create_dir_all(&db_dir).unwrap();
        let db_path = db_dir.join("opencode.db");
        let connection = rusqlite::Connection::open(&db_path).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE message (
                    id TEXT PRIMARY KEY,
                    session_id TEXT NOT NULL,
                    time_created INTEGER NOT NULL,
                    time_updated INTEGER NOT NULL,
                    data TEXT NOT NULL
                );",
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO message VALUES (?1, ?2, ?3, ?3, ?4)",
                rusqlite::params![
                    "assistant-1",
                    "opencode-session-1",
                    1000_i64,
                    r#"{"role":"assistant","tokens":{"input":9,"output":3,"reasoning":1,"cache":{"read":2,"write":1}}}"#,
                ],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO message VALUES (?1, ?2, ?3, ?3, ?4)",
                rusqlite::params![
                    "assistant-2",
                    "opencode-session-1",
                    2000_i64,
                    r#"{"role":"assistant","tokens":{"input":12,"output":5,"reasoning":2,"cache":{"read":7,"write":3}}}"#,
                ],
            )
            .unwrap();
        drop(connection);

        let usage = load_latest_token_usage_for_agent_session(
            &temp,
            AgentKind::Opencode,
            "opencode-session-1",
            "restored",
        )
        .expect("load should not fail")
        .expect("usage should exist");

        assert_eq!(usage.last.total_tokens, 17);
        assert_eq!(usage.last.input_tokens, 12);
        assert_eq!(usage.last.cached_input_tokens, 7);
        assert_eq!(usage.last.output_tokens, 5);
        assert_eq!(usage.last.reasoning_output_tokens, 2);
        assert_eq!(usage.total, usage.last);
        assert_eq!(usage.context_usage_source, "history_database");
        assert_eq!(usage.context_usage_freshness, "restored");

        let _ = std::fs::remove_dir_all(&temp);
    }

    #[test]
    fn resolves_codex_runtime_config_from_the_active_provider() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::schema::initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params!["session-codex", "Codex", "codex", "agent", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
        )
        .unwrap();
        let mut config = crate::config::types::AppConfig::default();
        config.model_providers.push(test_model_provider(
            "codex-provider",
            crate::model_providers::Protocol::OpenaiResponses,
            "https://provider.example/v1",
            "internal-secret",
            "gpt-test",
            &["gpt-first", "gpt-test"],
        ));
        config.active_provider_id = Some("codex-provider".to_string());
        let state = crate::AppState {
            db: std::sync::Mutex::new(conn),
            config: std::sync::Mutex::new(config),
            app_data_dir: std::path::PathBuf::new(),
            runtime_resolver: crate::runtime::RuntimeResolver::new(std::path::PathBuf::new()),
        };

        let resolved = resolve_active_runtime_config(&state, "session-codex").unwrap();

        assert_eq!(resolved.profile_id, "codex-provider");
        assert_eq!(resolved.api_key.as_deref(), Some("internal-secret"));
        assert_eq!(
            resolved.base_url.as_deref(),
            Some("https://provider.example/v1")
        );
        assert_eq!(resolved.model.as_deref(), Some("gpt-test"));
        let snapshot: String = state
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT provider_id FROM sessions WHERE id = 'session-codex'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(snapshot, "codex-provider");
    }

    #[test]
    fn codex_dials_responses_endpoint_directly() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::schema::initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params!["session-codex-responses", "Codex", "codex", "agent", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
        )
        .unwrap();
        let mut config = crate::config::types::AppConfig::default();
        let mut provider = test_model_provider(
            "responses-provider",
            crate::model_providers::Protocol::OpenaiCompatible,
            "https://provider.example/v1",
            "internal-secret",
            "gpt-test",
            &["gpt-test"],
        );
        provider
            .endpoints
            .push(crate::model_providers::ProtocolEndpoint {
                protocol: crate::model_providers::Protocol::OpenaiResponses,
                base_url: "https://provider.example/api/v1".to_string(),
                api_key_override: None,
            });
        config.model_providers.push(provider);
        config.active_provider_id = Some("responses-provider".to_string());
        let state = crate::AppState {
            db: std::sync::Mutex::new(conn),
            config: std::sync::Mutex::new(config),
            app_data_dir: std::path::PathBuf::new(),
            runtime_resolver: crate::runtime::RuntimeResolver::new(std::path::PathBuf::new()),
        };

        let resolved = resolve_active_runtime_config(&state, "session-codex-responses").unwrap();

        assert_eq!(
            resolved.base_url.as_deref(),
            Some("https://provider.example/api/v1")
        );
    }

    #[test]
    fn opencode_still_resolves_chat_completions_endpoint() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::schema::initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params!["session-opencode-responses", "OpenCode", "opencode", "agent", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
        )
        .unwrap();
        let mut config = crate::config::types::AppConfig::default();
        let mut provider = test_model_provider(
            "responses-provider",
            crate::model_providers::Protocol::OpenaiCompatible,
            "https://provider.example/v1",
            "internal-secret",
            "gpt-test",
            &["gpt-test"],
        );
        provider
            .endpoints
            .push(crate::model_providers::ProtocolEndpoint {
                protocol: crate::model_providers::Protocol::OpenaiResponses,
                base_url: "https://provider.example/api/v1".to_string(),
                api_key_override: None,
            });
        provider.opencode_provider_key = Some("codemux-openai".to_string());
        config.model_providers.push(provider);
        config.active_provider_id = Some("responses-provider".to_string());
        let state = crate::AppState {
            db: std::sync::Mutex::new(conn),
            config: std::sync::Mutex::new(config),
            app_data_dir: std::path::PathBuf::new(),
            runtime_resolver: crate::runtime::RuntimeResolver::new(std::path::PathBuf::new()),
        };

        let resolved = resolve_active_runtime_config(&state, "session-opencode-responses").unwrap();

        assert_eq!(
            resolved.base_url.as_deref(),
            Some("https://provider.example/v1")
        );
        assert_eq!(resolved.provider.as_deref(), Some("codemux-openai"));
        assert_eq!(resolved.credential_source.as_deref(), Some("codemux"));
    }

    #[test]
    fn opencode_free_models_resolve_to_native_opencode_provider() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::schema::initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, provider_id, model, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            rusqlite::params![
                "session-opencode-free",
                "OpenCode Free",
                "opencode",
                "opencode-free",
                "big-pickle",
                "agent",
                "2026-01-01T00:00:00Z",
                "2026-01-01T00:00:00Z"
            ],
        )
        .unwrap();
        // 即便存在可用的 active provider,虚拟供应商也必须短路,不能落回它。
        let mut config = crate::config::types::AppConfig::default();
        let mut provider = test_model_provider(
            "responses-provider",
            crate::model_providers::Protocol::OpenaiCompatible,
            "https://provider.example/v1",
            "internal-secret",
            "gpt-test",
            &["gpt-test"],
        );
        provider.opencode_provider_key = Some("codemux-openai".to_string());
        config.model_providers.push(provider);
        config.active_provider_id = Some("responses-provider".to_string());
        let state = crate::AppState {
            db: std::sync::Mutex::new(conn),
            config: std::sync::Mutex::new(config),
            app_data_dir: std::path::PathBuf::new(),
            runtime_resolver: crate::runtime::RuntimeResolver::new(std::path::PathBuf::new()),
        };

        let resolved = resolve_active_runtime_config(&state, "session-opencode-free").unwrap();

        assert_eq!(resolved.profile_id, "opencode-free");
        assert_eq!(resolved.provider.as_deref(), Some("opencode"));
        assert_eq!(resolved.credential_source.as_deref(), Some("opencode"));
        assert_eq!(resolved.model.as_deref(), Some("big-pickle"));
        assert!(resolved.api_key.is_none());
        assert!(resolved.base_url.is_none());
        assert!(resolved.model_limits.is_none());
    }

    #[test]
    fn opencode_free_provider_requires_a_selected_model() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::schema::initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, provider_id, model, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            rusqlite::params![
                "session-opencode-free",
                "OpenCode Free",
                "opencode",
                "opencode-free",
                Option::<String>::None,
                "agent",
                "2026-01-01T00:00:00Z",
                "2026-01-01T00:00:00Z"
            ],
        )
        .unwrap();
        let config = crate::config::types::AppConfig::default();
        let state = crate::AppState {
            db: std::sync::Mutex::new(conn),
            config: std::sync::Mutex::new(config),
            app_data_dir: std::path::PathBuf::new(),
            runtime_resolver: crate::runtime::RuntimeResolver::new(std::path::PathBuf::new()),
        };

        let error = resolve_active_runtime_config(&state, "session-opencode-free").unwrap_err();

        assert!(error.contains("尚未选择模型"));
    }

    #[test]
    fn forwards_codex_input_modalities_in_model_limits() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::schema::initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, provider_id, model, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            rusqlite::params![
                "session-codex-vision",
                "Codex",
                "codex",
                "codex-provider",
                "gpt-5.6-luna",
                "agent",
                "2026-01-01T00:00:00Z",
                "2026-01-01T00:00:00Z"
            ],
        )
        .unwrap();

        let mut provider = test_model_provider(
            "codex-provider",
            crate::model_providers::Protocol::OpenaiResponses,
            "https://provider.example/v1",
            "internal-secret",
            "gpt-5.6-luna",
            &["gpt-5.6-luna"],
        );
        provider.models[0].input_modalities = Some(vec!["text".to_string(), "image".to_string()]);

        let mut config = crate::config::types::AppConfig::default();
        config.model_providers.push(provider);
        config.active_provider_id = Some("codex-provider".to_string());
        let state = crate::AppState {
            db: std::sync::Mutex::new(conn),
            config: std::sync::Mutex::new(config),
            app_data_dir: std::path::PathBuf::new(),
            runtime_resolver: crate::runtime::RuntimeResolver::new(std::path::PathBuf::new()),
        };

        let resolved = resolve_active_runtime_config(&state, "session-codex-vision").unwrap();
        let limits = resolved.model_limits.expect("model limits");
        assert_eq!(
            limits["inputModalities"],
            serde_json::json!(["text", "image"])
        );
    }

    #[test]
    fn forwards_opencode_input_modalities_in_model_limits() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::schema::initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, provider_id, model, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            rusqlite::params![
                "session-opencode-vision",
                "OpenCode",
                "opencode",
                "opencode-provider",
                "glm-4.7-flash",
                "agent",
                "2026-01-01T00:00:00Z",
                "2026-01-01T00:00:00Z"
            ],
        )
        .unwrap();

        let mut provider = test_model_provider(
            "opencode-provider",
            crate::model_providers::Protocol::OpenaiCompatible,
            "https://provider.example/v1",
            "internal-secret",
            "glm-4.7-flash",
            &["glm-4.7-flash"],
        );
        provider.models[0].input_modalities = Some(vec!["text".to_string(), "image".to_string()]);

        let mut config = crate::config::types::AppConfig::default();
        config.model_providers.push(provider);
        config.active_provider_id = Some("opencode-provider".to_string());
        let state = crate::AppState {
            db: std::sync::Mutex::new(conn),
            config: std::sync::Mutex::new(config),
            app_data_dir: std::path::PathBuf::new(),
            runtime_resolver: crate::runtime::RuntimeResolver::new(std::path::PathBuf::new()),
        };

        let resolved = resolve_active_runtime_config(&state, "session-opencode-vision").unwrap();
        assert_eq!(resolved.provider.as_deref(), Some("codemux-openai"));
        let limits = resolved.model_limits.expect("model limits");
        assert_eq!(
            limits["inputModalities"],
            serde_json::json!(["text", "image"])
        );
    }

    /// pi 的模型条目必须声明 `reasoning`，否则 pi 会把任何思考档位钳回 `off`；
    /// 声明之后 `thinkingLevelMap` 逐档对应用户勾选的档位，未勾选的写 `null`
    /// 让 pi 从可用列表里剔除（`xhigh` / `max` 另需显式条目才存在）。
    #[test]
    fn pi_model_limits_declare_selected_thinking_levels_and_input_modalities() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::schema::initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, provider_id, model, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            rusqlite::params![
                "session-pi-reasoning",
                "Pi",
                "pi",
                "pi-provider",
                "glm-5.3-flash",
                "agent",
                "2026-01-01T00:00:00Z",
                "2026-01-01T00:00:00Z"
            ],
        )
        .unwrap();

        let mut provider = test_model_provider(
            "pi-provider",
            crate::model_providers::Protocol::OpenaiCompatible,
            "https://provider.example/v1",
            "internal-secret",
            "glm-5.3-flash",
            &["glm-5.3-flash"],
        );
        provider.models[0].input_modalities = Some(vec!["text".to_string(), "image".to_string()]);
        provider.models[0].thinking_levels = Some(vec![
            "none".to_string(),
            "low".to_string(),
            "high".to_string(),
            "xhigh".to_string(),
        ]);

        let mut config = crate::config::types::AppConfig::default();
        config.model_providers.push(provider);
        config.active_provider_id = Some("pi-provider".to_string());
        let state = crate::AppState {
            db: std::sync::Mutex::new(conn),
            config: std::sync::Mutex::new(config),
            app_data_dir: std::path::PathBuf::new(),
            runtime_resolver: crate::runtime::RuntimeResolver::new(std::path::PathBuf::new()),
        };

        let resolved = resolve_active_runtime_config(&state, "session-pi-reasoning").unwrap();
        let limits = resolved.model_limits.expect("model limits");
        assert_eq!(limits["reasoning"], serde_json::json!(true));
        // 勾选的档写自己的名字；`max` 未勾选故被 `null` 剔除。
        assert_eq!(
            limits["thinkingLevelMap"],
            serde_json::json!({ "off": "off", "low": "low", "high": "high", "xhigh": "xhigh", "max": null })
        );
        assert_eq!(limits["input"], serde_json::json!(["text", "image"]));
    }

    /// 未声明支持推理时不得写 `reasoning`（写了对非推理模型会发出无效思考参数）；
    /// 未声明图像的模型条目只写 `text`，否则 pi 默认会给图片换成占位符。
    #[test]
    fn pi_model_limits_omit_reasoning_when_not_declared() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::schema::initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, provider_id, model, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            rusqlite::params![
                "session-pi-plain",
                "Pi",
                "pi",
                "pi-provider",
                "glm-5.3-flash",
                "agent",
                "2026-01-01T00:00:00Z",
                "2026-01-01T00:00:00Z"
            ],
        )
        .unwrap();

        let provider = test_model_provider(
            "pi-provider",
            crate::model_providers::Protocol::OpenaiCompatible,
            "https://provider.example/v1",
            "internal-secret",
            "glm-5.3-flash",
            &["glm-5.3-flash"],
        );

        let mut config = crate::config::types::AppConfig::default();
        config.model_providers.push(provider);
        config.active_provider_id = Some("pi-provider".to_string());
        let state = crate::AppState {
            db: std::sync::Mutex::new(conn),
            config: std::sync::Mutex::new(config),
            app_data_dir: std::path::PathBuf::new(),
            runtime_resolver: crate::runtime::RuntimeResolver::new(std::path::PathBuf::new()),
        };

        let resolved = resolve_active_runtime_config(&state, "session-pi-plain").unwrap();
        let limits = resolved.model_limits.expect("model limits");
        assert!(limits.get("reasoning").is_none(), "{limits}");
        assert!(limits.get("thinkingLevelMap").is_none(), "{limits}");
        assert_eq!(limits["input"], serde_json::json!(["text"]));
    }

    /// 用户明确声明「不支持思考」（空白名单）时同样不写 `reasoning`——空与
    /// 未声明对 pi 是同一件事。
    #[test]
    fn pi_model_limits_omit_reasoning_when_levels_declared_empty() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::schema::initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, provider_id, model, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            rusqlite::params![
                "session-pi-no-reasoning",
                "Pi",
                "pi",
                "pi-provider",
                "glm-5.3-flash",
                "agent",
                "2026-01-01T00:00:00Z",
                "2026-01-01T00:00:00Z"
            ],
        )
        .unwrap();

        let mut provider = test_model_provider(
            "pi-provider",
            crate::model_providers::Protocol::OpenaiCompatible,
            "https://provider.example/v1",
            "internal-secret",
            "glm-5.3-flash",
            &["glm-5.3-flash"],
        );
        provider.models[0].thinking_levels = Some(Vec::new());

        let mut config = crate::config::types::AppConfig::default();
        config.model_providers.push(provider);
        config.active_provider_id = Some("pi-provider".to_string());
        let state = crate::AppState {
            db: std::sync::Mutex::new(conn),
            config: std::sync::Mutex::new(config),
            app_data_dir: std::path::PathBuf::new(),
            runtime_resolver: crate::runtime::RuntimeResolver::new(std::path::PathBuf::new()),
        };

        let resolved = resolve_active_runtime_config(&state, "session-pi-no-reasoning").unwrap();
        let limits = resolved.model_limits.expect("model limits");
        assert!(limits.get("reasoning").is_none(), "{limits}");
        assert!(limits.get("thinkingLevelMap").is_none(), "{limits}");
    }

    #[test]
    fn codex_without_active_provider_returns_configuration_error() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::schema::initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, provider_id, model, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            rusqlite::params![
                "session-codex-default",
                "Codex",
                "codex",
                None::<String>,
                "gpt-5.6-sol",
                "agent",
                "2026-01-01T00:00:00Z",
                "2026-01-01T00:00:00Z"
            ],
        )
        .unwrap();
        let state = crate::AppState {
            db: std::sync::Mutex::new(conn),
            config: std::sync::Mutex::new(crate::config::types::AppConfig::default()),
            app_data_dir: std::path::PathBuf::new(),
            runtime_resolver: crate::runtime::RuntimeResolver::new(std::path::PathBuf::new()),
        };

        let err = resolve_active_runtime_config(&state, "session-codex-default").unwrap_err();
        assert!(err.contains("尚未配置可用的模型供应商"), "{err}");
    }

    #[test]
    fn claude_code_without_active_provider_returns_configuration_error() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::schema::initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, provider_id, model, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            rusqlite::params![
                "session-claude-builtin",
                "Claude",
                "claude_code",
                None::<String>,
                "sonnet",
                "agent",
                "2026-01-01T00:00:00Z",
                "2026-01-01T00:00:00Z"
            ],
        )
        .unwrap();
        let state = crate::AppState {
            db: std::sync::Mutex::new(conn),
            config: std::sync::Mutex::new(crate::config::types::AppConfig::default()),
            app_data_dir: std::path::PathBuf::new(),
            runtime_resolver: crate::runtime::RuntimeResolver::new(std::path::PathBuf::new()),
        };

        let err = resolve_active_runtime_config(&state, "session-claude-builtin").unwrap_err();
        assert!(err.contains("尚未配置可用的模型供应商"), "{err}");
    }

    #[test]
    fn respects_persisted_session_model_within_provider() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::schema::initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, provider_id, model, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            rusqlite::params![
                "session-codex-switched",
                "Codex",
                "codex",
                "codex-provider",
                "gpt-test",
                "agent",
                "2026-01-01T00:00:00Z",
                "2026-01-01T00:00:00Z"
            ],
        )
        .unwrap();
        let mut config = crate::config::types::AppConfig::default();
        config.model_providers.push(test_model_provider(
            "codex-provider",
            crate::model_providers::Protocol::OpenaiResponses,
            "https://provider.example/v1",
            "internal-secret",
            "gpt-first",
            &["gpt-first", "gpt-test"],
        ));
        let state = crate::AppState {
            db: std::sync::Mutex::new(conn),
            config: std::sync::Mutex::new(config),
            app_data_dir: std::path::PathBuf::new(),
            runtime_resolver: crate::runtime::RuntimeResolver::new(std::path::PathBuf::new()),
        };

        let resolved = resolve_active_runtime_config(&state, "session-codex-switched").unwrap();

        assert_eq!(resolved.profile_id, "codex-provider");
        assert_eq!(resolved.model.as_deref(), Some("gpt-test"));
        let snapshot_model: Option<String> = state
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT model FROM sessions WHERE id = 'session-codex-switched'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(snapshot_model.as_deref(), Some("gpt-test"));
    }

    #[test]
    fn builds_opencode_command_with_provider_credentials() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        let runtime_root = tempfile::tempdir().unwrap();
        for (provider, version) in [("opencode", "2.6.6"), ("claude_code", "0.3.170")] {
            let version_dir = runtime_root.path().join(provider).join(version);
            std::fs::create_dir_all(&version_dir).unwrap();
            std::fs::write(version_dir.join("package.json"), b"{}").unwrap();
            std::fs::write(runtime_root.path().join(provider).join("current"), version).unwrap();
        }
        crate::db::schema::initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params!["session-opencode", "OpenCode", "opencode", "chat", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
        )
        .unwrap();
        let app_state = crate::AppState {
            db: std::sync::Mutex::new(conn),
            config: std::sync::Mutex::new(crate::config::types::AppConfig::default()),
            app_data_dir: std::path::PathBuf::new(),
            runtime_resolver: crate::runtime::RuntimeResolver::new(
                runtime_root.path().to_path_buf(),
            ),
        };

        let command = build_ensure_session_command(
            &app_state,
            "session-opencode",
            "opencode",
            "D:/workspace/demo".to_string(),
            Some("secret-key".to_string()),
            Some("https://provider.example/v1".to_string()),
            Some("glm-4.7-flash".to_string()),
            None,
            Some("codemux-openai".to_string()),
            Some("codemux".to_string()),
            Some(1),
            None,
            None,
        )
        .unwrap();

        assert_eq!(command["provider"], "codemux-openai");
        assert_eq!(command["credentialSource"], "codemux");
        assert_eq!(command["apiKey"], "secret-key");
        assert_eq!(command["baseUrl"], "https://provider.example/v1");
        assert_eq!(command["runtimeGeneration"], 1);

        // Legacy OpenCode 1.x runtime must be rejected with upgrade guidance.
        let legacy_root = tempfile::tempdir().unwrap();
        let legacy_dir = legacy_root.path().join("opencode").join("1.19.6");
        std::fs::create_dir_all(&legacy_dir).unwrap();
        std::fs::write(legacy_dir.join("package.json"), b"{}").unwrap();
        std::fs::write(
            legacy_root.path().join("opencode").join("current"),
            "1.19.6",
        )
        .unwrap();
        let mut legacy_state = app_state;
        legacy_state.runtime_resolver =
            crate::runtime::RuntimeResolver::new(legacy_root.path().to_path_buf());
        let legacy_err = build_ensure_session_command(
            &legacy_state,
            "session-opencode",
            "opencode",
            "D:/workspace/demo".to_string(),
            None,
            None,
            Some("default".to_string()),
            None,
            Some("opencode".to_string()),
            Some("opencode".to_string()),
            Some(1),
            None,
            None,
        )
        .unwrap_err();
        assert!(legacy_err.contains("1.19.6"));
        assert!(legacy_err.contains("OpenCode 2.x"));
        let mut app_state = legacy_state;
        app_state.runtime_resolver =
            crate::runtime::RuntimeResolver::new(runtime_root.path().to_path_buf());

        let claude_command = build_ensure_session_command(
            &app_state,
            "session-opencode",
            "claude_code",
            "D:/workspace/demo".to_string(),
            Some("secret-key".to_string()),
            Some("https://provider.example/v1".to_string()),
            None,
            None,
            Some("codemux-openai".to_string()),
            Some("codemux".to_string()),
            None,
            None,
            None,
        )
        .unwrap();
        assert!(claude_command.get("provider").is_none());
        assert!(claude_command.get("credentialSource").is_none());
    }

    #[test]
    fn builds_pi_ensure_command_with_managed_config_dir() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        let runtime_root = tempfile::tempdir().unwrap();
        let version_dir = runtime_root.path().join("pi").join("0.73.1");
        std::fs::create_dir_all(&version_dir).unwrap();
        std::fs::write(version_dir.join("package.json"), b"{}").unwrap();
        std::fs::write(runtime_root.path().join("pi").join("current"), "0.73.1").unwrap();
        crate::db::schema::initialize_database(&conn).unwrap();
        crate::mcp::db::upsert_mcp_server(
            &conn,
            &crate::mcp::types::McpServer {
                id: "fetch".into(),
                name: "fetch".into(),
                description: String::new(),
                server: serde_json::json!({
                    "type": "stdio",
                    "command": "npx",
                    "args": ["-y", "@modelcontextprotocol/server-fetch"]
                }),
                apps: crate::mcp::types::McpApps {
                    claude: false,
                    codex: false,
                    gemini: false,
                    opencode: false,
                    pi: true,
                },
                builtin: false,
                tools: Vec::new(),
            },
        )
        .unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params!["session-pi", "pi", "pi", "chat", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
        )
        .unwrap();
        let app_state = crate::AppState {
            db: std::sync::Mutex::new(conn),
            config: std::sync::Mutex::new(crate::config::types::AppConfig::default()),
            app_data_dir: std::path::PathBuf::new(),
            runtime_resolver: crate::runtime::RuntimeResolver::new(
                runtime_root.path().to_path_buf(),
            ),
        };

        let command = build_ensure_session_command(
            &app_state,
            "session-pi",
            "pi",
            "D:/workspace/demo".to_string(),
            Some("secret-key".to_string()),
            Some("https://provider.example/v1".to_string()),
            Some("anthropic/glm-5.3-flash".to_string()),
            None,
            Some("anthropic".to_string()),
            Some("codemux".to_string()),
            None,
            None,
            Some(serde_json::json!({ "contextWindow": 1_000_000, "maxTokens": 128_000 })),
        )
        .unwrap();

        assert_eq!(command["provider"], "anthropic");
        assert_eq!(command["credentialSource"], "codemux");
        // 配置目录指向 CodeMUX 数据根下的 pi-agent（与用户 ~/.pi 硬隔离）。
        let expected_dir = runtime_root.path().parent().unwrap().join("pi-agent");
        assert_eq!(
            command["piConfigDir"],
            serde_json::Value::String(expected_dir.to_string_lossy().into_owned())
        );
        assert_eq!(command["modelLimits"]["contextWindow"], 1_000_000);
        assert_eq!(command["modelLimits"]["maxTokens"], 128_000);
        // daemon 仍随会话命令下发为 pi 启用的 MCP server（含 browser MCP），
        // sidecar 对 pi 忽略该字段——pi 无原生 MCP，0.87 起未知 -- flag 会阻断启动。
        assert_eq!(command["mcpServers"]["fetch"]["command"], "npx");
    }

    #[test]
    fn builtin_control_mcp_server_follows_browser_control_toggle() {
        fn app_state_with_browser(enabled: bool) -> (tempfile::TempDir, crate::AppState) {
            let conn = rusqlite::Connection::open_in_memory().unwrap();
            let runtime_root = tempfile::tempdir().unwrap();
            let version_dir = runtime_root.path().join("claude_code").join("0.3.170");
            std::fs::create_dir_all(&version_dir).unwrap();
            std::fs::write(version_dir.join("package.json"), b"{}").unwrap();
            std::fs::write(
                runtime_root.path().join("claude_code").join("current"),
                "0.3.170",
            )
            .unwrap();
            crate::db::schema::initialize_database(&conn).unwrap();
            conn.execute(
                "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                rusqlite::params!["session-claude", "Claude", "claude_code", "chat", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
            )
            .unwrap();
            let mut config = crate::config::types::AppConfig::default();
            config.browser.enabled = enabled;
            let app_state = crate::AppState {
                db: std::sync::Mutex::new(conn),
                config: std::sync::Mutex::new(config),
                app_data_dir: std::path::PathBuf::from("D:/codemux-data"),
                runtime_resolver: crate::runtime::RuntimeResolver::new(
                    runtime_root.path().to_path_buf(),
                ),
            };
            (runtime_root, app_state)
        }

        let build = |state: &crate::AppState| {
            build_ensure_session_command(
                state,
                "session-claude",
                "claude_code",
                "D:/workspace/demo".to_string(),
                Some("secret-key".to_string()),
                Some("https://provider.example/v1".to_string()),
                Some("anthropic/glm-5.3-flash".to_string()),
                None,
                Some("anthropic".to_string()),
                Some("codemux".to_string()),
                None,
                None,
                None,
            )
            .unwrap()
        };

        // 默认关闭:claude 会话命令不带任何 mcpServers。
        let (_root, state) = app_state_with_browser(false);
        let command = build(&state);
        assert!(
            command.get("mcpServers").is_none(),
            "浏览器控制关闭时不得注入内置 server,got {command:?}"
        );

        // 开启:注入 stdio spec,指向 daemon 二进制的 mcp-control 子命令。
        let (_root, state) = app_state_with_browser(true);
        let command = build(&state);
        let spec = &command["mcpServers"][crate::builtin_mcp::SERVER_NAME];
        assert_eq!(spec["args"][0], crate::builtin_mcp::SUBCOMMAND);
        assert_eq!(spec["args"][1], "--app-data-dir");
        assert_eq!(spec["args"][2], "D:/codemux-data");
        assert!(
            !spec["command"].as_str().unwrap_or_default().is_empty(),
            "command 应指向 current_exe,got {spec:?}"
        );
    }

    /// 工单 07 铺开发现:`gemini_cli` 一类认不出的 kind 由运行时回退成 claude,
    /// 若注入条件按 kind 字符串排除,这些会话会静默丢光内置 MCP 工具。
    #[test]
    fn builtin_mcp_injection_covers_every_runtime_kind() {
        for kind in [
            "claude_code",
            "codex",
            "opencode",
            "pi",
            "gemini_cli",
            // 未知值同样回退到 ClaudeCodeRuntime,也要拿到工具面。
            "some-future-agent",
        ] {
            assert!(
                mcp_tooling_applies_to(kind),
                "{kind} 会走 claude 回退运行时,必须吃到 mcpServers 注入"
            );
        }
        // 与 factory 的回退保持一致:除 pi/codex/opencode 外都是 claude。
        for kind in ["claude_code", "gemini_cli", "unknown"] {
            assert_eq!(
                crate::agent_runtime::factory::runtime_kind_for(kind).as_str(),
                "claude_code"
            );
        }
    }

    #[test]
    fn builds_ensure_command_with_timeouts() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        let runtime_root = tempfile::tempdir().unwrap();
        for (provider, version) in [("opencode", "2.6.6"), ("claude_code", "0.3.170")] {
            let version_dir = runtime_root.path().join(provider).join(version);
            std::fs::create_dir_all(&version_dir).unwrap();
            std::fs::write(version_dir.join("package.json"), b"{}").unwrap();
            std::fs::write(runtime_root.path().join(provider).join("current"), version).unwrap();
        }
        crate::db::schema::initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params!["session-timeouts", "Claude", "claude_code", "chat", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
        )
        .unwrap();
        let app_state = crate::AppState {
            db: std::sync::Mutex::new(conn),
            config: std::sync::Mutex::new(crate::config::types::AppConfig::default()),
            app_data_dir: std::path::PathBuf::new(),
            runtime_resolver: crate::runtime::RuntimeResolver::new(
                runtime_root.path().to_path_buf(),
            ),
        };

        let timeouts = crate::provider_profiles::types::AgentTimeouts {
            idle_timeout_ms: Some(300_000),
            approval_timeout_ms: Some(0),
            question_timeout_ms: Some(120_000),
        };
        let command = build_ensure_session_command(
            &app_state,
            "session-timeouts",
            "claude_code",
            "D:/workspace/demo".to_string(),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            Some(timeouts),
            None,
        )
        .unwrap();

        assert_eq!(command["timeouts"]["idle_timeout_ms"], 300_000);
        assert_eq!(command["timeouts"]["approval_timeout_ms"], 0);
        assert_eq!(command["timeouts"]["question_timeout_ms"], 120_000);

        let without = build_ensure_session_command(
            &app_state,
            "session-timeouts",
            "claude_code",
            "D:/workspace/demo".to_string(),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        )
        .unwrap();
        assert!(without.get("timeouts").is_none());
    }

    #[test]
    fn refuses_to_build_ensure_command_when_managed_runtime_is_missing() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::schema::initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params!["session-missing-runtime", "Claude", "claude_code", "chat", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
        )
        .unwrap();
        let app_state = crate::AppState {
            db: std::sync::Mutex::new(conn),
            config: std::sync::Mutex::new(crate::config::types::AppConfig::default()),
            app_data_dir: std::path::PathBuf::new(),
            runtime_resolver: crate::runtime::RuntimeResolver::new(std::path::PathBuf::new()),
        };

        let error = build_ensure_session_command(
            &app_state,
            "session-missing-runtime",
            "claude_code",
            "D:/workspace/demo".to_string(),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        )
        .expect_err("missing managed Runtime must block session startup");

        assert!(error.contains("Claude Code Runtime"));
        assert!(error.contains("安装"));
    }

    #[test]
    fn builds_runtime_permission_update_command_from_session_snapshot() {
        let cmd = build_update_permissions_command_from_snapshot(
            "session-1",
            "codex",
            Some(r#"{"kind":"codex","sandboxMode":"read-only","approvalPolicy":"on-request","networkAccessEnabled":false}"#.to_string()),
            Some("on".to_string()),
        );

        assert_eq!(
            cmd,
            serde_json::json!({
                "type": "update_permissions",
                "sessionId": "session-1",
                "agentKind": "codex",
                "permissionConfig": {
                    "kind": "codex",
                    "sandboxMode": "read-only",
                    "approvalPolicy": "on-request",
                    "networkAccessEnabled": false
                },
                "planMode": "on"
            })
        );

        let opencode_cmd = build_update_permissions_command_from_snapshot(
            "session-opencode",
            "opencode",
            Some(r#"{"kind":"opencode","allow":"ask"}"#.to_string()),
            Some("off".to_string()),
        );
        assert_eq!(opencode_cmd["agentKind"], "opencode");
        assert_eq!(opencode_cmd["permissionConfig"]["kind"], "opencode");
    }

    #[test]
    fn empty_permission_config_falls_back_to_settings_default() {
        let mut config = crate::config::types::AppConfig::default();
        config.agent_configs.pi.permission_config =
            Some(crate::config::types::PiPermissionConfig {
                execution_mode: "full_access".to_string(),
            });
        let app_state = crate::AppState {
            db: std::sync::Mutex::new(rusqlite::Connection::open_in_memory().unwrap()),
            config: std::sync::Mutex::new(config),
            app_data_dir: std::path::PathBuf::new(),
            runtime_resolver: crate::runtime::RuntimeResolver::new(std::path::PathBuf::new()),
        };

        // 空/空白配置按设置默认补齐（pi 完全访问）。
        for empty in [None, Some(String::new()), Some("   ".to_string())] {
            let resolved = resolve_effective_permission_config(&app_state, "pi", empty)
                .expect("pi should materialize a default snapshot");
            let parsed: serde_json::Value = serde_json::from_str(&resolved).unwrap();
            assert_eq!(parsed["kind"], "pi");
            assert_eq!(parsed["executionMode"], "full_access");
        }

        // 非空配置原样保留，不被设置默认覆盖。
        let stored = r#"{"kind":"pi","executionMode":"auto_edit"}"#.to_string();
        assert_eq!(
            resolve_effective_permission_config(&app_state, "pi", Some(stored.clone())),
            Some(stored)
        );

        // gemini_cli 没有权限快照语义，保持为空。
        assert_eq!(
            resolve_effective_permission_config(&app_state, "gemini_cli", None),
            None
        );
    }

    #[test]
    fn parses_opencode_session_mapping_event_for_database_persistence() {
        let mapping = parse_agent_session_mapping_event(
            r#"{"type":"agent_session_mapping","app_session_id":"app-session","agent_kind":"opencode","agent_session_id":"opencode-session","runtime_generation":7}"#,
        )
        .expect("mapping event should parse")
        .expect("valid mapping event should return a mapping");

        assert_eq!(mapping.app_session_id, "app-session");
        assert_eq!(mapping.agent_kind, AgentKind::Opencode);
        assert_eq!(mapping.agent_session_id, "opencode-session");
        assert_eq!(mapping.runtime_generation, Some(7));
    }

    #[test]
    fn rejects_malformed_agent_session_mapping_event_without_db_write() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::schema::initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params!["app-session", "OpenCode", "opencode", "chat", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
        )
        .unwrap();

        let event = r#"{"type":"agent_session_mapping","app_session_id":"app-session","agent_kind":"opencode"}"#;
        let error = persist_agent_session_mapping_event(&conn, event).unwrap_err();

        assert!(error.contains("Invalid agent session mapping event"));
        assert!(crate::db::operations::get_agent_session_mapping(
            &conn,
            "app-session",
            AgentKind::Opencode,
        )
        .unwrap()
        .is_none());

        let malformed_json = r#"{"type":"agent_session_mapping","app_session_id":"app-session""#;
        let error = persist_agent_session_mapping_event(&conn, malformed_json).unwrap_err();
        assert!(error.contains("Invalid agent session mapping event"));
    }

    #[test]
    fn returns_database_write_failure_for_mapping_event() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::schema::initialize_database(&conn).unwrap();

        let error = persist_agent_session_mapping_event(
            &conn,
            r#"{"type":"agent_session_mapping","app_session_id":"missing-session","agent_kind":"opencode","agent_session_id":"opencode-session","runtime_generation":1}"#,
        )
        .unwrap_err();

        assert!(error.contains("Failed to persist agent session mapping"));
    }

    #[test]
    fn parses_agent_session_title_event() {
        let parsed = parse_agent_session_title_event(
            r#"{"type":"agent_session_title","app_session_id":"session-1","agent_kind":"opencode","title":"Native title","runtime_generation":2}"#,
        )
        .unwrap()
        .unwrap();
        assert_eq!(parsed.app_session_id, "session-1");
        assert_eq!(parsed.agent_kind, AgentKind::Opencode);
        assert_eq!(parsed.title, "Native title");
        assert_eq!(parsed.runtime_generation, Some(2));

        let without_generation = parse_agent_session_title_event(
            r#"{"type":"agent_session_title","app_session_id":"session-1","agent_kind":"claude_code","title":"T"}"#,
        )
        .unwrap()
        .unwrap();
        assert_eq!(without_generation.runtime_generation, None);

        assert!(parse_agent_session_title_event(r#"{"type":"other"}"#)
            .unwrap()
            .is_none());
        assert!(parse_agent_session_title_event(
            r#"{"type":"agent_session_title","app_session_id":"session-1","agent_kind":"opencode"}"#,
        )
        .is_err());
        assert!(parse_agent_session_title_event(
            r#"{"type":"agent_session_title","app_session_id":"session-1","agent_kind":"bogus","title":"T"}"#,
        )
        .is_err());
    }

    #[tokio::test]
    async fn agent_session_title_event_refreshes_title_and_broadcasts() {
        let state = {
            let conn = rusqlite::Connection::open_in_memory().unwrap();
            crate::db::schema::initialize_database(&conn).unwrap();
            conn.execute(
                "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                rusqlite::params!["session-1", "Seed", "opencode", "chat", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
            )
            .unwrap();
            crate::AppState {
                db: std::sync::Mutex::new(conn),
                config: std::sync::Mutex::new(crate::config::types::AppConfig::default()),
                app_data_dir: std::path::PathBuf::new(),
                runtime_resolver: crate::runtime::RuntimeResolver::new(std::path::PathBuf::new()),
            }
        };
        let agent_state = AgentState::default();
        let generation = begin_session_generation(&agent_state, "session-1").await;
        let companion_state = std::sync::Arc::new(crate::companion::CompanionState::new());
        let mut rx = companion_state.inner.event_tx.subscribe();

        // companion 未启用 → 写库但不广播
        let event = format!(
            r#"{{"type":"agent_session_title","app_session_id":"session-1","agent_kind":"opencode","title":"Native title","runtime_generation":{generation}}}"#
        );
        assert!(handle_agent_session_title_event(
            &state,
            &agent_state.session_generations,
            &companion_state,
            &event,
        )
        .await
        .unwrap());
        assert_eq!(
            state
                .db
                .lock()
                .unwrap()
                .query_row(
                    "SELECT title FROM sessions WHERE id = 'session-1'",
                    [],
                    |row| row.get::<_, String>(0)
                )
                .unwrap(),
            "Native title"
        );
        assert!(rx.try_recv().is_err());

        // companion 启用 → 变化才广播
        companion_state.inner.set_loopback_running(true);
        let event = format!(
            r#"{{"type":"agent_session_title","app_session_id":"session-1","agent_kind":"opencode","title":"Generated title","runtime_generation":{generation}}}"#
        );
        assert!(handle_agent_session_title_event(
            &state,
            &agent_state.session_generations,
            &companion_state,
            &event,
        )
        .await
        .unwrap());
        let broadcast = rx.try_recv().unwrap();
        assert_eq!(broadcast.session_id, "session-1");
        assert_eq!(broadcast.event["type"], "session_title_changed");
        assert_eq!(broadcast.event["title"], "Generated title");

        // 重复值 → 不广播
        assert!(handle_agent_session_title_event(
            &state,
            &agent_state.session_generations,
            &companion_state,
            &event,
        )
        .await
        .unwrap());
        assert!(rx.try_recv().is_err());

        // 过期代际 → 丢弃，标题不变
        let stale_event = format!(
            r#"{{"type":"agent_session_title","app_session_id":"session-1","agent_kind":"opencode","title":"Stale title","runtime_generation":{}}}"#,
            generation.wrapping_sub(1)
        );
        assert!(handle_agent_session_title_event(
            &state,
            &agent_state.session_generations,
            &companion_state,
            &stale_event,
        )
        .await
        .unwrap());
        assert_eq!(
            state
                .db
                .lock()
                .unwrap()
                .query_row(
                    "SELECT title FROM sessions WHERE id = 'session-1'",
                    [],
                    |row| row.get::<_, String>(0)
                )
                .unwrap(),
            "Generated title"
        );
        assert!(rx.try_recv().is_err());

        // 未知会话 → 静默忽略
        let unknown_event = r#"{"type":"agent_session_title","app_session_id":"missing","agent_kind":"codex","title":"T"}"#;
        assert!(handle_agent_session_title_event(
            &state,
            &agent_state.session_generations,
            &companion_state,
            unknown_event,
        )
        .await
        .unwrap());
    }

    #[tokio::test]
    async fn reset_and_start_share_a_deterministic_session_lifecycle_lock() {
        let state = AgentState::default();
        let lock = session_lifecycle_lock(&state, "session-opencode").await;
        let guard = lock.lock().await;
        let started = tokio::sync::oneshot::channel();
        let (started_tx, mut started_rx) = started;
        let reset = tokio::spawn(async move {
            let lock = session_lifecycle_lock(&state, "session-opencode").await;
            let _guard = lock.lock().await;
            let _ = started_tx.send(());
        });

        tokio::task::yield_now().await;
        assert!(started_rx.try_recv().is_err());
        drop(guard);
        tokio::time::timeout(std::time::Duration::from_secs(1), reset)
            .await
            .expect("reset should acquire lifecycle lock")
            .unwrap();
    }

    #[tokio::test]
    async fn shutdown_and_start_share_a_deterministic_session_lifecycle_lock() {
        let state = AgentState::default();
        let lock = session_lifecycle_lock(&state, "session-opencode").await;
        let guard = lock.lock().await;
        let (started_tx, mut started_rx) = tokio::sync::oneshot::channel();
        let shutdown = tokio::spawn(async move {
            let lock = session_lifecycle_lock(&state, "session-opencode").await;
            let _guard = lock.lock().await;
            let _ = started_tx.send(());
        });

        tokio::task::yield_now().await;
        assert!(started_rx.try_recv().is_err());
        drop(guard);
        tokio::time::timeout(std::time::Duration::from_secs(1), shutdown)
            .await
            .expect("shutdown should acquire lifecycle lock")
            .unwrap();
    }

    #[tokio::test]
    async fn late_old_opencode_mapping_event_is_dropped_after_reset_and_start() {
        let state = AgentState::default();
        let lifecycle_lock = session_lifecycle_lock(&state, "session-opencode").await;
        let lifecycle_guard = lifecycle_lock.lock().await;
        let old_generation = begin_session_generation(&state, "session-opencode").await;
        let old_event_generation = old_generation;
        let session_generations = state.session_generations.clone();
        let event_lock = lifecycle_lock.clone();
        let (event_checked_tx, mut event_checked_rx) = tokio::sync::oneshot::channel();
        let event_waiter = tokio::spawn(async move {
            let _event_guard = event_lock.lock().await;
            let accepted = mapping_generation_is_current(
                &session_generations,
                "session-opencode",
                old_event_generation,
            )
            .await;
            let _ = event_checked_tx.send(accepted);
        });
        tokio::task::yield_now().await;
        assert!(event_checked_rx.try_recv().is_err());
        invalidate_session_generation(&state, "session-opencode").await;
        let new_generation = begin_session_generation(&state, "session-opencode").await;
        drop(lifecycle_guard);
        event_waiter.await.unwrap();
        assert!(!event_checked_rx.await.unwrap());

        assert_ne!(old_event_generation, new_generation);

        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::schema::initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params!["session-opencode", "OpenCode", "opencode", "chat", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
        )
        .unwrap();

        let event = format!(
            r#"{{"type":"agent_session_mapping","app_session_id":"session-opencode","agent_kind":"opencode","agent_session_id":"late-session","runtime_generation":{old_event_generation}}}"#
        );
        if mapping_generation_is_current(
            &state.session_generations,
            "session-opencode",
            old_event_generation,
        )
        .await
        {
            persist_agent_session_mapping_event(&conn, &event).unwrap();
        }
        assert!(crate::db::operations::get_agent_session_mapping(
            &conn,
            "session-opencode",
            AgentKind::Opencode,
        )
        .unwrap()
        .is_none());
    }

    #[tokio::test]
    async fn unknown_session_mapping_returns_session_not_found_error() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::schema::initialize_database(&conn).unwrap();
        let app_state = crate::AppState {
            db: std::sync::Mutex::new(conn),
            config: std::sync::Mutex::new(crate::config::types::AppConfig::default()),
            app_data_dir: std::path::PathBuf::new(),
            runtime_resolver: crate::runtime::RuntimeResolver::new(std::path::PathBuf::new()),
        };
        let state = AgentState::default();
        let event = r#"{"type":"agent_session_mapping","app_session_id":"missing-session","agent_kind":"opencode","agent_session_id":"opencode-session","runtime_generation":1}"#;

        let error = handle_agent_session_mapping_event(
            &app_state,
            &state.session_startup_locks,
            &state.session_generations,
            event,
        )
        .await
        .unwrap_err();

        assert!(error.contains("Session not found"));
    }

    #[tokio::test]
    async fn known_session_with_stale_generation_is_dropped_by_real_handler() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::schema::initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params!["session-opencode", "OpenCode", "opencode", "chat", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
        )
        .unwrap();
        let app_state = crate::AppState {
            db: std::sync::Mutex::new(conn),
            config: std::sync::Mutex::new(crate::config::types::AppConfig::default()),
            app_data_dir: std::path::PathBuf::new(),
            runtime_resolver: crate::runtime::RuntimeResolver::new(std::path::PathBuf::new()),
        };
        let state = AgentState::default();
        begin_session_generation(&state, "session-opencode").await;
        let current_generation = begin_session_generation(&state, "session-opencode").await;
        let stale_generation = current_generation - 1;
        let event = format!(
            r#"{{"type":"agent_session_mapping","app_session_id":"session-opencode","agent_kind":"opencode","agent_session_id":"stale-session","runtime_generation":{stale_generation}}}"#
        );

        let handled = handle_agent_session_mapping_event(
            &app_state,
            &state.session_startup_locks,
            &state.session_generations,
            &event,
        )
        .await
        .unwrap();

        assert!(handled);
        let db = app_state.db.lock().unwrap();
        assert!(crate::db::operations::get_agent_session_mapping(
            &db,
            "session-opencode",
            AgentKind::Opencode,
        )
        .unwrap()
        .is_none());
    }

    // --- 项目多根：会话目录解析 -------------------------------------------

    fn empty_state() -> crate::AppState {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::schema::initialize_database(&conn).unwrap();
        crate::AppState {
            db: std::sync::Mutex::new(conn),
            config: std::sync::Mutex::new(crate::config::types::AppConfig::default()),
            app_data_dir: std::path::PathBuf::new(),
            runtime_resolver: crate::runtime::RuntimeResolver::new(std::path::PathBuf::new()),
        }
    }

    fn make_dirs(root: &std::path::Path, names: &[&str]) -> Vec<String> {
        names
            .iter()
            .map(|name| {
                let path = root.join(name);
                std::fs::create_dir_all(&path).unwrap();
                path.to_string_lossy().into_owned()
            })
            .collect()
    }

    fn create_project_session(state: &crate::AppState, roots: &[String]) -> String {
        let db = state.db.lock().unwrap();
        let project = crate::db::operations::create_project(&db, "demo", roots).unwrap();
        crate::db::operations::create_session_for_project_with_permissions(
            &db,
            "Chat",
            AgentKind::ClaudeCode,
            "chat",
            &project.id,
            None,
            None,
            None,
        )
        .unwrap()
        .id
    }

    #[test]
    fn resolves_the_primary_root_when_a_session_has_no_working_path() {
        let temp = tempfile::tempdir().unwrap();
        let roots = make_dirs(temp.path(), &["frontend", "backend"]);
        let state = empty_state();
        let session_id = create_project_session(&state, &roots);
        {
            let db = state.db.lock().unwrap();
            // 模拟老数据：没有写入 working_path。
            db.execute(
                "UPDATE sessions SET working_path = NULL WHERE id = ?1",
                [session_id.as_str()],
            )
            .unwrap();
        }

        let resolved = resolve_session_cwd(&state, &session_id, "/fallback").unwrap();
        assert_eq!(resolved, roots[0]);
    }

    #[test]
    fn prefers_the_session_working_path_over_the_primary_root() {
        let temp = tempfile::tempdir().unwrap();
        let roots = make_dirs(temp.path(), &["frontend", "worktree"]);
        let state = empty_state();
        let session_id = create_project_session(&state, &roots);
        {
            let db = state.db.lock().unwrap();
            crate::db::operations::update_session_working_path(
                &db,
                &session_id,
                &roots[1],
                crate::db::operations::GitBranchWrite::Keep,
            )
            .unwrap();
        }

        assert_eq!(
            resolve_session_cwd(&state, &session_id, "/fallback").unwrap(),
            roots[1]
        );
    }

    #[test]
    fn prefers_the_imported_native_cwd_over_every_other_source() {
        let temp = tempfile::tempdir().unwrap();
        let roots = make_dirs(temp.path(), &["frontend", "imported"]);
        let state = empty_state();
        let session_id = create_project_session(&state, &roots);
        {
            let db = state.db.lock().unwrap();
            db.execute(
                "UPDATE sessions SET origin = 'imported' WHERE id = ?1",
                [session_id.as_str()],
            )
            .unwrap();
            crate::db::operations::update_session_working_path(
                &db,
                &session_id,
                &roots[0],
                crate::db::operations::GitBranchWrite::Keep,
            )
            .unwrap();
            db.execute(
                "INSERT INTO session_sources (app_session_id, agent_kind, agent_session_id, source_locator, source_fingerprint, cwd, snapshot_version, imported_at)
                 VALUES (?1, 'claude_code', 'native-1', 'locator', 'fingerprint', ?2, 1, '2026-01-01T00:00:00Z')",
                rusqlite::params![session_id, roots[1]],
            )
            .unwrap();
        }

        assert_eq!(
            resolve_session_cwd(&state, &session_id, "/fallback").unwrap(),
            roots[1]
        );
    }

    #[test]
    fn refuses_to_start_when_the_primary_root_is_missing() {
        let temp = tempfile::tempdir().unwrap();
        let missing = temp
            .path()
            .join("moved-away")
            .to_string_lossy()
            .into_owned();
        let state = empty_state();
        let session_id = create_project_session(&state, std::slice::from_ref(&missing));
        {
            let db = state.db.lock().unwrap();
            db.execute(
                "UPDATE sessions SET working_path = NULL WHERE id = ?1",
                [session_id.as_str()],
            )
            .unwrap();
        }

        let error = resolve_session_cwd(&state, &session_id, "/fallback").unwrap_err();
        assert!(error.contains("主根目录不可用"), "{error}");
    }

    #[test]
    fn falls_back_for_sessions_without_a_project() {
        let state = empty_state();
        let session_id = {
            let db = state.db.lock().unwrap();
            crate::db::operations::create_session_with_mode_and_permissions(
                &db,
                "Chat",
                AgentKind::ClaudeCode,
                "chat",
                None,
                None,
                None,
            )
            .unwrap()
            .id
        };

        assert_eq!(
            resolve_session_cwd(&state, &session_id, "/fallback").unwrap(),
            "/fallback"
        );
    }

    #[test]
    fn additional_directories_are_all_roots_except_the_session_cwd() {
        let temp = tempfile::tempdir().unwrap();
        let roots = make_dirs(temp.path(), &["frontend", "backend", "shared"]);
        let state = empty_state();
        let session_id = create_project_session(&state, &roots);

        let (additional, unavailable) =
            resolve_additional_directories(&state, &session_id, &roots[0]).unwrap();

        assert_eq!(additional, vec![roots[1].clone(), roots[2].clone()]);
        assert!(unavailable.is_empty());
    }

    #[test]
    fn skips_unavailable_additional_directories() {
        let temp = tempfile::tempdir().unwrap();
        let mut roots = make_dirs(temp.path(), &["frontend", "backend"]);
        let missing = temp.path().join("gone").to_string_lossy().into_owned();
        let state = empty_state();
        {
            let db = state.db.lock().unwrap();
            let project = crate::db::operations::create_project(&db, "demo", &roots).unwrap();
            roots.push(missing.clone());
            crate::db::operations::update_project(
                &db,
                &project.id,
                crate::db::operations::ProjectUpdate {
                    roots: Some(&roots),
                    ..Default::default()
                },
            )
            .unwrap();
            crate::db::operations::create_session_for_project_with_permissions(
                &db,
                "Chat",
                AgentKind::ClaudeCode,
                "chat",
                &project.id,
                None,
                None,
                None,
            )
            .unwrap();
        }
        let session_id = {
            let db = state.db.lock().unwrap();
            crate::db::operations::get_all_sessions(&db).unwrap()[0]
                .id
                .clone()
        };

        let (additional, unavailable) =
            resolve_additional_directories(&state, &session_id, &roots[0]).unwrap();

        assert_eq!(additional, vec![roots[1].clone()]);
        assert_eq!(unavailable, vec![missing]);
    }

    #[test]
    fn generated_sessions_use_their_frozen_directory_scope() {
        let temp = tempfile::tempdir().unwrap();
        let roots = make_dirs(temp.path(), &["frontend", "backend", "shared"]);
        let state = empty_state();
        let session_id = create_project_session(&state, &roots);
        {
            let db = state.db.lock().unwrap();
            // 冻结时后端与 shared 都在；之后项目根改成只剩 backend。
            db.execute(
                "UPDATE sessions SET directory_scope = ?1 WHERE id = ?2",
                rusqlite::params![
                    serde_json::json!([roots[1], roots[2]]).to_string(),
                    session_id
                ],
            )
            .unwrap();
            let project_id: String = db
                .query_row(
                    "SELECT project_id FROM sessions WHERE id = ?1",
                    [session_id.as_str()],
                    |row| row.get(0),
                )
                .unwrap();
            crate::db::operations::update_project(
                &db,
                &project_id,
                crate::db::operations::ProjectUpdate {
                    roots: Some(&[roots[0].clone(), roots[1].clone()]),
                    ..Default::default()
                },
            )
            .unwrap();
        }

        let (additional, unavailable) =
            resolve_additional_directories(&state, &session_id, &roots[0]).unwrap();

        assert_eq!(additional, vec![roots[1].clone(), roots[2].clone()]);
        assert!(unavailable.is_empty());
    }

    #[test]
    fn project_skill_scan_uses_the_primary_root_for_worktree_sessions() {
        let temp = tempfile::tempdir().unwrap();
        let roots = make_dirs(temp.path(), &["frontend", "worktree"]);
        let state = empty_state();
        let session_id = create_project_session(&state, &roots[0..1]);
        {
            let db = state.db.lock().unwrap();
            crate::db::operations::update_session_working_path(
                &db,
                &session_id,
                &roots[1],
                crate::db::operations::GitBranchWrite::Keep,
            )
            .unwrap();
        }

        // 预热与 ensure 读同一个键：项目 Skill 只扫主根，不扫 worktree cwd。
        assert_eq!(
            resolve_skill_cwd(&state, &session_id, "/fallback").unwrap(),
            roots[0]
        );
    }
}
