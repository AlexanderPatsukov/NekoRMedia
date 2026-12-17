//! Watching the screen without pictures. Every 0.4 s the windows are looked at (which are open, their titles, which is
//! in front, which are minimized) and what changed is kept as numbered lines, so the Assistant reads only what is new
//! since it last asked: "opened: Telegram.exe …", a title going from one chat to another. How much a picture changed
//! is told by a 64x36 grey copy of it, compared with the one before: a picture goes to the model only when it asks.
//! The watching stops by itself when nobody has asked for 15 minutes.

#![cfg_attr(not(windows), allow(dead_code))]

use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use super::win::{imp, shrink_bgra};

type Result<T> = std::result::Result<T, String>;

#[derive(Clone, PartialEq, Debug)]
pub struct Win {
    pub title: String,
    pub program: String,
    pub minimized: bool,
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Kind {
    Title,
    Other,
}

/// One change: the window it is about, its kind, the words; for a title, the title before.
#[derive(Clone, PartialEq, Debug)]
pub struct Change {
    pub win: i64,
    pub kind: Kind,
    pub text: String,
    pub from: String,
}

fn named(w: &Win) -> String {
    let t: String = w.title.chars().take(100).collect();
    if t.trim().is_empty() {
        w.program.clone()
    } else {
        format!("{} \"{}\"", w.program, t)
    }
}

/// What changed between two looks at the windows, in words: closed, opened, retitled, minimized or shown again, and
/// the window now in front.
pub fn diff(old: &HashMap<i64, Win>, new: &HashMap<i64, Win>, old_fg: i64, new_fg: i64) -> Vec<Change> {
    let mut out = Vec::new();
    let other = |win: i64, text: String| Change { win, kind: Kind::Other, text, from: String::new() };
    let mut ids: Vec<&i64> = old.keys().chain(new.keys()).collect();
    ids.sort();
    ids.dedup();
    for &id in ids {
        match (old.get(&id), new.get(&id)) {
            (Some(a), None) => out.push(other(id, format!("closed: {}", named(a)))),
            (None, Some(b)) => out.push(other(id, format!("opened: {} (window {id})", named(b)))),
            (Some(a), Some(b)) => {
                if a.title != b.title {
                    out.push(Change { win: id, kind: Kind::Title, text: title_text(b, id, &a.title), from: a.title.clone() });
                }
                if a.minimized != b.minimized {
                    out.push(other(id, format!("{}: {}", if b.minimized { "minimized" } else { "shown again" }, named(b))));
                }
            }
            (None, None) => {}
        }
    }
    if new_fg != old_fg {
        if let Some(b) = new.get(&new_fg) {
            out.push(other(new_fg, format!("in front now: {} (window {new_fg})", named(b))));
        }
    }
    out
}

fn title_text(b: &Win, id: i64, from: &str) -> String {
    let cut = |s: &str| s.chars().take(100).collect::<String>();
    format!("title of {} (window {id}): \"{}\" → \"{}\"", b.program, cut(from), cut(&b.title))
}

/// How much of two grey pictures of the same size differs (0..1): the part of the points that changed by more than a
/// little (a blinking cursor or a clock is a point or two).
pub fn changed_part(a: &[u8], b: &[u8]) -> f64 {
    if a.len() != b.len() || a.is_empty() {
        return 1.0;
    }
    let n = a.iter().zip(b).filter(|(x, y)| (**x as i16 - **y as i16).abs() > 24).count();
    n as f64 / a.len() as f64
}

struct Ev {
    n: u64,
    at: Instant,
    c: Change,
}

struct St {
    n: u64,
    evs: VecDeque<Ev>,
    wins: HashMap<i64, Win>,
    fg: i64,
    read: Instant,
    running: bool,
    thumbs: HashMap<String, Vec<u8>>,
}

static ST: Mutex<Option<St>> = Mutex::new(None);
const KEEP: usize = 300;
const IDLE: Duration = Duration::from_secs(15 * 60);

fn fresh() -> St {
    St { n: 0, evs: VecDeque::new(), wins: HashMap::new(), fg: 0, read: Instant::now(), running: false, thumbs: HashMap::new() }
}

fn to_map(list: Vec<(i64, String, String, bool)>) -> HashMap<i64, Win> {
    list.into_iter().map(|(id, title, program, minimized)| (id, Win { title, program, minimized })).collect()
}

impl St {
    fn push(&mut self, c: Change) {
        // a title changing again and again (a player's time, a page loading) is one line from the first to the last
        if c.kind == Kind::Title {
            if let Some(last) = self.evs.back_mut() {
                if last.c.kind == Kind::Title && last.c.win == c.win && last.at.elapsed() < Duration::from_secs(10) {
                    let from = last.c.from.clone();
                    if c.text.ends_with(&format!("→ \"{}\"", from.chars().take(100).collect::<String>())) {
                        self.evs.pop_back();
                        return;
                    }
                    let to = c.text.rsplit_once(" → ").map(|(_, t)| t.to_string()).unwrap_or_default();
                    let head = last.c.text.rsplit_once(" → ").map(|(h, _)| h.to_string()).unwrap_or_default();
                    last.c.text = format!("{head} → {to}");
                    last.at = Instant::now();
                    return;
                }
            }
        }
        self.n += 1;
        self.evs.push_back(Ev { n: self.n, at: Instant::now(), c });
        while self.evs.len() > KEEP {
            self.evs.pop_front();
        }
    }
}

/// Starts the watching if it is not on (the windows as they are now are the start: no lines for them).
fn ensure() {
    let Ok(mut g) = ST.lock() else { return };
    let st = g.get_or_insert_with(fresh);
    st.read = Instant::now();
    if st.running {
        return;
    }
    let (list, fg) = imp::snapshot();
    st.wins = to_map(list);
    st.fg = fg;
    st.running = true;
    drop(g);
    std::thread::spawn(|| loop {
        std::thread::sleep(Duration::from_millis(400));
        let (list, fg) = imp::snapshot();
        let Ok(mut g) = ST.lock() else { return };
        let Some(st) = g.as_mut() else { return };
        if st.read.elapsed() > IDLE {
            st.running = false;
            st.thumbs.clear();
            return;
        }
        let new = to_map(list);
        for c in diff(&st.wins, &new, st.fg, fg) {
            st.push(c);
        }
        st.wins = new;
        st.fg = fg;
    });
}

/// The lines after `since` (0: none, only where the count is now), with how long ago each was.
#[tauri::command]
pub async fn assistant_watch_events(since: Option<u64>) -> Result<Value> {
    ensure();
    let g = ST.lock().map_err(|e| e.to_string())?;
    let st = g.as_ref().ok_or("not watching")?;
    let since = since.unwrap_or(st.n);
    let lost = st.evs.front().is_some_and(|e| e.n > since + 1);
    let events: Vec<Value> = st.evs.iter().filter(|e| e.n > since).map(|e| json!({ "n": e.n, "ago": e.at.elapsed().as_secs_f64(), "text": e.c.text })).collect();
    Ok(json!({ "events": events, "last": st.n, "lost": lost }))
}

/// How much of the screen (or a window) looks different since the last time this key asked: null the first time.
#[tauri::command]
pub async fn assistant_screen_change(window: Option<i64>, key: String) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let (bgra, w, h, _, _) = super::overlay::unseen(window.is_none(), || imp::grab(window))?;
        let small = shrink_bgra(&bgra, w, h, 64, 36);
        let grey: Vec<u8> = small.chunks_exact(4).map(|p| ((p[0] as u32 * 3 + p[1] as u32 * 6 + p[2] as u32) / 10) as u8).collect();
        let k = format!("{key}:{}", window.unwrap_or(0));
        let mut g = ST.lock().map_err(|e| e.to_string())?;
        let st = g.get_or_insert_with(fresh);
        st.read = Instant::now();
        // keys of waits long over are dropped now and then
        if st.thumbs.len() > 40 {
            st.thumbs.retain(|k, _| k.starts_with("tool:"));
        }
        let changed = st.thumbs.get(&k).map(|old| changed_part(old, &grey));
        st.thumbs.insert(k, grey);
        Ok(json!({ "changed": changed }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The elements of a window whose name or value has the text (at most 5), read without touching the numbers ui_tree
/// gave the model.
#[tauri::command]
pub async fn assistant_ui_has(window: i64, text: String) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || imp::ui_has(window, &text).map(|found| json!({ "found": found })))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn w(title: &str, program: &str, minimized: bool) -> Win {
        Win { title: title.into(), program: program.into(), minimized }
    }

    #[test]
    fn says_what_opened_closed_retitled_and_came_to_the_front() {
        let old: HashMap<i64, Win> = [(1, w("Мама", "Telegram.exe", false)), (2, w("Notes.txt - Notepad", "notepad.exe", false))].into();
        let new: HashMap<i64, Win> = [(1, w("Работа", "Telegram.exe", false)), (3, w("YouTube", "chrome.exe", false))].into();
        let t: Vec<String> = diff(&old, &new, 1, 3).into_iter().map(|c| c.text).collect();
        assert_eq!(
            t,
            vec![
                "title of Telegram.exe (window 1): \"Мама\" → \"Работа\"".to_string(),
                "closed: notepad.exe \"Notes.txt - Notepad\"".into(),
                "opened: chrome.exe \"YouTube\" (window 3)".into(),
                "in front now: chrome.exe \"YouTube\" (window 3)".into(),
            ]
        );
        let new2: HashMap<i64, Win> = [(1, w("Мама", "Telegram.exe", true))].into();
        let old2: HashMap<i64, Win> = [(1, w("Мама", "Telegram.exe", false))].into();
        assert_eq!(diff(&old2, &new2, 1, 1)[0].text, "minimized: Telegram.exe \"Мама\"");
        assert!(diff(&new2, &new2, 1, 1).is_empty());
    }

    #[test]
    fn a_title_changing_again_and_again_is_one_line() {
        let mut st = fresh();
        let b = |t: &str| w(t, "player.exe", false);
        st.push(Change { win: 5, kind: Kind::Title, text: title_text(&b("0:01"), 5, "0:00"), from: "0:00".into() });
        st.push(Change { win: 5, kind: Kind::Title, text: title_text(&b("0:02"), 5, "0:01"), from: "0:01".into() });
        assert_eq!(st.evs.len(), 1);
        assert_eq!(st.evs[0].c.text, "title of player.exe (window 5): \"0:00\" → \"0:02\"");
        // back to where it started: nothing changed
        st.push(Change { win: 5, kind: Kind::Title, text: title_text(&b("0:00"), 5, "0:02"), from: "0:02".into() });
        assert!(st.evs.is_empty());
    }

    /// On a real desktop (cargo test -- --ignored live): the windows, a text in one of them, the screen compared.
    #[test]
    #[ignore]
    #[cfg(windows)]
    fn live() {
        let (list, fg) = imp::snapshot();
        println!("windows: {}, in front: {fg}", list.len());
        for (id, t, p, m) in list.iter().take(6) {
            println!("  {id} {p} {t:?} min={m}");
        }
        let (id, title, ..) = list.iter().find(|w| !w.3 && !w.1.is_empty()).expect("a window").clone();
        let word: String = title.split_whitespace().next().unwrap_or("").to_string();
        let t0 = Instant::now();
        println!("ui_has({id}, {word:?}) = {:?} in {:?}", imp::ui_has(id, &word), t0.elapsed());
        let t0 = Instant::now();
        let r1 = tauri::async_runtime::block_on(assistant_screen_change(None, "t".into())).unwrap();
        let r2 = tauri::async_runtime::block_on(assistant_screen_change(None, "t".into())).unwrap();
        println!("screen change: {r1} then {r2} in {:?}", t0.elapsed());
        let e = tauri::async_runtime::block_on(assistant_watch_events(Some(0))).unwrap();
        println!("events: {e}");
    }

    #[test]
    fn a_picture_changed_by_a_point_or_two_is_still() {
        let a = vec![100u8; 64 * 36];
        let mut b = a.clone();
        b[0] = 200;
        assert!(changed_part(&a, &b) < 0.01);
        for p in b.iter_mut().take(1000) {
            *p = 10;
        }
        assert!(changed_part(&a, &b) > 0.4);
        assert_eq!(changed_part(&a, &a), 0.0);
    }
}
