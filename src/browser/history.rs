use gpui::Global;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicU64;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const MAX_CLOSED_BROWSERS: usize = 50;
const MAX_SQLITE_ENTRIES: usize = 5000;
const SQLITE_RELOAD_INTERVAL: Duration = Duration::from_secs(2);
const CHROMIUM_EPOCH_OFFSET_MS: i64 = 11_644_473_600_000;

fn default_person_profile() -> String {
    "person".into()
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct ClosedBrowser {
    pub url: String,
    #[serde(default)]
    pub title: String,
    #[serde(default = "default_person_profile")]
    pub profile: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub markdown_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub space: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_name: Option<String>,
    #[serde(default)]
    pub closed_at_ms: u64,
}

impl ClosedBrowser {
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
        if let Some(path) = &self.markdown_path {
            if let Some(name) = Path::new(path).file_name().and_then(|s| s.to_str()) {
                return name.to_owned();
            }
        }
        super::url_label(&self.url)
    }

    pub fn display_url(&self) -> String {
        if let Some(path) = &self.markdown_path {
            return path.clone();
        }
        shorten_url(&self.url)
    }
}

pub fn record_closed(stack: &mut Vec<ClosedBrowser>, entry: ClosedBrowser) {
    let url = entry.url.trim();
    if entry.markdown_path.is_none()
        && (url.is_empty() || url == "about:blank" || !super::is_web_url(url))
    {
        return;
    }
    if let Some(last) = stack.last() {
        if last.url == entry.url
            && last.markdown_path == entry.markdown_path
            && last.profile == entry.profile
        {
            return;
        }
    }
    stack.push(entry);
    if stack.len() > MAX_CLOSED_BROWSERS {
        let excess = stack.len() - MAX_CLOSED_BROWSERS;
        stack.drain(..excess);
    }
}

#[derive(Clone, Debug, Default)]
pub struct ClosedBrowsers(pub Vec<ClosedBrowser>);
impl Global for ClosedBrowsers {}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct HistoryEntry {
    pub url: String,
    pub title: String,
    pub visit_count: u32,
    pub last_visit_ms: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SuggestionKind {
    Favorite,
    Closed,
    History,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Suggestion {
    pub url: String,
    pub title: String,
    pub kind: SuggestionKind,
    pub last_visit_ms: u64,
    pub visit_count: u32,
}

#[derive(Default)]
struct ProfileCache {
    sqlite_stamp: Option<(SystemTime, u64)>,
    last_check: Option<Instant>,
    sqlite_entries: Vec<HistoryEntry>,
    live_entries: Vec<HistoryEntry>,
    merged: Vec<HistoryEntry>,
}

impl ProfileCache {
    fn rebuild_merged(&mut self) {
        let mut by_url: HashMap<String, HistoryEntry> =
            HashMap::with_capacity(self.sqlite_entries.len() + self.live_entries.len());
        for entry in self.sqlite_entries.iter().chain(self.live_entries.iter()) {
            by_url
                .entry(entry.url.clone())
                .and_modify(|existing| {
                    if entry.last_visit_ms >= existing.last_visit_ms {
                        existing.last_visit_ms = entry.last_visit_ms;
                        if !entry.title.trim().is_empty() {
                            existing.title = entry.title.clone();
                        }
                    } else if existing.title.trim().is_empty() && !entry.title.trim().is_empty() {
                        existing.title = entry.title.clone();
                    }
                    existing.visit_count = existing.visit_count.max(entry.visit_count);
                })
                .or_insert_with(|| entry.clone());
        }
        let mut merged: Vec<HistoryEntry> = by_url.into_values().collect();
        merged.sort_by(|a, b| {
            b.last_visit_ms
                .cmp(&a.last_visit_ms)
                .then_with(|| b.visit_count.cmp(&a.visit_count))
                .then_with(|| a.url.cmp(&b.url))
        });
        self.merged = merged;
    }
}

#[derive(Default)]
pub struct BrowserHistory {
    profiles: HashMap<String, ProfileCache>,
}

impl Global for BrowserHistory {}

impl BrowserHistory {
    pub fn record_visit(&mut self, profile: &str, url: &str, title: &str) {
        let url = url.trim();
        if !super::is_web_url(url) {
            return;
        }
        let clean_title = clean_title(title, url);
        let ts = now_ms();
        let cache = self.profiles.entry(profile_key(profile).into()).or_default();
        if let Some(existing) = cache.live_entries.iter_mut().find(|e| e.url == url) {
            existing.last_visit_ms = ts;
            existing.visit_count = existing.visit_count.saturating_add(1);
            if !clean_title.is_empty() {
                existing.title = clean_title;
            }
        } else {
            cache.live_entries.push(HistoryEntry {
                url: url.to_owned(),
                title: clean_title,
                visit_count: 1,
                last_visit_ms: ts,
            });
            if cache.live_entries.len() > 500 {
                cache.live_entries.sort_by(|a, b| b.last_visit_ms.cmp(&a.last_visit_ms));
                cache.live_entries.truncate(400);
            }
        }
        cache.rebuild_merged();
    }

    pub fn update_title(&mut self, profile: &str, url: &str, title: &str) {
        let url = url.trim();
        let clean_title = clean_title(title, url);
        if !super::is_web_url(url) || clean_title.is_empty() {
            return;
        }
        let cache = self.profiles.entry(profile_key(profile).into()).or_default();
        let mut changed = false;
        if let Some(existing) = cache.live_entries.iter_mut().find(|e| e.url == url) {
            if existing.title != clean_title {
                existing.title = clean_title.clone();
                changed = true;
            }
        } else {
            cache.live_entries.push(HistoryEntry {
                url: url.to_owned(),
                title: clean_title,
                visit_count: 1,
                last_visit_ms: now_ms(),
            });
            changed = true;
        }
        if changed {
            cache.rebuild_merged();
        }
    }

    pub fn entries(&mut self, profile: &str, force_refresh: bool) -> &[HistoryEntry] {
        let key = profile_key(profile);
        let path = chromium_history_path(key);
        let cache = self.profiles.entry(key.into()).or_default();
        let should_check = force_refresh
            || cache
                .last_check
                .is_none_or(|last| last.elapsed() >= SQLITE_RELOAD_INTERVAL);
        if should_check {
            cache.last_check = Some(Instant::now());
            let stamp = file_stamp(&path);
            if stamp != cache.sqlite_stamp {
                cache.sqlite_stamp = stamp;
                cache.sqlite_entries = if stamp.is_some() {
                    read_chromium_history(&path, MAX_SQLITE_ENTRIES).unwrap_or_default()
                } else {
                    Vec::new()
                };
                cache.rebuild_merged();
            }
        }
        &cache.merged
    }
}

fn profile_key(profile: &str) -> &str {
    if profile == "agent" { "agent" } else { "person" }
}

pub fn chromium_history_path(profile: &str) -> PathBuf {
    let subdir = if profile == "agent" { "Agent" } else { "Default" };
    crate::mods::app_dir()
        .join("chromium")
        .join(subdir)
        .join("History")
}

fn file_stamp(path: &Path) -> Option<(SystemTime, u64)> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta.modified().ok()?;
    Some((modified, meta.len()))
}

fn clean_title(title: &str, url: &str) -> String {
    let t = title.trim();
    if t.is_empty() || t == "Browser" || t == "about:blank" || t == url {
        String::new()
    } else {
        t.to_owned()
    }
}

pub fn chromium_time_to_unix_ms(chrome_us: i64) -> u64 {
    if chrome_us <= 0 {
        return 0;
    }
    let ms = (chrome_us / 1000) - CHROMIUM_EPOCH_OFFSET_MS;
    ms.max(0) as u64
}

pub fn shorten_url(url: &str) -> String {
    let trimmed = url.trim();
    let stripped = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .unwrap_or(trimmed);
    let stripped = stripped.strip_prefix("www.").unwrap_or(stripped);
    stripped.trim_end_matches('/').to_owned()
}

pub fn relative_time(ts_ms: u64, now: u64) -> String {
    if ts_ms == 0 || now == 0 {
        return String::new();
    }
    let diff_secs = now.saturating_sub(ts_ms) / 1000;
    if diff_secs < 60 {
        return "Just now".into();
    }
    if diff_secs < 3600 {
        return format!("{}m ago", diff_secs / 60);
    }
    if diff_secs < 86_400 {
        return format!("{}h ago", diff_secs / 3600);
    }
    let days = diff_secs / 86_400;
    if days == 1 {
        return "Yesterday".into();
    }
    if days < 30 {
        return format!("{days}d ago");
    }
    let months = days / 30;
    if months < 12 {
        return format!("{months}mo ago");
    }
    format!("{}y ago", days / 365)
}

fn score_match(tokens: &[String], url: &str, title: &str) -> Option<f64> {
    if tokens.is_empty() {
        return Some(0.0);
    }
    let url_lower = url.to_ascii_lowercase();
    let title_lower = title.to_ascii_lowercase();
    let host = url::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.strip_prefix("www.").unwrap_or(h).to_ascii_lowercase()))
        .unwrap_or_default();

    let mut total = 0.0;
    for token in tokens {
        let mut best: Option<f64> = None;
        if !host.is_empty() {
            if host.starts_with(token.as_str()) {
                best = Some(best.map_or(120.0, |b| b.max(120.0)));
            } else if host.contains(token.as_str()) {
                best = Some(best.map_or(70.0, |b| b.max(70.0)));
            }
        }
        if let Some(pos) = title_lower.find(token.as_str()) {
            let word_start = pos == 0
                || title_lower.as_bytes()[pos - 1].is_ascii_whitespace()
                || matches!(title_lower.as_bytes()[pos - 1], b'-' | b'_' | b'/' | b':' | b'.');
            let s = if word_start { 85.0 } else { 50.0 };
            best = Some(best.map_or(s, |b| b.max(s)));
        }
        if url_lower.contains(token.as_str()) {
            best = Some(best.map_or(30.0, |b| b.max(30.0)));
        }
        total += best?;
    }
    Some(total)
}

fn recency_bonus(ts_ms: u64, now: u64) -> f64 {
    if ts_ms == 0 || now == 0 {
        return 0.0;
    }
    let age_hours = now.saturating_sub(ts_ms) as f64 / 3_600_000.0;
    if age_hours < 1.0 {
        36.0
    } else if age_hours < 24.0 {
        26.0
    } else if age_hours < 24.0 * 7.0 {
        16.0
    } else if age_hours < 24.0 * 30.0 {
        8.0
    } else {
        2.0
    }
}

pub fn filter_history(entries: &[HistoryEntry], query: &str, limit: usize) -> Vec<HistoryEntry> {
    let tokens: Vec<String> = query
        .split_whitespace()
        .map(|t| t.to_ascii_lowercase())
        .filter(|t| !t.is_empty())
        .collect();
    if tokens.is_empty() {
        return entries.iter().take(limit).cloned().collect();
    }
    let now = now_ms();
    let mut scored: Vec<(f64, &HistoryEntry)> = entries
        .iter()
        .filter_map(|entry| {
            let base = score_match(&tokens, &entry.url, &entry.title)?;
            let freq = (entry.visit_count as f64).ln_1p() * 6.0;
            let recency = recency_bonus(entry.last_visit_ms, now);
            Some((base + freq + recency, entry))
        })
        .collect();
    scored.sort_by(|a, b| {
        b.0.total_cmp(&a.0)
            .then_with(|| b.1.last_visit_ms.cmp(&a.1.last_visit_ms))
    });
    scored.into_iter().take(limit).map(|(_, e)| e.clone()).collect()
}

pub fn filter_closed(closed: &[ClosedBrowser], query: &str, limit: usize) -> Vec<(usize, ClosedBrowser)> {
    let tokens: Vec<String> = query
        .split_whitespace()
        .map(|t| t.to_ascii_lowercase())
        .filter(|t| !t.is_empty())
        .collect();
    let mut out = Vec::new();
    for (idx, item) in closed.iter().enumerate().rev() {
        let title = item.display_title();
        let search_url = item.markdown_path.as_deref().unwrap_or(&item.url);
        if score_match(&tokens, search_url, &title).is_some() {
            out.push((idx, item.clone()));
            if out.len() >= limit {
                break;
            }
        }
    }
    out
}

pub fn rank_suggestions(
    query: &str,
    favorites: &[(String, String)],
    closed: &[ClosedBrowser],
    history: &[HistoryEntry],
    limit: usize,
) -> Vec<Suggestion> {
    let tokens: Vec<String> = query
        .split_whitespace()
        .map(|t| t.to_ascii_lowercase())
        .filter(|t| !t.is_empty())
        .collect();
    let now = now_ms();
    let mut best: HashMap<String, (f64, Suggestion)> = HashMap::new();

    let mut consider = |score: f64, item: Suggestion| {
        best.entry(item.url.clone())
            .and_modify(|(existing_score, existing)| {
                let prefer_kind = matches!(
                    (item.kind, existing.kind),
                    (SuggestionKind::Favorite, _)
                        | (SuggestionKind::Closed, SuggestionKind::History)
                );
                if score > *existing_score {
                    *existing_score = score;
                }
                if prefer_kind {
                    existing.kind = item.kind;
                }
                if existing.title.trim().is_empty() && !item.title.trim().is_empty() {
                    existing.title = item.title.clone();
                }
                existing.last_visit_ms = existing.last_visit_ms.max(item.last_visit_ms);
                existing.visit_count = existing.visit_count.max(item.visit_count);
            })
            .or_insert((score, item));
    };

    for (title, url) in favorites {
        if let Some(m) = score_match(&tokens, url, title) {
            consider(
                m + 60.0,
                Suggestion {
                    url: url.clone(),
                    title: if title.trim().is_empty() {
                        super::url_label(url)
                    } else {
                        title.clone()
                    },
                    kind: SuggestionKind::Favorite,
                    last_visit_ms: 0,
                    visit_count: 1,
                },
            );
        }
    }

    for entry in closed.iter().rev() {
        if !super::is_web_url(&entry.url) {
            continue;
        }
        let title = entry.display_title();
        if let Some(m) = score_match(&tokens, &entry.url, &title) {
            consider(
                m + 35.0 + recency_bonus(entry.closed_at_ms, now),
                Suggestion {
                    url: entry.url.clone(),
                    title,
                    kind: SuggestionKind::Closed,
                    last_visit_ms: entry.closed_at_ms,
                    visit_count: 1,
                },
            );
        }
    }

    for entry in history {
        if let Some(m) = score_match(&tokens, &entry.url, &entry.title) {
            let freq = (entry.visit_count as f64).ln_1p() * 7.0;
            let recency = recency_bonus(entry.last_visit_ms, now);
            let title = if entry.title.trim().is_empty() {
                super::url_label(&entry.url)
            } else {
                entry.title.clone()
            };
            consider(
                m + freq + recency,
                Suggestion {
                    url: entry.url.clone(),
                    title,
                    kind: SuggestionKind::History,
                    last_visit_ms: entry.last_visit_ms,
                    visit_count: entry.visit_count,
                },
            );
        }
    }

    let mut ranked: Vec<(f64, Suggestion)> = best.into_values().collect();
    ranked.sort_by(|a, b| {
        b.0.total_cmp(&a.0)
            .then_with(|| b.1.last_visit_ms.cmp(&a.1.last_visit_ms))
            .then_with(|| a.1.url.cmp(&b.1.url))
    });
    ranked.into_iter().take(limit).map(|(_, s)| s).collect()
}

struct TempFileGuard(Vec<PathBuf>);
impl Drop for TempFileGuard {
    fn drop(&mut self) {
        for path in &self.0 {
            let _ = std::fs::remove_file(path);
        }
    }
}

static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[cfg(target_os = "macos")]
mod sqlite {
    use super::{HistoryEntry, TempFileGuard, TEMP_SEQ, chromium_time_to_unix_ms};
    use std::ffi::{CString, c_char, c_int, c_void};
    use std::path::Path;
    use std::sync::atomic::Ordering;

    const SQLITE_OK: c_int = 0;
    const SQLITE_ROW: c_int = 100;
    const SQLITE_OPEN_READONLY: c_int = 0x0000_0001;

    #[link(name = "sqlite3")]
    unsafe extern "C" {
        fn sqlite3_open_v2(
            filename: *const c_char,
            pp_db: *mut *mut c_void,
            flags: c_int,
            z_vfs: *const c_char,
        ) -> c_int;
        fn sqlite3_close(db: *mut c_void) -> c_int;
        fn sqlite3_prepare_v2(
            db: *mut c_void,
            z_sql: *const c_char,
            n_byte: c_int,
            pp_stmt: *mut *mut c_void,
            pz_tail: *mut *const c_char,
        ) -> c_int;
        fn sqlite3_bind_int64(stmt: *mut c_void, idx: c_int, val: i64) -> c_int;
        fn sqlite3_step(stmt: *mut c_void) -> c_int;
        fn sqlite3_column_text(stmt: *mut c_void, i_col: c_int) -> *const u8;
        fn sqlite3_column_bytes(stmt: *mut c_void, i_col: c_int) -> c_int;
        fn sqlite3_column_int64(stmt: *mut c_void, i_col: c_int) -> i64;
        fn sqlite3_finalize(stmt: *mut c_void) -> c_int;
    }

    unsafe fn column_string(stmt: *mut c_void, col: c_int) -> String {
        let ptr = unsafe { sqlite3_column_text(stmt, col) };
        let len = unsafe { sqlite3_column_bytes(stmt, col) };
        if ptr.is_null() || len <= 0 {
            return String::new();
        }
        let slice = unsafe { std::slice::from_raw_parts(ptr, len as usize) };
        String::from_utf8_lossy(slice).into_owned()
    }

    pub fn read(path: &Path, limit: usize) -> Result<Vec<HistoryEntry>, String> {
        if !path.is_file() {
            return Ok(Vec::new());
        }
        let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let temp_base = std::env::temp_dir().join(format!(
            "herdr-history-{}-{seq}.sqlite",
            std::process::id()
        ));
        let mut cleanup = vec![temp_base.clone()];
        std::fs::copy(path, &temp_base).map_err(|e| format!("copy history db: {e}"))?;
        for suffix in ["-wal", "-shm"] {
            let src = Path::new(&format!("{}{suffix}", path.display())).to_path_buf();
            if src.is_file() {
                let dst = Path::new(&format!("{}{suffix}", temp_base.display())).to_path_buf();
                if std::fs::copy(&src, &dst).is_ok() {
                    cleanup.push(dst);
                }
            }
        }
        let _guard = TempFileGuard(cleanup);

        let c_path = CString::new(temp_base.to_string_lossy().as_bytes())
            .map_err(|_| "invalid temp history path".to_string())?;
        let mut db: *mut c_void = std::ptr::null_mut();
        let rc = unsafe {
            sqlite3_open_v2(
                c_path.as_ptr(),
                &mut db,
                SQLITE_OPEN_READONLY,
                std::ptr::null(),
            )
        };
        if rc != SQLITE_OK || db.is_null() {
            if !db.is_null() {
                unsafe { sqlite3_close(db) };
            }
            return Err(format!("sqlite3_open_v2 failed ({rc})"));
        }

        let sql = CString::new(
            "SELECT url, title, visit_count, last_visit_time \
             FROM urls \
             WHERE hidden = 0 AND (url LIKE 'http://%' OR url LIKE 'https://%') \
             ORDER BY last_visit_time DESC \
             LIMIT ?",
        )
        .unwrap();
        let mut stmt: *mut c_void = std::ptr::null_mut();
        let prep = unsafe {
            sqlite3_prepare_v2(db, sql.as_ptr(), -1, &mut stmt, std::ptr::null_mut())
        };
        if prep != SQLITE_OK || stmt.is_null() {
            unsafe { sqlite3_close(db) };
            return Err(format!("sqlite3_prepare_v2 failed ({prep})"));
        }

        unsafe { sqlite3_bind_int64(stmt, 1, limit as i64) };
        let mut entries = Vec::new();
        loop {
            let step = unsafe { sqlite3_step(stmt) };
            if step != SQLITE_ROW {
                break;
            }
            let url = unsafe { column_string(stmt, 0) };
            if url.is_empty() {
                continue;
            }
            let title = unsafe { column_string(stmt, 1) };
            let visit_count = unsafe { sqlite3_column_int64(stmt, 2) }.max(0) as u32;
            let last_visit_time = unsafe { sqlite3_column_int64(stmt, 3) };
            entries.push(HistoryEntry {
                url,
                title,
                visit_count,
                last_visit_ms: chromium_time_to_unix_ms(last_visit_time),
            });
        }
        unsafe {
            sqlite3_finalize(stmt);
            sqlite3_close(db);
        }
        Ok(entries)
    }
}

pub fn read_chromium_history(path: &Path, limit: usize) -> Result<Vec<HistoryEntry>, String> {
    #[cfg(target_os = "macos")]
    {
        sqlite::read(path, limit)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (path, limit);
        Ok(Vec::new())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chromium_timestamp_converts_to_unix_ms() {
        // 2026-12-12 00:00:00 UTC = 1797033600 seconds since Unix epoch
        let unix_secs: i64 = 1_797_033_600;
        let chrome_us = (unix_secs + 11_644_473_600) * 1_000_000;
        assert_eq!(chromium_time_to_unix_ms(chrome_us), (unix_secs as u64) * 1000);
        assert_eq!(chromium_time_to_unix_ms(0), 0);
        assert_eq!(chromium_time_to_unix_ms(-5), 0);
    }

    #[test]
    fn closed_stack_skips_blank_dedups_top_and_caps_size() {
        let mut stack = Vec::new();
        record_closed(
            &mut stack,
            ClosedBrowser {
                url: "about:blank".into(),
                title: String::new(),
                profile: "person".into(),
                markdown_path: None,
                space: None,
                tab_name: None,
                closed_at_ms: 1,
            },
        );
        assert!(stack.is_empty());

        let item = ClosedBrowser {
            url: "https://www.figma.com/board/abc/Design".into(),
            title: "Design".into(),
            profile: "person".into(),
            markdown_path: None,
            space: Some("s1".into()),
            tab_name: None,
            closed_at_ms: 10,
        };
        record_closed(&mut stack, item.clone());
        record_closed(&mut stack, item);
        assert_eq!(stack.len(), 1);

        for i in 0..(MAX_CLOSED_BROWSERS + 10) {
            record_closed(
                &mut stack,
                ClosedBrowser {
                    url: format!("https://example.com/{i}"),
                    title: format!("Page {i}"),
                    profile: "person".into(),
                    markdown_path: None,
                    space: None,
                    tab_name: None,
                    closed_at_ms: 100 + i as u64,
                },
            );
        }
        assert_eq!(stack.len(), MAX_CLOSED_BROWSERS);
        assert_eq!(
            stack.last().map(|c| c.url.as_str()),
            Some("https://example.com/59")
        );
    }

    #[test]
    fn suggestions_rank_favorites_closed_and_multiword_history() {
        let favorites = vec![(
            "Linear".into(),
            "https://linear.app/vibes-media".into(),
        )];
        let closed = vec![ClosedBrowser {
            url: "https://www.figma.com/board/11NHk/Orchestration-FigJam".into(),
            title: "Orchestration FigJam".into(),
            profile: "person".into(),
            markdown_path: None,
            space: None,
            tab_name: None,
            closed_at_ms: now_ms(),
        }];
        let history = vec![
            HistoryEntry {
                url: "https://www.figma.com/board/etKji/Unified-Customer-API".into(),
                title: "Unified Customer API - FigJam".into(),
                visit_count: 12,
                last_visit_ms: now_ms().saturating_sub(3600_000),
            },
            HistoryEntry {
                url: "https://gitlab.com/vibes/repos/connect/studio/studio/-/merge_requests/1229".into(),
                title: "fix(ORC-1108): support thumbnailUrl".into(),
                visit_count: 4,
                last_visit_ms: now_ms().saturating_sub(60_000),
            },
        ];

        let figma = rank_suggestions("figma orchestration", &favorites, &closed, &history, 8);
        assert_eq!(figma.len(), 1);
        assert_eq!(figma[0].kind, SuggestionKind::Closed);
        assert!(figma[0].url.contains("Orchestration-FigJam"));

        let lin = rank_suggestions("lin", &favorites, &closed, &history, 8);
        assert_eq!(lin.len(), 1);
        assert_eq!(lin[0].kind, SuggestionKind::Favorite);

        let mr = filter_history(&history, "gitlab 1229", 10);
        assert_eq!(mr.len(), 1);
        assert!(mr[0].url.contains("1229"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn reads_chromium_history_sqlite_file() {
        let dir = std::env::temp_dir().join(format!("herdr-hist-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let db = dir.join("History");
        let _ = std::fs::remove_file(&db);
        let status = std::process::Command::new("/usr/bin/sqlite3")
            .arg(&db)
            .arg(
                "CREATE TABLE urls (id INTEGER PRIMARY KEY, url LONGVARCHAR, title LONGVARCHAR, visit_count INTEGER DEFAULT 0, typed_count INTEGER DEFAULT 0, last_visit_time INTEGER NOT NULL, hidden INTEGER DEFAULT 0); \
                 INSERT INTO urls VALUES (1, 'https://www.figma.com/board/123/Test', 'Test Board', 5, 1, 13441500000000000, 0); \
                 INSERT INTO urls VALUES (2, 'chrome://settings', 'Settings', 1, 0, 13441500001000000, 0); \
                 INSERT INTO urls VALUES (3, 'https://hidden.example/', 'Hidden', 1, 0, 13441500002000000, 1);",
            )
            .status()
            .expect("sqlite3 available on macOS");
        assert!(status.success());

        let rows = read_chromium_history(&db, 50).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].url, "https://www.figma.com/board/123/Test");
        assert_eq!(rows[0].title, "Test Board");
        assert_eq!(rows[0].visit_count, 5);
        assert!(rows[0].last_visit_ms > 0);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
