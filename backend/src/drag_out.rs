//! Dragging files out of the app (desktop): a file dragged from the Files list is a real file drag of
//! the file in the project folder — dropped on Finder it's copied, on a browser or Slack it's
//! uploaded, on an app it opens there.
//!
//! A web page can't start one of those itself, so the page asks here as the drag starts and the
//! desktop shell (desktop/src/main.rs, which sets the handler) starts a native drag of the files.
//! In a browser there's no handler: `GET /api/drag-out` says so and the page drags as before.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use axum::extract::{Path as AxPath, State};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::error::{AppError, Result};
use crate::state::AppState;

/// Start a native drag of these files (absolute paths) with this picture (PNG bytes).
pub type DragOutHandler = dyn Fn(Vec<PathBuf>, Vec<u8>) -> std::result::Result<(), String> + Send + Sync;

static HANDLER: OnceLock<Box<DragOutHandler>> = OnceLock::new();

/// The desktop shell's native drag (set once, at startup).
pub fn set_handler(f: impl Fn(Vec<PathBuf>, Vec<u8>) -> std::result::Result<(), String> + Send + Sync + 'static) {
    let _ = HANDLER.set(Box::new(f));
}

pub fn routes() -> Router<AppState> {
    Router::new().route("/drag-out", get(available)).route("/projects/{id}/drag-out", post(drag_out))
}

async fn available() -> Json<Value> {
    Json(json!({ "native": HANDLER.get().is_some() }))
}

#[derive(Deserialize)]
struct DragOutBody {
    /// Project-relative paths of the files (or folders) being dragged.
    paths: Vec<String>,
    /// The drag's picture: a `data:image/png;base64,…` URL.
    image: String,
}

/// The files, as absolute paths inside the project folder (none outside it, all existing).
pub fn resolve_inside(root: &Path, paths: &[String]) -> Result<Vec<PathBuf>> {
    let root = root.canonicalize().map_err(|e| AppError::BadRequest(format!("project folder: {e}")))?;
    let mut out = Vec::new();
    for p in paths {
        let full = root.join(p).canonicalize().map_err(|_| AppError::NotFound(format!("{p} isn't in the project")))?;
        if !full.starts_with(&root) || full == root {
            return Err(AppError::BadRequest(format!("{p} isn't in the project")));
        }
        out.push(full);
    }
    if out.is_empty() {
        return Err(AppError::BadRequest("nothing to drag".into()));
    }
    Ok(out)
}

async fn drag_out(State(state): State<AppState>, AxPath(id): AxPath<String>, Json(body): Json<DragOutBody>) -> Result<Json<Value>> {
    let Some(handler) = HANDLER.get() else {
        return Err(AppError::BadRequest("dragging files out works in the desktop app only".into()));
    };
    let files = resolve_inside(&state.projects.folder(&id)?, &body.paths)?;
    let b64 = body.image.split_once("base64,").map(|(_, b)| b).unwrap_or("");
    let png = base64::engine::general_purpose::STANDARD.decode(b64).map_err(|_| AppError::BadRequest("the drag picture isn't a PNG data URL".into()))?;
    handler(files, png).map_err(AppError::BadRequest)?;
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_files_inside_the_project() {
        let dir = std::env::temp_dir().join(format!("deckedit-dragout-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("sub/a.txt"), "a").unwrap();
        let got = resolve_inside(&dir, &["sub/a.txt".into(), "sub".into()]).unwrap();
        assert!(got[0].ends_with("sub/a.txt") && got[0].is_absolute());
        assert!(resolve_inside(&dir, &["../etc/passwd".into()]).is_err());
        assert!(resolve_inside(&dir, &["missing.txt".into()]).is_err());
        assert!(resolve_inside(&dir, &["".into()]).is_err()); // the project folder itself
        assert!(resolve_inside(&dir, &[]).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
