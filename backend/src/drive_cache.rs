//! Drive versions already downloaded, kept so the same version isn't downloaded again (Get, Open /
//! Compare / Merge with Drive's version, the version history, uploads just sent).
//!
//! A version is known exactly before downloading it:
//! - an uploaded file (a .pptx, a PDF…): by Drive's MD5 checksum of its bytes — the same bytes
//!   are one entry, whichever version of whichever file they are (Drive's version now, an entry of
//!   its history, what Deck Edit just sent);
//! - a native Google Slides deck (exported as .pptx, no checksum): by when it was last modified.
//!
//! Older versions of a Slides deck: Google doesn't give them out. Its export link for an old version
//! answers with the deck as it is *now* (and `files.download` takes a version only for uploaded
//! files, Docs and Sheets). So the only true copies are the ones downloaded while they were the
//! current version; those are kept with their version id too, and the history offers just them.
//!
//! In `<data_dir>/drive-cache/`, outside the project (the agent never sees it); the least recently
//! used go first past a size cap (1 GB, or `DECKEDIT_DRIVE_CACHE_MB`).

use std::path::{Path, PathBuf};
use std::time::SystemTime;

use axum::body::Bytes;

use crate::drive_api::{DriveApi, DriveFile, Revision};
use crate::error::{AppError, Result};

pub struct DriveCache {
    dir: PathBuf,
    max_bytes: u64,
}

/// A cache file name from a key (letters, digits, `-`, `_`, `.` only).
fn file_name(key: &str) -> String {
    key.chars().map(|c| if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') { c } else { '_' }).collect()
}

/// What identifies an uploaded file's version now (None: a Slides deck, or nothing to key it by).
pub fn key_now(f: &DriveFile) -> Option<String> {
    f.md5_checksum.as_ref().filter(|_| !f.is_native_slides()).map(|m| format!("md5-{m}"))
}

type Time = chrono::DateTime<chrono::FixedOffset>;

fn time(t: Option<&str>) -> Option<Time> {
    chrono::DateTime::parse_from_rfc3339(t?).ok()
}

/// A kept version of Slides deck `id`, from its file name (`slides-<id>-r<version>-at-<modified>`;
/// without the version when it wasn't known): its version id and when the deck was last modified.
fn slides_entry(name: &str, id: &str) -> Option<(Option<String>, Time)> {
    let rest = name.strip_prefix(&file_name(&format!("slides-{id}-")))?;
    let (rev, at) = match rest.strip_prefix("at-") {
        Some(at) => (None, at),
        None => rest.strip_prefix('r')?.rsplit_once("-at-").map(|(r, at)| (Some(r.to_string()), at))?,
    };
    Some((rev, time(Some(&at.replace('_', ":")))?))
}

impl DriveCache {
    pub fn new(data_dir: &Path) -> Self {
        let mb = std::env::var("DECKEDIT_DRIVE_CACHE_MB").ok().and_then(|s| s.trim().parse::<u64>().ok()).unwrap_or(1024);
        let dir = data_dir.join("drive-cache");
        // Kept before it was known that Google answers with the current deck for any old version:
        // not what their names say.
        for e in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            let n = e.file_name().to_string_lossy().into_owned();
            if n.starts_with("slides-") && n.contains("-rev-") && !n.contains("-at-") {
                let _ = std::fs::remove_file(e.path());
            }
        }
        Self { dir, max_bytes: mb * 1024 * 1024 }
    }

    fn path(&self, key: &str) -> PathBuf {
        self.dir.join(file_name(key))
    }

    /// The bytes kept under `key`, if any (marked as just used).
    pub async fn get(&self, key: &str) -> Option<Bytes> {
        let p = self.path(key);
        let bytes = tokio::fs::read(&p).await.ok()?;
        let _ = std::fs::File::options().append(true).open(&p).and_then(|f| f.set_modified(SystemTime::now()));
        Some(Bytes::from(bytes))
    }

    /// Keep `bytes` under `key`, then trim the cache to its cap. Bytes kept by checksum must have
    /// it (a download cut short is never kept).
    pub async fn put(&self, key: &str, bytes: &Bytes) {
        if let Some(m) = key.strip_prefix("md5-") {
            if crate::drive_links::md5_hex(bytes) != m {
                return;
            }
        }
        let (path, dir, max, bytes) = (self.path(key), self.dir.clone(), self.max_bytes, bytes.clone());
        let _ = tokio::task::spawn_blocking(move || {
            if crate::files::write_atomic(&path, &bytes).is_ok() {
                prune(&dir, max);
            }
        })
        .await;
    }

    /// The kept version of Slides deck `id` that `pick` accepts (the latest, if several).
    fn find_slides(&self, id: &str, pick: impl Fn(Option<&str>, Time) -> bool) -> Option<String> {
        std::fs::read_dir(&self.dir)
            .ok()?
            .flatten()
            .filter_map(|e| {
                let name = e.file_name().to_string_lossy().into_owned();
                let (rev, at) = slides_entry(&name, id)?;
                pick(rev.as_deref(), at).then_some((at, name))
            })
            .max()
            .map(|(_, name)| name)
    }

    /// The true copy of an older version of Slides deck `id`, if it was downloaded while it was the
    /// current one (and nothing was added to that version afterwards).
    fn kept_slides(&self, id: &str, rev: &Revision) -> Option<String> {
        let modified = time(rev.modified_time.as_deref())?;
        self.find_slides(id, |r, at| at == modified || (r == Some(file_name(&rev.id).as_str()) && at >= modified))
    }

    /// Whether an older version of Slides deck `id` can be opened (see the module comment).
    pub fn has_slides_version(&self, id: &str, rev: &Revision) -> bool {
        self.kept_slides(id, rev).is_some()
    }

    /// Drive's version of `f` now: from the cache, else downloaded (and kept).
    pub async fn content(&self, api: &DriveApi<'_>, f: &DriveFile) -> Result<Bytes> {
        if f.is_native_slides() {
            return self.slides_now(api, f).await;
        }
        let key = key_now(f);
        if let Some(k) = &key {
            if let Some(b) = self.get(k).await {
                return Ok(b);
            }
        }
        let bytes = api.content(f).await?;
        if let Some(k) = &key {
            self.put(k, &bytes).await;
        }
        Ok(bytes)
    }

    async fn slides_now(&self, api: &DriveApi<'_>, f: &DriveFile) -> Result<Bytes> {
        let modified = time(f.modified_time.as_deref());
        if let Some(name) = modified.and_then(|m| self.find_slides(&f.id, |_, at| at == m)) {
            if let Some(b) = self.get(&name).await {
                return Ok(b);
            }
        }
        let bytes = api.content(f).await?;
        // Kept only if the deck is still the one asked about (a save during the export would put
        // the newer deck under the older version's name), with the version it is.
        let revs = api.revisions(&f.id).await;
        if api.get(&f.id).await.is_ok_and(|now| now.marker() == f.marker()) {
            let rev = revs.ok().and_then(|r| r.last().map(|r| format!("r{}-", r.id))).unwrap_or_default();
            self.put(&format!("slides-{}-{rev}at-{}", f.id, f.marker()), &bytes).await;
        }
        Ok(bytes)
    }

    /// A version from `f`'s history: from the cache, else downloaded (and kept). An older version of
    /// a Slides deck only if it was kept.
    pub async fn revision(&self, api: &DriveApi<'_>, f: &DriveFile, rev: &Revision) -> Result<Bytes> {
        if f.is_native_slides() {
            if let Some(name) = self.kept_slides(&f.id, rev) {
                if let Some(b) = self.get(&name).await {
                    return Ok(b);
                }
            }
            return Err(AppError::BadRequest(
                "Google only gives out the current version of a Google Slides deck, so this older one can't be opened here. In Google Slides: File → Version history → pick the version → ⋮ → Make a copy, then add that copy with “Add from Google Drive”.".into(),
            ));
        }
        let key = rev.md5_checksum.as_ref().map(|m| format!("md5-{m}"));
        if let Some(k) = &key {
            if let Some(b) = self.get(k).await {
                return Ok(b);
            }
        }
        let bytes = api.revision_content(f, rev).await?;
        if let Some(k) = &key {
            self.put(k, &bytes).await;
        }
        Ok(bytes)
    }
}

/// Remove the least recently used entries until the cache fits in `max` bytes.
fn prune(dir: &Path, max: u64) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut entries: Vec<(SystemTime, u64, PathBuf)> = rd
        .filter_map(|e| e.ok())
        .filter(|e| !e.file_name().to_string_lossy().starts_with('.'))
        .filter_map(|e| {
            let m = e.metadata().ok()?;
            Some((m.modified().ok()?, m.len(), e.path()))
        })
        .collect();
    let mut total: u64 = entries.iter().map(|(_, len, _)| len).sum();
    entries.sort_by_key(|(t, _, _)| *t);
    for (_, len, path) in entries {
        if total <= max {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            total -= len;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drive_api::{PPTX_MIME, SLIDES_MIME};

    fn rev(id: &str, at: &str) -> Revision {
        Revision { id: id.into(), modified_time: Some(at.into()), ..Default::default() }
    }

    #[test]
    fn uploaded_files_are_keyed_by_their_bytes() {
        let pptx = DriveFile { id: "a".into(), mime_type: PPTX_MIME.into(), md5_checksum: Some("abc".into()), ..Default::default() };
        assert_eq!(key_now(&pptx).as_deref(), Some("md5-abc"));
        assert!(key_now(&DriveFile { mime_type: PPTX_MIME.into(), ..Default::default() }).is_none());
        assert!(key_now(&DriveFile { mime_type: SLIDES_MIME.into(), md5_checksum: Some("abc".into()), ..Default::default() }).is_none());
    }

    #[test]
    fn only_slides_versions_downloaded_while_current_are_offered() {
        let dir = tempfile::tempdir().unwrap();
        let kept = dir.path().join("drive-cache");
        std::fs::create_dir_all(&kept).unwrap();
        let touch = |n: &str| std::fs::write(kept.join(file_name(n)), b"x").unwrap();
        touch("slides-a-b_c-r7-at-2026-12-18T10:00:05.000Z");
        touch("slides-a-b_c-at-2026-12-17T09:00:00.000Z"); // kept before versions were noted
        touch("slides-a-b_c-rev-3"); // what Google answered for an old version: the deck of that moment
        let c = DriveCache::new(dir.path());
        assert!(!kept.join("slides-a-b_c-rev-3").exists() && std::fs::read_dir(&kept).unwrap().count() == 2);
        assert!(c.has_slides_version("a-b_c", &rev("7", "2026-12-18T10:00:00.000Z"))); // (touched by Google after)
        assert!(!c.has_slides_version("a-b_c", &rev("7", "2026-12-18T10:30:00.000Z"))); // edited on since
        assert!(c.has_slides_version("a-b_c", &rev("2", "2026-12-17T09:00:00.000Z")));
        assert!(!c.has_slides_version("a-b_c", &rev("3", "2026-12-17T12:00:00.000Z")));
        assert!(!c.has_slides_version("other", &rev("7", "2026-12-18T10:00:00.000Z")));
    }

    #[test]
    fn the_least_recently_used_go_first() {
        let dir = tempfile::tempdir().unwrap();
        let old = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_000);
        for (name, age) in [("a", 3u64), ("b", 1), ("c", 2)] {
            let p = dir.path().join(name);
            std::fs::write(&p, vec![0u8; 100]).unwrap();
            std::fs::File::options().append(true).open(&p).unwrap().set_modified(old + std::time::Duration::from_secs(10 - age)).unwrap();
        }
        prune(dir.path(), 200); // 300 bytes: the oldest-used ("a") goes
        let mut left: Vec<String> = std::fs::read_dir(dir.path()).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        left.sort();
        assert_eq!(left, vec!["b", "c"]);
    }
}
