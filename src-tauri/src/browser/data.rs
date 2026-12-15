//! What the browser remembers on disk, apart from WebView2's own profile: the history (`history.json`), the
//! bookmarks (`bookmarks.json`, a tree the page edits and sends back whole), bookmarks brought in from Chrome, Edge,
//! Yandex Browser or an HTML file, and the HTML file they are written out to.

use super::{root, write_atomic};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::AppHandle;

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}
fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

// ------------------------------------------------------------ history

/// One visit to a page.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Visit {
    pub url: String,
    pub title: String,
    /// when, in ms since 1970
    pub at: i64,
}

/// Kept no longer than this, and no more than `MAX_VISITS`.
pub const KEEP_MS: i64 = 90 * 24 * 3600 * 1000;
pub const MAX_VISITS: usize = 100_000;
/// The same page again within this time is the same visit (a reload, a title that came late).
const SAME_VISIT_MS: i64 = 30 * 60 * 1000;

/// Adds a visit (oldest first in `list`), or updates the last one to the same page; old and surplus visits go.
pub fn add_visit(list: &mut Vec<Visit>, url: &str, title: &str, now: i64) {
    if let Some(v) = list.iter_mut().rev().take(50).find(|v| v.url == url && now - v.at < SAME_VISIT_MS) {
        if !title.is_empty() {
            v.title = title.to_string();
        }
        v.at = now;
    } else {
        list.push(Visit { url: url.to_string(), title: title.to_string(), at: now });
    }
    // the list stays in time order: an updated visit moves to the end
    list.sort_by_key(|v| v.at);
    let cut = list.iter().position(|v| now - v.at <= KEEP_MS).unwrap_or(list.len());
    let over = list.len().saturating_sub(cut).saturating_sub(MAX_VISITS);
    list.drain(..cut + over);
}

/// Pages worth remembering: not the browser's own, not `about:`, `data:` or `blob:` addresses.
pub fn worth_keeping(url: &str) -> bool {
    let l = url.to_ascii_lowercase();
    (l.starts_with("http://") || l.starts_with("https://") || l.starts_with("file:")) && !super::is_internal(url)
}

/// Visits that match every word of `query` in the address or title, newest first, older than `before` (0: any).
pub fn search(list: &[Visit], query: &str, before: i64, limit: usize) -> Vec<Visit> {
    let words: Vec<String> = query.split_whitespace().map(|w| w.to_lowercase()).collect();
    list.iter()
        .rev()
        .filter(|v| before <= 0 || v.at < before)
        .filter(|v| {
            let hay = format!("{} {}", v.url.to_lowercase(), v.title.to_lowercase());
            words.iter().all(|w| hay.contains(w.as_str()))
        })
        .take(limit)
        .cloned()
        .collect()
}

/// A page offered while typing in the address bar.
#[derive(Serialize, Clone, Debug)]
pub struct Suggestion {
    pub url: String,
    pub title: String,
    pub visits: u32,
}

/// The pages that best match what is typed: a site's name typed from its start first, then the most visited and
/// the latest; each page once.
pub fn suggest(list: &[Visit], typed: &str, limit: usize) -> Vec<Suggestion> {
    let q = typed.trim().to_lowercase();
    if q.is_empty() {
        return vec![];
    }
    let mut by_url: HashMap<&str, (u32, i64, &str)> = HashMap::new();
    for v in list {
        let e = by_url.entry(v.url.as_str()).or_insert((0, 0, ""));
        e.0 += 1;
        if v.at >= e.1 {
            e.1 = v.at;
            if !v.title.is_empty() {
                e.2 = v.title.as_str();
            }
        }
    }
    let mut out: Vec<(u32, u32, i64, Suggestion)> = by_url
        .into_iter()
        .filter_map(|(url, (n, at, title))| {
            let lower = url.to_lowercase();
            let bare = strip_scheme(&lower);
            let score = if bare.starts_with(&q) || bare.starts_with(&format!("www.{q}")) {
                3
            } else if lower.contains(&q) {
                2
            } else if title.to_lowercase().contains(&q) {
                1
            } else {
                return None;
            };
            Some((score, n, at, Suggestion { url: url.to_string(), title: title.to_string(), visits: n }))
        })
        .collect();
    out.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.cmp(&a.1)).then(b.2.cmp(&a.2)));
    out.into_iter().take(limit).map(|x| x.3).collect()
}

fn strip_scheme(u: &str) -> &str {
    u.split_once("://").map(|(_, r)| r).unwrap_or(u)
}

/// The most visited sites, one page each (its most visited), for the new-tab page.
pub fn top_sites(list: &[Visit], limit: usize) -> Vec<Suggestion> {
    let mut by_url: HashMap<&str, (u32, &str)> = HashMap::new();
    for v in list {
        if !v.url.to_ascii_lowercase().starts_with("http") {
            continue;
        }
        let e = by_url.entry(v.url.as_str()).or_insert((0, ""));
        e.0 += 1;
        if !v.title.is_empty() {
            e.1 = v.title.as_str();
        }
    }
    let mut pages: Vec<(&str, u32, &str)> = by_url.into_iter().map(|(u, (n, t))| (u, n, t)).collect();
    pages.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(b.0)));
    let mut hosts: HashMap<String, u32> = HashMap::new();
    for (u, n, _) in &pages {
        *hosts.entry(site(u)).or_default() += n;
    }
    let mut seen = std::collections::HashSet::new();
    let mut out: Vec<(u32, Suggestion)> = vec![];
    for (u, n, t) in pages {
        let s = site(u);
        if seen.insert(s.clone()) {
            out.push((hosts[&s], Suggestion { url: u.to_string(), title: t.to_string(), visits: n }));
        }
    }
    out.sort_by_key(|x| std::cmp::Reverse(x.0));
    out.into_iter().take(limit).map(|x| x.1).collect()
}
fn site(url: &str) -> String {
    let rest = strip_scheme(url);
    let host = rest.split(['/', '?', '#']).next().unwrap_or(rest).to_ascii_lowercase();
    host.strip_prefix("www.").map(str::to_string).unwrap_or(host)
}

static HISTORY: Mutex<Option<Vec<Visit>>> = Mutex::new(None);
static WRITE_SOON: AtomicBool = AtomicBool::new(false);

fn history_file(app: &AppHandle) -> PathBuf {
    root(app).join("history.json")
}
fn with_history<T>(app: &AppHandle, f: impl FnOnce(&mut Vec<Visit>) -> T) -> T {
    let mut g = HISTORY.lock().unwrap_or_else(|e| e.into_inner());
    let list = g.get_or_insert_with(|| std::fs::read(history_file(app)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default());
    f(list)
}
/// The file is written a few seconds after a change, once for many visits.
fn save_soon(app: &AppHandle) {
    if WRITE_SOON.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(3));
        save_history(&app);
    });
}
/// Writes the history now if it changed (also when the program closes).
pub fn save_history(app: &AppHandle) {
    if !WRITE_SOON.swap(false, Ordering::SeqCst) {
        return;
    }
    let bytes = with_history(app, |l| serde_json::to_vec(l).unwrap_or_default());
    if let Err(e) = write_atomic(&history_file(app), &bytes) {
        crate::elog!("browser: history not saved: {e}");
    }
}

#[tauri::command]
pub fn browser_history_add(app: AppHandle, url: String, title: String) {
    if !worth_keeping(&url) {
        return;
    }
    with_history(&app, |l| add_visit(l, &url, &title, now_ms()));
    save_soon(&app);
}
#[tauri::command]
pub fn browser_history_list(app: AppHandle, query: String, before: i64, limit: usize) -> Vec<Visit> {
    with_history(&app, |l| search(l, &query, before, limit.min(2000)))
}
#[tauri::command]
pub fn browser_history_suggest(app: AppHandle, typed: String, limit: usize) -> Vec<Suggestion> {
    with_history(&app, |l| suggest(l, &typed, limit.min(20)))
}
#[tauri::command]
pub fn browser_top_sites(app: AppHandle, limit: usize) -> Vec<Suggestion> {
    with_history(&app, |l| top_sites(l, limit.min(24)))
}
/// Removes the visits given by their address and time.
#[tauri::command]
pub fn browser_history_delete(app: AppHandle, visits: Vec<(String, i64)>) {
    with_history(&app, |l| l.retain(|v| !visits.iter().any(|(u, at)| *u == v.url && *at == v.at)));
    save_soon(&app);
}
/// Removes the visits between two times (ms; `to` 0: until now).
#[tauri::command]
pub fn browser_history_clear(app: AppHandle, from: i64, to: i64) {
    let to = if to <= 0 { i64::MAX } else { to };
    with_history(&app, |l| l.retain(|v| v.at < from || v.at > to));
    save_soon(&app);
}

// ------------------------------------------------------------ bookmarks

/// A bookmark (with `url`) or a folder (with `children`).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
pub struct Node {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<Node>>,
}
fn folder(title: &str, children: Vec<Node>) -> Node {
    Node { title: title.into(), children: Some(children), ..Default::default() }
}

/// Chrome's, Edge's and Yandex Browser's `Bookmarks` file: their bar and the rest, as two folders.
pub fn from_chromium(json: &str) -> Result<Vec<Node>, String> {
    #[derive(Deserialize)]
    struct C {
        #[serde(default)]
        name: String,
        #[serde(default, rename = "type")]
        kind: String,
        #[serde(default)]
        url: Option<String>,
        #[serde(default)]
        children: Vec<C>,
    }
    fn conv(c: C) -> Option<Node> {
        if c.kind == "url" {
            let url = c.url?;
            return Some(Node { title: c.name, url: Some(url), ..Default::default() });
        }
        Some(folder(&c.name, c.children.into_iter().filter_map(conv).collect()))
    }
    let v: serde_json::Value = serde_json::from_str(json).map_err(err)?;
    let roots = v.get("roots").and_then(|r| r.as_object()).ok_or("not a bookmarks file")?;
    let mut out = vec![];
    for key in ["bookmark_bar", "other", "synced"] {
        if let Some(r) = roots.get(key) {
            if let Ok(c) = serde_json::from_value::<C>(r.clone()) {
                if let Some(n) = conv(c) {
                    if n.children.as_ref().is_some_and(|c| !c.is_empty()) {
                        out.push(n);
                    }
                }
            }
        }
    }
    Ok(out)
}

/// A bookmarks HTML file (the "Netscape" format every browser writes out).
pub fn from_html(html: &str) -> Vec<Node> {
    let mut stack: Vec<Node> = vec![folder("", vec![])];
    let mut pending: Option<String> = None;
    let lower = html.to_ascii_lowercase();
    let mut i = 0;
    while let Some(off) = lower[i..].find('<') {
        let at = i + off;
        let Some(end) = lower[at..].find('>').map(|e| at + e) else { break };
        let tag = &lower[at + 1..end];
        let name = tag.split(|c: char| c.is_whitespace()).next().unwrap_or("");
        match name {
            "h3" => {
                let close = lower[end..].find("</h3").map(|c| end + c).unwrap_or(end + 1);
                pending = Some(unescape(html[end + 1..close.max(end + 1)].trim()));
                i = close.max(end + 1);
                continue;
            }
            "dl" => {
                let n = folder(&pending.take().unwrap_or_default(), vec![]);
                stack.push(n);
            }
            "/dl" => {
                if stack.len() > 1 {
                    let n = stack.pop().unwrap_or_default();
                    if let Some(c) = stack.last_mut().and_then(|p| p.children.as_mut()) {
                        c.push(n);
                    }
                }
            }
            "a" => {
                let href = attr(&html[at + 1..end], "href");
                let close = lower[end..].find("</a").map(|c| end + c).unwrap_or(end + 1);
                let title = unescape(html[end + 1..close.max(end + 1)].trim());
                if let Some(url) = href.filter(|u| !u.to_ascii_lowercase().starts_with("javascript:")) {
                    if let Some(c) = stack.last_mut().and_then(|p| p.children.as_mut()) {
                        c.push(Node { title, url: Some(url), ..Default::default() });
                    }
                }
                i = close.max(end + 1);
                continue;
            }
            _ => {}
        }
        i = end + 1;
    }
    // folders left open by a broken file still count
    while stack.len() > 1 {
        let n = stack.pop().unwrap_or_default();
        if let Some(c) = stack.last_mut().and_then(|p| p.children.as_mut()) {
            c.push(n);
        }
    }
    let top = stack.pop().and_then(|n| n.children).unwrap_or_default();
    // the file's own outer list has no name: its contents are what was brought in
    if top.len() == 1 && top[0].title.is_empty() && top[0].url.is_none() {
        return top.into_iter().next().and_then(|n| n.children).unwrap_or_default();
    }
    top
}

fn attr(tag: &str, name: &str) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
    let mut from = 0;
    while let Some(p) = lower[from..].find(name).map(|p| from + p) {
        let before_ok = p == 0 || lower.as_bytes()[p - 1].is_ascii_whitespace();
        let rest = lower[p + name.len()..].trim_start();
        if before_ok && rest.starts_with('=') {
            let start = tag.len() - rest.len() + 1;
            let v = tag[start..].trim_start();
            let (q, body) = match v.chars().next() {
                Some(c @ ('"' | '\'')) => (Some(c), &v[1..]),
                _ => (None, v),
            };
            let end = match q {
                Some(c) => body.find(c).unwrap_or(body.len()),
                None => body.find(char::is_whitespace).unwrap_or(body.len()),
            };
            return Some(unescape(&body[..end]));
        }
        from = p + name.len();
    }
    None
}

fn unescape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(p) = rest.find('&') {
        out.push_str(&rest[..p]);
        let tail = &rest[p..];
        let Some(semi) = tail.char_indices().take_while(|(i, _)| *i < 10).find(|(_, c)| *c == ';').map(|(i, _)| i) else {
            out.push('&');
            rest = &tail[1..];
            continue;
        };
        let ent = &tail[1..semi];
        let ch = match ent {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            "nbsp" => Some(' '),
            _ if ent.starts_with("#x") || ent.starts_with("#X") => u32::from_str_radix(&ent[2..], 16).ok().and_then(char::from_u32),
            _ if ent.starts_with('#') => ent[1..].parse().ok().and_then(char::from_u32),
            _ => None,
        };
        match ch {
            Some(c) => {
                out.push(c);
                rest = &tail[semi + 1..];
            }
            None => {
                out.push('&');
                rest = &tail[1..];
            }
        }
    }
    out.push_str(rest);
    out
}
fn escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

/// The bookmarks as an HTML file other browsers read in.
pub fn to_html(nodes: &[Node]) -> String {
    fn walk(out: &mut String, nodes: &[Node], depth: usize) {
        let pad = "    ".repeat(depth);
        for n in nodes {
            match (&n.url, &n.children) {
                (Some(u), _) => out.push_str(&format!("{pad}<DT><A HREF=\"{}\">{}</A>\n", escape(u), escape(&n.title))),
                (None, Some(c)) => {
                    out.push_str(&format!("{pad}<DT><H3>{}</H3>\n{pad}<DL><p>\n", escape(&n.title)));
                    walk(out, c, depth + 1);
                    out.push_str(&format!("{pad}</DL><p>\n"));
                }
                _ => {}
            }
        }
    }
    let mut out = String::from("<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<META HTTP-EQUIV=\"Content-Type\" CONTENT=\"text/html; charset=UTF-8\">\n<TITLE>Bookmarks</TITLE>\n<H1>Bookmarks</H1>\n<DL><p>\n");
    walk(&mut out, nodes, 1);
    out.push_str("</DL><p>\n");
    out
}

#[tauri::command]
pub fn browser_bookmarks_load(app: AppHandle) -> String {
    std::fs::read_to_string(root(&app).join("bookmarks.json")).unwrap_or_default()
}
#[tauri::command]
pub fn browser_bookmarks_save(app: AppHandle, json: String) -> Result<(), String> {
    serde_json::from_str::<serde_json::Value>(&json).map_err(err)?;
    write_atomic(&root(&app).join("bookmarks.json"), json.as_bytes()).map_err(err)
}

/// Another browser's bookmarks found on this computer.
#[derive(Serialize, Debug)]
pub struct Source {
    pub name: String,
    pub path: String,
}

/// Chrome, Edge and Yandex Browser profiles that have a `Bookmarks` file.
#[tauri::command]
pub fn browser_bookmarks_sources() -> Vec<Source> {
    let Some(local) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) else { return vec![] };
    let mut out = vec![];
    for (name, dir) in [("Chrome", "Google\\Chrome\\User Data"), ("Edge", "Microsoft\\Edge\\User Data"), ("Яндекс.Браузер", "Yandex\\YandexBrowser\\User Data")] {
        let base = local.join(dir);
        let Ok(rd) = std::fs::read_dir(&base) else { continue };
        let mut profiles: Vec<PathBuf> = rd.filter_map(|e| e.ok()).map(|e| e.path()).filter(|p| p.join("Bookmarks").is_file()).collect();
        profiles.sort();
        for p in profiles {
            let prof = p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
            let label = if prof == "Default" { name.to_string() } else { format!("{name} ({prof})") };
            out.push(Source { name: label, path: p.join("Bookmarks").to_string_lossy().to_string() });
        }
    }
    out
}

/// A `Bookmarks` file or a bookmarks HTML file, read in as folders and bookmarks (the page adds them).
#[tauri::command]
pub fn browser_bookmarks_import(path: String) -> Result<Vec<Node>, String> {
    let bytes = std::fs::read(Path::new(&path)).map_err(err)?;
    let text = String::from_utf8_lossy(&bytes);
    if text.trim_start().starts_with('{') {
        from_chromium(&text)
    } else {
        Ok(from_html(&text))
    }
}

#[tauri::command]
pub fn browser_bookmarks_export(path: String, nodes: Vec<Node>) -> Result<(), String> {
    write_atomic(Path::new(&path), to_html(&nodes).as_bytes()).map_err(err)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_visit_again_soon_is_the_same_visit_and_old_ones_go() {
        let mut l = vec![];
        add_visit(&mut l, "https://a.com/", "", 1_000);
        add_visit(&mut l, "https://a.com/", "A", 2_000);
        assert_eq!(l.len(), 1);
        assert_eq!(l[0].title, "A");
        add_visit(&mut l, "https://b.com/", "B", 3_000);
        add_visit(&mut l, "https://a.com/", "A", 3_000 + SAME_VISIT_MS + 1);
        assert_eq!(l.len(), 3);
        add_visit(&mut l, "https://c.com/", "C", 10_000 + KEEP_MS);
        assert_eq!(l.iter().map(|v| v.url.as_str()).collect::<Vec<_>>(), ["https://a.com/", "https://c.com/"]);
        assert!(worth_keeping("https://x.org/"));
        assert!(!worth_keeping("about:blank"));
        assert!(!worth_keeping("http://asset.localhost/C:/x"));
    }

    #[test]
    fn history_is_found_by_words_and_typed_sites_come_first() {
        let mut l = vec![];
        add_visit(&mut l, "https://www.youtube.com/watch?v=1", "Cats video", 1);
        add_visit(&mut l, "https://news.ycombinator.com/", "Hacker News", 2);
        add_visit(&mut l, "https://example.com/you", "Yours", SAME_VISIT_MS * 3);
        add_visit(&mut l, "https://news.ycombinator.com/", "Hacker News", SAME_VISIT_MS * 5);
        assert_eq!(search(&l, "cats VIDEO", 0, 10).len(), 1);
        assert_eq!(search(&l, "", SAME_VISIT_MS * 4, 10).len(), 3);
        let s = suggest(&l, "you", 5);
        assert_eq!(s[0].url, "https://www.youtube.com/watch?v=1");
        assert_eq!(s.len(), 2);
        let top = top_sites(&l, 5);
        assert_eq!(top[0].url, "https://news.ycombinator.com/");
        assert_eq!(top[0].visits, 2);
    }

    #[test]
    fn chrome_bookmarks_are_read_in() {
        let json = r#"{"checksum":"x","roots":{
            "bookmark_bar":{"name":"Bookmarks bar","type":"folder","children":[
                {"name":"GitHub","type":"url","url":"https://github.com/"},
                {"name":"Work","type":"folder","children":[{"name":"Docs","type":"url","url":"https://docs.example/"}]}]},
            "other":{"name":"Other bookmarks","type":"folder","children":[]},
            "synced":{"name":"Mobile","type":"folder","children":[{"name":"M","type":"url","url":"https://m.example/"}]}},
            "version":1}"#;
        let n = from_chromium(json).unwrap();
        assert_eq!(n.len(), 2);
        assert_eq!(n[0].title, "Bookmarks bar");
        let bar = n[0].children.as_ref().unwrap();
        assert_eq!(bar[0].url.as_deref(), Some("https://github.com/"));
        assert_eq!(bar[1].children.as_ref().unwrap()[0].title, "Docs");
        assert_eq!(n[1].title, "Mobile");
        assert!(from_chromium("{}").is_err());
    }

    #[test]
    fn bookmarks_go_out_as_html_and_come_back() {
        let tree = vec![
            Node { title: "A & B <x>".into(), url: Some("https://a.com/?q=1&r=\"2\"".into()), ..Default::default() },
            folder("Folder", vec![Node { title: "Inner".into(), url: Some("https://in.example/".into()), ..Default::default() }, folder("Empty", vec![])]),
        ];
        let html = to_html(&tree);
        assert_eq!(from_html(&html), tree);
        // the way Chrome writes them, with attributes and an unclosed <p>
        let chrome = "<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<DL><p>\n<DT><H3 ADD_DATE=\"1\" PERSONAL_TOOLBAR_FOLDER=\"true\">Bar</H3>\n<DL><p>\n<DT><A HREF='https://x.com/' ADD_DATE=\"2\" ICON=\"data:x\">X&#39;s</A>\n<DT><A HREF=\"javascript:alert(1)\">bad</A>\n</DL><p>\n</DL><p>";
        let n = from_html(chrome);
        assert_eq!(n.len(), 1);
        assert_eq!(n[0].title, "Bar");
        assert_eq!(n[0].children.as_ref().unwrap(), &vec![Node { title: "X's".into(), url: Some("https://x.com/".into()), ..Default::default() }]);
    }
}
