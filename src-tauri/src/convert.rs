//! The Converter tab's ffmpeg work: video and sound to other formats, compression to a size, GIFs and still frames.
//! Pictures and office files are turned by the page with the app's own decoders and writers; this module also finds
//! the files in dropped folders, chooses names that never overwrite, and gives the page frames to preview.
//!
//! Each job has its own id: its progress goes to the page as "convert-progress" events, its end as "convert-end". A
//! job is stopped through its ffmpeg's process id, and what it had written is deleted.
use crate::{ffmpeg, media};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, Emitter};

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

// ------------------------------------------------------------ names and files

/// `path`, or "name (2).ext", "name (3).ext"… when a file is there already (never overwrite).
pub fn free_path(path: &Path) -> PathBuf {
    if !path.exists() {
        return path.to_path_buf();
    }
    let stem = path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let ext = path.extension().map(|s| format!(".{}", s.to_string_lossy())).unwrap_or_default();
    let dir = path.parent().map(Path::to_path_buf).unwrap_or_default();
    (2..100_000).map(|n| dir.join(format!("{stem} ({n}){ext}"))).find(|p| !p.exists()).unwrap_or_else(|| path.to_path_buf())
}

/// A free name for `path`, kept for the caller by an empty file there (two jobs never pick the same one).
pub fn reserve(path: &str) -> Result<PathBuf, String> {
    let want = Path::new(path);
    if let Some(dir) = want.parent() {
        if !dir.as_os_str().is_empty() && !dir.is_dir() {
            return Err(format!("no folder {}", dir.display()));
        }
    }
    static LOCK: Mutex<()> = Mutex::new(());
    let _g = LOCK.lock().unwrap();
    for _ in 0..20 {
        let p = free_path(want);
        // create_new: if another program made it in between, the next free name is taken
        if std::fs::OpenOptions::new().write(true).create_new(true).open(&p).is_ok() {
            return Ok(p);
        }
    }
    Err(format!("cannot write next to {path}"))
}

#[tauri::command]
pub fn convert_free_path(path: String) -> Result<String, String> {
    reserve(&path).map(|p| p.to_string_lossy().into_owned())
}

#[derive(Serialize)]
pub struct Item {
    path: String,
    name: String,
    size: u64,
}

fn walk(p: &Path, out: &mut Vec<Item>, depth: u32) {
    if out.len() >= 5000 {
        return;
    }
    if p.is_dir() {
        if depth > 12 {
            return;
        }
        let Ok(rd) = std::fs::read_dir(p) else { return };
        let mut kids: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
        kids.sort();
        for k in kids {
            walk(&k, out, depth + 1);
        }
    } else if let Ok(md) = std::fs::metadata(p) {
        if md.is_file() {
            let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            // the system's and the app's own leftovers
            if name.starts_with("~$") || name.eq_ignore_ascii_case("desktop.ini") || name.eq_ignore_ascii_case("thumbs.db") || name.ends_with(".nvtmp") {
                return;
            }
            out.push(Item { path: p.to_string_lossy().into_owned(), name, size: md.len() });
        }
    }
}

/// The files of what was dropped or picked: files as they are, folders with everything in them (5000 at most).
#[tauri::command]
pub async fn convert_expand(paths: Vec<String>) -> Vec<Item> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut out = Vec::new();
        for p in paths {
            walk(Path::new(&p), &mut out, 0);
        }
        out
    })
    .await
    .unwrap_or_default()
}

const TEMP_PREFIX: &str = "nekor-conv-";
/// A new empty folder for a job's temporary files (an animated WebP's frames).
#[tauri::command]
pub fn convert_temp_dir() -> Result<String, String> {
    static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    let n = N.fetch_add(1, Ordering::SeqCst);
    let d = std::env::temp_dir().join(format!("{TEMP_PREFIX}{}-{n}", std::process::id()));
    std::fs::create_dir_all(&d).map_err(err)?;
    Ok(d.to_string_lossy().into_owned())
}
/// Removes a folder convert_temp_dir made (and nothing else).
#[tauri::command]
pub fn convert_drop_temp(dir: String) {
    let d = Path::new(&dir);
    let ours = d.parent() == Some(std::env::temp_dir().as_path()) && d.file_name().is_some_and(|n| n.to_string_lossy().starts_with(TEMP_PREFIX));
    if ours {
        let _ = std::fs::remove_dir_all(d);
    }
}

/// A frame of a video at `sec`, `width` pixels wide, as JPEG bytes (the GIF range's preview).
#[tauri::command]
pub async fn convert_frame(path: String, sec: f64, width: u32) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || -> Result<Vec<u8>, String> {
        let mut c = ffmpeg::ffmpeg().map_err(err)?;
        c.args(["-ss", &format!("{:.3}", sec.max(0.0))]).arg("-i").arg(&path);
        c.args(["-frames:v", "1", "-vf", &format!("scale={}:-2", width.clamp(32, 1920)), "-f", "image2pipe", "-c:v", "mjpeg", "-q:v", "4", "-"]);
        let out = c.stdout(Stdio::piped()).stderr(Stdio::piped()).output().map_err(err)?;
        if out.stdout.is_empty() {
            return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
        }
        Ok(out.stdout)
    })
    .await
    .map_err(err)??;
    Ok(tauri::ipc::Response::new(bytes))
}

// ------------------------------------------------------------ compressing to a size

/// The video bitrate (kbit/s) that makes `mb` megabytes in `dur` seconds with `audio_kbps` of sound, leaving 5% for
/// the container.
pub fn video_kbps(mb: f64, dur: f64, audio_kbps: f64) -> f64 {
    if dur <= 0.0 {
        return 0.0;
    }
    mb * 8.0 * 1024.0 * 1024.0 * 0.95 / dur / 1000.0 - audio_kbps
}

/// The sound for a size: 128 kbit/s stereo, or 64 kbit/s mono when the whole budget is small.
pub fn audio_for(mb: f64, dur: f64) -> (f64, bool) {
    let total = video_kbps(mb, dur, 0.0);
    if total < 600.0 {
        (64.0, true)
    } else {
        (128.0, false)
    }
}

/// Bits a pixel a frame below which H.264 turns to mush: the picture gets smaller first.
const MIN_BPP: f64 = 0.04;

/// The height and frame rate to encode at for `kbps`: the original when it has enough bits per pixel, else 30 fps at
/// most and then 1080, 720, 480 lines (never larger than it was).
pub fn fit_size(w: u32, h: u32, fps: f64, kbps: f64) -> (u32, f64) {
    let fps = if fps > 0.0 { fps } else { 30.0 };
    let bpp = |hh: u32, f: f64| {
        let ww = if h > 0 { w as f64 * hh as f64 / h as f64 } else { hh as f64 * 16.0 / 9.0 };
        kbps * 1000.0 / (ww * hh as f64 * f)
    };
    if h == 0 || bpp(h, fps) >= MIN_BPP {
        return (h, fps);
    }
    let f = fps.min(30.0);
    let mut out = h;
    for hh in [h, 1080, 720, 480] {
        if hh > h {
            continue;
        }
        out = hh;
        if bpp(hh, f) >= MIN_BPP {
            break;
        }
    }
    (out, f)
}

// ------------------------------------------------------------ jobs

#[derive(Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Job {
    /// the file, or a numbered picture pattern (frame_%05d.png) with `seq_fps`
    pub input: String,
    pub seq_fps: Option<f64>,
    /// the frames' folder (convert_temp_dir), removed when the job ends
    pub temp: Option<String>,
    /// where to write: a free name is chosen if a file is there
    pub output: String,
    /// mp4, webm, mkv, mov, gif, webp, mp3, m4a, ogg, opus, flac, wav, png, jpg
    pub format: String,
    /// "compress" (to `target_mb`, an MP4), "frame" (one picture at `start`), or "" for a plain conversion
    pub action: String,
    pub target_mb: Option<f64>,
    pub start: Option<f64>,
    pub end: Option<f64>,
    /// GIF / WebP: frames a second and width
    pub fps: Option<f64>,
    pub width: Option<u32>,
    /// fast, balance, quality
    pub quality: String,
    /// the graphics card's H.264 encoder where there is one
    pub gpu: bool,
}

struct Handle {
    pid: Arc<Mutex<Option<u32>>>,
    cancel: Arc<AtomicBool>,
}
fn jobs() -> &'static Mutex<HashMap<String, Handle>> {
    static J: OnceLock<Mutex<HashMap<String, Handle>>> = OnceLock::new();
    J.get_or_init(Default::default)
}

#[derive(Clone, Serialize)]
struct Progress {
    id: String,
    /// 0..1, or -1 when the length is unknown
    p: f64,
}

#[derive(Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct End {
    id: String,
    ok: bool,
    cancelled: bool,
    /// noAudio, noVideo, tooSmall, noEncoder, failed
    code: String,
    error: String,
    output: String,
    size: u64,
    /// "already": the file was smaller than asked and nothing was written
    note: String,
}

/// What a job knows about its input.
struct Src {
    dur: f64,
    w: u32,
    h: u32,
    fps: f64,
    video: bool,
    audio: bool,
    size: u64,
}

fn kill(pid: u32) {
    #[cfg(windows)]
    {
        let mut c = ffmpeg::command(&PathBuf::from("taskkill"));
        let _ = c.args(["/PID", &pid.to_string(), "/T", "/F"]).stdout(Stdio::null()).stderr(Stdio::null()).status();
    }
    #[cfg(not(windows))]
    {
        let _ = std::process::Command::new("kill").arg(pid.to_string()).status();
    }
}

/// Starts a job in the background; the answer is the file it writes to (an empty one holds the name until then).
#[tauri::command]
pub fn convert_start(app: AppHandle, id: String, job: Job) -> Result<String, String> {
    if jobs().lock().unwrap().contains_key(&id) {
        return Err("this job is already running".into());
    }
    if job.input.is_empty() || job.output.is_empty() {
        return Err("input and output are needed".into());
    }
    let out = reserve(&job.output)?;
    let cancel = Arc::new(AtomicBool::new(false));
    let pid: Arc<Mutex<Option<u32>>> = Arc::default();
    jobs().lock().unwrap().insert(id.clone(), Handle { pid: pid.clone(), cancel: cancel.clone() });
    let out_s = out.to_string_lossy().into_owned();
    std::thread::spawn(move || {
        let emit = |p: f64| {
            let _ = app.emit("convert-progress", Progress { id: id.clone(), p });
        };
        let mut end = run(&emit, &id, &job, &out, &cancel, &pid);
        end.id = id.clone();
        end.cancelled = cancel.load(Ordering::SeqCst);
        if end.cancelled || !end.ok || end.note == "already" {
            end.ok = end.ok && !end.cancelled;
            let _ = std::fs::remove_file(&out);
        } else {
            end.output = out.to_string_lossy().into_owned();
            end.size = std::fs::metadata(&out).map(|m| m.len()).unwrap_or(0);
            if end.size == 0 {
                end.ok = false;
                end.code = "failed".into();
                if end.error.is_empty() {
                    end.error = "nothing was written".into();
                }
                let _ = std::fs::remove_file(&out);
            }
        }
        if !end.ok && !end.cancelled {
            crate::elog!("convert {} → {}: {} {}", job.input, job.format, end.code, end.error);
        }
        if let Some(t) = job.temp.clone() {
            convert_drop_temp(t);
        }
        jobs().lock().unwrap().remove(&id);
        let _ = app.emit("convert-end", end);
    });
    Ok(out_s)
}

#[tauri::command]
pub fn convert_cancel(id: String) {
    let h = jobs().lock().unwrap().get(&id).map(|h| (h.pid.clone(), h.cancel.clone()));
    if let Some((pid, cancel)) = h {
        cancel.store(true, Ordering::SeqCst);
        if let Some(p) = *pid.lock().unwrap() {
            kill(p);
        }
    }
}

/// Stops every job (when the app closes); their unfinished files are deleted by the jobs.
pub fn cancel_all() {
    let all: Vec<String> = jobs().lock().unwrap().keys().cloned().collect();
    for id in all {
        convert_cancel(id);
    }
    // the jobs' threads delete what they wrote once ffmpeg is gone
    std::thread::sleep(std::time::Duration::from_millis(300));
}

fn fail(code: &str, error: impl Into<String>) -> End {
    End { code: code.into(), error: error.into(), ..Default::default() }
}

/// The H.264 encoders on the graphics card that work here (tested once).
fn gpu_h264() -> Option<&'static str> {
    static E: OnceLock<Option<&'static str>> = OnceLock::new();
    *E.get_or_init(|| {
        let ok = ffmpeg::working_encoders();
        ["h264_nvenc", "h264_qsv", "h264_amf"].into_iter().find(|e| ok.iter().any(|x| x == e))
    })
}

fn s<I: IntoIterator<Item = T>, T: ToString>(v: I) -> Vec<String> {
    v.into_iter().map(|x| x.to_string()).collect()
}

fn h264(q: &str, gpu: bool) -> Vec<String> {
    let (preset, crf) = match q {
        "fast" => ("veryfast", 23),
        "quality" => ("slow", 18),
        _ => ("medium", 21),
    };
    match if gpu { gpu_h264() } else { None } {
        Some("h264_nvenc") => s(["-c:v", "h264_nvenc", "-preset", "p5", "-rc", "vbr", "-cq", &(crf + 2).to_string(), "-b:v", "0"]),
        Some("h264_qsv") => s(["-c:v", "h264_qsv", "-global_quality", &(crf + 2).to_string()]),
        Some("h264_amf") => s(["-c:v", "h264_amf", "-rc", "cqp", "-qp_i", &(crf + 1).to_string(), "-qp_p", &(crf + 3).to_string()]),
        _ => s(["-c:v", "libx264", "-preset", preset, "-crf", &crf.to_string()]),
    }
}

/// Width and height made even, as H.264 and VP9 in yuv420p need.
const EVEN: &str = "scale=trunc(iw/2)*2:trunc(ih/2)*2";

/// What a plain conversion runs: ffmpeg's arguments after the input, and a second try when the first fails (MKV:
/// copying the streams first).
// End is only built once per job, so its size doesn't matter
#[allow(clippy::result_large_err)]
fn plain(job: &Job, src: &Src) -> Result<(Vec<String>, Option<Vec<String>>), End> {
    let q = job.quality.as_str();
    let maps_va = |a: &mut Vec<String>| {
        a.extend(s(["-map", "0:v:0"]));
        if src.audio {
            a.extend(s(["-map", "0:a:0"]));
        }
    };
    let need_video = || if src.video { Ok(()) } else { Err(fail("noVideo", "the file has no picture")) };
    let need_audio = || if src.audio { Ok(()) } else { Err(fail("noAudio", "the file has no sound")) };
    let fps = job.fps.unwrap_or(15.0).clamp(1.0, 60.0);
    let width = job.width.unwrap_or(480).clamp(16, 3840);
    let mut a: Vec<String> = Vec::new();
    match job.format.as_str() {
        "mp4" | "mov" => {
            need_video()?;
            maps_va(&mut a);
            a.extend(s(["-vf", EVEN]));
            a.extend(h264(q, job.gpu));
            a.extend(s(["-pix_fmt", "yuv420p"]));
            if src.audio {
                a.extend(s(["-c:a", "aac", "-b:a", "192k"]));
            }
            a.extend(s(["-movflags", "+faststart"]));
        }
        "mkv" => {
            need_video()?;
            let copy = s(["-map", "0", "-c", "copy"]);
            let mut re = Vec::new();
            maps_va(&mut re);
            re.extend(s(["-vf", EVEN]));
            re.extend(h264(q, job.gpu));
            re.extend(s(["-pix_fmt", "yuv420p"]));
            if src.audio {
                re.extend(s(["-c:a", "aac", "-b:a", "192k"]));
            }
            // a sequence of pictures has nothing to copy
            return Ok(if job.seq_fps.is_some() { (re, None) } else { (copy, Some(re)) });
        }
        "webm" => {
            need_video()?;
            maps_va(&mut a);
            let (crf, cpu) = match q {
                "fast" => (36, 5),
                "quality" => (28, 1),
                _ => (32, 3),
            };
            a.extend(s(["-vf", EVEN, "-c:v", "libvpx-vp9", "-b:v", "0", "-crf", &crf.to_string(), "-row-mt", "1", "-deadline", "good", "-cpu-used", &cpu.to_string(), "-pix_fmt", "yuv420p"]));
            if src.audio {
                a.extend(s(["-c:a", "libopus", "-b:a", "128k"]));
            }
        }
        "gif" => {
            need_video()?;
            let f = format!("[0:v]fps={fps},scale={width}:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle");
            a.extend(s(["-filter_complex", &f, "-loop", "0"]));
        }
        "webp" => {
            need_video()?;
            let qv = match q {
                "fast" => 65,
                "quality" => 85,
                _ => 75,
            };
            a.extend(s(["-an", "-vf", &format!("fps={fps},scale={width}:-1:flags=lanczos"), "-c:v", "libwebp_anim", "-lossless", "0", "-q:v", &qv.to_string(), "-loop", "0"]));
        }
        "mp3" | "m4a" | "ogg" | "opus" | "flac" | "wav" => {
            need_audio()?;
            a.extend(s(["-vn", "-map", "0:a:0"]));
            let i = match q {
                "fast" => 0,
                "quality" => 2,
                _ => 1,
            };
            a.extend(match job.format.as_str() {
                "mp3" => s(["-c:a", "libmp3lame", "-q:a", ["4", "2", "0"][i]]),
                "m4a" => s(["-c:a", "aac", "-b:a", ["160k", "192k", "256k"][i]]),
                "ogg" => s(["-c:a", "libvorbis", "-q:a", ["4", "5", "7"][i]]),
                "opus" => s(["-c:a", "libopus", "-b:a", ["96k", "128k", "160k"][i]]),
                "flac" => s(["-c:a", "flac"]),
                _ => s(["-c:a", "pcm_s16le"]),
            });
        }
        "png" | "jpg" => {
            need_video()?;
            a.extend(s(["-map", "0:v:0", "-frames:v", "1", "-update", "1"]));
            if job.format == "jpg" {
                a.extend(s(["-q:v", "2"]));
            }
        }
        f => return Err(fail("failed", format!("cannot make {f} here"))),
    }
    Ok((a, None))
}

/// The input's arguments: the part to take (start, end) and the file or the picture sequence.
fn input(job: &Job, src: &Src) -> Vec<String> {
    let mut a = Vec::new();
    let start = job.start.unwrap_or(0.0).max(0.0);
    if start > 0.0 {
        a.extend(s(["-ss", &format!("{start:.3}")]));
    }
    if let Some(e) = job.end {
        if e > start && (src.dur <= 0.0 || e < src.dur + 0.001) {
            a.extend(s(["-t", &format!("{:.3}", e - start)]));
        }
    }
    if let Some(f) = job.seq_fps {
        a.extend(s(["-framerate", &format!("{f}")]));
    }
    a.push("-i".into());
    a.push(job.input.clone());
    a
}

/// The length that will be written: the part taken, else the whole.
fn span(job: &Job, src: &Src) -> f64 {
    let start = job.start.unwrap_or(0.0).max(0.0);
    let end = job.end.filter(|e| *e > start).unwrap_or(src.dur).min(if src.dur > 0.0 { src.dur } else { f64::MAX });
    (end - start).max(0.0)
}

fn run(emit: &dyn Fn(f64), id: &str, job: &Job, out: &Path, cancel: &AtomicBool, pid: &Mutex<Option<u32>>) -> End {
    let src = if let Some(f) = job.seq_fps {
        let n = job.temp.as_ref().and_then(|d| std::fs::read_dir(d).ok()).map(|r| r.count()).unwrap_or(0);
        Src { dur: n as f64 / f.max(0.1), w: 0, h: 0, fps: f, video: true, audio: false, size: 0 }
    } else {
        match media::probe(&job.input) {
            Ok(i) => Src { dur: i.duration, w: i.width, h: i.height, fps: i.fps, video: i.has_video, audio: i.has_audio, size: i.size },
            Err(e) => return fail("failed", e.to_string()),
        }
    };
    let total = span(job, &src);
    let ctx = Ctx { emit, id, cancel, pid, total };
    if job.action == "compress" {
        return compress(&ctx, job, &src, out);
    }
    let mut job = job.clone();
    if job.action == "frame" {
        job.end = None;
        job.format = if job.format == "jpg" { "jpg".into() } else { "png".into() };
    }
    let (args, retry) = match plain(&job, &src) {
        Ok(x) => x,
        Err(e) => return e,
    };
    let base = input(&job, &src);
    let first = ctx.pass(&[base.clone(), args].concat(), out, 0.0, 1.0);
    match (first, retry) {
        (Ok(()), _) => End { ok: true, ..Default::default() },
        (Err(_), Some(re)) if !cancel.load(Ordering::SeqCst) => match ctx.pass(&[base, re].concat(), out, 0.0, 1.0) {
            Ok(()) => End { ok: true, ..Default::default() },
            Err(e) => fail("failed", e),
        },
        (Err(e), _) => fail(if e.contains("Unknown encoder") { "noEncoder" } else { "failed" }, e),
    }
}

struct Ctx<'a> {
    emit: &'a dyn Fn(f64),
    id: &'a str,
    cancel: &'a AtomicBool,
    pid: &'a Mutex<Option<u32>>,
    /// seconds written, for the progress
    total: f64,
}

impl Ctx<'_> {
    /// One ffmpeg run writing `out` (or nothing, for a first pass), its progress mapped into `from..to`.
    fn pass(&self, args: &[String], out: &Path, from: f64, to: f64) -> Result<(), String> {
        if self.cancel.load(Ordering::SeqCst) {
            return Err("cancelled".into());
        }
        let mut c = ffmpeg::ffmpeg().map_err(err)?;
        c.args(["-y", "-nostats", "-progress", "pipe:1"]).args(args);
        if args.last().map(String::as_str) != Some(NULL_OUT) {
            c.arg(out);
        }
        c.stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = c.spawn().map_err(err)?;
        *self.pid.lock().unwrap() = Some(child.id());
        // a cancel that came while it started
        if self.cancel.load(Ordering::SeqCst) {
            kill(child.id());
        }
        let tail: Arc<Mutex<VecDeque<String>>> = Arc::default();
        let errs = child.stderr.take().map(|mut e| {
            let tail = tail.clone();
            std::thread::spawn(move || {
                let mut s = String::new();
                let _ = e.read_to_string(&mut s);
                let mut t = tail.lock().unwrap();
                for l in s.lines().filter(|l| !l.trim().is_empty()) {
                    t.push_back(l.to_string());
                    if t.len() > 12 {
                        t.pop_front();
                    }
                }
            })
        });
        if let Some(o) = child.stdout.take() {
            let mut last = -1.0f64;
            for line in BufReader::new(o).lines().map_while(Result::ok) {
                // out_time_us (and, despite its name, out_time_ms) count microseconds
                let us = line.strip_prefix("out_time_us=").or_else(|| line.strip_prefix("out_time_ms=")).and_then(|v| v.trim().parse::<f64>().ok());
                if let Some(us) = us {
                    let p = if self.total > 0.0 { from + (to - from) * (us / 1e6 / self.total).clamp(0.0, 1.0) } else { -1.0 };
                    if (p - last).abs() >= 0.005 || p < 0.0 && last >= 0.0 {
                        last = p;
                        (self.emit)(p);
                    }
                }
            }
        }
        let st = child.wait();
        *self.pid.lock().unwrap() = None;
        if let Some(h) = errs {
            let _ = h.join();
        }
        if self.cancel.load(Ordering::SeqCst) {
            return Err("cancelled".into());
        }
        match st {
            Ok(s) if s.success() => Ok(()),
            _ => {
                let t = tail.lock().unwrap();
                Err(t.iter().cloned().collect::<Vec<_>>().join("\n"))
            }
        }
    }
}

#[cfg(windows)]
const NULL_OUT: &str = "NUL";
#[cfg(not(windows))]
const NULL_OUT: &str = "/dev/null";

/// Two-pass H.264 to fit `target_mb`: smaller picture first when the bits are too few, one or two more second passes
/// at 90% when the file still came out bigger.
fn compress(ctx: &Ctx, job: &Job, src: &Src, out: &Path) -> End {
    let Some(mb) = job.target_mb.filter(|m| *m > 0.05) else { return fail("failed", "no target size") };
    if !src.video {
        return fail("noVideo", "the file has no picture");
    }
    let dur = span(job, src);
    if dur <= 0.0 {
        return fail("failed", "the length is unknown");
    }
    let target = (mb * 1024.0 * 1024.0) as u64;
    let whole = job.start.unwrap_or(0.0) <= 0.0 && job.end.is_none_or(|e| e >= src.dur - 0.01);
    if whole && src.size > 0 && src.size <= target {
        return End { ok: true, note: "already".into(), ..Default::default() };
    }
    let (ak, mono) = if src.audio { audio_for(mb, dur) } else { (0.0, false) };
    let mut vk = video_kbps(mb, dur, ak);
    if vk < 40.0 {
        return fail("tooSmall", format!("{mb} MB is too little for {dur:.0} s"));
    }
    let (h, fps) = fit_size(src.w, src.h, src.fps, vk);
    let mut vf = Vec::new();
    if fps + 0.01 < src.fps {
        vf.push(format!("fps={fps}"));
    }
    vf.push(if h > 0 && h < src.h { format!("scale=-2:{h}") } else { EVEN.to_string() });
    let preset = match job.quality.as_str() {
        "fast" => "veryfast",
        "quality" => "slow",
        _ => "medium",
    };
    let log = std::env::temp_dir().join(format!("{TEMP_PREFIX}{}-{}", std::process::id(), ctx.id.replace(|c: char| !c.is_ascii_alphanumeric(), "")));
    let log_s = log.to_string_lossy().into_owned();
    let base = input(job, src);
    let video = |kb: f64, pass: u8| -> Vec<String> {
        s(["-map", "0:v:0", "-vf", &vf.join(","), "-c:v", "libx264", "-preset", preset, "-b:v", &format!("{}k", kb.round() as u64), "-maxrate", &format!("{}k", (kb * 1.5).round() as u64), "-bufsize", &format!("{}k", (kb * 2.0).round() as u64), "-pix_fmt", "yuv420p", "-pass", &pass.to_string(), "-passlogfile", &log_s])
    };
    let cleanup = || {
        for ext in ["-0.log", "-0.log.mbtree", "-0.log.temp", "-0.log.mbtree.temp"] {
            let _ = std::fs::remove_file(format!("{log_s}{ext}"));
        }
    };
    let first = [base.clone(), video(vk, 1), s(["-an", "-f", "mp4", NULL_OUT])].concat();
    if let Err(e) = ctx.pass(&first, out, 0.0, 0.45) {
        cleanup();
        return fail("failed", e);
    }
    let mut audio = Vec::new();
    if src.audio {
        audio = s(["-map", "0:a:0", "-c:a", "aac", "-b:a", &format!("{}k", ak as u64)]);
        if mono {
            audio.extend(s(["-ac", "1"]));
        }
    }
    let mut res = End { ok: true, ..Default::default() };
    for attempt in 0..3 {
        let second = [base.clone(), video(vk, 2), audio.clone(), s(["-movflags", "+faststart", "-f", "mp4"])].concat();
        let (from, to) = if attempt == 0 { (0.45, 1.0) } else { (0.0, 1.0) };
        if let Err(e) = ctx.pass(&second, out, from, to) {
            res = fail("failed", e);
            break;
        }
        let size = std::fs::metadata(out).map(|m| m.len()).unwrap_or(0);
        if size <= target {
            break;
        }
        if attempt == 2 {
            res = fail("tooSmall", format!("came out at {:.1} MB", size as f64 / 1048576.0));
            break;
        }
        vk *= 0.9;
    }
    cleanup();
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bitrate_for_a_size() {
        // 10 MB over two minutes with 128 kbit/s of sound
        let v = video_kbps(10.0, 120.0, 128.0);
        assert!((v - 536.1).abs() < 0.5, "{v}");
        // what the encoder is given fits: video and sound together stay under the size
        let bytes = (v + 128.0) * 1000.0 / 8.0 * 120.0;
        assert!(bytes < 10.0 * 1024.0 * 1024.0);
        assert!(bytes > 9.0 * 1024.0 * 1024.0);
        assert_eq!(video_kbps(10.0, 0.0, 128.0), 0.0);
        // a small budget gets mono 64 kbit/s, a fair one stereo 128
        assert_eq!(audio_for(10.0, 600.0), (64.0, true));
        assert_eq!(audio_for(25.0, 60.0), (128.0, false));
    }

    #[test]
    fn smaller_picture_for_few_bits() {
        // plenty: as it is
        assert_eq!(fit_size(1920, 1080, 30.0, 8000.0), (1080, 30.0));
        // 10 MB for two minutes of 1080p60: 30 fps and fewer lines
        let (h, f) = fit_size(1920, 1080, 60.0, 536.0);
        assert_eq!(f, 30.0);
        assert!(h <= 720, "{h}");
        // never larger than it was
        assert_eq!(fit_size(640, 360, 30.0, 50.0).0, 360);
    }

    #[test]
    fn never_overwrites() {
        let d = std::env::temp_dir().join(format!("nv-conv-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let want = d.join("clip (compressed).mp4");
        let a = reserve(want.to_str().unwrap()).unwrap();
        assert_eq!(a, want);
        let b = reserve(want.to_str().unwrap()).unwrap();
        assert_eq!(b, d.join("clip (compressed) (2).mp4"));
        let c = reserve(want.to_str().unwrap()).unwrap();
        assert_eq!(c, d.join("clip (compressed) (3).mp4"));
        // what was there is untouched
        std::fs::write(&want, b"mine").unwrap();
        let _ = reserve(want.to_str().unwrap()).unwrap();
        assert_eq!(std::fs::read(&want).unwrap(), b"mine");
        assert!(reserve(d.join("no such dir").join("x.mp4").to_str().unwrap()).is_err());
        std::fs::remove_dir_all(&d).unwrap();
    }

    /// Real ffmpeg on made-up clips: `cargo test --lib convert -- --ignored` where ffmpeg is on PATH.
    #[test]
    #[ignore]
    fn real_ffmpeg() {
        let d = std::env::temp_dir().join(format!("nv-conv-real-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let clip = d.join("clip.mkv");
        // a minute of noisy 1080p with sound: hard to squeeze, like a game recording
        let st = ffmpeg::ffmpeg()
            .unwrap()
            .args(["-y", "-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=30:d=60,noise=alls=30:allf=t", "-f", "lavfi", "-i", "sine=f=440:d=60"])
            .args(["-c:v", "libx264", "-preset", "ultrafast", "-crf", "16", "-c:a", "aac", "-shortest"])
            .arg(&clip)
            .status()
            .unwrap();
        assert!(st.success());
        let mb = |p: &Path| std::fs::metadata(p).map(|m| m.len()).unwrap_or(0) as f64 / 1048576.0;
        eprintln!("source {:.1} MB", mb(&clip));
        let go = |job: Job| -> (End, PathBuf) {
            let out = reserve(&job.output).unwrap();
            let last = Mutex::new(0.0f64);
            let emit = |p: f64| *last.lock().unwrap() = p;
            let e = run(&emit, "t", &job, &out, &AtomicBool::new(false), &Mutex::new(None));
            eprintln!("{} → {:?} {} {} {:.2} MB, last progress {:.2}", job.format, out.file_name().unwrap(), e.ok, e.error, mb(&out), *last.lock().unwrap());
            (e, out)
        };
        let input = clip.to_string_lossy().into_owned();
        let job = |format: &str, out: &str| Job { input: input.clone(), output: d.join(out).to_string_lossy().into_owned(), format: format.into(), quality: "fast".into(), ..Default::default() };
        for target in [10.0, 25.0] {
            let (e, out) = go(Job { action: "compress".into(), target_mb: Some(target), ..job("mp4", "clip (compressed).mp4") });
            assert!(e.ok, "{}", e.error);
            let got = mb(&out);
            assert!(got <= target && got >= target * 0.9, "{target} MB asked, {got:.2} MB made");
        }
        // already small: nothing written
        let (e, _) = go(Job { action: "compress".into(), target_mb: Some(10_000.0), ..job("mp4", "big.mp4") });
        assert_eq!(e.note, "already");
        let (e, _) = go(job("mp3", "clip.mp3"));
        assert!(e.ok, "{}", e.error);
        let (e, out) = go(Job { start: Some(5.0), end: Some(10.0), ..job("gif", "clip.gif") });
        assert!(e.ok, "{}", e.error);
        let info = media::probe(out.to_str().unwrap()).unwrap();
        assert!((info.duration - 5.0).abs() < 0.3 && info.width == 480, "{} s {}x{}", info.duration, info.width, info.height);
        for f in ["webm", "mp4", "mov", "mkv", "webp", "m4a", "ogg", "opus", "flac", "wav", "png", "jpg"] {
            let short = Job { end: Some(3.0), action: if f == "png" || f == "jpg" { "frame".into() } else { String::new() }, ..job(f, &format!("clip.{f}")) };
            let (e, out) = go(short);
            assert!(e.ok, "{f}: {}", e.error);
            assert!(media::probe(out.to_str().unwrap()).is_ok(), "{f} does not read back");
        }
        // no sound: a clear answer, no file
        let mute = d.join("mute.mp4");
        assert!(ffmpeg::ffmpeg().unwrap().args(["-y", "-f", "lavfi", "-i", "testsrc2=s=320x240:d=2"]).arg(&mute).status().unwrap().success());
        let (e, out) = go(Job { input: mute.to_string_lossy().into_owned(), ..job("mp3", "mute.mp3") });
        assert_eq!(e.code, "noAudio");
        let _ = std::fs::remove_file(out);
        std::fs::remove_dir_all(&d).unwrap();
    }
}
