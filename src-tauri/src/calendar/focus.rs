//! The focus timer on a task: so many minutes of work, then of rest, round after round until it is stopped. It runs
//! here and not in a page, so its turns come as notifications with the window in the tray, and the widget and the
//! Calendar show the same clock. The minutes worked are added to the task's time spent.

use super::{changed, store, text, toast};
use serde::Serialize;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

type Result<T> = std::result::Result<T, String>;

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Focus {
    pub item: String,
    pub title: String,
    /// resting now (else working)
    pub rest: bool,
    /// when this turn ends: milliseconds since 1970 (as JavaScript's Date.now())
    pub ends: i64,
    /// how long this turn is
    pub minutes: u32,
    /// the round of work, from 1
    pub round: u32,
}

static NOW: Mutex<Option<Focus>> = Mutex::new(None);

fn ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn lengths() -> (u32, u32) {
    store::with(|d| Ok((d.settings.focus_work.clamp(1, 240), d.settings.focus_rest.clamp(1, 120)))).unwrap_or((25, 5))
}

/// Minutes of work added to the task (a deleted task gets nothing).
fn credit(app: &AppHandle, item: &str, minutes: u32) {
    if minutes == 0 {
        return;
    }
    let found = store::with(|d| Ok(d.items.iter_mut().find(|i| i.id == item).map(|i| i.spent = i.spent.saturating_add(minutes)).is_some())).unwrap_or(false);
    if found {
        changed(app);
    }
}

fn tell(app: &AppHandle, f: &Option<Focus>) {
    let _ = app.emit("calendar-focus", f);
}

/// The next turn when this one is over: work becomes rest (and its minutes are counted), rest becomes work.
/// Returns how long until the running turn ends, if one runs.
pub fn tick(app: &AppHandle) -> Option<i64> {
    let now = ms();
    // read before taking the timer's lock: the store is never waited for while it is held
    let (work, rest) = lengths();
    let (turned, credit_to) = {
        let mut g = NOW.lock().unwrap_or_else(|e| e.into_inner());
        let f = g.as_mut()?;
        if f.ends > now {
            return Some(f.ends - now);
        }
        let credit_to = (!f.rest).then(|| (f.item.clone(), f.minutes));
        if f.rest {
            f.rest = false;
            f.round += 1;
            f.minutes = work;
        } else {
            f.rest = true;
            f.minutes = rest;
        }
        f.ends = now + i64::from(f.minutes) * 60_000;
        (f.clone(), credit_to)
    };
    if let Some((item, m)) = credit_to {
        credit(app, &item, m);
    }
    let texts = store::with(|d| Ok(d.texts.clone())).unwrap_or_default();
    let msg = if turned.rest {
        text(&texts, "cal.f.rest", "Break: {n} min", &[("n", turned.minutes.to_string())])
    } else {
        text(&texts, "cal.f.work", "Back to work: {n} min", &[("n", turned.minutes.to_string())])
    };
    toast::focus(app, &turned.title, &msg, &turned.item);
    let left = turned.ends - now;
    tell(app, &Some(turned));
    Some(left)
}

/// Stops the timer: the minutes worked in an unfinished turn are counted too.
fn stop(app: &AppHandle) {
    let old = NOW.lock().unwrap_or_else(|e| e.into_inner()).take();
    if let Some(f) = old.filter(|f| !f.rest) {
        let left = (f.ends - ms()).max(0);
        let worked = (i64::from(f.minutes) * 60_000 - left).max(0) / 60_000;
        credit(app, &f.item, worked as u32);
    }
}

/// Starts the timer on a task (stopping one that runs), or with no id stops it.
#[tauri::command]
pub fn calendar_focus(app: AppHandle, id: Option<String>) -> Result<Option<Focus>> {
    stop(&app);
    let f = match id {
        Some(id) => {
            let title = store::with(|d| d.items.iter().find(|i| i.id == id && i.deleted.is_none()).map(|i| i.title.clone()).ok_or_else(|| "no such record".to_string()))?;
            let (work, _) = lengths();
            Some(Focus { item: id, title, rest: false, ends: ms() + i64::from(work) * 60_000, minutes: work, round: 1 })
        }
        None => None,
    };
    *NOW.lock().unwrap_or_else(|e| e.into_inner()) = f.clone();
    tell(&app, &f);
    super::sched::wake();
    Ok(f)
}

#[tauri::command]
pub fn calendar_focus_state() -> Option<Focus> {
    NOW.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

/// A timer runs (the window then stays in the tray when closed).
pub fn running() -> bool {
    NOW.lock().unwrap_or_else(|e| e.into_inner()).is_some()
}
