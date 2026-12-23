//! Shared read handlers for the authenticated API, the opt-in public session namespace, and the agent read API.

use std::collections::BTreeMap;

use axum::body::{Body, Bytes};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::middleware::{self, Next};
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use serde::Serialize;
use serde_json::json;

use super::ingest::bearer;
use super::{AppState, blocking, error, internal_error};
use crate::export;
use crate::hidden::Marks;
use crate::read::{self, Params, ReadError, ReadResult};
use crate::store::Store;

#[derive(Clone, Copy)]
struct Scope {
    /// Only published sessions, without owner-only metadata.
    public: bool,
    /// Scrub credentials and omit memory and arena data in the public and agent namespaces.
    redact: bool,
    /// The namespace whose image route entries' images link to; the agent namespace has none.
    images: Option<&'static str>,
}

const OWNER: Scope = Scope { public: false, redact: false, images: Some("v1") };
const PUBLIC: Scope = Scope { public: true, redact: true, images: Some("public/v1") };
/// Includes unpublished and hidden sessions except arena workers and their descendants.
const AGENT: Scope = Scope { public: false, redact: true, images: None };

impl Scope {
    fn agent(self) -> bool {
        self.redact && !self.public
    }

    fn mark(self, conn: &rusqlite::Connection, marks: &mut Marks, session: &mut read::sessions::SessionSummary) -> ReadResult<()> {
        marks.mark(conn, session)?;
        if self.agent() && session.child_count > 0 {
            session.child_count -= crate::hidden::arena_children(conn, &session.id)?;
        }
        Ok(())
    }
}

/// Anonymous aggregates: usage totals without session identifiers or contents.
fn aggregate_routes() -> Router<AppState> {
    Router::new().route("/statistics", get(statistics)).route("/usage", get(usage))
}

fn session_routes() -> Router<AppState> {
    Router::new()
        .route("/facets", get(facets))
        .route("/sessions", get(sessions))
        .route("/sessions/{id}", get(session))
        .route("/sessions/{id}/tree", get(tree))
        .route("/sessions/{id}/turns", get(turns))
        .route("/sessions/{id}/entries", get(entries))
        .route("/sessions/{id}/entries/{seq}/raw", get(raw_entry))
        .route("/sessions/{id}/entries/{seq}/image/{index}", get(image))
        .route("/sessions/{id}/updates", get(updates))
        .route("/sessions/{id}/trace", get(trace))
        .route("/search", get(search))
}

pub fn routes() -> Router<AppState> {
    session_routes()
        .merge(aggregate_routes())
        .route("/settings/publishing", get(publishing).patch(publish))
        .route("/sessions/{id}/export", get(export_session))
        .route("/requests/{id}", get(request))
        .route("/herder/runs", get(herder_runs))
        .route("/herder/runs/{id}", get(herder_run))
        .route("/extension-usage", get(extension_usage))
        .route("/arena/matches", get(arena_matches))
        .layer(Extension(OWNER))
}

/// An explicit allowlist: unknown public endpoints never reach the SPA fallback.
pub fn public_routes() -> Router<AppState> {
    session_routes()
        .merge(aggregate_routes().layer(axum::middleware::from_fn(any_origin)))
        .layer(Extension(PUBLIC))
        .route("/visitor-view", post(super::visitor::view))
        .fallback(|| async { error(StatusCode::NOT_FOUND, "not_found") })
        .layer(middleware::from_fn(no_store))
}

/// `{base}/api/agent/v1/`: scrubbed session reads for pi agents on a device with read access. An explicit
/// allowlist like the public one. Unknown paths are 404 without authentication.
pub fn agent_routes(state: &AppState) -> Router<AppState> {
    Router::new()
        .route("/facets", get(facets))
        .route("/sessions", get(sessions))
        .route("/sessions/{id}", get(session))
        .route("/sessions/{id}/tree", get(tree))
        .route("/sessions/{id}/turns", get(turns))
        .route("/sessions/{id}/entries", get(entries))
        .route("/sessions/{id}/trace", get(trace))
        .route("/search", get(search))
        .route("/herder/runs", get(herder_runs))
        .route("/herder/runs/{id}", get(herder_run))
        .layer(Extension(AGENT))
        .merge(super::memory::agent_routes())
        .route_layer(middleware::from_fn_with_state(state.clone(), require_read_access))
        .fallback(|| async { error(StatusCode::NOT_FOUND, "not_found") })
        .layer(middleware::from_fn(no_store))
}

/// A device token in every `--auth` mode, like ingest and relay: 401 `unauthorized` for a missing, unknown, or revoked
/// token, and 403 `read_access_denied` when its device has no read access.
async fn require_read_access(State(state): State<AppState>, request: axum::extract::Request, next: Next) -> Response {
    let Some(token) = bearer(request.headers()).map(str::to_owned) else {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    let store = state.store.clone();
    match blocking(move || crate::auth::read_access_for_token(&store, &token)).await {
        Ok(Some(true)) => next.run(request).await,
        Ok(Some(false)) => error(StatusCode::FORBIDDEN, "read_access_denied"),
        Ok(None) => error(StatusCode::UNAUTHORIZED, "unauthorized"),
        Err(e) => internal_error(e),
    }
}

/// Other sites may read the public aggregates from their pages: any origin, no credentials, and a preflight answered
/// here for clients that send one.
async fn any_origin(request: axum::extract::Request, next: Next) -> Response {
    use header::{ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS, ACCESS_CONTROL_ALLOW_ORIGIN, ACCESS_CONTROL_MAX_AGE, HeaderValue};
    let preflight = request.method() == axum::http::Method::OPTIONS;
    let mut response = if preflight { StatusCode::NO_CONTENT.into_response() } else { next.run(request).await };
    let headers = response.headers_mut();
    headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    if preflight {
        headers.insert(ACCESS_CONTROL_ALLOW_METHODS, HeaderValue::from_static("GET, OPTIONS"));
        headers.insert(ACCESS_CONTROL_ALLOW_HEADERS, HeaderValue::from_static("*"));
        headers.insert(ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("86400"));
    }
    response
}

async fn no_store(request: axum::extract::Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    response.headers_mut().insert(header::CACHE_CONTROL, header::HeaderValue::from_static("no-store"));
    response
}

async fn publishing(State(state): State<AppState>) -> Response {
    json(&state, |_, conn| {
        let tx = conn.unchecked_transaction()?;
        read::publishing::settings(&tx)
    })
    .await
}

#[derive(serde::Deserialize)]
struct Publish {
    project: String,
    published: bool,
}

async fn publish(State(state): State<AppState>, Json(body): Json<Publish>) -> Response {
    let store = state.store.clone();
    match tokio::task::spawn_blocking(move || store.write(|tx| read::publishing::update(tx, &body.project, body.published))).await {
        Ok(Ok(value)) => Json(value).into_response(),
        Ok(Err(e)) => read_error(e),
        Err(e) => internal_error(e),
    }
}

/// Public and agent authorization share a SQLite snapshot with the resource read, including blob lookups.
async fn scoped_query<T: Send + 'static>(
    state: &AppState,
    scope: Scope,
    id: Option<String>,
    f: impl FnOnce(&Store, &rusqlite::Connection) -> ReadResult<T> + Send + 'static,
) -> ReadResult<T> {
    query(state, move |store, conn| {
        if scope.redact {
            let tx = conn.unchecked_transaction()?;
            if let Some(id) = id {
                if scope.public {
                    read::publishing::require(&tx, &id)?;
                } else if crate::hidden::in_arena(&tx, &id)? {
                    return Err(ReadError::NotFound);
                }
            }
            f(store, &tx)
        } else {
            f(store, conn)
        }
    })
    .await
}

async fn scoped_json<T: Serialize + Send + 'static>(
    state: &AppState,
    scope: Scope,
    id: Option<String>,
    f: impl FnOnce(&Store, &rusqlite::Connection) -> ReadResult<T> + Send + 'static,
) -> Response {
    match scoped_query(state, scope, id, f).await {
        Ok(value) => Json(value).into_response(),
        Err(e) => read_error(e),
    }
}

type QueryParams = Query<BTreeMap<String, String>>;

fn read_error(e: ReadError) -> Response {
    match e {
        ReadError::BadRequest(message) => {
            (StatusCode::BAD_REQUEST, Json(json!({ "error": "bad_request", "message": message }))).into_response()
        }
        ReadError::NotFound => error(StatusCode::NOT_FOUND, "not_found"),
        ReadError::Internal(e) => internal_error(format!("{e:#}")),
    }
}

/// Runs `f` on a pooled read connection off the async runtime.
async fn query<T: Send + 'static>(
    state: &AppState,
    f: impl FnOnce(&Store, &rusqlite::Connection) -> ReadResult<T> + Send + 'static,
) -> ReadResult<T> {
    let store = state.store.clone();
    tokio::task::spawn_blocking(move || store.read(|conn| f(&store, conn)))
        .await
        .map_err(|e| ReadError::Internal(e.into()))?
}

async fn json<T: Serialize + Send + 'static>(
    state: &AppState,
    f: impl FnOnce(&Store, &rusqlite::Connection) -> ReadResult<T> + Send + 'static,
) -> Response {
    match query(state, f).await {
        Ok(value) => Json(value).into_response(),
        Err(e) => read_error(e),
    }
}

/// Whether `Accept-Encoding` gives gzip a non-zero quality, by name or through `*`; a named `gzip` wins over `*`.
fn accepts_gzip(headers: &HeaderMap) -> bool {
    let (mut gzip, mut any) = (None, None);
    for item in headers.get_all(header::ACCEPT_ENCODING).iter().filter_map(|v| v.to_str().ok()).flat_map(|v| v.split(',')) {
        let mut parts = item.split(';').map(str::trim);
        let coding = parts.next().unwrap_or("");
        // A malformed quality counts as 1, as if absent.
        let q = parts
            .find_map(|p| {
                let (name, value) = p.split_once('=')?;
                name.trim().eq_ignore_ascii_case("q").then(|| value.trim().parse::<f32>().ok()).flatten()
            })
            .unwrap_or(1.0);
        if coding.eq_ignore_ascii_case("gzip") || coding.eq_ignore_ascii_case("x-gzip") {
            gzip.get_or_insert(q);
        } else if coding == "*" {
            any.get_or_insert(q);
        }
    }
    gzip.or(any).is_some_and(|q| q > 0.0)
}

/// Whether `If-None-Match` lists `etag` (weakly compared) or is `*`.
fn none_match(headers: &HeaderMap, etag: &str) -> bool {
    headers.get_all(header::IF_NONE_MATCH).iter().filter_map(|v| v.to_str().ok()).flat_map(|v| v.split(',')).any(|tag| {
        let tag = tag.trim();
        tag == "*" || tag.strip_prefix("W/").unwrap_or(tag) == etag
    })
}

/// The trace's `ETag` for its fingerprint; the gzipped body is another representation, so it has its own tag.
fn trace_etag(fingerprint: &str, gzip: bool) -> String {
    if gzip { format!("\"{fingerprint}-gzip\"") } else { format!("\"{fingerprint}\"") }
}

/// JSON, gzipped when the request accepts it, serialized straight into the encoder.
fn json_maybe_gzip(value: &impl Serialize, gzip: bool) -> Response {
    let body = if gzip {
        // The encoder compresses on every write, so it takes serde's small writes through a buffer.
        let encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        let mut writer = std::io::BufWriter::with_capacity(64 * 1024, encoder);
        serde_json::to_writer(&mut writer, value)
            .map_err(anyhow::Error::from)
            .and_then(|()| Ok(writer.into_inner().map_err(|e| e.into_error())?.finish()?))
    } else {
        serde_json::to_vec(value).map_err(anyhow::Error::from)
    };
    match body {
        Ok(body) => {
            let mut response = ([(header::CONTENT_TYPE, "application/json"), (header::VARY, "accept-encoding")], body).into_response();
            if gzip {
                response.headers_mut().insert(header::CONTENT_ENCODING, header::HeaderValue::from_static("gzip"));
            }
            response
        }
        Err(e) => internal_error(format!("{e:#}")),
    }
}

fn seq_param(raw: &str) -> ReadResult<i64> {
    raw.parse().map_err(|_| read::bad("seq must be an integer"))
}

async fn statistics(State(state): State<AppState>, Extension(scope): Extension<Scope>, Query(params): QueryParams) -> Response {
    // Totals include private activity by default. Only the owner sees unpublished project names.
    json(&state, move |_, conn| read::statistics::statistics_scoped(conn, &Params(params), scope.public)).await
}

async fn usage(State(state): State<AppState>, Extension(scope): Extension<Scope>, Query(params): QueryParams) -> Response {
    // Like statistics: private activity is counted, and only the owner sees unpublished project names.
    json(&state, move |_, conn| read::statistics::usage::usage_scoped(conn, &Params(params), scope.public)).await
}

/// Owner only: tool and command names of every session, hidden ones included.
async fn extension_usage(State(state): State<AppState>, Query(params): QueryParams) -> Response {
    json(&state, move |store, conn| read::extension_usage::extension_usage(conn, &store.blobs, &Params(params))).await
}

/// Owner only: private Arena match summaries from coordinator journals.
async fn arena_matches(State(state): State<AppState>, Query(params): QueryParams) -> Response {
    json(&state, move |store, conn| read::arena::list(conn, &store.blobs, &Params(params))).await
}

async fn facets(State(state): State<AppState>, Extension(scope): Extension<Scope>) -> Response {
    scoped_json(&state, scope, None, move |_, conn| read::sessions::facets_for(conn, scope.public, scope.agent())).await
}

async fn sessions(State(state): State<AppState>, Extension(scope): Extension<Scope>, Query(params): QueryParams) -> Response {
    scoped_json(&state, scope, None, move |_, conn| {
        let mut page = read::sessions::list_for(conn, &Params(params), scope.public, scope.agent())?;
        if !scope.public {
            let mut marks = Marks::load(conn)?;
            for session in &mut page.items {
                scope.mark(conn, &mut marks, session)?;
            }
        }
        if scope.redact {
            read::redaction::sessions(&mut page);
        }
        Ok(page)
    })
    .await
}

async fn session(State(state): State<AppState>, Extension(scope): Extension<Scope>, Path(id): Path<String>) -> Response {
    scoped_json(&state, scope, Some(id.clone()), move |_, conn| {
        let mut detail = read::sessions::detail(conn, &id)?;
        if scope.public {
            read::publishing::detail(conn, &mut detail)?;
        } else {
            if scope.agent() {
                detail.children.retain(|child| !child.summary.arena_worker());
            }
            let mut marks = Marks::load(conn)?;
            scope.mark(conn, &mut marks, &mut detail.summary)?;
            for child in &mut detail.children {
                scope.mark(conn, &mut marks, &mut child.summary)?;
            }
        }
        if scope.redact {
            read::redaction::detail(&mut detail);
        }
        Ok(detail)
    })
    .await
}

async fn tree(State(state): State<AppState>, Extension(scope): Extension<Scope>, Path(id): Path<String>) -> Response {
    scoped_json(&state, scope, Some(id.clone()), move |_, conn| {
        let mut tree = read::sessions::tree_for(conn, &id, scope.public, scope.agent())?;
        if !scope.public {
            let mut marks = Marks::load(conn)?;
            for node in &mut tree.nodes {
                marks.mark(conn, &mut node.summary)?;
            }
        }
        if scope.redact {
            read::redaction::tree(&mut tree);
        }
        Ok(tree)
    })
    .await
}

async fn turns(State(state): State<AppState>, Extension(scope): Extension<Scope>, Path(id): Path<String>, Query(params): QueryParams) -> Response {
    scoped_json(&state, scope, Some(id.clone()), move |store, conn| {
        let mut turns = read::sessions::turns(conn, &store.blobs, &id, &Params(params))?;
        if scope.redact {
            read::redaction::turns(&mut turns);
        }
        Ok(turns)
    })
    .await
}

async fn updates(State(state): State<AppState>, Extension(scope): Extension<Scope>, Path(id): Path<String>, Query(params): QueryParams) -> Response {
    scoped_json(&state, scope, Some(id.clone()), move |store, conn| {
        let mut updates = read::sessions::updates(conn, &store.blobs, &id, &Params(params))?;
        if scope.public {
            if let Some(session) = &mut updates.session {
                read::publishing::summary(conn, session)?;
            }
            read::redaction::updates(&mut updates);
        } else if let Some(session) = &mut updates.session {
            Marks::load(conn)?.mark(conn, session)?;
        }
        Ok(updates)
    })
    .await
}

/// Live views poll the owner's trace, so it is revalidated by `ETag` and only built when it changed. A scrubbed trace,
/// public or agent, has no `ETag`.
async fn trace(State(state): State<AppState>, Extension(scope): Extension<Scope>, Path(id): Path<String>, headers: HeaderMap) -> Response {
    let gzip = accepts_gzip(&headers);
    if scope.redact {
        let trace = match scoped_query(&state, scope, Some(id.clone()), move |store, conn| {
            let mut trace = read::trace::trace_scoped(conn, &store.blobs, &id, true)?;
            if scope.public {
                read::publishing::trace(conn, &mut trace)?;
            }
            read::redaction::trace(&mut trace);
            Ok(trace)
        }).await {
            Ok(trace) => trace,
            Err(e) => return read_error(e),
        };
        return tokio::task::spawn_blocking(move || json_maybe_gzip(&trace, gzip)).await
            .unwrap_or_else(|e| internal_error(e));
    }
    let unchanged = move |fingerprint: &str| none_match(&headers, &trace_etag(fingerprint, gzip));
    let (fingerprint, trace) =
        match query(&state, move |store, conn| read::trace::trace_if_changed(conn, &store.blobs, &id, unchanged)).await {
            Ok(result) => result,
            Err(e) => return read_error(e),
        };
    let mut response = match trace {
        None => StatusCode::NOT_MODIFIED.into_response(),
        // A large trace takes milliseconds to serialize and compress, so that runs off the async runtime too.
        Some(trace) => tokio::task::spawn_blocking(move || json_maybe_gzip(&trace, gzip))
            .await
            .unwrap_or_else(|e| internal_error(format!("{e:#}"))),
    };
    if response.status().is_success() || response.status() == StatusCode::NOT_MODIFIED {
        let headers = response.headers_mut();
        headers.insert(header::ETAG, trace_etag(&fingerprint, gzip).parse().expect("hex digits make a valid header"));
        headers.insert(header::CACHE_CONTROL, header::HeaderValue::from_static("no-cache"));
        headers.insert(header::VARY, header::HeaderValue::from_static("accept-encoding"));
    }
    response
}

async fn entries(State(state): State<AppState>, Extension(scope): Extension<Scope>, Path(id): Path<String>, Query(params): QueryParams) -> Response {
    let prefix = state.config.prefix().to_owned();
    scoped_json(&state, scope, Some(id.clone()), move |store, conn| read::entries::list_scoped(conn, &store.blobs, &prefix, &id, &Params(params), scope.images, scope.redact)).await
}

async fn raw_entry(State(state): State<AppState>, Extension(scope): Extension<Scope>, Path((id, seq)): Path<(String, String)>) -> Response {
    let seq = match seq_param(&seq) {
        Ok(seq) => seq,
        Err(e) => return read_error(e),
    };
    match scoped_query(&state, scope, Some(id.clone()), move |store, conn| {
        read::entries::raw_scoped(conn, &store.blobs, &id, seq, scope.redact)
    })
    .await
    {
        Ok(line) => (
            [(header::CONTENT_TYPE, "application/json; charset=utf-8"), (header::X_CONTENT_TYPE_OPTIONS, "nosniff")],
            line,
        )
            .into_response(),
        Err(e) => read_error(e),
    }
}

async fn image(State(state): State<AppState>, Extension(scope): Extension<Scope>, Path((id, seq, index)): Path<(String, String, String)>) -> Response {
    let seq = match seq_param(&seq) {
        Ok(seq) => seq,
        Err(e) => return read_error(e),
    };
    let Ok(index) = index.parse::<usize>() else { return read_error(read::bad("index must be an integer")) };
    match scoped_query(&state, scope, Some(id.clone()), move |store, conn| {
        read::entries::image_scoped(conn, &store.blobs, &id, seq, index, scope.redact)
    })
    .await
    {
        // Stored lines never change, so neither do their images.
        Ok((content_type, bytes)) => (
            [
                (header::CONTENT_TYPE, content_type),
                (header::CACHE_CONTROL, "private, max-age=31536000, immutable".to_owned()),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_owned()),
                (header::CONTENT_SECURITY_POLICY, "default-src 'none'; style-src 'unsafe-inline'; sandbox".to_owned()),
            ],
            bytes,
        )
            .into_response(),
        Err(e) => read_error(e),
    }
}

async fn request(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    json(&state, move |store, conn| crate::requests::load(conn, &store.blobs, &id)?.ok_or(ReadError::NotFound)).await
}

/// Herder runs exist only in the owner's and the agent's namespaces, never in the public one.
async fn herder_runs(State(state): State<AppState>, Extension(scope): Extension<Scope>, Query(params): QueryParams) -> Response {
    json(&state, move |_, conn| {
        let mut page = read::herder::list(conn, &Params(params))?;
        if scope.redact {
            read::redaction::runs(&mut page);
        }
        Ok(page)
    })
    .await
}

async fn herder_run(State(state): State<AppState>, Extension(scope): Extension<Scope>, Path(id): Path<String>) -> Response {
    json(&state, move |store, conn| {
        let mut detail = read::herder::detail(conn, &store.blobs, &id)?;
        if scope.redact {
            read::redaction::run(&mut detail);
        }
        Ok(detail)
    })
    .await
}

async fn search(State(state): State<AppState>, Extension(scope): Extension<Scope>, Query(params): QueryParams) -> Response {
    scoped_json(&state, scope, None, move |_, conn| read::search::results_scoped(conn, &Params(params), scope.public, scope.redact)).await
}

async fn export_session(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let store = state.store.clone();
    let lookup = id.clone();
    let stream_id = match blocking(move || Ok(store.read(|conn| export::session_stream(conn, &lookup))?)).await {
        Ok(Some(stream_id)) => stream_id,
        Ok(None) => return error(StatusCode::NOT_FOUND, "not_found"),
        Err(e) => return internal_error(e),
    };
    let (tx, rx) = tokio::sync::mpsc::channel::<Result<Bytes, std::io::Error>>(4);
    let store = state.store.clone();
    tokio::task::spawn_blocking(move || {
        let mut from = 0;
        loop {
            match export::read_chunk(&store, stream_id, from) {
                Ok((bytes, next)) => {
                    if tx.blocking_send(Ok(Bytes::from(bytes))).is_err() {
                        break;
                    }
                    match next {
                        Some(next) => from = next,
                        None => break,
                    }
                }
                Err(e) => {
                    tracing::error!("exporting session {stream_id}: {e:#}");
                    let _ = tx.blocking_send(Err(std::io::Error::other(e.to_string())));
                    break;
                }
            }
        }
    });
    let body = futures_util::stream::unfold(rx, |mut rx| async move { rx.recv().await.map(|item| (item, rx)) });
    let filename: String = id.chars().filter(|c| c.is_ascii_alphanumeric() || "-_.".contains(*c)).collect();
    (
        [
            (header::CONTENT_TYPE, "application/x-ndjson; charset=utf-8".to_owned()),
            (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{filename}.jsonl\"")),
        ],
        Body::from_stream(body),
    )
        .into_response()
}
