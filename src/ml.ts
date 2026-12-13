// The neural networks run natively (src-tauri/src/ml.rs: ONNX Runtime with DirectML on Windows, Core ML on Apple
// silicon, all CPU cores otherwise). Each feature keeps its own preparation of the picture here; only the network
// runs in the app. Tensors go both ways as raw bytes.
import { invoke } from "@tauri-apps/api/core";

export interface Tensor {
  dims: number[];
  data: Float32Array;
}

/** What ran it: "DirectML", "CoreML" or "CPU". */
export type Backend = string;
const BACKENDS = ["CPU", "DirectML", "CoreML"];

interface Opened {
  id: number;
  backend: Backend;
  inputs: string[];
  outputs: string[];
}

/** The answer of ml_run (see encode in ml.rs): backend, output count, then each output's rank, dims and values. */
export function decodeOutputs(buf: ArrayBuffer): { backend: Backend; outputs: Tensor[] } {
  const u = new Uint32Array(buf);
  let i = 0;
  const backend = BACKENDS[u[i++]] ?? "CPU";
  const n = u[i++];
  const outputs: Tensor[] = [];
  for (let k = 0; k < n; k++) {
    const rank = u[i++];
    const dims = Array.from(u.subarray(i, i + rank));
    i += rank;
    const len = dims.reduce((a, b) => a * b, 1);
    outputs.push({ dims, data: new Float32Array(buf, i * 4, len) });
    i += len;
  }
  return { backend, outputs };
}

const bytesOf = (a: Float32Array) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);

export class NativeModel {
  private constructor(
    private id: number,
    /** "DirectML", "CoreML" or "CPU"; a graphics driver error moves it to the CPU */
    public backend: Backend,
    readonly inputs: string[],
    readonly outputs: string[],
  ) {}

  /** A model file (read by the app itself) or a model's bytes; on the graphics card when `prefer` allows it. */
  static async open(src: { path: string } | { bytes: Uint8Array }, prefer: "gpu" | "cpu" = "gpu"): Promise<NativeModel> {
    const body = "path" in src ? new TextEncoder().encode(src.path) : src.bytes;
    const o = await invoke<Opened>("ml_open", body, { headers: { "x-ml-source": "path" in src ? "path" : "bytes", "x-ml-prefer": prefer } });
    return new NativeModel(o.id, o.backend, o.inputs, o.outputs);
  }

  /** The outputs, in the model's order, for its one float input. */
  async run(input: Float32Array, dims: number[]): Promise<Tensor[]> {
    const buf = await invoke<ArrayBuffer>("ml_run", bytesOf(input), { headers: { "x-ml-id": String(this.id), "x-ml-dims": dims.join(",") } });
    const r = decodeOutputs(buf);
    this.backend = r.backend;
    return r.outputs;
  }

  close() {
    void invoke("ml_close", { id: this.id }).catch(() => {});
  }
}
