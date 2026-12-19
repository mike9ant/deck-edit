//! How far a Drive transfer is, told to the pages as it goes (`{type:"driveProgress"}` events): the
//! pie in a linked file's badge, or in the cloud button for files being added / uploaded.
//!
//! One `Progress` covers one action. It has stages, each a part of the whole — replacing a Slides
//! deck is an upload (0 – 0.5) and getting Google's version back (0.5 – 1) — and within a stage it
//! follows the bytes. `waiting`: nothing is moving right now (Google is preparing an export,
//! converting a deck). When the last clone is dropped the pages hear `done`, however it ended.

use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tokio::sync::broadcast;

use crate::state::AppState;

#[derive(Clone)]
pub struct Progress(Arc<Inner>);

struct Inner {
    events: broadcast::Sender<Value>,
    project: String,
    /// The linked file, or `GoogleDrive` for files being added / uploaded.
    path: String,
    now: Mutex<Now>,
}

#[derive(Default)]
struct Now {
    label: String,
    from: f64,
    to: f64,
    /// About how many bytes a download will be, for when Google doesn't say.
    expected: Option<u64>,
    /// What the pages were last told: (percent, waiting).
    told: Option<(i64, bool)>,
}

impl Progress {
    pub fn new(state: &AppState, project: &str, path: &str) -> Self {
        Self::on(state.events.clone(), project, path)
    }

    fn on(events: broadcast::Sender<Value>, project: &str, path: &str) -> Self {
        Self(Arc::new(Inner { events, project: project.into(), path: path.into(), now: Mutex::new(Now { to: 1.0, ..Default::default() }) }))
    }

    /// A download of about this size is coming (the local copy's size, say).
    pub fn expect(&self, bytes: u64) {
        self.0.now.lock().unwrap().expected = Some(bytes).filter(|b| *b > 0);
    }

    /// The next stage: `from` – `to` of the whole. Waiting until its bytes move.
    pub fn stage(&self, label: &str, from: f64, to: f64) {
        let mut n = self.0.now.lock().unwrap();
        (n.label, n.from, n.to, n.told) = (label.to_string(), from, to, None);
        self.tell(&mut n, 0.0, true);
    }

    /// `done` bytes of `total` moved in this stage. Without a total, the expected size stands in
    /// (never quite reaching the end); without that too, it's waiting.
    pub fn at(&self, done: u64, total: Option<u64>) {
        let mut n = self.0.now.lock().unwrap();
        let (part, waiting) = match (total.filter(|t| *t > 0), n.expected) {
            (Some(t), _) => ((done as f64 / t as f64).min(1.0), done >= t),
            (None, Some(e)) => ((done as f64 / e as f64).min(0.95), false),
            (None, None) => (0.0, true),
        };
        self.tell(&mut n, part, waiting);
    }

    fn tell(&self, n: &mut Now, part: f64, waiting: bool) {
        let value = n.from + (n.to - n.from) * part;
        let told = ((value * 100.0).round() as i64, waiting);
        if n.told == Some(told) {
            return;
        }
        n.told = Some(told);
        let _ = self.0.events.send(json!({
            "type": "driveProgress", "projectId": self.0.project, "path": self.0.path, "label": n.label, "value": value, "waiting": waiting,
        }));
    }
}

impl Drop for Inner {
    fn drop(&mut self) {
        let _ = self.events.send(json!({ "type": "driveProgress", "projectId": self.project, "path": self.path, "done": true }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stages_fill_their_part_of_the_whole_and_the_end_is_told() {
        let (tx, mut rx) = broadcast::channel(64);
        let p = Progress::on(tx, "p", "GoogleDrive/a.pptx");
        p.stage("Uploading", 0.0, 0.5);
        p.at(50, Some(100));
        p.at(50, Some(100)); // nothing new: not told again
        p.at(100, Some(100)); // all sent: waiting for Google
        p.stage("Getting", 0.5, 1.0);
        p.expect(100);
        p.at(50, None); // Google doesn't say how much: by the expected size
        p.at(500, None); // …which may be short: never full before it's done
        drop(p);
        let mut got = Vec::new();
        while let Ok(v) = rx.try_recv() {
            got.push(if v["done"] == true { (-1.0, false) } else { (v["value"].as_f64().unwrap(), v["waiting"].as_bool().unwrap()) });
        }
        assert_eq!(got, vec![(0.0, true), (0.25, false), (0.5, true), (0.5, true), (0.75, false), (0.975, false), (-1.0, false)]);
    }
}
