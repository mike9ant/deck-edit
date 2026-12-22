//! Files from Google Drive in a project: each picked file is downloaded into the project's
//! `GoogleDrive/` folder as an ordinary file (the agent, compare and backups work on it as on any
//! other) and stays linked to its Drive file, so the app can say how the two differ:
//!
//! - `synced` — both as they were at the last sync;
//! - `remote` — changed in Drive since (someone saved a new version): Get from Drive, or review it;
//! - `local`  — changed here since: Send to Drive (a new version of the same Drive file);
//! - `both`   — changed on both sides: review Drive's version against yours first;
//! - `missing` (the local file is gone) / `gone` (deleted in Drive, or no longer shared).
//!
//! A sync point is Drive's content marker then (an uploaded file's checksum; a native Google Slides
//! deck's last-modified time) and the local file's checksum right after. Drive is checked every
//! minute while someone is signed in (and when the page asks).
//!
//! A native Google Slides deck comes as an exported .pptx and can't be sent back (Drive would have
//! to re-import the whole deck) — "Get from Drive" only, for now.
//!
//! At every sync point the content both sides had is kept as the file's *base* (`keep_base`, in
//! `<data_dir>/drive/base/`): a merge of Drive's changes with local ones compares each side with
//! it to tell whose each difference is (three-way; frontend merge3.ts).
//!
//! Drive's version of a file (now, or an older one from its history) can be downloaded into
//! `GoogleDrive/.drive/` — hidden from the file list, read-only in the app — to look at or to
//! compare with the local file.
//!
//! Links are kept per project in `<data_dir>/drive/<project id>.json`.
//!
//! Picking: `GET /api/google/picker` is a page with Google's own file picker; it's opened in the
//! system browser (where the user's Google session is) and posts what was picked to
//! `POST /api/google/picked`.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{Path as AxPath, Query, State};
use axum::response::Html;
use axum::routing::{get, post};
use axum::{Json, Router};
use md5::{Digest, Md5};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::drive_api::{DriveApi, DriveFile};
use crate::drive_progress::Progress;
use crate::error::{AppError, Result};
use crate::files::{resolve_under, unique_path, write_atomic};
use crate::state::AppState;

/// Where picked files land in the project.
pub const DRIVE_DIR: &str = "GoogleDrive";
/// Drive's versions downloaded to look at or compare (hidden from the file list).
pub const COPIES_DIR: &str = "GoogleDrive/.drive";

/// `GoogleDrive/` or anything in it (project-relative). It holds only files added from Drive (and
/// linked to them): nothing new is created or moved in by hand, and its files aren't moved out —
/// until files can be uploaded to Drive, that would make files that look synced but aren't.
pub fn in_drive_dir(rel: &str) -> bool {
    let rel = rel.trim_matches('/');
    rel == DRIVE_DIR || rel.starts_with(&format!("{DRIVE_DIR}/"))
}

/// Why a file-panel change touching `GoogleDrive/` isn't allowed, if it isn't: creating `to`
/// (`from` None), or moving `from` to `to`.
pub fn drive_dir_refusal(from: Option<&str>, to: &str) -> Option<String> {
    let into = in_drive_dir(to);
    match from {
        None if into => Some(format!("{DRIVE_DIR}/ only holds files added from Google Drive — add them with the cloud button above the files.")),
        Some(f) if f.trim_matches('/') == DRIVE_DIR => Some(format!("The {DRIVE_DIR} folder can't be renamed or moved — its files are linked to Google Drive.")),
        Some(f) if in_drive_dir(f) && !into => Some(format!("Files from Google Drive stay in {DRIVE_DIR}/ (they're linked to Drive) — make a copy instead.")),
        Some(f) if !in_drive_dir(f) && into => Some(format!("{DRIVE_DIR}/ only holds files added from Google Drive — add them with the cloud button above the files.")),
        _ => None,
    }
}

/// Drive's side of a file at one moment.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteState {
    /// What changes when the content does (see `DriveFile::marker`).
    pub marker: String,
    pub name: String,
    pub modified_time: Option<String>,
    /// Who saved that version ("you" for the signed-in user).
    pub modified_by: Option<String>,
    pub can_edit: bool,
    pub web_view_link: Option<String>,
    /// In Drive's trash, or not found (deleted, or no longer shared with this account).
    pub gone: bool,
}

impl RemoteState {
    pub fn of(f: &DriveFile) -> Self {
        Self {
            marker: f.marker(),
            name: f.name.clone(),
            modified_time: f.modified_time.clone(),
            modified_by: f.last_modifying_user.as_ref().map(|u| u.label()),
            can_edit: f.can_edit(),
            web_view_link: f.web_view_link.clone(),
            gone: f.trashed == Some(true),
        }
    }
}

/// Drive's version downloaded into `COPIES_DIR`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CopyInfo {
    pub path: String,
    pub marker: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DriveLink {
    /// The local file (project-relative).
    pub path: String,
    pub file_id: String,
    /// Drive's MIME type.
    pub mime_type: String,
    /// A native Google Slides deck (exported as .pptx; can't be sent back yet).
    pub native: bool,
    /// Drive as of the last sync.
    pub synced: RemoteState,
    pub synced_at: String,
    /// The local file's MD5 right after the last sync.
    pub local_md5: String,
    /// Drive as last checked.
    pub remote: RemoteState,
    pub checked_at: Option<String>,
    /// The last check's trouble (offline…), cleared by the next good one.
    pub error: Option<String>,
    /// Drive's current version downloaded to look at / compare.
    pub copy: Option<CopyInfo>,
    /// The local file's MD5 as last computed, by its version token (`etag`): (etag, md5).
    pub local_seen: Option<(String, String)>,
    /// When this native deck was last replaced from here: Google goes on processing the import, and
    /// may touch the deck again a little later (see `finish_push`).
    pub pushed_at: Option<String>,
    /// The sync point (Drive's marker then) whose content is kept as this file's base — the version
    /// both sides started from, for telling whose change each difference is in a merge (`keep_base`).
    pub base_of: Option<String>,
}

#[derive(Default, Serialize, Deserialize)]
struct LinksFile {
    links: Vec<DriveLink>,
}

pub struct DriveLinks {
    dir: PathBuf,
    lock: Mutex<()>,
    /// Files being synced right now, by (project, path): one sync at a time each.
    syncing: Mutex<HashSet<(String, String)>>,
}

/// A file's turn to be synced; over when dropped.
pub struct SyncTurn<'a> {
    links: &'a DriveLinks,
    file: (String, String),
}

impl Drop for SyncTurn<'_> {
    fn drop(&mut self) {
        self.links.syncing.lock().unwrap().remove(&self.file);
    }
}

impl DriveLinks {
    pub fn new(data_dir: &Path) -> Self {
        Self { dir: data_dir.join("drive"), lock: Mutex::new(()), syncing: Mutex::new(HashSet::new()) }
    }

    /// Start syncing a file (None: it's being synced already). Without this, the regular check can
    /// take in Google's version while a send still waits for it, and each then mistakes the other's
    /// work for an edit.
    pub fn sync_turn(&self, pid: &str, path: &str) -> Option<SyncTurn<'_>> {
        let file = (pid.to_string(), path.to_string());
        // (`SyncTurn` only once the turn is had, and the lock released: dropping one takes the lock.)
        let had = self.syncing.lock().unwrap().insert(file.clone());
        had.then(|| SyncTurn { links: self, file })
    }

    fn is_syncing(&self, pid: &str, path: &str) -> bool {
        self.syncing.lock().unwrap().contains(&(pid.to_string(), path.to_string()))
    }

    fn file(&self, pid: &str) -> PathBuf {
        self.dir.join(format!("{pid}.json"))
    }

    /// Where a linked file's base is kept (see `DriveLink::base_of`).
    fn base_file(&self, pid: &str, file_id: &str) -> PathBuf {
        let safe = |s: &str| s.chars().map(|c| if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') { c } else { '_' }).collect::<String>();
        self.dir.join("base").join(safe(pid)).join(safe(file_id))
    }

    fn read(&self, pid: &str) -> Vec<DriveLink> {
        std::fs::read_to_string(self.file(pid)).ok().and_then(|s| serde_json::from_str::<LinksFile>(&s).ok()).map(|f| f.links).unwrap_or_default()
    }

    pub fn load(&self, pid: &str) -> Vec<DriveLink> {
        let _g = self.lock.lock().unwrap();
        self.read(pid)
    }

    /// Change a project's links (read, `f`, written back — one at a time).
    pub fn update<R>(&self, pid: &str, f: impl FnOnce(&mut Vec<DriveLink>) -> R) -> Result<R> {
        let _g = self.lock.lock().unwrap();
        let mut links = self.read(pid);
        let out = f(&mut links);
        if links.is_empty() {
            let _ = std::fs::remove_file(self.file(pid));
        } else {
            write_atomic(&self.file(pid), serde_json::to_string_pretty(&LinksFile { links })?.as_bytes())?;
        }
        Ok(out)
    }

    /// Projects that have linked files.
    pub fn projects(&self) -> Vec<String> {
        std::fs::read_dir(&self.dir)
            .map(|rd| rd.filter_map(|e| e.ok()).filter_map(|e| e.file_name().to_string_lossy().strip_suffix(".json").map(str::to_string)).collect())
            .unwrap_or_default()
    }
}

pub fn md5_hex(bytes: &[u8]) -> String {
    let d = Md5::digest(bytes);
    d.iter().map(|b| format!("{b:02x}")).collect()
}

/// How the local file and Drive differ (see the module comment). `local`: the local file's MD5
/// now (None: it's gone).
pub fn status_of(link: &DriveLink, local: Option<&str>) -> &'static str {
    if link.remote.gone {
        return "gone";
    }
    let Some(local) = local else { return "missing" };
    // An uploaded file with the very same bytes on both sides is in step, however it got there.
    if !link.native && !link.remote.marker.is_empty() && local == link.remote.marker {
        return "synced";
    }
    match (local != link.local_md5, link.remote.marker != link.synced.marker) {
        (false, false) => "synced",
        (false, true) => "remote",
        (true, false) => "local",
        (true, true) => "both",
    }
}

/// The local file's MD5 (None when it's gone), reusing the last one while the file is unchanged.
fn local_md5(root: &Path, link: &mut DriveLink) -> Option<String> {
    let full = resolve_under(root, &link.path).ok()?;
    let etag = crate::files::etag_of(&full)?;
    if let Some((e, m)) = &link.local_seen {
        if *e == etag {
            return Some(m.clone());
        }
    }
    let m = md5_hex(&std::fs::read(&full).ok()?);
    link.local_seen = Some((etag, m.clone()));
    Some(m)
}

/// The page's view of a project's links.
async fn views(state: &AppState, pid: &str) -> Result<Value> {
    let root = state.projects.folder(pid)?;
    let st = state.clone();
    let pid2 = pid.to_string();
    let out = tokio::task::spawn_blocking(move || {
        st.drive_links.update(&pid2, |links| {
            links
                .iter_mut()
                .map(|l| {
                    let local = local_md5(&root, l);
                    let status = status_of(l, local.as_deref());
                    // Same bytes on both sides: that's the new sync point (and its base those bytes).
                    if status == "synced" && (l.synced.marker != l.remote.marker || local.as_deref() != Some(l.local_md5.as_str())) {
                        l.synced = l.remote.clone();
                        l.local_md5 = local.clone().unwrap_or_default();
                        let base = st.drive_links.base_file(&pid2, &l.file_id);
                        let copied = resolve_under(&root, &l.path).ok().is_some_and(|src| {
                            base.parent().is_some_and(|d| std::fs::create_dir_all(d).is_ok()) && std::fs::copy(src, &base).is_ok()
                        });
                        l.base_of = copied.then(|| l.synced.marker.clone());
                    }
                    let copy = l.copy.as_ref().filter(|c| c.marker == l.remote.marker && root.join(&c.path).is_file()).map(|c| c.path.clone());
                    json!({
                        "path": l.path,
                        "fileId": l.file_id,
                        "native": l.native,
                        "status": status,
                        "canSend": !l.native && l.remote.can_edit,
                        // A native deck: its content can be replaced from the .pptx (re-imported).
                        "canReplace": l.native && l.remote.can_edit,
                        "remote": l.remote,
                        "synced": { "modifiedTime": l.synced.modified_time, "modifiedBy": l.synced.modified_by },
                        "syncedAt": l.synced_at,
                        "checkedAt": l.checked_at,
                        "error": l.error,
                        "copyPath": copy,
                    })
                })
                .collect::<Vec<_>>()
        })
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))??;
    Ok(json!({ "signedIn": state.google.signed_in(), "links": out }))
}

/// Ask Drive about every linked file of a project. True when anything about them changed.
pub async fn check(state: &AppState, pid: &str) -> Result<bool> {
    let links = state.drive_links.load(pid);
    if links.is_empty() || !state.google.signed_in() {
        return Ok(false);
    }
    let api = DriveApi::new(&state.google);
    let results = futures::future::join_all(links.iter().map(|l| api.get(&l.file_id))).await;
    if let Some(msg) = results.iter().find_map(|r| match r {
        Err(AppError::Unauthorized(m)) => Some(m.clone()),
        _ => None,
    }) {
        return Err(AppError::Unauthorized(msg));
    }
    // A Slides deck replaced from here minutes ago, touched again in this user's name (Google still
    // processing the import): its version is taken in, as at the push — unless the local file was
    // edited since, which then shows as changed on both sides.
    let mut settled = false;
    for (link, res) in links.iter().zip(&results) {
        let Ok(f) = res else { continue };
        if !link.native || !recently_pushed(link) || !by_me(f) || f.trashed == Some(true) || f.marker() == link.synced.marker {
            continue;
        }
        let Some(_turn) = state.drive_links.sync_turn(pid, &link.path) else { continue };
        // Synced since this check asked Drive: what it was told is old news.
        if state.drive_links.load(pid).iter().any(|l| l.file_id == link.file_id && l.synced_at != link.synced_at) {
            continue;
        }
        let root = state.projects.folder(pid)?;
        match take_in(state, &api, pid, &root, &link.path, f, Some(&link.local_md5)).await {
            Ok(took) => settled |= took,
            Err(e) => tracing::warn!("taking in Drive's version of {} after a push: {e}", link.path),
        }
    }
    let now = chrono::Utc::now().to_rfc3339();
    state.drive_links.update(pid, |all| {
        let mut changed = settled;
        for (link, res) in links.iter().zip(results) {
            let Some(l) = all.iter_mut().find(|x| x.file_id == link.file_id) else { continue };
            // Being synced, or synced since this check asked: the sync knows better.
            if l.synced_at != link.synced_at || state.drive_links.is_syncing(pid, &l.path) {
                continue;
            }
            let before = (l.remote.marker.clone(), l.remote.gone, l.error.clone(), l.remote.name.clone());
            match res {
                Ok(f) => {
                    l.remote = RemoteState::of(&f);
                    l.error = None;
                }
                Err(AppError::NotFound(_)) => {
                    l.remote.gone = true;
                    l.error = None;
                }
                Err(e) => l.error = Some(e.to_string()),
            }
            l.checked_at = Some(now.clone());
            changed |= before != (l.remote.marker.clone(), l.remote.gone, l.error.clone(), l.remote.name.clone());
        }
        changed
    })
}

/// Check Drive every minute while signed in; tell the pages when something changed.
pub async fn poll_loop(state: AppState) {
    let mut tick = tokio::time::interval(Duration::from_secs(60));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    tick.tick().await;
    loop {
        tick.tick().await;
        if !state.google.signed_in() {
            continue;
        }
        for pid in state.drive_links.projects() {
            match check(&state, &pid).await {
                Ok(true) => state.publish(json!({ "type": "drive", "projectId": pid })),
                Err(AppError::Unauthorized(_)) => {
                    state.publish(json!({ "type": "googleAuth" }));
                    break;
                }
                _ => {}
            }
        }
    }
}

/// Linked files follow a rename / move in the file panel.
pub fn paths_moved(state: &AppState, pid: &str, from: &str, to: &str) {
    let moved = |p: &str| -> Option<String> {
        if p == from {
            Some(to.to_string())
        } else {
            p.strip_prefix(&format!("{from}/")).map(|rest| format!("{to}/{rest}"))
        }
    };
    let changed = state
        .drive_links
        .update(pid, |links| {
            let mut any = false;
            for l in links.iter_mut() {
                if let Some(p) = moved(&l.path) {
                    l.path = p;
                    l.local_seen = None;
                    any = true;
                }
            }
            any
        })
        .unwrap_or(false);
    if changed {
        state.publish(json!({ "type": "drive", "projectId": pid }));
    }
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/projects/{id}/drive", get(list))
        .route("/projects/{id}/drive/check", post(check_now))
        .route("/projects/{id}/drive/pull", post(pull))
        .route("/projects/{id}/drive/send", post(send))
        .route("/projects/{id}/drive/copy", post(copy))
        .route("/projects/{id}/drive/revisions", get(revisions))
        .route("/projects/{id}/drive/merged", post(merged))
        .route("/projects/{id}/drive/unlink", post(unlink))
        .route("/google/picker", get(picker_page))
        .route("/google/picked", post(picked))
}

async fn list(State(state): State<AppState>, AxPath(id): AxPath<String>) -> Result<Json<Value>> {
    Ok(Json(views(&state, &id).await?))
}

async fn check_now(State(state): State<AppState>, AxPath(id): AxPath<String>) -> Result<Json<Value>> {
    if check(&state, &id).await? {
        state.publish(json!({ "type": "drive", "projectId": id }));
    }
    Ok(Json(views(&state, &id).await?))
}

fn find(state: &AppState, pid: &str, path: &str) -> Result<DriveLink> {
    state.drive_links.load(pid).into_iter().find(|l| l.path == path).ok_or_else(|| AppError::NotFound(format!("{path} isn't linked to Google Drive")))
}

async fn read_local(root: &Path, rel: &str) -> Result<Option<Vec<u8>>> {
    let full = resolve_under(root, rel)?;
    match tokio::fs::read(&full).await {
        Ok(b) => Ok(Some(b)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

async fn write_file(path: PathBuf, bytes: Bytes) -> Result<()> {
    tokio::task::spawn_blocking(move || write_atomic(&path, &bytes)).await.map_err(|e| AppError::Internal(e.to_string()))??;
    Ok(())
}

/// Record a new sync point: Drive is `f`, the local file is `local_md5`.
fn synced_now(state: &AppState, pid: &str, path: &str, f: &DriveFile, local_md5: String) -> Result<()> {
    let now = chrono::Utc::now().to_rfc3339();
    state.drive_links.update(pid, |links| {
        if let Some(l) = links.iter_mut().find(|l| l.path == path) {
            l.synced = RemoteState::of(f);
            l.remote = l.synced.clone();
            l.local_md5 = local_md5;
            l.synced_at = now.clone();
            l.checked_at = Some(now);
            l.error = None;
            l.local_seen = None;
        }
    })
}

/// Keep `bytes` as the base of the linked file at `path`: what both sides were at the sync point
/// `marker` (Drive's marker then). A merge later tells whose change each difference is by it.
async fn keep_base(state: &AppState, pid: &str, path: &str, marker: &str, bytes: Bytes) {
    let Some(l) = state.drive_links.load(pid).into_iter().find(|l| l.path == path) else { return };
    let file = state.drive_links.base_file(pid, &l.file_id);
    let wrote = tokio::task::spawn_blocking(move || write_atomic(&file, &bytes)).await;
    let ok = matches!(wrote, Ok(Ok(())));
    if !ok {
        tracing::warn!("couldn't keep the base version of {path}: {wrote:?}");
    }
    let _ = state.drive_links.update(pid, |links| {
        if let Some(l) = links.iter_mut().find(|l| l.path == path) {
            l.base_of = ok.then(|| marker.to_string());
        }
    });
}

/// The base of a linked file (see `keep_base`): kept, or — for links from before bases were kept —
/// the version of the last sync point from the download cache or Drive's history. None when it
/// can't be had (an older Slides deck version Deck Edit didn't keep).
async fn base_bytes(state: &AppState, pid: &str, link: &DriveLink) -> Result<Option<Bytes>> {
    if link.base_of.as_deref() == Some(link.synced.marker.as_str()) {
        if let Ok(b) = tokio::fs::read(state.drive_links.base_file(pid, &link.file_id)).await {
            return Ok(Some(Bytes::from(b)));
        }
    }
    if link.synced.marker.is_empty() {
        return Ok(None);
    }
    let api = DriveApi::new(&state.google);
    let f = api.get(&link.file_id).await?;
    if link.native {
        let at = crate::drive_api::Revision { modified_time: Some(link.synced.marker.clone()), ..Default::default() };
        return Ok(state.drive_cache.revision(&api, &f, &at).await.ok());
    }
    if let Some(b) = state.drive_cache.get(&format!("md5-{}", link.synced.marker)).await {
        return Ok(Some(b));
    }
    let revs = api.revisions(&link.file_id).await?;
    match revs.iter().find(|r| r.md5_checksum.as_deref() == Some(link.synced.marker.as_str())) {
        Some(r) => Ok(state.drive_cache.revision(&api, &f, r).await.ok()),
        None => Ok(None),
    }
}

/// How long after a push Google's own touches to a replaced Slides deck are expected.
const PUSH_SETTLES: chrono::TimeDelta = chrono::TimeDelta::minutes(15);

fn recently_pushed(link: &DriveLink) -> bool {
    link.pushed_at
        .as_deref()
        .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
        .is_some_and(|t| chrono::Utc::now().signed_duration_since(t) < PUSH_SETTLES)
}

/// Drive's version was saved by the signed-in user (a push from here counts as theirs).
fn by_me(f: &DriveFile) -> bool {
    f.last_modifying_user.as_ref().is_some_and(|u| u.me == Some(true))
}

/// Make the local file Drive's version `f` (after a backup) and record the two as in step.
/// `only_if`: only while the local file still has this MD5 — false, and nothing written, otherwise.
async fn take_in(state: &AppState, api: &DriveApi<'_>, pid: &str, root: &Path, path: &str, f: &DriveFile, only_if: Option<&str>) -> Result<bool> {
    let bytes = state.drive_cache.content(api, f).await?;
    if read_local(root, path).await?.is_some() {
        let (dd, p, r) = (state.data_dir.clone(), pid.to_string(), root.to_path_buf());
        tokio::task::spawn_blocking(move || crate::backups::create(&dd, &p, &r)).await.map_err(|e| AppError::Internal(e.to_string()))??;
    }
    // Looked at last, right before writing: the download may have taken a while.
    if let Some(md5) = only_if {
        if read_local(root, path).await?.as_deref().map(md5_hex).as_deref() != Some(md5) {
            return Ok(false);
        }
    }
    let md5 = md5_hex(&bytes);
    let full = resolve_under(root, path)?;
    write_file(full.clone(), bytes.clone()).await?;
    if only_if.is_some() {
        // What was just sent, back from Google: the page doesn't mark its slides as changed.
        state.watchers.note_self_write(&full, &crate::files::etag_of(&full).unwrap_or_default(), "drive-push");
    }
    synced_now(state, pid, path, f, md5)?;
    keep_base(state, pid, path, &f.marker(), bytes).await;
    Ok(true)
}

/// The deck once Google is done with an import: its details when two looks in a row agree (or
/// after ~20 s, or as soon as someone else saves it).
async fn wait_until_settled(api: &DriveApi<'_>, up: DriveFile) -> DriveFile {
    let ms = std::env::var("DECKEDIT_DRIVE_SETTLE_MS").ok().and_then(|s| s.trim().parse().ok()).unwrap_or(2000);
    let (mut last, mut same) = (up, 0);
    for _ in 0..10 {
        tokio::time::sleep(Duration::from_millis(ms)).await;
        let Ok(f) = api.get(&last.id).await else { break };
        same = if f.marker() == last.marker() { same + 1 } else { 0 };
        last = f;
        if same >= 2 || !by_me(&last) {
            break;
        }
    }
    last
}

/// After a Slides deck was replaced from the local .pptx (`pushed_md5`): wait for Google's import to
/// finish, then make its result the local file, so both sides are the same deck — later comparisons
/// show what people changed, not what Google's conversion did. False when the local file stays as it
/// was pushed: it was edited meanwhile, someone else saved the deck, or the download failed.
async fn finish_push(state: &AppState, progress: &Progress, pid: &str, root: &Path, path: &str, up: DriveFile, pushed: Bytes) -> Result<bool> {
    progress.stage("Google is converting the deck…", 0.5, 0.5);
    let api = DriveApi::with_progress(&state.google, progress);
    let pushed_md5 = md5_hex(&pushed);
    // In step as of the upload, whatever happens next; the deck as sent is the base until Google's
    // version of it comes back.
    synced_now(state, pid, path, &up, pushed_md5.clone())?;
    keep_base(state, pid, path, &up.marker(), pushed.clone()).await;
    let now = chrono::Utc::now().to_rfc3339();
    state.drive_links.update(pid, |links| {
        if let Some(l) = links.iter_mut().find(|l| l.path == path) {
            l.pushed_at = Some(now);
        }
    })?;
    let f = wait_until_settled(&api, up).await;
    if !by_me(&f) {
        return Ok(false); // someone else's version: shows as newer in Drive at the next check
    }
    progress.stage("Getting Google’s version back…", 0.5, 1.0);
    match take_in(state, &api, pid, root, path, &f, Some(&pushed_md5)).await {
        Ok(true) => Ok(true),
        other => {
            if let Err(e) = other {
                tracing::warn!("Google's version of {path} after a push: {e}");
            }
            synced_now(state, pid, path, &f, pushed_md5)?;
            keep_base(state, pid, path, &f.marker(), pushed).await;
            Ok(false)
        }
    }
}

#[derive(Deserialize)]
struct PathBody {
    path: String,
    /// Pull: replace local changes too.
    #[serde(default)]
    force: bool,
    /// Send to a native Google Slides deck: re-import the whole deck from this .pptx (asked first).
    #[serde(default)]
    replace: bool,
}

fn already_syncing() -> AppError {
    AppError::Conflict("Deck Edit is already syncing this file with Google Drive — try again once that's done.".into())
}

/// Replace the local file with Drive's version (after a backup). Refused when the local file
/// changed since the last sync, unless `force`.
async fn pull(State(state): State<AppState>, AxPath(id): AxPath<String>, Json(b): Json<PathBody>) -> Result<Json<Value>> {
    let root = state.projects.folder(&id)?;
    let _turn = state.drive_links.sync_turn(&id, &b.path).ok_or_else(already_syncing)?;
    let link = find(&state, &id, &b.path)?;
    let progress = Progress::new(&state, &id, &b.path);
    progress.stage("Getting Drive’s version…", 0.0, 1.0);
    let api = DriveApi::with_progress(&state.google, &progress);
    let f = api.get(&link.file_id).await?;
    if f.trashed == Some(true) {
        return Err(AppError::Conflict("It's in Google Drive's trash.".into()));
    }
    let local = read_local(&root, &b.path).await?;
    let local_changed = local.as_deref().is_some_and(|bytes| md5_hex(bytes) != link.local_md5);
    if local_changed && !b.force {
        return Err(AppError::Conflict(format!(
            "You changed {} since it came from Drive — review Drive's version against yours instead, so your changes aren't lost.",
            b.path.rsplit('/').next().unwrap_or(&b.path)
        )));
    }
    progress.expect(local.as_ref().map_or(0, |l| l.len() as u64));
    take_in(&state, &api, &id, &root, &b.path, &f, None).await?;
    state.publish(json!({ "type": "drive", "projectId": id }));
    Ok(Json(views(&state, &id).await?))
}

/// Upload the local file as Drive's next version. Refused when Drive has a version this file
/// doesn't include yet (review it first). A native Google Slides deck only with `replace`: Drive
/// then re-imports the whole deck from the .pptx (same deck, name, link and sharing; Google's
/// conversion applies — comments on slides may come loose, charts become pictures), and what Google
/// made of it becomes the local file too, after a backup (`finish_push`; `tookIn` in the answer).
async fn send(State(state): State<AppState>, AxPath(id): AxPath<String>, Json(b): Json<PathBody>) -> Result<Json<Value>> {
    let root = state.projects.folder(&id)?;
    let _turn = state.drive_links.sync_turn(&id, &b.path).ok_or_else(already_syncing)?;
    let link = find(&state, &id, &b.path)?;
    if link.native && !b.replace {
        return Err(AppError::BadRequest("This is a Google Slides deck in Drive — sending to it replaces the whole deck: use “Replace the Google Slides deck…”.".into()));
    }
    let progress = Progress::new(&state, &id, &b.path);
    let api = DriveApi::with_progress(&state.google, &progress);
    let f = api.get(&link.file_id).await?;
    if !f.can_edit() {
        return Err(AppError::BadRequest("You can only view this file in Google Drive, not change it.".into()));
    }
    let bytes = read_local(&root, &b.path).await?.ok_or_else(|| AppError::NotFound(format!("{} is gone", b.path)))?;
    let md5 = md5_hex(&bytes);
    if f.marker() != link.synced.marker && f.marker() != md5 {
        let by = f.last_modifying_user.as_ref().map(|u| u.label()).unwrap_or_else(|| "someone".into());
        return Err(AppError::Conflict(format!("Drive has a newer version (saved by {by}) — review it against yours first, so their changes aren't lost.")));
    }
    // A native deck gets the .pptx itself (Drive imports it); other files keep their type.
    let mime = if link.native {
        crate::drive_api::PPTX_MIME.to_string()
    } else if f.mime_type.is_empty() {
        mime_guess::from_path(&b.path).first_or_octet_stream().to_string()
    } else {
        f.mime_type.clone()
    };
    let bytes = Bytes::from(bytes);
    progress.expect(bytes.len() as u64); // (what comes back of a Slides deck is about as big)
    // A Slides deck: half for sending it, half for getting Google's version of it back.
    progress.stage("Uploading to Drive…", 0.0, if link.native { 0.5 } else { 1.0 });
    let up = api.upload(&link.file_id, bytes.clone(), &mime).await?;
    let mut took_in = false;
    if link.native {
        took_in = finish_push(&state, &progress, &id, &root, &b.path, up, bytes).await?;
    } else {
        // Drive's newest version is these very bytes.
        if let Some(k) = crate::drive_cache::key_now(&up) {
            state.drive_cache.put(&k, &bytes).await;
        }
        synced_now(&state, &id, &b.path, &up, md5)?;
        keep_base(&state, &id, &b.path, &up.marker(), bytes).await;
    }
    state.publish(json!({ "type": "drive", "projectId": id }));
    let mut out = views(&state, &id).await?;
    out["tookIn"] = json!(took_in);
    Ok(Json(out))
}

/// A Drive time ("2026-12-12T10:05:00.000Z") in local time, with `fmt`.
fn local_time(t: Option<&str>, fmt: &str) -> String {
    t.and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok()).map(|d| d.with_timezone(&chrono::Local).format(fmt).to_string()).unwrap_or_default()
}

/// A name safe for a file: no path separators or colons, not hidden, not empty.
pub(crate) fn safe_name(name: &str) -> String {
    let s: String = name.chars().map(|c| if matches!(c, '/' | '\\' | ':' | '\0') { '-' } else { c }).collect();
    let s = s.trim().trim_start_matches('.').trim().to_string();
    if s.is_empty() { "Untitled".into() } else { s }
}

/// `(stem, ".ext")` of a project path's file name.
fn stem_ext(path: &str) -> (String, String) {
    let name = path.rsplit('/').next().unwrap_or(path);
    match name.rfind('.') {
        Some(i) if i > 0 => (name[..i].to_string(), name[i..].to_string()),
        _ => (name.to_string(), String::new()),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CopyBody {
    path: String,
    /// An older version (from `revisions`); none: Drive's version now.
    revision_id: Option<String>,
    /// The base instead: the version both sides started from (the last sync point's).
    #[serde(default)]
    base: bool,
}

/// Download Drive's version (now, or an older one) into `GoogleDrive/.drive/`, to look at or
/// compare. Returns its path and a label ("Drive · Dec 12, 10:05 · Ann").
async fn copy(State(state): State<AppState>, AxPath(id): AxPath<String>, Json(b): Json<CopyBody>) -> Result<Json<Value>> {
    let root = state.projects.folder(&id)?;
    let link = find(&state, &id, &b.path)?;
    let (stem, ext) = stem_ext(&link.path);
    if b.base {
        let bytes = base_bytes(&state, &id, &link).await?.ok_or_else(|| {
            AppError::NotFound("The version you both started from isn't available (Google only gives out a Slides deck's current version, and Deck Edit didn't keep that one).".into())
        })?;
        let rel = format!("{COPIES_DIR}/{} — base{ext}", safe_name(&stem));
        write_file(resolve_under(&root, &rel)?, bytes).await?;
        let who = link.synced.modified_by.clone().unwrap_or_default();
        let label = format!("Base · {} · {who}", local_time(link.synced.modified_time.as_deref(), "%b %-d, %H:%M"));
        return Ok(Json(json!({ "path": rel, "label": label, "marker": link.synced.marker })));
    }
    let progress = Progress::new(&state, &id, &b.path);
    progress.stage("Downloading Drive’s version…", 0.0, 1.0);
    let api = DriveApi::with_progress(&state.google, &progress);
    if let Some(md) = resolve_under(&root, &link.path).ok().and_then(|p| std::fs::metadata(p).ok()) {
        progress.expect(md.len());
    }
    let f = api.get(&link.file_id).await?;
    let (bytes, rel, label, marker) = match &b.revision_id {
        None => {
            let bytes = state.drive_cache.content(&api, &f).await?;
            let who = f.last_modifying_user.as_ref().map(|u| u.label()).unwrap_or_default();
            let label = format!("Drive · {} · {who}", local_time(f.modified_time.as_deref(), "%b %-d, %H:%M"));
            (bytes, format!("{COPIES_DIR}/{} — Drive{ext}", safe_name(&stem)), label, f.marker())
        }
        Some(rid) => {
            let revs = api.revisions(&link.file_id).await?;
            let rev = revs.iter().find(|r| &r.id == rid).ok_or_else(|| AppError::NotFound("That version is no longer in Drive's history.".into()))?;
            let current = revs.last().is_some_and(|r| r.id == rev.id);
            let bytes = if link.native && current { state.drive_cache.content(&api, &f).await? } else { state.drive_cache.revision(&api, &f, rev).await? };
            let who = rev.last_modifying_user.as_ref().map(|u| u.label()).unwrap_or_default();
            let when = local_time(rev.modified_time.as_deref(), "%Y-%m-%d %H.%M");
            let label = format!("Drive · {} · {who}", local_time(rev.modified_time.as_deref(), "%b %-d, %H:%M"));
            (bytes, format!("{COPIES_DIR}/{} — Drive {when} {}{ext}", safe_name(&stem), safe_name(&who)), label, String::new())
        }
    };
    write_file(resolve_under(&root, &rel)?, bytes).await?;
    if b.revision_id.is_none() {
        state.drive_links.update(&id, |links| {
            if let Some(l) = links.iter_mut().find(|l| l.path == b.path) {
                l.copy = Some(CopyInfo { path: rel.clone(), marker: marker.clone() });
                l.remote = RemoteState::of(&f);
            }
        })?;
        state.publish(json!({ "type": "drive", "projectId": id }));
    }
    Ok(Json(json!({ "path": rel, "label": label, "marker": marker })))
}

#[derive(Deserialize)]
struct PathQuery {
    path: String,
}

/// Drive's versions of a linked file, newest first, with who saved each.
async fn revisions(State(state): State<AppState>, AxPath(id): AxPath<String>, Query(q): Query<PathQuery>) -> Result<Json<Value>> {
    let link = find(&state, &id, &q.path)?;
    let api = DriveApi::new(&state.google);
    let revs = api.revisions(&link.file_id).await?;
    let last = revs.len().saturating_sub(1);
    let out: Vec<Value> = revs
        .iter()
        .enumerate()
        .rev()
        .map(|(i, r)| {
            json!({
                "id": r.id,
                "modifiedTime": r.modified_time,
                "by": r.last_modifying_user.as_ref().map(|u| u.label()),
                "size": r.size.as_deref().and_then(|s| s.parse::<u64>().ok()),
                "keepForever": r.keep_forever.unwrap_or(false),
                "current": i == last,
                // Google doesn't give out older versions of a Slides deck: only those kept can be opened.
                "available": !link.native || i == last || state.drive_cache.has_slides_version(&link.file_id, r),
                // (Uploaded files: the version last synced with the local file.)
                "synced": !link.native && r.md5_checksum.as_deref().is_some_and(|m| m == link.synced.marker),
            })
        })
        .collect();
    Ok(Json(json!({ "revisions": out, "native": link.native })))
}

#[derive(Deserialize)]
struct MergedBody {
    path: String,
    /// The Drive version whose changes the local file now has (`copy`'s marker).
    marker: String,
}

/// The local file now includes Drive's version `marker` (a review took its changes in): that's
/// the Drive side of the sync point; the local side stays as it was, so the merged file shows as
/// changed here — ready to send.
async fn merged(State(state): State<AppState>, AxPath(id): AxPath<String>, Json(b): Json<MergedBody>) -> Result<Json<Value>> {
    let root = state.projects.folder(&id)?;
    let ok = state.drive_links.update(&id, |links| {
        let Some(l) = links.iter_mut().find(|l| l.path == b.path) else { return None };
        if b.marker.is_empty() {
            return None;
        }
        if l.remote.marker == b.marker {
            l.synced = l.remote.clone();
        } else {
            l.synced.marker = b.marker.clone();
        }
        l.synced_at = chrono::Utc::now().to_rfc3339();
        // Drive's version just taken in (downloaded as `copy`) is the next merge's base.
        Some(l.copy.clone().filter(|c| c.marker == b.marker).map(|c| c.path))
    })?;
    let Some(copy) = ok else {
        return Err(AppError::NotFound(format!("{} isn't linked to Google Drive", b.path)));
    };
    match copy.and_then(|c| std::fs::read(root.join(c)).ok()) {
        Some(bytes) => keep_base(&state, &id, &b.path, &b.marker, Bytes::from(bytes)).await,
        None => {
            let _ = state.drive_links.update(&id, |links| links.iter_mut().filter(|l| l.path == b.path).for_each(|l| l.base_of = None));
        }
    }
    state.publish(json!({ "type": "drive", "projectId": id }));
    Ok(Json(views(&state, &id).await?))
}

/// Stop linking a file (it stays in the project; Drive is untouched).
async fn unlink(State(state): State<AppState>, AxPath(id): AxPath<String>, Json(b): Json<PathBody>) -> Result<Json<Value>> {
    let gone = state.drive_links.update(&id, |links| {
        let gone: Vec<String> = links.iter().filter(|l| l.path == b.path).map(|l| l.file_id.clone()).collect();
        links.retain(|l| l.path != b.path);
        gone
    })?;
    for file_id in gone {
        let _ = std::fs::remove_file(state.drive_links.base_file(&id, &file_id));
    }
    state.publish(json!({ "type": "drive", "projectId": id }));
    Ok(Json(views(&state, &id).await?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PickedBody {
    project_id: String,
    files: Vec<PickedFile>,
}

#[derive(Deserialize)]
struct PickedFile {
    id: String,
    #[serde(default)]
    name: String,
}

/// The local name for a Drive file: its name made safe, a native deck with ".pptx".
fn local_name(f: &DriveFile) -> String {
    let name = safe_name(&f.name);
    if f.is_native_slides() && !name.to_lowercase().ends_with(".pptx") {
        return format!("{name}.pptx");
    }
    name
}

/// Put Drive file `f`'s content (`bytes`) into `GoogleDrive/` (a free name) and link the two, in
/// step as of now. Returns the local path. (Picked files; files just uploaded — drive_upload.rs.)
pub(crate) async fn add_linked_file(state: &AppState, pid: &str, root: &Path, f: &DriveFile, bytes: Bytes) -> Result<String> {
    let full = unique_path(&root.join(DRIVE_DIR).join(local_name(f)));
    let rel = full.strip_prefix(root).map(|r| r.to_string_lossy().replace('\\', "/")).unwrap_or_default();
    let md5 = md5_hex(&bytes);
    write_file(full, bytes.clone()).await?;
    // The base for a later merge: what came from Drive.
    let base = state.drive_links.base_file(pid, &f.id);
    let kept = tokio::task::spawn_blocking(move || write_atomic(&base, &bytes)).await.is_ok_and(|r| r.is_ok());
    let now = chrono::Utc::now().to_rfc3339();
    let link = DriveLink {
        base_of: kept.then(|| f.marker()),
        path: rel.clone(),
        file_id: f.id.clone(),
        mime_type: f.mime_type.clone(),
        native: f.is_native_slides(),
        synced: RemoteState::of(f),
        synced_at: now.clone(),
        local_md5: md5,
        remote: RemoteState::of(f),
        checked_at: Some(now),
        ..Default::default()
    };
    state.drive_links.update(pid, |links| links.push(link))?;
    Ok(rel)
}

/// Files picked in Google's picker: downloaded into `GoogleDrive/` and linked.
async fn picked(State(state): State<AppState>, Json(b): Json<PickedBody>) -> Result<Json<Value>> {
    let root = state.projects.folder(&b.project_id)?;
    let progress = Progress::new(&state, &b.project_id, DRIVE_DIR);
    let api = DriveApi::with_progress(&state.google, &progress);
    let existing = state.drive_links.load(&b.project_id);
    let mut added = Vec::new();
    let mut skipped = Vec::new();
    for (i, p) in b.files.iter().enumerate() {
        progress.stage(&format!("Adding {}…", if p.name.is_empty() { "from Google Drive" } else { &p.name }), i as f64 / b.files.len() as f64, (i + 1) as f64 / b.files.len() as f64);
        if let Some(l) = existing.iter().find(|l| l.file_id == p.id) {
            skipped.push(json!({ "name": p.name, "why": format!("already in the project as {}", l.path) }));
            continue;
        }
        let f = match api.get(&p.id).await {
            Ok(f) => f,
            Err(e @ AppError::Unauthorized(_)) => return Err(e),
            Err(e) => {
                skipped.push(json!({ "name": p.name, "why": e.to_string() }));
                continue;
            }
        };
        if let Some(why) = f.unsupported() {
            skipped.push(json!({ "name": f.name, "why": why }));
            continue;
        }
        let bytes = match state.drive_cache.content(&api, &f).await {
            Ok(b) => b,
            Err(e) => {
                skipped.push(json!({ "name": f.name, "why": e.to_string() }));
                continue;
            }
        };
        added.push(add_linked_file(&state, &b.project_id, &root, &f, bytes).await?);
    }
    state.publish(json!({ "type": "tree", "projectId": b.project_id }));
    state.publish(json!({ "type": "drive", "projectId": b.project_id, "added": added }));
    let mut summary = match added.len() {
        0 => "Nothing was added.".to_string(),
        1 => format!("Added {} to Deck Edit.", added[0]),
        n => format!("Added {n} files to {DRIVE_DIR}/ in Deck Edit."),
    };
    if !skipped.is_empty() {
        summary.push_str(&format!(" Skipped {}.", skipped.len()));
    }
    Ok(Json(json!({ "added": added, "skipped": skipped, "summary": summary })))
}

#[derive(Deserialize)]
struct PickerQuery {
    /// Picking the folder for files being uploaded (drive_upload.rs), not files to add.
    upload: Option<String>,
}

/// Google's file picker, in the system browser: files to add, or (`upload`) the folder to upload
/// files to. Signed out: on to signing in, then back here.
async fn picker_page(Query(q): Query<PickerQuery>) -> Html<String> {
    let title = if q.upload.is_some() { "Upload to Google Drive" } else { "Add from Google Drive" };
    crate::google_auth::page(title, PICKER_BODY)
}

const PICKER_BODY: &str = r#"<p id="msg">Opening Google Drive…</p><p id="root" hidden><button id="to-root">Upload to My Drive (top level) instead</button></p><ul id="skipped" class="muted"></ul>
<script>
(async () => {
  const params = new URLSearchParams(location.search)
  const project = params.get('project') || ''
  const upload = params.get('upload')
  const convert = params.get('convert') === '1'
  const msg = (t) => { document.getElementById('msg').textContent = t }
  // Upload mode: the folder picked (null: My Drive's top level) receives the files dropped in Deck Edit.
  const commit = async (folderId) => {
    document.getElementById('root').hidden = true
    msg('Uploading to Google Drive…')
    const res = await fetch('/api/google/upload-commit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId: project, batch: upload, folderId, convert }) })
    const j = await res.json().catch(() => ({}))
    if (!res.ok) { msg(j.error || 'Couldn’t upload the files.'); return }
    msg(j.summary + ' You can close this tab and return to Deck Edit.')
    const ul = document.getElementById('skipped')
    for (const s of j.skipped || []) { const li = document.createElement('li'); li.textContent = (s.name || 'A file') + ': ' + s.why; ul.appendChild(li) }
  }
  try {
    const r = await fetch('/api/google/picker-config')
    if (r.status === 401) { location.href = '/api/google/signin?then=picker&' + params.toString(); return }
    const cfg = await r.json()
    if (!r.ok) { msg(cfg.error || 'Google Drive isn’t set up.'); return }
    await new Promise((ok, fail) => {
      const s = document.createElement('script')
      s.src = 'https://apis.google.com/js/api.js'
      s.onload = ok
      s.onerror = () => fail(new Error('Couldn’t load Google’s file picker — are you online?'))
      document.head.appendChild(s)
    })
    await new Promise((ok) => gapi.load('picker', ok))
    const P = google.picker
    // A list (name, owner, modified), not a grid of previews: previews load with the browser's own
    // Google cookies, which are often blocked here (third-party) or for another signed-in account.
    const view = () => new P.DocsView(P.ViewId.DOCS).setMode(P.DocsViewMode.LIST).setSelectFolderEnabled(false)
    const mine = view().setIncludeFolders(true).setOwnedByMe(true)
    const shared = view().setIncludeFolders(true).setOwnedByMe(false)
    const drives = view().setIncludeFolders(true).setEnableDrives(true)
    const recent = view()
    if (upload) {
      const FOLDER = 'application/vnd.google-apps.folder'
      const folders = () => new P.DocsView(P.ViewId.FOLDERS).setMode(P.DocsViewMode.LIST).setIncludeFolders(true).setSelectFolderEnabled(true).setMimeTypes(FOLDER)
      const root = document.getElementById('root')
      root.hidden = false
      document.getElementById('to-root').onclick = () => void commit(null)
      msg('Pick the folder to upload to.')
      new P.PickerBuilder()
        .addView(folders().setOwnedByMe(true)).addView(folders().setEnableDrives(true)).addView(folders().setOwnedByMe(false))
        .enableFeature(P.Feature.SUPPORT_DRIVES)
        .setOAuthToken(cfg.accessToken).setDeveloperKey(cfg.apiKey).setAppId(cfg.appId)
        .setOrigin(location.origin).setTitle('Upload to which folder?' + (cfg.email ? ' — ' + cfg.email : ''))
        .setCallback((d) => {
          const action = d[P.Response.ACTION]
          if (action === P.Action.CANCEL) { msg('No folder picked — nothing uploaded yet.'); return }
          if (action === P.Action.PICKED) void commit(d[P.Response.DOCUMENTS][0][P.Document.ID])
        })
        .build().setVisible(true)
      return
    }
    new P.PickerBuilder()
      .addView(recent).addView(mine).addView(shared).addView(drives)
      .enableFeature(P.Feature.MULTISELECT_ENABLED).enableFeature(P.Feature.SUPPORT_DRIVES)
      .setOAuthToken(cfg.accessToken).setDeveloperKey(cfg.apiKey).setAppId(cfg.appId)
      .setOrigin(location.origin).setTitle('Add to Deck Edit' + (cfg.email ? ' — ' + cfg.email : ''))
      .setCallback(async (d) => {
        const action = d[P.Response.ACTION]
        if (action === P.Action.CANCEL) { msg('Nothing added. You can close this tab.'); return }
        if (action !== P.Action.PICKED) return
        const files = d[P.Response.DOCUMENTS].map((x) => ({ id: x[P.Document.ID], name: x[P.Document.NAME] }))
        msg('Adding ' + files.length + ' file' + (files.length === 1 ? '' : 's') + ' to Deck Edit…')
        const res = await fetch('/api/google/picked', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId: project, files }) })
        const j = await res.json().catch(() => ({}))
        if (!res.ok) { msg(j.error || 'Couldn’t add the files.'); return }
        msg(j.summary + ' You can close this tab and return to Deck Edit.')
        const ul = document.getElementById('skipped')
        for (const s of j.skipped || []) { const li = document.createElement('li'); li.textContent = (s.name || 'A file') + ': ' + s.why; ul.appendChild(li) }
      })
      .build().setVisible(true)
  } catch (e) { msg(e.message || String(e)) }
})()
</script>"#;

#[cfg(test)]
mod tests {
    use super::*;

    fn link(native: bool, synced: &str, remote: &str, local_md5: &str) -> DriveLink {
        DriveLink {
            path: "GoogleDrive/a.pptx".into(),
            native,
            synced: RemoteState { marker: synced.into(), ..Default::default() },
            remote: RemoteState { marker: remote.into(), ..Default::default() },
            local_md5: local_md5.into(),
            ..Default::default()
        }
    }

    #[test]
    fn statuses() {
        assert_eq!(status_of(&link(false, "d1", "d1", "l1"), Some("l1")), "synced");
        assert_eq!(status_of(&link(false, "d1", "d2", "l1"), Some("l1")), "remote");
        assert_eq!(status_of(&link(false, "d1", "d1", "l1"), Some("l2")), "local");
        assert_eq!(status_of(&link(false, "d1", "d2", "l1"), Some("l2")), "both");
        // The same bytes on both sides (an uploaded file): in step.
        assert_eq!(status_of(&link(false, "d1", "d2", "l1"), Some("d2")), "synced");
        // A native deck's marker is a time, never a checksum.
        assert_eq!(status_of(&link(true, "t1", "t2", "l1"), Some("l1")), "remote");
        assert_eq!(status_of(&link(false, "d1", "d1", "l1"), None), "missing");
        let mut gone = link(false, "d1", "d1", "l1");
        gone.remote.gone = true;
        assert_eq!(status_of(&gone, Some("l1")), "gone");
    }

    #[test]
    fn googles_own_touches_are_expected_only_after_a_push() {
        let mut l = link(true, "t1", "t2", "l1");
        assert!(!recently_pushed(&l));
        l.pushed_at = Some((chrono::Utc::now() - chrono::TimeDelta::minutes(2)).to_rfc3339());
        assert!(recently_pushed(&l));
        l.pushed_at = Some((chrono::Utc::now() - chrono::TimeDelta::hours(1)).to_rfc3339());
        assert!(!recently_pushed(&l));
    }

    #[test]
    fn the_drive_folder_is_kept_to_drive_files() {
        assert!(in_drive_dir("GoogleDrive") && in_drive_dir("GoogleDrive/a.pptx") && !in_drive_dir("GoogleDriveOld/a.pptx") && !in_drive_dir("a.pptx"));
        assert!(drive_dir_refusal(None, "GoogleDrive/new folder").is_some()); // a new folder / an upload into it
        assert!(drive_dir_refusal(None, "decks/x.pptx").is_none());
        assert!(drive_dir_refusal(Some("decks/x.pptx"), "GoogleDrive/x.pptx").is_some()); // moving in
        assert!(drive_dir_refusal(Some("GoogleDrive/x.pptx"), "decks/x.pptx").unwrap().contains("copy")); // moving out
        assert!(drive_dir_refusal(Some("GoogleDrive/x.pptx"), "GoogleDrive/y.pptx").is_none()); // renaming in place
        assert!(drive_dir_refusal(Some("GoogleDrive"), "Drive files").is_some()); // the folder itself
    }

    #[test]
    fn names() {
        assert_eq!(safe_name("Q4 / Q1: plan"), "Q4 - Q1- plan");
        assert_eq!(safe_name(".hidden"), "hidden");
        assert_eq!(safe_name("  "), "Untitled");
        assert_eq!(stem_ext("GoogleDrive/Deck v2.pptx"), ("Deck v2".into(), ".pptx".into()));
        assert_eq!(stem_ext("README"), ("README".into(), String::new()));
        let native = DriveFile { name: "Board deck".into(), mime_type: crate::drive_api::SLIDES_MIME.into(), ..Default::default() };
        assert_eq!(local_name(&native), "Board deck.pptx");
        let pptx = DriveFile { name: "Board.pptx".into(), mime_type: crate::drive_api::PPTX_MIME.into(), ..Default::default() };
        assert_eq!(local_name(&pptx), "Board.pptx");
    }

    #[test]
    fn one_sync_at_a_time_per_file() {
        let dir = tempfile::tempdir().unwrap();
        let store = DriveLinks::new(dir.path());
        let turn = store.sync_turn("p", "a.pptx").unwrap();
        assert!(store.sync_turn("p", "a.pptx").is_none() && store.is_syncing("p", "a.pptx"));
        assert!(store.sync_turn("p", "b.pptx").is_some() && store.sync_turn("q", "a.pptx").is_some());
        drop(turn);
        assert!(store.sync_turn("p", "a.pptx").is_some() && !store.is_syncing("p", "a.pptx"));
    }

    #[test]
    fn links_are_kept_per_project() {
        let dir = tempfile::tempdir().unwrap();
        let store = DriveLinks::new(dir.path());
        store.update("p1", |l| l.push(link(false, "a", "a", "x"))).unwrap();
        assert_eq!(store.load("p1").len(), 1);
        assert!(store.load("p2").is_empty());
        assert_eq!(store.projects(), vec!["p1".to_string()]);
        store.update("p1", |l| l.clear()).unwrap();
        assert!(store.projects().is_empty()); // no file left for a project without links
    }

    #[test]
    fn md5_matches_drive() {
        assert_eq!(md5_hex(b"hello"), "5d41402abc4b2a76b9719d911017c592");
    }
}
