//! Query plans of the read API's hot queries: each must keep using its intended index, so a regression fails
//! `cargo test` and not only `scripts/perf.sh`. SQLite plans these without statistics, as the server does.

use rusqlite::types::Value as Sql;
use rusqlite::{Connection, params_from_iter};
use serde_json::json;

use super::{Params, encode_cursor};

fn plan(conn: &Connection, sql: &str, args: Option<Vec<Sql>>) -> Vec<String> {
    let mut stmt = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
    let args = args.unwrap_or_else(|| vec![Sql::Null; stmt.parameter_count()]);
    stmt.query_map(params_from_iter(args), |r| r.get::<_, String>(3)).unwrap().collect::<rusqlite::Result<_>>().unwrap()
}

fn with_conn(f: impl FnOnce(&Connection)) {
    let dir = tempfile::tempdir().unwrap();
    let store = crate::store::Store::open(dir.path()).unwrap();
    store
        .read(|conn| {
            f(conn);
            Ok::<_, rusqlite::Error>(())
        })
        .unwrap();
}

fn params(pairs: &[(&str, &str)]) -> Params {
    Params(pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect())
}

/// Rewrite source resolution reads a single second/sid block through the primary key. Rows elsewhere must not
/// add VM steps to a lookup; a sid/seq predicate without this bound would scan all of them on schema 6.
#[test]
fn rewrite_probes_are_bounded_to_one_id_block() {
    use crate::derive::search::PROBE_BLOCK_SQL;
    use rusqlite::{StatementStatus, params};
    let dir = tempfile::tempdir().unwrap();
    let store = crate::store::Store::open(dir.path()).unwrap();
    store.write(|tx| {
        assert_eq!(plan(tx, PROBE_BLOCK_SQL, None), ["SEARCH search_docs USING INTEGER PRIMARY KEY (rowid>? AND rowid<?)"]);
        let base = (100_i64 << 32) | (7 << 12);
        for i in 0..16 {
            tx.execute("INSERT INTO search_docs (id, sid, seq, kind, at, text) VALUES (?1, 7, 1, 'tool-call', 100000, 'fake')", [base + i])?;
        }
        // Keep a row beyond the upper bound in both runs, so both execute SQLite's range-end check.
        tx.execute("INSERT INTO search_docs (id, sid, seq, kind, at, text) VALUES (?1, 8, 1, 'tool-call', 100000, 'fake')", [base + 4096])?;
        let measure = || -> rusqlite::Result<i32> {
            let mut stmt = tx.prepare(PROBE_BLOCK_SQL)?;
            let rows = stmt.query_map(params![base, base + 4095], |r| r.get::<_, i64>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
            assert_eq!(rows.len(), 16);
            assert_eq!(stmt.get_status(StatementStatus::FullscanStep), 0);
            Ok(stmt.get_status(StatementStatus::VmStep))
        };
        let before = measure()?;
        for i in 0..20_000_i64 {
            // Both unrelated sessions within this second and unrelated seconds with the same session bits.
            for id in [(100 << 32) | ((i + 100) << 12), ((i + 200) << 32) | (7 << 12)] {
                tx.execute("INSERT INTO search_docs (id, sid, seq, kind, at, text) VALUES (?1, 7, 1, 'tool-call', 100000, 'fake')", [id])?;
            }
        }
        assert_eq!(measure()?, before, "unrelated rows must not enlarge a source lookup");
        Ok::<_, rusqlite::Error>(())
    }).unwrap();
}

#[test]
fn session_lookups_use_the_id_index() {
    with_conn(|conn| {
        assert_eq!(plan(conn, super::SESSION_SID_SQL, None), ["SEARCH sessions USING COVERING INDEX sqlite_autoindex_sessions_1 (id=?)"]);
        assert_eq!(plan(conn, &super::sessions::detail_sql(), None), ["SEARCH s USING INDEX sqlite_autoindex_sessions_1 (id=?)"]);
        assert_eq!(
            plan(conn, &super::sessions::children_sql(), None),
            [
                "SEARCH s USING INDEX sessions_parent (parent_session_id=?)",
                "SEARCH l USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN",
                "USE TEMP B-TREE FOR ORDER BY",
            ]
        );
    });
}

/// Every device/project combination walks its own index, with and without `root`, a `model` filter, and a time range;
/// `root` looks each session's parent up by id and `model` looks each session up by the `session_models` primary
/// key. No sort, and no scan beyond the index walk.
#[test]
fn session_lists_walk_the_index_of_their_filters() {
    with_conn(|conn| {
        let cursor = encode_cursor(&[json!(5), json!("x")]);
        for (device, project, index) in [
            (false, false, "sessions_last"),
            (true, false, "sessions_device"),
            (false, true, "sessions_project"),
            (true, true, "sessions_device_project"),
        ] {
            for (root, model) in [(false, false), (false, true), (true, false), (true, true)] {
                for (range, bound) in [
                    (vec![], None),
                    (vec![("from", "2026-01-01")], Some("last_at>?")),
                    (vec![("to", "2026-01-01"), ("cursor", cursor.as_str())], Some("last_at<?")),
                ] {
                    let mut pairs = Vec::new();
                    let mut columns = Vec::new();
                    if root {
                        pairs.push(("root", "true"));
                    }
                    if device {
                        pairs.push(("device", "d"));
                        columns.push("device=?");
                    }
                    if project {
                        pairs.push(("project", "p"));
                        columns.push("project=?");
                    }
                    if model {
                        pairs.push(("model", "m"));
                    }
                    pairs.extend(range);
                    columns.extend(bound);
                    let mut want = vec![if columns.is_empty() {
                        format!("SCAN s USING INDEX {index}")
                    } else {
                        format!("SEARCH s USING INDEX {index} ({})", columns.join(" AND "))
                    }];
                    if root {
                        want.push("CORRELATED SCALAR SUBQUERY 1".into());
                        want.push("SEARCH parent USING COVERING INDEX sqlite_autoindex_sessions_1 (id=?)".into());
                    }
                    if model {
                        want.push("SEARCH m EXISTS USING PRIMARY KEY (model=? AND sid=?)".into());
                    }
                    let (sql, args) = super::sessions::list_query(&params(&pairs), 50).unwrap();
                    let plan = plan(conn, &sql, Some(args));
                    assert_eq!(plan, want, "{pairs:?}");
                    assert!(!plan.iter().any(|p| p.contains("TEMP B-TREE")), "{pairs:?}: {plan:?}");
                    assert!(!plan[1..].iter().any(|p| p.starts_with("SCAN")), "{pairs:?}: {plan:?}");
                }
            }
        }
    });
}

#[test]
fn the_first_page_of_a_session_reads_primary_keys() {
    with_conn(|conn| {
        assert_eq!(
            plan(conn, &super::sessions::turns_sql(), None),
            ["SEARCH t USING PRIMARY KEY (sid=? AND idx>?)", "SEARCH e USING PRIMARY KEY (sid=? AND seq=?) LEFT-JOIN"]
        );
        assert_eq!(
            plan(conn, super::entries::LIST_SQL, None),
            [
                "SEARCH e USING PRIMARY KEY (sid=? AND seq>? AND seq<?)",
                "SEARCH l USING INDEX lines_position (stream_id=? AND offset=?)",
                "SEARCH m USING PRIMARY KEY (sid=? AND seq=?) LEFT-JOIN",
            ]
        );
    });
}

/// Filtered matches pass the sid-bit set before any join, and newest-first reads the index in descending rowid order
/// (index flag 192): no sort.
#[test]
fn newest_first_search_filters_before_joining() {
    with_conn(|conn| {
        let cursor = encode_cursor(&[json!(5)]);
        let p = params(&[("q", "x"), ("device", "d"), ("project", "p"), ("cursor", &cursor)]);
        let statement = super::search::statement(&p, false, false).unwrap().unwrap();
        let plan = plan(conn, &statement.sql, Some(statement.args));
        assert_eq!(
            plan,
            [
                "SCAN search_fts VIRTUAL TABLE INDEX 192:M1<",
                "LIST SUBQUERY 1",
                "SEARCH s USING COVERING INDEX sessions_device_project (device=? AND project=?)",
                "CREATE BLOOM FILTER",
                "SEARCH d USING INTEGER PRIMARY KEY (rowid=?)",
                "SEARCH s USING INTEGER PRIMARY KEY (rowid=?)",
                "SEARCH e USING PRIMARY KEY (sid=? AND seq=?) LEFT-JOIN",
            ]
        );
    });
}

/// Public search builds the published sessions' sid bits once from the project index and checks each hit's session
/// against publication and the hidden sessions' primary key; it still reads the index newest first, with no sort.
#[test]
fn public_search_checks_publication_without_sorting() {
    with_conn(|conn| {
        let statement = super::search::statement(&params(&[("q", "x")]), false, true).unwrap().unwrap();
        assert_eq!(
            plan(conn, &statement.sql, Some(statement.args)),
            [
                "SCAN search_fts VIRTUAL TABLE INDEX 192:M1",
                "LIST SUBQUERY 4",
                "SEARCH s USING COVERING INDEX sessions_project (project=?)",
                "LIST SUBQUERY 2",
                "SCAN json_each VIRTUAL TABLE INDEX 1:",
                "SCALAR SUBQUERY 1",
                "SEARCH settings USING PRIMARY KEY (key=?)",
                // Hidden sessions (`crate::hidden`): one primary-key probe of the small table per session.
                "USING ROWID SEARCH ON TABLE session_hidden FOR IN-OPERATOR",
                "CREATE BLOOM FILTER",
                "SEARCH d USING INTEGER PRIMARY KEY (rowid=?)",
                "SEARCH s USING INTEGER PRIMARY KEY (rowid=?)",
                "LIST SUBQUERY 6",
                "SCAN json_each VIRTUAL TABLE INDEX 1:",
                "SCALAR SUBQUERY 5",
                "SEARCH settings USING PRIMARY KEY (key=?)",
                "CREATE BLOOM FILTER",
                "USING ROWID SEARCH ON TABLE session_hidden FOR IN-OPERATOR",
                "SEARCH e USING PRIMARY KEY (sid=? AND seq=?) LEFT-JOIN",
            ]
        );
    });
}

/// Relevance scores the newest filtered matches in one pass without joins and selects the best ids; only those are
/// looked up.
#[test]
fn relevance_search_scores_the_window_without_joins() {
    with_conn(|conn| {
        let p = params(&[("q", "x"), ("project", "p"), ("sort", "relevance")]);
        let statement = super::search::statement(&p, false, false).unwrap().unwrap();
        assert_eq!(
            plan(conn, &statement.sql, Some(statement.args)),
            [
                "CO-ROUTINE ranked",
                "SCAN search_fts VIRTUAL TABLE INDEX 192:M1",
                "LIST SUBQUERY 1",
                "SEARCH s USING COVERING INDEX sessions_project (project=?)",
                "CREATE BLOOM FILTER",
                "SCAN ranked",
                "USE TEMP B-TREE FOR ORDER BY",
            ]
        );
    });
}

/// A hit is looked up by its rowid; a prefix query's hits by their range, evaluating the query once, with each match in
/// the range tested against the ids before it is joined.
#[test]
fn hits_are_looked_up_by_rowid_or_by_their_range() {
    use super::search::Lookup;
    with_conn(|conn| {
        let p = params(&[("q", "x"), ("project", "p")]);
        let one = Lookup::new("\"x\"", &p, false);
        let args = vec![Sql::Text("\"x\"".into()), Sql::Integer(5), Sql::Text("p".into())];
        assert_eq!(
            plan(conn, &one.sql(), Some(args)),
            [
                "SCAN search_fts VIRTUAL TABLE INDEX 0:=M1",
                "SEARCH d USING INTEGER PRIMARY KEY (rowid=?)",
                "SEARCH s USING INTEGER PRIMARY KEY (rowid=?)",
                "SEARCH e USING PRIMARY KEY (sid=? AND seq=?) LEFT-JOIN",
            ]
        );
        let range = Lookup::new("\"x\"*", &p, false);
        let args = vec![Sql::Text("\"x\"*".into()), Sql::Integer(5), Sql::Integer(9), Sql::Text("[5,9]".into()), Sql::Text("p".into())];
        assert_eq!(
            plan(conn, &range.sql(), Some(args)),
            [
                "SCAN search_fts VIRTUAL TABLE INDEX 0:M1><",
                "LIST SUBQUERY 1",
                "SCAN json_each VIRTUAL TABLE INDEX 1:",
                "CREATE BLOOM FILTER",
                "SEARCH d USING INTEGER PRIMARY KEY (rowid=?)",
                "SEARCH s USING INTEGER PRIMARY KEY (rowid=?)",
                "SEARCH e USING PRIMARY KEY (sid=? AND seq=?) LEFT-JOIN",
            ]
        );
    });
}

/// Grouped search reads the window newest first from the index alone, testing the sid bits against the filtered
/// sessions with no join and no sort; it walks each session's parents by primary key and the id index.
#[test]
fn grouped_search_reads_the_window_without_joins() {
    use super::search::{Grouped, parent_sql};
    with_conn(|conn| {
        for sort in ["newest", "relevance"] {
            let p = params(&[("q", "x"), ("device", "d"), ("project", "p"), ("sort", sort), ("prefix", "true")]);
            let (sql, args) = Grouped::new(&p).unwrap().unwrap().window(&p, false, false);
            assert_eq!(
                plan(conn, &sql, Some(args)),
                [
                    "SCAN search_fts VIRTUAL TABLE INDEX 192:M1",
                    "LIST SUBQUERY 1",
                    "SEARCH s USING COVERING INDEX sessions_device_project (device=? AND project=?)",
                    "CREATE BLOOM FILTER",
                ],
                "{sort}"
            );
        }
        assert_eq!(
            plan(conn, &parent_sql(false), None),
            ["SEARCH c USING INTEGER PRIMARY KEY (rowid=?)", "SEARCH s USING COVERING INDEX sqlite_autoindex_sessions_1 (id=?)"]
        );
        assert_eq!(
            plan(conn, &parent_sql(true), None),
            [
                "SEARCH c USING INTEGER PRIMARY KEY (rowid=?)",
                "SEARCH s USING INDEX sqlite_autoindex_sessions_1 (id=?)",
                "USING ROWID SEARCH ON TABLE session_hidden FOR IN-OPERATOR",
                "LIST SUBQUERY 2",
                "SCAN json_each VIRTUAL TABLE INDEX 1:",
                "SCALAR SUBQUERY 1",
                "SEARCH settings USING PRIMARY KEY (key=?)",
                "CREATE BLOOM FILTER",
            ]
        );
    });
}

/// The trace reads every table of one session by primary key or by its own index, each line by its position, and each
/// linked request by its id. Its compactions walk the session's entries without a type index, which reads only the
/// small derived rows. Its fingerprint counts the session's requests from a covering index and its children from the
/// parent index.
#[test]
fn the_trace_reads_primary_keys() {
    use super::trace::*;
    with_conn(|conn| {
        assert_eq!(plan(conn, SESSION_SQL, None), ["SEARCH sessions USING INDEX sqlite_autoindex_sessions_1 (id=?)"]);
        assert_eq!(
            plan(conn, TURNS_SQL, None),
            ["SEARCH t USING PRIMARY KEY (sid=?)", "SEARCH e USING PRIMARY KEY (sid=? AND seq=?) LEFT-JOIN"]
        );
        assert_eq!(
            plan(conn, MODEL_CALLS_SQL, None),
            [
                "SEARCH m USING PRIMARY KEY (sid=?)",
                "SEARCH e USING PRIMARY KEY (sid=? AND seq=?) LEFT-JOIN",
                "SEARCH l USING INDEX lines_position (stream_id=? AND offset=?) LEFT-JOIN",
                "SEARCH r USING INDEX sqlite_autoindex_requests_1 (id=?) LEFT-JOIN",
            ]
        );
        assert_eq!(plan(conn, TOOL_CALLS_SQL, None), ["SEARCH tool_calls USING PRIMARY KEY (sid=?)"]);
        // Public and agent traces, entry pages, and raw lines find calls that are private through their results.
        assert_eq!(
            plan(conn, crate::derive::PRIVATE_CALLS_SQL, None),
            [
                "SEARCH t USING INDEX tool_calls_seq (sid=? AND call_seq>? AND call_seq<?)",
                "SEARCH e USING PRIMARY KEY (sid=? AND seq=?)",
            ]
        );
        assert_eq!(
            plan(conn, SUMMARIES_SQL, None),
            [
                "SEARCH e USING PRIMARY KEY (sid=?)",
                "SEARCH l USING INDEX lines_position (stream_id=? AND offset=?) LEFT-JOIN",
            ]
        );
        assert_eq!(
            plan(conn, CHILDREN_SQL, None),
            [
                "SEARCH s USING INDEX sessions_parent (parent_session_id=?)",
                "SEARCH l USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN",
                "USE TEMP B-TREE FOR ORDER BY",
            ]
        );
        assert_eq!(
            plan(conn, FINGERPRINT_SQL, None),
            [
                "CO-ROUTINE c",
                "SEARCH sessions USING INDEX sessions_parent (parent_session_id=?)",
                "SEARCH s USING INDEX sqlite_autoindex_sessions_1 (id=?)",
                "SCAN c",
                "CORRELATED SCALAR SUBQUERY 1",
                "SEARCH r USING COVERING INDEX requests_assistant (session_id=?)",
                "SCALAR SUBQUERY 2",
                "SEARCH settings USING PRIMARY KEY (key=?)",
            ]
        );
    });
}

#[test]
fn extension_usage_reads_its_window_through_indexes() {
    use super::extension_usage::{COMMANDS_SQL, TOOLS_SQL};
    with_conn(|conn| {
        let plan = |sql| plan(conn, sql, None).join("\n");
        let tools = plan(TOOLS_SQL);
        assert!(tools.contains("USING INDEX tool_calls_started (started_at>?)"), "{tools}");
        let commands = plan(COMMANDS_SQL);
        assert!(commands.contains("SEARCH e USING INDEX entries_custom_type (custom_type=? AND ts>?)"), "{commands}");
        assert!(commands.contains("SEARCH l USING INDEX lines_position (stream_id=? AND offset=?)"), "{commands}");
    });
}

#[test]
fn reprice_uses_the_pricing_partial_index() {
    use crate::pricing::{REPRICE_ALL_SQL, REPRICE_SESSION_SQL};
    with_conn(|conn| {
        assert_eq!(
            plan(conn, REPRICE_SESSION_SQL, None),
            [
                "SEARCH u USING INDEX usage_events_pricing (sid=?)",
                "SEARCH m USING PRIMARY KEY (sid=? AND seq=?) LEFT-JOIN",
            ]
        );
        assert_eq!(
            plan(conn, REPRICE_ALL_SQL, None),
            [
                "SCAN u USING INDEX usage_events_pricing",
                "SEARCH m USING PRIMARY KEY (sid=? AND seq=?) LEFT-JOIN",
            ]
        );
    });
}

#[test]
fn spokesman_rewrites_use_the_partial_index() {
    use super::spokesman::REWRITES_SQL;
    with_conn(|conn| {
        assert_eq!(
            plan(conn, REWRITES_SQL, None),
            [
                "SEARCH e USING INDEX entries_spokesman (sid=?)",
                "SEARCH l USING INDEX lines_position (stream_id=? AND offset=?)",
            ]
        );
    });
}

/// Schema v24 drops the four unused `sessions_root*` partial indexes both on freshly created databases and when
/// upgrading an existing v23 database, without triggering a reindex.
#[test]
fn unused_sessions_root_indexes_are_dropped() {
    let present = |conn: &Connection| -> Vec<String> {
        let mut stmt = conn
            .prepare(
                "SELECT name FROM sqlite_master WHERE type = 'index' \
                 AND name IN ('sessions_root', 'sessions_root_device', 'sessions_root_project', 'sessions_root_device_project') \
                 ORDER BY name",
            )
            .unwrap();
        stmt.query_map([], |r| r.get(0)).unwrap().collect::<rusqlite::Result<_>>().unwrap()
    };

    with_conn(|conn| {
        assert_eq!(present(conn), Vec::<String>::new());
    });

    let dir = tempfile::tempdir().unwrap();
    let derived_gen = {
        let store = crate::store::Store::open(dir.path()).unwrap();
        store.setting(crate::store::DERIVED_GENERATION).unwrap()
    };
    let conn = Connection::open(dir.path().join("pika.db")).unwrap();
    crate::tokenizer::register(&conn).unwrap();
    conn.execute_batch(
        "DROP TABLE relay_handles;
         DROP TABLE IF EXISTS memory_notes_fts;
         ALTER TABLE memory_revisions DROP COLUMN tier;
         ALTER TABLE memory_notes DROP COLUMN tier;
         DROP INDEX IF EXISTS session_links_dream;
         DROP INDEX IF EXISTS sessions_repo_last;
         CREATE INDEX sessions_root ON sessions(last_at DESC, id DESC) WHERE parent_session_id IS NULL;
         CREATE INDEX sessions_root_device ON sessions(device, last_at DESC, id DESC) WHERE parent_session_id IS NULL;
         CREATE INDEX sessions_root_project ON sessions(project, last_at DESC, id DESC) WHERE parent_session_id IS NULL;
         CREATE INDEX sessions_root_device_project ON sessions(device, project, last_at DESC, id DESC) WHERE parent_session_id IS NULL;",
    )
    .unwrap();
    conn.pragma_update(None, "user_version", 23).unwrap();
    assert_eq!(present(&conn).len(), 4);
    conn.execute_batch(
        "CREATE TRIGGER no_v24_reindex BEFORE DELETE ON sessions
         BEGIN SELECT RAISE(ABORT, 'reindexed during v24 upgrade'); END;",
    )
    .unwrap();
    drop(conn);

    let store = crate::store::Store::open(dir.path()).unwrap();
    assert_eq!(store.setting(crate::store::NEEDS_REINDEX).unwrap(), None);
    assert_eq!(store.setting(crate::store::DERIVED_GENERATION).unwrap(), derived_gen);
    store
        .read(|conn| {
            let version: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
            assert_eq!(version, 27);
            assert_eq!(present(conn), Vec::<String>::new());
            Ok::<_, rusqlite::Error>(())
        })
        .unwrap();
}

/// Dream scope discovery uses `session_links_dream` (no full `session_links` scan), `sessions_repo_last` /
/// `sessions_device_project` (no full `sessions` scan), `LEFT JOIN memory_checkpoints` by primary key, and no
/// correlated scalar subqueries per row.
#[test]
fn dream_scope_sessions_use_indexes_without_duplicate_subqueries() {
    use crate::memory::dream::{
        SCOPE_LOCAL_SESSIONS_SQL, SCOPE_REPO_MANY_SESSIONS_SQL, SCOPE_REPO_ONE_SESSIONS_SQL, SCOPE_REPOSITORIES_SQL,
    };
    with_conn(|conn| {
        assert_eq!(
            plan(conn, SCOPE_REPOSITORIES_SQL, None),
            [
                "CO-ROUTINE repos",
                "SETUP",
                "SEARCH sessions USING COVERING INDEX sessions_repo_last (repository>?)",
                "RECURSIVE STEP",
                "SCAN repos",
                "CORRELATED SCALAR SUBQUERY 2",
                "SEARCH sessions USING COVERING INDEX sessions_repo_last (repository>?)",
                "SCAN repos",
            ]
        );
        let local = plan(conn, SCOPE_LOCAL_SESSIONS_SQL, None);
        assert_eq!(
            local,
            [
                "SEARCH s USING INDEX sessions_device_project (device=? AND project=?)",
                "LIST SUBQUERY 3",
                "MATERIALIZE dream",
                "SETUP",
                "SCAN l USING COVERING INDEX session_links_dream",
                "SEARCH s USING INTEGER PRIMARY KEY (rowid=?)",
                "RECURSIVE STEP",
                "SCAN d",
                "SEARCH c USING INDEX sessions_parent (parent_session_id=?)",
                "SCAN dream",
                "CREATE BLOOM FILTER",
                "SEARCH c USING PRIMARY KEY (scope_key=? AND session_id=?) LEFT-JOIN",
            ]
        );
        let repo_one = plan(conn, SCOPE_REPO_ONE_SESSIONS_SQL, None);
        assert_eq!(
            repo_one,
            [
                "SEARCH s USING INDEX sessions_repo_last (repository=?)",
                "LIST SUBQUERY 3",
                "MATERIALIZE dream",
                "SETUP",
                "SCAN l USING COVERING INDEX session_links_dream",
                "SEARCH s USING INTEGER PRIMARY KEY (rowid=?)",
                "RECURSIVE STEP",
                "SCAN d",
                "SEARCH c USING INDEX sessions_parent (parent_session_id=?)",
                "SCAN dream",
                "CREATE BLOOM FILTER",
                "SEARCH c USING PRIMARY KEY (scope_key=? AND session_id=?) LEFT-JOIN",
            ]
        );
        let repo_many = plan(
            conn,
            SCOPE_REPO_MANY_SESSIONS_SQL,
            Some(vec![
                Sql::Text("repo:https://github.com/a/b".into()),
                Sql::Text("[\"https://github.com/a/b\",\"https://GitHub.com/a/b.git\"]".into()),
                Sql::Integer(20),
            ]),
        );
        assert_eq!(
            repo_many,
            [
                "SEARCH s USING INDEX sessions_repo_last (repository=?)",
                "LIST SUBQUERY 3",
                "SCAN json_each VIRTUAL TABLE INDEX 1:",
                "LIST SUBQUERY 4",
                "MATERIALIZE dream",
                "SETUP",
                "SCAN l USING COVERING INDEX session_links_dream",
                "SEARCH s USING INTEGER PRIMARY KEY (rowid=?)",
                "RECURSIVE STEP",
                "SCAN d",
                "SEARCH c USING INDEX sessions_parent (parent_session_id=?)",
                "SCAN dream",
                "CREATE BLOOM FILTER",
                "SEARCH c USING PRIMARY KEY (scope_key=? AND session_id=?) LEFT-JOIN",
                "USE TEMP B-TREE FOR ORDER BY",
            ]
        );
        for steps in [&local, &repo_one, &repo_many] {
            assert!(!steps.iter().any(|s| s == "SCAN l" || s == "SCAN s" || s == "SCAN sessions"), "{steps:?}");
            assert!(!steps.iter().any(|s| s.contains("CORRELATED SCALAR SUBQUERY")), "{steps:?}");
        }
    });
}

/// Unrelated sessions and non-dream `session_links` must not enlarge `scope_sessions` work.
#[test]
fn dream_scope_queries_are_bounded_by_their_scope() {
    use crate::memory::dream::{SCOPE_LOCAL_SESSIONS_SQL, SCOPE_REPO_ONE_SESSIONS_SQL, SCOPE_REPOSITORIES_SQL};
    use rusqlite::{StatementStatus, params};

    let dir = tempfile::tempdir().unwrap();
    let store = crate::store::Store::open(dir.path()).unwrap();
    store
        .write(|tx| {
            tx.execute(
                "INSERT INTO sessions (sid, id, device, project, repository, last_at, entry_count)
                 VALUES (1, 'target-repo', 'd1', 'widgets', 'https://github.com/me/widgets', 1000, 3),
                        (2, 'target-local', 'd1', 'local-only', NULL, 1000, 2),
                        (3, 'other-0', 'd2', 'other', 'https://github.com/me/other', 1000, 2)",
                [],
            )?;
            tx.execute(
                "INSERT INTO session_links (sid, source, agent_type) VALUES (3, 'entry', 'worker')",
                [],
            )?;

            let measure = || -> rusqlite::Result<(i32, i32, i32)> {
                let mut repos = tx.prepare(SCOPE_REPOSITORIES_SQL)?;
                let repo_list: Vec<String> = repos.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
                assert_eq!(repo_list, ["https://github.com/me/other", "https://github.com/me/widgets"]);
                assert_eq!(repos.get_status(StatementStatus::FullscanStep), 0);
                let repos_steps = repos.get_status(StatementStatus::VmStep);

                let mut repo_one = tx.prepare(SCOPE_REPO_ONE_SESSIONS_SQL)?;
                let repo_ids: Vec<String> = repo_one
                    .query_map(params!["repo:https://github.com/me/widgets", "https://github.com/me/widgets", 20_i64], |r| r.get(0))?
                    .collect::<rusqlite::Result<_>>()?;
                assert_eq!(repo_ids, ["target-repo"]);
                assert_eq!(repo_one.get_status(StatementStatus::FullscanStep), 0);
                let repo_steps = repo_one.get_status(StatementStatus::VmStep);

                let mut local = tx.prepare(SCOPE_LOCAL_SESSIONS_SQL)?;
                let local_ids: Vec<String> = local
                    .query_map(params!["local:local-only@d1", "d1", "local-only", 20_i64], |r| r.get(0))?
                    .collect::<rusqlite::Result<_>>()?;
                assert_eq!(local_ids, ["target-local"]);
                assert_eq!(local.get_status(StatementStatus::FullscanStep), 0);
                let local_steps = local.get_status(StatementStatus::VmStep);

                Ok((repos_steps, repo_steps, local_steps))
            };

            let before = measure()?;
            for i in 1..=5_000_i64 {
                let sid = 10 + i;
                tx.execute(
                    "INSERT INTO sessions (sid, id, device, project, repository, last_at, entry_count)
                     VALUES (?1, ?2, 'd2', 'other', 'https://github.com/me/other', ?3, 2)",
                    params![sid, format!("other-{i}"), 1000 + i],
                )?;
                tx.execute(
                    "INSERT INTO session_links (sid, source, agent_type) VALUES (?1, 'entry', 'worker')",
                    [sid],
                )?;
            }
            assert_eq!(measure()?, before, "unrelated sessions and links must not enlarge dream scope queries");
            Ok::<_, rusqlite::Error>(())
        })
        .unwrap();
}

/// Statistics and breakdown queries scan `usage_events` once via `usage_events_at` and `entries` once via the
/// covering index `entries_activity`, joining `sessions`, `model_calls`, and `requests` by primary key only.
#[test]
fn statistics_queries_scan_usage_events_and_entries_once_through_indexes() {
    use super::publishing::SESSION_FILTER;
    use super::statistics::{breakdown_sql, statistics_sql};

    with_conn(|conn| {
        for (label, sql) in [
            ("statistics owner all", statistics_sql("1", false)),
            ("statistics public all", statistics_sql("1", true)),
            ("statistics owner published", statistics_sql(SESSION_FILTER, false)),
            ("statistics public published", statistics_sql(SESSION_FILTER, true)),
            ("breakdown owner all", breakdown_sql("1", false)),
            ("breakdown public all", breakdown_sql("1", true)),
            ("breakdown owner published", breakdown_sql(SESSION_FILTER, false)),
            ("breakdown public published", breakdown_sql(SESSION_FILTER, true)),
        ] {
            let steps = plan(conn, &sql, Some(vec![Sql::Integer(0), Sql::Integer(86_400_000)]));
            let joined = steps.join("\n");
            let usage_scans = steps.iter().filter(|s| s.contains("usage_events")).count();
            assert_eq!(usage_scans, 1, "{label}: expected 1 usage_events scan:\n{joined}");
            assert!(
                steps.iter().any(|s| s == "SEARCH u USING INDEX usage_events_at (at>? AND at<?)"),
                "{label}: expected usage_events_at range search:\n{joined}"
            );
            let entry_scans = steps.iter().filter(|s| s.contains("entries")).count();
            assert_eq!(entry_scans, 1, "{label}: expected 1 entries scan:\n{joined}");
            assert!(
                steps.iter().any(|s| s == "SEARCH e USING COVERING INDEX entries_activity (ts>? AND ts<?)"),
                "{label}: expected entries_activity covering index search:\n{joined}"
            );
            assert!(
                steps.iter().any(|s| s == "SEARCH m USING PRIMARY KEY (sid=? AND seq=?) LEFT-JOIN"),
                "{label}: expected model_calls PK left-join:\n{joined}"
            );
            assert!(
                steps.iter().any(|s| s == "SEARCH r USING INDEX sqlite_autoindex_requests_1 (id=?) LEFT-JOIN"),
                "{label}: expected requests PK left-join:\n{joined}"
            );
            assert!(
                steps.iter().any(|s| s == "SEARCH s USING INTEGER PRIMARY KEY (rowid=?)"),
                "{label}: expected sessions rowid lookup:\n{joined}"
            );
            for forbidden in ["SCAN u", "SCAN e", "SCAN s", "SCAN m", "SCAN r", "SCAN usage_events", "SCAN entries", "SCAN sessions", "SCAN model_calls", "SCAN requests"] {
                assert!(
                    !steps.iter().any(|s| s == forbidden || s.starts_with(&format!("{forbidden} "))),
                    "{label}: unexpected full scan `{forbidden}`:\n{joined}"
                );
            }
        }
    });
}

/// Rows outside the requested `[from, end)` window must not add VM steps to the statistics query,
/// both for all-activity public reads and for `excludeUnpublished=true` filtered reads.
#[test]
fn statistics_window_queries_are_bounded_by_date_range() {
    use super::publishing::SESSION_FILTER;
    use super::statistics::statistics_sql;
    use rusqlite::{StatementStatus, params};

    let day_ms: i64 = 86_400_000;
    let from = 100 * day_ms;
    let end = 103 * day_ms;
    let dir = tempfile::tempdir().unwrap();
    let store = crate::store::Store::open(dir.path()).unwrap();
    store
        .write(|tx| {
            tx.execute(
                "INSERT INTO sessions (sid, id, device, project) VALUES (1, 'in-window', 'd', 'pub'), (2, 'outside', 'd', 'priv')",
                [],
            )?;
            super::publishing::update(tx, "pub", true).unwrap();
            // Keep sentinel rows strictly outside both ends of `[from, end)` so range-end checks run in both passes.
            tx.execute("INSERT INTO usage_events (sid, seq, at, requests, input, output, cost) VALUES (1, 0, ?1, 1, 5, 5, 0.1)", [from - 1])?;
            tx.execute("INSERT INTO usage_events (sid, seq, at, requests, input, output, cost) VALUES (1, 1, ?1, 1, 10, 20, 0.5)", [from + 1000])?;
            tx.execute("INSERT INTO usage_events (sid, seq, at, requests, input, output, cost) VALUES (1, 2, ?1, 1, 5, 5, 0.1)", [end])?;
            tx.execute("INSERT INTO entries (sid, seq, offset, type, ts) VALUES (1, 0, 0, 'message', ?1)", [from - 1])?;
            tx.execute("INSERT INTO entries (sid, seq, offset, type, ts) VALUES (1, 1, 0, 'message', ?1)", [from + 1000])?;
            tx.execute("INSERT INTO entries (sid, seq, offset, type, ts) VALUES (1, 2, 0, 'message', ?1)", [end])?;

            let queries = [
                ("public all", statistics_sql("1", true)),
                ("public published", statistics_sql(SESSION_FILTER, true)),
            ];
            let measure = || -> rusqlite::Result<Vec<(i32, usize)>> {
                queries
                    .iter()
                    .map(|(_, sql)| {
                        let mut stmt = tx.prepare(sql)?;
                        let count = stmt
                            .query_map(params![from, end], |r| r.get::<_, i64>(0))?
                            .collect::<rusqlite::Result<Vec<_>>>()?
                            .len();
                        assert_eq!(stmt.get_status(StatementStatus::FullscanStep), 0);
                        Ok((stmt.get_status(StatementStatus::VmStep), count))
                    })
                    .collect()
            };

            let before = measure()?;
            // Insert thousands of out-of-window rows (for both the published and unpublished sessions) before `from` and after `end`.
            for i in 10..1_010_i64 {
                for sid in [1_i64, 2_i64] {
                    tx.execute(
                        "INSERT INTO usage_events (sid, seq, at, requests, input, output, cost) VALUES (?1, ?2, ?3, 1, 10, 10, 0.1)",
                        params![sid, i, from - i * 1000 - sid],
                    )?;
                    tx.execute(
                        "INSERT INTO usage_events (sid, seq, at, requests, input, output, cost) VALUES (?1, ?2, ?3, 1, 10, 10, 0.1)",
                        params![sid, i + 10_000, end + i * 1000 + sid],
                    )?;
                    tx.execute(
                        "INSERT INTO entries (sid, seq, offset, type, ts) VALUES (?1, ?2, 0, 'message', ?3)",
                        params![sid, i, from - i * 1000 - sid],
                    )?;
                    tx.execute(
                        "INSERT INTO entries (sid, seq, offset, type, ts) VALUES (?1, ?2, 0, 'message', ?3)",
                        params![sid, i + 10_000, end + i * 1000 + sid],
                    )?;
                }
            }
            let after = measure()?;
            for ((label, _), (before_val, after_val)) in queries.iter().zip(before.iter().zip(after.iter())) {
                assert_eq!(after_val.1, before_val.1, "{label}: row count changed");
                assert_eq!(after_val.0, before_val.0, "{label}: out-of-window rows must not enlarge statistics query work");
            }
            Ok::<_, rusqlite::Error>(())
        })
        .unwrap();
}
