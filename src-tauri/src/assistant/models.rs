//! What the voice needs on disk, beside the program in `assistant\`: the speech models (whisper.cpp's GGML files, in
//! `models\`) and whisper.cpp's own ready-made server (its release for Windows, unpacked in `engine\<id>\`: for the
//! processor, or for an NVIDIA graphics card). Fetched by curl (the curl.exe that ships with Windows), resumable,
//! checked by size and SHA-256 before they are used. A download goes into "<file>.part": Pause keeps it, Cancel
//! deletes it. An engine's archive is unpacked by the tar.exe that ships with Windows, then deleted.

use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

type Result<T> = std::result::Result<T, String>;

pub struct Model {
    pub id: &'static str,
    pub file: &'static str,
    pub size: u64,
    pub sha256: &'static str,
    /// where it comes from (`file` is added to it)
    base: &'static str,
    /// an engine: an archive unpacked into `engine\<id>\`
    engine: bool,
}

const HF: &str = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/";
const GH: &str = "https://github.com/ggml-org/whisper.cpp/releases/download/b5907/";

/// The models offered, smallest first (sizes and hashes as Hugging Face lists them for ggerganov/whisper.cpp).
pub const MODELS: [Model; 4] = [
    Model { id: "base", file: "ggml-base.bin", size: 147_951_465, sha256: "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe", base: HF, engine: false },
    Model { id: "small", file: "ggml-small.bin", size: 487_601_967, sha256: "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b", base: HF, engine: false },
    Model { id: "large-v3-turbo-q5", file: "ggml-large-v3-turbo-q5_0.bin", size: 574_041_195, sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2", base: HF, engine: false },
    Model { id: "large-v3-turbo", file: "ggml-large-v3-turbo.bin", size: 1_624_555_275, sha256: "1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69", base: HF, engine: false },
];

/// whisper.cpp's server as its release b5907 ships it for Windows (sizes and hashes as GitHub lists them): one for any
/// processor, one for NVIDIA cards (CUDA 12.4, its runtime inside).
pub const ENGINES: [Model; 2] = [
    Model { id: "cpu", file: "whisper-bin-x64.zip", size: 9_168_428, sha256: "ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b", base: GH, engine: true },
    Model { id: "cuda", file: "whisper-bin-win-cuda-12.4.0-x64.zip", size: 735_571_214, sha256: "34f872ce724ca1ff0a4afca481853e5ee74250f8cb22153e499f953562846039", base: GH, engine: true },
];

pub fn model(id: &str) -> Option<&'static Model> {
    MODELS.iter().find(|m| m.id == id)
}

/// A model or an engine (the page fetches both the same way).
fn item(id: &str) -> Option<&'static Model> {
    MODELS.iter().chain(ENGINES.iter()).find(|m| m.id == id)
}

/// `engine\<id>\` in the Assistant's folder.
pub fn engine_dir(root: &Path, id: &str) -> PathBuf {
    root.join("engine").join(id)
}
/// The engine's server, once it is unpacked.
pub fn engine_exe(root: &Path, id: &str) -> PathBuf {
    engine_dir(root, id).join("whisper-server.exe")
}
/// The engine to use: the graphics card's when it is there, else the processor's (None: none is fetched).
pub fn engine_to_use(root: &Path) -> Option<&'static str> {
    ["cuda", "cpu"].into_iter().find(|id| engine_exe(root, id).is_file())
}
/// An NVIDIA card's driver is installed (its CUDA library is in System32).
pub fn has_nvidia() -> bool {
    cfg!(windows) && std::env::var_os("SystemRoot").map(|r| Path::new(&r).join("System32").join("nvcuda.dll").is_file()).unwrap_or(false)
}

/// `models\` in the Assistant's folder (which is beside the program).
pub fn models_dir(root: &Path) -> PathBuf {
    root.join("models")
}
pub fn model_path(root: &Path, m: &Model) -> PathBuf {
    models_dir(root).join(m.file)
}
/// where a download goes (an engine's archive beside its folder)
fn part_path(root: &Path, m: &Model) -> PathBuf {
    if m.engine {
        root.join("engine").join(format!("{}.part", m.file))
    } else {
        models_dir(root).join(format!("{}.part", m.file))
    }
}
fn ready(root: &Path, m: &Model) -> bool {
    if m.engine {
        engine_exe(root, m.id).is_file()
    } else {
        // a finished file is only ever there after its check, so its size is enough here
        std::fs::metadata(model_path(root, m)).map(|x| x.len() == m.size).unwrap_or(false)
    }
}

/// Unpacks an engine's archive into its folder (through a folder of its own first: a half-unpacked engine is never
/// taken for a whole one). The archive keeps everything in "Release\".
fn unpack(root: &Path, m: &Model, zip: &Path) -> Result<()> {
    let dir = engine_dir(root, m.id);
    let tmp = root.join("engine").join(format!("{}.new", m.id));
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
    let mut cmd = Command::new(if cfg!(windows) { "tar.exe" } else { "tar" });
    crate::grab::quiet(&mut cmd);
    let out = cmd.arg("-xf").arg(zip).arg("-C").arg(&tmp).args(["--strip-components", "1"]).stdout(Stdio::null()).stderr(Stdio::piped()).output().map_err(|e| format!("tar: {e}"))?;
    if !out.status.success() || !tmp.join("whisper-server.exe").is_file() {
        let _ = std::fs::remove_dir_all(&tmp);
        let e = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if e.is_empty() { "unpack".into() } else { format!("unpack: {e}") });
    }
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::rename(&tmp, &dir).map_err(|e| e.to_string())?;
    Ok(())
}

/// The file's SHA-256 as lowercase hex.
pub fn sha256_file(path: &Path) -> std::io::Result<String> {
    let mut f = std::fs::File::open(path)?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

/// Whether `path` is the model: its size first (cheap), then its hash.
pub fn check_file(path: &Path, size: u64, sha256: &str) -> Result<()> {
    let len = std::fs::metadata(path).map_err(|e| e.to_string())?.len();
    if len != size {
        return Err(format!("size {len}, expected {size}"));
    }
    let got = sha256_file(path).map_err(|e| e.to_string())?;
    if !got.eq_ignore_ascii_case(sha256) {
        return Err("checksum".into());
    }
    Ok(())
}

// ------------------------------------------------------------ the downloads

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    None,
    Getting,
    Paused,
    Checking,
    Ready,
    Error,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ModelState {
    pub id: String,
    pub size: u64,
    pub got: u64,
    pub state: Phase,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub error: String,
}

struct Job {
    /// curl's process (0: none, the file is being checked or set up)
    pid: u32,
    /// what the person asked for when the process was stopped: Pause keeps the part, Cancel deletes it
    stop: Option<Phase>,
    /// past the download: checked, unpacked, the graphics card's engine warmed up (it cannot be stopped)
    checking: bool,
}

fn jobs() -> &'static Mutex<HashMap<&'static str, Job>> {
    static J: OnceLock<Mutex<HashMap<&'static str, Job>>> = OnceLock::new();
    J.get_or_init(Default::default)
}

/// Where a model stands on disk (a running download is reported by its events).
fn state_on_disk(root: &Path, m: &Model) -> ModelState {
    let mut s = ModelState { id: m.id.into(), size: m.size, got: 0, state: Phase::None, error: String::new() };
    if ready(root, m) {
        s.got = m.size;
        s.state = Phase::Ready;
    } else if let Ok(x) = std::fs::metadata(part_path(root, m)) {
        s.got = x.len();
        s.state = Phase::Paused;
    }
    s
}

fn emit(app: &AppHandle, s: &ModelState) {
    let _ = app.emit("asst-model", s);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceInfo {
    /// an engine is fetched (the voice can work once a model is too)
    pub built: bool,
    /// there is an NVIDIA card (its engine is offered, and the big model suggested)
    pub gpu: bool,
    pub dir: String,
    pub models: Vec<ModelState>,
    /// the engines this computer can use (the NVIDIA one only with such a card)
    pub engines: Vec<ModelState>,
}

#[tauri::command]
pub fn assistant_voice_models(app: AppHandle) -> VoiceInfo {
    let root = super::root(&app);
    let running = jobs().lock().unwrap();
    let st = |m: &Model| {
        let mut s = state_on_disk(&root, m);
        if let Some(j) = running.get(m.id) {
            s.state = if j.checking { Phase::Checking } else { Phase::Getting };
        }
        s
    };
    let gpu = has_nvidia();
    let engines = ENGINES.iter().filter(|m| gpu || m.id != "cuda").map(st).collect();
    VoiceInfo { built: engine_to_use(&root).is_some(), gpu, dir: root.display().to_string(), models: MODELS.iter().map(st).collect(), engines }
}

/// The download is whole: checked, then given its own name (a broken file is never kept: the next try starts over).
fn finish(app: &AppHandle, root: &Path, m: &Model, s: &mut ModelState) {
    let part = part_path(root, m);
    s.state = Phase::Checking;
    emit(app, s);
    let checked = check_file(&part, m.size, m.sha256).and_then(|()| {
        if m.engine {
            let r = unpack(root, m, &part);
            let _ = std::fs::remove_file(&part);
            r
        } else {
            Ok(())
        }
    });
    // the graphics card's engine is run once now (its first run is slow); a failure there is not the download's
    if checked.is_ok() && m.id == "cuda" {
        if let Err(e) = super::whisper::warm(root, m.id) {
            crate::elog!("assistant: voice engine warm-up: {e}");
        }
    }
    match checked {
        Ok(()) if m.engine => s.state = Phase::Ready,
        Ok(()) => match std::fs::rename(&part, model_path(root, m)) {
            Ok(()) => s.state = Phase::Ready,
            Err(e) => {
                s.state = Phase::Error;
                s.error = e.to_string();
            }
        },
        Err(e) => {
            let _ = std::fs::remove_file(&part);
            s.got = 0;
            s.state = Phase::Error;
            s.error = e;
        }
    }
}

/// Fetches a model (or goes on with its part file); progress comes as "asst-model" events.
#[tauri::command]
pub fn assistant_voice_model_fetch(app: AppHandle, id: String) -> Result<()> {
    let m = item(&id).ok_or("unknown model")?;
    let root = super::root(&app);
    if state_on_disk(&root, m).state == Phase::Ready {
        return Ok(());
    }
    let part = part_path(&root, m);
    let dir = part.parent().map(Path::to_path_buf).unwrap_or_else(|| root.clone());
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let mut jobs_now = jobs().lock().unwrap();
    if jobs_now.contains_key(m.id) {
        return Ok(());
    }
    // the whole file came before the check could run (the program was closed): only the check is left
    if std::fs::metadata(&part).map(|x| x.len() >= m.size).unwrap_or(false) {
        jobs_now.insert(m.id, Job { pid: 0, stop: None, checking: true });
        drop(jobs_now);
        std::thread::spawn(move || {
            let mut s = ModelState { id: m.id.into(), size: m.size, got: m.size, state: Phase::Checking, error: String::new() };
            finish(&app, &root, m, &mut s);
            jobs().lock().unwrap().remove(m.id);
            emit(&app, &s);
        });
        return Ok(());
    }
    let mut cmd = Command::new(if cfg!(windows) { "curl.exe" } else { "curl" });
    crate::grab::quiet(&mut cmd);
    // -C -: goes on from the part file; nothing else is written anywhere
    cmd.args(["-L", "--fail", "-s", "-S", "--retry", "2", "--connect-timeout", "20", "-C", "-", "-o"])
        .arg(&part)
        .arg("--url")
        .arg(format!("{}{}", m.base, m.file))
        .current_dir(&dir)
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("curl: {e}"))?;
    jobs_now.insert(m.id, Job { pid: child.id(), stop: None, checking: false });
    drop(jobs_now);
    super::did(&format!("voice: fetching the model {}", m.id));
    std::thread::spawn(move || {
        let size_now = || std::fs::metadata(&part).map(|x| x.len()).unwrap_or(0);
        let mut s = ModelState { id: m.id.into(), size: m.size, got: size_now(), state: Phase::Getting, error: String::new() };
        emit(&app, &s);
        let status = loop {
            match child.try_wait() {
                Ok(Some(st)) => break Some(st),
                Ok(None) => {}
                Err(_) => break None,
            }
            std::thread::sleep(Duration::from_millis(400));
            let got = size_now();
            if got != s.got {
                s.got = got;
                emit(&app, &s);
            }
        };
        let mut err_text = String::new();
        if let Some(mut e) = child.stderr.take() {
            let _ = e.read_to_string(&mut err_text);
        }
        // the job stays listed (as being checked) until the file is whole and ready
        let stop = jobs().lock().unwrap().get_mut(m.id).and_then(|j| {
            j.checking = true;
            j.stop
        });
        s.got = size_now();
        match stop {
            Some(Phase::None) => {
                let _ = std::fs::remove_file(&part);
                s.got = 0;
                s.state = Phase::None;
            }
            Some(_) => s.state = Phase::Paused,
            None if status.map(|x| x.success()).unwrap_or(false) => finish(&app, &root, m, &mut s),
            None => {
                s.state = Phase::Error;
                s.error = err_text.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("curl").trim().to_string();
            }
        }
        jobs().lock().unwrap().remove(m.id);
        if s.state == Phase::Error {
            crate::elog!("assistant: voice model {}: {}", m.id, s.error);
        } else {
            super::did(&format!("voice: the model {} is {:?}", m.id, s.state));
        }
        emit(&app, &s);
    });
    Ok(())
}

fn stop_job(id: &str, how: Phase) -> bool {
    let mut j = jobs().lock().unwrap();
    match j.get_mut(id) {
        // being checked: past stopping
        Some(job) if job.checking || job.pid == 0 => true,
        Some(job) => {
            job.stop = Some(how);
            crate::grab::kill_tree(job.pid);
            true
        }
        None => false,
    }
}

/// Stops a download and keeps what came (Fetch goes on from there).
#[tauri::command]
pub fn assistant_voice_model_pause(id: String) {
    stop_job(&id, Phase::Paused);
}

/// Stops a download and deletes what came.
#[tauri::command]
pub fn assistant_voice_model_cancel(app: AppHandle, id: String) -> Result<()> {
    let m = item(&id).ok_or("unknown model")?;
    if !stop_job(m.id, Phase::None) {
        let _ = std::fs::remove_file(part_path(&super::root(&app), m));
        emit(&app, &state_on_disk(&super::root(&app), m));
    }
    Ok(())
}

/// Deletes a downloaded model or engine (the page asks first, saying how much space it frees).
#[tauri::command]
pub fn assistant_voice_model_remove(app: AppHandle, id: String) -> Result<()> {
    let m = item(&id).ok_or("unknown model")?;
    let root = super::root(&app);
    // the server lets go of its files first
    super::whisper::halt();
    if m.engine {
        let d = engine_dir(&root, m.id);
        if d.exists() {
            std::fs::remove_dir_all(&d).map_err(|e| e.to_string())?;
        }
    } else {
        let p = model_path(&root, m);
        if p.exists() {
            std::fs::remove_file(&p).map_err(|e| e.to_string())?;
        }
    }
    let _ = std::fs::remove_file(part_path(&root, m));
    super::did(&format!("voice: removed the model {}", m.id));
    emit(&app, &state_on_disk(&root, m));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn models_live_beside_the_program() {
        let root = Path::new("F:/Apps/NekoRMedia/assistant");
        let m = model("small").unwrap();
        assert_eq!(model_path(root, m), Path::new("F:/Apps/NekoRMedia/assistant/models/ggml-small.bin"));
        assert_eq!(part_path(root, m), Path::new("F:/Apps/NekoRMedia/assistant/models/ggml-small.bin.part"));
        // no model is ever looked for under the user's profile caches
        for m in &MODELS {
            assert!(!model_path(root, m).to_string_lossy().contains(".cache"));
            assert_eq!(m.sha256.len(), 64);
        }
        // the engines beside them, unpacked into their own folders
        for m in &ENGINES {
            assert_eq!(m.sha256.len(), 64);
            assert!(part_path(root, m).starts_with(root.join("engine")));
        }
        assert_eq!(engine_exe(root, "cpu"), Path::new("F:/Apps/NekoRMedia/assistant/engine/cpu/whisper-server.exe"));
    }

    #[test]
    fn a_model_is_checked_by_size_and_hash() {
        let dir = std::env::temp_dir().join(format!("nv-models-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("m.bin");
        std::fs::write(&f, b"abc").unwrap();
        let abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        assert_eq!(sha256_file(&f).unwrap(), abc);
        assert!(check_file(&f, 3, abc).is_ok());
        assert!(check_file(&f, 3, &abc.to_uppercase()).is_ok());
        assert!(check_file(&f, 4, abc).is_err());
        assert_eq!(check_file(&f, 3, &"0".repeat(64)).unwrap_err(), "checksum");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_part_file_reads_as_paused_and_a_whole_one_as_ready() {
        let root = std::env::temp_dir().join(format!("nv-models-st-{}", std::process::id()));
        let m = Model { id: "t", file: "t.bin", size: 3, sha256: "", base: HF, engine: false };
        std::fs::create_dir_all(models_dir(&root)).unwrap();
        assert_eq!(state_on_disk(&root, &m).state, Phase::None);
        std::fs::write(part_path(&root, &m), b"ab").unwrap();
        let s = state_on_disk(&root, &m);
        assert_eq!((s.state, s.got), (Phase::Paused, 2));
        std::fs::write(model_path(&root, &m), b"abc").unwrap();
        assert_eq!(state_on_disk(&root, &m).state, Phase::Ready);
        let _ = std::fs::remove_dir_all(&root);
    }
}
