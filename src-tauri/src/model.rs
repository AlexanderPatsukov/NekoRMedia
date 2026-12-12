//! Project model shared with the UI (camelCase JSON) and keyframe evaluation.
//! The interpolation here must match `src/engine/keyframes.ts` exactly.

use serde::Deserialize;
use std::collections::HashMap;

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Sequence {
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    #[serde(default = "default_bg")]
    pub background: String,
}
fn default_bg() -> String {
    "#000000".into()
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct MediaItem {
    pub id: String,
    pub path: String,
    pub kind: String,
    #[serde(default)]
    pub width: u32,
    #[serde(default)]
    pub height: u32,
    #[serde(default)]
    pub duration: f64,
    #[serde(default)]
    pub has_audio: bool,
    #[serde(default)]
    pub has_video: bool,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Track {
    pub id: String,
    pub kind: String,
    #[serde(default)]
    pub muted: bool,
    #[serde(default)]
    pub hidden: bool,
    #[serde(default)]
    pub solo: bool,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Keyframe {
    pub t: f64,
    pub v: Vec<f64>,
    #[serde(default = "default_interp")]
    pub interp: String,
}
fn default_interp() -> String {
    "linear".into()
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Prop {
    pub v: Vec<f64>,
    #[serde(default)]
    pub anim: bool,
    #[serde(default)]
    pub keys: Vec<Keyframe>,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Clip {
    pub id: String,
    pub track_id: String,
    pub kind: String, // video | audio | image | text | solid | adjust | nest
    #[serde(default)]
    pub media_id: Option<String>,
    pub start: f64,
    #[serde(rename = "in", default)]
    pub in_point: f64,
    pub dur: f64,
    #[serde(default = "one")]
    pub speed: f64,
    #[serde(default)]
    pub props: HashMap<String, Prop>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub size: Option<[f64; 2]>,
    #[serde(default)]
    pub fx: Vec<Effect>,
    #[serde(default)]
    pub fade_in: f64,
    #[serde(default)]
    pub fade_out: f64,
    /// layer blend mode (normal, multiply, screen, overlay, softLight, add, darken, lighten, colorDodge, colorBurn,
    /// hardLight, linearBurn, linearLight, difference, exclusion, subtract, divide)
    #[serde(default)]
    pub blend: Option<String>,
    /// nest clips: the sub-sequence in `Project::sequences` (`in` is in sub-sequence seconds)
    #[serde(default)]
    pub seq_id: Option<String>,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Effect {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default = "yes")]
    pub on: bool,
    #[serde(default)]
    pub params: HashMap<String, Prop>,
    /// non-numeric settings, e.g. {"path": "...cube"} for a LUT
    #[serde(default)]
    pub data: HashMap<String, String>,
    /// works only on this part of the clip: [from, to) in clip-local seconds (`Clip::local`); None = the whole clip
    #[serde(default)]
    pub range: Option<[f64; 2]>,
}

/// how long an effect with a range takes to come in and go out (seconds), so sound does not click
pub const RANGE_RAMP: f64 = 0.01;

impl Effect {
    /// on at clip-local time `local` (a video effect switches on the frame; twin of fxActive in src/fx.ts)
    pub fn active(&self, local: f64) -> bool {
        self.on && self.range.is_none_or(|[a, b]| local >= a && local < b)
    }
    /// 0..1: how much of the effect is heard at `local` (a short ramp at the range's edges; twin of fxMix)
    pub fn mix(&self, local: f64) -> f64 {
        match self.range {
            None => 1.0,
            Some([a, b]) => ((local - a) / RANGE_RAMP + 0.5).clamp(0.0, 1.0) * ((b - local) / RANGE_RAMP + 0.5).clamp(0.0, 1.0),
        }
    }
}
fn yes() -> bool {
    true
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Transition {
    pub kind: String,
    pub dur: f64,
    #[serde(default)]
    pub out_clip: Option<String>,
    #[serde(default)]
    pub in_clip: Option<String>,
}
fn one() -> f64 {
    1.0
}

/// A nested sequence: own tracks and clips, the project's frame, fps and media (twin of NestedSequence in model.ts).
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct NestedSequence {
    pub id: String,
    /// the timeline's own frame size and rate (absent in old projects: the parent's)
    #[serde(default)]
    pub seq: Option<Sequence>,
    #[serde(default)]
    pub tracks: Vec<Track>,
    #[serde(default)]
    pub clips: Vec<Clip>,
    #[serde(default)]
    pub transitions: Vec<Transition>,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub seq: Sequence,
    pub media: Vec<MediaItem>,
    /// display order, top to bottom (V3, V2, V1, A1, A2 ...)
    pub tracks: Vec<Track>,
    pub clips: Vec<Clip>,
    #[serde(default)]
    pub transitions: Vec<Transition>,
    /// nested sequences referenced by nest clips (one flat list for every depth)
    #[serde(default)]
    pub sequences: Vec<NestedSequence>,
}

/// Nesting deeper than this is not rendered (also stops a sequence that contains itself). Same as model.ts.
pub const MAX_NEST_DEPTH: usize = 8;

impl Project {
    /// The project as seen from inside nest clip `c` (twin of `nestedProject` in model.ts).
    pub fn nested(&self, c: &Clip) -> Option<Project> {
        let id = c.seq_id.as_deref()?;
        let s = self.sequences.iter().find(|s| s.id == id)?;
        Some(Project {
            seq: s.seq.clone().unwrap_or_else(|| self.seq.clone()),
            media: self.media.clone(),
            tracks: s.tracks.clone(),
            clips: s.clips.clone(),
            transitions: s.transitions.clone(),
            sequences: self.sequences.clone(),
        })
    }
}

fn eased_out(i: &str) -> bool {
    i == "ease" || i == "easeOut"
}
fn eased_in(i: &str) -> bool {
    i == "ease" || i == "easeIn"
}

/// Cubic bezier timing curve with P0=(0,0), P3=(1,1).
fn bezier(x1: f64, y1: f64, x2: f64, y2: f64, x: f64) -> f64 {
    let bx = |u: f64| 3.0 * (1.0 - u) * (1.0 - u) * u * x1 + 3.0 * (1.0 - u) * u * u * x2 + u * u * u;
    let by = |u: f64| 3.0 * (1.0 - u) * (1.0 - u) * u * y1 + 3.0 * (1.0 - u) * u * u * y2 + u * u * u;
    // bisection is robust and plenty fast for per-frame evaluation
    let (mut lo, mut hi) = (0.0f64, 1.0f64);
    for _ in 0..40 {
        let mid = 0.5 * (lo + hi);
        if bx(mid) < x {
            lo = mid
        } else {
            hi = mid
        }
    }
    by(0.5 * (lo + hi))
}

pub fn segment_progress(out_interp: &str, in_interp: &str, x: f64) -> f64 {
    if out_interp == "hold" {
        return 0.0;
    }
    let (x1, y1): (f64, f64) = if eased_out(out_interp) { (1.0 / 3.0, 0.0) } else { (1.0 / 3.0, 1.0 / 3.0) };
    let (x2, y2): (f64, f64) = if eased_in(in_interp) { (2.0 / 3.0, 1.0) } else { (2.0 / 3.0, 2.0 / 3.0) };
    if (x1 - y1).abs() < 1e-9 && (x2 - y2).abs() < 1e-9 {
        return x;
    }
    bezier(x1, y1, x2, y2, x)
}

impl Prop {
    /// Value at clip-local time `t` (seconds from clip start).
    pub fn eval(&self, t: f64) -> Vec<f64> {
        if !self.anim || self.keys.is_empty() {
            return self.v.clone();
        }
        let k = &self.keys;
        if t <= k[0].t {
            return k[0].v.clone();
        }
        let last = &k[k.len() - 1];
        if t >= last.t {
            return last.v.clone();
        }
        let i = k.iter().rposition(|kf| kf.t <= t).unwrap_or(0);
        let (a, b) = (&k[i], &k[i + 1]);
        let span = (b.t - a.t).max(1e-9);
        let p = segment_progress(&a.interp, &b.interp, (t - a.t) / span);
        a.v.iter().zip(b.v.iter()).map(|(x, y)| x + (y - x) * p).collect()
    }
}

pub struct Transform {
    pub pos: (f64, f64),
    pub scale: (f64, f64),
    pub rotation: f64,
    pub anchor: (f64, f64),
    pub opacity: f64,
}

impl Clip {
    pub fn prop(&self, name: &str, t: f64, default: &[f64]) -> Vec<f64> {
        match self.props.get(name) {
            Some(p) => {
                let v = p.eval(t);
                if v.len() >= default.len() {
                    v
                } else {
                    default.to_vec()
                }
            }
            None => default.to_vec(),
        }
    }

    /// `src` = natural size of the source in pixels.
    pub fn transform(&self, t: f64, seq: &Sequence, src: (f64, f64)) -> Transform {
        let pos = self.prop("position", t, &[seq.width as f64 / 2.0, seq.height as f64 / 2.0]);
        let scale = self.prop("scale", t, &[100.0]);
        let scale_w = self.prop("scaleWidth", t, &[f64::NAN]);
        let rot = self.prop("rotation", t, &[0.0]);
        let anchor = self.prop("anchor", t, &[src.0 / 2.0, src.1 / 2.0]);
        let opacity = self.prop("opacity", t, &[100.0]);
        let sy = scale[0] / 100.0;
        let sx = if scale_w[0].is_nan() { sy } else { scale_w[0] / 100.0 };
        Transform {
            pos: (pos[0], pos[1]),
            scale: (sx, sy),
            rotation: rot[0],
            anchor: (anchor[0], anchor[1]),
            opacity: (opacity[0] / 100.0).clamp(0.0, 1.0),
        }
    }

    pub fn max_scale(&self) -> f64 {
        let mut m: f64 = 0.0;
        for name in ["scale", "scaleWidth"] {
            if let Some(p) = self.props.get(name) {
                m = m.max(p.v.first().copied().unwrap_or(100.0).abs());
                if p.anim {
                    for k in &p.keys {
                        m = m.max(k.v.first().copied().unwrap_or(100.0).abs());
                    }
                }
            }
        }
        if m == 0.0 {
            1.0
        } else {
            m / 100.0
        }
    }

    /// Keyframe time base: seconds of clip content, so keys stay on their frame when the head is trimmed.
    pub fn local(&self, t: f64) -> f64 {
        t - self.start + self.in_point / self.speed.max(1e-6)
    }

    pub fn end(&self) -> f64 {
        self.start + self.dur
    }
}

pub fn parse_hex(c: &str) -> [u8; 4] {
    let s = c.trim_start_matches('#');
    let p = |i: usize| u8::from_str_radix(s.get(i..i + 2).unwrap_or("00"), 16).unwrap_or(0);
    if s.len() >= 8 {
        [p(0), p(2), p(4), p(6)]
    } else {
        [p(0), p(2), p(4), 255]
    }
}

pub fn db_to_gain(db: f64) -> f64 {
    if db <= -59.9 {
        0.0
    } else {
        10f64.powf(db / 20.0)
    }
}
