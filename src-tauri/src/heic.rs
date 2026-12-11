//! HEIC writing. ffmpeg has no HEIF muxer, so ffmpeg (libx265) encodes the picture as 512×512 tiles, one intra
//! picture each, and the HEIF container is written here: a grid image made of hidden tile images, the way phones
//! store photos (a single HEVC picture as big as a photo would pass the codec's level limits).
use crate::ffmpeg;

const TILE: u32 = 512;

/// Writes `dst` as HEIC from the picture `src` (`w`×`h`, an 8-bit PNG); `crf` 0…51, lower is better.
pub fn encode(src: &str, w: u32, h: u32, crf: u32, dst: &str) -> anyhow::Result<()> {
    anyhow::ensure!(w > 0 && h > 0, "empty picture");
    let cols = w.div_ceil(TILE);
    let rows = h.div_ceil(TILE);
    anyhow::ensure!(cols <= 256 && rows <= 256, "picture too large for HEIC ({w}×{h})");
    // padded to whole tiles, cut into tiles (row by row), in full-range BT.709 YUV 4:2:0, the most widely read kind
    // (the padding repeats the edge pixels, so the edge tiles do not bleed dark into the picture)
    let (pw, ph) = (cols * TILE, rows * TILE);
    let smear = if pw > w || ph > h { format!(",fillborders=right={}:bottom={}:mode=smear", pw - w, ph - h) } else { String::new() };
    let vf = format!("pad={pw}:{ph}:0:0{smear},untile={cols}x{rows},scale=out_color_matrix=bt709:out_range=pc:flags=accurate_rnd+full_chroma_int,format=yuv420p");
    let mut cmd = ffmpeg::ffmpeg()?;
    cmd.arg("-i").arg(src).args(["-vf", &vf]).args(["-color_range", "pc", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "iec61966-2-1"]);
    // every tile a key frame of its own, forced (keyint=1 would make x265 signal the RExt "Main Intra" profile,
    // which fewer decoders take than plain Main)
    cmd.args(["-c:v", "libx265", "-preset", "medium", "-crf", &crf.min(51).to_string(), "-force_key_frames", "expr:1"]);
    cmd.args(["-x265-params", "bframes=0:keyint=100000:min-keyint=1:scenecut=0:open-gop=0:info=0:log-level=error", "-f", "hevc", "-"]);
    let out = cmd.output()?;
    anyhow::ensure!(!out.stdout.is_empty(), "ffmpeg could not encode HEVC: {}", String::from_utf8_lossy(&out.stderr).trim());

    let nals = split_annexb(&out.stdout);
    let (mut vps, mut sps, mut pps) = (None, None, None);
    let mut pics: Vec<Vec<&[u8]>> = Vec::new();
    for n in nals {
        if n.len() < 3 {
            continue;
        }
        match (n[0] >> 1) & 0x3f {
            // the tiles share one set (checked: they all go in one hvcC)
            32 | 33 | 34 => {
                let slot = match (n[0] >> 1) & 0x3f {
                    32 => &mut vps,
                    33 => &mut sps,
                    _ => &mut pps,
                };
                match slot {
                    None => *slot = Some(n),
                    Some(prev) => anyhow::ensure!(*prev == n, "the tiles were encoded with different parameter sets"),
                }
            }
            t if t < 32 => {
                // a new picture starts with first_slice_segment_in_pic_flag set
                if n[2] & 0x80 != 0 || pics.is_empty() {
                    pics.push(Vec::new());
                }
                pics.last_mut().unwrap().push(n);
            }
            _ => {}
        }
    }
    let (vps, sps, pps) = match (vps, sps, pps) {
        (Some(a), Some(b), Some(c)) => (a, b, c),
        _ => anyhow::bail!("the HEVC stream has no parameter sets"),
    };
    anyhow::ensure!(pics.len() == (cols * rows) as usize, "expected {} tiles, ffmpeg gave {}", cols * rows, pics.len());
    std::fs::write(dst, container(w, h, cols, rows, &hvcc(vps, sps, pps)?, &pics))?;
    Ok(())
}

/// NAL units of an Annex B stream (start codes removed).
fn split_annexb(b: &[u8]) -> Vec<&[u8]> {
    let mut starts = Vec::new();
    let mut i = 0;
    while i + 3 <= b.len() {
        if b[i] == 0 && b[i + 1] == 0 && b[i + 2] == 1 {
            starts.push(i + 3);
            i += 3;
        } else {
            i += 1;
        }
    }
    let mut out = Vec::new();
    for (k, &s) in starts.iter().enumerate() {
        let mut e = if k + 1 < starts.len() { starts[k + 1] - 3 } else { b.len() };
        // a 4-byte start code leaves a zero byte at the end of the previous unit
        while e > s && b[e - 1] == 0 {
            e -= 1;
        }
        out.push(&b[s..e]);
    }
    out
}

/// A NAL unit's payload without emulation prevention bytes (00 00 03).
fn rbsp(n: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(n.len());
    let mut zeros = 0;
    for &x in &n[2..] {
        if zeros >= 2 && x == 3 {
            zeros = 0;
            continue;
        }
        zeros = if x == 0 { zeros + 1 } else { 0 };
        out.push(x);
    }
    out
}

struct Bits<'a> {
    b: &'a [u8],
    pos: usize,
}
impl Bits<'_> {
    fn bit(&mut self) -> anyhow::Result<u32> {
        let byte = *self.b.get(self.pos / 8).ok_or_else(|| anyhow::anyhow!("SPS too short"))?;
        let v = (byte >> (7 - self.pos % 8)) & 1;
        self.pos += 1;
        Ok(v as u32)
    }
    fn ue(&mut self) -> anyhow::Result<u32> {
        let mut zeros = 0;
        while self.bit()? == 0 {
            zeros += 1;
            anyhow::ensure!(zeros < 32, "bad SPS");
        }
        let mut v = 0u32;
        for _ in 0..zeros {
            v = (v << 1) | self.bit()?;
        }
        Ok((1 << zeros) - 1 + v)
    }
}

/// The HEVC decoder configuration record (hvcC) from the parameter sets.
fn hvcc(vps: &[u8], sps: &[u8], pps: &[u8]) -> anyhow::Result<Vec<u8>> {
    let r = rbsp(sps);
    anyhow::ensure!(r.len() > 13, "SPS too short");
    // byte 0: vps id, max sub layers, nesting; bytes 1..=12: the general profile, tier and level
    anyhow::ensure!((r[0] >> 1) & 7 == 0, "multi-layer HEVC is not expected here");
    let ptl = &r[1..13];
    let mut bits = Bits { b: &r, pos: 13 * 8 };
    bits.ue()?; // sps id
    let chroma = bits.ue()?;
    if chroma == 3 {
        bits.bit()?;
    }
    bits.ue()?; // width
    bits.ue()?; // height
    if bits.bit()? == 1 {
        for _ in 0..4 {
            bits.ue()?;
        }
    }
    let depth_y = bits.ue()?;
    let depth_c = bits.ue()?;

    let mut v = vec![1u8];
    v.extend_from_slice(ptl);
    v.extend_from_slice(&[0xf0, 0x00]); // min_spatial_segmentation_idc 0
    v.push(0xfc); // parallelism type 0
    v.push(0xfc | (chroma as u8 & 3));
    v.push(0xf8 | (depth_y as u8 & 7));
    v.push(0xf8 | (depth_c as u8 & 7));
    v.extend_from_slice(&[0, 0]); // average frame rate
    v.push((1 << 3) | (1 << 2) | 3); // one temporal layer, nested, 4-byte NAL lengths
    v.push(3);
    for (t, n) in [(32u8, vps), (33, sps), (34, pps)] {
        v.push(0x80 | t);
        v.extend_from_slice(&1u16.to_be_bytes());
        v.extend_from_slice(&(n.len() as u16).to_be_bytes());
        v.extend_from_slice(n);
    }
    Ok(v)
}

fn bx(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
    let mut v = Vec::with_capacity(body.len() + 8);
    v.extend_from_slice(&((body.len() + 8) as u32).to_be_bytes());
    v.extend_from_slice(kind);
    v.extend_from_slice(body);
    v
}
fn full(kind: &[u8; 4], version: u8, flags: u32, body: &[u8]) -> Vec<u8> {
    let mut b = vec![version];
    b.extend_from_slice(&flags.to_be_bytes()[1..]);
    b.extend_from_slice(body);
    bx(kind, &b)
}
fn ispe(w: u32, h: u32) -> Vec<u8> {
    let mut b = w.to_be_bytes().to_vec();
    b.extend_from_slice(&h.to_be_bytes());
    full(b"ispe", 0, 0, &b)
}

/// The HEIF file: item 1 is the grid (the primary picture), items 2… the tiles row by row.
fn container(w: u32, h: u32, cols: u32, rows: u32, hvcc: &[u8], pics: &[Vec<&[u8]>]) -> Vec<u8> {
    let n = pics.len();
    // the grid's description, then each tile's NAL units with 4-byte lengths
    let big = w > 65535 || h > 65535;
    let mut grid = vec![0u8, big as u8, (rows - 1) as u8, (cols - 1) as u8];
    if big {
        grid.extend_from_slice(&w.to_be_bytes());
        grid.extend_from_slice(&h.to_be_bytes());
    } else {
        grid.extend_from_slice(&(w as u16).to_be_bytes());
        grid.extend_from_slice(&(h as u16).to_be_bytes());
    }
    let tiles: Vec<Vec<u8>> = pics
        .iter()
        .map(|p| {
            let mut t = Vec::new();
            for nal in p {
                t.extend_from_slice(&(nal.len() as u32).to_be_bytes());
                t.extend_from_slice(nal);
            }
            t
        })
        .collect();

    let ftyp = bx(b"ftyp", b"heic\0\0\0\0mif1heicmiaf");
    let meta = |data_at: u32| -> Vec<u8> {
        let hdlr = full(b"hdlr", 0, 0, b"\0\0\0\0pict\0\0\0\0\0\0\0\0\0\0\0\0\0");
        let pitm = full(b"pitm", 0, 0, &1u16.to_be_bytes());
        // iloc v1: 4-byte offsets and lengths, no base offset, construction method 0 (in this file)
        let mut il = vec![0x44, 0x00];
        il.extend_from_slice(&((n + 1) as u16).to_be_bytes());
        let mut at = data_at;
        for (id, len) in std::iter::once(grid.len()).chain(tiles.iter().map(|t| t.len())).enumerate() {
            il.extend_from_slice(&((id + 1) as u16).to_be_bytes());
            il.extend_from_slice(&[0, 0]); // construction method 0
            il.extend_from_slice(&[0, 0]); // data reference: this file
            il.extend_from_slice(&1u16.to_be_bytes());
            il.extend_from_slice(&at.to_be_bytes());
            il.extend_from_slice(&(len as u32).to_be_bytes());
            at += len as u32;
        }
        let iloc = full(b"iloc", 1, 0, &il);
        let mut inf = ((n + 1) as u16).to_be_bytes().to_vec();
        let infe = |id: u16, kind: &[u8; 4], hidden: bool| {
            let mut b = id.to_be_bytes().to_vec();
            b.extend_from_slice(&[0, 0]);
            b.extend_from_slice(kind);
            b.push(0);
            full(b"infe", 2, hidden as u32, &b)
        };
        inf.extend(infe(1, b"grid", false));
        for k in 0..n {
            inf.extend(infe((k + 2) as u16, b"hvc1", true));
        }
        let iinf = full(b"iinf", 0, 0, &inf);
        let mut dimg = 1u16.to_be_bytes().to_vec();
        dimg.extend_from_slice(&(n as u16).to_be_bytes());
        for k in 0..n {
            dimg.extend_from_slice(&((k + 2) as u16).to_be_bytes());
        }
        let iref = full(b"iref", 0, 0, &bx(b"dimg", &dimg));
        // properties: 1 hvcC, 2 the tile size, 3 the picture size, 4 its colours (sRGB, full-range BT.709 YUV)
        let mut nclx = b"nclx".to_vec();
        nclx.extend_from_slice(&[0, 1, 0, 13, 0, 1, 0x80]);
        let ipco = bx(b"ipco", &[bx(b"hvcC", hvcc), ispe(TILE, TILE), ispe(w, h), bx(b"colr", &nclx)].concat());
        let mut ma = ((n + 1) as u32).to_be_bytes().to_vec();
        ma.extend_from_slice(&1u16.to_be_bytes());
        ma.extend_from_slice(&[2, 3, 4]);
        for k in 0..n {
            ma.extend_from_slice(&((k + 2) as u16).to_be_bytes());
            ma.extend_from_slice(&[2, 0x81, 2]);
        }
        let ipma = full(b"ipma", 0, 0, &ma);
        let iprp = bx(b"iprp", &[ipco, ipma].concat());
        full(b"meta", 0, 0, &[hdlr, pitm, iloc, iinf, iref, iprp].concat())
    };
    // the meta box has the same size whatever offsets it holds
    let size = meta(0).len() as u32;
    let data_at = ftyp.len() as u32 + size + 8;
    let mut mdat = grid.clone();
    for t in &tiles {
        mdat.extend_from_slice(t);
    }
    [ftyp, meta(data_at), bx(b"mdat", &mdat)].concat()
}
