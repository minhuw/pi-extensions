//! Room memory (spec "Memory"): notes that the member sessions of a relay chatroom share across projects and devices.
//! Which rooms a request reaches follows from its `sessionId`, budgets are independent, deleting the room deletes its
//! notes, and dreams never touch them.

mod common;

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use common::*;
use pika::config::{AuthMode, ServerConfig};
use pika::http::{AppState, router};
use pika::relay::{Relay, SessionInfo};
use serde_json::{Value, json};

const BAD: StatusCode = StatusCode::BAD_REQUEST;
const FULL: StatusCode = StatusCode::UNPROCESSABLE_ENTITY;

struct App {
    env: Env,
    app: Router,
    relay: Arc<Relay>,
    /// Device `a`'s token.
    a: String,
    /// Device `b`'s token.
    b: String,
}

impl App {
    fn new() -> App {
        let env = env();
        let a = device(&env.store, "a");
        let b = device(&env.store, "b");
        let mut config = ServerConfig::new(env.dir.path().join("data"));
        config.auth = AuthMode::None;
        let state = AppState::new(env.store.clone(), config).unwrap();
        App { env, relay: state.relay.clone(), app: router(state), a, b }
    }

    /// `App::new` with `s1` of device `a` and `s2` of device `b` in the room `ops`, and `s3` of device `a` in none.
    async fn with_ops() -> App {
        let app = App::new();
        for (id, device) in [("s1", "a"), ("s2", "b"), ("s3", "a")] {
            app.record(id, device);
        }
        app.room("ops", &["s1", "s2"]).await;
        app
    }

    async fn call(&self, method: Method, path: &str, token: Option<&str>, body: Option<Value>) -> Reply {
        call(&self.app, method, path, token, body).await
    }

    /// Records session `id` for `device` in pika's sessions table, as an upload would.
    fn record(&self, id: &str, device: &str) {
        let line = json!({ "type": "session", "version": 3, "id": id, "timestamp": "2026-10-20T09:00:00.000Z", "cwd": "/w/widgets" });
        let part = stream(&format!("session:{id}"), "session", 0, &[line.to_string()]);
        let batch = serde_json::from_value(json!({ "streams": [part] })).unwrap();
        pika::ingest::apply(&self.env.store, device, &batch).unwrap();
    }

    /// Creates room `name`, or adds `members` to it, from the browser.
    async fn room(&self, name: &str, members: &[&str]) {
        let r = self.call(Method::POST, "/api/v1/relay/rooms", None, Some(json!({ "name": name, "members": members }))).await;
        assert_eq!(r.status, StatusCode::OK, "{}", r.text());
    }

    async fn delete_room(&self, name: &str) -> StatusCode {
        self.call(Method::DELETE, &format!("/api/v1/relay/rooms/{}", encode(name)), None, None).await.status
    }

    async fn save(&self, token: &str, body: Value) -> Reply {
        self.call(Method::POST, "/api/agent/v1/memory/notes", Some(token), Some(body)).await
    }

    /// A save that must succeed; its whole answer.
    async fn written(&self, token: &str, body: Value) -> Value {
        let r = self.save(token, body).await;
        assert_eq!(r.status, StatusCode::OK, "{}", r.text());
        r.json()
    }

    /// The message of a save that must be a 400 `bad_request`.
    async fn refused(&self, token: &str, body: Value) -> String {
        let r = self.save(token, body.clone()).await;
        assert_eq!((r.status, &r.json()["error"]), (BAD, &json!("bad_request")), "{body}: {}", r.text());
        r.json()["message"].as_str().unwrap().to_owned()
    }

    async fn forget(&self, token: &str, id: &str, body: Value) -> Reply {
        self.call(Method::POST, &format!("/api/agent/v1/memory/notes/{id}/forget"), Some(token), Some(body)).await
    }

    /// `POST memory/dream/{path}` as device `a`.
    async fn dream(&self, path: &str, body: Value) -> Reply {
        self.call(Method::POST, &format!("/api/agent/v1/memory/dream/{path}"), Some(&self.a), Some(body)).await
    }

    /// `GET {base}/api/agent/v1/{path}` as `token`, which must succeed.
    async fn read(&self, token: &str, path: &str) -> Value {
        let r = self.call(Method::GET, &format!("/api/agent/v1/{path}"), Some(token), None).await;
        assert_eq!(r.status, StatusCode::OK, "{path}: {}", r.text());
        r.json()
    }

    /// The names of the rooms that `GET memory/rooms` lists.
    async fn rooms(&self, token: &str, session: &str) -> Vec<String> {
        let read = self.read(token, &format!("memory/rooms?sessionId={session}")).await;
        read["rooms"].as_array().unwrap().iter().map(|r| r["scope"]["label"].as_str().unwrap().to_owned()).collect()
    }

    fn count(&self, sql: &str) -> i64 {
        one(&self.env.store, sql).into_values().next().unwrap().as_i64().unwrap()
    }

    /// Rows of the scope `key` in the scope, note, revision, and full-text tables.
    fn rows(&self, key: &str) -> [i64; 4] {
        let notes = format!("(SELECT id FROM memory_notes WHERE scope_key = '{key}')");
        [
            self.count(&format!("SELECT COUNT(*) FROM memory_scopes WHERE key = '{key}'")),
            self.count(&format!("SELECT COUNT(*) FROM memory_notes WHERE scope_key = '{key}'")),
            self.count(&format!("SELECT COUNT(*) FROM memory_revisions WHERE note_id IN {notes}")),
            self.count(&format!("SELECT COUNT(*) FROM memory_notes_fts WHERE note_id IN {notes}")),
        ]
    }
}

async fn call(app: &Router, method: Method, path: &str, token: Option<&str>, body: Option<Value>) -> Reply {
    let mut request = Request::builder().method(method).uri(path);
    if let Some(token) = token {
        request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let body = match body {
        Some(body) => {
            request = request.header(header::CONTENT_TYPE, "application/json");
            Body::from(body.to_string())
        }
        None => Body::empty(),
    };
    send(app, request.body(body).unwrap()).await
}

/// A new note of the session's one room.
fn room_note(session: &str, title: &str) -> Value {
    json!({ "expectedRevision": 0, "scope": "room", "sessionId": session, "category": "project", "title": title,
            "hook": format!("when {title}"), "body": format!("All about {title}.") })
}

/// `body` with the fields of `change`.
fn with(mut body: Value, change: Value) -> Value {
    for (key, value) in change.as_object().unwrap() {
        body[key] = value.clone();
    }
    body
}

fn ops() -> Value {
    json!({ "key": "room:ops", "kind": "room", "label": "ops" })
}

fn id(note: &Value) -> String {
    note["id"].as_str().unwrap().to_owned()
}

/// Titles by scope label, in the order given.
fn titles(notes: &Value) -> Vec<(String, String)> {
    let text = |v: &Value| v.as_str().unwrap().to_owned();
    notes.as_array().unwrap().iter().map(|n| (text(&n["scope"]["label"]), text(&n["title"]))).collect()
}

/// Two sessions on different devices and projects share their room's notes: both read, search, update, forget, and mark
/// them, with compare-and-swap between them. A room note's answer has the room's index part alone, and `GET memory`'s
/// index never has it.
#[tokio::test]
async fn members_on_different_projects_and_devices_share_a_rooms_notes() {
    let app = App::with_ops().await;
    app.written(&app.a, json!({ "expectedRevision": 0, "scope": "user", "category": "user", "title": "Role", "hook": "h" })).await;
    app.written(&app.a, json!({ "expectedRevision": 0, "scope": "project", "project": "widgets", "category": "project", "title": "Build", "hook": "h" })).await;
    let written = app.written(&app.a, with(room_note("s1", "Owners"), json!({ "project": "widgets" }))).await;
    let note = written["note"].clone();
    assert_eq!((&note["scope"], &note["sessionId"], &note["deviceId"]), (&ops(), &json!("s1"), &json!("a")));
    let index = format!("# Room memory: ops\n## project\n- Owners — when Owners [{}]\n", id(&note));
    assert_eq!((&written["index"], &written["indexBytes"], &written["indexLines"]), (&json!(index), &json!(index.len()), &json!(3)));
    assert_eq!((&written["scopeIndexBytes"], &written["scopeIndexLines"]), (&json!(index.len()), &json!(3)));
    let archived = app.written(&app.b, with(room_note("s2", "Decision log"), json!({ "tier": "archival" }))).await["note"].clone();

    // `s2` works on another project of another device, and has neither of `s1`'s project's notes.
    let read = app.read(&app.b, "memory?project=gadgets&sessionId=s2").await;
    let kinds: Vec<&Value> = read["scopes"].as_array().unwrap().iter().map(|s| &s["key"]).collect();
    assert_eq!(kinds, ["user", "local:gadgets@b", "room:ops"]);
    let of_ops = |title: &str| ("ops".to_owned(), title.to_owned());
    assert_eq!(titles(&read["notes"]), [("user".into(), "Role".into()), of_ops("Owners"), of_ops("Decision log")]);
    assert_eq!((&read["archivalCount"], &read["archivalCounts"]), (&json!(1), &json!({ "user": 0, "project": 0, "room": 1 })));
    let compact = app.read(&app.b, "memory?project=gadgets&sessionId=s2&view=index").await;
    assert_eq!((&compact["notes"], &compact["scopes"], &compact["archivalCounts"]), (&json!([]), &read["scopes"], &read["archivalCounts"]));
    // The index is that of a request without the session.
    let without = app.read(&app.b, "memory?project=gadgets").await;
    for field in ["index", "indexBytes", "indexLines"] {
        assert_eq!((&read[field], &compact[field]), (&without[field], &without[field]), "{field}");
    }
    assert_eq!(titles(&without["notes"]), [("user".into(), "Role".into())]);
    assert_eq!((&without["archivalCount"], &without["archivalCounts"]), (&json!(0), &json!({ "user": 0, "project": 0, "room": 0 })));
    assert_eq!(without["scopes"].as_array().unwrap().len(), 2);

    let found = app.read(&app.b, "memory/search?q=Owners&sessionId=s2").await;
    assert_eq!((titles(&found["notes"]), &found["total"]), (vec![of_ops("Owners")], &json!(3)));
    let found = app.read(&app.b, "memory/search?q=when&scope=room&tier=archival&sessionId=s2").await;
    assert_eq!(titles(&found["notes"]), [of_ops("Decision log")]);
    assert_eq!(app.read(&app.b, "memory/search?q=Role&scope=room&sessionId=s2").await["notes"], json!([]));
    assert_eq!(app.read(&app.b, "memory/search?q=Owners").await["notes"], json!([]));

    // `s2` updates the note at the revision it read; `s1`'s save at the same revision conflicts with that.
    let update = |session: &str, title: &str, revision: i64| {
        with(room_note(session, title), json!({ "id": note["id"], "expectedRevision": revision }))
    };
    let current = app.written(&app.b, update("s2", "Owners now", 1)).await["note"].clone();
    assert_eq!((&current["revision"], &current["deviceId"], &current["createdAt"]), (&json!(2), &json!("b"), &note["createdAt"]));
    let conflict = json!({ "error": "revision_conflict", "note": current });
    let r = app.save(&app.a, update("s1", "Owners then", 1)).await;
    assert_eq!((r.status, r.json()), (StatusCode::CONFLICT, conflict.clone()));
    let r = app.forget(&app.a, &id(&note), json!({ "expectedRevision": 1, "sessionId": "s1" })).await;
    assert_eq!((r.status, r.json()), (StatusCode::CONFLICT, conflict));

    // Used and forgotten through the session alone.
    let marked = |session: Value| json!({ "ids": [note["id"], archived["id"]], "sessionId": session });
    let used = "/api/agent/v1/memory/used";
    assert_eq!(app.call(Method::POST, used, Some(&app.a), Some(marked(json!("s1")))).await.json(), json!({ "used": 2 }));
    assert_eq!(app.call(Method::POST, used, Some(&app.a), Some(marked(Value::Null))).await.json(), json!({ "used": 0 }));
    let r = app.forget(&app.a, &id(&note), json!({ "expectedRevision": 2, "sessionId": "s1", "project": "widgets" })).await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.text());
    let gone = r.json();
    assert_eq!((&gone["index"], &gone["indexBytes"], &gone["scopeIndexBytes"]), (&json!(""), &json!(0), &json!(0)));
    assert_eq!(titles(&app.read(&app.b, "memory?sessionId=s2").await["notes"]), [("user".into(), "Role".into()), of_ops("Decision log")]);
}

/// A session in two rooms reaches both, by name. `GET memory/rooms` lists each with its own index and pinned notes, also
/// one without notes, and a save must say which room it means.
#[tokio::test]
async fn a_session_in_two_rooms_reaches_both_and_names_one_to_save() {
    let app = App::with_ops().await;
    let owners = app.written(&app.a, room_note("s1", "Owners")).await["note"].clone();
    app.room("design", &["s1"]).await;
    let message = app.refused(&app.a, room_note("s1", "Palette")).await;
    assert!(message.contains("design, ops"), "{message}");
    // The name is normalized as the relay does.
    let palette = app.written(&app.a, with(room_note("s1", "Palette"), json!({ "room": " #design " }))).await["note"].clone();
    assert_eq!(palette["scope"], json!({ "key": "room:design", "kind": "room", "label": "design" }));
    let pinned = app.written(&app.a, with(room_note("s1", "Tabs"), json!({ "room": "ops", "category": "feedback" }))).await["note"].clone();
    app.written(&app.a, with(room_note("s1", "Log"), json!({ "room": "ops", "tier": "archival" }))).await;
    app.room("empty", &["s1"]).await;

    let listed = |note: &Value| json!({ "id": note["id"], "revision": 1, "category": note["category"], "title": note["title"], "hook": note["hook"] });
    let room = |scope: Value, index: String, archival: usize, notes: Value| {
        json!({ "scope": scope, "index": index, "indexBytes": index.len(), "indexLines": index.lines().count(),
                "limitBytes": 4096, "limitLines": 200, "archivalCount": archival, "notes": notes })
    };
    let read = app.read(&app.a, "memory/rooms?sessionId=s1").await;
    assert_eq!(
        read,
        json!({ "rooms": [
            room(palette["scope"].clone(), format!("# Room memory: design\n## project\n- Palette — when Palette [{}]\n", id(&palette)), 0, json!([listed(&palette)])),
            room(json!({ "key": "room:empty", "kind": "room", "label": "empty" }), String::new(), 0, json!([])),
            room(ops(), format!("# Room memory: ops\n## feedback\n- Tabs — when Tabs [{}]\n## project\n- Owners — when Owners [{}]\n", id(&pinned), id(&owners)), 1,
                 json!([listed(&pinned), listed(&owners)])),
        ] })
    );
    let keys = |read: &Value| read["scopes"].as_array().unwrap().iter().map(|s| s["key"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
    assert_eq!(keys(&app.read(&app.a, "memory?sessionId=s1").await), ["user", "room:design", "room:empty", "room:ops"]);
    // `s2` is in `ops` alone.
    assert_eq!(app.rooms(&app.b, "s2").await, ["ops"]);
    assert_eq!(keys(&app.read(&app.b, "memory/search?q=x&sessionId=s2").await), ["user", "room:ops"]);

    // An update does not move a note to another room.
    let moved = with(room_note("s1", "Palette"), json!({ "id": palette["id"], "expectedRevision": 1, "room": "ops" }));
    assert_eq!(app.save(&app.a, moved).await.status, StatusCode::NOT_FOUND);

    // The owner's list has them after the projects, with their own limits, and no dream batches.
    app.written(&app.a, json!({ "expectedRevision": 0, "scope": "project", "project": "zeta", "category": "project", "title": "Z", "hook": "h" })).await;
    let scopes = app.call(Method::GET, "/api/v1/memory", None, None).await.json()["scopes"].clone();
    let limits: Vec<(String, i64)> =
        scopes.as_array().unwrap().iter().map(|s| (s["key"].as_str().unwrap().into(), s["limitBytes"].as_i64().unwrap())).collect();
    assert_eq!(limits, [("local:zeta@a".into(), 8192), ("room:design".into(), 4096), ("room:ops".into(), 4096)]);
    let r = app.call(Method::GET, "/api/v1/memory/batches?scope=room%3Aops", None, None).await;
    assert_eq!((r.status, r.json()), (StatusCode::OK, json!({ "batches": [] })));
}

/// Only a member session on the device that owns it reaches a room; every other save is a 400 that says why, never a
/// 403, and reads leave the room out.
#[tokio::test]
async fn only_members_on_their_own_device_reach_a_room() {
    let app = App::with_ops().await;
    let note = app.written(&app.a, room_note("s1", "Owners")).await["note"].clone();
    let named = |session: &str, room: &str| with(room_note(session, "X"), json!({ "room": room }));
    let mut sessionless = room_note("s1", "X");
    sessionless.as_object_mut().unwrap().remove("sessionId");
    for (token, body, says) in [
        (&app.a, named("s3", "ops"), "session s3 is not a member of room ops"),
        (&app.a, room_note("s3", "X"), "session s3 is not a member of any room"),
        (&app.a, named("s1", "nowhere"), "there is no room nowhere"),
        (&app.a, named("unknown", "ops"), "session unknown is not a member of room ops"),
        (&app.a, named("s2", "ops"), "session s2 belongs to another device"),
        (&app.a, room_note("s2", "X"), "session s2 belongs to another device"),
        (&app.b, named("s1", "ops"), "session s1 belongs to another device"),
        (&app.a, named("s1", "a room"), "room must be"),
        (&app.a, sessionless, "scope room needs sessionId"),
        (&app.a, with(named("s1", "ops"), json!({ "scope": "user" })), "only scope room takes room"),
        (&app.a, with(named("s1", "ops"), json!({ "scope": "project", "project": "widgets" })), "only scope room takes room"),
        (&app.a, with(room_note("s1", "X"), json!({ "scope": "team" })), "scope must be user, project, or room"),
    ] {
        let message = app.refused(token, body.clone()).await;
        assert!(message.contains(says), "{body}: {message}");
    }
    assert_eq!(app.rows("room:ops"), [1, 1, 1, 1]);

    for (token, session) in [(&app.a, "s3"), (&app.a, "s2"), (&app.b, "s1"), (&app.a, "unknown")] {
        assert_eq!(app.rooms(token, session).await, Vec::<String>::new(), "{session}");
        let read = app.read(token, &format!("memory?sessionId={session}")).await;
        assert_eq!((read["scopes"].as_array().unwrap().len(), &read["notes"]), (1, &json!([])), "{session}");
        let found = app.read(token, &format!("memory/search?q=Owners&scope=room&sessionId={session}")).await;
        assert_eq!((&found["notes"], &found["total"]), (&json!([]), &json!(0)), "{session}");
        let r = app.forget(token, &id(&note), json!({ "expectedRevision": 1, "sessionId": session })).await;
        assert_eq!(r.status, StatusCode::NOT_FOUND, "{session}");
        let used = Some(json!({ "ids": [note["id"]], "sessionId": session }));
        let r = app.call(Method::POST, "/api/agent/v1/memory/used", Some(token), used).await;
        assert_eq!(r.json(), json!({ "used": 0 }), "{session}");
    }
    for path in ["memory/rooms", "memory/rooms?sessionId="] {
        let r = app.call(Method::GET, &format!("/api/agent/v1/{path}"), Some(&app.a), None).await;
        assert_eq!((r.status, &r.json()["message"]), (BAD, &json!("sessionId is required")), "{path}");
    }

    // A session that leaves loses the room at once; the others keep it.
    let leave = Some(json!({ "sessionId": "s1", "action": "remove" }));
    assert_eq!(app.call(Method::POST, "/api/v1/relay/rooms/ops/members", None, leave).await.status, StatusCode::OK);
    assert_eq!(app.rooms(&app.a, "s1").await, Vec::<String>::new());
    assert!(app.refused(&app.a, named("s1", "ops")).await.contains("is not a member"));
    assert_eq!(app.rooms(&app.b, "s2").await, ["ops"]);
}

/// The relay's owner rule covers a session pika has not recorded: the device that holds it online owns it, and still
/// does once it is offline.
#[tokio::test]
async fn an_unrecorded_session_reaches_its_rooms_from_the_device_that_joined() {
    let app = App::with_ops().await;
    let info = json!({ "id": "live", "cwd": "/w", "project": "w", "host": "h", "state": "idle", "relayVersion": "1" });
    let connection = app.relay.connect("b", "hash".into()).unwrap();
    app.relay.hello(connection.id, SessionInfo::parse(Some(&info)).unwrap(), None).unwrap();
    app.room("ops", &["live"]).await;
    for online in [true, false] {
        app.written(&app.b, room_note("live", &format!("Online {online}"))).await;
        assert_eq!(app.rooms(&app.b, "live").await, ["ops"], "{online}");
        assert_eq!(app.rooms(&app.a, "live").await, Vec::<String>::new(), "{online}");
        assert!(app.refused(&app.a, room_note("live", "X")).await.contains("another device"), "{online}");
        app.relay.disconnect(connection.id);
    }
}

/// Saves notes of 293-byte lines from `body` until one is refused; that 422's body.
async fn fill(app: &App, body: Value) -> Value {
    for n in 0.. {
        let r = app.save(&app.a, with(body.clone(), json!({ "title": format!("{n:03}{}", "t".repeat(117)), "hook": "h".repeat(150) }))).await;
        if r.status != StatusCode::OK {
            assert_eq!(r.status, FULL, "{}", r.text());
            return r.json();
        }
    }
    unreachable!()
}

/// The user scope, a project, and each room have independent budgets of 4096, 8192, and 4096 bytes: filling one after
/// another, each takes its own limit's worth, and its 422 names it. A room past its limit may still shrink or stay.
#[tokio::test]
async fn the_user_project_and_room_budgets_are_independent() {
    let app = App::with_ops().await;
    app.room("design", &["s1"]).await;
    let note = |scope: Value| with(json!({ "expectedRevision": 0, "category": "project", "sessionId": "s1", "project": "widgets" }), scope);
    let widgets = json!({ "key": "local:widgets@a", "kind": "project", "label": "widgets" });
    let user = json!({ "key": "user", "kind": "user", "label": "user" });
    let design = json!({ "key": "room:design", "kind": "room", "label": "design" });
    for (body, scope, limit, project) in [
        (json!({ "scope": "room", "room": "ops" }), ops(), 4096, None),
        (json!({ "scope": "user" }), user, 4096, Some(Value::Null)),
        (json!({ "scope": "project" }), widgets.clone(), 8192, Some(widgets)),
        (json!({ "scope": "room", "room": "design" }), design, 4096, None),
    ] {
        let full = fill(&app, note(body)).await;
        assert_eq!(
            (&full["error"], &full["budget"], &full["scope"], &full["limitBytes"], &full["limitLines"], full.get("project")),
            (&json!("memory_full"), &json!("per_scope"), &scope, &json!(limit), &json!(200), project.as_ref())
        );
        let bytes = full["indexBytes"].as_i64().unwrap();
        assert!(bytes > limit && bytes <= limit + 293, "{scope}: {bytes}");
        // Pinned notes do not count against archival ones.
        app.written(&app.a, with(room_note("s1", "Archived"), json!({ "room": "ops", "tier": "archival" }))).await;
    }

    // Past the limit, as after a lowered one: a longer note is refused, one of the same size or shorter is not.
    app.env
        .store
        .write(|tx| {
            tx.execute(
                "INSERT INTO memory_notes (id, scope_key, category, title, hook, body, provenance, revision, created_at, updated_at)
                 SELECT 'c' || id, scope_key, category, title, hook, body, provenance, revision, created_at, updated_at
                 FROM memory_notes WHERE scope_key = 'room:ops' AND tier = 'pinned'",
                [],
            )
        })
        .unwrap();
    let first = app.read(&app.a, "memory/rooms?sessionId=s1").await["rooms"][1]["notes"][0].clone();
    let edit = |revision: i64, hook: String| {
        json!({ "id": first["id"], "expectedRevision": revision, "scope": "room", "room": "ops", "sessionId": "s1",
                "category": "project", "title": "t".repeat(119), "hook": hook })
    };
    app.written(&app.a, edit(1, "k".repeat(148))).await;
    assert_eq!(app.save(&app.a, edit(2, "k".repeat(149))).await.json()["scope"], ops());
    app.written(&app.a, edit(2, "l".repeat(148))).await;
    let r = app.forget(&app.a, first["id"].as_str().unwrap(), json!({ "expectedRevision": 3, "sessionId": "s1" })).await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.text());
    assert!(r.json()["indexBytes"].as_u64().unwrap() > 4096);
}

/// The archival cap counts each room alone.
#[tokio::test]
async fn the_archival_cap_is_per_room() {
    let app = App::with_ops().await;
    app.room("design", &["s1"]).await;
    let archival = |room: &str, title: &str| with(room_note("s1", title), json!({ "room": room, "tier": "archival" }));
    app.written(&app.a, archival("ops", "First")).await;
    app.env
        .store
        .write(|tx| {
            tx.execute(
                "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 499)
                 INSERT INTO memory_notes (id, scope_key, category, title, hook, body, provenance, revision, created_at, updated_at, tier)
                 SELECT 'n' || i, 'room:ops', 'project', 'n', 'h', '', 'agent', 1, 1, 1, 'archival' FROM n",
                [],
            )
        })
        .unwrap();
    assert!(app.refused(&app.a, archival("ops", "Over")).await.contains("archival limit reached (500"));
    app.written(&app.a, archival("design", "Fits")).await;
    let read = app.read(&app.a, "memory?sessionId=s1&view=index").await;
    assert_eq!((&read["archivalCount"], &read["archivalCounts"]["room"]), (&json!(501), &json!(501)));
}

/// Deleting a room deletes its scope, notes, revisions, and search rows, so a new room of the same name starts empty;
/// other rooms and scopes keep theirs.
#[tokio::test]
async fn deleting_a_room_deletes_its_memory() {
    let app = App::with_ops().await;
    app.room("design", &["s1"]).await;
    let in_room = |room: &str, title: &str| with(room_note("s1", title), json!({ "room": room }));
    let note = app.written(&app.a, in_room("ops", "Owners")).await["note"].clone();
    app.written(&app.a, with(in_room("ops", "Owners now"), json!({ "id": note["id"], "expectedRevision": 1 }))).await;
    app.written(&app.a, in_room("ops", "Log")).await;
    app.written(&app.a, in_room("design", "Palette")).await;
    assert_eq!((app.rows("room:ops"), app.rows("room:design")), ([1, 2, 3, 2], [1, 1, 1, 1]));

    assert_eq!(app.delete_room("#ops").await, StatusCode::NO_CONTENT);
    assert_eq!((app.rows("room:ops"), app.rows("room:design")), ([0; 4], [1, 1, 1, 1]));
    assert_eq!(app.count("SELECT COUNT(*) FROM memory_revisions"), 1);
    assert_eq!(app.count("SELECT COUNT(*) FROM memory_notes_fts"), 1);
    assert_eq!(app.delete_room("ops").await, StatusCode::NOT_FOUND);
    assert!(app.refused(&app.a, in_room("ops", "Late")).await.contains("there is no room ops"));
    let r = app.call(Method::GET, "/api/v1/memory/notes?scope=room%3Aops", None, None).await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);

    app.room("ops", &["s1", "s2"]).await;
    let read = app.read(&app.b, "memory/rooms?sessionId=s2").await;
    assert_eq!((&read["rooms"][0]["scope"], &read["rooms"][0]["index"], &read["rooms"][0]["notes"]), (&ops(), &json!(""), &json!([])));
    assert_eq!(app.read(&app.b, "memory/search?q=Owners&sessionId=s2").await["notes"], json!([]));
}

/// A project and a room of one name are different scopes: deleting the project leaves the room's memory alone, and
/// deleting the room the project's.
#[tokio::test]
async fn a_project_named_like_a_room_is_deleted_alone() {
    let app = App::with_ops().await;
    let project = json!({ "expectedRevision": 0, "scope": "project", "project": "ops", "category": "project", "title": "Build", "hook": "h" });
    app.written(&app.a, room_note("s1", "Owners")).await;
    app.written(&app.a, project.clone()).await;
    let r = app.call(Method::DELETE, "/api/v1/projects/ops", None, None).await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.text());
    assert_eq!((app.rows("local:ops@a"), app.rows("room:ops")), ([0; 4], [1, 1, 1, 1]));
    assert_eq!(app.rooms(&app.b, "s2").await, ["ops"]);
    app.written(&app.a, project).await;
    assert_eq!(app.delete_room("ops").await, StatusCode::NO_CONTENT);
    assert_eq!((app.rows("local:ops@a"), app.rows("room:ops")), ([1, 1, 1, 1], [0; 4]));
}

/// A deletion waits for a save that has checked its membership but not committed, and takes its note along.
#[tokio::test(flavor = "multi_thread")]
async fn a_deletion_takes_the_note_of_a_save_in_progress() {
    let app = App::with_ops().await;
    let (checked, wait) = std::sync::mpsc::channel();
    let (store, relay) = (app.env.store.clone(), app.relay.clone());
    let request = serde_json::from_value(room_note("s1", "Racing")).unwrap();
    let saving = tokio::task::spawn_blocking(move || {
        store.write(|tx| {
            let written = pika::memory::save(tx, &relay, "a", request)?;
            checked.send(()).unwrap();
            // Long enough for the deletion below to reach the store's writer, which this transaction holds.
            std::thread::sleep(std::time::Duration::from_millis(200));
            Ok::<_, pika::memory::MemoryError>(written.note.id)
        })
    });
    tokio::task::spawn_blocking(move || wait.recv().unwrap()).await.unwrap();
    assert_eq!(app.delete_room("ops").await, StatusCode::NO_CONTENT);
    saving.await.unwrap().unwrap();
    assert_eq!(app.rows("room:ops"), [0; 4]);
    assert_eq!(app.count("SELECT COUNT(*) FROM memory_revisions"), 0);
}

/// Sessions that save without a pause while their room is deleted: none deadlocks, each saves until it is refused, and no
/// note is left. The room starts over for each round.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn saves_race_deletions_without_leaving_notes() {
    let app = App::with_ops().await;
    for round in 0..20 {
        let savers: Vec<_> = (0..4)
            .map(|n| {
                let (router, token) = (app.app.clone(), app.a.clone());
                let mut body = room_note("s1", &format!("r{round} n{n}"));
                tokio::spawn(async move {
                    loop {
                        let r = call(&router, Method::POST, "/api/agent/v1/memory/notes", Some(&token), Some(body.clone())).await;
                        if r.status != StatusCode::OK {
                            return (r.status, r.text());
                        }
                        let note = r.json()["note"].clone();
                        body = with(body, json!({ "id": note["id"], "expectedRevision": note["revision"] }));
                    }
                })
            })
            .collect();
        wait_until("a first save", || app.count("SELECT COUNT(*) FROM memory_notes") > 0).await;
        assert_eq!(app.delete_room("ops").await, StatusCode::NO_CONTENT);
        for saver in savers {
            let (status, text) = tokio::time::timeout(WAIT, saver).await.expect("a save never ended").unwrap();
            assert!(status == BAD && text.contains("is not a member of any room"), "{status} {text}");
        }
        assert_eq!(app.rows("room:ops"), [0; 4], "round {round}");
        app.room("ops", &["s1"]).await;
    }
    assert_eq!(app.count("SELECT COUNT(*) FROM memory_revisions"), 0);
}

/// Dreams consolidate the user and project scopes alone: a member session's lease is on its project, a commit can
/// neither save to a room nor forget its note, and its index leaves rooms out.
#[tokio::test]
async fn dreams_never_reach_a_room() {
    let app = App::with_ops().await;
    let note = app.written(&app.a, room_note("s1", "Owners")).await["note"].clone();
    let before = query(&app.env.store, "SELECT * FROM memory_notes WHERE scope_key = 'room:ops'");
    let r = app.dream("lease", json!({ "sessionId": "s1", "mode": "manual" })).await;
    assert_eq!(r.status, BAD, "a room is no lease scope: {}", r.text());
    let granted = app.dream("lease", json!({ "sessionId": "s1", "project": "widgets", "mode": "manual" })).await.json();
    assert_eq!(granted["lease"]["scope"]["key"], json!("local:widgets@a"));
    let commit = format!("{}/commit", granted["lease"]["id"].as_str().unwrap());
    let source = json!([{ "sessionId": "s1", "seq": 0 }]);
    let save = |scope: &str| json!({ "op": "save", "expectedRevision": 0, "scope": scope, "category": "project", "title": "T", "hook": "h", "sources": source });
    for change in [
        save("room"),
        with(save("project"), json!({ "id": note["id"], "expectedRevision": 1 })),
        json!({ "op": "forget", "id": note["id"], "expectedRevision": 1 }),
    ] {
        let r = app.dream(&commit, json!({ "dreamSessionId": "s1", "changes": [change] })).await;
        assert_eq!((r.status, &r.json()["error"]), (BAD, &json!("bad_request")), "{change}: {}", r.text());
    }
    let committed = app.dream(&commit, json!({ "sessions": ["s1"], "changes": [save("project")] })).await;
    assert_eq!(committed.status, StatusCode::OK, "{}", committed.text());
    assert!(!committed.json()["index"].as_str().unwrap().contains("Room memory"), "{}", committed.text());
    assert_eq!(query(&app.env.store, "SELECT * FROM memory_notes WHERE scope_key = 'room:ops'"), before);
    for table in ["memory_dream_leases", "memory_dream_batches", "memory_checkpoints"] {
        assert_eq!(app.count(&format!("SELECT COUNT(*) FROM {table} WHERE scope_key LIKE 'room:%'")), 0, "{table}");
    }
}
