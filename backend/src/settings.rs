//! Agent settings + Claude Code CLI status and model discovery.
//!
//! - `GET/PUT /api/settings` — how the agent runs by default: which `claude`
//!   binary, subscription vs API key, default approval mode / model / effort /
//!   fast mode, and a per-turn budget cap. Persisted in `<data_dir>/settings.json`.
//! - `PUT /api/settings/api-key` — an Anthropic key kept in
//!   `<data_dir>/credentials.json` (0600); never sent back to the browser.
//! - `GET /api/agent/status` — is the CLI installed (path, version), who is it
//!   logged in as (`claude auth status`), is a key available, is the Python env
//!   for python-pptx present.
//! - `GET /api/agent/models` — the model picker: each family alias
//!   (fable/opus/sonnet/haiku) labelled with the version the CLI resolves it
//!   to, plus which one is the CLI's default. Probed by starting the CLI and
//!   reading its `init` event, killed before any model call (no token cost).
//!   Ported from ma-code-navigator's `routes/agent.rs`.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::extract::State;
use axum::routing::{get, put};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, BufReader};

use crate::error::{AppError, Result};
use crate::state::AppState;

/// Approval modes, Claude Code-style (see `permissions.rs` for what each allows).
pub const MODES: [&str; 4] = ["manual", "acceptEdits", "plan", "auto"];
pub const EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AgentSettings {
    /// Path to the `claude` binary; empty = find `claude` on PATH.
    pub claude_path: String,
    /// "subscription" (the CLI's own `claude login`) or "key" (ANTHROPIC_API_KEY).
    pub auth: String,
    /// Approval mode for new chats.
    pub default_mode: String,
    /// Model alias for new chats; empty = the CLI's default.
    pub default_model: String,
    /// Reasoning effort for new chats; empty = the model's own.
    pub default_effort: String,
    /// Fast mode for new chats (Opus only).
    pub fast: bool,
    /// Hard cap on one turn's API spend (`--max-budget-usd`); None = no cap.
    pub max_budget_usd: Option<f64>,
    /// Let the agent use the user's own MCP servers and claude.ai connectors
    /// (Slack, …) as configured for Claude Code — not just the app's tools.
    /// Their tools go through the approval hook like shell commands.
    #[serde(default)]
    pub user_mcp: bool,
    /// Web search / page fetch: "allow" (as any tool), "ask" (an approval card
    /// each time, in every mode — the default) or "off" (the agent has no web tools).
    #[serde(default = "default_web_access")]
    pub web_access: String,
    /// Screen web content for instructions aimed at the AI before the agent reads it: the agent's
    /// web tools become the app's (web_screen.rs). Off: Claude Code's own WebSearch / WebFetch.
    #[serde(default = "yes")]
    pub web_screen: bool,
}

fn yes() -> bool {
    true
}

/// Ask first: a web search or page fetch shows an approval card until the user allows web access.
fn default_web_access() -> String {
    "ask".into()
}

impl Default for AgentSettings {
    fn default() -> Self {
        Self {
            claude_path: String::new(),
            auth: "subscription".into(),
            default_mode: "auto".into(),
            default_model: String::new(),
            default_effort: String::new(),
            fast: false,
            max_budget_usd: None,
            user_mcp: false,
            web_access: default_web_access(),
            web_screen: true,
        }
    }
}

pub struct SettingsStore {
    file: PathBuf,
    creds: PathBuf,
    current: Mutex<AgentSettings>,
}

impl SettingsStore {
    pub fn load(data_dir: &Path) -> Self {
        let file = data_dir.join("settings.json");
        let current = std::fs::read_to_string(&file)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        Self { file, creds: data_dir.join("credentials.json"), current: Mutex::new(current) }
    }

    pub fn get(&self) -> AgentSettings {
        self.current.lock().unwrap().clone()
    }

    fn save(&self, s: &AgentSettings) -> Result<()> {
        crate::files::write_atomic(&self.file, serde_json::to_string_pretty(s)?.as_bytes())?;
        Ok(())
    }

    /// The Anthropic key the agent may use: one saved in Settings wins over the
    /// environment's.
    pub fn api_key(&self) -> Option<String> {
        std::fs::read_to_string(&self.creds)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v.get("anthropicApiKey").and_then(|k| k.as_str()).map(str::to_string))
            .filter(|k| !k.trim().is_empty())
            .or_else(|| std::env::var("ANTHROPIC_API_KEY").ok().filter(|k| !k.trim().is_empty()))
    }

    fn stored_key(&self) -> bool {
        std::fs::read_to_string(&self.creds)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v.get("anthropicApiKey").and_then(|k| k.as_str()).map(|k| !k.trim().is_empty()))
            .unwrap_or(false)
    }

    fn set_key(&self, key: &str) -> Result<()> {
        if key.trim().is_empty() {
            let _ = std::fs::remove_file(&self.creds);
            return Ok(());
        }
        crate::files::write_atomic(&self.creds, json!({ "anthropicApiKey": key.trim() }).to_string().as_bytes())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&self.creds, std::fs::Permissions::from_mode(0o600));
        }
        Ok(())
    }

    /// The `claude` command to spawn.
    pub fn claude_bin(&self) -> String {
        let p = self.get().claude_path;
        if p.trim().is_empty() { "claude".into() } else { p.trim().to_string() }
    }
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/settings", get(get_settings).put(put_settings))
        .route("/settings/api-key", put(put_key))
        .route("/agent/status", get(status))
        .route("/agent/models", get(models))
}

fn settings_json(state: &AppState) -> Value {
    let mut v = serde_json::to_value(state.settings.get()).unwrap_or(json!({}));
    v["apiKeyStored"] = json!(state.settings.stored_key());
    v["apiKeyAvailable"] = json!(state.settings.api_key().is_some());
    v
}

async fn get_settings(State(state): State<AppState>) -> Json<Value> {
    Json(settings_json(&state))
}

/// Partial update: only the fields present in the body change.
async fn put_settings(State(state): State<AppState>, Json(body): Json<Value>) -> Result<Json<Value>> {
    let mut cur = serde_json::to_value(state.settings.get())?;
    if let (Some(dst), Some(src)) = (cur.as_object_mut(), body.as_object()) {
        for (k, v) in src {
            if dst.contains_key(k) {
                dst.insert(k.clone(), v.clone());
            }
        }
    }
    let mut next: AgentSettings = serde_json::from_value(cur).map_err(|e| AppError::BadRequest(e.to_string()))?;
    if !MODES.contains(&next.default_mode.as_str()) {
        next.default_mode = "auto".into();
    }
    if !next.default_effort.is_empty() && !EFFORTS.contains(&next.default_effort.as_str()) {
        next.default_effort.clear();
    }
    if next.auth != "key" {
        next.auth = "subscription".into();
    }
    state.settings.save(&next)?;
    let changed_bin = next.claude_path != state.settings.get().claude_path;
    *state.settings.current.lock().unwrap() = next;
    if changed_bin {
        *models_cache().lock().unwrap() = None;
    }
    Ok(Json(settings_json(&state)))
}

#[derive(Deserialize)]
struct KeyBody {
    key: String,
}

async fn put_key(State(state): State<AppState>, Json(b): Json<KeyBody>) -> Result<Json<Value>> {
    state.settings.set_key(&b.key)?;
    Ok(Json(settings_json(&state)))
}

async fn run_capture(bin: &str, args: &[&str], secs: u64) -> Option<String> {
    let out = tokio::time::timeout(
        Duration::from_secs(secs),
        crate::login_path::command(bin).args(args).stdin(Stdio::null()).kill_on_drop(true).output(),
    )
    .await
    .ok()?
    .ok()?;
    Some(format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr)))
}

fn which(bin: &str) -> Option<String> {
    crate::login_path::which(bin).map(|p| p.to_string_lossy().into_owned())
}

async fn status(State(state): State<AppState>) -> Json<Value> {
    let bin = state.settings.claude_bin();
    let mut path = which(&bin);
    if path.is_none() {
        // Maybe installed since the app started (or the shell profile changed): ask the login shell again.
        crate::login_path::refresh().await;
        path = which(&bin);
    }
    let version = match &path {
        Some(p) => run_capture(p, &["--version"], 10).await.map(|s| s.trim().to_string()),
        None => None,
    };
    let auth = match &path {
        Some(p) => run_capture(p, &["auth", "status"], 15)
            .await
            .and_then(|s| serde_json::from_str::<Value>(s.trim()).ok())
            .map(|v| {
                json!({
                    "loggedIn": v.get("loggedIn"),
                    "authMethod": v.get("authMethod"),
                    "subscriptionType": v.get("subscriptionType"),
                    "email": v.get("email"),
                    "orgName": v.get("orgName"),
                    "loginExpiresAt": v.get("loginExpiresAt"),
                })
            }),
        None => None,
    };
    let python = state.python.bin().map(|b| b.join("python3"));
    let pptx = match &python {
        Some(py) => run_capture(&py.to_string_lossy(), &["-c", "import pptx, fitz; print(pptx.__version__)"], 15)
            .await
            .map(|s| s.trim().to_string())
            .filter(|s| !s.contains("Error")),
        None => None,
    };
    let st = state.clone();
    let conversations = tokio::task::spawn_blocking(move || crate::conversations::sources(&st))
        .await
        .unwrap_or(json!(null));
    Json(json!({
        "cli": { "found": path.is_some(), "path": path, "version": version, "command": bin },
        "auth": auth,
        "apiKeyAvailable": state.settings.api_key().is_some(),
        "python": { "path": python, "pythonPptx": pptx, "setup": state.python.status() },
        "conversations": conversations,
    }))
}

// ─── model picker (ported from ma-code-navigator) ────────────────────────────

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ModelOption {
    id: String,
    label: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    default: bool,
    /// Fast mode works on it.
    fast: bool,
    /// The exact model it resolves to (`claude-opus-5-5`), if the CLI said: prices go by it.
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
}

const MODEL_FAMILIES: [&str; 4] = ["fable", "opus", "sonnet", "haiku"];
const MODELS_TTL: Duration = Duration::from_secs(6 * 60 * 60);
type ModelsCache = Mutex<Option<(Instant, Vec<ModelOption>)>>;

fn models_cache() -> &'static ModelsCache {
    static C: OnceLock<ModelsCache> = OnceLock::new();
    C.get_or_init(|| Mutex::new(None))
}

fn capitalize(s: &str) -> String {
    let mut cs = s.chars();
    cs.next().map(|c| c.to_uppercase().collect::<String>()).unwrap_or_default() + cs.as_str()
}

/// `claude-opus-4-8` → "Opus 4.8", `claude-haiku-4-5-20251001` → "Haiku 4.5", `claude-fable-5[1m]` → "Fable 5".
pub fn label_from_model_id(id: &str) -> String {
    let base = id.strip_prefix("claude-").unwrap_or(id);
    let base = base.split('[').next().unwrap_or(base);
    let parts: Vec<&str> = base.split('-').collect();
    let Some(family) = parts.first() else { return id.to_string() };
    let ver: Vec<&str> = parts[1..]
        .iter()
        .take_while(|p| p.chars().all(|c| c.is_ascii_digit()))
        .take(2)
        .copied()
        .collect();
    if ver.is_empty() { capitalize(family) } else { format!("{} {}", capitalize(family), ver.join(".")) }
}

/// A model id or alias without a variant suffix: `claude-opus-5-5[1m]` → `claude-opus-5-5`.
fn base_id(id: &str) -> &str {
    id.split('[').next().unwrap_or(id)
}

/// Whether fast mode works on a model, going by its name alone (None = the CLI's default,
/// typically Opus) — for when the CLI hasn't said (`fast_from_init`).
fn fast_by_name(model: Option<&str>) -> bool {
    match model.map(base_id) {
        None | Some("" | "default") => true,
        Some(m) => matches!(m, "opus" | "fable" | "claude-opus-5-5" | "claude-opus-5" | "claude-fable-5-2"),
    }
}

/// Whether fast mode works on `model`, from what the CLI's `init` event says when asked for it.
/// "off" with a reason is about the account or network, not the model: go by the name then.
fn fast_from_init(model: &str, state: Option<&str>, reason: Option<&str>) -> bool {
    // Removed on 2026-11-30, when the API starts rejecting it; a CLI from before then still says "on".
    if base_id(model) == "claude-opus-4-8" {
        return false;
    }
    match (state, reason) {
        (Some("on" | "cooldown"), _) => true,
        (Some("off"), None) => false,
        _ => fast_by_name(Some(model)),
    }
}

/// Whether fast mode works on a chat's model (None = the CLI's default): as the CLI said when
/// the model picker's list was last made, else by name.
pub fn fast_supported(model: Option<&str>) -> bool {
    let id = model.filter(|m| *m != "default").unwrap_or("");
    let known = models_cache().lock().unwrap().as_ref().and_then(|(_, options)| options.iter().find(|o| o.id == id).map(|o| o.fast));
    known.unwrap_or_else(|| fast_from_init(id, None, None))
}

/// What a `--model` alias resolves to (None alias = the CLI's default) and whether fast mode
/// works on it, read from the CLI's `init` event. The prompt is a local command, so asking with
/// fast mode on can't start a (billed) model call.
async fn probe_model(bin: &str, alias: Option<&str>) -> Option<(String, bool)> {
    let mut args = vec![
        "-p", "/cost", "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--settings", r#"{"fastMode":true}"#,
    ];
    if let Some(a) = alias {
        args.extend(["--model", a]);
    }
    let mut child = crate::login_path::command(bin)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    let stdout = child.stdout.take()?;
    let read_init = async {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(v) = serde_json::from_str::<Value>(&line) {
                let s = |k: &str| v.get(k).and_then(|x| x.as_str());
                if s("type") == Some("system") && s("subtype") == Some("init") {
                    return s("model").map(|m| (m.to_string(), fast_from_init(m, s("fast_mode_state"), s("fast_mode_disabled_reason"))));
                }
            }
        }
        None
    };
    let model = tokio::time::timeout(Duration::from_secs(15), read_init).await.ok().flatten();
    let _ = child.start_kill();
    model
}

async fn models(State(state): State<AppState>) -> Json<Vec<ModelOption>> {
    if let Some((at, cached)) = models_cache().lock().unwrap().clone() {
        if at.elapsed() < MODELS_TTL {
            return Json(cached);
        }
    }
    let bin = state.settings.claude_bin();
    let probes = MODEL_FAMILIES.iter().map(|fam| {
        let bin = bin.clone();
        async move {
            let resolved = probe_model(&bin, Some(fam)).await;
            (fam.to_string(), resolved)
        }
    });
    let (probed, default_resolved) = tokio::join!(futures::future::join_all(probes), probe_model(&bin, None));
    let mut options: Vec<ModelOption> = probed
        .iter()
        .map(|(fam, res)| ModelOption {
            id: fam.clone(),
            label: res.as_ref().map(|(m, _)| label_from_model_id(m)).unwrap_or_else(|| capitalize(fam)),
            default: res.is_some() && res == &default_resolved,
            fast: res.as_ref().map_or_else(|| fast_by_name(Some(fam)), |(_, fast)| *fast),
            model: res.as_ref().map(|(m, _)| base_id(m).to_string()),
        })
        .collect();
    // Only one "default" even if two aliases resolve alike.
    let mut seen = false;
    for o in options.iter_mut() {
        if o.default {
            if seen {
                o.default = false;
            }
            seen = true;
        }
    }
    // The CLI's default itself (id ""): it may be a model none of the aliases resolve to.
    options.push(ModelOption {
        id: String::new(),
        label: default_resolved.as_ref().map_or_else(|| "Default".into(), |(m, _)| label_from_model_id(m)),
        default: false,
        fast: default_resolved.as_ref().map_or_else(|| fast_by_name(None), |(_, fast)| *fast),
        model: default_resolved.as_ref().map(|(m, _)| base_id(m).to_string()),
    });
    if probed.iter().any(|(_, r)| r.is_some()) {
        *models_cache().lock().unwrap() = Some((Instant::now(), options.clone()));
    }
    Json(options)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels() {
        assert_eq!(label_from_model_id("claude-opus-4-8"), "Opus 4.8");
        assert_eq!(label_from_model_id("claude-haiku-4-5-20251001"), "Haiku 4.5");
        assert_eq!(label_from_model_id("claude-fable-5[1m]"), "Fable 5");
        assert_eq!(label_from_model_id("claude-sonnet-5-5"), "Sonnet 5.5");
    }

    #[test]
    fn fast_mode_by_name() {
        for m in [None, Some(""), Some("default"), Some("opus"), Some("fable"), Some("claude-opus-5-5[1m]"), Some("claude-opus-5"), Some("claude-fable-5-2")] {
            assert!(fast_by_name(m), "{m:?}");
        }
        for m in ["sonnet", "haiku", "claude-opus-4-8", "claude-opus-4-7", "claude-fable-5-1", "claude-sonnet-5-5"] {
            assert!(!fast_by_name(Some(m)), "{m}");
        }
    }

    #[test]
    fn fast_mode_as_the_cli_says() {
        // The CLI's answer wins, also for a model this app doesn't know.
        assert!(fast_from_init("claude-opus-9", Some("on"), None));
        assert!(fast_from_init("claude-opus-5-5", Some("cooldown"), None));
        assert!(!fast_from_init("claude-opus-5-5", Some("off"), None));
        // Off because of the account or network, or not reported (an older CLI): by name.
        assert!(fast_from_init("claude-fable-5-2", Some("off"), Some("network_error")));
        assert!(!fast_from_init("claude-sonnet-5-5", Some("off"), Some("extra_usage_disabled")));
        assert!(fast_from_init("claude-opus-5-5", None, None));
        // Removed, whatever an older CLI says.
        assert!(!fast_from_init("claude-opus-4-8", Some("on"), None));
        assert!(!fast_from_init("claude-opus-4-8[1m]", Some("on"), None));
    }
}
