use rusqlite::{Connection, Result};

pub fn initialize_database(conn: &Connection) -> Result<()> {
    // journal_mode returns a row, so it has to be read rather than executed;
    // in-memory databases report "memory" and keep the default, which is why
    // tests are unaffected.
    conn.query_row("PRAGMA journal_mode = WAL", [], |row| {
        row.get::<_, String>(0)
    })?;
    // The default rollback journal takes two fsyncs per commit and blocks
    // readers while a write is open. The sidecar event loop persists timeline
    // events synchronously while holding the DB mutex, so those fsyncs stalled
    // every queued stream delta behind them and the UI saw bursty updates.
    // WAL plus NORMAL keeps readers (timeline catch-up, WS replay, background
    // polls) moving during a write while staying crash-safe — only a power loss
    // can drop the last commit, which is acceptable for a local timeline cache.
    conn.execute_batch(
        "PRAGMA synchronous = NORMAL;
         PRAGMA busy_timeout = 5000;
         PRAGMA foreign_keys = ON;",
    )?;

    // 创建表（新库直接包含所有列）
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS projects (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            position INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS project_roots (
            project_id TEXT NOT NULL,
            root_path TEXT NOT NULL,
            position INTEGER NOT NULL,
            is_primary INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (project_id, root_path),
            FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS sessions (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            agent_kind TEXT NOT NULL DEFAULT 'claude_code',
            provider_id TEXT,
            model TEXT,
            reasoning_effort TEXT DEFAULT 'high',
            mode TEXT NOT NULL DEFAULT 'chat',
            permission_config TEXT NOT NULL DEFAULT '',
            plan_mode TEXT NOT NULL DEFAULT 'off',
            project_id TEXT,
            origin TEXT NOT NULL DEFAULT 'native',
            is_read_only INTEGER NOT NULL DEFAULT 0,
            is_archived INTEGER NOT NULL DEFAULT 0,
            is_pinned INTEGER NOT NULL DEFAULT 0,
            title_locked INTEGER NOT NULL DEFAULT 0,
            working_path TEXT,
            git_branch TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE SET NULL
        );

        CREATE TABLE IF NOT EXISTS session_lineage (
            child_session_id TEXT PRIMARY KEY,
            parent_session_id TEXT,
            fork_event_id TEXT NOT NULL,
            fork_provider_message_id TEXT,
            created_at TEXT NOT NULL,
            FOREIGN KEY (child_session_id) REFERENCES sessions(id) ON DELETE CASCADE,
            FOREIGN KEY (parent_session_id) REFERENCES sessions(id) ON DELETE SET NULL
        );

        CREATE TABLE IF NOT EXISTS agent_session_mappings (
            app_session_id TEXT NOT NULL,
            agent_kind TEXT NOT NULL,
            agent_session_id TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY (app_session_id) REFERENCES sessions(id) ON DELETE CASCADE,
            UNIQUE(app_session_id, agent_kind),
            UNIQUE(agent_kind, agent_session_id)
        );

        CREATE TABLE IF NOT EXISTS session_sources (
            app_session_id TEXT PRIMARY KEY,
            agent_kind TEXT NOT NULL,
            agent_session_id TEXT NOT NULL,
            source_locator TEXT NOT NULL,
            source_fingerprint TEXT NOT NULL,
            source_modified_at TEXT,
            cwd TEXT,
            snapshot_version INTEGER NOT NULL DEFAULT 1,
            imported_at TEXT NOT NULL,
            FOREIGN KEY (app_session_id) REFERENCES sessions(id) ON DELETE CASCADE,
            UNIQUE(agent_kind, agent_session_id)
        );

        CREATE TABLE IF NOT EXISTS session_event_snapshots (
            session_id TEXT NOT NULL,
            sequence INTEGER NOT NULL,
            event_id TEXT NOT NULL,
            event_timestamp TEXT,
            event_json TEXT NOT NULL,
            PRIMARY KEY (session_id, sequence),
            FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS session_subagents (
            session_id TEXT NOT NULL,
            subagent_id TEXT NOT NULL,
            provider TEXT NOT NULL,
            title TEXT,
            description TEXT,
            status TEXT NOT NULL,
            tool_call_id TEXT,
            subtitle TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (session_id, subagent_id),
            FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS session_subagent_events (
            session_id TEXT NOT NULL,
            subagent_id TEXT NOT NULL,
            sequence INTEGER NOT NULL,
            event_id TEXT NOT NULL,
            event_timestamp TEXT,
            event_json TEXT NOT NULL,
            PRIMARY KEY (session_id, subagent_id, sequence),
            FOREIGN KEY (session_id, subagent_id)
                REFERENCES session_subagents(session_id, subagent_id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_session_subagents_session ON session_subagents(session_id, created_at);

        CREATE TABLE IF NOT EXISTS mcp_servers (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            description TEXT DEFAULT '',
            transport_type TEXT NOT NULL,
            transport_config TEXT NOT NULL,
            always_load INTEGER NOT NULL DEFAULT 0,
            enabled INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_mcp_servers_name ON mcp_servers(name);

        CREATE TABLE IF NOT EXISTS skills (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL UNIQUE,
            display_name TEXT,
            description TEXT,
            source_repo TEXT,
            source_path TEXT,
            version TEXT,
            installed_at TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1,
            is_builtin INTEGER NOT NULL DEFAULT 0,
            enabled_claude INTEGER NOT NULL DEFAULT 0,
            enabled_codex INTEGER NOT NULL DEFAULT 0,
            enabled_gemini INTEGER NOT NULL DEFAULT 0,
            enabled_opencode INTEGER NOT NULL DEFAULT 0,
            enabled_pi INTEGER NOT NULL DEFAULT 0,
            disk_path TEXT,
            directory TEXT NOT NULL DEFAULT ''
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_skills_name ON skills(name);

        CREATE TABLE IF NOT EXISTS scheduled_tasks (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            instruction TEXT NOT NULL,
            project_id TEXT NOT NULL,
            agent_kind TEXT NOT NULL,
            provider_id TEXT,
            model TEXT,
            reasoning_effort TEXT,
            permission_config TEXT NOT NULL DEFAULT '',
            plan_mode TEXT NOT NULL DEFAULT 'off',
            schedule_kind TEXT NOT NULL,
            schedule_time TEXT NOT NULL DEFAULT '09:00',
            weekly_weekday INTEGER,
            weekly_weekdays TEXT,
            monthly_day INTEGER,
            timezone TEXT NOT NULL DEFAULT '',
            delivery TEXT NOT NULL DEFAULT 'new_session',
            enabled INTEGER NOT NULL DEFAULT 1,
            last_run_at TEXT,
            next_run_at TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            directory_scope TEXT,
            working_path TEXT,
            FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE SET NULL
        );

        CREATE TABLE IF NOT EXISTS scheduled_task_runs (
            id TEXT PRIMARY KEY,
            task_id TEXT NOT NULL,
            session_id TEXT,
            scheduled_for TEXT NOT NULL,
            started_at TEXT,
            finished_at TEXT,
            status TEXT NOT NULL,
            skip_reason TEXT,
            error TEXT,
            FOREIGN KEY (task_id) REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
            FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE SET NULL
        );

        CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_next_run ON scheduled_tasks(next_run_at);
        CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_task ON scheduled_task_runs(task_id);

        CREATE TABLE IF NOT EXISTS work_tasks (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            title TEXT NOT NULL,
            instruction TEXT NOT NULL,
            agent_kind TEXT NOT NULL,
            provider_id TEXT,
            model TEXT,
            use_worktree INTEGER NOT NULL DEFAULT 1,
            base_branch TEXT,
            worktree_path TEXT,
            work_branch TEXT,
            status TEXT NOT NULL DEFAULT 'todo',
            failure_reason TEXT,
            last_error TEXT,
            run_seq INTEGER NOT NULL DEFAULT 0,
            sort_order INTEGER NOT NULL DEFAULT 0,
            session_id TEXT,
            result_summary TEXT,
            files_changed INTEGER,
            additions INTEGER,
            deletions INTEGER,
            merge_commit TEXT,
            completion_kind TEXT,
            archived_at TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            started_at TEXT,
            settled_at TEXT,
            finished_at TEXT,
            base_sha TEXT,
            directory_scope TEXT,
            working_path TEXT,
            FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS work_task_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            task_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            detail TEXT,
            created_at TEXT NOT NULL,
            FOREIGN KEY (task_id) REFERENCES work_tasks(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS browser_automation_audit (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            created_at TEXT NOT NULL,
            op TEXT NOT NULL,
            tool TEXT,
            browser_id TEXT,
            session_id TEXT,
            actor TEXT NOT NULL DEFAULT 'local',
            ok INTEGER NOT NULL,
            decision TEXT,
            error TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_work_tasks_project ON work_tasks(project_id);
        CREATE INDEX IF NOT EXISTS idx_work_tasks_status ON work_tasks(status);
        CREATE INDEX IF NOT EXISTS idx_work_task_events_task ON work_task_events(task_id);
        ",
    )?;

    let has_scheduled_task_weekly_weekdays: bool = conn
        .prepare("SELECT weekly_weekdays FROM scheduled_tasks LIMIT 0")
        .is_ok();
    // Migration: add work_tasks.base_sha column if missing (合并前的 base 前进保护)
    let has_work_task_base_sha: bool = conn
        .prepare("SELECT base_sha FROM work_tasks LIMIT 0")
        .is_ok();
    if !has_work_task_base_sha {
        let _ = conn.execute("ALTER TABLE work_tasks ADD COLUMN base_sha TEXT", []);
    }

    if !has_scheduled_task_weekly_weekdays {
        let _ = conn.execute(
            "ALTER TABLE scheduled_tasks ADD COLUMN weekly_weekdays TEXT",
            [],
        );
    }

    // Migration: 生成型任务的目录集合与主根在任务创建时冻结（旧任务首次运行时补写）。
    let has_scheduled_task_directory_scope: bool = conn
        .prepare("SELECT directory_scope FROM scheduled_tasks LIMIT 0")
        .is_ok();
    if !has_scheduled_task_directory_scope {
        let _ = conn.execute(
            "ALTER TABLE scheduled_tasks ADD COLUMN directory_scope TEXT",
            [],
        );
    }

    let has_scheduled_task_working_path: bool = conn
        .prepare("SELECT working_path FROM scheduled_tasks LIMIT 0")
        .is_ok();
    if !has_scheduled_task_working_path {
        let _ = conn.execute(
            "ALTER TABLE scheduled_tasks ADD COLUMN working_path TEXT",
            [],
        );
    }

    let has_work_task_directory_scope: bool = conn
        .prepare("SELECT directory_scope FROM work_tasks LIMIT 0")
        .is_ok();
    if !has_work_task_directory_scope {
        let _ = conn.execute("ALTER TABLE work_tasks ADD COLUMN directory_scope TEXT", []);
    }

    let has_work_task_working_path: bool = conn
        .prepare("SELECT working_path FROM work_tasks LIMIT 0")
        .is_ok();
    if !has_work_task_working_path {
        let _ = conn.execute("ALTER TABLE work_tasks ADD COLUMN working_path TEXT", []);
    }

    // Migration: 03 票在审计表上补 tool/actor/decision（旧库缺列时补齐）。
    let has_audit_tool: bool = conn
        .prepare("SELECT tool FROM browser_automation_audit LIMIT 0")
        .is_ok();
    if !has_audit_tool {
        let _ = conn.execute(
            "ALTER TABLE browser_automation_audit ADD COLUMN tool TEXT",
            [],
        );
    }
    let has_audit_actor: bool = conn
        .prepare("SELECT actor FROM browser_automation_audit LIMIT 0")
        .is_ok();
    if !has_audit_actor {
        let _ = conn.execute(
            "ALTER TABLE browser_automation_audit ADD COLUMN actor TEXT NOT NULL DEFAULT 'local'",
            [],
        );
    }
    let has_audit_decision: bool = conn
        .prepare("SELECT decision FROM browser_automation_audit LIMIT 0")
        .is_ok();
    if !has_audit_decision {
        let _ = conn.execute(
            "ALTER TABLE browser_automation_audit ADD COLUMN decision TEXT",
            [],
        );
    }

    // Migration: add mode column if missing
    let has_mode: bool = conn.prepare("SELECT mode FROM sessions LIMIT 0").is_ok();
    if !has_mode {
        let _ = conn.execute(
            "ALTER TABLE sessions ADD COLUMN mode TEXT NOT NULL DEFAULT 'chat'",
            [],
        );
    }

    // Migration: add project_id column if missing
    let has_project_id: bool = conn
        .prepare("SELECT project_id FROM sessions LIMIT 0")
        .is_ok();
    if !has_project_id {
        let _ = conn.execute("ALTER TABLE sessions ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE SET NULL", []);
    }

    // Migration: add agent_kind column if missing
    let has_agent_kind: bool = conn
        .prepare("SELECT agent_kind FROM sessions LIMIT 0")
        .is_ok();
    if !has_agent_kind {
        let _ = conn.execute(
            "ALTER TABLE sessions ADD COLUMN agent_kind TEXT NOT NULL DEFAULT 'claude_code'",
            [],
        );
    }

    // Migration: add reasoning_effort column if missing
    let has_reasoning_effort: bool = conn
        .prepare("SELECT reasoning_effort FROM sessions LIMIT 0")
        .is_ok();
    if !has_reasoning_effort {
        let _ = conn.execute(
            "ALTER TABLE sessions ADD COLUMN reasoning_effort TEXT DEFAULT 'medium'",
            [],
        );
    }

    let has_permission_config: bool = conn
        .prepare("SELECT permission_config FROM sessions LIMIT 0")
        .is_ok();
    if !has_permission_config {
        let _ = conn.execute(
            "ALTER TABLE sessions ADD COLUMN permission_config TEXT NOT NULL DEFAULT ''",
            [],
        );
    }

    let has_plan_mode: bool = conn
        .prepare("SELECT plan_mode FROM sessions LIMIT 0")
        .is_ok();
    if !has_plan_mode {
        let _ = conn.execute(
            "ALTER TABLE sessions ADD COLUMN plan_mode TEXT NOT NULL DEFAULT 'off'",
            [],
        );
    }

    let has_pending_switch_briefing: bool = conn
        .prepare("SELECT pending_switch_briefing FROM sessions LIMIT 0")
        .is_ok();
    if has_pending_switch_briefing {
        let _ = conn.execute(
            "ALTER TABLE sessions DROP COLUMN pending_switch_briefing",
            [],
        );
    }

    let has_origin: bool = conn.prepare("SELECT origin FROM sessions LIMIT 0").is_ok();
    if !has_origin {
        let _ = conn.execute(
            "ALTER TABLE sessions ADD COLUMN origin TEXT NOT NULL DEFAULT 'native'",
            [],
        );
    }

    let has_is_read_only: bool = conn
        .prepare("SELECT is_read_only FROM sessions LIMIT 0")
        .is_ok();
    if !has_is_read_only {
        let _ = conn.execute(
            "ALTER TABLE sessions ADD COLUMN is_read_only INTEGER NOT NULL DEFAULT 0",
            [],
        );
    }

    // Migration: archived_at → is_archived
    let has_archived_at: bool = conn
        .prepare("SELECT archived_at FROM sessions LIMIT 0")
        .is_ok();
    let has_is_archived: bool = conn
        .prepare("SELECT is_archived FROM sessions LIMIT 0")
        .is_ok();
    if has_archived_at && !has_is_archived {
        let _ = conn.execute(
            "ALTER TABLE sessions ADD COLUMN is_archived INTEGER NOT NULL DEFAULT 0",
            [],
        );
        let _ = conn.execute(
            "UPDATE sessions SET is_archived = 1 WHERE archived_at IS NOT NULL",
            [],
        );
        // SQLite doesn't support DROP COLUMN before 3.35; leave archived_at in place
    } else if !has_is_archived {
        let _ = conn.execute(
            "ALTER TABLE sessions ADD COLUMN is_archived INTEGER NOT NULL DEFAULT 0",
            [],
        );
    }

    let has_is_pinned: bool = conn
        .prepare("SELECT is_pinned FROM sessions LIMIT 0")
        .is_ok();
    if !has_is_pinned {
        let _ = conn.execute(
            "ALTER TABLE sessions ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0",
            [],
        );
    }

    let has_working_path: bool = conn
        .prepare("SELECT working_path FROM sessions LIMIT 0")
        .is_ok();
    if !has_working_path {
        let _ = conn.execute("ALTER TABLE sessions ADD COLUMN working_path TEXT", []);
    }

    // Migration: title_locked — 用户手动改名后锁定，原生标题刷新跳过
    let has_title_locked: bool = conn
        .prepare("SELECT title_locked FROM sessions LIMIT 0")
        .is_ok();
    if !has_title_locked {
        let _ = conn.execute(
            "ALTER TABLE sessions ADD COLUMN title_locked INTEGER NOT NULL DEFAULT 0",
            [],
        );
    }

    // Migration: git_branch — 工作路径建立时采样的 Git 分支，悬停卡片直接读库
    let has_git_branch: bool = conn
        .prepare("SELECT git_branch FROM sessions LIMIT 0")
        .is_ok();
    if !has_git_branch {
        let _ = conn.execute("ALTER TABLE sessions ADD COLUMN git_branch TEXT", []);
    }

    // Migration: directory_scope — 生成型会话（定时任务 / Work Task）创建时冻结的
    // 附加目录数组（JSON）。NULL 表示普通会话，每次运行实例重建时按项目当前根现算。
    let has_directory_scope: bool = conn
        .prepare("SELECT directory_scope FROM sessions LIMIT 0")
        .is_ok();
    if !has_directory_scope {
        let _ = conn.execute("ALTER TABLE sessions ADD COLUMN directory_scope TEXT", []);
    }

    // Migration: projects.path → project_roots。主根只保留在 roots 表里，
    // 单一路径列必须删掉——两个真相源迟早会在某个读点破掉。
    let has_project_path: bool = conn.prepare("SELECT path FROM projects LIMIT 0").is_ok();
    if has_project_path {
        conn.execute_batch(
            "INSERT OR IGNORE INTO project_roots (project_id, root_path, position, is_primary)
             SELECT id, path, 0, 1 FROM projects
             WHERE path IS NOT NULL AND trim(path) <> '';
             ALTER TABLE projects DROP COLUMN path;",
        )?;
    }

    // Migration: projects.position — 侧栏项目顺序。老库没有这一列时按现有
    // 展示顺序（updated_at 倒序）回填，升级后列表不跳。
    let has_project_position: bool = conn
        .prepare("SELECT position FROM projects LIMIT 0")
        .is_ok();
    if !has_project_position {
        conn.execute(
            "ALTER TABLE projects ADD COLUMN position INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
        let project_ids: Vec<String> = {
            let mut stmt = conn.prepare(
                "SELECT id FROM projects ORDER BY updated_at DESC, created_at DESC, id ASC",
            )?;
            let ids = stmt
                .query_map([], |row| row.get(0))?
                .collect::<Result<Vec<_>>>()?;
            ids
        };
        for (position, project_id) in project_ids.iter().enumerate() {
            conn.execute(
                "UPDATE projects SET position = ?1 WHERE id = ?2",
                rusqlite::params![position as i64, project_id],
            )?;
        }
    }

    let _ = conn.execute("DROP TABLE IF EXISTS tool_calls", []);
    let _ = conn.execute("DROP TABLE IF EXISTS messages", []);
    // Migration: 死表 turn_artifacts — 产物改为每轮从工具消息重建，此表已无写入方，
    // 但老库里仍残留，这里清掉。
    let _ = conn.execute("DROP TABLE IF EXISTS turn_artifacts", []);

    // Migration: migrate mcp_servers from legacy schema to per-app schema
    // Must run BEFORE subtitle/always_load migrations since those columns
    // are dropped during the table rebuild.
    migrate_mcp_servers_table(conn)?;

    // Migration: add enabled_pi column to mcp_servers if missing
    let has_mcp_enabled_pi: bool = conn
        .prepare("SELECT enabled_pi FROM mcp_servers LIMIT 0")
        .is_ok();
    if !has_mcp_enabled_pi {
        let _ = conn.execute(
            "ALTER TABLE mcp_servers ADD COLUMN enabled_pi INTEGER NOT NULL DEFAULT 0",
            [],
        );
    }

    // Migration: add disk_path column to skills if missing
    let has_disk_path: bool = conn.prepare("SELECT disk_path FROM skills LIMIT 0").is_ok();
    if !has_disk_path {
        let _ = conn.execute("ALTER TABLE skills ADD COLUMN disk_path TEXT", []);
    }

    // Migration: add directory column to skills if missing
    let has_directory: bool = conn.prepare("SELECT directory FROM skills LIMIT 0").is_ok();
    if !has_directory {
        let _ = conn.execute(
            "ALTER TABLE skills ADD COLUMN directory TEXT NOT NULL DEFAULT ''",
            [],
        );
    }

    // Migration: add enabled_pi column to skills if missing
    let has_enabled_pi: bool = conn
        .prepare("SELECT enabled_pi FROM skills LIMIT 0")
        .is_ok();
    if !has_enabled_pi {
        let _ = conn.execute(
            "ALTER TABLE skills ADD COLUMN enabled_pi INTEGER NOT NULL DEFAULT 0",
            [],
        );
    }

    // Migration: migrate skills from legacy `enabled` column to per-app columns
    let has_enabled_claude: bool = conn
        .prepare("SELECT enabled_claude FROM skills LIMIT 0")
        .is_ok();
    if !has_enabled_claude {
        let _ = conn.execute(
            "ALTER TABLE skills ADD COLUMN enabled_claude INTEGER NOT NULL DEFAULT 0",
            [],
        );
        let _ = conn.execute(
            "ALTER TABLE skills ADD COLUMN enabled_codex INTEGER NOT NULL DEFAULT 0",
            [],
        );
        let _ = conn.execute(
            "ALTER TABLE skills ADD COLUMN enabled_gemini INTEGER NOT NULL DEFAULT 0",
            [],
        );
        let _ = conn.execute(
            "ALTER TABLE skills ADD COLUMN enabled_opencode INTEGER NOT NULL DEFAULT 0",
            [],
        );
        // Migrate data: skills that were previously enabled get claude enabled
        let _ = conn.execute(
            "UPDATE skills SET enabled_claude = 1 WHERE enabled = 1 AND enabled_claude = 0",
            [],
        );
    }

    // 创建索引（在所有迁移之后，确保列存在）
    conn.execute_batch(
        "
        CREATE INDEX IF NOT EXISTS idx_sessions_project_id ON sessions(project_id);
        CREATE INDEX IF NOT EXISTS idx_session_lineage_parent_session_id ON session_lineage(parent_session_id);
        CREATE INDEX IF NOT EXISTS idx_agent_session_mappings_app_session_id ON agent_session_mappings(app_session_id);
        CREATE INDEX IF NOT EXISTS idx_session_sources_app_session_id ON session_sources(app_session_id);
        CREATE INDEX IF NOT EXISTS idx_session_event_snapshots_session_id ON session_event_snapshots(session_id);
        CREATE INDEX IF NOT EXISTS idx_session_event_snapshots_event_id ON session_event_snapshots(session_id, event_id);
        CREATE INDEX IF NOT EXISTS idx_session_subagent_events_event_id ON session_subagent_events(session_id, subagent_id, event_id);
        "
    )?;

    let _ = conn.execute_batch("DROP TABLE IF EXISTS session_message_attachments;");

    conn.execute_batch(
        "
        DROP TABLE IF EXISTS session_runtime_switches;
        DROP TABLE IF EXISTS session_kind_model_selections;
        CREATE TABLE IF NOT EXISTS session_native_sessions (
            session_id TEXT NOT NULL,
            agent_kind TEXT NOT NULL,
            agent_session_id TEXT NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY (session_id, agent_kind, agent_session_id),
            FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_session_native_sessions_session_id
            ON session_native_sessions(session_id);
        CREATE TABLE IF NOT EXISTS companion_paired_devices (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL DEFAULT '',
            token_hash TEXT NOT NULL UNIQUE,
            paired_at TEXT NOT NULL,
            last_seen_at TEXT
        );
        INSERT OR IGNORE INTO session_native_sessions (
            session_id, agent_kind, agent_session_id, created_at
        )
        SELECT app_session_id, agent_kind, agent_session_id, created_at
        FROM agent_session_mappings;
        ",
    )?;

    Ok(())
}

fn migrate_mcp_servers_table(conn: &Connection) -> Result<()> {
    let has_server_config = conn
        .prepare("SELECT server_config FROM mcp_servers LIMIT 0")
        .is_ok();

    if has_server_config {
        // Already on new schema — ensure description column exists
        let has_description = conn
            .prepare("SELECT description FROM mcp_servers LIMIT 0")
            .is_ok();
        if !has_description {
            conn.execute(
                "ALTER TABLE mcp_servers ADD COLUMN description TEXT NOT NULL DEFAULT ''",
                [],
            )?;
        }
        return Ok(());
    }

    // No legacy enabled column either — fresh DB before any rows were inserted
    let has_legacy_enabled = conn
        .prepare("SELECT enabled FROM mcp_servers LIMIT 0")
        .is_ok();
    if !has_legacy_enabled {
        return Ok(());
    }

    conn.execute_batch(
        r#"
        ALTER TABLE mcp_servers RENAME TO mcp_servers_legacy;

        CREATE TABLE mcp_servers (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            server_config TEXT NOT NULL,
            enabled_claude INTEGER NOT NULL DEFAULT 0,
            enabled_codex INTEGER NOT NULL DEFAULT 0,
            enabled_gemini INTEGER NOT NULL DEFAULT 0,
            enabled_opencode INTEGER NOT NULL DEFAULT 0,
            enabled_pi INTEGER NOT NULL DEFAULT 0
        );

        INSERT INTO mcp_servers (
            id, name, description, server_config,
            enabled_claude, enabled_codex, enabled_gemini, enabled_opencode, enabled_pi
        )
        SELECT
            id,
            name,
            COALESCE(description, ''),
            transport_config,
            CASE WHEN enabled = 1 THEN 1 ELSE 0 END,
            0,
            0,
            0,
            0
        FROM mcp_servers_legacy;

        DROP TABLE mcp_servers_legacy;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_mcp_servers_name ON mcp_servers(name);
        "#,
    )?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::initialize_database;
    use rusqlite::Connection;

    #[test]
    fn migrates_sessions_agent_kind_with_default() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "
            CREATE TABLE sessions (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                provider_id TEXT,
                model TEXT,
                project_id TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            ",
        )
        .unwrap();

        conn.execute(
            "INSERT INTO sessions (id, title, provider_id, model, project_id, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            rusqlite::params![
                "session-1",
                "Test Session",
                Option::<String>::None,
                Option::<String>::None,
                Option::<String>::None,
                "2026-01-01T00:00:00Z",
                "2026-01-01T00:00:00Z"
            ],
        )
        .unwrap();

        initialize_database(&conn).unwrap();

        let agent_kind: String = conn
            .query_row(
                "SELECT agent_kind FROM sessions WHERE id = ?1",
                ["session-1"],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(agent_kind, "claude_code");
    }

    #[test]
    fn migrates_sessions_git_branch_column() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "
            CREATE TABLE sessions (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                agent_kind TEXT NOT NULL DEFAULT 'claude_code',
                mode TEXT NOT NULL DEFAULT 'chat',
                working_path TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            INSERT INTO sessions (id, title, agent_kind, mode, working_path, created_at, updated_at)
            VALUES ('session-1', 'Legacy', 'opencode', 'agent', 'D:/project/codeMUX', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
            ",
        )
        .unwrap();

        initialize_database(&conn).unwrap();

        // 升级前建的老会话没有采过分支：列存在但为空，前端据此回退实时查询。
        let branch: Option<String> = conn
            .query_row(
                "SELECT git_branch FROM sessions WHERE id = 'session-1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(branch, None);
    }

    #[test]
    fn drops_the_retired_turn_artifacts_table() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "
            CREATE TABLE sessions (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                agent_kind TEXT NOT NULL DEFAULT 'claude_code',
                mode TEXT NOT NULL DEFAULT 'chat',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE turn_artifacts (
                id TEXT PRIMARY KEY,
                app_session_id TEXT NOT NULL,
                turn_ordinal INTEGER NOT NULL,
                project_path TEXT NOT NULL,
                summary_json TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            ",
        )
        .unwrap();

        initialize_database(&conn).unwrap();

        // 产物改为每轮从工具消息重建，老库里的残留表必须被清掉。
        let remaining: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'turn_artifacts'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(remaining, 0);
    }

    #[test]
    fn migrates_sessions_permission_snapshot_columns_with_safe_defaults() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "
            CREATE TABLE sessions (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                agent_kind TEXT NOT NULL DEFAULT 'claude_code',
                provider_id TEXT,
                model TEXT,
                mode TEXT NOT NULL DEFAULT 'chat',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at)
            VALUES ('session-1', 'Legacy', 'codex', 'agent', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
            ",
        )
        .unwrap();

        initialize_database(&conn).unwrap();

        let row = conn
            .query_row(
                "SELECT permission_config, plan_mode FROM sessions WHERE id = 'session-1'",
                [],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .unwrap();

        assert_eq!(row.0, "");
        assert_eq!(row.1, "off");
    }

    #[test]
    fn migrates_sessions_pinned_column_with_default_false() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "
            CREATE TABLE sessions (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                agent_kind TEXT NOT NULL DEFAULT 'codex',
                mode TEXT NOT NULL DEFAULT 'agent',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at)
            VALUES ('session-1', 'Legacy', 'codex', 'agent', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
            ",
        )
        .unwrap();

        initialize_database(&conn).unwrap();

        let is_pinned: i64 = conn
            .query_row(
                "SELECT is_pinned FROM sessions WHERE id = 'session-1'",
                [],
                |row| row.get(0),
            )
            .unwrap();

        assert_eq!(is_pinned, 0);
    }

    #[test]
    fn migrates_sessions_title_locked_column_with_default_false() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "
            CREATE TABLE sessions (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                agent_kind TEXT NOT NULL DEFAULT 'codex',
                mode TEXT NOT NULL DEFAULT 'agent',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at)
            VALUES ('session-1', 'Legacy', 'codex', 'agent', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
            ",
        )
        .unwrap();

        initialize_database(&conn).unwrap();

        let title_locked: i64 = conn
            .query_row(
                "SELECT title_locked FROM sessions WHERE id = 'session-1'",
                [],
                |row| row.get(0),
            )
            .unwrap();

        assert_eq!(title_locked, 0);
    }

    #[test]
    fn migrates_legacy_mcp_rows_to_per_app_columns() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE mcp_servers (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                description TEXT DEFAULT '',
                transport_type TEXT NOT NULL,
                transport_config TEXT NOT NULL,
                always_load INTEGER NOT NULL DEFAULT 0,
                enabled INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                subtitle TEXT DEFAULT ''
            );

            INSERT INTO mcp_servers (
                id, name, description, transport_type, transport_config,
                always_load, enabled, created_at, updated_at, subtitle
            ) VALUES (
                'fetch',
                'fetch',
                'legacy row',
                'stdio',
                '{"type":"stdio","command":"npx","args":["-y","@modelcontextprotocol/server-fetch"]}',
                1,
                1,
                '2026-06-01T00:00:00Z',
                '2026-06-01T00:00:00Z',
                'old subtitle'
            );
            "#,
        )
        .unwrap();

        initialize_database(&conn).unwrap();

        let row = conn
            .query_row(
                "SELECT description, server_config, enabled_claude, enabled_codex, enabled_gemini, enabled_opencode
                 FROM mcp_servers WHERE id = 'fetch'",
                [],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, i64>(3)?,
                        row.get::<_, i64>(4)?,
                        row.get::<_, i64>(5)?,
                    ))
                },
            )
            .unwrap();

        assert_eq!(row.0, "legacy row");
        assert_eq!(
            row.1,
            r#"{"type":"stdio","command":"npx","args":["-y","@modelcontextprotocol/server-fetch"]}"#
        );
        assert_eq!(row.2, 1);
        assert_eq!(row.3, 0);
        assert_eq!(row.4, 0);
        assert_eq!(row.5, 0);
    }

    #[test]
    fn drops_legacy_message_tables_and_creates_agent_session_mappings() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "
            CREATE TABLE messages (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                role TEXT NOT NULL,
                content TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE TABLE tool_calls (
                id TEXT PRIMARY KEY,
                message_id TEXT NOT NULL,
                tool_name TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            ",
        )
        .unwrap();

        initialize_database(&conn).unwrap();

        assert!(conn
            .prepare("SELECT app_session_id FROM agent_session_mappings LIMIT 0")
            .is_ok());
        assert!(conn.prepare("SELECT id FROM messages LIMIT 0").is_err());
        assert!(conn.prepare("SELECT id FROM tool_calls LIMIT 0").is_err());
    }

    #[test]
    fn migrates_skills_enabled_to_per_app_columns() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "
            CREATE TABLE skills (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL UNIQUE,
                display_name TEXT,
                description TEXT,
                source_repo TEXT,
                source_path TEXT,
                version TEXT,
                installed_at TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                is_builtin INTEGER NOT NULL DEFAULT 0
            );
            INSERT INTO skills (id, name, display_name, description, installed_at, enabled, is_builtin)
            VALUES ('skill-1', 'skill-one', NULL, NULL, '2026-01-01T00:00:00Z', 1, 0);
            INSERT INTO skills (id, name, display_name, description, installed_at, enabled, is_builtin)
            VALUES ('skill-2', 'skill-two', NULL, NULL, '2026-01-01T00:00:00Z', 0, 0);
            ",
        )
        .unwrap();

        initialize_database(&conn).unwrap();

        // Verify all 4 per-app columns exist
        assert!(conn
            .prepare("SELECT enabled_claude FROM skills LIMIT 0")
            .is_ok());
        assert!(conn
            .prepare("SELECT enabled_codex FROM skills LIMIT 0")
            .is_ok());
        assert!(conn
            .prepare("SELECT enabled_gemini FROM skills LIMIT 0")
            .is_ok());
        assert!(conn
            .prepare("SELECT enabled_opencode FROM skills LIMIT 0")
            .is_ok());

        // Verify enabled_claude inherited the legacy `enabled` value
        let row1: i64 = conn
            .query_row(
                "SELECT enabled_claude FROM skills WHERE id = 'skill-1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(row1, 1);

        let row2: i64 = conn
            .query_row(
                "SELECT enabled_claude FROM skills WHERE id = 'skill-2'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(row2, 0);

        // Other per-app columns should remain 0 after migration
        let other_apps: (i64, i64, i64) = conn
            .query_row(
                "SELECT enabled_codex, enabled_gemini, enabled_opencode FROM skills WHERE id = 'skill-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(other_apps.0, 0);
        assert_eq!(other_apps.1, 0);
        assert_eq!(other_apps.2, 0);
    }

    #[test]
    fn migrates_project_path_into_the_primary_root_and_drops_the_column() {
        let conn = Connection::open_in_memory().unwrap();
        // 老库：项目只有单一路径列。
        conn.execute_batch(
            "CREATE TABLE projects (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                path TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            INSERT INTO projects VALUES ('p1', 'Demo', '/tmp/demo', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
            INSERT INTO projects VALUES ('p2', 'Empty', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');",
        )
        .unwrap();

        initialize_database(&conn).unwrap();

        let roots: Vec<(String, i64, i64)> = {
            let mut stmt = conn
                .prepare("SELECT root_path, position, is_primary FROM project_roots ORDER BY project_id, position")
                .unwrap();
            stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
                .unwrap()
                .collect::<std::result::Result<Vec<_>, _>>()
                .unwrap()
        };
        assert_eq!(roots, vec![("/tmp/demo".to_string(), 0, 1)]);
        // 单一路径列必须消失：不能再有第二真相源。
        assert!(conn.prepare("SELECT path FROM projects LIMIT 0").is_err());
    }

    #[test]
    fn migrates_projects_position_by_current_display_order() {
        let conn = Connection::open_in_memory().unwrap();
        // 老库：没有 position 列，展示顺序由 updated_at 倒序决定。
        conn.execute_batch(
            "CREATE TABLE projects (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            INSERT INTO projects VALUES ('old', 'Old', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
            INSERT INTO projects VALUES ('new', 'New', '2026-01-02T00:00:00Z', '2026-03-01T00:00:00Z');
            INSERT INTO projects VALUES ('mid', 'Mid', '2026-01-03T00:00:00Z', '2026-02-01T00:00:00Z');",
        )
        .unwrap();

        initialize_database(&conn).unwrap();

        let positions: Vec<(String, i64)> = {
            let mut stmt = conn
                .prepare("SELECT id, position FROM projects ORDER BY position ASC")
                .unwrap();
            stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
                .unwrap()
                .collect::<std::result::Result<Vec<_>, _>>()
                .unwrap()
        };
        assert_eq!(
            positions,
            vec![
                ("new".to_string(), 0),
                ("mid".to_string(), 1),
                ("old".to_string(), 2),
            ]
        );
    }

    #[test]
    fn fresh_database_has_project_roots_and_session_directory_scope() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();

        assert!(conn.prepare("SELECT path FROM projects LIMIT 0").is_err());
        assert!(conn
            .prepare("SELECT position FROM projects LIMIT 0")
            .is_ok());
        assert!(conn
            .prepare("SELECT root_path FROM project_roots LIMIT 0")
            .is_ok());
        assert!(conn
            .prepare("SELECT directory_scope FROM sessions LIMIT 0")
            .is_ok());
    }
}
