//! CPU compositor: draws RGBA layers through an affine transform into an opaque RGBA canvas.
//! Rows are processed in parallel with rayon.

use rayon::prelude::*;

pub struct Image<'a> {
    pub data: &'a [u8],
    pub w: u32,
    pub h: u32,
    /// true when every pixel is opaque (decoded video) - enables fast paths
    pub opaque: bool,
}

/// dst = M * src, M = [a b c d e f] meaning x' = a*x + c*y + e, y' = b*x + d*y + f
#[derive(Clone, Copy, Debug)]
pub struct Affine {
    pub a: f64,
    pub b: f64,
    pub c: f64,
    pub d: f64,
    pub e: f64,
    pub f: f64,
}

impl Affine {
    /// position + R(rot) * S(scale) * (p - anchor); `src_scale` maps decoded pixels to natural pixels.
    pub fn layer(pos: (f64, f64), scale: (f64, f64), rot_deg: f64, anchor: (f64, f64), src_scale: f64) -> Affine {
        let r = rot_deg.to_radians();
        let (s, c) = r.sin_cos();
        // decoded pixel d = natural * src_scale, so the layer scale shrinks and the anchor grows by src_scale
        let (sx, sy) = (scale.0 / src_scale, scale.1 / src_scale);
        let (ax, ay) = (anchor.0 * src_scale, anchor.1 * src_scale);
        let a = c * sx;
        let b = s * sx;
        let cc = -s * sy;
        let d = c * sy;
        Affine { a, b, c: cc, d, e: pos.0 - (a * ax + cc * ay), f: pos.1 - (b * ax + d * ay) }
    }
    pub fn apply(&self, x: f64, y: f64) -> (f64, f64) {
        (self.a * x + self.c * y + self.e, self.b * x + self.d * y + self.f)
    }
    pub fn invert(&self) -> Option<Affine> {
        let det = self.a * self.d - self.b * self.c;
        if det.abs() < 1e-12 {
            return None;
        }
        let ia = self.d / det;
        let ib = -self.b / det;
        let ic = -self.c / det;
        let id = self.a / det;
        Some(Affine { a: ia, b: ib, c: ic, d: id, e: -(ia * self.e + ic * self.f), f: -(ib * self.e + id * self.f) })
    }
}

/// Premultiplied RGBA (a nested sequence's canvas) to straight alpha, in place, so it can be drawn as a layer.
pub fn unpremultiply(buf: &mut [u8]) {
    buf.par_chunks_mut(4 * 1024).for_each(|chunk| {
        for px in chunk.chunks_exact_mut(4) {
            let a = px[3] as u32;
            if a == 0 {
                px[0] = 0;
                px[1] = 0;
                px[2] = 0;
            } else if a < 255 {
                for k in 0..3 {
                    px[k] = ((px[k] as u32 * 255 + a / 2) / a).min(255) as u8;
                }
            }
        }
    });
}

pub fn fill(dst: &mut [u8], rgba: [u8; 4]) {
    dst.par_chunks_mut(4 * 1024).for_each(|chunk| {
        for px in chunk.chunks_exact_mut(4) {
            px.copy_from_slice(&rgba);
        }
    });
}

#[inline]
fn texel(img: &Image, x: i64, y: i64) -> [f32; 4] {
    if x < 0 || y < 0 || x >= img.w as i64 || y >= img.h as i64 {
        return [0.0; 4];
    }
    let i = ((y as usize) * img.w as usize + x as usize) * 4;
    let p = &img.data[i..i + 4];
    let a = p[3] as f32 / 255.0;
    // premultiply while sampling
    [p[0] as f32 * a, p[1] as f32 * a, p[2] as f32 * a, a]
}

/// Layer blend modes (twin: blendMode in src/gl.ts). Colours are straight, 0..1.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Blend {
    Normal,
    Multiply,
    Screen,
    Overlay,
    SoftLight,
    Add,
    Darken,
    Lighten,
    ColorDodge,
    ColorBurn,
    HardLight,
    LinearBurn,
    LinearLight,
    Difference,
    Exclusion,
    Subtract,
    Divide,
}

impl Blend {
    pub fn parse(s: Option<&str>) -> Blend {
        match s.unwrap_or("normal") {
            "multiply" => Blend::Multiply,
            "screen" => Blend::Screen,
            "overlay" => Blend::Overlay,
            "softLight" => Blend::SoftLight,
            "add" => Blend::Add,
            "darken" => Blend::Darken,
            "lighten" => Blend::Lighten,
            "colorDodge" => Blend::ColorDodge,
            "colorBurn" => Blend::ColorBurn,
            "hardLight" => Blend::HardLight,
            "linearBurn" => Blend::LinearBurn,
            "linearLight" => Blend::LinearLight,
            "difference" => Blend::Difference,
            "exclusion" => Blend::Exclusion,
            "subtract" => Blend::Subtract,
            "divide" => Blend::Divide,
            _ => Blend::Normal,
        }
    }
    #[inline]
    fn mix(self, cb: f32, cs: f32) -> f32 {
        match self {
            Blend::Normal => cs,
            Blend::Multiply => cb * cs,
            Blend::Screen => 1.0 - (1.0 - cb) * (1.0 - cs),
            Blend::Overlay => {
                if cb < 0.5 {
                    2.0 * cb * cs
                } else {
                    1.0 - 2.0 * (1.0 - cb) * (1.0 - cs)
                }
            }
            // pegtop soft light: continuous and cheap
            Blend::SoftLight => (1.0 - 2.0 * cs) * cb * cb + 2.0 * cs * cb,
            Blend::Add => (cb + cs).min(1.0),
            Blend::Darken => cb.min(cs),
            Blend::Lighten => cb.max(cs),
            Blend::ColorDodge => {
                if cs >= 1.0 {
                    1.0
                } else {
                    (cb / (1.0 - cs)).min(1.0)
                }
            }
            Blend::ColorBurn => {
                if cs <= 0.0 {
                    if cb >= 1.0 {
                        1.0
                    } else {
                        0.0
                    }
                } else {
                    1.0 - ((1.0 - cb) / cs).min(1.0)
                }
            }
            Blend::HardLight => {
                if cs < 0.5 {
                    2.0 * cb * cs
                } else {
                    1.0 - 2.0 * (1.0 - cb) * (1.0 - cs)
                }
            }
            Blend::LinearBurn => (cb + cs - 1.0).max(0.0),
            Blend::LinearLight => (cb + 2.0 * cs - 1.0).clamp(0.0, 1.0),
            Blend::Difference => (cb - cs).abs(),
            Blend::Exclusion => cb + cs - 2.0 * cb * cs,
            Blend::Subtract => (cb - cs).max(0.0),
            Blend::Divide => {
                if cs <= 0.0 {
                    1.0
                } else {
                    (cb / cs).min(1.0)
                }
            }
        }
    }
}

pub fn draw(dst: &mut [u8], dw: u32, dh: u32, img: &Image, m: Affine, opacity: f32, mask: Option<[f64; 4]>) {
    draw_blend(dst, dw, dh, img, m, opacity, mask, Blend::Normal)
}

pub fn draw_blend(dst: &mut [u8], dw: u32, dh: u32, img: &Image, m: Affine, opacity: f32, mask: Option<[f64; 4]>, blend: Blend) {
    if opacity <= 0.0 || img.w == 0 || img.h == 0 {
        return;
    }
    // fast path: integer translation, unit scale, no rotation, opaque, full opacity
    let unit = (m.a - 1.0).abs() < 1e-6 && (m.d - 1.0).abs() < 1e-6 && m.b.abs() < 1e-9 && m.c.abs() < 1e-9;
    if unit && blend == Blend::Normal && mask.is_none() && opacity >= 1.0 && img.opaque && (m.e - m.e.round()).abs() < 1e-6 && (m.f - m.f.round()).abs() < 1e-6 {
        let ox = m.e.round() as i64;
        let oy = m.f.round() as i64;
        let x0 = ox.max(0);
        let x1 = (ox + img.w as i64).min(dw as i64);
        if x1 <= x0 {
            return;
        }
        let row_bytes = dw as usize * 4;
        dst.par_chunks_mut(row_bytes).enumerate().for_each(|(y, row)| {
            let sy = y as i64 - oy;
            if sy < 0 || sy >= img.h as i64 {
                return;
            }
            let s0 = ((sy as usize) * img.w as usize + (x0 - ox) as usize) * 4;
            let n = (x1 - x0) as usize * 4;
            row[x0 as usize * 4..x0 as usize * 4 + n].copy_from_slice(&img.data[s0..s0 + n]);
        });
        return;
    }
    let Some(inv) = m.invert() else { return };
    // bounding box of the transformed source rect
    let corners = [(0.0, 0.0), (img.w as f64, 0.0), (0.0, img.h as f64), (img.w as f64, img.h as f64)];
    let (mut minx, mut miny, mut maxx, mut maxy) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
    for (x, y) in corners {
        let (px, py) = m.apply(x, y);
        minx = minx.min(px);
        miny = miny.min(py);
        maxx = maxx.max(px);
        maxy = maxy.max(py);
    }
    if let Some(r) = mask {
        minx = minx.max(r[0]);
        miny = miny.max(r[1]);
        maxx = maxx.min(r[2] - 1.0);
        maxy = maxy.min(r[3] - 1.0);
    }
    let x0 = (minx.floor() as i64 - 1).max(0) as usize;
    let y0 = (miny.floor() as i64 - 1).max(0) as usize;
    let x1 = (maxx.ceil() as i64 + 1).min(dw as i64).max(0) as usize;
    let y1 = (maxy.ceil() as i64 + 1).min(dh as i64).max(0) as usize;
    // pixel centres strictly inside the mask, matching the shader's test
    let (mx0, my0, mx1, my1) = mask.map(|r| (r[0], r[1], r[2], r[3])).unwrap_or((f64::MIN, f64::MIN, f64::MAX, f64::MAX));
    if x1 <= x0 || y1 <= y0 {
        return;
    }
    let row_bytes = dw as usize * 4;
    let (sw, sh) = (img.w as f64, img.h as f64);
    dst[y0 * row_bytes..y1 * row_bytes]
        .par_chunks_mut(row_bytes)
        .enumerate()
        .for_each(|(ry, row)| {
            let y = (y0 + ry) as f64 + 0.5;
            if y < my0 || y >= my1 {
                return;
            }
            for x in x0..x1 {
                let xc = x as f64 + 0.5;
                if xc < mx0 || xc >= mx1 {
                    continue;
                }
                let (sx, sy) = inv.apply(x as f64 + 0.5, y);
                if sx < -0.5 || sy < -0.5 || sx > sw + 0.5 || sy > sh + 0.5 {
                    continue;
                }
                let fx = sx - 0.5;
                let fy = sy - 0.5;
                let ix = fx.floor();
                let iy = fy.floor();
                let tx = (fx - ix) as f32;
                let ty = (fy - iy) as f32;
                let (ix, iy) = (ix as i64, iy as i64);
                let p00 = texel(img, ix, iy);
                let p10 = texel(img, ix + 1, iy);
                let p01 = texel(img, ix, iy + 1);
                let p11 = texel(img, ix + 1, iy + 1);
                let mut c = [0f32; 4];
                for k in 0..4 {
                    let top = p00[k] + (p10[k] - p00[k]) * tx;
                    let bot = p01[k] + (p11[k] - p01[k]) * tx;
                    c[k] = top + (bot - top) * ty;
                }
                let a = c[3] * opacity;
                if a <= 0.0 {
                    continue;
                }
                let o = x * 4;
                let d = &mut row[o..o + 4];
                let inv_a = 1.0 - a;
                if blend == Blend::Normal {
                    for k in 0..3 {
                        let v = c[k] * opacity + d[k] as f32 * inv_a;
                        d[k] = v.clamp(0.0, 255.0) as u8;
                    }
                } else {
                    // result = cb (1 - a) + B(cb, cs) a, with straight colours
                    for k in 0..3 {
                        let cb = d[k] as f32 / 255.0;
                        let cs = (c[k] / c[3].max(1e-6) / 255.0).clamp(0.0, 1.0);
                        let v = cb * inv_a + blend.mix(cb, cs) * a;
                        d[k] = (v * 255.0).clamp(0.0, 255.0) as u8;
                    }
                }
                // premultiplied "over": stays 255 on the opaque export canvas, accumulates on a nested (transparent) one
                d[3] = (a * 255.0 + d[3] as f32 * inv_a).round().min(255.0) as u8;
            }
        });
}

#[cfg(test)]
mod tests {
    use super::Blend;

    fn close(a: f32, b: f32) -> bool {
        (a - b).abs() < 1e-5
    }

    #[test]
    fn new_blend_modes_parse_and_mix_like_the_shader() {
        let cases: [(&str, Blend, f32, f32, f32); 11] = [
            ("colorDodge", Blend::ColorDodge, 0.25, 0.5, 0.5),
            ("colorBurn", Blend::ColorBurn, 0.75, 0.5, 0.5),
            ("hardLight", Blend::HardLight, 0.5, 0.25, 0.25),
            ("hardLight", Blend::HardLight, 0.5, 0.75, 0.75),
            ("linearBurn", Blend::LinearBurn, 0.75, 0.5, 0.25),
            ("linearLight", Blend::LinearLight, 0.5, 0.75, 1.0),
            ("difference", Blend::Difference, 0.2, 0.7, 0.5),
            ("exclusion", Blend::Exclusion, 0.5, 0.5, 0.5),
            ("subtract", Blend::Subtract, 0.3, 0.5, 0.0),
            ("divide", Blend::Divide, 0.25, 0.5, 0.5),
            ("divide", Blend::Divide, 0.25, 0.0, 1.0),
        ];
        for (name, mode, cb, cs, want) in cases {
            assert_eq!(Blend::parse(Some(name)), mode, "{name}");
            let got = mode.mix(cb, cs);
            assert!(close(got, want), "{name}({cb}, {cs}) = {got}, want {want}");
        }
    }

    #[test]
    fn dodge_and_burn_edges_stay_in_range() {
        assert!(close(Blend::ColorDodge.mix(0.3, 1.0), 1.0));
        assert!(close(Blend::ColorBurn.mix(0.3, 0.0), 0.0));
        assert!(close(Blend::ColorBurn.mix(1.0, 0.0), 1.0));
        for i in 0..=10 {
            for j in 0..=10 {
                let (cb, cs) = (i as f32 / 10.0, j as f32 / 10.0);
                for m in [Blend::ColorDodge, Blend::ColorBurn, Blend::LinearLight, Blend::Divide, Blend::Subtract, Blend::LinearBurn] {
                    let v = m.mix(cb, cs);
                    assert!((0.0..=1.0).contains(&v), "{m:?}({cb}, {cs}) = {v}");
                }
            }
        }
        assert_eq!(Blend::parse(Some("nope")), Blend::Normal);
    }
}
