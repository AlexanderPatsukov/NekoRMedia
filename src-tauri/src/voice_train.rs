//! Training a voice: an RVC v2 model (40 kHz, HiFi-GAN) of someone's voice from 10+ minutes of their speech.
//!
//! It runs Applio's own training scripts (MIT, already in the engine) one after the other, each as its own process
//! in the engine's venv with its caches inside `voice\`: preprocess (slices the speech), extract (pitch with RMVPE and
//! ContentVec features), train.py (epochs; its stdout gives one line per epoch) and extract_index.py. The working
//! files are `voice\train\<id>\` (Applio's "logs" folder points there) and are deleted after a good training unless
//! the person keeps them. The base G/D models training starts from are downloaded on the first training.
//!
//! "Stop and save": train.py keeps its latest checkpoint every few epochs and writes the small voice model only at its
//! last epoch, so a stop kills it and nv_train_finish.py turns that checkpoint into the model.
//!
//! The voice ends in the library as an ordinary RVC voice with kind "trained".
use crate::voice::{self, Which};
use crate::voice_seed::{clip_args, Clip};
use crate::media;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

const FINISH: &str = include_str!("../voice/nv_train_finish.py");
/// The rate the voice is trained at (Applio's usual one; its pretrained pair for it is below)
pub const RATE: u32 = 40_000;
/// The pretrained generator and discriminator training starts from (RVC v2 with pitch, HiFi-GAN, 40 kHz), from
/// Applio's own repository, with where they go under engine\. Their sha256 is taken at download into the manifest.
pub const PRETRAINED: &[(&str, &str)] = &[
    ("https://huggingface.co/IAHispano/Applio/resolve/main/Resources/pretrained_v2/f0G40k.pth", "applio/rvc/models/pretraineds/hifi-gan/f0G40k.pth"),
    ("https://huggingface.co/IAHispano/Applio/resolve/main/Resources/pretrained_v2/f0D40k.pth", "applio/rvc/models/pretraineds/hifi-gan/f0D40k.pth"),
];
/// Less speech than this (after the pauses are cut) makes a model that barely sounds like anyone; a few minutes
/// already work, only rougher than 10+ (the page says so)
pub const MIN_SECONDS: f64 = 60.0;
/// The checkpoint "stop and save" can fall back to is kept this often (every epoch would write ~1 GB each time)
pub const SAVE_EVERY: u32 = 5;

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TrainPlan {
    #[serde(default)]
    pub name: String,
    pub clips: Vec<Clip>,
    #[serde(default)]
    pub separate: bool,
    /// how many passes over the speech: 100 quick, 200 usual, 400 best
    #[serde(default = "default_epochs")]
    pub epochs: u32,
    /// keep voice\train\<id>\ after a good training
    #[serde(default)]
    pub keep: bool,
}

fn default_epochs() -> u32 {
    200
}

#[derive(Serialize, Clone, Default, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrainState {
    pub running: bool,
    pub name: String,
    /// cut, separate, base, slice, features, train, save, index, done
    pub stage: String,
    /// 0..1 over the whole job
    pub p: f64,
    pub epoch: u32,
    pub epochs: u32,
    /// seconds left in training, once two epochs were timed
    pub eta: Option<u64>,
    /// a stop was asked: what is trained so far is being saved
    pub stopping: bool,
    pub detail: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct TrainEnd {
    ok: bool,
    code: String,
    error: String,
    voice: Option<voice::VoiceItem>,
    /// it was stopped and saved before the last epoch
    early: bool,
    epoch: u32,
}

static STATE: Mutex<Option<TrainState>> = Mutex::new(None);
static STOP: AtomicBool = AtomicBool::new(false);
static ABORT: AtomicBool = AtomicBool::new(false);
static PID: Mutex<Option<u32>> = Mutex::new(None);

pub fn running() -> bool {
    STATE.lock().unwrap().as_ref().is_some_and(|s| s.running)
}

fn publish(app: &AppHandle, s: &TrainState) {
    *STATE.lock().unwrap() = Some(s.clone());
    let _ = app.emit("voice-train-progress", s);
}

/// Where the whole job is at a stage, `f` (0..1) of the way through it
pub fn overall(stage: &str, f: f64) -> f64 {
    let (a, b) = match stage {
        "cut" => (0.0, 0.02),
        "separate" => (0.02, 0.10),
        "base" => (0.10, 0.14),
        "slice" => (0.14, 0.18),
        "features" => (0.18, 0.28),
        "train" => (0.28, 0.96),
        "save" | "index" => (0.96, 0.99),
        _ => (1.0, 1.0),
    };
    a + (b - a) * f.clamp(0.0, 1.0)
}

/// train.py's line for an epoch: "<name> | epoch=12 | step=840 | time=… | training_speed=0:00:09"
pub fn epoch_of(line: &str) -> Option<u32> {
    let at = line.find("| epoch=")? + "| epoch=".len();
    line[at..].split(|c: char| !c.is_ascii_digit()).next()?.parse().ok()
}

/// Seconds left from the times the epochs so far took (the first one, which loads everything, is left out)
pub fn eta(times: &[f64], epoch: u32, epochs: u32) -> Option<u64> {
    let t = if times.len() > 1 { &times[1..] } else { return None };
    let avg = t.iter().sum::<f64>() / t.len() as f64;
    Some((avg * epochs.saturating_sub(epoch) as f64).round() as u64)
}

/// The small model a training wrote ("<id>_<epoch>e_<step>s.pth"), the one with the most epochs
pub fn trained_model(exp: &Path, id: &str) -> Option<(PathBuf, u32)> {
    let pre = format!("{id}_");
    std::fs::read_dir(exp)
        .ok()?
        .flatten()
        .filter_map(|e| {
            let n = e.file_name().to_string_lossy().into_owned();
            let rest = n.strip_prefix(&pre)?.strip_suffix(".pth")?;
            let ep: u32 = rest.split('e').next()?.parse().ok()?;
            rest[rest.find('e')?..].starts_with("e_").then_some((e.path(), ep))
        })
        .max_by_key(|(_, ep)| *ep)
}

/// A training's folder name: plain ASCII, because Applio's scripts take it on the command line
pub fn train_id(ns: u128) -> String {
    format!("nv{}", ns % 10_000_000_000)
}

/// One of Applio's scripts to its end; each line of its output goes to the log and to `line`.
fn step(engine: &Path, script: &[String], log: &Path, mut line: impl FnMut(&str)) -> Result<(), String> {
    let mut c = Command::new(voice::python(engine));
    c.args(script).current_dir(engine.join("applio"));
    voice::engine_env(&mut c, engine);
    c.env("APPLIO_LOGS_DIR", log.parent().and_then(Path::parent).unwrap_or(engine)).env("PYTHONUNBUFFERED", "1").env("PYTHONIOENCODING", "utf-8");
    voice::hidden(&mut c);
    let mut lf = std::fs::OpenOptions::new().create(true).append(true).open(log).map_err(err)?;
    let _ = writeln!(lf, "\n> {}", script.join(" "));
    let errf = lf.try_clone().map_err(err)?;
    let mut child = c.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(errf).spawn().map_err(|e| format!("failed: {e}"))?;
    *PID.lock().unwrap() = Some(child.id());
    if let Some(out) = child.stdout.take() {
        for l in BufReader::new(out).lines().map_while(Result::ok) {
            let _ = writeln!(lf, "{l}");
            line(&l);
        }
    }
    let st = child.wait().map_err(err)?;
    *PID.lock().unwrap() = None;
    if ABORT.load(Ordering::SeqCst) {
        return Err("cancelled".into());
    }
    if !st.success() && !STOP.load(Ordering::SeqCst) {
        return Err(format!("failed: {} ({})", script.first().map(String::as_str).unwrap_or(""), voice::tail(log, 6)));
    }
    Ok(())
}

fn check() -> Result<(), String> {
    if ABORT.load(Ordering::SeqCst) {
        Err("cancelled".into())
    } else {
        Ok(())
    }
}

fn s(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

fn train(app: &AppHandle, plan: &TrainPlan, st: &mut TrainState) -> Result<(voice::VoiceItem, bool, u32), String> {
    let engine = voice::engine_dir(app)?;
    let id = train_id(voice::now_ns());
    let root = voice::train_dir(app)?;
    let exp = root.join(&id);
    let data = exp.join("dataset");
    std::fs::create_dir_all(&data).map_err(err)?;
    let log = exp.join("train.log");
    let _ = std::fs::write(&log, format!("NekoRMedia voice training «{}», {} epochs\n", st.name, plan.epochs));
    let go = |stage: &str, f: f64, detail: String, st: &mut TrainState| {
        st.stage = stage.into();
        st.p = overall(stage, f);
        st.detail = detail;
        publish(app, st);
    };
    let gpu = std::fs::read_to_string(engine.join("ready.json")).ok().and_then(|s| serde_json::from_str::<Value>(&s).ok()).and_then(|v| v["gpu"].as_bool()).unwrap_or(false);
    let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(1, 8).to_string();
    let r = (|| {
        // 1. the pieces as mono wavs; with "separate", the voice off the music first (the engine's separator)
        let n = plan.clips.len().max(1) as f64;
        let pid = Mutex::new(None);
        for (i, c) in plan.clips.iter().enumerate() {
            go("cut", i as f64 / n, String::new(), st);
            check()?;
            let info = media::probe(&c.path).map_err(|e| format!("failed: {e}"))?;
            if !info.has_audio {
                return Err("noAudio".into());
            }
            let cut = exp.join(format!("cut{i}.wav"));
            let mut a = clip_args(c);
            a.extend(["-vn", "-ac", "1", "-ar", "44100", "-c:a", "pcm_s16le"].map(String::from));
            a.push(s(&cut));
            voice::run_ffmpeg(a, &ABORT, &pid)?;
            let mut take = cut.clone();
            if plan.separate {
                go("separate", i as f64 / n, String::new(), st);
                let p = voice::engine_call(app, Which::Main, "separate", json!({ "job": "train", "input": cut, "outDir": exp.join(format!("parts{i}")) }), Duration::from_secs(4 * 3600))?;
                check()?;
                take = PathBuf::from(p["vocals"].as_str().ok_or("failed: no vocals")?);
            }
            std::fs::rename(&take, data.join(format!("{i:03}.wav"))).or_else(|_| std::fs::copy(&take, data.join(format!("{i:03}.wav"))).map(|_| ())).map_err(err)?;
        }
        // the card is the training's now: the engines let go of it (they start again when next used)
        voice::stop();

        // 2. the base models it starts from, once
        let mut add = Vec::new();
        for (k, (url, dest)) in PRETRAINED.iter().enumerate() {
            let to = engine.join(dest);
            if to.is_file() && voice::size(&to) > 0 {
                continue;
            }
            check()?;
            let name = to.file_name().unwrap().to_string_lossy().into_owned();
            let sha = voice::download(url, &to, 0, None, |got, _| go("base", k as f64 / 2.0, format!("{name}: {} MB", got / 1_000_000), st))?;
            add.push(json!({ "file": dest, "url": url, "size": voice::size(&to), "sha256": sha }));
        }
        if !add.is_empty() {
            voice::write_manifest_with(&engine, add, json!({}))?;
        }

        // 3. sliced into short pieces (Applio's slicer drops the silence), then how long the speech is
        go("slice", 0.0, String::new(), st);
        step(&engine, &["rvc/train/preprocess/preprocess.py".into(), s(&exp), s(&data), RATE.to_string(), cores.clone(), "Automatic".into(), "False".into(), "3.0".into(), "0.3".into(), "none".into()], &log, |_| {})?;
        check()?;
        let secs = std::fs::read_to_string(exp.join("model_info.json")).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).and_then(|v| v["total_seconds"].as_f64()).unwrap_or(0.0);
        if secs < MIN_SECONDS {
            return Err(format!("tooShort: {secs:.0} s of speech"));
        }

        // 4. pitch and features
        go("features", 0.0, format!("{:.0}", secs / 60.0), st);
        let gpus = if gpu { "0" } else { "-" };
        step(&engine, &["rvc/train/extract/extract.py".into(), s(&exp), "rmvpe".into(), cores.clone(), gpus.into(), RATE.to_string(), "contentvec".into(), "None".into(), "2".into()], &log, |_| {})?;
        check()?;
        // the vocoder the finish step and the library read back
        if let Ok(t) = std::fs::read_to_string(exp.join("model_info.json")) {
            if let Ok(mut v) = serde_json::from_str::<Value>(&t) {
                v["vocoder"] = json!("HiFi-GAN");
                let _ = std::fs::write(exp.join("model_info.json"), serde_json::to_string_pretty(&v).unwrap());
            }
        }

        // 5. the epochs
        st.epochs = plan.epochs;
        go("train", 0.0, String::new(), st);
        let (pg, pd) = (s(&engine.join(PRETRAINED[0].1)), s(&engine.join(PRETRAINED[1].1)));
        let batch = if gpu { "8" } else { "4" };
        let mut times: Vec<f64> = Vec::new();
        let mut last = Instant::now();
        let args: Vec<String> = vec![
            "rvc/train/train.py".into(),
            id.clone(),
            SAVE_EVERY.to_string(),
            plan.epochs.to_string(),
            pg,
            pd,
            gpus.into(),
            batch.into(),
            RATE.to_string(),
            "True".into(),  // only the latest checkpoint
            "False".into(), // no small model every few epochs
            "False".into(), // the data stays in memory, not on the card
            "False".into(), // nothing from an earlier attempt to clean
            "HiFi-GAN".into(),
            "False".into(),
        ];
        step(&engine, &args, &log, |l| {
            if let Some(ep) = epoch_of(l) {
                times.push(last.elapsed().as_secs_f64());
                last = Instant::now();
                st.epoch = ep;
                st.eta = eta(&times, ep, plan.epochs);
                st.stage = "train".into();
                st.p = overall("train", ep as f64 / plan.epochs.max(1) as f64);
                publish(app, st);
            }
        })?;
        check()?;
        let early = STOP.load(Ordering::SeqCst);
        // 6. the small model: train.py's own at its last epoch, or the latest checkpoint's after a stop
        let model = match (early, trained_model(&exp, &id)) {
            (false, Some(m)) => m,
            _ => {
                st.stopping = true;
                go("save", 0.0, String::new(), st);
                let mut saved = None;
                let fin = engine.join("nv_train_finish.py");
                std::fs::write(&fin, FINISH).map_err(err)?;
                STOP.store(false, Ordering::SeqCst);
                step(&engine, &[s(&fin), s(&exp), id.clone()], &log, |l| {
                    if let Some(rest) = l.strip_prefix("NV_SAVED ") {
                        if let Some((p, ep)) = rest.rsplit_once(' ') {
                            saved = Some((PathBuf::from(p), ep.parse().unwrap_or(0)));
                        }
                    }
                })
                .map_err(|e| if e.contains("NV_NOTHING") { "tooEarly".to_string() } else { e })?;
                saved.ok_or("tooEarly")?
            }
        };
        // 7. the index (how much like the voice it sounds)
        go("index", 0.0, String::new(), st);
        let _ = step(&engine, &["rvc/train/process/extract_index.py".into(), s(&exp), "Auto".into()], &log, |_| {});
        let index = exp.join(format!("{id}.index"));
        let name = if st.name.is_empty() { "Voice".to_string() } else { st.name.clone() };
        let v = voice::make_trained(app, &model.0, index.is_file().then_some(index.as_path()), &name)?;
        Ok((v, early, model.1))
    })();
    // the working files go after a good training (unless kept) and after a cancel; a failure keeps them for the log
    match &r {
        Ok(_) if !plan.keep => {
            let _ = std::fs::remove_dir_all(&exp);
        }
        Err(e) if e == "cancelled" => {
            let _ = std::fs::remove_dir_all(&exp);
        }
        Err(e) => crate::elog!("voice training: {e}"),
        _ => {}
    }
    r
}

/// Starts a training in the background: "voice-train-progress" events while it runs, one "voice-train-end".
#[tauri::command]
pub fn voice_train_start(app: AppHandle, plan: TrainPlan) -> Result<(), String> {
    if !voice::installed(&voice::engine_dir(&app)?) {
        return Err("noEngine".into());
    }
    if plan.clips.is_empty() {
        return Err("noAudio".into());
    }
    if crate::voice_live::is_on() {
        return Err("liveOn".into());
    }
    if voice::busy_files() || voice::INSTALLING.load(Ordering::SeqCst) {
        return Err("busy".into());
    }
    {
        let mut g = STATE.lock().unwrap();
        if g.as_ref().is_some_and(|s| s.running) {
            return Err("busy".into());
        }
        let name = if plan.name.trim().is_empty() {
            voice::voice_name(&Path::new(&plan.clips[0].path).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default())
        } else {
            plan.name.trim().chars().take(80).collect()
        };
        *g = Some(TrainState { running: true, name, stage: "cut".into(), epochs: plan.epochs.clamp(10, 1000), ..Default::default() });
    }
    STOP.store(false, Ordering::SeqCst);
    ABORT.store(false, Ordering::SeqCst);
    let mut plan = plan;
    plan.epochs = plan.epochs.clamp(10, 1000);
    std::thread::spawn(move || {
        let mut st = STATE.lock().unwrap().clone().unwrap_or_default();
        let r = train(&app, &plan, &mut st);
        st.running = false;
        st.stopping = false;
        st.eta = None;
        let end = match r {
            Ok((v, early, epoch)) => {
                st.stage = "done".into();
                st.p = 1.0;
                TrainEnd { ok: true, code: String::new(), error: String::new(), voice: Some(v), early, epoch }
            }
            Err(e) => {
                let code = code_of(&e);
                TrainEnd { ok: false, code, error: e, voice: None, early: false, epoch: st.epoch }
            }
        };
        *STATE.lock().unwrap() = Some(st);
        let _ = app.emit("voice-train-end", end);
    });
    Ok(())
}

/// The error's code for the page ("tooShort: 120 s" → "tooShort")
pub fn code_of(e: &str) -> String {
    let c: String = e.chars().take_while(|c| c.is_ascii_alphabetic()).collect();
    if ["cancelled", "tooShort", "tooEarly", "noAudio", "noEngine", "offline", "disk", "busy", "liveOn"].contains(&c.as_str()) {
        c
    } else {
        "failed".into()
    }
}

/// "Stop and save" while it trains; before the epochs start, a stop is a cancel (there is nothing to save yet).
#[tauri::command]
pub fn voice_train_stop(app: AppHandle) {
    let stage = STATE.lock().unwrap().as_ref().filter(|s| s.running).map(|s| s.stage.clone());
    let Some(stage) = stage else { return };
    if stage == "train" {
        STOP.store(true, Ordering::SeqCst);
        if let Some(st) = STATE.lock().unwrap().as_mut() {
            st.stopping = true;
            let _ = app.emit("voice-train-progress", st.clone());
        }
    } else if stage == "save" || stage == "index" {
        return;
    } else {
        ABORT.store(true, Ordering::SeqCst);
        if stage == "separate" && voice::engine_addr(Which::Main).is_some() {
            let a = app.clone();
            std::thread::spawn(move || {
                let _ = voice::engine_call(&a, Which::Main, "cancel", json!({ "job": "train" }), Duration::from_secs(5));
            });
        }
    }
    if let Some(pid) = *PID.lock().unwrap() {
        voice::kill(pid);
    }
}

#[tauri::command]
pub fn voice_train_state() -> Option<TrainState> {
    STATE.lock().unwrap().clone()
}

/// The app is closing: the training ends with it (nothing is saved).
pub fn cancel_all() {
    ABORT.store(true, Ordering::SeqCst);
    if let Some(pid) = *PID.lock().unwrap() {
        voice::kill(pid);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_epoch_line_is_read() {
        assert_eq!(epoch_of("nv123 | epoch=12 | step=840 | time=10:01:02 | training_speed=0:00:09"), Some(12));
        assert_eq!(epoch_of("nv123 | epoch=7 | step=1 | time=x | training_speed=y | lowest_value=1.2 (epoch 3 and step 2)"), Some(7));
        assert_eq!(epoch_of("Starting training..."), None);
        assert_eq!(epoch_of("Loaded pretrained (G) 'x'"), None);
    }

    #[test]
    fn time_left_leaves_the_first_epoch_out() {
        assert_eq!(eta(&[30.0], 1, 100), None);
        assert_eq!(eta(&[30.0, 10.0, 12.0], 3, 103), Some(1100));
        assert_eq!(eta(&[30.0, 10.0], 200, 200), Some(0));
    }

    #[test]
    fn the_whole_job_moves_forward_through_its_stages() {
        let mut last = -1.0;
        for st in ["cut", "separate", "base", "slice", "features", "train", "save", "done"] {
            for f in [0.0, 0.5, 1.0] {
                let p = overall(st, f);
                assert!(p >= last, "{st} {f}");
                last = p;
            }
        }
        assert_eq!(overall("done", 0.0), 1.0);
    }

    #[test]
    fn the_model_with_the_most_epochs_is_taken() {
        let d = std::env::temp_dir().join(format!("nv_train_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        for f in ["nv1_10e_400s.pth", "nv1_200e_8000s.pth", "nv1_35e_0s.pth", "G_2333333.pth", "nv1.index", "nv2_900e_1s.pth"] {
            std::fs::write(d.join(f), b"x").unwrap();
        }
        let (p, ep) = trained_model(&d, "nv1").unwrap();
        assert_eq!(ep, 200);
        assert!(p.ends_with("nv1_200e_8000s.pth"));
        assert!(trained_model(&d, "nv3").is_none());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_training_folder_is_plain_ascii() {
        let id = train_id(1_734_000_000_123_456_789);
        assert!(id.starts_with("nv") && id.chars().all(|c| c.is_ascii_alphanumeric()));
    }

    #[test]
    fn errors_come_to_the_page_as_codes() {
        assert_eq!(code_of("tooShort: 120 s of speech"), "tooShort");
        assert_eq!(code_of("cancelled"), "cancelled");
        assert_eq!(code_of("failed: rvc/train/train.py (CUDA out of memory)"), "failed");
        assert_eq!(code_of("Traceback"), "failed");
    }

    #[test]
    fn a_plan_reads_from_the_page_with_its_defaults() {
        let p: TrainPlan = serde_json::from_str(r#"{"clips":[{"path":"a.mp3"}]}"#).unwrap();
        assert_eq!(p.epochs, 200);
        assert!(!p.keep && !p.separate);
    }

    #[test]
    fn the_finish_step_prints_what_the_app_reads() {
        assert!(FINISH.contains("NV_SAVED") && FINISH.contains("NV_NOTHING") && FINISH.contains("G_*.pth"));
        assert!(PRETRAINED.iter().all(|(u, d)| u.starts_with("https://huggingface.co/") && d.starts_with("applio/rvc/models/pretraineds/")));
    }
}
