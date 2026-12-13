//! The monitor's own video decoder. Each video clip on screen gets an ffmpeg process (decoding on the graphics card
//! where it can: `-hwaccel auto`) that reads the original file, whatever its codec, and hands the monitor frames by
//! their own timestamps. The webview's <video> showed a third of jumps one frame early, missed AV1 jumps by tens of
//! frames, showed a wrong frame of 10-bit AV1 and could not play HEVC or ProRes at all (they went through a proxy).
//!
//! A run starts a moment before the wanted time (ffmpeg's exact seek then decodes up to it) and keeps a few frames
//! ahead of the playhead; showinfo reports every frame's timestamp on stderr, in the order the pictures arrive on
//! stdout. A request for a time outside what the run holds (a jump, a step back past the kept frames) starts a new run.
//!
//! Frames leave as NV12 (a plane of luma, then one of interleaved Cb Cr at half size, limited range): 3 MB a 1080p
//! frame against 8 MB of RGBA, and no YUV-to-RGB pass on the processor. The monitor's shader turns them into RGB with
//! the matrix the answer names. With RGBA, three 1080p60 layers came late on 29% of screen frames.

use crate::ffmpeg;
use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Read};
use std::process::{Child, Stdio};
use std::sync::mpsc;
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// frames decoded past the playhead
const AHEAD: usize = 6;
/// frames kept before it, for a step back
const BEHIND: usize = 3;
/// a run starts this long before the wanted time: ffmpeg's exact seek drops the frame that covers its seek point
const LEAD: f64 = 0.1;
/// times this close count as the same
const EPS: f64 = 1e-4;
/// a time further past the decoded frames than this starts a new run rather than decoding up to it
const SKIP_AHEAD: f64 = 1.5;
/// sessions not asked for a frame this long are closed
const IDLE: Duration = Duration::from_secs(30);

struct Frame {
    /// seconds of the stream (the file's start time included)
    t: f64,
    data: Arc<Vec<u8>>,
}

#[derive(Default)]
struct State {
    frames: VecDeque<Frame>,
    /// stream time the monitor shows now; the reader keeps AHEAD frames past it
    cursor: f64,
    eof: bool,
    stop: bool,
    error: Option<String>,
    /// how far a frame's own time may lie past the time asked for: a container keeping times in whole milliseconds
    /// (MKV, WebM) rounds frame 74 of 30 fps to 2.467 s, a moment past 74/30, and the frame before it showed instead
    tol: f64,
}

type Shared = Arc<(Mutex<State>, Condvar)>;

trait LockState {
    fn lock_state(&self) -> std::sync::LockResult<std::sync::MutexGuard<'_, State>>;
}
impl LockState for Shared {
    fn lock_state(&self) -> std::sync::LockResult<std::sync::MutexGuard<'_, State>> {
        self.0.lock()
    }
}

/// How far past the time asked for a frame's time may lie and still be that frame: a whole tick of a coarse time base
/// (a millisecond in MKV and WebM, where times are rounded to it), at most 4 ms.
fn tolerance((n, d): (i64, i64)) -> f64 {
    (n as f64 / d as f64).clamp(EPS, 0.004)
}

enum Got {
    Frame((f64, Arc<Vec<u8>>)),
    /// not decoded yet
    Pending,
    /// the run ended with no picture (and ffmpeg's error, if it gave one)
    Nothing(Option<String>),
}

struct Run {
    shared: Shared,
    child: Child,
    /// stream time the run was asked to start at
    from: f64,
}

impl Drop for Run {
    fn drop(&mut self) {
        let (m, cv) = &*self.shared;
        if let Ok(mut s) = m.lock() {
            s.stop = true;
        }
        cv.notify_all();
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct Session {
    path: String,
    w: u32,
    h: u32,
    /// the stream's start time: the monitor asks in seconds from it, as <video> did
    origin: f64,
    /// the stream's length (0: unknown): a time past the end shows the last frame
    duration: f64,
    /// the YUV matrix the monitor reads the frames with: see `matrix_code`
    matrix: u32,
    /// the ffmpeg here takes -fps_mode (5.1 and later); older ones take -vsync
    fps_mode: bool,
    /// decode on the graphics card: only pictures over 1080p, where the processor would fall behind; for the rest,
    /// readying the card's decoder made every jump and step to a new run take a quarter of a second longer
    hw: bool,
    run: Option<Run>,
    used: Instant,
}

/// The stream's start time (an MP4 cut from a longer recording can start at 1.5 s, say) and the file's length.
fn timing(path: &str) -> (f64, f64) {
    let Ok(mut c) = ffmpeg::ffprobe() else { return (0.0, 0.0) };
    c.args(["-select_streams", "v:0", "-show_entries", "stream=start_time:format=duration", "-of", "default=nw=1"]).arg(path);
    c.stdout(Stdio::piped()).stderr(Stdio::null());
    let Ok(out) = c.output() else { return (0.0, 0.0) };
    let text = String::from_utf8_lossy(&out.stdout).to_string();
    let get = |k: &str| {
        text.lines()
            .find_map(|l| l.trim().strip_prefix(k))
            .and_then(|v| v.trim().parse::<f64>().ok())
            .filter(|v| v.is_finite() && *v >= 0.0)
            .unwrap_or(0.0)
    };
    (get("start_time="), get("duration="))
}

/// The YUV matrix of a stream's `color_space` tag, as the monitor's shader takes it: 0 BT.601, 1 BT.709, 2 BT.2020.
/// An untagged stream is read as players and the export read it (`ffmpeg::matrix_for`): BT.709 from 720 lines up.
pub fn matrix_code(tag: &str, height: u32) -> u32 {
    match tag.split(',').next().unwrap_or("").trim() {
        "smpte170m" | "bt470bg" | "fcc" => 0,
        "bt2020nc" | "bt2020c" => 2,
        "" | "unknown" | "reserved" if height < 720 => 0,
        _ => 1,
    }
}

/// Bytes of an NV12 frame of `w`×`h` (both even).
pub fn nv12_len(w: u32, h: u32) -> usize {
    w as usize * h as usize * 3 / 2
}

/// The word after `key` in `line`.
fn word_after<'a>(line: &'a str, key: &str) -> Option<&'a str> {
    let rest = line[line.find(key)? + key.len()..].trim_start();
    Some(&rest[..rest.find(|ch: char| ch.is_whitespace() || ch == ',').unwrap_or(rest.len())])
}

/// The time base showinfo reports before the first frame ("config in time_base: 1/15360, ...").
pub fn time_base_of(line: &str) -> Option<(i64, i64)> {
    let (n, d) = word_after(line, "config in time_base:")?.split_once('/')?;
    let (n, d) = (n.parse().ok()?, d.parse().ok()?);
    (n > 0 && d > 0).then_some((n, d))
}

/// A frame's time from its showinfo line ("... n: 12 pts: 6144 pts_time:0.4 duration: ..."): from the whole pts and
/// the time base where known (pts_time has six significant digits, so an hour in it is only good to 10 ms).
pub fn pts_of(line: &str, tb: Option<(i64, i64)>) -> Option<f64> {
    let precise = || {
        let (n, d) = tb?;
        let p: i64 = word_after(line, " pts:")?.parse().ok()?;
        Some(p as f64 * n as f64 / d as f64)
    };
    let shown = || word_after(line, "pts_time:")?.parse::<f64>().ok();
    if !line.contains("pts_time:") {
        return None;
    }
    precise().or_else(shown).filter(|v| v.is_finite())
}

impl Session {
    fn open(path: &str, w: u32, h: u32, height: u32) -> Self {
        let (origin, duration) = timing(path);
        Session {
            path: path.to_string(),
            w,
            h,
            origin,
            duration,
            matrix: matrix_code(&ffmpeg::color_space(path), height),
            fps_mode: true,
            hw: height > 1100,
            run: None,
            used: Instant::now(),
        }
    }

    fn start(&mut self, at: f64) -> Result<(), String> {
        self.run = None;
        let seek = (at - self.origin - LEAD).max(0.0);
        let mut cmd = ffmpeg::ffmpeg().map_err(|e| e.to_string())?;
        // showinfo logs at info level; no progress lines
        cmd.args(["-loglevel", "level+info", "-nostats"]);
        // Windows: frames stay on the card until the seek's trim has dropped the ones before the wanted time; with
        // "-hwaccel auto" every frame since the keyframe was copied to memory first (24 MB each in 4K), and a jump in
        // 4K took 0.42-0.47 s against 0.12 s at 1080p
        let on_card = self.hw && cfg!(windows);
        if on_card {
            cmd.args(["-hwaccel", "d3d11va", "-hwaccel_output_format", "d3d11"]);
        } else if self.hw {
            cmd.args(["-hwaccel", "auto"]);
        } else {
            // the processor's decoder, on as many threads as it likes
            cmd.args(["-threads", "0"]);
        }
        cmd.args(["-ss", &format!("{seek:.6}"), "-copyts"]).arg("-i").arg(&self.path);
        cmd.args(["-map", "0:v:0", "-an", "-sn", "-dn"]);
        // YUV stays YUV (the matrix is the shader's), only brought to limited range, 8 bits and 4:2:0
        let vf = format!(
            "{}scale={}:{}:flags=bicubic:out_range=tv,format=nv12,showinfo=checksum=0",
            if on_card { "hwdownload,format=nv12|p010le," } else { "" },
            self.w,
            self.h,
        );
        cmd.args(["-vf", &vf]);
        // every decoded frame once, as it is: frames are matched to showinfo's lines one for one
        if self.fps_mode {
            cmd.args(["-fps_mode", "passthrough"]);
        } else {
            cmd.args(["-vsync", "0"]);
        }
        cmd.args(["-f", "rawvideo", "-pix_fmt", "nv12", "-"]);
        cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = cmd.spawn().map_err(|e| e.to_string())?;
        let mut out = child.stdout.take().ok_or("no stdout")?;
        let err = child.stderr.take().ok_or("no stderr")?;
        let shared: Shared = Arc::new((Mutex::new(State { cursor: at, tol: EPS, ..Default::default() }), Condvar::new()));

        let (tx, rx) = mpsc::channel::<f64>();
        let sh = shared.clone();
        std::thread::spawn(move || {
            let mut last = String::new();
            let mut tb = None;
            for line in BufReader::new(err).lines() {
                let Ok(line) = line else { break };
                if let Some(b) = time_base_of(&line) {
                    tb = Some(b);
                    if let Ok(mut s) = sh.lock_state() {
                        s.tol = tolerance(b);
                    }
                } else if let Some(t) = pts_of(&line, tb) {
                    if tx.send(t).is_err() {
                        break;
                    }
                } else if line.contains("[error]") || line.contains("[fatal]") {
                    last = line;
                }
            }
            // ffmpeg's last error, for a run that ends with no picture at all
            let (m, cv) = &*sh;
            if let Ok(mut s) = m.lock() {
                if s.frames.is_empty() && !last.is_empty() {
                    s.error = Some(last);
                }
            }
            cv.notify_all();
        });

        let size = nv12_len(self.w, self.h);
        let sh = shared.clone();
        std::thread::spawn(move || {
            let (m, cv) = &*sh;
            loop {
                let mut buf = vec![0u8; size];
                if out.read_exact(&mut buf).is_err() {
                    break;
                }
                let Ok(t) = rx.recv() else { break };
                let Ok(s) = m.lock() else { break };
                // wait while the run is far enough ahead of the playhead
                let mut s = match cv.wait_while(s, |s| !s.stop && s.frames.iter().filter(|f| f.t > s.cursor + s.tol).count() >= AHEAD) {
                    Ok(g) => g,
                    Err(_) => break,
                };
                if s.stop {
                    break;
                }
                s.frames.push_back(Frame { t, data: Arc::new(buf) });
                trim(&mut s);
                cv.notify_all();
            }
            if let Ok(mut s) = m.lock() {
                s.eof = true;
            }
            cv.notify_all();
        });

        self.run = Some(Run { shared, child, from: at });
        Ok(())
    }

    /// The frame showing at stream time `at`, waiting up to `wait` for it. None: not decoded yet.
    fn frame(&mut self, at: f64, wait: Duration) -> Result<Option<(f64, Arc<Vec<u8>>)>, String> {
        self.used = Instant::now();
        let at = if self.duration > 0.0 { at.min(self.origin + self.duration) } else { at };
        if !self.covers(at) {
            self.start(at)?;
        }
        // a run that ends with no picture started past the last frame (the length is rounded): start further back
        for back in [1.0, 3.0, 10.0, 0.0] {
            match self.wait_for(at, wait)? {
                Got::Frame(f) => return Ok(Some(f)),
                Got::Pending => return Ok(None),
                Got::Nothing(Some(e)) => {
                    // an ffmpeg without -fps_mode: once more with -vsync
                    if self.fps_mode && e.contains("fps_mode") {
                        self.fps_mode = false;
                        self.start(at)?;
                        continue;
                    }
                    // the card could not take this file: on the processor from now on
                    if self.hw {
                        self.hw = false;
                        self.start(at)?;
                        continue;
                    }
                    return Err(e);
                }
                Got::Nothing(None) => {
                    let from = self.run.as_ref().map_or(self.origin, |r| r.from);
                    if back == 0.0 || from <= self.origin + EPS {
                        return Ok(None);
                    }
                    self.start((at - back).max(self.origin))?;
                }
            }
        }
        Ok(None)
    }

    fn wait_for(&mut self, at: f64, wait: Duration) -> Result<Got, String> {
        let run = self.run.as_ref().ok_or("no run")?;
        let (m, cv) = &*run.shared;
        let deadline = Instant::now() + wait;
        let mut s = m.lock().map_err(|_| "poisoned")?;
        s.cursor = at;
        trim(&mut s);
        cv.notify_all();
        loop {
            // the frame is known once a later one has arrived (or the file ended)
            if s.eof || s.frames.back().is_some_and(|f| f.t > at + s.tol) {
                break;
            }
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            s = cv.wait_timeout(s, deadline - now).map_err(|_| "poisoned")?.0;
        }
        if s.eof && s.frames.is_empty() {
            return Ok(Got::Nothing(s.error.clone()));
        }
        let f = s.frames.iter().rev().find(|f| f.t <= at + s.tol);
        Ok(match f {
            Some(f) => Got::Frame((f.t, f.data.clone())),
            None => Got::Pending,
        })
    }

    /// Whether the current run has, or will soon decode, the frame at `at`.
    fn covers(&self, at: f64) -> bool {
        let Some(run) = &self.run else { return false };
        let (m, _) = &*run.shared;
        let Ok(s) = m.lock() else { return false };
        if s.error.is_some() && s.frames.is_empty() {
            return false;
        }
        match (s.frames.front(), s.frames.back()) {
            (Some(a), Some(b)) => at >= a.t - s.tol && (s.eof || at <= b.t + SKIP_AHEAD),
            // nothing decoded yet: a run started at or just before this time gets there
            _ => !s.eof && at >= run.from - EPS && at <= run.from + SKIP_AHEAD,
        }
    }
}

/// Drops frames well behind the playhead: the one showing and BEHIND before it stay.
fn trim(s: &mut State) {
    let behind = s.frames.iter().filter(|f| f.t <= s.cursor + s.tol).count();
    for _ in 0..behind.saturating_sub(BEHIND + 1) {
        s.frames.pop_front();
    }
}

fn sessions() -> &'static Mutex<HashMap<String, Arc<Mutex<Session>>>> {
    static S: OnceLock<Mutex<HashMap<String, Arc<Mutex<Session>>>>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Header of every answer: f64 time (seconds from the stream's start), u32 width, u32 height (0: no new picture),
/// u32 YUV matrix (`matrix_code`), u32 ring and u32 slot of the shared memory holding the pixels (ring 0: the pixels
/// follow the header), u32 unused.
pub const HEADER: usize = 32;

/// A frame for the monitor: its time (seconds from the stream's start; -1: not decoded yet) and, when it is a new
/// picture, its size and NV12 pixels.
pub struct Reply {
    pub t: f64,
    pub w: u32,
    pub h: u32,
    pub matrix: u32,
    pub pixels: Option<Arc<Vec<u8>>>,
}

impl Reply {
    /// The answer as bytes: the header, then the pixels when `place` is None; with Some((ring, slot)) they went to
    /// memory shared with the webview (see vshare.rs).
    pub fn bytes(&self, place: Option<(u32, u32)>) -> Vec<u8> {
        let pixels = self.pixels.as_deref().filter(|_| place.is_none());
        let (ring, slot) = place.unwrap_or((0, 0));
        let mut v = Vec::with_capacity(HEADER + pixels.map_or(0, |p| p.len()));
        v.extend_from_slice(&self.t.to_le_bytes());
        for x in [self.w, self.h, self.matrix, ring, slot, 0] {
            v.extend_from_slice(&x.to_le_bytes());
        }
        if let Some(p) = pixels {
            v.extend_from_slice(p);
        }
        v
    }
}

/// The frame of `path` at `t` seconds (from the file's start, as <video>'s currentTime), decoded at `w`×`h`.
/// `have`: the time of the frame the monitor already has (then no pixels come back when it is still current).
/// `height`: the file's own height (an untagged HD file is read as BT.709). `wait_ms`: how long to wait for it.
#[allow(clippy::too_many_arguments)]
pub fn frame(key: &str, path: &str, w: u32, h: u32, height: u32, t: f64, have: Option<f64>, wait_ms: u64) -> Result<Reply, String> {
    let w = w.clamp(2, 8192) / 2 * 2;
    let h = h.clamp(2, 8192) / 2 * 2;
    let sess = {
        let mut map = sessions().lock().map_err(|_| "poisoned")?;
        map.retain(|k, s| k == key || s.try_lock().map_or(true, |s| s.used.elapsed() < IDLE));
        // a session busy with another request is left alone (the monitor asks one at a time per clip)
        let stale = map.get(key).is_some_and(|s| s.try_lock().is_ok_and(|s| s.path != path || s.w != w || s.h != h));
        if stale {
            map.remove(key);
        }
        map.entry(key.to_string()).or_insert_with(|| Arc::new(Mutex::new(Session::open(path, w, h, height)))).clone()
    };
    let mut s = sess.lock().map_err(|_| "poisoned")?;
    let at = s.origin + t.max(0.0);
    Ok(match s.frame(at, Duration::from_millis(wait_ms.min(3000)))? {
        Some((ft, data)) => {
            let rel = ft - s.origin;
            if have.is_some_and(|h| (h - rel).abs() < EPS) {
                Reply { t: rel, w: 0, h: 0, matrix: s.matrix, pixels: None }
            } else {
                Reply { t: rel, w: s.w, h: s.h, matrix: s.matrix, pixels: Some(data) }
            }
        }
        None => Reply { t: -1.0, w: 0, h: 0, matrix: s.matrix, pixels: None },
    })
}

/// Ends a clip's decoder (its clip left the screen).
pub fn close(key: &str) {
    if let Ok(mut map) = sessions().lock() {
        map.remove(key);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_showinfo_time() {
        let l = "[Parsed_showinfo_2 @ 0x55] n:   0 pts:  52224 pts_time:3.4     duration:    512 duration_time:0.0333333 fmt:rgba";
        assert_eq!(pts_of(l, None), Some(3.4));
        assert_eq!(pts_of("[Parsed_showinfo_2 @ 0x55] [info] n: 4 pts: 9 pts_time:0.3", Some((1, 30))), Some(0.3));
        assert_eq!(pts_of("Stream #0:0: Video: h264", Some((1, 30))), None);
        let c = "[Parsed_showinfo_2 @ 0x55] [info] config in time_base: 1/15360, frame_rate: 30/1";
        assert_eq!(time_base_of(c), Some((1, 15360)));
        assert_eq!(time_base_of("[Parsed_showinfo_2 @ 0x55] config out time_base: 0/0, frame_rate: 0/0"), None);
        // an hour in: the whole pts keeps the frame apart from its neighbour
        let late = "[Parsed_showinfo_2 @ 0x55] [info] n: 0 pts: 55296512 pts_time:3600.03 duration: 256";
        assert!((pts_of(late, Some((1, 15360))).unwrap() - 55296512.0 / 15360.0).abs() < 1e-9);
    }

    /// A 64×64 clip at 30 fps starting at 1.5 s, each frame a flat grey that tells its number. False: this ffmpeg
    /// cannot make it.
    fn make(path: &str, enc: &[&str]) -> bool {
        let Ok(mut c) = ffmpeg::ffmpeg() else { return false };
        c.args(["-y", "-f", "lavfi", "-i", "color=c=black:s=64x64:r=30:d=4"]);
        c.args(["-vf", "format=yuv444p,geq=lum='16+mod(N*37\\,200)':cb=128:cr=128"]);
        c.args(enc).args(["-g", "48", "-output_ts_offset", "1.5"]).arg(path);
        c.status().is_ok_and(|s| s.success())
    }

    /// Frame n's luma (limited range, as the clip was made).
    fn grey(n: i32) -> i32 {
        16 + (n * 37) % 200
    }

    fn got(key: &str, path: &str, t: f64, have: Option<f64>) -> Vec<u8> {
        frame(key, path, 64, 64, 64, t, have, 3000).unwrap().bytes(None)
    }

    fn check(name: &str, ext: &str, enc: &[&str], tol: i32) {
        let loose = ext == "mkv" || ext == "webm";
        if ffmpeg::ffmpeg_path().is_none() {
            return;
        }
        let dir = std::env::temp_dir().join(format!("vdec-test-{}-{name}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join(format!("{name}.{ext}")).to_string_lossy().to_string();
        if !make(&path, enc) {
            eprintln!("{name}: this ffmpeg cannot encode it, skipped");
            return;
        }
        let key = format!("test-{name}");
        let lum = |v: &[u8]| v[HEADER] as i32;
        let time = |v: &[u8]| f64::from_le_bytes(v[..8].try_into().unwrap());
        // jumps, forwards and back, a frame's time exactly and a moment inside it
        for (t, n) in [(0.0, 0), (1.0, 30), (1.0 + 1e-3, 30), (1.033, 30), (1.0334, 31), (0.5, 15), (2.9, 87), (1.2, 36)] {
            if loose && t == 1.033 {
                // a whole-millisecond container rounds frame 31 to 1.033 s itself
                continue;
            }
            let v = got(&key, &path, t, None);
            assert!(v.len() > HEADER, "{name}: frame at {t}");
            assert!((time(&v) - n as f64 / 30.0).abs() < 1e-3, "{name}: time at {t}: {}", time(&v));
            assert!((lum(&v) - grey(n)).abs() <= tol, "{name}: picture at {t}: {} (want {})", lum(&v), grey(n));
        }
        // playing on: frame after frame from the run, and the one already shown comes back as a header only
        for n in 40..60 {
            let v = got(&key, &path, n as f64 / 30.0 + 1e-3, None);
            assert!((lum(&v) - grey(n)).abs() <= tol, "{name}: frame {n}: {} (want {})", lum(&v), grey(n));
        }
        let shown = time(&got(&key, &path, 59.0 / 30.0 + 1e-3, None));
        let v = got(&key, &path, 59.0 / 30.0 + 0.01, Some(shown));
        assert_eq!(v.len(), HEADER, "{name}: same frame again");
        // a step back within the kept frames, and past the end: the last frame
        let v = got(&key, &path, 58.0 / 30.0 + 1e-3, None);
        assert!((lum(&v) - grey(58)).abs() <= tol, "{name}: step back: {}", lum(&v));
        let v = got(&key, &path, 10.0, None);
        assert!((lum(&v) - grey(119)).abs() <= tol, "{name}: last: {} (want {})", lum(&v), grey(119));
        // frames by their exact times, as the monitor asks for them (a whole-millisecond container showed the one
        // before a third of them)
        for n in [74, 92, 53, 25, 23, 26, 31, 1] {
            let v = got(&key, &path, n as f64 / 30.0, None);
            assert!((lum(&v) - grey(n)).abs() <= tol, "{name}: frame {n} by its time: {} (want {})", lum(&v), grey(n));
        }
        close(&key);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn matrices() {
        assert_eq!(matrix_code("bt709", 480), 1);
        assert_eq!(matrix_code("smpte170m", 1080), 0);
        assert_eq!(matrix_code("bt2020nc", 2160), 2);
        assert_eq!(matrix_code("", 1080), 1);
        assert_eq!(matrix_code("unknown", 576), 0);
    }

    #[test]
    fn exact_frames_h264_with_b_frames() {
        check("h264", "mp4", &["-c:v", "libx264", "-qp", "0", "-bf", "3", "-pix_fmt", "yuv444p"], 1);
    }

    #[test]
    fn exact_frames_hevc_10bit() {
        check("hevc", "mp4", &["-c:v", "libx265", "-crf", "4", "-pix_fmt", "yuv420p10le", "-x265-params", "log-level=error"], 4);
    }

    #[test]
    fn exact_frames_av1_10bit() {
        check("av1", "mp4", &["-c:v", "libsvtav1", "-crf", "8", "-pix_fmt", "yuv420p10le"], 4);
    }

    #[test]
    fn exact_frames_h264_mkv() {
        check("h264mkv", "mkv", &["-c:v", "libx264", "-qp", "0", "-bf", "3", "-pix_fmt", "yuv444p"], 1);
    }

    #[test]
    fn exact_frames_vp9_webm() {
        check("vp9", "webm", &["-c:v", "libvpx-vp9", "-lossless", "1", "-pix_fmt", "yuv444p", "-deadline", "realtime", "-cpu-used", "8"], 2);
    }

    #[test]
    fn exact_frames_prores() {
        check("prores", "mov", &["-c:v", "prores_ks", "-profile:v", "3", "-pix_fmt", "yuv422p10le"], 3);
    }

    /// How fast frames come at 1080p, played straight through (cargo test --lib vdec -- --ignored --nocapture).
    #[test]
    #[ignore]
    fn throughput_1080p() {
        let dir = std::env::temp_dir().join(format!("vdec-speed-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("s.mp4").to_string_lossy().to_string();
        let ok = ffmpeg::ffmpeg()
            .unwrap()
            .args(["-y", "-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=60:d=6", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p"])
            .arg(&path)
            .status()
            .is_ok_and(|s| s.success());
        assert!(ok);
        let t0 = Instant::now();
        let mut n = 0;
        for i in 0..300 {
            let v = frame("speed", &path, 1920, 1080, 1080, i as f64 / 60.0 + 1e-3, None, 3000).unwrap();
            assert!(v.pixels.is_some());
            n += 1;
        }
        let s = t0.elapsed().as_secs_f64();
        eprintln!("1080p: {n} frames in {s:.2} s, {:.0} frames a second", n as f64 / s);
        close("speed");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
