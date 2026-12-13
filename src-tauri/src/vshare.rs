//! Frames for the monitor through memory shared with the webview (WebView2's shared buffers), not through the
//! command's answer: an answer carrying a 1080p frame took about 60 ms to reach the page.
//!
//! Each clip gets a ring of SLOTS buffers, made and handed to the page once ("sharedbufferreceived" with
//! `{"vring": id, "slot": n}`); a frame is copied into the next slot from the decoding thread and the answer names the
//! slot. Making a buffer and posting it for every frame went through the window's main thread each time, and three
//! 1080p60 layers (180 frames a second) came late. The page asks for one frame of a clip at a time and uploads a frame
//! to the graphics card on the tick it arrives, so a slot is written again only three frames after it was shown.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::Duration;
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2Environment12, ICoreWebView2SharedBuffer, ICoreWebView2_17, COREWEBVIEW2_SHARED_BUFFER_ACCESS_READ_ONLY,
};
use windows_core::{Interface, HSTRING, PCWSTR};

const SLOTS: usize = 4;

/// The ring's buffers: WebView2 objects, made on the window's thread and released there.
struct Bufs(#[allow(dead_code)] Vec<ICoreWebView2SharedBuffer>);
// SAFETY: the buffers are only touched (made, released) on the window's thread; other threads write through the raw
// addresses kept in `Ring::at`, which stay valid while the buffers live
unsafe impl Send for Bufs {}

struct Ring {
    id: u32,
    len: usize,
    /// where each slot's memory lies (0: the ring is gone)
    at: Vec<usize>,
    next: usize,
    bufs: Option<Bufs>,
}

fn rings() -> &'static Mutex<HashMap<String, Arc<Mutex<Ring>>>> {
    static R: OnceLock<Mutex<HashMap<String, Arc<Mutex<Ring>>>>> = OnceLock::new();
    R.get_or_init(|| Mutex::new(HashMap::new()))
}

static NEXT_ID: AtomicU32 = AtomicU32::new(1);

/// Makes a ring of `len`-byte buffers and hands them to the page.
fn make(webview: &tauri::Webview, len: usize) -> Result<Ring, String> {
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = mpsc::channel::<Result<(Vec<usize>, Bufs), String>>();
    webview
        .with_webview(move |pw| {
            // WebView2 is used from its own (the main) thread only
            let res = (|| -> windows_core::Result<(Vec<usize>, Bufs)> {
                unsafe {
                    let view: ICoreWebView2_17 = pw.controller().CoreWebView2()?.cast()?;
                    let env: ICoreWebView2Environment12 = pw.environment().cast()?;
                    let mut at = Vec::with_capacity(SLOTS);
                    let mut bufs = Vec::with_capacity(SLOTS);
                    for slot in 0..SLOTS {
                        let buf = env.CreateSharedBuffer(len as u64)?;
                        let mut p: *mut u8 = std::ptr::null_mut();
                        buf.Buffer(&mut p)?;
                        if p.is_null() {
                            return Err(windows_core::Error::empty());
                        }
                        let meta = HSTRING::from(format!("{{\"vring\":{id},\"slot\":{slot}}}"));
                        view.PostSharedBufferToScript(&buf, COREWEBVIEW2_SHARED_BUFFER_ACCESS_READ_ONLY, PCWSTR(meta.as_ptr()))?;
                        at.push(p as usize);
                        bufs.push(buf);
                    }
                    Ok((at, Bufs(bufs)))
                }
            })();
            let _ = tx.send(res.map_err(|e| e.to_string()));
        })
        .map_err(|e| e.to_string())?;
    let (at, bufs) = rx.recv_timeout(Duration::from_secs(2)).map_err(|e| e.to_string())??;
    Ok(Ring { id, len, at, next: 0, bufs: Some(bufs) })
}

/// Lets go of a ring: no frame is written to it from now on, and its buffers are released on the window's thread.
fn retire(webview: &tauri::Webview, ring: &Mutex<Ring>) {
    let bufs = ring.lock().ok().and_then(|mut r| {
        r.at.iter_mut().for_each(|a| *a = 0);
        r.bufs.take()
    });
    if let Some(b) = bufs {
        let _ = webview.with_webview(move |_| drop(b));
    }
}

/// Copies a frame of clip `key` into the next slot of its ring and returns (ring, slot). `page_ring`: the ring the
/// page holds for this clip (0: none); another, or a frame of another size, makes a new ring. Err: this WebView2 has
/// no shared buffers (older than 1.0.1661) or making them failed; the pixels then go in the answer.
pub fn put(webview: &tauri::Webview, key: &str, page_ring: u32, pixels: &[u8]) -> Result<(u32, u32), String> {
    let cur = rings().lock().map_err(|_| "poisoned")?.get(key).cloned();
    let ring = match cur {
        Some(r) if r.lock().is_ok_and(|g| g.id == page_ring && g.len == pixels.len() && g.bufs.is_some()) => r,
        old => {
            if let Some(o) = old {
                retire(webview, &o);
            }
            let r = Arc::new(Mutex::new(make(webview, pixels.len())?));
            rings().lock().map_err(|_| "poisoned")?.insert(key.to_string(), r.clone());
            r
        }
    };
    let mut g = ring.lock().map_err(|_| "poisoned")?;
    let slot = g.next;
    g.next = (slot + 1) % SLOTS;
    let at = g.at[slot];
    if at == 0 || g.len != pixels.len() {
        return Err("ring gone".into());
    }
    // SAFETY: `at` is a live buffer of `len` bytes (the ring's lock keeps it from being released meanwhile)
    unsafe { std::ptr::copy_nonoverlapping(pixels.as_ptr(), at as *mut u8, pixels.len()) };
    Ok((g.id, slot as u32))
}

/// Releases clip `key`'s ring (its decoder closed).
pub fn close(webview: &tauri::Webview, key: &str) {
    let r = rings().lock().ok().and_then(|mut m| m.remove(key));
    if let Some(r) = r {
        retire(webview, &r);
    }
}
