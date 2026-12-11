// A whole-body keypoint model (RTMW or ViTPose, see wholebody.ts) off the main thread, with onnxruntime-web: on the
// GPU through WebGPU where the WebView has it, else on the CPU (WebAssembly). The main thread sends the cut of the
// picture the model looks at, already its size, when this is free (never a queue); the points come back.
// the same build as the background remover and the denoiser (one WebAssembly file for the three)
import * as ort from "onnxruntime-web";
import { WB_N, decodeHeatmap, decodeSimcc, toInput, type WholeKind } from "./wholebody";

export type ToBody =
  | { type: "init"; model: ArrayBuffer; kind: WholeKind; w: number; h: number; wasm: string }
  | { type: "frame"; bitmap: ImageBitmap; ts: number };

export type FromBody =
  | { type: "ready"; delegate: string }
  | { type: "error"; message: string }
  /** points: 133 × (x, y in the model's pixels, score) */
  | { type: "result"; ts: number; points: Float32Array; ms: number };

let session: ort.InferenceSession | null = null;
let kind: WholeKind = "simcc";
let W = 192,
  H = 256;
let canvas: OffscreenCanvas | null = null;
let ctx: OffscreenCanvasRenderingContext2D | null = null;

const post = (m: FromBody, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(m, transfer);

async function init(m: Extract<ToBody, { type: "init" }>) {
  ort.env.wasm.wasmPaths = { wasm: m.wasm };
  // one thread: several need a cross-origin isolated page, which the WebView's is not
  ort.env.wasm.numThreads = 1;
  ort.env.logLevel = "error";
  kind = m.kind;
  W = m.w;
  H = m.h;
  const bytes = new Uint8Array(m.model);
  let delegate = "WebGPU";
  try {
    if (!("gpu" in navigator)) throw new Error("no WebGPU");
    session = await ort.InferenceSession.create(bytes, { executionProviders: ["webgpu"], graphOptimizationLevel: "all" });
  } catch {
    delegate = "CPU";
    session = await ort.InferenceSession.create(bytes, { executionProviders: ["wasm"], graphOptimizationLevel: "all" });
  }
  canvas = new OffscreenCanvas(W, H);
  ctx = canvas.getContext("2d", { willReadFrequently: true });
  post({ type: "ready", delegate });
}

async function frame(m: Extract<ToBody, { type: "frame" }>) {
  const t0 = performance.now();
  try {
    if (!session || !ctx) throw new Error("not ready");
    ctx.drawImage(m.bitmap, 0, 0, W, H);
    const px = ctx.getImageData(0, 0, W, H).data;
    const input = new ort.Tensor("float32", toInput(px, W, H), [1, 3, H, W]);
    const out = await session.run({ [session.inputNames[0]]: input });
    let points: Float32Array;
    if (kind === "simcc") {
      const sx = out[session.outputNames[0]],
        sy = out[session.outputNames[1]];
      points = decodeSimcc(sx.data as Float32Array, sy.data as Float32Array, WB_N, sx.dims[2] / W);
    } else {
      const hm = out[session.outputNames[0]];
      points = decodeHeatmap(hm.data as Float32Array, WB_N, hm.dims[3], hm.dims[2], W / hm.dims[3]);
    }
    for (const t of Object.values(out)) t.dispose?.();
    post({ type: "result", ts: m.ts, points, ms: performance.now() - t0 }, [points.buffer]);
  } catch (e) {
    post({ type: "error", message: String(e) });
  } finally {
    m.bitmap.close();
  }
}

self.onmessage = (ev: MessageEvent<ToBody>) => {
  const m = ev.data;
  if (m.type === "init") init(m).catch((e) => post({ type: "error", message: String(e) }));
  else if (m.type === "frame") void frame(m);
};
