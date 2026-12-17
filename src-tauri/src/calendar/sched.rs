//! The reminders thread: it sleeps until the next reminder (at most a minute, so waking from sleep, a change of the
//! clocks or of the time zone is noticed within one), then deals with everything due since it last looked. What was
//! due while the computer was off or asleep comes as one summary; what falls in the quiet hours waits for their end.

use super::{due, fmt, hm, local_now, next_reminder, parse_time, store, text, toast, tray, Data, Fire, Item, Kind, Nag};
use chrono::{Duration, NaiveDateTime, NaiveTime, Timelike};
use std::collections::HashMap;
use std::sync::{Condvar, Mutex};
use tauri::AppHandle;

/// Later than this after its time, a reminder counts as missed (the computer was off or asleep).
const LATE_MIN: i64 = 2;
/// Missed longer ago than this: only in the list, not in the summary.
const OLD_DAYS: i64 = 7;
/// "Keep at me" comes back at most this many times.
const NAG_MAX: u32 = 12;

#[derive(Debug, Clone, PartialEq)]
pub enum Show {
    /// one reminder (missed: it is late)
    One(Fire, bool),
    /// that many were missed
    Missed(usize),
    /// that many waited out the quiet hours
    Held(usize),
}

pub fn in_quiet(d: &Data, now: NaiveDateTime) -> bool {
    let q = &d.settings.quiet;
    let (Some(f), Some(t)) = (hm(&q.from), hm(&q.to)) else { return false };
    if !q.on || f == t {
        return false;
    }
    let m = now.hour() * 60 + now.minute();
    if f < t {
        (f..t).contains(&m)
    } else {
        m >= f || m < t
    }
}

/// When the quiet hours end next.
fn quiet_end(d: &Data, now: NaiveDateTime) -> Option<NaiveDateTime> {
    let t = hm(&d.settings.quiet.to)?;
    let today = now.date().and_hms_opt(t / 60, t % 60, 0)?;
    Some(if today > now { today } else { today + Duration::days(1) })
}

fn wakes(d: &Data, f: &Fire) -> bool {
    d.items.iter().any(|i| i.id == f.item && i.wake)
}

/// A reminder that keeps at the person: the record still wants it (not deleted, not done, still marked).
fn still_nags(items: &[Item], f: &Fire) -> bool {
    items.iter().any(|i| i.id == f.item && i.nag && i.deleted.is_none() && !(i.is_task() && i.occ_done(&f.occ)))
}

/// The "keep at me" reminders whose time has come again; in the quiet hours they wait for the end (unless "wake me").
fn nags_due(d: &mut Data, now: NaiveDateTime) -> Vec<Fire> {
    let every = Duration::minutes(i64::from(d.settings.nag_every.clamp(1, 240)));
    let quiet = in_quiet(d, now);
    let end = quiet_end(d, now);
    let woken: Vec<String> = d.items.iter().filter(|i| i.wake).map(|i| i.id.clone()).collect();
    let items = std::mem::take(&mut d.items);
    d.sched.nags.retain(|n| still_nags(&items, &n.fire));
    d.items = items;
    let mut out = vec![];
    for n in d.sched.nags.iter_mut().filter(|n| parse_time(&n.fire.at).is_some_and(|t| t <= now)) {
        if quiet && !woken.contains(&n.fire.item) {
            if let Some(e) = end {
                n.fire.at = fmt(e);
            }
            continue;
        }
        n.count += 1;
        n.fire.at = fmt(now + every);
        out.push(Fire { at: fmt(now), ..n.fire.clone() });
    }
    d.sched.nags.retain(|n| n.count < NAG_MAX);
    out
}

/// Every reminder shown now that is marked "keep at me" starts coming back (one shown again keeps its count).
fn start_nags(d: &mut Data, out: &[Show], now: NaiveDateTime) {
    let every = Duration::minutes(i64::from(d.settings.nag_every.clamp(1, 240)));
    for s in out {
        let Show::One(f, _) = s else { continue };
        if d.sched.nags.iter().any(|n| n.fire.item == f.item && n.fire.occ == f.occ) || !still_nags(&d.items, f) {
            continue;
        }
        d.sched.nags.push(Nag { fire: Fire { item: f.item.clone(), occ: f.occ.clone(), at: fmt(now + every) }, count: 0 });
    }
}

/// Done, snoozed or opened: it stops coming back.
pub fn stop_nag(d: &mut Data, item: &str, occ: &str) {
    d.sched.nags.retain(|n| !(n.fire.item == item && (occ.is_empty() || n.fire.occ == occ)));
}

/// Everything due since the last look, sorted into what to show now; the state is moved on to `now`.
pub fn scan(d: &mut Data, now: NaiveDateTime) -> Vec<Show> {
    let last = d.sched.last_scan.as_deref().and_then(parse_time).unwrap_or(now);
    d.sched.last_scan = Some(fmt(now));
    // the clocks went back: nothing is due twice
    let mut fires: Vec<Fire> = if now > last { due(d, last, now).into_iter().map(|(_, f)| f).collect() } else { vec![] };
    // snoozed ones whose time has come
    let (ready, later): (Vec<Fire>, Vec<Fire>) = std::mem::take(&mut d.sched.snoozed).into_iter().partition(|f| parse_time(&f.at).is_some_and(|t| t <= now));
    d.sched.snoozed = later;
    fires.extend(ready);
    fires.retain(|f| d.items.iter().any(|i| i.id == f.item && i.live()));
    let again = nags_due(d, now);

    let late = now - Duration::minutes(LATE_MIN);
    let old = now - Duration::days(OLD_DAYS);
    let (missed, fresh): (Vec<Fire>, Vec<Fire>) = fires.into_iter().partition(|f| parse_time(&f.at).is_some_and(|t| t < late));
    for f in &missed {
        if !d.sched.missed.contains(f) {
            d.sched.missed.insert(0, f.clone());
        }
    }
    d.sched.missed.truncate(200);
    let recent: Vec<Fire> = missed.into_iter().filter(|f| parse_time(&f.at).is_some_and(|t| t >= old)).collect();

    let mut out = vec![];
    if in_quiet(d, now) {
        // only the ones marked "wake me" ring now; the rest wait for the end of the quiet hours
        for f in fresh {
            if wakes(d, &f) {
                out.push(Show::One(f, false));
            } else if !d.sched.held.contains(&f) {
                d.sched.held.push(f);
            }
        }
        for f in recent {
            if !d.sched.held.contains(&f) {
                d.sched.held.push(f);
            }
        }
        start_nags(d, &out, now);
        out.extend(again.into_iter().map(|f| Show::One(f, false)));
        return out;
    }
    let held = std::mem::take(&mut d.sched.held);
    match held.len() {
        0 => {}
        1 => out.push(Show::One(held.into_iter().next().unwrap(), true)),
        n => out.push(Show::Held(n)),
    }
    match recent.len() {
        0 => {}
        1 => out.push(Show::One(recent.into_iter().next().unwrap(), true)),
        n => out.push(Show::Missed(n)),
    }
    out.extend(fresh.into_iter().map(|f| Show::One(f, false)));
    start_nags(d, &out, now);
    out.extend(again.into_iter().map(|f| Show::One(f, false)));
    out
}

/// When to look next: the next reminder, a snoozed one, the end of the quiet hours if something waits for it.
pub fn next_look(d: &Data, now: NaiveDateTime) -> Option<NaiveDateTime> {
    let mut t = next_reminder(d, now);
    let mut sooner = |x: Option<NaiveDateTime>| {
        if let Some(x) = x {
            if t.is_none_or(|t0| x < t0) {
                t = Some(x);
            }
        }
    };
    sooner(d.sched.snoozed.iter().filter_map(|f| parse_time(&f.at)).min());
    sooner(d.sched.nags.iter().filter_map(|n| parse_time(&n.fire.at)).min());
    sooner(summary_next(d, now));
    if !d.sched.held.is_empty() {
        sooner(quiet_end(d, now));
    }
    t
}

// ------------------------------------------------------------ what a notification says

/// "3 reminders": the Russian forms (1, 2–4, 5+) by the number; English uses the same keys.
pub fn reminders_word(texts: &HashMap<String, String>, n: usize) -> String {
    let (m10, m100) = (n % 10, n % 100);
    let (key, en) = if m10 == 1 && m100 != 11 {
        ("cal.n.rem1", "reminder")
    } else if (2..=4).contains(&m10) && !(12..=14).contains(&m100) {
        ("cal.n.rem2", "reminders")
    } else {
        ("cal.n.rem5", "reminders")
    };
    text(texts, key, en, &[])
}

/// A word with its number by the Russian forms (key + "1", "2" or "5"), "{n}" filled in.
pub fn counted(texts: &HashMap<String, String>, n: usize, key: &str, en1: &str, en5: &str) -> String {
    let (m10, m100) = (n % 10, n % 100);
    let (form, en) = if m10 == 1 && m100 != 11 {
        ("1", en1)
    } else if (2..=4).contains(&m10) && !(12..=14).contains(&m100) {
        ("2", en5)
    } else {
        ("5", en5)
    };
    text(texts, &format!("{key}{form}"), en, &[("n", n.to_string())])
}

// ------------------------------------------------------------ the morning summary

/// When the summary comes next: its hour today if not shown yet, else tomorrow's.
fn summary_next(d: &Data, now: NaiveDateTime) -> Option<NaiveDateTime> {
    let s = &d.settings.summary;
    let at = hm(&s.at).filter(|_| s.on)?;
    let today = now.date().and_hms_opt(at / 60, at % 60, 0)?;
    let shown = d.sched.summary_day.as_deref() == Some(now.date().format("%Y-%m-%d").to_string().as_str());
    Some(if shown || today <= now { today + Duration::days(1) } else { today })
}

/// Once a day, at its hour or at the first look after it (the computer was off), outside the quiet hours: the day's
/// events, tasks (those moved from earlier days counted apart) and birthdays as one line.
pub fn morning(d: &mut Data, now: NaiveDateTime) -> Option<String> {
    let s = &d.settings.summary;
    let at = hm(&s.at).filter(|_| s.on)?;
    let day = now.date().format("%Y-%m-%d").to_string();
    if now.hour() * 60 + now.minute() < at || d.sched.summary_day.as_deref() == Some(day.as_str()) || in_quiet(d, now) {
        return None;
    }
    d.sched.summary_day = Some(day);
    Some(summary_text(d, now))
}

pub fn summary_text(d: &Data, now: NaiveDateTime) -> String {
    let from = now.date().and_time(NaiveTime::MIN);
    let to = from + Duration::minutes(24 * 60 - 1);
    let (mut events, mut tasks, mut moved, mut births) = (0, 0, 0, vec![]);
    for it in d.items.iter().filter(|i| i.deleted.is_none()) {
        for o in it.occs(from, to, 50) {
            match it.kind {
                Kind::Event => events += 1,
                Kind::Birthday => births.push(it.title.clone()),
                Kind::Task if !o.done => {
                    tasks += 1;
                    if it.carried_from.is_some() {
                        moved += 1;
                    }
                }
                Kind::Task => {}
            }
        }
    }
    let t = &d.texts;
    let mut parts = vec![];
    if events > 0 {
        parts.push(counted(t, events, "cal.n.ev", "{n} event", "{n} events"));
    }
    if tasks > 0 {
        parts.push(counted(t, tasks, "cal.n.task", "{n} task", "{n} tasks"));
    }
    if moved > 0 {
        parts.push(counted(t, moved, "cal.n.moved", "{n} moved from earlier days", "{n} moved from earlier days"));
    }
    let mut msg = if parts.is_empty() { text(t, "cal.n.sumNone", "Nothing planned for today", &[]) } else { text(t, "cal.n.sum", "Today: {list}", &[("list", parts.join(", "))]) };
    if !births.is_empty() {
        msg = format!("{msg}. {}", text(t, "cal.n.sumBirth", "Birthday: {names}", &[("names", births.join(", "))]));
    }
    msg
}

/// "in 15 min, 15:00–16:30", "tomorrow, 9:00", "all day".
pub fn when_text(texts: &HashMap<String, String>, start: &str, end: Option<&str>, now: NaiveDateTime) -> String {
    let Some(s) = parse_time(start) else { return String::new() };
    let day = |t: NaiveDateTime| {
        let d = (t.date() - now.date()).num_days();
        match d {
            0 => text(texts, "cal.n.today", "today", &[]),
            1 => text(texts, "cal.n.tomorrow", "tomorrow", &[]),
            _ => t.format("%d.%m").to_string(),
        }
    };
    if super::is_day(start) {
        return if s.date() == now.date() { text(texts, "cal.n.allDay", "all day", &[]) } else { day(s) };
    }
    let mut range = s.format("%H:%M").to_string();
    if let Some(e) = end.and_then(parse_time) {
        range = format!("{range}–{}", e.format("%H:%M"));
    }
    let mins = (s - now).num_seconds().div_euclid(60) + i64::from((s - now).num_seconds().rem_euclid(60) > 0);
    let lead = if mins <= 0 {
        if mins > -1 { text(texts, "cal.n.now", "now", &[]) } else { String::new() }
    } else if mins < 60 {
        text(texts, "cal.n.inMin", "in {n} min", &[("n", mins.to_string())])
    } else if mins < 24 * 60 && mins % 60 == 0 || mins < 6 * 60 {
        text(texts, "cal.n.inH", "in {n} h", &[("n", ((mins + 30) / 60).to_string())])
    } else {
        day(s)
    };
    if s.date() != now.date() && mins <= 0 {
        return format!("{}, {range}", day(s));
    }
    if lead.is_empty() { range } else { format!("{lead}, {range}") }
}

/// What a notification for a reminder holds.
#[derive(Debug, Clone, PartialEq)]
pub struct Note {
    pub item: String,
    pub occ: String,
    pub title: String,
    pub when: String,
    pub body: String,
    pub task: bool,
    pub urgent: bool,
}

pub fn note_for(d: &Data, f: &Fire, now: NaiveDateTime) -> Option<Note> {
    let it = d.items.iter().find(|i| i.id == f.item)?;
    let len = match (it.start.as_deref().and_then(parse_time), it.end.as_deref().and_then(parse_time)) {
        (Some(s), Some(e)) => Some(e - s),
        _ => None,
    };
    let end = len.and_then(|l| parse_time(&f.occ).map(|s| s + l)).filter(|_| !super::is_day(&f.occ)).map(fmt);
    let mut title = it.title.clone();
    if it.kind == Kind::Birthday {
        if let (Some(y), Some(s)) = (it.birth_year, parse_time(&f.occ)) {
            title = text(&d.texts, "cal.n.turns", "{title} turns {n}", &[("title", it.title.clone()), ("n", (chrono::Datelike::year(&s) - y).to_string())]);
        }
    }
    let body: String = it.note.lines().filter(|l| !l.trim().is_empty()).take(2).collect::<Vec<_>>().join("\n").chars().take(160).collect();
    Some(Note { item: it.id.clone(), occ: f.occ.clone(), title, when: when_text(&d.texts, &f.occ, end.as_deref(), now), body, task: it.kind == Kind::Task, urgent: it.priority >= 2 || it.nag })
}

// ------------------------------------------------------------ the thread

static WAKE: (Mutex<bool>, Condvar) = (Mutex::new(false), Condvar::new());

/// Something changed: look again now.
pub fn wake() {
    let (m, c) = &WAKE;
    *m.lock().unwrap_or_else(|e| e.into_inner()) = true;
    c.notify_all();
}

pub fn start(app: AppHandle) {
    let _ = std::thread::Builder::new().name("calendar-reminders".into()).spawn(move || loop {
        let now = local_now();
        let r = store::with(|d| {
            let moved = super::carry(d, now);
            let shows = scan(d, now);
            let notes: Vec<(Show, Option<Note>)> = shows.into_iter().map(|s| {
                let n = if let Show::One(f, _) = &s { note_for(d, f, now) } else { None };
                (s, n)
            }).collect();
            let day = morning(d, now).map(|m| (m, d.settings.summary.speak));
            Ok((notes, next_look(d, now), d.texts.clone(), moved || day.is_some(), day))
        });
        let Ok((notes, next, texts, moved, day)) = r else {
            std::thread::sleep(std::time::Duration::from_secs(5));
            continue;
        };
        if !notes.is_empty() || moved {
            store::save();
            let _ = tauri::Emitter::emit(&app, "calendar-changed", ());
        }
        for (s, n) in notes {
            match (s, n) {
                (Show::One(_, late), Some(n)) => toast::reminder(&app, &texts, &n, late),
                (Show::Missed(k), _) => toast::summary(&app, &texts, &text(&texts, "cal.n.missed", "While the computer was off: {n} {rem}", &[("n", k.to_string()), ("rem", reminders_word(&texts, k))])),
                (Show::Held(k), _) => toast::summary(&app, &texts, &text(&texts, "cal.n.held", "During the quiet hours: {n} {rem}", &[("n", k.to_string()), ("rem", reminders_word(&texts, k))])),
                _ => {}
            }
        }
        if let Some((msg, speak)) = day {
            toast::morning(&app, &texts, &msg);
            let _ = tauri::Emitter::emit(&app, "calendar-summary", serde_json::json!({ "text": msg, "speak": speak }));
        }
        let focus_in = super::focus::tick(&app);
        tray::refresh(&app);
        // at most a minute, so a jump of the clock (sleep, a new time zone) is seen soon
        let wait = next.map(|t| (t - local_now()).num_milliseconds().clamp(200, 60_000)).unwrap_or(60_000).min(focus_in.unwrap_or(60_000).max(200)) as u64;
        let (m, c) = &WAKE;
        let g = m.lock().unwrap_or_else(|e| e.into_inner());
        let (mut g, _) = c.wait_timeout_while(g, std::time::Duration::from_millis(wait), |woken| !*woken).unwrap_or_else(|e| e.into_inner());
        *g = false;
    });
}

#[cfg_attr(not(windows), allow(dead_code))]
/// A press on a notification: "open", "done", "snooze" (with the chosen time), "missed" (the list).
pub fn act(app: &AppHandle, act: &str, item: &str, occ: &str, choice: &str) {
    let now = local_now();
    match act {
        "open" => {
            let _ = store::with(|d| {
                stop_nag(d, item, occ);
                Ok(())
            });
            store::save();
            super::show_main(app, Some(serde_json::json!({ "id": item, "occ": occ })));
        }
        "today" => super::show_main(app, Some(serde_json::json!({}))),
        "missed" => super::show_main(app, Some(serde_json::json!({ "missed": true }))),
        "done" => {
            let one = !occ.is_empty();
            let r = store::undoable(|d| {
                stop_nag(d, item, occ);
                let occ = (one && d.items.iter().any(|i| i.id == item && i.rrule.is_some())).then_some(occ);
                super::set_done(d, item, true, occ, now)
            });
            if let Err(e) = r {
                crate::elog!("calendar: done from a notification: {e}");
            }
            super::store::save();
            wake();
            let _ = tauri::Emitter::emit(app, "calendar-changed", ());
        }
        "snooze" => {
            let _ = store::with(|d| {
                let at = snooze_until(choice, d.settings.day_at, now);
                stop_nag(d, item, occ);
                d.sched.snoozed.retain(|f| !(f.item == item && f.occ == occ));
                d.sched.snoozed.push(Fire { item: item.into(), occ: occ.into(), at: fmt(at) });
                Ok(())
            });
            store::save();
            wake();
        }
        _ => {}
    }
}

/// "5", "10", "30", "60" minutes, or "tomorrow" at the morning hour.
pub fn snooze_until(choice: &str, day_at: u32, now: NaiveDateTime) -> NaiveDateTime {
    match choice.parse::<i64>() {
        Ok(m) if m > 0 => now + Duration::minutes(m),
        _ if choice == "tomorrow" => (now.date() + Duration::days(1)).and_hms_opt(day_at / 60, day_at % 60, 0).unwrap_or(now + Duration::days(1)),
        _ => now + Duration::minutes(5),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::calendar::{add, Item, Quiet};

    fn dt(s: &str) -> NaiveDateTime {
        parse_time(s).unwrap()
    }
    fn at(d: &mut Data, title: &str, start: &str) -> String {
        add(d, Item { title: title.into(), start: Some(start.into()), reminders: Some(vec![0]), ..Default::default() }, dt("2027-01-01T00:00")).id
    }

    #[test]
    fn on_time_one_by_one() {
        let mut d = Data::default();
        d.sched.last_scan = Some("2027-01-04T09:59".into());
        let a = at(&mut d, "tea", "2027-01-04T10:00");
        let got = scan(&mut d, dt("2027-01-04T10:00"));
        assert_eq!(got, [Show::One(Fire { item: a, occ: "2027-01-04T10:00".into(), at: "2027-01-04T10:00".into() }, false)]);
        // not twice
        assert!(scan(&mut d, dt("2027-01-04T10:01")).is_empty());
    }

    #[test]
    fn missed_come_as_one_summary() {
        let mut d = Data::default();
        d.sched.last_scan = Some("2027-01-04T08:00".into());
        for (n, t) in [("a", "2027-01-04T09:00"), ("b", "2027-01-04T10:00"), ("c", "2027-01-04T11:00")] {
            at(&mut d, n, t);
        }
        // and one from long ago: in the list, not counted
        d.sched.last_scan = Some("2026-12-01T08:00".into());
        at(&mut d, "old", "2026-12-02T09:00");
        let got = scan(&mut d, dt("2027-01-04T12:00"));
        assert_eq!(got, [Show::Missed(3)]);
        assert_eq!(d.sched.missed.len(), 4);
    }

    #[test]
    fn quiet_hours_hold_until_their_end() {
        let mut d = Data::default();
        d.settings.quiet = Quiet { on: true, from: "23:00".into(), to: "08:00".into() };
        d.sched.last_scan = Some("2027-01-04T23:59".into());
        at(&mut d, "a", "2027-01-05T00:30");
        at(&mut d, "b", "2027-01-05T06:00");
        let w = add(&mut d, Item { title: "flight".into(), start: Some("2027-01-05T05:00".into()), reminders: Some(vec![0]), wake: true, ..Default::default() }, dt("2027-01-01T00:00")).id;
        assert!(in_quiet(&d, dt("2027-01-05T00:30")) && !in_quiet(&d, dt("2027-01-05T08:00")));
        assert!(scan(&mut d, dt("2027-01-05T00:30")).is_empty());
        assert_eq!(next_look(&d, dt("2027-01-05T00:30")), Some(dt("2027-01-05T05:00")));
        // "wake me" rings anyway
        assert!(matches!(&scan(&mut d, dt("2027-01-05T05:00"))[..], [Show::One(f, false)] if f.item == w));
        assert!(scan(&mut d, dt("2027-01-05T06:00")).is_empty());
        assert_eq!(next_look(&d, dt("2027-01-05T06:00")), Some(dt("2027-01-05T08:00")));
        assert_eq!(scan(&mut d, dt("2027-01-05T08:00")), [Show::Held(2)]);
        assert!(d.sched.held.is_empty());
    }

    #[test]
    fn snoozed_comes_back() {
        let mut d = Data::default();
        d.sched.last_scan = Some("2027-01-04T09:59".into());
        let a = at(&mut d, "tea", "2027-01-04T10:00");
        scan(&mut d, dt("2027-01-04T10:00"));
        let t = snooze_until("5", 540, dt("2027-01-04T10:00"));
        d.sched.snoozed.push(Fire { item: a.clone(), occ: "2027-01-04T10:00".into(), at: fmt(t) });
        assert_eq!(next_look(&d, dt("2027-01-04T10:01")), Some(dt("2027-01-04T10:05")));
        assert!(scan(&mut d, dt("2027-01-04T10:04")).is_empty());
        assert!(matches!(&scan(&mut d, dt("2027-01-04T10:05"))[..], [Show::One(f, false)] if f.item == a));
        assert_eq!(snooze_until("tomorrow", 540, dt("2027-01-04T22:00")), dt("2027-01-05T09:00"));
    }

    #[test]
    fn keeps_at_you_until_answered() {
        let mut d = Data::default();
        d.sched.last_scan = Some("2027-01-04T09:59".into());
        let a = add(&mut d, Item { title: "pills".into(), kind: Kind::Task, start: Some("2027-01-04T10:00".into()), reminders: Some(vec![0]), nag: true, ..Default::default() }, dt("2027-01-01T00:00")).id;
        assert_eq!(scan(&mut d, dt("2027-01-04T10:00")).len(), 1);
        assert_eq!(next_look(&d, dt("2027-01-04T10:00")), Some(dt("2027-01-04T10:05")));
        assert!(scan(&mut d, dt("2027-01-04T10:04")).is_empty());
        assert!(matches!(&scan(&mut d, dt("2027-01-04T10:05"))[..], [Show::One(f, false)] if f.item == a));
        // every 5 minutes, at most 12 times
        let mut t = dt("2027-01-04T10:05");
        let mut n = 1;
        for _ in 0..20 {
            t += Duration::minutes(5);
            n += scan(&mut d, t).len();
        }
        assert_eq!(n, NAG_MAX as usize);
        assert!(d.sched.nags.is_empty());
        // Done stops it
        d.sched.last_scan = Some("2027-01-05T09:59".into());
        let b = add(&mut d, Item { title: "call".into(), kind: Kind::Task, start: Some("2027-01-05T10:00".into()), reminders: Some(vec![0]), nag: true, ..Default::default() }, dt("2027-01-01T00:00")).id;
        scan(&mut d, dt("2027-01-05T10:00"));
        crate::calendar::set_done(&mut d, &b, true, None, dt("2027-01-05T10:01")).unwrap();
        assert!(scan(&mut d, dt("2027-01-05T10:05")).is_empty());
        // Snooze stops it too
        d.sched.last_scan = Some("2027-01-06T09:59".into());
        let c = add(&mut d, Item { title: "x".into(), start: Some("2027-01-06T10:00".into()), reminders: Some(vec![0]), nag: true, ..Default::default() }, dt("2027-01-01T00:00")).id;
        scan(&mut d, dt("2027-01-06T10:00"));
        stop_nag(&mut d, &c, "2027-01-06T10:00");
        assert!(scan(&mut d, dt("2027-01-06T10:05")).is_empty());
        // in the quiet hours it waits for their end
        d.settings.quiet = Quiet { on: true, from: "23:00".into(), to: "08:00".into() };
        d.sched.last_scan = Some("2027-01-06T22:59".into());
        let q = add(&mut d, Item { title: "q".into(), start: Some("2027-01-06T22:59".into()), reminders: Some(vec![0]), nag: true, ..Default::default() }, dt("2027-01-01T00:00")).id;
        d.sched.last_scan = Some("2027-01-06T22:58".into());
        assert_eq!(scan(&mut d, dt("2027-01-06T22:59")).len(), 1);
        assert!(scan(&mut d, dt("2027-01-06T23:04")).is_empty());
        assert!(d.sched.nags.iter().any(|n| n.fire.item == q && n.fire.at == "2027-01-07T08:00"));
    }

    #[test]
    fn the_morning_summary() {
        let mut d = Data::default();
        d.sched.last_scan = Some("2027-01-04T07:00".into());
        let now = dt("2027-01-04T08:30");
        add(&mut d, Item { title: "call".into(), start: Some("2027-01-04T15:00".into()), ..Default::default() }, now);
        add(&mut d, Item { title: "standup".into(), start: Some("2027-01-03T10:00".into()), rrule: Some("FREQ=DAILY".into()), ..Default::default() }, now);
        add(&mut d, Item { title: "wash".into(), kind: Kind::Task, start: Some("2027-01-04".into()), ..Default::default() }, now);
        add(&mut d, Item { title: "old".into(), kind: Kind::Task, start: Some("2027-01-04".into()), carried_from: Some("2027-01-02".into()), ..Default::default() }, now);
        add(&mut d, Item { title: "done".into(), kind: Kind::Task, start: Some("2027-01-04".into()), done: true, ..Default::default() }, now);
        add(&mut d, Item { title: "Sasha".into(), kind: Kind::Birthday, start: Some("2000-01-04".into()), rrule: Some("FREQ=YEARLY".into()), ..Default::default() }, now);
        // not before its hour, then once
        assert_eq!(morning(&mut d, now), None);
        assert_eq!(summary_next(&d, now), Some(dt("2027-01-04T09:00")));
        assert_eq!(morning(&mut d, dt("2027-01-04T09:00")).as_deref(), Some("Today: 2 events, 2 tasks, 1 moved from earlier days. Birthday: Sasha"));
        assert_eq!(morning(&mut d, dt("2027-01-04T12:00")), None);
        assert_eq!(summary_next(&d, dt("2027-01-04T12:00")), Some(dt("2027-01-05T09:00")));
        // the computer was off at 9: it comes at the first look after
        assert!(morning(&mut d, dt("2027-01-05T13:40")).is_some());
        // off: never
        d.settings.summary.on = false;
        assert_eq!(morning(&mut d, dt("2027-01-06T09:00")), None);
        let ru: HashMap<String, String> = [("cal.n.ev1", "{n} событие"), ("cal.n.ev2", "{n} события"), ("cal.n.ev5", "{n} событий")].into_iter().map(|(a, b)| (a.into(), b.into())).collect();
        assert_eq!([1, 3, 5, 21].map(|n| counted(&ru, n, "cal.n.ev", "", "")), ["1 событие", "3 события", "5 событий", "21 событие"]);
    }

    #[test]
    fn clocks_back_do_not_repeat() {
        let mut d = Data::default();
        d.sched.last_scan = Some("2027-10-31T03:30".into());
        at(&mut d, "x", "2027-10-31T03:00");
        assert!(scan(&mut d, dt("2027-10-31T03:05")).is_empty());
    }

    #[test]
    fn words() {
        let t = HashMap::new();
        let now = dt("2027-01-04T14:45");
        assert_eq!(when_text(&t, "2027-01-04T15:00", Some("2027-01-04T16:30"), now), "in 15 min, 15:00–16:30");
        assert_eq!(when_text(&t, "2027-01-04T14:45", None, now), "now, 14:45");
        assert_eq!(when_text(&t, "2027-01-05T09:00", None, dt("2027-01-04T21:00")), "in 12 h, 09:00");
        assert_eq!(when_text(&t, "2027-01-04", None, now), "all day");
        assert_eq!(when_text(&t, "2027-01-05", None, now), "tomorrow");
        let ru: HashMap<String, String> = [("cal.n.rem1", "напоминание"), ("cal.n.rem2", "напоминания"), ("cal.n.rem5", "напоминаний")].into_iter().map(|(a, b)| (a.into(), b.into())).collect();
        assert_eq!([1, 3, 5, 11, 21, 22].map(|n| reminders_word(&ru, n)), ["напоминание", "напоминания", "напоминаний", "напоминаний", "напоминание", "напоминания"]);
    }
}
