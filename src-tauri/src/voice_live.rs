//! The live voice: the microphone through the voice engine, into every program that listens to that microphone.
//!
//! The microphone effect (nv-micfx v2) copies the raw microphone into shared memory and, in replace mode, gives
//! programs what we write back in its place. This loop reads that copy, gathers blocks (48 kHz mono), sends each to
//! the engine (Applio's realtime VoiceChanger keeps the context between blocks and crossfades them) and writes the
//! result back. If the loop stops or stalls for 300 ms the effect gives the plain microphone again, so a crash or a
//! slow card never leaves a call silent. "Hear yourself" plays the same result on a speaker through cpal.
//!
//! Latency is the engine's time per block plus how far the effect stays behind the writer (one block and a margin
//! for the engine's jitter): about one block plus the engine's time, plus the sound card's own buffers.
//!
//! Around the engine is the sound with no model in it (voicefx.rs): noise suppression and a speech gate before it,
//! the effects after it. With no voice chosen there is no engine at all: the microphone goes through the effects
//! alone, in 20 ms blocks.
use crate::{capaudio, micfx, voice, voicefx};
use cpal::traits::{DeviceTrait, StreamTrait};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

/// the engine's rate (Applio's realtime works at 48 kHz)
pub const RATE: u32 = 48000;
/// the least the effect stays behind beyond one block (the engine's time per block varies a little)
const MARGIN_MS: f32 = 30.0;
/// the block with no engine: the effects alone (20 ms)
const FX_BLOCK: usize = 960;

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Opts {
    /// the voice's id (its folder under voices\); empty: no voice, the effects alone
    pub voice: String,
    /// semitones
    pub pitch: i32,
    /// how much of the voice's index (its timbre) to use, 0..1
    pub index_rate: f32,
    /// quieter than this (dBFS) is taken as silence
    pub gate_db: f32,
    /// the changed voice's loudness, 0..2
    pub volume: f32,
    pub block_ms: u32,
    /// hear yourself
    pub monitor: bool,
    pub monitor_device: Option<String>,
    pub monitor_volume: f32,
    /// noise suppression and the effects
    pub fx: voicefx::Fx,
}

impl Default for Opts {
    fn default() -> Self {
        Opts { voice: String::new(), pitch: 0, index_rate: 0.5, gate_db: -50.0, volume: 1.0, block_ms: 200, monitor: false, monitor_device: None, monitor_volume: 0.8, fx: voicefx::Fx::default() }
    }
}

/// What the page shows (event "voice-live", a few times a second, and voice_live_state).
#[derive(Serialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Meter {
    /// off, starting, waiting (no program listens to the microphone yet), on, error
    pub state: String,
    pub voice: String,
    pub in_db: f32,
    pub out_db: f32,
    /// the engine's time per block
    pub ms: f32,
    pub block_ms: f32,
    /// microphone to the programs, without the sound card's own buffers
    pub latency_ms: f32,
    /// the engine's time over the block's (over 1: it can't keep up)
    pub load: f32,
    /// it fell behind lately (sound was dropped): a bigger block would help
    pub late: bool,
    pub error: String,
    /// cuda or cpu
    pub device: String,
    pub monitor_error: String,
}

struct Shared {
    opts: Mutex<Opts>,
    stop: AtomicBool,
    /// the engine the voice runs on (an instant clone runs on Seed-VC's); none: the effects alone
    which: Option<voice::Which>,
}

struct Run {
    shared: Arc<Shared>,
    thread: Option<JoinHandle<()>>,
}

static RUN: Mutex<Option<Run>> = Mutex::new(None);
static METER: Mutex<Option<Meter>> = Mutex::new(None);
/// the last settings (kept when it stops, so the next start and the MCP tool can begin from them)
static LAST: Mutex<Option<Opts>> = Mutex::new(None);

fn meter() -> Meter {
    METER.lock().unwrap().clone().unwrap_or_else(|| Meter { state: "off".into(), ..Default::default() })
}

fn publish(app: &AppHandle, m: &Meter) {
    *METER.lock().unwrap() = Some(m.clone());
    let _ = app.emit("voice-live", m);
}

// ------------------------------------------------------------ the pure parts

/// A streaming linear resampler: what it is given in pieces comes out as one continuous stream.
#[derive(Default, Clone)]
pub struct Resampler {
    /// the next output's position in [last, input…]
    pos: f64,
    last: f32,
}

impl Resampler {
    /// Appends `input` (at `from` Hz) resampled to `to` Hz onto `out`.
    pub fn run(&mut self, from: u32, to: u32, input: &[f32], out: &mut Vec<f32>) {
        if from == to || from == 0 || to == 0 {
            out.extend_from_slice(input);
            return;
        }
        let step = from as f64 / to as f64;
        let n = input.len() as f64;
        while self.pos < n {
            let i = self.pos as usize;
            let f = (self.pos - i as f64) as f32;
            let a = if i == 0 { self.last } else { input[i - 1] };
            out.push(a + (input[i] - a) * f);
            self.pos += step;
        }
        self.pos -= n;
        if let Some(&l) = input.last() {
            self.last = l;
        }
    }
}

/// Takes the next block from what was gathered. When more than one whole block waits (the engine fell behind), the
/// older ones are dropped so the delay does not grow: the newest block goes and `true` says sound was dropped.
pub fn take_block(gathered: &mut Vec<f32>, block: usize) -> Option<(Vec<f32>, bool)> {
    if block == 0 || gathered.len() < block {
        return None;
    }
    let whole = gathered.len() / block * block;
    let blk = gathered[whole - block..whole].to_vec();
    gathered.drain(..whole);
    Some((blk, whole > block))
}

/// How far (frames at `rate`) the effect stays behind: one block, and a margin for the engine's jitter.
pub fn lead_frames(block: usize, jitter_ms: f32, rate: u32) -> u32 {
    let margin = jitter_ms.clamp(MARGIN_MS, 200.0);
    block as u32 + (margin * rate as f32 / 1000.0) as u32
}

pub fn db(peak: f32) -> f32 {
    if peak <= 1e-5 {
        -100.0
    } else {
        20.0 * peak.log10()
    }
}

fn peak(x: &[f32]) -> f32 {
    x.iter().fold(0.0f32, |m, v| m.max(v.abs()))
}

/// The engine's answer (raw f32 little-endian) as samples, at `gain`, kept inside -1..1.
pub fn samples(body: &[u8], gain: f32) -> Vec<f32> {
    body.chunks_exact(4).map(|c| (f32::from_le_bytes([c[0], c[1], c[2], c[3]]) * gain).clamp(-1.0, 1.0)).collect()
}

// ------------------------------------------------------------ hearing yourself

struct Queue {
    q: VecDeque<f32>,
    /// playing (once it has a little sound after running dry, so blocks don't come out in crackles)
    primed: bool,
}

struct Monitor {
    _stream: cpal::Stream,
    q: Arc<Mutex<Queue>>,
    rate: u32,
    rs: Resampler,
}

impl Monitor {
    fn open(id: &Option<String>) -> Result<Monitor, String> {
        let dev = capaudio::find_device(true, id).map_err(err)?;
        let cfg = dev.default_output_config().map_err(err)?;
        let ch = cfg.channels() as usize;
        let rate = cfg.sample_rate();
        let q = Arc::new(Mutex::new(Queue { q: VecDeque::with_capacity(rate as usize), primed: false }));
        let prime = (rate / 25) as usize; // 40 ms
        let sc = cpal::StreamConfig { channels: cfg.channels(), sample_rate: rate, buffer_size: cpal::BufferSize::Default };
        let on_err = |e: cpal::Error| crate::elog!("voice live: hear yourself: {e}");
        let timeout = Some(Duration::from_secs(3));
        let q2 = q.clone();
        let stream = match cfg.sample_format() {
            cpal::SampleFormat::F32 => dev.build_output_stream::<f32, _, _>(sc, move |d, _| fill(d, ch, prime, &q2, |v| v), on_err, timeout),
            cpal::SampleFormat::I16 => dev.build_output_stream::<i16, _, _>(sc, move |d, _| fill(d, ch, prime, &q2, |v| (v * 32767.0) as i16), on_err, timeout),
            cpal::SampleFormat::I32 => dev.build_output_stream::<i32, _, _>(sc, move |d, _| fill(d, ch, prime, &q2, |v| (v as f64 * 2147483647.0) as i32), on_err, timeout),
            f => return Err(format!("unsupported sample format {f:?}")),
        }
        .map_err(err)?;
        stream.play().map_err(err)?;
        Ok(Monitor { _stream: stream, q, rate, rs: Resampler::default() })
    }

    fn push(&mut self, x: &[f32], gain: f32) {
        let mut out = Vec::with_capacity(x.len() * self.rate as usize / RATE as usize + 2);
        self.rs.run(RATE, self.rate, x, &mut out);
        let mut g = self.q.lock().unwrap();
        g.q.extend(out.into_iter().map(|v| v * gain));
        // never more than half a second behind
        let max = self.rate as usize / 2;
        if g.q.len() > max {
            let n = g.q.len() - max;
            g.q.drain(..n);
        }
    }
}

fn fill<T: Copy>(out: &mut [T], ch: usize, prime: usize, q: &Mutex<Queue>, conv: impl Fn(f32) -> T) {
    let mut g = q.lock().unwrap();
    if !g.primed && g.q.len() >= prime {
        g.primed = true;
    }
    for f in out.chunks_mut(ch.max(1)) {
        let v = if g.primed { g.q.pop_front() } else { None };
        if v.is_none() {
            g.primed = false;
        }
        let v = conv(v.unwrap_or(0.0).clamp(-1.0, 1.0));
        f.iter_mut().for_each(|s| *s = v);
    }
}

// ------------------------------------------------------------ the loop

fn run(app: AppHandle, sh: Arc<Shared>, block: usize, engine: Option<(u16, String)>, device: String) {
    let block_ms = block as f32 * 1000.0 / RATE as f32;
    let timeout = Duration::from_millis((block_ms as u64 * 6).max(3000));
    let mut m = Meter { state: "waiting".into(), block_ms, device, ..Default::default() };
    m.voice = sh.opts.lock().unwrap().voice.clone();
    let (mut pos, mut raw, mut gathered) = (None, Vec::<f32>::new(), Vec::<f32>::new());
    let (mut rs, mut mic_rate) = (Resampler::default(), 0u32);
    let (mut monitor, mut mon_key): (Option<Monitor>, Option<Option<String>>) = (None, None);
    let (mut ms_avg, mut jitter, mut in_peak) = (0f32, 0f32, 0f32);
    let mut late_at: Option<Instant> = None;
    let mut shown = Instant::now() - Duration::from_secs(1);
    let (mut fx_in, mut fx_out) = (voicefx::In::default(), voicefx::Out::default());
    micfx::set_mode(true);
    while !sh.stop.load(Ordering::SeqCst) {
        micfx::alive();
        let o = sh.opts.lock().unwrap().clone();
        let want = o.monitor.then(|| o.monitor_device.clone());
        if want != mon_key {
            monitor = None;
            m.monitor_error.clear();
            if let Some(d) = &want {
                match Monitor::open(d) {
                    Ok(x) => monitor = Some(x),
                    Err(e) => m.monitor_error = e,
                }
            }
            mon_key = want;
        }
        raw.clear();
        let r = micfx::read_mic(&mut pos, &mut raw);
        if r == 0 {
            // the effect hasn't run yet: no program listens to the microphone
            if m.state != "waiting" || shown.elapsed() > Duration::from_millis(500) {
                m.state = "waiting".into();
                publish(&app, &m);
                shown = Instant::now();
            }
            std::thread::sleep(Duration::from_millis(20));
            continue;
        }
        if r != mic_rate {
            (mic_rate, rs) = (r, Resampler::default());
            gathered.clear();
        }
        in_peak = in_peak.max(peak(&raw));
        rs.run(r, RATE, &raw, &mut gathered);
        let Some((blk, dropped)) = take_block(&mut gathered, block) else {
            std::thread::sleep(Duration::from_millis(4));
            continue;
        };
        if dropped {
            late_at = Some(Instant::now());
        }
        let t = Instant::now();
        let mut blk = blk;
        fx_in.run(&mut blk, o.fx.denoise, o.gate_db);
        if fx_out.fx() != &o.fx {
            fx_out.set(&o.fx);
        }
        let mut out = match &engine {
            Some((port, token)) => {
                let bytes: Vec<u8> = blk.iter().flat_map(|v| v.to_le_bytes()).collect();
                match voice::post_raw(*port, token, "live_chunk", &bytes, timeout) {
                    Ok((body, _)) => samples(&body, 1.0),
                    Err(e) => {
                        crate::elog!("voice live: the engine failed: {e}");
                        m.state = "error".into();
                        m.error = if e.starts_with("connect") || e.starts_with("read") { "engineDied".into() } else { e };
                        break;
                    }
                }
            }
            None => blk,
        };
        fx_out.run(&mut out, o.volume.clamp(0.0, 2.0));
        let ms = t.elapsed().as_secs_f32() * 1000.0;
        ms_avg = if ms_avg == 0.0 { ms } else { ms_avg * 0.8 + ms * 0.2 };
        jitter = jitter * 0.9 + (ms - ms_avg).abs() * 3.0 * 0.1;
        let lead = lead_frames(out.len(), jitter, RATE);
        micfx::push_voice(RATE, &out, lead);
        if let Some(mon) = monitor.as_mut() {
            mon.push(&out, o.monitor_volume.clamp(0.0, 2.0));
        }
        if ms > block_ms {
            late_at = Some(Instant::now());
        }
        m.state = "on".into();
        m.error.clear();
        m.ms = ms_avg;
        m.load = ms_avg / block_ms;
        m.latency_ms = ms_avg + lead as f32 * 1000.0 / RATE as f32;
        m.late = late_at.is_some_and(|t| t.elapsed() < Duration::from_secs(3));
        m.in_db = db(in_peak);
        m.out_db = db(peak(&out));
        in_peak = 0.0;
        publish(&app, &m);
    }
    micfx::set_mode(false);
    if m.state != "error" {
        m = Meter { state: "off".into(), ..Default::default() };
    } else {
        // the engine let go of the card when it failed; this frees it if it is still there
        if let Some((p, tok)) = sh.which.and_then(voice::engine_addr) {
            let _ = voice::post(p, &tok, "live_stop", &json!({}), Duration::from_secs(5));
        }
    }
    publish(&app, &m);
}

// ------------------------------------------------------------ starting and stopping

/// Stops the loop (and gives the programs the plain microphone again); the engine keeps the voice loaded.
fn stop_loop() {
    let run = RUN.lock().unwrap().take();
    if let Some(mut r) = run {
        r.shared.stop.store(true, Ordering::SeqCst);
        if let Some(t) = r.thread.take() {
            let _ = t.join();
        }
    }
    micfx::set_mode(false);
}

/// Stops everything live, for Exit and before the engine goes: the loop, then the engine's live voice if it runs.
/// The live voice is running
pub fn is_on() -> bool {
    RUN.lock().unwrap().is_some()
}

pub fn halt() {
    stop_loop();
    for w in [voice::Which::Main, voice::Which::Seed] {
        engine_off(w);
    }
    *METER.lock().unwrap() = None;
}

/// Unloads the live voice from one engine, if it runs (the card is free for the other).
fn engine_off(w: voice::Which) {
    if let Some((p, tok)) = voice::engine_addr(w) {
        let _ = voice::post(p, &tok, "live_stop", &json!({}), Duration::from_secs(5));
    }
}

fn effect_ready() -> Result<(), String> {
    let st = micfx::status();
    if !st.supported {
        return Err("unsupported".into());
    }
    if st.on.is_empty() {
        return Err("noEffect".into());
    }
    // version 0: the memory is not there yet (no program listens); the loop waits for it
    if st.outdated || st.version == 1 {
        return Err("effectOld".into());
    }
    Ok(())
}

fn start(app: &AppHandle, opts: Opts) -> Result<Value, String> {
    effect_ready()?;
    // a training has the card and stops the engines
    if crate::voice_train::running() {
        return Err("training".into());
    }
    if opts.voice.is_empty() {
        // the effects alone: no engine, and none holds the card for it
        stop_loop();
        for w in [voice::Which::Main, voice::Which::Seed] {
            engine_off(w);
        }
        *LAST.lock().unwrap() = Some(opts.clone());
        let shared = Arc::new(Shared { opts: Mutex::new(opts), stop: AtomicBool::new(false), which: None });
        let (a, s2) = (app.clone(), shared.clone());
        let thread = std::thread::Builder::new().name("voice-live".into()).spawn(move || run(a, s2, FX_BLOCK, None, "fx".into())).map_err(err)?;
        *RUN.lock().unwrap() = Some(Run { shared, thread: Some(thread) });
        return Ok(json!({ "block": FX_BLOCK, "blockMs": FX_BLOCK as f64 * 1000.0 / RATE as f64, "device": "fx" }));
    }
    let dir = voice::voice_path(app, &opts.voice)?;
    stop_loop();
    let which = voice::which(&dir);
    // the other engine lets go of the card first
    engine_off(if which == voice::Which::Main { voice::Which::Seed } else { voice::Which::Main });
    *LAST.lock().unwrap() = Some(opts.clone());
    publish(app, &Meter { state: "starting".into(), voice: opts.voice.clone(), ..Default::default() });
    let r = voice::engine_call(
        app,
        which,
        "live_start",
        json!({
            "voice": dir.to_string_lossy(),
            "pitch": opts.pitch,
            "indexRate": opts.index_rate,
            "gateDb": opts.gate_db,
            "blockMs": opts.block_ms.clamp(80, 1000),
        }),
        Duration::from_secs(300),
    );
    let r = match r {
        Ok(r) => r,
        Err(e) => {
            publish(app, &Meter { state: "error".into(), error: e.clone(), voice: opts.voice.clone(), ..Default::default() });
            return Err(e);
        }
    };
    let block = r["block"].as_u64().unwrap_or(0) as usize;
    let (port, token) = voice::engine_addr(which).ok_or("engineDied")?;
    if block == 0 {
        return Err("engineDied".into());
    }
    let shared = Arc::new(Shared { opts: Mutex::new(opts), stop: AtomicBool::new(false), which: Some(which) });
    let (a, s2, dev) = (app.clone(), shared.clone(), r["device"].as_str().unwrap_or("").to_string());
    let thread = std::thread::Builder::new().name("voice-live".into()).spawn(move || run(a, s2, block, Some((port, token)), dev)).map_err(err)?;
    *RUN.lock().unwrap() = Some(Run { shared, thread: Some(thread) });
    Ok(json!({ "block": block, "blockMs": block as f64 * 1000.0 / RATE as f64, "device": r["device"], "warmupMs": r["warmupMs"], "index": r["index"], "steps": r["steps"] }))
}

/// Puts a few settings into `o` from `v` (only those given); whether the engine has to hear of it.
pub fn merge(o: &mut Opts, v: &Value) -> bool {
    let f = |k: &str| v.get(k).and_then(Value::as_f64);
    let mut engine = false;
    if let Some(x) = f("pitch") {
        o.pitch = (x.round() as i32).clamp(-24, 24);
        engine = true;
    }
    if let Some(x) = f("indexRate") {
        o.index_rate = (x as f32).clamp(0.0, 1.0);
        engine = true;
    }
    if let Some(x) = f("gateDb") {
        o.gate_db = (x as f32).clamp(-90.0, 0.0);
        engine = true;
    }
    if let Some(x) = f("volume") {
        o.volume = (x as f32).clamp(0.0, 2.0);
    }
    if let Some(x) = f("monitorVolume") {
        o.monitor_volume = (x as f32).clamp(0.0, 2.0);
    }
    if let Some(x) = v.get("monitor").and_then(Value::as_bool) {
        o.monitor = x;
    }
    if let Some(x) = v.get("monitorDevice") {
        o.monitor_device = x.as_str().filter(|s| !s.is_empty()).map(str::to_string);
    }
    if let Some(x) = f("blockMs") {
        o.block_ms = (x as u32).clamp(80, 1000);
    }
    // the effects come whole (what is left out is off)
    if let Some(x) = v.get("fx").and_then(|x| serde_json::from_value::<voicefx::Fx>(x.clone()).ok()) {
        o.fx = x.clamped();
    }
    engine
}

#[tauri::command]
pub async fn voice_live_start(app: AppHandle, opts: Opts) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || start(&app, opts)).await.map_err(err)?
}

/// Changes settings while it runs (the block size needs a new start: the page does that).
#[tauri::command]
pub async fn voice_live_set(app: AppHandle, opts: Value) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let running = RUN.lock().unwrap().as_ref().map(|r| r.shared.clone());
        let mut last = LAST.lock().unwrap().clone().unwrap_or_default();
        merge(&mut last, &opts);
        *LAST.lock().unwrap() = Some(last.clone());
        let Some(sh) = running else { return Ok(()) };
        let engine = {
            let mut o = sh.opts.lock().unwrap();
            let e = merge(&mut o, &opts);
            e.then(|| json!({ "pitch": o.pitch, "indexRate": o.index_rate, "gateDb": o.gate_db }))
        };
        if let (Some(args), Some(w)) = (engine, sh.which) {
            voice::engine_call(&app, w, "live_set", args, Duration::from_secs(10))?;
        }
        Ok(())
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn voice_live_stop(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        halt();
        publish(&app, &Meter { state: "off".into(), ..Default::default() });
    })
    .await
    .map_err(err)
}

#[tauri::command]
pub fn voice_live_state() -> Value {
    json!({ "meter": meter(), "opts": LAST.lock().unwrap().clone().unwrap_or_default() })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resampling_in_pieces_is_one_stream() {
        // the same rate passes through
        let mut r = Resampler::default();
        let mut out = Vec::new();
        r.run(48000, 48000, &[0.1, 0.2], &mut out);
        assert_eq!(out, vec![0.1, 0.2]);
        // 44.1 kHz in ten pieces gives as many samples as in one, and the same ones
        let x: Vec<f32> = (0..4410).map(|i| (i as f32 * 0.01).sin()).collect();
        let (mut a, mut b) = (Vec::new(), Vec::new());
        Resampler::default().run(44100, 48000, &x, &mut a);
        let mut r = Resampler::default();
        for c in x.chunks(441) {
            r.run(44100, 48000, c, &mut b);
        }
        assert_eq!(a.len(), b.len());
        assert!((a.len() as i64 - 4800).abs() <= 1, "{}", a.len());
        assert!(a.iter().zip(&b).all(|(p, q)| (p - q).abs() < 1e-5));
        // and down to 16 kHz: a third as many, still the sine
        let mut c = Vec::new();
        Resampler::default().run(48000, 16000, &a, &mut c);
        assert!((c.len() as i64 - 1600).abs() <= 1);
        assert!((c[800] - a[2400]).abs() < 0.01);
    }

    #[test]
    fn blocks_drop_the_backlog_and_say_so() {
        let mut g: Vec<f32> = (0..250).map(|i| i as f32).collect();
        assert!(take_block(&mut g, 300).is_none());
        let (b, dropped) = take_block(&mut g, 100).unwrap();
        // two whole blocks waited: the newer one goes, the older is dropped, the rest stays for the next
        assert_eq!(b[0], 100.0);
        assert!(dropped);
        assert_eq!(g, (200..250).map(|i| i as f32).collect::<Vec<_>>());
        g.extend((250..300).map(|i| i as f32));
        let (b, dropped) = take_block(&mut g, 100).unwrap();
        assert_eq!((b[0], b[99], dropped), (200.0, 299.0, false));
        assert!(g.is_empty());
    }

    #[test]
    fn latency_is_a_block_and_a_margin() {
        // a 200 ms block with a steady engine: 200 + 30 ms
        assert_eq!(lead_frames(9600, 0.0, 48000), 9600 + 1440);
        // a jittery engine gets a wider margin, never more than 200 ms
        assert_eq!(lead_frames(9600, 80.0, 48000), 9600 + 3840);
        assert_eq!(lead_frames(9600, 900.0, 48000), 9600 + 9600);
        // what the page shows for 200 ms blocks and a 60 ms engine stays under the 350 ms aim
        let lat = 60.0 + lead_frames(9600, 0.0, 48000) as f32 * 1000.0 / 48000.0;
        assert!(lat <= 350.0, "{lat}");
    }

    #[test]
    fn engine_answer_and_meters() {
        let body: Vec<u8> = [0.5f32, -2.0, 0.25].iter().flat_map(|v| v.to_le_bytes()).collect();
        assert_eq!(samples(&body, 2.0), vec![1.0, -1.0, 0.5]);
        assert_eq!(db(1.0), 0.0);
        assert!((db(0.1) + 20.0).abs() < 1e-4);
        assert_eq!(db(0.0), -100.0);
        let ok = b"HTTP/1.0 200 OK\r\nX-Ms: 12.5\r\nContent-Length: 4\r\n\r\n\0\0\x80\x3f";
        let (b, h) = voice::split_raw(ok).unwrap();
        assert_eq!((samples(&b, 1.0), h.get("x-ms").map(String::as_str)), (vec![1.0], Some("12.5")));
        let bad = b"HTTP/1.0 500 Internal\r\n\r\n{\"error\": \"liveOff\"}";
        assert_eq!(voice::split_raw(bad).unwrap_err(), "liveOff");
    }

    #[test]
    fn settings_merge_only_what_is_given() {
        let mut o = Opts::default();
        assert!(!merge(&mut o, &json!({ "volume": 5, "monitor": true, "monitorDevice": "spk" })));
        assert_eq!((o.volume, o.monitor, o.monitor_device.as_deref(), o.pitch), (2.0, true, Some("spk"), 0));
        assert!(merge(&mut o, &json!({ "pitch": 30.4, "gateDb": -120 })));
        assert_eq!((o.pitch, o.gate_db, o.index_rate), (24, -90.0, 0.5));
        merge(&mut o, &json!({ "monitorDevice": "" }));
        assert_eq!(o.monitor_device, None);
    }

    #[test]
    fn hear_yourself_waits_for_a_little_sound() {
        let q = Mutex::new(Queue { q: VecDeque::from(vec![0.5; 3]), primed: false });
        let mut out = [0.0f32; 8];
        // 3 samples, 4 needed: silence, nothing taken
        fill(&mut out, 2, 4, &q, |v| v);
        assert_eq!(out, [0.0; 8]);
        q.lock().unwrap().q.push_back(0.5);
        // primed: four frames of two channels, then it ran dry and waits again
        fill(&mut out, 2, 4, &q, |v| v);
        assert_eq!(out, [0.5; 8]);
        fill(&mut out, 2, 4, &q, |v| v);
        assert!(!q.lock().unwrap().primed);
    }
}
