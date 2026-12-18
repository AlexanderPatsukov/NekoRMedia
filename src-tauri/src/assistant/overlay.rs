//! The Assistant on the screen (Skydive mode): a see-through layer over every monitor, one window each, where the
//! Assistant shows itself (its own pointer flies to where it works, with a bubble saying the step, and a ring where it
//! pressed) and puts notes for the person (labels with arrows, frames, the rest dimmed, numbers, arrows, text).
//! Clicks pass through the layer, it never takes the focus, it is not in Alt+Tab or on the taskbar, and it is left
//! out of pictures of the screen (screen_shot, screen_changes, the recorder), so the model never sees its own notes.
//! The state is kept here; each monitor's window (src/assistant-overlay/main.ts) is sent what it shows, in its own
//! logical pixels. While nothing is shown, the windows are hidden and draw nothing.

use serde::Serialize;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

type Result<T> = std::result::Result<T, String>;

/// the windows' labels: this and the monitor's number
pub const PREFIX: &str = "assistant-overlay-";
const SCENE: &str = "assistant-overlay://scene";
const MARK: &str = "assistant-overlay://mark";
/// The main window's WebView2 arguments (tauri.conf.json): windows sharing a profile must start with the same ones.
const BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows";
/// notes on the screen at once (the oldest go)
pub const MAX_NOTES: usize = 24;
const TEXT_MAX: usize = 200;
const TTL_DEFAULT: u64 = 20;
/// the pointer stays this long after the work ends, then fades
const FADE_AFTER: Duration = Duration::from_millis(2000);
/// a window with nothing left is hidden after its things faded
const HIDE_AFTER: Duration = Duration::from_millis(450);
/// a ring is drawn for about this long
const MARK_LASTS: Duration = Duration::from_millis(900);

// ------------------------------------------------------------------ geometry

/// A rectangle (left, top, right, bottom); a point is one with no size.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct Area {
    pub l: f64,
    pub t: f64,
    pub r: f64,
    pub b: f64,
}

impl Area {
    /// from two corners in any order
    pub fn new(x: f64, y: f64, x2: f64, y2: f64) -> Area {
        Area { l: x.min(x2), t: y.min(y2), r: x.max(x2), b: y.max(y2) }
    }
    pub fn at(x: f64, y: f64) -> Area {
        Area { l: x, t: y, r: x, b: y }
    }
    pub fn sized(x: f64, y: f64, w: f64, h: f64) -> Area {
        Area { l: x, t: y, r: x + w, b: y + h }
    }
    pub fn w(&self) -> f64 {
        self.r - self.l
    }
    pub fn h(&self) -> f64 {
        self.b - self.t
    }
    pub fn center(&self) -> (f64, f64) {
        ((self.l + self.r) / 2.0, (self.t + self.b) / 2.0)
    }
    /// how much of the two lies on top of each other
    pub fn overlap(&self, o: &Area) -> f64 {
        let w = self.r.min(o.r) - self.l.max(o.l);
        let h = self.b.min(o.b) - self.t.max(o.t);
        if w > 0.0 && h > 0.0 {
            w * h
        } else {
            0.0
        }
    }
    pub fn grow(&self, d: f64) -> Area {
        Area { l: self.l - d, t: self.t - d, r: self.r + d, b: self.b + d }
    }
    /// the point of it nearest to (x, y)
    pub fn nearest(&self, x: f64, y: f64) -> (f64, f64) {
        (x.clamp(self.l, self.r), y.clamp(self.t, self.b))
    }
    /// moved (not shrunk) to lie inside `b`, as far as it fits
    pub fn inside(&self, b: &Area) -> Area {
        let x = if self.w() >= b.w() { b.l } else { self.l.clamp(b.l, b.r - self.w()) };
        let y = if self.h() >= b.h() { b.t } else { self.t.clamp(b.t, b.b - self.h()) };
        Area::sized(x, y, self.w(), self.h())
    }
    fn round(&self) -> [f64; 4] {
        let r = |v: f64| (v * 10.0).round() / 10.0;
        [r(self.l), r(self.t), r(self.r), r(self.b)]
    }
}

/// A monitor, in the screen's physical pixels, with its scale (1.5 at 150%).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Mon {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
    pub scale: f64,
}

impl Mon {
    fn k(&self) -> f64 {
        if self.scale > 0.0 {
            self.scale
        } else {
            1.0
        }
    }
    pub fn has(&self, x: f64, y: f64) -> bool {
        x >= self.x as f64 && y >= self.y as f64 && x < (self.x + self.w) as f64 && y < (self.y + self.h) as f64
    }
    /// a point of the screen as the monitor's window's logical pixels
    pub fn local(&self, x: f64, y: f64) -> (f64, f64) {
        ((x - self.x as f64) / self.k(), (y - self.y as f64) / self.k())
    }
    pub fn local_area(&self, a: &Area) -> Area {
        let (l, t) = self.local(a.l, a.t);
        let (r, b) = self.local(a.r, a.b);
        Area { l, t, r, b }
    }
    /// its size in logical pixels
    pub fn size(&self) -> (f64, f64) {
        (self.w as f64 / self.k(), self.h as f64 / self.k())
    }
}

/// The monitor a point is on (between monitors: the nearest one).
pub fn mon_of(mons: &[Mon], x: f64, y: f64) -> Option<usize> {
    if let Some(i) = mons.iter().position(|m| m.has(x, y)) {
        return Some(i);
    }
    let dist = |m: &Mon| {
        let a = Area::sized(m.x as f64, m.y as f64, m.w as f64, m.h as f64);
        let (nx, ny) = a.nearest(x, y);
        (nx - x).powi(2) + (ny - y).powi(2)
    };
    (0..mons.len()).min_by(|&a, &b| dist(&mons[a]).total_cmp(&dist(&mons[b])))
}

// ------------------------------------------------------------------ notes as the model asks for them

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Label,
    Box,
    Highlight,
    Marker,
    Arrow,
    Text,
}

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Kind::Label => "label",
            Kind::Box => "box",
            Kind::Highlight => "highlight",
            Kind::Marker => "marker",
            Kind::Arrow => "arrow",
            Kind::Text => "text",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tone {
    Info,
    Ok,
    Warn,
}

impl Tone {
    fn name(self) -> &'static str {
        match self {
            Tone::Info => "info",
            Tone::Ok => "ok",
            Tone::Warn => "warn",
        }
    }
}

/// Where a note goes: points on the last screen_shot picture (its pixels), or an element of the last ui_tree.
#[derive(Clone, Debug, PartialEq)]
pub enum At {
    Point(f64, f64),
    Rect(Area),
    /// an arrow: from, to
    Line((f64, f64), (f64, f64)),
    /// an element's number, and where an arrow to it starts
    Element(usize, Option<(f64, f64)>),
    /// text with no place: the corner of the screen the person works on
    Corner,
}

/// One note as the model gave it.
#[derive(Clone, Debug, PartialEq)]
pub struct Spec {
    pub id: Option<String>,
    pub kind: Kind,
    pub at: At,
    pub text: String,
    pub tone: Tone,
    /// seconds on the screen; 0: until taken away
    pub ttl: u64,
}

fn num(v: &Value, k: &str) -> Option<f64> {
    match v.get(k) {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => s.trim().parse().ok(),
        _ => None,
    }
    .filter(|x: &f64| x.is_finite())
}

fn pair(v: &Value, kx: &str, ky: &str) -> Option<(f64, f64)> {
    Some((num(v, kx)?, num(v, ky)?))
}

/// `screen_note`'s arguments: one note, or several in `notes`.
pub fn parse_notes(v: &Value) -> Result<Vec<Spec>> {
    let list: Vec<&Value> = match v.get("notes") {
        Some(Value::Array(a)) => a.iter().collect(),
        Some(Value::Null) | None => vec![v],
        Some(_) => return Err("notes must be a list of notes".into()),
    };
    if list.is_empty() {
        return Err("no notes given".into());
    }
    if list.len() > MAX_NOTES {
        return Err(format!("at most {MAX_NOTES} notes at once"));
    }
    let many = list.len() > 1;
    list.iter().enumerate().map(|(i, n)| parse_one(n).map_err(|e| if many { format!("note {}: {e}", i + 1) } else { e })).collect()
}

fn parse_one(v: &Value) -> Result<Spec> {
    if !v.is_object() {
        return Err("a note is an object with kind, a place and text".into());
    }
    let kind = match v.get("kind").and_then(Value::as_str).map(|s| s.trim().to_lowercase()).as_deref() {
        None | Some("") | Some("label") => Kind::Label,
        Some("box") | Some("frame") | Some("rect") => Kind::Box,
        Some("highlight") => Kind::Highlight,
        Some("marker") => Kind::Marker,
        Some("arrow") => Kind::Arrow,
        Some("text") => Kind::Text,
        Some(other) => return Err(format!("unknown kind \"{other}\": label, box, highlight, marker, arrow or text")),
    };
    let el = match v.get("element") {
        Some(Value::Number(n)) => n.as_u64(),
        Some(Value::String(s)) => s.trim().trim_start_matches('#').parse().ok(),
        _ => None,
    }
    .filter(|&n| n > 0)
    .map(|n| n as usize);
    let (p1, p2) = (pair(v, "x", "y"), pair(v, "x2", "y2"));
    let at = match kind {
        Kind::Box | Kind::Highlight => match (el, p1, p2) {
            (Some(n), _, _) => At::Element(n, None),
            (None, Some(a), Some(b)) => {
                let r = Area::new(a.0, a.1, b.0, b.1);
                if r.w() < 2.0 || r.h() < 2.0 {
                    return Err("the rectangle has no size: x, y and x2, y2 are its opposite corners".into());
                }
                At::Rect(r)
            }
            _ => return Err(format!("a {} needs a rectangle: x, y and x2, y2 (two opposite corners), or element", kind.name())),
        },
        Kind::Label | Kind::Marker => match (el, p1) {
            (Some(n), _) => At::Element(n, None),
            (None, Some(p)) => At::Point(p.0, p.1),
            _ => return Err(format!("a {} needs a point (x, y) or element", kind.name())),
        },
        Kind::Arrow => match (el, p1, p2) {
            (Some(n), start, _) => At::Element(n, start),
            (None, Some(a), Some(b)) => At::Line(a, b),
            _ => return Err("an arrow needs x, y (from) and x2, y2 (to), or element (with x, y where it starts)".into()),
        },
        Kind::Text => match (el, p1) {
            (Some(n), _) => At::Element(n, None),
            (None, Some(p)) => At::Point(p.0, p.1),
            _ => At::Corner,
        },
    };
    let mut text: String = v.get("text").and_then(Value::as_str).unwrap_or("").trim().chars().take(TEXT_MAX).collect();
    if kind == Kind::Marker {
        text = text.chars().take(3).collect();
    }
    if text.is_empty() && matches!(kind, Kind::Label | Kind::Marker | Kind::Text) {
        return Err(format!("a {} needs text", kind.name()));
    }
    let tone = match v.get("tone").and_then(Value::as_str).map(|s| s.trim().to_lowercase()).as_deref() {
        Some("ok") | Some("good") | Some("success") => Tone::Ok,
        Some("warn") | Some("warning") | Some("error") | Some("bad") => Tone::Warn,
        _ => Tone::Info,
    };
    let ttl = num(v, "ttl").map(|t| t.clamp(0.0, 3600.0).round() as u64).unwrap_or(TTL_DEFAULT);
    let id = match v.get("id") {
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Number(n)) => Some(n.to_string()),
        _ => None,
    }
    .map(|s| s.chars().filter(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '.')).take(40).collect::<String>())
    .filter(|s| !s.is_empty());
    Ok(Spec { id, kind, at, text, tone, ttl })
}

// ------------------------------------------------------------------ laying the notes out

/// The size of a text box, in logical pixels (13 px text, 18 px lines, at most 260 px of text wide), as the page draws
/// it: the page is given this width.
pub fn text_size(text: &str) -> (f64, f64) {
    const MAXW: f64 = 260.0;
    const PADX: f64 = 10.0;
    const PADY: f64 = 6.0;
    const LINE: f64 = 18.0;
    let cw = |c: char| {
        if c.is_ascii() {
            if c.is_ascii_uppercase() || c.is_ascii_digit() {
                8.2
            } else {
                6.9
            }
        } else if ('\u{0400}'..='\u{04ff}').contains(&c) {
            7.8
        } else if c.len_utf8() >= 3 {
            14.0
        } else {
            8.0
        }
    };
    let (mut lines, mut widest) = (0usize, 0f64);
    for para in text.split('\n') {
        let mut w = 0.0;
        lines += 1;
        for word in para.split(' ') {
            let ww: f64 = word.chars().map(cw).sum();
            let space = if w > 0.0 { cw(' ') } else { 0.0 };
            if w > 0.0 && w + space + ww > MAXW {
                widest = widest.max(w);
                lines += 1;
                w = 0.0;
            }
            if ww > MAXW {
                // a word longer than a line breaks where it must
                let mut part = w;
                for c in word.chars() {
                    if part + cw(c) > MAXW {
                        widest = widest.max(part);
                        lines += 1;
                        part = 0.0;
                    }
                    part += cw(c);
                }
                w = part;
            } else {
                w += if w > 0.0 { space } else { 0.0 } + ww;
            }
        }
        widest = widest.max(w);
    }
    ((widest.min(MAXW) + 2.0 * PADX).ceil(), lines.max(1) as f64 * LINE + 2.0 * PADY)
}

/// One note to lay out, in its monitor's logical pixels.
#[derive(Clone, Debug)]
pub struct Item {
    pub id: String,
    pub kind: Kind,
    pub tone: Tone,
    pub text: String,
    /// what it is about (a point is an area with no size); None: text in the corner
    pub target: Option<Area>,
    /// where an arrow starts
    pub from: Option<(f64, f64)>,
}

/// A note as its window draws it: what it is about (`target`), its text box (`label`, left, top, right, bottom) and
/// the arrow (from, to), in logical pixels.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Laid {
    pub id: String,
    pub kind: &'static str,
    pub tone: &'static str,
    pub text: String,
    pub target: Option<[f64; 4]>,
    pub label: Option<[f64; 4]>,
    pub arrow: Option<[f64; 4]>,
}

const MARGIN: f64 = 8.0;
/// a marker's circle
const DOT: f64 = 26.0;

/// The best of the places tried, in order: one that covers no text box or marker (and as little as can be of what
/// the notes are about), else the one that covers least.
fn pick(cands: &[Area], placed: &[Area], about: &[Area], bounds: &Area) -> Area {
    let mut best = (f64::MAX, cands.first().map(|c| c.inside(bounds)).unwrap_or(*bounds));
    for (i, c) in cands.iter().enumerate() {
        let c = c.inside(bounds);
        let hard: f64 = placed.iter().map(|p| c.overlap(&p.grow(4.0))).sum();
        let soft: f64 = about.iter().map(|a| c.overlap(&a.grow(2.0))).sum();
        let cost = hard * 1000.0 + soft + i as f64 * 0.01;
        if cost < best.0 {
            best = (cost, c);
        }
        if hard == 0.0 && soft == 0.0 {
            break;
        }
    }
    best.1
}

/// Places for a text box of `w` × `h` around `t`: beside, under, over, then the corners, further and further out.
fn around(t: &Area, w: f64, h: f64, caption: bool) -> Vec<Area> {
    let (cx, cy) = t.center();
    let mut v = Vec::new();
    if caption {
        // a frame's words sit just over or under it, from its left edge
        v.push(Area::sized(t.l, t.t - 6.0 - h, w, h));
        v.push(Area::sized(t.l, t.b + 6.0, w, h));
    }
    for d in [18.0, 40.0, 72.0, 110.0, 160.0, 220.0, 300.0] {
        v.push(Area::sized(t.r + d, cy - h / 2.0, w, h));
        v.push(Area::sized(t.l - d - w, cy - h / 2.0, w, h));
        v.push(Area::sized(cx - w / 2.0, t.b + d, w, h));
        v.push(Area::sized(cx - w / 2.0, t.t - d - h, w, h));
        v.push(Area::sized(t.r + d, t.t - d - h, w, h));
        v.push(Area::sized(t.r + d, t.b + d, w, h));
        v.push(Area::sized(t.l - d - w, t.t - d - h, w, h));
        v.push(Area::sized(t.l - d - w, t.b + d, w, h));
    }
    v
}

/// The arrow from a text box to what it is about: from the box's edge to the nearest point of the target.
fn arrow_to(label: &Area, t: &Area) -> Option<[f64; 4]> {
    let (lx, ly) = label.center();
    let (tx, ty) = if t.w() < 1.0 && t.h() < 1.0 { t.center() } else { t.nearest(lx, ly) };
    let (fx, fy) = label.nearest(tx, ty);
    if (tx - fx).hypot(ty - fy) < 6.0 {
        return None;
    }
    Some(Area { l: fx, t: fy, r: tx, b: ty }.round())
}

/// Lays out one monitor's notes (`w` × `h` logical pixels): text boxes never cover each other or the markers, keep
/// off what the notes are about where they can, stay on the monitor, and each arrow leads to its own place.
pub fn layout(w: f64, h: f64, items: &[Item]) -> Vec<Laid> {
    let bounds = Area::new(MARGIN, MARGIN, w - MARGIN, h - MARGIN);
    let mut placed: Vec<Area> = Vec::new();
    // markers stay where they are put: laid first, so text keeps off them
    let dots: Vec<Option<Area>> = items
        .iter()
        .map(|it| {
            let t = it.target?;
            if it.kind != Kind::Marker {
                return None;
            }
            // on an element: at its top left corner; on a point: centred on it
            let (x, y) = if t.w() >= 1.0 || t.h() >= 1.0 { (t.l, t.t) } else { t.center() };
            let d = Area::sized(x - DOT / 2.0, y - DOT / 2.0, DOT, DOT).inside(&bounds);
            placed.push(d);
            Some(d)
        })
        .collect();
    let about: Vec<Area> = items.iter().filter(|it| matches!(it.kind, Kind::Label | Kind::Box | Kind::Highlight | Kind::Arrow)).filter_map(|it| it.target).filter(|t| t.w() >= 1.0 || t.h() >= 1.0).collect();
    let mut out = Vec::with_capacity(items.len());
    for (i, it) in items.iter().enumerate() {
        let mut laid = Laid { id: it.id.clone(), kind: it.kind.name(), tone: it.tone.name(), text: it.text.clone(), target: it.target.map(|t| t.round()), label: None, arrow: None };
        let (tw, th) = text_size(&it.text);
        match it.kind {
            Kind::Marker => laid.target = dots[i].map(|d| d.round()),
            Kind::Label => {
                if let Some(t) = it.target {
                    let l = pick(&around(&t, tw, th, false), &placed, &about, &bounds);
                    laid.arrow = arrow_to(&l, &t);
                    laid.label = Some(l.round());
                    placed.push(l);
                }
            }
            Kind::Box | Kind::Highlight => {
                if let (Some(t), false) = (it.target, it.text.is_empty()) {
                    let l = pick(&around(&t, tw, th, true), &placed, &about, &bounds);
                    laid.label = Some(l.round());
                    placed.push(l);
                }
            }
            Kind::Arrow => {
                if let Some(t) = it.target {
                    let end = if t.w() < 1.0 && t.h() < 1.0 { t.center() } else { it.from.map(|(x, y)| t.nearest(x, y)).unwrap_or((t.l, t.t)) };
                    // with no start: from up and to the left, or the other way where that is off the monitor
                    let start = it.from.unwrap_or_else(|| {
                        let (x, y) = (end.0 - 90.0, end.1 - 70.0);
                        (if x < bounds.l { end.0 + 90.0 } else { x }, if y < bounds.t { end.1 + 70.0 } else { y })
                    });
                    laid.arrow = Some(Area { l: start.0, t: start.1, r: end.0, b: end.1 }.round());
                    if !it.text.is_empty() {
                        let s = Area::at(start.0, start.1);
                        let l = pick(&around(&s, tw, th, false), &placed, &about, &bounds);
                        laid.label = Some(l.round());
                        placed.push(l);
                    }
                }
            }
            Kind::Text => {
                let cands: Vec<Area> = match it.target {
                    Some(t) => std::iter::once(Area::sized(t.r + 12.0, t.b + 12.0, tw, th)).chain(around(&t, tw, th, false)).collect(),
                    // down the right edge
                    None => (0..40).map(|k| Area::sized(bounds.r - 8.0 - tw, bounds.t + 8.0 + k as f64 * 14.0, tw, th)).collect(),
                };
                let l = pick(&cands, &placed, &about, &bounds);
                laid.label = Some(l.round());
                placed.push(l);
            }
        }
        out.push(laid);
    }
    out
}

// ------------------------------------------------------------------ the state

/// A note on the screen, in the screen's physical pixels.
#[derive(Clone, Debug)]
struct Note {
    id: String,
    kind: Kind,
    tone: Tone,
    text: String,
    target: Option<Area>,
    from: Option<(f64, f64)>,
    /// the point that says which monitor it is on
    home: (f64, f64),
    until: Option<Instant>,
}

#[derive(Clone, Debug)]
struct Cur {
    x: f64,
    y: f64,
    say: String,
    mood: String,
}

#[derive(Clone, Copy, Debug, Default)]
struct Win {
    making: bool,
    made: bool,
    failed: bool,
    ready: bool,
    shown: bool,
    hwnd: isize,
}

#[derive(Default)]
struct St {
    mons: Vec<Mon>,
    wins: Vec<Win>,
    cursor: Option<Cur>,
    /// how long the pointer's last move takes, sent once with it
    fly_ms: u32,
    notes: Vec<Note>,
    seq: u64,
    /// bumped by every change: a hide planned before it is not done
    gen: u64,
}

static ST: Mutex<Option<St>> = Mutex::new(None);
static APP: OnceLock<AppHandle> = OnceLock::new();
/// a ring where the Assistant presses, instead of the purple frame (Skydive, its pointer shown)
static RINGS: AtomicBool = AtomicBool::new(false);
/// Windows could not leave a window out of pictures (older than Windows 10 2004): it is hidden for them
static SEEN_IN_PICTURES: AtomicBool = AtomicBool::new(false);
/// bumped by every move of the pointer: a fade planned before it is not done
static CURSOR_GEN: AtomicU64 = AtomicU64::new(0);

fn st() -> MutexGuard<'static, Option<St>> {
    ST.lock().unwrap_or_else(|e| e.into_inner())
}

/// Rings instead of the purple frame where the Assistant presses.
pub fn rings_on() -> bool {
    RINGS.load(Relaxed)
}

fn monitors(app: &AppHandle) -> Vec<Mon> {
    app.available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| Mon { x: m.position().x, y: m.position().y, w: m.size().width as i32, h: m.size().height as i32, scale: m.scale_factor() })
        .filter(|m| m.w > 0 && m.h > 0)
        .collect()
}

enum Act {
    Make(usize, Mon),
    Place(isize, Mon),
    Show(isize),
    Hide(usize, u64),
    Emit(usize, &'static str, Value),
    Drop(usize),
}

/// What one monitor's window shows now; false when it shows nothing.
fn scene(s: &St, i: usize, reduce: bool) -> (Value, bool) {
    let m = s.mons[i];
    let cursor = s.cursor.as_ref().filter(|c| mon_of(&s.mons, c.x, c.y) == Some(i)).map(|c| {
        let (x, y) = m.local(c.x, c.y);
        json!({ "x": x, "y": y, "say": c.say, "mood": c.mood, "ms": if reduce { 0 } else { s.fly_ms } })
    });
    let items: Vec<Item> = s
        .notes
        .iter()
        .filter(|n| mon_of(&s.mons, n.home.0, n.home.1) == Some(i))
        .map(|n| Item { id: n.id.clone(), kind: n.kind, tone: n.tone, text: n.text.clone(), target: n.target.map(|t| m.local_area(&t)), from: n.from.map(|(x, y)| m.local(x, y)) })
        .collect();
    let (w, h) = m.size();
    let has = cursor.is_some() || !items.is_empty();
    (json!({ "scale": m.k(), "reduce": reduce, "cursor": cursor, "notes": layout(w, h, &items) }), has)
}

/// Brings the windows in line with the state: made, placed, shown, sent what they show, hidden when empty.
fn plan(s: &mut St, mons: Option<Vec<Mon>>) -> Vec<Act> {
    let mut acts = Vec::new();
    let now = Instant::now();
    s.notes.retain(|n| n.until.is_none_or(|u| u > now));
    if let Some(mons) = mons.filter(|m| !m.is_empty() && *m != s.mons) {
        for (i, m) in mons.iter().enumerate() {
            if let Some(w) = s.wins.get(i).filter(|w| w.made) {
                acts.push(Act::Place(w.hwnd, *m));
            }
        }
        for i in mons.len()..s.wins.len() {
            if s.wins[i].made {
                acts.push(Act::Drop(i));
            }
        }
        s.wins.resize(mons.len(), Win::default());
        s.mons = mons;
    }
    let reduce = sys::reduce_motion();
    for i in 0..s.mons.len() {
        let (sc, has) = scene(s, i, reduce);
        let w = &mut s.wins[i];
        if has {
            if !w.made && !w.making && !w.failed {
                w.making = true;
                acts.push(Act::Make(i, s.mons[i]));
            } else if w.ready {
                if !w.shown {
                    w.shown = true;
                    acts.push(Act::Show(w.hwnd));
                }
                acts.push(Act::Emit(i, SCENE, sc));
            }
        } else if w.ready && w.shown {
            // the page fades what it had, then the window goes
            acts.push(Act::Emit(i, SCENE, sc));
            acts.push(Act::Hide(i, s.gen));
        }
    }
    s.fly_ms = 0;
    acts
}

fn run(app: &AppHandle, acts: Vec<Act>) {
    for a in acts {
        match a {
            Act::Make(i, m) => make(app.clone(), i, m),
            Act::Place(h, m) => sys::place(h, &m),
            Act::Show(h) => {
                if !sys::prepare(h) {
                    SEEN_IN_PICTURES.store(true, Relaxed);
                }
                sys::show(h);
            }
            Act::Emit(i, ev, v) => {
                let _ = app.emit_to(format!("{PREFIX}{i}").as_str(), ev, v);
            }
            Act::Hide(i, gen) => {
                std::thread::spawn(move || {
                    std::thread::sleep(HIDE_AFTER);
                    let mut g = st();
                    let Some(s) = g.as_mut() else { return };
                    if s.gen != gen {
                        return;
                    }
                    if let Some(w) = s.wins.get_mut(i).filter(|w| w.shown) {
                        w.shown = false;
                        sys::hide(w.hwnd);
                    }
                });
            }
            Act::Drop(i) => {
                if let Some(w) = app.get_webview_window(&format!("{PREFIX}{i}")) {
                    let _ = w.destroy();
                }
            }
        }
    }
}

/// After a change: the windows are told. `fresh` asks Windows for the monitors again.
fn sync(app: &AppHandle, fresh: bool) {
    let mons = if fresh { Some(monitors(app)) } else { None };
    let acts = {
        let mut g = st();
        let s = g.get_or_insert_with(St::default);
        s.gen += 1;
        let mons = mons.or_else(|| s.mons.is_empty().then(|| monitors(app)));
        plan(s, mons)
    };
    run(app, acts);
}

/// A monitor's window, made the first time something is shown there.
fn make(app: AppHandle, i: usize, m: Mon) {
    std::thread::spawn(move || {
        let label = format!("{PREFIX}{i}");
        let made = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App("assistant-overlay.html".into()))
            .title("NekoRMedia")
            .inner_size(320.0, 240.0)
            .decorations(false)
            .transparent(true)
            .shadow(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .maximizable(false)
            .minimizable(false)
            .focused(false)
            .focusable(false)
            .visible(false)
            .additional_browser_args(BROWSER_ARGS)
            .build();
        let mut g = st();
        let Some(s) = g.as_mut() else { return };
        let Some(w) = s.wins.get_mut(i) else { return };
        w.making = false;
        match made {
            Ok(win) => {
                // clicks pass through (the window library keeps this in its own styles)
                let _ = win.set_ignore_cursor_events(true);
                w.made = true;
                w.hwnd = hwnd_of(&win);
                let h = w.hwnd;
                drop(g);
                // after the window library's own styles, which it writes on its thread in turn
                let _ = win.run_on_main_thread(move || {
                    if !sys::prepare(h) {
                        SEEN_IN_PICTURES.store(true, Relaxed);
                    }
                    sys::place(h, &m);
                });
            }
            Err(e) => {
                w.failed = true;
                crate::elog!("assistant: no layer window on monitor {i}: {e}");
            }
        }
    });
}

#[cfg(windows)]
fn hwnd_of(w: &tauri::WebviewWindow) -> isize {
    w.hwnd().map(|h| h.0 as isize).unwrap_or(0)
}
#[cfg(not(windows))]
fn hwnd_of(_: &tauri::WebviewWindow) -> isize {
    0
}

// ------------------------------------------------------------------ what the Assistant does on it

/// A ring (click, double, right, drag), a caret (type) or an arrow (up, down) where the Assistant pressed, typed or
/// scrolled: a rectangle of the screen.
pub fn mark(kind: &str, l: i32, t: i32, r: i32, b: i32) {
    if !rings_on() {
        return;
    }
    let Some(app) = APP.get() else { return };
    let area = Area::new(l as f64, t as f64, r as f64, b as f64);
    let (cx, cy) = area.center();
    let acts = {
        let mut g = st();
        let s = g.get_or_insert_with(St::default);
        if s.mons.is_empty() {
            s.mons = monitors(app);
            s.wins.resize(s.mons.len(), Win::default());
        }
        let Some(i) = mon_of(&s.mons, cx, cy) else { return };
        s.gen += 1;
        let m = s.mons[i];
        let mut acts = Vec::new();
        let w = &mut s.wins[i];
        if !w.made {
            // made now, for the next ones (this one is not waited for)
            if !w.making && !w.failed {
                w.making = true;
                acts.push(Act::Make(i, m));
            }
        } else if w.ready {
            if !w.shown {
                w.shown = true;
                acts.push(Act::Show(w.hwnd));
            }
            let a = m.local_area(&area);
            acts.push(Act::Emit(i, MARK, json!({ "kind": kind, "rect": a.round(), "reduce": sys::reduce_motion() })));
            let gen = s.gen;
            let app = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(MARK_LASTS);
                // hidden again when nothing else is there
                if st().as_ref().is_some_and(|s| s.gen == gen) {
                    sync(&app, false);
                }
            });
        }
        acts
    };
    run(app, acts);
}

/// A picture of the screen without the layer: Windows leaves it out by itself; where it cannot, the shown windows
/// are hidden for the moment of the picture.
pub fn unseen<T>(whole_screen: bool, f: impl FnOnce() -> T) -> T {
    if !whole_screen || !SEEN_IN_PICTURES.load(Relaxed) {
        return f();
    }
    let shown: Vec<isize> = st().as_ref().map(|s| s.wins.iter().filter(|w| w.shown).map(|w| w.hwnd).collect()).unwrap_or_default();
    if shown.is_empty() {
        return f();
    }
    for &h in &shown {
        sys::hide(h);
    }
    // a frame for the screen to be drawn without them
    std::thread::sleep(Duration::from_millis(80));
    let r = f();
    for &h in &shown {
        sys::show(h);
    }
    r
}

/// A picture of the screen with the layer in it (the Assistant checks its notes, or shows them to the person): the
/// shown windows are let into pictures for that moment.
pub fn seen<T>(f: impl FnOnce() -> T) -> T {
    if SEEN_IN_PICTURES.load(Relaxed) {
        return f();
    }
    let shown: Vec<isize> = st().as_ref().map(|s| s.wins.iter().filter(|w| w.shown).map(|w| w.hwnd).collect()).unwrap_or_default();
    if shown.is_empty() {
        return f();
    }
    for &h in &shown {
        sys::in_pictures(h, true);
    }
    // a frame for the screen to be drawn with them
    std::thread::sleep(Duration::from_millis(100));
    let r = f();
    for &h in &shown {
        sys::in_pictures(h, false);
    }
    r
}

fn screen_area(r: (i32, i32, i32, i32)) -> Area {
    Area::new(r.0 as f64, r.1 as f64, r.2 as f64, r.3 as f64)
}

fn pic(x: f64, y: f64) -> Result<(f64, f64)> {
    let (sx, sy) = super::win::pic_to_screen(x, y)?;
    Ok((sx as f64, sy as f64))
}

/// Where the pointer goes: a point of the last picture, an element's middle, the box that has the keyboard (in the
/// window read last, or the one in front), the mouse pointer; None for "where it is".
fn spot_of(v: &Value) -> Result<Option<(f64, f64)>> {
    if let Some(p) = v.get("pic").and_then(Value::as_array).filter(|a| a.len() == 2) {
        let (x, y) = (p[0].as_f64().unwrap_or(0.0), p[1].as_f64().unwrap_or(0.0));
        return pic(x, y).map(Some);
    }
    if let Some(n) = v.get("element").and_then(Value::as_u64) {
        return Ok(Some(screen_area(super::win::element_rect(n as usize)?).center()));
    }
    if v.get("focus").and_then(Value::as_bool) == Some(true) || v.get("front").and_then(Value::as_bool) == Some(true) {
        let front = v.get("front").and_then(Value::as_bool) == Some(true);
        return Ok(super::win::focus_rect(front).map(|r| screen_area(r).center()));
    }
    if v.get("pointer").and_then(Value::as_bool) == Some(true) {
        let (x, y) = super::win::pointer();
        return Ok(Some((x as f64, y as f64)));
    }
    Ok(None)
}

/// The pointer's flight: 200–350 ms by how far it goes, none when it appears or barely moves.
pub fn fly_ms(from: Option<(f64, f64)>, to: (f64, f64), scale: f64) -> u32 {
    let Some(f) = from else { return 0 };
    let d = (to.0 - f.0).hypot(to.1 - f.1) / if scale > 0.0 { scale } else { 1.0 };
    if d < 4.0 {
        return 0;
    }
    (200.0 + d * 0.25).clamp(200.0, 350.0).round() as u32
}

fn fly(app: &AppHandle, v: &Value) -> Result<Value> {
    let to = spot_of(v.get("at").unwrap_or(&Value::Null)).unwrap_or(None);
    let say: String = v.get("say").and_then(Value::as_str).unwrap_or("").chars().take(120).collect();
    let mood = v.get("mood").and_then(Value::as_str).unwrap_or("act").to_string();
    CURSOR_GEN.fetch_add(1, Relaxed);
    let ms = {
        let mut g = st();
        let s = g.get_or_insert_with(St::default);
        if s.mons.is_empty() {
            s.mons = monitors(app);
            s.wins.resize(s.mons.len(), Win::default());
        }
        let from = s.cursor.as_ref().map(|c| (c.x, c.y));
        // where it is, or (the first time) the middle of the program in front
        let to = to.or(from).or_else(|| super::win::focus_rect(true).map(|r| screen_area(r).center()));
        let Some(to) = to else { return Ok(json!({ "ms": 0 })) };
        let scale = mon_of(&s.mons, to.0, to.1).map(|i| s.mons[i].scale).unwrap_or(1.0);
        let ms = if sys::reduce_motion() { 0 } else { fly_ms(from, to, scale) };
        s.fly_ms = ms;
        s.cursor = Some(Cur { x: to.0, y: to.1, say, mood });
        ms
    };
    sync(app, false);
    Ok(json!({ "ms": ms }))
}

fn notes(app: &AppHandle, v: &Value) -> Result<Value> {
    let specs = parse_notes(v)?;
    let front = super::win::focus_rect(true).map(|r| screen_area(r).center());
    let mut made = Vec::new();
    for sp in specs {
        let (target, from) = match &sp.at {
            At::Point(x, y) => {
                let (sx, sy) = pic(*x, *y)?;
                (Some(Area::at(sx, sy)), None)
            }
            At::Rect(r) => {
                let (l, t) = pic(r.l, r.t)?;
                let (rr, b) = pic(r.r, r.b)?;
                (Some(Area::new(l, t, rr, b)), None)
            }
            At::Line(a, b) => {
                let (bx, by) = pic(b.0, b.1)?;
                (Some(Area::at(bx, by)), Some(pic(a.0, a.1)?))
            }
            At::Element(n, start) => {
                let r = screen_area(super::win::element_rect(*n)?);
                (Some(r), start.map(|(x, y)| pic(x, y)).transpose()?)
            }
            At::Corner => (None, None),
        };
        let home = target.map(|t| t.center()).or(front).unwrap_or_else(|| {
            let (x, y) = super::win::pointer();
            (x as f64, y as f64)
        });
        made.push((sp, target, from, home));
    }
    let ids: Vec<String> = {
        let mut g = st();
        let s = g.get_or_insert_with(St::default);
        let now = Instant::now();
        made.into_iter()
            .map(|(sp, target, from, home)| {
                let id = sp.id.clone().unwrap_or_else(|| {
                    s.seq += 1;
                    format!("n{}", s.seq)
                });
                s.notes.retain(|n| n.id != id);
                s.notes.push(Note { id: id.clone(), kind: sp.kind, tone: sp.tone, text: sp.text, target, from, home, until: (sp.ttl > 0).then(|| now + Duration::from_secs(sp.ttl)) });
                id
            })
            .collect()
    };
    let soonest = {
        let mut g = st();
        let s = g.get_or_insert_with(St::default);
        let over = s.notes.len().saturating_sub(MAX_NOTES);
        s.notes.drain(..over);
        s.notes.iter().filter_map(|n| n.until).min()
    };
    sync(app, true);
    if let Some(at) = soonest {
        expire_at(app.clone(), at);
    }
    let shown = st().as_ref().map(|s| s.notes.len()).unwrap_or(0);
    Ok(json!({ "ids": ids, "on_screen": shown }))
}

/// The notes whose time is over go then.
fn expire_at(app: AppHandle, at: Instant) {
    std::thread::spawn(move || {
        std::thread::sleep(at.saturating_duration_since(Instant::now()) + Duration::from_millis(30));
        sync(&app, false);
        let next = st().as_ref().and_then(|s| s.notes.iter().filter_map(|n| n.until).min());
        if let Some(n) = next.filter(|&n| n > at) {
            expire_at(app, n);
        }
    });
}

fn clear(app: &AppHandle, id: Option<&str>) -> Value {
    let left = {
        let mut g = st();
        let s = g.get_or_insert_with(St::default);
        match id {
            Some(id) => s.notes.retain(|n| n.id != id),
            None => s.notes.clear(),
        }
        s.notes.len()
    };
    sync(app, false);
    json!({ "on_screen": left })
}

/// The pointer away now; `timed` takes the notes with a time too (those to stay until taken away stay).
fn cursor_away(app: &AppHandle, timed: bool) {
    CURSOR_GEN.fetch_add(1, Relaxed);
    {
        let mut g = st();
        let s = g.get_or_insert_with(St::default);
        s.cursor = None;
        if timed {
            s.notes.retain(|n| n.until.is_none());
        }
    }
    sync(app, false);
}

/// What the page asks of the layer: `{ do: … }`.
/// - start (rings: rings instead of the purple frame), end: a request in Skydive begins and ends
/// - fly (at, say, mood): the pointer to a place, with words; answers how long it flies (ms), to wait before the step
/// - done: the pointer fades after 2 s; stop: it goes now, with the notes that have a time (Esc twice)
/// - notes (one, or a list in notes): answers their ids; clear (id, or all); clearall: notes and pointer
#[tauri::command]
pub async fn assistant_overlay(app: AppHandle, cmd: Value) -> Result<Value> {
    let _ = APP.set(app.clone());
    tauri::async_runtime::spawn_blocking(move || match cmd.get("do").and_then(Value::as_str).unwrap_or("") {
        "start" => {
            RINGS.store(cmd.get("rings").and_then(Value::as_bool) == Some(true), Relaxed);
            // the monitors may have changed since the last request
            sync(&app, true);
            Ok(json!({}))
        }
        "end" => {
            RINGS.store(false, Relaxed);
            Ok(json!({}))
        }
        "fly" => fly(&app, &cmd),
        "done" => {
            let gen = CURSOR_GEN.load(Relaxed);
            let app = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(FADE_AFTER);
                if CURSOR_GEN.load(Relaxed) == gen {
                    cursor_away(&app, false);
                }
            });
            Ok(json!({}))
        }
        "stop" => {
            cursor_away(&app, true);
            Ok(json!({}))
        }
        "notes" => notes(&app, &cmd),
        "clear" => Ok(clear(&app, cmd.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()))),
        "clearall" => {
            CURSOR_GEN.fetch_add(1, Relaxed);
            if let Some(s) = st().as_mut() {
                s.cursor = None;
            }
            Ok(clear(&app, None))
        }
        other => Err(format!("unknown layer command {other}")),
    })
    .await
    .map_err(|e| e.to_string())?
}

/// A monitor's window has loaded its page: it is sent what it shows.
#[tauri::command]
pub async fn assistant_overlay_ready(app: AppHandle, window: tauri::WebviewWindow) -> Result<()> {
    let Some(i) = window.label().strip_prefix(PREFIX).and_then(|s| s.parse::<usize>().ok()) else { return Ok(()) };
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(w) = st().as_mut().and_then(|s| s.wins.get_mut(i)) {
            w.ready = true;
            w.shown = false;
        }
        sync(&app, false);
    })
    .await
    .map_err(|e| e.to_string())
}

// ------------------------------------------------------------------ Windows

#[cfg(windows)]
mod sys {
    use super::Mon;
    use windows::core::BOOL;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::*;

    fn h(v: isize) -> HWND {
        HWND(v as *mut _)
    }

    /// Clicks through, never active, not in Alt+Tab or on the taskbar (the window library may write its own styles
    /// over these, so they are put back before each showing), and left out of pictures of the screen; false when
    /// Windows cannot leave it out.
    pub fn prepare(hw: isize) -> bool {
        if hw == 0 {
            return true;
        }
        let want = WS_EX_TRANSPARENT | WS_EX_LAYERED | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST;
        unsafe {
            let cur = GetWindowLongPtrW(h(hw), GWL_EXSTYLE) as u32;
            let new = (cur | want.0) & !WS_EX_APPWINDOW.0;
            if new != cur {
                SetWindowLongPtrW(h(hw), GWL_EXSTYLE, new as isize);
            }
            SetWindowDisplayAffinity(h(hw), WDA_EXCLUDEFROMCAPTURE).is_ok()
        }
    }

    /// Over its whole monitor (twice: a move onto a monitor of another scale makes the window library size it again).
    pub fn place(hw: isize, m: &Mon) {
        if hw == 0 {
            return;
        }
        for _ in 0..2 {
            unsafe {
                let _ = SetWindowPos(h(hw), Some(HWND_TOPMOST), m.x, m.y, m.w, m.h, SWP_NOACTIVATE);
            }
        }
    }

    pub fn show(hw: isize) {
        if hw == 0 {
            return;
        }
        unsafe {
            let _ = SetWindowPos(h(hw), Some(HWND_TOPMOST), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_ASYNCWINDOWPOS);
        }
    }

    pub fn hide(hw: isize) {
        if hw == 0 {
            return;
        }
        unsafe {
            let _ = ShowWindowAsync(h(hw), SW_HIDE);
        }
    }

    /// In pictures of the screen, or left out of them (as it is made).
    pub fn in_pictures(hw: isize, on: bool) {
        if hw == 0 {
            return;
        }
        unsafe {
            let _ = SetWindowDisplayAffinity(h(hw), if on { WDA_NONE } else { WDA_EXCLUDEFROMCAPTURE });
        }
    }

    /// Windows' "Show animations" is off: nothing flies or fades.
    pub fn reduce_motion() -> bool {
        let mut on = BOOL(1);
        let ok = unsafe { SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, Some(&mut on as *mut BOOL as *mut _), SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0)) };
        ok.is_ok() && !on.as_bool()
    }
}

#[cfg(not(windows))]
mod sys {
    use super::Mon;
    pub fn prepare(_: isize) -> bool {
        true
    }
    pub fn place(_: isize, _: &Mon) {}
    pub fn show(_: isize) {}
    pub fn hide(_: isize) {}
    pub fn in_pictures(_: isize, _: bool) {}
    pub fn reduce_motion() -> bool {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(id: &str, kind: Kind, text: &str, target: Option<Area>) -> Item {
        Item { id: id.into(), kind, tone: Tone::Info, text: text.into(), target, from: None }
    }

    fn label_of(l: &Laid) -> Area {
        let b = l.label.expect("a text box");
        Area { l: b[0], t: b[1], r: b[2], b: b[3] }
    }

    #[test]
    fn points_and_elements_land_on_their_monitor_at_any_scale() {
        // a 100% monitor on the left, a 150% one to its right
        let mons = [Mon { x: 0, y: 0, w: 1920, h: 1080, scale: 1.0 }, Mon { x: 1920, y: -200, w: 3840, h: 2160, scale: 1.5 }];
        assert_eq!(mon_of(&mons, 100.0, 100.0), Some(0));
        assert_eq!(mon_of(&mons, 2000.0, 0.0), Some(1));
        // in the gap above the left one: the nearest
        assert_eq!(mon_of(&mons, 500.0, -100.0), Some(0));
        assert_eq!(mons[1].local(2220.0, -50.0), (200.0, 100.0));
        assert_eq!(mons[1].size(), (2560.0, 1440.0));
        // an element's rectangle (UI Automation gives the screen's pixels) on the 150% monitor
        let el = Area::new(2220.0, 100.0, 2370.0, 160.0);
        assert_eq!(mons[1].local_area(&el), Area { l: 200.0, t: 200.0, r: 300.0, b: 240.0 });
        // a point of a picture made half size of the whole desktop, which starts at the left monitor
        let shot = super::super::win::Shot { left: 0, top: -200, scale: 0.5 };
        let (x, y) = super::super::win::to_screen(shot, 1150.0, 200.0);
        assert_eq!((x, y), (2300, 200));
        assert_eq!(mon_of(&mons, x as f64, y as f64), Some(1));
        assert_eq!(mons[1].local(x as f64, y as f64), (380.0 / 1.5, 400.0 / 1.5));
    }

    #[test]
    fn note_arguments_are_read() {
        let one = parse_notes(&json!({ "kind": "label", "x": 10, "y": "20", "text": " Sound ", "tone": "ok", "id": "snd" })).unwrap();
        assert_eq!(one, vec![Spec { id: Some("snd".into()), kind: Kind::Label, at: At::Point(10.0, 20.0), text: "Sound".into(), tone: Tone::Ok, ttl: 20 }]);
        // a rectangle from corners in any order, and an element
        let r = parse_notes(&json!({ "kind": "box", "x": 50, "y": 40, "x2": 10, "y2": 5, "ttl": 0 })).unwrap();
        assert_eq!(r[0].at, At::Rect(Area { l: 10.0, t: 5.0, r: 50.0, b: 40.0 }));
        assert_eq!(r[0].ttl, 0);
        assert_eq!(parse_notes(&json!({ "kind": "highlight", "element": "#7" })).unwrap()[0].at, At::Element(7, None));
        assert_eq!(parse_notes(&json!({ "kind": "arrow", "element": 3, "x": 1, "y": 2 })).unwrap()[0].at, At::Element(3, Some((1.0, 2.0))));
        assert_eq!(parse_notes(&json!({ "kind": "arrow", "x": 1, "y": 2, "x2": 3, "y2": 4 })).unwrap()[0].at, At::Line((1.0, 2.0), (3.0, 4.0)));
        assert_eq!(parse_notes(&json!({ "kind": "text", "text": "Done" })).unwrap()[0].at, At::Corner);
        // a marker keeps a short mark
        assert_eq!(parse_notes(&json!({ "kind": "marker", "x": 1, "y": 1, "text": "12345" })).unwrap()[0].text, "123");
        // a list, with the faulty one named
        let many = parse_notes(&json!({ "notes": [{ "x": 1, "y": 1, "text": "a" }, { "element": 2, "text": "b" }] })).unwrap();
        assert_eq!(many.len(), 2);
        assert_eq!(many[1].at, At::Element(2, None));
        let e = parse_notes(&json!({ "notes": [{ "x": 1, "y": 1, "text": "a" }, { "kind": "box", "x": 1, "y": 1 }] })).unwrap_err();
        assert!(e.starts_with("note 2:"), "{e}");
        assert!(parse_notes(&json!({ "kind": "label", "text": "where?" })).is_err());
        assert!(parse_notes(&json!({ "kind": "label", "x": 1, "y": 1 })).is_err());
        assert!(parse_notes(&json!({ "kind": "circle", "x": 1, "y": 1, "text": "a" })).is_err());
        assert!(parse_notes(&json!({ "kind": "box", "x": 1, "y": 1, "x2": 1, "y2": 50 })).is_err());
        assert!(parse_notes(&json!({ "notes": [] })).is_err());
        // an id is only letters, digits and - _ .
        assert_eq!(parse_notes(&json!({ "x": 1, "y": 1, "text": "a", "id": "a b/../c" })).unwrap()[0].id.as_deref(), Some("ab..c"));
        assert_eq!(parse_notes(&json!({ "x": 1, "y": 1, "text": "a", "ttl": 99999 })).unwrap()[0].ttl, 3600);
    }

    #[test]
    fn text_boxes_fit_their_words() {
        let (w1, h1) = text_size("OK");
        assert!(w1 < 60.0 && h1 == 30.0, "{w1} {h1}");
        // a long text wraps at 260 px of text
        let (w2, h2) = text_size(&"слово ".repeat(40));
        assert!(w2 <= 280.0 && h2 > 30.0 * 3.0, "{w2} {h2}");
        assert_eq!(text_size("a\nb").1, 2.0 * 18.0 + 12.0);
    }

    #[test]
    fn labels_never_cover_each_other_and_stay_on_the_monitor() {
        // a toolbar of eight buttons side by side at the top edge, each labelled: the boxes crowd the same place
        let buttons: Vec<Area> = (0..8).map(|i| Area::sized(4.0 + i as f64 * 34.0, 4.0, 30.0, 26.0)).collect();
        let mut items: Vec<Item> = buttons.iter().enumerate().map(|(i, b)| item(&format!("b{i}"), Kind::Label, &format!("Button number {i}"), Some(*b))).collect();
        // and two on the right edge, and a marker among them
        items.push(item("r1", Kind::Label, "Close the window at once", Some(Area::at(1275.0, 10.0))));
        items.push(item("r2", Kind::Label, "Maximize", Some(Area::at(1275.0, 40.0))));
        items.push(item("m", Kind::Marker, "1", Some(Area::at(80.0, 60.0))));
        let laid = layout(1280.0, 720.0, &items);
        assert_eq!(laid.len(), items.len());
        let boxes: Vec<Area> = laid.iter().filter(|l| l.kind == "label").map(label_of).collect();
        let dot = laid.iter().find(|l| l.kind == "marker").and_then(|l| l.target).map(|b| Area { l: b[0], t: b[1], r: b[2], b: b[3] }).unwrap();
        for (i, a) in boxes.iter().enumerate() {
            assert!(a.l >= MARGIN - 0.1 && a.t >= MARGIN - 0.1 && a.r <= 1280.0 - MARGIN + 0.1 && a.b <= 720.0 - MARGIN + 0.1, "box {i} off the monitor: {a:?}");
            assert_eq!(a.overlap(&dot), 0.0, "box {i} covers the marker");
            for (j, b) in boxes.iter().enumerate().skip(i + 1) {
                assert_eq!(a.overlap(b), 0.0, "boxes {i} and {j} overlap: {a:?} {b:?}");
            }
        }
        // each arrow leads from its own box to its own button
        for (l, it) in laid.iter().zip(&items).filter(|(l, _)| l.kind == "label") {
            let t = it.target.unwrap();
            if let Some(a) = l.arrow {
                let (tx, ty) = (a[2], a[3]);
                assert!(t.grow(0.6).nearest(tx, ty) == (tx, ty), "{} points at {tx},{ty}, not at {t:?}", l.id);
                let b = label_of(l);
                assert!(b.grow(0.6).nearest(a[0], a[1]) == (a[0], a[1]), "{}'s arrow does not start at its box", l.id);
            }
        }
    }

    #[test]
    fn frames_arrows_markers_and_corner_text() {
        let items = vec![
            item("f", Kind::Box, "Found it: line 40", Some(Area::new(100.0, 300.0, 600.0, 330.0))),
            item("h", Kind::Highlight, "", Some(Area::new(100.0, 400.0, 300.0, 500.0))),
            Item { from: Some((50.0, 50.0)), ..item("a", Kind::Arrow, "Here", Some(Area::new(400.0, 400.0, 500.0, 450.0))) },
            item("c1", Kind::Text, "First", None),
            item("c2", Kind::Text, "Second", None),
            item("m", Kind::Marker, "A", Some(Area::new(2.0, 2.0, 60.0, 30.0))),
        ];
        let laid = layout(800.0, 600.0, &items);
        // a frame's words sit right over it
        let f = label_of(&laid[0]);
        assert!(f.b <= 300.0 && f.b >= 290.0 && f.l == 100.0, "{f:?}");
        assert!(laid[1].label.is_none() && laid[1].target.is_some());
        // the arrow ends on the target's nearest point, from where it was asked to start
        assert_eq!(laid[2].arrow, Some([50.0, 50.0, 400.0, 400.0]));
        // corner texts in the top right corner, one under the other
        let (c1, c2) = (label_of(&laid[3]), label_of(&laid[4]));
        assert!(c1.r > 700.0 && c1.t < 30.0 && c2.t >= c1.b, "{c1:?} {c2:?}");
        // a marker on an element's corner stays on the monitor
        let m = laid[5].target.unwrap();
        assert!(m[0] >= MARGIN && m[1] >= MARGIN, "{m:?}");
    }

    #[test]
    fn the_pointer_flies_200_to_350_ms() {
        assert_eq!(fly_ms(None, (100.0, 100.0), 1.0), 0);
        assert_eq!(fly_ms(Some((100.0, 100.0)), (101.0, 101.0), 1.0), 0);
        assert_eq!(fly_ms(Some((0.0, 0.0)), (100.0, 0.0), 1.0), 225);
        assert_eq!(fly_ms(Some((0.0, 0.0)), (3000.0, 0.0), 1.0), 350);
        // logical pixels: the same move is shorter on a 200% monitor
        assert_eq!(fly_ms(Some((0.0, 0.0)), (200.0, 0.0), 2.0), 225);
    }
}
