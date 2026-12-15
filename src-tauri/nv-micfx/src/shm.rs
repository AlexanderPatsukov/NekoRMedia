//! The memory the app and this effect share (made here: only a service may make a Global name). Its layout and what
//! each side does with it are in ring.rs, which the app's micfx.rs includes too.
use crate::ring;
use windows::core::{w, HSTRING};
use windows::Win32::Foundation::{CloseHandle, LocalFree, HANDLE, HLOCAL, INVALID_HANDLE_VALUE};
use windows::Win32::Security::Authorization::{ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1};
use windows::Win32::Security::{PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES};
use windows::Win32::System::Memory::{CreateFileMappingW, MapViewOfFile, UnmapViewOfFile, FILE_MAP_ALL_ACCESS, MEMORY_MAPPED_VIEW_ADDRESS, PAGE_READWRITE};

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
    unsafe {
      let mut sd = PSECURITY_DESCRIPTOR::default();
      // system, local service (the audio engine), administrators: all; signed-in users: read and write
      ConvertStringSecurityDescriptorToSecurityDescriptorW(w!("D:(A;;GA;;;SY)(A;;GA;;;LS)(A;;GA;;;BA)(A;;GRGW;;;AU)"), SDDL_REVISION_1, &mut sd, None).ok()?;
      let sa = SECURITY_ATTRIBUTES { nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32, lpSecurityDescriptor: sd.0, bInheritHandle: false.into() };
      let map = CreateFileMappingW(INVALID_HANDLE_VALUE, Some(&sa), PAGE_READWRITE, 0, ring::SIZE as u32, &HSTRING::from(ring::NAME));
      let _ = LocalFree(Some(HLOCAL(sd.0)));
      let map = match map {
        Ok(m) => m,
        Err(e) => {
          crate::log(&format!("CreateFileMapping failed: {e}"));
          return None;
        }
      };
      let view = MapViewOfFile(map, FILE_MAP_ALL_ACCESS, 0, 0, ring::SIZE);
      if view.Value.is_null() {
        let _ = CloseHandle(map);
        return None;
      }
      let s = Shm { map, view };
      s.view().init();
      Some(s)
    }
  }
  pub fn view(&self) -> ring::View {
    // SAFETY: the mapping is ring::SIZE bytes, page-aligned, and lives as long as self
    unsafe { ring::View::new(self.view.Value as *mut u8, true) }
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
