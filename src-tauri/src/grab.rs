//! The Player and Downloader tabs: music folders scanned for audio files, web requests, and downloads run by curl
//! (the curl.exe that ships with Windows 10+, so no TLS stack is compiled in) or by yt-dlp (found next to the
//! program, in the app's tools folder or on PATH; never bundled, the tab asks before fetching it).
//!
//! Every download is a job with its own id: its output lines go to the page as "grab-line" events, its end as
//! "grab-end". A job is stopped through its process id (taskkill /T, so yt-dlp's ffmpeg goes with it), never by
//! program name.
use serde::Serialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

const NO_WINDOW: u32 = 0x0800_0000;
const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
/// Danbooru's API asks programs to name themselves (a browser's name gets Cloudflare's challenge page).
const APP_UA: &str = "NekoVideo/1.0 (desktop video editor)";

/// The User-Agent for an address: the program's own for Danbooru, a browser's elsewhere.
fn agent_for(url: &str) -> &'static str {
    let host = url.split("://").nth(1).unwrap_or("").split(['/', '?', '#']).next().unwrap_or("").split(':').next().unwrap_or("").to_ascii_lowercase();
    if host == "donmai.us" || host.ends_with(".donmai.us") {
        APP_UA
    } else {
        UA
    }
}

/// A speed limit curl and yt-dlp understand ("500K", "2M"); anything else is refused.
fn check_rate(rate: &str) -> Result<(), String> {
    let digits = rate.trim_end_matches(['K', 'k', 'M', 'm', 'G', 'g']);
    let ok = !digits.is_empty() && digits.len() <= 6 && digits.chars().all(|c| c.is_ascii_digit()) && rate.len() - digits.len() <= 1;
    if ok {
        Ok(())
    } else {
        Err(format!("not a speed limit: {rate}"))
    }
}

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

pub(crate) fn quiet(cmd: &mut Command) {
    #[cfg(windows)]
    cmd.creation_flags(NO_WINDOW);
    cmd.stdin(Stdio::null());
}

fn check_url(url: &str) -> Result<(), String> {
    let ok = (url.starts_with("https://") || url.starts_with("http://")) && !url.chars().any(|c| c.is_whitespace() || c.is_control());
    if ok {
        Ok(())
    } else {
        Err("not a web address".into())
    }
}

// ------------------------------------------------------------ music folders

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioFile {
    pub path: String,
    pub size: u64,
    /// milliseconds since the Unix epoch
    pub modified: f64,
}

/// Files under `dirs` (recursively) whose extension is in `exts`; hidden and system folders are skipped, each file
/// once, at most `max`.
pub fn scan(dirs: &[String], exts: &[String], max: usize) -> Vec<AudioFile> {
    let exts: HashSet<String> = exts.iter().map(|e| e.trim_start_matches('.').to_ascii_lowercase()).collect();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for root in dirs {
        let mut stack = vec![PathBuf::from(root)];
        while let Some(d) = stack.pop() {
            let Ok(rd) = std::fs::read_dir(&d) else { continue };
            for e in rd.flatten() {
                let name = e.file_name().to_string_lossy().into_owned();
                let Ok(ft) = e.file_type() else { continue };
                if ft.is_dir() {
                    if !name.starts_with('.') && !name.starts_with('$') {
                        stack.push(e.path());
                    }
                    continue;
                }
                let ext = Path::new(&name).extension().map(|x| x.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
                if !exts.contains(&ext) {
                    continue;
                }
                let path = e.path().to_string_lossy().into_owned();
                if !seen.insert(path.to_lowercase()) {
                    continue;
                }
                let Ok(md) = e.metadata() else { continue };
                let modified = md.modified().ok().and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as f64).unwrap_or(0.0);
                out.push(AudioFile { path, size: md.len(), modified });
                if out.len() >= max {
                    return out;
                }
            }
        }
    }
    out
}

// ------------------------------------------------------------ tools

fn find_exe(app: &AppHandle, name: &str) -> Option<PathBuf> {
    let file = if cfg!(windows) { format!("{name}.exe") } else { name.to_string() };
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(d) = std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf)) {
        dirs.push(d);
    }
    if let Ok(d) = tools_dir(app) {
        dirs.push(d);
    }
    if let Some(paths) = std::env::var_os("PATH") {
        dirs.extend(std::env::split_paths(&paths));
    }
    dirs.into_iter().map(|d| d.join(&file)).find(|p| p.is_file())
}

fn tools_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_local_data_dir().map_err(err)?.join("tools"))
}

/// yt-dlp: the copy the user pointed to (kept in tools\ytdlp-path.txt), else the usual places.
fn find_ytdlp(app: &AppHandle) -> Option<PathBuf> {
    let own = tools_dir(app).ok().and_then(|d| std::fs::read_to_string(d.join("ytdlp-path.txt")).ok()).map(|s| PathBuf::from(s.trim()));
    own.filter(|p| p.is_file()).or_else(|| find_exe(app, "yt-dlp"))
}

/// Remembers the user's own yt-dlp.exe ("" forgets it). Only a file named yt-dlp*.exe is taken.
#[tauri::command]
pub fn grab_set_ytdlp(app: AppHandle, path: String) -> Result<(), String> {
    let dir = tools_dir(&app)?;
    let file = dir.join("ytdlp-path.txt");
    if path.trim().is_empty() {
        let _ = std::fs::remove_file(file);
        return Ok(());
    }
    let p = PathBuf::from(path.trim());
    let name = p.file_name().map(|n| n.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    if !p.is_file() || !name.starts_with("yt-dlp") || !name.ends_with(".exe") {
        return Err("not a yt-dlp.exe file".into());
    }
    std::fs::create_dir_all(&dir).map_err(err)?;
    std::fs::write(file, p.to_string_lossy().as_bytes()).map_err(err)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tools {
    pub ytdlp: Option<String>,
    pub ytdlp_version: Option<String>,
    pub ffmpeg: Option<String>,
    /// where the tab puts yt-dlp when the user agrees to fetch it
    pub tools_dir: String,
    pub music_dir: String,
    pub downloads_dir: String,
}

#[tauri::command]
pub async fn grab_tools(app: AppHandle) -> Result<Tools, String> {
    let tools = tools_dir(&app)?.to_string_lossy().into_owned();
    let music = app.path().audio_dir().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    let downloads = app.path().download_dir().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    let ytdlp = find_ytdlp(&app);
    tauri::async_runtime::spawn_blocking(move || {
        let version = ytdlp.as_ref().and_then(|p| {
            let mut c = Command::new(p);
            quiet(&mut c);
            c.arg("--version").output().ok().filter(|o| o.status.success()).map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        });
        Tools {
            ytdlp: ytdlp.map(|p| p.to_string_lossy().into_owned()),
            ytdlp_version: version,
            ffmpeg: crate::ffmpeg::ffmpeg_path().map(|p| p.to_string_lossy().into_owned()),
            tools_dir: tools,
            music_dir: music,
            downloads_dir: downloads,
        }
    })
    .await
    .map_err(err)
}

#[tauri::command]
pub async fn grab_scan(dirs: Vec<String>, exts: Vec<String>) -> Vec<AudioFile> {
    tauri::async_runtime::spawn_blocking(move || scan(&dirs, &exts, 50_000)).await.unwrap_or_default()
}

// ------------------------------------------------------------ web requests

/// A page or an API answer as text (searches: the page cannot ask other sites itself).
#[tauri::command]
pub async fn grab_get(url: String, referer: String) -> Result<String, String> {
    check_url(&url)?;
    if !referer.is_empty() {
        check_url(&referer)?;
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut c = Command::new("curl.exe");
        quiet(&mut c);
        c.args(["-L", "--fail", "-sS", "-g", "--compressed", "--max-time", "40", "--max-filesize", "41943040", "-A", agent_for(&url)]);
        c.args(["-H", "Accept-Language: en-US,en;q=0.8"]);
        if !referer.is_empty() {
            c.args(["-e", &referer]);
        }
        c.arg("--url").arg(&url);
        let out = c.stdout(Stdio::piped()).stderr(Stdio::piped()).output().map_err(|e| format!("curl.exe: {e}"))?;
        if !out.status.success() {
            return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
        }
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    })
    .await
    .map_err(err)?
}

/// Up to `len` bytes of a file from `offset` (the Player reads tags and cover pictures this way).
#[tauri::command]
pub async fn grab_read(path: String, offset: u64, len: u64) -> Result<tauri::ipc::Response, String> {
    use std::io::{Seek, SeekFrom};
    tauri::async_runtime::spawn_blocking(move || {
        let mut f = std::fs::File::open(&path).map_err(err)?;
        f.seek(SeekFrom::Start(offset)).map_err(err)?;
        let mut buf = Vec::new();
        f.take(len.min(32 << 20)).read_to_end(&mut buf).map_err(err)?;
        Ok(tauri::ipc::Response::new(buf))
    })
    .await
    .map_err(err)?
}

// ------------------------------------------------------------ jobs

struct JobHandle {
    pid: u32,
    cancel: Arc<AtomicBool>,
    /// paused: the part file stays for a later resume
    keep: Arc<AtomicBool>,
}

fn jobs() -> &'static Mutex<HashMap<String, JobHandle>> {
    static J: OnceLock<Mutex<HashMap<String, JobHandle>>> = OnceLock::new();
    J.get_or_init(Default::default)
}

#[derive(Clone, Serialize)]
struct JobLine {
    id: String,
    line: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct JobEnd {
    id: String,
    ok: bool,
    cancelled: bool,
    paused: bool,
    error: String,
}

/// Splits a stream into lines on \r and \n (curl redraws its meter with \r) and hands each non-empty one over.
fn pump(mut r: impl Read + Send + 'static, mut f: impl FnMut(String) + Send + 'static) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        let mut cur: Vec<u8> = Vec::new();
        loop {
            let n = match r.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            for &b in &buf[..n] {
                if b == b'\r' || b == b'\n' {
                    if !cur.is_empty() {
                        f(String::from_utf8_lossy(&cur).into_owned());
                        cur.clear();
                    }
                } else {
                    cur.push(b);
                }
            }
        }
        if !cur.is_empty() {
            f(String::from_utf8_lossy(&cur).into_owned());
        }
    })
}

/// Stops a process and its children by process id.
pub(crate) fn kill_tree(pid: u32) {
    #[cfg(windows)]
    {
        let mut c = Command::new("taskkill");
        quiet(&mut c);
        let _ = c.args(["/PID", &pid.to_string(), "/T", "/F"]).stdout(Stdio::null()).stderr(Stdio::null()).status();
    }
    #[cfg(not(windows))]
    {
        let _ = Command::new("kill").arg(pid.to_string()).status();
    }
}

/// `path`, or "name (2).ext"… when a file is already there.
fn free_path(path: &Path) -> PathBuf {
    if !path.exists() {
        return path.to_path_buf();
    }
    let stem = path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let ext = path.extension().map(|s| format!(".{}", s.to_string_lossy())).unwrap_or_default();
    let dir = path.parent().map(Path::to_path_buf).unwrap_or_default();
    (2..10_000).map(|n| dir.join(format!("{stem} ({n}){ext}"))).find(|p| !p.exists()).unwrap_or_else(|| path.to_path_buf())
}

/// Runs a job's process in the background: its lines become events; `part` (a plain download) is watched for its
/// size and renamed to `dst` when the process succeeds.
fn run_job(app: AppHandle, id: String, mut cmd: Command, part: Option<(PathBuf, PathBuf)>) -> Result<(), String> {
    if jobs().lock().unwrap().contains_key(&id) {
        return Err("this download is already running".into());
    }
    quiet(&mut cmd);
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(err)?;
    let cancel = Arc::new(AtomicBool::new(false));
    let keep = Arc::new(AtomicBool::new(false));
    jobs().lock().unwrap().insert(id.clone(), JobHandle { pid: child.id(), cancel: cancel.clone(), keep: keep.clone() });
    let tail: Arc<Mutex<VecDeque<String>>> = Arc::default();
    let line_sink = |app: AppHandle, id: String, tail: Arc<Mutex<VecDeque<String>>>| {
        move |line: String| {
            {
                let mut t = tail.lock().unwrap();
                t.push_back(line.clone());
                if t.len() > 30 {
                    t.pop_front();
                }
            }
            let _ = app.emit("grab-line", JobLine { id: id.clone(), line });
        }
    };
    let out = child.stdout.take().map(|o| pump(o, line_sink(app.clone(), id.clone(), tail.clone())));
    let errs = child.stderr.take().map(|e| pump(e, line_sink(app.clone(), id.clone(), tail.clone())));
    std::thread::spawn(move || {
        let mut last_size = Instant::now();
        let status = loop {
            match child.try_wait() {
                Ok(Some(st)) => break Some(st),
                Ok(None) => {}
                Err(_) => break None,
            }
            if let Some((p, _)) = &part {
                if last_size.elapsed() > Duration::from_millis(500) {
                    last_size = Instant::now();
                    if let Ok(md) = std::fs::metadata(p) {
                        let _ = app.emit("grab-line", JobLine { id: id.clone(), line: format!("NVSIZE {}", md.len()) });
                    }
                }
            }
            std::thread::sleep(Duration::from_millis(100));
        };
        if let Some(h) = out {
            let _ = h.join();
        }
        if let Some(h) = errs {
            let _ = h.join();
        }
        jobs().lock().unwrap().remove(&id);
        let cancelled = cancel.load(Ordering::SeqCst);
        let paused = keep.load(Ordering::SeqCst);
        let mut ok = !cancelled && status.is_some_and(|s| s.success());
        let mut error = String::new();
        if let Some((p, dst)) = &part {
            if ok {
                let dst = free_path(dst);
                match std::fs::rename(p, &dst) {
                    Ok(()) => {
                        let _ = app.emit("grab-line", JobLine { id: id.clone(), line: format!("NVFILE {}", dst.to_string_lossy()) });
                    }
                    Err(e) => {
                        ok = false;
                        error = e.to_string();
                    }
                }
            } else if !paused {
                let _ = std::fs::remove_file(p);
            }
        }
        if !ok && !cancelled && error.is_empty() {
            let t = tail.lock().unwrap();
            error = t.iter().rev().find(|l| l.contains("ERROR") || l.starts_with("curl:")).or(t.back()).cloned().unwrap_or_default();
        }
        let _ = app.emit("grab-end", JobEnd { id, ok, cancelled, paused, error });
    });
    Ok(())
}

/// A plain download of `url` into `path` (a free name is chosen when the file is there, unless `overwrite`).
/// `resume` goes on from a paused download's part file; `rate` limits the speed ("" = no limit).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn grab_fetch(app: AppHandle, id: String, url: String, path: String, referer: String, overwrite: bool, resume: bool, rate: String) -> Result<(), String> {
    check_url(&url)?;
    if !rate.is_empty() {
        check_rate(&rate)?;
    }
    if !referer.is_empty() {
        check_url(&referer)?;
    }
    let dst = PathBuf::from(&path);
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent).map_err(err)?;
    }
    if overwrite {
        let _ = std::fs::remove_file(&dst);
    }
    let part = PathBuf::from(format!("{path}.{id}.part"));
    let resume = resume && part.is_file();
    if !resume {
        let _ = std::fs::remove_file(&part);
    }
    let mut c = Command::new("curl.exe");
    // no -s: curl's progress meter is what the tab reads
    c.args(["-L", "--fail", "-S", "-g", "--retry", "2", "--connect-timeout", "20", "-A", agent_for(&url)]);
    if !referer.is_empty() {
        c.args(["-e", &referer]);
    }
    if resume {
        // the meter then counts from here: the tab adds this to it
        let from = std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
        let _ = app.emit("grab-line", JobLine { id: id.clone(), line: format!("NVRESUME {from}") });
        c.args(["-C", "-"]);
    }
    if !rate.is_empty() {
        c.args(["--limit-rate", &rate]);
    }
    c.arg("-o").arg(&part).arg("--url").arg(&url);
    run_job(app, id, c, Some((part, dst)))
}

/// Arguments that would let yt-dlp run other programs or load code are refused.
fn safe_args(args: &[String]) -> Result<(), String> {
    const NO: [&str; 5] = ["--exec", "--netrc-cmd", "--use-postprocessor", "--plugin-dirs", "--config-location"];
    match args.iter().find(|a| NO.iter().any(|n| a.as_str() == *n || a.starts_with(&format!("{n}=")) || (*n == "--exec" && a.starts_with("--exec")))) {
        Some(a) => Err(format!("refused yt-dlp option {a}")),
        None => Ok(()),
    }
}

fn ytdlp_cmd(app: &AppHandle, args: &[String]) -> Result<Command, String> {
    safe_args(args)?;
    let exe = find_ytdlp(app).ok_or("yt-dlp not found")?;
    let mut c = Command::new(exe);
    // Python's output in UTF-8 (titles in any language), not the console's code page
    c.env("PYTHONIOENCODING", "utf-8").env("PYTHONUTF8", "1");
    c.arg("--ignore-config");
    if let Some(ff) = crate::ffmpeg::ffmpeg_path() {
        c.arg("--ffmpeg-location").arg(ff);
    }
    c.args(args);
    Ok(c)
}

/// A yt-dlp download (or update) as a job.
#[tauri::command]
pub fn grab_ytdlp(app: AppHandle, id: String, args: Vec<String>) -> Result<(), String> {
    let c = ytdlp_cmd(&app, &args)?;
    run_job(app, id, c, None)
}

/// yt-dlp run to its end with its standard output returned (-J: what an address or a search holds). Stopped after
/// two minutes.
#[tauri::command]
pub async fn grab_ytdlp_json(app: AppHandle, args: Vec<String>) -> Result<String, String> {
    let mut c = ytdlp_cmd(&app, &args)?;
    tauri::async_runtime::spawn_blocking(move || {
        quiet(&mut c);
        let mut child = c.stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().map_err(err)?;
        let mut so = child.stdout.take().ok_or("no output")?;
        let mut se = child.stderr.take().ok_or("no output")?;
        let o = std::thread::spawn(move || {
            let mut v = Vec::new();
            let _ = so.read_to_end(&mut v);
            v
        });
        let e = std::thread::spawn(move || {
            let mut v = Vec::new();
            let _ = se.read_to_end(&mut v);
            v
        });
        let t0 = Instant::now();
        let status = loop {
            if let Some(st) = child.try_wait().map_err(err)? {
                break st;
            }
            if t0.elapsed() > Duration::from_secs(120) {
                kill_tree(child.id());
                let _ = child.wait();
                return Err("yt-dlp took too long".into());
            }
            std::thread::sleep(Duration::from_millis(50));
        };
        let out = o.join().unwrap_or_default();
        let errs = e.join().unwrap_or_default();
        if !status.success() {
            let msg = String::from_utf8_lossy(&errs);
            return Err(msg.lines().rev().find(|l| l.contains("ERROR")).or(msg.lines().last()).unwrap_or("yt-dlp failed").trim().to_string());
        }
        Ok(String::from_utf8_lossy(&out).into_owned())
    })
    .await
    .map_err(err)?
}

/// Stops a job (its process and the processes it started).
#[tauri::command]
pub fn grab_cancel(id: String) {
    let h = jobs().lock().unwrap().get(&id).map(|h| (h.pid, h.cancel.clone()));
    if let Some((pid, cancel)) = h {
        cancel.store(true, Ordering::SeqCst);
        kill_tree(pid);
    }
}

/// Pauses a job: its process stops, its part file stays (curl goes on with -C -, yt-dlp by itself).
#[tauri::command]
pub fn grab_pause(id: String) {
    let h = jobs().lock().unwrap().get(&id).map(|h| (h.pid, h.cancel.clone(), h.keep.clone()));
    if let Some((pid, cancel, keep)) = h {
        keep.store(true, Ordering::SeqCst);
        cancel.store(true, Ordering::SeqCst);
        kill_tree(pid);
    }
}

/// Stops every running job (when the app closes).
pub fn cancel_all() {
    let all: Vec<(u32, Arc<AtomicBool>)> = jobs().lock().unwrap().values().map(|h| (h.pid, h.cancel.clone())).collect();
    for (pid, cancel) in all {
        cancel.store(true, Ordering::SeqCst);
        kill_tree(pid);
    }
}

// ------------------------------------------------------------ moving the Player's downloads to another folder

/// Every file under `dir` (its subfolders too).
fn walk_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        match e.file_type() {
            Ok(t) if t.is_dir() => walk_files(&p, out),
            Ok(t) if t.is_file() => out.push(p),
            _ => {}
        }
    }
}

#[derive(Serialize)]
pub struct DirSize {
    files: u64,
    bytes: u64,
}

/// How many files a folder holds (its subfolders too), and how big they are together.
#[tauri::command]
pub async fn grab_dir_size(dir: String) -> DirSize {
    tauri::async_runtime::spawn_blocking(move || {
        let mut v = Vec::new();
        walk_files(Path::new(&dir), &mut v);
        DirSize { files: v.len() as u64, bytes: v.iter().filter_map(|p| p.metadata().ok()).map(|m| m.len()).sum() }
    })
    .await
    .unwrap_or(DirSize { files: 0, bytes: 0 })
}

static MOVE_STOP: AtomicBool = AtomicBool::new(false);

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct MoveProgress {
    done: u64,
    total: u64,
    bytes: u64,
    total_bytes: u64,
    file: String,
}

#[derive(Serialize)]
pub struct Moved {
    from: String,
    to: String,
}

#[derive(Serialize)]
pub struct MoveResult {
    /// every file now at its new place (old path, new path)
    moved: Vec<Moved>,
    /// copied, but the original could not be removed (held open by another program): it is in both places
    kept: Vec<String>,
    /// not moved (still at the old place)
    failed: Vec<String>,
    error: String,
    stopped: bool,
}

/// `dst` with ".nvmove" added: the copy is written there and renamed when whole.
fn part_of(dst: &Path) -> PathBuf {
    let mut s = dst.as_os_str().to_owned();
    s.push(".nvmove");
    PathBuf::from(s)
}

/// One file moved: renamed when it stays on its disk; else copied (whole, its size checked, its time kept) and the
/// original removed. Ok(false): the copy is there but the original could not be removed.
fn move_file(src: &Path, dst: &Path) -> std::io::Result<bool> {
    if std::fs::rename(src, dst).is_ok() {
        return Ok(true);
    }
    let part = part_of(dst);
    let copied = std::fs::copy(src, &part).and_then(|n| {
        let want = src.metadata()?.len();
        if n == want && part.metadata()?.len() == want {
            Ok(())
        } else {
            Err(std::io::Error::other("the copy came out short"))
        }
    });
    if let Err(e) = copied.and_then(|_| std::fs::rename(&part, dst)) {
        let _ = std::fs::remove_file(&part);
        return Err(e);
    }
    Ok(std::fs::remove_file(src).is_ok())
}

/// Removes the empty folders under `dir`, and `dir` itself when it ends up empty.
fn remove_empty(dir: &Path) {
    if let Ok(rd) = std::fs::read_dir(dir) {
        for e in rd.flatten() {
            if e.file_type().is_ok_and(|t| t.is_dir()) {
                remove_empty(&e.path());
            }
        }
    }
    let _ = std::fs::remove_dir(dir);
}

/// Moves everything in `from` (subfolders kept) into `to`, file by file, telling the page how far it is
/// ("move-progress"). A name taken at the new place gets a free one, unless the file there is the same size (a move
/// stopped half way and started again): then the original goes. A full disk stops it; so does grab_move_stop.
#[tauri::command]
pub async fn grab_move_dir(app: AppHandle, from: String, to: String) -> Result<MoveResult, String> {
    let from = PathBuf::from(from);
    let to = PathBuf::from(to);
    if !from.is_dir() {
        return Err(format!("not a folder: {}", from.display()));
    }
    std::fs::create_dir_all(&to).map_err(err)?;
    let canon = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let (cf, ct) = (canon(&from), canon(&to));
    if cf == ct || ct.starts_with(&cf) {
        return Err("the new folder is the old one, or inside it".into());
    }
    MOVE_STOP.store(false, Ordering::SeqCst);
    tauri::async_runtime::spawn_blocking(move || {
        let mut files = Vec::new();
        walk_files(&from, &mut files);
        let sizes: Vec<u64> = files.iter().map(|p| p.metadata().map(|m| m.len()).unwrap_or(0)).collect();
        let total = files.len() as u64;
        let total_bytes: u64 = sizes.iter().sum();
        let mut res = MoveResult { moved: Vec::new(), kept: Vec::new(), failed: Vec::new(), error: String::new(), stopped: false };
        let mut bytes = 0u64;
        let mut told = Instant::now() - Duration::from_secs(1);
        let tell = |done: u64, bytes: u64, file: &str| {
            let _ = app.emit("move-progress", MoveProgress { done, total, bytes, total_bytes, file: file.to_string() });
        };
        for (i, src) in files.iter().enumerate() {
            if MOVE_STOP.load(Ordering::SeqCst) {
                res.stopped = true;
                break;
            }
            let rel = src.strip_prefix(&from).unwrap_or(src);
            let name = rel.to_string_lossy().into_owned();
            if told.elapsed() >= Duration::from_millis(150) {
                tell(i as u64, bytes, &name);
                told = Instant::now();
            }
            let want = to.join(rel);
            if let Some(d) = want.parent() {
                if let Err(e) = std::fs::create_dir_all(d) {
                    res.error = e.to_string();
                    res.failed.push(src.to_string_lossy().into_owned());
                    continue;
                }
            }
            let same = want.metadata().is_ok_and(|m| m.is_file() && m.len() == sizes[i]);
            let dst = if same { want.clone() } else { free_path(&want) };
            let result = if same { Ok(std::fs::remove_file(src).is_ok()) } else { move_file(src, &dst) };
            match result {
                Ok(removed) => {
                    res.moved.push(Moved { from: src.to_string_lossy().into_owned(), to: dst.to_string_lossy().into_owned() });
                    if !removed {
                        res.kept.push(src.to_string_lossy().into_owned());
                    }
                    bytes += sizes[i];
                }
                Err(e) => {
                    res.failed.push(src.to_string_lossy().into_owned());
                    let full = matches!(e.raw_os_error(), Some(39) | Some(112)) || e.kind() == std::io::ErrorKind::StorageFull;
                    res.error = e.to_string();
                    if full {
                        res.failed.extend(files[i + 1..].iter().map(|p| p.to_string_lossy().into_owned()));
                        break;
                    }
                }
            }
        }
        tell(res.moved.len() as u64, bytes, "");
        remove_empty(&from);
        res
    })
    .await
    .map_err(err)
}

/// Stops a move after the file it is on.
#[tauri::command]
pub fn grab_move_stop() {
    MOVE_STOP.store(true, Ordering::SeqCst);
}

#[cfg(test)]
mod tests {
    #[test]
    fn scans_audio_recursively() {
        let root = std::env::temp_dir().join(format!("nv_grab_{}", std::process::id()));
        let deep = root.join("Album").join("CD1");
        std::fs::create_dir_all(&deep).unwrap();
        std::fs::create_dir_all(root.join(".hidden")).unwrap();
        std::fs::write(deep.join("01 Song.MP3"), b"x").unwrap();
        std::fs::write(root.join("cover.jpg"), b"x").unwrap();
        std::fs::write(root.join(".hidden").join("x.mp3"), b"x").unwrap();
        let r = super::scan(&[root.to_string_lossy().into_owned(), root.to_string_lossy().into_owned()], &["mp3".into(), ".flac".into()], 100);
        assert_eq!(r.len(), 1, "one file, once, hidden folders skipped");
        assert!(r[0].path.ends_with("01 Song.MP3"));
        std::fs::remove_dir_all(root).ok();
    }

    #[test]
    fn refuses_exec_options() {
        assert!(super::safe_args(&["--exec".into(), "calc".into()]).is_err());
        assert!(super::safe_args(&["--exec-before-download".into(), "x".into()]).is_err());
        assert!(super::safe_args(&["--use-postprocessor=X".into()]).is_err());
        assert!(super::safe_args(&["-x".into(), "--audio-format".into(), "mp3".into(), "--".into(), "https://youtu.be/x".into()]).is_ok());
    }

    #[test]
    fn free_path_numbers() {
        let d = std::env::temp_dir().join(format!("nv_free_{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("a.txt"), b"x").unwrap();
        assert!(super::free_path(&d.join("a.txt")).ends_with("a (2).txt"));
        assert!(super::free_path(&d.join("b.txt")).ends_with("b.txt"));
        std::fs::remove_dir_all(d).ok();
    }

    #[test]
    fn agents_and_rates() {
        assert_eq!(super::agent_for("https://danbooru.donmai.us/posts.json?tags=cat"), super::APP_UA);
        assert_eq!(super::agent_for("https://cdn.donmai.us/original/a.jpg"), super::APP_UA);
        assert_eq!(super::agent_for("https://notdonmai.us/x"), super::UA);
        assert_eq!(super::agent_for("https://gelbooru.com/index.php"), super::UA);
        assert!(super::check_rate("500K").is_ok() && super::check_rate("2M").is_ok() && super::check_rate("1024").is_ok());
        assert!(super::check_rate("").is_err() && super::check_rate("5MM").is_err() && super::check_rate("1;rm").is_err() && super::check_rate("K").is_err());
    }

    #[test]
    fn urls_checked() {
        assert!(super::check_url("https://gelbooru.com/index.php?tags=a b").is_err());
        assert!(super::check_url("file:///C:/x").is_err());
        assert!(super::check_url("https://archive.org/x").is_ok());
    }
}
