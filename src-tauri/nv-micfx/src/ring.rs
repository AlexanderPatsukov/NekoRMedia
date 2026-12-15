//! The memory shared by the app and the microphone effect, version 2, and what each side does with it. Nothing here
//! calls Windows, so the effect (nv-micfx/src/lib.rs), the app (src/micfx.rs, which includes this file) and the tests
//! all run the same code.
//!
//! Layout: a header, then three rings:
//! - music: stereo float frames at `rate`, app → effect (the Player's sound, added to the microphone);
//! - mic: mono float frames at `mic_rate`, effect → app (the raw microphone, for the live voice);
//! - voice: mono float frames at `voice_rate`, app → effect (the changed voice, which replaces the microphone).
//!
//! In `MODE_REPLACE` the effect gives the voice ring in place of the microphone; when the app has written no voice
//! for `VOICE_STALE_MS` (it hung, crashed or stopped), the effect gives the plain microphone again, so nobody is left
//! mute. Version 1 had only the music ring (under another name, 64-byte header); its header is the first 48 bytes
//! of this one, so the music works with either.
#![allow(dead_code)] // each side uses its half
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering::*};

pub const MAGIC: u32 = 0x5846_4D4E; // "NMFX"
pub const VERSION: u32 = 2;
/// version 1's name; a new one for version 2 since the size changed (an old effect keeps its old memory)
pub const NAME_V1: &str = "Global\\NekoRMediaMicFx";
pub const NAME: &str = "Global\\NekoRMediaMicFx2";
/// stereo frames in the music ring (about 1.4 s at 48 kHz)
pub const CAP: usize = 65536;
/// mono frames in the mic and voice rings
pub const VCAP: usize = 65536;
pub const HEADER_V1: usize = 64;
pub const HEADER: usize = 128;
pub const MUSIC: usize = HEADER;
pub const MIC: usize = MUSIC + CAP * 2 * 4;
pub const VOICE: usize = MIC + VCAP * 4;
pub const SIZE: usize = VOICE + VCAP * 4;
pub const SIZE_V1: usize = HEADER_V1 + CAP * 2 * 4;

pub const MODE_MIX: u32 = 0;
pub const MODE_REPLACE: u32 = 1;
/// no new voice for this long: the plain microphone again
pub const VOICE_STALE_MS: u64 = 300;
/// no app for this long: no music, no raw microphone sent over
pub const APP_STALE_MS: u64 = 1000;
/// how long the switch between the microphone and the voice fades
const BLEND_S: f64 = 0.02;

#[repr(C)]
pub struct Header {
  // ---- version 1 (same order)
  pub magic: AtomicU32,
  pub version: AtomicU32,
  pub cap: AtomicU32,
  /// the music's sample rate
  pub rate: AtomicU32,
  /// music frames written so far (the next one goes to write % CAP)
  pub write: AtomicU64,
  /// the music's loudness in the microphone (f32 bits)
  pub gain: AtomicU32,
  /// MODE_MIX or MODE_REPLACE (version 1's padding)
  pub mode: AtomicU32,
  /// a tick at the app's last write
  pub app_tick: AtomicU64,
  /// a tick at this effect's last run, so the app can show it is live
  pub apo_tick: AtomicU64,
  // ---- version 2
  pub mic_rate: AtomicU32,
  pub vcap: AtomicU32,
  /// raw microphone frames written so far by the effect
  pub mic_write: AtomicU64,
  pub voice_rate: AtomicU32,
  /// frames the effect stays behind the voice writer (the app writes in blocks; a block plus some room)
  pub voice_lead: AtomicU32,
  pub voice_write: AtomicU64,
  /// a tick at the app's last voice write
  pub voice_tick: AtomicU64,
}

const _: () = assert!(std::mem::size_of::<Header>() <= HEADER);

/// A mapped memory (version 1 or 2). The rings are atomics, so both sides read and write them at once safely.
pub struct View {
  base: *mut u8,
  v2: bool,
}

unsafe impl Send for View {}

impl View {
  /// # Safety
  /// `base` must point at `SIZE` bytes (`SIZE_V1` for a version 1 memory), 8-byte aligned, that outlive the view.
  pub unsafe fn new(base: *mut u8, v2: bool) -> View {
    View { base, v2 }
  }
  pub fn v2(&self) -> bool {
    self.v2
  }
  pub fn header(&self) -> &Header {
    unsafe { &*(self.base as *const Header) }
  }
  fn ring(&self, off: usize, len: usize) -> &[AtomicU32] {
    unsafe { std::slice::from_raw_parts(self.base.add(off) as *const AtomicU32, len) }
  }
  pub fn music(&self) -> &[AtomicU32] {
    self.ring(if self.v2 { MUSIC } else { HEADER_V1 }, CAP * 2)
  }
  /// the mic and voice rings (empty in version 1)
  pub fn mic(&self) -> &[AtomicU32] {
    if self.v2 { self.ring(MIC, VCAP) } else { &[] }
  }
  pub fn voice(&self) -> &[AtomicU32] {
    if self.v2 { self.ring(VOICE, VCAP) } else { &[] }
  }

  /// Fills a new memory's header (the effect makes it; an existing one is left as it is).
  pub fn init(&self) {
    let h = self.header();
    if h.magic.load(Acquire) != MAGIC {
      h.version.store(VERSION, Relaxed);
      h.cap.store(CAP as u32, Relaxed);
      h.vcap.store(VCAP as u32, Relaxed);
      h.gain.store(0.7f32.to_bits(), Relaxed);
      h.mode.store(MODE_MIX, Relaxed);
      h.magic.store(MAGIC, Release);
    }
  }
  /// the memory has the layout this code knows
  pub fn valid(&self) -> bool {
    let h = self.header();
    h.magic.load(Acquire) == MAGIC
      && h.cap.load(Relaxed) as usize == CAP
      && (!self.v2 || (h.version.load(Relaxed) == VERSION && h.vcap.load(Relaxed) as usize == VCAP))
  }

  // ---------------------------------------------------------------- the app's side

  /// The Player's sound: stereo frames, interleaved.
  pub fn push_music(&self, rate: u32, frames: impl ExactSizeIterator<Item = [f32; 2]>, now: u64) {
    let h = self.header();
    let n = frames.len() as u64;
    let at = h.write.load(Relaxed);
    let ring = self.music();
    for (f, [l, r]) in frames.enumerate() {
      let i = ((at + f as u64) % CAP as u64) as usize;
      ring[i * 2].store(l.to_bits(), Relaxed);
      ring[i * 2 + 1].store(r.to_bits(), Relaxed);
    }
    h.rate.store(rate, Relaxed);
    h.write.store(at + n, Release);
    h.app_tick.store(now, Relaxed);
  }

  /// The raw microphone written since `pos` (mono, appended to `out`) and its rate; on the first call, or after
  /// falling a ring behind, it starts at the newest frame and gives nothing.
  pub fn read_mic(&self, pos: &mut Option<u64>, out: &mut Vec<f32>) -> u32 {
    if !self.v2 {
      return 0;
    }
    let h = self.header();
    let w = h.mic_write.load(Acquire);
    let rate = h.mic_rate.load(Relaxed);
    match *pos {
      Some(p) if p <= w && w - p < VCAP as u64 / 2 => {
        let ring = self.mic();
        out.extend((p..w).map(|i| f32::from_bits(ring[(i % VCAP as u64) as usize].load(Relaxed))));
      }
      _ => {}
    }
    *pos = Some(w);
    rate
  }

  /// The changed voice (mono at `rate`); `lead` is how many frames the effect should stay behind the writer.
  pub fn push_voice(&self, rate: u32, data: &[f32], lead: u32, now: u64) {
    if !self.v2 {
      return;
    }
    let h = self.header();
    let at = h.voice_write.load(Relaxed);
    let ring = self.voice();
    for (f, v) in data.iter().enumerate() {
      ring[((at + f as u64) % VCAP as u64) as usize].store(v.to_bits(), Relaxed);
    }
    h.voice_rate.store(rate, Relaxed);
    h.voice_lead.store(lead.min(VCAP as u32 / 2), Relaxed);
    h.voice_write.store(at + data.len() as u64, Release);
    h.voice_tick.store(now, Relaxed);
    h.app_tick.store(now, Relaxed);
  }

  /// Says the app is still there (music or not), so the effect keeps sending the raw microphone over.
  pub fn alive(&self, now: u64) {
    self.header().app_tick.store(now, Relaxed);
  }

  pub fn set_mode(&self, mode: u32) {
    if self.v2 {
      self.header().mode.store(mode, Relaxed);
    }
  }
}

/// The effect's state between buffers.
#[derive(Default)]
pub struct Fx {
  /// the next music frame to read (fractional, for the resampling); None until the first read
  music_pos: Option<f64>,
  voice_pos: Option<f64>,
  /// 0 = the microphone, 1 = the voice
  blend: f32,
}

impl Fx {
  /// One buffer of the microphone (`buf`, interleaved, `ch` channels at `rate`) as the effect gives it on: the raw
  /// sound goes to the app, is replaced by the app's voice when there is a fresh one, and the music is added. True
  /// when the buffer was changed.
  pub fn process(&mut self, m: &View, buf: &mut [f32], ch: usize, rate: f64, now: u64) -> bool {
    let ch = ch.max(1);
    let frames = buf.len() / ch;
    let h = m.header();
    h.apo_tick.store(now, Relaxed);
    let app = now.saturating_sub(h.app_tick.load(Relaxed)) <= APP_STALE_MS;
    let replace = m.v2() && app && h.mode.load(Relaxed) == MODE_REPLACE;
    let mut changed = false;
    if replace {
      self.send_mic(m, buf, ch, rate);
      changed |= self.voice(m, buf, ch, rate, now);
    } else {
      self.voice_pos = None;
      changed |= self.fade_out(buf, ch, rate);
    }
    if app {
      changed |= self.music(m, buf, frames, ch, rate);
    } else {
      self.music_pos = None;
    }
    changed
  }

  fn send_mic(&self, m: &View, buf: &[f32], ch: usize, rate: f64) {
    let h = m.header();
    let at = h.mic_write.load(Relaxed);
    let ring = m.mic();
    for (f, fr) in buf.chunks_exact(ch).enumerate() {
      let v = fr.iter().sum::<f32>() / ch as f32;
      ring[((at + f as u64) % VCAP as u64) as usize].store(v.to_bits(), Relaxed);
    }
    h.mic_rate.store(rate as u32, Relaxed);
    h.mic_write.store(at + (buf.len() / ch) as u64, Release);
  }

  /// the voice in place of the microphone; the plain microphone again when the voice is stale
  fn voice(&mut self, m: &View, buf: &mut [f32], ch: usize, rate: f64, now: u64) -> bool {
    let h = m.header();
    let vrate = h.voice_rate.load(Relaxed) as f64;
    let fresh = now.saturating_sub(h.voice_tick.load(Relaxed)) <= VOICE_STALE_MS && vrate >= 8000.0;
    if !fresh {
      self.voice_pos = None;
      return self.fade_out(buf, ch, rate);
    }
    let w = h.voice_write.load(Acquire) as f64;
    let lead = (h.voice_lead.load(Relaxed) as f64).max(vrate * 0.02);
    // behind the writer by `lead`; caught up again when far behind (the app stalled and wrote a burst)
    let mut pos = match self.voice_pos {
      Some(p) if p <= w && w - p < lead * 2.0 + vrate * 0.1 => p,
      _ => (w - lead).max(0.0),
    };
    let step = vrate / rate;
    let ring = m.voice();
    let fade = (1.0 / (BLEND_S * rate)) as f32;
    for fr in buf.chunks_exact_mut(ch) {
      // ran dry (a late block): silence, never the real voice, while the voice is on
      let v = if pos + 1.0 < w && w - pos < VCAP as f64 - 1.0 {
        let i0 = pos.floor();
        let t = (pos - i0) as f32;
        let a = (i0 as u64 % VCAP as u64) as usize;
        let b = (a + 1) % VCAP;
        let (x, y) = (f32::from_bits(ring[a].load(Relaxed)), f32::from_bits(ring[b].load(Relaxed)));
        pos += step;
        x + (y - x) * t
      } else {
        0.0
      };
      self.blend = (self.blend + fade).min(1.0);
      for s in fr.iter_mut() {
        *s = (*s * (1.0 - self.blend) + v * self.blend).clamp(-1.0, 1.0);
      }
    }
    self.voice_pos = Some(pos);
    true
  }

  /// back to the microphone over BLEND_S (the last voice sample faded), so the switch does not click
  fn fade_out(&mut self, buf: &mut [f32], ch: usize, rate: f64) -> bool {
    if self.blend <= 0.0 {
      return false;
    }
    let fade = (1.0 / (BLEND_S * rate)) as f32;
    for fr in buf.chunks_exact_mut(ch) {
      self.blend = (self.blend - fade).max(0.0);
      for s in fr.iter_mut() {
        *s *= 1.0 - self.blend;
      }
    }
    true
  }

  /// adds the music, read at the microphone's rate a little behind the writer
  fn music(&mut self, m: &View, buf: &mut [f32], frames: usize, ch: usize, rate: f64) -> bool {
    let h = m.header();
    let mrate = h.rate.load(Relaxed) as f64;
    if mrate < 8000.0 {
      self.music_pos = None;
      return false;
    }
    let w = h.write.load(Acquire) as f64;
    let cap = CAP as f64;
    // a little behind the writer, so the app's uneven chunks never run dry; caught up again when far behind
    let lat = mrate * 0.08;
    let mut pos = match self.music_pos {
      Some(p) if p <= w && w - p < lat * 3.0 => p,
      _ => (w - lat).max(0.0),
    };
    let step = mrate / rate;
    let gain = f32::from_bits(h.gain.load(Relaxed));
    let data = m.music();
    let at = |i: usize| f32::from_bits(data[i].load(Relaxed));
    let mut added = false;
    for f in 0..frames {
      if pos + 1.0 >= w || w - pos >= cap - 1.0 {
        break;
      }
      let i0 = pos.floor();
      let t = (pos - i0) as f32;
      let a = (i0 as u64 % CAP as u64) as usize;
      let b = (a + 1) % CAP;
      let l = (at(a * 2) + (at(b * 2) - at(a * 2)) * t) * gain;
      let r = (at(a * 2 + 1) + (at(b * 2 + 1) - at(a * 2 + 1)) * t) * gain;
      let o = f * ch;
      if ch == 1 {
        buf[o] = (buf[o] + (l + r) * 0.5).clamp(-1.0, 1.0);
      } else {
        buf[o] = (buf[o] + l).clamp(-1.0, 1.0);
        buf[o + 1] = (buf[o + 1] + r).clamp(-1.0, 1.0);
      }
      pos += step;
      added = true;
    }
    self.music_pos = Some(pos);
    added
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  /// a zeroed, aligned stand-in for the mapped memory
  fn memory() -> (Vec<u64>, View) {
    let mut mem = vec![0u64; SIZE / 8];
    let v = unsafe { View::new(mem.as_mut_ptr() as *mut u8, true) };
    v.init();
    (mem, v)
  }

  const RATE: f64 = 48000.0;
  /// one 10 ms buffer of a stereo microphone saying `x`
  fn mic(x: f32) -> Vec<f32> {
    vec![x; 480 * 2]
  }

  #[test]
  fn layout_and_header() {
    let (_m, v) = memory();
    assert!(v.valid());
    assert_eq!(v.header().mode.load(Relaxed), MODE_MIX);
    assert_eq!(std::mem::offset_of!(Header, apo_tick), 40, "version 1's fields keep their places");
    assert_eq!(SIZE, 128 + 65536 * 8 + 65536 * 8);
  }

  #[test]
  fn mix_mode_leaves_the_microphone_and_sends_nothing() {
    let (_m, v) = memory();
    let mut fx = Fx::default();
    v.alive(1000);
    let mut b = mic(0.3);
    assert!(!fx.process(&v, &mut b, 2, RATE, 1000));
    assert!(b.iter().all(|&s| s == 0.3));
    assert_eq!(v.header().mic_write.load(Relaxed), 0);
  }

  #[test]
  fn replace_mode_gives_the_voice_and_sends_the_microphone() {
    let (_m, v) = memory();
    let mut fx = Fx::default();
    v.set_mode(MODE_REPLACE);
    v.alive(1000);
    let mut b = mic(0.3);
    fx.process(&v, &mut b, 2, RATE, 1000);
    // no voice yet: still the microphone, and the raw sound went over
    assert!(b.iter().all(|&s| s == 0.3));
    let mut pos = None;
    let mut got = Vec::new();
    v.read_mic(&mut pos, &mut got);
    assert!(got.is_empty(), "the first read starts at the newest frame");
    let mut b = mic(0.3);
    fx.process(&v, &mut b, 2, RATE, 1010);
    assert_eq!(v.read_mic(&mut pos, &mut got), 48000);
    assert_eq!(got.len(), 480);
    assert!(got.iter().all(|&s| (s - 0.3).abs() < 1e-6));

    // a block of voice: after the 20 ms fade, the buffer is the voice, not the microphone
    v.push_voice(48000, &vec![-0.5; 9600], 4800, 1020);
    let mut out = Vec::new();
    for i in 0..5 {
      let mut b = mic(0.3);
      fx.process(&v, &mut b, 2, RATE, 1020 + i * 10);
      out = b;
    }
    assert!(out.iter().all(|&s| (s + 0.5).abs() < 1e-5), "{:?}", &out[..4]);
  }

  #[test]
  fn falls_back_to_the_microphone_when_the_app_goes_quiet() {
    let (_m, v) = memory();
    let mut fx = Fx::default();
    v.set_mode(MODE_REPLACE);
    v.push_voice(48000, &vec![-0.5; 48000], 4800, 1000);
    for i in 0..5 {
      fx.process(&v, &mut mic(0.3), 2, RATE, 1000 + i * 10);
    }
    // the app hung: no voice for more than 300 ms (it still says it is there)
    v.alive(1300);
    let mut out = Vec::new();
    for i in 0..5 {
      let mut b = mic(0.3);
      fx.process(&v, &mut b, 2, RATE, 1310 + i * 10);
      out = b;
    }
    assert!(out.iter().all(|&s| (s - 0.3).abs() < 1e-6), "the plain microphone again: {:?}", &out[..4]);
    // the app gone altogether: the microphone, nothing sent over
    let w = v.header().mic_write.load(Relaxed);
    let mut b = mic(0.3);
    fx.process(&v, &mut b, 2, RATE, 5000);
    assert!(b.iter().all(|&s| s == 0.3));
    assert_eq!(v.header().mic_write.load(Relaxed), w);
  }

  #[test]
  fn a_late_block_is_silence_not_the_real_voice() {
    let (_m, v) = memory();
    let mut fx = Fx::default();
    v.set_mode(MODE_REPLACE);
    v.push_voice(48000, &vec![-0.5; 960], 480, 1000);
    let mut b = vec![0.3f32; 4800 * 2];
    fx.process(&v, &mut b, 2, RATE, 1000);
    // the voice ran out after a few ms; past that, nothing of the 0.3 microphone comes through
    assert!(b[b.len() - 2..].iter().all(|&s| s.abs() < 1e-6));
  }

  #[test]
  fn music_is_added_in_both_modes() {
    for mode in [MODE_MIX, MODE_REPLACE] {
      let (_m, v) = memory();
      let mut fx = Fx::default();
      v.set_mode(mode);
      v.header().gain.store(1.0f32.to_bits(), Relaxed);
      v.push_music(48000, std::iter::repeat_n([0.1f32, 0.1], 9600), 1000);
      if mode == MODE_REPLACE {
        v.push_voice(48000, &vec![0.2; 9600], 4800, 1000);
      }
      let mut out = Vec::new();
      for i in 0..5 {
        let mut b = mic(0.0);
        fx.process(&v, &mut b, 2, RATE, 1000 + i * 10);
        out = b;
      }
      let want = if mode == MODE_REPLACE { 0.3 } else { 0.1 };
      assert!(out.iter().all(|&s| (s - want).abs() < 1e-5), "mode {mode}: {:?}", &out[..4]);
    }
  }

  #[test]
  fn a_version_1_memory_takes_music_only() {
    let mut mem = vec![0u64; SIZE_V1 / 8];
    let v = unsafe { View::new(mem.as_mut_ptr() as *mut u8, false) };
    let h = v.header();
    h.cap.store(CAP as u32, Relaxed);
    h.version.store(1, Relaxed);
    h.magic.store(MAGIC, Release);
    assert!(v.valid());
    v.push_music(48000, std::iter::repeat_n([0.25f32, -0.25], 10), 7);
    assert_eq!(f32::from_bits(mem[HEADER_V1 / 8] as u32), 0.25);
    v.push_voice(48000, &[1.0; 10], 5, 7);
    v.set_mode(MODE_REPLACE);
    assert_eq!(v.header().mode.load(Relaxed), MODE_MIX);
    let mut pos = None;
    assert_eq!(v.read_mic(&mut pos, &mut Vec::new()), 0);
  }
}
