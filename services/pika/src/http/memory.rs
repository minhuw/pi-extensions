//! Agent memory routes (`crate::memory`): reading and writing notes under `{base}/api/agent/v1/` with a device token
//! that has read access, dream leases and commits (`crate::memory::dream`) beside them, and the owner's view under the
//! authenticated `{base}/api/v1/`, which reads notes and dream batches and reverts a batch.

use std::collections::BTreeMap;

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use super::auth::DeviceAuth;
use super::{AppState, blocking, error, internal_error};
use crate::memory::dream::{self, DreamError};
use crate::memory::{self, LIMIT_LINES, MemoryError, Overfull};
use crate::util::{format_iso_ms, now_ms};

/// Behind `read::require_read_access` in the agent namespace.
pub(super) fn agent_routes() -> Router<AppState> {
    Router::new()
        .route("/memory", get(view))
        .route("/memory/search", get(search))
        .route("/memory/rooms", get(rooms))
        .route("/memory/notes", post(save))
        .route("/memory/notes/{id}/forget", post(forget))
        .route("/memory/used", post(used))
        .route("/memory/dream/lease", post(dream_lease))
        .route("/memory/dream/{id}/renew", post(dream_renew))
        .route("/memory/dream/{id}/commit", post(dream_commit))
        .route("/memory/dream/{id}/release", post(dream_release))
}

/// Behind owner login under `/api/v1/`.
pub(super) fn owner_routes() -> Router<AppState> {
    Router::new()
        .route("/memory", get(scopes))
        .route("/memory/notes", get(scope_notes))
        .route("/memory/notes/{id}/revisions", get(revisions))
        .route("/memory/batches", get(batches))
        .route("/memory/batches/{id}/revert", post(revert))
}

fn bad_request(message: impl std::fmt::Display) -> Response {
    (StatusCode::BAD_REQUEST, Json(json!({ "error": "bad_request", "message": message.to_string() }))).into_response()
}

/// 422 `memory_full`: reports the overflowing `scope`'s own rendered index size against its own limits. `project` names
/// it for clients from before `scope`: `null` for the user scope, the scope for a project, and absent for a room.
fn memory_full(full: Overfull) -> Response {
    let scope = full.scope;
    let mut body = json!({ "error": "memory_full", "budget": "per_scope", "indexBytes": full.bytes, "indexLines": full.lines,
                           "limitBytes": scope.limit_bytes(), "limitLines": LIMIT_LINES, "scope": scope });
    match scope.kind.as_str() {
        memory::USER => body["project"] = Value::Null,
        memory::ROOM => {}
        _ => body["project"] = json!(scope),
    }
    (StatusCode::UNPROCESSABLE_ENTITY, Json(body)).into_response()
}

fn conflict(body: Value) -> Response {
    (StatusCode::CONFLICT, Json(body)).into_response()
}

fn respond<T: Serialize>(result: anyhow::Result<Result<T, MemoryError>>) -> Response {
    match result {
        Ok(Ok(value)) => Json(value).into_response(),
        Ok(Err(MemoryError::BadRequest(message))) => bad_request(message),
        Ok(Err(MemoryError::NotFound)) => error(StatusCode::NOT_FOUND, "not_found"),
        Ok(Err(MemoryError::Conflict(note))) => conflict(json!({ "error": "revision_conflict", "note": note })),
        Ok(Err(MemoryError::Full(full))) => memory_full(full),
        Ok(Err(MemoryError::Internal(e))) => internal_error(format!("{e:#}")),
        Err(e) => internal_error(format!("{e:#}")),
    }
}

fn respond_dream<T: Serialize>(result: anyhow::Result<Result<T, DreamError>>) -> Response {
    match result {
        Ok(Ok(value)) => Json(value).into_response(),
        Ok(Err(DreamError::BadRequest(message))) => bad_request(message),
        Ok(Err(DreamError::Busy { expires_at })) => {
            conflict(json!({ "error": "dream_busy", "expiresAt": format_iso_ms(expires_at) }))
        }
        Ok(Err(DreamError::NotDue { reason, retry_at })) => {
            conflict(json!({ "error": "dream_not_due", "reason": reason, "retryAt": retry_at.map(format_iso_ms) }))
        }
        Ok(Err(DreamError::LeaseLost)) => conflict(json!({ "error": "lease_lost" })),
        Ok(Err(DreamError::Conflict { note, change })) => {
            conflict(json!({ "error": "revision_conflict", "note": note, "change": change }))
        }
        Ok(Err(DreamError::Full(full))) => memory_full(full),
        Ok(Err(DreamError::NotFound)) => error(StatusCode::NOT_FOUND, "not_found"),
        Ok(Err(DreamError::AlreadyReverted)) => conflict(json!({ "error": "already_reverted" })),
        Ok(Err(DreamError::RevertConflict(notes))) => conflict(json!({ "error": "revert_conflict", "notes": notes })),
        Ok(Err(DreamError::Internal(e))) => internal_error(format!("{e:#}")),
        Err(e) => internal_error(format!("{e:#}")),
    }
}

/// A JSON body of shape `T`; anything else is a 400 `bad_request`.
fn parse<T: DeserializeOwned>(body: Result<Json<Value>, JsonRejection>) -> Result<T, Box<Response>> {
    let Json(value) = body.map_err(|e| Box::new(bad_request(e.body_text())))?;
    serde_json::from_value(value).map_err(|e| Box::new(bad_request(format!("invalid body: {e}"))))
}

/// `GET memory?project=&repository=&sessionId=&view=full|index` → the user scope, the project scope the parameters name,
/// and the session's rooms, their live notes (omitted when `view=index`), the rendered pinned index of all but the
/// rooms, and archival counts.
async fn view(
    State(state): State<AppState>,
    DeviceAuth { device, .. }: DeviceAuth,
    Query(params): Query<BTreeMap<String, String>>,
) -> Response {
    let mode = match params.get("view").map(String::as_str) {
        None | Some("") | Some("full") => memory::ViewMode::Full,
        Some("index") => memory::ViewMode::Index,
        Some(_) => return bad_request("view must be full or index"),
    };
    let (store, relay) = (state.store.clone(), state.relay.clone());
    respond(
        blocking(move || {
            let (project, repository) = (params.get("project").map(String::as_str), params.get("repository").map(String::as_str));
            let session = params.get("sessionId").map(String::as_str);
            Ok(store.read(|conn| memory::view(conn, &relay, &device, project, repository, session, mode)))
        })
        .await,
    )
}

/// `GET memory/rooms?sessionId=` → `{ rooms }`, each room of the session with its index part and pinned notes.
async fn rooms(
    State(state): State<AppState>,
    DeviceAuth { device, .. }: DeviceAuth,
    Query(params): Query<BTreeMap<String, String>>,
) -> Response {
    let (store, relay) = (state.store.clone(), state.relay.clone());
    respond(
        blocking(move || {
            let session = params.get("sessionId").map(String::as_str);
            Ok(store.read(|conn| memory::rooms(conn, &relay, &device, session)).map(|rooms| json!({ "rooms": rooms })))
        })
        .await,
    )
}

/// `GET memory/search?q=&project=&repository=&sessionId=&scope=&category=&tier=&limit=` → lexical + substring search over
/// live notes.
async fn search(
    State(state): State<AppState>,
    DeviceAuth { device, .. }: DeviceAuth,
    Query(params): Query<BTreeMap<String, String>>,
) -> Response {
    let limit = match params.get("limit").filter(|s| !s.is_empty()) {
        None => None,
        Some(raw) => match raw.parse::<usize>() {
            Ok(n) => Some(n),
            Err(_) => return bad_request("limit must be 1 to 100"),
        },
    };
    let (store, relay) = (state.store.clone(), state.relay.clone());
    respond(
        blocking(move || {
            let q = params.get("q").map_or("", String::as_str);
            let query = memory::SearchQuery {
                q,
                project: params.get("project").map(String::as_str),
                repository: params.get("repository").map(String::as_str),
                session_id: params.get("sessionId").map(String::as_str),
                scope: params.get("scope").map(String::as_str),
                category: params.get("category").map(String::as_str),
                tier: params.get("tier").map(String::as_str),
                limit,
            };
            Ok(store.read(|conn| memory::search(conn, &relay, &device, query)))
        })
        .await,
    )
}

/// `POST memory/notes` creates or updates a note.
async fn save(
    State(state): State<AppState>,
    DeviceAuth { device, .. }: DeviceAuth,
    body: Result<Json<Value>, JsonRejection>,
) -> Response {
    let request: memory::Save = match parse(body) {
        Ok(request) => request,
        Err(response) => return *response,
    };
    let (store, relay) = (state.store.clone(), state.relay.clone());
    respond(blocking(move || Ok(store.write(|tx| memory::save(tx, &relay, &device, request)))).await)
}

/// `POST memory/notes/:id/forget` forgets a note.
async fn forget(
    State(state): State<AppState>,
    DeviceAuth { device, .. }: DeviceAuth,
    Path(id): Path<String>,
    body: Result<Json<Value>, JsonRejection>,
) -> Response {
    let request: memory::Forget = match parse(body) {
        Ok(request) => request,
        Err(response) => return *response,
    };
    let (store, relay) = (state.store.clone(), state.relay.clone());
    respond(blocking(move || Ok(store.write(|tx| memory::forget(tx, &relay, &device, &id, request)))).await)
}

/// `POST memory/used` records that the named notes were used, without a revision.
async fn used(
    State(state): State<AppState>,
    DeviceAuth { device, .. }: DeviceAuth,
    body: Result<Json<Value>, JsonRejection>,
) -> Response {
    let request: memory::Used = match parse(body) {
        Ok(request) => request,
        Err(response) => return *response,
    };
    let (store, relay) = (state.store.clone(), state.relay.clone());
    respond(blocking(move || Ok(store.write(|tx| memory::used(tx, &relay, &device, request)))).await)
}

/// `POST memory/dream/lease` grants a dream lease on the project scope the body names.
async fn dream_lease(
    State(state): State<AppState>,
    DeviceAuth { device, .. }: DeviceAuth,
    body: Result<Json<Value>, JsonRejection>,
) -> Response {
    let request: dream::LeaseRequest = match parse(body) {
        Ok(request) => request,
        Err(response) => return *response,
    };
    let store = state.store.clone();
    respond_dream(blocking(move || Ok(store.write(|tx| dream::lease(tx, &device, request, now_ms())))).await)
}

/// `POST memory/dream/:id/renew` extends a live lease; its body is ignored.
async fn dream_renew(
    State(state): State<AppState>,
    DeviceAuth { device, .. }: DeviceAuth,
    Path(id): Path<String>,
) -> Response {
    let store = state.store.clone();
    respond_dream(
        blocking(move || Ok(store.write(|tx| dream::renew(tx, &device, &id, now_ms())).map(|lease| json!({ "lease": lease }))))
            .await,
    )
}

/// `POST memory/dream/:id/commit` applies a dream's changes and advances its sessions' checkpoints.
async fn dream_commit(
    State(state): State<AppState>,
    DeviceAuth { device, .. }: DeviceAuth,
    Path(id): Path<String>,
    body: Result<Json<Value>, JsonRejection>,
) -> Response {
    let request: dream::Commit = match parse(body) {
        Ok(request) => request,
        Err(response) => return *response,
    };
    let store = state.store.clone();
    respond_dream(blocking(move || Ok(store.write(|tx| dream::commit(tx, &device, &id, request, now_ms())))).await)
}

/// `POST memory/dream/:id/release` ends a lease with an outcome.
async fn dream_release(
    State(state): State<AppState>,
    DeviceAuth { device, .. }: DeviceAuth,
    Path(id): Path<String>,
    body: Result<Json<Value>, JsonRejection>,
) -> Response {
    let request: dream::Release = match parse(body) {
        Ok(request) => request,
        Err(response) => return *response,
    };
    let store = state.store.clone();
    respond_dream(
        blocking(move || {
            Ok(store.write(|tx| dream::release(tx, &device, &id, request, now_ms())).map(|lease| json!({ "lease": lease })))
        })
        .await,
    )
}

/// `GET memory` → every stored scope with its live note count.
async fn scopes(State(state): State<AppState>) -> Response {
    let store = state.store.clone();
    respond(blocking(move || Ok(Ok(json!({ "scopes": store.read(memory::scopes)? })))).await)
}

/// `GET memory/notes?scope=<key>` → the scope's live notes in index order.
async fn scope_notes(State(state): State<AppState>, Query(params): Query<BTreeMap<String, String>>) -> Response {
    let Some(key) = params.get("scope").cloned() else {
        return bad_request("scope is required");
    };
    let store = state.store.clone();
    respond(
        blocking(move || {
            Ok(store.read(|conn| memory::scope_notes(conn, &key))?.map(|notes| json!({ "notes": notes })).ok_or(MemoryError::NotFound))
        })
        .await,
    )
}

/// `GET memory/notes/:id/revisions` → the note's revisions, oldest first.
async fn revisions(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let store = state.store.clone();
    respond(
        blocking(move || {
            Ok(store
                .read(|conn| memory::revisions(conn, &id))?
                .map(|revisions| json!({ "revisions": revisions }))
                .ok_or(MemoryError::NotFound))
        })
        .await,
    )
}

/// `GET memory/batches?scope=<key>` → the scope's dream batches, newest first.
async fn batches(State(state): State<AppState>, Query(params): Query<BTreeMap<String, String>>) -> Response {
    let Some(key) = params.get("scope").cloned() else {
        return bad_request("scope is required");
    };
    let store = state.store.clone();
    respond_dream(
        blocking(move || {
            Ok(store.read(|conn| dream::batches(conn, &key))?.map(|batches| json!({ "batches": batches })).ok_or(DreamError::NotFound))
        })
        .await,
    )
}

/// `POST memory/batches/:id/revert` restores the notes a dream batch touched. Its JSON body (`{}`) is ignored, but a
/// form post is refused (415), as for the owner's other mutations.
async fn revert(State(state): State<AppState>, Path(id): Path<String>, Json(_): Json<Value>) -> Response {
    let store = state.store.clone();
    respond_dream(
        blocking(move || Ok(store.write(|tx| dream::revert(tx, &id, now_ms())).map(|batch| json!({ "batch": batch })))).await,
    )
}
