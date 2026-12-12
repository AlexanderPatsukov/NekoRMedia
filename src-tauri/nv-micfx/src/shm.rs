//! The memory the app writes the music into and this effect reads: a header, then a ring of CAP stereo float frames.
//! The same layout is in the app's micfx.rs; change both together.
use std::sync::atomic::{AtomicU32, AtomicU64};
use windows::core::w;
use windows::Win32::Foundation::{CloseHandle, LocalFree, HANDLE, HLOCAL, INVALID_HANDLE_VALUE};
use windows::Win32::Security::Authorization::{ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1};
use windows::Win32::Security::{PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES};
use windows::Win32::System::Memory::{CreateFileMappingW, MapViewOfFile, UnmapViewOfFile, FILE_MAP_ALL_ACCESS, MEMORY_MAPPED_VIEW_ADDRESS, PAGE_READWRITE};

pub const MAGIC: u32 = 0x5846_4D4E; // "NMFX"
pub const VERSION: u32 = 1;
/// frames in the ring (about 1.4 s at 48 kHz)
pub const CAP: usize = 65536;
pub const HEADER: usize = 64;
pub const SIZE: usize = HEADER + CAP * 2 * 4;

#[repr(C)]
pub struct Header {
  pub magic: AtomicU32,
  pub version: AtomicU32,
  pub cap: AtomicU32,
  /// the app's sample rate
  pub rate: AtomicU32,
  /// frames written so far (the next one goes to write % CAP)
  pub write: AtomicU64,
  /// the music's loudness in the microphone (f32 bits)
  pub gain: AtomicU32,
  pub _pad: AtomicU32,
  /// GetTickCount64 at the app's last write
  pub app_tick: AtomicU64,
  /// GetTickCount64 at this effect's last run, so the app can show it is live
  pub apo_tick: AtomicU64,
}

pub struct Shm {
  map: HANDLE,
  view: MEMORY_MAPPED_VIEW_ADDRESS,
}

unsafe impl Send for Shm {}

pub fn tick() -> u64 {
  unsafe { windows::Win32::System::SystemInformation::GetTickCount64() }
}

impl Shm {
  /// Made by the first effect (any user's app may read and write it), opened by the others.
  pub fn open_or_create() -> Option<Shm> {
    use std::sync::atomic::Ordering::*;
    unsafe {
      let mut sd = PSECURITY_DESCRIPTOR::default();
      // system, local service (the audio engine), administrators: all; signed-in users: read and write
      ConvertStringSecurityDescriptorToSecurityDescriptorW(w!("D:(A;;GA;;;SY)(A;;GA;;;LS)(A;;GA;;;BA)(A;;GRGW;;;AU)"), SDDL_REVISION_1, &mut sd, None).ok()?;
      let sa = SECURITY_ATTRIBUTES { nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32, lpSecurityDescriptor: sd.0, bInheritHandle: false.into() };
      let map = CreateFileMappingW(INVALID_HANDLE_VALUE, Some(&sa), PAGE_READWRITE, 0, SIZE as u32, w!("Global\\NekoRMediaMicFx"));
      let _ = LocalFree(Some(HLOCAL(sd.0)));
      let map = match map {
        Ok(m) => m,
        Err(e) => {
          crate::log(&format!("CreateFileMapping failed: {e}"));
          return None;
        }
      };
      let view = MapViewOfFile(map, FILE_MAP_ALL_ACCESS, 0, 0, SIZE);
      if view.Value.is_null() {
        let _ = CloseHandle(map);
        return None;
      }
      let s = Shm { map, view };
      let h = s.header();
      if h.magic.load(Acquire) != MAGIC {
        h.version.store(VERSION, Relaxed);
        h.cap.store(CAP as u32, Relaxed);
        h.gain.store(0.7f32.to_bits(), Relaxed);
        h.magic.store(MAGIC, Release);
      }
      Some(s)
    }
  }
  pub fn header(&self) -> &Header {
    unsafe { &*(self.view.Value as *const Header) }
  }
  pub fn data(&self) -> &[f32] {
    unsafe { std::slice::from_raw_parts((self.view.Value as *const u8).add(HEADER) as *const f32, CAP * 2) }
  }
}

impl Drop for Shm {
  fn drop(&mut self) {
    unsafe {
      let _ = UnmapViewOfFile(self.view);
      let _ = CloseHandle(self.map);
    }
  }
}
