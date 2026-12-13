//! Media probing, preview-compatibility (remux / proxy), thumbnails and waveforms.
//! Media is always referenced by its original path; caches live in the app data dir.

use crate::ffmpeg;
use serde::{Deserialize, Serialize};
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::Stdio;

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct MediaInfo {
    pub path: String,
    pub name: String,
    pub kind: String, // video | audio | image
    pub duration: f64,
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub has_video: bool,
    pub has_audio: bool,
    pub container: String,
    pub vcodec: String,
    pub acodec: String,
    pub size: u64,
}

const IMAGE_EXT: &[&str] = &["png", "jpg", "jpeg", "webp", "bmp", "gif", "tif", "tiff"];

fn parse_rate(s: &str) -> f64 {
    let mut it = s.split('/');
    let a: f64 = it.next().and_then(|x| x.parse().ok()).unwrap_or(0.0);
    let b: f64 = it.next().and_then(|x| x.parse().ok()).unwrap_or(1.0);
    if b == 0.0 {
        0.0
    } else {
        a / b
    }
}

pub fn probe(path: &str) -> anyhow::Result<MediaInfo> {
    let p = Path::new(path);
    if !p.is_file() {
        anyhow::bail!("file not found: {path}");
    }
    let size = std::fs::metadata(p).map(|m| m.len()).unwrap_or(0);
    let ext = p
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let out = ffmpeg::ffprobe()?
        .args(["-print_format", "json", "-show_format", "-show_streams"])
        .arg(path)
        .output()?;
    if !out.status.success() {
        anyhow::bail!(
            "ffprobe failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    let v: serde_json::Value = serde_json::from_slice(&out.stdout)?;
    let mut info = MediaInfo {
        path: path.to_string(),
        name: p
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default(),
        size,
        ..Default::default()
    };
    info.container = v["format"]["format_name"].as_str().unwrap_or("").to_string();
    info.duration = v["format"]["duration"]
        .as_str()
        .and_then(|d| d.parse().ok())
        .unwrap_or(0.0);
    if let Some(streams) = v["streams"].as_array() {
        for s in streams {
            match s["codec_type"].as_str() {
                Some("video") if !info.has_video => {
                    let attached = s["disposition"]["attached_pic"].as_i64() == Some(1);
                    if attached {
                        continue;
                    }
                    info.has_video = true;
                    info.vcodec = s["codec_name"].as_str().unwrap_or("").to_string();
                    info.width = s["width"].as_u64().unwrap_or(0) as u32;
                    info.height = s["height"].as_u64().unwrap_or(0) as u32;
                    let rate = parse_rate(s["avg_frame_rate"].as_str().unwrap_or("0/1"));
                    info.fps = if rate > 0.0 {
                        rate
                    } else {
                        parse_rate(s["r_frame_rate"].as_str().unwrap_or("0/1"))
                    };
                    // rotation metadata (phones): swap dims
                    let rot = s["side_data_list"]
                        .as_array()
                        .and_then(|l| l.iter().find_map(|d| d["rotation"].as_i64()))
                        .unwrap_or(0);
                    if rot.abs() == 90 || rot.abs() == 270 {
                        std::mem::swap(&mut info.width, &mut info.height);
                    }
                }
                Some("audio") if !info.has_audio => {
                    info.has_audio = true;
                    info.acodec = s["codec_name"].as_str().unwrap_or("").to_string();
                }
                _ => {}
            }
        }
    }
    let is_image = IMAGE_EXT.contains(&ext.as_str())
        || info.container.contains("image2")
        || info.container.ends_with("_pipe");
    info.kind = if is_image && ext != "gif" {
        info.duration = 0.0;
        "image".into()
    } else if info.has_video {
        "video".into()
    } else if info.has_audio {
        "audio".into()
    } else {
        anyhow::bail!("no audio or video streams in {path}");
    };
    Ok(info)
}

/// What the WebView2 media pipeline can decode directly.
fn webview_container_ok(container: &str, ext: &str) -> bool {
    let c = container;
    (c.contains("mp4") || c.contains("mov") || c.contains("webm") || c.contains("mp3") || c.contains("wav") || c.contains("ogg") || c.contains("flac") || c.contains("aac"))
        && !matches!(ext, "mkv" | "avi" | "flv" | "ts" | "mts" | "m2ts" | "wmv")
}
fn webview_vcodec_ok(v: &str) -> bool {
    matches!(v, "h264" | "vp8" | "vp9" | "av1" | "")
}
fn webview_acodec_ok(a: &str) -> bool {
    matches!(a, "aac" | "mp3" | "opus" | "vorbis" | "flac" | "pcm_s16le" | "pcm_s24le" | "pcm_f32le" | "")
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PlayPlan {
    /// direct | remux | proxy
    pub mode: String,
    pub play_path: String,
}

pub fn cache_key(path: &str) -> String {
    let mut h = DefaultHasher::new();
    path.hash(&mut h);
    if let Ok(m) = std::fs::metadata(path) {
        m.len().hash(&mut h);
        if let Ok(t) = m.modified() {
            t.hash(&mut h);
        }
    }
    format!("{:016x}", h.finish())
}

pub fn play_plan(info: &MediaInfo, cache_dir: &Path) -> PlayPlan {
    if info.kind == "image" {
        return PlayPlan { mode: "direct".into(), play_path: info.path.clone() };
    }
    let ext = Path::new(&info.path)
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let cont_ok = webview_container_ok(&info.container, &ext);
    let v_ok = !info.has_video || webview_vcodec_ok(&info.vcodec);
    let a_ok = !info.has_audio || webview_acodec_ok(&info.acodec);
    if cont_ok && v_ok && a_ok {
        return PlayPlan { mode: "direct".into(), play_path: info.path.clone() };
    }
    let key = cache_key(&info.path);
    let suffix = if info.kind == "audio" { "m4a" } else { "mp4" };
    let mode = if v_ok { "remux" } else { "proxy" };
    let out = cache_dir.join(format!("{key}.{mode}.{suffix}"));
    PlayPlan { mode: mode.into(), play_path: out.to_string_lossy().to_string() }
}

/// Builds the remux / proxy file. `progress` receives 0..1.
pub fn build_play_file(
    info: &MediaInfo,
    plan: &PlayPlan,
    mut progress: impl FnMut(f64),
) -> anyhow::Result<()> {
    if plan.mode == "direct" || Path::new(&plan.play_path).is_file() {
        return Ok(());
    }
    let tmp = format!("{}.part.{}", plan.play_path, if info.kind == "audio" { "m4a" } else { "mp4" });
    let mut cmd = ffmpeg::ffmpeg()?;
    cmd.args(["-y", "-i"]).arg(&info.path);
    if info.has_video {
        cmd.args(["-map", "0:v:0"]);
    }
    if info.has_audio {
        cmd.args(["-map", "0:a:0?"]);
    }
    if plan.mode == "remux" {
        cmd.args(["-c:v", "copy"]);
    } else {
        // preview proxy: fast H.264, at most 1920 wide, keyframe every 15 frames for snappy scrubbing; an untagged HD
        // source is read as BT.709 (ffmpeg alone would take BT.601 and shift its colours on the way to BT.709)
        let m = ffmpeg::source_matrix(&info.path, info.height);
        cmd.args([
            "-vf", format!("scale='min(1920,iw)':-2:in_color_matrix={m}:out_color_matrix=bt709:out_range=tv,format=yuv420p,{}", crate::export::BT709_TAGS).as_str(),
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-g", "15", "-pix_fmt", "yuv420p",
        ]);
    }
    if info.has_audio {
        if webview_acodec_ok(&info.acodec) && info.acodec != "flac" && !info.acodec.starts_with("pcm") {
            cmd.args(["-c:a", "copy"]);
        } else {
            cmd.args(["-c:a", "aac", "-b:a", "256k"]);
        }
    }
    cmd.args(["-movflags", "+faststart", "-progress", "pipe:1", "-nostats"]);
    cmd.arg(&tmp);
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn()?;
    let stdout = child.stdout.take().unwrap();
    let dur = info.duration.max(0.001);
    for line in BufReader::new(stdout).lines().map_while(Result::ok) {
        if let Some(us) = line.strip_prefix("out_time_us=") {
            if let Ok(us) = us.trim().parse::<f64>() {
                progress((us / 1e6 / dur).clamp(0.0, 1.0));
            }
        }
    }
    let mut err = String::new();
    if let Some(mut e) = child.stderr.take() {
        let _ = e.read_to_string(&mut err);
    }
    let status = child.wait()?;
    if !status.success() {
        let _ = std::fs::remove_file(&tmp);
        anyhow::bail!("ffmpeg proxy failed: {}", err.trim());
    }
    std::fs::rename(&tmp, &plan.play_path)?;
    progress(1.0);
    Ok(())
}

/// Thumbnails at evenly spaced times; returns file paths (cached).
pub fn thumbnails(info: &MediaInfo, count: usize, cache_dir: &Path) -> anyhow::Result<Vec<String>> {
    let key = cache_key(&info.path);
    let dir = cache_dir.join(format!("{key}.thumbs"));
    std::fs::create_dir_all(&dir)?;
    let mut out = Vec::new();
    if info.kind == "image" {
        let file = dir.join("0.jpg");
        if !file.is_file() {
            let st = ffmpeg::ffmpeg()?
                .arg("-y").arg("-i").arg(&info.path)
                .args(["-frames:v", "1", "-vf", "scale=-2:96"])
                .arg(&file)
                .status()?;
            if !st.success() {
                anyhow::bail!("thumbnail failed");
            }
        }
        out.push(file.to_string_lossy().to_string());
        return Ok(out);
    }
    if !info.has_video {
        return Ok(out);
    }
    let count = count.max(1);
    let files: Vec<PathBuf> = (0..count).map(|i| dir.join(format!("{i}.jpg"))).collect();
    use rayon::prelude::*;
    files.par_iter().enumerate().for_each(|(i, file)| {
        if file.is_file() {
            return;
        }
        let t = if count == 1 { 0.0 } else { info.duration * (i as f64 + 0.5) / count as f64 };
        if let Ok(mut c) = ffmpeg::ffmpeg() {
            let _ = c
                .arg("-y")
                .args(["-ss", &format!("{t:.3}")])
                .arg("-i")
                .arg(&info.path)
                .args(["-frames:v", "1", "-vf", "scale=-2:96", "-q:v", "5"])
                .arg(file)
                .status();
        }
    });
    for f in files {
        if f.is_file() {
            out.push(f.to_string_lossy().to_string());
        } else {
            out.push(String::new());
        }
    }
    Ok(out)
}

/// Peak envelope: one u8 per 10 ms of mono audio.
pub fn waveform(path: &str, cache_dir: &Path) -> anyhow::Result<Vec<u8>> {
    let key = cache_key(path);
    let file = cache_dir.join(format!("{key}.peaks"));
    if let Ok(b) = std::fs::read(&file) {
        return Ok(b);
    }
    let mut child = ffmpeg::ffmpeg()?
        .arg("-i")
        .arg(path)
        .args(["-vn", "-ac", "1", "-ar", "8000", "-f", "s16le", "-"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let mut stdout = child.stdout.take().unwrap();
    let mut peaks = Vec::new();
    let mut buf = vec![0u8; 160 * 64];
    let mut carry: Vec<u8> = Vec::new();
    loop {
        let n = stdout.read(&mut buf)?;
        if n == 0 {
            break;
        }
        carry.extend_from_slice(&buf[..n]);
        let block = 160; // 80 samples * 2 bytes = 10ms @ 8 kHz
        let full = carry.len() / block * block;
        for chunk in carry[..full].chunks(block) {
            let mut m: i32 = 0;
            for s in chunk.chunks(2) {
                let v = i16::from_le_bytes([s[0], s[1]]) as i32;
                m = m.max(v.abs());
            }
            // perceptual-ish curve so quiet speech stays visible
            let lin = m as f64 / 32768.0;
            let db = 20.0 * lin.max(1e-5).log10();
            let norm = ((db + 48.0) / 48.0).clamp(0.0, 1.0);
            peaks.push((norm * 255.0) as u8);
        }
        carry.drain(..full);
    }
    let _ = child.wait();
    let _ = std::fs::write(&file, &peaks);
    Ok(peaks)
}
