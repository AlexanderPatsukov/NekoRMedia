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
