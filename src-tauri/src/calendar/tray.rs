//! The app's icon in the tray: what is next (in its menu and its tooltip), "Open", "Quick add", "Widget" and "Quit". With the
//! main window closed into the tray the app keeps running, so the reminders still come.

use super::{local_now, next_up, sched::when_text, show_main, store, text};
use std::sync::Mutex;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Wry};

const ID: &str = "calendar";

struct Items {
    open: MenuItem<Wry>,
    add: MenuItem<Wry>,
    widget: CheckMenuItem<Wry>,
    next: MenuItem<Wry>,
    quit: MenuItem<Wry>,
}
static ITEMS: Mutex<Option<Items>> = Mutex::new(None);

pub fn init(app: &AppHandle) {
    let build = || -> tauri::Result<()> {
        let open = MenuItem::with_id(app, "cal-open", "Open", true, None::<&str>)?;
        let add = MenuItem::with_id(app, "cal-add", "Quick add", true, None::<&str>)?;
        let widget = CheckMenuItem::with_id(app, "cal-widget", "Widget", true, super::widget::on(), None::<&str>)?;
        let next = MenuItem::with_id(app, "cal-next", "", false, None::<&str>)?;
        let quit = MenuItem::with_id(app, "cal-quit", "Quit", true, None::<&str>)?;
        let menu = Menu::with_items(app, &[&open, &add, &widget, &next, &PredefinedMenuItem::separator(app)?, &quit])?;
        let mut b = TrayIconBuilder::with_id(ID).tooltip("NekoRMedia").menu(&menu).show_menu_on_left_click(false);
        if let Some(i) = app.default_window_icon() {
            b = b.icon(i.clone());
        }
        b.on_menu_event(|app, e| match e.id().as_ref() {
            "cal-open" => show_main(app, None),
            "cal-add" => super::quick::open(app),
            "cal-widget" => {
                let _ = super::widget::calendar_widget(app.clone(), !super::widget::on());
            }
            "cal-quit" => {
                // the page saves its work and closes the window itself, as when the window is closed
                show_main(app, None);
                if app.emit("calendar-quit", ()).is_err() {
                    app.exit(0);
                }
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, e| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
                show_main(tray.app_handle(), None);
            }
        })
        .build(app)?;
        *ITEMS.lock().unwrap_or_else(|e| e.into_inner()) = Some(Items { open, add, widget, next, quit });
        Ok(())
    };
    if let Err(e) = build() {
        crate::elog!("calendar: no tray icon: {e}");
    }
    refresh(app);
}

/// The words in the app's language and what is next; called after every look of the reminders thread.
pub fn refresh(app: &AppHandle) {
    let now = local_now();
    let Ok((texts, next)) = store::with(|d| Ok((d.texts.clone(), next_up(d, now)))) else { return };
    let (line, tip) = match next {
        Some((t, title)) => {
            let when = when_text(&texts, &super::fmt(t), None, now);
            (text(&texts, "cal.t.next", "Next: {title}, {when}", &[("title", title.clone()), ("when", when.clone())]), text(&texts, "cal.t.tip", "{when}: {title}", &[("title", title), ("when", when)]))
        }
        None => (text(&texts, "cal.t.none", "Nothing ahead", &[]), "NekoRMedia".to_string()),
    };
    if let Some(i) = ITEMS.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        let _ = i.open.set_text(text(&texts, "cal.t.open", "Open", &[]));
        let _ = i.add.set_text(text(&texts, "cal.t.add", "Quick add", &[]));
        let _ = i.widget.set_text(text(&texts, "cal.t.widget", "Widget", &[]));
        let _ = i.widget.set_checked(super::widget::on());
        let _ = i.quit.set_text(text(&texts, "cal.t.quit", "Quit", &[]));
        let _ = i.next.set_text(line);
    }
    if let Some(t) = app.tray_by_id(ID) {
        let _ = t.set_tooltip(Some(tip));
    }
}

// ------------------------------------------------------------ starting with Windows

/// Started with Windows the app goes straight to the tray (`--tray`), so the reminders come without a window.
#[tauri::command]
pub fn calendar_autostart(on: Option<bool>) -> Result<bool, String> {
    if let Some(on) = on {
        autostart::set(on)?;
    }
    Ok(autostart::get())
}

/// Whether the app was started to stay in the tray.
pub fn started_to_tray() -> bool {
    std::env::args().skip(1).any(|a| a == "--tray")
}

#[cfg(windows)]
mod autostart {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
    use windows::Win32::System::Registry::*;

    const RUN: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
    /// the test copy has a name of its own, so a check never touches the installed app's entry
    const NAME: &str = if cfg!(debug_assertions) { "NekoRMedia (dev)" } else { "NekoRMedia" };

    struct Key(HKEY);
    impl Drop for Key {
        fn drop(&mut self) {
            unsafe {
                let _ = RegCloseKey(self.0);
            }
        }
    }

    fn key(write: bool) -> Result<Key, String> {
        let mut k = HKEY::default();
        let sam = if write { KEY_READ | KEY_WRITE } else { KEY_READ };
        let r = unsafe { RegCreateKeyExW(HKEY_CURRENT_USER, &HSTRING::from(RUN), None, PCWSTR::null(), REG_OPTION_NON_VOLATILE, sam, None, &mut k, None) };
        if r == ERROR_SUCCESS {
            Ok(Key(k))
        } else {
            Err(format!("registry: error {}", r.0))
        }
    }

    pub fn get() -> bool {
        let Ok(k) = key(false) else { return false };
        let mut len = 0u32;
        unsafe { RegQueryValueExW(k.0, &HSTRING::from(NAME), None, None, None, Some(&mut len)) == ERROR_SUCCESS }
    }

    pub fn set(on: bool) -> Result<(), String> {
        let k = key(true)?;
        if on {
            let exe = std::env::current_exe().map_err(|e| e.to_string())?;
            let cmd = format!("\"{}\" --tray", exe.display());
            let bytes: Vec<u8> = cmd.encode_utf16().chain(std::iter::once(0)).flat_map(|c| c.to_le_bytes()).collect();
            let r = unsafe { RegSetValueExW(k.0, &HSTRING::from(NAME), None, REG_SZ, Some(&bytes)) };
            if r != ERROR_SUCCESS {
                return Err(format!("registry: error {}", r.0));
            }
        } else {
            let r = unsafe { RegDeleteValueW(k.0, &HSTRING::from(NAME)) };
            if r != ERROR_SUCCESS && r != ERROR_FILE_NOT_FOUND {
                return Err(format!("registry: error {}", r.0));
            }
        }
        Ok(())
    }
}

#[cfg(not(windows))]
mod autostart {
    pub fn get() -> bool {
        false
    }
    pub fn set(_on: bool) -> Result<(), String> {
        Err("only on Windows".into())
    }
}
