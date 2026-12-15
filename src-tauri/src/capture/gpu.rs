//! The canvas built on the graphics card (the "Build the frame on the graphics card" setting): Direct3D 11 draws the
//! windows (Windows Graphics Capture, straight into textures), the VTuber avatar and the HUD pictures onto the canvas,
//! turns it into NV12 (BT.709, limited range) there too, and only that finished frame is read back once and handed to
//! ffmpeg, which just encodes it and scales the preview.
//!
//! The other way (ffmpeg's filter graph on the processor) took every window's picture off the card, turned it into
//! YUV on all the cores, sent it through a socket and laid it over a canvas of its own with the avatar and the HUD
//! pictures, each frame converted and blended on the processor: a 1440p canvas at 120 frames a second ran at 30, the
//! avatar's frames came through in bunches, and the processor was busy even with nothing recorded.
//!
//! What goes where (each slot's place, crop and the window or avatar fitted into its frame) is plain arithmetic, the
//! same as the filter graph's, tested everywhere; the drawing only builds on Windows. Displays are read by Desktop
//! Duplication on the same device, so their pictures never leave the card either (on the processor's way each one was
//! taken off the card, turned into YUV on all the cores and laid over the canvas by ffmpeg). Cameras are not drawn here
//! yet: a scene with one runs the other way (see `CaptureConfig::compose_fits`).
#![cfg_attr(not(windows), allow(dead_code))]

use super::{even, Ctl, Place, SlotPlace, WindowSrc};
use std::sync::atomic::Ordering;
use std::time::Instant;

/// The user's crop of a slot (left, top, right, bottom, fractions of the picture) as the part kept: left, top, width,
/// height, fractions, at least 2% kept (as `cut_exprs`).
pub(super) fn cut(c: [f32; 4]) -> [f64; 4] {
    let f = |v: f32| v.clamp(0.0, 0.98) as f64;
    let (l, t, r, b) = (f(c[0]), f(c[1]), f(c[2]), f(c[3]));
    let w = (1.0 - l - r).max(0.02);
    let h = (1.0 - t - b).max(0.02);
    [l.min(1.0 - w), t.min(1.0 - h), w, h]
}

/// Where a slot's picture goes on the canvas, as the filter graph puts it there: its source's frame (`frame`, the size
/// the run gave it) with the picture itself (`content`) fitted in the middle, its shape kept, then the user's crop of
/// that frame stretched over the slot's rectangle. The slot's rectangle (x, y, width, height: what shows) and where the
/// whole picture lands (left, top, right, bottom, in canvas pixels; it may reach past the rectangle, which cuts it); none
/// when the slot is hidden.
pub(super) fn slot_dst(p: &SlotPlace, frame: (u32, u32), content: (u32, u32)) -> Option<([i32; 4], [f64; 4])> {
    if !p.visible {
        return None;
    }
    let [x, y, w, h] = p.rect;
    let rect = [x, y, even(w), even(h)];
    let (fw, fh) = (frame.0.max(1) as f64, frame.1.max(1) as f64);
    let [l, t, cw, ch] = cut(p.crop);
    let (cx, cy, cwp, chp) = (l * fw, t * fh, cw * fw, ch * fh);
    let (sx, sy) = (rect[2] as f64 / cwp, rect[3] as f64 / chp);
    let (ox, oy, k) = super::fit_in(content.0.max(1), content.1.max(1), frame.0.max(1), frame.1.max(1));
    let (px1, py1) = (ox + content.0.max(1) as f64 * k, oy + content.1.max(1) as f64 * k);
    let dst = [rect[0] as f64 + (ox - cx) * sx, rect[1] as f64 + (oy - cy) * sy, rect[0] as f64 + (px1 - cx) * sx, rect[1] as f64 + (py1 - cy) * sy];
    Some((rect, dst))
}

/// Where the pointer's shape goes on the canvas: the window's picture shows its inside (`client`: left, top, width,
/// height on the screen) at `dst` (see `slot_dst`); the shape's top-left corner is at `at` on the screen, `size` big.
pub(super) fn cursor_dst(dst: [f64; 4], client: [i32; 4], at: (i32, i32), size: (u32, u32)) -> [f64; 4] {
    let kx = (dst[2] - dst[0]) / client[2].max(1) as f64;
    let ky = (dst[3] - dst[1]) / client[3].max(1) as f64;
    let x0 = dst[0] + (at.0 - client[0]) as f64 * kx;
    let y0 = dst[1] + (at.1 - client[1]) as f64 * ky;
    [x0, y0, x0 + size.0 as f64 * kx, y0 + size.1 as f64 * ky]
}

/// Two rectangles' overlap (x, y, width, height; none: they do not touch).
pub(super) fn overlap(a: [i32; 4], b: [i32; 4]) -> Option<[i32; 4]> {
    let (x0, y0) = (a[0].max(b[0]), a[1].max(b[1]));
    let (x1, y1) = ((a[0] + a[2]).min(b[0] + b[2]), (a[1] + a[3]).min(b[1] + b[3]));
    (x1 > x0 && y1 > y0).then_some([x0, y0, x1 - x0, y1 - y0])
}

/// The pixels a rectangle in canvas pixels (left, top, right, bottom) covers, as x, y, width, height.
pub(super) fn covered(r: [f64; 4]) -> [i32; 4] {
    let (x0, y0) = (r[0].min(r[2]).floor() as i32, r[1].min(r[3]).floor() as i32);
    let (x1, y1) = (r[0].max(r[2]).ceil() as i32, r[1].max(r[3]).ceil() as i32);
    [x0, y0, x1 - x0, y1 - y0]
}

/// One thing drawn onto the canvas, bottom first.
#[derive(Debug, PartialEq, Clone, Copy)]
pub(super) enum Step {
    /// HUD picture `i` (of all of them: set 0's, then set 1's)
    Plane(usize),
    /// slot `k`
    Slot(usize),
}

/// What goes onto the canvas and in which order (as the filter graph lays it): each slot over the HUD picture under
/// it, the top one last, those of the set shown (`set`) only.
pub(super) fn steps(slots: usize, planes: usize, set: usize) -> Vec<Step> {
    let mut out = Vec::new();
    let base = set.min(1) * planes;
    for k in 0..slots {
        if planes > 0 {
            out.push(Step::Plane(base + k));
        }
        out.push(Step::Slot(k));
    }
    if planes > 0 {
        out.push(Step::Plane(base + slots));
    }
    out
}

/// A scene change seen `elapsed` seconds in, each half of it `half` seconds long (none: a cut): how far to black it
/// is (0 … 1), whether the new scene shows yet (from the middle on), and whether it is over.
pub(super) fn fade_at(elapsed: f64, half: Option<f64>) -> (f64, bool, bool) {
    match half {
        None => (0.0, true, true),
        Some(h) => {
            let h = h.max(0.001);
            if elapsed < h {
                (elapsed / h, false, false)
            } else {
                ((1.0 - (elapsed - h) / h).clamp(0.0, 1.0), true, elapsed >= 2.0 * h)
            }
        }
    }
}

/// "#rrggbb" as red, green and blue from 0 to 1 (anything else: black).
pub(super) fn rgb_of(c: &str) -> [f32; 3] {
    let h = c.trim().trim_start_matches('#');
    if h.len() != 6 || !h.chars().all(|c| c.is_ascii_hexdigit()) {
        return [0.0; 3];
    }
    let v = |i: usize| u8::from_str_radix(&h[i..i + 2], 16).unwrap_or(0) as f32 / 255.0;
    [v(0), v(2), v(4)]
}

/// The pointer's shape as two BGRA pictures: what is drawn over the picture (straight alpha), and what inverts it
/// (white where the screen is turned over; none when nothing is), its width and height.
pub(super) fn cursor_images(p: &crate::dda::Pointer) -> Option<(u32, u32, Vec<u8>, Option<Vec<u8>>)> {
    let w = p.width as usize;
    let h = if p.kind == 1 { p.height / 2 } else { p.height } as usize;
    if w == 0 || h == 0 || p.shape.is_empty() {
        return None;
    }
    let pitch = p.pitch as usize;
    let mut over = vec![0u8; w * h * 4];
    let mut xor = vec![0u8; w * h * 4];
    let mut any_xor = false;
    for y in 0..h {
        for x in 0..w {
            let o = (y * w + x) * 4;
            match p.kind {
                1 => {
                    let bit = |row: usize| p.shape.get(row * pitch + x / 8).map(|b| b & (0x80 >> (x % 8)) != 0).unwrap_or(false);
                    let (and, x2) = (bit(y), bit(y + h));
                    match (and, x2) {
                        (false, v) => {
                            let c = if v { 0xFF } else { 0 };
                            over[o..o + 4].copy_from_slice(&[c, c, c, 0xFF]);
                        }
                        (true, true) => {
                            xor[o..o + 4].copy_from_slice(&[0xFF; 4]);
                            any_xor = true;
                        }
                        (true, false) => {}
                    }
                }
                2 | 4 => {
                    let i = y * pitch + x * 4;
                    let Some(s) = p.shape.get(i..i + 4) else { continue };
                    if p.kind == 2 {
                        over[o..o + 4].copy_from_slice(s);
                    } else if s[3] == 0 {
                        over[o..o + 4].copy_from_slice(&[s[0], s[1], s[2], 0xFF]);
                    } else if s[0] | s[1] | s[2] != 0 {
                        xor[o..o + 4].copy_from_slice(&[s[0], s[1], s[2], 0xFF]);
                        any_xor = true;
                    }
                }
                _ => return None,
            }
        }
    }
    Some((w as u32, h as u32, over, any_xor.then_some(xor)))
}

/// One source a slot shows (on the graphics card or the processor: see `cpu`).
#[derive(Clone)]
pub(super) enum Src {
    /// a window (found by `spec`, again whenever it is gone), shown in a frame of `frame`'s size
    Window { spec: WindowSrc, frame: (u32, u32) },
    /// the VTuber avatar in a frame of `frame`'s size
    Avatar { frame: (u32, u32) },
    /// display `index` (Desktop Duplication on the card): all of it or the part `region` (x, y, width, height on it),
    /// filling a frame of `frame`'s size, the pointer drawn over it or not
    Screen { index: u32, region: Option<[i32; 4]>, cursor: bool, frame: (u32, u32) },
}

/// The part of a display's picture a slot shows (left, top, right, bottom, 0…1 of the display as the desktop has it,
/// `display` big): all of it, or the region (x, y, width, height).
pub(super) fn screen_uv(region: Option<[i32; 4]>, display: (u32, u32)) -> [f32; 4] {
    let Some([x, y, w, h]) = region else { return [0.0, 0.0, 1.0, 1.0] };
    let (dw, dh) = (display.0.max(1) as f32, display.1.max(1) as f32);
    [x as f32 / dw, y as f32 / dh, (x + w) as f32 / dw, (y + h) as f32 / dh].map(|v| v.clamp(0.0, 1.0))
}

/// What the canvas is made of.
#[derive(Clone)]
pub(super) struct Scene {
    pub background: String,
    /// the sources, by the run's source index (none: not shown)
    pub srcs: Vec<Option<Src>>,
    /// the source each slot shows (bottom first)
    pub slots: Vec<usize>,
    /// HUD pictures in each set (0: none)
    pub planes: usize,
}

/// The sources some slot shows in `place` (or in `next`, a scene change's): the others are not captured at all.
pub(super) fn wanted(scene: &Scene, place: &Place, next: Option<&Place>) -> Vec<bool> {
    let on = |p: &Place, k: usize| p.slots.get(k).is_some_and(|s| s.visible);
    (0..scene.srcs.len()).map(|i| scene.slots.iter().enumerate().any(|(k, &si)| si == i && (on(place, k) || next.is_some_and(|n| on(n, k))))).collect()
}

/// What becomes of the canvas's frames.
#[derive(Clone, Debug)]
pub(super) enum Out {
    /// read back as NV12 for the run's ffmpeg to encode
    Raw,
    /// encoded on the card (see `hwenc`) and handed to the run's ffmpeg as a transport stream, shown at their times
    /// on the run's clock (µs since `t0`); read back as `Raw` when the card has no encoder that takes them
    Encoded { spec: super::ts::EncSpec, t0: i64 },
    /// nothing (only the preview in the window shows them: see `present`)
    Nothing,
}

/// Keeps what the canvas shows in line with what the panel wants (`Ctl`, as the filter graph's control thread does):
/// the slots' places, and a scene change, faded through black when asked.
pub(super) struct Director {
    pub place: Place,
    /// a scene change under way: where to, its half's length (none: a cut), since when, and whether it shows yet
    change: Option<(Place, Option<f64>, Instant, bool)>,
}

impl Director {
    pub fn new(ctl: &Ctl) -> Director {
        Director { place: ctl.want.lock().unwrap().place.clone(), change: None }
    }
    /// The place a scene change under way goes to (shown from its middle on).
    pub fn upcoming(&self) -> Option<&Place> {
        self.change.as_ref().map(|c| &c.0)
    }
    /// What to show now: how far to black (0 … 1); none: time to stop.
    pub fn tick(&mut self, ctl: &Ctl) -> Option<f64> {
        {
            let mut w = ctl.want.lock().unwrap();
            if w.stop {
                return None;
            }
            if self.change.is_none() {
                if let Some((to, tr)) = w.switch.take() {
                    ctl.busy.store(true, Ordering::Relaxed);
                    let half = (tr.kind == "fade" && tr.ms >= 40).then(|| (tr.ms as f64 / 2000.0).max(0.02));
                    self.change = Some((to, half, Instant::now(), false));
                } else if self.place != w.place {
                    self.place = w.place.clone();
                }
            }
        }
        let mut fade = 0.0;
        if let Some((to, half, since, applied)) = &mut self.change {
            let (k, mid, done) = fade_at(since.elapsed().as_secs_f64(), *half);
            fade = k;
            if mid && !*applied {
                self.place = to.clone();
                ctl.want.lock().unwrap().place = to.clone();
                *applied = true;
            }
            if done {
                self.change = None;
                ctl.busy.store(false, Ordering::Relaxed);
            }
        }
        Some(fade)
    }
}

#[cfg(windows)]
pub(super) use win::start;

#[cfg(windows)]
mod win {
    use super::super::{client_on_screen, find_game_at, hwenc, open_windows, pointer_now, present, publish_with, relay_frames, Ctl, Feed, HudStore, WindowInfo, WindowSrc, AVATAR};
    use super::*;
    use super::super::avatar3d::{Avatar3d, Poll};
    use super::super::ts::beat;
    use crate::capaudio::now_us;
    use std::io::Write;
    use std::sync::atomic::{AtomicBool, AtomicIsize};
    use std::sync::Arc;
    use std::time::{Duration, Instant};
    use windows::core::{Interface, PCSTR};
    use windows::Graphics::Capture::{Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession};
    use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
    use windows::Graphics::DirectX::DirectXPixelFormat;
    use windows::Graphics::SizeInt32;
    use windows::Win32::Foundation::{HMODULE, HWND, RECT};
    use windows::Win32::Graphics::Direct3D::Fxc::{D3DCompile, D3DCOMPILE_OPTIMIZATION_LEVEL3};
    use windows::Win32::Graphics::Direct3D::{ID3DBlob, D3D_DRIVER_TYPE_HARDWARE, D3D_FEATURE_LEVEL_11_0, D3D_PRIMITIVE_TOPOLOGY_TRIANGLESTRIP};
    use windows::Win32::Graphics::Direct3D11::*;
    use windows::Win32::Graphics::Dxgi::Common::*;
    use windows::Win32::Graphics::Dxgi::{
        IDXGIDevice, IDXGIOutput1, IDXGIOutput5, IDXGIOutputDuplication, IDXGIResource, DXGI_ERROR_WAIT_TIMEOUT, DXGI_OUTDUPL_FRAME_INFO,
    };
    use windows::Win32::System::WinRT::Direct3D11::{CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess};
    use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
    use windows::Win32::System::WinRT::{RoInitialize, RO_INIT_MULTITHREADED};

    type R<T> = windows::core::Result<T>;

    const SHADERS: &str = r#"
cbuffer Q : register(b0) { float4 dst; float4 uv; float4 color; float4 mode; };
struct V { float4 pos : SV_Position; float2 uv : TEXCOORD0; };
V vs(uint id : SV_VertexID) {
    float2 t = float2(id & 1, id >> 1);
    V o;
    o.pos = float4(lerp(dst.x, dst.z, t.x), lerp(dst.y, dst.w, t.y), 0, 1);
    float2 d = float2(lerp(uv.x, uv.z, t.x), lerp(uv.y, uv.w, t.y));
    // a turned display: its picture scans the way the screen itself does (see dda::turned)
    if (mode.y == 1) d = float2(d.y, 1 - d.x);
    else if (mode.y == 2) d = float2(1 - d.x, 1 - d.y);
    else if (mode.y == 3) d = float2(1 - d.y, d.x);
    o.uv = d;
    return o;
}
Texture2D tex : register(t0);
SamplerState smp : register(s0);
float4 ps(V i) : SV_Target {
    if (mode.x == 1) return float4(color.rgb, 1);
    float4 c = tex.Sample(smp, i.uv);
    if (mode.x == 0) return float4(c.rgb, 1);
    if (mode.x == 3) {
        float3 p = c.rgb * color.x;
        return dot(p, float3(0.18259, 0.61423, 0.06201)) + 16.0 / 255.0;
    }
    if (mode.x == 5) return float4(c.rgb * color.x, 1);
    if (mode.x == 4) {
        float3 p = c.rgb * color.x;
        return float4(dot(p, float3(-0.10064, -0.33857, 0.43922)) + 128.0 / 255.0, dot(p, float3(0.43922, -0.39894, -0.04027)) + 128.0 / 255.0, 0, 1);
    }
    return c;
}
"#;

    /// The constants of one draw: where (left, top, right, bottom in clip space), which part of the texture, a
    /// colour or a factor, and the kind (0 opaque picture, 1 solid colour, 2 picture with alpha, 3 luma, 4 chroma, 5
    /// opaque picture faded by the factor) and
    /// how the picture is turned (a display's: see `dda::turned`).
    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct Consts {
        dst: [f32; 4],
        uv: [f32; 4],
        color: [f32; 4],
        mode: [f32; 4],
    }

    #[derive(Clone)]
    struct Tex {
        tex: ID3D11Texture2D,
        srv: ID3D11ShaderResourceView,
        w: u32,
        h: u32,
    }

    struct Gpu {
        device: ID3D11Device,
        ctx: ID3D11DeviceContext,
        wdev: IDirect3DDevice,
        vs: ID3D11VertexShader,
        ps: ID3D11PixelShader,
        cb: ID3D11Buffer,
        linear: ID3D11SamplerState,
        point: ID3D11SamplerState,
        raster: ID3D11RasterizerState,
        alpha: ID3D11BlendState,
        invert: ID3D11BlendState,
        /// the canvas (its view: the full-size picture only)
        canvas: (ID3D11Texture2D, ID3D11RenderTargetView, ID3D11ShaderResourceView),
        /// the canvas with its smaller copies (made for the preview in the window, shrunk without sparkling)
        canvas_mips: ID3D11ShaderResourceView,
        luma: (ID3D11Texture2D, ID3D11RenderTargetView),
        chroma: (ID3D11Texture2D, ID3D11RenderTargetView),
        /// where the frames are read back from, a few frames behind (the card is never waited on)
        ring: Vec<(ID3D11Texture2D, ID3D11Texture2D)>,
        size: (u32, u32),
    }

    fn some<T>(v: Option<T>) -> R<T> {
        v.ok_or_else(windows::core::Error::empty)
    }

    unsafe fn compile(entry: &[u8], target: &[u8]) -> R<ID3DBlob> {
        let mut code = None;
        let mut err = None;
        let r = D3DCompile(SHADERS.as_ptr().cast(), SHADERS.len(), PCSTR::null(), None, None, PCSTR(entry.as_ptr()), PCSTR(target.as_ptr()), D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &mut code, Some(&mut err));
        if let Err(e) = r {
            let msg = err.map(|b: ID3DBlob| String::from_utf8_lossy(std::slice::from_raw_parts(b.GetBufferPointer() as *const u8, b.GetBufferSize())).into_owned()).unwrap_or_default();
            return Err(windows::core::Error::new(e.code(), format!("shader: {msg}")));
        }
        some(code)
    }

    unsafe fn bytes(b: &ID3DBlob) -> &[u8] {
        std::slice::from_raw_parts(b.GetBufferPointer() as *const u8, b.GetBufferSize())
    }

    fn desc(w: u32, h: u32, format: DXGI_FORMAT, bind: D3D11_BIND_FLAG) -> D3D11_TEXTURE2D_DESC {
        D3D11_TEXTURE2D_DESC {
            Width: w,
            Height: h,
            MipLevels: 1,
            ArraySize: 1,
            Format: format,
            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: bind.0 as u32,
            CPUAccessFlags: 0,
            MiscFlags: 0,
        }
    }

    impl Gpu {
        unsafe fn new(size: (u32, u32)) -> R<Gpu> {
            let mut device = None;
            let mut ctx = None;
            // with the card's video engines (its encoder reads the canvas: see `hwenc`) when the driver has them
            let make = |flags: D3D11_CREATE_DEVICE_FLAG, device: &mut Option<ID3D11Device>, ctx: &mut Option<ID3D11DeviceContext>| {
                D3D11CreateDevice(None, D3D_DRIVER_TYPE_HARDWARE, HMODULE::default(), flags, Some(&[D3D_FEATURE_LEVEL_11_0]), D3D11_SDK_VERSION, Some(device), None, Some(ctx))
            };
            if make(D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT, &mut device, &mut ctx).is_err() {
                make(D3D11_CREATE_DEVICE_BGRA_SUPPORT, &mut device, &mut ctx)?;
            }
            let (device, ctx): (ID3D11Device, ID3D11DeviceContext) = (some(device)?, some(ctx)?);
            // Windows Graphics Capture uses the device from threads of its own
            if let Ok(mt) = device.cast::<ID3D11Multithread>() {
                let _ = mt.SetMultithreadProtected(true);
            }
            let wdev: IDirect3DDevice = CreateDirect3D11DeviceFromDXGIDevice(&device.cast::<IDXGIDevice>()?)?.cast()?;
            let (vsb, psb) = (compile(b"vs\0", b"vs_5_0\0")?, compile(b"ps\0", b"ps_5_0\0")?);
            let mut vs = None;
            device.CreateVertexShader(bytes(&vsb), None, Some(&mut vs))?;
            let mut ps = None;
            device.CreatePixelShader(bytes(&psb), None, Some(&mut ps))?;
            let mut cb = None;
            let bd = D3D11_BUFFER_DESC { ByteWidth: std::mem::size_of::<Consts>() as u32, Usage: D3D11_USAGE_DEFAULT, BindFlags: D3D11_BIND_CONSTANT_BUFFER.0 as u32, ..Default::default() };
            device.CreateBuffer(&bd, None, Some(&mut cb))?;
            let sampler = |filter: D3D11_FILTER| -> R<ID3D11SamplerState> {
                let d = D3D11_SAMPLER_DESC {
                    Filter: filter,
                    AddressU: D3D11_TEXTURE_ADDRESS_CLAMP,
                    AddressV: D3D11_TEXTURE_ADDRESS_CLAMP,
                    AddressW: D3D11_TEXTURE_ADDRESS_CLAMP,
                    ComparisonFunc: D3D11_COMPARISON_NEVER,
                    MaxLOD: f32::MAX,
                    ..Default::default()
                };
                let mut s = None;
                device.CreateSamplerState(&d, Some(&mut s))?;
                some(s)
            };
            let (linear, point) = (sampler(D3D11_FILTER_MIN_MAG_MIP_LINEAR)?, sampler(D3D11_FILTER_MIN_MAG_MIP_POINT)?);
            let rd = D3D11_RASTERIZER_DESC { FillMode: D3D11_FILL_SOLID, CullMode: D3D11_CULL_NONE, ScissorEnable: true.into(), DepthClipEnable: true.into(), ..Default::default() };
            let mut raster = None;
            device.CreateRasterizerState(&rd, Some(&mut raster))?;
            let blend = |src: D3D11_BLEND, dst: D3D11_BLEND| -> R<ID3D11BlendState> {
                let mut d = D3D11_BLEND_DESC::default();
                d.RenderTarget[0] = D3D11_RENDER_TARGET_BLEND_DESC {
                    BlendEnable: true.into(),
                    SrcBlend: src,
                    DestBlend: dst,
                    BlendOp: D3D11_BLEND_OP_ADD,
                    SrcBlendAlpha: D3D11_BLEND_ZERO,
                    DestBlendAlpha: D3D11_BLEND_ONE,
                    BlendOpAlpha: D3D11_BLEND_OP_ADD,
                    RenderTargetWriteMask: D3D11_COLOR_WRITE_ENABLE_ALL.0 as u8,
                };
                let mut b = None;
                device.CreateBlendState(&d, Some(&mut b))?;
                some(b)
            };
            let alpha = blend(D3D11_BLEND_SRC_ALPHA, D3D11_BLEND_INV_SRC_ALPHA)?;
            // the pointer's inverting part: out = s·(1 − d) + d·(1 − s), the screen turned over where s is white
            let invert = blend(D3D11_BLEND_INV_DEST_COLOR, D3D11_BLEND_INV_SRC_COLOR)?;
            let (w, h) = size;
            let target = |w: u32, h: u32, f: DXGI_FORMAT, srv: bool| -> R<(ID3D11Texture2D, ID3D11RenderTargetView, Option<ID3D11ShaderResourceView>)> {
                let bind = if srv { D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE } else { D3D11_BIND_RENDER_TARGET };
                let mut t = None;
                device.CreateTexture2D(&desc(w, h, f, bind), None, Some(&mut t))?;
                let t = some(t)?;
                let mut rtv = None;
                device.CreateRenderTargetView(&t, None, Some(&mut rtv))?;
                let mut s = None;
                if srv {
                    device.CreateShaderResourceView(&t, None, Some(&mut s))?;
                }
                Ok((t, some(rtv)?, s))
            };
            let mut cd = desc(w, h, DXGI_FORMAT_R8G8B8A8_UNORM, D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE);
            cd.MipLevels = 0;
            cd.MiscFlags = D3D11_RESOURCE_MISC_GENERATE_MIPS.0 as u32;
            let mut ct = None;
            device.CreateTexture2D(&cd, None, Some(&mut ct))?;
            let ct = some(ct)?;
            let mut crtv = None;
            device.CreateRenderTargetView(&ct, None, Some(&mut crtv))?;
            let mut top = D3D11_SHADER_RESOURCE_VIEW_DESC { Format: DXGI_FORMAT_R8G8B8A8_UNORM, ViewDimension: windows::Win32::Graphics::Direct3D::D3D11_SRV_DIMENSION_TEXTURE2D, ..Default::default() };
            top.Anonymous.Texture2D = D3D11_TEX2D_SRV { MostDetailedMip: 0, MipLevels: 1 };
            let (mut c0, mut call) = (None, None);
            device.CreateShaderResourceView(&ct, Some(&top), Some(&mut c0))?;
            device.CreateShaderResourceView(&ct, None, Some(&mut call))?;
            let canvas = (ct, some(crtv)?, some(c0)?);
            let l = target(w, h, DXGI_FORMAT_R8_UNORM, false)?;
            let u = target(w / 2, h / 2, DXGI_FORMAT_R8G8_UNORM, false)?;
            let staging = |w: u32, h: u32, f: DXGI_FORMAT| -> R<ID3D11Texture2D> {
                let mut d = desc(w, h, f, D3D11_BIND_FLAG(0));
                d.Usage = D3D11_USAGE_STAGING;
                d.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
                let mut t = None;
                device.CreateTexture2D(&d, None, Some(&mut t))?;
                some(t)
            };
            let mut ring = Vec::new();
            for _ in 0..RING {
                ring.push((staging(w, h, DXGI_FORMAT_R8_UNORM)?, staging(w / 2, h / 2, DXGI_FORMAT_R8G8_UNORM)?));
            }
            Ok(Gpu {
                device,
                ctx,
                wdev,
                vs: some(vs)?,
                ps: some(ps)?,
                cb: some(cb)?,
                linear,
                point,
                raster: some(raster)?,
                alpha,
                invert,
                canvas,
                canvas_mips: some(call)?,
                luma: (l.0, l.1),
                chroma: (u.0, u.1),
                ring,
                size,
            })
        }

        /// A texture for pictures of `w`×`h` in `format` (`was` again when it already fits).
        unsafe fn texture(&self, was: Option<Tex>, w: u32, h: u32, format: DXGI_FORMAT) -> R<Tex> {
            if let Some(t) = was.filter(|t| t.w == w && t.h == h) {
                return Ok(t);
            }
            let mut t = None;
            self.device.CreateTexture2D(&desc(w, h, format, D3D11_BIND_SHADER_RESOURCE), None, Some(&mut t))?;
            let tex = some(t)?;
            let mut srv = None;
            self.device.CreateShaderResourceView(&tex, None, Some(&mut srv))?;
            Ok(Tex { tex, srv: some(srv)?, w, h })
        }

        /// A texture for a display's pictures (`w`×`h` in `format`), with smaller copies of itself (made after each
        /// picture: shrunk to a small canvas or the preview, the screen's text stays smooth, not sparkling)
        /// (`was` again when it already fits).
        unsafe fn mip_texture(&self, was: Option<Tex>, w: u32, h: u32, format: DXGI_FORMAT) -> R<Tex> {
            if let Some(t) = was.filter(|t| t.w == w && t.h == h) {
                return Ok(t);
            }
            let mut d = desc(w, h, format, D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET);
            d.MipLevels = 0;
            d.MiscFlags = D3D11_RESOURCE_MISC_GENERATE_MIPS.0 as u32;
            let mut t = None;
            self.device.CreateTexture2D(&d, None, Some(&mut t))?;
            let tex = some(t)?;
            let mut srv = None;
            self.device.CreateShaderResourceView(&tex, None, Some(&mut srv))?;
            Ok(Tex { tex, srv: some(srv)?, w, h })
        }

        /// `px` (rows of `w`·4 bytes) into a texture of its size.
        unsafe fn upload(&self, was: Option<Tex>, w: u32, h: u32, format: DXGI_FORMAT, px: &[u8]) -> Option<Tex> {
            if w == 0 || h == 0 || px.len() < (w * h * 4) as usize {
                return None;
            }
            let t = self.texture(was, w, h, format).ok()?;
            self.ctx.UpdateSubresource(&t.tex, 0, None, px.as_ptr().cast(), w * 4, 0);
            Some(t)
        }

        /// Draws `uv` (left, top, right, bottom, 0…1) of `srv` (or a solid colour) at `dst` (canvas pixels), only
        /// inside `clip` (x, y, width, height).
        unsafe fn quad(&self, target: (u32, u32), clip: [i32; 4], dst: [f64; 4], uv: [f32; 4], srv: Option<&ID3D11ShaderResourceView>, mode: f32, color: [f32; 4], blend: Option<&ID3D11BlendState>) {
            self.quad_turned(target, clip, dst, uv, srv, mode, color, blend, 0);
        }

        /// `quad` for a picture turned `turn` quarters (a display's).
        #[allow(clippy::too_many_arguments)]
        unsafe fn quad_turned(&self, target: (u32, u32), clip: [i32; 4], dst: [f64; 4], uv: [f32; 4], srv: Option<&ID3D11ShaderResourceView>, mode: f32, color: [f32; 4], blend: Option<&ID3D11BlendState>, turn: u8) {
            let Some([x, y, w, h]) = overlap(clip, [0, 0, target.0 as i32, target.1 as i32]) else { return };
            let (tw, th) = (target.0 as f64, target.1 as f64);
            let nx = |v: f64| (v / tw * 2.0 - 1.0) as f32;
            let ny = |v: f64| (1.0 - v / th * 2.0) as f32;
            let c = Consts { dst: [nx(dst[0]), ny(dst[1]), nx(dst[2]), ny(dst[3])], uv, color, mode: [mode, turn as f32, 0.0, 0.0] };
            self.ctx.UpdateSubresource(&self.cb, 0, None, (&c as *const Consts).cast(), 0, 0);
            self.ctx.RSSetScissorRects(Some(&[RECT { left: x, top: y, right: x + w, bottom: y + h }]));
            self.ctx.PSSetShaderResources(0, Some(&[srv.cloned()]));
            self.ctx.OMSetBlendState(blend, None, 0xFFFF_FFFF);
            self.ctx.Draw(4, 0);
        }

        unsafe fn target(&self, rtv: &ID3D11RenderTargetView, w: u32, h: u32) {
            self.ctx.PSSetShaderResources(0, Some(&[None]));
            self.ctx.OMSetRenderTargets(Some(&[Some(rtv.clone())]), None);
            let vp = D3D11_VIEWPORT { TopLeftX: 0.0, TopLeftY: 0.0, Width: w as f32, Height: h as f32, MinDepth: 0.0, MaxDepth: 1.0 };
            self.ctx.RSSetViewports(Some(&[vp]));
        }

        unsafe fn begin(&self, background: [f32; 3]) {
            let ctx = &self.ctx;
            ctx.IASetPrimitiveTopology(D3D_PRIMITIVE_TOPOLOGY_TRIANGLESTRIP);
            ctx.IASetInputLayout(None);
            ctx.VSSetShader(&self.vs, None);
            ctx.PSSetShader(&self.ps, None);
            ctx.VSSetConstantBuffers(0, Some(&[Some(self.cb.clone())]));
            ctx.PSSetConstantBuffers(0, Some(&[Some(self.cb.clone())]));
            ctx.PSSetSamplers(0, Some(&[Some(self.linear.clone())]));
            ctx.RSSetState(&self.raster);
            self.target(&self.canvas.1, self.size.0, self.size.1);
            ctx.ClearRenderTargetView(&self.canvas.1, &[background[0], background[1], background[2], 1.0]);
        }

        /// The canvas as NV12 into the ring's slot `n` (each `fade` of the way to black).
        unsafe fn convert(&self, fade: f64, n: usize) {
            self.nv12(fade, &self.luma.1, &self.chroma.1);
            let (sy, suv) = &self.ring[n % RING];
            self.ctx.CopyResource(sy, &self.luma.0);
            self.ctx.CopyResource(suv, &self.chroma.0);
        }

        /// The canvas as NV12 (`fade` of the way to black): its luma into `luma` (R8, the canvas's size), its chroma
        /// into `chroma` (R8G8, half of it each way).
        unsafe fn nv12(&self, fade: f64, luma: &ID3D11RenderTargetView, chroma: &ID3D11RenderTargetView) {
            let (w, h) = self.size;
            let all = [0, 0, w as i32, h as i32];
            let full = [0.0, 0.0, w as f64, h as f64];
            let k = [(1.0 - fade.clamp(0.0, 1.0)) as f32, 0.0, 0.0, 0.0];
            self.target(luma, w, h);
            self.ctx.PSSetSamplers(0, Some(&[Some(self.point.clone())]));
            self.quad((w, h), all, full, [0.0, 0.0, 1.0, 1.0], Some(&self.canvas.2), 3.0, k, None);
            // chroma: each pixel the middle of four of the canvas's, which the linear sampler averages
            self.target(chroma, w / 2, h / 2);
            self.ctx.PSSetSamplers(0, Some(&[Some(self.linear.clone())]));
            let half = [0, 0, (w / 2) as i32, (h / 2) as i32];
            self.quad((w / 2, h / 2), half, [0.0, 0.0, (w / 2) as f64, (h / 2) as f64], [0.0, 0.0, 1.0, 1.0], Some(&self.canvas.2), 4.0, k, None);
            self.ctx.PSSetShaderResources(0, Some(&[None]));
            self.ctx.OMSetRenderTargets(None, None);
        }

        /// The canvas shrunk into `rtv` (`w`×`h`, the preview in the window), `fade` of the way to black.
        unsafe fn preview(&self, fade: f64, rtv: &ID3D11RenderTargetView, w: u32, h: u32) {
            self.ctx.GenerateMips(&self.canvas_mips);
            self.target(rtv, w, h);
            self.ctx.PSSetSamplers(0, Some(&[Some(self.linear.clone())]));
            let k = [(1.0 - fade.clamp(0.0, 1.0)) as f32, 0.0, 0.0, 0.0];
            self.quad((w, h), [0, 0, w as i32, h as i32], [0.0, 0.0, w as f64, h as f64], [0.0, 0.0, 1.0, 1.0], Some(&self.canvas_mips), 5.0, k, None);
            self.ctx.PSSetShaderResources(0, Some(&[None]));
            self.ctx.OMSetRenderTargets(None, None);
        }

        /// The ring's slot `n` as one NV12 frame (`out`, w·h·3/2 bytes).
        unsafe fn read(&self, n: usize, out: &mut [u8]) -> bool {
            let (w, h) = (self.size.0 as usize, self.size.1 as usize);
            if out.len() < w * h * 3 / 2 {
                return false;
            }
            let (sy, suv) = &self.ring[n % RING];
            let (y, uv) = out.split_at_mut(w * h);
            let copy = |t: &ID3D11Texture2D, rows: usize, row: usize, to: &mut [u8]| -> bool {
                let mut m = D3D11_MAPPED_SUBRESOURCE::default();
                if self.ctx.Map(t, 0, D3D11_MAP_READ, 0, Some(&mut m)).is_err() || m.pData.is_null() {
                    return false;
                }
                let src = m.pData as *const u8;
                for r in 0..rows {
                    std::ptr::copy_nonoverlapping(src.add(r * m.RowPitch as usize), to.as_mut_ptr().add(r * row), row);
                }
                self.ctx.Unmap(t, 0);
                true
            };
            copy(sy, h, w, y) && copy(suv, h / 2, w, uv)
        }
    }

    /// Frames read back this many frames after they are drawn.
    const RING: usize = 3;

    /// One window's capture.
    struct Cap {
        hwnd: isize,
        _item: GraphicsCaptureItem,
        pool: Direct3D11CaptureFramePool,
        session: GraphicsCaptureSession,
        size: SizeInt32,
    }

    impl Drop for Cap {
        fn drop(&mut self) {
            let _ = self.session.Close();
            let _ = self.pool.Close();
        }
    }

    impl Cap {
        unsafe fn open(g: &Gpu, hwnd: isize) -> R<Cap> {
            let interop = windows::core::factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()?;
            let item: GraphicsCaptureItem = interop.CreateForWindow(HWND(hwnd as *mut _))?;
            let size = item.Size()?;
            let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(&g.wdev, DirectXPixelFormat::B8G8R8A8UIntNormalized, 2, size)?;
            let session = pool.CreateCaptureSession(&item)?;
            // the pointer is drawn by us on every frame (Windows draws it only when the window draws); no yellow border
            let _ = session.SetIsCursorCaptureEnabled(false);
            let _ = session.SetIsBorderRequired(false);
            session.StartCapture()?;
            Ok(Cap { hwnd, _item: item, pool, session, size })
        }

        /// The newest picture, its inside (without the frame) copied into `into`; none when nothing new came.
        unsafe fn take(&mut self, g: &Gpu, mut into: Option<Tex>) -> (Option<Tex>, bool) {
            let mut last = None;
            while let Ok(f) = self.pool.TryGetNextFrame() {
                if let Some(old) = last.replace(f) {
                    let _ = old.Close();
                }
            }
            let Some(f) = last else { return (into, false) };
            let done = (|| -> R<Tex> {
                let size = f.ContentSize()?;
                if size.Width != self.size.Width || size.Height != self.size.Height {
                    self.size = size;
                    self.pool.Recreate(&g.wdev, DirectXPixelFormat::B8G8R8A8UIntNormalized, 2, size)?;
                }
                let tex: ID3D11Texture2D = f.Surface()?.cast::<IDirect3DDxgiInterfaceAccess>()?.GetInterface()?;
                let mut d = D3D11_TEXTURE2D_DESC::default();
                tex.GetDesc(&mut d);
                let (cw, ch) = ((size.Width.max(1) as u32).min(d.Width), (size.Height.max(1) as u32).min(d.Height));
                let [x, y, w, h] = inside(self.hwnd, cw, ch);
                let t = g.texture(into.take(), w, h, DXGI_FORMAT_B8G8R8A8_UNORM)?;
                let b = D3D11_BOX { left: x, top: y, front: 0, right: x + w, bottom: y + h, back: 1 };
                g.ctx.CopySubresourceRegion(&t.tex, 0, 0, 0, 0, &tex, 0, Some(&b));
                Ok(t)
            })();
            let _ = f.Close();
            match done {
                Ok(t) => (Some(t), true),
                Err(_) => (into, false),
            }
        }
    }

    /// One display's Desktop Duplication, on the canvas's device.
    struct Dup {
        dup: IDXGIOutputDuplication,
        /// whether a picture came since the duplication started
        fresh: bool,
    }

    /// Where a display is: its size and top-left corner on the desktop, and how it is turned.
    #[derive(Clone, Copy)]
    struct Display {
        size: (u32, u32),
        at: (i32, i32),
        turn: u8,
    }

    impl Dup {
        /// Desktop Duplication of display `index` (the outputs of the card the canvas is built on: the first, as the
        /// processor's way and ddagrab's `output_idx` count them).
        unsafe fn open(g: &Gpu, index: u32) -> R<(Dup, Display)> {
            let output = g.device.cast::<IDXGIDevice>()?.GetAdapter()?.EnumOutputs(index)?;
            // DuplicateOutput1 (Windows 10 1703+) asks for 8-bit BGRA even from an HDR display; else the older one
            let dup = match output.cast::<IDXGIOutput5>() {
                Ok(o5) => match o5.DuplicateOutput1(&g.device, 0, &[DXGI_FORMAT_B8G8R8A8_UNORM]) {
                    Ok(d) => d,
                    Err(_) => output.cast::<IDXGIOutput1>()?.DuplicateOutput(&g.device)?,
                },
                Err(_) => output.cast::<IDXGIOutput1>()?.DuplicateOutput(&g.device)?,
            };
            let turn = match dup.GetDesc().Rotation {
                DXGI_MODE_ROTATION_ROTATE90 => 1,
                DXGI_MODE_ROTATION_ROTATE180 => 2,
                DXGI_MODE_ROTATION_ROTATE270 => 3,
                _ => 0,
            };
            let r = output.GetDesc()?.DesktopCoordinates;
            let size = ((r.right - r.left).max(1) as u32, (r.bottom - r.top).max(1) as u32);
            Ok((Dup { dup, fresh: false }, Display { size, at: (r.left, r.top), turn }))
        }

        /// The newest picture copied into `into` (true: a new one). An error: the duplication is lost (a fullscreen
        /// game, the sign-in screen, a new display mode) and has to be made again; the picture is kept meanwhile.
        unsafe fn take(&mut self, g: &Gpu, into: &mut Option<Tex>) -> R<bool> {
            let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
            let mut res: Option<IDXGIResource> = None;
            match self.dup.AcquireNextFrame(0, &mut info, &mut res) {
                Ok(()) => {}
                Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => return Ok(false),
                Err(e) => return Err(e),
            }
            let done = (|| -> R<bool> {
                // only the pointer moved: the picture is as it was
                if info.LastPresentTime == 0 && self.fresh {
                    return Ok(false);
                }
                let Some(r) = &res else { return Ok(false) };
                let tex: ID3D11Texture2D = r.cast()?;
                let mut d = D3D11_TEXTURE2D_DESC::default();
                tex.GetDesc(&mut d);
                let t = g.mip_texture(into.take(), d.Width, d.Height, d.Format)?;
                g.ctx.CopySubresourceRegion(&t.tex, 0, 0, 0, 0, &tex, 0, None);
                g.ctx.GenerateMips(&t.srv);
                *into = Some(t);
                self.fresh = true;
                Ok(true)
            })();
            let _ = self.dup.ReleaseFrame();
            done
        }
    }

    /// The part of a window's picture (`cw`×`ch`, its visible frame as Windows Graphics Capture gives it) that is its
    /// inside: x, y, width, height (all of it when that cannot be told).
    fn inside(hwnd: isize, cw: u32, ch: u32) -> [u32; 4] {
        use windows_sys::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
        let all = [0, 0, cw, ch];
        let Some([x, y, w, h]) = client_on_screen(hwnd) else { return all };
        let mut r = windows_sys::Win32::Foundation::RECT { left: 0, top: 0, right: 0, bottom: 0 };
        let ok = unsafe { DwmGetWindowAttribute(hwnd as _, DWMWA_EXTENDED_FRAME_BOUNDS as u32, (&mut r as *mut windows_sys::Win32::Foundation::RECT).cast(), std::mem::size_of::<windows_sys::Win32::Foundation::RECT>() as u32) } == 0;
        if !ok || w <= 0 || h <= 0 {
            return all;
        }
        let (dx, dy) = ((x - r.left).max(0) as u32, (y - r.top).max(0) as u32);
        if dx >= cw || dy >= ch {
            return all;
        }
        [dx, dy, (w as u32).min(cw - dx).max(1), (h as u32).min(ch - dy).max(1)]
    }

    /// Looks for a window (`spec`) once a second while it is not there (not open yet, closed, made again), its handle
    /// into `hwnd` (0: none), until `stop`.
    fn finder(spec: WindowSrc, hwnd: Arc<AtomicIsize>, stop: Arc<AtomicBool>) {
        use windows_sys::Win32::UI::WindowsAndMessaging::IsWindow;
        while !stop.load(Ordering::Relaxed) {
            let h = hwnd.load(Ordering::Relaxed);
            if h == 0 || unsafe { IsWindow(h as _) } == 0 {
                let open = open_windows();
                let infos: Vec<WindowInfo> = open.iter().map(|(x, _)| x.clone()).collect();
                hwnd.store(find_game_at(&spec, &infos).map(|i| open[i].1).unwrap_or(0), Ordering::Relaxed);
            }
            for _ in 0..10 {
                if stop.load(Ordering::Relaxed) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        }
    }

    /// What one source has on the card now.
    #[derive(Default)]
    struct Shown {
        cap: Option<Cap>,
        pic: Option<Tex>,
        hwnd: Option<Arc<AtomicIsize>>,
        cursor: bool,
        frame: (u32, u32),
        /// a display: its index, its duplication (none: lost, made again at `retry`) and where it is
        screen: Option<u32>,
        dup: Option<Dup>,
        display: Option<Display>,
        retry: Option<Instant>,
    }

    /// The card's encoder by name, or why it could not encode.
    type Encoder = Result<String, String>;

    /// Starts the canvas on the graphics card: frames `f.fps` a second, `f`'s size (the canvas's), to the run that
    /// connects to `l` as `out` says, until `stop` (or `ctl` says so). The scene's changes come through `ctl` (as the
    /// filter graph's do). Returns once the card is set up (an error: it could not be, and nothing runs), with the
    /// encoder's name when the card encodes (or why it does not, when asked to: the frames go as NV12 then).
    pub fn start(l: std::net::TcpListener, f: Feed, scene: Scene, store: Arc<HudStore>, ctl: Arc<Ctl>, stop: Arc<AtomicBool>, out: Out) -> anyhow::Result<(std::thread::JoinHandle<()>, Option<Encoder>)> {
        type Ready = Result<Option<Encoder>, String>;
        let (tx, rx) = std::sync::mpsc::channel::<Ready>();
        let (w, h, fps) = (f.width, f.height, f.fps.max(1));
        let blank = super::super::black_i420(w as usize, h as usize);
        let stop2 = stop.clone();
        let t = std::thread::Builder::new().name("capture-gpu".into()).spawn(move || {
            let _ = unsafe { RoInitialize(RO_INIT_MULTITHREADED) };
            let mut why = None;
            match out {
                Out::Encoded { spec, t0 } => {
                    let made = unsafe { Gpu::new((w, h)) }.map_err(|e| e.to_string()).and_then(|g| match unsafe { hwenc::Enc::new(&g.device, w, h, &spec) } {
                        Ok(e) => Ok((g, e)),
                        Err(e) => Err(e.to_string()),
                    });
                    match made {
                        Ok((g, enc)) => {
                            let _ = tx.send(Ok(Some(Ok(enc.name.clone()))));
                            let (btx, brx) = std::sync::mpsc::channel::<Vec<u8>>();
                            let st = stop2.clone();
                            let writer = std::thread::Builder::new().name("capture-gpu-out".into()).spawn(move || write_stream(l, brx, st));
                            let period = 1_000_000 / fps as i64;
                            run(g, scene, store, ctl, fps, Sink::Encoded { enc, tx: btx, t0, prev: None, period }, &stop2);
                            if let Ok(w) = writer {
                                let _ = w.join();
                            }
                            return;
                        }
                        Err(e) => why = Some(Err(e)),
                    }
                }
                Out::Nothing => {
                    match unsafe { Gpu::new((w, h)) } {
                        Ok(g) => {
                            let _ = tx.send(Ok(None));
                            run(g, scene, store, ctl, fps, Sink::Nothing, &stop2);
                        }
                        Err(e) => {
                            let _ = tx.send(Err(e.to_string()));
                            stop2.store(true, Ordering::Relaxed);
                        }
                    }
                    return;
                }
                Out::Raw => {}
            }
            relay_frames(
                l,
                f,
                stop2,
                None,
                blank,
                move |latest, stop| {
                    let _ = unsafe { RoInitialize(RO_INIT_MULTITHREADED) };
                    let g = match unsafe { Gpu::new((w, h)) } {
                        Ok(g) => {
                            let _ = tx.send(Ok(why));
                            g
                        }
                        Err(e) => {
                            let _ = tx.send(Err(e.to_string()));
                            stop.store(true, Ordering::Relaxed);
                            return;
                        }
                    };
                    run(g, scene, store, ctl, fps, Sink::Raw(&latest), &stop);
                },
                || {},
            )
        })?;
        match rx.recv_timeout(Duration::from_secs(10)) {
            Ok(Ok(enc)) => Ok((t, enc)),
            Ok(Err(e)) => {
                let _ = t.join();
                anyhow::bail!("{e}")
            }
            Err(_) => {
                stop.store(true, Ordering::Relaxed);
                anyhow::bail!("the graphics card did not answer")
            }
        }
    }

    /// The encoded stream to the run that connects to `l` (30 s at most), as it comes.
    fn write_stream(l: std::net::TcpListener, rx: std::sync::mpsc::Receiver<Vec<u8>>, stop: Arc<AtomicBool>) {
        let _ = l.set_nonblocking(true);
        let until = Instant::now() + Duration::from_secs(30);
        let mut s = loop {
            match l.accept() {
                Ok((s, _)) => break s,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock && !stop.load(Ordering::Relaxed) && Instant::now() < until => std::thread::sleep(Duration::from_millis(5)),
                Err(_) => return,
            }
        };
        let _ = s.set_nonblocking(false);
        let _ = s.set_nodelay(true);
        for b in rx {
            if s.write_all(&b).is_err() {
                return;
            }
        }
    }

    /// Where each frame goes once drawn (see `Out`).
    enum Sink<'a> {
        Raw(&'a super::super::Latest),
        Encoded { enc: hwenc::Enc, tx: std::sync::mpsc::Sender<Vec<u8>>, t0: i64, prev: Option<i64>, period: i64 },
        Nothing,
    }

    fn run(g: Gpu, scene: Scene, store: Arc<HudStore>, ctl: Arc<Ctl>, fps: u32, mut sink: Sink, stop: &Arc<AtomicBool>) {
        let debug = std::env::var_os("NV_CAPTURE_DEBUG").is_some();
        let (cw, ch) = g.size;
        let background = rgb_of(&scene.background);
        let mut shown: Vec<Shown> = Vec::new();
        for s in &scene.srcs {
            let mut x = Shown::default();
            match s {
                Some(Src::Window { spec, frame }) => {
                    let hwnd = Arc::new(AtomicIsize::new(0));
                    let (sp, hw, st) = (spec.clone(), hwnd.clone(), stop.clone());
                    let _ = std::thread::Builder::new().name("capture-gpu-find".into()).spawn(move || finder(sp, hw, st));
                    x.hwnd = Some(hwnd);
                    x.cursor = spec.cursor;
                    x.frame = *frame;
                }
                Some(Src::Avatar { frame }) => x.frame = *frame,
                Some(Src::Screen { index, cursor, frame, .. }) => {
                    x.screen = Some(*index);
                    x.cursor = *cursor;
                    x.frame = *frame;
                }
                None => {}
            }
            shown.push(x);
        }
        let mut avatar_seen = 0u64;
        // the 3D avatar's drawing (made the first time the tab poses one)
        let mut a3d: Option<Avatar3d> = None;
        // HUD pictures on the card and the picture number each one is
        let mut planes: Vec<(Option<Tex>, u64)> = (0..scene.planes * 2).map(|_| (None, 0)).collect();
        // the pointer: its shape (by its cursor's handle) on the card, the inverting part too
        let mut pcache = None;
        let mut pshape: Option<(isize, Tex, Option<Tex>)> = None;
        let mut dir = Director::new(&ctl);
        let period = Duration::from_secs_f64(1.0 / fps as f64);
        let size = cw as usize * ch as usize * 3 / 2;
        let mut n = 0usize;
        let mut next = Instant::now();
        // the preview in the window (made when the page asks for it; tried again a second after it could not be)
        let mut view: Option<present::Present> = None;
        let mut view_retry = Instant::now();
        while !stop.load(Ordering::Relaxed) {
            let Some(fade) = dir.tick(&ctl) else { break };
            let place = &dir.place;
            // what no slot shows (hidden, or in another scene) is not captured: its duplication or window capture
            // closed, and made again once it shows
            let want = wanted(&scene, place, dir.upcoming());
            unsafe {
                // the displays' newest pictures (copied on the card; a display shown twice is read once)
                for i in 0..shown.len() {
                    let Some(index) = shown[i].screen else { continue };
                    if !want[i] {
                        let x = &mut shown[i];
                        (x.dup, x.pic, x.retry) = (None, None, None);
                        continue;
                    }
                    if let Some(j) = (0..i).find(|&j| want[j] && shown[j].screen == Some(index)) {
                        (shown[i].pic, shown[i].display) = (shown[j].pic.clone(), shown[j].display);
                        continue;
                    }
                    let x = &mut shown[i];
                    if x.dup.is_none() && x.retry.is_none_or(|t| Instant::now() >= t) {
                        match Dup::open(&g, index) {
                            Ok((d, at)) => (x.dup, x.display, x.retry) = (Some(d), Some(at), None),
                            Err(e) => {
                                if debug {
                                    crate::elog!("gpu: display {index}: {e}, trying again");
                                }
                                x.retry = Some(Instant::now() + Duration::from_millis(500));
                            }
                        }
                    }
                    if let Some(d) = &mut x.dup {
                        if let Err(e) = d.take(&g, &mut x.pic) {
                            if debug {
                                crate::elog!("gpu: display {index} lost: {e}");
                            }
                            x.dup = None;
                            x.retry = Some(Instant::now() + Duration::from_millis(500));
                        }
                    }
                }
                // the pictures that changed onto the card
                for (x, &on) in shown.iter_mut().zip(&want) {
                    let Some(hw) = &x.hwnd else { continue };
                    if !on {
                        (x.cap, x.pic) = (None, None);
                        continue;
                    }
                    let h = hw.load(Ordering::Relaxed);
                    if x.cap.as_ref().map(|c| c.hwnd) != Some(h).filter(|&h| h != 0) {
                        x.cap = None;
                        if h != 0 {
                            match Cap::open(&g, h) {
                                Ok(c) => x.cap = Some(c),
                                Err(e) => {
                                    if debug {
                                        crate::elog!("gpu: window capture: {e}");
                                    }
                                    // tried again when the finder looks again
                                    hw.store(0, Ordering::Relaxed);
                                }
                            }
                        }
                    }
                    if let Some(c) = &mut x.cap {
                        let (pic, _) = c.take(&g, x.pic.take());
                        x.pic = pic;
                    }
                }
                let avatar_wanted = scene.srcs.iter().zip(&want).any(|(s, &on)| on && matches!(s, Some(Src::Avatar { .. })));
                // a 3D avatar posed by the VTuber tab: drawn here (see `avatar3d`); its pictures no longer come whole
                let mut posed = false;
                if avatar_wanted && (a3d.is_some() || super::super::pose::active()) {
                    if a3d.is_none() {
                        match Avatar3d::new(&g.device) {
                            Ok(r) => a3d = Some(r),
                            Err(e) => crate::elog!("avatar: no 3D drawing on the card: {e}"),
                        }
                    }
                    if let Some(r) = a3d.as_mut() {
                        match r.poll(&g.device, &g.ctx) {
                            Poll::Drawn(tex, srv, w, h) => {
                                for ((x, s), &on) in shown.iter_mut().zip(&scene.srcs).zip(&want) {
                                    if on && matches!(s, Some(Src::Avatar { .. })) {
                                        x.pic = Some(Tex { tex: tex.clone(), srv: srv.clone(), w, h });
                                    }
                                }
                                posed = true;
                            }
                            Poll::Same => posed = super::super::pose::active(),
                            Poll::Gone => {
                                for (x, s) in shown.iter_mut().zip(&scene.srcs) {
                                    if matches!(s, Some(Src::Avatar { .. })) {
                                        x.pic = None;
                                    }
                                }
                            }
                        }
                    }
                }
                if !posed && scene.srcs.iter().any(|s| matches!(s, Some(Src::Avatar { .. }))) {
                    let a = AVATAR.lock().unwrap();
                    match a.as_ref() {
                        Some(fr) if fr.seq != avatar_seen => {
                            avatar_seen = fr.seq;
                            for ((x, s), &on) in shown.iter_mut().zip(&scene.srcs).zip(&want) {
                                if on && matches!(s, Some(Src::Avatar { .. })) {
                                    x.pic = g.upload(x.pic.take(), fr.w, fr.h, DXGI_FORMAT_R8G8B8A8_UNORM, &fr.px);
                                }
                            }
                        }
                        None if avatar_seen != 0 => {
                            avatar_seen = 0;
                            for (x, s) in shown.iter_mut().zip(&scene.srcs) {
                                if matches!(s, Some(Src::Avatar { .. })) {
                                    x.pic = None;
                                }
                            }
                        }
                        _ => {}
                    }
                }
                for (i, pl) in planes.iter_mut().enumerate() {
                    let (pic, gen) = store.rgba(i);
                    if gen != pl.1 {
                        pl.1 = gen;
                        pl.0 = match pic {
                            Some((px, (pw, ph), _)) if (pw, ph) == (cw, ch) => g.upload(pl.0.take(), pw, ph, DXGI_FORMAT_R8G8B8A8_UNORM, &px),
                            _ => None,
                        };
                    }
                }
                let pointer = if shown.iter().zip(&want).any(|(x, &on)| on && x.cursor) { pointer_now(&mut pcache) } else { None };
                if let Some((p, handle)) = &pointer {
                    if pshape.as_ref().map(|s| s.0) != Some(*handle) {
                        pshape = cursor_images(p).and_then(|(w, h, over, xor)| {
                            let o = g.upload(None, w, h, DXGI_FORMAT_B8G8R8A8_UNORM, &over)?;
                            let x = xor.and_then(|x| g.upload(None, w, h, DXGI_FORMAT_B8G8R8A8_UNORM, &x));
                            Some((*handle, o, x))
                        });
                    }
                }

                // the canvas
                g.begin(background);
                let full = [0, 0, cw as i32, ch as i32];
                let all = [0.0, 0.0, cw as f64, ch as f64];
                for step in steps(scene.slots.len(), scene.planes, place.set) {
                    match step {
                        Step::Plane(i) => {
                            if let Some((Some(t), _)) = planes.get(i) {
                                g.quad((cw, ch), full, all, [0.0, 0.0, 1.0, 1.0], Some(&t.srv), 2.0, [0.0; 4], Some(&g.alpha));
                            }
                        }
                        Step::Slot(k) => {
                            let si = scene.slots[k];
                            let (Some(x), Some(Some(src))) = (shown.get(si), scene.srcs.get(si)) else { continue };
                            let p = place.slots.get(k).cloned().unwrap_or_default();
                            if let Src::Screen { region, .. } = src {
                                // the display's part fills its frame (black until its first picture)
                                let Some((clip, dst)) = slot_dst(&p, x.frame, x.frame) else { continue };
                                let (Some(t), Some(d)) = (&x.pic, &x.display) else {
                                    g.quad((cw, ch), clip, [clip[0] as f64, clip[1] as f64, (clip[0] + clip[2]) as f64, (clip[1] + clip[3]) as f64], [0.0; 4], None, 1.0, [0.0, 0.0, 0.0, 1.0], None);
                                    continue;
                                };
                                g.quad_turned((cw, ch), clip, dst, screen_uv(*region, d.size), Some(&t.srv), 0.0, [0.0; 4], None, d.turn);
                                // the pointer over the part of the desktop shown
                                if let (true, Some((pt, _)), Some((_, over, xor))) = (x.cursor, &pointer, &pshape) {
                                    let [rx, ry, rw, rh] = region.unwrap_or([0, 0, d.size.0 as i32, d.size.1 as i32]);
                                    let cd = cursor_dst(dst, [d.at.0 + rx, d.at.1 + ry, rw, rh], (pt.x, pt.y), (over.w, over.h));
                                    if let Some(c) = overlap(clip, covered(dst)) {
                                        g.quad((cw, ch), c, cd, [0.0, 0.0, 1.0, 1.0], Some(&over.srv), 2.0, [0.0; 4], Some(&g.alpha));
                                        if let Some(xr) = xor {
                                            g.quad((cw, ch), c, cd, [0.0, 0.0, 1.0, 1.0], Some(&xr.srv), 2.0, [0.0; 4], Some(&g.invert));
                                        }
                                    }
                                }
                                continue;
                            }
                            let window = matches!(src, Src::Window { .. });
                            let content = x.pic.as_ref().map(|t| (t.w, t.h)).unwrap_or(x.frame);
                            let Some((clip, dst)) = slot_dst(&p, x.frame, content) else { continue };
                            if window {
                                // what the window does not cover is black (as its frame was)
                                g.quad((cw, ch), clip, [clip[0] as f64, clip[1] as f64, (clip[0] + clip[2]) as f64, (clip[1] + clip[3]) as f64], [0.0; 4], None, 1.0, [0.0, 0.0, 0.0, 1.0], None);
                            }
                            let Some(t) = &x.pic else { continue };
                            g.quad((cw, ch), clip, dst, [0.0, 0.0, 1.0, 1.0], Some(&t.srv), if window { 0.0 } else { 2.0 }, [0.0; 4], if window { None } else { Some(&g.alpha) });
                            // the pointer over the window's inside
                            if let (true, Some((pt, _)), Some((_, over, xor)), Some(hw)) = (x.cursor, &pointer, &pshape, &x.hwnd) {
                                if let Some(client) = client_on_screen(hw.load(Ordering::Relaxed)) {
                                    let cd = cursor_dst(dst, client, (pt.x, pt.y), (over.w, over.h));
                                    if let Some(c) = overlap(clip, covered(dst)) {
                                        g.quad((cw, ch), c, cd, [0.0, 0.0, 1.0, 1.0], Some(&over.srv), 2.0, [0.0; 4], Some(&g.alpha));
                                        if let Some(xr) = xor {
                                            g.quad((cw, ch), c, cd, [0.0, 0.0, 1.0, 1.0], Some(&xr.srv), 2.0, [0.0; 4], Some(&g.invert));
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                // the preview in the window
                let want = present::wanted();
                match want.rect.filter(|r| want.hwnd != 0 && r[2] > 0 && r[3] > 0) {
                    Some(r) => {
                        if view.as_ref().is_some_and(|v| v.hwnd() != want.hwnd) {
                            view = None;
                        }
                        if view.is_none() && Instant::now() >= view_retry {
                            match present::Present::new(&g.device, want.hwnd) {
                                Ok(v) => view = Some(v),
                                Err(e) => {
                                    if debug {
                                        crate::elog!("gpu: preview in the window: {e}");
                                    }
                                    view_retry = Instant::now() + Duration::from_secs(1);
                                }
                            }
                        }
                        if let Some(v) = &mut view {
                            match v.target(&g.device, r) {
                                Ok((_, rtv)) => {
                                    g.preview(fade, &rtv, r[2] as u32, r[3] as u32);
                                    if let Err(e) = v.present() {
                                        if debug {
                                            crate::elog!("gpu: preview in the window: {e}");
                                        }
                                    }
                                }
                                Err(e) => {
                                    if debug {
                                        crate::elog!("gpu: preview in the window: {e}");
                                    }
                                    view = None;
                                    view_retry = Instant::now() + Duration::from_secs(1);
                                }
                            }
                        }
                    }
                    None => {
                        if let Some(v) = &mut view {
                            v.hide();
                        }
                    }
                }
                match &mut sink {
                    Sink::Raw(latest) => {
                        g.convert(fade, n);
                        // the frame drawn RING − 1 frames ago (long done by now) to the run
                        if n + 1 >= RING {
                            let back = n + 1 - RING;
                            publish_with(latest, size, |buf| g.read(back, buf));
                        }
                    }
                    Sink::Encoded { enc, tx, t0, prev, period } => {
                        // straight into the encoder's own texture (none free: this frame is skipped)
                        let mut out = Vec::new();
                        match enc.slot(&g.device, &mut out) {
                            Ok(Some(slot)) => {
                                g.nv12(fade, &slot.luma, &slot.chroma);
                                let t = beat(now_us() - *t0, *prev, *period);
                                *prev = Some(t);
                                if let Err(e) = enc.push(slot, t, &mut out) {
                                    if debug {
                                        crate::elog!("gpu: encoder: {e}");
                                    }
                                }
                            }
                            Ok(None) => {
                                if debug {
                                    crate::elog!("gpu: the encoder took no frame");
                                }
                            }
                            Err(e) => {
                                if debug {
                                    crate::elog!("gpu: encoder: {e}");
                                }
                            }
                        }
                        if !out.is_empty() {
                            let _ = tx.send(out);
                        }
                    }
                    Sink::Nothing => {}
                }
                g.ctx.Flush();
            }
            n += 1;
            next += period;
            let now = Instant::now();
            if next <= now {
                next = now + period;
            }
            std::thread::sleep(next - now);
        }
        // what is still in the encoder (the stream's last pictures)
        if let Sink::Encoded { enc, tx, .. } = &mut sink {
            let mut out = Vec::new();
            unsafe { enc.finish(&mut out) };
            if !out.is_empty() {
                let _ = tx.send(out);
            }
        }
        drop(view);
        ctl.busy.store(false, Ordering::Relaxed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn place(rect: [i32; 4], crop: [f32; 4]) -> SlotPlace {
        SlotPlace { visible: true, rect, crop, ..Default::default() }
    }

    #[test]
    fn slots_land_where_the_graph_put_them() {
        // a window filling its frame, shown at its own size
        let (r, d) = slot_dst(&place([0, 0, 1920, 1080], [0.0; 4]), (1920, 1080), (1920, 1080)).unwrap();
        assert_eq!(r, [0, 0, 1920, 1080]);
        assert_eq!(d, [0.0, 0.0, 1920.0, 1080.0]);
        // narrower than its frame: in the middle, bars at the sides
        let (_, d) = slot_dst(&place([0, 0, 1920, 1080], [0.0; 4]), (1920, 1080), (960, 1080)).unwrap();
        assert_eq!(d, [480.0, 0.0, 1440.0, 1080.0]);
        // half the size, somewhere else
        let (_, d) = slot_dst(&place([100, 50, 960, 540], [0.0; 4]), (1920, 1080), (3840, 2160)).unwrap();
        assert_eq!(d, [100.0, 50.0, 1060.0, 590.0]);
        // the left half cut off: the right half stretched over the slot, the left past its edge
        let (r, d) = slot_dst(&place([0, 0, 1000, 500], [0.5, 0.0, 0.0, 0.0]), (1000, 500), (1000, 500)).unwrap();
        assert_eq!(r, [0, 0, 1000, 500]);
        assert_eq!(d, [-1000.0, 0.0, 1000.0, 500.0]);
        // odd sizes made even, as the graph's
        let (r, _) = slot_dst(&place([0, 0, 101, 51], [0.0; 4]), (100, 50), (100, 50)).unwrap();
        assert_eq!(r, [0, 0, 100, 50]);
        assert!(slot_dst(&SlotPlace { visible: false, ..place([0, 0, 10, 10], [0.0; 4]) }, (10, 10), (10, 10)).is_none());
    }

    /// The canvas of a real display (all of it, NV_REGION=1: its middle quarter) built on the card for NV_SECS (5) at
    /// NV_FPS (60): frames counted, the process's CPU time, the last frame into NV_OUT (raw NV12). By hand:
    /// `cargo test real_display_on_the_card -- --ignored --nocapture`.
    #[test]
    #[ignore]
    #[cfg(windows)]
    fn real_display_on_the_card() {
        use super::super::{Feed, HudStore};
        use std::io::Read;
        use std::sync::atomic::AtomicBool;
        use std::sync::Arc;
        use std::time::Duration;
        let var = |k: &str, d: u32| std::env::var(k).ok().and_then(|v| v.parse().ok()).unwrap_or(d);
        let (secs, w, h, fps) = (var("NV_SECS", 5), var("NV_W", 1920), var("NV_H", 1080), var("NV_FPS", 60));
        let (dw, dh) = (var("NV_DW", 2560) as i32, var("NV_DH", 1440) as i32);
        let region = (var("NV_REGION", 0) == 1).then_some([dw / 4, dh / 4, dw / 2, dh / 2]);
        let frame = region.map(|r| (r[2] as u32, r[3] as u32)).unwrap_or((dw as u32, dh as u32));
        // NV_WINDOW=<title>: that window instead (Windows Graphics Capture), filling the canvas
        let src = match std::env::var("NV_WINDOW") {
            Ok(t) => Src::Window { spec: WindowSrc { title: t, exe: std::env::var("NV_EXE").ok(), cursor: false, game: false, gdi: false, feed: None, test: false, missing: false }, frame: (w, h) },
            Err(_) => Src::Screen { index: 0, region, cursor: true, frame },
        };
        let scene = Scene { background: "#000000".into(), srcs: vec![Some(src)], slots: vec![0], planes: 0 };
        let ctl = Arc::new(Ctl::default());
        ctl.want.lock().unwrap().place = Place { slots: vec![SlotPlace { visible: true, rect: [0, 0, w as i32, h as i32], ..Default::default() }], set: 0 };
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let f = Feed { port: l.local_addr().unwrap().port(), width: w, height: h, fps };
        let stop = Arc::new(AtomicBool::new(false));
        let cpu = || {
            use windows_sys::Win32::Foundation::FILETIME;
            let z = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
            let (mut c0, mut e0, mut k, mut u) = (z, z, z, z);
            unsafe { windows_sys::Win32::System::Threading::GetProcessTimes(windows_sys::Win32::System::Threading::GetCurrentProcess(), &mut c0, &mut e0, &mut k, &mut u) };
            let s = |t: FILETIME| ((t.dwHighDateTime as u64) << 32 | t.dwLowDateTime as u64) as f64 / 1e7;
            s(k) + s(u)
        };
        let (t, _) = start(l, f.clone(), scene, Arc::new(HudStore::default()), ctl, stop.clone(), Out::Raw).unwrap();
        let mut s = std::net::TcpStream::connect(("127.0.0.1", f.port)).unwrap();
        let size = (w * h * 3 / 2) as usize;
        let mut buf = vec![0u8; size];
        s.read_exact(&mut buf).unwrap();
        let (c0, t0) = (cpu(), Instant::now());
        let mut n = 0;
        while t0.elapsed() < Duration::from_secs(secs as u64) {
            s.read_exact(&mut buf).unwrap();
            n += 1;
        }
        let used = cpu() - c0;
        let el = t0.elapsed().as_secs_f64();
        stop.store(true, Ordering::Relaxed);
        drop(s);
        let _ = t.join();
        let y = &buf[..(w * h) as usize];
        let mean = y.iter().map(|&v| v as f64).sum::<f64>() / y.len() as f64;
        let spread = (y.iter().map(|&v| (v as f64 - mean).powi(2)).sum::<f64>() / y.len() as f64).sqrt();
        eprintln!("{n} frames in {el:.1} s ({:.1} a second); CPU {used:.2} s ({:.0}% of one core); luma mean {mean:.0}, spread {spread:.0}", n as f64 / el, used / el * 100.0);
        if let Ok(p) = std::env::var("NV_OUT") {
            std::fs::write(p, &buf).unwrap();
        }
        assert!(spread > 3.0, "the frame is flat: no picture of the display");
    }

    #[test]
    fn hidden_sources_are_not_captured() {
        let scene = Scene { background: String::new(), srcs: vec![None, None, None], slots: vec![0, 1, 0], planes: 0 };
        let at = |v: &[bool]| Place { slots: v.iter().map(|&visible| SlotPlace { visible, ..Default::default() }).collect(), set: 0 };
        assert_eq!(wanted(&scene, &at(&[false, true, false]), None), [false, true, false]);
        // a source in two slots, one of them shown
        assert_eq!(wanted(&scene, &at(&[false, false, true]), None), [true, false, false]);
        // a scene change's next place too
        assert_eq!(wanted(&scene, &at(&[false, false, false]), Some(&at(&[true, false, false]))), [true, false, false]);
        assert_eq!(wanted(&scene, &at(&[]), None), [false, false, false]);
    }

    #[test]
    fn a_display_or_its_part() {
        assert_eq!(screen_uv(None, (2560, 1440)), [0.0, 0.0, 1.0, 1.0]);
        assert_eq!(screen_uv(Some([640, 360, 1280, 720]), (2560, 1440)), [0.25, 0.25, 0.75, 0.75]);
        // a region reaching past the display is kept on it
        assert_eq!(screen_uv(Some([1920, 0, 1280, 1440]), (2560, 1440)), [0.75, 0.0, 1.0, 1.0]);
    }

    #[test]
    fn crop_keeps_some() {
        assert_eq!(cut([0.0; 4]), [0.0, 0.0, 1.0, 1.0]);
        let c = cut([0.6, 0.0, 0.6, 0.0]);
        assert!((c[2] - 0.02).abs() < 1e-9 && c[0] <= 0.98);
    }

    #[test]
    fn pointer_follows_the_window() {
        // the window's inside at 100, 100 (800×600) shown twice as large at 0, 0
        let d = cursor_dst([0.0, 0.0, 1600.0, 1200.0], [100, 100, 800, 600], (150, 120), (32, 32));
        assert_eq!(d, [100.0, 40.0, 164.0, 104.0]);
        assert_eq!(covered([0.5, 0.5, 10.2, 3.0]), [0, 0, 11, 3]);
        assert_eq!(overlap([0, 0, 10, 10], [5, 5, 10, 10]), Some([5, 5, 5, 5]));
        assert_eq!(overlap([0, 0, 10, 10], [10, 0, 5, 5]), None);
    }

    #[test]
    fn hud_pictures_around_the_slots() {
        assert_eq!(steps(2, 0, 0), vec![Step::Slot(0), Step::Slot(1)]);
        assert_eq!(steps(2, 3, 0), vec![Step::Plane(0), Step::Slot(0), Step::Plane(1), Step::Slot(1), Step::Plane(2)]);
        assert_eq!(steps(1, 2, 1), vec![Step::Plane(2), Step::Slot(0), Step::Plane(3)]);
        assert_eq!(steps(0, 1, 0), vec![Step::Plane(0)]);
    }

    #[test]
    fn scene_changes_fade_through_black() {
        assert_eq!(fade_at(0.0, None), (0.0, true, true));
        let (k, mid, done) = fade_at(0.1, Some(0.2));
        assert!((k - 0.5).abs() < 1e-9 && !mid && !done);
        let (k, mid, done) = fade_at(0.3, Some(0.2));
        assert!((k - 0.5).abs() < 1e-9 && mid && !done);
        assert_eq!(fade_at(0.5, Some(0.2)), (0.0, true, true));
    }

    #[test]
    fn colours_and_pointers() {
        assert_eq!(rgb_of("#ff0000"), [1.0, 0.0, 0.0]);
        assert_eq!(rgb_of("nope"), [0.0; 3]);
        // a masked cursor: a black outline (drawn), a part that inverts the screen, a part that leaves it
        let shape = vec![0, 0, 0, 0, 255, 255, 255, 255, 0, 0, 0, 255];
        let p = crate::dda::Pointer { visible: true, x: 0, y: 0, kind: 4, width: 3, height: 1, pitch: 12, shape };
        let (w, h, over, xor) = cursor_images(&p).unwrap();
        assert_eq!((w, h), (3, 1));
        assert_eq!(&over[0..4], &[0, 0, 0, 255]);
        assert_eq!(over[7], 0);
        assert_eq!(&xor.unwrap()[4..8], &[255, 255, 255, 255]);
        // a colour cursor keeps its alpha and inverts nothing
        let p = crate::dda::Pointer { visible: true, x: 0, y: 0, kind: 2, width: 1, height: 1, pitch: 4, shape: vec![1, 2, 3, 128] };
        let (_, _, over, xor) = cursor_images(&p).unwrap();
        assert_eq!(over, vec![1, 2, 3, 128]);
        assert!(xor.is_none());
    }
}
