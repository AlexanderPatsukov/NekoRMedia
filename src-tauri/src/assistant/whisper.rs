//! The Assistant's voice input: the microphone heard here, speech turned to text on this computer by whisper.cpp
//! (whisper-rs; the graphics card through Vulkan in the `whisper-vulkan` build, else the processor). No sound leaves
//! the computer and nothing is answered aloud: the text goes into the Assistant's box like typed words.
//! Three ways to talk: hold a key while speaking ("hold"), press and speak until a pause ("pause"), or say the wake
//! word first ("wake": "Neko, …"; listens only while switched on). The page gets "asst-voice" events: the level for
//! the wave, the words as they are heard, and the last text.

// without whisper in the build only the commands are left; the parts stay compiled for the tests
#![cfg_attr(not(feature = "whisper"), allow(dead_code))]

use serde::{Deserialize, Serialize};
use std::path::Path;
#[cfg(feature = "whisper")]
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
#[cfg(feature = "whisper")]
use std::sync::{Arc, Mutex};
use tauri::AppHandle;
#[cfg(feature = "whisper")]
use tauri::Emitter;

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

/// The words after the wake word ("Неко, открой музыку" → "Открой музыку"), `Some("")` when it was said alone,
/// `None` when the phrase does not start with it.
pub fn strip_wake(text: &str) -> Option<String> {
    let t = text.trim_start_matches(|c: char| !c.is_alphanumeric());
    let lower = t.to_lowercase();
    const WORDS: [&str; 6] = ["неко", "нэко", "нека", "neko", "neco", "nekko"];
    let w = WORDS.iter().find(|w| lower.starts_with(*w))?;
    let rest = &t[t.char_indices().nth(w.chars().count()).map(|(i, _)| i).unwrap_or(t.len())..];
    // "Некоторые…" is not the wake word: it must end there
    if rest.chars().next().is_some_and(|c| c.is_alphanumeric()) {
        return None;
    }
    let rest = rest.trim_start_matches(|c: char| !c.is_alphanumeric());
    let mut cs = rest.chars();
    Some(match cs.next() {
        Some(f) => f.to_uppercase().chain(cs).collect(),
        None => String::new(),
    })
}

/// whisper's encoder window for `samples` of sound (the window is 30 s; a short phrase needs a part of it, which is
/// much faster for the words shown while speaking).
pub fn audio_ctx_for(samples: usize) -> i32 {
    let frames = (samples as f32 / RATE as f32 * 50.0).ceil() as i32;
    (frames + 128).clamp(256, 1500)
}

/// Mono from interleaved frames.
pub fn mono(data: &[f32], ch: usize, out: &mut Vec<f32>) {
    if ch <= 1 {
        out.extend_from_slice(data);
        return;
    }
    out.extend(data.chunks_exact(ch).map(|f| f.iter().sum::<f32>() / ch as f32));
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
    /// "hold", "pause" or "wake"
    pub mode: String,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct VoiceEv {
    pub sid: u64,
    /// loading, listen, speech, wake (the wake word alone), sleep (no request came after it), partial, think (the last words are being made out), final, idle, error
    pub state: &'static str,
    /// 0..1, for the wave
    pub level: f32,
    pub text: String,
}

/// Starts listening (a session already running is stopped first); answers the session's number.
#[tauri::command]
pub fn assistant_voice_start(app: AppHandle, opts: VoiceOpts) -> Result<u64> {
    let m = super::models::model(&opts.model).ok_or("unknown model")?;
    let path = super::models::model_path(&super::root(&app), m);
    if !path.is_file() {
        return Err("nomodel".into());
    }
    if !matches!(opts.mode.as_str(), "hold" | "pause" | "wake") {
        return Err("mode".into());
    }
    start(app, opts, path)
}

/// Ends the session: `send` keeps what was said (it is turned to text and comes as "final"), else it is dropped.
#[tauri::command]
pub fn assistant_voice_stop(send: bool) {
    #[cfg(feature = "whisper")]
    if let Some(c) = SESSION.lock().unwrap().as_ref() {
        c.stop.store(if send { STOP_SEND } else { STOP_DROP }, Ordering::SeqCst);
        if !send {
            c.abort.store(true, Ordering::SeqCst);
        }
    }
    #[cfg(not(feature = "whisper"))]
    let _ = send;
}

/// Lets go of the model in memory (it is loaded again on the next use).
#[tauri::command]
pub fn assistant_voice_unload() {
    #[cfg(feature = "whisper")]
    {
        *CTX.lock().unwrap() = None;
    }
}

/// The model at `path` is going away: let go of it.
pub fn forget(path: &Path) {
    #[cfg(feature = "whisper")]
    {
        let mut c = CTX.lock().unwrap();
        if c.as_ref().is_some_and(|(p, _)| p == path) {
            *c = None;
        }
    }
    #[cfg(not(feature = "whisper"))]
    let _ = path;
}

#[cfg(not(feature = "whisper"))]
fn start(_app: AppHandle, _opts: VoiceOpts, _path: std::path::PathBuf) -> Result<u64> {
    Err("nobuild".into())
}

// ------------------------------------------------------------ the session

#[cfg(feature = "whisper")]
use whisper_rs::{FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters, WhisperState};

#[cfg(feature = "whisper")]
const STOP_NONE: u8 = 0;
#[cfg(feature = "whisper")]
const STOP_SEND: u8 = 1;
#[cfg(feature = "whisper")]
const STOP_DROP: u8 = 2;

#[cfg(feature = "whisper")]
struct Ctl {
    id: u64,
    stop: Arc<AtomicU8>,
    abort: Arc<AtomicBool>,
}

#[cfg(feature = "whisper")]
static SESSION: Mutex<Option<Ctl>> = Mutex::new(None);
#[cfg(feature = "whisper")]
static CTX: Mutex<Option<(std::path::PathBuf, Arc<WhisperContext>)>> = Mutex::new(None);
#[cfg(feature = "whisper")]
static NEXT: AtomicU64 = AtomicU64::new(1);

#[cfg(feature = "whisper")]
fn context(path: &Path) -> Result<Arc<WhisperContext>> {
    let mut c = CTX.lock().unwrap();
    if let Some((p, ctx)) = c.as_ref() {
        if p == path {
            return Ok(ctx.clone());
        }
    }
    *c = None;
    static HOOKS: std::sync::Once = std::sync::Once::new();
    // whisper.cpp's own messages go through `log` (unread) instead of the console
    HOOKS.call_once(whisper_rs::install_logging_hooks);
    let mut params = WhisperContextParameters::default();
    params.use_gpu(cfg!(feature = "whisper-vulkan"));
    let t0 = std::time::Instant::now();
    let ctx = Arc::new(WhisperContext::new_with_params(path, params).map_err(|e| format!("model: {e}"))?);
    super::did(&format!("voice: model loaded in {:.1} s", t0.elapsed().as_secs_f32()));
    *c = Some((path.to_path_buf(), ctx.clone()));
    Ok(ctx)
}

#[cfg(feature = "whisper")]
fn threads() -> i32 {
    std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(1, 8) as i32
}

/// The text of `pcm` (16 kHz mono). `partial`: the words shown while speaking (a shorter window, quicker).
#[cfg(feature = "whisper")]
fn transcribe(state: &mut WhisperState, pcm: &[f32], lang: &str, partial: bool, abort: &Arc<AtomicBool>) -> Result<String> {
    let mut p = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });
    p.set_n_threads(threads());
    p.set_translate(false);
    p.set_language(Some(if lang.is_empty() { "auto" } else { lang }));
    p.set_no_context(true);
    p.set_no_timestamps(true);
    p.set_single_segment(partial);
    p.set_print_special(false);
    p.set_print_progress(false);
    p.set_print_realtime(false);
    p.set_print_timestamps(false);
    p.set_suppress_blank(true);
    p.set_temperature(0.0);
    if partial {
        // no second tries at a higher temperature: the final pass does it properly
        p.set_temperature_inc(0.0);
        p.set_audio_ctx(audio_ctx_for(pcm.len()));
    }
    let a = abort.clone();
    p.set_abort_callback_safe(move || a.load(Ordering::Relaxed));
    // whisper wants a second at least: short words get quiet after them
    let mut buf;
    let data = if pcm.len() < RATE as usize + RATE as usize / 10 {
        buf = pcm.to_vec();
        buf.resize(RATE as usize + RATE as usize / 10, 0.0);
        &buf[..]
    } else {
        pcm
    };
    state.full(p, data).map_err(|e| e.to_string())?;
    let mut text = String::new();
    for seg in state.as_iter() {
        if seg.no_speech_probability() > 0.6 {
            continue;
        }
        if let Ok(s) = seg.to_str_lossy() {
            text.push_str(&s);
        }
    }
    Ok(clean_text(&text))
}

#[cfg(feature = "whisper")]
fn start(app: AppHandle, opts: VoiceOpts, path: std::path::PathBuf) -> Result<u64> {
    let id = NEXT.fetch_add(1, Ordering::SeqCst);
    let stop = Arc::new(AtomicU8::new(STOP_NONE));
    let abort = Arc::new(AtomicBool::new(false));
    {
        let mut s = SESSION.lock().unwrap();
        if let Some(old) = s.take() {
            old.stop.store(STOP_DROP, Ordering::SeqCst);
            old.abort.store(true, Ordering::SeqCst);
        }
        *s = Some(Ctl { id, stop: stop.clone(), abort: abort.clone() });
    }
    std::thread::Builder::new()
        .name("asst-voice".into())
        .spawn(move || {
            let ev = |state: &'static str, level: f32, text: String| {
                let _ = app.emit("asst-voice", VoiceEv { sid: id, state, level, text });
            };
            if let Err(e) = session(&opts, &path, &stop, &abort, &ev) {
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

/// The microphone's sound as it comes (mono, at the device's rate).
#[cfg(feature = "whisper")]
fn open_mic(mic: &Option<String>, sink: Arc<Mutex<Vec<f32>>>) -> Result<(cpal::Stream, u32)> {
    use cpal::traits::{DeviceTrait, StreamTrait};
    let dev = crate::capaudio::find_device(false, mic).map_err(|e| format!("mic: {e}"))?;
    let cfg = dev.default_input_config().map_err(|e| format!("mic: {e}"))?;
    let ch = cfg.channels() as usize;
    let rate = cfg.sample_rate();
    let sc = cpal::StreamConfig { channels: cfg.channels(), sample_rate: rate, buffer_size: cpal::BufferSize::Default };
    let on_err = |e: cpal::Error| crate::elog!("assistant: voice mic: {e}");
    let timeout = Some(std::time::Duration::from_secs(3));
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

#[cfg(feature = "whisper")]
struct Job {
    pcm: Vec<f32>,
    partial: bool,
    seq: u64,
}

#[cfg(feature = "whisper")]
fn session(opts: &VoiceOpts, path: &Path, stop: &AtomicU8, abort: &Arc<AtomicBool>, ev: &dyn Fn(&'static str, f32, String)) -> Result<()> {
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    ev("loading", 0.0, String::new());
    let ctx = context(path)?;
    if stop.load(Ordering::SeqCst) == STOP_DROP {
        return Ok(());
    }
    let mode = opts.mode.as_str();
    let lang = if opts.lang.is_empty() { "auto".to_string() } else { opts.lang.clone() };

    // the recognizer on its own thread: the microphone and the wave keep going while it works
    let (job_tx, job_rx) = mpsc::channel::<Job>();
    let (res_tx, res_rx) = mpsc::channel::<(u64, bool, Result<String>)>();
    let worker_abort = abort.clone();
    let worker_lang = lang.clone();
    let worker = std::thread::Builder::new()
        .name("asst-whisper".into())
        .spawn(move || {
            let mut state = match ctx.create_state() {
                Ok(s) => s,
                Err(e) => {
                    let _ = res_tx.send((0, false, Err(e.to_string())));
                    return;
                }
            };
            while let Ok(j) = job_rx.recv() {
                let r = transcribe(&mut state, &j.pcm, &worker_lang, j.partial, &worker_abort);
                if res_tx.send((j.seq, j.partial, r)).is_err() {
                    break;
                }
            }
        })
        .map_err(|e| e.to_string())?;

    let sink = Arc::new(Mutex::new(Vec::<f32>::new()));
    let (stream, dev_rate) = open_mic(&opts.mic, sink.clone())?;
    super::did(&format!("voice: listening ({mode})"));

    let mut rs = crate::voice_live::Resampler::default();
    let mut gate = Gate::default();
    let mut fresh = Vec::<f32>::new();
    let mut raw = Vec::<f32>::new();
    // the last 0.4 s before the speech began (its first sound is quieter than the gate)
    let pre_len = RATE as usize * 2 / 5;
    let mut pre = std::collections::VecDeque::<f32>::with_capacity(pre_len + RATE as usize);
    let max_len = RATE as usize * 30;
    // "hold" takes everything from the start; the others start at the first speech
    let mut taking = mode == "hold";
    let mut audio = Vec::<f32>::new();
    // "wake": after the wake word alone, the next phrase is the request
    let mut command = mode != "wake";
    let mut heard_any = false;
    let mut seq = 0u64;
    let mut partial_out = false;
    let mut partial_len = 0usize;
    let mut finals_out = 0u32;
    let mut ending = false;
    let begun = Instant::now();
    let mut command_since = Instant::now();
    let mut level_at = Instant::now();
    let mut level_peak = 0.0f32;
    let tick = Duration::from_millis(40);

    let result = loop {
        std::thread::sleep(tick);
        // what the person asked
        match stop.load(Ordering::SeqCst) {
            STOP_DROP => break Ok(()),
            STOP_SEND if !ending => {
                ending = true;
                if !audio.is_empty() && (mode == "hold" || heard_any) {
                    seq += 1;
                    finals_out += 1;
                    let _ = job_tx.send(Job { pcm: std::mem::take(&mut audio), partial: false, seq });
                }
                taking = false;
                if finals_out == 0 {
                    break Ok(());
                }
                ev("think", 0.0, String::new());
            }
            _ => {}
        }
        // the sound since the last look, at 16 kHz
        raw.clear();
        std::mem::swap(&mut raw, &mut *sink.lock().unwrap());
        fresh.clear();
        rs.run(dev_rate, RATE, &raw, &mut fresh);
        if !fresh.is_empty() && !ending {
            let db = rms_db(&fresh);
            let ms = (fresh.len() as u32 * 1000 / RATE).max(1);
            let edge = gate.feed(db, ms);
            level_peak = level_peak.max(((db + 60.0) / 50.0).clamp(0.0, 1.0));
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
                    heard_any = true;
                    if !taking {
                        taking = true;
                        audio.clear();
                        audio.extend(pre.drain(..));
                    }
                }
                // a pause ends the phrase (holding a key ends it on the key)
                Edge::End if mode != "hold" && taking => {
                    seq += 1;
                    finals_out += 1;
                    // the trailing quiet is not sent
                    let keep = audio.len().saturating_sub(RATE as usize * END_MS as usize / 1000 - RATE as usize / 5);
                    audio.truncate(keep.max(RATE as usize / 2).min(audio.len()));
                    let _ = job_tx.send(Job { pcm: std::mem::take(&mut audio), partial: false, seq });
                    taking = false;
                    partial_len = 0;
                    if mode == "pause" {
                        ending = true;
                        ev("think", 0.0, String::new());
                    }
                }
                _ => {}
            }
            if taking && audio.len() >= max_len {
                // too long for one phrase: what there is goes
                seq += 1;
                finals_out += 1;
                let _ = job_tx.send(Job { pcm: std::mem::take(&mut audio), partial: false, seq });
                taking = mode == "hold";
                if mode != "wake" {
                    ending = true;
                }
            }
            // the words so far, about once a second, while a request is spoken
            if taking && command && heard_any && !partial_out && audio.len() >= partial_len + RATE as usize {
                partial_out = true;
                partial_len = audio.len();
                seq += 1;
                let _ = job_tx.send(Job { pcm: audio.clone(), partial: true, seq });
            }
        }
        if level_at.elapsed() >= Duration::from_millis(66) && !ending {
            level_at = Instant::now();
            ev(if gate.speaking { "speech" } else { "listen" }, level_peak, String::new());
            level_peak = 0.0;
        }
        // nothing said: "pause" gives up after a while, a request after the wake word goes back to waiting for it
        if !heard_any && mode == "pause" && begun.elapsed() > Duration::from_secs(8) {
            break Ok(());
        }
        if mode == "wake" && command && !taking && command_since.elapsed() > Duration::from_secs(8) {
            command = false;
            ev("sleep", 0.0, String::new());
        }
        // what the recognizer made of it
        while let Ok((n, partial, r)) = res_rx.try_recv() {
            if partial {
                partial_out = false;
                // a late guess after the phrase ended is not shown
                if let Ok(text) = r {
                    if taking && n == seq && !text.is_empty() {
                        ev("partial", 0.0, text);
                    }
                }
                continue;
            }
            finals_out = finals_out.saturating_sub(1);
            let text = r?;
            if mode != "wake" {
                if !text.is_empty() {
                    ev("final", 0.0, text);
                }
                continue;
            }
            if command {
                command = false;
                if !text.is_empty() {
                    ev("final", 0.0, text);
                }
            } else if let Some(rest) = strip_wake(&text) {
                if rest.is_empty() {
                    // "Neko" alone: the next phrase is the request
                    command = true;
                    command_since = Instant::now();
                    heard_any = false;
                    ev("wake", 0.0, String::new());
                } else {
                    ev("final", 0.0, rest);
                }
            }
        }
        if ending && finals_out == 0 {
            break Ok(());
        }
    };
    drop(stream);
    drop(job_tx);
    let _ = worker.join();
    result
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
    fn the_wake_word_starts_a_request() {
        assert_eq!(strip_wake("Неко, открой музыку."), Some("Открой музыку.".into()));
        assert_eq!(strip_wake(" Нэко! Какая погода?"), Some("Какая погода?".into()));
        assert_eq!(strip_wake("Neko open the browser"), Some("Open the browser".into()));
        assert_eq!(strip_wake("Неко."), Some(String::new()));
        assert_eq!(strip_wake("Некоторые люди"), None);
        assert_eq!(strip_wake("Открой музыку"), None);
    }

    #[test]
    fn the_window_fits_the_phrase() {
        assert_eq!(audio_ctx_for(0), 256);
        assert_eq!(audio_ctx_for(RATE as usize * 4), 328);
        assert_eq!(audio_ctx_for(RATE as usize * 60), 1500);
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
