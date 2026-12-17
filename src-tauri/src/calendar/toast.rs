//! Reminders as Windows notifications ("toasts" through WinRT), shown as "NekoRMedia" with its icon: the AppUserModelID
//! is the bundle id, the same one the NSIS installer puts on its shortcuts, registered for this user with a name and
//! an icon. The buttons ("Done", "Snooze" with a choice of how long) are handled in the running app through the
//! toast's `Activated` event, which is why the app stays in the tray while reminders are ahead.
//! Elsewhere than on Windows the notifications are only written to the log.

use super::sched::Note;
use std::collections::HashMap;
use std::path::Path;
use tauri::AppHandle;

#[cfg_attr(not(windows), allow(dead_code))]
/// The installer's shortcuts carry the bundle id (tauri.conf.json's identifier) as their AppUserModelID.
pub const AUMID: &str = "com.nekovideo.editor";

fn tx(texts: &HashMap<String, String>, key: &str, en: &str) -> String {
    super::text(texts, key, en, &[])
}

/// Text for XML: the five characters that would break it.
pub fn esc(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&apos;")
}

/// What a press sends back: "act|item|repeat".
fn args(act: &str, item: &str, occ: &str) -> String {
    esc(&format!("{act}|{item}|{occ}"))
}

/// The notification for one reminder: the title, when, the note's first lines; "Snooze" with its list, "Done" for a
/// task. An urgent one stays on screen until it is answered (the "reminder" scenario).
pub fn reminder_xml(texts: &HashMap<String, String>, n: &Note, late: bool) -> String {
    let mut x = format!("<toast launch=\"{}\"", args("open", &n.item, &n.occ));
    if n.urgent {
        x.push_str(" scenario=\"reminder\"");
    }
    x.push_str("><visual><binding template=\"ToastGeneric\">");
    x.push_str(&format!("<text>{}</text>", esc(&n.title)));
    let when = if late { format!("{} · {}", tx(texts, "cal.n.late", "missed"), n.when) } else { n.when.clone() };
    x.push_str(&format!("<text>{}</text>", esc(&when)));
    if !n.body.is_empty() {
        x.push_str(&format!("<text>{}</text>", esc(&n.body)));
    }
    x.push_str("</binding></visual><actions><input id=\"snz\" type=\"selection\" defaultInput=\"5\">");
    for (id, key, en) in [("5", "cal.n.s5", "5 min"), ("10", "cal.n.s10", "10 min"), ("30", "cal.n.s30", "30 min"), ("60", "cal.n.s60", "1 h"), ("tomorrow", "cal.n.sTomorrow", "until tomorrow morning")] {
        x.push_str(&format!("<selection id=\"{id}\" content=\"{}\"/>", esc(&tx(texts, key, en))));
    }
    x.push_str("</input>");
    x.push_str(&format!("<action content=\"{}\" arguments=\"{}\" hint-inputId=\"snz\"/>", esc(&tx(texts, "cal.n.snooze", "Snooze")), args("snooze", &n.item, &n.occ)));
    if n.task {
        x.push_str(&format!("<action content=\"{}\" arguments=\"{}\"/>", esc(&tx(texts, "cal.n.done", "Done")), args("done", &n.item, &n.occ)));
    }
    x.push_str("</actions>");
    if n.urgent {
        x.push_str("<audio src=\"ms-winsoundevent:Notification.Reminder\"/>");
    }
    x.push_str("</toast>");
    x
}

/// One line with a "Show" button that opens the list (missed ones, the quiet hours' ones).
pub fn summary_xml(texts: &HashMap<String, String>, msg: &str) -> String {
    format!(
        "<toast launch=\"{a}\"><visual><binding template=\"ToastGeneric\"><text>{}</text></binding></visual><actions><action content=\"{}\" arguments=\"{a}\"/></actions></toast>",
        esc(msg),
        esc(&tx(texts, "cal.n.show", "Show")),
        a = args("missed", "", "")
    )
}

/// The morning summary: a click (or "Open") shows the Calendar.
pub fn morning_xml(texts: &HashMap<String, String>, msg: &str) -> String {
    format!(
        "<toast launch=\"{a}\"><visual><binding template=\"ToastGeneric\"><text>{}</text></binding></visual><actions><action content=\"{}\" arguments=\"{a}\"/></actions></toast>",
        esc(msg),
        esc(&tx(texts, "cal.t.open", "Open")),
        a = args("today", "", "")
    )
}

/// The focus timer's turn (work, then rest): a click opens the task.
pub fn focus_xml(title: &str, msg: &str, item: &str) -> String {
    format!(
        "<toast launch=\"{}\"><visual><binding template=\"ToastGeneric\"><text>{}</text><text>{}</text></binding></visual></toast>",
        args("open", item, ""),
        esc(msg),
        esc(title)
    )
}

fn plain_xml(msg: &str) -> String {
    format!("<toast><visual><binding template=\"ToastGeneric\"><text>{}</text></binding></visual></toast>", esc(msg))
}

/// A short tag naming the record's repeat, so a snoozed reminder replaces its earlier notification.
fn tag(item: &str, occ: &str) -> String {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    (item, occ).hash(&mut h);
    format!("{:016x}", h.finish())
}

pub fn reminder(app: &AppHandle, texts: &HashMap<String, String>, n: &Note, late: bool) {
    show(app, reminder_xml(texts, n, late), Some(tag(&n.item, &n.occ)), &n.title);
}

pub fn summary(app: &AppHandle, texts: &HashMap<String, String>, msg: &str) {
    show(app, summary_xml(texts, msg), Some("missed".into()), msg);
}

pub fn morning(app: &AppHandle, texts: &HashMap<String, String>, msg: &str) {
    show(app, morning_xml(texts, msg), Some("morning".into()), msg);
}

pub fn focus(app: &AppHandle, title: &str, msg: &str, item: &str) {
    show(app, focus_xml(title, msg, item), Some("focus".into()), msg);
}

/// The first time the window goes to the tray: where to turn that off.
pub fn hint(app: &AppHandle, texts: &HashMap<String, String>) {
    let msg = tx(texts, "cal.n.hint", "NekoRMedia stays in the tray to remind you. You can turn this off in the Calendar's settings.");
    show(app, plain_xml(&msg), None, &msg);
}

#[cfg_attr(not(windows), allow(dead_code))]
/// A press on a notification ("act|item|repeat"), with the chosen snooze time.
fn pressed(app: &AppHandle, a: &str, choice: &str) {
    let mut p = a.splitn(3, '|');
    let (act, item, occ) = (p.next().unwrap_or(""), p.next().unwrap_or(""), p.next().unwrap_or(""));
    super::sched::act(app, act, item, occ, choice);
}

#[cfg(windows)]
mod imp {
    use super::AUMID;
    use std::sync::Mutex;
    use tauri::AppHandle;
    use windows::core::{Interface, HSTRING, IInspectable};
    use windows::Data::Xml::Dom::XmlDocument;
    use windows::Foundation::{IPropertyValue, TypedEventHandler};
    use windows::UI::Notifications::{ToastActivatedEventArgs, ToastNotification, ToastNotificationManager};

    /// The notifications shown lately, kept so their buttons' handlers live as long as they can be pressed.
    static SHOWN: Mutex<Vec<ToastNotification>> = Mutex::new(Vec::new());

    fn winrt() {
        // the calling thread may already be in a COM apartment (the main thread is): that is fine
        let _ = unsafe { windows::Win32::System::WinRT::RoInitialize(windows::Win32::System::WinRT::RO_INIT_MULTITHREADED) };
    }

    /// The name and icon Windows shows on the notifications, for this user; the process takes the same id.
    pub fn register(icon: Option<&std::path::Path>) {
        use windows::Win32::System::Registry::{RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ};
        let key = HSTRING::from(format!("Software\\Classes\\AppUserModelId\\{AUMID}"));
        let set = |name: &str, value: &str| {
            let v: Vec<u16> = value.encode_utf16().chain(std::iter::once(0)).collect();
            unsafe { RegSetKeyValueW(HKEY_CURRENT_USER, &key, &HSTRING::from(name), REG_SZ.0, Some(v.as_ptr() as *const _), (v.len() * 2) as u32) }
        };
        let _ = set("DisplayName", "NekoRMedia");
        if let Some(p) = icon {
            let _ = set("IconUri", &p.to_string_lossy());
        }
    }

    /// Set before any window shows, so the taskbar groups the app as its shortcuts do.
    pub fn process_id() {
        let _ = unsafe { windows::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID(&HSTRING::from(AUMID)) };
    }

    fn input(args: &IInspectable) -> String {
        let read = || -> windows::core::Result<String> {
            let a = args.cast::<ToastActivatedEventArgs>()?;
            let v = a.UserInput()?.Lookup(&HSTRING::from("snz"))?;
            Ok(v.cast::<IPropertyValue>()?.GetString()?.to_string())
        };
        read().unwrap_or_default()
    }

    pub fn show(app: &AppHandle, xml: String, tag: Option<String>) -> Result<(), String> {
        winrt();
        let doc = XmlDocument::new().map_err(|e| e.to_string())?;
        doc.LoadXml(&HSTRING::from(xml)).map_err(|e| e.to_string())?;
        let t = ToastNotification::CreateToastNotification(&doc).map_err(|e| e.to_string())?;
        if let Some(tag) = tag {
            let _ = t.SetTag(&HSTRING::from(tag));
            let _ = t.SetGroup(&HSTRING::from("calendar"));
        }
        let app = app.clone();
        t.Activated(&TypedEventHandler::<ToastNotification, IInspectable>::new(move |_, args| {
            if let Some(args) = args.as_ref() {
                let a = args.cast::<ToastActivatedEventArgs>().and_then(|x| x.Arguments()).map(|s| s.to_string()).unwrap_or_default();
                super::pressed(&app, &a, &input(args));
            }
            Ok(())
        }))
        .map_err(|e| e.to_string())?;
        ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(AUMID)).and_then(|n| n.Show(&t)).map_err(|e| e.to_string())?;
        let mut s = SHOWN.lock().unwrap_or_else(|e| e.into_inner());
        s.push(t);
        let over = s.len().saturating_sub(32);
        s.drain(..over);
        Ok(())
    }
}

#[cfg(not(windows))]
mod imp {
    pub fn register(_: Option<&std::path::Path>) {}
    pub fn process_id() {}
    pub fn show(_: &tauri::AppHandle, _: String, _: Option<String>) -> Result<(), String> {
        Err("notifications are shown on Windows only".into())
    }
}

/// The notification on a thread of its own (WinRT may take a moment; the caller can be the main thread).
fn show(app: &AppHandle, xml: String, tag: Option<String>, what: &str) {
    let app = app.clone();
    let what = what.to_string();
    let _ = std::thread::Builder::new().name("calendar-toast".into()).spawn(move || {
        if let Err(e) = imp::show(&app, xml, tag) {
            crate::elog!("calendar: notification \"{what}\" not shown: {e}");
        }
    });
}

/// The process takes the app's id: called at the very start, before any window.
pub fn process_id() {
    imp::process_id();
}

/// The name and icon for the notifications: the window icon written as a PNG beside the calendar file.
pub fn init(app: &AppHandle, dir: &Path) {
    let icon = app.default_window_icon().and_then(|img| {
        let p = dir.join("icon.png");
        let _ = std::fs::create_dir_all(dir);
        let f = std::fs::File::create(&p).ok()?;
        let mut enc = png::Encoder::new(std::io::BufWriter::new(f), img.width(), img.height());
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Eight);
        enc.write_header().ok()?.write_image_data(img.rgba()).ok()?;
        Some(p)
    });
    imp::register(icon.as_deref());
}

#[cfg(test)]
mod tests {
    use super::*;

    fn note(task: bool, urgent: bool) -> Note {
        Note { item: "a1".into(), occ: "2027-01-04T15:00".into(), title: "Call <Dima> & co".into(), when: "in 15 min, 15:00–16:30".into(), body: "line 1\nline 2".into(), task, urgent }
    }

    #[test]
    fn buttons_and_escaping() {
        let x = reminder_xml(&HashMap::new(), &note(true, false), false);
        assert!(x.starts_with("<toast launch=\"open|a1|2027-01-04T15:00\">"));
        assert!(x.contains("<text>Call &lt;Dima&gt; &amp; co</text>"));
        assert!(x.contains("arguments=\"snooze|a1|2027-01-04T15:00\""));
        assert!(x.contains("arguments=\"done|a1|2027-01-04T15:00\""));
        assert!(x.contains("<selection id=\"tomorrow\""));
        assert!(!x.contains("scenario"));
        // an event has no "Done"; an urgent one stays on screen
        let x = reminder_xml(&HashMap::new(), &note(false, true), true);
        assert!(!x.contains("done|") && x.contains("scenario=\"reminder\"") && x.contains("missed · "));
        let ru: HashMap<String, String> = [("cal.n.snooze".to_string(), "Отложить".to_string())].into();
        assert!(reminder_xml(&ru, &note(true, false), false).contains("content=\"Отложить\""));
        assert!(summary_xml(&HashMap::new(), "3 reminders").contains("arguments=\"missed||\""));
    }
}
