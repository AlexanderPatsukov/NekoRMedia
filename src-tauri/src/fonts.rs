//! Installed fonts: the faces in the system and per-user font folders (family and style read from each file's
//! `name` table), and a face's bytes as a standalone font file (faces in a .ttc collection are cut out of it, since
//! the font parser in the webview reads single fonts only).
use rayon::prelude::*;
use serde::Serialize;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

#[derive(Serialize, Clone)]
pub struct Face {
    /// the family as the system lists it (what CSS `font-family` matches)
    pub family: String,
    /// "Regular", "Bold", "Italic", "Bold Italic", ...
    pub style: String,
    pub path: String,
    /// the face inside a collection (0 for single fonts)
    pub index: u32,
    pub weight: u16,
    pub italic: bool,
}

fn folders() -> Vec<PathBuf> {
    let mut v = Vec::new();
    if let Some(w) = std::env::var_os("WINDIR") {
        v.push(PathBuf::from(w).join("Fonts"));
    } else {
        v.push(PathBuf::from(r"C:\Windows\Fonts"));
    }
    if let Some(l) = std::env::var_os("LOCALAPPDATA") {
        v.push(PathBuf::from(l).join(r"Microsoft\Windows\Fonts"));
    }
    v
}

fn be16(b: &[u8], o: usize) -> u16 {
    b.get(o..o + 2).map_or(0, |x| u16::from_be_bytes([x[0], x[1]]))
}
fn be32(b: &[u8], o: usize) -> u32 {
    b.get(o..o + 4).map_or(0, |x| u32::from_be_bytes([x[0], x[1], x[2], x[3]]))
}

fn read_at(f: &mut File, off: u64, len: usize) -> Option<Vec<u8>> {
    f.seek(SeekFrom::Start(off)).ok()?;
    let mut b = vec![0u8; len];
    f.read_exact(&mut b).ok()?;
    Some(b)
}

/// The table directory of the face at `off`: (tag, offset, length).
fn tables(f: &mut File, off: u64) -> Option<Vec<([u8; 4], u32, u32)>> {
    let head = read_at(f, off, 12)?;
    let n = be16(&head, 4) as usize;
    if n == 0 || n > 512 {
        return None;
    }
    let dir = read_at(f, off + 12, n * 16)?;
    Some(
        (0..n)
            .map(|i| {
                let r = &dir[i * 16..i * 16 + 16];
                ([r[0], r[1], r[2], r[3]], be32(r, 8), be32(r, 12))
            })
            .collect(),
    )
}

/// The strings of a `name` table by name id, preferring English (Windows platform), then any Windows string.
fn names(t: &[u8]) -> [Option<String>; 18] {
    let mut out: [Option<String>; 18] = Default::default();
    let mut rank = [0u8; 18];
    let count = be16(t, 2) as usize;
    let store = be16(t, 4) as usize;
    for i in 0..count {
        let r = 6 + i * 12;
        let (plat, enc, lang, id, len, off) = (be16(t, r), be16(t, r + 2), be16(t, r + 4), be16(t, r + 6) as usize, be16(t, r + 8) as usize, be16(t, r + 10) as usize);
        if id >= out.len() {
            continue;
        }
        let Some(raw) = t.get(store + off..store + off + len) else { continue };
        let (score, s) = match (plat, enc) {
            (3, 0 | 1 | 10) => {
                let u: Vec<u16> = raw.chunks_exact(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect();
                (if lang == 0x409 { 3 } else { 2 }, String::from_utf16_lossy(&u))
            }
            (1, 0) => (1, raw.iter().map(|&c| c as char).collect()),
            _ => continue,
        };
        if score > rank[id] && !s.trim().is_empty() {
            rank[id] = score;
            out[id] = Some(s.trim().to_string());
        }
    }
    out
}

fn faces_of(path: &Path) -> Vec<Face> {
    let Ok(mut f) = File::open(path) else { return vec![] };
    let Some(head) = read_at(&mut f, 0, 12) else { return vec![] };
    let offsets: Vec<u64> = if &head[0..4] == b"ttcf" {
        let n = be32(&head, 8).min(64) as usize;
        match read_at(&mut f, 12, n * 4) {
            Some(b) => (0..n).map(|i| be32(&b, i * 4) as u64).collect(),
            None => return vec![],
        }
    } else {
        vec![0]
    };
    let mut out = Vec::new();
    for (index, off) in offsets.into_iter().enumerate() {
        let Some(dir) = tables(&mut f, off) else { continue };
        let find = |tag: &[u8; 4]| dir.iter().find(|t| &t.0 == tag).copied();
        let Some((_, no, nl)) = find(b"name") else { continue };
        // fonts with outlines the 3D text can read
        if find(b"glyf").is_none() && find(b"CFF ").is_none() {
            continue;
        }
        let Some(nt) = read_at(&mut f, no as u64, (nl as usize).min(1 << 20)) else { continue };
        let n = names(&nt);
        let Some(family) = n[1].clone() else { continue };
        let style = n[2].clone().unwrap_or_else(|| "Regular".into());
        let (mut weight, mut italic) = (400u16, style.to_lowercase().contains("italic") || style.to_lowercase().contains("oblique"));
        if let Some((_, oo, ol)) = find(b"OS/2") {
            if let Some(os2) = read_at(&mut f, oo as u64, (ol as usize).min(96)) {
                weight = be16(&os2, 4);
                italic |= be16(&os2, 62) & 1 != 0;
            }
        }
        out.push(Face { family, style, path: path.to_string_lossy().into_owned(), index: index as u32, weight, italic });
    }
    out
}

static LIST: OnceLock<Vec<Face>> = OnceLock::new();

/// Every installed face, sorted by family then weight.
pub fn list() -> Vec<Face> {
    LIST.get_or_init(|| {
        let mut files = Vec::new();
        for d in folders() {
            let Ok(rd) = std::fs::read_dir(&d) else { continue };
            for e in rd.flatten() {
                let p = e.path();
                let ext = p.extension().and_then(|x| x.to_str()).unwrap_or("").to_lowercase();
                if matches!(ext.as_str(), "ttf" | "otf" | "ttc" | "otc") {
                    files.push(p);
                }
            }
        }
        let mut v: Vec<Face> = files.par_iter().flat_map(|p| faces_of(p)).collect();
        v.sort_by(|a, b| a.family.to_lowercase().cmp(&b.family.to_lowercase()).then(a.weight.cmp(&b.weight)).then(a.italic.cmp(&b.italic)));
        v.dedup_by(|a, b| a.family == b.family && a.style == b.style);
        v
    })
    .clone()
}

/// The face as a standalone font file. Only files of the font folders are read.
pub fn bytes(path: &str, index: u32) -> Result<Vec<u8>, String> {
    let p = Path::new(path);
    let canon = std::fs::canonicalize(p).map_err(|e| e.to_string())?;
    let allowed = folders().iter().filter_map(|d| std::fs::canonicalize(d).ok()).any(|d| canon.starts_with(d));
    if !allowed {
        return Err("not a font folder".into());
    }
    let b = std::fs::read(&canon).map_err(|e| e.to_string())?;
    if b.len() < 12 || &b[0..4] != b"ttcf" {
        return Ok(b);
    }
    let n = be32(&b, 8);
    if index >= n {
        return Err("no such face".into());
    }
    let off = be32(&b, 12 + index as usize * 4) as usize;
    let count = be16(&b, off + 4) as usize;
    // a new file: the face's header and table directory, then its tables (4-byte aligned)
    let mut out = Vec::with_capacity(b.len() / n.max(1) as usize);
    out.extend_from_slice(&b[off..off + 12]);
    let dir_end = 12 + count * 16;
    out.resize(dir_end, 0);
    let mut pos = dir_end;
    let mut data = Vec::new();
    for i in 0..count {
        let r = off + 12 + i * 16;
        let (to, tl) = (be32(&b, r + 8) as usize, be32(&b, r + 12) as usize);
        let src = b.get(to..to + tl).ok_or("bad font")?;
        let d = 12 + i * 16;
        out[d..d + 8].copy_from_slice(&b[r..r + 8]);
        out[d + 8..d + 12].copy_from_slice(&(pos as u32).to_be_bytes());
        out[d + 12..d + 16].copy_from_slice(&(tl as u32).to_be_bytes());
        data.extend_from_slice(src);
        while data.len() % 4 != 0 {
            data.push(0);
        }
        pos = dir_end + data.len();
    }
    out.extend_from_slice(&data);
    Ok(out)
}

#[cfg(test)]
mod tests {
    #[test]
    fn lists_and_cuts_faces() {
        let v = super::list();
        assert!(v.iter().any(|f| f.family == "Arial" && f.style == "Bold"), "Arial Bold listed");
        let ttc = v.iter().find(|f| f.path.to_lowercase().ends_with(".ttc") && f.index > 0).expect("a collection face");
        let b = super::bytes(&ttc.path, ttc.index).unwrap();
        assert!(&b[0..4] == [0, 1, 0, 0] || &b[0..4] == b"OTTO" || &b[0..4] == b"true");
        assert!(super::bytes(r"C:\Windows\System32\notepad.exe", 0).is_err());
        println!("{} faces, {} families", v.len(), v.iter().map(|f| &f.family).collect::<std::collections::HashSet<_>>().len());
    }
}
