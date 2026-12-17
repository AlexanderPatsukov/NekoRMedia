//! The reminders thread: it sleeps until the next reminder (at most a minute, so waking from sleep, a change of the
//! clocks or of the time zone is noticed within one), then deals with everything due since it last looked. What was
//! due while the computer was off or asleep comes as one summary; what falls in the quiet hours waits for their end.

use super::{due, fmt, hm, local_now, next_reminder, parse_time, store, text, toast, tray, Data, Fire, Kind};
use chrono::{Duration, NaiveDateTime, Timelike};
use std::collections::HashMap;
use std::sync::{Condvar, Mutex};
use tauri::AppHandle;

/// Later than this after its time, a reminder counts as missed (the computer was off or asleep).
const LATE_MIN: i64 = 2;
/// Missed longer ago than this: only in the list, not in the summary.
const OLD_DAYS: i64 = 7;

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
    Some(Note { item: it.id.clone(), occ: f.occ.clone(), title, when: when_text(&d.texts, &f.occ, end.as_deref(), now), body, task: it.kind == Kind::Task, urgent: it.priority >= 2 })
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
            Ok((notes, next_look(d, now), d.texts.clone(), moved))
        });
        let Ok((notes, next, texts, moved)) = r else {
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
        tray::refresh(&app);
        // at most a minute, so a jump of the clock (sleep, a new time zone) is seen soon
        let wait = next.map(|t| (t - local_now()).num_milliseconds().clamp(200, 60_000)).unwrap_or(60_000) as u64;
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
        "open" => super::show_main(app, Some(serde_json::json!({ "id": item, "occ": occ }))),
        "missed" => super::show_main(app, Some(serde_json::json!({ "missed": true }))),
        "done" => {
            let one = !occ.is_empty();
            let r = store::undoable(|d| {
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
