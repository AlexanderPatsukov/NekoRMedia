//! Locating and spawning ffmpeg / ffprobe.

use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::OnceLock;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

static FFMPEG: OnceLock<Option<PathBuf>> = OnceLock::new();
static FFPROBE: OnceLock<Option<PathBuf>> = OnceLock::new();

fn exe(name: &str) -> String {
    if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_string()
    }
}

fn find_binary(name: &str) -> Option<PathBuf> {
    let file = exe(name);
    // 1. next to our own executable (bundled builds)
    if let Ok(me) = std::env::current_exe() {
        if let Some(dir) = me.parent() {
            let p = dir.join(&file);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    // 2. NEKOVIDEO_FFMPEG_DIR override
    if let Ok(dir) = std::env::var("NEKOVIDEO_FFMPEG_DIR") {
        let p = PathBuf::from(dir).join(&file);
        if p.is_file() {
            return Some(p);
        }
    }
    // 3. PATH
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            let p = dir.join(&file);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

pub fn ffmpeg_path() -> Option<PathBuf> {
    FFMPEG.get_or_init(|| find_binary("ffmpeg")).clone()
}

pub fn ffprobe_path() -> Option<PathBuf> {
    FFPROBE.get_or_init(|| find_binary("ffprobe")).clone()
}

/// A Command that never flashes a console window on Windows.
pub fn command(bin: &PathBuf) -> Command {
    let mut c = Command::new(bin);
    #[cfg(windows)]
    c.creation_flags(CREATE_NO_WINDOW);
    c.stdin(Stdio::null());
    c
}

pub fn ffmpeg() -> anyhow::Result<Command> {
    let p = ffmpeg_path().ok_or_else(|| anyhow::anyhow!("ffmpeg not found on PATH"))?;
    let mut c = command(&p);
    c.args(["-hide_banner", "-nostdin", "-v", "error"]);
    Ok(c)
}

pub fn ffprobe() -> anyhow::Result<Command> {
    let p = ffprobe_path().ok_or_else(|| anyhow::anyhow!("ffprobe not found on PATH"))?;
    let mut c = command(&p);
    c.args(["-hide_banner", "-v", "error"]);
    Ok(c)
}

pub fn version() -> Option<String> {
    let p = ffmpeg_path()?;
    let out = command(&p).arg("-version").output().ok()?;
    let s = String::from_utf8_lossy(&out.stdout);
    s.lines().next().map(|l| l.to_string())
}

/// Encoders that actually initialise on this machine (hardware ones are tested).
pub fn working_encoders() -> Vec<String> {
    let Some(p) = ffmpeg_path() else { return vec![] };
    let listed = command(&p)
        .args(["-hide_banner", "-encoders"])
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
        .unwrap_or_default();
    let candidates = [
        "libx264",
        "libx265",
        "h264_nvenc",
        "hevc_nvenc",
        "av1_nvenc",
        "h264_qsv",
        "hevc_qsv",
        "h264_amf",
        "hevc_amf",
        "libsvtav1",
        "prores_ks",
    ];
    let mut ok = Vec::new();
    for enc in candidates {
        if !listed.contains(&format!(" {enc} ")) {
            continue;
        }
        let hw = enc.contains("nvenc") || enc.contains("qsv") || enc.contains("amf");
        if !hw {
            ok.push(enc.to_string());
            continue;
        }
        let status = command(&p)
            .args([
                "-hide_banner", "-v", "error", "-f", "lavfi", "-i",
                "color=c=black:s=256x256:d=0.1", "-frames:v", "1", "-c:v", enc, "-f", "null", "-",
            ])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        if matches!(status, Ok(s) if s.success()) {
            ok.push(enc.to_string());
        }
    }
    ok
}
