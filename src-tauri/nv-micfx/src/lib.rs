//! NekoRMedia's music-to-microphone effect (nv_micfx.dll).
//!
//! Windows runs it as an endpoint effect (EFX) on a microphone the user picked in the Player, inside the audio
//! engine (audiodg.exe), so every program that listens to that microphone (Discord, games, OBS…) hears the voice
//! with the Player's music mixed in, like a soundboard. The app installs it, with the user's administrator yes, from
//! `micfx.rs`; the music comes from the app through shared memory ("Global\NekoRMediaMicFx", made here, since only a
//! service may make a Global name): a ring of stereo float frames at the app's rate, which this side reads at the
//! microphone's rate (linear resampling) a little behind the writer. No app, or an app quiet for a second, leaves the
//! microphone exactly as it was.
//!
//! The object is written by hand (its own vtables) because the audio engine makes every effect as a part of its own
//! object (COM aggregation: CreateInstance with an outer IUnknown), which windows-rs' `#[implement]` cannot do. An
//! effect that refuses that is dropped by the engine without a word.
#![cfg(windows)]
#![allow(non_snake_case)]

mod shm;

use std::cell::UnsafeCell;
use std::ffi::c_void;
use std::mem::offset_of;
use std::sync::atomic::{AtomicU32, Ordering};
use windows::core::{implement, IUnknown, IUnknown_Vtbl, Interface, Ref, BOOL, GUID, HRESULT};
use windows::Win32::Foundation::{CLASS_E_CLASSNOTAVAILABLE, CLASS_E_NOAGGREGATION, E_INVALIDARG, E_NOINTERFACE, E_OUTOFMEMORY, E_POINTER, S_FALSE, S_OK};
use windows::Win32::Media::Audio::Apo::*;
use windows::Win32::Media::Multimedia::KSDATAFORMAT_SUBTYPE_IEEE_FLOAT;
use windows::Win32::System::Com::{CoTaskMemAlloc, IClassFactory, IClassFactory_Impl};

/// {864595ED-3EED-4F72-951F-7C18A96F7A4B}; the app registers the same one (micfx.rs)
pub const CLSID_MICFX: GUID = GUID::from_u128(0x864595ed_3eed_4f72_951f_7c18a96f7a4b);

/// A few lines about the effect's life into the audio engine's temp folder (LocalService's,
/// C:\Windows\ServiceProfiles\LocalService\AppData\Local\Temp): never per buffer, kept small.
pub(crate) fn log(msg: &str) {
  use std::io::Write;
  let p = std::env::temp_dir().join("nekormedia-micfx.log");
  if std::fs::metadata(&p).map(|m| m.len() > 65536).unwrap_or(false) {
    let _ = std::fs::remove_file(&p);
  }
  if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&p) {
    let _ = writeln!(f, "{} pid{} {msg}", shm::tick(), std::process::id());
  }
}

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

// ---------------------------------------------------------------- the COM object

/// One effect. Each interface is a vtable pointer at its own offset; a method finds the object back from it. The
/// non-delegating IUnknown (`nd`) owns the count; the others pass QueryInterface/AddRef/Release to `outer`: the
/// engine's object when aggregated, else `nd` itself.
#[repr(C)]
struct Fx {
  nd: *const IUnknown_Vtbl,
  apo: *const IAudioProcessingObject_Vtbl,
  rt: *const IAudioProcessingObjectRT_Vtbl,
  cfg: *const IAudioProcessingObjectConfiguration_Vtbl,
  sys: *const IAudioSystemEffects_Vtbl,
  refs: AtomicU32,
  outer: *mut c_void,
  // the engine calls Lock/Unlock and Process on one object one at a time, never at once
  st: UnsafeCell<State>,
}

impl Fx {
  #[allow(clippy::mut_from_ref)]
  fn st(&self) -> &mut State {
    unsafe { &mut *self.st.get() }
  }
}

/// the object an interface pointer (`this`, the field at `off`) belongs to
unsafe fn fx<'a>(this: *mut c_void, off: usize) -> &'a Fx {
  unsafe { &*((this as *mut u8).sub(off) as *const Fx) }
}

/// the IUnknown methods of the interface at `p`
unsafe fn unk(p: *mut c_void) -> &'static IUnknown_Vtbl {
  unsafe { &**(p as *const *const IUnknown_Vtbl) }
}

unsafe extern "system" fn nd_query(this: *mut c_void, iid: *const GUID, ppv: *mut *mut c_void) -> HRESULT {
  if ppv.is_null() || iid.is_null() {
    return E_POINTER;
  }
  let o = unsafe { fx(this, offset_of!(Fx, nd)) };
  let iid = unsafe { *iid };
  let off = if iid == IUnknown::IID {
    offset_of!(Fx, nd)
  } else if iid == IAudioProcessingObject::IID {
    offset_of!(Fx, apo)
  } else if iid == IAudioProcessingObjectRT::IID {
    offset_of!(Fx, rt)
  } else if iid == IAudioProcessingObjectConfiguration::IID {
    offset_of!(Fx, cfg)
  } else if iid == IAudioSystemEffects::IID {
    offset_of!(Fx, sys)
  } else {
    unsafe { *ppv = std::ptr::null_mut() };
    return E_NOINTERFACE;
  };
  let p = unsafe { (o as *const Fx as *mut u8).add(off) } as *mut c_void;
  unsafe {
    *ppv = p;
    // through the interface handed out: the outer's count for the delegating ones, as COM wants
    (unk(p).AddRef)(p);
  }
  S_OK
}

unsafe extern "system" fn nd_addref(this: *mut c_void) -> u32 {
  unsafe { fx(this, offset_of!(Fx, nd)) }.refs.fetch_add(1, Ordering::Relaxed) + 1
}

unsafe extern "system" fn nd_release(this: *mut c_void) -> u32 {
  let o = unsafe { fx(this, offset_of!(Fx, nd)) };
  let n = o.refs.fetch_sub(1, Ordering::AcqRel) - 1;
  if n == 0 {
    drop(unsafe { Box::from_raw(o as *const Fx as *mut Fx) });
  }
  n
}

/// QueryInterface/AddRef/Release for an interface at the field `$f`, passed to the outer
macro_rules! delegating {
  ($f:ident) => {
    IUnknown_Vtbl {
      QueryInterface: {
        unsafe extern "system" fn q(this: *mut c_void, iid: *const GUID, ppv: *mut *mut c_void) -> HRESULT {
          let outer = unsafe { fx(this, offset_of!(Fx, $f)) }.outer;
          unsafe { (unk(outer).QueryInterface)(outer, iid, ppv) }
        }
        q
      },
      AddRef: {
        unsafe extern "system" fn a(this: *mut c_void) -> u32 {
          let outer = unsafe { fx(this, offset_of!(Fx, $f)) }.outer;
          unsafe { (unk(outer).AddRef)(outer) }
        }
        a
      },
      Release: {
        unsafe extern "system" fn r(this: *mut c_void) -> u32 {
          let outer = unsafe { fx(this, offset_of!(Fx, $f)) }.outer;
          unsafe { (unk(outer).Release)(outer) }
        }
        r
      },
    }
  };
}

static ND_VTBL: IUnknown_Vtbl = IUnknown_Vtbl { QueryInterface: nd_query, AddRef: nd_addref, Release: nd_release };

static APO_VTBL: IAudioProcessingObject_Vtbl = IAudioProcessingObject_Vtbl {
  base__: delegating!(apo),
  Reset: apo_reset,
  GetLatency: apo_latency,
  GetRegistrationProperties: apo_registration,
  Initialize: apo_initialize,
  IsInputFormatSupported: apo_format,
  IsOutputFormatSupported: apo_format,
  GetInputChannelCount: apo_channels,
};

static RT_VTBL: IAudioProcessingObjectRT_Vtbl = IAudioProcessingObjectRT_Vtbl {
  base__: delegating!(rt),
  APOProcess: rt_process,
  CalcInputFrames: rt_frames,
  CalcOutputFrames: rt_frames,
};

static CFG_VTBL: IAudioProcessingObjectConfiguration_Vtbl = IAudioProcessingObjectConfiguration_Vtbl {
  base__: delegating!(cfg),
  LockForProcess: cfg_lock,
  UnlockForProcess: cfg_unlock,
};

static SYS_VTBL: IAudioSystemEffects_Vtbl = IAudioSystemEffects_Vtbl { base__: delegating!(sys) };

// ---------------------------------------------------------------- IAudioProcessingObject

unsafe extern "system" fn apo_reset(this: *mut c_void) -> HRESULT {
  unsafe { fx(this, offset_of!(Fx, apo)) }.st().pos = None;
  S_OK
}

unsafe extern "system" fn apo_latency(_this: *mut c_void, out: *mut i64) -> HRESULT {
  if out.is_null() {
    return E_POINTER;
  }
  unsafe { *out = 0 };
  S_OK
}

unsafe extern "system" fn apo_registration(_this: *mut c_void, out: *mut *mut APO_REG_PROPERTIES) -> HRESULT {
  if out.is_null() {
    return E_POINTER;
  }
  let p = unsafe { CoTaskMemAlloc(std::mem::size_of::<APO_REG_PROPERTIES>()) } as *mut APO_REG_PROPERTIES;
  if p.is_null() {
    return E_OUTOFMEMORY;
  }
  unsafe {
    p.write(reg_properties());
    *out = p;
  }
  S_OK
}

unsafe extern "system" fn apo_initialize(_this: *mut c_void, _size: u32, _data: *const u8) -> HRESULT {
  S_OK
}

/// 32-bit float, any rate and channel count (what the engine hands effects): the same type back
unsafe extern "system" fn apo_format(_this: *mut c_void, _opposite: *mut c_void, requested: *mut c_void, out: *mut *mut c_void) -> HRESULT {
  if out.is_null() {
    return E_POINTER;
  }
  unsafe { *out = std::ptr::null_mut() };
  let Some(t) = (unsafe { IAudioMediaType::from_raw_borrowed(&requested) }) else { return E_POINTER };
  if float_format(t).is_none() {
    return APOERR_FORMAT_NOT_SUPPORTED;
  }
  unsafe { *out = t.clone().into_raw() };
  S_OK
}

unsafe extern "system" fn apo_channels(this: *mut c_void, out: *mut u32) -> HRESULT {
  if out.is_null() {
    return E_POINTER;
  }
  unsafe { *out = fx(this, offset_of!(Fx, apo)).st().channels as u32 };
  S_OK
}

/// (channels, rate) of a 32-bit float type
fn float_format(t: &IAudioMediaType) -> Option<(usize, f64)> {
  let mut f = UNCOMPRESSEDAUDIOFORMAT::default();
  unsafe { t.GetUncompressedAudioFormat(&mut f) }.ok()?;
  (f.guidFormatType == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT && f.dwBytesPerSampleContainer == 4 && f.dwSamplesPerFrame > 0)
    .then_some((f.dwSamplesPerFrame as usize, f.fFramesPerSecond as f64))
}

// ---------------------------------------------------------------- IAudioProcessingObjectConfiguration

unsafe extern "system" fn cfg_lock(this: *mut c_void, nin: u32, inputs: *const *const APO_CONNECTION_DESCRIPTOR, nout: u32, _outputs: *const *const APO_CONNECTION_DESCRIPTOR) -> HRESULT {
  if nin != 1 || nout != 1 || inputs.is_null() {
    return APOERR_NUM_CONNECTIONS_INVALID;
  }
  let d = unsafe { &**inputs };
  let Some(fmt) = d.pFormat.as_ref().and_then(float_format) else {
    log("LockForProcess: not a float format");
    return APOERR_INVALID_CONNECTION_FORMAT;
  };
  let st = unsafe { fx(this, offset_of!(Fx, cfg)) }.st();
  (st.channels, st.rate) = fmt;
  st.pos = None;
  st.shm = shm::Shm::open_or_create();
  st.shm_tried = shm::tick();
  log(&format!("LockForProcess: {} ch, {} Hz, shared memory {}", st.channels, st.rate, if st.shm.is_some() { "ok" } else { "missing" }));
  S_OK
}

unsafe extern "system" fn cfg_unlock(this: *mut c_void) -> HRESULT {
  let st = unsafe { fx(this, offset_of!(Fx, cfg)) }.st();
  st.shm = None;
  st.pos = None;
  S_OK
}

// ---------------------------------------------------------------- IAudioProcessingObjectRT

unsafe extern "system" fn rt_process(this: *mut c_void, nin: u32, inputs: *const *const APO_CONNECTION_PROPERTY, nout: u32, outputs: *mut *mut APO_CONNECTION_PROPERTY) {
  if nin < 1 || nout < 1 || inputs.is_null() || outputs.is_null() {
    return;
  }
  let (inp, out) = unsafe { (&**inputs, &mut **outputs) };
  let st = unsafe { fx(this, offset_of!(Fx, rt)) }.st();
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

unsafe extern "system" fn rt_frames(_this: *mut c_void, n: u32) -> u32 {
  n
}

/// Adds the app's music into `buf` (interleaved, st.channels); true when something was added.
fn mix(st: &mut State, buf: &mut [f32], frames: usize) -> bool {
  if st.shm.is_none() && shm::tick().saturating_sub(st.shm_tried) > 1000 {
    st.shm = shm::Shm::open_or_create();
    st.shm_tried = shm::tick();
  }
  let Some(m) = st.shm.as_ref() else { return false };
  let h = m.header();
  let now = shm::tick();
  h.apo_tick.store(now, Ordering::Relaxed);
  let app = h.app_tick.load(Ordering::Relaxed);
  let rate = h.rate.load(Ordering::Relaxed) as f64;
  if now.saturating_sub(app) > 1000 || rate < 8000.0 {
    st.pos = None;
    return false;
  }
  let w = h.write.load(Ordering::Acquire) as f64;
  let cap = shm::CAP as f64;
  // a little behind the writer, so the app's uneven chunks never run dry; caught up again when far behind
  let lat = rate * 0.08;
  let mut pos = match st.pos {
    Some(p) if p <= w && w - p < lat * 3.0 => p,
    _ => (w - lat).max(0.0),
  };
  let step = rate / st.rate;
  let gain = f32::from_bits(h.gain.load(Ordering::Relaxed));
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

// ---------------------------------------------------------------- the class factory

#[implement(IClassFactory)]
struct Factory;

impl IClassFactory_Impl for Factory_Impl {
  fn CreateInstance(&self, outer: Ref<IUnknown>, riid: *const GUID, ppv: *mut *mut c_void) -> windows::core::Result<()> {
    if ppv.is_null() || riid.is_null() {
      return Err(E_POINTER.into());
    }
    unsafe { *ppv = std::ptr::null_mut() };
    let outer = outer.as_ref().map(|u| u.as_raw());
    // aggregated, only the inner IUnknown may be asked for
    if outer.is_some() && unsafe { *riid } != IUnknown::IID {
      return Err(CLASS_E_NOAGGREGATION.into());
    }
    let o = Box::into_raw(Box::new(Fx {
      nd: &ND_VTBL,
      apo: &APO_VTBL,
      rt: &RT_VTBL,
      cfg: &CFG_VTBL,
      sys: &SYS_VTBL,
      refs: AtomicU32::new(1),
      outer: std::ptr::null_mut(),
      st: UnsafeCell::new(State { channels: 0, rate: 48000.0, shm: None, shm_tried: 0, pos: None }),
    }));
    let nd = unsafe { std::ptr::addr_of_mut!((*o).nd) } as *mut c_void;
    unsafe { (*o).outer = outer.unwrap_or(nd) };
    let hr = unsafe { nd_query(nd, riid, ppv) };
    // the first count goes: what the query handed out holds the object now (or nothing does, and it is freed)
    unsafe { nd_release(nd) };
    log(&format!("CreateInstance (aggregated: {}): {hr:?}", outer.is_some()));
    hr.ok()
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
