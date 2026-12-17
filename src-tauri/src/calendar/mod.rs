//! The Calendar: events and tasks in one kind of record, repeats, reminders as Windows notifications with buttons and
//! a place in the tray so they come with the window closed. Rust owns the file: the page, the tray and the
//! notifications change records only through the `calendar_*` commands, and every change is announced to all windows
//! with `calendar-changed`. Times are stored as wall-clock times ("2026-12-17T19:00"), a date alone for a whole day.

pub mod focus;
pub mod ics;
pub mod parse;
pub mod quick;
pub mod recur;
pub mod sched;
pub mod store;
pub mod toast;
pub mod tray;
pub mod widget;

use chrono::{Duration, NaiveDate, NaiveDateTime, NaiveTime, Timelike};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use tauri::{AppHandle, Emitter, Manager};

type Result<T> = std::result::Result<T, String>;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    #[default]
    Event,
    Task,
    Birthday,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Check {
    pub text: String,
    pub done: bool,
}

/// One record: an event (it has a time) or a task (it has a tick; a date and a time are optional).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Item {
    pub id: String,
    pub kind: Kind,
    pub title: String,
    pub note: String,
    /// "2026-12-17T19:00", or "2026-12-17" for a whole day (or a task for that day); none: a task in the Inbox
    pub start: Option<String>,
    /// the end: a time, or the last day of a whole-day event
    pub end: Option<String>,
    pub rrule: Option<String>,
    /// "every N days after it was done": the next date counts from the tick
    pub after_done: Option<u32>,
    /// the starts of repeats left out (moved or deleted on their own)
    pub exdates: Vec<String>,
    /// a repeat changed on its own: the series it came from and the start it had there
    pub parent: Option<String>,
    pub recurrence_id: Option<String>,
    /// minutes before the start (negative: after it, as "9:00 on the day" for a whole day); none: the defaults
    pub reminders: Option<Vec<i32>>,
    pub calendar: String,
    pub tags: Vec<String>,
    /// 0 ordinary, 1 important, 2 urgent
    pub priority: u8,
    /// minutes a task will take
    pub estimate: Option<u32>,
    pub done: bool,
    pub done_at: Option<String>,
    /// the repeats of a repeating task already done (their starts)
    pub done_occ: Vec<String>,
    pub checklist: Vec<Check>,
    /// rings in the quiet hours too
    pub wake: bool,
    pub birth_year: Option<i32>,
    pub spent: u32,
    pub created: String,
    pub updated: String,
    /// in the Calendar's bin since then
    pub deleted: Option<String>,
    /// a task not done on its day moves to today by itself: the day it was first planned for
    pub carried_from: Option<String>,
    /// "keep at me": the reminder comes again every few minutes until Done or Snooze is pressed
    pub nag: bool,
    /// files, folders, links, Browser tabs, office documents and editing projects it opens
    pub attachments: Vec<Attach>,
    /// the UID it came with from an .ics file or a subscription (one made here is "{id}@nekormedia")
    pub uid: Option<String>,
}

/// Something a record opens with a click.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Attach {
    /// "file", "folder", "link", "tab", "doc", "sheet", "slides" or "project"
    pub kind: String,
    pub title: String,
    /// a path or an address
    pub target: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Cal {
    pub id: String,
    pub name: String,
    pub color: String,
    pub hidden: bool,
    /// a subscription: the .ics address it is read from (its records cannot be changed here, only reminded of)
    pub url: Option<String>,
    /// hours between two reads of a subscription (1 to 24)
    pub every: u32,
    /// when a subscription was last read well
    pub fetched: Option<String>,
    /// why the last read failed
    pub error: Option<String>,
}
impl Default for Cal {
    fn default() -> Self {
        Cal { id: "personal".into(), name: String::new(), color: "#4ea1ff".into(), hidden: false, url: None, every: 6, fetched: None, error: None }
    }
}

/// Whether a calendar is a subscription (its records are read-only).
pub fn is_sub(data: &Data, cal: &str) -> bool {
    data.calendars.iter().any(|c| c.id == cal && c.url.is_some())
}
fn read_only(data: &Data, id: &str) -> bool {
    data.items.iter().find(|x| x.id == id).is_some_and(|x| is_sub(data, &x.calendar))
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Quiet {
    pub on: bool,
    pub from: String,
    pub to: String,
}
impl Default for Quiet {
    fn default() -> Self {
        Quiet { on: false, from: "23:00".into(), to: "08:00".into() }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// for things with a time: minutes before
    pub remind: Vec<i32>,
    /// for a day without a time: minutes after midnight (9:00)
    pub day_at: u32,
    pub quiet: Quiet,
    /// closing the window hides it in the tray while reminders are ahead
    pub keep_in_tray: bool,
    pub tray_hint_shown: bool,
    /// tasks not done on their day move to today by themselves
    pub carry: bool,
    /// the key that opens the quick-add window anywhere in Windows ("Ctrl+Alt+KeyN"; "" none)
    pub quick_key: String,
    /// the hours free time is looked for in ("09:00", "22:00")
    pub work_from: String,
    pub work_to: String,
    /// "keep at me": minutes between the repeats of a reminder
    pub nag_every: u32,
    pub summary: Summary,
    /// the focus timer: minutes of work, then of rest
    pub focus_work: u32,
    pub focus_rest: u32,
    pub widget: WidgetPlace,
}
impl Default for Settings {
    fn default() -> Self {
        Settings {
            remind: vec![15],
            day_at: 9 * 60,
            quiet: Quiet::default(),
            keep_in_tray: true,
            tray_hint_shown: false,
            carry: true,
            quick_key: "Ctrl+Alt+KeyN".into(),
            work_from: "09:00".into(),
            work_to: "22:00".into(),
            nag_every: 5,
            summary: Summary::default(),
            focus_work: 25,
            focus_rest: 5,
            widget: WidgetPlace::default(),
        }
    }
}

/// The morning summary: one notification with the day's events and tasks.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Summary {
    pub on: bool,
    pub at: String,
    /// the Assistant reads it out with its voice
    pub speak: bool,
}
impl Default for Summary {
    fn default() -> Self {
        Summary { on: true, at: "09:00".into(), speak: false }
    }
}

/// The widget over other windows: shown or not, and where (physical pixels; none: placed by itself).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct WidgetPlace {
    pub on: bool,
    pub x: Option<i32>,
    pub y: Option<i32>,
    pub w: Option<u32>,
    pub h: Option<u32>,
}

/// One reminder due: which record, which repeat and which of its reminders.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Fire {
    pub item: String,
    pub occ: String,
    /// when it was due
    pub at: String,
}

/// What the reminders thread keeps between runs of the app.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SchedState {
    /// reminders up to this time have been dealt with
    pub last_scan: Option<String>,
    /// "Snooze": shown again then
    pub snoozed: Vec<Fire>,
    /// held back in the quiet hours, for one summary at their end
    pub held: Vec<Fire>,
    /// missed while the computer was off or asleep
    pub missed: Vec<Fire>,
    /// "keep at me": reminders that come again (`at` is the next time) and how many times they have
    pub nags: Vec<Nag>,
    /// the day the morning summary was last shown
    pub summary_day: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Nag {
    pub fire: Fire,
    pub count: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Data {
    pub version: u32,
    pub calendars: Vec<Cal>,
    pub items: Vec<Item>,
    pub settings: Settings,
    pub sched: SchedState,
    /// the notifications' and the tray's words in the app's language (the page sends them)
    pub texts: HashMap<String, String>,
}
impl Default for Data {
    fn default() -> Self {
        Data { version: 1, calendars: vec![Cal::default(), Cal { id: "work".into(), color: "#f0883e".into(), ..Cal::default() }], items: vec![], settings: Settings::default(), sched: SchedState::default(), texts: HashMap::new() }
    }
}

// ------------------------------------------------------------ times

pub const FMT: &str = "%Y-%m-%dT%H:%M";

pub fn fmt(t: NaiveDateTime) -> String {
    t.format(FMT).to_string()
}
/// A stored time: "2026-12-17T19:00" (seconds allowed) or a date alone, read as its midnight.
pub fn parse_time(s: &str) -> Option<NaiveDateTime> {
    let s = s.trim();
    NaiveDateTime::parse_from_str(s, FMT)
        .or_else(|_| NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M:%S"))
        .ok()
        .or_else(|| NaiveDate::parse_from_str(s, "%Y-%m-%d").ok().map(|d| d.and_time(NaiveTime::MIN)))
}
pub fn is_day(s: &str) -> bool {
    !s.contains('T')
}
pub fn hm(s: &str) -> Option<u32> {
    let (h, m) = s.trim().split_once(':')?;
    let (h, m): (u32, u32) = (h.parse().ok()?, m.parse().ok()?);
    (h < 24 && m < 60).then_some(h * 60 + m)
}
pub fn local_now() -> NaiveDateTime {
    chrono::Local::now().naive_local()
}

// ------------------------------------------------------------ repeats and reminders

/// One time a record happens: the record, its start (and end) for this repeat.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Occ {
    pub id: String,
    /// the repeat's start as stored ("2026-12-17T19:00" or "2026-12-17"): with the id, it names this repeat
    pub occ: String,
    pub start: String,
    pub end: Option<String>,
    pub done: bool,
    pub repeats: bool,
}

impl Item {
    pub fn is_task(&self) -> bool {
        self.kind == Kind::Task
    }
    pub fn whole_day(&self) -> bool {
        self.start.as_deref().is_some_and(is_day)
    }
    fn length(&self) -> Option<Duration> {
        let s = parse_time(self.start.as_deref()?)?;
        let e = parse_time(self.end.as_deref()?)?;
        Some(e - s)
    }
    fn stored(&self, t: NaiveDateTime) -> String {
        if self.whole_day() {
            t.format("%Y-%m-%d").to_string()
        } else {
            fmt(t)
        }
    }
    pub fn occ_done(&self, occ: &str) -> bool {
        if self.rrule.is_some() {
            self.done_occ.iter().any(|d| d == occ)
        } else {
            self.done
        }
    }
    /// The starts of this record in `from..=to` (one, or the repeats).
    pub fn starts(&self, from: NaiveDateTime, to: NaiveDateTime, limit: usize) -> Vec<NaiveDateTime> {
        let Some(start) = self.start.as_deref().and_then(parse_time) else { return vec![] };
        match self.rrule.as_deref().map(recur::Rule::parse) {
            Some(Ok(rule)) => {
                let ex: Vec<NaiveDateTime> = self.exdates.iter().filter_map(|s| parse_time(s)).collect();
                recur::expand(start, &rule, from, to, &ex, limit)
            }
            Some(Err(e)) => {
                crate::elog!("calendar: {} has a repeat it cannot read: {e}", self.id);
                if start >= from && start <= to { vec![start] } else { vec![] }
            }
            None => {
                if start >= from && start <= to { vec![start] } else { vec![] }
            }
        }
    }
    pub fn occs(&self, from: NaiveDateTime, to: NaiveDateTime, limit: usize) -> Vec<Occ> {
        let len = self.length();
        self.starts(from, to, limit)
            .into_iter()
            .map(|t| {
                let occ = self.stored(t);
                Occ { id: self.id.clone(), done: self.occ_done(&occ), start: occ.clone(), end: len.map(|l| self.stored(t + l)), occ, repeats: self.rrule.is_some() }
            })
            .collect()
    }
    /// The reminders that apply: its own, or the defaults for its kind.
    pub fn reminder_offsets(&self, s: &Settings) -> Vec<i32> {
        if let Some(r) = &self.reminders {
            return r.clone();
        }
        let day = s.day_at as i32;
        match (&self.kind, self.whole_day()) {
            // a birthday: the day before and on the morning of the day
            (Kind::Birthday, _) => vec![24 * 60 - day, -day],
            (_, true) => vec![-day],
            (_, false) => s.remind.clone(),
        }
    }
    /// Whether it still reminds: not in the bin, not a done task.
    pub fn live(&self) -> bool {
        self.deleted.is_none() && !(self.is_task() && self.done && self.rrule.is_none()) && self.start.is_some()
    }
}

/// The reminders due in `(after, upto]`, each with the repeat it belongs to, oldest first.
pub fn due(data: &Data, after: NaiveDateTime, upto: NaiveDateTime) -> Vec<(NaiveDateTime, Fire)> {
    let mut out = vec![];
    for it in data.items.iter().filter(|i| i.live()) {
        let offs = it.reminder_offsets(&data.settings);
        if offs.is_empty() {
            continue;
        }
        let max = *offs.iter().max().unwrap() as i64;
        let min = *offs.iter().min().unwrap() as i64;
        // the repeats whose reminders can fall in the window
        let from = after + Duration::minutes(min) - Duration::minutes(1);
        let to = upto + Duration::minutes(max) + Duration::minutes(1);
        for t in it.starts(from, to, 2000) {
            let occ = it.stored(t);
            if it.is_task() && it.occ_done(&occ) {
                continue;
            }
            for &o in &offs {
                let at = t - Duration::minutes(o as i64);
                if at > after && at <= upto {
                    out.push((at, Fire { item: it.id.clone(), occ: occ.clone(), at: fmt(at) }));
                }
            }
        }
    }
    out.sort_by_key(|a| a.0);
    out.dedup_by(|a, b| a.1 == b.1);
    out
}

/// The next reminder after `now`, looked for in two days first and then up to 400 days ahead.
pub fn next_reminder(data: &Data, now: NaiveDateTime) -> Option<NaiveDateTime> {
    for days in [2, 400] {
        if let Some((t, _)) = due(data, now, now + Duration::days(days)).into_iter().next() {
            return Some(t);
        }
    }
    None
}

/// The next thing that happens (for the tray): the earliest repeat of a live record starting after now.
pub fn next_up(data: &Data, now: NaiveDateTime) -> Option<(NaiveDateTime, String)> {
    let mut best: Option<(NaiveDateTime, String)> = None;
    for it in data.items.iter().filter(|i| i.live() && !i.whole_day()) {
        for t in it.starts(now, now + Duration::days(7), 50) {
            if it.is_task() && it.occ_done(&it.stored(t)) {
                continue;
            }
            if best.as_ref().is_none_or(|(b, _)| t < *b) {
                best = Some((t, it.title.clone()));
            }
            break;
        }
    }
    best
}

// ------------------------------------------------------------ changes

fn new_id() -> String {
    use std::sync::atomic::{AtomicU32, Ordering};
    static N: AtomicU32 = AtomicU32::new(0);
    let ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    format!("{ms:x}{:04x}", N.fetch_add(1, Ordering::Relaxed) & 0xffff)
}

/// A record's fields put over another's (the page and the tools send only what changed).
fn merged(base: &Item, patch: &Value) -> Result<Item> {
    let mut v = serde_json::to_value(base).map_err(|e| e.to_string())?;
    if let (Some(o), Some(p)) = (v.as_object_mut(), patch.as_object()) {
        for (k, x) in p {
            if k != "id" {
                o.insert(k.clone(), x.clone());
            }
        }
    }
    serde_json::from_value(v).map_err(|e| e.to_string())
}

fn shift(s: &Option<String>, by: Duration) -> Option<String> {
    let s = s.as_deref()?;
    let t = parse_time(s)? + by;
    Some(if is_day(s) { t.format("%Y-%m-%d").to_string() } else { fmt(t) })
}

/// A change to a record; for a repeat, `which` says "this" one, "following" (it and the ones after) or "all".
pub fn update(data: &mut Data, id: &str, patch: &Value, which: Option<&str>, occ: Option<&str>, now: NaiveDateTime) -> Result<Item> {
    let i = data.items.iter().position(|x| x.id == id).ok_or("no such record")?;
    // a subscription's record: only its reminders, for the whole series
    let (which, occ) = if read_only(data, id) {
        if patch.as_object().is_none_or(|o| o.keys().any(|k| k != "reminders")) {
            return Err("read-only".into());
        }
        (Some("all"), None)
    } else {
        (which, occ)
    };
    let old = data.items[i].clone();
    let stamp = fmt(now);
    let repeats = old.rrule.is_some();
    let occ_t = occ.and_then(parse_time);
    match (repeats, which.unwrap_or("all"), occ_t) {
        (true, "this", Some(ot)) => {
            // this repeat apart: left out of the series, a record of its own with the change
            let occ = occ.unwrap().to_string();
            let len = old.length();
            let mut one = old.clone();
            one.id = new_id();
            one.rrule = None;
            one.exdates.clear();
            one.parent = Some(old.id.clone());
            one.recurrence_id = Some(occ.clone());
            one.start = Some(occ.clone());
            one.end = len.map(|l| old.stored(ot + l));
            one.done = old.occ_done(&occ);
            one.done_occ.clear();
            let mut one = merged(&one, patch)?;
            one.created = stamp.clone();
            one.updated = stamp;
            data.items[i].exdates.push(occ);
            data.items[i].done_occ.retain(|d| Some(d.as_str()) != one.recurrence_id.as_deref());
            data.items.push(one.clone());
            Ok(one)
        }
        (true, "following", Some(ot)) => {
            let start = parse_time(old.start.as_deref().unwrap_or_default()).ok_or("no start")?;
            let rule = recur::Rule::parse(old.rrule.as_deref().unwrap_or_default())?;
            if ot <= start {
                return update(data, id, patch, Some("all"), occ, now);
            }
            let (before, after) = recur::split(start, &rule, ot);
            let mut next = old.clone();
            next.id = new_id();
            next.rrule = Some(after.to_rrule());
            next.start = Some(old.stored(ot));
            next.end = old.length().map(|l| old.stored(ot + l));
            next.exdates.retain(|e| parse_time(e).is_some_and(|t| t >= ot));
            next.done_occ.retain(|e| parse_time(e).is_some_and(|t| t >= ot));
            let next = with_moved_start(&next, patch, occ)?;
            let mut next = merged(&next, &strip_times(patch))?;
            next.created = stamp.clone();
            next.updated = stamp.clone();
            let it = &mut data.items[i];
            it.rrule = Some(before.to_rrule());
            it.exdates.retain(|e| parse_time(e).is_some_and(|t| t < ot));
            it.done_occ.retain(|e| parse_time(e).is_some_and(|t| t < ot));
            it.updated = stamp;
            data.items.push(next.clone());
            Ok(next)
        }
        _ => {
            // the whole record; for a series, a new start given for one repeat moves them all by as much
            let moved = if repeats { with_moved_start(&old, patch, occ)? } else { old.clone() };
            let patch = if repeats && occ.is_some() { strip_times(patch) } else { patch.clone() };
            let mut it = merged(&moved, &patch)?;
            // a task put on a day by hand starts counting again
            if patch.get("start").is_some() && patch.get("carriedFrom").is_none() {
                it.carried_from = None;
            }
            it.updated = stamp;
            if it.rrule.is_none() {
                it.exdates.clear();
                it.done_occ.clear();
            }
            data.items[i] = it.clone();
            Ok(it)
        }
    }
}

fn strip_times(patch: &Value) -> Value {
    let mut p = patch.clone();
    if let Some(o) = p.as_object_mut() {
        o.remove("start");
        o.remove("end");
    }
    p
}

/// A series whose repeat at `occ` is given a new start (and end) in `patch`: all its times move by as much.
fn with_moved_start(it: &Item, patch: &Value, occ: Option<&str>) -> Result<Item> {
    let mut it = it.clone();
    let (Some(o), Some(occ_t)) = (patch.as_object(), occ.and_then(parse_time)) else { return Ok(it) };
    let new_start = o.get("start").and_then(|v| v.as_str());
    if let Some(ns) = new_start {
        let by = parse_time(ns).ok_or("bad start")? - occ_t;
        let s = parse_time(it.start.as_deref().unwrap_or_default()).ok_or("no start")? + by;
        // a whole day and a time swap as given
        it.start = Some(if is_day(ns) { s.format("%Y-%m-%d").to_string() } else { fmt(s) });
        it.end = shift(&it.end, by);
    }
    if let Some(e) = o.get("end") {
        it.end = match e.as_str() {
            Some(ne) => {
                let len = parse_time(ne).ok_or("bad end")? - parse_time(new_start.unwrap_or(occ.unwrap_or_default())).ok_or("bad start")?;
                shift(&it.start, len)
            }
            None => None,
        };
    }
    Ok(it)
}

/// A tick on a record (for a series: on one repeat; "after it was done": its next date counts from today).
pub fn set_done(data: &mut Data, id: &str, done: bool, occ: Option<&str>, now: NaiveDateTime) -> Result<Item> {
    if read_only(data, id) {
        return Err("read-only".into());
    }
    let it = data.items.iter_mut().find(|x| x.id == id).ok_or("no such record")?;
    let stamp = fmt(now);
    if let (Some(n), true) = (it.after_done, done) {
        let time = it.start.as_deref().filter(|s| !is_day(s)).and_then(parse_time).map(|t| t.time());
        let len = it.length();
        let next = recur::after_done(now.date(), n, time);
        it.start = Some(it.stored_as(next, time.is_none()));
        it.end = len.map(|l| it.stored(next + l));
        it.done = false;
        it.done_at = Some(stamp.clone());
        it.checklist.iter_mut().for_each(|c| c.done = false);
    } else if it.rrule.is_some() {
        let occ = occ.ok_or("which repeat?")?.to_string();
        it.done_occ.retain(|d| *d != occ);
        if done {
            it.done_occ.push(occ);
        }
    } else {
        it.done = done;
        it.done_at = done.then(|| stamp.clone());
    }
    it.updated = stamp;
    let it = it.clone();
    // a reminder snoozed for it is no longer wanted
    if done {
        data.sched.snoozed.retain(|f| !(f.item == id && occ.is_none_or(|o| f.occ == o)));
        data.sched.held.retain(|f| !(f.item == id && occ.is_none_or(|o| f.occ == o)));
    }
    Ok(it)
}

impl Item {
    fn stored_as(&self, t: NaiveDateTime, day: bool) -> String {
        if day {
            t.format("%Y-%m-%d").to_string()
        } else {
            fmt(t)
        }
    }
}

/// Into the bin (`all`), or one repeat left out (`this`), or the series ended before it (`following`).
pub fn delete(data: &mut Data, id: &str, which: Option<&str>, occ: Option<&str>, now: NaiveDateTime) -> Result<()> {
    if read_only(data, id) {
        return Err("read-only".into());
    }
    let i = data.items.iter().position(|x| x.id == id).ok_or("no such record")?;
    let stamp = fmt(now);
    let it = &mut data.items[i];
    match (it.rrule.clone(), which.unwrap_or("all"), occ) {
        (Some(_), "this", Some(o)) => {
            it.exdates.push(o.to_string());
            it.updated = stamp;
        }
        (Some(r), "following", Some(o)) => {
            let start = parse_time(it.start.as_deref().unwrap_or_default()).ok_or("no start")?;
            let ot = parse_time(o).ok_or("bad repeat")?;
            if ot <= start {
                return delete(data, id, Some("all"), None, now);
            }
            let (before, _) = recur::split(start, &recur::Rule::parse(&r)?, ot);
            it.rrule = Some(before.to_rrule());
            it.updated = stamp;
        }
        _ => {
            it.deleted = Some(stamp.clone());
            // the repeats changed on their own go with their series
            for x in data.items.iter_mut().filter(|x| x.parent.as_deref() == Some(id)) {
                x.deleted = Some(stamp.clone());
            }
        }
    }
    data.sched.snoozed.retain(|f| f.item != id || which == Some("this") && occ.is_some_and(|o| f.occ != o));
    Ok(())
}

/// Tasks not done move on by themselves: a task of a past day to today (as a task for the day, without a time),
/// and a block of time that is over to today without its time. Returns whether anything moved.
pub fn carry(data: &mut Data, now: NaiveDateTime) -> bool {
    if !data.settings.carry {
        return false;
    }
    let today = now.date();
    let day = today.format("%Y-%m-%d").to_string();
    let stamp = fmt(now);
    let mut moved = false;
    let subs: Vec<String> = data.calendars.iter().filter(|c| c.url.is_some()).map(|c| c.id.clone()).collect();
    for it in data.items.iter_mut() {
        if subs.contains(&it.calendar) || !it.is_task() || it.done || it.deleted.is_some() || it.rrule.is_some() || it.after_done.is_some() {
            continue;
        }
        let Some(start) = it.start.as_deref().and_then(parse_time) else { continue };
        let timed = !it.whole_day();
        let over = if start.date() < today {
            true
        } else if timed && start.date() == today {
            let end = it.end.as_deref().and_then(parse_time).unwrap_or(start + Duration::minutes(it.estimate.unwrap_or(0) as i64));
            end <= now
        } else {
            false
        };
        if !over {
            continue;
        }
        if start.date() < today && it.carried_from.is_none() {
            it.carried_from = Some(start.date().format("%Y-%m-%d").to_string());
        }
        // the length of a block is kept as the time it will take
        if timed && it.estimate.is_none() {
            if let Some(len) = it.length().filter(|l| l.num_minutes() > 0) {
                it.estimate = Some(len.num_minutes() as u32);
            }
        }
        it.start = Some(day.clone());
        it.end = None;
        it.updated = stamp.clone();
        moved = true;
    }
    moved
}

/// How many days a carried task has been moving: "moved, day 3" (the first day it was planned counts as 1).
/// The panel counts the same way in `carriedDays()`; this copy pins the rule down in the tests.
#[cfg(test)]
fn carried_days(it: &Item, today: NaiveDate) -> u32 {
    it.carried_from.as_deref().and_then(|s| NaiveDate::parse_from_str(s, "%Y-%m-%d").ok()).map(|d| (today - d).num_days().max(0) as u32 + 1).unwrap_or(0)
}

/// A stretch of free time.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Gap {
    pub start: String,
    pub end: String,
    pub minutes: i64,
}

/// Free stretches of at least `minutes` in `from..=to`, inside the working hours of each day and not before `now`:
/// events, and tasks with a time and a length (not done), take their time; whole days take none.
pub fn free(data: &Data, minutes: i64, from: NaiveDateTime, to: NaiveDateTime, now: NaiveDateTime, limit: usize) -> Vec<Gap> {
    let s = &data.settings;
    let wf = hm(&s.work_from).unwrap_or(9 * 60) as i64;
    let wt = hm(&s.work_to).map(|m| m as i64).filter(|&m| m > wf).unwrap_or(24 * 60);
    let mut busy: Vec<(NaiveDateTime, NaiveDateTime)> = vec![];
    for it in data.items.iter().filter(|i| i.deleted.is_none() && i.start.is_some() && !i.whole_day()) {
        let Some(len) = it.length().or_else(|| it.estimate.map(|m| Duration::minutes(m as i64))) else { continue };
        for t in it.starts(from - Duration::days(2), to, 5000) {
            if it.is_task() && it.occ_done(&it.stored(t)) {
                continue;
            }
            busy.push((t, t + len));
        }
    }
    busy.sort();
    let mut out = vec![];
    let gap = |a: NaiveDateTime, b: NaiveDateTime| Gap { start: fmt(a), end: fmt(b), minutes: (b - a).num_minutes() };
    let mut day = from.date();
    while day <= to.date() && out.len() < limit {
        let midnight = day.and_time(NaiveTime::MIN);
        let mut lo = (midnight + Duration::minutes(wf)).max(from);
        if lo < now {
            // from now on, at the next whole five minutes
            let whole = now.with_second(0).and_then(|t| t.with_nanosecond(0)).unwrap_or(now);
            lo = whole + Duration::minutes(((5 - whole.minute() % 5) % 5) as i64);
            if lo < now {
                lo += Duration::minutes(5);
            }
        }
        let hi = (midnight + Duration::minutes(wt)).min(to);
        let mut cur = lo;
        for &(a, b) in &busy {
            if cur >= hi {
                break;
            }
            if b <= cur || a >= hi {
                continue;
            }
            if a > cur && (a - cur).num_minutes() >= minutes {
                out.push(gap(cur, a));
            }
            cur = cur.max(b);
        }
        if hi > cur && (hi - cur).num_minutes() >= minutes {
            out.push(gap(cur, hi));
        }
        day = match day.succ_opt() {
            Some(d) => d,
            None => break,
        };
    }
    out.truncate(limit);
    out
}

pub fn add(data: &mut Data, item: Item, now: NaiveDateTime) -> Item {
    let mut it = item;
    it.id = new_id();
    if it.calendar.is_empty() {
        it.calendar = data.calendars.first().map(|c| c.id.clone()).unwrap_or_else(|| "personal".into());
    }
    it.created = fmt(now);
    it.updated = it.created.clone();
    it.deleted = None;
    data.items.push(it.clone());
    it
}

// ------------------------------------------------------------ commands

/// After every change: saved, the reminders thread told, every window told.
fn changed(app: &AppHandle) {
    store::save();
    sched::wake();
    let _ = app.emit("calendar-changed", ());
}

fn with<T>(f: impl FnOnce(&mut Data) -> Result<T>) -> Result<T> {
    store::with(f)
}

/// A change Ctrl+Z can take back.
fn undoable<T>(f: impl FnOnce(&mut Data) -> Result<T>) -> Result<T> {
    store::undoable(f)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct State {
    pub items: Vec<Item>,
    pub calendars: Vec<Cal>,
    pub settings: Settings,
    pub missed: Vec<Fire>,
    pub now: String,
}

/// Everything the page shows: the records (not those in the bin), the calendars, the settings, what was missed.
#[tauri::command]
pub fn calendar_state() -> Result<State> {
    with(|d| Ok(State { items: d.items.iter().filter(|i| i.deleted.is_none()).cloned().collect(), calendars: d.calendars.clone(), settings: d.settings.clone(), missed: d.sched.missed.clone(), now: fmt(local_now()) }))
}

/// The times records happen in `from..=to`, repeats spread out, in order.
#[tauri::command]
pub fn calendar_list(from: String, to: String) -> Result<Vec<Occ>> {
    let (f, t) = (parse_time(&from).ok_or("bad from")?, parse_time(&to).ok_or("bad to")?);
    with(|d| {
        let mut v: Vec<Occ> = d.items.iter().filter(|i| i.deleted.is_none()).flat_map(|i| i.occs(f, t, 1000)).collect();
        v.sort_by(|a, b| a.start.cmp(&b.start));
        Ok(v)
    })
}

/// Free stretches of at least `minutes` between `from` and `to` (20 at most).
#[tauri::command]
pub fn calendar_free(minutes: i64, from: String, to: String) -> Result<Vec<Gap>> {
    let (f, t) = (parse_time(&from).ok_or("bad from")?, parse_time(&to).ok_or("bad to")?);
    let now = local_now();
    with(|d| Ok(free(d, minutes.max(5), f, t, now, 20)))
}

/// How a quick-add phrase reads, before anything is saved.
#[tauri::command]
pub fn calendar_parse(text: String) -> Result<parse::Parsed> {
    let now = local_now();
    with(|d| Ok(parse::parse(&text, now, &d.calendars)))
}

#[tauri::command]
pub fn calendar_add(app: AppHandle, item: Item) -> Result<Item> {
    let it = undoable(|d| {
        if is_sub(d, &item.calendar) {
            return Err("read-only".into());
        }
        Ok(add(d, item, local_now()))
    })?;
    changed(&app);
    Ok(it)
}

#[tauri::command]
pub fn calendar_update(app: AppHandle, id: String, patch: Value, which: Option<String>, occ: Option<String>) -> Result<Item> {
    let it = undoable(|d| update(d, &id, &patch, which.as_deref(), occ.as_deref(), local_now()))?;
    changed(&app);
    Ok(it)
}

#[tauri::command]
pub fn calendar_done(app: AppHandle, id: String, done: bool, occ: Option<String>) -> Result<Item> {
    let it = undoable(|d| set_done(d, &id, done, occ.as_deref(), local_now()))?;
    changed(&app);
    Ok(it)
}

#[tauri::command]
pub fn calendar_delete(app: AppHandle, id: String, which: Option<String>, occ: Option<String>) -> Result<()> {
    undoable(|d| delete(d, &id, which.as_deref(), occ.as_deref(), local_now()))?;
    changed(&app);
    Ok(())
}

/// Back out of the bin.
#[tauri::command]
pub fn calendar_restore(app: AppHandle, id: String) -> Result<()> {
    undoable(|d| {
        for x in d.items.iter_mut().filter(|x| x.id == id || x.parent.as_deref() == Some(id.as_str())) {
            x.deleted = None;
        }
        Ok(())
    })?;
    changed(&app);
    Ok(())
}

/// What is in the bin (a series' own changed repeats go with it and are not listed).
#[tauri::command]
pub fn calendar_bin() -> Result<Vec<Item>> {
    with(|d| {
        let mut v: Vec<Item> = d.items.iter().filter(|i| i.deleted.is_some() && i.parent.as_ref().is_none_or(|p| !d.items.iter().any(|x| &x.id == p && x.deleted.is_some()))).cloned().collect();
        v.sort_by(|a, b| b.deleted.cmp(&a.deleted));
        Ok(v)
    })
}

/// Gone for good: the records named, or the whole bin.
#[tauri::command]
pub fn calendar_purge(app: AppHandle, ids: Option<Vec<String>>) -> Result<()> {
    with(|d| {
        d.items.retain(|i| {
            i.deleted.is_none()
                || ids.as_ref().is_some_and(|ids| !ids.iter().any(|x| *x == i.id || i.parent.as_ref() == Some(x)))
        });
        Ok(())
    })?;
    store::forget_undo();
    changed(&app);
    Ok(())
}

/// Ctrl+Z and Ctrl+Y: the last change (a move, a delete, a tick) taken back or made again. False: nothing to do.
#[tauri::command]
pub fn calendar_undo(app: AppHandle, redo: bool) -> Result<bool> {
    let done = store::undo(redo);
    if done {
        changed(&app);
    }
    Ok(done)
}

#[tauri::command]
pub fn calendar_settings(app: AppHandle, patch: Value) -> Result<Settings> {
    let old_key = with(|d| Ok(d.settings.quick_key.clone()))?;
    let s = with(|d| {
        let mut v = serde_json::to_value(&d.settings).map_err(|e| e.to_string())?;
        if let (Some(o), Some(p)) = (v.as_object_mut(), patch.as_object()) {
            for (k, x) in p {
                o.insert(k.clone(), x.clone());
            }
        }
        d.settings = serde_json::from_value(v).map_err(|e| e.to_string())?;
        Ok(d.settings.clone())
    })?;
    // a key another program holds: the old one stays
    if s.quick_key != old_key {
        if let Err(e) = quick::bind(&app, &s.quick_key) {
            with(|d| {
                d.settings.quick_key = old_key.clone();
                Ok(())
            })?;
            changed(&app);
            return Err(format!("taken: {e}"));
        }
    }
    changed(&app);
    widget::sync(&app);
    tray::refresh(&app);
    Ok(s)
}

/// The calendars (names, colours, shown or not); a calendar taken away takes its records to the bin.
#[tauri::command]
pub fn calendar_calendars(app: AppHandle, calendars: Vec<Cal>) -> Result<()> {
    with(|d| {
        if calendars.is_empty() {
            return Err("at least one calendar".into());
        }
        let stamp = fmt(local_now());
        // a subscription taken away takes its records with it for good: they are only a copy of the address's
        let gone: Vec<String> = d.calendars.iter().filter(|c| c.url.is_some() && !calendars.iter().any(|n| n.id == c.id)).map(|c| c.id.clone()).collect();
        d.items.retain(|i| !gone.contains(&i.calendar));
        for it in d.items.iter_mut().filter(|i| i.deleted.is_none() && !calendars.iter().any(|c| c.id == i.calendar)) {
            it.deleted = Some(stamp.clone());
        }
        // what a read of a subscription found stays as the reads left it, whatever the page had
        let mut calendars = calendars;
        for c in calendars.iter_mut() {
            if let Some(old) = d.calendars.iter().find(|o| o.id == c.id && o.url.is_some()) {
                c.url = old.url.clone();
                c.fetched = old.fetched.clone();
                c.error = old.error.clone();
                c.every = c.every.clamp(1, 24);
            }
        }
        d.calendars = calendars;
        Ok(())
    })?;
    changed(&app);
    Ok(())
}

/// The words for notifications and the tray, in the app's language.
#[tauri::command]
pub fn calendar_texts(app: AppHandle, texts: HashMap<String, String>) -> Result<()> {
    let same = with(|d| {
        let same = d.texts == texts;
        d.texts = texts;
        Ok(same)
    })?;
    if !same {
        store::save();
        tray::refresh(&app);
    }
    Ok(())
}

#[tauri::command]
pub fn calendar_missed_clear(app: AppHandle) -> Result<()> {
    with(|d| {
        d.sched.missed.clear();
        Ok(())
    })?;
    changed(&app);
    Ok(())
}

/// Closing the main window: with reminders ahead (and the setting on) it hides in the tray instead.
#[tauri::command]
pub fn calendar_to_tray(app: AppHandle) -> Result<bool> {
    let now = local_now();
    let (keep, first, texts) = with(|d| {
        // the widget and a running focus timer live on with the window closed too
        let keep = d.settings.keep_in_tray && (next_reminder(d, now).is_some() || d.settings.widget.on || focus::running());
        let first = keep && !d.settings.tray_hint_shown;
        if first {
            d.settings.tray_hint_shown = true;
        }
        Ok((keep, first, d.texts.clone()))
    })?;
    if !keep {
        return Ok(false);
    }
    if let Some(w) = app.get_webview_window("main") {
        w.hide().map_err(|e| e.to_string())?;
    }
    if first {
        store::save();
        toast::hint(&app, &texts);
    }
    Ok(true)
}

/// The main window back from the tray (and, with a record named, the Calendar showing it).
pub fn show_main(app: &AppHandle, open: Option<Value>) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
    if let Some(v) = open {
        let _ = app.emit("calendar-open", v);
    }
}

/// At the start: the file read, the reminders thread and the tray started.
pub fn init(app: &AppHandle) {
    let dir = app.path().app_local_data_dir().map(|d| d.join("calendar")).unwrap_or_default();
    // the test copy keeps a file of its own, so checks never touch the owner's calendar
    let name = if cfg!(debug_assertions) { "calendar.dev.json" } else { "calendar.json" };
    let now = local_now();
    store::open(dir.join(name), now);
    let _ = with(|d| Ok(carry(d, now)));
    toast::init(app, &dir);
    tray::init(app);
    sched::start(app.clone());
    ics::start(app.clone());
    let key = with(|d| Ok(d.settings.quick_key.clone())).unwrap_or_default();
    if let Err(e) = quick::bind(app, &key) {
        crate::elog!("calendar: the quick-add key {key} cannot be had: {e}");
    }
    widget::sync(app);
}

/// The text the page or a notification shows for a word, with `{n}` and the like filled in.
pub fn text(texts: &HashMap<String, String>, key: &str, en: &str, args: &[(&str, String)]) -> String {
    let mut s = texts.get(key).filter(|s| !s.is_empty()).cloned().unwrap_or_else(|| en.to_string());
    for (k, v) in args {
        s = s.replace(&format!("{{{k}}}"), v);
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    pub fn dt(s: &str) -> NaiveDateTime {
        parse_time(s).unwrap()
    }
    pub fn item(title: &str, start: &str, rrule: Option<&str>) -> Item {
        Item { title: title.into(), start: Some(start.into()), rrule: rrule.map(String::from), ..Default::default() }
    }

    #[test]
    fn undone_tasks_move_to_today() {
        let mut d = Data::default();
        let then = dt("2027-01-03T08:00");
        let task = |t: &str, s: &str| Item { kind: Kind::Task, ..item(t, s, None) };
        let old = add(&mut d, task("yesterday", "2027-01-03"), then);
        let block = add(&mut d, Item { end: Some("2027-01-04T11:00".into()), ..task("block", "2027-01-04T10:00") }, then);
        let later = add(&mut d, Item { end: Some("2027-01-04T16:00".into()), ..task("later", "2027-01-04T15:00") }, then);
        let done = add(&mut d, Item { done: true, ..task("done", "2027-01-02") }, then);
        let ev = add(&mut d, item("event", "2027-01-02T10:00", None), then);
        let now = dt("2027-01-04T12:00");
        assert!(carry(&mut d, now));
        fn get(d: &Data, id: &str) -> Item {
            d.items.iter().find(|i| i.id == id).unwrap().clone()
        }
        let o = get(&d, &old.id);
        assert_eq!((o.start.as_deref(), o.carried_from.as_deref()), (Some("2027-01-04"), Some("2027-01-03")));
        assert_eq!(carried_days(&o, now.date()), 2);
        // a block of time that is over: today without its time, its length kept as the time it takes
        let b = get(&d, &block.id);
        assert_eq!((b.start.as_deref(), b.end.as_deref(), b.estimate, b.carried_from.as_deref()), (Some("2027-01-04"), None, Some(60), None));
        assert_eq!(get(&d, &later.id).start.as_deref(), Some("2027-01-04T15:00"));
        assert_eq!(get(&d, &done.id).start.as_deref(), Some("2027-01-02"));
        assert_eq!(get(&d, &ev.id).start.as_deref(), Some("2027-01-02T10:00"));
        // the next day it keeps counting from the first day; nothing more to move today
        assert!(!carry(&mut d, now));
        assert!(carry(&mut d, dt("2027-01-05T07:00")));
        assert_eq!(carried_days(&get(&d, &old.id), dt("2027-01-05T07:00").date()), 3);
        // put on a day by hand: the count starts again
        update(&mut d, &old.id, &json!({ "start": "2027-01-06" }), None, None, now).unwrap();
        assert_eq!(get(&d, &old.id).carried_from, None);
        // and it can be turned off
        d.settings.carry = false;
        assert!(!carry(&mut d, dt("2027-01-09T07:00")));
    }

    #[test]
    fn reminders_due_in_a_window() {
        let mut d = Data::default();
        let now = dt("2027-01-04T08:00");
        add(&mut d, item("call", "2027-01-04T15:00", None), now);
        add(&mut d, Item { reminders: Some(vec![60, 0]), ..item("gym", "2027-01-04T18:00", Some("FREQ=DAILY")) }, now);
        add(&mut d, Item { kind: Kind::Task, ..item("milk", "2027-01-05", None) }, now);
        let got: Vec<String> = due(&d, now, dt("2027-01-05T12:00")).iter().map(|(t, _)| fmt(*t)).collect();
        assert_eq!(got, ["2027-01-04T14:45", "2027-01-04T17:00", "2027-01-04T18:00", "2027-01-05T09:00"]);
        assert_eq!(next_reminder(&d, now), Some(dt("2027-01-04T14:45")));
        assert_eq!(next_up(&d, now).map(|(t, s)| (fmt(t), s)), Some(("2027-01-04T15:00".into(), "call".into())));
    }

    #[test]
    fn done_tasks_and_the_bin_stop_reminding() {
        let mut d = Data::default();
        let now = dt("2027-01-04T08:00");
        let a = add(&mut d, Item { kind: Kind::Task, ..item("a", "2027-01-04T10:00", None) }, now);
        let b = add(&mut d, Item { kind: Kind::Task, ..item("b", "2027-01-04T07:00", Some("FREQ=DAILY")) }, now);
        set_done(&mut d, &a.id, true, None, now).unwrap();
        set_done(&mut d, &b.id, true, Some("2027-01-05T07:00"), now).unwrap();
        let got: Vec<String> = due(&d, now, dt("2027-01-06T12:00")).iter().map(|(_, f)| f.occ.clone()).collect();
        assert_eq!(got, ["2027-01-06T07:00"]);
        delete(&mut d, &b.id, None, None, now).unwrap();
        assert!(due(&d, now, dt("2027-01-06T12:00")).is_empty());
    }

    #[test]
    fn every_four_days_after_done() {
        let mut d = Data::default();
        let it = add(&mut d, Item { kind: Kind::Task, after_done: Some(4), ..item("water the flowers", "2027-01-08", None) }, dt("2027-01-01T08:00"));
        let after = set_done(&mut d, &it.id, true, None, dt("2027-01-10T19:30")).unwrap();
        assert_eq!(after.start.as_deref(), Some("2027-01-14"));
        assert!(!after.done);
    }

    #[test]
    fn one_repeat_and_the_ones_after() {
        let mut d = Data::default();
        let now = dt("2027-01-01T08:00");
        let s = add(&mut d, Item { end: Some("2027-01-01T08:00".into()), ..item("standup", "2027-01-01T07:00", Some("FREQ=DAILY;COUNT=10")) }, now);
        // this one alone moves to 09:00
        let one = update(&mut d, &s.id, &json!({"start": "2027-01-03T09:00", "end": "2027-01-03T10:00"}), Some("this"), Some("2027-01-03T07:00"), now).unwrap();
        assert_eq!((one.start.as_deref(), one.parent.as_deref(), one.rrule.as_deref()), (Some("2027-01-03T09:00"), Some(s.id.as_str()), None));
        let starts: Vec<String> = d.items.iter().flat_map(|i| i.occs(dt("2027-01-01T00:00"), dt("2027-01-04T23:00"), 100)).map(|o| o.start).collect();
        assert_eq!(starts, ["2027-01-01T07:00", "2027-01-02T07:00", "2027-01-04T07:00", "2027-01-03T09:00"]);
        // from the 6th on, half an hour later: the old series ends on the 5th
        let next = update(&mut d, &s.id, &json!({"start": "2027-01-06T07:30", "title": "standup (new)"}), Some("following"), Some("2027-01-06T07:00"), now).unwrap();
        assert_eq!(next.start.as_deref(), Some("2027-01-06T07:30"));
        assert_eq!(next.end.as_deref(), Some("2027-01-06T08:30"));
        assert_eq!(next.rrule.as_deref(), Some("FREQ=DAILY;COUNT=5"));
        let old = d.items.iter().find(|i| i.id == s.id).unwrap();
        assert_eq!(old.rrule.as_deref(), Some("FREQ=DAILY;COUNT=5"));
        assert_eq!(old.title, "standup");
        // all of them: moved by as much as the one given
        update(&mut d, &s.id, &json!({"start": "2027-01-02T06:00"}), Some("all"), Some("2027-01-02T07:00"), now).unwrap();
        let old = d.items.iter().find(|i| i.id == s.id).unwrap();
        assert_eq!((old.start.as_deref(), old.end.as_deref()), (Some("2027-01-01T06:00"), Some("2027-01-01T07:00")));
    }

    #[test]
    fn deleting_repeats() {
        let mut d = Data::default();
        let now = dt("2027-01-01T08:00");
        let s = add(&mut d, item("x", "2027-01-01T07:00", Some("FREQ=DAILY")), now);
        delete(&mut d, &s.id, Some("this"), Some("2027-01-02T07:00"), now).unwrap();
        delete(&mut d, &s.id, Some("following"), Some("2027-01-04T07:00"), now).unwrap();
        let starts: Vec<String> = d.items[0].occs(dt("2027-01-01T00:00"), dt("2027-02-01T00:00"), 100).into_iter().map(|o| o.start).collect();
        assert_eq!(starts, ["2027-01-01T07:00", "2027-01-03T07:00"]);
        delete(&mut d, &s.id, None, None, now).unwrap();
        assert!(d.items[0].deleted.is_some());
    }

    #[test]
    fn birthdays_and_whole_days_remind_in_the_morning() {
        let mut d = Data::default();
        let now = dt("2027-03-01T08:00");
        add(&mut d, Item { kind: Kind::Birthday, birth_year: Some(1996), ..item("Sasha", "1996-03-14", Some("FREQ=YEARLY")) }, now);
        let got: Vec<String> = due(&d, now, dt("2027-03-20T00:00")).iter().map(|(t, _)| fmt(*t)).collect();
        assert_eq!(got, ["2027-03-13T09:00", "2027-03-14T09:00"]);
    }

    #[test]
    fn old_files_read_with_defaults() {
        let d: Data = serde_json::from_str(r#"{"items":[{"id":"a","title":"x","start":"2027-01-01"}]}"#).unwrap();
        assert_eq!(d.items[0].kind, Kind::Event);
        assert_eq!(d.settings.remind, vec![15]);
        assert!(d.items[0].whole_day());
        assert_eq!((d.settings.quick_key.as_str(), d.settings.work_from.as_str()), ("Ctrl+Alt+KeyN", "09:00"));
    }

    #[test]
    fn free_time_between_what_is_planned() {
        let mut d = Data::default();
        let now = dt("2026-12-17T08:00");
        add(&mut d, Item { end: Some("2026-12-17T11:00".into()), ..item("meeting", "2026-12-17T10:00", None) }, now);
        add(&mut d, Item { kind: Kind::Task, estimate: Some(30), ..item("call", "2026-12-17T13:00", None) }, now);
        add(&mut d, item("holiday", "2026-12-17", None), now);
        let done = add(&mut d, Item { kind: Kind::Task, estimate: Some(60), ..item("done", "2026-12-17T15:00", None) }, now);
        set_done(&mut d, &done.id, true, None, now).unwrap();
        let g = free(&d, 60, dt("2026-12-17T00:00"), dt("2026-12-17T23:59"), now, 20);
        let spans: Vec<(&str, &str)> = g.iter().map(|g| (&g.start[11..], &g.end[11..])).collect();
        assert_eq!(spans, vec![("09:00", "10:00"), ("11:00", "13:00"), ("13:30", "22:00")]);
        // later in the day: from the next whole five minutes, and on into the next day
        let g = free(&d, 90, dt("2026-12-17T00:00"), dt("2026-12-18T23:59"), dt("2026-12-17T11:02"), 20);
        let spans: Vec<(&str, &str)> = g.iter().map(|g| (g.start.as_str(), g.end.as_str())).collect();
        assert_eq!(spans, vec![("2026-12-17T11:05", "2026-12-17T13:00"), ("2026-12-17T13:30", "2026-12-17T22:00"), ("2026-12-18T09:00", "2026-12-18T22:00")]);
    }
}
