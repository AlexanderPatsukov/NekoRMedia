//! The live voice's own sound, with no model in it. On the way in (before the engine): noise suppression (RNNoise)
//! and a gate that opens only for speech, so a fan, keys or breathing never reach the engine, which would make a voice
//! out of them. On the way out (after the engine, or on the microphone alone when no voice is chosen): a pitch shift,
//! a three-band equalizer, robot, radio, distortion, chorus, echo and reverb, then the volume and a limiter.
//! Everything works on 48 kHz mono a block at a time (voice_live.rs) and keeps its state from block to block.
use crate::audiodsp::{Line, Reverb};
use nnnoiseless::DenoiseState;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::f32::consts::PI;

pub const RATE: f32 = 48000.0;
/// RNNoise's frame (10 ms at 48 kHz)
const FRAME: usize = DenoiseState::FRAME_SIZE;
/// how long the gate stays open after the last speech
const HOLD_MS: f32 = 300.0;
/// RNNoise's speech probability above which a frame counts as speech
const VAD: f32 = 0.6;
/// RNNoise is slow to call a soft start (a quiet consonant) speech, up to half a second: what it lets through this
/// much louder than the quiet before it (15 dB) opens the gate at once
const ONSET: f32 = 5.6;
/// how fast the quiet level is let rise while it is louder (3 dB a second, per 10 ms frame)
const FLOOR_RISE: f32 = 1.0035;
/// and how fast it falls (1 dB a frame)
const FLOOR_FALL: f32 = 0.891;

#[derive(Deserialize, Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Fx {
    /// noise suppression, and only speech passes the gate
    pub denoise: bool,
    /// semitones, without a model (it works on an instant voice too, which has no pitch setting of its own)
    pub shift: f32,
    /// the equalizer's bands, dB: low shelf 200 Hz, mid 1 kHz, high shelf 4 kHz
    pub low: f32,
    pub mid: f32,
    pub high: f32,
    /// how much of each, 0..1
    pub robot: f32,
    pub radio: f32,
    pub drive: f32,
    pub chorus: f32,
    pub echo: f32,
    pub reverb: f32,
}

impl Default for Fx {
    fn default() -> Self {
        Fx {
            denoise: true,
            shift: 0.0,
            low: 0.0,
            mid: 0.0,
            high: 0.0,
            robot: 0.0,
            radio: 0.0,
            drive: 0.0,
            chorus: 0.0,
            echo: 0.0,
            reverb: 0.0,
        }
    }
}

impl Fx {
    /// Into the ranges the page offers (also what comes from the MCP tool).
    pub fn clamped(mut self) -> Fx {
        let fin = |v: f32, lo: f32, hi: f32| if v.is_finite() { v.clamp(lo, hi) } else { 0.0 };
        self.shift = fin(self.shift, -12.0, 12.0);
        for b in [&mut self.low, &mut self.mid, &mut self.high] {
            *b = fin(*b, -12.0, 12.0);
        }
        for a in [
            &mut self.robot,
            &mut self.radio,
            &mut self.drive,
            &mut self.chorus,
            &mut self.echo,
            &mut self.reverb,
        ] {
            *a = fin(*a, 0.0, 1.0);
        }
        self
    }
}

fn coef(t_ms: f32) -> f32 {
    1.0 - (-1.0 / (t_ms * 0.001 * RATE)).exp()
}

// ------------------------------------------------------------ on the way in

/// Noise suppression and the speech gate.
pub struct In {
    ns: Box<DenoiseState<'static>>,
    queue: Vec<f32>,
    out: VecDeque<f32>,
    frame: Vec<f32>,
    /// the gate: samples it stays open for, and its gain
    hold: usize,
    g: f32,
    on: bool,
    /// the cleaned sound's quiet level (a 10 ms frame's rms)
    floor: f32,
}

impl Default for In {
    fn default() -> Self {
        In {
            ns: DenoiseState::new(),
            queue: Vec::new(),
            out: std::iter::repeat_n(0.0, FRAME).collect(),
            frame: vec![0.0; FRAME],
            hold: 0,
            g: 0.0,
            on: false,
            floor: 1.0,
        }
    }
}

impl In {
    /// Cleans `x` in place (10 ms late when the suppression is on) and closes it where there is no speech:
    /// quieter than `gate_db`, or (with the suppression on) what RNNoise does not take for a voice.
    pub fn run(&mut self, x: &mut [f32], denoise: bool, gate_db: f32) {
        if denoise != self.on {
            *self = In {
                on: denoise,
                ..In::default()
            };
        }
        let mut speech = false;
        let thr = 10f32.powf(gate_db / 20.0);
        if denoise {
            self.queue.extend(x.iter().map(|v| v * 32768.0));
            let mut done = 0;
            while self.queue.len() - done >= FRAME {
                let vad = self
                    .ns
                    .process_frame(&mut self.frame, &self.queue[done..done + FRAME]);
                let rms =
                    (self.frame.iter().map(|v| v * v).sum::<f32>() / FRAME as f32).sqrt() / 32768.0;
                speech |= rms >= thr && (vad >= VAD || rms >= self.floor * ONSET);
                // it follows the quiet down slowly too, so a single near-silent frame of steady noise doesn't make
                // the next one look like a start
                self.floor = if rms < self.floor {
                    (self.floor * FLOOR_FALL).max(rms).max(1e-7)
                } else {
                    self.floor * FLOOR_RISE
                };
                self.out.extend(self.frame.iter().map(|v| v / 32768.0));
                done += FRAME;
            }
            self.queue.drain(..done);
            for v in x.iter_mut() {
                *v = self.out.pop_front().unwrap_or(0.0);
            }
        } else {
            speech = x
                .chunks(FRAME)
                .any(|c| (c.iter().map(|v| v * v).sum::<f32>() / c.len() as f32).sqrt() >= thr);
        }
        if speech {
            self.hold = (HOLD_MS * 0.001 * RATE) as usize + x.len();
        }
        let (up, down) = (coef(5.0), coef(60.0));
        for v in x.iter_mut() {
            let target = if self.hold > 0 { 1.0 } else { 0.0 };
            self.hold = self.hold.saturating_sub(1);
            self.g += (target - self.g) * if target > self.g { up } else { down };
            *v *= self.g;
        }
    }
}

// ------------------------------------------------------------ on the way out

/// A biquad (RBJ's cookbook), its coefficients normalized by a0.
#[derive(Clone, Copy, Default)]
struct Biquad {
    b: [f32; 3],
    a: [f32; 2],
    z: [f32; 2],
}

enum Kind {
    LowShelf,
    Peak,
    HighShelf,
    LowPass,
    HighPass,
}

impl Biquad {
    fn set(&mut self, kind: Kind, f: f32, q: f32, db: f32) {
        let a = 10f32.powf(db / 40.0);
        let w = 2.0 * PI * f / RATE;
        let (s, c) = w.sin_cos();
        let al = s / (2.0 * q);
        let sa = 2.0 * a.sqrt() * al;
        let (b, aa) = match kind {
            Kind::LowShelf => (
                [
                    a * ((a + 1.0) - (a - 1.0) * c + sa),
                    2.0 * a * ((a - 1.0) - (a + 1.0) * c),
                    a * ((a + 1.0) - (a - 1.0) * c - sa),
                ],
                [
                    (a + 1.0) + (a - 1.0) * c + sa,
                    -2.0 * ((a - 1.0) + (a + 1.0) * c),
                    (a + 1.0) + (a - 1.0) * c - sa,
                ],
            ),
            Kind::HighShelf => (
                [
                    a * ((a + 1.0) + (a - 1.0) * c + sa),
                    -2.0 * a * ((a - 1.0) + (a + 1.0) * c),
                    a * ((a + 1.0) + (a - 1.0) * c - sa),
                ],
                [
                    (a + 1.0) - (a - 1.0) * c + sa,
                    2.0 * ((a - 1.0) - (a + 1.0) * c),
                    (a + 1.0) - (a - 1.0) * c - sa,
                ],
            ),
            Kind::Peak => (
                [1.0 + al * a, -2.0 * c, 1.0 - al * a],
                [1.0 + al / a, -2.0 * c, 1.0 - al / a],
            ),
            Kind::LowPass => (
                [(1.0 - c) / 2.0, 1.0 - c, (1.0 - c) / 2.0],
                [1.0 + al, -2.0 * c, 1.0 - al],
            ),
            Kind::HighPass => (
                [(1.0 + c) / 2.0, -(1.0 + c), (1.0 + c) / 2.0],
                [1.0 + al, -2.0 * c, 1.0 - al],
            ),
        };
        self.b = [b[0] / aa[0], b[1] / aa[0], b[2] / aa[0]];
        self.a = [aa[1] / aa[0], aa[2] / aa[0]];
    }
    fn run(&mut self, x: f32) -> f32 {
        let y = self.b[0] * x + self.z[0];
        self.z[0] = self.b[1] * x - self.a[0] * y + self.z[1];
        self.z[1] = self.b[2] * x - self.a[1] * y;
        y
    }
}

/// the shifter's window: two taps sweep a delay this long, half a window apart, each faded in and out
const SHIFT_WIN: f32 = 2400.0;
/// the robot's metal: a comb at 110 Hz
const ROBOT_COMB: f32 = RATE / 110.0;
const ECHO_MS: f32 = 300.0;

pub struct Out {
    fx: Fx,
    shift: Line,
    shift_d: f32,
    ratio: f32,
    eq: [Biquad; 3],
    ring: f32,
    comb: Line,
    radio: [Biquad; 2],
    chorus: Line,
    ch_phase: f32,
    echo: Line,
    echo_lp: f32,
    reverb: Reverb,
    lim: f32,
}

impl Default for Out {
    fn default() -> Self {
        let mut o = Out {
            fx: Fx::default(),
            shift: Line::new(SHIFT_WIN as usize + 8),
            shift_d: 0.0,
            ratio: 1.0,
            eq: [Biquad::default(); 3],
            ring: 0.0,
            comb: Line::new(ROBOT_COMB as usize + 4),
            radio: [Biquad::default(); 2],
            chorus: Line::new((0.04 * RATE) as usize),
            ch_phase: 0.0,
            echo: Line::new((ECHO_MS * 0.001 * RATE) as usize + 8),
            echo_lp: 0.0,
            reverb: Reverb::new(RATE, 0.85, 0.4, 1.0, 0.0, 12.0),
            lim: 1.0,
        };
        o.set(&Fx::default());
        o
    }
}

impl Out {
    /// New settings; what the stages hold (the tails) stays.
    pub fn set(&mut self, fx: &Fx) {
        self.fx = fx.clone();
        self.ratio = 2f32.powf(fx.shift / 12.0);
        self.eq[0].set(Kind::LowShelf, 200.0, 0.707, fx.low);
        self.eq[1].set(Kind::Peak, 1000.0, 0.8, fx.mid);
        self.eq[2].set(Kind::HighShelf, 4000.0, 0.707, fx.high);
        self.radio[0].set(Kind::HighPass, 500.0, 0.9, 0.0);
        self.radio[1].set(Kind::LowPass, 3000.0, 0.9, 0.0);
        self.reverb.mix = fx.reverb * 0.7;
    }

    pub fn fx(&self) -> &Fx {
        &self.fx
    }

    pub fn run(&mut self, x: &mut [f32], volume: f32) {
        let f = &self.fx;
        let eq = f.low != 0.0 || f.mid != 0.0 || f.high != 0.0;
        let (robot, radio, drive, chorus, echo, reverb) =
            (f.robot, f.radio, f.drive, f.chorus, f.echo, f.reverb);
        let shift = f.shift != 0.0;
        let pre = 1.0 + 30.0 * drive;
        let (ring_step, ch_step) = (2.0 * PI * 55.0 / RATE, 2.0 * PI * 0.9 / RATE);
        let echo_d = ECHO_MS * 0.001 * RATE;
        let rel = coef(150.0);
        for v in x.iter_mut() {
            let mut s = *v;
            if shift {
                self.shift.push(s);
                self.shift_d = (self.shift_d + 1.0 - self.ratio).rem_euclid(SHIFT_WIN);
                let d2 = (self.shift_d + SHIFT_WIN * 0.5) % SHIFT_WIN;
                let (g1, g2) = (
                    (PI * self.shift_d / SHIFT_WIN).sin().powi(2),
                    (PI * d2 / SHIFT_WIN).sin().powi(2),
                );
                s = self.shift.read(self.shift_d + 1.0) * g1 + self.shift.read(d2 + 1.0) * g2;
            }
            if eq {
                for b in self.eq.iter_mut() {
                    s = b.run(s);
                }
            }
            if robot > 0.0 {
                self.ring = (self.ring + ring_step) % (2.0 * PI);
                let m = s * self.ring.sin() + 0.6 * self.comb.read(ROBOT_COMB);
                self.comb.push(m);
                s = s * (1.0 - robot) + m * robot * 0.9;
            }
            if radio > 0.0 {
                let b = self.radio[0].run(s);
                let r = (self.radio[1].run(b) * 3.0).tanh() * 0.6;
                s = s * (1.0 - radio) + r * radio;
            }
            if drive > 0.0 {
                s = s * (1.0 - drive) + (s * pre).tanh() * 0.4 * drive;
            }
            if chorus > 0.0 {
                self.chorus.push(s);
                self.ch_phase = (self.ch_phase + ch_step) % (2.0 * PI);
                let d = |p: f32| (0.015 + 0.006 * (1.0 + p.sin()) * 0.5) * RATE;
                let w = (self.chorus.read(d(self.ch_phase))
                    + self.chorus.read(d(self.ch_phase + PI)))
                    * 0.5;
                s = s * (1.0 - 0.3 * chorus) + w * 0.6 * chorus;
            }
            if echo > 0.0 {
                let w = self.echo.read(echo_d);
                self.echo_lp += (w - self.echo_lp) * 0.4;
                self.echo.push(s + self.echo_lp * (0.25 + 0.35 * echo));
                s += self.echo_lp * echo * 0.8;
            }
            if reverb > 0.0 {
                let (mut l, mut r) = (s, s);
                self.reverb.run(&mut l, &mut r);
                s = (l + r) * 0.5;
            }
            s *= volume;
            // the limiter: down at once, back up over 150 ms
            let p = s.abs();
            let target = if p > 0.98 { 0.98 / p } else { 1.0 };
            self.lim = if target < self.lim {
                target
            } else {
                self.lim + (target - self.lim) * rel
            };
            *v = s * self.lim;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine(f: f32, n: usize, amp: f32) -> Vec<f32> {
        (0..n)
            .map(|i| (2.0 * PI * f * i as f32 / RATE).sin() * amp)
            .collect()
    }

    fn crossings(x: &[f32]) -> usize {
        x.windows(2).filter(|w| w[0] < 0.0 && w[1] >= 0.0).count()
    }

    fn rms(x: &[f32]) -> f32 {
        (x.iter().map(|v| v * v).sum::<f32>() / x.len() as f32).sqrt()
    }

    #[test]
    fn nothing_on_passes_the_sound_as_it_is() {
        let mut o = Out::default();
        let x = sine(300.0, 4800, 0.5);
        let mut y = x.clone();
        o.run(&mut y, 1.0);
        assert!(x.iter().zip(&y).all(|(a, b)| (a - b).abs() < 1e-6));
    }

    #[test]
    fn an_octave_up_doubles_the_pitch() {
        let mut o = Out::default();
        o.set(&Fx {
            shift: 12.0,
            ..Fx::default()
        });
        let mut y = sine(200.0, 48000, 0.5);
        o.run(&mut y, 1.0);
        let n = crossings(&y[9600..]) as f32 / 0.8;
        assert!((n - 400.0).abs() < 25.0, "{n} Hz");
    }

    #[test]
    fn the_low_band_lifts_the_bass_only() {
        let mut o = Out::default();
        o.set(&Fx {
            low: 12.0,
            ..Fx::default()
        });
        let (mut lo, mut hi) = (sine(80.0, 48000, 0.05), sine(8000.0, 48000, 0.05));
        o.run(&mut lo, 1.0);
        let mut o = Out::default();
        o.set(&Fx {
            low: 12.0,
            ..Fx::default()
        });
        o.run(&mut hi, 1.0);
        assert!(rms(&lo[24000..]) > 0.05 * 0.707 * 3.0);
        assert!((rms(&hi[24000..]) - 0.05 * 0.707).abs() < 0.005);
    }

    #[test]
    fn the_limiter_keeps_it_under_full_scale() {
        let mut o = Out::default();
        o.set(&Fx {
            drive: 1.0,
            reverb: 1.0,
            echo: 1.0,
            ..Fx::default()
        });
        let mut y = sine(150.0, 48000, 0.9);
        o.run(&mut y, 2.0);
        assert!(y.iter().all(|v| v.abs() <= 1.0));
    }

    #[test]
    fn the_gate_shuts_out_noise_and_lets_speech_by() {
        // a hum quieter than the gate stays out
        let mut i = In::default();
        let mut x = sine(100.0, 9600, 0.001);
        for c in x.chunks_mut(960) {
            i.run(c, false, -40.0);
        }
        assert!(rms(&x[4800..]) < 1e-4);
        // a loud tone passes (with the suppression off it is only a level gate)
        let mut i = In::default();
        let mut x = sine(300.0, 9600, 0.3);
        for c in x.chunks_mut(960) {
            i.run(c, false, -40.0);
        }
        assert!(rms(&x[4800..]) > 0.2);
        // with the suppression on, steady noise is not speech: it ends up silent, and the length is kept
        let mut i = In::default();
        let mut seed = 1u32;
        let mut x: Vec<f32> = (0..48000)
            .map(|_| {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                (seed >> 8) as f32 / (1u32 << 24) as f32 * 0.02 - 0.01
            })
            .collect();
        for c in x.chunks_mut(700) {
            i.run(c, true, -60.0);
        }
        assert_eq!(x.len(), 48000);
        assert!(rms(&x[24000..]) < 0.0005, "{}", rms(&x[24000..]));
    }

    #[test]
    fn the_gate_opens_as_soon_as_a_voice_starts() {
        // half a second of faint hiss, then a vowel (a 140 Hz voice with its overtones)
        let mut seed = 7u32;
        let mut x: Vec<f32> = (0..24000)
            .map(|_| {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                ((seed >> 8) as f32 / (1u32 << 24) as f32 - 0.5) * 0.001
            })
            .collect();
        let vowel: Vec<f32> = (0..24000)
            .map(|n| {
                let t = n as f32 / RATE;
                (1..12).map(|k| (2.0 * PI * 140.0 * k as f32 * t).sin() * 0.08 / k as f32).sum()
            })
            .collect();
        x.extend_from_slice(&vowel);
        let mut i = In::default();
        for c in x.chunks_mut(960) {
            i.run(c, true, -50.0);
        }
        // the cleaned vowel is through within 40 ms of its start (10 of them are RNNoise's own delay)
        let at = 24000 + (0.04 * RATE) as usize;
        let late = rms(&x[at..at + 4800]);
        let whole = rms(&x[36000..]);
        assert!(late > whole * 0.5, "{late} vs {whole}");
    }

    #[test]
    fn the_settings_are_kept_in_range() {
        let f = Fx {
            shift: 40.0,
            low: -99.0,
            robot: 3.0,
            echo: f32::NAN,
            ..Fx::default()
        }
        .clamped();
        assert_eq!((f.shift, f.low, f.robot, f.echo), (12.0, -12.0, 1.0, 0.0));
    }
}
