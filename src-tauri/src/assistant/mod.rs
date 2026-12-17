//! The Assistant: one AI with tools for the whole app, the browser and (later) the computer. The talk with the model
//! and the tools live on the page (src/assistant/); this keeps its folder (`assistant\` beside the program, like
//! `browser\`), its talks on disk (one JSON file each in `assistant\chats\`, written whole or not at all) and the
//! choice of a browser tab that is already on a site.

pub mod fs;
pub mod hands;
pub mod models;
pub mod overlay;
pub mod rules;
pub mod shell;
pub mod whisper;
pub mod watch;
pub mod win;

use crate::browser::adblock::same_site;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use tauri::AppHandle;
#[cfg(windows)]
use tauri::Manager;

type Result<T> = std::result::Result<T, String>;

static ROOT: OnceLock<PathBuf> = OnceLock::new();

/// `assistant\` beside the program, or in the app's data folder where the program's folder cannot be written to
/// (never the user's profile caches: models and talks stay where the program is).
pub fn root(app: &AppHandle) -> PathBuf {
    ROOT.get_or_init(|| {
        let beside = std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.join("assistant")));
        if let Some(d) = beside.filter(|d| crate::browser::writable(d)) {
            return d;
        }
        #[cfg(windows)]
        if let Ok(d) = app.path().app_local_data_dir() {
            return d.join("assistant");
        }
        let _ = app;
        std::env::temp_dir().join("nekormedia-assistant")
    })
    .clone()
}

/// A step the Assistant took on the computer, for the app's log (Help → Error log).
pub fn did(what: &str) {
    crate::applog::write("info", "assistant", what);
}

fn chats_dir(app: &AppHandle) -> PathBuf {
    root(app).join("chats")
}

// ------------------------------------------------------------ talks

/// A talk's id names its file, so only plain letters, digits, `-` and `_` (no way out of the folder).
pub fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn chat_path(dir: &Path, id: &str) -> Result<PathBuf> {
    if !valid_id(id) {
        return Err(format!("bad talk id: {id}"));
    }
    Ok(dir.join(format!("{id}.json")))
}

/// What the list of talks shows, without loading every message into the page.
#[derive(Serialize, Debug, PartialEq)]
pub struct ChatInfo {
    pub id: String,
    pub title: String,
    pub updated: f64,
    /// the person's own words in it, for the search box (cut)
    pub text: String,
}

const SEARCH_CHARS: usize = 4000;

fn info_of(id: &str, v: &Value) -> ChatInfo {
    let mut text = String::new();
    if let Some(list) = v.get("messages").and_then(|m| m.as_array()) {
        for m in list.iter().filter(|m| m.get("role").and_then(|r| r.as_str()) == Some("user")) {
            if let Some(t) = m.get("text").and_then(|t| t.as_str()) {
                text.push_str(t);
                text.push('\n');
            }
            if text.chars().count() > SEARCH_CHARS {
                text = text.chars().take(SEARCH_CHARS).collect();
                break;
            }
        }
    }
    ChatInfo {
        id: id.to_string(),
        title: v.get("title").and_then(|t| t.as_str()).unwrap_or("").to_string(),
        updated: v.get("updated").and_then(|t| t.as_f64()).unwrap_or(0.0),
        text,
    }
}

/// Every talk in `dir`, the newest first; a file that does not read is skipped.
pub fn list_in(dir: &Path) -> Vec<ChatInfo> {
    let Ok(rd) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut out: Vec<ChatInfo> = rd
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            let id = p.file_name()?.to_str()?.strip_suffix(".json")?.to_string();
            if !valid_id(&id) {
                return None;
            }
            let v: Value = serde_json::from_slice(&std::fs::read(&p).ok()?).ok()?;
            Some(info_of(&id, &v))
        })
        .collect();
    out.sort_by(|a, b| b.updated.partial_cmp(&a.updated).unwrap_or(std::cmp::Ordering::Equal));
    out
}

pub fn load_in(dir: &Path, id: &str) -> Result<Value> {
    let p = chat_path(dir, id)?;
    let bytes = std::fs::read(&p).map_err(|e| format!("{}: {e}", p.display()))?;
    serde_json::from_slice(&bytes).map_err(|e| format!("{}: {e}", p.display()))
}

pub fn save_in(dir: &Path, id: &str, chat: &Value) -> Result<()> {
    let p = chat_path(dir, id)?;
    let bytes = serde_json::to_vec(chat).map_err(|e| e.to_string())?;
    crate::browser::write_atomic(&p, &bytes).map_err(|e| format!("{}: {e}", p.display()))
}

pub fn delete_in(dir: &Path, id: &str) -> Result<()> {
    let p = chat_path(dir, id)?;
    match std::fs::remove_file(&p) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(format!("{}: {e}", p.display())),
        _ => Ok(()),
    }
}

#[tauri::command]
pub fn assistant_chats(app: AppHandle) -> Vec<ChatInfo> {
    list_in(&chats_dir(&app))
}

#[tauri::command]
pub fn assistant_chat_load(app: AppHandle, id: String) -> Result<Value> {
    load_in(&chats_dir(&app), &id)
}

#[tauri::command]
pub fn assistant_chat_save(app: AppHandle, id: String, chat: Value) -> Result<()> {
    save_in(&chats_dir(&app), &id, &chat).inspect_err(|e| crate::elog!("assistant: saving a talk: {e}"))
}

/// Deletes one of the assistant's own talk files (its own data, not the person's files).
#[tauri::command]
pub fn assistant_chat_delete(app: AppHandle, id: String) -> Result<()> {
    delete_in(&chats_dir(&app), &id)
}

// ------------------------------------------------------------ a tab already on the site

/// A browser tab, as the page sends it: the shown one first, then the others from the one seen last.
#[derive(Deserialize, Debug, Clone)]
pub struct TabRef {
    pub id: u32,
    pub url: String,
    #[serde(default)]
    pub private: bool,
}

/// The tab to use and whether it has to go to the address (it is already there, or the address is only the site).
#[derive(Serialize, Debug, PartialEq)]
pub struct Pick {
    pub id: u32,
    pub navigate: bool,
}

/// Sites known under two names: a `youtu.be` link is YouTube.
fn alias(url: &str) -> String {
    const SAME: [(&str, &str); 3] = [("youtu.be", "youtube.com"), ("x.com", "twitter.com"), ("vk.ru", "vk.com")];
    let site = crate::browser::adblock::site_of(url);
    for (a, b) in SAME {
        if site == a || site.ends_with(&format!(".{a}")) {
            return format!("https://{b}/");
        }
    }
    url.to_string()
}

/// The part of an address after its host (`/watch?v=1`), without a trailing `/` alone.
fn rest_of(url: &str) -> &str {
    let Some((_, after)) = url.split_once("://") else { return url };
    match after.find(['/', '?', '#']) {
        Some(i) => {
            let r = &after[i..];
            if r == "/" {
                ""
            } else {
                r
            }
        }
        None => "",
    }
}

fn same_address(a: &str, b: &str) -> bool {
    let n = |u: &str| {
        let u = u.trim().trim_end_matches('/').to_ascii_lowercase();
        let u = u.replacen("://www.", "://", 1);
        u.replacen("http://", "https://", 1)
    };
    n(a) == n(b)
}

/// The tab of `url`'s site to use, so asking to find something on a site that is open searches there and does not
/// open the site a second time. A private tab only when `private_ok` (the assistant was asked from one).
pub fn pick_tab(tabs: &[TabRef], url: &str, private_ok: bool) -> Option<Pick> {
    let target = alias(url);
    let x = tabs.iter().find(|t| (private_ok || !t.private) && same_site(&alias(&t.url), &target))?;
    // the site's address alone ("open YouTube"): the tab as it is; the same page: no reload either
    let navigate = !(rest_of(url).is_empty() || same_address(&x.url, url));
    Some(Pick { id: x.id, navigate })
}

#[tauri::command]
pub fn assistant_pick_tab(tabs: Vec<TabRef>, url: String, private_ok: bool) -> Option<Pick> {
    pick_tab(&tabs, &url, private_ok)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn tab(id: u32, url: &str) -> TabRef {
        TabRef { id, url: url.into(), private: false }
    }

    #[test]
    fn an_open_tab_of_the_site_is_used() {
        let tabs = [tab(1, "https://mail.google.com/"), tab(2, "https://www.youtube.com/watch?v=abc"), tab(3, "https://m.youtube.com/")];
        // a search on the site goes in the first YouTube tab (the shown one or the one seen last)
        assert_eq!(pick_tab(&tabs, "https://www.youtube.com/results?search_query=cat", false), Some(Pick { id: 2, navigate: true }));
        // the site alone: shown as it is, not reloaded
        assert_eq!(pick_tab(&tabs, "https://youtube.com", false), Some(Pick { id: 2, navigate: false }));
        assert_eq!(pick_tab(&tabs, "https://youtu.be/xyz", false), Some(Pick { id: 2, navigate: true }));
        // the same page: no reload
        assert_eq!(pick_tab(&tabs, "http://youtube.com/watch?v=abc/", false), Some(Pick { id: 2, navigate: false }));
        // no tab of that site
        assert_eq!(pick_tab(&tabs, "https://vimeo.com/123", false), None);
        assert_eq!(pick_tab(&tabs, "about:blank", false), None);
    }

    #[test]
    fn private_tabs_only_from_a_private_tab() {
        let tabs = [TabRef { id: 7, url: "https://www.youtube.com/".into(), private: true }, tab(8, "https://youtube.com/feed")];
        assert_eq!(pick_tab(&tabs, "https://youtube.com/results?q=1", false).map(|p| p.id), Some(8));
        assert_eq!(pick_tab(&tabs, "https://youtube.com/results?q=1", true).map(|p| p.id), Some(7));
        assert_eq!(pick_tab(&tabs[..1], "https://youtube.com/", false), None);
    }

    #[test]
    fn talk_ids_cannot_leave_the_folder() {
        assert!(valid_id("c-1a2b_3"));
        for bad in ["", "../x", "a/b", "a\\b", "a.json", "кот", &"x".repeat(65)] {
            assert!(!valid_id(bad), "{bad}");
        }
    }

    #[test]
    fn talks_are_kept_on_disk() {
        let dir = std::env::temp_dir().join(format!("nekor-assistant-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        assert!(list_in(&dir).is_empty());
        let a = json!({ "title": "Котики", "updated": 10.0, "messages": [{ "role": "user", "text": "найди котика" }, { "role": "assistant", "text": "нашёл" }] });
        let b = json!({ "title": "Вкладки", "updated": 20.0, "messages": [] });
        save_in(&dir, "a", &a).unwrap();
        save_in(&dir, "b", &b).unwrap();
        std::fs::write(dir.join("broken.json"), b"{not json").unwrap();
        assert!(save_in(&dir, "../c", &a).is_err());
        let l = list_in(&dir);
        assert_eq!(l.iter().map(|x| x.id.as_str()).collect::<Vec<_>>(), ["b", "a"]);
        assert_eq!(l[1].text, "найди котика\n");
        assert_eq!(load_in(&dir, "a").unwrap(), a);
        // no temporary files left beside them
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 3);
        delete_in(&dir, "a").unwrap();
        delete_in(&dir, "a").unwrap();
        assert!(load_in(&dir, "a").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
