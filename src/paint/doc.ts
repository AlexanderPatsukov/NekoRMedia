// Paint documents: a stack of layers (pixels, groups, adjustment layers) with blend modes, masks and clipping,
// a selection, paths, alpha channels and an undo history.
// History is copy-on-write: a step keeps the previous layer list, and a layer whose pixels change gets a new canvas,
// so a step costs one canvas of the layer that changed.
// The layer list is flat (layers[0] is the bottom); a layer inside a group names it in `parent`, and siblings are
// stacked in list order.
import { uid } from "../model";
import { t } from "../i18n";
import { drawLayer, type LayerFx } from "./layerfx";
import type { TextData } from "./text";
import { applyAdj, type Adj } from "./adjust";
import { subsPath, type PathData, type SubPath, type VecShape } from "./paths";
import { cssBlend, gpuCompose, gpuComposeView, gpuMaskBounds, gpuMaskOf, gpuNear, gpuNearComposed, gpuReadPart, type ExtraBlend } from "./gpu";
import { fxDerive, fxPatterns, fxTake, fxTouch } from "./layerfx";
import { addStops, type Grad } from "./gradient";

export type Blend = GlobalCompositeOperation | ExtraBlend;

export interface SmartFilter {
  id: string;
  kind: string;
  v: number[];
  on: boolean;
}
/** A smart object: the original pixels and how they are placed, so scaling never loses quality. */
export interface Smart {
  src: HTMLCanvasElement;
  /** placement of the source: centre, size (negative = flipped), angle; then any four-sided shape or a warp mesh */
  geo: { cx: number; cy: number; w: number; h: number; rot: number; quad: [number, number][] | null; warp: [number, number][] | null };
  filters: SmartFilter[];
}

/** Blend If ranges, 0..255: black low, black high, white low, white high (split sliders fade between the pairs). */
export type Range4 = [number, number, number, number];
/** "Blend If" (Blending Options): which pixels of this layer show, by this layer's and the underlying values,
 *  for grey, red, green and blue (index 0..3). */
export interface BlendIf {
  src: Range4[];
  dst: Range4[];
}
export const BIF_FULL: Range4 = [0, 0, 255, 255];
export const defaultBlendIf = (): BlendIf => ({ src: [0, 1, 2, 3].map(() => [...BIF_FULL] as Range4), dst: [0, 1, 2, 3].map(() => [...BIF_FULL] as Range4) });
const rangeOn = (r: Range4) => r[0] > 0 || r[1] > 0 || r[2] < 255 || r[3] < 255;
/** The ranges, or null when they let everything through. */
export const blendIfOn = (b: BlendIf | undefined): BlendIf | null => (b && (b.src.some(rangeOn) || b.dst.some(rangeOn)) ? b : null);
/** How much a value (0..255) passes a range. */
export function rangeWeight(v: number, r: Range4): number {
  if (v < r[0] || v > r[3]) return 0;
  if (v < r[1]) return (v - r[0]) / Math.max(1e-6, r[1] - r[0]);
  if (v > r[2]) return (r[3] - v) / Math.max(1e-6, r[3] - r[2]);
  return 1;
}

export type FillStyle = "linear" | "radial" | "angle" | "reflected" | "diamond";
/** A fill layer's content (Layer → New Fill Layer): it covers the whole document, the mask shapes it. */
export type FillContent =
  | { type: "color"; color: string }
  | { type: "gradient"; grad: Grad; style: FillStyle; angle: number; scale: number; reverse: boolean }
  | { type: "pattern"; pattern: string; scale: number };

/** A vector mask: a path that shows the layer inside it (sharp edges at any size). */
export interface VMask {
  subs: SubPath[];
  off?: boolean;
  invert?: boolean;
}

/** An animation frame: the layers' state (as a comp keeps it) and its delay in milliseconds. */
export interface AnimFrame {
  id: string;
  delay: number;
  state: LayerComp;
}

/** A layer comp: a saved state of the layers panel (visibility, position, appearance). */
export interface LayerComp {
  id: string;
  name: string;
  vis: boolean;
  pos: boolean;
  app: boolean;
  layers: Record<string, { visible: boolean; at?: [number, number]; opacity?: number; blend?: Blend; fx?: LayerFx; blendIf?: BlendIf }>;
}

export interface Layer {
  id: string;
  name: string;
  canvas: HTMLCanvasElement;
  visible: boolean;
  /** 0..1 */
  opacity: number;
  blend: Blend;
  /** painting keeps the layer's transparency (only existing pixels change) */
  lockAlpha?: boolean;
  /** nothing changes the layer (no painting, no moving) */
  lockAll?: boolean;
  /** the layer cannot be moved or transformed */
  lockPos?: boolean;
  /** layer style (drop shadow, stroke, overlays…) */
  fx?: LayerFx;
  /** a text layer's text and settings; it stays editable while `textFor` is still the layer's canvas */
  text?: TextData;
  textFor?: HTMLCanvasElement;
  /** a vector shape layer, editable while `vecFor` is still the layer's canvas */
  vec?: VecShape;
  vecFor?: HTMLCanvasElement;
  /** group, adjustment or fill layer (plain pixel layers have none) */
  kind?: "group" | "adjust" | "fill";
  /** fill layers: what they are filled with (the canvas is rendered from it) */
  fillc?: FillContent;
  /** Blend If ranges */
  blendIf?: BlendIf;
  /** knockout: the layer's shape shows what is under its group (shallow) or the background (deep) */
  knockout?: "shallow" | "deep";
  /** vector mask (works together with the pixel mask) */
  vmask?: VMask;
  /** the group this layer is in */
  parent?: string;
  /** groups: folded in the layers panel */
  collapsed?: boolean;
  /** groups: blend "pass through" (children blend straight with what is under the group) */
  pass?: boolean;
  /** groups: an artboard's rectangle (its children are clipped to it) */
  board?: [number, number, number, number];
  /** adjustment layers: the correction */
  adj?: Adj;
  /** layer mask: doc-sized, grey (white shows, black hides) */
  mask?: HTMLCanvasElement;
  maskOff?: boolean;
  /** clipped to the layer below (a clipping mask) */
  clip?: boolean;
  smart?: Smart;
}

/** The text of a layer that is still editable text (nothing painted on it since). */
export const liveText = (l: Layer | undefined): TextData | null => (l?.text && l.textFor === l.canvas ? l.text : null);
export const liveVec = (l: Layer | undefined): VecShape | null => (l?.vec && l.vecFor === l.canvas ? l.vec : null);
/** A layer whose own pixels tools can change. */
export const isPixel = (l: Layer | undefined) => !!l && !l.kind;

export interface Selection {
  /** doc-sized, alpha = selected */
  mask: HTMLCanvasElement;
  /** outline for a single rect / ellipse / lasso shape; null after combining or inverting (the edge is drawn instead) */
  path: Path2D | null;
  /** selected pixels' bounding box */
  bounds: [number, number, number, number];
}

export interface Channel {
  id: string;
  name: string;
  /** grey, opaque: white = selected */
  canvas: HTMLCanvasElement;
}

interface State {
  w: number;
  h: number;
  layers: Layer[];
  active: string;
  sel: Selection | null;
  paths: PathData[];
  channels: Channel[];
  guides: { v: number[]; h: number[] };
  depth: 8 | 16;
  /** the step that led from this state to the next one */
  label: string;
}

/** In Photoshop's order (groups: normal, darken, lighten, contrast, comparative, colour). */
export const BLENDS: Blend[] = [
  "source-over", "dissolve",
  "darken", "multiply", "color-burn", "linear-burn", "darker-color",
  "lighten", "screen", "color-dodge", "linear-dodge", "lighter-color",
  "overlay", "soft-light", "hard-light", "vivid-light", "linear-light", "pin-light", "hard-mix",
  "difference", "exclusion", "subtract", "divide",
  "hue", "saturation", "color", "luminosity",
];

/** undo steps a document keeps, and the bytes of pixels they alone may hold (Edit → Preferences) */
export const historyLimits = { states: 80, bytes: 1.6e9 };

// ---------------------------------------------------------- scratch disk
// Pixels only the undo history holds go to files in a scratch folder once they pass `historyLimits.bytes`, instead
// of the oldest steps being forgotten. A canvas sent there is shrunk to 1×1 in place (its memory goes back, every
// history step that refers to it still does) and filled again from its file before a step that needs it comes back.

/** Where history pixels go (set by the editor from Edit → Preferences); `dir` empty = forget old steps instead. */
export const scratch = {
  dir: "",
  /** bytes the scratch files may take in all */
  limit: 50e9,
  /** bytes they take now */
  used: 0,
  write: async (_path: string, _bytes: Uint8Array): Promise<void> => {},
  read: async (_path: string): Promise<Uint8Array> => new Uint8Array(),
  remove: async (_path: string): Promise<void> => {},
};
interface Spilled {
  file: string;
  w: number;
  h: number;
  deep: boolean;
  bytes: number;
  /** the pixels while their file is still being written */
  pending: Uint8Array | null;
}
const spilled = new Map<HTMLCanvasElement, Spilled>();
const loading = new Map<HTMLCanvasElement, Promise<void>>();
let spillNo = 0;
/** Whether a canvas's pixels are in the scratch folder just now. */
export const isSpilled = (c: HTMLCanvasElement) => spilled.has(c);

async function spillCanvas(c: HTMLCanvasElement, tag: string) {
  const deep = deepSet.has(c);
  const w = c.width,
    h = c.height;
  const g = c.getContext("2d", { willReadFrequently: true })!;
  const data = deep ? (g.getImageData(0, 0, w, h, { pixelFormat: "rgba-float16" } as ImageDataSettings).data as unknown as Float16Array) : g.getImageData(0, 0, w, h).data;
  const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  const rec: Spilled = { file: `${scratch.dir}\\${tag}_${++spillNo}.raw`, w, h, deep, bytes: bytes.length, pending: bytes };
  spilled.set(c, rec);
  // the canvas keeps its context (and colour type); shrinking it lets its pixel memory go
  c.width = 1;
  c.height = 1;
  try {
    await scratch.write(rec.file, bytes);
    rec.pending = null;
    scratch.used += rec.bytes;
  } catch (e) {
    console.warn("scratch disk", e);
  }
}
/** Fills a spilled canvas again from its file. */
export function unspill(c: HTMLCanvasElement): Promise<void> {
  const r = spilled.get(c);
  if (!r) return Promise.resolve();
  const busy = loading.get(c);
  if (busy) return busy;
  const job = (async () => {
    const bytes = r.pending ?? (await scratch.read(r.file));
    if (spilled.get(c) !== r) return;
    c.width = r.w;
    c.height = r.h;
    const g = c.getContext("2d")!;
    if (r.deep) {
      const Img = ImageData as unknown as new (d: Float16Array, w: number, h: number, s: object) => ImageData;
      g.putImageData(new Img(new Float16Array(bytes.slice().buffer), r.w, r.h, { pixelFormat: "rgba-float16" }), 0, 0);
    } else g.putImageData(new ImageData(new Uint8ClampedArray(bytes.slice().buffer), r.w, r.h), 0, 0);
    spilled.delete(c);
    if (!r.pending) {
      scratch.used -= r.bytes;
      void scratch.remove(r.file).catch(() => {});
    }
  })().finally(() => loading.delete(c));
  loading.set(c, job);
  return job;
}
/** Lets go of a spilled canvas nothing refers to any more (its file is removed). */
function forget(c: HTMLCanvasElement) {
  const r = spilled.get(c);
  if (!r || loading.has(c)) return;
  spilled.delete(c);
  if (!r.pending) {
    scratch.used -= r.bytes;
    void scratch.remove(r.file).catch(() => {});
  }
}

// ---------------------------------------------------------- 16 bits a channel
// A 16-bit document's canvases hold half floats (the 2D canvas's "float16" colour type): drawing, blending,
// transforms and the canvas filters keep that precision, and `readPx` / `writePx` give code that works on pixels
// numbers 0..255 with fractions. Canvases made while a 16-bit document is the active one are 16-bit too.

let deepNow = false;
const deepSet = new WeakSet<HTMLCanvasElement>();
/** Whether new canvases are 16-bit (the editor sets it from the active document). */
export function setDeep(on: boolean) {
  deepNow = on;
}
export const deepMode = () => deepNow;
/** Whether a canvas holds 16-bit (half float) pixels. */
export const isDeep = (c: HTMLCanvasElement) => deepSet.has(c);
/** Bytes a canvas's pixels take. */
export const canvasBytes = (c: HTMLCanvasElement) => c.width * c.height * (deepSet.has(c) ? 8 : 4);

/** Pixels a canvas can hold (the browser's limit: a bigger canvas stays blank). */
export const MAX_AREA = 16384 * 16384;
export const MAX_SIDE = 65535;
export const tooBig = (w: number, h: number) => w * h > MAX_AREA || w > MAX_SIDE || h > MAX_SIDE;
/** A size scaled down (aspect kept) until it fits a canvas; the same size when it does. */
export function fitSize(w: number, h: number): [number, number] {
  if (!tooBig(w, h)) return [w, h];
  const k = Math.min(Math.sqrt(MAX_AREA / (w * h)), MAX_SIDE / w, MAX_SIDE / h);
  return [Math.max(1, Math.floor(w * k)), Math.max(1, Math.floor(h * k))];
}
/** The error for a picture larger than a canvas can hold. */
export const tooBigError = (w: number, h: number) => new Error(t("big.tooBig", { w, h, mp: Math.round((w * h) / 1e6), max: Math.round(MAX_AREA / 1e6) }));

export function canvas(w: number, h: number, deep = deepNow): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  if (deep) {
    // the colour type is fixed by the first getContext call, so it is made here
    c.getContext("2d", { colorType: "float16" } as CanvasRenderingContext2DSettings);
    deepSet.add(c);
  }
  return c;
}
/** A copy of a canvas at the given depth. */
export function canvasAt(src: HTMLCanvasElement, deep: boolean): HTMLCanvasElement {
  const c = canvas(src.width, src.height, deep);
  ctx2d(c).drawImage(src, 0, 0);
  return c;
}

/** Pixel numbers 0..255, RGBA: whole numbers from an 8-bit canvas, with fractions (a Float32Array) from a 16-bit one. */
export type Px = Uint8ClampedArray<ArrayBuffer> | Float32Array<ArrayBuffer>;
export function readPx(c: HTMLCanvasElement, x = 0, y = 0, w = c.width, h = c.height): Px {
  const g = c.getContext("2d", { willReadFrequently: true })!;
  if (!deepSet.has(c)) return g.getImageData(x, y, w, h).data;
  const s = g.getImageData(x, y, w, h, { pixelFormat: "rgba-float16" } as ImageDataSettings).data as unknown as Float16Array;
  const o = new Float32Array(s.length);
  for (let i = 0; i < s.length; i++) o[i] = s[i] * 255;
  return o;
}
/** Puts `readPx` numbers back (clamped to 0..255); either kind goes into either kind of canvas. */
export function writePx(c: HTMLCanvasElement, px: Px, w: number, h: number, x = 0, y = 0) {
  const g = ctx2d(c);
  if (px instanceof Uint8ClampedArray) {
    g.putImageData(new ImageData(px as Uint8ClampedArray<ArrayBuffer>, w, h), x, y);
    return;
  }
  if (!deepSet.has(c)) {
    g.putImageData(new ImageData(Uint8ClampedArray.from(px), w, h), x, y);
    return;
  }
  const d = new Float16Array(px.length);
  for (let i = 0; i < px.length; i++) {
    const v = px[i] / 255;
    d[i] = v < 0 ? 0 : v > 1 ? 1 : v;
  }
  const Img = ImageData as unknown as new (d: Float16Array, w: number, h: number, s: object) => ImageData;
  g.putImageData(new Img(d, w, h, { pixelFormat: "rgba-float16" }), x, y);
}
/**
 * Pixels of a canvas as `readPx` numbers with their size: what pixel code works on so it keeps 16-bit precision
 * (Float32Array 0..255 with fractions for a 16-bit canvas, Uint8ClampedArray for an 8-bit one).
 */
export interface Pix {
  data: Px;
  width: number;
  height: number;
}
export function readPix(c: HTMLCanvasElement, x = 0, y = 0, w = c.width, h = c.height): Pix {
  return { data: readPx(c, x, y, w, h), width: w, height: h };
}
/** Empty (transparent) pixels: 16-bit ones when `deep`. */
export function newPix(w: number, h: number, deep = deepNow): Pix {
  return { data: deep ? new Float32Array(w * h * 4) : new Uint8ClampedArray(w * h * 4), width: w, height: h };
}
/** A new array of the same kind as `p`: a copy of it, or `n` zeros. */
export function likePx(p: Px, n?: number): Px {
  if (n === undefined) return p instanceof Float32Array ? new Float32Array(p) : new Uint8ClampedArray(p);
  return p instanceof Float32Array ? new Float32Array(n) : new Uint8ClampedArray(n);
}
/** Whether pixels are 16-bit ones. */
export const deepPx = (p: Px) => p instanceof Float32Array;
/** A new canvas holding pixels (16-bit for 16-bit pixels). */
export function pixCanvas(p: Pix): HTMLCanvasElement {
  const c = canvas(p.width, p.height, deepPx(p.data));
  writePx(c, p.data, p.width, p.height);
  return c;
}
export function ctx2d(c: HTMLCanvasElement): CanvasRenderingContext2D {
  return c.getContext("2d", { willReadFrequently: false })!;
}
export function cloneCanvas(src: HTMLCanvasElement): HTMLCanvasElement {
  const c = canvas(src.width, src.height, deepNow || deepSet.has(src));
  ctx2d(c).drawImage(src, 0, 0);
  return c;
}
/** A grey canvas filled with one value (masks and channels). */
export function greyCanvas(w: number, h: number, white: boolean): HTMLCanvasElement {
  const c = canvas(w, h);
  const g = ctx2d(c);
  g.fillStyle = white ? "#ffffff" : "#000000";
  g.fillRect(0, 0, w, h);
  return c;
}
/** A selection mask (alpha) as a grey canvas (white = selected). */
export function alphaToGrey(m: HTMLCanvasElement): HTMLCanvasElement {
  const c = greyCanvas(m.width, m.height, false);
  const g = ctx2d(c);
  const w = canvas(m.width, m.height);
  const wg = ctx2d(w);
  wg.drawImage(m, 0, 0);
  wg.globalCompositeOperation = "source-in";
  wg.fillStyle = "#fff";
  wg.fillRect(0, 0, m.width, m.height);
  g.drawImage(w, 0, 0);
  return c;
}

const alphaCache = new WeakMap<HTMLCanvasElement, HTMLCanvasElement>();
/** A grey mask as alpha (white = opaque), cached per canvas (masks are copy-on-write too). */
/** The mask was painted on in place within `r` (left out: anywhere): its alpha follows. */
function maskAlphaAgain(m: HTMLCanvasElement, r?: Rect) {
  const hit = alphaCache.get(m);
  if (!hit) return;
  if (!r) {
    alphaCache.delete(m);
    return;
  }
  const x = Math.max(0, Math.floor(r[0])),
    y = Math.max(0, Math.floor(r[1]));
  const w = Math.min(m.width, Math.ceil(r[0] + r[2])) - x,
    h = Math.min(m.height, Math.ceil(r[1] + r[3])) - y;
  if (w <= 0 || h <= 0) return;
  const img = m.getContext("2d", { willReadFrequently: true })!.getImageData(x, y, w, h);
  const p = img.data;
  for (let i = 0; i < p.length; i += 4) {
    const a = ((p[i] * 77 + p[i + 1] * 151 + p[i + 2] * 28) >> 8) * (p[i + 3] / 255);
    p[i] = p[i + 1] = p[i + 2] = 0;
    p[i + 3] = a;
  }
  ctx2d(hit).putImageData(img, x, y);
}

export function maskAlpha(m: HTMLCanvasElement): HTMLCanvasElement {
  const hit = alphaCache.get(m);
  if (hit) return hit;
  const { width: w, height: h } = m;
  const img = m.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, w, h);
  const p = img.data;
  for (let i = 0; i < p.length; i += 4) {
    const a = ((p[i] * 77 + p[i + 1] * 151 + p[i + 2] * 28) >> 8) * (p[i + 3] / 255);
    p[i] = p[i + 1] = p[i + 2] = 0;
    p[i + 3] = a;
  }
  const out = canvas(w, h);
  ctx2d(out).putImageData(img, 0, 0);
  alphaCache.set(m, out);
  return out;
}

/** A fill layer's pixels. */
export function renderFill(f: FillContent, w: number, h: number): HTMLCanvasElement {
  const c = canvas(w, h);
  const g = ctx2d(c);
  if (f.type === "color") {
    g.fillStyle = f.color;
    g.fillRect(0, 0, w, h);
    return c;
  }
  if (f.type === "pattern") {
    const p = fxPatterns.get(f.pattern);
    if (p) {
      const pat = g.createPattern(p, "repeat")!;
      const k = Math.max(0.01, f.scale / 100);
      pat.setTransform(new DOMMatrix().scale(k, k));
      g.fillStyle = pat;
      g.fillRect(0, 0, w, h);
    }
    return c;
  }
  // gradients: per pixel along the angle (like the gradient tool), so every style is exact
  const lut = gradLutOf(f.grad, f.reverse);
  const a = (f.angle * Math.PI) / 180;
  const ca = Math.cos(a),
    sa = -Math.sin(a);
  const half = ((Math.abs(ca) * w + Math.abs(sa) * h) / 2) * Math.max(0.01, f.scale / 100);
  const cx = w / 2,
    cy = h / 2;
  const img = g.createImageData(w, h);
  const p = img.data;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const dx = x + 0.5 - cx,
        dy = y + 0.5 - cy;
      const u = (dx * ca + dy * sa) / half;
      const v = (-dx * sa + dy * ca) / half;
      let t: number;
      if (f.style === "linear") t = (u + 1) / 2;
      else if (f.style === "reflected") t = Math.abs(u);
      else if (f.style === "radial") t = Math.hypot(u, v);
      else if (f.style === "diamond") t = Math.abs(u) + Math.abs(v);
      else t = ((Math.atan2(-v, u) / (2 * Math.PI)) + 1) % 1;
      const k = Math.round(Math.min(1, Math.max(0, t)) * 255) * 4;
      const i = (y * w + x) * 4;
      p[i] = lut[k];
      p[i + 1] = lut[k + 1];
      p[i + 2] = lut[k + 2];
      p[i + 3] = lut[k + 3];
    }
  g.putImageData(img, 0, 0);
  return c;
}
/** A gradient as 256 RGBA entries. */
function gradLutOf(gr: Grad, reverse: boolean): Uint8ClampedArray {
  const c = canvas(256, 1);
  const g = ctx2d(c);
  const cg = g.createLinearGradient(0, 0, 256, 0);
  addStops(cg, gr, reverse);
  g.fillStyle = cg;
  g.fillRect(0, 0, 256, 1);
  const d = c.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, 256, 1).data;
  return d;
}

const vmaskCache = new WeakMap<VMask, { w: number; h: number; c: HTMLCanvasElement }>();
/** A vector mask as a grey mask (white inside the path). */
export function vmaskCanvas(v: VMask, w: number, h: number): HTMLCanvasElement {
  const hit = vmaskCache.get(v);
  if (hit && hit.w === w && hit.h === h) return hit.c;
  const c = greyCanvas(w, h, !!v.invert);
  const g = ctx2d(c);
  g.fillStyle = v.invert ? "#000" : "#fff";
  g.fill(subsPath(v.subs), "nonzero");
  vmaskCache.set(v, { w, h, c });
  return c;
}
const comboCache = new WeakMap<HTMLCanvasElement, { v: HTMLCanvasElement; out: HTMLCanvasElement }>();
/** The mask a layer is drawn through: its pixel mask (or `raster`) and its vector mask together; undefined for none. */
export function layerMask(l: Layer, w: number, h: number, raster: HTMLCanvasElement | undefined = l.maskOff ? undefined : l.mask): HTMLCanvasElement | undefined {
  const v = l.vmask && !l.vmask.off && l.vmask.subs.length ? vmaskCanvas(l.vmask, w, h) : undefined;
  if (!v) return raster;
  if (!raster) return v;
  const hit = comboCache.get(raster);
  if (hit && hit.v === v) return hit.out;
  const out = cloneCanvas(raster);
  const g = ctx2d(out);
  g.globalCompositeOperation = "multiply";
  g.drawImage(v, 0, 0);
  comboCache.set(raster, { v, out });
  return out;
}

/** The CPU path's Blend If: the layer's pixels faded by its values and those of what is under it. */
export function blendIfCut(c: HTMLCanvasElement, under: HTMLCanvasElement, b: BlendIf): HTMLCanvasElement {
  const w = c.width,
    h = c.height;
  const out = cloneCanvas(c);
  const og = out.getContext("2d", { willReadFrequently: true })!;
  const img = og.getImageData(0, 0, w, h);
  const p = img.data;
  const u = under.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, w, h).data;
  const lum = (r: number, g: number, bl: number) => r * 0.299 + g * 0.587 + bl * 0.114;
  for (let i = 0; i < p.length; i += 4) {
    if (!p[i + 3]) continue;
    const k =
      rangeWeight(lum(p[i], p[i + 1], p[i + 2]), b.src[0]) * rangeWeight(p[i], b.src[1]) * rangeWeight(p[i + 1], b.src[2]) * rangeWeight(p[i + 2], b.src[3]) *
      rangeWeight(lum(u[i], u[i + 1], u[i + 2]), b.dst[0]) * rangeWeight(u[i], b.dst[1]) * rangeWeight(u[i + 1], b.dst[2]) * rangeWeight(u[i + 2], b.dst[3]);
    p[i + 3] *= k;
  }
  og.putImageData(img, 0, 0);
  return out;
}
/** The 8 Blend If ranges as 32 numbers 0..1 (the GPU's uniform). */
export const blendIfFlat = (b: BlendIf): number[] => [...b.src, ...b.dst].flatMap((r) => r.map((v) => v / 255));

const maskedCache = new WeakMap<HTMLCanvasElement, { mask: HTMLCanvasElement; out: HTMLCanvasElement }>();
/** A layer's pixels through its mask (cached per pixels and mask, so the layer style's cache keeps working). */
export function maskedPixels(c: HTMLCanvasElement, mask: HTMLCanvasElement): HTMLCanvasElement {
  // the pixels or the mask painted on since (a stroke): only that part again, and the style hears of it
  const n = fxTake(c),
    nm = fxTake(mask);
  const hit = maskedCache.get(c);
  if (hit && (hit.mask === mask || (nm?.base === hit.mask && nm.r))) {
    const r = !n && !nm ? null : n && !n.r ? undefined : nm && !nm.r ? undefined : joinRects(n?.r, nm?.r);
    if (nm) maskAlphaAgain(mask, nm.base ? undefined : nm.r);
    if (r !== null) {
      const g = ctx2d(hit.out);
      const [x, y, w, h] = r ?? [0, 0, c.width, c.height];
      // clipped: "destination-in" would clear everything outside what it draws
      g.save();
      g.beginPath();
      g.rect(x, y, w, h);
      g.clip();
      g.clearRect(x, y, w, h);
      g.globalCompositeOperation = "source-over";
      g.drawImage(c, 0, 0);
      g.globalCompositeOperation = "destination-in";
      g.drawImage(maskAlpha(mask), 0, 0);
      g.restore();
      fxTouch(hit.out, r);
    }
    hit.mask = mask;
    return hit.out;
  }
  const out = cloneCanvas(c);
  const g = ctx2d(out);
  g.globalCompositeOperation = "destination-in";
  g.drawImage(maskAlpha(mask), 0, 0);
  g.globalCompositeOperation = "source-over";
  // a stroke's live view of the pixels: the style of the masked pixels as they were, with the stroke's part again
  const was = n?.base && n.r ? maskedCache.get(n.base) : undefined;
  if (was && was.mask === mask && !nm) fxDerive(out, was.out, n!.r!);
  maskedCache.set(c, { mask, out });
  return out;
}

function joinRects(a: Rect | undefined, b: Rect | undefined): Rect {
  if (!a || !b) return (a ?? b)!;
  const x = Math.min(a[0], b[0]),
    y = Math.min(a[1], b[1]);
  return [x, y, Math.max(a[0] + a[2], b[0] + b[2]) - x, Math.max(a[1] + a[3], b[1] + b[3]) - y];
}

/** Scratch canvases reused while compositing (one per nesting depth and purpose). */
const temps = new Map<string, HTMLCanvasElement>();
function temp(key: string, w: number, h: number): HTMLCanvasElement {
  let c = temps.get(key);
  if (!c || c.width !== w || c.height !== h) {
    c = canvas(w, h);
    temps.set(key, c);
  }
  const g = ctx2d(c);
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.globalAlpha = 1;
  g.globalCompositeOperation = "source-over";
  g.clearRect(0, 0, w, h);
  return c;
}

export interface Override {
  id: string;
  canvas: HTMLCanvasElement;
  /** the canvas replaces the layer's mask, not its pixels */
  mask?: boolean;
  /** several layers at once (moving a group or picked layers): pixels by layer id */
  many?: Map<string, HTMLCanvasElement>;
  /**
   * What of `canvas` changed since the graphics card last took it (x, y, w, h): only that part is sent again, so a
   * stroke on a big picture does not send the whole layer every frame. Null: nothing changed; left out: all of it.
   */
  dirty?: Rect | null;
}
/** x, y, width, height */
export type Rect = [number, number, number, number];

/** A paragraph or character style (Window → Text Styles) */
export interface TextPreset {
  id: string;
  name: string;
  kind: "char" | "para";
  st: Partial<import("./text").TextStyle>;
}

export class PaintDoc {
  id = uid("p");
  name: string;
  /** .nvpaint file it was opened from or saved to */
  path: string | null = null;
  dirty = false;
  /** opened from a timeline image clip: "Insert into video" swaps that clip's picture */
  link: { clipId: string } | null = null;
  /**
   * a picture from another tab (a 3D model's texture, a Record tab image): the header button sends it back, without the
   * UV layout layer when there is one (not saved with the file). `label` is the button's text key, `key` finds it again.
   */
  back: { uvLayer: string; send: (c: HTMLCanvasElement) => void; label?: string; key?: string } | null = null;
  w: number;
  h: number;
  layers: Layer[] = [];
  active = "";
  sel: Selection | null = null;
  paths: PathData[] = [];
  channels: Channel[] = [];
  guides: { v: number[]; h: number[] } = { v: [], h: [] };
  /** layer comps (Window → Layer Comps) */
  comps: LayerComp[] = [];
  /** animation frames (Window → Timeline): each a state of the layers and how long it shows */
  frames: AnimFrame[] = [];
  /** the frame shown (the layers are in its state) */
  frame = 0;
  /** times the animation plays (0 = forever) */
  loops = 0;
  /** paragraph and character styles */
  textStyles: TextPreset[] = [];
  /** the colour profile its pixels are in (see icc.ts) */
  profile = "srgb";
  /** Image → Mode: RGB, or CMYK (colours kept printable on `press`) or Lab (the channels shown as Lab) */
  mode: "rgb" | "cmyk" | "lab" = "rgb";
  /** Image → Mode → 8 / 16 Bits/Channel: 16 keeps every canvas in half floats (see `setDeep`) */
  depth: 8 | 16 = 8;
  press = "coated";
  /** view:
 zoom, the screen position of the document's top-left corner (CSS px) and the view's rotation; null = fit */
  view: { zoom: number; x: number; y: number; rot?: number } | null = null;
  private undoStack: State[] = [];
  private redoStack: State[] = [];
  /** bumped on every change (the editor re-composites when it moves) */
  rev = 0;
  /** `rev` at the last autosave */
  autoRev = -1;
  /** the name a history step gets when `push` is not given one (the editor sets it to the current command) */
  static label: () => string = () => "Edit";
  /** redraws the editor (pixels came back from the scratch folder) */
  static refresh: () => void = () => {};

  constructor(name: string, w: number, h: number, fill: string | null = "#ffffff", depth: 8 | 16 = 8) {
    if (tooBig(Math.round(w), Math.round(h))) throw tooBigError(Math.round(w), Math.round(h));
    this.name = name;
    this.w = Math.round(w);
    this.h = Math.round(h);
    this.depth = depth;
    const bg = canvas(this.w, this.h, depth === 16);
    if (fill) {
      const g = ctx2d(bg);
      g.fillStyle = fill;
      g.fillRect(0, 0, this.w, this.h);
    }
    const l = this.makeLayer(fill ? "Background" : "Layer 1", bg);
    this.layers = [l];
    this.active = l.id;
  }

  makeLayer(name: string, c?: HTMLCanvasElement): Layer {
    return { id: uid("l"), name, canvas: c ?? canvas(this.w, this.h, this.depth === 16), visible: true, opacity: 1, blend: "source-over" };
  }
  makeGroup(name: string): Layer {
    return { ...this.makeLayer(name), kind: "group", pass: true };
  }
  makeAdjust(name: string, adj: Adj): Layer {
    return { ...this.makeLayer(name), kind: "adjust", adj, mask: greyCanvas(this.w, this.h, true) };
  }

  private state(label = ""): State {
    return {
      w: this.w,
      h: this.h,
      layers: [...this.layers],
      active: this.active,
      sel: this.sel,
      paths: this.paths,
      channels: this.channels,
      guides: this.guides,
      depth: this.depth,
      label,
    };
  }
  private restore(s: State) {
    this.w = s.w;
    this.h = s.h;
    this.layers = [...s.layers];
    this.active = s.active;
    this.sel = s.sel;
    this.paths = s.paths;
    this.channels = s.channels;
    this.guides = s.guides;
    this.depth = s.depth;
    // a step brought back without `ready` first: its pixels are fetched and the picture drawn again after
    const away = new Set<HTMLCanvasElement>();
    PaintDoc.canvasesOf(s, away);
    for (const c of away) if (spilled.has(c)) void unspill(c).then(() => (this.touch(), PaintDoc.refresh()));
    if (!this.layer()) this.active = this.layers[this.layers.length - 1]?.id ?? "";
    this.touch();
  }
  touch() {
    this.rev++;
    this.dirty = true;
  }

  /** Records the current state as one undo step (call before changing anything). */
  push(label?: string) {
    this.undoStack.push(this.state(label ?? PaintDoc.label()));
    if (this.undoStack.length > historyLimits.states) this.undoStack.shift();
    this.redoStack.length = 0;
    this.trimHistory();
    this.touch();
  }
  /** The canvases a state (or the document now) refers to. */
  private static canvasesOf(st: { layers: Layer[]; channels: Channel[] }, set: Set<HTMLCanvasElement>) {
    for (const l of st.layers) {
      set.add(l.canvas);
      if (l.mask) set.add(l.mask);
    }
    for (const c of st.channels) set.add(c.canvas);
  }
  /** Canvases only the history holds (not the document now), oldest steps first, each once. */
  private historyOnly(): HTMLCanvasElement[] {
    const live = new Set<HTMLCanvasElement>();
    PaintDoc.canvasesOf(this, live);
    const out = new Set<HTMLCanvasElement>();
    for (const st of [...this.undoStack, ...[...this.redoStack].reverse()]) {
      const own = new Set<HTMLCanvasElement>();
      PaintDoc.canvasesOf(st, own);
      for (const c of own) if (!live.has(c)) out.add(c);
    }
    return [...out];
  }
  /** Spilled canvases of this document (their files go when no step refers to them). */
  private spills = new Set<HTMLCanvasElement>();
  private spilling = false;
  /**
   * Keeps the pixels only history holds under `historyLimits.bytes`: with a scratch folder the oldest go to disk,
   * without one (or once the folder is full) the oldest steps are forgotten.
   */
  private trimHistory() {
    for (;;) {
      let bytes = 0;
      for (const c of this.historyOnly()) if (!spilled.has(c)) bytes += canvasBytes(c);
      if (bytes <= historyLimits.bytes || this.undoStack.length <= 1) break;
      if (scratch.dir && scratch.used < scratch.limit) {
        void this.spill();
        break;
      }
      this.undoStack.shift();
    }
    this.dropUnused();
  }
  private async spill() {
    if (this.spilling) return;
    this.spilling = true;
    try {
      for (;;) {
        const list = this.historyOnly().filter((c) => !spilled.has(c) && c.width * c.height > 1);
        let bytes = 0;
        for (const c of list) bytes += canvasBytes(c);
        if (bytes <= historyLimits.bytes || !list.length || scratch.used >= scratch.limit) break;
        this.spills.add(list[0]);
        await spillCanvas(list[0], this.id);
      }
    } finally {
      this.spilling = false;
    }
  }
  /** Removes the scratch files of canvases no step refers to any more. */
  private dropUnused() {
    if (!this.spills.size) return;
    const used = new Set<HTMLCanvasElement>();
    PaintDoc.canvasesOf(this, used);
    for (const st of [...this.undoStack, ...this.redoStack]) PaintDoc.canvasesOf(st, used);
    for (const c of this.spills)
      if (!used.has(c)) {
        forget(c);
        this.spills.delete(c);
      }
  }
  /** Brings back from the scratch folder the pixels the step `undo`, `redo` or `goTo(n)` would show. */
  async ready(to: "undo" | "redo" | number): Promise<void> {
    const n = to === "undo" ? this.undoStack.length - 1 : to === "redo" ? this.undoStack.length + 1 : to;
    const st = n < this.undoStack.length ? this.undoStack[n] : this.redoStack[this.redoStack.length - 1 - (n - this.undoStack.length - 1)];
    if (!st) return;
    const set = new Set<HTMLCanvasElement>();
    PaintDoc.canvasesOf(st, set);
    await Promise.all([...set].filter((c) => spilled.has(c)).map(unspill));
  }
  /** The document is closed: its scratch files go. */
  dispose() {
    this.undoStack.length = 0;
    this.redoStack.length = 0;
    for (const c of this.spills) forget(c);
    this.spills.clear();
  }
  /** Image → Mode → 8 / 16 Bits/Channel: every layer, mask and channel at that depth (one undo step). */
  setDepth(depth: 8 | 16, label: string) {
    if (depth === this.depth) return;
    this.push(label);
    const deep = depth === 16;
    const at = (c: HTMLCanvasElement) => (deepSet.has(c) === deep ? c : canvasAt(c, deep));
    this.layers = this.layers.map((l) => ({ ...l, canvas: at(l.canvas), ...(l.mask ? { mask: at(l.mask) } : {}) }));
    this.channels = this.channels.map((c) => ({ ...c, canvas: at(c.canvas) }));
    this.depth = depth;
    this.touch();
  }
  /** Bytes the layers' pixels take now (masks and channels included). */
  memory(): number {
    const seen = new Set<HTMLCanvasElement>();
    for (const l of this.layers) {
      seen.add(l.canvas);
      if (l.mask) seen.add(l.mask);
    }
    for (const c of this.channels) seen.add(c.canvas);
    let n = 0;
    for (const c of seen) n += canvasBytes(c);
    return n;
  }
  /** Edit → Purge: forgets the undo steps (their pixels' memory goes back). */
  purgeHistory() {
    this.undoStack.length = 0;
    this.redoStack.length = 0;
    this.dropUnused();
  }
  undo(): boolean {
    const s = this.undoStack.pop();
    if (!s) return false;
    this.redoStack.push(this.state(s.label));
    this.restore(s);
    return true;
  }
  redo(): boolean {
    const s = this.redoStack.pop();
    if (!s) return false;
    this.undoStack.push(this.state(s.label));
    this.restore(s);
    return true;
  }
  get canUndo() {
    return this.undoStack.length > 0;
  }
  get canRedo() {
    return this.redoStack.length > 0;
  }
  /** The History panel's rows: the steps done (oldest first) and the ones that can be redone (next first). */
  history(): { done: string[]; undone: string[] } {
    return { done: this.undoStack.map((s) => s.label), undone: [...this.redoStack].reverse().map((s) => s.label) };
  }
  /** Goes to history row `n` (0 = the oldest state kept, `done.length` = now). */
  goTo(n: number) {
    while (this.undoStack.length > n && this.undo());
    while (this.undoStack.length < n && this.redo());
  }
  /** A layer's pixels as they were `steps` steps ago (the history brush paints from there). */
  pastCanvas(id: string, row: number): HTMLCanvasElement | null {
    const s = row >= this.undoStack.length ? null : this.undoStack[row];
    const l = (s ? s.layers : this.layers).find((x) => x.id === id);
    if (l && spilled.has(l.canvas)) {
      // in the scratch folder: fetched for next time
      void unspill(l.canvas);
      return null;
    }
    return l && (!s || (s.w === this.w && s.h === this.h)) ? l.canvas : null;
  }

  layer(id = this.active): Layer | undefined {
    return this.layers.find((l) => l.id === id);
  }
  index(id = this.active) {
    return this.layers.findIndex((l) => l.id === id);
  }

  // ---------------------------------------------------------- the tree

  /** The layers directly in `parent` (undefined = the top level), bottom first. */
  kids(parent?: string): Layer[] {
    return this.layers.filter((l) => l.parent === parent);
  }
  descendants(id: string): Layer[] {
    const out: Layer[] = [];
    const walk = (p: string) => {
      for (const l of this.layers) if (l.parent === p) {
        out.push(l);
        if (l.kind === "group") walk(l.id);
      }
    };
    walk(id);
    return out;
  }
  ancestors(l: Layer): Layer[] {
    const out: Layer[] = [];
    let p = l.parent ? this.layer(l.parent) : undefined;
    while (p) {
      out.push(p);
      p = p.parent ? this.layer(p.parent) : undefined;
    }
    return out;
  }
  /** Visible, and so are all the groups it is in. */
  shown(l: Layer): boolean {
    return l.visible && this.ancestors(l).every((g) => g.visible);
  }
  /** The layer a clipped layer is clipped to (the nearest unclipped sibling below it). */
  clipBase(l: Layer): Layer | undefined {
    const sib = this.kids(l.parent);
    let i = sib.indexOf(l) - 1;
    while (i >= 0 && sib[i].clip) i--;
    return i >= 0 ? sib[i] : undefined;
  }

  /** Records a step and gives layer `id` its own canvas copy to draw on (copy-on-write). */
  writable(id = this.active, record = true): Layer {
    if (record) this.push();
    const i = this.index(id);
    const l = { ...this.layers[i], canvas: cloneCanvas(this.layers[i].canvas) };
    this.layers[i] = l;
    this.touch();
    return l;
  }

  /** Changes layer properties (new object, so history keeps the old one). */
  setProps(id: string, patch: Partial<Omit<Layer, "id">>, record = true, label?: string) {
    if (record) this.push(label);
    const i = this.index(id);
    if (i < 0) return;
    this.layers[i] = { ...this.layers[i], ...patch };
    this.touch();
  }

  /**
   * Adds a layer above the active one, in the same group (layers[0] is the bottom). With a group active it goes
   * into that group, at the top.
   */
  addLayer(l: Layer, record = true) {
    if (record) this.push();
    const a = this.layer();
    if (!a) {
      this.layers.push(l);
    } else if (a.kind === "group" && !a.collapsed && l.parent === undefined) {
      l.parent = a.id;
      this.layers.splice(this.index(a.id), 0, l);
    } else {
      if (l.parent === undefined) l.parent = a.parent;
      const sub = a.kind === "group" ? this.descendants(a.id) : [];
      const top = Math.max(this.index(a.id), ...sub.map((x) => this.index(x.id)));
      this.layers.splice(top + 1, 0, l);
    }
    this.active = l.id;
    this.touch();
  }

  /** Removes a layer (a group with everything in it). */
  removeLayer(id: string, record = true) {
    const l = this.layer(id);
    if (!l) return;
    const gone = new Set([id, ...this.descendants(id).map((x) => x.id)]);
    if (this.layers.length - gone.size < 1) return;
    if (record) this.push();
    const i = this.index(id);
    this.layers = this.layers.filter((x) => !gone.has(x.id));
    if (gone.has(this.active)) {
      const sib = this.kids(l.parent);
      const below = this.layers.slice(0, i).reverse().find((x) => x.parent === l.parent);
      this.active = (below ?? sib[0] ?? (l.parent ? this.layer(l.parent) : undefined) ?? this.layers[this.layers.length - 1]).id;
    }
    this.touch();
  }

  /** Puts layer `id` (and its contents) right above or below `target`, or into the group `target` at its top. */
  place(id: string, target: string, where: "above" | "below" | "inside", record = true) {
    const l = this.layer(id);
    const tg = this.layer(target);
    if (!l || !tg || id === target) return;
    if (this.descendants(id).some((x) => x.id === target)) return;
    if (record) this.push();
    const block = [l, ...this.descendants(id)];
    const ids = new Set(block.map((x) => x.id));
    const rest = this.layers.filter((x) => !ids.has(x.id));
    const moved = block.map((x) => (x.id === id ? { ...x, parent: where === "inside" ? tg.id : tg.parent } : x));
    let at: number;
    if (where === "inside") at = rest.findIndex((x) => x.id === tg.id);
    else if (where === "above") {
      const sub = tg.kind === "group" ? this.descendants(tg.id).map((x) => x.id) : [];
      at = Math.max(...[tg.id, ...sub].map((x) => rest.findIndex((y) => y.id === x))) + 1;
    } else {
      const sub = tg.kind === "group" ? this.descendants(tg.id).map((x) => x.id) : [];
      at = Math.min(...[tg.id, ...sub].map((x) => rest.findIndex((y) => y.id === x)).filter((x) => x >= 0));
    }
    rest.splice(at, 0, ...moved);
    this.layers = rest;
    this.touch();
  }

  /** One step up or down among its siblings; it leaves a group at its end and enters a group it meets. */
  moveLayer(id: string, dir: 1 | -1) {
    const l = this.layer(id);
    if (!l) return;
    const sib = this.kids(l.parent);
    const i = sib.indexOf(l);
    const nb = sib[i + dir];
    if (!nb) {
      if (!l.parent) return;
      this.place(id, l.parent, dir > 0 ? "above" : "below");
      return;
    }
    if (nb.kind === "group" && !nb.collapsed) {
      const inner = this.kids(nb.id);
      if (!inner.length) this.place(id, nb.id, "inside");
      else if (dir > 0) this.place(id, inner[0].id, "below");
      else this.place(id, nb.id, "inside");
      return;
    }
    this.place(id, nb.id, dir > 0 ? "above" : "below");
  }

  duplicateLayer(id = this.active) {
    const l = this.layer(id);
    if (!l) return;
    this.push();
    const map = new Map<string, string>();
    const copy = (x: Layer): Layer => {
      const nid = uid("l");
      map.set(x.id, nid);
      const c = x.kind ? x.canvas : cloneCanvas(x.canvas);
      return {
        ...x,
        id: nid,
        canvas: c,
        textFor: liveText(x) ? c : undefined,
        vecFor: liveVec(x) ? c : undefined,
        parent: x.parent && map.has(x.parent) ? map.get(x.parent) : x.parent,
      };
    };
    const top = copy(l);
    top.name = `${l.name} copy`;
    const sub = this.descendants(id).map(copy);
    const at = Math.max(this.index(id), ...this.descendants(id).map((x) => this.index(x.id))) + 1;
    this.layers.splice(at, 0, ...sub, top);
    this.active = top.id;
    this.touch();
  }

  /** Puts the layers into a new group (they must share a parent; the group takes the topmost one's place). */
  groupLayers(ids: string[], name: string): Layer | null {
    const ls = ids.map((x) => this.layer(x)).filter((x): x is Layer => !!x);
    if (!ls.length) return null;
    const parent = ls[0].parent;
    const same = ls.filter((x) => x.parent === parent);
    this.push();
    const g = { ...this.makeGroup(name), parent };
    const topmost = same.reduce((a, b) => (this.index(a.id) > this.index(b.id) ? a : b));
    const sub = topmost.kind === "group" ? this.descendants(topmost.id) : [];
    const at = Math.max(this.index(topmost.id), ...sub.map((x) => this.index(x.id))) + 1;
    this.layers.splice(at, 0, g);
    for (const x of same) this.layers[this.index(x.id)] = { ...this.layer(x.id)!, parent: g.id };
    this.active = g.id;
    this.touch();
    return g;
  }
  ungroup(id: string) {
    const g = this.layer(id);
    if (!g || g.kind !== "group") return;
    this.push();
    this.layers = this.layers.filter((x) => x.id !== id).map((x) => (x.parent === id ? { ...x, parent: g.parent } : x));
    this.active = this.kids(g.parent).find((x) => x.parent === g.parent)?.id ?? this.layers[this.layers.length - 1].id;
    this.touch();
  }

  /** A group (or anything) drawn into one plain layer. */
  rendered(l: Layer): HTMLCanvasElement {
    return this.composeList([{ ...l, opacity: 1, blend: "source-over", visible: true, clip: false }]);
  }
  /** Some sibling layers (bottom first) composited on their own into a new canvas. */
  composeList(items: Layer[], ov?: Override): HTMLCanvasElement {
    const c = canvas(this.w, this.h);
    const g = ctx2d(c);
    const gc = gpuCompose(this, items, ov, deepSet.has(c));
    if (gc) g.drawImage(gc, 0, 0);
    else this.composeItems(g, items, ov, 1);
    return c;
  }

  /** Merges a group into one layer, or the active layer into the one below it. */
  mergeDown(id = this.active): boolean {
    const top = this.layer(id);
    if (!top) return false;
    if (top.kind === "group") {
      this.push();
      const c = this.rendered({ ...top, fx: top.fx });
      const sub = new Set(this.descendants(id).map((x) => x.id));
      const merged: Layer = { ...this.makeLayer(top.name, c), id: top.id, parent: top.parent, opacity: top.opacity, blend: top.pass ? "source-over" : top.blend, visible: top.visible };
      this.layers = this.layers.filter((x) => !sub.has(x.id)).map((x) => (x.id === id ? merged : x));
      this.active = id;
      this.touch();
      return true;
    }
    const sib = this.kids(top.parent);
    const below = sib[sib.indexOf(top) - 1];
    if (!below || below.kind) return false;
    this.push();
    // the lower layer with its style and mask baked in, then the upper one in its blend mode (clipped to it if it is)
    const flat = { ...below, opacity: 1, blend: "source-over" as Blend, clip: false, visible: true };
    const c = this.composeList(top.visible ? [flat, top] : [flat]);
    const base: Layer = { ...below, canvas: c, text: undefined, textFor: undefined, vec: undefined, vecFor: undefined, smart: undefined, fx: undefined, mask: undefined, maskOff: undefined };
    this.layers.splice(this.index(top.id), 1);
    this.layers[this.index(below.id)] = base;
    this.active = below.id;
    this.touch();
    return true;
  }

  /** All visible layers in one canvas (`bg` under them, or transparent). */
  flatten(bg: string | null = null): HTMLCanvasElement {
    const c = canvas(this.w, this.h);
    const g = ctx2d(c);
    if (bg) {
      g.fillStyle = bg;
      g.fillRect(0, 0, this.w, this.h);
    }
    this.compose(g);
    return c;
  }

  flattenAll() {
    const flat = this.flatten();
    this.push();
    const l = this.makeLayer("Background", flat);
    this.layers = [l];
    this.active = l.id;
  }

  /** Merge visible (Ctrl+Shift+E): the visible layers become one, hidden ones stay. */
  mergeVisible() {
    const flat = this.flatten();
    this.push();
    const l = this.makeLayer(this.layer()?.name ?? "Merged", flat);
    const hidden = this.layers.filter((x) => !this.shown(x) && !x.kind).map((x) => ({ ...x, parent: undefined }));
    this.layers = [l, ...hidden];
    this.active = l.id;
    this.touch();
  }

  // ---------------------------------------------------------- layer comps

  /** The layers' state as a comp (what `vis`, `pos` and `app` say to keep). */
  compOf(name: string, vis: boolean, pos: boolean, app: boolean, id = uid("comp")): LayerComp {
    const layers: LayerComp["layers"] = {};
    for (const l of this.layers) {
      const b = pos ? maskBounds(l.canvas) : null;
      layers[l.id] = {
        visible: l.visible,
        at: b ? [b[0], b[1]] : undefined,
        opacity: app ? l.opacity : undefined,
        blend: app ? l.blend : undefined,
        fx: app ? l.fx : undefined,
        blendIf: app ? l.blendIf : undefined,
      };
    }
    return { id, name, vis, pos, app, layers };
  }
  /** Puts the layers back the way a comp saw them (one undo step). */
  applyComp(id: string) {
    const c = this.comps.find((x) => x.id === id);
    if (!c) return;
    this.push();
    this.applyState(c);
  }
  /** Puts the layers into a saved state (a comp, an animation frame) without an undo step. */
  applyState(c: LayerComp) {
    this.layers = this.layers.map((l) => {
      const s = c.layers[l.id];
      if (!s) return l;
      let out = l;
      if (c.vis) out = { ...out, visible: s.visible };
      if (c.app) out = { ...out, opacity: s.opacity ?? out.opacity, blend: s.blend ?? out.blend, fx: s.fx, blendIf: s.blendIf };
      if (c.pos && s.at && !l.kind) {
        const b = maskBounds(l.canvas);
        if (b && (b[0] !== s.at[0] || b[1] !== s.at[1])) {
          const n = canvas(this.w, this.h);
          ctx2d(n).drawImage(l.canvas, s.at[0] - b[0], s.at[1] - b[1]);
          const dx = s.at[0] - b[0],
            dy = s.at[1] - b[1];
          const tx = liveText(l),
            vx = liveVec(l);
          out = {
            ...out,
            canvas: n,
            text: tx ? { ...tx, x: tx.x + dx, y: tx.y + dy } : out.text,
            textFor: tx ? n : undefined,
            vec: vx ? { ...vx, subs: vx.subs.map((sp) => ({ ...sp, pts: sp.pts.map((q) => ({ ...q, x: q.x + dx, y: q.y + dy, ix: q.ix + dx, iy: q.iy + dy, ox: q.ox + dx, oy: q.oy + dy })) })) } : out.vec,
            vecFor: vx ? n : undefined,
          };
        }
      }
      return out;
    });
    this.touch();
  }

  // ---------------------------------------------------------- compositing


  /**
   * Draws the layers into `g` (doc-sized, identity transform). `override` swaps one layer's canvas (or mask) for
   * a preview (a stroke in progress, a moved layer, an adjustment preview).
   */
  /** Draws the picture into `g`; with `region`, only that rectangle (the caller has cleared it, the rest stays). */
  compose(g: CanvasRenderingContext2D, override?: Override, region?: Rect) {
    // into a 16-bit canvas the result comes back in floats; the screen's 8-bit canvas takes the fast path
    const gc = gpuCompose(this, this.kids(undefined), override, deepSet.has(g.canvas as HTMLCanvasElement), region);
    if (gc) {
      const part = region && gpuReadPart(region);
      if (part) g.putImageData(part, region![0], region![1]);
      else if (region) g.drawImage(gc, ...region, ...region);
      else g.drawImage(gc, 0, 0);
      return;
    }
    if (!region) return this.composeIn(g, undefined, override, 0);
    g.save();
    g.beginPath();
    g.rect(...region);
    g.clip();
    this.composeIn(g, undefined, override, 0);
    g.restore();
  }

  /**
   * Composites the picture for the stage into the copy kept on the graphics card (with `region`, only that
   * rectangle). False when the card cannot take it: then `compose` into a canvas instead.
   */
  composeView(override?: Override, region?: Rect): boolean {
    return gpuComposeView(this, this.kids(undefined), override, region);
  }

  // the CPU path (no WebGL2, or a picture too large for the card); blend modes the canvas lacks come out near

  private composeIn(g: CanvasRenderingContext2D, parent: string | undefined, ov: Override | undefined, depth: number) {
    this.composeItems(g, this.kids(parent), ov, depth);
  }
  private composeItems(g: CanvasRenderingContext2D, items: Layer[], ov: Override | undefined, depth: number) {
    for (let i = 0; i < items.length; i++) {
      const base = items[i];
      // clipped layers right above `base` (a clipping group)
      let j = i + 1;
      while (j < items.length && items[j].clip) j++;
      const clipped = items.slice(i + 1, j).filter((x) => x.visible);
      const orphan = base.clip; // clipped with nothing under it: drawn as is
      i = j - 1;
      if (!base.visible) continue;
      if (!clipped.length || base.kind === "adjust" || orphan) {
        this.drawItem(g, base, ov, depth);
        if (orphan || base.kind === "adjust") for (const c of clipped) this.drawItem(g, c, ov, depth);
        continue;
      }
      const T = temp(`clip${depth}`, this.w, this.h);
      const tg = ctx2d(T);
      this.drawItem(tg, { ...base, opacity: 1, blend: "source-over" }, ov, depth + 1);
      for (const c of clipped) {
        if (c.kind === "adjust") {
          this.drawItem(tg, c, ov, depth + 1);
          continue;
        }
        const U = temp(`clipU${depth}`, this.w, this.h);
        const ug = ctx2d(U);
        this.drawItem(ug, { ...c, opacity: 1, blend: "source-over" }, ov, depth + 2);
        ug.globalCompositeOperation = "destination-in";
        ug.drawImage(T, 0, 0);
        tg.globalAlpha = c.opacity;
        tg.globalCompositeOperation = cssBlend(c.blend);
        tg.drawImage(U, 0, 0);
        tg.globalAlpha = 1;
        tg.globalCompositeOperation = "source-over";
      }
      g.globalAlpha = base.opacity;
      g.globalCompositeOperation = cssBlend(base.blend);
      g.drawImage(T, 0, 0);
      g.globalAlpha = 1;
      g.globalCompositeOperation = "source-over";
    }
  }

  /** One layer, group or adjustment layer onto `g`. */
  private drawItem(g: CanvasRenderingContext2D, l: Layer, ov: Override | undefined, depth: number) {
    const mask = layerMask(l, this.w, this.h, ov?.id === l.id && ov.mask ? ov.canvas : l.maskOff ? undefined : l.mask);
    if (l.kind === "adjust") {
      if (!l.adj) return;
      const A = applyAdj(g.canvas, l.adj);
      const ag = ctx2d(A);
      // the correction's strength per pixel: opacity × mask; old × (1 - k) + new × k
      const K = temp(`adjK${depth}`, this.w, this.h);
      const kg = ctx2d(K);
      kg.globalAlpha = l.opacity;
      if (mask) kg.drawImage(maskAlpha(mask), 0, 0);
      else {
        kg.fillStyle = "#000";
        kg.fillRect(0, 0, this.w, this.h);
      }
      kg.globalAlpha = 1;
      ag.globalCompositeOperation = "destination-in";
      ag.drawImage(K, 0, 0);
      g.globalCompositeOperation = "destination-out";
      g.drawImage(K, 0, 0);
      g.globalCompositeOperation = "lighter";
      g.drawImage(A, 0, 0);
      g.globalCompositeOperation = "source-over";
      return;
    }
    if (l.kind === "group") {
      const plain = l.pass && l.opacity >= 1 && !mask && !l.fx && !l.board;
      if (plain) {
        this.composeIn(g, l.id, ov, depth + 1);
        return;
      }
      // isolated: the children together, then the group's mask, style, opacity and blend
      const T = temp(`grp${depth}`, this.w, this.h);
      const tg = ctx2d(T);
      this.composeIn(tg, l.id, ov, depth + 1);
      if (l.board) {
        const [x, y, w, h] = l.board;
        tg.globalCompositeOperation = "destination-in";
        tg.fillStyle = "#000";
        const r = temp(`board${depth}`, this.w, this.h);
        ctx2d(r).fillRect(x, y, w, h);
        tg.drawImage(r, 0, 0);
        tg.globalCompositeOperation = "source-over";
      }
      if (mask) {
        tg.globalCompositeOperation = "destination-in";
        tg.drawImage(maskAlpha(mask), 0, 0);
        tg.globalCompositeOperation = "source-over";
      }
      drawLayer(g, l, l.fx ? cloneCanvas(T) : T);
      return;
    }
    let c = ov?.many?.get(l.id) ?? (ov?.id === l.id && !ov.mask ? ov.canvas : l.canvas);
    if (mask) c = maskedPixels(c, mask);
    if (l.knockout) {
      // the layer's shape shows the backdrop: nothing (inside an isolated group) or the background layer
      const back = this.knockBack(l);
      const K = temp(`knock${depth}`, this.w, this.h);
      const kg = ctx2d(K);
      kg.globalAlpha = l.opacity;
      kg.drawImage(c, 0, 0);
      kg.globalAlpha = 1;
      g.globalCompositeOperation = "destination-out";
      g.drawImage(K, 0, 0);
      if (back) {
        kg.globalCompositeOperation = "source-in";
        kg.drawImage(back, 0, 0);
        kg.globalCompositeOperation = "source-over";
        g.globalCompositeOperation = "lighter";
        g.drawImage(K, 0, 0);
      }
      g.globalCompositeOperation = "source-over";
    }
    const bif = blendIfOn(l.blendIf);
    if (bif) c = blendIfCut(c, g.canvas, bif);
    drawLayer(g, l, c);
  }
  /** What a knockout layer shows through: null for transparency. */
  knockBack(l: Layer): HTMLCanvasElement | null {
    const p = l.parent ? this.layer(l.parent) : undefined;
    if (l.knockout === "shallow" && p && !p.pass) return null;
    const bg = this.layers[0];
    return bg && !bg.kind && !bg.parent && bg.visible && bg.id !== l.id ? bg.canvas : null;
  }

  // ---------------------------------------------------------- geometry of the whole image

  /**
   * Every layer, mask and channel through `fn(oldCanvas, g)`, with a new document size; `m` maps old document
   * coordinates to new ones (for paths and guides).
   */
  transformAll(w: number, h: number, fn: (src: HTMLCanvasElement, g: CanvasRenderingContext2D) => void, m?: DOMMatrix) {
    this.push();
    const ow = this.w,
      oh = this.h;
    this.w = Math.round(w);
    this.h = Math.round(h);
    const grey = (src: HTMLCanvasElement) => {
      const c = greyCanvas(this.w, this.h, true);
      fn(src, ctx2d(c));
      return c;
    };
    this.layers = this.layers.map((l) => {
      const c = l.kind === "fill" && l.fillc ? renderFill(l.fillc, this.w, this.h) : canvas(this.w, this.h);
      if (!l.kind) fn(l.canvas, ctx2d(c));
      if (l.vmask && m) l = { ...l, vmask: { ...l.vmask, subs: l.vmask.subs.map((s) => ({ ...s, pts: s.pts.map((q) => mapNode(q, m)) })) } };

      const out: Layer = { ...l, canvas: c, mask: l.mask ? grey(l.mask) : undefined, smart: undefined };
      if (liveText(l)) out.textFor = undefined;
      if (liveVec(l)) out.vecFor = undefined;
      if (l.board && m) {
        const a = m.transformPoint(new DOMPoint(l.board[0], l.board[1]));
        const b = m.transformPoint(new DOMPoint(l.board[0] + l.board[2], l.board[1] + l.board[3]));
        out.board = [Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y)];
      }
      return out;
    });
    this.channels = this.channels.map((c) => {
      const n = greyCanvas(this.w, this.h, false);
      fn(c.canvas, ctx2d(n));
      return { ...c, canvas: n };
    });
    if (m) {
      this.paths = this.paths.map((p) => ({ ...p, subs: p.subs.map((s) => ({ ...s, pts: s.pts.map((q) => mapNode(q, m)) })) }));
      const gv: number[] = [],
        gh: number[] = [];
      for (const x of this.guides.v) {
        const a = m.transformPoint(new DOMPoint(x, 0)),
          b = m.transformPoint(new DOMPoint(x, oh));
        if (Math.abs(a.x - b.x) < 0.5) gv.push(a.x);
        else gh.push(a.y);
      }
      for (const y of this.guides.h) {
        const a = m.transformPoint(new DOMPoint(0, y)),
          b = m.transformPoint(new DOMPoint(ow, y));
        if (Math.abs(a.y - b.y) < 0.5) gh.push(a.y);
        else gv.push(a.x);
      }
      this.guides = { v: gv, h: gh };
    }
    this.sel = null;
  }

  // ---------------------------------------------------------- selection

  /** Sets the selection from a mask (`op`: replace, add, subtract or intersect). */
  select(mask: HTMLCanvasElement | null, path: Path2D | null, op: "replace" | "add" | "subtract" | "intersect" = "replace", record = true) {
    if (record) this.push();
    if (!mask) {
      this.sel = null;
      this.touch();
      return;
    }
    let m = mask;
    let p = path;
    if (op !== "replace" && this.sel) {
      m = cloneCanvas(this.sel.mask);
      const g = ctx2d(m);
      g.globalCompositeOperation = op === "add" ? "source-over" : op === "subtract" ? "destination-out" : "destination-in";
      g.drawImage(mask, 0, 0);
      p = null;
    } else if (op === "intersect") {
      m = canvas(this.w, this.h);
    }
    const b = maskBounds(m);
    if (!b) {
      this.sel = null;
    } else {
      this.sel = { mask: m, path: p, bounds: b };
    }
    this.touch();
  }

  selectAll() {
    const m = canvas(this.w, this.h);
    const g = ctx2d(m);
    g.fillRect(0, 0, this.w, this.h);
    const p = new Path2D();
    p.rect(0, 0, this.w, this.h);
    this.select(m, p);
  }

  invertSelection() {
    const m = canvas(this.w, this.h);
    const g = ctx2d(m);
    g.fillRect(0, 0, this.w, this.h);
    if (this.sel) {
      g.globalCompositeOperation = "destination-out";
      g.drawImage(this.sel.mask, 0, 0);
    }
    this.select(m, null);
  }
}

function mapNode<T extends { x: number; y: number; ix: number; iy: number; ox: number; oy: number }>(q: T, m: DOMMatrix): T {
  const p = m.transformPoint(new DOMPoint(q.x, q.y));
  const i = m.transformPoint(new DOMPoint(q.ix, q.iy));
  const o = m.transformPoint(new DOMPoint(q.ox, q.oy));
  return { ...q, x: p.x, y: p.y, ix: i.x, iy: i.y, ox: o.x, oy: o.y };
}

/** Clips `c` to the selection in place (no selection: unchanged). */
export function clipToSelection(doc: PaintDoc, c: HTMLCanvasElement) {
  if (!doc.sel) return c;
  const g = ctx2d(c);
  g.globalCompositeOperation = "destination-in";
  g.drawImage(doc.sel.mask, 0, 0);
  g.globalCompositeOperation = "source-over";
  return c;
}

/** Bounding box of the non-transparent pixels, or null. */
export function maskBounds(m: HTMLCanvasElement): [number, number, number, number] | null {
  const { width: w, height: h } = m;
  // a big canvas, or any 16-bit one (reading its pixels back is slow): the graphics card scans it and sends back one
  // byte a column and a row
  if (w * h > (deepSet.has(m) ? 65536 : 4e6)) {
    const b = gpuMaskBounds(m);
    if (b !== undefined) return b;
  }
  const d = m.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, w, h).data;
  let x0 = w,
    y0 = h,
    x1 = -1,
    y1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w * 4;
    for (let x = 0; x < w; x++) {
      if (d[row + x * 4 + 3] > 0) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        y1 = y;
      }
    }
  }
  return x1 < 0 ? null : [x0, y0, x1 - x0 + 1, y1 - y0 + 1];
}

/** One-pixel outline of a mask (the editor draws it, in screen pixels, for selections that are not a simple shape). */
export function maskEdge(m: HTMLCanvasElement): HTMLCanvasElement {
  const { width: w, height: h } = m;
  const src = m.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, w, h).data;
  const out = canvas(w, h);
  const g = ctx2d(out);
  const img = g.createImageData(w, h);
  const o = img.data;
  const on = (x: number, y: number) => x >= 0 && y >= 0 && x < w && y < h && src[(y * w + x) * 4 + 3] > 127;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      if (!on(x, y)) continue;
      if (on(x - 1, y) && on(x + 1, y) && on(x, y - 1) && on(x, y + 1)) continue;
      const i = (y * w + x) * 4;
      const dark = ((x >> 2) + (y >> 2)) & 1;
      o[i] = o[i + 1] = o[i + 2] = dark ? 0 : 255;
      o[i + 3] = 255;
    }
  g.putImageData(img, 0, 0);
  return out;
}

/**
 * Pixels connected to (x, y) whose colour is within `tol` (0..255, per channel) of it, as a mask canvas.
 * `contiguous` false selects every matching pixel of the image.
 */
export function floodMask(src: HTMLCanvasElement, x: number, y: number, tol: number, contiguous: boolean): HTMLCanvasElement {
  const { width: w, height: h } = src;
  x = Math.floor(x);
  y = Math.floor(y);
  if (x < 0 || y < 0 || x >= w || y >= h) return canvas(w, h);
  // a big or 16-bit picture: the graphics card compares the colours (and makes the mask), so no pixels are read back
  if (w * h > 1e6 || deepSet.has(src)) {
    const g = contiguous ? gpuFlood(src, x, y, tol) : gpuNear(src, x, y, tol, false);
    if (g) return g;
  }
  const out = canvas(w, h);
  const d = new Uint32Array(src.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, w, h).data.buffer);
  const seed = d[y * w + x];
  const sr = seed & 255,
    sg = (seed >>> 8) & 255,
    sb = (seed >>> 16) & 255,
    sa = seed >>> 24;
  const near = (v: number) =>
    Math.abs((v & 255) - sr) <= tol && Math.abs(((v >>> 8) & 255) - sg) <= tol && Math.abs(((v >>> 16) & 255) - sb) <= tol && Math.abs((v >>> 24) - sa) <= tol;
  const g = ctx2d(out);
  const img = g.createImageData(w, h);
  const m = new Uint32Array(img.data.buffer);
  const ON = 0xff000000;
  if (!contiguous) {
    for (let i = 0; i < d.length; i++) if (near(d[i])) m[i] = ON;
  } else {
    const stack = [x, y];
    while (stack.length) {
      const py = stack.pop()!;
      let px = stack.pop()!;
      let i = py * w + px;
      while (px >= 0 && !m[i] && near(d[i])) {
        px--;
        i--;
      }
      px++;
      i++;
      let up = false,
        down = false;
      while (px < w && !m[i] && near(d[i])) {
        m[i] = ON;
        if (py > 0) {
          const u = i - w;
          if (!m[u] && near(d[u])) {
            if (!up) {
              stack.push(px, py - 1);
              up = true;
            }
          } else up = false;
        }
        if (py < h - 1) {
          const dn = i + w;
          if (!m[dn] && near(d[dn])) {
            if (!down) {
              stack.push(px, py + 1);
              down = true;
            }
          } else down = false;
        }
        px++;
        i++;
      }
    }
  }
  g.putImageData(img, 0, 0);
  return out;
}

/**
 * `floodMask` over the whole picture (all visible layers). In a 16-bit document the picture is composited and
 * compared on the graphics card; flattening read it back in floats first.
 */
export function floodMaskDoc(doc: PaintDoc, x: number, y: number, tol: number, contiguous: boolean): HTMLCanvasElement {
  const w = doc.w,
    h = doc.h;
  x = Math.floor(x);
  y = Math.floor(y);
  if (x < 0 || y < 0 || x >= w || y >= h) return canvas(w, h);
  if (deepNow) {
    const g = contiguous ? floodBits(gpuNearComposed(doc, x, y, tol, true), w, h, x, y) : gpuNearComposed(doc, x, y, tol, false);
    if (g) return g;
  }
  return floodMask(doc.flatten(), x, y, tol, contiguous);
}

/** Contiguous magic wand with the colour test on the graphics card: one bit a pixel comes back, the fill runs here. */
function gpuFlood(src: HTMLCanvasElement, x: number, y: number, tol: number): HTMLCanvasElement | null {
  return floodBits(gpuNear(src, x, y, tol, true), src.width, src.height, x, y);
}
function floodBits(nb: { bits: Uint8Array; rowBytes: number } | null, w: number, h: number, x: number, y: number): HTMLCanvasElement | null {
  if (!nb) return null;
  const { bits, rowBytes } = nb;
  const near = (px: number, py: number) => (bits[py * rowBytes + (px >> 3)] >> (px & 7)) & 1;
  const m = new Uint8Array(w * h);
  // scanlines, as floodMask
  const stack = [x, y];
  while (stack.length) {
    const py = stack.pop()!;
    let px = stack.pop()!;
    let i = py * w + px;
    while (px >= 0 && !m[i] && near(px, py)) {
      px--;
      i--;
    }
    px++;
    i++;
    let up = false,
      down = false;
    while (px < w && !m[i] && near(px, py)) {
      m[i] = 1;
      if (py > 0) {
        if (!m[i - w] && near(px, py - 1)) {
          if (!up) {
            stack.push(px, py - 1);
            up = true;
          }
        } else up = false;
      }
      if (py < h - 1) {
        if (!m[i + w] && near(px, py + 1)) {
          if (!down) {
            stack.push(px, py + 1);
            down = true;
          }
        } else down = false;
      }
      px++;
      i++;
    }
  }
  const out = gpuMaskOf(m, w, h);
  if (out) return out;
  const c = canvas(w, h);
  const g = ctx2d(c);
  const img = g.createImageData(w, h);
  const o = new Uint32Array(img.data.buffer);
  for (let k = 0; k < m.length; k++) if (m[k]) o[k] = 0xff000000;
  g.putImageData(img, 0, 0);
  return c;
}
