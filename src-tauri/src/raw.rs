// Camera raw files, decoded by the separate program nv-raw (src-tauri/nv-raw), which holds rawler (LGPL-2.1):
// the app runs it the way it runs ffmpeg and reads the picture from its output, so rawler is not linked in.
// nv-raw is looked for next to the app (installed and `cargo build` layouts), then in NEKOVIDEO_RAW_DIR.
use crate::ffmpeg;
use std::path::PathBuf;
use std::sync::OnceLock;

static NV_RAW: OnceLock<Option<PathBuf>> = OnceLock::new();

fn nv_raw() -> Option<PathBuf> {
  NV_RAW
    .get_or_init(|| {
      let file = if cfg!(windows) { "nv-raw.exe" } else { "nv-raw" };
      let mut dirs: Vec<PathBuf> = Vec::new();
      if let Some(d) = std::env::current_exe().ok().and_then(|p| p.parent().map(|p| p.to_path_buf())) {
        dirs.push(d);
      }
      if let Ok(d) = std::env::var("NEKOVIDEO_RAW_DIR") {
        dirs.push(d.into());
      }
      // a debug app next to a release helper, or the other way round (src-tauri/target/{debug,release})
      if cfg!(debug_assertions) {
        let t = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target");
        dirs.extend([t.join("debug"), t.join("release")]);
      }
      dirs.into_iter().map(|d| d.join(file)).find(|p| p.is_file())
    })
    .clone()
}

/// "NVRW", a little-endian u32 with the JSON's length, the JSON (size, camera, exposure), then the pixels: u16 RGB, row after row.
pub fn decode(path: &str) -> anyhow::Result<Vec<u8>> {
  let bin = nv_raw().ok_or_else(|| anyhow::anyhow!("nv-raw.exe (the camera raw decoder) is missing next to the app"))?;
  let out = ffmpeg::command(&bin).arg(path).output()?;
  if !out.status.success() || !out.stdout.starts_with(b"NVRW") {
    let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
    anyhow::bail!("{}", if msg.is_empty() { format!("nv-raw failed ({})", out.status) } else { msg });
  }
  Ok(out.stdout)
}
