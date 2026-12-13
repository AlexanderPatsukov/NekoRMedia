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

/// The YUV matrix to turn a video's pixels into RGB with (ffmpeg's `in_color_matrix`): its own tag, or for an untagged
/// one what players and the webview's preview assume, BT.709 from 720 lines up and BT.601 below. ffmpeg alone reads
/// every untagged video as BT.601, so an untagged HD clip came out of the export (and its preview proxy) in other
/// colours than the preview showed.
pub fn source_matrix(path: &str, height: u32) -> &'static str {
    matrix_for(&color_space(path), height)
}

/// The video stream's `color_space` tag as ffprobe prints it ("bt709", "smpte170m", ...; empty when unknown).
pub fn color_space(path: &str) -> String {
    ffprobe()
        .ok()
        .and_then(|mut c| {
            c.args(["-select_streams", "v:0", "-show_entries", "stream=color_space", "-of", "csv=p=0"])
                .arg(path)
                .stderr(Stdio::null())
                .output()
                .ok()
        })
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default()
}

/// `source_matrix` for a stream's `color_space` tag as ffprobe prints it.
pub fn matrix_for(tag: &str, height: u32) -> &'static str {
    match tag.split(',').next().unwrap_or("").trim() {
        "" | "unknown" | "reserved" => {
            if height >= 720 {
                "bt709"
            } else {
                "bt601"
            }
        }
        _ => "auto",
    }
}

#[cfg(test)]
mod matrix_tests {
    use super::matrix_for;

    #[test]
    fn untagged_hd_reads_as_bt709_and_sd_as_bt601() {
        assert_eq!(matrix_for("", 1080), "bt709");
        assert_eq!(matrix_for("unknown", 720), "bt709");
        assert_eq!(matrix_for("unknown", 576), "bt601");
        assert_eq!(matrix_for("reserved\n", 2160), "bt709");
    }

    #[test]
    fn a_tag_is_kept() {
        assert_eq!(matrix_for("bt709", 480), "auto");
        assert_eq!(matrix_for("smpte170m", 1080), "auto");
        assert_eq!(matrix_for("bt2020nc", 2160), "auto");
    }
}
