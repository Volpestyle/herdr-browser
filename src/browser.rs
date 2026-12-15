//! A native browser hosted by the window, using existing mod-pane identities.
//! Website JavaScript never receives a bridge to Herdr's privileged mod runtime.
use gpui::prelude::FluentBuilder as _;
use gpui::*;
use gpui_base::input::{Input, InputEvent, InputState};
use serde_json::{Value, json};
use std::cell::{Cell, RefCell};
use std::rc::Rc;

pub mod history;
pub mod history_ui;
pub mod icons;
pub mod markdown;
pub use history::{BrowserHistory, ClosedBrowser, ClosedBrowsers};
pub use history_ui::{HISTORY_MOD, HistoryView};
pub use icons::{pane_icon, site_icon};
#[cfg(target_os = "macos")]
pub mod cdp;
#[cfg(target_os = "macos")]
mod control;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub mod runtime;

pub fn is_page_command(name: &str) -> bool {
    matches!(
        name,
        "browser.frames"
            | "browser.snapshot"
            | "browser.cdp"
            | "browser.read"
            | "browser.eval"
            | "browser.tools"
            | "browser.tool"
            | "browser.download"
            | "browser.upload"
            | "browser.click"
            | "browser.type"
            | "browser.signin"
            | "browser.press"
            | "browser.scroll"
            | "browser.wait"
            | "browser.screenshot"
            | "browser.record"
    )
}

pub const MOD: &str = "native-browser";

/// What kind of pointer gesture an agent performed on a browser pane.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PointerAction {
    /// Built-in CLI click (`browser.click`, `browser.type`, `browser.signin`): glide, then squish + ripple.
    Click,
    /// Immediate press (Playwright / CDP `mousePressed`): move and squish + ripple now.
    Tap,
    /// Pointer motion (Playwright / CDP `mouseMoved`): smooth glide, no click ripple.
    Move,
    /// Scroll gesture (`browser.scroll` or CDP `mouseWheel`): glide to scroll point, no click ripple.
    Scroll,
    /// Non-pointer agent activity (eval, navigate, snapshot, read, press, screenshot, CDP fill/type).
    Activity,
}

/// Visual pointer and target-element update for an agent driving a browser pane.
#[derive(Clone, Copy, Debug)]
pub struct PointerUpdate<'a> {
    /// Stable per-agent key used to pick a persistent color slot.
    pub caller: Option<&'a str>,
    /// Short human-readable label rendered in the colored pill next to the cursor.
    pub label: Option<&'a str>,
    /// Optional CSS viewport position; `None` keeps an already-active cursor at its last real position without spawning a parked cursor.
    pub pos: Option<(f64, f64)>,
    /// Optional CSS viewport bounding box `[x, y, width, height]` of the targeted element to outline.
    pub rect: Option<[f64; 4]>,
    pub action: PointerAction,
}

/// Whether followed links open here: settings.json `links: "system"` sends them to the default browser.
pub fn opens_links() -> bool {
    !std::fs::read_to_string(crate::settings::path())
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .is_some_and(|v| v["links"] == "system")
}

/// Whether clicked local text/code file links open in Neovim inside Herdr:
/// settings.json `file_links: "system"` sends them to the system default app.
pub fn opens_files_in_nvim() -> bool {
    !std::fs::read_to_string(crate::settings::path())
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .is_some_and(|v| v["file_links"] == "system")
}

#[derive(Debug, Clone)]
pub enum BrowserEvent {
    MetaChanged,
    HandoffFocusCaller(String),
    HandoffDone {
        pane: String,
        profile: String,
        url: String,
        caller_terminal: Option<String>,
        caller_label: Option<String>,
        message: String,
        notify_caller: bool,
    },
}

pub const HANDOFF_MESSAGE_MAX: usize = 500;

/// Normalize a human-handoff instruction: strip control characters, collapse whitespace,
/// reject empty text, and bound length to match external consumers (e.g. live handoff cards).
pub fn sanitize_handoff_message(raw: &str) -> Result<String, String> {
    let mut cleaned = String::new();
    let mut pending_space = false;
    let mut chars = 0usize;
    for ch in raw.chars() {
        let is_space = ch.is_whitespace() || ch.is_control();
        if is_space {
            if !cleaned.is_empty() {
                pending_space = true;
            }
            continue;
        }
        if pending_space {
            if chars + 1 >= HANDOFF_MESSAGE_MAX {
                break;
            }
            cleaned.push(' ');
            chars += 1;
            pending_space = false;
        }
        if chars >= HANDOFF_MESSAGE_MAX {
            break;
        }
        cleaned.push(ch);
        chars += 1;
    }
    if cleaned.is_empty() {
        return Err("browser.handoff message must not be empty".into());
    }
    Ok(cleaned)
}

pub fn utc_rfc3339_now() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format_utc_rfc3339(secs)
}

fn format_utc_rfc3339(unix_secs: u64) -> String {
    let days = (unix_secs / 86_400) as i64;
    let sod = unix_secs % 86_400;
    let hour = sod / 3600;
    let min = (sod % 3600) / 60;
    let sec = sod % 60;
    // Howard Hinnant civil-from-days algorithm (UTC, proleptic Gregorian).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(m <= 2);
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}Z")
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Handoff {
    pub message: String,
    pub requested_at: String,
    pub caller: Option<String>,
    pub caller_terminal: Option<String>,
    pub caller_label: Option<String>,
}

impl Handoff {
    pub fn new(
        message: String,
        caller: Option<String>,
        caller_terminal: Option<String>,
        caller_label: Option<String>,
    ) -> Self {
        Self {
            message,
            requested_at: utc_rfc3339_now(),
            caller: caller.filter(|s| !s.trim().is_empty()),
            caller_terminal: caller_terminal.filter(|s| !s.trim().is_empty()),
            caller_label: caller_label.filter(|s| !s.trim().is_empty()),
        }
    }

    pub fn from_value(value: &Value) -> Option<Self> {
        let obj = value.as_object()?;
        let message = sanitize_handoff_message(obj.get("message")?.as_str()?).ok()?;
        let requested_at = obj
            .get("requested_at")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(utc_rfc3339_now);
        let opt_str = |key: &str| {
            obj.get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        };
        Some(Self {
            message,
            requested_at,
            caller: opt_str("caller"),
            caller_terminal: opt_str("caller_terminal"),
            caller_label: opt_str("caller_label"),
        })
    }

    pub fn to_json(&self) -> Value {
        let mut map = serde_json::Map::new();
        map.insert("message".into(), json!(self.message));
        map.insert("requested_at".into(), json!(self.requested_at));
        if let Some(caller) = &self.caller {
            map.insert("caller".into(), json!(caller));
        }
        if let Some(terminal) = &self.caller_terminal {
            map.insert("caller_terminal".into(), json!(terminal));
        }
        if let Some(label) = &self.caller_label {
            map.insert("caller_label".into(), json!(label));
        }
        Value::Object(map)
    }

    pub fn requester_display(&self) -> String {
        self.caller_label
            .as_deref()
            .or(self.caller_terminal.as_deref())
            .or(self.caller.as_deref())
            .unwrap_or("Agent")
            .to_owned()
    }
}

#[derive(Debug)]
pub enum Event {
    Ready,
    Loading(String),
    Loaded(String),
    Title(String),
    Open(String),
    Command(&'static str),
    FocusUrl,
    Find,
    FindNext(bool),
    FindResult {
        count: usize,
        active: usize,
        final_update: bool,
    },
    Focused,
    Notice(String),
    Error(String),
    Auth(Auth),
    ExternalProtocol(ExternalProtocol),
    MediaPermission(MediaPermission),
    MediaPermissionChanged(String),
    Closed,
}

pub fn url_label(url: &str) -> String {
    let trimmed = url.trim();
    if trimmed.is_empty() || trimmed == "about:blank" {
        return "Browser".into();
    }
    let Ok(parsed) = url::Url::parse(trimmed) else {
        return "Browser".into();
    };
    let Some(host) = parsed.host_str() else {
        return "Browser".into();
    };
    let host = host.strip_prefix("www.").unwrap_or(host);
    match parsed.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_owned(),
    }
}

fn same_host(a: &str, b: &str) -> bool {
    let host = |s: &str| {
        url::Url::parse(s)
            .ok()
            .and_then(|u| Some((u.host_str()?.to_owned(), u.port())))
    };
    matches!((host(a), host(b)), (Some(ha), Some(hb)) if ha == hb)
}

pub(crate) fn is_web_url(url: &str) -> bool {
    url::Url::parse(url.trim())
        .is_ok_and(|u| matches!(u.scheme(), "http" | "https") && u.host_str().is_some())
}

/// Persisted browser state that lives beside `hc`'s shared layout document
/// (terminal -> last opened browser pane bindings so running agents keep their
/// default pane across app restarts, plus recently closed browser tabs/panes).
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct SessionState {
    #[serde(default)]
    pub openers: std::collections::HashMap<String, String>,
    #[serde(default)]
    pub closed: Vec<ClosedBrowser>,
}

impl SessionState {
    pub fn path() -> std::path::PathBuf {
        crate::mods::app_dir().join("browser-state.json")
    }

    pub fn load_from(path: &std::path::Path) -> Self {
        std::fs::read_to_string(path)
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default()
    }

    pub fn save_to(&self, path: &std::path::Path) -> std::io::Result<()> {
        let text = serde_json::to_string_pretty(self).map_err(std::io::Error::other)? + "\n";
        crate::persist::write_atomic(path, text)
    }

    pub fn prune(&mut self, keep_pane: impl Fn(&str) -> bool) {
        self.openers.retain(|_, pane| keep_pane(pane));
    }
}

/// Normalize a media permission origin to a secure `https://` or local `http://` origin.
pub fn normalize_media_origin(raw: &str) -> Option<String> {
    let parsed = url::Url::parse(raw.trim()).ok()?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    let secure = match parsed.scheme() {
        "https" => true,
        "http" => {
            matches!(host.as_str(), "localhost" | "127.0.0.1" | "[::1]" | "::1")
                || host.ends_with(".localhost")
        }
        _ => false,
    };
    if !secure {
        return None;
    }
    match parsed.port() {
        Some(port) => Some(format!("{}://{host}:{port}", parsed.scheme())),
        None => Some(format!("{}://{host}", parsed.scheme())),
    }
}

pub fn media_permission_label(audio: bool, video: bool) -> Option<&'static str> {
    match (audio, video) {
        (true, true) => Some("camera and microphone"),
        (true, false) => Some("microphone"),
        (false, true) => Some("camera"),
        (false, false) => None,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MediaDecision {
    Allow,
    Deny,
    Prompt { audio: bool, video: bool },
}

/// Persisted per-origin camera and microphone choices, stored in media-permissions.json.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MediaPermissions {
    map: std::collections::HashMap<String, bool>,
    path: std::path::PathBuf,
}
impl Global for MediaPermissions {}

impl MediaPermissions {
    pub fn path() -> std::path::PathBuf {
        crate::mods::app_dir().join("media-permissions.json")
    }

    pub fn load() -> Self {
        Self::load_from(&Self::path())
    }

    pub fn load_from(path: &std::path::Path) -> Self {
        let map = std::fs::read_to_string(path)
            .ok()
            .and_then(|text| serde_json::from_str::<std::collections::HashMap<String, bool>>(&text).ok())
            .unwrap_or_default();
        Self {
            map,
            path: path.to_path_buf(),
        }
    }

    pub fn reload(&mut self) {
        self.map = Self::load_from(&self.path).map;
    }

    pub fn save(&self) {
        self.save_to(&self.path);
    }

    pub fn save_to(&self, path: &std::path::Path) {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let Ok(bytes) = serde_json::to_vec_pretty(&self.map) else {
            return;
        };
        let temp = path.with_extension("json.tmp");
        if std::fs::write(&temp, bytes).is_ok() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(0o600));
            }
            if std::fs::rename(&temp, path).is_err() {
                let _ = std::fs::remove_file(&temp);
            }
        }
    }

    pub fn capability(&self, origin: &str, kind: &str) -> Option<bool> {
        self.map
            .get(&format!("{origin}|{kind}"))
            .or_else(|| self.map.get(&format!("{origin}|camera_and_microphone")))
            .copied()
    }

    pub fn site_state(&self, origin: &str) -> (Option<bool>, Option<bool>) {
        (
            self.capability(origin, "camera"),
            self.capability(origin, "microphone"),
        )
    }

    pub fn evaluate(&self, origin: &str, audio: bool, video: bool) -> MediaDecision {
        if !audio && !video {
            return MediaDecision::Deny;
        }
        let saved_audio = self.capability(origin, "microphone");
        let saved_video = self.capability(origin, "camera");
        if (audio && saved_audio == Some(false)) || (video && saved_video == Some(false)) {
            return MediaDecision::Deny;
        }
        let ask_audio = audio && saved_audio != Some(true);
        let ask_video = video && saved_video != Some(true);
        if !ask_audio && !ask_video {
            MediaDecision::Allow
        } else {
            MediaDecision::Prompt {
                audio: ask_audio,
                video: ask_video,
            }
        }
    }

    pub fn set(&mut self, origin: &str, audio: bool, video: bool, allowed: bool) {
        let legacy_key = format!("{origin}|camera_and_microphone");
        if let Some(legacy) = self.map.remove(&legacy_key) {
            self.map.entry(format!("{origin}|camera")).or_insert(legacy);
            self.map.entry(format!("{origin}|microphone")).or_insert(legacy);
        }
        if video {
            self.map.insert(format!("{origin}|camera"), allowed);
        }
        if audio {
            self.map.insert(format!("{origin}|microphone"), allowed);
        }
    }
}

/// A page's camera/microphone access request, answered inline in the pane. Dropping cancels it.
pub struct MediaPermission {
    pub origin: String,
    pub audio: bool,
    pub video: bool,
    pub ask_audio: bool,
    pub ask_video: bool,
    pub reply: Option<Box<dyn FnOnce(bool)>>,
}

impl MediaPermission {
    fn prompt_label(&self) -> String {
        let kind = media_permission_label(self.ask_audio, self.ask_video)
            .or_else(|| media_permission_label(self.audio, self.video))
            .unwrap_or("camera or microphone");
        format!("Allow {} to use your {kind}?", url_label(&self.origin))
    }

    fn resolve(&mut self, allowed: bool) {
        if let Some(reply) = self.reply.take() {
            reply(allowed);
        }
    }
}

impl Drop for MediaPermission {
    fn drop(&mut self) {
        self.resolve(false);
    }
}

impl std::fmt::Debug for MediaPermission {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "MediaPermission(origin={}, audio={}, video={})",
            self.origin, self.audio, self.video
        )
    }
}

/// A page's HTTP sign-in challenge, answered from the pane. Dropping it cancels.
pub struct Auth {
    pub origin: String,
    pub host: String,
    pub port: i32,
    pub is_proxy: bool,
    pub realm: String,
    pub reply: Option<Box<dyn FnOnce(Option<(String, String)>)>>,
}
impl Auth {
    fn prompt_label(&self) -> String {
        let target = if self.is_proxy {
            if self.port > 0 {
                format!("proxy {}:{}", self.host, self.port)
            } else {
                format!("proxy {}", self.host)
            }
        } else if !self.origin.is_empty() {
            self.origin.clone()
        } else if self.port > 0 {
            format!("{}:{}", self.host, self.port)
        } else {
            self.host.clone()
        };
        if self.realm.is_empty() {
            format!("Sign in to {target}")
        } else {
            format!("Sign in to {target} ({})", self.realm)
        }
    }
}
impl Drop for Auth {
    fn drop(&mut self) {
        if let Some(reply) = self.reply.take() {
            reply(None);
        }
    }
}
impl std::fmt::Debug for Auth {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Auth(proxy={}, origin={}, host={}:{})", self.is_proxy, self.origin, self.host, self.port)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExternalProtocol {
    pub url: String,
    pub scheme: String,
    pub app: String,
    pub origin: String,
}
impl ExternalProtocol {
    fn prompt_label(&self) -> String {
        if self.origin.is_empty() {
            format!("Open {} ({}:)?", self.app, self.scheme)
        } else {
            format!("{} wants to open {} ({}:)", self.origin, self.app, self.scheme)
        }
    }
}

#[cfg(target_os = "macos")]
fn auth_challenge_url(origin: &str, host: &str, port: i32) -> Option<url::Url> {
    if let Ok(parsed) = url::Url::parse(origin.trim()) {
        if matches!(parsed.scheme(), "http" | "https") && parsed.host_str().is_some() {
            return Some(parsed);
        }
    }
    let host = host.trim();
    if host.is_empty() {
        return None;
    }
    // Without an origin URL from CEF, never assume HTTPS.
    let candidate = if port > 0 && port <= 65535 {
        format!("http://{host}:{port}/")
    } else {
        format!("http://{host}/")
    };
    url::Url::parse(&candidate).ok()
}

/// Normalize address-bar input, while keeping non-web schemes out of navigation.
pub fn address(input: &str) -> Result<String, String> {
    let text = input.trim();
    if text.is_empty() || text == "about:blank" {
        return Ok("about:blank".into());
    }
    let local =
        text.starts_with("localhost") || text.starts_with("127.") || text.starts_with("[::1]");
    let candidate = if local {
        format!("http://{text}")
    } else if text.contains("://")
        || text.starts_with("javascript:")
        || text.starts_with("data:")
        || text.starts_with("file:")
        || text.starts_with("about:")
    {
        text.into()
    } else if !text.chars().any(char::is_whitespace) && text.contains('.') {
        format!("https://{text}")
    } else {
        let query = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("q", text)
            .finish();
        format!("https://duckduckgo.com/?{query}")
    };
    let parsed = url::Url::parse(&candidate).map_err(|e| format!("Invalid address: {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err("Only HTTP and HTTPS pages can be opened here.".into());
    }
    Ok(parsed.into())
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct Favorite {
    title: String,
    url: String,
}

/// The favorites bar every browser pane shows, saved in favorites.json.
struct Favorites(Vec<Favorite>);
impl Global for Favorites {}

impl Favorites {
    fn path() -> std::path::PathBuf {
        crate::mods::app_dir().join("favorites.json")
    }
    fn load() -> Self {
        let path = Self::path();
        let Ok(bytes) = std::fs::read(&path) else { return Self(Vec::new()) };
        match serde_json::from_slice(&bytes) {
            Ok(list) => Self(list),
            Err(e) => {
                tracing::warn!("favorites.json unreadable ({e}); kept as favorites.json.bad");
                let _ = std::fs::rename(&path, path.with_extension("json.bad"));
                Self(Vec::new())
            }
        }
    }
    fn save(&self) {
        let path = Self::path();
        let temp = path.with_extension("json.tmp");
        let written = serde_json::to_vec_pretty(&self.0)
            .map_err(std::io::Error::other)
            .and_then(|bytes| std::fs::write(&temp, bytes))
            .and_then(|_| std::fs::rename(&temp, &path));
        if let Err(e) = written {
            tracing::warn!("Cannot save favorites.json: {e}");
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ClearCutout {
    pub bounds: Bounds<Pixels>,
    pub radius: Pixels,
    pub toast: bool,
}

const NOTICE_AUTO_DISMISS: std::time::Duration = std::time::Duration::from_secs(6);

fn notice_auto_dismisses(message: &str) -> bool {
    !message.starts_with("Downloading ")
}

pub struct Browser {
    pane: String,
    profile: String,
    markdown_path: Option<String>,
    markdown_url: Option<String>,
    input: Entity<InputState>,
    suggestions_open: bool,
    suggestions: Vec<history::Suggestion>,
    suggestion_index: Option<usize>,
    suppress_input_change: bool,
    find_input: Entity<InputState>,
    find_open: bool,
    find_query: String,
    find_matches: Option<(usize, usize)>,
    find_final: bool,
    url: String,
    title: String,
    loading: bool,
    error: Option<String>,
    notice: Option<String>,
    handoff: Option<Handoff>,
    auth: Option<Auth>,
    external_protocol: Option<ExternalProtocol>,
    media_prompts: Vec<MediaPermission>,
    media_origins: Vec<String>,
    credentials: [Entity<InputState>; 2],
    allowed: Rc<Cell<bool>>,
    clear: Rc<RefCell<Vec<ClearCutout>>>,
    #[cfg(target_os = "macos")]
    host: Option<Rc<macos::Host>>,
    recording: Cell<bool>,
    _input: Subscription,
    _find_input: Subscription,
    _credentials: [Subscription; 2],
    _favorites: Subscription,
    _media_permissions: Subscription,
    _events: Task<()>,
    _notice_dismiss: Option<Task<()>>,
}

impl EventEmitter<BrowserEvent> for Browser {}

impl Browser {
    pub fn new(pane: &str, props: &Value, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let (url, initial_title, markdown_path, markdown_url) =
            match props.get("markdown_path").and_then(Value::as_str) {
                Some(path) => match markdown::open(path) {
                    Ok(preview) => (
                        preview.url.clone(),
                        preview.title,
                        Some(preview.path),
                        Some(preview.url),
                    ),
                    Err(_) => (
                        props
                            .get("url")
                            .and_then(Value::as_str)
                            .and_then(|u| address(u).ok())
                            .unwrap_or_else(|| "about:blank".into()),
                        "Markdown".into(),
                        Some(path.to_owned()),
                        None,
                    ),
                },
                None => {
                    let url = address(
                        props
                            .get("url")
                            .and_then(Value::as_str)
                            .unwrap_or("https://www.google.com"),
                    )
                    .unwrap_or_else(|_| "about:blank".into());
                    let label = props
                        .get("title")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|t| !t.is_empty() && *t != "Browser" && *t != "about:blank")
                        .map(str::to_owned)
                        .unwrap_or_else(|| url_label(&url));
                    (url, label, None, None)
                }
            };
        let input =
            cx.new(|cx| InputState::new(window, cx).placeholder("Search or enter an address"));
        input.update(cx, |i, cx| i.set_value(url.clone(), window, cx));
        let subscription = cx.subscribe_in(&input, window, |this, input, event, window, cx| match event {
            InputEvent::Change => {
                if !this.suppress_input_change {
                    let text = input.read(cx).value().to_string();
                    this.update_suggestions(&text, cx);
                    cx.notify();
                }
            }
            InputEvent::PressEnter { .. } => {
                let target = this
                    .suggestions_open
                    .then_some(this.suggestion_index)
                    .flatten()
                    .and_then(|i| this.suggestions.get(i))
                    .map(|s| s.url.clone())
                    .unwrap_or_else(|| this.input.read(cx).value().to_string());
                this.close_suggestions();
                let _ = this.navigate(&target, window, cx);
                this.focus_page();
            }
            InputEvent::Blur => {
                if this.suggestions_open {
                    this.close_suggestions();
                    cx.notify();
                }
            }
            _ => {}
        });
        let find_input = cx.new(|cx| InputState::new(window, cx).placeholder("Find in page"));
        let find_subscription =
            cx.subscribe_in(&find_input, window, |this, input, event, _window, cx| match event {
                InputEvent::Change => {
                    let next = input.read(cx).value().to_string();
                    if this.find_query != next {
                        this.find_query = next;
                        this.find_matches = None;
                        this.find_final = false;
                        this.run_find(true, false);
                        cx.notify();
                    }
                }
                InputEvent::PressEnter { shift, .. } => {
                    this.find_step(!shift, cx);
                }
                _ => {}
            });
        let credentials = [
            cx.new(|cx| InputState::new(window, cx).placeholder("Username")),
            cx.new(|cx| InputState::new(window, cx).placeholder("Password").masked(true)),
        ];
        let submit = credentials.each_ref().map(|input| {
            cx.subscribe_in(input, window, |this, _, event, window, cx| {
                if matches!(event, InputEvent::PressEnter { .. }) {
                    this.sign_in(true, window, cx);
                }
            })
        });
        if !cx.has_global::<Favorites>() {
            cx.set_global(Favorites::load());
        }
        if !cx.has_global::<BrowserHistory>() {
            cx.set_global(BrowserHistory::default());
        }
        let favorites = cx.observe_global::<Favorites>(|_, cx| cx.notify());
        if !cx.has_global::<MediaPermissions>() {
            cx.set_global(MediaPermissions::load());
        }
        let media_permissions = cx.observe_global::<MediaPermissions>(|_, cx| cx.notify());
        let handoff = props.get("handoff").and_then(Handoff::from_value);
        let profile = props
            .get("profile")
            .and_then(Value::as_str)
            .unwrap_or("person")
            .to_string();
        let (tx, rx) = async_channel::unbounded();
        let allowed = Rc::new(Cell::new(false));
        #[cfg(target_os = "macos")]
        let (host, error) =
            match macos::Host::new(&url, &profile, allowed.clone(), tx.clone(), window) {
                Ok(h) => (Some(Rc::new(h)), None),
                Err(e) => (None, Some(format!("Cannot start Chromium: {e:#}"))),
            };
        #[cfg(not(target_os = "macos"))]
        let error = Some("Native browser panes currently require macOS.".into());
        #[cfg(target_os = "macos")]
        if let Some(host) = host.as_ref().map(Rc::downgrade) {
            cx.spawn(async move |this, cx| {
                loop {
                    cx.background_executor().timer(macos::rest_check()).await;
                    let Some(host) = host.upgrade() else { break };
                    let Ok(recording) = this.update(cx, |b, _| b.recording.get()) else { break };
                    host.rest_if_idle(recording);
                }
            })
            .detach();
        }
        let events = cx.spawn_in(window, async move |this, cx| {
            while let Ok(event) = rx.recv().await {
                if this
                    .update_in(cx, |this, window, cx| this.event(event, window, cx))
                    .is_err()
                {
                    break;
                }
            }
        });
        Self {
            pane: pane.into(),
            profile,
            markdown_path,
            markdown_url,
            input,
            suggestions_open: false,
            suggestions: Vec::new(),
            suggestion_index: None,
            suppress_input_change: false,
            find_input,
            find_open: false,
            find_query: String::new(),
            find_matches: None,
            find_final: false,
            url,
            title: initial_title,
            loading: true,
            error,
            notice: None,
            handoff,
            auth: None,
            external_protocol: None,
            media_prompts: Vec::new(),
            media_origins: Vec::new(),
            credentials,
            recording: Cell::new(false),
            allowed,
            clear: Rc::default(),
            #[cfg(target_os = "macos")]
            host,
            _input: subscription,
            _find_input: find_subscription,
            _credentials: submit,
            _favorites: favorites,
            _media_permissions: media_permissions,
            _events: events,
            _notice_dismiss: None,
        }
    }

    pub fn url(&self) -> &str {
        &self.url
    }

    pub fn profile(&self) -> &str {
        &self.profile
    }

    pub fn handoff(&self) -> Option<&Handoff> {
        self.handoff.as_ref()
    }

    pub fn set_handoff(&mut self, handoff: Handoff, cx: &mut Context<Self>) -> Value {
        let json = handoff.to_json();
        self.handoff = Some(handoff);
        cx.emit(BrowserEvent::MetaChanged);
        cx.notify();
        json!({"ok": true, "pane": self.pane, "handoff": json})
    }

    pub fn clear_handoff(&mut self, cx: &mut Context<Self>) -> Value {
        self.handoff = None;
        cx.emit(BrowserEvent::MetaChanged);
        cx.notify();
        json!({"ok": true, "pane": self.pane, "handoff": Value::Null})
    }

    pub fn show_notice(&mut self, message: String, cx: &mut Context<Self>) {
        self._notice_dismiss = notice_auto_dismisses(&message).then(|| {
            cx.spawn(async move |this, cx| {
                cx.background_executor().timer(NOTICE_AUTO_DISMISS).await;
                let _ = this.update(cx, |browser, cx| browser.dismiss_notice(cx));
            })
        });
        self.notice = Some(message);
        cx.notify();
    }

    fn complete_handoff(&mut self, notify_caller: bool, cx: &mut Context<Self>) {
        let Some(handoff) = self.handoff.take() else {
            return;
        };
        cx.emit(BrowserEvent::MetaChanged);
        cx.emit(BrowserEvent::HandoffDone {
            pane: self.pane.clone(),
            profile: self.profile.clone(),
            url: self.url.clone(),
            caller_terminal: handoff.caller_terminal,
            caller_label: handoff.caller_label,
            message: handoff.message,
            notify_caller,
        });
        cx.notify();
    }

    fn dismiss_handoff(&mut self, cx: &mut Context<Self>) {
        if self.handoff.take().is_some() {
            cx.emit(BrowserEvent::MetaChanged);
            cx.notify();
        }
    }

    pub fn closed_snapshot(
        &self,
        space: Option<String>,
        tab_name: Option<String>,
    ) -> ClosedBrowser {
        let on_markdown = self
            .markdown_url
            .as_deref()
            .is_some_and(|md| same_host(&self.url, md));
        ClosedBrowser {
            url: self.url.clone(),
            title: self.display_title(),
            profile: self.profile.clone(),
            markdown_path: on_markdown.then(|| self.markdown_path.clone()).flatten(),
            space,
            tab_name,
            closed_at_ms: history::now_ms(),
        }
    }

    fn set_input_url(&mut self, url: String, window: &mut Window, cx: &mut Context<Self>) {
        self.suppress_input_change = true;
        self.input.update(cx, |i, cx| i.set_value(url, window, cx));
        self.suppress_input_change = false;
    }

    fn close_suggestions(&mut self) {
        self.suggestions_open = false;
        self.suggestions.clear();
        self.suggestion_index = None;
    }

    fn update_suggestions(&mut self, query: &str, cx: &mut Context<Self>) {
        let trimmed = query.trim();
        if trimmed.is_empty() || trimmed == self.url {
            self.close_suggestions();
            return;
        }
        let favorites: Vec<(String, String)> = cx
            .global::<Favorites>()
            .0
            .iter()
            .map(|f| (f.title.clone(), f.url.clone()))
            .collect();
        let closed: Vec<ClosedBrowser> = if cx.has_global::<ClosedBrowsers>() {
            cx.global::<ClosedBrowsers>()
                .0
                .iter()
                .filter(|c| c.profile == self.profile)
                .cloned()
                .collect()
        } else {
            Vec::new()
        };
        let entries = cx.update_global::<BrowserHistory, _>(|h, _| {
            h.entries(&self.profile, false).to_vec()
        });
        let matches = history::rank_suggestions(trimmed, &favorites, &closed, &entries, 8);
        self.suggestions = matches;
        self.suggestions_open = !self.suggestions.is_empty();
        self.suggestion_index = None;
    }

    fn open_default_suggestions(&mut self, cx: &mut Context<Self>) {
        let query = self.input.read(cx).value().to_string();
        let effective = if query.trim() == self.url { "" } else { query.trim() };
        let favorites: Vec<(String, String)> = cx
            .global::<Favorites>()
            .0
            .iter()
            .map(|f| (f.title.clone(), f.url.clone()))
            .collect();
        let closed: Vec<ClosedBrowser> = if cx.has_global::<ClosedBrowsers>() {
            cx.global::<ClosedBrowsers>()
                .0
                .iter()
                .filter(|c| c.profile == self.profile)
                .cloned()
                .collect()
        } else {
            Vec::new()
        };
        let entries = cx.update_global::<BrowserHistory, _>(|h, _| {
            h.entries(&self.profile, false).to_vec()
        });
        self.suggestions = history::rank_suggestions(effective, &favorites, &closed, &entries, 8);
        self.suggestions_open = !self.suggestions.is_empty();
        self.suggestion_index = self.suggestions_open.then_some(0);
    }

    /// Snapshot of `Content::Mod.props` to persist across app restarts.
    pub fn persisted_props(&self, existing: &Value) -> Value {
        let mut map = existing.as_object().cloned().unwrap_or_default();
        map.insert("profile".into(), json!(self.profile));
        match &self.handoff {
            Some(handoff) => {
                map.insert("handoff".into(), handoff.to_json());
            }
            None => {
                map.remove("handoff");
            }
        }
        let on_markdown = self
            .markdown_url
            .as_deref()
            .is_some_and(|md| same_host(&self.url, md));
        if on_markdown {
            let title = self.display_title();
            if !title.is_empty() && title != "Browser" && title != "Markdown" {
                map.insert("title".into(), json!(title));
            }
            return Value::Object(map);
        }
        if is_web_url(&self.url) {
            map.remove("markdown_path");
            map.insert("url".into(), json!(self.url));
        }
        let title = self.display_title();
        if !title.is_empty() && title != "Browser" && title != "about:blank" {
            map.insert("title".into(), json!(title));
        }
        Value::Object(map)
    }

    pub fn display_title(&self) -> String {
        let title = self.title.trim();
        if !title.is_empty()
            && title != "Browser"
            && title != "about:blank"
            && !title.starts_with("http://")
            && !title.starts_with("https://")
        {
            return title.to_owned();
        }
        url_label(&self.url)
    }

    pub fn owns_focus(&self, window: &Window, cx: &App) -> bool {
        self.is_focused()
            || self.input.read(cx).focus_handle(cx).is_focused(window)
            || self.find_input.read(cx).focus_handle(cx).is_focused(window)
            || self
                .credentials
                .iter()
                .any(|c| c.read(cx).focus_handle(cx).is_focused(window))
    }

    fn run_find(&mut self, forward: bool, find_next: bool) {
        #[cfg(target_os = "macos")]
        if let Some(host) = &self.host {
            if self.find_query.is_empty() {
                host.stop_finding(true);
            } else {
                host.find(&self.find_query, forward, find_next);
            }
        }
        #[cfg(not(target_os = "macos"))]
        let _ = (forward, find_next);
    }

    pub fn open_find(&mut self, query: Option<&str>, window: &mut Window, cx: &mut Context<Self>) {
        #[cfg(target_os = "macos")]
        if let Some(host) = &self.host {
            host.focus_parent();
            host.set_find_open(true);
        }
        let reopening = !self.find_open;
        self.find_open = true;
        if let Some(query) = query {
            self.find_query = query.to_owned();
            self.find_matches = None;
            self.find_final = false;
            self.find_input
                .update(cx, |i, cx| i.set_value(query.to_owned(), window, cx));
            self.run_find(true, false);
        } else if reopening && !self.find_query.is_empty() {
            self.find_matches = None;
            self.find_final = false;
            self.run_find(true, false);
        }
        self.find_input.update(cx, |i, cx| {
            i.focus(window, cx);
            i.select_all(window, cx);
        });
        cx.notify();
    }

    pub fn close_find(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
        if !self.find_open {
            return;
        }
        self.find_open = false;
        self.find_matches = None;
        self.find_final = false;
        #[cfg(target_os = "macos")]
        if let Some(host) = &self.host {
            host.set_find_open(false);
            host.stop_finding(true);
        }
        self.focus_page();
        cx.notify();
    }

    fn find_step(&mut self, forward: bool, cx: &mut Context<Self>) {
        if !self.find_open || self.find_query.is_empty() {
            return;
        }
        self.run_find(forward, true);
        cx.notify();
    }

    fn event(&mut self, event: Event, window: &mut Window, cx: &mut Context<Self>) {
        match event {
            Event::Ready => {
                #[cfg(target_os = "macos")]
                self.sync_target_id(cx);
            }
            Event::Loading(url) => {
                self.loading = true;
                self.auth = None;
                let url_changed = self.url != url;
                if url_changed {
                    self.external_protocol = None;
                }
                if !same_host(&self.url, &url) {
                    self.title = url_label(&url);
                    self.media_prompts.clear();
                    self.media_origins.clear();
                }
                self.url = url;
                if self.find_open {
                    self.find_matches = None;
                    self.find_final = false;
                }
                if !self.input.read(cx).focus_handle(cx).is_focused(window) {
                    self.set_input_url(self.url.clone(), window, cx);
                }
                if url_changed {
                    cx.emit(BrowserEvent::MetaChanged);
                }
            }
            Event::Loaded(url) => {
                self.loading = false;
                let url_changed = self.url != url;
                self.url = url;
                let on_markdown = self
                    .markdown_url
                    .as_deref()
                    .is_some_and(|md| same_host(&self.url, md));
                if !on_markdown {
                    let profile = self.profile.clone();
                    let loaded_url = self.url.clone();
                    let title = self.title.clone();
                    cx.update_global::<BrowserHistory, _>(|h, _| {
                        h.record_visit(&profile, &loaded_url, &title);
                    });
                }
                if !self.input.read(cx).focus_handle(cx).is_focused(window) {
                    self.set_input_url(self.url.clone(), window, cx);
                }
                if self.find_open && !self.find_query.is_empty() {
                    self.run_find(true, false);
                }
                #[cfg(target_os = "macos")]
                if self.profile == "agent"
                    && (url_changed || self.host.as_ref().is_some_and(|h| !h.has_page_target()))
                {
                    self.sync_target_id(cx);
                }
                if url_changed {
                    cx.emit(BrowserEvent::MetaChanged);
                }
            }
            Event::Title(title) => {
                if self.title != title {
                    self.title = title;
                    let on_markdown = self
                        .markdown_url
                        .as_deref()
                        .is_some_and(|md| same_host(&self.url, md));
                    if !on_markdown {
                        let profile = self.profile.clone();
                        let current_url = self.url.clone();
                        let current_title = self.title.clone();
                        cx.update_global::<BrowserHistory, _>(|h, _| {
                            h.update_title(&profile, &current_url, &current_title);
                        });
                    }
                    cx.emit(BrowserEvent::MetaChanged);
                }
            }
            Event::Open(url) => {
                crate::mods::request(crate::mods::Request::Run {
                    name: "browser.open".into(),
                    args: json!({"url":url,"profile":self.profile}),
                });
            }
            Event::Command(command) => {
                if matches!(
                    command,
                    "browser.back" | "browser.forward" | "browser.reload" | "browser.devtools" | "browser.find"
                ) {
                    let _ = self.command(command, &Value::Null, window, cx);
                } else if let Some(by) = match command {
                    "tab.move:prev" => Some(-1),
                    "tab.move:next" => Some(1),
                    _ => None,
                } {
                    crate::mods::request(crate::mods::Request::Run {
                        name: "tab.move".into(),
                        args: json!({ "by": by }),
                    });
                } else {
                    crate::mods::request(crate::mods::Request::Run {
                        name: command.into(),
                        args: Value::Null,
                    });
                }
            }
            Event::FocusUrl => self.focus_url(window, cx),
            Event::Find => self.open_find(None, window, cx),
            Event::FindNext(forward) => self.find_step(forward, cx),
            Event::FindResult {
                count,
                active,
                final_update,
            } => {
                if self.find_open && !self.find_query.is_empty() {
                    self.find_matches = Some((active, count));
                    self.find_final = final_update;
                }
            }
            Event::Focused => {
                crate::mods::request(crate::mods::Request::Run {
                    name: "pane.focus".into(),
                    args: json!({"pane":self.pane}),
                });
            }
            Event::Closed => {
                crate::mods::request(crate::mods::Request::Run {
                    name: "pane.close".into(),
                    args: json!({"pane":self.pane}),
                });
            }
            Event::Notice(message) => {
                self.loading = false;
                self._notice_dismiss = notice_auto_dismisses(&message).then(|| {
                    cx.spawn(async move |this, cx| {
                        cx.background_executor().timer(NOTICE_AUTO_DISMISS).await;
                        let _ = this.update(cx, |browser, cx| browser.dismiss_notice(cx));
                    })
                });
                self.notice = Some(message);
            }
            Event::Error(message) => {
                self.loading = false;
                self.error = Some(message);
            }
            Event::Auth(auth) => {
                self.loading = false;
                self.error = None;
                self.auth = Some(auth);
                if self.is_focused() {
                    self.release_focus();
                    self.credentials[0].update(cx, |i, cx| i.focus(window, cx));
                }
            }
            Event::ExternalProtocol(request) => {
                self.error = None;
                self.external_protocol = Some(request);
            }
            Event::MediaPermission(mut request) => {
                self.note_media_origin(&request.origin);
                cx.global_mut::<MediaPermissions>().reload();
                match cx
                    .global::<MediaPermissions>()
                    .evaluate(&request.origin, request.audio, request.video)
                {
                    MediaDecision::Allow => request.resolve(true),
                    MediaDecision::Deny => request.resolve(false),
                    MediaDecision::Prompt { audio, video } => {
                        request.ask_audio = audio;
                        request.ask_video = video;
                        self.media_prompts.push(request);
                    }
                }
            }
            Event::MediaPermissionChanged(origin) => {
                self.note_media_origin(&origin);
                cx.global_mut::<MediaPermissions>().reload();
            }
        }
        cx.notify();
    }

    #[cfg(target_os = "macos")]
    fn sync_target_id(&self, cx: &mut Context<Self>) {
        if self.profile != "agent" {
            return;
        }
        let Some(host) = self.host.as_ref().map(Rc::downgrade) else { return };
        cx.spawn(async move |_, cx| {
            let Some(page) = host.upgrade() else { return };
            let Ok(control) = page.control() else { return };
            if let Some((target_id, is_page)) = control.target_id(cx.background_executor()).await {
                page.set_target_id(target_id, is_page);
            }
        })
        .detach();
    }

    fn answer(&mut self, login: Option<(String, String)>) {
        if let Some(reply) = self.auth.take().and_then(|mut auth| auth.reply.take()) {
            reply(login);
        }
    }

    #[cfg(target_os = "macos")]
    fn http_sign_in(&mut self, login: control::Login, cx: &mut Context<Self>) -> Result<Value, String> {
        let auth = self
            .auth
            .as_ref()
            .ok_or("The page no longer asks for a sign-in")?;
        if auth.is_proxy {
            return Err("Refusing to fill website credentials into a proxy sign-in challenge".into());
        }
        let challenge_url = auth_challenge_url(&auth.origin, &auth.host, auth.port)
            .ok_or("The sign-in challenge did not name a valid web origin")?;
        // Refuse cross-origin subresource HTTP auth prompts (e.g., an embedded image on another site).
        if let Ok(page_url) = url::Url::parse(&self.url) {
            if page_url.host_str().map(str::to_ascii_lowercase)
                != challenge_url.host_str().map(str::to_ascii_lowercase)
            {
                return Err("Refusing cross-origin HTTP sign-in challenge".into());
            }
        }
        if !control::listed_url(&login.sites, &challenge_url) {
            return Err(format!(
                "The credentials do not allow {}; refusing to sign in",
                challenge_url.origin().ascii_serialization()
            ));
        }
        let host = auth.host.to_ascii_lowercase();
        self.answer(Some((login.username, login.password)));
        cx.notify();
        Ok(json!({"ok":true,"filled":["username","password"],"auth":host}))
    }

    fn sign_in(&mut self, submit: bool, window: &mut Window, cx: &mut Context<Self>) {
        let [user, password] = self.credentials.each_ref().map(|i| i.read(cx).value().to_string());
        self.answer(submit.then_some((user, password)));
        for input in &self.credentials {
            input.update(cx, |i, cx| i.set_value("", window, cx));
        }
        self.focus_page();
        cx.notify();
    }

    fn respond_external_protocol(&mut self, allow: bool, cx: &mut Context<Self>) {
        let Some(request) = self.external_protocol.take() else { return };
        if allow {
            #[cfg(target_os = "macos")]
            if let Err(error) = macos::open_external_url(&request.url) {
                self.error = Some(error);
            }
        } else {
            self.focus_page();
        }
        cx.notify();
    }

    fn note_media_origin(&mut self, origin: &str) {
        if normalize_media_origin(&self.url).as_deref() != Some(origin)
            && !self.media_origins.iter().any(|o| o == origin)
        {
            self.media_origins.push(origin.to_owned());
        }
    }

    fn drain_resolved_media_prompts(&mut self, cx: &App) {
        let perms = cx.global::<MediaPermissions>();
        let mut remaining = Vec::with_capacity(self.media_prompts.len());
        for mut req in self.media_prompts.drain(..) {
            match perms.evaluate(&req.origin, req.audio, req.video) {
                MediaDecision::Allow => req.resolve(true),
                MediaDecision::Deny => req.resolve(false),
                MediaDecision::Prompt { audio, video } => {
                    req.ask_audio = audio;
                    req.ask_video = video;
                    remaining.push(req);
                }
            }
        }
        self.media_prompts = remaining;
    }

    fn answer_media_permission(&mut self, allowed: bool, cx: &mut Context<Self>) {
        if self.media_prompts.is_empty() {
            return;
        }
        let mut active = self.media_prompts.remove(0);
        {
            let perms = cx.global_mut::<MediaPermissions>();
            perms.set(&active.origin, active.ask_audio, active.ask_video, allowed);
            perms.save();
        }
        active.resolve(allowed);
        self.drain_resolved_media_prompts(cx);
        self.focus_page();
        cx.notify();
    }

    fn toggle_media_permission(
        &mut self,
        origin: &str,
        audio: bool,
        video: bool,
        allowed: bool,
        cx: &mut Context<Self>,
    ) {
        {
            let perms = cx.global_mut::<MediaPermissions>();
            perms.set(origin, audio, video, allowed);
            perms.save();
        }
        self.drain_resolved_media_prompts(cx);
        cx.notify();
    }

    fn active_media_pills(&self, cx: &App) -> Vec<(String, bool, bool, bool)> {
        let perms = cx.global::<MediaPermissions>();
        let mut origins = Vec::new();
        if let Some(main) = normalize_media_origin(&self.url) {
            origins.push(main);
        }
        for origin in &self.media_origins {
            if !origins.iter().any(|o| o == origin) {
                origins.push(origin.clone());
            }
        }
        let mut pills = Vec::new();
        for origin in origins {
            let (cam, mic) = perms.site_state(&origin);
            if let Some(allowed) = cam {
                pills.push((origin.clone(), false, true, allowed));
            }
            if let Some(allowed) = mic {
                pills.push((origin, true, false, allowed));
            }
        }
        pills
    }

    pub fn set_allowed(&self, allowed: bool) {
        self.allowed.set(allowed);
        #[cfg(target_os = "macos")]
        if let Some(host) = &self.host {
            host.set_allowed(allowed);
        }
    }

    /// Window areas the page masks out (floating toasts and status pills): native views draw above GPUI.
    pub fn set_clear(&self, areas: Vec<ClearCutout>) {
        *self.clear.borrow_mut() = areas;
    }

    pub fn is_focused(&self) -> bool {
        #[cfg(target_os = "macos")]
        if let Some(host) = &self.host {
            return host.is_focused();
        }
        false
    }

    pub fn focus_page(&self) {
        #[cfg(target_os = "macos")]
        if let Some(host) = &self.host {
            host.focus();
        }
    }

    pub fn clear_agent_cursors(&self) {
        #[cfg(target_os = "macos")]
        if let Some(host) = &self.host {
            host.clear_agent_cursors();
        }
    }

    /// Hand AppKit's keyboard back to the window if this page holds it, so a
    /// GPUI pane focused elsewhere actually receives typing.
    pub fn release_focus(&self) {
        #[cfg(target_os = "macos")]
        if let Some(host) = &self.host {
            if host.is_focused() {
                host.focus_parent();
            }
        }
    }

    fn toggle_favorite(&mut self, cx: &mut Context<Self>) {
        let url = self.url.clone();
        let title = if self.title.trim().is_empty() { url.clone() } else { self.title.clone() };
        cx.update_global::<Favorites, _>(|favorites, _| {
            match favorites.0.iter().position(|f| f.url == url) {
                Some(i) => {
                    favorites.0.remove(i);
                }
                None => favorites.0.push(Favorite { title, url }),
            }
            favorites.save();
        });
    }

    fn focus_url(&self, window: &mut Window, cx: &mut Context<Self>) {
        #[cfg(target_os = "macos")]
        if let Some(host) = &self.host {
            host.focus_parent();
        }
        self.input.update(cx, |i, cx| {
            i.focus(window, cx);
            i.select_all(window, cx);
        });
    }

    fn navigate(
        &mut self,
        text: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<Value, String> {
        let url = match address(text) {
            Ok(url) => url,
            Err(error) => {
                self.error = Some(error.clone());
                cx.notify();
                return Err(error);
            }
        };
        #[cfg(target_os = "macos")]
        if let Some(host) = &self.host {
            host.navigate(&url).map_err(|e| e.to_string())?;
        }
        if !same_host(&self.url, &url) {
            self.title = url_label(&url);
        }
        self.url = url.clone();
        self.loading = true;
        self.error = None;
        self.notice = None;
        self._notice_dismiss = None;
        self.auth = None;
        self.external_protocol = None;
        if self.find_open {
            self.find_matches = None;
            self.find_final = false;
        }
        self.close_suggestions();
        self.set_input_url(url.clone(), window, cx);
        cx.emit(BrowserEvent::MetaChanged);
        cx.notify();
        Ok(json!({"url":url}))
    }

    fn dismiss_notice(&mut self, cx: &mut Context<Self>) {
        self.notice = None;
        self._notice_dismiss = None;
        cx.notify();
    }

    pub fn inspect(&self) -> Value {
        let mut out = json!({"engine":"Chromium/CEF", "pane":self.pane, "profile":self.profile, "url":self.url, "title":self.title, "loading":self.loading, "page_error":self.error, "notice":self.notice, "handoff":self.handoff.as_ref().map(Handoff::to_json), "auth":self.auth.as_ref().map(|a| &a.host), "external_protocol":self.external_protocol.as_ref().map(|p| json!({"app":p.app,"scheme":p.scheme,"origin":p.origin})), "visible":self.allowed.get(), "find_open":self.find_open, "find_query":self.find_query, "find_matches":self.find_matches.map(|(a, t)| json!([a, t]))});
        #[cfg(target_os = "macos")]
        if let Some(host) = &self.host {
            out["native"] = host.inspect();
        }
        out
    }

    /// How `herdr-app ls` lists this pane. A person pane's page stays out of the listing:
    /// reading it is `browser.inspect` with `confirmed`, like every other read.
    pub fn listing(&self) -> Value {
        let mut out = if self.profile == "agent" {
            json!({"pane":self.pane, "profile":self.profile, "url":self.url, "title":self.title})
        } else {
            json!({"pane":self.pane, "profile":self.profile})
        };
        if let Some(handoff) = &self.handoff {
            out["handoff"] = handoff.to_json();
        }
        out
    }

    pub fn check_access(&self, args: &Value) -> Result<(), String> {
        self.check_command_access("", args)
    }

    fn check_command_access(&self, name: &str, args: &Value) -> Result<(), String> {
        if name == "browser.cdp" && self.profile != "agent" {
            return Err("Playwright access is limited to agent-profile panes; open one with profile: \"agent\"".into());
        }
        if self.profile != "agent" && args["confirmed"] != true {
            return Err("This is a person-profile pane; owner authorization and confirmed: true are required".into());
        }
        Ok(())
    }

    /// Control replies wait asynchronously on CEF while the window keeps serving events.
    pub fn page_command(
        &self,
        name: &str,
        args: &Value,
        reply: Option<std::sync::mpsc::Sender<Value>>,
        cx: &mut Context<Self>,
    ) -> Result<(), String> {
        self.check_command_access(name, args)?;
        #[cfg(target_os = "macos")]
        {
            let host = Rc::downgrade(self.host.as_ref().ok_or("Chromium is unavailable")?);
            let name = name.to_string();
            let mut args = args.clone();
            let pane = self.pane.clone();
            if name == "browser.cdp" {
                // New Playwright pages open beside the pane that minted the endpoint.
                args["pane"] = pane.clone().into();
            }
            cx.spawn(async move |this, cx| {
                let result = async {
                    if name == "browser.signin"
                        && this.update(cx, |b, _| b.auth.is_some()).unwrap_or(false)
                    {
                        let login = control::login(&args, cx.background_executor()).await?;
                        return this
                            .update(cx, |b, cx| b.http_sign_in(login, cx))
                            .map_err(|_| "Browser pane was closed".to_string())?;
                    }
                    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
                    let (control, _in_use) = loop {
                        let page = host.upgrade().ok_or("Browser pane was closed")?;
                        if page.starting() {
                            if std::time::Instant::now() >= deadline {
                                return Err("Browser is still starting; try again".into());
                            }
                            drop(page);
                            cx.background_executor()
                                .timer(std::time::Duration::from_millis(25))
                                .await;
                        } else {
                            break (page.control()?, page.in_use());
                        }
                    };
                    control.run(&name, &args, cx.background_executor()).await
                }
                .await;
                if name == "browser.record" {
                    let recording = match &result {
                        Ok(value) => value["recording"] == true,
                        Err(_) => args["action"] != "start",
                    };
                    let _ = this.update(cx, |browser, cx| {
                        browser.recording.set(recording);
                        cx.notify();
                    });
                }
                let value = match result {
                    Ok(mut value) => {
                        value["pane"] = pane.into();
                        value
                    }
                    Err(error) => json!({"error":error}),
                };
                if let Some(reply) = reply {
                    let _ = reply.send(value);
                } else if let Some(error) = value.get("error") {
                    tracing::warn!("browser command: {error}");
                }
            })
            .detach();
            Ok(())
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (name, reply, cx);
            Err("Native browsers require macOS".into())
        }
    }

    pub fn command(
        &mut self,
        command: &str,
        args: &Value,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<Value, String> {
        if is_page_command(command) {
            self.page_command(command, args, None, cx)?;
            return Ok(json!({"pending":true}));
        }
        match command {
            "browser.navigate" => {
                return self.navigate(
                    args.get("url")
                        .and_then(Value::as_str)
                        .ok_or("url is required")?,
                    window,
                    cx,
                );
            }
            "browser.focus_url" => self.focus_url(window, cx),
            "browser.find" => self.open_find(args.get("query").and_then(Value::as_str), window, cx),
            "browser.inspect" => return Ok(self.inspect()),
            #[cfg(target_os = "macos")]
            _ => {
                if matches!(command, "browser.back" | "browser.forward" | "browser.reload") {
                    self.external_protocol = None;
                    self.notice = None;
                    self._notice_dismiss = None;
                }
                if let Some(host) = &self.host {
                    host.command(command)?;
                }
            }
            #[cfg(not(target_os = "macos"))]
            _ => return Err("Native browsers require macOS".into()),
        }
        cx.notify();
        Ok(json!({"ok":true}))
    }
}

impl Render for Browser {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let color = crate::settings::color;
        let favorites = cx.global::<Favorites>().0.clone();
        let bar = (!favorites.is_empty()).then(|| {
            div()
                .flex_none()
                .h(px(30.))
                .w_full()
                .flex()
                .items_center()
                .gap(px(2.))
                .px(px(8.))
                .overflow_hidden()
                .bg(color("popover"))
                .border_b_1()
                .border_color(color("border"))
                .text_size(px(12.))
                .children(favorites.iter().enumerate().map(|(i, f)| {
                    let url = f.url.clone();
                    let icon = site_icon(&f.url);
                    let icon_el: AnyElement = if icon.tint {
                        svg()
                            .path(icon.path)
                            .size(px(12.))
                            .flex_none()
                            .text_color(
                                icon.color
                                    .and_then(crate::settings::parse_hex)
                                    .unwrap_or_else(|| color("muted")),
                            )
                            .into_any_element()
                    } else {
                        img(crate::mods::app_dir().join(icon.path))
                            .w(px(12.))
                            .h(px(12.))
                            .flex_none()
                            .into_any_element()
                    };
                    div()
                        .id(("browser-favorite", i))
                        .flex_none()
                        .max_w(px(180.))
                        .h(px(24.))
                        .px(px(8.))
                        .flex()
                        .items_center()
                        .gap(px(5.))
                        .rounded_md()
                        .cursor_pointer()
                        .hover(|s| s.bg(color("hover")))
                        .on_click(cx.listener(move |this, _, w, cx| {
                            if this.navigate(&url, w, cx).is_ok() {
                                this.focus_page();
                            }
                        }))
                        .child(icon_el)
                        .child(div().min_w_0().overflow_hidden().whitespace_nowrap().text_ellipsis().child(f.title.clone()))
                }))
        });
        let button = |id: &'static str, label: &'static str, command: &'static str| {
            div()
                .id(id)
                .w(px(30.))
                .h(px(30.))
                .flex()
                .items_center()
                .justify_center()
                .rounded_md()
                .cursor_pointer()
                .text_color(color("foreground"))
                .hover(|s| s.bg(color("hover")))
                .on_click(cx.listener(move |this, _, w, cx| {
                    let _ = this.command(command, &Value::Null, w, cx);
                }))
                .child(label)
        };
        let toolbar =
            div()
                .flex_none()
                .h(px(44.))
                .w_full()
                .flex()
                .items_center()
                .gap(px(6.))
                .px(px(8.))
                .bg(color("popover"))
                .border_b_1()
                .border_color(color("border"))
                .child(button("browser-back", "‹", "browser.back"))
                .child(button("browser-forward", "›", "browser.forward"))
                .child(button("browser-reload", "↻", "browser.reload"))
                .child(
                    div()
                        .id("browser-address-box")
                        .flex_1()
                        .min_w_0()
                        .h(px(30.))
                        .flex()
                        .items_center()
                        .px(px(10.))
                        .rounded_md()
                        .bg(color("surface"))
                        .border_1()
                        .border_color(color("border"))
                        .text_size(px(13.))
                        .on_key_down(cx.listener(|this, ev: &KeyDownEvent, window, cx| {
                            match ev.keystroke.key.as_str() {
                                "down" => {
                                    if !this.suggestions_open {
                                        this.open_default_suggestions(cx);
                                    } else if !this.suggestions.is_empty() {
                                        this.suggestion_index = Some(match this.suggestion_index {
                                            None => 0,
                                            Some(i) => (i + 1).min(this.suggestions.len() - 1),
                                        });
                                    }
                                    cx.stop_propagation();
                                    cx.notify();
                                }
                                "up" if this.suggestions_open => {
                                    this.suggestion_index = match this.suggestion_index {
                                        Some(0) | None => None,
                                        Some(i) => Some(i - 1),
                                    };
                                    cx.stop_propagation();
                                    cx.notify();
                                }
                                "escape" => {
                                    if this.suggestions_open {
                                        this.close_suggestions();
                                    } else {
                                        let url = this.url.clone();
                                        this.set_input_url(url, window, cx);
                                        this.focus_page();
                                    }
                                    cx.stop_propagation();
                                    cx.notify();
                                }
                                _ => {}
                            }
                        }))
                        .child(Input::new(&self.input)),
                )
                .child({
                    let starred = favorites.iter().any(|f| f.url == self.url);
                    div()
                        .id("browser-favorite")
                        .w(px(30.))
                        .h(px(30.))
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded_md()
                        .cursor_pointer()
                        .text_color(if starred { color("foreground") } else { color("muted") })
                        .hover(|s| s.bg(color("hover")))
                        .on_click(cx.listener(|this, _, _, cx| this.toggle_favorite(cx)))
                        .child(if starred { "★" } else { "☆" })
                })
                .child(
                    div()
                        .id("browser-history")
                        .w(px(30.))
                        .h(px(30.))
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded_md()
                        .cursor_pointer()
                        .text_color(color("muted"))
                        .hover(|s| s.bg(color("hover")).text_color(color("foreground")))
                        .on_click(|_, _, _| {
                            crate::mods::request(crate::mods::Request::Run {
                                name: "browser.history".into(),
                                args: Value::Null,
                            });
                        })
                        .child(svg().path("mods/native-browser/history.svg").size(px(14.))),
                )
                .children(self.active_media_pills(cx).into_iter().enumerate().map(
                    |(i, (origin, audio, video, allowed))| {
                        let label = match (video, allowed) {
                            (true, true) => "Cam",
                            (true, false) => "Cam blocked",
                            (false, true) => "Mic",
                            (false, false) => "Mic blocked",
                        };
                        div()
                            .id(("browser-media-pill", i))
                            .h(px(30.))
                            .px(px(8.))
                            .flex()
                            .items_center()
                            .gap(px(5.))
                            .rounded_md()
                            .cursor_pointer()
                            .text_size(px(12.))
                            .text_color(if allowed {
                                color("foreground")
                            } else {
                                color("blocked")
                            })
                            .hover(|s| s.bg(color("hover")))
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.toggle_media_permission(&origin, audio, video, !allowed, cx);
                            }))
                            .child(
                                div()
                                    .size(px(7.))
                                    .rounded(px(4.))
                                    .bg(if allowed {
                                        color("running")
                                    } else {
                                        color("blocked")
                                    }),
                            )
                            .child(label)
                    },
                ))
                .child({
                    let recording = self.recording.get();
                    div()
                        .id("browser-record")
                        .h(px(30.))
                        .px(px(8.))
                        .flex()
                        .items_center()
                        .gap(px(5.))
                        .rounded_md()
                        .cursor_pointer()
                        .text_size(px(12.))
                        .text_color(if recording { color("blocked") } else { color("muted") })
                        .hover(|s| s.bg(color("hover")))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            let action = if this.recording.get() { "stop" } else { "start" };
                            this.recording.set(action == "start");
                            if let Err(error) = this.page_command("browser.record", &json!({"action":action,"confirmed":true}), None, cx) {
                                this.recording.set(false);
                                this.error = Some(error);
                            }
                            cx.notify();
                        }))
                        .child(div().size(px(9.)).rounded(px(if recording { 2. } else { 5. })).bg(color("blocked")))
                        .child(if recording { "Stop" } else { "Rec" })
                })
                .child(div().text_size(px(11.)).text_color(color("muted")).child(
                    if self.loading {
                        "Loading…"
                    } else {
                        "Chromium"
                    },
                ));
        #[cfg(target_os = "macos")]
        let host = self.host.clone();
        let allowed = self.allowed.clone();
        let clear = self.clear.clone();
        let body = div()
            .flex_1()
            .min_h_0()
            .w_full()
            .relative()
            .overflow_hidden()
            .bg(color("background"))
            .child(
                canvas(
                    move |bounds, _, _| {
                        #[cfg(target_os = "macos")]
                        if let Some(host) = &host {
                            host.place(bounds, allowed.get(), &clear.borrow());
                        }
                    },
                    |_, _, _, _| {},
                )
                .size_full(),
            );
        let find_bar = self.find_open.then(|| {
            let find_label = if self.find_query.is_empty() {
                String::new()
            } else if let Some((active, total)) = self.find_matches {
                if total == 0 {
                    if self.find_final {
                        "No matches".to_owned()
                    } else {
                        "Searching…".to_owned()
                    }
                } else if active == 0 {
                    format!("{total}")
                } else {
                    format!("{active} / {total}")
                }
            } else {
                "Searching…".to_owned()
            };
            let nav_button = |id: &'static str, glyph: &'static str, forward: bool| {
                div()
                    .id(id)
                    .w(px(26.))
                    .h(px(26.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded_sm()
                    .cursor_pointer()
                    .text_color(color("foreground"))
                    .hover(|s| s.bg(color("hover")))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.find_step(forward, cx);
                        this.find_input.update(cx, |i, cx| i.focus(window, cx));
                    }))
                    .child(glyph)
            };
            div()
                .id("browser-find-bar")
                .flex_none()
                .h(px(36.))
                .w_full()
                .flex()
                .items_center()
                .justify_end()
                .gap(px(4.))
                .px(px(8.))
                .bg(color("popover"))
                .border_b_1()
                .border_color(color("border"))
                .on_key_down(cx.listener(|this, ev: &KeyDownEvent, window, cx| {
                    if ev.keystroke.key == "escape" {
                        this.close_find(window, cx);
                        cx.stop_propagation();
                    } else if ev.keystroke.key == "g"
                        && (ev.keystroke.modifiers.platform || ev.keystroke.modifiers.control)
                        && !ev.keystroke.modifiers.alt
                    {
                        this.find_step(!ev.keystroke.modifiers.shift, cx);
                        cx.stop_propagation();
                    } else if ev.keystroke.key == "f"
                        && ev.keystroke.modifiers.platform
                        && !ev.keystroke.modifiers.control
                        && !ev.keystroke.modifiers.alt
                        && !ev.keystroke.modifiers.shift
                    {
                        this.find_input.update(cx, |i, cx| i.select_all(window, cx));
                        cx.stop_propagation();
                    }
                }))
                .child(
                    div()
                        .flex_1()
                        .max_w(px(320.))
                        .h(px(26.))
                        .flex()
                        .items_center()
                        .px(px(8.))
                        .rounded_md()
                        .bg(color("surface"))
                        .border_1()
                        .border_color(color("border"))
                        .text_size(px(12.5))
                        .child(Input::new(&self.find_input)),
                )
                .child(
                    div()
                        .w(px(64.))
                        .text_xs()
                        .text_color(color("muted"))
                        .child(find_label),
                )
                .child(nav_button("browser-find-prev", "↑", false))
                .child(nav_button("browser-find-next", "↓", true))
                .child(
                    div()
                        .id("browser-find-close")
                        .w(px(26.))
                        .h(px(26.))
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded_sm()
                        .cursor_pointer()
                        .text_color(color("foreground"))
                        .hover(|s| s.bg(color("hover")))
                        .on_click(cx.listener(|this, _, window, cx| this.close_find(window, cx)))
                        .child("×"),
                )
        });
        let suggestions_bar = (self.suggestions_open && !self.suggestions.is_empty()).then(|| {
            let selected = self.suggestion_index;
            div()
                .id("browser-suggestions")
                .flex_none()
                .w_full()
                .flex()
                .flex_col()
                .py(px(4.))
                .px(px(8.))
                .bg(color("popover"))
                .border_b_1()
                .border_color(color("border"))
                .children(self.suggestions.iter().enumerate().map(|(i, s)| {
                    let url = s.url.clone();
                    let icon = site_icon(&s.url);
                    let icon_el: AnyElement = if icon.tint {
                        svg()
                            .path(icon.path)
                            .size(px(13.))
                            .flex_none()
                            .text_color(
                                icon.color
                                    .and_then(crate::settings::parse_hex)
                                    .unwrap_or_else(|| color("muted")),
                            )
                            .into_any_element()
                    } else {
                        img(crate::mods::app_dir().join(icon.path))
                            .w(px(13.))
                            .h(px(13.))
                            .flex_none()
                            .into_any_element()
                    };
                    let badge = match s.kind {
                        history::SuggestionKind::Favorite => Some("★"),
                        history::SuggestionKind::Closed => Some("Closed"),
                        history::SuggestionKind::History => None,
                    };
                    div()
                        .id(("browser-suggestion", i))
                        .h(px(28.))
                        .px(px(8.))
                        .flex()
                        .items_center()
                        .gap(px(8.))
                        .rounded_md()
                        .cursor_pointer()
                        .text_size(px(12.5))
                        .when(selected == Some(i), |el| el.bg(color("selected")))
                        .hover(|st| st.bg(color("hover")))
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, _, window, cx| {
                                this.close_suggestions();
                                if this.navigate(&url, window, cx).is_ok() {
                                    this.focus_page();
                                }
                            }),
                        )
                        .child(icon_el)
                        .child(
                            div()
                                .flex_none()
                                .max_w(px(320.))
                                .overflow_hidden()
                                .whitespace_nowrap()
                                .text_ellipsis()
                                .text_color(color("foreground"))
                                .child(s.title.clone()),
                        )
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .overflow_hidden()
                                .whitespace_nowrap()
                                .text_ellipsis()
                                .text_size(px(11.5))
                                .text_color(color("dim"))
                                .child(history::shorten_url(&s.url)),
                        )
                        .when_some(badge, |el, b| {
                            el.child(
                                div()
                                    .flex_none()
                                    .text_size(px(11.))
                                    .text_color(color("muted"))
                                    .child(b),
                            )
                        })
                }))
        });
        div()
            .size_full()
            .flex()
            .flex_col()
            .text_color(color("foreground"))
            .child(toolbar)
            .when_some(suggestions_bar, |el, panel| el.child(panel))
            .when_some(bar, |el, bar| el.child(bar))
            .when_some(find_bar, |el, find_bar| el.child(find_bar))
            .when_some(self.handoff.clone(), |el, handoff| {
                let requester = handoff.requester_display();
                let caller_terminal = handoff.caller_terminal.clone();
                let has_terminal = caller_terminal.is_some();
                let caller_pill = div()
                    .id("browser-handoff-caller")
                    .flex_none()
                    .h(px(22.))
                    .px(px(7.))
                    .flex()
                    .items_center()
                    .gap(px(5.))
                    .rounded_sm()
                    .bg(color("surface"))
                    .border_1()
                    .border_color(color("border"))
                    .text_size(px(11.))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(color("foreground"))
                    .when_some(caller_terminal, |pill, terminal| {
                        pill.cursor_pointer()
                            .hover(|s| s.bg(color("hover")))
                            .on_click(cx.listener(move |_, _, _, cx| {
                                cx.emit(BrowserEvent::HandoffFocusCaller(terminal.clone()));
                            }))
                    })
                    .child(
                        div()
                            .size(px(6.))
                            .rounded_full()
                            .flex_none()
                            .bg(color("blocked")),
                    )
                    .child(requester);
                let action_btn = |id: &'static str, label: &'static str, primary: bool, notify_caller: bool| {
                    div()
                        .id(id)
                        .flex_none()
                        .h(px(26.))
                        .px(px(10.))
                        .flex()
                        .items_center()
                        .rounded_md()
                        .cursor_pointer()
                        .text_size(px(12.))
                        .when(primary, |b| b.font_weight(FontWeight::MEDIUM))
                        .bg(if primary { color("surface") } else { gpui::transparent_black() })
                        .border_1()
                        .border_color(if primary { color("blocked") } else { color("border") })
                        .text_color(color("foreground"))
                        .hover(|s| s.bg(color("hover")))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.complete_handoff(notify_caller, cx);
                        }))
                        .child(label)
                };
                el.child(
                    div()
                        .id("browser-handoff-banner")
                        .flex_none()
                        .flex()
                        .items_center()
                        .gap(px(10.))
                        .px(px(10.))
                        .py(px(7.))
                        .bg(color("popover"))
                        .border_b_1()
                        .border_color(color("border"))
                        .child(
                            div()
                                .w(px(3.))
                                .self_stretch()
                                .rounded_full()
                                .flex_none()
                                .bg(color("blocked")),
                        )
                        .child(caller_pill)
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .text_size(px(12.5))
                                .text_color(color("foreground"))
                                .child(handoff.message),
                        )
                        .when(has_terminal, |row| {
                            row.child(action_btn("browser-handoff-done-notify", "Done & tell agent", true, true))
                                .child(action_btn("browser-handoff-done", "Done", false, false))
                        })
                        .when(!has_terminal, |row| {
                            row.child(action_btn("browser-handoff-done", "Done", true, false))
                        })
                        .child(
                            div()
                                .id("browser-handoff-dismiss")
                                .flex_none()
                                .w(px(24.))
                                .h(px(24.))
                                .flex()
                                .items_center()
                                .justify_center()
                                .rounded_sm()
                                .cursor_pointer()
                                .text_size(px(14.))
                                .text_color(color("dim"))
                                .hover(|s| s.bg(color("hover")).text_color(color("foreground")))
                                .on_click(cx.listener(|this, _, _, cx| this.dismiss_handoff(cx)))
                                .child("×"),
                        ),
                )
            })
            .when_some(self.notice.clone(), |el, message| {
                el.child(
                    div()
                        .id("browser-notice-bar")
                        .flex()
                        .items_center()
                        .gap(px(8.))
                        .px(px(10.))
                        .py(px(4.))
                        .bg(color("popover"))
                        .border_b_1()
                        .border_color(color("border"))
                        .text_size(px(12.))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .overflow_hidden()
                                .whitespace_nowrap()
                                .text_ellipsis()
                                .child(message),
                        )
                        .child(
                            div()
                                .id("browser-notice-close")
                                .flex_none()
                                .w(px(22.))
                                .h(px(22.))
                                .flex()
                                .items_center()
                                .justify_center()
                                .rounded_sm()
                                .cursor_pointer()
                                .text_color(color("foreground"))
                                .hover(|s| s.bg(color("hover")))
                                .on_click(cx.listener(|this, _, _, cx| this.dismiss_notice(cx)))
                                .child("×"),
                        ),
                )
            })
            .when_some(
                self.media_prompts.first().map(MediaPermission::prompt_label),
                |el, prompt| {
                    let answer = |id: &'static str, label: &'static str, allow: bool| {
                        div()
                            .id(id)
                            .h(px(28.))
                            .px(px(10.))
                            .flex()
                            .items_center()
                            .rounded_md()
                            .cursor_pointer()
                            .bg(if allow { color("surface") } else { gpui::transparent_black() })
                            .border_1()
                            .border_color(if allow { color("border") } else { gpui::transparent_black() })
                            .hover(|s| s.bg(color("hover")))
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.answer_media_permission(allow, cx);
                            }))
                            .child(label)
                    };
                    el.child(
                        div()
                            .id("browser-media-banner")
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .px(px(10.))
                            .py(px(6.))
                            .bg(color("popover"))
                            .border_b_1()
                            .border_color(color("border"))
                            .text_size(px(12.))
                            .child(div().flex_1().min_w_0().child(prompt))
                            .child(answer("browser-media-allow", "Allow", true))
                            .child(answer("browser-media-deny", "Don't Allow", false)),
                    )
                },
            )
            .when_some(self.auth.as_ref().map(Auth::prompt_label), |el, prompt| {
                let field = |input: &Entity<InputState>| {
                    div()
                        .w(px(180.))
                        .h(px(28.))
                        .flex()
                        .items_center()
                        .px(px(8.))
                        .rounded_md()
                        .bg(color("surface"))
                        .border_1()
                        .border_color(color("border"))
                        .child(Input::new(input))
                };
                let answer = |id: &'static str, label: &'static str, submit: bool| {
                    div()
                        .id(id)
                        .h(px(28.))
                        .px(px(10.))
                        .flex()
                        .items_center()
                        .rounded_md()
                        .cursor_pointer()
                        .hover(|s| s.bg(color("hover")))
                        .on_click(cx.listener(move |this, _, w, cx| this.sign_in(submit, w, cx)))
                        .child(label)
                };
                el.child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(8.))
                        .px(px(10.))
                        .py(px(6.))
                        .bg(color("popover"))
                        .border_b_1()
                        .border_color(color("border"))
                        .text_size(px(12.))
                        .child(prompt)
                        .child(field(&self.credentials[0]))
                        .child(field(&self.credentials[1]))
                        .child(answer("browser-auth-submit", "Sign in", true))
                        .child(answer("browser-auth-cancel", "Cancel", false)),
                )
            })
            .when_some(
                self.external_protocol
                    .as_ref()
                    .map(|p| (p.prompt_label(), p.app.clone())),
                |el, (prompt, app)| {
                    el.child(
                        div()
                            .id("browser-external-bar")
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .px(px(10.))
                            .py(px(6.))
                            .bg(color("popover"))
                            .border_b_1()
                            .border_color(color("border"))
                            .text_size(px(12.))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .overflow_hidden()
                                    .whitespace_nowrap()
                                    .text_ellipsis()
                                    .child(prompt),
                            )
                            .child(
                                div()
                                    .id("browser-external-open")
                                    .flex_none()
                                    .h(px(28.))
                                    .px(px(10.))
                                    .flex()
                                    .items_center()
                                    .rounded_md()
                                    .bg(color("surface"))
                                    .border_1()
                                    .border_color(color("border"))
                                    .cursor_pointer()
                                    .hover(|s| s.bg(color("hover")))
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.respond_external_protocol(true, cx);
                                    }))
                                    .child(format!("Open {app}")),
                            )
                            .child(
                                div()
                                    .id("browser-external-cancel")
                                    .flex_none()
                                    .h(px(28.))
                                    .px(px(10.))
                                    .flex()
                                    .items_center()
                                    .rounded_md()
                                    .cursor_pointer()
                                    .hover(|s| s.bg(color("hover")))
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.respond_external_protocol(false, cx);
                                    }))
                                    .child("Cancel"),
                            ),
                    )
                },
            )
            .when_some(self.error.clone(), |el, error| {
                el.child(
                    div()
                        .p(px(10.))
                        .bg(color("popover"))
                        .text_color(color("blocked"))
                        .text_size(px(12.))
                        .child(error),
                )
            })
            .child(body)
    }
}

#[cfg(test)]
mod tests {
    use super::address;

    #[cfg(target_os = "macos")]
    #[gpui::test]
    fn selected_address_copies_with_the_input_shortcut(cx: &mut gpui::TestAppContext) {
        cx.update(gpui_base::init);
        let url = "https://example.com/a/path?q=copy&mode=browser";
        let (browser, cx) = cx.add_window_view(|window, cx| {
            super::Browser::new("browser-test", &serde_json::json!({"url": url}), window, cx)
        });
        browser.update_in(cx, |browser, window, cx| browser.focus_url(window, cx));
        cx.run_until_parked();
        cx.simulate_keystrokes("cmd-c");
        assert_eq!(
            cx.update(|_, cx| cx.read_from_clipboard().and_then(|item| item.text()))
                .as_deref(),
            Some(url)
        );
    }

    #[gpui::test]
    fn typed_sign_in_answers_the_challenge_and_leaving_cancels_it(cx: &mut gpui::TestAppContext) {
        cx.update(gpui_base::init);
        let (browser, cx) = cx.add_window_view(|window, cx| {
            super::Browser::new("browser-test", &serde_json::json!({"url": "https://example.com"}), window, cx)
        });
        let answers = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let challenge = || {
            let answers = answers.clone();
            super::Event::Auth(super::Auth {
                origin: "https://example.com".into(),
                host: "example.com".into(),
                port: 443,
                is_proxy: false,
                realm: String::new(),
                reply: Some(Box::new(move |login| answers.borrow_mut().push(login))),
            })
        };
        browser.update_in(cx, |browser, window, cx| {
            browser.event(challenge(), window, cx);
            browser.credentials[0].update(cx, |i, cx| i.set_value("me", window, cx));
            browser.credentials[1].update(cx, |i, cx| i.set_value("secret", window, cx));
            browser.sign_in(true, window, cx);
            browser.event(challenge(), window, cx);
            browser.event(super::Event::Loading("https://example.com/next".into()), window, cx);
        });
        assert_eq!(*answers.borrow(), [Some(("me".to_string(), "secret".to_string())), None]);
    }

    #[test]
    fn addresses_and_searches() {
        assert_eq!(
            address("localhost:3000/test").unwrap(),
            "http://localhost:3000/test"
        );
        assert_eq!(address("example.com").unwrap(), "https://example.com/");
        assert!(
            address("some search terms")
                .unwrap()
                .starts_with("https://duckduckgo.com/?q=")
        );
        assert_eq!(address("").unwrap(), "about:blank");
    }
    #[test]
    fn url_labels_and_display_titles_follow_page_state() {
        assert_eq!(super::url_label("https://www.google.com/search?q=hi"), "google.com");
        assert_eq!(super::url_label("https://linear.app/vibes/issue/ORC-1"), "linear.app");
        assert_eq!(super::url_label("http://localhost:3000/dashboard"), "localhost:3000");
        assert_eq!(super::url_label("http://127.0.0.1:8080/"), "127.0.0.1:8080");
        assert_eq!(super::url_label("about:blank"), "Browser");
        assert_eq!(super::url_label(""), "Browser");
    }

    #[gpui::test]
    fn find_bar_opens_tracks_results_and_closes_on_escape(cx: &mut gpui::TestAppContext) {
        cx.update(gpui_base::init);
        let (browser, cx) = cx.add_window_view(|window, cx| {
            super::Browser::new("browser-test", &serde_json::json!({"url": "https://example.com/docs"}), window, cx)
        });
        browser.read_with(cx, |browser, _| {
            assert_eq!(browser.display_title(), "example.com");
            assert!(!browser.find_open);
        });
        browser.update_in(cx, |browser, window, cx| {
            browser.event(super::Event::Title("Example Docs".into()), window, cx);
            assert_eq!(browser.display_title(), "Example Docs");
            browser.open_find(Some("needle"), window, cx);
            browser.event(
                super::Event::FindResult {
                    count: 3,
                    active: 1,
                    final_update: true,
                },
                window,
                cx,
            );
        });
        cx.run_until_parked();
        browser.read_with(cx, |browser, _| {
            assert!(browser.find_open);
            assert_eq!(browser.find_query, "needle");
            assert_eq!(browser.find_matches, Some((1, 3)));
        });
        cx.simulate_keystrokes("escape");
        cx.run_until_parked();
        browser.read_with(cx, |browser, _| {
            assert!(!browser.find_open);
            assert_eq!(browser.find_matches, None);
        });
    }

    #[gpui::test]
    fn persisted_props_tracks_navigation_and_restores_saved_title(cx: &mut gpui::TestAppContext) {
        cx.update(gpui_base::init);
        let initial = serde_json::json!({"url": "https://www.google.com/", "profile": "person"});
        let (browser, cx) = cx.add_window_view(|window, cx| {
            super::Browser::new("browser-persist", &initial, window, cx)
        });
        browser.update_in(cx, |browser, window, cx| {
            browser.event(super::Event::Loading("https://linear.app/team/ENG-42".into()), window, cx);
            browser.event(super::Event::Title("ENG-42 Fix browser state".into()), window, cx);
        });
        let saved = browser.read_with(cx, |browser, _| browser.persisted_props(&initial));
        assert_eq!(saved["url"], "https://linear.app/team/ENG-42");
        assert_eq!(saved["title"], "ENG-42 Fix browser state");
        assert_eq!(saved["profile"], "person");

        // A transient about:blank never clobbers the last persisted web URL.
        browser.update_in(cx, |browser, window, cx| {
            browser.event(super::Event::Loading("about:blank".into()), window, cx);
        });
        let after_blank = browser.read_with(cx, |browser, _| browser.persisted_props(&saved));
        assert_eq!(after_blank["url"], "https://linear.app/team/ENG-42");
        assert_eq!(after_blank["title"], "ENG-42 Fix browser state");

        // Reopening from persisted props immediately restores the saved URL and title.
        let (restored, cx) = cx.add_window_view(|window, cx| {
            super::Browser::new("browser-persist", &saved, window, cx)
        });
        restored.read_with(cx, |browser, _| {
            assert_eq!(browser.url(), "https://linear.app/team/ENG-42");
            assert_eq!(browser.display_title(), "ENG-42 Fix browser state");
        });
    }

    #[test]
    fn session_state_roundtrips_and_prunes_closed_panes() {
        let dir = std::env::temp_dir().join(format!("herdr-browser-state-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("browser-state.json");
        let mut state = super::SessionState::default();
        state.openers.insert("t1".into(), "p1".into());
        state.openers.insert("t2".into(), "p2".into());
        state.closed.push(super::ClosedBrowser {
            url: "https://www.figma.com/board/123/Design".into(),
            title: "Design".into(),
            profile: "person".into(),
            markdown_path: None,
            space: Some("s1".into()),
            tab_name: None,
            closed_at_ms: 42,
        });
        state.save_to(&path).unwrap();

        let mut loaded = super::SessionState::load_from(&path);
        assert_eq!(loaded, state);
        loaded.prune(|pane| pane == "p1");
        assert_eq!(loaded.openers.len(), 1);
        assert_eq!(loaded.openers.get("t1").map(String::as_str), Some("p1"));
        assert_eq!(loaded.closed.len(), 1);
        assert_eq!(loaded.closed[0].url, "https://www.figma.com/board/123/Design");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn media_origin_normalization_and_per_capability_policy() {
        use super::{MediaDecision, MediaPermissions, normalize_media_origin};

        assert_eq!(
            normalize_media_origin("https://JCVOLPE.ME:443/admin"),
            Some("https://jcvolpe.me".into())
        );
        assert_eq!(
            normalize_media_origin("http://127.0.0.1:3000/"),
            Some("http://127.0.0.1:3000".into())
        );
        assert_eq!(
            normalize_media_origin("http://app.localhost:8080/cam"),
            Some("http://app.localhost:8080".into())
        );
        assert_eq!(
            normalize_media_origin("http://[::1]:5173/"),
            Some("http://[::1]:5173".into())
        );
        assert_eq!(normalize_media_origin("https://user:pass@example.com/"), None);
        assert_eq!(normalize_media_origin("http://example.com/"), None);
        assert_eq!(normalize_media_origin("file:///tmp/test.html"), None);

        let dir = std::env::temp_dir().join(format!("herdr-media-policy-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("media-permissions.json");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(&path, r#"{"https://meet.example.com|camera_and_microphone":true}"#).unwrap();

        let mut perms = MediaPermissions::load_from(&path);
        // Legacy combined key satisfies both camera and mic queries.
        assert_eq!(
            perms.evaluate("https://meet.example.com", false, true),
            MediaDecision::Allow
        );
        assert_eq!(
            perms.evaluate("https://meet.example.com", true, false),
            MediaDecision::Allow
        );
        // Blocking camera migrates the legacy key while keeping microphone allowed.
        perms.set("https://meet.example.com", false, true, false);
        assert_eq!(
            perms.site_state("https://meet.example.com"),
            (Some(false), Some(true))
        );
        assert_eq!(
            perms.evaluate("https://meet.example.com", true, true),
            MediaDecision::Deny
        );
        assert_eq!(
            perms.evaluate("https://meet.example.com", true, false),
            MediaDecision::Allow
        );

        // Partial prompt: mic allowed + cam undecided -> only ask for camera.
        perms.set("https://jcvolpe.me", true, false, true);
        assert_eq!(
            perms.evaluate("https://jcvolpe.me", true, true),
            MediaDecision::Prompt {
                audio: false,
                video: true
            }
        );

        perms.save();
        let reloaded = MediaPermissions::load_from(&path);
        assert_eq!(
            reloaded.site_state("https://meet.example.com"),
            (Some(false), Some(true))
        );
        assert_eq!(
            reloaded.site_state("https://jcvolpe.me"),
            (None, Some(true))
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[gpui::test]
    fn inline_media_prompt_queues_persists_toggles_and_cancels_on_navigation(
        cx: &mut gpui::TestAppContext,
    ) {
        cx.update(gpui_base::init);
        let dir = std::env::temp_dir().join(format!("herdr-media-ui-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = dir.join("media-permissions.json");
        cx.update(|cx| cx.set_global(super::MediaPermissions::load_from(&store)));

        // Works for agent-profile panes too (e.g. human stepping in on an agent-opened verification tab).
        let (browser, cx) = cx.add_window_view(|window, cx| {
            super::Browser::new(
                "browser-media",
                &serde_json::json!({
                    "url": "https://myaccount.google.com/embedded/verification",
                    "profile": "agent"
                }),
                window,
                cx,
            )
        });

        let answers = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let make_req = |audio: bool, video: bool| {
            let answers = answers.clone();
            super::Event::MediaPermission(super::MediaPermission {
                origin: "https://myaccount.google.com".into(),
                audio,
                video,
                ask_audio: audio,
                ask_video: video,
                reply: Some(Box::new(move |allowed| answers.borrow_mut().push(allowed))),
            })
        };

        // Two concurrent camera requests queue instead of canceling the first.
        browser.update_in(cx, |browser, window, cx| {
            browser.event(make_req(false, true), window, cx);
            browser.event(make_req(false, true), window, cx);
            assert_eq!(browser.media_prompts.len(), 2);
            assert_eq!(
                browser.media_prompts[0].prompt_label(),
                "Allow myaccount.google.com to use your camera?"
            );
            browser.answer_media_permission(true, cx);
            assert!(browser.media_prompts.is_empty());
            assert_eq!(
                browser.active_media_pills(cx),
                vec![("https://myaccount.google.com".into(), false, true, true)]
            );
        });
        assert_eq!(*answers.borrow(), vec![true, true]);

        // Toggling the toolbar pill flips camera to blocked and persists.
        browser.update_in(cx, |browser, _window, cx| {
            browser.toggle_media_permission("https://myaccount.google.com", false, true, false, cx);
            assert_eq!(
                browser.active_media_pills(cx),
                vec![("https://myaccount.google.com".into(), false, true, false)]
            );
        });
        assert_eq!(
            super::MediaPermissions::load_from(&store)
                .capability("https://myaccount.google.com", "camera"),
            Some(false)
        );

        // Navigating to another host cancels an unanswered microphone prompt.
        browser.update_in(cx, |browser, window, cx| {
            browser.event(make_req(true, false), window, cx);
            assert_eq!(browser.media_prompts.len(), 1);
            browser.event(
                super::Event::Loading("https://example.com/other".into()),
                window,
                cx,
            );
            assert!(browser.media_prompts.is_empty());
        });
        assert_eq!(*answers.borrow(), vec![true, true, false]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn does_not_turn_privileged_schemes_into_page_navigation() {
        for input in [
            "javascript:alert(1)",
            "file:///etc/passwd",
            "data:text/html,hi",
            "about:config",
        ] {
            assert!(address(input).is_err(), "{input}");
        }
    }

    #[gpui::test]
    fn external_protocol_prompt_persists_through_same_page_load_and_clears_on_cancel_or_nav(
        cx: &mut gpui::TestAppContext,
    ) {
        cx.update(gpui_base::init);
        let url = "https://vibes.slack.com/ssb/signin_redirect?from_desktop_app=1";
        let (browser, cx) = cx.add_window_view(|window, cx| {
            super::Browser::new("browser-ext", &serde_json::json!({"url": url}), window, cx)
        });
        let req = super::ExternalProtocol {
            url: "slack://open?team=T123".into(),
            scheme: "slack".into(),
            app: "Slack".into(),
            origin: "vibes.slack.com".into(),
        };
        assert_eq!(req.prompt_label(), "vibes.slack.com wants to open Slack (slack:)");

        browser.update_in(cx, |browser, window, cx| {
            browser.event(super::Event::ExternalProtocol(req.clone()), window, cx);
            browser.event(super::Event::Loading(url.into()), window, cx);
            browser.event(super::Event::Loaded(url.into()), window, cx);
        });
        browser.read_with(cx, |browser, _| {
            assert_eq!(browser.external_protocol.as_ref(), Some(&req));
            let info = browser.inspect();
            assert_eq!(info["external_protocol"]["app"], "Slack");
            assert_eq!(info["external_protocol"]["scheme"], "slack");
            assert!(info["external_protocol"].get("url").is_none());
        });

        browser.update_in(cx, |browser, _, cx| {
            browser.respond_external_protocol(false, cx);
        });
        browser.read_with(cx, |browser, _| {
            assert!(browser.external_protocol.is_none());
        });

        browser.update_in(cx, |browser, window, cx| {
            browser.event(super::Event::ExternalProtocol(req.clone()), window, cx);
            browser.event(super::Event::Loading("https://vibes.slack.com/other".into()), window, cx);
        });
        browser.read_with(cx, |browser, _| {
            assert!(browser.external_protocol.is_none());
        });
    }

    #[gpui::test]
    fn download_notice_can_be_dismissed_and_auto_dismisses_when_complete(
        cx: &mut gpui::TestAppContext,
    ) {
        cx.update(gpui_base::init);
        assert!(!super::notice_auto_dismisses("Downloading to /tmp/file.mp4"));
        assert!(super::notice_auto_dismisses("Download saved to /tmp/file.mp4"));
        assert!(super::notice_auto_dismisses("Download canceled"));

        let (browser, cx) = cx.add_window_view(|window, cx| {
            super::Browser::new("browser-notice", &serde_json::json!({"url": "https://example.com"}), window, cx)
        });

        browser.update_in(cx, |browser, window, cx| {
            browser.event(super::Event::Notice("Downloading to /tmp/a.mp4".into()), window, cx);
        });
        browser.read_with(cx, |browser, _| {
            assert_eq!(browser.notice.as_deref(), Some("Downloading to /tmp/a.mp4"));
            assert!(browser._notice_dismiss.is_none());
        });

        browser.update_in(cx, |browser, window, cx| {
            browser.event(super::Event::Notice("Download saved to /tmp/a.mp4".into()), window, cx);
        });
        browser.read_with(cx, |browser, _| {
            assert_eq!(browser.notice.as_deref(), Some("Download saved to /tmp/a.mp4"));
            assert!(browser._notice_dismiss.is_some());
        });

        browser.update_in(cx, |browser, _, cx| {
            browser.dismiss_notice(cx);
        });
        browser.read_with(cx, |browser, _| {
            assert!(browser.notice.is_none());
            assert!(browser._notice_dismiss.is_none());
        });

        browser.update_in(cx, |browser, window, cx| {
            browser.event(super::Event::Notice("Download saved to /tmp/b.mp4".into()), window, cx);
        });
        cx.background_executor.advance_clock(super::NOTICE_AUTO_DISMISS);
        cx.run_until_parked();
        browser.read_with(cx, |browser, _| {
            assert!(browser.notice.is_none());
            assert!(browser._notice_dismiss.is_none());
        });
    }

    #[gpui::test]
    fn address_bar_suggestions_filter_history_and_do_not_open_on_page_load(
        cx: &mut gpui::TestAppContext,
    ) {
        cx.update(gpui_base::init);
        let (browser, cx) = cx.add_window_view(|window, cx| {
            super::Browser::new(
                "browser-hist-suggest",
                &serde_json::json!({"url": "https://example.com"}),
                window,
                cx,
            )
        });
        browser.update_in(cx, |browser, window, cx| {
            browser.event(
                super::Event::Loaded("https://www.figma.com/board/11NHk/Orchestration-FigJam".into()),
                window,
                cx,
            );
            browser.event(super::Event::Title("Orchestration FigJam".into()), window, cx);
        });
        browser.read_with(cx, |browser, _| {
            assert!(!browser.suggestions_open);
        });
        browser.update_in(cx, |browser, window, cx| {
            browser.focus_url(window, cx);
        });
        cx.run_until_parked();
        cx.simulate_keystrokes("f i g m a space o r c h");
        cx.run_until_parked();
        browser.read_with(cx, |browser, _| {
            assert!(browser.suggestions_open);
            assert_eq!(browser.suggestion_index, None);
            assert!(
                browser
                    .suggestions
                    .iter()
                    .any(|s| s.url == "https://www.figma.com/board/11NHk/Orchestration-FigJam")
            );
        });
        cx.simulate_keystrokes("down");
        cx.run_until_parked();
        browser.read_with(cx, |browser, _| {
            assert_eq!(browser.suggestion_index, Some(0));
        });
        cx.simulate_keystrokes("escape");
        cx.run_until_parked();
        browser.read_with(cx, |browser, _| {
            assert!(!browser.suggestions_open);
            assert_eq!(browser.suggestion_index, None);
        });
    }

    #[test]
    fn handoff_message_sanitization_and_rfc3339_formatting() {
        assert_eq!(
            super::sanitize_handoff_message("  Sign in\tto\nStripe\r\nnow \x07 ").unwrap(),
            "Sign in to Stripe now"
        );
        assert!(super::sanitize_handoff_message("   \n\t ").is_err());
        let long = "a".repeat(super::HANDOFF_MESSAGE_MAX + 40);
        assert_eq!(
            super::sanitize_handoff_message(&long).unwrap().chars().count(),
            super::HANDOFF_MESSAGE_MAX
        );
        assert_eq!(super::format_utc_rfc3339(0), "1970-01-01T00:00:00Z");
        assert_eq!(super::format_utc_rfc3339(1_709_251_199), "2024-02-29T23:59:59Z");
        assert_eq!(super::format_utc_rfc3339(1_797_372_000), "2026-12-15T22:00:00Z");
    }

    #[gpui::test]
    fn handoff_persists_across_navigation_and_respects_person_listing_privacy(
        cx: &mut gpui::TestAppContext,
    ) {
        cx.update(gpui_base::init);
        let (agent_browser, cx) = cx.add_window_view(|window, cx| {
            super::Browser::new(
                "browser-handoff-agent",
                &serde_json::json!({"url": "https://dashboard.stripe.com/login", "profile": "agent"}),
                window,
                cx,
            )
        });
        let handoff = super::Handoff::new(
            "Sign in to Stripe and finish 2FA".into(),
            Some("t7".into()),
            Some("t7".into()),
            Some("Claude · billing".into()),
        );
        agent_browser.update_in(cx, |browser, window, cx| {
            let reply = browser.set_handoff(handoff.clone(), cx);
            assert_eq!(reply["ok"], true);
            assert_eq!(reply["handoff"]["message"], "Sign in to Stripe and finish 2FA");
            // Navigating during OAuth/MFA redirects must keep the handoff pinned.
            let _ = browser.navigate("https://dashboard.stripe.com/webhooks", window, cx);
        });
        agent_browser.read_with(cx, |browser, _| {
            let listing = browser.listing();
            assert_eq!(listing["url"], "https://dashboard.stripe.com/webhooks");
            assert_eq!(listing["handoff"]["message"], "Sign in to Stripe and finish 2FA");
            assert_eq!(listing["handoff"]["caller_terminal"], "t7");
            let persisted = browser.persisted_props(&serde_json::json!({}));
            assert_eq!(persisted["handoff"]["message"], "Sign in to Stripe and finish 2FA");
            let inspect = browser.inspect();
            assert_eq!(inspect["handoff"]["caller_label"], "Claude · billing");
        });

        // Restoring from persisted props preserves the handoff.
        let saved = agent_browser.read_with(cx, |b, _| b.persisted_props(&serde_json::json!({})));
        let (restored, cx2) = cx.add_window_view(|window, cx| {
            super::Browser::new("browser-handoff-restored", &saved, window, cx)
        });
        restored.read_with(cx2, |browser, _| {
            assert_eq!(
                browser.handoff().map(|h| h.message.as_str()),
                Some("Sign in to Stripe and finish 2FA")
            );
        });

        // Person pane listing exposes handoff without leaking URL or title.
        let (person_browser, cx3) = cx.add_window_view(|window, cx| {
            super::Browser::new(
                "browser-handoff-person",
                &serde_json::json!({"url": "https://secret.example.com/private?tok=1", "profile": "person"}),
                window,
                cx,
            )
        });
        person_browser.update_in(cx3, |browser, _, cx| {
            browser.set_handoff(handoff, cx);
        });
        person_browser.read_with(cx3, |browser, _| {
            let listing = browser.listing();
            assert_eq!(listing["profile"], "person");
            assert!(listing.get("url").is_none());
            assert!(listing.get("title").is_none());
            assert_eq!(listing["handoff"]["message"], "Sign in to Stripe and finish 2FA");
        });
        person_browser.update_in(cx3, |browser, _, cx| {
            let cleared = browser.clear_handoff(cx);
            assert_eq!(cleared["handoff"], serde_json::Value::Null);
        });
        person_browser.read_with(cx3, |browser, _| {
            assert!(browser.listing().get("handoff").is_none());
            assert!(browser.persisted_props(&serde_json::json!({})).get("handoff").is_none());
        });
    }
}
