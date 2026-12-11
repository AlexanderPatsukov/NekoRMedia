// The path tracer's AI denoiser: Intel Open Image Denoise's network (the "rt" U-Net for HDR colour with albedo and
// normal, Apache-2.0) run in the WebView with onnxruntime-web: WebGPU when there is one, WebAssembly otherwise. The
// weights come as OIDN ships them (a .tza tensor archive, downloaded once); the network is put together here as an
// ONNX graph over them. The picture goes through in tiles that overlap by the network's reach, prepared as OIDN
// prepares it: the colour scaled by an automatic exposure and put through its perceptual curve, the albedo as it
// is, the normals from -1…1 to 0…1.
type Ort = typeof import("onnxruntime-web");
type Session = import("onnxruntime-web").InferenceSession;

// ------------------------------------------------------------ the weights

export interface Tensor {
  dims: number[];
  data: Float32Array;
}

const halfLut = (() => {
  const t = new Float32Array(65536);
  for (let h = 0; h < 65536; h++) {
    const s = h & 0x8000 ? -1 : 1;
    const e = (h >> 10) & 31;
    const m = h & 1023;
    t[h] = e === 0 ? s * m * 2 ** -24 : e === 31 ? (m ? NaN : s * Infinity) : s * (1 + m / 1024) * 2 ** (e - 15);
  }
  return t;
})();

/** OIDN's tensor archive (.tza): its tensors by name, as 32-bit floats. */
export function parseTza(b: Uint8Array): Map<string, Tensor> {
  const d = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length < 12 || d.getUint16(0, true) !== 0x41d7) throw new Error("not an OIDN weights file");
  if (b[2] !== 2) throw new Error(`OIDN weights of version ${b[2]} are not read`);
  let p = Number(d.getBigUint64(4, true));
  const n = d.getUint32(p, true);
  p += 4;
  const out = new Map<string, Tensor>();
  for (let i = 0; i < n; i++) {
    const l = d.getUint16(p, true);
    p += 2;
    const name = new TextDecoder().decode(b.subarray(p, p + l));
    p += l;
    const nd = b[p++];
    const dims: number[] = [];
    for (let k = 0; k < nd; k++) dims.push(d.getUint32(p, true)), (p += 4);
    p += nd; // the layout (oihw, x)
    const type = String.fromCharCode(b[p++]);
    const at = Number(d.getBigUint64(p, true));
    p += 8;
    const count = dims.reduce((a, x) => a * x, 1);
    const data = new Float32Array(count);
    if (type === "h") for (let k = 0; k < count; k++) data[k] = halfLut[d.getUint16(at + k * 2, true)];
    else if (type === "f") for (let k = 0; k < count; k++) data[k] = d.getFloat32(at + k * 4, true);
    else throw new Error(`OIDN weights of type ${type} are not read`);
    out.set(name, { dims, data });
  }
  return out;
}

// ------------------------------------------------------------ the network as an ONNX graph

/** Just enough of protobuf's wire format to write an ONNX model. */
class Pb {
  private parts: Uint8Array[] = [];
  size = 0;
  private push(b: Uint8Array) {
    this.parts.push(b);
    this.size += b.length;
  }
  private varint(v: number) {
    const out: number[] = [];
    while (v >= 0x80) out.push((v % 0x80) | 0x80), (v = Math.floor(v / 0x80));
    out.push(v);
    this.push(Uint8Array.from(out));
  }
  int(f: number, v: number) {
    this.varint(f * 8);
    this.varint(v);
    return this;
  }
  bytes(f: number, b: Uint8Array) {
    this.varint(f * 8 + 2);
    this.varint(b.length);
    this.push(b);
    return this;
  }
  str(f: number, s: string) {
    return this.bytes(f, new TextEncoder().encode(s));
  }
  msg(f: number, m: Pb) {
    return this.bytes(f, m.done());
  }
  done(): Uint8Array {
    const out = new Uint8Array(this.size);
    let p = 0;
    for (const b of this.parts) out.set(b, p), (p += b.length);
    return out;
  }
}

const FLOAT = 1;

function tensorPb(name: string, dims: number[], data: Float32Array): Pb {
  const t = new Pb();
  for (const x of dims) t.int(1, x);
  t.int(2, FLOAT).str(8, name);
  return t.bytes(9, new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
}

type Attr = [string, "i" | "ints" | "s", number | number[] | string];
function nodePb(op: string, inputs: string[], outputs: string[], attrs: Attr[] = []): Pb {
  const n = new Pb();
  for (const x of inputs) n.str(1, x);
  for (const x of outputs) n.str(2, x);
  n.str(3, outputs[0]).str(4, op);
  for (const [name, kind, v] of attrs) {
    const a = new Pb().str(1, name);
    if (kind === "i") a.int(20, 2).int(3, v as number);
    else if (kind === "ints") {
      a.int(20, 7);
      for (const x of v as number[]) a.int(8, x);
    } else a.int(20, 3).str(4, v as string);
    n.msg(5, a);
  }
  return n;
}

function valuePb(name: string, dims: (number | string)[]): Pb {
  const shape = new Pb();
  for (const x of dims) shape.msg(1, typeof x === "number" ? new Pb().int(1, x) : new Pb().str(2, x));
  return new Pb().str(1, name).msg(2, new Pb().msg(1, new Pb().int(1, FLOAT).msg(2, shape)));
}

/** The input's channels: colour, albedo, normal. */
export const IN_CH = 9;

/** The U-Net (OIDN's "rt" model) over the weights, as an ONNX model taking [1, 9, H, W] (H, W multiples of 16). */
export function unetOnnx(w: Map<string, Tensor>): Uint8Array {
  const g = new Pb();
  const inits: Pb[] = [];
  const has = (name: string) => w.has(`${name}.weight`) && w.has(`${name}.bias`);
  const conv = (name: string, x: string, relu = true) => {
    if (!has(name)) throw new Error(`the weights have no ${name}`);
    const W = w.get(`${name}.weight`)!,
      B = w.get(`${name}.bias`)!;
    inits.push(tensorPb(`${name}.w`, W.dims, W.data), tensorPb(`${name}.b`, B.dims, B.data));
    g.msg(1, nodePb("Conv", [x, `${name}.w`, `${name}.b`], [`${name}.c`], [["kernel_shape", "ints", [3, 3]], ["pads", "ints", [1, 1, 1, 1]], ["strides", "ints", [1, 1]]]));
    if (!relu) return `${name}.c`;
    g.msg(1, nodePb("Relu", [`${name}.c`], [name]));
    return name;
  };
  const pool = (x: string) => {
    g.msg(1, nodePb("MaxPool", [x], [`${x}.p`], [["kernel_shape", "ints", [2, 2]], ["strides", "ints", [2, 2]]]));
    return `${x}.p`;
  };
  const upCat = (x: string, skip: string) => {
    g.msg(
      1,
      nodePb("Resize", [x, "", "up.scales"], [`${x}.u`], [
        ["mode", "s", "nearest"],
        ["coordinate_transformation_mode", "s", "asymmetric"],
        ["nearest_mode", "s", "floor"],
      ]),
    );
    g.msg(1, nodePb("Concat", [`${x}.u`, skip], [`${x}.cat`], [["axis", "i", 1]]));
    return `${x}.cat`;
  };
  inits.push(tensorPb("up.scales", [4], Float32Array.from([1, 1, 2, 2])));
  let x = conv("enc_conv0", "input");
  const pool1 = pool(conv("enc_conv1", x));
  const pool2 = pool(conv("enc_conv2", pool1));
  const pool3 = pool(conv("enc_conv3", pool2));
  const pool4 = pool(conv("enc_conv4", pool3));
  x = conv("enc_conv5b", conv("enc_conv5a", pool4));
  x = conv("dec_conv4b", conv("dec_conv4a", upCat(x, pool3)));
  x = conv("dec_conv3b", conv("dec_conv3a", upCat(x, pool2)));
  x = conv("dec_conv2b", conv("dec_conv2a", upCat(x, pool1)));
  x = conv("dec_conv1b", conv("dec_conv1a", upCat(x, "input")));
  x = conv("dec_conv0", x, false);
  g.msg(1, nodePb("Identity", [x], ["output"]));
  g.str(2, "oidn_rt");
  for (const t of inits) g.msg(5, t);
  g.msg(11, valuePb("input", [1, IN_CH, "H", "W"]));
  g.msg(12, valuePb("output", [1, 3, "H", "W"]));
  return new Pb()
    .int(1, 8)
    .str(2, "nekovideo")
    .msg(8, new Pb().str(1, "").int(2, 17))
    .msg(7, g)
    .done();
}

// ------------------------------------------------------------ the colour as OIDN takes it

// its perceptual curve for HDR ("PU"), normalised so the largest half float comes to 1
const PU = { a: 1.41283765e3, b: 1.64593172, c: 4.31384981e-1, d: -2.94139609e-3, e: 1.92653254e-1, f: 6.26026094e-3, g: 9.98620152e-1, y0: 1.5794576e-6, y1: 3.22087631e-2, x0: 2.23151711e-3, x1: 3.70974749e-1 };
const puF = (y: number) => (y <= PU.y0 ? PU.a * y : y <= PU.y1 ? PU.b * Math.pow(y, PU.c) + PU.d : PU.e * Math.log(y + PU.f) + PU.g);
const puI = (x: number) => (x <= PU.x0 ? x / PU.a : x <= PU.x1 ? Math.pow((x - PU.d) / PU.b, 1 / PU.c) : Math.exp((x - PU.g) / PU.e) - PU.f);
const PU_NORM = 1 / puF(65504);

/** OIDN's automatic exposure: the key 0.18 over the mean of the log luminance of 16×16 blocks. */
export function autoExposure(rgb: Float32Array, stride: number, w: number, h: number): number {
  let sum = 0,
    n = 0;
  for (let by = 0; by < h; by += 16)
    for (let bx = 0; bx < w; bx += 16) {
      let r = 0,
        g = 0,
        b = 0,
        c = 0;
      for (let y = by; y < Math.min(h, by + 16); y++)
        for (let x = bx; x < Math.min(w, bx + 16); x++) {
          const k = (y * w + x) * stride;
          r += rgb[k] || 0;
          g += rgb[k + 1] || 0;
          b += rgb[k + 2] || 0;
          c++;
        }
      const L = (0.212671 * r + 0.71516 * g + 0.072169 * b) / c;
      if (L > 1e-8) (sum += Math.log2(L)), n++;
    }
  return n ? 0.18 / 2 ** (sum / n) : 1;
}

// ------------------------------------------------------------ running it

export interface DenoiseInput {
  w: number;
  h: number;
  /** linear light, rows from the top, `stride` floats a pixel (RGB first) */
  color: Float32Array;
  stride: number;
  /** each pixel's surface colour, 0…1 (RGB, `stride` a pixel), or null */
  albedo: Float32Array | null;
  /** each pixel's normal, -1…1 (RGB, `stride` a pixel), or null */
  normal: Float32Array | null;
}

/** The largest tile (the network's memory grows with it) and how far its reach spills over a tile's edge. */
const TILE_MAX = 576;
const REACH = 96;

let ortP: Promise<Ort> | null = null;
async function loadOrt(): Promise<Ort> {
  ortP ??= (async () => {
    const [ort, wasm] = await Promise.all([import("onnxruntime-web"), import("onnxruntime-web/ort-wasm-simd-threaded.jsep.wasm?url")]);
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.wasmPaths = { wasm: wasm.default };
    ort.env.logLevel = "error";
    return ort;
  })();
  return ortP;
}

export class Denoiser {
  private constructor(
    private ort: Ort,
    private session: Session,
    /** "webgpu" or "wasm" */
    readonly backend: string,
  ) {}

  /** The network from OIDN's weights (bytes of a .tza); on the graphics card when it can be. */
  static async create(tza: Uint8Array, prefer: "webgpu" | "wasm" = "webgpu"): Promise<Denoiser> {
    const ort = await loadOrt();
    const model = unetOnnx(parseTza(tza));
    const eps = prefer === "webgpu" && typeof navigator !== "undefined" && "gpu" in navigator ? ["webgpu", "wasm"] : ["wasm"];
    let err: unknown;
    for (const ep of eps)
      try {
        const s = await ort.InferenceSession.create(model, { executionProviders: [ep], graphOptimizationLevel: "all" });
        return new Denoiser(ort, s, ep);
      } catch (e) {
        err = e;
      }
    throw err instanceof Error ? err : new Error(String(err));
  }

  release() {
    void this.session.release().catch(() => {});
  }

  /**
   * The picture with its noise taken out (linear light, RGB per pixel, rows from the top). `step` gets 0…1 as the
   * tiles go; `cancel` stops it between them; `tile` and `overlap` (multiples of 16) for tests.
   */
  async run(inp: DenoiseInput, o: { step?: (f: number) => void; cancel?: () => boolean; tile?: number; overlap?: number } = {}): Promise<Float32Array> {
    const { w, h, color, stride, albedo, normal } = inp;
    const TILE = o.tile ?? TILE_MAX,
      OVERLAP = o.overlap ?? REACH;
    const exposure = autoExposure(color, stride, w, h);
    const span = (n: number) => {
      if (n <= TILE) return { T: Math.ceil(n / 16) * 16, tiles: [{ s: 0, a: 0, b: n }] };
      const inner = TILE - 2 * OVERLAP;
      const tiles: { s: number; a: number; b: number }[] = [];
      for (let a = 0; a < n; a += inner) tiles.push({ s: Math.max(0, Math.min(a - OVERLAP, n - TILE)), a, b: Math.min(n, a + inner) });
      return { T: TILE, tiles };
    };
    const X = span(w),
      Y = span(h);
    const TW = X.T,
      TH = Y.T;
    const out = new Float32Array(w * h * 3);
    const buf = new Float32Array(IN_CH * TW * TH);
    const plane = TW * TH;
    const total = X.tiles.length * Y.tiles.length;
    let done = 0;
    for (const ty of Y.tiles)
      for (const tx of X.tiles) {
        if (o.cancel?.()) throw new Error("cancelled");
        buf.fill(0);
        for (let y = 0; y < TH; y++) {
          const sy = ty.s + y;
          if (sy >= h) break;
          for (let x = 0; x < TW; x++) {
            const sx = tx.s + x;
            if (sx >= w) break;
            const k = (sy * w + sx) * stride,
              q = y * TW + x;
            for (let c = 0; c < 3; c++) {
              const v = (color[k + c] || 0) * exposure;
              buf[c * plane + q] = puF(Math.max(0, Math.min(65504, v))) * PU_NORM;
              if (albedo) buf[(3 + c) * plane + q] = Math.max(0, Math.min(1, albedo[k + c] || 0));
              if (normal) buf[(6 + c) * plane + q] = Math.max(-1, Math.min(1, normal[k + c] || 0)) * 0.5 + 0.5;
            }
          }
        }
        const res = await this.session.run({ input: new this.ort.Tensor("float32", buf, [1, IN_CH, TH, TW]) });
        const r = res.output.data as Float32Array;
        for (let y = ty.a; y < ty.b; y++)
          for (let x = tx.a; x < tx.b; x++) {
            const q = (y - ty.s) * TW + (x - tx.s),
              k = (y * w + x) * 3;
            for (let c = 0; c < 3; c++) {
              const v = r[c * plane + q];
              out[k + c] = v > 0 ? Math.max(0, puI(v / PU_NORM)) / exposure : 0;
            }
          }
        res.output.dispose?.();
        o.step?.(++done / total);
      }
    return out;
  }
}

// ------------------------------------------------------------ the weights file

/** OIDN's weights for HDR colour with albedo and normal, from the release they come with (checked when downloaded). */
export const OIDN_WEIGHTS = {
  file: "oidn_rt_hdr_alb_nrm.tza",
  url: "https://media.githubusercontent.com/media/RenderKit/oidn-weights/28883d1769d5930e13cf7f1676dd852bd81ed9e7/rt_hdr_alb_nrm.tza",
  size: 1841160,
  sha256: "e586ef2ff48d7fbb7611986405220ed8fc5c13ca79bfc40be4dc742fbf959e1a",
};

/** The SHA-256 of some bytes (hex). */
export async function sha256(b: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", b as Uint8Array<ArrayBuffer>));
  return Array.from(d, (x) => x.toString(16).padStart(2, "0")).join("");
}

// ------------------------------------------------------------ one for the renders

let source: () => Promise<Uint8Array | null> = async () => null;
let shared: Promise<Denoiser | null> | null = null;

/** Where the renders get the weights from (the app: the models folder; tests: their own copy). */
export function setWeightsSource(f: () => Promise<Uint8Array | null>) {
  source = f;
  shared?.then((d) => d?.release());
  shared = null;
}

/** The denoiser the renders share (null while there are no weights, or they are not the right ones). */
export function sharedDenoiser(): Promise<Denoiser | null> {
  shared ??= (async () => {
    const b = await source();
    if (!b || (await sha256(b)) !== OIDN_WEIGHTS.sha256) return null;
    return Denoiser.create(b);
  })()
    .catch(() => null)
    .then((d) => {
      // (tried again next time: the weights may come)
      if (!d) shared = null;
      return d;
    });
  return shared;
}
