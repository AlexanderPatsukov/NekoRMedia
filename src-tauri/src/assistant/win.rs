//! The Assistant's hands on the computer: programs and windows, pictures of the screen, the elements of another
//! program's window through UI Automation (read with numbers, like a page), the mouse and keyboard by `SendInput`,
//! the clipboard, processes, what the computer has and its sound volume, and a Windows notification. Before the mouse
//! or a click lands in another program, a purple frame shows the spot for a moment. What may be done where is decided
//! in `rules::judge_pc` (the page asks the person first); the steps that are never taken are refused here again.

// the helpers are for Windows (and the tests) only
#![cfg_attr(not(windows), allow(dead_code))]

use super::rules::{judge_pc, PcAct, Verdict};
use serde::Serialize;
use serde_json::{json, Value};
use std::sync::Mutex;

type Result<T> = std::result::Result<T, String>;

/// UI Automation's control types by name (UIA_ButtonControlTypeId is 50000 and so on).
pub fn role_name(id: i32) -> &'static str {
    const NAMES: [&str; 41] = [
        "button", "calendar", "checkbox", "combobox", "edit", "link", "image", "listitem", "list", "menu", "menubar", "menuitem", "progressbar", "radio", "scrollbar", "slider", "spinner", "statusbar", "tab", "tabitem", "text", "toolbar", "tooltip", "tree", "treeitem", "custom", "group", "thumb", "datagrid", "dataitem", "document", "splitbutton", "window", "pane", "header", "headeritem", "table", "titlebar", "separator", "semanticzoom", "appbar",
    ];
    usize::try_from(id - 50000).ok().and_then(|i| NAMES.get(i)).copied().unwrap_or("element")
}

/// Roles a person acts on: shown even without a name.
pub fn actionable(role: &str) -> bool {
    matches!(role, "button" | "checkbox" | "combobox" | "edit" | "link" | "listitem" | "menuitem" | "radio" | "slider" | "spinner" | "tabitem" | "treeitem" | "document" | "splitbutton" | "dataitem" | "headeritem")
}

/// Where the last picture of the screen came from: a point on it is `left + x / scale` on the screen.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct Shot {
    pub left: i32,
    pub top: i32,
    pub scale: f64,
}

static LAST_SHOT: Mutex<Option<Shot>> = Mutex::new(None);

/// A point on the last picture as a point on the screen.
pub fn to_screen(shot: Shot, x: f64, y: f64) -> (i32, i32) {
    let s = if shot.scale > 0.0 { shot.scale } else { 1.0 };
    (shot.left + (x / s).round() as i32, shot.top + (y / s).round() as i32)
}

fn last_shot() -> Result<Shot> {
    LAST_SHOT.lock().map_err(|e| e.to_string())?.ok_or_else(|| "take a screen_shot first: points are given on the last picture".to_string())
}

// ---- for the layer on the screen (overlay.rs) ------------------------------------------------------------------

/// A point of the last picture on the screen.
pub(crate) fn pic_to_screen(x: f64, y: f64) -> Result<(i32, i32)> {
    Ok(to_screen(last_shot()?, x, y))
}

/// Where an element of the last ui_tree is on the screen (left, top, right, bottom).
pub(crate) fn element_rect(n: usize) -> Result<(i32, i32, i32, i32)> {
    let f = imp::ui_facts(n)?;
    let r: Vec<i32> = f["rect"].as_array().map(|a| a.iter().map(|v| v.as_i64().unwrap_or(0) as i32).collect()).unwrap_or_default();
    match r.as_slice() {
        [l, t, r, b] if r > l && b > t => Ok((*l, *t, *r, *b)),
        _ => Err(format!("element {n} is not on the screen now (hidden or scrolled away): read the window again with ui_tree")),
    }
}

/// The box that has the keyboard in the window read last (`front`: in the window in front), else that window.
pub(crate) fn focus_rect(front: bool) -> Option<(i32, i32, i32, i32)> {
    imp::focus_rect(front)
}

/// Where the mouse pointer is.
pub(crate) fn pointer() -> (i32, i32) {
    imp::cursor()
}

/// Where the Assistant pressed (click, double, right, drag), typed (type) or scrolled (up, down): a ring on the
/// layer in Skydive with its pointer shown, else the purple frame (not for typing).
pub(crate) fn spot(l: i32, t: i32, r: i32, b: i32, kind: &str) {
    if super::overlay::rings_on() {
        super::overlay::mark(kind, l, t, r, b);
    } else if kind != "type" {
        imp::flash(l, t, r, b);
    }
}

/// The size a picture is made to fit `max` on its longer side, and how much smaller that is.
pub fn fit(w: u32, h: u32, max: u32) -> (u32, u32, f64) {
    let long = w.max(h).max(1);
    if long <= max {
        return (w, h, 1.0);
    }
    let s = max as f64 / long as f64;
    (((w as f64 * s).round() as u32).max(1), ((h as f64 * s).round() as u32).max(1), s)
}

/// A BGRA picture made smaller (each new pixel the average of the ones it covers) as RGBA.
pub fn shrink_bgra(src: &[u8], w: u32, h: u32, w2: u32, h2: u32) -> Vec<u8> {
    let (w, h, w2, h2) = (w as usize, h as usize, w2 as usize, h2 as usize);
    let mut out = vec![0u8; w2 * h2 * 4];
    for y in 0..h2 {
        let (y0, y1) = (y * h / h2, ((y + 1) * h / h2).max(y * h / h2 + 1).min(h));
        for x in 0..w2 {
            let (x0, x1) = (x * w / w2, ((x + 1) * w / w2).max(x * w / w2 + 1).min(w));
            let mut acc = [0u32; 3];
            let mut n = 0u32;
            for sy in y0..y1 {
                let row = &src[(sy * w + x0) * 4..(sy * w + x1) * 4];
                for p in row.chunks_exact(4) {
                    acc[0] += p[2] as u32;
                    acc[1] += p[1] as u32;
                    acc[2] += p[0] as u32;
                    n += 1;
                }
            }
            let o = (y * w2 + x) * 4;
            let n = n.max(1);
            out[o] = (acc[0] / n) as u8;
            out[o + 1] = (acc[1] / n) as u8;
            out[o + 2] = (acc[2] / n) as u8;
            out[o + 3] = 255;
        }
    }
    out
}

/// One key going down or up.
#[derive(Debug, PartialEq, Clone, Copy)]
pub enum Stroke {
    /// a virtual key
    Vk(u16, bool),
    /// a UTF-16 unit typed as itself (any language, no keyboard layout)
    Unit(u16, bool),
}

/// "Ctrl+S", "Alt+F4", "Enter Enter" as key presses: the held keys go down first and up last.
pub fn key_strokes(keys: &str) -> Result<Vec<Stroke>> {
    let mut out = Vec::new();
    for k in crate::browser::input::parse_keys(keys)? {
        let held: Vec<u16> = [(2, 0x11u16), (8, 0x10), (1, 0x12), (4, 0x5B)].iter().filter(|(bit, _)| k.modifiers & bit != 0).map(|&(_, vk)| vk).collect();
        for &vk in &held {
            out.push(Stroke::Vk(vk, true));
        }
        if k.vk != 0 {
            out.push(Stroke::Vk(k.vk as u16, true));
            out.push(Stroke::Vk(k.vk as u16, false));
        } else {
            for u in k.key.encode_utf16() {
                out.push(Stroke::Unit(u, true));
                out.push(Stroke::Unit(u, false));
            }
        }
        for &vk in held.iter().rev() {
            out.push(Stroke::Vk(vk, false));
        }
    }
    Ok(out)
}

/// Text as key presses: new lines are Shift+Enter, tabs are Tab, the rest typed as it is. A plain Enter sends the
/// message in a messenger or a chat box, so a text of several lines would go out line by line (and without the
/// person's yes to sending); Shift+Enter is a new line there, in editors and in documents. To send, Enter is pressed
/// as a key, on its own.
pub fn text_strokes(text: &str) -> Vec<Stroke> {
    let mut out = Vec::new();
    // a new line at the very end would be a lone Shift+Enter after the words: left out, it means nothing typed
    for c in text.trim_end_matches(['\r', '\n']).chars() {
        match c {
            '\r' => {}
            '\n' => out.extend([Stroke::Vk(0x10, true), Stroke::Vk(0x0D, true), Stroke::Vk(0x0D, false), Stroke::Vk(0x10, false)]),
            '\t' => out.extend([Stroke::Vk(0x09, true), Stroke::Vk(0x09, false)]),
            c => {
                let mut b = [0u16; 2];
                for &u in c.encode_utf16(&mut b).iter() {
                    out.push(Stroke::Unit(u, true));
                    out.push(Stroke::Unit(u, false));
                }
            }
        }
    }
    out
}

/// Refuses what is never done; the page has asked the person for the rest.
fn guard(a: &PcAct) -> Result<()> {
    match judge_pc(a) {
        Verdict::Never(why) => Err(format!("not done: the Assistant never does this ({why})")),
        _ => Ok(()),
    }
}

async fn off<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

// ---- commands ----------------------------------------------------------------------------------------------------

/// Opens a file, a folder, a web address or a program the way a double click does.
#[tauri::command]
pub async fn assistant_open(target: String) -> Result<Value> {
    let t = target.trim().to_string();
    guard(&PcAct { kind: "open".into(), text: t.clone(), ..Default::default() })?;
    off(move || {
        imp::open(&t)?;
        super::did(&format!("opened {t}"));
        Ok(json!({ "opened": t }))
    })
    .await
}

#[tauri::command]
pub async fn assistant_windows() -> Result<Value> {
    off(imp::windows).await
}

/// The program and title of a window, for the rules.
#[tauri::command]
pub async fn assistant_window_facts(id: i64) -> Result<Value> {
    off(move || imp::window_facts(id)).await
}

/// focus, close (like its cross), min, max, restore, move (x, y, width, height).
#[tauri::command]
pub async fn assistant_window(id: i64, action: String, x: Option<i32>, y: Option<i32>, width: Option<i32>, height: Option<i32>) -> Result<Value> {
    off(move || {
        let f = imp::window_facts(id)?;
        let kind = match action.as_str() {
            "close" => "window_close",
            "focus" => "window_focus",
            _ => "window_move",
        };
        guard(&PcAct { kind: kind.into(), program: s(&f["program"]), title: s(&f["title"]), own: f["own"].as_bool().unwrap_or(false), ..Default::default() })?;
        imp::window(id, &action, x, y, width, height)?;
        super::did(&format!("window {action}: {} ({})", s(&f["title"]), s(&f["program"])));
        Ok(json!({ "done": action, "title": f["title"] }))
    })
    .await
}

fn s(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_string()
}

// ---- the person's programs --------------------------------------------------------------------------------------

/// A program from the Start menu: its name, and what starts it (`shell:AppsFolder\<id>`: desktop and Store ones alike).
#[derive(Clone, Debug, PartialEq)]
pub struct App {
    pub name: String,
    pub id: String,
}

/// lower-case, ё as е, letters and digits with one space between words
fn norm(s: &str) -> String {
    let t: String = s.to_lowercase().chars().map(|c| if c == 'ё' { 'е' } else if c.is_alphanumeric() { c } else { ' ' }).collect();
    t.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// How well a name fits what was asked (lower is better): the same, has it as a whole word, starts with it, a word
/// starts with it, has it inside, or is part of it ("telegram desktop" asked, "Telegram" there).
fn fit_score(name: &str, q: &str) -> Option<u8> {
    let (n, q) = (norm(name), norm(q));
    if q.is_empty() || n.is_empty() {
        return None;
    }
    if n == q {
        Some(0)
    } else if format!(" {n} ").contains(&format!(" {q} ")) {
        Some(1)
    } else if n.starts_with(&q) {
        Some(2)
    } else if n.split(' ').any(|w| w.starts_with(&q)) {
        Some(3)
    } else if n.contains(&q) {
        Some(4)
    } else if n.chars().count() >= 3 && q.split(' ').any(|w| w == n || n.split(' ').all(|x| q.contains(x))) {
        Some(5)
    } else {
        None
    }
}

/// The programs that fit a name, best first.
pub fn find_apps<'a>(apps: &'a [App], q: &str) -> Vec<&'a App> {
    let mut hits: Vec<(u8, &App)> = apps.iter().filter_map(|a| fit_score(&a.name, q).map(|s| (s, a))).collect();
    hits.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.name.len().cmp(&b.1.name.len())));
    hits.into_iter().map(|h| h.1).collect()
}

/// Windows' own list of the Start menu's programs (what `Get-StartApps` gives), kept two minutes. Links to sites
/// ("Steam Support Center") are left out: those are pages, not programs.
fn start_apps() -> Result<Vec<App>> {
    use std::time::{Duration, Instant};
    static CACHE: Mutex<Option<(Instant, Vec<App>)>> = Mutex::new(None);
    if let Some((at, list)) = CACHE.lock().unwrap().as_ref() {
        if at.elapsed() < Duration::from_secs(120) {
            return Ok(list.clone());
        }
    }
    let mut cmd = std::process::Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-StartApps | Select-Object Name,AppID | ConvertTo-Json -Compress"]);
    crate::grab::quiet(&mut cmd);
    let out = cmd.output().map_err(|e| format!("the list of programs: {e}"))?;
    let v: Value = serde_json::from_slice(&out.stdout).map_err(|e| format!("the list of programs: {e}"))?;
    let items = match v {
        Value::Array(a) => a,
        one => vec![one],
    };
    let list: Vec<App> = items
        .iter()
        .map(|x| App { name: s(&x["Name"]), id: s(&x["AppID"]) })
        .filter(|a| !a.name.is_empty() && !a.id.is_empty() && !a.id.contains("://"))
        .collect();
    *CACHE.lock().unwrap() = Some((Instant::now(), list.clone()));
    Ok(list)
}

/// The programs in the Start menu, all or those that fit a name.
#[tauri::command]
pub async fn assistant_apps(query: Option<String>) -> Result<Value> {
    off(move || {
        let all = start_apps()?;
        let q = query.unwrap_or_default();
        let list: Vec<&App> = if q.trim().is_empty() { all.iter().collect() } else { find_apps(&all, &q) };
        let shown: Vec<Value> = list.iter().take(80).map(|a| json!({ "name": a.name })).collect();
        Ok(json!({ "apps": shown, "total": list.len() }))
    })
    .await
}

/// A program by its name: its window brought to the front when it is open, else started from the Start menu (a program
/// that runs in the tray shows its window then). A window whose title only mentions the name (a site in a browser)
/// is the last choice.
#[tauri::command]
pub async fn assistant_app_open(name: String) -> Result<Value> {
    off(move || {
        let q = name.trim().to_string();
        if q.is_empty() {
            return Err("give the program's name".into());
        }
        let wins = imp::windows()?;
        let wins: Vec<&Value> = wins["windows"].as_array().map(|a| a.iter().filter(|w| !w["own"].as_bool().unwrap_or(false)).collect()).unwrap_or_default();
        let by_program = wins.iter().find(|w| {
            let p = s(&w["program"]);
            let b = p.rsplit(['\\', '/']).next().unwrap_or(&p).trim_end_matches(".exe").trim_end_matches(".EXE").to_string();
            fit_score(&b, &q).is_some_and(|x| x <= 3)
        });
        let focus = |w: &Value| -> Result<Value> {
            let id = w["id"].as_i64().unwrap_or_default();
            let f = imp::window_facts(id)?;
            guard(&PcAct { kind: "window_focus".into(), program: s(&f["program"]), title: s(&f["title"]), own: false, ..Default::default() })?;
            imp::window(id, "focus", None, None, None, None)?;
            super::did(&format!("program brought to the front: {} ({})", s(&f["title"]), s(&f["program"])));
            Ok(json!({ "focused": f["title"], "program": f["program"], "window": id }))
        };
        if let Some(w) = by_program {
            return focus(w);
        }
        let apps = start_apps()?;
        if let Some(a) = find_apps(&apps, &q).first() {
            guard(&PcAct { kind: "app_open".into(), title: a.name.clone(), program: a.id.clone(), ..Default::default() })?;
            imp::open_app(&a.id)?;
            super::did(&format!("program started: {}", a.name));
            // its window needs a moment
            std::thread::sleep(std::time::Duration::from_millis(1500));
            return Ok(json!({ "opened": a.name, "note": "look for its window with windows_list" }));
        }
        if let Some(w) = wins.iter().find(|w| norm(&s(&w["title"])).contains(&norm(&q))) {
            return focus(w);
        }
        Err(format!("there is no program called «{q}» on this computer (look with apps); its site can be opened in the Browser"))
    })
    .await
}

/// A picture of the whole screen or of one window, at most `max` pixels on its longer side.
#[tauri::command]
pub async fn assistant_screen_shot(window: Option<i64>, max: Option<u32>, save: Option<String>, monitor: Option<String>, region: Option<Vec<f64>>, notes: Option<bool>) -> Result<Value> {
    off(move || {
        let (mons, front) = imp::monitors();
        // a part of the screen (left, top, right, bottom): a region of the last picture (to look closer), or a monitor
        let part = if window.is_some() {
            None
        } else if let Some(r) = region.as_ref() {
            Some(region_on_screen(last_shot()?, r)?)
        } else {
            match monitor.as_deref().map(str::trim) {
                None | Some("") | Some("all") => None,
                Some("front") => front.and_then(|i| mons.get(i).copied()),
                Some(n) => {
                    let i: usize = n.parse().map_err(|_| "monitor: all, front, or a monitor's number from 1".to_string())?;
                    Some(*mons.get(i.wrapping_sub(1)).ok_or_else(|| format!("there is no monitor {i}: there are {}", mons.len()))?)
                }
            }
        };
        let grab = || imp::grab(window);
        let (bgra, w, h, left, top) = if notes == Some(true) && window.is_none() { super::overlay::seen(grab)? } else { super::overlay::unseen(window.is_none(), grab)? };
        let (bgra, w, h, left, top) = match part {
            Some(p) => crop(&bgra, w, h, left, top, p)?,
            None => (bgra, w, h, left, top),
        };
        let (w2, h2, scale) = fit(w, h, max.unwrap_or(1600).clamp(400, 2400));
        let rgba = if scale < 1.0 {
            shrink_bgra(&bgra, w, h, w2, h2)
        } else {
            let mut v = bgra;
            for p in v.chunks_exact_mut(4) {
                p.swap(0, 2);
                p[3] = 255;
            }
            v
        };
        let mut png_bytes = Vec::new();
        {
            let mut enc = png::Encoder::new(&mut png_bytes, w2, h2);
            enc.set_color(png::ColorType::Rgba);
            enc.set_depth(png::BitDepth::Eight);
            let mut wr = enc.write_header().map_err(|e| e.to_string())?;
            wr.write_image_data(&rgba).map_err(|e| e.to_string())?;
        }
        // kept as a file too, to attach it somewhere (the same picture the model sees)
        if let Some(p) = save.filter(|p| !p.trim().is_empty()) {
            let path = std::path::PathBuf::from(&p);
            if super::fs::is_protected(&path) {
                return Err("not done: the Assistant never writes in Windows' own folders".into());
            }
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
            }
            std::fs::write(&path, &png_bytes).map_err(|e| format!("{p}: {e}"))?;
            super::did(&format!("saved a picture of the screen to {p}"));
        }
        let shot = Shot { left, top, scale };
        *LAST_SHOT.lock().map_err(|e| e.to_string())? = Some(shot);
        use base64::Engine;
        let monitors: Vec<Value> = mons
            .iter()
            .enumerate()
            .map(|(i, m)| json!({ "n": i + 1, "left": m.0, "top": m.1, "width": m.2 - m.0, "height": m.3 - m.1, "front": front == Some(i) }))
            .collect();
        Ok(json!({ "png": base64::engine::general_purpose::STANDARD.encode(&png_bytes), "width": w2, "height": h2, "screen": { "left": left, "top": top, "width": w, "height": h }, "monitors": monitors }))
    })
    .await
}

/// A region of the last picture (x, y, x2, y2 in its pixels) on the screen.
fn region_on_screen(shot: Shot, r: &[f64]) -> Result<(i32, i32, i32, i32)> {
    if r.len() != 4 || r.iter().any(|v| !v.is_finite()) {
        return Err("region: four numbers, x, y, x2, y2 on the last picture".into());
    }
    let (l, t) = to_screen(shot, r[0].min(r[2]), r[1].min(r[3]));
    let (rr, b) = to_screen(shot, r[0].max(r[2]), r[1].max(r[3]));
    if rr - l < 16 || b - t < 16 {
        return Err("region: too small; give a box around the place, with some room".into());
    }
    Ok((l, t, rr, b))
}

/// The part (left, top, right, bottom on the screen) of a picture taken at left, top.
fn crop(bgra: &[u8], w: u32, h: u32, left: i32, top: i32, p: (i32, i32, i32, i32)) -> Result<(Vec<u8>, u32, u32, i32, i32)> {
    let l = p.0.max(left);
    let t = p.1.max(top);
    let r = p.2.min(left + w as i32);
    let b = p.3.min(top + h as i32);
    if r - l < 8 || b - t < 8 {
        return Err("that part is off the screen".into());
    }
    let (cw, ch) = ((r - l) as usize, (b - t) as usize);
    let (x0, y0) = ((l - left) as usize, (t - top) as usize);
    let mut out = Vec::with_capacity(cw * ch * 4);
    for y in y0..y0 + ch {
        let row = (y * w as usize + x0) * 4;
        out.extend_from_slice(&bgra[row..row + cw * 4]);
    }
    Ok((out, cw as u32, ch as u32, l, t))
}

/// The elements of a window, numbered; the numbers are used by ui_act until the next read.
#[tauri::command]
pub async fn assistant_ui_tree(window: i64, max: Option<usize>, find: Option<String>) -> Result<Value> {
    off(move || imp::ui_tree(window, max.unwrap_or(300).clamp(20, 800), find)).await
}

/// What is known about a numbered element, for the rules.
#[tauri::command]
pub async fn assistant_ui_facts(id: usize) -> Result<Value> {
    off(move || imp::ui_facts(id)).await
}

/// click, focus, type (text; replace: put it in place of what is there), key (keys) on a numbered element; key with
/// no element goes to the window that was read last.
#[tauri::command]
pub async fn assistant_ui_act(id: Option<usize>, action: String, text: Option<String>, keys: Option<String>, replace: Option<bool>, bg: Option<bool>) -> Result<Value> {
    off(move || {
        let f = match id {
            Some(i) => imp::ui_facts(i)?,
            None => imp::last_window_facts()?,
        };
        let kind = match action.as_str() {
            "click" | "focus" => "ui_click",
            "type" => "ui_type",
            _ => "ui_key",
        };
        guard(&PcAct {
            kind: kind.into(),
            program: s(&f["program"]),
            title: s(&f["title"]),
            own: f["own"].as_bool().unwrap_or(false),
            label: s(&f["label"]),
            role: s(&f["role"]),
            password: f["password"].as_bool().unwrap_or(false),
            keys: keys.clone().unwrap_or_default(),
            text: text.clone().unwrap_or_default(),
            ..Default::default()
        })?;
        let r = imp::ui_act(id, &action, text.as_deref().unwrap_or(""), keys.as_deref().unwrap_or(""), replace.unwrap_or(false), bg.unwrap_or(false))?;
        super::did(&format!("{action} in {} ({}): {}", s(&f["title"]), s(&f["program"]), s(&f["label"])));
        Ok(r)
    })
    .await
}

/// Skydive's instant commands, said without the model: what is under the mouse pointer (front false), or the program
/// they go to (front true): the window in front, or the one under this app's own window when the person spoke here.
#[tauri::command]
pub async fn assistant_here_facts(front: bool) -> Result<Value> {
    off(move || {
        if front {
            return imp::front_facts();
        }
        let (x, y) = imp::cursor();
        let mut f = imp::point_facts(x, y)?;
        f["x"] = json!(x);
        f["y"] = json!(y);
        Ok(f)
    })
    .await
}

/// An instant command: click, double, right or scroll (dy notches, down is positive) where the mouse pointer is;
/// key (keys) or type (text) in the program `assistant_here_facts(true)` names, brought to the front.
#[tauri::command]
pub async fn assistant_here(action: String, keys: Option<String>, text: Option<String>, dy: Option<i32>) -> Result<Value> {
    off(move || match action.as_str() {
        "click" | "double" | "right" | "scroll" => {
            let (x, y) = imp::cursor();
            let f = imp::point_facts(x, y)?;
            if f["own"].as_bool().unwrap_or(false) {
                return Err("the mouse pointer is on NekoRMedia itself: point at the place in the other program".into());
            }
            guard(&PcAct { kind: "mouse".into(), program: s(&f["program"]), title: s(&f["title"]), label: s(&f["label"]), role: s(&f["role"]), ..Default::default() })?;
            if action == "scroll" {
                if super::overlay::rings_on() {
                    super::overlay::mark(if dy.unwrap_or(3) < 0 { "up" } else { "down" }, x - 14, y - 14, x + 14, y + 14);
                }
            } else {
                spot(x - 14, y - 14, x + 14, y + 14, &action);
            }
            imp::mouse(&action, x, y, None, dy.unwrap_or(3))?;
            super::did(&format!("instant {action} at {x},{y} in {} ({})", s(&f["title"]), s(&f["program"])));
            Ok(json!({ "done": action, "on": f }))
        }
        "key" | "type" => {
            let f = imp::front_facts()?;
            let (keys, text) = (keys.unwrap_or_default(), text.unwrap_or_default());
            guard(&PcAct { kind: if action == "key" { "ui_key" } else { "ui_type" }.into(), program: s(&f["program"]), title: s(&f["title"]), keys: keys.clone(), text: text.clone(), ..Default::default() })?;
            imp::press_in(f["id"].as_i64().unwrap_or(0), &keys, &text)?;
            super::did(&format!("instant {action} in {} ({}): {}{}", s(&f["title"]), s(&f["program"]), keys, text));
            Ok(json!({ "done": action, "on": f }))
        }
        other => Err(format!("unknown instant action {other}")),
    })
    .await
}

/// What is under a point of the last picture, for the rules.
#[tauri::command]
pub async fn assistant_point_facts(x: f64, y: f64) -> Result<Value> {
    off(move || {
        let (sx, sy) = to_screen(last_shot()?, x, y);
        imp::point_facts(sx, sy)
    })
    .await
}

/// click, double, right, move, drag (to x2, y2), scroll (dy notches, down is positive) at a point of the last picture.
#[tauri::command]
pub async fn assistant_mouse(action: String, x: f64, y: f64, x2: Option<f64>, y2: Option<f64>, dy: Option<i32>) -> Result<Value> {
    off(move || {
        let shot = last_shot()?;
        let (sx, sy) = to_screen(shot, x, y);
        let f = imp::point_facts(sx, sy)?;
        if f["own"].as_bool().unwrap_or(false) {
            return Err("that point is on this app's own window now: bring the program up with window_focus, take a new screen_shot, then try again".into());
        }
        guard(&PcAct { kind: "mouse".into(), program: s(&f["program"]), title: s(&f["title"]), own: f["own"].as_bool().unwrap_or(false), label: s(&f["label"]), role: s(&f["role"]), ..Default::default() })?;
        let to = match (x2, y2) {
            (Some(a), Some(b)) => Some(to_screen(shot, a, b)),
            _ => None,
        };
        let kind = match action.as_str() {
            "scroll" if dy.unwrap_or(3) < 0 => "up",
            "scroll" => "down",
            a => a,
        };
        spot(sx - 14, sy - 14, sx + 14, sy + 14, kind);
        imp::mouse(&action, sx, sy, to, dy.unwrap_or(3))?;
        if let Some((x2, y2)) = to.filter(|_| super::overlay::rings_on()) {
            super::overlay::mark("drop", x2 - 14, y2 - 14, x2 + 14, y2 + 14);
        }
        super::did(&format!("mouse {action} at {sx},{sy} in {} ({})", s(&f["title"]), s(&f["program"])));
        Ok(json!({ "done": action, "screen": [sx, sy], "on": f }))
    })
    .await
}

#[tauri::command]
pub async fn assistant_clipboard(text: Option<String>, files: Option<Vec<String>>) -> Result<Value> {
    off(move || match (text, files) {
        (_, Some(f)) if !f.is_empty() => {
            for p in &f {
                if !std::path::Path::new(p).is_file() {
                    return Err(format!("there is no file {p}"));
                }
            }
            imp::clipboard_files(&f)?;
            super::did(&format!("put {} file(s) on the clipboard: {}", f.len(), f.join(", ")));
            Ok(json!({ "files": f.len() }))
        }
        (text, _) => match text {
        Some(t) => {
            imp::clipboard_set(&t)?;
            super::did(&format!("put {} characters on the clipboard", t.chars().count()));
            Ok(json!({ "set": t.chars().count() }))
        }
        None => {
            let t = imp::clipboard_get()?;
            let n = t.chars().count();
            let cut: String = t.chars().take(20_000).collect();
            Ok(json!({ "text": cut, "chars": n, "cut": n > 20_000 }))
        }
        },
    })
    .await
}

#[tauri::command]
pub async fn assistant_processes() -> Result<Value> {
    off(imp::processes).await
}

/// Stops a program by its name: its windows are asked to close (it may ask about unsaved work itself); `force` ends
/// what is left. Windows' own processes and this app are never stopped.
#[tauri::command]
pub async fn assistant_process_stop(name: String, force: Option<bool>) -> Result<Value> {
    let mut n = name.trim().rsplit(['\\', '/']).next().unwrap_or_default().to_lowercase();
    if !n.is_empty() && !n.contains('.') {
        n.push_str(".exe");
    }
    let own = std::env::current_exe().ok().and_then(|p| p.file_name().map(|f| f.to_string_lossy().to_lowercase())).is_some_and(|o| o == n);
    guard(&PcAct { kind: "process_stop".into(), program: n.clone(), own, ..Default::default() })?;
    off(move || {
        let r = imp::process_stop(&n, force.unwrap_or(false))?;
        super::did(&format!("stopped {n}: {r}"));
        Ok(r)
    })
    .await
}

#[tauri::command]
pub async fn assistant_system_info() -> Result<Value> {
    off(imp::system_info).await
}

/// The sound volume of the speakers, 0 to 100, and on or muted.
#[tauri::command]
pub async fn assistant_volume(level: Option<u32>, mute: Option<bool>) -> Result<Value> {
    off(move || {
        let r = imp::volume(level.map(|l| l.min(100)), mute)?;
        if level.is_some() || mute.is_some() {
            super::did(&format!("sound volume set: {r}"));
        }
        Ok(r)
    })
    .await
}

/// A Windows notification with the app's icon.
#[tauri::command]
pub async fn assistant_notify(app: tauri::AppHandle, title: String, text: String) -> Result<Value> {
    #[cfg(windows)]
    let hwnd = {
        use tauri::Manager;
        app.get_webview_window("main").and_then(|w| w.hwnd().ok()).map(|h| h.0 as isize).unwrap_or(0)
    };
    #[cfg(not(windows))]
    let hwnd = {
        let _ = &app;
        0isize
    };
    off(move || {
        imp::notify(hwnd, &title, &text)?;
        super::did(&format!("notification: {title}"));
        Ok(json!({ "shown": true }))
    })
    .await
}

#[cfg(not(windows))]
pub(super) mod imp {
    use super::Result;
    use serde_json::Value;
    const NO: &str = "this works on Windows only";
    pub fn open(_: &str) -> Result<()> {
        Err(NO.into())
    }
    pub fn open_app(_: &str) -> Result<()> {
        Err(NO.into())
    }
    pub fn windows() -> Result<Value> {
        Err(NO.into())
    }
    pub fn window_facts(_: i64) -> Result<Value> {
        Err(NO.into())
    }
    pub fn last_window_facts() -> Result<Value> {
        Err(NO.into())
    }
    pub fn window(_: i64, _: &str, _: Option<i32>, _: Option<i32>, _: Option<i32>, _: Option<i32>) -> Result<()> {
        Err(NO.into())
    }
    pub fn grab(_: Option<i64>) -> Result<(Vec<u8>, u32, u32, i32, i32)> {
        Err(NO.into())
    }
    pub fn ui_tree(_: i64, _: usize, _: Option<String>) -> Result<Value> {
        Err(NO.into())
    }
    pub fn ui_facts(_: usize) -> Result<Value> {
        Err(NO.into())
    }
    pub fn ui_act(_: Option<usize>, _: &str, _: &str, _: &str, _: bool, _: bool) -> Result<Value> {
        Err(NO.into())
    }
    pub fn cursor() -> (i32, i32) {
        (0, 0)
    }
    pub fn monitors() -> (Vec<(i32, i32, i32, i32)>, Option<usize>) {
        (Vec::new(), None)
    }
    pub fn front_facts() -> Result<Value> {
        Err(NO.into())
    }
    pub fn press_in(_: i64, _: &str, _: &str) -> Result<()> {
        Err(NO.into())
    }
    pub fn point_facts(_: i32, _: i32) -> Result<Value> {
        Err(NO.into())
    }
    pub fn focus_rect(_: bool) -> Option<(i32, i32, i32, i32)> {
        None
    }
    pub fn flash(_: i32, _: i32, _: i32, _: i32) {}
    pub fn mouse(_: &str, _: i32, _: i32, _: Option<(i32, i32)>, _: i32) -> Result<()> {
        Err(NO.into())
    }
    pub fn clipboard_get() -> Result<String> {
        Err(NO.into())
    }
    pub fn clipboard_set(_: &str) -> Result<()> {
        Err(NO.into())
    }
    pub fn clipboard_files(_: &[String]) -> Result<()> {
        Err(NO.into())
    }
    pub fn processes() -> Result<Value> {
        Err(NO.into())
    }
    pub fn process_stop(_: &str, _: bool) -> Result<Value> {
        Err(NO.into())
    }
    pub fn system_info() -> Result<Value> {
        Err(NO.into())
    }
    pub fn volume(_: Option<u32>, _: Option<bool>) -> Result<Value> {
        Err(NO.into())
    }
    pub fn notify(_: isize, _: &str, _: &str) -> Result<()> {
        Err(NO.into())
    }
    pub fn snapshot() -> (Vec<(i64, String, String, bool)>, i64) {
        (Vec::new(), 0)
    }
    pub fn ui_has(_: i64, _: &str) -> Result<Vec<String>> {
        Err(NO.into())
    }
}

#[cfg(windows)]
#[path = "win_imp.rs"]
pub(super) mod imp;

#[cfg(test)]
mod tests {
    /// On a real desktop: the monitors are listed and one of them is cut from the whole screen's picture.
    #[test]
    #[ignore]
    #[cfg(windows)]
    fn live_one_monitor_is_cut_from_the_screen() {
        let (mons, front) = super::imp::monitors();
        assert!(!mons.is_empty());
        let (px, w, h, l, t) = super::imp::grab(None).unwrap();
        let m = mons[front.unwrap_or(0)];
        let (out, cw, ch, cl, ct) = super::crop(&px, w, h, l, t, m).unwrap();
        assert_eq!((cw as i32, ch as i32, cl, ct), (m.2 - m.0, m.3 - m.1, m.0, m.1));
        assert_eq!(out.len(), (cw * ch * 4) as usize);
        println!("screen {w}x{h} at {l},{t}; monitors {mons:?}; front {front:?}");
    }

    #[test]
    fn a_region_of_the_picture_is_cut_from_the_screen() {
        // a 4480-wide screen in a 1600-wide picture: 2.8 screen pixels to one of the picture
        let shot = Shot { left: -1920, top: 0, scale: 1600.0 / 4480.0 };
        let r = super::region_on_screen(shot, &[1000.0, 100.0, 800.0, 300.0]).unwrap();
        assert_eq!(r, (-1920 + 2240, 280, -1920 + 2800, 840));
        assert!(super::region_on_screen(shot, &[10.0, 10.0, 12.0, 12.0]).is_err());
        // a 4x3 picture at 10, 20: its 2x2 middle-right
        let px: Vec<u8> = (0..12u8).flat_map(|i| [i, 0, 0, 255]).collect();
        assert!(super::crop(&px, 4, 3, 10, 20, (12, 21, 14, 23)).is_err());
        let big: Vec<u8> = (0..(40 * 30)).flat_map(|i| [(i % 256) as u8, 0, 0, 255]).collect();
        let (out, w, h, l, t) = super::crop(&big, 40, 30, 10, 20, (20, 25, 60, 40)).unwrap();
        assert_eq!((w, h, l, t), (30, 15, 20, 25));
        assert_eq!(out[0], ((5 * 40 + 10) % 256) as u8);
    }

    use super::*;

    #[test]
    fn keys_go_down_and_up_in_order() {
        assert_eq!(key_strokes("Ctrl+S").unwrap(), vec![Stroke::Vk(0x11, true), Stroke::Vk(0x53, true), Stroke::Vk(0x53, false), Stroke::Vk(0x11, false)]);
        let alt_f4 = key_strokes("Alt+F4").unwrap();
        assert_eq!(alt_f4.first(), Some(&Stroke::Vk(0x12, true)));
        assert_eq!(alt_f4.last(), Some(&Stroke::Vk(0x12, false)));
        assert!(alt_f4.contains(&Stroke::Vk(0x73, true)));
        assert_eq!(key_strokes("Enter Enter").unwrap().len(), 4);
        let t = text_strokes("Хлеб\n2");
        assert_eq!(t.len(), 14);
        assert_eq!(t[0], Stroke::Unit('Х' as u16, true));
        // a new line is Shift+Enter: a plain Enter would send a chat message half written
        assert_eq!(&t[8..12], &[Stroke::Vk(0x10, true), Stroke::Vk(0x0D, true), Stroke::Vk(0x0D, false), Stroke::Vk(0x10, false)]);
        assert_eq!(text_strokes("Привет\n\n"), text_strokes("Привет"));
        // letters outside the basic plane are two units each
        assert_eq!(text_strokes("😀").len(), 4);
    }

    #[test]
    fn a_program_is_found_by_its_name() {
        let app = |n: &str| App { name: n.into(), id: n.into() };
        let apps = vec![app("Telegram"), app("Discord"), app("Steam"), app("Microsoft Word"), app("Блокнот"), app("Word Online helper"), app("Steam Support")];
        let names = |q: &str| find_apps(&apps, q).iter().map(|a| a.name.clone()).collect::<Vec<_>>();
        assert_eq!(names("телега").first(), None);
        assert_eq!(names("telegram")[0], "Telegram");
        assert_eq!(names("Telegram Desktop")[0], "Telegram");
        assert_eq!(names("TELEGRAM")[0], "Telegram");
        assert_eq!(names("steam")[0], "Steam");
        assert_eq!(names("word")[0], "Microsoft Word");
        assert_eq!(names("блокнот")[0], "Блокнот");
        assert!(names("photoshop").is_empty());
        assert_eq!(fit_score("Telegram", "tele"), Some(2));
        assert_eq!(fit_score("Microsoft Edge", "edge"), Some(1));
        assert_eq!(fit_score("Ёлка", "елка"), Some(0));
    }

    /// Windows' real Start menu list (opens nothing): `cargo test -- --ignored the_start_menu_is_read`
    #[test]
    #[ignore]
    #[cfg(windows)]
    fn the_start_menu_is_read() {
        let all = start_apps().unwrap();
        assert!(all.len() > 10, "{} programs", all.len());
        assert!(all.iter().all(|a| !a.id.contains("://")));
        for q in ["telegram", "discord", "steam", "word", "блокнот", "notepad", "калькулятор", "calculator"] {
            eprintln!("{q:>12} -> {:?}", find_apps(&all, q).iter().take(3).map(|a| (&a.name, &a.id)).collect::<Vec<_>>());
        }
    }

    #[test]
    fn points_on_a_smaller_picture_land_on_the_screen() {
        let (w, h, s) = fit(3840, 2160, 1600);
        assert_eq!((w, h), (1600, 900));
        assert_eq!(to_screen(Shot { left: -1920, top: 0, scale: s }, 800.0, 450.0), (0, 1080));
        assert_eq!(fit(800, 600, 1600), (800, 600, 1.0));
        let px = shrink_bgra(&[10, 20, 30, 0, 30, 40, 50, 0], 2, 1, 1, 1);
        assert_eq!(px, vec![40, 30, 20, 255]);
        assert_eq!(role_name(50004), "edit");
        assert_eq!(role_name(50040), "appbar");
        assert_eq!(role_name(1), "element");
    }
}
