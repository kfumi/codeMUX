use serde::{Deserialize, Serialize};
use std::str::FromStr;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Default)]
#[serde(rename_all = "snake_case")]
pub enum AgentKind {
    #[default]
    ClaudeCode,
    Codex,
    GeminiCli,
    Opencode,
    Pi,
}

impl AgentKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::ClaudeCode => "claude_code",
            Self::Codex => "codex",
            Self::GeminiCli => "gemini_cli",
            Self::Opencode => "opencode",
            Self::Pi => "pi",
        }
    }
}

impl FromStr for AgentKind {
    type Err = String;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "claude_code" => Ok(Self::ClaudeCode),
            "codex" => Ok(Self::Codex),
            "gemini_cli" => Ok(Self::GeminiCli),
            "opencode" => Ok(Self::Opencode),
            "pi" => Ok(Self::Pi),
            _ => Err(format!("Unsupported agent kind: {}", value)),
        }
    }
}

fn default_agent_kind() -> AgentKind {
    AgentKind::ClaudeCode
}

fn default_claude_executable_mode() -> String {
    "auto".to_string()
}

fn default_true() -> bool {
    true
}

fn default_false() -> bool {
    false
}

fn default_claude_permission_mode() -> String {
    "default".to_string()
}

fn default_codex_workflow_mode() -> String {
    // Mirrors CODEX_DEFAULT_PERMISSIONS in the sidecar / frontend: the
    // conservative 「请求批准」tier aligned with the official Codex App.
    "auto".to_string()
}

fn default_notification_sound() -> String {
    "ding".to_string()
}

fn default_open_target() -> String {
    "file_explorer".to_string()
}

fn default_immediate_run_mode() -> String {
    "steer".to_string()
}

fn default_companion_port() -> u16 {
    9240
}

fn default_relay_endpoint() -> String {
    String::new()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompanionRelayConfig {
    #[serde(default = "default_false")]
    pub enabled: bool,
    #[serde(default = "default_relay_endpoint")]
    pub endpoint: String,
    #[serde(default = "default_false")]
    pub use_tls: bool,
}

impl Default for CompanionRelayConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            endpoint: default_relay_endpoint(),
            use_tls: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompanionConfig {
    #[serde(default = "default_false")]
    pub enabled: bool,
    #[serde(default = "default_companion_port")]
    pub port: u16,
    #[serde(default)]
    pub desktop_id: Option<String>,
    #[serde(default)]
    pub relay: CompanionRelayConfig,
    #[serde(default = "default_listen_address")]
    pub listen_address: String,
    #[serde(default)]
    pub pairing_code: Option<String>,
    #[serde(default)]
    pub pairing_code_expires_at: Option<String>,
    #[serde(default)]
    pub last_lan_ip: Option<String>,
    /// 网页端(统一前端)静态资源目录的绝对路径覆盖。为空时按内置解析链回退
    /// (打包资源 dist-web → 源码树 dist-web,仅开发环境);解析不到则不提供
    /// 浏览器入口,协议 API 不受影响。
    #[serde(default)]
    pub web_static_dir: Option<String>,
    /// 网页端额外放行的跨源 Origin 完整列表(如开发服务器源)。
    /// 非回环请求仅接受同源与列表内 Origin;回环请求不受此限制。
    #[serde(default)]
    pub web_allowed_origins: Vec<String>,
}

fn default_listen_address() -> String {
    "0.0.0.0".to_string()
}

/// 电脑控制审批口径(低摩擦档位,用户可选)。
///
/// 默认 [`ApprovalMode::Strict`] = 逐次确认(工单 03/13 的原始口径)。宽松档位只降低
/// **非敏感输入**的提问频率,三条不变量原样保留:敏感场景逐次确认、受保护目标硬拒、
/// 步数上限照常。批准一次覆盖的范围由档位显式给出,不是隐式的「记住」。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalMode {
    /// 逐次确认:只读本会话记住,输入动作逐步问(或点一次限时授权)。
    #[default]
    Strict,
    /// 只读免问;非敏感输入「本会话记住」(首次弹一次后本会话免问)。
    Session,
    /// 只读免问;非敏感输入持久放行(设置本身即用户同意)。
    Always,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ComputerUseConfig {
    /// 桌面只读观测总开关(窗口清单/截图/活动窗口)。
    #[serde(default = "default_false")]
    pub enabled: bool,
    /// 系统级执行开关(第三级:驱动键入与点击)。
    #[serde(default = "default_false")]
    pub system_execution_enabled: bool,
    /// 允许列表:空 = 除内置拒绝外全部可操作;逐行写应用名。
    #[serde(default)]
    pub allowlist: Vec<String>,
    /// 审批口径(见 [`ApprovalMode`])。默认 `strict`。
    #[serde(default)]
    pub approval_mode: ApprovalMode,
    /// 步数上限(循环护栏)。
    #[serde(default = "default_computer_use_max_steps")]
    pub max_steps: u32,
    /// 外部驱动命令(概念验证与外部托管驱动);None = 用托管目录里的驱动。
    #[serde(default)]
    pub driver_command: Option<String>,
    #[serde(default)]
    pub driver_args: Vec<String>,
    /// 更新命令(整行,经平台 shell 执行);留空 = 用驱动自带升级
    /// (`cua-driver update --apply`,见工单 09)。
    #[serde(default)]
    pub driver_update_command: Option<String>,
}

pub fn default_computer_use_max_steps() -> u32 {
    40
}

impl Default for ComputerUseConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            system_execution_enabled: false,
            allowlist: Vec::new(),
            approval_mode: ApprovalMode::Strict,
            max_steps: default_computer_use_max_steps(),
            driver_command: None,
            driver_args: Vec::new(),
            driver_update_command: None,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct BrowserControlConfig {
    #[serde(default = "default_false")]
    pub enabled: bool,
    #[serde(default = "default_false")]
    pub ignore_certificate_errors: bool,
}

impl Default for CompanionConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            port: default_companion_port(),
            desktop_id: None,
            relay: CompanionRelayConfig::default(),
            listen_address: default_listen_address(),
            pairing_code: None,
            pairing_code_expires_at: None,
            last_lan_ip: None,
            web_static_dir: None,
            web_allowed_origins: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NotificationSettings {
    #[serde(default = "default_true")]
    pub system_enabled: bool,
    #[serde(default = "default_false")]
    pub sound_enabled: bool,
    #[serde(default = "default_notification_sound")]
    pub sound: String,
}

impl Default for NotificationSettings {
    fn default() -> Self {
        Self {
            system_enabled: true,
            sound_enabled: false,
            sound: default_notification_sound(),
        }
    }
}

/// Git 相关设置：提交信息 / PR 描述的 AI 生成指引与所用模型。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GitSettingsConfig {
    #[serde(default)]
    pub commit_instructions: String,
    #[serde(default)]
    pub pull_request_instructions: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    #[serde(default)]
    pub model: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Provider {
    pub id: String,
    pub name: String,
    pub api_key: String,
    pub anthropic_base_url: String,
    pub openai_base_url: String,
    pub default_model: String,
    #[serde(default)]
    pub models: Vec<String>,
    /// 1M 上下文窗口（模型名会追加 [1m]）
    #[serde(default)]
    pub context_1m: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentDefaults {
    #[serde(default = "default_agent_kind")]
    pub default_agent_kind: AgentKind,
}

impl Default for AgentDefaults {
    fn default() -> Self {
        Self {
            default_agent_kind: default_agent_kind(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClaudePermissionConfig {
    #[serde(default = "default_claude_permission_mode", rename = "permissionMode")]
    pub permission_mode: String,
}

impl Default for ClaudePermissionConfig {
    fn default() -> Self {
        Self {
            permission_mode: default_claude_permission_mode(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CodexPermissionConfig {
    #[serde(default = "default_codex_workflow_mode", rename = "workflowMode")]
    pub workflow_mode: String,
    #[serde(default = "default_true", rename = "networkAccessEnabled")]
    pub network_access_enabled: bool,
}

impl Default for CodexPermissionConfig {
    fn default() -> Self {
        Self {
            workflow_mode: default_codex_workflow_mode(),
            network_access_enabled: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClaudeCodeAgentConfig {
    #[serde(default = "default_claude_executable_mode")]
    pub executable_mode: String,
    #[serde(default = "default_true")]
    pub resume_sessions: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_provider_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
    #[serde(default)]
    pub permission_config: ClaudePermissionConfig,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeouts: Option<crate::provider_profiles::types::AgentTimeouts>,
}

impl Default for ClaudeCodeAgentConfig {
    fn default() -> Self {
        Self {
            executable_mode: default_claude_executable_mode(),
            resume_sessions: true,
            default_provider_id: None,
            default_model: None,
            permission_config: ClaudePermissionConfig::default(),
            timeouts: None,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CodexAgentConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_provider_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
    #[serde(default)]
    pub permission_config: CodexPermissionConfig,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeouts: Option<crate::provider_profiles::types::AgentTimeouts>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ClaudeCodeAgentConfigUpdate {
    pub executable_mode: Option<String>,
    pub resume_sessions: Option<bool>,
    pub default_provider_id: Option<String>,
    pub default_model: Option<String>,
    pub permission_config: Option<ClaudePermissionConfig>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CodexAgentConfigUpdate {
    pub default_provider_id: Option<String>,
    pub default_model: Option<String>,
    pub permission_config: Option<CodexPermissionConfig>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct OpenCodeAgentConfigUpdate {
    pub default_provider_id: Option<String>,
    pub default_model: Option<String>,
    pub permission_config: Option<OpenCodePermissionConfig>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PiAgentConfigUpdate {
    pub default_provider_id: Option<String>,
    pub default_model: Option<String>,
    pub permission_config: Option<PiPermissionConfig>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct OpenCodePermissionConfig {
    #[serde(default, rename = "autoApprovePermissions")]
    pub auto_approve_permissions: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct OpenCodeAgentConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_provider_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
    #[serde(default)]
    pub permission_config: OpenCodePermissionConfig,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeouts: Option<crate::provider_profiles::types::AgentTimeouts>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AgentConfigs {
    #[serde(default)]
    pub claude_code: ClaudeCodeAgentConfig,
    #[serde(default)]
    pub codex: CodexAgentConfig,
    #[serde(default)]
    pub gemini_cli: std::collections::HashMap<String, String>,
    #[serde(default)]
    pub opencode: OpenCodeAgentConfig,
    #[serde(default)]
    pub pi: PiAgentConfig,
}

impl AgentConfigs {
    /// 该 agent kind 的默认权限快照（来自「智能体运行时」设置），序列化成
    /// 会话 `permission_config` 列存的那份 JSON。
    ///
    /// 与前端 `serializePermissionConfig` 同形：带 `kind` 判别字段，各 kind 的
    /// 档位字段名一致。用于「新对话」之外的会话创建路径（如看板任务），
    /// 否则它们会以空配置落库、运行时不带 `permissionConfig`，
    /// opencode 的「自动接受权限」等设置便不生效。
    ///
    /// 返回 `None` 表示该 kind 没有权限快照（gemini_cli），保持空配置。
    pub fn default_permission_config_json(&self, kind: AgentKind) -> Option<String> {
        let value = match kind {
            AgentKind::Opencode => serde_json::json!({
                "kind": "opencode",
                "autoApprovePermissions": self.opencode.permission_config.auto_approve_permissions,
            }),
            AgentKind::Codex => serde_json::json!({
                "kind": "codex",
                "workflowMode": self.codex.permission_config.workflow_mode,
                "networkAccessEnabled": self.codex.permission_config.network_access_enabled,
            }),
            AgentKind::ClaudeCode => serde_json::json!({
                "kind": "claude_code",
                "permissionMode": self.claude_code.permission_config.permission_mode,
            }),
            AgentKind::Pi => serde_json::json!({
                "kind": "pi",
                "executionMode": self
                    .pi
                    .permission_config
                    .clone()
                    .unwrap_or_default()
                    .execution_mode,
            }),
            AgentKind::GeminiCli => return None,
        };
        serde_json::to_string(&value).ok()
    }
}

/// pi 默认审批档位（经临时扩展的 tool_call 拦截实现）；plan 档对 pi 不适用。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PiPermissionConfig {
    #[serde(
        default = "default_pi_execution_mode",
        rename = "executionMode",
        alias = "execution_mode"
    )]
    pub execution_mode: String,
}

impl Default for PiPermissionConfig {
    fn default() -> Self {
        Self {
            execution_mode: default_pi_execution_mode(),
        }
    }
}

fn default_pi_execution_mode() -> String {
    "confirm_before_edit".to_string()
}

/// pi 智能体配置：默认模型/供应商、默认审批档位与会话超时。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct PiAgentConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_provider_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_config: Option<PiPermissionConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeouts: Option<crate::provider_profiles::types::AgentTimeouts>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AttachmentEnrichmentConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub api_key: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub api_key_configured: bool,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
}

impl Default for AttachmentEnrichmentConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            api_key: String::new(),
            api_key_configured: false,
            base_url: "https://open.bigmodel.cn/api/paas/v4".to_string(),
            model: String::new(),
            provider_id: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppConfig {
    /// CodeMUX-owned model providers (ADR 0005).
    #[serde(default)]
    pub model_providers: Vec<crate::model_providers::ModelProvider>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_provider_id: Option<String>,
    /// Legacy field retained only so old config.json can deserialize; cleared on load (no migration).
    #[serde(default, skip_serializing)]
    pub agent_profile_registry: crate::provider_profiles::AgentProfileRegistry,
    /// 仅存在于内存中，表示当前档案注册表由旧版供应商配置临时派生。
    #[serde(skip)]
    pub profile_registry_is_derived: bool,
    /// 仅存在于内存中，用于阻止无效的持久档案被无关设置覆盖。
    #[serde(skip)]
    pub profile_registry_validation_error: Option<String>,
    /// Legacy unified providers; cleared on load (no migration).
    #[serde(default, skip_serializing)]
    pub providers: Vec<Provider>,
    #[serde(default)]
    pub agent_defaults: AgentDefaults,
    #[serde(default)]
    pub agent_configs: AgentConfigs,
    #[serde(default = "default_false")]
    pub compact_ai_output: bool,
    /// 设置页「调试日志」开关:daemon debug 日志 + sidecar 逐条消息日志。
    #[serde(default)]
    pub debug_logging: bool,
    /// 设置页「开发者模式」开关(关于页):目前控制调试入口的可见性。
    #[serde(default)]
    pub developer_mode: bool,
    #[serde(default = "default_immediate_run_mode")]
    pub immediate_run_mode: String,
    #[serde(default = "default_open_target")]
    pub default_open_target: String,
    #[serde(default)]
    pub notifications: NotificationSettings,
    #[serde(default)]
    pub git: GitSettingsConfig,
    /// User keyboard shortcut overrides (ADR 0013): shortcut id → opaque keybinding
    /// string. Values are never validated or normalized by the daemon; `None` means the
    /// shortcut is explicitly unbound.
    #[serde(default)]
    pub keybindings: std::collections::HashMap<String, Option<String>>,
    pub theme: Theme,
    #[serde(default)]
    pub attachment_enrichment: AttachmentEnrichmentConfig,
    #[serde(default)]
    pub companion: CompanionConfig,
    #[serde(default)]
    pub browser: BrowserControlConfig,
    #[serde(default)]
    pub computer_use: ComputerUseConfig,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum Theme {
    Light,
    Dark,
    System,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            model_providers: Vec::new(),
            active_provider_id: None,
            agent_profile_registry: crate::provider_profiles::AgentProfileRegistry::default(),
            profile_registry_is_derived: false,
            profile_registry_validation_error: None,
            providers: Vec::new(),
            agent_defaults: AgentDefaults::default(),
            agent_configs: AgentConfigs::default(),
            compact_ai_output: false,
            debug_logging: false,
            immediate_run_mode: default_immediate_run_mode(),
            developer_mode: false,
            default_open_target: default_open_target(),
            notifications: NotificationSettings::default(),
            git: GitSettingsConfig::default(),
            keybindings: std::collections::HashMap::new(),
            theme: Theme::System,
            attachment_enrichment: AttachmentEnrichmentConfig::default(),
            companion: CompanionConfig::default(),
            browser: BrowserControlConfig::default(),
            computer_use: ComputerUseConfig::default(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{AgentKind, AppConfig};

    #[test]
    fn old_config_json_deserializes_with_agent_defaults() {
        let raw = serde_json::json!({
            "providers": [],
            "active_provider_id": null,
            "theme": "System"
        });

        let config: AppConfig = serde_json::from_value(raw).unwrap();

        assert_eq!(
            config.agent_defaults.default_agent_kind,
            AgentKind::ClaudeCode
        );
        assert_eq!(config.agent_configs.claude_code.executable_mode, "auto");
        assert!(config.agent_configs.claude_code.resume_sessions);
        assert!(!config.compact_ai_output);
        assert!(!config.debug_logging);
        assert_eq!(config.immediate_run_mode, "steer");
        assert!(!config.developer_mode);
    }

    #[test]
    fn old_config_json_deserializes_with_notification_defaults() {
        let raw = serde_json::json!({
            "providers": [],
            "active_provider_id": null,
            "theme": "System"
        });

        let config: AppConfig = serde_json::from_value(raw).unwrap();

        assert!(config.notifications.system_enabled);
        assert!(!config.notifications.sound_enabled);
        assert_eq!(config.notifications.sound, "ding");
    }

    #[test]
    fn old_config_json_deserializes_with_default_open_target() {
        let raw = serde_json::json!({
            "providers": [],
            "active_provider_id": null,
            "theme": "System"
        });

        let config: AppConfig = serde_json::from_value(raw).unwrap();

        assert_eq!(config.default_open_target, "file_explorer");
    }

    #[test]
    fn keybindings_round_trip_and_keep_explicit_unbind() {
        let raw = serde_json::json!({
            "providers": [],
            "active_provider_id": null,
            "theme": "System",
            "keybindings": { "openSearch": null, "newSession": "Mod+Alt+N" }
        });

        let config: AppConfig = serde_json::from_value(raw).unwrap();

        // null 是「显式解绑」，必须原样存活，不能被折叠成缺键（ADR 0013 决策 4）
        assert!(matches!(config.keybindings.get("openSearch"), Some(None)));
        assert_eq!(
            config.keybindings.get("newSession").cloned().flatten(),
            Some("Mod+Alt+N".to_string())
        );

        let round_tripped: AppConfig =
            serde_json::from_value(serde_json::to_value(&config).unwrap()).unwrap();
        assert!(matches!(
            round_tripped.keybindings.get("openSearch"),
            Some(None)
        ));
        assert_eq!(round_tripped.keybindings.len(), 2);
    }

    #[test]
    fn old_config_json_deserializes_with_empty_keybindings() {
        let raw = serde_json::json!({
            "providers": [],
            "active_provider_id": null,
            "theme": "System"
        });

        let config: AppConfig = serde_json::from_value(raw).unwrap();

        assert!(config.keybindings.is_empty());
    }

    #[test]
    fn old_config_json_deserializes_with_git_defaults() {
        let raw = serde_json::json!({
            "providers": [],
            "active_provider_id": null,
            "theme": "System"
        });

        let config: AppConfig = serde_json::from_value(raw).unwrap();

        assert_eq!(config.git.commit_instructions, "");
        assert_eq!(config.git.pull_request_instructions, "");
        assert_eq!(config.git.provider_id, None);
        assert_eq!(config.git.model, "");
    }

    #[test]
    fn old_config_json_deserializes_with_browser_control_defaults() {
        let raw = serde_json::json!({
            "providers": [],
            "active_provider_id": null,
            "theme": "System"
        });

        let config: AppConfig = serde_json::from_value(raw).unwrap();

        assert!(!config.browser.enabled);
        assert!(!config.browser.ignore_certificate_errors);
    }

    #[test]
    fn old_provider_json_deserializes_without_models() {
        let raw = serde_json::json!({
            "providers": [{
                "id": "provider-1",
                "name": "Provider",
                "api_key": "key",
                "anthropic_base_url": "https://api.anthropic.com",
                "openai_base_url": "https://api.openai.com/v1",
                "default_model": "claude-sonnet-4-20250514"
            }],
            "active_provider_id": "provider-1",
            "theme": "System"
        });

        let config: AppConfig = serde_json::from_value(raw).unwrap();

        assert_eq!(config.providers[0].models, Vec::<String>::new());
        assert!(AppConfig::default().providers.is_empty());
    }

    #[test]
    fn default_permission_config_json_mirrors_frontend_snapshot() {
        let mut config = AppConfig::default();
        config
            .agent_configs
            .opencode
            .permission_config
            .auto_approve_permissions = true;

        let opencode: serde_json::Value = serde_json::from_str(
            &config
                .agent_configs
                .default_permission_config_json(AgentKind::Opencode)
                .unwrap(),
        )
        .unwrap();
        assert_eq!(opencode["kind"], "opencode");
        assert_eq!(opencode["autoApprovePermissions"], true);

        let claude: serde_json::Value = serde_json::from_str(
            &config
                .agent_configs
                .default_permission_config_json(AgentKind::ClaudeCode)
                .unwrap(),
        )
        .unwrap();
        assert_eq!(claude["kind"], "claude_code");
        assert_eq!(claude["permissionMode"], "default");

        let pi: serde_json::Value = serde_json::from_str(
            &config
                .agent_configs
                .default_permission_config_json(AgentKind::Pi)
                .unwrap(),
        )
        .unwrap();
        assert_eq!(pi["kind"], "pi");
        assert_eq!(pi["executionMode"], "confirm_before_edit");

        assert_eq!(
            config
                .agent_configs
                .default_permission_config_json(AgentKind::GeminiCli),
            None
        );
    }
}
