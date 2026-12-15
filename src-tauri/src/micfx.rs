// Music to the microphone, like a soundboard: the Player's sound is mixed into a microphone the user picks, so every
// program that listens to it (Discord, games, OBS…) hears the voice and the music together.
//
// It works through an audio effect Windows itself runs on that microphone (nv_micfx.dll, the nv-micfx crate): an
// endpoint effect (EFX), which the audio engine applies to everything that microphone gives. Turning it on needs the
// user's administrator yes once per change: the app starts itself elevated (`--micfx install|remove <id> <out>`),
// and that copy copies the DLL into Program Files (the audio engine, a service, cannot read the user's folders),
// registers it, adds it to the microphone's effects (the old values kept, so "off" puts them back) and restarts the
// Windows audio services (the microphone drops for a moment). The app itself keeps running.
//
// The sound goes over through shared memory that the effect makes ("Global\NekoRMediaMicFx2"; its layout and logic
// are nv-micfx/src/ring.rs, included here): the Player's Web Audio tap sends stereo float frames (`push`), written
// into a ring the effect reads a little behind; for the live voice (voice_live.rs) the effect sends the raw
// microphone the other way and takes the changed voice in its place. An effect installed by an older app has only
// the music ("Global\NekoRMediaMicFx", version 1): the music still works, the voice asks for the effect again.
use serde::Serialize;

#[path = "../nv-micfx/src/ring.rs"]
pub(crate) mod ring;

#[derive(Serialize, Clone)]
pub struct Mic {
  pub id: String,
  pub name: String,
  /// the effect is on this microphone
  pub on: bool,
}

#[derive(Serialize, Clone)]
pub struct Status {
  /// Windows (the effect exists there only)
  pub supported: bool,
  /// the microphones (endpoint ids) it is on
  pub on: Vec<String>,
  /// the effect ran in the last moment (some program is listening to such a microphone)
  pub live: bool,
  /// the shared memory's version (0: none yet, 1: an old effect, music only; 2: music and voice)
  pub version: u32,
  /// the installed effect is not the one that came with this app (turning it on again updates it)
  pub outdated: bool,
}

#[cfg(windows)]
pub use imp::{alive, elevated, gain, mics, push, push_voice, read_mic, set, set_mode, status};

#[cfg(not(windows))]
mod stub {
  use super::*;
  pub fn mics() -> Result<Vec<Mic>, String> {
    Ok(Vec::new())
  }
  pub fn status() -> Status {
    Status { supported: false, on: Vec::new(), live: false, version: 0, outdated: false }
  }
  pub fn set(_id: &str, _on: bool) -> Result<(), String> {
    Err("only on Windows".into())
  }
  pub fn push(_rate: u32, _data: &[u8]) {}
  pub fn gain(_g: f32) {}
  pub fn elevated() -> Option<i32> {
    None
  }
  pub fn read_mic(_pos: &mut Option<u64>, _out: &mut Vec<f32>) -> u32 {
    0
  }
  pub fn push_voice(_rate: u32, _data: &[f32], _lead: u32) {}
  pub fn set_mode(_replace: bool) -> bool {
    false
  }
  pub fn alive() {}
}
#[cfg(not(windows))]
pub use stub::{alive, elevated, gain, mics, push, push_voice, read_mic, set, set_mode, status};

/// "{0.0.1.00000000}.{guid}" (a capture endpoint) → "{guid}"
#[cfg_attr(not(windows), allow(dead_code))]
fn endpoint_guid(id: &str) -> Option<&str> {
  if !id.starts_with("{0.0.1.") {
    return None;
  }
  let g = &id[id.find("}.")? + 2..];
  let ok = g.len() == 38
    && g.starts_with('{')
    && g.ends_with('}')
    && g[1..37].char_indices().all(|(i, c)| if matches!(i, 8 | 13 | 18 | 23) { c == '-' } else { c.is_ascii_hexdigit() });
  ok.then_some(g)
}

/// a REG_MULTI_SZ's UTF-16 → its strings
#[cfg_attr(not(windows), allow(dead_code))]
fn multi_sz(v: &[u16]) -> Vec<String> {
  v.split(|&c| c == 0).filter(|s| !s.is_empty()).map(String::from_utf16_lossy).collect()
}

#[cfg_attr(not(windows), allow(dead_code))]
fn to_multi_sz(list: &[String]) -> Vec<u16> {
  let mut out: Vec<u16> = Vec::new();
  for s in list {
    out.extend(s.encode_utf16());
    out.push(0);
  }
  out.push(0);
  out
}

#[cfg(windows)]
mod imp {
  use super::*;
  use std::path::{Path, PathBuf};
  use std::sync::Mutex;
  use windows::core::{w, HSTRING, PCWSTR, PWSTR};
  use windows::Win32::Foundation::*;
  use windows::Win32::System::Registry::*;

  /// {864595ED-3EED-4F72-951F-7C18A96F7A4B}: nv-micfx's CLSID_MICFX
  const CLSID: &str = "{864595ED-3EED-4F72-951F-7C18A96F7A4B}";
  /// IAudioProcessingObject
  const IID_APO: &str = "{FD7F2B29-24D0-4B5C-B177-592C39F9CA10}";
  const DLL: &str = "nv_micfx.dll";
  const OURS: &str = r"SOFTWARE\NekoRMedia\MicFx";
  const ENDPOINTS: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\Capture";
  /// PKEY_FX_EndpointEffectClsid and PKEY_CompositeFX_EndpointEffectClsid (in FxProperties)
  const EFX: &str = "{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},7";
  const CEFX: &str = "{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},15";
  /// PKEY_FX_Association (in FxProperties): without it the engine runs no effect from FxProperties at all, so on a
  /// microphone that never had one (a plain USB one) ours would never load; KSNODETYPE_ANY, as drivers' INFs set it
  const ASSOC: &str = "{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},0";
  const KSNODETYPE_ANY: &str = "{00000000-0000-0000-0000-000000000000}";
  /// PKEY_EFX_ProcessingModes_Supported_For_Streaming (in FxProperties): the modes the endpoint effect runs in; with
  /// none listed the engine puts it in no stream's graph. AUDIO_SIGNALPROCESSINGMODE_DEFAULT, as drivers' INFs list it
  const EFX_MODES: &str = "{d3993a3f-99c2-4402-b5ec-a92a0367664b},7";
  const MODE_DEFAULT: &str = "{C18E2F7E-933D-4965-B7D1-1EEF228D2AF3}";
  /// PKEY_AudioEndpoint_Disable_SysFx (in Properties): 1 would switch every effect off, ours too
  const NOFX: &str = "{1da5d803-d492-4edd-8c23-e0c0ffee7f0e},5";

  // ---------------------------------------------------------------- the registry

  struct Key(HKEY);
  impl Drop for Key {
    fn drop(&mut self) {
      unsafe {
        let _ = RegCloseKey(self.0);
      }
    }
  }

  fn open(root: HKEY, path: &str, write: bool) -> Option<Key> {
    let mut k = HKEY::default();
    let sam = if write { KEY_READ | KEY_WRITE } else { KEY_READ };
    let r = unsafe { RegOpenKeyExW(root, &HSTRING::from(path), None, sam, &mut k) };
    (r == ERROR_SUCCESS).then_some(Key(k))
  }

  /// `force`: through the restore privilege, past the key's permissions (the endpoints' keys belong to the system)
  fn create(root: HKEY, path: &str, force: bool) -> Result<Key, String> {
    let mut k = HKEY::default();
    let opt = if force { REG_OPTION_BACKUP_RESTORE } else { REG_OPTION_NON_VOLATILE };
    let r = unsafe { RegCreateKeyExW(root, &HSTRING::from(path), None, PCWSTR::null(), opt, KEY_READ | KEY_WRITE, None, &mut k, None) };
    if r == ERROR_SUCCESS {
      Ok(Key(k))
    } else {
      Err(format!("registry {path}: error {}", r.0))
    }
  }

  /// (type, bytes), or None when the value is not there
  fn get(k: &Key, name: &str) -> Option<(u32, Vec<u8>)> {
    let name = HSTRING::from(name);
    let mut ty = REG_VALUE_TYPE::default();
    let mut len = 0u32;
    if unsafe { RegQueryValueExW(k.0, &name, None, Some(&mut ty), None, Some(&mut len)) } != ERROR_SUCCESS {
      return None;
    }
    let mut buf = vec![0u8; len as usize];
    if unsafe { RegQueryValueExW(k.0, &name, None, Some(&mut ty), Some(buf.as_mut_ptr()), Some(&mut len)) } != ERROR_SUCCESS {
      return None;
    }
    buf.truncate(len as usize);
    Some((ty.0, buf))
  }

  fn put(k: &Key, name: &str, ty: REG_VALUE_TYPE, data: &[u8]) -> Result<(), String> {
    let r = unsafe { RegSetValueExW(k.0, &HSTRING::from(name), None, ty, Some(data)) };
    if r == ERROR_SUCCESS {
      Ok(())
    } else {
      Err(format!("registry value {name}: error {}", r.0))
    }
  }

  fn put_str(k: &Key, name: &str, s: &str) -> Result<(), String> {
    put(k, name, REG_SZ, &wide_bytes(&wide(s)))
  }

  fn put_dword(k: &Key, name: &str, v: u32) -> Result<(), String> {
    put(k, name, REG_DWORD, &v.to_le_bytes())
  }

  fn delete(k: &Key, name: &str) {
    unsafe {
      let _ = RegDeleteValueW(k.0, &HSTRING::from(name));
    }
  }

  fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
  }

  fn wide_bytes(v: &[u16]) -> Vec<u8> {
    v.iter().flat_map(|c| c.to_le_bytes()).collect()
  }

  fn utf16(b: &[u8]) -> Vec<u16> {
    b.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect()
  }

  fn reg_string(b: &[u8]) -> String {
    let v = utf16(b);
    let end = v.iter().position(|&c| c == 0).unwrap_or(v.len());
    String::from_utf16_lossy(&v[..end])
  }

  fn subkeys(k: &Key) -> Vec<String> {
    let mut out = Vec::new();
    for i in 0.. {
      let mut buf = [0u16; 256];
      let mut len = buf.len() as u32;
      let r = unsafe { RegEnumKeyExW(k.0, i, Some(PWSTR(buf.as_mut_ptr())), &mut len, None, None, None, None) };
      if r != ERROR_SUCCESS {
        break;
      }
      out.push(String::from_utf16_lossy(&buf[..len as usize]));
    }
    out
  }

  // ---------------------------------------------------------------- what the app shows

  /// the microphones (endpoint ids) the effect is on, from what the installer kept
  fn installed() -> Vec<String> {
    let Some(k) = open(HKEY_LOCAL_MACHINE, OURS, false) else { return Vec::new() };
    subkeys(&k)
      .into_iter()
      .filter_map(|g| open(HKEY_LOCAL_MACHINE, &format!(r"{OURS}\{g}"), false).and_then(|s| get(&s, "Id")).map(|(_, b)| reg_string(&b)))
      .collect()
  }

  pub fn mics() -> Result<Vec<Mic>, String> {
    use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
    use windows::Win32::Media::Audio::{eCapture, IMMDeviceEnumerator, MMDeviceEnumerator, DEVICE_STATE_ACTIVE};
    use windows::Win32::System::Com::StructuredStorage::PropVariantToStringAlloc;
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_ALL, COINIT_MULTITHREADED, STGM_READ};
    let on = installed();
    unsafe {
      let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
      let en: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).map_err(|e| e.to_string())?;
      let list = en.EnumAudioEndpoints(eCapture, DEVICE_STATE_ACTIVE).map_err(|e| e.to_string())?;
      let mut out = Vec::new();
      for i in 0..list.GetCount().map_err(|e| e.to_string())? {
        let Ok(dev) = list.Item(i) else { continue };
        let Ok(pid) = dev.GetId() else { continue };
        let id = pid.to_string().unwrap_or_default();
        CoTaskMemFree(Some(pid.0 as _));
        let name = dev
          .OpenPropertyStore(STGM_READ)
          .and_then(|ps| ps.GetValue(&PKEY_Device_FriendlyName))
          .and_then(|v| {
            let p = PropVariantToStringAlloc(&v)?;
            let s = p.to_string().unwrap_or_default();
            CoTaskMemFree(Some(p.0 as _));
            Ok(s)
          })
          .unwrap_or_else(|_| id.clone());
        if endpoint_guid(&id).is_some() {
          out.push(Mic { on: on.iter().any(|o| o.eq_ignore_ascii_case(&id)), id, name });
        }
      }
      Ok(out)
    }
  }

  pub fn status() -> Status {
    let (live, version) = {
      let mut w = WRITER.lock().unwrap_or_else(|e| e.into_inner());
      w.reopen();
      match w.shm.as_ref() {
        Some(s) => (tick().saturating_sub(s.view().header().apo_tick.load(Ordering::Relaxed)) < 1500, if s.v2 { 2 } else { 1 }),
        None => (false, 0),
      }
    };
    let on = installed();
    let outdated = !on.is_empty() && shipped_dll().is_some_and(|d| std::fs::read(d).ok() != std::fs::read(installed_dll()).ok());
    Status { supported: true, on, live, version, outdated }
  }

  // ---------------------------------------------------------------- turning it on or off (elevated)

  /// Starts this program elevated to put the effect on (or take it off) the microphone `id`; waits for it.
  pub fn set(id: &str, on: bool) -> Result<(), String> {
    use windows::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};
    use windows::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW};
    use windows::Win32::UI::WindowsAndMessaging::SW_HIDE;
    endpoint_guid(id).ok_or("not a microphone")?;
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let out = std::env::temp_dir().join(format!("nekormedia-micfx-{}.txt", std::process::id()));
    let _ = std::fs::remove_file(&out);
    let args = format!("--micfx {} {id} \"{}\"", if on { "install" } else { "remove" }, out.display());
    let file = HSTRING::from(exe.as_os_str());
    let params = HSTRING::from(args);
    let mut info = SHELLEXECUTEINFOW {
      cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
      fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC,
      lpVerb: w!("runas"),
      lpFile: PCWSTR(file.as_ptr()),
      lpParameters: PCWSTR(params.as_ptr()),
      nShow: SW_HIDE.0,
      ..Default::default()
    };
    if let Err(e) = unsafe { ShellExecuteExW(&mut info) } {
      return Err(if e.code() == ERROR_CANCELLED.to_hresult() { "cancelled".into() } else { e.message() });
    }
    let mut code = 1u32;
    unsafe {
      let _ = WaitForSingleObject(info.hProcess, 120_000);
      let _ = GetExitCodeProcess(info.hProcess, &mut code);
      let _ = CloseHandle(info.hProcess);
    }
    let msg = std::fs::read_to_string(&out).unwrap_or_default();
    let _ = std::fs::remove_file(&out);
    if code == 0 {
      Ok(())
    } else if msg.trim().is_empty() {
      Err(format!("the setup ended with code {code}"))
    } else {
      Err(msg.trim().to_string())
    }
  }

  /// The elevated copy's work: `--micfx install|remove <endpoint id> <file for the error>`; None when the
  /// arguments are not that (an ordinary start).
  pub fn elevated() -> Option<i32> {
    let args: Vec<String> = std::env::args().collect();
    let at = args.iter().position(|a| a == "--micfx")?;
    let (Some(what), Some(id), Some(out)) = (args.get(at + 1), args.get(at + 2), args.get(at + 3)) else { return Some(2) };
    let r = match what.as_str() {
      "install" => install(id),
      "remove" => remove(id),
      _ => Err("unknown action".into()),
    };
    Some(match r {
      Ok(()) => 0,
      Err(e) => {
        let _ = std::fs::write(out, e);
        1
      }
    })
  }

  fn privileges() {
    use windows::Win32::Security::{AdjustTokenPrivileges, LookupPrivilegeValueW, LUID_AND_ATTRIBUTES, SE_BACKUP_NAME, SE_PRIVILEGE_ENABLED, SE_RESTORE_NAME, TOKEN_ADJUST_PRIVILEGES, TOKEN_PRIVILEGES, TOKEN_QUERY};
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
    unsafe {
      let mut token = HANDLE::default();
      if OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, &mut token).is_err() {
        return;
      }
      for name in [SE_RESTORE_NAME, SE_BACKUP_NAME] {
        let mut tp = TOKEN_PRIVILEGES { PrivilegeCount: 1, Privileges: [LUID_AND_ATTRIBUTES { Attributes: SE_PRIVILEGE_ENABLED, ..Default::default() }] };
        if LookupPrivilegeValueW(PCWSTR::null(), name, &mut tp.Privileges[0].Luid).is_ok() {
          let _ = AdjustTokenPrivileges(token, false, Some(&tp), 0, None, None);
        }
      }
      let _ = CloseHandle(token);
    }
  }

  /// where the audio engine can read the DLL from
  fn installed_dll() -> PathBuf {
    let pf = std::env::var_os("ProgramW6432").or_else(|| std::env::var_os("ProgramFiles")).map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\Program Files"));
    pf.join("NekoRMedia").join("MicFx").join(DLL)
  }

  /// the DLL that came with the app: next to it, or in the build folders while developing
  fn shipped_dll() -> Option<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(d) = std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf)) {
      dirs.push(d);
    }
    if cfg!(debug_assertions) {
      let t = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target");
      dirs.extend([t.join("debug"), t.join("release")]);
    }
    dirs.into_iter().map(|d| d.join(DLL)).find(|p| p.is_file())
  }

  fn copy_dll() -> Result<PathBuf, String> {
    let from = shipped_dll().ok_or("nv_micfx.dll is missing next to the app")?;
    let to = installed_dll();
    std::fs::create_dir_all(to.parent().unwrap()).map_err(|e| e.to_string())?;
    if std::fs::copy(&from, &to).is_err() {
      // still loaded somewhere: move it aside (allowed while loaded), the old one goes at the next setup
      let old = to.with_extension(format!("{}.old", tick()));
      std::fs::rename(&to, &old).map_err(|e| e.to_string())?;
      std::fs::copy(&from, &to).map_err(|e| e.to_string())?;
    }
    if let Ok(rd) = std::fs::read_dir(to.parent().unwrap()) {
      for e in rd.flatten() {
        if e.file_name().to_string_lossy().ends_with(".old") {
          let _ = std::fs::remove_file(e.path());
        }
      }
    }
    Ok(to)
  }

  fn register_com(dll: &Path) -> Result<(), String> {
    let k = create(HKEY_LOCAL_MACHINE, &format!(r"SOFTWARE\Classes\CLSID\{CLSID}"), false)?;
    put_str(&k, "", "NekoRMedia music to microphone")?;
    let s = create(HKEY_LOCAL_MACHINE, &format!(r"SOFTWARE\Classes\CLSID\{CLSID}\InprocServer32"), false)?;
    put_str(&s, "", &dll.to_string_lossy())?;
    put_str(&s, "ThreadingModel", "Both")?;
    let a = create(HKEY_LOCAL_MACHINE, &format!(r"SOFTWARE\Classes\AudioEngine\AudioProcessingObjects\{CLSID}"), false)?;
    put_str(&a, "FriendlyName", "NekoRMedia music to microphone")?;
    put_str(&a, "Copyright", "NekoRMedia")?;
    for (n, v) in [
      ("MajorVersion", 1),
      ("MinorVersion", 0),
      // APO_FLAG_DEFAULT | APO_FLAG_INPLACE, as GetRegistrationProperties says
      ("Flags", 15),
      ("MinInputConnections", 1),
      ("MaxInputConnections", 1),
      ("MinOutputConnections", 1),
      ("MaxOutputConnections", 1),
      ("MaxInstances", u32::MAX),
      ("NumAPOInterfaces", 1),
    ] {
      put_dword(&a, n, v)?;
    }
    put_str(&a, "APOInterface0", IID_APO)
  }

  fn unregister_com() {
    unsafe {
      let _ = RegDeleteTreeW(HKEY_LOCAL_MACHINE, &HSTRING::from(format!(r"SOFTWARE\Classes\CLSID\{CLSID}")));
      let _ = RegDeleteTreeW(HKEY_LOCAL_MACHINE, &HSTRING::from(format!(r"SOFTWARE\Classes\AudioEngine\AudioProcessingObjects\{CLSID}")));
    }
  }

  /// keeps a value as it was ("<name>.t" its type, 0 for none), once: a second install keeps the first's
  fn keep(saved: &Key, as_name: &str, from: &Key, name: &str) -> Result<(), String> {
    if get(saved, &format!("{as_name}.t")).is_some() {
      return Ok(());
    }
    match get(from, name) {
      Some((ty, data)) => {
        put(saved, as_name, REG_BINARY, &data)?;
        put_dword(saved, &format!("{as_name}.t"), ty)
      }
      None => put_dword(saved, &format!("{as_name}.t"), 0),
    }
  }

  fn restore(saved: &Key, as_name: &str, to: &Key, name: &str) {
    let ty = get(saved, &format!("{as_name}.t")).map(|(_, b)| u32::from_le_bytes(b.get(..4).and_then(|b| b.try_into().ok()).unwrap_or([0; 4])));
    match ty {
      Some(0) => delete(to, name),
      Some(ty) => {
        if let Some((_, data)) = get(saved, as_name) {
          let _ = put(to, name, REG_VALUE_TYPE(ty), &data);
        }
      }
      // never kept: at least take ours out
      None => strip(to, name),
    }
  }

  /// takes our CLSID out of an effect value (a single one or a list)
  fn strip(k: &Key, name: &str) {
    let Some((ty, data)) = get(k, name) else { return };
    if ty == REG_MULTI_SZ.0 {
      let list: Vec<String> = multi_sz(&utf16(&data)).into_iter().filter(|c| !c.eq_ignore_ascii_case(CLSID)).collect();
      if list.is_empty() {
        delete(k, name);
      } else {
        let _ = put(k, name, REG_MULTI_SZ, &wide_bytes(&to_multi_sz(&list)));
      }
    } else if reg_string(&data).eq_ignore_ascii_case(CLSID) {
      delete(k, name);
    }
  }

  fn install(id: &str) -> Result<(), String> {
    let g = endpoint_guid(id).ok_or("not a microphone")?;
    privileges();
    let stopped = audio::stop()?;
    let r = (|| {
      let dll = copy_dll()?;
      register_com(&dll)?;
      let saved = create(HKEY_LOCAL_MACHINE, &format!(r"{OURS}\{g}"), false)?;
      put_str(&saved, "Id", id)?;
      let fx = create(HKEY_LOCAL_MACHINE, &format!(r"{ENDPOINTS}\{g}\FxProperties"), true)?;
      let props = create(HKEY_LOCAL_MACHINE, &format!(r"{ENDPOINTS}\{g}\Properties"), true)?;
      keep(&saved, "efx", &fx, EFX)?;
      keep(&saved, "cefx", &fx, CEFX)?;
      keep(&saved, "nofx", &props, NOFX)?;
      keep(&saved, "assoc", &fx, ASSOC)?;
      if get(&fx, ASSOC).is_none() {
        put_str(&fx, ASSOC, KSNODETYPE_ANY)?;
      }
      keep(&saved, "modes", &fx, EFX_MODES)?;
      let mut modes: Vec<String> = match get(&fx, EFX_MODES) {
        Some((ty, data)) if ty == REG_MULTI_SZ.0 => multi_sz(&utf16(&data)),
        _ => Vec::new(),
      };
      if !modes.iter().any(|m| m.eq_ignore_ascii_case(MODE_DEFAULT)) {
        modes.push(MODE_DEFAULT.to_string());
        put(&fx, EFX_MODES, REG_MULTI_SZ, &wide_bytes(&to_multi_sz(&modes)))?;
      }
      // the effects the microphone had stay, ours last (so its own noise removal does not take the music out)
      let mut list: Vec<String> = match get(&fx, CEFX) {
        Some((ty, data)) if ty == REG_MULTI_SZ.0 => multi_sz(&utf16(&data)),
        _ => get(&fx, EFX).map(|(_, b)| reg_string(&b)).filter(|s| !s.is_empty()).into_iter().collect(),
      };
      list.retain(|c| !c.eq_ignore_ascii_case(CLSID));
      list.push(CLSID.to_string());
      put(&fx, CEFX, REG_MULTI_SZ, &wide_bytes(&to_multi_sz(&list)))?;
      put_str(&fx, EFX, CLSID)?;
      if get(&props, NOFX).is_some() {
        put_dword(&props, NOFX, 0)?;
      }
      Ok(())
    })();
    audio::start(&stopped);
    r
  }

  fn remove(id: &str) -> Result<(), String> {
    let g = endpoint_guid(id).ok_or("not a microphone")?;
    privileges();
    let stopped = audio::stop()?;
    let r = (|| {
      let fx = create(HKEY_LOCAL_MACHINE, &format!(r"{ENDPOINTS}\{g}\FxProperties"), true)?;
      let props = create(HKEY_LOCAL_MACHINE, &format!(r"{ENDPOINTS}\{g}\Properties"), true)?;
      match open(HKEY_LOCAL_MACHINE, &format!(r"{OURS}\{g}"), false) {
        Some(saved) => {
          restore(&saved, "efx", &fx, EFX);
          restore(&saved, "cefx", &fx, CEFX);
          restore(&saved, "nofx", &props, NOFX);
          // an install from before the association was set kept none: leave what is there
          if get(&saved, "assoc.t").is_some() {
            restore(&saved, "assoc", &fx, ASSOC);
          }
          if get(&saved, "modes.t").is_some() {
            restore(&saved, "modes", &fx, EFX_MODES);
          }
        }
        None => {
          strip(&fx, EFX);
          strip(&fx, CEFX);
        }
      }
      unsafe {
        let _ = RegDeleteTreeW(HKEY_LOCAL_MACHINE, &HSTRING::from(format!(r"{OURS}\{g}")));
      }
      // on no microphone any more: no trace of it
      let left = open(HKEY_LOCAL_MACHINE, OURS, false).map(|k| subkeys(&k).len()).unwrap_or(0);
      if left == 0 {
        unregister_com();
        unsafe {
          let _ = RegDeleteTreeW(HKEY_LOCAL_MACHINE, &HSTRING::from(OURS));
        }
        let dll = installed_dll();
        let _ = std::fs::remove_file(&dll);
        let _ = std::fs::remove_dir(dll.parent().unwrap());
      }
      Ok(())
    })();
    audio::start(&stopped);
    r
  }

  /// Windows' audio services, stopped while the effect is set up and started again (so it is loaded without a
  /// restart of Windows); the endpoint builder too, which keeps the microphones' settings.
  mod audio {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::Foundation::ERROR_SERVICE_NOT_ACTIVE;
    use windows::Win32::System::Services::*;

    struct Sc(SC_HANDLE);
    impl Drop for Sc {
      fn drop(&mut self) {
        unsafe {
          let _ = CloseServiceHandle(self.0);
        }
      }
    }

    fn state(s: &Sc) -> u32 {
      let mut st = SERVICE_STATUS::default();
      unsafe { QueryServiceStatus(s.0, &mut st) }.map(|_| st.dwCurrentState.0).unwrap_or(0)
    }

    fn wait(s: &Sc, want: SERVICE_STATUS_CURRENT_STATE) -> bool {
      for _ in 0..150 {
        if state(s) == want.0 {
          return true;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
      }
      false
    }

    /// stops `name` after whatever depends on it; `out` gets each stopped one, in order
    fn stop_tree(scm: &Sc, name: &str, out: &mut Vec<String>) -> Result<(), String> {
      let s = unsafe { OpenServiceW(scm.0, &HSTRING::from(name), SERVICE_STOP | SERVICE_START | SERVICE_QUERY_STATUS | SERVICE_ENUMERATE_DEPENDENTS) }
        .map(Sc)
        .map_err(|e| format!("{name}: {}", e.message()))?;
      if state(&s) == SERVICE_STOPPED.0 {
        return Ok(());
      }
      for dep in dependents(&s) {
        stop_tree(scm, &dep, out)?;
      }
      let mut st = SERVICE_STATUS::default();
      if let Err(e) = unsafe { ControlService(s.0, SERVICE_CONTROL_STOP, &mut st) } {
        if e.code() != ERROR_SERVICE_NOT_ACTIVE.to_hresult() {
          return Err(format!("{name}: {}", e.message()));
        }
      }
      if !wait(&s, SERVICE_STOPPED) {
        return Err(format!("{name} did not stop"));
      }
      out.push(name.to_string());
      Ok(())
    }

    fn dependents(s: &Sc) -> Vec<String> {
      let mut buf = vec![0u8; 16 * 1024];
      let (mut need, mut n) = (0u32, 0u32);
      let ok = unsafe { EnumDependentServicesW(s.0, SERVICE_ACTIVE, Some(buf.as_mut_ptr() as *mut ENUM_SERVICE_STATUSW), buf.len() as u32, &mut need, &mut n) };
      if ok.is_err() {
        return Vec::new();
      }
      let items = unsafe { std::slice::from_raw_parts(buf.as_ptr() as *const ENUM_SERVICE_STATUSW, n as usize) };
      items.iter().filter_map(|e| unsafe { e.lpServiceName.to_string() }.ok()).collect()
    }

    pub fn stop() -> Result<Vec<String>, String> {
      let scm = unsafe { OpenSCManagerW(PCWSTR::null(), PCWSTR::null(), SC_MANAGER_CONNECT) }.map(Sc).map_err(|e| e.message())?;
      let mut out = Vec::new();
      let r = stop_tree(&scm, "AudioEndpointBuilder", &mut out);
      if let Err(e) = r {
        start(&out);
        return Err(e);
      }
      Ok(out)
    }

    /// starts again what stop() stopped, the other way round
    pub fn start(stopped: &[String]) {
      let Ok(scm) = (unsafe { OpenSCManagerW(PCWSTR::null(), PCWSTR::null(), SC_MANAGER_CONNECT) }).map(Sc) else { return };
      for name in stopped.iter().rev() {
        let Ok(s) = (unsafe { OpenServiceW(scm.0, &HSTRING::from(name.as_str()), SERVICE_START | SERVICE_QUERY_STATUS) }).map(Sc) else { continue };
        if unsafe { StartServiceW(s.0, None) }.is_ok() {
          wait(&s, SERVICE_RUNNING);
        }
      }
    }
  }

  // ---------------------------------------------------------------- the music going over

  use std::sync::atomic::Ordering;

  /// the effect's shared memory: version 2 when the effect is new enough, else version 1 (music only)
  struct Shm {
    map: HANDLE,
    view: windows::Win32::System::Memory::MEMORY_MAPPED_VIEW_ADDRESS,
    v2: bool,
  }
  unsafe impl Send for Shm {}

  impl Shm {
    fn open() -> Option<Shm> {
      Shm::open_as(ring::NAME, ring::SIZE, true).or_else(|| Shm::open_as(ring::NAME_V1, ring::SIZE_V1, false))
    }
    fn open_as(name: &str, size: usize, v2: bool) -> Option<Shm> {
      use windows::Win32::System::Memory::{MapViewOfFile, OpenFileMappingW, FILE_MAP_READ, FILE_MAP_WRITE};
      unsafe {
        let map = OpenFileMappingW((FILE_MAP_READ | FILE_MAP_WRITE).0, false, &HSTRING::from(name)).ok()?;
        let view = MapViewOfFile(map, FILE_MAP_READ | FILE_MAP_WRITE, 0, 0, size);
        if view.Value.is_null() {
          let _ = CloseHandle(map);
          return None;
        }
        let s = Shm { map, view, v2 };
        s.view().valid().then_some(s)
      }
    }
    fn view(&self) -> ring::View {
      // SAFETY: mapped with the size of its version, page-aligned, lives as long as self
      unsafe { ring::View::new(self.view.Value as *mut u8, self.v2) }
    }
  }

  impl Drop for Shm {
    fn drop(&mut self) {
      unsafe {
        let _ = windows::Win32::System::Memory::UnmapViewOfFile(self.view);
        let _ = CloseHandle(self.map);
      }
    }
  }

  struct Writer {
    shm: Option<Shm>,
    /// when the memory was last looked for (it is there only once the effect has run)
    tried: u64,
    gain: f32,
    /// the mode the voice wants (put back into a memory opened later)
    replace: bool,
  }

  impl Writer {
    fn reopen(&mut self) {
      // an old effect's memory is looked at again now and then: the new effect may have been put on since
      let again = self.shm.as_ref().is_some_and(|s| !s.v2) && tick().saturating_sub(self.tried) > 3000;
      if again {
        self.shm = None;
      }
      if self.shm.is_none() && (again || tick().saturating_sub(self.tried) > 500) {
        self.tried = tick();
        self.shm = Shm::open();
        if let Some(s) = &self.shm {
          let v = s.view();
          v.header().gain.store(self.gain.to_bits(), Ordering::Relaxed);
          v.set_mode(if self.replace { ring::MODE_REPLACE } else { ring::MODE_MIX });
        }
      }
    }
  }

  static WRITER: Mutex<Writer> = Mutex::new(Writer { shm: None, tried: 0, gain: 0.7, replace: false });

  fn tick() -> u64 {
    unsafe { windows::Win32::System::SystemInformation::GetTickCount64() }
  }

  /// Stereo float frames (little-endian, interleaved) at `rate`, from the Player's tap.
  pub fn push(rate: u32, data: &[u8]) {
    let mut w = WRITER.lock().unwrap_or_else(|e| e.into_inner());
    w.reopen();
    let Some(s) = w.shm.as_ref() else { return };
    s.view().push_music(rate, data.chunks_exact(8).map(|c| [f32::from_le_bytes([c[0], c[1], c[2], c[3]]), f32::from_le_bytes([c[4], c[5], c[6], c[7]])]), tick());
  }

  /// The raw microphone since `pos` (mono, appended to `out`) and its rate; 0 when the effect has not run (or is
  /// too old for the voice).
  pub fn read_mic(pos: &mut Option<u64>, out: &mut Vec<f32>) -> u32 {
    let mut w = WRITER.lock().unwrap_or_else(|e| e.into_inner());
    w.reopen();
    w.shm.as_ref().map_or(0, |s| s.view().read_mic(pos, out))
  }

  /// The changed voice (mono at `rate`); `lead`: frames the effect stays behind.
  pub fn push_voice(rate: u32, data: &[f32], lead: u32) {
    let w = WRITER.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(s) = w.shm.as_ref() {
      s.view().push_voice(rate, data, lead, tick());
    }
  }

  /// The voice on (the effect gives the app's voice in place of the microphone) or off; false when the effect's
  /// memory is not there or too old for it.
  pub fn set_mode(replace: bool) -> bool {
    let mut w = WRITER.lock().unwrap_or_else(|e| e.into_inner());
    w.replace = replace;
    w.reopen();
    match w.shm.as_ref() {
      Some(s) if s.v2 => {
        let v = s.view();
        v.alive(tick());
        v.set_mode(if replace { ring::MODE_REPLACE } else { ring::MODE_MIX });
        true
      }
      _ => false,
    }
  }

  /// The app is still there (between voice blocks, so the effect keeps sending the microphone over).
  pub fn alive() {
    let w = WRITER.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(s) = w.shm.as_ref() {
      s.view().alive(tick());
    }
  }

  /// the music's loudness in the microphone (1 = as the Player plays it)
  pub fn gain(g: f32) {
    let mut w = WRITER.lock().unwrap_or_else(|e| e.into_inner());
    w.gain = g.clamp(0.0, 2.0);
    if let Some(s) = &w.shm {
      s.view().header().gain.store(w.gain.to_bits(), Ordering::Relaxed);
    }
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn guid_of_capture_endpoint() {
    assert_eq!(endpoint_guid("{0.0.1.00000000}.{a1b2c3d4-0000-1111-2222-333344445555}"), Some("{a1b2c3d4-0000-1111-2222-333344445555}"));
    // a speaker, not a microphone
    assert_eq!(endpoint_guid("{0.0.0.00000000}.{a1b2c3d4-0000-1111-2222-333344445555}"), None);
    assert_eq!(endpoint_guid("{0.0.1.00000000}.{a1b2c3d4-0000-1111-2222-33334444555}"), None);
    assert_eq!(endpoint_guid("{0.0.1.00000000}.{a1b2c3d4-0000-1111-2222-33334444555x}"), None);
    assert_eq!(endpoint_guid("{0.0.1.00000000}.{a1b2c3d4-0000-1111-2222-333344445555}\\..\\x"), None);
  }

  #[test]
  fn multi_sz_round_trip() {
    let l = vec!["{A}".to_string(), "{B}".to_string()];
    assert_eq!(multi_sz(&to_multi_sz(&l)), l);
    assert!(multi_sz(&[0, 0]).is_empty());
  }
}
