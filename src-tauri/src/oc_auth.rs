//! OC/Supabase native auth — the faithful, permanent flow (Option B).
//!
//! Mirrors June's `os_accounts` pattern, retargeted to OpenComputer/Supabase:
//!   Sign-in button -> open the SYSTEM BROWSER at `{OC_ORIGIN}/auth/desktop`
//!   -> user logs in (real Supabase) -> the page POSTs the session to this app's
//!   loopback listener -> we stash `{access_token, refresh_token, ...}` in the
//!   macOS Keychain and auto-refresh. The frontend only calls the commands below;
//!   the token never lives in the JS bundle.
//!
//! Commands: `oc_login`, `oc_status`, `oc_access_token`, `oc_logout`.

use crate::domain::types::AppError;
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;

const KEYCHAIN_SERVICE: &str = "network.opencomputer.desktop.session";
const KEYCHAIN_USER: &str = "session";
const LOGIN_TIMEOUT: Duration = Duration::from_secs(300);
const READ_TIMEOUT: Duration = Duration::from_secs(15);

// Lets `oc_cancel_login` (SignInStep's Cancel) abort an in-flight `oc_login` so
// its promise rejects and the UI resets instead of hanging until LOGIN_TIMEOUT.
static LOGIN_CANCEL: Mutex<Option<oneshot::Sender<()>>> = Mutex::new(None);

// --- config (Rust runtime env — never the frontend bundle) --------------------
fn oc_origin() -> String {
    std::env::var("OC_WORKSPACE_ORIGIN")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "http://localhost:3000".to_string())
        .trim_end_matches('/')
        .to_string()
}
fn supabase_url() -> String {
    std::env::var("SUPABASE_URL")
        .or_else(|_| std::env::var("VITE_SUPABASE_URL"))
        .unwrap_or_default()
        .trim_end_matches('/')
        .to_string()
}
fn supabase_anon() -> String {
    std::env::var("SUPABASE_ANON_KEY")
        .or_else(|_| std::env::var("VITE_SUPABASE_ANON_KEY"))
        .unwrap_or_default()
}

fn now_secs() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

// --- stored session -----------------------------------------------------------
#[derive(Serialize, Deserialize, Clone)]
struct StoredSession {
    access_token: String,
    refresh_token: String,
    /// epoch seconds
    expires_at: i64,
    #[serde(default)]
    user: serde_json::Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcStatus {
    signed_in: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    user: Option<serde_json::Value>,
}

/// Body the `/auth/desktop` page POSTs back to the loopback.
#[derive(Deserialize)]
struct CallbackBody {
    state: String,
    access_token: String,
    refresh_token: String,
    expires_at: Option<i64>,
    #[serde(default)]
    user: serde_json::Value,
}

fn store(session: &StoredSession) -> Result<(), AppError> {
    let json =
        serde_json::to_string(session).map_err(|e| AppError::new("oc_auth_serialize", e.to_string()))?;
    keyring::Entry::new(KEYCHAIN_SERVICE, KEYCHAIN_USER)
        .and_then(|e| e.set_password(&json))
        .map_err(|e| AppError::new("oc_auth_keychain", e.to_string()))
}
fn load() -> Option<StoredSession> {
    keyring::Entry::new(KEYCHAIN_SERVICE, KEYCHAIN_USER)
        .ok()
        .and_then(|e| e.get_password().ok())
        .and_then(|json| serde_json::from_str(&json).ok())
}
fn clear() {
    if let Ok(e) = keyring::Entry::new(KEYCHAIN_SERVICE, KEYCHAIN_USER) {
        let _ = e.delete_credential();
    }
}

// --- HTTP loopback ------------------------------------------------------------
fn find_subslice(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

/// Reads a full HTTP request (headers + Content-Length body). Returns
/// (method, path, body).
async fn read_request(stream: &mut TcpStream) -> Result<(String, String, String), AppError> {
    let mut buf: Vec<u8> = Vec::with_capacity(8192);
    let mut tmp = [0u8; 8192];
    let mut header_end: Option<usize> = None;
    loop {
        let n = match tokio::time::timeout(READ_TIMEOUT, stream.read(&mut tmp)).await {
            Ok(Ok(0)) => break,
            Ok(Ok(n)) => n,
            _ => break,
        };
        buf.extend_from_slice(&tmp[..n]);
        if header_end.is_none() {
            header_end = find_subslice(&buf, b"\r\n\r\n");
        }
        if let Some(pos) = header_end {
            let head = String::from_utf8_lossy(&buf[..pos]);
            let content_len = head
                .lines()
                .find_map(|l| {
                    let (k, v) = l.split_once(':')?;
                    if k.trim().eq_ignore_ascii_case("content-length") {
                        v.trim().parse::<usize>().ok()
                    } else {
                        None
                    }
                })
                .unwrap_or(0);
            if buf.len() >= pos + 4 + content_len {
                break;
            }
        }
    }
    let pos = header_end.ok_or_else(|| AppError::new("oc_loopback_read", "malformed request"))?;
    let head = String::from_utf8_lossy(&buf[..pos]).to_string();
    let mut parts = head.lines().next().unwrap_or("").split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let path = parts.next().unwrap_or("").to_string();
    let body = String::from_utf8_lossy(&buf[(pos + 4)..]).to_string();
    Ok((method, path, body))
}

async fn write_resp(stream: &mut TcpStream, status: &str, extra_headers: &str, body: &str) {
    let resp = format!(
        "HTTP/1.1 {status}\r\n{extra_headers}Content-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(resp.as_bytes()).await;
    let _ = stream.flush().await;
}

fn cors_headers(origin: &str) -> String {
    format!(
        "Access-Control-Allow-Origin: {origin}\r\nAccess-Control-Allow-Methods: POST, OPTIONS\r\nAccess-Control-Allow-Headers: content-type\r\nAccess-Control-Max-Age: 600\r\n"
    )
}

const SUCCESS_HTML: &str =
    "<!doctype html><meta charset=utf-8><title>Signed in</title><body style=\"font-family:system-ui;padding:3rem;text-align:center\"><h2>Signed in ✓</h2><p>You can return to the app.</p></body>";

/// Accepts loopback connections until the real callback POST arrives.
async fn accept_callback(listener: &TcpListener, expected_state: &str) -> Result<StoredSession, AppError> {
    let origin = oc_origin();
    loop {
        let (mut stream, _) = listener
            .accept()
            .await
            .map_err(|e| AppError::new("oc_loopback_accept", e.to_string()))?;
        let (method, path, body) = match read_request(&mut stream).await {
            Ok(v) => v,
            Err(_) => continue,
        };
        let is_callback = path.split('?').next() == Some("/callback");
        if method.eq_ignore_ascii_case("OPTIONS") {
            write_resp(&mut stream, "204 No Content", &cors_headers(&origin), "").await;
            continue;
        }
        if method.eq_ignore_ascii_case("POST") && is_callback {
            match serde_json::from_str::<CallbackBody>(&body) {
                Ok(cb) if cb.state == expected_state => {
                    write_resp(&mut stream, "200 OK", &cors_headers(&origin), SUCCESS_HTML).await;
                    return Ok(StoredSession {
                        access_token: cb.access_token,
                        refresh_token: cb.refresh_token,
                        expires_at: cb.expires_at.unwrap_or_else(|| now_secs() + 3000),
                        user: cb.user,
                    });
                }
                _ => {
                    write_resp(&mut stream, "400 Bad Request", &cors_headers(&origin), "bad callback").await;
                    continue;
                }
            }
        }
        write_resp(&mut stream, "404 Not Found", "", "not found").await;
    }
}

// --- Supabase refresh ---------------------------------------------------------
async fn refresh(session: &StoredSession) -> Result<StoredSession, AppError> {
    let url = format!("{}/auth/v1/token?grant_type=refresh_token", supabase_url());
    let anon = supabase_anon();
    let resp = reqwest::Client::new()
        .post(&url)
        .header("apikey", &anon)
        .json(&serde_json::json!({ "refresh_token": session.refresh_token }))
        .send()
        .await
        .map_err(|e| AppError::new("oc_refresh_net", e.to_string()))?;
    let data: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| AppError::new("oc_refresh_parse", e.to_string()))?;
    let access_token = data
        .get("access_token")
        .and_then(|v| v.as_str())
        .ok_or_else(|| AppError::new("oc_refresh_failed", "no access_token"))?
        .to_string();
    let refresh_token = data
        .get("refresh_token")
        .and_then(|v| v.as_str())
        .unwrap_or(&session.refresh_token)
        .to_string();
    let expires_at = data
        .get("expires_at")
        .and_then(|v| v.as_i64())
        .unwrap_or_else(|| now_secs() + 3000);
    let user = data.get("user").cloned().unwrap_or(session.user.clone());
    let next = StoredSession { access_token, refresh_token, expires_at, user };
    store(&next)?;
    Ok(next)
}

/// Returns a session with a non-expired access token, refreshing if needed.
async fn valid_session() -> Result<StoredSession, AppError> {
    crate::os_accounts::load_local_env();
    let session = load().ok_or_else(|| AppError::new("oc_not_signed_in", "Not signed in."))?;
    if session.expires_at - now_secs() > 60 {
        Ok(session)
    } else {
        refresh(&session).await
    }
}

// --- commands -----------------------------------------------------------------
#[tauri::command]
pub async fn oc_login() -> Result<OcStatus, AppError> {
    crate::os_accounts::load_local_env();
    let state = uuid::Uuid::new_v4().to_string();
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|e| AppError::new("oc_loopback_bind", e.to_string()))?;
    let port = listener
        .local_addr()
        .map_err(|e| AppError::new("oc_loopback_addr", e.to_string()))?
        .port();
    let url = format!("{}/auth/desktop?port={}&state={}", oc_origin(), port, state);
    crate::os_accounts::open_in_browser(&url)?;
    // Arm cancellation only after the browser is open, so an early failure above
    // never leaves a stale sender behind.
    let (cancel_tx, cancel_rx) = oneshot::channel::<()>();
    *LOGIN_CANCEL.lock().unwrap() = Some(cancel_tx);
    let session = tokio::select! {
        biased;
        _ = cancel_rx => {
            let _ = LOGIN_CANCEL.lock().unwrap().take();
            return Err(AppError::new("oc_login_cancelled", "Sign-in cancelled."));
        }
        res = tokio::time::timeout(LOGIN_TIMEOUT, accept_callback(&listener, &state)) => {
            let _ = LOGIN_CANCEL.lock().unwrap().take();
            res.map_err(|_| {
                AppError::new("oc_login_timeout", "Sign-in timed out. Please try again.")
            })??
        }
    };
    store(&session)?;
    Ok(OcStatus { signed_in: true, user: Some(session.user) })
}

/// Abort an in-flight `oc_login` (SignInStep's Cancel). Idempotent no-op if no
/// login is pending.
#[tauri::command]
pub async fn oc_cancel_login() -> Result<(), AppError> {
    if let Some(tx) = LOGIN_CANCEL.lock().unwrap().take() {
        let _ = tx.send(());
    }
    Ok(())
}

#[tauri::command]
pub async fn oc_status() -> Result<OcStatus, AppError> {
    match valid_session().await {
        Ok(session) => Ok(OcStatus { signed_in: true, user: Some(session.user) }),
        Err(_) => Ok(OcStatus { signed_in: false, user: None }),
    }
}

#[tauri::command]
pub async fn oc_access_token() -> Result<String, AppError> {
    Ok(valid_session().await?.access_token)
}

#[tauri::command]
pub async fn oc_logout() -> Result<(), AppError> {
    clear();
    Ok(())
}

// --- June account bridge (Stage 1: identity) ----------------------------------
// Maps our OC/Supabase session into June's native AccountStatus/AccountUser shape
// so June's existing account UI (footer, greeting, gating, sign-out) shows the
// real OC user with ZERO UI changes. We reuse June's OWN local-dev stub when
// OS_JUNE_LOCAL_DEV is set, preserving the no-login UI-dev mode untouched.

fn sv_str<'a>(v: &'a serde_json::Value, key: &str) -> Option<&'a str> {
    v.get(key)
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}
fn meta_str<'a>(user: &'a serde_json::Value, key: &str) -> Option<&'a str> {
    user.get("user_metadata").and_then(|m| sv_str(m, key))
}

/// Supabase `user` JSON -> June's `AccountUser`.
fn map_user(user: &serde_json::Value) -> crate::os_accounts::AccountUser {
    let email = sv_str(user, "email").map(str::to_string);
    let email_local = email
        .as_deref()
        .and_then(|e| e.split('@').next())
        .map(str::to_string);
    let display_name = meta_str(user, "full_name")
        .or_else(|| meta_str(user, "name"))
        .map(str::to_string)
        .or_else(|| email_local.clone())
        .or_else(|| email.clone());
    let avatar_url = meta_str(user, "avatar_url")
        .or_else(|| meta_str(user, "picture"))
        .map(str::to_string);
    crate::os_accounts::AccountUser {
        id: sv_str(user, "id").unwrap_or_default().to_string(),
        handle: email_local.unwrap_or_else(|| "user".to_string()),
        email,
        display_name,
        avatar_url,
        avatar_seed: None,
    }
}

/// Session -> June's `AccountStatus`. `configured:true` (so the sign-in gate +
/// button engage) and `local_dev:false` (so Sign out shows). Stage 1 leaves
/// balance/subscription/portal_url None — usage/plan land in Stage 2.
fn map_status(session: Option<StoredSession>) -> crate::os_accounts::AccountStatus {
    match session {
        Some(s) => crate::os_accounts::AccountStatus {
            signed_in: true,
            configured: true,
            local_dev: false,
            user: Some(map_user(&s.user)),
            ..Default::default()
        },
        None => crate::os_accounts::AccountStatus {
            signed_in: false,
            configured: true,
            ..Default::default()
        },
    }
}

/// Full account status (may refresh the token). June's account layer calls this
/// via the repointed `osAccountsStatus` wrapper.
#[tauri::command]
pub async fn oc_account_status() -> Result<crate::os_accounts::AccountStatus, AppError> {
    // Preserve June's local-dev toggle: OS_JUNE_LOCAL_DEV -> "Local developer", no login.
    if crate::os_accounts::local_dev_enabled() {
        return Ok(crate::os_accounts::local_dev_account_status());
    }
    Ok(map_status(valid_session().await.ok()))
}

/// Keychain-only fast path (no network/refresh) for first paint. A ~expired
/// token reads as signed-out; the full `oc_account_status` reconciles right after.
#[tauri::command]
pub async fn oc_account_status_local() -> Result<crate::os_accounts::AccountStatus, AppError> {
    if crate::os_accounts::local_dev_enabled() {
        return Ok(crate::os_accounts::local_dev_account_status());
    }
    crate::os_accounts::load_local_env();
    let session = load().filter(|s| s.expires_at - now_secs() > 60);
    Ok(map_status(session))
}
