//! Picture files the webview cannot read or write, through ffmpeg: HEIC/HEIF, AVIF, JPEG XL, OpenEXR, Radiance
//! HDR, TGA, DDS, JPEG 2000, PCX, SGI, PNM/PFM and TIFF variants the Paint reader does not handle.
//!
//! Reading gives either an 8-bit RGBA PNG, or for floating-point pictures (EXR, HDR, PFM) the decoder's own
//! planar float pixels ("NVFL" + u32 JSON length + JSON {w, h, fmt} + pixels): converting those to another pixel
//! format would clip them to 0…1.
use crate::ffmpeg;
use std::path::Path;

#[derive(serde::Deserialize)]
struct Probe {
    streams: Vec<Stream>,
    #[serde(default)]
    stream_groups: Vec<Group>,
}
#[derive(serde::Deserialize)]
struct Stream {
    index: Option<u32>,
    codec_type: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    pix_fmt: Option<String>,
}
/// A stream group: HEIF / AVIF pictures stored as a grid of tiles (phone photos) show up as one.
#[derive(serde::Deserialize)]
struct Group {
    #[serde(rename = "type")]
    kind: Option<String>,
    #[serde(default)]
    components: Vec<Grid>,
}
#[derive(serde::Deserialize)]
struct Grid {
    width: Option<u32>,
    height: Option<u32>,
    horizontal_offset: Option<u32>,
    vertical_offset: Option<u32>,
    #[serde(default)]
    subcomponents: Vec<Tile>,
}
#[derive(serde::Deserialize)]
struct Tile {
    stream_index: u32,
    tile_horizontal_offset: u32,
    tile_vertical_offset: u32,
}

/// What a picture file holds: its first picture's size and pixel format, how to put it together when it is a grid of
/// tiles (an ffmpeg filter graph), and the alpha picture of an AVIF that has one.
struct Info {
    w: u32,
    h: u32,
    fmt: String,
    /// filter graph that assembles the picture into "[o]"
    graph: Option<String>,
}

fn probe(path: &str) -> anyhow::Result<Info> {
    let mut cmd = ffmpeg::ffprobe()?;
    cmd.args(["-show_streams", "-show_stream_groups", "-of", "json"]).arg(path);
    let out = cmd.output()?;
    // an ffprobe without stream groups (older than 7.0): the first picture only
    let p: Probe = match serde_json::from_slice(&out.stdout) {
        Ok(p) => p,
        Err(_) => {
            let mut cmd = ffmpeg::ffprobe()?;
            cmd.args(["-show_streams", "-of", "json"]).arg(path);
            serde_json::from_slice(&cmd.output()?.stdout)?
        }
    };
    let video: Vec<&Stream> = p.streams.iter().filter(|s| s.codec_type.as_deref() == Some("video")).collect();
    let first = video.first().ok_or_else(|| anyhow::anyhow!("no picture in {path}"))?;
    let mut info = Info { w: first.width.unwrap_or(0), h: first.height.unwrap_or(0), fmt: first.pix_fmt.clone().unwrap_or_default(), graph: None };
    if let Some(g) = p.stream_groups.iter().find(|g| g.kind.as_deref() == Some("Tile Grid")).and_then(|g| g.components.first()) {
        if !g.subcomponents.is_empty() {
            let (w, h) = (g.width.unwrap_or(0), g.height.unwrap_or(0));
            let ins: String = g.subcomponents.iter().map(|t| format!("[0:{}]", t.stream_index)).collect();
            let layout: Vec<String> = g.subcomponents.iter().map(|t| format!("{}_{}", t.tile_horizontal_offset, t.tile_vertical_offset)).collect();
            let tile_fmt = p.streams.iter().find(|s| s.index == Some(g.subcomponents[0].stream_index)).and_then(|s| s.pix_fmt.clone()).unwrap_or_default();
            // in RGB before cropping: YUV 4:2:0 would round an odd size down to an even one
            let rgb = if deep(&tile_fmt) { "rgba64le" } else { "rgba" };
            let crop = format!("format={rgb},crop={w}:{h}:{}:{}", g.horizontal_offset.unwrap_or(0), g.vertical_offset.unwrap_or(0));
            info.graph = Some(if g.subcomponents.len() == 1 {
                format!("{ins}{crop}[o]")
            } else {
                format!("{ins}xstack=inputs={}:layout={}:fill=black,{crop}[o]", g.subcomponents.len(), layout.join("|"))
            });
            info.fmt = tile_fmt;
            info.w = w;
            info.h = h;
            return Ok(info);
        }
    }
    // AVIF keeps transparency as a second, grey picture of the same size
    let avif = Path::new(path).extension().is_some_and(|e| e.eq_ignore_ascii_case("avif"));
    if avif && video.len() >= 2 {
        let a = video[1];
        if a.pix_fmt.as_deref().is_some_and(|f| f.starts_with("gray")) && a.width == first.width && a.height == first.height {
            info.graph = Some(format!("[0:{}][0:{}]alphamerge[o]", first.index.unwrap_or(0), a.index.unwrap_or(1)));
        }
    }
    Ok(info)
}

const FLOAT_FMTS: [&str; 4] = ["gbrpf32le", "gbrapf32le", "grayf32le", "gbrpf16le"];

/// Whether a pixel format holds more than 8 bits a sample (10-bit HEIC/AVIF, 16-bit JPEG XL, TGA, PNM, JPEG 2000…).
fn deep(fmt: &str) -> bool {
    ["10", "12", "14", "16", "48", "64"].iter().any(|n| fmt.contains(n))
}

/// The picture at `path`: PNG bytes (16-bit RGBA when the file has more than 8 bits a sample), or "NVFL" float
/// pixels when the file holds floating-point values.
pub fn decode(path: &str) -> anyhow::Result<Vec<u8>> {
    let info = probe(path).unwrap_or(Info { w: 0, h: 0, fmt: String::new(), graph: None });
    let (w, h, fmt) = (info.w, info.h, info.fmt.clone());
    let float = w > 0 && h > 0 && FLOAT_FMTS.contains(&fmt.as_str()) && fmt != "gbrpf16le";
    let mut cmd = ffmpeg::ffmpeg()?;
    cmd.arg("-i").arg(path);
    if let Some(g) = info.graph.as_ref().filter(|_| !float) {
        cmd.args(["-filter_complex", g, "-map", "[o]"]);
    }
    cmd.args(["-frames:v", "1"]);
    if float {
        cmd.args(["-c:v", "rawvideo", "-f", "rawvideo", "-"]);
    } else {
        let pix = if deep(&fmt) { "rgba64be" } else { "rgba" };
        cmd.args(["-f", "image2pipe", "-c:v", "png", "-pix_fmt", pix, "-"]);
    }
    let out = cmd.output()?;
    if out.stdout.is_empty() {
        anyhow::bail!("ffmpeg could not read {path}: {}", String::from_utf8_lossy(&out.stderr).trim());
    }
    if !float {
        return Ok(out.stdout);
    }
    let mut json = serde_json::json!({ "w": w, "h": h, "fmt": fmt }).to_string();
    while (json.len() + 8) % 4 != 0 {
        json.push(' ');
    }
    let mut v = Vec::with_capacity(8 + json.len() + out.stdout.len());
    v.extend_from_slice(b"NVFL");
    v.extend_from_slice(&(json.len() as u32).to_le_bytes());
    v.extend_from_slice(json.as_bytes());
    v.extend_from_slice(&out.stdout);
    Ok(v)
}

/// Writes `dst` from `src` with ffmpeg: `pre` are input options (raw pixels' format and size), `post` the
/// encoder's (codec, quality).
pub fn encode(pre: &[String], src: &str, post: &[String], dst: &str) -> anyhow::Result<()> {
    let mut cmd = ffmpeg::ffmpeg()?;
    cmd.arg("-y").args(pre).arg("-i").arg(src).args(["-frames:v", "1"]).args(post).arg(dst);
    let out = cmd.output()?;
    if !out.status.success() || !Path::new(dst).exists() {
        anyhow::bail!("ffmpeg could not write {dst}: {}", String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(())
}

/// A numbered PNG sequence (the 3D tab's animation render) to a VP9 WebM, which the preview plays directly and which
/// keeps transparency (yuva420p) when `alpha` is set. VP9 has no patent fees and libvpx is BSD.
pub fn encode_sequence(pattern: &str, fps: f64, alpha: bool, dst: &str) -> anyhow::Result<()> {
    let mut cmd = ffmpeg::ffmpeg()?;
    cmd.arg("-y").args(["-framerate", &format!("{fps}")]).arg("-i").arg(pattern);
    cmd.args(["-c:v", "libvpx-vp9", "-b:v", "0", "-crf", "16", "-row-mt", "1", "-deadline", "good", "-cpu-used", "3"]);
    cmd.args(["-pix_fmt", if alpha { "yuva420p" } else { "yuv420p" }]);
    if alpha {
        cmd.args(["-auto-alt-ref", "0"]);
    }
    cmd.arg(dst);
    let out = cmd.output()?;
    if !out.status.success() || !Path::new(dst).exists() {
        anyhow::bail!("ffmpeg could not write {dst}: {}", String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(())
}
