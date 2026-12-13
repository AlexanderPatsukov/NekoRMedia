//! Frames for the monitor through memory shared with the webview (WebView2's shared buffers), not through the
//! command's answer: an answer carrying a 1080p frame (8 MB of RGBA) took about 60 ms to reach the page, so the own
//! decoder showed a quarter of the frames at 60 fps and every step took that long. The page gets the frame as an
//! ArrayBuffer over the same memory ("sharedbufferreceived"), with `{"vdec": id}` naming the request it answers.

use std::sync::mpsc;
use std::sync::Arc;
use std::time::Duration;
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2Environment12, ICoreWebView2_17, COREWEBVIEW2_SHARED_BUFFER_ACCESS_READ_ONLY,
};
use windows_core::{Interface, HSTRING, PCWSTR};

/// Hands `pixels` to the page as a read-only shared buffer tagged with request `id`. Err: this WebView2 has no shared
/// buffers (older than 1.0.1661) or posting failed; the pixels then go in the answer as before.
pub fn post(webview: &tauri::Webview, pixels: Arc<Vec<u8>>, id: u32) -> Result<(), String> {
    let (tx, rx) = mpsc::channel::<Result<(), String>>();
    webview
        .with_webview(move |pw| {
            // WebView2 is used from its own (the main) thread only
            let res = (|| -> windows_core::Result<()> {
                unsafe {
                    let view = pw.controller().CoreWebView2()?;
                    let view: ICoreWebView2_17 = view.cast()?;
                    let env: ICoreWebView2Environment12 = pw.environment().cast()?;
                    let buf = env.CreateSharedBuffer(pixels.len() as u64)?;
                    let mut p: *mut u8 = std::ptr::null_mut();
                    buf.Buffer(&mut p)?;
                    if p.is_null() {
                        return Err(windows_core::Error::empty());
                    }
                    std::ptr::copy_nonoverlapping(pixels.as_ptr(), p, pixels.len());
                    let meta = HSTRING::from(format!("{{\"vdec\":{id}}}"));
                    view.PostSharedBufferToScript(&buf, COREWEBVIEW2_SHARED_BUFFER_ACCESS_READ_ONLY, PCWSTR(meta.as_ptr()))?;
                    // the page keeps its own view of the memory; ours goes with `buf`
                }
                Ok(())
            })();
            let _ = tx.send(res.map_err(|e| e.to_string()));
        })
        .map_err(|e| e.to_string())?;
    rx.recv_timeout(Duration::from_secs(2)).map_err(|e| e.to_string())?
}
