use std::sync::{Mutex, OnceLock};

use log::warn;
use serde_json::{json, Value};

use crate::agent::turn_artifact_summary::LiveTurnArtifactTracker;
use crate::db::operations;

fn live_artifact_tracker() -> &'static Mutex<LiveTurnArtifactTracker> {
    static TRACKER: OnceLock<Mutex<LiveTurnArtifactTracker>> = OnceLock::new();
    TRACKER.get_or_init(|| Mutex::new(LiveTurnArtifactTracker::new()))
}

const CODE_MUX_DOMAIN_EVENT_TYPES: &[&str] = &[
    "content_started",
    "text_delta",
    "reasoning_delta",
    "tool_input_delta",
    "content_finished",
    "file_snapshot",
    "user_message",
    "assistant_message",
    "tool_started",
    "tool_finished",
    "user_input_requested",
    "permission_requested",
    "permission_resolved",
    "permission_mode_changed",
    "system_event",
    "diagnostic",
    "error",
    "turn_finished",
];

/// Live-streaming scaffolding is broadcast to clients but never persisted: the
/// snapshot keeps complete messages only (same shape as native-history
/// imports), so reload renders from full content and the timeline stays
/// message-sized. Streaming deltas without their start/stop markers would also
/// leave empty blocks behind on reload.
pub(crate) const LIVE_STREAMING_EVENT_TYPES: &[&str] = &[
    "text_delta",
    "reasoning_delta",
    "tool_input_delta",
    "content_started",
    "content_finished",
];

pub(crate) fn is_code_mux_domain_event(value: &Value) -> bool {
    let Some(event_type) = value.get("type").and_then(|item| item.as_str()) else {
        return false;
    };
    CODE_MUX_DOMAIN_EVENT_TYPES.contains(&event_type)
}

pub(crate) fn should_persist_domain_event(value: &Value) -> bool {
    if !is_code_mux_domain_event(value) {
        return false;
    }
    let event_type = value.get("type").and_then(|item| item.as_str());
    if event_type.is_some_and(|event_type| LIVE_STREAMING_EVENT_TYPES.contains(&event_type)) {
        return false;
    }
    if event_type != Some("system_event") {
        return true;
    }
    let subtype = value
        .get("subtype")
        .and_then(|item| item.as_str())
        .unwrap_or_default();
    !matches!(subtype, "connected" | "retrying" | "disconnected")
}

/// Single persistence owner for the sidecar domain-event stream: persists
/// persistable events into the session timeline and returns the broadcast
/// copies for every domain event the message carries (batch messages are
/// flattened). Persisted copies are stamped with the snapshot sequence assigned
/// on append, so live WS frames, catch-up replay and the stored timeline share
/// one sequence space; non-persistable copies have their sidecar sequence
/// stripped so clients never admit them into that watermark.
/// 从原始 wire 行解析并持久化的入口。生产路径统一走 [`ingest_sidecar_event`]
/// （它只解析一次），这里保留给单测直接喂 JSON 字符串用。
#[cfg(test)]
pub(crate) fn handle_sidecar_timeline_event(
    state: &crate::AppState,
    raw_event: &str,
) -> Vec<Value> {
    let Ok(value) = serde_json::from_str::<Value>(raw_event) else {
        return Vec::new();
    };

    handle_sidecar_timeline_value(state, value)
}

/// Single ingest point for one sidecar stdout line.
///
/// Deserializes the line **exactly once** and dispatches to whichever
/// persistence owner owns it. The lineage and the subagent table are disjoint
/// event sets, so one parse is enough — previously the same line was
/// deserialized separately by both owners (on top of the session-mapping and
/// session-title handlers that run before them).
///
/// This is also the function the sidecar event loop runs on the **blocking
/// pool**: it takes the DB mutex and writes SQLite synchronously, so it must
/// not run on a tokio worker.
pub(crate) fn ingest_sidecar_event(state: &crate::AppState, raw_event: &str) -> Vec<Value> {
    let Ok(value) = serde_json::from_str::<Value>(raw_event) else {
        return Vec::new();
    };

    if crate::agent::subagent_persist::is_subagent_event(&value) {
        return crate::agent::subagent_persist::handle_sidecar_subagent_value(state, value);
    }

    handle_sidecar_timeline_value(state, value)
}

fn handle_sidecar_timeline_value(state: &crate::AppState, value: Value) -> Vec<Value> {
    if value.get("type").and_then(Value::as_str) == Some("codemux_event_batch") {
        let Some(session_id) = sidecar_session_id(&value) else {
            return Vec::new();
        };
        let Some(events) = value.get("events").and_then(Value::as_array) else {
            return Vec::new();
        };
        let has_subagent = events
            .iter()
            .any(crate::agent::subagent_persist::is_subagent_event);
        if !has_subagent {
            let domain: Vec<Value> = events
                .iter()
                .filter(|event| is_code_mux_domain_event(event))
                .cloned()
                .collect();
            return persist_and_stamp(state, &session_id, domain);
        }
        // Mixed or subagent-only batch: preserve arrival order so DeltaCoalescer
        // collapses consecutive deltas per (session_id, subagent_id, type, index).
        let mut broadcast = Vec::with_capacity(events.len());
        let mut pending_domain: Vec<Value> = Vec::new();
        for event in events {
            if crate::agent::subagent_persist::is_subagent_event(event) {
                if !pending_domain.is_empty() {
                    broadcast.extend(persist_and_stamp(
                        state,
                        &session_id,
                        std::mem::take(&mut pending_domain),
                    ));
                }
                broadcast.extend(
                    crate::agent::subagent_persist::handle_sidecar_subagent_value(
                        state,
                        event.clone(),
                    ),
                );
            } else if is_code_mux_domain_event(event) {
                pending_domain.push(event.clone());
            }
        }
        if !pending_domain.is_empty() {
            broadcast.extend(persist_and_stamp(state, &session_id, pending_domain));
        }
        return broadcast;
    }

    if !is_code_mux_domain_event(&value) {
        return Vec::new();
    }
    let Some(session_id) = sidecar_session_id(&value) else {
        return Vec::new();
    };
    persist_and_stamp(state, &session_id, vec![value])
}

fn sidecar_session_id(event: &Value) -> Option<String> {
    event
        .get("session_id")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

fn persist_and_stamp(state: &crate::AppState, session_id: &str, events: Vec<Value>) -> Vec<Value> {
    if events.is_empty() {
        return events;
    }

    let mut events = {
        let mut tracker = live_artifact_tracker()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        tracker.process_events(session_id, events, || {
            let db = state.db.lock().ok()?;
            operations::get_session_working_path(&db, session_id)
                .ok()
                .flatten()
                .filter(|cwd| !cwd.trim().is_empty())
        })
    };

    let candidates: Vec<(usize, Value)> = events
        .iter()
        .enumerate()
        .filter(|(_, event)| should_persist_domain_event(event))
        .map(|(index, event)| (index, event.clone()))
        .collect();

    // 序号章只有一条路径能盖：持久化成功的事件拿 DB 序号，其余剥掉 sidecar
    // 序号，保证客户端去重水位线只见 DB 序号一种空间。
    let stamped: std::collections::HashMap<usize, i64> = if candidates.is_empty() {
        std::collections::HashMap::new()
    } else {
        let mut db = match state.db.lock() {
            Ok(db) => db,
            Err(_) => return Vec::new(),
        };
        let candidate_events: Vec<Value> =
            candidates.iter().map(|(_, event)| event.clone()).collect();
        match operations::filter_new_timeline_event_indexes(&db, session_id, &candidate_events) {
            Ok(new_indexes) => {
                let new_events: Vec<Value> = new_indexes
                    .iter()
                    .map(|&index| candidate_events[index].clone())
                    .collect();
                match operations::append_timeline_events(&mut db, session_id, &new_events) {
                    Ok(first_sequence) => new_indexes
                        .iter()
                        .enumerate()
                        .map(|(offset, &index)| {
                            (candidates[index].0, first_sequence + offset as i64)
                        })
                        .collect(),
                    Err(error) => {
                        warn!(
                            target: "agent",
                            "Failed to persist timeline events for session_id={}: {}",
                            session_id,
                            error
                        );
                        std::collections::HashMap::new()
                    }
                }
            }
            Err(error) => {
                warn!(
                    target: "agent",
                    "Failed to check timeline event ids for session_id={}: {}",
                    session_id,
                    error
                );
                std::collections::HashMap::new()
            }
        }
    };

    for (index, event) in events.iter_mut().enumerate() {
        match stamped.get(&index) {
            Some(sequence) => event["sequence"] = json!(sequence),
            None => {
                if let Some(object) = event.as_object_mut() {
                    object.remove("sequence");
                }
            }
        }
    }
    events
}

#[cfg(test)]
mod tests {
    use super::{is_code_mux_domain_event, should_persist_domain_event};

    #[test]
    fn recognizes_codemux_domain_events() {
        let event = serde_json::json!({ "type": "turn_finished", "session_id": "s1" });
        assert!(is_code_mux_domain_event(&event));
    }

    #[test]
    fn ignores_control_events() {
        let event = serde_json::json!({ "type": "sidecar_ready" });
        assert!(!is_code_mux_domain_event(&event));
    }

    #[test]
    fn does_not_persist_connection_status_events() {
        let event = serde_json::json!({
            "type": "system_event",
            "subtype": "connected",
            "status": "connected"
        });
        assert!(is_code_mux_domain_event(&event));
        assert!(!should_persist_domain_event(&event));
    }

    #[test]
    fn persists_file_snapshot_events() {
        let event = serde_json::json!({
            "type": "file_snapshot",
            "file_path": "README.md",
            "original_content": "before",
        });
        assert!(is_code_mux_domain_event(&event));
        assert!(should_persist_domain_event(&event));
    }

    #[test]
    fn persists_session_summary_system_events() {
        let event = serde_json::json!({
            "type": "system_event",
            "subtype": "session_summary",
            "diffs": []
        });
        assert!(should_persist_domain_event(&event));
    }

    #[test]
    fn streaming_events_stay_broadcast_only() {
        for event_type in [
            "text_delta",
            "reasoning_delta",
            "tool_input_delta",
            "content_started",
            "content_finished",
        ] {
            let event = serde_json::json!({ "type": event_type, "session_id": "s1", "text": "x" });
            assert!(
                is_code_mux_domain_event(&event),
                "{event_type} must still broadcast"
            );
            assert!(
                !should_persist_domain_event(&event),
                "{event_type} must not persist"
            );
        }
    }

    #[test]
    fn stamps_persisted_events_with_snapshot_sequence_and_strips_the_rest() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::schema::initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params!["session-stamp", "Stamp", "claude_code", "agent", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
        )
        .unwrap();
        let state = crate::AppState {
            db: std::sync::Mutex::new(conn),
            config: std::sync::Mutex::new(crate::config::types::AppConfig::default()),
            app_data_dir: std::path::PathBuf::new(),
            runtime_resolver: crate::runtime::RuntimeResolver::new(std::path::PathBuf::new()),
        };

        let batch = serde_json::json!({
            "type": "codemux_event_batch",
            "session_id": "session-stamp",
            "events": [
                { "type": "text_delta", "session_id": "session-stamp", "sequence": 7, "event_id": "delta-1", "text": "he" },
                { "type": "user_message", "session_id": "session-stamp", "sequence": 8, "event_id": "user-1", "content": "hi" },
                { "type": "system_event", "session_id": "session-stamp", "sequence": 9, "subtype": "connected", "event_id": "conn-1" },
                { "type": "turn_finished", "session_id": "session-stamp", "sequence": 10, "event_id": "turn-1" }
            ]
        })
        .to_string();

        let broadcast = super::handle_sidecar_timeline_event(&state, &batch);
        assert_eq!(broadcast.len(), 4);
        assert!(
            broadcast[0].get("sequence").is_none(),
            "streaming delta must not carry a snapshot sequence"
        );
        assert_eq!(broadcast[1]["sequence"], serde_json::json!(0));
        assert!(
            broadcast[2].get("sequence").is_none(),
            "non-persistable system event must not carry a snapshot sequence"
        );
        assert_eq!(broadcast[3]["sequence"], serde_json::json!(1));

        let duplicate = serde_json::json!({
            "type": "user_message",
            "session_id": "session-stamp",
            "sequence": 11,
            "event_id": "user-1",
            "content": "hi"
        })
        .to_string();
        let broadcast = super::handle_sidecar_timeline_event(&state, &duplicate);
        assert_eq!(broadcast.len(), 1, "duplicates still broadcast");
        assert!(
            broadcast[0].get("sequence").is_none(),
            "duplicate delivery must not extend the watermark"
        );

        let stored: i64 = state
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT COUNT(*) FROM session_event_snapshots WHERE session_id = 'session-stamp'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(stored, 2, "duplicate event_id must not persist twice");
    }

    #[test]
    fn event_batch_with_subagent_deltas_flows_in_order_without_persisting_deltas() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::schema::initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params!["session-sub", "S", "opencode", "agent", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
        )
        .unwrap();
        let state = crate::AppState {
            db: std::sync::Mutex::new(conn),
            config: std::sync::Mutex::new(crate::config::types::AppConfig::default()),
            app_data_dir: std::path::PathBuf::new(),
            runtime_resolver: crate::runtime::RuntimeResolver::new(std::path::PathBuf::new()),
        };

        let batch = serde_json::json!({
            "type": "codemux_event_batch",
            "session_id": "session-sub",
            "events": [
                {
                    "type": "subagent_timeline",
                    "session_id": "session-sub",
                    "subagent_id": "sub-1",
                    "event_id": "w-1",
                    "event": { "type": "text_delta", "index": 0, "text": "a", "event_id": "e-1" }
                },
                {
                    "type": "subagent_timeline",
                    "session_id": "session-sub",
                    "subagent_id": "sub-1",
                    "event_id": "w-2",
                    "event": { "type": "text_delta", "index": 0, "text": "b", "event_id": "e-2" }
                }
            ]
        })
        .to_string();

        let broadcast = super::ingest_sidecar_event(&state, &batch);
        assert_eq!(broadcast.len(), 2);

        let mut coalescer = crate::companion::stream_coalescer::DeltaCoalescer::new();
        let mut frames = Vec::new();
        for event in broadcast {
            frames.extend(coalescer.push(event));
        }
        frames.extend(coalescer.flush());
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0]["event"]["text"], serde_json::json!("ab"));
    }

    #[test]
    fn synthesizes_and_stamps_live_session_summary_before_turn_finished() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::schema::initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, working_path, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            rusqlite::params!["session-live-summary", "Live", "claude_code", "agent", "/repo", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
        )
        .unwrap();
        let state = crate::AppState {
            db: std::sync::Mutex::new(conn),
            config: std::sync::Mutex::new(crate::config::types::AppConfig::default()),
            app_data_dir: std::path::PathBuf::new(),
            runtime_resolver: crate::runtime::RuntimeResolver::new(std::path::PathBuf::new()),
        };

        let batch = serde_json::json!({
            "type": "codemux_event_batch",
            "session_id": "session-live-summary",
            "events": [
                {
                    "type": "file_snapshot",
                    "session_id": "session-live-summary",
                    "event_id": "snap-1",
                    "tool_use_id": "write-1",
                    "file_path": "/repo/demo.ts",
                    "original_content": "export const a = 1;\n",
                    "is_new": false
                },
                {
                    "type": "tool_started",
                    "session_id": "session-live-summary",
                    "event_id": "ts-1",
                    "tool_use_id": "write-1",
                    "name": "Write",
                    "input": { "file_path": "/repo/demo.ts", "content": "export const a = 2;\n" }
                },
                {
                    "type": "tool_finished",
                    "session_id": "session-live-summary",
                    "event_id": "tf-1",
                    "tool_use_id": "write-1",
                    "content": "ok",
                    "is_error": false
                },
                {
                    "type": "turn_finished",
                    "session_id": "session-live-summary",
                    "event_id": "turn-1",
                    "outcome": "completed"
                }
            ]
        })
        .to_string();

        let broadcast = super::handle_sidecar_timeline_event(&state, &batch);
        let summary_idx = broadcast
            .iter()
            .position(|e| {
                e.get("subtype").and_then(serde_json::Value::as_str) == Some("session_summary")
            })
            .expect("daemon must synthesize live session_summary");
        let finish_idx = broadcast
            .iter()
            .position(|e| {
                e.get("type").and_then(serde_json::Value::as_str) == Some("turn_finished")
            })
            .unwrap();
        assert!(summary_idx < finish_idx);
        assert!(broadcast[summary_idx].get("sequence").is_some());
        assert_eq!(
            broadcast[summary_idx]["diffs"][0]["file"],
            serde_json::json!("/repo/demo.ts")
        );
    }
}
