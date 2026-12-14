//! The Record tab's preview drawn by the graphics card straight into the window, as OBS draws its own: a swap chain
//! of the canvas's device in a DirectComposition visual of the app's window, under the page (which is transparent
//! there: see `page_clear` in lib.rs). No picture is read back, compressed, sent to the page and unpacked again for it: the
//! page draws only what lies over it (the slots' frames and handles), and anything it puts on top (menus, dialogs)
//! covers it as usual.

use std::sync::Mutex;
use windows::core::{Interface, Result as R};
use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::Direct3D11::{ID3D11Device, ID3D11RenderTargetView, ID3D11Texture2D};
use windows::Win32::Graphics::DirectComposition::{DCompositionCreateDevice, IDCompositionDevice, IDCompositionTarget, IDCompositionVisual};
use windows::Win32::Graphics::Dxgi::Common::{DXGI_ALPHA_MODE_IGNORE, DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC};
use windows::Win32::Graphics::Dxgi::{IDXGIDevice, IDXGIFactory2, IDXGISwapChain1, DXGI_PRESENT, DXGI_SCALING_STRETCH, DXGI_SWAP_CHAIN_DESC1, DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL, DXGI_USAGE_RENDER_TARGET_OUTPUT};

/// Where the page wants the preview: the window and the picture's place in its client area (device pixels; none: not
/// shown).
#[derive(Clone, Copy, Default, PartialEq, Debug)]
pub struct Want {
    pub hwnd: isize,
    pub rect: Option<[i32; 4]>,
}

static WANT: Mutex<Want> = Mutex::new(Want { hwnd: 0, rect: None });

/// The page's request (see `Want`).
pub fn want(w: Want) {
    *WANT.lock().unwrap() = w;
}

/// What the page asks for now.
pub fn wanted() -> Want {
    *WANT.lock().unwrap()
}

/// The preview's visual in a window, its swap chain made at the size asked for.
pub struct Present {
    dev: IDCompositionDevice,
    _target: IDCompositionTarget,
    visual: IDCompositionVisual,
    hwnd: isize,
    chain: Option<(IDXGISwapChain1, u32, u32)>,
    at: (i32, i32),
    shown: bool,
    /// the visual changed: committed with the next picture
    pending: bool,
}

// SAFETY: used from the canvas's thread only, once made there
unsafe impl Send for Present {}

impl Present {
    /// A visual under the page of window `hwnd`, drawn by `device`.
    pub unsafe fn new(device: &ID3D11Device, hwnd: isize) -> R<Present> {
        let dxgi: IDXGIDevice = device.cast()?;
        let dev: IDCompositionDevice = DCompositionCreateDevice(&dxgi)?;
        // not topmost: under the window's children (the page), which shows it where it is transparent
        let target = dev.CreateTargetForHwnd(HWND(hwnd as _), false)?;
        let visual = dev.CreateVisual()?;
        target.SetRoot(&visual)?;
        dev.Commit()?;
        Ok(Present { dev, _target: target, visual, hwnd, chain: None, at: (0, 0), shown: false, pending: false })
    }

    pub fn hwnd(&self) -> isize {
        self.hwnd
    }

    /// The back buffer to draw the next picture into, `rect` (x, y, width, height in the window) big, and a view of it.
    pub unsafe fn target(&mut self, device: &ID3D11Device, rect: [i32; 4]) -> R<(ID3D11Texture2D, ID3D11RenderTargetView)> {
        let (w, h) = (rect[2].max(1) as u32, rect[3].max(1) as u32);
        let mut changed = false;
        if !matches!(&self.chain, Some((_, cw, ch)) if (*cw, *ch) == (w, h)) {
            let factory: IDXGIFactory2 = device.cast::<IDXGIDevice>()?.GetAdapter()?.GetParent()?;
            let d = DXGI_SWAP_CHAIN_DESC1 {
                Width: w,
                Height: h,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                Stereo: false.into(),
                SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                BufferUsage: DXGI_USAGE_RENDER_TARGET_OUTPUT,
                BufferCount: 2,
                Scaling: DXGI_SCALING_STRETCH,
                SwapEffect: DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL,
                AlphaMode: DXGI_ALPHA_MODE_IGNORE,
                Flags: 0,
            };
            self.chain = None;
            let chain = factory.CreateSwapChainForComposition(device, &d, None)?;
            self.visual.SetContent(&chain)?;
            self.chain = Some((chain, w, h));
            changed = true;
        }
        if self.at != (rect[0], rect[1]) || changed || !self.shown {
            self.visual.SetOffsetX2(rect[0] as f32)?;
            self.visual.SetOffsetY2(rect[1] as f32)?;
            self.at = (rect[0], rect[1]);
            changed = true;
        }
        let (chain, _, _) = self.chain.as_ref().unwrap();
        let buf: ID3D11Texture2D = chain.GetBuffer(0)?;
        let mut rtv = None;
        device.CreateRenderTargetView(&buf, None, Some(&mut rtv))?;
        if changed {
            // shown with its first picture (the visual's new place and content take effect together)
            self.pending = true;
        }
        Ok((buf, rtv.ok_or_else(windows::core::Error::empty)?))
    }

    /// Shows the picture drawn into the back buffer.
    pub unsafe fn present(&mut self) -> R<()> {
        if let Some((chain, _, _)) = &self.chain {
            chain.Present(0, DXGI_PRESENT(0)).ok()?;
        }
        if self.pending || !self.shown {
            self.dev.Commit()?;
            self.pending = false;
            self.shown = true;
        }
        Ok(())
    }

    /// Nothing shown (the page covers the place again).
    pub unsafe fn hide(&mut self) {
        if self.shown || self.chain.is_some() {
            let _ = self.visual.SetContent(None);
            self.chain = None;
            let _ = self.dev.Commit();
            self.shown = false;
        }
    }
}

impl Drop for Present {
    fn drop(&mut self) {
        unsafe { self.hide() };
    }
}
