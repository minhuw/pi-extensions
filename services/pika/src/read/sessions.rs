use std::collections::HashSet;

use rusqlite::types::Value as Sql;
use rusqlite::{Connection, OptionalExtension, Row, params_from_iter};
use serde::Serialize;
use serde_json::{Value, json};

use crate::blobs::BlobStore;

pub use super::spokesman::SpokesmanResponse;
use super::spokesman::Rewrites;
use super::{DeviceNames, Page, Params, ReadError, ReadResult, cursor_int, cursor_str, iso, page, session_sid};

pub const LIST_LIMIT: i64 = 50;
pub const MAX_LIST_LIMIT: i64 = 500;
pub const TURN_LIMIT: i64 = 100;
pub const MAX_TURN_LIMIT: i64 = 1000;
/// `updates` lists at most this many turns.
pub const UPDATE_TURN_LIMIT: usize = 50;
/// `tree` lists at most this many sessions, apart from the path to the requested one.
pub const MAX_TREE_NODES: usize = 2000;
/// `tree` lists sessions at most this deep below the root, and walks at most this many hops up to it.
pub const MAX_TREE_DEPTH: usize = 32;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Facets {
    pub devices: Vec<FacetDevice>,
    pub projects: Vec<String>,
    pub models: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct FacetDevice {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Serialize, Clone, Copy, Default)]
#[serde(rename_all = "camelCase")]
pub struct Tokens {
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub id: String,
    pub device: String,
    /// Filled from the device's row after the query; see `DeviceNames`.
    pub device_name: String,
    pub project: String,
    pub cwd: String,
    pub title: String,
    pub started_at: Option<String>,
    pub last_at: Option<String>,
    pub duration_ms: i64,
    pub entry_count: i64,
    pub models: Vec<String>,
    pub tokens: Tokens,
    pub cost: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link: Option<Value>,
    pub child_count: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub herder_run_id: Option<String>,
    /// The web URL of the session's git repository, as its client resolved it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    /// Owner responses only (`crate::hidden::Marks`): whether the session or a recorded ancestor is hidden from the
    /// public view. Public responses never set it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hidden: Option<bool>,
    /// The session that hides this one, its own id when the owner hid it or its link hides it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hidden_by: Option<String>,
    /// The raw sort key, for cursors.
    #[serde(skip)]
    last_at_ms: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildSession {
    #[serde(flatten)]
    pub summary: SessionSummary,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_tool_call_id: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct SessionDetail {
    #[serde(flatten)]
    pub summary: SessionSummary,
    pub children: Vec<ChildSession>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeNode {
    #[serde(flatten)]
    pub summary: SessionSummary,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_tool_call_id: Option<String>,
    pub depth: usize,
}

/// A session's whole family: `nodes` are the root and its descendants in pre-order.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTree {
    pub root_id: String,
    pub nodes: Vec<TreeNode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Turn {
    pub index: i64,
    pub start_seq: i64,
    pub end_seq: i64,
    pub user_text: String,
    pub at: Option<String>,
    pub duration_ms: i64,
    pub model_calls: i64,
    pub tool_calls: i64,
    pub tool_errors: i64,
    pub cost: f64,
    pub tokens: Tokens,
    pub final_text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spokesman: Option<SpokesmanResponse>,
    /// The `customType` of the `custom_message` that started the turn; absent for a user prompt.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub custom_type: Option<String>,
}

/// `session`, `turns`, and `truncated` are present only when the session has entries after `since`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Updates {
    pub last_seq: i64,
    pub last_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<SessionSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turns: Option<Vec<Turn>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
}

const SUMMARY_COLUMNS: &str = "s.id, s.device, s.project, s.cwd, s.title, s.started_at, s.last_at, s.entry_count, \
     s.models, s.input, s.output, s.cache_read, s.cache_write, s.cost, s.parent_session_id, s.link, s.child_count, \
     s.herder_run_id, s.repository";
/// The index of the first column a query selects after `SUMMARY_COLUMNS`.
const AFTER_SUMMARY: usize = 19;

fn summary(r: &Row) -> rusqlite::Result<SessionSummary> {
    let entry_count: i64 = r.get(7)?;
    let last_at: i64 = r.get(6)?;
    let started_at: Option<i64> = r.get(5)?;
    let has_time = entry_count > 0 && (started_at.is_some() || last_at != 0);
    let last = has_time.then_some(last_at);
    let started = if has_time { started_at.or(last) } else { None };
    Ok(SessionSummary {
        id: r.get(0)?,
        device: r.get(1)?,
        device_name: String::new(),
        project: r.get::<_, Option<String>>(2)?.unwrap_or_default(),
        cwd: r.get::<_, Option<String>>(3)?.unwrap_or_default(),
        title: r.get::<_, Option<String>>(4)?.unwrap_or_default(),
        started_at: iso(started),
        last_at: iso(last),
        duration_ms: started.zip(last).map_or(0, |(s, l)| (l - s).max(0)),
        entry_count,
        models: serde_json::from_str(&r.get::<_, String>(8)?).unwrap_or_default(),
        tokens: Tokens { input: r.get(9)?, output: r.get(10)?, cache_read: r.get(11)?, cache_write: r.get(12)? },
        cost: r.get(13)?,
        parent_session_id: r.get(14)?,
        link: r.get::<_, Option<String>>(15)?.and_then(|s| serde_json::from_str(&s).ok()),
        child_count: r.get(16)?,
        herder_run_id: r.get(17)?,
        repository: r.get(18)?,
        hidden: None,
        hidden_by: None,
        last_at_ms: last_at,
    })
}

const TURN_COLUMNS: &str = "t.idx, t.start_seq, t.end_seq, t.user_text, t.at, t.duration_ms, t.model_calls, \
     t.tool_calls, t.tool_errors, t.cost, t.input, t.output, t.cache_read, t.cache_write, t.final_text, e.custom_type";

/// Turns with the entry that started each, when that is an extension message, so no reindex is needed for its type.
const TURN_FROM: &str =
    "turns t LEFT JOIN entries e ON e.sid = t.sid AND e.seq = t.start_seq AND e.type = 'custom_message'";

fn turn(r: &Row) -> rusqlite::Result<Turn> {
    Ok(Turn {
        index: r.get(0)?,
        start_seq: r.get(1)?,
        end_seq: r.get(2)?,
        user_text: r.get(3)?,
        at: iso(r.get(4)?),
        duration_ms: r.get(5)?,
        model_calls: r.get(6)?,
        tool_calls: r.get(7)?,
        tool_errors: r.get(8)?,
        cost: r.get(9)?,
        tokens: Tokens { input: r.get(10)?, output: r.get(11)?, cache_read: r.get(12)?, cache_write: r.get(13)? },
        final_text: r.get::<_, Option<String>>(14)?.unwrap_or_default(),
        custom_type: r.get(15)?,
        spokesman: None,
    })
}

fn not_found(e: rusqlite::Error) -> ReadError {
    match e {
        rusqlite::Error::QueryReturnedNoRows => ReadError::NotFound,
        e => e.into(),
    }
}

fn distinct(conn: &Connection, sql: &str) -> ReadResult<Vec<String>> {
    Ok(conn.prepare_cached(sql)?.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?)
}

impl SessionSummary {
    pub(crate) fn arena_worker(&self) -> bool {
        self.link.as_ref().and_then(|link| link.get("agentType")).and_then(Value::as_str) == Some(crate::derive::ARENA_TYPE)
    }

    fn named(mut self, names: &DeviceNames) -> SessionSummary {
        self.device_name = names.of(&self.device);
        self
    }
}

fn session_filter(public: bool, agent: bool) -> Option<&'static str> {
    if public { Some(super::publishing::SESSION_FILTER) } else if agent { Some(crate::hidden::AGENT_FILTER) } else { None }
}

/// The devices of recorded sessions, by name case-insensitively, then id.
pub fn facets_scoped(conn: &Connection, public: bool) -> ReadResult<Facets> {
    facets_for(conn, public, false)
}

pub(crate) fn facets_for(conn: &Connection, public: bool, agent: bool) -> ReadResult<Facets> {
    let scope = session_filter(public, agent).map(|filter| format!(" WHERE {filter}")).unwrap_or_default();
    let names = DeviceNames::load(conn)?;
    let mut devices: Vec<FacetDevice> = distinct(conn, &format!("SELECT DISTINCT s.device FROM sessions s{scope} ORDER BY s.device"))?
        .into_iter()
        .map(|id| FacetDevice { name: names.of(&id), id })
        .collect();
    devices.sort_by(|a, b| crate::auth::by_name((&a.id, &a.name), (&b.id, &b.name)));
    Ok(Facets {
        devices,
        projects: distinct(conn, &format!(
            "SELECT DISTINCT s.project FROM sessions s{scope}{} s.project IS NOT NULL ORDER BY s.project",
            if scope.is_empty() { " WHERE" } else { " AND" },
        ))?,
        models: distinct(conn, &format!(
            "SELECT DISTINCT m.model FROM session_models m JOIN sessions s USING (sid){scope} ORDER BY m.model",
        ))?,
    })
}

#[cfg(test)]
pub(crate) fn list_query(p: &Params, limit: i64) -> ReadResult<(String, Vec<Sql>)> {
    list_query_scoped(p, limit, false, false)
}

/// The session list statement and its arguments. `from` and `to` bound `lastAt` (inclusive). Each combination of the
/// device and project filters walks an index in `lastAt` order; `root`, `model`, and the time bounds filter along it.
/// `root` looks each session's parent up by id, so it also lists a child whose parent is not recorded (or, in public,
/// not published): stepping over the children between root sessions costs a lookup each.
fn list_query_scoped(p: &Params, limit: i64, public: bool, agent: bool) -> ReadResult<(String, Vec<Sql>)> {
    let (root, device, project) = (p.bool("root")?, p.get("device"), p.get("project"));
    // Without statistics SQLite may prefer sessions_parent for `root` and then sort, so name the index.
    let index = match (device.is_some(), project.is_some()) {
        (false, false) => "sessions_last",
        (true, false) => "sessions_device",
        (false, true) => "sessions_project",
        (true, true) => "sessions_device_project",
    };
    let mut sql = format!("SELECT {SUMMARY_COLUMNS} FROM sessions s INDEXED BY {index} WHERE 1");
    let mut args: Vec<Sql> = Vec::new();
    if let Some(filter) = session_filter(public, agent) {
        sql.push_str(&format!(" AND {filter}"));
    }
    if root {
        sql.push_str(" AND NOT EXISTS (SELECT 1 FROM sessions parent WHERE parent.id = s.parent_session_id");
        if public {
            // A hidden parent counts as unpublished; its children are hidden with it anyway.
            sql.push_str(&format!(
                " AND parent.project IN ({}) AND parent.sid NOT IN (SELECT sid FROM session_hidden)",
                super::publishing::PROJECTS_SQL
            ));
        }
        sql.push(')');
    }
    if let Some(device) = device {
        sql.push_str(" AND s.device = ?");
        args.push(Sql::Text(device.to_owned()));
    }
    if let Some(project) = project {
        sql.push_str(" AND s.project = ?");
        args.push(Sql::Text(project.to_owned()));
    }
    if let Some(model) = p.get("model") {
        sql.push_str(" AND EXISTS (SELECT 1 FROM session_models m WHERE m.model = ? AND m.sid = s.sid)");
        // Models are stored by bare name; a filter naming a route, as older links do, means its model.
        args.push(Sql::Text(crate::util::bare_model(model).to_owned()));
    }
    if let Some(from) = p.time("from")? {
        sql.push_str(" AND s.last_at >= ?");
        args.push(Sql::Integer(from));
    }
    if let Some(to) = p.time("to")? {
        sql.push_str(" AND s.last_at <= ?");
        args.push(Sql::Integer(to));
    }
    if let Some(key) = p.cursor()? {
        let (last_at, id) = (cursor_int(&key, 0)?, cursor_str(&key, 1)?);
        sql.push_str(" AND s.last_at <= ? AND (s.last_at < ? OR s.id < ?)");
        args.extend([Sql::Integer(last_at), Sql::Integer(last_at), Sql::Text(id.to_owned())]);
    }
    sql.push_str(" ORDER BY s.last_at DESC, s.id DESC LIMIT ?");
    args.push(Sql::Integer(limit + 1));
    Ok((sql, args))
}

/// The session list, newest `lastAt` first.
pub fn list_scoped(conn: &Connection, p: &Params, public: bool) -> ReadResult<Page<SessionSummary>> {
    list_for(conn, p, public, false)
}

pub(crate) fn list_for(conn: &Connection, p: &Params, public: bool, agent: bool) -> ReadResult<Page<SessionSummary>> {
    // One snapshot for the page query and public summary enrichment when called outside scoped_query.
    let _tx = (public && conn.is_autocommit()).then(|| conn.unchecked_transaction()).transpose()?;
    let limit = p.limit(LIST_LIMIT, MAX_LIST_LIMIT)?;
    let (sql, args) = list_query_scoped(p, limit, public, agent)?;
    let items = conn
        .prepare_cached(&sql)?
        .query_map(params_from_iter(args), summary)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut result = page(items, limit, |s| vec![json!(s.last_at_ms), json!(s.id)]);
    if result.items.is_empty() {
        return Ok(result);
    }
    let names = DeviceNames::load(conn)?;
    for s in &mut result.items {
        s.device_name = names.of(&s.device);
    }
    if public {
        let mut published = super::publishing::Published::load(conn)?;
        for s in &result.items {
            published.record_visible(&s.id, true);
        }
        published.summaries(conn, &mut result.items)?;
    }
    Ok(result)
}

pub(crate) fn detail_sql() -> String {
    format!("SELECT {SUMMARY_COLUMNS} FROM sessions s WHERE s.id = ?1")
}

pub(crate) fn children_sql() -> String {
    format!(
        "SELECT {SUMMARY_COLUMNS}, l.parent_tool_call_id FROM sessions s LEFT JOIN session_links l USING (sid)
         WHERE s.parent_session_id = ?1 ORDER BY s.started_at, s.id"
    )
}

pub(crate) fn turns_sql() -> String {
    format!("SELECT {TURN_COLUMNS} FROM {TURN_FROM} WHERE t.sid = ?1 AND t.idx > ?2 ORDER BY t.idx LIMIT ?3")
}

fn update_turns_sql() -> String {
    format!("SELECT {TURN_COLUMNS} FROM {TURN_FROM} WHERE t.sid = ?1 ORDER BY t.idx DESC")
}

pub fn detail(conn: &Connection, id: &str) -> ReadResult<SessionDetail> {
    let session = conn.prepare_cached(&detail_sql())?.query_row([id], summary).map_err(not_found)?;
    let names = DeviceNames::load(conn)?;
    let children = conn
        .prepare_cached(&children_sql())?
        .query_map([id], |r| {
            Ok(ChildSession { summary: summary(r)?.named(&names), parent_tool_call_id: r.get(AFTER_SUMMARY)? })
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(SessionDetail { summary: session.named(&names), children })
}

fn tree_scope(public: bool) -> String {
    if public { format!(" AND {}", super::publishing::SESSION_FILTER) } else { String::new() }
}

fn tree_node_sql(public: bool) -> String {
    format!(
        "SELECT {SUMMARY_COLUMNS}, l.parent_tool_call_id FROM sessions s LEFT JOIN session_links l USING (sid)
         WHERE s.id = ?1{}",
        tree_scope(public),
    )
}

/// A session's children in the trace's order: by `startedAt`, those without one last, then by id.
fn tree_children_sql(public: bool) -> String {
    format!(
        "SELECT {SUMMARY_COLUMNS}, l.parent_tool_call_id FROM sessions s LEFT JOIN session_links l USING (sid)
         WHERE s.parent_session_id = ?1{} ORDER BY s.started_at IS NULL, s.started_at, s.id",
        tree_scope(public),
    )
}

fn tree_node(r: &Row, depth: usize) -> rusqlite::Result<TreeNode> {
    Ok(TreeNode { summary: summary(r)?, parent_tool_call_id: r.get(AFTER_SUMMARY)?, depth })
}

pub fn tree_scoped(conn: &Connection, id: &str, public: bool) -> ReadResult<SessionTree> {
    tree_for(conn, id, public, false)
}

pub(crate) fn tree_for(conn: &Connection, id: &str, public: bool, agent: bool) -> ReadResult<SessionTree> {
    walk_tree(conn, id, public, agent, MAX_TREE_NODES, MAX_TREE_DEPTH)
}

/// `tree` with its limits as parameters. The path from the root to `id` is always listed, even past `max_nodes`.
pub fn tree_limited(conn: &Connection, id: &str, public: bool, max_nodes: usize, max_depth: usize) -> ReadResult<SessionTree> {
    walk_tree(conn, id, public, false, max_nodes, max_depth)
}

fn walk_tree(conn: &Connection, id: &str, public: bool, agent: bool, max_nodes: usize, max_depth: usize) -> ReadResult<SessionTree> {
    // One snapshot for the whole walk. The HTTP scope may already hold one for authorization.
    let _tx = conn.is_autocommit().then(|| conn.unchecked_transaction()).transpose()?;
    let mut stmt = conn.prepare_cached(&tree_node_sql(public))?;
    let mut root = stmt.query_row([id], |r| tree_node(r, 0)).map_err(not_found)?;
    let mut path = HashSet::from([root.summary.id.clone()]);
    let mut truncated = false;
    // Up to the topmost recorded (and, in public, published) ancestor, stopping at a cycle.
    while let Some(parent) = root.summary.parent_session_id.clone() {
        if path.contains(&parent) {
            break;
        }
        let Some(row) = stmt.query_row([&parent], |r| tree_node(r, 0)).optional()? else { break };
        if path.len() > max_depth {
            truncated = true;
            break;
        }
        path.insert(parent);
        root = row;
    }
    drop(stmt);
    let mut published = if public { Some(super::publishing::Published::load(conn)?) } else { None };
    let mut walk = TreeWalk {
        conn,
        public,
        agent,
        names: DeviceNames::load(conn)?,
        path,
        visited: HashSet::new(),
        nodes: Vec::new(),
        truncated,
        max_nodes,
        max_depth,
    };
    let root_id = root.summary.id.clone();
    walk.visit(root)?;
    if let Some(published) = &mut published {
        for node in &walk.nodes {
            published.record_visible(&node.summary.id, true);
        }
        published.preload_visible(
            conn,
            walk.nodes.iter().filter_map(|n| n.summary.parent_session_id.as_deref()),
        )?;
        for node in &mut walk.nodes {
            let child_count = node.summary.child_count;
            published.apply_summary(conn, &mut node.summary, child_count)?;
            // A tool call of an unpublished parent is not published either.
            if node.summary.parent_session_id.is_none() {
                node.parent_tool_call_id = None;
            }
        }
    }
    Ok(SessionTree { root_id, nodes: walk.nodes, truncated: walk.truncated.then_some(true) })
}

struct TreeWalk<'a> {
    conn: &'a Connection,
    public: bool,
    agent: bool,
    names: DeviceNames,
    /// The sessions from the root to the requested one, listed whatever the node limit.
    path: HashSet<String>,
    visited: HashSet<String>,
    nodes: Vec<TreeNode>,
    truncated: bool,
    max_nodes: usize,
    max_depth: usize,
}

impl TreeWalk<'_> {
    /// Lists `node`, then its subtree. Recursion is bounded by `max_depth`.
    fn visit(&mut self, mut node: TreeNode) -> ReadResult<()> {
        let (id, depth) = (node.summary.id.clone(), node.depth);
        self.visited.insert(id.clone());
        node.summary.device_name = self.names.of(&node.summary.device);
        let idx = self.nodes.len();
        self.nodes.push(node);
        let mut children = self
            .conn
            .prepare_cached(&tree_children_sql(self.public))?
            .query_map([&id], |r| tree_node(r, depth + 1))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if self.agent {
            // The requested session and its ancestors have passed the arena check. Prune the whole worker branch
            // before it can consume the node limit or expose a title derived from a prompt.
            children.retain(|child| !child.summary.arena_worker());
        }
        if self.public || self.agent {
            self.nodes[idx].summary.child_count = children.len() as i64;
        }
        for child in children {
            if self.visited.contains(&child.summary.id) {
                continue;
            }
            if !self.path.contains(&child.summary.id) && (child.depth > self.max_depth || self.nodes.len() >= self.max_nodes) {
                self.truncated = true;
                continue;
            }
            self.visit(child)?;
        }
        Ok(())
    }
}

pub fn turns(conn: &Connection, blobs: &BlobStore, id: &str, p: &Params) -> ReadResult<Page<Turn>> {
    // Projection and derived turns must come from the same snapshot while ingest is appending.
    let _tx = conn.is_autocommit().then(|| conn.unchecked_transaction()).transpose()?;
    let sid = session_sid(conn, id)?;
    let limit = p.limit(TURN_LIMIT, MAX_TURN_LIMIT)?;
    let after = match p.cursor()? {
        Some(key) => cursor_int(&key, 0)?,
        None => -1,
    };
    let mut items = conn
        .prepare_cached(&turns_sql())?
        .query_map(rusqlite::params![sid, after, limit + 1], turn)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Rewrites::load(conn, blobs, sid)?.enrich(conn, blobs, sid, &mut items)?;
    Ok(page(items, limit, |t| vec![json!(t.index)]))
}

/// What changed after the caller's last seq `since` (missing or invalid counts as -1), for polling an active
/// session: its summary and every turn that ends after `since`, or has a newly recorded rewrite of its final
/// assistant. Turns end in index order, so the initial walk stops at the first that ends at or before `since`.
pub fn updates(conn: &Connection, blobs: &BlobStore, id: &str, p: &Params) -> ReadResult<Updates> {
    let since = p.int("since").ok().flatten().unwrap_or(-1);
    // One snapshot for the summary and the turns.
    // The public HTTP scope may already hold a snapshot for authorization.
    let _tx = conn.is_autocommit().then(|| conn.unchecked_transaction()).transpose()?;
    let tx = conn;
    let (session, sid) = tx
        .prepare_cached(&format!("SELECT {SUMMARY_COLUMNS}, s.sid FROM sessions s WHERE s.id = ?1"))?
        .query_row([id], |r| Ok((summary(r)?, r.get::<_, i64>(AFTER_SUMMARY)?)))
        .map_err(not_found)?;
    let session = session.named(&DeviceNames::load(tx)?);
    let last_seq = session.entry_count - 1;
    let last_at = iso((session.entry_count > 0 && session.last_at_ms != 0).then_some(session.last_at_ms));
    if last_seq <= since {
        return Ok(Updates { last_seq, last_at, session: None, turns: None, truncated: None });
    }
    let mut turns = Vec::new();
    let mut truncated = None;
    let mut stmt = tx.prepare_cached(&update_turns_sql())?;
    let mut rows = stmt.query([sid])?;
    while let Some(row) = rows.next()? {
        if row.get::<_, i64>(2)? <= since {
            break;
        }
        if turns.len() == UPDATE_TURN_LIMIT {
            truncated = Some(true);
            break;
        }
        turns.push(turn(row)?);
    }
    let rewrites = Rewrites::load(tx, blobs, sid)?;
    let present: HashSet<i64> = turns.iter().map(|t| t.index).collect();
    for index in rewrites.changed_turns(since).difference(&present) {
        if let Some(changed) = tx.prepare_cached(&format!(
            "SELECT {TURN_COLUMNS} FROM {TURN_FROM} WHERE t.sid = ?1 AND t.idx = ?2"
        ))?.query_row((sid, index), turn).optional()? {
            turns.push(changed);
        }
    }
    rewrites.enrich(tx, blobs, sid, &mut turns)?;
    turns.retain(|t| present.contains(&t.index) || t.spokesman.as_ref().is_some_and(|r| r.seq > since));
    turns.sort_by_key(|t| t.index);
    if turns.len() > UPDATE_TURN_LIMIT {
        turns.drain(..turns.len() - UPDATE_TURN_LIMIT);
        truncated = Some(true);
    }
    Ok(Updates { last_seq, last_at, session: Some(session), turns: Some(turns), truncated })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `updates` walks a session's turns down the primary key: no sort.
    #[test]
    fn update_turns_walk_the_primary_key() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::store::Store::open(dir.path()).unwrap();
        let plan: Vec<String> = store
            .read(|conn| {
                conn.prepare(&format!("EXPLAIN QUERY PLAN {}", update_turns_sql()))?
                    .query_map([1], |r| r.get::<_, String>(3))?
                    .collect()
            })
            .unwrap();
        assert_eq!(
            plan,
            ["SEARCH t USING PRIMARY KEY (sid=?)", "SEARCH e USING PRIMARY KEY (sid=? AND seq=?) LEFT-JOIN"],
            "{plan:?}"
        );
    }

    /// `tree` finds each session's children through `sessions_parent`, in both scopes: no full scan of sessions.
    #[test]
    fn tree_children_search_the_parent_index() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::store::Store::open(dir.path()).unwrap();
        for public in [false, true] {
            let plan: Vec<String> = store
                .read(|conn| {
                    conn.prepare(&format!("EXPLAIN QUERY PLAN {}", tree_children_sql(public)))?
                        .query_map(["x"], |r| r.get::<_, String>(3))?
                        .collect()
                })
                .unwrap();
            assert!(plan.iter().any(|p| p == "SEARCH s USING INDEX sessions_parent (parent_session_id=?)"), "{plan:?}");
            assert!(!plan.iter().any(|p| p.starts_with("SCAN s")), "{plan:?}");
        }
    }

    /// Every filter combination walks an index in `lastAt` order: no full scan and no sort.
    #[test]
    fn every_filter_combination_uses_an_ordered_index() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::store::Store::open(dir.path()).unwrap();
        store
            .read(|conn| {
                for mask in 0..64u32 {
                    let mut p = Params::default();
                    let mut set = |bit: u32, key: &str, value: &str| {
                        if mask & (1 << bit) != 0 {
                            p.0.insert(key.into(), value.into());
                        }
                    };
                    set(0, "root", "true");
                    set(1, "device", "d");
                    set(2, "project", "p");
                    set(3, "model", "m");
                    set(4, "from", "1000");
                    set(5, "cursor", &crate::read::encode_cursor(&[json!(5), json!("x")]));
                    let (sql, args) = list_query_scoped(&p, 50, false, false).unwrap();
                    let plan: Vec<String> = conn
                        .prepare(&format!("EXPLAIN QUERY PLAN {sql}"))?
                        .query_map(params_from_iter(args), |r| r.get::<_, String>(3))?
                        .collect::<rusqlite::Result<_>>()?;
                    let plan = plan.join("\n");
                    assert!(!plan.contains("TEMP B-TREE"), "{mask:#b}: {plan}");
                    assert!(plan.contains("SEARCH s USING INDEX") || plan.contains("SCAN s USING INDEX"), "{mask:#b}: {plan}");
                }
                Ok::<_, rusqlite::Error>(())
            })
            .unwrap();
    }
}
