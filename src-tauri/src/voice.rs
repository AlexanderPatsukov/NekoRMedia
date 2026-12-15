//! The Voice tab's native side: the voice engine (a Python process with Applio's RVC code, set up on first use),
//! the library of voices, and re-voicing a file.
//!
//! Everything the tab downloads lives in one folder, `<exe folder>\voice` (or the app's data folder when the exe's
//! folder can't be written, or a folder the user chose): `engine\` (uv, Python, the venv, Applio, base models and
//! every cache the tools would otherwise put on C:), `voices\<name>\` and `tmp\`. The engine listens on 127.0.0.1 at a
//! random port with a random token and ends with the app (it watches our process on Windows, its stdin pipe
//! elsewhere, and Exit stops it too).
use crate::{ffmpeg, files, media};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

// ------------------------------------------------------------ what the engine is made of

/// uv (it installs Python and the packages) comes as the PyPI wheel, whose size and hash PyPI publishes.
const UV_WHEEL: &str = "https://files.pythonhosted.org/packages/c6/3b/0c1e2fe29bb0d87f6ba80b278c70f1d6b773646b548c56e8c99c5e48ac4c/uv-0.13.15-py3-none-win_amd64.whl";
const UV_SIZE: u64 = 16_156_297;
const UV_SHA256: &str = "6183584b554ee33119f58fde4fb7b30bbabc31515a8b4f6bcc7933dc9810c97b";
pub(crate) const PYTHON: &str = "3.12";
/// Applio (MIT), pinned: its RVC inference, training and its requirements-engine.txt
const APPLIO_COMMIT: &str = "a8e5ad43c4c47f6251b696740bb4c1e64410a65d";
pub(crate) const TORCH_CUDA: &str = "https://download.pytorch.org/whl/cu128";
pub(crate) const TORCH_CPU: &str = "https://download.pytorch.org/whl/cpu";
const SEPARATOR: &str = "audio-separator==0.49.1";
const SERVER: &str = include_str!("../voice/nv_voice.py");
const EXTRA_REQ: &str = include_str!("../voice/requirements.txt");

struct Asset {
    url: &'static str,
    /// relative to engine\
    dest: &'static str,
    /// published by the source; None: written into the manifest at download (the host gives none in advance)
    sha256: Option<&'static str>,
}

const ASSETS: &[Asset] = &[
    Asset { url: "https://huggingface.co/lj1995/VoiceConversionWebUI/resolve/main/rmvpe.pt", dest: "applio/rvc/models/predictors/rmvpe.pt", sha256: None },
    // Applio loads ContentVec in the transformers layout, which only its own repository has
    Asset { url: "https://huggingface.co/IAHispano/Applio/resolve/main/Resources/embedders/contentvec/pytorch_model.bin", dest: "applio/rvc/models/embedders/contentvec/pytorch_model.bin", sha256: None },
    Asset { url: "https://huggingface.co/IAHispano/Applio/resolve/main/Resources/embedders/contentvec/config.json", dest: "applio/rvc/models/embedders/contentvec/config.json", sha256: None },
    // vocals from music: the Roformer audio-separator uses by default; hashes from its model-checksums.json
    Asset {
        url: "https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/model_bs_roformer_ep_317_sdr_12.9755.ckpt",
        dest: "models/separator/model_bs_roformer_ep_317_sdr_12.9755.ckpt",
        sha256: Some("5b84f37e8d444c8cb30c79d77f613a41c05868ff9c9ac6c7049c00aefae115aa"),
    },
    Asset {
        url: "https://raw.githubusercontent.com/TRvlvr/application_data/main/mdx_model_data/mdx_c_configs/model_bs_roformer_ep_317_sdr_12.9755.yaml",
        dest: "models/separator/model_bs_roformer_ep_317_sdr_12.9755.yaml",
        sha256: Some("2bfdd16c656bd9519aba757cc4f8834b7ede675eb1e00ec4772d74ae1c41af7f"),
    },
];

/// What the installed engine takes on disk, roughly (the tab shows it before asking)
pub const ENGINE_BYTES: u64 = 3_800_000_000;

// ------------------------------------------------------------ the folder

fn exe_dir() -> Option<PathBuf> {
    std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf))
}

fn writable(dir: &Path) -> bool {
    if std::fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(format!(".nv_write_{}", std::process::id()));
    let ok = std::fs::write(&probe, b"x").is_ok();
    let _ = std::fs::remove_file(probe);
    ok
}

fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_local_data_dir().map_err(err)
}

/// (the voice folder, whether it fell back to the data folder because the exe's folder can't be written)
fn root(app: &AppHandle) -> Result<(PathBuf, bool), String> {
    let data = data_dir(app)?;
    if let Ok(s) = std::fs::read_to_string(data.join("voice-path.txt")) {
        let p = PathBuf::from(s.trim());
        if !s.trim().is_empty() {
            return Ok((p, false));
        }
    }
    if let Some(d) = exe_dir() {
        let p = d.join("voice");
        if writable(&p) {
            return Ok((p, false));
        }
    }
    Ok((data.join("voice"), true))
}

pub(crate) fn engine_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(root(app)?.0.join("engine"))
}

pub(crate) fn voices_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(root(app)?.0.join("voices"))
}

/// Where trainings keep their working files (voice\train\<id>\)
pub(crate) fn train_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(root(app)?.0.join("train"))
}

pub(crate) fn tmp_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let d = root(app)?.0.join("tmp");
    std::fs::create_dir_all(&d).map_err(err)?;
    Ok(d)
}

pub(crate) fn python(engine: &Path) -> PathBuf {
    if cfg!(windows) {
        engine.join("venv").join("Scripts").join("python.exe")
    } else {
        engine.join("venv").join("bin").join("python")
    }
}

pub(crate) fn installed(engine: &Path) -> bool {
    engine.join("ready.json").is_file() && python(engine).is_file()
}

pub fn dir_size(p: &Path) -> u64 {
    let Ok(md) = std::fs::symlink_metadata(p) else { return 0 };
    if md.is_file() {
        return md.len();
    }
    if !md.is_dir() {
        return 0;
    }
    std::fs::read_dir(p).map(|rd| rd.flatten().map(|e| dir_size(&e.path())).sum()).unwrap_or(0)
}

/// Every place Python, uv, pip, torch and Hugging Face would cache to goes inside the engine folder (nothing on C:).
pub(crate) fn engine_env(cmd: &mut Command, engine: &Path) {
    let cache = engine.join("cache");
    let tmp = engine.join("tmp");
    let _ = std::fs::create_dir_all(&cache);
    let _ = std::fs::create_dir_all(&tmp);
    let pairs: [(&str, PathBuf); 18] = [
        ("UV_CACHE_DIR", cache.join("uv")),
        ("UV_PYTHON_INSTALL_DIR", engine.join("python")),
        ("UV_PYTHON_BIN_DIR", engine.join("python").join("bin")),
        ("UV_TOOL_DIR", cache.join("uv-tools")),
        ("UV_TOOL_BIN_DIR", cache.join("uv-tools").join("bin")),
        ("PIP_CACHE_DIR", cache.join("pip")),
        ("TORCH_HOME", cache.join("torch")),
        ("HF_HOME", cache.join("hf")),
        ("XDG_CACHE_HOME", cache.clone()),
        ("MPLCONFIGDIR", cache.join("matplotlib")),
        ("NUMBA_CACHE_DIR", cache.join("numba")),
        ("TRITON_CACHE_DIR", cache.join("triton")),
        ("TORCHINDUCTOR_CACHE_DIR", cache.join("inductor")),
        ("TORCH_EXTENSIONS_DIR", cache.join("torch-extensions")),
        // the driver's compiled-kernel cache, else %APPDATA%\NVIDIA\ComputeCache
        ("CUDA_CACHE_PATH", cache.join("cuda")),
        ("APPLIO_LOGS_DIR", engine.join("applio-logs")),
        ("TEMP", tmp.clone()),
        ("TMP", tmp.clone()),
    ];
    for (k, v) in pairs {
        cmd.env(k, v);
    }
    cmd.env("TMPDIR", &tmp)
        .env("UV_NO_CONFIG", "1")
        .env("UV_LINK_MODE", "copy")
        .env("UV_NO_MODIFY_PATH", "1")
        .env("UV_PYTHON_PREFERENCE", "only-managed")
        .env("PYTHONNOUSERSITE", "1")
        .env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONUNBUFFERED", "1")
        .env("TQDM_DISABLE", "1");
    // the separator reads and writes sound through pydub, which looks for ffmpeg on PATH
    let mut path: Vec<PathBuf> = Vec::new();
    if let Some(d) = ffmpeg::ffmpeg_path().and_then(|p| p.parent().map(Path::to_path_buf)) {
        path.push(d);
    }
    path.push(python(engine).parent().map(Path::to_path_buf).unwrap_or_default());
    if let Some(p) = std::env::var_os("PATH") {
        path.extend(std::env::split_paths(&p));
    }
    if let Ok(p) = std::env::join_paths(path) {
        cmd.env("PATH", p);
    }
}

pub(crate) fn hidden(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let _ = cmd;
}

// ------------------------------------------------------------ hashes and archives

/// sha256 of a file with the tool the OS already has (certutil on Windows), so no hashing crate is added.
fn sha256(path: &Path) -> Result<String, String> {
    let out = if cfg!(windows) {
        let mut c = Command::new("certutil");
        c.arg("-hashfile").arg(path).arg("SHA256");
        hidden(&mut c);
        c.output()
    } else {
        Command::new("sha256sum").arg(path).output()
    }
    .map_err(|e| format!("sha256: {e}"))?;
    let text = String::from_utf8_lossy(&out.stdout);
    // certutil: a header line, then the hex (older versions with spaces); sha256sum: "<hex>  <file>"
    text.lines()
        .map(|l| l.split_whitespace().take(if cfg!(windows) { 32 } else { 1 }).collect::<String>().to_ascii_lowercase())
        .find(|h| h.len() == 64 && h.chars().all(|c| c.is_ascii_hexdigit()))
        .ok_or_else(|| format!("sha256: no hash for {}", path.display()))
}

/// Unpacks a .zip (Windows 10+ has bsdtar as tar.exe; elsewhere unzip).
pub(crate) fn unzip(zip: &Path, to: &Path) -> Result<(), String> {
    std::fs::create_dir_all(to).map_err(err)?;
    let mut c = if cfg!(windows) {
        let mut c = Command::new("tar");
        c.arg("-xf").arg(zip).arg("-C").arg(to);
        c
    } else {
        let mut c = Command::new("unzip");
        c.arg("-q").arg("-o").arg(zip).arg("-d").arg(to);
        c
    };
    hidden(&mut c);
    let out = c.stdin(Stdio::null()).output().map_err(|e| format!("unpack: {e}"))?;
    if !out.status.success() {
        return Err(format!("badArchive: {}", String::from_utf8_lossy(&out.stderr).trim()));
    }
    Ok(())
}

fn is_zip(p: &Path) -> bool {
    let mut b = [0u8; 4];
    std::fs::File::open(p).and_then(|mut f| f.read_exact(&mut b)).is_ok() && b == *b"PK\x03\x04"
}

pub(crate) fn walk(dir: &Path, out: &mut Vec<PathBuf>, depth: u32) {
    if depth > 8 {
        return;
    }
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        if p.is_dir() {
            // macOS zips carry a __MACOSX copy of every file
            if p.file_name().is_some_and(|n| n == "__MACOSX") {
                continue;
            }
            walk(&p, out, depth + 1);
        } else {
            out.push(p);
        }
    }
}

fn ext(p: &Path) -> String {
    p.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default()
}

pub(crate) fn size(p: &Path) -> u64 {
    std::fs::metadata(p).map(|m| m.len()).unwrap_or(0)
}

#[derive(Debug, Default, PartialEq)]
pub struct Found {
    pub model: Option<PathBuf>,
    pub index: Option<PathBuf>,
    pub sample: Option<PathBuf>,
    pub cover: Option<PathBuf>,
}

/// A training checkpoint or a pretrained base, not a finished voice: G_2333.pth, D_2333.pth, f0G40k.pth…
fn not_a_voice(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    let stem = n.trim_end_matches(".pth");
    let numbered = |p: &str| stem.strip_prefix(p).is_some_and(|r| !r.is_empty() && r.chars().all(|c| c.is_ascii_digit()));
    numbered("g_") || numbered("d_") || stem.starts_with("f0g") || stem.starts_with("f0d") || stem == "g_latest" || stem == "d_latest"
}

/// Finds a voice's files in what an archive or folder held, at any depth.
pub fn find_voice(files: &[PathBuf]) -> Found {
    let mut f = Found::default();
    let name = |p: &PathBuf| p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let pick = |exts: &[&str], skip: &dyn Fn(&PathBuf) -> bool| files.iter().filter(|p| exts.contains(&ext(p).as_str()) && !skip(p)).max_by_key(|p| size(p)).cloned();
    // a finished RVC voice is ~50 MB; a 400 MB G_ file is a checkpoint to train on, not to speak with
    f.model = pick(&["pth"], &|p| not_a_voice(&name(p)) || size(p) < 100_000).or_else(|| pick(&["onnx"], &|p| size(p) < 100_000));
    // the "added_" index is the one RVC searches; "trained_" is an intermediate file
    f.index = files
        .iter()
        .filter(|p| ext(p) == "index")
        .max_by_key(|p| (name(p).to_ascii_lowercase().starts_with("added"), !name(p).to_ascii_lowercase().starts_with("trained"), size(p)))
        .cloned();
    f.sample = pick(&["wav", "mp3", "flac", "ogg", "m4a"], &|_| false);
    f.cover = pick(&["png", "jpg", "jpeg", "webp"], &|_| false);
    f
}

/// A file or folder name from a voice name: no characters Windows refuses, never empty.
pub fn safe_name(s: &str) -> String {
    let t: String = s.chars().map(|c| if "<>:\"/\\|?*".contains(c) || c.is_control() { '_' } else { c }).collect();
    let t = t.trim().trim_end_matches('.').trim().to_string();
    if t.is_empty() {
        "voice".into()
    } else {
        t.chars().take(80).collect()
    }
}

/// The name a voice gets from its model file: "Megumin_e300_s4200.pth" → "Megumin".
pub fn voice_name(stem: &str) -> String {
    let mut parts: Vec<&str> = stem.split(['_', '-']).collect();
    while parts.len() > 1 {
        let last = parts[parts.len() - 1].to_ascii_lowercase();
        let tail = |p: &str| last.strip_prefix(p).is_some_and(|r| !r.is_empty() && r.chars().all(|c| c.is_ascii_digit()));
        if tail("e") || tail("s") || last == "rvc" || last == "v2" || last == "model" || last == "40k" || last == "48k" || last == "32k" {
            parts.pop();
        } else {
            break;
        }
    }
    let n = parts.join(" ").trim().to_string();
    if n.is_empty() {
        stem.to_string()
    } else {
        n
    }
}

// ------------------------------------------------------------ install

#[derive(Clone, Serialize)]
pub(crate) struct InstallProgress {
    /// uv, python, code, models, packages, check
    pub step: &'static str,
    /// 0..1 for the whole install
    pub p: f64,
    pub detail: String,
}

pub(crate) static INSTALL_CANCEL: AtomicBool = AtomicBool::new(false);
pub(crate) static INSTALLING: AtomicBool = AtomicBool::new(false);
static INSTALL_PID: Mutex<Option<u32>> = Mutex::new(None);

pub(crate) fn kill(pid: u32) {
    #[cfg(windows)]
    {
        let mut c = Command::new("taskkill");
        c.args(["/PID", &pid.to_string(), "/T", "/F"]).stdout(Stdio::null()).stderr(Stdio::null());
        hidden(&mut c);
        let _ = c.status();
    }
    #[cfg(not(windows))]
    {
        let _ = Command::new("kill").arg(pid.to_string()).status();
    }
}

pub(crate) fn cancelled() -> Result<(), String> {
    if INSTALL_CANCEL.load(Ordering::SeqCst) {
        Err("cancelled".into())
    } else {
        Ok(())
    }
}

/// Runs one install command to its end, its output into install.log; `tick` is called every second while it runs.
pub(crate) fn run_logged(mut cmd: Command, log: &Path, mut tick: impl FnMut()) -> Result<(), String> {
    let mut lf = std::fs::OpenOptions::new().create(true).append(true).open(log).map_err(err)?;
    let _ = writeln!(lf, "\n> {:?}", cmd);
    let out = lf.try_clone().map_err(err)?;
    hidden(&mut cmd);
    let mut child = cmd.stdin(Stdio::null()).stdout(out.try_clone().map_err(err)?).stderr(out).spawn().map_err(|e| format!("{e}"))?;
    *INSTALL_PID.lock().unwrap() = Some(child.id());
    let st = loop {
        if let Some(st) = child.try_wait().map_err(err)? {
            break st;
        }
        if INSTALL_CANCEL.load(Ordering::SeqCst) {
            kill(child.id());
            let _ = child.wait();
            *INSTALL_PID.lock().unwrap() = None;
            return Err("cancelled".into());
        }
        tick();
        std::thread::sleep(Duration::from_millis(1000));
    };
    *INSTALL_PID.lock().unwrap() = None;
    if st.success() {
        Ok(())
    } else {
        Err(format!("failed: {}", tail(log, 12)))
    }
}

/// The last lines of a log, for an error message.
pub(crate) fn tail(log: &Path, n: usize) -> String {
    let s = std::fs::read_to_string(log).unwrap_or_default();
    let lines: Vec<&str> = s.lines().filter(|l| !l.trim().is_empty()).collect();
    lines[lines.len().saturating_sub(n)..].join("\n")
}

/// An install failure as a code the page explains (offline, disk, …) and the detail for the log.
pub(crate) fn install_code(e: &str) -> &'static str {
    let l = e.to_ascii_lowercase();
    if l == "cancelled" {
        "cancelled"
    } else if ["could not resolve", "resolve host", "failed to connect", "could not connect", "dns error", "network", "timed out", "connection"].iter().any(|k| l.contains(k)) {
        "offline"
    } else if l.contains("no space") || l.contains("not enough space") || l.contains("os error 112") {
        "disk"
    } else if l.contains("sha256") || l.contains("hash") {
        "hash"
    } else {
        "failed"
    }
}

fn nvidia() -> Option<(String, String)> {
    let mut c = Command::new("nvidia-smi");
    c.args(["--query-gpu=name,driver_version", "--format=csv,noheader"]);
    hidden(&mut c);
    let out = c.stdin(Stdio::null()).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout);
    let line = s.lines().next()?.trim().to_string();
    let (name, driver) = line.rsplit_once(',')?;
    Some((name.trim().to_string(), driver.trim().to_string()))
}

pub(crate) fn download(url: &str, dest: &Path, size: u64, sha: Option<&str>, progress: impl FnMut(u64, u64)) -> Result<String, String> {
    cancelled()?;
    files::download(url, &dest.to_string_lossy(), size, progress).map_err(|e| format!("{url}: {e}"))?;
    let got = sha256(dest)?;
    if let Some(want) = sha {
        if got != want {
            let _ = std::fs::remove_file(dest);
            return Err(format!("sha256 of {url} is {got}, expected {want}"));
        }
    }
    Ok(got)
}

fn install(app: &AppHandle, gpu: bool) -> Result<Value, String> {
    let engine = engine_dir(app)?;
    std::fs::create_dir_all(&engine).map_err(err)?;
    let log = engine.join("install.log");
    let _ = std::fs::write(&log, format!("NekoRMedia voice engine install, Applio {APPLIO_COMMIT}\n"));
    let emit = |step: &'static str, p: f64, detail: String| {
        let _ = app.emit("voice-install", InstallProgress { step, p, detail });
    };
    let mut manifest: Vec<Value> = Vec::new();

    // 1. uv
    let bin = engine.join("bin");
    let uv = bin.join(if cfg!(windows) { "uv.exe" } else { "uv" });
    if !uv.is_file() {
        emit("uv", 0.0, String::new());
        let whl = engine.join("tmp").join("uv.whl");
        std::fs::create_dir_all(whl.parent().unwrap()).map_err(err)?;
        let sha = download(UV_WHEEL, &whl, UV_SIZE, Some(UV_SHA256), |a, b| emit("uv", 0.01 * a as f64 / b.max(1) as f64, String::new()))?;
        manifest.push(json!({ "file": "bin/uv.exe", "url": UV_WHEEL, "size": UV_SIZE, "sha256": sha }));
        let x = engine.join("tmp").join("uv-wheel");
        unzip(&whl, &x)?;
        let mut all = Vec::new();
        walk(&x, &mut all, 0);
        let found = all.iter().find(|p| p.file_name().is_some_and(|n| n == "uv.exe" || n == "uv")).ok_or("uv: no uv.exe in the wheel")?;
        std::fs::create_dir_all(&bin).map_err(err)?;
        std::fs::rename(found, &uv).or_else(|_| std::fs::copy(found, &uv).map(|_| ())).map_err(err)?;
        let _ = std::fs::remove_dir_all(&x);
        let _ = std::fs::remove_file(&whl);
    }
    let uvc = |args: &[&str]| {
        let mut c = Command::new(&uv);
        c.args(args).current_dir(&engine);
        engine_env(&mut c, &engine);
        c
    };

    // 2. Python and the venv, both inside engine\ (no registry entry, no shim in ~/.local/bin)
    emit("python", 0.01, String::new());
    if !python(&engine).is_file() {
        run_logged(uvc(&["python", "install", PYTHON, "--no-registry", "--no-bin"]), &log, || {})?;
        cancelled()?;
        run_logged(uvc(&["venv", "venv", "--python", PYTHON, "--seed"]), &log, || {})?;
    }

    // 3. Applio's code at the pinned commit
    emit("code", 0.05, String::new());
    let applio = engine.join("applio");
    if !applio.join("core.py").is_file() || std::fs::read_to_string(engine.join("applio.commit")).unwrap_or_default().trim() != APPLIO_COMMIT {
        let zip = engine.join("tmp").join("applio.zip");
        let url = format!("https://codeload.github.com/IAHispano/Applio/zip/{APPLIO_COMMIT}");
        let sha = download(&url, &zip, 0, None, |a, _| emit("code", 0.05 + 0.02 * (a as f64 / 40e6).min(1.0), String::new()))?;
        manifest.push(json!({ "file": "applio", "url": url, "size": size(&zip), "sha256": sha }));
        let x = engine.join("tmp").join("applio-x");
        let _ = std::fs::remove_dir_all(&x);
        unzip(&zip, &x)?;
        let top = std::fs::read_dir(&x).map_err(err)?.flatten().map(|e| e.path()).find(|p| p.join("core.py").is_file()).ok_or("code: no Applio in the archive")?;
        // keep base models already downloaded into the old checkout
        let models = applio.join("rvc").join("models");
        let keep = engine.join("tmp").join("models-keep");
        if models.is_dir() {
            let _ = std::fs::remove_dir_all(&keep);
            let _ = std::fs::rename(&models, &keep);
        }
        let _ = std::fs::remove_dir_all(&applio);
        std::fs::rename(&top, &applio).map_err(err)?;
        if keep.is_dir() {
            let _ = std::fs::remove_dir_all(&models);
            let _ = std::fs::rename(&keep, &models);
        }
        let _ = std::fs::remove_dir_all(&x);
        let _ = std::fs::remove_file(&zip);
        std::fs::write(engine.join("applio.commit"), APPLIO_COMMIT).map_err(err)?;
    }

    // 4. base models
    let n = ASSETS.len() as f64;
    for (i, a) in ASSETS.iter().enumerate() {
        let dest = engine.join(a.dest);
        let base = 0.07 + 0.18 * i as f64 / n;
        if dest.is_file() && size(&dest) > 0 {
            continue;
        }
        let name = dest.file_name().unwrap().to_string_lossy().into_owned();
        let sha = download(a.url, &dest, 0, a.sha256, |got, _| emit("models", base, format!("{name}: {} MB", got / 1_000_000)))?;
        manifest.push(json!({ "file": a.dest, "url": a.url, "size": size(&dest), "sha256": sha }));
    }

    // 5. packages: torch for the card (CUDA 12.8 runs Blackwell, sm_120) or for the CPU, then Applio's list
    emit("packages", 0.25, String::new());
    let req = engine.join("requirements-nv.txt");
    std::fs::write(&req, EXTRA_REQ).map_err(err)?;
    let py = python(&engine).to_string_lossy().into_owned();
    let index = if gpu { TORCH_CUDA } else { TORCH_CPU };
    let cache = engine.join("cache").join("uv");
    let before = dir_size(&cache);
    let mut last = Instant::now();
    let mut tick = || {
        if last.elapsed() >= Duration::from_secs(3) {
            last = Instant::now();
            let got = dir_size(&cache).saturating_sub(before) as f64;
            emit("packages", 0.25 + 0.65 * (got / 3.0e9).min(1.0), format!("{} MB", (got / 1e6) as u64));
        }
    };
    let applio_req = applio.join("requirements-engine.txt").to_string_lossy().into_owned();
    let req_s = req.to_string_lossy().into_owned();
    run_logged(
        uvc(&["pip", "install", "--python", &py, "-r", &applio_req, "-r", &req_s, "--extra-index-url", index, "--index-strategy", "unsafe-best-match"]),
        &log,
        &mut tick,
    )?;
    cancelled()?;
    run_logged(uvc(&["pip", "install", "--python", &py, "--no-deps", SEPARATOR]), &log, &mut tick)?;

    // 6. the engine starts and its torch can use the card
    emit("check", 0.92, String::new());
    write_manifest(&engine, manifest)?;
    stop();
    let h = call(app, "health", json!({}), Duration::from_secs(180))?;
    let ready = json!({ "applio": APPLIO_COMMIT, "gpu": gpu, "health": h, "at": now() });
    std::fs::write(engine.join("ready.json"), serde_json::to_string_pretty(&ready).unwrap()).map_err(err)?;
    let _ = std::fs::remove_dir_all(engine.join("tmp"));
    emit("check", 1.0, String::new());
    Ok(h)
}

fn write_manifest(engine: &Path, add: Vec<Value>) -> Result<(), String> {
    write_manifest_with(engine, add, json!({ "applio": APPLIO_COMMIT, "separator": SEPARATOR, "python": PYTHON }))
}

/// Adds files to engine\manifest.json (one entry per file, a new download replaces the old) and sets `keys` on it;
/// what else it holds (the other part of the engine's entries) stays.
pub(crate) fn write_manifest_with(engine: &Path, add: Vec<Value>, keys: Value) -> Result<(), String> {
    let path = engine.join("manifest.json");
    let mut v = std::fs::read_to_string(&path).ok().and_then(|s| serde_json::from_str::<Value>(&s).ok()).filter(Value::is_object).unwrap_or_else(|| json!({}));
    v["files"] = Value::Array(merge_files(v["files"].as_array().cloned().unwrap_or_default(), add));
    if let (Some(o), Some(k)) = (v.as_object_mut(), keys.as_object()) {
        for (key, val) in k {
            o.insert(key.clone(), val.clone());
        }
    }
    std::fs::write(path, serde_json::to_string_pretty(&v).unwrap()).map_err(err)
}

/// The manifest's file list with `add` in it: a file downloaded again replaces its old entry.
pub fn merge_files(mut old: Vec<Value>, mut add: Vec<Value>) -> Vec<Value> {
    old.retain(|o| !add.iter().any(|a| a["file"] == o["file"]));
    old.append(&mut add);
    old
}

pub(crate) fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct InstallEnd {
    ok: bool,
    code: String,
    error: String,
    health: Value,
}

/// Sets the engine up in the background: "voice-install" events while it works, one "voice-install-end" at the end.
#[tauri::command]
pub fn voice_install(app: AppHandle, gpu: Option<bool>) -> Result<(), String> {
    if INSTALLING.swap(true, Ordering::SeqCst) {
        return Err("busy".into());
    }
    INSTALL_CANCEL.store(false, Ordering::SeqCst);
    let gpu = gpu.unwrap_or_else(|| nvidia().is_some());
    std::thread::spawn(move || {
        let r = install(&app, gpu);
        INSTALLING.store(false, Ordering::SeqCst);
        let end = match r {
            Ok(h) => InstallEnd { ok: true, code: String::new(), error: String::new(), health: h },
            Err(e) => {
                let code = install_code(&e);
                if code != "cancelled" {
                    crate::elog!("voice engine install: {e}");
                }
                InstallEnd { ok: false, code: code.into(), error: e, health: Value::Null }
            }
        };
        let _ = app.emit("voice-install-end", end);
    });
    Ok(())
}

#[tauri::command]
pub fn voice_install_cancel() {
    INSTALL_CANCEL.store(true, Ordering::SeqCst);
    files::cancel_download();
    if let Some(pid) = *INSTALL_PID.lock().unwrap() {
        kill(pid);
    }
}

#[tauri::command]
pub async fn voice_remove_engine(app: AppHandle) -> Result<(), String> {
    stop();
    let engine = engine_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || if engine.exists() { std::fs::remove_dir_all(&engine).map_err(err) } else { Ok(()) }).await.map_err(err)?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    root: String,
    /// the exe's folder can't be written, so the app's data folder is used
    fallback: bool,
    custom: bool,
    installed: bool,
    installing: bool,
    running: bool,
    engine_bytes: u64,
    voices_bytes: u64,
    need_bytes: u64,
    gpu: String,
    driver: String,
    /// what the installed engine reported (torch, cuda, the card)
    health: Value,
}

#[tauri::command]
pub async fn voice_info(app: AppHandle) -> Result<Info, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (r, fallback) = root(&app)?;
        let custom = data_dir(&app)?.join("voice-path.txt").is_file();
        let engine = r.join("engine");
        let (gpu, driver) = nvidia().unwrap_or_default();
        let health = std::fs::read_to_string(engine.join("ready.json")).ok().and_then(|s| serde_json::from_str::<Value>(&s).ok()).map(|v| v["health"].clone()).unwrap_or(Value::Null);
        Ok(Info {
            root: r.to_string_lossy().into_owned(),
            fallback,
            custom,
            installed: installed(&engine),
            installing: INSTALLING.load(Ordering::SeqCst),
            running: ENGINE.running(),
            engine_bytes: dir_size(&engine),
            voices_bytes: dir_size(&r.join("voices")),
            need_bytes: ENGINE_BYTES,
            gpu,
            driver,
            health,
        })
    })
    .await
    .map_err(err)?
}

/// Moves the voice folder (engine and voices) to `to`; "" goes back to the default place.
#[tauri::command]
pub async fn voice_set_root(app: AppHandle, to: String) -> Result<String, String> {
    if INSTALLING.load(Ordering::SeqCst) {
        return Err("busy".into());
    }
    stop();
    tauri::async_runtime::spawn_blocking(move || {
        let (from, _) = root(&app)?;
        let file = data_dir(&app)?.join("voice-path.txt");
        let to_p = if to.trim().is_empty() {
            let _ = std::fs::remove_file(&file);
            root(&app)?.0
        } else {
            PathBuf::from(to.trim()).join("voice")
        };
        if to_p != from && from.exists() {
            if to_p.exists() && std::fs::read_dir(&to_p).map(|mut d| d.next().is_some()).unwrap_or(false) {
                return Err(format!("notEmpty: {}", to_p.display()));
            }
            if let Some(parent) = to_p.parent() {
                std::fs::create_dir_all(parent).map_err(err)?;
            }
            let _ = std::fs::remove_dir(&to_p);
            // a move within a disk is a rename; across disks, a copy and then the old folder goes
            if std::fs::rename(&from, &to_p).is_err() {
                copy_dir(&from, &to_p).map_err(|e| format!("copy: {e}"))?;
                std::fs::remove_dir_all(&from).map_err(err)?;
            }
        }
        if !to.trim().is_empty() {
            std::fs::create_dir_all(file.parent().unwrap()).map_err(err)?;
            std::fs::write(&file, to_p.to_string_lossy().as_bytes()).map_err(err)?;
        }
        Ok(to_p.to_string_lossy().into_owned())
    })
    .await
    .map_err(err)?
}

fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for e in std::fs::read_dir(from)?.flatten() {
        let p = e.path();
        let t = to.join(e.file_name());
        if p.is_dir() {
            copy_dir(&p, &t)?;
        } else {
            std::fs::copy(&p, &t)?;
        }
    }
    Ok(())
}

// ------------------------------------------------------------ the engine process

pub(crate) struct Engine {
    child: Child,
    /// held open: the engine quits when it closes (when we end, even by a crash)
    _stdin: ChildStdin,
    port: u16,
    token: String,
}

/// One engine process: the running one, and whether it was already started again once after it died.
pub(crate) struct Slot {
    eng: Mutex<Option<Engine>>,
    restarted: AtomicBool,
}

impl Slot {
    pub(crate) const fn new() -> Self {
        Slot { eng: Mutex::new(None), restarted: AtomicBool::new(false) }
    }

    pub(crate) fn running(&self) -> bool {
        self.eng.lock().unwrap().is_some()
    }

    /// Where it listens, if it runs.
    pub(crate) fn addr(&self) -> Option<(u16, String)> {
        self.eng.lock().unwrap().as_ref().map(|e| (e.port, e.token.clone()))
    }

    /// Stops it (asks first, then ends it).
    pub(crate) fn stop(&self) {
        if let Some(mut e) = self.eng.lock().unwrap().take() {
            let _ = post(e.port, &e.token, "shutdown", &json!({}), Duration::from_secs(2));
            for _ in 0..20 {
                if e.child.try_wait().ok().flatten().is_some() {
                    return;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            let _ = e.child.kill();
            let _ = e.child.wait();
        }
    }

    /// Calls it, starting it if needed; if it died, it is started again once and that is logged.
    pub(crate) fn call(&self, spawn: impl Fn() -> Result<Engine, String>, cmd: &str, args: &Value, timeout: Duration) -> Result<Value, String> {
        for attempt in 0..2 {
            let (port, tok) = {
                let mut g = self.eng.lock().unwrap();
                let ended = g.as_mut().and_then(|e| e.child.try_wait().ok().flatten());
                if let Some(code) = ended {
                    *g = None;
                    if self.restarted.swap(true, Ordering::SeqCst) {
                        return Err(format!("engineDied: {code}"));
                    }
                    crate::elog!("voice engine ended ({code}); starting it again");
                }
                if g.is_none() {
                    *g = Some(spawn()?);
                }
                let e = g.as_ref().unwrap();
                (e.port, e.token.clone())
            };
            match post(port, &tok, cmd, args, timeout) {
                Err(e) if attempt == 0 && e.starts_with("connect") => {
                    // it may have just died: the next round sees that and starts it once more
                    std::thread::sleep(Duration::from_millis(300));
                    continue;
                }
                r => return r,
            }
        }
        Err("engineDied".into())
    }

    #[cfg(test)]
    fn put(&self, e: Engine) {
        *self.eng.lock().unwrap() = Some(e);
    }
}

static ENGINE: Slot = Slot::new();

/// Which engine a voice runs on: RVC voices on Applio's, instant clones on Seed-VC's (its own process and venv).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Which {
    Main,
    Seed,
}

pub fn which_kind(kind: &str) -> Which {
    if kind == "instant" {
        Which::Seed
    } else {
        Which::Main
    }
}

/// The engine for the voice in `dir` (by the kind in its voice.json).
pub(crate) fn which(dir: &Path) -> Which {
    which_kind(&std::fs::read_to_string(dir.join("voice.json")).ok().and_then(|s| serde_json::from_str::<Meta>(&s).ok()).map(|m| m.kind).unwrap_or_default())
}

pub(crate) fn token() -> String {
    use std::hash::{BuildHasher, Hasher};
    // RandomState is seeded from the OS per instance: enough for a key that only guards 127.0.0.1
    (0..2)
        .map(|i| {
            let mut h = std::collections::hash_map::RandomState::new().build_hasher();
            h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0) + i);
            h.write_u32(std::process::id());
            format!("{:016x}", h.finish())
        })
        .collect()
}

fn spawn(app: &AppHandle) -> Result<Engine, String> {
    spawn_in(&engine_dir(app)?)
}

fn spawn_in(engine: &Path) -> Result<Engine, String> {
    let py = python(engine);
    if !py.is_file() {
        return Err("noEngine".into());
    }
    let script = engine.join("nv_voice.py");
    std::fs::write(&script, SERVER).map_err(err)?;
    spawn_script(&py, &script, &engine.join("applio"), &engine.join("engine.log"), |c| engine_env(c, engine))
}

/// Starts a server script with `py` in `cwd` (`env` sets its environment) and waits for its "NV_READY <port>"; its
/// output goes to `log` (the last run's to <log>.old).
pub(crate) fn spawn_script(py: &Path, script: &Path, cwd: &Path, log: &Path, env: impl FnOnce(&mut Command)) -> Result<Engine, String> {
    let _ = std::fs::rename(log, log.with_extension("old.log"));
    let tok = token();
    let mut c = Command::new(py);
    c.arg("-u").arg(script).args(["--port", "0", "--token", &tok]).current_dir(cwd);
    // on Windows the engine watches our process rather than its stdin (see watch_parent in nv_voice.py)
    c.env("NV_PARENT_PID", std::process::id().to_string());
    env(&mut c);
    hidden(&mut c);
    let lf = std::fs::File::create(log).map_err(err)?;
    let mut child = c.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(lf).spawn().map_err(|e| format!("engine: {e}"))?;
    let stdin = child.stdin.take().unwrap();
    let mut out = BufReader::new(child.stdout.take().unwrap());
    let (tx, rx) = std::sync::mpsc::channel();
    let log2 = log.to_path_buf();
    std::thread::spawn(move || {
        let mut line = String::new();
        let mut sent = false;
        let mut lf = std::fs::OpenOptions::new().append(true).open(&log2).ok();
        while out.read_line(&mut line).map(|n| n > 0).unwrap_or(false) {
            if !sent {
                if let Some(p) = line.trim().strip_prefix("NV_READY ") {
                    let _ = tx.send(p.trim().parse::<u16>().unwrap_or(0));
                    sent = true;
                }
            }
            if let Some(f) = lf.as_mut() {
                let _ = f.write_all(line.as_bytes());
            }
            line.clear();
        }
    });
    let port = match rx.recv_timeout(Duration::from_secs(90)) {
        Ok(p) if p > 0 => p,
        _ => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("the engine did not start: {}", tail(log, 8)));
        }
    };
    Ok(Engine { child, _stdin: stdin, port, token: tok })
}

/// Stops the engines (and any install), for Exit and before the folder moves or goes.
pub fn stop() {
    ENGINE.stop();
    crate::voice_seed::stop();
}

/// A file is being re-voiced
pub(crate) fn busy_files() -> bool {
    !file_jobs().lock().unwrap().is_empty()
}

pub fn cancel_all() {
    crate::voice_live::halt();
    voice_install_cancel();
    crate::voice_seed::clone_cancel_all();
    crate::voice_train::cancel_all();
    for j in file_jobs().lock().unwrap().values() {
        j.cancel.store(true, Ordering::SeqCst);
        if let Some(pid) = *j.pid.lock().unwrap() {
            kill(pid);
        }
    }
    stop();
}

/// One request to the engine over plain HTTP/1.0 (it answers and closes), so no HTTP crate is needed.
pub(crate) fn post(port: u16, token: &str, cmd: &str, body: &Value, timeout: Duration) -> Result<Value, String> {
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let mut s = std::net::TcpStream::connect_timeout(&addr, Duration::from_secs(3)).map_err(|e| format!("connect: {e}"))?;
    s.set_read_timeout(Some(timeout)).map_err(err)?;
    let data = serde_json::to_vec(body).map_err(err)?;
    let head = format!("POST /{cmd} HTTP/1.0\r\nHost: 127.0.0.1\r\nX-Token: {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n", data.len());
    s.write_all(head.as_bytes()).and_then(|_| s.write_all(&data)).map_err(|e| format!("connect: {e}"))?;
    let mut buf = Vec::new();
    s.read_to_end(&mut buf).map_err(|e| format!("read: {e}"))?;
    let text = String::from_utf8_lossy(&buf);
    let (head, body) = text.split_once("\r\n\r\n").ok_or("connect: no answer")?;
    let code: u16 = head.split_whitespace().nth(1).and_then(|c| c.parse().ok()).unwrap_or(0);
    let v: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    if code == 200 {
        Ok(v)
    } else {
        Err(v["error"].as_str().map(str::to_string).unwrap_or_else(|| format!("engine answered {code}")))
    }
}

/// Calls the RVC engine, starting it if needed.
fn call(app: &AppHandle, cmd: &str, args: Value, timeout: Duration) -> Result<Value, String> {
    ENGINE.call(|| spawn(app), cmd, &args, timeout)
}

/// A call into an engine for the rest of the app (the live voice), starting it if needed.
pub(crate) fn engine_call(app: &AppHandle, which: Which, cmd: &str, args: Value, timeout: Duration) -> Result<Value, String> {
    match which {
        Which::Main => call(app, cmd, args, timeout),
        Which::Seed => crate::voice_seed::call(app, cmd, args, timeout),
    }
}

/// Where an engine listens, if it runs.
pub(crate) fn engine_addr(which: Which) -> Option<(u16, String)> {
    match which {
        Which::Main => ENGINE.addr(),
        Which::Seed => crate::voice_seed::addr(),
    }
}

/// One binary request (raw bytes both ways, for blocks of sound); the answer's body and its headers (names lower-case).
pub(crate) fn post_raw(port: u16, token: &str, cmd: &str, body: &[u8], timeout: Duration) -> Result<(Vec<u8>, HashMap<String, String>), String> {
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let mut s = std::net::TcpStream::connect_timeout(&addr, Duration::from_secs(2)).map_err(|e| format!("connect: {e}"))?;
    // the block is written in one go and waited on: no Nagle delay
    let _ = s.set_nodelay(true);
    s.set_read_timeout(Some(timeout)).map_err(err)?;
    let head = format!("POST /{cmd} HTTP/1.0\r\nHost: 127.0.0.1\r\nX-Token: {token}\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\n\r\n", body.len());
    s.write_all(head.as_bytes()).and_then(|_| s.write_all(body)).map_err(|e| format!("connect: {e}"))?;
    let mut buf = Vec::new();
    s.read_to_end(&mut buf).map_err(|e| format!("read: {e}"))?;
    split_raw(&buf)
}

/// An HTTP answer split into its body and headers; an error answer's JSON message as the error.
pub fn split_raw(buf: &[u8]) -> Result<(Vec<u8>, HashMap<String, String>), String> {
    let at = buf.windows(4).position(|w| w == b"\r\n\r\n").ok_or("connect: no answer")?;
    let head = String::from_utf8_lossy(&buf[..at]);
    let body = buf[at + 4..].to_vec();
    let mut lines = head.lines();
    let code: u16 = lines.next().and_then(|l| l.split_whitespace().nth(1)).and_then(|c| c.parse().ok()).unwrap_or(0);
    let headers = lines.filter_map(|l| l.split_once(':')).map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string())).collect();
    if code == 200 {
        Ok((body, headers))
    } else {
        let v: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        Err(v["error"].as_str().map(str::to_string).unwrap_or_else(|| format!("engine answered {code}")))
    }
}

/// The page's calls into the engine (only those that don't touch files the page names).
#[tauri::command]
pub async fn voice_engine(app: AppHandle, cmd: String, args: Value) -> Result<Value, String> {
    if !["health", "status", "cancel"].contains(&cmd.as_str()) {
        return Err(format!("no command {cmd}"));
    }
    tauri::async_runtime::spawn_blocking(move || call(&app, &cmd, args, Duration::from_secs(120))).await.map_err(err)?
}

// ------------------------------------------------------------ the library

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Meta {
    pub name: String,
    /// rvc, instant, trained
    pub kind: String,
    /// the semitones this voice usually wants (a man's voice into this woman's: +12)
    pub pitch: i32,
    pub source: String,
    pub added: u64,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct VoiceItem {
    id: String,
    dir: String,
    name: String,
    kind: String,
    pitch: i32,
    model: String,
    index: bool,
    sample: Option<String>,
    cover: Option<String>,
    size: u64,
}

pub(crate) fn item(dir: &Path) -> Option<VoiceItem> {
    let meta: Meta = std::fs::read_to_string(dir.join("voice.json")).ok().and_then(|s| serde_json::from_str(&s).ok())?;
    // an instant clone has no model: its recording is what Seed-VC copies
    let model = ["model.pth", "model.onnx", "reference.wav"].iter().map(|n| dir.join(n)).find(|p| p.is_file()).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    let first = |names: &[&str]| names.iter().map(|n| dir.join(n)).find(|p| p.is_file()).map(|p| p.to_string_lossy().into_owned());
    Some(VoiceItem {
        id: dir.file_name()?.to_string_lossy().into_owned(),
        dir: dir.to_string_lossy().into_owned(),
        name: if meta.name.is_empty() { dir.file_name()?.to_string_lossy().into_owned() } else { meta.name },
        kind: if meta.kind.is_empty() { "rvc".into() } else { meta.kind },
        pitch: meta.pitch,
        model,
        index: dir.join("model.index").is_file(),
        sample: first(&["sample.wav", "sample.mp3", "sample.flac", "sample.ogg", "sample.m4a"]),
        cover: first(&["cover.png", "cover.jpg", "cover.jpeg", "cover.webp"]),
        size: dir_size(dir),
    })
}

pub(crate) fn voice_path(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    // an id is one folder name under voices\, never a path
    if id.is_empty() || id.contains(['/', '\\']) || id == "." || id == ".." {
        return Err("bad voice".into());
    }
    let p = voices_dir(app)?.join(id);
    if !p.join("voice.json").is_file() {
        return Err("noVoice".into());
    }
    Ok(p)
}

#[tauri::command]
pub async fn voice_list(app: AppHandle) -> Result<Vec<VoiceItem>, String> {
    let dir = voices_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut v: Vec<(u64, VoiceItem)> = std::fs::read_dir(&dir)
            .map(|rd| {
                rd.flatten()
                    .filter_map(|e| {
                        let added = std::fs::read_to_string(e.path().join("voice.json")).ok().and_then(|s| serde_json::from_str::<Meta>(&s).ok()).map(|m| m.added).unwrap_or(0);
                        item(&e.path()).map(|i| (added, i))
                    })
                    .collect()
            })
            .unwrap_or_default();
        v.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.name.to_lowercase().cmp(&b.1.name.to_lowercase())));
        v.into_iter().map(|(_, i)| i).collect()
    })
    .await
    .map_err(err)
}

/// Makes voices\<name>\ from what was found: the model, its index, a sample and a picture if the archive had them.
fn make_voice(app: &AppHandle, found: &Found, name: &str, source: &str) -> Result<VoiceItem, String> {
    let model = found.model.as_ref().ok_or("noModel")?;
    let root = voices_dir(app)?;
    std::fs::create_dir_all(&root).map_err(err)?;
    let dir = crate::convert::free_path(&root.join(safe_name(name)));
    std::fs::create_dir_all(&dir).map_err(err)?;
    let put = |from: &Path, to: &str| std::fs::copy(from, dir.join(to)).map(|_| ()).map_err(err);
    let r = (|| {
        put(model, &format!("model.{}", ext(model)))?;
        if let Some(i) = &found.index {
            put(i, "model.index")?;
        }
        if let Some(s) = &found.sample {
            put(s, &format!("sample.{}", ext(s)))?;
        }
        if let Some(c) = &found.cover {
            put(c, &format!("cover.{}", ext(c)))?;
        }
        let meta = Meta { name: name.to_string(), kind: "rvc".into(), pitch: 0, source: source.to_string(), added: now() };
        std::fs::write(dir.join("voice.json"), serde_json::to_string_pretty(&meta).unwrap()).map_err(err)
    })();
    if let Err(e) = r {
        let _ = std::fs::remove_dir_all(&dir);
        return Err(e);
    }
    item(&dir).ok_or_else(|| "noModel".into())
}

/// Makes voices\<name>\ for an instant clone from its cleaned recording.
/// A voice from a model trained here: model.pth and its index into voices\<name>\, kind "trained".
pub(crate) fn make_trained(app: &AppHandle, model: &Path, index: Option<&Path>, name: &str) -> Result<VoiceItem, String> {
    let root = voices_dir(app)?;
    std::fs::create_dir_all(&root).map_err(err)?;
    let dir = crate::convert::free_path(&root.join(safe_name(name)));
    std::fs::create_dir_all(&dir).map_err(err)?;
    let r = (|| {
        std::fs::copy(model, dir.join("model.pth")).map_err(err)?;
        if let Some(i) = index {
            std::fs::copy(i, dir.join("model.index")).map_err(err)?;
        }
        let meta = Meta { name: name.to_string(), kind: "trained".into(), pitch: 0, source: "train".into(), added: now() };
        std::fs::write(dir.join("voice.json"), serde_json::to_string_pretty(&meta).unwrap()).map_err(err)
    })();
    if let Err(e) = r {
        let _ = std::fs::remove_dir_all(&dir);
        return Err(e);
    }
    item(&dir).ok_or_else(|| "noModel".into())
}

pub(crate) fn make_instant(app: &AppHandle, reference: &Path, name: &str) -> Result<VoiceItem, String> {
    let root = voices_dir(app)?;
    std::fs::create_dir_all(&root).map_err(err)?;
    let dir = crate::convert::free_path(&root.join(safe_name(name)));
    std::fs::create_dir_all(&dir).map_err(err)?;
    let r = (|| {
        std::fs::copy(reference, dir.join("reference.wav")).map_err(err)?;
        let meta = Meta { name: name.to_string(), kind: "instant".into(), pitch: 0, source: "clone".into(), added: now() };
        std::fs::write(dir.join("voice.json"), serde_json::to_string_pretty(&meta).unwrap()).map_err(err)
    })();
    if let Err(e) = r {
        let _ = std::fs::remove_dir_all(&dir);
        return Err(e);
    }
    item(&dir).ok_or_else(|| "noModel".into())
}

/// Looks through files the user dropped or a download gave: archives are unpacked, folders searched.
fn gather(paths: &[PathBuf], work: &Path) -> Result<Vec<PathBuf>, String> {
    let mut all = Vec::new();
    for (i, p) in paths.iter().enumerate() {
        if p.is_dir() {
            walk(p, &mut all, 0);
        } else if ext(p) == "zip" || (ext(p) != "pth" && is_zip(p) && !torch_file(p)) {
            let to = work.join(format!("x{i}"));
            unzip(p, &to)?;
            let mut inner = Vec::new();
            walk(&to, &mut inner, 0);
            // a zip inside the zip (some uploads are packed twice)
            let nested: Vec<PathBuf> = inner.iter().filter(|q| ext(q) == "zip").cloned().collect();
            all.extend(inner.into_iter().filter(|q| ext(q) != "zip"));
            for (k, z) in nested.iter().enumerate() {
                let to2 = work.join(format!("x{i}_{k}"));
                if unzip(z, &to2).is_ok() {
                    walk(&to2, &mut all, 0);
                }
            }
        } else if p.is_file() {
            all.push(p.clone());
        }
    }
    Ok(all)
}

/// A torch checkpoint is a zip too: its entries end in data.pkl
fn torch_file(p: &Path) -> bool {
    let mut b = vec![0u8; 4096.min(size(p) as usize)];
    std::fs::File::open(p).and_then(|mut f| f.read_exact(&mut b)).is_ok() && String::from_utf8_lossy(&b).contains("data.pkl")
}

fn work_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let d = tmp_dir(app)?.join(format!("add-{}-{}", std::process::id(), now_ns()));
    std::fs::create_dir_all(&d).map_err(err)?;
    Ok(d)
}

pub(crate) fn now_ns() -> u128 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0)
}

fn add_paths(app: &AppHandle, paths: &[PathBuf], name: Option<String>, source: &str) -> Result<VoiceItem, String> {
    let work = work_dir(app)?;
    let r = (|| {
        let all = gather(paths, &work)?;
        let found = find_voice(&all);
        let model = found.model.clone().ok_or("noModel")?;
        let fallback = paths.first().map(|p| p.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default()).unwrap_or_default();
        let from_model = voice_name(&model.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default());
        let name = name.filter(|n| !n.trim().is_empty()).unwrap_or(if from_model.is_empty() { voice_name(&fallback) } else { from_model });
        make_voice(app, &found, name.trim(), source)
    })();
    let _ = std::fs::remove_dir_all(&work);
    r
}

#[tauri::command]
pub async fn voice_add_files(app: AppHandle, paths: Vec<String>, name: Option<String>) -> Result<VoiceItem, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let ps: Vec<PathBuf> = paths.iter().map(PathBuf::from).collect();
        add_paths(&app, &ps, name, "")
    })
    .await
    .map_err(err)?
}

/// A Hugging Face page or blob link → the files to download (direct links stay as they are).
pub fn hf_files(url: &str, listing: Option<&Value>) -> Result<Vec<String>, String> {
    let u = url.trim().split(['?', '#']).next().unwrap_or("").trim_end_matches('/').to_string();
    let Some(rest) = u.strip_prefix("https://huggingface.co/") else { return Ok(vec![u]) };
    let parts: Vec<&str> = rest.split('/').collect();
    // user/repo/blob|resolve/rev/path…
    if parts.len() >= 5 && (parts[2] == "blob" || parts[2] == "resolve") {
        return Ok(vec![format!("https://huggingface.co/{}/{}/resolve/{}", parts[0], parts[1], parts[3..].join("/"))]);
    }
    if parts.len() < 2 || ["datasets", "spaces"].contains(&parts[0]) {
        return Err("badLink".into());
    }
    let Some(listing) = listing else { return Err("needListing".into()) };
    let files: Vec<(String, u64)> = listing["siblings"].as_array().map(|a| a.iter().filter_map(|s| Some((s["rfilename"].as_str()?.to_string(), s["size"].as_u64().unwrap_or(0)))).collect()).unwrap_or_default();
    let base = format!("https://huggingface.co/{}/{}/resolve/main/", parts[0], parts[1]);
    let by = |e: &str| files.iter().filter(|(f, _)| f.to_ascii_lowercase().ends_with(e)).max_by_key(|(_, s)| *s).map(|(f, _)| f.clone());
    let pth = files.iter().filter(|(f, _)| f.to_ascii_lowercase().ends_with(".pth") && !not_a_voice(f.rsplit('/').next().unwrap_or(f))).max_by_key(|(_, s)| *s).map(|(f, _)| f.clone());
    if let Some(p) = pth {
        let mut v = vec![format!("{base}{p}")];
        if let Some(i) = files.iter().filter(|(f, _)| f.ends_with(".index")).max_by_key(|(f, s)| (f.rsplit('/').next().unwrap_or(f).starts_with("added"), *s)).map(|(f, _)| f.clone()) {
            v.push(format!("{base}{i}"));
        }
        return Ok(v);
    }
    if let Some(z) = by(".zip") {
        return Ok(vec![format!("{base}{z}")]);
    }
    if let Some(o) = by(".onnx") {
        return Ok(vec![format!("{base}{o}")]);
    }
    Err("noModel".into())
}

fn url_name(url: &str) -> String {
    let last = url.split(['?', '#']).next().unwrap_or("").rsplit('/').next().unwrap_or("").to_string();
    percent_decode(&last)
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(if b[i] == b'+' { b' ' } else { b[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[derive(Clone, Serialize)]
struct AddProgress {
    file: String,
    received: u64,
}

#[tauri::command]
pub async fn voice_add_url(app: AppHandle, url: String, name: Option<String>) -> Result<VoiceItem, String> {
    let u = url.trim().to_string();
    if !(u.starts_with("https://") || u.starts_with("http://")) || u.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("badLink".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let work = work_dir(&app)?;
        let r = (|| {
            let list = match hf_files(&u, None) {
                Err(e) if e == "needListing" => {
                    let rest = u.trim_start_matches("https://huggingface.co/");
                    let mut p = rest.split('/');
                    let api = format!("https://huggingface.co/api/models/{}/{}?blobs=true", p.next().unwrap_or(""), p.next().unwrap_or(""));
                    let j = work.join("listing.json");
                    files::download(&api, &j.to_string_lossy(), 0, |_, _| {}).map_err(|e| format!("offline: {e}"))?;
                    let v: Value = serde_json::from_str(&std::fs::read_to_string(&j).map_err(err)?).map_err(|_| "badLink")?;
                    hf_files(&u, Some(&v))?
                }
                r => r?,
            };
            let mut got = Vec::new();
            for (i, f) in list.iter().enumerate() {
                let n = safe_name(&url_name(f));
                let dest = work.join(format!("{i}_{n}"));
                files::download(f, &dest.to_string_lossy(), 0, |received, _| {
                    let _ = app.emit("voice-add-progress", AddProgress { file: n.clone(), received });
                })
                .map_err(|e| if e.to_string() == "cancelled" { "cancelled".to_string() } else { format!("download: {e}") })?;
                got.push(dest);
            }
            let fallback = list.first().map(|f| voice_name(&Path::new(&url_name(f)).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default()));
            let name = name.filter(|n| !n.trim().is_empty()).or(fallback.filter(|n| !n.is_empty()));
            add_paths(&app, &got, name, &u)
        })();
        let _ = std::fs::remove_dir_all(&work);
        r
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub fn voice_add_cancel() {
    files::cancel_download();
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    name: Option<String>,
    pitch: Option<i32>,
    /// a picture file to copy in; "" takes the picture away
    cover: Option<String>,
}

#[tauri::command]
pub async fn voice_update(app: AppHandle, id: String, change: Change) -> Result<VoiceItem, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = voice_path(&app, &id)?;
        let mut meta: Meta = std::fs::read_to_string(dir.join("voice.json")).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
        if let Some(n) = change.name.filter(|n| !n.trim().is_empty()) {
            meta.name = n.trim().chars().take(80).collect();
        }
        if let Some(p) = change.pitch {
            meta.pitch = p.clamp(-24, 24);
        }
        if let Some(c) = change.cover {
            for n in ["cover.png", "cover.jpg", "cover.jpeg", "cover.webp"] {
                let _ = std::fs::remove_file(dir.join(n));
            }
            let src = PathBuf::from(&c);
            if !c.is_empty() {
                let e = ext(&src);
                if !["png", "jpg", "jpeg", "webp"].contains(&e.as_str()) {
                    return Err("badPicture".into());
                }
                std::fs::copy(&src, dir.join(format!("cover.{e}"))).map_err(err)?;
            }
        }
        std::fs::write(dir.join("voice.json"), serde_json::to_string_pretty(&meta).unwrap()).map_err(err)?;
        item(&dir).ok_or_else(|| "noVoice".into())
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn voice_delete(app: AppHandle, id: String) -> Result<(), String> {
    let dir = voice_path(&app, &id)?;
    tauri::async_runtime::spawn_blocking(move || std::fs::remove_dir_all(dir).map_err(err)).await.map_err(err)?
}

/// A sample to hear a voice: the one it came with, else a short phrase spoken by Windows and turned into the voice.
#[tauri::command]
pub async fn voice_sample(app: AppHandle, id: String, text: String) -> Result<String, String> {
    let dir = voice_path(&app, &id)?;
    if let Some(s) = item(&dir).and_then(|i| i.sample) {
        return Ok(s);
    }
    tauri::async_runtime::spawn_blocking(move || {
        let tmp = tmp_dir(&app)?;
        let src = tmp.join(format!("tts-{}.wav", now_ns()));
        speak(&text, &src)?;
        let out = dir.join("sample.wav");
        let r = engine_call(&app, which(&dir), "convert_file", json!({ "input": src, "output": out, "voice": dir, "pitch": meta_pitch(&dir) }), Duration::from_secs(600));
        let _ = std::fs::remove_file(&src);
        r?;
        Ok(out.to_string_lossy().into_owned())
    })
    .await
    .map_err(err)?
}

fn meta_pitch(dir: &Path) -> i32 {
    std::fs::read_to_string(dir.join("voice.json")).ok().and_then(|s| serde_json::from_str::<Meta>(&s).ok()).map(|m| m.pitch).unwrap_or(0)
}

/// Windows' own speech (System.Speech, offline) says `text` into a wav.
fn speak(text: &str, to: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        // the text and path go in through the environment, never into the script
        let script = "Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; \
                      $c = [Globalization.CultureInfo]::CurrentUICulture.TwoLetterISOLanguageName; \
                      $v = $s.GetInstalledVoices() | Where-Object { $_.Enabled -and $_.VoiceInfo.Culture.TwoLetterISOLanguageName -eq $env:NV_LANG } | Select-Object -First 1; \
                      if ($v) { $s.SelectVoice($v.VoiceInfo.Name) }; $s.SetOutputToWaveFile($env:NV_OUT); $s.Speak($env:NV_TEXT); $s.Dispose()";
        let lang = if text.chars().any(|c| ('\u{0400}'..='\u{04FF}').contains(&c)) { "ru" } else { "en" };
        let mut c = Command::new("powershell");
        c.args(["-NoProfile", "-NonInteractive", "-Command", script]).env("NV_TEXT", text).env("NV_OUT", to).env("NV_LANG", lang);
        hidden(&mut c);
        let out = c.stdin(Stdio::null()).output().map_err(|e| format!("speech: {e}"))?;
        if !out.status.success() || !to.is_file() {
            return Err(format!("speech: {}", String::from_utf8_lossy(&out.stderr).trim()));
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (text, to);
        Err("noSpeech".into())
    }
}

// ------------------------------------------------------------ re-voicing a file

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FileJob {
    pub input: String,
    pub voice: String,
    pub pitch: i32,
    pub index_rate: f64,
    pub protect: f64,
    pub separate: bool,
    /// the output's folder; "" = next to the input
    pub folder: String,
    /// "голос Мегумин": the output is "<name> (<tag>).<ext>"
    pub tag: String,
}

#[derive(Clone, Serialize)]
struct FileProgress {
    id: String,
    /// extract, separate, convert, mix
    stage: String,
}

#[derive(Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct FileEnd {
    id: String,
    ok: bool,
    cancelled: bool,
    /// noAudio, noEngine, noModel, engineDied, failed
    code: String,
    error: String,
    output: String,
    size: u64,
}

struct Handle {
    cancel: Arc<AtomicBool>,
    pid: Arc<Mutex<Option<u32>>>,
}

fn file_jobs() -> &'static Mutex<HashMap<String, Handle>> {
    static J: OnceLock<Mutex<HashMap<String, Handle>>> = OnceLock::new();
    J.get_or_init(Default::default)
}

/// The output's extension: video keeps its container; sound keeps a format ffmpeg writes, else wav.
pub fn out_ext(input: &Path, video: bool) -> String {
    let e = ext(input);
    if video {
        if ["mp4", "mkv", "mov", "m4v", "webm", "avi"].contains(&e.as_str()) {
            e
        } else {
            "mp4".into()
        }
    } else if ["mp3", "m4a", "ogg", "opus", "flac", "wav"].contains(&e.as_str()) {
        e
    } else if e == "aac" {
        "m4a".into()
    } else {
        "wav".into()
    }
}

fn audio_codec(ext: &str) -> Vec<&'static str> {
    match ext {
        "mp3" | "avi" => vec!["-c:a", "libmp3lame", "-b:a", "192k"],
        "ogg" => vec!["-c:a", "libvorbis", "-q:a", "6"],
        "opus" | "webm" => vec!["-c:a", "libopus", "-b:a", "160k"],
        "flac" => vec!["-c:a", "flac"],
        "wav" => vec!["-c:a", "pcm_s16le"],
        _ => vec!["-c:a", "aac", "-b:a", "192k"],
    }
}

pub(crate) fn run_ffmpeg(args: Vec<String>, cancel: &AtomicBool, pid: &Mutex<Option<u32>>) -> Result<(), String> {
    let mut c = ffmpeg::ffmpeg().map_err(err)?;
    c.args(&args).stdout(Stdio::null()).stderr(Stdio::piped());
    let mut child = c.spawn().map_err(err)?;
    *pid.lock().unwrap() = Some(child.id());
    let mut e = String::new();
    if let Some(mut s) = child.stderr.take() {
        let _ = s.read_to_string(&mut e);
    }
    let st = child.wait().map_err(err)?;
    *pid.lock().unwrap() = None;
    if cancel.load(Ordering::SeqCst) {
        return Err("cancelled".into());
    }
    if !st.success() {
        return Err(format!("ffmpeg: {}", e.trim().lines().last().unwrap_or("")));
    }
    Ok(())
}

fn revoice(app: &AppHandle, id: &str, job: &FileJob, out: &Path, cancel: &AtomicBool, pid: &Mutex<Option<u32>>) -> Result<(), String> {
    let stage = |s: &str| {
        let _ = app.emit("voice-file-progress", FileProgress { id: id.to_string(), stage: s.to_string() });
    };
    let info = media::probe(&job.input).map_err(|e| format!("failed: {e}"))?;
    if !info.has_audio {
        return Err("noAudio".into());
    }
    let voice = voice_path(app, &job.voice)?;
    let work = tmp_dir(app)?.join(format!("file-{id}"));
    std::fs::create_dir_all(&work).map_err(err)?;
    let r = (|| {
        stage("extract");
        let wav = work.join("in.wav");
        let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        let mut a = s(&["-y", "-i"]);
        a.push(job.input.clone());
        a.extend(s(&["-vn", "-ac", "2", "-ar", "44100", "-c:a", "pcm_s16le"]));
        a.push(wav.to_string_lossy().into_owned());
        run_ffmpeg(a, cancel, pid)?;
        stage(if job.separate { "separate" } else { "convert" });
        let conv = work.join("voice.wav");
        if which(&voice) == Which::Seed {
            let res = seed_convert(app, id, job, &wav, &conv, &work, &voice, &stage)?;
            if cancel.load(Ordering::SeqCst) {
                return Err("cancelled".into());
            }
            return mix(&info, job, &conv, res["music"].as_str(), out, &stage, cancel, pid);
        }
        let args = json!({
            "job": id, "input": wav, "output": conv, "work": work.join("parts"), "voice": voice,
            "pitch": job.pitch, "indexRate": job.index_rate, "protect": job.protect, "separate": job.separate,
        });
        // the engine reports its stage; the page shows it while this call waits
        let watch = Arc::new(AtomicBool::new(true));
        {
            let (app2, id2, watch2) = (app.clone(), id.to_string(), watch.clone());
            std::thread::spawn(move || {
                let mut last = String::new();
                while watch2.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(700));
                    if let Ok(v) = call(&app2, "status", json!({ "job": id2 }), Duration::from_secs(5)) {
                        let s = v["stage"].as_str().unwrap_or("").to_string();
                        if !s.is_empty() && s != last && s != "wait" {
                            let _ = app2.emit("voice-file-progress", FileProgress { id: id2.clone(), stage: s.clone() });
                            last = s;
                        }
                    }
                }
            });
        }
        let res = call(app, "convert_file", args, Duration::from_secs(4 * 3600));
        watch.store(false, Ordering::SeqCst);
        let res = res?;
        if cancel.load(Ordering::SeqCst) || res["cancelled"].as_bool() == Some(true) {
            return Err("cancelled".into());
        }
        mix(&info, job, &conv, res["music"].as_str(), out, &stage, cancel, pid)
    })();
    let _ = std::fs::remove_dir_all(&work);
    r
}

/// An instant voice: the music is split off by the RVC engine (it has the separator), the voice is made by Seed-VC's.
#[allow(clippy::too_many_arguments)]
fn seed_convert(app: &AppHandle, id: &str, job: &FileJob, wav: &Path, conv: &Path, work: &Path, voice: &Path, stage: &dyn Fn(&str)) -> Result<Value, String> {
    let long = Duration::from_secs(4 * 3600);
    let (mut src, mut music) = (wav.to_path_buf(), Value::Null);
    if job.separate {
        let p = call(app, "separate", json!({ "job": id, "input": wav, "outDir": work.join("parts") }), long)?;
        if p["cancelled"].as_bool() == Some(true) {
            return Err("cancelled".into());
        }
        src = PathBuf::from(p["vocals"].as_str().ok_or("failed: no vocals")?);
        music = p["music"].clone();
    }
    stage("convert");
    let r = crate::voice_seed::call(app, "convert_file", json!({ "job": id, "input": src, "output": conv, "voice": voice, "indexRate": job.index_rate }), long)?;
    if r["cancelled"].as_bool() == Some(true) {
        return Err("cancelled".into());
    }
    Ok(json!({ "music": music }))
}

/// The new voice (with the music, if it was split off) into the output: video keeps its picture.
#[allow(clippy::too_many_arguments)]
fn mix(info: &media::MediaInfo, job: &FileJob, conv: &Path, music: Option<&str>, out: &Path, stage: &dyn Fn(&str), cancel: &AtomicBool, pid: &Mutex<Option<u32>>) -> Result<(), String> {
    let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    stage("mix");
    let ext_o = ext(out);
    let mut a = s(&["-y"]);
    let music = music.map(str::to_string);
    if info.has_video {
        a.extend(s(&["-i"]));
        a.push(job.input.clone());
    }
    a.extend(s(&["-i"]));
    a.push(conv.to_string_lossy().into_owned());
    if let Some(m) = &music {
        a.extend(s(&["-i"]));
        a.push(m.clone());
    }
    let vi = if info.has_video { 1 } else { 0 };
    if music.is_some() {
        // the new voice over the original music, both at full level
        a.extend(s(&["-filter_complex", &format!("[{vi}:a][{}:a]amix=inputs=2:duration=longest:normalize=0[a]", vi + 1), "-map"]));
        a.push("[a]".into());
    } else {
        a.extend(s(&["-map", &format!("{vi}:a")]));
    }
    if info.has_video {
        a.extend(s(&["-map", "0:v:0", "-c:v", "copy"]));
    }
    a.extend(audio_codec(&ext_o).into_iter().map(String::from));
    if ext_o == "mp4" || ext_o == "m4v" || ext_o == "mov" || ext_o == "m4a" {
        a.extend(s(&["-movflags", "+faststart"]));
    }
    a.push(out.to_string_lossy().into_owned());
    run_ffmpeg(a, cancel, pid)
}

/// Starts re-voicing a file; answers with the output's (already reserved) path. Ends with "voice-file-end".
#[tauri::command]
pub fn voice_file_start(app: AppHandle, id: String, job: FileJob) -> Result<String, String> {
    if file_jobs().lock().unwrap().contains_key(&id) {
        return Err("busy".into());
    }
    if !installed(&engine_dir(&app)?) {
        return Err("noEngine".into());
    }
    // a training has the card and stops the engines; re-voicing waits for it
    if crate::voice_train::running() {
        return Err("training".into());
    }
    if which(&voice_path(&app, &job.voice)?) == Which::Seed && !crate::voice_seed::ready(&app) {
        return Err("noSeed".into());
    }
    let input = PathBuf::from(&job.input);
    let info = media::probe(&job.input).map_err(|e| format!("failed: {e}"))?;
    let e = out_ext(&input, info.has_video);
    let dir = if job.folder.is_empty() { input.parent().map(Path::to_path_buf).unwrap_or_default() } else { PathBuf::from(&job.folder) };
    let stem = input.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let want = dir.join(format!("{stem} ({}).{e}", safe_name(&job.tag)));
    let out = crate::convert::reserve(&want.to_string_lossy())?;
    let cancel = Arc::new(AtomicBool::new(false));
    let pid: Arc<Mutex<Option<u32>>> = Arc::default();
    file_jobs().lock().unwrap().insert(id.clone(), Handle { cancel: cancel.clone(), pid: pid.clone() });
    let out_s = out.to_string_lossy().into_owned();
    std::thread::spawn(move || {
        let r = revoice(&app, &id, &job, &out, &cancel, &pid);
        file_jobs().lock().unwrap().remove(&id);
        let mut end = FileEnd { id: id.clone(), ..Default::default() };
        match r {
            Ok(()) => {
                end.ok = true;
                end.size = size(&out);
                end.output = out.to_string_lossy().into_owned();
            }
            Err(e) => {
                let _ = std::fs::remove_file(&out);
                end.cancelled = e == "cancelled" || cancel.load(Ordering::SeqCst);
                let (code, detail) = e.split_once(": ").map(|(c, d)| (c.to_string(), d.to_string())).unwrap_or((e.clone(), String::new()));
                end.code = if ["noAudio", "noEngine", "noModel", "noVoice", "engineDied", "noSeed", "training"].contains(&code.as_str()) { code } else { "failed".into() };
                end.error = if detail.is_empty() { e.clone() } else { detail };
                if !end.cancelled {
                    crate::elog!("voice file {} → {}: {e}", job.input, job.voice);
                }
            }
        }
        let _ = app.emit("voice-file-end", end);
    });
    Ok(out_s)
}

#[tauri::command]
pub fn voice_file_cancel(app: AppHandle, id: String) {
    if let Some(h) = file_jobs().lock().unwrap().get(&id) {
        h.cancel.store(true, Ordering::SeqCst);
        if let Some(pid) = *h.pid.lock().unwrap() {
            kill(pid);
        }
    }
    // the engine stops at its next step; its answer is thrown away (only an engine that runs is asked)
    for w in [Which::Main, Which::Seed] {
        if engine_addr(w).is_some() {
            let (app, id) = (app.clone(), id.clone());
            std::thread::spawn(move || {
                let _ = engine_call(&app, w, "cancel", json!({ "job": id }), Duration::from_secs(5));
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("nv_voice_{name}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn instant_voices_run_on_seed_and_the_rest_on_the_main_engine() {
        assert_eq!(which_kind("instant"), Which::Seed);
        for k in ["rvc", "applio", "", "trained"] {
            assert_eq!(which_kind(k), Which::Main);
        }
        let d = tmp("which");
        assert_eq!(which(&d), Which::Main);
        std::fs::write(d.join("voice.json"), r#"{"kind":"instant","source":"clone","pitch":0,"added":1}"#).unwrap();
        assert_eq!(which(&d), Which::Seed);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_manifest_entry_for_the_same_file_is_replaced() {
        let old = vec![json!({"file":"a","sha256":"1"}), json!({"file":"b","sha256":"2"})];
        let add = vec![json!({"file":"b","sha256":"3"}), json!({"file":"c","sha256":"4"})];
        let m = merge_files(old, add);
        let names: Vec<_> = m.iter().map(|v| (v["file"].as_str().unwrap(), v["sha256"].as_str().unwrap())).collect();
        assert_eq!(names, vec![("a", "1"), ("b", "3"), ("c", "4")]);
    }

    fn file(p: &Path, n: usize) {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, vec![7u8; n]).unwrap();
    }

    #[test]
    fn finds_model_and_index_in_nested_folders() {
        let d = tmp("find");
        file(&d.join("Megumin RVC v2/weights/Megumin_e300_s4200.pth"), 200_000);
        file(&d.join("Megumin RVC v2/logs/Megumin/G_4200.pth"), 900_000);
        file(&d.join("Megumin RVC v2/logs/Megumin/D_4200.pth"), 900_000);
        file(&d.join("Megumin RVC v2/logs/Megumin/trained_IVF256_Flat_nprobe_1_Megumin_v2.index"), 50_000);
        file(&d.join("Megumin RVC v2/logs/Megumin/added_IVF256_Flat_nprobe_1_Megumin_v2.index"), 40_000);
        file(&d.join("__MACOSX/Megumin RVC v2/weights/._Megumin_e300_s4200.pth"), 300_000);
        file(&d.join("Megumin RVC v2/cover.jpg"), 1000);
        let mut all = Vec::new();
        walk(&d, &mut all, 0);
        let f = find_voice(&all);
        assert!(f.model.as_ref().unwrap().ends_with("weights/Megumin_e300_s4200.pth"), "{:?}", f.model);
        assert!(f.index.as_ref().unwrap().file_name().unwrap().to_string_lossy().starts_with("added_"));
        assert!(f.cover.is_some() && f.sample.is_none());
        assert_eq!(voice_name("Megumin_e300_s4200"), "Megumin");
        std::fs::remove_dir_all(d).ok();
    }

    #[test]
    fn unpacks_an_archive_and_finds_the_voice() {
        if Command::new("zip").arg("-v").output().is_err() {
            return;
        }
        let d = tmp("zip");
        let src = d.join("src");
        file(&src.join("inner/deep/voice.pth"), 150_000);
        file(&src.join("inner/voice.index"), 10_000);
        let z = d.join("voice.zip");
        assert!(Command::new("zip").arg("-qr").arg(&z).arg("inner").current_dir(&src).status().unwrap().success());
        let all = gather(std::slice::from_ref(&z), &d.join("work")).unwrap();
        let f = find_voice(&all);
        assert!(f.model.unwrap().ends_with("inner/deep/voice.pth"));
        assert!(f.index.unwrap().ends_with("inner/voice.index"));
        std::fs::remove_dir_all(d).ok();
    }

    #[test]
    fn no_voice_in_checkpoints_only() {
        let d = tmp("ckpt");
        file(&d.join("G_100.pth"), 500_000);
        file(&d.join("f0G40k.pth"), 500_000);
        let mut all = Vec::new();
        walk(&d, &mut all, 0);
        assert_eq!(find_voice(&all).model, None);
        std::fs::remove_dir_all(d).ok();
    }

    #[test]
    fn hugging_face_links() {
        assert_eq!(
            hf_files("https://huggingface.co/user/repo/blob/main/folder/Voice.zip?download=true", None).unwrap(),
            vec!["https://huggingface.co/user/repo/resolve/main/folder/Voice.zip"]
        );
        assert_eq!(hf_files("https://example.com/a/b.pth", None).unwrap(), vec!["https://example.com/a/b.pth"]);
        assert_eq!(hf_files("https://huggingface.co/user/repo", None).unwrap_err(), "needListing");
        let listing = json!({ "siblings": [
            { "rfilename": "README.md", "size": 10 },
            { "rfilename": "G_2000.pth", "size": 400_000_000u64 },
            { "rfilename": "Voice.pth", "size": 55_000_000 },
            { "rfilename": "trained_x.index", "size": 90 },
            { "rfilename": "added_x.index", "size": 80 },
        ]});
        assert_eq!(
            hf_files("https://huggingface.co/user/repo/tree/main", Some(&listing)).unwrap(),
            vec!["https://huggingface.co/user/repo/resolve/main/Voice.pth", "https://huggingface.co/user/repo/resolve/main/added_x.index"]
        );
        let zips = json!({ "siblings": [{ "rfilename": "a.zip", "size": 1 }, { "rfilename": "b.zip", "size": 9 }] });
        assert_eq!(hf_files("https://huggingface.co/user/repo", Some(&zips)).unwrap(), vec!["https://huggingface.co/user/repo/resolve/main/b.zip"]);
        assert_eq!(url_name("https://x/y/My%20Voice.zip?x=1"), "My Voice.zip");
    }

    #[test]
    fn names_and_outputs() {
        assert_eq!(safe_name(" a:b/c? "), "a_b_c_");
        assert_eq!(safe_name("..."), "voice");
        assert_eq!(out_ext(Path::new("a.MKV"), true), "mkv");
        assert_eq!(out_ext(Path::new("a.flv"), true), "mp4");
        assert_eq!(out_ext(Path::new("a.aac"), false), "m4a");
        assert_eq!(out_ext(Path::new("a.wma"), false), "wav");
        assert!(not_a_voice("G_23333.pth") && not_a_voice("f0D48k.pth") && !not_a_voice("Gojo_v2.pth"));
    }

    // a real python3 to stand in for the engine's venv: only on Linux and macOS
    #[cfg(unix)]
    #[test]
    fn engine_process_answers_and_ends_with_us() {
        let py = PathBuf::from("/usr/bin/python3");
        if cfg!(windows) || !py.is_file() {
            return;
        }
        let d = tmp("engine");
        std::fs::create_dir_all(d.join("venv/bin")).unwrap();
        std::fs::create_dir_all(d.join("applio")).unwrap();
        std::os::unix::fs::symlink(&py, d.join("venv/bin/python")).unwrap();
        let mut e = spawn_in(&d).unwrap();
        assert!(e.port > 0);
        let v = post(e.port, &e.token, "status", &json!({ "job": "x" }), Duration::from_secs(5)).unwrap();
        assert_eq!(v["running"], false);
        assert!(post(e.port, "wrong", "status", &json!({}), Duration::from_secs(5)).is_err());
        // no torch here: the error comes back as text, the engine stays up
        assert!(post(e.port, &e.token, "health", &json!({}), Duration::from_secs(20)).is_err());
        assert!(post(e.port, &e.token, "status", &json!({}), Duration::from_secs(5)).is_ok());
        // our side of its stdin closing (the app gone) ends it
        let Engine { mut child, _stdin, .. } = e;
        drop(_stdin);
        let t = Instant::now();
        while child.try_wait().unwrap().is_none() {
            assert!(t.elapsed() < Duration::from_secs(10), "the engine outlived its parent");
            std::thread::sleep(Duration::from_millis(50));
        }
        e = spawn_in(&d).unwrap();
        let port = e.port;
        ENGINE.put(e);
        stop();
        assert!(post(port, "", "status", &json!({}), Duration::from_secs(1)).is_err());
        std::fs::remove_dir_all(d).ok();
    }

    #[test]
    fn sha256_of_a_file() {
        let d = tmp("sha");
        let p = d.join("x");
        std::fs::write(&p, b"abc").unwrap();
        assert_eq!(sha256(&p).unwrap(), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        std::fs::remove_dir_all(d).ok();
    }
}
