//! Our own screen capture (the "Own screen capture" setting): Desktop Duplication straight from Rust, instead of an
//! ffmpeg running `ddagrab` for each display.
//!
//! ddagrab paces itself with a sleep inside that ffmpeg, on Windows' 15.6 ms tick, so at 60 fps its frames come
//! unevenly and the run holds one twice and skips the next now and then. Here the display is read on our own clock
//! (the 1 ms timer the session asks for), the newest picture each time; the cursor is drawn in, and the picture is
//! turned into BT.709 yuv420p (like the ffmpeg's `scale`) for the same `relay` that sends ffmpeg's frames.
//!
//! The conversion and the cursor are plain functions (tested everywhere); the capture itself only builds on Windows.
#![cfg_attr(not(windows), allow(dead_code))]

/// BGRA (straight from Desktop Duplication) to I420, BT.709 limited range, in 16-bit fixed point.
/// Y = 16 + 0.1826 R + 0.6142 G + 0.0620 B; Cb = 128 − 0.1006 R − 0.3386 G + 0.4392 B; Cr = 128 + 0.4392 R − 0.3989 G − 0.0403 B
const YR: i32 = 11966;
const YG: i32 = 40254;
const YB: i32 = 4064;
const UR: i32 = -6596;
const UG: i32 = -22188;
const UB: i32 = 28784;
const VR: i32 = 28784;
const VG: i32 = -26145;
const VB: i32 = -2639;

#[inline]
fn luma(p: [u8; 3]) -> u8 {
    ((YR * p[0] as i32 + YG * p[1] as i32 + YB * p[2] as i32 + (16 << 16) + 32768) >> 16) as u8
}

/// Cb and Cr of the sum of four pixels' red, green and blue.
#[inline]
fn chroma(r: i32, g: i32, b: i32) -> (u8, u8) {
    let u = (UR * r + UG * g + UB * b + (128 << 18) + (1 << 17)) >> 18;
    let v = (VR * r + VG * g + VB * b + (128 << 18) + (1 << 17)) >> 18;
    (u.clamp(0, 255) as u8, v.clamp(0, 255) as u8)
}

/// The I420 picture (`w`×`h`, both even, `out` w·h·3/2 bytes) whose pixel (column `i`, row `j`) `px(i, j)` gives
/// (red, green, blue). Rows go to all the cores.
pub fn to_i420<P: Fn(usize, usize) -> [u8; 3] + Sync>(px: P, w: usize, h: usize, out: &mut [u8]) {
    use rayon::prelude::*;
    let (cw, ch) = (w / 2, h / 2);
    if w == 0 || h == 0 || out.len() < w * h + 2 * cw * ch {
        return;
    }
    let (y, uv) = out.split_at_mut(w * h);
    let (u, v) = uv.split_at_mut(cw * ch);
    y.par_chunks_mut(2 * w).zip(u.par_chunks_mut(cw.max(1))).zip(v.par_chunks_mut(cw.max(1))).enumerate().for_each(|(j, ((yr, ur), vr))| {
        let (s0, s1) = (2 * j, (2 * j + 1).min(h - 1));
        let (top, bottom) = yr.split_at_mut(w);
        for i in 0..cw {
            let (x0, x1) = (2 * i, 2 * i + 1);
            let (a, b, c, d) = (px(x0, s0), px(x1, s0), px(x0, s1), px(x1, s1));
            top[2 * i] = luma(a);
            top[2 * i + 1] = luma(b);
            if !bottom.is_empty() {
                bottom[2 * i] = luma(c);
                bottom[2 * i + 1] = luma(d);
            }
            let sum = |k: usize| a[k] as i32 + b[k] as i32 + c[k] as i32 + d[k] as i32;
            let (cb, cr) = chroma(sum(0), sum(1), sum(2));
            ur[i] = cb;
            vr[i] = cr;
        }
    });
}

/// Which pixel of the picture each of `n` columns (or rows) shows, for `len` pixels from `start` (nearest pixel, from
/// the middle of each), none past `limit`.
pub fn sample_map(start: usize, len: usize, n: usize, limit: usize) -> Vec<usize> {
    let last = limit.saturating_sub(1);
    (0..n).map(|i| (start + (2 * i + 1) * len / (2 * n.max(1))).min(last)).collect()
}

/// The pointer as Desktop Duplication gives it: where its shape's top-left corner is (on the display), whether it
/// shows, and its shape.
#[derive(Clone, Default, Debug)]
pub struct Pointer {
    pub visible: bool,
    pub x: i32,
    pub y: i32,
    /// 1: monochrome (an AND mask over an XOR mask, a bit a pixel, so `height` is twice the shape's); 2: colour (BGRA,
    /// blended by its alpha); 4: masked colour (BGRA; alpha 0: the colour, 0xFF: XOR with the screen)
    pub kind: u32,
    pub width: u32,
    pub height: u32,
    pub pitch: u32,
    pub shape: Vec<u8>,
}

impl Pointer {
    /// The shape's height on screen.
    fn rows(&self) -> u32 {
        if self.kind == 1 {
            self.height / 2
        } else {
            self.height
        }
    }
    /// Whether it shows over the display's pixel (`x`, `y`).
    #[inline]
    pub fn covers(&self, x: usize, y: usize) -> bool {
        let (dx, dy) = (x as i64 - self.x as i64, y as i64 - self.y as i64);
        self.visible && !self.shape.is_empty() && dx >= 0 && dy >= 0 && dx < self.width as i64 && dy < self.rows() as i64
    }
    /// The display's pixel (`x`, `y`, red, green, blue `p`) with the pointer over it.
    pub fn blend(&self, x: usize, y: usize, p: [u8; 3]) -> [u8; 3] {
        if !self.covers(x, y) {
            return p;
        }
        let (dx, dy) = ((x as i64 - self.x as i64) as usize, (y as i64 - self.y as i64) as usize);
        let pitch = self.pitch as usize;
        match self.kind {
            1 => {
                let bit = |row: usize| -> bool {
                    let i = row * pitch + dx / 8;
                    self.shape.get(i).map(|b| b & (0x80 >> (dx % 8)) != 0).unwrap_or(false)
                };
                let (and, xor) = (bit(dy), bit(dy + self.rows() as usize));
                let m = if and { 0xFF } else { 0 };
                let x = if xor { 0xFF } else { 0 };
                [(p[0] & m) ^ x, (p[1] & m) ^ x, (p[2] & m) ^ x]
            }
            2 | 4 => {
                let i = dy * pitch + dx * 4;
                let Some(s) = self.shape.get(i..i + 4) else { return p };
                let c = [s[2], s[1], s[0]];
                if self.kind == 2 {
                    let a = s[3] as u32;
                    let mix = |c: u8, d: u8| ((c as u32 * a + d as u32 * (255 - a) + 127) / 255) as u8;
                    [mix(c[0], p[0]), mix(c[1], p[1]), mix(c[2], p[2])]
                } else if s[3] == 0 {
                    c
                } else {
                    [p[0] ^ c[0], p[1] ^ c[1], p[2] ^ c[2]]
                }
            }
            _ => p,
        }
    }
}

/// How a display is turned: 0 (or unknown) not, 1 a quarter turn (DXGI's ROTATE90), 2 a half, 3 three quarters. The
/// picture Desktop Duplication gives stays the way the screen itself scans; `turned` finds the picture's pixel (column,
/// row) for the display's (`x`, `y`), the display being `dw`×`dh` as the desktop has it.
#[inline]
pub fn turned(turn: u8, x: usize, y: usize, dw: usize, dh: usize) -> (usize, usize) {
    match turn {
        1 => (y, dw - 1 - x),
        2 => (dw - 1 - x, dh - 1 - y),
        3 => (dh - 1 - y, x),
        _ => (x, y),
    }
}

/// Where the display's pixel (`x`, `y`) starts in the picture (`pitch` bytes a row, 4 a pixel) is a part that
/// depends on `x` alone plus one on `y` alone, whichever way the display is turned (see `turned`): those two parts for
/// columns `xs` and rows `ys`, so each pixel costs one addition.
pub fn offsets(turn: u8, xs: &[usize], ys: &[usize], dw: usize, dh: usize, pitch: usize) -> (Vec<isize>, Vec<isize>) {
    let at = |x: usize, y: usize| {
        let (c, r) = turned(turn, x, y, dw, dh);
        (r * pitch + c * 4) as isize
    };
    // the column's part is what x adds to (0, 0) (it can be negative); the row's carries (0, 0) itself
    let col = |x: usize| at(x, 0) - at(0, 0);
    let row = |y: usize| at(0, y);
    (xs.iter().map(|&x| col(x)).collect(), ys.iter().map(|&y| row(y)).collect())
}

#[cfg(windows)]
pub use win::grab;

#[cfg(windows)]
mod win {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::{Duration, Instant};
    use windows::core::Interface;
    use windows::Win32::Foundation::HMODULE;
    use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_UNKNOWN;
    use windows::Win32::Graphics::Direct3D11::*;
    use windows::Win32::Graphics::Dxgi::Common::*;
    use windows::Win32::Graphics::Dxgi::*;

    /// One display's duplication and what it needs.
    struct Dup {
        ctx: ID3D11DeviceContext,
        device: ID3D11Device,
        dup: IDXGIOutputDuplication,
        /// where its picture is read from (made at the picture's size when the first one comes)
        staging: Option<(ID3D11Texture2D, u32, u32)>,
        turn: u8,
        /// whether a picture came since the duplication started
        fresh: bool,
    }

    /// Desktop Duplication of display `index` (the first graphics card's outputs, as ddagrab's `output_idx`).
    fn open(index: u32) -> windows::core::Result<Dup> {
        unsafe {
            let factory: IDXGIFactory1 = CreateDXGIFactory1()?;
            let adapter = factory.EnumAdapters1(0)?;
            let output = adapter.EnumOutputs(index)?;
            let mut device = None;
            let mut ctx = None;
            D3D11CreateDevice(&adapter, D3D_DRIVER_TYPE_UNKNOWN, HMODULE::default(), D3D11_CREATE_DEVICE_BGRA_SUPPORT, None, D3D11_SDK_VERSION, Some(&mut device), None, Some(&mut ctx))?;
            let (device, ctx) = (device.ok_or_else(windows::core::Error::empty)?, ctx.ok_or_else(windows::core::Error::empty)?);
            // DuplicateOutput1 (Windows 10 1703+) asks for 8-bit BGRA even from an HDR display; else the older one
            let dup = match output.cast::<IDXGIOutput5>() {
                Ok(o5) => match o5.DuplicateOutput1(&device, 0, &[DXGI_FORMAT_B8G8R8A8_UNORM]) {
                    Ok(d) => d,
                    Err(_) => output.cast::<IDXGIOutput1>()?.DuplicateOutput(&device)?,
                },
                Err(_) => output.cast::<IDXGIOutput1>()?.DuplicateOutput(&device)?,
            };
            let turn = match dup.GetDesc().Rotation {
                DXGI_MODE_ROTATION_ROTATE90 => 1,
                DXGI_MODE_ROTATION_ROTATE180 => 2,
                DXGI_MODE_ROTATION_ROTATE270 => 3,
                _ => 0,
            };
            Ok(Dup { ctx, device, dup, staging: None, turn, fresh: false })
        }
    }

    impl Dup {
        /// The newest picture and pointer, if anything changed (false: nothing new). An error: the duplication is lost
        /// (a fullscreen game, the sign-in screen, a new display mode) and has to be made again.
        fn take(&mut self, pointer: &mut Pointer, want_pointer: bool) -> windows::core::Result<bool> {
            unsafe {
                let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
                let mut res: Option<IDXGIResource> = None;
                match self.dup.AcquireNextFrame(0, &mut info, &mut res) {
                    Ok(()) => {}
                    Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => return Ok(false),
                    Err(e) => return Err(e),
                }
                let mut changed = false;
                let done = (|| -> windows::core::Result<()> {
                    if info.LastPresentTime != 0 || !self.fresh {
                        if let Some(r) = &res {
                            let tex: ID3D11Texture2D = r.cast()?;
                            let mut d = D3D11_TEXTURE2D_DESC::default();
                            tex.GetDesc(&mut d);
                            if self.staging.as_ref().map(|s| (s.1, s.2)) != Some((d.Width, d.Height)) {
                                let sd = D3D11_TEXTURE2D_DESC {
                                    Width: d.Width,
                                    Height: d.Height,
                                    MipLevels: 1,
                                    ArraySize: 1,
                                    Format: d.Format,
                                    SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                                    Usage: D3D11_USAGE_STAGING,
                                    BindFlags: 0,
                                    CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                                    MiscFlags: 0,
                                };
                                let mut t = None;
                                self.device.CreateTexture2D(&sd, None, Some(&mut t))?;
                                self.staging = t.map(|t| (t, d.Width, d.Height));
                            }
                            if let Some((s, _, _)) = &self.staging {
                                self.ctx.CopyResource(s, &tex);
                                self.fresh = true;
                                changed = true;
                            }
                        }
                    }
                    if want_pointer && info.LastMouseUpdateTime != 0 {
                        let (v, p) = (info.PointerPosition.Visible.as_bool(), info.PointerPosition.Position);
                        if v != pointer.visible || p.x != pointer.x || p.y != pointer.y {
                            changed = true;
                        }
                        pointer.visible = v;
                        pointer.x = p.x;
                        pointer.y = p.y;
                        if info.PointerShapeBufferSize > 0 {
                            let mut buf = vec![0u8; info.PointerShapeBufferSize as usize];
                            let (mut need, mut si) = (0u32, DXGI_OUTDUPL_POINTER_SHAPE_INFO::default());
                            if self.dup.GetFramePointerShape(buf.len() as u32, buf.as_mut_ptr().cast(), &mut need, &mut si).is_ok() {
                                pointer.kind = si.Type;
                                pointer.width = si.Width;
                                pointer.height = si.Height;
                                pointer.pitch = si.Pitch;
                                pointer.shape = buf;
                                changed = true;
                            }
                        }
                    }
                    Ok(())
                })();
                let _ = self.dup.ReleaseFrame();
                done.map(|_| changed)
            }
        }

        /// The picture as I420 into `out` (`w`×`h`): the part `rect` (x, y, width, height on the display; none: all of
        /// it), the pointer drawn in.
        fn convert(&self, rect: Option<[i32; 4]>, w: usize, h: usize, pointer: &Pointer, out: &mut [u8]) -> bool {
            let Some((s, tw, th)) = &self.staging else { return false };
            unsafe {
                let mut m = D3D11_MAPPED_SUBRESOURCE::default();
                if self.ctx.Map(s, 0, D3D11_MAP_READ, 0, Some(&mut m)).is_err() || m.pData.is_null() {
                    return false;
                }
                let (tw, th) = (*tw as usize, *th as usize);
                let (dw, dh) = if self.turn % 2 == 1 { (th, tw) } else { (tw, th) };
                let [x, y, rw, rh] = rect.unwrap_or([0, 0, dw as i32, dh as i32]);
                let (x, y) = (x.max(0) as usize, y.max(0) as usize);
                let xs = sample_map(x, rw.max(1) as usize, w, dw);
                let ys = sample_map(y, rh.max(1) as usize, h, dh);
                let pitch = m.RowPitch as usize;
                let pic = std::slice::from_raw_parts(m.pData as *const u8, pitch * (th - 1) + tw * 4);
                let (cols, rows) = offsets(self.turn, &xs, &ys, dw, dh, pitch);
                let px = |i: usize, j: usize| {
                    let o = (cols[i] + rows[j]) as usize;
                    let p = [pic[o + 2], pic[o + 1], pic[o]];
                    if pointer.covers(xs[i], ys[j]) {
                        pointer.blend(xs[i], ys[j], p)
                    } else {
                        p
                    }
                };
                to_i420(px, w, h, out);
                self.ctx.Unmap(s, 0);
            }
            true
        }
    }

    /// Display `index` (all of it or the part `rect`: x, y, width, height), `w`×`h` I420 BT.709 frames `fps` times a
    /// second to `publish`, the pointer drawn in or not, until `stop`. Each tick gives the newest picture (the last one
    /// again when nothing changed); a lost duplication is made again every half second meanwhile, holding the picture.
    pub fn grab(index: u32, rect: Option<[i32; 4]>, w: u32, h: u32, fps: u32, cursor: bool, stop: &AtomicBool, mut publish: impl FnMut(&[u8])) {
        let (w, h) = (w as usize, h as usize);
        let debug = std::env::var_os("NV_CAPTURE_DEBUG").is_some();
        let period = Duration::from_secs_f64(1.0 / fps.max(1) as f64);
        let mut frame = vec![0u8; w * h * 3 / 2];
        let mut have = false;
        let mut pointer = Pointer::default();
        let mut dup: Option<Dup> = None;
        let mut retry = Instant::now();
        let mut next = Instant::now();
        while !stop.load(Ordering::Relaxed) {
            if dup.is_none() && Instant::now() >= retry {
                match open(index) {
                    Ok(d) => dup = Some(d),
                    Err(e) => {
                        if debug {
                            crate::elog!("own capture of display {index}: {e}, trying again");
                        }
                        retry = Instant::now() + Duration::from_millis(500);
                    }
                }
            }
            if let Some(d) = &mut dup {
                match d.take(&mut pointer, cursor) {
                    Ok(true) => have |= d.convert(rect, w, h, &pointer, &mut frame),
                    Ok(false) => {}
                    Err(e) => {
                        if debug {
                            crate::elog!("own capture of display {index} lost: {e}");
                        }
                        dup = None;
                        retry = Instant::now() + Duration::from_millis(500);
                    }
                }
            }
            if have {
                publish(&frame);
            }
            // the next tick (the session's 1 ms timer makes the sleep that close); one missed is not made up
            next += period;
            let now = Instant::now();
            if next <= now {
                next = now + period;
            }
            std::thread::sleep(next - now);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn one(rgb: [u8; 3]) -> (u8, u8, u8) {
        let mut out = vec![0u8; 6];
        to_i420(|_, _| rgb, 2, 2, &mut out);
        (out[0], out[4], out[5])
    }

    /// The same numbers ffmpeg's `scale=out_color_matrix=bt709:out_range=tv` gives (see capture's `rgb_becomes_bt709`).
    #[test]
    fn bt709_limited() {
        assert_eq!(one([255, 0, 0]), (63, 102, 240));
        assert_eq!(one([0, 255, 0]), (173, 42, 26));
        assert_eq!(one([0, 0, 255]), (32, 240, 118));
        assert_eq!(one([255, 255, 255]), (235, 128, 128));
        assert_eq!(one([0, 0, 0]), (16, 128, 128));
    }

    #[test]
    fn planes_rows_and_scaling() {
        // a 4×2 picture: left half red, right half blue, to 2×2 (each column one of the halves)
        let xs = sample_map(0, 4, 2, 4);
        let ys = sample_map(0, 2, 2, 2);
        assert_eq!((xs.clone(), ys), (vec![1, 3], vec![0, 1]));
        let px = |i: usize, _j: usize| if xs[i] < 2 { [255, 0, 0] } else { [0, 0, 255] };
        let mut out = vec![0u8; 6];
        to_i420(px, 2, 2, &mut out);
        assert_eq!(&out[..4], &[63, 32, 63, 32]);
        // the chroma of the two averaged
        let (u, v) = chroma(2 * 255, 0, 2 * 255);
        assert_eq!((out[4], out[5]), (u, v));
        // a part, and nothing read past the picture
        assert_eq!(sample_map(10, 4, 4, 12), vec![10, 11, 11, 11]);
    }

    #[test]
    fn pointer_shapes() {
        // colour: half-transparent white over black
        let p = Pointer { visible: true, x: 10, y: 20, kind: 2, width: 1, height: 1, pitch: 4, shape: vec![255, 255, 255, 128] };
        assert_eq!(p.blend(10, 20, [0, 0, 0]), [128, 128, 128]);
        assert_eq!(p.blend(11, 20, [1, 2, 3]), [1, 2, 3]);
        assert!(!Pointer { visible: false, ..p.clone() }.covers(10, 20));
        // masked colour: alpha 0 replaces, 0xFF inverts
        let m = Pointer { visible: true, x: 0, y: 0, kind: 4, width: 2, height: 1, pitch: 8, shape: vec![0, 0, 255, 0, 255, 255, 255, 255] };
        assert_eq!(m.blend(0, 0, [9, 9, 9]), [255, 0, 0]);
        assert_eq!(m.blend(1, 0, [0, 15, 255]), [255, 240, 0]);
        // monochrome 8×1: AND row then XOR row; pixel 0 black (and 0, xor 0), pixel 1 white (0, 1), pixel 2 the screen
        // (1, 0), pixel 3 the screen inverted (1, 1)
        let mono = Pointer { visible: true, x: 0, y: 0, kind: 1, width: 8, height: 2, pitch: 1, shape: vec![0b0011_0000, 0b0101_0000] };
        assert_eq!(mono.blend(0, 0, [50, 60, 70]), [0, 0, 0]);
        assert_eq!(mono.blend(1, 0, [50, 60, 70]), [255, 255, 255]);
        assert_eq!(mono.blend(2, 0, [50, 60, 70]), [50, 60, 70]);
        assert_eq!(mono.blend(3, 0, [50, 60, 70]), [205, 195, 185]);
        assert!(!mono.covers(0, 1), "a monochrome shape is half its height on screen");
    }

    #[test]
    fn turned_displays() {
        // a 4×2 desktop on a screen turned a quarter: the picture is 2×4
        assert_eq!(turned(1, 0, 0, 4, 2), (0, 3));
        assert_eq!(turned(1, 3, 1, 4, 2), (1, 0));
        assert_eq!(turned(3, 0, 0, 4, 2), (1, 0));
        assert_eq!(turned(2, 0, 0, 4, 2), (3, 1));
        assert_eq!(turned(0, 2, 1, 4, 2), (2, 1));
        // the offsets add up to where `turned` points, every way and every pixel
        let (dw, dh) = (5, 3);
        let all_x: Vec<usize> = (0..dw).collect();
        let all_y: Vec<usize> = (0..dh).collect();
        for turn in 0..4u8 {
            let tw = if turn % 2 == 1 { dh } else { dw };
            let pitch = tw * 4 + 12;
            let (cols, rows) = offsets(turn, &all_x, &all_y, dw, dh, pitch);
            for x in 0..dw {
                for y in 0..dh {
                    let (c, r) = turned(turn, x, y, dw, dh);
                    assert_eq!((cols[x] + rows[y]) as usize, r * pitch + c * 4, "turn {turn} at {x},{y}");
                }
            }
        }
    }
}
