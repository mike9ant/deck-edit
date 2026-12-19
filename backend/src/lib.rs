//! Deck Edit backend: a local server for the slide/PDF editor.
//!
//! Serves the built frontend plus a JSON API under `/api`: projects (a folder +
//! chats), the folder tree and raw file read/write, live file-change events,
//! slide notes, agent chats running the Claude Code CLI, per-turn backups, and
//! an MCP endpoint the agent calls back into.
//!
//! Run by the `deck-edit` binary (`./run.sh`, port 3101) and, in-process, by
//! the desktop app (`desktop/`), which shows it in its own window.

mod agent_access;
mod agent_locks;
mod backups;
mod cache_check;
mod chat;
mod chat_images;
mod claude_cli;
mod clipboard;
mod conversation_split;
mod conversations;
/// Dragging files out to other apps (the desktop shell sets the native drag).
pub mod drag_out;
mod drive_api;
mod drive_cache;
mod drive_links;
mod drive_progress;
mod drive_upload;
mod error;
mod events;
mod file_ops;
mod files;
mod google_auth;
mod local_only;
pub mod login_path;
mod mcp;
mod notes;
mod permissions;
mod proc_tree;
mod projects;
mod python_env;
mod settings;
mod state;
mod watcher;
mod web_screen;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use axum::extract::DefaultBodyLimit;
use axum::routing::get;
use axum::{Json, Router};
use tokio::sync::oneshot;
use tower_http::services::{ServeDir, ServeFile};

use crate::state::AppState;

pub struct ServerConfig {
    /// Projects, chats, settings, backups, logs (`~/.deck-edit`).
    pub data_dir: PathBuf,
    /// The built frontend (`frontend/dist`).
    pub frontend_dist: PathBuf,
    /// Set up a Python env in `<data dir>/venv` (in the background) when none
    /// is found — the desktop app, which may run without the repo's `.venv`.
    pub provision_python: bool,
}

/// The repo checkout this was built from.
/// How long the browser may keep the app's own files. The page (index.html, and anything else
/// outside assets/) is checked again every time — without this, the desktop app's web view kept
/// using a page from before a rebuild, and so the old code, for hours. Build files (assets/, named
/// by a hash of their content) never change: kept for good. The API is left as it is.
async fn cache_policy(req: axum::extract::Request, next: axum::middleware::Next) -> axum::response::Response {
    use axum::http::{header, HeaderValue};
    let path = req.uri().path();
    let (api, assets) = (path.starts_with("/api/"), path.starts_with("/assets/"));
    let mut res = next.run(req).await;
    if !api && !res.headers().contains_key(header::CACHE_CONTROL) {
        let policy = if assets && res.status().is_success() { "public, max-age=31536000, immutable" } else { "no-cache" };
        res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static(policy));
    }
    res
}

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

/// The checkout's built frontend (the dev server's, and the desktop app's in debug builds).
pub fn repo_frontend_dist() -> PathBuf {
    repo_root().join("frontend/dist")
}

/// `DECKEDIT_DATA_DIR`, else `~/.deck-edit`. Data under an earlier name
/// (`~/.ppt-edit`, `~/.pdf-edit`) is moved there the first time.
pub fn default_data_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("DECKEDIT_DATA_DIR") {
        return PathBuf::from(dir);
    }
    let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
    let dir = home.join(".deck-edit");
    if !dir.exists() {
        if let Some(old) = [".ppt-edit", ".pdf-edit"].iter().map(|n| home.join(n)).find(|p| p.is_dir()) {
            let _ = std::fs::rename(&old, &dir);
        }
    }
    dir
}

/// Log to stderr, or (the desktop app) append to `log_file`.
pub fn init_logging(log_file: Option<&Path>) {
    let filter = tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "deck_edit=info,tower_http=warn".into());
    let file = log_file.and_then(|p| {
        if let Some(dir) = p.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        std::fs::OpenOptions::new().create(true).append(true).open(p).ok()
    });
    match file {
        Some(f) => tracing_subscriber::fmt().with_env_filter(filter).with_ansi(false).with_writer(Mutex::new(f)).init(),
        None => tracing_subscriber::fmt().with_env_filter(filter).init(),
    }
}

/// Serve on `listener` until the process ends. `ready` fires once the server is
/// about to accept requests (the desktop app then points its window at it).
pub async fn run_server(listener: std::net::TcpListener, config: ServerConfig, ready: Option<oneshot::Sender<()>>) -> anyhow::Result<()> {
    let ServerConfig { data_dir, frontend_dist, provision_python } = config;
    std::fs::create_dir_all(&data_dir)?;
    listener.set_nonblocking(true)?;
    let addr = listener.local_addr()?;

    let python = Arc::new(python_env::PythonEnv::locate(&data_dir, &repo_root()));
    if python.bin().is_none() {
        if provision_python {
            python.clone().provision(data_dir.clone());
        } else {
            tracing::warn!("no Python env found (.venv) — run `./run.sh setup` so the agent has python-pptx");
        }
    }

    let (events, _) = tokio::sync::broadcast::channel(4096);
    let state = AppState {
        data_dir: data_dir.clone(),
        port: addr.port(),
        token: uuid::Uuid::new_v4().to_string(),
        python,
        projects: Arc::new(projects::ProjectStore::load(&data_dir)),
        watchers: Arc::new(watcher::WatcherRegistry::default()),
        events,
        chats: Arc::new(chat::ChatRegistry::load(&data_dir)),
        perms: Arc::new(permissions::Permissions::default()),
        locks: Arc::new(agent_locks::AgentLocks::default()),
        notes: Arc::new(notes::NotesStore::new(&data_dir)),
        settings: Arc::new(settings::SettingsStore::load(&data_dir)),
        conversations: Arc::new(conversations::ConversationIndex::default()),
        views: Arc::new(Mutex::new(HashMap::new())),
        deck_maps: Arc::new(Mutex::new(HashMap::new())),
        screenshots: Arc::new(Mutex::new(HashMap::new())),
        google: Arc::new(google_auth::GoogleAuth::new(&data_dir)),
        drive_links: Arc::new(drive_links::DriveLinks::new(&data_dir)),
        drive_cache: Arc::new(drive_cache::DriveCache::new(&data_dir)),
    };

    // Turns cut short by the app quitting: work out what they changed (they can be resumed with a new message).
    tokio::spawn(chat::settle_interrupted(state.clone()));
    // Linked Google Drive files: is there a newer version in Drive?
    tokio::spawn(drive_links::poll_loop(state.clone()));

    let api = Router::new()
        .route("/health", get(|| async { Json(serde_json::json!({ "ok": true })) }))
        .merge(projects::routes())
        .merge(files::routes())
        .merge(file_ops::routes())
        .merge(events::routes())
        .merge(notes::routes())
        .merge(chat::routes())
        .merge(permissions::routes())
        .merge(mcp::routes())
        .merge(settings::routes())
        .merge(conversations::routes())
        .merge(clipboard::routes())
        .merge(drag_out::routes())
        .merge(google_auth::routes())
        .merge(drive_links::routes())
        .merge(drive_upload::routes());

    let static_files = ServeDir::new(&frontend_dist).not_found_service(ServeFile::new(frontend_dist.join("index.html")));

    let app = Router::new()
        .nest("/api", api)
        .fallback_service(static_files)
        .layer(axum::middleware::from_fn(cache_policy))
        .layer(DefaultBodyLimit::max(512 * 1024 * 1024))
        .layer(axum::middleware::from_fn(local_only::guard))
        .with_state(state);

    let listener = tokio::net::TcpListener::from_std(listener)?;
    tracing::info!("Deck Edit listening on http://{addr} (data: {}, frontend: {})", data_dir.display(), frontend_dist.display());
    if let Some(ready) = ready {
        let _ = ready.send(());
    }
    axum::serve(listener, app).await?;
    Ok(())
}
