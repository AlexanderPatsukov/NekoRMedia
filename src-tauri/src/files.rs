//! File helpers for project housekeeping: autosave version history and finding moved media.
use serde::Serialize;
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub path: String,
    pub name: String,
    pub size: u64,
    /// milliseconds since the Unix epoch
    pub modified: f64,
}

/// Files in `dir` (not recursive) whose name ends with `ext`, newest first.
pub fn list(dir: &str, ext: &str) -> Vec<FileEntry> {
    let Ok(rd) = std::fs::read_dir(dir) else { return Vec::new() };
    let ext = ext.to_ascii_lowercase();
    let mut out: Vec<FileEntry> = rd
        .flatten()
        .filter_map(|e| {
            let md = e.metadata().ok()?;
            if !md.is_file() {
                return None;
            }
            let name = e.file_name().to_string_lossy().into_owned();
            if !name.to_ascii_lowercase().ends_with(&ext) {
                return None;
            }
            let modified = md.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as f64;
            Some(FileEntry { path: e.path().to_string_lossy().into_owned(), name, size: md.len(), modified })
        })
        .collect();
    out.sort_by(|a, b| b.modified.total_cmp(&a.modified));
    out
}

/// Searches `root` recursively for files with the given names (case-insensitive). Returns name → first path
/// found. Hidden and system folders are skipped, and the walk stops after `max_entries` entries.
pub fn find(root: &str, names: &[String], max_entries: usize) -> HashMap<String, String> {
    let wanted: HashMap<String, String> = names.iter().map(|n| (n.to_lowercase(), n.clone())).collect();
    let mut found = HashMap::new();
    let mut stack = vec![Path::new(root).to_path_buf()];
    let mut seen = 0usize;
    while let Some(d) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&d) else { continue };
        for e in rd.flatten() {
            seen += 1;
            if seen > max_entries || found.len() == wanted.len() {
                return found;
            }
            let name = e.file_name().to_string_lossy().into_owned();
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_dir() {
                let lower = name.to_lowercase();
                if !name.starts_with('.') && !name.starts_with('$') && lower != "node_modules" && lower != "windows" {
                    stack.push(e.path());
                }
            } else if let Some(orig) = wanted.get(&name.to_lowercase()) {
                found.entry(orig.clone()).or_insert_with(|| e.path().to_string_lossy().into_owned());
            }
        }
    }
    found
}

/// Writes bytes atomically (temp file + rename), creating the folder.
pub fn write_bytes(path: &str, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = Path::new(path).parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = format!("{path}.tmp");
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(&tmp, path)
}

static DOWNLOAD_CANCEL: AtomicBool = AtomicBool::new(false);

pub fn cancel_download() {
    DOWNLOAD_CANCEL.store(true, Ordering::SeqCst);
}

/// Downloads `url` to `path` with the curl.exe that ships with Windows 10+, so no TLS stack is compiled in.
/// `progress(received, total)` is called a few times a second; a wrong final size (when `size` > 0) is an error.
pub fn download(url: &str, path: &str, size: u64, mut progress: impl FnMut(u64, u64)) -> anyhow::Result<()> {
    use std::process::{Command, Stdio};
    DOWNLOAD_CANCEL.store(false, Ordering::SeqCst);
    if let Some(parent) = Path::new(path).parent() {
        std::fs::create_dir_all(parent)?;
    }
    let part = format!("{path}.part");
    let _ = std::fs::remove_file(&part);
    let mut cmd = Command::new("curl.exe");
    cmd.args(["-L", "--fail", "-sS", "--retry", "2", "-o", &part, url]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = cmd.spawn().map_err(|e| anyhow::anyhow!("curl.exe: {e}"))?;
    let status = loop {
        if let Some(st) = child.try_wait()? {
            break st;
        }
        if DOWNLOAD_CANCEL.load(Ordering::SeqCst) {
            let _ = child.kill();
            let _ = child.wait();
            let _ = std::fs::remove_file(&part);
            anyhow::bail!("cancelled");
        }
        progress(std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0), size);
        std::thread::sleep(std::time::Duration::from_millis(250));
    };
    if !status.success() {
        let mut msg = String::new();
        if let Some(mut e) = child.stderr.take() {
            use std::io::Read;
            let _ = e.read_to_string(&mut msg);
        }
        let _ = std::fs::remove_file(&part);
        anyhow::bail!("download failed: {}", msg.trim());
    }
    let got = std::fs::metadata(&part)?.len();
    progress(got, size);
    if size > 0 && got != size {
        let _ = std::fs::remove_file(&part);
        anyhow::bail!("download incomplete: {got} of {size} bytes");
    }
    let _ = std::fs::remove_file(path);
    std::fs::rename(&part, path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn writes_bytes_atomically() {
        let p = std::env::temp_dir().join(format!("nv_bytes_{}", std::process::id())).join("x.bin");
        super::write_bytes(p.to_str().unwrap(), &[1, 2, 3]).unwrap();
        assert_eq!(std::fs::read(&p).unwrap(), vec![1, 2, 3]);
        std::fs::remove_dir_all(p.parent().unwrap()).ok();
    }

    #[test]
    fn finds_nested_file() {
        let root = std::env::temp_dir().join(format!("nv_find_{}", std::process::id()));
        let deep = root.join("a").join("b");
        std::fs::create_dir_all(&deep).unwrap();
        std::fs::write(deep.join("Clip.MP4"), b"x").unwrap();
        let r = super::find(root.to_str().unwrap(), &["clip.mp4".into(), "nope.wav".into()], 10_000);
        assert!(r.get("clip.mp4").is_some_and(|p| p.ends_with("Clip.MP4")));
        assert!(!r.contains_key("nope.wav"));
        assert_eq!(super::list(deep.to_str().unwrap(), ".mp4").len(), 1);
        std::fs::remove_dir_all(root).ok();
    }
}
