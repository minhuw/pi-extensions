//! Scrubbing of what the public session routes return (see `crate::redact`). Each response is scrubbed in one scope,
//! so a credential found anywhere in it is replaced wherever else it appears in it. Only session text is scrubbed:
//! titles, prompts, replies, tool summaries, entries' lines. Ids, seqs, offsets, counts, costs, times, models, cwds,
//! projects and pika's other own fields are left as they are, and the secret-name rule applies only inside session
//! content, so pika's own `tokens` and `firstToken` keep their values.
//!
//! Titles and turns' prompts and replies are read as derive stored them, cut, so a credential across the cut may be
//! left without its end; they are scrubbed as cut text (`Scope::cut_text`) when they are as long as derive keeps.

use std::collections::HashSet;

use serde_json::{Map, Value, json};

use super::Page;
use super::entries::Entry;
use super::herder::{RunDetail, RunSummary};
use super::sessions::{SessionDetail, SessionSummary, SessionTree, Turn, Updates};
use super::trace::{Record, Trace};
use crate::derive::{ARENA_READY_TYPE, ARENA_TYPE, PrivateTool, TITLE_CHARS, USER_TEXT_CHARS};
use crate::memory;
use crate::redact::{Scope, scrub_content, scrub_text};
use crate::util::parse_json_lenient;

/// A summary's title, and its `link` (the whole `pi-extensions.session-link` entry, with a subagent's description and
/// its spawner's data) as session content. The public namespace drops the link before this.
fn summary<'a>(scope: &mut Scope<'a>, summary: &'a mut SessionSummary) {
    scope.cut_text(&mut summary.title, TITLE_CHARS);
    if let Some(link) = &mut summary.link {
        scope.content(link);
    }
}

fn turn<'a>(scope: &mut Scope<'a>, turn: &'a mut Turn) {
    scope.cut_text(&mut turn.user_text, USER_TEXT_CHARS);
    scope.text(&mut turn.final_text);
    if let Some(spokesman) = &mut turn.spokesman {
        scope.text(&mut spokesman.original_text);
        scope.text(&mut spokesman.rewritten_text);
    }
}

fn text<'a>(scope: &mut Scope<'a>, text: &'a mut Option<String>) {
    if let Some(text) = text {
        scope.text(text);
    }
}

pub fn sessions(page: &mut Page<SessionSummary>) {
    let mut scope = Scope::new();
    page.items.iter_mut().for_each(|s| summary(&mut scope, s));
    scope.finish();
}

pub fn detail(detail: &mut SessionDetail) {
    let mut scope = Scope::new();
    summary(&mut scope, &mut detail.summary);
    detail.children.iter_mut().for_each(|child| summary(&mut scope, &mut child.summary));
    scope.finish();
}

pub fn tree(tree: &mut SessionTree) {
    let mut scope = Scope::new();
    tree.nodes.iter_mut().for_each(|node| summary(&mut scope, &mut node.summary));
    scope.finish();
}

pub fn turns(page: &mut Page<Turn>) {
    let mut scope = Scope::new();
    page.items.iter_mut().for_each(|t| turn(&mut scope, t));
    scope.finish();
}

pub fn updates(updates: &mut Updates) {
    let mut scope = Scope::new();
    if let Some(session) = &mut updates.session {
        summary(&mut scope, session);
    }
    updates.turns.iter_mut().flatten().for_each(|t| turn(&mut scope, t));
    scope.finish();
}

/// Scrubs a trace's original text and structured arguments together, then formats and cuts its summaries. Each
/// string is scanned once; the formatted summaries are made only from the already scrubbed arguments.
pub fn trace(trace: &mut Trace) {
    let mut scope = Scope::new();
    for t in &mut trace.turns {
        scope.cut_text(&mut t.user_text, USER_TEXT_CHARS);
    }
    for record in &mut trace.records {
        match record {
            Record::Llm(record) => {
                text(&mut scope, &mut record.text);
                text(&mut scope, &mut record.error);
            }
            Record::Tool(record) => {
                if let Some(args) = &mut record.arguments {
                    scope.content(args);
                }
            }
            Record::Compaction(_) | Record::BranchSummary(_) => {}
        }
    }
    for child in &mut trace.children {
        text(&mut scope, &mut child.description);
        scope.cut_text(&mut child.title, TITLE_CHARS);
    }
    scope.finish();
    super::trace::finish_public(trace);
}

pub fn runs(page: &mut Page<RunSummary>) {
    let mut scope = Scope::new();
    page.items.iter_mut().for_each(|run| scope.text(&mut run.title));
    scope.finish();
}

/// A run's title, goal, plan, and steps' names as text. Journal events are Herder's own records, so their strings
/// are scrubbed whatever their field is called (a step's `key` stays), except the agent-written `data` of a step and
/// a launch's `args`, which are session content.
pub fn run(detail: &mut RunDetail) {
    let mut scope = Scope::new();
    scope.text(&mut detail.run.title);
    text(&mut scope, &mut detail.goal);
    text(&mut scope, &mut detail.plan);
    for event in &mut detail.events {
        match &mut event.data {
            Value::Object(fields) => {
                for (key, value) in fields.iter_mut() {
                    if key == "data" || key == "args" { scope.content(value) } else { scope.strings(value) }
                }
            }
            data => scope.strings(data),
        }
    }
    for step in &mut detail.steps {
        scope.text(&mut step.key);
        scope.text(&mut step.id);
        scope.text(&mut step.role);
        text(&mut scope, &mut step.task);
        text(&mut scope, &mut step.label);
        text(&mut scope, &mut step.phase);
    }
    scope.finish();
}

/// Placeholder for private arguments, details, custom data and the system prompt's memory section.
fn omitted(kind: PrivateTool) -> Value {
    let label = match kind {
        PrivateTool::Memory => "memory",
        PrivateTool::Arena => ARENA_TYPE,
    };
    json!({ "omitted": label })
}

/// The one text block of a memory tool result's `content`.
pub const OMITTED_RESULT: &str = "[memory tool result omitted]";

/// The system-prompt section the pika extension pins the memory index in (`extensions/pika/memory/index.ts`).
const MEMORY_SECTION: &str = "memory";

/// What stands for the memory section's text where a system message's `content` repeats it, and for a
/// `pika-room-memory` entry's `content`.
pub const OMITTED_SECTION: &str = "[memory omitted]";

/// A copy of `call` with only `keep` of its fields, and the omitted marker as its `arguments`: rebuilt rather than
/// edited, so no other field of the call can carry its arguments.
fn omitted_call(call: &Value, keep: &[&str], kind: PrivateTool) -> Value {
    let mut omitted_call = Map::new();
    for &key in keep {
        if let Some(value) = call.get(key) {
            omitted_call.insert(key.into(), value.clone());
        }
    }
    omitted_call.insert("arguments".into(), omitted(kind));
    Value::Object(omitted_call)
}

/// Omits the memory section of a system message, which Pi records as a `message` entry with role `system` and, in
/// full, as a compaction's `systemMessage`: `sections.memory` (unless `null`, which removes the section) becomes the
/// omitted marker, and where `content`, a string or text blocks, repeats the section's text, that text becomes
/// `OMITTED_SECTION`. Pi records `content: ""` beside sections; the other sections stay.
fn omit_section(message: &mut Map<String, Value>) {
    let Some(sections) = message.get_mut("sections").and_then(Value::as_object_mut) else { return };
    let Some(section) = sections.get_mut(MEMORY_SECTION).filter(|section| !section.is_null()) else { return };
    let Value::String(text) = std::mem::replace(section, omitted(PrivateTool::Memory)) else { return };
    if text.is_empty() {
        return;
    }
    let mut strings = Vec::new();
    match message.get_mut("content") {
        Some(Value::String(content)) => strings.push(content),
        Some(Value::Array(blocks)) => {
            strings.extend(blocks.iter_mut().filter_map(|block| match block.get_mut("text") {
                Some(Value::String(text)) => Some(text),
                _ => None,
            }))
        }
        _ => {}
    }
    for content in strings.into_iter().filter(|content| content.contains(&text)) {
        *content = content.replace(&text, OMITTED_SECTION);
    }
}

/// Omits memory from a line with the ids of calls that are memory through their results.
pub fn omit_memory(line: &mut Value, memory_calls: &HashSet<String>) {
    omit_private(line, memory_calls, &HashSet::new());
}

/// Omits private payloads before scrubbing, cutting or numbering images. Keep the entry tree, unrelated assistant
/// blocks and other nested calls intact. Both sets include calls whose results fall outside the requested page.
pub(super) fn omit_private(line: &mut Value, memory_calls: &HashSet<String>, arena_calls: &HashSet<String>) {
    let Some(entry) = line.as_object_mut() else { return };
    let custom_type = entry.get("customType").and_then(Value::as_str);
    match (entry.get("type").and_then(Value::as_str), custom_type) {
        (Some("custom"), Some(memory::CUSTOM_TYPE)) => {
            entry.insert("data".into(), omitted(PrivateTool::Memory));
        }
        (Some("custom"), Some(ARENA_TYPE)) => {
            entry.insert("data".into(), omitted(PrivateTool::Arena));
        }
        (Some("custom_message"), Some(memory::ROOM_CUSTOM_TYPE)) => {
            entry.insert("content".into(), OMITTED_SECTION.into());
            entry.insert("details".into(), omitted(PrivateTool::Memory));
        }
        (Some("custom_message"), Some(ARENA_READY_TYPE)) => {
            entry.insert("content".into(), "[foreman-arena omitted]".into());
            entry.insert("details".into(), omitted(PrivateTool::Arena));
        }
        (Some("compaction"), _) => {
            if let Some(system) = entry.get_mut("systemMessage").and_then(Value::as_object_mut) {
                omit_section(system);
            }
        }
        (Some("message"), _) => {
            let Some(message) = entry.get_mut("message") else { return };
            let private = message
                .get("toolName")
                .and_then(Value::as_str)
                .and_then(PrivateTool::named)
                .or_else(|| PrivateTool::nested(message));
            let Some(message) = message.as_object_mut() else { return };
            match message.get("role").and_then(Value::as_str) {
                Some("system") => omit_section(message),
                Some("assistant") => {
                    for block in message.get_mut("content").and_then(Value::as_array_mut).into_iter().flatten() {
                        if block["type"] != "toolCall" {
                            continue;
                        }
                        let kind = block["name"].as_str().and_then(PrivateTool::named).or_else(|| {
                            let id = block["id"].as_str()?;
                            if memory_calls.contains(id) {
                                Some(PrivateTool::Memory)
                            } else {
                                arena_calls.contains(id).then_some(PrivateTool::Arena)
                            }
                        });
                        if let Some(kind) = kind {
                            *block = omitted_call(block, &["type", "id", "name"], kind);
                        }
                    }
                }
                Some("toolResult") => {
                    let Some(kind) = private else { return };
                    let text = match kind {
                        PrivateTool::Memory => OMITTED_RESULT,
                        PrivateTool::Arena => "[foreman-arena tool result omitted]",
                    };
                    message.insert("content".into(), json!([{ "type": "text", "text": text }]));
                    if message.contains_key("details") {
                        message.insert("details".into(), omitted(kind));
                    }
                    let calls = message.get_mut("nestedCalls").and_then(|nested| nested.get_mut("calls"));
                    for call in calls.and_then(Value::as_array_mut).into_iter().flatten() {
                        if let Some(kind) = call["name"].as_str().and_then(PrivateTool::named) {
                            *call = omitted_call(call, &["id", "name", "status", "durationMs"], kind);
                        }
                    }
                }
                _ => {}
            }
        }
        _ => {}
    }
}

/// Each entry's line is session content.
pub fn entries(entries: &mut [Entry]) {
    let mut scope = Scope::new();
    entries.iter_mut().for_each(|entry| scope.content(&mut entry.raw));
    scope.finish();
}

/// Scrubs a raw line with the ids of calls that are memory through their results.
pub fn raw(line: String, memory_calls: &HashSet<String>) -> String {
    raw_private(line, memory_calls, &HashSet::new())
}

/// Omit private data, scrub session content and write one line of JSON. Malformed text becomes a JSON string.
/// Repaired JSON must be serialized even if it contains no credentials.
pub(super) fn raw_private(line: String, memory_calls: &HashSet<String>, arena_calls: &HashSet<String>) -> String {
    let strict = serde_json::from_str::<serde_json::Value>(&line);
    let unchanged_bytes = strict.is_ok() && !line.contains(['\n', '\r']);
    let Ok(parsed) = strict.or_else(|_| parse_json_lenient(&line)) else {
        return serde_json::to_string(scrub_text(&line).as_ref()).expect("a JSON string serializes");
    };
    let mut value = parsed.clone();
    omit_private(&mut value, memory_calls, arena_calls);
    scrub_content(&mut value);
    if unchanged_bytes && value == parsed { line } else { serde_json::to_string(&value).expect("a JSON value serializes") }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    /// A line none of whose calls is memory through its results.
    fn raw(line: String) -> String {
        super::raw(line, &HashSet::new())
    }

    #[test]
    fn raw_lines_stay_one_line_of_json() {
        let line = json!({ "message": { "content": "DB_PASSWORD=Fake0000Example1111\nnext", "arguments": { "api_key": "x" } } })
            .to_string();
        let out = raw(line);
        assert!(!out.contains('\n') && !out.contains("Fake0000Example1111"), "{out}");
        let out: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(out["message"]["arguments"]["api_key"], crate::redact::REDACTED);
        let plain = r#"{"a": 1,  "b": "plain"}"#.to_owned();
        assert_eq!(raw(plain.clone()), plain);
        // Valid JSON is required even for an accepted non-JSON entry: the fallback is a string value.
        assert_eq!(raw("not json DB_PASSWORD=Fake0000Example1111".into()), r#""not json DB_PASSWORD=[REDACTED:SECRET]""#);
        for text in ["ordinary malformed text", "bad \"quote\"\t\r\n\u{0001}\\path"] {
            let out = raw(text.into());
            assert!(!out.contains(['\n', '\r']));
            assert_eq!(serde_json::from_str::<Value>(&out).unwrap(), json!(text));
        }
        for text in [r#"{"text":"ordinary\ud800"}"#, r#"{"text":"ordinary\udc00"}"#] {
            assert!(serde_json::from_str::<Value>(text).is_err());
            assert_eq!(serde_json::from_str::<Value>(&raw(text.into())).unwrap(), json!({ "text": "ordinary�" }));
        }
        assert_eq!(raw("{\n\"plain\": 1\n}".into()), r#"{"plain":1}"#);
    }

    /// A system message's `content`, which Pi records empty, loses the memory section's text where it repeats it; a
    /// section removed with `null` stays, as does a system message without a memory section.
    #[test]
    fn system_messages_lose_their_memory_section() {
        let section = "Notes.\n- Tabs — fake note [0123456789ab]";
        let mut line = json!({ "type": "message", "message": { "role": "system",
            "content": format!("Base prompt.\n\n{section}"), "sections": { "preamble": "You are pi.", "memory": section } } });
        omit_memory(&mut line, &HashSet::new());
        assert_eq!(line["message"]["content"], "Base prompt.\n\n[memory omitted]");
        assert_eq!(line["message"]["sections"], json!({ "preamble": "You are pi.", "memory": { "omitted": "memory" } }));
        let mut line = json!({ "type": "compaction", "systemMessage": { "role": "system",
            "content": [{ "type": "text", "text": section }, { "type": "text", "text": "Other." }], "sections": { "memory": section } } });
        omit_memory(&mut line, &HashSet::new());
        assert_eq!(line["systemMessage"]["content"], json!([{ "type": "text", "text": OMITTED_SECTION }, { "type": "text", "text": "Other." }]));
        for unchanged in [
            json!({ "type": "message", "message": { "role": "system", "content": "", "sections": { "memory": null } } }),
            json!({ "type": "message", "message": { "role": "system", "content": "", "sections": { "tools": "Tools." } } }),
            json!({ "type": "compaction", "summary": "No system message." }),
        ] {
            let mut line = unchanged.clone();
            omit_memory(&mut line, &HashSet::new());
            assert_eq!(line, unchanged);
        }
    }

    #[test]
    fn arena_and_memory_calls_keep_distinct_markers() {
        let mut line = json!({ "type": "message", "message": { "role": "toolResult", "toolName": "codemode",
            "content": "private", "details": { "output": "private" }, "nestedCalls": { "calls": [
                { "name": "foreman_arena", "arguments": { "prompt": "private" }, "error": "private" },
                { "name": "memory_read", "arguments": { "query": "private" } },
                { "name": "read", "arguments": { "path": "src/main.rs" } }
            ] } } });
        assert!(crate::derive::nested_memory(&line["message"]));
        omit_private(&mut line, &HashSet::new(), &HashSet::new());
        assert!(!line.to_string().contains("private"));
        assert_eq!(line["message"]["details"], json!({ "omitted": "memory" }));
        let calls = &line["message"]["nestedCalls"]["calls"];
        assert_eq!(calls[0]["arguments"], json!({ "omitted": "foreman-arena" }));
        assert_eq!(calls[1]["arguments"], json!({ "omitted": "memory" }));
        assert_eq!(calls[2]["arguments"], json!({ "path": "src/main.rs" }));
    }

    /// A call is memory by its name, or by its id when its result shows it called a memory tool; a result is memory by
    /// its tool's name or its nested calls, and its other nested calls keep their arguments.
    #[test]
    fn calls_are_memory_by_name_or_through_their_results() {
        let assistant = json!({ "type": "message", "message": { "role": "assistant", "content": [
            { "type": "toolCall", "id": "a", "name": "codemode", "arguments": { "code": "x" }, "partialJson": "x" },
            { "type": "toolCall", "id": "b", "name": "codemode", "arguments": { "code": "y" } },
        ] } });
        let mut line = assistant.clone();
        omit_memory(&mut line, &HashSet::from(["a".to_owned()]));
        assert_eq!(line["message"]["content"][0], json!({ "type": "toolCall", "id": "a", "name": "codemode", "arguments": { "omitted": "memory" } }));
        assert_eq!(line["message"]["content"][1], assistant["message"]["content"][1]);
        // A result whose nested calls name no memory tool is not memory, whatever its text says.
        let plain = json!({ "type": "message", "message": { "role": "toolResult", "toolCallId": "b", "toolName": "codemode",
            "content": [{ "type": "text", "text": "memory_read" }], "nestedCalls": { "calls": [{ "name": "read", "arguments": {} }] } } });
        let mut line = plain.clone();
        omit_memory(&mut line, &HashSet::new());
        assert_eq!(line, plain);
        let mut line = json!({ "type": "message", "message": { "role": "toolResult", "toolCallId": "a", "toolName": "codemode",
            "content": [{ "type": "text", "text": "note" }],
            "nestedCalls": { "calls": [{ "name": "dream_save", "argumentsBytes": 9000, "status": "ok" }], "complete": false } } });
        omit_memory(&mut line, &HashSet::new());
        assert_eq!(line["message"]["content"], json!([{ "type": "text", "text": OMITTED_RESULT }]));
        assert_eq!(line["message"].get("details"), None);
        assert_eq!(
            line["message"]["nestedCalls"],
            json!({ "calls": [{ "name": "dream_save", "status": "ok", "arguments": { "omitted": "memory" } }], "complete": false })
        );
    }
}
