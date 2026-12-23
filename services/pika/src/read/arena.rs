//! Owner-only summaries of Foreman Arena journals. Replay the latest branch of each session independently,
//! then deduplicate fork copies. An incomplete match never serializes its participants.

use std::cmp::Reverse;
use std::collections::{BTreeMap, HashMap};

use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{Number, Value};

use super::{Page, Params, ReadResult, bad, cursor_int, cursor_str, line_text, page};
use crate::blobs::BlobStore;
use crate::derive::ARENA_TYPE;
use crate::util::{format_iso_ms, parse_json_lenient};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Identity {
    provider: String,
    model_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    thinking: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct Sides<T> {
    #[serde(rename = "A")]
    a: T,
    #[serde(rename = "B")]
    b: T,
}

// Explicit projection. The raw record also contains private paths, refs and recovery information.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Worker {
    #[serde(skip_serializing_if = "Option::is_none")]
    duration_ms: Option<Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    commit: Option<String>,
}

#[derive(Serialize)]
struct Candidate {
    #[serde(flatten)]
    identity: Identity,
    #[serde(flatten)]
    worker: Worker,
}

#[derive(Serialize)]
struct Decision {
    #[serde(skip_serializing_if = "Option::is_none")]
    judge: Option<Identity>,
    workers: Sides<Candidate>,
    verdict: String,
    reason: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArenaMatch {
    match_id: String,
    session_id: String,
    project: Option<String>,
    started_at: String,
    description: String,
    category: String,
    phase: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    failure: Option<String>,
    #[serde(flatten)]
    decision: Option<Decision>,
    #[serde(skip_serializing_if = "Option::is_none")]
    adopted: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    repaired: Option<bool>,
    #[serde(skip)]
    started_ms: i64,
}

impl ArenaMatch {
    fn progress(&self) -> u8 {
        match self.phase {
            "adoption" => 4,
            "verdict" => 3,
            "failed" => 2,
            "ready" => 1,
            _ => 0,
        }
    }
}

// The private dispatch mapping stays outside the response until a valid verdict consumes it.
struct MatchState {
    item: ArenaMatch,
    mapping: Option<Sides<Identity>>,
    dispatch_judge: Option<Identity>,
    workers: Option<Sides<Worker>>,
}

#[derive(Deserialize)]
#[serde(tag = "phase", rename_all = "lowercase")]
enum Change {
    Dispatch {
        description: String,
        category: String,
        #[serde(rename = "baseSha")]
        _base_sha: String,
        #[serde(rename = "pairKey")]
        _pair_key: String,
        #[serde(rename = "reset")]
        _reset: bool,
        mapping: Sides<Identity>,
        judge: Option<Identity>,
    },
    Ready {
        workers: Sides<Worker>,
    },
    Failed {
        failure: String,
        #[serde(rename = "workers")]
        _workers: Sides<Worker>,
    },
    Verdict {
        verdict: String,
        reason: String,
        judge: Option<Identity>,
    },
    Adoption {
        adopted: String,
        repaired: bool,
    },
}

fn event(text: &str) -> Option<(String, Change)> {
    let mut line = parse_json_lenient(text).ok()?;
    if line.get("type")? != "custom" || line.get("customType")? != ARENA_TYPE {
        return None;
    }
    let data = line.get_mut("data")?;
    if data.get("version")?.as_u64()? != 1 {
        return None;
    }
    let id = data.get("matchId")?.as_str()?.to_owned();
    if id.trim().is_empty() {
        return None;
    }
    Some((id, serde_json::from_value(data.take()).ok()?))
}

impl MatchState {
    /// Mirror arena-history.ts. Only the currently pending ballot can be closed from the ready state.
    fn advance(&mut self, change: Change, pending: &mut Option<String>) {
        let item = &mut self.item;
        let current = pending.as_ref() == Some(&item.match_id);
        match (item.phase, change) {
            ("dispatch", Change::Ready { workers }) => {
                if [&workers.a, &workers.b].iter().any(|worker| {
                    worker
                        .duration_ms
                        .as_ref()
                        .and_then(Number::as_f64)
                        .is_some_and(|ms| ms < 0.0)
                }) {
                    return;
                }
                self.workers = Some(workers);
                item.phase = "ready";
                *pending = Some(item.match_id.clone());
            }
            ("dispatch" | "ready", Change::Failed { failure, .. })
                if (item.phase == "dispatch" || current)
                    && matches!(
                        failure.as_str(),
                        "quota" | "timeout" | "cancelled" | "error"
                    ) =>
            {
                if current {
                    *pending = None;
                }
                item.phase = "failed";
                item.failure = Some(failure);
            }
            (
                "ready",
                Change::Verdict {
                    verdict,
                    reason,
                    judge,
                },
            ) if current
                && !reason.trim().is_empty()
                && matches!(
                    verdict.as_str(),
                    "A" | "B" | "tie" | "neither" | "inconclusive"
                ) =>
            {
                let mapping = self
                    .mapping
                    .take()
                    .expect("ready match has its dispatch mapping");
                let workers = self
                    .workers
                    .take()
                    .expect("ready match has its worker summaries");
                *pending = None;
                item.decision = Some(Decision {
                    judge: judge.or_else(|| self.dispatch_judge.take()),
                    workers: Sides {
                        a: Candidate {
                            identity: mapping.a,
                            worker: workers.a,
                        },
                        b: Candidate {
                            identity: mapping.b,
                            worker: workers.b,
                        },
                    },
                    verdict,
                    reason,
                });
                item.phase = "verdict";
            }
            ("verdict", Change::Adoption { adopted, repaired })
                if matches!(adopted.as_str(), "A" | "B" | "both" | "neither") =>
            {
                item.phase = "adoption";
                item.adopted = Some(adopted);
                item.repaired = Some(repaired);
            }
            _ => {}
        }
    }
}

/// Read only the small index columns. Resolving parents as we go makes every edge point backwards, even if a
/// malformed parent chain has a cycle. Only Arena entries on the latest branch need their stored lines opened.
fn branch(conn: &Connection, sid: i64) -> ReadResult<Vec<(i64, Option<i64>)>> {
    let mut statement = conn.prepare_cached(
        "SELECT entry_id, parent_id, CASE WHEN type = 'custom' AND custom_type = ?2 THEN offset END, ts
         FROM entries WHERE sid = ?1 ORDER BY seq",
    )?;
    let mut rows = statement.query((sid, ARENA_TYPE))?;
    let mut by_id: HashMap<String, usize> = HashMap::new();
    let mut links = Vec::new();
    while let Some(row) = rows.next()? {
        let parent = row
            .get::<_, Option<String>>(1)?
            .and_then(|id| by_id.get(&id).copied());
        if let Some(id) = row.get::<_, Option<String>>(0)? {
            by_id.insert(id, links.len());
        }
        links.push((
            parent,
            row.get::<_, Option<i64>>(2)?,
            row.get::<_, Option<i64>>(3)?,
        ));
    }
    let mut selected = Vec::new();
    let mut index = links.len().checked_sub(1);
    while let Some(i) = index {
        let (parent, offset, ts) = links[i];
        if let Some(offset) = offset {
            selected.push((offset, ts));
        }
        index = parent;
    }
    selected.reverse();
    Ok(selected)
}

fn replay_session(
    conn: &Connection,
    blobs: &BlobStore,
    sid: i64,
    session_id: &str,
    project: Option<&str>,
) -> ReadResult<HashMap<String, MatchState>> {
    let mut matches: HashMap<String, MatchState> = HashMap::new();
    let mut pending = None;
    let mut line =
        conn.prepare_cached("SELECT data, blob FROM lines WHERE stream_id = ?1 AND offset = ?2")?;
    for (offset, ts) in branch(conn, sid)? {
        let (data, blob) = line.query_row((sid, offset), |row| Ok((row.get(0)?, row.get(1)?)))?;
        let Some((id, change)) = event(&line_text(blobs, data, blob)?) else {
            continue;
        };
        if let Some(state) = matches.get_mut(&id) {
            state.advance(change, &mut pending);
        } else if let Some(started_ms) = ts
            && let Change::Dispatch {
                description,
                category,
                mapping,
                judge,
                ..
            } = change
        {
            let item = ArenaMatch {
                match_id: id.clone(),
                session_id: session_id.to_owned(),
                project: project.map(str::to_owned),
                started_at: format_iso_ms(started_ms),
                description,
                category,
                phase: "dispatch",
                failure: None,
                decision: None,
                adopted: None,
                repaired: None,
                started_ms,
            };
            matches.insert(
                id,
                MatchState {
                    item,
                    mapping: Some(mapping),
                    dispatch_judge: judge,
                    workers: None,
                },
            );
        }
    }
    Ok(matches)
}

#[derive(Serialize)]
pub struct ArenaPage {
    #[serde(flatten)]
    matches: Page<ArenaMatch>,
    // The initial page carries the standings for the entire history, regardless of page size.
    #[serde(skip_serializing_if = "Option::is_none")]
    rankings: Option<Vec<Standing>>,
}

#[derive(Clone, Copy, Default, Serialize)]
struct Record {
    wins: u32,
    draws: u32,
    losses: u32,
    #[serde(skip)]
    change: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Standing {
    provider: String,
    model_id: String,
    elo: i32,
    #[serde(flatten)]
    record: Record,
}

/// Replay the deduplicated matches oldest first. Only the blind decision changes Elo. A later adoption
/// cannot add a second game or change its result. Keep full precision until display.
fn rankings(newest_first: &[ArenaMatch]) -> Vec<Standing> {
    const INITIAL: f64 = 1500.0;
    const K: f64 = 32.0;
    let mut records = BTreeMap::<(&str, &str), Record>::new();
    for decision in newest_first
        .iter()
        .rev()
        .filter_map(|item| item.decision.as_ref())
    {
        let [left, right] = [&decision.workers.a.identity, &decision.workers.b.identity]
            .map(|id| (id.provider.as_str(), id.model_id.as_str()));
        if left == right
            || [left.0, left.1, right.0, right.1]
                .iter()
                .any(|s| s.trim().is_empty())
        {
            continue;
        }
        let mut a = records.get(&left).copied().unwrap_or_default();
        let mut b = records.get(&right).copied().unwrap_or_default();
        let actual = match decision.verdict.as_str() {
            "A" => {
                a.wins += 1;
                b.losses += 1;
                1.0
            }
            "B" => {
                b.wins += 1;
                a.losses += 1;
                0.0
            }
            "tie" => {
                a.draws += 1;
                b.draws += 1;
                0.5
            }
            _ => continue,
        };
        let expected = 1.0 / (1.0 + 10_f64.powf((b.change - a.change) / 400.0));
        let change = K * (actual - expected);
        a.change += change;
        b.change -= change;
        records.insert(left, a);
        records.insert(right, b);
    }
    let mut rows: Vec<_> = records
        .into_iter()
        .map(|((provider, model_id), record)| Standing {
            provider: provider.to_owned(),
            model_id: model_id.to_owned(),
            elo: (INITIAL + record.change).round() as i32,
            record,
        })
        .collect();
    // Preserve provider/model order from the map for equal displayed ratings.
    rows.sort_by_key(|row| Reverse(row.elo));
    rows
}

pub fn list(conn: &Connection, blobs: &BlobStore, params: &Params) -> ReadResult<ArenaPage> {
    let limit = params.limit(50, 100)?;
    let cursor = params.cursor()?;
    let after = match cursor.as_deref() {
        None => None,
        Some(key) if key.len() == 2 => Some((cursor_int(key, 0)?, cursor_str(key, 1)?)),
        Some(_) => return Err(bad("invalid cursor")),
    };

    let tx = conn.unchecked_transaction()?;
    let mut best: HashMap<String, ArenaMatch> = HashMap::new();
    {
        let mut statement = tx.prepare_cached(
            "SELECT DISTINCT s.sid, s.id, s.project FROM entries e JOIN sessions s ON s.sid = e.sid
             WHERE e.type = 'custom' AND e.custom_type = ?1",
        )?;
        let mut sessions = statement.query([ARENA_TYPE])?;
        while let Some(row) = sessions.next()? {
            let id: String = row.get(1)?;
            let project: Option<String> = row.get(2)?;
            for (match_id, state) in
                replay_session(&tx, blobs, row.get(0)?, &id, project.as_deref())?
            {
                let next = state.item;
                if best.get(&match_id).is_none_or(|current| {
                    next.progress() > current.progress()
                        || (next.progress() == current.progress()
                            && next.session_id < current.session_id)
                }) {
                    best.insert(match_id, next);
                }
            }
        }
    }
    tx.finish()?;

    let mut items: Vec<_> = best.into_values().collect();
    if let Some(key) = after {
        items.retain(|item| (item.started_ms, item.match_id.as_str()) < key);
    }
    items.sort_by(|a, b| (b.started_ms, &b.match_id).cmp(&(a.started_ms, &a.match_id)));
    let rankings = after.is_none().then(|| rankings(&items));
    let matches = page(items, limit, |item| {
        vec![
            Value::from(item.started_ms),
            Value::from(item.match_id.clone()),
        ]
    });
    Ok(ArenaPage { matches, rankings })
}
