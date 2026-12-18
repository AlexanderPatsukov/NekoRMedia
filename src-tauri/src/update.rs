//! Updates from GitHub Releases (Settings → Updates, src/update.ts).
//!
//! The installed copy (NSIS, `uninstall.exe` beside the program) updates through tauri-plugin-updater: the signed
//! installer runs in passive mode and starts the new version. The portable folder updates here: the signed zip
//! from the same release is unpacked into `.update-tmp` beside the program, the program files are swapped in by
//! name (the running ones renamed to `.old`, which Windows allows), and the new copy starts, waits for this one to
//! exit and removes the `.old` files and `.update-tmp`. Only the files in `PROGRAM_FILES` are ever touched: the
//! person's data beside the program (`assistant\`, `browser\`, `Projects\`, …) is never listed, renamed or removed.
//!
//! Every download is checked against the minisign public key in tauri.conf.json (`plugins.updater.pubkey`); with
//! no key there, or in a dev build, nothing is checked and nothing changes.

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};

/// Where every release file must come from.
pub const DOWNLOADS: &str = "https://github.com/AlexanderPatsukov/NekoRMedia/releases/download/";
/// The newest published release's manifest (drafts and prereleases are not "latest").
const LATEST: &str = "https://github.com/AlexanderPatsukov/NekoRMedia/releases/latest/download/latest.json";

/// The program's own files, top level of its folder: what a portable update replaces, and nothing else.
/// The names match tauri.bundle.json (external binaries and resources) and the zip `npm run release` makes.
pub const PROGRAM_FILES: &[&str] = &[
    "ffmpeg.exe",
    "ffprobe.exe",
    "nv-raw.exe",
    "DirectML.dll",
    "onnxruntime.dll",
    "nv_micfx.dll",
    "ffmpeg-LICENSE.txt",
    "onnxruntime-LICENSE.txt",
    "DirectML-LICENSE.txt",
    // last: replaced once everything it needs is in place
    MAIN_EXE,
];
/// The program as it is named in the portable zip (the running copy may carry another name).
pub const MAIN_EXE: &str = "NekoRMedia.exe";
/// Scratch folder beside the program: the download and the unpacked files (on the program's own disk, so the
/// swap is a rename).
pub const TMP_DIR: &str = ".update-tmp";

const CHECK_TIMEOUT: Duration = Duration::from_secs(20);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30 * 60);

// ---------------------------------------------------------------- pure parts (tested below)

/// Whether `offered` is strictly newer than `current` (semver; a leading `v` is allowed).
pub fn newer(current: &str, offered: &str) -> bool {
    let p = |s: &str| semver::Version::parse(s.trim().trim_start_matches('v')).ok();
    match (p(current), p(offered)) {
        (Some(c), Some(o)) => o > c,
        _ => false,
    }
}

/// The portable zip a latest.json announces next to the installer (`"portable": { "url", "signature" }`).
#[derive(Debug, Clone, PartialEq)]
pub struct Portable {
    pub url: String,
    pub signature: String,
}

pub fn portable_of(raw: &serde_json::Value) -> Option<Portable> {
    let p = raw.get("portable")?;
    Some(Portable {
        url: p.get("url")?.as_str()?.to_string(),
        signature: p.get("signature")?.as_str()?.to_string(),
    })
}

/// A release file's address: https, this repository's releases, a plain file name.
pub fn allowed_url(u: &str) -> bool {
    let Some(rest) = u.strip_prefix(DOWNLOADS) else { return false };
    let mut parts = rest.split('/');
    let (Some(tag), Some(file), None) = (parts.next(), parts.next(), parts.next()) else { return false };
    !tag.is_empty() && !file.is_empty() && !u.contains("..") && !u.contains('?') && !u.contains('#') && !u.contains('%')
}

/// Hosts a GitHub release download may be redirected to.
pub fn allowed_host(host: &str) -> bool {
    let h = host.to_ascii_lowercase();
    h == "github.com" || h == "objects.githubusercontent.com" || h == "release-assets.githubusercontent.com" || h.ends_with(".githubusercontent.com")
}

/// Checks `data` against a minisign signature and public key, both base64 of the minisign text files (as Tauri's
/// signer writes them). When the signature names the version it was made for, it must be `version`.
pub fn verify(data: &[u8], sig_b64: &str, pubkey_b64: &str, version: &str) -> Result<(), String> {
    use base64::Engine;
    let text = |b: &str| -> Result<String, String> {
        let raw = base64::engine::general_purpose::STANDARD.decode(b.trim()).map_err(|e| format!("base64: {e}"))?;
        String::from_utf8(raw).map_err(|_| "not text".to_string())
    };
    let pk = minisign_verify::PublicKey::decode(&text(pubkey_b64)?).map_err(|e| format!("public key: {e}"))?;
    let sig = minisign_verify::Signature::decode(&text(sig_b64)?).map_err(|e| format!("signature: {e}"))?;
    pk.verify(data, &sig, true).map_err(|e| format!("signature does not match: {e}"))?;
    // the trusted comment is covered by the signature, so it is safe to read only now
    if let Some(signed) = sig.trusted_comment().split('\t').find_map(|f| f.strip_prefix("version:")) {
        let p = |s: &str| semver::Version::parse(s.trim().trim_start_matches('v')).ok();
        if p(signed).is_none() || p(signed) != p(version) {
            return Err(format!("signed for {signed}, offered as {version}"));
        }
    }
    Ok(())
}

/// The name a program file takes in the folder: the program itself keeps the running copy's own name.
fn target_name<'a>(name: &'a str, main: &'a str) -> &'a str {
    if name == MAIN_EXE {
        main
    } else {
        name
    }
}

/// Unpacks the program files of a portable zip into `dest` (top-level entries in `PROGRAM_FILES` only; anything
/// else in the zip is left out). The zip must hold the program.
pub fn unpack(zip_path: &Path, dest: &Path) -> Result<Vec<String>, String> {
    let f = std::fs::File::open(zip_path).map_err(|e| format!("open zip: {e}"))?;
    let mut z = zip::ZipArchive::new(f).map_err(|e| format!("read zip: {e}"))?;
    std::fs::create_dir_all(dest).map_err(|e| format!("create {}: {e}", dest.display()))?;
    let mut got = Vec::new();
    for i in 0..z.len() {
        let mut e = z.by_index(i).map_err(|e| format!("zip entry: {e}"))?;
        if !e.is_file() {
            continue;
        }
        // only a bare file name: no folders, no `..`, no drive or root
        let Some(rel) = e.enclosed_name() else { continue };
        let mut comps = rel.components();
        let (Some(std::path::Component::Normal(name)), None) = (comps.next(), comps.next()) else { continue };
        let Some(name) = name.to_str() else { continue };
        let Some(&known) = PROGRAM_FILES.iter().find(|p| p.eq_ignore_ascii_case(name)) else { continue };
        let out = dest.join(known);
        let mut w = std::fs::File::create(&out).map_err(|e| format!("write {known}: {e}"))?;
        std::io::copy(&mut e, &mut w).map_err(|e| format!("unpack {known}: {e}"))?;
        got.push(known.to_string());
    }
    if !got.iter().any(|n| n == MAIN_EXE) {
        return Err(format!("{MAIN_EXE} is not in the zip"));
    }
    Ok(got)
}

fn old_of(p: &Path) -> PathBuf {
    let mut s = p.as_os_str().to_os_string();
    s.push(".old");
    PathBuf::from(s)
}

/// What a swap changed, so it can be undone.
#[derive(Debug, Default)]
pub struct Swap {
    dir: PathBuf,
    /// target name, and whether an older file was moved aside to `<name>.old`
    done: Vec<(String, bool)>,
}

impl Swap {
    pub fn files(&self) -> Vec<String> {
        self.done.iter().map(|(n, _)| n.clone()).collect()
    }

    /// Puts every replaced file back from its `.old` (and removes the ones that were new).
    pub fn rollback(self) -> Result<(), String> {
        let mut bad = Vec::new();
        for (name, had_old) in self.done.iter().rev() {
            let t = self.dir.join(name);
            let undo = || -> std::io::Result<()> {
                if t.exists() {
                    std::fs::remove_file(&t)?;
                }
                if *had_old {
                    std::fs::rename(old_of(&t), &t)?;
                }
                Ok(())
            };
            if let Err(e) = undo() {
                bad.push(format!("{name}: {e}"));
            }
        }
        if bad.is_empty() {
            Ok(())
        } else {
            Err(bad.join("; "))
        }
    }
}

/// Replaces the program files in `dir` with the ones in `staged` (same disk): each existing file is renamed to
/// `<name>.old` first. On any failure everything replaced so far is put back, and the error says what failed.
/// `main` is the running program's file name, which the new program takes.
pub fn replace(dir: &Path, staged: &Path, main: &str) -> Result<Swap, String> {
    let mut swap = Swap { dir: dir.to_path_buf(), done: Vec::new() };
    for &name in PROGRAM_FILES {
        let src = staged.join(name);
        if !src.is_file() {
            continue;
        }
        let tname = target_name(name, main).to_string();
        let t = dir.join(&tname);
        let step = || -> Result<bool, String> {
            let old = old_of(&t);
            let had = t.exists();
            if had {
                if old.exists() {
                    std::fs::remove_file(&old).map_err(|e| format!("remove old {tname}.old: {e}"))?;
                }
                std::fs::rename(&t, &old).map_err(|e| format!("move aside {tname}: {e}"))?;
            }
            if let Err(e) = std::fs::rename(&src, &t) {
                if had {
                    let _ = std::fs::rename(&old, &t);
                }
                return Err(format!("put in {tname}: {e}"));
            }
            Ok(had)
        };
        match step() {
            Ok(had) => swap.done.push((tname, had)),
            Err(e) => {
                let back = swap.rollback();
                return Err(match back {
                    Ok(()) => e,
                    Err(b) => format!("{e}; and putting back failed: {b}"),
                });
            }
        }
    }
    if swap.done.is_empty() {
        return Err("nothing to replace".into());
    }
    Ok(swap)
}

/// Removes what an earlier update left beside the program: the `.old` program files and `.update-tmp`. Never
/// anything else. A file still held by another process (an audio effect keeps nv_micfx.dll) waits for the next start.
pub fn cleanup(dir: &Path, main: &str) -> Vec<String> {
    let mut gone = Vec::new();
    for &name in PROGRAM_FILES {
        let old = old_of(&dir.join(target_name(name, main)));
        if old.is_file() && std::fs::remove_file(&old).is_ok() {
            gone.push(old.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default());
        }
    }
    let tmp = dir.join(TMP_DIR);
    if tmp.is_dir() && std::fs::remove_dir_all(&tmp).is_ok() {
        gone.push(TMP_DIR.to_string());
    }
    gone
}

/// How this copy was put on the computer.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Kind {
    Installed,
    Portable,
    Dev,
}

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Kind::Installed => "installed",
            Kind::Portable => "portable",
            Kind::Dev => "dev",
        }
    }
}

/// The installer leaves `uninstall.exe` beside the program, in its own folder under %LOCALAPPDATA% (this
/// person) or Program Files (everyone).
pub fn kind_of(exe: &Path) -> Kind {
    if cfg!(debug_assertions) {
        return Kind::Dev;
    }
    let Some(dir) = exe.parent() else { return Kind::Portable };
    if dir.join("uninstall.exe").is_file() {
        return Kind::Installed;
    }
    let under = |var: &str| {
        std::env::var_os(var).map(PathBuf::from).is_some_and(|base| dir == base.join("NekoRMedia") || dir == base.join("Programs").join("NekoRMedia"))
    };
    if under("LOCALAPPDATA") || under("ProgramFiles") {
        return Kind::Installed;
    }
    Kind::Portable
}

// ---------------------------------------------------------------- start of the app

static STARTUP: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// Before anything else: a copy started by a portable update waits for the old one to exit (it holds the
/// window's data and the MCP port), then removes the `.old` files.
pub fn startup() {
    let args: Vec<String> = std::env::args().collect();
    if let Some(pid) = args.iter().position(|a| a == "--wait-pid").and_then(|i| args.get(i + 1)).and_then(|p| p.parse::<u32>().ok()) {
        wait_exit(pid, Duration::from_secs(15));
        note(format!("started after the update, waited for {pid}"));
    }
    let Ok(exe) = std::env::current_exe() else { return };
    if kind_of(&exe) != Kind::Portable {
        return;
    }
    let (Some(dir), Some(main)) = (exe.parent(), exe.file_name().and_then(|n| n.to_str())) else { return };
    let gone = cleanup(dir, main);
    if !gone.is_empty() {
        note(format!("removed after the update: {}", gone.join(", ")));
    }
}

fn note(s: String) {
    STARTUP.lock().unwrap().push(s);
}

/// Writes what `startup` did into the log (which starts later, in setup).
pub fn setup(app: &AppHandle) {
    for s in STARTUP.lock().unwrap().drain(..) {
        crate::applog::write("info", "update", &s);
    }
    app.manage(UpdState::default());
}

#[cfg(windows)]
fn wait_exit(pid: u32, max: Duration) {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};
    unsafe {
        let h = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if h.is_null() {
            return;
        }
        WaitForSingleObject(h, max.as_millis() as u32);
        CloseHandle(h);
    }
}

#[cfg(not(windows))]
fn wait_exit(_pid: u32, max: Duration) {
    std::thread::sleep(max.min(Duration::from_millis(500)));
}

// ---------------------------------------------------------------- commands

enum Ready {
    Installer(Vec<u8>),
    /// the unpacked program files
    Portable(PathBuf),
}

#[derive(Default)]
pub struct UpdState {
    pending: Mutex<Option<tauri_plugin_updater::Update>>,
    ready: Mutex<Option<(String, Ready)>>,
    task: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
}

fn pubkey(app: &AppHandle) -> String {
    app.config().plugins.0.get("updater").and_then(|u| u.get("pubkey")).and_then(|k| k.as_str()).unwrap_or("").trim().to_string()
}

fn exe() -> Result<(PathBuf, String), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let dir = exe.parent().ok_or("no folder")?.to_path_buf();
    let name = exe.file_name().and_then(|n| n.to_str()).ok_or("no name")?.to_string();
    Ok((dir, name))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    version: String,
    /// build date (YYYY-MM-DD), set by `npm run release`
    built: Option<String>,
    kind: &'static str,
    /// why updates are off: "dev" (a dev build), "no-key" (no public key in this build), or none
    off: Option<&'static str>,
}

#[tauri::command]
pub fn update_info(app: AppHandle) -> Info {
    let kind = std::env::current_exe().map(|e| kind_of(&e)).unwrap_or(Kind::Dev);
    let off = if kind == Kind::Dev {
        Some("dev")
    } else if pubkey(&app).is_empty() {
        Some("no-key")
    } else {
        None
    };
    Info {
        version: app.package_info().version.to_string(),
        built: option_env!("NV_BUILD_DATE").filter(|s| !s.is_empty()).map(String::from),
        kind: kind.name(),
        off,
    }
}

/// The manifest to read: the newest release, or (to try a prerelease) the release `NEKORMEDIA_UPDATE_TAG` names.
fn endpoint() -> String {
    let tag = std::env::var("NEKORMEDIA_UPDATE_TAG").unwrap_or_default();
    let ok = tag.starts_with('v') && tag.len() < 40 && tag[1..].chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-');
    if ok {
        format!("{DOWNLOADS}{tag}/latest.json")
    } else {
        LATEST.to_string()
    }
}

fn updater(app: &AppHandle, timeout: Duration) -> Result<tauri_plugin_updater::Updater, String> {
    use tauri_plugin_updater::UpdaterExt;
    let url = endpoint().parse().map_err(|e| format!("{e}"))?;
    let app2 = app.clone();
    app.updater_builder()
        .endpoints(vec![url])
        .map_err(|e| e.to_string())?
        .timeout(timeout)
        // redirects stay on GitHub (release files live on its githubusercontent hosts)
        .configure_client(|c| {
            c.redirect(reqwest::redirect::Policy::custom(|a| {
                let ok = a.previous().len() < 10 && a.url().scheme() == "https" && a.url().host_str().is_some_and(allowed_host);
                if ok {
                    a.follow()
                } else {
                    a.stop()
                }
            }))
        })
        // the installer exits the app: the same goodbyes as a normal close
        .on_before_exit(move || crate::shutdown(&app2))
        .build()
        .map_err(|e| e.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Offer {
    version: String,
    notes: String,
    date: Option<String>,
}

fn off_reason(app: &AppHandle) -> Option<&'static str> {
    update_info(app.clone()).off
}

/// Looks for a newer release. `Ok(None)`: this is the newest. Errors: "offline" (no answer), "dev", "no-key",
/// or what went wrong (into the log).
#[tauri::command]
pub async fn update_check(app: AppHandle, state: State<'_, UpdState>) -> Result<Option<Offer>, String> {
    if let Some(r) = off_reason(&app) {
        return Err(r.into());
    }
    let u = updater(&app, CHECK_TIMEOUT)?;
    let found = match u.check().await {
        Ok(f) => f,
        // no release with a manifest yet
        Err(tauri_plugin_updater::Error::ReleaseNotFound) => None,
        Err(tauri_plugin_updater::Error::Reqwest(e)) => {
            crate::applog::write("warn", "update", &format!("check: {e}"));
            return Err("offline".into());
        }
        Err(e) => {
            crate::applog::write("warn", "update", &format!("check: {e}"));
            return Err(e.to_string());
        }
    };
    let Some(up) = found else {
        *state.pending.lock().unwrap() = None;
        return Ok(None);
    };
    let current = app.package_info().version.to_string();
    if !newer(&current, &up.version) {
        return Ok(None);
    }
    let kind = std::env::current_exe().map(|e| kind_of(&e)).unwrap_or(Kind::Dev);
    let url_ok = match kind {
        Kind::Portable => portable_of(&up.raw_json).is_some_and(|p| allowed_url(&p.url)),
        _ => allowed_url(up.download_url.as_str()),
    };
    if !url_ok {
        crate::applog::write("warn", "update", &format!("{}: the release has no usable {} file", up.version, kind.name()));
        return Err("no-file".into());
    }
    crate::applog::write("info", "update", &format!("{} is available (this is {current})", up.version));
    let offer = Offer {
        version: up.version.clone(),
        notes: up.body.clone().unwrap_or_default(),
        date: up.date.map(|d| d.date().to_string()),
    };
    *state.pending.lock().unwrap() = Some(up);
    Ok(Some(offer))
}

#[derive(Serialize, Clone)]
struct Progress {
    got: u64,
    total: Option<u64>,
}

/// Starts downloading and checking the update found by `update_check`: `update://progress` while it comes, then
/// `update://downloaded` or `update://failed` with "offline", "signature", "not-writable: …" or what went wrong.
/// For the portable folder it also unpacks it into `.update-tmp`.
#[tauri::command]
pub fn update_download(app: AppHandle, state: State<'_, UpdState>) -> Result<(), String> {
    let up = state.pending.lock().unwrap().clone().ok_or("nothing to download")?;
    if state.ready.lock().unwrap().as_ref().is_some_and(|(v, _)| *v == up.version) {
        let _ = app.emit("update://downloaded", &up.version);
        return Ok(());
    }
    let pk = pubkey(&app);
    let app2 = app.clone();
    let job = tauri::async_runtime::spawn(async move {
        let version = up.version.clone();
        match download(app2.clone(), up, pk).await {
            Ok(()) => {
                let _ = app2.emit("update://downloaded", &version);
            }
            Err(e) => {
                let _ = app2.emit("update://failed", &e);
            }
        }
    });
    // a new download replaces one still running
    if let Some(old) = state.task.lock().unwrap().replace(job) {
        old.abort();
    }
    Ok(())
}

async fn download(app: AppHandle, up: tauri_plugin_updater::Update, pk: String) -> Result<(), String> {
    let kind = std::env::current_exe().map(|e| kind_of(&e)).unwrap_or(Kind::Dev);
    let mut got = 0u64;
    let mut last = std::time::Instant::now() - Duration::from_secs(1);
    let app3 = app.clone();
    let on_chunk = move |n: usize, total: Option<u64>| {
        got += n as u64;
        if last.elapsed() >= Duration::from_millis(150) || total == Some(got) {
            last = std::time::Instant::now();
            let _ = app3.emit("update://progress", Progress { got, total });
        }
    };
    let mut up = up;
    up.timeout = Some(DOWNLOAD_TIMEOUT);
    let ver = up.version.clone();
    let fail = move |e: tauri_plugin_updater::Error| -> String {
        crate::applog::write("warn", "update", &format!("download {ver}: {e}"));
        match e {
            tauri_plugin_updater::Error::Reqwest(_) | tauri_plugin_updater::Error::Network(_) => "offline".into(),
            tauri_plugin_updater::Error::Minisign(_) | tauri_plugin_updater::Error::SignedVersionMismatch { .. } => "signature".into(),
            e => e.to_string(),
        }
    };
    let ready = match kind {
        Kind::Portable => {
            let p = portable_of(&up.raw_json).filter(|p| allowed_url(&p.url)).ok_or("no-file")?;
            let mut pu = up.clone();
            pu.download_url = p.url.parse().map_err(|e| format!("{e}"))?;
            pu.signature = p.signature.clone();
            // the plugin checks the signature before it hands the bytes over
            let bytes = pu.download(on_chunk, || {}).await.map_err(fail)?;
            let (dir, _) = exe()?;
            let tmp = dir.join(TMP_DIR);
            let _ = std::fs::remove_dir_all(&tmp);
            let staged = tmp.join("new");
            let ver = up.version.clone();
            let staged2 = staged.clone();
            tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
                std::fs::create_dir_all(&tmp).map_err(|e| format!("not-writable: {e}"))?;
                let zip = tmp.join(format!("NekoRMedia_{ver}_x64-portable.zip"));
                std::fs::write(&zip, &bytes).map_err(|e| format!("not-writable: {e}"))?;
                // and once more on what is on the disk now
                let on_disk = std::fs::read(&zip).map_err(|e| e.to_string())?;
                verify(&on_disk, &p.signature, &pk, &ver).map_err(|e| {
                    crate::applog::write("warn", "update", &format!("portable zip: {e}"));
                    "signature".to_string()
                })?;
                let files = unpack(&zip, &staged2)?;
                crate::applog::write("info", "update", &format!("{ver} unpacked: {}", files.join(", ")));
                Ok(())
            })
            .await
            .map_err(|e| e.to_string())??;
            Ready::Portable(staged)
        }
        Kind::Installed => Ready::Installer(up.download(on_chunk, || {}).await.map_err(fail)?),
        Kind::Dev => return Err("dev".into()),
    };
    let st = app.state::<UpdState>();
    *st.ready.lock().unwrap() = Some((up.version.clone(), ready));
    crate::applog::write("info", "update", &format!("{} downloaded and checked", up.version));
    Ok(())
}

/// Stops a download and drops what it left.
#[tauri::command]
pub fn update_cancel(state: State<'_, UpdState>) {
    if let Some(j) = state.task.lock().unwrap().take() {
        j.abort();
    }
    if let Some((_, Ready::Portable(_))) = state.ready.lock().unwrap().take() {
        if let Ok((dir, _)) = exe() {
            let _ = std::fs::remove_dir_all(dir.join(TMP_DIR));
        }
    }
}

/// Puts the downloaded update in and restarts. The page has saved and asked first (src/update.ts).
#[tauri::command]
pub async fn update_install(app: AppHandle, state: State<'_, UpdState>) -> Result<(), String> {
    let (version, ready) = state.ready.lock().unwrap().take().ok_or("nothing downloaded")?;
    match ready {
        Ready::Installer(bytes) => {
            let up = state.pending.lock().unwrap().clone().ok_or("nothing downloaded")?;
            crate::applog::write("info", "update", &format!("installing {version}"));
            // runs the installer and exits (the installer starts the new version)
            up.install(&bytes).map_err(|e| {
                crate::applog::write("warn", "update", &format!("install {version}: {e}"));
                e.to_string()
            })
        }
        Ready::Portable(staged) => {
            let (dir, main) = exe()?;
            let swap = replace(&dir, &staged, &main).map_err(|e| {
                crate::applog::write("warn", "update", &format!("replace {version}: {e}"));
                format!("replace: {e}")
            })?;
            crate::applog::write("info", "update", &format!("{version} put in: {}", swap.files().join(", ")));
            let pid = std::process::id().to_string();
            let mut cmd = std::process::Command::new(dir.join(&main));
            cmd.current_dir(&dir).args(["--wait-pid", &pid]);
            if let Err(e) = cmd.spawn() {
                crate::applog::write("warn", "update", &format!("start {version}: {e}"));
                return Err(match swap.rollback() {
                    Ok(()) => format!("start: {e}"),
                    Err(b) => format!("start: {e}; putting back: {b}"),
                });
            }
            crate::shutdown(&app);
            app.exit(0);
            Ok(())
        }
    }
}

// ---------------------------------------------------------------- tests

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    // test keys made for these tests only (their secret halves were thrown away), and signatures of DATA
    const DATA: &[u8] = b"NekoRMedia portable 0.2.0";
    include!("update_test_keys.rs");

    #[test]
    fn versions() {
        assert!(newer("0.1.1", "0.1.2"));
        assert!(newer("0.1.9", "0.2.0"));
        assert!(newer("v0.1.0", "v1.0.0"));
        assert!(newer("0.2.0-beta.1", "0.2.0"));
        assert!(!newer("0.2.0", "0.2.0"));
        assert!(!newer("0.2.0", "0.1.9"));
        assert!(!newer("0.2.0", "0.2.0-beta.1"));
        assert!(!newer("0.2.0", "junk"));
        assert!(!newer("junk", "0.2.0"));
    }

    fn manifest(portable: bool) -> serde_json::Value {
        let mut v = serde_json::json!({
            "version": "0.2.0",
            "notes": "- Обновления из релизов\n- Быстрее экспорт",
            "pub_date": "2026-12-18T12:00:00Z",
            "platforms": { "windows-x86_64": {
                "url": "https://github.com/AlexanderPatsukov/NekoRMedia/releases/download/v0.2.0/NekoRMedia_0.2.0_x64-setup.exe",
                "signature": "c2ln"
            } }
        });
        if portable {
            v["portable"] = serde_json::json!({
                "url": "https://github.com/AlexanderPatsukov/NekoRMedia/releases/download/v0.2.0/NekoRMedia_0.2.0_x64-portable.zip",
                "signature": "cG9ydA=="
            });
        }
        v
    }

    #[test]
    fn manifest_parses_with_and_without_portable() {
        for portable in [false, true] {
            let m = manifest(portable);
            // the plugin reads the same file and must not trip over the extra field
            let r: tauri_plugin_updater::RemoteRelease = serde_json::from_value(m.clone()).expect("plugin parses it");
            assert_eq!(r.version.to_string(), "0.2.0");
            assert!(allowed_url(r.download_url("windows-x86_64").unwrap().as_str()));
            match portable_of(&m) {
                Some(p) => {
                    assert!(portable);
                    assert!(p.url.ends_with("_x64-portable.zip"));
                    assert!(allowed_url(&p.url));
                    assert_eq!(p.signature, "cG9ydA==");
                }
                None => assert!(!portable),
            }
        }
        assert_eq!(portable_of(&serde_json::json!({"portable": {"url": 3}})), None);
    }

    #[test]
    fn only_this_repository() {
        assert!(allowed_url("https://github.com/AlexanderPatsukov/NekoRMedia/releases/download/v0.2.0/a.zip"));
        for bad in [
            "http://github.com/AlexanderPatsukov/NekoRMedia/releases/download/v0.2.0/a.zip",
            "https://github.com/someone/NekoRMedia/releases/download/v0.2.0/a.zip",
            "https://github.com.evil.io/AlexanderPatsukov/NekoRMedia/releases/download/v0.2.0/a.zip",
            "https://github.com/AlexanderPatsukov/NekoRMedia/releases/download/v0.2.0/../../x/a.zip",
            "https://github.com/AlexanderPatsukov/NekoRMedia/releases/download/v0.2.0/a.zip?x=1",
            "https://github.com/AlexanderPatsukov/NekoRMedia/releases/download/a.zip",
        ] {
            assert!(!allowed_url(bad), "{bad}");
        }
        assert!(allowed_host("github.com"));
        assert!(allowed_host("release-assets.githubusercontent.com"));
        assert!(!allowed_host("githubusercontent.com.evil.io"));
        assert!(!allowed_host("example.com"));
    }

    #[test]
    fn signatures() {
        assert_eq!(verify(DATA, SIG_A, PUB_A, "0.2.0"), Ok(()));
        // signed for its version
        assert_eq!(verify(DATA, SIG_A_V, PUB_A, "0.2.0"), Ok(()));
        assert!(verify(DATA, SIG_A_V, PUB_A, "0.3.0").is_err());
        // a changed file
        let mut bad = DATA.to_vec();
        bad[0] ^= 1;
        assert!(verify(&bad, SIG_A, PUB_A, "0.2.0").is_err());
        // someone else's key, either way round
        assert!(verify(DATA, SIG_B, PUB_A, "0.2.0").is_err());
        assert!(verify(DATA, SIG_A, PUB_B, "0.2.0").is_err());
        // not a signature at all
        assert!(verify(DATA, "bm9wZQ==", PUB_A, "0.2.0").is_err());
        assert!(verify(DATA, SIG_A, "", "0.2.0").is_err());
    }

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("nv-update-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn put(p: &Path, s: &str) {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, s).unwrap();
    }

    fn read(p: &Path) -> String {
        std::fs::read_to_string(p).unwrap()
    }

    /// A portable folder with the person's data beside the program.
    fn folder(d: &Path) {
        put(&d.join("NekoRMedia.exe"), "exe 1");
        put(&d.join("ffmpeg.exe"), "ffmpeg 1");
        put(&d.join("nv_micfx.dll"), "micfx 1");
        put(&d.join("assistant/models/x.bin"), "model");
        put(&d.join("browser/profile/Cookies"), "cookies");
        put(&d.join("Projects/a.nekov"), "project");
        put(&d.join("notes.txt"), "mine");
    }

    fn data_intact(d: &Path) {
        assert_eq!(read(&d.join("assistant/models/x.bin")), "model");
        assert_eq!(read(&d.join("browser/profile/Cookies")), "cookies");
        assert_eq!(read(&d.join("Projects/a.nekov")), "project");
        assert_eq!(read(&d.join("notes.txt")), "mine");
    }

    #[test]
    fn program_files_never_data() {
        for p in PROGRAM_FILES {
            assert!(!p.contains('/') && !p.contains('\\'), "{p}");
            let l = p.to_ascii_lowercase();
            assert!(l.ends_with(".exe") || l.ends_with(".dll") || l.ends_with("-license.txt"), "{p}");
        }
        for data in ["assistant", "browser", "Projects", "settings.json", "notes.txt", TMP_DIR] {
            assert!(!PROGRAM_FILES.iter().any(|p| p.eq_ignore_ascii_case(data)));
        }
        // everything the installer puts beside the program is on the list
        let b: serde_json::Value = serde_json::from_str(include_str!("../tauri.bundle.json")).unwrap();
        for bin in b["bundle"]["externalBin"].as_array().unwrap() {
            let name = format!("{}.exe", bin.as_str().unwrap().rsplit('/').next().unwrap());
            assert!(PROGRAM_FILES.contains(&name.as_str()), "{name}");
        }
        for (_, to) in b["bundle"]["resources"].as_object().unwrap() {
            assert!(PROGRAM_FILES.contains(&to.as_str().unwrap()), "{to}");
        }
    }

    #[test]
    fn swap_and_cleanup() {
        let d = tmp("swap");
        folder(&d);
        let staged = d.join(TMP_DIR).join("new");
        put(&staged.join("NekoRMedia.exe"), "exe 2");
        put(&staged.join("ffmpeg.exe"), "ffmpeg 2");
        put(&staged.join("ffprobe.exe"), "ffprobe 2");
        let swap = replace(&d, &staged, "NekoRMedia.exe").unwrap();
        assert_eq!(swap.files(), vec!["ffmpeg.exe", "ffprobe.exe", "NekoRMedia.exe"]);
        assert_eq!(read(&d.join("NekoRMedia.exe")), "exe 2");
        assert_eq!(read(&d.join("NekoRMedia.exe.old")), "exe 1");
        assert_eq!(read(&d.join("ffmpeg.exe")), "ffmpeg 2");
        assert_eq!(read(&d.join("ffprobe.exe")), "ffprobe 2");
        // not in the new zip: stays as it was
        assert_eq!(read(&d.join("nv_micfx.dll")), "micfx 1");
        data_intact(&d);
        // the next start
        let gone = cleanup(&d, "NekoRMedia.exe");
        assert!(gone.contains(&"NekoRMedia.exe.old".to_string()) && gone.contains(&TMP_DIR.to_string()), "{gone:?}");
        assert!(!d.join("NekoRMedia.exe.old").exists() && !d.join("ffmpeg.exe.old").exists() && !d.join(TMP_DIR).exists());
        data_intact(&d);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn renamed_program_keeps_its_name() {
        let d = tmp("renamed");
        put(&d.join("Neko.exe"), "exe 1");
        let staged = d.join("staged");
        put(&staged.join("NekoRMedia.exe"), "exe 2");
        replace(&d, &staged, "Neko.exe").unwrap();
        assert_eq!(read(&d.join("Neko.exe")), "exe 2");
        assert!(!d.join("NekoRMedia.exe").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn failed_swap_puts_everything_back() {
        let d = tmp("rollback");
        folder(&d);
        put(&d.join("ffprobe.exe"), "ffprobe 1");
        // a stale `.old` that cannot be removed (a folder with something in it) stops the swap at ffprobe
        put(&d.join("ffprobe.exe.old/keep"), "x");
        let staged = d.join("staged");
        put(&staged.join("NekoRMedia.exe"), "exe 2");
        put(&staged.join("ffmpeg.exe"), "ffmpeg 2");
        put(&staged.join("ffprobe.exe"), "ffprobe 2");
        let e = replace(&d, &staged, "NekoRMedia.exe").unwrap_err();
        assert!(e.contains("ffprobe"), "{e}");
        assert_eq!(read(&d.join("NekoRMedia.exe")), "exe 1");
        assert_eq!(read(&d.join("ffmpeg.exe")), "ffmpeg 1");
        assert_eq!(read(&d.join("ffprobe.exe")), "ffprobe 1");
        assert!(!d.join("ffmpeg.exe.old").exists() && !d.join("NekoRMedia.exe.old").exists());
        data_intact(&d);
        // and an explicit undo after a good swap (the new copy would not start)
        let _ = std::fs::remove_dir_all(d.join("ffprobe.exe.old"));
        let swap = replace(&d, &staged, "NekoRMedia.exe").unwrap();
        swap.rollback().unwrap();
        assert_eq!(read(&d.join("NekoRMedia.exe")), "exe 1");
        assert_eq!(read(&d.join("ffmpeg.exe")), "ffmpeg 1");
        assert_eq!(read(&d.join("ffprobe.exe")), "ffprobe 1");
        data_intact(&d);
        let _ = std::fs::remove_dir_all(&d);
    }

    fn zip_of(path: &Path, files: &[(&str, &str)]) {
        let f = std::fs::File::create(path).unwrap();
        let mut z = zip::ZipWriter::new(f);
        let o = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        for (n, s) in files {
            z.start_file(*n, o).unwrap();
            z.write_all(s.as_bytes()).unwrap();
        }
        z.finish().unwrap();
    }

    #[test]
    fn unpack_takes_program_files_only() {
        let d = tmp("unpack");
        let zip = d.join("p.zip");
        zip_of(
            &zip,
            &[
                ("NekoRMedia.exe", "exe 2"),
                ("ffmpeg.exe", "ffmpeg 2"),
                ("Projects/a.nekov", "not ours"),
                ("../evil.exe", "no"),
                ("sub/ffprobe.exe", "no"),
                ("readme.txt", "no"),
            ],
        );
        let out = d.join("new");
        let got = unpack(&zip, &out).unwrap();
        assert_eq!(got, vec!["NekoRMedia.exe", "ffmpeg.exe"]);
        assert_eq!(read(&out.join("NekoRMedia.exe")), "exe 2");
        assert!(!out.join("Projects").exists() && !out.join("readme.txt").exists() && !out.join("ffprobe.exe").exists());
        assert!(!d.join("evil.exe").exists());
        // a zip without the program is refused
        let empty = d.join("e.zip");
        zip_of(&empty, &[("ffmpeg.exe", "x")]);
        assert!(unpack(&empty, &d.join("new2")).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }
}
