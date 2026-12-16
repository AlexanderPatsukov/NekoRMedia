//! Chromium extensions in the Browser tab: what does not touch WebView2. An extension is installed from an unpacked
//! folder, a `.crx` file or the Chrome Web Store; each is kept as a folder in `browser\extensions\` (a copy, so moving
//! or deleting the original breaks nothing), and WebView2 loads it from there into the browser's profile (win.rs).
//! Private tabs have a profile of their own and no extensions.

use super::{root, write_atomic};
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tauri::AppHandle;

pub fn dir(app: &AppHandle) -> PathBuf {
    root(app).join("extensions")
}
fn registry_file(app: &AppHandle) -> PathBuf {
    root(app).join("extensions.json")
}

/// The folder each extension was loaded from, by its id.
pub fn registry(app: &AppHandle) -> HashMap<String, PathBuf> {
    std::fs::read(registry_file(app)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}
pub fn set_registry(app: &AppHandle, m: &HashMap<String, PathBuf>) {
    if let Ok(json) = serde_json::to_vec_pretty(m) {
        let _ = write_atomic(&registry_file(app), &json);
    }
}

/// The zip inside a `.crx` (version 2 or 3), or the bytes themselves when they are a zip already.
pub fn crx_payload(b: &[u8]) -> Result<&[u8], String> {
    let u32_at = |i: usize| b.get(i..i + 4).map(|s| u32::from_le_bytes([s[0], s[1], s[2], s[3]]) as usize);
    if b.starts_with(b"PK\x03\x04") {
        return Ok(b);
    }
    if !b.starts_with(b"Cr24") {
        return Err("not an extension file (.crx)".into());
    }
    let start = match u32_at(4) {
        Some(2) => 16 + u32_at(8).ok_or("cut short")? + u32_at(12).ok_or("cut short")?,
        Some(3) => 12 + u32_at(8).ok_or("cut short")?,
        _ => return Err("an extension file of a version this browser does not know".into()),
    };
    let zip = b.get(start..).ok_or("cut short")?;
    if !zip.starts_with(b"PK\x03\x04") {
        return Err("the extension file is damaged".into());
    }
    Ok(zip)
}

/// An extension's id in the Chrome Web Store from its address (or the id itself): 32 letters a..p.
pub fn store_id(input: &str) -> Option<String> {
    let ok = |s: &str| s.len() == 32 && s.bytes().all(|c| (b'a'..=b'p').contains(&c));
    let s = input.trim();
    if ok(s) {
        return Some(s.to_string());
    }
    let low = s.to_ascii_lowercase();
    let path = low.split(['?', '#']).next().unwrap_or("");
    if !(path.contains("chromewebstore.google.com/") || path.contains("chrome.google.com/webstore/")) {
        return None;
    }
    path.split('/').find(|p| ok(p)).map(str::to_string)
}

/// What the person sees of an extension, from its manifest.
#[derive(Serialize, Default, Debug, PartialEq, Clone)]
pub struct Manifest {
    pub name: String,
    pub version: String,
    pub description: String,
    /// the largest icon, as a path inside the folder
    pub icon: String,
    /// the page its toolbar button opens, inside the folder
    pub popup: String,
    /// its settings page, inside the folder
    pub options: String,
    pub mv: u64,
}

/// Reads `manifest.json`; names like `__MSG_appName__` come from the extension's own translations (the person's
/// language first, then the extension's default).
pub fn read_manifest(dir: &Path, lang: &str) -> Result<Manifest, String> {
    let text = std::fs::read_to_string(dir.join("manifest.json")).map_err(|_| "the folder has no manifest.json: it is not an unpacked extension".to_string())?;
    let m: serde_json::Value = serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|e| format!("manifest.json: {e}"))?;
    let default = m["default_locale"].as_str().unwrap_or("en");
    let mut msgs: HashMap<String, String> = HashMap::new();
    for loc in [default, lang] {
        let Ok(t) = std::fs::read_to_string(dir.join("_locales").join(loc).join("messages.json")) else { continue };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(t.trim_start_matches('\u{feff}')) else { continue };
        if let Some(o) = v.as_object() {
            for (k, x) in o {
                if let Some(s) = x["message"].as_str() {
                    msgs.insert(k.to_ascii_lowercase(), s.to_string());
                }
            }
        }
    }
    let word = |v: &serde_json::Value| {
        let s = v.as_str().unwrap_or("");
        match s.strip_prefix("__MSG_").and_then(|r| r.strip_suffix("__")) {
            Some(k) => msgs.get(&k.to_ascii_lowercase()).cloned().unwrap_or_default(),
            None => s.to_string(),
        }
    };
    let icon = m["icons"]
        .as_object()
        .and_then(|o| o.iter().filter_map(|(k, v)| Some((k.parse::<u32>().ok()?, v.as_str()?))).max_by_key(|(k, _)| *k).map(|(_, v)| v.to_string()))
        .unwrap_or_default();
    let action = if m["action"].is_object() { &m["action"] } else { &m["browser_action"] };
    let popup = action["default_popup"].as_str().unwrap_or("").to_string();
    let options = m["options_ui"]["page"].as_str().or_else(|| m["options_page"].as_str()).unwrap_or("").to_string();
    Ok(Manifest {
        name: word(&m["name"]),
        version: m["version"].as_str().unwrap_or("").to_string(),
        description: word(&m["description"]),
        icon: icon.trim_start_matches('/').to_string(),
        popup: popup.trim_start_matches('/').to_string(),
        options: options.trim_start_matches('/').to_string(),
        mv: m["manifest_version"].as_u64().unwrap_or(0),
    })
}

/// A short stable mark of bytes (FNV-1a), for a folder name.
pub fn mark(b: &[u8]) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &x in b {
        h ^= x as u64;
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{:012x}", h & 0xffff_ffff_ffff)
}

fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for e in std::fs::read_dir(from)? {
        let e = e?;
        let t = e.file_type()?;
        let dest = to.join(e.file_name());
        if t.is_dir() {
            copy_dir(&e.path(), &dest)?;
        } else if t.is_file() {
            std::fs::copy(e.path(), &dest)?;
        }
    }
    Ok(())
}

/// An unpacked extension copied into the browser's folder; where the copy is.
pub fn from_folder(app: &AppHandle, src: &Path) -> Result<PathBuf, String> {
    read_manifest(src, "en")?;
    let to = dir(app).join(format!("dir-{}", mark(src.to_string_lossy().to_lowercase().as_bytes())));
    if to.exists() {
        std::fs::remove_dir_all(&to).map_err(|e| e.to_string())?;
    }
    copy_dir(src, &to).map_err(|e| e.to_string())?;
    Ok(to)
}

/// A `.crx` unpacked into the browser's folder with the system's tar (bsdtar reads zip; it ships with Windows 10+).
pub fn from_crx(app: &AppHandle, bytes: &[u8]) -> Result<PathBuf, String> {
    let zip = crx_payload(bytes)?;
    let base = dir(app);
    std::fs::create_dir_all(&base).map_err(|e| e.to_string())?;
    let name = format!("crx-{}", mark(zip));
    let to = base.join(&name);
    let tmp = base.join(format!("{name}.zip"));
    std::fs::write(&tmp, zip).map_err(|e| e.to_string())?;
    if to.exists() {
        let _ = std::fs::remove_dir_all(&to);
    }
    std::fs::create_dir_all(&to).map_err(|e| e.to_string())?;
    let mut c = std::process::Command::new(if cfg!(windows) { "tar.exe" } else { "bsdtar" });
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    c.stdin(std::process::Stdio::null()).arg("-xf").arg(&tmp).arg("-C").arg(&to);
    let out = c.output();
    let _ = std::fs::remove_file(&tmp);
    let out = out.map_err(|e| format!("tar: {e}"))?;
    if !out.status.success() {
        let _ = std::fs::remove_dir_all(&to);
        return Err(format!("the extension did not unpack: {}", String::from_utf8_lossy(&out.stderr).trim()));
    }
    if let Err(e) = read_manifest(&to, "en") {
        let _ = std::fs::remove_dir_all(&to);
        return Err(e);
    }
    Ok(to)
}

/// The `.crx` of a Chrome Web Store extension, by the address Chrome itself updates from.
pub fn fetch_store(id: &str) -> Result<Vec<u8>, String> {
    let url = format!("https://clients2.google.com/service/update2/crx?response=redirect&prodversion=131.0&acceptformat=crx2,crx3&x=id%3D{id}%26uc");
    let tmp = std::env::temp_dir().join(format!("nekormedia-ext-{id}.crx"));
    let mut c = std::process::Command::new(if cfg!(windows) { "curl.exe" } else { "curl" });
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    c.stdin(std::process::Stdio::null());
    c.args(["-L", "--fail", "-sS", "--max-time", "120", "--max-filesize", "209715200", "-o"]).arg(&tmp).arg("--url").arg(&url);
    let out = c.output().map_err(|e| format!("curl: {e}"))?;
    let b = std::fs::read(&tmp).unwrap_or_default();
    let _ = std::fs::remove_file(&tmp);
    if !out.status.success() || b.is_empty() {
        return Err(format!("the Chrome Web Store did not give the extension: {}", String::from_utf8_lossy(&out.stderr).trim()));
    }
    Ok(b)
}

/// The picture of an extension's icon as a data: address (empty when there is none).
pub fn icon_data(dir: &Path, icon: &str) -> String {
    use base64::Engine as _;
    if icon.is_empty() || icon.contains("..") {
        return String::new();
    }
    let Ok(b) = std::fs::read(dir.join(icon)) else { return String::new() };
    let mime = match super::image_ext(&b) {
        Some("png") => "image/png",
        Some("jpg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("bmp") => "image/bmp",
        _ if icon.to_ascii_lowercase().ends_with(".svg") => "image/svg+xml",
        _ => return String::new(),
    };
    format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(b))
}

/// One extension as the settings page lists it.
#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ExtInfo {
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    pub enabled: bool,
    pub icon: String,
    pub popup: String,
    pub options: String,
    pub mv: u64,
}

impl ExtInfo {
    pub fn of(id: String, name: String, enabled: bool, dir: Option<&PathBuf>, lang: &str) -> Self {
        let m = dir.and_then(|d| read_manifest(d, lang).ok()).unwrap_or_default();
        let icon = dir.map(|d| icon_data(d, &m.icon)).unwrap_or_default();
        ExtInfo {
            name: if m.name.is_empty() { name } else { m.name },
            version: m.version,
            description: m.description,
            enabled,
            icon,
            popup: m.popup,
            options: m.options,
            mv: m.mv,
            id,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crx_files_give_their_zip() {
        let zip = b"PK\x03\x04rest";
        assert_eq!(crx_payload(zip).unwrap(), zip);
        let mut v3 = b"Cr24\x03\0\0\0\x05\0\0\0HEADR".to_vec();
        v3.extend_from_slice(zip);
        assert_eq!(crx_payload(&v3).unwrap(), zip);
        let mut v2 = b"Cr24\x02\0\0\0\x02\0\0\0\x03\0\0\0KKSSS".to_vec();
        v2.extend_from_slice(zip);
        assert_eq!(crx_payload(&v2).unwrap(), zip);
        assert!(crx_payload(b"<html>").is_err());
        assert!(crx_payload(b"Cr24\x03\0\0\0\xff\0\0\0").is_err());
    }

    #[test]
    fn store_ids_come_from_addresses() {
        let id = "ddkjiahejlhfcafbddmgiahcphecmpfh";
        assert_eq!(store_id(id).as_deref(), Some(id));
        assert_eq!(store_id(&format!("https://chromewebstore.google.com/detail/ublock-origin-lite/{id}?hl=ru")).as_deref(), Some(id));
        assert_eq!(store_id(&format!("https://chrome.google.com/webstore/detail/x/{id}")).as_deref(), Some(id));
        assert_eq!(store_id(&format!("https://example.com/{id}")), None);
        assert_eq!(store_id("not an id"), None);
    }

    #[test]
    fn manifests_are_read_with_their_translations() {
        let d = std::env::temp_dir().join(format!("nekor-ext-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("_locales/en")).unwrap();
        std::fs::create_dir_all(d.join("_locales/ru")).unwrap();
        std::fs::write(
            d.join("manifest.json"),
            r#"{"manifest_version":3,"name":"__MSG_extName__","version":"1.2","default_locale":"en","icons":{"16":"img/16.png","128":"/img/128.png"},"action":{"default_popup":"popup.html"},"options_ui":{"page":"opts.html"}}"#,
        )
        .unwrap();
        std::fs::write(d.join("_locales/en/messages.json"), r#"{"extName":{"message":"Blocker"}}"#).unwrap();
        std::fs::write(d.join("_locales/ru/messages.json"), r#"{"extname":{"message":"Блокировщик"}}"#).unwrap();
        let m = read_manifest(&d, "ru").unwrap();
        assert_eq!(m, Manifest { name: "Блокировщик".into(), version: "1.2".into(), description: String::new(), icon: "img/128.png".into(), popup: "popup.html".into(), options: "opts.html".into(), mv: 3 });
        assert_eq!(read_manifest(&d, "de").unwrap().name, "Blocker");
        assert!(read_manifest(&d.join("nope"), "en").is_err());
        let _ = std::fs::remove_dir_all(&d);
    }
}
