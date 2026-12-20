use std::collections::HashMap;
use std::collections::HashSet;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use chrono::{DateTime, Utc};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::str::FromStr;

use crate::agent::claude_subagent_history::load_claude_session_subagent_history;
use crate::agent::codex_subagent_history::load_codex_session_subagent_history;
use crate::agent::commands::{
    convert_codex_history_values_to_events, home_dir, should_include_claude_history_event,
};
use crate::agent::history_events::normalize_history_events;
use crate::agent::opencode_history;
use crate::agent::opencode_subagent_history::load_opencode_session_subagent_history;
use crate::agent::pi_history::{convert_pi_history_values_to_events, pi_native_sessions_root};
use crate::config::types::AgentKind;
use crate::db::operations;

const MAX_SOURCE_BYTES: u64 = 100 * 1024 * 1024;
const MAX_EVENTS: usize = 100_000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportCandidate {
    pub key: String,
    pub agent_kind: AgentKind,
    pub agent_session_id: String,
    pub title: String,
    pub cwd: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub source_locator: String,
    pub source_fingerprint: String,
    pub event_count: usize,
    pub already_imported: bool,
    pub warnings: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportSessionsRequest {
    pub candidate_keys: Vec<String>,
    pub project_id: Option<String>,
    pub refresh_existing: bool,
    pub agent_kind: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportSessionsResult {
    pub sessions: Vec<operations::Session>,
    pub imported_count: usize,
    pub refreshed_count: usize,
    pub skipped_keys: Vec<String>,
    pub errors: Vec<String>,
}

#[derive(Debug, Clone)]
struct DiscoveredSnapshot {
    candidate: ImportCandidate,
    source_modified_at: String,
    events: Vec<Value>,
}

pub async fn discover_importable_sessions_for_companion(
    state: &crate::AppState,
    agent_kind: Option<String>,
) -> Result<Vec<ImportCandidate>, String> {
    let home = home_dir()?;
    let agent_kind = parse_agent_kind_filter(agent_kind)?;
    let managed_pi_root = managed_pi_sessions_root(state);
    let discovered = tokio::task::spawn_blocking(move || {
        discover_all(&home, managed_pi_root.as_deref(), agent_kind)
    })
    .await
    .map_err(|error| format!("扫描外部会话失败: {}", error))??;
    let db = state.db.lock().unwrap();

    Ok(discovered
        .into_iter()
        .filter_map(|snapshot| {
            let already_imported = operations::get_imported_source(
                &db,
                snapshot.candidate.agent_kind,
                &snapshot.candidate.agent_session_id,
            )
            .ok()
            .flatten()
            .is_some();
            // 已被某个 CodeMUX 会话映射（原生在用）且不是导入来源的候选，
            // 导入必然触发"原生会话冲突"，直接跳过不展示。
            if !already_imported
                && operations::agent_session_mapping_exists_for_native(
                    &db,
                    snapshot.candidate.agent_kind,
                    &snapshot.candidate.agent_session_id,
                )
                .unwrap_or(false)
            {
                return None;
            }
            Some(ImportCandidate {
                already_imported,
                ..snapshot.candidate
            })
        })
        .collect())
}

pub fn import_sessions_for_companion(
    state: &crate::AppState,
    request: ImportSessionsRequest,
) -> Result<ImportSessionsResult, String> {
    let home = home_dir()?;
    let agent_kind = parse_agent_kind_filter(request.agent_kind.clone())?;
    let managed_pi_root = managed_pi_sessions_root(state);
    let mut discovered = discover_all(&home, managed_pi_root.as_deref(), agent_kind)?;
    let selected_keys: HashSet<String> = request.candidate_keys.iter().cloned().collect();
    let hydration_errors =
        hydrate_selected_opencode_snapshots(&mut discovered, &home, &selected_keys);
    let by_key: HashMap<String, DiscoveredSnapshot> = discovered
        .into_iter()
        .map(|snapshot| (snapshot.candidate.key.clone(), snapshot))
        .collect();

    let mut db = state.db.lock().unwrap();
    let mut result = ImportSessionsResult {
        sessions: Vec::new(),
        imported_count: 0,
        refreshed_count: 0,
        skipped_keys: Vec::new(),
        errors: Vec::new(),
    };

    for key in request.candidate_keys {
        let Some(snapshot) = by_key.get(&key) else {
            result.skipped_keys.push(key);
            continue;
        };
        if let Some(error) = hydration_errors.get(&key) {
            result.errors.push(format!("{}: {}", key, error));
            result.skipped_keys.push(key);
            continue;
        }

        let was_imported = operations::get_imported_source(
            &db,
            snapshot.candidate.agent_kind,
            &snapshot.candidate.agent_session_id,
        )
        .map_err(|error| error.to_string())?
        .is_some();
        let imported = operations::ImportedSessionSnapshot {
            agent_kind: snapshot.candidate.agent_kind,
            agent_session_id: snapshot.candidate.agent_session_id.clone(),
            title: snapshot.candidate.title.clone(),
            created_at: snapshot.candidate.created_at.clone(),
            updated_at: snapshot.candidate.updated_at.clone(),
            project_id: request.project_id.clone(),
            source_locator: snapshot.candidate.source_locator.clone(),
            source_fingerprint: snapshot.candidate.source_fingerprint.clone(),
            source_modified_at: Some(snapshot.source_modified_at.clone()),
            cwd: snapshot.candidate.cwd.clone(),
            events: snapshot.events.clone(),
        };

        match operations::import_session_snapshot(&mut db, &imported, request.refresh_existing) {
            Ok((session, changed)) => {
                if changed {
                    if was_imported {
                        result.refreshed_count += 1;
                    } else {
                        result.imported_count += 1;
                    }
                }
                result.sessions.push(session);
            }
            Err(error) => result.errors.push(format!("{}: {}", key, error)),
        }
    }

    Ok(result)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResyncSessionFromNativeResult {
    pub event_count: usize,
}

pub async fn resync_session_from_native_impl(
    state: std::sync::Arc<crate::AppState>,
    app_session_id: String,
) -> Result<ResyncSessionFromNativeResult, String> {
    let session = {
        let db = state.db.lock().unwrap();
        operations::get_session(&db, &app_session_id).map_err(|error| error.to_string())?
    };
    let Some(session) = session else {
        return Err(format!("Session not found: {}", app_session_id));
    };

    let agent_kind = session.agent_kind;
    let has_mapping = {
        let db = state.db.lock().unwrap();
        has_native_mapping(&db, &app_session_id, agent_kind)?
    };

    if !can_resync_session_from_native(&session, has_mapping) {
        return Err("此会话无法从 CLI 同步历史：需要已关联的原生会话且不能为只读".to_string());
    }

    let native_events =
        load_native_session_events(state.clone(), &app_session_id, agent_kind).await?;
    if native_events.is_empty() {
        return Err("未在 CLI 历史文件中找到可同步的消息".to_string());
    }

    {
        let mut db = state.db.lock().unwrap();
        operations::replace_session_timeline(&mut db, &app_session_id, &native_events)
            .map_err(|error| error.to_string())?;
        if let Err(error) = backfill_subagent_history(&mut db, &app_session_id, agent_kind) {
            log::warn!(
                target: "agent",
                "Failed to backfill subagent history for app_session_id={}: {}",
                app_session_id,
                error
            );
        }
        let updated_at = Utc::now().to_rfc3339();
        db.execute(
            "UPDATE sessions SET updated_at = ?1 WHERE id = ?2",
            rusqlite::params![updated_at, app_session_id],
        )
        .map_err(|error| error.to_string())?;
    }

    Ok(ResyncSessionFromNativeResult {
        event_count: native_events.len(),
    })
}

pub async fn resync_session_from_native_for_companion(
    daemon: &crate::daemon::DaemonState,
    app_session_id: String,
) -> Result<ResyncSessionFromNativeResult, String> {
    let state = daemon.app.clone();
    let result = resync_session_from_native_impl(state.clone(), app_session_id.clone()).await?;
    // `replace_session_timeline` 把时间线从 0 重新编号:必须通知订阅方回退去重水位线,
    // 否则重建后的每一帧(含回合终止帧)都会被客户端按旧水位线丢掉,回合永远无法收尾。
    let sequence_max = {
        let db = state.db.lock().unwrap();
        operations::session_timeline_max_sequence(&db, &app_session_id).unwrap_or(-1)
    };
    crate::companion::events::broadcast_timeline_reset(
        &daemon.companion,
        &app_session_id,
        sequence_max,
    );
    Ok(result)
}

pub(crate) fn can_resync_session_from_native(
    session: &operations::Session,
    has_mapping: bool,
) -> bool {
    !session.is_read_only && has_mapping && !matches!(session.agent_kind, AgentKind::GeminiCli)
}

fn has_native_mapping(
    conn: &Connection,
    app_session_id: &str,
    agent_kind: AgentKind,
) -> Result<bool, String> {
    operations::get_agent_session_mapping(conn, app_session_id, agent_kind)
        .map_err(|error| error.to_string())
        .map(|mapping| mapping.is_some())
}

/// Rebuild the persisted session timeline from the provider's on-disk history
/// after a conversation rewind truncates native JSONL.
pub(crate) async fn reload_session_timeline_from_native(
    state: std::sync::Arc<crate::AppState>,
    companion_state: &std::sync::Arc<crate::companion::CompanionState>,
    app_session_id: &str,
    agent_kind: AgentKind,
) -> Result<(), String> {
    let native_events =
        load_native_session_events(state.clone(), app_session_id, agent_kind).await?;
    let mut db = state.db.lock().unwrap();
    if native_events.is_empty() {
        operations::clear_session_timeline(&db, app_session_id)
            .map_err(|error| error.to_string())?;
    } else {
        operations::replace_session_timeline(&mut db, app_session_id, &native_events)
            .map_err(|error| error.to_string())?;
    }
    // 重建(或清空)后的序号空间从头开始:通知订阅方回退去重水位线,否则回退之后
    // 这个会话的每一帧都会被客户端按旧水位线丢掉,回合永远无法收尾。
    let sequence_max = operations::session_timeline_max_sequence(&db, app_session_id).unwrap_or(-1);
    drop(db);
    crate::companion::events::broadcast_timeline_reset(
        companion_state,
        app_session_id,
        sequence_max,
    );
    Ok(())
}

/// One-time repair for timelines persisted before the daemon single-owner
/// migration: live capture stored every streaming delta as its own snapshot row
/// and a double-persist hook wrote each event twice. Affected sessions are
/// rebuilt from their native provider history when a mapping exists; anything
/// else is left to the load-time event_id dedupe. Guarded by
/// `PRAGMA user_version` so the scan and rebuilds run at most once.
pub async fn cleanup_legacy_timeline_artifacts(daemon: &crate::daemon::DaemonState) {
    let state = &daemon.app;
    let done: i64 = {
        let db = state.db.lock().expect("db mutex poisoned");
        db.query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap_or(0)
    };
    if done >= 1 {
        return;
    }

    let affected = {
        let db = state.db.lock().expect("db mutex poisoned");
        operations::sessions_with_legacy_timeline_artifacts(&db)
    };
    let affected = match affected {
        Ok(affected) => affected,
        Err(error) => {
            log::warn!(
                target: "agent",
                "Legacy timeline cleanup skipped: failed to scan snapshots: {}",
                error
            );
            return;
        }
    };
    log::info!(
        target: "agent",
        "Legacy timeline cleanup: {} session(s) flagged for rebuild",
        affected.len()
    );

    for session_id in affected {
        let session = {
            let db = state.db.lock().expect("db mutex poisoned");
            operations::get_session(&db, &session_id).ok().flatten()
        };
        let Some(session) = session else {
            continue;
        };
        if session.is_read_only {
            continue;
        }
        let has_mapping = {
            let db = state.db.lock().expect("db mutex poisoned");
            has_native_mapping(&db, &session_id, session.agent_kind).unwrap_or(false)
        };
        if !has_mapping {
            log::warn!(
                target: "agent",
                "Legacy timeline cleanup: no native mapping for app_session_id={}, leaving snapshot as-is",
                session_id
            );
            continue;
        }
        match load_native_session_events(state.clone(), &session_id, session.agent_kind).await {
            Ok(native_events) if !native_events.is_empty() => {
                let mut db = state.db.lock().expect("db mutex poisoned");
                match operations::replace_session_timeline(&mut db, &session_id, &native_events) {
                    Ok(()) => log::info!(
                        target: "agent",
                        "Legacy timeline cleanup: rebuilt app_session_id={} from native history ({} events)",
                        session_id,
                        native_events.len()
                    ),
                    Err(error) => log::warn!(
                        target: "agent",
                        "Legacy timeline cleanup: failed to replace timeline for app_session_id={}: {}",
                        session_id,
                        error
                    ),
                }
            }
            Ok(_) => log::warn!(
                target: "agent",
                "Legacy timeline cleanup: native history unavailable for app_session_id={}, leaving snapshot as-is",
                session_id
            ),
            Err(error) => log::warn!(
                target: "agent",
                "Legacy timeline cleanup: failed to load native history for app_session_id={}: {}",
                session_id,
                error
            ),
        }
    }

    let db = state.db.lock().expect("db mutex poisoned");
    let _ = db.execute("PRAGMA user_version = 1", []);
}

async fn load_native_session_events(
    state: std::sync::Arc<crate::AppState>,
    app_session_id: &str,
    agent_kind: AgentKind,
) -> Result<Vec<Value>, String> {
    match agent_kind {
        AgentKind::ClaudeCode => {
            crate::agent::commands::load_claude_session_events_impl(
                &state,
                app_session_id.to_string(),
            )
            .await
        }
        AgentKind::Codex => {
            crate::agent::commands::load_codex_session_events_impl(
                &state,
                app_session_id.to_string(),
            )
            .await
        }
        AgentKind::Opencode => {
            crate::agent::commands::load_opencode_session_events_impl(
                &state,
                app_session_id.to_string(),
            )
            .await
        }
        AgentKind::Pi => {
            super::pi_history::load_pi_session_events_internal(state.clone(), app_session_id).await
        }
        AgentKind::GeminiCli => Ok(Vec::new()),
    }
}

/// Backfill subagent descriptors and timelines from the Claude CLI's on-disk
/// `subagents/` transcripts after a native history (re)sync. Descriptors that
/// already exist (live sidecar captures) are left untouched. `conn` is the
/// app database connection, already locked by the caller.
fn backfill_claude_subagent_history(
    conn: &mut Connection,
    app_session_id: &str,
) -> Result<usize, String> {
    let claude_session_id =
        operations::get_agent_session_mapping(conn, app_session_id, AgentKind::ClaudeCode)
            .map_err(|error| error.to_string())?
            .map(|record| record.agent_session_id);
    let Some(claude_session_id) = claude_session_id else {
        return Ok(0);
    };
    let claude_dir = home_dir()?.join(".claude");
    let entries =
        load_claude_session_subagent_history(&claude_dir, &claude_session_id, app_session_id);
    if entries.is_empty() {
        return Ok(0);
    }

    let existing_ids: std::collections::HashSet<String> =
        operations::list_session_subagents(conn, app_session_id)
            .map_err(|error| error.to_string())?
            .into_iter()
            .map(|record| record.subagent_id)
            .collect();

    let mut restored = 0usize;
    let mut repaired = 0usize;
    for entry in entries {
        if existing_ids.contains(&entry.subagent_id) {
            let existing_events =
                operations::load_session_subagent_events(conn, app_session_id, &entry.subagent_id)
                    .map_err(|error| error.to_string())?;
            if !live_capture_missing_tool_args(&existing_events, &entry.timeline) {
                continue;
            }
            operations::replace_session_subagent_timeline(
                conn,
                app_session_id,
                &entry.subagent_id,
                &entry.timeline,
            )
            .map_err(|e| e.to_string())?;
            repaired += 1;
            continue;
        }
        operations::upsert_session_subagent(conn, &entry.upsert).map_err(|e| e.to_string())?;
        for event in &entry.timeline {
            operations::append_session_subagent_event(conn, event).map_err(|e| e.to_string())?;
        }
        restored += 1;
    }
    if restored > 0 {
        log::info!(
            target: "agent",
            "Restored {} subagent tracks from Claude CLI history for app_session_id={}",
            restored,
            app_session_id
        );
    }
    if repaired > 0 {
        log::info!(
            target: "agent",
            "Repaired {} lossy subagent timelines from Claude CLI history for app_session_id={}",
            repaired,
            app_session_id
        );
    }
    Ok(restored + repaired)
}

/// Backfill subagent descriptors and timelines from the provider CLI's on-disk
/// storage after a native history (re)sync. Existing descriptors (live sidecar
/// captures) are always left untouched.
fn backfill_subagent_history(
    conn: &mut Connection,
    app_session_id: &str,
    agent_kind: AgentKind,
) -> Result<usize, String> {
    match agent_kind {
        AgentKind::ClaudeCode => backfill_claude_subagent_history(conn, app_session_id),
        AgentKind::Codex => backfill_codex_subagent_history(conn, app_session_id),
        AgentKind::Opencode => backfill_opencode_subagent_history(conn, app_session_id),
        AgentKind::Pi => Ok(0),
        AgentKind::GeminiCli => Ok(0),
    }
}

/// Backfill subagent descriptors and timelines from Codex's on-disk rollout
/// files. Each collab child thread has its own rollout; the parent rollout's
/// successful `spawn_agent` output (`{"agent_id", "nickname"}`) binds the
/// parent-side `call_id` — the canonical subagent id — to the child rollout.
fn backfill_codex_subagent_history(
    conn: &mut Connection,
    app_session_id: &str,
) -> Result<usize, String> {
    let codex_session_id =
        operations::get_agent_session_mapping(conn, app_session_id, AgentKind::Codex)
            .map_err(|error| error.to_string())?
            .map(|record| record.agent_session_id);
    let Some(codex_session_id) = codex_session_id else {
        return Ok(0);
    };
    let entries =
        load_codex_session_subagent_history(&home_dir()?, &codex_session_id, app_session_id);
    if entries.is_empty() {
        return Ok(0);
    }

    let existing_ids: std::collections::HashSet<String> =
        operations::list_session_subagents(conn, app_session_id)
            .map_err(|error| error.to_string())?
            .into_iter()
            .map(|record| record.subagent_id)
            .collect();

    let mut restored = 0usize;
    let mut repaired = 0usize;
    for entry in entries {
        if existing_ids.contains(&entry.subagent_id) {
            let existing_events =
                operations::load_session_subagent_events(conn, app_session_id, &entry.subagent_id)
                    .map_err(|error| error.to_string())?;
            if !live_capture_missing_tool_args(&existing_events, &entry.timeline) {
                continue;
            }
            operations::replace_session_subagent_timeline(
                conn,
                app_session_id,
                &entry.subagent_id,
                &entry.timeline,
            )
            .map_err(|e| e.to_string())?;
            repaired += 1;
            continue;
        }
        operations::upsert_session_subagent(conn, &entry.upsert).map_err(|e| e.to_string())?;
        for event in &entry.timeline {
            operations::append_session_subagent_event(conn, event).map_err(|e| e.to_string())?;
        }
        restored += 1;
    }
    if restored > 0 {
        log::info!(
            target: "agent",
            "Restored {} subagent tracks from Codex rollout history for app_session_id={}",
            restored,
            app_session_id
        );
    }
    if repaired > 0 {
        log::info!(
            target: "agent",
            "Repaired {} lossy subagent timelines from Codex rollout history for app_session_id={}",
            repaired,
            app_session_id
        );
    }
    Ok(restored + repaired)
}

/// Backfill subagent descriptors and timelines from OpenCode's on-disk
/// SQLite storage. Child sessions (`session.parent_id`) become subagent
/// tracks; the parent Task tool part's `callID` is the canonical id.
fn backfill_opencode_subagent_history(
    conn: &mut Connection,
    app_session_id: &str,
) -> Result<usize, String> {
    let opencode_session_id =
        operations::get_agent_session_mapping(conn, app_session_id, AgentKind::Opencode)
            .map_err(|error| error.to_string())?
            .map(|record| record.agent_session_id);
    let Some(opencode_session_id) = opencode_session_id else {
        return Ok(0);
    };
    let Some(db_path) = opencode_history::find_opencode_database(&home_dir()?) else {
        return Ok(0);
    };
    let connection =
        rusqlite::Connection::open_with_flags(db_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|error| format!("Failed to open OpenCode database: {}", error))?;
    let entries =
        load_opencode_session_subagent_history(&connection, &opencode_session_id, app_session_id);
    drop(connection);
    if entries.is_empty() {
        return Ok(0);
    }

    let existing_ids: std::collections::HashSet<String> =
        operations::list_session_subagents(conn, app_session_id)
            .map_err(|error| error.to_string())?
            .into_iter()
            .map(|record| record.subagent_id)
            .collect();

    let mut restored = 0usize;
    let mut repaired = 0usize;
    for entry in entries {
        if existing_ids.contains(&entry.subagent_id) {
            // Live captures normally win. Exception: a lossy capture (older
            // sidecar builds dropped the refreshed tool_started, so tool
            // arguments are missing) is repaired from the disk timeline,
            // which always carries final complete parts.
            let existing_events =
                operations::load_session_subagent_events(conn, app_session_id, &entry.subagent_id)
                    .map_err(|error| error.to_string())?;
            if !live_capture_missing_tool_args(&existing_events, &entry.timeline) {
                continue;
            }
            operations::replace_session_subagent_timeline(
                conn,
                app_session_id,
                &entry.subagent_id,
                &entry.timeline,
            )
            .map_err(|e| e.to_string())?;
            repaired += 1;
            continue;
        }
        operations::upsert_session_subagent(conn, &entry.upsert).map_err(|e| e.to_string())?;
        for event in &entry.timeline {
            operations::append_session_subagent_event(conn, event).map_err(|e| e.to_string())?;
        }
        restored += 1;
    }
    if restored > 0 {
        log::info!(
            target: "agent",
            "Restored {} subagent tracks from OpenCode history for app_session_id={}",
            restored,
            app_session_id
        );
    }
    if repaired > 0 {
        log::info!(
            target: "agent",
            "Repaired {} lossy subagent timelines from OpenCode history for app_session_id={}",
            repaired,
            app_session_id
        );
    }
    Ok(restored)
}

/// True when the disk timeline carries content that the persisted
/// (live-captured) timeline lacks — the signature of a lossy capture made by
/// an older sidecar (missing refreshed tool arguments, or assistant text parts
/// dropped by the per-message snapshot dedupe). Healthy captures keep winning.
fn live_capture_missing_tool_args(existing_events: &[Value], restored_timeline: &[Value]) -> bool {
    let has_complete_args = |event: &Value| {
        event.get("type").and_then(Value::as_str) == Some("tool_started")
            && event
                .get("input")
                .and_then(Value::as_object)
                .is_some_and(|input| !input.is_empty())
    };
    let disk_tool_starts = restored_timeline
        .iter()
        .filter_map(|envelope| envelope.get("event"))
        .filter(|event| has_complete_args(event));
    for disk_event in disk_tool_starts {
        let tool_use_id = disk_event.get("tool_use_id").and_then(Value::as_str);
        let captured = existing_events.iter().any(|event| {
            has_complete_args(event)
                && event.get("tool_use_id").and_then(Value::as_str) == tool_use_id
        });
        if !captured {
            return true;
        }
    }

    // Assistant text blocks: any disk text missing from the captured
    // assistant_message envelopes means text parts were dropped.
    let captured_texts: std::collections::HashSet<String> = existing_events
        .iter()
        .filter(|event| event.get("type").and_then(Value::as_str) == Some("assistant_message"))
        .flat_map(|event| {
            event
                .get("content")
                .and_then(Value::as_array)
                .map(|blocks| blocks.as_slice())
                .unwrap_or(&[])
                .to_vec()
        })
        .filter_map(|block| {
            block
                .get("text")
                .and_then(Value::as_str)
                .map(|text| text.trim().to_owned())
        })
        .filter(|text| !text.is_empty())
        .collect();
    let disk_texts = restored_timeline
        .iter()
        .filter_map(|envelope| envelope.get("event"))
        .filter(|event| event.get("type").and_then(Value::as_str) == Some("assistant_message"))
        .flat_map(|event| {
            event
                .get("content")
                .and_then(Value::as_array)
                .map(|blocks| blocks.as_slice())
                .unwrap_or(&[])
                .to_vec()
        });
    for block in disk_texts {
        if block.get("type").and_then(Value::as_str) != Some("text") {
            continue;
        }
        let Some(text) = block.get("text").and_then(Value::as_str) else {
            continue;
        };
        let text = text.trim();
        if !text.is_empty() && !captured_texts.contains(text) {
            return true;
        }
    }
    false
}

fn parse_agent_kind_filter(value: Option<String>) -> Result<Option<AgentKind>, String> {
    value
        .filter(|value| !value.is_empty() && value != "all")
        .map(|value| AgentKind::from_str(&value).map_err(|error| error.to_string()))
        .transpose()
}

/// CodeMUX 托管 pi 运行时的会话目录（PI_CODING_AGENT_DIR 重定向目标，
/// 见 session_lifecycle 的 piConfigDir）。托管目录里未被任何 CodeMUX 会话
/// 映射的 pi 会话文件（如清理失败的遗留）也应可被导入。
fn managed_pi_sessions_root(state: &crate::AppState) -> Option<PathBuf> {
    state
        .runtime_resolver
        .root()
        .parent()
        .map(|root| root.join("pi-agent").join("sessions"))
}

fn discover_all(
    home: &Path,
    managed_pi_root: Option<&Path>,
    agent_kind: Option<AgentKind>,
) -> Result<Vec<DiscoveredSnapshot>, String> {
    let mut snapshots = Vec::new();
    if agent_kind.is_none() || agent_kind == Some(AgentKind::ClaudeCode) {
        snapshots.extend(discover_claude(home));
    }
    if agent_kind.is_none() || agent_kind == Some(AgentKind::Codex) {
        snapshots.extend(discover_codex(home));
    }
    if agent_kind.is_none() || agent_kind == Some(AgentKind::Opencode) {
        snapshots.extend(discover_opencode(home)?);
    }
    if agent_kind.is_none() || agent_kind == Some(AgentKind::Pi) {
        snapshots.extend(discover_pi(home, managed_pi_root));
    }
    snapshots.sort_by(|left, right| right.candidate.updated_at.cmp(&left.candidate.updated_at));
    Ok(snapshots)
}

fn discover_claude(home: &Path) -> Vec<DiscoveredSnapshot> {
    let root = home.join(".claude").join("projects");
    let mut files = Vec::new();
    collect_jsonl_files(&root, &mut files);
    files
        .into_iter()
        .filter_map(|path| {
            let session_id = path.file_stem()?.to_string_lossy().to_string();
            let (values, malformed) = read_jsonl_values(&path).ok()?;
            let native_title = claude_native_title(&values);
            let raw: Vec<Value> = values
                .into_iter()
                .filter(should_include_claude_history_event)
                .collect();
            let events = normalize_history_events(raw.clone(), &session_id);
            if events.is_empty() {
                return None;
            }
            Some(build_snapshot(
                AgentKind::ClaudeCode,
                session_id,
                path,
                events,
                malformed.then(|| "部分 JSONL 记录无法解析".to_string()),
                native_title,
            ))
        })
        .collect()
}

fn discover_codex(home: &Path) -> Vec<DiscoveredSnapshot> {
    let root = home.join(".codex").join("sessions");
    let mut files = Vec::new();
    collect_jsonl_files(&root, &mut files);
    let index_names = codex_session_index_thread_names(home);
    files
        .into_iter()
        .filter_map(|path| {
            let (raw, malformed) = read_jsonl_values(&path).ok()?;
            let meta = raw
                .iter()
                .find(|value| value.get("type").and_then(Value::as_str) == Some("session_meta"))?;
            let session_id = meta
                .get("payload")
                .and_then(|payload| payload.get("id"))
                .and_then(Value::as_str)?
                .to_string();
            let cwd = meta
                .get("payload")
                .and_then(|payload| payload.get("cwd"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let native_title = index_names
                .get(&session_id)
                .cloned()
                .or_else(|| codex_rollout_thread_name(&raw));
            let mut events = convert_codex_history_values_to_events(&raw, &session_id);
            if let Some(cwd) = cwd {
                for event in &mut events {
                    if let Some(object) = event.as_object_mut() {
                        object.insert("cwd".to_string(), Value::String(cwd.clone()));
                    }
                }
            }
            if events.is_empty() {
                return None;
            }
            Some(build_snapshot(
                AgentKind::Codex,
                session_id,
                path,
                events,
                malformed.then(|| "部分 JSONL 记录无法解析".to_string()),
                native_title,
            ))
        })
        .collect()
}

fn discover_opencode(home: &Path) -> Result<Vec<DiscoveredSnapshot>, String> {
    let Some(path) = opencode_history::find_opencode_database(home) else {
        return Ok(Vec::new());
    };
    let connection = Connection::open_with_flags(&path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|error| format!("Failed to open OpenCode database for discovery: {error}"))?;
    let is_v2 = opencode_history::has_opencode_v2_schema(&connection);
    let metadata_rows = {
        let primary_sql = if is_v2 {
            "SELECT session_id, COUNT(*), MIN(time_created), MAX(time_updated) FROM session_message GROUP BY session_id ORDER BY session_id ASC"
        } else {
            "SELECT session_id, COUNT(*), MIN(time_created), MAX(time_updated) FROM message GROUP BY session_id ORDER BY session_id ASC"
        };
        let fallback_sql = if is_v2 {
            "SELECT session_id, COUNT(*), MIN(time_created), MAX(time_created) FROM session_message GROUP BY session_id ORDER BY session_id ASC"
        } else {
            "SELECT session_id, COUNT(*), MIN(time_created), MAX(time_created) FROM message GROUP BY session_id ORDER BY session_id ASC"
        };
        let mut statement = match connection.prepare(primary_sql) {
            Ok(statement) => statement,
            Err(_) => match connection.prepare(fallback_sql) {
                Ok(statement) => statement,
                Err(error) => {
                    return Err(format!(
                        "Failed to inspect OpenCode message metadata: {error}"
                    ));
                }
            },
        };
        let rows = statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, usize>(1)?,
                    row.get::<_, Option<i64>>(2)?,
                    row.get::<_, Option<i64>>(3)?,
                ))
            })
            .map_err(|error| format!("Failed to read OpenCode message metadata: {error}"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| format!("Failed to read OpenCode message metadata: {error}"))?
    };

    let directories = opencode_session_directories(&connection);
    let titles = opencode_session_titles(&connection);
    let untitled_session_ids: HashSet<String> = metadata_rows
        .iter()
        .filter_map(|(session_id, _, _, _)| {
            let has_native_title = titles
                .get(session_id)
                .map(|title| !is_opencode_placeholder_title(title))
                .unwrap_or(false);
            (!has_native_title).then_some(session_id.clone())
        })
        .collect();
    let fallback_titles = opencode_untitled_session_titles(&connection, &untitled_session_ids);
    Ok(metadata_rows
        .into_iter()
        .map(|(session_id, message_count, created, updated)| {
            let created_at = created
                .map(opencode_history::timestamp_string)
                .unwrap_or_default();
            let updated_at = updated.map(opencode_history::timestamp_string);
            let native_title = titles
                .get(&session_id)
                .map(String::as_str)
                .filter(|title| !is_opencode_placeholder_title(title))
                .map(ToOwned::to_owned)
                .or_else(|| fallback_titles.get(&session_id).cloned());
            let metadata = fs::metadata(&path).ok();
            let modified = metadata
                .as_ref()
                .and_then(|value| value.modified().ok())
                .map(format_system_time)
                .unwrap_or_else(|| Utc::now().to_rfc3339());
            let fingerprint = format!(
                "opencode:{}:{}:{}:{}",
                path.display(),
                message_count,
                created.map_or_else(String::new, |value| value.to_string()),
                updated.map_or_else(String::new, |value| value.to_string()),
            );
            let title = resolve_snapshot_title(
                AgentKind::Opencode,
                native_title.as_deref(),
                &[],
                &session_id,
            );
            DiscoveredSnapshot {
                candidate: ImportCandidate {
                    key: format!("{}:{}", AgentKind::Opencode.as_str(), session_id),
                    agent_kind: AgentKind::Opencode,
                    cwd: directories.get(&session_id).cloned(),
                    title,
                    created_at: if created_at.is_empty() {
                        modified.clone()
                    } else {
                        created_at
                    },
                    updated_at: updated_at.unwrap_or_else(|| modified.clone()),
                    source_locator: path.display().to_string(),
                    source_fingerprint: fingerprint,
                    event_count: message_count,
                    agent_session_id: session_id,
                    already_imported: false,
                    warnings: Vec::new(),
                },
                source_modified_at: modified,
                events: Vec::new(),
            }
        })
        .collect())
}

/// Batch-load title fallbacks for all untitled sessions. This performs one
/// message query and at most one part query, regardless of session count.
fn opencode_untitled_session_titles(
    connection: &Connection,
    session_ids: &HashSet<String>,
) -> HashMap<String, String> {
    if session_ids.is_empty() {
        return HashMap::new();
    }
    let Ok(mut statement) = connection.prepare(
        "SELECT id, session_id, data FROM (
             SELECT id, session_id, data,
                    ROW_NUMBER() OVER (
                        PARTITION BY session_id ORDER BY time_created ASC, id ASC
                    ) AS row_number
             FROM message
             WHERE json_valid(data) AND json_extract(data, '$.role') = 'user'
         ) WHERE row_number = 1",
    ) else {
        return HashMap::new();
    };
    let Ok(rows) = statement.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
        ))
    }) else {
        return HashMap::new();
    };

    let mut titles = HashMap::new();
    let mut message_ids_needing_parts = Vec::new();
    for row in rows.flatten() {
        let (message_id, session_id, data) = row;
        if !session_ids.contains(&session_id) {
            continue;
        }
        let embedded_title = serde_json::from_str::<Value>(&data)
            .ok()
            .and_then(|message| {
                message
                    .get("text")
                    .and_then(Value::as_str)
                    .or_else(|| message.get("content").and_then(Value::as_str))
                    .map(ToOwned::to_owned)
                    .or_else(|| {
                        message
                            .get("content")
                            .and_then(Value::as_array)
                            .and_then(|blocks| blocks.first())
                            .and_then(|block| block.get("text"))
                            .and_then(Value::as_str)
                            .map(ToOwned::to_owned)
                    })
            })
            .map(|text| text.trim().to_string())
            .filter(|text| !text.is_empty());
        if let Some(title) = embedded_title {
            titles.insert(session_id, title);
        } else {
            message_ids_needing_parts.push((session_id, message_id));
        }
    }
    if message_ids_needing_parts.is_empty() {
        return titles;
    }

    // One bounded dynamic OR query avoids per-message part loading. The
    // limits stay below SQLite's default 999 bind-parameter ceiling.
    const BATCH_SIZE: usize = 400;
    for batch in message_ids_needing_parts.chunks(BATCH_SIZE) {
        let filters = std::iter::repeat_n("(session_id = ? AND message_id = ?)", batch.len())
            .collect::<Vec<_>>()
            .join(" OR ");
        let sql = format!(
            "SELECT session_id, json_extract(data, '$.text') \
             FROM part \
             WHERE json_valid(data) \
               AND json_extract(data, '$.type') = 'text' \
               AND ({}) \
             ORDER BY session_id ASC, time_created ASC, id ASC",
            filters
        );
        let Ok(mut statement) = connection.prepare(&sql) else {
            continue;
        };
        let parameters = batch
            .iter()
            .flat_map(|(session_id, message_id)| [session_id.as_str(), message_id.as_str()]);
        let Ok(rows) = statement.query_map(rusqlite::params_from_iter(parameters), |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
        }) else {
            continue;
        };
        for (session_id, text) in rows.flatten() {
            let title = text
                .map(|text| text.trim().to_string())
                .filter(|text| !text.is_empty());
            if let Some(title) = title {
                titles.entry(session_id).or_insert(title);
            }
        }
    }
    titles
}

fn opencode_session_fingerprint(
    connection: &Connection,
    path: &Path,
    session_id: &str,
) -> Result<String, String> {
    let read_metadata = |sql: &str| {
        connection.query_row(sql, rusqlite::params![session_id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, Option<i64>>(1)?,
                row.get::<_, Option<i64>>(2)?,
            ))
        })
    };
    let is_v2 = opencode_history::has_opencode_v2_schema(connection);
    let (message_count, created, updated) = read_metadata(if is_v2 {
        "SELECT COUNT(*), MIN(time_created), MAX(time_updated) FROM session_message WHERE session_id = ?1"
    } else {
        "SELECT COUNT(*), MIN(time_created), MAX(time_updated) FROM message WHERE session_id = ?1"
    })
    .or_else(|_| {
        read_metadata(if is_v2 {
            "SELECT COUNT(*), MIN(time_created), MAX(time_created) FROM session_message WHERE session_id = ?1"
        } else {
            "SELECT COUNT(*), MIN(time_created), MAX(time_created) FROM message WHERE session_id = ?1"
        })
    })
    .map_err(|error| format!("Failed to recheck OpenCode session metadata: {error}"))?;
    Ok(format!(
        "opencode:{}:{}:{}:{}",
        path.display(),
        message_count,
        created.map_or_else(String::new, |value| value.to_string()),
        updated.map_or_else(String::new, |value| value.to_string()),
    ))
}

/// Hydrate only selected OpenCode candidates. Discovery deliberately avoids
/// parsing message/part JSON; import uses this single read-only connection for
/// all selected sessions so an unselected broken or large history is untouched.
fn hydrate_selected_opencode_snapshots(
    snapshots: &mut [DiscoveredSnapshot],
    home: &Path,
    selected_keys: &HashSet<String>,
) -> HashMap<String, String> {
    let selected_opencode_keys: Vec<String> = snapshots
        .iter()
        .filter(|snapshot| {
            snapshot.candidate.agent_kind == AgentKind::Opencode
                && selected_keys.contains(&snapshot.candidate.key)
        })
        .map(|snapshot| snapshot.candidate.key.clone())
        .collect();
    let mut errors: HashMap<String, String> = selected_opencode_keys
        .iter()
        .map(|key| (key.clone(), "OpenCode database is unavailable".to_string()))
        .collect();
    if selected_opencode_keys.is_empty() {
        return errors;
    }
    let Some(path) = opencode_history::find_opencode_database(home) else {
        return errors;
    };
    let Ok(connection) =
        Connection::open_with_flags(&path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
    else {
        return errors;
    };
    for key in &selected_opencode_keys {
        errors.remove(key);
    }
    for snapshot in snapshots.iter_mut() {
        if snapshot.candidate.agent_kind != AgentKind::Opencode
            || !selected_keys.contains(&snapshot.candidate.key)
        {
            continue;
        }
        match opencode_history::load_opencode_events_from_connection(
            &connection,
            &snapshot.candidate.agent_session_id,
        ) {
            Ok(raw) => {
                let mut events =
                    normalize_history_events(raw, &snapshot.candidate.agent_session_id);
                if events.is_empty() {
                    errors.insert(
                        snapshot.candidate.key.clone(),
                        "OpenCode history has no importable events".to_string(),
                    );
                    continue;
                }
                match opencode_session_fingerprint(
                    &connection,
                    &path,
                    &snapshot.candidate.agent_session_id,
                ) {
                    Ok(current_fingerprint)
                        if current_fingerprint == snapshot.candidate.source_fingerprint => {}
                    Ok(_) => {
                        errors.insert(
                            snapshot.candidate.key.clone(),
                            "OpenCode session changed during import; scan again and retry"
                                .to_string(),
                        );
                        continue;
                    }
                    Err(error) => {
                        errors.insert(snapshot.candidate.key.clone(), error);
                        continue;
                    }
                }
                if let Some(directory) = &snapshot.candidate.cwd {
                    for event in &mut events {
                        if let Some(object) = event.as_object_mut() {
                            object.insert("cwd".to_string(), Value::String(directory.clone()));
                        }
                    }
                }
                snapshot.candidate.event_count = events.len();
                snapshot.events = events;
            }
            Err(error) => {
                errors.insert(snapshot.candidate.key.clone(), error);
            }
        }
    }
    errors
}

/// opencode 会话标题映射：session.id -> session.title。查询失败（旧版 schema
/// 无 title 列等）返回空映射，调用方按“无原生标题”继续发现。
fn opencode_session_titles(connection: &Connection) -> HashMap<String, String> {
    let query = if opencode_history::has_opencode_v2_schema(connection) {
        "SELECT id, title FROM session_v2 WHERE title IS NOT NULL"
    } else {
        "SELECT id, title FROM session WHERE title IS NOT NULL"
    };
    let Ok(mut statement) = connection.prepare(query) else {
        return HashMap::new();
    };
    let Ok(rows) = statement.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    }) else {
        return HashMap::new();
    };
    rows.filter_map(Result::ok)
        .filter(|(_, title)| !title.trim().is_empty())
        .collect()
}

/// opencode 项目目录映射：session.id -> session.directory。查询失败（旧版
/// schema 没有 session 表等）返回空映射，调用方按“无 cwd”继续发现。
fn opencode_session_directories(connection: &Connection) -> HashMap<String, String> {
    let query = if opencode_history::has_opencode_v2_schema(connection) {
        "SELECT id, directory FROM session_v2 WHERE directory IS NOT NULL"
    } else {
        "SELECT id, directory FROM session WHERE directory IS NOT NULL"
    };
    let Ok(mut statement) = connection.prepare(query) else {
        return HashMap::new();
    };
    let Ok(rows) = statement.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    }) else {
        return HashMap::new();
    };
    rows.filter_map(Result::ok)
        .filter(|(_, directory)| !directory.trim().is_empty())
        .collect()
}

/// pi 存量会话发现：同时扫描用户原生 pi CLI 的会话目录（`~/.pi/agent/sessions/`
/// 等按 pi 自身规则解析，见 `pi_native_sessions_root`）与 CodeMUX 托管 pi 运行时
/// 的会话目录。严格校验 `type:"session"` 头，非会话 JSONL 直接跳过（宁漏勿错）；
/// 树形会话只取活动分支链（`convert_pi_history_values_to_events` 内处理）。
/// pi 的 native mapping 是会话文件绝对路径（`--session <file>` 恢复语义），
/// 同一文件在多个根出现时按路径去重。
fn discover_pi(home: &Path, managed_root: Option<&Path>) -> Vec<DiscoveredSnapshot> {
    let mut roots = vec![pi_native_sessions_root(home)];
    if let Some(managed_root) = managed_root {
        roots.push(managed_root.to_path_buf());
    }
    let mut snapshots = Vec::new();
    let mut seen_paths = std::collections::HashSet::new();
    for root in roots {
        for snapshot in discover_pi_in_root(&root) {
            if seen_paths.insert(snapshot.candidate.agent_session_id.clone()) {
                snapshots.push(snapshot);
            }
        }
    }
    snapshots
}

/// pi 存量会话发现：扫描用户原生 pi CLI 的会话目录（`~/.pi/agent/sessions/`，
/// 路径解析对齐 pi 自身规则，见 `pi_native_sessions_root`）。严格校验
/// `type:"session"` 头，非会话 JSONL 直接跳过（宁漏勿错）；树形会话只取活动
/// 分支链（`convert_pi_history_values_to_events` 内处理）。pi 的 native
/// mapping 是会话文件绝对路径（`--session <file>` 恢复语义）。
fn discover_pi_in_root(root: &Path) -> Vec<DiscoveredSnapshot> {
    let mut files = Vec::new();
    collect_jsonl_files(root, &mut files);
    files
        .into_iter()
        .filter_map(|path| {
            let (raw, malformed) = read_jsonl_values(&path).ok()?;
            let header = raw
                .iter()
                .find(|value| value.get("type").and_then(Value::as_str) == Some("session"))?;
            let pi_session_id = header.get("id").and_then(Value::as_str)?;
            let cwd = header
                .get("cwd")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let mut events = convert_pi_history_values_to_events(&raw, pi_session_id);
            if let Some(cwd) = cwd {
                for event in &mut events {
                    if let Some(object) = event.as_object_mut() {
                        object.insert("cwd".to_string(), Value::String(cwd.clone()));
                    }
                }
            }
            if events.is_empty() {
                return None;
            }
            Some(build_snapshot(
                AgentKind::Pi,
                path.display().to_string(),
                path,
                events,
                malformed.then(|| "部分 JSONL 记录无法解析".to_string()),
                pi_session_name(&raw),
            ))
        })
        .collect()
}

fn build_snapshot(
    agent_kind: AgentKind,
    agent_session_id: String,
    path: PathBuf,
    events: Vec<Value>,
    warning: Option<String>,
    native_title: Option<String>,
) -> DiscoveredSnapshot {
    let metadata = fs::metadata(&path).ok();
    let modified = metadata
        .as_ref()
        .and_then(|value| value.modified().ok())
        .map(format_system_time)
        .unwrap_or_else(|| Utc::now().to_rfc3339());
    let fingerprint = format!(
        "{}:{}:{}",
        path.display(),
        metadata.as_ref().map(|value| value.len()).unwrap_or(0),
        modified
    );
    let timestamps: Vec<&str> = events
        .iter()
        .filter_map(|event| event.get("timestamp").and_then(Value::as_str))
        .collect();
    let created_at = timestamps.first().copied().unwrap_or(&modified).to_string();
    let updated_at = timestamps.last().copied().unwrap_or(&modified).to_string();
    let cwd = events
        .iter()
        .find_map(|event| event.get("cwd").and_then(Value::as_str))
        .map(ToOwned::to_owned);
    let title = resolve_snapshot_title(
        agent_kind,
        native_title.as_deref(),
        &events,
        &agent_session_id,
    );
    let warnings = warning.into_iter().collect();

    DiscoveredSnapshot {
        candidate: ImportCandidate {
            key: format!("{}:{}", agent_kind.as_str(), agent_session_id),
            agent_kind,
            agent_session_id,
            title,
            cwd,
            created_at,
            updated_at,
            source_locator: path.display().to_string(),
            source_fingerprint: fingerprint,
            event_count: events.len(),
            already_imported: false,
            warnings,
        },
        source_modified_at: modified,
        events,
    }
}

fn collect_jsonl_files(root: &Path, output: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if entry
            .file_type()
            .map(|value| value.is_dir())
            .unwrap_or(false)
        {
            collect_jsonl_files(&path, output);
        } else if path.extension().and_then(|value| value.to_str()) == Some("jsonl") {
            output.push(path);
        }
    }
}

fn read_jsonl_values(path: &Path) -> Result<(Vec<Value>, bool), String> {
    let metadata = fs::metadata(path).map_err(|error| error.to_string())?;
    if metadata.len() > MAX_SOURCE_BYTES {
        return Err(format!(
            "历史文件超过 {} MB",
            MAX_SOURCE_BYTES / 1024 / 1024
        ));
    }
    let file = fs::File::open(path).map_err(|error| error.to_string())?;
    let reader = BufReader::new(file);
    let mut values = Vec::new();
    let mut malformed = false;
    for line in reader.lines() {
        let line = match line {
            Ok(line) => line,
            Err(_) => {
                malformed = true;
                continue;
            }
        };
        if line.trim().is_empty() {
            continue;
        }
        match serde_json::from_str::<Value>(&line) {
            Ok(value) => {
                values.push(value);
                if values.len() >= MAX_EVENTS {
                    malformed = true;
                    break;
                }
            }
            Err(_) => malformed = true,
        }
    }
    Ok((values, malformed))
}

fn first_user_text(events: &[Value]) -> Option<String> {
    events.iter().find_map(|event| {
        let is_user = matches!(
            event.get("type").and_then(Value::as_str),
            Some("user") | Some("user_message")
        );
        if !is_user {
            return None;
        }
        let content = event
            .get("content")
            .or_else(|| event.get("message")?.get("content"))?;
        if let Some(text) = content.as_str() {
            return (!text.trim().is_empty()).then(|| text.trim().to_string());
        }
        content.as_array()?.iter().find_map(|block| {
            block
                .get("text")
                .and_then(Value::as_str)
                .map(|text| text.trim().to_string())
        })
    })
}

fn truncate_title(value: &str) -> String {
    crate::db::operations::normalize_session_title(value)
}

/// 导入标题兜底链：原生标题（各智能体自己的命名，已由调用方过滤占位）>
/// 首条用户消息截断 > "{agent} 会话 {id8}"。原生标题同样做 80 字符归一化。
fn resolve_snapshot_title(
    agent_kind: AgentKind,
    native_title: Option<&str>,
    events: &[Value],
    agent_session_id: &str,
) -> String {
    native_title
        .map(crate::db::operations::normalize_session_title)
        .filter(|title| !title.is_empty())
        .or_else(|| first_user_text(events).map(|text| truncate_title(&text)))
        .unwrap_or_else(|| {
            format!(
                "{} 会话 {}",
                agent_label(agent_kind),
                &agent_session_id[..agent_session_id.len().min(8)]
            )
        })
}

fn non_empty_str(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

/// Claude 会话 JSONL 中的原生标题记录：`custom-title`（用户 /rename）优先于
/// `ai-title`（后台 LLM 生成的摘要标题）；同名记录重复出现时最新非空值生效。
fn claude_native_title(values: &[Value]) -> Option<String> {
    let mut custom: Option<String> = None;
    let mut ai: Option<String> = None;
    for value in values {
        match value.get("type").and_then(Value::as_str) {
            Some("custom-title") => {
                if let Some(title) = non_empty_str(value.get("customTitle")) {
                    custom = Some(title);
                }
            }
            Some("ai-title") => {
                if let Some(title) = non_empty_str(value.get("aiTitle")) {
                    ai = Some(title);
                }
            }
            _ => {}
        }
    }
    custom.or(ai)
}

/// Codex rollout 中的线程命名记录（`payload.type = thread_name_updated`，
/// 兼容 `threadName`/`thread_name` 两种字段拼写）；最新非空值生效。
fn codex_rollout_thread_name(values: &[Value]) -> Option<String> {
    let mut name: Option<String> = None;
    for value in values {
        let payload = value.get("payload");
        let payload_type = payload
            .and_then(|payload| payload.get("type"))
            .and_then(Value::as_str);
        if payload_type != Some("thread_name_updated") && payload_type != Some("thread_name") {
            continue;
        }
        let thread_name = payload
            .and_then(|payload| payload.get("threadName"))
            .or_else(|| payload.and_then(|payload| payload.get("thread_name")));
        if let Some(name_value) = non_empty_str(thread_name) {
            name = Some(name_value);
        }
    }
    name
}

/// `~/.codex/session_index.jsonl`（`{id, thread_name}`）：同一 id 最新非空
/// 命名生效。索引里的命名优先于 rollout 记录（与原生 resume 选择器一致）。
fn codex_session_index_thread_names(home: &Path) -> HashMap<String, String> {
    let Ok((values, _)) = read_jsonl_values(&home.join(".codex").join("session_index.jsonl"))
    else {
        return HashMap::new();
    };
    let mut names: HashMap<String, String> = HashMap::new();
    for value in values {
        let Some(id) = non_empty_str(value.get("id")) else {
            continue;
        };
        if let Some(name) = non_empty_str(value.get("thread_name")) {
            names.insert(id, name);
        }
    }
    names
}

/// OpenCode 新建/子会话的占位标题（LLM title agent 生成前的临时值），不能
/// 当原生标题导入。
fn is_opencode_placeholder_title(title: &str) -> bool {
    title.starts_with("New session - ") || title.starts_with("Child session - ")
}

/// pi 会话文件中的 `session_info` 条目（用户 /name、扩展 pi.setSessionName
/// 写入）。逆序取最新一条；最新条目 name 为空表示清除命名（返回空串而非
/// 回退到旧命名），与 pi 自身 getSessionName 行为一致。
fn pi_session_name(values: &[Value]) -> Option<String> {
    values
        .iter()
        .rev()
        .find(|value| value.get("type").and_then(Value::as_str) == Some("session_info"))
        .map(|value| {
            value
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string()
        })
}

fn format_system_time(value: std::time::SystemTime) -> String {
    value
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|duration| DateTime::<Utc>::from_timestamp(duration.as_secs() as i64, 0))
        .map(|value| value.to_rfc3339())
        .unwrap_or_else(|| Utc::now().to_rfc3339())
}

fn agent_label(kind: AgentKind) -> &'static str {
    match kind {
        AgentKind::ClaudeCode => "Claude Code",
        AgentKind::Codex => "Codex",
        AgentKind::Opencode => "OpenCode",
        AgentKind::Pi => "pi",
        AgentKind::GeminiCli => "Gemini CLI",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn detects_lossy_capture_missing_tool_arguments() {
        // Old sidecar capture: only the empty-input pending tool_started.
        let existing = vec![serde_json::json!({
            "type": "tool_started", "tool_use_id": "t1", "input": {}
        })];
        let disk_timeline = vec![serde_json::json!({
            "type": "subagent_timeline",
            "event": { "type": "tool_started", "tool_use_id": "t1", "input": { "filePath": "a.rs" } }
        })];
        assert!(live_capture_missing_tool_args(&existing, &disk_timeline));

        // Healthy capture: the refreshed tool_started carries full args.
        let healthy = vec![serde_json::json!({
            "type": "tool_started", "tool_use_id": "t1", "input": { "filePath": "a.rs" }
        })];
        assert!(!live_capture_missing_tool_args(&healthy, &disk_timeline));

        // Disk timeline without tools never triggers a repair.
        let text_only = vec![serde_json::json!({
            "type": "subagent_timeline",
            "event": { "type": "assistant_message", "content": [] }
        })];
        assert!(!live_capture_missing_tool_args(&existing, &text_only));
    }

    #[test]
    fn detects_lossy_capture_missing_assistant_text() {
        // Old sidecar capture: only the thinking envelope survived the
        // per-message snapshot dedupe; the summary text part was dropped.
        let existing = vec![serde_json::json!({
            "type": "assistant_message",
            "content": [{ "type": "thinking", "thinking": "let me summarize" }]
        })];
        let disk_timeline = vec![
            serde_json::json!({
                "type": "subagent_timeline",
                "event": { "type": "assistant_message", "content": [{ "type": "thinking", "thinking": "let me summarize" }] }
            }),
            serde_json::json!({
                "type": "subagent_timeline",
                "event": { "type": "assistant_message", "content": [{ "type": "text", "text": "Here is a concise summary" }] }
            }),
        ];
        assert!(live_capture_missing_tool_args(&existing, &disk_timeline));

        // Healthy capture: the text envelope is present with identical text.
        let healthy = vec![
            serde_json::json!({
                "type": "assistant_message",
                "content": [{ "type": "thinking", "thinking": "let me summarize" }]
            }),
            serde_json::json!({
                "type": "assistant_message",
                "content": [{ "type": "text", "text": "Here is a concise summary" }]
            }),
        ];
        assert!(!live_capture_missing_tool_args(&healthy, &disk_timeline));
    }

    fn test_home(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "codemux-history-import-{}-{}",
            name,
            Uuid::new_v4()
        ))
    }

    #[test]
    fn discovers_claude_jsonl_and_filters_meta_records() {
        let home = test_home("claude");
        let project_dir = home.join(".claude/projects/demo");
        fs::create_dir_all(&project_dir).unwrap();
        let path = project_dir.join("claude-session.jsonl");
        fs::write(
            &path,
            concat!(
                "{\"type\":\"user\",\"isMeta\":true,\"message\":{\"content\":\"internal\"}}\n",
                "{\"type\":\"user\",\"message\":{\"content\":\"请检查项目\"}}\n",
                "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"好的\"}]}}\n",
                "{\"type\":\"result\",\"subtype\":\"success\"}\n",
                "损坏的 JSON\n"
            ),
        )
        .unwrap();

        let snapshots = discover_claude(&home);
        assert_eq!(snapshots.len(), 1);
        assert_eq!(snapshots[0].candidate.agent_session_id, "claude-session");
        assert_eq!(snapshots[0].candidate.event_count, 3);
        assert!(snapshots[0]
            .candidate
            .warnings
            .iter()
            .any(|warning| warning.contains("JSONL")));
        assert!(snapshots[0]
            .events
            .iter()
            .all(|event| event.to_string().find("internal").is_none()));

        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn discovers_codex_session_meta_and_converts_events() {
        let home = test_home("codex");
        let session_dir = home.join(".codex/sessions/2026/07");
        fs::create_dir_all(&session_dir).unwrap();
        let path = session_dir.join("history.jsonl");
        fs::write(
            &path,
            concat!(
                "{\"type\":\"session_meta\",\"payload\":{\"id\":\"codex-session\",\"cwd\":\"C:/workspace\"}}\n",
                "{\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"列出文件\"}}\n",
                "{\"type\":\"event_msg\",\"payload\":{\"type\":\"agent_message\",\"message\":\"已完成\"}}\n",
                "{\"type\":\"event_msg\",\"payload\":{\"type\":\"task_complete\"}}\n"
            ),
        )
        .unwrap();

        let snapshots = discover_codex(&home);
        assert_eq!(snapshots.len(), 1);
        assert_eq!(snapshots[0].candidate.agent_session_id, "codex-session");
        assert_eq!(snapshots[0].candidate.cwd.as_deref(), Some("C:/workspace"));
        assert!(snapshots[0]
            .events
            .iter()
            .any(|event| event.get("type").and_then(Value::as_str) == Some("turn_finished")));

        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn discovers_claude_native_title_preferring_custom_over_ai() {
        let home = test_home("claude-native-title");
        let project_dir = home.join(".claude/projects/demo");
        fs::create_dir_all(&project_dir).unwrap();
        fs::write(
            project_dir.join("claude-session.jsonl"),
            concat!(
                "{\"type\":\"user\",\"message\":{\"content\":\"使用两个异步子智能体简单探索下当前项目技术栈\"}}\n",
                "{\"type\":\"ai-title\",\"aiTitle\":\"异步子智能体探索项目技术栈\"}\n",
                "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"好的\"}]}}\n"
            ),
        )
        .unwrap();

        let snapshots = discover_claude(&home);
        assert_eq!(snapshots.len(), 1);
        assert_eq!(
            snapshots[0].candidate.title, "异步子智能体探索项目技术栈",
            "原生 ai-title 优先于首条消息截断"
        );

        // 追加 custom-title（用户 /rename）后以 custom 为准
        let mut appended = fs::read_to_string(project_dir.join("claude-session.jsonl")).unwrap();
        appended.push_str("{\"type\":\"custom-title\",\"customTitle\":\"我的命名\"}\n");
        fs::write(project_dir.join("claude-session.jsonl"), appended).unwrap();

        let snapshots = discover_claude(&home);
        assert_eq!(snapshots[0].candidate.title, "我的命名");

        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn codex_index_name_wins_over_rollout_thread_name() {
        let home = test_home("codex-index-name");
        let session_dir = home.join(".codex/sessions/2026/07");
        fs::create_dir_all(&session_dir).unwrap();
        fs::write(
            session_dir.join("history.jsonl"),
            concat!(
                "{\"type\":\"session_meta\",\"payload\":{\"id\":\"codex-session\",\"cwd\":\"C:/workspace\"}}\n",
                "{\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"列出文件\"}}\n",
                "{\"type\":\"event_msg\",\"payload\":{\"type\":\"thread_name_updated\",\"threadName\":\"Rollout 命名\"}}\n"
            ),
        )
        .unwrap();
        fs::write(
            home.join(".codex/session_index.jsonl"),
            "{\"id\":\"other\",\"thread_name\":\"Other\"}\n{\"id\":\"codex-session\",\"thread_name\":\"Index 命名\"}\n",
        )
        .unwrap();

        let snapshots = discover_codex(&home);
        assert_eq!(snapshots.len(), 1);
        assert_eq!(snapshots[0].candidate.title, "Index 命名");

        // 无索引条目时回落到 rollout 记录
        fs::remove_file(home.join(".codex/session_index.jsonl")).unwrap();
        let snapshots = discover_codex(&home);
        assert_eq!(snapshots[0].candidate.title, "Rollout 命名");

        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn discovers_pi_session_info_name_over_first_message() {
        let home = test_home("pi-session-name");
        let pi_dir = home.join(".pi/agent/sessions/--C--demo--");
        fs::create_dir_all(&pi_dir).unwrap();
        fs::write(
            pi_dir.join("20260903_ab12cd34.jsonl"),
            concat!(
                "{\"type\":\"session\",\"version\":3,\"id\":\"pi-uuid-1\",\"timestamp\":\"2026-09-03T08:00:00.000Z\",\"cwd\":\"C:/demo\"}\n",
                "{\"type\":\"message\",\"id\":\"u1\",\"parentId\":null,\"timestamp\":\"2026-09-03T08:00:01.000Z\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"帮我导入会话\"}]}}\n",
                "{\"type\":\"session_info\",\"id\":\"k1\",\"parentId\":\"u1\",\"timestamp\":\"2026-09-03T08:35:00.000Z\",\"name\":\"重构 auth 模块\"}\n"
            ),
        )
        .unwrap();

        let snapshots = discover_pi_in_root(&home.join(".pi/agent/sessions"));
        assert_eq!(snapshots.len(), 1);
        assert_eq!(snapshots[0].candidate.title, "重构 auth 模块");

        // 最新 session_info 条目 name 为空 = 清除命名，回退首条消息截断
        let path = pi_dir.join("20260903_ab12cd34.jsonl");
        let mut content = fs::read_to_string(&path).unwrap();
        content.push_str(
            "{\"type\":\"session_info\",\"id\":\"k2\",\"parentId\":\"u1\",\"name\":\"\"}\n",
        );
        fs::write(&path, content).unwrap();
        let snapshots = discover_pi_in_root(&home.join(".pi/agent/sessions"));
        assert!(snapshots[0].candidate.title.contains("帮我导入会话"));

        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn opencode_session_titles_skip_placeholders() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT);
             INSERT INTO session VALUES ('s1', 'Refactor auth module');
             INSERT INTO session VALUES ('s2', 'New session - 2026-09-15T00:00:00.000Z');
             INSERT INTO session VALUES ('s3', NULL);
             INSERT INTO session VALUES ('s4', '   ');",
        )
        .unwrap();

        let titles = opencode_session_titles(&conn);
        assert_eq!(
            titles.get("s1").map(String::as_str),
            Some("Refactor auth module")
        );
        assert!(!titles.contains_key("s3"));
        // 占位标题存在于映射中，但由 discover 阶段过滤
        assert_eq!(
            titles.get("s2").map(String::as_str),
            Some("New session - 2026-09-15T00:00:00.000Z")
        );
        assert!(is_opencode_placeholder_title(titles["s2"].as_str()));
        assert!(!is_opencode_placeholder_title(titles["s1"].as_str()));
    }

    #[test]
    fn resolve_snapshot_title_prefers_native_then_first_message_then_fallback() {
        let events = vec![serde_json::json!({
            "type": "user_message", "content": [{"type": "text", "text": "首条用户消息"}]
        })];

        // 原生标题优先
        assert_eq!(
            resolve_snapshot_title(AgentKind::Codex, Some("Thread 命名"), &events, "abc12345"),
            "Thread 命名"
        );
        // 原生标题为空（如 pi 清除命名）→ 首条消息截断
        assert_eq!(
            resolve_snapshot_title(AgentKind::Codex, Some("   "), &events, "abc12345"),
            "首条用户消息"
        );
        // 无原生标题 → 首条消息
        assert_eq!(
            resolve_snapshot_title(AgentKind::Pi, None, &events, "abc12345"),
            "首条用户消息"
        );
        // 无事件 → "{agent} 会话 {id8}"
        assert_eq!(
            resolve_snapshot_title(AgentKind::Opencode, None, &[], "abcdef123456"),
            "OpenCode 会话 abcdef12"
        );
    }

    #[test]
    fn discovers_pi_native_sessions_and_skips_foreign_jsonl() {
        let home = test_home("pi");
        let pi_dir = home.join(".pi/agent/sessions/--C--demo--");
        fs::create_dir_all(&pi_dir).unwrap();
        let session_file = pi_dir.join("20260903_ab12cd34.jsonl");
        fs::write(
            &session_file,
            concat!(
                "{\"type\":\"session\",\"version\":3,\"id\":\"pi-uuid-1\",\"timestamp\":\"2026-09-03T08:00:00.000Z\",\"cwd\":\"C:/demo\"}\n",
                "{\"type\":\"message\",\"id\":\"u1\",\"parentId\":null,\"timestamp\":\"2026-09-03T08:00:01.000Z\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"帮我导入会话\"}]}}\n",
                "{\"type\":\"message\",\"id\":\"a1\",\"parentId\":\"u1\",\"timestamp\":\"2026-09-03T08:00:06.000Z\",\"message\":{\"role\":\"assistant\",\"stopReason\":\"stop\",\"content\":[{\"type\":\"text\",\"text\":\"好的\"}]}}\n"
            ),
        )
        .unwrap();
        // 非 pi 会话 JSONL（无 session 头）：跳过，宁漏勿错。
        fs::write(pi_dir.join("notes.jsonl"), "{\"type\":\"log\",\"x\":1}\n").unwrap();

        let snapshots = discover_pi_in_root(&home.join(".pi/agent/sessions"));
        assert_eq!(snapshots.len(), 1);
        let candidate = &snapshots[0].candidate;
        assert_eq!(candidate.agent_kind.as_str(), "pi");
        assert_eq!(
            Path::new(&candidate.agent_session_id),
            session_file,
            "pi mapping 是会话文件绝对路径"
        );
        assert_eq!(candidate.cwd.as_deref(), Some("C:/demo"));
        assert!(candidate.title.contains("帮我导入会话"));
        assert!(candidate.warnings.is_empty());
        assert!(snapshots[0]
            .events
            .iter()
            .any(|event| event.get("type").and_then(Value::as_str) == Some("user_message")));
        assert!(snapshots[0]
            .events
            .iter()
            .all(|event| event.get("cwd").and_then(Value::as_str) == Some("C:/demo")));

        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn discovers_opencode_sessions_with_project_directory() {
        let home = test_home("opencode-cwd");
        let db_dir = home.join(".local/share/opencode");
        fs::create_dir_all(&db_dir).unwrap();
        let connection = Connection::open(db_dir.join("opencode.db")).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT);
                 CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
                 CREATE TABLE part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, time_created INTEGER, data TEXT);",
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO session (id, directory) VALUES ('ses_codemux', 'D:/project/ai-code/codeMUX')",
                [],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES ('msg_1', 'ses_codemux', 1783839705646, 1783839705646, '{\"role\":\"user\",\"time\":{\"created\":1783839705646}}')",
                [],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO part (id, session_id, message_id, time_created, data) VALUES ('part_1', 'ses_codemux', 'msg_1', 1783839705647, '{\"type\":\"text\",\"text\":\"帮我检查项目\"}')",
                [],
            )
            .unwrap();

        let mut snapshots = discover_opencode(&home).unwrap();
        assert_eq!(snapshots.len(), 1);
        let candidate = &snapshots[0].candidate;
        assert_eq!(candidate.agent_kind.as_str(), "opencode");
        assert_eq!(candidate.agent_session_id, "ses_codemux");
        assert_eq!(
            candidate.cwd.as_deref(),
            Some("D:/project/ai-code/codeMUX"),
            "opencode 候选必须携带 session.directory 作为 cwd,否则按项目导入过滤会丢掉全部会话"
        );
        let selected = HashSet::from([candidate.key.clone()]);
        assert!(hydrate_selected_opencode_snapshots(&mut snapshots, &home, &selected).is_empty());
        assert!(snapshots[0]
            .events
            .iter()
            .all(|event| event.get("cwd").and_then(Value::as_str)
                == Some("D:/project/ai-code/codeMUX")));

        let _ = fs::remove_dir_all(home);
    }
    #[test]
    fn hydrates_only_selected_opencode_history() {
        let home = test_home("opencode-selected");
        let db_dir = home.join(".local/share/opencode");
        fs::create_dir_all(&db_dir).unwrap();
        let connection = Connection::open(db_dir.join("opencode.db")).unwrap();
        connection.execute_batch(
            "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
             CREATE TABLE part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, time_created INTEGER, data TEXT);
             INSERT INTO message VALUES ('good', 'selected', 1000, 1000, '{\"role\":\"user\"}');
             INSERT INTO part VALUES ('good-part', 'selected', 'good', 1001, '{\"type\":\"text\",\"text\":\"selected history\"}');
             INSERT INTO message VALUES ('bad', 'unselected', 2000, 2000, '{broken');",
        ).unwrap();
        drop(connection);

        let mut snapshots = discover_opencode(&home).unwrap();
        assert_eq!(
            snapshots.len(),
            2,
            "metadata discovery must not parse message JSON"
        );
        let selected_key = snapshots
            .iter()
            .find(|snapshot| snapshot.candidate.agent_session_id == "selected")
            .unwrap()
            .candidate
            .key
            .clone();
        let errors = hydrate_selected_opencode_snapshots(
            &mut snapshots,
            &home,
            &HashSet::from([selected_key]),
        );

        assert!(errors.is_empty());
        let selected = snapshots
            .iter()
            .find(|snapshot| snapshot.candidate.agent_session_id == "selected")
            .unwrap();
        assert!(!selected.events.is_empty());
        let unselected = snapshots
            .iter()
            .find(|snapshot| snapshot.candidate.agent_session_id == "unselected")
            .unwrap();
        assert!(
            unselected.events.is_empty(),
            "unselected malformed history must not be parsed"
        );

        let _ = fs::remove_dir_all(home);
    }
    #[test]
    fn discovers_opencode_old_schema_title_and_session_fingerprints() {
        let home = test_home("opencode-old-schema");
        let db_dir = home.join(".local/share/opencode");
        fs::create_dir_all(&db_dir).unwrap();
        let db_path = db_dir.join("opencode.db");
        let connection = Connection::open(&db_path).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
                 CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
                 INSERT INTO message VALUES ('u1', 'old-a', 1000, '{\"role\":\"user\",\"time\":{\"created\":1000}}');
                 INSERT INTO part VALUES ('p1', 'u1', 'old-a', 1001, '{\"type\":\"text\",\"text\":\"First prompt from old schema\"}');
                 INSERT INTO message VALUES ('a1', 'old-a', 2000, '{\"role\":\"assistant\"}');
                 INSERT INTO message VALUES ('u2', 'old-b', 3000, '{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"Second prompt\"}]}');
                 INSERT INTO message VALUES ('u3', 'old-c', 4000, '{\"role\":\"user\"}');
                 INSERT INTO part VALUES ('p3', 'u3', 'old-c', 4001, '{\"type\":\"step-start\"}');
                 INSERT INTO part VALUES ('p3b', 'u3', 'old-c', 4002, '{\"type\":\"text\",\"text\":\"Third prompt\"}');
                 INSERT INTO message VALUES ('u4', 'old-d', 5000, '{\"role\":\"user\"}');
                 INSERT INTO part VALUES ('p4', 'u4', 'old-d', 5001, '{\"type\":\"text\",\"text\":\"Fourth prompt\"}');",
            )
            .unwrap();
        drop(connection);

        let snapshots = discover_opencode(&home).unwrap();

        assert_eq!(snapshots.len(), 4);
        let candidates: HashMap<_, _> = snapshots
            .iter()
            .map(|snapshot| {
                (
                    snapshot.candidate.agent_session_id.as_str(),
                    snapshot.candidate.title.as_str(),
                )
            })
            .collect();
        assert_eq!(candidates["old-a"], "First prompt from old schema");
        assert_eq!(candidates["old-b"], "Second prompt");
        assert_eq!(candidates["old-c"], "Third prompt");
        assert_eq!(candidates["old-d"], "Fourth prompt");
        let first = &snapshots[0].candidate;
        let second = &snapshots[1].candidate;
        assert_ne!(first.source_fingerprint, second.source_fingerprint);
        assert!(first.source_fingerprint.contains("opencode:"));
        assert!(first.source_fingerprint.contains(":2:1000:2000"));

        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn selected_opencode_hydration_reports_missing_database_and_empty_history() {
        let home = test_home("opencode-hydration-errors");
        let db_dir = home.join(".local/share/opencode");
        fs::create_dir_all(&db_dir).unwrap();
        let db_path = db_dir.join("opencode.db");
        let connection = Connection::open(&db_path).unwrap();
        connection.execute_batch(
            "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
             CREATE TABLE part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, time_created INTEGER, data TEXT);
             INSERT INTO message VALUES ('empty', 'empty', 1000, 1000, '{\"role\":\"assistant\",\"text\":\"no parts\"}');",
        ).unwrap();
        drop(connection);

        let mut snapshots = discover_opencode(&home).unwrap();
        let key = snapshots[0].candidate.key.clone();
        let selected = HashSet::from([key.clone()]);
        let errors = hydrate_selected_opencode_snapshots(&mut snapshots, &home, &selected);
        assert!(errors[&key].contains("no importable events"));
        assert!(snapshots[0].events.is_empty());

        fs::remove_file(&db_path).unwrap();
        let errors = hydrate_selected_opencode_snapshots(&mut snapshots, &home, &selected);
        assert!(errors[&key].contains("database is unavailable"));

        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn discovers_pi_sessions_from_native_and_managed_roots() {
        let home = test_home("pi-roots");
        let session_jsonl = concat!(
            "{\"type\":\"session\",\"version\":3,\"id\":\"pi-uuid-1\",\"timestamp\":\"2026-09-03T08:00:00.000Z\",\"cwd\":\"C:/demo\"}\n",
            "{\"type\":\"message\",\"id\":\"u1\",\"parentId\":null,\"timestamp\":\"2026-09-03T08:00:01.000Z\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"导入我\"}]}}\n",
            "{\"type\":\"message\",\"id\":\"a1\",\"parentId\":\"u1\",\"timestamp\":\"2026-09-03T08:00:06.000Z\",\"message\":{\"role\":\"assistant\",\"stopReason\":\"stop\",\"content\":[{\"type\":\"text\",\"text\":\"好的\"}]}}\n"
        );
        let native_dir = home
            .join(".pi")
            .join("agent")
            .join("sessions")
            .join("--C--demo--");
        fs::create_dir_all(&native_dir).unwrap();
        let native_file = native_dir.join("20260903_ab12cd34.jsonl");
        fs::write(&native_file, session_jsonl).unwrap();

        // CodeMUX 托管 pi 运行时目录（<runtimeRoot>/pi-agent/sessions）。
        let managed_root = home.join("managed").join("pi-agent").join("sessions");
        let managed_dir = managed_root.join("--D--managed--");
        fs::create_dir_all(&managed_dir).unwrap();
        let managed_file = managed_dir.join("20260904_cd34ab12.jsonl");
        fs::write(&managed_file, session_jsonl).unwrap();

        let snapshots = discover_pi(&home, Some(&managed_root));
        let paths: std::collections::HashSet<&str> = snapshots
            .iter()
            .map(|snapshot| snapshot.candidate.agent_session_id.as_str())
            .collect();
        assert_eq!(paths.len(), 2, "原生根与托管根各出一个候选: {paths:?}");
        assert!(
            paths.contains(native_file.to_string_lossy().as_ref()),
            "应包含原生根会话: {paths:?}"
        );
        assert!(paths.contains(managed_file.to_string_lossy().as_ref()));

        // 托管根与原生根相同（或包含同一文件）时按路径去重。
        let deduped = discover_pi(
            &home,
            Some(&home.join(".pi").join("agent").join("sessions")),
        );
        assert_eq!(deduped.len(), 1);

        // 不传托管根时只扫原生目录。
        let native_only = discover_pi(&home, None);
        assert_eq!(native_only.len(), 1);
        assert_eq!(
            native_only[0].candidate.agent_session_id,
            native_file.to_string_lossy()
        );

        let _ = fs::remove_dir_all(home);
    }

    fn test_session(origin: &str) -> operations::Session {
        operations::Session {
            id: "session-1".to_string(),
            title: "Test".to_string(),
            agent_kind: AgentKind::Opencode,
            provider_id: None,
            model: None,
            reasoning_effort: None,
            mode: Some("agent".to_string()),
            permission_config: None,
            plan_mode: None,
            project_id: None,
            origin: origin.to_string(),
            is_read_only: false,
            is_archived: false,
            is_pinned: false,
            working_path: None,
            git_branch: None,
            created_at: "2026-01-01T00:00:00Z".to_string(),
            updated_at: "2026-01-01T00:00:00Z".to_string(),
            parent_session_id: None,
        }
    }

    #[test]
    fn resync_requires_mapping_and_writable_session() {
        let session = test_session("native");
        assert!(super::can_resync_session_from_native(&session, true));
        assert!(!super::can_resync_session_from_native(&session, false));
        assert!(!super::can_resync_session_from_native(
            &operations::Session {
                is_read_only: true,
                ..session.clone()
            },
            true,
        ));
        assert!(super::can_resync_session_from_native(
            &test_session("imported"),
            true,
        ));
        assert!(!super::can_resync_session_from_native(
            &operations::Session {
                agent_kind: AgentKind::GeminiCli,
                ..session
            },
            true,
        ));
    }

    #[test]
    fn opencode_v2_session_titles_and_directories_read_from_session_v2() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, directory TEXT);\
             INSERT INTO session_v2 VALUES ('ses-v2-1', 'My V2 Chat', 'D:/repo/demo');",
        )
        .unwrap();
        let titles = super::opencode_session_titles(&conn);
        let dirs = super::opencode_session_directories(&conn);
        assert_eq!(
            titles.get("ses-v2-1").map(String::as_str),
            Some("My V2 Chat")
        );
        assert_eq!(
            dirs.get("ses-v2-1").map(String::as_str),
            Some("D:/repo/demo")
        );
    }
}
