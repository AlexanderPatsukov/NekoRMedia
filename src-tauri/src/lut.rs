//! 3D colour lookup tables (.cube). Sampling is trilinear with the same texel-centre mapping as the
//! WebGL monitor (src/gl.ts: 3D texture, coord = c * (N-1)/N + 0.5/N).
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

pub struct Lut {
    pub n: usize,
    /// r fastest, then g, then b
    pub data: Vec<[f32; 3]>,
}

pub fn parse_cube(text: &str) -> anyhow::Result<Lut> {
    let mut n = 0usize;
    let mut data = Vec::new();
    let (mut lo, mut hi) = ([0f32; 3], [1f32; 3]);
    for line in text.lines() {
        let l = line.trim();
        if l.is_empty() || l.starts_with('#') {
            continue;
        }
        let mut it = l.split_whitespace();
        let first = it.next().unwrap_or("");
        match first {
            "LUT_3D_SIZE" => n = it.next().and_then(|v| v.parse().ok()).unwrap_or(0),
            "DOMAIN_MIN" => {
                for (k, v) in it.take(3).enumerate() {
                    lo[k] = v.parse().unwrap_or(0.0);
                }
            }
            "DOMAIN_MAX" => {
                for (k, v) in it.take(3).enumerate() {
                    hi[k] = v.parse().unwrap_or(1.0);
                }
            }
            "TITLE" | "LUT_1D_SIZE" | "LUT_3D_INPUT_RANGE" => {}
            _ => {
                if let (Ok(r), Some(g), Some(b)) = (first.parse::<f32>(), it.next(), it.next()) {
                    let (g, b): (f32, f32) = (g.parse().unwrap_or(0.0), b.parse().unwrap_or(0.0));
                    data.push([(r - lo[0]) / (hi[0] - lo[0]), (g - lo[1]) / (hi[1] - lo[1]), (b - lo[2]) / (hi[2] - lo[2])]);
                }
            }
        }
    }
    if n < 2 || data.len() != n * n * n {
        anyhow::bail!("not a 3D .cube LUT (size {n}, {} entries)", data.len());
    }
    Ok(Lut { n, data })
}

static CACHE: OnceLock<Mutex<HashMap<String, Arc<Lut>>>> = OnceLock::new();

/// Parsed LUT for a file, cached for the whole export.
pub fn load(path: &str) -> Option<Arc<Lut>> {
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(l) = cache.lock().unwrap().get(path) {
        return Some(l.clone());
    }
    let text = std::fs::read_to_string(path).ok()?;
    let lut = Arc::new(parse_cube(&text).ok()?);
    cache.lock().unwrap().insert(path.to_string(), lut.clone());
    Some(lut)
}

impl Lut {
    /// Trilinear lookup of a 0..1 colour.
    pub fn sample(&self, c: [f32; 3]) -> [f32; 3] {
        let n = self.n;
        let nf = n as f32;
        // texel-centre coordinate as the GPU sees it, then back to lattice space
        let pos = |v: f32| -> (usize, usize, f32) {
            let t = v.clamp(0.0, 1.0) * (nf - 1.0) / nf + 0.5 / nf;
            let x = (t * nf - 0.5).clamp(0.0, nf - 1.0);
            let i = x.floor() as usize;
            let j = (i + 1).min(n - 1);
            (i, j, x - i as f32)
        };
        let (r0, r1, fr) = pos(c[0]);
        let (g0, g1, fg) = pos(c[1]);
        let (b0, b1, fb) = pos(c[2]);
        let at = |r: usize, g: usize, b: usize| self.data[r + g * n + b * n * n];
        let mut out = [0f32; 3];
        for k in 0..3 {
            let c00 = at(r0, g0, b0)[k] * (1.0 - fr) + at(r1, g0, b0)[k] * fr;
            let c10 = at(r0, g1, b0)[k] * (1.0 - fr) + at(r1, g1, b0)[k] * fr;
            let c01 = at(r0, g0, b1)[k] * (1.0 - fr) + at(r1, g0, b1)[k] * fr;
            let c11 = at(r0, g1, b1)[k] * (1.0 - fr) + at(r1, g1, b1)[k] * fr;
            let c0 = c00 * (1.0 - fg) + c10 * fg;
            let c1 = c01 * (1.0 - fg) + c11 * fg;
            out[k] = c0 * (1.0 - fb) + c1 * fb;
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn identity_lut_is_identity() {
        let mut s = String::from("LUT_3D_SIZE 2\n");
        for b in 0..2 {
            for g in 0..2 {
                for r in 0..2 {
                    s += &format!("{r} {g} {b}\n");
                }
            }
        }
        let l = parse_cube(&s).unwrap();
        let o = l.sample([0.25, 0.5, 0.75]);
        assert!((o[0] - 0.25).abs() < 1e-5 && (o[1] - 0.5).abs() < 1e-5 && (o[2] - 0.75).abs() < 1e-5);
    }
}
