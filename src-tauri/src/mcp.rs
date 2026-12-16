//! The app as an MCP server: a neural network (Claude Desktop, Claude Code, any MCP client) drives the program.
//!
//! Off until it is turned on in the settings. Then it listens on 127.0.0.1 only (default port 47821) and speaks the
//! Model Context Protocol's Streamable HTTP transport at `/mcp`: JSON-RPC in a POST, one JSON answer back. Every request
//! has to carry the key (`Authorization: Bearer …`); a request from a web page (an Origin that is not this computer) is
//! turned away, so a site in a browser cannot reach it.
//!
//! The tools themselves live in the webview (src/mcp/): their list is handed over when the server starts, and a call is
//! sent to the page as the `mcp-call` event and answered with `mcp_result`. Only the window's picture (`screenshot`) is
//! taken here, from WebView2.
//!
//! A client that only starts programs (Claude Desktop's config) runs this same executable with `--mcp`: it then shows
//! no window and passes JSON-RPC lines between its stdin and stdout and the running app (`stdio_bridge`), finding the
//! port and the key in `mcp.json` in the app's data folder.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};

pub const DEFAULT_PORT: u16 = 47821;
const IDENTIFIER: &str = "com.nekovideo.editor";
const PROTOCOLS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_BODY: usize = 64 << 20;
/// how long a tool may take in the page (an export or a dialog the user answers can take a while)
const CALL_TIMEOUT: Duration = Duration::from_secs(900);

/// Runs one tool call and gives its MCP result (`{content: [...], isError}`).
pub type Forward = Arc<dyn Fn(&str, Value) -> Value + Send + Sync>;

pub struct Running {
    pub port: u16,
    stop: Arc<AtomicBool>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    pub running: bool,
    pub port: u16,
    pub token: String,
    pub url: String,
    /// this program, for a client that starts it with `--mcp`
    pub exe: String,
    pub config_path: String,
    pub error: Option<String>,
}

// ------------------------------------------------------------------ the server
pub fn start(port: u16, token: String, tools: Value, instructions: String, forward: Forward) -> Result<Running, String> {
    let l = TcpListener::bind(("127.0.0.1", port)).map_err(|e| format!("127.0.0.1:{port}: {e}"))?;
    let port = l.local_addr().map_err(|e| e.to_string())?.port();
    let stop = Arc::new(AtomicBool::new(false));
    let st = stop.clone();
    let ctx = Arc::new(Ctx { token, tools, instructions, forward });
    std::thread::Builder::new()
        .name("mcp".into())
        .spawn(move || {
            for s in l.incoming() {
                if st.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(s) = s else { continue };
                let ctx = ctx.clone();
                let _ = std::thread::Builder::new().name("mcp-conn".into()).spawn(move || {
                    let _ = serve(s, &ctx);
                });
            }
        })
        .map_err(|e| e.to_string())?;
    Ok(Running { port, stop })
}

impl Running {
    pub fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
        // wakes the accepting thread so it sees the flag
        let _ = TcpStream::connect_timeout(&([127, 0, 0, 1], self.port).into(), Duration::from_millis(300));
    }
}

struct Ctx {
    token: String,
    tools: Value,
    instructions: String,
    forward: Forward,
}

struct Request {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

fn read_request(r: &mut BufReader<TcpStream>) -> std::io::Result<Option<Request>> {
    let mut line = String::new();
    if r.read_line(&mut line)? == 0 {
        return Ok(None);
    }
    let mut parts = line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let path = parts.next().unwrap_or("").to_string();
    let mut headers = HashMap::new();
    let mut size = 0usize;
    loop {
        let mut l = String::new();
        if r.read_line(&mut l)? == 0 {
            return Ok(None);
        }
        size += l.len();
        if size > 64 << 10 {
            return Err(std::io::Error::other("headers too long"));
        }
        let l = l.trim_end();
        if l.is_empty() {
            break;
        }
        if let Some((k, v)) = l.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    let len: usize = headers.get("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
    if len > MAX_BODY {
        return Err(std::io::Error::other("body too large"));
    }
    let mut body = vec![0; len];
    r.read_exact(&mut body)?;
    Ok(Some(Request { method, path, headers, body }))
}

fn respond(s: &mut TcpStream, code: u16, extra: &[(&str, &str)], body: &[u8], keep: bool) -> std::io::Result<()> {
    let reason = match code {
        200 => "OK",
        202 => "Accepted",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        _ => "Error",
    };
    let mut head = format!("HTTP/1.1 {code} {reason}\r\nContent-Length: {}\r\nConnection: {}\r\n", body.len(), if keep { "keep-alive" } else { "close" });
    for (k, v) in extra {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str("\r\n");
    s.write_all(head.as_bytes())?;
    s.write_all(body)?;
    s.flush()
}

/// Only this computer: a page in a browser sends its own Origin, and a renamed host (DNS rebinding) its own Host.
fn local_origin(v: &str) -> bool {
    let v = v.trim_end_matches('/');
    v == "null" || ["http://127.0.0.1", "http://localhost", "https://127.0.0.1", "https://localhost", "http://[::1]"].iter().any(|p| v == *p || v.strip_prefix(p).is_some_and(|rest| rest.starts_with(':')))
}
fn local_host(v: &str) -> bool {
    let h = v.rsplit_once(':').filter(|(_, p)| p.chars().all(|c| c.is_ascii_digit())).map(|(h, _)| h).unwrap_or(v);
    matches!(h, "127.0.0.1" | "localhost" | "[::1]")
}

fn same_key(a: &str, b: &str) -> bool {
    // the same time whatever the first wrong character
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn serve(s: TcpStream, ctx: &Ctx) -> std::io::Result<()> {
    s.set_read_timeout(Some(Duration::from_secs(120)))?;
    let mut w = s.try_clone()?;
    let mut r = BufReader::new(s);
    while let Some(req) = read_request(&mut r)? {
        let keep = !req.headers.get("connection").is_some_and(|v| v.eq_ignore_ascii_case("close"));
        let json_type = [("Content-Type", "application/json")];
        if req.headers.get("origin").is_some_and(|o| !local_origin(o)) || req.headers.get("host").is_some_and(|h| !local_host(h)) {
            respond(&mut w, 403, &json_type, br#"{"error":"only this computer may connect"}"#, false)?;
            return Ok(());
        }
        if req.path.split('?').next() != Some("/mcp") {
            respond(&mut w, 404, &json_type, br#"{"error":"the MCP endpoint is /mcp"}"#, keep)?;
            continue;
        }
        let auth = req.headers.get("authorization").map(|v| v.strip_prefix("Bearer ").unwrap_or(v).trim().to_string()).unwrap_or_default();
        if !same_key(&auth, &ctx.token) {
            respond(&mut w, 401, &[("Content-Type", "application/json"), ("WWW-Authenticate", "Bearer")], br#"{"error":"a wrong or missing key: Authorization: Bearer <key from the app's MCP settings>"}"#, false)?;
            return Ok(());
        }
        match req.method.as_str() {
            "POST" => {
                let out = match serde_json::from_slice::<Value>(&req.body) {
                    Ok(Value::Array(msgs)) => {
                        let outs: Vec<Value> = msgs.into_iter().filter_map(|m| handle(ctx, m)).collect();
                        if outs.is_empty() {
                            None
                        } else {
                            Some(Value::Array(outs))
                        }
                    }
                    Ok(m) => handle(ctx, m),
                    Err(e) => Some(error(Value::Null, -32700, &format!("parse error: {e}"))),
                };
                match out {
                    Some(v) => respond(&mut w, 200, &[("Content-Type", "application/json"), ("Mcp-Session-Id", "nekormedia")], serde_json::to_string(&v).unwrap_or_default().as_bytes(), keep)?,
                    None => respond(&mut w, 202, &[], b"", keep)?,
                }
            }
            // no stream from the server: every answer comes back in its POST
            "GET" => respond(&mut w, 405, &[("Allow", "POST, DELETE")], b"", keep)?,
            "DELETE" => respond(&mut w, 200, &[], b"", keep)?,
            _ => respond(&mut w, 405, &[("Allow", "POST, DELETE")], b"", keep)?,
        }
        if !keep {
            break;
        }
    }
    Ok(())
}

fn error(id: Value, code: i64, msg: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": msg } })
}
fn result(id: Value, r: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": r })
}

/// One JSON-RPC message; None for a notification (no answer)
fn handle(ctx: &Ctx, m: Value) -> Option<Value> {
    let id = m.get("id").cloned();
    let method = m.get("method").and_then(Value::as_str).unwrap_or("");
    let params = m.get("params").cloned().unwrap_or(Value::Null);
    let Some(id) = id else {
        // notifications (initialized, cancelled) and answers to requests this server never makes
        return None;
    };
    if method.is_empty() {
        return Some(error(id, -32600, "invalid request"));
    }
    Some(match method {
        "initialize" => {
            let asked = params.get("protocolVersion").and_then(Value::as_str).unwrap_or("");
            let v = if PROTOCOLS.contains(&asked) { asked } else { PROTOCOLS[0] };
            result(
                id,
                json!({
                    "protocolVersion": v,
                    "capabilities": { "tools": { "listChanged": false } },
                    "serverInfo": { "name": "NekoRMedia", "title": "NekoRMedia", "version": env!("CARGO_PKG_VERSION") },
                    "instructions": ctx.instructions,
                }),
            )
        }
        "ping" => result(id, json!({})),
        "tools/list" => result(id, json!({ "tools": ctx.tools })),
        "tools/call" => {
            let Some(name) = params.get("name").and_then(Value::as_str) else {
                return Some(error(id, -32602, "tools/call needs a name"));
            };
            let known = ctx.tools.as_array().is_some_and(|t| t.iter().any(|t| t.get("name").and_then(Value::as_str) == Some(name)));
            if !known {
                return Some(error(id, -32602, &format!("unknown tool: {name}")));
            }
            let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            result(id, (ctx.forward)(name, args))
        }
        "resources/list" => result(id, json!({ "resources": [] })),
        "prompts/list" => result(id, json!({ "prompts": [] })),
        _ => error(id, -32601, &format!("method not found: {method}")),
    })
}

pub fn text_result(text: &str, is_error: bool) -> Value {
    json!({ "content": [{ "type": "text", "text": text }], "isError": is_error })
}

// ------------------------------------------------------------------ the app's side
static RUNNING: Mutex<Option<Running>> = Mutex::new(None);
static NEXT: AtomicU64 = AtomicU64::new(1);
fn waiting() -> &'static Mutex<HashMap<u64, Sender<Value>>> {
    static W: OnceLock<Mutex<HashMap<u64, Sender<Value>>>> = OnceLock::new();
    W.get_or_init(Default::default)
}

/// The folder `mcp.json` is in: the app's local data folder, found without the app (for `--mcp`).
pub fn data_dir() -> Option<PathBuf> {
    let base = if cfg!(windows) {
        std::env::var_os("LOCALAPPDATA").map(PathBuf::from)
    } else if cfg!(target_os = "macos") {
        std::env::var_os("HOME").map(|h| PathBuf::from(h).join("Library").join("Application Support"))
    } else {
        std::env::var_os("XDG_DATA_HOME").map(PathBuf::from).or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local").join("share")))
    }?;
    Some(base.join(IDENTIFIER))
}
fn config_path() -> Option<PathBuf> {
    data_dir().map(|d| d.join("mcp.json"))
}
fn read_config() -> Value {
    config_path().and_then(|p| std::fs::read(p).ok()).and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null)
}
fn write_config(v: &Value) {
    if let Some(p) = config_path() {
        if let Some(d) = p.parent() {
            let _ = std::fs::create_dir_all(d);
        }
        let _ = std::fs::write(p, serde_json::to_vec_pretty(v).unwrap_or_default());
    }
}

/// 32 hex digits no other program can guess (the standard library's hasher keys are random for each run)
fn random_key() -> String {
    use std::hash::{BuildHasher, Hasher};
    let mut out = String::new();
    for i in 0..2u64 {
        let mut h = std::collections::hash_map::RandomState::new().build_hasher();
        h.write_u64(i);
        h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
        out.push_str(&format!("{:016x}", h.finish()));
    }
    out
}
/// The key kept between runs, so a client set up once keeps working; a new one when asked
fn token(renew: bool) -> String {
    let c = read_config();
    match c.get("token").and_then(Value::as_str) {
        Some(t) if !renew && t.len() >= 32 => t.to_string(),
        _ => random_key(),
    }
}

fn info(running: Option<u16>, port: u16, token: String, error: Option<String>) -> Info {
    let p = running.unwrap_or(port);
    Info {
        running: running.is_some(),
        port: p,
        url: format!("http://127.0.0.1:{p}/mcp"),
        token,
        exe: std::env::current_exe().map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        config_path: config_path().map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        error,
    }
}

fn page_forward(app: tauri::AppHandle) -> Forward {
    Arc::new(move |name: &str, args: Value| {
        if name == "screenshot" {
            return match screenshot(&app) {
                Ok(png) => {
                    use base64::Engine as _;
                    json!({ "content": [{ "type": "image", "data": base64::engine::general_purpose::STANDARD.encode(png), "mimeType": "image/png" }], "isError": false })
                }
                Err(e) => text_result(&format!("no picture of the window: {e}"), true),
            };
        }
        use tauri::Emitter;
        let id = NEXT.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = channel();
        waiting().lock().unwrap().insert(id, tx);
        if let Err(e) = app.emit_to("main", "mcp-call", json!({ "id": id, "name": name, "args": args })) {
            waiting().lock().unwrap().remove(&id);
            return text_result(&format!("the window did not take the call: {e}"), true);
        }
        let out = rx.recv_timeout(CALL_TIMEOUT);
        waiting().lock().unwrap().remove(&id);
        out.unwrap_or_else(|_| text_result("the program did not answer in time", true))
    })
}

#[tauri::command(async)]
pub fn mcp_start(app: tauri::AppHandle, port: Option<u16>, tools: Value, instructions: String) -> Info {
    let port = port.unwrap_or(DEFAULT_PORT);
    let mut g = RUNNING.lock().unwrap();
    if let Some(r) = g.take() {
        r.stop();
    }
    let tok = token(false);
    match start(port, tok.clone(), tools, instructions, page_forward(app)) {
        Ok(r) => {
            let p = r.port;
            *g = Some(r);
            write_config(&json!({ "port": p, "token": tok, "url": format!("http://127.0.0.1:{p}/mcp") }));
            info(Some(p), p, tok, None)
        }
        Err(e) => info(None, port, tok, Some(e)),
    }
}

#[tauri::command(async)]
pub fn mcp_stop() {
    if let Some(r) = RUNNING.lock().unwrap().take() {
        r.stop();
    }
}

/// The key and where to reach it, running or not; `renew` makes a new key (clients have to be given it again)
#[tauri::command(async)]
pub fn mcp_info(renew: Option<bool>) -> Info {
    let tok = token(renew.unwrap_or(false));
    let mut c = read_config();
    if !c.is_object() {
        c = json!({});
    }
    c["token"] = json!(tok);
    write_config(&c);
    let running = RUNNING.lock().unwrap().as_ref().map(|r| r.port);
    let port = running.or_else(|| c.get("port").and_then(Value::as_u64).map(|p| p as u16)).unwrap_or(DEFAULT_PORT);
    info(running, port, tok, None)
}

#[tauri::command(async)]
pub fn mcp_result(id: u64, result: Value) {
    if let Some(tx) = waiting().lock().unwrap().remove(&id) {
        let _ = tx.send(result);
    }
}

// ------------------------------------------------------------------ the window's picture
/// The window's picture for the app's own Assistant (base64 PNG), the same one MCP's `screenshot` gives.
#[tauri::command]
pub async fn mcp_window_shot(app: tauri::AppHandle) -> Result<String, String> {
    use base64::Engine as _;
    let png = tauri::async_runtime::spawn_blocking(move || screenshot(&app)).await.map_err(|e| e.to_string())??;
    Ok(base64::engine::general_purpose::STANDARD.encode(png))
}

#[cfg(windows)]
fn screenshot(app: &tauri::AppHandle) -> Result<Vec<u8>, String> {
    use tauri::Manager;
    let w = app.get_webview_window("main").ok_or("no main window")?;
    let (tx, rx) = channel::<Result<Vec<u8>, String>>();
    w.with_webview(move |pw| unsafe {
        use webview2_com::{CapturePreviewCompletedHandler, Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG};
        use windows::Win32::UI::Shell::SHCreateMemStream;
        let tx2 = tx.clone();
        let run = move || -> Result<(), String> {
            let core = pw.controller().CoreWebView2().map_err(|e| e.to_string())?;
            let stream = SHCreateMemStream(None).ok_or("no memory stream")?;
            let s2 = stream.clone();
            let handler = CapturePreviewCompletedHandler::create(Box::new(move |r| {
                let out = r.map_err(|e| e.to_string()).and_then(|_| read_stream(&s2));
                let _ = tx2.send(out);
                Ok(())
            }));
            core.CapturePreview(COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG, &stream, &handler).map_err(|e| e.to_string())
        };
        if let Err(e) = run() {
            let _ = tx.send(Err(e));
        }
    })
    .map_err(|e| e.to_string())?;
    rx.recv_timeout(Duration::from_secs(15)).map_err(|_| "the picture did not come".to_string())?
}

#[cfg(windows)]
unsafe fn read_stream(s: &windows::Win32::System::Com::IStream) -> Result<Vec<u8>, String> {
    use windows::Win32::System::Com::{STATFLAG_NONAME, STATSTG, STREAM_SEEK_SET};
    let mut st = STATSTG::default();
    s.Stat(&mut st, STATFLAG_NONAME).map_err(|e| e.to_string())?;
    s.Seek(0, STREAM_SEEK_SET, None).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; st.cbSize as usize];
    let mut read = 0u32;
    s.Read(buf.as_mut_ptr().cast(), buf.len() as u32, Some(&mut read)).ok().map_err(|e| e.to_string())?;
    buf.truncate(read as usize);
    Ok(buf)
}

#[cfg(not(windows))]
fn screenshot(_app: &tauri::AppHandle) -> Result<Vec<u8>, String> {
    Err("only on Windows".into())
}

// ------------------------------------------------------------------ `--mcp`: stdin and stdout to the running app
/// Passes JSON-RPC lines from stdin to the running app and its answers to stdout, until stdin ends. Gives the exit code.
pub fn stdio_bridge() -> i32 {
    let stdin = std::io::stdin();
    let mut out = std::io::stdout();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let id = serde_json::from_str::<Value>(line).ok().and_then(|v| v.get("id").cloned());
        let answer = match post(line) {
            Ok(Some(body)) => Some(body),
            Ok(None) => None,
            Err(e) => id.map(|id| serde_json::to_string(&error(id, -32000, &format!("NekoRMedia is not running or its MCP server is off (Settings → MCP): {e}"))).unwrap_or_default()),
        };
        if let Some(a) = answer {
            let _ = writeln!(out, "{}", a.trim());
            let _ = out.flush();
        }
    }
    0
}

fn post(body: &str) -> Result<Option<String>, String> {
    let c = read_config();
    let port = c.get("port").and_then(Value::as_u64).ok_or("no mcp.json")? as u16;
    let token = c.get("token").and_then(Value::as_str).ok_or("no key in mcp.json")?;
    let mut s = TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_secs(3)).map_err(|e| e.to_string())?;
    s.set_read_timeout(Some(CALL_TIMEOUT + Duration::from_secs(30))).ok();
    write!(
        s,
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
    .map_err(|e| e.to_string())?;
    let mut r = BufReader::new(s);
    let mut status = String::new();
    r.read_line(&mut status).map_err(|e| e.to_string())?;
    let code: u16 = status.split_whitespace().nth(1).and_then(|c| c.parse().ok()).unwrap_or(0);
    let mut len = 0usize;
    loop {
        let mut l = String::new();
        if r.read_line(&mut l).map_err(|e| e.to_string())? == 0 {
            break;
        }
        let l = l.trim_end();
        if l.is_empty() {
            break;
        }
        if let Some((k, v)) = l.split_once(':') {
            if k.eq_ignore_ascii_case("content-length") {
                len = v.trim().parse().unwrap_or(0);
            }
        }
    }
    let mut b = vec![0; len];
    r.read_exact(&mut b).map_err(|e| e.to_string())?;
    match code {
        200 => Ok(Some(String::from_utf8_lossy(&b).into_owned())),
        202 => Ok(None),
        401 => Err("the key in mcp.json is not the app's (turn MCP off and on)".into()),
        c => Err(format!("HTTP {c}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(port: u16, token: &str, extra: &str, body: &str) -> (u16, String) {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        write!(s, "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\n{extra}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).unwrap();
        let code = out.split_whitespace().nth(1).unwrap().parse().unwrap();
        (code, out.split("\r\n\r\n").nth(1).unwrap_or("").to_string())
    }

    fn server() -> Running {
        let tools = json!([{ "name": "echo", "description": "echo", "inputSchema": { "type": "object" } }]);
        start(0, "k".repeat(32), tools, "hi".into(), Arc::new(|name, args| text_result(&format!("{name}:{args}"), false))).unwrap()
    }

    #[test]
    fn speaks_mcp() {
        let r = server();
        let k = "k".repeat(32);
        let (c, b) = call(r.port, &k, "", r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}"#);
        assert_eq!(c, 200);
        let v: Value = serde_json::from_str(&b).unwrap();
        assert_eq!(v["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(v["result"]["serverInfo"]["name"], "NekoRMedia");
        let (c, b) = call(r.port, &k, "", r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#);
        assert_eq!((c, b.as_str()), (202, ""));
        let (_, b) = call(r.port, &k, "", r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#);
        assert!(b.contains("\"echo\""));
        let (_, b) = call(r.port, &k, "", r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"echo","arguments":{"a":1}}}"#);
        let v: Value = serde_json::from_str(&b).unwrap();
        assert_eq!(v["result"]["content"][0]["text"], r#"echo:{"a":1}"#);
        let (_, b) = call(r.port, &k, "", r#"{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"nope"}}"#);
        assert!(b.contains("-32602"));
        let (_, b) = call(r.port, &k, "", r#"[{"jsonrpc":"2.0","id":5,"method":"ping"},{"jsonrpc":"2.0","method":"x"}]"#);
        let v: Value = serde_json::from_str(&b).unwrap();
        assert_eq!(v.as_array().unwrap().len(), 1);
        r.stop();
    }

    #[test]
    fn turns_away_strangers() {
        let r = server();
        let k = "k".repeat(32);
        let ping = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;
        assert_eq!(call(r.port, "wrong", "", ping).0, 401);
        assert_eq!(call(r.port, &k, "Origin: https://evil.example\r\n", ping).0, 403);
        assert_eq!(call(r.port, &k, "Origin: http://localhost:5173\r\n", ping).0, 200);
        r.stop();
    }

    #[test]
    fn local_names() {
        assert!(local_host("127.0.0.1:47821") && local_host("localhost") && !local_host("evil.com:47821"));
        assert!(local_origin("http://127.0.0.1:1420") && !local_origin("http://127.0.0.1.evil.com"));
    }
}
