//! The Assistant's files: list, read, search, write, move, copy, make folders, and throw away, which only ever goes to
//! the Recycle Bin. Nothing here removes a file for good. Windows' own folders (C:\Windows, Program Files) are only read.

use serde::Serialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, UNIX_EPOCH};

type Result<T> = std::result::Result<T, String>;

/// Folders the Assistant only reads: Windows itself and installed programs.
pub fn protected_roots() -> Vec<PathBuf> {
    let mut v = Vec::new();
    for k in ["SystemRoot", "windir", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "ProgramData"] {
        if let Some(p) = std::env::var_os(k) {
            v.push(PathBuf::from(p));
        }
    }
    // also when the variables are missing or point elsewhere
    v.extend(["C:\\Windows", "C:\\Program Files", "C:\\Program Files (x86)", "C:\\ProgramData"].map(PathBuf::from));
    v
}

/// Lower case, `/` as `\`, no trailing `\`: Windows paths compare without case.
fn norm(p: &Path) -> String {
    let s = p.to_string_lossy().replace('/', "\\").to_lowercase();
    s.trim_end_matches('\\').to_string()
}

/// Is the path one of `roots` or inside one?
pub fn is_protected_in(path: &Path, roots: &[PathBuf]) -> bool {
    let p = norm(path);
    roots.iter().map(|r| norm(r)).filter(|r| !r.is_empty()).any(|r| p == r || p.starts_with(&format!("{r}\\")))
}
pub fn is_protected(path: &Path) -> bool {
    is_protected_in(path, &protected_roots())
}

/// A path on another computer (\\server\share): the Recycle Bin does not take its files, so they are not thrown away.
pub fn is_network(path: &Path) -> bool {
    let s = path.to_string_lossy();
    (s.starts_with("\\\\") || s.starts_with("//")) && !s.starts_with("\\\\?\\") && !s.starts_with("\\\\.\\")
}

/// `~`, `%USERPROFILE%` and the like opened up; relative paths are from the person's home folder.
pub fn expand(p: &str) -> PathBuf {
    let mut s = p.trim().trim_matches('"').to_string();
    while let Some(a) = s.find('%') {
        let Some(b) = s[a + 1..].find('%') else { break };
        let name = &s[a + 1..a + 1 + b];
        let Some(v) = std::env::var_os(name) else { break };
        s = format!("{}{}{}", &s[..a], v.to_string_lossy(), &s[a + 2 + b..]);
    }
    let home = home();
    if s == "~" {
        return home;
    }
    if let Some(rest) = s.strip_prefix("~/").or_else(|| s.strip_prefix("~\\")) {
        return home.join(rest);
    }
    let path = PathBuf::from(&s);
    if path.is_absolute() || s.starts_with("\\\\") {
        path
    } else {
        home.join(path)
    }
}

pub fn home() -> PathBuf {
    std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(PathBuf::from).unwrap_or_else(std::env::temp_dir)
}

#[derive(Serialize)]
pub struct Item {
    name: String,
    dir: bool,
    size: u64,
    /// when it was changed, seconds since 1970
    modified: u64,
}

fn item(p: &Path) -> Option<Item> {
    let m = std::fs::metadata(p).ok()?;
    Some(Item {
        name: p.file_name()?.to_string_lossy().into_owned(),
        dir: m.is_dir(),
        size: if m.is_dir() { 0 } else { m.len() },
        modified: m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_secs()),
    })
}

/// What a folder holds, newest first, `max` at most.
pub fn list(dir: &Path, max: usize) -> Result<Value> {
    let rd = std::fs::read_dir(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let mut items: Vec<Item> = rd.flatten().filter_map(|e| item(&e.path())).collect();
    items.sort_by_key(|i| std::cmp::Reverse(i.modified));
    let total = items.len();
    items.truncate(max);
    Ok(json!({ "path": dir, "total": total, "items": items }))
}

/// A text file, `max` bytes at most; a file that is not text says so.
pub fn read(path: &Path, max: usize) -> Result<Value> {
    use std::io::Read;
    let f = std::fs::File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let size = f.metadata().map(|m| m.len()).unwrap_or(0);
    let mut buf = Vec::new();
    f.take(max as u64).read_to_end(&mut buf).map_err(|e| e.to_string())?;
    if buf.iter().take(4096).filter(|&&b| b == 0).count() > 2 && !buf.starts_with(&[0xff, 0xfe]) {
        return Err(format!("{} is not a text file ({size} bytes)", path.display()));
    }
    let text = if buf.starts_with(&[0xff, 0xfe]) {
        let u: Vec<u16> = buf[2..].chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        String::from_utf16_lossy(&u)
    } else {
        String::from_utf8_lossy(buf.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&buf)).into_owned()
    };
    Ok(json!({ "path": path, "size": size, "cut": size > max as u64, "text": text }))
}

/// Files under a folder whose name has `name` in it and, with `text`, whose text has it; `max` found at most, and a
/// few seconds of looking at most (a whole disk is too much).
pub fn search(dir: &Path, name: &str, text: &str, max: usize) -> Result<Value> {
    if !dir.is_dir() {
        return Err(format!("{} is not a folder", dir.display()));
    }
    let (name, text) = (name.to_lowercase(), text.to_lowercase());
    let end = Instant::now() + Duration::from_secs(8);
    let mut found = Vec::new();
    let mut stack = vec![(dir.to_path_buf(), 0usize)];
    let mut looked = 0usize;
    let mut cut = false;
    while let Some((d, depth)) = stack.pop() {
        if Instant::now() > end || found.len() >= max {
            cut = true;
            break;
        }
        let Ok(rd) = std::fs::read_dir(&d) else { continue };
        for e in rd.flatten() {
            let p = e.path();
            let Ok(ft) = e.file_type() else { continue };
            let n = e.file_name().to_string_lossy().to_lowercase();
            if ft.is_dir() {
                // hidden and program folders are where nobody keeps their own files
                if depth < 12 && !n.starts_with('.') && !matches!(n.as_str(), "node_modules" | "appdata" | "$recycle.bin" | "system volume information") {
                    stack.push((p, depth + 1));
                }
                continue;
            }
            looked += 1;
            if !name.is_empty() && !n.contains(&name) {
                continue;
            }
            if !text.is_empty() {
                let small = e.metadata().map(|m| m.len() < 5_000_000).unwrap_or(false);
                if !small || !std::fs::read(&p).map(|b| String::from_utf8_lossy(&b).to_lowercase().contains(&text)).unwrap_or(false) {
                    continue;
                }
            }
            found.push(p.to_string_lossy().into_owned());
            if found.len() >= max {
                break;
            }
        }
    }
    Ok(json!({ "found": found, "looked": looked, "cut": cut }))
}

/// Writes text whole or not at all; `append` adds to the end.
pub fn write(path: &Path, text: &str, append: bool) -> Result<Value> {
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
    }
    if append {
        use std::io::Write;
        let mut f = std::fs::OpenOptions::new().create(true).append(true).open(path).map_err(|e| e.to_string())?;
        f.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
    } else {
        crate::browser::write_atomic(path, text.as_bytes()).map_err(|e| e.to_string())?;
    }
    Ok(json!({ "path": path, "bytes": text.len() }))
}

fn copy_all(from: &Path, to: &Path) -> std::io::Result<u64> {
    if from.is_dir() {
        std::fs::create_dir_all(to)?;
        let mut n = 0;
        for e in std::fs::read_dir(from)?.flatten() {
            n += copy_all(&e.path(), &to.join(e.file_name()))?;
        }
        Ok(n)
    } else {
        std::fs::copy(from, to).map(|_| 1)
    }
}

/// Where a file goes when the target is a folder: into it, under its own name.
pub fn target_of(from: &Path, to: &Path) -> PathBuf {
    if to.is_dir() {
        if let Some(n) = from.file_name() {
            return to.join(n);
        }
    }
    to.to_path_buf()
}

pub fn copy(from: &Path, to: &Path) -> Result<Value> {
    let to = target_of(from, to);
    let n = copy_all(from, &to).map_err(|e| format!("{} -> {}: {e}", from.display(), to.display()))?;
    Ok(json!({ "to": to, "files": n }))
}

/// Moves a file or folder; across disks it is copied and the old one goes to the Recycle Bin, never removed.
pub fn move_to(from: &Path, to: &Path) -> Result<Value> {
    let to = target_of(from, to);
    if let Some(d) = to.parent() {
        std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
    }
    if std::fs::rename(from, &to).is_err() {
        copy_all(from, &to).map_err(|e| format!("{} -> {}: {e}", from.display(), to.display()))?;
        trash(&[from.to_path_buf()])?;
    }
    Ok(json!({ "to": to }))
}

/// Puts files and folders in the Recycle Bin. On Windows the shell does it (and warns itself when one could not go
/// there); elsewhere they go to the Assistant's own trash folder. A file is never removed for good.
pub fn trash(paths: &[PathBuf]) -> Result<Value> {
    for p in paths {
        if is_network(p) {
            return Err(format!("{} is on another computer: its files cannot go to the Recycle Bin, so it was left as it is", p.display()));
        }
        if !p.exists() {
            return Err(format!("{} does not exist", p.display()));
        }
    }
    #[cfg(windows)]
    {
        recycle(paths)?;
    }
    #[cfg(not(windows))]
    {
        let bin = std::env::temp_dir().join("nekormedia-trash");
        for p in paths {
            trash_into(&bin, p)?;
        }
    }
    Ok(json!({ "trashed": paths }))
}

/// Moves a file into `bin` under a name not taken yet (what the Recycle Bin is where there is none).
#[cfg_attr(windows, allow(dead_code))]
pub fn trash_into(bin: &Path, p: &Path) -> Result<PathBuf> {
    std::fs::create_dir_all(bin).map_err(|e| e.to_string())?;
    let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "item".into());
    let mut to = bin.join(&name);
    let mut k = 1;
    while to.exists() {
        to = bin.join(format!("{k} {name}"));
        k += 1;
    }
    if std::fs::rename(p, &to).is_err() {
        copy_all(p, &to).map_err(|e| e.to_string())?;
        // the copy is in the bin, so the original may go now: this is the only removal here, of a file kept in the bin
        if p.is_dir() {
            std::fs::remove_dir_all(p).map_err(|e| e.to_string())?;
        } else {
            std::fs::remove_file(p).map_err(|e| e.to_string())?;
        }
    }
    Ok(to)
}

#[cfg(windows)]
fn recycle(paths: &[PathBuf]) -> Result<()> {
    use windows::Win32::UI::Shell::{SHFileOperationW, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOERRORUI, FOF_SILENT, FOF_WANTNUKEWARNING, FO_DELETE, SHFILEOPSTRUCTW};
    // a list of full paths, each ended by a zero and the list by another
    let mut from: Vec<u16> = Vec::new();
    for p in paths {
        let full = std::path::absolute(p).unwrap_or_else(|_| p.clone());
        from.extend(full.as_os_str().to_string_lossy().encode_utf16());
        from.push(0);
    }
    from.push(0);
    let mut op = SHFILEOPSTRUCTW {
        wFunc: FO_DELETE,
        pFrom: windows::core::PCWSTR(from.as_ptr()),
        // undo is the Recycle Bin; the nuke warning makes Windows ask the person when a file could not go there
        fFlags: (FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI | FOF_WANTNUKEWARNING).0 as u16,
        ..Default::default()
    };
    let r = unsafe { SHFileOperationW(&mut op) };
    if r != 0 {
        return Err(format!("Windows did not put it in the Recycle Bin (error {r})"));
    }
    if op.fAnyOperationsAborted.as_bool() {
        return Err("it was not put in the Recycle Bin (stopped)".into());
    }
    Ok(())
}

/// The person's folders by name: home, desktop, documents, downloads, pictures, screenshots, music, videos.
pub fn places() -> Value {
    let h = home();
    #[allow(unused_mut)]
    let mut m = json!({
        "home": h,
        "desktop": h.join("Desktop"),
        "documents": h.join("Documents"),
        "downloads": h.join("Downloads"),
        "pictures": h.join("Pictures"),
        "screenshots": h.join("Pictures").join("Screenshots"),
        "music": h.join("Music"),
        "videos": h.join("Videos"),
    });
    #[cfg(windows)]
    {
        use windows::Win32::UI::Shell::{FOLDERID_Desktop, FOLDERID_Documents, FOLDERID_Downloads, FOLDERID_Music, FOLDERID_Pictures, FOLDERID_Screenshots, FOLDERID_Videos, SHGetKnownFolderPath, KF_FLAG_DEFAULT};
        // a folder moved to OneDrive or another disk is found where it really is
        for (k, id) in [("desktop", &FOLDERID_Desktop), ("documents", &FOLDERID_Documents), ("downloads", &FOLDERID_Downloads), ("pictures", &FOLDERID_Pictures), ("screenshots", &FOLDERID_Screenshots), ("music", &FOLDERID_Music), ("videos", &FOLDERID_Videos)] {
            if let Ok(p) = unsafe { SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, None) } {
                let s = unsafe { p.to_string() }.unwrap_or_default();
                unsafe { windows::Win32::System::Com::CoTaskMemFree(Some(p.0 as *const _)) };
                if !s.is_empty() {
                    m[k] = json!(s);
                }
            }
        }
    }
    m
}

// ---- commands ----------------------------------------------------------------------------------------------------

/// Runs file work off the window's thread (a search may take seconds).
async fn off<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

fn writable(p: &Path) -> Result<()> {
    if is_protected(p) {
        return Err(format!("{} is a Windows or program folder: the Assistant only reads there", p.display()));
    }
    Ok(())
}

/// What the page needs before it asks: the full path, where a move or copy lands, and whether that is there already.
#[tauri::command]
pub async fn assistant_fs_stat(path: String, from: Option<String>) -> Result<Value> {
    off(move || {
        let p = expand(&path);
        let target = match &from {
            Some(f) if !f.is_empty() => target_of(&expand(f), &p),
            _ => p.clone(),
        };
        let m = std::fs::metadata(&target).ok();
        Ok(json!({ "path": target, "exists": m.is_some(), "dir": m.as_ref().is_some_and(|m| m.is_dir()), "protected": is_protected(&target) }))
    })
    .await
}

#[tauri::command]
pub async fn assistant_fs_list(path: String, max: Option<usize>) -> Result<Value> {
    off(move || list(&expand(&path), max.unwrap_or(200).min(1000))).await
}

#[tauri::command]
pub async fn assistant_fs_read(path: String, max_kb: Option<usize>) -> Result<Value> {
    off(move || read(&expand(&path), max_kb.unwrap_or(64).clamp(1, 512) * 1024)).await
}

#[tauri::command]
pub async fn assistant_fs_search(dir: String, name: Option<String>, text: Option<String>, max: Option<usize>) -> Result<Value> {
    off(move || search(&expand(&dir), name.as_deref().unwrap_or(""), text.as_deref().unwrap_or(""), max.unwrap_or(50).min(500))).await
}

#[tauri::command]
pub async fn assistant_fs_write(path: String, text: String, append: Option<bool>, overwrite: Option<bool>) -> Result<Value> {
    off(move || {
        let p = expand(&path);
        writable(&p)?;
        let append = append.unwrap_or(false);
        if p.exists() && !append && !overwrite.unwrap_or(false) {
            return Err(format!("{} is there already; it is written over only when the person agreed", p.display()));
        }
        let r = write(&p, &text, append)?;
        super::did(&format!("wrote {} ({} bytes{})", p.display(), text.len(), if append { ", added to the end" } else { "" }));
        Ok(r)
    })
    .await
}

#[tauri::command]
pub async fn assistant_fs_move(from: String, to: String, overwrite: Option<bool>, copy: Option<bool>) -> Result<Value> {
    off(move || {
        let (f, t) = (expand(&from), expand(&to));
        let target = target_of(&f, &t);
        writable(&target)?;
        if !copy.unwrap_or(false) {
            writable(&f)?;
        }
        if !f.exists() {
            return Err(format!("{} does not exist", f.display()));
        }
        if target.exists() {
            if !overwrite.unwrap_or(false) {
                return Err(format!("{} is there already; it is written over only when the person agreed", target.display()));
            }
            // the old one goes to the Recycle Bin, not away
            trash(std::slice::from_ref(&target))?;
        }
        let r = if copy.unwrap_or(false) { self::copy(&f, &target)? } else { move_to(&f, &target)? };
        super::did(&format!("{} {} -> {}", if copy.unwrap_or(false) { "copied" } else { "moved" }, f.display(), target.display()));
        Ok(r)
    })
    .await
}

#[tauri::command]
pub async fn assistant_fs_mkdir(path: String) -> Result<Value> {
    off(move || {
        let p = expand(&path);
        writable(&p)?;
        std::fs::create_dir_all(&p).map_err(|e| format!("{}: {e}", p.display()))?;
        super::did(&format!("made folder {}", p.display()));
        Ok(json!({ "path": p }))
    })
    .await
}

/// Only ever into the Recycle Bin.
#[tauri::command]
pub async fn assistant_fs_trash(paths: Vec<String>) -> Result<Value> {
    off(move || {
        let ps: Vec<PathBuf> = paths.iter().map(|p| expand(p)).collect();
        for p in &ps {
            writable(p)?;
            if p.parent().is_none() || p.components().count() <= 1 {
                return Err(format!("{} is a whole disk: it is not thrown away", p.display()));
            }
            if [home(), home().join("Desktop"), home().join("Documents")].iter().any(|h| norm(h) == norm(p)) {
                return Err(format!("{} is one of the person's own main folders: it is not thrown away", p.display()));
            }
        }
        let r = trash(&ps)?;
        super::did(&format!("put in the Recycle Bin: {}", ps.iter().map(|p| p.display().to_string()).collect::<Vec<_>>().join(", ")));
        Ok(r)
    })
    .await
}

#[tauri::command]
pub async fn assistant_fs_places() -> Result<Value> {
    off(|| Ok(places())).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("nekor-asst-fs-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn thrown_away_files_go_to_the_bin_not_away() {
        let d = scratch("trash");
        let f = d.join("отчёт.txt");
        std::fs::write(&f, "важное").unwrap();
        let bin = d.join("bin");
        let at = trash_into(&bin, &f).unwrap();
        assert!(!f.exists());
        assert_eq!(std::fs::read_to_string(&at).unwrap(), "важное");
        // a second file of the same name does not take the first one's place
        std::fs::write(&f, "второе").unwrap();
        let at2 = trash_into(&bin, &f).unwrap();
        assert_ne!(at, at2);
        assert_eq!(std::fs::read_to_string(&at).unwrap(), "важное");
        // a folder goes whole
        let sub = d.join("Отчёт");
        std::fs::create_dir_all(sub.join("a")).unwrap();
        std::fs::write(sub.join("a/1.png"), [1u8, 2, 3]).unwrap();
        let at3 = trash_into(&bin, &sub).unwrap();
        assert!(!sub.exists());
        assert_eq!(std::fs::read(at3.join("a/1.png")).unwrap(), vec![1, 2, 3]);
        // files on another computer are left alone
        assert!(trash(&[PathBuf::from("\\\\server\\share\\x.txt")]).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn windows_folders_are_only_read() {
        let roots = vec![PathBuf::from("C:\\Windows"), PathBuf::from("C:\\Program Files")];
        assert!(is_protected_in(Path::new("C:\\Windows"), &roots));
        assert!(is_protected_in(Path::new("c:/windows/System32/drivers/etc/hosts"), &roots));
        assert!(is_protected_in(Path::new("C:\\Program Files\\App\\a.dll"), &roots));
        assert!(!is_protected_in(Path::new("C:\\Program Files (x86)2\\a"), &roots));
        assert!(!is_protected_in(Path::new("C:\\WindowsApps-mine\\a"), &roots));
        assert!(!is_protected_in(Path::new("F:\\Отчёт\\a.txt"), &roots));
        assert!(is_network(Path::new("\\\\nas\\photos")));
        assert!(!is_network(Path::new("\\\\?\\C:\\long")));
    }

    #[test]
    fn files_are_written_listed_searched_and_moved() {
        let d = scratch("rw");
        write(&d.join("a/список.txt"), "молоко\nхлеб", false).unwrap();
        write(&d.join("a/список.txt"), "\nсыр", true).unwrap();
        let r = read(&d.join("a/список.txt"), 1000).unwrap();
        assert_eq!(r["text"], "молоко\nхлеб\nсыр");
        assert_eq!(list(&d.join("a"), 10).unwrap()["total"], 1);
        let s = search(&d, "", "хлеб", 10).unwrap();
        assert_eq!(s["found"].as_array().unwrap().len(), 1);
        std::fs::create_dir_all(d.join("b")).unwrap();
        move_to(&d.join("a/список.txt"), &d.join("b")).unwrap();
        assert!(d.join("b/список.txt").exists() && !d.join("a/список.txt").exists());
        copy(&d.join("b"), &d.join("c")).unwrap();
        assert!(d.join("c/список.txt").exists());
        std::fs::write(d.join("bin.dat"), [0u8, 0, 0, 1, 0, 2]).unwrap();
        assert!(read(&d.join("bin.dat"), 100).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn paths_open_up() {
        let h = home();
        assert_eq!(expand("~"), h);
        assert_eq!(expand("Desktop/Отчёт"), h.join("Desktop/Отчёт"));
    }
}
