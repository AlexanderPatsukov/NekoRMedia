// The neural networks (background removal, the render denoiser, the whole-body tracker) natively, with ONNX Runtime
// through the `ort` crate: DirectML on Windows (any DirectX 12 graphics card, Intel's built-in ones included), Core ML
// on Apple silicon, and ONNX Runtime's own CPU code on all cores otherwise. This replaces onnxruntime-web in the
// WebView, whose fallback ran WebAssembly on one thread (the WebView is not cross-origin isolated).
//
// ONNX Runtime is loaded when the first model opens, from the onnxruntime library next to the app (Microsoft's
// DirectML build on Windows, which scripts/build-raw.mjs fetches with DirectML.dll; tauri.bundle.json installs both).
// A missing or broken library only fails these features, never the app's start.
//
// One generic model instead of a command per feature: the three differ only in what is done to the picture before
// and after the network, which stays in TypeScript; the network itself takes one float tensor. Tensors cross as raw
// little-endian bytes (a binary request body, a binary response), never JSON or base64.
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU32, Ordering},
        Arc, Mutex, OnceLock,
    },
};

use ort::{
    environment::Environment,
    session::{builder::GraphOptimizationLevel, Session},
    value::Tensor,
};
use serde::Serialize;

/// Where a model came from, kept so a model can be opened again on the CPU after a graphics driver error.
#[derive(Clone)]
enum Source {
    Path(PathBuf),
    Bytes(Arc<Vec<u8>>),
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[allow(dead_code)] // the graphics card's backends exist only on their systems
pub enum Backend {
    Cpu = 0,
    DirectMl = 1,
    CoreMl = 2,
}

impl Backend {
    fn name(self) -> &'static str {
        match self {
            Backend::Cpu => "CPU",
            Backend::DirectMl => "DirectML",
            Backend::CoreMl => "CoreML",
        }
    }
}

struct Model {
    session: Session,
    backend: Backend,
    source: Source,
}

fn models() -> &'static Mutex<HashMap<u32, Arc<Mutex<Model>>>> {
    static M: OnceLock<Mutex<HashMap<u32, Arc<Mutex<Model>>>>> = OnceLock::new();
    M.get_or_init(Default::default)
}
static NEXT: AtomicU32 = AtomicU32::new(1);

// ------------------------------------------------------------ the runtime

#[cfg(windows)]
const LIB: &str = "onnxruntime.dll";
#[cfg(target_os = "macos")]
const LIB: &str = "libonnxruntime.dylib";
#[cfg(all(unix, not(target_os = "macos")))]
const LIB: &str = "libonnxruntime.so";

/// The onnxruntime library: ORT_DYLIB_PATH when set (tests, a developer's own build), else next to the app.
fn lib_path() -> Result<PathBuf, String> {
    if let Some(p) = std::env::var_os("ORT_DYLIB_PATH") {
        return Ok(PathBuf::from(p));
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let dir = exe.parent().ok_or("no app folder")?;
    let p = dir.join(LIB);
    if p.exists() {
        Ok(p)
    } else {
        Err(format!("{LIB} is missing next to the app ({})", dir.display()))
    }
}

fn env() -> Result<&'static Environment, String> {
    static ENV: OnceLock<Result<Environment, String>> = OnceLock::new();
    ENV.get_or_init(|| {
        let lib = lib_path()?;
        ort::init_from(&lib)
            .map_err(|e| format!("cannot load {}: {e}", lib.display()))?
            .with_name("nekormedia")
            .build()
            .map_err(|e| e.to_string())
    })
    .as_ref()
    .map_err(Clone::clone)
}

fn threads() -> usize {
    std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4)
}

/// The session on the graphics card when there is one and `gpu`, else (or when that fails) on the CPU.
fn open_session(source: &Source, gpu: bool) -> Result<(Session, Backend), String> {
    let env = env()?;
    let commit = |b: ort::session::builder::SessionBuilder| -> Result<Session, String> {
        let mut b = b;
        match source {
            Source::Path(p) => b.commit_from_file(p),
            Source::Bytes(bytes) => b.commit_from_memory(bytes),
        }
        .map_err(|e| e.to_string())
    };
    let mut gpu_err = String::new();
    if gpu {
        match gpu_builder(env) {
            Ok(Some((b, backend))) => match commit(b) {
                Ok(s) => return Ok((s, backend)),
                Err(e) => gpu_err = e,
            },
            Ok(None) => {}
            Err(e) => gpu_err = e,
        }
    }
    let b = Session::builder(env)
        .and_then(|b| b.with_optimization_level(GraphOptimizationLevel::Level3).map_err(Into::into))
        .and_then(|b| b.with_intra_threads(threads()).map_err(Into::into))
        .map_err(|e| e.to_string())?;
    commit(b).map(|s| (s, Backend::Cpu)).map_err(|e| if gpu_err.is_empty() { e } else { format!("{e} (graphics card: {gpu_err})") })
}

#[cfg(windows)]
fn gpu_builder(env: &Environment) -> Result<Option<(ort::session::builder::SessionBuilder, Backend)>, String> {
    use ort::ep::directml::{DeviceFilter, PerformancePreference};
    let dml = ort::ep::DirectML::default()
        .with_device_filter(DeviceFilter::Gpu)
        .with_performance_preference(PerformancePreference::HighPerformance)
        .build()
        .error_on_failure();
    // DirectML runs the graph in order and allocates as it goes (ONNX Runtime's documented requirements for it)
    let b = Session::builder(env)
        .and_then(|b| b.with_optimization_level(GraphOptimizationLevel::Level3).map_err(Into::into))
        .and_then(|b| b.with_memory_pattern(false).map_err(Into::into))
        .and_then(|b| b.with_parallel_execution(false).map_err(Into::into))
        .and_then(|b| b.with_execution_providers([dml]).map_err(Into::into))
        .map_err(|e| e.to_string())?;
    Ok(Some((b, Backend::DirectMl)))
}

#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
fn gpu_builder(env: &Environment) -> Result<Option<(ort::session::builder::SessionBuilder, Backend)>, String> {
    let cml = ort::ep::CoreML::default().build().error_on_failure();
    let b = Session::builder(env)
        .and_then(|b| b.with_optimization_level(GraphOptimizationLevel::Level3).map_err(Into::into))
        .and_then(|b| b.with_execution_providers([cml]).map_err(Into::into))
        .map_err(|e| e.to_string())?;
    Ok(Some((b, Backend::CoreMl)))
}

#[cfg(not(any(windows, all(target_os = "macos", target_arch = "aarch64"))))]
fn gpu_builder(_: &Environment) -> Result<Option<(ort::session::builder::SessionBuilder, Backend)>, String> {
    Ok(None)
}

// ------------------------------------------------------------ models

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    pub id: u32,
    /// "DirectML", "CoreML" or "CPU"
    pub backend: &'static str,
    pub inputs: Vec<String>,
    pub outputs: Vec<String>,
}

pub fn open(path: Option<&Path>, bytes: Option<Vec<u8>>, gpu: bool) -> Result<Opened, String> {
    let source = match (path, bytes) {
        (Some(p), _) => Source::Path(p.to_path_buf()),
        (None, Some(b)) => Source::Bytes(Arc::new(b)),
        _ => return Err("no model".into()),
    };
    let (session, backend) = open_session(&source, gpu)?;
    let inputs = session.inputs().iter().map(|o| o.name().to_string()).collect();
    let outputs = session.outputs().iter().map(|o| o.name().to_string()).collect();
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    models().lock().unwrap().insert(id, Arc::new(Mutex::new(Model { session, backend, source })));
    Ok(Opened { id, backend: backend.name(), inputs, outputs })
}

pub fn close(id: u32) {
    models().lock().unwrap().remove(&id);
}

/// One output: its shape and its values.
pub struct Output {
    pub dims: Vec<usize>,
    pub data: Vec<f32>,
}

fn run_once(session: &mut Session, dims: &[usize], input: &[f32]) -> Result<Vec<Output>, String> {
    let name = session.inputs().first().ok_or("the model has no input")?.name().to_string();
    let shape: Vec<i64> = dims.iter().map(|&d| d as i64).collect();
    let tensor = Tensor::from_array((shape, input.to_vec())).map_err(|e| e.to_string())?;
    let out = session.run(ort::inputs![name => tensor]).map_err(|e| e.to_string())?;
    let mut res = Vec::with_capacity(out.len());
    for (_, v) in out.iter() {
        let (shape, data) = v.try_extract_tensor::<f32>().map_err(|e| e.to_string())?;
        res.push(Output { dims: shape.iter().map(|&d| d.max(0) as usize).collect(), data: data.to_vec() });
    }
    Ok(res)
}

/// Runs the model on one float tensor. A graphics driver error opens the model again on the CPU and runs it there;
/// the backend returned says which ran it.
pub fn run(id: u32, dims: &[usize], input: &[f32]) -> Result<(Backend, Vec<Output>), String> {
    let n: usize = dims.iter().product();
    if n != input.len() {
        return Err(format!("the input has {} values, its shape {:?} wants {n}", input.len(), dims));
    }
    let m = models().lock().unwrap().get(&id).cloned().ok_or("the model is closed")?;
    let mut m = m.lock().unwrap();
    match run_once(&mut m.session, dims, input) {
        Ok(o) => Ok((m.backend, o)),
        Err(e) if m.backend != Backend::Cpu => {
            let (session, backend) = open_session(&m.source, false).map_err(|e2| format!("{e}; on the CPU: {e2}"))?;
            m.session = session;
            m.backend = backend;
            run_once(&mut m.session, dims, input).map(|o| (backend, o))
        }
        Err(e) => Err(e),
    }
}

// ------------------------------------------------------------ the wire format

/// Little-endian f32s from bytes.
pub fn floats(bytes: &[u8]) -> Result<Vec<f32>, String> {
    if bytes.len() % 4 != 0 {
        return Err("the tensor's bytes are not whole floats".into());
    }
    Ok(bytes.chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect())
}

/// The answer to a run, all u32 so each float lands 4-byte aligned for a Float32Array in the WebView:
/// backend, output count, then per output its rank, its dims and its values.
pub fn encode(backend: Backend, outputs: &[Output]) -> Vec<u8> {
    let size = 8 + outputs.iter().map(|o| 4 + 4 * o.dims.len() + 4 * o.data.len()).sum::<usize>();
    let mut b = Vec::with_capacity(size);
    let u = |v: u32, b: &mut Vec<u8>| b.extend_from_slice(&v.to_le_bytes());
    u(backend as u32, &mut b);
    u(outputs.len() as u32, &mut b);
    for o in outputs {
        u(o.dims.len() as u32, &mut b);
        for &d in &o.dims {
            u(d as u32, &mut b);
        }
        for &v in &o.data {
            b.extend_from_slice(&v.to_le_bytes());
        }
    }
    b
}

pub fn parse_dims(s: &str) -> Result<Vec<usize>, String> {
    s.split(',').map(|d| d.trim().parse::<usize>().map_err(|_| format!("bad shape {s:?}"))).collect()
}

// ------------------------------------------------------------ commands

fn header<'a>(req: &'a tauri::ipc::Request, name: &str) -> Option<&'a str> {
    req.headers().get(name).and_then(|v| v.to_str().ok())
}

fn body(req: &tauri::ipc::Request) -> Result<Vec<u8>, String> {
    match req.body() {
        tauri::ipc::InvokeBody::Raw(b) => Ok(b.clone()),
        _ => Err("expected a binary body".into()),
    }
}

/// Opens a model. Header x-ml-source: "path" (the body is the file's path, UTF-8) or "bytes" (the body is the model);
/// x-ml-prefer: "gpu" or "cpu".
#[tauri::command]
pub async fn ml_open(request: tauri::ipc::Request<'_>) -> Result<Opened, String> {
    // NV_ML_CPU=1 keeps every model on the CPU (to time the fallback on a machine with a graphics card)
    let gpu = header(&request, "x-ml-prefer") != Some("cpu") && std::env::var_os("NV_ML_CPU").is_none();
    let by_path = header(&request, "x-ml-source") == Some("path");
    let b = body(&request)?;
    tauri::async_runtime::spawn_blocking(move || {
        if by_path {
            let p = String::from_utf8(b).map_err(|_| "the model's path is not UTF-8".to_string())?;
            open(Some(Path::new(&p)), None, gpu)
        } else {
            open(None, Some(b), gpu)
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Runs a model. Header x-ml-id, x-ml-dims ("1,3,1024,1024"); the body is the input's floats.
#[tauri::command]
pub async fn ml_run(request: tauri::ipc::Request<'_>) -> Result<tauri::ipc::Response, String> {
    let id: u32 = header(&request, "x-ml-id").and_then(|v| v.parse().ok()).ok_or("no model id")?;
    let dims = parse_dims(header(&request, "x-ml-dims").ok_or("no shape")?)?;
    let input = floats(match request.body() {
        tauri::ipc::InvokeBody::Raw(b) => b,
        _ => return Err("expected a binary body".into()),
    })?;
    tauri::async_runtime::spawn_blocking(move || run(id, &dims, &input).map(|(b, o)| tauri::ipc::Response::new(encode(b, &o))))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn ml_close(id: u32) {
    close(id);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wire_format() {
        let o = vec![Output { dims: vec![1, 2], data: vec![0.5, -1.0] }, Output { dims: vec![3], data: vec![1.0, 2.0, 3.0] }];
        let b = encode(Backend::DirectMl, &o);
        let u = |i: usize| u32::from_le_bytes(b[i * 4..i * 4 + 4].try_into().unwrap());
        assert_eq!((u(0), u(1), u(2), u(3), u(4)), (1, 2, 2, 1, 2));
        assert_eq!(floats(&b[20..28]).unwrap(), vec![0.5, -1.0]);
        assert_eq!((u(7), u(8)), (1, 3));
        assert_eq!(floats(&b[36..]).unwrap(), vec![1.0, 2.0, 3.0]);
        assert_eq!(parse_dims("1, 3,4").unwrap(), vec![1, 3, 4]);
        assert!(floats(&[0, 0, 0]).is_err());
    }

    /// A real network when ORT_DYLIB_PATH and NV_ML_MODEL are set (the CI has neither): opens, runs, reports.
    #[test]
    fn runs_a_model() {
        let (Ok(_), Ok(model)) = (std::env::var("ORT_DYLIB_PATH"), std::env::var("NV_ML_MODEL")) else { return };
        let dims = parse_dims(&std::env::var("NV_ML_DIMS").unwrap_or("1,3,1024,1024".into())).unwrap();
        let t = std::time::Instant::now();
        let m = open(Some(Path::new(&model)), None, true).unwrap();
        eprintln!("opened on {} in {:?}, inputs {:?}, outputs {:?}", m.backend, t.elapsed(), m.inputs, m.outputs);
        let n: usize = dims.iter().product();
        let input: Vec<f32> = (0..n).map(|i| ((i * 7919) % 255) as f32 / 255.0 - 0.5).collect();
        for k in 0..3 {
            let t = std::time::Instant::now();
            let (b, out) = run(m.id, &dims, &input).unwrap();
            eprintln!("run {k} on {}: {:?}, {} outputs, first {:?}", b.name(), t.elapsed(), out.len(), out[0].dims);
        }
        close(m.id);
    }
}
