//! Capture audio: the microphone and the system sound (WASAPI loopback) through cpal, mixed here into one 48 kHz
//! stereo stream for ffmpeg. The mixer runs on the system clock and pulls each device through its own resampler,
//! whose speed is nudged to keep that device's buffer at a set depth, so devices whose clocks drift (every sound
//! card's does a little) neither run dry nor pile up over a long recording. Every output sample therefore has a known
//! wall-clock time, which is how the sound is lined up with the picture (see `capture.rs`).

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::io::Write;
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const RATE: u32 = 48000;
/// How deep each device's buffer is kept (absorbs the jitter of device callbacks).
const TARGET_MS: f64 = 60.0;
/// The mixer's tick.
const TICK: Duration = Duration::from_millis(5);

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AudioDevice {
    pub id: String,
    pub name: String,
    pub is_default: bool,
}

/// One source as the UI sets it: which device (`None`: the system default), its gain and whether it is muted.
#[derive(Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct AudioSrc {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default = "one")]
    pub gain: f32,
    #[serde(default)]
    pub muted: bool,
}

fn one() -> f32 {
    1.0
}

pub fn now_us() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_micros() as i64).unwrap_or(0)
}

fn device_id(d: &cpal::Device) -> String {
    d.id().map(|i| i.id().to_string()).unwrap_or_else(|_| d.to_string())
}

fn device_name(d: &cpal::Device) -> String {
    d.description().map(|x| x.name().to_string()).unwrap_or_else(|_| d.to_string())
}

/// Microphones and other inputs; speakers and headphones (their sound is what "system sound" records).
pub fn list_devices() -> (Vec<AudioDevice>, Vec<AudioDevice>) {
    let host = cpal::default_host();
    let def_in = host.default_input_device().map(|d| device_id(&d));
    let def_out = host.default_output_device().map(|d| device_id(&d));
    let list = |it: Option<Vec<cpal::Device>>, def: &Option<String>| -> Vec<AudioDevice> {
        it.unwrap_or_default()
            .iter()
            .map(|d| {
                let id = device_id(d);
                AudioDevice { is_default: def.as_deref() == Some(id.as_str()), name: device_name(d), id }
            })
            .collect()
    };
    let ins = host.input_devices().ok().map(|i| i.collect());
    let outs = host.output_devices().ok().map(|i| i.collect());
    (list(ins, &def_in), list(outs, &def_out))
}

pub(crate) fn find_device(output: bool, id: &Option<String>) -> anyhow::Result<cpal::Device> {
    let host = cpal::default_host();
    if let Some(id) = id {
        let all: Vec<cpal::Device> = if output { host.output_devices()?.collect() } else { host.input_devices()?.collect() };
        if let Some(d) = all.into_iter().find(|d| &device_id(d) == id) {
            return Ok(d);
        }
    }
    let d = if output { host.default_output_device() } else { host.default_input_device() };
    d.ok_or_else(|| anyhow::anyhow!(if output { "no sound output device" } else { "no microphone" }))
}

/// One device's samples on their way to the mixer, at the device's own rate, as stereo frames.
pub struct Source {
    buf: Mutex<VecDeque<[f32; 2]>>,
    rate: u32,
    gain: AtomicU32,
    muted: AtomicBool,
    /// the loudest sample since the meter last read it (f32 bits)
    peak: [AtomicU32; 2],
    /// how long samples take from the device to the callback (µs)
    latency: AtomicU64,
    pub error: Mutex<Option<String>>,
}

impl Source {
    fn new(rate: u32, gain: f32, muted: bool) -> Self {
        Source {
            buf: Mutex::new(VecDeque::with_capacity(rate as usize)),
            rate,
            gain: AtomicU32::new(gain.to_bits()),
            muted: AtomicBool::new(muted),
            peak: [AtomicU32::new(0), AtomicU32::new(0)],
            latency: AtomicU64::new(0),
            error: Mutex::new(None),
        }
    }

    /// A source fed by hand (tests).
    #[cfg(test)]
    pub fn new_for_test(rate: u32) -> Self {
        Source::new(rate, 1.0, false)
    }

    /// Frames from the device, `ch` interleaved channels (mono is spread to both sides, more are folded down).
    pub fn push(&self, data: &[f32], ch: usize) {
        if ch == 0 {
            return;
        }
        let mut b = self.buf.lock().unwrap();
        for f in data.chunks_exact(ch) {
            let fr = match ch {
                1 => [f[0], f[0]],
                2 => [f[0], f[1]],
                _ => {
                    // L R C LFE Ls Rs …: the centre goes to both sides, the low-frequency channel is left out, the
                    // surrounds go to their side (each at -3 dB)
                    let mut l = f[0];
                    let mut r = f[1];
                    l += f[2] * 0.707;
                    r += f[2] * 0.707;
                    for (i, s) in f.iter().enumerate().skip(4) {
                        if i % 2 == 0 {
                            l += s * 0.707;
                        } else {
                            r += s * 0.707;
                        }
                    }
                    [l, r]
                }
            };
            b.push_back(fr);
        }
        // never more than two seconds behind (the mixer stalled, or this device runs fast)
        let cap = self.rate as usize * 2;
        while b.len() > cap {
            b.pop_front();
        }
    }

    pub fn set(&self, gain: f32, muted: bool) {
        self.gain.store(gain.max(0.0).to_bits(), Ordering::Relaxed);
        self.muted.store(muted, Ordering::Relaxed);
    }

    fn take_peak(&self) -> [f32; 2] {
        [f32::from_bits(self.peak[0].swap(0, Ordering::Relaxed)), f32::from_bits(self.peak[1].swap(0, Ordering::Relaxed))]
    }

    fn note_peak(&self, l: f32, r: f32) {
        for (a, v) in self.peak.iter().zip([l.abs(), r.abs()]) {
            if v > f32::from_bits(a.load(Ordering::Relaxed)) {
                a.store(v.to_bits(), Ordering::Relaxed);
            }
        }
    }
}

/// The mixer's view of one source: where it is reading (a fraction of a frame) and whether its buffer has filled.
struct Reader {
    src: Arc<Source>,
    pos: f64,
    primed: bool,
}

impl Reader {
    /// Adds `n` output frames of this source (gain applied) into `out`.
    fn mix_into(&mut self, out: &mut [[f32; 2]]) {
        let n = out.len();
        let mut b = self.src.buf.lock().unwrap();
        let ratio = self.src.rate as f64 / RATE as f64;
        let target = TARGET_MS / 1000.0 * self.src.rate as f64;
        if !self.primed {
            if (b.len() as f64) < target {
                return;
            }
            self.primed = true;
            self.pos = 0.0;
        }
        // keep the buffer near its target depth: read up to 0.2% faster when it grows, slower when it shrinks
        let err = (b.len() as f64 - target) / target;
        let step = ratio * (1.0 + (err * 0.002).clamp(-0.002, 0.002));
        let need = (self.pos + step * n as f64).ceil() as usize + 1;
        if b.len() < need {
            // ran dry (a hiccup, or a loopback device with nothing playing): silence until the buffer fills again
            self.primed = false;
            b.clear();
            return;
        }
        let gain = if self.src.muted.load(Ordering::Relaxed) { 0.0 } else { f32::from_bits(self.src.gain.load(Ordering::Relaxed)) };
        let (mut pl, mut pr) = (0f32, 0f32);
        let mut p = self.pos;
        for o in out.iter_mut() {
            let i = p as usize;
            let f = (p - i as f64) as f32;
            let a = b[i];
            let c = b[i + 1];
            let l = (a[0] + (c[0] - a[0]) * f) * gain;
            let r = (a[1] + (c[1] - a[1]) * f) * gain;
            pl = pl.max(l.abs());
            pr = pr.max(r.abs());
            o[0] += l;
            o[1] += r;
            p += step;
        }
        let used = p as usize;
        let used_n = used.min(b.len());
        b.drain(..used_n);
        self.pos = p - used as f64;
        self.src.note_peak(pl, pr);
    }
}

/// Where the mixed sound goes while recording: frames from `first` on, as little-endian f32 stereo bytes.
struct Sink {
    tx: SyncSender<Vec<u8>>,
    first: u64,
}

/// Peaks since the last read: microphone, system sound and the mix, left and right.
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Levels {
    pub mic: Option<[f32; 2]>,
    pub system: Option<[f32; 2]>,
    pub master: [f32; 2],
    pub mic_error: Option<String>,
    pub system_error: Option<String>,
}

pub struct AudioEngine {
    mic: Option<Arc<Source>>,
    system: Option<Arc<Source>>,
    _streams: Vec<cpal::Stream>,
    stop: Arc<AtomicBool>,
    mixer: Option<std::thread::JoinHandle<()>>,
    sink: Arc<Mutex<Option<Sink>>>,
    /// frames the mixer has made
    made: Arc<AtomicU64>,
    master: Arc<[AtomicU32; 2]>,
    /// wall-clock µs of mixer frame 0 (what was captured then; the buffering delay is taken off)
    origin_us: i64,
}

fn open_source(output: bool, sel: &AudioSrc) -> anyhow::Result<(Arc<Source>, cpal::Stream)> {
    let dev = find_device(output, &sel.id)?;
    // an output device opened for input records what it plays (WASAPI loopback)
    let cfg = if output { dev.default_output_config()? } else { dev.default_input_config()? };
    let ch = cfg.channels() as usize;
    let rate = cfg.sample_rate();
    let src = Arc::new(Source::new(rate, sel.gain, sel.muted));
    let stream_cfg = cpal::StreamConfig { channels: cfg.channels(), sample_rate: rate, buffer_size: cpal::BufferSize::Default };
    let s2 = src.clone();
    let s3 = src.clone();
    let on_err = move |e: cpal::Error| {
        *s3.error.lock().unwrap() = Some(e.to_string());
    };
    let note_latency = |s: &Source, info: &cpal::InputCallbackInfo| {
        let ts = info.timestamp();
        let lat = ts.callback.saturating_duration_since(ts.capture).as_micros() as u64;
        s.latency.store(lat, Ordering::Relaxed);
    };
    let timeout = Some(Duration::from_secs(3));
    let stream = match cfg.sample_format() {
        cpal::SampleFormat::F32 => dev.build_input_stream::<f32, _, _>(stream_cfg, move |d, i| (note_latency(&s2, i), s2.push(d, ch)).1, on_err, timeout)?,
        cpal::SampleFormat::I16 => dev.build_input_stream::<i16, _, _>(
            stream_cfg,
            move |d, i| {
                note_latency(&s2, i);
                let f: Vec<f32> = d.iter().map(|&x| x as f32 / 32768.0).collect();
                s2.push(&f, ch)
            },
            on_err,
            timeout,
        )?,
        cpal::SampleFormat::I32 => dev.build_input_stream::<i32, _, _>(
            stream_cfg,
            move |d, i| {
                note_latency(&s2, i);
                let f: Vec<f32> = d.iter().map(|&x| x as f32 / 2147483648.0).collect();
                s2.push(&f, ch)
            },
            on_err,
            timeout,
        )?,
        f => anyhow::bail!("unsupported sample format {f:?}"),
    };
    stream.play()?;
    Ok((src, stream))
}

impl AudioEngine {
    /// Opens the chosen devices (either may be absent) and starts mixing. A device that cannot be opened is reported
    /// in the levels rather than failing the rest.
    pub fn start(mic: Option<&AudioSrc>, system: Option<&AudioSrc>) -> AudioEngine {
        let mut streams = Vec::new();
        let mut open = |output: bool, sel: Option<&AudioSrc>| -> Option<Arc<Source>> {
            let sel = sel?;
            match open_source(output, sel) {
                Ok((src, st)) => {
                    streams.push(st);
                    Some(src)
                }
                Err(e) => {
                    let s = Arc::new(Source::new(RATE, 0.0, true));
                    *s.error.lock().unwrap() = Some(e.to_string());
                    Some(s)
                }
            }
        };
        let mic = open(false, mic);
        let system = open(true, system);
        let mut eng = AudioEngine::with_sources(mic, system);
        eng._streams = streams;
        eng
    }

    /// The mixer over given sources (tests feed them by hand).
    pub fn with_sources(mic: Option<Arc<Source>>, system: Option<Arc<Source>>) -> AudioEngine {
        let stop = Arc::new(AtomicBool::new(false));
        let sink: Arc<Mutex<Option<Sink>>> = Arc::new(Mutex::new(None));
        let made = Arc::new(AtomicU64::new(0));
        let master = Arc::new([AtomicU32::new(0), AtomicU32::new(0)]);
        let mut readers: Vec<Reader> = mic.iter().chain(system.iter()).map(|s| Reader { src: s.clone(), pos: 0.0, primed: false }).collect();
        let lat_us = mic.iter().chain(system.iter()).map(|s| s.latency.load(Ordering::Relaxed)).max().unwrap_or(10_000).max(10_000) as i64;
        let start = Instant::now();
        // what the mixer plays at frame 0 was captured about one buffer depth (plus the device's delay) earlier
        let origin_us = now_us() - (TARGET_MS * 1000.0) as i64 - lat_us;
        let (st, sk, md, ms) = (stop.clone(), sink.clone(), made.clone(), master.clone());
        let mixer = std::thread::Builder::new()
            .name("capture-mixer".into())
            .spawn(move || {
                let mut out: Vec<[f32; 2]> = Vec::new();
                while !st.load(Ordering::Relaxed) {
                    std::thread::sleep(TICK);
                    let due = (start.elapsed().as_secs_f64() * RATE as f64) as u64;
                    let have = md.load(Ordering::Relaxed);
                    if due <= have {
                        continue;
                    }
                    let n = (due - have).min(RATE as u64) as usize;
                    out.clear();
                    out.resize(n, [0.0, 0.0]);
                    for r in readers.iter_mut() {
                        r.mix_into(&mut out);
                    }
                    let (mut pl, mut pr) = (0f32, 0f32);
                    for o in out.iter_mut() {
                        // a soft ceiling instead of hard clipping when the sources add up past full scale
                        for v in o.iter_mut() {
                            if v.abs() > 0.95 {
                                *v = v.signum() * (0.95 + 0.05 * ((v.abs() - 0.95) / 0.05).tanh());
                            }
                        }
                        pl = pl.max(o[0].abs());
                        pr = pr.max(o[1].abs());
                    }
                    for (a, v) in ms.iter().zip([pl, pr]) {
                        if v > f32::from_bits(a.load(Ordering::Relaxed)) {
                            a.store(v.to_bits(), Ordering::Relaxed);
                        }
                    }
                    let first = have;
                    md.store(have + n as u64, Ordering::Relaxed);
                    let g = sk.lock().unwrap();
                    if let Some(s) = g.as_ref() {
                        if first + n as u64 > s.first {
                            let skip = s.first.saturating_sub(first) as usize;
                            let mut bytes = Vec::with_capacity((n - skip) * 8);
                            for o in &out[skip..] {
                                bytes.extend_from_slice(&o[0].to_le_bytes());
                                bytes.extend_from_slice(&o[1].to_le_bytes());
                            }
                            // a writer that cannot keep up loses sound rather than stalling the mixer
                            if let Err(TrySendError::Full(_)) = s.tx.try_send(bytes) {}
                        }
                    }
                }
            })
            .expect("mixer thread");
        AudioEngine { mic, system, _streams: Vec::new(), stop, mixer: Some(mixer), sink, made, master, origin_us }
    }

    pub fn set_mic(&self, gain: f32, muted: bool) {
        if let Some(s) = &self.mic {
            s.set(gain, muted);
        }
    }

    pub fn set_system(&self, gain: f32, muted: bool) {
        if let Some(s) = &self.system {
            s.set(gain, muted);
        }
    }

    pub fn levels(&self) -> Levels {
        let m = [f32::from_bits(self.master[0].swap(0, Ordering::Relaxed)), f32::from_bits(self.master[1].swap(0, Ordering::Relaxed))];
        Levels {
            mic: self.mic.as_ref().map(|s| s.take_peak()),
            system: self.system.as_ref().map(|s| s.take_peak()),
            master: m,
            mic_error: self.mic.as_ref().and_then(|s| s.error.lock().unwrap().clone()),
            system_error: self.system.as_ref().and_then(|s| s.error.lock().unwrap().clone()),
        }
    }

    /// Starts sending the mix to a local TCP port that ffmpeg will connect to. Returns the port and the wall-clock
    /// time (µs) of the first frame sent. Sound made before ffmpeg connects is held (up to ~10 s).
    pub fn attach(&self) -> anyhow::Result<(u16, i64, AudioLink)> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let port = listener.local_addr()?.port();
        // 10 s of 5 ms chunks
        let (tx, rx) = sync_channel::<Vec<u8>>(2000);
        let first = self.made.load(Ordering::Relaxed);
        let t = self.origin_us + (first as f64 * 1e6 / RATE as f64) as i64;
        *self.sink.lock().unwrap() = Some(Sink { tx, first });
        let done = Arc::new(AtomicBool::new(false));
        let d2 = done.clone();
        let writer = std::thread::Builder::new().name("capture-audio-out".into()).spawn(move || write_out(listener, rx, d2))?;
        Ok((port, t, AudioLink { done, writer: Some(writer) }))
    }

    pub fn detach(&self) {
        *self.sink.lock().unwrap() = None;
    }
}

impl Drop for AudioEngine {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(m) = self.mixer.take() {
            let _ = m.join();
        }
    }
}

/// The thread feeding one ffmpeg run; ends when ffmpeg goes away or the run is stopped.
pub struct AudioLink {
    done: Arc<AtomicBool>,
    writer: Option<std::thread::JoinHandle<()>>,
}

impl AudioLink {
    pub fn close(&mut self) {
        self.done.store(true, Ordering::Relaxed);
        if let Some(w) = self.writer.take() {
            let _ = w.join();
        }
    }
}

impl Drop for AudioLink {
    fn drop(&mut self) {
        self.close();
    }
}

fn write_out(listener: TcpListener, rx: Receiver<Vec<u8>>, done: Arc<AtomicBool>) {
    let _ = listener.set_nonblocking(true);
    let deadline = Instant::now() + Duration::from_secs(20);
    let mut conn: Option<TcpStream> = None;
    while conn.is_none() {
        if done.load(Ordering::Relaxed) || Instant::now() > deadline {
            return;
        }
        match listener.accept() {
            Ok((s, _)) => conn = Some(s),
            Err(_) => std::thread::sleep(Duration::from_millis(5)),
        }
    }
    let mut s = conn.unwrap();
    let _ = s.set_nonblocking(false);
    let _ = s.set_nodelay(true);
    let _ = s.set_write_timeout(Some(Duration::from_secs(2)));
    loop {
        match rx.recv_timeout(Duration::from_millis(50)) {
            Ok(b) => {
                if s.write_all(&b).is_err() {
                    return;
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(_) => return,
        }
        if done.load(Ordering::Relaxed) {
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mixes_resamples_and_keeps_its_clock() {
        // a 44.1 kHz source running 0.1% fast, fed in 10 ms chunks: the mixer still makes 48 000 frames a second and
        // the source's buffer stays near its target instead of growing
        let src = Arc::new(Source::new(44100, 0.5, false));
        let eng = AudioEngine::with_sources(Some(src.clone()), None);
        let t0 = Instant::now();
        let mut fed = 0u64;
        let mut phase = 0f64;
        while t0.elapsed() < Duration::from_millis(1500) {
            let due = (t0.elapsed().as_secs_f64() * 44100.0 * 1.001) as u64;
            if due > fed {
                let n = (due - fed) as usize;
                let mut d = Vec::with_capacity(n);
                for _ in 0..n {
                    d.push((phase * std::f64::consts::TAU).sin() as f32 * 0.8);
                    phase += 440.0 / 44100.0;
                }
                src.push(&d, 1);
                fed += n as u64;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        let made = eng.made.load(Ordering::Relaxed) as f64;
        let secs = t0.elapsed().as_secs_f64();
        assert!((made / secs - 48000.0).abs() < 1500.0, "{} frames a second", made / secs);
        let depth = src.buf.lock().unwrap().len() as f64 / 44.1;
        assert!(depth < TARGET_MS + 40.0, "buffer {depth:.0} ms deep");
        let lv = eng.levels();
        let pk = lv.mic.unwrap();
        assert!((pk[0] - 0.4).abs() < 0.05 && (lv.master[0] - 0.4).abs() < 0.05, "peaks {pk:?} {:?}", lv.master);
    }

    #[test]
    fn folds_channels() {
        let s = Source::new(48000, 1.0, false);
        s.push(&[0.2, 0.4, 0.6], 1);
        s.push(&[0.1, 0.3], 2);
        s.push(&[0.1, 0.2, 0.4, 0.0, 0.2, 0.2], 6);
        let b = s.buf.lock().unwrap();
        assert_eq!(b[0], [0.2, 0.2]);
        assert_eq!(b[3], [0.1, 0.3]);
        // 5.1: L + (C + Ls)·0.707 ; R + (C + Rs)·0.707, no LFE
        assert!((b[4][0] - (0.1 + 0.6 * 0.707)).abs() < 1e-6 && (b[4][1] - (0.2 + 0.6 * 0.707)).abs() < 1e-6, "{:?}", b[4]);
    }
}
