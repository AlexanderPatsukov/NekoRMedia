//! The app's error log: what went wrong (and a few landmarks: the start, tab changes), one line each, in a file in
//! the app data folder (logs\nekormedia.log; the dev build writes nekormedia-dev.log beside it). The page sends its
//! errors through `log_write`; Rust's own warnings come through `elog!`, a panic through the hook set at `init`, and
//! a failed web page process (the white window) through WebView2's ProcessFailed. Help → Error log shows it.
use serde::{Deserialize, Serialize};
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, TryLockError};

/// past this the file is moved aside (one older file is kept: about 4 MB at most)
const MAX: u64 = 2 << 20;

struct Log {
    path: PathBuf,
    file: Option<File>,
    size: u64,
}

static LOG: Mutex<Option<Log>> = Mutex::new(None);

fn lock() -> MutexGuard<'static, Option<Log>> {
    LOG.lock().unwrap_or_else(|e| e.into_inner())
}

fn old_of(p: &Path) -> PathBuf {
    p.with_extension("old.log")
}

/// Starts the log in `dir` and catches panics into it.
pub fn init(dir: &Path) {
    let _ = std::fs::create_dir_all(dir);
    let name = if cfg!(debug_assertions) { "nekormedia-dev.log" } else { "nekormedia.log" };
    *lock() = Some(Log { path: dir.join(name), file: None, size: 0 });
    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let p = info.payload();
        let msg = p.downcast_ref::<&str>().map(|s| s.to_string()).or_else(|| p.downcast_ref::<String>().cloned()).unwrap_or_else(|| "?".into());
        let at = info.location().map(|l| format!(" at {}:{}", l.file(), l.line())).unwrap_or_default();
        let th = std::thread::current();
        let line = format!("thread {}{at}: {msg}", th.name().unwrap_or("?"));
        // a panic while the log itself is being written must not wait for it
        match LOG.try_lock() {
            Ok(mut g) => put(&mut g, "panic", "rust", &line),
            Err(TryLockError::Poisoned(e)) => put(&mut e.into_inner(), "panic", "rust", &line),
            Err(TryLockError::WouldBlock) => {}
        }
        prev(info);
    }));
    let build = if cfg!(debug_assertions) { " (dev)" } else { "" };
    write("info", "app", &format!("start {}{build}, {} {}", env!("CARGO_PKG_VERSION"), std::env::consts::OS, std::env::consts::ARCH));
}

/// One line into the log: level (error, warn, info, panic), where it came from (rust, page, a tab's name…), what.
pub fn write(level: &str, from: &str, msg: &str) {
    put(&mut lock(), level, from, msg);
}

fn put(g: &mut Option<Log>, level: &str, from: &str, msg: &str) {
    let Some(l) = g.as_mut() else { return };
    if l.file.is_none() {
        let Ok(f) = OpenOptions::new().create(true).append(true).open(&l.path) else { return };
        l.size = f.metadata().map(|m| m.len()).unwrap_or(0);
        l.file = Some(f);
    }
    if l.size > MAX {
        l.file = None;
        let old = old_of(&l.path);
        let _ = std::fs::remove_file(&old);
        let _ = std::fs::rename(&l.path, &old);
        let Ok(f) = OpenOptions::new().create(true).append(true).open(&l.path) else { return };
        l.size = 0;
        l.file = Some(f);
    }
    // a message of many lines stays one entry: its next lines are indented
    let msg: String = msg.trim_end().chars().take(4000).collect();
    let line = format!("{} {:<5} [{from}] {}\n", now(), level.to_uppercase(), msg.replace("\r\n", "\n").replace('\n', "\n      "));
    if let Some(f) = l.file.as_mut() {
        if f.write_all(line.as_bytes()).is_ok() {
            l.size += line.len() as u64;
        }
    }
}

#[cfg(windows)]
fn now() -> String {
    let t = unsafe { windows::Win32::System::SystemInformation::GetLocalTime() };
    format!("{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:03}", t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond, t.wMilliseconds)
}

#[cfg(not(windows))]
fn now() -> String {
    let s = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0);
    format!("{s:.3}")
}

/// `eprintln!` that also goes into the log as a warning (for what goes wrong at run time, not test output)
#[macro_export]
macro_rules! elog {
    ($($t:tt)*) => {{
        let s = format!($($t)*);
        eprintln!("{s}");
        $crate::applog::write("warn", "rust", &s);
    }};
}

/// A failed web page process (the window going white or stuck) is written down; WebView2 starts a new one itself.
#[cfg(windows)]
pub fn watch_page(w: &tauri::WebviewWindow) {
    let label = w.label().to_string();
    let _ = w.with_webview(move |pw| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::{ICoreWebView2ProcessFailedEventArgs2, COREWEBVIEW2_PROCESS_FAILED_KIND};
        use webview2_com::ProcessFailedEventHandler;
        use windows_core::Interface;
        let Ok(core) = pw.controller().CoreWebView2() else { return };
        let label = label.clone();
        let handler = ProcessFailedEventHandler::create(Box::new(move |_, args| {
            let mut what = String::from("?");
            if let Some(a) = args {
                let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                if a.ProcessFailedKind(&mut kind).is_ok() {
                    what = match kind.0 {
                        0 => "the browser process ended".into(),
                        1 => "the page's process ended".into(),
                        2 => "the page stopped answering".into(),
                        3 => "a frame's process ended".into(),
                        4 => "a utility process ended".into(),
                        5 => "the sandbox helper ended".into(),
                        6 => "the graphics process ended".into(),
                        k => format!("process kind {k} ended"),
                    };
                }
                if let Ok(a2) = a.cast::<ICoreWebView2ProcessFailedEventArgs2>() {
                    let mut code = 0i32;
                    if a2.ExitCode(&mut code).is_ok() && code != 0 {
                        what.push_str(&format!(", exit code {code:#x}"));
                    }
                }
            }
            write("error", "webview", &format!("{label}: {what}"));
            Ok(())
        }));
        let mut token = 0i64;
        let _ = core.add_ProcessFailed(&handler, &mut token);
    });
}

#[derive(Deserialize)]
pub struct Entry {
    level: String,
    from: String,
    msg: String,
}

#[tauri::command]
pub fn log_write(entries: Vec<Entry>) {
    let mut g = lock();
    for e in entries.iter().take(200) {
        put(&mut g, &e.level, &e.from, &e.msg);
    }
}

/// The last `max` bytes of the log (the older file first when the current one is short), from a line's start.
#[tauri::command]
pub fn log_read(max: Option<usize>) -> String {
    let max = max.unwrap_or(256 << 10).clamp(1 << 10, 4 << 20);
    let Some(path) = lock().as_ref().map(|l| l.path.clone()) else { return String::new() };
    let cur = std::fs::read(&path).unwrap_or_default();
    let mut all = if cur.len() < max { std::fs::read(old_of(&path)).unwrap_or_default() } else { Vec::new() };
    all.extend_from_slice(&cur);
    let mut from = all.len().saturating_sub(max);
    if from > 0 {
        from = all[from..].iter().position(|&b| b == b'\n').map(|i| from + i + 1).unwrap_or(all.len());
    }
    String::from_utf8_lossy(&all[from..]).into_owned()
}

#[derive(Serialize)]
pub struct Info {
    path: String,
    size: u64,
}

#[tauri::command]
pub fn log_info() -> Info {
    let g = lock();
    let path = g.as_ref().map(|l| l.path.clone()).unwrap_or_default();
    let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0) + std::fs::metadata(old_of(&path)).map(|m| m.len()).unwrap_or(0);
    Info { path: path.to_string_lossy().into_owned(), size }
}

/// Empties the log (both files).
#[tauri::command]
pub fn log_clear() -> Result<(), String> {
    let mut g = lock();
    let Some(l) = g.as_mut() else { return Ok(()) };
    l.file = None;
    l.size = 0;
    let _ = std::fs::remove_file(old_of(&l.path));
    std::fs::write(&l.path, b"").map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    #[test]
    fn writes_turns_over_and_reads_back() {
        let dir = std::env::temp_dir().join(format!("nv-applog-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        super::init(&dir);
        super::write("error", "test", "first\nsecond line");
        let s = super::log_read(None);
        assert!(s.contains("ERROR [test] first\n      second line"), "{s}");
        // past the limit the file is moved aside, and reading still gives the end of both
        let big = "x".repeat(3000);
        for _ in 0..800 {
            super::write("info", "test", &big);
        }
        super::write("warn", "test", "last");
        assert!(super::old_of(&dir.join("nekormedia-dev.log")).exists() || super::old_of(&dir.join("nekormedia.log")).exists());
        let s = super::log_read(Some(10_000));
        assert!(s.trim_end().ends_with("[test] last"), "{}", &s[s.len().saturating_sub(200)..]);
        assert!(s.lines().next().unwrap().len() > 20, "starts at a line");
        super::log_clear().unwrap();
        assert!(super::log_read(None).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
