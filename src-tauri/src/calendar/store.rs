//! The Calendar's file: read once at the start, held in memory, written whole and atomically after a change. Records
//! in the bin longer than 30 days are dropped when the file is read.

use super::{fmt, parse_time, Data};
use chrono::{Duration, NaiveDateTime};
use std::path::PathBuf;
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

pub fn save() {
    let (path, json) = {
        let g = STORE.lock().unwrap_or_else(|e| e.into_inner());
        let Some(s) = g.as_ref() else { return };
        match serde_json::to_vec_pretty(&s.data) {
            Ok(j) => (s.path.clone(), j),
            Err(e) => return crate::elog!("calendar: {e}"),
        }
    };
    if let Err(e) = crate::browser::write_atomic(&path, &json) {
        crate::elog!("calendar: cannot write {}: {e}", path.display());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::calendar::Item;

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
}
