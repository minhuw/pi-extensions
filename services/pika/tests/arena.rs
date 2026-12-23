//! Owner-only Arena match projection: lifecycle whitelist, current-branch replay, deduplication, and keyset pages.
//! Every credential-like value below is fabricated; none is needed for these offline tests.

mod common;

use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use common::*;
use pika::config::{AuthMode, ServerConfig};
use pika::http::{AppState, router};
use serde_json::{Value, json};

struct App {
    env: Env,
    app: Router,
    token: String,
}

impl App {
    fn new(auth: AuthMode) -> Self {
        let env = env();
        let token = device(&env.store, DEVICE);
        let mut config = ServerConfig::new(env.dir.path().join("data"));
        config.auth = auth;
        config.password = Some(PASSWORD.into());
        let app = router(AppState::new(env.store.clone(), config).unwrap());
        Self { env, app, token }
    }

    fn upload(&self, journal: &Journal) {
        upload(
            &self.env.store,
            &format!("session:{}", journal.session),
            "session",
            &journal.lines(),
            1000,
        );
    }

    async fn get(&self, path: &str, cookie: Option<&str>, bearer: Option<&str>) -> Reply {
        let mut request = Request::get(path);
        if let Some(cookie) = cookie {
            request = request.header(header::COOKIE, cookie);
        }
        if let Some(token) = bearer {
            request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
        }
        send(&self.app, request.body(Body::empty()).unwrap()).await
    }

    async fn owner_json(&self, query: &str) -> Value {
        let reply = self
            .get(&format!("/api/v1/arena/matches{query}"), None, None)
            .await;
        assert_eq!(reply.status, StatusCode::OK, "{}", reply.text());
        reply.json()
    }
}

const PASSWORD: &str = "correct horse battery";

fn at(second: u32) -> String {
    format!("2026-10-20T09:{:02}:{:02}.000Z", second / 60, second % 60)
}

struct Journal {
    session: String,
    values: Vec<Value>,
}

impl Journal {
    fn new(session: &str) -> Self {
        Self {
            session: session.into(),
            values: vec![json!({
                "type": "session", "version": 3, "id": session, "timestamp": at(0),
                "cwd": "/home/me/code/widgets"
            })],
        }
    }

    fn lines(&self) -> Vec<String> {
        lines(&self.values)
    }

    fn push_on(
        &mut self,
        at: &str,
        custom_type: &str,
        data: Value,
        parent: Option<&str>,
    ) -> String {
        let id = format!("entry-{}", self.values.len());
        self.values.push(json!({
            "type": "custom", "id": id, "parentId": parent, "timestamp": at,
            "customType": custom_type, "data": data
        }));
        id
    }

    fn entry(&mut self, second: u32, data: Value) -> String {
        let parent = self
            .values
            .last()
            .and_then(|v| v["id"].as_str())
            .map(str::to_owned);
        self.push_on(&at(second), "foreman-arena", data, parent.as_deref())
    }

    fn other(&mut self, second: u32, custom_type: &str) -> String {
        let parent = self
            .values
            .last()
            .and_then(|v| v["id"].as_str())
            .map(str::to_owned);
        self.push_on(
            &at(second),
            custom_type,
            json!({ "secret": "unrelated" }),
            parent.as_deref(),
        )
    }
}

fn lines(values: &[Value]) -> Vec<String> {
    values.iter().map(Value::to_string).collect()
}

fn dispatch(match_id: &str) -> Value {
    json!({
        "version": 1, "matchId": match_id, "phase": "dispatch",
        "description": format!("Task {match_id}"), "category": "bugfix",
        "baseSha": "secret-base-sha", "pairKey": "secret-pair-key", "reset": false,
        "mapping": {
            "A": { "provider": "private-provider", "modelId": "model-a", "thinking": "high" },
            "B": { "provider": "private-provider", "modelId": "model-b" }
        },
        "judge": { "provider": "private-provider", "modelId": "judge-model", "thinking": "medium" },
        "prompt": "secret-prompt", "pairKeyExtra": "secret-pair"
    })
}

fn workers() -> Value {
    json!({
        "A": { "sessionId": "worker-a", "durationMs": 1200, "tokens": 3400, "commit": "aaaa1111",
                "branch": "secret-branch-a", "tree": "secret-tree-a", "recoveryPath": "secret-path-a" },
        "B": { "sessionId": "worker-b", "durationMs": 2500, "tokens": 4500, "commit": "bbbb2222",
                "branch": "secret-branch-b", "failure": "error" }
    })
}

fn ready(match_id: &str) -> Value {
    json!({ "version": 1, "matchId": match_id, "phase": "ready", "workers": workers(),
            "report": "secret-report" })
}

fn failed(match_id: &str, failure: &str) -> Value {
    json!({ "version": 1, "matchId": match_id, "phase": "failed", "failure": failure, "workers": workers() })
}

fn verdict(match_id: &str, verdict: &str) -> Value {
    json!({ "version": 1, "matchId": match_id, "phase": "verdict", "verdict": verdict,
            "reason": format!("Reason {match_id}"), "reports": "secret-reports" })
}

fn adoption(match_id: &str, adopted: &str, repaired: bool) -> Value {
    json!({ "version": 1, "matchId": match_id, "phase": "adoption", "adopted": adopted, "repaired": repaired })
}

fn expected(match_id: &str, session: &str, phase: &str) -> Value {
    json!({
        "matchId": match_id, "sessionId": session, "project": "widgets", "startedAt": at(1),
        "description": format!("Task {match_id}"), "category": "bugfix", "phase": phase
    })
}

fn expected_workers() -> Value {
    json!({
        "A": { "provider": "private-provider", "modelId": "model-a", "thinking": "high",
               "durationMs": 1200, "tokens": 3400, "sessionId": "worker-a", "commit": "aaaa1111" },
        "B": { "provider": "private-provider", "modelId": "model-b",
               "durationMs": 2500, "tokens": 4500, "sessionId": "worker-b", "commit": "bbbb2222" }
    })
}

fn by_id(page: &Value) -> std::collections::BTreeMap<String, Value> {
    page["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| (item["matchId"].as_str().unwrap().to_owned(), item.clone()))
        .collect()
}

#[tokio::test]
async fn arena_matches_are_owner_only_and_absent_from_other_namespaces() {
    let app = App::new(AuthMode::Password);
    let reply = app.get("/api/v1/arena/matches", None, None).await;
    assert_eq!(reply.status, StatusCode::UNAUTHORIZED);
    let cookie = login(&app.app, PASSWORD).await;
    let reply = app.get("/api/v1/arena/matches", Some(&cookie), None).await;
    assert_eq!(reply.status, StatusCode::OK, "{}", reply.text());

    let public = app.get("/api/public/v1/arena/matches", None, None).await;
    assert_eq!(public.status, StatusCode::NOT_FOUND);
    for bearer in [None, Some(app.token.as_str())] {
        let agent = app.get("/api/agent/v1/arena/matches", None, bearer).await;
        assert_eq!(agent.status, StatusCode::NOT_FOUND, "{}", agent.text());
    }
}

#[tokio::test]
async fn projection_follows_the_lifecycle_and_never_reveals_early_identities_or_private_fields() {
    let app = App::new(AuthMode::None);

    let mut initial = Journal::new("match-dispatch");
    let mut huge = dispatch("m-dispatch");
    huge["pad"] = json!("x".repeat(1_100_000));
    initial.entry(1, huge);
    initial.entry(2, dispatch("m-dispatch")); // A duplicate dispatch is ignored.
    let mut wrong_version = ready("m-dispatch");
    wrong_version["version"] = json!(2);
    initial.entry(3, wrong_version);
    app.upload(&initial);

    let mut ready_journal = Journal::new("match-ready");
    ready_journal.entry(1, dispatch("m-ready"));
    ready_journal.entry(2, ready("m-ready"));
    let mut invalid_vote = verdict("m-ready", "A");
    invalid_vote["verdict"] = json!("maybe");
    ready_journal.entry(3, invalid_vote);
    ready_journal.entry(4, adoption("m-ready", "A", false));
    app.upload(&ready_journal);

    let mut failed_dispatch = Journal::new("match-failed-dispatch");
    failed_dispatch.entry(1, dispatch("m-failed-dispatch"));
    failed_dispatch.entry(2, verdict("m-failed-dispatch", "A")); // Out of order.
    failed_dispatch.entry(3, failed("m-failed-dispatch", "quota"));
    app.upload(&failed_dispatch);

    let mut failed_ready = Journal::new("match-failed-ready");
    failed_ready.entry(1, dispatch("m-failed-ready"));
    failed_ready.entry(2, ready("m-failed-ready"));
    failed_ready.entry(3, failed("m-failed-ready", "timeout"));
    app.upload(&failed_ready);

    let mut verdict_journal = Journal::new("match-verdict");
    verdict_journal.entry(1, dispatch("m-verdict"));
    verdict_journal.entry(2, ready("m-verdict"));
    verdict_journal.entry(3, verdict("m-verdict", "B")); // No event judge: retain dispatch judge.
    verdict_journal.entry(4, failed("m-verdict", "error")); // Closed ballot; ignored.
    app.upload(&verdict_journal);

    let mut adoption_journal = Journal::new("match-adoption");
    adoption_journal.entry(1, dispatch("m-adoption"));
    adoption_journal.entry(2, ready("m-adoption"));
    adoption_journal.entry(3, verdict("m-adoption", "tie"));
    adoption_journal.entry(4, adoption("m-adoption", "both", true));
    app.upload(&adoption_journal);

    // A verdict in another session cannot complete this ready match.
    let mut stitch_a = Journal::new("stitch-a");
    stitch_a.entry(1, dispatch("m-stitch"));
    stitch_a.entry(2, ready("m-stitch"));
    app.upload(&stitch_a);
    let mut stitch_b = Journal::new("stitch-b");
    stitch_b.entry(1, verdict("m-stitch", "A"));
    app.upload(&stitch_b);

    let mut malformed = Journal::new("malformed-dispatch");
    let mut bad_dispatch = dispatch("m-bad");
    bad_dispatch["mapping"]["A"]["modelId"] = json!(3);
    malformed.entry(1, bad_dispatch);
    malformed.entry(2, ready("m-bad"));
    let mut other_version = dispatch("m-other-version");
    other_version["version"] = json!(3);
    malformed.entry(3, other_version);
    malformed.entry(4, ready("m-other-version"));
    app.upload(&malformed);

    assert!(
        one(
            &app.env.store,
            "SELECT COUNT(*) AS n FROM lines WHERE blob IS NOT NULL"
        )["n"]
            .as_i64()
            .unwrap()
            >= 1
    );
    let page = app.owner_json("?limit=100").await;
    let matches = by_id(&page);
    assert_eq!(matches.len(), 7, "{page}");
    // The earlier tie and the blind B win are the only scored results in this fixture.
    assert_eq!(page["rankings"].as_array().unwrap().len(), 2);
    assert_eq!(page["rankings"][0]["modelId"], "model-b");
    assert_eq!(page["rankings"][0]["elo"], 1516);
    assert_eq!(page["rankings"][0]["wins"], 1);
    assert_eq!(page["rankings"][0]["draws"], 1);
    assert_eq!(page["rankings"][1]["losses"], 1);

    assert_eq!(
        matches["m-dispatch"],
        expected("m-dispatch", "match-dispatch", "dispatch")
    );
    assert_eq!(
        matches["m-ready"],
        expected("m-ready", "match-ready", "ready")
    );
    assert_eq!(matches["m-failed-dispatch"], {
        let mut item = expected("m-failed-dispatch", "match-failed-dispatch", "failed");
        item["failure"] = json!("quota");
        item
    });
    assert_eq!(matches["m-failed-ready"], {
        let mut item = expected("m-failed-ready", "match-failed-ready", "failed");
        item["failure"] = json!("timeout");
        item
    });

    let mut voted = expected("m-verdict", "match-verdict", "verdict");
    voted["judge"] =
        json!({ "provider": "private-provider", "modelId": "judge-model", "thinking": "medium" });
    voted["workers"] = expected_workers();
    voted["verdict"] = json!("B");
    voted["reason"] = json!("Reason m-verdict");
    assert_eq!(matches["m-verdict"], voted);

    let mut adopted = voted.clone();
    adopted["matchId"] = json!("m-adoption");
    adopted["sessionId"] = json!("match-adoption");
    adopted["description"] = json!("Task m-adoption");
    adopted["phase"] = json!("adoption");
    adopted["verdict"] = json!("tie");
    adopted["reason"] = json!("Reason m-adoption");
    adopted["adopted"] = json!("both");
    adopted["repaired"] = json!(true);
    assert_eq!(matches["m-adoption"], adopted);

    let stitched = &matches["m-stitch"];
    assert_eq!(stitched["phase"], "ready");
    assert_eq!(stitched["sessionId"], "stitch-a");
    assert!(stitched.get("verdict").is_none());

    let body = page.to_string();
    for private in [
        "secret-base-sha",
        "secret-pair-key",
        "secret-prompt",
        "secret-branch-a",
        "secret-tree-a",
        "secret-path-a",
        "secret-report",
        "secret-reports",
    ] {
        assert!(!body.contains(private), "leaked {private}");
    }
    assert!(body.contains("worker-a")); // Allowed only in the two verdicted records' workers.
    // Early records carry neither candidate identities nor a judge.
    for id in [
        "m-dispatch",
        "m-ready",
        "m-failed-dispatch",
        "m-failed-ready",
        "m-stitch",
    ] {
        assert!(matches[id].get("judge").is_none(), "{id}");
        assert!(matches[id].get("workers").is_none(), "{id}");
        assert!(matches[id].get("verdict").is_none(), "{id}");
        assert!(matches[id].get("reason").is_none(), "{id}");
        assert!(matches[id].get("adopted").is_none(), "{id}");
        assert!(matches[id].get("repaired").is_none(), "{id}");
    }
}

#[tokio::test]
async fn only_a_valid_verdict_for_the_pending_match_can_reveal_participants() {
    let app = App::new(AuthMode::None);
    let mut journal = Journal::new("superseded");
    journal.entry(1, dispatch("first"));
    journal.entry(2, ready("first"));
    journal.entry(3, dispatch("second"));
    journal.entry(4, ready("second"));
    journal.entry(5, verdict("first", "B"));
    let mut incomplete = verdict("second", "A");
    incomplete.as_object_mut().unwrap().remove("reason");
    journal.entry(6, incomplete);
    journal.entry(7, adoption("second", "A", false));
    app.upload(&journal);

    let page = app.owner_json("").await;
    assert_eq!(page["rankings"], json!([]));
    let matches = by_id(&page);
    assert_eq!(matches.len(), 2);
    for id in ["first", "second"] {
        assert_eq!(matches[id]["phase"], "ready");
        for field in ["workers", "judge", "reason", "verdict", "adopted"] {
            assert!(matches[id].get(field).is_none(), "unexpected {id}.{field}");
        }
    }
}

#[tokio::test]
async fn replay_uses_the_latest_branch_cycles_are_safe_and_fork_copies_deduplicate() {
    let app = App::new(AuthMode::None);

    // The valid verdict/adoption are on an abandoned child of the ready entry. The latest child is a failure.
    let mut fork = Journal::new("fork-session");
    fork.entry(1, dispatch("m-branch"));
    let ready_id = fork.entry(2, ready("m-branch"));
    let vote_id = fork.push_on(
        &at(3),
        "foreman-arena",
        verdict("m-branch", "A"),
        Some(&ready_id),
    );
    fork.push_on(
        &at(4),
        "foreman-arena",
        adoption("m-branch", "A", false),
        Some(&vote_id),
    );
    fork.push_on(
        &at(5),
        "foreman-arena",
        failed("m-branch", "cancelled"),
        Some(&ready_id),
    );
    app.upload(&fork);

    // A parent cycle below the latest entry must terminate without losing the valid sequence-ordered replay.
    let mut cycle = Journal::new("cycle-session");
    cycle.entry(1, dispatch("m-cycle"));
    cycle.entry(2, ready("m-cycle"));
    cycle.entry(3, verdict("m-cycle", "inconclusive"));
    let latest = cycle.entry(4, adoption("m-cycle", "neither", false));
    app.upload(&cycle);
    // Make entry-1 (dispatch) point forward into the cycle entry-3 -> entry-2 -> entry-1.
    app.env
        .store
        .write(|tx| {
            tx.execute(
                "UPDATE entries SET parent_id = 'entry-3' WHERE sid = (SELECT sid FROM sessions WHERE id = 'cycle-session') AND entry_id = 'entry-1'",
                [],
            )
        })
        .unwrap();
    assert_eq!(latest, "entry-4");

    // Equal-stage copies choose the lexicographically smallest coordinator session; a later stage always wins.
    for session in ["z-copy", "a-copy"] {
        let mut copy = Journal::new(session);
        copy.entry(1, dispatch("m-copy"));
        copy.entry(2, ready("m-copy"));
        copy.entry(3, verdict("m-copy", "A"));
        copy.entry(4, adoption("m-copy", "A", false));
        app.upload(&copy);
    }
    let mut early = Journal::new("advanced-ready");
    early.entry(1, dispatch("m-advanced"));
    early.entry(2, ready("m-advanced"));
    app.upload(&early);
    let mut late = Journal::new("advanced-verdict");
    late.entry(1, dispatch("m-advanced"));
    late.entry(2, ready("m-advanced"));
    late.entry(3, verdict("m-advanced", "B"));
    app.upload(&late);

    let page = app.owner_json("?limit=100").await;
    let matches = by_id(&page);
    assert_eq!(matches.len(), 4, "{page}");
    assert_eq!(matches["m-branch"]["phase"], "failed");
    assert_eq!(matches["m-branch"]["failure"], "cancelled");
    assert!(matches["m-branch"].get("verdict").is_none());
    assert_eq!(matches["m-cycle"]["phase"], "adoption");
    assert_eq!(matches["m-cycle"]["adopted"], "neither");
    assert_eq!(matches["m-copy"]["sessionId"], "a-copy");
    assert_eq!(matches["m-copy"]["phase"], "adoption");
    assert_eq!(matches["m-advanced"]["sessionId"], "advanced-verdict");
    assert_eq!(matches["m-advanced"]["phase"], "verdict");
}

#[tokio::test]
async fn ratings_follow_blind_verdicts_across_pages_and_count_fork_copies_once() {
    let app = App::new(AuthMode::None);
    for session in ["parent", "fork"] {
        let mut journal = Journal::new(session);
        journal.entry(1, dispatch("first"));
        journal.entry(2, ready("first"));
        journal.entry(3, verdict("first", "A"));
        journal.entry(4, adoption("first", "B", true));
        app.upload(&journal);
    }
    let first = app.owner_json("").await;
    assert_eq!(
        first["rankings"],
        json!([
            {"provider":"private-provider", "modelId":"model-a", "elo":1516, "wins":1, "draws":0, "losses":0},
            {"provider":"private-provider", "modelId":"model-b", "elo":1484, "wins":0, "draws":0, "losses":1}
        ])
    );

    // The same dispatch timestamp is ordered by match id. A draw against the weaker side costs A points.
    let mut next = Journal::new("later");
    let mut second = dispatch("second");
    second["mapping"]["A"]["thinking"] = json!("low");
    next.entry(1, second);
    next.entry(2, ready("second"));
    next.entry(3, verdict("second", "tie"));
    for (id, vote) in [
        ("unclear", "inconclusive"),
        ("rejected", "neither"),
        ("self", "B"),
    ] {
        let mut start = dispatch(id);
        start["mapping"]["A"]["modelId"] = json!("unrated");
        if id == "self" {
            start["mapping"]["B"]["modelId"] = json!("unrated");
        }
        next.entry(4, start);
        next.entry(5, ready(id));
        next.entry(6, verdict(id, vote));
    }
    app.upload(&next);
    let page = app.owner_json("?limit=1").await;
    assert_eq!(page["items"].as_array().unwrap().len(), 1);
    assert_eq!(
        page["rankings"],
        json!([
            {"provider":"private-provider", "modelId":"model-a", "elo":1515, "wins":1, "draws":1, "losses":0},
            {"provider":"private-provider", "modelId":"model-b", "elo":1485, "wins":0, "draws":1, "losses":1}
        ])
    );
    assert_eq!(page["rankings"], app.owner_json("").await["rankings"]);
    let cursor = page["nextCursor"].as_str().unwrap();
    assert!(
        app.owner_json(&format!("?cursor={cursor}"))
            .await
            .get("rankings")
            .is_none()
    );
}

#[tokio::test]
async fn equal_ratings_keep_distinct_provider_identities_in_stable_order() {
    let app = App::new(AuthMode::None);
    let mut journal = Journal::new("same-model-name");
    let mut start = dispatch("draw");
    start["mapping"]["A"] = json!({"provider":"z", "modelId":"same"});
    start["mapping"]["B"] = json!({"provider":"a", "modelId":"same"});
    journal.entry(1, start);
    journal.entry(2, ready("draw"));
    journal.entry(3, verdict("draw", "tie"));
    app.upload(&journal);
    let page = app.owner_json("").await;
    assert_eq!(
        page["rankings"],
        json!([
            {"provider":"a", "modelId":"same", "elo":1500, "wins":0, "draws":1, "losses":0},
            {"provider":"z", "modelId":"same", "elo":1500, "wins":0, "draws":1, "losses":0}
        ])
    );
}

#[tokio::test]
async fn pagination_has_stable_ties_and_reuses_limit_and_cursor_validation() {
    let app = App::new(AuthMode::None);
    let mut journal = Journal::new("page-session");
    for n in 0..5 {
        journal.entry(1, dispatch(&format!("m-{n}")));
    }
    journal.entry(2, dispatch("m-new"));
    journal.other(3, "unrelated-custom");
    app.upload(&journal);

    let first = app.owner_json("?limit=2").await;
    let first_ids: Vec<_> = first["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["matchId"].as_str().unwrap())
        .collect();
    assert_eq!(first_ids, ["m-new", "m-4"]);
    let cursor = first["nextCursor"].as_str().unwrap();
    let second = app.owner_json(&format!("?limit=2&cursor={cursor}")).await;
    let second_ids: Vec<_> = second["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["matchId"].as_str().unwrap())
        .collect();
    assert_eq!(second_ids, ["m-3", "m-2"]);
    assert_eq!(
        second,
        app.owner_json(&format!("?limit=2&cursor={cursor}")).await
    );

    let mut all_ids = first_ids.into_iter().map(str::to_owned).collect::<Vec<_>>();
    all_ids.extend(second_ids.into_iter().map(str::to_owned));
    let mut next = second["nextCursor"].as_str().map(str::to_owned);
    while next.is_some() {
        let cursor = next.take().unwrap();
        let page = app.owner_json(&format!("?limit=2&cursor={cursor}")).await;
        all_ids.extend(
            page["items"]
                .as_array()
                .unwrap()
                .iter()
                .map(|m| m["matchId"].as_str().unwrap().to_owned()),
        );
        next = page["nextCursor"].as_str().map(str::to_owned);
    }
    assert_eq!(
        all_ids.iter().map(String::as_str).collect::<Vec<_>>(),
        ["m-new", "m-4", "m-3", "m-2", "m-1", "m-0"]
    );

    let clamped = app.owner_json("?limit=0").await;
    assert_eq!(clamped["items"].as_array().unwrap().len(), 1);
    let bad = app
        .get("/api/v1/arena/matches?cursor=W10", None, None)
        .await;
    assert_eq!(bad.status, StatusCode::BAD_REQUEST);
}
