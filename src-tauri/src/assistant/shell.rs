//! PowerShell for the Assistant: off until the person switches it on in the settings, and even then each command is
//! shown whole and asked about first (the page does that). Runs hidden, for a minute at most, and gives back the start
//! of what it printed. Commands that change Windows' protection are refused whatever was answered.

// the helpers are for Windows (and the tests) only
#![cfg_attr(not(windows), allow(dead_code))]

use super::rules::{judge_pc, PcAct, Verdict};
use serde_json::{json, Value};
use std::io::Read;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

type Result<T> = std::result::Result<T, String>;

/// What a command printed, kept to its start.
pub const MAX_OUT: usize = 12_000;

pub struct Ran {
    pub code: Option<i32>,
    pub out: String,
    pub timed_out: bool,
}

/// Runs a program, kills it when it goes past `limit` (it is ours, started here), and reads what it printed.
pub fn run_with_limit(mut cmd: Command, limit: Duration) -> Result<Ran> {
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("could not start it: {e}"))?;
    // read while it runs, so a long output does not fill the pipe and stop it; into shared buffers, because a
    // program it started may keep the pipe open after it is gone
    let reader = |pipe: Option<Box<dyn Read + Send>>, max: usize| {
        let buf = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let b2 = buf.clone();
        let done = std::thread::spawn(move || {
            let Some(mut p) = pipe else { return };
            let mut chunk = [0u8; 4096];
            while let Ok(n) = p.read(&mut chunk) {
                if n == 0 {
                    break;
                }
                if let Ok(mut b) = b2.lock() {
                    if b.len() < max {
                        b.extend_from_slice(&chunk[..n]);
                    }
                }
            }
        });
        (buf, done)
    };
    let (ob, od) = reader(child.stdout.take().map(|p| Box::new(p) as Box<dyn Read + Send>), 4 * MAX_OUT);
    let (eb, ed) = reader(child.stderr.take().map(|p| Box::new(p) as Box<dyn Read + Send>), MAX_OUT);
    let end = Instant::now() + limit;
    let mut timed_out = false;
    let status = loop {
        if let Some(st) = child.try_wait().map_err(|e| e.to_string())? {
            break Some(st);
        }
        if Instant::now() > end {
            timed_out = true;
            let _ = child.kill();
            let _ = child.wait();
            break None;
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    // a moment for the last of the output, not longer
    let wait = Instant::now() + Duration::from_millis(if timed_out { 200 } else { 1500 });
    while (!od.is_finished() || !ed.is_finished()) && Instant::now() < wait {
        std::thread::sleep(Duration::from_millis(20));
    }
    let out = ob.lock().map(|b| b.clone()).unwrap_or_default();
    let err = eb.lock().map(|b| b.clone()).unwrap_or_default();
    let mut text = String::from_utf8_lossy(&out).into_owned();
    let err = String::from_utf8_lossy(&err);
    if !err.trim().is_empty() {
        text.push_str("\n[errors]\n");
        text.push_str(err.trim());
    }
    Ok(Ran { code: status.and_then(|s| s.code()), out: cut(&text), timed_out })
}

/// The start of a long text, with a note that the rest was left out.
pub fn cut(s: &str) -> String {
    if s.len() <= MAX_OUT {
        return s.to_string();
    }
    let mut end = MAX_OUT;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n[…the rest, {} more characters, was cut]", &s[..end], s[end..].chars().count())
}

/// The command as PowerShell's -EncodedCommand wants it (base64 of UTF-16), so quotes in it stay as they are; output
/// in UTF-8 so Russian names read right.
pub fn encoded(command: &str) -> String {
    use base64::Engine;
    let full = format!("[Console]::OutputEncoding = [Text.Encoding]::UTF8; $ProgressPreference = 'SilentlyContinue'\n{command}");
    let bytes: Vec<u8> = full.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

#[tauri::command]
pub async fn assistant_shell_run(command: String) -> Result<Value> {
    let command = command.trim().to_string();
    if command.is_empty() {
        return Err("no command".into());
    }
    if let Verdict::Never(why) = judge_pc(&PcAct { kind: "shell".into(), text: command.clone(), ..Default::default() }) {
        return Err(format!("not run: the Assistant never does this ({why})"));
    }
    tauri::async_runtime::spawn_blocking(move || run_powershell(&command)).await.map_err(|e| e.to_string())?
}

#[cfg(windows)]
fn run_powershell(command: &str) -> Result<Value> {
    use std::os::windows::process::CommandExt;
    let mut c = Command::new("powershell.exe");
    c.args(["-NoProfile", "-NonInteractive", "-EncodedCommand", &encoded(command)]).current_dir(super::fs::home());
    // CREATE_NO_WINDOW: no black window flashes up
    c.creation_flags(0x0800_0000);
    let r = run_with_limit(c, Duration::from_secs(60))?;
    super::did(&format!("ran PowerShell ({}): {}", r.code.map_or("stopped".into(), |c| c.to_string()), command.lines().next().unwrap_or("")));
    Ok(json!({ "exitCode": r.code, "timedOut": r.timed_out, "output": r.out }))
}

#[cfg(not(windows))]
fn run_powershell(command: &str) -> Result<Value> {
    let _ = (encoded(command), json!(null));
    Err("PowerShell is on Windows only".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn long_output_is_cut_and_slow_commands_stopped() {
        let long = "я".repeat(MAX_OUT);
        let c = cut(&long);
        assert!(c.contains("was cut") && c.len() < long.len() + 100);
        assert_eq!(cut("коротко"), "коротко");
        let e = encoded("Write-Output 'да'");
        assert!(!e.is_empty() && !e.contains(' '));
        #[cfg(unix)]
        {
            let mut c = Command::new("sh");
            c.args(["-c", "echo начало; sleep 5; echo конец"]);
            let t = Instant::now();
            let r = run_with_limit(c, Duration::from_millis(600)).unwrap();
            assert!(r.timed_out && t.elapsed() < Duration::from_secs(3));
            assert!(r.out.contains("начало") && !r.out.contains("конец"));
            let mut c = Command::new("sh");
            c.args(["-c", "echo ok; echo bad 1>&2; exit 3"]);
            let r = run_with_limit(c, Duration::from_secs(5)).unwrap();
            assert_eq!(r.code, Some(3));
            assert!(r.out.contains("ok") && r.out.contains("[errors]\nbad"));
        }
    }
}
