//! NekoRMedia's music-to-microphone effect (nv_micfx.dll).
//!
//! Windows runs it as an endpoint effect (EFX) on a microphone the user picked in the Player, inside the audio
//! engine (audiodg.exe), so every program that listens to that microphone (Discord, games, OBS…) hears the voice
//! with the Player's music mixed in, like a soundboard. The app installs it, with the user's administrator yes, from
//! `micfx.rs`; the music comes from the app through shared memory ("Global\NekoRMediaMicFx", made here, since only a
//! service may make a Global name): a ring of stereo float frames at the app's rate, which this side reads at the
//! microphone's rate (linear resampling) a little behind the writer. No app, or an app quiet for a second, leaves the
//! microphone exactly as it was.
#![cfg(windows)]
#![allow(non_snake_case)]

mod shm;

use std::cell::UnsafeCell;
use std::ffi::c_void;
use windows::core::{implement, IUnknown, Interface, Ref, BOOL, GUID, HRESULT};
use windows::Win32::Foundation::{CLASS_E_CLASSNOTAVAILABLE, CLASS_E_NOAGGREGATION, E_INVALIDARG, E_OUTOFMEMORY, E_POINTER, S_FALSE};
use windows::Win32::Media::Audio::Apo::*;
use windows::Win32::Media::Multimedia::KSDATAFORMAT_SUBTYPE_IEEE_FLOAT;
use windows::Win32::System::Com::{CoTaskMemAlloc, IClassFactory, IClassFactory_Impl};

/// {864595ED-3EED-4F72-951F-7C18A96F7A4B}; the app registers the same one (micfx.rs)
pub const CLSID_MICFX: GUID = GUID::from_u128(0x864595ed_3eed_4f72_951f_7c18a96f7a4b);

/// what the engine gave at LockForProcess, and where the reading stands
struct State {
  channels: usize,
  rate: f64,
  shm: Option<shm::Shm>,
  /// when making the memory last failed (tried again a second later)
  shm_tried: u64,
  /// the next source frame to read (fractional, for the resampling); None until the first read
  pos: Option<f64>,
}

#[implement(IAudioProcessingObject, IAudioProcessingObjectRT, IAudioProcessingObjectConfiguration, IAudioSystemEffects)]
struct MicFx {
  // the engine calls Lock/Unlock and Process on one object one at a time, never at once
  st: UnsafeCell<State>,
}

impl MicFx {
  fn new() -> Self {
    MicFx { st: UnsafeCell::new(State { channels: 0, rate: 48000.0, shm: None, shm_tried: 0, pos: None }) }
  }
  #[allow(clippy::mut_from_ref)]
  fn st(&self) -> &mut State {
    unsafe { &mut *self.st.get() }
  }
}

/// 32-bit float, any rate and channel count (what the engine hands effects)
fn float_format(t: &IAudioMediaType) -> Option<(usize, f64)> {
  let mut f = UNCOMPRESSEDAUDIOFORMAT::default();
  unsafe { t.GetUncompressedAudioFormat(&mut f) }.ok()?;
  (f.guidFormatType == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT && f.dwBytesPerSampleContainer == 4 && f.dwSamplesPerFrame > 0)
    .then_some((f.dwSamplesPerFrame as usize, f.fFramesPerSecond as f64))
}

fn supported(requested: Ref<IAudioMediaType>) -> windows::core::Result<IAudioMediaType> {
  let t = requested.ok().map_err(|_| windows::core::Error::from(E_POINTER))?;
  if float_format(t).is_some() {
    Ok(t.clone())
  } else {
    Err(APOERR_FORMAT_NOT_SUPPORTED.into())
  }
}

impl IAudioProcessingObject_Impl for MicFx_Impl {
  fn Reset(&self) -> windows::core::Result<()> {
    self.st().pos = None;
    Ok(())
  }
  fn GetLatency(&self) -> windows::core::Result<i64> {
    Ok(0)
  }
  fn GetRegistrationProperties(&self) -> windows::core::Result<*mut APO_REG_PROPERTIES> {
    let p = unsafe { CoTaskMemAlloc(std::mem::size_of::<APO_REG_PROPERTIES>()) } as *mut APO_REG_PROPERTIES;
    if p.is_null() {
      return Err(E_OUTOFMEMORY.into());
    }
    unsafe { p.write(reg_properties()) };
    Ok(p)
  }
  fn Initialize(&self, _cbdatasize: u32, _pbydata: *const u8) -> windows::core::Result<()> {
    Ok(())
  }
  fn IsInputFormatSupported(&self, _opposite: Ref<IAudioMediaType>, requested: Ref<IAudioMediaType>) -> windows::core::Result<IAudioMediaType> {
    supported(requested)
  }
  fn IsOutputFormatSupported(&self, _opposite: Ref<IAudioMediaType>, requested: Ref<IAudioMediaType>) -> windows::core::Result<IAudioMediaType> {
    supported(requested)
  }
  fn GetInputChannelCount(&self) -> windows::core::Result<u32> {
    Ok(self.st().channels as u32)
  }
}

impl IAudioProcessingObjectConfiguration_Impl for MicFx_Impl {
  fn LockForProcess(&self, nin: u32, inputs: *const *const APO_CONNECTION_DESCRIPTOR, nout: u32, _outputs: *const *const APO_CONNECTION_DESCRIPTOR) -> windows::core::Result<()> {
    if nin != 1 || nout != 1 || inputs.is_null() {
      return Err(APOERR_NUM_CONNECTIONS_INVALID.into());
    }
    let d = unsafe { &**inputs };
    let fmt = d.pFormat.as_ref().and_then(float_format).ok_or(windows::core::Error::from(APOERR_INVALID_CONNECTION_FORMAT))?;
    let st = self.st();
    (st.channels, st.rate) = fmt;
    st.pos = None;
    st.shm = shm::Shm::open_or_create();
    st.shm_tried = shm::tick();
    Ok(())
  }
  fn UnlockForProcess(&self) -> windows::core::Result<()> {
    let st = self.st();
    st.shm = None;
    st.pos = None;
    Ok(())
  }
}

impl IAudioProcessingObjectRT_Impl for MicFx_Impl {
  fn APOProcess(&self, nin: u32, inputs: *const *const APO_CONNECTION_PROPERTY, nout: u32, outputs: *mut *mut APO_CONNECTION_PROPERTY) {
    if nin < 1 || nout < 1 || inputs.is_null() || outputs.is_null() {
      return;
    }
    let (inp, out) = unsafe { (&**inputs, &mut **outputs) };
    let st = self.st();
    let frames = inp.u32ValidFrameCount as usize;
    let ch = st.channels.max(1);
    let n = frames * ch;
    let src = inp.pBuffer as *const f32;
    let dst = out.pBuffer as *mut f32;
    let silent = inp.u32BufferFlags == BUFFER_SILENT;
    unsafe {
      if silent {
        std::ptr::write_bytes(dst, 0, n);
      } else if !std::ptr::eq(src, dst) {
        std::ptr::copy_nonoverlapping(src, dst, n);
      }
    }
    let added = mix(st, unsafe { std::slice::from_raw_parts_mut(dst, n) }, frames);
    out.u32ValidFrameCount = inp.u32ValidFrameCount;
    out.u32BufferFlags = if silent && !added { BUFFER_SILENT } else { BUFFER_VALID };
  }
  fn CalcInputFrames(&self, n: u32) -> u32 {
    n
  }
  fn CalcOutputFrames(&self, n: u32) -> u32 {
    n
  }
}

impl IAudioSystemEffects_Impl for MicFx_Impl {}

/// Adds the app's music into `buf` (interleaved, st.channels); true when something was added.
fn mix(st: &mut State, buf: &mut [f32], frames: usize) -> bool {
  if st.shm.is_none() && shm::tick().saturating_sub(st.shm_tried) > 1000 {
    st.shm = shm::Shm::open_or_create();
    st.shm_tried = shm::tick();
  }
  let Some(m) = st.shm.as_ref() else { return false };
  let h = m.header();
  let now = shm::tick();
  h.apo_tick.store(now, std::sync::atomic::Ordering::Relaxed);
  let app = h.app_tick.load(std::sync::atomic::Ordering::Relaxed);
  let rate = h.rate.load(std::sync::atomic::Ordering::Relaxed) as f64;
  if now.saturating_sub(app) > 1000 || rate < 8000.0 {
    st.pos = None;
    return false;
  }
  let w = h.write.load(std::sync::atomic::Ordering::Acquire) as f64;
  let cap = shm::CAP as f64;
  // a little behind the writer, so the app's uneven chunks never run dry; caught up again when far behind
  let lat = rate * 0.08;
  let mut pos = match st.pos {
    Some(p) if p <= w && w - p < lat * 3.0 => p,
    _ => (w - lat).max(0.0),
  };
  let step = rate / st.rate;
  let gain = f32::from_bits(h.gain.load(std::sync::atomic::Ordering::Relaxed));
  let ch = st.channels.max(1);
  let data = m.data();
  let mut added = false;
  for f in 0..frames {
    if pos + 1.0 >= w || w - pos >= cap - 1.0 {
      break;
    }
    let i0 = pos.floor();
    let t = (pos - i0) as f32;
    let a = (i0 as u64 % shm::CAP as u64) as usize;
    let b = (a + 1) % shm::CAP;
    let l = (data[a * 2] + (data[b * 2] - data[a * 2]) * t) * gain;
    let r = (data[a * 2 + 1] + (data[b * 2 + 1] - data[a * 2 + 1]) * t) * gain;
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
  st.pos = Some(pos);
  added
}

fn reg_properties() -> APO_REG_PROPERTIES {
  let mut p = APO_REG_PROPERTIES {
    clsid: CLSID_MICFX,
    Flags: APO_FLAG(APO_FLAG_DEFAULT.0 | APO_FLAG_INPLACE.0),
    u32MajorVersion: 1,
    u32MinorVersion: 0,
    u32MinInputConnections: 1,
    u32MaxInputConnections: 1,
    u32MinOutputConnections: 1,
    u32MaxOutputConnections: 1,
    u32MaxInstances: u32::MAX,
    u32NumAPOInterfaces: 1,
    iidAPOInterfaceList: [IAudioProcessingObject::IID],
    ..Default::default()
  };
  let put = |dst: &mut [u16; 256], s: &str| {
    for (d, c) in dst.iter_mut().zip(s.encode_utf16().take(255)) {
      *d = c;
    }
  };
  put(&mut p.szFriendlyName, "NekoRMedia music to microphone");
  put(&mut p.szCopyrightInfo, "NekoRMedia");
  p
}

#[implement(IClassFactory)]
struct Factory;

impl IClassFactory_Impl for Factory_Impl {
  fn CreateInstance(&self, outer: Ref<IUnknown>, riid: *const GUID, ppv: *mut *mut c_void) -> windows::core::Result<()> {
    if ppv.is_null() || riid.is_null() {
      return Err(E_POINTER.into());
    }
    unsafe { *ppv = std::ptr::null_mut() };
    if outer.is_some() {
      return Err(CLASS_E_NOAGGREGATION.into());
    }
    let fx: IUnknown = MicFx::new().into();
    unsafe { fx.query(riid, ppv) }.ok()
  }
  fn LockServer(&self, _lock: BOOL) -> windows::core::Result<()> {
    Ok(())
  }
}

#[unsafe(no_mangle)]
extern "system" fn DllGetClassObject(clsid: *const GUID, riid: *const GUID, ppv: *mut *mut c_void) -> HRESULT {
  if clsid.is_null() || riid.is_null() || ppv.is_null() {
    return E_INVALIDARG;
  }
  unsafe { *ppv = std::ptr::null_mut() };
  if unsafe { *clsid } != CLSID_MICFX {
    return CLASS_E_CLASSNOTAVAILABLE;
  }
  let f: IClassFactory = Factory.into();
  unsafe { f.query(riid, ppv) }
}

/// stays loaded while the engine runs (a reload mid-stream gains nothing)
#[unsafe(no_mangle)]
extern "system" fn DllCanUnloadNow() -> HRESULT {
  S_FALSE
}
