//! The Calendar's widget: a small window over all windows with the next event and its countdown, today's tasks
//! with ticks, the focus timer and a "+" for quick add. Switched on from the Calendar and from the tray menu;
//! where it stood and how big it was are kept in the settings. The page is src/calendar-widget/main.ts
//! (calendar-widget.html).

use std::sync::Mutex;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

use super::{store, Result};

pub const LABEL: &str = "calendar-widget";
/// The main window's WebView2 arguments (tauri.conf.json): windows sharing a profile must start with the same ones.
const BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows";
const W: u32 = 280;
const H: u32 = 380;
/// the smallest it can be made
const MIN_W: u32 = 220;
const MIN_H: u32 = 200;

/// the window is being made (a second call meanwhile does nothing)
static MAKING: Mutex<bool> = Mutex::new(false);

/// Shows the widget, making it the first time.
pub fn open(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(LABEL) {
        let _ = w.show();
        return;
    }
    {
        let mut m = MAKING.lock().unwrap_or_else(|e| e.into_inner());
        if *m {
            return;
        }
        *m = true;
    }
    let place = store::with(|d| Ok(d.settings.widget.clone())).unwrap_or_default();
    let title = store::with(|d| Ok(super::text(&d.texts, "cal.w.title", "Calendar", &[]))).unwrap_or_else(|_| "Calendar".into());
    // a window made on the thread that runs the windows would wait for itself on Windows
    let app = app.clone();
    std::thread::spawn(move || {
        let w = place.w.unwrap_or(W).max(MIN_W);
        let h = place.h.unwrap_or(H).max(MIN_H);
        let made = WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::App("calendar-widget.html".into()))
            .title(title)
            .inner_size(w as f64, h as f64)
            .min_inner_size(MIN_W as f64, MIN_H as f64)
            .decorations(false)
            .transparent(true)
            .shadow(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(true)
            .maximizable(false)
            .minimizable(false)
            .focused(false)
            .visible(false)
            .additional_browser_args(BROWSER_ARGS)
            .build();
        *MAKING.lock().unwrap_or_else(|e| e.into_inner()) = false;
        match made {
            Ok(win) => {
                put(&win, place.x, place.y);
                let _ = win.show();
            }
            Err(e) => crate::elog!("calendar: no widget window: {e}"),
        }
    });
}

/// Where it stood, if that is still on a screen; otherwise the top right corner of the main screen.
fn put(w: &tauri::WebviewWindow, x: Option<i32>, y: Option<i32>) {
    let size = w.outer_size().ok();
    if let (Some(x), Some(y)) = (x, y) {
        let on_screen = w.available_monitors().unwrap_or_default().iter().any(|m| {
            let (p, s) = (m.position(), m.size());
            x >= p.x - 40 && y >= p.y && x < p.x + s.width as i32 - 40 && y < p.y + s.height as i32 - 40
        });
        if on_screen {
            let _ = w.set_position(tauri::PhysicalPosition::new(x, y));
            return;
        }
    }
    let (Some(m), Some(size)) = (w.primary_monitor().ok().flatten(), size) else { return };
    let (pos, area) = (m.work_area().position, m.work_area().size);
    let x = pos.x + area.width as i32 - size.width as i32 - 24;
    let y = pos.y + 24;
    let _ = w.set_position(tauri::PhysicalPosition::new(x, y));
}

/// Takes the widget away (it is made again when next switched on).
pub fn close(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(LABEL) {
        let _ = w.destroy();
    }
}

/// Whether it is switched on.
pub fn on() -> bool {
    store::with(|d| Ok(d.settings.widget.on)).unwrap_or(false)
}

/// Shows or takes away the widget to match the setting (at the start, after the settings change).
pub fn sync(app: &AppHandle) {
    if on() {
        open(app);
    } else {
        close(app);
    }
}

/// Switches the widget on or off and keeps that.
#[tauri::command]
pub fn calendar_widget(app: AppHandle, on: bool) -> Result<()> {
    store::with(|d| {
        d.settings.widget.on = on;
        Ok(())
    })?;
    super::changed(&app);
    sync(&app);
    super::tray::refresh(&app);
    Ok(())
}

/// The main window with the Calendar from the widget (a record named: that record shown).
#[tauri::command]
pub fn calendar_show(app: AppHandle, id: Option<String>, occ: Option<String>) {
    let v = match id {
        Some(id) => serde_json::json!({ "id": id, "occ": occ }),
        None => serde_json::json!({}),
    };
    super::show_main(&app, Some(v));
}

/// Where the widget stands and how big it is (physical pixels), kept for the next start.
#[tauri::command]
pub fn calendar_widget_place(x: i32, y: i32, w: u32, h: u32) -> Result<()> {
    let moved = store::with(|d| {
        let p = &mut d.settings.widget;
        let new = (Some(x), Some(y), Some(w), Some(h));
        let moved = (p.x, p.y, p.w, p.h) != new;
        (p.x, p.y, p.w, p.h) = new;
        Ok(moved)
    })?;
    if moved {
        store::save();
    }
    Ok(())
}
