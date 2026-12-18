mod applog;
mod audio;
mod pdf;
mod audiodsp;
mod avatarws;
mod capaudio;
mod capture;
mod clipboard;
mod composite;
mod dda;
mod export;
mod ffmpeg;
mod fx;
mod grab;
mod heic;
mod imageio;
mod lut;
mod mcp;
mod convert;
mod browser;
mod llm;
mod assistant;
mod calendar;
mod voice_live;
mod voicefx;
mod files;
mod fonts;
mod media;
mod micfx;
mod ml;
mod model;
mod raw;
mod vdec;
#[cfg(windows)]
mod vshare;
mod update;

use serde::Serialize;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Default)]
struct AppState {
    export_cancel: Mutex<Option<Arc<AtomicBool>>>,
    proxy_jobs: Mutex<std::collections::HashSet<String>>,
    /// the running capture (preview, recording and/or stream)
    capture: Mutex<Option<capture::Session>>,
    /// the microphone and system sound, mixed (runs while the Record tab is open or a recording goes on)
    cap_audio: Mutex<Option<capaudio::AudioEngine>>,
    /// the Record tab's HUD pictures (text, images…), fed into the running capture
    hud: Arc<capture::HudStore>,
}

fn dir(app: &AppHandle, sub: &str) -> Result<PathBuf, String> {
    let base = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    let d = base.join(sub);
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    Ok(d)
}

/// Whether files can be created in `d` (an install under Program Files cannot be written to).
fn writable(d: &std::path::Path) -> bool {
    if std::fs::create_dir_all(d).is_err() {
        return false;
    }
    let probe = d.join(".nekovideo-write-test");
    let ok = std::fs::write(&probe, b"ok").is_ok();
    let _ = std::fs::remove_file(&probe);
    ok
}

/// The user's projects: Documents\NekoRMedia, the same folder for every build (the dev build, the release, an
/// installed copy), or the app data folder when Documents cannot be written to.
fn projects_dir(app: &AppHandle) -> Result<PathBuf, String> {
    static DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    if let Some(d) = DIR.get() {
        return Ok(d.clone());
    }
    let docs = app.path().document_dir().ok().map(|p| p.join("NekoRMedia"));
    let d = match docs {
        Some(d) if writable(&d) => d,
        _ => dir(app, "Projects")?,
    };
    std::fs::create_dir_all(d.join("Autosave")).map_err(err)?;
    migrate_autosave(app, &d.join("Autosave"));
    Ok(DIR.get_or_init(|| d).clone())
}

/// Autosaves used to live in the app data folder: moves them (and the version history) into the new place once.
fn migrate_autosave(app: &AppHandle, to: &std::path::Path) {
    let Ok(base) = app.path().app_local_data_dir() else { return };
    let from = base.join("autosave");
    if !from.is_dir() || from == to {
        return;
    }
    // across drives a rename fails: copy, then remove (or, if the old file cannot be removed, rename it so it is not
    // moved again). An existing target counts only when it holds something: "{}" is the empty recovery copy.
    let move_file = |a: &std::path::Path, b: &std::path::Path| {
        if !a.is_file() || std::fs::metadata(b).map(|m| m.len() > 16).unwrap_or(false) {
            return;
        }
        if std::fs::rename(a, b).is_ok() {
            return;
        }
        if std::fs::copy(a, b).is_ok() && std::fs::remove_file(a).is_err() {
            let _ = std::fs::rename(a, a.with_extension("migrated"));
        }
    };
    move_file(&from.join("autosave.nekov"), &to.join("autosave.nekov"));
    if let Ok(entries) = std::fs::read_dir(from.join("versions")) {
        let _ = std::fs::create_dir_all(to.join("versions"));
        for e in entries.flatten() {
            move_file(&e.path(), &to.join("versions").join(e.file_name()));
        }
    }
}

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Status {
    ffmpeg: Option<String>,
    ffmpeg_version: Option<String>,
    encoders: Vec<String>,
    cache_dir: String,
    pasted_dir: String,
    autosave_path: String,
    /// the user's projects (and Autosave inside it)
    projects_dir: String,
    /// app data (models, caches)
    data_dir: String,
    templates_path: String,
    grabs_dir: String,
    /// where recordings go by default (Videos\NekoVideo)
    recordings_dir: String,
}

#[tauri::command]
async fn app_status(app: AppHandle) -> Result<Status, String> {
    let cache = dir(&app, "cache")?;
    let pasted = dir(&app, "pasted")?;
    let projects = projects_dir(&app)?;
    let autosave = projects.join("Autosave").join("autosave.nekov");
    let data = app.path().app_local_data_dir().map_err(err)?;
    let templates = dir(&app, "templates")?.join("templates.json");
    let grabs = dir(&app, "grabs")?;
    let recordings = recordings_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || Status {
        ffmpeg: ffmpeg::ffmpeg_path().map(|p| p.to_string_lossy().to_string()),
        ffmpeg_version: ffmpeg::version(),
        encoders: ffmpeg::working_encoders(),
        cache_dir: cache.to_string_lossy().to_string(),
        pasted_dir: pasted.to_string_lossy().to_string(),
        autosave_path: autosave.to_string_lossy().to_string(),
        projects_dir: projects.to_string_lossy().to_string(),
        data_dir: data.to_string_lossy().to_string(),
        templates_path: templates.to_string_lossy().to_string(),
        grabs_dir: grabs.to_string_lossy().to_string(),
        recordings_dir: recordings.to_string_lossy().to_string(),
    })
    .await
    .map_err(err)
}

#[tauri::command]
async fn probe_media(path: String) -> Result<media::MediaInfo, String> {
    tauri::async_runtime::spawn_blocking(move || media::probe(&path))
        .await
        .map_err(err)?
        .map_err(err)
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ProxyEvent {
    id: String,
    progress: f64,
    play_path: String,
    error: Option<String>,
}

/// Returns how the preview will play this media. Remux / proxy files are built in the background
/// and announced with `proxy-progress` / `proxy-done` events.
#[tauri::command]
fn prepare_media(app: AppHandle, state: State<'_, AppState>, id: String, info: media::MediaInfo) -> Result<media::PlayPlan, String> {
    let cache = dir(&app, "cache")?;
    let plan = media::play_plan(&info, &cache);
    if plan.mode == "direct" || std::path::Path::new(&plan.play_path).is_file() {
        return Ok(media::PlayPlan { mode: if plan.mode == "direct" { "direct".into() } else { "ready".into() }, play_path: plan.play_path });
    }
    {
        let mut jobs = state.proxy_jobs.lock().unwrap();
        if jobs.contains(&plan.play_path) {
            return Ok(plan);
        }
        jobs.insert(plan.play_path.clone());
    }
    let p2 = plan.clone();
    std::thread::spawn(move || {
        let mut last = -1.0;
        let res = media::build_play_file(&info, &p2, |p| {
            if p - last >= 0.01 {
                last = p;
                let _ = app.emit("proxy-progress", ProxyEvent { id: id.clone(), progress: p, play_path: p2.play_path.clone(), error: None });
            }
        });
        let ev = ProxyEvent {
            id: id.clone(),
            progress: 1.0,
            play_path: p2.play_path.clone(),
            error: res.err().map(|e| e.to_string()),
        };
        let _ = app.emit("proxy-done", ev);
        if let Some(st) = app.try_state::<AppState>() {
            st.proxy_jobs.lock().unwrap().remove(&p2.play_path);
        }
    });
    Ok(plan)
}

#[tauri::command]
async fn media_thumbnails(app: AppHandle, info: media::MediaInfo, count: usize) -> Result<Vec<String>, String> {
    let cache = dir(&app, "cache")?;
    tauri::async_runtime::spawn_blocking(move || media::thumbnails(&info, count, &cache))
        .await
        .map_err(err)?
        .map_err(err)
}

#[tauri::command]
async fn media_waveform(app: AppHandle, path: String) -> Result<tauri::ipc::Response, String> {
    let cache = dir(&app, "cache")?;
    let bytes = tauri::async_runtime::spawn_blocking(move || media::waveform(&path, &cache))
        .await
        .map_err(err)?
        .map_err(err)?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// A frame of a video file for the monitor, from its own decoder (see vdec.rs): a header (`vdec::HEADER`: time,
/// size, YUV matrix, where the pixels lie) and NV12 pixels. With `ring` (Windows; the clip's ring the page holds, 0:
/// none yet) the pixels go to the page through memory shared with it (vshare.rs) and the answer is the header alone.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn vdec_frame(
    webview: tauri::Webview,
    key: String,
    path: String,
    w: u32,
    h: u32,
    height: u32,
    t: f64,
    have: Option<f64>,
    wait_ms: u64,
    ring: Option<u32>,
) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || -> Result<Vec<u8>, String> {
        let r = vdec::frame(&key, &path, w, h, height, t, have, wait_ms)?;
        #[cfg(windows)]
        if let (Some(page_ring), Some(px)) = (ring, &r.pixels) {
            if let Ok(place) = vshare::put(&webview, &key, page_ring, px) {
                return Ok(r.bytes(Some(place)));
            }
        }
        #[cfg(not(windows))]
        let _ = (&webview, ring);
        Ok(r.bytes(None))
    })
    .await
    .map_err(err)??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
async fn vdec_close(webview: tauri::Webview, key: String) {
    let _ = tauri::async_runtime::spawn_blocking(move || {
        vdec::close(&key);
        #[cfg(windows)]
        vshare::close(&webview, &key);
        #[cfg(not(windows))]
        let _ = webview;
    })
    .await;
}

/// A picture file the webview cannot read (HEIC, AVIF, JPEG XL, EXR, HDR, TGA, ...), as PNG or float pixels.
#[tauri::command]
async fn decode_image(path: String) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || imageio::decode(&path))
        .await
        .map_err(err)?
        .map_err(err)?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Writes a picture file through ffmpeg (AVIF, JPEG XL, EXR) from a PNG or raw pixels Paint wrote.
#[tauri::command]
async fn encode_image(pre: Vec<String>, src: String, post: Vec<String>, dst: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || imageio::encode(&pre, &src, &post, &dst))
        .await
        .map_err(err)?
        .map_err(err)
}

/// Joins the 3D tab's numbered PNG frames into a WebM video.
#[tauri::command]
async fn encode_sequence(pattern: String, fps: f64, alpha: bool, dst: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || imageio::encode_sequence(&pattern, fps, alpha, &dst))
        .await
        .map_err(err)?
        .map_err(err)
}

/// Writes a HEIC file (HEVC tiles in a HEIF grid) from a PNG Paint wrote.
#[tauri::command]
async fn encode_heic(src: String, w: u32, h: u32, crf: u32, dst: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || heic::encode(&src, w, h, crf, &dst))
        .await
        .map_err(err)?
        .map_err(err)
}

#[tauri::command]
async fn decode_raw(path: String) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || raw::decode(&path))
        .await
        .map_err(err)?
        .map_err(err)?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
async fn clipboard_read(app: AppHandle) -> Result<clipboard::ClipboardContent, String> {
    let pasted = dir(&app, "pasted")?;
    tauri::async_runtime::spawn_blocking(move || clipboard::read(&pasted))
        .await
        .map_err(err)?
        .map_err(err)
}

#[tauri::command]
fn clipboard_mark(text: String) -> Result<u32, String> {
    clipboard::mark(&text).map_err(err)
}

#[tauri::command]
fn clipboard_seq() -> u32 {
    clipboard::seq_num()
}

#[tauri::command]
fn write_text_file(path: String, contents: String) -> Result<(), String> {
    if let Some(parent) = std::path::Path::new(&path).parent() {
        std::fs::create_dir_all(parent).map_err(err)?;
    }
    let tmp = format!("{path}.tmp");
    std::fs::write(&tmp, contents).map_err(err)?;
    std::fs::rename(&tmp, &path).map_err(err)
}

#[tauri::command]
fn list_files(dir: String, ext: String) -> Vec<files::FileEntry> {
    files::list(&dir, &ext)
}

/// Puts a fully written temporary file in place of `dst` (a save is then whole or not there at all).
#[tauri::command]
fn replace_file(tmp: String, dst: String) -> Result<(), String> {
    std::fs::rename(&tmp, &dst).map_err(err)
}

#[tauri::command]
fn remove_file(path: String) -> Result<(), String> {
    std::fs::remove_file(path).map_err(err)
}

#[tauri::command]
async fn find_files(root: String, names: Vec<String>) -> std::collections::HashMap<String, String> {
    tauri::async_runtime::spawn_blocking(move || files::find(&root, &names, 400_000)).await.unwrap_or_default()
}

/// Files to the system clipboard (pasted as files elsewhere).
#[tauri::command]
fn clipboard_write_files(paths: Vec<String>) -> Result<u32, String> {
    clipboard::write_files(&paths).map_err(err)
}

/// Image to the system clipboard: the body is raw RGBA, the size in the `x-size` header ("WxH").
#[tauri::command]
fn clipboard_write_image(request: tauri::ipc::Request) -> Result<u32, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("expected a binary body".into()) };
    let size = request.headers().get("x-size").ok_or("missing x-size header")?.to_str().map_err(err)?;
    let (w, h) = size.split_once('x').ok_or("bad x-size")?;
    let (w, h): (usize, usize) = (w.parse().map_err(err)?, h.parse().map_err(err)?);
    clipboard::write_image(w, h, bytes).map_err(err)
}

/// Saves the printout's HTML as a PDF (Documents and Spreadsheets); paper in inches.
#[tauri::command]
async fn save_pdf(app: AppHandle, html: String, path: String, width: f64, height: f64) -> Result<(), String> {
    pdf::save(app, html, path, width, height).await
}

/// Raw binary write: the body is the file's bytes, the path travels base64-encoded in the `x-path` header
/// (headers are ASCII, paths may not be).
#[tauri::command]
fn write_binary_file(request: tauri::ipc::Request) -> Result<(), String> {
    use base64::Engine;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("expected a binary body".into()) };
    let enc = request.headers().get("x-path").ok_or("missing x-path header")?.to_str().map_err(err)?;
    let path = String::from_utf8(base64::engine::general_purpose::STANDARD.decode(enc).map_err(err)?).map_err(err)?;
    files::write_bytes(&path, bytes).map_err(err)
}

/// The microphones, and which have the music-to-microphone effect on.
#[tauri::command]
async fn micfx_mics() -> Result<Vec<micfx::Mic>, String> {
    tauri::async_runtime::spawn_blocking(micfx::mics).await.map_err(err)?
}

#[tauri::command]
fn micfx_status() -> micfx::Status {
    micfx::status()
}

/// Puts the effect on (or takes it off) a microphone; Windows asks for the administrator's yes.
#[tauri::command]
async fn micfx_set(id: String, on: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || micfx::set(&id, on)).await.map_err(err)?
}

/// The Player's sound for the microphone: stereo f32 frames in the body, the rate in `x-rate`.
#[tauri::command]
fn micfx_push(request: tauri::ipc::Request) -> Result<(), String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("expected a binary body".into()) };
    let rate: u32 = request.headers().get("x-rate").and_then(|v| v.to_str().ok()).and_then(|v| v.parse().ok()).unwrap_or(48000);
    micfx::push(rate, bytes);
    Ok(())
}

#[tauri::command]
fn micfx_gain(gain: f32) {
    micfx::gain(gain)
}

#[derive(Clone, Serialize)]
struct DownloadProgress {
    received: u64,
    total: u64,
}

#[tauri::command]
async fn download_file(app: AppHandle, url: String, path: String, size: u64) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        files::download(&url, &path, size, |received, total| {
            let _ = app.emit("download-progress", DownloadProgress { received, total });
        })
        .map(|_| path)
        .map_err(err)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
fn download_cancel() {
    files::cancel_download();
}

#[tauri::command]
fn read_text_file(path: String) -> Result<String, String> {
    std::fs::read_to_string(path).map_err(err)
}

#[tauri::command]
fn files_exist(paths: Vec<String>) -> Vec<bool> {
    paths.iter().map(|p| std::path::Path::new(p).is_file()).collect()
}

#[tauri::command]
fn reveal_in_explorer(path: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("explorer")
            .raw_arg(format!("/select,\"{}\"", path.replace('/', "\\")))
            .spawn()
            .map_err(err)?;
    }
    #[cfg(not(windows))]
    {
        let _ = path;
    }
    Ok(())
}

/// Opens a file in the app Windows has for it (an image in Photoshop, say).
#[tauri::command]
fn open_path(path: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW: no console flashes up
        std::process::Command::new("cmd")
            .raw_arg(format!("/c start \"\" \"{}\"", path.replace('/', "\\")))
            .creation_flags(0x0800_0000)
            .spawn()
            .map_err(err)?;
    }
    #[cfg(not(windows))]
    {
        let _ = path;
    }
    Ok(())
}

#[tauri::command]
fn export_start(app: AppHandle, state: State<'_, AppState>, req: export::ExportRequest) -> Result<(), String> {
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut slot = state.export_cancel.lock().unwrap();
        if let Some(c) = slot.as_ref() {
            if !c.load(Ordering::Relaxed) {
                return Err("An export is already running".into());
            }
        }
        *slot = Some(cancel.clone());
    }
    std::thread::spawn(move || {
        let a2 = app.clone();
        let output = req.output.clone();
        let res = export::run(req, cancel.clone(), move |p| {
            let _ = a2.emit("export-progress", p);
        });
        cancel.store(true, Ordering::Relaxed);
        match res {
            Ok(()) => {
                let _ = app.emit("export-done", output);
            }
            Err(e) => {
                let _ = app.emit("export-error", e.to_string());
            }
        }
    });
    Ok(())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct StillRequest {
    project: model::Project,
    time: f64,
    output: String,
    #[serde(default)]
    rasters: std::collections::HashMap<String, export::Raster>,
}

/// Silent stretches of a source between two source times (jump cuts, ducking).
#[tauri::command]
async fn detect_silences(path: String, from: f64, to: f64, noise_db: f64, min_dur: f64) -> Result<Vec<[f64; 2]>, String> {
    tauri::async_runtime::spawn_blocking(move || audio::silences(&path, from, to, noise_db, min_dur))
        .await
        .map_err(err)?
        .map_err(err)
}

/// A source frame as a PNG in the grabs folder (freeze frames).
#[tauri::command]
async fn extract_frame(app: AppHandle, path: String, time: f64) -> Result<String, String> {
    let grabs = dir(&app, "grabs")?;
    let out = grabs.join(format!("freeze_{}.png", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)));
    tauri::async_runtime::spawn_blocking(move || audio::extract_frame(&path, time, &out).map(|_| out.to_string_lossy().into_owned()))
        .await
        .map_err(err)?
        .map_err(err)
}

/// Builds (or reuses) a copy of a source's audio with the clip's repair effects (noise, clicks, clipping, sibilance).
#[tauri::command]
async fn repair_media(app: AppHandle, path: String, clip: model::Clip) -> Result<String, String> {
    let cache = dir(&app, "cache")?;
    tauri::async_runtime::spawn_blocking(move || audio::repaired(&path, &export::repair_filters(&clip), &cache))
        .await
        .map_err(err)?
        .map_err(err)
}

/// One frame of a project to an image file (thumbnails, frame grabs).
#[tauri::command]
async fn render_still(req: StillRequest) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        export::render_still(&req.project, &req.rasters, req.time, &req.output, 2 * 1024 * 1024).map(|_| req.output)
    })
    .await
    .map_err(err)?
    .map_err(err)
}

#[tauri::command]
fn export_cancel(state: State<'_, AppState>) {
    if let Some(c) = state.export_cancel.lock().unwrap().as_ref() {
        c.store(true, Ordering::Relaxed);
    }
}

/// The installed font faces (family, style, file).
#[tauri::command]
async fn list_fonts() -> Result<Vec<fonts::Face>, String> {
    tauri::async_runtime::spawn_blocking(fonts::list).await.map_err(err)
}

/// One installed face as a standalone font file.
#[tauri::command]
async fn font_bytes(path: String, index: u32) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || fonts::bytes(&path, index)).await.map_err(err)??;
    Ok(tauri::ipc::Response::new(bytes))
}

// ---------------------------------------------------------------- recording and streaming (capture.rs)

fn recordings_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let d = match app.path().video_dir() {
        Ok(v) => v.join("NekoVideo"),
        Err(_) => dir(app, "recordings")?,
    };
    std::fs::create_dir_all(&d).map_err(err)?;
    Ok(d)
}

fn keys(app: &AppHandle) -> Result<capture::Keys, String> {
    Ok(capture::Keys::new(&app.path().app_local_data_dir().map_err(err)?))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CapDevices {
    screens: Vec<capture::Screen>,
    cameras: Vec<String>,
    mics: Vec<capaudio::AudioDevice>,
    speakers: Vec<capaudio::AudioDevice>,
}

#[tauri::command]
async fn capture_devices() -> Result<CapDevices, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let cams = std::thread::spawn(capture::list_cameras);
        let screens = capture::list_screens();
        let (mics, speakers) = capaudio::list_devices();
        CapDevices { screens, cameras: cams.join().unwrap_or_default(), mics, speakers }
    })
    .await
    .map_err(err)
}

/// The windows a window capture can show (asked each time the list is opened: windows come and go).
#[tauri::command]
async fn capture_windows() -> Result<Vec<capture::WindowInfo>, String> {
    tauri::async_runtime::spawn_blocking(capture::list_windows).await.map_err(err)
}

#[tauri::command]
async fn capture_camera_modes(name: String) -> Result<Vec<capture::CamMode>, String> {
    tauri::async_runtime::spawn_blocking(move || capture::camera_modes(&name)).await.map_err(err)
}

/// Opens (or reopens) the sound devices. Not while a recording with sound runs: its sound comes from them.
// async: off the main thread, which must stay free (a capture lock held while the app's own windows are asked for
// their titles would otherwise hang it)
#[tauri::command(async)]
fn capture_audio(state: State<'_, AppState>, mic: Option<capaudio::AudioSrc>, system: Option<capaudio::AudioSrc>) -> Result<(), String> {
    if let Some(s) = state.capture.lock().unwrap().as_ref() {
        if s.cfg.live() && s.cfg.audio {
            return Err("busy".into());
        }
    }
    let mut a = state.cap_audio.lock().unwrap();
    *a = None;
    if mic.is_some() || system.is_some() {
        *a = Some(capaudio::AudioEngine::start(mic.as_ref(), system.as_ref()));
    }
    Ok(())
}

/// Live changes to a source's level (also while recording).
// async: off the main thread, which must stay free (a capture lock held while the app's own windows are asked for
// their titles would otherwise hang it)
#[tauri::command(async)]
fn capture_gain(state: State<'_, AppState>, which: String, gain: f32, muted: bool) {
    if let Some(a) = state.cap_audio.lock().unwrap().as_ref() {
        if which == "mic" {
            a.set_mic(gain, muted)
        } else {
            a.set_system(gain, muted)
        }
    }
}

/// Starts a run in place of the current one: the preview alone, or recording and/or streaming.
#[tauri::command]
async fn capture_start(app: AppHandle, cfg: capture::CaptureConfig) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let st = app.state::<AppState>();
        let old = st.capture.lock().unwrap().take();
        if let Some(o) = old {
            o.stop(std::time::Duration::from_secs(5));
        }
        let ks = keys(&app)?;
        let mut urls = Vec::new();
        for d in &cfg.streams {
            let k = ks.get(&d.id).ok_or_else(|| format!("nokey:{}", d.id))?;
            urls.push(capture::stream_url(&d.server, &k));
        }
        if let Some(r) = &cfg.record {
            if let Some(p) = std::path::Path::new(r).parent() {
                std::fs::create_dir_all(p).map_err(err)?;
            }
        }
        st.hud.keep(cfg.huds());
        // the sound engine's lock is taken inside, only where the run hooks into it (see Session::start)
        let s = capture::Session::start(cfg, urls, Some(&st.cap_audio), Some(st.hud.clone())).map_err(err)?;
        *st.capture.lock().unwrap() = Some(s);
        Ok(())
    })
    .await
    .map_err(err)?
}

/// A HUD picture from the Record tab: the PNG is the raw body, its number in the `x-index` header. The running
/// capture shows it within a fraction of a second.
#[tauri::command]
async fn capture_hud(app: AppHandle, request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("expected a binary body".into()) };
    let i: usize = request.headers().get("x-index").ok_or("missing x-index header")?.to_str().map_err(err)?.parse().map_err(err)?;
    let bytes = bytes.clone();
    // decoding and re-encoding a canvas-sized picture takes a few milliseconds: off the main thread
    tauri::async_runtime::spawn_blocking(move || app.state::<AppState>().hud.set(i, bytes)).await.map_err(err)?.map_err(err)
}

/// The VTUBER tab's avatar frame for the Record tab's avatar source: raw RGBA as the body, its size in the `x-size`
/// header ("WxH"); an empty body forgets it.
// async: runs off the main thread (a sync command would copy 30 frames a second of several MB there)
#[tauri::command]
async fn capture_avatar(request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("expected a binary body".into()) };
    if bytes.is_empty() {
        capture::clear_avatar_frame();
        return Ok(());
    }
    let size = request.headers().get("x-size").ok_or("missing x-size header")?.to_str().map_err(err)?;
    let (w, h) = size.split_once('x').ok_or("bad x-size")?;
    capture::set_avatar_frame(w.parse().map_err(err)?, h.parse().map_err(err)?, bytes.clone()).map_err(err)
}

/// Where the webview sends the avatar's frames instead (much faster than `capture_avatar` on Windows): a WebSocket on
/// 127.0.0.1, its port and the key its path needs (`ws://127.0.0.1:{port}/avatar?t={key}`).
#[tauri::command]
fn capture_avatar_socket() -> Result<(u16, String), String> {
    avatarws::address()
}

/// Where the running capture shows each slot, and which set of HUD pictures (at once, while it goes on).
// async: off the main thread, which must stay free (a capture lock held while the app's own windows are asked for
// their titles would otherwise hang it)
#[tauri::command(async)]
fn capture_place(state: State<'_, AppState>, place: capture::Place) {
    if let Some(s) = state.capture.lock().unwrap().as_ref() {
        s.place(place);
    }
}

/// A scene change in the running capture: the new scene's HUD pictures are already in the set `place` names.
// async: off the main thread, which must stay free (a capture lock held while the app's own windows are asked for
// their titles would otherwise hang it)
#[tauri::command(async)]
fn capture_switch(state: State<'_, AppState>, place: capture::Place, transition: capture::Transition) {
    if let Some(s) = state.capture.lock().unwrap().as_ref() {
        s.switch(place, transition);
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CapStopped {
    /// the finished recording (MP4, or the Matroska file if it could not be turned into one)
    file: Option<String>,
    error: Option<String>,
    stats: capture::Stats,
}

/// Stops the run; a recording is closed and (with `mp4`) turned into MP4.
#[tauri::command]
async fn capture_stop(app: AppHandle, mp4: bool) -> Result<CapStopped, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let st = app.state::<AppState>();
        let Some(s) = st.capture.lock().unwrap().take() else {
            return CapStopped { file: None, error: None, stats: capture::Stats::default() };
        };
        if let Some(a) = st.cap_audio.lock().unwrap().as_ref() {
            a.detach();
        }
        let rec = s.cfg.record.clone();
        let stats = s.stop(std::time::Duration::from_secs(15));
        let (file, error) = match rec {
            Some(r) => match capture::finish_recording(&r, mp4) {
                Ok(f) => (Some(f), None),
                Err(e) => (None, Some(e.to_string())),
            },
            None => (None, None),
        };
        CapStopped { file, error, stats }
    })
    .await
    .map_err(err)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CapPoll {
    running: bool,
    recording: bool,
    streaming: bool,
    /// seconds since the run began
    elapsed: f64,
    frame_seq: u64,
    stats: Option<capture::Stats>,
    levels: Option<capaudio::Levels>,
    /// changes reach the run while it goes on
    live_edit: bool,
    /// a scene change is under way
    switching: bool,
}

// async: off the main thread, which must stay free (a capture lock held while the app's own windows are asked for
// their titles would otherwise hang it)
#[tauri::command(async)]
fn capture_poll(state: State<'_, AppState>) -> CapPoll {
    let levels = state.cap_audio.lock().unwrap().as_ref().map(|a| a.levels());
    let mut g = state.capture.lock().unwrap();
    match g.as_mut() {
        Some(s) => CapPoll {
            running: s.running(),
            recording: s.cfg.record.is_some(),
            streaming: !s.cfg.streams.is_empty(),
            elapsed: s.started.elapsed().as_secs_f64(),
            frame_seq: s.frame.lock().unwrap().0,
            stats: Some(s.stats()),
            levels,
            live_edit: s.live_edit(),
            switching: s.switching(),
        },
        None => CapPoll { running: false, recording: false, streaming: false, elapsed: 0.0, frame_seq: 0, stats: None, levels, live_edit: false, switching: false },
    }
}

/// Where the page shows the Record tab's preview the graphics card draws into the window (see `capture::present`):
/// the picture's place in the window's client area, in device pixels (none: nowhere, the page covers it).
#[tauri::command]
fn capture_view(window: tauri::WebviewWindow, rect: Option<[i32; 4]>) {
    #[cfg(windows)]
    capture::present::want(capture::present::Want { hwnd: window.hwnd().map(|h| h.0 as isize).unwrap_or(0), rect });
    #[cfg(not(windows))]
    let _ = (window, rect);
}

/// The latest preview picture: its number (8 bytes, little-endian) and the JPEG; nothing when it has not changed since
/// `after`. Asked for once a screen refresh (off the main thread), so each picture shows as soon as it comes.
#[tauri::command(async)]
fn capture_frame(state: State<'_, AppState>, after: u64) -> tauri::ipc::Response {
    let g = state.capture.lock().unwrap();
    let bytes = g
        .as_ref()
        .map(|s| s.frame.lock().unwrap())
        .filter(|f| f.0 > after)
        .map(|f| {
            let mut b = Vec::with_capacity(8 + f.1.len());
            b.extend_from_slice(&f.0.to_le_bytes());
            b.extend_from_slice(&f.1);
            b
        })
        .unwrap_or_default();
    tauri::ipc::Response::new(bytes)
}

/// Ends the preview and closes the sound devices (the Record tab was left with nothing running).
#[tauri::command]
async fn capture_idle(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let st = app.state::<AppState>();
        let live = st.capture.lock().unwrap().as_ref().map(|s| s.cfg.live()).unwrap_or(false);
        if live {
            return;
        }
        if let Some(s) = st.capture.lock().unwrap().take() {
            s.stop(std::time::Duration::from_secs(3));
        }
        *st.cap_audio.lock().unwrap() = None;
    })
    .await
    .map_err(err)
}

/// Saves a stream key (encrypted for this Windows user); an empty key removes it.
#[tauri::command]
fn stream_key_set(app: AppHandle, id: String, key: String) -> Result<(), String> {
    keys(&app)?.set(&id, &key).map_err(err)
}

/// The destinations that have a key saved (the keys themselves never go back to the page).
#[tauri::command]
fn stream_keys(app: AppHandle) -> Result<Vec<String>, String> {
    Ok(keys(&app)?.ids())
}

/// Opens a web page in the default browser (only http and https).
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    if !(url.starts_with("https://") || url.starts_with("http://")) || url.contains('"') {
        return Err("not a web address".into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("rundll32").args(["url.dll,FileProtocolHandler", &url]).creation_flags(0x0800_0000).spawn().map_err(err)?;
    }
    Ok(())
}

/// The page's own background made transparent (its body paints one anyway): where the page leaves a hole, the
/// window under it shows (the Record tab's preview, drawn there by the graphics card: see `capture::present`).
#[cfg(windows)]
fn page_clear(w: &tauri::WebviewWindow) {
    let _ = w.with_webview(|pw| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::{ICoreWebView2Controller2, COREWEBVIEW2_COLOR};
        use windows_core::Interface;
        if let Ok(c) = pw.controller().cast::<ICoreWebView2Controller2>() {
            let _ = c.SetDefaultBackgroundColor(COREWEBVIEW2_COLOR { A: 0, R: 0, G: 0, B: 0 });
        }
    });
}

/// `--mcp`: no window; JSON-RPC between stdin/stdout and the running app's MCP server (see mcp.rs)
pub fn mcp_stdio() -> i32 {
    mcp::stdio_bridge()
}

/// What the app stops and saves on its way out: on a normal exit, and before an update restarts it (update.rs).
pub(crate) fn shutdown(app: &AppHandle) {
    static DONE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if DONE.swap(true, Ordering::SeqCst) {
        return;
    }
    // downloads (curl, yt-dlp), conversions (ffmpeg) and the live voice do not outlive the app
    browser::shutdown();
    browser::data::save_history(app);
    grab::cancel_all();
    convert::cancel_all();
    voice_live::halt();
    assistant::whisper::halt();
    llm::cancel_all();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // a copy started by a portable update: waits for the old one, removes its `.old` files (see update.rs)
    update::startup();
    // the copy Windows started elevated to set up the music-to-microphone effect: does only that
    if let Some(code) = micfx::elevated() {
        std::process::exit(code);
    }
    // the Calendar's notifications come as "NekoRMedia": the process takes the installer shortcuts' id before any window
    calendar::toast::process_id();
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        // updates from GitHub Releases: the page asks through update.rs, not through the plugin's own commands
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(AppState::default())
        .setup(|app| {
            if let Ok(d) = app.path().app_local_data_dir() {
                applog::init(&d.join("logs"));
            }
            update::setup(app.handle());
            #[cfg(windows)]
            if let Some(w) = app.get_webview_window("main") {
                page_clear(&w);
                applog::watch_page(&w);
            }
            calendar::init(app.handle());
            // the window starts hidden: started with Windows (--tray) it stays in the tray
            if !calendar::tray::started_to_tray() {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.show();
                }
            }
            let _ = app;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_status,
            save_pdf,
            probe_media,
            prepare_media,
            media_thumbnails,
            media_waveform,
            vdec_frame,
            vdec_close,
            decode_raw,
            decode_image,
            encode_image,
            encode_heic,
            encode_sequence,
            clipboard_read,
            clipboard_mark,
            clipboard_seq,
            clipboard_write_image,
            clipboard_write_files,
            ml::ml_open,
            ml::ml_run,
            ml::ml_close,
            write_text_file,
            read_text_file,
            list_files,
            remove_file,
            replace_file,
            find_files,
            write_binary_file,
            micfx_mics,
            micfx_status,
            micfx_set,
            micfx_push,
            micfx_gain,
            download_file,
            download_cancel,
            files_exist,
            reveal_in_explorer,
            open_path,
            export_start,
            export_cancel,
            render_still,
            detect_silences,
            repair_media,
            extract_frame,
            list_fonts,
            font_bytes,
            capture_devices,
            capture_windows,
            capture_camera_modes,
            capture_audio,
            capture_gain,
            capture_start,
            capture_stop,
            capture_poll,
            capture_frame,
            capture_view,
            capture_idle,
            capture_hud,
            capture_avatar,
            capture_avatar_socket,
            capture_place,
            capture_switch,
            stream_key_set,
            stream_keys,
            open_url,
            grab::grab_tools,
            grab::grab_scan,
            grab::grab_get,
            grab::grab_fetch,
            grab::grab_ytdlp,
            grab::grab_ytdlp_json,
            grab::grab_cancel,
            grab::grab_pause,
            grab::grab_read,
            grab::grab_set_ytdlp,
            grab::grab_dir_size,
            grab::grab_move_dir,
            grab::grab_move_stop,
            mcp::mcp_start,
            mcp::mcp_stop,
            mcp::mcp_info,
            mcp::mcp_result,
            mcp::mcp_window_shot,
            convert::convert_start,
            convert::convert_cancel,
            voice_live::voice_live_start,
            voice_live::voice_live_set,
            voice_live::voice_live_stop,
            voice_live::voice_live_state,
            convert::convert_free_path,
            convert::convert_expand,
            convert::convert_temp_dir,
            convert::convert_drop_temp,
            convert::convert_frame,
            browser::browser_resolve,
            browser::browser_session_load,
            browser::browser_session_save,
            browser::browser_permission_forget,
            browser::browser_permissions_list,
            browser::adblock::browser_adblock_state,
            browser::adblock::browser_adblock_set,
            browser::adblock::browser_adblock_site,
            browser::adblock::browser_adblock_update,
            browser::data::browser_history_add,
            browser::data::browser_history_list,
            browser::data::browser_history_suggest,
            browser::data::browser_top_sites,
            browser::data::browser_history_delete,
            browser::data::browser_history_clear,
            browser::data::browser_bookmarks_load,
            browser::data::browser_bookmarks_save,
            browser::data::browser_bookmarks_sources,
            browser::data::browser_bookmarks_import,
            browser::data::browser_bookmarks_export,
            browser::tabs_in::browser_tabs_sources,
            browser::tabs_in::browser_tabs_import,
            llm::llm_models,
            llm::llm_chat,
            llm::llm_stream,
            llm::llm_cancel,
            assistant::assistant_chats,
            assistant::assistant_chat_load,
            assistant::assistant_chat_save,
            assistant::assistant_chat_delete,
            assistant::assistant_pick_tab,
            assistant::models::assistant_voice_models,
            assistant::models::assistant_voice_model_fetch,
            assistant::models::assistant_voice_model_pause,
            assistant::models::assistant_voice_model_cancel,
            assistant::models::assistant_voice_model_remove,
            assistant::whisper::assistant_voice_start,
            assistant::whisper::assistant_voice_stop,
            assistant::whisper::assistant_voice_unload,
            assistant::rules::assistant_judge,
            assistant::rules::assistant_judge_pc,
            assistant::fs::assistant_fs_stat,
            assistant::fs::assistant_fs_list,
            assistant::fs::assistant_fs_read,
            assistant::fs::assistant_fs_picture,
            assistant::fs::assistant_fs_search,
            assistant::fs::assistant_fs_write,
            assistant::fs::assistant_fs_lines,
            assistant::fs::assistant_fs_outline,
            assistant::fs::assistant_fs_edit,
            assistant::fs::assistant_fs_move,
            assistant::fs::assistant_fs_mkdir,
            assistant::fs::assistant_fs_trash,
            assistant::fs::assistant_fs_places,
            assistant::win::assistant_open,
            assistant::win::assistant_apps,
            assistant::win::assistant_app_open,
            assistant::win::assistant_windows,
            assistant::win::assistant_window_facts,
            assistant::win::assistant_window,
            assistant::win::assistant_screen_shot,
            assistant::win::assistant_ui_tree,
            assistant::watch::assistant_watch_events,
            assistant::watch::assistant_screen_change,
            assistant::watch::assistant_ui_has,
            assistant::win::assistant_ui_facts,
            assistant::win::assistant_ui_act,
            assistant::win::assistant_point_facts,
            assistant::win::assistant_here_facts,
            assistant::win::assistant_here,
            assistant::hands::assistant_hands,
            assistant::hands::assistant_hands_idle,
            assistant::overlay::assistant_overlay,
            assistant::overlay::assistant_overlay_ready,
            assistant::win::assistant_mouse,
            assistant::win::assistant_clipboard,
            assistant::win::assistant_processes,
            assistant::win::assistant_process_stop,
            assistant::win::assistant_system_info,
            assistant::win::assistant_volume,
            assistant::win::assistant_notify,
            assistant::shell::assistant_shell_run,
            assistant::rules::assistant_page_note,
            llm::translate_ms,
            llm::translate_google,
            llm::fetch_image,
            browser::cmd::browser_options,
            browser::cmd::browser_clear_data,
            browser::cmd::browser_clear_site,
            browser::cmd::browser_sleep,
            browser::cmd::browser_nav_history,
            browser::cmd::browser_nav_go,
            browser::cmd::browser_new_tab,
            browser::cmd::browser_close_tab,
            browser::cmd::browser_show,
            browser::cmd::browser_bounds,
            browser::cmd::browser_navigate,
            browser::cmd::browser_back,
            browser::cmd::browser_forward,
            browser::cmd::browser_reload,
            browser::cmd::browser_stop,
            browser::cmd::browser_zoom,
            browser::cmd::browser_mute,
            browser::cmd::browser_find,
            browser::cmd::browser_print,
            browser::cmd::browser_pdf,
            browser::cmd::browser_devtools,
            browser::cmd::browser_focus,
            browser::cmd::browser_fullscreen,
            browser::cmd::browser_permission,
            browser::cmd::browser_cert,
            browser::cmd::browser_download,
            browser::cmd::browser_capture,
            browser::cmd::browser_load,
            browser::cmd::browser_ext_list,
            browser::cmd::browser_ext_install,
            browser::cmd::browser_ext_enable,
            browser::cmd::browser_ext_remove,
            browser::cmd::browser_menu_labels,
            browser::cmd::browser_shot,
            browser::cmd::browser_read,
            browser::cmd::browser_eval,
            browser::cmd::browser_input,
            browser::cmd::browser_clip,
            browser::browser_fetch_image,
            browser::browser_save_png,
            applog::log_write,
            applog::log_read,
            applog::log_info,
            applog::log_clear,
            calendar::calendar_state,
            calendar::calendar_list,
            calendar::calendar_add,
            calendar::calendar_update,
            calendar::calendar_done,
            calendar::calendar_delete,
            calendar::calendar_restore,
            calendar::calendar_settings,
            calendar::calendar_calendars,
            calendar::calendar_texts,
            calendar::calendar_missed_clear,
            calendar::calendar_bin,
            calendar::calendar_purge,
            calendar::calendar_undo,
            calendar::calendar_parse,
            calendar::calendar_free,
            calendar::quick::calendar_quick_open,
            calendar::quick::calendar_quick_close,
            calendar::quick::calendar_quick_ask,
            calendar::calendar_to_tray,
            calendar::focus::calendar_focus,
            calendar::focus::calendar_focus_state,
            calendar::widget::calendar_widget,
            calendar::widget::calendar_widget_place,
            calendar::widget::calendar_show,
            calendar::ics::calendar_export,
            calendar::ics::calendar_import,
            calendar::ics::calendar_subscribe,
            calendar::ics::calendar_sub_refresh,
            calendar::store::calendar_backups,
            calendar::store::calendar_backup_restore,
            calendar::tray::calendar_autostart,
            update::update_info,
            update::update_check,
            update::update_download,
            update::update_cancel,
            update::update_install
        ])
        .build(tauri::generate_context!())
        .expect("error while running NekoVideo")
        .run(|app, event| match event {
            // the Player's and the Assistant's widgets (windows of their own) do not outlive the main one
            tauri::RunEvent::WindowEvent { label, event: tauri::WindowEvent::Destroyed, .. } if label == "main" => {
                for l in ["music-widget", "assistant-widget", calendar::quick::LABEL, calendar::widget::LABEL] {
                    if let Some(w) = app.get_webview_window(l) {
                        let _ = w.destroy();
                    }
                }
                // the Assistant's layer over the screen, one window for each monitor
                for (l, w) in app.webview_windows() {
                    if l.starts_with(assistant::overlay::PREFIX) {
                        let _ = w.destroy();
                    }
                }
            }
            // WebView2 places a page's own pop-ups (a select's list) from where it last knew the window to be
            tauri::RunEvent::WindowEvent { label, event: tauri::WindowEvent::Moved(_), .. } if label == "main" => {
                browser::parent_moved(app);
            }
            tauri::RunEvent::Exit => shutdown(app),
            _ => {}
        });
}
