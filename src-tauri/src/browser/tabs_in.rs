//! The tabs open in another browser on this computer, to open them here: Chrome, Edge, Yandex Browser, Brave, Opera,
//! Vivaldi (Chromium's `Sessions\Session_*` files, a log of what happened to the windows) and Firefox
//! (`sessionstore.jsonlz4`, JSON packed with LZ4). Groups come along with their names and colours. Read only: nothing
//! of the other browser is changed.

use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct InTab {
    pub url: String,
    pub title: String,
    pub pinned: bool,
    /// the group's name ("" when it has none) and colour (Chrome's names: grey, blue, red, …)
    pub group: Option<(String, String)>,
}

#[derive(Serialize, Debug)]
pub struct Source {
    pub name: String,
    pub path: String,
}

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

/// Only pages worth opening again (not the other browser's own pages).
fn wanted(url: &str) -> bool {
    let u = url.to_ascii_lowercase();
    u.starts_with("http://") || u.starts_with("https://") || u.starts_with("file:")
}

// ------------------------------------------------------------ Chromium

/// Reads a pickle (Chromium's serialised struct): every field aligned to 4 bytes.
struct Pickle<'a> {
    b: &'a [u8],
    at: usize,
}
impl<'a> Pickle<'a> {
    /// A pickle starts with its payload's size.
    fn new(b: &'a [u8]) -> Self {
        Self { b, at: 4 }
    }
    fn take(&mut self, n: usize) -> Option<&'a [u8]> {
        let s = self.b.get(self.at..self.at.checked_add(n)?)?;
        self.at += (n + 3) & !3;
        Some(s)
    }
    fn i32(&mut self) -> Option<i32> {
        self.take(4).map(|s| i32::from_le_bytes(s.try_into().unwrap()))
    }
    fn u64(&mut self) -> Option<u64> {
        self.take(8).map(|s| u64::from_le_bytes(s.try_into().unwrap()))
    }
    fn string(&mut self) -> Option<String> {
        let n = usize::try_from(self.i32()?).ok()?;
        self.take(n).map(|s| String::from_utf8_lossy(s).into_owned())
    }
    fn string16(&mut self) -> Option<String> {
        let n = usize::try_from(self.i32()?).ok()?;
        let s = self.take(n.checked_mul(2)?)?;
        let units: Vec<u16> = s.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        Some(String::from_utf16_lossy(&units))
    }
}

fn le_i32(b: &[u8], at: usize) -> Option<i32> {
    b.get(at..at + 4).map(|s| i32::from_le_bytes(s.try_into().unwrap()))
}
fn le_u64(b: &[u8], at: usize) -> Option<u64> {
    b.get(at..at + 8).map(|s| u64::from_le_bytes(s.try_into().unwrap()))
}

const COLORS: [&str; 9] = ["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"];

#[derive(Default)]
struct CTab {
    window: i32,
    index: i32,
    nav: BTreeMap<i32, (String, String)>,
    selected: Option<i32>,
    pinned: bool,
    group: Option<(u64, u64)>,
}

/// A `Session_*` file: the tabs still open at its end, window by window, in their order.
pub fn from_snss(bytes: &[u8]) -> Result<Vec<InTab>, String> {
    if bytes.get(..4) != Some(b"SNSS") {
        return Err("not a Chromium session file".into());
    }
    let mut tabs: HashMap<i32, CTab> = HashMap::new();
    let mut closed_windows: HashSet<i32> = HashSet::new();
    let mut groups: HashMap<(u64, u64), (String, String)> = HashMap::new();
    let mut at = 8;
    while at + 2 <= bytes.len() {
        let size = u16::from_le_bytes([bytes[at], bytes[at + 1]]) as usize;
        at += 2;
        let Some(cmd) = bytes.get(at..at + size) else { break };
        at += size;
        let Some((&id, p)) = cmd.split_first() else { continue };
        match id {
            // the tab's window: {window, tab}
            0 => {
                if let (Some(w), Some(t)) = (le_i32(p, 0), le_i32(p, 4)) {
                    tabs.entry(t).or_default().window = w;
                }
            }
            // the tab's place in its window: {tab, index}
            2 => {
                if let (Some(t), Some(i)) = (le_i32(p, 0), le_i32(p, 4)) {
                    tabs.entry(t).or_default().index = i;
                }
            }
            // a page in the tab's history: pickle {tab, index, url, title, …}
            6 => {
                let mut k = Pickle::new(p);
                if let (Some(t), Some(i), Some(url), Some(title)) = (k.i32(), k.i32(), k.string(), k.string16()) {
                    tabs.entry(t).or_default().nav.insert(i, (url, title));
                }
            }
            // which page of its history the tab shows: {tab, index}
            7 => {
                if let (Some(t), Some(i)) = (le_i32(p, 0), le_i32(p, 4)) {
                    tabs.entry(t).or_default().selected = Some(i);
                }
            }
            // pinned: {tab, bool}
            12 => {
                if let Some(t) = le_i32(p, 0) {
                    tabs.entry(t).or_default().pinned = p.get(4).copied().unwrap_or(0) != 0;
                }
            }
            // a tab closed: {tab, time}
            16 => {
                if let Some(t) = le_i32(p, 0) {
                    tabs.remove(&t);
                }
            }
            // a window closed: {window, time}
            17 => {
                if let Some(w) = le_i32(p, 0) {
                    closed_windows.insert(w);
                }
            }
            // the tab's group: {tab, (pad), high, low, has_group}
            25 => {
                if let (Some(t), Some(hi), Some(lo)) = (le_i32(p, 0), le_u64(p, 8), le_u64(p, 16)) {
                    let has = p.get(24).copied().unwrap_or(0) != 0;
                    tabs.entry(t).or_default().group = has.then_some((hi, lo));
                }
            }
            // a group's name and colour: pickle {high, low, title, color, …}
            27 => {
                let mut k = Pickle::new(p);
                if let (Some(hi), Some(lo), Some(title), Some(color)) = (k.u64(), k.u64(), k.string16(), k.i32()) {
                    let c = COLORS.get(color as usize).copied().unwrap_or("grey");
                    groups.insert((hi, lo), (title, c.to_string()));
                }
            }
            _ => {}
        }
    }
    let mut list: Vec<(i32, i32, i32, CTab)> = tabs
        .into_iter()
        .filter(|(_, t)| !closed_windows.contains(&t.window) && !t.nav.is_empty())
        .map(|(id, t)| (t.window, t.index, id, t))
        .collect();
    list.sort_by_key(|(w, i, id, _)| (*w, *i, *id));
    let mut out = vec![];
    for (_, _, _, t) in list {
        let page = t.selected.and_then(|i| t.nav.get(&i)).or_else(|| t.nav.values().next_back());
        let Some((url, title)) = page else { continue };
        if !wanted(url) {
            continue;
        }
        let group = t.group.map(|g| groups.get(&g).cloned().unwrap_or_else(|| (String::new(), "grey".into())));
        out.push(InTab { url: url.clone(), title: title.clone(), pinned: t.pinned, group });
    }
    Ok(out)
}

// ------------------------------------------------------------ Firefox

/// An LZ4 block (no frame) of `size` bytes once unpacked.
fn lz4_block(src: &[u8], size: usize) -> Option<Vec<u8>> {
    let mut out: Vec<u8> = Vec::with_capacity(size);
    let mut i = 0;
    let more = |i: &mut usize, n: &mut usize| -> Option<()> {
        loop {
            let b = *src.get(*i)?;
            *i += 1;
            *n += b as usize;
            if b != 255 {
                return Some(());
            }
        }
    };
    while i < src.len() {
        let tok = src[i];
        i += 1;
        let mut lit = (tok >> 4) as usize;
        if lit == 15 {
            more(&mut i, &mut lit)?;
        }
        out.extend_from_slice(src.get(i..i + lit)?);
        i += lit;
        if i >= src.len() {
            break;
        }
        let off = u16::from_le_bytes([*src.get(i)?, *src.get(i + 1)?]) as usize;
        i += 2;
        let mut n = (tok & 15) as usize;
        if n == 15 {
            more(&mut i, &mut n)?;
        }
        n += 4;
        if off == 0 || off > out.len() {
            return None;
        }
        let from = out.len() - off;
        for k in 0..n {
            let b = out[from + k];
            out.push(b);
        }
        if out.len() > size.max(1) * 2 + 1024 {
            return None;
        }
    }
    Some(out)
}

/// `mozLz40\0`, the size, then one LZ4 block.
pub fn unmozlz4(b: &[u8]) -> Result<Vec<u8>, String> {
    if b.get(..8) != Some(b"mozLz40\0") {
        return Err("not a Firefox session file".into());
    }
    let size = u32::from_le_bytes(b.get(8..12).ok_or("cut short")?.try_into().unwrap()) as usize;
    lz4_block(&b[12..], size).ok_or_else(|| "the Firefox session file is damaged".into())
}

pub fn from_firefox(json: &str) -> Result<Vec<InTab>, String> {
    let v: serde_json::Value = serde_json::from_str(json).map_err(err)?;
    let mut out = vec![];
    for w in v.get("windows").and_then(|w| w.as_array()).into_iter().flatten() {
        let groups: HashMap<String, (String, String)> = w
            .get("groups")
            .and_then(|g| g.as_array())
            .into_iter()
            .flatten()
            .filter_map(|g| Some((g.get("id")?.as_str()?.to_string(), (g.get("name").and_then(|n| n.as_str()).unwrap_or("").to_string(), g.get("color").and_then(|n| n.as_str()).unwrap_or("grey").to_string()))))
            .collect();
        for t in w.get("tabs").and_then(|t| t.as_array()).into_iter().flatten() {
            let entries = t.get("entries").and_then(|e| e.as_array()).cloned().unwrap_or_default();
            let i = t.get("index").and_then(|i| i.as_u64()).unwrap_or(entries.len() as u64).max(1) as usize - 1;
            let Some(e) = entries.get(i.min(entries.len().saturating_sub(1))) else { continue };
            let url = e.get("url").and_then(|u| u.as_str()).unwrap_or("");
            if !wanted(url) {
                continue;
            }
            let group = t.get("groupId").and_then(|g| g.as_str()).map(|g| groups.get(g).cloned().unwrap_or_else(|| (String::new(), "grey".into())));
            out.push(InTab {
                url: url.to_string(),
                title: e.get("title").and_then(|u| u.as_str()).unwrap_or("").to_string(),
                pinned: t.get("pinned").and_then(|p| p.as_bool()).unwrap_or(false),
                group,
            });
        }
    }
    Ok(out)
}

// ------------------------------------------------------------ where they are

fn newest(dir: &Path, prefix: &str) -> Option<PathBuf> {
    std::fs::read_dir(dir)
        .ok()?
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().starts_with(prefix))
        .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
        .max_by_key(|(t, _)| *t)
        .map(|(_, p)| p)
}

/// The browsers on this computer whose open tabs can be read, with the file that has them.
#[tauri::command]
pub fn browser_tabs_sources() -> Vec<Source> {
    let mut out = vec![];
    if let Some(local) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) {
        for (name, dir) in [
            ("Chrome", "Google\\Chrome\\User Data"),
            ("Edge", "Microsoft\\Edge\\User Data"),
            ("Яндекс.Браузер", "Yandex\\YandexBrowser\\User Data"),
            ("Brave", "BraveSoftware\\Brave-Browser\\User Data"),
            ("Vivaldi", "Vivaldi\\User Data"),
        ] {
            let Ok(rd) = std::fs::read_dir(local.join(dir)) else { continue };
            let mut profiles: Vec<PathBuf> = rd.filter_map(|e| e.ok()).map(|e| e.path()).filter(|p| p.join("Sessions").is_dir()).collect();
            profiles.sort();
            for p in profiles {
                let Some(file) = newest(&p.join("Sessions"), "Session_") else { continue };
                let prof = p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
                out.push(Source { name: if prof == "Default" { name.into() } else { format!("{name} ({prof})") }, path: file.to_string_lossy().into() });
            }
        }
    }
    if let Some(roaming) = std::env::var_os("APPDATA").map(PathBuf::from) {
        for (name, dir) in [("Opera", "Opera Software\\Opera Stable"), ("Opera GX", "Opera Software\\Opera GX Stable")] {
            if let Some(file) = newest(&roaming.join(dir).join("Sessions"), "Session_") {
                out.push(Source { name: name.into(), path: file.to_string_lossy().into() });
            }
        }
        if let Ok(rd) = std::fs::read_dir(roaming.join("Mozilla\\Firefox\\Profiles")) {
            let mut profiles: Vec<PathBuf> = rd.filter_map(|e| e.ok()).map(|e| e.path()).collect();
            profiles.sort();
            for p in profiles {
                // while Firefox runs its tabs are in recovery.jsonlz4; once closed, in sessionstore.jsonlz4
                let files = [p.join("sessionstore-backups\\recovery.jsonlz4"), p.join("sessionstore.jsonlz4")];
                let Some(file) = files.iter().filter_map(|f| Some((f.metadata().ok()?.modified().ok()?, f))).max_by_key(|(t, _)| *t).map(|(_, f)| f.clone()) else { continue };
                let prof = p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
                let short = prof.split_once('.').map(|(_, b)| b.to_string()).unwrap_or(prof);
                out.push(Source { name: format!("Firefox ({short})"), path: file.to_string_lossy().into() });
            }
        }
    }
    out
}

/// The tabs open in the file `browser_tabs_sources` named.
#[tauri::command]
pub fn browser_tabs_import(path: String) -> Result<Vec<InTab>, String> {
    let bytes = std::fs::read(Path::new(&path)).map_err(|e| if e.raw_os_error() == Some(32) { "busy".to_string() } else { err(e) })?;
    if bytes.starts_with(b"mozLz40\0") {
        let json = unmozlz4(&bytes)?;
        from_firefox(&String::from_utf8_lossy(&json))
    } else {
        from_snss(&bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cmd(out: &mut Vec<u8>, id: u8, payload: &[u8]) {
        out.extend_from_slice(&((payload.len() + 1) as u16).to_le_bytes());
        out.push(id);
        out.extend_from_slice(payload);
    }
    fn pair(a: i32, b: i32) -> Vec<u8> {
        [a.to_le_bytes(), b.to_le_bytes()].concat()
    }
    fn pad(v: &mut Vec<u8>) {
        while v.len() % 4 != 0 {
            v.push(0);
        }
    }
    fn nav(tab: i32, index: i32, url: &str, title: &str) -> Vec<u8> {
        let mut b = vec![0; 4];
        b.extend(pair(tab, index));
        b.extend((url.len() as i32).to_le_bytes());
        b.extend(url.as_bytes());
        pad(&mut b);
        let t: Vec<u16> = title.encode_utf16().collect();
        b.extend((t.len() as i32).to_le_bytes());
        for u in t {
            b.extend(u.to_le_bytes());
        }
        pad(&mut b);
        b
    }

    #[test]
    fn chromium_sessions_give_the_open_tabs_in_order() {
        let mut f = b"SNSS".to_vec();
        f.extend(3i32.to_le_bytes());
        cmd(&mut f, 0, &pair(1, 10));
        cmd(&mut f, 2, &pair(10, 1));
        cmd(&mut f, 6, &nav(10, 0, "https://a.example/", "Первая"));
        cmd(&mut f, 6, &nav(10, 1, "https://a.example/next", "Вторая"));
        cmd(&mut f, 7, &pair(10, 1));
        cmd(&mut f, 0, &pair(1, 11));
        cmd(&mut f, 2, &pair(11, 0));
        cmd(&mut f, 6, &nav(11, 0, "https://pinned.example/", "P"));
        cmd(&mut f, 12, &[11, 0, 0, 0, 1, 0, 0, 0]);
        // a closed tab and a tab of a closed window do not come
        cmd(&mut f, 0, &pair(1, 12));
        cmd(&mut f, 6, &nav(12, 0, "https://closed.example/", ""));
        cmd(&mut f, 16, &[12, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        cmd(&mut f, 0, &pair(2, 13));
        cmd(&mut f, 6, &nav(13, 0, "https://gone.example/", ""));
        cmd(&mut f, 17, &[2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        // the browser's own pages do not come
        cmd(&mut f, 0, &pair(1, 14));
        cmd(&mut f, 2, &pair(14, 2));
        cmd(&mut f, 6, &nav(14, 0, "chrome://newtab/", ""));
        // a group with a name and a colour
        let mut g = 10i32.to_le_bytes().to_vec();
        g.extend([0; 4]);
        g.extend(7u64.to_le_bytes());
        g.extend(9u64.to_le_bytes());
        g.extend([1, 0, 0, 0, 0, 0, 0, 0]);
        cmd(&mut f, 25, &g);
        let mut m = vec![0; 4];
        m.extend(7u64.to_le_bytes());
        m.extend(9u64.to_le_bytes());
        let t: Vec<u16> = "Работа".encode_utf16().collect();
        m.extend((t.len() as i32).to_le_bytes());
        for u in t {
            m.extend(u.to_le_bytes());
        }
        pad(&mut m);
        m.extend(2i32.to_le_bytes());
        cmd(&mut f, 27, &m);
        let tabs = from_snss(&f).unwrap();
        assert_eq!(
            tabs,
            vec![
                InTab { url: "https://pinned.example/".into(), title: "P".into(), pinned: true, group: None },
                InTab { url: "https://a.example/next".into(), title: "Вторая".into(), pinned: false, group: Some(("Работа".into(), "red".into())) },
            ]
        );
        assert!(from_snss(b"nope").is_err());
        // a file cut in the middle of a command still gives what came before
        let cut = &f[..f.len() - 3];
        assert_eq!(from_snss(cut).unwrap().len(), 2);
    }

    #[test]
    fn firefox_sessions_unpack_and_read() {
        // literals only: token 0xF0 + extra length, then the bytes
        let json = r#"{"windows":[{"groups":[{"id":"g1","name":"Учёба","color":"blue"}],"tabs":[{"entries":[{"url":"https://x.example/","title":"X"},{"url":"https://y.example/","title":"Y"}],"index":2,"groupId":"g1"},{"entries":[{"url":"about:newtab"}],"index":1},{"entries":[{"url":"https://z.example/","title":"Z"}],"index":1,"pinned":true}]}]}"#;
        let body = json.as_bytes();
        let mut f = b"mozLz40\0".to_vec();
        f.extend((body.len() as u32).to_le_bytes());
        f.push(0xF0);
        let mut n = body.len() - 15;
        while n >= 255 {
            f.push(255);
            n -= 255;
        }
        f.push(n as u8);
        f.extend(body);
        let raw = unmozlz4(&f).unwrap();
        assert_eq!(raw, body);
        let tabs = from_firefox(&String::from_utf8(raw).unwrap()).unwrap();
        assert_eq!(tabs.len(), 2);
        assert_eq!(tabs[0], InTab { url: "https://y.example/".into(), title: "Y".into(), pinned: false, group: Some(("Учёба".into(), "blue".into())) });
        assert!(tabs[1].pinned);
    }

    #[test]
    fn lz4_copies_repeat() {
        // "abcabcabcabc": 3 literals, then a match of 9 at offset 3
        let src = [0x35, b'a', b'b', b'c', 3, 0];
        assert_eq!(lz4_block(&src, 12).unwrap(), b"abcabcabcabc");
        assert!(lz4_block(&[0x10, b'a', 9, 0], 10).is_none());
    }
}
