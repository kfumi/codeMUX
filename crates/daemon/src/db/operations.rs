use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::config::types::AgentKind;
use std::str::FromStr;

fn validate_agent_kind(value: &str) -> Result<AgentKind> {
    AgentKind::from_str(value).map_err(|message| {
        rusqlite::Error::FromSqlConversionFailure(
            0,
            rusqlite::types::Type::Text,
            Box::new(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                message,
            )),
        )
    })
}

const SESSION_LIST_SELECT: &str = "id, title, agent_kind, provider_id, model, reasoning_effort, mode, permission_config, plan_mode, project_id, origin, is_read_only, is_archived, is_pinned, created_at, updated_at, working_path, git_branch, (SELECT parent_session_id FROM session_lineage WHERE child_session_id = sessions.id)";

fn map_session_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Session> {
    Ok(Session {
        id: row.get(0)?,
        title: row.get(1)?,
        agent_kind: validate_agent_kind(&row.get::<_, String>(2)?)?,
        provider_id: row.get(3)?,
        model: row.get(4)?,
        reasoning_effort: row.get(5)?,
        mode: row.get(6)?,
        permission_config: row.get(7)?,
        plan_mode: row.get(8)?,
        project_id: row.get(9)?,
        origin: row.get(10)?,
        is_read_only: row.get::<_, i32>(11)? != 0,
        is_archived: row.get::<_, i32>(12)? != 0,
        is_pinned: row.get::<_, i32>(13)? != 0,
        created_at: row.get(14)?,
        updated_at: row.get(15)?,
        working_path: row.get(16)?,
        git_branch: row.get(17)?,
        parent_session_id: row.get(18)?,
    })
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRoot {
    pub path: String,
    pub position: i64,
    pub is_primary: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub roots: Vec<ProjectRoot>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Session {
    pub id: String,
    pub title: String,
    pub agent_kind: AgentKind,
    pub provider_id: Option<String>,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub mode: Option<String>,
    pub permission_config: Option<String>,
    pub plan_mode: Option<String>,
    pub project_id: Option<String>,
    pub origin: String,
    pub is_read_only: bool,
    pub is_archived: bool,
    pub is_pinned: bool,
    pub working_path: Option<String>,
    /// 工作路径建立时所在的分支；悬停卡片直接读它，只有历史会话才回退实时查询。
    pub git_branch: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub parent_session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeSessionRef {
    pub agent_kind: AgentKind,
    pub agent_session_id: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct AgentSessionMapping {
    pub app_session_id: String,
    pub agent_kind: AgentKind,
    pub agent_session_id: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ImportedSessionSource {
    pub app_session_id: String,
    pub agent_kind: AgentKind,
    pub agent_session_id: String,
    pub source_locator: String,
    pub source_fingerprint: String,
    pub source_modified_at: Option<String>,
    pub cwd: Option<String>,
    pub snapshot_version: i32,
    pub imported_at: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ImportedSessionSnapshot {
    pub agent_kind: AgentKind,
    pub agent_session_id: String,
    pub title: String,
    pub created_at: String,
    pub updated_at: String,
    pub project_id: Option<String>,
    pub source_locator: String,
    pub source_fingerprint: String,
    pub source_modified_at: Option<String>,
    pub cwd: Option<String>,
    pub events: Vec<Value>,
}

/// 项目根的规范形式：去掉首尾空白与末尾分隔符。驱动器根 `/`、`C:\` 保持可读形态。
fn normalize_project_root(path: &str) -> String {
    let trimmed = path.trim();
    let stripped = trimmed.trim_end_matches(['/', '\\']);
    if stripped.is_empty() {
        return trimmed.to_string();
    }
    if stripped.ends_with(':') {
        let separator = if trimmed.contains('\\') { '\\' } else { '/' };
        return format!("{}{}", stripped, separator);
    }
    stripped.to_string()
}

/// 项目内去重键：统一分隔符；Windows 下大小写不敏感。
pub(crate) fn project_root_key(path: &str) -> String {
    let unified = normalize_project_root(path).replace('\\', "/");
    if cfg!(windows) {
        unified.to_lowercase()
    } else {
        unified
    }
}

fn normalize_project_roots(roots: &[String]) -> Result<Vec<String>> {
    let mut normalized = Vec::with_capacity(roots.len());
    let mut seen = std::collections::HashSet::new();
    for root in roots {
        let path = normalize_project_root(root);
        if path.is_empty() {
            continue;
        }
        if seen.insert(project_root_key(&path)) {
            normalized.push(path);
        }
    }
    if normalized.is_empty() {
        return Err(rusqlite::Error::InvalidParameterName(
            "项目至少需要一个源文件夹".to_string(),
        ));
    }
    Ok(normalized)
}

fn write_project_roots(
    conn: &Connection,
    project_id: &str,
    roots: &[String],
    primary: &str,
) -> Result<()> {
    conn.execute(
        "DELETE FROM project_roots WHERE project_id = ?1",
        params![project_id],
    )?;
    let primary_key = project_root_key(primary);
    for (index, path) in roots.iter().enumerate() {
        let is_primary = project_root_key(path) == primary_key;
        conn.execute(
            "INSERT INTO project_roots (project_id, root_path, position, is_primary) VALUES (?1, ?2, ?3, ?4)",
            params![project_id, path, index as i64, if is_primary { 1 } else { 0 }],
        )?;
    }
    Ok(())
}

pub fn create_project(conn: &Connection, name: &str, roots: &[String]) -> Result<Project> {
    create_project_with_primary(conn, name, roots, None)
}

/// 创建项目；`primary_root` 显式指定主根时保持 `roots` 的添加顺序不变。
/// 未指定时沿用旧契约：第一个根为主根。
pub fn create_project_with_primary(
    conn: &Connection,
    name: &str,
    roots: &[String],
    primary_root: Option<&str>,
) -> Result<Project> {
    let roots = normalize_project_roots(roots)?;
    let id = Uuid::new_v4().to_string();
    let now = Utc::now().to_rfc3339();
    let primary = match primary_root.map(normalize_project_root) {
        Some(requested) => {
            let requested_key = project_root_key(&requested);
            roots
                .iter()
                .find(|path| project_root_key(path) == requested_key)
                .cloned()
                .ok_or_else(|| {
                    rusqlite::Error::InvalidParameterName("主根必须是项目根之一".to_string())
                })?
        }
        None => roots[0].clone(),
    };
    let primary_key = project_root_key(&primary);

    let tx = conn.unchecked_transaction()?;
    // 新项目插到最前，保持现有「新项目在顶部」的直觉；重排时再归一化成 0..n-1。
    let position: i64 = tx.query_row(
        "SELECT COALESCE(MIN(position), 0) - 1 FROM projects",
        [],
        |row| row.get(0),
    )?;
    tx.execute(
        "INSERT INTO projects (id, name, position, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![id, name, position, now, now],
    )?;
    write_project_roots(&tx, &id, &roots, &primary)?;
    tx.commit()?;

    Ok(Project {
        id,
        name: name.to_string(),
        roots: roots
            .into_iter()
            .enumerate()
            .map(|(position, path)| ProjectRoot {
                is_primary: project_root_key(&path) == primary_key,
                path,
                position: position as i64,
            })
            .collect(),
        created_at: now.clone(),
        updated_at: now,
    })
}

pub fn get_project_roots(conn: &Connection, project_id: &str) -> Result<Vec<ProjectRoot>> {
    let mut stmt = conn.prepare(
        "SELECT root_path, position, is_primary FROM project_roots WHERE project_id = ?1 ORDER BY position ASC, root_path ASC",
    )?;
    let roots = stmt
        .query_map([project_id], |row| {
            Ok(ProjectRoot {
                path: row.get(0)?,
                position: row.get(1)?,
                is_primary: row.get::<_, i32>(2)? != 0,
            })
        })?
        .collect::<Result<Vec<_>>>()?;
    Ok(roots)
}

/// 项目主根。主根只存在于 `project_roots`，这是唯一的读取入口。
pub fn get_primary_root(conn: &Connection, project_id: &str) -> Result<Option<String>> {
    let primary = conn
        .query_row(
            "SELECT root_path FROM project_roots WHERE project_id = ?1 AND is_primary = 1 ORDER BY position ASC LIMIT 1",
            [project_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    if primary.is_some() {
        return Ok(primary);
    }
    // 兜底：老数据或异常写入没有主根标记时，顺序最小者为事实主根。
    conn.query_row(
        "SELECT root_path FROM project_roots WHERE project_id = ?1 ORDER BY position ASC, root_path ASC LIMIT 1",
        [project_id],
        |row| row.get::<_, String>(0),
    )
    .optional()
}

/// 生成型任务创建时冻结的项目根全集（JSON 数组）。
///
/// 任务行保存全集、会话创建时再减去实际 cwd：这样任务创建后主根变化、
/// 或 worktree 回退到主根时，附加目录仍与本次会话的落点一致。
pub fn frozen_root_scope(conn: &Connection, project_id: &str) -> Result<Option<String>> {
    let roots = get_project_roots(conn, project_id)?;
    if roots.is_empty() {
        return Ok(None);
    }
    let scope: Vec<String> = roots.into_iter().map(|root| root.path).collect();
    serde_json::to_string(&scope)
        .map(Some)
        .map_err(|error| rusqlite::Error::InvalidParameterName(error.to_string()))
}

/// 从冻结的根全集里去掉会话实际工作目录；工作目录不在根内时原样保留。
pub fn directory_scope_excluding(
    scope: Option<&str>,
    working_path: Option<&str>,
) -> Option<String> {
    let scope = scope?;
    let Ok(roots) = serde_json::from_str::<Vec<String>>(scope) else {
        return Some(scope.to_string());
    };
    let excluded_key = working_path
        .filter(|value| !value.trim().is_empty())
        .map(project_root_key);
    let filtered: Vec<String> = roots
        .into_iter()
        .filter(|path| {
            let key = project_root_key(path);
            excluded_key.as_deref() != Some(key.as_str())
        })
        .collect();
    serde_json::to_string(&filtered).ok()
}

/// 生成型会话（定时任务 / Work Task）创建时冻结的附加目录：
/// 项目当前全部根减去该会话自己的工作目录（未指定时按主根算）。
///
/// 空集合也要写成 `"[]"`：`NULL` 的语义是「普通会话，运行时现算」，
/// 冻结成空集的生成型会话必须保持空集，不能因为项目后来加根而漂移。
#[cfg(test)]
pub fn frozen_directory_scope(
    conn: &Connection,
    project_id: &str,
    working_path: Option<&str>,
) -> Result<Option<String>> {
    let roots = frozen_root_scope(conn, project_id)?;
    let working_path = match working_path.filter(|value| !value.trim().is_empty()) {
        Some(path) => Some(path.to_string()),
        None => get_primary_root(conn, project_id)?,
    };
    Ok(directory_scope_excluding(
        roots.as_deref(),
        working_path.as_deref(),
    ))
}

pub fn get_project(conn: &Connection, project_id: &str) -> Result<Option<Project>> {
    let row = conn
        .query_row(
            "SELECT id, name, created_at, updated_at FROM projects WHERE id = ?1 LIMIT 1",
            [project_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                ))
            },
        )
        .optional()?;
    let Some((id, name, created_at, updated_at)) = row else {
        return Ok(None);
    };
    Ok(Some(Project {
        roots: get_project_roots(conn, &id)?,
        id,
        name,
        created_at,
        updated_at,
    }))
}

pub fn get_all_projects(conn: &Connection) -> Result<Vec<Project>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, created_at, updated_at FROM projects \
         ORDER BY position ASC, updated_at DESC, created_at DESC, id ASC",
    )?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
            ))
        })?
        .collect::<Result<Vec<_>>>()?;

    rows.into_iter()
        .map(|(id, name, created_at, updated_at)| {
            Ok(Project {
                roots: get_project_roots(conn, &id)?,
                id,
                name,
                created_at,
                updated_at,
            })
        })
        .collect()
}

/// 按 ids 顺序重写项目位置（0..n-1）。
///
/// - 不存在的 id 与重复 id 忽略；
/// - 未列出的项目（并发新建）按原顺序追加到末尾，保证 `position` 不重复；
/// - 只改 `position`，不碰 `updated_at`，否则旧的「最后修改优先」兜底会冲掉手工顺序。
pub fn reorder_projects(conn: &Connection, ids: &[String]) -> Result<()> {
    let tx = conn.unchecked_transaction()?;
    let mut existing: Vec<String> = {
        let mut stmt = tx.prepare(
            "SELECT id FROM projects ORDER BY position ASC, updated_at DESC, created_at DESC, id ASC",
        )?;
        let ids = stmt
            .query_map([], |row| row.get(0))?
            .collect::<Result<Vec<_>>>()?;
        ids
    };

    let mut seen = std::collections::HashSet::new();
    let mut ordered: Vec<String> = Vec::with_capacity(existing.len());
    for id in ids {
        if !seen.insert(id.clone()) {
            continue;
        }
        if existing.iter().any(|candidate| candidate == id) {
            ordered.push(id.clone());
        }
    }
    existing.retain(|id| !seen.contains(id));
    ordered.extend(existing);

    for (position, project_id) in ordered.iter().enumerate() {
        tx.execute(
            "UPDATE projects SET position = ?1 WHERE id = ?2",
            params![position as i64, project_id],
        )?;
    }
    tx.commit()?;
    Ok(())
}

#[derive(Debug, Clone, Default)]
pub struct ProjectUpdate<'a> {
    pub name: Option<&'a str>,
    /// 完整的期望根集合（按顺序）。缺省表示不改根。
    pub roots: Option<&'a [String]>,
    pub primary_root: Option<&'a str>,
}

/// 编辑项目名称、根集合与主根。移除主根且未显式指定新主根时，顺序最小的剩余根继任。
pub fn update_project(
    conn: &Connection,
    project_id: &str,
    update: ProjectUpdate<'_>,
) -> Result<Option<Project>> {
    let Some(existing) = get_project(conn, project_id)? else {
        return Ok(None);
    };

    let roots = match update.roots {
        Some(roots) => normalize_project_roots(roots)?,
        None => existing
            .roots
            .iter()
            .map(|root| root.path.clone())
            .collect(),
    };
    if roots.is_empty() {
        return Err(rusqlite::Error::InvalidParameterName(
            "项目至少需要一个源文件夹".to_string(),
        ));
    }

    let requested_primary = update.primary_root.map(project_root_key);
    let current_primary_key = existing
        .roots
        .iter()
        .find(|root| root.is_primary)
        .map(|root| project_root_key(&root.path));
    let primary = match requested_primary {
        Some(requested) => roots
            .iter()
            .find(|root| project_root_key(root) == requested)
            .cloned()
            .ok_or_else(|| {
                rusqlite::Error::InvalidParameterName("主根必须是项目的源文件夹之一".to_string())
            })?,
        None => current_primary_key
            .and_then(|current| {
                roots
                    .iter()
                    .find(|root| project_root_key(root) == current)
                    .cloned()
            })
            .unwrap_or_else(|| roots[0].clone()),
    };

    let name = update.name.unwrap_or(&existing.name);
    let now = Utc::now().to_rfc3339();
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "UPDATE projects SET name = ?1, updated_at = ?2 WHERE id = ?3",
        params![name, now, project_id],
    )?;
    write_project_roots(&tx, project_id, &roots, &primary)?;
    tx.commit()?;

    get_project(conn, project_id)
}

pub fn delete_project(conn: &Connection, project_id: &str) -> Result<()> {
    // 先删除该项目下的所有会话（含已归档），外键 CASCADE 会清理 agent_session_mappings
    conn.execute(
        "DELETE FROM sessions WHERE project_id = ?1",
        params![project_id],
    )?;
    conn.execute(
        "DELETE FROM project_roots WHERE project_id = ?1",
        params![project_id],
    )?;
    // 再删除项目本身
    conn.execute("DELETE FROM projects WHERE id = ?1", params![project_id])?;
    Ok(())
}

pub fn create_session_with_mode_and_permissions(
    conn: &Connection,
    title: &str,
    agent_kind: AgentKind,
    mode: &str,
    permission_config: Option<&str>,
    plan_mode: Option<&str>,
    model: Option<&str>,
) -> Result<Session> {
    let id = Uuid::new_v4().to_string();
    let now = Utc::now().to_rfc3339();
    let permission_config = permission_config.unwrap_or("");
    let plan_mode = plan_mode.unwrap_or("off");

    conn.execute(
        "INSERT INTO sessions (id, title, agent_kind, mode, model, permission_config, plan_mode, reasoning_effort, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'high', ?8, ?9)",
        params![id, title, agent_kind.as_str(), mode, model, permission_config, plan_mode, now, now],
    )?;

    Ok(Session {
        id,
        title: title.to_string(),
        agent_kind,
        provider_id: None,
        model: model.map(str::to_string),
        reasoning_effort: Some("high".to_string()),
        mode: Some(mode.to_string()),
        permission_config: Some(permission_config.to_string()),
        plan_mode: Some(plan_mode.to_string()),
        project_id: None,
        origin: "native".to_string(),
        is_read_only: false,
        is_archived: false,
        is_pinned: false,
        working_path: None,
        git_branch: None,
        created_at: now.clone(),
        updated_at: now,
        parent_session_id: None,
    })
}

#[allow(clippy::too_many_arguments)]
pub fn create_session_for_project_with_permissions(
    conn: &Connection,
    title: &str,
    agent_kind: AgentKind,
    mode: &str,
    project_id: &str,
    permission_config: Option<&str>,
    plan_mode: Option<&str>,
    model: Option<&str>,
) -> Result<Session> {
    let id = Uuid::new_v4().to_string();
    let now = Utc::now().to_rfc3339();
    let permission_config = permission_config.unwrap_or("");
    let plan_mode = plan_mode.unwrap_or("off");
    // 会话工作目录在创建时写入主根，之后独立于项目：主根变更不回溯改写已有会话。
    let working_path = get_primary_root(conn, project_id)?;

    conn.execute(
        "INSERT INTO sessions (id, title, agent_kind, mode, project_id, model, permission_config, plan_mode, reasoning_effort, working_path, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'high', ?9, ?10, ?11)",
        params![id, title, agent_kind.as_str(), mode, project_id, model, permission_config, plan_mode, working_path, now, now],
    )?;

    Ok(Session {
        id,
        title: title.to_string(),
        agent_kind,
        provider_id: None,
        model: model.map(str::to_string),
        reasoning_effort: Some("high".to_string()),
        mode: Some(mode.to_string()),
        permission_config: Some(permission_config.to_string()),
        plan_mode: Some(plan_mode.to_string()),
        project_id: Some(project_id.to_string()),
        origin: "native".to_string(),
        is_read_only: false,
        is_archived: false,
        is_pinned: false,
        working_path,
        git_branch: None,
        created_at: now.clone(),
        updated_at: now,
        parent_session_id: None,
    })
}

/// 生成型会话：`working_path` 由任务创建时冻结的主根传入。
/// None 表示调用方仍按项目当前主根解析（旧调用方与兼容路径）。
#[allow(clippy::too_many_arguments)]
pub fn create_generated_session_for_project(
    conn: &Connection,
    title: &str,
    agent_kind: AgentKind,
    mode: &str,
    project_id: &str,
    permission_config: Option<&str>,
    plan_mode: Option<&str>,
    model: Option<&str>,
    working_path: Option<&str>,
    directory_scope: Option<&str>,
) -> Result<Session> {
    let id = Uuid::new_v4().to_string();
    let now = Utc::now().to_rfc3339();
    let permission_config = permission_config.unwrap_or("");
    let plan_mode = plan_mode.unwrap_or("off");
    // 生成型会话绑定任务创建时冻结的主根；旧调用方回落到项目当前主根。
    let working_path = match working_path.filter(|value| !value.trim().is_empty()) {
        Some(path) => Some(path.to_string()),
        None => get_primary_root(conn, project_id)?,
    };

    conn.execute(
        "INSERT INTO sessions (id, title, agent_kind, mode, project_id, model, permission_config, plan_mode, reasoning_effort, working_path, origin, directory_scope, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'high', ?9, 'scheduled', ?10, ?11, ?11)",
        params![id, title, agent_kind.as_str(), mode, project_id, model, permission_config, plan_mode, working_path, directory_scope, now],
    )?;

    Ok(Session {
        id,
        title: title.to_string(),
        agent_kind,
        provider_id: None,
        model: model.map(str::to_string),
        reasoning_effort: Some("high".to_string()),
        mode: Some(mode.to_string()),
        permission_config: Some(permission_config.to_string()),
        plan_mode: Some(plan_mode.to_string()),
        project_id: Some(project_id.to_string()),
        origin: "scheduled".to_string(),
        is_read_only: false,
        is_archived: false,
        is_pinned: false,
        working_path,
        git_branch: None,
        created_at: now.clone(),
        updated_at: now,
        parent_session_id: None,
    })
}

pub fn get_session(conn: &Connection, session_id: &str) -> Result<Option<Session>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {SESSION_LIST_SELECT} FROM sessions WHERE id = ?1 LIMIT 1"
    ))?;
    let mut rows = stmt.query([session_id])?;
    let Some(row) = rows.next()? else {
        return Ok(None);
    };
    Ok(Some(map_session_row(row)?))
}

pub fn create_forked_session(
    conn: &mut Connection,
    source_session_id: &str,
    child_agent_session_id: &str,
    fork_event_id: &str,
    fork_provider_message_id: Option<&str>,
    title: &str,
) -> Result<Session> {
    let source = get_session(conn, source_session_id)?
        .ok_or_else(|| rusqlite::Error::QueryReturnedNoRows)?;
    let child_id = Uuid::new_v4().to_string();
    let now = Utc::now().to_rfc3339();

    let tx = conn.transaction()?;
    tx.execute(
        "INSERT INTO sessions (
            id, title, agent_kind, provider_id, model, reasoning_effort, mode,
            permission_config, plan_mode, project_id, origin, is_read_only,
            is_archived, is_pinned, title_locked, working_path, git_branch,
            created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'native', 0, 0, 0, 1, ?11, ?12, ?13, ?13)",
        params![
            child_id,
            title,
            source.agent_kind.as_str(),
            source.provider_id.as_deref(),
            source.model.as_deref(),
            source.reasoning_effort.as_deref(),
            source.mode.as_deref(),
            source.permission_config.as_deref().unwrap_or(""),
            source.plan_mode.as_deref().unwrap_or("off"),
            source.project_id.as_deref(),
            source.working_path.as_deref(),
            source.git_branch.as_deref(),
            &now,
        ],
    )?;
    tx.execute(
        "INSERT INTO session_lineage (
            child_session_id, parent_session_id, fork_event_id,
            fork_provider_message_id, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            child_id,
            source_session_id,
            fork_event_id,
            fork_provider_message_id,
            &now,
        ],
    )?;
    tx.execute(
        "INSERT INTO agent_session_mappings (
            app_session_id, agent_kind, agent_session_id, created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?4)",
        params![
            child_id,
            source.agent_kind.as_str(),
            child_agent_session_id,
            &now
        ],
    )?;
    tx.commit()?;

    Ok(Session {
        id: child_id,
        title: title.to_string(),
        agent_kind: source.agent_kind,
        provider_id: source.provider_id,
        model: source.model,
        reasoning_effort: source.reasoning_effort,
        mode: source.mode,
        permission_config: source.permission_config,
        plan_mode: source.plan_mode,
        project_id: source.project_id,
        origin: "native".to_string(),
        is_read_only: false,
        is_archived: false,
        is_pinned: false,
        working_path: source.working_path,
        git_branch: source.git_branch,
        created_at: now.clone(),
        updated_at: now,
        parent_session_id: Some(source_session_id.to_string()),
    })
}

/// 会话「启动分支」的写入意图。
pub enum GitBranchWrite {
    /// 工作路径没有变化：保留库里已采样的分支，不重新读 Git。
    Keep,
    /// 工作路径首次建立或发生变更：写入本次采样结果（`None` 表示该路径不是 Git 仓库）。
    Capture(Option<String>),
}

/// 判断本次工作路径写入是否需要重新采样启动分支。
///
/// 只在路径文本真的变化时采样：每次发消息都会把同一个工作路径再写一遍，
/// 这时必须沿用首次的采样结果——否则「启动分支」会退化成「当前分支」，
/// 而且每条消息都要多跑一次 Git。
pub fn session_needs_git_branch_capture(
    conn: &Connection,
    session_id: &str,
    working_path: &str,
) -> Result<bool> {
    let trimmed = working_path.trim();
    if trimmed.is_empty() {
        return Ok(false);
    }

    let mut stmt = conn.prepare("SELECT working_path FROM sessions WHERE id = ?1 LIMIT 1")?;
    let mut rows = stmt.query([session_id])?;
    let Some(row) = rows.next()? else {
        return Ok(false);
    };
    let existing: Option<String> = row.get(0)?;
    Ok(existing.as_deref().map(str::trim) != Some(trimmed))
}

/// 生成型会话创建时冻结的附加目录（JSON 数组）；`None` 表示普通会话，
/// 每次运行实例重建时按项目当前根现算。
pub fn update_session_working_path(
    conn: &Connection,
    session_id: &str,
    working_path: &str,
    git_branch: GitBranchWrite,
) -> Result<()> {
    let trimmed = working_path.trim();
    if trimmed.is_empty() {
        return Ok(());
    }

    let now = Utc::now().to_rfc3339();
    match git_branch {
        GitBranchWrite::Keep => {
            conn.execute(
                "UPDATE sessions SET working_path = ?1, updated_at = ?2 WHERE id = ?3",
                params![trimmed, now, session_id],
            )?;
        }
        GitBranchWrite::Capture(branch) => {
            conn.execute(
                "UPDATE sessions SET working_path = ?1, git_branch = ?2, updated_at = ?3 WHERE id = ?4",
                params![trimmed, branch, now, session_id],
            )?;
        }
    }
    Ok(())
}

pub fn get_imported_source(
    conn: &Connection,
    agent_kind: AgentKind,
    agent_session_id: &str,
) -> Result<Option<ImportedSessionSource>> {
    let mut stmt = conn.prepare(
        "SELECT app_session_id, agent_kind, agent_session_id, source_locator, source_fingerprint, source_modified_at, cwd, snapshot_version, imported_at FROM session_sources WHERE agent_kind = ?1 AND agent_session_id = ?2 LIMIT 1",
    )?;
    let mut rows = stmt.query(params![agent_kind.as_str(), agent_session_id])?;
    let Some(row) = rows.next()? else {
        return Ok(None);
    };
    Ok(Some(ImportedSessionSource {
        app_session_id: row.get(0)?,
        agent_kind: validate_agent_kind(&row.get::<_, String>(1)?)?,
        agent_session_id: row.get(2)?,
        source_locator: row.get(3)?,
        source_fingerprint: row.get(4)?,
        source_modified_at: row.get(5)?,
        cwd: row.get(6)?,
        snapshot_version: row.get(7)?,
        imported_at: row.get(8)?,
    }))
}

pub fn get_session_timeline(conn: &Connection, session_id: &str) -> Result<Option<Vec<Value>>> {
    let mut stmt = conn.prepare(
        "SELECT event_json FROM session_event_snapshots WHERE session_id = ?1 ORDER BY sequence ASC",
    )?;
    let rows = stmt.query_map([session_id], |row| row.get::<_, String>(0))?;
    let mut events = Vec::new();
    for raw in rows {
        let raw = raw?;
        events.push(serde_json::from_str(&raw).map_err(|error| {
            rusqlite::Error::FromSqlConversionFailure(
                0,
                rusqlite::types::Type::Text,
                Box::new(error),
            )
        })?);
    }
    if events.is_empty() {
        return Ok(None);
    }
    Ok(Some(events))
}

pub fn clear_session_timeline(conn: &Connection, session_id: &str) -> Result<()> {
    conn.execute(
        "DELETE FROM session_event_snapshots WHERE session_id = ?1",
        [session_id],
    )?;
    Ok(())
}

/// Highest sequence currently stored for a session timeline, or `-1` when the
/// timeline is empty.
///
/// `append_timeline_events` numbers new rows as `MAX(sequence) + 1`, so after a
/// timeline rebuild (`replace_session_timeline` renumbers from 0,
/// `clear_session_timeline` empties it) this value is the ceiling clients must
/// rewind their de-duplication watermark to.
pub fn session_timeline_max_sequence(conn: &Connection, session_id: &str) -> Result<i64> {
    let resolved_session_id = resolve_app_session_id_for_timeline(conn, session_id)?;
    conn.query_row(
        "SELECT COALESCE(MAX(sequence), -1) FROM session_event_snapshots WHERE session_id = ?1",
        [&resolved_session_id],
        |row| row.get(0),
    )
}

/// Sessions whose persisted timeline still carries legacy artifacts: streaming
/// delta rows saved before deltas stopped being persisted, or event_ids written
/// more than once by the pre-fix double-persistence hooks. Used by the one-time
/// startup cleanup to pick rebuild candidates.
pub fn sessions_with_legacy_timeline_artifacts(conn: &Connection) -> Result<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT DISTINCT session_id FROM session_event_snapshots
         WHERE event_json LIKE '%\"type\":\"text_delta\"%'
            OR event_json LIKE '%\"type\":\"reasoning_delta\"%'
            OR event_json LIKE '%\"type\":\"tool_input_delta\"%'
         UNION
         SELECT session_id FROM session_event_snapshots
         GROUP BY session_id, event_id HAVING COUNT(*) > 1",
    )?;
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn replace_session_timeline(
    conn: &mut Connection,
    session_id: &str,
    events: &[Value],
) -> Result<()> {
    let tx = conn.transaction()?;
    tx.execute(
        "DELETE FROM session_event_snapshots WHERE session_id = ?1",
        [session_id],
    )?;
    insert_timeline_events(&tx, session_id, events)?;
    tx.commit()
}

pub fn import_session_snapshot(
    conn: &mut Connection,
    snapshot: &ImportedSessionSnapshot,
    refresh_existing: bool,
) -> Result<(Session, bool)> {
    if let Some(existing_source) =
        get_imported_source(conn, snapshot.agent_kind, &snapshot.agent_session_id)?
    {
        let session = get_session(conn, &existing_source.app_session_id)?
            .expect("imported source must reference an existing session");
        let mapping_missing =
            get_agent_session_mapping(conn, &existing_source.app_session_id, snapshot.agent_kind)?
                .is_none();
        if !refresh_existing {
            if mapping_missing {
                let imported_at = Utc::now().to_rfc3339();
                let tx = conn.transaction()?;
                insert_imported_mapping(
                    &tx,
                    &existing_source.app_session_id,
                    snapshot.agent_kind,
                    &snapshot.agent_session_id,
                    &imported_at,
                )?;
                tx.execute(
                    "UPDATE sessions SET is_read_only = 0 WHERE id = ?1",
                    [&existing_source.app_session_id],
                )?;
                tx.commit()?;
                return Ok((
                    get_session(conn, &existing_source.app_session_id)?.unwrap(),
                    true,
                ));
            }
            return Ok((session, false));
        }

        let tx = conn.transaction()?;
        tx.execute(
            "DELETE FROM session_event_snapshots WHERE session_id = ?1",
            [&existing_source.app_session_id],
        )?;
        insert_timeline_events(&tx, &existing_source.app_session_id, &snapshot.events)?;
        // 重新导入更新标题时尊重 title_locked：用户手动改名过的会话保持命名。
        tx.execute(
            "UPDATE sessions SET title = CASE WHEN title_locked = 0 THEN ?1 ELSE title END, updated_at = ?2, project_id = COALESCE(?3, project_id), is_read_only = 0 WHERE id = ?4",
            params![snapshot.title, snapshot.updated_at, snapshot.project_id, existing_source.app_session_id],
        )?;
        if mapping_missing {
            let imported_at = Utc::now().to_rfc3339();
            insert_imported_mapping(
                &tx,
                &existing_source.app_session_id,
                snapshot.agent_kind,
                &snapshot.agent_session_id,
                &imported_at,
            )?;
        }
        tx.execute(
            "UPDATE session_sources SET source_locator = ?1, source_fingerprint = ?2, source_modified_at = ?3, cwd = ?4, snapshot_version = 1, imported_at = ?5 WHERE app_session_id = ?6",
            params![snapshot.source_locator, snapshot.source_fingerprint, snapshot.source_modified_at, snapshot.cwd, Utc::now().to_rfc3339(), existing_source.app_session_id],
        )?;
        tx.commit()?;
        return Ok((
            get_session(conn, &existing_source.app_session_id)?.unwrap(),
            true,
        ));
    }

    let native_conflict: Option<String> = conn
        .query_row(
            "SELECT app_session_id FROM agent_session_mappings WHERE agent_kind = ?1 AND agent_session_id = ?2 LIMIT 1",
            params![snapshot.agent_kind.as_str(), snapshot.agent_session_id],
            |row| row.get(0),
        )
        .ok();
    if native_conflict.is_some() {
        return Err(rusqlite::Error::InvalidParameterName(format!(
            "原生会话冲突：{} / {} 已被 CodeMUX 运行中会话占用",
            snapshot.agent_kind.as_str(),
            snapshot.agent_session_id
        )));
    }

    let app_session_id = Uuid::new_v4().to_string();
    let imported_at = Utc::now().to_rfc3339();
    let tx = conn.transaction()?;
    tx.execute(
        "INSERT INTO sessions (id, title, agent_kind, mode, project_id, origin, is_read_only, created_at, updated_at) VALUES (?1, ?2, ?3, 'chat', ?4, 'imported', 0, ?5, ?6)",
        params![app_session_id, snapshot.title, snapshot.agent_kind.as_str(), snapshot.project_id, snapshot.created_at, snapshot.updated_at],
    )?;
    insert_imported_mapping(
        &tx,
        &app_session_id,
        snapshot.agent_kind,
        &snapshot.agent_session_id,
        &imported_at,
    )?;
    tx.execute(
        "INSERT INTO session_sources (app_session_id, agent_kind, agent_session_id, source_locator, source_fingerprint, source_modified_at, cwd, snapshot_version, imported_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, ?8)",
        params![app_session_id, snapshot.agent_kind.as_str(), snapshot.agent_session_id, snapshot.source_locator, snapshot.source_fingerprint, snapshot.source_modified_at, snapshot.cwd, imported_at],
    )?;
    insert_timeline_events(&tx, &app_session_id, &snapshot.events)?;
    tx.commit()?;

    Ok((get_session(conn, &app_session_id)?.unwrap(), true))
}

fn insert_imported_mapping(
    conn: &rusqlite::Transaction<'_>,
    app_session_id: &str,
    agent_kind: AgentKind,
    agent_session_id: &str,
    timestamp: &str,
) -> Result<()> {
    conn.execute(
        "INSERT INTO agent_session_mappings (app_session_id, agent_kind, agent_session_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)",
        params![app_session_id, agent_kind.as_str(), agent_session_id, timestamp],
    )?;
    Ok(())
}

fn insert_timeline_events(
    conn: &rusqlite::Transaction<'_>,
    session_id: &str,
    events: &[Value],
) -> Result<()> {
    for (sequence, event) in events.iter().enumerate() {
        let mut snapshot_event = event.clone();
        if let Some(object) = snapshot_event.as_object_mut() {
            object.insert(
                "session_id".to_string(),
                Value::String(session_id.to_string()),
            );
        }
        let event_id = snapshot_event
            .get("event_id")
            .and_then(Value::as_str)
            .unwrap_or_else(|| {
                snapshot_event
                    .get("uuid")
                    .and_then(Value::as_str)
                    .unwrap_or("")
            });
        let timestamp = snapshot_event.get("timestamp").and_then(Value::as_str);
        conn.execute(
            "INSERT INTO session_event_snapshots (session_id, sequence, event_id, event_timestamp, event_json) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![session_id, sequence as i64, event_id, timestamp, serde_json::to_string(&snapshot_event).unwrap_or_else(|_| "{}".to_string())],
        )?;
    }
    Ok(())
}

pub fn get_all_sessions(conn: &Connection) -> Result<Vec<Session>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {SESSION_LIST_SELECT} FROM sessions WHERE is_archived = 0 ORDER BY updated_at DESC"
    ))?;

    let sessions = stmt
        .query_map([], map_session_row)?
        .collect::<Result<Vec<_>>>()?;

    Ok(sessions)
}

pub fn get_all_archived_sessions(conn: &Connection) -> Result<Vec<Session>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {SESSION_LIST_SELECT} FROM sessions WHERE is_archived = 1 ORDER BY updated_at DESC"
    ))?;

    let sessions = stmt
        .query_map([], map_session_row)?
        .collect::<Result<Vec<_>>>()?;

    Ok(sessions)
}

pub fn archive_session(conn: &Connection, session_id: &str) -> Result<()> {
    let now = Utc::now().to_rfc3339();
    conn.execute(
        "UPDATE sessions SET is_archived = 1, updated_at = ?1 WHERE id = ?2",
        params![now, session_id],
    )?;
    Ok(())
}

pub fn unarchive_session(conn: &Connection, session_id: &str) -> Result<()> {
    let now = Utc::now().to_rfc3339();
    conn.execute(
        "UPDATE sessions SET is_archived = 0, updated_at = ?1 WHERE id = ?2",
        params![now, session_id],
    )?;
    Ok(())
}

pub fn set_session_pinned(conn: &Connection, session_id: &str, pinned: bool) -> Result<()> {
    conn.execute(
        "UPDATE sessions SET is_pinned = ?1 WHERE id = ?2",
        params![if pinned { 1 } else { 0 }, session_id],
    )?;
    Ok(())
}

pub fn set_session_read_only(conn: &Connection, session_id: &str, read_only: bool) -> Result<()> {
    conn.execute(
        "UPDATE sessions SET is_read_only = ?1, updated_at = ?2 WHERE id = ?3",
        params![
            if read_only { 1 } else { 0 },
            Utc::now().to_rfc3339(),
            session_id
        ],
    )?;
    Ok(())
}

pub fn upsert_agent_session_mapping(
    conn: &Connection,
    app_session_id: &str,
    agent_kind: AgentKind,
    agent_session_id: &str,
) -> Result<AgentSessionMapping> {
    let now = Utc::now().to_rfc3339();
    conn.execute(
        "
        INSERT INTO agent_session_mappings (app_session_id, agent_kind, agent_session_id, created_at, updated_at)
        VALUES (?1, ?2, ?3, ?4, ?4)
        ON CONFLICT(app_session_id, agent_kind) DO UPDATE SET
            agent_session_id = excluded.agent_session_id,
            updated_at = excluded.updated_at
        ",
        params![app_session_id, agent_kind.as_str(), agent_session_id, now],
    )?;
    record_session_native_session(conn, app_session_id, agent_kind, agent_session_id)?;

    Ok(get_agent_session_mapping(conn, app_session_id, agent_kind)?
        .expect("mapping should exist after upsert"))
}

fn record_session_native_session(
    conn: &Connection,
    session_id: &str,
    agent_kind: AgentKind,
    agent_session_id: &str,
) -> Result<()> {
    let now = Utc::now().to_rfc3339();
    conn.execute(
        "
        INSERT OR IGNORE INTO session_native_sessions (
            session_id, agent_kind, agent_session_id, created_at
        ) VALUES (?1, ?2, ?3, ?4)
        ",
        params![session_id, agent_kind.as_str(), agent_session_id, now],
    )?;
    Ok(())
}

pub fn list_native_sessions_for_cleanup(
    conn: &Connection,
    session_id: &str,
) -> Result<Vec<NativeSessionRef>> {
    let mut stmt = conn.prepare(
        "
        SELECT agent_kind, agent_session_id FROM session_native_sessions WHERE session_id = ?1
        UNION
        SELECT agent_kind, agent_session_id FROM agent_session_mappings WHERE app_session_id = ?1
        ",
    )?;
    let rows = stmt.query_map(params![session_id], |row| {
        Ok(NativeSessionRef {
            agent_kind: validate_agent_kind(&row.get::<_, String>(0)?)?,
            agent_session_id: row.get(1)?,
        })
    })?;

    let mut sessions = Vec::new();
    for row in rows {
        let session = row?;
        if !sessions.iter().any(|existing: &NativeSessionRef| {
            existing.agent_kind == session.agent_kind
                && existing.agent_session_id == session.agent_session_id
        }) {
            sessions.push(session);
        }
    }
    Ok(sessions)
}

pub fn get_agent_session_mapping(
    conn: &Connection,
    app_session_id: &str,
    agent_kind: AgentKind,
) -> Result<Option<AgentSessionMapping>> {
    let mut stmt = conn.prepare(
        "
        SELECT app_session_id, agent_kind, agent_session_id, created_at, updated_at
        FROM agent_session_mappings
        WHERE app_session_id = ?1 AND agent_kind = ?2
        LIMIT 1
        ",
    )?;

    let mut rows = stmt.query(params![app_session_id, agent_kind.as_str()])?;
    let Some(row) = rows.next()? else {
        return Ok(None);
    };

    Ok(Some(AgentSessionMapping {
        app_session_id: row.get(0)?,
        agent_kind: validate_agent_kind(&row.get::<_, String>(1)?)?,
        agent_session_id: row.get(2)?,
        created_at: row.get(3)?,
        updated_at: row.get(4)?,
    }))
}

/// 反向查映射：某个 provider 原生会话是否已被任一 CodeMUX 会话占用。
/// 导入扫描用它跳过原生在用的会话（导入会触发"原生会话冲突"）。
pub fn agent_session_mapping_exists_for_native(
    conn: &Connection,
    agent_kind: AgentKind,
    agent_session_id: &str,
) -> Result<bool> {
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM agent_session_mappings WHERE agent_kind = ?1 AND agent_session_id = ?2",
        params![agent_kind.as_str(), agent_session_id],
        |row| row.get(0),
    )?;
    Ok(count > 0)
}

pub fn delete_agent_session_mapping(
    conn: &Connection,
    app_session_id: &str,
    agent_kind: AgentKind,
) -> Result<()> {
    conn.execute(
        "DELETE FROM agent_session_mappings WHERE app_session_id = ?1 AND agent_kind = ?2",
        params![app_session_id, agent_kind.as_str()],
    )?;
    Ok(())
}

#[derive(Debug, Clone)]
pub struct SessionCwdInfo {
    pub working_path: Option<String>,
    pub origin: String,
    pub imported_cwd: Option<String>,
    pub project_id: Option<String>,
}

pub fn session_exists(conn: &Connection, session_id: &str) -> Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sessions WHERE id = ?1)",
        params![session_id],
        |row| row.get::<_, bool>(0),
    )
}

pub fn get_session_working_path(conn: &Connection, session_id: &str) -> Result<Option<String>> {
    conn.query_row(
        "SELECT working_path FROM sessions WHERE id = ?1 LIMIT 1",
        params![session_id],
        |row| row.get::<_, Option<String>>(0),
    )
}

pub fn get_session_is_read_only(conn: &Connection, session_id: &str) -> Result<bool> {
    conn.query_row(
        "SELECT is_read_only FROM sessions WHERE id = ?1 LIMIT 1",
        params![session_id],
        |row| row.get::<_, i32>(0),
    )
    .map(|flag| flag != 0)
}

pub fn get_session_origin(conn: &Connection, session_id: &str) -> Result<String> {
    conn.query_row(
        "SELECT origin FROM sessions WHERE id = ?1 LIMIT 1",
        params![session_id],
        |row| row.get::<_, String>(0),
    )
}

pub fn get_session_agent_kind_name(conn: &Connection, session_id: &str) -> Result<String> {
    conn.query_row(
        "SELECT agent_kind FROM sessions WHERE id = ?1 LIMIT 1",
        params![session_id],
        |row| row.get::<_, String>(0),
    )
}

pub fn get_session_project_id(conn: &Connection, session_id: &str) -> Result<Option<String>> {
    conn.query_row(
        "SELECT project_id FROM sessions WHERE id = ?1 LIMIT 1",
        params![session_id],
        |row| row.get::<_, Option<String>>(0),
    )
}

pub fn get_session_provider_and_model(
    conn: &Connection,
    session_id: &str,
) -> Result<(Option<String>, Option<String>)> {
    conn.query_row(
        "SELECT provider_id, model FROM sessions WHERE id = ?1 LIMIT 1",
        params![session_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )
}

pub fn get_session_cwd_info(conn: &Connection, session_id: &str) -> Result<SessionCwdInfo> {
    conn.query_row(
        "SELECT s.working_path, s.origin, ss.cwd, s.project_id \
         FROM sessions s LEFT JOIN session_sources ss ON ss.app_session_id = s.id \
         WHERE s.id = ?1 LIMIT 1",
        params![session_id],
        |row| {
            Ok(SessionCwdInfo {
                working_path: row.get(0)?,
                origin: row.get(1)?,
                imported_cwd: row.get(2)?,
                project_id: row.get(3)?,
            })
        },
    )
}

pub fn get_session_directory_scope_info(
    conn: &Connection,
    session_id: &str,
) -> Result<(Option<String>, Option<String>)> {
    conn.query_row(
        "SELECT project_id, directory_scope FROM sessions WHERE id = ?1 LIMIT 1",
        params![session_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )
}

pub fn get_session_permissions_row(
    conn: &Connection,
    session_id: &str,
) -> Result<(String, Option<String>, Option<String>)> {
    conn.query_row(
        "SELECT agent_kind, permission_config, plan_mode FROM sessions WHERE id = ?1 LIMIT 1",
        params![session_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )
}

pub fn get_session_source_locator(
    conn: &Connection,
    app_session_id: &str,
    agent_kind: AgentKind,
) -> Result<Option<(String, String)>> {
    match conn.query_row(
        "SELECT agent_session_id, source_locator FROM session_sources \
         WHERE app_session_id = ?1 AND agent_kind = ?2 LIMIT 1",
        params![app_session_id, agent_kind.as_str()],
        |row| Ok((row.get(0)?, row.get(1)?)),
    ) {
        Ok(pair) => Ok(Some(pair)),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(err) => Err(err),
    }
}

pub fn delete_session(conn: &Connection, session_id: &str) -> Result<()> {
    conn.execute("DELETE FROM sessions WHERE id = ?1", params![session_id])?;
    Ok(())
}

pub fn update_session_title(conn: &Connection, session_id: &str, title: &str) -> Result<()> {
    conn.execute(
        "UPDATE sessions SET title = ?1 WHERE id = ?2",
        params![title, session_id],
    )?;
    Ok(())
}

/// 手动改名：写入标题并锁定，之后所有原生标题刷新（`refresh_auto_session_title`）跳过。
pub fn rename_session_title(conn: &Connection, session_id: &str, title: &str) -> Result<()> {
    conn.execute(
        "UPDATE sessions SET title = ?1, title_locked = 1 WHERE id = ?2",
        params![title, session_id],
    )?;
    Ok(())
}

/// 原生标题归一化：取首行、截断 80 字符（与 history_import 的播种标题同一规则）。
pub fn normalize_session_title(value: &str) -> String {
    let first_line = value.lines().next().unwrap_or(value).trim();
    let mut title = first_line.chars().take(80).collect::<String>();
    if first_line.chars().count() > 80 {
        title.push('…');
    }
    title
}

/// 原生标题刷新（sidecar `agent_session_title` 事件）：仅在未锁定且值有变化时
/// 写入；不 bump `updated_at`。返回是否实际变更（供调用方决定是否广播）。
pub fn refresh_auto_session_title(
    conn: &Connection,
    session_id: &str,
    title: &str,
) -> Result<bool> {
    let normalized = normalize_session_title(title);
    if normalized.is_empty() {
        return Ok(false);
    }
    let changed = conn.execute(
        "UPDATE sessions SET title = ?1 WHERE id = ?2 AND title_locked = 0 AND title <> ?1",
        params![normalized, session_id],
    )?;
    Ok(changed > 0)
}

pub fn touch_session(conn: &Connection, session_id: &str) -> Result<()> {
    let now = Utc::now().to_rfc3339();
    conn.execute(
        "UPDATE sessions SET updated_at = ?1 WHERE id = ?2",
        params![now, session_id],
    )?;
    Ok(())
}

pub fn update_session_provider(
    conn: &Connection,
    session_id: &str,
    provider_id: Option<&str>,
    model: &str,
    reasoning_effort: Option<&str>,
) -> Result<()> {
    conn.execute(
        "UPDATE sessions SET provider_id = ?1, model = ?2, reasoning_effort = COALESCE(?3, reasoning_effort, 'high') WHERE id = ?4",
        params![provider_id, model, reasoning_effort, session_id],
    )?;
    Ok(())
}

pub fn update_session_reasoning_effort(
    conn: &Connection,
    session_id: &str,
    reasoning_effort: &str,
) -> Result<()> {
    let now = Utc::now().to_rfc3339();
    conn.execute(
        "UPDATE sessions SET reasoning_effort = ?1, updated_at = ?2 WHERE id = ?3",
        params![reasoning_effort, now, session_id],
    )?;
    Ok(())
}

pub fn update_session_permissions(
    conn: &Connection,
    session_id: &str,
    permission_config: Option<&str>,
    plan_mode: Option<&str>,
) -> Result<()> {
    conn.execute(
        "UPDATE sessions SET permission_config = COALESCE(?1, permission_config, ''), plan_mode = COALESCE(?2, plan_mode, 'off') WHERE id = ?3",
        params![permission_config, plan_mode, session_id],
    )?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn update_session_settings(
    conn: &mut Connection,
    session_id: &str,
    agent_kind: AgentKind,
    permission_config: &str,
    plan_mode: &str,
    provider_id: Option<&str>,
    model: Option<&str>,
    reasoning_effort: Option<&str>,
) -> Result<()> {
    let transaction = conn.transaction()?;
    let now = Utc::now().to_rfc3339();
    let changed = transaction.execute(
        "UPDATE sessions SET
            agent_kind = ?1,
            permission_config = ?2,
            plan_mode = ?3,
            provider_id = ?4,
            model = ?5,
            reasoning_effort = COALESCE(?6, reasoning_effort, 'high'),
            updated_at = ?7
         WHERE id = ?8",
        params![
            agent_kind.as_str(),
            permission_config,
            plan_mode,
            provider_id,
            model,
            reasoning_effort,
            now,
            session_id,
        ],
    )?;
    if changed == 0 {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }
    transaction.commit()
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct UsageHeatmapDay {
    pub date: String,
    pub count: i64,
}

pub fn get_usage_heatmap(conn: &Connection) -> Result<Vec<UsageHeatmapDay>> {
    let mut stmt = conn.prepare(
        "SELECT DATE(created_at) as date, COUNT(*) as count \
         FROM sessions \
         WHERE created_at >= date('now', '-365 days') \
         GROUP BY DATE(created_at) \
         ORDER BY date",
    )?;

    let rows = stmt
        .query_map([], |row| {
            Ok(UsageHeatmapDay {
                date: row.get(0)?,
                count: row.get(1)?,
            })
        })?
        .collect::<Result<Vec<_>>>()?;

    Ok(rows)
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct UsageOverview {
    pub total_sessions: i64,
    pub active_days: i64,
}

pub fn get_usage_overview(
    conn: &Connection,
    agent_kind: Option<&str>,
    days: u32,
) -> Result<UsageOverview> {
    let days_modifier = format!("-{} days", days);

    let (total_sessions, active_days) = if let Some(kind) = agent_kind {
        conn.query_row(
            "SELECT COUNT(*), COUNT(DISTINCT DATE(created_at)) \
             FROM sessions \
             WHERE created_at >= date('now', ?1) AND agent_kind = ?2",
            params![days_modifier, kind],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?
    } else {
        conn.query_row(
            "SELECT COUNT(*), COUNT(DISTINCT DATE(created_at)) \
             FROM sessions \
             WHERE created_at >= date('now', ?1)",
            params![days_modifier],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?
    };

    Ok(UsageOverview {
        total_sessions,
        active_days,
    })
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AgentDistribution {
    pub agent_kind: String,
    pub count: i64,
}

pub fn get_agent_distribution(conn: &Connection, days: u32) -> Result<Vec<AgentDistribution>> {
    let days_modifier = format!("-{} days", days);
    let mut stmt = conn.prepare(
        "SELECT agent_kind, COUNT(*) as count \
         FROM sessions \
         WHERE created_at >= date('now', ?1) \
         GROUP BY agent_kind \
         ORDER BY count DESC",
    )?;

    let rows = stmt
        .query_map(params![days_modifier], |row| {
            Ok(AgentDistribution {
                agent_kind: row.get(0)?,
                count: row.get(1)?,
            })
        })?
        .collect::<Result<Vec<_>>>()?;

    Ok(rows)
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ModelDistribution {
    pub model: String,
    pub session_count: i64,
}

pub fn get_model_distribution(
    conn: &Connection,
    agent_kind: Option<&str>,
    days: u32,
) -> Result<Vec<ModelDistribution>> {
    let days_modifier = format!("-{} days", days);

    let result = if let Some(kind) = agent_kind {
        let mut stmt = conn.prepare(
            "SELECT COALESCE(NULLIF(model, ''), '未知模型') as model, COUNT(*) as session_count \
             FROM sessions \
             WHERE created_at >= date('now', ?1) AND agent_kind = ?2 \
             GROUP BY COALESCE(NULLIF(model, ''), '未知模型') \
             ORDER BY session_count DESC",
        )?;
        let rows = stmt.query_map(params![days_modifier, kind], |row| {
            Ok(ModelDistribution {
                model: row.get(0)?,
                session_count: row.get(1)?,
            })
        })?;
        rows.collect::<Result<Vec<_>>>()?
    } else {
        let mut stmt = conn.prepare(
            "SELECT COALESCE(NULLIF(model, ''), '未知模型') as model, COUNT(*) as session_count \
             FROM sessions \
             WHERE created_at >= date('now', ?1) \
             GROUP BY COALESCE(NULLIF(model, ''), '未知模型') \
             ORDER BY session_count DESC",
        )?;
        let rows = stmt.query_map(params![days_modifier], |row| {
            Ok(ModelDistribution {
                model: row.get(0)?,
                session_count: row.get(1)?,
            })
        })?;
        rows.collect::<Result<Vec<_>>>()?
    };

    Ok(result)
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct PairedDevice {
    pub id: String,
    pub name: String,
    pub paired_at: String,
    pub last_seen_at: Option<String>,
}

pub fn hash_pairing_token(token: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(token.as_bytes());
    hex::encode(digest)
}

pub fn insert_paired_device(
    conn: &Connection,
    id: &str,
    name: &str,
    token_hash: &str,
    paired_at: &str,
) -> Result<()> {
    conn.execute(
        "INSERT INTO companion_paired_devices (id, name, token_hash, paired_at) VALUES (?1, ?2, ?3, ?4)",
        params![id, name, token_hash, paired_at],
    )?;
    Ok(())
}

pub fn verify_pairing_token(conn: &Connection, token: &str) -> Result<Option<PairedDevice>> {
    let token_hash = hash_pairing_token(token);
    let mut stmt = conn.prepare(
        "SELECT id, name, paired_at, last_seen_at FROM companion_paired_devices WHERE token_hash = ?1",
    )?;
    let mut rows = stmt.query([token_hash])?;
    if let Some(row) = rows.next()? {
        let device = PairedDevice {
            id: row.get(0)?,
            name: row.get(1)?,
            paired_at: row.get(2)?,
            last_seen_at: row.get(3)?,
        };
        let now = Utc::now().to_rfc3339();
        conn.execute(
            "UPDATE companion_paired_devices SET last_seen_at = ?1 WHERE id = ?2",
            params![now, device.id],
        )?;
        return Ok(Some(device));
    }
    Ok(None)
}

/// 已配对设备清单(移动伴侣面板展示「设备在线」用)。最新配对排在最前。
pub fn list_paired_devices(conn: &Connection) -> Result<Vec<PairedDevice>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, paired_at, last_seen_at FROM companion_paired_devices ORDER BY paired_at DESC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(PairedDevice {
            id: row.get(0)?,
            name: row.get(1)?,
            paired_at: row.get(2)?,
            last_seen_at: row.get(3)?,
        })
    })?;
    rows.collect::<Result<Vec<_>>>()
}

fn timeline_event_with_sequence(sequence: i64, raw: &str) -> Result<Value> {
    let mut event: Value = serde_json::from_str(raw).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(error))
    })?;
    if let Some(object) = event.as_object_mut() {
        object.insert("sequence".to_string(), serde_json::json!(sequence));
    }
    Ok(event)
}

pub fn get_session_events_after(
    conn: &Connection,
    session_id: &str,
    after_sequence: i64,
) -> Result<Vec<Value>> {
    let mut stmt = conn.prepare(
        "SELECT sequence, event_json FROM session_event_snapshots WHERE session_id = ?1 AND sequence > ?2 ORDER BY sequence ASC",
    )?;
    let rows = stmt.query_map(params![session_id, after_sequence], |row| {
        Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut events = Vec::new();
    for row in rows {
        let (sequence, raw) = row?;
        events.push(timeline_event_with_sequence(sequence, &raw)?);
    }
    Ok(events)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TimelineDirection {
    Tail,
    After,
    Before,
}

pub const DEFAULT_SESSION_TIMELINE_LIMIT: usize = 200;
/// Defensive ceiling for one timeline page. Timelines no longer persist
/// streaming deltas, so a page of 5000 covers full conversations; sessions
/// beyond it load the newest page and the frontend logs the omission.
pub const MAX_SESSION_TIMELINE_LIMIT: usize = 5000;

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionTimelinePage {
    pub events: Vec<Value>,
    pub seq_start: i64,
    pub seq_end: i64,
    pub has_older: bool,
    pub has_newer: bool,
    pub history_complete: bool,
}

pub fn parse_timeline_direction(value: Option<&str>) -> TimelineDirection {
    match value.unwrap_or("tail").trim().to_lowercase().as_str() {
        "after" => TimelineDirection::After,
        "before" => TimelineDirection::Before,
        _ => TimelineDirection::Tail,
    }
}

pub fn fetch_session_timeline(
    conn: &Connection,
    session_id: &str,
    direction: TimelineDirection,
    cursor: Option<i64>,
    limit: usize,
) -> Result<SessionTimelinePage> {
    let limit = limit.clamp(1, MAX_SESSION_TIMELINE_LIMIT);
    let fetch_limit = (limit + 1) as i64;
    let (min_sequence, max_sequence) = session_timeline_bounds(conn, session_id)?;

    let (rows, has_older, has_newer): (Vec<(i64, String)>, bool, bool) = match direction {
        TimelineDirection::Tail => {
            let mut stmt = conn.prepare(
                "SELECT sequence, event_json FROM session_event_snapshots WHERE session_id = ?1 ORDER BY sequence DESC LIMIT ?2",
            )?;
            let mut rows: Vec<(i64, String)> = stmt
                .query_map(params![session_id, limit as i64], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })?
                .collect::<Result<_>>()?;
            rows.reverse();
            let seq_start = rows.first().map(|row| row.0);
            let seq_end = rows.last().map(|row| row.0);
            let has_older = seq_start
                .zip(min_sequence)
                .map(|(start, min)| start > min)
                .unwrap_or(false);
            let has_newer = seq_end
                .zip(max_sequence)
                .map(|(end, max)| end < max)
                .unwrap_or(false);
            (rows, has_older, has_newer)
        }
        TimelineDirection::After => {
            let cursor = cursor.unwrap_or(-1);
            let mut stmt = conn.prepare(
                "SELECT sequence, event_json FROM session_event_snapshots WHERE session_id = ?1 AND sequence > ?2 ORDER BY sequence ASC LIMIT ?3",
            )?;
            let mut rows: Vec<(i64, String)> = stmt
                .query_map(params![session_id, cursor, fetch_limit], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })?
                .collect::<Result<Vec<_>>>()?;
            let has_newer = rows.len() > limit;
            if has_newer {
                rows.truncate(limit);
            }
            let has_older = rows
                .first()
                .map(|row| row.0)
                .zip(min_sequence)
                .map(|(start, min)| start > min)
                .unwrap_or(false);
            (rows, has_older, has_newer)
        }
        TimelineDirection::Before => {
            let cursor = cursor.unwrap_or(i64::MAX);
            let mut stmt = conn.prepare(
                "SELECT sequence, event_json FROM session_event_snapshots WHERE session_id = ?1 AND sequence < ?2 ORDER BY sequence DESC LIMIT ?3",
            )?;
            let mut rows: Vec<(i64, String)> = stmt
                .query_map(params![session_id, cursor, fetch_limit], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })?
                .collect::<Result<_>>()?;
            let has_older = rows.len() > limit;
            if has_older {
                rows.truncate(limit);
            }
            rows.reverse();
            let has_newer = rows
                .last()
                .map(|row| row.0)
                .zip(max_sequence)
                .map(|(end, max)| end < max)
                .unwrap_or(false);
            (rows, has_older, has_newer)
        }
    };

    if rows.is_empty() {
        return Ok(SessionTimelinePage {
            events: Vec::new(),
            seq_start: -1,
            seq_end: -1,
            has_older: false,
            has_newer: false,
            history_complete: true,
        });
    }

    let events = rows
        .iter()
        .map(|(sequence, raw)| timeline_event_with_sequence(*sequence, raw))
        .collect::<Result<Vec<_>>>()?;
    let seq_start = rows[0].0;
    let seq_end = rows[rows.len() - 1].0;

    Ok(SessionTimelinePage {
        events,
        seq_start,
        seq_end,
        has_older,
        has_newer,
        history_complete: !has_older,
    })
}

fn session_timeline_bounds(
    conn: &Connection,
    session_id: &str,
) -> Result<(Option<i64>, Option<i64>)> {
    let mut stmt = conn.prepare(
        "SELECT MIN(sequence), MAX(sequence) FROM session_event_snapshots WHERE session_id = ?1",
    )?;
    let mut rows = stmt.query([session_id])?;
    let Some(row) = rows.next()? else {
        return Ok((None, None));
    };
    Ok((row.get(0)?, row.get(1)?))
}

/// Append events to the session timeline and return the sequence assigned to
/// the first event (subsequent events get consecutive sequences). Callers that
/// only need the append can ignore the return value.
pub fn append_timeline_events(
    conn: &mut Connection,
    session_id: &str,
    events: &[Value],
) -> Result<i64> {
    if events.is_empty() {
        return Ok(0);
    }
    let resolved_session_id = resolve_app_session_id_for_timeline(conn, session_id)?;
    let tx = conn.transaction()?;
    let next_sequence: i64 = tx.query_row(
        "SELECT COALESCE(MAX(sequence), -1) + 1 FROM session_event_snapshots WHERE session_id = ?1",
        [&resolved_session_id],
        |row| row.get(0),
    )?;
    for (offset, event) in events.iter().enumerate() {
        let mut snapshot_event = event.clone();
        if let Some(object) = snapshot_event.as_object_mut() {
            object.insert(
                "session_id".to_string(),
                Value::String(resolved_session_id.clone()),
            );
            if !object.contains_key("timestamp") {
                object.insert(
                    "timestamp".to_string(),
                    Value::String(Utc::now().to_rfc3339()),
                );
            }
        }
        let sequence = next_sequence + offset as i64;
        if let Some(object) = snapshot_event.as_object_mut() {
            object.insert("sequence".to_string(), serde_json::json!(sequence));
        }
        let event_id = snapshot_event
            .get("event_id")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let timestamp = snapshot_event.get("timestamp").and_then(Value::as_str);
        tx.execute(
            "INSERT OR IGNORE INTO session_event_snapshots (session_id, sequence, event_id, event_timestamp, event_json) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                resolved_session_id,
                sequence,
                event_id,
                timestamp,
                serde_json::to_string(&snapshot_event).unwrap_or_else(|_| "{}".to_string())
            ],
        )?;
    }
    tx.commit()?;
    Ok(next_sequence)
}

/// Indexes into `events` of entries whose event_id is not yet present in the
/// session timeline. Entries without an event_id are always treated as new.
/// Live event streams can reach this table through more than one hook, so the
/// persistence owner dedupes on the sidecar-assigned event_id before appending.
pub fn filter_new_timeline_event_indexes(
    conn: &Connection,
    session_id: &str,
    events: &[Value],
) -> Result<Vec<usize>> {
    let mut stmt = conn.prepare(
        "SELECT 1 FROM session_event_snapshots WHERE session_id = ?1 AND event_id = ?2 LIMIT 1",
    )?;
    let mut new_indexes = Vec::new();
    for (index, event) in events.iter().enumerate() {
        let Some(event_id) = event
            .get("event_id")
            .or_else(|| event.get("uuid"))
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
        else {
            new_indexes.push(index);
            continue;
        };
        let exists = stmt
            .query_row(params![session_id, event_id], |_| Ok(()))
            .is_ok();
        if !exists {
            new_indexes.push(index);
        }
    }
    Ok(new_indexes)
}

pub fn resolve_app_session_id_for_timeline(conn: &Connection, session_id: &str) -> Result<String> {
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sessions WHERE id = ?1)",
        [session_id],
        |row| row.get(0),
    )?;
    if exists {
        return Ok(session_id.to_string());
    }

    let mapped: Option<String> = conn
        .query_row(
            "SELECT app_session_id FROM agent_session_mappings WHERE agent_session_id = ?1 LIMIT 1",
            [session_id],
            |row| row.get(0),
        )
        .ok();
    Ok(mapped.unwrap_or_else(|| session_id.to_string()))
}

// --- Subagent timeline (session_subagents / session_subagent_events) ---------
//
// These rows are a bypass store next to the parent timeline: they never appear
// in session_event_snapshots and are only read via load_session_subagents.

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionSubagent {
    pub session_id: String,
    pub subagent_id: String,
    pub provider: String,
    pub title: Option<String>,
    pub description: Option<String>,
    pub status: String,
    pub tool_call_id: Option<String>,
    pub subtitle: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSubagentsPayload {
    pub subagents: Vec<SessionSubagent>,
    pub timelines: std::collections::HashMap<String, Vec<Value>>,
}

pub(crate) fn is_terminal_subagent_status(status: &str) -> bool {
    matches!(status, "completed" | "failed" | "canceled")
}

/// Sticky upsert of a `subagent_upsert` descriptor event: omitted fields keep
/// their stored value, explicit `null` clears, and a terminal descriptor is
/// never moved back to `running`.
pub fn upsert_session_subagent(conn: &mut Connection, event: &Value) -> Result<()> {
    let session_id = event
        .get("session_id")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let subagent_id = event
        .get("subagent_id")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if session_id.is_empty() || subagent_id.is_empty() {
        return Ok(());
    }
    let resolved_session_id = resolve_app_session_id_for_timeline(conn, session_id)?;
    let now = Utc::now().to_rfc3339();
    let provider = event
        .get("provider")
        .and_then(Value::as_str)
        .unwrap_or("claude");

    let tx = conn.transaction()?;
    tx.execute(
        "INSERT OR IGNORE INTO session_subagents (session_id, subagent_id, provider, status, created_at, updated_at)
         VALUES (?1, ?2, ?3, 'running', ?4, ?4)",
        params![resolved_session_id, subagent_id, provider, now],
    )?;
    let existing: (
        Option<String>,
        Option<String>,
        String,
        Option<String>,
        Option<String>,
    ) = tx.query_row(
        "SELECT title, description, status, tool_call_id, subtitle
         FROM session_subagents WHERE session_id = ?1 AND subagent_id = ?2",
        params![resolved_session_id, subagent_id],
        |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
            ))
        },
    )?;

    let merge = |field: &str, current: Option<String>| -> Option<String> {
        match event.get(field) {
            Some(Value::String(text)) => Some(text.clone()),
            // Explicit null clears; a missing key keeps the stored value.
            Some(Value::Null) => None,
            None => current,
            Some(other) => Some(other.to_string()),
        }
    };
    let title = merge("title", existing.0);
    let description = merge("description", existing.1);
    let tool_call_id = merge("tool_call_id", existing.3);
    let subtitle = merge("subtitle", existing.4);
    let status = match event.get("status").and_then(Value::as_str) {
        Some(next_status)
            if next_status == "running" && is_terminal_subagent_status(&existing.2) =>
        {
            existing.2.clone()
        }
        Some(next_status) => next_status.to_string(),
        None => existing.2,
    };

    tx.execute(
        "UPDATE session_subagents
         SET provider = ?3, title = ?4, description = ?5, status = ?6, tool_call_id = ?7, subtitle = ?8, updated_at = ?9
         WHERE session_id = ?1 AND subagent_id = ?2",
        params![
            resolved_session_id,
            subagent_id,
            provider,
            title,
            description,
            status,
            tool_call_id,
            subtitle,
            now
        ],
    )?;
    tx.commit()
}

/// Append the inner CodeMUX event of a `subagent_timeline` envelope. Idempotent
/// on `event_id`; sequence falls back to per-subagent monotonic allocation.
pub fn append_session_subagent_event(conn: &mut Connection, event: &Value) -> Result<()> {
    let session_id = event
        .get("session_id")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let subagent_id = event
        .get("subagent_id")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if session_id.is_empty() || subagent_id.is_empty() {
        return Ok(());
    }
    let resolved_session_id = resolve_app_session_id_for_timeline(conn, session_id)?;
    let inner = event.get("event").cloned().unwrap_or(Value::Null);
    let now = Utc::now().to_rfc3339();

    let event_id = inner
        .get("event_id")
        .and_then(Value::as_str)
        .or_else(|| event.get("event_id").and_then(Value::as_str))
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let timestamp = inner
        .get("timestamp")
        .and_then(Value::as_str)
        .or_else(|| event.get("timestamp").and_then(Value::as_str));
    let sequence = inner
        .get("sequence")
        .and_then(Value::as_i64)
        .or_else(|| event.get("sequence").and_then(Value::as_i64));

    let tx = conn.transaction()?;
    // The descriptor is declared before its timeline in practice; stub it in
    // defensively so the FK never blocks a live timeline event.
    tx.execute(
        "INSERT OR IGNORE INTO session_subagents (session_id, subagent_id, provider, status, created_at, updated_at)
         VALUES (?1, ?2, ?3, 'running', ?4, ?4)",
        params![
            resolved_session_id,
            subagent_id,
            event.get("provider").and_then(Value::as_str).unwrap_or("claude"),
            now
        ],
    )?;

    // Idempotency on event_id: a repeated delivery must not create a second
    // row even when it carries a fresh sequence.
    let exists: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM session_subagent_events
         WHERE session_id = ?1 AND subagent_id = ?2 AND event_id = ?3)",
        params![resolved_session_id, subagent_id, event_id],
        |row| row.get(0),
    )?;
    if !exists {
        let sequence = sequence.unwrap_or_else(|| {
            tx.query_row(
                "SELECT COALESCE(MAX(sequence), -1) + 1 FROM session_subagent_events
                 WHERE session_id = ?1 AND subagent_id = ?2",
                params![resolved_session_id, subagent_id],
                |row| row.get(0),
            )
            .unwrap_or(0)
        });
        tx.execute(
            "INSERT OR IGNORE INTO session_subagent_events (session_id, subagent_id, sequence, event_id, event_timestamp, event_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                resolved_session_id,
                subagent_id,
                sequence,
                event_id,
                timestamp,
                serde_json::to_string(&inner).unwrap_or_else(|_| "{}".to_string())
            ],
        )?;
    }
    tx.commit()
}

/// Replace a subagent's persisted timeline with the provided envelopes.
/// Used only by the disk-history backfill to repair a lossy live capture
/// (e.g. tool arguments missing because an older sidecar dropped the
/// refreshed `tool_started`); deletes and re-appends in one transaction.
pub fn replace_session_subagent_timeline(
    conn: &mut Connection,
    session_id: &str,
    subagent_id: &str,
    events: &[Value],
) -> Result<()> {
    let tx = conn.transaction()?;
    tx.execute(
        "DELETE FROM session_subagent_events WHERE session_id = ?1 AND subagent_id = ?2",
        params![session_id, subagent_id],
    )?;
    let now = Utc::now().to_rfc3339();
    // The descriptor must exist for the FK; stub it in defensively.
    tx.execute(
        "INSERT OR IGNORE INTO session_subagents (session_id, subagent_id, provider, status, created_at, updated_at)
         VALUES (?1, ?2, 'opencode', 'completed', ?3, ?3)",
        params![session_id, subagent_id, now],
    )?;
    for envelope in events {
        let inner = envelope.get("event").cloned().unwrap_or(Value::Null);
        let event_id = inner
            .get("event_id")
            .and_then(Value::as_str)
            .or_else(|| envelope.get("event_id").and_then(Value::as_str))
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let timestamp = inner
            .get("timestamp")
            .and_then(Value::as_str)
            .or_else(|| envelope.get("timestamp").and_then(Value::as_str));
        let sequence = inner
            .get("sequence")
            .and_then(Value::as_i64)
            .or_else(|| envelope.get("sequence").and_then(Value::as_i64))
            .unwrap_or(0);
        tx.execute(
            "INSERT OR IGNORE INTO session_subagent_events (session_id, subagent_id, sequence, event_id, event_timestamp, event_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                session_id,
                subagent_id,
                sequence,
                event_id,
                timestamp,
                serde_json::to_string(&inner).unwrap_or_else(|_| "{}".to_string())
            ],
        )?;
    }
    tx.commit()
}

pub fn list_session_subagents(conn: &Connection, session_id: &str) -> Result<Vec<SessionSubagent>> {
    let mut stmt = conn.prepare(
        "SELECT session_id, subagent_id, provider, title, description, status, tool_call_id, subtitle, created_at, updated_at
         FROM session_subagents WHERE session_id = ?1 ORDER BY created_at, subagent_id",
    )?;
    let rows = stmt.query_map([session_id], |row| {
        Ok(SessionSubagent {
            session_id: row.get(0)?,
            subagent_id: row.get(1)?,
            provider: row.get(2)?,
            title: row.get(3)?,
            description: row.get(4)?,
            status: row.get(5)?,
            tool_call_id: row.get(6)?,
            subtitle: row.get(7)?,
            created_at: row.get(8)?,
            updated_at: row.get(9)?,
        })
    })?;
    rows.collect()
}

pub fn load_session_subagent_events(
    conn: &Connection,
    session_id: &str,
    subagent_id: &str,
) -> Result<Vec<Value>> {
    let mut stmt = conn.prepare(
        "SELECT event_json FROM session_subagent_events
         WHERE session_id = ?1 AND subagent_id = ?2 ORDER BY sequence",
    )?;
    let rows = stmt.query_map(params![session_id, subagent_id], |row| {
        let json: String = row.get(0)?;
        Ok(serde_json::from_str::<Value>(&json).unwrap_or(Value::Null))
    })?;
    rows.collect()
}

/// Session open reconcile: descriptors still `running` from a previous process
/// are marked `failed` (the sidecar that owned them is gone).
pub fn reconcile_running_session_subagents(conn: &Connection, session_id: &str) -> Result<usize> {
    conn.execute(
        "UPDATE session_subagents SET status = 'failed', updated_at = ?2
         WHERE session_id = ?1 AND status = 'running'",
        params![session_id, Utc::now().to_rfc3339()],
    )
}

/// Authoritative persisted liveness: true while any subagent descriptor of the
/// session is `running`. Backs the companion send-queue decision when the
/// in-memory broadcast bookkeeping is cold (e.g. after a daemon restart).
pub fn has_running_session_subagents(conn: &Connection, session_id: &str) -> Result<bool> {
    let mut stmt = conn.prepare(
        "SELECT EXISTS(SELECT 1 FROM session_subagents WHERE session_id = ?1 AND status = 'running')",
    )?;
    stmt.query_row([session_id], |row| row.get(0))
}

#[cfg(test)]
mod tests {
    use super::{
        append_session_subagent_event, append_timeline_events, archive_session,
        clear_session_timeline, create_forked_session, create_project, create_project_with_primary,
        create_session_for_project_with_permissions, delete_agent_session_mapping, delete_session,
        fetch_session_timeline, filter_new_timeline_event_indexes, frozen_directory_scope,
        get_agent_distribution, get_agent_session_mapping, get_all_archived_sessions,
        get_all_projects, get_all_sessions, get_model_distribution, get_primary_root, get_project,
        get_project_roots, get_session, get_session_events_after, get_session_timeline,
        get_usage_heatmap, get_usage_overview, import_session_snapshot,
        list_native_sessions_for_cleanup, normalize_session_title, refresh_auto_session_title,
        rename_session_title, reorder_projects, replace_session_timeline,
        resolve_app_session_id_for_timeline, session_needs_git_branch_capture,
        session_timeline_max_sequence, sessions_with_legacy_timeline_artifacts, set_session_pinned,
        set_session_read_only, unarchive_session, update_project, update_session_provider,
        update_session_reasoning_effort, update_session_settings, update_session_working_path,
        upsert_agent_session_mapping, upsert_session_subagent, GitBranchWrite,
        ImportedSessionSnapshot, ProjectUpdate,
    };
    use crate::config::types::AgentKind;
    use crate::db::schema::initialize_database;
    use rusqlite::Connection;
    use serde_json::Value;

    #[test]
    fn rejects_invalid_agent_kind_when_loading_sessions() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params!["session-1", "Broken", "invalid_agent", "chat", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
        )
        .unwrap();

        let error = get_all_sessions(&conn).unwrap_err();

        assert!(error.to_string().contains("Unsupported agent kind"));
    }

    #[test]
    fn detects_native_mapping_by_agent_session_id() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params!["session-1", "Test", "pi", "agent", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
        )
        .unwrap();

        assert!(!super::agent_session_mapping_exists_for_native(
            &conn,
            AgentKind::Pi,
            "native-pi-1"
        )
        .unwrap());
        upsert_agent_session_mapping(&conn, "session-1", AgentKind::Pi, "native-pi-1").unwrap();
        assert!(super::agent_session_mapping_exists_for_native(
            &conn,
            AgentKind::Pi,
            "native-pi-1"
        )
        .unwrap());
        assert!(!super::agent_session_mapping_exists_for_native(
            &conn,
            AgentKind::Pi,
            "native-pi-2"
        )
        .unwrap());
        assert!(!super::agent_session_mapping_exists_for_native(
            &conn,
            AgentKind::Codex,
            "native-pi-1"
        )
        .unwrap());
    }

    #[test]
    fn delete_session_cascades_to_all_session_scoped_rows() {
        // 各智能体删除会话时，关联数据（映射、导入来源、时间线、子智能体及
        // 其事件、原生会话登记）都靠外键级联清理；这条测试锁死该保证。
        let mut conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params!["session-1", "Test", "opencode", "agent", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
        )
        .unwrap();
        upsert_agent_session_mapping(&conn, "session-1", AgentKind::Opencode, "ses_native")
            .unwrap();
        conn.execute(
            "INSERT INTO session_sources (app_session_id, agent_kind, agent_session_id, source_locator, source_fingerprint, imported_at) VALUES ('session-1', 'opencode', 'ses_imported', 'loc', 'fp', '2026-01-01T00:00:00Z')",
            [],
        )
        .unwrap();
        append_timeline_events(
            &mut conn,
            "session-1",
            &[serde_json::json!({"type": "user_message", "event_id": "evt-1", "content": "hi"})],
        )
        .unwrap();
        upsert_session_subagent(
            &mut conn,
            &serde_json::json!({"session_id": "session-1", "subagent_id": "agent-1", "provider": "claude"}),
        )
        .unwrap();
        append_session_subagent_event(
            &mut conn,
            &serde_json::json!({"session_id": "session-1", "subagent_id": "agent-1", "event": {"type": "assistant_message", "event_id": "sub-evt-1"}}),
        )
        .unwrap();

        delete_session(&conn, "session-1").unwrap();

        for (label, table, column) in [
            ("sessions", "sessions", "id"),
            (
                "agent_session_mappings",
                "agent_session_mappings",
                "app_session_id",
            ),
            ("session_sources", "session_sources", "app_session_id"),
            (
                "session_event_snapshots",
                "session_event_snapshots",
                "session_id",
            ),
            ("session_subagents", "session_subagents", "session_id"),
            (
                "session_subagent_events",
                "session_subagent_events",
                "session_id",
            ),
            (
                "session_native_sessions",
                "session_native_sessions",
                "session_id",
            ),
        ] {
            let count: i64 = conn
                .query_row(
                    &format!("SELECT COUNT(*) FROM {table} WHERE {column} = 'session-1'"),
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(count, 0, "{label} 应随会话级联删除");
        }
    }

    #[test]
    fn upserts_and_reads_agent_session_mappings() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params!["session-1", "Test", "claude_code", "agent", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
        )
        .unwrap();

        let created =
            upsert_agent_session_mapping(&conn, "session-1", AgentKind::ClaudeCode, "claude-a")
                .unwrap();
        assert_eq!(created.agent_session_id, "claude-a");

        let updated =
            upsert_agent_session_mapping(&conn, "session-1", AgentKind::ClaudeCode, "claude-b")
                .unwrap();
        assert_eq!(updated.agent_session_id, "claude-b");

        let loaded = get_agent_session_mapping(&conn, "session-1", AgentKind::ClaudeCode)
            .unwrap()
            .expect("mapping should exist");
        assert_eq!(loaded.agent_session_id, "claude-b");
    }

    #[test]
    fn records_every_native_session_id_even_after_mapping_overwrite() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params!["session-1", "Test", "claude_code", "agent", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
        )
        .unwrap();

        upsert_agent_session_mapping(&conn, "session-1", AgentKind::ClaudeCode, "claude-a")
            .unwrap();
        upsert_agent_session_mapping(&conn, "session-1", AgentKind::ClaudeCode, "claude-b")
            .unwrap();
        upsert_agent_session_mapping(&conn, "session-1", AgentKind::Codex, "codex-a").unwrap();

        let mut ids: Vec<(String, String)> = list_native_sessions_for_cleanup(&conn, "session-1")
            .unwrap()
            .into_iter()
            .map(|entry| {
                (
                    entry.agent_kind.as_str().to_string(),
                    entry.agent_session_id,
                )
            })
            .collect();
        ids.sort();

        assert_eq!(
            ids,
            vec![
                ("claude_code".to_string(), "claude-a".to_string()),
                ("claude_code".to_string(), "claude-b".to_string()),
                ("codex".to_string(), "codex-a".to_string()),
            ]
        );
        assert_eq!(
            get_agent_session_mapping(&conn, "session-1", AgentKind::ClaudeCode)
                .unwrap()
                .unwrap()
                .agent_session_id,
            "claude-b"
        );
    }

    #[test]
    fn deleting_session_cascades_native_session_history() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params!["session-1", "Test", "claude_code", "agent", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
        )
        .unwrap();
        upsert_agent_session_mapping(&conn, "session-1", AgentKind::ClaudeCode, "claude-a")
            .unwrap();
        upsert_agent_session_mapping(&conn, "session-1", AgentKind::ClaudeCode, "claude-b")
            .unwrap();

        conn.execute("DELETE FROM sessions WHERE id = ?1", ["session-1"])
            .unwrap();

        assert!(list_native_sessions_for_cleanup(&conn, "session-1")
            .unwrap()
            .is_empty());
    }

    #[test]
    fn creates_forked_session_with_independent_mapping_and_lineage() {
        let mut conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, model, permission_config, plan_mode, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)",
            rusqlite::params![
                "parent",
                "Parent",
                "claude_code",
                "agent",
                "claude-sonnet",
                "{}",
                "off",
                "2026-01-01T00:00:00Z"
            ],
        )
        .unwrap();
        upsert_agent_session_mapping(&conn, "parent", AgentKind::ClaudeCode, "claude-parent")
            .unwrap();

        let child = create_forked_session(
            &mut conn,
            "parent",
            "claude-child",
            "assistant-event-1",
            Some("provider-message-1"),
            "Parent · 分支",
        )
        .unwrap();

        assert_eq!(child.parent_session_id.as_deref(), Some("parent"));
        assert_eq!(child.model.as_deref(), Some("claude-sonnet"));
        assert_eq!(
            get_agent_session_mapping(&conn, &child.id, AgentKind::ClaudeCode)
                .unwrap()
                .unwrap()
                .agent_session_id,
            "claude-child"
        );
        let lineage = conn
            .query_row(
                "SELECT parent_session_id, fork_event_id, fork_provider_message_id
                 FROM session_lineage WHERE child_session_id = ?1",
                [&child.id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(lineage.0, "parent");
        assert_eq!(lineage.1, "assistant-event-1");
        assert_eq!(lineage.2, "provider-message-1");
        // 分支标题在创建时就锁定，原生标题刷新不得抹掉「分支 ·」前缀。
        let title_locked: i64 = conn
            .query_row(
                "SELECT title_locked FROM sessions WHERE id = ?1",
                [&child.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(title_locked, 1);
        assert!(!refresh_auto_session_title(&conn, &child.id, "Native Title").unwrap());
        assert_eq!(
            get_session(&conn, &child.id).unwrap().unwrap().title,
            "Parent · 分支"
        );
    }

    #[test]
    fn upserts_and_reads_opencode_agent_session_mapping() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params!["session-opencode", "OpenCode", "opencode", "chat", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
        )
        .unwrap();

        let mapping = upsert_agent_session_mapping(
            &conn,
            "session-opencode",
            AgentKind::Opencode,
            "opencode-session-1",
        )
        .unwrap();

        assert_eq!(mapping.agent_kind, AgentKind::Opencode);
        assert_eq!(mapping.agent_session_id, "opencode-session-1");
        assert_eq!(
            get_agent_session_mapping(&conn, "session-opencode", AgentKind::Opencode)
                .unwrap()
                .unwrap()
                .agent_session_id,
            "opencode-session-1"
        );
    }

    #[test]
    fn deletes_opencode_mapping_for_reset() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params!["session-opencode", "OpenCode", "opencode", "chat", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
        )
        .unwrap();
        upsert_agent_session_mapping(
            &conn,
            "session-opencode",
            AgentKind::Opencode,
            "opencode-session-1",
        )
        .unwrap();

        delete_agent_session_mapping(&conn, "session-opencode", AgentKind::Opencode).unwrap();

        assert!(
            get_agent_session_mapping(&conn, "session-opencode", AgentKind::Opencode)
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn deletes_agent_session_mappings_when_session_is_deleted() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params!["session-1", "Test", "claude_code", "agent", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
        )
        .unwrap();
        upsert_agent_session_mapping(&conn, "session-1", AgentKind::ClaudeCode, "claude-a")
            .unwrap();

        conn.execute("DELETE FROM sessions WHERE id = ?1", ["session-1"])
            .unwrap();

        let loaded = get_agent_session_mapping(&conn, "session-1", AgentKind::ClaudeCode).unwrap();
        assert!(loaded.is_none());
    }

    #[test]
    fn deletes_one_agent_session_mapping_for_rewind() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params!["session-1", "Test", "claude_code", "agent", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
        )
        .unwrap();
        upsert_agent_session_mapping(&conn, "session-1", AgentKind::ClaudeCode, "claude-a")
            .unwrap();
        upsert_agent_session_mapping(&conn, "session-1", AgentKind::Codex, "codex-a").unwrap();

        delete_agent_session_mapping(&conn, "session-1", AgentKind::ClaudeCode).unwrap();

        assert!(
            get_agent_session_mapping(&conn, "session-1", AgentKind::ClaudeCode)
                .unwrap()
                .is_none()
        );
        assert_eq!(
            get_agent_session_mapping(&conn, "session-1", AgentKind::Codex)
                .unwrap()
                .expect("codex mapping should remain")
                .agent_session_id,
            "codex-a"
        );
    }

    #[test]
    fn updates_session_reasoning_effort_with_provider() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params!["session-1", "Test", "codex", "agent", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
        )
        .unwrap();

        update_session_provider(
            &conn,
            "session-1",
            Some("provider-1"),
            "gpt-5",
            Some("high"),
        )
        .unwrap();

        let sessions = get_all_sessions(&conn).unwrap();
        assert_eq!(sessions[0].model.as_deref(), Some("gpt-5"));
        assert_eq!(sessions[0].reasoning_effort.as_deref(), Some("high"));
        assert_eq!(sessions[0].updated_at, "2026-01-01T00:00:00Z");
    }

    #[test]
    fn updates_session_reasoning_effort_without_provider() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params!["session-1", "Test", "codex", "agent", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
        )
        .unwrap();

        update_session_reasoning_effort(&conn, "session-1", "high").unwrap();

        let sessions = get_all_sessions(&conn).unwrap();
        assert_eq!(sessions[0].reasoning_effort.as_deref(), Some("high"));
    }

    #[test]
    fn updates_all_session_settings_in_one_transaction() {
        let mut conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params!["session-1", "Test", "claude_code", "agent", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
        )
        .unwrap();

        update_session_settings(
            &mut conn,
            "session-1",
            AgentKind::Codex,
            r#"{"kind":"codex","sandboxMode":"workspace-write"}"#,
            "on",
            Some("provider-1"),
            Some("gpt-5"),
            Some("medium"),
        )
        .unwrap();

        let session = get_session(&conn, "session-1").unwrap().unwrap();
        assert_eq!(session.agent_kind, AgentKind::Codex);
        assert_eq!(session.provider_id.as_deref(), Some("provider-1"));
        assert_eq!(session.model.as_deref(), Some("gpt-5"));
        assert_eq!(session.reasoning_effort.as_deref(), Some("medium"));
        assert_eq!(
            session.permission_config.as_deref(),
            Some(r#"{"kind":"codex","sandboxMode":"workspace-write"}"#)
        );
        assert_eq!(session.plan_mode.as_deref(), Some("on"));
    }

    #[test]
    fn creates_session_with_permission_snapshot_and_plan_mode() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();

        let permission_config = r#"{"kind":"codex","sandboxMode":"workspace-write","approvalPolicy":"on-request","networkAccessEnabled":false}"#;
        let created = super::create_session_with_mode_and_permissions(
            &conn,
            "Permissioned",
            AgentKind::Codex,
            "agent",
            Some(permission_config),
            Some("on"),
            None,
        )
        .unwrap();

        assert_eq!(
            created.permission_config.as_deref(),
            Some(permission_config)
        );
        assert_eq!(created.plan_mode.as_deref(), Some("on"));

        let sessions = get_all_sessions(&conn).unwrap();
        assert_eq!(
            sessions[0].permission_config.as_deref(),
            Some(permission_config)
        );
        assert_eq!(sessions[0].plan_mode.as_deref(), Some("on"));
    }

    #[test]
    fn active_session_listing_excludes_archived_sessions() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![
                "session-active",
                "Active",
                "codex",
                "agent",
                "2026-06-19T00:00:00Z",
                "2026-06-19T00:00:00Z"
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![
                "session-archived",
                "Archived",
                "codex",
                "agent",
                "2026-06-18T00:00:00Z",
                "2026-06-18T00:00:00Z"
            ],
        )
        .unwrap();

        archive_session(&conn, "session-archived").unwrap();

        let active = get_all_sessions(&conn).unwrap();
        let archived = get_all_archived_sessions(&conn).unwrap();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].id, "session-active");
        assert!(!active[0].is_archived);
        assert_eq!(archived.len(), 1);
        assert_eq!(archived[0].id, "session-archived");
        assert!(archived[0].is_archived);
    }

    #[test]
    fn set_session_pinned_marks_session_and_active_listing_returns_it() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![
                "session-pinned",
                "Pinned",
                "codex",
                "agent",
                "2026-06-20T00:00:00Z",
                "2026-06-20T00:00:00Z"
            ],
        )
        .unwrap();

        set_session_pinned(&conn, "session-pinned", true).unwrap();

        let sessions = get_all_sessions(&conn).unwrap();
        assert_eq!(sessions[0].id, "session-pinned");
        assert!(sessions[0].is_pinned);
    }

    #[test]
    fn unarchive_session_returns_it_to_active_listing() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at, is_archived)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            rusqlite::params![
                "session-archived",
                "Archived",
                "codex",
                "agent",
                "2026-06-18T00:00:00Z",
                "2026-06-18T00:00:00Z",
                1
            ],
        )
        .unwrap();

        unarchive_session(&conn, "session-archived").unwrap();

        let active = get_all_sessions(&conn).unwrap();
        let archived = get_all_archived_sessions(&conn).unwrap();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].id, "session-archived");
        assert!(!active[0].is_archived);
        assert!(archived.is_empty());
    }

    fn insert_session_at(conn: &Connection, id: &str, agent_kind: &str, created_at: &str) {
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![id, "Test", agent_kind, "agent", created_at, created_at],
        )
        .unwrap();
    }

    #[test]
    fn aggregates_usage_heatmap_by_day() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();

        let now = chrono::Utc::now();
        let today = now.format("%Y-%m-%dT00:00:00Z").to_string();
        let yesterday = (now - chrono::Duration::days(1))
            .format("%Y-%m-%dT00:00:00Z")
            .to_string();

        insert_session_at(&conn, "session-1", "claude_code", &today);
        insert_session_at(&conn, "session-2", "codex", &today);
        insert_session_at(&conn, "session-3", "claude_code", &yesterday);

        let heatmap = get_usage_heatmap(&conn).unwrap();

        let today_date = now.format("%Y-%m-%d").to_string();
        let yesterday_date = (now - chrono::Duration::days(1))
            .format("%Y-%m-%d")
            .to_string();

        let today_entry = heatmap
            .iter()
            .find(|day| day.date == today_date)
            .expect("today should be in heatmap");
        assert_eq!(today_entry.count, 2);

        let yesterday_entry = heatmap
            .iter()
            .find(|day| day.date == yesterday_date)
            .expect("yesterday should be in heatmap");
        assert_eq!(yesterday_entry.count, 1);
    }

    #[test]
    fn gets_usage_overview_with_and_without_agent_kind_filter() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();

        let now = chrono::Utc::now();
        let today = now.format("%Y-%m-%dT00:00:00Z").to_string();
        let yesterday = (now - chrono::Duration::days(1))
            .format("%Y-%m-%dT00:00:00Z")
            .to_string();

        insert_session_at(&conn, "session-1", "claude_code", &today);
        insert_session_at(&conn, "session-2", "codex", &today);
        insert_session_at(&conn, "session-3", "claude_code", &yesterday);

        let all_overview = get_usage_overview(&conn, None, 30).unwrap();
        assert_eq!(all_overview.total_sessions, 3);
        assert_eq!(all_overview.active_days, 2);

        let claude_overview = get_usage_overview(&conn, Some("claude_code"), 30).unwrap();
        assert_eq!(claude_overview.total_sessions, 2);
        assert_eq!(claude_overview.active_days, 2);

        let codex_overview = get_usage_overview(&conn, Some("codex"), 30).unwrap();
        assert_eq!(codex_overview.total_sessions, 1);
        assert_eq!(codex_overview.active_days, 1);
    }

    #[test]
    fn gets_agent_distribution_within_days_window() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();

        let now = chrono::Utc::now();
        let today = now.format("%Y-%m-%dT00:00:00Z").to_string();
        let old = (now - chrono::Duration::days(60))
            .format("%Y-%m-%dT00:00:00Z")
            .to_string();

        insert_session_at(&conn, "session-1", "claude_code", &today);
        insert_session_at(&conn, "session-2", "claude_code", &today);
        insert_session_at(&conn, "session-3", "codex", &today);
        insert_session_at(&conn, "session-old", "codex", &old);

        let dist = get_agent_distribution(&conn, 30).unwrap();
        assert_eq!(dist.len(), 2);

        let claude = dist
            .iter()
            .find(|d| d.agent_kind == "claude_code")
            .expect("claude_code should be present");
        assert_eq!(claude.count, 2);

        let codex = dist
            .iter()
            .find(|d| d.agent_kind == "codex")
            .expect("codex should be present");
        assert_eq!(codex.count, 1);
    }

    #[test]
    fn gets_model_distribution_with_unknown_group_and_agent_filter() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();

        let now = chrono::Utc::now();
        let today = now.format("%Y-%m-%dT00:00:00Z").to_string();

        // session with model
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, model, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
            rusqlite::params![
                "session-1",
                "A",
                "claude_code",
                "agent",
                "claude-sonnet-4",
                &today
            ],
        )
        .unwrap();
        // session without model (NULL)
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params!["session-2", "B", "claude_code", "agent", &today, &today],
        )
        .unwrap();
        // session with empty model string
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, model, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
            rusqlite::params!["session-3", "C", "codex", "agent", "", &today],
        )
        .unwrap();

        let all = get_model_distribution(&conn, None, 30).unwrap();
        let unknown = all
            .iter()
            .find(|d| d.model == "未知模型")
            .expect("unknown model group should exist");
        assert_eq!(unknown.session_count, 2);

        let claude_only = get_model_distribution(&conn, Some("claude_code"), 30).unwrap();
        let claude_unknown = claude_only
            .iter()
            .find(|d| d.model == "未知模型")
            .expect("unknown model group should exist for claude_code");
        assert_eq!(claude_unknown.session_count, 1);
    }

    #[test]
    fn imports_snapshot_idempotently_and_rewrites_session_id() {
        let mut conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        let snapshot = ImportedSessionSnapshot {
            agent_kind: AgentKind::Codex,
            agent_session_id: "codex-import-1".to_string(),
            title: "Imported Codex".to_string(),
            created_at: "2026-07-30T10:00:00Z".to_string(),
            updated_at: "2026-07-30T10:05:00Z".to_string(),
            project_id: None,
            source_locator: "C:/Users/test/.codex/sessions/one.jsonl".to_string(),
            source_fingerprint: "one:1".to_string(),
            source_modified_at: Some("2026-07-30T10:05:00Z".to_string()),
            cwd: Some("C:/workspace".to_string()),
            events: vec![serde_json::json!({
                "type": "user_message",
                "session_id": "codex-import-1",
                "event_id": "event-1",
                "content": [{"type": "text", "text": "hello"}]
            })],
        };

        let (created, changed) = import_session_snapshot(&mut conn, &snapshot, false).unwrap();
        assert!(changed);
        assert_eq!(created.origin, "imported");
        assert!(!created.is_read_only);
        assert_eq!(
            get_agent_session_mapping(&conn, &created.id, AgentKind::Codex)
                .unwrap()
                .unwrap()
                .agent_session_id,
            "codex-import-1"
        );

        let events = get_session_timeline(&conn, &created.id).unwrap().unwrap();
        assert_eq!(events[0]["session_id"], created.id);
        assert_eq!(events[0]["event_id"], "event-1");

        let (same, changed_again) = import_session_snapshot(&mut conn, &snapshot, false).unwrap();
        assert_eq!(same.id, created.id);
        assert!(!changed_again);
        assert_eq!(get_all_sessions(&conn).unwrap().len(), 1);
    }

    #[test]
    fn refresh_import_restores_a_failed_session_and_keeps_mapping() {
        let mut conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        let snapshot = ImportedSessionSnapshot {
            agent_kind: AgentKind::ClaudeCode,
            agent_session_id: "claude-import-1".to_string(),
            title: "Imported Claude".to_string(),
            created_at: "2026-01-01T10:00:00Z".to_string(),
            updated_at: "2026-01-01T10:05:00Z".to_string(),
            project_id: None,
            source_locator: "C:/Users/test/.claude/session.jsonl".to_string(),
            source_fingerprint: "claude:1".to_string(),
            source_modified_at: Some("2026-01-01T10:05:00Z".to_string()),
            cwd: Some("C:/workspace".to_string()),
            events: vec![serde_json::json!({
                "type": "user_message",
                "session_id": "claude-import-1",
                "event_id": "event-1",
                "content": [{"type": "text", "text": "hello"}]
            })],
        };

        let (created, _) = import_session_snapshot(&mut conn, &snapshot, false).unwrap();
        set_session_read_only(&conn, &created.id, true).unwrap();
        let (refreshed, changed) = import_session_snapshot(&mut conn, &snapshot, true).unwrap();

        assert!(changed);
        assert!(!refreshed.is_read_only);
        assert_eq!(
            get_agent_session_mapping(&conn, &created.id, AgentKind::ClaudeCode)
                .unwrap()
                .unwrap()
                .agent_session_id,
            "claude-import-1"
        );
    }

    fn insert_test_session(conn: &Connection, session_id: &str, agent_kind: &str) {
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![session_id, "Test", agent_kind, "agent", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
        )
        .unwrap();
    }

    #[test]
    fn append_timeline_events_increments_sequence() {
        let mut conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        insert_test_session(&conn, "session-1", "claude_code");

        let first =
            serde_json::json!({ "type": "user_message", "event_id": "e1", "content": "hi" });
        let first_sequence = append_timeline_events(&mut conn, "session-1", &[first]).unwrap();
        let second =
            serde_json::json!({ "type": "assistant_message", "event_id": "e2", "content": [] });
        let second_sequence = append_timeline_events(&mut conn, "session-1", &[second]).unwrap();

        let events = get_session_events_after(&conn, "session-1", -1).unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(first_sequence, 0);
        assert_eq!(second_sequence, 1);
    }

    #[test]
    fn filter_new_timeline_event_indexes_skips_existing_event_ids() {
        let mut conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        insert_test_session(&conn, "session-1", "claude_code");

        append_timeline_events(
            &mut conn,
            "session-1",
            &[serde_json::json!({ "type": "user_message", "event_id": "e1", "content": "hi" })],
        )
        .unwrap();

        let candidates = vec![
            serde_json::json!({ "type": "user_message", "event_id": "e1", "content": "hi" }),
            serde_json::json!({ "type": "turn_finished", "event_id": "e2" }),
            serde_json::json!({ "type": "diagnostic", "content": "no id" }),
        ];
        let new_indexes =
            filter_new_timeline_event_indexes(&conn, "session-1", &candidates).unwrap();
        assert_eq!(new_indexes, vec![1, 2]);
    }

    #[test]
    fn sessions_with_legacy_timeline_artifacts_flags_delta_and_duplicate_rows() {
        let mut conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        insert_test_session(&conn, "session-delta", "pi");
        insert_test_session(&conn, "session-dup", "opencode");
        insert_test_session(&conn, "session-clean", "claude_code");

        append_timeline_events(
            &mut conn,
            "session-delta",
            &[serde_json::json!({
                "type": "reasoning_delta",
                "event_id": "d1",
                "text": "thinking"
            })],
        )
        .unwrap();
        append_timeline_events(
            &mut conn,
            "session-dup",
            &[
                serde_json::json!({ "type": "user_message", "event_id": "dup-1", "content": "hi" }),
                serde_json::json!({ "type": "user_message", "event_id": "dup-1", "content": "hi" }),
            ],
        )
        .unwrap();
        append_timeline_events(
            &mut conn,
            "session-clean",
            &[serde_json::json!({ "type": "user_message", "event_id": "ok-1", "content": "hi" })],
        )
        .unwrap();

        let mut flagged = sessions_with_legacy_timeline_artifacts(&conn).unwrap();
        flagged.sort();
        assert_eq!(flagged, vec!["session-delta", "session-dup"]);
    }

    #[test]
    fn append_timeline_events_resolves_provider_session_ids() {
        let mut conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        insert_test_session(&conn, "app-session-1", "claude_code");
        upsert_agent_session_mapping(
            &conn,
            "app-session-1",
            AgentKind::ClaudeCode,
            "claude-session-1",
        )
        .unwrap();

        let event = serde_json::json!({
            "type": "text_delta",
            "event_id": "delta-1",
            "text": "hello"
        });
        append_timeline_events(&mut conn, "claude-session-1", &[event]).unwrap();

        let events = get_session_events_after(&conn, "app-session-1", -1).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(
            events[0].get("session_id").and_then(Value::as_str),
            Some("app-session-1")
        );
        assert_eq!(
            resolve_app_session_id_for_timeline(&conn, "claude-session-1").unwrap(),
            "app-session-1"
        );
    }

    #[test]
    fn clear_session_timeline_removes_snapshots() {
        let mut conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        insert_test_session(&conn, "session-1", "claude_code");
        append_timeline_events(
            &mut conn,
            "session-1",
            &[serde_json::json!({ "type": "user_message", "event_id": "e1", "content": "hi" })],
        )
        .unwrap();

        clear_session_timeline(&conn, "session-1").unwrap();

        assert!(get_session_timeline(&conn, "session-1").unwrap().is_none());
    }

    #[test]
    fn rebuild_renumbers_the_timeline_and_exposes_a_lower_ceiling() {
        // 契约:时间线重建(replace_session_timeline)后序号从 0 重新编号,因此重建后的
        // 最高序号可能低于重建前。客户端去重水位线只增不减的话,此后每一帧(含回合
        // 终止帧)都会被丢掉,UI 卡在「正在执行」—— daemon 必须广播 timeline_reset
        // 让客户端把水位线一起回退。
        let mut conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        insert_test_session(&conn, "session-1", "claude_code");
        append_timeline_events(
            &mut conn,
            "session-1",
            &[
                serde_json::json!({ "type": "user_message", "event_id": "e1", "content": "a" }),
                serde_json::json!({ "type": "user_message", "event_id": "e2", "content": "b" }),
                serde_json::json!({ "type": "user_message", "event_id": "e3", "content": "c" }),
            ],
        )
        .unwrap();
        assert_eq!(
            session_timeline_max_sequence(&conn, "session-1").unwrap(),
            2
        );

        replace_session_timeline(
            &mut conn,
            "session-1",
            &[serde_json::json!({ "type": "user_message", "event_id": "e1", "content": "a" })],
        )
        .unwrap();

        assert_eq!(
            session_timeline_max_sequence(&conn, "session-1").unwrap(),
            0
        );
    }

    #[test]
    fn cleared_timeline_reports_an_empty_ceiling() {
        let mut conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        insert_test_session(&conn, "session-1", "claude_code");
        append_timeline_events(
            &mut conn,
            "session-1",
            &[serde_json::json!({ "type": "user_message", "event_id": "e1", "content": "a" })],
        )
        .unwrap();

        clear_session_timeline(&conn, "session-1").unwrap();

        assert_eq!(
            session_timeline_max_sequence(&conn, "session-1").unwrap(),
            -1
        );
    }

    #[test]
    fn fetch_session_timeline_supports_tail_after_and_before_pages() {
        let mut conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        insert_test_session(&conn, "session-1", "claude_code");

        let events: Vec<Value> = (0..5)
            .map(|index| serde_json::json!({ "type": "user_message", "event_id": format!("e{index}") }))
            .collect();
        append_timeline_events(&mut conn, "session-1", &events).unwrap();

        let tail =
            fetch_session_timeline(&conn, "session-1", super::TimelineDirection::Tail, None, 2)
                .unwrap();
        assert_eq!(tail.events.len(), 2);
        assert_eq!(tail.seq_start, 3);
        assert_eq!(tail.seq_end, 4);
        assert!(tail.has_older);
        assert!(!tail.has_newer);

        let after = fetch_session_timeline(
            &conn,
            "session-1",
            super::TimelineDirection::After,
            Some(1),
            2,
        )
        .unwrap();
        assert_eq!(after.seq_start, 2);
        assert_eq!(after.seq_end, 3);
        assert!(after.has_newer);

        let before = fetch_session_timeline(
            &conn,
            "session-1",
            super::TimelineDirection::Before,
            Some(3),
            2,
        )
        .unwrap();
        assert_eq!(before.seq_start, 1);
        assert_eq!(before.seq_end, 2);
        assert!(before.has_older);
        assert!(before.has_newer);

        for (index, event) in tail.events.iter().enumerate() {
            assert_eq!(
                event.get("sequence").and_then(Value::as_i64),
                Some((3 + index) as i64)
            );
        }
    }

    #[test]
    fn subagent_sticky_upsert_preserves_omitted_fields_and_blocks_resurrection() {
        let mut conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        insert_test_session(&conn, "session-1", "claude_code");

        super::upsert_session_subagent(
            &mut conn,
            &serde_json::json!({
                "type": "subagent_upsert",
                "session_id": "session-1",
                "subagent_id": "toolu_1",
                "provider": "claude",
                "title": "Explore",
                "description": "find entry points",
                "status": "running",
                "tool_call_id": "toolu_1"
            }),
        )
        .unwrap();

        // Omitted fields keep their value; subtitle arrives later.
        super::upsert_session_subagent(
            &mut conn,
            &serde_json::json!({
                "type": "subagent_upsert",
                "session_id": "session-1",
                "subagent_id": "toolu_1",
                "subtitle": "tokens up 3.2k"
            }),
        )
        .unwrap();

        // Terminal status, then a stale running patch must not resurrect.
        super::upsert_session_subagent(
            &mut conn,
            &serde_json::json!({
                "type": "subagent_upsert",
                "session_id": "session-1",
                "subagent_id": "toolu_1",
                "status": "completed"
            }),
        )
        .unwrap();
        super::upsert_session_subagent(
            &mut conn,
            &serde_json::json!({
                "type": "subagent_upsert",
                "session_id": "session-1",
                "subagent_id": "toolu_1",
                "status": "running"
            }),
        )
        .unwrap();

        let subagents = super::list_session_subagents(&conn, "session-1").unwrap();
        assert_eq!(subagents.len(), 1);
        let descriptor = &subagents[0];
        assert_eq!(descriptor.title.as_deref(), Some("Explore"));
        assert_eq!(descriptor.description.as_deref(), Some("find entry points"));
        assert_eq!(descriptor.subtitle.as_deref(), Some("tokens up 3.2k"));
        assert_eq!(descriptor.status, "completed");
    }

    #[test]
    fn replace_session_subagent_timeline_swaps_rows_in_sequence_order() {
        let mut conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        insert_test_session(&conn, "session-1", "opencode");

        super::append_session_subagent_event(
            &mut conn,
            &serde_json::json!({
                "type": "subagent_timeline",
                "session_id": "session-1",
                "subagent_id": "call_1",
                "provider": "opencode",
                "event": { "type": "tool_started", "event_id": "old-1", "sequence": 0, "tool_use_id": "t1", "name": "read", "input": {} },
                "event_id": "env-old-1"
            }),
        )
        .unwrap();

        let replacement = vec![
            serde_json::json!({
                "type": "subagent_timeline",
                "session_id": "session-1",
                "subagent_id": "call_1",
                "event": { "type": "tool_started", "event_id": "new-1", "sequence": 0, "tool_use_id": "t1", "name": "read", "input": { "filePath": "D:/demo/package.json" } },
                "event_id": "env-new-1"
            }),
            serde_json::json!({
                "type": "subagent_timeline",
                "session_id": "session-1",
                "subagent_id": "call_1",
                "event": { "type": "tool_finished", "event_id": "new-2", "sequence": 1, "tool_use_id": "t1", "content": "body", "is_error": false },
                "event_id": "env-new-2"
            }),
        ];
        super::replace_session_subagent_timeline(&mut conn, "session-1", "call_1", &replacement)
            .unwrap();

        let events = super::load_session_subagent_events(&conn, "session-1", "call_1").unwrap();
        let kinds: Vec<&str> = events
            .iter()
            .map(|event| event["type"].as_str().unwrap())
            .collect();
        assert_eq!(kinds, vec!["tool_started", "tool_finished"]);
        assert_eq!(events[0]["input"]["filePath"], "D:/demo/package.json");
        assert_eq!(events[1]["sequence"], 1);
    }

    #[test]
    fn subagent_upsert_explicit_null_clears_field() {
        let mut conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        insert_test_session(&conn, "session-1", "claude_code");

        super::upsert_session_subagent(
            &mut conn,
            &serde_json::json!({
                "type": "subagent_upsert",
                "session_id": "session-1",
                "subagent_id": "toolu_1",
                "subtitle": "working"
            }),
        )
        .unwrap();
        super::upsert_session_subagent(
            &mut conn,
            &serde_json::json!({
                "type": "subagent_upsert",
                "session_id": "session-1",
                "subagent_id": "toolu_1",
                "subtitle": serde_json::Value::Null
            }),
        )
        .unwrap();

        let subagents = super::list_session_subagents(&conn, "session-1").unwrap();
        assert_eq!(subagents[0].subtitle, None);
    }

    #[test]
    fn subagent_events_dedup_on_event_id_and_load_in_sequence_order() {
        let mut conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        insert_test_session(&conn, "session-1", "claude_code");

        super::upsert_session_subagent(
            &mut conn,
            &serde_json::json!({
                "type": "subagent_upsert",
                "session_id": "session-1",
                "subagent_id": "toolu_1",
                "provider": "claude",
                "status": "running"
            }),
        )
        .unwrap();

        let timeline_event = |sequence: i64, event_id: &str| {
            serde_json::json!({
                "type": "subagent_timeline",
                "session_id": "session-1",
                "subagent_id": "toolu_1",
                "event": {
                    "type": "tool_started",
                    "tool_use_id": "child-1",
                    "name": "Grep",
                    "input": {},
                    "event_id": event_id,
                    "sequence": sequence
                }
            })
        };

        super::append_session_subagent_event(&mut conn, &timeline_event(0, "evt-0")).unwrap();
        super::append_session_subagent_event(&mut conn, &timeline_event(1, "evt-1")).unwrap();
        // Same event_id delivered again (fresh sequence) must not double-write.
        super::append_session_subagent_event(&mut conn, &timeline_event(9, "evt-1")).unwrap();

        let events = super::load_session_subagent_events(&conn, "session-1", "toolu_1").unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0]["event_id"], "evt-0");
        assert_eq!(events[1]["event_id"], "evt-1");

        // Timeline rows never leak into the parent timeline.
        let parent = super::fetch_session_timeline(
            &conn,
            "session-1",
            super::TimelineDirection::Tail,
            None,
            50,
        )
        .unwrap();
        assert!(parent.events.is_empty());
    }

    #[test]
    fn deleting_session_cascades_subagent_tables() {
        let mut conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        insert_test_session(&conn, "session-1", "claude_code");

        super::upsert_session_subagent(
            &mut conn,
            &serde_json::json!({
                "type": "subagent_upsert",
                "session_id": "session-1",
                "subagent_id": "toolu_1",
                "provider": "claude",
                "status": "running"
            }),
        )
        .unwrap();
        super::append_session_subagent_event(
            &mut conn,
            &serde_json::json!({
                "type": "subagent_timeline",
                "session_id": "session-1",
                "subagent_id": "toolu_1",
                "event": { "type": "tool_started", "tool_use_id": "c1", "name": "Grep", "input": {}, "event_id": "e1", "sequence": 0 }
            }),
        )
        .unwrap();

        conn.execute("DELETE FROM sessions WHERE id = ?1", ["session-1"])
            .unwrap();

        assert!(super::list_session_subagents(&conn, "session-1")
            .unwrap()
            .is_empty());
        assert!(
            super::load_session_subagent_events(&conn, "session-1", "toolu_1")
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn session_open_reconciles_stale_running_descriptors_to_failed() {
        let mut conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        insert_test_session(&conn, "session-1", "claude_code");

        super::upsert_session_subagent(
            &mut conn,
            &serde_json::json!({
                "type": "subagent_upsert",
                "session_id": "session-1",
                "subagent_id": "toolu_1",
                "provider": "claude",
                "status": "running"
            }),
        )
        .unwrap();
        super::upsert_session_subagent(
            &mut conn,
            &serde_json::json!({
                "type": "subagent_upsert",
                "session_id": "session-1",
                "subagent_id": "toolu_2",
                "provider": "claude",
                "status": "completed"
            }),
        )
        .unwrap();

        super::reconcile_running_session_subagents(&conn, "session-1").unwrap();

        let statuses: Vec<(String, String)> = super::list_session_subagents(&conn, "session-1")
            .unwrap()
            .into_iter()
            .map(|item| (item.subagent_id, item.status))
            .collect();
        assert_eq!(
            statuses,
            vec![
                ("toolu_1".to_string(), "failed".to_string()),
                ("toolu_2".to_string(), "completed".to_string()),
            ]
        );
    }

    #[test]
    fn has_running_session_subagents_tracks_liveness_per_session() {
        let mut conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        insert_test_session(&conn, "session-1", "claude_code");

        assert!(!super::has_running_session_subagents(&conn, "session-1").unwrap());

        super::upsert_session_subagent(
            &mut conn,
            &serde_json::json!({
                "type": "subagent_upsert",
                "session_id": "session-1",
                "subagent_id": "toolu_1",
                "provider": "claude",
                "status": "completed"
            }),
        )
        .unwrap();
        assert!(!super::has_running_session_subagents(&conn, "session-1").unwrap());

        super::upsert_session_subagent(
            &mut conn,
            &serde_json::json!({
                "type": "subagent_upsert",
                "session_id": "session-1",
                "subagent_id": "toolu_2",
                "provider": "claude",
                "status": "running"
            }),
        )
        .unwrap();
        assert!(super::has_running_session_subagents(&conn, "session-1").unwrap());
        assert!(!super::has_running_session_subagents(&conn, "session-2").unwrap());
    }

    fn insert_title_session(conn: &Connection, id: &str, title: &str) {
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![id, title, "claude_code", "chat", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
        )
        .unwrap();
    }

    #[test]
    fn refresh_auto_session_title_respects_lock_and_change_semantics() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        insert_title_session(&conn, "session-1", "Seed");

        // 正常刷新
        assert!(refresh_auto_session_title(&conn, "session-1", "Native title").unwrap());
        assert_eq!(
            get_session(&conn, "session-1").unwrap().unwrap().title,
            "Native title"
        );

        // 未变化 → 不写
        assert!(!refresh_auto_session_title(&conn, "session-1", "Native title").unwrap());

        // 手动改名锁定后，原生标题刷新跳过
        rename_session_title(&conn, "session-1", "My name").unwrap();
        assert_eq!(
            get_session(&conn, "session-1").unwrap().unwrap().title,
            "My name"
        );
        assert!(!refresh_auto_session_title(&conn, "session-1", "Another native").unwrap());
        assert_eq!(
            get_session(&conn, "session-1").unwrap().unwrap().title,
            "My name"
        );

        // 未知会话 → 无写入无报错
        assert!(!refresh_auto_session_title(&conn, "missing", "x").unwrap());

        // 空标题 → 拒绝
        assert!(!refresh_auto_session_title(&conn, "session-1", "   \n  ").unwrap());
    }

    #[test]
    fn normalize_session_title_takes_first_line_and_truncates() {
        assert_eq!(
            normalize_session_title("First line\nSecond line"),
            "First line"
        );
        assert_eq!(normalize_session_title("  padded  "), "padded");
        let long = "长".repeat(100);
        let normalized = normalize_session_title(&long);
        assert_eq!(normalized.chars().count(), 81);
        assert!(normalized.ends_with('…'));
    }

    #[test]
    fn reimport_updates_timeline_but_keeps_locked_title() {
        let mut conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        let snapshot = ImportedSessionSnapshot {
            agent_kind: AgentKind::ClaudeCode,
            agent_session_id: "claude-lock-1".to_string(),
            title: "Imported Claude".to_string(),
            created_at: "2026-01-01T10:00:00Z".to_string(),
            updated_at: "2026-01-01T10:05:00Z".to_string(),
            project_id: None,
            source_locator: "C:/Users/test/.claude/session.jsonl".to_string(),
            source_fingerprint: "claude:1".to_string(),
            source_modified_at: Some("2026-01-01T10:05:00Z".to_string()),
            cwd: Some("C:/workspace".to_string()),
            events: vec![serde_json::json!({
                "type": "user_message",
                "session_id": "claude-lock-1",
                "event_id": "event-1",
                "content": [{"type": "text", "text": "hello"}]
            })],
        };

        let (created, _) = import_session_snapshot(&mut conn, &snapshot, false).unwrap();
        rename_session_title(&conn, &created.id, "My name").unwrap();

        // 重新导入（resync）：时间线更新、只读解除，但锁定的标题不被覆盖。
        let refreshed = ImportedSessionSnapshot {
            title: "Native title from disk".to_string(),
            source_fingerprint: "claude:2".to_string(),
            updated_at: "2026-01-01T10:30:00Z".to_string(),
            events: vec![
                serde_json::json!({
                    "type": "user_message",
                    "session_id": "claude-lock-1",
                    "event_id": "event-1",
                    "content": [{"type": "text", "text": "hello"}]
                }),
                serde_json::json!({
                    "type": "assistant_message",
                    "session_id": "claude-lock-1",
                    "event_id": "event-2",
                    "content": [{"type": "text", "text": "reply"}]
                }),
            ],
            ..snapshot.clone()
        };
        let (updated, changed) = import_session_snapshot(&mut conn, &refreshed, true).unwrap();
        assert!(changed);
        assert_eq!(updated.id, created.id);
        assert_eq!(updated.title, "My name");
        assert!(!updated.is_read_only);
        let events = get_session_timeline(&conn, &created.id).unwrap().unwrap();
        assert_eq!(events.len(), 2);
    }

    fn insert_bare_session(conn: &Connection, session_id: &str, working_path: Option<&str>) {
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, working_path, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
            rusqlite::params![
                session_id,
                "Test",
                "opencode",
                "agent",
                working_path,
                "2026-01-01T00:00:00Z"
            ],
        )
        .unwrap();
    }

    #[test]
    fn samples_git_branch_only_when_working_path_changes() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        insert_bare_session(&conn, "session-1", None);

        // 工作路径首次建立：需要采样启动分支。
        assert!(
            session_needs_git_branch_capture(&conn, "session-1", "D:/project/codeMUX").unwrap()
        );
        update_session_working_path(
            &conn,
            "session-1",
            "D:/project/codeMUX",
            GitBranchWrite::Capture(Some("feature/hover".to_string())),
        )
        .unwrap();

        let session = get_session(&conn, "session-1").unwrap().unwrap();
        assert_eq!(session.working_path.as_deref(), Some("D:/project/codeMUX"));
        assert_eq!(session.git_branch.as_deref(), Some("feature/hover"));

        // 每条消息都会重写同一个路径：不重新采样，启动分支保持首次结果。
        assert!(
            !session_needs_git_branch_capture(&conn, "session-1", "D:/project/codeMUX").unwrap()
        );
        update_session_working_path(
            &conn,
            "session-1",
            "D:/project/codeMUX",
            GitBranchWrite::Keep,
        )
        .unwrap();
        let session = get_session(&conn, "session-1").unwrap().unwrap();
        assert_eq!(session.git_branch.as_deref(), Some("feature/hover"));

        // 工作目录换了：按新路径重新采样。
        assert!(session_needs_git_branch_capture(&conn, "session-1", "D:/project/other").unwrap());
    }

    #[test]
    fn keeps_git_branch_when_sampled_path_is_not_a_repository() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        insert_bare_session(&conn, "session-1", None);

        update_session_working_path(
            &conn,
            "session-1",
            "D:/not-a-repo",
            GitBranchWrite::Capture(None),
        )
        .unwrap();

        let session = get_session(&conn, "session-1").unwrap().unwrap();
        assert_eq!(session.working_path.as_deref(), Some("D:/not-a-repo"));
        assert_eq!(session.git_branch, None);
    }

    #[test]
    fn does_not_backfill_git_branch_for_legacy_sessions() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        insert_bare_session(&conn, "session-1", Some("D:/project/codeMUX"));

        // 升级前已有的会话：路径在库里、启动分支为空。这里刻意不回填——每次发消息
        // 补一次 Git 采样等于把实时查询搬到写路径上，前端对这类会话仍回退实时查询。
        assert!(
            !session_needs_git_branch_capture(&conn, "session-1", "D:/project/codeMUX").unwrap()
        );
    }

    #[test]
    fn forked_session_inherits_git_branch() {
        let mut conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, agent_kind, mode, working_path, git_branch, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
            rusqlite::params![
                "session-1",
                "Parent",
                "opencode",
                "agent",
                "D:/project/codeMUX",
                "feature/hover",
                "2026-01-01T00:00:00Z"
            ],
        )
        .unwrap();

        let child = create_forked_session(
            &mut conn,
            "session-1",
            "agent-1",
            "fork-event-1",
            None,
            "分支 · 排查",
        )
        .unwrap();

        assert_eq!(child.working_path.as_deref(), Some("D:/project/codeMUX"));
        assert_eq!(child.git_branch.as_deref(), Some("feature/hover"));
        // fork 落在同一个工作目录上，后续写入不该把启动分支改掉。
        assert!(!session_needs_git_branch_capture(&conn, &child.id, "D:/project/codeMUX").unwrap());
    }

    fn roots(paths: &[&str]) -> Vec<String> {
        paths.iter().map(|path| path.to_string()).collect()
    }

    fn project_ids(conn: &Connection) -> Vec<String> {
        get_all_projects(conn)
            .unwrap()
            .into_iter()
            .map(|project| project.id)
            .collect()
    }

    #[test]
    fn creates_multi_root_projects_in_selection_order() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();

        let project = create_project(
            &conn,
            "Fullstack",
            &roots(&["D:/work/frontend", "D:/work/backend", "D:/work/shared"]),
        )
        .unwrap();

        let roots = get_project_roots(&conn, &project.id).unwrap();
        assert_eq!(
            roots
                .iter()
                .map(|root| root.path.as_str())
                .collect::<Vec<_>>(),
            vec!["D:/work/frontend", "D:/work/backend", "D:/work/shared"]
        );
        assert_eq!(roots[0].position, 0);
        assert!(roots[0].is_primary);
        assert!(!roots[1].is_primary);
        assert_eq!(
            get_primary_root(&conn, &project.id).unwrap().as_deref(),
            Some("D:/work/frontend")
        );
    }

    #[test]
    fn dedupes_project_roots_within_a_project() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();

        let project = create_project(
            &conn,
            "Demo",
            &roots(&["D:/work/app/", "D:/work/app", "D:/work/lib"]),
        )
        .unwrap();

        let roots = get_project_roots(&conn, &project.id).unwrap();
        assert_eq!(
            roots
                .iter()
                .map(|root| root.path.as_str())
                .collect::<Vec<_>>(),
            vec!["D:/work/app", "D:/work/lib"]
        );
    }

    #[test]
    fn rejects_a_project_without_roots() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();

        assert!(create_project(&conn, "Empty", &[]).is_err());
        assert!(create_project(&conn, "Blank", &roots(&["   "])).is_err());
    }

    #[test]
    fn new_projects_are_listed_first() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();

        let first = create_project(&conn, "First", &roots(&["D:/work/first"])).unwrap();
        let second = create_project(&conn, "Second", &roots(&["D:/work/second"])).unwrap();

        assert_eq!(project_ids(&conn), vec![second.id, first.id]);
    }

    #[test]
    fn reorder_projects_applies_ids_order_and_keeps_unlisted_projects_last() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        let a = create_project(&conn, "A", &roots(&["D:/work/a"])).unwrap();
        let b = create_project(&conn, "B", &roots(&["D:/work/b"])).unwrap();
        let c = create_project(&conn, "C", &roots(&["D:/work/c"])).unwrap();
        // 创建顺序决定初始顺序：C、B、A。
        assert_eq!(
            project_ids(&conn),
            vec![c.id.clone(), b.id.clone(), a.id.clone()]
        );

        reorder_projects(&conn, &[c.id.clone(), a.id.clone()]).unwrap();

        // 未列出的 B 追加在末尾，position 归一化为 0..n-1。
        assert_eq!(
            project_ids(&conn),
            vec![c.id.clone(), a.id.clone(), b.id.clone()]
        );
        let positions: Vec<(String, i64)> = {
            let mut stmt = conn
                .prepare("SELECT id, position FROM projects ORDER BY position ASC")
                .unwrap();
            stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
                .unwrap()
                .collect::<std::result::Result<Vec<_>, _>>()
                .unwrap()
        };
        assert_eq!(positions, vec![(c.id, 0), (a.id, 1), (b.id, 2)],);
    }

    #[test]
    fn reorder_projects_ignores_unknown_and_duplicate_ids_without_bumping_updated_at() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        let a = create_project(&conn, "A", &roots(&["D:/work/a"])).unwrap();
        let b = create_project(&conn, "B", &roots(&["D:/work/b"])).unwrap();
        let before: Vec<(String, String)> = {
            let mut stmt = conn.prepare("SELECT id, updated_at FROM projects").unwrap();
            stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
                .unwrap()
                .collect::<std::result::Result<Vec<_>, _>>()
                .unwrap()
        };

        reorder_projects(
            &conn,
            &[
                "missing".to_string(),
                b.id.clone(),
                b.id.clone(),
                a.id.clone(),
            ],
        )
        .unwrap();

        assert_eq!(project_ids(&conn), vec![b.id.clone(), a.id.clone()]);
        let after: Vec<(String, String)> = {
            let mut stmt = conn.prepare("SELECT id, updated_at FROM projects").unwrap();
            stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
                .unwrap()
                .collect::<std::result::Result<Vec<_>, _>>()
                .unwrap()
        };
        assert_eq!(before, after);
    }

    #[test]
    fn create_project_keeps_root_order_when_primary_is_explicit() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        let paths = roots(&["D:/work/a", "D:/work/b", "D:/work/c"]);

        let project =
            create_project_with_primary(&conn, "Demo", &paths, Some("D:/work/b")).unwrap();
        assert_eq!(
            project
                .roots
                .iter()
                .map(|root| root.path.as_str())
                .collect::<Vec<_>>(),
            vec!["D:/work/a", "D:/work/b", "D:/work/c"]
        );
        assert_eq!(
            project
                .roots
                .iter()
                .map(|root| root.is_primary)
                .collect::<Vec<_>>(),
            vec![false, true, false]
        );

        let stored = get_project(&conn, &project.id).unwrap().unwrap();
        assert_eq!(
            stored
                .roots
                .iter()
                .map(|root| root.is_primary)
                .collect::<Vec<_>>(),
            vec![false, true, false]
        );

        // 主根不在集合内时拒绝，而不是悄悄退回第一个。
        assert!(create_project_with_primary(&conn, "Bad", &paths, Some("D:/work/z")).is_err());
    }

    #[test]
    fn promotes_the_smallest_position_root_when_the_primary_is_removed() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        let project = create_project(
            &conn,
            "Demo",
            &roots(&["D:/work/a", "D:/work/b", "D:/work/c"]),
        )
        .unwrap();

        let updated = update_project(
            &conn,
            &project.id,
            ProjectUpdate {
                roots: Some(&roots(&["D:/work/b", "D:/work/c"])),
                ..Default::default()
            },
        )
        .unwrap()
        .unwrap();

        assert_eq!(updated.roots.len(), 2);
        assert_eq!(
            get_primary_root(&conn, &project.id).unwrap().as_deref(),
            Some("D:/work/b")
        );
        assert_eq!(updated.roots[0].position, 0);
        assert_eq!(updated.roots[1].position, 1);
    }

    #[test]
    fn switches_the_primary_root_without_reordering() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        let project = create_project(&conn, "Demo", &roots(&["D:/work/a", "D:/work/b"])).unwrap();

        update_project(
            &conn,
            &project.id,
            ProjectUpdate {
                primary_root: Some("D:/work/b"),
                ..Default::default()
            },
        )
        .unwrap();

        let roots = get_project_roots(&conn, &project.id).unwrap();
        assert_eq!(
            roots
                .iter()
                .map(|root| root.path.as_str())
                .collect::<Vec<_>>(),
            vec!["D:/work/a", "D:/work/b"]
        );
        assert!(!roots[0].is_primary);
        assert!(roots[1].is_primary);
    }

    #[test]
    fn rejects_an_unknown_primary_root_and_an_empty_root_set() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        let project = create_project(&conn, "Demo", &roots(&["D:/work/a"])).unwrap();

        let unknown_primary = update_project(
            &conn,
            &project.id,
            ProjectUpdate {
                primary_root: Some("D:/work/missing"),
                ..Default::default()
            },
        );
        assert!(unknown_primary.is_err());

        let empty: Vec<String> = Vec::new();
        let empty_roots = update_project(
            &conn,
            &project.id,
            ProjectUpdate {
                roots: Some(&empty),
                ..Default::default()
            },
        );
        assert!(empty_roots.is_err());
        assert_eq!(
            get_project(&conn, &project.id)
                .unwrap()
                .unwrap()
                .roots
                .len(),
            1
        );
    }

    #[test]
    fn a_new_project_session_binds_the_primary_root_and_follows_no_later_change() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        let project = create_project(&conn, "Demo", &roots(&["D:/work/a", "D:/work/b"])).unwrap();

        let session = create_session_for_project_with_permissions(
            &conn,
            "Chat",
            AgentKind::ClaudeCode,
            "chat",
            &project.id,
            None,
            None,
            None,
        )
        .unwrap();
        assert_eq!(session.working_path.as_deref(), Some("D:/work/a"));

        update_project(
            &conn,
            &project.id,
            ProjectUpdate {
                primary_root: Some("D:/work/b"),
                ..Default::default()
            },
        )
        .unwrap();

        let reloaded = get_session(&conn, &session.id).unwrap().unwrap();
        assert_eq!(reloaded.working_path.as_deref(), Some("D:/work/a"));
    }

    #[test]
    fn freezes_generated_session_directory_scope_without_the_working_directory() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        let project = create_project(
            &conn,
            "Demo",
            &roots(&["D:/work/a", "D:/work/b", "D:/work/c"]),
        )
        .unwrap();

        // 普通生成型会话（cwd = 主根）：冻结其余根。
        let scheduled = frozen_directory_scope(&conn, &project.id, None)
            .unwrap()
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Vec<String>>(&scheduled).unwrap(),
            vec!["D:/work/b", "D:/work/c"]
        );

        // worktree 会话的 cwd 不在根内：冻结全部根。
        let worktree = frozen_directory_scope(&conn, &project.id, Some("D:/worktrees/feature"))
            .unwrap()
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Vec<String>>(&worktree).unwrap(),
            vec!["D:/work/a", "D:/work/b", "D:/work/c"]
        );

        // 单根项目冻结出空集：必须写 "[]"，不能退化成 NULL（普通会话的语义）。
        let single = create_project(&conn, "Single", &roots(&["D:/only"])).unwrap();
        let empty = frozen_directory_scope(&conn, &single.id, None)
            .unwrap()
            .expect("empty frozen scope must not collapse to NULL");
        assert_eq!(
            serde_json::from_str::<Vec<String>>(&empty).unwrap(),
            Vec::<String>::new()
        );
    }

    #[test]
    fn generated_sessions_bind_the_primary_root_at_creation() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        let project = create_project(&conn, "Demo", &roots(&["D:/work/a", "D:/work/b"])).unwrap();

        let session = super::create_generated_session_for_project(
            &conn,
            "Nightly",
            AgentKind::Codex,
            "agent",
            &project.id,
            None,
            None,
            None,
            None,
            None,
        )
        .unwrap();
        assert_eq!(session.working_path.as_deref(), Some("D:/work/a"));

        update_project(
            &conn,
            &project.id,
            ProjectUpdate {
                primary_root: Some("D:/work/b"),
                ..Default::default()
            },
        )
        .unwrap();

        let reloaded = get_session(&conn, &session.id).unwrap().unwrap();
        assert_eq!(reloaded.working_path.as_deref(), Some("D:/work/a"));
    }

    #[test]
    fn generated_session_can_bind_a_frozen_working_path() {
        let conn = Connection::open_in_memory().unwrap();
        initialize_database(&conn).unwrap();
        let project = create_project(&conn, "Demo", &roots(&["D:/work/a", "D:/work/b"])).unwrap();

        let session = super::create_generated_session_for_project(
            &conn,
            "Nightly",
            AgentKind::Codex,
            "agent",
            &project.id,
            None,
            None,
            None,
            Some("D:/work/b"),
            Some(r#"["D:/work/a"]"#),
        )
        .unwrap();
        assert_eq!(session.working_path.as_deref(), Some("D:/work/b"));

        // 冻结路径独立于项目当前主根：之后改主根不回溯。
        update_project(
            &conn,
            &project.id,
            ProjectUpdate {
                primary_root: Some("D:/work/a"),
                ..Default::default()
            },
        )
        .unwrap();
        let reloaded = get_session(&conn, &session.id).unwrap().unwrap();
        assert_eq!(reloaded.working_path.as_deref(), Some("D:/work/b"));
    }
}
