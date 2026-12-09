use crate::config::types::{
    AgentKind, AppConfig, AttachmentEnrichmentConfig, ClaudeCodeAgentConfigUpdate,
    CodexAgentConfigUpdate, GitSettingsConfig, NotificationSettings, OpenCodeAgentConfigUpdate,
    Theme,
};
use crate::AppState;
use log::{debug, info};
use std::str::FromStr;

fn apply_agent_config_update(
    app_config: &mut AppConfig,
    agent_kind: AgentKind,
    config: serde_json::Value,
) -> Result<(), String> {
    match agent_kind {
        AgentKind::ClaudeCode => {
            let update: ClaudeCodeAgentConfigUpdate = serde_json::from_value(config)
                .map_err(|e| format!("Invalid Claude Code config: {}", e))?;

            if let Some(executable_mode) = update.executable_mode {
                if !matches!(executable_mode.as_str(), "auto" | "bundled" | "path") {
                    return Err(format!(
                        "Unsupported Claude Code executable_mode: {}",
                        executable_mode
                    ));
                }
                app_config.agent_configs.claude_code.executable_mode = executable_mode;
            }
            if let Some(resume_sessions) = update.resume_sessions {
                app_config.agent_configs.claude_code.resume_sessions = resume_sessions;
            }
            if let Some(provider_id) = update.default_provider_id {
                app_config.agent_configs.claude_code.default_provider_id = Some(provider_id);
            }
            if let Some(model) = update.default_model {
                app_config.agent_configs.claude_code.default_model = Some(model);
            }
            if let Some(permission_config) = update.permission_config {
                if !matches!(
                    permission_config.permission_mode.as_str(),
                    "default" | "acceptEdits" | "plan" | "auto" | "dontAsk" | "bypassPermissions"
                ) {
                    return Err(format!(
                        "Unsupported Claude Code permissionMode: {}",
                        permission_config.permission_mode
                    ));
                }
                app_config.agent_configs.claude_code.permission_config = permission_config;
            }
        }
        AgentKind::Codex => {
            let update: CodexAgentConfigUpdate = serde_json::from_value(config)
                .map_err(|e| format!("Invalid Codex config: {}", e))?;

            if let Some(provider_id) = update.default_provider_id {
                app_config.agent_configs.codex.default_provider_id = Some(provider_id);
            }
            if let Some(model) = update.default_model {
                app_config.agent_configs.codex.default_model = Some(model);
            }
            if let Some(permission_config) = update.permission_config {
                if !matches!(
                    permission_config.workflow_mode.as_str(),
                    "read-only" | "auto" | "auto-review" | "full-access"
                ) {
                    return Err(format!(
                        "Unsupported Codex workflowMode: {}",
                        permission_config.workflow_mode
                    ));
                }
                app_config.agent_configs.codex.permission_config = permission_config;
            }
        }
        AgentKind::GeminiCli => {}
        AgentKind::Pi => {
            let update: crate::config::types::PiAgentConfigUpdate =
                serde_json::from_value(config).map_err(|e| format!("Invalid pi config: {}", e))?;

            if let Some(provider_id) = update.default_provider_id {
                app_config.agent_configs.pi.default_provider_id = Some(provider_id);
            }
            if let Some(model) = update.default_model {
                app_config.agent_configs.pi.default_model = Some(model);
            }
            if let Some(permission_config) = update.permission_config {
                if !matches!(
                    permission_config.execution_mode.as_str(),
                    "confirm_before_edit" | "auto_edit" | "full_access"
                ) {
                    return Err(format!(
                        "Unsupported pi executionMode: {}",
                        permission_config.execution_mode
                    ));
                }
                app_config.agent_configs.pi.permission_config = Some(permission_config);
            }
        }
        AgentKind::Opencode => {
            let update: OpenCodeAgentConfigUpdate = serde_json::from_value(config)
                .map_err(|e| format!("Invalid OpenCode config: {}", e))?;

            if let Some(provider_id) = update.default_provider_id {
                app_config.agent_configs.opencode.default_provider_id = Some(provider_id);
            }
            if let Some(model) = update.default_model {
                app_config.agent_configs.opencode.default_model = Some(model);
            }
            if let Some(permission_config) = update.permission_config {
                app_config.agent_configs.opencode.permission_config = permission_config;
            }
        }
    }

    Ok(())
}

fn redact_config_for_frontend(app_config: &AppConfig) -> AppConfig {
    let mut redacted = app_config.clone();
    // Model Provider keys are shown in Settings (password input + reveal toggle).
    // Only legacy unified providers stay redacted.
    for provider in &mut redacted.providers {
        provider.api_key.clear();
    }
    redacted
}

pub fn get_config_for_companion(state: &AppState) -> AppConfig {
    debug!(target: "provider", "Loading app config");
    redact_config_for_frontend(&state.config.lock().unwrap())
}

pub fn set_default_agent_kind_for_companion(
    state: &AppState,
    roots: &crate::paths::PathRoots,
    agent_kind: String,
) -> Result<(), String> {
    info!(target: "provider", "Setting default agent kind agent_kind={}", agent_kind);
    let mut config = state.config.lock().unwrap();
    config.agent_defaults.default_agent_kind = AgentKind::from_str(&agent_kind)?;
    crate::config::save_config(roots, &config)?;
    Ok(())
}

pub fn update_agent_config_for_companion(
    state: &AppState,
    roots: &crate::paths::PathRoots,
    agent_kind: String,
    config: serde_json::Value,
) -> Result<(), String> {
    info!(target: "provider", "Updating agent config agent_kind={}", agent_kind);
    let mut app_config = state.config.lock().unwrap();
    apply_agent_config_update(&mut app_config, AgentKind::from_str(&agent_kind)?, config)?;

    crate::config::save_config(roots, &app_config)?;
    Ok(())
}

pub fn set_theme_for_companion(
    state: &AppState,
    roots: &crate::paths::PathRoots,
    theme: String,
) -> Result<(), String> {
    info!(target: "provider", "Setting theme theme={}", theme);
    let mut config = state.config.lock().unwrap();
    config.theme = match theme.as_str() {
        "light" => Theme::Light,
        "dark" => Theme::Dark,
        _ => Theme::System,
    };
    crate::config::save_config(roots, &config)?;
    Ok(())
}

pub fn set_compact_ai_output_for_companion(
    state: &AppState,
    roots: &crate::paths::PathRoots,
    enabled: bool,
) -> Result<(), String> {
    info!(target: "provider", "Setting compact AI output enabled={}", enabled);
    let mut config = state.config.lock().unwrap();
    config.compact_ai_output = enabled;
    crate::config::save_config(roots, &config)?;
    Ok(())
}

pub fn set_debug_logging_for_companion(
    state: &AppState,
    roots: &crate::paths::PathRoots,
    enabled: bool,
) -> Result<(), String> {
    info!(target: "provider", "Setting debug logging enabled={}", enabled);
    crate::logging::set_debug_logging_enabled(enabled);
    let mut config = state.config.lock().unwrap();
    config.debug_logging = enabled;
    crate::config::save_config(roots, &config)?;
    Ok(())
}

pub fn set_developer_mode_for_companion(
    state: &AppState,
    roots: &crate::paths::PathRoots,
    enabled: bool,
) -> Result<(), String> {
    info!(target: "provider", "Setting developer mode enabled={}", enabled);
    let mut config = state.config.lock().unwrap();
    config.developer_mode = enabled;
    crate::config::save_config(roots, &config)?;
    Ok(())
}

pub fn set_immediate_run_mode_for_companion(
    state: &AppState,
    roots: &crate::paths::PathRoots,
    mode: String,
) -> Result<(), String> {
    if !matches!(mode.as_str(), "steer" | "interrupt") {
        return Err(format!("Unsupported immediate run mode: {}", mode));
    }

    info!(target: "provider", "Setting immediate run mode mode={}", mode);
    let mut config = state.config.lock().unwrap();
    config.immediate_run_mode = mode;
    crate::config::save_config(roots, &config)?;
    Ok(())
}

pub fn set_attachment_enrichment_for_companion(
    state: &AppState,
    roots: &crate::paths::PathRoots,
    mut enrichment: AttachmentEnrichmentConfig,
) -> Result<(), String> {
    info!(
        target: "provider",
        "Setting image recognition enabled={} base_url={} model={}",
        enrichment.enabled,
        enrichment.base_url,
        enrichment.model
    );
    let mut config = state.config.lock().unwrap();
    let existing = config.attachment_enrichment.clone();
    if enrichment.api_key.trim().is_empty()
        && (!existing.api_key.trim().is_empty() || enrichment.api_key_configured)
    {
        enrichment.api_key = existing.api_key;
    }
    enrichment.api_key_configured = false;
    enrichment.provider_id = None;
    config.attachment_enrichment = enrichment;
    crate::config::save_config(roots, &config)?;
    Ok(())
}

pub fn set_notification_settings_for_companion(
    state: &AppState,
    roots: &crate::paths::PathRoots,
    settings: NotificationSettings,
) -> Result<(), String> {
    if !matches!(
        settings.sound.as_str(),
        "ding" | "chime" | "bell" | "success"
    ) {
        return Err(format!(
            "Unsupported notification sound: {}",
            settings.sound
        ));
    }

    info!(
        target: "provider",
        "Setting notification settings system_enabled={} sound_enabled={} sound={}",
        settings.system_enabled,
        settings.sound_enabled,
        settings.sound
    );
    let mut config = state.config.lock().unwrap();
    config.notifications = settings;
    crate::config::save_config(roots, &config)?;
    Ok(())
}

pub fn set_default_open_target_for_companion(
    state: &AppState,
    roots: &crate::paths::PathRoots,
    target: String,
) -> Result<(), String> {
    if !matches!(
        target.as_str(),
        "vscode" | "cursor" | "file_explorer" | "terminal" | "git_bash"
    ) {
        return Err(format!("Unsupported project open target: {}", target));
    }

    info!(target: "provider", "Setting default open target target={}", target);
    let mut config = state.config.lock().unwrap();
    config.default_open_target = target;
    crate::config::save_config(roots, &config)?;
    Ok(())
}

const MAX_GIT_INSTRUCTIONS_CHARS: usize = 8_000;

pub fn set_browser_control_for_companion(
    state: &AppState,
    roots: &crate::paths::PathRoots,
    settings: crate::config::types::BrowserControlConfig,
) -> Result<(), String> {
    info!(
        target: "provider",
        "Setting browser control enabled={} ignore_certificate_errors={}",
        settings.enabled, settings.ignore_certificate_errors
    );
    let mut config = state.config.lock().unwrap();
    config.browser = settings;
    crate::config::save_config(roots, &config)?;
    Ok(())
}

/// 电脑控制设置(工单 04-06):归一化允许列表与驱动命令,校验步数上限。
pub fn set_computer_use_for_companion(
    state: &AppState,
    roots: &crate::paths::PathRoots,
    mut settings: crate::config::types::ComputerUseConfig,
) -> Result<(), String> {
    if settings.max_steps == 0 || settings.max_steps > 200 {
        return Err("步数上限必须在 1 到 200 之间".to_string());
    }
    settings.allowlist = settings
        .allowlist
        .iter()
        .map(|entry| entry.trim().to_string())
        .filter(|entry| !entry.is_empty())
        .take(100)
        .collect();
    settings.driver_command = settings
        .driver_command
        .map(|command| command.trim().to_string())
        .filter(|command| !command.is_empty());
    settings.driver_args = settings
        .driver_args
        .iter()
        .map(|arg| arg.trim().to_string())
        .filter(|arg| !arg.is_empty())
        .take(20)
        .collect();
    settings.driver_update_command = settings
        .driver_update_command
        .map(|command| command.trim().to_string())
        .filter(|command| !command.is_empty());
    info!(
        target: "provider",
        "Setting computer use enabled={} system_execution={} allowlist_entries={} approval_mode={:?} max_steps={}",
        settings.enabled,
        settings.system_execution_enabled,
        settings.allowlist.len(),
        settings.approval_mode,
        settings.max_steps
    );
    let mut config = state.config.lock().unwrap();
    config.computer_use = settings;
    crate::config::save_config(roots, &config)?;
    Ok(())
}

pub fn set_git_settings_for_companion(
    state: &AppState,
    roots: &crate::paths::PathRoots,
    mut settings: GitSettingsConfig,
) -> Result<(), String> {
    settings.commit_instructions = settings.commit_instructions.trim().to_string();
    settings.pull_request_instructions = settings.pull_request_instructions.trim().to_string();
    settings.model = settings.model.trim().to_string();
    if settings.commit_instructions.chars().count() > MAX_GIT_INSTRUCTIONS_CHARS {
        return Err("提交说明过长（最多 8000 字符）".to_string());
    }
    if settings.pull_request_instructions.chars().count() > MAX_GIT_INSTRUCTIONS_CHARS {
        return Err("拉取请求指令过长（最多 8000 字符）".to_string());
    }

    info!(
        target: "provider",
        "Setting git settings commit_len={} pr_len={} provider_id={:?} model={}",
        settings.commit_instructions.chars().count(),
        settings.pull_request_instructions.chars().count(),
        settings.provider_id,
        settings.model
    );
    let mut config = state.config.lock().unwrap();
    if let Some(provider_id) = settings.provider_id.as_deref() {
        let provider = config
            .model_providers
            .iter()
            .find(|provider| provider.id == provider_id);
        match provider {
            Some(provider) if provider.enabled => {}
            _ => return Err("所选供应商不存在或已禁用".to_string()),
        }
    }
    config.git = settings;
    crate::config::save_config(roots, &config)?;
    Ok(())
}

pub fn set_keybindings_for_companion(
    state: &AppState,
    roots: &crate::paths::PathRoots,
    keybindings: std::collections::HashMap<String, Option<String>>,
) -> Result<(), String> {
    info!(
        target: "provider",
        "Setting keybindings count={}",
        keybindings.len()
    );
    let mut config = state.config.lock().unwrap();
    config.keybindings = keybindings;
    crate::config::save_config(roots, &config)?;
    Ok(())
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchAppConfigRequest {
    pub theme: Option<String>,
    pub compact_ai_output: Option<bool>,
    pub debug_logging: Option<bool>,
    pub developer_mode: Option<bool>,
    pub immediate_run_mode: Option<String>,
    pub attachment_enrichment: Option<AttachmentEnrichmentConfig>,
    pub notifications: Option<NotificationSettings>,
    pub default_open_target: Option<String>,
    pub git: Option<GitSettingsConfig>,
    pub keybindings: Option<std::collections::HashMap<String, Option<String>>>,
    pub browser: Option<crate::config::types::BrowserControlConfig>,
    pub computer_use: Option<crate::config::types::ComputerUseConfig>,
    pub default_agent_kind: Option<String>,
    pub agent_kind: Option<String>,
    pub agent_config: Option<serde_json::Value>,
}

pub async fn patch_app_config_for_companion(
    state: &AppState,
    agent_state: &crate::agent::session_lifecycle::AgentState,
    roots: &crate::paths::PathRoots,
    patch: PatchAppConfigRequest,
) -> Result<(), String> {
    if let Some(enabled) = patch.debug_logging {
        set_debug_logging_for_companion(state, roots, enabled)?;
        // 存量 sidecar 不重启也要热生效:逐个转发 set_debug_logging。
        crate::agent::broadcast_sidecar_debug_logging(agent_state, enabled).await;
    }
    if let Some(theme) = patch.theme {
        set_theme_for_companion(state, roots, theme)?;
    }
    if let Some(enabled) = patch.developer_mode {
        set_developer_mode_for_companion(state, roots, enabled)?;
    }
    if let Some(enabled) = patch.compact_ai_output {
        set_compact_ai_output_for_companion(state, roots, enabled)?;
    }
    if let Some(mode) = patch.immediate_run_mode {
        set_immediate_run_mode_for_companion(state, roots, mode)?;
    }
    if let Some(enrichment) = patch.attachment_enrichment {
        set_attachment_enrichment_for_companion(state, roots, enrichment)?;
    }
    if let Some(settings) = patch.notifications {
        set_notification_settings_for_companion(state, roots, settings)?;
    }
    if let Some(target) = patch.default_open_target {
        set_default_open_target_for_companion(state, roots, target)?;
    }
    if let Some(settings) = patch.git {
        set_git_settings_for_companion(state, roots, settings)?;
    }
    if let Some(keybindings) = patch.keybindings {
        set_keybindings_for_companion(state, roots, keybindings)?;
    }
    if let Some(settings) = patch.computer_use {
        set_computer_use_for_companion(state, roots, settings)?;
    }
    if let Some(settings) = patch.browser {
        set_browser_control_for_companion(state, roots, settings)?;
    }
    if let Some(agent_kind) = patch.default_agent_kind {
        set_default_agent_kind_for_companion(state, roots, agent_kind)?;
    }
    if let (Some(agent_kind), Some(config)) = (patch.agent_kind, patch.agent_config) {
        update_agent_config_for_companion(state, roots, agent_kind, config)?;
    }
    Ok(())
}

#[derive(serde::Serialize, Clone, Debug, PartialEq, Eq)]
pub struct ModelInfo {
    pub id: String,
    pub owned_by: String,
    /// Upstream display name when the provider returns one that differs from `id`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// models.dev's input modalities when the catalog lists this id (advisory,
    /// ADR 0015). `None` leaves the model undeclared — the picker must not
    /// invent a text-only verdict for ids the catalog does not know.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_modalities: Option<Vec<String>>,
    /// models.dev's context window and token limits for this id, same advisory
    /// rule: `None` stays undeclared rather than guessing. Carrying them on the
    /// row lets a model picked from the list land in `provider.models` with the
    /// catalog's window, so the send box does not fall back to 200k.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<u64>,
}

/// Pick the first non-empty display-name field from an OpenAI-compatible model object.
fn extract_model_display_name(model: &serde_json::Value, model_id: &str) -> Option<String> {
    const KEYS: &[&str] = &["display_name", "displayName", "model_name", "name"];
    for key in KEYS {
        if let Some(raw) = model.get(*key).and_then(serde_json::Value::as_str) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() && trimmed != model_id {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn model_info_from_json(model: &serde_json::Value) -> Option<ModelInfo> {
    let id = model
        .get("id")
        .and_then(serde_json::Value::as_str)?
        .to_string();
    Some(ModelInfo {
        owned_by: model
            .get("owned_by")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("unknown")
            .to_string(),
        name: extract_model_display_name(model, &id),
        input_modalities: None,
        context_window: None,
        max_input_tokens: None,
        max_output_tokens: None,
        id,
    })
}

const OPENCODE_FREE_MODELS_URL: &str = "https://opencode.ai/zen/v1/models";

pub async fn fetch_opencode_free_models_for_companion() -> Result<Vec<ModelInfo>, String> {
    info!(target: "provider", "Fetching OpenCode free models from official catalog");

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|error| format!("HTTP 客户端创建失败: {}", error))?;
    let response = client
        .get(OPENCODE_FREE_MODELS_URL)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|error| {
            if error.is_timeout() {
                "请求 OpenCode 官方模型目录超时".to_string()
            } else {
                format!("请求 OpenCode 官方模型目录失败: {}", error)
            }
        })?;

    if !response.status().is_success() {
        return Err(format!(
            "OpenCode 官方模型目录返回 HTTP {}",
            response.status()
        ));
    }

    let body: serde_json::Value = response
        .json()
        .await
        .map_err(|error| format!("解析 OpenCode 官方模型目录失败: {}", error))?;
    let data = body
        .get("data")
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| "OpenCode 官方模型目录格式无效".to_string())?;

    let mut models: Vec<ModelInfo> = data
        .iter()
        .filter_map(|model| {
            let info = model_info_from_json(model)?;
            let is_free = info.id.ends_with("-free") || info.id == "big-pickle";
            if !is_free {
                return None;
            }
            Some(ModelInfo {
                owned_by: model
                    .get("owned_by")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("opencode")
                    .to_string(),
                ..info
            })
        })
        .collect();

    models.sort_by(|left, right| left.id.cmp(&right.id));
    if models.is_empty() {
        return Err("OpenCode 官方模型目录中没有免费模型".to_string());
    }
    Ok(models)
}

/// Join models.dev's context/token limits onto fetched model rows.
///
/// Free-model sessions have no ModelProvider record to carry a window, so the
/// send-box ring reads the catalog's answer straight off these rows instead of
/// issuing a separate lookup per session. Advisory (ADR 0015): ids the catalog
/// does not list keep their limits undeclared — never a guessed denominator.
pub async fn apply_catalog_limits(
    mut models: Vec<ModelInfo>,
    provider: Option<&str>,
    roots: &crate::paths::PathRoots,
) -> Vec<ModelInfo> {
    let ids: Vec<String> = models.iter().map(|model| model.id.clone()).collect();
    let capabilities =
        crate::services::model_catalog::capabilities_for_ids(roots, provider, &ids).await;
    join_catalog_limits(&mut models, &capabilities);
    models
}

fn join_catalog_limits(
    models: &mut [ModelInfo],
    capabilities: &std::collections::BTreeMap<
        String,
        crate::services::model_catalog::CatalogCapabilities,
    >,
) {
    for model in models.iter_mut() {
        let Some(entry) = capabilities.get(&model.id) else {
            continue;
        };
        model.context_window = entry.context_window;
        model.max_input_tokens = entry.max_input_tokens;
        model.max_output_tokens = entry.max_output_tokens;
    }
}

/// Known compatibility suffixes to strip when building candidate URLs.
const COMPAT_SUFFIXES: &[&str] = &["/anthropic", "/claudecode", "/coding", "/v1"];

/// Build candidate model-list URLs from a base URL, trying multiple patterns.
fn build_model_urls(base_url: &str) -> Vec<String> {
    let base = base_url.trim().trim_end_matches('/');
    let mut candidates: Vec<String> = Vec::new();

    // Prefer the path that matches how the base was entered.
    if base.ends_with("/v1") {
        candidates.push(format!("{}/models", base));
    } else {
        candidates.push(format!("{}/v1/models", base));
        // Many OpenAI-compatible gateways already include a version segment
        // (e.g. /api/paas/v4) and expose models at `{base}/models`.
        candidates.push(format!("{}/models", base));
    }

    // Try stripping known compat suffixes and retry
    for suffix in COMPAT_SUFFIXES {
        if let Some(stripped) = base.strip_suffix(suffix) {
            let stripped = stripped.trim_end_matches('/');
            if stripped.is_empty() {
                continue;
            }
            candidates.push(format!("{}/v1/models", stripped));
            candidates.push(format!("{}/models", stripped));
        }
    }

    // Deduplicate while preserving order
    candidates.dedup();
    candidates
}

/// Probe OpenAI-compatible `GET …/models` candidates. Returns models and the URL that worked.
pub(crate) async fn probe_openai_models(
    api_key: &str,
    base_url: &str,
) -> Result<(Vec<ModelInfo>, String), String> {
    if base_url.trim().is_empty() {
        return Err("请填写 Base URL".to_string());
    }
    let api_key = api_key.trim();
    if api_key.is_empty() {
        return Err("请填写 API Key".to_string());
    }

    let candidates = build_model_urls(base_url);
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|e| format!("HTTP client error: {}", e))?;

    let mut last_error = String::new();
    let mut saw_auth_failure = false;

    for url in &candidates {
        let resp = match client
            .get(url)
            .header("Authorization", format!("Bearer {}", api_key))
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => {
                if e.is_timeout() {
                    return Err("请求超时".to_string());
                }
                last_error = format!("请求失败: {}", e);
                continue;
            }
        };

        let status = resp.status().as_u16();

        // Wrong path candidates may also return 401/403 — keep trying others.
        if status == 401 || status == 403 {
            saw_auth_failure = true;
            last_error = format!("HTTP {}", status);
            continue;
        }

        // 404/405 → try next candidate
        if status == 404 || status == 405 {
            last_error = format!("HTTP {}", status);
            continue;
        }

        // Other non-2xx → try next candidate
        if !(200..300).contains(&status) {
            last_error = format!("HTTP {}", status);
            continue;
        }

        // Parse response
        let body: serde_json::Value = resp
            .json()
            .await
            .map_err(|_| "该接口不支持获取模型".to_string())?;

        let data = body["data"].as_array().ok_or("该接口不支持获取模型")?;

        let mut models: Vec<ModelInfo> = data.iter().filter_map(model_info_from_json).collect();

        models.sort_by(|a, b| a.id.cmp(&b.id));
        return Ok((models, url.clone()));
    }

    // All candidates failed
    if saw_auth_failure {
        Err("认证失败，请检查 API Key 与 Base URL".to_string())
    } else if last_error.contains("404") || last_error.contains("405") {
        Err("接口地址未找到，请检查 Base URL".to_string())
    } else if last_error.is_empty() {
        Err("获取失败".to_string())
    } else {
        Err(format!("获取失败: {}", last_error))
    }
}

pub async fn fetch_provider_models_for_companion(
    api_key: String,
    base_url: String,
) -> Result<Vec<ModelInfo>, String> {
    info!(target: "provider", "Fetching provider models base_url={}", base_url);
    let (models, _) = probe_openai_models(&api_key, &base_url).await?;
    Ok(models)
}

#[cfg(test)]
mod tests {
    use super::{build_model_urls, model_info_from_json, redact_config_for_frontend, ModelInfo};
    use crate::config::types::AppConfig;

    #[test]
    fn redact_config_clears_model_provider_secrets() {
        let mut app_config = AppConfig::default();
        app_config
            .model_providers
            .push(crate::model_providers::ModelProvider {
                id: "provider-1".to_string(),
                name: "测试供应商".to_string(),
                enabled: true,
                api_key: "sk-secret".to_string(),
                api_key_configured: false,
                endpoints: vec![crate::model_providers::ProtocolEndpoint {
                    protocol: crate::model_providers::Protocol::OpenaiCompatible,
                    base_url: "https://example.com/v1".to_string(),
                    api_key_override: Some("sk-override".to_string()),
                }],
                models: vec![crate::model_providers::ProviderModel {
                    id: "model".to_string(),
                    name: None,
                    context_1m: None,
                    context_window: None,
                    max_input_tokens: None,
                    max_output_tokens: None,
                    input_modalities: None,
                    supports_vision: None,
                    thinking_levels: None,
                    supports_reasoning: None,
                }],
                default_model: "model".to_string(),
                builtin_template_id: None,
                opencode_provider_key: None,
                opencode_npm: None,
            });
        app_config.providers.push(crate::config::types::Provider {
            id: "legacy".to_string(),
            name: "旧供应商".to_string(),
            api_key: "legacy-secret".to_string(),
            anthropic_base_url: String::new(),
            openai_base_url: "https://example.com/v1".to_string(),
            default_model: "model".to_string(),
            models: vec!["model".to_string()],
            context_1m: None,
        });

        let redacted = redact_config_for_frontend(&app_config);

        assert_eq!(redacted.model_providers[0].api_key, "sk-secret");
        assert_eq!(
            redacted.model_providers[0].endpoints[0]
                .api_key_override
                .as_deref(),
            Some("sk-override")
        );
        assert_eq!(redacted.providers[0].api_key, "");
        assert_eq!(app_config.model_providers[0].api_key, "sk-secret");
    }

    #[test]
    fn model_info_prefers_upstream_display_name_fields() {
        let model = serde_json::json!({
            "id": "gpt-4o",
            "owned_by": "openai",
            "display_name": "GPT-4o"
        });
        assert_eq!(
            model_info_from_json(&model),
            Some(ModelInfo {
                id: "gpt-4o".to_string(),
                owned_by: "openai".to_string(),
                name: Some("GPT-4o".to_string()),
                input_modalities: None,
                context_window: None,
                max_input_tokens: None,
                max_output_tokens: None,
            })
        );

        let echoed = serde_json::json!({
            "id": "deepseek-chat",
            "owned_by": "deepseek",
            "name": "deepseek-chat"
        });
        assert_eq!(
            model_info_from_json(&echoed),
            Some(ModelInfo {
                id: "deepseek-chat".to_string(),
                owned_by: "deepseek".to_string(),
                name: None,
                input_modalities: None,
                context_window: None,
                max_input_tokens: None,
                max_output_tokens: None,
            })
        );
    }

    #[test]
    fn build_model_urls_includes_base_models_for_versioned_gateways() {
        let urls = build_model_urls("https://open.bigmodel.cn/api/paas/v4");
        assert!(urls.contains(&"https://open.bigmodel.cn/api/paas/v4/models".to_string()));
        assert!(urls.contains(&"https://open.bigmodel.cn/api/paas/v4/v1/models".to_string()));
    }

    #[test]
    fn catalog_limits_join_fills_hits_and_leaves_misses_undeclared() {
        let mut models = vec![
            ModelInfo {
                id: "glm-5-free".to_string(),
                owned_by: "opencode".to_string(),
                name: None,
                input_modalities: None,
                context_window: None,
                max_input_tokens: None,
                max_output_tokens: None,
            },
            ModelInfo {
                id: "jev-1.13-free".to_string(),
                owned_by: "opencode".to_string(),
                name: None,
                input_modalities: None,
                context_window: None,
                max_input_tokens: None,
                max_output_tokens: None,
            },
        ];
        let mut capabilities = std::collections::BTreeMap::new();
        capabilities.insert(
            "glm-5-free".to_string(),
            crate::services::model_catalog::CatalogCapabilities {
                input_modalities: vec!["text".to_string()],
                context_window: Some(204_800),
                max_input_tokens: Some(180_000),
                max_output_tokens: Some(131_072),
            },
        );
        super::join_catalog_limits(&mut models, &capabilities);
        assert_eq!(models[0].context_window, Some(204_800));
        assert_eq!(models[0].max_input_tokens, Some(180_000));
        assert_eq!(models[0].max_output_tokens, Some(131_072));
        // Modalities are not joined here: the free route only needs the limits.
        assert_eq!(models[0].input_modalities, None);
        // A catalog miss keeps the row undeclared — never a guessed window.
        assert_eq!(models[1].context_window, None);
    }

    #[test]
    fn build_model_urls_strips_anthropic_compat_suffix() {
        let urls = build_model_urls("https://api.deepseek.com/anthropic");
        assert!(urls.contains(&"https://api.deepseek.com/v1/models".to_string()));
    }
}
