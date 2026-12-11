//! The canvas built on the processor by this program (when the graphics card's way is off or cannot start): the same
//! drawing as `gpu`'s, on all the cores, into one BGRA canvas that is turned into yuv420p once and handed to ffmpeg,
//! which only encodes it.
//!
//! ffmpeg's filter graph did this before: each window's frame turned into YUV here, sent through a socket, then given an
//! alpha plane and blended pixel by pixel over a canvas of its own (its overlay takes only pictures with alpha), with
//! the avatar and every HUD picture converted and laid over in turn, on a few threads. Here a window that fills its
//! place at its own size is copied row by row, the rest blended only where it shows, nothing is drawn again while
//! nothing changed, and the result is converted once.

use super::gpu::{covered, cursor_dst, cursor_images, overlap, rgb_of, slot_dst, steps, Director, Scene, Src, Step};
use super::{black_i420, client_on_screen, end_child, pointer_now, publish, relay_frames, window_grab, Ctl, Feed, HudStore, AVATAR};
use rayon::prelude::*;
use std::process::Child;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// How a picture's bytes are laid out and drawn.
#[derive(Clone, Copy, PartialEq, Debug)]
pub(super) enum Kind {
    /// BGRA, its alpha ignored
    Opaque,
    /// BGRA, straight alpha
    Bgra,
    /// RGBA, straight alpha
    Rgba,
    /// BGRA: turns the canvas over where it is white (a pointer's inverting part)
    Invert,
}

/// A picture to draw: `w`×`h` pixels of 4 bytes.
pub(super) struct Pic<'a> {
    pub px: &'a [u8],
    pub w: usize,
    pub h: usize,
    pub kind: Kind,
}

/// The canvas being drawn: BGRA, `w`×`h`.
pub(super) struct Canvas {
    pub w: usize,
    pub h: usize,
    pub px: Vec<u8>,
}

/// One source pixel's blue, green, red (premultiplied by alpha, ×255) and alpha.
#[inline]
fn tap(p: &Pic, x: usize, y: usize) -> [u32; 4] {
    let o = (y * p.w + x) * 4;
    let s = &p.px[o..o + 4];
    let (b, g, r, a) = match p.kind {
        Kind::Rgba => (s[2], s[1], s[0], s[3]),
        Kind::Opaque => (s[0], s[1], s[2], 255),
        _ => (s[0], s[1], s[2], s[3]),
    };
    let a = a as u32;
    [b as u32 * a, g as u32 * a, r as u32 * a, a]
}

impl Canvas {
    pub fn new(w: usize, h: usize) -> Canvas {
        Canvas { w, h, px: vec![0; w * h * 4] }
    }

    fn rows(&mut self, r: [i32; 4]) -> impl IndexedParallelIterator<Item = (usize, &mut [u8])> {
        let (x0, x1) = (r[0] as usize * 4, (r[0] + r[2]) as usize * 4);
        self.px.par_chunks_mut(self.w * 4).enumerate().skip(r[1] as usize).take(r[3] as usize).map(move |(y, row)| (y, &mut row[x0..x1]))
    }

    /// The whole canvas one colour.
    pub fn clear(&mut self, rgb: [f32; 3]) {
        let c = |v: f32| (v.clamp(0.0, 1.0) * 255.0).round() as u8;
        self.fill([0, 0, self.w as i32, self.h as i32], [c(rgb[2]), c(rgb[1]), c(rgb[0])]);
    }

    /// `clip` (x, y, width, height) one colour (blue, green, red).
    pub fn fill(&mut self, clip: [i32; 4], bgr: [u8; 3]) {
        let Some(r) = overlap(clip, [0, 0, self.w as i32, self.h as i32]) else { return };
        let px = [bgr[0], bgr[1], bgr[2], 255];
        self.rows(r).for_each(|(_, row)| {
            for p in row.chunks_exact_mut(4) {
                p.copy_from_slice(&px);
            }
        });
    }

    /// `pic` stretched over `dst` (left, top, right, bottom in canvas pixels), only inside `clip`: copied when it lands
    /// at its own size on whole pixels, else sampled between its pixels (bilinear, by its alpha).
    pub fn draw(&mut self, clip: [i32; 4], dst: [f64; 4], pic: &Pic) {
        let (w, h) = (self.w as i32, self.h as i32);
        let Some(r) = overlap(clip, [0, 0, w, h]).and_then(|c| overlap(c, covered(dst))) else { return };
        let (dw, dh) = (dst[2] - dst[0], dst[3] - dst[1]);
        if pic.w == 0 || pic.h == 0 || pic.px.len() < pic.w * pic.h * 4 || dw <= 0.0 || dh <= 0.0 {
            return;
        }
        let exact = (dw - pic.w as f64).abs() < 1e-6 && (dh - pic.h as f64).abs() < 1e-6 && dst[0].fract() == 0.0 && dst[1].fract() == 0.0;
        // each column's (and row's) two source pixels and the weight of the second (of 256)
        let map = |i: i32, start: f64, len: f64, n: usize| -> (usize, usize, u32) {
            if exact {
                let s = ((i as f64 - start) as i64).clamp(0, n as i64 - 1) as usize;
                return (s, s, 0);
            }
            let f = ((i as f64 + 0.5 - start) * n as f64 / len - 0.5).clamp(0.0, (n - 1) as f64);
            let s = f.floor();
            (s as usize, (s as usize + 1).min(n - 1), ((f - s) * 256.0) as u32)
        };
        let cols: Vec<(usize, usize, u32)> = (r[0]..r[0] + r[2]).map(|x| map(x, dst[0], dw, pic.w)).collect();
        let kind = pic.kind;
        self.rows(r).for_each(|(y, row)| {
            let (y0, y1, wy) = map(y as i32, dst[1], dh, pic.h);
            if exact && kind == Kind::Opaque {
                let o = (y0 * pic.w + cols[0].0) * 4;
                row.copy_from_slice(&pic.px[o..o + row.len()]);
                return;
            }
            if kind == Kind::Opaque {
                // no alpha to weigh: the four pixels' colours mixed straight
                let (r0, r1) = (&pic.px[y0 * pic.w * 4..(y0 + 1) * pic.w * 4], &pic.px[y1 * pic.w * 4..(y1 + 1) * pic.w * 4]);
                for (d, &(x0, x1, wx)) in row.chunks_exact_mut(4).zip(&cols) {
                    let (a, b, c, e) = (&r0[x0 * 4..x0 * 4 + 3], &r0[x1 * 4..x1 * 4 + 3], &r1[x0 * 4..x0 * 4 + 3], &r1[x1 * 4..x1 * 4 + 3]);
                    for k in 0..3 {
                        let top = a[k] as u32 * (256 - wx) + b[k] as u32 * wx;
                        let bottom = c[k] as u32 * (256 - wx) + e[k] as u32 * wx;
                        d[k] = ((top * (256 - wy) + bottom * wy + (1 << 15)) >> 16) as u8;
                    }
                }
                return;
            }
            for (d, &(x0, x1, wx)) in row.chunks_exact_mut(4).zip(&cols) {
                let s = if wx == 0 && wy == 0 {
                    let t = tap(pic, x0, y0);
                    [t[0], t[1], t[2], t[3] * 255]
                } else {
                    let (a, b, c, e) = (tap(pic, x0, y0), tap(pic, x1, y0), tap(pic, x0, y1), tap(pic, x1, y1));
                    // weights of 256 together (so colour × alpha × weight stays in 32 bits)
                    let (w10, w11, w01) = ((wx * (256 - wy)) >> 8, (wx * wy) >> 8, ((256 - wx) * wy) >> 8);
                    let w00 = 256 - w10 - w11 - w01;
                    let m = |k: usize| (a[k] * w00 + b[k] * w10 + c[k] * w01 + e[k] * w11) >> 8;
                    [m(0), m(1), m(2), m(3) * 255]
                };
                // s: colour × alpha (0 … 65025), alpha × 255
                let alpha = (s[3] / 255).min(255);
                match kind {
                    Kind::Opaque => {
                        for k in 0..3 {
                            d[k] = ((s[k] + 127) / 255).min(255) as u8;
                        }
                    }
                    Kind::Invert => {
                        for k in 0..3 {
                            let (v, c) = ((s[k] + 127) / 255, d[k] as u32);
                            d[k] = ((v * (255 - c) + c * (255 - v.min(255)) + 127) / 255).min(255) as u8;
                        }
                    }
                    _ => {
                        if alpha == 0 {
                            continue;
                        }
                        for k in 0..3 {
                            d[k] = ((s[k] + d[k] as u32 * (255 - alpha) + 127) / 255).min(255) as u8;
                        }
                    }
                }
            }
        });
    }

    /// The canvas as yuv420p (BT.709, limited range) into `out`, `fade` of the way to black.
    pub fn yuv(&self, fade: f64, out: &mut [u8]) {
        let k = ((1.0 - fade.clamp(0.0, 1.0)) * 256.0).round() as u32;
        let (w, px) = (self.w, &self.px);
        crate::dda::to_i420(
            |i, j| {
                let o = (j * w + i) * 4;
                if k >= 256 {
                    [px[o + 2], px[o + 1], px[o]]
                } else {
                    [(px[o + 2] as u32 * k >> 8) as u8, (px[o + 1] as u32 * k >> 8) as u8, (px[o] as u32 * k >> 8) as u8]
                }
            },
            self.w,
            self.h,
            out,
        );
    }
}

/// Starts the canvas on the processor: frames `f.fps` a second at `f`'s size (the canvas's), yuv420p, to the run that
/// connects to `l`, until `stop` (or `ctl` says so). Windows are grabbed by ffmpegs of their own (`bin`, see
/// `window_grab`); the scene's changes come through `ctl`.
pub(super) fn start(l: std::net::TcpListener, f: Feed, bin: std::path::PathBuf, scene: Scene, store: Arc<HudStore>, ctl: Arc<Ctl>, stop: Arc<AtomicBool>) -> std::io::Result<std::thread::JoinHandle<()>> {
    let (w, h, fps) = (f.width as usize, f.height as usize, f.fps.max(1));
    let blank = black_i420(w, h);
    let children: Vec<Arc<Mutex<Option<Child>>>> = scene.srcs.iter().map(|_| Arc::new(Mutex::new(None))).collect();
    let halt = children.clone();
    std::thread::Builder::new().name("capture-cpu".into()).spawn(move || {
        relay_frames(
            l,
            f,
            stop,
            None,
            blank,
            move |latest, stop| run(w, h, fps, bin, scene, store, ctl, children, &latest, &stop),
            move || {
                for c in &halt {
                    end_child(c);
                }
            },
        )
    })
}

/// A window being grabbed: its newest picture and how many came, its handle, its reader, the picture drawn last.
struct Grab {
    raw: Arc<Mutex<(Vec<u8>, u64)>>,
    hwnd: Arc<std::sync::atomic::AtomicIsize>,
    reader: Option<std::thread::JoinHandle<()>>,
    seen: u64,
}

#[allow(clippy::too_many_arguments)]
fn run(w: usize, h: usize, fps: u32, bin: std::path::PathBuf, scene: Scene, store: Arc<HudStore>, ctl: Arc<Ctl>, children: Vec<Arc<Mutex<Option<Child>>>>, latest: &super::Latest, stop: &Arc<AtomicBool>) {
    let background = rgb_of(&scene.background);
    let mut grabs: Vec<Option<Grab>> = scene
        .srcs
        .iter()
        .zip(&children)
        .map(|(s, child)| match s {
            Some(Src::Window { spec, frame }) => {
                let f = Feed { port: 0, width: frame.0, height: frame.1, fps };
                let (raw, hwnd, reader) = window_grab(bin.clone(), spec.clone(), f, stop.clone(), child.clone());
                Some(Grab { raw, hwnd, reader: reader.ok(), seen: 0 })
            }
            _ => None,
        })
        .collect();
    let cursor = scene.srcs.iter().any(|s| matches!(s, Some(Src::Window { spec, .. }) if spec.cursor));
    let mut dir = Director::new(&ctl);
    let mut canvas = Canvas::new(w, h);
    let mut out = vec![0u8; w * h * 3 / 2];
    let (mut avatar_seen, mut gens) = (u64::MAX, vec![u64::MAX; scene.planes * 2]);
    let mut pcache = None;
    let mut pshape: Option<(isize, u32, u32, Vec<u8>, Option<Vec<u8>>)> = None;
    // what the last frame was drawn from (pointer and the windows' insides; the place; the fade)
    let mut drawn: Option<(Option<(i32, i32, isize)>, Vec<Option<[i32; 4]>>, super::Place, f64)> = None;
    let period = Duration::from_secs_f64(1.0 / fps as f64);
    let mut next = Instant::now();
    while !stop.load(Ordering::Relaxed) {
        let Some(fade) = dir.tick(&ctl) else { break };
        // anything new since the last frame
        let mut dirty = false;
        for g in grabs.iter_mut().flatten() {
            let n = g.raw.lock().unwrap().1;
            dirty |= n != g.seen;
            g.seen = n;
        }
        let aseq = AVATAR.lock().unwrap().as_ref().map_or(0, |f| f.seq);
        if scene.srcs.iter().any(|s| matches!(s, Some(Src::Avatar { .. }))) && aseq != avatar_seen {
            avatar_seen = aseq;
            dirty = true;
        }
        for (i, g) in gens.iter_mut().enumerate() {
            let n = store.rgba(i).1;
            dirty |= n != *g;
            *g = n;
        }
        let pointer = if cursor { pointer_now(&mut pcache) } else { None };
        if let Some((p, handle)) = &pointer {
            if pshape.as_ref().map(|s| s.0) != Some(*handle) {
                pshape = cursor_images(p).map(|(w, h, over, xor)| (*handle, w, h, over, xor));
            }
        }
        let clients: Vec<Option<[i32; 4]>> = grabs.iter().map(|g| g.as_ref().and_then(|g| client_on_screen(g.hwnd.load(Ordering::Relaxed)))).collect();
        let now = (pointer.as_ref().map(|(p, h)| (p.x, p.y, *h)), clients.clone(), dir.place.clone(), fade);
        if dirty || drawn.as_ref() != Some(&now) {
            draw(&mut canvas, &scene, &dir.place, background, &grabs, &clients, pointer.as_ref().map(|p| &p.0), pshape.as_ref(), &store);
            canvas.yuv(fade, &mut out);
            publish(latest, &out);
            drawn = Some(now);
        }
        next += period;
        let t = Instant::now();
        if next <= t {
            next = t + period;
        }
        std::thread::sleep(next - t);
    }
    ctl.busy.store(false, Ordering::Relaxed);
    for c in &children {
        end_child(c);
    }
    for g in grabs.iter_mut().flatten() {
        if let Some(r) = g.reader.take() {
            let _ = r.join();
        }
    }
}

/// One frame of the canvas.
#[allow(clippy::too_many_arguments)]
fn draw(
    canvas: &mut Canvas,
    scene: &Scene,
    place: &super::Place,
    background: [f32; 3],
    grabs: &[Option<Grab>],
    clients: &[Option<[i32; 4]>],
    pointer: Option<&crate::dda::Pointer>,
    pshape: Option<&(isize, u32, u32, Vec<u8>, Option<Vec<u8>>)>,
    store: &HudStore,
) {
    let (w, h) = (canvas.w, canvas.h);
    canvas.clear(background);
    let all = [0.0, 0.0, w as f64, h as f64];
    for step in steps(scene.slots.len(), scene.planes, place.set) {
        match step {
            Step::Plane(i) => {
                if let (Some((px, size, Some(part))), _) = store.rgba(i) {
                    if size == (w as u32, h as u32) {
                        canvas.draw(part, all, &Pic { px: &px, w, h, kind: Kind::Rgba });
                    }
                }
            }
            Step::Slot(k) => {
                let si = scene.slots[k];
                let p = place.slots.get(k).cloned().unwrap_or_default();
                match scene.srcs.get(si) {
                    Some(Some(Src::Window { spec, frame })) => {
                        let Some((clip, dst)) = slot_dst(&p, *frame, *frame) else { continue };
                        // its frame shows the window fitted in the middle, black around it (all black until it comes)
                        let (fw, fh) = (frame.0 as usize, frame.1 as usize);
                        let Some(Some(g)) = grabs.get(si) else {
                            canvas.fill(clip, [0, 0, 0]);
                            continue;
                        };
                        {
                            let pic = g.raw.lock().unwrap();
                            if pic.0.len() == fw * fh * 4 {
                                if overlap(clip, covered(dst)) != Some(clip) {
                                    canvas.fill(clip, [0, 0, 0]);
                                }
                                canvas.draw(clip, dst, &Pic { px: &pic.0, w: fw, h: fh, kind: Kind::Opaque });
                            } else {
                                canvas.fill(clip, [0, 0, 0]);
                            }
                        }
                        // the pointer over the window's inside
                        if let (true, Some(pt), Some((_, cw, ch, over, xor)), Some(Some(client))) = (spec.cursor, pointer, pshape, clients.get(si)) {
                            let Some((_, inside)) = slot_dst(&p, *frame, (client[2].max(1) as u32, client[3].max(1) as u32)) else { continue };
                            let cd = cursor_dst(inside, *client, (pt.x, pt.y), (*cw, *ch));
                            if let Some(c) = overlap(clip, covered(inside)) {
                                let (cw, ch) = (*cw as usize, *ch as usize);
                                canvas.draw(c, cd, &Pic { px: over, w: cw, h: ch, kind: Kind::Bgra });
                                if let Some(x) = xor {
                                    canvas.draw(c, cd, &Pic { px: x, w: cw, h: ch, kind: Kind::Invert });
                                }
                            }
                        }
                    }
                    Some(Some(Src::Avatar { frame })) => {
                        let a = AVATAR.lock().unwrap();
                        let Some(f) = a.as_ref() else { continue };
                        let Some((clip, dst)) = slot_dst(&p, *frame, (f.w, f.h)) else { continue };
                        canvas.draw(clip, dst, &Pic { px: &f.px, w: f.w as usize, h: f.h as usize, kind: Kind::Rgba });
                    }
                    _ => {}
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn px(c: &Canvas, x: usize, y: usize) -> [u8; 4] {
        let o = (y * c.w + x) * 4;
        [c.px[o], c.px[o + 1], c.px[o + 2], c.px[o + 3]]
    }

    #[test]
    fn copies_blends_and_stretches() {
        let mut c = Canvas::new(8, 4);
        c.clear([0.0, 0.0, 1.0]);
        assert_eq!(px(&c, 0, 0), [255, 0, 0, 255]);
        // an opaque 2×2 picture (BGRA) at its own size: copied
        let pic = [10, 20, 30, 0, 40, 50, 60, 0, 70, 80, 90, 0, 100, 110, 120, 0];
        c.draw([0, 0, 8, 4], [2.0, 1.0, 4.0, 3.0], &Pic { px: &pic, w: 2, h: 2, kind: Kind::Opaque });
        assert_eq!(px(&c, 2, 1), [10, 20, 30, 0]);
        assert_eq!(px(&c, 3, 2), [100, 110, 120, 0]);
        assert_eq!(px(&c, 1, 1), [255, 0, 0, 255]);
        // cut by its slot
        let mut c = Canvas::new(8, 4);
        c.draw([0, 0, 3, 4], [2.0, 1.0, 4.0, 3.0], &Pic { px: &pic, w: 2, h: 2, kind: Kind::Opaque });
        assert_eq!(px(&c, 3, 1), [0, 0, 0, 0]);
        // RGBA red at half alpha over blue: half and half; fully transparent: nothing
        let mut c = Canvas::new(2, 1);
        c.clear([0.0, 0.0, 1.0]);
        c.draw([0, 0, 2, 1], [0.0, 0.0, 2.0, 1.0], &Pic { px: &[255, 0, 0, 128, 0, 255, 0, 0], w: 2, h: 1, kind: Kind::Rgba });
        let p = px(&c, 0, 0);
        assert!((126..=129).contains(&p[0]) && p[1] == 0 && (126..=129).contains(&p[2]), "{p:?}");
        assert_eq!(px(&c, 1, 0)[..3], [255, 0, 0]);
        // stretched twice as large: the pixels between are mixed, the corners kept
        let mut c = Canvas::new(4, 1);
        c.draw([0, 0, 4, 1], [0.0, 0.0, 4.0, 1.0], &Pic { px: &[0, 0, 0, 255, 200, 200, 200, 255], w: 2, h: 1, kind: Kind::Opaque });
        let row: Vec<u8> = (0..4).map(|x| px(&c, x, 0)[0]).collect();
        assert_eq!(row[0], 0);
        assert_eq!(row[3], 200);
        assert!(row[1] > 0 && row[1] < row[2] && row[2] < 200, "{row:?}");
        // the inverting part turns white black and black white
        let mut c = Canvas::new(2, 1);
        c.fill([0, 0, 1, 1], [255, 255, 255]);
        c.fill([1, 0, 1, 1], [0, 0, 0]);
        c.draw([0, 0, 2, 1], [0.0, 0.0, 2.0, 1.0], &Pic { px: &[255, 255, 255, 255, 255, 255, 255, 255], w: 2, h: 1, kind: Kind::Invert });
        assert_eq!(px(&c, 0, 0)[..3], [0, 0, 0]);
        assert_eq!(px(&c, 1, 0)[..3], [255, 255, 255]);
    }

    #[test]
    fn converted_once_and_faded() {
        let mut c = Canvas::new(4, 2);
        c.clear([1.0, 1.0, 1.0]);
        let mut out = vec![0u8; 12];
        c.yuv(0.0, &mut out);
        assert_eq!(out[0], 235);
        c.yuv(1.0, &mut out);
        assert_eq!(out[0], 16);
        assert_eq!(out[8], 128);
    }
}
