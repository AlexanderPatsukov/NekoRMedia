//! Export: mixes audio in Rust, decodes every visual clip through its own ffmpeg pipe,
//! composites frames on the CPU (same math as the monitor) and pipes them to the encoder.

use crate::composite::{self, Affine, Image};
use crate::ffmpeg;
use crate::fx;
use crate::model::{db_to_gain, parse_hex, Clip, MediaItem, Project, MAX_NEST_DEPTH};
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{BufWriter, Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdout, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::time::Instant;

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Raster {
    pub width: u32,
    pub height: u32,
    /// raster pixels per natural pixel (text is rasterised above 1x for sharp scaling)
    pub pixel_ratio: f64,
    /// base64 RGBA (straight alpha)
    pub rgba: String,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ExportRequest {
    pub project: Project,
    pub output: String,
    pub range_start: f64,
    pub range_end: f64,
    pub vcodec: String, // libx264 | h264_nvenc | libx265 | hevc_nvenc | ...
    pub rate_mode: String, // crf | bitrate
    pub crf: u32,
    pub bitrate_kbps: u32,
    pub preset: String,
    pub audio_kbps: u32,
    /// clip id -> rasterised text / generator
    #[serde(default)]
    pub rasters: HashMap<String, Raster>,
    /// clip id -> processed audio file to read instead of the media (noise-reduced copies)
    #[serde(default)]
    pub audio_sources: HashMap<String, String>,
    /// integrated loudness target for the final mix (YouTube plays at -14 LUFS)
    #[serde(default)]
    pub normalize_lufs: Option<f64>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub phase: String,
    pub frame: u64,
    pub total: u64,
    pub fps: f64,
    pub eta: f64,
}

const SR: u32 = 48000;

// ---------------------------------------------------------------- audio

struct AudioReader {
    child: Child,
    out: ChildStdout,
    done: bool,
}

impl AudioReader {
    fn open(path: &str, clip: &Clip, dur_src: f64) -> anyhow::Result<Self> {
        let mut cmd = ffmpeg::ffmpeg()?;
        cmd.args(["-ss", &format!("{:.6}", clip.in_point)]).arg("-i").arg(path);
        cmd.args(["-t", &format!("{:.6}", dur_src), "-vn"]);
        let speed = clip.speed.clamp(0.1, 16.0);
        let mut filters: Vec<String> = Vec::new();
        if (speed - 1.0).abs() > 1e-6 {
            let mut chain = Vec::new();
            let mut s = speed;
            while s > 2.0 {
                chain.push("atempo=2.0".to_string());
                s /= 2.0;
            }
            while s < 0.5 {
                chain.push("atempo=0.5".to_string());
                s /= 0.5;
            }
            chain.push(format!("atempo={s:.6}"));
            filters.extend(chain);
        }
        filters.extend(audio_fx_filters(clip));
        if !filters.is_empty() {
            cmd.args(["-af", &filters.join(",")]);
        }
        cmd.args(["-ac", "2", "-ar", &SR.to_string(), "-f", "f32le", "-"]);
        cmd.stdout(Stdio::piped()).stderr(Stdio::null());
        let mut child = cmd.spawn()?;
        let out = child.stdout.take().unwrap();
        Ok(Self { child, out, done: false })
    }
    /// fills `buf` (interleaved stereo f32), zero-padding after EOF
    fn read(&mut self, buf: &mut [f32]) {
        let bytes: &mut [u8] = bytemuck_f32(buf);
        let mut off = 0;
        while !self.done && off < bytes.len() {
            match self.out.read(&mut bytes[off..]) {
                Ok(0) | Err(_) => self.done = true,
                Ok(n) => off += n,
            }
        }
        // keep whole samples only
        let whole = off / 4 * 4;
        for b in &mut bytes[whole..] {
            *b = 0;
        }
    }
}
impl Drop for AudioReader {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// How a filter chain's own time (`t`) relates to clip-local time: t = local × scale − offset.
#[derive(Clone, Copy)]
struct ChainTime {
    scale: f64,
    offset: f64,
}

/// One effect's filters, made to work only inside the effect's range: the sound is split, the effect runs on one
/// copy, and the two are crossfaded at the range's edges over RANGE_RAMP (twin of fxMix in src/fx.ts). Unchanged
/// for an effect without a range. `n` numbers the split's labels, unique in the chain.
fn ranged(filters: Vec<String>, e: &crate::model::Effect, tm: ChainTime, n: &mut usize) -> Vec<String> {
    let Some([a, b]) = e.range else { return filters };
    if filters.is_empty() {
        return filters;
    }
    let (a, b) = (a * tm.scale - tm.offset, b * tm.scale - tm.offset);
    let r = crate::model::RANGE_RAMP * tm.scale;
    let m = format!("clip((t-({a:.6}))/{r:.6}+0.5,0,1)*clip(({b:.6}-t)/{r:.6}+0.5,0,1)");
    let i = *n;
    *n += 1;
    // 64-sample frames: the volume expressions are evaluated per frame, so the crossfade is smooth
    vec![format!(
        "asplit=2[fxd{i}][fxw{i}];[fxw{i}]{},asetnsamples=n=64:p=0,volume='{m}':eval=frame[fxv{i}];\
         [fxd{i}]asetnsamples=n=64:p=0,volume='1-{m}':eval=frame[fxe{i}];[fxe{i}][fxv{i}]amix=inputs=2:normalize=0",
        filters.join(",")
    )]
}

/// ffmpeg filters for a clip's audio effects. The same parameter mapping drives the WebAudio preview (src/audiofx.ts).
pub fn audio_fx_filters(clip: &Clip) -> Vec<String> {
    let mut out = Vec::new();
    // the chain starts where the reader starts, at clip-local time in/speed (the filters run after atempo)
    let tm = ChainTime { scale: 1.0, offset: clip.in_point / clip.speed.max(1e-6) };
    let mut n = 0;
    let fx = |kind: &str| clip.fx.iter().find(|e| e.on && e.kind == kind);
    let val = |e: &crate::model::Effect, k: &str, d: f64| e.params.get(k).map(|p| p.v.first().copied().unwrap_or(d)).unwrap_or(d);
    // a fixed order, whatever the order in the clip's list (the preview's chain is fixed the same way)
    if let Some(e) = fx("voice") {
        let mut g = Vec::new();
        let hp = val(e, "highpass", 80.0);
        let presence = val(e, "presence", 3.0);
        let amount = val(e, "compress", 50.0).clamp(0.0, 100.0);
        if hp > 20.0 {
            g.push(format!("highpass=f={hp:.0}:p=2"));
        }
        if presence.abs() > 0.05 {
            g.push(format!("equalizer=f=3000:t=q:w=1.2:g={presence:.2}"));
        }
        if amount > 0.5 {
            let (thr, ratio, makeup) = compressor_params(amount);
            g.push(format!("acompressor=threshold={thr:.2}dB:ratio={ratio:.3}:attack=5:release=120:knee=6"));
            g.push(format!("volume={makeup:.2}dB"));
        }
        out.extend(ranged(g, e, tm, &mut n));
    }
    if let Some(e) = fx("hum") {
        let mut g = Vec::new();
        // mains hum: deep cuts at the frequency and its harmonics
        let (f, harmonics, q) = hum_params(val(e, "freq", 50.0), val(e, "harmonics", 4.0), val(e, "q", 30.0));
        for k in 1..=harmonics {
            g.push(format!("equalizer=f={:.1}:t=q:w={q:.2}:g={HUM_CUT}", f * k as f64));
        }
        out.extend(ranged(g, e, tm, &mut n));
    }
    if let Some(e) = fx("filter") {
        let mut g = Vec::new();
        let (lo, hi) = (val(e, "lowcut", 20.0), val(e, "highcut", 20000.0));
        if lo > 20.5 {
            g.push(format!("highpass=f={lo:.1}:p=2"));
        }
        if hi < 19999.5 {
            g.push(format!("lowpass=f={hi:.1}:p=2"));
        }
        out.extend(ranged(g, e, tm, &mut n));
    }
    if let Some(e) = fx("compressor") {
        let mut g = Vec::new();
        let thr = val(e, "threshold", -20.0).clamp(-60.0, 0.0);
        let ratio = val(e, "ratio", 4.0).clamp(1.0, 20.0);
        let attack = val(e, "attack", 10.0).clamp(0.1, 200.0);
        let release = val(e, "release", 150.0).clamp(10.0, 1000.0);
        let makeup = val(e, "makeup", 0.0).clamp(0.0, 24.0);
        g.push(format!("acompressor=threshold={thr:.2}dB:ratio={ratio:.3}:attack={attack:.2}:release={release:.1}:knee=6"));
        if makeup > 0.05 {
            g.push(format!("volume={makeup:.2}dB"));
        }
        out.extend(ranged(g, e, tm, &mut n));
    }
    if let Some(e) = fx("eq") {
        let mut g = Vec::new();
        let (lo, mid, hi) = (val(e, "low", 0.0), val(e, "mid", 0.0), val(e, "high", 0.0));
        if lo.abs() > 0.05 {
            g.push(format!("bass=f=120:g={lo:.2}:t=s:w=0.7"));
        }
        if mid.abs() > 0.05 {
            g.push(format!("equalizer=f=1000:t=q:w=0.9:g={mid:.2}"));
        }
        if hi.abs() > 0.05 {
            g.push(format!("treble=f=8000:g={hi:.2}:t=s:w=0.7"));
        }
        out.extend(ranged(g, e, tm, &mut n));
    }
    out
}

/// how deep the hum filter cuts each harmonic (dB)
pub const HUM_CUT: f64 = -40.0;

/// hum filter: base frequency (50 or 60 Hz), how many harmonics, their Q (shared with the preview)
pub fn hum_params(freq: f64, harmonics: f64, q: f64) -> (f64, u32, f64) {
    let f = if freq >= 55.0 { 60.0 } else { 50.0 };
    (f, harmonics.round().clamp(1.0, 8.0) as u32, q.clamp(5.0, 100.0))
}

/// The ffmpeg filters of a clip's repair effects (clicks, clipping, noise, sibilance), which run once over the whole
/// source into a cached copy (they are too slow, or have no Web Audio twin, to run live). Empty when it has none.
pub fn repair_filters(clip: &Clip) -> Vec<String> {
    let mut out = Vec::new();
    // the copy is the whole source: the chain's time is source seconds, clip-local time × speed
    let tm = ChainTime { scale: clip.speed.max(1e-6), offset: 0.0 };
    let mut n = 0;
    let fx = |kind: &str| clip.fx.iter().find(|e| e.on && e.kind == kind);
    let val = |e: &crate::model::Effect, k: &str, d: f64| e.params.get(k).map(|p| p.v.first().copied().unwrap_or(d)).unwrap_or(d);
    if let Some(e) = fx("declip") {
        let mut g = Vec::new();
        // a lower threshold finds more clipped stretches
        let s = val(e, "strength", 50.0).clamp(0.0, 100.0);
        g.push(format!("adeclip=t={:.1}", 25.0 - s * 0.24));
        out.extend(ranged(g, e, tm, &mut n));
    }
    if let Some(e) = fx("declick") {
        let mut g = Vec::new();
        let s = val(e, "strength", 50.0).clamp(0.0, 100.0);
        g.push(format!("adeclick=t={:.2}", 8.0 - s * 0.07));
        out.extend(ranged(g, e, tm, &mut n));
    }
    if let Some(e) = fx("denoise") {
        let mut g = Vec::new();
        let amount = val(e, "amount", 12.0).clamp(1.0, 40.0).round();
        g.push(format!("highpass=f=60,afftdn=nr={amount}:nf=-30:tn=1"));
        out.extend(ranged(g, e, tm, &mut n));
    }
    if let Some(e) = fx("deess") {
        let mut g = Vec::new();
        let s = val(e, "strength", 50.0).clamp(0.0, 100.0) / 100.0;
        g.push(format!("deesser=i={s:.2}:m={:.2}:s=o", 0.3 + 0.6 * s));
        out.extend(ranged(g, e, tm, &mut n));
    }
    out
}

/// compress amount 0..100 -> threshold dB, ratio, makeup dB (shared with the preview)
pub fn compressor_params(amount: f64) -> (f64, f64, f64) {
    let a = amount.clamp(0.0, 100.0) / 100.0;
    (-10.0 - 25.0 * a, 1.0 + 5.0 * a, 8.0 * a)
}

fn bytemuck_f32(buf: &mut [f32]) -> &mut [u8] {
    unsafe { std::slice::from_raw_parts_mut(buf.as_mut_ptr() as *mut u8, buf.len() * 4) }
}

/// One audio clip of the mix, possibly from inside nest clips.
struct AudioEntry {
    /// reader key: the nest clip ids above it and the clip id
    key: String,
    /// the clip with its timing mapped onto the root timeline (start, dur, in, speed); audio effects unchanged
    clip: Clip,
    /// the clip as it sits in its own sequence (volume keyframes and fades are evaluated there)
    own: Clip,
    /// nest clips from the root down, to map root time into the clip's sequence
    path: Vec<Clip>,
}

impl AudioEntry {
    fn gain(&self, t_root: f64) -> f64 {
        let mut t = t_root;
        for n in &self.path {
            t = n.in_point + (t - n.start) * n.speed;
        }
        let c = &self.own;
        c.props.get("volume").map(|p| db_to_gain(p.eval(c.local(t))[0])).unwrap_or(1.0) * crate::fx::fade_gain(c, t)
    }
}

/// Audible audio clips of `p` inside the window [lo, hi) (seconds of `p`), nests included recursively. Nested audio is
/// heard only while its nest clip is on screen time-wise (not during transition tails), as in the monitor's player.
fn collect_audio(p: &Project, lo: f64, hi: f64, path: &[Clip], chain: &[String], out: &mut Vec<AudioEntry>) {
    let any_solo = p.tracks.iter().any(|t| t.kind == "audio" && t.solo);
    let heard = |id: &str| p.tracks.iter().find(|t| t.id == id).map(|t| !t.muted && (!any_solo || t.solo)).unwrap_or(false);
    // sequence time -> root time, through the nest clips above (innermost first)
    let to_root = |mut t: f64| {
        for n in path.iter().rev() {
            t = n.start + (t - n.in_point) / n.speed.max(1e-6);
        }
        t
    };
    let speed_k: f64 = path.iter().map(|n| n.speed).product();
    let prefix: String = path.iter().map(|n| format!("{}/", n.id)).collect();
    for c in &p.clips {
        let (a, b) = (c.start.max(lo), c.end().min(hi));
        if b <= a + 1e-9 {
            continue;
        }
        if c.kind == "audio" && heard(&c.track_id) {
            let mut m = c.clone();
            m.in_point = c.in_point + (a - c.start) * c.speed;
            m.start = to_root(a);
            m.dur = to_root(b) - m.start;
            m.speed = c.speed * speed_k;
            out.push(AudioEntry { key: format!("{prefix}{}", c.id), clip: m, own: c.clone(), path: path.to_vec() });
        } else if c.kind == "nest" {
            let Some(seq_id) = c.seq_id.as_deref() else { continue };
            if chain.len() + 1 >= MAX_NEST_DEPTH || chain.iter().any(|s| s == seq_id) {
                continue;
            }
            let Some(sub) = p.nested(c) else { continue };
            let sub_lo = c.in_point + (a - c.start) * c.speed;
            let sub_hi = c.in_point + (b - c.start) * c.speed;
            let mut path2 = path.to_vec();
            path2.push(c.clone());
            let mut chain2 = chain.to_vec();
            chain2.push(seq_id.to_string());
            collect_audio(&sub, sub_lo, sub_hi, &path2, &chain2, out);
        }
    }
}

fn mix_audio(
    req: &ExportRequest,
    out_path: &PathBuf,
    cancel: &AtomicBool,
    progress: &dyn Fn(Progress),
) -> anyhow::Result<bool> {
    let p = &req.project;
    let media: HashMap<&str, _> = p.media.iter().map(|m| (m.id.as_str(), m)).collect();
    let mut clips: Vec<AudioEntry> = Vec::new();
    collect_audio(p, f64::NEG_INFINITY, f64::INFINITY, &[], &[], &mut clips);
    clips.retain(|e| e.clip.end() > req.range_start && e.clip.start < req.range_end);
    clips.sort_by(|a, b| a.clip.start.partial_cmp(&b.clip.start).unwrap());
    let total_s = (req.range_end - req.range_start).max(0.0);
    let total_samples = (total_s * SR as f64).ceil() as u64;
    let mut file = BufWriter::new(std::fs::File::create(out_path)?);
    if clips.is_empty() {
        return Ok(false);
    }
    let block = SR as usize / 10; // 100 ms
    let mut mix = vec![0f32; block * 2];
    let mut tmp = vec![0f32; block * 2];
    let mut readers: HashMap<String, AudioReader> = HashMap::new();
    // each reader's reverb, echo… (src/audiodsp.rs), run on what it reads
    let mut dsps: HashMap<String, crate::audiodsp::Dsp> = HashMap::new();
    let mut pos: u64 = 0;
    while pos < total_samples {
        if cancel.load(Ordering::Relaxed) {
            anyhow::bail!("cancelled");
        }
        let n = ((total_samples - pos) as usize).min(block);
        mix[..n * 2].iter_mut().for_each(|s| *s = 0.0);
        let t0 = req.range_start + pos as f64 / SR as f64;
        let t1 = t0 + n as f64 / SR as f64;
        for e in &clips {
            let c = &e.clip;
            if c.end() <= t0 || c.start >= t1 {
                continue;
            }
            let Some(m) = c.media_id.as_deref().and_then(|id| media.get(id)) else { continue };
            if !readers.contains_key(&e.key) {
                // start the clip where the export range or the clip begins
                let skip = (t0 - c.start).max(0.0);
                let mut cc = c.clone();
                cc.in_point += skip * c.speed;
                let dur_src = (c.dur - skip) * c.speed;
                let src = req.audio_sources.get(&c.id).map(|s| s.as_str()).unwrap_or(m.path.as_str());
                match AudioReader::open(src, &cc, dur_src) {
                    Ok(r) => {
                        readers.insert(e.key.clone(), r);
                        if let Some(d) = crate::audiodsp::Dsp::new(c, SR as f32) {
                            dsps.insert(e.key.clone(), d);
                        }
                    }
                    Err(_) => continue,
                }
            }
            let r = readers.get_mut(&e.key).unwrap();
            // part of this block covered by the clip
            let s0 = (((c.start - t0) * SR as f64).round().max(0.0) as usize).min(n);
            let s1 = (((c.end() - t0) * SR as f64).round().max(0.0) as usize).min(n);
            if s1 <= s0 {
                continue;
            }
            let len = s1 - s0;
            r.read(&mut tmp[..len * 2]);
            if let Some(d) = dsps.get_mut(&e.key) {
                d.process(&mut tmp[..len * 2], c.local(t0 + s0 as f64 / SR as f64));
            }
            let mut gain = 1.0f32;
            for i in 0..len {
                // evaluate gain every 64 samples (smooth enough, cheap)
                if i % 64 == 0 {
                    gain = e.gain(t0 + (s0 + i) as f64 / SR as f64) as f32;
                }
                mix[(s0 + i) * 2] += tmp[i * 2] * gain;
                mix[(s0 + i) * 2 + 1] += tmp[i * 2 + 1] * gain;
            }
        }
        readers.retain(|id, _| clips.iter().any(|e| &e.key == id && e.clip.end() > t1));
        dsps.retain(|id, _| readers.contains_key(id));
        for s in &mut mix[..n * 2] {
            *s = s.clamp(-1.0, 1.0);
        }
        file.write_all(bytemuck_f32(&mut mix[..n * 2]))?;
        pos += n as u64;
        if pos % (SR as u64 * 5) < block as u64 {
            progress(Progress {
                phase: "audio".into(),
                frame: pos,
                total: total_samples,
                fps: 0.0,
                eta: 0.0,
            });
        }
    }
    file.flush()?;
    Ok(true)
}


// ---------------------------------------------------------------- video sources

struct VideoReader {
    child: Child,
    out: ChildStdout,
    w: u32,
    h: u32,
    /// decoded pixels per natural pixel
    scale: f64,
    frame: Vec<u8>,
    index: i64,
    /// timeline frame (relative to clip start) of the reader's first decoded frame
    base: i64,
    eof: bool,
}

impl VideoReader {
    fn open(path: &str, clip: &Clip, skip: f64, tail: f64, natural: (u32, u32), seq_fps: f64, seq: (u32, u32)) -> anyhow::Result<Self> {
        // decode only as many pixels as the clip ever shows
        let need = clip.max_scale();
        let fit = (seq.0 as f64 / natural.0.max(1) as f64).max(seq.1 as f64 / natural.1.max(1) as f64) * 1.25;
        let scale = need.max(0.05).min(1.0).min(fit.max(need)).min(1.0);
        let w = (((natural.0 as f64) * scale).round() as u32).max(2) / 2 * 2;
        let h = (((natural.1 as f64) * scale).round() as u32).max(2) / 2 * 2;
        let speed = clip.speed.clamp(0.05, 32.0);
        let start_src = clip.in_point + skip * speed;
        let dur_src = (clip.dur - skip + tail) * speed + 1.0 / seq_fps;
        let mut cmd = ffmpeg::ffmpeg()?;
        cmd.args(["-ss", &format!("{start_src:.6}")]).arg("-i").arg(path);
        cmd.args(["-t", &format!("{dur_src:.6}"), "-an"]);
        // an untagged HD clip is read as BT.709, as the preview shows it (ffmpeg alone would take BT.601)
        let m = ffmpeg::source_matrix(path, natural.1);
        let vf = format!(
            "setpts=(PTS-STARTPTS)/{speed:.6},fps={seq_fps:.6},scale={w}:{h}:flags=bicubic:in_color_matrix={m},format=rgba"
        );
        cmd.args(["-vf", &vf, "-f", "rawvideo", "-pix_fmt", "rgba", "-"]);
        cmd.stdout(Stdio::piped()).stderr(Stdio::null());
        let mut child = cmd.spawn()?;
        let out = child.stdout.take().unwrap();
        Ok(Self { child, out, w, h, scale: w as f64 / natural.0.max(1) as f64, frame: vec![0; (w * h * 4) as usize], index: -1, base: (skip * seq_fps).round() as i64, eof: false })
    }

    /// Advance to frame `k` (clip-local, at sequence fps). Holds the last frame at EOF.
    fn seek_to(&mut self, k: i64) {
        while self.index < k && !self.eof {
            let mut off = 0;
            let len = self.frame.len();
            let mut next = std::mem::take(&mut self.frame);
            while off < len {
                match self.out.read(&mut next[off..]) {
                    Ok(0) | Err(_) => {
                        self.eof = true;
                        break;
                    }
                    Ok(n) => off += n,
                }
            }
            if off == len {
                self.index += 1;
                self.frame = next;
            } else {
                // EOF mid-frame: the tail is stale, but the frame stays usable as a hold frame
                if self.index < 0 {
                    next.iter_mut().for_each(|b| *b = 0);
                }
                self.frame = next;
            }
        }
    }
}
impl Drop for VideoReader {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct Still {
    data: Vec<u8>,
    w: u32,
    h: u32,
    ratio: f64,
    opaque: bool,
}

fn decode_still(path: &str) -> anyhow::Result<Still> {
    let info = crate::media::probe(path)?;
    let out = ffmpeg::ffmpeg()?
        .arg("-i")
        .arg(path)
        .args(["-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "-"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()?;
    let need = (info.width * info.height * 4) as usize;
    if out.stdout.len() < need {
        anyhow::bail!("could not decode image {path}");
    }
    let data = out.stdout[..need].to_vec();
    let opaque = data.chunks_exact(4).all(|p| p[3] == 255);
    Ok(Still { data, w: info.width, h: info.height, ratio: 1.0, opaque })
}

// ---------------------------------------------------------------- main export

/// Frame colour metadata for BT.709 SDR (the encoder writes it into the stream).
pub const BT709_TAGS: &str = "setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv";

pub fn run(req: ExportRequest, cancel: Arc<AtomicBool>, progress: impl Fn(Progress) + Send + Sync) -> anyhow::Result<()> {
    let p = &req.project;
    let (w, h) = (p.seq.width / 2 * 2, p.seq.height / 2 * 2);
    let fps = p.seq.fps.max(1.0);
    let total = ((req.range_end - req.range_start) * fps).round().max(1.0) as u64;
    let tmp_dir = std::env::temp_dir().join(format!("nekovideo_export_{}", std::process::id()));
    std::fs::create_dir_all(&tmp_dir)?;
    let audio_path = tmp_dir.join("mix.f32");

    let has_audio = mix_audio(&req, &audio_path, &cancel, &progress)?;
    // loudness normalisation: measure the mix, then gain + a true-peak limiter in the encoder
    let mut audio_filter: Option<String> = None;
    if has_audio {
        if let Some(target) = req.normalize_lufs {
            progress(Progress { phase: "loudness".into(), frame: 0, total: 1, fps: 0.0, eta: 0.0 });
            let l = crate::audio::loudness_of_mix(&audio_path, SR)?;
            if l.integrated > -69.0 {
                let gain = (target - l.integrated).clamp(-30.0, 30.0);
                audio_filter = Some(format!("volume={gain:.2}dB,alimiter=limit=0.891:attack=5:release=60:level=0"));
            }
        }
    }

    // encoder
    let mut enc = ffmpeg::ffmpeg()?;
    enc.arg("-y");
    enc.args(["-f", "rawvideo", "-pix_fmt", "rgba", "-s", &format!("{w}x{h}"), "-r", &format!("{fps:.6}"), "-i", "-"]);
    if has_audio {
        enc.args(["-f", "f32le", "-ar", &SR.to_string(), "-ac", "2", "-i"]).arg(&audio_path);
    }
    enc.args(["-map", "0:v"]);
    if has_audio {
        enc.args(["-map", "1:a"]);
    }
    enc.args(["-c:v", &req.vcodec]);
    let v = req.vcodec.as_str();
    let hw = v.contains("nvenc") || v.contains("qsv") || v.contains("amf");
    // RGB -> YUV with the BT.709 matrix, and say so in the stream: players and YouTube assume BT.709 for HD, so an
    // untagged BT.601 conversion (ffmpeg's default) would shift colours slightly
    let pix = if v == "prores_ks" { "yuv422p10le" } else { "yuv420p" };
    enc.args(["-vf", &format!("scale=out_color_matrix=bt709:out_range=tv,format={pix},{BT709_TAGS}")]);
    if v == "prores_ks" {
        enc.args(["-profile:v", "3", "-pix_fmt", "yuv422p10le"]);
    } else {
        enc.args(["-pix_fmt", "yuv420p"]);
        if !req.preset.is_empty() {
            let preset = if v.contains("nvenc") {
                match req.preset.as_str() {
                    "ultrafast" | "superfast" | "veryfast" => "p2",
                    "faster" | "fast" => "p4",
                    "medium" => "p5",
                    _ => "p7",
                }
                .to_string()
            } else if v.contains("amf") {
                "quality".to_string()
            } else {
                req.preset.clone()
            };
            if !v.contains("amf") {
                enc.args(["-preset", &preset]);
            }
        }
        if req.rate_mode == "bitrate" {
            let b = format!("{}k", req.bitrate_kbps);
            let maxr = format!("{}k", req.bitrate_kbps * 3 / 2);
            let buf = format!("{}k", req.bitrate_kbps * 2);
            enc.args(["-b:v", &b, "-maxrate", &maxr, "-bufsize", &buf]);
        } else if hw {
            if v.contains("nvenc") {
                enc.args(["-rc", "vbr", "-cq", &req.crf.to_string(), "-b:v", "0"]);
            } else if v.contains("qsv") {
                enc.args(["-global_quality", &req.crf.to_string()]);
            } else {
                enc.args(["-rc", "cqp", "-qp_i", &req.crf.to_string(), "-qp_p", &req.crf.to_string()]);
            }
        } else {
            enc.args(["-crf", &req.crf.to_string()]);
        }
        if v.contains("265") || v.contains("hevc") {
            enc.args(["-tag:v", "hvc1"]);
        }
        // closed GOP of ~half a second helps YouTube's ingest
        enc.args(["-g", &((fps / 2.0).round() as u32 * 2).max(2).to_string(), "-bf", "2"]);
    }
    if let Some(f) = &audio_filter {
        enc.args(["-af", f]);
    }
    if has_audio {
        let ab = format!("{}k", req.audio_kbps.max(96));
        enc.args(["-c:a", "aac", "-b:a", &ab]);
    }
    if req.output.to_lowercase().ends_with(".mp4") || req.output.to_lowercase().ends_with(".mov") {
        enc.args(["-movflags", "+faststart"]);
    }
    enc.arg(&req.output);
    enc.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::piped());
    let mut encoder = enc.spawn()?;
    let mut stdin = encoder.stdin.take().unwrap();
    let mut stderr = encoder.stderr.take().unwrap();
    let err_thread = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = stderr.read_to_string(&mut s);
        s
    });

    // writer thread so compositing overlaps encoding
    let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(3);
    let (back_tx, back_rx) = mpsc::channel::<Vec<u8>>();
    let writer = std::thread::spawn(move || -> std::io::Result<()> {
        for frame in rx {
            stdin.write_all(&frame)?;
            let _ = back_tx.send(frame);
        }
        drop(stdin);
        Ok(())
    });

    let mut renderer = FrameRenderer::new(p, &req.rasters)?;
    let started = Instant::now();
    let mut result: anyhow::Result<()> = Ok(());
    for f in 0..total {
        if cancel.load(Ordering::Relaxed) {
            result = Err(anyhow::anyhow!("cancelled"));
            break;
        }
        let t = req.range_start + f as f64 / fps;
        let mut canvas = back_rx.try_recv().unwrap_or_else(|_| vec![0u8; (w * h * 4) as usize]);
        if let Err(e) = renderer.render(t, &mut canvas) {
            result = Err(e);
        }
        if result.is_err() {
            break;
        }
        if tx.send(canvas).is_err() {
            result = Err(anyhow::anyhow!("encoder stopped"));
            break;
        }
        if f % 5 == 0 || f + 1 == total {
            let el = started.elapsed().as_secs_f64().max(1e-3);
            let rate = (f + 1) as f64 / el;
            progress(Progress {
                phase: "video".into(),
                frame: f + 1,
                total,
                fps: rate,
                eta: (total - f - 1) as f64 / rate.max(1e-3),
            });
        }
    }
    drop(tx);
    drop(renderer);
    let _ = writer.join();
    if result.is_err() {
        let _ = encoder.kill();
    }
    let status = encoder.wait()?;
    let err = err_thread.join().unwrap_or_default();
    let _ = std::fs::remove_dir_all(&tmp_dir);
    result?;
    if !status.success() {
        anyhow::bail!("encoder failed: {}", err.trim());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const S1: &str = r##"{"id":"s1","trackId":"v1","kind":"solid","color":"#c03020","start":0,"in":0,"dur":3,"speed":1,"props":{}}"##;

    fn layers(t2: &str, t3: &str, start: f64) -> (String, String) {
        let s2 = format!(
            r##"{{"id":"s2","trackId":"{t2}","kind":"solid","color":"#2050e0","size":[140,90],"start":{start},"in":0,"dur":2,"speed":1,
              "props":{{"position":{{"v":[120,70]}},"rotation":{{"v":[20]}},"opacity":{{"v":[70]}}}},
              "fx":[{{"type":"frame","on":true,"params":{{"radius":{{"v":[20]}},"border":{{"v":[4]}},"color":{{"v":[255,255,255]}}}}}}]}}"##
        );
        let s3 = format!(
            r##"{{"id":"s3","trackId":"{t3}","kind":"solid","color":"#20c060","size":[90,60],"start":{start},"in":0,"dur":2,"speed":1,
              "props":{{"position":{{"v":[200,110]}},"scale":{{"v":[100],"anim":true,"keys":[{{"t":0,"v":[80],"interp":"linear"}},{{"t":2,"v":[140],"interp":"linear"}}]}}}}}}"##
        );
        (s2, s3)
    }

    fn render(json: &str, t: f64) -> Vec<u8> {
        let p: Project = serde_json::from_str(json).expect("project json");
        let mut r = FrameRenderer::new(&p, &HashMap::new()).unwrap();
        let (w, h) = r.size();
        let mut canvas = vec![0u8; (w * h * 4) as usize];
        r.render(t, &mut canvas).unwrap();
        canvas
    }

    const HEAD: &str = r##""seq":{"width":320,"height":180,"fps":30,"background":"#000000"},"media":[],
        "tracks":[{"id":"v3","kind":"video"},{"id":"v2","kind":"video"},{"id":"v1","kind":"video"}]"##;

    /// Nesting clips keeps the picture: the sub-sequence renders transparent and is drawn as one layer.
    #[test]
    fn nest_matches_flat() {
        let (s2, s3) = layers("v2", "v3", 0.5);
        let flat = format!(r##"{{{HEAD},"clips":[{S1},{s2},{s3}]}}"##);
        let (n2, n3) = layers("n2", "n3", 0.0);
        let nested = format!(
            r##"{{{HEAD},"clips":[{S1},{{"id":"N","trackId":"v2","kind":"nest","seqId":"q1","start":0.5,"in":0,"dur":2,"speed":1,"props":{{}}}}],
              "sequences":[{{"id":"q1","tracks":[{{"id":"n3","kind":"video"}},{{"id":"n2","kind":"video"}},{{"id":"n1","kind":"video"}}],"clips":[{n2},{n3}]}}]}}"##
        );
        for t in [0.2, 0.9, 1.7] {
            let (a, b) = (render(&flat, t), render(&nested, t));
            let mut max = 0u8;
            let mut sum = 0u64;
            for (x, y) in a.iter().zip(&b) {
                let d = x.abs_diff(*y);
                max = max.max(d);
                sum += d as u64;
            }
            let mean = sum as f64 / a.len() as f64;
            // premultiplied u8 storage in the nested canvas rounds a little; 2-3 of 255 is invisible
            assert!(max <= 3 && mean < 0.5, "t={t}: max {max}, mean {mean}");
        }
        // the nest really drew something (not two empty frames)
        let a = render(&nested, 0.9);
        assert!(a.chunks_exact(4).any(|p| p[2] > 150 && p[0] < 150), "the blue layer is missing");
    }

    /// A nested timeline with its own (larger) frame renders at that size and is scaled like any layer.
    #[test]
    fn nest_with_own_frame_size() {
        let flat = format!(
            r##"{{{HEAD},"clips":[{S1},{{"id":"b","trackId":"v2","kind":"solid","color":"#2050e0","size":[100,50],"start":0,"in":0,"dur":2,"speed":1,
              "props":{{"position":{{"v":[100,60]}}}}}}]}}"##
        );
        // 640x360 timeline: the same box at twice the size, shown at 50%
        let nested = format!(
            r##"{{{HEAD},"clips":[{S1},{{"id":"N","trackId":"v2","kind":"nest","seqId":"q1","start":0,"in":0,"dur":2,"speed":1,
              "props":{{"scale":{{"v":[50]}}}}}}],
              "sequences":[{{"id":"q1","seq":{{"width":640,"height":360,"fps":30}},"tracks":[{{"id":"n1","kind":"video"}}],
                "clips":[{{"id":"b","trackId":"n1","kind":"solid","color":"#2050e0","size":[200,100],"start":0,"in":0,"dur":2,"speed":1,
                  "props":{{"position":{{"v":[200,120]}}}}}}]}}]}}"##
        );
        let (a, b) = (render(&flat, 0.5), render(&nested, 0.5));
        let sum: u64 = a.iter().zip(&b).map(|(x, y)| x.abs_diff(*y) as u64).sum();
        let mean = sum as f64 / a.len() as f64;
        // only the box edges may differ (resampling)
        assert!(mean < 0.5, "mean {mean}");
        let px = |c: &[u8], x: usize, y: usize| c[(y * 320 + x) * 4..(y * 320 + x) * 4 + 3].to_vec();
        assert_eq!(px(&b, 100, 60), px(&a, 100, 60));
        assert!(px(&b, 100, 60)[2] > 150, "the box is missing");
    }

    /// A sequence that contains itself stops at the depth limit instead of recursing forever.
    #[test]
    fn nest_cycle_is_cut() {
        let json = format!(
            r##"{{{HEAD},"clips":[{S1},{{"id":"N","trackId":"v2","kind":"nest","seqId":"q1","start":0,"in":0,"dur":2,"speed":1,"props":{{}}}}],
              "sequences":[{{"id":"q1","tracks":[{{"id":"n1","kind":"video"}}],"clips":[{{"id":"M","trackId":"n1","kind":"nest","seqId":"q1","start":0,"in":0,"dur":2,"speed":1,"props":{{}}}}]}}]}}"##
        );
        render(&json, 0.5);
    }

    /// Audio inside a trimmed, moved nest lands on the parent timeline at the right place and source offset.
    #[test]
    fn nested_audio_is_mapped() {
        let json = format!(
            r##"{{{HEAD},"clips":[{{"id":"N","trackId":"v2","kind":"nest","seqId":"q1","start":2,"in":1,"dur":2,"speed":1,"props":{{}}}}],
              "sequences":[{{"id":"q1","tracks":[{{"id":"a1","kind":"audio"}},{{"id":"a2","kind":"audio","muted":true}}],"clips":[
                {{"id":"A","trackId":"a1","kind":"audio","mediaId":"m","start":0,"in":0.5,"dur":5,"speed":1,"props":{{}},"fadeIn":2}},
                {{"id":"B","trackId":"a2","kind":"audio","mediaId":"m","start":0,"in":0,"dur":5,"speed":1,"props":{{}}}}]}}]}}"##
        );
        let p: Project = serde_json::from_str(&json).unwrap();
        let mut out = Vec::new();
        collect_audio(&p, f64::NEG_INFINITY, f64::INFINITY, &[], &[], &mut out);
        assert_eq!(out.len(), 1, "muted nested track must stay silent");
        let e = &out[0];
        assert_eq!(e.key, "N/A");
        assert!((e.clip.start - 2.0).abs() < 1e-9 && (e.clip.dur - 2.0).abs() < 1e-9, "{} {}", e.clip.start, e.clip.dur);
        assert!((e.clip.in_point - 1.5).abs() < 1e-9, "{}", e.clip.in_point);
        // root 2.0 = nested 1.0: half way through the clip's 2 s fade-in
        assert!((e.gain(2.0) - 0.5).abs() < 1e-9, "{}", e.gain(2.0));
    }

    /// End-to-end render. Set NV_TEST_MEDIA to a folder with gameplay.mp4, facecam.mkv and overlay.png.
    #[test]
    fn renders_keyframed_project() {
        let Ok(dir) = std::env::var("NV_TEST_MEDIA") else { return };
        let p = |f: &str| std::path::Path::new(&dir).join(f).to_string_lossy().replace('\\', "/");
        let json = format!(
            r##"{{
          "seq": {{"width": 1280, "height": 720, "fps": 30, "background": "#000000"}},
          "media": [
            {{"id":"m1","path":"{g}","kind":"video","width":1920,"height":1080,"duration":12,"hasAudio":true,"hasVideo":true}},
            {{"id":"m2","path":"{f}","kind":"video","width":1280,"height":720,"duration":8,"hasAudio":true,"hasVideo":true}},
            {{"id":"m3","path":"{o}","kind":"image","width":800,"height":400}}
          ],
          "tracks": [{{"id":"v2","kind":"video"}},{{"id":"v1","kind":"video"}},{{"id":"a1","kind":"audio"}}],
          "clips": [
            {{"id":"c1","trackId":"v1","kind":"video","mediaId":"m1","start":0,"in":1,"dur":4,"speed":1,"fadeIn":0.5,
              "props":{{"scale":{{"v":[66.67],"anim":false,"keys":[]}}}},
              "fx":[{{"type":"color","on":true,"params":{{"exposure":{{"v":[0.3]}},"contrast":{{"v":[20]}},"saturation":{{"v":[140]}},"temperature":{{"v":[30]}},"tint":{{"v":[0]}},"hue":{{"v":[0]}}}}}},
                    {{"type":"vignette","on":true,"params":{{"amount":{{"v":[70]}},"size":{{"v":[40]}},"softness":{{"v":[60]}}}}}},
                    {{"type":"shake","on":true,"params":{{"amount":{{"v":[15]}},"rotation":{{"v":[1]}},"speed":{{"v":[6]}}}}}}]}},
            {{"id":"c5","trackId":"v1","kind":"video","mediaId":"m2","start":4,"in":0,"dur":2,"speed":1,
              "props":{{"scale":{{"v":[100],"anim":false,"keys":[]}}}},
              "fx":[{{"type":"blur","on":true,"params":{{"radius":{{"v":[6]}}}}}}]}},
            {{"id":"c2","trackId":"v2","kind":"video","mediaId":"m2","start":1,"in":0,"dur":3,"speed":2,
              "fx":[{{"type":"frame","on":true,"params":{{"radius":{{"v":[120]}},"border":{{"v":[12]}},"color":{{"v":[255,255,255]}}}}}},
                    {{"type":"chromakey","on":true,"params":{{"key":{{"v":[0,0,192]}},"similarity":{{"v":[30]}},"smoothness":{{"v":[10]}},"spill":{{"v":[50]}}}}}}],
              "props":{{"scale":{{"v":[30],"anim":false,"keys":[]}},
                       "position":{{"v":[0,0],"anim":true,"keys":[
                          {{"t":0,"v":[200,200],"interp":"ease"}},{{"t":3,"v":[1080,520],"interp":"linear"}}]}},
                       "rotation":{{"v":[15],"anim":false,"keys":[]}}}}}},
            {{"id":"c3","trackId":"v2","kind":"image","mediaId":"m3","start":0,"in":0,"dur":1,"speed":1,
              "props":{{"opacity":{{"v":[50],"anim":false,"keys":[]}},"scale":{{"v":[50],"anim":false,"keys":[]}}}}}},
            {{"id":"c4","trackId":"a1","kind":"audio","mediaId":"m1","start":0,"in":1,"dur":4,"speed":1,
              "props":{{"volume":{{"v":[0],"anim":true,"keys":[{{"t":1,"v":[0],"interp":"linear"}},{{"t":5,"v":[-60],"interp":"linear"}}]}}}}}}
          ],
          "transitions": [{{"kind":"wipeLeft","dur":1,"outClip":"c1","inClip":"c5"}}]
        }}"##,
            g = p("gameplay.mp4"),
            f = p("facecam.mkv"),
            o = p("overlay.png")
        );
        let project: Project = serde_json::from_str(&json).expect("project json");
        let out = std::path::Path::new(&dir).join("export_test.mp4");
        let req = ExportRequest {
            project,
            output: out.to_string_lossy().to_string(),
            range_start: 0.0,
            range_end: 6.0,
            vcodec: "libx264".into(),
            rate_mode: "crf".into(),
            crf: 20,
            bitrate_kbps: 0,
            preset: "veryfast".into(),
            audio_kbps: 192,
            rasters: HashMap::new(),
            audio_sources: HashMap::new(),
            normalize_lufs: Some(-14.0),
        };
        let t0 = Instant::now();
        run(req, Arc::new(AtomicBool::new(false)), |_| {}).expect("export");
        eprintln!("rendered 120 frames in {:.2}s", t0.elapsed().as_secs_f64());
        let info = crate::media::probe(&out.to_string_lossy()).expect("probe output");
        assert_eq!((info.width, info.height), (1280, 720));
        assert!(info.has_audio);
        assert!((info.duration - 6.0).abs() < 0.15, "duration {}", info.duration);
        // a still for thumbnails
        let still = std::path::Path::new(&dir).join("still_test.jpg");
        render_still(&serde_json::from_str::<Project>(&json).unwrap(), &HashMap::new(), 4.2, &still.to_string_lossy(), 2 * 1024 * 1024).expect("still");
        assert!(std::fs::metadata(&still).map(|m| m.len() > 1000).unwrap_or(false));
    }
}

// ---------------------------------------------------------------- frame renderer (export + stills)

pub struct FrameRenderer {
    p: Arc<Project>,
    readers: HashMap<String, VideoReader>,
    stills: HashMap<String, Still>,
    /// shared with nested renderers (text inside nests is rasterised by the UI too)
    rasters: Arc<HashMap<String, Still>>,
    /// nest clip id -> renderer of its sub-sequence (one per clip, so two clips of one sequence keep their own decoders)
    nests: HashMap<String, FrameRenderer>,
    /// sequence ids from the root down to this renderer (stops a sequence that contains itself)
    chain: Vec<String>,
    /// a nested sequence: renders onto a transparent, premultiplied canvas
    nested: bool,
    w: u32,
    h: u32,
    fps: f64,
    bg: [u8; 4],
}

impl FrameRenderer {
    pub fn new(p: &Project, rasters_in: &HashMap<String, Raster>) -> anyhow::Result<Self> {
        let mut rasters = HashMap::new();
        for (id, r) in rasters_in {
            let data = base64::engine::general_purpose::STANDARD.decode(&r.rgba)?;
            if data.len() as u64 == r.width as u64 * r.height as u64 * 4 {
                rasters.insert(id.clone(), Still { data, w: r.width, h: r.height, ratio: r.pixel_ratio.max(0.01), opaque: false });
            }
        }
        Ok(Self::with(Arc::new(p.clone()), Arc::new(rasters), Vec::new(), false))
    }

    fn with(p: Arc<Project>, rasters: Arc<HashMap<String, Still>>, chain: Vec<String>, nested: bool) -> Self {
        let (w, h, fps, bg) = (p.seq.width / 2 * 2, p.seq.height / 2 * 2, p.seq.fps.max(1.0), parse_hex(&p.seq.background));
        Self { p, readers: HashMap::new(), stills: HashMap::new(), rasters, nests: HashMap::new(), chain, nested, w, h, fps, bg }
    }

    pub fn size(&self) -> (u32, u32) {
        (self.w, self.h)
    }

    /// Composites the frame at `t` (seconds of this renderer's sequence). The root canvas is opaque; a nested one is
    /// transparent and premultiplied (twin: GLRenderer.beginOffscreen in gl.ts).
    pub fn render(&mut self, t: f64, canvas: &mut [u8]) -> anyhow::Result<()> {
        let (w, h, fps) = (self.w, self.h, self.fps);
        let p = self.p.clone();
        composite::fill(canvas, if self.nested { [0, 0, 0, 0] } else { self.bg });
        let wins = fx::windows(&p);
        let media: HashMap<&str, &MediaItem> = p.media.iter().map(|m| (m.id.as_str(), m)).collect();
        let plan = fx::plan_frame(&p, &wins, t);
        for d in &plan {
            let c = d.clip;
            // adjustment layer: its source is everything composited below it so far; a nest: its sub-frame
            let mut snapshot: Vec<u8> = Vec::new();
            // a nest's frame is its own timeline's size
            let (mut sw, mut sh) = (w, h);
            if c.kind == "adjust" {
                if d.fx.is_empty() && c.props.is_empty() && d.tx.opacity >= 1.0 && d.tx.scale == 1.0 && d.tx.dx == 0.0 && d.tx.dy == 0.0 {
                    continue;
                }
                snapshot = canvas.to_vec();
                if self.nested {
                    composite::unpremultiply(&mut snapshot);
                }
            } else if c.kind == "nest" {
                let Some(seq_id) = c.seq_id.as_deref() else { continue };
                if self.chain.len() + 1 >= MAX_NEST_DEPTH || self.chain.iter().any(|s| s == seq_id) {
                    continue;
                }
                if c.transform(c.local(d.t), &p.seq, (w as f64, h as f64)).opacity * d.tx.opacity <= 0.0 {
                    continue;
                }
                if !self.nests.contains_key(&c.id) {
                    let Some(sub) = p.nested(c) else { continue };
                    let mut chain = self.chain.clone();
                    chain.push(seq_id.to_string());
                    self.nests.insert(c.id.clone(), FrameRenderer::with(Arc::new(sub), self.rasters.clone(), chain, true));
                }
                // the clip's local time, as the monitor's planFrame srcTime
                let sub_t = (c.in_point + (t - c.start) * c.speed).max(0.0);
                let sub = self.nests.get_mut(&c.id).unwrap();
                (sw, sh) = sub.size();
                snapshot = vec![0u8; (sw * sh * 4) as usize];
                sub.render(sub_t, &mut snapshot)?;
                composite::unpremultiply(&mut snapshot);
            }
            // source pixels, natural size and decoded-pixels-per-natural-pixel
            let (data, iw, ih, natural, scale, opaque): (&[u8], u32, u32, (f64, f64), f64, bool) = match c.kind.as_str() {
                "adjust" => (&snapshot, w, h, (w as f64, h as f64), 1.0, !self.nested),
                "nest" => (&snapshot, sw, sh, (sw as f64, sh as f64), 1.0, false),
                "video" => {
                    let Some(m) = c.media_id.as_deref().and_then(|id| media.get(id)) else { continue };
                    if !self.readers.contains_key(&c.id) {
                        let (_, after) = fx::extension(&wins, c);
                        let skip = (t - c.start).max(0.0);
                        let r = VideoReader::open(&m.path, c, skip, after, (m.width, m.height), fps, (w, h))?;
                        self.readers.insert(c.id.clone(), r);
                    }
                    let r = self.readers.get_mut(&c.id).unwrap();
                    // before the clip (incoming side of a transition) this holds the first frame
                    let k = ((t - c.start) * fps).round() as i64 - r.base;
                    r.seek_to(k.max(0));
                    (&r.frame, r.w, r.h, (m.width as f64, m.height as f64), r.scale, true)
                }
                "image" => {
                    let Some(m) = c.media_id.as_deref().and_then(|id| media.get(id)) else { continue };
                    if !self.stills.contains_key(&m.id) {
                        match decode_still(&m.path) {
                            Ok(s) => {
                                self.stills.insert(m.id.clone(), s);
                            }
                            Err(_) => continue,
                        }
                    }
                    let s = &self.stills[&m.id];
                    (&s.data, s.w, s.h, (s.w as f64, s.h as f64), 1.0, s.opaque)
                }
                "solid" => {
                    if !self.stills.contains_key(&c.id) {
                        let col = parse_hex(c.color.as_deref().unwrap_or("#ffffff"));
                        let (sw, sh) = c.size.map(|s| (s[0].round().max(1.0) as u32, s[1].round().max(1.0) as u32)).unwrap_or((w, h));
                        let mut data = vec![0u8; (sw * sh * 4) as usize];
                        composite::fill(&mut data, col);
                        self.stills.insert(c.id.clone(), Still { data, w: sw, h: sh, ratio: 1.0, opaque: col[3] == 255 });
                    }
                    let s = &self.stills[&c.id];
                    (&s.data, s.w, s.h, (s.w as f64, s.h as f64), 1.0, s.opaque)
                }
                "text" => {
                    let Some(s) = self.rasters.get(&c.id) else { continue };
                    (&s.data, s.w, s.h, (s.w as f64 / s.ratio, s.h as f64 / s.ratio), s.ratio, false)
                }
                _ => continue,
            };
            let tr = c.transform(c.local(d.t), &p.seq, natural);
            let (sdx, sdy, srot) = fx::shake(&d.fx, d.t);
            let mut mtx = Affine::layer((tr.pos.0 + sdx, tr.pos.1 + sdy), tr.scale, tr.rotation + srot, tr.anchor, scale);
            let k = d.tx.scale;
            if k != 1.0 || d.tx.dx != 0.0 || d.tx.dy != 0.0 {
                let (cx, cy) = (p.seq.width as f64 / 2.0, p.seq.height as f64 / 2.0);
                mtx.a *= k;
                mtx.b *= k;
                mtx.c *= k;
                mtx.d *= k;
                mtx.e = cx + (mtx.e - cx) * k + d.tx.dx;
                mtx.f = cy + (mtx.f - cy) * k + d.tx.dy;
            }
            let opacity = (tr.opacity * d.tx.opacity) as f32;
            if opacity <= 0.0 {
                continue;
            }
            let blend = composite::Blend::parse(c.blend.as_deref());
            if fx::needs_pixels(&d.fx, &d.tx) {
                let processed = fx::apply(data, iw, ih, natural, scale, &d.fx, &d.tx);
                let img = Image { data: &processed, w: iw, h: ih, opaque: false };
                composite::draw_blend(canvas, w, h, &img, mtx, opacity, d.tx.mask, blend);
            } else {
                let img = Image { data, w: iw, h: ih, opaque };
                composite::draw_blend(canvas, w, h, &img, mtx, opacity, d.tx.mask, blend);
            }
        }
        // drop decoders (and nested renderers) of clips that are past, including their transition tails
        let alive = |id: &str| p.clips.iter().any(|c| c.id == id && c.end() + fx::extension(&wins, c).1 > t);
        self.readers.retain(|id, _| alive(id));
        self.nests.retain(|id, _| alive(id));
        Ok(())
    }
}

/// Renders one frame to a PNG or JPEG file. JPEGs are kept under `max_bytes` (YouTube thumbnails: 2 MB).
pub fn render_still(project: &Project, rasters: &HashMap<String, Raster>, t: f64, output: &str, max_bytes: u64) -> anyhow::Result<()> {
    let mut r = FrameRenderer::new(project, rasters)?;
    let (w, h) = r.size();
    let mut canvas = vec![0u8; (w * h * 4) as usize];
    r.render(t, &mut canvas)?;
    drop(r);
    let jpeg = output.to_lowercase().ends_with(".jpg") || output.to_lowercase().ends_with(".jpeg");
    for q in [2, 3, 4, 6, 8, 11, 15] {
        let mut cmd = ffmpeg::ffmpeg()?;
        cmd.arg("-y").args(["-f", "rawvideo", "-pix_fmt", "rgba", "-s", &format!("{w}x{h}"), "-i", "-", "-frames:v", "1"]);
        if jpeg {
            cmd.args(["-q:v", &q.to_string(), "-pix_fmt", "yuvj420p"]);
        }
        cmd.arg(output).stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::piped());
        let mut child = cmd.spawn()?;
        child.stdin.take().unwrap().write_all(&canvas)?;
        let out = child.wait_with_output()?;
        if !out.status.success() {
            anyhow::bail!("encoding the image failed: {}", String::from_utf8_lossy(&out.stderr).trim());
        }
        let size = std::fs::metadata(output).map(|m| m.len()).unwrap_or(0);
        if !jpeg || size <= max_bytes {
            break;
        }
    }
    Ok(())
}

#[cfg(test)]
mod audio_fx_tests {
    use super::*;
    use crate::model::{Effect, Prop};

    fn clip(effects: &[(&str, &[(&str, f64)])]) -> Clip {
        let mut c: Clip = serde_json::from_str(r#"{"id":"a","kind":"audio","trackId":"t","start":0,"dur":1}"#).unwrap();
        for (kind, params) in effects {
            let params = params.iter().map(|(k, v)| (k.to_string(), serde_json::from_value::<Prop>(serde_json::json!({ "v": [v] })).unwrap())).collect();
            c.fx.push(Effect { kind: kind.to_string(), on: true, params, data: Default::default(), range: None });
        }
        c
    }

    #[test]
    fn filters_keep_a_fixed_order() {
        // listed eq first, compressor second: still compressor before eq, as the preview runs them
        let c = clip(&[("eq", &[("low", 3.0)]), ("compressor", &[("threshold", -18.0)]), ("filter", &[("lowcut", 100.0)])]);
        let f = audio_fx_filters(&c);
        assert!(f[0].starts_with("highpass=f=100"), "{f:?}");
        assert!(f[1].starts_with("acompressor"), "{f:?}");
        assert!(f[2].starts_with("bass="), "{f:?}");
    }

    #[test]
    fn hum_cuts_each_harmonic() {
        let f = audio_fx_filters(&clip(&[("hum", &[("freq", 60.0), ("harmonics", 3.0)])]));
        assert_eq!(f.len(), 3);
        assert!(f[2].starts_with("equalizer=f=180.0"), "{f:?}");
    }

    #[test]
    fn a_ranged_filter_works_only_inside_its_range() {
        // a 3 kHz tone through a 200 Hz high cut that works from 1 s to 2 s of the clip; the clip starts 0.5 s
        // into its source, so in the chain's own time the cut is at 0.5..1.5 s
        let mut c = clip(&[("filter", &[("highcut", 200.0)])]);
        c.fx[0].range = Some([1.0, 2.0]);
        c.in_point = 0.5;
        let f = audio_fx_filters(&c);
        assert_eq!(f.len(), 1);
        assert!(f[0].starts_with("asplit=2[fxd0][fxw0]") && f[0].contains("lowpass=f=200.0"), "{f:?}");
        let Ok(mut cmd) = crate::ffmpeg::ffmpeg() else { return };
        cmd.args(["-f", "lavfi", "-i", "sine=frequency=3000:sample_rate=48000:duration=2", "-af", &f[0], "-ac", "1", "-f", "f32le", "-"]);
        let out = cmd.output().unwrap();
        let s: Vec<f32> = out.stdout.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect();
        let peak = |from: f64| -> f32 { s[(from * 48000.0) as usize..((from + 0.2) * 48000.0) as usize].iter().fold(0.0, |m, v| m.max(v.abs())) };
        assert!(s.len() >= 95000, "{}", String::from_utf8_lossy(&out.stderr));
        // the lavfi tone is 1/8 full scale
        assert!(peak(0.1) > 0.12 && peak(1.7) > 0.12, "outside the range: {} {}", peak(0.1), peak(1.7));
        assert!(peak(0.9) < 0.01, "inside the range: {}", peak(0.9));
    }

    #[test]
    fn repair_only_for_repair_effects() {
        assert!(repair_filters(&clip(&[("reverb", &[])])).is_empty());
        let f = repair_filters(&clip(&[("denoise", &[]), ("declick", &[])]));
        assert!(f[0].starts_with("adeclick") && f[1].contains("afftdn"), "{f:?}");
    }
}
