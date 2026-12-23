//! Sessions hidden from the public view (spec "Project publishing"). The owner's flags live in `hidden_sessions`, by
//! session id, outside the derived tables. Dreams and Foreman Arena workers hide themselves without a flag.
//! `session_hidden` includes their recorded descendants and those of flagged sessions, so the public namespace can
//! filter them in SQL (`crate::read::publishing::SESSION_FILTER`). Derivation refreshes it when a session or its
//! link is recorded or its parent changes, and `set` when the owner hides or unhides one. Refresh also removes the
//! search documents a dream or arena family had before the link arrived. Agents may still read dreams.

use std::collections::{HashMap, HashSet};

use anyhow::Result;
use rusqlite::{Connection, OptionalExtension, params};

use crate::derive::ARENA_TYPE;
use crate::memory::dream::AGENT_TYPE as DREAM;

/// Whether anything is already hidden or this link itself starts a hidden family.
fn any(conn: &Connection, id: &str) -> rusqlite::Result<bool> {
    let any: bool = conn
        .prepare_cached("SELECT EXISTS(SELECT 1 FROM hidden_sessions) OR EXISTS(SELECT 1 FROM session_hidden)")?
        .query_row([], |r| r.get(0))?;
    Ok(any || private_root(conn, id)?)
}

fn flagged(conn: &Connection, id: &str) -> rusqlite::Result<bool> {
    Ok(conn.prepare_cached("SELECT 1 FROM hidden_sessions WHERE id = ?1")?.query_row([id], |_| Ok(())).optional()?.is_some())
}

/// Recognized from the recorded session link, even if the parent has not been uploaded yet.
pub(crate) fn private_agent(agent_type: &str) -> bool {
    matches!(agent_type, DREAM | ARENA_TYPE)
}

fn agent_type(conn: &Connection, id: &str) -> rusqlite::Result<Option<String>> {
    Ok(conn
        .prepare_cached("SELECT l.agent_type FROM sessions s JOIN session_links l USING (sid) WHERE s.id = ?1")?
        .query_row([id], |r| r.get::<_, Option<String>>(0))
        .optional()?
        .flatten())
}

fn private_root(conn: &Connection, id: &str) -> rusqlite::Result<bool> {
    Ok(agent_type(conn, id)?.as_deref().is_some_and(private_agent))
}

/// The session's sid and its recorded parent's id, when the session is recorded.
fn node(conn: &Connection, id: &str) -> rusqlite::Result<Option<(i64, Option<String>)>> {
    conn.prepare_cached("SELECT sid, parent_session_id FROM sessions WHERE id = ?1")?
        .query_row([id], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()
}

/// The nearest session among `id` and its recorded ancestors for which `hides` holds, stopping at a cycle.
fn nearest(
    conn: &Connection,
    id: &str,
    hides: impl Fn(&Connection, &str) -> rusqlite::Result<bool>,
) -> rusqlite::Result<Option<String>> {
    let mut seen = HashSet::new();
    let mut current = Some(id.to_owned());
    while let Some(id) = current.take() {
        if !seen.insert(id.clone()) {
            break;
        }
        if hides(conn, &id)? {
            return Ok(Some(id));
        }
        // Only a recorded session leads further up.
        current = node(conn, &id)?.and_then(|(_, parent)| parent);
    }
    Ok(None)
}

/// The nearest session among `id` and its recorded ancestors that hides itself.
pub fn hidden_by(conn: &Connection, id: &str) -> rusqlite::Result<Option<String>> {
    nearest(conn, id, |conn, id| Ok(flagged(conn, id)? || private_root(conn, id)?))
}

/// Only sessions in `session_hidden` can have an ancestor that hides itself. A nearer owner flag need not be
/// the reason the session is private, so check the entire path for the requested kind of link.
fn in_family(conn: &Connection, id: &str, matches: fn(&str) -> bool) -> rusqlite::Result<bool> {
    let hidden = conn
        .prepare_cached("SELECT 1 FROM sessions s JOIN session_hidden h ON h.sid = s.sid WHERE s.id = ?1")?
        .query_row([id], |_| Ok(()))
        .optional()?;
    let private = |conn: &Connection, id: &str| Ok(agent_type(conn, id)?.as_deref().is_some_and(matches));
    Ok(hidden.is_some() && nearest(conn, id, private)?.is_some())
}

pub fn in_dream(conn: &Connection, id: &str) -> rusqlite::Result<bool> {
    in_family(conn, id, |ty| ty == DREAM)
}

pub(crate) fn in_arena(conn: &Connection, id: &str) -> rusqlite::Result<bool> {
    in_family(conn, id, |ty| ty == ARENA_TYPE)
}

pub(crate) fn unsearchable(conn: &Connection, id: &str) -> rusqlite::Result<bool> {
    in_family(conn, id, private_agent)
}

/// Recomputes `session_hidden` for `id` and its recorded descendants, and removes the search documents of those in
/// a dream or arena family. Cycle-safe.
pub fn refresh(conn: &Connection, id: &str) -> Result<()> {
    if !any(conn, id)? {
        return Ok(());
    }
    let Some((_, parent)) = node(conn, id)? else { return Ok(()) };
    let (inherited, private) = match parent {
        Some(parent) if parent != id => (hidden_by(conn, &parent)?.is_some(), nearest(conn, &parent, private_root)?.is_some()),
        _ => (false, false),
    };
    let mut seen = HashSet::new();
    let mut stack = vec![(id.to_owned(), inherited, private)];
    let mut children = conn.prepare_cached("SELECT id FROM sessions WHERE parent_session_id = ?1")?;
    while let Some((id, inherited, private)) = stack.pop() {
        if !seen.insert(id.clone()) {
            continue;
        }
        let Some((sid, _)) = node(conn, &id)? else { continue };
        let private = private || private_root(conn, &id)?;
        let hidden = inherited || private || flagged(conn, &id)?;
        if hidden {
            conn.prepare_cached("INSERT OR IGNORE INTO session_hidden (sid) VALUES (?1)")?.execute([sid])?;
        } else {
            conn.prepare_cached("DELETE FROM session_hidden WHERE sid = ?1")?.execute([sid])?;
        }
        if private {
            crate::derive::search::remove(conn, sid)?;
        }
        for child in children.query_map([&id], |r| r.get::<_, String>(0))? {
            stack.push((child?, hidden, private));
        }
    }
    Ok(())
}

/// Rebuilds `session_hidden` from flags and private links, as `pika reindex` does after deriving every stream.
pub fn rebuild(conn: &Connection) -> Result<()> {
    conn.execute("DELETE FROM session_hidden", [])?;
    let roots: Vec<String> = conn
        .prepare(
            "SELECT id FROM hidden_sessions
             UNION SELECT s.id FROM session_links l JOIN sessions s ON s.sid = l.sid WHERE l.agent_type IN (?1, ?2)",
        )?
        .query_map(params![DREAM, ARENA_TYPE], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    for id in roots {
        refresh(conn, &id)?;
    }
    Ok(())
}

/// Hides or unhides a recorded session and refreshes its subtree. Returns false for a session that is not recorded.
pub fn set(conn: &Connection, id: &str, hidden: bool, now: i64) -> Result<bool> {
    if node(conn, id)?.is_none() {
        return Ok(false);
    }
    if hidden {
        conn.execute("INSERT OR IGNORE INTO hidden_sessions (id, hidden_at) VALUES (?1, ?2)", params![id, now])?;
    } else {
        conn.execute("DELETE FROM hidden_sessions WHERE id = ?1", [id])?;
    }
    refresh(conn, id)?;
    Ok(true)
}

/// Sessions excluded from agent lists and facets. Start at the small hidden table, then walk descendants via the
/// parent index. UNION handles cycles. Direct reads instead check just the requested session's path (`in_arena`).
pub(crate) const AGENT_FILTER: &str = "s.sid NOT IN (
    WITH RECURSIVE arena(sid, id) AS (
        SELECT s.sid, s.id FROM session_hidden h CROSS JOIN session_links l USING (sid) JOIN sessions s USING (sid)
        WHERE l.agent_type = 'foreman-arena'
        UNION SELECT c.sid, c.id FROM arena a JOIN sessions c ON c.parent_session_id = a.id
    ) SELECT sid FROM arena
)";

/// Only an arena root can be an invisible direct child of a session an agent can read.
pub(crate) fn arena_children(conn: &Connection, id: &str) -> rusqlite::Result<i64> {
    conn.prepare_cached(
        "SELECT COUNT(*) FROM sessions s JOIN session_links l USING (sid)
         WHERE s.parent_session_id = ?1 AND l.agent_type = ?2",
    )?
    .query_row(params![id, ARENA_TYPE], |r| r.get(0))
}

/// The owner's view of which sessions are hidden, loaded once per request from the two small tables and applied in
/// Rust, so the read queries keep their plans (as `crate::read::DeviceNames` does).
pub struct Marks {
    hidden: HashSet<String>,
    by: HashMap<String, Option<String>>,
}

impl Marks {
    pub fn load(conn: &Connection) -> rusqlite::Result<Marks> {
        let hidden = conn
            .prepare_cached("SELECT s.id FROM session_hidden h JOIN sessions s USING (sid)")?
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        Ok(Marks { hidden, by: HashMap::new() })
    }

    /// Sets the summary's `hidden` and `hiddenBy`.
    pub fn mark(&mut self, conn: &Connection, summary: &mut crate::read::sessions::SessionSummary) -> rusqlite::Result<()> {
        let hidden = self.hidden.contains(&summary.id);
        summary.hidden = Some(hidden);
        summary.hidden_by = None;
        if hidden {
            if !self.by.contains_key(&summary.id) {
                self.by.insert(summary.id.clone(), hidden_by(conn, &summary.id)?);
            }
            summary.hidden_by = self.by[&summary.id].clone();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn late_arena_link_hides_descendants_even_with_a_nearer_owner_flag() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::store::Store::open(dir.path()).unwrap();
        store.write(|tx| {
            tx.execute_batch(
                "INSERT INTO sessions (sid, id, device, parent_session_id) VALUES
                    (1, 'parent', 'd', NULL), (2, 'worker', 'd', 'parent'), (3, 'fork', 'd', 'worker'),
                    (4, 'child', 'd', 'fork'), (5, 'dream', 'd', 'parent');
                 INSERT INTO session_links (sid, source, agent_type) VALUES (5, 'entry', 'memory-dream')",
            )?;
            refresh(tx, "dream")?;
            tx.execute("UPDATE sessions SET project = 'p', entry_count = 1 WHERE id IN ('parent', 'fork')", [])?;
            set(tx, "fork", true, 1)?;
            assert_eq!(crate::memory::dream::scope_sessions(tx, "local:p@d")?.len(), 2);
            assert!(!in_arena(tx, "child")?);
            crate::derive::search::index(tx, 4, 0, 0, 10, crate::derive::search::Kind::User, "private")?;
            tx.execute("INSERT INTO session_links (sid, source, agent_type) VALUES (2, 'entry', ?1)", [ARENA_TYPE])?;
            refresh(tx, "worker")?;
            for pass in 0..2 {
                if pass == 1 {
                    rebuild(tx)?;
                }
                assert_eq!(hidden_by(tx, "child")?.as_deref(), Some("fork"));
                assert!(in_arena(tx, "child")? && unsearchable(tx, "child")?);
                assert!(in_dream(tx, "dream")? && !in_arena(tx, "dream")?);
                assert_eq!(arena_children(tx, "parent")?, 1);
                let sql = format!("SELECT s.id FROM sessions s WHERE {AGENT_FILTER} ORDER BY s.sid");
                let visible = tx.prepare(&sql)?.query_map([], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
                assert_eq!(visible, ["parent", "dream"]);
                let lease = crate::memory::dream::scope_sessions(tx, "local:p@d")?;
                assert_eq!(lease.len(), 1);
                assert_eq!(lease[0].id, "parent");
                assert_eq!(tx.query_row("SELECT COUNT(*) FROM search_docs", [], |r| r.get::<_, i64>(0))?, 0);
            }
            Ok::<_, anyhow::Error>(())
        }).unwrap();
    }
}
