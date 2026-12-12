//! Effects, transitions and the per-frame plan. Twin of `src/fx.ts` + the shader in `src/gl.ts`:
//! the export must match the monitor.

use crate::model::{Clip, Project};
use rayon::prelude::*;
use std::collections::HashMap;

pub struct Resolved {
    pub kind: String,
    pub v: HashMap<String, Vec<f64>>,
    /// non-numeric settings (the LUT file)
    pub data: HashMap<String, String>,
}
impl Resolved {
    fn get(&self, k: &str, i: usize) -> f64 {
        self.v.get(k).and_then(|x| x.get(i)).copied().unwrap_or(0.0)
    }
}

/// The clip's effects that are on at timeline time `t` (an effect with a range only inside it), with their values.
pub fn resolve(c: &Clip, t: f64) -> Vec<Resolved> {
    let local = c.local(t);
    c.fx.iter()
        .filter(|e| e.active(local))
        .map(|e| {
            let mut v: HashMap<String, Vec<f64>> = e.params.iter().map(|(k, p)| (k.clone(), p.eval(local))).collect();
            if e.kind == "grain" {
                // a new grain pattern 24 times a second
                v.insert("seed".into(), vec![(local * GRAIN_RATE).floor()]);
            }
            Resolved { kind: e.kind.clone(), v, data: e.data.clone() }
        })
        .collect()
}

/// how often film grain changes (per second)
const GRAIN_RATE: f64 = 24.0;

pub fn find<'a>(fx: &'a [Resolved], kind: &str) -> Option<&'a Resolved> {
    fx.iter().find(|f| f.kind == kind)
}

// ---------------------------------------------------------------- noise / shake

fn hash(i: f64, s: f64) -> f64 {
    let x = (i * 12.9898 + s * 78.233).sin() * 43758.5453;
    (x - x.floor()) * 2.0 - 1.0
}
pub fn noise(x: f64, s: f64) -> f64 {
    let i = x.floor();
    let f = x - i;
    let u = f * f * (3.0 - 2.0 * f);
    hash(i, s) + (hash(i + 1.0, s) - hash(i, s)) * u
}

pub fn shake(fx: &[Resolved], t: f64) -> (f64, f64, f64) {
    let (mut dx, mut dy, mut rot) = (0.0, 0.0, 0.0);
    for f in fx.iter().filter(|f| f.kind == "shake") {
        let x = t * f.get("speed", 0);
        dx += f.get("amount", 0) * noise(x, 1.0);
        dy += f.get("amount", 0) * noise(x, 2.0);
        rot += f.get("rotation", 0) * noise(x, 3.0);
    }
    (dx, dy, rot)
}

pub fn fade_gain(c: &Clip, t: f64) -> f64 {
    let mut g = 1.0;
    if c.fade_in > 0.0 {
        g *= ((t - c.start) / c.fade_in).clamp(0.0, 1.0);
    }
    if c.fade_out > 0.0 {
        g *= ((c.end() - t) / c.fade_out).clamp(0.0, 1.0);
    }
    g
}

// ---------------------------------------------------------------- transitions

#[derive(Clone, Debug)]
pub struct Tx {
    pub draw: bool,
    pub opacity: f64,
    pub dx: f64,
    pub dy: f64,
    pub scale: f64,
    pub blur: f64,
    pub mask: Option<[f64; 4]>,
    pub dip: [f64; 4],
}
impl Default for Tx {
    fn default() -> Self {
        Tx { draw: true, opacity: 1.0, dx: 0.0, dy: 0.0, scale: 1.0, blur: 0.0, mask: None, dip: [0.0; 4] }
    }
}

pub fn tx_layer(kind: &str, inn: bool, p: f64, w: f64, h: f64, paired: bool) -> Tx {
    let mut l = Tx::default();
    match kind {
        "dipBlack" | "dipWhite" => {
            let c = if kind == "dipBlack" { 0.0 } else { 1.0 };
            if inn {
                l.draw = !paired || p >= 0.5;
                l.dip = [c, c, c, if paired { (2.0 - 2.0 * p).min(1.0) } else { 1.0 - p }];
            } else {
                l.draw = !paired || p < 0.5;
                l.dip = [c, c, c, if paired { (2.0 * p).min(1.0) } else { p }];
            }
        }
        "wipeLeft" => {
            if inn {
                l.mask = Some([w * (1.0 - p), 0.0, w, h]);
            } else if !paired {
                l.mask = Some([0.0, 0.0, w * (1.0 - p), h]);
            }
        }
        "wipeRight" => {
            if inn {
                l.mask = Some([0.0, 0.0, w * p, h]);
            } else if !paired {
                l.mask = Some([w * p, 0.0, w, h]);
            }
        }
        "wipeUp" => {
            if inn {
                l.mask = Some([0.0, h * (1.0 - p), w, h]);
            } else if !paired {
                l.mask = Some([0.0, 0.0, w, h * (1.0 - p)]);
            }
        }
        "wipeDown" => {
            if inn {
                l.mask = Some([0.0, 0.0, w, h * p]);
            } else if !paired {
                l.mask = Some([0.0, h * p, w, h]);
            }
        }
        "pushLeft" => l.dx = if inn { w * (1.0 - p) } else { -w * p },
        "pushRight" => l.dx = if inn { -w * (1.0 - p) } else { w * p },
        "slideLeft" => {
            if inn {
                l.dx = w * (1.0 - p);
            } else if !paired {
                l.opacity = 1.0 - p;
            }
        }
        "slideRight" => {
            if inn {
                l.dx = -w * (1.0 - p);
            } else if !paired {
                l.opacity = 1.0 - p;
            }
        }
        "zoom" => {
            if inn {
                l.scale = 1.6 - 0.6 * p;
                l.opacity = p;
            } else {
                l.scale = 1.0 + 0.6 * p;
                if !paired {
                    l.opacity = 1.0 - p;
                }
            }
        }
        "blur" => {
            l.blur = (p * std::f64::consts::PI).sin() * 60.0;
            if inn {
                l.opacity = p;
            } else if !paired {
                l.opacity = 1.0 - p;
            }
        }
        _ => {
            if inn {
                l.opacity = p;
            } else if !paired {
                l.opacity = 1.0 - p;
            }
        }
    }
    l
}

pub struct Window<'a> {
    pub kind: &'a str,
    pub a: Option<&'a Clip>,
    pub b: Option<&'a Clip>,
    pub start: f64,
    pub end: f64,
}

pub fn windows(p: &Project) -> Vec<Window<'_>> {
    let by: HashMap<&str, &Clip> = p.clips.iter().map(|c| (c.id.as_str(), c)).collect();
    let mut out = Vec::new();
    for tr in &p.transitions {
        let a = tr.out_clip.as_deref().and_then(|id| by.get(id).copied());
        let b = tr.in_clip.as_deref().and_then(|id| by.get(id).copied());
        match (a, b) {
            (Some(a), Some(b)) if a.track_id == b.track_id && (a.end() - b.start).abs() < 1e-3 => {
                out.push(Window { kind: &tr.kind, a: Some(a), b: Some(b), start: b.start - tr.dur / 2.0, end: b.start + tr.dur / 2.0 })
            }
            (_, Some(b)) => out.push(Window { kind: &tr.kind, a: None, b: Some(b), start: b.start, end: b.start + tr.dur }),
            (Some(a), None) => out.push(Window { kind: &tr.kind, a: Some(a), b: None, start: a.end() - tr.dur, end: a.end() }),
            _ => {}
        }
    }
    out
}

/// (before, after): how long a clip stays alive outside its range for paired transitions.
pub fn extension(wins: &[Window], c: &Clip) -> (f64, f64) {
    let (mut before, mut after) = (0.0f64, 0.0f64);
    for w in wins {
        if let (Some(a), Some(b)) = (w.a, w.b) {
            if a.id == c.id {
                after = after.max(w.end - c.end());
            }
            if b.id == c.id {
                before = before.max(c.start - w.start);
            }
        }
    }
    (before, after)
}

pub struct LayerDraw<'a> {
    pub clip: &'a Clip,
    /// timeline time for the clip's own properties (clamped into the clip)
    pub t: f64,
    pub tx: Tx,
    pub fx: Vec<Resolved>,
}

/// Visual layers at time t, bottom track first (same order as `planFrame` in fx.ts).
pub fn plan_frame<'a>(p: &'a Project, wins: &[Window<'a>], t: f64) -> Vec<LayerDraw<'a>> {
    let (w, h) = (p.seq.width as f64, p.seq.height as f64);
    let mut out = Vec::new();
    for tr in p.tracks.iter().filter(|tr| tr.kind == "video").rev() {
        if tr.hidden {
            continue;
        }
        let mut layers: Vec<LayerDraw> = Vec::new();
        for c in p.clips.iter().filter(|c| c.track_id == tr.id && c.kind != "audio") {
            let inside = t >= c.start && t < c.end();
            let mut tx = Tx::default();
            let mut alive = inside;
            for win in wins {
                if t < win.start || t >= win.end {
                    continue;
                }
                let prog = (t - win.start) / (win.end - win.start).max(1e-6);
                let paired = win.a.is_some() && win.b.is_some();
                if win.b.map(|b| b.id == c.id).unwrap_or(false) {
                    tx = tx_layer(win.kind, true, prog, w, h, paired);
                    alive = true;
                } else if win.a.map(|a| a.id == c.id).unwrap_or(false) {
                    tx = tx_layer(win.kind, false, prog, w, h, paired);
                    alive = true;
                }
            }
            if !alive || !tx.draw {
                continue;
            }
            let tc = (t.max(c.start)).min(c.end() - 1e-4);
            tx.opacity *= fade_gain(c, t);
            layers.push(LayerDraw { clip: c, t: tc, fx: resolve(c, tc), tx });
        }
        layers.sort_by(|x, y| x.clip.start.partial_cmp(&y.clip.start).unwrap());
        out.extend(layers);
    }
    out
}

// ---------------------------------------------------------------- pixel effects

fn luma(c: [f32; 3]) -> f32 {
    0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
}
/// film grain noise -1..1 for a grain cell and frame (integer maths: the shader's twin gives the same numbers)
fn grain_hash(x: i64, y: i64, seed: i64) -> f32 {
    let mut h = (x as u32).wrapping_mul(73856093) ^ (y as u32).wrapping_mul(19349663) ^ (seed as u32).wrapping_mul(83492791);
    h = (h ^ (h >> 13)).wrapping_mul(1274126177);
    h ^= h >> 16;
    (h & 0xffff) as f32 / 32767.5 - 1.0
}
fn smoothstep(e0: f32, e1: f32, x: f32) -> f32 {
    let t = ((x - e0) / (e1 - e0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// Three box blurs approximate a gaussian of standard deviation `sigma` (pixels), on premultiplied RGBA.
fn box_blur(buf: &mut [f32], w: usize, h: usize, sigma: f64) {
    if sigma < 0.05 {
        return;
    }
    // box sizes for 3 passes (Kovesi)
    let n = 3.0;
    let wi = ((12.0 * sigma * sigma / n) + 1.0).sqrt().floor();
    let wl = if (wi as i64) % 2 == 0 { wi - 1.0 } else { wi };
    let wu = wl + 2.0;
    let m = ((12.0 * sigma * sigma - n * wl * wl - 4.0 * n * wl - 3.0 * n) / (-4.0 * wl - 4.0)).round();
    let sizes: Vec<usize> = (0..3).map(|i| if (i as f64) < m { wl } else { wu }).map(|s| s.max(1.0) as usize).collect();
    let mut tmp = vec![0f32; buf.len()];
    for s in sizes {
        let r = (s - 1) / 2;
        blur_h(buf, &mut tmp, w, h, r);
        blur_v(&tmp, buf, w, h, r);
    }
}

fn blur_h(src: &[f32], dst: &mut [f32], w: usize, _h: usize, r: usize) {
    let inv = 1.0 / (2 * r + 1) as f32;
    dst.par_chunks_mut(w * 4).enumerate().for_each(|(y, row)| {
        let s = &src[y * w * 4..(y + 1) * w * 4];
        let px = |x: i64| -> usize { (x.clamp(0, w as i64 - 1) as usize) * 4 };
        let mut acc = [0f32; 4];
        for x in -(r as i64)..=(r as i64) {
            let i = px(x);
            for k in 0..4 {
                acc[k] += s[i + k];
            }
        }
        for x in 0..w {
            for k in 0..4 {
                row[x * 4 + k] = acc[k] * inv;
            }
            let add = px(x as i64 + r as i64 + 1);
            let sub = px(x as i64 - r as i64);
            for k in 0..4 {
                acc[k] += s[add + k] - s[sub + k];
            }
        }
    });
}

fn blur_v(src: &[f32], dst: &mut [f32], w: usize, h: usize, r: usize) {
    let inv = 1.0 / (2 * r + 1) as f32;
    // process column strips in parallel
    let cols: Vec<usize> = (0..w).collect();
    let out: Vec<Vec<f32>> = cols
        .par_chunks(64)
        .map(|chunk| {
            let x0 = chunk[0];
            let cw = chunk.len();
            let mut col = vec![0f32; cw * h * 4];
            for (ci, x) in chunk.iter().enumerate() {
                let at = |y: i64| -> usize { ((y.clamp(0, h as i64 - 1) as usize) * w + x) * 4 };
                let mut acc = [0f32; 4];
                for y in -(r as i64)..=(r as i64) {
                    let i = at(y);
                    for k in 0..4 {
                        acc[k] += src[i + k];
                    }
                }
                for y in 0..h {
                    for k in 0..4 {
                        col[(y * cw + ci) * 4 + k] = acc[k] * inv;
                    }
                    let add = at(y as i64 + r as i64 + 1);
                    let sub = at(y as i64 - r as i64);
                    for k in 0..4 {
                        acc[k] += src[add + k] - src[sub + k];
                    }
                }
            }
            let _ = x0;
            col
        })
        .collect();
    for (chunk_i, col) in out.iter().enumerate() {
        let x0 = chunk_i * 64;
        let cw = col.len() / (h * 4);
        for y in 0..h {
            let d = (y * w + x0) * 4;
            dst[d..d + cw * 4].copy_from_slice(&col[y * cw * 4..(y + 1) * cw * 4]);
        }
    }
}

/// True when the layer needs a per-pixel pass (anything but shake/opacity/mask).
pub fn needs_pixels(fx: &[Resolved], tx: &Tx) -> bool {
    tx.blur > 0.05 || tx.dip[3] > 0.0 || fx.iter().any(|f| f.kind != "shake")
}

/// Applies the per-layer effect stack to a straight-alpha RGBA image. `scale` = image pixels per natural pixel.
pub fn apply(img: &[u8], w: u32, h: u32, natural: (f64, f64), scale: f64, fx: &[Resolved], tx: &Tx) -> Vec<u8> {
    let (w, h) = (w as usize, h as usize);
    let blur_nat = find(fx, "blur").map(|b| b.get("radius", 0)).unwrap_or(0.0) + tx.blur;
    // premultiplied float working copy (blur needs premultiplied to avoid dark fringes)
    let mut src: Vec<f32> = Vec::new();
    let blurred = blur_nat * scale > 0.05;
    if blurred {
        src = img
            .par_chunks(4)
            .flat_map_iter(|p| {
                let a = p[3] as f32 / 255.0;
                [p[0] as f32 / 255.0 * a, p[1] as f32 / 255.0 * a, p[2] as f32 / 255.0 * a, a]
            })
            .collect();
        box_blur(&mut src, w, h, blur_nat * scale);
    }
    let sample = |x: i64, y: i64| -> [f32; 4] {
        let x = x.clamp(0, w as i64 - 1) as usize;
        let y = y.clamp(0, h as i64 - 1) as usize;
        let i = (y * w + x) * 4;
        if blurred {
            let a = src[i + 3];
            if a <= 1e-6 {
                [0.0; 4]
            } else {
                [src[i] / a, src[i + 1] / a, src[i + 2] / a, a]
            }
        } else {
            [img[i] as f32 / 255.0, img[i + 1] as f32 / 255.0, img[i + 2] as f32 / 255.0, img[i + 3] as f32 / 255.0]
        }
    };
    // glow: the bright parts (above the threshold), blurred, added back (premultiplied, from the unblurred picture)
    let glow: Option<(Vec<f32>, f32)> = find(fx, "glow").filter(|g| g.get("amount", 0) > 0.05).map(|g| {
        let thr = (g.get("threshold", 0) as f32 / 100.0).clamp(0.0, 1.0);
        let mut b: Vec<f32> = img
            .par_chunks(4)
            .flat_map_iter(|p| {
                let c = [p[0] as f32 / 255.0, p[1] as f32 / 255.0, p[2] as f32 / 255.0];
                let k = (luma(c) - thr).max(0.0) / (1.0 - thr).max(0.001) * (p[3] as f32 / 255.0);
                [c[0] * k, c[1] * k, c[2] * k, 0.0]
            })
            .collect();
        box_blur(&mut b, w, h, g.get("radius", 0) * scale);
        (b, g.get("amount", 0) as f32 / 100.0)
    });
    let pixel = |x: i64, y: i64| -> usize { (y.clamp(0, h as i64 - 1) as usize * w + x.clamp(0, w as i64 - 1) as usize) * 4 };
    // pixelate: every pixel takes the colour at its block's centre (block size in natural pixels)
    let pix = find(fx, "pixelate").map(|p| p.get("size", 0)).filter(|&b| b > 1.0).map(|b| b * scale);
    let snap = |i: i64, b: f64| -> i64 { (((i as f64 + 0.5) / b).floor() * b + b * 0.5).floor() as i64 };
    // chromatic aberration: red from one side, blue from the other
    let split = find(fx, "rgbsplit").map(|r| {
        let (d, ang) = (r.get("amount", 0) * scale, r.get("angle", 0).to_radians());
        ((d * ang.cos()).round() as i64, (d * ang.sin()).round() as i64)
    });
    let luma_key = find(fx, "lumakey").map(|k| (k.get("threshold", 0) as f32 / 100.0, k.get("softness", 0) as f32 / 100.0, k.get("invert", 0) > 0.5));
    let grain = find(fx, "grain").map(|g| (g.get("amount", 0) as f32 / 100.0, g.get("size", 0).max(0.5) as f32, g.get("seed", 0) as i64));
    let bars = find(fx, "letterbox").map(|b| (b.get("ratio", 0).max(0.1) as f32, [b.get("color", 0) as f32 / 255.0, b.get("color", 1) as f32 / 255.0, b.get("color", 2) as f32 / 255.0]));
    let flip = find(fx, "flip");
    let (fh, fv) = (flip.map(|f| f.get("h", 0) > 0.5).unwrap_or(false), flip.map(|f| f.get("v", 0) > 0.5).unwrap_or(false));
    let sharpen = find(fx, "sharpen").map(|f| f.get("amount", 0) as f32 / 100.0).unwrap_or(0.0);
    let chroma = find(fx, "chromakey");
    let color = find(fx, "color");
    let vig = find(fx, "vignette");
    let lut = find(fx, "lut").and_then(|l| l.data.get("path").and_then(|p| crate::lut::load(p)).map(|t| (t, (l.get("intensity", 0) as f32 / 100.0).clamp(0.0, 1.0))));
    let frame = find(fx, "frame");
    let crop = find(fx, "crop");
    let (cl, ct, cr, cb) = crop
        .map(|c| (c.get("left", 0) / 100.0, c.get("top", 0) / 100.0, c.get("right", 0) / 100.0, c.get("bottom", 0) / 100.0))
        .unwrap_or((0.0, 0.0, 0.0, 0.0));
    // chroma constants
    let key = chroma.map(|c| [c.get("key", 0) as f32 / 255.0, c.get("key", 1) as f32 / 255.0, c.get("key", 2) as f32 / 255.0]).unwrap_or([0.0; 3]);
    let kb = -0.168736 * key[0] - 0.331264 * key[1] + 0.5 * key[2];
    let kr = 0.5 * key[0] - 0.418688 * key[1] - 0.081312 * key[2];
    let (sim, smooth, spill) = chroma
        .map(|c| (c.get("similarity", 0) as f32 / 100.0, c.get("smoothness", 0) as f32 / 100.0, c.get("spill", 0) as f32 / 100.0))
        .unwrap_or((0.0, 0.0, 0.0));
    // colour matrix
    let (exposure, contrast, saturation, temp, tint, hue) = color
        .map(|c| (c.get("exposure", 0), c.get("contrast", 0), c.get("saturation", 0), c.get("temperature", 0), c.get("tint", 0), c.get("hue", 0)))
        .unwrap_or((0.0, 0.0, 100.0, 0.0, 0.0, 0.0));
    // shadows, highlights, vibrance (0 = untouched; older projects have none)
    let (shadows, highlights, vibrance) = color
        .map(|c| (c.get("shadows", 0) as f32, c.get("highlights", 0) as f32, c.get("vibrance", 0) as f32))
        .unwrap_or((0.0, 0.0, 0.0));
    let hr = hue.to_radians();
    let (co, si) = (hr.cos() as f32, hr.sin() as f32);
    let hm = [
        [0.213 + 0.787 * co - 0.213 * si, 0.715 - 0.715 * co - 0.715 * si, 0.072 - 0.072 * co + 0.928 * si],
        [0.213 - 0.213 * co + 0.143 * si, 0.715 + 0.285 * co + 0.140 * si, 0.072 - 0.072 * co - 0.283 * si],
        [0.213 - 0.213 * co - 0.787 * si, 0.715 - 0.715 * co + 0.715 * si, 0.072 + 0.928 * co + 0.072 * si],
    ];
    let expo = 2f32.powf(exposure as f32);
    let (va, vsize, vsoft) = vig.map(|v| (v.get("amount", 0) as f32 / 100.0, v.get("size", 0) as f32 / 100.0, v.get("softness", 0) as f32 / 100.0)).unwrap_or((0.0, 0.0, 0.0));
    let (frad, fbord) = frame.map(|f| (f.get("radius", 0) as f32, f.get("border", 0) as f32)).unwrap_or((0.0, 0.0));
    let fcol = frame.map(|f| [f.get("color", 0) as f32 / 255.0, f.get("color", 1) as f32 / 255.0, f.get("color", 2) as f32 / 255.0]).unwrap_or([1.0; 3]);
    let shp = find(fx, "mask").map(|m| {
        (
            m.get("x", 0) as f32 / 100.0,
            m.get("y", 0) as f32 / 100.0,
            (m.get("width", 0) as f32 / 200.0).max(0.0005),
            (m.get("height", 0) as f32 / 200.0).max(0.0005),
            (m.get("feather", 0) as f32 / 100.0).max(0.0005),
            m.get("ellipse", 0) > 0.5,
            m.get("invert", 0) > 0.5,
        )
    });
    let (nw, nh) = (natural.0 as f32, natural.1 as f32);
    let dip = [tx.dip[0] as f32, tx.dip[1] as f32, tx.dip[2] as f32, tx.dip[3] as f32];

    let mut out = vec![0u8; w * h * 4];
    out.par_chunks_mut(w * 4).enumerate().for_each(|(y, row)| {
        for x in 0..w {
            // uv of this output pixel (pixel centre)
            let u = (x as f32 + 0.5) / w as f32;
            let v = (y as f32 + 0.5) / h as f32;
            let mut sx = if fh { w as i64 - 1 - x as i64 } else { x as i64 };
            let mut sy = if fv { h as i64 - 1 - y as i64 } else { y as i64 };
            if let Some(b) = pix {
                sx = snap(sx, b);
                sy = snap(sy, b);
            }
            let s = sample(sx, sy);
            let mut c = [s[0], s[1], s[2]];
            let mut a = s[3];
            if let Some((dx, dy)) = split {
                let (r, b) = (sample(sx + dx, sy + dy), sample(sx - dx, sy - dy));
                c[0] = r[0];
                c[2] = b[2];
                a = a.max(r[3]).max(b[3]);
            }
            if sharpen > 0.0 {
                let n = [sample(sx + 1, sy), sample(sx - 1, sy), sample(sx, sy + 1), sample(sx, sy - 1)];
                for k in 0..3 {
                    c[k] += sharpen * (4.0 * c[k] - n[0][k] - n[1][k] - n[2][k] - n[3][k]);
                }
            }
            if chroma.is_some() {
                let pb = -0.168736 * c[0] - 0.331264 * c[1] + 0.5 * c[2];
                let pr = 0.5 * c[0] - 0.418688 * c[1] - 0.081312 * c[2];
                let d = ((pb - kb).powi(2) + (pr - kr).powi(2)).sqrt() * 2.0;
                let s1 = sim * 0.6;
                let s2 = s1 + smooth * 0.4 + 0.0001;
                a *= smoothstep(s1, s2, d);
                let f = (1.0 - smoothstep(s1, s2 + 0.25, d)) * spill;
                let l = luma(c);
                for k in 0..3 {
                    c[k] += (l - c[k]) * f;
                }
            }
            if let Some((thr, soft, inv)) = luma_key {
                let m = smoothstep(thr, thr + soft + 0.0001, luma(c));
                a *= if inv { 1.0 - m } else { m };
            }
            if color.is_some() {
                for k in 0..3 {
                    c[k] *= expo;
                    c[k] = (c[k] - 0.5) * (1.0 + contrast as f32 / 100.0) + 0.5;
                }
                let l = luma(c).clamp(0.0, 1.0);
                let lift = shadows * 0.004 * (1.0 - l) * (1.0 - l) + highlights * 0.004 * l * l;
                for ch in c.iter_mut() {
                    *ch += lift;
                }
                c[0] *= 1.0 + temp as f32 * 0.002;
                c[2] *= 1.0 - temp as f32 * 0.002;
                c[1] *= 1.0 - tint as f32 * 0.002;
                let r = hm[0][0] * c[0] + hm[0][1] * c[1] + hm[0][2] * c[2];
                let g = hm[1][0] * c[0] + hm[1][1] * c[1] + hm[1][2] * c[2];
                let b = hm[2][0] * c[0] + hm[2][1] * c[1] + hm[2][2] * c[2];
                c = [r, g, b];
                let l = luma(c);
                for ch in c.iter_mut() {
                    *ch = l + (*ch - l) * (saturation as f32 / 100.0);
                }
                // vibrance: saturates the dull colours more than the vivid ones
                let spread = (c[0].max(c[1]).max(c[2]) - c[0].min(c[1]).min(c[2])).clamp(0.0, 1.0);
                let boost = 1.0 + vibrance / 100.0 * (1.0 - spread);
                let l = luma(c);
                for ch in c.iter_mut() {
                    *ch = (l + (*ch - l) * boost).clamp(0.0, 1.0);
                }
            }
            if let Some((t, mix)) = &lut {
                let g = t.sample([c[0].clamp(0.0, 1.0), c[1].clamp(0.0, 1.0), c[2].clamp(0.0, 1.0)]);
                for k in 0..3 {
                    c[k] = c[k].clamp(0.0, 1.0) + (g[k] - c[k].clamp(0.0, 1.0)) * mix;
                }
            }
            if let Some((buf, amt)) = &glow {
                let i = pixel(sx, sy);
                for k in 0..3 {
                    c[k] += buf[i + k] * amt;
                }
            }
            if vig.is_some() {
                let d = ((u - 0.5).powi(2) + (v - 0.5).powi(2)).sqrt() * std::f32::consts::SQRT_2;
                let outer = (vsize + vsoft * (1.0 - vsize)).max(vsize + 0.001);
                let k = 1.0 - va * smoothstep(vsize, outer, d);
                for ch in c.iter_mut() {
                    *ch *= k;
                }
            }
            if let Some((amt, size, seed)) = grain {
                let n = grain_hash((u * nw / size).floor() as i64, (v * nh / size).floor() as i64, seed) * amt * 0.25;
                for ch in c.iter_mut() {
                    *ch += n;
                }
            }
            if let Some((ratio, col)) = bars {
                // bars above and below a picture of that ratio (none when the layer is already wider)
                let band = nw / ratio / nh;
                if band < 1.0 && (v - 0.5).abs() > band * 0.5 {
                    c = col;
                    a = 1.0;
                }
            }
            if frame.is_some() {
                let (px, py) = (u * nw, v * nh);
                let r = frad.min(nw.min(nh) * 0.5);
                let qx = (px - nw * 0.5).abs() - (nw * 0.5 - r);
                let qy = (py - nh * 0.5).abs() - (nh * 0.5 - r);
                let sd = (qx.max(0.0).powi(2) + qy.max(0.0).powi(2)).sqrt() + qx.max(qy).min(0.0) - r;
                // antialias over one natural pixel, measured in output pixels
                if fbord > 0.0 {
                    let inner = (0.5 - (sd + fbord)).clamp(0.0, 1.0);
                    for k in 0..3 {
                        c[k] = fcol[k] + (c[k] - fcol[k]) * inner;
                    }
                    a = 1.0 + (a - 1.0) * inner;
                }
                a *= (0.5 - sd).clamp(0.0, 1.0);
            }
            if (u as f64) < cl || (v as f64) < ct || (u as f64) > 1.0 - cr || (v as f64) > 1.0 - cb {
                a = 0.0;
            }
            if let Some((mx, my, mw, mh, mf, ell, inv)) = shp {
                let (px, py) = ((u - mx) / mw, (v - my) / mh);
                let d = if ell { (px * px + py * py).sqrt() - 1.0 } else { (px.abs() - 1.0).max(py.abs() - 1.0) };
                let m = (0.5 - d / (2.0 * mf)).clamp(0.0, 1.0);
                a *= if inv { 1.0 - m } else { m };
            }
            for k in 0..3 {
                c[k] += (dip[k] - c[k]) * dip[3];
            }
            let o = x * 4;
            row[o] = (c[0].clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
            row[o + 1] = (c[1].clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
            row[o + 2] = (c[2].clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
            row[o + 3] = (a.clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
        }
    });
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Effect, Prop};

    fn clip_with(kind: &str, params: &[(&str, &[f64])], range: Option<[f64; 2]>) -> Clip {
        let mut c: Clip = serde_json::from_str(r#"{"id":"a","kind":"video","trackId":"t","start":0,"dur":4}"#).unwrap();
        let mut ps = HashMap::new();
        for (k, v) in params {
            ps.insert(k.to_string(), serde_json::from_value::<Prop>(serde_json::json!({ "v": v })).unwrap());
        }
        c.fx.push(Effect { kind: kind.into(), on: true, params: ps, data: HashMap::new(), range });
        c
    }

    /// an image of one colour
    fn plain(w: usize, h: usize, c: [u8; 4]) -> Vec<u8> {
        c.iter().copied().cycle().take(w * h * 4).collect()
    }

    fn run(img: &[u8], w: usize, h: usize, c: &Clip, t: f64) -> Vec<u8> {
        apply(img, w as u32, h as u32, (w as f64, h as f64), 1.0, &resolve(c, t), &Tx::default())
    }

    fn px(img: &[u8], w: usize, x: usize, y: usize) -> [u8; 4] {
        let i = (y * w + x) * 4;
        [img[i], img[i + 1], img[i + 2], img[i + 3]]
    }

    #[test]
    fn a_ranged_effect_is_on_only_inside_its_range() {
        let c = clip_with("pixelate", &[("size", &[4.0])], Some([1.0, 2.0]));
        assert!(resolve(&c, 0.5).is_empty());
        assert_eq!(resolve(&c, 1.5).len(), 1);
        assert!(resolve(&c, 2.0).is_empty());
        // without a range it is on for the whole clip
        let c = clip_with("pixelate", &[("size", &[4.0])], None);
        assert_eq!(resolve(&c, 3.9).len(), 1);
    }

    #[test]
    fn pixelate_makes_blocks() {
        let (w, h) = (8, 8);
        let img: Vec<u8> = (0..w * h).flat_map(|i| [(i * 4) as u8, 0, 0, 255]).collect();
        let out = run(&img, w, h, &clip_with("pixelate", &[("size", &[4.0])], None), 0.0);
        // every pixel of a 4×4 block has the same colour
        for y in 0..4 {
            for x in 0..4 {
                assert_eq!(px(&out, w, x, y), px(&out, w, 0, 0));
                assert_eq!(px(&out, w, x + 4, y + 4), px(&out, w, 4, 4));
            }
        }
        assert_ne!(px(&out, w, 0, 0), px(&out, w, 4, 4));
    }

    #[test]
    fn grain_noise_is_steady_and_bounded() {
        for (x, y, s) in [(0, 0, 0), (5, 9, 3), (-4, 100, 77)] {
            let n = grain_hash(x, y, s);
            assert_eq!(n, grain_hash(x, y, s));
            assert!((-1.0..=1.01).contains(&n), "{n}");
        }
        let c = clip_with("grain", &[("amount", &[60.0]), ("size", &[1.0])], None);
        let img = plain(16, 16, [128, 128, 128, 255]);
        let a = run(&img, 16, 16, &c, 0.0);
        assert_eq!(a, run(&img, 16, 16, &c, 0.01), "same pattern within one grain frame");
        assert_ne!(a, img);
        assert_ne!(a, run(&img, 16, 16, &c, 0.5), "a new pattern later");
    }

    #[test]
    fn letterbox_paints_bars_top_and_bottom() {
        let (w, h) = (16, 16);
        let img = plain(w, h, [200, 200, 200, 255]);
        let out = run(&img, w, h, &clip_with("letterbox", &[("ratio", &[2.0]), ("color", &[0.0, 0.0, 0.0])], None), 0.0);
        assert_eq!(px(&out, w, 8, 0), [0, 0, 0, 255]);
        assert_eq!(px(&out, w, 8, 15), [0, 0, 0, 255]);
        assert_eq!(px(&out, w, 8, 8), [200, 200, 200, 255]);
    }

    #[test]
    fn luma_key_clears_the_dark_parts() {
        let (w, h) = (2, 1);
        let img = [10, 10, 10, 255, 240, 240, 240, 255];
        let out = run(&img, w, h, &clip_with("lumakey", &[("threshold", &[50.0]), ("softness", &[5.0]), ("invert", &[0.0])], None), 0.0);
        assert_eq!(out[3], 0);
        assert_eq!(out[7], 255);
        let out = run(&img, w, h, &clip_with("lumakey", &[("threshold", &[50.0]), ("softness", &[5.0]), ("invert", &[1.0])], None), 0.0);
        assert_eq!(out[3], 255);
        assert_eq!(out[7], 0);
    }

    #[test]
    fn glow_spreads_light_around_bright_spots() {
        let (w, h) = (21, 21);
        let mut img = plain(w, h, [0, 0, 0, 255]);
        let i = (10 * w + 10) * 4;
        img[i..i + 3].copy_from_slice(&[255, 255, 255]);
        let out = run(&img, w, h, &clip_with("glow", &[("amount", &[100.0]), ("radius", &[3.0]), ("threshold", &[50.0])], None), 0.0);
        assert!(px(&out, w, 12, 10)[0] > 0, "light next to the spot");
        assert_eq!(px(&out, w, 0, 0)[0], 0, "far corner stays dark");
    }

    #[test]
    fn rgb_split_moves_red_and_blue_apart() {
        let (w, h) = (9, 1);
        let mut img = plain(w, h, [0, 0, 0, 255]);
        img[4 * 4..4 * 4 + 3].copy_from_slice(&[255, 255, 255]);
        let out = run(&img, w, h, &clip_with("rgbsplit", &[("amount", &[2.0]), ("angle", &[0.0])], None), 0.0);
        // the white pixel's red and blue end up 2 px to either side, green stays
        assert_eq!(px(&out, w, 4, 0)[1], 255);
        let red: Vec<usize> = (0..w).filter(|&x| px(&out, w, x, 0)[0] > 128).collect();
        let blue: Vec<usize> = (0..w).filter(|&x| px(&out, w, x, 0)[2] > 128).collect();
        assert_eq!(red.len(), 1);
        assert_eq!(blue.len(), 1);
        assert_eq!((red[0] as i64 - blue[0] as i64).abs(), 4);
    }
}
