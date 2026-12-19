//! Signing in to Google, for Google Drive (drive_api.rs, drive_links.rs).
//!
//! Deck Edit is a Google "desktop app" OAuth client. Its identity (client id + secret, the Picker's
//! API key, the Cloud project number = app id) comes from what was typed into the app's setup
//! (`<data_dir>/google_client.json`, 0600), else the organization's **setup file**
//! (`<data_dir>/google-client.env`, 0600 — `DECKEDIT_GOOGLE_CLIENT_ID=…` lines, made once by an
//! admin and handed out; "Use a setup file…" copies it in, read fresh on every use, no rebuild or
//! restart), else the environment (the same names), else what this build was made with (the same
//! names at compile time). With a setup file its users only ever click "Sign in with Google".
//! `DECKEDIT_GOOGLE_DOMAIN` (or the domain typed in) sends sign-in straight to that organization's
//! single sign-on page.
//!
//! Signing in happens in the system browser (Google refuses its sign-in page inside an app's web
//! view): `GET /api/google/signin` sends the browser to Google with a PKCE challenge, Google sends it
//! back to `GET /api/google/callback` on this server (a loopback redirect, which desktop clients may
//! use on any port), and the code is exchanged for a refresh token kept in
//! `<data_dir>/google_account.json` (0600). Access tokens are made from it as needed.
//!
//! Access: "file" (default) — Drive's per-file permission (`drive.file`): Deck Edit sees only the
//! files picked in Google's file picker (or that it uploaded itself), which a public app may ask for
//! without Google's security review. "full" (`drive`) — the whole Drive, for a company-internal app;
//! there for adding folders and our own search later.
//!
//! The endpoints Google is reached at can be pointed elsewhere (`DECKEDIT_GOOGLE_AUTH_URL`,
//! `…_TOKEN_URL`, `…_USERINFO_URL`, `…_REVOKE_URL`, `DECKEDIT_GOOGLE_API`): a test's stand-in.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::extract::{Query, State};
use axum::response::{Html, IntoResponse, Redirect, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::error::{AppError, Result};
use crate::state::AppState;

/// What a request that needs Google says when nobody is signed in (the page offers to sign in).
pub const NOT_SIGNED_IN: &str = "Not signed in to Google — sign in to use Google Drive.";

fn endpoint(env: &str, default: &str) -> String {
    std::env::var(env).ok().map(|s| s.trim().trim_end_matches('/').to_string()).filter(|s| !s.is_empty()).unwrap_or_else(|| default.to_string())
}
fn auth_url() -> String {
    endpoint("DECKEDIT_GOOGLE_AUTH_URL", "https://accounts.google.com/o/oauth2/v2/auth")
}
fn token_url() -> String {
    endpoint("DECKEDIT_GOOGLE_TOKEN_URL", "https://oauth2.googleapis.com/token")
}
fn userinfo_url() -> String {
    endpoint("DECKEDIT_GOOGLE_USERINFO_URL", "https://openidconnect.googleapis.com/v1/userinfo")
}
fn revoke_url() -> String {
    endpoint("DECKEDIT_GOOGLE_REVOKE_URL", "https://oauth2.googleapis.com/revoke")
}
/// Drive's API root (`…/drive/v3/…`, `…/upload/drive/v3/…`).
pub fn api_base() -> String {
    endpoint("DECKEDIT_GOOGLE_API", "https://www.googleapis.com")
}

/// How much of Drive Deck Edit may see.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Access {
    /// Only files picked in Google's picker (or uploaded by Deck Edit).
    File,
    /// The whole Drive (a company-internal app).
    Full,
}

impl Access {
    fn parse(s: &str) -> Self {
        if s.trim() == "full" { Access::Full } else { Access::File }
    }
    fn name(self) -> &'static str {
        match self {
            Access::File => "file",
            Access::Full => "full",
        }
    }
    fn drive_scope(self) -> &'static str {
        match self {
            Access::File => "https://www.googleapis.com/auth/drive.file",
            Access::Full => "https://www.googleapis.com/auth/drive",
        }
    }
}

/// What Settings saved (`google_client.json`); empty fields fall back to the environment / build.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct ClientFile {
    client_id: String,
    client_secret: String,
    api_key: String,
    app_id: String,
    access: String,
    domain: String,
}

/// The OAuth client in use.
#[derive(Debug, Clone)]
pub struct ClientConfig {
    pub client_id: String,
    pub client_secret: String,
    /// The Picker's browser key.
    pub api_key: String,
    /// The Cloud project's number: files picked with it become readable with `drive.file`.
    pub app_id: String,
    pub access: Access,
    /// The organization's Google domain (`company.com`), if set: Google goes straight to that
    /// domain's sign-in — its single sign-on page — instead of asking which account.
    pub domain: String,
    /// The client comes from the organization (a setup file, the environment, the build) — not
    /// typed into the app: users only sign in.
    pub built_in: bool,
    /// Where the client comes from: "setup" (typed in the app), "file" (the setup file), "build"
    /// (the environment or this build), "" (nowhere yet).
    pub source: &'static str,
}

impl ClientConfig {
    /// What's still needed before anyone can sign in and pick files.
    pub fn missing(&self) -> Vec<&'static str> {
        let mut out = Vec::new();
        if self.client_id.is_empty() {
            out.push("clientId");
        }
        if self.client_secret.is_empty() {
            out.push("clientSecret");
        }
        if self.api_key.is_empty() {
            out.push("apiKey");
        }
        if self.app_id.is_empty() {
            out.push("appId");
        }
        out
    }

    fn scope(&self) -> String {
        format!("openid email profile {}", self.access.drive_scope())
    }
}

/// The keys a setup file may set.
const SETUP_KEYS: [&str; 6] = [
    "DECKEDIT_GOOGLE_CLIENT_ID",
    "DECKEDIT_GOOGLE_CLIENT_SECRET",
    "DECKEDIT_GOOGLE_API_KEY",
    "DECKEDIT_GOOGLE_APP_ID",
    "DECKEDIT_GOOGLE_DOMAIN",
    "DECKEDIT_GOOGLE_ACCESS",
];

/// A setup file's `KEY=value` lines (blank lines, `# comments`, `export ` and quotes allowed).
pub fn parse_env(text: &str) -> HashMap<String, String> {
    text.lines()
        .filter_map(|line| {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                return None;
            }
            let (k, v) = line.strip_prefix("export ").unwrap_or(line).split_once('=')?;
            let v = v.trim();
            let v = v.strip_prefix('"').and_then(|x| x.strip_suffix('"')).or_else(|| v.strip_prefix('\'').and_then(|x| x.strip_suffix('\''))).unwrap_or(v);
            Some((k.trim().to_string(), v.trim().to_string()))
        })
        .filter(|(k, v)| !k.is_empty() && !v.is_empty())
        .collect()
}

/// The value typed into the app's setup, else the setup file's, else the environment's, else this build's.
fn pick(saved: &str, file: &HashMap<String, String>, key: &str, built: Option<&'static str>) -> String {
    let saved = saved.trim();
    if !saved.is_empty() {
        return saved.to_string();
    }
    file.get(key)
        .cloned()
        .or_else(|| std::env::var(key).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()))
        .or_else(|| built.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()))
        .unwrap_or_default()
}

/// Who is signed in (`google_account.json`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Account {
    refresh_token: String,
    #[serde(default)]
    email: String,
    #[serde(default)]
    name: String,
    /// The scopes Google granted.
    #[serde(default)]
    scope: String,
    #[serde(default)]
    signed_in_at: String,
}

/// A sign-in under way: the browser went to Google and comes back with `state`.
struct Pending {
    verifier: String,
    /// Where to go once signed in: the picker page (files to add, or a folder to upload to).
    picker: Option<String>,
    at: Instant,
}

const PENDING_TTL: Duration = Duration::from_secs(20 * 60);

pub struct GoogleAuth {
    client_file: PathBuf,
    /// The organization's setup file (`google-client.env`), copied in by "Use a setup file…".
    setup_file: PathBuf,
    account_file: PathBuf,
    /// For every call to Google (drive_api.rs too).
    pub http: reqwest::Client,
    pending: Mutex<HashMap<String, Pending>>,
    /// The current access token and when it stops working.
    token: tokio::sync::Mutex<Option<(String, Instant)>>,
}

/// Write a file only this user can read.
fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    crate::files::write_atomic(path, bytes)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

/// `base64url(sha256(verifier))` without padding (PKCE's S256).
fn challenge_of(verifier: &str) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

/// Google's error text from a failed call's JSON (`error_description`, `error.message`, `error`).
pub fn google_error(v: &Value, fallback: &str) -> String {
    v.get("error_description")
        .and_then(Value::as_str)
        .or_else(|| v.pointer("/error/message").and_then(Value::as_str))
        .or_else(|| v.get("error").and_then(Value::as_str))
        .unwrap_or(fallback)
        .to_string()
}

impl GoogleAuth {
    pub fn new(data_dir: &Path) -> Self {
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(20))
            .timeout(Duration::from_secs(600))
            .user_agent("DeckEdit")
            .build()
            .expect("an HTTP client");
        Self {
            client_file: data_dir.join("google_client.json"),
            setup_file: data_dir.join("google-client.env"),
            account_file: data_dir.join("google_account.json"),
            http,
            pending: Mutex::new(HashMap::new()),
            token: tokio::sync::Mutex::new(None),
        }
    }

    fn saved(&self) -> ClientFile {
        std::fs::read_to_string(&self.client_file).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
    }

    /// The setup file's values (read each time: replacing the file needs no restart).
    fn setup_values(&self) -> HashMap<String, String> {
        std::fs::read_to_string(&self.setup_file).map(|t| parse_env(&t)).unwrap_or_default()
    }

    pub fn config(&self) -> ClientConfig {
        let s = self.saved();
        let f = self.setup_values();
        let client_id = pick(&s.client_id, &f, "DECKEDIT_GOOGLE_CLIENT_ID", option_env!("DECKEDIT_GOOGLE_CLIENT_ID"));
        let source = if !s.client_id.trim().is_empty() {
            "setup"
        } else if f.contains_key("DECKEDIT_GOOGLE_CLIENT_ID") {
            "file"
        } else if client_id.is_empty() {
            ""
        } else {
            "build"
        };
        ClientConfig {
            client_secret: pick(&s.client_secret, &f, "DECKEDIT_GOOGLE_CLIENT_SECRET", option_env!("DECKEDIT_GOOGLE_CLIENT_SECRET")),
            api_key: pick(&s.api_key, &f, "DECKEDIT_GOOGLE_API_KEY", option_env!("DECKEDIT_GOOGLE_API_KEY")),
            app_id: pick(&s.app_id, &f, "DECKEDIT_GOOGLE_APP_ID", option_env!("DECKEDIT_GOOGLE_APP_ID")),
            access: Access::parse(&pick(&s.access, &f, "DECKEDIT_GOOGLE_ACCESS", option_env!("DECKEDIT_GOOGLE_ACCESS"))),
            domain: pick(&s.domain, &f, "DECKEDIT_GOOGLE_DOMAIN", option_env!("DECKEDIT_GOOGLE_DOMAIN")).trim_start_matches('@').to_lowercase(),
            built_in: source == "file" || source == "build",
            source,
            client_id,
        }
    }

    fn account(&self) -> Option<Account> {
        std::fs::read_to_string(&self.account_file).ok().and_then(|s| serde_json::from_str::<Account>(&s).ok()).filter(|a| !a.refresh_token.is_empty())
    }

    pub fn signed_in(&self) -> bool {
        self.account().is_some()
    }

    /// Forget the access token (Google refused it): the next call makes a new one.
    pub async fn invalidate(&self) {
        *self.token.lock().await = None;
    }

    /// A working access token (made from the refresh token when the last one is about to expire).
    pub async fn access_token(&self) -> Result<String> {
        let mut cached = self.token.lock().await;
        if let Some((tok, until)) = cached.as_ref() {
            if *until > Instant::now() + Duration::from_secs(60) {
                return Ok(tok.clone());
            }
        }
        let account = self.account().ok_or_else(|| AppError::Unauthorized(NOT_SIGNED_IN.into()))?;
        let cfg = self.config();
        let res = self
            .http
            .post(token_url())
            .form(&[
                ("client_id", cfg.client_id.as_str()),
                ("client_secret", cfg.client_secret.as_str()),
                ("refresh_token", account.refresh_token.as_str()),
                ("grant_type", "refresh_token"),
            ])
            .send()
            .await
            .map_err(|e| AppError::Internal(format!("Couldn't reach Google: {e}")))?;
        let ok = res.status().is_success();
        let v: Value = res.json().await.unwrap_or(json!({}));
        if !ok {
            // Revoked, expired, or made for another OAuth client: signed out.
            if v.get("error").and_then(Value::as_str) == Some("invalid_grant") {
                let _ = std::fs::remove_file(&self.account_file);
                return Err(AppError::Unauthorized(format!("{NOT_SIGNED_IN} (Google ended the last sign-in.)")));
            }
            return Err(AppError::Internal(format!("Google sign-in: {}", google_error(&v, "refused"))));
        }
        let tok = v.get("access_token").and_then(Value::as_str).ok_or_else(|| AppError::Internal("Google sent no access token".into()))?.to_string();
        let secs = v.get("expires_in").and_then(Value::as_u64).unwrap_or(3600);
        *cached = Some((tok.clone(), Instant::now() + Duration::from_secs(secs)));
        Ok(tok)
    }
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/google/status", get(status))
        .route("/google/config", put(put_config))
        .route("/google/setup-file", put(put_setup_file))
        .route("/google/signin", get(signin))
        .route("/google/callback", get(callback))
        .route("/google/signout", post(signout))
        .route("/google/picker-config", get(picker_config))
}

fn status_json(state: &AppState) -> Value {
    let cfg = state.google.config();
    let account = state.google.account();
    json!({
        "configured": cfg.missing().is_empty(),
        "missing": cfg.missing(),
        "clientId": cfg.client_id,
        "apiKey": cfg.api_key,
        "appId": cfg.app_id,
        "secretSet": !cfg.client_secret.is_empty(),
        "access": cfg.access.name(),
        "domain": cfg.domain,
        "builtIn": cfg.built_in,
        "source": cfg.source,
        "signedIn": account.is_some(),
        "email": account.as_ref().map(|a| a.email.clone()),
        "name": account.as_ref().map(|a| a.name.clone()),
    })
}

async fn status(State(state): State<AppState>) -> Json<Value> {
    Json(status_json(&state))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConfigBody {
    client_id: Option<String>,
    client_secret: Option<String>,
    api_key: Option<String>,
    app_id: Option<String>,
    access: Option<String>,
    domain: Option<String>,
}

/// Save the OAuth client (only the fields given). A different client or access: signed out (the
/// old sign-in belongs to the other one).
async fn put_config(State(state): State<AppState>, Json(b): Json<ConfigBody>) -> Result<Json<Value>> {
    let before = state.google.config();
    let mut s = state.google.saved();
    let set = |field: &mut String, v: Option<String>| {
        if let Some(v) = v {
            *field = v.trim().to_string();
        }
    };
    set(&mut s.client_id, b.client_id);
    set(&mut s.client_secret, b.client_secret);
    set(&mut s.api_key, b.api_key);
    set(&mut s.app_id, b.app_id);
    set(&mut s.access, b.access.map(|a| Access::parse(&a).name().to_string()));
    set(&mut s.domain, b.domain.map(|d| d.trim().trim_start_matches('@').to_lowercase()));
    write_private(&state.google.client_file, serde_json::to_string_pretty(&s)?.as_bytes())?;
    let after = state.google.config();
    if after.client_id != before.client_id || after.access != before.access {
        let _ = std::fs::remove_file(&state.google.account_file);
        state.google.invalidate().await;
    }
    state.publish(json!({ "type": "googleAuth" }));
    Ok(Json(status_json(&state)))
}

#[derive(Deserialize)]
struct SetupFileBody {
    /// The setup file's text (`DECKEDIT_GOOGLE_CLIENT_ID=…` lines).
    text: String,
}

/// Use the organization's setup file: kept as `<data_dir>/google-client.env` (its known keys only,
/// readable only by this user); the client typed into the app before is cleared, so the file's
/// applies. A different client: signed out.
async fn put_setup_file(State(state): State<AppState>, Json(b): Json<SetupFileBody>) -> Result<Json<Value>> {
    let values = parse_env(&b.text);
    if !values.contains_key("DECKEDIT_GOOGLE_CLIENT_ID") {
        return Err(AppError::BadRequest("That isn't a Deck Edit Google setup file — it has no DECKEDIT_GOOGLE_CLIENT_ID line.".into()));
    }
    let before = state.google.config();
    let body: String = SETUP_KEYS.iter().filter_map(|k| values.get(*k).map(|v| format!("{k}={v}\n"))).collect();
    write_private(&state.google.setup_file, format!("# Deck Edit — Google sign-in for Google Drive (from the organization's setup file)\n{body}").as_bytes())?;
    let mut s = state.google.saved();
    let domain = if values.contains_key("DECKEDIT_GOOGLE_DOMAIN") { String::new() } else { s.domain.clone() };
    s = ClientFile { domain, ..Default::default() };
    write_private(&state.google.client_file, serde_json::to_string_pretty(&s)?.as_bytes())?;
    let after = state.google.config();
    if after.client_id != before.client_id || after.access != before.access {
        let _ = std::fs::remove_file(&state.google.account_file);
        state.google.invalidate().await;
    }
    state.publish(json!({ "type": "googleAuth" }));
    Ok(Json(status_json(&state)))
}

/// A small page in the browser (sign-in result, errors).
pub fn page(title: &str, body_html: &str) -> Html<String> {
    Html(format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>{t} — Deck Edit</title>\
         <style>body{{font:15px -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#1f2328;max-width:560px;margin:72px auto;padding:0 24px;line-height:1.5}}\
         h1{{font-size:20px;margin:0 0 12px}}p{{margin:8px 0}}.muted{{color:#6b7280;font-size:13px}}a{{color:#2563eb}}</style></head>\
         <body><h1>{t}</h1>{body_html}</body></html>",
        t = escape_html(title)
    ))
}

pub fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

#[derive(Deserialize)]
struct SigninQuery {
    project: Option<String>,
    /// The picker was for uploading these staged files (drive_upload.rs) — and converting them.
    upload: Option<String>,
    convert: Option<String>,
    /// "picker": go on to Google's file picker for `project` once signed in.
    then: Option<String>,
}

fn redirect_uri(state: &AppState) -> String {
    format!("http://127.0.0.1:{}/api/google/callback", state.port)
}

/// Start signing in: to Google, in this browser tab.
async fn signin(State(state): State<AppState>, Query(q): Query<SigninQuery>) -> Response {
    let cfg = state.google.config();
    if cfg.client_id.is_empty() || cfg.client_secret.is_empty() {
        return page("Google Drive isn't set up", "<p>Deck Edit has no Google OAuth client yet. Add one in Deck Edit (Files → Google Drive → Setup), then sign in again.</p>").into_response();
    }
    let st = uuid::Uuid::new_v4().simple().to_string();
    let verifier = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
    let challenge = challenge_of(&verifier);
    {
        let mut pending = state.google.pending.lock().unwrap();
        pending.retain(|_, p| p.at.elapsed() < PENDING_TTL);
        // Back to the picker afterwards: its page, with what it was opened for.
        let picker = q.project.filter(|_| q.then.as_deref() == Some("picker")).map(|p| {
            let mut url = format!("/api/google/picker?project={}", urlencode(&p));
            if let Some(u) = &q.upload {
                url.push_str(&format!("&upload={}&convert={}", urlencode(u), urlencode(q.convert.as_deref().unwrap_or("0"))));
            }
            url
        });
        pending.insert(st.clone(), Pending { verifier, picker, at: Instant::now() });
    }
    let (redirect, scope) = (redirect_uri(&state), cfg.scope());
    let mut params = vec![
        ("client_id", cfg.client_id.as_str()),
        ("redirect_uri", redirect.as_str()),
        ("response_type", "code"),
        ("scope", scope.as_str()),
        ("code_challenge", challenge.as_str()),
        ("code_challenge_method", "S256"),
        ("state", st.as_str()),
        ("access_type", "offline"),
        // Always ask, so Google sends a refresh token every time (it only does on consent).
        ("prompt", "consent"),
        ("include_granted_scopes", "true"),
    ];
    // An organization's domain: straight to its sign-in (single sign-on), no account chooser.
    if !cfg.domain.is_empty() {
        params.push(("hd", cfg.domain.as_str()));
    }
    let url = reqwest::Url::parse_with_params(&auth_url(), &params);
    match url {
        Ok(u) => Redirect::to(u.as_str()).into_response(),
        Err(e) => page("Couldn't start signing in", &format!("<p>{}</p>", escape_html(&e.to_string()))).into_response(),
    }
}

#[derive(Deserialize)]
struct CallbackQuery {
    code: Option<String>,
    state: Option<String>,
    error: Option<String>,
}

/// Google sends the browser back here: exchange the code, keep the refresh token.
async fn callback(State(state): State<AppState>, Query(q): Query<CallbackQuery>) -> Response {
    match finish_signin(&state, q).await {
        Ok((_, Some(picker))) => Redirect::to(&picker).into_response(),
        Ok((email, None)) => page(
            "Signed in to Google",
            &format!("<p>Deck Edit can now use Google Drive as <b>{}</b>.</p><p class=\"muted\">You can close this tab and return to Deck Edit.</p>", escape_html(&email)),
        )
        .into_response(),
        Err(e) => page("Couldn't sign in to Google", &format!("<p>{}</p><p class=\"muted\">Close this tab and try again from Deck Edit.</p>", escape_html(&e.to_string()))).into_response(),
    }
}

pub fn urlencode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// The signed-in email, and the project to pick files for next (when the sign-in was for that).
async fn finish_signin(state: &AppState, q: CallbackQuery) -> Result<(String, Option<String>)> {
    if let Some(err) = q.error {
        return Err(AppError::BadRequest(if err == "access_denied" { "You didn't allow Deck Edit to use Google Drive.".into() } else { format!("Google said: {err}") }));
    }
    let (Some(code), Some(st)) = (q.code, q.state) else {
        return Err(AppError::BadRequest("Google's answer is missing its code.".into()));
    };
    let pending = state.google.pending.lock().unwrap().remove(&st).filter(|p| p.at.elapsed() < PENDING_TTL);
    let Some(pending) = pending else {
        return Err(AppError::BadRequest("This sign-in expired or was already used.".into()));
    };
    let cfg = state.google.config();
    let res = state
        .google
        .http
        .post(token_url())
        .form(&[
            ("code", code.as_str()),
            ("client_id", cfg.client_id.as_str()),
            ("client_secret", cfg.client_secret.as_str()),
            ("redirect_uri", redirect_uri(state).as_str()),
            ("grant_type", "authorization_code"),
            ("code_verifier", pending.verifier.as_str()),
        ])
        .send()
        .await
        .map_err(|e| AppError::Internal(format!("Couldn't reach Google: {e}")))?;
    let ok = res.status().is_success();
    let v: Value = res.json().await.unwrap_or(json!({}));
    if !ok {
        return Err(AppError::BadRequest(google_error(&v, "Google refused the sign-in")));
    }
    let access = v.get("access_token").and_then(Value::as_str).unwrap_or("").to_string();
    let secs = v.get("expires_in").and_then(Value::as_u64).unwrap_or(3600);
    // Google sends a refresh token on consent; keep the one we had if it didn't.
    let refresh = v
        .get("refresh_token")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| state.google.account().map(|a| a.refresh_token))
        .ok_or_else(|| AppError::BadRequest("Google didn't allow offline access — try signing in again.".into()))?;
    let scope = v.get("scope").and_then(Value::as_str).unwrap_or("").to_string();
    if !scope.is_empty() && !scope.contains(cfg.access.drive_scope()) {
        return Err(AppError::BadRequest("Drive access wasn't allowed — tick the Google Drive box on Google's page.".into()));
    }
    let who: Value = match state.google.http.get(userinfo_url()).bearer_auth(&access).send().await {
        Ok(r) => r.json().await.unwrap_or(json!({})),
        Err(_) => json!({}),
    };
    let email = who.get("email").and_then(Value::as_str).unwrap_or("").to_string();
    let account = Account {
        refresh_token: refresh,
        email: email.clone(),
        name: who.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
        scope,
        signed_in_at: chrono::Utc::now().to_rfc3339(),
    };
    write_private(&state.google.account_file, serde_json::to_string_pretty(&account)?.as_bytes())?;
    *state.google.token.lock().await = Some((access, Instant::now() + Duration::from_secs(secs)));
    state.publish(json!({ "type": "googleAuth" }));
    tracing::info!("signed in to Google");
    Ok((if email.is_empty() { "your Google account".into() } else { email }, pending.picker))
}

async fn signout(State(state): State<AppState>) -> Result<Json<Value>> {
    if let Some(a) = state.google.account() {
        // Best effort: tell Google too.
        let _ = state.google.http.post(revoke_url()).form(&[("token", a.refresh_token.as_str())]).send().await;
    }
    let _ = std::fs::remove_file(&state.google.account_file);
    state.google.invalidate().await;
    state.publish(json!({ "type": "googleAuth" }));
    Ok(Json(status_json(&state)))
}

/// What Google's picker page needs: a token, the API key, the app id.
async fn picker_config(State(state): State<AppState>) -> Result<Json<Value>> {
    let cfg = state.google.config();
    if cfg.api_key.is_empty() || cfg.app_id.is_empty() {
        return Err(AppError::BadRequest("Google Drive setup is missing the Picker's API key or the app id (Cloud project number).".into()));
    }
    let token = state.google.access_token().await?;
    let email = state.google.account().map(|a| a.email).unwrap_or_default();
    Ok(Json(json!({ "accessToken": token, "apiKey": cfg.api_key, "appId": cfg.app_id, "email": email })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkce_challenge_is_s256() {
        // base64url(sha256(verifier)), unpadded — checked against Python's hashlib + base64.
        assert_eq!(challenge_of("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWStp6Hw"), "YG4t32GChhiYiRO25oMz8y45wPtoM_v3fhIKal-vBkE");
    }

    #[test]
    fn settings_win_over_the_environment_and_the_build() {
        let none = HashMap::new();
        let file = parse_env("DECKEDIT_TEST_UNSET_VAR=from-file\n");
        assert_eq!(pick(" saved ", &file, "DECKEDIT_TEST_UNSET_VAR", Some("built")), "saved");
        assert_eq!(pick("", &file, "DECKEDIT_TEST_UNSET_VAR", Some("built")), "from-file");
        assert_eq!(pick("", &none, "DECKEDIT_TEST_UNSET_VAR", Some(" built ")), "built");
        assert_eq!(pick("", &none, "DECKEDIT_TEST_UNSET_VAR", None), "");
    }

    #[test]
    fn setup_files_read_like_env_files() {
        let v = parse_env("# Deck Edit\n\nexport DECKEDIT_GOOGLE_CLIENT_ID = \"abc.apps.googleusercontent.com\"\nDECKEDIT_GOOGLE_API_KEY='AIza x'\nDECKEDIT_GOOGLE_APP_ID=123\nEMPTY=\nnot a line\n");
        assert_eq!(v.get("DECKEDIT_GOOGLE_CLIENT_ID").map(String::as_str), Some("abc.apps.googleusercontent.com"));
        assert_eq!(v.get("DECKEDIT_GOOGLE_API_KEY").map(String::as_str), Some("AIza x"));
        assert_eq!(v.get("DECKEDIT_GOOGLE_APP_ID").map(String::as_str), Some("123"));
        assert!(!v.contains_key("EMPTY") && v.len() == 3);
    }

    #[test]
    fn access_scopes() {
        assert_eq!(Access::parse("full"), Access::Full);
        assert_eq!(Access::parse(""), Access::File);
        assert_eq!(Access::parse("anything"), Access::File);
        let cfg = ClientConfig { client_id: "a".into(), client_secret: "".into(), api_key: "k".into(), app_id: "".into(), access: Access::File, domain: String::new(), built_in: false, source: "setup" };
        assert_eq!(cfg.missing(), vec!["clientSecret", "appId"]);
        assert!(cfg.scope().ends_with("/auth/drive.file"));
    }

    #[test]
    fn google_errors_read_from_any_shape() {
        assert_eq!(google_error(&json!({ "error": "invalid_grant", "error_description": "Bad" }), "x"), "Bad");
        assert_eq!(google_error(&json!({ "error": { "code": 404, "message": "File not found" } }), "x"), "File not found");
        assert_eq!(google_error(&json!({}), "x"), "x");
    }

    #[test]
    fn urls_encode_names() {
        assert_eq!(urlencode("a b/ä"), "a%20b%2F%C3%A4");
    }
}
