//! The Calendar's file: read once at the start, held in memory, written whole and atomically after a change. Records
//! in the bin longer than 30 days are dropped when the file is read. Before the day's first change the file is copied to
//! `backup\calendar-YYYY-MM-DD.json`; the last 14 days are kept, and any of them can be put back.

use super::{fmt, parse_time, Data, Item};
use chrono::{Duration, NaiveDate, NaiveDateTime};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

struct Store {
    path: PathBuf,
    data: Data,
}

static STORE: Mutex<Option<Store>> = Mutex::new(None);

/// The data from a file's text; a file that cannot be read is kept aside, not overwritten.
pub fn read(text: &str) -> Result<Data, String> {
    serde_json::from_str(text).map_err(|e| e.to_string())
}

/// What a file holds once read: the bin's old records gone, the reminders' memory sane.
pub fn tidy(d: &mut Data, now: NaiveDateTime) {
    let cutoff = now - Duration::days(30);
    d.items.retain(|i| i.deleted.as_deref().and_then(parse_time).is_none_or(|t| t > cutoff));
    if d.calendars.is_empty() {
        d.calendars = Data::default().calendars;
    }
    d.sched.missed.truncate(200);
}

pub fn open(path: PathBuf, now: NaiveDateTime) {
    let mut data = match std::fs::read_to_string(&path) {
        Ok(t) => match read(&t) {
            Ok(d) => d,
            Err(e) => {
                // a broken file is moved aside rather than lost under a new empty one
                let aside = path.with_extension(format!("broken-{}.json", now.format("%Y%m%d-%H%M%S")));
                crate::elog!("calendar: {} cannot be read ({e}); kept as {}", path.display(), aside.display());
                let _ = std::fs::rename(&path, &aside);
                Data::default()
            }
        },
        Err(_) => Data::default(),
    };
    tidy(&mut data, now);
    if data.sched.last_scan.is_none() {
        data.sched.last_scan = Some(fmt(now));
    }
    *STORE.lock().unwrap_or_else(|e| e.into_inner()) = Some(Store { path, data });
}

/// The data, to read or change (before the file is opened: an empty calendar that is not kept).
pub fn with<T>(f: impl FnOnce(&mut Data) -> Result<T, String>) -> Result<T, String> {
    let mut g = STORE.lock().unwrap_or_else(|e| e.into_inner());
    match g.as_mut() {
        Some(s) => f(&mut s.data),
        None => Err("the calendar is not open yet".into()),
    }
}

/// The records before each change Ctrl+Z can take back, and the ones taken back for Ctrl+Y. Kept in memory only.
#[derive(Default)]
pub struct History {
    back: Vec<Vec<Item>>,
    fwd: Vec<Vec<Item>>,
}

const HISTORY_MAX: usize = 100;

impl History {
    /// A change was made: the records as they were before it.
    pub fn record(&mut self, before: Vec<Item>) {
        self.back.push(before);
        if self.back.len() > HISTORY_MAX {
            self.back.remove(0);
        }
        self.fwd.clear();
    }
    /// The records swapped for the ones before the last change (or, with `redo`, after the last one taken back).
    pub fn step(&mut self, items: &mut Vec<Item>, redo: bool) -> bool {
        let (from, to) = if redo { (&mut self.fwd, &mut self.back) } else { (&mut self.back, &mut self.fwd) };
        let Some(prev) = from.pop() else { return false };
        to.push(std::mem::replace(items, prev));
        true
    }
}

static HISTORY: Mutex<History> = Mutex::new(History { back: Vec::new(), fwd: Vec::new() });

/// A change to the data that Ctrl+Z can take back (kept only when it changed the records).
pub fn undoable<T>(f: impl FnOnce(&mut Data) -> Result<T, String>) -> Result<T, String> {
    with(|d| {
        let before = d.items.clone();
        let r = f(d)?;
        if d.items != before {
            HISTORY.lock().unwrap_or_else(|e| e.into_inner()).record(before);
        }
        Ok(r)
    })
}

pub fn undo(redo: bool) -> bool {
    with(|d| Ok(HISTORY.lock().unwrap_or_else(|e| e.into_inner()).step(&mut d.items, redo))).unwrap_or(false)
}

/// After records are gone for good, an undo must not bring them back.
pub fn forget_undo() {
    *HISTORY.lock().unwrap_or_else(|e| e.into_inner()) = History::default();
}

pub fn save() {
    let (path, json) = {
        let g = STORE.lock().unwrap_or_else(|e| e.into_inner());
        let Some(s) = g.as_ref() else { return };
        match serde_json::to_vec_pretty(&s.data) {
            Ok(j) => (s.path.clone(), j),
            Err(e) => return crate::elog!("calendar: {e}"),
        }
    };
    let today = super::local_now().date();
    let mut last = LAST_BACKUP.lock().unwrap_or_else(|e| e.into_inner());
    if *last != Some(today) {
        backup(&path, today);
        *last = Some(today);
    }
    drop(last);
    if let Err(e) = crate::browser::write_atomic(&path, &json) {
        crate::elog!("calendar: cannot write {}: {e}", path.display());
    }
}

// ------------------------------------------------------------ backups

/// Copies kept: one a day, at the day's first change.
const KEEP: usize = 14;
static LAST_BACKUP: Mutex<Option<NaiveDate>> = Mutex::new(None);

fn backup_dir(path: &Path) -> PathBuf {
    path.parent().map(|p| p.join("backup")).unwrap_or_else(|| PathBuf::from("backup"))
}
/// "calendar" (or "calendar.dev" for the test copy): the copies are "calendar-2026-12-17.json"
fn stem(path: &Path) -> String {
    path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "calendar".into())
}
/// The day of a copy's name, when it is one of the daily copies of this file.
fn copy_day(name: &str, stem: &str) -> Option<NaiveDate> {
    let rest = name.strip_prefix(stem)?.strip_prefix('-')?.strip_suffix(".json")?;
    NaiveDate::parse_from_str(rest, "%Y-%m-%d").ok()
}

/// Before the day's first change is written: the file as it was copied aside, and the oldest copies dropped.
pub fn backup(path: &Path, today: NaiveDate) {
    if !path.exists() {
        return;
    }
    let (dir, stem) = (backup_dir(path), stem(path));
    let to = dir.join(format!("{stem}-{}.json", today.format("%Y-%m-%d")));
    if !to.exists() {
        if let Err(e) = std::fs::create_dir_all(&dir).and_then(|_| std::fs::copy(path, &to)) {
            return crate::elog!("calendar: no backup in {}: {e}", dir.display());
        }
    }
    let mut days: Vec<(NaiveDate, PathBuf)> = std::fs::read_dir(&dir)
        .map(|r| r.flatten().filter_map(|e| copy_day(&e.file_name().to_string_lossy(), &stem).map(|d| (d, e.path()))).collect())
        .unwrap_or_default();
    days.sort_by_key(|d| std::cmp::Reverse(d.0));
    for (_, p) in days.into_iter().skip(KEEP) {
        let _ = std::fs::remove_file(p);
    }
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Backup {
    pub name: String,
    /// "2026-12-17"; none: the copy made before the last restore
    pub day: Option<String>,
    pub records: usize,
}

/// The copies of this file, the newest first (the one from before the last restore at the end).
pub fn backups_of(path: &Path) -> Vec<Backup> {
    let (dir, stem) = (backup_dir(path), stem(path));
    let before = format!("{stem}-before-restore.json");
    let mut v: Vec<Backup> = std::fs::read_dir(&dir)
        .map(|r| {
            r.flatten()
                .filter_map(|e| {
                    let name = e.file_name().to_string_lossy().into_owned();
                    let day = copy_day(&name, &stem);
                    if day.is_none() && name != before {
                        return None;
                    }
                    let records = std::fs::read_to_string(e.path()).ok().and_then(|t| read(&t).ok()).map(|d| d.items.iter().filter(|i| i.deleted.is_none()).count()).unwrap_or(0);
                    Some(Backup { name, day: day.map(|d| d.format("%Y-%m-%d").to_string()), records })
                })
                .collect()
        })
        .unwrap_or_default();
    v.sort_by(|a, b| match (&a.day, &b.day) {
        (Some(x), Some(y)) => y.cmp(x),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => std::cmp::Ordering::Equal,
    });
    v
}

/// The records and calendars of a copy put in place of the current ones (the settings stay as they are).
pub fn restored(cur: &mut Data, from: Data) {
    cur.items = from.items;
    cur.calendars = if from.calendars.is_empty() { Data::default().calendars } else { from.calendars };
    cur.sched.snoozed.clear();
    cur.sched.held.clear();
}

fn path() -> Option<PathBuf> {
    STORE.lock().unwrap_or_else(|e| e.into_inner()).as_ref().map(|s| s.path.clone())
}

#[tauri::command]
pub fn calendar_backups() -> Result<Vec<Backup>, String> {
    Ok(path().map(|p| backups_of(&p)).unwrap_or_default())
}

/// A copy restored; the state before it is kept as a copy of its own, so a restore can be taken back.
#[tauri::command]
pub fn calendar_backup_restore(app: tauri::AppHandle, name: String) -> Result<usize, String> {
    let p = path().ok_or("the calendar is not open yet")?;
    // only a name from the list: nothing outside the backup folder
    if !backups_of(&p).iter().any(|b| b.name == name) {
        return Err("no such copy".into());
    }
    let dir = backup_dir(&p);
    let from = read(&std::fs::read_to_string(dir.join(&name)).map_err(|e| e.to_string())?)?;
    let n = from.items.iter().filter(|i| i.deleted.is_none()).count();
    let now_json = with(|d| serde_json::to_vec_pretty(d).map_err(|e| e.to_string()))?;
    if !name.ends_with("-before-restore.json") {
        crate::browser::write_atomic(&dir.join(format!("{}-before-restore.json", stem(&p))), &now_json).map_err(|e| e.to_string())?;
    }
    with(|d| {
        restored(d, from);
        Ok(())
    })?;
    forget_undo();
    super::changed(&app);
    Ok(n)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn undo_and_redo() {
        let a = |id: &str| Item { id: id.into(), ..Default::default() };
        let mut h = History::default();
        let mut items = vec![a("x")];
        h.record(items.clone());
        items.push(a("y"));
        h.record(items.clone());
        items.retain(|i| i.id != "x");
        assert!(h.step(&mut items, false));
        assert_eq!(items, vec![a("x"), a("y")]);
        assert!(h.step(&mut items, false));
        assert_eq!(items, vec![a("x")]);
        assert!(!h.step(&mut items, false));
        assert!(h.step(&mut items, true));
        assert_eq!(items, vec![a("x"), a("y")]);
        // a new change drops what could be made again
        h.record(items.clone());
        assert!(!h.step(&mut items, true));
    }

    #[test]
    fn the_bin_keeps_30_days() {
        let now = parse_time("2027-02-01T12:00").unwrap();
        let mut d = Data { items: vec![Item { id: "old".into(), deleted: Some("2026-12-01T00:00".into()), ..Default::default() }, Item { id: "new".into(), deleted: Some("2027-01-20T00:00".into()), ..Default::default() }, Item { id: "live".into(), ..Default::default() }], ..Default::default() };
        tidy(&mut d, now);
        assert_eq!(d.items.iter().map(|i| i.id.as_str()).collect::<Vec<_>>(), ["new", "live"]);
    }

    #[test]
    fn writes_and_reads_back() {
        let dir = std::env::temp_dir().join(format!("nv-cal-{}", std::process::id()));
        let p = dir.join("calendar.dev.json");
        let now = parse_time("2027-02-01T12:00").unwrap();
        let mut d = Data::default();
        crate::calendar::add(&mut d, Item { title: "tea".into(), start: Some("2027-02-01T12:02".into()), ..Default::default() }, now);
        crate::browser::write_atomic(&p, &serde_json::to_vec(&d).unwrap()).unwrap();
        let back = read(&std::fs::read_to_string(&p).unwrap()).unwrap();
        assert_eq!(back, d);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_copy_a_day_fourteen_kept() {
        let dir = std::env::temp_dir().join(format!("nv-cal-bk-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("calendar.dev.json");
        // no file yet: nothing to copy
        let day = |n: i64| chrono::NaiveDate::from_ymd_opt(2026, 12, 1).unwrap() + Duration::days(n);
        backup(&p, day(0));
        assert!(!dir.join("backup").exists());
        let mut d = Data::default();
        for n in 0..16 {
            d.items.push(Item { id: format!("i{n}"), ..Default::default() });
            std::fs::write(&p, serde_json::to_vec(&d).unwrap()).unwrap();
            backup(&p, day(n));
            // a second change the same day leaves the day's copy as the day began
            std::fs::write(&p, b"{}").unwrap();
            backup(&p, day(n));
            std::fs::write(&p, serde_json::to_vec(&d).unwrap()).unwrap();
        }
        // a file of the other copy of the app is not counted or dropped
        std::fs::write(dir.join("backup").join("calendar-2026-01-01.json"), b"{}").unwrap();
        let list = backups_of(&p);
        assert_eq!(list.len(), 14);
        assert_eq!(list[0].day.as_deref(), Some("2026-12-16"));
        assert_eq!(list[0].records, 16);
        assert_eq!(list[13].day.as_deref(), Some("2026-12-03"));
        assert!(dir.join("backup").join("calendar-2026-01-01.json").exists());
        // a restore takes the records and calendars, not the settings
        let mut cur = Data::default();
        cur.settings.focus_work = 50;
        let from = read(&std::fs::read_to_string(dir.join("backup").join(&list[13].name)).unwrap()).unwrap();
        restored(&mut cur, from);
        assert_eq!((cur.items.len(), cur.settings.focus_work), (3, 50));
        let _ = std::fs::remove_dir_all(dir);
    }
}
