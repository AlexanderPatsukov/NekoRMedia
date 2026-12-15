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

/// Runs `f` on the window's thread and does not wait.
fn later(app: &AppHandle, f: impl FnOnce(&AppHandle) + Send + 'static) -> Result<(), String> {
    let a = app.clone();
    app.run_on_main_thread(move || f(&a)).map_err(err)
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
        let mut i = TabInfo { id, private: t.private, favicon: t.favicon.clone(), loading: t.loading, opener: t.opener, zoom: 1.0, ..Default::default() };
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
                if let Some((c, _)) = &t.view {
                    if on {
                        let _ = c.SetBounds(RECT { left: 0, top: 0, right: w, bottom: h });
                    }
                    let _ = c.SetIsVisible(on);
                }
            }
        }
    });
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

/// Everything a tab listens to.
fn hook(app: &AppHandle, id: u32, ctrl: &ICoreWebView2Controller, core: &ICoreWebView2, env: &ICoreWebView2Environment) -> windows::core::Result<()> {
    let mut tok = 0i64;
    unsafe {
        // the app's own hosts answer nothing to a page (asset.localhost would read any file on disk)
        for h in INTERNAL_HOSTS {
            for scheme in ["http", "https"] {
                core.AddWebResourceRequestedFilter(&HSTRING::from(format!("{scheme}://{h}/*")), COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL)?;
            }
        }
        let env2 = env.clone();
        core.add_WebResourceRequested(
            &WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let uri = pwstr(|p| args.Request()?.Uri(p));
                if is_internal(&uri) {
                    let r = env2.CreateWebResourceResponse(None, 403, &HSTRING::from("Forbidden"), &HSTRING::new())?;
                    args.SetResponse(&r)?;
                }
                Ok(())
            })),
            &mut tok,
        )?;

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
                with_ui(|u| {
                    if let Some(t) = u.tabs.get_mut(&id) {
                        t.loading = true;
                        // a new site: what was let through for the old one does not carry over
                        if !t.cert_ok.contains(&host_of_url(&uri)) {
                            t.warned = false;
                        }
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
            &NavigationCompletedEventHandler::create(Box::new(move |_, _| {
                with_ui(|u| u.tabs.get_mut(&id).map(|t| t.loading = false));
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

        // window.open and target=_blank: a new tab after a click (kept as the page's window, so sign-in windows
        // work); by itself, a page only gets "pop-up blocked"
        let a = app.clone();
        core.add_NewWindowRequested(
            &NewWindowRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let uri = pwstr(|p| args.Uri(p));
                if !flag(|b| args.IsUserInitiated(b)) {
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
    unsafe {
        let op = args.DownloadOperation().map_err(err)?;
        let suggested = pwstr(|p| args.ResultFilePath(p));
        let name = Path::new(&suggested).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        let dir = app.path().download_dir().map_err(err)?;
        let path = with_ui(|u| {
            let p = unique_path(&dir, &name, &u.taken);
            u.taken.insert(p.clone());
            p
        })
        .ok_or("busy")?;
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
        if let Some(id) = id {
            let wants = with_ui(|u| u.tabs.get(&id).is_some_and(|t| t.view.is_none() && t.first_url.is_some())).unwrap_or(false);
            if wants {
                open_first(app, id);
            }
        }
        place(0);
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
        let Some((_, args, d)) = with_ui(|u| u.perms.remove(&req)).flatten() else { return };
        unsafe {
            if remember {
                let uri = pwstr(|p| args.Uri(p));
                let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                let _ = args.PermissionKind(&mut kind);
                perm_set(app, &origin_of(&uri), permission_name(kind), Some(allow));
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
