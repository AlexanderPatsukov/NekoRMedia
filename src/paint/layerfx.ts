// Layer styles, as in Photoshop: drop shadow, outer glow, inner shadow, inner glow, colour and gradient overlays,
// stroke, bevel and emboss, plus fill opacity. They are drawn live from the layer's pixels (nothing is baked in),
// computed on the part of the document the layer covers, and cached until the pixels or the settings change.
import { canvas, cloneCanvas, ctx2d, maskBounds, type Blend, type Layer, type Rect } from "./doc";
import { addStops, type Grad } from "./gradient";
import { cssBlend } from "./gpu";

/** Contour curves (Photoshop's presets): how an effect's fade is shaped. */
export type Contour = "linear" | "cone" | "coneInv" | "gauss" | "halfRound" | "ring" | "ringDouble" | "sawtooth" | "cove" | "rolling";
export const CONTOURS: Contour[] = ["linear", "cone", "coneInv", "gauss", "halfRound", "ring", "ringDouble", "sawtooth", "cove", "rolling"];
/** The curve, x and y in 0..1. */
export function contourAt(c: Contour, x: number): number {
  switch (c) {
    case "cone":
      return 1 - Math.abs(2 * x - 1);
    case "coneInv":
      return Math.abs(2 * x - 1);
    case "gauss":
      return x * x * (3 - 2 * x);
    case "halfRound":
      return Math.sqrt(Math.max(0, 1 - (1 - x) * (1 - x)));
    case "ring":
      return Math.exp(-(((x - 0.5) / 0.18) ** 2));
    case "ringDouble":
      return Math.max(Math.exp(-(((x - 0.3) / 0.12) ** 2)), Math.exp(-(((x - 0.75) / 0.12) ** 2)));
    case "sawtooth":
      return x >= 1 ? 1 : (x * 3) % 1;
    case "cove":
      return 1 - Math.sqrt(Math.max(0, 1 - x * x));
    case "rolling":
      return Math.min(1, Math.max(0, x + 0.18 * Math.sin(2 * Math.PI * x)));
    default:
      return x;
  }
}
const lutCache = new Map<Contour, Float32Array>();
function contourLut(c: Contour): Float32Array {
  let l = lutCache.get(c);
  if (!l) {
    l = new Float32Array(256);
    for (let i = 0; i < 256; i++) l[i] = contourAt(c, i / 255);
    lutCache.set(c, l);
  }
  return l;
}
/** A part's alpha through a contour (in place). */
function contoured(cv: HTMLCanvasElement, c: Contour | undefined): HTMLCanvasElement {
  if (!c || c === "linear") return cv;
  const lut = contourLut(c);
  const g = ctx2d(cv);
  const img = g.getImageData(0, 0, cv.width, cv.height);
  const p = img.data;
  for (let i = 3; i < p.length; i += 4) p[i] = lut[p[i]] * 255;
  g.putImageData(img, 0, 0);
  return cv;
}

export interface ShadowFx {
  on: boolean;
  color: string;
  /** % */
  opacity: number;
  blend: Blend;
  /** light angle, degrees (120 = from the upper left) */
  angle: number;
  distance: number;
  /** spread (drop shadow) or choke (inner shadow), % */
  spread: number;
  size: number;
  contour?: Contour;
}
export interface GlowFx {
  on: boolean;
  color: string;
  opacity: number;
  blend: Blend;
  spread: number;
  size: number;
  contour?: Contour;
}
export interface OverlayFx {
  on: boolean;
  color: string;
  opacity: number;
  blend: Blend;
}
export interface GradientFx {
  on: boolean;
  from: string;
  to: string;
  opacity: number;
  blend: Blend;
  angle: number;
  style: "linear" | "radial";
  reverse: boolean;
  /** % */
  scale: number;
  /** a gradient with many stops (from / to are used when it is missing) */
  grad?: Grad;
}
export interface SatinFx {
  on: boolean;
  color: string;
  opacity: number;
  blend: Blend;
  angle: number;
  distance: number;
  size: number;
  invert: boolean;
  contour?: Contour;
}
export interface PatternFx {
  on: boolean;
  /** a pattern id (Edit → Define pattern) */
  pattern: string;
  opacity: number;
  blend: Blend;
  /** % */
  scale: number;
}
/** patterns the pattern overlay can use, by id (the editor keeps it filled) */
export const fxPatterns = new Map<string, HTMLCanvasElement>();
export interface StrokeFx {
  on: boolean;
  color: string;
  opacity: number;
  blend: Blend;
  size: number;
  position: "outside" | "inside" | "center";
}
export interface BevelFx {
  on: boolean;
  style: "inner" | "outer" | "emboss" | "pillow";
  /** % */
  depth: number;
  up: boolean;
  size: number;
  soften: number;
  angle: number;
  altitude: number;
  highlight: string;
  highlightOpacity: number;
  shadow: string;
  shadowOpacity: number;
  /** the edge's profile, and how the light falls on it */
  contour?: Contour;
  gloss?: Contour;
}
export interface LayerFx {
  /** fill opacity, %: the layer's own pixels fade, its effects do not */
  fill: number;
  /** "Blend interior effects as group": overlays, inner glow and satin fade with the fill opacity too */
  interior?: boolean;
  bevel: BevelFx;
  stroke: StrokeFx;
  innerShadow: ShadowFx;
  innerGlow: GlowFx;
  satin: SatinFx;
  colorOverlay: OverlayFx;
  gradientOverlay: GradientFx;
  patternOverlay: PatternFx;
  outerGlow: GlowFx;
  dropShadow: ShadowFx;
}
export type FxKey = Exclude<keyof LayerFx, "fill" | "interior">;
/** In the order of Photoshop's Layer Style dialog (top of the stack first). */
export const FX_KEYS: FxKey[] = ["bevel", "stroke", "innerShadow", "innerGlow", "satin", "colorOverlay", "gradientOverlay", "patternOverlay", "outerGlow", "dropShadow"];

export function defaultFx(): LayerFx {
  return {
    fill: 100,
    bevel: { on: false, style: "inner", depth: 100, up: true, size: 6, soften: 0, angle: 120, altitude: 30, highlight: "#ffffff", highlightOpacity: 75, shadow: "#000000", shadowOpacity: 75 },
    stroke: { on: false, color: "#000000", opacity: 100, blend: "source-over", size: 3, position: "outside" },
    innerShadow: { on: false, color: "#000000", opacity: 75, blend: "multiply", angle: 120, distance: 5, spread: 0, size: 6 },
    innerGlow: { on: false, color: "#ffffbe", opacity: 75, blend: "screen", spread: 0, size: 10 },
    satin: { on: false, color: "#000000", opacity: 50, blend: "multiply", angle: 19, distance: 11, size: 14, invert: true },
    colorOverlay: { on: false, color: "#ff3b30", opacity: 100, blend: "source-over" },
    patternOverlay: { on: false, pattern: "", opacity: 100, blend: "source-over", scale: 100 },
    gradientOverlay: { on: false, from: "#000000", to: "#ffffff", opacity: 100, blend: "source-over", angle: 90, style: "linear", reverse: false, scale: 100 },
    outerGlow: { on: false, color: "#ffffbe", opacity: 75, blend: "screen", spread: 0, size: 14 },
    dropShadow: { on: false, color: "#000000", opacity: 60, blend: "multiply", angle: 120, distance: 8, spread: 0, size: 10 },
  };
}
/** The layer's style with any missing parts filled in (older files, partial copies). */
export function fullFx(fx: Partial<LayerFx> | undefined): LayerFx {
  const d = defaultFx();
  if (!fx) return d;
  const out = { ...d, ...fx } as LayerFx;
  for (const k of FX_KEYS) (out as unknown as Record<string, object>)[k] = { ...d[k], ...(fx[k] ?? {}) };
  return out;
}
export const hasFx = (fx: LayerFx | undefined) => !!fx && (fx.fill < 100 || FX_KEYS.some((k) => fx[k].on));

// ------------------------------------------------------------ distance maps

/** Squared distance transform, 1D (Felzenszwalb and Huttenlocher). */
function edt1(f: Float32Array, n: number, d: Float32Array, v: Int32Array, z: Float32Array) {
  let k = 0;
  v[0] = 0;
  z[0] = -Infinity;
  z[1] = Infinity;
  for (let q = 1; q < n; q++) {
    let s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k]) {
      k--;
      s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    d[q] = (q - v[k]) * (q - v[k]) + f[v[k]];
  }
}
/** Euclidean distance from every pixel to the nearest pixel where `on` is set. */
function distanceTo(on: Uint8Array, w: number, h: number): Float32Array {
  const INF = 1e20;
  const g = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) g[i] = on[i] ? 0 : INF;
  const n = Math.max(w, h);
  const f = new Float32Array(n),
    d = new Float32Array(n),
    z = new Float32Array(n + 1);
  const v = new Int32Array(n);
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) f[y] = g[y * w + x];
    edt1(f, h, d, v, z);
    for (let y = 0; y < h; y++) g[y * w + x] = d[y];
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) f[x] = g[y * w + x];
    edt1(f, w, d, v, z);
    for (let x = 0; x < w; x++) g[y * w + x] = Math.sqrt(d[x]);
  }
  return g;
}

// ------------------------------------------------------------ building blocks (all on the layer's crop)

interface Crop {
  x: number;
  y: number;
  w: number;
  h: number;
  /** the layer's pixels, cropped */
  src: HTMLCanvasElement;
  alpha: Uint8ClampedArray;
  /** lazily: distance to the shape (outside pixels) and to the outside (inside pixels) */
  dOut?: Float32Array;
  dIn?: Float32Array;
}
const rgb = (hex: string) => {
  const n = parseInt(hex.slice(1, 7), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
function dOut(c: Crop) {
  if (!c.dOut) {
    const on = new Uint8Array(c.w * c.h);
    for (let i = 0; i < on.length; i++) on[i] = c.alpha[i * 4 + 3] >= 128 ? 1 : 0;
    c.dOut = distanceTo(on, c.w, c.h);
  }
  return c.dOut;
}
function dIn(c: Crop) {
  if (!c.dIn) {
    const on = new Uint8Array(c.w * c.h);
    for (let i = 0; i < on.length; i++) on[i] = c.alpha[i * 4 + 3] < 128 ? 1 : 0;
    c.dIn = distanceTo(on, c.w, c.h);
  }
  return c.dIn;
}
/** A canvas of the crop's size from per-pixel alpha (0..1) in one colour. */
function fromAlpha(c: Crop, color: string, a: (i: number) => number): HTMLCanvasElement {
  const out = canvas(c.w, c.h);
  const g = ctx2d(out);
  const img = g.createImageData(c.w, c.h);
  const p = img.data;
  const [r, gg, b] = rgb(color);
  for (let i = 0; i < c.w * c.h; i++) {
    const v = a(i);
    if (v <= 0) continue;
    p[i * 4] = r;
    p[i * 4 + 1] = gg;
    p[i * 4 + 2] = b;
    p[i * 4 + 3] = Math.min(255, v * 255);
  }
  g.putImageData(img, 0, 0);
  return out;
}
/** The shape grown by `r` pixels (antialiased), in a colour. */
function grown(c: Crop, color: string, r: number) {
  if (r <= 0) return fromAlpha(c, color, (i) => c.alpha[i * 4 + 3] / 255);
  const d = dOut(c);
  return fromAlpha(c, color, (i) => Math.max(c.alpha[i * 4 + 3] / 255, Math.min(1, r - d[i] + 0.5)));
}
/** Everything but the shape shrunk by `r` pixels, in a colour (the "outside", for inner effects). */
function outside(c: Crop, color: string, r: number) {
  if (r <= 0) return fromAlpha(c, color, (i) => 1 - c.alpha[i * 4 + 3] / 255);
  const d = dIn(c);
  return fromAlpha(c, color, (i) => Math.max(1 - c.alpha[i * 4 + 3] / 255, Math.min(1, r - d[i] + 0.5)));
}
function blurred(src: HTMLCanvasElement, radius: number, dx = 0, dy = 0, fillOutside: string | null = null): HTMLCanvasElement {
  const out = canvas(src.width, src.height);
  const g = ctx2d(out);
  if (fillOutside) {
    // the area beyond the crop counts as outside the shape too (inner effects near the crop's edge)
    g.fillStyle = fillOutside;
    g.fillRect(0, 0, out.width, out.height);
    g.globalCompositeOperation = "destination-out";
    g.fillRect(dx, dy, src.width, src.height);
    g.globalCompositeOperation = "source-over";
  }
  if (radius > 0) g.filter = `blur(${radius / 2}px)`;
  g.drawImage(src, dx, dy);
  g.filter = "none";
  return out;
}
function clipTo(c: Crop, cv: HTMLCanvasElement) {
  const g = ctx2d(cv);
  g.globalCompositeOperation = "destination-in";
  g.drawImage(c.src, 0, 0);
  g.globalCompositeOperation = "source-over";
  return cv;
}
const offset = (angle: number, dist: number): [number, number] => {
  const a = (angle * Math.PI) / 180;
  return [-Math.cos(a) * dist, Math.sin(a) * dist];
};

function bevelParts(c: Crop, b: BevelFx): Part[] {
  const din = dIn(c),
    dout = dOut(c);
  const S = Math.max(1, b.size);
  const N = c.w * c.h;
  const hgt = new Float32Array(N);
  const region = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const a = c.alpha[i * 4 + 3] / 255;
    const ins = a >= 0.5;
    switch (b.style) {
      case "inner":
        hgt[i] = ins ? Math.min(din[i], S) / S : 0;
        region[i] = a;
        break;
      case "outer":
        hgt[i] = ins ? 1 : 1 - Math.min(dout[i], S) / S;
        region[i] = ins ? 0 : dout[i] < S ? 1 - a : 0;
        break;
      case "emboss":
        hgt[i] = Math.min(1, Math.max(0, 0.5 + ((ins ? din[i] : 0) - (ins ? 0 : dout[i])) / (2 * S)));
        region[i] = ins ? a : dout[i] < S ? 1 : 0;
        break;
      default:
        hgt[i] = ins ? Math.min(din[i], S) / S : Math.min(dout[i], S) / S;
        region[i] = ins ? a : dout[i] < S ? 1 : 0;
    }
  }
  // round the ramp's ends (and soften), as the smooth technique does
  const soft = new Float32Array(N);
  const r = Math.max(1, Math.round(S * 0.25 + b.soften));
  boxBlur(hgt, soft, c.w, c.h, r);
  if (b.contour && b.contour !== "linear") {
    const lut = contourLut(b.contour);
    for (let i = 0; i < N; i++) soft[i] = lut[Math.max(0, Math.min(255, Math.round(soft[i] * 255)))];
  }
  const gl = b.gloss && b.gloss !== "linear" ? contourLut(b.gloss) : null;
  const gloss = (v: number) => (gl ? gl[Math.max(0, Math.min(255, Math.round(v * 255)))] : v);
  const K = (S * b.depth) / 100 / 1.2 * (b.up ? 1 : -1);
  const az = (b.angle * Math.PI) / 180,
    al = (b.altitude * Math.PI) / 180;
  const L = [Math.cos(al) * Math.cos(az), -Math.cos(al) * Math.sin(az), Math.sin(al)];
  const flat = L[2];
  const hi = new Float32Array(N),
    sh = new Float32Array(N);
  for (let y = 0; y < c.h; y++)
    for (let x = 0; x < c.w; x++) {
      const i = y * c.w + x;
      if (region[i] <= 0) continue;
      const gx = (soft[y * c.w + Math.min(c.w - 1, x + 1)] - soft[y * c.w + Math.max(0, x - 1)]) / 2;
      const gy = (soft[Math.min(c.h - 1, y + 1) * c.w + x] - soft[Math.max(0, y - 1) * c.w + x]) / 2;
      const nx = -gx * K,
        ny = -gy * K;
      const len = Math.hypot(nx, ny, 1);
      const shade = (nx * L[0] + ny * L[1] + L[2]) / len;
      if (shade > flat) hi[i] = gloss((shade - flat) / (1 - flat + 1e-6)) * region[i];
      else sh[i] = gloss((flat - shade) / (flat + 1e-6)) * region[i];
    }
  return [
    { c: fromAlpha(c, b.highlight, (i) => Math.min(1, hi[i] * 1.3)), alpha: b.highlightOpacity / 100, blend: "screen" },
    { c: fromAlpha(c, b.shadow, (i) => Math.min(1, sh[i] * 1.3)), alpha: b.shadowOpacity / 100, blend: "multiply" },
  ];
}
function boxBlur(src: Float32Array, out: Float32Array, w: number, h: number, r: number) {
  const tmp = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    let s = 0;
    for (let x = -r; x <= r; x++) s += src[y * w + Math.min(w - 1, Math.max(0, x))];
    for (let x = 0; x < w; x++) {
      tmp[y * w + x] = s / (2 * r + 1);
      s += src[y * w + Math.min(w - 1, x + r + 1)] - src[y * w + Math.max(0, x - r)];
    }
  }
  for (let x = 0; x < w; x++) {
    let s = 0;
    for (let y = -r; y <= r; y++) s += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
    for (let y = 0; y < h; y++) {
      out[y * w + x] = s / (2 * r + 1);
      s += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x];
    }
  }
}

// ------------------------------------------------------------ the parts of a styled layer

interface Part {
  c: HTMLCanvasElement;
  alpha: number;
  blend: Blend;
}
interface Parts {
  x: number;
  y: number;
  under: Part[];
  body: HTMLCanvasElement;
  over: Part[];
  /** the layer's bounds the gradient overlay was laid over */
  b: [number, number, number, number];
  /**
   * What of the part canvases changed since the graphics card last took them (in their own coordinates): left out,
   * all of it (new canvases); null, nothing.
   */
  changed?: Rect | null;
}

/** How far outside the layer's pixels the style reaches. */
function reach(fx: LayerFx): number {
  let m = 2;
  if (fx.dropShadow.on) m = Math.max(m, fx.dropShadow.distance + fx.dropShadow.size * 1.5 + 2);
  if (fx.outerGlow.on) m = Math.max(m, fx.outerGlow.size * 1.5 + 2);
  if (fx.stroke.on) m = Math.max(m, fx.stroke.size + 2);
  // inner effects need room around the shape too, or the crop's edge would read as "inside"
  if (fx.innerGlow.on) m = Math.max(m, fx.innerGlow.size * 1.5 + 2);
  if (fx.innerShadow.on) m = Math.max(m, fx.innerShadow.distance + fx.innerShadow.size * 1.5 + 2);
  if (fx.bevel.on && fx.bevel.style !== "inner") m = Math.max(m, fx.bevel.size + 4);
  return Math.ceil(m);
}

/** How far a change of the layer's pixels can change its style (the effects' blurs, offsets and distances). */
function influence(fx: LayerFx): number {
  let m = 1;
  const at = (on: boolean, v: number) => {
    if (on) m = Math.max(m, v);
  };
  // a blur of radius r (sigma r/2) fades out within 1.5 r; a spread grows the shape by up to its size first
  at(fx.dropShadow.on, fx.dropShadow.distance + fx.dropShadow.size * 2.5);
  at(fx.outerGlow.on, fx.outerGlow.size * 2.5);
  at(fx.innerGlow.on, fx.innerGlow.size * 2.5);
  at(fx.innerShadow.on, fx.innerShadow.distance + fx.innerShadow.size * 2.5);
  at(fx.satin.on, fx.satin.distance + fx.satin.size * 2);
  at(fx.stroke.on, fx.stroke.size);
  const S = Math.max(1, fx.bevel.size);
  at(fx.bevel.on, S + Math.round(S * 0.25 + fx.bevel.soften) + 1);
  return Math.ceil(m) + 4;
}

function build(src: HTMLCanvasElement, fx: LayerFx): Parts | null {
  const b = maskBounds(src);
  if (!b) return null;
  const m = reach(fx);
  const x = Math.max(0, b[0] - m),
    y = Math.max(0, b[1] - m);
  const w = Math.min(src.width, b[0] + b[2] + m) - x,
    h = Math.min(src.height, b[1] + b[3] + m) - y;
  return buildIn(src, fx, x, y, w, h, b);
}

/** The style's parts on one part of the layer (`b`: the layer's bounds, for the gradient overlay). */
function buildIn(src: HTMLCanvasElement, fx: LayerFx, x: number, y: number, w: number, h: number, b: [number, number, number, number]): Parts {
  const crop = canvas(w, h);
  ctx2d(crop).drawImage(src, -x, -y);
  const c: Crop = { x, y, w, h, src: crop, alpha: ctx2d(crop).getImageData(0, 0, w, h).data };
  const under: Part[] = [],
    over: Part[] = [];
  const ds = fx.dropShadow;
  if (ds.on) {
    const [dx, dy] = offset(ds.angle, ds.distance);
    under.push({ c: contoured(blurred(grown(c, ds.color, (ds.size * ds.spread) / 100), ds.size * (1 - ds.spread / 100), dx, dy), ds.contour), alpha: ds.opacity / 100, blend: ds.blend });
  }
  const og = fx.outerGlow;
  if (og.on) under.push({ c: contoured(blurred(grown(c, og.color, (og.size * og.spread) / 100), og.size * (1 - og.spread / 100)), og.contour), alpha: og.opacity / 100, blend: og.blend });
  // body: the pixels at fill opacity, then the overlays
  const body = canvas(w, h);
  const bg = ctx2d(body);
  bg.globalAlpha = fx.interior ? 1 : fx.fill / 100;
  bg.drawImage(crop, 0, 0);
  bg.globalAlpha = 1;
  const go = fx.gradientOverlay;
  if (go.on) {
    const gc = canvas(w, h);
    const gg = ctx2d(gc);
    const bw = b[2],
      bh = b[3];
    const cx = b[0] - x + bw / 2,
      cy = b[1] - y + bh / 2;
    const [c1, c2] = go.reverse ? [go.to, go.from] : [go.from, go.to];
    let grad: CanvasGradient;
    if (go.style === "radial") grad = gg.createRadialGradient(cx, cy, 0, cx, cy, (Math.max(bw, bh) / 2) * (go.scale / 100));
    else {
      const a = (go.angle * Math.PI) / 180;
      const ux = Math.cos(a),
        uy = -Math.sin(a);
      const half = ((Math.abs(ux) * bw + Math.abs(uy) * bh) / 2) * (go.scale / 100);
      grad = gg.createLinearGradient(cx - ux * half, cy - uy * half, cx + ux * half, cy + uy * half);
    }
    if (go.grad) addStops(grad, go.grad, go.reverse);
    else {
      grad.addColorStop(0, c1);
      grad.addColorStop(1, c2);
    }
    gg.fillStyle = grad;
    gg.fillRect(0, 0, w, h);
    clipTo(c, gc);
    bg.globalAlpha = go.opacity / 100;
    bg.globalCompositeOperation = cssBlend(go.blend);
    bg.drawImage(gc, 0, 0);
  }
  const po = fx.patternOverlay;
  const pat = po.on ? fxPatterns.get(po.pattern) : undefined;
  if (pat && pat.width > 1) {
    const pc = canvas(w, h);
    const pg = ctx2d(pc);
    const pt = pg.createPattern(pat, "repeat")!;
    pt.setTransform(new DOMMatrix().translate(-x, -y).scale(po.scale / 100));
    pg.fillStyle = pt;
    pg.fillRect(0, 0, w, h);
    clipTo(c, pc);
    bg.globalAlpha = po.opacity / 100;
    bg.globalCompositeOperation = cssBlend(po.blend);
    bg.drawImage(pc, 0, 0);
  }
  const co = fx.colorOverlay;
  if (co.on) {
    bg.globalAlpha = co.opacity / 100;
    bg.globalCompositeOperation = cssBlend(co.blend);
    bg.drawImage(fromAlpha(c, co.color, (i) => c.alpha[i * 4 + 3] / 255), 0, 0);
  }
  bg.globalAlpha = 1;
  bg.globalCompositeOperation = "source-over";
  // the overlays keep to the shape (a blend mode may have spilled them onto transparent pixels)
  if (go.on || co.on || pat) {
    bg.globalCompositeOperation = "destination-in";
    bg.drawImage(crop, 0, 0);
    bg.globalCompositeOperation = "source-over";
  }
  // interior effects as a group: the pixels and their overlays fade together
  const inner = fx.interior ? fx.fill / 100 : 1;
  if (inner < 1) {
    bg.globalCompositeOperation = "destination-in";
    bg.fillStyle = `rgba(0,0,0,${inner})`;
    bg.fillRect(0, 0, w, h);
    bg.globalCompositeOperation = "source-over";
  }
  const ig = fx.innerGlow;
  if (ig.on) over.push({ c: clipTo(c, contoured(blurred(outside(c, ig.color, (ig.size * ig.spread) / 100), ig.size * (1 - ig.spread / 100), 0, 0, ig.color), ig.contour)), alpha: (ig.opacity / 100) * inner, blend: ig.blend });
  const sa = fx.satin;
  if (sa.on) {
    // satin: the shape's blurred silhouette against itself shifted both ways, the difference shading the inside
    const [dx, dy] = offset(sa.angle, sa.distance);
    const sil = fromAlpha(c, "#000000", (i) => c.alpha[i * 4 + 3] / 255);
    const a1 = blurred(sil, sa.size, dx, dy),
      a2 = blurred(sil, sa.size, -dx, -dy);
    const p1 = ctx2d(a1).getImageData(0, 0, w, h).data,
      p2 = ctx2d(a2).getImageData(0, 0, w, h).data;
    over.push({
      c: fromAlpha(c, sa.color, (i) => {
        const v = contourAt(sa.contour ?? "linear", Math.abs(p1[i * 4 + 3] - p2[i * 4 + 3]) / 255);
        return (sa.invert ? 1 - v : v) * (c.alpha[i * 4 + 3] / 255);
      }),
      alpha: (sa.opacity / 100) * inner,
      blend: sa.blend,
    });
  }
  const is = fx.innerShadow;
  if (is.on) {
    const [dx, dy] = offset(is.angle, is.distance);
    over.push({ c: clipTo(c, contoured(blurred(outside(c, is.color, (is.size * is.spread) / 100), is.size * (1 - is.spread / 100), dx, dy, is.color), is.contour)), alpha: is.opacity / 100, blend: is.blend });
  }
  const st = fx.stroke;
  if (st.on) {
    const s = Math.max(1, st.size);
    const din = st.position === "outside" ? null : dIn(c);
    const dout = st.position === "inside" ? null : dOut(c);
    const [ri, ro] = st.position === "inside" ? [s, 0] : st.position === "outside" ? [0, s] : [s / 2, s / 2];
    over.push({
      c: fromAlpha(c, st.color, (i) => {
        const a = c.alpha[i * 4 + 3] / 255;
        // inside band: the shape's pixels within `ri` of its edge; outside band: within `ro` of the shape
        const inner = din ? a * Math.min(1, Math.max(0, ri - din[i] + 0.5)) : 0;
        const outer = dout ? (1 - a) * Math.min(1, Math.max(0, ro - dout[i] + 0.5)) : 0;
        return Math.min(1, inner + outer);
      }),
      alpha: st.opacity / 100,
      blend: st.blend,
    });
  }
  if (fx.bevel.on) over.push(...bevelParts(c, fx.bevel));
  return { x, y, under, body, over, b };
}

const canvasesOf = (p: Parts) => [...p.under.map((q) => q.c), p.body, ...p.over.map((q) => q.c)];

function cloneParts(p: Parts): Parts {
  const cp = (q: Part) => ({ ...q, c: cloneCanvas(q.c) });
  return { x: p.x, y: p.y, under: p.under.map(cp), body: cloneCanvas(p.body), over: p.over.map(cp), b: p.b };
}

/** Makes the parts cover x0..x1, y0..y1 (pixels painted beyond the layer's old ones), with room to spare. */
function grow(p: Parts, x0: number, y0: number, x1: number, y1: number, W: number, H: number) {
  const w = p.body.width,
    h = p.body.height;
  if (x0 >= p.x && y0 >= p.y && x1 <= p.x + w && y1 <= p.y + h) return;
  const pad = 256;
  const nx = x0 < p.x ? Math.max(0, x0 - pad) : p.x,
    ny = y0 < p.y ? Math.max(0, y0 - pad) : p.y;
  const nw = (x1 > p.x + w ? Math.min(W, x1 + pad) : p.x + w) - nx,
    nh = (y1 > p.y + h ? Math.min(H, y1 + pad) : p.y + h) - ny;
  const moved = (c: HTMLCanvasElement) => {
    const o = canvas(nw, nh);
    ctx2d(o).drawImage(c, p.x - nx, p.y - ny);
    return o;
  };
  for (const q of [...p.under, ...p.over]) q.c = moved(q.c);
  p.body = moved(p.body);
  p.x = nx;
  p.y = ny;
  p.changed = undefined;
}

/**
 * Works the style out again only around `r`, the part of the layer's pixels that changed (a brush stroke): what
 * changes is within the effects' reach of it, and what that depends on within their reach again. False: not
 * possible here (the parts then have to be built anew).
 */
function patch(p: Parts, src: HTMLCanvasElement, fx: LayerFx, r: Rect): boolean {
  const W = src.width,
    H = src.height;
  const M = influence(fx);
  const ix0 = Math.max(0, Math.floor(r[0]) - M),
    iy0 = Math.max(0, Math.floor(r[1]) - M);
  const ix1 = Math.min(W, Math.ceil(r[0] + r[2]) + M),
    iy1 = Math.min(H, Math.ceil(r[1] + r[3]) + M);
  const iw = ix1 - ix0,
    ih = iy1 - iy0;
  if (iw <= 0 || ih <= 0) return true;
  // a gradient overlay is laid over the whole layer: once its bounds change, all of it changes
  let b = p.b;
  if (fx.gradientOverlay.on) {
    const nb = maskBounds(src);
    if (!nb || nb.some((v, i) => v !== b[i])) return false;
    b = nb;
  }
  const ox0 = Math.max(0, ix0 - M),
    oy0 = Math.max(0, iy0 - M);
  const ow = Math.min(W, ix1 + M) - ox0,
    oh = Math.min(H, iy1 + M) - oy0;
  const q = buildIn(src, fx, ox0, oy0, ow, oh, b);
  if (q.under.length !== p.under.length || q.over.length !== p.over.length) return false;
  grow(p, ix0, iy0, ix1, iy1, W, H);
  const from = canvasesOf(q),
    to = canvasesOf(p);
  for (let i = 0; i < to.length; i++) {
    const g = ctx2d(to[i]);
    g.clearRect(ix0 - p.x, iy0 - p.y, iw, ih);
    g.drawImage(from[i], ix0 - ox0, iy0 - oy0, iw, ih, ix0 - p.x, iy0 - p.y, iw, ih);
  }
  const part: Rect = [ix0 - p.x, iy0 - p.y, iw, ih];
  if (p.changed === null) p.changed = part;
  else if (p.changed) {
    const c = p.changed;
    const x = Math.min(c[0], part[0]),
      y = Math.min(c[1], part[1]);
    p.changed = [x, y, Math.max(c[0] + c[2], part[0] + part[2]) - x, Math.max(c[1] + c[3], part[1] + part[3]) - y];
  }
  return true;
}

const cache = new WeakMap<HTMLCanvasElement, { key: string; parts: Parts | null }>();

/**
 * Changes to canvases since their style was worked out: a canvas painted on in place (`fxTouch`), or a new one that is
 * another with one part changed (`fxDerive`: a stroke's live view of the layer). `r` left out: all of it.
 */
const notes = new WeakMap<HTMLCanvasElement, { base?: HTMLCanvasElement; r?: Rect }>();

/** `c` was changed in place within `r` (left out: anywhere). */
export function fxTouch(c: HTMLCanvasElement, r?: Rect) {
  const n = notes.get(c);
  if (!n) {
    notes.set(c, { r });
    return;
  }
  const a = n.r;
  if (!a || !r) n.r = undefined;
  else {
    const x = Math.min(a[0], r[0]),
      y = Math.min(a[1], r[1]);
    n.r = [x, y, Math.max(a[0] + a[2], r[0] + r[2]) - x, Math.max(a[1] + a[3], r[1] + r[3]) - y];
  }
}

/** `c` is `base` with only `r` changed. */
export function fxDerive(c: HTMLCanvasElement, base: HTMLCanvasElement, r: Rect) {
  if (c !== base && !notes.has(base)) notes.set(c, { base, r });
}

/** What changed on `c` since the last call (and from what it was made), if anything. */
export function fxTake(c: HTMLCanvasElement) {
  const n = notes.get(c);
  if (n) notes.delete(c);
  return n;
}

/**
 * A styled layer's parts (cached per pixels and settings; a change to a part of the pixels works out only the style
 * around it); the GPU compositor blends them.
 */
export function partsOf(src: HTMLCanvasElement, fx: LayerFx): Parts | null {
  const key = JSON.stringify(fx);
  const n = fxTake(src);
  let hit = cache.get(src);
  if (!hit && n?.base && n.r) {
    // a stroke's live view: the layer's parts as they were, then the stroke's part again
    const was = cache.get(n.base);
    if (was?.parts && was.key === key && !notes.has(n.base)) cache.set(src, (hit = { key, parts: cloneParts(was.parts) }));
  }
  if (hit && hit.key === key) {
    if (!n) return hit.parts;
    if (n.r && hit.parts && patch(hit.parts, src, fx, n.r)) return hit.parts;
  }
  const parts = build(src, fx);
  cache.set(src, { key, parts });
  return parts;
}

/** Draws a layer with its style into `g` (`c`: the pixels to use, a preview of the layer's canvas). */
export function drawLayer(g: CanvasRenderingContext2D, l: Layer, c: HTMLCanvasElement = l.canvas) {
  const fx = l.fx && hasFx(l.fx) ? l.fx : null;
  const parts = fx ? partsOf(c, fx) : null;
  if (!fx || !parts) {
    if (!fx) {
      g.globalAlpha = l.opacity;
      g.globalCompositeOperation = cssBlend(l.blend);
      g.drawImage(c, 0, 0);
    }
  } else {
    const put = (p: Part) => {
      g.globalAlpha = l.opacity * p.alpha;
      g.globalCompositeOperation = cssBlend(p.blend);
      g.drawImage(p.c, parts.x, parts.y);
    };
    parts.under.forEach(put);
    g.globalAlpha = l.opacity;
    g.globalCompositeOperation = cssBlend(l.blend);
    g.drawImage(parts.body, parts.x, parts.y);
    parts.over.forEach(put);
  }
  g.globalAlpha = 1;
  g.globalCompositeOperation = "source-over";
}
