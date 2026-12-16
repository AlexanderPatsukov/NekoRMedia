//! The browser's ad and tracker blocker: EasyList, EasyPrivacy and RU AdList, read by Brave's engine (the `adblock`
//! crate). The lists are fetched into `browser\filters\` the first time the browser starts and once a week after;
//! without the internet the last ones fetched keep working.
//!
//! win.rs asks `blocks` about every request a page makes (and cancels it) and `page_rules` for the CSS that hides the
//! blocks left on the page; this file holds the rules, the settings and the lists on disk.

use super::*;
use ::adblock::lists::ParseOptions;
use ::adblock::request::Request;
use ::adblock::{Engine, FilterSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::Emitter;

/// One filter list: where it comes from and under what licence (shown on the settings page).
pub struct List {
    pub id: &'static str,
    pub name: &'static str,
    /// tried in turn: the list's own site first, then a mirror
    pub urls: &'static [&'static str],
    pub license: &'static str,
}

pub const LISTS: &[List] = &[
    List {
        id: "easylist",
        name: "EasyList",
        urls: &["https://easylist.to/easylist/easylist.txt", "https://ublockorigin.github.io/uAssets/thirdparties/easylist.txt"],
        license: "GPLv3 / CC BY-SA 3.0",
    },
    List {
        id: "easyprivacy",
        name: "EasyPrivacy",
        urls: &["https://easylist.to/easylist/easyprivacy.txt", "https://ublockorigin.github.io/uAssets/thirdparties/easyprivacy.txt"],
        license: "GPLv3 / CC BY-SA 3.0",
    },
    List { id: "ruadlist", name: "RU AdList", urls: &["https://easylist-downloads.adblockplus.org/advblock.txt"], license: "CC BY 3.0" },
];

/// How old a list may get before it is fetched again.
const WEEK: Duration = Duration::from_secs(7 * 24 * 3600);

/// What the person chose (`browser\adblock.json`).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub on: bool,
    /// lists switched off (every list is on unless named here)
    pub off_lists: Vec<String>,
    /// sites the blocker leaves alone (`site.com` also covers `www.site.com` and `m.site.com`)
    pub allow: Vec<String>,
}

impl Default for Settings {
    fn default() -> Self {
        Settings { on: true, off_lists: Vec::new(), allow: Vec::new() }
    }
}

impl Settings {
    pub fn list_on(&self, id: &str) -> bool {
        !self.off_lists.iter().any(|x| x == id)
    }
    /// The page's site is one the person switched the blocker off for.
    pub fn allowed(&self, page_url: &str) -> bool {
        let host = site_of(page_url);
        !host.is_empty() && self.allow.iter().any(|a| host == *a || host.ends_with(&format!(".{a}")))
    }
}

/// The site an address is on, as exceptions are kept: the host, lower case, without `www.`.
pub fn site_of(url: &str) -> String {
    let Some((scheme, rest)) = url.split_once("://") else { return String::new() };
    if !matches!(scheme.to_ascii_lowercase().as_str(), "http" | "https") {
        return String::new();
    }
    let host = host_of(rest).trim_end_matches('.').to_ascii_lowercase();
    host.strip_prefix("www.").map(str::to_string).unwrap_or(host)
}

#[derive(Default)]
struct State {
    settings: Settings,
    engine: Option<Arc<Engine>>,
    /// the lists' rules for pop-up windows (`$popup`), apart: the engine does not know that option
    popups: Option<Arc<Engine>>,
    /// rules read from each list
    rules: HashMap<String, usize>,
    updating: bool,
    /// the last fetch failed for every list that was due
    offline: bool,
}

static STATE: OnceLock<RwLock<State>> = OnceLock::new();
static STARTED: AtomicBool = AtomicBool::new(false);
/// the blocker is on, as the tabs ask on every request (no lock then)
static ON: AtomicBool = AtomicBool::new(false);

fn state() -> &'static RwLock<State> {
    STATE.get_or_init(Default::default)
}
fn read<T>(f: impl FnOnce(&State) -> T) -> T {
    f(&state().read().unwrap_or_else(|e| e.into_inner()))
}
fn write<T>(f: impl FnOnce(&mut State) -> T) -> T {
    f(&mut state().write().unwrap_or_else(|e| e.into_inner()))
}

/// The blocker is on (the tabs then send it every request).
pub fn active() -> bool {
    ON.load(Ordering::Relaxed)
}

// ------------------------------------------------------------ the rules

/// Builds the engine from lists' texts.
pub fn engine_of(texts: impl IntoIterator<Item = String>) -> Engine {
    let mut set = FilterSet::new(false);
    for t in texts {
        set.add_filter_list(t, ParseOptions::default());
    }
    Engine::new_with_filter_set(set)
}

/// A list's rules for pop-up windows (`||ads.com^$popup,third-party`), without the `popup` option: the engine drops a
/// rule with an option it does not know, so these go to an engine of their own, asked only about new windows.
pub fn popup_rules(text: &str) -> String {
    let mut out = String::new();
    for line in text.lines() {
        let l = line.trim();
        if l.is_empty() || l.starts_with('!') || l.starts_with('[') || l.contains("##") || l.contains("#@#") || l.contains("#?#") || l.contains("#$#") {
            continue;
        }
        let Some(at) = l.rfind('$') else { continue };
        let (pattern, opts) = (&l[..at], &l[at + 1..]);
        let opts: Vec<&str> = opts.split(',').map(str::trim).collect();
        if !opts.iter().any(|o| *o == "popup") || pattern.is_empty() {
            continue;
        }
        let rest: Vec<&str> = opts.into_iter().filter(|o| *o != "popup").collect();
        out.push_str(pattern);
        if !rest.is_empty() {
            out.push('$');
            out.push_str(&rest.join(","));
        }
        out.push('\n');
    }
    out
}

/// The request type the engine knows a WebView2 resource by (`document` is the page itself: never blocked).
pub fn request_type(context: &str) -> &'static str {
    match context {
        "document" => "document",
        "subdocument" => "sub_frame",
        "stylesheet" => "stylesheet",
        "image" => "image",
        "media" => "media",
        "font" => "font",
        "script" => "script",
        "xhr" | "fetch" => "xmlhttprequest",
        "websocket" => "websocket",
        "ping" => "ping",
        "csp" => "csp_report",
        _ => "other",
    }
}

/// The engine's verdict on one request (`kind` as `request_type` gives it).
pub fn engine_blocks(engine: &Engine, url: &str, page_url: &str, kind: &str, method: &str) -> bool {
    if kind == "document" {
        return false;
    }
    let lower = url.get(..6).unwrap_or(url).to_ascii_lowercase();
    if !(lower.starts_with("http") || lower.starts_with("ws")) {
        return false;
    }
    let method = if method.is_empty() { "get" } else { method };
    Request::new(url, page_url, kind, method).map(|r| engine.check_network_request(&r).should_block()).unwrap_or(false)
}

/// Whether a page's request is cut: the blocker is on, the page's site is not an exception, the rules say so.
pub fn blocks(url: &str, page_url: &str, kind: &str, method: &str) -> bool {
    if !active() {
        return false;
    }
    let Some(engine) = read(|s| if s.settings.allowed(page_url) { None } else { s.engine.clone() }) else { return false };
    engine_blocks(&engine, url, page_url, kind, method)
}

/// The blocker looks after this page (it is on, and the page's site is not an exception).
pub fn guards(page_url: &str) -> bool {
    active() && !read(|s| s.settings.allowed(page_url))
}

/// A new window a page opens is an ad by the lists' pop-up rules.
pub fn blocks_popup(url: &str, page_url: &str) -> bool {
    if !guards(page_url) {
        return false;
    }
    let Some(engine) = read(|s| s.popups.clone()) else { return false };
    engine_blocks(&engine, url, page_url, "other", "GET")
}

/// Two addresses are on one site: the same last two parts of the host (`m.site.com` and `site.com`; three for
/// `site.co.uk`-like hosts).
pub fn same_site(a: &str, b: &str) -> bool {
    fn base(url: &str) -> String {
        let h = site_of(url);
        let parts: Vec<&str> = h.split('.').collect();
        let n = parts.len();
        let keep = if n >= 3 && parts[n - 2].len() <= 3 && parts[n - 1].len() == 2 { 3 } else { 2 };
        parts[n.saturating_sub(keep)..].join(".")
    }
    let (x, y) = (base(a), base(b));
    !x.is_empty() && x == y
}

/// What a page needs to hide what is left of its ads.
pub struct PageRules {
    /// rules for this site: `selector{display:none!important}` each
    pub css: String,
    /// the site turns generic rules off (`$generichide`); otherwise ask `generic_css` with the page's classes and ids
    pub generic_hide: bool,
    exceptions: HashSet<String>,
    engine: Arc<Engine>,
}

/// One rule per selector, so a selector the page's engine cannot read drops alone and not the whole sheet.
pub fn css_of<S: AsRef<str>>(selectors: impl IntoIterator<Item = S>) -> String {
    let mut out = String::new();
    for s in selectors {
        let s = s.as_ref().trim();
        // a selector never carries a block of its own (that would let a list add any style)
        if s.is_empty() || s.contains(['{', '}']) {
            continue;
        }
        out.push_str(s);
        out.push_str("{display:none!important}\n");
    }
    out
}

pub fn engine_page_rules(engine: &Arc<Engine>, page_url: &str) -> PageRules {
    let r = engine.url_cosmetic_resources(page_url);
    let mut sel: Vec<&String> = r.hide_selectors.iter().collect();
    sel.sort();
    PageRules { css: css_of(sel), generic_hide: r.generichide, exceptions: r.exceptions, engine: engine.clone() }
}

/// The CSS for a page that has loaded, or None where the blocker stays out of it.
pub fn page_rules(page_url: &str) -> Option<PageRules> {
    if !active() || site_of(page_url).is_empty() {
        return None;
    }
    let engine = read(|s| if s.settings.allowed(page_url) { None } else { s.engine.clone() })?;
    Some(engine_page_rules(&engine, page_url))
}

impl PageRules {
    /// Generic rules that apply to the classes and ids found on the page.
    pub fn generic_css(&self, classes: &[String], ids: &[String]) -> String {
        if self.generic_hide {
            return String::new();
        }
        let mut sel = self.engine.hidden_class_id_selectors(classes, ids, &self.exceptions);
        sel.sort();
        css_of(sel)
    }
}

// ------------------------------------------------------------ the lists on disk

fn dir(app: &AppHandle) -> PathBuf {
    root(app).join("filters")
}
fn list_file(app: &AppHandle, id: &str) -> PathBuf {
    dir(app).join(format!("{id}.txt"))
}
fn settings_file(app: &AppHandle) -> PathBuf {
    root(app).join("adblock.json")
}

/// When a list was last fetched (its file's time), in ms since 1970.
fn fetched_at(path: &Path) -> Option<SystemTime> {
    std::fs::metadata(path).and_then(|m| m.modified()).ok()
}

/// Rules in a list (lines that are not comments, headers or empty).
pub fn count_rules(text: &str) -> usize {
    text.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with('!') && !l.starts_with('[')).count()
}

/// A fetched file is a filter list and not a captive portal's page or an error.
pub fn looks_like_list(text: &str) -> bool {
    let head = text.trim_start_matches('\u{feff}').trim_start();
    let start = head.get(..2048).unwrap_or(head);
    (head.starts_with("[Adblock") || start.contains("! Title:")) && count_rules(text) > 100
}

/// Reads the lists that are on and makes the engine from them.
fn rebuild(app: &AppHandle) {
    let settings = read(|s| s.settings.clone());
    let mut texts = Vec::new();
    let mut rules = HashMap::new();
    for l in LISTS.iter().filter(|l| settings.list_on(l.id)) {
        if let Ok(t) = std::fs::read_to_string(list_file(app, l.id)) {
            rules.insert(l.id.to_string(), count_rules(&t));
            texts.push(t);
        }
    }
    let popups = if texts.is_empty() { None } else { Some(Arc::new(engine_of(texts.iter().map(|t| popup_rules(t))))) };
    let engine = if texts.is_empty() { None } else { Some(Arc::new(engine_of(texts))) };
    write(|s| {
        s.engine = engine;
        s.popups = popups;
        s.rules = rules;
    });
    send_state(app);
}

/// Fetches one list with curl (the curl.exe that ships with Windows 10+), checks it and puts it in place.
fn fetch(app: &AppHandle, l: &List) -> Result<(), String> {
    let to = list_file(app, l.id);
    std::fs::create_dir_all(dir(app)).map_err(|e| e.to_string())?;
    let tmp = to.with_extension("part");
    let mut last = String::new();
    for url in l.urls {
        let mut c = std::process::Command::new(if cfg!(windows) { "curl.exe" } else { "curl" });
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        c.stdin(std::process::Stdio::null());
        c.args(["-L", "--fail", "-sS", "--compressed", "--max-time", "120", "--max-filesize", "31457280", "-o"]).arg(&tmp).arg("--url").arg(url);
        match c.output() {
            Ok(o) if o.status.success() => {
                let text = std::fs::read_to_string(&tmp).unwrap_or_default();
                if looks_like_list(&text) {
                    let r = write_atomic(&to, text.as_bytes()).map_err(|e| e.to_string());
                    let _ = std::fs::remove_file(&tmp);
                    return r;
                }
                last = format!("{url}: not a filter list");
            }
            Ok(o) => last = format!("{url}: {}", String::from_utf8_lossy(&o.stderr).trim()),
            Err(e) => last = format!("curl: {e}"),
        }
    }
    let _ = std::fs::remove_file(&tmp);
    Err(last)
}

/// Fetches the lists that are on and missing or a week old (all of them when `force`), then remakes the engine.
fn update(app: &AppHandle, force: bool) {
    if write(|s| std::mem::replace(&mut s.updating, true)) {
        return;
    }
    send_state(app);
    let settings = read(|s| s.settings.clone());
    let now = SystemTime::now();
    let (mut got, mut failed) = (0, 0);
    for l in LISTS.iter().filter(|l| settings.list_on(l.id)) {
        let due = force || fetched_at(&list_file(app, l.id)).is_none_or(|t| now.duration_since(t).unwrap_or_default() >= WEEK);
        if !due {
            continue;
        }
        match fetch(app, l) {
            Ok(()) => got += 1,
            Err(e) => {
                failed += 1;
                crate::elog!("browser: filter list {} not fetched: {e}", l.id);
            }
        }
    }
    write(|s| {
        s.updating = false;
        s.offline = failed > 0 && got == 0;
    });
    if got > 0 {
        rebuild(app);
    } else {
        send_state(app);
    }
}

/// Starts the blocker once: the settings and the lists already on disk at once, then a fetch when one is due (and a
/// look every few hours while the program runs).
pub fn start(app: &AppHandle) {
    if STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    let settings: Settings = std::fs::read(settings_file(app)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    ON.store(settings.on, Ordering::Relaxed);
    write(|s| s.settings = settings);
    let app = app.clone();
    std::thread::spawn(move || {
        rebuild(&app);
        loop {
            update(&app, false);
            std::thread::sleep(Duration::from_secs(6 * 3600));
        }
    });
}

fn save(app: &AppHandle) {
    let bytes = read(|s| serde_json::to_vec_pretty(&s.settings).unwrap_or_default());
    if let Err(e) = write_atomic(&settings_file(app), &bytes) {
        crate::elog!("browser: blocker settings not saved: {e}");
    }
}

// ------------------------------------------------------------ what the page is told

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ListState {
    pub id: String,
    pub name: String,
    pub url: String,
    pub license: String,
    pub on: bool,
    /// when it was fetched, ms since 1970 (None: never)
    pub updated: Option<i64>,
    pub rules: usize,
}

/// The blocker as the settings page and the address bar show it (`browser://adblock`).
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AdState {
    pub on: bool,
    /// rules are loaded (none before the first fetch)
    pub ready: bool,
    pub updating: bool,
    pub offline: bool,
    pub lists: Vec<ListState>,
    pub allow: Vec<String>,
}

fn snapshot(app: &AppHandle) -> AdState {
    read(|s| AdState {
        on: s.settings.on,
        ready: s.engine.is_some(),
        updating: s.updating,
        offline: s.offline,
        lists: LISTS
            .iter()
            .map(|l| ListState {
                id: l.id.into(),
                name: l.name.into(),
                url: l.urls[0].into(),
                license: l.license.into(),
                on: s.settings.list_on(l.id),
                updated: fetched_at(&list_file(app, l.id)).and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64),
                rules: s.rules.get(l.id).copied().unwrap_or(0),
            })
            .collect(),
        allow: s.settings.allow.clone(),
    })
}

fn send_state(app: &AppHandle) {
    let _ = app.emit_to("main", "browser://adblock", snapshot(app));
}

#[tauri::command]
pub fn browser_adblock_state(app: AppHandle) -> AdState {
    start(&app);
    snapshot(&app)
}

/// Switches the blocker (`on`) or one list (`list`, `list_on`) on or off.
#[tauri::command]
pub fn browser_adblock_set(app: AppHandle, on: Option<bool>, list: Option<String>, list_on: Option<bool>) -> AdState {
    start(&app);
    if let Some(on) = on {
        write(|s| s.settings.on = on);
        ON.store(on, Ordering::Relaxed);
        #[cfg(windows)]
        cmd::refilter(&app);
    }
    let mut lists_changed = false;
    if let (Some(id), Some(want)) = (list, list_on) {
        if LISTS.iter().any(|l| l.id == id) {
            lists_changed = write(|s| {
                let was = s.settings.list_on(&id);
                s.settings.off_lists.retain(|x| *x != id);
                if !want {
                    s.settings.off_lists.push(id);
                }
                was != want
            });
        }
    }
    save(&app);
    if lists_changed {
        let a = app.clone();
        // a list switched on for the first time is fetched; either way the engine is made again
        std::thread::spawn(move || {
            rebuild(&a);
            update(&a, false);
        });
    }
    send_state(&app);
    snapshot(&app)
}

/// Lets the blocker work on a site again (`allow` false) or leaves the site alone (`allow` true). `site` may be any
/// address on it.
#[tauri::command]
pub fn browser_adblock_site(app: AppHandle, site: String, allow: bool) -> AdState {
    start(&app);
    let key = if site.contains("://") { site_of(&site) } else { site.trim().trim_end_matches('.').to_ascii_lowercase() };
    let key = key.strip_prefix("www.").map(str::to_string).unwrap_or(key);
    if !key.is_empty() && !key.contains(['/', ' ']) {
        write(|s| {
            s.settings.allow.retain(|x| *x != key);
            if allow {
                s.settings.allow.push(key);
                s.settings.allow.sort();
            }
        });
        save(&app);
        send_state(&app);
        // the pages' own scripts (YouTube's) follow the exception
        #[cfg(windows)]
        cmd::refilter(&app);
    }
    snapshot(&app)
}

/// Fetches every list that is on now.
#[tauri::command]
pub fn browser_adblock_update(app: AppHandle) {
    start(&app);
    std::thread::spawn(move || update(&app, true));
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIST: &str = "[Adblock Plus 2.0]\n! Title: test\n||ads.example.com^\n/banner/*$image\n||track.example.net^$third-party\n@@||ads.example.com/ok.js\nexample.org##.ad-box\n##.sponsored\nnews.example.org#@#.sponsored\n";

    fn engine() -> Arc<Engine> {
        Arc::new(engine_of([LIST.to_string()]))
    }

    #[test]
    fn blocks_by_the_rules() {
        let e = engine();
        let page = "https://news.site.com/a";
        assert!(engine_blocks(&e, "https://ads.example.com/x.js", page, "script", "GET"));
        assert!(!engine_blocks(&e, "https://ads.example.com/ok.js", page, "script", "GET"), "an exception wins");
        assert!(engine_blocks(&e, "https://cdn.site.com/banner/1.png", page, "image", "GET"));
        assert!(!engine_blocks(&e, "https://cdn.site.com/banner/1.js", page, "script", "GET"), "$image only");
        assert!(engine_blocks(&e, "https://track.example.net/p", page, "xmlhttprequest", "POST"));
        assert!(!engine_blocks(&e, "https://track.example.net/p", "https://track.example.net/", "xmlhttprequest", "GET"), "first party");
        assert!(!engine_blocks(&e, "https://ads.example.com/", page, "document", "GET"), "a page is never cut");
        assert!(!engine_blocks(&e, "https://site.com/app.js", page, "script", "GET"));
        assert!(!engine_blocks(&e, "data:image/png;base64,AA", page, "image", "GET"));
    }

    #[test]
    fn hides_blocks_on_pages() {
        let e = engine();
        let r = engine_page_rules(&e, "https://example.org/");
        assert!(r.css.contains(".ad-box{display:none!important}"));
        let g = r.generic_css(&["sponsored".into(), "post".into()], &[]);
        assert_eq!(g, ".sponsored{display:none!important}\n");
        let r = engine_page_rules(&e, "https://news.example.org/");
        assert!(r.generic_css(&["sponsored".into()], &[]).is_empty(), "the site's exception keeps it");
        assert_eq!(css_of(["a", "b{color:red}", " "]), "a{display:none!important}\n");
    }

    #[test]
    fn popup_rules_are_read_apart() {
        let list = "! comment\n||ads.com^$popup,third-party\n||pop.net^$popup\n||img.com^$image\nsite.com##.ad\n@@||ok.com^$popup\n";
        let r = popup_rules(list);
        assert_eq!(r, "||ads.com^$third-party\n||pop.net^\n@@||ok.com^\n");
        let e = engine_of([r]);
        let page = "https://manga.site/ch/1";
        assert!(engine_blocks(&e, "https://pop.net/go?x=1", page, "other", "GET"));
        assert!(engine_blocks(&e, "https://ads.com/a", page, "other", "GET"));
        assert!(!engine_blocks(&e, "https://ok.com/a", page, "other", "GET"));
        assert!(!engine_blocks(&e, "https://img.com/a", page, "other", "GET"), "only pop-up rules");
    }

    #[test]
    fn sites_are_compared_by_their_base() {
        assert!(same_site("https://www.komix.to/a", "https://komix.to/b"));
        assert!(same_site("https://m.site.co.uk/", "https://site.co.uk/x"));
        assert!(!same_site("https://red.goddess-game.com/", "https://xirmutvuroj.in/"));
        assert!(!same_site("about:blank", "about:blank"));
    }

    #[test]
    fn sites_and_lists() {
        assert_eq!(site_of("https://WWW.Example.com:8080/x"), "example.com");
        assert_eq!(site_of("file:///C:/a.html"), "");
        let s = Settings { allow: vec!["example.com".into()], ..Default::default() };
        assert!(s.allowed("https://example.com/"));
        assert!(s.allowed("https://m.example.com/a"));
        assert!(!s.allowed("https://notexample.com/"));
        assert!(s.list_on("easylist"));
        assert_eq!(request_type("fetch"), "xmlhttprequest");
        assert_eq!(request_type("subdocument"), "sub_frame");
        let many = format!("[Adblock Plus 2.0]\n{}", "||a.com^\n".repeat(200));
        assert!(looks_like_list(&many));
        assert!(!looks_like_list("<html><body>Sign in to the Wi-Fi</body></html>"));
        assert_eq!(count_rules(LIST), 7);
    }
}
