//! The browser's tabs on Windows: WebView2 controllers of their own, each in a child window of the main one.
//! Everything here runs on the window's thread (WebView2 wants that): commands hop there with `run_on_main_thread`,
//! and the tabs live in a thread-local table.

use super::*;
use base64::Engine as _;
use std::cell::RefCell;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};
use webview2_com::Microsoft::Web::WebView2::Win32::*;
use webview2_com::{take_pwstr, wait_with_pump, *};
type Result<T, E = String> = std::result::Result<T, E>;
use windows::core::{w, Interface, BOOL, HSTRING, PWSTR};
use windows::Win32::Foundation::{HGLOBAL, HWND, RECT};
use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;
use windows::Win32::System::Com::{IStream, STREAM_SEEK_SET};
use windows::Win32::UI::Input::KeyboardAndMouse::{GetKeyState, VK_CONTROL, VK_MENU, VK_SHIFT};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DestroyWindow, SetWindowPos, ShowWindow, HWND_TOP, SWP_NOACTIVATE, SWP_SHOWWINDOW, SW_HIDE, WINDOW_EX_STYLE,
    WS_CHILD, WS_CLIPCHILDREN, WS_CLIPSIBLINGS,
};

static NEXT_TAB: AtomicU32 = AtomicU32::new(1);
static NEXT_DL: AtomicU32 = AtomicU32::new(1);
static NEXT_REQ: AtomicU32 = AtomicU32::new(1);

struct Tab {
    private: bool,
    /// our child window the page sits in: placed and shown as one with the page
    host: HWND,
    view: Option<(ICoreWebView2Controller, ICoreWebView2)>,
    find: Option<ICoreWebView2Find>,
    favicon: String,
    loading: bool,
    /// hosts whose certificate error the person chose to open anyway (until the tab closes)
    cert_ok: HashSet<String>,
    /// the page was let through a certificate error
    warned: bool,
    /// the address a certificate error stopped
    cert_url: String,
    /// a `file:` address typed in the address bar may open once; a page cannot go to one by itself
    file_ok: bool,
    /// the address to open when the view is made (a tab restored or opened before its page)
    first_url: Option<String>,
    opener: Option<u32>,
    /// the page was given the camera or the microphone (it never sleeps then)
    media: bool,
    /// put to sleep while out of sight; wakes when shown
    asleep: bool,
    /// requests the blocker cut on this page, and whether the count is already on its way to the page
    blocked: u32,
    blocked_soon: bool,
    /// the address the tab is going to (its own request is never cut)
    nav_uri: String,
    /// the tab sends the blocker all its requests
    ad_filter: bool,
    /// what the person last pressed on the page (`CLICK_JS`): when, the link's address (empty: no link), a control
    click: Option<(Instant, String, bool)>,
    /// the id of `YT_JS` while it is set for the page's documents (empty: being set)
    yt_js: Option<String>,
}

/// What the settings page sets for every page.
#[derive(Clone)]
struct Opts {
    passwords: bool,
    autofill: bool,
    /// None: the system's Downloads folder
    dl_dir: Option<PathBuf>,
    dl_ask: bool,
}

impl Default for Opts {
    fn default() -> Self {
        // the browser's own defaults; the settings page sends the person's choice at start
        Opts { passwords: true, autofill: true, dl_dir: None, dl_ask: false }
    }
}

struct Dl {
    op: ICoreWebView2DownloadOperation,
    info: DownloadInfo,
    path: PathBuf,
    sent: Instant,
}

#[derive(Default)]
struct Ui {
    env: Option<ICoreWebView2Environment>,
    tabs: HashMap<u32, Tab>,
    shown: Option<u32>,
    bounds: (i32, i32, i32, i32),
    perms: HashMap<u32, (u32, ICoreWebView2PermissionRequestedEventArgs, ICoreWebView2Deferral)>,
    popups: HashMap<u32, (u32, ICoreWebView2NewWindowRequestedEventArgs, ICoreWebView2Deferral)>,
    downloads: HashMap<u32, Dl>,
    taken: HashSet<PathBuf>,
    opts: Opts,
    /// downloads waiting for the person to pick where they go
    asking: HashMap<u32, (u32, ICoreWebView2DownloadStartingEventArgs, ICoreWebView2Deferral)>,
    /// the words of the app's own items in a page's right-click menu, in the person's language
    menu_labels: HashMap<String, String>,
    /// a hidden page that holds the profile for extensions while no tab has a page
    keeper: Option<ICoreWebView2Controller>,
}

thread_local! {
    static UI: RefCell<Ui> = RefCell::new(Ui::default());
}

fn with_ui<T>(f: impl FnOnce(&mut Ui) -> T) -> Option<T> {
    UI.with(|u| u.try_borrow_mut().ok().map(|mut g| f(&mut g)))
}

/// Runs `f` on the window's thread; it answers through the sender (now, or later from a WebView2 callback).
async fn on_ui<T: Send + 'static>(app: &AppHandle, f: impl FnOnce(&AppHandle, mpsc::Sender<Result<T, String>>) + Send + 'static) -> Result<T, String> {
    let (tx, rx) = mpsc::channel();
    let a = app.clone();
    app.run_on_main_thread(move || f(&a, tx)).map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(Duration::from_secs(60)).unwrap_or_else(|_| Err("the browser did not answer".into())))
        .await
        .map_err(err)?
}

/// Runs `f` on the window's thread and does not wait: always from the event loop's own turn, in the order asked.
/// `run_on_main_thread` asked on the window's thread runs `f` at once, inside the call that asked: a sync command (the
/// app page's call to Rust) or a tab's event. A page made there waits for WebView2 inside one of its own callbacks,
/// and WebView2 never answers then: the tab loads forever and every browser command waits (the first search hung).
/// So the request goes through a thread of its own, which posts it to the event loop.
fn later(app: &AppHandle, f: impl FnOnce(&AppHandle) + Send + 'static) -> Result<(), String> {
    type Job = Box<dyn FnOnce() + Send>;
    static QUEUE: std::sync::OnceLock<mpsc::Sender<Job>> = std::sync::OnceLock::new();
    let q = QUEUE.get_or_init(|| {
        let (tx, rx) = mpsc::channel::<Job>();
        let _ = std::thread::Builder::new().name("browser-later".into()).spawn(move || {
            for job in rx {
                job();
            }
        });
        tx
    });
    let a = app.clone();
    q.send(Box::new(move || {
        let b = a.clone();
        if let Err(e) = a.run_on_main_thread(move || f(&b)) {
            crate::elog!("browser: not run on the window's thread: {e}");
        }
    }))
    .map_err(err)
}

fn view(id: u32) -> Option<(ICoreWebView2Controller, ICoreWebView2)> {
    with_ui(|u| u.tabs.get(&id).and_then(|t| t.view.clone())).flatten()
}

fn pwstr(f: impl FnOnce(&mut PWSTR) -> windows::core::Result<()>) -> String {
    let mut p = PWSTR::null();
    if f(&mut p).is_ok() && !p.is_null() {
        take_pwstr(p)
    } else {
        String::new()
    }
}

fn flag(f: impl FnOnce(&mut BOOL) -> windows::core::Result<()>) -> bool {
    let mut b = BOOL::default();
    f(&mut b).is_ok() && b.as_bool()
}

fn read_stream(s: &IStream) -> Vec<u8> {
    let mut out = Vec::new();
    unsafe {
        let _ = s.Seek(0, STREAM_SEEK_SET, None);
        let mut buf = vec![0u8; 1 << 16];
        loop {
            let mut n = 0u32;
            let hr = s.Read(buf.as_mut_ptr().cast(), buf.len() as u32, Some(&mut n));
            if hr.is_err() || n == 0 {
                break;
            }
            out.extend_from_slice(&buf[..n as usize]);
        }
    }
    out
}

fn host_of_url(url: &str) -> String {
    url.split_once("://").map(|(_, r)| super::host_of(r).to_ascii_lowercase()).unwrap_or_default()
}

// ------------------------------------------------------------ what the page is told

fn info(id: u32) -> Option<TabInfo> {
    with_ui(|u| {
        let t = u.tabs.get(&id)?;
        let mut i = TabInfo {
            id,
            private: t.private,
            favicon: t.favicon.clone(),
            loading: t.loading,
            opener: t.opener,
            zoom: 1.0,
            media: t.media,
            asleep: t.asleep,
            blocked: t.blocked,
            ..Default::default()
        };
        match &t.view {
            Some((c, core)) => unsafe {
                i.url = pwstr(|p| core.Source(p));
                i.title = pwstr(|p| core.DocumentTitle(p));
                i.can_back = flag(|b| core.CanGoBack(b));
                i.can_forward = flag(|b| core.CanGoForward(b));
                i.fullscreen = flag(|b| core.ContainsFullScreenElement(b));
                if let Ok(c8) = core.cast::<ICoreWebView2_8>() {
                    i.audible = flag(|b| c8.IsDocumentPlayingAudio(b));
                    i.muted = flag(|b| c8.IsMuted(b));
                }
                let _ = c.ZoomFactor(&mut i.zoom);
            },
            None => i.url = t.first_url.clone().unwrap_or_default(),
        }
        let lower = i.url.to_ascii_lowercase();
        i.secure = if t.warned {
            "warned"
        } else if lower.starts_with("https://") {
            "secure"
        } else if lower.starts_with("http://") {
            "insecure"
        } else if lower.starts_with("file:") {
            "file"
        } else {
            ""
        }
        .into();
        Some(i)
    })
    .flatten()
}

fn send_tab(app: &AppHandle, id: u32) {
    if let Some(i) = info(id) {
        let _ = app.emit_to("main", "browser://tab", i);
    }
}

fn send(app: &AppHandle, event: &str, payload: serde_json::Value) {
    let _ = app.emit_to("main", event, payload);
}

// ------------------------------------------------------------ making a tab's page

fn environment(app: &AppHandle) -> Result<ICoreWebView2Environment, String> {
    if let Some(e) = with_ui(|u| u.env.clone()).flatten() {
        return Ok(e);
    }
    let dir = root(app).join("profile");
    std::fs::create_dir_all(&dir).map_err(err)?;
    let (tx, rx) = mpsc::channel();
    let options = CoreWebView2EnvironmentOptions::default();
    unsafe {
        // no extra arguments: SmartScreen and the browser's other defaults stay on
        options.set_are_browser_extensions_enabled(true);
        CreateCoreWebView2EnvironmentWithOptions(
            None,
            &HSTRING::from(dir.as_os_str()),
            &ICoreWebView2EnvironmentOptions::from(options),
            &CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(move |hr, env| {
                let _ = tx.send(hr.and_then(|_| env.ok_or_else(|| windows::core::Error::from(windows::Win32::Foundation::E_POINTER))));
                Ok(())
            })),
        )
        .map_err(err)?;
    }
    let env = wait_with_pump(rx).map_err(err)?.map_err(err)?;
    with_ui(|u| u.env = Some(env.clone()));
    super::adblock::start(app);
    Ok(env)
}

fn main_hwnd(app: &AppHandle) -> Result<HWND, String> {
    let w = app.get_webview_window("main").ok_or("no main window")?;
    let h = w.hwnd().map_err(err)?;
    Ok(HWND(h.0 as _))
}

/// A tab's record and its child window; its page is made when it is first shown or opened.
fn add_tab(app: &AppHandle, private: bool, url: Option<String>, opener: Option<u32>) -> Result<u32, String> {
    let parent = main_hwnd(app)?;
    let host = unsafe {
        CreateWindowExW(WINDOW_EX_STYLE(0), w!("STATIC"), None, WS_CHILD | WS_CLIPCHILDREN | WS_CLIPSIBLINGS, 0, 0, 0, 0, Some(parent), None, None, None)
    }
    .map_err(err)?;
    let id = NEXT_TAB.fetch_add(1, Ordering::Relaxed);
    let tab = Tab {
        private,
        host,
        view: None,
        find: None,
        favicon: String::new(),
        loading: false,
        cert_ok: HashSet::new(),
        warned: false,
        cert_url: String::new(),
        file_ok: url.as_deref().is_some_and(|u| u.to_ascii_lowercase().starts_with("file:")),
        first_url: url,
        opener,
        media: false,
        asleep: false,
        blocked: 0,
        blocked_soon: false,
        nav_uri: String::new(),
        ad_filter: false,
        click: None,
        yt_js: None,
    };
    with_ui(|u| u.tabs.insert(id, tab)).ok_or("busy")?;
    Ok(id)
}

fn make_view(app: &AppHandle, id: u32) -> Result<(ICoreWebView2Controller, ICoreWebView2), String> {
    if let Some(v) = view(id) {
        return Ok(v);
    }
    let env = environment(app)?;
    let (host, private) = with_ui(|u| u.tabs.get(&id).map(|t| (t.host, t.private))).flatten().ok_or("no such tab")?;
    let (tx, rx) = mpsc::channel();
    let handler = CreateCoreWebView2ControllerCompletedHandler::create(Box::new(move |hr, c| {
        let _ = tx.send(hr.and_then(|_| c.ok_or_else(|| windows::core::Error::from(windows::Win32::Foundation::E_POINTER))));
        Ok(())
    }));
    unsafe {
        let env10: ICoreWebView2Environment10 = env.cast().map_err(err)?;
        let opts = env10.CreateCoreWebView2ControllerOptions().map_err(err)?;
        opts.SetIsInPrivateModeEnabled(private).map_err(err)?;
        env10.CreateCoreWebView2ControllerWithOptions(host, &opts, &handler).map_err(err)?;
    }
    let ctrl = wait_with_pump(rx).map_err(err)?.map_err(err)?;
    let core = unsafe { ctrl.CoreWebView2() }.map_err(err)?;
    unsafe {
        if let Ok(s) = core.Settings() {
            let _ = s.SetAreDevToolsEnabled(true);
            let _ = s.SetIsStatusBarEnabled(true);
            let _ = s.SetAreDefaultContextMenusEnabled(true);
            let _ = s.SetIsZoomControlEnabled(true);
            let _ = s.SetAreDefaultScriptDialogsEnabled(true);
        }
    }
    let opts = with_ui(|u| u.opts.clone()).unwrap_or_default();
    apply_opts(&core, &opts);
    hook(app, id, &ctrl, &core, &env).map_err(err)?;
    let gone = with_ui(|u| match u.tabs.get_mut(&id) {
        Some(t) => {
            t.view = Some((ctrl.clone(), core.clone()));
            false
        }
        None => true,
    })
    .unwrap_or(true);
    if gone {
        unsafe {
            let _ = ctrl.Close();
        }
        return Err("the tab was closed".into());
    }
    place(id);
    Ok((ctrl, core))
}

/// Puts the shown tab over the place the page keeps for it, the others out of sight.
fn place(only: u32) {
    let _ = with_ui(|u| {
        let (x, y, w, h) = u.bounds;
        for (&id, t) in &u.tabs {
            if only != 0 && id != only {
                continue;
            }
            let on = u.shown == Some(id) && w > 0 && h > 0;
            unsafe {
                if on {
                    let _ = SetWindowPos(t.host, Some(HWND_TOP), x, y, w, h, SWP_NOACTIVATE | SWP_SHOWWINDOW);
                } else {
                    let _ = ShowWindow(t.host, SW_HIDE);
                }
                if let Some((c, core)) = &t.view {
                    if on {
                        let _ = c.SetBounds(RECT { left: 0, top: 0, right: w, bottom: h });
                    }
                    let _ = c.SetIsVisible(on);
                    if on && t.asleep {
                        wake(core);
                    }
                }
            }
        }
        if let Some(t) = u.shown.and_then(|id| u.tabs.get_mut(&id)) {
            t.asleep = false;
        }
    });
}

fn wake(core: &ICoreWebView2) {
    unsafe {
        if let Ok(c19) = core.cast::<ICoreWebView2_19>() {
            let _ = c19.SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL);
        }
        if let Ok(c3) = core.cast::<ICoreWebView2_3>() {
            let _ = c3.Resume();
        }
    }
}

fn apply_opts(core: &ICoreWebView2, o: &Opts) {
    unsafe {
        if let Ok(s4) = core.Settings().and_then(|s| s.cast::<ICoreWebView2Settings4>()) {
            let _ = s4.SetIsPasswordAutosaveEnabled(o.passwords);
            let _ = s4.SetIsGeneralAutofillEnabled(o.autofill);
        }
    }
}

fn permission_name(k: COREWEBVIEW2_PERMISSION_KIND) -> &'static str {
    match k {
        COREWEBVIEW2_PERMISSION_KIND_MICROPHONE => "mic",
        COREWEBVIEW2_PERMISSION_KIND_CAMERA => "camera",
        COREWEBVIEW2_PERMISSION_KIND_GEOLOCATION => "location",
        COREWEBVIEW2_PERMISSION_KIND_NOTIFICATIONS => "notifications",
        COREWEBVIEW2_PERMISSION_KIND_OTHER_SENSORS => "sensors",
        COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ => "clipboard",
        COREWEBVIEW2_PERMISSION_KIND_MULTIPLE_AUTOMATIC_DOWNLOADS => "downloads",
        COREWEBVIEW2_PERMISSION_KIND_FILE_READ_WRITE => "files",
        COREWEBVIEW2_PERMISSION_KIND_AUTOPLAY => "autoplay",
        COREWEBVIEW2_PERMISSION_KIND_LOCAL_FONTS => "fonts",
        COREWEBVIEW2_PERMISSION_KIND_MIDI_SYSTEM_EXCLUSIVE_MESSAGES => "midi",
        COREWEBVIEW2_PERMISSION_KIND_WINDOW_MANAGEMENT => "windows",
        _ => "other",
    }
}

/// A page got the camera or the microphone: it must not be put to sleep.
fn granted(app: &AppHandle, id: u32, kind: &str) {
    if kind == "camera" || kind == "mic" {
        with_ui(|u| u.tabs.get_mut(&id).map(|t| t.media = true));
        send_tab(app, id);
    }
}

// ------------------------------------------------------------ the blocker in a tab

/// Adds (or takes away) a request filter, for the page, its frames and its workers where WebView2 can do that.
unsafe fn filter(core: &ICoreWebView2, uri: &str, on: bool) -> windows::core::Result<()> {
    let u = HSTRING::from(uri);
    let ctx = COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL;
    if let Ok(c22) = core.cast::<ICoreWebView2_22>() {
        let kinds = COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL;
        return if on {
            c22.AddWebResourceRequestedFilterWithRequestSourceKinds(&u, ctx, kinds)
        } else {
            c22.RemoveWebResourceRequestedFilterWithRequestSourceKinds(&u, ctx, kinds)
        };
    }
    if on {
        core.AddWebResourceRequestedFilter(&u, ctx)
    } else {
        core.RemoveWebResourceRequestedFilter(&u, ctx)
    }
}

/// Sends every request of the tab to the blocker, or none (requests pass straight through while it is off).
fn ad_filter(id: u32, core: &ICoreWebView2, on: bool) {
    let had = with_ui(|u| u.tabs.get_mut(&id).map(|t| std::mem::replace(&mut t.ad_filter, on))).flatten().unwrap_or(false);
    if had != on {
        unsafe {
            let _ = filter(core, "*", on);
        }
    }
}

/// The blocker was switched on or off: every open page follows.
pub fn refilter(app: &AppHandle) {
    let _ = later(app, |_| {
        let on = super::adblock::active();
        let all: Vec<(u32, ICoreWebView2)> = with_ui(|u| u.tabs.iter().filter_map(|(id, t)| t.view.as_ref().map(|v| (*id, v.1.clone()))).collect()).unwrap_or_default();
        for (id, core) in all {
            ad_filter(id, &core, on);
            youtube_ads(id, &core);
        }
    });
}

fn context_name(c: COREWEBVIEW2_WEB_RESOURCE_CONTEXT) -> &'static str {
    match c {
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT => "subdocument",
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_STYLESHEET => "stylesheet",
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_IMAGE => "image",
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_MEDIA => "media",
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_FONT => "font",
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_SCRIPT => "script",
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_XML_HTTP_REQUEST => "xhr",
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_FETCH => "fetch",
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_WEBSOCKET => "websocket",
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_PING => "ping",
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_CSP_VIOLATION_REPORT => "csp",
        _ => "other",
    }
}

/// One more request cut; the page hears the count once for a burst of them.
fn count_blocked(app: &AppHandle, id: u32) {
    let first = with_ui(|u| {
        let t = u.tabs.get_mut(&id)?;
        t.blocked += 1;
        Some(!std::mem::replace(&mut t.blocked_soon, true))
    })
    .flatten()
    .unwrap_or(false);
    if first {
        let a = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(400));
            let _ = later(&a, move |a| {
                with_ui(|u| u.tabs.get_mut(&id).map(|t| t.blocked_soon = false));
                send_tab(a, id);
            });
        });
    }
}

/// The page's classes and ids (generic rules are asked about those only).
const COLLECT_JS: &str = "(()=>{const c=new Set(),i=new Set();for(const e of document.querySelectorAll('[id],[class]')){if(e.id)i.add(e.id);for(const x of e.classList)c.add(x);if(c.size>20000)break}return{c:[...c].slice(0,20000),i:[...i].slice(0,20000)}})()";

/// Hides what the rules name on the page with a sheet of its own (put again, not added, on the second run).
fn cosmetic(core: &ICoreWebView2) {
    let url = pwstr(|p| unsafe { core.Source(p) });
    let Some(rules) = super::adblock::page_rules(&url) else { return };
    let core2 = core.clone();
    let done = Box::new(move |_: windows::core::Result<()>, json: String| {
        #[derive(Deserialize, Default)]
        struct Found {
            c: Vec<String>,
            i: Vec<String>,
        }
        let f: Found = serde_json::from_str(&json).unwrap_or_default();
        let css = rules.css.clone() + &rules.generic_css(&f.c, &f.i);
        if !css.is_empty() {
            let js = format!(
                "(()=>{{const k=Symbol.for('nekor.adblock');let s=document[k];if(!s){{s=new CSSStyleSheet();document[k]=s;document.adoptedStyleSheets=[...document.adoptedStyleSheets,s]}}s.replaceSync({})}})()",
                serde_json::to_string(&css).unwrap_or_default()
            );
            unsafe {
                let _ = core2.ExecuteScript(&HSTRING::from(js), &ExecuteScriptCompletedHandler::create(Box::new(|_, _| Ok(()))));
            }
        }
        Ok(())
    });
    unsafe {
        let _ = core.ExecuteScript(&HSTRING::from(COLLECT_JS), &ExecuteScriptCompletedHandler::create(done));
    }
}

// ------------------------------------------------------------ the page and the app's other programs

/// Is there a picture under the point (the menu's place, in the page's pixels times the screen's scale)? A comic page
/// often lies under a see-through layer, or is drawn on a canvas: the menu then reads as the page's, not a picture's.
const PIC_AT_JS: &str = r#"(()=>{const d=devicePixelRatio||1;for(const e of document.elementsFromPoint(__X__/d,__Y__/d)){if((e.tagName==='IMG'||e.tagName==='CANVAS')&&!e.hasAttribute('data-nekor-layer')){const b=e.getBoundingClientRect();if(b.width>=80&&b.height>=80)return true}}return false})()"#;

/// Adds the app's items to a page's right-click menu; a choice comes back to the page as `browser://menu`.
unsafe fn own_menu(app: &AppHandle, id: u32, core: &ICoreWebView2, env9: &ICoreWebView2Environment9, args: &ICoreWebView2ContextMenuRequestedEventArgs) -> windows::core::Result<()> {
    let target = args.ContextMenuTarget()?;
    let mut kind = COREWEBVIEW2_CONTEXT_MENU_TARGET_KIND_PAGE;
    target.Kind(&mut kind)?;
    let page = pwstr(|p| target.PageUri(p));
    let link = if flag(|b| target.HasLinkUri(b)) { pwstr(|p| target.LinkUri(p)) } else { String::new() };
    let src = if flag(|b| target.HasSourceUri(b)) { pwstr(|p| target.SourceUri(p)) } else { String::new() };
    let web = |u: &str| {
        let l = u.to_ascii_lowercase();
        l.starts_with("http://") || l.starts_with("https://")
    };
    let sel = if flag(|b| target.HasSelection(b)) { pwstr(|p| target.SelectionText(p)) } else { String::new() };
    let mut at = windows::Win32::Foundation::POINT::default();
    let _ = args.Location(&mut at);
    let mut wanted: Vec<(&'static str, String)> = Vec::new();
    if !sel.trim().is_empty() {
        wanted.push(("translateSel", sel.chars().take(8000).collect()));
    }
    let image = kind == COREWEBVIEW2_CONTEXT_MENU_TARGET_KIND_IMAGE;
    if image && web(&page) {
        wanted.push(("translateImage", src.clone()));
    }
    if image && (web(&src) || src.starts_with("data:image/")) {
        wanted.push(("paintImage", src.clone()));
    }
    if web(&link) {
        wanted.push(("grabLink", link.clone()));
    }
    if (kind == COREWEBVIEW2_CONTEXT_MENU_TARGET_KIND_VIDEO || kind == COREWEBVIEW2_CONTEXT_MENU_TARGET_KIND_PAGE) && link.is_empty() && web(&page) {
        wanted.push(("grabPage", page.clone()));
    }
    if kind == COREWEBVIEW2_CONTEXT_MENU_TARGET_KIND_PAGE && link.is_empty() && web(&page) {
        wanted.push(("shotEdit", page.clone()));
    }
    if kind == COREWEBVIEW2_CONTEXT_MENU_TARGET_KIND_PAGE && link.is_empty() && sel.trim().is_empty() && web(&page) {
        wanted.push(("translatePage", page.clone()));
    }
    // not a picture by the menu's word: the page is asked whether one lies under the point, and the menu waits for it
    if !image && kind != COREWEBVIEW2_CONTEXT_MENU_TARGET_KIND_VIDEO && web(&page) {
        let deferral = args.GetDeferral()?;
        let (a, e9, args2) = (app.clone(), env9.clone(), args.clone());
        let js = PIC_AT_JS.replace("__X__", &at.x.to_string()).replace("__Y__", &at.y.to_string());
        let d2 = deferral.clone();
        let r = core.ExecuteScript(
            &HSTRING::from(js),
            &ExecuteScriptCompletedHandler::create(Box::new(move |hr, json| {
                let mut wanted = wanted;
                if hr.is_ok() && json.trim() == "true" {
                    let at_sel = wanted.iter().position(|w| w.0 == "translateSel").map_or(0, |i| i + 1);
                    wanted.insert(at_sel, ("translateImage", String::new()));
                }
                let _ = put_items(&a, id, &e9, &args2, wanted, at);
                let _ = d2.Complete();
                Ok(())
            })),
        );
        if r.is_err() {
            let _ = deferral.Complete();
        }
        return Ok(());
    }
    put_items(app, id, env9, args, wanted, at)
}

unsafe fn put_items(app: &AppHandle, id: u32, env9: &ICoreWebView2Environment9, args: &ICoreWebView2ContextMenuRequestedEventArgs, wanted: Vec<(&'static str, String)>, at: windows::Win32::Foundation::POINT) -> windows::core::Result<()> {
    if wanted.is_empty() {
        return Ok(());
    }
    let labels = with_ui(|u| u.menu_labels.clone()).unwrap_or_default();
    let items = args.MenuItems()?;
    let mut n = 0u32;
    items.Count(&mut n)?;
    let sep = env9.CreateContextMenuItem(&HSTRING::new(), None::<&IStream>, COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_SEPARATOR)?;
    items.InsertValueAtIndex(n, &sep)?;
    for (action, url) in wanted {
        let label = labels.get(action).cloned().unwrap_or_else(|| action.to_string());
        let item = env9.CreateContextMenuItem(&HSTRING::from(label), None::<&IStream>, COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_COMMAND)?;
        let a = app.clone();
        let mut tok = 0i64;
        item.add_CustomItemSelected(
            &CustomItemSelectedEventHandler::create(Box::new(move |_, _| {
                send(&a, "browser://menu", serde_json::json!({ "id": id, "action": action, "url": url, "x": at.x, "y": at.y }));
                Ok(())
            })),
            &mut tok,
        )?;
        items.Count(&mut n)?;
        items.InsertValueAtIndex(n, &item)?;
    }
    Ok(())
}

/// The tab's page, made if it never was and woken if asleep: reading or a picture needs it running.
fn ready_view(app: &AppHandle, id: u32) -> Option<(ICoreWebView2Controller, ICoreWebView2)> {
    let wants = with_ui(|u| u.tabs.get(&id).is_some_and(|t| t.view.is_none())).unwrap_or(false);
    if wants {
        open_first(app, id);
    }
    let (ctrl, core) = view(id)?;
    if with_ui(|u| u.tabs.get_mut(&id).map(|t| std::mem::take(&mut t.asleep))).flatten().unwrap_or(false) {
        wake(&core);
        send_tab(app, id);
    }
    Some((ctrl, core))
}

/// A DevTools call; `done` gets its answer once.
unsafe fn cdp(core: &ICoreWebView2, method: &str, params: serde_json::Value, done: impl FnOnce(Result<serde_json::Value>) + 'static) {
    let slot = std::rc::Rc::new(RefCell::new(Some(Box::new(done) as Box<dyn FnOnce(Result<serde_json::Value>)>)));
    let s2 = slot.clone();
    let r = core.CallDevToolsProtocolMethod(
        &HSTRING::from(method),
        &HSTRING::from(params.to_string()),
        &CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |hr, json| {
            if let Some(d) = s2.borrow_mut().take() {
                d(hr.map_err(|e| e.to_string()).and_then(|_| serde_json::from_str(&json).map_err(err)));
            }
            Ok(())
        })),
    );
    if let Err(e) = r {
        if let Some(d) = slot.borrow_mut().take() {
            d(Err(e.to_string()));
        }
    }
}

/// Opens a tab's page if it never was (an AI client's tab opened in the background).
#[tauri::command]
pub async fn browser_load(app: AppHandle, id: u32) -> Result<(), String> {
    on_ui(&app, move |app, tx| {
        let _ = tx.send(ready_view(app, id).map(|_| ()).ok_or_else(|| "no such tab".to_string()));
    })
    .await
}

/// The words of the app's items in a page's right-click menu.
#[tauri::command]
pub fn browser_menu_labels(app: AppHandle, labels: HashMap<String, String>) -> Result<(), String> {
    later(&app, move |_| {
        with_ui(|u| u.menu_labels = labels);
    })
}

/// A PNG of the page as base64: what shows (`full` false) or the whole page in one long picture. A tab out of sight is
/// drawn for the picture and hidden again.
#[tauri::command]
pub async fn browser_shot(app: AppHandle, id: u32, full: bool) -> Result<String, String> {
    on_ui(&app, move |app, tx| {
        let Some((ctrl, core)) = ready_view(app, id) else {
            let _ = tx.send(Err("no page".into()));
            return;
        };
        let (shown, (_, _, bw, bh)) = with_ui(|u| (u.shown == Some(id), u.bounds)).unwrap_or((false, (0, 0, 0, 0)));
        unsafe {
            if !shown {
                let (w, h) = if bw > 0 && bh > 0 { (bw, bh) } else { (1280, 800) };
                let _ = ctrl.SetBounds(RECT { left: 0, top: 0, right: w, bottom: h });
                let _ = ctrl.SetIsVisible(true);
            }
        }
        let c2 = ctrl.clone();
        let finish = move |r: Result<serde_json::Value>| {
            if !shown {
                unsafe {
                    let _ = c2.SetIsVisible(false);
                }
            }
            let _ = tx.send(r.and_then(|v| v["data"].as_str().map(str::to_string).ok_or_else(|| "no picture".to_string())));
        };
        let core2 = core.clone();
        unsafe {
            if full {
                cdp(&core, "Page.getLayoutMetrics", serde_json::json!({}), move |r| match r {
                    Ok(m) => {
                        let size = if m["cssContentSize"].is_object() { &m["cssContentSize"] } else { &m["contentSize"] };
                        let w = size["width"].as_f64().unwrap_or(1280.0).clamp(1.0, 8192.0);
                        // a taller picture than this is more than the graphics card draws in one piece
                        let h = size["height"].as_f64().unwrap_or(800.0).clamp(1.0, 16384.0);
                        let p = serde_json::json!({ "format": "png", "captureBeyondViewport": true, "clip": { "x": 0, "y": 0, "width": w, "height": h, "scale": 1 } });
                        cdp(&core2, "Page.captureScreenshot", p, finish);
                    }
                    Err(e) => finish(Err(e)),
                });
            } else {
                cdp(&core, "Page.captureScreenshot", serde_json::json!({ "format": "png" }), finish);
            }
        }
    })
    .await
}

/// Runs the app's own script in a tab's page and gives back what it comes to (a promise is waited for), as JSON.
/// Only the app's pages send scripts (the translator, the helper); a page never does.
#[tauri::command]
pub async fn browser_eval(app: AppHandle, id: u32, js: String) -> Result<serde_json::Value, String> {
    on_ui(&app, move |app, tx| {
        let Some((_, core)) = ready_view(app, id) else {
            let _ = tx.send(Err("no page".into()));
            return;
        };
        let p = serde_json::json!({ "expression": js, "awaitPromise": true, "returnByValue": true });
        unsafe {
            cdp(&core, "Runtime.evaluate", p, move |r| {
                let _ = tx.send(r.and_then(|v| {
                    if let Some(e) = v.get("exceptionDetails") {
                        let msg = e.pointer("/exception/description").or_else(|| e.get("text")).and_then(|m| m.as_str()).unwrap_or("script error");
                        return Err(msg.lines().next().unwrap_or("script error").to_string());
                    }
                    Ok(v.pointer("/result/value").cloned().unwrap_or(serde_json::Value::Null))
                }));
            });
        }
    })
    .await
}

/// The Assistant's clicks, typing, keys and wheel on a tab's page, one after another, as the person's own input.
#[tauri::command]
pub async fn browser_input(app: AppHandle, id: u32, steps: Vec<super::input::Step>) -> Result<(), String> {
    let mut list = std::collections::VecDeque::new();
    for s in &steps {
        list.extend(super::input::calls(s)?);
    }
    on_ui(&app, move |app, tx| {
        let Some((_, core)) = ready_view(app, id) else {
            let _ = tx.send(Err("no page".into()));
            return;
        };
        fn next(core: ICoreWebView2, mut list: std::collections::VecDeque<(&'static str, serde_json::Value)>, tx: mpsc::Sender<Result<(), String>>) {
            let Some((method, params)) = list.pop_front() else {
                let _ = tx.send(Ok(()));
                return;
            };
            let c2 = core.clone();
            unsafe {
                cdp(&core, method, params, move |r| match r {
                    Ok(_) => next(c2, list, tx),
                    Err(e) => {
                        let _ = tx.send(Err(e));
                    }
                });
            }
        }
        next(core, list, tx);
    })
    .await
}

/// A JPEG (base64) of a part of what the page shows: `x, y, w, h` in the page's CSS pixels from the top left of what
/// shows, `scale` times as big. For a picture the page will not hand over (from another site, drawn on a canvas).
#[tauri::command]
pub async fn browser_clip(app: AppHandle, id: u32, x: f64, y: f64, w: f64, h: f64, scale: f64) -> Result<String, String> {
    on_ui(&app, move |app, tx| {
        let Some((_, core)) = ready_view(app, id) else {
            let _ = tx.send(Err("no page".into()));
            return;
        };
        let core2 = core.clone();
        unsafe {
            // the clip is counted from the top of the page: add how far it is scrolled
            cdp(&core, "Page.getLayoutMetrics", serde_json::json!({}), move |r| {
                let m = match r {
                    Ok(m) => m,
                    Err(e) => return void(tx.send(Err(e))),
                };
                let vp = if m["cssVisualViewport"].is_object() { &m["cssVisualViewport"] } else { &m["visualViewport"] };
                let (sx, sy) = (vp["pageX"].as_f64().unwrap_or(0.0), vp["pageY"].as_f64().unwrap_or(0.0));
                let clip = serde_json::json!({ "x": x + sx, "y": y + sy, "width": w.max(1.0), "height": h.max(1.0), "scale": scale.clamp(0.1, 4.0) });
                let p = serde_json::json!({ "format": "jpeg", "quality": 92, "clip": clip });
                cdp(&core2, "Page.captureScreenshot", p, move |r| {
                    let _ = tx.send(r.and_then(|v| v["data"].as_str().map(str::to_string).ok_or_else(|| "no picture".to_string())));
                });
            });
        }
    })
    .await
}
fn void<T>(_: T) {}

/// The page's text for an AI client: its title, address, main text without menus, and its links (`max` characters
/// of text at most). Read by the app's own script; a client never sends one.
const READ_JS: &str = r#"(()=>{const max=__MAX__;const root=document.querySelector('main,article,[role=main]')||document.body;if(!root)return{title:document.title,url:location.href,text:'',truncated:false,links:[]};const c=root.cloneNode(true);c.querySelectorAll('nav,header,footer,aside,script,style,noscript,template,svg,iframe,form,button,[role=navigation],[role=banner],[role=contentinfo],[aria-hidden=true],[hidden]').forEach(e=>e.remove());c.querySelectorAll('p,div,li,h1,h2,h3,h4,h5,h6,tr,br,section,article,pre,blockquote,dt,dd,figcaption').forEach(e=>e.append('\n'));const text=(c.textContent||'').replace(/[ \t ]+/g,' ').replace(/ ?\n ?/g,'\n').replace(/\n{3,}/g,'\n\n').trim();const seen=new Set(),links=[];for(const a of root.querySelectorAll('a[href]')){const u=a.href;if(!/^https?:/i.test(u)||seen.has(u))continue;seen.add(u);links.push({text:(a.innerText||a.title||'').replace(/\s+/g,' ').trim().slice(0,120),url:u});if(links.length>=200)break}return{title:document.title,url:location.href,text:text.slice(0,max),truncated:text.length>max,links}})()"#;

#[tauri::command]
pub async fn browser_read(app: AppHandle, id: u32, max: usize) -> Result<serde_json::Value, String> {
    on_ui(&app, move |app, tx| {
        let Some((_, core)) = ready_view(app, id) else {
            let _ = tx.send(Err("no page".into()));
            return;
        };
        let js = READ_JS.replace("__MAX__", &max.clamp(1000, 200_000).to_string());
        let tx2 = tx.clone();
        let r = unsafe {
            core.ExecuteScript(
                &HSTRING::from(js),
                &ExecuteScriptCompletedHandler::create(Box::new(move |hr, json| {
                    let _ = tx2.send(hr.map_err(|e| e.to_string()).and_then(|_| serde_json::from_str(&json).map_err(err)));
                    Ok(())
                })),
            )
        };
        if let Err(e) = r {
            let _ = tx.send(Err(e.to_string()));
        }
    })
    .await
}

// ------------------------------------------------------------ extensions

use super::extensions::{self, ExtInfo};

/// The browser's profile, where extensions live: from any page that is not private, or from a hidden page of its own
/// when none is open yet.
fn profile7(app: &AppHandle) -> Result<ICoreWebView2Profile7> {
    let open = with_ui(|u| u.tabs.values().find(|t| !t.private && t.view.is_some()).and_then(|t| t.view.as_ref().map(|v| v.1.clone()))).flatten();
    let core = match open {
        Some(c) => c,
        None => match with_ui(|u| u.keeper.clone()).flatten() {
            Some(k) => unsafe { k.CoreWebView2() }.map_err(err)?,
            None => {
                let env = environment(app)?;
                let parent = main_hwnd(app)?;
                let (tx, rx) = mpsc::channel();
                let handler = CreateCoreWebView2ControllerCompletedHandler::create(Box::new(move |hr, c| {
                    let _ = tx.send(hr.and_then(|_| c.ok_or_else(|| windows::core::Error::from(windows::Win32::Foundation::E_POINTER))));
                    Ok(())
                }));
                unsafe {
                    let env10: ICoreWebView2Environment10 = env.cast().map_err(err)?;
                    let opts = env10.CreateCoreWebView2ControllerOptions().map_err(err)?;
                    opts.SetIsInPrivateModeEnabled(false).map_err(err)?;
                    env10.CreateCoreWebView2ControllerWithOptions(parent, &opts, &handler).map_err(err)?;
                }
                let ctrl = wait_with_pump(rx).map_err(err)?.map_err(err)?;
                unsafe {
                    let _ = ctrl.SetIsVisible(false);
                }
                with_ui(|u| u.keeper = Some(ctrl.clone()));
                unsafe { ctrl.CoreWebView2() }.map_err(err)?
            }
        },
    };
    unsafe { core.cast::<ICoreWebView2_13>().and_then(|c| c.Profile()).and_then(|p| p.cast::<ICoreWebView2Profile7>()) }
        .map_err(|_| "this WebView2 has no extensions: update Microsoft Edge WebView2 Runtime".to_string())
}

fn ext_info(app: &AppHandle, e: &ICoreWebView2BrowserExtension, lang: &str) -> ExtInfo {
    let (id, name, on) = unsafe { (pwstr(|p| e.Id(p)), pwstr(|p| e.Name(p)), flag(|b| e.IsEnabled(b))) };
    let reg = extensions::registry(app);
    let dir = reg.get(&id).cloned();
    ExtInfo::of(id, name, on, dir.as_ref(), lang)
}

/// Runs `f` with every extension in the profile.
fn with_exts(app: &AppHandle, tx: mpsc::Sender<Result<serde_json::Value>>, f: impl FnOnce(&AppHandle, Vec<ICoreWebView2BrowserExtension>, mpsc::Sender<Result<serde_json::Value>>) + 'static) {
    let p = match profile7(app) {
        Ok(p) => p,
        Err(e) => {
            let _ = tx.send(Err(e));
            return;
        }
    };
    let a = app.clone();
    let tx2 = tx.clone();
    let r = unsafe {
        p.GetBrowserExtensions(&ProfileGetBrowserExtensionsCompletedHandler::create(Box::new(move |hr, list| {
            match hr.map_err(|e| e.to_string()).and_then(|_| list.ok_or_else(|| "no list".to_string())) {
                Ok(list) => {
                    let mut n = 0u32;
                    let _ = list.Count(&mut n);
                    let all = (0..n).filter_map(|i| list.GetValueAtIndex(i).ok()).collect();
                    f(&a, all, tx2);
                }
                Err(e) => {
                    let _ = tx2.send(Err(e));
                }
            }
            Ok(())
        })))
    };
    if let Err(e) = r {
        let _ = tx.send(Err(e.to_string()));
    }
}

fn find_ext(all: Vec<ICoreWebView2BrowserExtension>, id: &str) -> Option<ICoreWebView2BrowserExtension> {
    all.into_iter().find(|e| unsafe { pwstr(|p| e.Id(p)) } == id)
}

/// The extensions in the browser's profile.
#[tauri::command]
pub async fn browser_ext_list(app: AppHandle, lang: String) -> Result<serde_json::Value> {
    on_ui(&app, move |app, tx| {
        with_exts(app, tx, move |app, all, tx| {
            let list: Vec<ExtInfo> = all.iter().map(|e| ext_info(app, e, &lang)).collect();
            let _ = tx.send(serde_json::to_value(list).map_err(err));
        })
    })
    .await
}

/// Installs an extension: `kind` "dir" (an unpacked folder), "crx" (a .crx file) or "store" (a Chrome Web Store
/// address or id). It is copied into the browser's folder first and loaded from there.
#[tauri::command]
pub async fn browser_ext_install(app: AppHandle, kind: String, value: String, lang: String) -> Result<serde_json::Value> {
    let a = app.clone();
    let folder = tauri::async_runtime::spawn_blocking(move || -> Result<PathBuf> {
        match kind.as_str() {
            "dir" => extensions::from_folder(&a, std::path::Path::new(&value)),
            "crx" => extensions::from_crx(&a, &std::fs::read(&value).map_err(err)?),
            "store" => {
                let id = extensions::store_id(&value).ok_or("not a Chrome Web Store address")?;
                extensions::from_crx(&a, &extensions::fetch_store(&id)?)
            }
            _ => Err("unknown kind".into()),
        }
    })
    .await
    .map_err(err)??;
    on_ui(&app, move |app, tx| {
        let p = match profile7(app) {
            Ok(p) => p,
            Err(e) => {
                let _ = tx.send(Err(e));
                return;
            }
        };
        let a = app.clone();
        let tx2 = tx.clone();
        let f2 = folder.clone();
        let r = unsafe {
            p.AddBrowserExtension(
                &HSTRING::from(folder.as_os_str()),
                &ProfileAddBrowserExtensionCompletedHandler::create(Box::new(move |hr, ext| {
                    let out = hr.map_err(|e| e.to_string()).and_then(|_| ext.ok_or_else(|| "no extension".to_string())).map(|ext| {
                        let id = pwstr(|p| ext.Id(p));
                        let mut reg = extensions::registry(&a);
                        // the same extension installed again: its old copy goes
                        if let Some(old) = reg.insert(id, f2.clone()).filter(|o| *o != f2) {
                            if old.starts_with(extensions::dir(&a)) {
                                let _ = std::fs::remove_dir_all(old);
                            }
                        }
                        extensions::set_registry(&a, &reg);
                        ext_info(&a, &ext, &lang)
                    });
                    if out.is_err() && !extensions::registry(&a).values().any(|d| *d == f2) {
                        let _ = std::fs::remove_dir_all(&f2);
                    }
                    let _ = tx2.send(out.and_then(|i| serde_json::to_value(i).map_err(err)));
                    Ok(())
                })),
            )
        };
        if let Err(e) = r {
            let _ = tx.send(Err(e.to_string()));
        }
    })
    .await
}

/// Turns an extension on or off (it stays installed).
#[tauri::command]
pub async fn browser_ext_enable(app: AppHandle, id: String, on: bool) -> Result<serde_json::Value> {
    on_ui(&app, move |app, tx| {
        with_exts(app, tx, move |_, all, tx| {
            let Some(e) = find_ext(all, &id) else {
                let _ = tx.send(Err("no such extension".into()));
                return;
            };
            let tx2 = tx.clone();
            let r = unsafe {
                e.Enable(
                    on,
                    &BrowserExtensionEnableCompletedHandler::create(Box::new(move |hr| {
                        let _ = tx2.send(hr.map(|_| serde_json::Value::Null).map_err(|e| e.to_string()));
                        Ok(())
                    })),
                )
            };
            if let Err(e) = r {
                let _ = tx.send(Err(e.to_string()));
            }
        })
    })
    .await
}

/// Removes an extension from the profile and its copy from the browser's folder.
#[tauri::command]
pub async fn browser_ext_remove(app: AppHandle, id: String) -> Result<serde_json::Value> {
    on_ui(&app, move |app, tx| {
        with_exts(app, tx, move |app, all, tx| {
            let Some(e) = find_ext(all, &id) else {
                let _ = tx.send(Err("no such extension".into()));
                return;
            };
            let a = app.clone();
            let tx2 = tx.clone();
            let r = unsafe {
                e.Remove(&BrowserExtensionRemoveCompletedHandler::create(Box::new(move |hr| {
                    if hr.is_ok() {
                        let mut reg = extensions::registry(&a);
                        if let Some(d) = reg.remove(&id) {
                            if d.starts_with(extensions::dir(&a)) {
                                let _ = std::fs::remove_dir_all(d);
                            }
                            extensions::set_registry(&a, &reg);
                        }
                    }
                    let _ = tx2.send(hr.map(|_| serde_json::Value::Null).map_err(|e| e.to_string()));
                    Ok(())
                })))
            };
            if let Err(e) = r {
                let _ = tx.send(Err(e.to_string()));
            }
        })
    })
    .await
}

/// Everything a tab listens to.
fn hook(app: &AppHandle, id: u32, ctrl: &ICoreWebView2Controller, core: &ICoreWebView2, env: &ICoreWebView2Environment) -> windows::core::Result<()> {
    let mut tok = 0i64;
    unsafe {
        // the app's own hosts answer nothing to a page (asset.localhost would read any file on disk)
        for h in INTERNAL_HOSTS {
            for scheme in ["http", "https"] {
                filter(core, &format!("{scheme}://{h}/*"), true)?;
            }
        }
        if super::adblock::active() {
            ad_filter(id, core, true);
        }
        youtube_ads(id, core);
        let env2 = env.clone();
        let a = app.clone();
        core.add_WebResourceRequested(
            &WebResourceRequestedEventHandler::create(Box::new(move |sender, args| {
                let Some(args) = args else { return Ok(()) };
                let req = args.Request()?;
                let uri = pwstr(|p| req.Uri(p));
                let mut cut = is_internal(&uri);
                if !cut && super::adblock::active() {
                    let mut ctx = COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL;
                    let _ = args.ResourceContext(&mut ctx);
                    // a document that is not the tab's own address is a frame inside the page
                    let own = ctx == COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT
                        && with_ui(|u| u.tabs.get(&id).is_some_and(|t| t.nav_uri == uri)).unwrap_or(true);
                    let kind = if own { "document" } else { super::adblock::request_type(context_name(ctx)) };
                    let page = sender.map(|c| pwstr(|p| c.Source(p))).unwrap_or_default();
                    let method = pwstr(|p| req.Method(p));
                    if super::adblock::blocks(&uri, &page, kind, &method) {
                        cut = true;
                        count_blocked(&a, id);
                    }
                }
                if cut {
                    let r = env2.CreateWebResourceResponse(None, 403, &HSTRING::from("Forbidden"), &HSTRING::new())?;
                    args.SetResponse(&r)?;
                }
                Ok(())
            })),
            &mut tok,
        )?;

        // the app's own items at the end of a page's right-click menu (to the Downloader, Paint and the video project)
        if let (Ok(c11), Ok(env9)) = (core.cast::<ICoreWebView2_11>(), env.cast::<ICoreWebView2Environment9>()) {
            let a = app.clone();
            let core_m = core.clone();
            c11.add_ContextMenuRequested(
                &ContextMenuRequestedEventHandler::create(Box::new(move |_, args| {
                    let Some(args) = args else { return Ok(()) };
                    let _ = own_menu(&a, id, &core_m, &env9, &args);
                    Ok(())
                })),
                &mut tok,
            )?;
        }

        // what the blocker hides on the page: once its document is read, and again when it has loaded
        if let Ok(c2) = core.cast::<ICoreWebView2_2>() {
            c2.add_DOMContentLoaded(
                &DOMContentLoadedEventHandler::create(Box::new(move |sender, _| {
                    if let Some(c) = sender {
                        cosmetic(&c);
                    }
                    Ok(())
                })),
                &mut tok,
            )?;
        }

        let a = app.clone();
        core.add_NavigationStarting(
            &NavigationStartingEventHandler::create(Box::new(move |sender, args| {
                let (Some(core), Some(args)) = (sender, args) else { return Ok(()) };
                let uri = pwstr(|p| args.Uri(p));
                let lower = uri.to_ascii_lowercase();
                let mut stop = is_internal(&uri);
                if lower.starts_with("file:") {
                    // typed in the address bar, or from a local page; never from a site
                    let from_file = pwstr(|p| core.Source(p)).to_ascii_lowercase().starts_with("file:");
                    let typed = with_ui(|u| u.tabs.get_mut(&id).map(|t| std::mem::take(&mut t.file_ok))).flatten().unwrap_or(false);
                    stop |= !(typed || from_file);
                }
                if stop {
                    args.SetCancel(true)?;
                    return Ok(());
                }
                let redirected = flag(|b| args.IsRedirected(b));
                with_ui(|u| {
                    if let Some(t) = u.tabs.get_mut(&id) {
                        t.nav_uri = uri.clone();
                        if !redirected {
                            t.blocked = 0;
                        }
                        t.loading = true;
                        // a new site: what was let through for the old one does not carry over
                        if !t.cert_ok.contains(&host_of_url(&uri)) {
                            t.warned = false;
                        }
                        t.media = false;
                    }
                });
                send_tab(&a, id);
                Ok(())
            })),
            &mut tok,
        )?;

        let a = app.clone();
        core.add_ContentLoading(
            &ContentLoadingEventHandler::create(Box::new(move |_, _| {
                with_ui(|u| u.tabs.get_mut(&id).map(|t| t.loading = true));
                send_tab(&a, id);
                Ok(())
            })),
            &mut tok,
        )?;

        let a = app.clone();
        core.add_NavigationCompleted(
            &NavigationCompletedEventHandler::create(Box::new(move |sender, _| {
                with_ui(|u| u.tabs.get_mut(&id).map(|t| t.loading = false));
                if let Some(c) = sender {
                    cosmetic(&c);
                }
                send_tab(&a, id);
                Ok(())
            })),
            &mut tok,
        )?;

        let a = app.clone();
        core.add_SourceChanged(
            &SourceChangedEventHandler::create(Box::new(move |_, _| {
                send_tab(&a, id);
                Ok(())
            })),
            &mut tok,
        )?;
        let a = app.clone();
        core.add_HistoryChanged(
            &HistoryChangedEventHandler::create(Box::new(move |_, _| {
                send_tab(&a, id);
                Ok(())
            })),
            &mut tok,
        )?;
        let a = app.clone();
        core.add_DocumentTitleChanged(
            &DocumentTitleChangedEventHandler::create(Box::new(move |_, _| {
                send_tab(&a, id);
                Ok(())
            })),
            &mut tok,
        )?;

        let a = app.clone();
        core.add_ContainsFullScreenElementChanged(
            &ContainsFullScreenElementChangedEventHandler::create(Box::new(move |sender, _| {
                let on = sender.map(|c| flag(|b| c.ContainsFullScreenElement(b))).unwrap_or(false);
                send(&a, "browser://fullscreen", serde_json::json!({ "id": id, "on": on }));
                send_tab(&a, id);
                Ok(())
            })),
            &mut tok,
        )?;

        let a = app.clone();
        core.add_WindowCloseRequested(
            &WindowCloseRequestedEventHandler::create(Box::new(move |_, _| {
                send(&a, "browser://close", serde_json::json!({ "id": id }));
                Ok(())
            })),
            &mut tok,
        )?;

        // what the person presses on the page, for telling their pop-ups from a page's own (`pressed_for`)
        core.AddScriptToExecuteOnDocumentCreated(
            &HSTRING::from(CLICK_JS),
            &AddScriptToExecuteOnDocumentCreatedCompletedHandler::create(Box::new(|_, _| Ok(()))),
        )?;
        core.add_WebMessageReceived(
            &WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let json = pwstr(|p| args.WebMessageAsJson(p));
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&json) {
                    if v.get("nvPress").is_some() {
                        let link = v.get("link").and_then(|x| x.as_str()).unwrap_or("").chars().take(2048).collect::<String>();
                        let ctl = v.get("ctl").and_then(|x| x.as_bool()).unwrap_or(false);
                        with_ui(|u| u.tabs.get_mut(&id).map(|t| t.click = Some((Instant::now(), link, ctl))));
                    }
                }
                Ok(())
            })),
            &mut tok,
        )?;

        // window.open and target=_blank: a new tab after a click (kept as the page's window, so sign-in windows
        // work); by itself, a page only gets "pop-up blocked"
        let a = app.clone();
        core.add_NewWindowRequested(
            &NewWindowRequestedEventHandler::create(Box::new(move |w, args| {
                let Some(args) = args else { return Ok(()) };
                let uri = pwstr(|p| args.Uri(p));
                if !flag(|b| args.IsUserInitiated(b)) {
                    args.SetHandled(true)?;
                    send(&a, "browser://popup", serde_json::json!({ "id": id, "url": uri }));
                    return Ok(());
                }
                // with the blocker on, a window to another site after a click may be an ad the page opens on any click
                let opener = w.as_ref().map(|w| pwstr(|p| w.Source(p))).unwrap_or_default();
                let guard = super::adblock::guards(&opener) && uri.starts_with("http") && !super::adblock::same_site(&uri, &opener);
                if guard && super::adblock::blocks_popup(&uri, &opener) {
                    args.SetHandled(true)?;
                    send(&a, "browser://popup", serde_json::json!({ "id": id, "url": uri }));
                    return Ok(());
                }
                if guard && !pressed_for(id, &uri) {
                    args.SetHandled(true)?;
                    send(&a, "browser://popup", serde_json::json!({ "id": id, "url": uri }));
                    return Ok(());
                }
                let deferral = args.GetDeferral()?;
                let req = NEXT_REQ.fetch_add(1, Ordering::Relaxed);
                with_ui(|u| u.popups.insert(req, (id, args.clone(), deferral)));
                let _ = later(&a, move |app| open_popup(app, req));
                Ok(())
            })),
            &mut tok,
        )?;

        let a = app.clone();
        core.add_PermissionRequested(
            &PermissionRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let uri = pwstr(|p| args.Uri(p));
                let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                args.PermissionKind(&mut kind)?;
                let kind = permission_name(kind);
                let origin = origin_of(&uri);
                // our own list keeps what was remembered, so it shows and is removed in one place
                if let Ok(a3) = args.cast::<ICoreWebView2PermissionRequestedEventArgs3>() {
                    let _ = a3.SetSavesInProfile(false);
                }
                if let Some(allow) = perm_get(&a, &origin, kind) {
                    args.SetState(if allow { COREWEBVIEW2_PERMISSION_STATE_ALLOW } else { COREWEBVIEW2_PERMISSION_STATE_DENY })?;
                    if allow {
                        granted(&a, id, kind);
                    }
                    return Ok(());
                }
                let deferral = args.GetDeferral()?;
                let req = NEXT_REQ.fetch_add(1, Ordering::Relaxed);
                with_ui(|u| u.perms.insert(req, (id, args.clone(), deferral)));
                send(&a, "browser://permission", serde_json::json!({ "req": req, "id": id, "origin": origin, "kind": kind }));
                Ok(())
            })),
            &mut tok,
        )?;

        if let Ok(c8) = core.cast::<ICoreWebView2_8>() {
            let a = app.clone();
            c8.add_IsDocumentPlayingAudioChanged(
                &IsDocumentPlayingAudioChangedEventHandler::create(Box::new(move |_, _| {
                    send_tab(&a, id);
                    Ok(())
                })),
                &mut tok,
            )?;
            let a = app.clone();
            c8.add_IsMutedChanged(
                &IsMutedChangedEventHandler::create(Box::new(move |_, _| {
                    send_tab(&a, id);
                    Ok(())
                })),
                &mut tok,
            )?;
        }

        if let Ok(c15) = core.cast::<ICoreWebView2_15>() {
            let a = app.clone();
            c15.add_FaviconChanged(
                &FaviconChangedEventHandler::create(Box::new(move |sender, _| {
                    let Some(c15) = sender.and_then(|s| s.cast::<ICoreWebView2_15>().ok()) else { return Ok(()) };
                    let a2 = a.clone();
                    c15.GetFavicon(
                        COREWEBVIEW2_FAVICON_IMAGE_FORMAT_PNG,
                        &GetFaviconCompletedHandler::create(Box::new(move |hr, stream| {
                            let bytes = if hr.is_ok() { stream.map(|s| read_stream(&s)).unwrap_or_default() } else { Vec::new() };
                            let icon = if bytes.is_empty() { String::new() } else { format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(&bytes)) };
                            with_ui(|u| u.tabs.get_mut(&id).map(|t| t.favicon = icon));
                            send_tab(&a2, id);
                            Ok(())
                        })),
                    )?;
                    Ok(())
                })),
                &mut tok,
            )?;
        }

        // a certificate the browser does not trust: our own warning page; "open anyway" holds for that site until
        // the tab closes
        if let Ok(c14) = core.cast::<ICoreWebView2_14>() {
            let a = app.clone();
            c14.add_ServerCertificateErrorDetected(
                &ServerCertificateErrorDetectedEventHandler::create(Box::new(move |_, args| {
                    let Some(args) = args else { return Ok(()) };
                    let uri = pwstr(|p| args.RequestUri(p));
                    let host = host_of_url(&uri);
                    let ok = with_ui(|u| {
                        let t = u.tabs.get_mut(&id)?;
                        if t.cert_ok.contains(&host) {
                            t.warned = true;
                            Some(true)
                        } else {
                            t.cert_url = uri.clone();
                            Some(false)
                        }
                    })
                    .flatten()
                    .unwrap_or(false);
                    let mut status = COREWEBVIEW2_WEB_ERROR_STATUS::default();
                    let _ = args.ErrorStatus(&mut status);
                    args.SetAction(if ok { COREWEBVIEW2_SERVER_CERTIFICATE_ERROR_ACTION_ALWAYS_ALLOW } else { COREWEBVIEW2_SERVER_CERTIFICATE_ERROR_ACTION_CANCEL })?;
                    if !ok {
                        send(&a, "browser://cert", serde_json::json!({ "id": id, "url": uri, "host": host, "error": status.0 }));
                    }
                    Ok(())
                })),
                &mut tok,
            )?;
        }

        if let Ok(c4) = core.cast::<ICoreWebView2_4>() {
            let a = app.clone();
            c4.add_DownloadStarting(
                &DownloadStartingEventHandler::create(Box::new(move |_, args| {
                    if let Some(args) = args {
                        if let Err(e) = start_download(&a, id, &args) {
                            crate::elog!("browser: download not started: {e}");
                        }
                    }
                    Ok(())
                })),
                &mut tok,
            )?;
        }

        // the browser's keys while the page has focus (WebView2 gets them, not the app's page)
        let a = app.clone();
        ctrl.add_AcceleratorKeyPressed(
            &AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut kind = COREWEBVIEW2_KEY_EVENT_KIND::default();
                args.KeyEventKind(&mut kind)?;
                if kind != COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN && kind != COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN {
                    return Ok(());
                }
                let mut vk = 0u32;
                args.VirtualKey(&mut vk)?;
                let down = |k: u16| GetKeyState(k as i32) < 0;
                let Some((what, take)) = key_action(vk, down(VK_CONTROL.0), down(VK_SHIFT.0), down(VK_MENU.0)) else { return Ok(()) };
                let mut status = COREWEBVIEW2_PHYSICAL_KEY_STATUS::default();
                let _ = args.PhysicalKeyStatus(&mut status);
                let repeat = status.WasKeyDown.as_bool();
                if take {
                    args.SetHandled(true)?;
                }
                if !repeat || what.starts_with("zoom") || what.ends_with("Tab") {
                    send(&a, "browser://key", serde_json::json!({ "id": id, "key": what }));
                }
                Ok(())
            })),
            &mut tok,
        )?;

        let a = app.clone();
        ctrl.add_ZoomFactorChanged(
            &ZoomFactorChangedEventHandler::create(Box::new(move |_, _| {
                send_tab(&a, id);
                Ok(())
            })),
            &mut tok,
        )?;
    }
    Ok(())
}

/// YouTube's ads come from its own servers with the video, so no rule on requests reaches them: as uBlock Origin
/// does, the player's answers lose their ads (`adPlacements`, `adSlots`, `playerAds`) as the page reads them, and an
/// ad that still plays is muted, run to its end and skipped.
const YT_JS: &str = r#"(()=>{if(!/(^|\.)youtube\.com$/.test(location.hostname)||window.__nvYt)return;window.__nvYt=1;const K=['adPlacements','adSlots','playerAds'];const cut=o=>{try{if(o&&typeof o==='object'){for(const k of K)if(k in o)delete o[k];const r=o.playerResponse;if(r&&typeof r==='object')for(const k of K)if(k in r)delete r[k]}}catch{}return o};const P=JSON.parse;JSON.parse=function(t,r){return cut(P.call(this,t,r))};const J=Response.prototype.json;Response.prototype.json=function(){return J.call(this).then(cut)};let v0;try{Object.defineProperty(window,'ytInitialPlayerResponse',{configurable:true,get(){return v0},set(x){v0=cut(x)}})}catch{}let was=null;setInterval(()=>{const p=document.getElementById('movie_player');const v=p&&p.querySelector('video');if(!v)return;if(p.classList.contains('ad-showing')||p.classList.contains('ad-interrupting')){if(!was)was={m:v.muted};v.muted=true;if(isFinite(v.duration)&&v.duration>0&&v.currentTime<v.duration-0.1)v.currentTime=v.duration-0.05;for(const b of p.querySelectorAll('.ytp-skip-ad-button,.ytp-ad-skip-button,.ytp-ad-skip-button-modern'))b.click()}else if(was){v.muted=was.m;was=null}},250)})()"#;

/// `YT_JS` set for the tab's documents while the blocker looks after YouTube, taken off when not. Done when the tab is
/// made and when the blocker or its exception for YouTube changes: set as a page starts, it comes too late for it.
fn youtube_ads(id: u32, core: &ICoreWebView2) {
    let want = super::adblock::guards("https://www.youtube.com/");
    let had = with_ui(|u| u.tabs.get(&id).map(|t| t.yt_js.clone())).flatten().flatten();
    match (want, had) {
        (true, None) => {
            with_ui(|u| u.tabs.get_mut(&id).map(|t| t.yt_js = Some(String::new())));
            let r = unsafe {
                core.AddScriptToExecuteOnDocumentCreated(
                    &HSTRING::from(YT_JS),
                    &AddScriptToExecuteOnDocumentCreatedCompletedHandler::create(Box::new(move |hr, sid| {
                        with_ui(|u| u.tabs.get_mut(&id).map(|t| t.yt_js = if hr.is_ok() { Some(sid) } else { None }));
                        Ok(())
                    })),
                )
            };
            if r.is_err() {
                with_ui(|u| u.tabs.get_mut(&id).map(|t| t.yt_js = None));
            }
        }
        (false, Some(sid)) if !sid.is_empty() => {
            if unsafe { core.RemoveScriptToExecuteOnDocumentCreated(&HSTRING::from(sid.as_str())) }.is_ok() {
                with_ui(|u| u.tabs.get_mut(&id).map(|t| t.yt_js = None));
            }
        }
        _ => {}
    }
}

/// Tells the app what the person presses on a page, before the page's own handlers run (the press comes before the
/// click a pop-up is opened from): the link's address, or that it is a control (a button, a field, a menu item).
const CLICK_JS: &str = r#"(()=>{if(window.top!==window)return;const w=window.chrome&&window.chrome.webview;if(!w)return;const f=e=>{let t=e.composedPath?e.composedPath()[0]:e.target;if(t&&t.nodeType!==1)t=t.parentElement;let link='',ctl=false;if(t&&t.closest){const a=t.closest('a[href]');if(a){const h=(a.getAttribute('href')||'').trim();if(h&&h[0]!=='#'&&!/^javascript:/i.test(h)){try{link=new URL(a.href,location.href).href}catch{}}else ctl=true}else ctl=!!t.closest('button,input,select,textarea,label,summary,[role=button],[role=link],[role=menuitem],[role=tab],[role=option]')}try{w.postMessage({nvPress:1,link,ctl})}catch{}};addEventListener('pointerdown',f,true);addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' ')f(e)},true)})()"#;

/// With the blocker on, a window to another site that a click opens is let through when the click was on what opens
/// it: a link to it (or to its site), or a control. A link to somewhere else, or a press on no control at all, is a
/// page that opens an ad on any click. Nothing heard from the page (its script did not run): let through.
fn pressed_for(id: u32, uri: &str) -> bool {
    let Some((at, link, ctl)) = with_ui(|u| u.tabs.get(&id).and_then(|t| t.click.clone())).flatten() else { return true };
    if at.elapsed() > Duration::from_secs(5) || ctl {
        return true;
    }
    !link.is_empty() && super::adblock::same_site(&link, uri)
}

/// A page's window.open after a click: becomes a tab right after its opener, keeping the page's handle to it.
fn open_popup(app: &AppHandle, req: u32) {
    let Some((opener, args, deferral)) = with_ui(|u| u.popups.remove(&req)).flatten() else { return };
    let private = with_ui(|u| u.tabs.get(&opener).map(|t| t.private)).flatten().unwrap_or(false);
    let made = add_tab(app, private, None, Some(opener)).and_then(|id| make_view(app, id).map(|v| (id, v)));
    unsafe {
        match made {
            Ok((id, (_, core))) => {
                let _ = args.SetNewWindow(&core);
                let _ = deferral.Complete();
                send_tab(app, id);
            }
            Err(e) => {
                crate::elog!("browser: no tab for a new window: {e}");
                let _ = args.SetHandled(true);
                let _ = deferral.Complete();
            }
        }
    }
}

// ------------------------------------------------------------ downloads

fn start_download(app: &AppHandle, tab: u32, args: &ICoreWebView2DownloadStartingEventArgs) -> Result<(), String> {
    let suggested = pwstr(|p| unsafe { args.ResultFilePath(p) });
    let name = Path::new(&suggested).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let opts = with_ui(|u| u.opts.clone()).ok_or("busy")?;
    let dir = match opts.dl_dir.filter(|d| d.is_dir()) {
        Some(d) => d,
        None => app.path().download_dir().map_err(err)?,
    };
    if !opts.dl_ask {
        let path = with_ui(|u| unique_path(&dir, &name, &u.taken)).ok_or("busy")?;
        return begin_download(app, tab, args, path);
    }
    // "ask every time": the download waits while the save dialog is open
    let deferral = unsafe { args.GetDeferral() }.map_err(err)?;
    let key = NEXT_REQ.fetch_add(1, Ordering::Relaxed);
    with_ui(|u| u.asking.insert(key, (tab, args.clone(), deferral)));
    let start = unique_path(&dir, &name, &HashSet::new());
    let file = start.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or(name);
    let a = app.clone();
    use tauri_plugin_dialog::DialogExt;
    app.dialog().file().set_directory(&dir).set_file_name(file).save_file(move |picked| {
        let path = picked.and_then(|p| p.into_path().ok());
        let _ = later(&a, move |app| {
            let Some((tab, args, d)) = with_ui(|u| u.asking.remove(&key)).flatten() else { return };
            unsafe {
                match path {
                    Some(p) => {
                        if let Err(e) = begin_download(app, tab, &args, p) {
                            crate::elog!("browser: download not started: {e}");
                            let _ = args.SetCancel(true);
                        }
                    }
                    None => {
                        let _ = args.SetCancel(true);
                    }
                }
                let _ = d.Complete();
            }
        });
    });
    Ok(())
}

/// The download goes to `path` and shows in our panel.
fn begin_download(app: &AppHandle, tab: u32, args: &ICoreWebView2DownloadStartingEventArgs, path: PathBuf) -> Result<(), String> {
    with_ui(|u| u.taken.insert(path.clone()));
    unsafe {
        let op = args.DownloadOperation().map_err(err)?;
        args.SetResultFilePath(&HSTRING::from(path.as_os_str())).map_err(err)?;
        // our panel, not WebView2's
        args.SetHandled(true).map_err(err)?;
        let id = NEXT_DL.fetch_add(1, Ordering::Relaxed);
        let mut total = 0i64;
        let _ = op.TotalBytesToReceive(&mut total);
        let private = with_ui(|u| u.tabs.get(&tab).map(|t| t.private)).flatten().unwrap_or(false);
        let info = DownloadInfo {
            id,
            url: pwstr(|p| op.Uri(p)),
            path: path.to_string_lossy().to_string(),
            name: path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
            received: 0,
            total,
            state: "running".into(),
            reason: String::new(),
            private,
        };
        let mut tok = 0i64;
        let a = app.clone();
        op.add_BytesReceivedChanged(
            &BytesReceivedChangedEventHandler::create(Box::new(move |_, _| {
                let out = with_ui(|u| {
                    let d = u.downloads.get_mut(&id)?;
                    let _ = d.op.BytesReceived(&mut d.info.received);
                    let _ = d.op.TotalBytesToReceive(&mut d.info.total);
                    // a few times a second is enough for a progress bar
                    if d.sent.elapsed() < Duration::from_millis(250) {
                        return None;
                    }
                    d.sent = Instant::now();
                    Some(d.info.clone())
                })
                .flatten();
                if let Some(i) = out {
                    let _ = a.emit_to("main", "browser://download", i);
                }
                Ok(())
            })),
            &mut tok,
        )
        .map_err(err)?;
        let a = app.clone();
        op.add_StateChanged(
            &StateChangedEventHandler::create(Box::new(move |_, _| {
                download_changed(&a, id);
                Ok(())
            })),
            &mut tok,
        )
        .map_err(err)?;
        with_ui(|u| u.downloads.insert(id, Dl { op, info: info.clone(), path, sent: Instant::now() }));
        let _ = app.emit_to("main", "browser://download", info);
    }
    Ok(())
}

fn download_changed(app: &AppHandle, id: u32) {
    let out = with_ui(|u| {
        let d = u.downloads.get_mut(&id)?;
        unsafe {
            let mut st = COREWEBVIEW2_DOWNLOAD_STATE::default();
            let _ = d.op.State(&mut st);
            let _ = d.op.BytesReceived(&mut d.info.received);
            let _ = d.op.TotalBytesToReceive(&mut d.info.total);
            let mut why = COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON::default();
            let _ = d.op.InterruptReason(&mut why);
            d.info.state = match st {
                COREWEBVIEW2_DOWNLOAD_STATE_COMPLETED => "done",
                COREWEBVIEW2_DOWNLOAD_STATE_IN_PROGRESS => "running",
                _ if why == COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_USER_PAUSED => "paused",
                _ if why == COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_USER_CANCELED || why == COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_USER_SHUTDOWN => "cancelled",
                _ => "failed",
            }
            .into();
            d.info.reason = if d.info.state == "failed" { format!("{}", why.0) } else { String::new() };
        }
        let end = matches!(d.info.state.as_str(), "done" | "cancelled" | "failed");
        let info = d.info.clone();
        let path = d.path.clone();
        if end {
            u.taken.remove(&path);
            if info.state != "done" {
                // nothing half-written is left behind
                let _ = std::fs::remove_file(&path);
            }
        }
        Some(info)
    })
    .flatten();
    if let Some(i) = out {
        let _ = app.emit_to("main", "browser://download", i);
    }
}

// ------------------------------------------------------------ commands

/// A new tab; its page is made now when it has an address and is shown, else when it is first shown.
#[tauri::command]
pub async fn browser_new_tab(app: AppHandle, url: Option<String>, private: bool) -> Result<u32, String> {
    let url = url.filter(|u| !u.trim().is_empty());
    if let Some(u) = &url {
        if is_internal(u) {
            return Err("this address is the app's own".into());
        }
    }
    on_ui(&app, move |app, tx| {
        let r = add_tab(app, private, url, None);
        if let Ok(id) = r {
            send_tab(app, id);
        }
        let _ = tx.send(r);
    })
    .await
}

#[tauri::command]
pub fn browser_close_tab(app: AppHandle, id: u32) -> Result<(), String> {
    later(&app, move |_| {
        let Some((tab, perms, popups)) = with_ui(|u| {
            let tab = u.tabs.remove(&id)?;
            if u.shown == Some(id) {
                u.shown = None;
            }
            let perms: Vec<_> = u.perms.iter().filter(|(_, p)| p.0 == id).map(|(k, _)| *k).collect();
            let perms: Vec<_> = perms.into_iter().filter_map(|k| u.perms.remove(&k)).collect();
            let popups: Vec<_> = u.popups.iter().filter(|(_, p)| p.0 == id).map(|(k, _)| *k).collect();
            let popups: Vec<_> = popups.into_iter().filter_map(|k| u.popups.remove(&k)).collect();
            Some((tab, perms, popups))
        })
        .flatten() else {
            return;
        };
        unsafe {
            for (_, args, d) in perms {
                let _ = args.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY);
                let _ = d.Complete();
            }
            for (_, args, d) in popups {
                let _ = args.SetHandled(true);
                let _ = d.Complete();
            }
            if let Some((c, core)) = &tab.view {
                // "open anyway" ends with the tab
                if !tab.cert_ok.is_empty() {
                    if let Ok(c14) = core.cast::<ICoreWebView2_14>() {
                        let _ = c14.ClearServerCertificateErrorActions(&ClearServerCertificateErrorActionsCompletedHandler::create(Box::new(|_| Ok(()))));
                    }
                }
                let _ = c.Close();
            }
            let _ = DestroyWindow(tab.host);
        }
    })
}

/// Which tab shows (none: the Browser tab is hidden, or the tab has no page yet).
#[tauri::command]
pub fn browser_show(app: AppHandle, id: Option<u32>) -> Result<(), String> {
    later(&app, move |app| {
        with_ui(|u| u.shown = id);
        let mut woke = false;
        if let Some(id) = id {
            let wants = with_ui(|u| u.tabs.get(&id).is_some_and(|t| t.view.is_none() && t.first_url.is_some())).unwrap_or(false);
            if wants {
                open_first(app, id);
            }
            woke = with_ui(|u| u.tabs.get(&id).is_some_and(|t| t.asleep)).unwrap_or(false);
        }
        place(0);
        if let (true, Some(id)) = (woke, id) {
            send_tab(app, id);
        }
    })
}

fn open_first(app: &AppHandle, id: u32) {
    match make_view(app, id) {
        Ok((_, core)) => {
            if let Some(url) = with_ui(|u| u.tabs.get_mut(&id).and_then(|t| t.first_url.take())).flatten() {
                unsafe {
                    let _ = core.Navigate(&HSTRING::from(url));
                }
            }
            send_tab(app, id);
        }
        Err(e) => {
            crate::elog!("browser: page not made: {e}");
            send(app, "browser://failed", serde_json::json!({ "id": id, "error": e }));
        }
    }
}

/// The place the page keeps for the shown tab, in the window's pixels.
#[tauri::command]
pub fn browser_bounds(app: AppHandle, bounds: Bounds) -> Result<(), String> {
    later(&app, move |_| {
        with_ui(|u| u.bounds = (bounds.x, bounds.y, bounds.w.max(0), bounds.h.max(0)));
        place(0);
    })
}

#[tauri::command]
pub fn browser_navigate(app: AppHandle, id: u32, url: String) -> Result<(), String> {
    if is_internal(&url) {
        return Err("this address is the app's own".into());
    }
    later(&app, move |app| {
        let file = url.to_ascii_lowercase().starts_with("file:");
        let has = with_ui(|u| {
            let t = u.tabs.get_mut(&id)?;
            t.file_ok = file;
            t.warned = false;
            if t.view.is_none() {
                t.first_url = Some(url.clone());
            }
            Some(t.view.is_some())
        })
        .flatten();
        match has {
            Some(true) => {
                if let Some((_, core)) = view(id) {
                    unsafe {
                        let _ = core.Navigate(&HSTRING::from(url));
                    }
                }
            }
            Some(false) => {
                open_first(app, id);
                place(0);
            }
            None => {}
        }
    })
}

fn act(app: &AppHandle, id: u32, f: impl FnOnce(&ICoreWebView2Controller, &ICoreWebView2) -> windows::core::Result<()> + Send + 'static) -> Result<(), String> {
    later(app, move |_| {
        if let Some((c, core)) = view(id) {
            if let Err(e) = f(&c, &core) {
                crate::elog!("browser: {e}");
            }
        }
    })
}

#[tauri::command]
pub fn browser_back(app: AppHandle, id: u32) -> Result<(), String> {
    act(&app, id, |_, c| unsafe { c.GoBack() })
}
#[tauri::command]
pub fn browser_forward(app: AppHandle, id: u32) -> Result<(), String> {
    act(&app, id, |_, c| unsafe { c.GoForward() })
}
#[tauri::command]
pub fn browser_reload(app: AppHandle, id: u32, hard: bool) -> Result<(), String> {
    act(&app, id, move |_, c| unsafe {
        if hard {
            // past the cache: the DevTools protocol's reload
            let _ = c.CallDevToolsProtocolMethod(
                &HSTRING::from("Page.reload"),
                &HSTRING::from(r#"{"ignoreCache":true}"#),
                &CallDevToolsProtocolMethodCompletedHandler::create(Box::new(|_, _| Ok(()))),
            );
            Ok(())
        } else {
            c.Reload()
        }
    })
}
#[tauri::command]
pub fn browser_stop(app: AppHandle, id: u32) -> Result<(), String> {
    act(&app, id, |_, c| unsafe { c.Stop() })
}
#[tauri::command]
pub fn browser_zoom(app: AppHandle, id: u32, factor: f64) -> Result<(), String> {
    let f = factor.clamp(0.25, 5.0);
    act(&app, id, move |ctrl, _| unsafe { ctrl.SetZoomFactor(f) })
}
#[tauri::command]
pub fn browser_mute(app: AppHandle, id: u32, on: bool) -> Result<(), String> {
    act(&app, id, move |_, c| unsafe { c.cast::<ICoreWebView2_8>()?.SetIsMuted(on) })
}
#[tauri::command]
pub fn browser_print(app: AppHandle, id: u32) -> Result<(), String> {
    act(&app, id, |_, c| unsafe { c.cast::<ICoreWebView2_16>()?.ShowPrintUI(COREWEBVIEW2_PRINT_DIALOG_KIND_BROWSER) })
}
#[tauri::command]
pub fn browser_devtools(app: AppHandle, id: u32) -> Result<(), String> {
    act(&app, id, |_, c| unsafe { c.OpenDevToolsWindow() })
}
#[tauri::command]
pub fn browser_focus(app: AppHandle, id: u32) -> Result<(), String> {
    act(&app, id, |ctrl, _| unsafe { ctrl.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC) })
}

/// The whole window full screen (a site's video, F11); the page hides its bars itself.
#[tauri::command]
pub fn browser_fullscreen(app: AppHandle, on: bool) -> Result<(), String> {
    let w = app.get_webview_window("main").ok_or("no main window")?;
    w.set_fullscreen(on).map_err(err)
}

/// Find on the page: `step` 0 starts (empty text stops), 1 the next match, -1 the one before.
#[tauri::command]
pub fn browser_find(app: AppHandle, id: u32, text: String, case: bool, step: i32) -> Result<(), String> {
    later(&app, move |app| {
        let Some((_, core)) = view(id) else { return };
        let r = (|| -> windows::core::Result<()> {
            unsafe {
                let find = match with_ui(|u| u.tabs.get(&id).and_then(|t| t.find.clone())).flatten() {
                    Some(f) => f,
                    None => {
                        let f = core.cast::<ICoreWebView2_28>()?.Find()?;
                        let mut tok = 0i64;
                        let a = app.clone();
                        let report = move |f: &ICoreWebView2Find| {
                            let (mut n, mut i) = (0i32, 0i32);
                            let _ = f.MatchCount(&mut n);
                            let _ = f.ActiveMatchIndex(&mut i);
                            send(&a, "browser://find", serde_json::json!({ "id": id, "count": n, "index": i }));
                        };
                        let r2 = report.clone();
                        f.add_MatchCountChanged(
                            &FindMatchCountChangedEventHandler::create(Box::new(move |s, _| {
                                if let Some(s) = s {
                                    report(&s);
                                }
                                Ok(())
                            })),
                            &mut tok,
                        )?;
                        f.add_ActiveMatchIndexChanged(
                            &FindActiveMatchIndexChangedEventHandler::create(Box::new(move |s, _| {
                                if let Some(s) = s {
                                    r2(&s);
                                }
                                Ok(())
                            })),
                            &mut tok,
                        )?;
                        with_ui(|u| u.tabs.get_mut(&id).map(|t| t.find = Some(f.clone())));
                        f
                    }
                };
                match step {
                    1 => find.FindNext(),
                    -1 => find.FindPrevious(),
                    _ if text.is_empty() => find.Stop(),
                    _ => {
                        let env15: ICoreWebView2Environment15 = environment(app).map_err(|_| windows::core::Error::from(windows::Win32::Foundation::E_FAIL))?.cast()?;
                        let o = env15.CreateFindOptions()?;
                        o.SetFindTerm(&HSTRING::from(text.as_str()))?;
                        o.SetIsCaseSensitive(case)?;
                        o.SetShouldHighlightAllMatches(true)?;
                        o.SetSuppressDefaultFindDialog(true)?;
                        find.Start(&o, &FindStartCompletedHandler::create(Box::new(|_| Ok(()))))
                    }
                }
            }
        })();
        if let Err(e) = r {
            send(app, "browser://find", serde_json::json!({ "id": id, "count": -1, "index": -1, "error": e.to_string() }));
        }
    })
}

/// The answer to a site's request (camera, microphone, place…), remembered for the site when asked.
#[tauri::command]
pub fn browser_permission(app: AppHandle, req: u32, allow: bool, remember: bool) -> Result<(), String> {
    later(&app, move |app| {
        let Some((tab, args, d)) = with_ui(|u| u.perms.remove(&req)).flatten() else { return };
        unsafe {
            let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
            let _ = args.PermissionKind(&mut kind);
            if remember {
                let uri = pwstr(|p| args.Uri(p));
                perm_set(app, &origin_of(&uri), permission_name(kind), Some(allow));
            }
            if allow {
                granted(app, tab, permission_name(kind));
            }
            let _ = args.SetState(if allow { COREWEBVIEW2_PERMISSION_STATE_ALLOW } else { COREWEBVIEW2_PERMISSION_STATE_DENY });
            let _ = d.Complete();
        }
    })
}

/// After the certificate warning: open the site anyway (until the tab closes), or not.
#[tauri::command]
pub fn browser_cert(app: AppHandle, id: u32, proceed: bool) -> Result<(), String> {
    later(&app, move |app| {
        let url = with_ui(|u| {
            let t = u.tabs.get_mut(&id)?;
            let url = std::mem::take(&mut t.cert_url);
            if proceed && !url.is_empty() {
                t.cert_ok.insert(host_of_url(&url));
                t.warned = true;
            }
            Some(url)
        })
        .flatten()
        .unwrap_or_default();
        if proceed && !url.is_empty() {
            if let Some((_, core)) = view(id) {
                unsafe {
                    let _ = core.Navigate(&HSTRING::from(url));
                }
            }
        }
        send_tab(app, id);
    })
}

#[tauri::command]
pub fn browser_download(app: AppHandle, id: u32, act: String) -> Result<(), String> {
    later(&app, move |app| {
        let Some(op) = with_ui(|u| u.downloads.get(&id).map(|d| d.op.clone())).flatten() else { return };
        unsafe {
            let _ = match act.as_str() {
                "pause" => op.Pause(),
                "resume" => op.Resume(),
                "cancel" => op.Cancel(),
                _ => Ok(()),
            };
        }
        download_changed(app, id);
    })
}

/// What the shown page looks like now, as a PNG (`data:` address): stands in for the page while a window of the app
/// covers it.
#[tauri::command]
pub async fn browser_capture(app: AppHandle, id: u32) -> Result<String, String> {
    on_ui(&app, move |_, tx| {
        let Some((_, core)) = view(id) else {
            let _ = tx.send(Err("no page".into()));
            return;
        };
        let r = (|| -> windows::core::Result<()> {
            unsafe {
                let stream = CreateStreamOnHGlobal(HGLOBAL::default(), true)?;
                let s2 = stream.clone();
                let tx2 = tx.clone();
                core.CapturePreview(
                    COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
                    &stream,
                    &CapturePreviewCompletedHandler::create(Box::new(move |hr| {
                        let _ = tx2.send(match hr {
                            Ok(()) => Ok(format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(read_stream(&s2)))),
                            Err(e) => Err(e.to_string()),
                        });
                        Ok(())
                    })),
                )
            }
        })();
        if let Err(e) = r {
            let _ = tx.send(Err(e.to_string()));
        }
    })
    .await
}

/// The page as a PDF file (Save as PDF).
#[tauri::command]
pub async fn browser_pdf(app: AppHandle, id: u32, path: String) -> Result<(), String> {
    on_ui(&app, move |_, tx| {
        let Some((_, core)) = view(id) else {
            let _ = tx.send(Err("no page".into()));
            return;
        };
        let tx2 = tx.clone();
        let r = unsafe {
            core.cast::<ICoreWebView2_7>().and_then(|c7| {
                c7.PrintToPdf(
                    &HSTRING::from(path.as_str()),
                    None,
                    &PrintToPdfCompletedHandler::create(Box::new(move |hr, ok| {
                        let _ = tx2.send(match hr {
                            Err(e) => Err(e.to_string()),
                            Ok(()) if !ok => Err("PDF was not written (is the file open in another program?)".into()),
                            Ok(()) => Ok(()),
                        });
                        Ok(())
                    })),
                )
            })
        };
        if let Err(e) = r {
            let _ = tx.send(Err(e.to_string()));
        }
    })
    .await
}

/// The settings page's choices for every page: saving passwords, filling in forms, where downloads go.
#[tauri::command]
pub fn browser_options(app: AppHandle, passwords: bool, autofill: bool, dir: String, ask: bool) -> Result<(), String> {
    later(&app, move |_| {
        let dir = Some(PathBuf::from(dir.trim())).filter(|d| !d.as_os_str().is_empty());
        let opts = Opts { passwords, autofill, dl_dir: dir, dl_ask: ask };
        let views: Vec<_> = with_ui(|u| {
            u.opts = opts.clone();
            u.tabs.values().filter_map(|t| t.view.as_ref().map(|v| v.1.clone())).collect()
        })
        .unwrap_or_default();
        for core in views {
            apply_opts(&core, &opts);
        }
    })
}

/// Clears what the sites left in the browser's profile since `since` (ms since 1970; 0: all of it).
/// `kinds`: cookies, cache, site (storage of pages), passwords, autofill, downloads.
#[tauri::command]
pub async fn browser_clear_data(app: AppHandle, kinds: Vec<String>, since: i64) -> Result<(), String> {
    let mut k = COREWEBVIEW2_BROWSING_DATA_KINDS(0);
    for w in &kinds {
        k |= match w.as_str() {
            "cookies" => COREWEBVIEW2_BROWSING_DATA_KINDS_COOKIES,
            "cache" => COREWEBVIEW2_BROWSING_DATA_KINDS_DISK_CACHE | COREWEBVIEW2_BROWSING_DATA_KINDS_CACHE_STORAGE,
            "site" => COREWEBVIEW2_BROWSING_DATA_KINDS_ALL_DOM_STORAGE,
            "passwords" => COREWEBVIEW2_BROWSING_DATA_KINDS_PASSWORD_AUTOSAVE,
            "autofill" => COREWEBVIEW2_BROWSING_DATA_KINDS_GENERAL_AUTOFILL,
            "downloads" => COREWEBVIEW2_BROWSING_DATA_KINDS_DOWNLOAD_HISTORY,
            "history" => COREWEBVIEW2_BROWSING_DATA_KINDS_BROWSING_HISTORY,
            _ => COREWEBVIEW2_BROWSING_DATA_KINDS(0),
        };
    }
    if k.0 == 0 {
        return Ok(());
    }
    let start = since.max(0) as f64 / 1000.0;
    // a little ahead, so what a page writes while this runs goes too
    let end = (std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0)) + 60.0;
    on_ui(&app, move |app, tx| {
        let (core, temp) = match profile_view(app) {
            Ok(v) => v,
            Err(e) => {
                let _ = tx.send(Err(e));
                return;
            }
        };
        let tx2 = tx.clone();
        let r = unsafe {
            core.cast::<ICoreWebView2_13>().and_then(|c| c.Profile()).and_then(|p| p.cast::<ICoreWebView2Profile2>()).and_then(|p2| {
                p2.ClearBrowsingDataInTimeRange(
                    k,
                    start,
                    end,
                    &ClearBrowsingDataCompletedHandler::create(Box::new(move |hr| {
                        if let Some((c, host)) = temp {
                            let _ = c.Close();
                            let _ = DestroyWindow(host);
                        }
                        let _ = tx2.send(hr.map_err(|e| e.to_string()));
                        Ok(())
                    })),
                )
            })
        };
        if let Err(e) = r {
            let _ = tx.send(Err(e.to_string()));
        }
    })
    .await
}

/// A page of the browser's own profile (not a private one) to reach the profile through; when no such tab has a
/// page, a hidden one made for this and closed afterwards.
#[allow(clippy::type_complexity)]
fn profile_view(app: &AppHandle) -> Result<(ICoreWebView2, Option<(ICoreWebView2Controller, HWND)>), String> {
    if let Some(core) = with_ui(|u| u.tabs.values().filter(|t| !t.private).find_map(|t| t.view.as_ref().map(|v| v.1.clone()))).flatten() {
        return Ok((core, None));
    }
    let env = environment(app)?;
    let parent = main_hwnd(app)?;
    let host = unsafe { CreateWindowExW(WINDOW_EX_STYLE(0), w!("STATIC"), None, WS_CHILD, 0, 0, 0, 0, Some(parent), None, None, None) }.map_err(err)?;
    let (tx, rx) = mpsc::channel();
    let r = unsafe {
        env.CreateCoreWebView2Controller(
            host,
            &CreateCoreWebView2ControllerCompletedHandler::create(Box::new(move |hr, c| {
                let _ = tx.send(hr.and_then(|_| c.ok_or_else(|| windows::core::Error::from(windows::Win32::Foundation::E_POINTER))));
                Ok(())
            })),
        )
    };
    let ctrl = r.map_err(err).and_then(|_| wait_with_pump(rx).map_err(err)?.map_err(err));
    let ctrl = match ctrl {
        Ok(c) => c,
        Err(e) => {
            unsafe {
                let _ = DestroyWindow(host);
            }
            return Err(e);
        }
    };
    let core = unsafe { ctrl.CoreWebView2() }.map_err(err)?;
    Ok((core, Some((ctrl, host))))
}

/// "Clear this site's data": cookies and storage of the tab's site.
#[tauri::command]
pub fn browser_clear_site(app: AppHandle, id: u32) -> Result<(), String> {
    act(&app, id, |_, c| unsafe {
        let url = pwstr(|p| c.Source(p));
        let origin = origin_of(&url);
        if !origin.starts_with("http") {
            return Ok(());
        }
        let params = serde_json::json!({ "origin": origin, "storageTypes": "all" }).to_string();
        c.CallDevToolsProtocolMethod(
            &HSTRING::from("Storage.clearDataForOrigin"),
            &HSTRING::from(params),
            &CallDevToolsProtocolMethodCompletedHandler::create(Box::new(|_, _| Ok(()))),
        )?;
        // cookies are kept by site, not by origin: those the page's address would be sent
        let params = serde_json::json!({ "urls": [url] }).to_string();
        let c2 = c.clone();
        c.CallDevToolsProtocolMethod(
            &HSTRING::from("Network.getCookies"),
            &HSTRING::from(params),
            &CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |hr, json| {
                if hr.is_err() {
                    return Ok(());
                }
                let v: serde_json::Value = serde_json::from_str(&json).unwrap_or_default();
                for ck in v["cookies"].as_array().cloned().unwrap_or_default() {
                    let p = serde_json::json!({ "name": ck["name"], "domain": ck["domain"], "path": ck["path"] }).to_string();
                    let _ = c2.CallDevToolsProtocolMethod(
                        &HSTRING::from("Network.deleteCookies"),
                        &HSTRING::from(p),
                        &CallDevToolsProtocolMethodCompletedHandler::create(Box::new(|_, _| Ok(()))),
                    );
                }
                Ok(())
            })),
        )
    })
}

/// Puts a hidden tab to sleep: its page stops running and gives back memory; it wakes when shown.
#[tauri::command]
pub fn browser_sleep(app: AppHandle, id: u32) -> Result<(), String> {
    later(&app, move |app| {
        let Some((core, ok)) = with_ui(|u| {
            let t = u.tabs.get(&id)?;
            let ok = u.shown != Some(id) && !t.media && !t.asleep;
            t.view.as_ref().map(|v| (v.1.clone(), ok))
        })
        .flatten() else {
            return;
        };
        if !ok || flag(|b| unsafe { core.cast::<ICoreWebView2_8>().and_then(|c8| c8.IsDocumentPlayingAudio(b)) }) {
            return;
        }
        let a = app.clone();
        unsafe {
            if let Ok(c19) = core.cast::<ICoreWebView2_19>() {
                let _ = c19.SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW);
            }
            if let Ok(c3) = core.cast::<ICoreWebView2_3>() {
                let _ = c3.TrySuspend(&TrySuspendCompletedHandler::create(Box::new(move |hr, done| {
                    if hr.is_ok() && done {
                        // shown again meanwhile: place() woke it already
                        let still = with_ui(|u| {
                            let hidden = u.shown != Some(id);
                            u.tabs.get_mut(&id).map(|t| {
                                t.asleep = hidden;
                                hidden
                            })
                        })
                        .flatten()
                        .unwrap_or(false);
                        if still {
                            send_tab(&a, id);
                        }
                    }
                    Ok(())
                })));
            }
        }
    })
}

/// The tab's back and forward list, for a long press on Back: `{ current, entries: [{ id, url, title }] }`.
#[tauri::command]
pub async fn browser_nav_history(app: AppHandle, id: u32) -> Result<serde_json::Value, String> {
    on_ui(&app, move |_, tx| {
        let Some((_, core)) = view(id) else {
            let _ = tx.send(Err("no page".into()));
            return;
        };
        let tx2 = tx.clone();
        let r = unsafe {
            core.CallDevToolsProtocolMethod(
                &HSTRING::from("Page.getNavigationHistory"),
                &HSTRING::from("{}"),
                &CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |hr, json| {
                    let _ = tx2.send(match hr {
                        Ok(()) => serde_json::from_str::<serde_json::Value>(&json).map_err(err).map(|v| {
                            let entries: Vec<_> = v["entries"]
                                .as_array()
                                .cloned()
                                .unwrap_or_default()
                                .into_iter()
                                .map(|e| serde_json::json!({ "id": e["id"], "url": e["url"], "title": e["title"] }))
                                .collect();
                            serde_json::json!({ "current": v["currentIndex"], "entries": entries })
                        }),
                        Err(e) => Err(e.to_string()),
                    });
                    Ok(())
                })),
            )
        };
        if let Err(e) = r {
            let _ = tx.send(Err(e.to_string()));
        }
    })
    .await
}

/// Goes to an entry of the tab's back and forward list (its `id` from `browser_nav_history`).
#[tauri::command]
pub fn browser_nav_go(app: AppHandle, id: u32, entry: i64) -> Result<(), String> {
    act(&app, id, move |_, c| unsafe {
        c.CallDevToolsProtocolMethod(
            &HSTRING::from("Page.navigateToHistoryEntry"),
            &HSTRING::from(serde_json::json!({ "entryId": entry }).to_string()),
            &CallDevToolsProtocolMethodCompletedHandler::create(Box::new(|_, _| Ok(()))),
        )
    })
}

/// The main window moved: WebView2 places its own pop-ups (a select's list) from where it thinks the window is.
pub fn parent_moved(app: &AppHandle) {
    let _ = later(app, |_| {
        let views: Vec<_> = with_ui(|u| u.tabs.values().filter_map(|t| t.view.as_ref().map(|v| v.0.clone())).collect()).unwrap_or_default();
        for c in views {
            unsafe {
                let _ = c.NotifyParentWindowPositionChanged();
            }
        }
    });
}

/// The app is closing: downloads stop and their half-written files go.
pub fn shutdown() {
    if let Some(k) = with_ui(|u| u.keeper.take()).flatten() {
        unsafe {
            let _ = k.Close();
        }
    }
    let all: Vec<(ICoreWebView2DownloadOperation, PathBuf, bool)> =
        with_ui(|u| u.downloads.values().map(|d| (d.op.clone(), d.path.clone(), d.info.state == "done")).collect()).unwrap_or_default();
    for (op, path, done) in all {
        if done {
            continue;
        }
        unsafe {
            let _ = op.Cancel();
        }
        let _ = std::fs::remove_file(path);
    }
}
