//! The few Google Drive calls Deck Edit makes (Drive API v3), as the signed-in user
//! (google_auth.rs): a file's details, its content (a native Google Slides deck exported as .pptx),
//! a new version of it, and its version history with who saved each one.
//!
//! A call Google answers 401 to is tried once more with a fresh access token.

use axum::body::Bytes;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::drive_progress::Progress;
use crate::error::{AppError, Result};
use crate::google_auth::{api_base, google_error, GoogleAuth};

pub const SLIDES_MIME: &str = "application/vnd.google-apps.presentation";
pub const PPTX_MIME: &str = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
pub const FOLDER_MIME: &str = "application/vnd.google-apps.folder";

/// The details asked for with every file.
const FILE_FIELDS: &str = "id,name,mimeType,md5Checksum,modifiedTime,version,headRevisionId,trashed,webViewLink,size,lastModifyingUser(displayName,emailAddress,me),capabilities(canEdit)";
const REVISION_FIELDS: &str = "revisions(id,modifiedTime,md5Checksum,size,keepForever,lastModifyingUser(displayName,emailAddress,me)),nextPageToken";

#[derive(Debug, Clone, Default, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DriveUser {
    pub display_name: Option<String>,
    pub email_address: Option<String>,
    /// The signed-in user themselves.
    pub me: Option<bool>,
}

impl DriveUser {
    /// "Ann Lee", else the email, else "someone".
    pub fn label(&self) -> String {
        if self.me == Some(true) {
            return "you".into();
        }
        self.display_name.clone().filter(|s| !s.is_empty()).or_else(|| self.email_address.clone()).unwrap_or_else(|| "someone".into())
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Capabilities {
    pub can_edit: Option<bool>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DriveFile {
    pub id: String,
    pub name: String,
    pub mime_type: String,
    /// Uploaded files only (not native Google Docs / Slides).
    pub md5_checksum: Option<String>,
    pub modified_time: Option<String>,
    pub version: Option<String>,
    pub head_revision_id: Option<String>,
    pub trashed: Option<bool>,
    pub web_view_link: Option<String>,
    pub size: Option<String>,
    pub last_modifying_user: Option<DriveUser>,
    pub capabilities: Option<Capabilities>,
}

impl DriveFile {
    /// A native Google Slides deck (read as an exported .pptx; can't be replaced by one).
    pub fn is_native_slides(&self) -> bool {
        self.mime_type == SLIDES_MIME
    }

    /// A Google Docs-editor file other than Slides, or a folder: not something Deck Edit opens.
    pub fn unsupported(&self) -> Option<&'static str> {
        if self.mime_type == FOLDER_MIME {
            return Some("a folder (folders aren't supported yet — pick the files inside)");
        }
        if self.mime_type.starts_with("application/vnd.google-apps.") && !self.is_native_slides() {
            return Some(match self.mime_type.as_str() {
                "application/vnd.google-apps.document" => "a Google Doc (not supported yet)",
                "application/vnd.google-apps.spreadsheet" => "a Google Sheet (not supported yet)",
                "application/vnd.google-apps.shortcut" => "a shortcut (pick the file itself)",
                _ => "a Google file type Deck Edit can't open",
            });
        }
        None
    }

    /// What says "this content changed": the checksum of an uploaded file; a native deck has
    /// none, so its last-modified time.
    pub fn marker(&self) -> String {
        if self.is_native_slides() {
            return self.modified_time.clone().unwrap_or_default();
        }
        self.md5_checksum.clone().or_else(|| self.head_revision_id.clone()).or_else(|| self.version.clone()).unwrap_or_default()
    }

    pub fn can_edit(&self) -> bool {
        self.capabilities.as_ref().and_then(|c| c.can_edit).unwrap_or(false)
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Revision {
    pub id: String,
    pub modified_time: Option<String>,
    pub md5_checksum: Option<String>,
    pub size: Option<String>,
    pub keep_forever: Option<bool>,
    pub last_modifying_user: Option<DriveUser>,
}

pub struct DriveApi<'a> {
    pub auth: &'a GoogleAuth,
    /// Told how far uploads and downloads are.
    progress: Option<Progress>,
}

fn files_url(id: &str) -> String {
    format!("{}/drive/v3/files/{}", api_base(), crate::google_auth::urlencode(id))
}

impl<'a> DriveApi<'a> {
    pub fn new(auth: &'a GoogleAuth) -> Self {
        Self { auth, progress: None }
    }

    /// The same, telling `p` how far its uploads and downloads are.
    pub fn with_progress(auth: &'a GoogleAuth, p: &Progress) -> Self {
        Self { auth, progress: Some(p.clone()) }
    }

    /// `bytes` as a request body — sent in pieces when someone follows the progress.
    fn body(&self, bytes: &Bytes) -> reqwest::Body {
        const PIECE: usize = 64 * 1024;
        let Some(p) = self.progress.clone() else { return bytes.clone().into() };
        let (bytes, total) = (bytes.clone(), bytes.len());
        reqwest::Body::wrap_stream(futures::stream::iter((0..total.div_ceil(PIECE)).map(move |i| {
            let end = ((i + 1) * PIECE).min(total);
            p.at(end as u64, Some(total as u64)); // (told as the piece is handed over: nothing is asked for after the last)
            Ok::<_, std::io::Error>(bytes.slice(i * PIECE..end))
        })))
    }

    /// Send a request with the access token; once more with a fresh token if Google says 401.
    /// Errors carry Google's own message (404 → NotFound, 401/403 sign-in trouble → Unauthorized).
    async fn send(&self, build: impl Fn(&reqwest::Client) -> reqwest::RequestBuilder) -> Result<reqwest::Response> {
        for attempt in 0..2 {
            let token = self.auth.access_token().await?;
            let res = build(&self.auth.http).bearer_auth(&token).send().await.map_err(|e| AppError::Internal(format!("Couldn't reach Google Drive: {e}")))?;
            let status = res.status();
            if status.is_success() {
                return Ok(res);
            }
            if status.as_u16() == 401 && attempt == 0 {
                self.auth.invalidate().await;
                continue;
            }
            let v: Value = res.json().await.unwrap_or(json!({}));
            let msg = google_error(&v, status.canonical_reason().unwrap_or("error"));
            return Err(match status.as_u16() {
                404 => AppError::NotFound(format!("Google Drive: {msg}")),
                401 => AppError::Unauthorized(format!("Google Drive: {msg}")),
                409 | 412 => AppError::Conflict(format!("Google Drive: {msg}")),
                400 => AppError::BadRequest(format!("Google Drive: {msg}")),
                _ => AppError::Internal(format!("Google Drive: {msg}")),
            });
        }
        unreachable!()
    }

    pub async fn get(&self, id: &str) -> Result<DriveFile> {
        let url = files_url(id);
        let res = self.send(|c| c.get(&url).query(&[("fields", FILE_FIELDS), ("supportsAllDrives", "true")])).await?;
        res.json().await.map_err(|e| AppError::Internal(format!("Google Drive: unreadable answer: {e}")))
    }

    async fn bytes(&self, mut res: reqwest::Response) -> Result<Bytes> {
        let cut = |e: reqwest::Error| AppError::Internal(format!("Google Drive: download cut short: {e}"));
        let Some(p) = &self.progress else { return res.bytes().await.map_err(cut) };
        let total = res.content_length();
        let mut out = Vec::with_capacity(total.unwrap_or(0).min(256 * 1024 * 1024) as usize);
        while let Some(piece) = res.chunk().await.map_err(cut)? {
            out.extend_from_slice(&piece);
            p.at(out.len() as u64, total);
        }
        p.at(out.len() as u64, Some(out.len() as u64));
        Ok(out.into())
    }

    /// The file's content now: an uploaded file's bytes, a native Slides deck exported as .pptx.
    /// Drive's export call stops at 10 MB of output ("This file is too large to be exported"); a
    /// bigger deck comes through the file's own export link (what Slides' File → Download uses).
    pub async fn content(&self, f: &DriveFile) -> Result<Bytes> {
        if f.is_native_slides() {
            let url = format!("{}/export", files_url(&f.id));
            return match self.send(|c| c.get(&url).query(&[("mimeType", PPTX_MIME)])).await {
                Ok(res) => self.bytes(res).await,
                Err(e) if e.to_string().contains("too large") => self.export_by_link(&f.id).await,
                Err(e) => Err(e),
            };
        }
        let url = files_url(&f.id);
        self.bytes(self.send(|c| c.get(&url).query(&[("alt", "media"), ("supportsAllDrives", "true")])).await?).await
    }

    /// A native deck as .pptx through its own export link (no 10 MB limit).
    async fn export_by_link(&self, id: &str) -> Result<Bytes> {
        let url = files_url(id);
        let v: Value = self
            .send(|c| c.get(&url).query(&[("fields", "exportLinks"), ("supportsAllDrives", "true")]))
            .await?
            .json()
            .await
            .map_err(|e| AppError::Internal(format!("Google Drive: unreadable answer: {e}")))?;
        let link = v
            .pointer("/exportLinks")
            .and_then(|l| l.get(PPTX_MIME))
            .and_then(Value::as_str)
            .ok_or_else(|| AppError::BadRequest("Google Drive: this deck is too large to export, and it offers no .pptx download link.".into()))?
            .to_string();
        self.bytes(self.send(|c| c.get(&link)).await?).await
    }

    /// A new file in Drive: `bytes` named `name`, in `parent` (a folder the user picked; None: My
    /// Drive's top level), and — `as_mime` — converted on the way in (a .pptx as a Google Slides
    /// deck). Deck Edit can reach what it creates, with the per-file permission too.
    pub async fn create(&self, name: &str, bytes: Bytes, mime: &str, parent: Option<&str>, as_mime: Option<&str>) -> Result<DriveFile> {
        // A resumable upload: the details first (Drive answers with where to send the bytes), then the bytes.
        let url = format!("{}/upload/drive/v3/files", api_base());
        let mut meta = json!({ "name": name });
        if let Some(p) = parent {
            meta["parents"] = json!([p]);
        }
        if let Some(m) = as_mime {
            meta["mimeType"] = json!(m);
        }
        let len = bytes.len().to_string();
        let res = self
            .send(|c| {
                c.post(&url)
                    .query(&[("uploadType", "resumable"), ("supportsAllDrives", "true")])
                    .header("X-Upload-Content-Type", mime)
                    .header("X-Upload-Content-Length", &len)
                    .json(&meta)
            })
            .await?;
        let session = res
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| AppError::Internal("Google Drive didn't start the upload".into()))?
            .to_string();
        let done = self.send(|c| c.put(&session).header(reqwest::header::CONTENT_TYPE, mime).header(reqwest::header::CONTENT_LENGTH, bytes.len()).body(self.body(&bytes))).await?;
        let created: Value = done.json().await.map_err(|e| AppError::Internal(format!("Google Drive: unreadable answer: {e}")))?;
        let id = created.get("id").and_then(Value::as_str).ok_or_else(|| AppError::Internal("Google Drive: the new file has no id".into()))?;
        self.get(id).await
    }

    /// Upload new content as the file's next version (same file, name, link and sharing).
    pub async fn upload(&self, id: &str, bytes: Bytes, mime: &str) -> Result<DriveFile> {
        let url = format!("{}/upload/drive/v3/files/{}", api_base(), crate::google_auth::urlencode(id));
        let res = self
            .send(|c| {
                c.patch(&url)
                    .query(&[("uploadType", "media"), ("supportsAllDrives", "true"), ("fields", FILE_FIELDS)])
                    .header(reqwest::header::CONTENT_TYPE, mime)
                    .header(reqwest::header::CONTENT_LENGTH, bytes.len())
                    .body(self.body(&bytes))
            })
            .await?;
        res.json().await.map_err(|e| AppError::Internal(format!("Google Drive: unreadable answer: {e}")))
    }

    /// The file's versions, oldest first (Drive keeps an uploaded file's for 30 days / 100
    /// versions unless one is kept forever; a native deck's are merged as Google sees fit).
    pub async fn revisions(&self, id: &str) -> Result<Vec<Revision>> {
        let url = format!("{}/revisions", files_url(id));
        let mut out = Vec::new();
        let mut page: Option<String> = None;
        for _ in 0..10 {
            let p = page.clone();
            let res = self
                .send(|c| {
                    let mut q = vec![("fields", REVISION_FIELDS.to_string()), ("pageSize", "200".to_string())];
                    if let Some(t) = &p {
                        q.push(("pageToken", t.clone()));
                    }
                    c.get(&url).query(&q)
                })
                .await?;
            let v: Value = res.json().await.map_err(|e| AppError::Internal(format!("Google Drive: unreadable answer: {e}")))?;
            let list: Vec<Revision> = serde_json::from_value(v.get("revisions").cloned().unwrap_or(json!([]))).unwrap_or_default();
            out.extend(list);
            page = v.get("nextPageToken").and_then(Value::as_str).map(str::to_string);
            if page.is_none() {
                break;
            }
        }
        Ok(out)
    }

    /// One version's content, of an uploaded file. (Not of a native Slides deck: Google answers with
    /// the current deck whatever version is asked for — see drive_cache.rs.)
    pub async fn revision_content(&self, f: &DriveFile, rev: &Revision) -> Result<Bytes> {
        let url = format!("{}/revisions/{}", files_url(&f.id), crate::google_auth::urlencode(&rev.id));
        self.bytes(self.send(|c| c.get(&url).query(&[("alt", "media")])).await?).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn markers_and_kinds() {
        let pptx = DriveFile { mime_type: PPTX_MIME.into(), md5_checksum: Some("abc".into()), modified_time: Some("t1".into()), ..Default::default() };
        assert_eq!(pptx.marker(), "abc");
        assert!(pptx.unsupported().is_none() && !pptx.is_native_slides());
        let slides = DriveFile { mime_type: SLIDES_MIME.into(), modified_time: Some("2026-12-12T10:00:00Z".into()), version: Some("9".into()), ..Default::default() };
        assert_eq!(slides.marker(), "2026-12-12T10:00:00Z");
        assert!(slides.unsupported().is_none() && slides.is_native_slides());
        let doc = DriveFile { mime_type: "application/vnd.google-apps.document".into(), ..Default::default() };
        assert!(doc.unsupported().unwrap().contains("Google Doc"));
        let folder = DriveFile { mime_type: FOLDER_MIME.into(), ..Default::default() };
        assert!(folder.unsupported().unwrap().contains("folder"));
    }

    #[test]
    fn who_saved() {
        assert_eq!(DriveUser { display_name: Some("Ann".into()), ..Default::default() }.label(), "Ann");
        assert_eq!(DriveUser { email_address: Some("a@x.com".into()), ..Default::default() }.label(), "a@x.com");
        assert_eq!(DriveUser { display_name: Some("Me".into()), me: Some(true), ..Default::default() }.label(), "you");
    }
}
