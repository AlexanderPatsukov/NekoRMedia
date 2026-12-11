// nv-raw: decodes one camera raw file (CR2, CR3, NEF, ARW, DNG, RAF, ORF, RW2…) with rawler and writes it to
// stdout for NekoVideo, which runs this program the way it runs ffmpeg. Keeping rawler (LGPL-2.1) in its own
// program means the app itself does not link it; this program and its source are what the LGPL covers.
//
//   nv-raw <file>      → stdout: "NVRW", u32 LE JSON length, JSON (size, camera, exposure), u16 LE RGB pixels
//   nv-raw --version   → the version
//
// Errors go to stderr with exit code 1.
//
// The picture is demosaiced, white balanced as shot and taken to linear sRGB primaries; tone, colour and detail
// are left to the editor's Camera Raw dialog.
use std::io::Write;
use rawler::decoders::RawDecodeParams;
use rawler::imgop::develop::{Intermediate, ProcessingStep, RawDevelop};
use rawler::rawsource::RawSource;
use serde_json::json;

/// Linear values are stored as u16 with this many steps per 1.0, which leaves two stops above white for highlight recovery.
const ONE: f32 = 16384.0;

fn ratio(r: &Option<rawler::formats::tiff::Rational>) -> Option<f64> {
  r.as_ref().filter(|r| r.d != 0).map(|r| r.n as f64 / r.d as f64)
}

/// "NVRW", a little-endian u32 with the JSON's length, the JSON (size, camera, exposure), then the pixels: u16 RGB, row after row.
fn decode(path: &str) -> anyhow::Result<Vec<u8>> {
  let src = RawSource::new(std::path::Path::new(path))?;
  let decoder = rawler::get_decoder(&src)?;
  let params = RawDecodeParams::default();
  let raw = decoder.raw_image(&src, &params, false)?;
  let meta = decoder.raw_metadata(&src, &params).ok();
  let develop = RawDevelop::new_with(&[
    ProcessingStep::Rescale,
    ProcessingStep::Demosaic,
    ProcessingStep::FujiRotate,
    ProcessingStep::CropActiveArea,
    ProcessingStep::WhiteBalance,
    ProcessingStep::Calibrate,
    ProcessingStep::CropDefault,
  ]);
  let (w, h, px): (usize, usize, Vec<[f32; 3]>) = match develop.develop_intermediate(&raw)? {
    Intermediate::ThreeColor(p) => (p.width, p.height, p.data),
    Intermediate::Monochrome(p) => (p.width, p.height, p.data.iter().map(|&v| [v, v, v]).collect()),
    Intermediate::FourColor(p) => (p.width, p.height, p.data.iter().map(|v| [v[0], v[1], v[2]]).collect()),
  };
  // the camera's orientation: flips first, then the transpose
  let (transpose, hflip, vflip) = raw.orientation.to_flips();
  let (ow, oh) = if transpose { (h, w) } else { (w, h) };
  let mut out = vec![0u16; ow * oh * 3];
  let q = |v: f32| (v.max(0.0) * ONE).min(65535.0) as u16;
  for y in 0..h {
    for x in 0..w {
      let sx = if hflip { w - 1 - x } else { x };
      let sy = if vflip { h - 1 - y } else { y };
      let (dx, dy) = if transpose { (sy, sx) } else { (sx, sy) };
      let p = px[y * w + x];
      let o = (dy * ow + dx) * 3;
      out[o] = q(p[0]);
      out[o + 1] = q(p[1]);
      out[o + 2] = q(p[2]);
    }
  }
  let info = match &meta {
    Some(m) => json!({
      "w": ow, "h": oh, "one": ONE,
      "make": m.make, "model": m.model,
      "lens": m.lens.as_ref().map(|l| format!("{} {}", l.lens_make, l.lens_model)).or(m.exif.lens_model.clone()),
      "iso": m.exif.iso_speed_ratings.map(|v| v as u32).or(m.exif.iso_speed),
      "exposure": ratio(&m.exif.exposure_time),
      "fnumber": ratio(&m.exif.fnumber),
      "focal": ratio(&m.exif.focal_length),
      "date": m.exif.date_time_original,
    }),
    None => json!({ "w": ow, "h": oh, "one": ONE }),
  };
  let mut info = info.to_string().into_bytes();
  // the pixels start on an even offset, so they can be read as u16 in place
  if info.len() % 2 == 1 {
    info.push(b' ');
  }
  let mut bytes = Vec::with_capacity(8 + info.len() + out.len() * 2);
  bytes.extend_from_slice(b"NVRW");
  bytes.extend_from_slice(&(info.len() as u32).to_le_bytes());
  bytes.extend_from_slice(&info);
  for v in out {
    bytes.extend_from_slice(&v.to_le_bytes());
  }
  Ok(bytes)
}

fn main() {
  let arg = std::env::args().nth(1);
  match arg.as_deref() {
    None => {
      eprintln!("usage: nv-raw <file>");
      std::process::exit(2);
    }
    Some("--version") => println!("nv-raw {} (rawler 0.8)", env!("CARGO_PKG_VERSION")),
    Some(path) => match decode(path) {
      Ok(bytes) => {
        let mut out = std::io::stdout().lock();
        if out.write_all(&bytes).and_then(|_| out.flush()).is_err() {
          std::process::exit(1);
        }
      }
      Err(e) => {
        eprintln!("{e:#}");
        std::process::exit(1);
      }
    },
  }
}
