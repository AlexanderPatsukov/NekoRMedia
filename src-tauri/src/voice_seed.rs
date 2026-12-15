//! The instant clone: a voice made at once from 10–30 s of someone's recordings, and the engine that speaks in it.
//!
//! That engine is Seed-VC (GPL-3.0, https://github.com/Plachtaa/seed-vc). Nothing of it is built into the app: on the
//! person's word it is downloaded into `engine\seedvc\` (its code at a pinned commit, its own venv beside the RVC
//! one, its models with their sha256 in engine\manifest.json) and runs as its own process. nv_seedvc.py, the app's
//! own small server, imports it there and answers the same commands as the RVC engine (convert_file, live_*), so the
//! file and live code only pick the engine by the voice's kind.
//!
//! An instant voice is a folder in voices\ with `reference.wav` (the cleaned recording, at most 30 s) and voice.json
//! with kind "instant".
use crate::voice::{self, InstallProgress, Slot, Which};
use crate::media;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

// ------------------------------------------------------------ what it is made of

/// Seed-VC's code, pinned: its models (DiT, length regulator, CAM++, BigVGAN, HiFT) and their configs
pub const SEEDVC_COMMIT: &str = "51383efd921027683c89e5348211d93ff12ac2a8";
pub const SEEDVC_SOURCE: &str = "https://github.com/Plachtaa/seed-vc";
pub const SEEDVC_LICENSE: &str = "GPL-3.0";
const SERVER: &str = include_str!("../voice/nv_seedvc.py");
const REQ: &str = include_str!("../voice/requirements-seedvc.txt");
/// What it takes on disk, roughly: the models (~3.3 GB) and the packages torch doesn't share with the RVC venv
pub const SEED_BYTES: u64 = 4_500_000_000;

/// (Hugging Face repository, file, where it goes under engine\seedvc\checkpoints\). The hosts publish no hashes up
/// front: each file's sha256 is taken at download and written into engine\manifest.json.
pub const MODELS: &[(&str, &str, &str)] = &[
    // files: the whisper-small DiT with BigVGAN (Seed-VC's offline voice conversion)
    ("Plachta/Seed-VC", "DiT_seed_v2_uvit_whisper_small_wavenet_bigvgan_pruned.pth", "dit/file.pth"),
    ("openai/whisper-small", "config.json", "whisper-small/config.json"),
    ("openai/whisper-small", "preprocessor_config.json", "whisper-small/preprocessor_config.json"),
    ("openai/whisper-small", "model.safetensors", "whisper-small/model.safetensors"),
    ("nvidia/bigvgan_v2_22khz_80band_256x", "config.json", "bigvgan/config.json"),
    ("nvidia/bigvgan_v2_22khz_80band_256x", "bigvgan_generator.pt", "bigvgan/bigvgan_generator.pt"),
    // live: the small xlsr DiT with HiFT (Seed-VC's real-time model)
    ("Plachta/Seed-VC", "DiT_uvit_tat_xlsr_ema.pth", "dit/live.pth"),
    ("facebook/wav2vec2-xls-r-300m", "config.json", "xlsr/config.json"),
    ("facebook/wav2vec2-xls-r-300m", "preprocessor_config.json", "xlsr/preprocessor_config.json"),
    ("facebook/wav2vec2-xls-r-300m", "pytorch_model.bin", "xlsr/pytorch_model.bin"),
    ("FunAudioLLM/CosyVoice-300M", "hift.pt", "hift/hift.pt"),
    // both: the speaker's timbre
    ("funasr/campplus", "campplus_cn_common.bin", "campplus/campplus_cn_common.bin"),
];

pub fn model_url(repo: &str, file: &str) -> String {
    format!("https://huggingface.co/{repo}/resolve/main/{file}")
}

fn dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(voice::engine_dir(app)?.join("seedvc"))
}

fn python(seed: &Path) -> PathBuf {
    if cfg!(windows) {
        seed.join("venv").join("Scripts").join("python.exe")
    } else {
        seed.join("venv").join("bin").join("python")
    }
}

fn installed(seed: &Path) -> bool {
    seed.join("ready.json").is_file() && python(seed).is_file()
}

pub fn ready(app: &AppHandle) -> bool {
    dir(app).map(|d| installed(&d)).unwrap_or(false)
}

// ------------------------------------------------------------ install

fn install(app: &AppHandle) -> Result<Value, String> {
    let engine = voice::engine_dir(app)?;
    let uv = engine.join("bin").join(if cfg!(windows) { "uv.exe" } else { "uv" });
    // it borrows the RVC engine's uv, Python and download cache (so torch comes from the cache, not the net again)
    if !voice::installed(&engine) || !uv.is_file() {
        return Err("noEngine".into());
    }
    let seed = engine.join("seedvc");
    let tmp = seed.join("tmp");
    std::fs::create_dir_all(&tmp).map_err(err)?;
    let log = seed.join("install.log");
    let _ = std::fs::write(&log, format!("NekoRMedia instant voice engine install, Seed-VC {SEEDVC_COMMIT} ({SEEDVC_LICENSE}, {SEEDVC_SOURCE})\n"));
    let emit = |step: &'static str, p: f64, detail: String| {
        let _ = app.emit("voice-seed-install", InstallProgress { step, p, detail });
    };
    let mut manifest: Vec<Value> = Vec::new();

    // 1. Seed-VC's code at the pinned commit
    emit("code", 0.0, String::new());
    let code = seed.join("code");
    if !code.join("modules").is_dir() || std::fs::read_to_string(seed.join("code.commit")).unwrap_or_default().trim() != SEEDVC_COMMIT {
        let zip = tmp.join("seedvc.zip");
        let url = format!("https://codeload.github.com/Plachtaa/seed-vc/zip/{SEEDVC_COMMIT}");
        let sha = voice::download(&url, &zip, 0, None, |a, _| emit("code", 0.02 * (a as f64 / 60e6).min(1.0), String::new()))?;
        manifest.push(json!({ "file": "seedvc/code", "url": url, "size": voice::size(&zip), "sha256": sha, "license": SEEDVC_LICENSE }));
        let x = tmp.join("code-x");
        let _ = std::fs::remove_dir_all(&x);
        voice::unzip(&zip, &x)?;
        let top = std::fs::read_dir(&x).map_err(err)?.flatten().map(|e| e.path()).find(|p| p.join("modules").is_dir() && p.join("configs").is_dir()).ok_or("code: no Seed-VC in the archive")?;
        let _ = std::fs::remove_dir_all(&code);
        std::fs::rename(&top, &code).map_err(err)?;
        let _ = std::fs::remove_dir_all(&x);
        let _ = std::fs::remove_file(&zip);
        std::fs::write(seed.join("code.commit"), SEEDVC_COMMIT).map_err(err)?;
    }

    // 2. the models
    let n = MODELS.len() as f64;
    for (i, (repo, file, dest)) in MODELS.iter().enumerate() {
        let to = seed.join("checkpoints").join(dest);
        let base = 0.03 + 0.45 * i as f64 / n;
        if to.is_file() && voice::size(&to) > 0 {
            continue;
        }
        std::fs::create_dir_all(to.parent().unwrap()).map_err(err)?;
        let url = model_url(repo, file);
        let sha = voice::download(&url, &to, 0, None, |got, _| emit("models", base, format!("{file}: {} MB", got / 1_000_000)))?;
        manifest.push(json!({ "file": format!("seedvc/checkpoints/{dest}"), "url": url, "size": voice::size(&to), "sha256": sha }));
    }
    voice::write_manifest_with(&engine, std::mem::take(&mut manifest), seed_keys())?;

    // 3. its own venv (its pins clash with Applio's: transformers 4, numpy 1)
    let uvc = |args: &[&str]| {
        let mut c = Command::new(&uv);
        c.args(args).current_dir(&engine);
        voice::engine_env(&mut c, &engine);
        // the same disk as the cache: torch is linked from it, not copied a second time
        c.env("UV_LINK_MODE", "hardlink");
        c
    };
    emit("python", 0.48, String::new());
    if !python(&seed).is_file() {
        let venv = seed.join("venv").to_string_lossy().into_owned();
        voice::run_logged(uvc(&["venv", &venv, "--python", voice::PYTHON, "--seed"]), &log, || {})?;
    }
    voice::cancelled()?;

    // 4. packages: the same torch build as the RVC engine (its card or the CPU)
    emit("packages", 0.5, String::new());
    let req = seed.join("requirements-seedvc.txt");
    std::fs::write(&req, REQ).map_err(err)?;
    let gpu = std::fs::read_to_string(engine.join("ready.json")).ok().and_then(|s| serde_json::from_str::<Value>(&s).ok()).and_then(|v| v["gpu"].as_bool()).unwrap_or(false);
    let index = if gpu { voice::TORCH_CUDA } else { voice::TORCH_CPU };
    let py = python(&seed).to_string_lossy().into_owned();
    let cache = engine.join("cache").join("uv");
    let before = voice::dir_size(&cache);
    let mut last = Instant::now();
    let tick = || {
        if last.elapsed() >= Duration::from_secs(3) {
            last = Instant::now();
            let got = voice::dir_size(&cache).saturating_sub(before) as f64;
            emit("packages", 0.5 + 0.4 * (got / 1.0e9).min(1.0), format!("{} MB", (got / 1e6) as u64));
        }
    };
    let req_s = req.to_string_lossy().into_owned();
    voice::run_logged(uvc(&["pip", "install", "--python", &py, "-r", &req_s, "--extra-index-url", index, "--index-strategy", "unsafe-best-match"]), &log, tick)?;

    // 5. it starts and loads
    emit("check", 0.92, String::new());
    stop();
    let h = call(app, "health", json!({}), Duration::from_secs(300))?;
    let ready = json!({ "seedvc": SEEDVC_COMMIT, "gpu": gpu, "health": h, "at": voice::now() });
    std::fs::write(seed.join("ready.json"), serde_json::to_string_pretty(&ready).unwrap()).map_err(err)?;
    let _ = std::fs::remove_dir_all(&tmp);
    emit("check", 1.0, String::new());
    Ok(h)
}

fn seed_keys() -> Value {
    json!({ "seedvc": { "commit": SEEDVC_COMMIT, "source": SEEDVC_SOURCE, "license": SEEDVC_LICENSE } })
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct InstallEnd {
    ok: bool,
    code: String,
    error: String,
    health: Value,
}

/// Downloads Seed-VC in the background: "voice-seed-install" events, one "voice-seed-install-end".
/// voice_install_cancel stops it (one install runs at a time, the RVC engine's or this one).
#[tauri::command]
pub fn voice_seed_install(app: AppHandle) -> Result<(), String> {
    if voice::INSTALLING.swap(true, Ordering::SeqCst) {
        return Err("busy".into());
    }
    voice::INSTALL_CANCEL.store(false, Ordering::SeqCst);
    std::thread::spawn(move || {
        let r = install(&app);
        voice::INSTALLING.store(false, Ordering::SeqCst);
        let end = match r {
            Ok(h) => InstallEnd { ok: true, code: String::new(), error: String::new(), health: h },
            Err(e) => {
                let code = if e == "noEngine" { "noEngine" } else { voice::install_code(&e) };
                if code != "cancelled" {
                    crate::elog!("instant voice engine install: {e}");
                }
                InstallEnd { ok: false, code: code.into(), error: e, health: Value::Null }
            }
        };
        let _ = app.emit("voice-seed-install-end", end);
    });
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SeedInfo {
    installed: bool,
    installing: bool,
    running: bool,
    bytes: u64,
    need_bytes: u64,
    source: &'static str,
    license: &'static str,
    commit: &'static str,
}

#[tauri::command]
pub async fn voice_seed_info(app: AppHandle) -> Result<SeedInfo, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let d = dir(&app)?;
        Ok(SeedInfo {
            installed: installed(&d),
            installing: voice::INSTALLING.load(Ordering::SeqCst),
            running: running(),
            bytes: voice::dir_size(&d),
            need_bytes: SEED_BYTES,
            source: SEEDVC_SOURCE,
            license: SEEDVC_LICENSE,
            commit: SEEDVC_COMMIT,
        })
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn voice_seed_remove(app: AppHandle) -> Result<(), String> {
    crate::voice_live::halt();
    stop();
    let d = dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || if d.exists() { std::fs::remove_dir_all(&d).map_err(err) } else { Ok(()) }).await.map_err(err)?
}

// ------------------------------------------------------------ its process

static SEED: Slot = Slot::new();

fn spawn(app: &AppHandle) -> Result<voice::Engine, String> {
    let engine = voice::engine_dir(app)?;
    let seed = engine.join("seedvc");
    let py = python(&seed);
    if !py.is_file() || !seed.join("code").join("modules").is_dir() {
        return Err("noSeed".into());
    }
    let script = seed.join("nv_seedvc.py");
    std::fs::write(&script, SERVER).map_err(err)?;
    let ckpt = seed.join("checkpoints");
    voice::spawn_script(&py, &script, &seed.join("code"), &seed.join("engine.log"), |c| {
        voice::engine_env(c, &engine);
        // every model is on disk already: nothing is fetched while it runs
        c.env("HF_HUB_OFFLINE", "1").env("TRANSFORMERS_OFFLINE", "1").env("NV_SEED_CKPT", &ckpt).env("NV_SEED_TMP", seed.join("tmp"));
    })
}

pub(crate) fn call(app: &AppHandle, cmd: &str, args: Value, timeout: Duration) -> Result<Value, String> {
    SEED.call(|| spawn(app), cmd, &args, timeout)
}

pub(crate) fn addr() -> Option<(u16, String)> {
    SEED.addr()
}

pub(crate) fn running() -> bool {
    SEED.running()
}

pub fn stop() {
    SEED.stop();
}

// ------------------------------------------------------------ the clone

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Clip {
    pub path: String,
    /// seconds into the recording
    #[serde(default)]
    pub start: f64,
    /// 0: to its end
    #[serde(default)]
    pub end: f64,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ClonePlan {
    #[serde(default)]
    pub name: String,
    pub clips: Vec<Clip>,
    /// the voice is split off music and noise first (the RVC engine has the separator)
    #[serde(default)]
    pub separate: bool,
}

/// The least speech a clone can be made from, and the most that is kept (Seed-VC itself uses up to 25–30 s)
pub const MIN_SECONDS: f64 = 5.0;
pub const MAX_SECONDS: f64 = 30.0;

static CLONE_CANCEL: AtomicBool = AtomicBool::new(false);
static CLONING: AtomicBool = AtomicBool::new(false);
static CLONE_PID: Mutex<Option<u32>> = Mutex::new(None);

/// ffmpeg's input options for one piece: the start and the end as input seeking (fast, exact enough for speech)
pub fn clip_args(c: &Clip) -> Vec<String> {
    let mut a = vec!["-y".to_string()];
    if c.start > 0.0 {
        a.extend(["-ss".into(), format!("{:.3}", c.start)]);
    }
    if c.end > c.start && c.end > 0.0 {
        a.extend(["-to".into(), format!("{:.3}", c.end)]);
    }
    a.extend(["-i".into(), c.path.clone()]);
    a
}

/// The cleaning the recording gets: no rumble, long pauses out (short ones stay), one loudness, at most 30 s.
pub fn clean_filter() -> String {
    format!(
        "highpass=f=60,silenceremove=start_periods=1:start_threshold=-50dB:stop_periods=-1:stop_duration=0.4:stop_threshold=-50dB:stop_silence=0.15,loudnorm=I=-20:TP=-2:LRA=11,atrim=0:{MAX_SECONDS}"
    )
}

#[derive(Clone, Serialize)]
struct CloneProgress {
    /// cut, separate, clean
    stage: &'static str,
}

fn clone(app: &AppHandle, plan: &ClonePlan) -> Result<voice::VoiceItem, String> {
    if plan.clips.is_empty() {
        return Err("noAudio".into());
    }
    let stage = |s: &'static str| {
        let _ = app.emit("voice-clone-progress", CloneProgress { stage: s });
    };
    let ff = |a: Vec<String>| {
        check()?;
        voice::run_ffmpeg(a, &CLONE_CANCEL, &CLONE_PID)
    };
    let work = voice::tmp_dir(app)?.join(format!("clone-{}", voice::now_ns()));
    std::fs::create_dir_all(&work).map_err(err)?;
    let r = (|| {
        // 1. each piece as mono 44.1 kHz
        stage("cut");
        let mut parts = Vec::new();
        for (i, c) in plan.clips.iter().enumerate() {
            let info = media::probe(&c.path).map_err(|e| format!("failed: {e}"))?;
            if !info.has_audio {
                return Err("noAudio".into());
            }
            let to = work.join(format!("c{i}.wav"));
            let mut a = clip_args(c);
            a.extend(["-vn", "-ac", "1", "-ar", "44100", "-c:a", "pcm_s16le"].map(String::from));
            a.push(to.to_string_lossy().into_owned());
            ff(a)?;
            parts.push(to);
        }
        let mut all = work.join("all.wav");
        if parts.len() == 1 {
            all = parts[0].clone();
        } else {
            let mut a = vec!["-y".to_string()];
            for p in &parts {
                a.extend(["-i".into(), p.to_string_lossy().into_owned()]);
            }
            let ins: String = (0..parts.len()).map(|i| format!("[{i}:a]")).collect();
            a.extend(["-filter_complex".into(), format!("{ins}concat=n={}:v=0:a=1[a]", parts.len()), "-map".into(), "[a]".into(), "-c:a".into(), "pcm_s16le".into()]);
            a.push(all.to_string_lossy().into_owned());
            ff(a)?;
        }
        // 2. the voice off the music and noise
        if plan.separate {
            // the engine starts first if it isn't running (the first time, a minute or two): the page says so
            if voice::engine_addr(Which::Main).is_none() {
                stage("start");
                voice::engine_call(app, Which::Main, "status", json!({}), Duration::from_secs(600))?;
            }
            stage("separate");
            check()?;
            let p = voice::engine_call(app, Which::Main, "separate", json!({ "job": "clone", "input": all, "outDir": work.join("parts") }), Duration::from_secs(3600))?;
            if p["cancelled"].as_bool() == Some(true) {
                return Err("cancelled".into());
            }
            all = PathBuf::from(p["vocals"].as_str().ok_or("failed: no vocals")?);
        }
        // 3. cleaned into the reference
        stage("clean");
        let refw = work.join("reference.wav");
        let mut a = vec!["-y".to_string(), "-i".into(), all.to_string_lossy().into_owned(), "-af".into(), clean_filter()];
        a.extend(["-ac", "1", "-ar", "44100", "-c:a", "pcm_s16le"].map(String::from));
        a.push(refw.to_string_lossy().into_owned());
        ff(a)?;
        let secs = media::probe(&refw.to_string_lossy()).map(|i| i.duration).unwrap_or(0.0);
        if secs < MIN_SECONDS {
            return Err(format!("tooShort: {secs:.1} s of speech"));
        }
        // 4. the voice
        let name = if plan.name.trim().is_empty() {
            voice::voice_name(&Path::new(&plan.clips[0].path).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default())
        } else {
            plan.name.trim().chars().take(80).collect()
        };
        let name = if name.is_empty() { "Voice".to_string() } else { name };
        voice::make_instant(app, &refw, &name)
    })();
    let _ = std::fs::remove_dir_all(&work);
    r
}

/// Makes an instant voice from recordings (pieces of them); "voice-clone-progress" events while it works.
#[tauri::command]
pub async fn voice_clone(app: AppHandle, plan: ClonePlan) -> Result<voice::VoiceItem, String> {
    if CLONING.swap(true, Ordering::SeqCst) {
        return Err("busy".into());
    }
    CLONE_CANCEL.store(false, Ordering::SeqCst);
    let r = tauri::async_runtime::spawn_blocking(move || clone(&app, &plan)).await.map_err(err);
    CLONING.store(false, Ordering::SeqCst);
    let r = r?;
    if CLONE_CANCEL.load(Ordering::SeqCst) {
        return Err("cancelled".into());
    }
    r
}

#[tauri::command]
pub fn voice_clone_cancel(app: AppHandle) {
    CLONE_CANCEL.store(true, Ordering::SeqCst);
    if let Some(pid) = *CLONE_PID.lock().unwrap() {
        voice::kill(pid);
    }
    if voice::engine_addr(Which::Main).is_some() {
        std::thread::spawn(move || {
            let _ = voice::engine_call(&app, Which::Main, "cancel", json!({ "job": "clone" }), Duration::from_secs(5));
        });
    }
}

pub fn clone_cancel_all() {
    CLONE_CANCEL.store(true, Ordering::SeqCst);
    if let Some(pid) = *CLONE_PID.lock().unwrap() {
        voice::kill(pid);
    }
}

fn check() -> Result<(), String> {
    if CLONE_CANCEL.load(Ordering::SeqCst) {
        Err("cancelled".into())
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_piece_is_cut_by_input_seeking() {
        let c = Clip { path: "a b.mp4".into(), start: 1.5, end: 21.25 };
        assert_eq!(clip_args(&c), ["-y", "-ss", "1.500", "-to", "21.250", "-i", "a b.mp4"]);
        // the whole recording: no seeking at all
        let w = Clip { path: "x.wav".into(), start: 0.0, end: 0.0 };
        assert_eq!(clip_args(&w), ["-y", "-i", "x.wav"]);
        // an end before the start is ignored (the slider can't give one, a tool call could)
        let bad = Clip { path: "x.wav".into(), start: 5.0, end: 2.0 };
        assert_eq!(clip_args(&bad), ["-y", "-ss", "5.000", "-i", "x.wav"]);
    }

    #[test]
    fn the_cleaning_keeps_at_most_thirty_seconds() {
        let f = clean_filter();
        assert!(f.starts_with("highpass") && f.ends_with("atrim=0:30"), "{f}");
        assert!(f.contains("stop_periods=-1") && f.contains("loudnorm"));
    }

    #[test]
    fn every_model_has_a_place_and_a_link() {
        let mut dests: Vec<&str> = MODELS.iter().map(|m| m.2).collect();
        dests.sort();
        dests.dedup();
        assert_eq!(dests.len(), MODELS.len(), "two models into one file");
        for (repo, file, dest) in MODELS {
            assert!(!dest.contains("..") && !dest.starts_with('/'));
            assert_eq!(model_url(repo, file), format!("https://huggingface.co/{repo}/resolve/main/{file}"));
        }
        // the server finds them where the install puts them
        for (_, _, dest) in MODELS {
            assert!(SERVER.contains(dest), "nv_seedvc.py does not load {dest}");
        }
    }

    #[test]
    fn a_plan_reads_from_the_page() {
        let p: ClonePlan = serde_json::from_value(json!({ "clips": [{ "path": "a.wav", "start": 2 }], "separate": true })).unwrap();
        assert_eq!(p.clips[0].end, 0.0);
        assert!(p.separate && p.name.is_empty());
    }

    #[test]
    fn the_seed_list_leaves_out_the_codec_it_does_not_use() {
        // dac is stubbed in the server; its package pins an old protobuf
        assert!(!REQ.lines().filter(|l| !l.starts_with('#')).any(|l| l.contains("descript")));
        assert!(SERVER.contains("dac.nn.quantize"));
    }

    #[test]
    fn the_pins_are_the_ones_seed_vc_needs() {
        for want in ["torch==2.11.0", "transformers==4.46.3", "numpy==1.26.4", "munch==4.0.0"] {
            assert!(REQ.lines().any(|l| l.trim() == want), "requirements-seedvc.txt lacks {want}");
        }
        assert_eq!(SEEDVC_COMMIT.len(), 40);
    }
}
