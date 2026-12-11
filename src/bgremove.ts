// Background removal for thumbnail layers ("cut out the subject"). Runs the IS-Net general-use segmentation model
// (DIS, Apache-2.0) locally with onnxruntime-web: WebGPU when the WebView has it, WebAssembly otherwise. The model
// (~170 MB) is downloaded once on first use into the app's data folder; nothing leaves the PC.
// The result is a PNG with alpha (optionally with a sticker-style outline) that replaces the layer's media, so the
// layer keeps its position, scale and effects.
import { api, fileUrl, onEvent } from "./backend";
import { status } from "./dialogs";
import { t } from "./i18n";
import { importPaths, rt } from "./media";
import type { Clip } from "./model";
import { sourceTime } from "./player";
import { S, edit, emit, selectClip } from "./store";
import { dialog, h, icon, scrub, toast } from "./ui";

export const MODEL = {
  file: "isnet-general-use.onnx",
  url: "https://github.com/danielgatis/rembg/releases/download/v0.0.0/isnet-general-use.onnx",
  size: 178648008,
  input: 1024,
};

type Ort = typeof import("onnxruntime-web");
type Session = import("onnxruntime-web").InferenceSession;

function modelsDir(): string | null {
  return status?.dataDir ? `${status.dataDir}\\models` : null;
}
export function modelPath(): string | null {
  const d = modelsDir();
  return d ? `${d}\\${MODEL.file}` : null;
}
export async function modelReady(): Promise<boolean> {
  const p = modelPath();
  if (!p) return false;
  const [ok] = await api.filesExist([p]).catch(() => [false]);
  return ok;
}

// ------------------------------------------------------------ model download

/** Asks before the one-time download; resolves true once the model file is in place. */
function downloadDialog(): Promise<boolean> {
  return new Promise((resolve) => {
    const path = modelPath();
    if (!path) return resolve(false);
    let busy = false;
    let done = false;
    const bar = h("div", { class: "pbar-fill" });
    const line = h("div", { class: "q-msg" }, "");
    const prog = h("div", { class: "cut-dl", hidden: true }, h("div", { class: "pbar" }, bar), line);
    const mb = (b: number) => (b / 1048576).toFixed(0);
    const go = h("button", { class: "btn primary" }, icon("download", 14), t("cut.download", { mb: mb(MODEL.size) })) as HTMLButtonElement;
    const cancel = h("button", { class: "btn" }, t("dlg.cancel"));
    let unlisten: (() => void) | null = null;
    const d = dialog(
      t("cut.modelTitle"),
      h(
        "div",
        { class: "form" },
        h("p", { style: "margin:0" }, t("cut.modelText")),
        h("p", { class: "keys-note", style: "margin:0" }, t("cut.modelSource"), " ", h("code", {}, MODEL.url)),
        prog,
      ),
      [cancel, go],
      () => {
        unlisten?.();
        if (busy) api.downloadCancel();
        resolve(done);
      },
    );
    cancel.addEventListener("click", () => d.close());
    go.addEventListener("click", async () => {
      busy = true;
      go.disabled = true;
      prog.hidden = false;
      unlisten = await onEvent<{ received: number; total: number }>("download-progress", (e) => {
        bar.style.width = `${((e.received / (e.total || MODEL.size)) * 100).toFixed(1)}%`;
        line.textContent = `${mb(e.received)} / ${mb(e.total || MODEL.size)} MB`;
      });
      try {
        await api.downloadFile(MODEL.url, path, MODEL.size);
        busy = false;
        done = true;
        d.close();
      } catch (e) {
        busy = false;
        go.disabled = false;
        line.textContent = String(e);
      }
    });
  });
}

// ------------------------------------------------------------ inference

let ortP: Promise<Ort> | null = null;
let session: Session | null = null;
let sessionEp = "";

async function loadOrt(): Promise<Ort> {
  ortP ??= (async () => {
    const [ort, wasm] = await Promise.all([import("onnxruntime-web"), import("onnxruntime-web/ort-wasm-simd-threaded.jsep.wasm?url")]);
    // the WebView is not cross-origin isolated, so WebAssembly runs single-threaded; WebGPU does the heavy lifting
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.wasmPaths = { wasm: wasm.default };
    ort.env.logLevel = "error";
    return ort;
  })();
  return ortP;
}

async function getSession(forceWasm = false): Promise<Session> {
  if (session && (!forceWasm || sessionEp === "wasm")) return session;
  const ort = await loadOrt();
  const bytes = new Uint8Array(await (await fetch(fileUrl(modelPath()!))).arrayBuffer());
  const eps = !forceWasm && "gpu" in navigator ? ["webgpu", "wasm"] : ["wasm"];
  session?.release().catch(() => {});
  session = null;
  for (const ep of eps) {
    try {
      session = await ort.InferenceSession.create(bytes, { executionProviders: [ep], graphOptimizationLevel: "all" });
      sessionEp = ep;
      break;
    } catch (e) {
      if (ep === eps[eps.length - 1]) throw e;
    }
  }
  return session!;
}

export const backendName = () => sessionEp;

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => res(img);
    img.onerror = () => rej(new Error(`cannot read ${src}`));
    img.src = src;
  });
}

/** Foreground probability at the model's input size (row-major, 0..1). */
async function predict(img: CanvasImageSource): Promise<Float32Array> {
  const N = MODEL.input;
  const c = new OffscreenCanvas(N, N);
  const g = c.getContext("2d", { willReadFrequently: true })!;
  g.imageSmoothingQuality = "high";
  g.drawImage(img, 0, 0, N, N);
  const px = g.getImageData(0, 0, N, N).data;
  const plane = N * N;
  const input = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    input[i] = px[i * 4] / 255 - 0.5;
    input[plane + i] = px[i * 4 + 1] / 255 - 0.5;
    input[2 * plane + i] = px[i * 4 + 2] / 255 - 0.5;
  }
  const ort = await loadOrt();
  const run = async (s: Session) => {
    const out = await s.run({ [s.inputNames[0]]: new ort.Tensor("float32", input, [1, 3, N, N]) });
    return out[s.outputNames[0]].getData() as Promise<Float32Array>;
  };
  let pred: Float32Array;
  try {
    pred = await run(await getSession());
  } catch (e) {
    if (sessionEp !== "webgpu") throw e;
    pred = await run(await getSession(true)); // a GPU driver hiccup: retry on the CPU
  }
  let lo = Infinity,
    hi = -Infinity;
  for (let i = 0; i < plane; i++) {
    lo = Math.min(lo, pred[i]);
    hi = Math.max(hi, pred[i]);
  }
  const m = new Float32Array(plane);
  const k = hi > lo ? 1 / (hi - lo) : 0;
  for (let i = 0; i < plane; i++) m[i] = (pred[i] - lo) * k;
  return m;
}

export interface CutOptions {
  /** 0 = model's soft edge, 100 = hard edge */
  edge: number;
  /** outline width in source pixels (0 = none) */
  outline: number;
  outlineColor: string;
}

/** Applies the mask to the full-resolution image and draws the optional outline. Returns a canvas. */
function compose(img: HTMLImageElement | ImageBitmap, mask: Float32Array, o: CutOptions): HTMLCanvasElement {
  const N = MODEL.input;
  const W = img.width,
    H = img.height;
  // mask → alpha (with the edge curve), at model size, then smoothly up-scaled to the image
  const lo = (o.edge / 100) * 0.45,
    hi = 1 - (o.edge / 100) * 0.45;
  const small = new OffscreenCanvas(N, N);
  const sg = small.getContext("2d")!;
  const md = sg.createImageData(N, N);
  for (let i = 0; i < N * N; i++) md.data[i * 4 + 3] = Math.round(Math.min(1, Math.max(0, (mask[i] - lo) / (hi - lo))) * 255);
  sg.putImageData(md, 0, 0);
  const cut = new OffscreenCanvas(W, H);
  const cg = cut.getContext("2d")!;
  cg.drawImage(img, 0, 0);
  cg.globalCompositeOperation = "destination-in";
  cg.imageSmoothingQuality = "high";
  cg.drawImage(small, 0, 0, W, H);

  const r = Math.max(0, Math.round(o.outline));
  const out = h("canvas", { width: W + 2 * r, height: H + 2 * r }) as HTMLCanvasElement;
  const og = out.getContext("2d")!;
  if (r > 0) {
    // sticker outline: the silhouette in the outline colour, stamped around rings up to the outline radius
    const sil = new OffscreenCanvas(W, H);
    const lg = sil.getContext("2d")!;
    lg.drawImage(cut, 0, 0);
    lg.globalCompositeOperation = "source-in";
    lg.fillStyle = o.outlineColor;
    lg.fillRect(0, 0, W, H);
    for (const ring of [1, 2 / 3, 1 / 3]) {
      const rr = r * ring;
      const steps = Math.min(72, Math.max(12, Math.round(rr * 1.5)));
      for (let s = 0; s < steps; s++) {
        const a = (s / steps) * Math.PI * 2;
        og.drawImage(sil, r + Math.cos(a) * rr, r + Math.sin(a) * rr);
      }
    }
  }
  og.drawImage(cut, r, r);
  return out;
}

// ------------------------------------------------------------ the dialog

const isPhoto = (c: Clip) => (c.kind === "image" || c.kind === "video") && !!c.mediaId;

/** The layer's picture as an image: the file itself for stills, the frame shown in the thumbnail for video. */
async function layerImage(c: Clip): Promise<HTMLImageElement> {
  const m = S.project.media.find((x) => x.id === c.mediaId);
  if (!m) throw new Error("media missing");
  if (m.kind === "video") return loadImage(fileUrl(await api.extractFrame(m.path, sourceTime(c, c.start))));
  return loadImage(fileUrl(m.path));
}

export async function cutOutDialog(c: Clip | undefined = S.project.clips.find((x) => S.selClips.has(x.id) && isPhoto(x))) {
  if (!c || !isPhoto(c)) {
    toast(t("cut.pick"));
    return;
  }
  if (!(await modelReady()) && !(await downloadDialog())) return;

  const scale = (c.props.scale?.v[0] ?? 100) / 100 || 1;
  const opts: CutOptions = { edge: 40, outline: 0, outlineColor: "#ffffff" };
  const view = h("div", { class: "cut-view" });
  const info = h("div", { class: "q-msg" }, t("cut.working"));
  const apply = h("button", { class: "btn primary", disabled: true }, icon("check", 14), t("cut.apply")) as HTMLButtonElement;
  let img: HTMLImageElement | null = null;
  let mask: Float32Array | null = null;
  let result: HTMLCanvasElement | null = null;
  let queued = false;
  // big sources with a wide outline take a moment to compose: at most one redraw per frame while dragging
  const redraw = () => {
    if (!img || !mask || queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      result = compose(img!, mask!, opts);
      result.classList.add("cut-canvas");
      view.replaceChildren(result);
    });
  };
  const ctl = (label: string, el: HTMLElement) => h("label", { class: "field" }, h("span", { class: "flabel" }, label), el);
  // the outline is set in thumbnail pixels: the layer may be scaled
  const outline = scrub({ value: 0, step: 0.5, decimals: 0, min: 0, max: 60, unit: " px", onInput: (v) => ((opts.outline = v / scale), redraw()) });
  const edge = scrub({ value: opts.edge, step: 1, decimals: 0, min: 0, max: 100, onInput: (v) => ((opts.edge = v), redraw()) });
  const color = h("input", { type: "color", class: "color", value: opts.outlineColor }) as HTMLInputElement;
  color.addEventListener("input", () => ((opts.outlineColor = color.value), redraw()));
  const d = dialog(
    t("cut.title"),
    h("div", { class: "form" }, view, h("div", { class: "cut-ctl" }, ctl(t("cut.edge"), edge), ctl(t("cut.outline"), outline), ctl(t("cut.outlineColor"), color)), info),
    [h("button", { class: "btn", onclick: () => d.close() }, t("dlg.cancel")), apply],
  );
  d.el.classList.add("dlg-wide");

  try {
    img = await layerImage(c);
    const t0 = performance.now();
    mask = await predict(img);
    info.textContent = t("cut.done", { s: ((performance.now() - t0) / 1000).toFixed(1), ep: sessionEp === "webgpu" ? "GPU" : "CPU" });
    redraw();
    apply.disabled = false;
  } catch (e) {
    info.textContent = String(e);
    return;
  }

  apply.addEventListener("click", async () => {
    if (!result || !status?.grabsDir) return;
    apply.disabled = true;
    try {
      const blob = await new Promise<Blob>((res, rej) => result!.toBlob((b) => (b ? res(b) : rej(new Error("PNG encode failed"))), "image/png"));
      const out = `${status.grabsDir}\\cutout_${Date.now()}.png`;
      await api.writeBinary(out, new Uint8Array(await blob.arrayBuffer()));
      const [m] = await importPaths([out], true);
      if (!m) throw new Error("import failed");
      rt(m.id);
      edit(() => {
        c.mediaId = m.id;
        c.kind = "image";
        c.in = 0;
        c.speed = 1;
        if (!/✂/.test(c.name)) c.name = `${c.name} ✂`;
      });
      selectClip(c);
      emit("project", "media", "view");
      d.close();
      toast(t("cut.applied"));
    } catch (e) {
      apply.disabled = false;
      info.textContent = String(e);
    }
  });
}

export const canCutOut = isPhoto;

/**
 * The main subject of a picture as a mask (alpha = subject, soft edge), for Paint's Select Subject and Object
 * Selection. Asks to download the model the first time; null when it is not available.
 */
export async function subjectMask(src: HTMLCanvasElement): Promise<HTMLCanvasElement | null> {
  if (!(await modelReady()) && !(await downloadDialog())) return null;
  const m = await predict(src);
  const N = MODEL.input;
  const small = document.createElement("canvas");
  small.width = small.height = N;
  const sg = small.getContext("2d")!;
  const md = sg.createImageData(N, N);
  for (let i = 0; i < N * N; i++) md.data[i * 4 + 3] = Math.round(Math.min(1, Math.max(0, (m[i] - 0.15) / 0.7)) * 255);
  sg.putImageData(md, 0, 0);
  const out = document.createElement("canvas");
  out.width = src.width;
  out.height = src.height;
  const og = out.getContext("2d")!;
  og.imageSmoothingQuality = "high";
  og.drawImage(small, 0, 0, src.width, src.height);
  return out;
}
