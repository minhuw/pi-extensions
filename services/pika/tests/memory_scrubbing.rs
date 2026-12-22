//! Agent memory that reaches sessions outside a `pika-memory` entry and the memory tools' own calls (spec "Scrubbing"
//! under "Memory"): the memory section of the system prompt, which Pi records as a system message and again in each
//! compaction's `systemMessage`, and memory tools called by another tool, as a codemode script calls them, which Pi
//! records on that tool's result as `nestedCalls`. The public and agent namespaces omit it, search never indexes it,
//! the owner sees everything, and an upgraded database is repaired once.

mod common;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use common::*;
use pika::config::{AuthMode, ServerConfig};
use pika::http::{AppState, router};
use serde_json::{Value, json};

const ID: &str = "6b0c3a20-6d1e-4f3a-8b9c-2e3f4a5b6c7d";
/// Text that appears only in memory: the pinned index, the system prompt's memory section, a nested `memory_save`'s
/// title and body, and what the script read back.
const INDEX_MARK: &str = "quokkaindex";
const SECTION_MARK: &str = "quokkasection";
const TITLE_MARK: &str = "quokkanestedtitle";
const BODY_MARK: &str = "quokkanestedbody";
const READBACK_MARK: &str = "quokkareadback";
const MARKS: [&str; 5] = [INDEX_MARK, SECTION_MARK, TITLE_MARK, BODY_MARK, READBACK_MARK];
/// In a codemode script that mentions `memory_read` but calls only `read`: not memory.
const PLAIN_MARK: &str = "quokkaplain";

/// The `memory` section as the pika extension pins it.
fn section() -> String {
    format!("Saved notes from earlier sessions.\n\n# User memory\n## feedback\n- Tabs — {SECTION_MARK} [0123456789ab]\n")
}

fn memory_script() -> String {
    format!("const note = await tools.memory_save({{ title: '{TITLE_MARK}', hook: 'h', body: '{BODY_MARK}', expectedRevision: 0 }});\nreturn note")
}

fn message(id: &str, parent: &str, at: &str, message: Value) -> String {
    json!({ "type": "message", "id": id, "parentId": parent, "timestamp": at, "message": message }).to_string()
}

/// A session in project `widgets`: a pinned index, the system message with its memory section, a prompt, an
/// assistant message with a codemode call that saves a note (seq 4, part 1), a `read` call, and a codemode call that
/// only mentions a memory tool, their results (seqs 5 to 7), and a compaction that repeats the system message.
fn session() -> Vec<String> {
    vec![
        json!({ "type": "session", "version": 3, "id": ID, "timestamp": "2026-10-20T09:00:00.000Z", "cwd": "/home/me/code/widgets" })
            .to_string(),
        json!({ "type": "custom", "id": "m0", "parentId": null, "timestamp": "2026-10-20T09:00:00.500Z", "customType": "pika-memory",
                "data": { "index": format!("# User memory\n- Tabs — {INDEX_MARK} [0123456789ab]\n") } })
        .to_string(),
        message("s1", "m0", "2026-10-20T09:00:00.700Z", json!({ "role": "system", "content": "", "timestamp": 1792486800700_i64,
            "sections": { "preamble": "You are pi.", "memory": section() } })),
        message("m1", "s1", "2026-10-20T09:00:01.000Z", json!({ "role": "user", "content": "Fix the wombat parser", "timestamp": 1792486801000_i64 })),
        message("m2", "m1", "2026-10-20T09:00:02.000Z", json!({ "role": "assistant", "api": "openai-responses", "provider": "openai",
            "model": "gpt-5", "stopReason": "toolUse", "timestamp": 1792486802000_i64,
            "usage": { "input": 100, "output": 20, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 120, "cost": { "total": 0.002 } },
            "content": [
                { "type": "text", "text": "Saving a note, then reading the wombat parser." },
                { "type": "toolCall", "id": "call_cm", "name": "codemode", "arguments": { "code": memory_script() } },
                { "type": "toolCall", "id": "call_read", "name": "read", "arguments": { "path": "src/wombat.rs" } },
                { "type": "toolCall", "id": "call_plain", "name": "codemode",
                  "arguments": { "code": format!("// {PLAIN_MARK}: memory_read is not needed here\nreturn await tools.read({{ path: 'src/plain.rs' }})") } },
            ] })),
        message("m3", "m2", "2026-10-20T09:00:03.000Z", json!({ "role": "toolResult", "toolCallId": "call_cm", "toolName": "codemode",
            "isError": false, "timestamp": 1792486803000_i64, "content": [{ "type": "text", "text": format!("Saved: {READBACK_MARK}") }],
            "details": { "output": READBACK_MARK },
            "nestedCalls": { "calls": [
                { "id": "call_cm/1", "name": "memory_save", "status": "error", "durationMs": 12, "error": format!("conflict on {TITLE_MARK}"),
                  "arguments": { "title": TITLE_MARK, "hook": "h", "body": BODY_MARK, "expectedRevision": 0 } },
                { "id": "call_cm/2", "name": "read", "status": "ok", "durationMs": 3, "arguments": { "path": "src/nested.rs" } },
            ], "complete": true } })),
        message("m4", "m3", "2026-10-20T09:00:04.000Z", json!({ "role": "toolResult", "toolCallId": "call_read", "toolName": "read",
            "isError": false, "timestamp": 1792486804000_i64, "content": [{ "type": "text", "text": "fn wombat() {}" }] })),
        message("m5", "m4", "2026-10-20T09:00:05.000Z", json!({ "role": "toolResult", "toolCallId": "call_plain", "toolName": "codemode",
            "isError": false, "timestamp": 1792486805000_i64, "content": [{ "type": "text", "text": "plain wombat output" }],
            "nestedCalls": { "calls": [{ "id": "call_plain/1", "name": "read", "status": "ok", "arguments": { "path": "src/plain.rs" } }],
                             "complete": true } })),
        json!({ "type": "compaction", "id": "c1", "parentId": "m5", "timestamp": "2026-10-20T09:00:06.000Z", "summary": "Wombat work so far.",
                "firstKeptEntryId": "m5", "tokensBefore": 1000,
                "systemMessage": { "role": "system", "content": "", "timestamp": 1792486806000_i64,
                                   "sections": { "preamble": "You are pi.", "memory": section() } } })
        .to_string(),
    ]
}

struct App {
    env: Env,
    app: Router,
    /// A device's token for the agent namespace.
    token: String,
}

impl App {
    fn new() -> App {
        let env = env();
        let token = device(&env.store, "a");
        let mut config = ServerConfig::new(env.dir.path().join("data"));
        config.auth = AuthMode::None;
        let app = router(AppState::new(env.store.clone(), config).unwrap());
        App { env, app, token }
    }

    /// `env` with its store reopened, as an upgraded server opens it.
    fn reopen(env: Env, token: String) -> App {
        let data = env.dir.path().join("data");
        drop(env.store);
        let store = pika::store::Store::open(&data).unwrap();
        let env = Env { dir: env.dir, store };
        let mut config = ServerConfig::new(data);
        config.auth = AuthMode::None;
        let app = router(AppState::new(env.store.clone(), config).unwrap());
        App { env, app, token }
    }

    async fn publish(&self) {
        let request = Request::builder()
            .method(Method::PATCH)
            .uri("/api/v1/settings/publishing")
            .header("content-type", "application/json")
            .body(Body::from(json!({ "project": "widgets", "published": true }).to_string()))
            .unwrap();
        let reply = send(&self.app, request).await;
        assert_eq!(reply.status, StatusCode::OK);
    }

    /// `GET /api/{namespace}/{path}` (`v1`, `public/v1`, or `agent/v1` with the device's token), which must succeed.
    async fn read_in(&self, namespace: &str, path: &str) -> String {
        let mut request = Request::builder().method(Method::GET).uri(format!("/api/{namespace}/{path}"));
        if namespace == "agent/v1" {
            request = request.header("authorization", format!("Bearer {}", self.token));
        }
        let reply = send(&self.app, request.body(Body::empty()).unwrap()).await;
        let text = reply.text();
        assert_eq!(reply.status, StatusCode::OK, "{namespace} {path}: {text}");
        text
    }

    async fn get_bytes(&self, uri: &str) -> (StatusCode, Vec<u8>) {
        let request = Request::builder().method(Method::GET).uri(uri).body(Body::empty()).unwrap();
        let reply = send(&self.app, request).await;
        (reply.status, reply.body)
    }

    async fn json_in(&self, namespace: &str, path: &str) -> Value {
        serde_json::from_str(&self.read_in(namespace, path).await).unwrap()
    }

    /// Each search hit for `q` in a namespace, in both groupings.
    async fn hits_in(&self, namespace: &str, q: &str) -> Vec<Value> {
        let mut hits = Vec::new();
        for group in ["entry", "session"] {
            let found = self.json_in(namespace, &format!("search?q={q}&group={group}")).await;
            hits.extend(found["items"].as_array().unwrap().iter().cloned());
        }
        hits
    }
}

fn tool<'a>(trace: &'a Value, call_id: &str) -> &'a Value {
    trace["records"].as_array().unwrap().iter().find(|r| r["kind"] == "tool" && r["callId"] == call_id).unwrap()
}

/// What the public and agent namespaces show of the session, and that the owner's show everything.
async fn assert_omitted(app: &App) {
    let entries = format!("sessions/{ID}/entries");
    let trace = format!("sessions/{ID}/trace");
    let owner = app.read_in("v1", &entries).await;
    assert!(MARKS.iter().all(|mark| owner.contains(mark)), "{owner}");
    let owner_trace = app.json_in("v1", &trace).await;
    assert!(tool(&owner_trace, "call_cm")["summary"].as_str().unwrap().contains(TITLE_MARK), "{owner_trace}");
    for seq in 0..9 {
        let line = app.read_in("v1", &format!("{entries}/{seq}/raw")).await;
        assert_eq!(line, session()[seq], "the owner's raw line {seq}");
    }

    for namespace in ["public/v1", "agent/v1"] {
        let text = app.read_in(namespace, &entries).await;
        assert!(MARKS.iter().all(|mark| !text.contains(mark)), "{namespace}: {text}");
        let items: Value = serde_json::from_str(&text).unwrap();
        let raw = |seq: usize| items["items"][seq]["raw"].clone();
        assert_eq!(raw(1)["data"], json!({ "omitted": "memory" }), "{namespace}");
        // The system message keeps its other sections.
        assert_eq!(
            raw(2)["message"],
            json!({ "role": "system", "content": "", "timestamp": 1792486800700_i64,
                    "sections": { "preamble": "You are pi.", "memory": { "omitted": "memory" } } }),
            "{namespace}"
        );
        // The codemode call that saved a note is a memory call; the one that only names a memory tool is not.
        let content = raw(4)["message"]["content"].clone();
        assert_eq!(content[0]["text"], "Saving a note, then reading the wombat parser.", "{namespace}");
        assert_eq!(
            content[1],
            json!({ "type": "toolCall", "id": "call_cm", "name": "codemode", "arguments": { "omitted": "memory" } }),
            "{namespace}"
        );
        assert_eq!(content[2], json!({ "type": "toolCall", "id": "call_read", "name": "read", "arguments": { "path": "src/wombat.rs" } }));
        assert!(content[3]["arguments"]["code"].as_str().unwrap().contains(PLAIN_MARK), "{namespace}: {content}");
        // Its result is a memory result, whose nested memory call keeps no arguments and no error.
        let result = raw(5)["message"].clone();
        assert_eq!((&result["toolCallId"], &result["toolName"]), (&json!("call_cm"), &json!("codemode")), "{namespace}");
        assert_eq!(result["content"], json!([{ "type": "text", "text": "[memory tool result omitted]" }]), "{namespace}");
        assert_eq!(result["details"], json!({ "omitted": "memory" }), "{namespace}");
        assert_eq!(
            result["nestedCalls"],
            json!({ "calls": [
                { "id": "call_cm/1", "name": "memory_save", "status": "error", "durationMs": 12, "arguments": { "omitted": "memory" } },
                { "id": "call_cm/2", "name": "read", "status": "ok", "durationMs": 3, "arguments": { "path": "src/nested.rs" } },
            ], "complete": true }),
            "{namespace}"
        );
        assert_eq!(raw(7)["message"]["content"][0]["text"], "plain wombat output", "{namespace}");
        assert_eq!(raw(8)["summary"], "Wombat work so far.", "{namespace}");
        assert_eq!(
            raw(8)["systemMessage"]["sections"],
            json!({ "preamble": "You are pi.", "memory": { "omitted": "memory" } }),
            "{namespace}"
        );

        let text = app.read_in(namespace, &trace).await;
        assert!(MARKS.iter().all(|mark| !text.contains(mark)), "{namespace}: {text}");
        let scrubbed: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(scrubbed["records"].as_array().unwrap().len(), owner_trace["records"].as_array().unwrap().len());
        let memory = tool(&scrubbed, "call_cm");
        assert_eq!((&memory["name"], &memory["summary"], &memory["resultSeq"]), (&json!("codemode"), &json!(""), &json!(5)), "{namespace}");
        assert_eq!(tool(&scrubbed, "call_read")["summary"], "src/wombat.rs", "{namespace}");
        assert!(tool(&scrubbed, "call_plain")["summary"].as_str().unwrap().contains(PLAIN_MARK), "{namespace}: {text}");
    }
    // The public namespace's raw lines omit it too, each one with the context of its session.
    for seq in 0..9 {
        let line = app.read_in("public/v1", &format!("{entries}/{seq}/raw")).await;
        assert!(MARKS.iter().all(|mark| !line.contains(mark)), "{seq}: {line}");
        let line: Value = serde_json::from_str(&line).unwrap();
        if seq == 4 {
            assert_eq!(line["message"]["content"][1]["arguments"], json!({ "omitted": "memory" }));
        }
    }

    for namespace in ["v1", "public/v1", "agent/v1"] {
        for mark in MARKS {
            assert_eq!(app.hits_in(namespace, mark).await, Vec::<Value>::new(), "{namespace} {mark}");
        }
        let kinds = |hits: Vec<Value>| hits.iter().filter_map(|h| h["kind"].as_str().map(str::to_owned)).collect::<Vec<_>>();
        let wombat = kinds(app.hits_in(namespace, "wombat").await);
        for kind in ["user", "assistant", "tool-call", "tool-result"] {
            assert!(wombat.iter().any(|k| k == kind), "{namespace} {kind}: {wombat:?}");
        }
        assert!(kinds(app.hits_in(namespace, PLAIN_MARK).await).iter().any(|k| k == "tool-call"), "{namespace}");
    }
}

/// The text documents of the session, by seq and kind.
fn documents(store: &pika::store::Store) -> Vec<(i64, String)> {
    query(store, &format!("SELECT d.seq, d.kind FROM search_docs d JOIN sessions s USING (sid) WHERE s.id = '{ID}' ORDER BY d.seq, d.id"))
        .into_iter()
        .map(|r| (r["seq"].as_i64().unwrap(), r["kind"].as_str().unwrap().to_owned()))
        .collect()
}

fn expected_documents() -> Vec<(i64, String)> {
    // The prompt; the assistant's text, `read` call, and plain codemode call; and those two calls' results.
    [(3, "user"), (4, "assistant"), (4, "tool-call"), (4, "tool-call"), (6, "tool-result"), (7, "tool-result")]
        .into_iter()
        .map(|(seq, kind)| (seq, kind.to_owned()))
        .collect()
}

/// S1, S2: the memory section of system messages and compactions, and memory tools called by a codemode script, are
/// omitted from public and agent entries, raw lines, and traces, and never indexed, however the session's lines are
/// batched and after a reindex; the owner sees everything.
#[tokio::test]
async fn memory_in_system_messages_and_nested_calls_is_omitted_and_never_indexed() {
    let mut derived = None;
    for chunk in [1, 2, 9] {
        let app = App::new();
        upload(&app.env.store, &format!("session:{ID}"), "session", &session(), chunk);
        app.publish().await;
        assert_omitted(&app).await;
        assert_eq!(documents(&app.env.store), expected_documents(), "batches of {chunk}");
        let dump = dump_derived(&app.env.store);
        pika::reindex::reindex(&app.env.store).unwrap();
        assert_eq!(dump_derived(&app.env.store), dump, "reindexed, batches of {chunk}");
        assert_omitted(&app).await;
        if let Some(derived) = &derived {
            assert_eq!(&dump, derived, "batches of {chunk}");
        }
        derived = Some(dump);
    }
}

/// A database derived by a pika that indexed nested memory calls and their results, and left their entries unmarked, is
/// repaired once when it is opened: it then holds what deriving it now gives, and reads and search omit the memory.
#[tokio::test]
async fn opening_a_database_repairs_nested_memory_calls_once() {
    let app = App::new();
    upload(&app.env.store, &format!("session:{ID}"), "session", &session(), 9);
    app.publish().await;
    let expected = dump_derived(&app.env.store);
    // What an older pika derived: the codemode call's document (part 1 of seq 4) and its result's, and no mark.
    app.env.store.write(|tx| {
        let sid: i64 = tx.query_row("SELECT sid FROM sessions WHERE id = ?1", [ID], |r| r.get(0))?;
        let at = |seq: i64| -> rusqlite::Result<i64> {
            tx.query_row("SELECT ts FROM entries WHERE sid = ?1 AND seq = ?2", [sid, seq], |r| r.get(0))
        };
        use pika::derive::search::{Kind, index};
        index(tx, sid, 4, 1, at(4)?, Kind::ToolCall, &format!("codemode\ncode: {}", memory_script()))?;
        index(tx, sid, 5, 0, at(5)?, Kind::ToolResult, &format!("Saved: {READBACK_MARK}"))?;
        tx.execute("UPDATE entries SET custom_type = NULL WHERE custom_type = 'pika-memory-calls'", [])?;
        tx.execute("DELETE FROM settings WHERE key = 'memory_calls_repaired'", [])?;
        Ok::<_, anyhow::Error>(())
    }).unwrap();
    assert!(!app.hits_in("public/v1", READBACK_MARK).await.is_empty(), "the leak this repairs");
    assert!(!app.hits_in("agent/v1", TITLE_MARK).await.is_empty(), "the leak this repairs");
    let text = app.read_in("public/v1", &format!("sessions/{ID}/entries")).await;
    assert!(text.contains(TITLE_MARK), "the leak this repairs: {text}");

    let App { env, app: router, token } = app;
    drop(router);
    let app = App::reopen(env, token);
    assert_eq!(dump_derived(&app.env.store), expected);
    assert_eq!(app.env.store.setting("memory_calls_repaired").unwrap(), Some(vec![1]));
    assert_eq!(app.env.store.setting("needs_reindex").unwrap(), None);
    assert_omitted(&app).await;

    // Once: a later open repairs nothing, even a mark removed since.
    app.env.store.write(|tx| tx.execute("UPDATE entries SET custom_type = NULL WHERE custom_type = 'pika-memory-calls'", [])).unwrap();
    let App { env, app: router, token } = app;
    drop(router);
    let app = App::reopen(env, token);
    assert_eq!(one(&app.env.store, "SELECT COUNT(*) AS n FROM entries WHERE custom_type = 'pika-memory-calls'")["n"], json!(0));
}

const MEM_IMG_A_B64: &str = "TUVNQQ=="; // "MEMA"
const MEM_IMG_A_BYTES: &[u8] = b"MEMA";
const MEM_IMG_B_B64: &str = "TUVNQg=="; // "MEMB"
const MEM_IMG_B_BYTES: &[u8] = b"MEMB";
const MEM_IMG_C_B64: &str = "TUVNQw=="; // "MEMC"
const MEM_IMG_C_BYTES: &[u8] = b"MEMC";
const PUB_IMG_B64: &str = "UFVCQQ=="; // "PUBA"
const PUB_IMG_BYTES: &[u8] = b"PUBA";

fn img(b64: &str) -> Value {
    json!({ "type": "image", "data": b64, "mimeType": "image/png" })
}

/// Public image endpoints omit memory images (in `pika-memory` custom entries, direct memory tool results, and
/// nested memory tool results) with 404 while leaving owner `/api/v1/` unchanged.
#[tokio::test]
async fn public_image_omits_memory_images() {
    let app = App::new();
    let lines = vec![
        json!({ "type": "session", "version": 3, "id": ID, "timestamp": "2026-10-20T09:00:00.000Z", "cwd": "/home/me/code/widgets" })
            .to_string(),
        // seq 1: pika-memory custom entry containing an image block
        json!({ "type": "custom", "id": "m0", "parentId": null, "timestamp": "2026-10-20T09:00:00.500Z", "customType": "pika-memory",
                "data": { "index": "notes", "preview": img(MEM_IMG_A_B64) } })
            .to_string(),
        // seq 2: assistant calling memory_read and codemode (which nests memory_save)
        message("m1", "m0", "2026-10-20T09:00:01.000Z", json!({ "role": "assistant", "api": "openai-responses", "provider": "openai",
            "model": "gpt-5", "stopReason": "toolUse", "timestamp": 1792486801000_i64,
            "content": [
                { "type": "toolCall", "id": "call_mem", "name": "memory_read", "arguments": { "id": "0123456789ab" } },
                { "type": "toolCall", "id": "call_cm_only", "name": "codemode", "arguments": { "code": memory_script() } },
            ] })),
        // seq 3: direct memory tool result with image block in content
        message("m2", "m1", "2026-10-20T09:00:02.000Z", json!({ "role": "toolResult", "toolCallId": "call_mem", "toolName": "memory_read",
            "isError": false, "timestamp": 1792486802000_i64,
            "content": [{ "type": "text", "text": "note" }, img(MEM_IMG_B_B64)] })),
        // seq 4: nested memory tool result with images in content and nested memory call
        message("m3", "m2", "2026-10-20T09:00:03.000Z", json!({ "role": "toolResult", "toolCallId": "call_cm_only", "toolName": "codemode",
            "isError": false, "timestamp": 1792486803000_i64,
            "content": [img(MEM_IMG_A_B64)],
            "nestedCalls": { "calls": [
                { "id": "call_cm_only/1", "name": "memory_save", "status": "ok", "durationMs": 5,
                  "arguments": { "title": TITLE_MARK, "attachment": img(MEM_IMG_C_B64) } }
            ], "complete": true } })),
    ];
    upload(&app.env.store, &format!("session:{ID}"), "session", &lines, 5);
    app.publish().await;

    for (seq, expected) in [
        (1, vec![MEM_IMG_A_BYTES]),
        (3, vec![MEM_IMG_B_BYTES]),
        (4, vec![MEM_IMG_A_BYTES, MEM_IMG_C_BYTES]),
    ] {
        for (idx, bytes) in expected.iter().enumerate() {
            let (status, _) = app.get_bytes(&format!("/api/public/v1/sessions/{ID}/entries/{seq}/image/{idx}")).await;
            assert_eq!(status, StatusCode::NOT_FOUND, "public seq {seq} image {idx} should be 404");

            let (status, body) = app.get_bytes(&format!("/api/v1/sessions/{ID}/entries/{seq}/image/{idx}")).await;
            assert_eq!(status, StatusCode::OK, "owner seq {seq} image {idx} should be 200");
            assert_eq!(body, *bytes, "owner seq {seq} image {idx} bytes");
        }
    }
}

/// When an entry has omitted memory images before a non-memory image (in assistant tool call arguments or in a
/// nested-memory toolResult's non-memory nested call), public `/image/0` serves the non-memory image matching the
/// rewritten URL in `/api/public/v1/.../entries`, while owner `/api/v1/` keeps pre-omission indices.
#[tokio::test]
async fn public_image_preserves_post_omission_indices() {
    let app = App::new();
    let lines = vec![
        json!({ "type": "session", "version": 3, "id": ID, "timestamp": "2026-10-20T09:00:00.000Z", "cwd": "/home/me/code/widgets" })
            .to_string(),
        // seq 1: assistant message with memory_save image, memory-calling codemode image, then non-memory read image
        message("m1", "s0", "2026-10-20T09:00:01.000Z", json!({ "role": "assistant", "api": "openai-responses", "provider": "openai",
            "model": "gpt-5", "stopReason": "toolUse", "timestamp": 1792486801000_i64,
            "content": [
                { "type": "toolCall", "id": "call_mem_arg", "name": "memory_save", "arguments": { "title": TITLE_MARK, "img": img(MEM_IMG_A_B64) } },
                { "type": "toolCall", "id": "call_cm_mix", "name": "codemode", "arguments": { "code": memory_script(), "img": img(MEM_IMG_B_B64) } },
                { "type": "toolCall", "id": "call_plain_read", "name": "read", "arguments": { "path": "src/wombat.rs", "img": img(PUB_IMG_B64) } },
            ] })),
        // seq 2: codemode toolResult with omitted memory images in content, details, and memory_save nestedCall,
        // followed by a preserved non-memory nestedCall image
        message("m2", "m1", "2026-10-20T09:00:02.000Z", json!({ "role": "toolResult", "toolCallId": "call_cm_mix", "toolName": "codemode",
            "isError": false, "timestamp": 1792486802000_i64,
            "content": [img(MEM_IMG_A_B64)],
            "details": { "preview": img(MEM_IMG_B_B64) },
            "nestedCalls": { "calls": [
                { "id": "call_cm_mix/1", "name": "memory_save", "status": "ok", "durationMs": 5,
                  "arguments": { "title": TITLE_MARK, "img": img(MEM_IMG_C_B64) } },
                { "id": "call_cm_mix/2", "name": "read", "status": "ok", "durationMs": 3,
                  "arguments": { "path": "src/nested.rs", "img": img(PUB_IMG_B64) } },
            ], "complete": true } })),
    ];
    upload(&app.env.store, &format!("session:{ID}"), "session", &lines, 3);
    app.publish().await;

    let public_entries = app.json_in("public/v1", &format!("sessions/{ID}/entries")).await;

    // seq 1: assistant entry — public rewrites the surviving non-memory image to index 0
    let seq1_src = public_entries["items"][1]["raw"]["message"]["content"][2]["arguments"]["img"]["src"]
        .as_str()
        .expect("public entries seq 1 non-memory image should have src");
    assert_eq!(seq1_src, format!("/api/public/v1/sessions/{ID}/entries/1/image/0"));
    let (status, body) = app.get_bytes(seq1_src).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, PUB_IMG_BYTES);
    for omitted_idx in [1, 2] {
        let (status, _) = app.get_bytes(&format!("/api/public/v1/sessions/{ID}/entries/1/image/{omitted_idx}")).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }
    // Owner still sees all three images at their original indices
    for (idx, expected) in [MEM_IMG_A_BYTES, MEM_IMG_B_BYTES, PUB_IMG_BYTES].into_iter().enumerate() {
        let (status, body) = app.get_bytes(&format!("/api/v1/sessions/{ID}/entries/1/image/{idx}")).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, expected);
    }

    // seq 2: nested-memory toolResult — public rewrites the surviving non-memory nested call image to index 0
    let seq2_src = public_entries["items"][2]["raw"]["message"]["nestedCalls"]["calls"][1]["arguments"]["img"]["src"]
        .as_str()
        .expect("public entries seq 2 non-memory nested call image should have src");
    assert_eq!(seq2_src, format!("/api/public/v1/sessions/{ID}/entries/2/image/0"));
    let (status, body) = app.get_bytes(seq2_src).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, PUB_IMG_BYTES);
    for omitted_idx in [1, 2, 3] {
        let (status, _) = app.get_bytes(&format!("/api/public/v1/sessions/{ID}/entries/2/image/{omitted_idx}")).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }
    // Owner still sees all four images at their original indices (content, details, nested memory_save, nested read)
    for (idx, expected) in [MEM_IMG_A_BYTES, MEM_IMG_B_BYTES, MEM_IMG_C_BYTES, PUB_IMG_BYTES].into_iter().enumerate() {
        let (status, body) = app.get_bytes(&format!("/api/v1/sessions/{ID}/entries/2/image/{idx}")).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, expected);
    }
}

const ROOM_ID: &str = "0d5e7c11-2b3a-4c5d-8e6f-7a8b9c0d1e2f";
/// Text that appears only in room memory: a string `content`, a text block's, `details`, and one sent as displayed.
const ROOM_MARKS: [&str; 4] = ["quokkaroomstring", "quokkaroomblock", "quokkaroomdetails", "quokkaroomshown"];

/// A session in project `widgets` whose rooms' memory comes before its first prompt (seq 1), between its turns (seq 4),
/// and, as the extension never sends it, displayed (seq 5). Another extension's hidden message (seq 6) is not memory.
fn room_session() -> Vec<String> {
    let custom = |id: &str, custom_type: &str, at: &str, display: bool, content: Value, details: Value| {
        json!({ "type": "custom_message", "id": id, "parentId": null, "timestamp": at, "customType": custom_type,
                "display": display, "content": content, "details": details }).to_string()
    };
    let rooms = |id, at, display, content| custom(id, "pika-room-memory", at, display, content, json!({ "full": { "ops": { ROOM_MARKS[2]: 1 } } }));
    vec![
        json!({ "type": "session", "version": 3, "id": ROOM_ID, "timestamp": "2026-10-20T09:00:00.000Z", "cwd": "/home/me/code/widgets" })
            .to_string(),
        rooms("r1", "2026-10-20T09:00:01.000Z", false, json!(format!("# Room memory: ops\n- Owners — {} [0123456789ab]\n", ROOM_MARKS[0]))),
        message("u1", "r1", "2026-10-20T09:00:02.000Z", json!({ "role": "user", "content": "Fix the wombat parser", "timestamp": 1792486802000_i64 })),
        message("a1", "u1", "2026-10-20T09:00:03.000Z", json!({ "role": "assistant", "api": "openai-responses", "provider": "openai",
            "model": "gpt-5", "stopReason": "stop", "timestamp": 1792486803000_i64, "content": [{ "type": "text", "text": "Fixed the wombat parser." }] })),
        rooms("r2", "2026-10-20T09:00:04.000Z", false, json!([{ "type": "text", "text": ROOM_MARKS[1] }, img(MEM_IMG_A_B64)])),
        rooms("r3", "2026-10-20T09:00:05.000Z", true, json!(ROOM_MARKS[3])),
        custom("n1", "subagent-notice", "2026-10-20T09:00:06.000Z", false, json!("The wombat agent is done."), json!({ "id": 1 })),
    ]
}

/// Room memory reaches a session as a hidden `pika-room-memory` message, which is the owner's alone: the public and
/// agent namespaces omit its content, in blocks or not, and its details, no turn, trace, or title shows it, and search
/// never indexes it, before and after a reindex. Other extensions' messages stay.
#[tokio::test]
async fn room_memory_messages_are_the_owners_alone_and_never_indexed() {
    let app = App::new();
    upload(&app.env.store, &format!("session:{ROOM_ID}"), "session", &room_session(), 2);
    app.publish().await;
    let entries = format!("sessions/{ROOM_ID}/entries");
    let derived = dump_derived(&app.env.store);
    for reindexed in [false, true] {
        if reindexed {
            pika::reindex::reindex(&app.env.store).unwrap();
            assert_eq!(dump_derived(&app.env.store), derived);
        }
        let owner = app.read_in("v1", &entries).await;
        assert!(ROOM_MARKS.iter().all(|mark| owner.contains(mark)), "{owner}");
        for (seq, line) in room_session().iter().enumerate() {
            assert_eq!(&app.read_in("v1", &format!("{entries}/{seq}/raw")).await, line);
        }
        for namespace in ["public/v1", "agent/v1"] {
            let items = app.json_in(namespace, &entries).await;
            for seq in [1, 4, 5] {
                let raw = &items["items"][seq]["raw"];
                assert_eq!(
                    (&raw["customType"], &raw["content"], &raw["details"]),
                    (&json!("pika-room-memory"), &json!("[memory omitted]"), &json!({ "omitted": "memory" })),
                    "{namespace} {seq}"
                );
            }
            let notice = &items["items"][6]["raw"];
            assert_eq!((&notice["content"], &notice["details"]), (&json!("The wombat agent is done."), &json!({ "id": 1 })), "{namespace}");
        }
        for (seq, line) in room_session().iter().enumerate() {
            let raw: Value = serde_json::from_str(&app.read_in("public/v1", &format!("{entries}/{seq}/raw")).await).unwrap();
            if [1, 4, 5].contains(&seq) {
                assert_eq!((&raw["content"], &raw["details"]), (&json!("[memory omitted]"), &json!({ "omitted": "memory" })), "{seq}");
            } else {
                assert_eq!(raw, serde_json::from_str::<Value>(line).unwrap(), "{seq}");
            }
        }
        // Its images go with its content.
        assert_eq!(app.get_bytes(&format!("/api/public/v1/{entries}/4/image/0")).await.0, StatusCode::NOT_FOUND);
        assert_eq!(app.get_bytes(&format!("/api/v1/{entries}/4/image/0")).await, (StatusCode::OK, MEM_IMG_A_BYTES.to_vec()));

        for namespace in ["v1", "public/v1", "agent/v1"] {
            for path in ["", "/turns", "/trace", "/tree"] {
                let text = app.read_in(namespace, &format!("sessions/{ROOM_ID}{path}")).await;
                assert!(ROOM_MARKS.iter().all(|mark| !text.contains(mark)), "{namespace}{path}: {text}");
            }
            let turns = app.json_in(namespace, &format!("sessions/{ROOM_ID}/turns")).await;
            let prompts: Vec<&Value> = turns["items"].as_array().unwrap().iter().map(|t| &t["userText"]).collect();
            assert_eq!(prompts, ["Fix the wombat parser"], "{namespace}");
            assert_eq!(app.json_in(namespace, &format!("sessions/{ROOM_ID}")).await["title"], "Fix the wombat parser", "{namespace}");
            for mark in ROOM_MARKS {
                assert_eq!(app.hits_in(namespace, mark).await, Vec::<Value>::new(), "{namespace} {mark}");
            }
            assert!(!app.hits_in(namespace, "wombat").await.is_empty(), "{namespace}");
        }
    }
}
