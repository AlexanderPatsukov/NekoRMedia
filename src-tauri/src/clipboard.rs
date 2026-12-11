//! System clipboard: copied files (linked by path), images (saved once as PNG), text.

use serde::Serialize;
use std::path::Path;

#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardContent {
    /// files | image | text | empty
    pub kind: String,
    pub paths: Vec<String>,
    pub text: String,
    pub seq: u32,
}

#[cfg(windows)]
pub fn seq_num() -> u32 {
    clipboard_win::seq_num().map(|n| n.get()).unwrap_or(0)
}
#[cfg(not(windows))]
pub fn seq_num() -> u32 {
    0
}

#[cfg(windows)]
fn read_files() -> Option<Vec<String>> {
    use clipboard_win::{formats, get_clipboard};
    let files: Vec<String> = get_clipboard(formats::FileList).ok()?;
    if files.is_empty() {
        None
    } else {
        Some(files)
    }
}
#[cfg(not(windows))]
fn read_files() -> Option<Vec<String>> {
    None
}

fn save_png(img: &arboard::ImageData, dir: &Path) -> anyhow::Result<String> {
    std::fs::create_dir_all(dir)?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let file = dir.join(format!("paste_{stamp}.png"));
    let f = std::fs::File::create(&file)?;
    let mut enc = png::Encoder::new(std::io::BufWriter::new(f), img.width as u32, img.height as u32);
    enc.set_color(png::ColorType::Rgba);
    enc.set_depth(png::BitDepth::Eight);
    let mut w = enc.write_header()?;
    w.write_image_data(&img.bytes)?;
    Ok(file.to_string_lossy().to_string())
}

pub fn read(pasted_dir: &Path) -> anyhow::Result<ClipboardContent> {
    let seq = seq_num();
    if let Some(paths) = read_files() {
        return Ok(ClipboardContent { kind: "files".into(), paths, seq, ..Default::default() });
    }
    let mut cb = arboard::Clipboard::new()?;
    if let Ok(img) = cb.get_image() {
        let path = save_png(&img, pasted_dir)?;
        return Ok(ClipboardContent { kind: "image".into(), paths: vec![path], seq, ..Default::default() });
    }
    if let Ok(text) = cb.get_text() {
        let t = text.trim().trim_matches('"').to_string();
        // a copied path is treated as a file link
        let lines: Vec<&str> = t.lines().map(|l| l.trim().trim_matches('"')).filter(|l| !l.is_empty()).collect();
        if !lines.is_empty() && lines.iter().all(|l| Path::new(l).is_file()) {
            return Ok(ClipboardContent {
                kind: "files".into(),
                paths: lines.iter().map(|s| s.to_string()).collect(),
                seq,
                ..Default::default()
            });
        }
        if !t.is_empty() {
            return Ok(ClipboardContent { kind: "text".into(), text, seq, ..Default::default() });
        }
    }
    Ok(ClipboardContent { kind: "empty".into(), seq, ..Default::default() })
}

/// Puts a marker on the system clipboard when clips are copied inside the app,
/// so a later paste knows whether the internal clip clipboard is still current.
pub fn mark(text: &str) -> anyhow::Result<u32> {
    let mut cb = arboard::Clipboard::new()?;
    cb.set_text(text.to_string())?;
    Ok(seq_num())
}

/// Puts files on the system clipboard (as Explorer's Copy does), so a chat, Explorer or an editor pastes them.
pub fn write_files(paths: &[String]) -> anyhow::Result<u32> {
    anyhow::ensure!(!paths.is_empty() && paths.iter().all(|p| Path::new(p).is_file()), "no such file");
    let mut cb = arboard::Clipboard::new()?;
    cb.set().file_list(paths)?;
    Ok(seq_num())
}

/// Puts an RGBA image on the system clipboard (Paint's copy), so other apps can paste it.
pub fn write_image(width: usize, height: usize, rgba: &[u8]) -> anyhow::Result<u32> {
    anyhow::ensure!(rgba.len() == width * height * 4, "image size mismatch");
    let mut cb = arboard::Clipboard::new()?;
    cb.set_image(arboard::ImageData { width, height, bytes: std::borrow::Cow::Borrowed(rgba) })?;
    Ok(seq_num())
}
