//! Audio analysis and processing through ffmpeg: silence ranges (jump cuts, ducking), loudness
//! measurement (export normalisation) and cached noise-reduced copies of sources.
use crate::ffmpeg;
use serde::Serialize;
use std::io::Read;
use std::path::Path;
use std::process::Stdio;

fn stderr_of(mut cmd: std::process::Command) -> anyhow::Result<String> {
    cmd.stdout(Stdio::null()).stderr(Stdio::piped());
    let mut child = cmd.spawn()?;
    let mut s = String::new();
    child.stderr.take().unwrap().read_to_string(&mut s)?;
    child.wait()?;
    Ok(s)
}

fn num_after(line: &str, key: &str) -> Option<f64> {
    let i = line.find(key)? + key.len();
    let rest = line[i..].trim_start();
    let end = rest.find(|c: char| !(c.is_ascii_digit() || c == '.' || c == '-' || c == 'e' || c == '+')).unwrap_or(rest.len());
    rest[..end].parse().ok()
}

/// Silent stretches of `path` between source seconds `from` and `to`, in source seconds.
pub fn silences(path: &str, from: f64, to: f64, noise_db: f64, min_dur: f64) -> anyhow::Result<Vec<[f64; 2]>> {
    let mut cmd = ffmpeg::ffmpeg()?;
    cmd.args(["-v", "info", "-nostats", "-ss", &format!("{from:.6}"), "-t", &format!("{:.6}", (to - from).max(0.0))]);
    cmd.arg("-i").arg(path);
    cmd.args(["-map", "0:a:0", "-ac", "1", "-af", &format!("silencedetect=noise={noise_db:.1}dB:d={min_dur:.3}"), "-f", "null", "-"]);
    let log = stderr_of(cmd)?;
    let mut out = Vec::new();
    let mut open: Option<f64> = None;
    for line in log.lines() {
        if let Some(s) = num_after(line, "silence_start:") {
            open = Some(s.max(0.0));
        } else if let Some(e) = num_after(line, "silence_end:") {
            out.push([from + open.take().unwrap_or(0.0), from + e]);
        }
    }
    if let Some(s) = open {
        out.push([from + s, to]);
    }
    Ok(out)
}

#[derive(Serialize, Clone, Copy, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Loudness {
    /// integrated loudness, LUFS
    pub integrated: f64,
    /// true peak, dBTP
    pub peak: f64,
}

fn parse_ebur128(log: &str) -> Loudness {
    // the summary at the end: "I:  -18.3 LUFS" ... "Peak:  -0.4 dBFS"
    let mut l = Loudness { integrated: -70.0, peak: -70.0 };
    let summary = log.rfind("Summary:").map(|i| &log[i..]).unwrap_or(log);
    for line in summary.lines() {
        if let Some(v) = num_after(line, "I:") {
            l.integrated = v;
        }
        if let Some(v) = num_after(line, "Peak:") {
            l.peak = v;
        }
    }
    l
}

/// Loudness of a raw 48 kHz stereo f32 mix (the exporter's intermediate file).
pub fn loudness_of_mix(mix: &Path, sr: u32) -> anyhow::Result<Loudness> {
    let mut cmd = ffmpeg::ffmpeg()?;
    cmd.args(["-v", "info", "-nostats", "-f", "f32le", "-ar", &sr.to_string(), "-ac", "2", "-i"]).arg(mix);
    cmd.args(["-af", "ebur128=peak=true", "-f", "null", "-"]);
    Ok(parse_ebur128(&stderr_of(cmd)?))
}

/// A noise-reduced copy of the source's first audio stream (cached; `amount` is the reduction in dB).
/// A copy of `path`'s audio run through `filters` (the clip's repair effects: export::repair_filters), cached by
/// what was asked; the clip then plays and exports from it.
pub fn repaired(path: &str, filters: &[String], cache_dir: &Path) -> anyhow::Result<String> {
    use std::hash::{Hash, Hasher};
    if filters.is_empty() {
        anyhow::bail!("no repair effects");
    }
    let chain = filters.join(",");
    let mut hs = std::collections::hash_map::DefaultHasher::new();
    chain.hash(&mut hs);
    let key = crate::media::cache_key(path);
    let out = cache_dir.join(format!("{key}_fx{:016x}.wav", hs.finish()));
    if out.exists() {
        return Ok(out.to_string_lossy().into_owned());
    }
    let tmp = out.with_extension("part.wav");
    let mut cmd = ffmpeg::ffmpeg()?;
    cmd.args(["-y", "-hide_banner", "-nostats"]).arg("-i").arg(path);
    // 48 kHz first: the filters' settings assume it
    cmd.args(["-map", "0:a:0", "-af", &format!("aresample=48000,{chain}"), "-ar", "48000", "-c:a", "pcm_f32le"]);
    cmd.arg(&tmp);
    let log = stderr_of(cmd)?;
    if !tmp.exists() {
        anyhow::bail!("audio repair failed: {}", log.lines().last().unwrap_or(""));
    }
    std::fs::rename(&tmp, &out)?;
    Ok(out.to_string_lossy().into_owned())
}

/// One source frame as PNG (freeze frames). Input seeking is frame-accurate since ffmpeg decodes up to `time`.
pub fn extract_frame(path: &str, time: f64, out: &Path) -> anyhow::Result<()> {
    let mut cmd = ffmpeg::ffmpeg()?;
    cmd.args(["-y", "-ss", &format!("{:.6}", time.max(0.0))]).arg("-i").arg(path);
    cmd.args(["-map", "0:v:0", "-frames:v", "1", "-update", "1"]).arg(out);
    let log = stderr_of(cmd)?;
    if !out.exists() {
        anyhow::bail!("could not read a frame: {}", log.trim());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_numbers() {
        assert_eq!(num_after("[silencedetect @ 0x1] silence_start: 1.25", "silence_start:"), Some(1.25));
        assert_eq!(num_after("silence_end: 3.5 | silence_duration: 2.25", "silence_end:"), Some(3.5));
        let l = parse_ebur128("Summary:\n  Integrated loudness:\n    I:         -18.3 LUFS\n  True peak:\n    Peak:       -0.4 dBFS\n");
        assert!((l.integrated + 18.3).abs() < 1e-9 && (l.peak + 0.4).abs() < 1e-9);
    }
}

#[cfg(test)]
mod media_tests {
    #[test]
    fn finds_silences_in_test_file() {
        let Ok(p) = std::env::var("NV_TEST_TALK") else { return };
        let r = super::silences(&p, 0.0, 12.0, -35.0, 0.4).unwrap();
        eprintln!("{r:?}");
        assert!(r.len() >= 3);
    }
}
