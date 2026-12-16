//! Recording and live streaming, like OBS. One ffmpeg run takes the displays and games (each grabbed by an ffmpeg of
//! its own, Desktop Duplication or Windows Graphics Capture, started again when it fails: see `relay`), webcams (DirectShow) and the mixed sound from `capaudio` (over a local TCP socket), lays them out
//! on the canvas, encodes once and hands the result to the tee muxer: a Matroska file (safe if the program or the
//! computer dies mid-recording; turned into MP4 when it stops) and any number of RTMP(S) servers (Twitch, YouTube…),
//! each behind its own queue that reconnects on its own when the network drops. A small MJPEG preview comes back on
//! stdout and the statistics on stderr (`-progress`). "q" on stdin stops it cleanly.
//!
//! The canvas is a stack of "slots", bottom to top, each showing one source (a display or a camera) at its own place,
//! with HUD pictures (pictures, text, panels drawn by the panel) under, between and over them. Everything about the
//! slots can change while the run goes on — place, size, shown or not, round, mirrored — through ffmpeg's `zmq`
//! filter (a small ZeroMQ client here sends it commands), and so can the HUD pictures (a thread feeds each to ffmpeg
//! over a local socket). A scene change is one batch of those commands; the HUD pictures come in two sets, so the next
//! scene's are made ready in the set not shown, and the change swaps the sets (with a fade through black when asked).
//!
//! Lining up sound and picture: both are stamped with the wall clock. The first video frame takes its time from
//! ffmpeg's clock when it passes `setpts` (RTCTIME, then frame times from the grabber); the sound's first sample has
//! a known time from the mixer, which becomes the zero of the run (`t0`).
//!
//! Where the scene allows (windows grabbed by Windows Graphics Capture and the avatar), the canvas is built here
//! instead: on the graphics card (`gpu`, the default on Windows) or on all the processor's cores (`cpu`); then ffmpeg
//! gets the finished frame and only encodes it.

#[cfg(windows)]
mod avatar3d;
mod cpu;
mod gpu;
pub mod pose;
#[cfg(windows)]
pub mod present;
mod ts;
#[cfg(windows)]
mod hwenc;

use crate::capaudio::{now_us, AudioEngine, AudioLink};
use crate::ffmpeg;
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Stdio};
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

/// The preview goes no faster than this by itself (a recording at 120 or 144 is shown at 60: screens rarely show more,
/// and each preview picture is a JPEG made and drawn).
pub const PREVIEW_MAX_FPS: u32 = 60;
/// How often each HUD picture is sent to ffmpeg when it has not changed (a change is sent at once).
pub const HUD_FPS: u32 = 5;
/// The size of a round camera's picture before it is scaled to its place (the round mask's size).
const ROUND: u32 = 512;
/// How far ahead of their arrival the HUD pictures are stamped (µs). ffmpeg holds every frame of the canvas until
/// each picture laid over it has a newer one; stamped ahead, there always is one, and a change shows this much later.
const HUD_AHEAD: i64 = 300_000;
/// From a HUD picture's first write to ffmpeg until it shows (stamped ahead, decoding, queues): a scene change waits
/// this long for the new scene's pictures.
const HUD_SETTLE: Duration = Duration::from_millis(450);
/// The longest a scene change waits for its HUD pictures.
const HUD_WAIT: Duration = Duration::from_millis(2000);
/// The `scale` options that turn RGB (a display, a window, the HUD) into YUV the way OBS does and players expect of HD
/// video: BT.709, limited range. ffmpeg's default is BT.601, and the recordings were not tagged at all, so players
/// (which take untagged HD for BT.709) showed them with shifted colours: reds and greens off, a dull picture.
const TO_709: &str = "out_color_matrix=bt709:out_range=tv";
/// Inside the run's graph the pictures stay untagged: ffmpeg 7.1 and later negotiate colour spaces, and one tagged
/// input of an `overlay` among untagged ones would make it convert the others (and those from the feeds are already
/// BT.709). Only the picture going to the encoder is tagged (`TAG_709`).
const UNTAG: &str = "setparams=colorspace=unknown:range=unknown";
/// The tags of the picture that goes to the encoder (it writes them into the video, see `COLOR_ARGS`).
const TAG_709: &str = "setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv";
/// The encoder's colour tags: BT.709, limited range (as OBS writes them).
const COLOR_ARGS: [&str; 8] = ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"];

fn yes() -> bool {
    true
}

fn sixty() -> u32 {
    60
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ScreenSrc {
    /// the display's index for Desktop Duplication (0 = the first)
    pub index: u32,
    /// its size (the region's, when there is one)
    pub width: u32,
    pub height: u32,
    /// x, y, width, height of a part of the display
    #[serde(default)]
    pub region: Option<[i32; 4]>,
    #[serde(default = "yes")]
    pub cursor: bool,
    /// GDI instead of Desktop Duplication (slower; for systems where duplication fails)
    #[serde(default)]
    pub gdi: bool,
    /// a test pattern instead of the screen (tests)
    #[serde(default)]
    pub test: bool,
    /// where the run reads it (set when the run starts): grabbed by an ffmpeg of its own (see `relay`), since
    /// Desktop Duplication stops for good when a fullscreen game or the sign-in screen takes the display; that ffmpeg
    /// is just started again, the picture held meanwhile
    #[serde(skip)]
    pub feed: Option<Feed>,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CameraSrc {
    pub name: String,
    /// "1280x720"; none: the camera's own default
    #[serde(default)]
    pub size: Option<String>,
    #[serde(default)]
    pub fps: Option<f64>,
    /// ask for MJPEG (most cameras give their large sizes only that way)
    #[serde(default)]
    pub mjpeg: bool,
    #[serde(default)]
    pub test: bool,
}

/// One program's window, its inside without the frame. Grabbed by Windows Graphics Capture (as OBS's window capture:
/// only the window's own picture, also while covered, the cursor drawn by Windows; minimized, its last frame stays),
/// or, when `gdi`, by `gdigrab -i title=…` (the old way: whatever is on the screen where the window is, covered or
/// minimized too). Found by its title when the run starts, else by its program (a title that changed since: a
/// browser's page, a document's name).
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct WindowSrc {
    pub title: String,
    /// the program's file name ("chrome.exe"), when known
    #[serde(default)]
    pub exe: Option<String>,
    #[serde(default = "yes")]
    pub cursor: bool,
    /// a game: grabbed by Windows Graphics Capture (as OBS's "Windows 10" window capture: fullscreen too, only the
    /// game's own picture, nothing put into its process, which is what anti-cheats look for), in an ffmpeg of its own
    /// whose frames reach the run at a steady rate (see `feed_game`)
    #[serde(default)]
    pub game: bool,
    /// grabbed by GDI (`gdigrab`), not Windows Graphics Capture
    #[serde(default)]
    pub gdi: bool,
    /// a game's frames: where the run reads them (set when the run starts)
    #[serde(skip)]
    pub feed: Option<Feed>,
    /// a test pattern instead of the window (tests)
    #[serde(default)]
    pub test: bool,
    /// not found when the run started: an input that ends at once stands in for it (the run goes on without it)
    #[serde(skip)]
    pub missing: bool,
}

impl WindowSrc {
    /// Grabbed by Windows Graphics Capture through a feed of its own (see `feed_game`): every window but a GDI one.
    pub fn wgc(&self) -> bool {
        self.game || !self.gdi
    }
}

/// Where the run reads frames that an ffmpeg of their own grabs (a game, a display; see `relay`): raw yuv420p of this
/// size at this rate from a local socket.
#[derive(Clone, Debug, PartialEq)]
pub struct Feed {
    pub port: u16,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
}

/// The VTUBER tab's avatar: frames the webview draws (RGBA with transparency, `width`×`height`) and pushes with
/// `set_avatar_frame`; the run reads them from a socket at a steady rate (see `feed_avatar`), the latest one again
/// while none newer came.
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AvatarSrc {
    pub width: u32,
    pub height: u32,
    /// its frames a second (the run's at most)
    #[serde(default = "sixty")]
    pub fps: u32,
    /// where the run reads its frames (set when the run starts)
    #[serde(skip)]
    pub feed: Option<Feed>,
}

impl AvatarSrc {
    fn size(&self) -> (u32, u32) {
        (self.width.clamp(16, 4096) & !1, self.height.clamp(16, 4096) & !1)
    }
    /// Its frames a second in a run of `fps`.
    fn rate(&self, fps: u32) -> u32 {
        self.fps.clamp(1, 360).min(fps.max(1))
    }
}

/// A video input of the run.
#[derive(Deserialize, Clone, Debug)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Source {
    Screen(ScreenSrc),
    Camera(CameraSrc),
    Window(WindowSrc),
    Avatar(AvatarSrc),
}

/// The avatar's latest frame from the webview: its size, its RGBA pixels (straight alpha) and a number that goes up
/// with each one.
struct AvatarFrame {
    w: u32,
    h: u32,
    px: Vec<u8>,
    seq: u64,
}

static AVATAR: Mutex<Option<AvatarFrame>> = Mutex::new(None);

/// How many avatar frames came in the last whole second (for the Record tab's status line): when that second began,
/// the frames since, the count of the second before.
static AVATAR_RATE: Mutex<Option<(Instant, u32, f64)>> = Mutex::new(None);

/// The avatar's frames a second as they come from the webview (0 when none came for two seconds).
pub fn avatar_rate() -> f64 {
    match *AVATAR_RATE.lock().unwrap() {
        Some((since, _, rate)) if since.elapsed() < Duration::from_secs(2) => rate,
        _ => 0.0,
    }
}

/// One more of the avatar's frames came (a picture, or a 3D avatar's pose: see `pose`), for `avatar_rate`.
pub fn count_avatar_frame() {
    let mut r = AVATAR_RATE.lock().unwrap();
    let now = Instant::now();
    let (since, n, rate) = r.get_or_insert((now, 0, 0.0));
    *n += 1;
    let el = now.duration_since(*since).as_secs_f64();
    if el >= 1.0 {
        // a gap of more than two seconds: the frames before it are not counted over it
        *rate = if el < 2.0 { *n as f64 / el } else { 0.0 };
        *since = now;
        *n = 0;
    }
}

/// Takes the avatar's latest frame (RGBA, `w`×`h`; refused when the size and the bytes disagree).
pub fn set_avatar_frame(w: u32, h: u32, px: Vec<u8>) -> anyhow::Result<()> {
    if w == 0 || h == 0 || px.len() != (w as usize) * (h as usize) * 4 {
        anyhow::bail!("an avatar frame of {w}x{h} needs {} bytes, not {}", w as usize * h as usize * 4, px.len());
    }
    count_avatar_frame();
    let mut a = AVATAR.lock().unwrap();
    let seq = a.as_ref().map_or(0, |f| f.seq) + 1;
    *a = Some(AvatarFrame { w, h, px, seq });
    Ok(())
}

/// Forgets the avatar's frame (the run then shows nothing where it is until a new one comes).
pub fn clear_avatar_frame() {
    *AVATAR.lock().unwrap() = None;
}

/// The latest avatar frame at `w`×`h` into `out` (a frame of another size is fitted in the middle, its shape kept;
/// none: transparent). Whether `out` changed (by the frame's number in `seen`).
fn avatar_into(out: &mut Vec<u8>, w: u32, h: u32, seen: &mut u64) -> bool {
    let a = AVATAR.lock().unwrap();
    let Some(f) = a.as_ref() else {
        let changed = *seen != 0 || out.len() != (w * h * 4) as usize;
        if changed {
            out.clear();
            out.resize((w * h * 4) as usize, 0);
            *seen = 0;
        }
        return changed;
    };
    if f.seq == *seen && out.len() == (w * h * 4) as usize {
        return false;
    }
    *seen = f.seq;
    if f.w == w && f.h == h {
        out.clear();
        out.extend_from_slice(&f.px);
        return true;
    }
    // nearest-neighbour fit (the tab draws at the run's size; this is only for a size changed while it runs)
    out.clear();
    out.resize((w * h * 4) as usize, 0);
    let k = (w as f64 / f.w as f64).min(h as f64 / f.h as f64);
    let (dw, dh) = (((f.w as f64 * k) as u32).clamp(1, w), ((f.h as f64 * k) as u32).clamp(1, h));
    let (ox, oy) = ((w - dw) / 2, (h - dh) / 2);
    for y in 0..dh {
        let sy = ((y as f64 + 0.5) / k) as u32;
        let sy = sy.min(f.h - 1);
        for x in 0..dw {
            let sx = (((x as f64 + 0.5) / k) as u32).min(f.w - 1);
            let si = ((sy * f.w + sx) * 4) as usize;
            let di = (((oy + y) * w + ox + x) * 4) as usize;
            out[di..di + 4].copy_from_slice(&f.px[si..si + 4]);
        }
    }
    true
}

/// The avatar's frames for the run (which connects to `l`) until `stop`: raw RGBA of `f`'s size, each one the webview
/// gives sent as it comes (through `relay_frames`, so at the run's pace: about `f.fps` a second, the last one again
/// meanwhile), transparent before the first. It used to send the latest one on a clock of its own at 30 a second, which
/// beat against the webview's own clock: some frames twice, others never, the avatar choppy.
fn feed_avatar(l: std::net::TcpListener, f: Feed, stop: Arc<AtomicBool>) {
    let (w, h) = (f.width, f.height);
    let blank = vec![0u8; w as usize * h as usize * 4];
    relay_frames(
        l,
        f,
        stop,
        None,
        blank,
        move |latest, stop| {
            let mut frame = Vec::new();
            let mut seen = u64::MAX;
            while !stop.load(Ordering::Relaxed) {
                if avatar_into(&mut frame, w, h, &mut seen) {
                    publish(&latest, &frame);
                }
                // a new frame is looked for every 2 ms (with the session's 1 ms timer)
                std::thread::sleep(Duration::from_millis(2));
            }
        },
        || {},
    )
}

/// How a slot shows its source: where (x, y, width, height on the canvas), whether at all, round (a camera; then
/// square, `rect`'s width both ways) and mirrored (a camera); `crop` cuts off part of the source first (left, top,
/// right, bottom, each a fraction of its size). A camera is then cropped to fill its place's shape.
#[derive(Deserialize, Serialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct SlotPlace {
    #[serde(default)]
    pub visible: bool,
    #[serde(default)]
    pub rect: [i32; 4],
    #[serde(default)]
    pub circle: bool,
    #[serde(default)]
    pub mirror: bool,
    #[serde(default)]
    pub crop: [f32; 4],
}

/// What the canvas shows: each slot's place, and which set of HUD pictures (0 or 1).
#[derive(Deserialize, Serialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Place {
    #[serde(default)]
    pub slots: Vec<SlotPlace>,
    #[serde(default)]
    pub set: usize,
}

/// How a scene change looks: "cut", or "fade" (through black) over `ms`.
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Transition {
    pub kind: String,
    #[serde(default)]
    pub ms: u32,
}

/// A live destination: the server's address; the stream key is looked up by `id` among the saved ones.
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Dest {
    pub id: String,
    pub server: String,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CaptureConfig {
    #[serde(default)]
    pub sources: Vec<Source>,
    /// the slots, bottom to top: the source each shows (a source can have several, so that scenes can stack the same
    /// sources in different orders)
    #[serde(default)]
    pub slots: Vec<usize>,
    /// HUD pictures go in: one under each slot and one on top, in two sets (see `planes`)
    #[serde(default)]
    pub hud: bool,
    /// what shows when it starts
    #[serde(default)]
    pub place: Place,
    /// whether the mixed sound goes in (the devices themselves are chosen with `capture_audio`)
    #[serde(default)]
    pub audio: bool,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    /// the Matroska file to record into
    #[serde(default)]
    pub record: Option<String>,
    #[serde(default)]
    pub streams: Vec<Dest>,
    /// h264_nvenc, hevc_nvenc, av1_nvenc, h264_amf, hevc_amf, h264_qsv, hevc_qsv, libx264…
    pub encoder: String,
    /// the encoder's speed/quality preset (p1–p7 for NVENC, ultrafast…veryslow for x264…); empty: a good default
    #[serde(default)]
    pub preset: String,
    /// constant quality for recording (lower is better; 18 high, 23 medium, 28 small)
    #[serde(default = "q23")]
    pub quality: u32,
    /// while streaming too: the recording's own constant quality (a second encoding); none: the stream's
    #[serde(default)]
    pub record_quality: Option<u32>,
    /// video bitrate (kbit/s) while streaming
    #[serde(default = "kbps6000")]
    pub bitrate: u32,
    #[serde(default = "kbps160")]
    pub audio_bitrate: u32,
    #[serde(default = "pw640")]
    pub preview_width: u32,
    /// the preview's JPEG quality (ffmpeg's -q:v: 2 best … 31 worst)
    #[serde(default = "pq7")]
    pub preview_quality: u32,
    /// the canvas colour where nothing covers it ("#rrggbb")
    #[serde(default)]
    pub background: String,
    /// one display filling the canvas straight to a graphics-card encoder, the frames never leaving the card (nothing
    /// can change while it runs)
    #[serde(default)]
    pub fast: bool,
    /// displays grabbed by our own Desktop Duplication (see `dda`, Windows only) instead of an ffmpeg running ddagrab
    /// for each: frames on our own steady clock, not ddagrab's 15.6 ms sleeps (it turns the fast path off)
    #[serde(default)]
    pub own_capture: bool,
    /// the preview's frames a second (none: the canvas's, like OBS's preview; it used to be held at 15, so moving
    /// windows looked choppy; the settings' light preview asks for 15); while only previewing, everything runs at it
    #[serde(default)]
    pub preview_fps: Option<u32>,
    /// the canvas built on the graphics card (see `gpu`) when the scene allows it (`compose_fits`); off: on the
    /// processor (see `cpu`)
    #[serde(default = "yes")]
    pub gpu: bool,
    /// where the run reads the canvas built here, and whether it comes from the graphics card (NV12; else yuv420p);
    /// set when the run starts (none: ffmpeg builds it)
    #[serde(skip)]
    pub canvas_feed: Option<(Feed, bool)>,
    /// the page shows the preview the graphics card draws into the window (see `present`) when the canvas is built
    /// there: no picture is made for the page then (and a preview alone runs no ffmpeg at all)
    #[serde(default)]
    pub native_view: bool,
    /// the canvas comes encoded by the graphics card (see `hwenc`), HEVC or not; set when the run starts
    #[serde(skip)]
    pub canvas_encoded: Option<bool>,
}

fn q23() -> u32 {
    23
}
fn pq7() -> u32 {
    7
}
fn kbps6000() -> u32 {
    6000
}
fn kbps160() -> u32 {
    160
}
fn pw640() -> u32 {
    640
}

/// A size made even (and at least 2).
fn even(v: i32) -> i32 {
    (v.max(2) / 2) * 2
}

impl CaptureConfig {
    pub fn live(&self) -> bool {
        self.record.is_some() || !self.streams.is_empty()
    }
    fn has_video(&self) -> bool {
        !self.slots.is_empty() || self.hud
    }
    /// HUD pictures in each set: one under each slot and one on top.
    pub fn planes(&self) -> usize {
        if self.hud {
            self.slots.len() + 1
        } else {
            0
        }
    }
    /// All the HUD pictures (both sets).
    pub fn huds(&self) -> usize {
        self.planes() * 2
    }
    fn canvas(&self) -> (u32, u32) {
        (self.width.max(16) & !1, self.height.max(16) & !1)
    }
    fn place_of(&self, k: usize) -> SlotPlace {
        self.place.slots.get(k).cloned().unwrap_or_default()
    }
    fn is_camera(&self, k: usize) -> bool {
        matches!(self.slots.get(k).and_then(|&s| self.sources.get(s)), Some(Source::Camera(_)))
    }
    /// Whether source `si` comes into the run as RGB (GDI grabs it, or it is the avatar), so the run turns it into YUV
    /// itself. Displays and games from a feed come as YUV already (BT.709: see `display_args`).
    fn rgb_source(&self, si: usize) -> bool {
        match self.sources.get(si) {
            Some(Source::Screen(s)) => s.gdi && !s.test,
            Some(Source::Window(w)) => !w.test && !w.missing && !(w.wgc() && w.feed.is_some()),
            Some(Source::Avatar(_)) => true,
            _ => false,
        }
    }
    /// The sources that go in (some slot shows them), by ffmpeg input: input `i` is read by sources `inputs()[i]`.
    fn inputs(&self) -> Vec<Vec<usize>> {
        self.input_plan().0
    }
    /// Which ffmpeg input each source that goes in reads (by source; none: it does not go in), and the part of it that
    /// source is (by source; none: all of it). Desktop Duplication grabs a display only once per run, so the sources
    /// of one display share its input, each cut to its own region when their regions differ.
    fn input_plan(&self) -> (Vec<Vec<usize>>, Vec<Option<usize>>, Vec<Option<[i32; 4]>>) {
        let dda = |s: &Source| match s {
            Source::Screen(x) if !x.test && !x.gdi => Some(x.index),
            _ => None,
        };
        let mut groups: Vec<Vec<usize>> = Vec::new();
        let mut of = vec![None; self.sources.len()];
        for (si, s) in self.sources.iter().enumerate() {
            if !self.slots.contains(&si) {
                continue;
            }
            let shared = dda(s).and_then(|ix| groups.iter().position(|g| dda(&self.sources[g[0]]) == Some(ix)));
            match shared {
                Some(g) => {
                    groups[g].push(si);
                    of[si] = Some(g);
                }
                None => {
                    of[si] = Some(groups.len());
                    groups.push(vec![si]);
                }
            }
        }
        let mut cut = vec![None; self.sources.len()];
        for g in &groups {
            let regions: Vec<Option<[i32; 4]>> = g
                .iter()
                .map(|&si| match &self.sources[si] {
                    Source::Screen(x) => x.region,
                    _ => None,
                })
                .collect();
            if regions.iter().any(|r| *r != regions[0]) {
                for (&si, r) in g.iter().zip(&regions) {
                    cut[si] = *r;
                }
            }
        }
        (groups, of, cut)
    }
    /// What the ffmpeg of a display's sources (`group`, see `input_plan`) grabs: all of it (none) when one of them
    /// shows all of it, else the smallest rectangle around their regions (x, y, width, height, even); its size.
    fn relay_rect(&self, group: &[usize]) -> (Option<[i32; 4]>, u32, u32) {
        let mut r: Option<[i32; 4]> = None;
        for &si in group {
            let Some(Source::Screen(s)) = self.sources.get(si) else { continue };
            match s.region {
                None => return (None, s.width.max(2) & !1, s.height.max(2) & !1),
                Some([x, y, w, h]) => {
                    let b = [x, y, x + even(w), y + even(h)];
                    r = Some(match r {
                        None => b,
                        Some(a) => [a[0].min(b[0]), a[1].min(b[1]), a[2].max(b[2]), a[3].max(b[3])],
                    });
                }
            }
        }
        let [x0, y0, x1, y1] = r.unwrap_or([0, 0, 2, 2]);
        let (w, h) = (even(x1 - x0), even(y1 - y0));
        (Some([x0, y0, w, h]), w as u32, h as u32)
    }
    /// Slots that point at no source are dropped.
    fn sanitize(&mut self) {
        let n = self.sources.len();
        self.slots.retain(|&s| s < n);
    }
    /// The preview's frames a second (see `preview_fps`; none: the canvas's, but no more than `PREVIEW_MAX_FPS`), never
    /// more than the canvas's.
    pub fn preview_rate(&self) -> u32 {
        let fps = self.fps.max(1);
        self.preview_fps.unwrap_or(fps.min(PREVIEW_MAX_FPS)).clamp(1, fps)
    }
    /// One display filling the canvas, nothing else, to a graphics-card encoder: the frames stay on the card.
    fn fast_path(&self) -> bool {
        let (w, h) = self.canvas();
        let one_screen = matches!(self.sources.as_slice(), [Source::Screen(s)] if !s.gdi && !s.test && (s.width.max(2) & !1) == w && (s.height.max(2) & !1) == h);
        let p = self.place_of(0);
        self.fast && !self.own_capture && self.live() && !self.hud && self.slots == [0] && one_screen && p.visible && p.rect == [0, 0, w as i32, h as i32] && p.crop == [0.0; 4] && d3d11_encoder(&self.encoder)
    }
    /// Whether the canvas can be built here (on the graphics card or the processor) rather than by ffmpeg: every slot
    /// shows a window grabbed by Windows Graphics Capture, the avatar, or (on the graphics card only, which reads it by
    /// Desktop Duplication itself) a display (cameras and GDI grabs are not drawn here yet).
    fn compose_fits(&self) -> bool {
        self.has_video()
            && !self.fast_path()
            && self.slots.iter().all(|&si| match self.sources.get(si) {
                Some(Source::Window(w)) => w.wgc() && !w.test,
                Some(Source::Avatar(_)) => true,
                Some(Source::Screen(s)) => self.gpu && cfg!(windows) && !s.gdi && !s.test,
                _ => false,
            })
    }
    /// Whether the run takes changes while it goes on (everything but the fast path).
    pub fn live_edit(&self) -> bool {
        self.has_video() && !self.fast_path()
    }
    /// A recording and streams with different settings: two encodings.
    fn two_encodings(&self, streaming: bool) -> bool {
        streaming && self.record.is_some() && self.record_quality.is_some()
    }

    /// The preview is the graphics card's, in the window (the canvas is built there and the page asked for it).
    pub fn view_in_window(&self) -> bool {
        cfg!(windows) && self.native_view && matches!(self.canvas_feed, Some((_, true)))
    }

    /// How the graphics card encodes the run's picture itself (see `hwenc`): for a recording or streams with one of
    /// its H.264/HEVC encoders (not a second encoding for the recording: ffmpeg makes both then).
    fn card_encoding(&self, streaming: bool) -> Option<ts::EncSpec> {
        let enc = self.encoder.as_str();
        let hw = enc.ends_with("_nvenc") || enc.ends_with("_amf") || enc.ends_with("_qsv");
        let hevc = enc.starts_with("hevc");
        if !cfg!(windows) || !self.live() || !self.has_video() || !self.native_view || !hw || !(hevc || enc.starts_with("h264")) || self.two_encodings(streaming) {
            return None;
        }
        // the preset's place in its list, 0 (fastest) … 100
        let pr = preset_for(enc, &self.preset);
        let list: &[&str] = if enc.ends_with("_nvenc") {
            &["p1", "p2", "p3", "p4", "p5", "p6", "p7"]
        } else if enc.ends_with("_amf") {
            &["speed", "balanced", "quality"]
        } else {
            &["veryfast", "faster", "fast", "medium", "slow", "slower", "veryslow"]
        };
        let i = list.iter().position(|p| *p == pr).unwrap_or(list.len() / 2);
        Some(ts::EncSpec {
            hevc,
            fps: self.fps.max(1),
            quality: self.quality,
            cbr: streaming.then_some(self.bitrate),
            effort: (i * 100 / (list.len() - 1).max(1)) as u32,
            bframes: 2,
        })
    }
}

/// "#rrggbb" for ffmpeg ("0xrrggbb"); anything else is black.
fn ff_color(c: &str) -> String {
    let h = c.trim().trim_start_matches('#');
    if h.len() == 6 && h.chars().all(|c| c.is_ascii_hexdigit()) {
        format!("0x{h}")
    } else {
        "black".into()
    }
}

// ---------------------------------------------------------------- the ffmpeg command

/// Escapes a tee slave's file name or URL (`|`, `[`, `]` and `\` are the tee's own).
fn tesc(s: &str) -> String {
    let s = s.replace('\\', "/");
    let mut o = String::new();
    for ch in s.chars() {
        if matches!(ch, '|' | '[' | ']' | '\\') {
            o.push('\\');
        }
        o.push(ch);
    }
    o
}

/// The encoders that take the grabbed frames straight from the graphics card.
fn d3d11_encoder(enc: &str) -> bool {
    enc.ends_with("_nvenc") || enc.ends_with("_amf")
}

/// The preset to use: the asked one when the encoder knows it, else a good default for it.
fn preset_for(enc: &str, asked: &str) -> &'static str {
    const NV: [&str; 7] = ["p1", "p2", "p3", "p4", "p5", "p6", "p7"];
    const AMF: [&str; 3] = ["speed", "balanced", "quality"];
    const X: [&str; 9] = ["ultrafast", "superfast", "veryfast", "faster", "fast", "medium", "slow", "slower", "veryslow"];
    let pick = |list: &[&'static str], def: &'static str| list.iter().find(|p| **p == asked).copied().unwrap_or(def);
    if enc.ends_with("_nvenc") {
        pick(&NV, "p5")
    } else if enc.ends_with("_amf") {
        pick(&AMF, "quality")
    } else if enc.ends_with("_qsv") {
        pick(&X[2..], "medium")
    } else {
        pick(&X, "veryfast")
    }
}

/// Video encoder settings: constant quality for a recording, constant bitrate with a keyframe every 2 s for a stream.
pub fn video_codec_args(enc: &str, fps: u32, quality: u32, bitrate: u32, streaming: bool, preset: &str) -> Vec<String> {
    let mut a: Vec<String> = vec!["-c:v".into(), enc.into()];
    let b = format!("{bitrate}k");
    let buf = format!("{}k", bitrate * 2);
    let q = quality.to_string();
    let pr = preset_for(enc, preset);
    let mut push = |xs: &[&str]| a.extend(xs.iter().map(|s| s.to_string()));
    if enc.ends_with("_nvenc") {
        push(&["-preset", pr, "-tune", "hq"]);
        if streaming {
            push(&["-rc", "cbr", "-b:v", &b, "-maxrate", &b, "-bufsize", &buf]);
        } else {
            push(&["-rc", "vbr", "-cq", &q, "-b:v", "0"]);
        }
        if enc.starts_with("h264") {
            push(&["-profile:v", "high", "-bf", "2"]);
        }
    } else if enc.ends_with("_amf") {
        push(&["-quality", pr]);
        if streaming {
            push(&["-rc", "cbr", "-b:v", &b, "-maxrate", &b, "-bufsize", &buf]);
        } else {
            push(&["-rc", "cqp", "-qp_i", &q, "-qp_p", &q]);
            if !enc.starts_with("av1") {
                push(&["-qp_b", &q]);
            }
        }
    } else if enc.ends_with("_qsv") {
        push(&["-preset", pr]);
        if streaming {
            push(&["-b:v", &b, "-maxrate", &b, "-bufsize", &buf]);
        } else {
            push(&["-global_quality", &q]);
        }
    } else {
        // libx264 / libx265 on the processor
        push(&["-preset", pr]);
        if streaming {
            push(&["-b:v", &b, "-maxrate", &b, "-bufsize", &buf]);
            if enc == "libx264" {
                push(&["-x264-params", "nal-hrd=cbr"]);
            }
        } else {
            push(&["-crf", &q]);
        }
    }
    // a keyframe every two seconds (what Twitch and YouTube ask for; also quick seeking in the recording)
    push(&["-g", &(fps * 2).to_string(), "-keyint_min", &(fps * 2).to_string()]);
    a
}

/// The setpts expression that puts a stream on the run's clock (µs since `t0`).
fn anchor(t0: i64) -> String {
    format!("settb=AVTB,setpts=PTS-STARTPTS+if(eq(N\\,0)\\,st(0\\,RTCTIME-{t0})\\,ld(0))")
}

/// A setpts expression (µs) that keeps a stream of `fps` frames a second on an even beat: the time `raw` gives a frame
/// rounded to one frame after the last one's (`prev`), unless it is further off than that allows (a frame lost, a
/// stall: then it goes back to `raw`, never backwards). Windows wakes sleeping threads on a 15.6 ms tick, so the
/// grabbers' and the canvas's frames come 46…92 ms apart at 15 frames a second: two clocks that both wobble pick the
/// same display frame twice and skip the next whenever they run close (a stutter in the preview and the recording).
fn steady(raw: &str, prev: &str, fps: u32) -> String {
    let p = 1_000_000.0 / fps.max(1) as f64;
    // early by more than a tick (or half a frame): the beat moves there (frames go through late, never early); late
    // by up to 0.3 s (ffmpeg reads an input only when its graph asks for it, which waits on the others): kept
    let early = (p / 2.0).min(20_000.0);
    format!("if(between({raw}-{prev}-{p:.3}\\,-{early:.0}\\,300000)\\,{prev}+{p:.3}\\,max({raw}\\,{prev}+1))")
}

/// `anchor` for a grabber that takes `fps` frames a second (Desktop Duplication, GDI), its frames on an even beat.
fn anchor_steady(t0: i64, fps: u32) -> String {
    format!("settb=AVTB,setpts=if(eq(N\\,0)\\,st(0\\,RTCTIME-{t0})\\,ld(0)+st(1\\,{}))", steady("PTS-STARTPTS", "ld(1)", fps))
}

/// A camera cropped to the shape of `w`×`h` (the middle of it): the crop's width and height expressions.
fn crop_exprs(w: i32, h: i32) -> (String, String) {
    let a = w.max(1) as f64 / h.max(1) as f64;
    (format!("min(iw,ih*{a:.5})"), format!("min(ih,iw/{a:.5})"))
}

/// The user's crop of a slot as the `crop` filter's w, h, x and y (fractions of the source's size, at least 2% left).
fn cut_exprs(c: [f32; 4]) -> [String; 4] {
    let f = |v: f32| v.clamp(0.0, 0.98) as f64;
    let (l, t, r, b) = (f(c[0]), f(c[1]), f(c[2]), f(c[3]));
    let w = (1.0 - l - r).max(0.02);
    let h = (1.0 - t - b).max(0.02);
    let l = l.min(1.0 - w);
    let t = t.min(1.0 - h);
    [format!("iw*{w:.5}"), format!("ih*{h:.5}"), format!("iw*{l:.5}"), format!("ih*{t:.5}")]
}

/// How one part of a slot shows (the camera has a square-cut and a round one): its place, or nothing.
fn view(p: &SlotPlace, camera: bool, round: bool) -> Option<[i32; 4]> {
    if !p.visible || (camera && p.circle != round) || (!camera && round) {
        return None;
    }
    let [x, y, w, h] = p.rect;
    Some(if round { [x, y, even(w), even(w)] } else { [x, y, even(w), even(h)] })
}

/// The whole ffmpeg command line (after the program name). `urls` are the full stream addresses, in `c.streams`
/// order; `audio_port` the mixer's socket when sound goes in; `hud_ports` the sockets the HUD pictures come from (set
/// 0 then set 1); `zmq` the port ffmpeg takes commands on; `planes_on` the part of each HUD picture that shows at the
/// start (none: hidden).
/// The run's input for a feed: stamped as the frames come (the feed keeps a steady pace; what it grabs may stop).
fn feed_input(f: &Feed) -> Vec<String> {
    feed_input_as(f, "yuv420p")
}

/// `feed_input` for frames of another pixel format (the avatar's RGBA).
fn feed_input_as(f: &Feed, pix_fmt: &str) -> Vec<String> {
    [
        "-probesize", "32", "-analyzeduration", "0", "-thread_queue_size", "8", "-use_wallclock_as_timestamps", "1",
        "-f", "rawvideo", "-pix_fmt", pix_fmt, "-video_size", &format!("{}x{}", f.width, f.height), "-framerate", &f.fps.to_string(),
        "-i", &format!("tcp://127.0.0.1:{}", f.port),
    ]
    .iter()
    .map(|x| x.to_string())
    .collect()
}

pub fn build_args(c: &CaptureConfig, urls: &[String], t0: i64, audio_port: Option<u16>, hud_ports: &[u16], zmq: Option<u16>, planes_on: &[Option<[i32; 4]>]) -> Vec<String> {
    let live = c.live();
    let fps = if live { c.fps.max(1) } else { c.preview_rate() };
    let pfps = c.preview_rate().min(fps);
    let (w, h) = c.canvas();
    let mut a: Vec<String> = Vec::new();
    let push = |a: &mut Vec<String>, xs: &[&str]| a.extend(xs.iter().map(|s| s.to_string()));
    // -copyts: the streams keep the times given here (without it the tee output pulls the picture back to zero and
    // the sound would run ahead of it by however long the grabber took to start)
    push(&mut a, &["-hide_banner", "-v", "warning", "-nostats", "-progress", "pipe:2", "-stats_period", "0.5", "-copyts"]);

    // inputs: the sources that some slot shows
    let mut n_in = 0usize;
    // (input, grabbed by Desktop Duplication, frames a second of a grabber here or of a feed)
    let mut src_in: Vec<Option<(usize, bool, Option<u32>)>> = vec![None; c.sources.len()];
    let (groups, _, cuts) = c.input_plan();
    // the canvas built here: one finished frame (NV12 from the graphics card, else yuv420p; BT.709) instead of all
    // the sources
    let gpu = c.canvas_feed.as_ref();
    if let Some((gf, nv12)) = gpu {
        if c.canvas_encoded.is_some() {
            // encoded already (see `hwenc`), with its own times on the run's clock (a second ahead: see `ts::LEAD`);
            // read until its first keyframe tells its size
            push(&mut a, &["-itsoffset", "-1", "-probesize", "8M", "-analyzeduration", "500000", "-thread_queue_size", "512", "-f", "mpegts", "-i", &format!("tcp://127.0.0.1:{}", gf.port)]);
        } else {
            a.extend(feed_input_as(gf, if *nv12 { "nv12" } else { "yuv420p" }));
        }
        n_in += 1;
    }
    for group in groups.iter().filter(|_| gpu.is_none()) {
        let si = group[0];
        let s = &c.sources[si];
        // one display grabbed for several sources: the cursor if any wants it; all of it when they cut it differently
        let any_cursor = group.iter().any(|&x| matches!(&c.sources[x], Source::Screen(o) if o.cursor));
        let whole = group.iter().any(|&x| cuts[x].is_some());
        let mut dda = false;
        // the frames a second of a grabber here or of a feed (whose frames are stamped as they come): put on an even beat
        let mut beat = None;
        match s {
            Source::Screen(s) => {
                let (sw, sh) = (s.width.max(2) & !1, s.height.max(2) & !1);
                if s.test {
                    push(&mut a, &["-re", "-readrate_initial_burst", "0", "-f", "lavfi", "-i", &format!("testsrc2=s={sw}x{sh}:r={fps}")]);
                } else if s.gdi {
                    beat = Some(fps);
                    push(&mut a, &["-f", "gdigrab", "-framerate", &fps.to_string(), "-draw_mouse", if s.cursor { "1" } else { "0" }]);
                    if let Some(r) = s.region {
                        push(&mut a, &["-offset_x", &r[0].to_string(), "-offset_y", &r[1].to_string(), "-video_size", &format!("{sw}x{sh}")]);
                    }
                    push(&mut a, &["-i", "desktop"]);
                } else if let Some(f) = &s.feed {
                    beat = Some(f.fps);
                    a.extend(feed_input(f));
                } else {
                    dda = true;
                    beat = Some(fps);
                    let mut spec = format!("ddagrab=output_idx={}:framerate={fps}:draw_mouse={}", s.index, if any_cursor { 1 } else { 0 });
                    if let (Some(r), false) = (s.region, whole) {
                        spec += &format!(":video_size={sw}x{sh}:offset_x={}:offset_y={}", r[0], r[1]);
                    }
                    push(&mut a, &["-f", "lavfi", "-i", &spec]);
                }
            }
            Source::Camera(cam) => {
                if cam.test {
                    push(&mut a, &["-re", "-readrate_initial_burst", "0", "-f", "lavfi", "-i", "testsrc=s=640x480:r=30"]);
                } else {
                    push(&mut a, &["-f", "dshow", "-rtbufsize", "256M", "-thread_queue_size", "512"]);
                    if cam.mjpeg {
                        push(&mut a, &["-vcodec", "mjpeg"]);
                    }
                    if let Some(sz) = &cam.size {
                        push(&mut a, &["-video_size", sz]);
                    }
                    if let Some(f) = cam.fps {
                        push(&mut a, &["-framerate", &format!("{f}")]);
                    }
                    push(&mut a, &["-i", &format!("video={}", cam.name)]);
                }
            }
            Source::Window(win) => {
                if let (true, Some(f)) = (win.wgc(), &win.feed) {
                    beat = Some(f.fps);
                    a.extend(feed_input(f));
                } else if win.test {
                    push(&mut a, &["-re", "-readrate_initial_burst", "0", "-f", "lavfi", "-i", &format!("testsrc2=s=640x360:r={fps}")]);
                } else if win.missing {
                    // one tiny frame, then the end: its slot shows nothing (as when the window closes mid-run)
                    push(&mut a, &["-f", "lavfi", "-i", "color=c=black:s=16x16:r=1000:d=0.001"]);
                } else {
                    beat = Some(fps);
                    push(&mut a, &["-f", "gdigrab", "-framerate", &fps.to_string(), "-draw_mouse", if win.cursor { "1" } else { "0" }, "-i", &format!("title={}", win.title)]);
                }
            }
            Source::Avatar(av) => {
                if let Some(f) = &av.feed {
                    a.extend(feed_input_as(f, "rgba"));
                } else {
                    // no feed (the arguments alone, in tests): a transparent stand-in of its size
                    let (aw, ah) = av.size();
                    push(&mut a, &["-re", "-readrate_initial_burst", "0", "-f", "lavfi", "-i", &format!("color=c=black@0.0:s={aw}x{ah}:r={},format=rgba", av.rate(fps))]);
                }
            }
        }
        for &x in group {
            src_in[x] = Some((n_in, dda, beat));
        }
        n_in += 1;
    }
    let audio_in = match (audio_port, live) {
        (Some(port), true) => {
            // no probing: ffmpeg would otherwise read seconds of sound before starting anything
            push(&mut a, &["-probesize", "32", "-analyzeduration", "0", "-f", "f32le", "-ar", "48000", "-ac", "2", "-thread_queue_size", "4096", "-i", &format!("tcp://127.0.0.1:{port}")]);
            n_in += 1;
            Some(n_in - 1)
        }
        _ => None,
    };
    let has_video = c.has_video();
    let fast = c.fast_path();
    // the canvas: a plain colour on its own clock, everything laid over it (at the wall clock's pace from the start:
    // by default -re lets half a second through at once, which would put the canvas ahead of the HUD pictures and
    // hold everything up waiting for them)
    let mut color_in = None;
    if has_video && !fast && gpu.is_none() {
        push(&mut a, &["-re", "-readrate_initial_burst", "0", "-f", "lavfi", "-i", &format!("color=c={}:s={w}x{h}:r={fps}", ff_color(&c.background))]);
        color_in = Some(n_in);
        n_in += 1;
    }
    let mut hud_in = Vec::new();
    if !fast && gpu.is_none() {
        for port in hud_ports.iter().take(c.huds()) {
            // a picture now and then (QOI, the canvas's size: the empty parts cost next to nothing), stamped with the
            // time it arrives (to the millisecond); as little probing as ffmpeg allows and one decoding thread
            // (several hold back as many pictures before the first)
            push(
                &mut a,
                &[
                    "-probesize", "32", "-analyzeduration", "1", "-fpsprobesize", "0", "-threads", "1", "-use_wallclock_as_timestamps", "1", "-reinit_filter", "0",
                    "-f", "qoi_pipe", "-framerate", "1000", "-thread_queue_size", "64", "-i", &format!("tcp://127.0.0.1:{port}"),
                ],
            );
            hud_in.push(n_in);
            n_in += 1;
        }
    }

    // the picture
    let mut g: Vec<String> = Vec::new();
    let enc = c.encoder.as_str();
    let streaming = !urls.is_empty();
    let two = live && c.two_encodings(streaming);
    if has_video {
        let anc = anchor(t0);
        if c.canvas_encoded.is_some() {
            // drawn and encoded on the graphics card, the preview drawn into the window there: copied as it is
        } else if let (Some((gf, _)), true) = (gpu, c.view_in_window()) {
            // the preview is drawn into the window by the graphics card: only the recording's frames
            g.push(format!("[0:v]{},setsar=1[b]", anchor_steady(t0, gf.fps)));
            if live {
                if two {
                    g.push(format!("[b]fps={fps},split[r0][q0]"));
                    g.push(format!("[q0]format=nv12,{TAG_709}[q]"));
                } else {
                    g.push(format!("[b]fps={fps}[r0]"));
                }
                g.push(format!("[r0]format=nv12,{TAG_709}[r]"));
            }
        } else if let Some((gf, _)) = gpu {
            // everything is drawn already: on the run's clock, at an even beat, then to the encoder and the preview
            g.push(format!("[0:v]{},setsar=1[b]", anchor_steady(t0, gf.fps)));
            if live {
                if two {
                    g.push(format!("[b]fps={fps},split=3[r0][q0][p0]"));
                    g.push(format!("[q0]format=nv12,{TAG_709}[q]"));
                } else {
                    g.push(format!("[b]fps={fps},split[r0][p0]"));
                }
                g.push(format!("[r0]format=nv12,{TAG_709}[r]"));
                g.push(format!("[p0]fps={pfps},scale={}:-2,format=yuvj420p[p]", c.preview_width));
            } else {
                g.push(format!("[b]fps={pfps},scale={}:-2,format=yuvj420p[p]", c.preview_width));
            }
        } else if fast {
            // the frames never leave the graphics card on their way to the encoder; only the preview is downloaded
            let (i, _, _) = src_in[c.slots[0]].unwrap_or((0, true, None));
            g.push(format!("[{i}:v]{anc},fps={fps},split[r][p0]"));
            g.push(format!("[p0]fps={pfps},hwdownload,format=bgra,scale={}:-2,format=yuvj420p[p]", c.preview_width));
        } else {
            let ci = color_in.unwrap_or(0);
            let z = zmq.map(|p| format!(",zmq=b='tcp\\://127.0.0.1\\:{p}'")).unwrap_or_default();
            // the canvas's frames are stamped with the time they go through: the run's clock (and the sound's, and
            // the HUD pictures'), however long ffmpeg took to start (an anchor on the first frame would put it that
            // far ahead), on an even beat (see `steady`: they go through when the graph gets to them, late and unevenly)
            let clock = format!("RTCTIME-{t0}");
            g.push(format!("[{ci}:v]settb=AVTB,setpts=if(eq(N\\,0)\\,st(0\\,{clock})\\,st(0\\,{})),format=yuv420p{z}[b0]", steady(&clock, "ld(0)", fps)));
            // each input once on the run's clock, split for the slots of its sources (those sharing a display each
            // cut to their part)
            let mut feeds: Vec<Vec<String>> = vec![Vec::new(); c.sources.len()];
            for group in &groups {
                let Some((i, dda, beat)) = src_in[group[0]] else { continue };
                let dl = if dda { "hwdownload,format=bgra," } else { "" };
                let anc = match beat {
                    Some(r) => anchor_steady(t0, r),
                    _ => anc.clone(),
                };
                let fmt = if matches!(c.sources[group[0]], Source::Camera(_)) { ",format=yuv420p" } else { "" };
                // a relayed display comes as the rectangle around its sources' regions: cut from there
                let (ox, oy) = match &c.sources[group[0]] {
                    Source::Screen(s) if s.feed.is_some() => c.relay_rect(group).0.map_or((0, 0), |r| (r[0], r[1])),
                    _ => (0, 0),
                };
                let mut outs: Vec<String> = Vec::new();
                let mut cut_cmds: Vec<String> = Vec::new();
                for &si in group {
                    let uses = c.slots.iter().filter(|&&x| x == si).count();
                    for u in 0..uses {
                        let label = format!("s{si}_{u}");
                        if let Some(r) = cuts[si] {
                            let raw = format!("x{si}_{u}");
                            cut_cmds.push(format!("[{raw}]crop=w={}:h={}:x={}:y={}[{label}]", r[2].max(2) & !1, r[3].max(2) & !1, (r[0] - ox).max(0), (r[1] - oy).max(0)));
                            outs.push(raw);
                        } else {
                            outs.push(label.clone());
                        }
                        feeds[si].push(label);
                    }
                }
                if outs.len() == 1 {
                    g.push(format!("[{i}:v]{dl}{anc}{fmt},setsar=1[{}]", outs[0]));
                } else {
                    g.push(format!("[{i}:v]{dl}{anc}{fmt},setsar=1,split={}{}", outs.len(), outs.iter().map(|l| format!("[{l}]")).collect::<String>()));
                }
                g.extend(cut_cmds);
            }
            let mut cur = "b0".to_string();
            let mut n = 0usize;
            let mut over = |g: &mut Vec<String>, cur: &mut String, label: &str, name: &str, x: i32, y: i32, on: bool, eof: &str| {
                n += 1;
                g.push(format!("[{cur}][{label}]overlay@{name}=x={x}:y={y}:enable={}:eof_action={eof}:format=yuv420[o{n}]", on as u8));
                *cur = format!("o{n}");
            };
            let planes = c.planes();
            let plane = |g: &mut Vec<String>, cur: &mut String, over: &mut dyn FnMut(&mut Vec<String>, &mut String, &str, &str, i32, i32, bool, &str), j: usize| {
                for set in 0..2 {
                    let idx = set * planes + j;
                    if let Some(&i) = hud_in.get(idx) {
                        // already on the wall clock: onto the run's, a little ahead (see HUD_AHEAD); cut down to what is drawn on it (only that is
                        // converted and blended in). The conversion is a named scale: commands set it up again when
                        // the crop changes size (the one ffmpeg would insert keeps converting the old size)
                        let on = planes_on.get(idx).copied().flatten();
                        let [x, y, cw, ch] = on.unwrap_or(NO_CROP);
                        g.push(format!("[{i}:v]settb=AVTB,setpts=PTS-{},crop@k{set}_{j}=w={cw}:h={ch}:x={x}:y={y},scale@y{set}_{j}=w={cw}:h={ch}:{TO_709},format=yuva420p,{UNTAG}[h{set}_{j}]", t0 - HUD_AHEAD));
                        over(g, cur, &format!("h{set}_{j}"), &format!("h{set}_{j}"), x, y, on.is_some(), "repeat");
                    }
                }
            };
            for (k, &si) in c.slots.iter().enumerate() {
                if planes > 0 {
                    plane(&mut g, &mut cur, &mut over, k);
                }
                let feed = feeds[si].remove(0);
                let p = c.place_of(k);
                let camera = c.is_camera(k);
                let size = |v: Option<[i32; 4]>| v.map(|r| (r[2], r[3])).unwrap_or((2, 2));
                let at = |v: Option<[i32; 4]>| v.map(|r| (r[0], r[1])).unwrap_or((0, 0));
                if camera {
                    // a square-cut picture and a round one, each shown or not
                    let (vr, vc) = (view(&p, true, false), view(&p, true, true));
                    let (cw, chh) = crop_exprs(p.rect[2], p.rect[3]);
                    let ((rw, rh), (cw2, ch2)) = (size(vr), size(vc));
                    let [xw, xh, xx, xy] = cut_exprs(p.crop);
                    g.push(format!("[{feed}]hflip@m{k}=enable={},crop@x{k}=w={xw}:h={xh}:x={xx}:y={xy},split[t{k}][u{k}]", p.mirror as u8));
                    g.push(format!("[t{k}]crop@r{k}=w='{}':h='{}',scale@r{k}=w={rw}:h={rh}:eval=frame,setsar=1[v{k}]", cw.replace(',', "\\,"), chh.replace(',', "\\,")));
                    g.push(format!(
                        "color=c=white:s={ROUND}x{ROUND}:r=30:d=1,format=gray,geq=lum='255*lte(hypot(X-{r}+0.5\\,Y-{r}+0.5)\\,{r})',loop=loop=-1:size=1[m{k}]",
                        r = ROUND / 2
                    ));
                    g.push(format!("[u{k}]crop=w='min(iw\\,ih)':h='min(iw\\,ih)',scale={ROUND}:{ROUND},format=yuva420p[q{k}]"));
                    g.push(format!("[q{k}][m{k}]alphamerge,scale@c{k}=w={cw2}:h={ch2}:eval=frame,setsar=1[w{k}]"));
                    let (x, y) = at(vr);
                    over(&mut g, &mut cur, &format!("v{k}"), &format!("r{k}"), x, y, vr.is_some(), "pass");
                    let (x, y) = at(vc);
                    over(&mut g, &mut cur, &format!("w{k}"), &format!("c{k}"), x, y, vc.is_some(), "pass");
                } else {
                    let v = view(&p, false, false);
                    let (sw, sh) = size(v);
                    let [xw, xh, xx, xy] = cut_exprs(p.crop);
                    // the avatar keeps its transparency (the overlay blends it in)
                    let is_avatar = matches!(c.slots.get(k).and_then(|&s| c.sources.get(s)), Some(Source::Avatar(_)));
                    let pf = if is_avatar { "yuva420p" } else { "yuv420p" };
                    // a source that comes as RGB is turned into YUV here: as BT.709 (see TO_709)
                    let (to, untag) = if c.slots.get(k).is_some_and(|&s| c.rgb_source(s)) { (format!(":{TO_709}"), format!(",{UNTAG}")) } else { (String::new(), String::new()) };
                    g.push(format!("[{feed}]crop@x{k}=w={xw}:h={xh}:x={xx}:y={xy},scale@r{k}=w={sw}:h={sh}:eval=frame{to},format={pf}{untag},setsar=1[v{k}]"));
                    let (x, y) = at(v);
                    // the avatar's feed ends a moment before the run when it stops: its last frame stays
                    over(&mut g, &mut cur, &format!("v{k}"), &format!("r{k}"), x, y, v.is_some(), if is_avatar { "repeat" } else { "pass" });
                }
            }
            if planes > 0 {
                plane(&mut g, &mut cur, &mut over, c.slots.len());
            }
            // a fade through black for scene changes (off: passed through untouched)
            let b = "f";
            g.push(format!("[{cur}]eq@fade=enable=0[{b}]"));
            if live {
                if two {
                    g.push(format!("[{b}]fps={fps},split=3[r0][q0][p0]"));
                    g.push(format!("[q0]format=nv12,{TAG_709}[q]"));
                } else {
                    g.push(format!("[{b}]fps={fps},split[r0][p0]"));
                }
                g.push(format!("[r0]format=nv12,{TAG_709}[r]"));
                g.push(format!("[p0]fps={pfps},scale={}:-2,format=yuvj420p[p]", c.preview_width));
            } else {
                g.push(format!("[{b}]fps={pfps},scale={}:-2,format=yuvj420p[p]", c.preview_width));
            }
        }
        if !g.is_empty() {
            push(&mut a, &["-filter_complex", &g.join(";")]);
        }
    }

    // the outputs: one encoding for the file and every server (or a second one for the file); the graphics card's
    // stream copied to each (the file on its own then: Matroska and FLV want the codec tagged differently, and the
    // tee hands every server the same tag)
    if live {
        let aac = |a: &mut Vec<String>, ai: usize| push(a, &["-map", &format!("{ai}:a"), "-c:a", "aac", "-b:a", &format!("{}k", c.audio_bitrate), "-ar", "48000", "-ac", "2"]);
        let copied = c.canvas_encoded;
        let hevc = copied == Some(true);
        let rec_alone = two || copied.is_some();
        if !rec_alone || !urls.is_empty() {
            if has_video && copied.is_some() {
                // FLV's codec ids (H.264's; HEVC's of Enhanced RTMP)
                push(&mut a, &["-map", "0:v", "-c:v", "copy", "-tag:v", if hevc { "0x68766331" } else { "7" }]);
            } else if has_video {
                push(&mut a, &["-map", "[r]"]);
                a.extend(video_codec_args(enc, fps, c.quality, c.bitrate, streaming, &c.preset));
                // the picture is BT.709 (on the fast path the encoder converts the display's RGB itself and tags it)
                if !fast {
                    push(&mut a, &COLOR_ARGS);
                }
            }
            if let Some(ai) = audio_in {
                aac(&mut a, ai);
            }
            let mut slaves: Vec<String> = Vec::new();
            if let (Some(path), false) = (&c.record, rec_alone) {
                slaves.push(format!("[f=matroska]{}", tesc(path)));
            }
            for u in urls {
                // its own queue (a slow network never holds up the recording), reconnecting every few seconds when the
                // connection drops, starting again on a keyframe
                slaves.push(format!("[f=flv:onfail=ignore:use_fifo=1]{}", tesc(u)));
            }
            push(&mut a, &["-flags", "+global_header", "-max_muxing_queue_size", "4096"]);
            if !urls.is_empty() {
                // the queues' settings (the tee hands them to every queue; the recording has none and writes straight to disk)
                push(
                    &mut a,
                    &["-fifo_options", "attempt_recovery=1:recover_any_error=1:max_recovery_attempts=0:recovery_wait_time=3:restart_with_keyframe=1:drop_pkts_on_overflow=1:queue_size=600"],
                );
            }
            push(&mut a, &["-f", "tee", &slaves.join("|")]);
        }
        if let (true, Some(path)) = (rec_alone, &c.record) {
            // the recording at its own quality, or the graphics card's stream as it is
            if has_video && copied.is_some() {
                push(&mut a, &["-map", "0:v", "-c:v", "copy", "-tag:v", if hevc { "HEVC" } else { "H264" }]);
            } else if has_video {
                push(&mut a, &["-map", "[q]"]);
                a.extend(video_codec_args(enc, fps, c.record_quality.unwrap_or(c.quality), c.bitrate, false, &c.preset));
                push(&mut a, &COLOR_ARGS);
            }
            if let Some(ai) = audio_in {
                aac(&mut a, ai);
            }
            push(&mut a, &["-max_muxing_queue_size", "4096", "-f", "matroska", path]);
        }
    }
    if has_video && !c.view_in_window() {
        let pq = c.preview_quality.clamp(2, 31).to_string();
        // each picture out as soon as it is made (not when the pipe's buffer fills)
        push(&mut a, &["-map", "[p]", "-c:v", "mjpeg", "-q:v", &pq, "-flush_packets", "1", "-f", "image2pipe", "pipe:1"]);
    }
    a
}

// ---------------------------------------------------------------- a run

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Stats {
    pub frame: u64,
    pub fps: f64,
    pub drops: u64,
    pub dups: u64,
    pub kbps: f64,
    /// written so far (bytes)
    pub size: u64,
    pub out_us: i64,
    /// ffmpeg has finished (on its own when not stopped: an error)
    pub ended: bool,
    /// the last messages ffmpeg printed (warnings and errors)
    pub messages: Vec<String>,
    /// tee slaves that gave up (the recording is slave 0 when it goes through the tee)
    pub failed: Vec<usize>,
    /// the streams (by their order) that gave up
    pub failed_streams: Vec<usize>,
    /// stream slaves that lost their connection and are trying again
    pub retrying: Vec<usize>,
    /// the avatar's frames a second as they come from the webview (0: none)
    pub avatar_fps: f64,
    /// the canvas is built on the graphics card (else on the processor: here or by ffmpeg)
    pub gpu: bool,
    /// the canvas is built here (on the graphics card or the processor), not by ffmpeg
    pub own_canvas: bool,
    /// the preview is drawn into the window by the graphics card (see `present`): the page leaves its place clear
    pub native: bool,
    /// the graphics card encodes the picture itself (see `hwenc`)
    pub card_encodes: bool,
    /// the sources (by their index in the run) whose picture stopped (a window closed, a camera unplugged) or that
    /// were not there when it started; the run goes on without them
    pub lost: Vec<usize>,
    /// ffmpeg's inputs that ended with an error ("[in#2/gdigrab @ …] Error during demuxing: I/O error")
    #[serde(skip)]
    lost_inputs: Vec<usize>,
}

// ---------------------------------------------------------------- HUD pictures

const PNG_SIG: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// A PNG's width and height (from its header).
pub fn png_size(b: &[u8]) -> Option<(u32, u32)> {
    if b.len() < 24 || b[..8] != PNG_SIG || &b[12..16] != b"IHDR" {
        return None;
    }
    let be = |i: usize| u32::from_be_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]]);
    Some((be(16), be(20)))
}

/// A PNG as RGBA pixels (fully transparent ones all zero).
fn png_rgba(b: &[u8]) -> anyhow::Result<(u32, u32, Vec<u8>)> {
    let mut d = png::Decoder::new(std::io::Cursor::new(b));
    d.set_transformations(png::Transformations::normalize_to_color8());
    let mut r = d.read_info()?;
    let mut buf = vec![0u8; r.output_buffer_size()];
    let info = r.next_frame(&mut buf)?;
    let (w, h) = (info.width, info.height);
    let n = w as usize * h as usize;
    let mut px = Vec::with_capacity(n * 4);
    let src = &buf[..info.buffer_size()];
    match info.color_type {
        png::ColorType::Rgba => px.extend_from_slice(&src[..n * 4]),
        png::ColorType::Rgb => src.chunks_exact(3).take(n).for_each(|p| px.extend_from_slice(&[p[0], p[1], p[2], 255])),
        png::ColorType::GrayscaleAlpha => src.chunks_exact(2).take(n).for_each(|p| px.extend_from_slice(&[p[0], p[0], p[0], p[1]])),
        png::ColorType::Grayscale => src.iter().take(n).for_each(|&v| px.extend_from_slice(&[v, v, v, 255])),
        png::ColorType::Indexed => anyhow::bail!("an indexed PNG"),
    }
    for p in px.chunks_exact_mut(4) {
        if p[3] == 0 {
            p.copy_from_slice(&[0, 0, 0, 0]);
        }
    }
    Ok((w, h, px))
}

/// The part of a `w`×`h` RGBA picture with anything drawn on it, on even pixels (x, y, width, height); none: empty.
fn drawn(w: u32, h: u32, px: &[u8]) -> Option<[i32; 4]> {
    let (w, h) = (w as usize, h as usize);
    let (mut x0, mut y0, mut x1, mut y1) = (usize::MAX, usize::MAX, 0usize, 0usize);
    for y in 0..h {
        let row = &px[y * w * 4..(y + 1) * w * 4];
        let Some(first) = row.chunks_exact(4).position(|p| p[3] != 0) else { continue };
        let last = w - 1 - row.chunks_exact(4).rev().position(|p| p[3] != 0).unwrap_or(0);
        x0 = x0.min(first);
        x1 = x1.max(last + 1);
        y0 = y0.min(y);
        y1 = y + 1;
    }
    if x0 == usize::MAX {
        return None;
    }
    let (x0, y0) = (x0 & !1, y0 & !1);
    let (x1, y1) = (((x1 + 1) & !1).min(w), ((y1 + 1) & !1).min(h));
    Some([x0 as i32, y0 as i32, (x1 - x0).max(2) as i32, (y1 - y0).max(2) as i32])
}

/// RGBA pixels as a QOI picture (the Quite OK Image format: long runs of the same pixel take a byte per 62), its
/// length a multiple of 4096 bytes: ffmpeg reads a picture stream in pieces of that size and would hold the end of a
/// picture back until the next one filled the piece.
fn qoi(w: u32, h: u32, px: &[u8]) -> Vec<u8> {
    let (q, _) = qoi_with(w, h, px, 0);
    let more = (4096 - q.len() % 4096) % 4096;
    if more == 0 {
        return q;
    }
    qoi_with(w, h, px, more).0
}

/// QOI with `pad` bytes more than it needs (runs split up, pixels written out in full); what could not be added.
fn qoi_with(w: u32, h: u32, px: &[u8], mut pad: usize) -> (Vec<u8>, usize) {
    let mut out = Vec::with_capacity(22 + px.len() / 16 + pad);
    out.extend_from_slice(b"qoif");
    out.extend_from_slice(&w.to_be_bytes());
    out.extend_from_slice(&h.to_be_bytes());
    out.extend_from_slice(&[4, 0]);
    // (a decoder files every pixel it makes under its hash, runs included)
    let hash = |p: [u8; 4]| (p[0] as usize * 3 + p[1] as usize * 5 + p[2] as usize * 7 + p[3] as usize * 11) % 64;
    let mut index = [[0u8; 4]; 64];
    let mut prev = [0u8, 0, 0, 255];
    let mut run = 0usize;
    // `run` more of pixel `p`: at least a byte per 62 of them; to pad, a byte each, then each written out (as no
    // difference: 2 bytes, in full: 4 or 5)
    fn flush(out: &mut Vec<u8>, run: usize, p: [u8; 4], pad: &mut usize) {
        let least = run.div_ceil(62);
        let ops = (least + *pad).min(run);
        *pad -= ops - least;
        if *pad == 0 {
            let mut left = run;
            for k in 0..ops {
                let n = left.div_ceil(ops - k);
                out.push(0xC0 | (n - 1) as u8);
                left -= n;
            }
            return;
        }
        for _ in 0..run {
            match *pad {
                0 => out.push(0xC0),
                1 | 2 => {
                    out.extend_from_slice(&[0xA0, 0x88]);
                    *pad -= 1;
                }
                3 => {
                    out.extend_from_slice(&[0xFE, p[0], p[1], p[2]]);
                    *pad -= 3;
                }
                _ => {
                    out.extend_from_slice(&[0xFF, p[0], p[1], p[2], p[3]]);
                    *pad -= 4;
                }
            }
        }
    }
    let n = w as usize * h as usize;
    for p in px.chunks_exact(4).take(n) {
        let p = [p[0], p[1], p[2], p[3]];
        if p == prev {
            run += 1;
            continue;
        }
        if run > 0 {
            flush(&mut out, run, prev, &mut pad);
            index[hash(prev)] = prev;
            run = 0;
        }
        let at = hash(p);
        let mut op = [0u8; 5];
        let len = if index[at] == p {
            op[0] = at as u8;
            1
        } else if p[3] == prev[3] {
            let d = |a: u8, b: u8| a.wrapping_sub(b) as i8 as i32;
            let (vr, vg, vb) = (d(p[0], prev[0]), d(p[1], prev[1]), d(p[2], prev[2]));
            let (vgr, vgb) = (vr - vg, vb - vg);
            if (-2..=1).contains(&vr) && (-2..=1).contains(&vg) && (-2..=1).contains(&vb) {
                op[0] = 0x40 | (((vr + 2) as u8) << 4) | (((vg + 2) as u8) << 2) | (vb + 2) as u8;
                1
            } else if (-32..=31).contains(&vg) && (-8..=7).contains(&vgr) && (-8..=7).contains(&vgb) {
                op[0] = 0x80 | (vg + 32) as u8;
                op[1] = (((vgr + 8) as u8) << 4) | (vgb + 8) as u8;
                2
            } else {
                op[..4].copy_from_slice(&[0xFE, p[0], p[1], p[2]]);
                4
            }
        } else {
            op = [0xFF, p[0], p[1], p[2], p[3]];
            5
        };
        index[at] = p;
        if len < 5 && pad >= 5 - len {
            pad -= 5 - len;
            out.extend_from_slice(&[0xFF, p[0], p[1], p[2], p[3]]);
        } else {
            out.extend_from_slice(&op[..len]);
        }
        prev = p;
    }
    if run > 0 {
        flush(&mut out, run, prev, &mut pad);
    }
    out.extend_from_slice(&[0, 0, 0, 0, 0, 0, 0, 1]);
    (out, pad)
}

/// A QOI picture's width and height (from its header).
fn qoi_size(b: &[u8]) -> Option<(u32, u32)> {
    if b.len() < 14 || &b[..4] != b"qoif" {
        return None;
    }
    let be = |i: usize| u32::from_be_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]]);
    Some((be(4), be(8)))
}

/// A fully transparent QOI picture.
fn blank_qoi(w: u32, h: u32) -> Vec<u8> {
    qoi(w, h, &vec![0u8; w as usize * h as usize * 4])
}

/// A HUD picture as ffmpeg gets it.
#[derive(Clone)]
struct HudPic {
    qoi: Arc<Vec<u8>>,
    /// the same picture as RGBA (for the canvas built on the graphics card)
    rgba: Arc<Vec<u8>>,
    size: (u32, u32),
    /// the part drawn on (none: nothing)
    part: Option<[i32; 4]>,
}

#[derive(Clone, Default)]
struct Pic {
    data: Option<HudPic>,
    /// changes with every new picture
    gen: u64,
    /// the picture last sent to ffmpeg, and when it first was
    written: Option<(u64, Instant)>,
}

#[derive(Default)]
struct Pics {
    list: Vec<Pic>,
    next: u64,
}

/// The HUD pictures as the panel last sent them (the canvas's size): set 0, then set 1. They outlive a run: a
/// restarted run picks them up at once.
#[derive(Default)]
pub struct HudStore {
    pics: Mutex<Pics>,
}

impl HudStore {
    /// A new picture `i` (PNG); an empty one: nothing there.
    pub fn set(&self, i: usize, png: Vec<u8>) -> anyhow::Result<()> {
        if i >= 64 {
            anyhow::bail!("too many HUD pictures");
        }
        let data = if png.is_empty() {
            None
        } else {
            if png_size(&png).is_none() {
                anyhow::bail!("not a PNG");
            }
            let (w, h, px) = png_rgba(&png)?;
            let part = drawn(w, h, &px);
            Some(HudPic { qoi: Arc::new(qoi(w, h, &px)), rgba: Arc::new(px), size: (w, h), part })
        };
        let mut p = self.pics.lock().unwrap();
        if p.list.len() <= i {
            p.list.resize(i + 1, Pic::default());
        }
        p.next += 1;
        let g = p.next;
        let e = &mut p.list[i];
        e.data = data;
        e.gen = g;
        Ok(())
    }
    /// Forgets the pictures from `n` on (there are fewer now).
    pub fn keep(&self, n: usize) {
        self.pics.lock().unwrap().list.truncate(n);
    }
    fn get(&self, i: usize) -> (Option<Arc<Vec<u8>>>, u64) {
        self.pics.lock().unwrap().list.get(i).map(|p| (p.data.as_ref().map(|d| d.qoi.clone()), p.gen)).unwrap_or((None, 0))
    }
    /// Picture `i` as RGBA, its size and the part drawn on (none: nothing there), and its number (it changes with every
    /// new one).
    #[allow(clippy::type_complexity)]
    fn rgba(&self, i: usize) -> (Option<(Arc<Vec<u8>>, (u32, u32), Option<[i32; 4]>)>, u64) {
        self.pics.lock().unwrap().list.get(i).map(|p| (p.data.as_ref().map(|d| (d.rgba.clone(), d.size, d.part)), p.gen)).unwrap_or((None, 0))
    }
    #[cfg(test)]
    fn has(&self, i: usize) -> bool {
        self.pics.lock().unwrap().list.get(i).map(|p| p.data.is_some()).unwrap_or(false)
    }
    /// The part of picture `i` to show on a `canvas`-sized one (none: nothing drawn, or the picture is of another
    /// size). While a new picture is on its way, also what the one before it covered (`now`), so that neither is
    /// cut short.
    fn part(&self, i: usize, canvas: (u32, u32), now: Option<[i32; 4]>) -> Option<[i32; 4]> {
        let p = self.pics.lock().unwrap();
        let e = p.list.get(i)?;
        let d = e.data.as_ref()?;
        if d.size != canvas {
            return None;
        }
        let part = d.part?;
        let settled = e.written.map(|(g, at)| g == e.gen && at.elapsed() >= HUD_SETTLE).unwrap_or(false);
        Some(match now {
            Some(n) if !settled => {
                let (x0, y0) = (n[0].min(part[0]), n[1].min(part[1]));
                let (x1, y1) = ((n[0] + n[2]).max(part[0] + part[2]), (n[1] + n[3]).max(part[1] + part[3]));
                [x0, y0, x1 - x0, y1 - y0]
            }
            _ => part,
        })
    }
    fn mark_written(&self, i: usize, gen: u64) {
        let mut p = self.pics.lock().unwrap();
        if let Some(e) = p.list.get_mut(i) {
            if e.written.map(|w| w.0) != Some(gen) {
                e.written = Some((gen, Instant::now()));
            }
        }
    }
    /// Picture `i` has been in ffmpeg long enough to show (or there is none).
    fn settled(&self, i: usize) -> bool {
        let p = self.pics.lock().unwrap();
        match p.list.get(i) {
            Some(e) if e.data.is_some() => e.written.map(|(g, at)| g == e.gen && at.elapsed() >= HUD_SETTLE).unwrap_or(false),
            _ => true,
        }
    }
}

/// Sends HUD picture `i` to ffmpeg (which connects to `l`): at once when it changes, else `HUD_FPS` times a second,
/// until `stop`. Nothing there, or a picture of the wrong size (the canvas changed and the panel has not caught up),
/// is sent as the transparent `blank`.
fn feed_hud(l: std::net::TcpListener, store: Arc<HudStore>, i: usize, size: (u32, u32), blank: Arc<Vec<u8>>, stop: Arc<AtomicBool>) {
    let _ = l.set_nonblocking(true);
    let until = Instant::now() + Duration::from_secs(30);
    let mut s = loop {
        match l.accept() {
            Ok((s, _)) => break s,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                if stop.load(Ordering::Relaxed) || Instant::now() > until {
                    return;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(_) => return,
        }
    };
    let _ = s.set_nonblocking(false);
    let _ = s.set_nodelay(true);
    let period = Duration::from_micros(1_000_000 / HUD_FPS as u64);
    // enough at once for ffmpeg to start on it right away (it reads a few kilobytes before it does)
    let mut sent = 0;
    while sent < 8192 {
        if s.write_all(&blank).is_err() {
            return;
        }
        sent += blank.len();
    }
    let mut next = Instant::now();
    let mut last = u64::MAX;
    while !stop.load(Ordering::Relaxed) {
        let (pic, gen) = store.get(i);
        if gen != last || Instant::now() >= next {
            let data = pic.filter(|p| qoi_size(p) == Some(size)).unwrap_or_else(|| blank.clone());
            if s.write_all(&data).is_err() {
                return;
            }
            store.mark_written(i, gen);
            last = gen;
            next = Instant::now() + period;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

// ---------------------------------------------------------------- changes while it runs (ZeroMQ)

/// A minimal ZeroMQ client (ZMTP 3.0, a DEALER socket, no security) for ffmpeg's `zmq` filter, which takes
/// "target command argument" requests and answers each with "code message".
struct Zmq {
    s: TcpStream,
}

impl Zmq {
    fn connect(port: u16, stop: &dyn Fn() -> bool, wait: Duration) -> Option<Zmq> {
        let until = Instant::now() + wait;
        let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
        while !stop() && Instant::now() < until {
            if let Ok(s) = TcpStream::connect_timeout(&addr, Duration::from_millis(300)) {
                if let Ok(z) = Zmq::handshake(s) {
                    return Some(z);
                }
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        None
    }

    fn handshake(s: TcpStream) -> std::io::Result<Zmq> {
        s.set_read_timeout(Some(Duration::from_secs(3)))?;
        s.set_nodelay(true)?;
        let mut z = Zmq { s };
        // greeting: signature, version 3.0, the NULL mechanism, not a server
        let mut g = [0u8; 64];
        g[0] = 0xFF;
        g[9] = 0x7F;
        g[10] = 3;
        g[12..16].copy_from_slice(b"NULL");
        z.s.write_all(&g)?;
        let mut peer = [0u8; 64];
        z.s.read_exact(&mut peer)?;
        if peer[0] != 0xFF || peer[9] != 0x7F || peer[10] < 3 {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "not ZeroMQ"));
        }
        let mut body = vec![5u8];
        body.extend_from_slice(b"READY");
        body.push(11);
        body.extend_from_slice(b"Socket-Type");
        body.extend_from_slice(&6u32.to_be_bytes());
        body.extend_from_slice(b"DEALER");
        let mut f = vec![0x04, body.len() as u8];
        f.extend_from_slice(&body);
        z.s.write_all(&f)?;
        let (flags, data) = z.frame()?;
        if flags & 0x04 == 0 || !data.starts_with(b"\x05READY") {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "no READY"));
        }
        Ok(z)
    }

    fn frame(&mut self) -> std::io::Result<(u8, Vec<u8>)> {
        let mut f = [0u8; 1];
        self.s.read_exact(&mut f)?;
        let n = if f[0] & 0x02 != 0 {
            let mut b = [0u8; 8];
            self.s.read_exact(&mut b)?;
            u64::from_be_bytes(b) as usize
        } else {
            let mut b = [0u8; 1];
            self.s.read_exact(&mut b)?;
            b[0] as usize
        };
        let mut d = vec![0u8; n];
        self.s.read_exact(&mut d)?;
        Ok((f[0], d))
    }

    /// Sends the requests at once (ffmpeg takes them all before its next frame); the answers, in order.
    fn send(&mut self, reqs: &[String]) -> std::io::Result<Vec<String>> {
        if reqs.is_empty() {
            return Ok(Vec::new());
        }
        let mut out = Vec::new();
        for r in reqs {
            let b = r.as_bytes();
            // an empty delimiter, then the request
            out.extend_from_slice(&[0x01, 0x00]);
            if b.len() < 256 {
                out.extend_from_slice(&[0x00, b.len() as u8]);
            } else {
                out.push(0x02);
                out.extend_from_slice(&(b.len() as u64).to_be_bytes());
            }
            out.extend_from_slice(b);
        }
        self.s.write_all(&out)?;
        let mut rep = Vec::new();
        while rep.len() < reqs.len() {
            let (f, d) = self.frame()?;
            if f & 0x05 == 0 {
                rep.push(String::from_utf8_lossy(&d).to_string());
            }
        }
        Ok(rep)
    }
}

/// The crop of a HUD picture that has never shown.
const NO_CROP: [i32; 4] = [0, 0, 2, 2];

/// What the canvas shows right now, as far as the commands go.
#[derive(Clone, PartialEq, Debug)]
struct Shown {
    slots: Vec<SlotPlace>,
    /// the part of each HUD picture shown (none: hidden)
    planes: Vec<Option<[i32; 4]>>,
}

/// The commands that take slot `k` from `a` to `b`.
fn slot_cmds(k: usize, camera: bool, a: &SlotPlace, b: &SlotPlace, out: &mut Vec<String>) {
    if camera && a.mirror != b.mirror {
        out.push(format!("hflip@m{k} enable {}", b.mirror as u8));
    }
    if a.crop != b.crop {
        let (ea, eb) = (cut_exprs(a.crop), cut_exprs(b.crop));
        for (i, cmd) in ["w", "h", "x", "y"].iter().enumerate() {
            if ea[i] != eb[i] {
                out.push(format!("crop@x{k} {cmd} {}", eb[i]));
            }
        }
    }
    let parts: &[(&str, bool)] = if camera { &[("r", false), ("c", true)] } else { &[("r", false)] };
    for &(tag, round) in parts {
        let (va, vb) = (view(a, camera, round), view(b, camera, round));
        match (va, vb) {
            (Some(_), None) => {
                // hidden, and made tiny so that it costs nothing
                out.push(format!("overlay@{tag}{k} enable 0"));
                out.push(format!("scale@{tag}{k} w 2"));
                out.push(format!("scale@{tag}{k} h 2"));
            }
            (None, None) => {}
            (va, Some(r)) => {
                if va.map(|v| (v[2], v[3])) != Some((r[2], r[3])) {
                    if camera && !round {
                        let (cw, ch) = crop_exprs(r[2], r[3]);
                        out.push(format!("crop@r{k} w {cw}"));
                        out.push(format!("crop@r{k} h {ch}"));
                    }
                    out.push(format!("scale@{tag}{k} w {}", r[2]));
                    out.push(format!("scale@{tag}{k} h {}", r[3]));
                }
                if va.map(|v| (v[0], v[1])) != Some((r[0], r[1])) {
                    out.push(format!("overlay@{tag}{k} x {}", r[0]));
                    out.push(format!("overlay@{tag}{k} y {}", r[1]));
                }
                if va.is_none() {
                    out.push(format!("overlay@{tag}{k} enable 1"));
                }
            }
        }
    }
}

/// The commands that take the canvas from `a` to `b`; `crops` where each HUD picture's crop is (kept up to date).
fn diff_cmds(cams: &[bool], planes: usize, a: &Shown, b: &Shown, crops: &mut [[i32; 4]]) -> Vec<String> {
    let mut out = Vec::new();
    let none = SlotPlace::default();
    for (k, &cam) in cams.iter().enumerate() {
        slot_cmds(k, cam, a.slots.get(k).unwrap_or(&none), b.slots.get(k).unwrap_or(&none), &mut out);
    }
    for (i, &pb) in b.planes.iter().enumerate() {
        let name = format!("{}_{}", i / planes.max(1), i % planes.max(1));
        match (a.planes.get(i).copied().flatten(), pb) {
            (Some(_), None) => out.push(format!("overlay@h{name} enable 0")),
            (None, None) => {}
            (pa, Some(r)) => {
                // the crop stays where it was while its picture is hidden
                let was = crops.get(i).copied().unwrap_or([-1; 4]);
                if let Some(c) = crops.get_mut(i) {
                    *c = r;
                }
                if (was[2], was[3]) != (r[2], r[3]) {
                    out.push(format!("crop@k{name} w {}", r[2]));
                    out.push(format!("crop@k{name} h {}", r[3]));
                    out.push(format!("scale@y{name} w {}", r[2]));
                    out.push(format!("scale@y{name} h {}", r[3]));
                }
                if (was[0], was[1]) != (r[0], r[1]) {
                    out.push(format!("crop@k{name} x {}", r[0]));
                    out.push(format!("crop@k{name} y {}", r[1]));
                    out.push(format!("overlay@h{name} x {}", r[0]));
                    out.push(format!("overlay@h{name} y {}", r[1]));
                }
                if pa.is_none() {
                    out.push(format!("overlay@h{name} enable 1"));
                }
            }
        }
    }
    out
}

/// The commands for a fade `k` of the way to black.
fn fade_cmds(k: f64) -> Vec<String> {
    let k = k.clamp(0.0, 1.0);
    vec![format!("eq@fade contrast {:.4}", 1.0 - k), format!("eq@fade brightness {:.4}", -0.5 * k), format!("eq@fade saturation {:.4}", 1.0 - k)]
}

#[derive(Default)]
struct Want {
    place: Place,
    switch: Option<(Place, Transition)>,
    stop: bool,
}

/// What the panel wants shown; the control thread makes it so.
#[derive(Default)]
pub struct Ctl {
    want: Mutex<Want>,
    cv: Condvar,
    busy: AtomicBool,
}

struct Control {
    z: Zmq,
    cams: Vec<bool>,
    planes: usize,
    canvas: (u32, u32),
    shown: Shown,
    /// where each HUD picture's crop is (it stays put while the picture is hidden)
    crops: Vec<[i32; 4]>,
    store: Arc<HudStore>,
    stats: Arc<Mutex<Stats>>,
}

impl Control {
    fn target(&self, p: &Place) -> Shown {
        let n = self.cams.len();
        let mut slots = p.slots.clone();
        slots.resize(n, SlotPlace::default());
        let planes = (0..self.planes * 2)
            .map(|i| if i / self.planes == p.set.min(1) { self.store.part(i, self.canvas, self.shown.planes.get(i).copied().flatten()) } else { None })
            .collect();
        Shown { slots, planes }
    }
    fn send(&mut self, cmds: &[String]) -> bool {
        match self.z.send(cmds) {
            Ok(rep) => {
                for (c, r) in cmds.iter().zip(rep) {
                    if !r.starts_with("0 ") {
                        let mut st = self.stats.lock().unwrap();
                        if std::env::var_os("NV_CAPTURE_DEBUG").is_some() {
                            crate::elog!("zmq: {c}: {r}");
                        }
                        st.messages.push(format!("zmq: {c}: {r}"));
                        if st.messages.len() > 40 {
                            st.messages.remove(0);
                        }
                    }
                }
                true
            }
            Err(_) => false,
        }
    }
    fn go_to(&mut self, p: &Place) -> bool {
        let t = self.target(p);
        if t == self.shown {
            return true;
        }
        let cmds = diff_cmds(&self.cams, self.planes, &self.shown, &t, &mut self.crops);
        self.shown = t;
        self.send(&cmds)
    }
    /// A scene change: the new scene's HUD pictures (in the set not shown) settle in ffmpeg, then everything changes
    /// at once — through black when it fades.
    fn switch(&mut self, to: &Place, tr: &Transition) -> bool {
        let fade = tr.kind == "fade" && tr.ms >= 40;
        let half = (tr.ms as f64 / 2000.0).max(0.02);
        let set = to.set.min(1);
        let t = Instant::now();
        if fade && !self.send(&["eq@fade enable 1".to_string()]) {
            return false;
        }
        let mut last = -1.0;
        loop {
            let k = if fade { (t.elapsed().as_secs_f64() / half).min(1.0) } else { 1.0 };
            if fade && k > last {
                if !self.send(&fade_cmds(k)) {
                    return false;
                }
                last = k;
            }
            let ready = (0..self.planes).all(|j| self.store.settled(set * self.planes + j));
            if k >= 1.0 && (ready || t.elapsed() > HUD_WAIT) {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        if !self.go_to(to) {
            return false;
        }
        if fade {
            let t = Instant::now();
            loop {
                let k = 1.0 - (t.elapsed().as_secs_f64() / half).min(1.0);
                if !self.send(&fade_cmds(k)) {
                    return false;
                }
                if k <= 0.0 {
                    break;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            return self.send(&["eq@fade enable 0".to_string()]);
        }
        true
    }
}

/// The control thread: connects to ffmpeg's `zmq` filter and keeps what shows in line with what is wanted.
/// What the control thread works on: the slots (camera or not), the HUD pictures per set, the canvas's size.
struct Layout {
    cams: Vec<bool>,
    planes: usize,
    canvas: (u32, u32),
}

fn control(port: u16, ctl: Arc<Ctl>, l: Layout, shown: Shown, store: Arc<HudStore>, stats: Arc<Mutex<Stats>>) {
    let stopped = || ctl.want.lock().unwrap().stop;
    let Some(z) = Zmq::connect(port, &stopped, Duration::from_secs(30)) else { return };
    let crops = shown.planes.iter().map(|p| p.unwrap_or(NO_CROP)).collect();
    let mut c = Control { z, cams: l.cams, planes: l.planes, canvas: l.canvas, shown, crops, store, stats };
    loop {
        let (place, sw) = {
            let mut w = ctl.want.lock().unwrap();
            if w.stop {
                return;
            }
            (w.place.clone(), w.switch.take())
        };
        if let Some((to, tr)) = sw {
            ctl.busy.store(true, Ordering::Relaxed);
            let ok = c.switch(&to, &tr);
            {
                let mut w = ctl.want.lock().unwrap();
                w.place = to;
            }
            ctl.busy.store(false, Ordering::Relaxed);
            if !ok {
                return;
            }
            continue;
        }
        if !c.go_to(&place) {
            return;
        }
        // a HUD picture that came or went shows on the next pass
        let w = ctl.want.lock().unwrap();
        if !w.stop && w.switch.is_none() {
            let _ = ctl.cv.wait_timeout(w, Duration::from_millis(30));
        }
    }
}

pub struct Session {
    /// ffmpeg (none for a preview the graphics card draws into the window alone)
    child: Option<Child>,
    stdin: Option<ChildStdin>,
    pub stats: Arc<Mutex<Stats>>,
    /// the latest preview picture (JPEG) and its number
    pub frame: Arc<Mutex<(u64, Vec<u8>)>>,
    threads: Vec<std::thread::JoinHandle<()>>,
    audio: Option<AudioLink>,
    /// the HUD feeders (they stop with this)
    hud_stop: Arc<AtomicBool>,
    /// the canvas on the graphics card (it stops with this)
    gpu_stop: Arc<AtomicBool>,
    /// changes while it runs (none on the fast path)
    ctl: Option<Arc<Ctl>>,
    /// the recording goes through the tee (it is its first slave)
    rec_in_tee: bool,
    /// the source each of ffmpeg's inputs grabs (the video ones come first)
    inputs: Vec<Vec<usize>>,
    /// sources not there when it started (windows that were not open)
    missing: Vec<usize>,
    pub cfg: CaptureConfig,
    pub started: Instant,
    /// wall-clock µs of the run's zero
    #[cfg_attr(not(test), allow(dead_code))]
    pub t0: i64,
    /// Windows' 1 ms timer while it runs
    _timer: FineTimer,
}

/// While a run goes on, this program's threads wake within a millisecond of when they ask to (Windows' default is its
/// 15.6 ms tick). The relays send each display's frames on a clock of their own: at 60 frames a second (16.7 ms apart)
/// a 15.6 ms tick made them come 15.6 or 31.2 ms apart, so the run showed some frames twice and skipped others (the
/// recording jerked, worse than OBS). Windows 11 ignores the request of a program whose window is minimized or covered
/// unless it says otherwise, and the window usually is while the desktop is recorded, so it says so.
struct FineTimer;

impl FineTimer {
    fn new() -> Self {
        #[cfg(windows)]
        unsafe {
            use windows_sys::Win32::System::Threading::{
                GetCurrentProcess, ProcessPowerThrottling, SetProcessInformation, PROCESS_POWER_THROTTLING_CURRENT_VERSION, PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION,
                PROCESS_POWER_THROTTLING_STATE,
            };
            // control the "ignore timer resolution" throttling, and turn it off (an older Windows: the call fails, harmless)
            let st = PROCESS_POWER_THROTTLING_STATE {
                Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
                ControlMask: PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION,
                StateMask: 0,
            };
            SetProcessInformation(GetCurrentProcess(), ProcessPowerThrottling, &st as *const _ as *const core::ffi::c_void, std::mem::size_of::<PROCESS_POWER_THROTTLING_STATE>() as u32);
            windows_sys::Win32::Media::timeBeginPeriod(1);
        }
        FineTimer
    }
}

impl Drop for FineTimer {
    fn drop(&mut self) {
        #[cfg(windows)]
        unsafe {
            windows_sys::Win32::Media::timeEndPeriod(1);
        }
    }
}

fn parse_progress(line: &str, st: &mut Stats) {
    let line = line.trim();
    if let Some((k, v)) = line.split_once('=') {
        let known = matches!(
            k,
            "frame" | "fps" | "drop_frames" | "dup_frames" | "bitrate" | "total_size" | "out_time_us" | "out_time_ms" | "out_time" | "speed" | "progress"
        ) || k.starts_with("stream_");
        if known && !k.contains(' ') {
            match k {
                "frame" => st.frame = v.trim().parse().unwrap_or(st.frame),
                "fps" => st.fps = v.trim().parse().unwrap_or(st.fps),
                "drop_frames" => st.drops = v.trim().parse().unwrap_or(st.drops),
                "dup_frames" => st.dups = v.trim().parse().unwrap_or(st.dups),
                "bitrate" => st.kbps = v.trim().trim_end_matches("kbits/s").trim().parse().unwrap_or(st.kbps),
                "total_size" => st.size = v.trim().parse().unwrap_or(st.size),
                "out_time_us" => st.out_us = v.trim().parse().unwrap_or(st.out_us),
                "progress" => {
                    if v.trim() == "end" {
                        st.ended = true
                    }
                }
                _ => {}
            }
            return;
        }
    }
    // a HUD picture that came or went (a tiny one stands for nothing): expected, not worth showing
    if line.is_empty() || line.contains("incoming frame") || line.contains("Changing video frame properties") {
        return;
    }
    // "[tee @ …] Slave muxer #1 failed: …, continuing with 1/2 slaves."
    if let Some(i) = line.find("Slave muxer #") {
        let n: String = line[i + 13..].chars().take_while(|c| c.is_ascii_digit()).collect();
        if let Ok(n) = n.parse::<usize>() {
            if !st.failed.contains(&n) {
                st.failed.push(n);
            }
        }
    }
    // the fifo in front of a stream says it is reconnecting (no slave number there: by order of appearance)
    if line.contains("[fifo @") && line.contains("ecovery") {
        st.retrying.push(st.messages.len());
    }
    // an input gave up (a window closed: gdigrab cannot grab it any more); its slots show nothing from now on
    if let (Some(i), true) = (line.find("[in#"), line.contains("Error during demuxing")) {
        let n: String = line[i + 4..].chars().take_while(|c| c.is_ascii_digit()).collect();
        if let Ok(n) = n.parse::<usize>() {
            if !st.lost_inputs.contains(&n) {
                st.lost_inputs.push(n);
            }
        }
    }
    if std::env::var_os("NV_CAPTURE_DEBUG").is_some() {
        eprintln!("ffmpeg: {line}");
    }
    st.messages.push(line.to_string());
    if st.messages.len() > 40 {
        st.messages.remove(0);
    }
}

/// Starts the canvas built here for `cfg` (frames `fps` a second): on the graphics card when asked for and it can be
/// set up (else why not goes into `notes`), on the processor otherwise. Where the run reads it goes into
/// `cfg.canvas_feed`; its thread and what changes the scene while it runs.
#[allow(clippy::too_many_arguments)]
fn start_canvas(cfg: &mut CaptureConfig, fps: u32, store: &Arc<HudStore>, stop: &Arc<AtomicBool>, bin: &std::path::Path, notes: &mut Vec<String>, t0: i64, streaming: bool) -> anyhow::Result<(std::thread::JoinHandle<()>, Arc<Ctl>)> {
    let canvas = cfg.canvas();
    let inputs = cfg.inputs();
    let infos: Vec<WindowInfo> = if cfg.sources.iter().any(|s| matches!(s, Source::Window(_))) { open_windows().into_iter().map(|(w, _)| w).collect() } else { Vec::new() };
    let srcs = cfg
        .sources
        .iter()
        .enumerate()
        .map(|(si, s)| {
            if !inputs.iter().any(|g| g.contains(&si)) {
                return None;
            }
            match s {
                Source::Window(w) => {
                    // as ffmpeg's way sizes its frame (see `Session::start`)
                    let own = find_game_at(w, &infos).map(|i| &infos[i]).filter(|x| !x.minimized || !w.game).map(|x| (x.width, x.height));
                    Some(gpu::Src::Window { spec: w.clone(), frame: game_size(own, canvas) })
                }
                Source::Avatar(av) => Some(gpu::Src::Avatar { frame: av.size() }),
                Source::Screen(s) => Some(gpu::Src::Screen { index: s.index, region: s.region, cursor: s.cursor, frame: (s.width.max(2) & !1, s.height.max(2) & !1) }),
                _ => None,
            }
        })
        .collect();
    // a display is read on the graphics card only: without it ffmpeg builds the canvas
    let screens = cfg.slots.iter().any(|&si| matches!(cfg.sources.get(si), Some(Source::Screen(_))));
    let ctl = Arc::new(Ctl::default());
    ctl.want.lock().unwrap().place = cfg.place.clone();
    let scene = gpu::Scene { background: cfg.background.clone(), srcs, slots: cfg.slots.clone(), planes: cfg.planes() };
    let feed = || -> std::io::Result<(std::net::TcpListener, Feed)> {
        let l = std::net::TcpListener::bind("127.0.0.1:0")?;
        let f = Feed { port: l.local_addr()?.port(), width: canvas.0, height: canvas.1, fps };
        Ok((l, f))
    };
    #[cfg(windows)]
    if cfg.gpu {
        let (l, f) = feed()?;
        // encoded on the card when it can (else read back for ffmpeg to encode); nothing at all for a preview in the
        // window alone
        let out = match cfg.card_encoding(streaming) {
            Some(spec) => gpu::Out::Encoded { spec, t0 },
            None if cfg.native_view && !cfg.live() => gpu::Out::Nothing,
            None => gpu::Out::Raw,
        };
        let hevc = matches!(&out, gpu::Out::Encoded { spec, .. } if spec.hevc);
        match gpu::start(l, f.clone(), scene.clone(), store.clone(), ctl.clone(), stop.clone(), out) {
            Ok((t, enc)) => {
                cfg.canvas_feed = Some((f, true));
                match enc {
                    Some(Ok(name)) => {
                        cfg.canvas_encoded = Some(hevc);
                        if std::env::var_os("NV_CAPTURE_DEBUG").is_some() {
                            crate::elog!("capture: encoded on the graphics card by {name}");
                        }
                    }
                    Some(Err(e)) => notes.push(format!("graphics card encoder: {e}; ffmpeg encodes")),
                    None => {}
                }
                return Ok((t, ctl));
            }
            Err(e) if screens => anyhow::bail!("graphics card: {e}"),
            Err(e) => notes.push(format!("graphics card: {e}; the canvas is built on the processor")),
        }
    }
    #[cfg(not(windows))]
    let _ = &notes;
    if screens {
        anyhow::bail!("a display is drawn on the graphics card only");
    }
    let (l, f) = feed()?;
    let t = cpu::start(l, f.clone(), bin.to_path_buf(), scene, store.clone(), ctl.clone(), stop.clone())?;
    cfg.canvas_feed = Some((f, false));
    Ok((t, ctl))
}

/// Splits concatenated JPEGs (each from FF D8 to FF D9) and keeps the latest.
fn read_frames(mut out: impl Read, frame: Arc<Mutex<(u64, Vec<u8>)>>) {
    let mut buf: Vec<u8> = Vec::with_capacity(1 << 20);
    let mut chunk = vec![0u8; 1 << 16];
    loop {
        let n = match out.read(&mut chunk) {
            Ok(0) | Err(_) => return,
            Ok(n) => n,
        };
        buf.extend_from_slice(&chunk[..n]);
        // the last complete picture in the buffer
        let mut end = None;
        let mut i = buf.len();
        while i >= 2 {
            if buf[i - 2] == 0xFF && buf[i - 1] == 0xD9 {
                end = Some(i);
                break;
            }
            i -= 1;
        }
        let Some(e) = end else { continue };
        let mut s = e.saturating_sub(2);
        let mut start = None;
        while s >= 1 {
            if buf[s - 1] == 0xFF && buf[s] == 0xD8 {
                start = Some(s - 1);
                break;
            }
            s -= 1;
        }
        if let Some(s) = start {
            let mut f = frame.lock().unwrap();
            f.0 += 1;
            f.1 = buf[s..e].to_vec();
        }
        buf.drain(..e);
    }
}

impl Session {
    /// Starts a run. With sound, the mixer starts feeding it first, so its clock defines the run's zero. `hud` holds
    /// the HUD pictures (none: they are left out).
    /// `audio` is the app's sound engine behind its lock, taken only for a moment where the run hooks into it: never
    /// across the window lookups below, which ask the app's own windows for their titles and so wait on its main thread
    /// (a poll there waiting on the same lock would hang the app).
    pub fn start(mut cfg: CaptureConfig, urls: Vec<String>, audio: Option<&Mutex<Option<AudioEngine>>>, hud: Option<Arc<HudStore>>) -> anyhow::Result<Session> {
        cfg.sanitize();
        // before the relays start (see FineTimer)
        let timer = FineTimer::new();
        let bin = ffmpeg::ffmpeg_path().ok_or_else(|| anyhow::anyhow!("ffmpeg not found"))?;
        let mut missing = Vec::new();
        // GDI windows by the title they have now (gdigrab gives up on the whole run when one is not there)
        let inputs = cfg.inputs();
        if cfg.sources.iter().any(|s| matches!(s, Source::Window(w) if !w.test && !w.wgc())) {
            let open = list_windows();
            for (si, s) in cfg.sources.iter_mut().enumerate() {
                if let Source::Window(w) = s {
                    if w.test || w.wgc() || !inputs.iter().any(|g| g.contains(&si)) {
                        continue;
                    }
                    match find_window(w, &open) {
                        Some(t) => w.title = t,
                        None => {
                            w.missing = true;
                            missing.push(si);
                        }
                    }
                }
            }
        }
        let attached = match (audio, cfg.live() && cfg.audio) {
            (Some(a), true) => a.lock().unwrap().as_ref().map(|eng| eng.attach()).transpose()?,
            _ => None,
        };
        let (link, port, t0) = match attached {
            Some((port, t, link)) => (Some(link), Some(port), t),
            None => (None, None, now_us()),
        };
        if !cfg.has_video() && port.is_none() {
            anyhow::bail!("nothing to record");
        }
        let store = hud.unwrap_or_default();
        let edit = cfg.live_edit();
        let hud_stop = Arc::new(AtomicBool::new(false));
        let mut threads = Vec::new();
        let feed_fps = if cfg.live() { cfg.fps.max(1) } else { cfg.preview_rate() };
        // the canvas built here when the scene allows it, on the graphics card or the processor (else ffmpeg builds it
        // from the sources below)
        let gpu_stop = Arc::new(AtomicBool::new(false));
        let mut gpu_ctl = None;
        let mut notes: Vec<String> = Vec::new();
        if cfg.compose_fits() {
            match start_canvas(&mut cfg, feed_fps, &store, &gpu_stop, &bin, &mut notes, t0, !urls.is_empty()) {
                Ok((t, c)) => {
                    threads.push(t);
                    gpu_ctl = Some(c);
                }
                Err(e) => notes.push(format!("canvas: {e}; ffmpeg builds it")),
            }
        }
        let on_gpu = cfg.canvas_feed.is_some();
        let card = matches!(cfg.canvas_feed, Some((_, true)));
        // a socket for each HUD picture, fed from its own thread
        let mut hud_ports = Vec::new();
        if edit && cfg.huds() > 0 && !on_gpu {
            let size = cfg.canvas();
            let blank = Arc::new(blank_qoi(size.0, size.1));
            for i in 0..cfg.huds() {
                let l = std::net::TcpListener::bind("127.0.0.1:0")?;
                hud_ports.push(l.local_addr()?.port());
                let (st, bl, stop) = (store.clone(), blank.clone(), hud_stop.clone());
                threads.push(std::thread::Builder::new().name(format!("capture-hud{i}")).spawn(move || feed_hud(l, st, i, size, bl, stop))?);
            }
        }
        // windows and games (but GDI windows): each from an ffmpeg of its own (Windows Graphics Capture), through a
        // socket at a steady pace (never missing: one that is not open yet shows black until it opens; one minimized
        // keeps its last frame, never the screen under it)
        let canvas_now = cfg.canvas();
        if !on_gpu && cfg.sources.iter().any(|s| matches!(s, Source::Window(w) if w.wgc() && !w.test)) {
            let open = open_windows();
            let infos: Vec<WindowInfo> = open.iter().map(|(w, _)| w.clone()).collect();
            for (si, s) in cfg.sources.iter_mut().enumerate() {
                let Source::Window(w) = s else { continue };
                if !w.wgc() || w.test || !inputs.iter().any(|g| g.contains(&si)) {
                    continue;
                }
                // a game minimized (fullscreen, somewhere else) fills the canvas; a window keeps the size it comes back at
                let own = find_game_at(w, &infos).map(|i| &infos[i]).filter(|x| !x.minimized || !w.game).map(|x| (x.width, x.height));
                let (gw, gh) = game_size(own, canvas_now);
                let l = std::net::TcpListener::bind("127.0.0.1:0")?;
                let f = Feed { port: l.local_addr()?.port(), width: gw, height: gh, fps: feed_fps };
                let (spec, stop, b) = (w.clone(), hud_stop.clone(), bin.clone());
                let f2 = f.clone();
                threads.push(std::thread::Builder::new().name(format!("capture-game{si}")).spawn(move || feed_game(l, b, spec, f2, stop))?);
                w.feed = Some(f);
            }
        }
        // the avatar: the webview's latest frame, sent at a steady pace
        for (si, s) in cfg.sources.iter_mut().enumerate() {
            let Source::Avatar(av) = s else { continue };
            if on_gpu || !inputs.iter().any(|g| g.contains(&si)) {
                continue;
            }
            let (aw, ah) = av.size();
            let l = std::net::TcpListener::bind("127.0.0.1:0")?;
            let f = Feed { port: l.local_addr()?.port(), width: aw, height: ah, fps: av.rate(feed_fps) };
            let (stop, f2) = (hud_stop.clone(), f.clone());
            threads.push(std::thread::Builder::new().name(format!("capture-avatar{si}")).spawn(move || feed_avatar(l, f2, stop))?);
            av.feed = Some(f);
        }
        // displays (but the fast path's, whose frames never leave the graphics card) likewise: losing one to a
        // fullscreen game or the sign-in screen only holds its picture while its ffmpeg starts again
        if !cfg.fast_path() && !on_gpu {
            for group in &inputs {
                let Some(Source::Screen(s)) = cfg.sources.get(group[0]) else { continue };
                if s.test || s.gdi {
                    continue;
                }
                let index = s.index;
                let (rect, rw, rh) = cfg.relay_rect(group);
                let cursor = group.iter().any(|&x| matches!(&cfg.sources[x], Source::Screen(o) if o.cursor));
                let l = std::net::TcpListener::bind("127.0.0.1:0")?;
                let f = Feed { port: l.local_addr()?.port(), width: rw, height: rh, fps: feed_fps };
                let keep = format!("display {index} {rect:?} {rw}x{rh}");
                let (stop, b, f2, own) = (hud_stop.clone(), bin.clone(), f.clone(), cfg.own_capture);
                threads.push(std::thread::Builder::new().name(format!("capture-display{}", group[0])).spawn(move || feed_display(l, b, f2, stop, keep, index, rect, cursor, own))?);
                if let Some(Source::Screen(s)) = cfg.sources.get_mut(group[0]) {
                    s.feed = Some(f);
                }
            }
        }
        let zmq = if edit && !on_gpu { Some(std::net::TcpListener::bind("127.0.0.1:0")?.local_addr()?.port()) } else { None };
        let planes = cfg.planes();
        let canvas = cfg.canvas();
        let planes_on: Vec<Option<[i32; 4]>> =
            (0..cfg.huds()).map(|i| if i / planes.max(1) == cfg.place.set.min(1) { store.part(i, canvas, None) } else { None }).collect();
        let native = cfg.view_in_window();
        let stats = Arc::new(Mutex::new(Stats { gpu: card, own_canvas: on_gpu, native, card_encodes: cfg.canvas_encoded.is_some(), messages: notes, ..Default::default() }));
        let frame = Arc::new(Mutex::new((0u64, Vec::new())));
        // a preview drawn into the window by the graphics card needs no ffmpeg; anything else does
        let mut child = None;
        let mut stdin = None;
        if cfg.live() || !native {
            let args = build_args(&cfg, &urls, t0, port, &hud_ports, zmq, &planes_on);
            if std::env::var_os("NV_CAPTURE_DEBUG").is_some() {
                eprintln!("ffmpeg {}", args.iter().map(|a| format!("\"{a}\"")).collect::<Vec<_>>().join(" "));
            }
            let mut cmd = ffmpeg::command(&bin);
            cmd.args(&args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
            let mut c = match cmd.spawn() {
                Ok(c) => c,
                Err(e) => {
                    hud_stop.store(true, Ordering::Relaxed);
                    gpu_stop.store(true, Ordering::Relaxed);
                    return Err(e.into());
                }
            };
            stdin = c.stdin.take();
            let stdout = c.stdout.take().unwrap();
            let stderr = c.stderr.take().unwrap();
            let f2 = frame.clone();
            threads.push(std::thread::Builder::new().name("capture-preview".into()).spawn(move || read_frames(stdout, f2))?);
            let s2 = stats.clone();
            threads.push(std::thread::Builder::new().name("capture-stats".into()).spawn(move || {
                let r = BufReader::new(stderr);
                for line in r.split(b'\n').map_while(Result::ok) {
                    let l = String::from_utf8_lossy(&line).replace('\r', "");
                    parse_progress(&l, &mut s2.lock().unwrap());
                }
                s2.lock().unwrap().ended = true;
            })?);
            child = Some(c);
        }
        let mut ctl = gpu_ctl;
        if let Some(zp) = zmq {
            let c = Arc::new(Ctl::default());
            c.want.lock().unwrap().place = cfg.place.clone();
            let cams: Vec<bool> = (0..cfg.slots.len()).map(|k| cfg.is_camera(k)).collect();
            let mut slots = cfg.place.slots.clone();
            slots.resize(cams.len(), SlotPlace::default());
            let shown = Shown { slots, planes: planes_on };
            let (c2, st, s3) = (c.clone(), store.clone(), stats.clone());
            threads.push(std::thread::Builder::new().name("capture-control".into()).spawn(move || control(zp, c2, Layout { cams, planes, canvas }, shown, st, s3))?);
            ctl = Some(c);
        }
        // a run without sound must not hold the mixer's output
        if port.is_none() {
            if let Some(eng) = audio.and_then(|a| a.lock().ok()).as_ref().and_then(|g| g.as_ref()) {
                eng.detach();
            }
        }
        let rec_in_tee = cfg.record.is_some() && !cfg.two_encodings(!urls.is_empty()) && cfg.canvas_encoded.is_none();
        Ok(Session { child, stdin, stats, frame, threads, audio: link, hud_stop, gpu_stop, ctl, rec_in_tee, inputs, missing, cfg, started: Instant::now(), t0, _timer: timer })
    }

    pub fn running(&mut self) -> bool {
        match &mut self.child {
            Some(c) => matches!(c.try_wait(), Ok(None)),
            // the graphics card's canvas alone: until it stops (it stops itself when the card fails)
            None => !self.gpu_stop.load(Ordering::Relaxed),
        }
    }

    /// The statistics, with the streams that gave up by their own numbers.
    pub fn stats(&self) -> Stats {
        let mut st = self.stats.lock().unwrap().clone();
        let off = self.rec_in_tee as usize;
        st.failed_streams = st.failed.iter().filter_map(|&i| i.checked_sub(off)).collect();
        st.lost = lost_sources(&self.missing, &st.lost_inputs, &self.inputs);
        st.avatar_fps = avatar_rate();
        st
    }

    /// Whether changes reach the run while it goes on.
    pub fn live_edit(&self) -> bool {
        self.ctl.is_some()
    }

    /// Shows the slots as `p` says (at once).
    pub fn place(&self, p: Place) {
        if let Some(c) = &self.ctl {
            c.want.lock().unwrap().place = p;
            c.cv.notify_all();
        }
    }

    /// A scene change to `p` (its HUD pictures already sent to its set).
    pub fn switch(&self, p: Place, tr: Transition) {
        if let Some(c) = &self.ctl {
            c.want.lock().unwrap().switch = Some((p, tr));
            c.cv.notify_all();
        }
    }

    /// A scene change is under way.
    pub fn switching(&self) -> bool {
        self.ctl.as_ref().map(|c| c.busy.load(Ordering::Relaxed) || c.want.lock().unwrap().switch.is_some()).unwrap_or(false)
    }

    fn stop_control(&self) {
        if let Some(c) = &self.ctl {
            c.want.lock().unwrap().stop = true;
            c.cv.notify_all();
        }
        self.hud_stop.store(true, Ordering::Relaxed);
        self.gpu_stop.store(true, Ordering::Relaxed);
    }

    /// Asks ffmpeg to finish (it closes the file properly) and waits; ends it by force after `grace`.
    pub fn stop(mut self, grace: Duration) -> Stats {
        self.stop_control();
        if let Some(mut s) = self.stdin.take() {
            let _ = s.write_all(b"q");
            let _ = s.flush();
        }
        let until = Instant::now() + grace;
        while let Some(child) = &mut self.child {
            match child.try_wait() {
                Ok(Some(_)) | Err(_) => break,
                Ok(None) if Instant::now() > until => {
                    let _ = child.kill();
                    let _ = child.wait();
                    break;
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(20)),
            }
        }
        if let Some(mut l) = self.audio.take() {
            l.close();
        }
        for t in self.threads.drain(..) {
            let _ = t.join();
        }
        self.stats()
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.stop_control();
        if let Some(c) = &mut self.child {
            if matches!(c.try_wait(), Ok(None)) {
                let _ = c.kill();
                let _ = c.wait();
            }
        }
    }
}

/// The recording as the file it should end up as: Matroska → MP4 without re-encoding (the original is removed once
/// the copy is good). `mp4: false` keeps the Matroska file.
pub fn finish_recording(mkv: &str, mp4: bool) -> anyhow::Result<String> {
    let p = Path::new(mkv);
    let len = std::fs::metadata(p).map(|m| m.len()).unwrap_or(0);
    if len < 1024 {
        let _ = std::fs::remove_file(p);
        anyhow::bail!("the recording is empty");
    }
    if !mp4 {
        return Ok(mkv.to_string());
    }
    let audio_only = probe_has_no_video(mkv);
    let out: PathBuf = p.with_extension(if audio_only { "m4a" } else { "mp4" });
    let o = ffmpeg::ffmpeg()?
        .args(["-y", "-i"])
        .arg(mkv)
        .args(["-map", "0", "-c", "copy", "-movflags", "+faststart"])
        .arg(&out)
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()?;
    if !o.status.success() || std::fs::metadata(&out).map(|m| m.len()).unwrap_or(0) < 1024 {
        let _ = std::fs::remove_file(&out);
        // the Matroska file is still a good recording
        return Ok(mkv.to_string());
    }
    let _ = std::fs::remove_file(p);
    Ok(out.to_string_lossy().to_string())
}

fn probe_has_no_video(path: &str) -> bool {
    let Ok(mut c) = ffmpeg::ffprobe() else { return false };
    let o = c.args(["-select_streams", "v", "-show_entries", "stream=index", "-of", "csv=p=0"]).arg(path).output();
    o.map(|o| String::from_utf8_lossy(&o.stdout).trim().is_empty()).unwrap_or(false)
}

// ---------------------------------------------------------------- devices

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Screen {
    pub index: u32,
    pub width: u32,
    pub height: u32,
    /// a small JPEG of what is on it, base64
    pub thumb: String,
}

/// "Video: …, 2560x1440 [SAR…" → (2560, 1440)
fn parse_size(stderr: &str) -> Option<(u32, u32)> {
    for line in stderr.lines().filter(|l| l.contains("Video:")) {
        for tok in line.split([',', ' ']) {
            if let Some((w, h)) = tok.split_once('x') {
                if let (Ok(w), Ok(h)) = (w.parse::<u32>(), h.parse::<u32>()) {
                    if w >= 16 && h >= 16 {
                        return Some((w, h));
                    }
                }
            }
        }
    }
    None
}

/// The displays Desktop Duplication can grab, each with a picture of it.
/// The size of display `index` (the first graphics card's outputs, as ddagrab's `output_idx`), if there is one.
#[cfg(windows)]
fn output_size(index: u32) -> Option<(u32, u32)> {
    use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIFactory1};
    unsafe {
        let f: IDXGIFactory1 = CreateDXGIFactory1().ok()?;
        let r = f.EnumAdapters1(0).ok()?.EnumOutputs(index).ok()?.GetDesc().ok()?.DesktopCoordinates;
        Some(((r.right - r.left) as u32, (r.bottom - r.top) as u32))
    }
}

#[cfg(not(windows))]
fn output_size(_: u32) -> Option<(u32, u32)> {
    None
}

pub fn list_screens() -> Vec<Screen> {
    let Some(bin) = ffmpeg::ffmpeg_path() else { return vec![] };
    let probes: Vec<_> = (0..6u32)
        .map(|i| {
            let bin = bin.clone();
            std::thread::spawn(move || {
                let mut c = ffmpeg::command(&bin)
                    .args(["-hide_banner", "-v", "info", "-f", "lavfi", "-i"])
                    .arg(format!("ddagrab=output_idx={i}:framerate=5"))
                    .args(["-frames:v", "1", "-vf", "hwdownload,format=bgra,scale=320:-2", "-c:v", "mjpeg", "-q:v", "5", "-f", "image2pipe", "pipe:1"])
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .spawn()
                    .ok()?;
                let read = |r: Option<Box<dyn std::io::Read + Send>>| {
                    std::thread::spawn(move || {
                        let mut v = Vec::new();
                        if let Some(mut r) = r {
                            let _ = r.read_to_end(&mut v);
                        }
                        v
                    })
                };
                let out = read(c.stdout.take().map(|r| Box::new(r) as _));
                let err = read(c.stderr.take().map(|r| Box::new(r) as _));
                // a display whose picture does not change gives Desktop Duplication nothing to hand over, and ddagrab
                // then waits for good: such a one is listed without its picture
                let due = Instant::now() + Duration::from_secs(3);
                let ok = loop {
                    match c.try_wait() {
                        Ok(Some(st)) => break st.success(),
                        Ok(None) if Instant::now() < due => std::thread::sleep(Duration::from_millis(30)),
                        _ => {
                            let _ = c.kill();
                            let _ = c.wait();
                            return output_size(i).map(|(w, h)| Screen { index: i, width: w, height: h, thumb: String::new() });
                        }
                    }
                };
                let (o, e) = (out.join().unwrap_or_default(), err.join().unwrap_or_default());
                if !ok || o.len() < 100 {
                    return None;
                }
                let (w, h) = parse_size(&String::from_utf8_lossy(&e))?;
                Some(Screen { index: i, width: w, height: h, thumb: base64::engine::general_purpose::STANDARD.encode(&o) })
            })
        })
        .collect();
    let mut out = Vec::new();
    for p in probes {
        if let Ok(Some(s)) = p.join() {
            out.push(s);
        }
    }
    out
}

/// Names in `ffmpeg -list_devices true -f dshow -i dummy` of one kind ("video" or "audio").
pub fn parse_dshow_devices(stderr: &str, kind: &str) -> Vec<String> {
    let tag = format!("\" ({kind})");
    stderr
        .lines()
        .filter_map(|l| {
            let end = l.find(&tag)?;
            let start = l[..end].find('"')? + 1;
            Some(l[start..end].to_string())
        })
        .collect()
}

pub fn list_cameras() -> Vec<String> {
    let Ok(mut c) = ffmpeg::ffmpeg() else { return vec![] };
    let o = c.args(["-list_devices", "true", "-f", "dshow", "-i", "dummy"]).stdout(Stdio::null()).stderr(Stdio::piped()).output();
    o.map(|o| parse_dshow_devices(&String::from_utf8_lossy(&o.stderr), "video")).unwrap_or_default()
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CamMode {
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub mjpeg: bool,
}

/// Sizes a camera offers (`-list_options true`): the best rate for each, MJPEG noted where only it reaches that rate.
pub fn parse_cam_modes(stderr: &str) -> Vec<CamMode> {
    let mut out: Vec<CamMode> = Vec::new();
    for l in stderr.lines() {
        let Some(i) = l.find("max s=") else { continue };
        let rest = &l[i + 6..];
        let size = rest.split_whitespace().next().unwrap_or("");
        let Some((w, h)) = size.split_once('x') else { continue };
        let (Ok(w), Ok(h)) = (w.parse::<u32>(), h.parse::<u32>()) else { continue };
        let fps: f64 = rest.split("fps=").nth(1).and_then(|f| f.split_whitespace().next()).and_then(|f| f.parse().ok()).unwrap_or(30.0);
        let mjpeg = l.contains("vcodec=mjpeg");
        match out.iter_mut().find(|m| m.width == w && m.height == h) {
            Some(m) => {
                // the uncompressed way is preferred at the same rate (no decoding); MJPEG only when it is faster
                if fps > m.fps + 0.5 {
                    m.fps = fps;
                    m.mjpeg = mjpeg;
                }
            }
            None => out.push(CamMode { width: w, height: h, fps, mjpeg }),
        }
    }
    out.sort_by(|a, b| (b.width * b.height).cmp(&(a.width * a.height)).then(b.fps.partial_cmp(&a.fps).unwrap()));
    out
}

pub fn camera_modes(name: &str) -> Vec<CamMode> {
    let Ok(mut c) = ffmpeg::ffmpeg() else { return vec![] };
    let o = c
        .args(["-v", "info", "-list_options", "true", "-f", "dshow", "-i"])
        .arg(format!("video={name}"))
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output();
    o.map(|o| parse_cam_modes(&String::from_utf8_lossy(&o.stderr))).unwrap_or_default()
}

/// A program's window a window capture can show.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WindowInfo {
    pub title: String,
    /// the program's file name ("chrome.exe"; empty when it cannot be read)
    pub exe: String,
    /// the inside of the window (what is grabbed), in pixels; minimized, the inside it has when shown again
    pub width: u32,
    pub height: u32,
    /// minimized (it cannot be grabbed until it is shown again)
    pub minimized: bool,
}

/// The visible top-level windows with a title, the topmost first (no tool windows, no hidden store apps, not the
/// desktop and the taskbar).
pub fn list_windows() -> Vec<WindowInfo> {
    open_windows().into_iter().map(|(w, _)| w).collect()
}

/// `list_windows` with each window's handle.
#[cfg(windows)]
pub(crate) fn open_windows() -> Vec<(WindowInfo, isize)> {
    use windows_sys::Win32::Foundation::{CloseHandle, HWND, LPARAM, RECT};
    use windows_sys::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
    use windows_sys::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        AdjustWindowRectEx, EnumWindows, GetClassNameW, GetClientRect, GetWindow, GetWindowLongW, GetWindowPlacement, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible, GWL_EXSTYLE, GWL_STYLE, GW_OWNER, WINDOWPLACEMENT, WS_EX_TOOLWINDOW,
    };
    unsafe fn exe_of(h: HWND) -> String {
        let mut pid = 0u32;
        GetWindowThreadProcessId(h, &mut pid);
        let p = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if p.is_null() {
            return String::new();
        }
        let mut buf = [0u16; 1024];
        let mut n = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(p, 0, buf.as_mut_ptr(), &mut n);
        CloseHandle(p);
        if ok == 0 {
            return String::new();
        }
        let full = String::from_utf16_lossy(&buf[..n as usize]);
        full.rsplit(['\\', '/']).next().unwrap_or_default().to_string()
    }
    unsafe extern "system" fn each(h: HWND, l: LPARAM) -> windows_sys::core::BOOL {
        let out = &mut *(l as *mut Vec<(WindowInfo, isize)>);
        if IsWindowVisible(h) == 0 || !GetWindow(h, GW_OWNER).is_null() || (GetWindowLongW(h, GWL_EXSTYLE) as u32) & WS_EX_TOOLWINDOW != 0 {
            return 1;
        }
        let mut cloaked = 0u32;
        if DwmGetWindowAttribute(h, DWMWA_CLOAKED as u32, &mut cloaked as *mut u32 as *mut _, 4) == 0 && cloaked != 0 {
            return 1;
        }
        let mut class = [0u16; 64];
        let cn = GetClassNameW(h, class.as_mut_ptr(), class.len() as i32).max(0) as usize;
        if matches!(String::from_utf16_lossy(&class[..cn]).as_str(), "Progman" | "WorkerW" | "Shell_TrayWnd" | "Shell_SecondaryTrayWnd") {
            return 1;
        }
        let n = GetWindowTextLengthW(h);
        if n <= 0 {
            return 1;
        }
        let mut buf = vec![0u16; n as usize + 1];
        let got = GetWindowTextW(h, buf.as_mut_ptr(), buf.len() as i32).max(0) as usize;
        let title = String::from_utf16_lossy(&buf[..got]);
        if title.trim().is_empty() {
            return 1;
        }
        let minimized = IsIconic(h) != 0;
        let mut r = RECT { left: 0, top: 0, right: 0, bottom: 0 };
        GetClientRect(h, &mut r);
        let (mut w, mut ht) = ((r.right - r.left).max(0) as u32, (r.bottom - r.top).max(0) as u32);
        if minimized {
            // its size when shown again: where it goes back to, less its frame
            let mut p: WINDOWPLACEMENT = std::mem::zeroed();
            p.length = std::mem::size_of::<WINDOWPLACEMENT>() as u32;
            if GetWindowPlacement(h, &mut p) != 0 {
                let n = p.rcNormalPosition;
                let mut fr = RECT { left: 0, top: 0, right: 0, bottom: 0 };
                AdjustWindowRectEx(&mut fr, GetWindowLongW(h, GWL_STYLE) as u32, 0, GetWindowLongW(h, GWL_EXSTYLE) as u32);
                w = ((n.right - n.left) - (fr.right - fr.left)).max(0) as u32;
                ht = ((n.bottom - n.top) - (fr.bottom - fr.top)).max(0) as u32;
            }
        }
        if !minimized && (w < 2 || ht < 2) {
            return 1;
        }
        out.push((WindowInfo { title, exe: exe_of(h), width: w, height: ht, minimized }, h as isize));
        1
    }
    let mut out: Vec<(WindowInfo, isize)> = Vec::new();
    unsafe { EnumWindows(Some(each), &mut out as *mut Vec<(WindowInfo, isize)> as LPARAM) };
    out
}

#[cfg(not(windows))]
pub(crate) fn open_windows() -> Vec<(WindowInfo, isize)> {
    Vec::new()
}

/// The title a window source's window has now among `open`: the same title, else (the title changed) a window of the
/// same program; none when it is not open or minimized (gdigrab cannot grab a minimized window).
pub fn find_window(w: &WindowSrc, open: &[WindowInfo]) -> Option<String> {
    find_window_at(w, open).map(|i| open[i].title.clone())
}

fn find_window_at(w: &WindowSrc, open: &[WindowInfo]) -> Option<usize> {
    find_game_at(w, open).filter(|&i| !open[i].minimized)
}

/// `find_window_at`, minimized windows too (a fullscreen game is while one is somewhere else; it is still on its display).
fn find_game_at(w: &WindowSrc, open: &[WindowInfo]) -> Option<usize> {
    if let Some(i) = open.iter().position(|x| x.title == w.title) {
        return Some(i);
    }
    let exe = w.exe.as_deref().filter(|e| !e.is_empty())?;
    open.iter().position(|x| !x.minimized && x.exe.eq_ignore_ascii_case(exe)).or_else(|| open.iter().position(|x| x.exe.eq_ignore_ascii_case(exe)))
}

/// The size a game's frames come in: its window's inside (`own`; the canvas when it is not to be seen yet), no larger
/// than the canvas (a bigger one is scaled down to fit, keeping its shape), even.
fn game_size(own: Option<(u32, u32)>, canvas: (u32, u32)) -> (u32, u32) {
    let (w, h) = own.filter(|&(w, h)| w >= 16 && h >= 16).unwrap_or(canvas);
    let k = (canvas.0 as f64 / w as f64).min(canvas.1 as f64 / h as f64).min(1.0);
    (((w as f64 * k) as u32).max(16) & !1, ((h as f64 * k) as u32).max(16) & !1)
}

/// The ffmpeg that grabs a window or a game (`hwnd`) by Windows Graphics Capture: frames of `f`'s size (its own scaled
/// to fit, its shape kept, in the middle) as raw BGRA on its output, as often as it draws them, up to `f.fps`. Without
/// the cursor: Windows draws it into the window's picture only when the window draws a new one (a window that is not
/// drawing, one covered by others, showed it stuck, then jumping there seconds later), so `feed_game` draws it itself
/// on every frame it sends, as OBS does.
fn game_args(hwnd: isize, f: &Feed) -> Vec<String> {
    let spec = format!("gfxcapture=hwnd={}:max_framerate={}:width={}:height={}:resize_mode=scale_aspect:capture_cursor=0", hwnd as u64, f.fps, f.width, f.height);
    ["-hide_banner", "-nostdin", "-v", "error", "-f", "lavfi", "-i", &spec, "-vf", "hwdownload,format=bgra", "-f", "rawvideo", "pipe:1"].iter().map(|x| x.to_string()).collect()
}

/// Where a window's inside (`cw`×`ch`) is in a frame (`fw`×`fh`) that shows it scaled to fit, its shape kept, in the
/// middle: its left, its top, and its scale.
fn fit_in(cw: u32, ch: u32, fw: u32, fh: u32) -> (f64, f64, f64) {
    let k = (fw as f64 / cw.max(1) as f64).min(fh as f64 / ch.max(1) as f64);
    ((fw as f64 - cw as f64 * k) / 2.0, (fh as f64 - ch as f64 * k) / 2.0, k)
}

/// A window's BGRA frame (`fw`×`fh`, see `game_args`) as I420 into `out`, with the pointer drawn over it where the
/// pointer is over the window's inside (`client`: its left, top, width and height on the screen; the pointer's place
/// is on the screen too).
fn window_i420(bgra: &[u8], fw: usize, fh: usize, client: Option<[i32; 4]>, pointer: Option<&crate::dda::Pointer>, out: &mut [u8]) {
    if bgra.len() < fw * fh * 4 {
        return;
    }
    let px = |i: usize, j: usize| {
        let k = (j * fw + i) * 4;
        [bgra[k + 2], bgra[k + 1], bgra[k]]
    };
    let (Some([cx, cy, cw, ch]), Some(p)) = (client, pointer.filter(|p| p.visible)) else {
        return crate::dda::to_i420(px, fw, fh, out);
    };
    if cw <= 0 || ch <= 0 {
        return crate::dda::to_i420(px, fw, fh, out);
    }
    // the pointer from the window's inside's top-left corner (it may be left of or above it)
    let (ox, oy, k) = fit_in(cw as u32, ch as u32, fw as u32, fh as u32);
    let at0 = crate::dda::Pointer { x: 0, y: 0, ..p.clone() };
    let (px0, py0) = ((p.x - cx) as f64, (p.y - cy) as f64);
    // the frame's pixels it can be over (the rest are only converted)
    let x0 = (ox + px0 * k).floor().max(0.0) as usize;
    let y0 = (oy + py0 * k).floor().max(0.0) as usize;
    let x1 = (ox + (px0 + p.width as f64) * k).ceil().max(0.0) as usize;
    let y1 = (oy + (py0 + (p.height as f64)) * k).ceil().max(0.0) as usize;
    crate::dda::to_i420(
        |i, j| {
            let c = px(i, j);
            if i < x0 || i >= x1 || j < y0 || j >= y1 {
                return c;
            }
            let (sx, sy) = (((i as f64 + 0.5 - ox) / k).floor(), ((j as f64 + 0.5 - oy) / k).floor());
            if sx < 0.0 || sy < 0.0 || sx >= cw as f64 || sy >= ch as f64 {
                return c;
            }
            let (dx, dy) = (sx - px0, sy - py0);
            if dx < 0.0 || dy < 0.0 {
                return c;
            }
            at0.blend(dx as usize, dy as usize, c)
        },
        fw,
        fh,
        out,
    )
}

/// The pointer's shape (`Pointer`, kind 2 or 4, at 0, 0) from a cursor's bitmaps as 32-bit BGRA rows (width, height):
/// its colour one, if it has one, and its mask (one pixel white where the screen shows through; without colour, the
/// AND mask over the XOR mask, twice as high).
#[cfg_attr(not(windows), allow(dead_code))]
fn cursor_shape(color: Option<(Vec<u8>, u32, u32)>, mask: Option<(Vec<u8>, u32, u32)>) -> Option<crate::dda::Pointer> {
    let lit = |m: &[u8], i: usize| m.get(i * 4).map(|&b| b != 0).unwrap_or(false);
    let (kind, w, h, shape) = match (color, mask) {
        (Some((c, w, h)), mask) => {
            if c.chunks_exact(4).any(|p| p[3] != 0) {
                (2, w, h, c)
            } else {
                // no alpha: the mask says where the screen shows through (XOR with the colour)
                let mut s = c;
                for i in 0..(w * h) as usize {
                    s[i * 4 + 3] = if mask.as_ref().map(|m| lit(&m.0, i)).unwrap_or(false) { 0xFF } else { 0 };
                }
                (4, w, h, s)
            }
        }
        (None, Some((m, w, h2))) => {
            let h = h2 / 2;
            let mut s = vec![0u8; (w * h * 4) as usize];
            for i in 0..(w * h) as usize {
                let (and, xor) = (lit(&m, i), lit(&m, i + (w * h) as usize));
                let v = if xor { 0xFF } else { 0 };
                s[i * 4..i * 4 + 4].copy_from_slice(&[v, v, v, if and { 0xFF } else { 0 }]);
            }
            (4, w, h, s)
        }
        (None, None) => return None,
    };
    (w > 0 && h > 0).then(|| crate::dda::Pointer { visible: true, x: 0, y: 0, kind, width: w, height: h, pitch: w * 4, shape })
}

/// The pointer now (where its shape's top-left corner is on the screen) and its cursor's handle, its shape read again
/// only when the cursor changes (`cache`). None: hidden.
#[cfg(windows)]
fn pointer_now(cache: &mut Option<(isize, crate::dda::Pointer, i32, i32)>) -> Option<(crate::dda::Pointer, isize)> {
    use windows_sys::Win32::Graphics::Gdi::{DeleteObject, GetDC, GetDIBits, GetObjectW, ReleaseDC, BITMAP, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP};
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetCursorInfo, GetIconInfo, CURSORINFO, CURSOR_SHOWING, ICONINFO};
    unsafe fn bits(bm: HBITMAP) -> Option<(Vec<u8>, u32, u32)> {
        if bm.is_null() {
            return None;
        }
        let mut b: BITMAP = std::mem::zeroed();
        if GetObjectW(bm, std::mem::size_of::<BITMAP>() as i32, &mut b as *mut BITMAP as *mut _) == 0 || b.bmWidth <= 0 || b.bmHeight <= 0 || b.bmWidth > 512 || b.bmHeight > 1024 {
            return None;
        }
        let (w, h) = (b.bmWidth, b.bmHeight);
        let mut bi: BITMAPINFO = std::mem::zeroed();
        bi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        bi.bmiHeader.biWidth = w;
        bi.bmiHeader.biHeight = -h;
        bi.bmiHeader.biPlanes = 1;
        bi.bmiHeader.biBitCount = 32;
        bi.bmiHeader.biCompression = BI_RGB;
        let mut out = vec![0u8; (w * h * 4) as usize];
        let dc = GetDC(std::ptr::null_mut());
        let n = GetDIBits(dc, bm, 0, h as u32, out.as_mut_ptr().cast(), &mut bi, DIB_RGB_COLORS);
        ReleaseDC(std::ptr::null_mut(), dc);
        (n > 0).then_some((out, w as u32, h as u32))
    }
    unsafe {
        let mut ci: CURSORINFO = std::mem::zeroed();
        ci.cbSize = std::mem::size_of::<CURSORINFO>() as u32;
        if GetCursorInfo(&mut ci) == 0 || ci.flags & CURSOR_SHOWING == 0 || ci.hCursor.is_null() {
            return None;
        }
        let h = ci.hCursor as isize;
        if cache.as_ref().map(|c| c.0) != Some(h) {
            let mut ii: ICONINFO = std::mem::zeroed();
            *cache = None;
            if GetIconInfo(ci.hCursor, &mut ii) != 0 {
                let (color, mask) = (bits(ii.hbmColor), bits(ii.hbmMask));
                if !ii.hbmColor.is_null() {
                    DeleteObject(ii.hbmColor);
                }
                if !ii.hbmMask.is_null() {
                    DeleteObject(ii.hbmMask);
                }
                *cache = cursor_shape(color, mask).map(|p| (h, p, ii.xHotspot as i32, ii.yHotspot as i32));
            }
        }
        let (_, p, hx, hy) = cache.as_ref()?;
        let mut p = p.clone();
        p.x = ci.ptScreenPos.x - hx;
        p.y = ci.ptScreenPos.y - hy;
        Some((p, h))
    }
}

#[cfg(not(windows))]
fn pointer_now(_: &mut Option<(isize, crate::dda::Pointer, i32, i32)>) -> Option<(crate::dda::Pointer, isize)> {
    None
}

/// A window's inside on the screen (left, top, width, height); none while it is minimized or gone.
#[cfg(windows)]
fn client_on_screen(hwnd: isize) -> Option<[i32; 4]> {
    use windows_sys::Win32::Foundation::{HWND, POINT, RECT};
    use windows_sys::Win32::Graphics::Gdi::ClientToScreen;
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetClientRect, IsIconic};
    if hwnd == 0 {
        return None;
    }
    unsafe {
        let h = hwnd as HWND;
        if IsIconic(h) != 0 {
            return None;
        }
        let mut r = RECT { left: 0, top: 0, right: 0, bottom: 0 };
        let mut p = POINT { x: 0, y: 0 };
        if GetClientRect(h, &mut r) == 0 || ClientToScreen(h, &mut p) == 0 {
            return None;
        }
        Some([p.x, p.y, r.right - r.left, r.bottom - r.top])
    }
}

#[cfg(not(windows))]
fn client_on_screen(_: isize) -> Option<[i32; 4]> {
    None
}

/// The ffmpeg that grabs a display (`index`) by Desktop Duplication: all of it or the part `rect` (x, y, width,
/// height), the cursor or not, as raw yuv420p frames of `f`'s size on its output, `f.fps` a second (a display whose
/// size changed meanwhile is scaled to it).
fn display_args(index: u32, rect: Option<[i32; 4]>, f: &Feed, cursor: bool) -> Vec<String> {
    let mut spec = format!("ddagrab=output_idx={index}:framerate={}:draw_mouse={}", f.fps, cursor as u8);
    if let Some([x, y, w, h]) = rect {
        spec += &format!(":video_size={w}x{h}:offset_x={x}:offset_y={y}");
    }
    let vf = format!("hwdownload,format=bgra,scale={}:{}:{TO_709},format=yuv420p", f.width, f.height);
    ["-hide_banner", "-nostdin", "-v", "error", "-f", "lavfi", "-i", &spec, "-vf", &vf, "-f", "rawvideo", "pipe:1"].iter().map(|x| x.to_string()).collect()
}

/// The newest picture of a window or a game (`win`; BGRA, `f`'s size: its own scaled to fit, see `game_args`) and how
/// many came, and its handle (0: not open), from an ffmpeg (Windows Graphics Capture) started again whenever it ends
/// (the window closed or made again), found again each time, until `stop`. The ffmpeg's process goes into `child` (to
/// be ended when it is time to stop: its reader waits on it).
#[allow(clippy::type_complexity)]
fn window_grab(bin: std::path::PathBuf, win: WindowSrc, f: Feed, stop: Arc<AtomicBool>, child: Arc<Mutex<Option<Child>>>) -> (Arc<Mutex<(Vec<u8>, u64)>>, Arc<AtomicIsize>, std::io::Result<std::thread::JoinHandle<()>>) {
    let (fw, fh) = (f.width as usize, f.height as usize);
    let debug = std::env::var_os("NV_CAPTURE_DEBUG").is_some();
    let raw: Arc<Mutex<(Vec<u8>, u64)>> = Arc::new(Mutex::new((Vec::new(), 0)));
    let hwnd = Arc::new(AtomicIsize::new(0));
    let reader = {
        let (raw, hwnd) = (raw.clone(), hwnd.clone());
        std::thread::Builder::new().name("capture-window".into()).spawn(move || {
            while !stop.load(Ordering::Relaxed) {
                let open = open_windows();
                let infos: Vec<WindowInfo> = open.iter().map(|(x, _)| x.clone()).collect();
                let Some(i) = find_game_at(&win, &infos) else {
                    hwnd.store(0, Ordering::Relaxed);
                    std::thread::sleep(Duration::from_millis(1000));
                    continue;
                };
                hwnd.store(open[i].1, Ordering::Relaxed);
                let mut cmd = ffmpeg::command(&bin);
                cmd.args(game_args(open[i].1, &f)).stdout(Stdio::piped()).stderr(if debug { Stdio::inherit() } else { Stdio::null() });
                let Ok(mut c) = cmd.spawn() else {
                    std::thread::sleep(Duration::from_millis(1000));
                    continue;
                };
                let Some(mut out) = c.stdout.take() else { continue };
                *child.lock().unwrap() = Some(c);
                if stop.load(Ordering::Relaxed) {
                    end_child(&child);
                    break;
                }
                let mut buf = vec![0u8; fw * fh * 4];
                while out.read_exact(&mut buf).is_ok() {
                    let mut g = raw.lock().unwrap();
                    std::mem::swap(&mut g.0, &mut buf);
                    g.1 += 1;
                    if buf.len() != fw * fh * 4 {
                        buf = vec![0u8; fw * fh * 4];
                    }
                }
                if let Some(mut c) = child.lock().unwrap().take() {
                    let _ = c.kill();
                    let _ = c.wait();
                }
                std::thread::sleep(Duration::from_millis(500));
            }
        })
    };
    (raw, hwnd, reader)
}

/// Ends a window's grabbing ffmpeg (see `window_grab`).
fn end_child(child: &Mutex<Option<Child>>) {
    if let Some(mut c) = child.lock().unwrap().take() {
        let _ = c.kill();
        let _ = c.wait();
    }
}

/// A window's or a game's frames for the run: its window found again each time its ffmpeg starts (see `relay`), so a
/// game started later, or one that made a new window, shows up by itself. Its newest picture is sent on our own clock,
/// `f.fps` a second, with the pointer drawn where it is now (when `win.cursor`): the window may not draw for seconds.
fn feed_game(l: std::net::TcpListener, bin: std::path::PathBuf, win: WindowSrc, f: Feed, stop: Arc<AtomicBool>) {
    let (fw, fh) = (f.width as usize, f.height as usize);
    let period = Duration::from_secs_f64(1.0 / f.fps.max(1) as f64);
    let keep = format!("game {} {}x{}", win.exe.as_deref().unwrap_or(&win.title), f.width, f.height);
    let child: Arc<Mutex<Option<Child>>> = Arc::new(Mutex::new(None));
    let c2 = child.clone();
    let blank = black_i420(fw, fh);
    let f2 = f.clone();
    relay_frames(
        l,
        f,
        stop,
        Some(keep),
        blank,
        move |latest, stop| {
            let (raw, hwnd, reader) = window_grab(bin, win.clone(), f2, stop.clone(), c2);
            let (mut pic, mut out) = (Vec::new(), vec![0u8; fw * fh * 3 / 2]);
            let (mut seen, mut cache, mut drawn) = (0u64, None, None);
            let mut next = Instant::now();
            while !stop.load(Ordering::Relaxed) {
                let newer = {
                    let g = raw.lock().unwrap();
                    let n = g.1 != seen && g.0.len() == fw * fh * 4;
                    if n {
                        pic.clear();
                        pic.extend_from_slice(&g.0);
                        seen = g.1;
                    }
                    n
                };
                let pointer = if win.cursor { pointer_now(&mut cache) } else { None };
                let client = client_on_screen(hwnd.load(Ordering::Relaxed));
                // only what changed is converted again (the relay sends the last frame meanwhile)
                let now = (pointer.as_ref().map(|(p, h)| (p.x, p.y, *h)), client);
                if !pic.is_empty() && (newer || drawn != Some(now)) {
                    window_i420(&pic, fw, fh, client, pointer.as_ref().map(|(p, _)| p), &mut out);
                    publish(&latest, &out);
                    drawn = Some(now);
                }
                next += period;
                let t = Instant::now();
                if next > t {
                    std::thread::sleep(next - t);
                } else {
                    next = t;
                }
            }
            if let Ok(r) = reader {
                let _ = r.join();
            }
        },
        move || end_child(&child),
    )
}

/// Frames for the run (which connects to `l`), about `f.fps` times a second until `stop`: each one an ffmpeg of its
/// own gives (run with `args()`; none: not now, asked again in a second), black until the first. What that ffmpeg grabs
/// may stop giving frames (a game minimized or not drawing; the run would wait on it), so the last one is sent again
/// meanwhile; and it is started again whenever it ends (the game closed, the display taken by a fullscreen game or the
/// sign-in screen: Desktop Duplication's "access lost").
///
/// `keep` names what it grabs (a display and its part, a game) for `LAST_FRAMES`: the run starts with the last frame the
/// previous run of the same thing had, not black.
fn relay(l: std::net::TcpListener, bin: std::path::PathBuf, f: Feed, stop: Arc<AtomicBool>, keep: Option<String>, mut args: impl FnMut() -> Option<Vec<String>> + Send + 'static) {
    let size = f.width as usize * f.height as usize * 3 / 2;
    let port = f.port;
    let child: Arc<Mutex<Option<std::process::Child>>> = Arc::new(Mutex::new(None));
    let debug = std::env::var_os("NV_CAPTURE_DEBUG").is_some();
    let c2 = child.clone();
    // the grabber: runs the ffmpeg, keeps its latest frame; stopping ends that ffmpeg (the grabber waits on its output)
    relay_with(
        l,
        f,
        stop,
        keep,
        move |latest, stop| {
            let child = c2;
            while !stop.load(Ordering::Relaxed) {
                let Some(a) = args() else {
                    std::thread::sleep(Duration::from_millis(1000));
                    continue;
                };
                let mut cmd = ffmpeg::command(&bin);
                cmd.args(&a).stdout(Stdio::piped()).stderr(if debug { Stdio::inherit() } else { Stdio::null() });
                let Ok(mut c) = cmd.spawn() else {
                    std::thread::sleep(Duration::from_millis(1000));
                    continue;
                };
                let Some(mut out) = c.stdout.take() else { continue };
                *child.lock().unwrap() = Some(c);
                if stop.load(Ordering::Relaxed) {
                    break;
                }
                let mut buf = vec![0u8; size];
                let mut n = 0u64;
                while out.read_exact(&mut buf).is_ok() {
                    let mut g = latest.0.lock().unwrap();
                    std::mem::swap(&mut g.0, &mut buf);
                    g.1 += 1;
                    latest.1.notify_one();
                    n += 1;
                }
                if let Some(mut c) = child.lock().unwrap().take() {
                    let _ = c.kill();
                    let _ = c.wait();
                }
                if debug && !stop.load(Ordering::Relaxed) {
                    crate::elog!("relay {port}: its ffmpeg ended after {n} frames, starting it again");
                }
                std::thread::sleep(Duration::from_millis(500));
            }
        },
        move || {
            if let Some(mut c) = child.lock().unwrap().take() {
                let _ = c.kill();
                let _ = c.wait();
            }
        },
    )
}

/// A display's frames for the run: by our own capture (`own`, see `dda`; Windows only) or by an ffmpeg running
/// ddagrab (see `display_args`), through a `relay` either way.
#[allow(clippy::too_many_arguments)]
fn feed_display(l: std::net::TcpListener, bin: std::path::PathBuf, f: Feed, stop: Arc<AtomicBool>, keep: String, index: u32, rect: Option<[i32; 4]>, cursor: bool, own: bool) {
    #[cfg(windows)]
    if own {
        let (w, h, fps) = (f.width, f.height, f.fps);
        return relay_with(l, f, stop, Some(keep), move |latest, stop| crate::dda::grab(index, rect, w, h, fps, cursor, &stop, |frame| publish(&latest, frame)), || {});
    }
    let _ = own;
    let args = display_args(index, rect, &f, cursor);
    relay(l, bin, f, stop, Some(keep), move || Some(args.clone()))
}

/// The latest frame of a relay and how many came (a new one wakes the sender).
type Latest = Arc<(Mutex<(Vec<u8>, u64)>, Condvar)>;

/// A new frame for a relay's sender.
fn publish(latest: &Latest, frame: &[u8]) {
    let mut g = latest.0.lock().unwrap();
    if g.0.len() == frame.len() {
        g.0.copy_from_slice(frame);
    } else {
        g.0 = frame.to_vec();
    }
    g.1 += 1;
    latest.1.notify_one();
}

/// A new frame for a relay's sender, `len` bytes that `fill` writes straight into its buffer (false: none this time).
#[cfg_attr(not(windows), allow(dead_code))]
fn publish_with(latest: &Latest, len: usize, fill: impl FnOnce(&mut [u8]) -> bool) {
    let mut g = latest.0.lock().unwrap();
    if g.0.len() != len {
        g.0.resize(len, 0);
    }
    if fill(&mut g.0) {
        g.1 += 1;
        latest.1.notify_one();
    }
}

/// The heart of `relay`: `grab` (on a thread of its own, until `stop`) puts each frame it has into the latest one;
/// they go to the run at a steady pace; `halt` wakes a `grab` that waits on something when it is time to stop.
fn relay_with(l: std::net::TcpListener, f: Feed, stop: Arc<AtomicBool>, keep: Option<String>, grab: impl FnOnce(Latest, Arc<AtomicBool>) + Send + 'static, halt: impl FnOnce()) {
    let black = black_i420(f.width as usize, f.height as usize);
    relay_frames(l, f, stop, keep, black, grab, halt)
}

/// A black yuv420p frame.
fn black_i420(w: usize, h: usize) -> Vec<u8> {
    let mut black = vec![16u8; w * h];
    black.resize(w * h * 3 / 2, 128);
    black
}

/// `relay_with` for frames of any kind: `blank` (its size the frames') is sent until the first one (or the kept one).
fn relay_frames(l: std::net::TcpListener, f: Feed, stop: Arc<AtomicBool>, keep: Option<String>, blank: Vec<u8>, grab: impl FnOnce(Latest, Arc<AtomicBool>) + Send + 'static, halt: impl FnOnce()) {
    let size = blank.len();
    let first = keep.as_deref().and_then(|k| last_frame(k, size)).unwrap_or(blank);
    let latest: Latest = Arc::new((Mutex::new((first, 0u64)), Condvar::new()));
    let grab = {
        let (latest, stop) = (latest.clone(), stop.clone());
        std::thread::Builder::new().name("capture-relay-grab".into()).spawn(move || grab(latest, stop))
    };
    let _ = l.set_nonblocking(true);
    let until = Instant::now() + Duration::from_secs(30);
    let s = loop {
        match l.accept() {
            Ok((s, _)) => break Some(s),
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock && !stop.load(Ordering::Relaxed) && Instant::now() < until => std::thread::sleep(Duration::from_millis(10)),
            Err(_) => break None,
        }
    };
    if let Some(mut s) = s {
        let _ = s.set_nonblocking(false);
        let _ = s.set_nodelay(true);
        let period = Duration::from_secs_f64(1.0 / f.fps.max(1) as f64);
        let mut frame = Vec::with_capacity(size);
        // each frame as it comes (never sooner than ¾ of a frame after the last one): sent on a clock of its own, they
        // would come at the grabber's pace but now and then one twice and the next one never (both clocks wobble by
        // Windows' 15.6 ms tick: a stutter); none for half a frame more than one, the last one again, then once a frame
        let (mut seen, mut sent_at, mut again) = (0u64, Instant::now(), false);
        while !stop.load(Ordering::Relaxed) {
            {
                let mut g = latest.0.lock().unwrap();
                loop {
                    let due = sent_at + if g.1 != seen { period * 3 / 4 } else if again { period } else { period * 3 / 2 };
                    let now = Instant::now();
                    if now >= due || stop.load(Ordering::Relaxed) {
                        break;
                    }
                    g = latest.1.wait_timeout(g, due - now).unwrap().0;
                }
                again = g.1 == seen;
                seen = g.1;
                frame.clear();
                frame.extend_from_slice(&g.0);
            }
            if s.write_all(&frame).is_err() {
                break;
            }
            sent_at = Instant::now();
        }
    }
    // stopped (or the run is gone): the grabber's ffmpeg ends, and so does the grabber
    stop.store(true, Ordering::Relaxed);
    halt();
    if let Ok(g) = grab {
        let _ = g.join();
    }
    // its last frame, for the next run of the same thing
    if let Some(k) = keep {
        let g = latest.0.lock().unwrap();
        if g.1 > 0 {
            keep_frame(k, g.0.clone());
        }
    }
}

/// The last frame of what a relay grabbed (by its `keep` name, see `relay`). Starting or stopping a recording, or a
/// change to the scene, starts a new run, and each of its displays a new ffmpeg, which takes a moment to give its first
/// frame: the run used to show black meanwhile, so the preview blinked and every recording began with black frames.
static LAST_FRAMES: Mutex<Vec<(String, Arc<Vec<u8>>)>> = Mutex::new(Vec::new());
/// How many `LAST_FRAMES` are kept (the oldest goes first).
const LAST_FRAMES_KEPT: usize = 8;

fn keep_frame(key: String, frame: Vec<u8>) {
    let mut all = LAST_FRAMES.lock().unwrap();
    all.retain(|(k, _)| *k != key);
    if all.len() >= LAST_FRAMES_KEPT {
        all.remove(0);
    }
    all.push((key, Arc::new(frame)));
}

/// The kept frame of `key`, if one of `size` bytes is there.
fn last_frame(key: &str, size: usize) -> Option<Vec<u8>> {
    LAST_FRAMES.lock().unwrap().iter().find(|(k, f)| k == key && f.len() == size).map(|(_, f)| f.as_ref().clone())
}

/// The sources a run lost: those missing from the start, then those whose input ended with an error (ffmpeg's input
/// numbers; the ones after the video inputs, sound and pictures, are not sources).
fn lost_sources(missing: &[usize], lost_inputs: &[usize], inputs: &[Vec<usize>]) -> Vec<usize> {
    let mut out = missing.to_vec();
    for &i in lost_inputs {
        for &si in inputs.get(i).map(|v| v.as_slice()).unwrap_or(&[]) {
            if !out.contains(&si) {
                out.push(si);
            }
        }
    }
    out
}

// ---------------------------------------------------------------- stream keys

/// Stream keys live encrypted for the current Windows user (DPAPI) in `keys.json`; the UI only learns whether one
/// is set.
pub struct Keys {
    path: PathBuf,
}

#[cfg(windows)]
fn dpapi(data: &[u8], protect: bool) -> Option<Vec<u8>> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB};
    let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
    let mut out = CRYPT_INTEGER_BLOB::default();
    let ok = unsafe {
        if protect {
            CryptProtectData(&input, std::ptr::null(), std::ptr::null(), std::ptr::null(), std::ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out)
        } else {
            CryptUnprotectData(&input, std::ptr::null_mut(), std::ptr::null(), std::ptr::null(), std::ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out)
        }
    };
    if ok == 0 || out.pbData.is_null() {
        return None;
    }
    let v = unsafe { std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec() };
    unsafe { LocalFree(out.pbData as _) };
    Some(v)
}

#[cfg(not(windows))]
fn dpapi(data: &[u8], _protect: bool) -> Option<Vec<u8>> {
    Some(data.to_vec())
}

impl Keys {
    pub fn new(dir: &Path) -> Keys {
        Keys { path: dir.join("keys.json") }
    }

    fn load(&self) -> serde_json::Map<String, serde_json::Value> {
        std::fs::read_to_string(&self.path).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
    }

    pub fn set(&self, id: &str, key: &str) -> anyhow::Result<()> {
        let mut m = self.load();
        if key.trim().is_empty() {
            m.remove(id);
        } else {
            let enc = dpapi(key.trim().as_bytes(), true).ok_or_else(|| anyhow::anyhow!("could not encrypt the key"))?;
            m.insert(id.to_string(), serde_json::Value::String(base64::engine::general_purpose::STANDARD.encode(enc)));
        }
        std::fs::write(&self.path, serde_json::to_string(&m)?)?;
        Ok(())
    }

    pub fn get(&self, id: &str) -> Option<String> {
        let m = self.load();
        let b = base64::engine::general_purpose::STANDARD.decode(m.get(id)?.as_str()?).ok()?;
        String::from_utf8(dpapi(&b, false)?).ok()
    }

    pub fn ids(&self) -> Vec<String> {
        self.load().keys().cloned().collect()
    }
}

/// A server address and a key as one RTMP URL (`rtmp://host/app/KEY`).
pub fn stream_url(server: &str, key: &str) -> String {
    let s = server.trim().trim_end_matches('/');
    let k = key.trim().trim_start_matches('/');
    if k.is_empty() {
        s.to_string()
    } else {
        format!("{s}/{k}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn screen(w: u32, h: u32, test: bool) -> Source {
        Source::Screen(ScreenSrc { index: 0, width: w, height: h, region: None, cursor: true, gdi: false, test, feed: None })
    }

    fn at(rect: [i32; 4]) -> SlotPlace {
        SlotPlace { visible: true, rect, ..Default::default() }
    }

    fn cfg() -> CaptureConfig {
        CaptureConfig {
            sources: vec![screen(2560, 1440, false)],
            slots: vec![0],
            hud: false,
            place: Place { slots: vec![at([0, 0, 2560, 1440])], set: 0 },
            audio: true,
            width: 2560,
            height: 1440,
            fps: 60,
            record: Some("C:\\Rec\\a b.mkv".into()),
            streams: vec![],
            encoder: "h264_nvenc".into(),
            preset: String::new(),
            quality: 20,
            record_quality: None,
            bitrate: 6000,
            audio_bitrate: 160,
            preview_width: 640,
            preview_quality: 7,
            background: String::new(),
            fast: false,
            own_capture: false,
            preview_fps: None,
            gpu: false,
            canvas_feed: None,
            native_view: false,
            canvas_encoded: None,
        }
    }

    fn joined(a: &[String]) -> String {
        a.join(" ")
    }

    fn graph(a: &[String]) -> String {
        a[a.iter().position(|x| x == "-filter_complex").unwrap() + 1].clone()
    }

    /// `parts` appear in `s` in this order.
    fn in_order(s: &str, parts: &[&str]) {
        let mut at = 0;
        for p in parts {
            let i = s[at..].find(p).unwrap_or_else(|| panic!("{p} after {at}: {s}"));
            at += i + p.len();
        }
    }

    #[test]
    fn screen_straight_to_the_encoder() {
        let mut c = cfg();
        c.fast = true;
        c.preset = "p7".into();
        assert!(!c.live_edit());
        let a = build_args(&c, &[], 1000, Some(5555), &[], None, &[]);
        let s = joined(&a);
        assert!(s.contains("ddagrab=output_idx=0:framerate=60:draw_mouse=1"), "{s}");
        // the fast path: no download before the encoder
        let g = graph(&a);
        assert!(g.starts_with("[0:v]settb=AVTB,setpts=PTS-STARTPTS+if(eq(N\\,0)\\,st(0\\,RTCTIME-1000)\\,ld(0)),fps=60,split[r][p0]"), "{g}");
        assert!(s.contains("-c:v h264_nvenc -preset p7 -tune hq -rc vbr -cq 20"), "{s}");
        // the encoder converts the display's RGB itself and tags it: no tags of ours
        assert!(!s.contains("-colorspace"), "{s}");
        assert!(s.contains("-i tcp://127.0.0.1:5555") && s.contains("-map 1:a -c:a aac -b:a 160k"), "{s}");
        assert!(s.contains("-f tee [f=matroska]C:/Rec/a b.mkv"), "{s}");
        assert!(s.ends_with("-map [p] -c:v mjpeg -q:v 7 -flush_packets 1 -f image2pipe pipe:1"), "{s}");
        // the preview's own sharpness
        c.preview_quality = 3;
        assert!(joined(&build_args(&c, &[], 1000, Some(5555), &[], None, &[])).ends_with("-q:v 3 -flush_packets 1 -f image2pipe pipe:1"));
        c.preview_quality = 7;
        // not with our own screen capture, whose frames come through a feed
        c.own_capture = true;
        assert!(c.live_edit());
        c.own_capture = false;
        // not when the screen is moved, or something else is on the canvas
        c.place.slots[0].rect = [0, 0, 1280, 720];
        assert!(c.live_edit());
        assert!(!graph(&build_args(&c, &[], 1000, None, &[], Some(9), &[])).starts_with("[0:v]settb"));
    }

    #[test]
    fn slots_planes_and_two_encodings() {
        // a screen in a frame (a picture under it, text over it), a round mirrored camera, two streams, and the
        // recording at its own quality
        let mut c = cfg();
        c.width = 1920;
        c.height = 1080;
        c.background = "#102030".into();
        c.sources.push(Source::Camera(CameraSrc { name: "Cam: one".into(), size: Some("1280x720".into()), fps: Some(30.0), mjpeg: true, test: false }));
        c.slots = vec![0, 1];
        c.hud = true;
        c.place = Place { slots: vec![at([160, 90, 1600, 900]), SlotPlace { visible: true, rect: [1500, 700, 361, 300], circle: true, mirror: true, ..Default::default() }], set: 0 };
        c.record_quality = Some(16);
        c.preset = "nonsense".into();
        c.streams = vec![Dest { id: "twitch".into(), server: "rtmp://live.twitch.tv/app".into() }, Dest { id: "youtube".into(), server: "rtmps://a.rtmps.youtube.com:443/live2".into() }];
        let urls = vec!["rtmp://live.twitch.tv/app/live_1|x".to_string(), "rtmps://a.rtmps.youtube.com:443/live2/k".to_string()];
        assert_eq!((c.planes(), c.huds()), (3, 6));
        let on = [Some([0, 0, 1920, 1080]), None, Some([100, 50, 200, 40]), None, None, None];
        let a = build_args(&c, &urls, 7, Some(1), &[4000, 4001, 4002, 4003, 4004, 4005], Some(5000), &on);
        let s = joined(&a);
        // inputs: screen 0, camera 1, sound 2, the canvas 3, the pictures 4–9
        assert!(s.contains("-f dshow -rtbufsize 256M -thread_queue_size 512 -vcodec mjpeg -video_size 1280x720 -framerate 30 -i video=Cam: one"), "{s}");
        assert!(s.contains("-re -readrate_initial_burst 0 -f lavfi -i color=c=0x102030:s=1920x1080:r=60"), "{s}");
        assert!(s.contains("-reinit_filter 0 -f qoi_pipe -framerate 1000 -thread_queue_size 64 -i tcp://127.0.0.1:4000") && s.contains("tcp://127.0.0.1:4005"), "{s}");
        let g = graph(&a);
        // the canvas and the display on an even beat (a frame late by up to 0.3 s or early by up to a tick keeps it);
        // the camera as it comes
        let beat = |raw: &str, prev: &str| format!("if(between({raw}-{prev}-16666.667\\,-8333\\,300000)\\,{prev}+16666.667\\,max({raw}\\,{prev}+1))");
        let canvas = format!("[3:v]settb=AVTB,setpts=if(eq(N\\,0)\\,st(0\\,RTCTIME-7)\\,st(0\\,{})),format=yuv420p,zmq", beat("RTCTIME-7", "ld(0)"));
        assert!(g.contains(&canvas) && g.contains(",format=yuv420p,zmq=b='tcp\\://127.0.0.1\\:5000'[b0]"), "{g}");
        let display = format!("[0:v]hwdownload,format=bgra,settb=AVTB,setpts=if(eq(N\\,0)\\,st(0\\,RTCTIME-7)\\,ld(0)+st(1\\,{})),setsar=1", beat("PTS-STARTPTS", "ld(1)"));
        assert!(g.contains(&display) && g.contains(",setsar=1[s0_0]"), "{g}");
        assert!(g.contains("[1:v]settb=AVTB,setpts=PTS-STARTPTS+if(eq(N\\,0)\\,st(0\\,RTCTIME-7)\\,ld(0)),format=yuv420p"), "{g}");
        assert!(g.contains("[s0_0]crop@x0=w=iw*1.00000:h=ih*1.00000:x=iw*0.00000:y=ih*0.00000,scale@r0=w=1600:h=900:eval=frame,format=yuv420p,setsar=1[v0]"), "{g}");
        assert!(g.contains("[s1_0]hflip@m1=enable=1,crop@x1=w=iw*1.00000:h=ih*1.00000:x=iw*0.00000:y=ih*0.00000,split[t1][u1]"), "{g}");
        // the camera's square cut is hidden (it is round), tiny; the round one is 360 across
        assert!(g.contains("crop@r1=w='min(iw\\,ih*1.20333)':h='min(ih\\,iw/1.20333)',scale@r1=w=2:h=2:eval=frame"), "{g}");
        assert!(g.contains("alphamerge,scale@c1=w=360:h=360:eval=frame"), "{g}");
        assert!(g.contains("[4:v]settb=AVTB,setpts=PTS--299993,crop@k0_0=w=1920:h=1080:x=0:y=0,scale@y0_0=w=1920:h=1080:out_color_matrix=bt709:out_range=tv,format=yuva420p,setparams=colorspace=unknown:range=unknown[h0_0]"), "{g}");
        assert!(g.contains("[7:v]settb=AVTB,setpts=PTS--299993,crop@k1_0=w=2:h=2:x=0:y=0,scale@y1_0=w=2:h=2:out_color_matrix=bt709:out_range=tv,format=yuva420p,setparams=colorspace=unknown:range=unknown[h1_0]"), "{g}");
        in_order(
            &g,
            &[
                "overlay@h0_0=x=0:y=0:enable=1:eof_action=repeat",
                "overlay@h1_0=x=0:y=0:enable=0",
                "overlay@r0=x=160:y=90:enable=1:eof_action=pass",
                "overlay@h0_1=x=0:y=0:enable=0",
                "overlay@h1_1=",
                "overlay@r1=x=0:y=0:enable=0",
                "overlay@c1=x=1500:y=700:enable=1",
                "overlay@h0_2=x=100:y=50:enable=1",
                "overlay@h1_2=",
                "eq@fade=enable=0[f]",
                "[f]fps=60,split=3[r0][q0][p0]",
            ],
        );
        // streaming: constant bitrate, keyframes every 2 s, both servers behind their reconnecting queues; the
        // recording on its own at constant quality
        assert!(s.contains("-map [r] -c:v h264_nvenc -preset p5 -tune hq -rc cbr -b:v 6000k -maxrate 6000k -bufsize 12000k") && s.contains("-g 120"), "{s}");
        let tee = &a[a.iter().position(|x| x == "tee").unwrap() + 1];
        assert_eq!(tee.split("]rtmp").count(), 3, "{tee}");
        assert!(!tee.contains("matroska") && tee.contains("live_1\\|x") && tee.contains("use_fifo=1") && s.contains("-fifo_options attempt_recovery=1:recover_any_error=1"), "{tee}");
        assert!(s.contains("-map [q] -c:v h264_nvenc -preset p5 -tune hq -rc vbr -cq 16") && s.contains("-f matroska C:\\Rec\\a b.mkv -map [p]"), "{s}");
    }

    #[test]
    fn one_source_in_several_slots() {
        // scenes that stack the screen under the camera and over it: the screen twice
        let mut c = cfg();
        c.sources.push(Source::Camera(CameraSrc { name: "Cam".into(), size: None, fps: None, mjpeg: false, test: false }));
        c.slots = vec![0, 1, 0];
        c.place.slots = vec![at([0, 0, 2560, 1440]), at([0, 0, 640, 360])];
        let g = graph(&build_args(&c, &[], 0, None, &[], Some(1), &[]));
        assert!(g.contains("setsar=1,split=2[s0_0][s0_1]") && g.contains("[s0_1]crop@x2=w=iw*1.00000"), "{g}");
        in_order(&g, &["overlay@r0=x=0:y=0:enable=1", "overlay@r1=x=0:y=0:enable=1", "overlay@c1=", "overlay@r2=x=0:y=0:enable=0"]);
        // a slot that points at no source goes
        c.slots.push(9);
        c.sanitize();
        assert_eq!(c.slots, vec![0, 1, 0]);
        // HUD pictures alone are something to show
        let mut c2 = cfg();
        c2.sources.clear();
        c2.slots.clear();
        c2.hud = true;
        assert!(c2.has_video() && c2.huds() == 2);
        assert!(graph(&build_args(&c2, &[], 0, None, &[7, 8], Some(1), &[Some([0, 0, 64, 64]), None])).contains("[b0][h0_0]overlay@h0_0"));
    }

    #[test]
    fn sources_of_one_display_share_its_grab() {
        // Desktop Duplication takes a display once per run: two sources of display 0 (one a region, one without the
        // cursor) read one input, each cut to its part; display 1 has its own
        let mut c = cfg();
        let scr = |index: u32, region: Option<[i32; 4]>, cursor: bool| Source::Screen(ScreenSrc { index, width: 1920, height: 1080, region, cursor, gdi: false, test: false, feed: None });
        c.sources = vec![scr(0, None, false), scr(1, None, true), scr(0, Some([100, 50, 641, 360]), true)];
        c.slots = vec![0, 1, 2, 0];
        c.place.slots = vec![at([0, 0, 1920, 1080]), at([0, 0, 640, 360]), at([0, 0, 640, 360]), at([0, 0, 320, 180])];
        assert_eq!(c.inputs(), vec![vec![0, 2], vec![1]]);
        let a = build_args(&c, &[], 0, None, &[], Some(1), &[]);
        let s = joined(&a);
        assert_eq!(s.matches("ddagrab=").count(), 2, "{s}");
        assert!(s.contains("ddagrab=output_idx=0:framerate=60:draw_mouse=1 ") && !s.contains("offset_x"), "the whole display, with the cursor: {s}");
        let g = graph(&a);
        assert!(g.contains("[0:v]hwdownload,format=bgra,") && g.contains("setsar=1,split=3[s0_0][s0_1][x2_0]"), "{g}");
        assert!(g.contains("[x2_0]crop=w=640:h=360:x=100:y=50[s2_0]"), "{g}");
        assert!(g.contains("[1:v]hwdownload,format=bgra,") && g.contains("setsar=1[s1_0]"), "{g}");
        // the same region for both: grabbed as that region, nothing cut
        c.sources[0] = scr(0, Some([100, 50, 641, 360]), true);
        let g = graph(&build_args(&c, &[], 0, None, &[], Some(1), &[]));
        assert!(!g.contains("[x"), "{g}");
        assert!(joined(&build_args(&c, &[], 0, None, &[], Some(1), &[])).contains("offset_x=100"));
        // an input lost: every source reading it
        assert_eq!(lost_sources(&[], &[0], &c.inputs()), vec![0, 2]);
    }

    #[test]
    fn canvas_from_the_graphics_card() {
        let mut c = cfg();
        c.sources = vec![Source::Window(WindowSrc { gdi: false, ..window("Game", None, true) }), avatar(1280, 720)];
        c.slots = vec![0, 1];
        c.place.slots = vec![at([0, 0, 2560, 1440]), at([0, 0, 640, 360])];
        c.hud = true;
        assert!(c.compose_fits());
        c.canvas_feed = Some((Feed { port: 5000, width: 2560, height: 1440, fps: 120 }, true));
        c.fps = 120;
        let a = build_args(&c, &[], 0, Some(4000), &[1, 2, 3, 4, 5, 6], Some(9), &[]);
        let j = joined(&a);
        assert!(j.contains("-pix_fmt nv12 -video_size 2560x1440 -framerate 120 -i tcp://127.0.0.1:5000"), "{j}");
        // no canvas, sources or HUD pictures of ffmpeg's own: the frame comes finished
        assert!(!j.contains("color=c=") && !j.contains("qoi_pipe") && !j.contains("zmq"), "{j}");
        assert!(j.contains("-map 1:a"), "{j}");
        let g = graph(&a);
        assert!(!g.contains("overlay") && !g.contains("[1:v]"), "{g}");
        in_order(&g, &["[0:v]", "fps=120", "format=nv12", "fps=60,scale=640:-2,format=yuvj420p[p]"]);
        assert!(j.contains("-colorspace bt709"));
        // only previewing: the preview alone
        c.record = None;
        let g = graph(&build_args(&c, &[], 0, None, &[], None, &[]));
        assert!(!g.contains("format=nv12") && g.contains("scale=640:-2"), "{g}");
        // a camera, a display or a GDI window keeps the processor's way
        // from the processor: the same, but yuv420p
        c.canvas_feed = Some((Feed { port: 5000, width: 2560, height: 1440, fps: 120 }, false));
        let j = joined(&build_args(&c, &[], 0, Some(4000), &[], None, &[]));
        assert!(j.contains("-pix_fmt yuv420p -video_size 2560x1440 -framerate 120 -i tcp://127.0.0.1:5000"), "{j}");
        c.canvas_feed = None;
        c.sources.push(Source::Camera(CameraSrc { name: "Cam".into(), size: None, fps: None, mjpeg: false, test: false }));
        c.slots.push(2);
        assert!(!c.compose_fits());
        c.slots.pop();
        c.sources[0] = Source::Window(window("Old", None, true));
        assert!(!c.compose_fits());
        // a display: on the graphics card (which reads it itself), not the processor; a GDI or test one never
        c.sources[0] = screen(2560, 1440, false);
        c.gpu = true;
        assert_eq!(c.compose_fits(), cfg!(windows));
        c.gpu = false;
        assert!(!c.compose_fits());
        c.gpu = true;
        c.sources[0] = screen(2560, 1440, true);
        assert!(!c.compose_fits());
        c.sources[0] = Source::Screen(ScreenSrc { gdi: true, ..ScreenSrc { index: 0, width: 2560, height: 1440, region: None, cursor: true, gdi: false, test: false, feed: None } });
        assert!(!c.compose_fits());
    }

    /// A run's scene of a real display and the avatar is built on the graphics card (the display read there too). By
    /// hand: `cargo test display_scene_on_the_card -- --ignored`.
    #[test]
    #[ignore]
    #[cfg(windows)]
    fn display_scene_on_the_card() {
        let mut c = cfg();
        c.sources.push(avatar(1280, 720));
        c.slots = vec![0, 1];
        c.place.slots = vec![at([0, 0, 2560, 1440]), at([1600, 800, 960, 540])];
        c.hud = true;
        c.gpu = true;
        assert!(c.compose_fits());
        let (store, stop) = (Arc::new(HudStore::default()), Arc::new(AtomicBool::new(false)));
        let mut notes = Vec::new();
        let (t, _) = start_canvas(&mut c, 60, &store, &stop, &ffmpeg::ffmpeg_path().unwrap(), &mut notes, now_us(), false).unwrap();
        let (f, card) = c.canvas_feed.clone().unwrap();
        assert!(card && notes.is_empty(), "{notes:?}");
        let mut s = std::net::TcpStream::connect(("127.0.0.1", f.port)).unwrap();
        let mut buf = vec![0u8; (f.width * f.height * 3 / 2) as usize];
        for _ in 0..30 {
            s.read_exact(&mut buf).unwrap();
        }
        stop.store(true, Ordering::Relaxed);
        drop(s);
        t.join().unwrap();
        let y = &buf[..(f.width * f.height) as usize];
        assert!(y.iter().any(|&v| v > 40), "no picture of the display");
    }

    /// What a run of a real display and the avatar built on the graphics card costs the processor: NV_REC=<file.mkv>
    /// records it (NVENC) besides the preview, NV_PW the preview's width (1920), NV_SECS (10). By hand:
    /// `cargo test display_run_cpu -- --ignored --nocapture`.
    #[test]
    #[ignore]
    #[cfg(windows)]
    fn display_run_cpu() {
        let var = |k: &str, d: u32| std::env::var(k).ok().and_then(|v| v.parse().ok()).unwrap_or(d);
        let secs = var("NV_SECS", 10) as u64;
        let mut c = cfg();
        c.sources.push(avatar(1280, 720));
        c.slots = vec![0, 1];
        c.place.slots = vec![at([0, 0, 2560, 1440]), at([1600, 800, 960, 540])];
        c.hud = true;
        c.gpu = true;
        c.audio = false;
        c.record = std::env::var("NV_REC").ok();
        c.preview_width = var("NV_PW", 1920);
        c.preview_quality = 2;
        // NV_NATIVE: the preview drawn into the window (none here), the recording encoded on the card
        c.native_view = std::env::var_os("NV_NATIVE").is_some();
        if c.record.is_none() {
            // only previewing: the canvas at the preview's size (as the panel asks for it)
            c.width = c.preview_width;
            c.height = c.preview_width * 9 / 16;
            c.place.slots = vec![at([0, 0, c.width as i32, c.height as i32]), at([c.width as i32 * 5 / 8, c.height as i32 * 5 / 9, c.width as i32 * 3 / 8, c.height as i32 * 3 / 8])];
        }
        let fps = if c.live() { c.fps } else { c.preview_rate() };
        let (store, stop) = (Arc::new(HudStore::default()), Arc::new(AtomicBool::new(false)));
        let bin = ffmpeg::ffmpeg_path().unwrap();
        let mut notes = Vec::new();
        let run_t0 = now_us();
        let (t, _) = start_canvas(&mut c, fps, &store, &stop, &bin, &mut notes, run_t0, false).unwrap();
        assert!(matches!(c.canvas_feed, Some((_, true))), "{notes:?}");
        eprintln!("encoded on the card: {:?}; notes {notes:?}", c.canvas_encoded);
        if c.native_view && c.record.is_some() {
            assert!(c.canvas_encoded.is_some(), "{notes:?}");
        }
        let use_ffmpeg = c.live() || !c.view_in_window();
        let args = if use_ffmpeg { build_args(&c, &[], run_t0, None, &[], None, &[]) } else { vec!["-hide_banner".into(), "-f".into(), "lavfi".into(), "-i".into(), "nullsrc".into(), "-f".into(), "null".into(), "-".into()] };
        eprintln!("ffmpeg {}", args.join(" "));
        let mut child = ffmpeg::command(&bin).args(&args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(if use_ffmpeg { Stdio::inherit() } else { Stdio::null() }).spawn().unwrap();
        if !use_ffmpeg {
            // no ffmpeg in this run: a stand-in that does nothing (counted as nothing)
            let _ = child.kill();
        }
        let mut out = child.stdout.take().unwrap();
        let reader = std::thread::spawn(move || {
            let (mut chunk, mut n) = (vec![0u8; 1 << 16], 0usize);
            while let Ok(k) = out.read(&mut chunk) {
                if k == 0 {
                    break;
                }
                n += chunk[..k].windows(2).filter(|x| *x == [0xFF, 0xD9]).count();
            }
            n
        });
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::FILETIME;
        let times = |h: windows_sys::Win32::Foundation::HANDLE| {
            let z = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
            let (mut c0, mut e0, mut k, mut u) = (z, z, z, z);
            unsafe { windows_sys::Win32::System::Threading::GetProcessTimes(h, &mut c0, &mut e0, &mut k, &mut u) };
            let s = |t: FILETIME| ((t.dwHighDateTime as u64) << 32 | t.dwLowDateTime as u64) as f64 / 1e7;
            s(k) + s(u)
        };
        let me = unsafe { windows_sys::Win32::System::Threading::GetCurrentProcess() };
        std::thread::sleep(Duration::from_secs(2));
        let (f0, m0, t0) = (times(child.as_raw_handle() as _), times(me), Instant::now());
        std::thread::sleep(Duration::from_secs(secs));
        let (f1, m1, el) = (times(child.as_raw_handle() as _), times(me), t0.elapsed().as_secs_f64());
        let _ = child.stdin.take().unwrap().write_all(b"q");
        let _ = child.wait();
        let pictures = reader.join().unwrap();
        stop.store(true, Ordering::Relaxed);
        t.join().unwrap();
        let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1) as f64;
        let pct = |v: f64| v / el * 100.0 / cores;
        eprintln!(
            "canvas {}x{} at {fps}, recording {}: ffmpeg {:.1}% of the processor, the compositor {:.1}% ({cores} threads); {pictures} preview pictures",
            c.width,
            c.height,
            c.record.is_some(),
            pct(f1 - f0),
            pct(m1 - m0)
        );
    }

    #[test]
    fn changes_become_commands() {
        let cams = [false, true];
        let shown = |slots: Vec<SlotPlace>, planes: Vec<Option<[i32; 4]>>| Shown { slots, planes };
        let full = Some([0, 0, 1920, 1080]);
        let mut crops = vec![[0, 0, 1920, 1080], NO_CROP, NO_CROP, NO_CROP, NO_CROP, NO_CROP];
        let cam = SlotPlace { visible: true, rect: [10, 20, 320, 180], ..Default::default() };
        let a = shown(vec![at([0, 0, 1920, 1080]), cam.clone()], vec![full, None, None, None, None, None]);
        // the screen moved and smaller, the camera round and mirrored, the top picture of set 0 shown
        let mut round = cam.clone();
        round.circle = true;
        round.mirror = true;
        round.rect = [100, 100, 301, 301];
        let b = shown(vec![at([960, 540, 960, 540]), round.clone()], vec![full, None, Some([10, 20, 100, 30]), None, None, None]);
        let cmds = diff_cmds(&cams, 3, &a, &b, &mut crops);
        assert_eq!(
            cmds,
            vec![
                "scale@r0 w 960", "scale@r0 h 540", "overlay@r0 x 960", "overlay@r0 y 540", "hflip@m1 enable 1", "overlay@r1 enable 0", "scale@r1 w 2", "scale@r1 h 2", "scale@c1 w 300",
                "scale@c1 h 300", "overlay@c1 x 100", "overlay@c1 y 100", "overlay@c1 enable 1", "crop@k0_2 w 100", "crop@k0_2 h 30", "scale@y0_2 w 100", "scale@y0_2 h 30", "crop@k0_2 x 10",
                "crop@k0_2 y 20", "overlay@h0_2 x 10", "overlay@h0_2 y 20", "overlay@h0_2 enable 1",
            ],
            "{cmds:?}"
        );
        // nothing changed: nothing sent
        assert!(diff_cmds(&cams, 3, &b, &b, &mut crops).is_empty());
        // back to a square cut of another shape: the crop follows; the screen hidden
        let mut sq = round.clone();
        sq.circle = false;
        sq.rect = [0, 0, 400, 300];
        let mut hid = at([960, 540, 960, 540]);
        hid.visible = false;
        let c = shown(vec![hid, sq], vec![full, None, None, None, None, None]);
        let cmds = diff_cmds(&cams, 3, &b, &c, &mut crops);
        assert_eq!(
            cmds,
            vec![
                "overlay@r0 enable 0", "scale@r0 w 2", "scale@r0 h 2", "crop@r1 w min(iw,ih*1.33333)", "crop@r1 h min(ih,iw/1.33333)", "scale@r1 w 400", "scale@r1 h 300", "overlay@r1 x 0",
                "overlay@r1 y 0", "overlay@r1 enable 1", "overlay@c1 enable 0", "scale@c1 w 2", "scale@c1 h 2", "overlay@h0_2 enable 0",
            ],
            "{cmds:?}"
        );
        // the picture back where its crop was left: only shown again; then grown
        assert_eq!(diff_cmds(&cams, 3, &c, &b, &mut crops).into_iter().filter(|c| c.contains("0_2")).collect::<Vec<_>>(), ["overlay@h0_2 enable 1"]);
        let mut d = b.clone();
        d.planes[2] = Some([10, 20, 200, 30]);
        assert_eq!(diff_cmds(&cams, 3, &b, &d, &mut crops), ["crop@k0_2 w 200", "crop@k0_2 h 30", "scale@y0_2 w 200", "scale@y0_2 h 30"]);
        // cropped: only the parts that changed (a crop past what is left keeps 2%)
        let mut e = d.clone();
        e.slots[0].crop = [0.25, 0.0, 0.0, 0.1];
        assert_eq!(diff_cmds(&cams, 3, &d, &e, &mut crops), ["crop@x0 w iw*0.75000", "crop@x0 h ih*0.90000", "crop@x0 x iw*0.25000"]);
        assert_eq!(cut_exprs([0.7, 0.5, 0.7, 0.0]), ["iw*0.02000", "ih*0.50000", "iw*0.70000", "ih*0.50000"].map(String::from));
        assert_eq!(fade_cmds(0.5), vec!["eq@fade contrast 0.5000", "eq@fade brightness -0.2500", "eq@fade saturation 0.5000"]);
    }

    #[test]
    fn hud_pictures() {
        // QOI as ffmpeg reads it: runs, the index, small and large differences, alpha changes
        let (w, h) = (40u32, 30u32);
        let mut px = vec![0u8; (w * h * 4) as usize];
        for (i, p) in px.chunks_exact_mut(4).enumerate() {
            let (x, y) = (i as u32 % w, i as u32 / w);
            if (6..30).contains(&x) && (4..21).contains(&y) {
                let v = (x * 7 + y * 13) as u8;
                p.copy_from_slice(&[v, v.wrapping_add(x as u8 % 3), v.wrapping_mul(3), if x % 5 == 0 { 128 } else { 255 }]);
            }
        }
        let q = qoi(w, h, &px);
        assert_eq!(qoi_size(&q), Some((w, h)));
        assert_eq!(drawn(w, h, &px), Some([6, 4, 24, 18]));
        assert_eq!(drawn(w, h, &vec![0u8; (w * h * 4) as usize]), None);
        // empty: a byte per 62 pixels; whole pieces of 4096 bytes, however much is drawn
        let b = blank_qoi(1920, 1080);
        assert!(b.len().is_multiple_of(4096) && b.len() < 1920 * 1080 / 62 + 4096, "{}", b.len());
        assert!(q.len().is_multiple_of(4096) && blank_qoi(64, 36).len() == 4096, "{}", q.len());
        if ffmpeg::ffmpeg_path().is_some() {
            let f = std::env::temp_dir().join(format!("nv-qoi-{}.qoi", std::process::id()));
            std::fs::write(&f, &q).unwrap();
            let o = ffmpeg::ffmpeg().unwrap().args(["-v", "error", "-f", "qoi_pipe", "-i"]).arg(&f).args(["-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"]).output().unwrap();
            let _ = std::fs::remove_file(&f);
            assert!(o.stdout == px, "ffmpeg reads it back ({} bytes): {}", o.stdout.len(), String::from_utf8_lossy(&o.stderr));
            let (plain, _) = qoi_with(w, h, &px, 0);
            std::fs::write(&f, &plain).unwrap();
            let o = ffmpeg::ffmpeg().unwrap().args(["-v", "error", "-f", "qoi_pipe", "-i"]).arg(&f).args(["-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"]).output().unwrap();
            let _ = std::fs::remove_file(&f);
            assert!(plain.len() < q.len() && o.stdout == px, "the shortest form too");
        }
        let png = square(64, 36, [255, 0, 0]);
        let st = HudStore::default();
        assert!(st.set(0, vec![1, 2, 3]).is_err());
        st.set(2, png.clone()).unwrap();
        assert!(!st.has(0) && st.has(2));
        let (data, g) = st.get(2);
        assert_eq!(qoi_size(&data.unwrap()), Some((64, 36)));
        // only on a canvas of its size; while on its way, also what showed before
        assert_eq!(st.part(2, (64, 36), None), Some([0, 0, 64, 36]));
        assert_eq!(st.part(2, (128, 72), None), None);
        assert_eq!(st.part(2, (64, 36), Some([30, 10, 40, 26])), Some([0, 0, 70, 36]));
        // not yet sent to ffmpeg: not settled; nothing there: nothing to wait for
        assert!(!st.settled(2) && st.settled(0));
        st.mark_written(2, g);
        std::thread::sleep(HUD_SETTLE + Duration::from_millis(20));
        assert!(st.settled(2));
        assert_eq!(st.part(2, (64, 36), Some([30, 10, 40, 26])), Some([0, 0, 64, 36]));
        // emptied
        st.set(2, Vec::new()).unwrap();
        assert!(!st.has(2) && st.settled(2) && st.get(2).1 > g && st.part(2, (64, 36), None).is_none());
        st.set(1, png).unwrap();
        st.keep(1);
        assert!(!st.has(1));
    }

    #[test]
    fn preview_alone_is_light() {
        let mut c = cfg();
        c.record = None;
        c.preview_fps = Some(15);
        let s = joined(&build_args(&c, &[], 0, Some(9), &[], Some(1), &[]));
        assert!(s.contains("framerate=15") && !s.contains("tcp://127.0.0.1:9") && !s.contains("-f tee"), "{s}");
    }

    #[test]
    fn parses_devices_and_modes() {
        let e = "[dshow @ 0] \"e2eSoft iVCam\" (video)\n[dshow @ 0]   Alternative name \"@device_pnp_x\"\nnoise\n[dshow @ 0] \"Mic (Realtek)\" (audio)\n[dshow @ 0] \"Camera (NVIDIA Broadcast)\" (video)\n";
        assert_eq!(parse_dshow_devices(e, "video"), vec!["e2eSoft iVCam", "Camera (NVIDIA Broadcast)"]);
        let m = "[dshow @ 0]   pixel_format=yuyv422  min s=640x480 fps=5 max s=640x480 fps=30\n[dshow @ 0]   pixel_format=yuyv422  min s=1920x1080 fps=5 max s=1920x1080 fps=5\n[dshow @ 0]   vcodec=mjpeg  min s=1920x1080 fps=5 max s=1920x1080 fps=30\n[dshow @ 0]   vcodec=mjpeg  min s=640x480 fps=5 max s=640x480 fps=30\n";
        assert_eq!(
            parse_cam_modes(m),
            vec![CamMode { width: 1920, height: 1080, fps: 30.0, mjpeg: true }, CamMode { width: 640, height: 480, fps: 30.0, mjpeg: false }]
        );
        assert_eq!(parse_size("  Stream #0:0: Video: wrapped_avframe, d3d11, 2560x1440 [SAR 1:1 DAR 16:9], 30 fps"), Some((2560, 1440)));
    }

    fn window(title: &str, exe: Option<&str>, cursor: bool) -> WindowSrc {
        WindowSrc { title: title.into(), exe: exe.map(Into::into), cursor, game: false, gdi: true, feed: None, test: false, missing: false }
    }

    /// The pointer drawn over a window's frame where it is over the window's inside, at the frame's scale.
    #[test]
    fn pointer_over_a_window() {
        assert_eq!(fit_in(800, 600, 800, 600), (0.0, 0.0, 1.0));
        assert_eq!(fit_in(1600, 600, 800, 600), (0.0, 150.0, 0.5));
        // a white 2×2 square pointer, its corner at (110, 205) on the screen; the window's inside at (100, 200), 8×4,
        // shown at its size in an 8×4 grey frame
        let p = cursor_shape(Some((vec![255; 2 * 2 * 4], 2, 2)), None).unwrap();
        assert_eq!(p.kind, 2);
        let p = crate::dda::Pointer { x: 104, y: 201, ..p };
        let grey = vec![128u8; 8 * 4 * 4];
        let y = |out: &[u8], i: usize, j: usize| out[j * 8 + i];
        let mut out = vec![0u8; 8 * 4 * 3 / 2];
        window_i420(&grey, 8, 4, Some([100, 200, 8, 4]), Some(&p), &mut out);
        assert_eq!(y(&out, 0, 0), 126, "grey stays");
        assert_eq!((y(&out, 4, 1), y(&out, 5, 2)), (235, 235), "white where the pointer is");
        assert_eq!((y(&out, 3, 1), y(&out, 6, 1), y(&out, 4, 3)), (126, 126, 126), "grey around it");
        // a window shown at half its size: the pointer at half its size too
        let mut out = vec![0u8; 8 * 4 * 3 / 2];
        window_i420(&grey, 8, 4, Some([100, 200, 16, 8]), Some(&crate::dda::Pointer { x: 108, y: 202, ..p.clone() }), &mut out);
        assert_eq!((y(&out, 4, 1), y(&out, 5, 1), y(&out, 4, 2)), (235, 126, 126));
        // off the window's inside: not drawn; no pointer or no window: only converted
        for (client, ptr) in [(Some([0, 0, 8, 4]), Some(&p)), (None, Some(&p)), (Some([100, 200, 8, 4]), None)] {
            let mut out = vec![0u8; 8 * 4 * 3 / 2];
            window_i420(&grey, 8, 4, client, ptr, &mut out);
            assert!(out[..32].iter().all(|&v| v == 126), "{client:?}");
        }
        // shapes: colour without alpha takes the mask (white in it: the screen shows through); monochrome: AND over XOR
        let mask = |v: [u8; 4]| v.iter().flat_map(|&b| [b, b, b, 0]).collect::<Vec<u8>>();
        let c = cursor_shape(Some((vec![0, 0, 255, 0, 0, 0, 255, 0], 2, 1)), Some((mask([0, 255, 0, 0]), 2, 1))).unwrap();
        assert_eq!((c.kind, c.shape[3], c.shape[7]), (4, 0, 0xFF));
        assert_eq!((c.blend(0, 0, [9, 9, 9]), c.blend(1, 0, [9, 9, 9])), ([255, 0, 0], [9 ^ 255, 9, 9]));
        let m = cursor_shape(None, Some((mask([0, 255, 255, 0]), 2, 2))).unwrap();
        assert_eq!((m.kind, m.width, m.height), (4, 2, 1));
        assert_eq!((m.blend(0, 0, [9, 9, 9]), m.blend(1, 0, [9, 9, 9])), ([255, 255, 255], [9, 9, 9]), "white; the screen");
        assert!(cursor_shape(None, None).is_none());
    }

    /// A window that is not a game is grabbed by Windows Graphics Capture too, unless GDI is asked for: covered or
    /// minimized, it never shows the screen where it is (GDI did), and the cursor moves with Windows' own picture.
    #[test]
    fn a_window_through_its_own_feed() {
        let s: Source = serde_json::from_str(r#"{"kind":"window","title":"Telegram","exe":"Telegram.exe"}"#).unwrap();
        let Source::Window(mut w) = s else { unreachable!() };
        assert!(w.wgc() && !w.game && w.cursor);
        let gdi: Source = serde_json::from_str(r#"{"kind":"window","title":"Telegram","gdi":true}"#).unwrap();
        assert!(matches!(&gdi, Source::Window(g) if !g.wgc()));
        let game: Source = serde_json::from_str(r#"{"kind":"window","title":"Game","game":true,"gdi":true}"#).unwrap();
        assert!(matches!(&game, Source::Window(g) if g.wgc()), "a game is always Windows Graphics Capture");
        w.feed = Some(Feed { port: 5001, width: 800, height: 600, fps: 120 });
        let mut c = cfg();
        c.sources.push(Source::Window(w));
        c.slots = vec![0, 1];
        c.place.slots = vec![at([0, 0, 2560, 1440]), at([100, 50, 800, 600])];
        assert!(!c.rgb_source(1));
        let a = joined(&build_args(&c, &[], 0, None, &[], Some(1), &[]));
        assert!(a.contains("-f rawvideo -pix_fmt yuv420p -video_size 800x600 -framerate 120 -i tcp://127.0.0.1:5001"), "{a}");
        assert!(!a.contains("gdigrab"), "{a}");
    }

    #[test]
    fn a_game_through_its_own_feed() {
        let s: Source = serde_json::from_str(r#"{"kind":"window","title":"Game","exe":"game.exe","game":true}"#).unwrap();
        assert!(matches!(&s, Source::Window(w) if w.game && w.cursor && w.feed.is_none()));
        // its size: its own, scaled down to fit the canvas, even; the canvas while it cannot be seen
        assert_eq!(game_size(Some((1280, 720)), (1920, 1080)), (1280, 720));
        assert_eq!(game_size(Some((2560, 1440)), (1920, 1080)), (1920, 1080));
        assert_eq!(game_size(Some((1001, 2001)), (1920, 1080)), (540, 1080));
        assert_eq!(game_size(None, (1920, 1080)), (1920, 1080));
        // its ffmpeg: Windows Graphics Capture of that window, nothing else
        let f = Feed { port: 5000, width: 1280, height: 720, fps: 60 };
        let a = game_args(0x1234, &f).join(" ");
        assert!(a.contains("-i gfxcapture=hwnd=4660:max_framerate=60:width=1280:height=720:resize_mode=scale_aspect:capture_cursor=0 ") && a.ends_with("-vf hwdownload,format=bgra -f rawvideo pipe:1"), "{a}");
        // the run reads it from the feed's socket, laid out like a window
        let mut c = cfg();
        let Source::Window(mut w) = s else { unreachable!() };
        w.feed = Some(f);
        c.sources.push(Source::Window(w));
        c.slots = vec![0, 1];
        c.place.slots = vec![at([0, 0, 2560, 1440]), at([0, 0, 1920, 1080])];
        let a = joined(&build_args(&c, &[], 0, None, &[], Some(1), &[]));
        assert!(a.contains("-use_wallclock_as_timestamps 1 -f rawvideo -pix_fmt yuv420p -video_size 1280x720 -framerate 60 -i tcp://127.0.0.1:5000"), "{a}");
        assert!(!a.contains("gdigrab") && !a.contains("gfxcapture"), "{a}");
    }

    /// A real window through `feed_game` (run by hand with ffmpeg 8.1 or later: `cargo test game_feed -- --ignored`).
    #[test]
    #[ignore]
    fn game_feed_of_a_real_window() {
        let open = open_windows();
        let (info, _) = open.iter().find(|(w, _)| !w.minimized).expect("a window");
        let win = WindowSrc { title: info.title.clone(), exe: Some(info.exe.clone()), cursor: false, game: true, gdi: false, feed: None, test: false, missing: false };
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let f = Feed { port: l.local_addr().unwrap().port(), width: 640, height: 360, fps: 30 };
        let stop = Arc::new(AtomicBool::new(false));
        let (f2, s2) = (f.clone(), stop.clone());
        let t = std::thread::spawn(move || feed_game(l, ffmpeg::ffmpeg_path().unwrap(), win, f2, s2));
        let mut s = TcpStream::connect(("127.0.0.1", f.port)).unwrap();
        let mut buf = vec![0u8; 640 * 360 * 3 / 2];
        let t0 = Instant::now();
        let mut n = 0;
        let mut lit = false;
        while t0.elapsed() < Duration::from_secs(4) {
            s.read_exact(&mut buf).unwrap();
            n += 1;
            lit |= buf[..640 * 360].iter().any(|&y| y > 40);
        }
        stop.store(true, Ordering::Relaxed);
        drop(s);
        t.join().unwrap();
        eprintln!("{} frames in 4 s, the window shows: {lit}", n);
        assert!(n >= 100 && n <= 130 && lit, "{n} {lit}");
    }

    #[test]
    fn a_display_through_its_own_feed() {
        let scr = |region: Option<[i32; 4]>, cursor: bool| Source::Screen(ScreenSrc { index: 1, width: 1920, height: 1080, region, cursor, gdi: false, test: false, feed: None });
        let mut c = cfg();
        c.sources = vec![scr(Some([100, 50, 641, 360]), false), scr(Some([700, 400, 200, 100]), true)];
        // what its ffmpeg grabs: the rectangle around the regions; all of it when one shows all of it
        assert_eq!(c.relay_rect(&[0, 1]), (Some([100, 50, 800, 450]), 800, 450));
        assert_eq!(c.relay_rect(&[0]), (Some([100, 50, 640, 360]), 640, 360));
        c.sources.push(scr(None, false));
        assert_eq!(c.relay_rect(&[0, 2]), (None, 1920, 1080));
        // that ffmpeg: Desktop Duplication of that part, scaled to the feed's size (the display's may change)
        let f = Feed { port: 5001, width: 800, height: 450, fps: 30 };
        let a = display_args(1, Some([100, 50, 800, 450]), &f, true).join(" ");
        assert!(a.contains("-i ddagrab=output_idx=1:framerate=30:draw_mouse=1:video_size=800x450:offset_x=100:offset_y=50 -vf hwdownload,format=bgra,scale=800:450:out_color_matrix=bt709:out_range=tv,format=yuv420p -f rawvideo pipe:1"), "{a}");
        assert!(!display_args(0, None, &f, false).join(" ").contains("offset_x"));
        // the run reads the feed (no grab of its own), each source cut from the rectangle
        c.sources.pop();
        c.slots = vec![0, 1];
        c.place.slots = vec![at([0, 0, 640, 360]), at([0, 0, 200, 100])];
        if let Source::Screen(s) = &mut c.sources[0] {
            s.feed = Some(f);
        }
        let a = build_args(&c, &[], 0, None, &[], Some(1), &[]);
        let s = joined(&a);
        assert!(!s.contains("ddagrab") && s.contains("-video_size 800x450 -framerate 30 -i tcp://127.0.0.1:5001"), "{s}");
        let g = graph(&a);
        assert!(!g.contains("hwdownload"), "{g}");
        assert!(g.contains("crop=w=640:h=360:x=0:y=0[s0_0]") && g.contains("crop=w=200:h=100:x=600:y=350[s1_0]"), "{g}");
    }

    /// A real display through `relay`, its ffmpeg ending every second as when the display is taken from it (run by
    /// hand: `cargo test display_feed -- --ignored`): the frames keep coming, and so does the picture.
    #[test]
    #[ignore]
    fn display_feed_survives_its_ffmpeg_ending() {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let f = Feed { port: l.local_addr().unwrap().port(), width: 640, height: 360, fps: 30 };
        let stop = Arc::new(AtomicBool::new(false));
        let starts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (f2, s2, n2) = (f.clone(), stop.clone(), starts.clone());
        let mut a = display_args(0, None, &f, false);
        let at = a.len() - 3;
        a.splice(at..at, ["-t".to_string(), "1".to_string()]);
        let t = std::thread::spawn(move || {
            relay(l, ffmpeg::ffmpeg_path().unwrap(), f2, s2, None, move || {
                n2.fetch_add(1, Ordering::Relaxed);
                Some(a.clone())
            })
        });
        let mut s = TcpStream::connect(("127.0.0.1", f.port)).unwrap();
        let mut buf = vec![0u8; 640 * 360 * 3 / 2];
        let t0 = Instant::now();
        let (mut n, mut lit_late) = (0, false);
        while t0.elapsed() < Duration::from_secs(5) {
            s.read_exact(&mut buf).unwrap();
            n += 1;
            if t0.elapsed() > Duration::from_secs(3) {
                lit_late |= buf[..640 * 360].iter().any(|&y| y > 40);
            }
        }
        stop.store(true, Ordering::Relaxed);
        drop(s);
        t.join().unwrap();
        let starts = starts.load(Ordering::Relaxed);
        eprintln!("{n} frames in 5 s, its ffmpeg started {starts} times, the display shows late on: {lit_late}");
        assert!((140..=160).contains(&n) && starts >= 3 && lit_late, "{n} {starts} {lit_late}");
    }

    /// The preview of a real display as a run makes it (its own ffmpeg through `relay`, the run's graph with the HUD
    /// pictures), each display frame marked with its number in a corner: how often the preview shows a frame twice (a
    /// stutter: the next one is skipped). By hand: `cargo test preview_smoothness -- --ignored --nocapture`
    /// (NV_SECS, NV_W, NV_H change the length and the display's size; NV_HUD=0 leaves the HUD pictures out; NV_LIVE and
    /// NV_FPS record too, see below).
    #[test]
    #[ignore]
    #[cfg(windows)]
    fn preview_smoothness_of_a_real_display() {
        let var = |k: &str, d: u32| std::env::var(k).ok().and_then(|v| v.parse().ok()).unwrap_or(d);
        let (secs, w, h) = (var("NV_SECS", 12), var("NV_W", 2560), var("NV_H", 1440));
        // NV_LIVE=<file.mkv>: recorded at NV_FPS (libx264) and the recording checked as well
        let live = std::env::var("NV_LIVE").ok();
        let rate = if live.is_some() { var("NV_FPS", 30) } else { var("NV_PREVIEW_FPS", 60) };
        let bin = ffmpeg::ffmpeg_path().unwrap();
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let f = Feed { port: l.local_addr().unwrap().port(), width: w, height: h, fps: rate };
        let mut a = display_args(0, None, &f, true);
        let vf = a.iter().position(|x| x == "-vf").unwrap() + 1;
        let tag = "split[sa][sb];[sb]crop=32:32:0:0,geq=r='mod(N*37\\,256)':g='mod(N*91\\,256)':b='mod(N*53\\,256)':a=255[tag];[sa][tag]overlay=0:0:format=rgb,";
        a[vf] = a[vf].replace("format=bgra,", &format!("format=bgra,{tag}"));
        let stop = Arc::new(AtomicBool::new(false));
        let (f2, s2, b2) = (f.clone(), stop.clone(), bin.clone());
        let relay_t = std::thread::spawn(move || relay(l, b2, f2, s2, None, move || Some(a.clone())));
        let mut c = cfg();
        c.record = live.clone();
        c.fps = rate;
        c.encoder = "libx264".into();
        c.preset = "ultrafast".into();
        c.audio = false;
        c.hud = var("NV_HUD", 1) == 1;
        c.width = w;
        c.height = h;
        c.place.slots = vec![at([0, 0, w as i32, h as i32])];
        c.sources = vec![Source::Screen(ScreenSrc { index: 0, width: w, height: h, region: None, cursor: true, gdi: false, test: false, feed: Some(f) })];
        let store = Arc::new(HudStore::default());
        let blank = Arc::new(blank_qoi(w, h));
        let mut hud_ports = Vec::new();
        let mut huds = Vec::new();
        for i in 0..c.huds() {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            hud_ports.push(l.local_addr().unwrap().port());
            let (st, bl, sp) = (store.clone(), blank.clone(), stop.clone());
            huds.push(std::thread::spawn(move || feed_hud(l, st, i, (w, h), bl, sp)));
        }
        let args = build_args(&c, &[], now_us(), None, &hud_ports, None, &[]);
        let mut child = ffmpeg::command(&bin).args(&args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().unwrap();
        let mut out = child.stdout.take().unwrap();
        let t0 = Instant::now();
        let (mut buf, mut chunk, mut hashes) = (Vec::new(), vec![0u8; 1 << 16], Vec::new());
        while t0.elapsed() < Duration::from_secs(secs as u64) {
            let n = out.read(&mut chunk).unwrap();
            assert!(n > 0, "the run ended");
            buf.extend_from_slice(&chunk[..n]);
            while let Some(e) = buf.windows(2).position(|x| x == [0xFF, 0xD9]) {
                use std::hash::{Hash, Hasher};
                let mut hs = std::collections::hash_map::DefaultHasher::new();
                buf[..e + 2].hash(&mut hs);
                hashes.push((t0.elapsed(), hs.finish()));
                buf.drain(..e + 2);
            }
        }
        let cpu = {
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::Foundation::FILETIME;
            let z = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
            let (mut c0, mut e0, mut k, mut u) = (z, z, z, z);
            unsafe { windows_sys::Win32::System::Threading::GetProcessTimes(child.as_raw_handle() as _, &mut c0, &mut e0, &mut k, &mut u) };
            let s = |t: FILETIME| ((t.dwHighDateTime as u64) << 32 | t.dwLowDateTime as u64) as f64 / 1e7;
            s(k) + s(u)
        };
        if live.is_some() {
            let _ = child.stdin.take().unwrap().write_all(b"q");
            std::thread::spawn(move || std::io::copy(&mut out, &mut std::io::sink()));
        } else {
            let _ = child.kill();
        }
        let _ = child.wait();
        stop.store(true, Ordering::Relaxed);
        relay_t.join().unwrap();
        if let Some(p) = &live {
            // the recording: its frames (the marked corner), from 2 s on
            let o = ffmpeg::ffmpeg().unwrap().args(["-v", "error", "-i", p, "-vf", "crop=32:32:0:0", "-f", "framemd5", "-"]).output().unwrap();
            let hs: Vec<String> = String::from_utf8_lossy(&o.stdout).lines().filter(|l| !l.starts_with('#')).filter_map(|l| l.split(',').nth(5).map(|s| s.trim().to_string())).collect();
            let skip = (rate * 2) as usize;
            let rec_twice = hs.windows(2).skip(skip).filter(|p| p[0] == p[1]).count();
            eprintln!("recording at {rate} fps: {} frames, after the first 2 s {rec_twice} the same as the one before", hs.len());
        }
        for t in huds {
            t.join().unwrap();
        }
        let late: Vec<_> = hashes.iter().filter(|(t, _)| *t > Duration::from_secs(2)).collect();
        let twice = late.windows(2).filter(|p| p[0].1 == p[1].1).count();
        // how evenly they come: pictures less than 30 ms after the one before (in a bunch), more than 100 ms after
        let gaps: Vec<u128> = late.windows(2).map(|p| (p[1].0 - p[0].0).as_millis()).collect();
        let (bunched, held) = (gaps.iter().filter(|&&g| g < 30).count(), gaps.iter().filter(|&&g| g > 100).count());
        eprintln!(
            "preview: {} pictures, after the first 2 s {} with {twice} shown twice, {bunched} coming <30 ms and {held} >100 ms after the one before; the run's ffmpeg used {cpu:.2} s of CPU",
            hashes.len(),
            late.len()
        );
    }

    #[test]
    fn window_source_args() {
        // as the panel sends it
        let s: Source = serde_json::from_str(r#"{"kind":"window","title":"Notes — a [b]: c","exe":"notes.exe","cursor":false,"gdi":true}"#).unwrap();
        assert!(matches!(&s, Source::Window(w) if w.title == "Notes — a [b]: c" && w.exe.as_deref() == Some("notes.exe") && !w.cursor && !w.missing && !w.wgc()));
        // a display under a window: the window is input 1, grabbed by its title, laid out like a display (no camera cut)
        let mut c = cfg();
        c.sources.push(s);
        c.slots = vec![0, 1];
        c.place.slots = vec![at([0, 0, 2560, 1440]), at([100, 50, 1280, 721])];
        assert!(!c.is_camera(1) && !c.fast_path() && c.inputs() == vec![vec![0], vec![1]]);
        let a = build_args(&c, &[], 0, None, &[], Some(1), &[]);
        let i = a.iter().position(|x| x == "gdigrab").unwrap();
        assert_eq!(a[i - 1..i + 7], ["-f", "gdigrab", "-framerate", "60", "-draw_mouse", "0", "-i", "title=Notes — a [b]: c"]);
        let g = graph(&a);
        assert!(g.contains("[1:v]settb=AVTB") && g.contains(",setsar=1[s1_0]") && !g.contains("[1:v]hwdownload"), "{g}");
        assert!(g.contains("[s1_0]crop@x1=w=iw*1.00000:h=ih*1.00000:x=iw*0.00000:y=ih*0.00000,scale@r1=w=1280:h=720:eval=frame:out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=colorspace=unknown:range=unknown,setsar=1[v1]") && g.contains("overlay@r1=x=100:y=50:enable=1:eof_action=pass"), "{g}");
        assert!(!g.contains("hflip@m1") && !g.contains("overlay@c1"), "{g}");
        // the cursor drawn in; a window alone is not the fast path
        let Source::Window(w) = &mut c.sources[1] else { unreachable!() };
        w.cursor = true;
        assert!(joined(&build_args(&c, &[], 0, None, &[], Some(1), &[])).contains("-draw_mouse 1 -i title=Notes"));
        // not open when the run starts: one tiny frame that ends at once instead (gdigrab would stop the whole run)
        let Source::Window(w) = &mut c.sources[1] else { unreachable!() };
        w.missing = true;
        let s = joined(&build_args(&c, &[], 0, None, &[], Some(1), &[]));
        assert!(!s.contains("gdigrab") && s.contains("-f lavfi -i color=c=black:s=16x16:r=1000:d=0.001"), "{s}");
        // a source no slot shows is not an input: the window is input 0
        c.slots = vec![1];
        assert_eq!(c.inputs(), vec![vec![1]]);
    }

    #[test]
    fn finds_windows_and_what_was_lost() {
        let open = [
            WindowInfo { title: "Report.docx - Word".into(), exe: "WINWORD.EXE".into(), width: 1600, height: 900, minimized: false },
            WindowInfo { title: "Game".into(), exe: "game.exe".into(), width: 0, height: 0, minimized: true },
            WindowInfo { title: "Inbox - Mail".into(), exe: "mail.exe".into(), width: 800, height: 600, minimized: false },
        ];
        assert_eq!(find_window(&window("Inbox - Mail", None, true), &open).as_deref(), Some("Inbox - Mail"));
        // the title changed (another document): the program's window
        assert_eq!(find_window(&window("Draft.docx - Word", Some("winword.exe"), true), &open).as_deref(), Some("Report.docx - Word"));
        assert_eq!(find_window(&window("Draft.docx - Word", None, true), &open), None);
        // minimized: cannot be grabbed
        assert_eq!(find_window(&window("Game", Some("game.exe"), true), &open), None);
        assert_eq!(find_window(&window("Gone", Some("gone.exe"), true), &open), None);
        // ffmpeg's input 1 ended: the source it grabs (inputs 3… are the sound and the pictures)
        let mut st = Stats::default();
        for l in ["[gdigrab @ 000001f2] Failed to capture image (error 8)", "[in#1/gdigrab @ 000001f3] Error during demuxing: I/O error", "[in#4/qoi_pipe @ 0] Error during demuxing: I/O error"] {
            parse_progress(l, &mut st);
        }
        assert_eq!(st.lost_inputs, vec![1, 4]);
        assert_eq!(lost_sources(&[], &st.lost_inputs, &[vec![0], vec![2], vec![3]]), vec![2]);
        assert_eq!(lost_sources(&[3], &[2, 1], &[vec![0], vec![2], vec![3]]), vec![3, 2]);
        assert_eq!(st.messages.len(), 3, "still shown as messages");
        // the run's windows, as the picker lists them: each with a title and a size (or minimized)
        for w in list_windows() {
            assert!(!w.title.trim().is_empty() && (w.minimized || (w.width >= 2 && w.height >= 2)), "{w:?}");
        }
    }

    #[test]
    fn progress_and_failures() {
        let mut st = Stats::default();
        for l in [
            "frame=120", "fps=59.9", "drop_frames=2", "bitrate=6001.5kbits/s", "out_time_us=2000000", "[tee @ 0] Slave muxer #1 failed: I/O error, continuing with 1/2 slaves.",
            "[in_4_0 @ 0] filter context - w: 16 h: 16 fmt: 26, incoming frame - w: 320 h: 240 fmt: 26", "progress=end",
        ] {
            parse_progress(l, &mut st);
        }
        assert_eq!((st.frame, st.drops, st.out_us, st.ended), (120, 2, 2_000_000, true));
        assert!((st.fps - 59.9).abs() < 1e-9 && (st.kbps - 6001.5).abs() < 1e-9);
        assert_eq!(st.failed, vec![1]);
        assert_eq!(st.messages.len(), 1);
    }

    #[test]
    fn keys_are_stored_encrypted() {
        let dir = std::env::temp_dir().join(format!("nv-keys-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let k = Keys::new(&dir);
        k.set("twitch", " live_123_abc ").unwrap();
        assert_eq!(k.get("twitch").as_deref(), Some("live_123_abc"));
        let raw = std::fs::read_to_string(dir.join("keys.json")).unwrap();
        assert!(!raw.contains("live_123"), "{raw}");
        k.set("twitch", "").unwrap();
        assert_eq!(k.get("twitch"), None);
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(stream_url("rtmp://live.twitch.tv/app/", "/k1"), "rtmp://live.twitch.tv/app/k1");
    }

    /// A solid square in the top left corner of a transparent `w`×`h` picture.
    fn square(w: u32, h: u32, rgb: [u8; 3]) -> Vec<u8> {
        let mut px = vec![0u8; (w * h * 4) as usize];
        for y in 0..64.min(h) {
            for x in 0..64.min(w) {
                let i = ((y * w + x) * 4) as usize;
                px[i..i + 4].copy_from_slice(&[rgb[0], rgb[1], rgb[2], 255]);
            }
        }
        let mut out = Vec::new();
        {
            let mut e = png::Encoder::new(&mut out, w, h);
            e.set_color(png::ColorType::Rgba);
            e.write_header().unwrap().write_image_data(&px).unwrap();
        }
        out
    }

    /// The colour of a 16×16 patch at (`x`, `y`) in every frame of `file`.
    fn patch(file: &Path, x: u32, y: u32) -> Vec<[u8; 3]> {
        let o = ffmpeg::ffmpeg().unwrap().arg("-i").arg(file).args(["-vf", &format!("crop=16:16:{x}:{y},scale=1:1"), "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"]).output().unwrap();
        o.stdout.chunks_exact(3).map(|c| [c[0], c[1], c[2]]).collect()
    }

    /// When each frame of `file` shows (its first video stream).
    fn frame_times(file: &Path) -> Vec<f64> {
        let o = ffmpeg::ffprobe().unwrap().args(["-v", "error", "-select_streams", "v:0", "-show_entries", "frame=pts_time", "-of", "csv=p=0"]).arg(file).output().unwrap().stdout;
        String::from_utf8_lossy(&o).lines().filter_map(|l| l.trim().trim_end_matches(',').parse().ok()).collect()
    }

    fn test_cfg(rec: &Path, w: u32, h: u32) -> CaptureConfig {
        let mut c = cfg();
        c.sources = vec![screen(w, h, true)];
        c.place.slots = vec![at([0, 0, w as i32, h as i32])];
        c.width = w;
        c.height = h;
        c.fps = 30;
        c.encoder = "libx264".into();
        c.quality = 18;
        c.audio = false;
        c.hud = true;
        c.background = "#0000ff".into();
        c.record = Some(rec.to_string_lossy().to_string());
        c
    }

    /// A HUD picture changed while recording shows up in the file within a fraction of a second, and the picture
    /// keeps its frame rate. Needs ffmpeg.
    #[test]
    fn hud_changes_while_recording() {
        if ffmpeg::ffmpeg_path().is_none() {
            eprintln!("no ffmpeg: skipped");
            return;
        }
        let dir = std::env::temp_dir().join(format!("nv-hud-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let rec = dir.join("hud.mkv");
        let (w, h) = (320u32, 240u32);
        let store = Arc::new(HudStore::default());
        // set 0, over the screen (picture 1)
        store.set(1, square(w, h, [255, 0, 0])).unwrap();
        let sess = Session::start(test_cfg(&rec, w, h), vec![], None, Some(store.clone())).unwrap();
        let t0 = sess.t0;
        std::thread::sleep(Duration::from_millis(2000));
        let switched = now_us();
        store.set(1, square(w, h, [0, 255, 0])).unwrap();
        std::thread::sleep(Duration::from_millis(1500));
        let st = sess.stop(Duration::from_secs(10));
        assert!(st.frame >= 80, "frame rate kept: {st:?}");
        let px = patch(&rec, 24, 24);
        let red = |p: &[u8; 3]| p[0] > 180 && p[1] < 80 && p[2] < 80;
        let green = |p: &[u8; 3]| p[1] > 180 && p[0] < 80 && p[2] < 80;
        let first_red = px.iter().position(red).expect("the red square is in the file");
        let first_green = px.iter().position(green).expect("the green square is in the file");
        assert!(first_red < first_green && px[first_green..].iter().all(green), "red then green only: {:?}", px.iter().map(|p| if red(p) { 'r' } else if green(p) { 'g' } else { '.' }).collect::<String>());
        let shown = frame_times(&rec)[first_green];
        let made = (switched - t0) as f64 / 1e6;
        assert!(shown >= made - 0.05 && shown < made + 0.5, "the change was made at {made:.3} s and shows at {shown:.3} s (frame {first_green} of {}, red from {first_red})", px.len());
        assert!((first_red as f64) / 30.0 < 1.0, "red from frame {first_red}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// While recording: the screen moved and made smaller (the background shows where it was), then a scene change
    /// with a fade through black to a scene with a HUD picture. Needs ffmpeg.
    #[test]
    fn scene_changes_while_recording() {
        if ffmpeg::ffmpeg_path().is_none() {
            eprintln!("no ffmpeg: skipped");
            return;
        }
        let dir = std::env::temp_dir().join(format!("nv-scene-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let rec = dir.join("scene.mkv");
        let (w, h) = (320u32, 240u32);
        let store = Arc::new(HudStore::default());
        let sess = Session::start(test_cfg(&rec, w, h), vec![], None, Some(store.clone())).unwrap();
        assert!(sess.live_edit());
        let t0 = sess.t0;
        std::thread::sleep(Duration::from_millis(1800));
        let moved = now_us();
        sess.place(Place { slots: vec![at([160, 120, 160, 120])], set: 0 });
        std::thread::sleep(Duration::from_millis(1200));
        // the next scene's picture (set 1, over the screen), then the change
        store.set(3, square(w, h, [0, 255, 0])).unwrap();
        let asked = now_us();
        sess.switch(Place { slots: vec![at([160, 120, 160, 120])], set: 1 }, Transition { kind: "fade".into(), ms: 400 });
        std::thread::sleep(Duration::from_millis(100));
        assert!(sess.switching());
        let until = Instant::now() + Duration::from_secs(4);
        while sess.switching() && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(!sess.switching(), "the change finished");
        std::thread::sleep(Duration::from_millis(800));
        let st = sess.stop(Duration::from_secs(10));
        assert!(st.frame >= 100, "frame rate kept: {st:?}");
        assert!(!st.messages.iter().any(|m| m.starts_with("zmq:")), "every command taken: {:?}", st.messages);
        let times = frame_times(&rec);
        let time = |n: usize| times[n];
        // the top left: the screen at first, then the blue background (it moved away), black for the fade, then the
        // green square
        let tl = patch(&rec, 24, 24);
        let blue = |p: &[u8; 3]| p[2] > 180 && p[0] < 60 && p[1] < 60;
        let green = |p: &[u8; 3]| p[1] > 180 && p[0] < 80 && p[2] < 80;
        let black = |p: &[u8; 3]| p[0] < 30 && p[1] < 30 && p[2] < 30;
        let code = tl.iter().map(|p| if blue(p) { 'b' } else if green(p) { 'g' } else if black(p) { 'k' } else { '.' }).collect::<String>();
        // (the background may show for a frame or two before the screen's first picture)
        let screen = tl.iter().position(|p| !blue(p)).unwrap_or_else(|| panic!("the screen: {code}"));
        let first_blue = screen + tl[screen..].iter().position(blue).unwrap_or_else(|| panic!("the screen moved away: {code}"));
        // (a command lands on the frames still in the graph, which waits for the HUD pictures: up to 1/HUD_FPS old)
        let made = (moved - t0) as f64 / 1e6;
        assert!(time(first_blue) >= made - 0.3 && time(first_blue) < made + 0.3, "moved at {made:.3} s, shows at {:.3} s: {code} {:?}", time(first_blue), st.messages);
        assert!(screen < 10 && tl[screen..first_blue].iter().all(|p| !blue(p)), "the screen before: {code}");
        let first_black = tl.iter().position(black).unwrap_or_else(|| panic!("the fade: {code}"));
        let first_green = tl.iter().position(green).unwrap_or_else(|| panic!("the new scene: {code} {:?}", st.messages));
        let asked = (asked - t0) as f64 / 1e6;
        assert!(first_blue < first_black && first_black < first_green && tl[first_green..].iter().all(green), "blue, black, green: {code}");
        assert!(time(first_black) >= asked - 0.3 && time(first_green) < asked + 1.5, "asked at {asked:.3} s: black at {:.3}, green at {:.3}: {code}", time(first_black), time(first_green));
        // the screen's new place (bottom right) shows it all along after the move
        let br = patch(&rec, 232, 172);
        assert!(!blue(&br[br.len() - 1]), "the screen in the bottom right");
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn avatar(w: u32, h: u32) -> Source {
        Source::Avatar(AvatarSrc { width: w, height: h, fps: 60, feed: None })
    }

    /// The avatar goes in as RGBA and keeps its transparency up to the overlay.
    #[test]
    fn avatar_args_keep_alpha() {
        let mut c = cfg();
        c.sources = vec![screen(2560, 1440, false), avatar(720, 960)];
        c.slots = vec![0, 1];
        c.place.slots = vec![at([0, 0, 2560, 1440]), at([1800, 400, 720, 960])];
        let a = build_args(&c, &[], 0, None, &[], None, &[]);
        let all = a.join(" ");
        assert!(all.contains("color=c=black@0.0:s=720x960"), "a transparent stand-in without a feed: {all}");
        let fc = &a[a.iter().position(|x| x == "-filter_complex").unwrap() + 1];
        assert!(fc.contains("scale@r1=w=720:h=960:eval=frame:out_color_matrix=bt709:out_range=tv,format=yuva420p,setparams=colorspace=unknown:range=unknown,"), "{fc}");
        assert!(fc.contains("scale@r0=w=2560:h=1440:eval=frame,format=yuv420p,"), "{fc}");
        // with a feed: raw RGBA from its socket
        let mut c2 = c.clone();
        if let Source::Avatar(av) = &mut c2.sources[1] {
            av.feed = Some(Feed { port: 5555, width: 720, height: 960, fps: 30 });
        }
        let a2 = build_args(&c2, &[], 0, None, &[], None, &[]).join(" ");
        assert!(a2.contains("-pix_fmt rgba -video_size 720x960 -framerate 30 -i tcp://127.0.0.1:5555"), "{a2}");
        // its own rate, the run's at most
        if let Source::Avatar(av) = &mut c2.sources[1] {
            av.fps = 24;
            assert_eq!(av.rate(60), 24);
            av.fps = 120;
            assert_eq!(av.rate(60), 60);
            assert_eq!(av.rate(144), 120);
            av.fps = 0;
            assert_eq!(av.rate(30), 1);
        }
        let old: AvatarSrc = serde_json::from_str(r#"{"width":720,"height":960}"#).unwrap();
        assert_eq!(old.fps, 60, "saved before it had one");
    }

    /// The avatar's frame is one for the whole program: its tests take turns (one clearing it under another was flaky).
    static AVATAR_TESTS: Mutex<()> = Mutex::new(());

    /// Each frame the webview gives reaches the run as it comes, whatever the two clocks do (it used to be sent on a
    /// 30-a-second clock of its own: frames twice and others never).
    #[test]
    fn avatar_frames_come_as_drawn() {
        let _one = AVATAR_TESTS.lock().unwrap_or_else(|e| e.into_inner());
        clear_avatar_frame();
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let f = Feed { port: l.local_addr().unwrap().port(), width: 4, height: 2, fps: 60 };
        let stop = Arc::new(AtomicBool::new(false));
        let (f2, s2) = (f.clone(), stop.clone());
        let t = std::thread::spawn(move || feed_avatar(l, f2, s2));
        let mut s = TcpStream::connect(("127.0.0.1", f.port)).unwrap();
        let mut buf = vec![0u8; 4 * 2 * 4];
        s.read_exact(&mut buf).unwrap();
        assert!(buf.iter().all(|&b| b == 0), "transparent before the first");
        // the "webview" draws 60 a second; the run reads them: each value is to come through
        let drawer = std::thread::spawn(|| {
            for v in 1..=30u8 {
                set_avatar_frame(4, 2, vec![v; 32]).unwrap();
                std::thread::sleep(Duration::from_micros(16_667));
            }
        });
        let mut got = std::collections::BTreeSet::new();
        let until = Instant::now() + Duration::from_secs(3);
        while got.len() < 30 && Instant::now() < until {
            s.read_exact(&mut buf).unwrap();
            got.insert(buf[0]);
        }
        drawer.join().unwrap();
        stop.store(true, Ordering::Relaxed);
        drop(s);
        t.join().unwrap();
        clear_avatar_frame();
        got.remove(&0);
        assert!(got.len() >= 27, "nearly every frame drawn reaches the run: {} of 30 ({got:?})", got.len());
    }

    /// The avatar's frames a second, as the Record tab's status line shows them.
    #[test]
    fn avatar_rate_counts_frames() {
        let _one = AVATAR_TESTS.lock().unwrap_or_else(|e| e.into_inner());
        *AVATAR_RATE.lock().unwrap() = None;
        assert_eq!(avatar_rate(), 0.0);
        // about 50 a second for 1.2 s
        for _ in 0..60 {
            set_avatar_frame(2, 1, vec![0; 8]).unwrap();
            std::thread::sleep(Duration::from_millis(20));
        }
        let r = avatar_rate();
        clear_avatar_frame();
        assert!((30.0..=60.0).contains(&r), "about 50 a second: {r}");
    }

    /// The avatar's frames: kept at their size, fitted in the middle at another, transparent before the first.
    #[test]
    fn avatar_frames_fit() {
        let _one = AVATAR_TESTS.lock().unwrap_or_else(|e| e.into_inner());
        clear_avatar_frame();
        let mut out = Vec::new();
        let mut seen = u64::MAX;
        assert!(avatar_into(&mut out, 4, 4, &mut seen));
        assert_eq!(out, vec![0u8; 64]);
        assert!(set_avatar_frame(4, 2, vec![1; 3]).is_err(), "the bytes must match the size");
        // a 4×2 frame, red, into 4×4: rows 1 and 2 red, 0 and 3 transparent
        set_avatar_frame(4, 2, [255u8, 0, 0, 255].repeat(8)).unwrap();
        assert!(avatar_into(&mut out, 4, 4, &mut seen));
        let px = |out: &[u8], x: usize, y: usize| out[(y * 4 + x) * 4..(y * 4 + x) * 4 + 4].to_vec();
        assert_eq!(px(&out, 0, 0), vec![0, 0, 0, 0]);
        assert_eq!(px(&out, 2, 1), vec![255, 0, 0, 255]);
        assert_eq!(px(&out, 3, 2), vec![255, 0, 0, 255]);
        assert_eq!(px(&out, 1, 3), vec![0, 0, 0, 0]);
        assert!(!avatar_into(&mut out, 4, 4, &mut seen), "nothing new");
        set_avatar_frame(4, 4, [0u8, 255, 0, 128].repeat(16)).unwrap();
        assert!(avatar_into(&mut out, 4, 4, &mut seen));
        assert_eq!(px(&out, 0, 0), vec![0, 255, 0, 128]);
        clear_avatar_frame();
    }

    /// An avatar source in a recording: where its frame is opaque it covers the canvas, where it is transparent the
    /// canvas shows through. Needs ffmpeg.
    #[test]
    fn avatar_shows_in_recording() {
        let _one = AVATAR_TESTS.lock().unwrap_or_else(|e| e.into_inner());
        if ffmpeg::ffmpeg_path().is_none() {
            eprintln!("no ffmpeg: skipped");
            return;
        }
        let dir = std::env::temp_dir().join(format!("nv-avatar-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let rec = dir.join("avatar.mkv");
        let (w, h) = (320u32, 240u32);
        let mut c = test_cfg(&rec, w, h);
        c.hud = false;
        c.sources = vec![avatar(160, 240)];
        c.slots = vec![0];
        c.place.slots = vec![at([160, 0, 160, 240])];
        // its left half red, its right half transparent
        let mut px = Vec::with_capacity(160 * 240 * 4);
        for _ in 0..240 {
            for x in 0..160 {
                px.extend_from_slice(if x < 80 { &[255, 0, 0, 255] } else { &[0, 255, 0, 0] });
            }
        }
        set_avatar_frame(160, 240, px).unwrap();
        let sess = Session::start(c, vec![], None, None).unwrap();
        std::thread::sleep(Duration::from_millis(2500));
        let st = sess.stop(Duration::from_secs(10));
        clear_avatar_frame();
        assert!(st.frame >= 30, "frames recorded: {st:?}");
        // drawn here, on the processor (the scene allows it), not by ffmpeg
        assert!(st.own_canvas && !st.gpu, "{st:?}");
        let red = |p: &[u8; 3]| p[0] > 180 && p[1] < 70 && p[2] < 70;
        let blue = |p: &[u8; 3]| p[2] > 180 && p[0] < 60 && p[1] < 70;
        let opaque = patch(&rec, 184, 100);
        let clear = patch(&rec, 280, 100);
        let left = patch(&rec, 24, 100);
        let n = opaque.len();
        assert!(n > 20, "frames: {n}");
        let code = |v: &[[u8; 3]]| v.iter().map(|p| if red(p) { 'r' } else if blue(p) { 'b' } else { '.' }).collect::<String>();
        assert!(opaque[n / 2..].iter().all(red), "the avatar's opaque half: {} {:?}", code(&opaque), opaque.iter().find(|p| !red(p)));
        assert!(clear[n / 2..].iter().all(blue), "the canvas through its transparent half: {}", code(&clear));
        assert!(left.iter().all(blue), "the canvas beside it");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The whole chain with stand-ins for the screen and camera: a test pattern, a tone through the mixer, recorded to
    /// a file and streamed to a local RTMP server (ffmpeg listening) at once. Needs ffmpeg.
    #[test]
    fn records_and_streams_with_sound_in_step() {
        use crate::capaudio::{AudioEngine, AudioSrc};
        let _ = AudioSrc::default();
        if ffmpeg::ffmpeg_path().is_none() {
            eprintln!("no ffmpeg: skipped");
            return;
        }
        let dir = std::env::temp_dir().join(format!("nv-cap-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let rec = dir.join("rec.mkv");
        let got = dir.join("server.flv");
        // the "server": an ffmpeg that listens for RTMP and saves what it receives
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let server = ffmpeg::ffmpeg()
            .unwrap()
            .args(["-y", "-listen", "1", "-i"])
            .arg(format!("rtmp://127.0.0.1:{port}/live/key"))
            .args(["-c", "copy"])
            .arg(&got)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        std::thread::sleep(Duration::from_millis(600));
        // a tone that starts and stops: its start must land with the picture's time it was made at
        let src = Arc::new(crate::capaudio::Source::new_for_test(48000));
        let eng = AudioEngine::with_sources(Some(src.clone()), None);
        let mut c = test_cfg(&rec, 320, 240);
        c.hud = false;
        c.audio = true;
        c.streams = vec![Dest { id: "local".into(), server: format!("rtmp://127.0.0.1:{port}/live") }];
        let urls = vec![stream_url(&c.streams[0].server, "key")];
        let feeding = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let (fd, s2) = (feeding.clone(), src.clone());
        let fed_from = now_us();
        let feeder = std::thread::spawn(move || {
            let t = Instant::now();
            let mut fed = 0u64;
            while fd.load(std::sync::atomic::Ordering::Relaxed) {
                let due = (t.elapsed().as_secs_f64() * 48000.0) as u64;
                let n = (due - fed) as usize;
                let el = t.elapsed().as_secs_f64();
                // loud between 1.5 s and 2.0 s after the feeding began
                let v = if (1.5..2.0).contains(&el) { 0.5 } else { 0.0 };
                s2.push(&vec![v; n], 1);
                fed += n as u64;
                std::thread::sleep(Duration::from_millis(5));
            }
        });
        std::thread::sleep(Duration::from_millis(200));
        let eng = Mutex::new(Some(eng));
        let sess = Session::start(c, urls, Some(&eng), None).unwrap();
        let t0 = sess.t0;
        std::thread::sleep(Duration::from_millis(3500));
        let frame = sess.frame.lock().unwrap().clone();
        let st = sess.stop(Duration::from_secs(10));
        feeding.store(false, std::sync::atomic::Ordering::Relaxed);
        feeder.join().unwrap();
        assert!(frame.0 >= 20 && frame.1.starts_with(&[0xFF, 0xD8]), "preview pictures: {} (frames {} ended {} {:?})", frame.0, st.frame, st.ended, st.messages);
        assert!(st.frame >= 80 && st.failed.is_empty(), "{st:?}");
        let mut server = server;
        let until = Instant::now() + Duration::from_secs(5);
        while matches!(server.try_wait(), Ok(None)) && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = server.kill();
        for f in [&rec, &got] {
            let o = ffmpeg::ffprobe().unwrap().args(["-show_entries", "stream=codec_type,codec_name", "-of", "csv=p=0"]).arg(f).output().unwrap();
            let s = String::from_utf8_lossy(&o.stdout).to_string();
            assert!(s.contains("h264,video") && s.contains("aac,audio"), "{}: {s}", f.display());
        }
        // the tone: where it starts in the file vs when it was made, on the run's clock (zero = t0)
        let pcm = ffmpeg::ffmpeg().unwrap().arg("-i").arg(&rec).args(["-map", "0:a", "-f", "f32le", "-ac", "1", "-ar", "48000", "pipe:1"]).output().unwrap().stdout;
        let first_loud = pcm.chunks_exact(4).position(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]).abs() > 0.25).expect("the tone is in the file");
        let starts = ffmpeg::ffprobe().unwrap().args(["-show_entries", "stream=codec_type,start_time", "-of", "csv=p=0"]).arg(&rec).output().unwrap().stdout;
        let starts = String::from_utf8_lossy(&starts).to_string();
        let start_of = |kind: &str| starts.lines().find(|l| l.starts_with(kind)).and_then(|l| l.split(',').nth(1)).and_then(|v| v.trim().parse::<f64>().ok()).unwrap_or(0.0);
        let heard = start_of("audio") + first_loud as f64 / 48000.0;
        let made = (fed_from - t0) as f64 / 1e6 + 1.5;
        assert!((heard - made).abs() < 0.05, "the tone is heard at {heard:.3} s, made at {made:.3} s");
        // the first picture: after the run began, within a second
        let launched = (std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_micros() as i64 - t0) as f64 / 1e6;
        let v0 = start_of("video");
        assert!(v0 > 0.0 && v0 < launched, "the picture starts at {v0:.3} s ({starts})");
        // tagged BT.709, limited range, as OBS records (players took the untagged picture for BT.709 anyway)
        let tags = ffmpeg::ffprobe().unwrap().args(["-select_streams", "v", "-show_entries", "stream=color_space,color_primaries,color_transfer,color_range", "-of", "csv=p=0"]).arg(&rec).output().unwrap().stdout;
        let tags = String::from_utf8_lossy(&tags).trim().to_string();
        assert_eq!(tags, "tv,bt709,bt709,bt709", "the recording's colour tags");
        let mp4 = finish_recording(&rec.to_string_lossy(), true).unwrap();
        assert!(mp4.ends_with(".mp4") && !rec.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// RGB becomes YUV as BT.709 (`TO_709`, as a display's or a game's ffmpeg converts it): pure red is Y 63, Cb 102,
    /// Cr 240 (BT.601, ffmpeg's default, gives Y 81, Cb 90).
    #[test]
    fn rgb_becomes_bt709() {
        let out = ffmpeg::ffmpeg()
            .unwrap()
            .args(["-hide_banner", "-v", "error", "-f", "lavfi", "-i", "color=c=red:s=16x16,format=bgra", "-vf", &format!("scale={TO_709},format=yuv420p"), "-frames:v", "1", "-f", "rawvideo", "pipe:1"])
            .output()
            .unwrap()
            .stdout;
        assert_eq!(out.len(), 16 * 16 * 3 / 2);
        let (y, cb, cr) = (out[0] as i32, out[256] as i32, out[256 + 64] as i32);
        assert!((y - 63).abs() <= 1 && (cb - 102).abs() <= 1 && (cr - 240).abs() <= 1, "Y {y} Cb {cb} Cr {cr}");
    }

    /// The picture that goes to the encoder is tagged BT.709, the run's graph inside stays untagged (see `UNTAG`).
    #[test]
    fn the_encoded_picture_is_tagged_bt709() {
        let mut c = cfg();
        c.sources = vec![screen(1920, 1080, true)];
        c.slots = vec![0];
        c.place.slots = vec![at([0, 0, 960, 540])];
        c.record = Some("C:/Rec/a.mkv".into());
        let a = build_args(&c, &[], 0, None, &[], Some(1), &[]);
        let (s, g) = (joined(&a), graph(&a));
        assert!(g.contains("[r0]format=nv12,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv[r]"), "{g}");
        assert!(s.contains("-colorspace bt709 -color_primaries bt709 -color_trc bt709 -color_range tv"), "{s}");
        // a source that comes as YUV (a feed, a test picture) is not converted again
        assert!(g.contains("scale@r0=w=960:h=540:eval=frame,format=yuv420p,setsar=1[v0]"), "{g}");
    }

    /// A relay starts with the last frame the previous run of the same thing sent, not black (see `LAST_FRAMES`).
    #[test]
    fn a_relay_starts_with_the_last_frame() {
        let size = 16 * 16 * 3 / 2;
        keep_frame("test relay".into(), vec![77; size]);
        // a frame of another size is not taken
        assert!(last_frame("test relay", size + 1).is_none());
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let f = Feed { port: l.local_addr().unwrap().port(), width: 16, height: 16, fps: 30 };
        let stop = Arc::new(AtomicBool::new(false));
        let (f2, s2) = (f.clone(), stop.clone());
        // its ffmpeg never starts: what the run gets meanwhile
        let t = std::thread::spawn(move || relay(l, PathBuf::from("none"), f2, s2, Some("test relay".into()), || None));
        let mut s = TcpStream::connect(("127.0.0.1", f.port)).unwrap();
        let mut buf = vec![0u8; size];
        s.read_exact(&mut buf).unwrap();
        stop.store(true, Ordering::Relaxed);
        drop(s);
        t.join().unwrap();
        assert!(buf.iter().all(|&b| b == 77), "the first frame is the kept one");
        // nothing grabbed this time: the kept frame stays as it was
        assert!(last_frame("test relay", size).is_some_and(|f| f.iter().all(|&b| b == 77)));
    }

    /// The preview goes at the canvas's rate (it was held at 15 a second, so moving windows looked choppy), or at 15
    /// when set to be light; never faster than the canvas.
    #[test]
    fn preview_at_the_canvas_rate() {
        let mut c = cfg();
        assert_eq!(c.preview_rate(), 60);
        c.preview_fps = Some(15);
        assert_eq!(c.preview_rate(), 15);
        c.preview_fps = Some(240);
        assert_eq!(c.preview_rate(), 60);
        // a recording at 144: the preview at 60 unless asked for more
        c.fps = 144;
        c.preview_fps = None;
        assert_eq!(c.preview_rate(), 60);
        c.preview_fps = Some(144);
        assert_eq!(c.preview_rate(), 144);
        c.fps = 60;
        // only previewing: the whole run at the preview's rate
        c.record = None;
        c.streams.clear();
        c.preview_fps = None;
        assert!(!c.live());
        let g = graph(&build_args(&c, &[], 1000, None, &[], Some(9), &[]));
        assert!(g.contains("fps=60,") && !g.contains("fps=15"), "{g}");
        c.preview_fps = Some(15);
        assert!(graph(&build_args(&c, &[], 1000, None, &[], Some(9), &[])).contains("fps=15,"));
    }

    /// A grabber of our own (as the own screen capture is) hands its frames to the relay with `publish`, and the run
    /// gets them; the last one is kept for the next run.
    #[test]
    fn a_relay_takes_published_frames() {
        let size = 16 * 16 * 3 / 2;
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let f = Feed { port: l.local_addr().unwrap().port(), width: 16, height: 16, fps: 30 };
        let stop = Arc::new(AtomicBool::new(false));
        let (f2, s2) = (f.clone(), stop.clone());
        let t = std::thread::spawn(move || {
            relay_with(
                l,
                f2,
                s2,
                Some("test own grab".into()),
                move |latest, stop| {
                    let mut n = 0u8;
                    while !stop.load(Ordering::Relaxed) {
                        n = n.wrapping_add(1).max(1);
                        publish(&latest, &vec![n; size]);
                        std::thread::sleep(Duration::from_millis(10));
                    }
                },
                || {},
            )
        });
        let mut s = TcpStream::connect(("127.0.0.1", f.port)).unwrap();
        let mut buf = vec![0u8; size];
        let mut seen = Vec::new();
        for _ in 0..6 {
            s.read_exact(&mut buf).unwrap();
            assert!(buf.iter().all(|&b| b == buf[0]), "whole frames");
            seen.push(buf[0]);
        }
        stop.store(true, Ordering::Relaxed);
        drop(s);
        t.join().unwrap();
        assert!(seen.windows(2).any(|w| w[1] > w[0]), "new frames come through: {seen:?}");
        assert!(last_frame("test own grab", size).is_some_and(|f| f[0] != 0));
    }

    /// A window of this process (a plain "STATIC" one, white), shown without taking the focus until `stop`.
    #[cfg(windows)]
    fn test_window(title: &str) -> (Arc<AtomicBool>, std::thread::JoinHandle<()>) {
        use windows_sys::Win32::UI::WindowsAndMessaging::{CreateWindowExW, DestroyWindow, DispatchMessageW, PeekMessageW, TranslateMessage, MSG, PM_REMOVE, WS_EX_NOACTIVATE, WS_OVERLAPPEDWINDOW, WS_VISIBLE};
        let stop = Arc::new(AtomicBool::new(false));
        let (s2, title) = (stop.clone(), title.to_string());
        let t = std::thread::spawn(move || unsafe {
            let wide = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<u16>>();
            let (class, name) = (wide("STATIC"), wide(&title));
            let null = std::ptr::null_mut();
            let h = CreateWindowExW(WS_EX_NOACTIVATE, class.as_ptr(), name.as_ptr(), WS_OVERLAPPEDWINDOW | WS_VISIBLE, 60, 60, 420, 320, null, null, null, std::ptr::null());
            assert!(!h.is_null(), "the test window");
            let mut msg: MSG = std::mem::zeroed();
            while !s2.load(Ordering::Relaxed) {
                while PeekMessageW(&mut msg, null, 0, 0, PM_REMOVE) != 0 {
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            DestroyWindow(h);
        });
        (stop, t)
    }

    /// A window recorded, then closed mid-run: the run goes on (the background shows where it was) and says which
    /// source it lost; a run started without the window goes on too. Needs ffmpeg and a desktop.
    #[cfg(windows)]
    #[test]
    fn window_closes_while_recording() {
        if ffmpeg::ffmpeg_path().is_none() {
            eprintln!("no ffmpeg: skipped");
            return;
        }
        let title = format!("NekoVideo window capture test {}", std::process::id());
        let (stop, t) = test_window(&title);
        let until = Instant::now() + Duration::from_secs(5);
        let found = loop {
            if let Some(w) = list_windows().into_iter().find(|w| w.title == title) {
                break w;
            }
            assert!(Instant::now() < until, "the test window is listed");
            std::thread::sleep(Duration::from_millis(50));
        };
        assert!(found.width >= 100 && !found.minimized && found.exe.to_ascii_lowercase().ends_with(".exe"), "{found:?}");
        let dir = std::env::temp_dir().join(format!("nv-window-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let rec = dir.join("window.mkv");
        let (w, h) = (320u32, 240u32);
        let mut c = test_cfg(&rec, w, h);
        // the window found by its program after its title changed; under it the blue background
        c.sources = vec![Source::Window(window("an older title", Some(&found.exe), false))];
        c.sources.push(Source::Window(window("NekoVideo: no such window", None, false)));
        c.slots = vec![0, 1];
        c.place.slots = vec![at([0, 0, 160, 120]), at([160, 120, 160, 120])];
        let mut open_others = list_windows();
        open_others.retain(|x| x.title != title && x.exe.eq_ignore_ascii_case(&found.exe));
        if !open_others.is_empty() {
            // another window of this program may be found first: look for this one by its title
            let Source::Window(x) = &mut c.sources[0] else { unreachable!() };
            x.title = title.clone();
        }
        let mut sess = Session::start(c, vec![], None, Some(Arc::new(HudStore::default()))).unwrap();
        assert!(matches!(&sess.cfg.sources[0], Source::Window(x) if x.title == title && !x.missing));
        assert!(matches!(&sess.cfg.sources[1], Source::Window(x) if x.missing));
        std::thread::sleep(Duration::from_millis(2500));
        assert!(sess.running() && sess.stats().lost == vec![1], "only the window that was not there: {:?}", sess.stats());
        stop.store(true, Ordering::Relaxed);
        t.join().unwrap();
        let closed = now_us();
        std::thread::sleep(Duration::from_millis(2000));
        assert!(sess.running(), "the run goes on: {:?}", sess.stats());
        let st = sess.stats();
        assert_eq!(st.lost, vec![1, 0], "{st:?}");
        let t0 = sess.t0;
        let st = sess.stop(Duration::from_secs(10));
        assert!(st.frame >= 100, "the frame rate kept: {st:?}");
        let times = frame_times(&rec);
        let px = patch(&rec, 72, 52);
        let blue = |p: &[u8; 3]| p[2] > 180 && p[0] < 80 && p[1] < 80;
        let gone = (closed - t0) as f64 / 1e6;
        let code = px.iter().zip(&times).map(|(p, t)| format!("{}{t:.2}", if blue(p) { 'b' } else { 'w' })).collect::<Vec<_>>().join(" ");
        // (gdigrab's first picture may come late on a busy machine: the background shows until then)
        let before: Vec<_> = px.iter().zip(&times).filter(|(_, t)| **t > gone - 1.0 && **t < gone - 0.3).map(|(p, _)| p).collect();
        let after: Vec<_> = px.iter().zip(&times).filter(|(_, t)| **t > gone + 0.5).map(|(p, _)| p).collect();
        assert!(before.len() > 10 && before.iter().all(|p| !blue(p)), "the window shows (closed at {gone:.2} s): {code}");
        assert!(after.len() > 20 && after.iter().all(|p| blue(p)), "then the background (closed at {gone:.2} s): {code}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
