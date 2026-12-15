//! The audio clip effects that have no ffmpeg filter matching the preview: a noise gate, distortion, chorus,
//! flanger, phaser, echo, reverb (Freeverb), stereo width and a limiter. They run on the mixed-in clip's stereo
//! samples after its ffmpeg filters (audio_fx_filters in export.rs). The preview runs the very same code in an
//! AudioWorklet: src/audiodsp.ts is its twin, line for line, so what is heard while editing is what gets exported.
//! Every effect is static (no keyframes); the stages always run in this order:
//! gate, distortion, chorus, flanger, phaser, echo, reverb, width, limiter.
//! An effect with a range works only inside it: the stage is fed the sound only there (faded in and out over
//! RANGE_RAMP) and the rest passes by it untouched, so an echo or a reverb rings out after the range ends.

use crate::model::Clip;
use std::f32::consts::PI;

/// the stages, in the order they run
const ORDER: [&str; 9] = ["gate", "distortion", "chorus", "flanger", "phaser", "echo", "reverb", "width", "limiter"];

fn param(clip: &Clip, kind: &str, key: &str, d: f32) -> Option<f32> {
    let e = clip.fx.iter().find(|e| e.on && e.kind == kind)?;
    Some(e.params.get(key).and_then(|p| p.v.first().copied()).map(|v| v as f32).unwrap_or(d))
}

fn ms(sr: f32, v: f32) -> f32 {
    v * 0.001 * sr
}

fn db(v: f32) -> f32 {
    10f32.powf(v / 20.0)
}

/// a one-pole smoothing coefficient for a time constant in ms
fn coef(sr: f32, t_ms: f32) -> f32 {
    1.0 - (-1.0 / ms(sr, t_ms.max(0.01))).exp()
}

/// a delay line with linear interpolation (reads `d` samples back, fractional)
pub(crate) struct Line {
    buf: Vec<f32>,
    at: usize,
}

impl Line {
    pub(crate) fn new(len: usize) -> Self {
        Line { buf: vec![0.0; len.max(2)], at: 0 }
    }
    pub(crate) fn push(&mut self, v: f32) {
        self.at = (self.at + 1) % self.buf.len();
        self.buf[self.at] = v;
    }
    pub(crate) fn read(&self, d: f32) -> f32 {
        let n = self.buf.len();
        let d = d.clamp(0.0, (n - 2) as f32);
        let i = d.floor();
        let t = d - i;
        let a = self.buf[(self.at + n - i as usize) % n];
        let b = self.buf[(self.at + n - i as usize - 1) % n];
        a + (b - a) * t
    }
}

// ---------------------------------------------------------------- the stages

struct Gate {
    thr: f32,
    floor: f32,
    att: f32,
    rel: f32,
    env: f32,
    g: f32,
}

impl Gate {
    fn run(&mut self, l: &mut f32, r: &mut f32) {
        let x = l.abs().max(r.abs());
        // a peak follower: fast up, slow down
        self.env = if x > self.env { x } else { self.env + (x - self.env) * self.rel };
        let target = if self.env >= self.thr { 1.0 } else { self.floor };
        self.g += (target - self.g) * if target > self.g { self.att } else { self.rel };
        *l *= self.g;
        *r *= self.g;
    }
}

struct Drive {
    pre: f32,
    norm: f32,
    mix: f32,
}

impl Drive {
    fn run(&mut self, l: &mut f32, r: &mut f32) {
        for v in [l, r] {
            let y = (*v * self.pre).tanh() / self.norm;
            *v += (y - *v) * self.mix;
        }
    }
}

/// chorus and flanger: a delay swept by an LFO, the right side a quarter turn behind
struct Mod {
    lines: [Line; 2],
    base: f32,
    depth: f32,
    step: f32,
    phase: f32,
    fb: f32,
    mix: f32,
    last: [f32; 2],
}

impl Mod {
    fn new(sr: f32, base_ms: f32, depth_ms: f32, rate: f32, fb: f32, mix: f32) -> Self {
        let len = ms(sr, base_ms + depth_ms) as usize + 4;
        Mod { lines: [Line::new(len), Line::new(len)], base: ms(sr, base_ms), depth: ms(sr, depth_ms), step: 2.0 * PI * rate / sr, phase: 0.0, fb, mix, last: [0.0; 2] }
    }
    fn run(&mut self, l: &mut f32, r: &mut f32) {
        for (c, v) in [l, r].into_iter().enumerate() {
            let lfo = (self.phase + c as f32 * PI * 0.5).sin();
            let d = self.base + self.depth * 0.5 * (1.0 + lfo);
            self.lines[c].push(*v + self.last[c] * self.fb);
            let w = self.lines[c].read(d);
            self.last[c] = w;
            *v += (w - *v) * self.mix;
        }
        self.phase += self.step;
        if self.phase > 2.0 * PI {
            self.phase -= 2.0 * PI;
        }
    }
}

struct Phaser {
    /// four first-order all-pass stages per side
    z: [[f32; 4]; 2],
    a: [f32; 2],
    lo: f32,
    hi: f32,
    sr: f32,
    step: f32,
    phase: f32,
    fb: f32,
    mix: f32,
    last: [f32; 2],
    n: u32,
}

impl Phaser {
    fn run(&mut self, l: &mut f32, r: &mut f32) {
        // the sweep moves every 32 samples (the tangent is not cheap)
        if self.n.is_multiple_of(32) {
            for c in 0..2 {
                let lfo = 0.5 * (1.0 + (self.phase + c as f32 * PI * 0.5).sin());
                let f = self.lo * (self.hi / self.lo).powf(lfo);
                let t = (PI * f / self.sr).tan();
                self.a[c] = (t - 1.0) / (t + 1.0);
            }
        }
        self.n = self.n.wrapping_add(1);
        for (c, v) in [l, r].into_iter().enumerate() {
            let mut x = *v + self.last[c] * self.fb;
            for z in self.z[c].iter_mut() {
                let y = self.a[c] * x + *z;
                *z = x - self.a[c] * y;
                x = y;
            }
            self.last[c] = x;
            *v += (x - *v) * self.mix;
        }
        self.phase += self.step;
        if self.phase > 2.0 * PI {
            self.phase -= 2.0 * PI;
        }
    }
}

struct Echo {
    lines: [Line; 2],
    d: f32,
    fb: f32,
    mix: f32,
    /// a gentle low-pass in the repeats, so they darken as they fade
    damp: f32,
    lp: [f32; 2],
}

impl Echo {
    fn run(&mut self, l: &mut f32, r: &mut f32) {
        for (c, v) in [l, r].into_iter().enumerate() {
            let w = self.lines[c].read(self.d);
            self.lp[c] += (w - self.lp[c]) * self.damp;
            self.lines[c].push(*v + self.lp[c] * self.fb);
            *v += self.lp[c] * self.mix;
        }
    }
}

struct Comb {
    buf: Vec<f32>,
    at: usize,
    store: f32,
}

impl Comb {
    fn run(&mut self, x: f32, fb: f32, damp: f32) -> f32 {
        let y = self.buf[self.at];
        self.store = y * (1.0 - damp) + self.store * damp;
        self.buf[self.at] = x + self.store * fb;
        self.at = (self.at + 1) % self.buf.len();
        y
    }
}

struct Allpass {
    buf: Vec<f32>,
    at: usize,
}

impl Allpass {
    fn run(&mut self, x: f32) -> f32 {
        let b = self.buf[self.at];
        let y = b - x;
        self.buf[self.at] = x + b * 0.5;
        self.at = (self.at + 1) % self.buf.len();
        y
    }
}

/// Freeverb (Jezar's public-domain design), tunings scaled from 44.1 kHz
pub(crate) struct Reverb {
    combs: [Vec<Comb>; 2],
    alls: [Vec<Allpass>; 2],
    pre: [Line; 2],
    pre_d: f32,
    fb: f32,
    damp: f32,
    wet1: f32,
    wet2: f32,
    pub(crate) mix: f32,
}

const COMBS: [usize; 8] = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617];
const ALLS: [usize; 4] = [556, 441, 341, 225];
const SPREAD: usize = 23;

impl Reverb {
    pub(crate) fn new(sr: f32, size: f32, damp: f32, width: f32, mix: f32, pre_ms: f32) -> Self {
        let k = sr / 44100.0;
        let len = |n: usize, side: usize| (((n + side * SPREAD) as f32) * k).round().max(1.0) as usize;
        let combs = [0, 1].map(|s| COMBS.iter().map(|&n| Comb { buf: vec![0.0; len(n, s)], at: 0, store: 0.0 }).collect());
        let alls = [0, 1].map(|s| ALLS.iter().map(|&n| Allpass { buf: vec![0.0; len(n, s)], at: 0 }).collect());
        let pre_len = ms(sr, pre_ms) as usize + 4;
        Reverb {
            combs,
            alls,
            pre: [Line::new(pre_len), Line::new(pre_len)],
            pre_d: ms(sr, pre_ms),
            fb: size * 0.28 + 0.7,
            damp: damp * 0.4,
            wet1: width * 0.5 + 0.5,
            wet2: (1.0 - width) * 0.5,
            mix,
        }
    }
    pub(crate) fn run(&mut self, l: &mut f32, r: &mut f32) {
        self.pre[0].push(*l);
        self.pre[1].push(*r);
        let x = (self.pre[0].read(self.pre_d) + self.pre[1].read(self.pre_d)) * 0.015;
        let mut out = [0f32; 2];
        for (s, o) in out.iter_mut().enumerate() {
            let mut acc = 0.0;
            for c in self.combs[s].iter_mut() {
                acc += c.run(x, self.fb, self.damp);
            }
            for a in self.alls[s].iter_mut() {
                acc = a.run(acc);
            }
            *o = acc;
        }
        // 3 is Freeverb's wet scale: a full mix comes out about as loud as the dry sound
        let wl = (out[0] * self.wet1 + out[1] * self.wet2) * 3.0;
        let wr = (out[1] * self.wet1 + out[0] * self.wet2) * 3.0;
        *l = *l * (1.0 - self.mix) + wl * self.mix;
        *r = *r * (1.0 - self.mix) + wr * self.mix;
    }
}

struct Width {
    w: f32,
}

impl Width {
    fn run(&mut self, l: &mut f32, r: &mut f32) {
        let m = (*l + *r) * 0.5;
        let s = (*l - *r) * 0.5 * self.w;
        *l = m + s;
        *r = m - s;
    }
}

struct Limiter {
    ceil: f32,
    rel: f32,
    g: f32,
}

impl Limiter {
    fn run(&mut self, l: &mut f32, r: &mut f32) {
        let p = l.abs().max(r.abs());
        let target = if p > self.ceil { self.ceil / p } else { 1.0 };
        // down at once, back up over the release time
        self.g = if target < self.g { target } else { self.g + (target - self.g) * self.rel };
        *l *= self.g;
        *r *= self.g;
    }
}

// ---------------------------------------------------------------- the chain

#[derive(Default)]
pub struct Dsp {
    gate: Option<Gate>,
    drive: Option<Drive>,
    chorus: Option<Mod>,
    flanger: Option<Mod>,
    phaser: Option<Phaser>,
    echo: Option<Echo>,
    reverb: Option<Reverb>,
    width: Option<Width>,
    limiter: Option<Limiter>,
    /// each stage's effect (by ORDER) when it has a range
    ranged: [Option<crate::model::Effect>; 9],
    sr: f64,
}

/// Runs a stage on a part of the sound: `m` of it goes through the stage, the rest passes by (see the module doc).
fn part(m: f32, l: &mut f32, r: &mut f32, run: impl FnOnce(&mut f32, &mut f32)) {
    if m >= 1.0 {
        run(l, r);
        return;
    }
    let (dl, dr) = (*l * (1.0 - m), *r * (1.0 - m));
    *l *= m;
    *r *= m;
    run(l, r);
    *l += dl;
    *r += dr;
}

impl Dsp {
    /// The clip's stages at `sr`; None when it has none of these effects.
    pub fn new(clip: &Clip, sr: f32) -> Option<Dsp> {
        let p = |kind: &str, key: &str, d: f32| param(clip, kind, key, d);
        let mut d = Dsp { sr: sr as f64, ..Dsp::default() };
        for (i, kind) in ORDER.iter().enumerate() {
            d.ranged[i] = clip.fx.iter().find(|e| e.on && e.kind == *kind && e.range.is_some()).cloned();
        }
        if let (Some(thr), Some(range)) = (p("gate", "threshold", -45.0), p("gate", "range", -40.0)) {
            let att = p("gate", "attack", 5.0).unwrap_or(5.0);
            let rel = p("gate", "release", 150.0).unwrap_or(150.0);
            d.gate = Some(Gate { thr: db(thr), floor: db(range.min(0.0)), att: coef(sr, att), rel: coef(sr, rel), env: 0.0, g: 1.0 });
        }
        if let Some(drive) = p("distortion", "drive", 40.0) {
            let pre = 1.0 + drive.clamp(0.0, 100.0) * 0.29;
            d.drive = Some(Drive { pre, norm: pre.tanh(), mix: p("distortion", "mix", 100.0).unwrap_or(100.0).clamp(0.0, 100.0) / 100.0 });
        }
        if let Some(rate) = p("chorus", "rate", 0.8) {
            let depth = p("chorus", "depth", 6.0).unwrap_or(6.0).clamp(0.0, 30.0);
            let mix = p("chorus", "mix", 50.0).unwrap_or(50.0).clamp(0.0, 100.0) / 100.0;
            d.chorus = Some(Mod::new(sr, 15.0, depth, rate.clamp(0.01, 10.0), 0.0, mix));
        }
        if let Some(rate) = p("flanger", "rate", 0.25) {
            let depth = p("flanger", "depth", 3.0).unwrap_or(3.0).clamp(0.0, 10.0);
            let fb = p("flanger", "feedback", 50.0).unwrap_or(50.0).clamp(-95.0, 95.0) / 100.0;
            let mix = p("flanger", "mix", 50.0).unwrap_or(50.0).clamp(0.0, 100.0) / 100.0;
            d.flanger = Some(Mod::new(sr, 0.5, depth, rate.clamp(0.01, 10.0), fb, mix));
        }
        if let Some(rate) = p("phaser", "rate", 0.5) {
            let depth = p("phaser", "depth", 70.0).unwrap_or(70.0).clamp(0.0, 100.0) / 100.0;
            let fb = p("phaser", "feedback", 40.0).unwrap_or(40.0).clamp(-95.0, 95.0) / 100.0;
            let mix = p("phaser", "mix", 50.0).unwrap_or(50.0).clamp(0.0, 100.0) / 100.0;
            let lo = 200.0;
            let hi = (lo + depth * 6000.0).min(sr * 0.45);
            d.phaser = Some(Phaser { z: [[0.0; 4]; 2], a: [0.0; 2], lo, hi: hi.max(lo + 1.0), sr, step: 2.0 * PI * rate.clamp(0.01, 10.0) / sr, phase: 0.0, fb, mix, last: [0.0; 2], n: 0 });
        }
        if let Some(time) = p("echo", "time", 350.0) {
            let time = time.clamp(10.0, 2000.0);
            let len = ms(sr, time) as usize + 4;
            d.echo = Some(Echo {
                lines: [Line::new(len), Line::new(len)],
                d: ms(sr, time),
                fb: p("echo", "feedback", 35.0).unwrap_or(35.0).clamp(0.0, 95.0) / 100.0,
                mix: p("echo", "mix", 35.0).unwrap_or(35.0).clamp(0.0, 100.0) / 100.0,
                // a one-pole low-pass at 5 kHz
                damp: 1.0 - (-2.0 * PI * 5000.0 / sr).exp(),
                lp: [0.0; 2],
            });
        }
        if let Some(size) = p("reverb", "size", 50.0) {
            let damp = p("reverb", "damping", 50.0).unwrap_or(50.0).clamp(0.0, 100.0) / 100.0;
            let width = p("reverb", "width", 100.0).unwrap_or(100.0).clamp(0.0, 100.0) / 100.0;
            let mix = p("reverb", "mix", 30.0).unwrap_or(30.0).clamp(0.0, 100.0) / 100.0;
            let pre = p("reverb", "predelay", 10.0).unwrap_or(10.0).clamp(0.0, 200.0);
            d.reverb = Some(Reverb::new(sr, size.clamp(0.0, 100.0) / 100.0, damp, width, mix, pre));
        }
        if let Some(w) = p("width", "width", 150.0) {
            d.width = Some(Width { w: w.clamp(0.0, 300.0) / 100.0 });
        }
        if let Some(ceil) = p("limiter", "ceiling", -1.0) {
            let rel = p("limiter", "release", 80.0).unwrap_or(80.0);
            d.limiter = Some(Limiter { ceil: db(ceil.min(0.0)), rel: coef(sr, rel), g: 1.0 });
        }
        let any = d.gate.is_some()
            || d.drive.is_some()
            || d.chorus.is_some()
            || d.flanger.is_some()
            || d.phaser.is_some()
            || d.echo.is_some()
            || d.reverb.is_some()
            || d.width.is_some()
            || d.limiter.is_some();
        any.then_some(d)
    }

    /// Runs the stages over interleaved stereo samples, in place; `local0` is the first sample's clip-local time.
    pub fn process(&mut self, buf: &mut [f32], local0: f64) {
        let mut m = [1f32; 9];
        for (i, f) in buf.chunks_exact_mut(2).enumerate() {
            let local = local0 + i as f64 / self.sr;
            for (k, e) in self.ranged.iter().enumerate() {
                if let Some(e) = e {
                    m[k] = e.mix(local) as f32;
                }
            }
            let (a, b) = f.split_at_mut(1);
            let (l, r) = (&mut a[0], &mut b[0]);
            if let Some(s) = &mut self.gate {
                part(m[0], l, r, |l, r| s.run(l, r));
            }
            if let Some(s) = &mut self.drive {
                part(m[1], l, r, |l, r| s.run(l, r));
            }
            if let Some(s) = &mut self.chorus {
                part(m[2], l, r, |l, r| s.run(l, r));
            }
            if let Some(s) = &mut self.flanger {
                part(m[3], l, r, |l, r| s.run(l, r));
            }
            if let Some(s) = &mut self.phaser {
                part(m[4], l, r, |l, r| s.run(l, r));
            }
            if let Some(s) = &mut self.echo {
                part(m[5], l, r, |l, r| s.run(l, r));
            }
            if let Some(s) = &mut self.reverb {
                part(m[6], l, r, |l, r| s.run(l, r));
            }
            if let Some(s) = &mut self.width {
                part(m[7], l, r, |l, r| s.run(l, r));
            }
            if let Some(s) = &mut self.limiter {
                part(m[8], l, r, |l, r| s.run(l, r));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Effect, Prop};
    use std::collections::HashMap;

    fn clip_with(kind: &str, params: &[(&str, f64)]) -> Clip {
        let mut c: Clip = serde_json::from_str(r#"{"id":"a","kind":"audio","trackId":"t","start":0,"dur":1}"#).unwrap();
        let mut ps = HashMap::new();
        for (k, v) in params {
            ps.insert(k.to_string(), serde_json::from_value::<Prop>(serde_json::json!({ "v": [v] })).unwrap());
        }
        c.fx.push(Effect { kind: kind.into(), on: true, params: ps, data: HashMap::new(), range: None });
        c
    }

    #[test]
    fn nothing_without_effects() {
        let c: Clip = serde_json::from_str(r#"{"id":"a","kind":"audio","trackId":"t","start":0,"dur":1}"#).unwrap();
        assert!(Dsp::new(&c, 48000.0).is_none());
    }

    #[test]
    fn limiter_holds_the_ceiling() {
        let mut d = Dsp::new(&clip_with("limiter", &[("ceiling", -6.0)]), 48000.0).unwrap();
        let mut buf: Vec<f32> = (0..4800).map(|i| (i as f32 * 0.05).sin()).collect();
        d.process(&mut buf, 0.0);
        assert!(buf.iter().all(|v| v.abs() <= db(-6.0) + 1e-4));
    }

    #[test]
    fn echo_repeats_after_its_time() {
        let mut d = Dsp::new(&clip_with("echo", &[("time", 100.0), ("feedback", 0.0), ("mix", 100.0)]), 48000.0).unwrap();
        let mut buf = vec![0f32; 48000];
        buf[0] = 1.0;
        buf[1] = 1.0;
        d.process(&mut buf, 0.0);
        // the click comes back 100 ms (4800 frames) later, smoothed by the damping
        let near: f32 = buf[4800 * 2..4810 * 2].iter().map(|v| v.abs()).sum();
        assert!(near > 0.01, "{near}");
        assert!(buf[2000 * 2].abs() < 1e-6);
    }

    #[test]
    fn echo_works_only_inside_its_range() {
        let mut c = clip_with("echo", &[("time", 100.0), ("feedback", 0.0), ("mix", 100.0)]);
        c.fx[0].range = Some([0.5, 1.0]);
        let mut d = Dsp::new(&c, 48000.0).unwrap();
        let mut buf = vec![0f32; 96000];
        // a click before the range (0.1 s) and one inside it (0.6 s); the buffer starts at clip-local 0
        for f in [4800, 28800] {
            buf[f * 2] = 1.0;
            buf[f * 2 + 1] = 1.0;
        }
        d.process(&mut buf, 0.0);
        let near = |f: usize| -> f32 { buf[f * 2..(f + 10) * 2].iter().map(|v| v.abs()).sum() };
        assert!(near(9600) < 1e-6, "an echo of the click outside the range");
        assert!(near(33600) > 0.01, "no echo inside the range");
        assert!((buf[4800 * 2] - 1.0).abs() < 1e-6, "the sound outside the range changed");
    }

    #[test]
    fn reverb_rings_and_stays_finite() {
        let mut d = Dsp::new(&clip_with("reverb", &[("size", 90.0), ("mix", 100.0), ("predelay", 0.0)]), 48000.0).unwrap();
        let mut buf = vec![0f32; 96000];
        buf[0] = 1.0;
        buf[1] = 1.0;
        d.process(&mut buf, 0.0);
        let tail: f32 = buf[48000..].iter().map(|v| v.abs()).sum();
        assert!(tail > 0.01 && buf.iter().all(|v| v.is_finite() && v.abs() < 4.0), "{tail}");
    }

    #[test]
    fn gate_closes_on_quiet_sound() {
        let mut d = Dsp::new(&clip_with("gate", &[("threshold", -20.0), ("range", -60.0)]), 48000.0).unwrap();
        let mut buf = vec![0.01f32; 48000];
        d.process(&mut buf, 0.0);
        assert!(buf[47998].abs() < 0.001);
    }

    #[test]
    fn width_zero_is_mono() {
        let mut d = Dsp::new(&clip_with("width", &[("width", 0.0)]), 48000.0).unwrap();
        let mut buf = vec![1.0, 0.0, 0.5, -0.5];
        d.process(&mut buf, 0.0);
        assert_eq!(buf, vec![0.5, 0.5, 0.0, 0.0]);
    }
}
