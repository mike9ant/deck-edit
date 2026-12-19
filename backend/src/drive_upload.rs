//! Uploading new files to Google Drive: files dropped on the project's `GoogleDrive/` folder (from
//! the project, or from Finder) become new Drive files — in My Drive, or a folder picked in
//! Google's picker — and their linked copies land in `GoogleDrive/` like picked files.
//!
//! Two steps, because picking the folder happens in the browser: the page sends each file's bytes
//! to `POST /api/projects/{id}/drive/stage?batch=&name=` (kept in `<data_dir>/drive-staging/<batch>/`),
//! then `POST /api/google/upload-commit {projectId, batch, folderId, convert}` — from the app for
//! My Drive, or from the picker page once a folder is picked — creates them in Drive. A .pptx can be
//! converted to a Google Slides deck on the way in (`convert`); it then comes back as an exported
//! .pptx, like any native deck. Unused batches are removed after a day.
//!
//! Deck Edit may create files with the per-file permission (`drive.file`) and reach them after;
//! a folder picked in the picker is one it may add files to.

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use axum::body::Bytes;
use axum::extract::{Path as AxPath, Query, State};
use axum::routing::post;
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::drive_api::{DriveApi, PPTX_MIME, SLIDES_MIME};
use crate::drive_links::{add_linked_file, safe_name, DRIVE_DIR};
use crate::drive_progress::Progress;
use crate::error::{AppError, Result};
use crate::files::{unique_path, write_atomic};
use crate::state::AppState;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/projects/{id}/drive/stage", post(stage))
        .route("/google/upload-commit", post(commit))
}

const STAGING_TTL: Duration = Duration::from_secs(24 * 60 * 60);

/// A batch's staging folder (the id the page made up: letters, digits, dashes).
fn batch_dir(data_dir: &Path, batch: &str) -> Result<PathBuf> {
    if batch.is_empty() || batch.len() > 64 || !batch.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err(AppError::BadRequest("invalid upload batch".into()));
    }
    Ok(data_dir.join("drive-staging").join(batch))
}

/// Batches nobody committed (a picker tab closed, say): gone after a day.
fn sweep(data_dir: &Path) {
    let Ok(rd) = std::fs::read_dir(data_dir.join("drive-staging")) else { return };
    for e in rd.filter_map(|e| e.ok()) {
        let old = e.metadata().and_then(|m| m.modified()).ok().and_then(|t| SystemTime::now().duration_since(t).ok()).is_some_and(|age| age > STAGING_TTL);
        if old {
            let _ = std::fs::remove_dir_all(e.path());
        }
    }
}

#[derive(Deserialize)]
struct StageQuery {
    batch: String,
    name: String,
}

/// Keep one file to upload (its bytes are the body).
async fn stage(State(state): State<AppState>, AxPath(id): AxPath<String>, Query(q): Query<StageQuery>, body: Bytes) -> Result<Json<Value>> {
    state.projects.get(&id)?;
    let dir = batch_dir(&state.data_dir, &q.batch)?;
    let data_dir = state.data_dir.clone();
    let path = unique_path(&dir.join(safe_name(&q.name)));
    tokio::task::spawn_blocking(move || {
        sweep(&data_dir);
        write_atomic(&path, &body)
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))??;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommitBody {
    project_id: String,
    batch: String,
    /// The Drive folder to put them in; none: My Drive's top level.
    folder_id: Option<String>,
    /// Decks become Google Slides decks.
    #[serde(default)]
    convert: bool,
}

/// What a staged file becomes in Drive: its name there, its type, and the type to convert it to.
fn drive_form(name: &str, convert: bool) -> (String, String, Option<&'static str>) {
    let lower = name.to_lowercase();
    if lower.ends_with(".pptx") {
        if convert {
            return (name[..name.len() - 5].to_string(), PPTX_MIME.to_string(), Some(SLIDES_MIME));
        }
        return (name.to_string(), PPTX_MIME.to_string(), None);
    }
    (name.to_string(), mime_guess::from_path(name).first_or_octet_stream().to_string(), None)
}

/// Create the batch's files in Drive and link them (copies in `GoogleDrive/`).
async fn commit(State(state): State<AppState>, Json(b): Json<CommitBody>) -> Result<Json<Value>> {
    let root = state.projects.folder(&b.project_id)?;
    let dir = batch_dir(&state.data_dir, &b.batch)?;
    let mut names: Vec<PathBuf> = std::fs::read_dir(&dir)
        .map_err(|_| AppError::NotFound("These files were already uploaded, or are gone — drop them on GoogleDrive again.".into()))?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.is_file())
        .collect();
    names.sort();
    let progress = Progress::new(&state, &b.project_id, DRIVE_DIR);
    let api = DriveApi::with_progress(&state.google, &progress);
    let count = names.len() as f64;
    let folder = b.folder_id.as_deref().filter(|f| !f.is_empty());
    let (mut added, mut skipped) = (Vec::new(), Vec::new());
    for (i, path) in names.into_iter().enumerate() {
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let bytes = Bytes::from(tokio::fs::read(&path).await?);
        let (drive_name, mime, convert_to) = drive_form(&name, b.convert);
        // Converted to Slides: half for sending it, half for getting Google's version back.
        let (from, to) = (i as f64 / count, (i + 1) as f64 / count);
        let half = if convert_to.is_some() { (from + to) / 2.0 } else { to };
        progress.expect(bytes.len() as u64);
        progress.stage(&format!("Uploading {name}…"), from, half);
        let f = match api.create(&drive_name, bytes.clone(), &mime, folder, convert_to).await {
            Ok(f) => f,
            // Signed out: keep the batch, so it can be uploaded once signed in.
            Err(e @ AppError::Unauthorized(_)) => return Err(e),
            Err(e) => {
                skipped.push(json!({ "name": name, "why": e.to_string() }));
                continue;
            }
        };
        // A converted deck comes back as Drive exports it (what Get gives later too).
        let local = if f.is_native_slides() {
            progress.stage(&format!("Getting Google’s version of {name}…"), half, to);
            state.drive_cache.content(&api, &f).await?
        } else {
            // Drive's version is these very bytes: kept, so opening it doesn't download it again.
            if let Some(k) = crate::drive_cache::key_now(&f) {
                state.drive_cache.put(&k, &bytes).await;
            }
            bytes
        };
        added.push(add_linked_file(&state, &b.project_id, &root, &f, local).await?);
        let _ = tokio::fs::remove_file(&path).await;
    }
    let _ = tokio::fs::remove_dir(&dir).await;
    state.publish(json!({ "type": "tree", "projectId": b.project_id }));
    state.publish(json!({ "type": "drive", "projectId": b.project_id, "added": added, "uploaded": true }));
    let where_ = if folder.is_some() { "the folder you picked" } else { "My Drive" };
    let mut summary = match added.len() {
        0 => "Nothing was uploaded.".to_string(),
        1 => format!("Uploaded to {where_} in Google Drive — linked in Deck Edit's {DRIVE_DIR}/."),
        n => format!("Uploaded {n} files to {where_} in Google Drive — linked in Deck Edit's {DRIVE_DIR}/."),
    };
    if !skipped.is_empty() {
        summary.push_str(&format!(" Not uploaded: {}.", skipped.len()));
    }
    Ok(Json(json!({ "added": added, "skipped": skipped, "summary": summary })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn how_files_go_to_drive() {
        assert_eq!(drive_form("Board.pptx", false), ("Board.pptx".into(), PPTX_MIME.into(), None));
        assert_eq!(drive_form("Board.PPTX", true), ("Board".into(), PPTX_MIME.into(), Some(SLIDES_MIME)));
        assert_eq!(drive_form("notes.md", true).2, None); // only decks convert
        assert_eq!(drive_form("a.pdf", false).1, "application/pdf");
    }

    #[test]
    fn batch_ids_stay_inside_staging() {
        let d = Path::new("/data");
        assert!(batch_dir(d, "a1-b2").is_ok());
        assert!(batch_dir(d, "../x").is_err() && batch_dir(d, "").is_err() && batch_dir(d, "a/b").is_err());
    }
}
