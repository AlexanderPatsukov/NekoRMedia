//! .ics files (RFC 5545): the Calendar written out for Outlook and Google Calendar, files read in, and subscriptions
//! (a calendar read from an address every few hours). Written here rather than taken from a library, as the repeats
//! are: the Calendar needs a small part of the format, and its own fields must come back as they went out.
//!
//! Times are written as wall-clock ("floating") times, which Outlook and Google read in the calendar's own zone. Times
//! read with a zone (TZID with the file's VTIMEZONE, or a trailing Z) become this computer's local time.

use super::{fmt, is_day, local_now, parse_time, recur, store, Attach, Cal, Check, Data, Item, Kind};
use chrono::{Duration, NaiveDate, NaiveDateTime, TimeZone};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::Mutex;
use tauri::AppHandle;

type Result<T> = std::result::Result<T, String>;

/// A UID for a record made here.
fn own_uid(id: &str) -> String {
    format!("{id}@nekormedia")
}

// ------------------------------------------------------------ writing

fn esc(s: &str) -> String {
    let mut o = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '\\' => o.push_str("\\\\"),
            ';' => o.push_str("\\;"),
            ',' => o.push_str("\\,"),
            '\n' => o.push_str("\\n"),
            '\r' => {}
            c => o.push(c),
        }
    }
    o
}

/// One content line, folded at 75 octets (never inside a character) and ended with CRLF.
fn line(out: &mut String, l: &str) {
    let mut n = 0;
    for c in l.chars() {
        let w = c.len_utf8();
        if n + w > 75 {
            out.push_str("\r\n ");
            n = 1;
        }
        out.push(c);
        n += w;
    }
    out.push_str("\r\n");
}

fn day_value(d: NaiveDate) -> String {
    d.format("%Y%m%d").to_string()
}
fn time_value(t: NaiveDateTime) -> String {
    t.format("%Y%m%dT%H%M%S").to_string()
}

/// "DTSTART;VALUE=DATE:20261217" for a day, "DTSTART:20261217T190000" for a time; `plus_day` moves a day one on
/// (the end of a whole-day event is the day after it in the file).
fn time_line(out: &mut String, name: &str, s: &str, plus_day: bool) {
    let Some(t) = parse_time(s) else { return };
    if is_day(s) {
        let d = if plus_day { t.date() + Duration::days(1) } else { t.date() };
        line(out, &format!("{name};VALUE=DATE:{}", day_value(d)));
    } else {
        line(out, &format!("{name}:{}", time_value(t)));
    }
}

fn utc_value(local: NaiveDateTime) -> String {
    let utc = chrono::Local.from_local_datetime(&local).earliest().map(|t| t.naive_utc()).unwrap_or(local);
    format!("{}Z", time_value(utc))
}

/// A reminder `m` minutes before the start (negative: after it) as a TRIGGER.
fn trigger(m: i32) -> String {
    if m >= 0 {
        format!("-PT{m}M")
    } else {
        format!("PT{}M", -m)
    }
}

/// The record's repeat as the file needs it: a whole day's UNTIL is a date.
fn rrule_out(it: &Item) -> Option<String> {
    let r = it.rrule.as_deref()?;
    match recur::Rule::parse(r) {
        Ok(mut rule) => {
            if let (Some(u), true) = (rule.until, it.whole_day()) {
                rule.until = None;
                Some(format!("{};UNTIL={}", rule.to_rrule(), day_value(u.date())))
            } else {
                Some(rule.to_rrule())
            }
        }
        Err(_) => Some(r.trim_start_matches("RRULE:").to_string()),
    }
}

/// The UID a record goes out with; a repeat changed on its own goes with its series'.
fn uid_out(data: &Data, it: &Item) -> String {
    let base = it.parent.as_deref().and_then(|p| data.items.iter().find(|x| x.id == p)).unwrap_or(it);
    base.uid.clone().unwrap_or_else(|| own_uid(&base.id))
}

fn item_out(out: &mut String, data: &Data, it: &Item, stamp: &str) {
    let comp = if it.is_task() { "VTODO" } else { "VEVENT" };
    line(out, &format!("BEGIN:{comp}"));
    line(out, &format!("UID:{}", esc(&uid_out(data, it))));
    line(out, &format!("DTSTAMP:{stamp}"));
    line(out, &format!("SUMMARY:{}", esc(&it.title)));
    if let Some(s) = &it.start {
        time_line(out, "DTSTART", s, false);
    }
    if let Some(e) = &it.end {
        if it.is_task() {
            time_line(out, "DUE", e, false);
        } else {
            time_line(out, "DTEND", e, true);
        }
    }
    if let Some(r) = rrule_out(it) {
        line(out, &format!("RRULE:{r}"));
    }
    for x in &it.exdates {
        time_line(out, "EXDATE", x, false);
    }
    if let Some(r) = &it.recurrence_id {
        time_line(out, "RECURRENCE-ID", r, false);
    }
    if !it.note.is_empty() {
        line(out, &format!("DESCRIPTION:{}", esc(&it.note)));
    }
    if !it.tags.is_empty() {
        line(out, &format!("CATEGORIES:{}", it.tags.iter().map(|t| esc(t)).collect::<Vec<_>>().join(",")));
    }
    match it.priority {
        2 => line(out, "PRIORITY:1"),
        1 => line(out, "PRIORITY:5"),
        _ => {}
    }
    if it.is_task() {
        if it.done {
            line(out, "STATUS:COMPLETED");
            if let Some(t) = it.done_at.as_deref().and_then(parse_time) {
                line(out, &format!("COMPLETED:{}", utc_value(t)));
                line(out, &format!("X-NEKO-DONEAT:{}", time_value(t)));
            }
        } else {
            line(out, "STATUS:NEEDS-ACTION");
        }
        if !it.done_occ.is_empty() {
            line(out, &format!("X-NEKO-DONE:{}", it.done_occ.join(",")));
        }
    }
    if it.kind == Kind::Birthday {
        line(out, "X-NEKO-KIND:BIRTHDAY");
    }
    if let Some(y) = it.birth_year {
        line(out, &format!("X-NEKO-BIRTHYEAR:{y}"));
    }
    if let Some(n) = it.after_done {
        line(out, &format!("X-NEKO-AFTERDONE:{n}"));
    }
    if let Some(n) = it.estimate {
        line(out, &format!("X-NEKO-ESTIMATE:{n}"));
    }
    if it.wake {
        line(out, "X-NEKO-WAKE:1");
    }
    if it.nag {
        line(out, "X-NEKO-NAG:1");
    }
    for c in &it.checklist {
        line(out, &format!("X-NEKO-CHECK{}:{}", if c.done { ";X-DONE=TRUE" } else { "" }, esc(&c.text)));
    }
    for a in &it.attachments {
        line(out, &format!("X-NEKO-ATTACH:{};{};{}", esc(&a.kind), esc(&a.title), esc(&a.target)));
    }
    // without reminders of its own the defaults are written, marked so they come back as the defaults
    if it.reminders.is_none() {
        line(out, "X-NEKO-REMINDERS:DEFAULT");
    }
    if it.start.is_some() {
        for m in it.reminder_offsets(&data.settings) {
            line(out, "BEGIN:VALARM");
            line(out, "ACTION:DISPLAY");
            line(out, &format!("DESCRIPTION:{}", esc(&it.title)));
            line(out, &format!("TRIGGER:{}", trigger(m)));
            line(out, "END:VALARM");
        }
    }
    line(out, &format!("END:{comp}"));
}

/// An .ics file with these records; `name`: the calendar's name, when it is one calendar.
pub fn export(data: &Data, items: &[&Item], name: Option<&str>) -> String {
    let stamp = format!("{}Z", time_value(chrono::Utc::now().naive_utc()));
    let mut out = String::new();
    line(&mut out, "BEGIN:VCALENDAR");
    line(&mut out, "VERSION:2.0");
    line(&mut out, "PRODID:-//NekoRMedia//Calendar//EN");
    line(&mut out, "CALSCALE:GREGORIAN");
    line(&mut out, "METHOD:PUBLISH");
    if let Some(n) = name.filter(|n| !n.is_empty()) {
        line(&mut out, &format!("X-WR-CALNAME:{}", esc(n)));
    }
    for it in items {
        item_out(&mut out, data, it, &stamp);
    }
    line(&mut out, "END:VCALENDAR");
    out
}

// ------------------------------------------------------------ reading

#[derive(Debug, Default)]
struct Prop {
    name: String,
    params: Vec<(String, String)>,
    value: String,
}
impl Prop {
    fn param(&self, k: &str) -> Option<&str> {
        self.params.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str())
    }
}

#[derive(Debug, Default)]
struct Comp {
    name: String,
    props: Vec<Prop>,
    subs: Vec<Comp>,
}
impl Comp {
    fn get(&self, n: &str) -> Option<&Prop> {
        self.props.iter().find(|p| p.name == n)
    }
    fn all<'a>(&'a self, n: &'a str) -> impl Iterator<Item = &'a Prop> + 'a {
        self.props.iter().filter(move |p| p.name == n)
    }
    fn text(&self, n: &str) -> Option<String> {
        self.get(n).map(|p| unesc(&p.value))
    }
}

fn unesc(s: &str) -> String {
    let mut o = String::with_capacity(s.len());
    let mut it = s.chars();
    while let Some(c) = it.next() {
        if c == '\\' {
            match it.next() {
                Some('n') | Some('N') => o.push('\n'),
                Some(x) => o.push(x),
                None => {}
            }
        } else {
            o.push(c);
        }
    }
    o
}

/// A value cut at `sep` where it is not escaped, each part unescaped.
fn split_unesc(s: &str, sep: char) -> Vec<String> {
    let mut parts = vec![];
    let mut cur = String::new();
    let mut back = false;
    for c in s.chars() {
        if back {
            cur.push('\\');
            cur.push(c);
            back = false;
        } else if c == '\\' {
            back = true;
        } else if c == sep {
            parts.push(unesc(&std::mem::take(&mut cur)));
        } else {
            cur.push(c);
        }
    }
    parts.push(unesc(&cur));
    parts
}

/// Lines put back together where they were folded.
fn unfold(text: &str) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    for l in text.trim_start_matches('\u{feff}').split('\n') {
        let l = l.strip_suffix('\r').unwrap_or(l);
        if let (Some(rest), Some(last)) = (l.strip_prefix([' ', '\t']), out.last_mut()) {
            last.push_str(rest);
        } else if !l.is_empty() {
            out.push(l.to_string());
        }
    }
    out
}

fn parse_line(l: &str) -> Option<Prop> {
    let mut quoted = false;
    let mut colon = None;
    for (i, c) in l.char_indices() {
        match c {
            '"' => quoted = !quoted,
            ':' if !quoted => {
                colon = Some(i);
                break;
            }
            _ => {}
        }
    }
    let colon = colon?;
    let (head, value) = (&l[..colon], &l[colon + 1..]);
    let mut parts = vec![];
    let mut cur = String::new();
    quoted = false;
    for c in head.chars() {
        match c {
            '"' => {
                quoted = !quoted;
                cur.push(c);
            }
            ';' if !quoted => parts.push(std::mem::take(&mut cur)),
            c => cur.push(c),
        }
    }
    parts.push(cur);
    let name = parts.first()?.trim().to_ascii_uppercase();
    let params = parts[1..]
        .iter()
        .filter_map(|p| {
            let (k, v) = p.split_once('=')?;
            Some((k.trim().to_ascii_uppercase(), v.trim().trim_matches('"').to_string()))
        })
        .collect();
    Some(Prop { name, params, value: value.to_string() })
}

/// The file's components; the top one holds every VCALENDAR found.
fn read(text: &str) -> Result<Comp> {
    let mut stack = vec![Comp { name: "ROOT".into(), ..Default::default() }];
    for l in unfold(text) {
        let Some(p) = parse_line(&l) else { continue };
        match p.name.as_str() {
            "BEGIN" => stack.push(Comp { name: p.value.trim().to_ascii_uppercase(), ..Default::default() }),
            "END" => {
                if stack.len() > 1 {
                    let c = stack.pop().unwrap();
                    stack.last_mut().unwrap().subs.push(c);
                }
            }
            _ => stack.last_mut().unwrap().props.push(p),
        }
    }
    // a file cut short: what was opened is closed
    while stack.len() > 1 {
        let c = stack.pop().unwrap();
        stack.last_mut().unwrap().subs.push(c);
    }
    let root = stack.pop().unwrap();
    if !root.subs.iter().any(|c| c.name == "VCALENDAR") {
        return Err("not an .ics file".into());
    }
    Ok(root)
}

// ------------------------------------------------------------ zones

/// One STANDARD or DAYLIGHT part of a VTIMEZONE: from its start (and its repeats) the clock is `to` seconds off UTC.
struct Obs {
    start: NaiveDateTime,
    from: i64,
    to: i64,
    rule: Option<recur::Rule>,
    dates: Vec<NaiveDateTime>,
}

/// "+0200", "-0500", "+053000" in seconds.
fn offset(s: &str) -> Option<i64> {
    let s = s.trim();
    let (sign, d) = match s.as_bytes().first()? {
        b'+' => (1, &s[1..]),
        b'-' => (-1, &s[1..]),
        _ => (1, s),
    };
    if d.len() < 4 || !d.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let h: i64 = d[0..2].parse().ok()?;
    let m: i64 = d[2..4].parse().ok()?;
    let sec: i64 = if d.len() >= 6 { d[4..6].parse().ok()? } else { 0 };
    Some(sign * (h * 3600 + m * 60 + sec))
}

fn naive(v: &str) -> Option<NaiveDateTime> {
    let v = v.trim().trim_end_matches('Z');
    NaiveDateTime::parse_from_str(v, "%Y%m%dT%H%M%S").or_else(|_| NaiveDateTime::parse_from_str(v, "%Y%m%dT%H%M")).ok()
}

#[derive(Default)]
struct Zones(HashMap<String, Vec<Obs>>);

impl Zones {
    fn from(root: &Comp) -> Zones {
        let mut z = Zones::default();
        for cal in root.subs.iter().filter(|c| c.name == "VCALENDAR") {
            for tz in cal.subs.iter().filter(|c| c.name == "VTIMEZONE") {
                let Some(id) = tz.get("TZID").map(|p| p.value.trim().to_string()) else { continue };
                let obs = tz
                    .subs
                    .iter()
                    .filter(|c| c.name == "STANDARD" || c.name == "DAYLIGHT")
                    .filter_map(|c| {
                        Some(Obs {
                            start: naive(&c.get("DTSTART")?.value)?,
                            from: c.get("TZOFFSETFROM").and_then(|p| offset(&p.value)).unwrap_or(0),
                            to: offset(&c.get("TZOFFSETTO")?.value)?,
                            rule: c.get("RRULE").and_then(|p| recur::Rule::parse(&p.value).ok()),
                            dates: c.all("RDATE").flat_map(|p| p.value.split(',').filter_map(naive).collect::<Vec<_>>()).collect(),
                        })
                    })
                    .collect::<Vec<_>>();
                if !obs.is_empty() {
                    z.0.insert(id, obs);
                }
            }
        }
        z
    }

    /// How far the zone's clock is off UTC at its wall-clock time `t`.
    fn offset_at(&self, tzid: &str, t: NaiveDateTime) -> Option<i64> {
        let obs = self.0.get(tzid)?;
        let mut best: Option<(NaiveDateTime, i64)> = None;
        for o in obs {
            let mut last = (o.start <= t).then_some(o.start);
            if let (Some(r), true) = (&o.rule, o.start <= t) {
                let from = (t - Duration::days(400)).max(o.start);
                if let Some(x) = recur::expand(o.start, r, from, t, &[], 1000).last() {
                    last = Some(*x);
                }
            }
            if let Some(d) = o.dates.iter().filter(|d| **d <= t).max() {
                last = last.max(Some(*d));
            }
            if let Some(l) = last {
                if best.is_none_or(|(b, _)| l > b) {
                    best = Some((l, o.to));
                }
            }
        }
        // before every part: the clock as the first part found it
        best.map(|(_, off)| off).or_else(|| obs.iter().min_by_key(|o| o.start).map(|o| o.from))
    }
}

/// A day or a time read from a property.
#[derive(Clone, Copy, Debug, PartialEq)]
enum When {
    Day(NaiveDate),
    At(NaiveDateTime),
}
impl When {
    fn stored(self) -> String {
        match self {
            When::Day(d) => d.format("%Y-%m-%d").to_string(),
            When::At(t) => fmt(t),
        }
    }
    fn time(self) -> NaiveDateTime {
        match self {
            When::Day(d) => d.and_hms_opt(0, 0, 0).unwrap(),
            When::At(t) => t,
        }
    }
    /// As the record's start is kept: a date when the start is a date.
    fn like(self, start: Option<When>) -> String {
        match (self, start) {
            (When::At(t), Some(When::Day(_))) => When::Day(t.date()).stored(),
            _ => self.stored(),
        }
    }
}

struct Reader<'a> {
    zones: Zones,
    to_local: &'a dyn Fn(NaiveDateTime) -> NaiveDateTime,
}

impl Reader<'_> {
    fn value(&self, v: &str, p: &Prop) -> Option<When> {
        let v = v.trim();
        if p.param("VALUE").is_some_and(|x| x.eq_ignore_ascii_case("DATE")) || (v.len() == 8 && !v.contains('T')) {
            return NaiveDate::parse_from_str(v, "%Y%m%d").ok().map(When::Day);
        }
        let t = naive(v)?;
        if v.ends_with('Z') {
            return Some(When::At((self.to_local)(t)));
        }
        let Some(tz) = p.param("TZID") else { return Some(When::At(t)) };
        let tz = tz.trim_start_matches('/');
        if ["UTC", "Etc/UTC", "GMT", "Etc/GMT", "Z"].iter().any(|u| u.eq_ignore_ascii_case(tz)) {
            return Some(When::At((self.to_local)(t)));
        }
        // a zone the file does not describe is read as wall-clock time
        Some(When::At(match self.zones.offset_at(tz, t) {
            Some(off) => (self.to_local)(t - Duration::seconds(off)),
            None => t,
        }))
    }
    fn when(&self, p: Option<&Prop>) -> Option<When> {
        let p = p?;
        self.value(&p.value, p)
    }
    fn whens(&self, p: &Prop) -> Vec<When> {
        p.value.split(',').filter_map(|v| self.value(v, p)).collect()
    }
}

/// "-PT15M", "P1D", "-P1DT2H", "PT0S", "P2W" in seconds.
fn duration(s: &str) -> Option<i64> {
    let s = s.trim();
    let (sign, s) = match s.as_bytes().first()? {
        b'-' => (-1, &s[1..]),
        b'+' => (1, &s[1..]),
        _ => (1, s),
    };
    let s = s.strip_prefix('P')?;
    let mut total = 0i64;
    let mut num = String::new();
    let mut any = false;
    for c in s.chars() {
        match c {
            'T' => {}
            '0'..='9' => num.push(c),
            u => {
                let n: i64 = num.parse().ok()?;
                num.clear();
                any = true;
                total += n * match u {
                    'W' => 7 * 86400,
                    'D' => 86400,
                    'H' => 3600,
                    'M' => 60,
                    'S' => 1,
                    _ => return None,
                };
            }
        }
    }
    (any && num.is_empty()).then_some(sign * total)
}

fn short_hash(s: &str) -> String {
    // FNV-1a: a UID for a record that came without one, the same each time the same file is read
    let mut h: u64 = 0xcbf29ce484222325;
    for b in s.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{h:016x}")
}

/// One record read from a file, with the UID (and repeat) it belongs to.
struct Got {
    item: Item,
    uid: String,
    rid: Option<String>,
}

fn got(c: &Comp, r: &Reader) -> Option<Got> {
    let task = c.name == "VTODO";
    let title = c.text("SUMMARY").unwrap_or_default();
    let mut start = r.when(c.get("DTSTART"));
    let mut end_s = None;
    if task {
        let due = r.when(c.get("DUE"));
        match (start, due) {
            (None, Some(d)) => start = Some(d),
            (Some(_), Some(d)) => end_s = Some(d.stored()),
            _ => {}
        }
    } else if let Some(e) = r.when(c.get("DTEND")) {
        end_s = match (start, e) {
            // the file's end of a whole day is the day after it
            (Some(When::Day(s)), When::Day(d)) => (d - Duration::days(1) > s).then(|| When::Day(d - Duration::days(1)).stored()),
            (_, e) => Some(e.stored()),
        };
    } else if let (Some(s), Some(d)) = (start, c.get("DURATION").and_then(|p| duration(&p.value))) {
        end_s = match s {
            When::Day(day) => (d >= 86400).then(|| When::Day(day + Duration::days(d / 86400 - 1)).stored()),
            When::At(t) => Some(fmt(t + Duration::seconds(d))),
        };
    }
    let uid = c.get("UID").map(|p| unesc(p.value.trim())).filter(|u| !u.is_empty()).unwrap_or_else(|| {
        format!("{}@import", short_hash(&format!("{}|{}|{}", title, c.get("DTSTART").map(|p| p.value.as_str()).unwrap_or(""), c.get("DTEND").map(|p| p.value.as_str()).unwrap_or(""))))
    });
    let rid = r.when(c.get("RECURRENCE-ID")).map(|w| w.like(start));
    let kind = if task {
        Kind::Task
    } else if c.get("X-NEKO-KIND").is_some_and(|p| p.value.trim().eq_ignore_ascii_case("BIRTHDAY")) {
        Kind::Birthday
    } else {
        Kind::Event
    };
    let rrule = c.get("RRULE").and_then(|p| recur::Rule::parse(&p.value).ok()).map(|r| r.to_rrule());
    let exdates = c.all("EXDATE").flat_map(|p| r.whens(p)).map(|w| w.like(start)).collect();
    let tags = c.all("CATEGORIES").flat_map(|p| split_unesc(&p.value, ',')).map(|t| t.trim().to_string()).filter(|t| !t.is_empty()).collect();
    let priority = match c.get("PRIORITY").and_then(|p| p.value.trim().parse::<u8>().ok()) {
        Some(1..=4) => 2,
        Some(5) => 1,
        _ => 0,
    };
    let done = task && (c.get("STATUS").is_some_and(|p| p.value.trim().eq_ignore_ascii_case("COMPLETED")) || c.get("COMPLETED").is_some());
    let done_at = if !done {
        None
    } else if let Some(t) = c.get("X-NEKO-DONEAT").and_then(|p| naive(&p.value)) {
        Some(fmt(t))
    } else {
        r.when(c.get("COMPLETED")).map(|w| fmt(w.time()))
    };
    let num = |n: &str| c.get(n).and_then(|p| p.value.trim().parse::<i64>().ok());
    let start_t = start.map(|s| s.time());
    let reminders = if c.get("X-NEKO-REMINDERS").is_some_and(|p| p.value.trim().eq_ignore_ascii_case("DEFAULT")) {
        None
    } else {
        let mut v: Vec<i32> = vec![];
        for a in c.subs.iter().filter(|s| s.name == "VALARM") {
            let Some(t) = a.get("TRIGGER") else { continue };
            let m = if t.param("VALUE").is_some_and(|x| x.eq_ignore_ascii_case("DATE-TIME")) || naive(&t.value).is_some() {
                match (r.value(&t.value, t), start_t) {
                    (Some(w), Some(s)) => (s - w.time()).num_minutes(),
                    _ => continue,
                }
            } else {
                let Some(d) = duration(&t.value) else { continue };
                -d / 60
            };
            let m = m.clamp(-100_000, 100_000) as i32;
            if !v.contains(&m) {
                v.push(m);
            }
        }
        // a record that came without reminders rings for nothing (a holiday calendar would ring all year)
        Some(v)
    };
    let item = Item {
        kind,
        title,
        note: c.text("DESCRIPTION").unwrap_or_default(),
        start: start.map(When::stored),
        end: end_s,
        rrule,
        after_done: num("X-NEKO-AFTERDONE").map(|n| n.clamp(1, 3650) as u32),
        exdates,
        reminders,
        tags,
        priority,
        estimate: num("X-NEKO-ESTIMATE").map(|n| n.clamp(0, 100_000) as u32),
        done,
        done_at,
        done_occ: c.get("X-NEKO-DONE").map(|p| p.value.split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect()).unwrap_or_default(),
        checklist: c.all("X-NEKO-CHECK").map(|p| Check { text: unesc(&p.value), done: p.param("X-DONE").is_some_and(|x| x.eq_ignore_ascii_case("TRUE")) }).collect(),
        wake: num("X-NEKO-WAKE") == Some(1),
        nag: num("X-NEKO-NAG") == Some(1),
        birth_year: num("X-NEKO-BIRTHYEAR").map(|n| n as i32),
        attachments: c
            .all("X-NEKO-ATTACH")
            .filter_map(|p| {
                let v = split_unesc(&p.value, ';');
                (v.len() == 3).then(|| Attach { kind: v[0].clone(), title: v[1].clone(), target: v[2].clone() })
            })
            .collect(),
        ..Default::default()
    };
    Some(Got { item, uid, rid })
}

/// The records of a file, series before the repeats changed on their own.
fn gots(root: &Comp, to_local: &dyn Fn(NaiveDateTime) -> NaiveDateTime) -> Vec<Got> {
    let r = Reader { zones: Zones::from(root), to_local };
    let mut v: Vec<Got> = root.subs.iter().filter(|c| c.name == "VCALENDAR").flat_map(|cal| cal.subs.iter().filter(|c| c.name == "VEVENT" || c.name == "VTODO")).filter_map(|c| got(c, &r)).collect();
    v.sort_by_key(|g| g.rid.is_some());
    v
}

// ------------------------------------------------------------ into the data

#[derive(Serialize, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    pub added: usize,
    pub updated: usize,
    pub same: usize,
    pub removed: usize,
}

/// A file's records put into calendar `cal`: a record already here (by its UID) is changed rather than added again.
/// `sync` (a subscription): the calendar becomes exactly the file, the reminders set here kept.
pub fn apply(data: &mut Data, cal: &str, text: &str, sync: bool, to_local: &dyn Fn(NaiveDateTime) -> NaiveDateTime, now: NaiveDateTime) -> Result<Outcome> {
    let root = read(text)?;
    let stamp = fmt(now);
    let subs: Vec<String> = data.calendars.iter().filter(|c| c.url.is_some()).map(|c| c.id.clone()).collect();
    let mut out = Outcome::default();
    let mut touched: Vec<String> = vec![];
    // where each UID's series is
    let mut series: HashMap<String, String> = HashMap::new();
    for g in gots(&root, to_local) {
        let parent = match &g.rid {
            Some(_) => series.get(&g.uid).cloned().or_else(|| {
                data.items.iter().find(|x| x.parent.is_none() && x.calendar == cal && matches(x, &g.uid)).map(|x| x.id.clone())
            }),
            None => None,
        };
        // a repeat whose series is not here is a record of its own
        let rid = parent.as_ref().and(g.rid.clone());
        let found = data.items.iter().position(|x| {
            let mine = if sync { x.calendar == cal } else { x.calendar == cal || !subs.contains(&x.calendar) };
            mine && match (&parent, &rid) {
                (Some(p), Some(r)) => x.parent.as_deref() == Some(p) && x.recurrence_id.as_deref() == Some(r),
                _ => x.parent.is_none() && matches(x, &g.uid),
            }
        });
        let mut it = g.item;
        it.calendar = cal.to_string();
        it.parent = parent.clone();
        it.recurrence_id = rid.clone();
        if rid.is_some() {
            it.rrule = None;
            it.exdates.clear();
        }
        let id = match found {
            Some(i) => {
                let old = &data.items[i];
                it.id = old.id.clone();
                // a repeat changed on its own is found through its series, not a UID of its own
                it.uid = if rid.is_some() || g.uid == own_uid(&old.id) { old.uid.clone() } else { Some(g.uid.clone()) };
                it.created = old.created.clone();
                it.spent = old.spent;
                it.carried_from = old.carried_from.clone();
                if sync {
                    it.reminders = old.reminders.clone();
                }
                it.updated = old.updated.clone();
                if it == *old {
                    out.same += 1;
                } else {
                    it.updated = stamp.clone();
                    out.updated += 1;
                    data.items[i] = it;
                }
                data.items[i].id.clone()
            }
            None => {
                it.id = super::new_id();
                it.uid = rid.is_none().then(|| g.uid.clone());
                it.created = stamp.clone();
                it.updated = stamp.clone();
                out.added += 1;
                let id = it.id.clone();
                data.items.push(it);
                id
            }
        };
        if let (Some(p), Some(r)) = (&parent, &rid) {
            if let Some(m) = data.items.iter_mut().find(|x| x.id == *p) {
                if !m.exdates.contains(r) {
                    m.exdates.push(r.clone());
                }
            }
        } else if rid.is_none() && g.rid.is_none() {
            series.insert(g.uid.clone(), id.clone());
        }
        touched.push(id);
    }
    if sync {
        let before = data.items.len();
        data.items.retain(|x| x.calendar != cal || touched.contains(&x.id));
        out.removed = before - data.items.len();
    }
    Ok(out)
}

/// Whether a record is the one a file's UID names (one made here goes out as "{id}@nekormedia").
fn matches(x: &Item, uid: &str) -> bool {
    x.uid.as_deref() == Some(uid) || own_uid(&x.id) == uid
}

fn local(utc: NaiveDateTime) -> NaiveDateTime {
    chrono::Local.from_utc_datetime(&utc).naive_local()
}

// ------------------------------------------------------------ subscriptions

/// A subscription's address as curl takes it: webcal:// is https://.
pub fn web_url(s: &str) -> Result<String> {
    let s = s.trim();
    let lower = s.to_ascii_lowercase();
    let s = if lower.starts_with("webcal://") {
        format!("https://{}", &s[9..])
    } else if lower.starts_with("webcals://") {
        format!("https://{}", &s[10..])
    } else {
        s.to_string()
    };
    let l = s.to_ascii_lowercase();
    if (l.starts_with("https://") || l.starts_with("http://")) && s.len() > 8 && !s.chars().any(|c| c.is_whitespace() || c.is_control()) {
        Ok(s)
    } else {
        Err("not a web address".into())
    }
}

/// The text at an address, through curl (as the rest of the app reads the web).
fn fetch(url: &str) -> Result<String> {
    use std::process::{Command, Stdio};
    let url = web_url(url)?;
    let mut c = Command::new(if cfg!(windows) { "curl.exe" } else { "curl" });
    crate::grab::quiet(&mut c);
    c.args(["-L", "--fail", "-sS", "-g", "--compressed", "--max-time", "60", "--max-filesize", "20971520", "--proto", "=http,https", "--proto-redir", "=http,https"]);
    c.args(["-H", "Accept: text/calendar, */*;q=0.5"]);
    c.arg("--url").arg(&url);
    let out = c.stdout(Stdio::piped()).stderr(Stdio::piped()).output().map_err(|e| format!("curl: {e}"))?;
    if !out.status.success() {
        let e = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if e.is_empty() { "the address did not answer".into() } else { e });
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

static BUSY: Mutex<Vec<String>> = Mutex::new(Vec::new());
/// When each subscription was last tried (a failed one is tried again after an hour, not every look)
static TRIED: Mutex<Option<HashMap<String, NaiveDateTime>>> = Mutex::new(None);

/// A subscription read again, off the calling thread; the page hears of it through `calendar-changed`.
pub fn refresh(app: &AppHandle, id: String) {
    {
        let mut b = BUSY.lock().unwrap_or_else(|e| e.into_inner());
        if b.contains(&id) {
            return;
        }
        b.push(id.clone());
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let now = local_now();
        TRIED.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(HashMap::new).insert(id.clone(), now);
        let url = store::with(|d| d.calendars.iter().find(|c| c.id == id).and_then(|c| c.url.clone()).ok_or_else(|| "no such subscription".to_string()));
        let r = url.and_then(|u| fetch(&u)).and_then(|text| store::with(|d| apply(d, &id, &text, true, &local, local_now())));
        let _ = store::with(|d| {
            if let Some(c) = d.calendars.iter_mut().find(|c| c.id == id) {
                match &r {
                    Ok(_) => {
                        c.fetched = Some(fmt(local_now()));
                        c.error = None;
                    }
                    Err(e) => c.error = Some(e.chars().take(300).collect()),
                }
            }
            Ok(())
        });
        if let Err(e) = &r {
            crate::elog!("calendar: subscription {id}: {e}");
        }
        super::changed(&app);
        BUSY.lock().unwrap_or_else(|e| e.into_inner()).retain(|x| *x != id);
    });
}

/// Whether a subscription is due a read: never read, or read `every` hours ago (a failure: an hour after it).
fn due(c: &Cal, tried: Option<NaiveDateTime>, now: NaiveDateTime) -> bool {
    if c.url.is_none() {
        return false;
    }
    if tried.is_some_and(|t| now - t < Duration::hours(1)) {
        return false;
    }
    match c.fetched.as_deref().and_then(parse_time) {
        Some(f) => now - f >= Duration::hours(c.every.clamp(1, 24) as i64),
        None => true,
    }
}

/// The thread that reads subscriptions when they are due (it looks every ten minutes).
pub fn start(app: AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(45));
        loop {
            let now = local_now();
            let tried = TRIED.lock().unwrap_or_else(|e| e.into_inner()).clone().unwrap_or_default();
            let ids: Vec<String> = store::with(|d| Ok(d.calendars.iter().filter(|c| due(c, tried.get(&c.id).copied(), now)).map(|c| c.id.clone()).collect())).unwrap_or_default();
            for id in ids {
                refresh(&app, id);
            }
            std::thread::sleep(std::time::Duration::from_secs(600));
        }
    });
}

// ------------------------------------------------------------ commands

/// Records written to an .ics file: those named, or one calendar's, or all. Returns how many.
#[tauri::command]
pub fn calendar_export(path: String, calendar: Option<String>, ids: Option<Vec<String>>) -> Result<usize> {
    let (text, n) = store::with(|d| {
        let items: Vec<&Item> = d
            .items
            .iter()
            .filter(|x| x.deleted.is_none())
            .filter(|x| match (&ids, &calendar) {
                // a series named takes the repeats changed on their own with it
                (Some(ids), _) => ids.contains(&x.id) || x.parent.as_ref().is_some_and(|p| ids.contains(p)),
                (None, Some(c)) => x.calendar == *c,
                (None, None) => true,
            })
            .collect();
        let name = calendar.as_deref().and_then(|c| d.calendars.iter().find(|x| x.id == c)).map(|c| c.name.as_str());
        Ok((export(d, &items, name), items.len()))
    })?;
    crate::browser::write_atomic(std::path::Path::new(&path), text.as_bytes()).map_err(|e| e.to_string())?;
    Ok(n)
}

/// An .ics file read into a calendar (Ctrl+Z takes it back).
#[tauri::command]
pub fn calendar_import(app: AppHandle, path: String, calendar: String) -> Result<Outcome> {
    let meta = std::fs::metadata(&path).map_err(|e| e.to_string())?;
    if meta.len() > 50 * 1024 * 1024 {
        return Err("too big".into());
    }
    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&bytes);
    let o = store::undoable(|d| {
        if !d.calendars.iter().any(|c| c.id == calendar) {
            return Err("no such calendar".into());
        }
        if super::is_sub(d, &calendar) {
            return Err("read-only".into());
        }
        apply(d, &calendar, &text, false, &local, local_now())
    })?;
    super::changed(&app);
    Ok(o)
}

/// A new subscription; it is read at once.
#[tauri::command]
pub fn calendar_subscribe(app: AppHandle, url: String, name: String, color: String, every: u32) -> Result<Cal> {
    let url = web_url(&url)?;
    let cal = Cal { id: super::new_id(), name, color, hidden: false, url: Some(url), every: every.clamp(1, 24), fetched: None, error: None };
    store::with(|d| {
        d.calendars.push(cal.clone());
        Ok(())
    })?;
    super::changed(&app);
    refresh(&app, cal.id.clone());
    Ok(cal)
}

/// A subscription read again now.
#[tauri::command]
pub fn calendar_sub_refresh(app: AppHandle, id: String) -> Result<()> {
    if !store::with(|d| Ok(super::is_sub(d, &id)))? {
        return Err("not a subscription".into());
    }
    refresh(&app, id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::calendar::{add, parse_time};

    fn dt(s: &str) -> NaiveDateTime {
        parse_time(s).unwrap()
    }
    /// Kyiv in winter for the tests: UTC+2, whatever this computer's zone
    fn kyiv(utc: NaiveDateTime) -> NaiveDateTime {
        utc + Duration::hours(2)
    }
    fn data() -> Data {
        Data::default()
    }
    /// What a record is, without what only this copy of it has
    fn core(x: &Item) -> Item {
        Item { id: String::new(), created: String::new(), updated: String::new(), uid: None, parent: None, calendar: String::new(), ..x.clone() }
    }

    #[test]
    fn folds_and_escapes() {
        let mut o = String::new();
        let long = format!("SUMMARY:{}", "я".repeat(60));
        line(&mut o, &long);
        for l in o.split("\r\n").filter(|l| !l.is_empty()) {
            assert!(l.len() <= 75, "{} octets", l.len());
        }
        assert_eq!(unfold(&o), vec![long]);
        assert_eq!(esc("a,b;c\\d\ne"), "a\\,b\\;c\\\\d\\ne");
        assert_eq!(unesc(&esc("a,b;c\\d\ne")), "a,b;c\\d\ne");
        assert_eq!(split_unesc("x\\,y,z", ','), vec!["x,y", "z"]);
        assert_eq!(duration("-PT15M"), Some(-900));
        assert_eq!(duration("-P1DT2H"), Some(-93600));
        assert_eq!(duration("P2W"), Some(1_209_600));
        assert_eq!(duration("PT"), None);
        assert_eq!(offset("+0200"), Some(7200));
        assert_eq!(offset("-053000"), Some(-19800));
    }

    #[test]
    fn writes_and_reads_back_without_doubles() {
        let now = dt("2026-12-17T10:00");
        let mut d = data();
        let ev = add(&mut d, Item { title: "Standup; daily, \"short\"".into(), note: "line one\nline two".into(), start: Some("2026-12-18T09:30".into()), end: Some("2026-12-18T09:45".into()), rrule: Some("FREQ=WEEKLY;BYDAY=MO,WE,FR;UNTIL=20270301T235959".into()), exdates: vec!["2026-12-23T09:30".into()], reminders: Some(vec![10, 0]), tags: vec!["work".into(), "a,b".into()], priority: 2, ..Default::default() }, now);
        add(&mut d, Item { title: "Trip".into(), start: Some("2026-12-24".into()), end: Some("2026-12-26".into()), ..Default::default() }, now);
        add(&mut d, Item { kind: Kind::Task, title: "Taxes".into(), start: Some("2026-12-20".into()), done: true, done_at: Some("2026-12-17T09:00".into()), checklist: vec![Check { text: "forms".into(), done: true }, Check { text: "send".into(), done: false }], estimate: Some(45), priority: 1, attachments: vec![Attach { kind: "link".into(), title: "Site; tax".into(), target: "https://example.org/a;b".into() }], ..Default::default() }, now);
        add(&mut d, Item { kind: Kind::Task, title: "Inbox thing".into(), ..Default::default() }, now);
        add(&mut d, Item { kind: Kind::Birthday, title: "Mom".into(), start: Some("2027-03-02".into()), rrule: Some("FREQ=YEARLY".into()), birth_year: Some(1970), ..Default::default() }, now);
        add(&mut d, Item { kind: Kind::Task, title: "Water plants".into(), start: Some("2026-12-19".into()), after_done: Some(3), wake: true, nag: true, reminders: Some(vec![-600]), ..Default::default() }, now);
        // one repeat changed on its own
        crate::calendar::update(&mut d, &ev.id, &serde_json::json!({"title": "Standup (late)", "start": "2026-12-21T10:00", "end": "2026-12-21T10:15"}), Some("this"), Some("2026-12-21T09:30"), now).unwrap();
        let all: Vec<&Item> = d.items.iter().collect();
        let text = export(&d, &all, Some("Mine"));
        assert!(text.contains("BEGIN:VTODO") && text.contains("BEGIN:VEVENT") && text.contains("RECURRENCE-ID:20261221T093000"));
        assert!(text.contains("DTEND;VALUE=DATE:20261227"), "a whole day's end is the day after: {text}");
        assert!(text.split("\r\n").all(|l| l.len() <= 75));

        // into another app: the same records
        let mut other = data();
        let o = apply(&mut other, "personal", &text, false, &kyiv, now).unwrap();
        assert_eq!(o, Outcome { added: 7, ..Default::default() });
        let key = |x: &Item| (x.title.clone(), x.start.clone());
        let mut a: Vec<Item> = d.items.iter().map(core).collect();
        let mut b: Vec<Item> = other.items.iter().map(core).collect();
        a.sort_by_key(key);
        b.sort_by_key(key);
        assert_eq!(a, b);
        let child = other.items.iter().find(|x| x.title == "Standup (late)").unwrap();
        let series = other.items.iter().find(|x| x.title.starts_with("Standup;")).unwrap();
        assert_eq!(child.parent.as_deref(), Some(series.id.as_str()));
        assert!(series.exdates.contains(&"2026-12-21T09:30".to_string()));

        // the same file again: nothing doubled, here or there
        let o = apply(&mut other, "personal", &text, false, &kyiv, now).unwrap();
        assert_eq!(o, Outcome { same: 7, ..Default::default() });
        assert_eq!(other.items.len(), 7);
        let o = apply(&mut d, "personal", &text, false, &kyiv, now).unwrap();
        assert_eq!((o.added, d.items.len()), (0, 7));
        // and a file from the other app comes back onto the first one's records
        let all: Vec<&Item> = other.items.iter().collect();
        let back = export(&other, &all, None);
        assert_eq!(apply(&mut d, "personal", &back, false, &kyiv, now).unwrap().added, 0);
        assert_eq!(d.items.len(), 7);
    }

    #[test]
    fn zones_become_local_time() {
        let text = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VTIMEZONE\r\nTZID:America/New_York\r\nBEGIN:DAYLIGHT\r\nTZOFFSETFROM:-0500\r\nTZOFFSETTO:-0400\r\nDTSTART:19700308T020000\r\nRRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU\r\nEND:DAYLIGHT\r\nBEGIN:STANDARD\r\nTZOFFSETFROM:-0400\r\nTZOFFSETTO:-0500\r\nDTSTART:19701101T020000\r\nRRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\n\
BEGIN:VEVENT\r\nUID:w@x\r\nSUMMARY:Winter call\r\nDTSTART;TZID=America/New_York:20270115T090000\r\nDTEND;TZID=America/New_York:20270115T100000\r\nEND:VEVENT\r\n\
BEGIN:VEVENT\r\nUID:s@x\r\nSUMMARY:Summer call\r\nDTSTART;TZID=\"America/New_York\":20270615T090000\r\nDURATION:PT30M\r\nBEGIN:VALARM\r\nTRIGGER:-PT1H\r\nEND:VALARM\r\nEND:VEVENT\r\n\
BEGIN:VEVENT\r\nUID:z@x\r\nSUMMARY:UTC one\r\nDTSTART:20270115T120000Z\r\nEND:VEVENT\r\n\
BEGIN:VEVENT\r\nSUMMARY:No uid, a holiday\r\nDTSTART;VALUE=DATE:20270101\r\nDTEND;VALUE=DATE:20270102\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
        let mut d = data();
        apply(&mut d, "personal", text, false, &kyiv, dt("2026-12-17T10:00")).unwrap();
        let get = |t: &str| d.items.iter().find(|x| x.title == t).unwrap().clone();
        // 9:00 in New York in winter is 14:00 UTC, 16:00 in Kyiv; in summer 13:00 UTC
        assert_eq!(get("Winter call").start.as_deref(), Some("2027-01-15T16:00"));
        assert_eq!(get("Winter call").end.as_deref(), Some("2027-01-15T17:00"));
        assert_eq!(get("Summer call").start.as_deref(), Some("2027-06-15T15:00"));
        assert_eq!(get("Summer call").end.as_deref(), Some("2027-06-15T15:30"));
        assert_eq!(get("Summer call").reminders, Some(vec![60]));
        assert_eq!(get("UTC one").start.as_deref(), Some("2027-01-15T14:00"));
        let h = get("No uid, a holiday");
        assert_eq!((h.start.as_deref(), h.end.as_deref(), h.reminders.clone()), (Some("2027-01-01"), None, Some(vec![])));
        // read again: the record without a UID is not doubled either
        apply(&mut d, "personal", text, false, &kyiv, dt("2026-12-17T10:00")).unwrap();
        assert_eq!(d.items.len(), 4);
    }

    #[test]
    fn a_subscription_follows_its_file_and_keeps_its_reminders() {
        let now = dt("2026-12-17T10:00");
        let mut d = data();
        d.calendars.push(Cal { id: "hol".into(), url: Some("https://example.org/h.ics".into()), ..Cal::default() });
        let file = |extra: &str| format!("BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:ny\r\nSUMMARY:New Year\r\nDTSTART;VALUE=DATE:20270101\r\nEND:VEVENT\r\n{extra}END:VCALENDAR\r\n");
        let o = apply(&mut d, "hol", &file("BEGIN:VEVENT\r\nUID:xm\r\nSUMMARY:Xmas\r\nDTSTART;VALUE=DATE:20261225\r\nEND:VEVENT\r\n"), true, &kyiv, now).unwrap();
        assert_eq!(o.added, 2);
        let ny = d.items.iter().find(|x| x.title == "New Year").unwrap().id.clone();
        // read-only, but a reminder of one's own can be set
        assert!(crate::calendar::update(&mut d, &ny, &serde_json::json!({"title": "x"}), None, None, now).is_err());
        assert!(crate::calendar::delete(&mut d, &ny, None, None, now).is_err());
        crate::calendar::update(&mut d, &ny, &serde_json::json!({"reminders": [-540]}), None, None, now).unwrap();
        let o = apply(&mut d, "hol", &file(""), true, &kyiv, now).unwrap();
        assert_eq!((o.removed, o.same), (1, 1));
        let it = d.items.iter().find(|x| x.calendar == "hol").unwrap();
        assert_eq!((it.id.as_str(), it.reminders.clone()), (ny.as_str(), Some(vec![-540])));
        // a page that is not a calendar changes nothing
        assert!(apply(&mut d, "hol", "<html>oops</html>", true, &kyiv, now).is_err());
        assert_eq!(d.items.iter().filter(|x| x.calendar == "hol").count(), 1);
    }

    #[test]
    fn addresses_and_when_a_subscription_is_due() {
        assert_eq!(web_url(" webcal://cal.example.org/a.ics ").unwrap(), "https://cal.example.org/a.ics");
        assert!(web_url("file:///c:/x.ics").is_err());
        assert!(web_url("https://a b").is_err());
        let now = dt("2026-12-17T10:00");
        let c = Cal { url: Some("https://x".into()), every: 6, fetched: Some("2026-12-17T05:00".into()), ..Cal::default() };
        assert!(!due(&c, None, now));
        assert!(due(&c, None, dt("2026-12-17T11:00")));
        assert!(!due(&c, Some(dt("2026-12-17T10:30")), dt("2026-12-17T11:00")));
        assert!(due(&Cal { fetched: None, ..c.clone() }, None, now));
        assert!(!due(&Cal::default(), None, now));
    }
}
