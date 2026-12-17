//! The quick-add window: a key anywhere in Windows (Ctrl+Alt+N unless changed) opens one field over all windows,
//! like Windows search, even with the main window hidden in the tray. The phrase is read as it is typed
//! (calendar_parse); Enter saves it, Esc closes it, and the program that was in front gets the keys back.
//! The page is src/calendar-quick/main.ts (calendar-quick.html).

use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

pub const LABEL: &str = "calendar-quick";
/// The main window's WebView2 arguments (tauri.conf.json): windows sharing a profile must start with the same ones.
const BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows";

/// the key bound now
static BOUND: Mutex<Option<String>> = Mutex::new(None);
/// the window that was in front when the key was pressed (its HWND), to give the keys back to
static PREV: Mutex<isize> = Mutex::new(0);
/// the window is being made (a second press meanwhile does nothing)
static MAKING: Mutex<bool> = Mutex::new(false);

/// The key that opens the window ("Ctrl+Alt+KeyN"); "" takes it off. An error says the key cannot be had.
pub fn bind(app: &AppHandle, key: &str) -> Result<(), String> {
    let mut b = BOUND.lock().unwrap_or_else(|e| e.into_inner());
    if b.as_deref() == Some(key) {
        return Ok(());
    }
    let gs = app.global_shortcut();
    if !key.is_empty() {
        gs.on_shortcut(key, |app, _, e| {
            if e.state == ShortcutState::Pressed {
                open(app);
            }
        })
        .map_err(|e| e.to_string())?;
    }
    if let Some(old) = b.take() {
        let _ = gs.unregister(old.as_str());
    }
    *b = (!key.is_empty()).then(|| key.to_string());
    Ok(())
}

/// Opens the window (or brings it back with an empty field), remembering what was in front.
pub fn open(app: &AppHandle) {
    remember_front(app);
    if let Some(w) = app.get_webview_window(LABEL) {
        let _ = w.emit_to(LABEL, "calendar-quick-open", ());
        place(&w);
        let _ = w.show();
        let _ = w.set_focus();
        return;
    }
    {
        let mut m = MAKING.lock().unwrap_or_else(|e| e.into_inner());
        if *m {
            return;
        }
        *m = true;
    }
    // a window made on the thread that runs the windows would wait for itself on Windows
    let app = app.clone();
    std::thread::spawn(move || {
        let title = super::store::with(|d| Ok(super::text(&d.texts, "cal.q.title", "Quick add", &[]))).unwrap_or_else(|_| "Quick add".into());
        let made = WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::App("calendar-quick.html".into()))
            .title(title)
            .inner_size(620.0, 150.0)
            .decorations(false)
            .transparent(true)
            .shadow(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .maximizable(false)
            .minimizable(false)
            .focused(true)
            .visible(false)
            .additional_browser_args(BROWSER_ARGS)
            .build();
        *MAKING.lock().unwrap_or_else(|e| e.into_inner()) = false;
        match made {
            Ok(w) => {
                place(&w);
                let _ = w.show();
                let _ = w.set_focus();
            }
            Err(e) => crate::elog!("calendar: no quick-add window: {e}"),
        }
    });
}

/// In the middle of the screen with the mouse, a fifth of the way down (where Windows search opens).
fn place(w: &tauri::WebviewWindow) {
    let at = w.cursor_position().ok();
    let mon = at.and_then(|p| w.monitor_from_point(p.x, p.y).ok().flatten()).or_else(|| w.primary_monitor().ok().flatten());
    let (Some(m), Ok(size)) = (mon, w.outer_size()) else { return };
    let (pos, area) = (m.work_area().position, m.work_area().size);
    let x = pos.x + (area.width as i32 - size.width as i32) / 2;
    let y = pos.y + area.height as i32 / 5;
    let _ = w.set_position(tauri::PhysicalPosition::new(x, y));
}

#[cfg(windows)]
fn remember_front(app: &AppHandle) {
    use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    let fg = unsafe { GetForegroundWindow() } as isize;
    let own = app.get_webview_window(LABEL).and_then(|w| w.hwnd().ok()).map(|h| h.0 as isize);
    if fg != 0 && Some(fg) != own {
        *PREV.lock().unwrap_or_else(|e| e.into_inner()) = fg;
    }
}
#[cfg(not(windows))]
fn remember_front(_: &AppHandle) {}

#[cfg(windows)]
fn give_back() {
    use windows_sys::Win32::UI::WindowsAndMessaging::{IsWindow, SetForegroundWindow};
    let h = std::mem::take(&mut *PREV.lock().unwrap_or_else(|e| e.into_inner()));
    if h != 0 {
        let h = h as windows_sys::Win32::Foundation::HWND;
        unsafe {
            if IsWindow(h) != 0 {
                SetForegroundWindow(h);
            }
        }
    }
}
#[cfg(not(windows))]
fn give_back() {}

/// Hides the window; `back`: the program that was in front gets the keys again (not after a click elsewhere,
/// which chose its own window).
#[tauri::command]
pub fn calendar_quick_close(app: AppHandle, back: bool) -> Result<(), String> {
    if let Some(w) = app.get_webview_window(LABEL) {
        w.hide().map_err(|e| e.to_string())?;
    }
    if back {
        give_back();
    } else {
        *PREV.lock().unwrap_or_else(|e| e.into_inner()) = 0;
    }
    Ok(())
}

/// "Ask the Assistant": the phrase goes to the main window, which shows the Assistant with it.
#[tauri::command]
pub fn calendar_quick_ask(app: AppHandle, text: String) -> Result<(), String> {
    calendar_quick_close(app.clone(), false)?;
    super::show_main(&app, None);
    app.emit_to("main", "calendar-ask", text).map_err(|e| e.to_string())
}

/// The quick-add window from the page (the tray's "Quick add", the Calendar's button).
#[tauri::command]
pub fn calendar_quick_open(app: AppHandle) {
    open(&app);
}
