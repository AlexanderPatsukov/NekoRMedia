//! Skydive mode: the person's own hands. While a request runs, Esc pressed twice within a second (anywhere in
//! Windows) stops it, and the time of the person's last real key press or mouse move is kept (not the Assistant's
//! own: Windows marks those as injected), so the Assistant waits while they use the mouse instead of fighting them
//! for it. The hooks only look: every key and move goes on to Windows as before.

use tauri::AppHandle;

type Result<T> = std::result::Result<T, String>;

/// Two presses of Esc closer than this stop the request.
pub const ESC_GAP_MS: u64 = 1000;

/// Is this press of Esc the second of a pair? `prev` is when the last one was (0: none); a held key's repeats are
/// not presses (`held`).
pub fn second_esc(prev: u64, now: u64, held: bool) -> bool {
    !held && prev != 0 && now >= prev && now - prev <= ESC_GAP_MS
}

/// Watches the keyboard and the mouse while `on` (a request runs in Skydive mode); off lets them go.
#[tauri::command]
pub fn assistant_hands(app: AppHandle, on: bool) -> Result<()> {
    imp::arm(app, on)
}

/// How long ago the person last pressed a key or moved the mouse themselves, in ms (none yet: a very long time).
#[tauri::command]
pub fn assistant_hands_idle() -> u64 {
    imp::idle()
}

#[cfg(windows)]
mod imp {
    use super::{second_esc, Result};
    use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering::Relaxed};
    use std::sync::{Mutex, OnceLock};
    use tauri::{AppHandle, Emitter};
    use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::System::SystemInformation::GetTickCount64;
    use windows::Win32::System::Threading::GetCurrentThreadId;
    use windows::Win32::UI::Input::KeyboardAndMouse::VK_ESCAPE;
    use windows::Win32::UI::WindowsAndMessaging::*;

    static LAST_REAL: AtomicU64 = AtomicU64::new(0);
    static LAST_ESC: AtomicU64 = AtomicU64::new(0);
    static ESC_HELD: AtomicBool = AtomicBool::new(false);
    /// the hooks' thread (0: none)
    static THREAD: AtomicU32 = AtomicU32::new(0);
    static APP: OnceLock<AppHandle> = OnceLock::new();
    static ARMING: Mutex<()> = Mutex::new(());

    unsafe extern "system" fn keys(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
        if code == HC_ACTION as i32 {
            let k = unsafe { &*(l.0 as *const KBDLLHOOKSTRUCT) };
            if k.flags.0 & LLKHF_INJECTED.0 == 0 {
                let now = unsafe { GetTickCount64() };
                LAST_REAL.store(now, Relaxed);
                if k.vkCode == VK_ESCAPE.0 as u32 {
                    let msg = w.0 as u32;
                    if msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN {
                        let held = ESC_HELD.swap(true, Relaxed);
                        if !held {
                            let prev = LAST_ESC.swap(now, Relaxed);
                            if second_esc(prev, now, held) {
                                LAST_ESC.store(0, Relaxed);
                                // not from inside the hook: Windows drops a hook that is slow to return
                                if let Some(app) = APP.get().cloned() {
                                    std::thread::spawn(move || {
                                        let _ = app.emit("assistant://esc2", ());
                                    });
                                }
                            }
                        }
                    } else {
                        ESC_HELD.store(false, Relaxed);
                    }
                }
            }
        }
        unsafe { CallNextHookEx(None, code, w, l) }
    }

    unsafe extern "system" fn mouse(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
        if code == HC_ACTION as i32 {
            let m = unsafe { &*(l.0 as *const MSLLHOOKSTRUCT) };
            // LLMHF_INJECTED and LLMHF_LOWER_IL_INJECTED: the Assistant's own clicks (and other programs')
            if m.flags & 0x3 == 0 {
                LAST_REAL.store(unsafe { GetTickCount64() }, Relaxed);
            }
        }
        unsafe { CallNextHookEx(None, code, w, l) }
    }

    pub fn arm(app: AppHandle, on: bool) -> Result<()> {
        let _one = ARMING.lock().unwrap_or_else(|e| e.into_inner());
        let _ = APP.set(app);
        let running = THREAD.load(Relaxed);
        if !on {
            if running != 0 {
                THREAD.store(0, Relaxed);
                let _ = unsafe { PostThreadMessageW(running, WM_QUIT, WPARAM(0), LPARAM(0)) };
            }
            return Ok(());
        }
        if running != 0 {
            return Ok(());
        }
        LAST_ESC.store(0, Relaxed);
        let (tx, rx) = std::sync::mpsc::channel::<Result<u32>>();
        std::thread::Builder::new()
            .name("assistant-hands".into())
            .spawn(move || unsafe {
                let module = GetModuleHandleW(None).ok().map(|m| windows::Win32::Foundation::HINSTANCE(m.0));
                let k = SetWindowsHookExW(WH_KEYBOARD_LL, Some(keys), module, 0);
                let m = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse), module, 0);
                let (k, m) = match (k, m) {
                    (Ok(k), Ok(m)) => (k, m),
                    (k, m) => {
                        if let Ok(h) = k {
                            let _ = UnhookWindowsHookEx(h);
                        }
                        if let Ok(h) = m {
                            let _ = UnhookWindowsHookEx(h);
                        }
                        let _ = tx.send(Err("Windows did not let the Assistant watch the keyboard".into()));
                        return;
                    }
                };
                let _ = tx.send(Ok(GetCurrentThreadId()));
                // the hooks are called through this thread's messages
                let mut msg = MSG::default();
                while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
                let _ = UnhookWindowsHookEx(k);
                let _ = UnhookWindowsHookEx(m);
            })
            .map_err(|e| e.to_string())?;
        let id = rx.recv_timeout(std::time::Duration::from_secs(3)).map_err(|_| "the keyboard watch did not start".to_string())??;
        THREAD.store(id, Relaxed);
        Ok(())
    }

    pub fn idle() -> u64 {
        let last = LAST_REAL.load(Relaxed);
        if last == 0 {
            return u64::MAX / 2;
        }
        unsafe { GetTickCount64() }.saturating_sub(last)
    }
}

#[cfg(not(windows))]
mod imp {
    use super::Result;
    use tauri::AppHandle;
    pub fn arm(_: AppHandle, _: bool) -> Result<()> {
        Ok(())
    }
    pub fn idle() -> u64 {
        u64::MAX / 2
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn two_presses_within_a_second_stop_it() {
        assert!(second_esc(1000, 1600, false));
        assert!(second_esc(1000, 2000, false));
        assert!(!second_esc(1000, 2001, false));
        // the first press ever, a held key's repeat, a clock that went back
        assert!(!second_esc(0, 500, false));
        assert!(!second_esc(1000, 1200, true));
        assert!(!second_esc(2000, 1000, false));
    }
}
