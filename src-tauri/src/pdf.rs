//! "Save as PDF" for Documents and Spreadsheets: the printout's HTML is loaded into a hidden window and WebView2
//! prints it to a PDF file (`PrintToPdf`), so the PDF looks the same as the printout: the page's CSS sets its
//! margins (`@page`) and page numbers, the window's settings set the paper size.

use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

static NEXT: AtomicU32 = AtomicU32::new(1);

/// Writes `html` to a PDF at `path`. `w_in`, `h_in`: the paper in inches (portrait or landscape as it should print).
pub async fn save(app: AppHandle, html: String, path: String, w_in: f64, h_in: f64) -> Result<(), String> {
    let n = NEXT.fetch_add(1, Ordering::Relaxed);
    let file = std::env::temp_dir().join(format!("nekor-print-{}-{n}.html", std::process::id()));
    std::fs::write(&file, html.as_bytes()).map_err(|e| e.to_string())?;
    let res = run(&app, n, &file, path, w_in, h_in).await;
    let _ = std::fs::remove_file(&file);
    if let Some(w) = app.get_webview_window(&format!("pdf{n}")) {
        let _ = w.destroy();
    }
    res
}

#[cfg(windows)]
async fn run(app: &AppHandle, n: u32, file: &std::path::Path, path: String, w_in: f64, h_in: f64) -> Result<(), String> {
    use tauri::webview::PageLoadEvent;
    let url = tauri::Url::from_file_path(file).map_err(|_| "bad temp path".to_string())?;
    let (tx, rx) = std::sync::mpsc::channel::<Result<(), String>>();
    let started = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let tx_load = tx.clone();
    // the same browser arguments as the main window (tauri.conf.json): WebView2 windows sharing a profile must start
    // with the same ones, or the window is not made at all (0x8007139F)
    let args = app.config().app.windows.iter().find(|w| w.label == "main").and_then(|w| w.additional_browser_args.clone());
    let mut b = WebviewWindowBuilder::new(app, format!("pdf{n}"), WebviewUrl::External(url));
    if let Some(a) = args {
        b = b.additional_browser_args(&a);
    }
    b.visible(false)
        .skip_taskbar(true)
        .inner_size(800.0, 1100.0)
        .on_page_load(move |w, p| {
            if p.event() != PageLoadEvent::Finished || started.swap(true, Ordering::SeqCst) {
                return;
            }
            let tx = tx_load.clone();
            let path = path.clone();
            let r = w.with_webview(move |pw| {
                if let Err(e) = print(pw, &path, w_in, h_in, tx.clone()) {
                    let _ = tx.send(Err(e.to_string()));
                }
            });
            if let Err(e) = r {
                let _ = tx_load.send(Err(e.to_string()));
            }
        })
        .build()
        .map_err(|e| e.to_string())?;
    drop(tx);
    tauri::async_runtime::spawn_blocking(move || match rx.recv_timeout(Duration::from_secs(60)) {
        Ok(r) => r,
        Err(_) => Err("PDF: no answer from the print".into()),
    })
    .await
    .map_err(|e| e.to_string())?
}

/// On the window's thread: starts WebView2's print to PDF; its answer goes to `tx`.
#[cfg(windows)]
fn print(
    pw: tauri::webview::PlatformWebview,
    path: &str,
    w_in: f64,
    h_in: f64,
    tx: std::sync::mpsc::Sender<Result<(), String>>,
) -> windows_core::Result<()> {
    use webview2_com::Microsoft::Web::WebView2::Win32::{ICoreWebView2Environment6, ICoreWebView2_7, COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT};
    use webview2_com::PrintToPdfCompletedHandler;
    use windows_core::{Interface, HSTRING};
    unsafe {
        let view: ICoreWebView2_7 = pw.controller().CoreWebView2()?.cast()?;
        let env: ICoreWebView2Environment6 = pw.environment().cast()?;
        let s = env.CreatePrintSettings()?;
        s.SetOrientation(COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT)?;
        s.SetPageWidth(w_in)?;
        s.SetPageHeight(h_in)?;
        // the page's @page rule sets the margins; these are used only where it sets none
        s.SetMarginTop(0.0)?;
        s.SetMarginBottom(0.0)?;
        s.SetMarginLeft(0.0)?;
        s.SetMarginRight(0.0)?;
        s.SetScaleFactor(1.0)?;
        s.SetShouldPrintBackgrounds(true)?;
        s.SetShouldPrintHeaderAndFooter(false)?;
        let target = HSTRING::from(path);
        let handler = PrintToPdfCompletedHandler::create(Box::new(move |hr, ok| {
            let r = if let Err(e) = hr {
                Err(e.to_string())
            } else if !ok {
                Err("PDF was not written (is the file open in another program?)".into())
            } else {
                Ok(())
            };
            let _ = tx.send(r);
            Ok(())
        }));
        view.PrintToPdf(&target, &s, &handler)
    }
}

#[cfg(not(windows))]
async fn run(_app: &AppHandle, _n: u32, _file: &std::path::Path, _path: String, _w: f64, _h: f64) -> Result<(), String> {
    Err("Saving to PDF works on Windows only".into())
}
