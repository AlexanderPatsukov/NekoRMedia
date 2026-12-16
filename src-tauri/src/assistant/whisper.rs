//! The Assistant's voice input: the microphone heard here, speech turned to text on this computer by whisper.cpp's
//! own ready-made server (`whisper-server.exe`, fetched with the models into `assistant\engine\`: nothing to build).
//! It is started on 127.0.0.1 with the chosen model, kept while it is used, and dies with the program (a job object).
//! No sound leaves the computer and nothing is answered aloud: the text goes into the Assistant's box like typed words.
//! Two ways to talk: hold a key while speaking ("hold"), or press and speak until a pause ("pause"). The page gets
//! "asst-voice" events: the level for the wave, then the text.

use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

type Result<T> = std::result::Result<T, String>;

/// whisper's own rate
pub const RATE: u32 = 16_000;
/// how much quiet ends a phrase
const END_MS: u32 = 900;
/// how much loud sound starts one (a click or a cough is shorter)
const START_MS: u32 = 120;

// ------------------------------------------------------------ the pure parts

/// What the gate saw in one piece of sound.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum Edge {
    None,
    Start,
    End,
}

/// Speech or quiet by loudness against the room's own quiet: the quietest moment of the last 3 s (speech has gaps
/// between words, a fan or a hum has none, so a steady noise becomes the floor and stops counting as talking).
#[derive(Default)]
pub struct Gate {
    recent: std::collections::VecDeque<(f32, u32)>,
    recent_ms: u32,
    pub speaking: bool,
    loud_ms: u32,
    quiet_ms: u32,
}

/// how far back the floor looks
const FLOOR_MS: u32 = 3000;

impl Gate {
    /// The level (dBFS, RMS) of the next `ms` of sound.
    pub fn feed(&mut self, db: f32, ms: u32) -> Edge {
        self.recent.push_back((db, ms));
        self.recent_ms += ms;
        while self.recent.len() > 1 && self.recent_ms - self.recent[0].1 >= FLOOR_MS {
            self.recent_ms -= self.recent.pop_front().map(|x| x.1).unwrap_or(0);
        }
        // never so high that steady loud talking without a gap would become the floor
        let floor = self.recent.iter().fold(f32::MAX, |m, x| m.min(x.0)).min(-48.0);
        let loud = db > (floor + 12.0).max(-55.0);
        if loud {
            self.quiet_ms = 0;
            self.loud_ms += ms;
            if !self.speaking && self.loud_ms >= START_MS {
                self.speaking = true;
                return Edge::Start;
            }
            return Edge::None;
        }
        self.loud_ms = 0;
        if self.speaking {
            self.quiet_ms += ms;
            if self.quiet_ms >= END_MS {
                self.speaking = false;
                self.quiet_ms = 0;
                return Edge::End;
            }
        }
        Edge::None
    }
}

pub fn rms_db(x: &[f32]) -> f32 {
    if x.is_empty() {
        return -100.0;
    }
    let ms = x.iter().map(|v| v * v).sum::<f32>() / x.len() as f32;
    if ms <= 1e-10 {
        -100.0
    } else {
        10.0 * ms.log10()
    }
}

/// Lines whisper is known to "hear" in quiet or noise (subtitle credits it learned from); dropped when they are all
/// that was heard.
const PHANTOMS: [&str; 12] = [
    "продолжение следует",
    "спасибо за просмотр",
    "субтитры сделал dimatorzok",
    "субтитры создавал dimatorzok",
    "редактор субтитров а.семкин корректор а.егорова",
    "субтитры подготовлены",
    "thank you for watching",
    "thanks for watching",
    "you",
    "thank you",
    "спасибо",
    "music",
];

/// whisper's text as the box gets it: tags like "[музыка]" or "(смеётся)" out, spaces tidied, phantoms dropped.
pub fn clean_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut depth = 0u32;
    let mut star = false;
    for c in raw.chars() {
        match c {
            '[' | '(' if !star => depth += 1,
            ']' | ')' if depth > 0 => depth -= 1,
            '*' if depth == 0 => star = !star,
            _ if depth == 0 && !star => out.push(c),
            _ => {}
        }
    }
    let text = out.split_whitespace().collect::<Vec<_>>().join(" ");
    let bare: String = text.to_lowercase().chars().filter(|c| c.is_alphanumeric() || c.is_whitespace() || *c == '.').collect();
    let bare = bare.trim().trim_end_matches('.').trim();
    if bare.is_empty() || PHANTOMS.contains(&bare) {
        return String::new();
    }
    text
}

/// Mono from interleaved frames.
pub fn mono(data: &[f32], ch: usize, out: &mut Vec<f32>) {
    if ch <= 1 {
        out.extend_from_slice(data);
        return;
    }
    out.extend(data.chunks_exact(ch).map(|f| f.iter().sum::<f32>() / ch as f32));
}

/// The sound as a WAV file (16-bit, mono, 16 kHz), as the server takes it.
pub fn wav(pcm: &[f32]) -> Vec<u8> {
    let data = (pcm.len() * 2) as u32;
    let mut w = Vec::with_capacity(44 + data as usize);
    w.extend_from_slice(b"RIFF");
    w.extend_from_slice(&(36 + data).to_le_bytes());
    w.extend_from_slice(b"WAVEfmt ");
    w.extend_from_slice(&16u32.to_le_bytes());
    w.extend_from_slice(&1u16.to_le_bytes());
    w.extend_from_slice(&1u16.to_le_bytes());
    w.extend_from_slice(&RATE.to_le_bytes());
    w.extend_from_slice(&(RATE * 2).to_le_bytes());
    w.extend_from_slice(&2u16.to_le_bytes());
    w.extend_from_slice(&16u16.to_le_bytes());
    w.extend_from_slice(b"data");
    w.extend_from_slice(&data.to_le_bytes());
    for v in pcm {
        w.extend_from_slice(&((v.clamp(-1.0, 1.0) * 32767.0) as i16).to_le_bytes());
    }
    w
}

/// A multipart form: the fields, then the sound as "file". Answers (content type, body).
pub fn form(fields: &[(&str, &str)], file: &[u8]) -> (String, Vec<u8>) {
    let b = "nvVoiceBoundary7Qx2";
    let mut body = Vec::with_capacity(file.len() + 512);
    for (k, v) in fields {
        body.extend_from_slice(format!("--{b}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n").as_bytes());
    }
    body.extend_from_slice(format!("--{b}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"voice.wav\"\r\nContent-Type: audio/wav\r\n\r\n").as_bytes());
    body.extend_from_slice(file);
    body.extend_from_slice(format!("\r\n--{b}--\r\n").as_bytes());
    (format!("multipart/form-data; boundary={b}"), body)
}

/// The text in the server's answer (`{"text": …}`; `{"error": …}` is an error).
pub fn answer_text(raw: &[u8]) -> Result<String> {
    let s = String::from_utf8_lossy(raw);
    let status = s.split_whitespace().nth(1).and_then(|c| c.parse::<u16>().ok()).unwrap_or(0);
    let body = s.split_once("\r\n\r\n").map(|x| x.1).unwrap_or("");
    let v: serde_json::Value = serde_json::from_str(body.trim()).map_err(|_| format!("the engine answered {status}"))?;
    if let Some(e) = v.get("error").and_then(|e| e.as_str()) {
        return Err(format!("engine: {e}"));
    }
    if status != 200 {
        return Err(format!("the engine answered {status}"));
    }
    Ok(v.get("text").and_then(|t| t.as_str()).unwrap_or("").to_string())
}

// ------------------------------------------------------------ the server

struct Server {
    child: Child,
    port: u16,
    exe: PathBuf,
    model: PathBuf,
}

static SERVER: Mutex<Option<Server>> = Mutex::new(None);

fn threads() -> usize {
    std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(1, 8)
}

/// The program's job object: what is put in it is ended with the program, even when the program is killed.
#[cfg(windows)]
fn tie_to_us(child: &Child) {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::JobObjects::*;
    static JOB: std::sync::OnceLock<Option<isize>> = std::sync::OnceLock::new();
    let job = JOB.get_or_init(|| unsafe {
        let job = CreateJobObjectW(None, windows::core::PCWSTR::null()).ok()?;
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(job, JobObjectExtendedLimitInformation, &info as *const _ as *const _, std::mem::size_of_val(&info) as u32).ok()?;
        Some(job.0 as isize)
    });
    if let Some(j) = job {
        let _ = unsafe { AssignProcessToJobObject(HANDLE(*j as _), HANDLE(child.as_raw_handle() as _)) };
    }
}
#[cfg(not(windows))]
fn tie_to_us(_child: &Child) {}

/// A free port on 127.0.0.1.
fn free_port() -> Result<u16> {
    TcpListener::bind("127.0.0.1:0").and_then(|l| l.local_addr()).map(|a| a.port()).map_err(|e| e.to_string())
}

/// The server for `model` on `exe`, started when it is not running (or runs another model or engine): its port.
fn server(exe: &Path, model: &Path) -> Result<u16> {
    let mut s = SERVER.lock().unwrap();
    if let Some(sv) = s.as_mut() {
        let alive = matches!(sv.child.try_wait(), Ok(None));
        if alive && sv.exe == exe && sv.model == model {
            return Ok(sv.port);
        }
        crate::grab::kill_tree(sv.child.id());
        let _ = sv.child.wait();
        *s = None;
    }
    let port = free_port()?;
    let dir = exe.parent().ok_or("engine")?;
    let mut cmd = Command::new(exe);
    crate::grab::quiet(&mut cmd);
    // -nt: no timestamps; -sns: no "[music]"-like tokens; the language comes with each request
    cmd.arg("-m").arg(model).args(["--host", "127.0.0.1", "--port", &port.to_string(), "-t", &threads().to_string(), "-nt", "-sns"]);
    // its temporary files (none expected) stay in its own folder, never under the profile
    cmd.args(["--tmp-dir"]).arg(dir).current_dir(dir).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    // CUDA 12.4 has no code for the newest cards: it is compiled for the card on the first use (about 40 s) and kept.
    // Kept in the engine's folder, not in the profile's NVIDIA cache (small, and on C:)
    cmd.env("CUDA_CACHE_PATH", dir.join("cache")).env("CUDA_CACHE_MAXSIZE", "4294967296");
    let mut child = cmd.spawn().map_err(|e| format!("engine: {e}"))?;
    tie_to_us(&child);
    let t0 = Instant::now();
    // it listens once the model is loaded (a big one on a processor takes a few seconds)
    loop {
        if let Ok(Some(st)) = child.try_wait() {
            return Err(format!("engine: it stopped ({st})"));
        }
        if TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_millis(200)).is_ok() {
            break;
        }
        if t0.elapsed() > Duration::from_secs(120) {
            crate::grab::kill_tree(child.id());
            return Err("engine: it did not start".into());
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    super::did(&format!("voice: the engine is up in {:.1} s ({})", t0.elapsed().as_secs_f32(), exe.parent().and_then(|d| d.file_name()).map(|n| n.to_string_lossy().to_string()).unwrap_or_default()));
    *s = Some(Server { child, port, exe: exe.to_path_buf(), model: model.to_path_buf() });
    Ok(port)
}

/// The engine run once on a few seconds of noise with a model already downloaded, then stopped: the graphics card's
/// first use is slow (see `server`), so it happens while the engine is being set up, not on the first phrase.
pub fn warm(root: &Path, engine: &str) -> Result<()> {
    let Some(m) = super::models::MODELS.iter().find(|m| super::models::model_path(root, m).is_file()) else { return Ok(()) };
    let t0 = Instant::now();
    let port = server(&super::models::engine_exe(root, engine), &super::models::model_path(root, m))?;
    // on quiet whisper writes nothing, and the card's code for writing is left unbuilt: noise makes it write a word
    let mut x = 0x2545_f491_u32;
    let noise: Vec<f32> = (0..RATE * 3)
        .map(|_| {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            (x as f32 / u32::MAX as f32 - 0.5) * 0.6
        })
        .collect();
    let r = transcribe(port, &noise, "en");
    halt();
    super::did(&format!("voice: the engine {engine} warmed up in {:.1} s", t0.elapsed().as_secs_f32()));
    r.map(|_| ())
}

/// Stops the server (it is started again on the next talk): on leaving, after a while unused, before its files go.
pub fn halt() {
    if let Some(mut sv) = SERVER.lock().unwrap().take() {
        crate::grab::kill_tree(sv.child.id());
        let _ = sv.child.wait();
    }
}

/// The text of `pcm` (16 kHz mono).
fn transcribe(port: u16, pcm: &[f32], lang: &str) -> Result<String> {
    // whisper wants a second at least: short words get quiet after them
    let mut pcm = pcm.to_vec();
    if pcm.len() < RATE as usize + RATE as usize / 10 {
        pcm.resize(RATE as usize + RATE as usize / 10, 0.0);
    }
    let lang = if lang.is_empty() { "auto" } else { lang };
    let (ctype, body) = form(&[("response_format", "json"), ("temperature", "0.0"), ("language", lang)], &wav(&pcm));
    let mut c = TcpStream::connect(("127.0.0.1", port)).map_err(|e| format!("engine: {e}"))?;
    let _ = c.set_read_timeout(Some(Duration::from_secs(120)));
    let head = format!("POST /inference HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
    c.write_all(head.as_bytes()).and_then(|()| c.write_all(&body)).map_err(|e| format!("engine: {e}"))?;
    let mut raw = Vec::new();
    c.read_to_end(&mut raw).map_err(|e| format!("engine: {e}"))?;
    Ok(clean_text(&answer_text(&raw)?))
}

// ------------------------------------------------------------ the commands

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct VoiceOpts {
    pub model: String,
    /// "auto" or a language code (ru, en…)
    #[serde(default)]
    pub lang: String,
    /// the microphone (`None`: the system's)
    #[serde(default)]
    pub mic: Option<String>,
    /// "hold" or "pause"
    pub mode: String,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct VoiceEv {
    pub sid: u64,
    /// listen, speech, think (the words are being made out), final, idle, error
    pub state: &'static str,
    /// 0..1, for the wave
    pub level: f32,
    pub text: String,
}

const STOP_NONE: u8 = 0;
const STOP_SEND: u8 = 1;
const STOP_DROP: u8 = 2;

struct Ctl {
    id: u64,
    stop: Arc<AtomicU8>,
}

static SESSION: Mutex<Option<Ctl>> = Mutex::new(None);
static NEXT: AtomicU64 = AtomicU64::new(1);

/// Starts listening (a session already running is stopped first); answers the session's number.
#[tauri::command]
pub fn assistant_voice_start(app: AppHandle, opts: VoiceOpts) -> Result<u64> {
    let root = super::root(&app);
    let m = super::models::model(&opts.model).ok_or("unknown model")?;
    let model = super::models::model_path(&root, m);
    if !model.is_file() {
        return Err("nomodel".into());
    }
    let engine = super::models::engine_to_use(&root).ok_or("noengine")?;
    let exe = super::models::engine_exe(&root, engine);
    if !matches!(opts.mode.as_str(), "hold" | "pause") {
        return Err("mode".into());
    }
    let id = NEXT.fetch_add(1, Ordering::SeqCst);
    let stop = Arc::new(AtomicU8::new(STOP_NONE));
    {
        let mut s = SESSION.lock().unwrap();
        if let Some(old) = s.take() {
            old.stop.store(STOP_DROP, Ordering::SeqCst);
        }
        *s = Some(Ctl { id, stop: stop.clone() });
    }
    // the server starts while the person speaks (a model takes a moment to load)
    let up = std::thread::spawn(move || server(&exe, &model));
    std::thread::Builder::new()
        .name("asst-voice".into())
        .spawn(move || {
            let ev = |state: &'static str, level: f32, text: String| {
                let _ = app.emit("asst-voice", VoiceEv { sid: id, state, level, text });
            };
            let r = listen(&opts, &stop, &ev).and_then(|pcm| {
                let Some(pcm) = pcm else { return Ok(()) };
                ev("think", 0.0, String::new());
                let port = up.join().map_err(|_| "engine".to_string())??;
                let text = transcribe(port, &pcm, &opts.lang)?;
                // a talk dropped while its words were made out says nothing
                if stop.load(Ordering::SeqCst) != STOP_DROP && !text.is_empty() {
                    ev("final", 0.0, text);
                }
                Ok(())
            });
            if let Err(e) = r {
                crate::elog!("assistant: voice: {e}");
                ev("error", 0.0, e);
            }
            let mut s = SESSION.lock().unwrap();
            if s.as_ref().is_some_and(|c| c.id == id) {
                *s = None;
            }
            drop(s);
            ev("idle", 0.0, String::new());
        })
        .map_err(|e| e.to_string())?;
    Ok(id)
}

/// Ends the session: `send` keeps what was said (it is turned to text and comes as "final"), else it is dropped.
#[tauri::command]
pub fn assistant_voice_stop(send: bool) {
    if let Some(c) = SESSION.lock().unwrap().as_ref() {
        c.stop.store(if send { STOP_SEND } else { STOP_DROP }, Ordering::SeqCst);
    }
}

/// Lets go of the model in memory: the server stops (it is started again on the next use).
#[tauri::command]
pub fn assistant_voice_unload() {
    if SESSION.lock().unwrap().is_none() {
        halt();
    }
}

// ------------------------------------------------------------ the session

/// The microphone's sound as it comes (mono, at the device's rate).
fn open_mic(mic: &Option<String>, sink: Arc<Mutex<Vec<f32>>>) -> Result<(cpal::Stream, u32)> {
    use cpal::traits::{DeviceTrait, StreamTrait};
    let dev = crate::capaudio::find_device(false, mic).map_err(|e| format!("mic: {e}"))?;
    let cfg = dev.default_input_config().map_err(|e| format!("mic: {e}"))?;
    let ch = cfg.channels() as usize;
    let rate = cfg.sample_rate();
    let sc = cpal::StreamConfig { channels: cfg.channels(), sample_rate: rate, buffer_size: cpal::BufferSize::Default };
    let on_err = |e: cpal::Error| crate::elog!("assistant: voice mic: {e}");
    let timeout = Some(Duration::from_secs(3));
    let push = move |f: &[f32]| {
        let mut b = sink.lock().unwrap();
        // a stalled reader never grows this past a minute
        if b.len() < 48_000 * 60 {
            mono(f, ch, &mut b);
        }
    };
    let stream = match cfg.sample_format() {
        cpal::SampleFormat::F32 => dev.build_input_stream::<f32, _, _>(sc, move |d, _| push(d), on_err, timeout),
        cpal::SampleFormat::I16 => dev.build_input_stream::<i16, _, _>(
            sc,
            move |d, _| push(&d.iter().map(|&x| x as f32 / 32768.0).collect::<Vec<_>>()),
            on_err,
            timeout,
        ),
        cpal::SampleFormat::I32 => dev.build_input_stream::<i32, _, _>(
            sc,
            move |d, _| push(&d.iter().map(|&x| x as f32 / 2_147_483_648.0).collect::<Vec<_>>()),
            on_err,
            timeout,
        ),
        f => return Err(format!("mic: sample format {f:?}")),
    }
    .map_err(|e| format!("mic: {e}"))?;
    stream.play().map_err(|e| format!("mic: {e}"))?;
    Ok((stream, rate))
}

/// Listens until the phrase is over ("hold": the key let go; "pause": a pause after speech). Answers the phrase at
/// 16 kHz, or None when it was dropped or nothing was said.
fn listen(opts: &VoiceOpts, stop: &AtomicU8, ev: &dyn Fn(&'static str, f32, String)) -> Result<Option<Vec<f32>>> {
    let hold = opts.mode == "hold";
    let sink = Arc::new(Mutex::new(Vec::<f32>::new()));
    let (stream, dev_rate) = open_mic(&opts.mic, sink.clone())?;
    super::did(&format!("voice: listening ({})", opts.mode));
    let mut rs = crate::voice_live::Resampler::default();
    let mut gate = Gate::default();
    let mut raw = Vec::<f32>::new();
    let mut fresh = Vec::<f32>::new();
    // the last 0.4 s before the speech began (its first sound is quieter than the gate)
    let pre_len = RATE as usize * 2 / 5;
    let mut pre = std::collections::VecDeque::<f32>::with_capacity(pre_len + RATE as usize);
    let max_len = RATE as usize * 30;
    // "hold" takes everything from the start; "pause" starts at the first speech
    let mut taking = hold;
    let mut heard = false;
    let mut audio = Vec::<f32>::new();
    let begun = Instant::now();
    let mut level_at = Instant::now();
    let mut peak = 0.0f32;
    let out = loop {
        std::thread::sleep(Duration::from_millis(40));
        match stop.load(Ordering::SeqCst) {
            STOP_DROP => break None,
            STOP_SEND => break (hold || heard).then_some(audio),
            _ => {}
        }
        raw.clear();
        std::mem::swap(&mut raw, &mut *sink.lock().unwrap());
        fresh.clear();
        rs.run(dev_rate, RATE, &raw, &mut fresh);
        if !fresh.is_empty() {
            let db = rms_db(&fresh);
            let edge = gate.feed(db, (fresh.len() as u32 * 1000 / RATE).max(1));
            peak = peak.max(((db + 60.0) / 50.0).clamp(0.0, 1.0));
            if taking {
                audio.extend_from_slice(&fresh);
            } else {
                pre.extend(fresh.iter().copied());
                while pre.len() > pre_len {
                    pre.pop_front();
                }
            }
            match edge {
                Edge::Start => {
                    heard = true;
                    if !taking {
                        taking = true;
                        audio.extend(pre.drain(..));
                    }
                }
                // a pause ends the phrase (holding a key ends it on the key); the trailing quiet is not sent
                Edge::End if !hold => {
                    let keep = audio.len().saturating_sub(RATE as usize * END_MS as usize / 1000 - RATE as usize / 5);
                    audio.truncate(keep.max(RATE as usize / 2).min(audio.len()));
                    break Some(audio);
                }
                _ => {}
            }
            // too long for one phrase: what there is goes
            if audio.len() >= max_len {
                break Some(audio);
            }
        }
        if level_at.elapsed() >= Duration::from_millis(66) {
            level_at = Instant::now();
            ev(if gate.speaking { "speech" } else { "listen" }, peak, String::new());
            peak = 0.0;
        }
        // nothing said: "pause" gives up after a while
        if !hold && !heard && begun.elapsed() > Duration::from_secs(8) {
            break None;
        }
    };
    drop(stream);
    Ok(out.filter(|a| !a.is_empty()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(g: &mut Gate, db: f32, ms: u32) -> Vec<Edge> {
        (0..ms / 20).map(|_| g.feed(db, 20)).filter(|e| *e != Edge::None).collect()
    }

    #[test]
    fn a_phrase_starts_on_speech_and_ends_on_a_pause() {
        let mut g = Gate::default();
        assert!(run(&mut g, -65.0, 1000).is_empty());
        // a click is not speech
        assert!(run(&mut g, -20.0, 60).is_empty());
        assert!(run(&mut g, -65.0, 200).is_empty());
        assert_eq!(run(&mut g, -25.0, 600), vec![Edge::Start]);
        // a short breath inside the phrase does not end it
        assert!(run(&mut g, -65.0, 400).is_empty());
        assert!(run(&mut g, -25.0, 400).is_empty());
        assert_eq!(run(&mut g, -65.0, 1200), vec![Edge::End]);
    }

    #[test]
    fn a_steady_hum_is_not_speech() {
        let mut g = Gate::default();
        // a fan at -40 dB from the start
        assert!(run(&mut g, -40.0, 3000).is_empty());
        // speech above the hum still counts
        assert_eq!(run(&mut g, -20.0, 400), vec![Edge::Start]);
        // a fan switched on later: one false phrase at most, then it is the floor
        let mut g = Gate::default();
        assert!(run(&mut g, -65.0, 1000).is_empty());
        assert_eq!(run(&mut g, -40.0, 6000), vec![Edge::Start, Edge::End]);
        assert!(run(&mut g, -40.0, 6000).is_empty());
    }

    #[test]
    fn whispers_tags_and_phantoms_are_dropped() {
        assert_eq!(clean_text("  Открой  музыку [музыка] "), "Открой музыку");
        assert_eq!(clean_text("(смеётся) Привет"), "Привет");
        assert_eq!(clean_text("Продолжение следует..."), "");
        assert_eq!(clean_text(" Thank you."), "");
        assert_eq!(clean_text("[BLANK_AUDIO]"), "");
        assert_eq!(clean_text("*music*"), "");
        assert_eq!(clean_text("Спасибо, закрой окно"), "Спасибо, закрой окно");
    }

    #[test]
    fn the_sound_goes_as_a_wav_in_a_form() {
        let w = wav(&[0.0, 1.0, -1.0]);
        assert_eq!(w.len(), 44 + 6);
        assert_eq!(&w[..4], b"RIFF");
        assert_eq!(u32::from_le_bytes(w[24..28].try_into().unwrap()), RATE);
        assert_eq!(i16::from_le_bytes([w[46], w[47]]), 32767);
        let (ct, body) = form(&[("language", "ru")], b"WAV");
        let b = ct.split("boundary=").nth(1).unwrap();
        let text = String::from_utf8_lossy(&body);
        assert!(text.contains("name=\"language\"\r\n\r\nru\r\n"));
        assert!(text.contains("filename=\"voice.wav\""));
        assert!(text.ends_with(&format!("WAV\r\n--{b}--\r\n")));
    }

    /// The real engine on a recorded phrase (16 kHz, 16-bit mono WAV). Run by hand:
    /// NV_WHISPER_EXE=…\whisper-server.exe NV_WHISPER_MODEL=…\ggml-base.bin NV_WHISPER_WAV=…\ru.wav
    /// cargo test --lib -- --ignored engine_hears_a_phrase --nocapture
    #[test]
    #[ignore]
    fn engine_hears_a_phrase() {
        let var = |k: &str| PathBuf::from(std::env::var_os(k).expect(k));
        let bytes = std::fs::read(var("NV_WHISPER_WAV")).unwrap();
        let pcm: Vec<f32> = bytes[44..].chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0).collect();
        for round in 0..2 {
            let t0 = Instant::now();
            let port = server(&var("NV_WHISPER_EXE"), &var("NV_WHISPER_MODEL")).unwrap();
            let text = transcribe(port, &pcm, "ru").unwrap();
            println!("round {round}: {:?} in {} ms", text, t0.elapsed().as_millis());
            assert!(text.to_lowercase().contains("музык"), "{text}");
        }
        halt();
        assert!(SERVER.lock().unwrap().is_none());
    }

    #[test]
    fn the_servers_answer_is_read() {
        let ok = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"text\":\" \\u041f\\u0440\\u0438\\u0432\\u0435\\u0442\\n\"}";
        assert_eq!(answer_text(ok).unwrap(), " Привет\n");
        let bad = b"HTTP/1.1 200 OK\r\n\r\n{\"error\":\"failed to read audio data\"}";
        assert_eq!(answer_text(bad).unwrap_err(), "engine: failed to read audio data");
        assert!(answer_text(b"HTTP/1.1 500 Internal Server Error\r\n\r\noops").is_err());
    }

    #[test]
    fn frames_are_folded_to_mono() {
        let mut out = vec![];
        mono(&[1.0, 0.0, 0.5, 0.5], 2, &mut out);
        assert_eq!(out, vec![0.5, 0.5]);
        assert!(rms_db(&[0.0; 10]) <= -99.0);
        assert!((rms_db(&[0.1; 10]) + 20.0).abs() < 0.01);
    }
}
