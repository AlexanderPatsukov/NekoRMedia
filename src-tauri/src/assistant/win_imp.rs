//! The Windows side of `win.rs`.

use super::{key_strokes, role_name, text_strokes, actionable, Result, Stroke};
use serde_json::{json, Value};
use std::sync::{mpsc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use windows::core::{BOOL, PCWSTR};
use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, POINT, RECT, WPARAM};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_ALL, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED};
use windows::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION};
use windows::Win32::UI::Accessibility::*;
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::WindowsAndMessaging::*;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn hwnd(id: i64) -> HWND {
    HWND(id as isize as *mut _)
}

fn er(e: windows::core::Error) -> String {
    e.message().to_string()
}

fn com() {
    // the window list, UI Automation and the sound endpoint all want COM on the thread
    let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
}

// ---- programs and windows -----------------------------------------------------------------------------------------

pub fn open(target: &str) -> Result<()> {
    use windows::Win32::UI::Shell::ShellExecuteW;
    com();
    let (file, args) = split_program(target);
    let (f, a, op) = (wide(&file), wide(&args), wide("open"));
    let r = unsafe { ShellExecuteW(None, PCWSTR(op.as_ptr()), PCWSTR(f.as_ptr()), if args.is_empty() { PCWSTR::null() } else { PCWSTR(a.as_ptr()) }, PCWSTR::null(), SW_SHOWNORMAL) };
    // more than 32 is success (an old rule of ShellExecute)
    if r.0 as isize <= 32 {
        return Err(format!("Windows could not open {target} (error {})", r.0 as isize));
    }
    Ok(())
}

/// A program from the Start menu by its id (`shell:AppsFolder\<id>`, as the Start menu starts it).
pub fn open_app(id: &str) -> Result<()> {
    use windows::Win32::UI::Shell::ShellExecuteW;
    com();
    let (f, a, op) = (wide("explorer.exe"), wide(&format!("shell:AppsFolder\\{id}")), wide("open"));
    let r = unsafe { ShellExecuteW(None, PCWSTR(op.as_ptr()), PCWSTR(f.as_ptr()), PCWSTR(a.as_ptr()), PCWSTR::null(), SW_SHOWNORMAL) };
    if r.0 as isize <= 32 {
        return Err(format!("Windows could not start it (error {})", r.0 as isize));
    }
    Ok(())
}

/// "notepad F:\a.txt" is a program and what it opens; a path with spaces stays whole.
fn split_program(t: &str) -> (String, String) {
    let t = t.trim();
    if let Some(rest) = t.strip_prefix('"') {
        if let Some(end) = rest.find('"') {
            return (rest[..end].to_string(), rest[end + 1..].trim().to_string());
        }
    }
    if std::path::Path::new(t).exists() || t.contains("://") || !t.contains(' ') {
        return (t.to_string(), String::new());
    }
    let (a, b) = t.split_once(' ').unwrap_or((t, ""));
    (a.to_string(), b.trim().to_string())
}

fn pid_of(h: HWND) -> u32 {
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(h, Some(&mut pid)) };
    pid
}

fn exe_of_pid(pid: u32) -> String {
    unsafe {
        let Ok(p) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else { return String::new() };
        let mut buf = [0u16; 1024];
        let mut n = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(p, PROCESS_NAME_WIN32, windows::core::PWSTR(buf.as_mut_ptr()), &mut n).is_ok();
        let _ = CloseHandle(p);
        if !ok {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..n as usize]).rsplit(['\\', '/']).next().unwrap_or_default().to_string()
    }
}

fn title_of(h: HWND) -> String {
    unsafe {
        let n = GetWindowTextLengthW(h);
        if n <= 0 {
            return String::new();
        }
        let mut buf = vec![0u16; n as usize + 1];
        let got = GetWindowTextW(h, &mut buf).max(0) as usize;
        String::from_utf16_lossy(&buf[..got])
    }
}

fn facts_of(h: HWND) -> Value {
    let pid = pid_of(h);
    json!({ "id": h.0 as isize as i64, "title": title_of(h), "program": exe_of_pid(pid), "pid": pid, "own": pid == std::process::id() })
}

pub fn window_facts(id: i64) -> Result<Value> {
    let h = hwnd(id);
    if !unsafe { IsWindow(Some(h)) }.as_bool() {
        return Err("that window is gone: list the windows again".into());
    }
    Ok(facts_of(h))
}

pub fn windows() -> Result<Value> {
    let fg = unsafe { GetForegroundWindow() };
    let list = crate::capture::open_windows();
    let items: Vec<Value> = list
        .into_iter()
        .map(|(w, h)| {
            let hw = HWND(h as *mut _);
            let mut r = RECT::default();
            let _ = unsafe { GetWindowRect(hw, &mut r) };
            json!({ "id": h as i64, "title": w.title, "program": w.exe, "minimized": w.minimized, "active": hw == fg, "x": r.left, "y": r.top, "width": r.right - r.left, "height": r.bottom - r.top, "own": pid_of(hw) == std::process::id() })
        })
        .collect();
    Ok(json!({ "windows": items }))
}

fn bring_front(h: HWND) {
    unsafe {
        if IsIconic(h).as_bool() {
            let _ = ShowWindow(h, SW_RESTORE);
        }
        if !SetForegroundWindow(h).as_bool() {
            // Windows lets only the program that had the last key press take the front: a press of F24, a key no
            // program uses (Alt would open the menu of a program that has one)
            send(&[Stroke::Vk(0x87, true), Stroke::Vk(0x87, false)]);
            let _ = SetForegroundWindow(h);
        }
        let _ = BringWindowToTop(h);
    }
    std::thread::sleep(Duration::from_millis(150));
}

pub fn window(id: i64, action: &str, x: Option<i32>, y: Option<i32>, w: Option<i32>, ht: Option<i32>) -> Result<()> {
    let h = hwnd(id);
    if !unsafe { IsWindow(Some(h)) }.as_bool() {
        return Err("that window is gone: list the windows again".into());
    }
    unsafe {
        match action {
            "focus" => bring_front(h),
            // what its cross does: the program asks about unsaved work itself
            "close" => PostMessageW(Some(h), WM_CLOSE, WPARAM(0), LPARAM(0)).map_err(er)?,
            "min" | "minimize" => {
                let _ = ShowWindow(h, SW_MINIMIZE);
            }
            "max" | "maximize" => {
                let _ = ShowWindow(h, SW_MAXIMIZE);
            }
            "restore" => {
                let _ = ShowWindow(h, SW_RESTORE);
            }
            "move" => {
                if IsZoomed(h).as_bool() || IsIconic(h).as_bool() {
                    let _ = ShowWindow(h, SW_RESTORE);
                }
                let mut r = RECT::default();
                GetWindowRect(h, &mut r).map_err(er)?;
                let (nx, ny) = (x.unwrap_or(r.left), y.unwrap_or(r.top));
                let (nw, nh) = (w.unwrap_or(r.right - r.left).max(120), ht.unwrap_or(r.bottom - r.top).max(80));
                SetWindowPos(h, None, nx, ny, nw, nh, SWP_NOZORDER | SWP_NOACTIVATE).map_err(er)?;
            }
            other => return Err(format!("unknown window action {other}")),
        }
    }
    Ok(())
}

// ---- pictures of the screen ---------------------------------------------------------------------------------------

/// BGRA pixels of the whole screen (all monitors) or of one window, with where they are on the screen.
pub fn grab(window: Option<i64>) -> Result<(Vec<u8>, u32, u32, i32, i32)> {
    use windows::Win32::Graphics::Gdi::*;
    use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
    unsafe {
        let (left, top, w, h, win) = match window {
            Some(id) => {
                let hw = hwnd(id);
                if !IsWindow(Some(hw)).as_bool() {
                    return Err("that window is gone: list the windows again".into());
                }
                if IsIconic(hw).as_bool() {
                    return Err("that window is minimized: show it first (window_focus)".into());
                }
                let mut r = RECT::default();
                GetWindowRect(hw, &mut r).map_err(er)?;
                (r.left, r.top, r.right - r.left, r.bottom - r.top, Some(hw))
            }
            None => (GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN), GetSystemMetrics(SM_CXVIRTUALSCREEN), GetSystemMetrics(SM_CYVIRTUALSCREEN), None),
        };
        if w <= 0 || h <= 0 || w > 16384 || h > 16384 {
            return Err("nothing to take a picture of".into());
        }
        let sdc = GetDC(None);
        let mdc = CreateCompatibleDC(Some(sdc));
        let bmp = CreateCompatibleBitmap(sdc, w, h);
        let old = SelectObject(mdc, bmp.into());
        let ok = match win {
            // PW_RENDERFULLCONTENT: windows drawn on the graphics card (browsers) come out too
            Some(hw) => PrintWindow(hw, mdc, PRINT_WINDOW_FLAGS(2)).as_bool(),
            None => BitBlt(mdc, 0, 0, w, h, Some(sdc), left, top, SRCCOPY | CAPTUREBLT).is_ok(),
        };
        let mut info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER { biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32, biWidth: w, biHeight: -h, biPlanes: 1, biBitCount: 32, biCompression: BI_RGB.0, ..Default::default() },
            ..Default::default()
        };
        let mut buf = vec![0u8; (w * h * 4) as usize];
        let lines = GetDIBits(mdc, bmp, 0, h as u32, Some(buf.as_mut_ptr() as *mut _), &mut info, DIB_RGB_COLORS);
        SelectObject(mdc, old);
        let _ = DeleteObject(bmp.into());
        let _ = DeleteDC(mdc);
        ReleaseDC(None, sdc);
        if !ok || lines == 0 {
            return Err("Windows did not give a picture of it".into());
        }
        Ok((buf, w as u32, h as u32, left, top))
    }
}

// ---- a short frame around where the mouse lands ------------------------------------------------------------------

/// Shows a purple frame around a spot on the screen for about half a second (clicks pass through it).
pub fn flash(l: i32, t: i32, r: i32, b: i32) {
    use windows::Win32::Graphics::Gdi::{CombineRgn, CreateRectRgn, CreateSolidBrush, DeleteObject, SetWindowRgn, HBRUSH, RGN_DIFF};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    static CLASS: OnceLock<bool> = OnceLock::new();
    unsafe extern "system" fn proc(h: HWND, m: u32, w: WPARAM, l: LPARAM) -> windows::Win32::Foundation::LRESULT {
        DefWindowProcW(h, m, w, l)
    }
    let name = wide("NekoAssistantSpot");
    let Ok(inst) = (unsafe { GetModuleHandleW(None) }) else { return };
    let registered = *CLASS.get_or_init(|| unsafe {
        // the frame's color, as Windows writes colors (blue, green, red from the high byte down)
        let brush: HBRUSH = CreateSolidBrush(windows::Win32::Foundation::COLORREF(0x00FF7CB0));
        let wc = WNDCLASSW { lpfnWndProc: Some(proc), hInstance: inst.into(), lpszClassName: PCWSTR(name.as_ptr()), hbrBackground: brush, ..Default::default() };
        RegisterClassW(&wc) != 0
    });
    if !registered {
        return;
    }
    let (m, th) = (6, 4);
    let (x, y, w, h) = (l - m, t - m, (r - l) + 2 * m, (b - t) + 2 * m);
    unsafe {
        let ex = WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
        let Ok(win) = CreateWindowExW(ex, PCWSTR(name.as_ptr()), PCWSTR::null(), WS_POPUP, x, y, w, h, None, None, Some(inst.into()), None) else { return };
        let _ = SetLayeredWindowAttributes(win, windows::Win32::Foundation::COLORREF(0), 235, LWA_ALPHA);
        // only the frame is left of the window
        let outer = CreateRectRgn(0, 0, w, h);
        let inner = CreateRectRgn(th, th, w - th, h - th);
        CombineRgn(Some(outer), Some(outer), Some(inner), RGN_DIFF);
        let _ = DeleteObject(inner.into());
        SetWindowRgn(win, Some(outer), true);
        let _ = ShowWindow(win, SW_SHOWNOACTIVATE);
        let end = Instant::now() + Duration::from_millis(450);
        let mut msg = MSG::default();
        while Instant::now() < end {
            while PeekMessageW(&mut msg, Some(win), 0, 0, PM_REMOVE).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            std::thread::sleep(Duration::from_millis(15));
        }
        let _ = DestroyWindow(win);
    }
}

// ---- keyboard and mouse -------------------------------------------------------------------------------------------

fn send(strokes: &[Stroke]) {
    let inputs: Vec<INPUT> = strokes
        .iter()
        .map(|s| {
            let (vk, scan, flags) = match *s {
                Stroke::Vk(vk, down) => {
                    // arrows, Home, End, Delete and the like are "extended" keys, or they act as the number pad
                    let ext = matches!(vk, 0x21..=0x28 | 0x2D | 0x2E | 0x5B | 0x5C | 0x6F | 0x90);
                    let mut f = if down { KEYBD_EVENT_FLAGS(0) } else { KEYEVENTF_KEYUP };
                    if ext {
                        f |= KEYEVENTF_EXTENDEDKEY;
                    }
                    (VIRTUAL_KEY(vk), 0u16, f)
                }
                Stroke::Unit(u, down) => (VIRTUAL_KEY(0), u, if down { KEYEVENTF_UNICODE } else { KEYEVENTF_UNICODE | KEYEVENTF_KEYUP }),
            };
            INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: vk, wScan: scan, dwFlags: flags, time: 0, dwExtraInfo: 0 } } }
        })
        .collect();
    // in small groups, so a long text does not overflow the program's input queue
    for chunk in inputs.chunks(64) {
        unsafe { SendInput(chunk, std::mem::size_of::<INPUT>() as i32) };
        std::thread::sleep(Duration::from_millis(8));
    }
}

fn mouse_input(x: i32, y: i32, flags: MOUSE_EVENT_FLAGS, data: i32) -> INPUT {
    let (vl, vt, vw, vh) = unsafe { (GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN), GetSystemMetrics(SM_CXVIRTUALSCREEN).max(2), GetSystemMetrics(SM_CYVIRTUALSCREEN).max(2)) };
    // absolute points are 0..65535 across all monitors
    let nx = ((x - vl) as i64 * 65535 / (vw - 1) as i64) as i32;
    let ny = ((y - vt) as i64 * 65535 / (vh - 1) as i64) as i32;
    INPUT { r#type: INPUT_MOUSE, Anonymous: INPUT_0 { mi: MOUSEINPUT { dx: nx, dy: ny, mouseData: data as u32, dwFlags: flags | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, time: 0, dwExtraInfo: 0 } } }
}

fn send_mouse(inputs: &[INPUT]) {
    for i in inputs {
        unsafe { SendInput(std::slice::from_ref(i), std::mem::size_of::<INPUT>() as i32) };
        std::thread::sleep(Duration::from_millis(12));
    }
}

pub fn mouse(action: &str, x: i32, y: i32, to: Option<(i32, i32)>, dy: i32) -> Result<()> {
    let mv = |x, y| mouse_input(x, y, MOUSEEVENTF_MOVE, 0);
    let (down, up) = if action == "right" { (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP) } else { (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP) };
    match action {
        "move" => send_mouse(&[mv(x, y)]),
        "click" | "right" => send_mouse(&[mv(x, y), mouse_input(x, y, down, 0), mouse_input(x, y, up, 0)]),
        "double" => send_mouse(&[mv(x, y), mouse_input(x, y, down, 0), mouse_input(x, y, up, 0), mouse_input(x, y, down, 0), mouse_input(x, y, up, 0)]),
        "drag" => {
            let (x2, y2) = to.ok_or("drag needs where to (x2, y2)")?;
            let mut v = vec![mv(x, y), mouse_input(x, y, MOUSEEVENTF_LEFTDOWN, 0)];
            // in steps, so the program sees the move
            for i in 1..=12 {
                v.push(mv(x + (x2 - x) * i / 12, y + (y2 - y) * i / 12));
            }
            v.push(mouse_input(x2, y2, MOUSEEVENTF_LEFTUP, 0));
            send_mouse(&v);
        }
        // a notch is 120; down is negative for Windows
        "scroll" => send_mouse(&[mv(x, y), mouse_input(x, y, MOUSEEVENTF_WHEEL, -dy.clamp(-30, 30) * 120)]),
        other => return Err(format!("unknown mouse action {other}")),
    }
    Ok(())
}

// ---- UI Automation, on a thread of its own that keeps the numbered elements ---------------------------------------

struct Uia {
    auto: IUIAutomation,
    refs: Vec<IUIAutomationElement>,
    window: HWND,
}
type Job = Box<dyn FnOnce(&mut Option<Uia>) + Send>;

fn worker() -> mpsc::Sender<Job> {
    let (tx, rx) = mpsc::channel::<Job>();
    std::thread::Builder::new()
        .name("assistant-uia".into())
        .spawn(move || {
            com();
            let mut st: Option<Uia> = None;
            for job in rx {
                job(&mut st);
            }
        })
        .ok();
    tx
}

/// Runs on the UI Automation thread. A program that does not answer holds that thread, so after 20 s a new one
/// takes its place (the numbers from the last read are gone then).
fn on_uia<T: Send + 'static>(f: impl FnOnce(&mut Uia) -> Result<T> + Send + 'static) -> Result<T> {
    static TX: OnceLock<Mutex<mpsc::Sender<Job>>> = OnceLock::new();
    let tx = TX.get_or_init(|| Mutex::new(worker()));
    let (rtx, rrx) = mpsc::channel();
    let job: Job = Box::new(move |st| {
        if st.is_none() {
            match unsafe { CoCreateInstance::<_, IUIAutomation>(&CUIAutomation, None, CLSCTX_INPROC_SERVER) } {
                Ok(auto) => *st = Some(Uia { auto, refs: Vec::new(), window: HWND::default() }),
                Err(e) => {
                    let _ = rtx.send(Err(er(e)));
                    return;
                }
            }
        }
        if let Some(u) = st.as_mut() {
            let _ = rtx.send(f(u));
        }
    });
    tx.lock().map_err(|e| e.to_string())?.send(job).map_err(|e| e.to_string())?;
    match rrx.recv_timeout(Duration::from_secs(20)) {
        Ok(r) => r,
        Err(_) => {
            if let Ok(mut t) = tx.lock() {
                *t = worker();
            }
            crate::elog!("assistant: a program did not answer UI Automation for 20 s");
            Err("the program did not answer (it may be busy or waiting on a dialog); read it again in a moment".into())
        }
    }
}

fn bstr(r: windows::core::Result<windows::core::BSTR>) -> String {
    r.map(|b| b.to_string()).unwrap_or_default()
}

fn el_rect(e: &IUIAutomationElement) -> RECT {
    unsafe { e.CurrentBoundingRectangle() }.unwrap_or_default()
}

fn el_value(e: &IUIAutomationElement) -> Option<String> {
    let v: IUIAutomationValuePattern = unsafe { e.GetCurrentPatternAs(UIA_ValuePatternId) }.ok()?;
    Some(bstr(unsafe { v.CurrentValue() }))
}

fn el_facts(u: &Uia, e: &IUIAutomationElement) -> Value {
    unsafe {
        let role = role_name(e.CurrentControlType().map(|c| c.0).unwrap_or(0));
        let password = e.CurrentIsPassword().map(|b| b.as_bool()).unwrap_or(false);
        let r = el_rect(e);
        let pid = e.CurrentProcessId().unwrap_or(0) as u32;
        let mut top = e.CurrentNativeWindowHandle().unwrap_or_default();
        if top.0.is_null() {
            top = u.window;
        }
        let root = GetAncestor(top, GA_ROOT);
        let root = if root.0.is_null() { top } else { root };
        json!({
            "label": bstr(e.CurrentName()),
            "role": role,
            "password": password,
            "enabled": e.CurrentIsEnabled().map(|b| b.as_bool()).unwrap_or(true),
            "rect": [r.left, r.top, r.right, r.bottom],
            "program": exe_of_pid(pid),
            "title": title_of(root),
            "own": pid == std::process::id(),
        })
    }
}

/// `find`: only the elements whose name or value has these words (a long chat or list is read in parts).
pub fn ui_tree(window: i64, max: usize, find: Option<String>) -> Result<Value> {
    let find = find.map(|f| f.trim().to_lowercase()).filter(|f| !f.is_empty());
    let h = hwnd(window);
    if !unsafe { IsWindow(Some(h)) }.as_bool() {
        return Err("that window is gone: list the windows again".into());
    }
    if pid_of(h) == std::process::id() {
        return Err("that is this app's own window: use the app's tools for it".into());
    }
    on_uia(move |u| unsafe {
        let h = hwnd(window);
        let root = u.auto.ElementFromHandle(h).map_err(er)?;
        let walker = u.auto.ControlViewWalker().map_err(er)?;
        u.refs.clear();
        u.window = h;
        let mut lines = Vec::new();
        let end = Instant::now() + Duration::from_secs(8);
        let mut cut = false;
        // depth-first, without recursion: (element, depth shown)
        let mut stack: Vec<(IUIAutomationElement, usize, u32)> = Vec::new();
        if let Ok(c) = walker.GetFirstChildElement(&root) {
            stack.push((c, 0, 0));
        }
        while let Some((e, depth, level)) = stack.pop() {
            if let Ok(next) = walker.GetNextSiblingElement(&e) {
                stack.push((next, depth, level));
            }
            if u.refs.len() >= max || Instant::now() > end {
                cut = true;
                break;
            }
            let offscreen = e.CurrentIsOffscreen().map(|b| b.as_bool()).unwrap_or(false);
            let role = role_name(e.CurrentControlType().map(|c| c.0).unwrap_or(0));
            let name: String = bstr(e.CurrentName()).chars().take(120).collect();
            let shown = !offscreen && (!name.trim().is_empty() || actionable(role)) && !matches!(role, "scrollbar" | "thumb" | "separator" | "titlebar");
            let child_depth = if shown { depth + 1 } else { depth };
            let wanted = match &find {
                None => true,
                Some(f) => name.to_lowercase().contains(f.as_str()) || (matches!(role, "edit" | "combobox" | "document") && el_value(&e).is_some_and(|v| v.to_lowercase().contains(f.as_str()))),
            };
            let depth = if find.is_some() { 0 } else { depth };
            if shown && wanted {
                let n = u.refs.len() + 1;
                let mut line = format!("{}[{n}] {role}", "  ".repeat(depth.min(12)));
                if !name.trim().is_empty() {
                    line.push_str(&format!(" \"{}\"", name.replace('\n', " ")));
                }
                let password = e.CurrentIsPassword().map(|b| b.as_bool()).unwrap_or(false);
                if password {
                    line.push_str(" (password)");
                } else if matches!(role, "edit" | "combobox" | "document" | "slider" | "spinner") {
                    if let Some(v) = el_value(&e) {
                        let v: String = v.chars().take(160).collect();
                        if !v.is_empty() && v != name {
                            line.push_str(&format!(" = \"{}\"", v.replace('\n', "⏎")));
                        }
                    }
                }
                if let Ok(t) = e.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId) {
                    if t.CurrentToggleState().map(|s| s == ToggleState_On).unwrap_or(false) {
                        line.push_str(" (on)");
                    }
                }
                if !e.CurrentIsEnabled().map(|b| b.as_bool()).unwrap_or(true) {
                    line.push_str(" (disabled)");
                }
                lines.push(line);
                u.refs.push(e.clone());
            }
            if child_depth < 30 {
                if let Ok(c) = walker.GetFirstChildElement(&e) {
                    stack.push((c, child_depth, level + 1));
                }
            }
        }
        Ok(json!({ "window": facts_of(h), "count": u.refs.len(), "cut": cut, "text": lines.join("\n") }))
    })
}

/// The windows shown now (not this app's own) and the one in front, for the watching: (id, title, program, minimized).
pub fn snapshot() -> (Vec<(i64, String, String, bool)>, i64) {
    let own = std::process::id();
    let fg = unsafe { GetForegroundWindow() };
    let list = crate::capture::open_windows()
        .into_iter()
        .filter(|(_, h)| pid_of(HWND(*h as *mut _)) != own)
        .map(|(w, h)| (h as i64, w.title, w.exe, w.minimized))
        .collect();
    (list, fg.0 as isize as i64)
}

/// The elements of a window whose name or value has the text (at most 5, as role "name"), without touching the
/// numbers the last ui_tree gave; a password box's value is never read.
pub fn ui_has(window: i64, text: &str) -> Result<Vec<String>> {
    let f = text.trim().to_lowercase();
    if f.is_empty() {
        return Err("give text".into());
    }
    let h = hwnd(window);
    if !unsafe { IsWindow(Some(h)) }.as_bool() {
        return Err("that window is gone: list the windows again".into());
    }
    if pid_of(h) == std::process::id() {
        return Err("that is this app's own window: use the app's tools for it".into());
    }
    on_uia(move |u| unsafe {
        let root = u.auto.ElementFromHandle(hwnd(window)).map_err(er)?;
        let walker = u.auto.ControlViewWalker().map_err(er)?;
        let end = Instant::now() + Duration::from_secs(4);
        let mut found = Vec::new();
        let mut stack: Vec<(IUIAutomationElement, u32)> = Vec::new();
        if let Ok(c) = walker.GetFirstChildElement(&root) {
            stack.push((c, 0));
        }
        while let Some((e, level)) = stack.pop() {
            if found.len() >= 5 || Instant::now() > end {
                break;
            }
            if let Ok(next) = walker.GetNextSiblingElement(&e) {
                stack.push((next, level));
            }
            if !e.CurrentIsOffscreen().map(|b| b.as_bool()).unwrap_or(false) {
                let name = bstr(e.CurrentName());
                let password = e.CurrentIsPassword().map(|b| b.as_bool()).unwrap_or(false);
                if name.to_lowercase().contains(&f) || (!password && el_value(&e).is_some_and(|v| v.to_lowercase().contains(&f))) {
                    let role = role_name(e.CurrentControlType().map(|c| c.0).unwrap_or(0));
                    let name: String = name.chars().take(100).collect();
                    found.push(format!("{role} \"{}\"", name.replace('\n', " ")));
                }
            }
            if level < 30 {
                if let Ok(c) = walker.GetFirstChildElement(&e) {
                    stack.push((c, level + 1));
                }
            }
        }
        Ok(found)
    })
}

pub fn ui_facts(id: usize) -> Result<Value> {
    on_uia(move |u| {
        let e = u.refs.get(id.wrapping_sub(1)).cloned().ok_or("no element with that number: read the window again (ui_tree)")?;
        Ok(el_facts(u, &e))
    })
}

pub fn last_window_facts() -> Result<Value> {
    on_uia(|u| {
        if u.window.0.is_null() || !unsafe { IsWindow(Some(u.window)) }.as_bool() {
            return Err("read a window first (ui_tree)".to_string());
        }
        let mut f = facts_of(u.window);
        f["label"] = json!("");
        f["role"] = json!("window");
        Ok(f)
    })
}

fn center(r: &RECT) -> (i32, i32) {
    ((r.left + r.right) / 2, (r.top + r.bottom) / 2)
}

/// Is the element (or one inside it) what the mouse would hit at its middle?
fn hit_is(u: &Uia, e: &IUIAutomationElement) -> bool {
    unsafe {
        let r = el_rect(e);
        if r.right <= r.left || r.bottom <= r.top {
            return false;
        }
        let (x, y) = center(&r);
        let Ok(hit) = u.auto.ElementFromPoint(POINT { x, y }) else { return false };
        let Ok(walker) = u.auto.RawViewWalker() else { return false };
        let mut cur = Some(hit);
        for _ in 0..6 {
            let Some(c) = cur else { break };
            if u.auto.CompareElements(&c, e).map(|b| b.as_bool()).unwrap_or(false) {
                return true;
            }
            cur = walker.GetParentElement(&c).ok();
        }
        false
    }
}

/// Where the mouse pointer is.
pub fn cursor() -> (i32, i32) {
    let mut p = POINT::default();
    let _ = unsafe { GetCursorPos(&mut p) };
    (p.x, p.y)
}

/// The program an instant command goes to: the window in front, or, when that is this app (the person typed or spoke
/// here), the next one down that is not minimized.
/// The monitors (left, top, right, bottom), as Windows lists them, and which one has the program in front.
pub fn monitors() -> (Vec<(i32, i32, i32, i32)>, Option<usize>) {
    use windows::Win32::Graphics::Gdi::{EnumDisplayMonitors, GetMonitorInfoW, MonitorFromWindow, HDC, HMONITOR, MONITORINFO, MONITOR_DEFAULTTONEAREST};
    unsafe extern "system" fn each(m: HMONITOR, _: HDC, _: *mut RECT, data: LPARAM) -> BOOL {
        let list = &mut *(data.0 as *mut Vec<(i32, i32, i32, i32)>);
        let mut info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
        if GetMonitorInfoW(m, &mut info).as_bool() {
            let r = info.rcMonitor;
            list.push((r.left, r.top, r.right, r.bottom));
        }
        BOOL(1)
    }
    let mut list: Vec<(i32, i32, i32, i32)> = Vec::new();
    unsafe {
        let _ = EnumDisplayMonitors(None, None, Some(each), LPARAM(&mut list as *mut _ as isize));
    }
    let front = front_facts().ok().and_then(|f| f["id"].as_i64()).and_then(|id| unsafe {
        let m = MonitorFromWindow(HWND(id as isize as *mut _), MONITOR_DEFAULTTONEAREST);
        let mut info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
        if !GetMonitorInfoW(m, &mut info).as_bool() {
            return None;
        }
        let r = info.rcMonitor;
        list.iter().position(|x| *x == (r.left, r.top, r.right, r.bottom))
    });
    (list, front)
}

pub fn front_facts() -> Result<Value> {
    let fg = unsafe { GetForegroundWindow() };
    if !fg.0.is_null() && pid_of(fg) != std::process::id() {
        return Ok(facts_of(fg));
    }
    crate::capture::open_windows()
        .into_iter()
        .map(|(w, h)| (w, HWND(h as *mut _)))
        .find(|(w, h)| !w.minimized && pid_of(*h) != std::process::id())
        .map(|(_, h)| facts_of(h))
        .ok_or_else(|| "no other program's window is open".into())
}

/// The box that has the keyboard (its rectangle) in the window read last with ui_tree (`front`, or none read: the
/// window in front), else that window's own rectangle; None when there is no such window.
pub fn focus_rect(front: bool) -> Option<(i32, i32, i32, i32)> {
    let fw = front_facts().ok().and_then(|f| f["id"].as_i64()).unwrap_or(0) as isize;
    let r = on_uia(move |u| {
        let target = if front || u.window.0.is_null() { fw } else { u.window.0 as isize };
        if target == 0 {
            return Ok(None);
        }
        let w = HWND(target as *mut _);
        let own = std::process::id();
        unsafe {
            if let Ok(e) = u.auto.GetFocusedElement() {
                let pid = e.CurrentProcessId().unwrap_or(0) as u32;
                let r = el_rect(&e);
                if pid != own && pid == pid_of(w) && r.right > r.left && r.bottom > r.top {
                    return Ok(Some(r));
                }
            }
            let mut r = RECT::default();
            Ok(GetWindowRect(w, &mut r).ok().map(|_| r))
        }
    });
    r.ok().flatten().map(|r| (r.left, r.top, r.right, r.bottom))
}

/// Keys or text sent to a window, brought to the front first.
pub fn press_in(id: i64, keys: &str, text: &str) -> Result<()> {
    let h = hwnd(id);
    if !unsafe { IsWindow(Some(h)) }.as_bool() {
        return Err("that window is gone".into());
    }
    if unsafe { GetForegroundWindow() } != h {
        bring_front(h);
    }
    if !keys.is_empty() {
        send(&key_strokes(keys)?);
    }
    if !text.is_empty() {
        send(&text_strokes(text));
    }
    Ok(())
}

/// `bg` (Skydive): the element's own action first (a button's Invoke, a box's value), with the window left where it
/// is and the mouse untouched; the mouse and keys (and the window brought up) only when it has none.
pub fn ui_act(id: Option<usize>, action: &str, text: &str, keys: &str, replace: bool, bg: bool) -> Result<Value> {
    let (action, text, keys) = (action.to_string(), text.to_string(), keys.to_string());
    let (act2, text2) = (action.clone(), text.clone());
    // the element is found and checked on the UI Automation thread; the mouse and keys are sent from here, so a
    // program busy with a dialog does not hold that thread
    let plan = on_uia(move |u| -> Result<(String, Option<RECT>, isize)> {
        let win = u.window.0 as isize;
        let Some(i) = id else { return Ok(("keys".into(), None, win)) };
        let e = u.refs.get(i.wrapping_sub(1)).cloned().ok_or("no element with that number: read the window again (ui_tree)")?;
        unsafe {
            if e.CurrentIsPassword().map(|b| b.as_bool()).unwrap_or(false) {
                return Err("that is a password box: the Assistant never types there".into());
            }
            let r = el_rect(&e);
            if bg {
                if let Some(how) = quiet_act(&e, &act2, &text2, replace) {
                    return Ok((how, Some(r), win));
                }
            }
            // in front first, so the check of what the mouse would hit sees this window
            if !u.window.0.is_null() && GetForegroundWindow() != u.window {
                bring_front(u.window);
            }
            match act2.as_str() {
                "click" => {
                    if hit_is(u, &e) {
                        return Ok(("mouse".into(), Some(r), win));
                    }
                    // scrolled away in a list: into sight first, then the mouse as usual
                    if let Ok(p) = e.GetCurrentPatternAs::<IUIAutomationScrollItemPattern>(UIA_ScrollItemPatternId) {
                        if p.ScrollIntoView().is_ok() {
                            std::thread::sleep(Duration::from_millis(150));
                            if hit_is(u, &e) {
                                return Ok(("mouse".into(), Some(el_rect(&e)), win));
                            }
                        }
                    }
                    // hidden or covered: the element's own action, like a screen reader does
                    if let Ok(p) = e.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) {
                        p.Invoke().map_err(er)?;
                        return Ok(("invoked".into(), Some(r), win));
                    }
                    if let Ok(p) = e.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId) {
                        p.Toggle().map_err(er)?;
                        return Ok(("toggled".into(), Some(r), win));
                    }
                    if let Ok(p) = e.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId) {
                        p.Select().map_err(er)?;
                        return Ok(("selected".into(), Some(r), win));
                    }
                    if let Ok(p) = e.GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(UIA_ExpandCollapsePatternId) {
                        p.Expand().map_err(er)?;
                        return Ok(("expanded".into(), Some(r), win));
                    }
                    // programs that speak the old accessibility (Qt's Telegram, many others): their default action
                    if let Ok(p) = e.GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(UIA_LegacyIAccessiblePatternId) {
                        if !bstr(p.CurrentDefaultAction()).trim().is_empty() && p.DoDefaultAction().is_ok() {
                            return Ok(("invoked".into(), Some(r), win));
                        }
                    }
                    Ok(("mouse".into(), Some(r), win))
                }
                "type" if replace => {
                    if let Ok(v) = e.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) {
                        if !v.CurrentIsReadOnly().map(|b| b.as_bool()).unwrap_or(true) && v.SetValue(&windows::core::BSTR::from(text2.as_str())).is_ok() {
                            return Ok(("set".into(), Some(r), win));
                        }
                    }
                    let _ = e.SetFocus();
                    Ok(("focus-replace".into(), Some(r), win))
                }
                _ => {
                    let _ = e.SetFocus();
                    Ok(("focused".into(), Some(r), win))
                }
            }
        }
    })?;
    let (how, rect, win) = plan;
    let win = HWND(win as *mut _);
    let own = pid_of(win) == std::process::id();
    // done by the element itself in Skydive: the window stays where it is
    let quiet = bg && how.starts_with("bg-");
    if !quiet && !win.0.is_null() && unsafe { GetForegroundWindow() } != win {
        bring_front(win);
    }
    if let Some(r) = rect.filter(|r| !own && r.right > r.left) {
        if matches!(how.as_str(), "mouse" | "invoked" | "toggled" | "selected" | "expanded" | "bg-invoked" | "bg-toggled" | "bg-selected" | "bg-expanded") {
            super::spot(r.left, r.top, r.right, r.bottom, "click");
        } else if action == "type" {
            super::spot(r.left, r.top, r.right, r.bottom, "type");
        }
    }
    match (action.as_str(), how.as_str()) {
        ("click", "mouse") => {
            let r = rect.unwrap_or_default();
            if r.right <= r.left {
                return Err("that element is not on the screen now (the window changed, or it is scrolled away): read the window again with ui_tree, or scroll to it".into());
            }
            let (x, y) = center(&r);
            mouse("click", x, y, None, 0)?;
        }
        ("type", _) if how != "set" && how != "bg-set" => {
            if how == "focus-replace" {
                send(&key_strokes("Ctrl+A")?);
            }
            send(&text_strokes(&text));
        }
        ("key", _) => send(&key_strokes(&keys)?),
        _ => {}
    }
    Ok(json!({ "done": action, "how": how }))
}

/// Skydive: an element pressed or filled by its own action, as a screen reader does, with no mouse and no window
/// brought up ("bg-…"); None when it has no such action (or it failed): then the usual way.
fn quiet_act(e: &IUIAutomationElement, action: &str, text: &str, replace: bool) -> Option<String> {
    unsafe {
        match action {
            "click" => {
                if let Ok(p) = e.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) {
                    if p.Invoke().is_ok() {
                        return Some("bg-invoked".into());
                    }
                }
                if let Ok(p) = e.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId) {
                    if p.Toggle().is_ok() {
                        return Some("bg-toggled".into());
                    }
                }
                if let Ok(p) = e.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId) {
                    if p.Select().is_ok() {
                        return Some("bg-selected".into());
                    }
                }
                if let Ok(p) = e.GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(UIA_ExpandCollapsePatternId) {
                    if p.Expand().is_ok() {
                        return Some("bg-expanded".into());
                    }
                }
                if let Ok(p) = e.GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(UIA_LegacyIAccessiblePatternId) {
                    if !bstr(p.CurrentDefaultAction()).trim().is_empty() && p.DoDefaultAction().is_ok() {
                        return Some("bg-invoked".into());
                    }
                }
                None
            }
            // only in place of what is there, and only without Enter: Enter has to reach the program as a key
            "type" if replace && !text.contains('\n') => {
                let v = e.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId).ok()?;
                if v.CurrentIsReadOnly().map(|b| b.as_bool()).unwrap_or(true) {
                    return None;
                }
                v.SetValue(&windows::core::BSTR::from(text)).ok().map(|_| "bg-set".into())
            }
            _ => None,
        }
    }
}

pub fn point_facts(x: i32, y: i32) -> Result<Value> {
    let h = unsafe { WindowFromPoint(POINT { x, y }) };
    let root = unsafe { GetAncestor(h, GA_ROOT) };
    let root = if root.0.is_null() { h } else { root };
    let mut f = facts_of(root);
    let el = on_uia(move |u| unsafe {
        let e = u.auto.ElementFromPoint(POINT { x, y }).map_err(er)?;
        Ok((bstr(e.CurrentName()), role_name(e.CurrentControlType().map(|c| c.0).unwrap_or(0)).to_string()))
    });
    let (label, role) = el.unwrap_or_default();
    f["label"] = json!(label.chars().take(120).collect::<String>());
    f["role"] = json!(role);
    Ok(f)
}

// ---- clipboard, processes, the computer ---------------------------------------------------------------------------

pub fn clipboard_get() -> Result<String> {
    clipboard_win::get_clipboard_string().map_err(|e| format!("the clipboard has no text ({e})"))
}

pub fn clipboard_set(t: &str) -> Result<()> {
    clipboard_win::set_clipboard_string(t).map_err(|e| e.to_string())
}

/// Files on the clipboard as Explorer's Copy puts them: Ctrl+V in a chat or a mail attaches them, in a folder copies.
pub fn clipboard_files(paths: &[String]) -> Result<()> {
    let _c = clipboard_win::Clipboard::new_attempts(10).map_err(|e| e.to_string())?;
    clipboard_win::raw::empty().map_err(|e| e.to_string())?;
    clipboard_win::raw::set_file_list(paths).map_err(|e| e.to_string())
}

struct Proc {
    pid: u32,
    name: String,
}

fn all_processes() -> Vec<Proc> {
    use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
    let mut out = Vec::new();
    unsafe {
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else { return out };
        let mut e = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        let mut ok = Process32FirstW(snap, &mut e).is_ok();
        while ok {
            let n = e.szExeFile.iter().position(|&c| c == 0).unwrap_or(e.szExeFile.len());
            out.push(Proc { pid: e.th32ProcessID, name: String::from_utf16_lossy(&e.szExeFile[..n]) });
            ok = Process32NextW(snap, &mut e).is_ok();
        }
        let _ = CloseHandle(snap);
    }
    out
}

fn memory_of(pid: u32) -> u64 {
    use windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
    unsafe {
        let Ok(p) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else { return 0 };
        let mut c = PROCESS_MEMORY_COUNTERS { cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32, ..Default::default() };
        let ok = GetProcessMemoryInfo(p, &mut c, c.cb).is_ok();
        let _ = CloseHandle(p);
        if ok {
            c.WorkingSetSize as u64
        } else {
            0
        }
    }
}

pub fn processes() -> Result<Value> {
    let mut by: std::collections::BTreeMap<String, (u32, u64)> = Default::default();
    let all = all_processes();
    for p in &all {
        let e = by.entry(p.name.clone()).or_default();
        e.0 += 1;
        e.1 += memory_of(p.pid);
    }
    let mut v: Vec<(String, u32, u64)> = by.into_iter().map(|(n, (c, m))| (n, c, m)).collect();
    v.sort_by_key(|x| std::cmp::Reverse(x.2));
    let total = v.len();
    let list: Vec<Value> = v.into_iter().take(60).map(|(n, c, m)| json!({ "name": n, "count": c, "memoryMb": m / (1024 * 1024) })).collect();
    Ok(json!({ "programs": list, "kinds": total, "processes": all.len() }))
}

fn windows_of(pid: u32) -> Vec<HWND> {
    unsafe extern "system" fn each(h: HWND, l: LPARAM) -> BOOL {
        let v = &mut *(l.0 as *mut (u32, Vec<HWND>));
        if pid_of(h) == v.0 && IsWindowVisible(h).as_bool() && GetWindow(h, GW_OWNER).map(|o| o.0.is_null()).unwrap_or(true) {
            v.1.push(h);
        }
        BOOL(1)
    }
    let mut v: (u32, Vec<HWND>) = (pid, Vec::new());
    unsafe {
        let _ = EnumWindows(Some(each), LPARAM(&mut v as *mut _ as isize));
    }
    v.1
}

pub fn process_stop(name: &str, force: bool) -> Result<Value> {
    use windows::Win32::System::Threading::{TerminateProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE};
    let me = std::process::id();
    let targets: Vec<Proc> = all_processes().into_iter().filter(|p| p.name.eq_ignore_ascii_case(name) && p.pid != me).collect();
    if targets.is_empty() {
        return Err(format!("{name} is not running"));
    }
    let mut asked = 0;
    for p in &targets {
        for h in windows_of(p.pid) {
            unsafe {
                let _ = PostMessageW(Some(h), WM_CLOSE, WPARAM(0), LPARAM(0));
            }
            asked += 1;
        }
    }
    let alive = |pid: u32| unsafe {
        match OpenProcess(PROCESS_SYNCHRONIZE, false, pid) {
            Ok(h) => {
                let r = WaitForSingleObject(h, 0);
                let _ = CloseHandle(h);
                r.0 != 0
            }
            Err(_) => false,
        }
    };
    let end = Instant::now() + Duration::from_secs(5);
    while asked > 0 && Instant::now() < end && targets.iter().any(|p| alive(p.pid)) {
        std::thread::sleep(Duration::from_millis(200));
    }
    let (mut closed, mut ended, mut waiting) = (0, 0, 0);
    for p in &targets {
        if !alive(p.pid) {
            closed += 1;
            continue;
        }
        let has_windows = !windows_of(p.pid).is_empty();
        if has_windows && !force {
            waiting += 1;
            continue;
        }
        unsafe {
            if let Ok(h) = OpenProcess(PROCESS_TERMINATE, false, p.pid) {
                if TerminateProcess(h, 1).is_ok() {
                    ended += 1;
                }
                let _ = CloseHandle(h);
            }
        }
    }
    Ok(json!({ "closed": closed, "ended": ended, "stillOpen": waiting, "note": if waiting > 0 { "some windows are still open: the program may be asking about unsaved work" } else { "" } }))
}

fn reg_string(key: &str, name: &str) -> String {
    use windows::Win32::System::Registry::{RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ};
    let (k, n) = (wide(key), wide(name));
    let mut buf = [0u16; 512];
    let mut size = (buf.len() * 2) as u32;
    let r = unsafe { RegGetValueW(HKEY_LOCAL_MACHINE, PCWSTR(k.as_ptr()), PCWSTR(n.as_ptr()), RRF_RT_REG_SZ, None, Some(buf.as_mut_ptr() as *mut _), Some(&mut size)) };
    if r.is_err() {
        return String::new();
    }
    let len = (size as usize / 2).saturating_sub(1).min(buf.len());
    String::from_utf16_lossy(&buf[..len]).trim().to_string()
}

fn disks() -> Vec<Value> {
    use windows::Win32::Storage::FileSystem::{GetDiskFreeSpaceExW, GetDriveTypeW, GetLogicalDrives, GetVolumeInformationW};
    let mut out = Vec::new();
    let mask = unsafe { GetLogicalDrives() };
    for i in 0..26u32 {
        if mask & (1 << i) == 0 {
            continue;
        }
        let letter = (b'A' + i as u8) as char;
        let root = wide(&format!("{letter}:\\"));
        let kind = match unsafe { GetDriveTypeW(PCWSTR(root.as_ptr())) } {
            2 => "removable",
            3 => "disk",
            4 => "network",
            5 => "cd",
            _ => continue,
        };
        let (mut free, mut total) = (0u64, 0u64);
        if unsafe { GetDiskFreeSpaceExW(PCWSTR(root.as_ptr()), None, Some(&mut total), Some(&mut free)) }.is_err() {
            continue;
        }
        let mut label = [0u16; 128];
        let _ = unsafe { GetVolumeInformationW(PCWSTR(root.as_ptr()), Some(&mut label), None, None, None, None) };
        let n = label.iter().position(|&c| c == 0).unwrap_or(0);
        const GB: f64 = 1024.0 * 1024.0 * 1024.0;
        out.push(json!({ "disk": format!("{letter}:"), "label": String::from_utf16_lossy(&label[..n]), "kind": kind, "totalGb": (total as f64 / GB * 10.0).round() / 10.0, "freeGb": (free as f64 / GB * 10.0).round() / 10.0 }));
    }
    out
}

fn graphics() -> Vec<Value> {
    use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE};
    let mut out = Vec::new();
    let Ok(f) = (unsafe { CreateDXGIFactory1::<IDXGIFactory1>() }) else { return out };
    let mut i = 0;
    while let Ok(a) = unsafe { f.EnumAdapters1(i) } {
        i += 1;
        let Ok(d) = (unsafe { a.GetDesc1() }) else { continue };
        if d.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 != 0 {
            continue;
        }
        let n = d.Description.iter().position(|&c| c == 0).unwrap_or(d.Description.len());
        out.push(json!({ "name": String::from_utf16_lossy(&d.Description[..n]), "memoryGb": ((d.DedicatedVideoMemory as f64) / 1073741824.0 * 10.0).round() / 10.0 }));
    }
    out
}

pub fn system_info() -> Result<Value> {
    use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    let cur = "SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion";
    let build: u32 = reg_string(cur, "CurrentBuild").parse().unwrap_or(0);
    let mut product = reg_string(cur, "ProductName");
    // Windows 11 still names itself Windows 10 there; its build number tells
    if build >= 22000 {
        product = product.replace("Windows 10", "Windows 11");
    }
    let mut m = MEMORYSTATUSEX { dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32, ..Default::default() };
    let _ = unsafe { GlobalMemoryStatusEx(&mut m) };
    const GB: f64 = 1073741824.0;
    let screens = unsafe { GetSystemMetrics(SM_CMONITORS) };
    Ok(json!({
        "windows": format!("{product} {} (build {build})", reg_string(cur, "DisplayVersion")),
        "processor": reg_string("HARDWARE\\DESCRIPTION\\System\\CentralProcessor\\0", "ProcessorNameString"),
        "threads": std::thread::available_parallelism().map(|n| n.get()).unwrap_or(0),
        "memoryGb": (m.ullTotalPhys as f64 / GB * 10.0).round() / 10.0,
        "memoryFreeGb": (m.ullAvailPhys as f64 / GB * 10.0).round() / 10.0,
        "graphics": graphics(),
        "disks": disks(),
        "screens": screens,
        "volume": volume(None, None).ok(),
    }))
}

pub fn volume(level: Option<u32>, mute: Option<bool>) -> Result<Value> {
    use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
    use windows::Win32::Media::Audio::{eMultimedia, eRender, IMMDeviceEnumerator, MMDeviceEnumerator};
    com();
    unsafe {
        let en: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).map_err(er)?;
        let dev = en.GetDefaultAudioEndpoint(eRender, eMultimedia).map_err(|_| "there is no speaker or headphones to play sound on".to_string())?;
        let vol: IAudioEndpointVolume = dev.Activate(CLSCTX_ALL, None).map_err(er)?;
        if let Some(l) = level {
            vol.SetMasterVolumeLevelScalar(l as f32 / 100.0, std::ptr::null()).map_err(er)?;
        }
        if let Some(m) = mute {
            vol.SetMute(m, std::ptr::null()).map_err(er)?;
        }
        let now = vol.GetMasterVolumeLevelScalar().map_err(er)?;
        let muted = vol.GetMute().map(|b| b.as_bool()).unwrap_or(false);
        Ok(json!({ "level": (now * 100.0).round() as u32, "muted": muted }))
    }
}

pub fn notify(owner: isize, title: &str, text: &str) -> Result<()> {
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::Shell::{Shell_NotifyIconW, NIF_ICON, NIF_INFO, NIF_TIP, NIIF_INFO, NIM_ADD, NIM_DELETE, NOTIFYICONDATAW};
    if owner == 0 {
        return Err("the app's window is not there to show it".into());
    }
    fn put<const N: usize>(dst: &mut [u16; N], s: &str) {
        for (d, c) in dst.iter_mut().zip(s.encode_utf16().take(N - 1)) {
            *d = c;
        }
    }
    unsafe {
        let inst = GetModuleHandleW(None).map_err(er)?;
        // the program's own icon (the first in its file), or Windows' plain one
        let icon = LoadIconW(Some(inst.into()), PCWSTR(std::ptr::without_provenance(1))).or_else(|_| LoadIconW(None, IDI_APPLICATION)).map_err(er)?;
        let mut d = NOTIFYICONDATAW { cbSize: std::mem::size_of::<NOTIFYICONDATAW>() as u32, hWnd: HWND(owner as *mut _), uID: 0x4E4B, uFlags: NIF_ICON | NIF_TIP | NIF_INFO, hIcon: icon, dwInfoFlags: NIIF_INFO, ..Default::default() };
        put(&mut d.szTip, "NekoRMedia");
        put(&mut d.szInfoTitle, title);
        put(&mut d.szInfo, text);
        // a notification left from before is taken away first
        let _ = Shell_NotifyIconW(NIM_DELETE, &d);
        if !Shell_NotifyIconW(NIM_ADD, &d).as_bool() {
            return Err("Windows did not show the notification".into());
        }
        // the icon it needs goes away again once the notification has been seen
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(12));
            let d = NOTIFYICONDATAW { cbSize: std::mem::size_of::<NOTIFYICONDATAW>() as u32, hWnd: HWND(owner as *mut _), uID: 0x4E4B, ..Default::default() };
            let _ = Shell_NotifyIconW(NIM_DELETE, &d);
        });
    }
    Ok(())
}
