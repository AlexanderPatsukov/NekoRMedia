//! The Browser tab: each browser tab is its own WebView2 inside the main window, laid over the empty place the page
//! keeps for it (src/browser/panel.ts sends that place with `browser_bounds`).
//!
//! The tabs are plain WebView2 controllers made here (win.rs), not Tauri webviews: Tauri would give every page its
//! IPC bridge and its `asset:`, `ipc:` and `tauri:` protocols (any file on disk through `asset.localhost`). These have
//! none of that, a profile of their own (`browser\profile\`, so sites' cookies never mix with the app's, and SmartScreen
//! stays on), and they still refuse the app's own hosts.
//!
//! This file holds what does not touch WebView2 (typed text to an address, file names for downloads, the session and
//! remembered permissions on disk, the keys the page passes back) and the commands; win.rs does the rest on the window's
//! thread.

// off Windows only the tests use the parts the tabs are made of
#![cfg_attr(not(windows), allow(dead_code))]

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use tauri::AppHandle;
#[cfg(windows)]
use tauri::Manager;

/// The commands that drive the tabs (WebView2 on Windows; elsewhere they say the browser is not there).
#[cfg(windows)]
#[path = "win.rs"]
pub mod cmd;
/// The ad and tracker blocker.
pub mod adblock;
/// History and bookmarks on disk.
pub mod data;

// ------------------------------------------------------------ where the browser keeps its things

static ROOT: OnceLock<PathBuf> = OnceLock::new();

/// `browser\` beside the program, or in the app's data folder where the program's folder cannot be written to.
pub fn root(app: &AppHandle) -> PathBuf {
    ROOT.get_or_init(|| {
        let beside = std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.join("browser")));
        if let Some(d) = beside.filter(|d| writable(d)) {
            return d;
        }
        #[cfg(windows)]
        if let Ok(d) = app.path().app_local_data_dir() {
            return d.join("browser");
        }
        let _ = app;
        std::env::temp_dir().join("nekormedia-browser")
    })
    .clone()
}

fn writable(dir: &Path) -> bool {
    if std::fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(format!(".probe-{}", std::process::id()));
    let ok = std::fs::write(&probe, b"x").is_ok();
    let _ = std::fs::remove_file(&probe);
    ok
}

/// Writes a whole file or leaves the old one: a temporary file beside it, then a rename over it.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d)?;
    }
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let tmp = path.with_file_name(format!(".{name}.{}.tmp", std::process::id()));
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(&tmp, path).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })
}

// ------------------------------------------------------------ the address bar

const GOOGLE: &str = "https://www.google.com/search?q=%s";

/// What was typed to an address: an address as it is, a file path as `file:`, a word or a phrase as a search with
/// `engine` (`https://…%s…`; Google where it is not one).
pub fn resolve(input: &str, engine: &str) -> String {
    let s = input.trim();
    if s.is_empty() {
        return String::new();
    }
    let lower = s.to_ascii_lowercase();
    for scheme in ["http://", "https://", "file://", "about:", "view-source:"] {
        if lower.starts_with(scheme) {
            return s.to_string();
        }
    }
    // C:\folder\page.html, \\server\share\file.pdf
    let b = s.as_bytes();
    if (b.len() > 2 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/')) || s.starts_with("\\\\") {
        let p = s.replace('\\', "/");
        let p = p.trim_start_matches('/');
        let enc = encode(p, b"/:._-~()!$&'*+,;=@");
        return if s.starts_with("\\\\") { format!("file://{enc}") } else { format!("file:///{enc}") };
    }
    if !s.contains(char::is_whitespace) && looks_like_host(s) {
        let http = lower.starts_with("localhost") || is_ip(host_of(s));
        return format!("{}{s}", if http { "http://" } else { "https://" });
    }
    let tpl = if engine.starts_with("https://") && engine.contains("%s") { engine } else { GOOGLE };
    tpl.replacen("%s", &encode(s, b"-_.~").replace("%20", "+"), 1)
}

fn host_of(s: &str) -> &str {
    let end = s.find(['/', '?', '#']).unwrap_or(s.len());
    let hp = &s[..end];
    let hp = hp.rsplit('@').next().unwrap_or(hp);
    match hp.rfind(':') {
        Some(i) if hp[i + 1..].chars().all(|c| c.is_ascii_digit()) => &hp[..i],
        _ => hp,
    }
}

fn is_ip(h: &str) -> bool {
    h.parse::<std::net::Ipv4Addr>().is_ok() || h.trim_matches(['[', ']']).parse::<std::net::Ipv6Addr>().is_ok()
}

fn looks_like_host(s: &str) -> bool {
    let h = host_of(s);
    if h.eq_ignore_ascii_case("localhost") || is_ip(h) {
        return true;
    }
    let Some((name, tld)) = h.rsplit_once('.') else { return false };
    !name.is_empty() && tld.len() >= 2 && tld.chars().all(|c| c.is_alphabetic()) && h.chars().all(|c| c.is_alphanumeric() || c == '.' || c == '-')
}

fn encode(s: &str, keep: &[u8]) -> String {
    let mut out = String::with_capacity(s.len());
    for &c in s.as_bytes() {
        if c.is_ascii_alphanumeric() || keep.contains(&c) {
            out.push(c as char);
        } else {
            out.push_str(&format!("%{c:02X}"));
        }
    }
    out
}

/// The app's own hosts: a browser tab never reaches them (`asset.localhost` would read any file on disk).
pub fn is_internal(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    let Some(rest) = lower.strip_prefix("http://").or_else(|| lower.strip_prefix("https://")) else { return false };
    let host = host_of(rest).trim_end_matches('.');
    INTERNAL_HOSTS.iter().any(|h| host == *h || host.ends_with(&format!(".{h}")))
}
pub const INTERNAL_HOSTS: [&str; 3] = ["asset.localhost", "ipc.localhost", "tauri.localhost"];

// ------------------------------------------------------------ downloads

/// A file name for a download that never takes the place of another: `name (2).ext`, `name (3).ext`… past the files
/// in `dir` and the names `taken` by downloads still running.
pub fn unique_path(dir: &Path, name: &str, taken: &HashSet<PathBuf>) -> PathBuf {
    let clean: String = name
        .chars()
        .map(|c| if c.is_control() || "<>:\"/\\|?*".contains(c) { '_' } else { c })
        .collect();
    let clean = clean.trim().trim_end_matches(['.', ' ']).to_string();
    let clean = if clean.is_empty() || clean.chars().all(|c| c == '.') { "download".to_string() } else { clean };
    let (stem, ext) = match clean.rfind('.') {
        Some(i) if i > 0 => (clean[..i].to_string(), clean[i..].to_string()),
        _ => (clean.clone(), String::new()),
    };
    let free = |p: &PathBuf| !p.exists() && !taken.contains(p);
    let first = dir.join(&clean);
    if free(&first) {
        return first;
    }
    (2..10_000).map(|n| dir.join(format!("{stem} ({n}){ext}"))).find(free).unwrap_or_else(|| dir.join(format!("{stem} ({}){ext}", std::process::id())))
}

// ------------------------------------------------------------ keys pressed inside a page

/// Keys WebView2 gets while a page has focus that the browser acts on: (what, whether the page loses the key).
/// Escape stays with the page too (it leaves a site's full screen, closes its windows).
pub fn key_action(vk: u32, ctrl: bool, shift: bool, alt: bool) -> Option<(&'static str, bool)> {
    const TABS: [&str; 8] = ["tab1", "tab2", "tab3", "tab4", "tab5", "tab6", "tab7", "tab8"];
    let a = match (vk, ctrl, shift, alt) {
        (0x54, true, false, false) => "newTab",            // Ctrl+T
        (0x4E, true, true, false) => "newPrivate",         // Ctrl+Shift+N
        (0x57, true, false, false) | (0x73, true, false, false) => "closeTab", // Ctrl+W, Ctrl+F4
        (0x54, true, true, false) => "reopen",             // Ctrl+Shift+T
        (0x09, true, false, false) | (0x22, true, false, false) => "nextTab", // Ctrl+Tab, Ctrl+PgDn
        (0x09, true, true, false) | (0x21, true, false, false) => "prevTab",  // Ctrl+Shift+Tab, Ctrl+PgUp
        (0x31..=0x38, true, false, false) => TABS[(vk - 0x31) as usize],
        (0x39, true, false, false) => "lastTab",
        (0x4C, true, false, false) | (0x75, false, false, false) | (0x44, false, false, true) => "address", // Ctrl+L, F6, Alt+D
        (0x74, false, false, false) | (0x52, true, false, false) => "reload",
        (0x74, true, _, false) | (0x74, false, true, false) | (0x52, true, true, false) => "hardReload",
        (0x25, false, false, true) => "back",
        (0x27, false, false, true) => "forward",
        (0x1B, false, false, false) => return Some(("escape", false)),
        (0x46, true, false, false) => "find",
        (0x72, false, false, false) => "findNext",
        (0x72, false, true, false) => "findPrev",
        (0x44, true, false, false) => "bookmark",
        (0x48, true, false, false) => "history",
        (0x4A, true, false, false) => "downloads",
        (0x42, true, true, false) => "bookmarksBar",
        (0x4F, true, true, false) => "bookmarks",        // Ctrl+Shift+O
        (0x2E, true, true, false) => "clearData",        // Ctrl+Shift+Delete
        (0x50, true, false, false) => "print",
        (0xBB | 0x6B, true, _, false) => "zoomIn",
        (0xBD | 0x6D, true, _, false) => "zoomOut",
        (0x30 | 0x60, true, false, false) => "zoomReset",
        (0x7A, false, false, false) => "fullscreen",
        (0x7B, false, false, false) | (0x49, true, true, false) => "devtools",
        _ => return None,
    };
    Some((a, true))
}

// ------------------------------------------------------------ remembered permissions

static PERMS: Mutex<Option<HashMap<String, bool>>> = Mutex::new(None);

fn perms_file(app: &AppHandle) -> PathBuf {
    root(app).join("permissions.json")
}
fn perm_key(origin: &str, kind: &str) -> String {
    format!("{origin}|{kind}")
}
/// What was answered "remember" for this site and kind, if anything.
pub fn perm_get(app: &AppHandle, origin: &str, kind: &str) -> Option<bool> {
    let mut g = PERMS.lock().unwrap_or_else(|e| e.into_inner());
    let m = g.get_or_insert_with(|| std::fs::read(perms_file(app)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default());
    m.get(&perm_key(origin, kind)).copied()
}
pub fn perm_set(app: &AppHandle, origin: &str, kind: &str, allow: Option<bool>) {
    let mut g = PERMS.lock().unwrap_or_else(|e| e.into_inner());
    let m = g.get_or_insert_with(|| std::fs::read(perms_file(app)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default());
    match allow {
        Some(a) => {
            m.insert(perm_key(origin, kind), a);
        }
        // no kind: everything the site was answered
        None if kind.is_empty() => m.retain(|k, _| !k.starts_with(&perm_key(origin, ""))),
        None => {
            m.remove(&perm_key(origin, kind));
        }
    }
    if let Ok(b) = serde_json::to_vec_pretty(&*m) {
        if let Err(e) = write_atomic(&perms_file(app), &b) {
            crate::elog!("browser: permissions not saved: {e}");
        }
    }
}

/// The origin of an address (`https://site.com:8080`), as permissions are kept by.
pub fn origin_of(url: &str) -> String {
    let Some(i) = url.find("://") else { return url.to_string() };
    let rest = &url[i + 3..];
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    format!("{}{}", &url[..i + 3], &rest[..end]).to_ascii_lowercase()
}

// ------------------------------------------------------------ what the page is told

/// One tab, as the page draws it (`browser://tab`).
#[derive(Serialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TabInfo {
    pub id: u32,
    pub url: String,
    pub title: String,
    pub favicon: String,
    pub loading: bool,
    pub can_back: bool,
    pub can_forward: bool,
    pub audible: bool,
    pub muted: bool,
    pub zoom: f64,
    /// "secure", "insecure" (http), "file", "warned" (a certificate error let through) or "" (none yet)
    pub secure: String,
    pub private: bool,
    /// a site's element is full screen
    pub fullscreen: bool,
    /// made by a page (window.open), so the page adds it after its opener
    pub opener: Option<u32>,
    /// the page was given the camera or the microphone
    pub media: bool,
    /// asleep while out of sight
    pub asleep: bool,
    /// requests the blocker cut on this page
    pub blocked: u32,
}

/// One download (`browser://download`).
#[derive(Serialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DownloadInfo {
    pub id: u32,
    pub url: String,
    pub path: String,
    pub name: String,
    pub received: i64,
    pub total: i64,
    /// "running", "paused", "done", "cancelled" or "failed"
    pub state: String,
    pub reason: String,
    pub private: bool,
}

#[derive(Deserialize)]
pub struct Bounds {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

// ------------------------------------------------------------ commands

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

#[tauri::command]
pub fn browser_resolve(input: String, engine: String) -> String {
    resolve(&input, &engine)
}

#[tauri::command]
pub fn browser_session_load(app: AppHandle) -> String {
    std::fs::read_to_string(root(&app).join("session.json")).unwrap_or_default()
}

#[tauri::command]
pub fn browser_session_save(app: AppHandle, json: String) -> Result<(), String> {
    serde_json::from_str::<serde_json::Value>(&json).map_err(err)?;
    write_atomic(&root(&app).join("session.json"), json.as_bytes()).map_err(err)
}

#[tauri::command]
pub fn browser_permission_forget(app: AppHandle, url: String, kind: String) {
    perm_set(&app, &origin_of(&url), &kind, None);
}

/// One remembered answer, for the settings page.
#[derive(Serialize, Debug, PartialEq)]
pub struct PermEntry {
    pub origin: String,
    pub kind: String,
    pub allow: bool,
}

/// Everything answered "remember", by site.
#[tauri::command]
pub fn browser_permissions_list(app: AppHandle) -> Vec<PermEntry> {
    let mut g = PERMS.lock().unwrap_or_else(|e| e.into_inner());
    let m = g.get_or_insert_with(|| std::fs::read(perms_file(&app)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default());
    perm_entries(m)
}

fn perm_entries(m: &HashMap<String, bool>) -> Vec<PermEntry> {
    let mut out: Vec<PermEntry> = m
        .iter()
        .filter_map(|(k, &allow)| k.rsplit_once('|').map(|(o, kind)| PermEntry { origin: o.to_string(), kind: kind.to_string(), allow }))
        .collect();
    out.sort_by(|a, b| a.origin.cmp(&b.origin).then(a.kind.cmp(&b.kind)));
    out
}

#[cfg(not(windows))]
pub mod cmd {
    use super::*;
    const NO: &str = "The browser works on Windows only";
    #[tauri::command]
    pub async fn browser_new_tab(_url: Option<String>, _private: bool) -> Result<u32, String> {
        Err(NO.into())
    }
    macro_rules! none {
        ($($name:ident($($a:ident: $t:ty),*);)*) => {$(
            #[tauri::command]
            pub fn $name($($a: $t),*) -> Result<(), String> { $(let _ = $a;)* Err(NO.into()) }
        )*};
    }
    none! {
        browser_close_tab(id: u32);
        browser_show(id: Option<u32>);
        browser_bounds(bounds: Bounds);
        browser_navigate(id: u32, url: String);
        browser_back(id: u32);
        browser_forward(id: u32);
        browser_reload(id: u32, hard: bool);
        browser_stop(id: u32);
        browser_zoom(id: u32, factor: f64);
        browser_mute(id: u32, on: bool);
        browser_find(id: u32, text: String, case: bool, step: i32);
        browser_print(id: u32);
        browser_devtools(id: u32);
        browser_focus(id: u32);
        browser_fullscreen(on: bool);
        browser_permission(req: u32, allow: bool, remember: bool);
        browser_cert(id: u32, proceed: bool);
        browser_download(id: u32, act: String);
        browser_options(passwords: bool, autofill: bool, dir: String, ask: bool);
        browser_clear_site(id: u32);
        browser_sleep(id: u32);
        browser_nav_go(id: u32, entry: i64);
    }
    #[tauri::command]
    pub async fn browser_clear_data(_kinds: Vec<String>, _since: i64) -> Result<(), String> {
        Err(NO.into())
    }
    #[tauri::command]
    pub async fn browser_nav_history(_id: u32) -> Result<serde_json::Value, String> {
        Err(NO.into())
    }
    #[tauri::command]
    pub async fn browser_capture(_id: u32) -> Result<String, String> {
        Err(NO.into())
    }
    #[tauri::command]
    pub async fn browser_pdf(_id: u32, _path: String) -> Result<(), String> {
        Err(NO.into())
    }
    pub fn parent_moved(_app: &AppHandle) {}
    pub fn shutdown() {}
}
pub use cmd::{parent_moved, shutdown};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn typed_text_becomes_an_address_or_a_search() {
        let g = "https://www.google.com/search?q=%s";
        assert_eq!(resolve("youtube.com", g), "https://youtube.com");
        assert_eq!(resolve("  github.com/user/repo?tab=1 ", g), "https://github.com/user/repo?tab=1");
        assert_eq!(resolve("http://example.org", g), "http://example.org");
        assert_eq!(resolve("localhost:3000", g), "http://localhost:3000");
        assert_eq!(resolve("192.168.0.1", g), "http://192.168.0.1");
        assert_eq!(resolve("youtube", g), "https://www.google.com/search?q=youtube");
        assert_eq!(resolve("как сделать монтаж", g), "https://www.google.com/search?q=%D0%BA%D0%B0%D0%BA+%D1%81%D0%B4%D0%B5%D0%BB%D0%B0%D1%82%D1%8C+%D0%BC%D0%BE%D0%BD%D1%82%D0%B0%D0%B6");
        assert_eq!(resolve("what is 2+2", g), "https://www.google.com/search?q=what+is+2%2B2");
        assert_eq!(resolve("node.js tutorial", g), "https://www.google.com/search?q=node.js+tutorial");
        assert_eq!(resolve("C:\\Docs\\my page.html", g), "file:///C:/Docs/my%20page.html");
        assert_eq!(resolve("\\\\server\\share\\a.pdf", g), "file://server/share/a.pdf");
        assert_eq!(resolve("cats", "https://duckduckgo.com/?q=%s"), "https://duckduckgo.com/?q=cats");
        // a template that is not an address falls back to Google
        assert_eq!(resolve("cats", "javascript:%s"), "https://www.google.com/search?q=cats");
        assert_eq!(resolve("v1.2", g), "https://www.google.com/search?q=v1.2");
        assert_eq!(resolve("", g), "");
    }

    #[test]
    fn the_apps_own_hosts_are_refused() {
        assert!(is_internal("http://asset.localhost/C:/Windows/win.ini"));
        assert!(is_internal("https://ASSET.localhost/x"));
        assert!(is_internal("http://ipc.localhost/plugin%3Aevent%7Clisten"));
        assert!(is_internal("http://tauri.localhost/"));
        assert!(is_internal("http://tauri.localhost:80/index.html"));
        assert!(is_internal("http://user@asset.localhost./x"));
        assert!(!is_internal("https://asset.localhost.evil.com/"));
        assert!(!is_internal("https://example.com/asset.localhost"));
        assert!(!is_internal("http://localhost:1420/"));
        assert!(!is_internal("file:///C:/a.html"));
    }

    #[test]
    fn a_download_never_takes_another_files_place() {
        let dir = std::env::temp_dir().join(format!("nv-browser-dl-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let none = HashSet::new();
        assert_eq!(unique_path(&dir, "video.mp4", &none), dir.join("video.mp4"));
        std::fs::write(dir.join("video.mp4"), b"1").unwrap();
        assert_eq!(unique_path(&dir, "video.mp4", &none), dir.join("video (2).mp4"));
        let taken: HashSet<PathBuf> = [dir.join("video (2).mp4")].into();
        assert_eq!(unique_path(&dir, "video.mp4", &taken), dir.join("video (3).mp4"));
        assert_eq!(unique_path(&dir, "a/b:c?.txt", &none), dir.join("a_b_c_.txt"));
        assert_eq!(unique_path(&dir, "..", &none), dir.join("download"));
        assert_eq!(unique_path(&dir, ".bashrc", &none), dir.join(".bashrc"));
        std::fs::write(dir.join("README"), b"1").unwrap();
        assert_eq!(unique_path(&dir, "README", &none), dir.join("README (2)"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_file_is_written_whole_or_not_at_all() {
        let dir = std::env::temp_dir().join(format!("nv-browser-at-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let f = dir.join("session.json");
        write_atomic(&f, b"{\"a\":1}").unwrap();
        write_atomic(&f, b"{\"a\":2}").unwrap();
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "{\"a\":2}");
        let left: Vec<_> = std::fs::read_dir(&dir).unwrap().flatten().map(|e| e.file_name()).collect();
        assert_eq!(left.len(), 1, "no temporary file left: {left:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn keys_in_a_page_reach_the_browser() {
        assert_eq!(key_action(0x54, true, false, false), Some(("newTab", true)));
        assert_eq!(key_action(0x54, true, true, false), Some(("reopen", true)));
        assert_eq!(key_action(0x33, true, false, false), Some(("tab3", true)));
        assert_eq!(key_action(0x39, true, false, false), Some(("lastTab", true)));
        assert_eq!(key_action(0x74, false, false, false), Some(("reload", true)));
        assert_eq!(key_action(0x74, true, false, false), Some(("hardReload", true)));
        assert_eq!(key_action(0x25, false, false, true), Some(("back", true)));
        assert_eq!(key_action(0x1B, false, false, false), Some(("escape", false)));
        assert_eq!(key_action(0xBB, true, true, false), Some(("zoomIn", true)));
        assert_eq!(key_action(0x49, true, true, false), Some(("devtools", true)));
        assert_eq!(key_action(0x4F, true, true, false), Some(("bookmarks", true)));
        assert_eq!(key_action(0x48, true, false, false), Some(("history", true)));
        // typing stays with the page
        assert_eq!(key_action(0x54, false, false, false), None);
        assert_eq!(key_action(0x43, true, false, false), None);
        assert_eq!(key_action(0x56, true, false, false), None);
    }

    #[test]
    fn remembered_answers_are_listed_by_site() {
        let m: HashMap<String, bool> = [("https://b.com|camera".into(), true), ("https://a.com|mic".into(), false), ("https://a.com|camera".into(), true)].into();
        let l = perm_entries(&m);
        assert_eq!(
            l.iter().map(|e| (e.origin.as_str(), e.kind.as_str(), e.allow)).collect::<Vec<_>>(),
            vec![("https://a.com", "camera", true), ("https://a.com", "mic", false), ("https://b.com", "camera", true)]
        );
    }

    #[test]
    fn permissions_are_kept_by_origin() {
        assert_eq!(origin_of("https://Meet.Google.com/abc-def?x=1"), "https://meet.google.com");
        assert_eq!(origin_of("http://localhost:8080/"), "http://localhost:8080");
    }
}
