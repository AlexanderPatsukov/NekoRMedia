//! A language model the person runs (or pays for) behind an OpenAI-style API: the browser's translator and helper
//! talk to it through here. The app page cannot call it itself (a local server sends no CORS headers), so every call
//! goes out with the curl.exe that ships with Windows 10+ (no TLS stack compiled in), the request body on its stdin
//! (a page picture is megabytes; a command line is not).
//!
//! Also the Microsoft Translator API with the person's own key, for translating pages without a model.

use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter};

type Result<T, E = String> = std::result::Result<T, E>;

/// The calls running now, by the page's id for them, so a call can be stopped.
fn running() -> &'static Mutex<HashMap<u32, Child>> {
    static R: OnceLock<Mutex<HashMap<u32, Child>>> = OnceLock::new();
    R.get_or_init(Default::default)
}

/// `base` with no slash at the end, and only http or https (the address comes from the settings page).
fn base_of(base: &str) -> Result<String> {
    let b = base.trim().trim_end_matches('/');
    let low = b.to_ascii_lowercase();
    if !(low.starts_with("http://") || low.starts_with("https://")) {
        return Err("the model's address must start with http:// or https://".into());
    }
    Ok(b.to_string())
}

/// curl for one call: no window, quiet but with errors, the headers from a file (a key never shows on a command line).
fn curl(url: &str, headers: &[(String, String)], max_secs: u32) -> Result<(Command, Option<tempfile_path::TempPath>)> {
    let mut c = Command::new(if cfg!(windows) { "curl.exe" } else { "curl" });
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    c.args(["-sS", "-N", "--no-buffer", "--max-time", &max_secs.to_string()]);
    let mut file = None;
    if !headers.is_empty() {
        let text: String = headers.iter().map(|(k, v)| format!("{k}: {v}\r\n")).collect();
        let p = tempfile_path::TempPath::write(&text).map_err(|e| e.to_string())?;
        c.arg("-H").arg(format!("@{}", p.path().display()));
        file = Some(p);
    }
    c.arg("--url").arg(url);
    Ok((c, file))
}

/// A file in the temp folder that is removed when dropped (the headers for one call).
mod tempfile_path {
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU32, Ordering};
    pub struct TempPath(PathBuf);
    impl TempPath {
        pub fn write(text: &str) -> std::io::Result<Self> {
            static N: AtomicU32 = AtomicU32::new(0);
            let p = std::env::temp_dir().join(format!("nekor-h-{}-{}.txt", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
            std::fs::write(&p, text)?;
            Ok(Self(p))
        }
        pub fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TempPath {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }
}

fn auth(key: &str) -> Vec<(String, String)> {
    let mut h = vec![("Content-Type".to_string(), "application/json".to_string())];
    if !key.trim().is_empty() {
        h.push(("Authorization".into(), format!("Bearer {}", key.trim())));
    }
    h
}

/// Runs a call to its end: the body on stdin, the answer's bytes back. `rid` lets the page stop it.
fn run(rid: u32, mut cmd: Command, body: &[u8]) -> Result<Vec<u8>> {
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("curl: {e}"))?;
    let mut stdin = child.stdin.take();
    let mut out = child.stdout.take().ok_or("no output")?;
    let mut errp = child.stderr.take();
    running().lock().unwrap_or_else(|e| e.into_inner()).insert(rid, child);
    let body = body.to_vec();
    let writer = std::thread::spawn(move || {
        if let Some(mut s) = stdin.take() {
            let _ = s.write_all(&body);
        }
    });
    let mut bytes = Vec::new();
    let _ = out.read_to_end(&mut bytes);
    let _ = writer.join();
    let mut err = String::new();
    if let Some(e) = errp.as_mut() {
        let _ = e.read_to_string(&mut err);
    }
    let child = running().lock().unwrap_or_else(|e| e.into_inner()).remove(&rid);
    let ok = match child {
        Some(mut c) => c.wait().map(|s| s.success()).unwrap_or(false),
        None => return Err("cancelled".into()),
    };
    if !ok && bytes.is_empty() {
        return Err(if err.trim().is_empty() { "the model did not answer".into() } else { err.trim().to_string() });
    }
    Ok(bytes)
}

/// The error a server put in its answer (`{"error": …}`), if any.
fn api_error(v: &Value) -> Option<String> {
    let e = v.get("error")?;
    Some(e.get("message").and_then(|m| m.as_str()).map(str::to_string).unwrap_or_else(|| e.to_string()))
}

/// What a chat answer says: the text without a thinking part a model may put in front of it.
pub fn answer_text(v: &Value) -> Option<String> {
    let c = v.pointer("/choices/0/message/content")?;
    let s = match c {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts.iter().filter_map(|p| p.get("text").and_then(|t| t.as_str())).collect::<Vec<_>>().join(""),
        _ => return None,
    };
    Some(strip_think(&s))
}

/// `<think>…</think>` before the answer (models that write their reasoning into the text) is dropped.
pub fn strip_think(s: &str) -> String {
    match (s.find("<think>"), s.find("</think>")) {
        (Some(a), Some(b)) if a < b => format!("{}{}", &s[..a], &s[b + 8..]).trim().to_string(),
        (None, Some(b)) => s[b + 8..].trim().to_string(),
        _ => s.trim().to_string(),
    }
}

#[derive(Serialize, Debug, PartialEq)]
pub struct ModelInfo {
    pub id: String,
    /// the server says it reads pictures (llama.cpp-style servers do; others say nothing: then it may)
    pub vision: Option<bool>,
    /// the server says whether the model is in memory now (Unsloth Studio, Basalt); others say nothing
    pub loaded: Option<bool>,
    /// what to show for it when not its id: a model of another server Unsloth Studio passes calls to ("Basalt: Qwen")
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// A model of a server that Unsloth Studio passes calls to: `ext:<its provider id>:<the model there>`.
const EXT: &str = "ext:";

/// The models of the servers connected in Unsloth Studio (its `/api/providers/`), named `ext:<provider>:<model>`.
pub fn provider_models(v: &Value) -> Vec<ModelInfo> {
    let list = v.as_array().cloned().unwrap_or_default();
    let mut out = vec![];
    for p in &list {
        if p.get("is_enabled").and_then(|e| e.as_bool()) == Some(false) {
            continue;
        }
        let (Some(pid), Some(shown)) = (p.get("id").and_then(|i| i.as_str()), p.get("display_name").and_then(|n| n.as_str())) else { continue };
        if pid.contains(':') {
            continue;
        }
        let ms = p.get("available_models").and_then(|m| m.as_array()).filter(|m| !m.is_empty()).or_else(|| p.get("models").and_then(|m| m.as_array()));
        for m in ms.into_iter().flatten().filter_map(|m| m.as_str()) {
            out.push(ModelInfo { id: format!("{EXT}{pid}:{m}"), vision: None, loaded: None, name: Some(format!("{shown}: {m}")) });
        }
    }
    out
}

/// A call to a model of a server Unsloth Studio passes calls to: its provider and the model there.
pub fn route(body: &mut Value) {
    let Some(rest) = body.get("model").and_then(|m| m.as_str()).and_then(|m| m.strip_prefix(EXT)).map(str::to_string) else { return };
    if let Some((pid, model)) = rest.split_once(':') {
        body["provider_id"] = json!(pid);
        body["external_model"] = json!(model);
        body["model"] = json!(model);
    }
}

/// The models a server lists (`/models`) that can talk: not the ones that only make pictures or sound (Unsloth Studio
/// lists those too: `task: text-to-image`, `audio-cpp/…` and their parts).
pub fn models_of(v: &Value) -> Vec<ModelInfo> {
    let list = v.get("data").and_then(|d| d.as_array()).cloned().unwrap_or_default();
    list.iter()
        .filter_map(|m| {
            let id = m.get("id")?.as_str()?.to_string();
            if m.get("task").and_then(|t| t.as_str()).is_some_and(|t| !matches!(t, "text-generation" | "chat" | "chat-completion" | "image-text-to-text")) {
                return None;
            }
            let out = m.pointer("/architecture/output_modalities").and_then(|a| a.as_array());
            if out.is_some_and(|a| !a.iter().any(|x| x.as_str() == Some("text"))) {
                return None;
            }
            if id.split('/').next().is_some_and(|o| id.contains('/') && o.to_ascii_lowercase().starts_with("audio")) {
                return None;
            }
            let vision = m
                .pointer("/architecture/input_modalities")
                .and_then(|a| a.as_array())
                .map(|a| a.iter().any(|x| x.as_str() == Some("image")));
            let loaded = m.get("loaded").and_then(|l| l.as_bool()).or_else(|| match m.pointer("/status/value").and_then(|s| s.as_str()) {
                Some("loaded") => Some(true),
                Some("unloaded") => Some(false),
                _ => None,
            });
            Some(ModelInfo { id, vision, loaded, name: None })
        })
        .collect()
}

#[tauri::command]
pub async fn llm_models(base: String, key: String) -> Result<Vec<ModelInfo>> {
    let base = base_of(&base)?;
    tauri::async_runtime::spawn_blocking(move || {
        let (mut c, _h) = curl(&format!("{base}/models"), &auth(&key), 15)?;
        c.stdin(Stdio::null());
        let o = c.output().map_err(|e| format!("curl: {e}"))?;
        if !o.status.success() {
            return Err(format!("the model server did not answer at {base} ({})", String::from_utf8_lossy(&o.stderr).trim()));
        }
        let v: Value = serde_json::from_slice(&o.stdout).map_err(|_| "the server's answer is not a model list".to_string())?;
        if let Some(e) = api_error(&v) {
            return Err(e);
        }
        let mut list = models_of(&v);
        // Unsloth Studio: also the models of the servers connected in it (they are not in its /v1/models)
        let studio = v.get("data").and_then(|d| d.as_array()).is_some_and(|d| d.iter().any(|m| m.get("owned_by").and_then(|o| o.as_str()) == Some("unsloth-studio")));
        if studio {
            let root = base.strip_suffix("/v1").unwrap_or(&base);
            if let Ok((mut c, _h)) = curl(&format!("{root}/api/providers/"), &auth(&key), 10) {
                c.stdin(Stdio::null());
                if let Some(p) = c.output().ok().filter(|o| o.status.success()).and_then(|o| serde_json::from_slice::<Value>(&o.stdout).ok()) {
                    list.extend(provider_models(&p));
                }
            }
        }
        Ok(list)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// One chat call to its end: the answer as `{content, tool_calls}` (the text without its thinking part; the tools the
/// model asks for, if any). `body` is the OpenAI request (model, messages, tools, …).
#[tauri::command]
pub async fn llm_chat(rid: u32, base: String, key: String, mut body: Value) -> Result<Value> {
    let base = base_of(&base)?;
    body["stream"] = json!(false);
    route(&mut body);
    tauri::async_runtime::spawn_blocking(move || {
        let (c, _h) = curl(&format!("{base}/chat/completions"), &auth(&key), 600)?;
        let c = with_body(c);
        let bytes = run(rid, c, body.to_string().as_bytes())?;
        let v = first_json(&bytes).ok_or_else(|| format!("the model's answer is not JSON: {}", String::from_utf8_lossy(&bytes).chars().take(300).collect::<String>()))?;
        if let Some(e) = api_error(&v) {
            return Err(e);
        }
        let calls = v.pointer("/choices/0/message/tool_calls").cloned().unwrap_or(Value::Null);
        let text = answer_text(&v).unwrap_or_default();
        if text.is_empty() && !calls.is_array() {
            return Err("the model's answer has no text".into());
        }
        Ok(json!({ "content": text, "tool_calls": calls }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The answer's JSON: the first value in it (Unsloth Studio ends even a whole answer with `data: [DONE]`; some servers
/// put `data: ` before it).
pub fn first_json(bytes: &[u8]) -> Option<Value> {
    let t = String::from_utf8_lossy(bytes);
    let t = t.trim_start();
    let t = t.strip_prefix("data:").unwrap_or(t).trim_start();
    serde_json::Deserializer::from_str(t).into_iter::<Value>().next()?.ok()
}

fn with_body(mut c: Command) -> Command {
    c.args(["-X", "POST", "--data-binary", "@-"]);
    c
}

/// One piece of a streamed answer (`data: {…}` lines): new text and new reasoning.
#[derive(Debug, Default, PartialEq)]
pub struct Piece {
    pub text: String,
    pub think: String,
    /// pieces of the tools the model calls (`delta.tool_calls`), put together by `merge_calls`
    pub calls: Vec<Value>,
    pub error: Option<String>,
    pub done: bool,
}

pub fn piece_of(line: &str) -> Option<Piece> {
    let line = line.trim();
    if line.is_empty() || line.starts_with(':') {
        return None;
    }
    let Some(data) = line.strip_prefix("data:") else {
        // not a stream at all: a server's error body
        let v: Value = serde_json::from_str(line).ok()?;
        return Some(Piece { error: Some(api_error(&v).unwrap_or_else(|| line.chars().take(300).collect())), ..Default::default() });
    };
    let data = data.trim();
    if data == "[DONE]" {
        return Some(Piece { done: true, ..Default::default() });
    }
    let v: Value = serde_json::from_str(data).ok()?;
    if let Some(e) = api_error(&v) {
        return Some(Piece { error: Some(e), ..Default::default() });
    }
    let d = v.pointer("/choices/0/delta")?;
    let s = |k: &str| d.get(k).and_then(|x| x.as_str()).unwrap_or("").to_string();
    let think = if d.get("reasoning_content").is_some() { s("reasoning_content") } else { s("reasoning") };
    let calls = d.get("tool_calls").and_then(|c| c.as_array()).cloned().unwrap_or_default();
    Some(Piece { text: s("content"), think, calls, ..Default::default() })
}
/// Puts a streamed tool call together: each piece names its call by `index` and adds to its name and arguments.
pub fn merge_calls(acc: &mut Vec<Value>, pieces: &[Value]) {
    for p in pieces {
        // without an index: a new call when it brings a new id, else more of the last one
        let new_id = p.get("id").and_then(|x| x.as_str()).filter(|x| !x.is_empty());
        let fresh = acc.is_empty() || new_id.is_some_and(|id| acc.last().is_some_and(|c| c["id"] != id));
        let i = p.get("index").and_then(|x| x.as_u64()).map(|x| x as usize).unwrap_or(if fresh { acc.len() } else { acc.len() - 1 });
        while acc.len() <= i {
            let k = acc.len();
            acc.push(json!({ "id": format!("call_{k}"), "type": "function", "function": { "name": "", "arguments": "" } }));
        }
        let c = &mut acc[i];
        if let Some(id) = p.get("id").and_then(|x| x.as_str()).filter(|x| !x.is_empty()) {
            c["id"] = json!(id);
        }
        let f = p.get("function");
        if let Some(name) = f.and_then(|f| f.get("name")).and_then(|x| x.as_str()).filter(|x| !x.is_empty()) {
            let had = c["function"]["name"].as_str().unwrap_or("").to_string();
            // most servers send the name once; some send it again whole with every piece
            if had != name {
                c["function"]["name"] = json!(format!("{had}{name}"));
            }
        }
        match f.and_then(|f| f.get("arguments")) {
            Some(Value::String(a)) => {
                let had = c["function"]["arguments"].as_str().unwrap_or("").to_string();
                c["function"]["arguments"] = json!(format!("{had}{a}"));
            }
            // a server that sends the arguments as an object, not as JSON text
            Some(v @ Value::Object(_)) => c["function"]["arguments"] = json!(v.to_string()),
            _ => {}
        }
    }
}

/// Tool calls a model wrote into its text (`<tool_call>{"name":…,"arguments":{…}}</tool_call>`, the Hermes and Qwen
/// way) when the server does not read them out itself: the text without them, and the calls.
pub fn calls_in_text(text: &str) -> (String, Vec<Value>) {
    let mut rest = String::new();
    let mut calls = Vec::new();
    let mut s = text;
    while let Some(a) = s.find("<tool_call>") {
        let Some(len) = s[a..].find("</tool_call>") else { break };
        let inner = s[a + 11..a + len].trim();
        let v: Option<Value> = serde_json::from_str(inner).ok();
        match v.as_ref().and_then(|v| Some((v.get("name")?.as_str()?.to_string(), v.get("arguments").or_else(|| v.get("parameters")).cloned().unwrap_or(json!({}))))) {
            Some((name, args)) => {
                rest.push_str(&s[..a]);
                let args = if let Value::String(t) = args { t } else { args.to_string() };
                calls.push(json!({ "id": format!("call_t{}", calls.len()), "type": "function", "function": { "name": name, "arguments": args } }));
            }
            None => rest.push_str(&s[..a + len + 12]),
        }
        s = &s[a + len + 12..];
    }
    rest.push_str(s);
    (rest.trim().to_string(), calls)
}


/// The calls that are whole while the answer still comes: each one before the last (the next has begun), from `from`
/// on, with a name and arguments that read as JSON. Their number, to start from next time.
pub fn whole_calls(calls: &[Value], from: usize) -> (Vec<(usize, Value)>, usize) {
    let mut out = Vec::new();
    let upto = calls.len().saturating_sub(1);
    for (i, c) in calls.iter().enumerate().take(upto).skip(from) {
        let named = c["function"]["name"].as_str().is_some_and(|n| !n.is_empty());
        let args = c["function"]["arguments"].as_str().unwrap_or("");
        if named && (args.trim().is_empty() || serde_json::from_str::<Value>(args).is_ok()) {
            out.push((i, c.clone()));
        }
    }
    (out, upto.max(from))
}

/// A chat call whose answer comes in pieces: `llm://delta` {id, text, think} as it is written, `llm://call` {id,
/// index, call} for each tool call as soon as the next one begins (so it can run while the model writes on), then
/// `llm://done` {id, error, cancelled, tool_calls, content} (`content` only when tool calls were taken out of the
/// text). Answers at once; `llm_cancel` stops it.
#[tauri::command]
pub async fn llm_stream(app: AppHandle, rid: u32, base: String, key: String, mut body: Value) -> Result<()> {
    let base = base_of(&base)?;
    body["stream"] = json!(true);
    route(&mut body);
    let (c, h) = curl(&format!("{base}/chat/completions"), &auth(&key), 1800)?;
    let mut c = with_body(c);
    c.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = c.spawn().map_err(|e| format!("curl: {e}"))?;
    let stdin = child.stdin.take();
    let out = child.stdout.take().ok_or("no output")?;
    let mut errp = child.stderr.take();
    running().lock().unwrap_or_else(|e| e.into_inner()).insert(rid, child);
    let bytes = body.to_string().into_bytes();
    std::thread::spawn(move || {
        if let Some(mut s) = stdin {
            let _ = s.write_all(&bytes);
        }
    });
    std::thread::spawn(move || {
        let _keep = h;
        let mut error: Option<String> = None;
        let mut calls: Vec<Value> = Vec::new();
        let mut sent = 0usize;
        let mut text = String::new();
        for line in BufReader::new(out).lines() {
            let Ok(line) = line else { break };
            let Some(p) = piece_of(&line) else { continue };
            if let Some(e) = p.error {
                error = Some(e);
                continue;
            }
            if p.done {
                break;
            }
            merge_calls(&mut calls, &p.calls);
            if !p.calls.is_empty() {
                let (whole, next) = whole_calls(&calls, sent);
                sent = next;
                for (i, c) in whole {
                    let _ = app.emit("llm://call", json!({ "id": rid, "index": i, "call": c }));
                }
            }
            text.push_str(&p.text);
            if !p.text.is_empty() || !p.think.is_empty() {
                let _ = app.emit("llm://delta", json!({ "id": rid, "text": p.text, "think": p.think }));
            }
        }
        let child = running().lock().unwrap_or_else(|e| e.into_inner()).remove(&rid);
        let cancelled = child.is_none();
        if let Some(mut c) = child {
            let ok = c.wait().map(|s| s.success()).unwrap_or(false);
            if !ok && error.is_none() {
                let mut e = String::new();
                if let Some(p) = errp.as_mut() {
                    let _ = p.read_to_string(&mut e);
                }
                error = Some(if e.trim().is_empty() { "the model did not answer".into() } else { e.trim().to_string() });
            }
        }
        // calls the server did not read out of the text: the text without them goes back too
        let (content, written) = if calls.is_empty() && text.contains("<tool_call>") { calls_in_text(&text) } else { (String::new(), Vec::new()) };
        let content = if written.is_empty() { Value::Null } else { json!(content) };
        calls.extend(written);
        calls.retain(|c| c["function"]["name"].as_str().is_some_and(|n| !n.is_empty()));
        let _ = app.emit("llm://done", json!({ "id": rid, "error": error, "cancelled": cancelled, "tool_calls": calls, "content": content }));
    });
    Ok(())
}

#[tauri::command]
pub fn llm_cancel(rid: u32) {
    if let Some(mut c) = running().lock().unwrap_or_else(|e| e.into_inner()).remove(&rid) {
        let _ = c.kill();
        let _ = c.wait();
    }
}

/// Stops every call (the app is closing).
pub fn cancel_all() {
    for (_, mut c) in running().lock().unwrap_or_else(|e| e.into_inner()).drain() {
        let _ = c.kill();
        let _ = c.wait();
    }
}

// ------------------------------------------------------------ Microsoft Translator (the person's own key)

/// Translates texts to `to` with the Microsoft Translator API and the person's Azure key (and its region, for a
/// regional resource). HTML is kept as HTML (`html`), so a paragraph's links and bold stay in place.
#[tauri::command]
pub async fn translate_ms(key: String, region: String, texts: Vec<String>, to: String, html: bool) -> Result<Vec<String>> {
    if key.trim().is_empty() {
        return Err("no Microsoft Translator key".into());
    }
    let to: String = to.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
    tauri::async_runtime::spawn_blocking(move || {
        let mut headers = vec![("Content-Type".to_string(), "application/json".to_string()), ("Ocp-Apim-Subscription-Key".to_string(), key.trim().to_string())];
        if !region.trim().is_empty() {
            headers.push(("Ocp-Apim-Subscription-Region".into(), region.trim().to_string()));
        }
        let url = format!("https://api.cognitive.microsofttranslator.com/translate?api-version=3.0&to={to}{}", if html { "&textType=html" } else { "" });
        let (c, _h) = curl(&url, &headers, 60)?;
        let body: Vec<Value> = texts.iter().map(|t| json!({ "Text": t })).collect();
        static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(1 << 30);
        let rid = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let bytes = run(rid, with_body(c), Value::Array(body).to_string().as_bytes())?;
        let v: Value = serde_json::from_slice(&bytes).map_err(|_| "Microsoft Translator's answer is not JSON".to_string())?;
        if let Some(e) = api_error(&v) {
            return Err(format!("Microsoft Translator: {e}"));
        }
        ms_texts(&v, texts.len())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// A picture of a web page that the page itself may not read (from another site: its canvas comes out "tainted"), as a
/// data URL, fetched the way the page got it (its address as the referer). Only http(s); at most 25 MB; only pictures.
#[tauri::command]
pub async fn fetch_image(url: String, referer: String) -> Result<String> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("not a web address".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut headers = vec![("Accept".to_string(), "image/avif,image/webp,image/png,image/jpeg,*/*;q=0.8".to_string())];
        if referer.starts_with("http://") || referer.starts_with("https://") {
            headers.push(("Referer".into(), referer));
        }
        let (mut c, _h) = curl(&url, &headers, 60)?;
        c.args(["-L", "--max-filesize", "26214400", "-A", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"]);
        static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(5 << 28);
        let rid = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let bytes = run(rid, c, &[])?;
        let mime = image_kind(&bytes).ok_or("not a picture")?;
        use base64::Engine;
        Ok(format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(&bytes)))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The picture's type by its first bytes.
pub fn image_kind(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if b.starts_with(b"\x89PNG") {
        Some("image/png")
    } else if b.len() > 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WEBP" {
        Some("image/webp")
    } else if b.starts_with(b"GIF8") {
        Some("image/gif")
    } else if b.len() > 12 && &b[4..12] == b"ftypavif" {
        Some("image/avif")
    } else {
        None
    }
}

/// Google's free translator (the one Chrome's own page translation used): no key, many texts per request, HTML tags
/// kept. Sent in parts of about 9 KB, as a long request is refused.
#[tauri::command]
pub async fn translate_google(texts: Vec<String>, to: String, html: bool) -> Result<Vec<String>> {
    let to: String = to.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
    tauri::async_runtime::spawn_blocking(move || {
        let url = format!("https://translate.googleapis.com/translate_a/t?client=gtx&sl=auto&tl={to}&format={}", if html { "html" } else { "text" });
        let headers = vec![("Content-Type".to_string(), "application/x-www-form-urlencoded;charset=UTF-8".to_string())];
        let mut out = Vec::with_capacity(texts.len());
        let mut i = 0;
        while i < texts.len() {
            let mut body = String::new();
            let mut n = 0;
            while i + n < texts.len() {
                let q = format!("q={}", form_encode(&texts[i + n]));
                if n > 0 && body.len() + q.len() > 9000 {
                    break;
                }
                if n > 0 {
                    body.push('&');
                }
                body.push_str(&q);
                n += 1;
            }
            let (mut c, _h) = curl(&url, &headers, 60)?;
            c.args(["-A", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"]);
            static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(3 << 29);
            let rid = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let bytes = run(rid, with_body(c), body.as_bytes())?;
            let v: Value = serde_json::from_slice(&bytes).map_err(|_| "Google Translate did not answer (too many requests?)".to_string())?;
            out.extend(google_texts(&v, n)?);
            i += n;
        }
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// `[["перевод","en"], …]` (or plain strings), one per text; the space it puts between a tag and the stop after it goes.
pub fn google_texts(v: &Value, n: usize) -> Result<Vec<String>> {
    let list = v.as_array().ok_or("Google Translate's answer is not a list")?;
    if list.len() != n {
        return Err("Google Translate answered a different number of texts".into());
    }
    Ok(list
        .iter()
        .map(|x| {
            let t = x.as_str().or_else(|| x.get(0).and_then(|t| t.as_str())).unwrap_or("");
            let mut s = t.to_string();
            for p in [".", ",", "!", "?", ":", ";", "…", ")"] {
                s = s.replace(&format!("</span> {p}"), &format!("</span>{p}"));
            }
            s
        })
        .collect())
}

/// `application/x-www-form-urlencoded`: letters, digits and `-_.*` as they are, a space as `+`, the rest as `%XX` bytes.
fn form_encode(s: &str) -> String {
    let mut o = String::with_capacity(s.len() * 2);
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'*' => o.push(b as char),
            b' ' => o.push('+'),
            _ => o.push_str(&format!("%{b:02X}")),
        }
    }
    o
}

pub fn ms_texts(v: &Value, n: usize) -> Result<Vec<String>> {
    let list = v.as_array().ok_or("Microsoft Translator's answer is not a list")?;
    if list.len() != n {
        return Err("Microsoft Translator answered a different number of texts".into());
    }
    Ok(list.iter().map(|x| x.pointer("/translations/0/text").and_then(|t| t.as_str()).unwrap_or("").to_string()).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pictures_are_known_by_their_bytes() {
        assert_eq!(image_kind(&[0xFF, 0xD8, 0xFF, 0xE0]), Some("image/jpeg"));
        assert_eq!(image_kind(b"RIFF\0\0\0\0WEBPVP8 "), Some("image/webp"));
        assert_eq!(image_kind(b"<html>"), None);
    }

    #[test]
    fn answers_with_a_tail_are_read() {
        assert_eq!(first_json(b"{\"a\": 1}\n\ndata: [DONE]\n\n"), Some(json!({"a": 1})));
        assert_eq!(first_json(b"data: {\"a\": 2}"), Some(json!({"a": 2})));
        assert_eq!(first_json(b"<html>"), None);
    }

    #[test]
    fn unsloth_providers_are_models() {
        let v = json!([
            {"id": "0ac9", "display_name": "Basalt", "is_enabled": true, "models": ["Qwen", "old"], "available_models": ["Qwen", "Qwen:none"]},
            {"id": "off1", "display_name": "Off", "is_enabled": false, "models": ["x"]}
        ]);
        let ms = provider_models(&v);
        assert_eq!(ms.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["ext:0ac9:Qwen", "ext:0ac9:Qwen:none"]);
        assert_eq!(ms[1].name.as_deref(), Some("Basalt: Qwen:none"));
        let mut body = json!({"model": "ext:0ac9:Qwen:none", "messages": []});
        route(&mut body);
        assert_eq!((body["provider_id"].as_str(), body["external_model"].as_str(), body["model"].as_str()), (Some("0ac9"), Some("Qwen:none"), Some("Qwen:none")));
        let mut plain = json!({"model": "gemma"});
        route(&mut plain);
        assert!(plain.get("provider_id").is_none());
    }

    #[test]
    fn google_answers_are_read() {
        let v: Value = serde_json::from_str(r#"[["Привет, <span n=\"0\">мир</span> .","en"],"Доброе утро"]"#).unwrap();
        assert_eq!(google_texts(&v, 2).unwrap(), vec!["Привет, <span n=\"0\">мир</span>.", "Доброе утро"]);
        assert!(google_texts(&v, 3).is_err());
        assert_eq!(form_encode("a b&c=д"), "a+b%26c%3D%D0%B4");
    }

    #[test]
    fn a_stream_is_read_line_by_line() {
        assert_eq!(piece_of(""), None);
        assert_eq!(piece_of(": keep-alive"), None);
        assert_eq!(piece_of(r#"data: {"choices":[{"delta":{"content":"При"}}]}"#).unwrap().text, "При");
        let t = piece_of(r#"data: {"choices":[{"delta":{"reasoning_content":"hm"}}]}"#).unwrap();
        assert_eq!((t.text.as_str(), t.think.as_str()), ("", "hm"));
        assert!(piece_of("data: [DONE]").unwrap().done);
        assert_eq!(piece_of(r#"{"error":{"message":"no such model"}}"#).unwrap().error.as_deref(), Some("no such model"));
        assert_eq!(piece_of(r#"data: {"error":{"message":"busy"}}"#).unwrap().error.as_deref(), Some("busy"));
    }

    #[test]
    fn a_call_is_whole_once_the_next_begins() {
        let c = |name: &str, args: &str| json!({ "id": "x", "type": "function", "function": { "name": name, "arguments": args } });
        // one call still being written: none yet
        assert_eq!(whole_calls(&[c("click", "{\"ref\":")], 0).0.len(), 0);
        let two = [c("click", "{\"ref\":3}"), c("screen", "")];
        let (w, next) = whole_calls(&two, 0);
        assert_eq!((w.len(), w[0].0, next), (1, 0, 1));
        // not again
        assert_eq!(whole_calls(&two, next).0.len(), 0);
        // broken arguments are left for the end
        assert_eq!(whole_calls(&[c("click", "{\"ref"), c("a", "")], 0).0.len(), 0);
    }

    #[test]
    fn streamed_tool_calls_are_put_together() {
        let mut acc = Vec::new();
        for line in [
            r#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"browser_tabs","arguments":""}}]}}]}"#,
            r#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"a\":"}}]}}]}"#,
            r#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"1}"}}]}}]}"#,
            r#"data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"call_b","function":{"name":"browser_close","arguments":{"tabIds":[3]}}}]}}]}"#,
        ] {
            merge_calls(&mut acc, &piece_of(line).unwrap().calls);
        }
        assert_eq!(acc.len(), 2);
        assert_eq!(acc[0]["id"], "call_a");
        assert_eq!(acc[0]["function"]["name"], "browser_tabs");
        assert_eq!(acc[0]["function"]["arguments"], r#"{"a":1}"#);
        assert_eq!(acc[1]["function"]["name"], "browser_close");
        assert_eq!(acc[1]["function"]["arguments"], r#"{"tabIds":[3]}"#);
        // a server that repeats the name whole and sends no id
        let mut acc = Vec::new();
        merge_calls(&mut acc, &[json!({"index":0,"function":{"name":"open_app","arguments":"{\"app\""}})]);
        merge_calls(&mut acc, &[json!({"index":0,"function":{"name":"open_app","arguments":":\"docs\"}"}})]);
        assert_eq!(acc[0]["function"]["name"], "open_app");
        assert_eq!(acc[0]["function"]["arguments"], r#"{"app":"docs"}"#);
        assert_eq!(acc[0]["id"], "call_0");
    }

    #[test]
    fn tool_calls_written_into_the_text_are_read() {
        let (rest, calls) = calls_in_text("Сейчас.\n<tool_call>\n{\"name\": \"browser_tabs\", \"arguments\": {}}\n</tool_call>\n<tool_call>{\"name\":\"browser_close\",\"arguments\":{\"tabIds\":[1,2]}}</tool_call>");
        assert_eq!(rest, "Сейчас.");
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0]["function"]["name"], "browser_tabs");
        assert_eq!(calls[1]["function"]["arguments"], r#"{"tabIds":[1,2]}"#);
        // not a call: left in the text
        let (rest, calls) = calls_in_text("a <tool_call>not json</tool_call> b <tool_call>unclosed");
        assert!(calls.is_empty());
        assert_eq!(rest, "a <tool_call>not json</tool_call> b <tool_call>unclosed");
    }

    #[test]
    fn an_answer_loses_its_thinking() {
        let v = json!({"choices":[{"message":{"content":"<think>let me see</think>\n[{\"a\":1}]"}}]});
        assert_eq!(answer_text(&v).unwrap(), "[{\"a\":1}]");
        assert_eq!(strip_think("plain"), "plain");
        assert_eq!(strip_think("half</think> rest"), "rest");
    }

    #[test]
    fn models_say_whether_they_see() {
        let v = json!({"data":[{"id":"Qwen","architecture":{"input_modalities":["text","image"]}},{"id":"plain"}]});
        assert_eq!(models_of(&v), vec![ModelInfo { id: "Qwen".into(), vision: Some(true), loaded: None, name: None }, ModelInfo { id: "plain".into(), vision: None, loaded: None, name: None }]);
        // Unsloth Studio: picture and music models are left out; whether a model is in memory is kept
        let v = json!({"data": [
            {"id": "audio-cpp/Music-GGUF:q8_0", "loaded": false},
            {"id": "ZImage", "task": "text-to-image", "loaded": false},
            {"id": "gemma-4-12B-it-Q8_0", "loaded": true, "status": {"value": "loaded"}},
            {"id": "unsloth/Qwen4-35B-A3B-GGUF", "loaded": false}
        ]});
        assert_eq!(models_of(&v), vec![ModelInfo { id: "gemma-4-12B-it-Q8_0".into(), vision: None, loaded: Some(true), name: None }, ModelInfo { id: "unsloth/Qwen4-35B-A3B-GGUF".into(), vision: None, loaded: Some(false), name: None }]);
    }

    #[test]
    fn only_web_addresses() {
        assert_eq!(base_of(" http://127.0.0.1:8081/v1/ ").unwrap(), "http://127.0.0.1:8081/v1");
        assert!(base_of("file:///C:/x").is_err());
        assert!(base_of("127.0.0.1:8081").is_err());
    }

    #[test]
    fn microsoft_texts_in_order() {
        let v = json!([{"translations":[{"text":"Привет","to":"ru"}]},{"translations":[{"text":"Мир","to":"ru"}]}]);
        assert_eq!(ms_texts(&v, 2).unwrap(), vec!["Привет", "Мир"]);
        assert!(ms_texts(&v, 3).is_err());
    }
}
