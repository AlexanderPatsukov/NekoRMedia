// Photoshop documents (.psd, and .psb for large ones), read and written through ag-psd. What round-trips:
// layers with names, opacity, fill opacity, blend modes, visibility, locks, clipping, pixel and vector masks,
// groups (pass through, folded), artboards; editable text (fonts, sizes, colours, character runs, alignment,
// paragraph boxes, warps); layer styles (all of Photoshop's effects); smart objects (the original pixels and their
// placement); adjustment layers (every kind); fill layers (colour, gradient, pattern); shape layers; Blend If
// ranges, knockout; layer comps; patterns. The merged picture is written too, so any reader shows it.
import { readPsd as agRead, writePsdUint8Array, type BezierPath, type BlendMode, type Color, type EffectContour, type EffectSolidGradient, type Layer as AgLayer, type LayerEffectsInfo, type LayerTextData, type Psd, type TextStyle as AgStyle, type UnitsValue, type AdjustmentLayer, type PixelData } from "ag-psd";
import { uid } from "../model";
import { PaintDoc, canvas, ctx2d, deepMode, isDeep, readPx, setDeep, writePx, liveText, liveVec, maskBounds, renderFill, type Blend, type BlendIf, type FillContent, type Layer, type LayerComp, type Range4, type Smart } from "./doc";
import { CONTOURS, contourAt, defaultFx, fxPatterns, hasFx, type Contour, type LayerFx } from "./layerfx";
import { defaultAdj, fullAdj, type Adj } from "./adjust";
import type { Grad } from "./gradient";
import { iccBytes, parseIcc, profileById } from "./icc";
import { renderVec, type SubPath, type VecShape } from "./paths";
import { WARP_STYLES, TEXT_DEFAULT, firstBaseline, renderText, type CharStyle, type Run, type TextData, type TextStyle, type WarpStyle } from "./text";

/** Patterns found in a file go here (the editor adds them to its pattern library). */
export const psdHooks: { pattern: (id: string, name: string, c: HTMLCanvasElement) => void } = {
  pattern: (id, _name, c) => {
    fxPatterns.set(id, c);
  },
};

// ------------------------------------------------------------ shared conversions

const toAgBlend = (b: Blend): BlendMode => (b === "source-over" ? "normal" : (b.replace(/-/g, " ") as BlendMode));
function fromAgBlend(b: string | undefined): Blend {
  if (!b || b === "normal" || b === "pass through") return "source-over";
  if (b === "linear height" || b === "height" || b === "subtraction") return b === "subtraction" ? "subtract" : "source-over";
  return b.replace(/ /g, "-") as Blend;
}

const hx = (v: number) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, "0");
function hexOf(c: Color | undefined, fallback = "#000000"): string {
  if (!c) return fallback;
  const o = c as unknown as Record<string, number>;
  if ("r" in o) return `#${hx(o.r)}${hx(o.g)}${hx(o.b)}`;
  if ("fr" in o) return `#${hx(o.fr * 255)}${hx(o.fg * 255)}${hx(o.fb * 255)}`;
  if ("h" in o) {
    // HSB: hue in 0..1 (ag-psd), saturation and brightness 0..1
    const h = (o.h * 6) % 6,
      s = o.s,
      v = o.b;
    const f = h - Math.floor(h);
    const p = v * (1 - s),
      q = v * (1 - s * f),
      t = v * (1 - s * (1 - f));
    const [r, g, b] = [[v, t, p], [q, v, p], [p, v, t], [p, q, v], [t, p, v], [v, p, q]][Math.floor(h) % 6];
    return `#${hx(r * 255)}${hx(g * 255)}${hx(b * 255)}`;
  }
  if ("c" in o) {
    const k = o.k / 100;
    return `#${hx(255 * (1 - o.c / 100) * (1 - k))}${hx(255 * (1 - o.m / 100) * (1 - k))}${hx(255 * (1 - o.y / 100) * (1 - k))}`;
  }
  if ("l" in o) {
    // Lab (D50) to sRGB, roughly
    const fy = (o.l + 16) / 116,
      fx = fy + o.a / 500,
      fz = fy - o.b / 200;
    const inv = (t: number) => (t ** 3 > 0.008856 ? t ** 3 : (t - 16 / 116) / 7.787);
    const X = 0.9642 * inv(fx),
      Y = inv(fy),
      Z = 0.8251 * inv(fz);
    const lin = [3.1339 * X - 1.6169 * Y - 0.4906 * Z, -0.9788 * X + 1.9161 * Y + 0.0335 * Z, 0.072 * X - 0.229 * Y + 1.4057 * Z];
    const g = lin.map((u) => (u <= 0.0031308 ? 12.92 * u : 1.055 * u ** (1 / 2.4) - 0.055) * 255);
    return `#${hx(g[0])}${hx(g[1])}${hx(g[2])}`;
  }
  if ("k" in o) return `#${hx(o.k * 255)}${hx(o.k * 255)}${hx(o.k * 255)}`;
  return fallback;
}
function colorOf(hex: string): Color {
  const n = parseInt(hex.replace("#", "").slice(0, 6).padEnd(6, "0"), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

/** pixels of a unit value (points use the document's resolution) */
let dpi = 72;
function px(u: UnitsValue | number | undefined, fallback = 0): number {
  if (u === undefined) return fallback;
  if (typeof u === "number") return u;
  if (u.units === "Points") return (u.value * dpi) / 72;
  if (u.units === "Millimeters") return (u.value * dpi) / 25.4;
  if (u.units === "Centimeters") return (u.value * dpi) / 2.54;
  if (u.units === "Inches") return u.value * dpi;
  return u.value;
}
const pxu = (v: number): UnitsValue => ({ units: "Pixels", value: v });

// contours: Photoshop's presets by name, anything else to the nearest preset
const CONTOUR_NAMES: Record<Contour, string> = {
  linear: "Linear", cone: "Cone", coneInv: "Cone - Inverted", gauss: "Gaussian", halfRound: "Half Round", ring: "Ring",
  ringDouble: "Ring - Double", sawtooth: "Sawtooth 1", cove: "Cove - Deep", rolling: "Rolling Slope - Descending",
};
function contourFrom(c: EffectContour | undefined): Contour | undefined {
  if (!c) return undefined;
  const byName = (Object.entries(CONTOUR_NAMES) as [Contour, string][]).find(([, n]) => n.toLowerCase() === (c.name ?? "").toLowerCase());
  if (byName) return byName[0] === "linear" ? undefined : byName[0];
  const pts = [...(c.curve ?? [])].sort((a, b) => a.x - b.x);
  if (pts.length < 2) return undefined;
  const at = (x: number) => {
    for (let i = 1; i < pts.length; i++)
      if (x <= pts[i].x) {
        const a = pts[i - 1],
          b = pts[i];
        return (a.y + ((b.y - a.y) * (x - a.x)) / Math.max(1e-6, b.x - a.x)) / 255;
      }
    return pts[pts.length - 1].y / 255;
  };
  let best: Contour = "linear",
    err = Infinity;
  for (const k of CONTOURS) {
    let e = 0;
    for (let i = 0; i <= 16; i++) e += (contourAt(k, i / 16) - at((i / 16) * 255)) ** 2;
    if (e < err) {
      err = e;
      best = k;
    }
  }
  return best === "linear" ? undefined : best;
}
function contourTo(c: Contour | undefined): EffectContour {
  const k = c ?? "linear";
  const n = k === "linear" ? 2 : 17;
  return { name: CONTOUR_NAMES[k], curve: Array.from({ length: n }, (_, i) => ({ x: Math.round((i / (n - 1)) * 255), y: Math.round(contourAt(k, i / (n - 1)) * 255) })) };
}

export const gradFromPsd = (g: EffectSolidGradient): Grad => gradFrom(g, grad2("#000000", "#ffffff"));
function gradFrom(g: EffectSolidGradient | { type: "noise" } | undefined, fallback: Grad): Grad {
  if (!g || g.type !== "solid" || !(g as EffectSolidGradient).colorStops?.length) return fallback;
  const s = g as EffectSolidGradient;
  return {
    stops: s.colorStops.map((c) => ({ p: c.location, c: hexOf(c.color) })),
    alpha: s.opacityStops?.length ? s.opacityStops.map((o) => ({ p: o.location, a: o.opacity })) : [{ p: 0, a: 1 }, { p: 1, a: 1 }],
  };
}
const gradTo = (g: Grad, name = "Custom"): EffectSolidGradient => ({
  name,
  type: "solid",
  smoothness: 1,
  colorStops: g.stops.map((s) => ({ color: colorOf(s.c), location: s.p, midpoint: 0.5 })),
  opacityStops: g.alpha.map((a) => ({ opacity: a.a, location: a.p, midpoint: 0.5 })),
});
const grad2 = (a: string, b: string): Grad => ({ stops: [{ p: 0, c: a }, { p: 1, c: b }], alpha: [{ p: 0, a: 1 }, { p: 1, a: 1 }] });

// ------------------------------------------------------------ pixels

function to8(pd: PixelData): ImageData {
  const n = pd.width * pd.height;
  const out = new ImageData(Math.max(1, pd.width), Math.max(1, pd.height));
  const d = pd.data;
  if (d instanceof Uint8ClampedArray || d instanceof Uint8Array) {
    if (d.length >= n * 4) out.data.set(d.subarray(0, n * 4));
    else for (let i = 0; i < n; i++) out.data[i * 4] = out.data[i * 4 + 1] = out.data[i * 4 + 2] = d[i], (out.data[i * 4 + 3] = 255);
  } else if (d instanceof Uint16Array) {
    for (let i = 0; i < n * 4 && i < d.length; i++) out.data[i] = d[i] >> 8;
  } else {
    // 32-bit: linear light
    for (let i = 0; i < n * 4 && i < d.length; i++) out.data[i] = (i & 3) === 3 ? d[i] * 255 : Math.max(0, Math.min(1, d[i])) ** (1 / 2.2) * 255;
  }
  return out;
}
/** 16- and 32-bit pixel data into a 16-bit canvas (8-bit data into an 8-bit one). */
function pdCanvas(pd: PixelData): HTMLCanvasElement {
  const d = pd.data;
  if (d instanceof Uint8ClampedArray || d instanceof Uint8Array) {
    const c = canvas(pd.width, pd.height, false);
    ctx2d(c).putImageData(to8(pd), 0, 0);
    return c;
  }
  const n = pd.width * pd.height * 4;
  const f = new Float32Array(n);
  if (d instanceof Uint16Array) for (let i = 0; i < n && i < d.length; i++) f[i] = d[i] / 257;
  else for (let i = 0; i < n && i < d.length; i++) f[i] = (i & 3) === 3 ? d[i] * 255 : Math.max(0, Math.min(1, d[i])) ** (1 / 2.2) * 255;
  const c = canvas(pd.width, pd.height, true);
  writePx(c, f, pd.width, pd.height);
  return c;
}
const canvasDeep = (c: HTMLCanvasElement) => {
  if (isDeep(c)) return c;
  const o = canvas(c.width, c.height, true);
  ctx2d(o).drawImage(c, 0, 0);
  return o;
};
/** A 16-bit canvas as 16-bit pixel data for the writer. */
function pd16(c: HTMLCanvasElement): PixelData {
  const px = readPx(c);
  const data = new Uint16Array(px.length);
  for (let i = 0; i < px.length; i++) data[i] = Math.round(Math.max(0, Math.min(255, px[i])) * 257);
  return { data, width: c.width, height: c.height };
}
/** A layer's pixels on a document-sized canvas. */
function layerCanvas(l: { imageData?: PixelData; canvas?: HTMLCanvasElement; left?: number; top?: number }, W: number, H: number): HTMLCanvasElement {
  const c = canvas(W, H);
  const src = l.imageData ? l.imageData : null;
  if (src && src.width && src.height) ctx2d(c).drawImage(pdCanvas(src), l.left ?? 0, l.top ?? 0);
  else if (l.canvas) ctx2d(c).drawImage(l.canvas, l.left ?? 0, l.top ?? 0);
  return c;
}
/** A mask's grey pixels, document-sized (outside its rectangle: the default colour). */
function maskCanvas(m: NonNullable<AgLayer["mask"]>, W: number, H: number): HTMLCanvasElement {
  const c = canvas(W, H);
  const g = ctx2d(c);
  const def = m.defaultColor ?? 0;
  g.fillStyle = `rgb(${def},${def},${def})`;
  g.fillRect(0, 0, W, H);
  const pd = m.imageData;
  if (pd && pd.width && pd.height) {
    const img = to8(pd);
    // masks come as grey in red (alpha may be 0): make them opaque grey
    for (let i = 0; i < img.data.length; i += 4) {
      const v = img.data[i];
      img.data[i + 1] = img.data[i + 2] = v;
      img.data[i + 3] = 255;
    }
    const tmp = canvas(pd.width, pd.height);
    ctx2d(tmp).putImageData(img, 0, 0);
    g.drawImage(tmp, m.left ?? 0, m.top ?? 0);
  }
  return c;
}

// ------------------------------------------------------------ layer styles

export function fxFromPsd(e: LayerEffectsInfo, globalAngle: number): LayerFx | undefined {
  const fx = defaultFx();
  const ang = (o: { angle?: number; useGlobalLight?: boolean }) => (o.useGlobalLight || o.angle === undefined ? globalAngle : o.angle);
  const on = (o: { enabled?: boolean } | undefined) => !!o && o.enabled !== false && !e.disabled;
  const pct = (v: number | undefined, d: number) => (v === undefined ? d : Math.round(v * 100));
  const sh = e.dropShadow?.[0];
  if (sh) fx.dropShadow = { on: on(sh), color: hexOf(sh.color), opacity: pct(sh.opacity, 75), blend: fromAgBlend(sh.blendMode), angle: ang(sh), distance: px(sh.distance, 5), spread: px(sh.choke, 0), size: px(sh.size, 5), contour: contourFrom(sh.contour) };
  const ish = e.innerShadow?.[0];
  if (ish) fx.innerShadow = { on: on(ish), color: hexOf(ish.color), opacity: pct(ish.opacity, 75), blend: fromAgBlend(ish.blendMode), angle: ang(ish), distance: px(ish.distance, 5), spread: px(ish.choke, 0), size: px(ish.size, 5), contour: contourFrom(ish.contour) };
  const og = e.outerGlow;
  if (og) fx.outerGlow = { on: on(og), color: og.gradient ? gradFrom(og.gradient as EffectSolidGradient, grad2("#ffffbe", "#ffffbe")).stops[0].c : hexOf(og.color, "#ffffbe"), opacity: pct(og.opacity, 75), blend: fromAgBlend(og.blendMode), spread: px(og.choke, 0), size: px(og.size, 5), contour: contourFrom(og.contour) };
  const ig = e.innerGlow;
  if (ig) fx.innerGlow = { on: on(ig), color: ig.gradient ? gradFrom(ig.gradient as EffectSolidGradient, grad2("#ffffbe", "#ffffbe")).stops[0].c : hexOf(ig.color, "#ffffbe"), opacity: pct(ig.opacity, 75), blend: fromAgBlend(ig.blendMode), spread: px(ig.choke, 0), size: px(ig.size, 5), contour: contourFrom(ig.contour) };
  const sf = e.solidFill?.[0];
  if (sf) fx.colorOverlay = { on: on(sf), color: hexOf(sf.color), opacity: pct(sf.opacity, 100), blend: fromAgBlend(sf.blendMode) };
  const go = e.gradientOverlay?.[0];
  if (go) {
    const gr = gradFrom(go.gradient as EffectSolidGradient, grad2("#000000", "#ffffff"));
    fx.gradientOverlay = { on: on(go), from: gr.stops[0].c, to: gr.stops[gr.stops.length - 1].c, grad: gr, opacity: pct(go.opacity, 100), blend: fromAgBlend(go.blendMode), angle: go.angle ?? 90, style: go.type === "radial" ? "radial" : "linear", reverse: !!go.reverse, scale: pct(go.scale, 100) };
  }
  const po = e.patternOverlay;
  if (po) fx.patternOverlay = { on: on(po), pattern: po.pattern?.id ?? "", opacity: pct(po.opacity, 100), blend: fromAgBlend(po.blendMode), scale: pct(po.scale, 100) };
  const st = e.stroke?.[0];
  if (st) {
    const col = st.fillType === "gradient" && st.gradient ? gradFrom(st.gradient as EffectSolidGradient, grad2("#000000", "#000000")).stops[0].c : hexOf(st.color);
    fx.stroke = { on: on(st), color: col, opacity: pct(st.opacity, 100), blend: fromAgBlend(st.blendMode), size: px(st.size, 3), position: st.position ?? "outside" };
  }
  const bv = e.bevel;
  if (bv) {
    const style = bv.style === "outer bevel" ? "outer" : bv.style === "emboss" ? "emboss" : bv.style === "pillow emboss" ? "pillow" : "inner";
    fx.bevel = {
      on: on(bv), style, depth: Math.round(bv.strength ?? 100), up: bv.direction !== "down", size: px(bv.size, 5), soften: px(bv.soften, 0), angle: ang(bv), altitude: bv.altitude ?? 30,
      highlight: hexOf(bv.highlightColor, "#ffffff"), highlightOpacity: pct(bv.highlightOpacity, 75), shadow: hexOf(bv.shadowColor), shadowOpacity: pct(bv.shadowOpacity, 75),
      contour: bv.useShape ? contourFrom(bv.shapeContour) : undefined, gloss: contourFrom(bv.contour),
    };
  }
  const sa = e.satin;
  if (sa) fx.satin = { on: on(sa), color: hexOf(sa.color), opacity: pct(sa.opacity, 50), blend: fromAgBlend(sa.blendMode), angle: sa.angle ?? 19, distance: px(sa.distance, 11), size: px(sa.size, 14), invert: !!sa.invert, contour: contourFrom(sa.contour) };
  return fx;
}

/** The effects that are on (Photoshop lists the others as unticked rows; leaving them out keeps its panel tidy). */
function fxTo(fx: LayerFx): LayerEffectsInfo {
  const all = fxAll(fx);
  const e: LayerEffectsInfo = { scale: 1 };
  if (fx.dropShadow.on) e.dropShadow = all.dropShadow;
  if (fx.innerShadow.on) e.innerShadow = all.innerShadow;
  if (fx.outerGlow.on) e.outerGlow = all.outerGlow;
  if (fx.innerGlow.on) e.innerGlow = all.innerGlow;
  if (fx.colorOverlay.on) e.solidFill = all.solidFill;
  if (fx.gradientOverlay.on) e.gradientOverlay = all.gradientOverlay;
  if (fx.patternOverlay.on) e.patternOverlay = all.patternOverlay;
  if (fx.stroke.on) e.stroke = all.stroke;
  if (fx.bevel.on) e.bevel = all.bevel;
  if (fx.satin.on) e.satin = all.satin;
  return e;
}
function fxAll(fx: LayerFx): LayerEffectsInfo {
  const e: LayerEffectsInfo = { scale: 1 };
  const o = (v: number) => v / 100;
  const s = fx.dropShadow;
  e.dropShadow = [{ present: true, showInDialog: true, enabled: s.on, color: colorOf(s.color), opacity: o(s.opacity), blendMode: toAgBlend(s.blend), angle: s.angle, useGlobalLight: false, distance: pxu(s.distance), choke: pxu(s.spread), size: pxu(s.size), contour: contourTo(s.contour), antialiased: false, layerConceals: true }];
  const is = fx.innerShadow;
  e.innerShadow = [{ present: true, showInDialog: true, enabled: is.on, color: colorOf(is.color), opacity: o(is.opacity), blendMode: toAgBlend(is.blend), angle: is.angle, useGlobalLight: false, distance: pxu(is.distance), choke: pxu(is.spread), size: pxu(is.size), contour: contourTo(is.contour), antialiased: false }];
  const og = fx.outerGlow;
  e.outerGlow = { present: true, showInDialog: true, enabled: og.on, color: colorOf(og.color), opacity: o(og.opacity), blendMode: toAgBlend(og.blend), choke: pxu(og.spread), size: pxu(og.size), technique: "softer", range: 0.5, jitter: 0, noise: 0, contour: contourTo(og.contour), antialiased: false };
  const ig = fx.innerGlow;
  e.innerGlow = { present: true, showInDialog: true, enabled: ig.on, color: colorOf(ig.color), opacity: o(ig.opacity), blendMode: toAgBlend(ig.blend), choke: pxu(ig.spread), size: pxu(ig.size), technique: "softer", source: "edge", range: 0.5, jitter: 0, noise: 0, contour: contourTo(ig.contour), antialiased: false };
  const co = fx.colorOverlay;
  e.solidFill = [{ present: true, showInDialog: true, enabled: co.on, color: colorOf(co.color), opacity: o(co.opacity), blendMode: toAgBlend(co.blend) }];
  const go = fx.gradientOverlay;
  e.gradientOverlay = [{ present: true, showInDialog: true, enabled: go.on, opacity: o(go.opacity), blendMode: toAgBlend(go.blend), angle: go.angle, type: go.style, reverse: go.reverse, scale: o(go.scale), align: true, dither: false, offset: { x: 0, y: 0 }, gradient: gradTo(go.grad ?? grad2(go.from, go.to)) }];
  const po = fx.patternOverlay;
  if (po.pattern) e.patternOverlay = { present: true, showInDialog: true, enabled: po.on, opacity: o(po.opacity), blendMode: toAgBlend(po.blend), scale: o(po.scale), angle: 0, align: true, phase: { x: 0, y: 0 }, pattern: { name: po.pattern, id: po.pattern } };
  const st = fx.stroke;
  e.stroke = [{ present: true, showInDialog: true, enabled: st.on, size: pxu(st.size), position: st.position, fillType: "color", blendMode: toAgBlend(st.blend), opacity: o(st.opacity), color: colorOf(st.color), overprint: false }];
  const bv = fx.bevel;
  e.bevel = {
    present: true, showInDialog: true, enabled: bv.on, size: pxu(bv.size), angle: bv.angle, strength: bv.depth, useGlobalLight: false, altitude: bv.altitude,
    style: bv.style === "outer" ? "outer bevel" : bv.style === "emboss" ? "emboss" : bv.style === "pillow" ? "pillow emboss" : "inner bevel",
    technique: "smooth", direction: bv.up ? "up" : "down", soften: pxu(bv.soften),
    highlightBlendMode: "screen", highlightColor: colorOf(bv.highlight), highlightOpacity: o(bv.highlightOpacity),
    shadowBlendMode: "multiply", shadowColor: colorOf(bv.shadow), shadowOpacity: o(bv.shadowOpacity),
    contour: contourTo(bv.gloss), useShape: !!bv.contour, shapeContour: contourTo(bv.contour), range: 0.5, useTexture: false, antialiased: false, antialiasGloss: false,
  };
  const sa = fx.satin;
  e.satin = { present: true, showInDialog: true, enabled: sa.on, color: colorOf(sa.color), opacity: o(sa.opacity), blendMode: toAgBlend(sa.blend), angle: sa.angle, distance: pxu(sa.distance), size: pxu(sa.size), invert: sa.invert, contour: contourTo(sa.contour), antialiased: false };
  return e;
}

// ------------------------------------------------------------ adjustment layers

const CHMAP = ["reds", "yellows", "greens", "cyans", "blues", "magentas", "whites", "neutrals", "blacks"] as const;
function rgbToHs(hex: string): [number, number] {
  const n = parseInt(hex.slice(1), 16);
  const r = ((n >> 16) & 255) / 255,
    g = ((n >> 8) & 255) / 255,
    b = (n & 255) / 255;
  const mx = Math.max(r, g, b),
    mn = Math.min(r, g, b);
  const d = mx - mn;
  let h = 0;
  if (d) h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  const l = (mx + mn) / 2;
  const s = d ? d / (1 - Math.abs(2 * l - 1)) : 0;
  return [Math.round(((h * 60) + 360) % 360), Math.round(s * 100)];
}
function hsToRgb(h: number, s: number): string {
  const l = 0.5,
    c = (1 - Math.abs(2 * l - 1)) * (s / 100);
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return `#${hx((r + m) * 255)}${hx((g + m) * 255)}${hx((b + m) * 255)}`;
}

function adjFrom(a: AdjustmentLayer): Adj | null {
  switch (a.type) {
    case "brightness/contrast":
      return { ...defaultAdj("brightness"), v: [a.brightness ?? 0, a.contrast ?? 0] };
    case "levels":
      return { ...defaultAdj("levels"), lv: [0, 1, 2, 3].map((i) => { const c = a.channels?.[i]; return c ? [c.shadowInput, Math.round(c.midtoneInput * 100), c.highlightInput, c.shadowOutput, c.highlightOutput] : [0, 100, 255, 0, 255]; }) };
    case "curves":
      return { ...defaultAdj("curves"), cv: [0, 1, 2, 3].map((i) => { const c = a.channels?.[i]; return c && c.length >= 2 ? c.map((p) => [p.input, p.output] as [number, number]) : [[0, 0], [255, 255]] as [number, number][]; }) };
    case "exposure":
      return { ...defaultAdj("exposure"), v: [Math.round((a.exposure ?? 0) * 100), Math.round((a.offset ?? 0) * 1000), Math.round((a.gamma ?? 1) * 100)] };
    case "vibrance":
      return { ...defaultAdj("vibrance"), v: [a.vibrance ?? 0, a.saturation ?? 0] };
    case "hue/saturation":
      if (a.colorize) return { ...defaultAdj("hsl"), v: [a.colorization?.hue ?? 0, (a.colorization?.saturation ?? 25) * 2 - 100, a.colorization?.lightness ?? 0, 1] };
      return { ...defaultAdj("hsl"), v: [a.master?.hue ?? 0, a.master?.saturation ?? 0, a.master?.lightness ?? 0, 0] };
    case "color balance": {
      const t = (c?: { cyanRed: number; magentaGreen: number; yellowBlue: number }) => [c?.cyanRed ?? 0, c?.magentaGreen ?? 0, c?.yellowBlue ?? 0];
      return { ...defaultAdj("colorBalance"), v: [...t(a.shadows), ...t(a.midtones), ...t(a.highlights), a.preserveLuminosity === false ? 0 : 1] };
    }
    case "black & white": {
      const [th, ts] = a.tintColor ? rgbToHs(hexOf(a.tintColor)) : [35, 25];
      return { ...defaultAdj("bw"), v: [a.reds ?? 40, a.yellows ?? 60, a.greens ?? 40, a.cyans ?? 60, a.blues ?? 20, a.magentas ?? 80, a.useTint ? 1 : 0, th, ts] };
    }
    case "photo filter":
      return { ...defaultAdj("photoFilter"), v: [a.density ?? 25, a.preserveLuminosity === false ? 0 : 1], color: hexOf(a.color, "#ec8a00") };
    case "channel mixer": {
      const r = (c: { red: number; green: number; blue: number; constant: number } | undefined, d: number[]) => (c ? [c.red, c.green, c.blue] : d);
      return { ...defaultAdj("channelMixer"), v: [...r(a.red, [100, 0, 0]), ...r(a.green, [0, 100, 0]), ...r(a.blue, [0, 0, 100]), a.red?.constant ?? 0, a.green?.constant ?? 0, a.blue?.constant ?? 0, a.monochrome ? 1 : 0] };
    }
    case "invert":
      return defaultAdj("invert");
    case "posterize":
      return { ...defaultAdj("posterize"), v: [a.levels ?? 4] };
    case "threshold":
      return { ...defaultAdj("threshold"), v: [a.level ?? 128] };
    case "gradient map": {
      const g = a.colorStops?.length ? gradFrom({ type: "solid", name: "", colorStops: a.colorStops, opacityStops: a.opacityStops ?? [] }, grad2("#000000", "#ffffff")) : grad2("#000000", "#ffffff");
      return { ...defaultAdj("gradientMap"), v: [a.reverse ? 1 : 0], grad: g };
    }
    case "selective color": {
      const v: number[] = [];
      for (const k of CHMAP) {
        const c = a[k];
        v.push(c?.c ?? 0, c?.m ?? 0, c?.y ?? 0, c?.k ?? 0);
      }
      v.push(a.mode === "absolute" ? 0 : 1);
      return { ...defaultAdj("selectiveColor"), v };
    }
  }
  return null;
}

function adjTo(a0: Adj): AdjustmentLayer {
  const a = fullAdj(a0);
  const v = a.v;
  switch (a.kind) {
    case "brightness":
      return { type: "brightness/contrast", brightness: v[0], contrast: v[1], meanValue: 127, useLegacy: false, labColorOnly: false, auto: false };
    case "levels":
      return { type: "levels", channels: a.lv!.map((l) => ({ shadowInput: l[0], midtoneInput: l[1] / 100, highlightInput: l[2], shadowOutput: l[3], highlightOutput: l[4] })) };
    case "curves":
      return { type: "curves", channels: a.cv!.map((c) => [...c].sort((p, q) => p[0] - q[0]).map(([input, output]) => ({ input, output }))) };
    case "exposure":
      return { type: "exposure", exposure: v[0] / 100, offset: v[1] / 1000, gamma: v[2] / 100 };
    case "vibrance":
      return { type: "vibrance", vibrance: v[0], saturation: v[1] };
    case "hsl":
      return v[3]
        ? { type: "hue/saturation", colorize: true, colorization: { hue: ((v[0] % 360) + 360) % 360, saturation: Math.round((v[1] + 100) / 2), lightness: v[2] }, master: { hue: 0, saturation: 0, lightness: 0 } }
        : { type: "hue/saturation", colorize: false, colorization: { hue: 0, saturation: 25, lightness: 0 }, master: { hue: v[0], saturation: v[1], lightness: v[2] } };
    case "colorBalance": {
      const t = (i: number) => ({ cyanRed: v[i], magentaGreen: v[i + 1], yellowBlue: v[i + 2] });
      return { type: "color balance", shadows: t(0), midtones: t(3), highlights: t(6), preserveLuminosity: !!v[9] };
    }
    case "bw":
      return { type: "black & white", reds: v[0], yellows: v[1], greens: v[2], cyans: v[3], blues: v[4], magentas: v[5], useTint: !!v[6], tintColor: colorOf(hsToRgb(v[7], v[8])) };
    case "photoFilter":
      return { type: "photo filter", color: colorOf(a.color ?? "#ec8a00"), density: v[0], preserveLuminosity: !!v[1] };
    case "channelMixer": {
      const row = (i: number, k: number) => ({ red: v[i], green: v[i + 1], blue: v[i + 2], constant: v[9 + k] });
      return { type: "channel mixer", monochrome: !!v[12], red: row(0, 0), green: row(3, 1), blue: row(6, 2) };
    }
    case "invert":
      return { type: "invert" };
    case "posterize":
      return { type: "posterize", levels: Math.round(v[0]) };
    case "threshold":
      return { type: "threshold", level: Math.round(v[0]) };
    case "gradientMap": {
      const g = gradTo(a.grad ?? grad2("#000000", "#ffffff"));
      return { type: "gradient map", gradientType: "solid", name: "Custom", reverse: !!v[0], dither: false, smoothness: 1, colorStops: g.colorStops, opacityStops: g.opacityStops };
    }
    case "selectiveColor": {
      const out: AdjustmentLayer = { type: "selective color", mode: v[36] ? "relative" : "absolute" };
      CHMAP.forEach((k, i) => ((out as unknown as Record<string, unknown>)[k] = { c: v[i * 4], m: v[i * 4 + 1], y: v[i * 4 + 2], k: v[i * 4 + 3] }));
      return out;
    }
  }
}

// ------------------------------------------------------------ text

const WEIGHTS: [string, number][] = [["thin", 100], ["hairline", 100], ["extralight", 200], ["ultralight", 200], ["light", 300], ["regular", 400], ["book", 400], ["normal", 400], ["roman", 400], ["medium", 500], ["semibold", 600], ["demibold", 600], ["demi", 600], ["extrabold", 800], ["ultrabold", 800], ["heavy", 900], ["black", 900], ["bold", 700]];
/** A PostScript font name (Arial-BoldMT, MyriadPro-Regular) as family, weight and italic. */
function psFont(name: string, fauxBold?: boolean, fauxItalic?: boolean): { font: string; weight: number; italic: boolean } {
  const [fam0, style0 = ""] = name.split("-");
  const style = style0.toLowerCase().replace(/mt$|ps$|psmt$/, "");
  let weight = 400;
  for (const [k, w] of WEIGHTS)
    if (style.includes(k)) {
      weight = w;
      break;
    }
  if (/bold/.test(fam0.toLowerCase()) && !style0) weight = 700;
  const italic = /italic|oblique|it$/.test(style) || !!fauxItalic;
  const fam = fam0.replace(/(PSMT|PS|MT)$/, "").replace(/([a-z])([A-Z])/g, "$1 $2").trim();
  return { font: fam || TEXT_DEFAULT.font, weight: fauxBold ? Math.max(700, weight) : weight, italic };
}
function psName(font: string, weight: number, italic: boolean): string {
  const w = weight >= 900 ? "Black" : weight >= 800 ? "ExtraBold" : weight >= 700 ? "Bold" : weight >= 600 ? "SemiBold" : weight >= 500 ? "Medium" : weight >= 300 ? (weight >= 400 ? "Regular" : "Light") : weight >= 200 ? "ExtraLight" : "Thin";
  const st = w === "Regular" && italic ? "Italic" : `${w}${italic ? "Italic" : ""}`;
  return `${font.replace(/\s+Variable$/i, "").replace(/\s+/g, "")}-${st}`;
}

function styleFrom(s: AgStyle, k: number): CharStyle & { leadingPx?: number; hs?: number; vs?: number } {
  const out: CharStyle & { leadingPx?: number; hs?: number; vs?: number } = {};
  if (s.font?.name) Object.assign(out, psFont(s.font.name, s.fauxBold, s.fauxItalic));
  if (s.fontSize !== undefined) out.size = Math.round(s.fontSize * k * 100) / 100;
  if (s.fillColor) out.color = hexOf(s.fillColor, "#000000");
  if (s.tracking !== undefined) out.tracking = s.tracking;
  if (s.underline !== undefined) out.underline = s.underline;
  if (s.strikethrough !== undefined) out.strike = s.strikethrough;
  if (s.fontCaps !== undefined) {
    out.caps = s.fontCaps === 2;
    out.smallCaps = s.fontCaps === 1;
  }
  if (s.baselineShift) out.baseline = -s.baselineShift * k;
  if (s.fontBaseline !== undefined) out.script = s.fontBaseline === 1 ? "sup" : s.fontBaseline === 2 ? "sub" : null;
  if (s.strokeFlag && s.strokeColor) {
    out.outline = Math.max(1, (s.outlineWidth ?? 1) * k);
    out.outlineColor = hexOf(s.strokeColor);
  }
  if (s.autoLeading === false && s.leading !== undefined) out.leadingPx = s.leading * k;
  if (s.horizontalScale !== undefined) out.hs = s.horizontalScale * 100;
  if (s.verticalScale !== undefined) out.vs = s.verticalScale * 100;
  return out;
}

/** Photoshop text as our text (null when it is laid out in a way we cannot keep editable). */
function textFrom(t: LayerTextData): TextData | null {
  // every newer file has a text path record; text really on a path has its curve
  // (paragraph text keeps its box there too)
  if (t.shapeType !== "box" && t.textPath?.bezierCurve?.controlPoints?.length) return null;
  const tr = t.transform ?? [1, 0, 0, 1, 0, 0];
  if (Math.abs(tr[1]) > 1e-3 || Math.abs(tr[2]) > 1e-3 || tr[0] <= 0 || tr[3] <= 0) return null;
  if (t.orientation === "vertical") return null;
  const k = tr[3];
  const base = styleFrom(t.style ?? {}, k);
  const text = t.text.replace(/\r\n?/g, "\n").replace(/\n$/, "");
  const just = t.paragraphStyle?.justification ?? t.paragraphStyleRuns?.[0]?.style.justification ?? "left";
  const align = just === "center" ? "center" : just === "right" ? "right" : just.startsWith("justify") ? "justify" : "left";
  const d: TextData = {
    ...TEXT_DEFAULT,
    color: "#000000",
    ...base,
    text,
    x: tr[4],
    y: tr[5],
    align,
    leading: base.leadingPx && base.size ? Math.round((base.leadingPx / base.size) * 100) : 120,
    hscale: Math.round((base.hs ?? 100) * (tr[0] / tr[3])),
    vscale: Math.round(base.vs ?? 100),
  } as TextData;
  delete (d as Partial<{ leadingPx: number }>).leadingPx;
  delete (d as Partial<{ hs: number }>).hs;
  delete (d as Partial<{ vs: number }>).vs;
  d.script = d.script ?? null;
  // runs: the characters whose style differs from the first one's
  const runs: Run[] = [];
  let at = 0;
  for (const r of t.styleRuns ?? []) {
    const st = styleFrom(r.style, k);
    delete st.leadingPx;
    delete st.hs;
    delete st.vs;
    const diff: CharStyle = {};
    for (const [key, val] of Object.entries(st)) if ((d as unknown as Record<string, unknown>)[key] !== val) (diff as Record<string, unknown>)[key] = val;
    if (Object.keys(diff).length && at < text.length) runs.push({ s: at, e: Math.min(text.length, at + r.length), st: diff });
    at += r.length;
  }
  if (runs.length) d.runs = runs;
  if (t.shapeType === "box" && t.boxBounds) {
    const [l, tp, r, b] = t.boxBounds;
    d.x = tr[4] + l * tr[0];
    d.y = tr[5] + tp * tr[3];
    d.box = [(r - l) * tr[0], (b - tp) * tr[3]];
  } else d.y = tr[5] - firstBaseline(d);
  const ws = t.warp?.style;
  if (ws && ws !== "none" && (WARP_STYLES as string[]).includes(ws)) d.warp = { style: ws as WarpStyle, bend: Math.round(t.warp?.value ?? 0), hdist: Math.round(t.warp?.perspective ?? 0), vdist: Math.round(t.warp?.perspectiveOther ?? 0) };
  return d;
}

function styleTo(s: TextStyle & CharStyle): AgStyle {
  return {
    font: { name: psName(s.font, s.weight, s.italic) },
    fontSize: s.size,
    fillColor: colorOf(s.color),
    tracking: s.tracking ?? 0,
    autoKerning: true,
    underline: !!s.underline,
    strikethrough: !!s.strike,
    fontCaps: s.caps ? 2 : s.smallCaps ? 1 : 0,
    baselineShift: -(s.baseline ?? 0),
    fontBaseline: s.script === "sup" ? 1 : s.script === "sub" ? 2 : 0,
    fauxBold: false,
    fauxItalic: false,
    strokeFlag: s.outline > 0,
    strokeColor: colorOf(s.outlineColor ?? "#000000"),
    outlineWidth: s.outline || 1,
    fillFlag: true,
  };
}
function textTo(d: TextData): LayerTextData {
  const just = d.align === "center" ? "center" : d.align === "right" ? "right" : d.align === "justify" ? "justify-left" : "left";
  const base = styleTo(d);
  base.autoLeading = d.leading === 120;
  base.leading = (d.size * d.leading) / 100;
  base.horizontalScale = d.hscale / 100;
  base.verticalScale = d.vscale / 100;
  const text = d.text.replace(/\n/g, "\r");
  // style runs cover the whole text, cut where our runs start and end
  const cuts = new Set([0, text.length]);
  for (const r of d.runs ?? []) {
    cuts.add(Math.max(0, Math.min(text.length, r.s)));
    cuts.add(Math.max(0, Math.min(text.length, r.e)));
  }
  const pts = [...cuts].sort((a, b) => a - b);
  const styleRuns = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    const s = pts[i],
      e = pts[i + 1];
    if (e <= s) continue;
    let st: TextStyle & CharStyle = d;
    for (const r of d.runs ?? []) if (r.s <= s && r.e >= e) st = { ...st, ...r.st };
    styleRuns.push({ length: e - s, style: { ...base, ...styleTo(st), autoLeading: base.autoLeading, leading: base.leading, horizontalScale: base.horizontalScale, verticalScale: base.verticalScale } });
  }
  const out: LayerTextData = {
    text,
    antiAlias: "smooth",
    orientation: "horizontal",
    style: base,
    styleRuns: styleRuns.length ? styleRuns : undefined,
    paragraphStyle: { justification: just, firstLineIndent: d.indent ?? 0 },
  };
  if (d.box) {
    out.transform = [1, 0, 0, 1, d.x, d.y];
    out.shapeType = "box";
    out.boxBounds = [0, 0, d.box[0], d.box[1]];
  } else {
    out.transform = [1, 0, 0, 1, d.x, d.y + firstBaseline(d)];
    out.shapeType = "point";
  }
  if (d.warp && d.warp.style !== "none") out.warp = { style: d.warp.style, value: d.warp.bend, perspective: d.warp.hdist, perspectiveOther: d.warp.vdist, rotate: "horizontal" };
  return out;
}

// ------------------------------------------------------------ paths

function subsFrom(paths: BezierPath[]): SubPath[] {
  return paths.map((p) => ({
    closed: !p.open,
    pts: p.knots.map((k) => {
      const [ix, iy, x, y, ox, oy] = k.points;
      return { x, y, ix, iy, ox, oy, corner: !k.linked };
    }),
  }));
}
function subsTo(subs: SubPath[]): BezierPath[] {
  return subs.map((s) => ({ open: !s.closed, fillRule: "non-zero", operation: "combine", knots: s.pts.map((n) => ({ linked: !n.corner, points: [n.ix, n.iy, n.x, n.y, n.ox, n.oy] })) }));
}

// ------------------------------------------------------------ Blend If

const rangeFrom = (r: number[] | undefined): Range4 => (r && r.length >= 4 ? [r[0], r[1], r[2], r[3]] : [0, 0, 255, 255]);
function blendIfFrom(b: AgLayer["blendingRanges"]): BlendIf | undefined {
  if (!b) return undefined;
  const out: BlendIf = {
    src: [rangeFrom(b.compositeGrayBlendSource), ...[0, 1, 2].map((i) => rangeFrom(b.ranges[i]?.sourceRange))],
    dst: [rangeFrom(b.compositeGraphBlendDestinationRange), ...[0, 1, 2].map((i) => rangeFrom(b.ranges[i]?.destRange))],
  };
  const full = (r: Range4) => r[0] === 0 && r[1] === 0 && r[2] === 255 && r[3] === 255;
  return out.src.every(full) && out.dst.every(full) ? undefined : out;
}
const blendIfTo = (b: BlendIf): AgLayer["blendingRanges"] => ({
  compositeGrayBlendSource: [...b.src[0]],
  compositeGraphBlendDestinationRange: [...b.dst[0]],
  ranges: [1, 2, 3].map((i) => ({ sourceRange: [...b.src[i]], destRange: [...b.dst[i]] })),
});

// ------------------------------------------------------------ smart objects

async function decodeEmbedded(data: Uint8Array): Promise<HTMLCanvasElement | null> {
  try {
    if (data[0] === 0x38 && data[1] === 0x42 && data[2] === 0x50 && data[3] === 0x53) {
      const p = agRead(data, { useImageData: true, skipLayerImageData: true, skipThumbnail: true });
      if (!p.imageData) return null;
      const c = canvas(p.width, p.height);
      ctx2d(c).putImageData(to8(p.imageData), 0, 0);
      return c;
    }
    const bmp = await createImageBitmap(new Blob([data.slice()]));
    const c = canvas(bmp.width, bmp.height);
    ctx2d(c).drawImage(bmp, 0, 0);
    bmp.close();
    return c;
  } catch {
    return null;
  }
}
/** Placement from the four corners (top-left, top-right, bottom-right, bottom-left). */
function geoFrom(t: number[], srcW: number, srcH: number): Smart["geo"] {
  const p: [number, number][] = [[t[0], t[1]], [t[2], t[3]], [t[4], t[5]], [t[6], t[7]]];
  const ux = p[1][0] - p[0][0],
    uy = p[1][1] - p[0][1],
    vx = p[3][0] - p[0][0],
    vy = p[3][1] - p[0][1];
  const w = Math.hypot(ux, uy),
    h0 = Math.hypot(vx, vy);
  const cross = ux * vy - uy * vx;
  const para = Math.abs(p[2][0] - (p[1][0] + vx)) < 0.5 && Math.abs(p[2][1] - (p[1][1] + vy)) < 0.5;
  const perp = Math.abs(ux * vx + uy * vy) < 1e-3 * w * h0;
  const cx = (p[0][0] + p[2][0]) / 2,
    cy = (p[0][1] + p[2][1]) / 2;
  const rot = Math.atan2(uy, ux);
  const h = cross < 0 ? -h0 : h0;
  void srcW;
  void srcH;
  return { cx, cy, w, h, rot, quad: para && perp ? null : p, warp: null };
}
function cornersOf(g: Smart["geo"]): number[] {
  const q = g.warp ? [g.warp[0], g.warp[3], g.warp[15], g.warp[12]] : g.quad;
  if (q) return q.flatMap((p) => [p[0], p[1]]);
  const c = Math.cos(g.rot),
    s = Math.sin(g.rot);
  const at = (u: number, v: number) => [g.cx + u * c - v * s, g.cy + u * s + v * c];
  return [...at(-g.w / 2, -g.h / 2), ...at(g.w / 2, -g.h / 2), ...at(g.w / 2, g.h / 2), ...at(-g.w / 2, g.h / 2)];
}

const pngBytes = (c: HTMLCanvasElement) => new Promise<Uint8Array>((res, rej) => c.toBlob((b) => (b ? b.arrayBuffer().then((a) => res(new Uint8Array(a)), rej) : rej(new Error("toBlob"))), "image/png"));

// ------------------------------------------------------------ reading

/** A PSD or PSB file as a Paint document. */
export async function readPsd(bytes: Uint8Array, name: string): Promise<PaintDoc> {
  const psd: Psd = agRead(bytes, { useImageData: true, skipThumbnail: true, logMissingFeatures: false });
  // 16- and 32-bit files open as 16-bit documents: their canvases are made 16-bit while reading
  const deep = (psd.bitsPerChannel ?? 8) > 8;
  const was = deepMode();
  setDeep(deep);
  try {
    return await readPsdAt(psd, name, deep);
  } finally {
    setDeep(was);
  }
}
async function readPsdAt(psd: Psd, name: string, deep: boolean): Promise<PaintDoc> {
  const W = psd.width,
    H = psd.height;
  dpi = psd.imageResources?.resolutionInfo?.horizontalResolution ?? 72;
  const globalAngle = psd.imageResources?.globalAngle ?? 120;
  const d = new PaintDoc(name, W, H, null, deep ? 16 : 8);
  // the file's colour profile: the pixels stay as they are, tagged with it
  const icc = psd.imageResources?.iccProfile;
  if (icc && !psd.imageResources?.iccUntaggedProfile) d.profile = parseIcc(icc)?.id ?? "srgb";
  // patterns of the file (pattern overlays and fills use them by id)
  for (const p of psd.patterns ?? []) {
    try {
      const c = canvas(p.bounds.w, p.bounds.h);
      const img = new ImageData(p.bounds.w, p.bounds.h);
      img.data.set(p.data.subarray(0, img.data.length));
      ctx2d(c).putImageData(img, 0, 0);
      psdHooks.pattern(p.id, p.name, c);
    } catch {}
  }
  const layers: Layer[] = [];
  const compIds = new Map<number, string>();
  const comps: LayerComp[] = (psd.imageResources?.layerComps?.list ?? []).map((c) => {
    const id = uid("comp");
    compIds.set(c.id, id);
    return { id, name: c.name, vis: !!(c.capturedInfo & 1), pos: !!(c.capturedInfo & 2), app: !!(c.capturedInfo & 4), layers: {} };
  });

  const animStates: [string, NonNullable<AgLayer["animationFrames"]>][] = [];
  const walk = async (list: AgLayer[] | undefined, parent: string | undefined) => {
    for (const a of list ?? []) {
      const base: Layer = {
        id: uid("l"),
        name: a.name ?? "Layer",
        canvas: canvas(W, H),
        visible: !a.hidden,
        opacity: a.opacity ?? 1,
        blend: fromAgBlend(a.blendMode),
        clip: a.clipping || undefined,
        parent,
        lockAlpha: a.protected?.transparency || undefined,
        lockAll: a.protected?.all || undefined,
        lockPos: a.protected?.position || undefined,
      };
      if (a.mask && (a.mask.imageData || a.mask.defaultColor !== undefined) && !a.mask.fromVectorData) {
        base.mask = maskCanvas(a.mask, W, H);
        base.maskOff = a.mask.disabled || undefined;
      }
      if (a.vectorMask?.paths?.length && !a.vectorFill) base.vmask = { subs: subsFrom(a.vectorMask.paths), off: a.vectorMask.disable || undefined, invert: a.vectorMask.invert || undefined };
      if (a.effects) base.fx = fxFromPsd(a.effects, globalAngle);
      if (a.fillOpacity !== undefined && a.fillOpacity < 1) base.fx = { ...(base.fx ?? defaultFx()), fill: Math.round(a.fillOpacity * 100) };
      if (base.fx && a.blendInteriorElements) base.fx.interior = true;
      if (base.fx && !hasFx(base.fx) && base.fx.fill >= 100) base.fx = undefined;
      base.blendIf = blendIfFrom(a.blendingRanges);
      if (a.knockout) base.knockout = "shallow";
      if (a.animationFrames?.length) animStates.push([base.id, a.animationFrames]);
      // comps this layer has settings in
      for (const s of a.comps?.settings ?? [])
        for (const cid of s.compList) {
          const c = comps.find((x) => x.id === compIds.get(cid));
          if (c) c.layers[base.id] = { visible: s.enabled ?? base.visible, opacity: s.opacity, blend: s.blendMode ? fromAgBlend(s.blendMode) : undefined };
        }
      if (a.children) {
        const pass = a.blendMode === "pass through";
        const g: Layer = { ...base, kind: "group", pass, collapsed: !a.opened, blend: pass ? "source-over" : base.blend };
        if (a.artboard) g.board = [a.artboard.rect.left, a.artboard.rect.top, a.artboard.rect.right - a.artboard.rect.left, a.artboard.rect.bottom - a.artboard.rect.top];
        layers.push(g);
        await walk(a.children, g.id);
        continue;
      }
      if (a.adjustment) {
        const adj = adjFrom(a.adjustment);
        if (adj) {
          layers.push({ ...base, kind: "adjust", adj, mask: base.mask ?? maskCanvas({ defaultColor: 255 }, W, H) });
          continue;
        }
      }
      const px0 = layerCanvas(a, W, H);
      if (a.vectorFill) {
        const vf = a.vectorFill;
        const subs = a.vectorMask?.paths?.length ? subsFrom(a.vectorMask.paths) : null;
        const shape = !!subs && (!!a.vectorOrigination || !!a.vectorStroke) && vf.type === "color";
        if (shape && subs) {
          const stroke = a.vectorStroke;
          const sc = stroke?.strokeEnabled && stroke.content && "color" in stroke.content ? hexOf((stroke.content as { color: Color }).color) : null;
          const vec: VecShape = { subs, fill: stroke?.fillEnabled === false ? null : hexOf((vf as { color: Color }).color), stroke: sc, strokeW: sc ? px(stroke?.lineWidth, 1) : 0, dash: !!stroke?.lineDashSet?.length };
          // files saved without layer pixels: draw the shape ourselves
          const c = maskBounds(px0) ? px0 : renderVec(vec, W, H);
          layers.push({ ...base, canvas: c, vec, vecFor: c });
          continue;
        }
        let fc: FillContent | null = null;
        if (vf.type === "color") fc = { type: "color", color: hexOf(vf.color) };
        else if (vf.type === "pattern") fc = { type: "pattern", pattern: vf.id, scale: Math.round((vf.scale ?? 1) * 100) };
        else if (vf.type === "solid") {
          const st = vf.style ?? "linear";
          fc = { type: "gradient", grad: gradFrom(vf, grad2("#000000", "#ffffff")), style: st, angle: vf.angle ?? 90, scale: Math.round((vf.scale ?? 1) * 100), reverse: !!vf.reverse };
        }
        if (fc) {
          const fl: Layer = { ...base, kind: "fill", fillc: fc, canvas: renderFill(fc, W, H) };
          if (subs) fl.vmask = { subs, off: a.vectorMask?.disable || undefined, invert: a.vectorMask?.invert || undefined };
          layers.push(fl);
          continue;
        }
      }
      if (a.text) {
        const td = textFrom(a.text);
        if (td) {
          // the pixels Photoshop drew stay until the text is edited
          const c = maskBounds(px0) ? px0 : renderText(td, W, H);
          layers.push({ ...base, canvas: c, text: td, textFor: c });
          continue;
        }
      }
      if (a.placedLayer) {
        const pl = a.placedLayer;
        const lf = psd.linkedFiles?.find((f) => f.id === pl.id || f.id === pl.placed);
        let src = lf?.data ? await decodeEmbedded(lf.data) : null;
        if (!src) {
          // no readable original (a vector or a linked file): the placed pixels are the original
          const b = maskBounds(px0);
          if (b) {
            src = canvas(b[2], b[3]);
            ctx2d(src).drawImage(px0, -b[0], -b[1]);
          }
        }
        if (src) {
          const geo = src && lf?.data ? geoFrom(pl.transform, src.width, src.height) : (() => {
            const b = maskBounds(px0)!;
            return { cx: b[0] + b[2] / 2, cy: b[1] + b[3] / 2, w: b[2], h: b[3], rot: 0, quad: null, warp: null };
          })();
          layers.push({ ...base, canvas: px0, smart: { src, geo, filters: [] } });
          continue;
        }
      }
      layers.push({ ...base, canvas: px0 });
    }
  };
  await walk(psd.children, undefined);
  if (!layers.length) {
    // a flat file: the merged picture
    const c = canvas(W, H);
    if (psd.imageData) ctx2d(c).drawImage(pdCanvas(psd.imageData), 0, 0);
    layers.push({ ...d.makeLayer("Background", c) });
  }
  d.layers = layers;
  d.active = layers[layers.length - 1].id;
  d.comps = comps;
  // animation frames: each frame is the layers as they are, with the states the layers keep for it
  const an = psd.imageResources?.animations;
  const anim = an?.animations[an.activeAnimation ?? 0] ?? an?.animations[0];
  if (an && anim?.frames.length) {
    const delay = new Map(an.frames.map((f) => [f.id, Math.round(f.delay * 1000)]));
    const base = d.compOf("", true, true, true);
    d.frames = anim.frames.map((fid) => {
      const st = d.compOf("", true, true, true);
      for (const [lid, list] of animStates) {
        const s = list.find((x) => x.frames.includes(fid));
        const b = base.layers[lid];
        if (!s || !b) continue;
        st.layers[lid] = {
          ...b,
          visible: s.enable ?? b.visible,
          opacity: s.opacity ?? b.opacity,
          at: b.at && s.offset ? [b.at[0] + Math.round(s.offset.x), b.at[1] + Math.round(s.offset.y)] : b.at,
        };
      }
      return { id: uid("frame"), delay: delay.get(fid) ?? 100, state: st };
    });
    d.loops = anim.repeats ?? 0;
    d.frame = Math.max(0, Math.min(d.frames.length - 1, anim.activeFrame ?? 0));
    d.applyState(d.frames[d.frame].state);
  }
  return d;
}

// ------------------------------------------------------------ writing

/** The document as PSD bytes (`psb`: the large document format, for pictures over 30 000 px or 2 GB). */
export async function writePsd(d: PaintDoc, psb = d.w > 30000 || d.h > 30000): Promise<Uint8Array> {
  const W = d.w,
    H = d.h;
  const linkedFiles: NonNullable<Psd["linkedFiles"]> = [];
  const usedPatterns = new Set<string>();
  const compNo = new Map(d.comps.map((c, i) => [c.id, i + 1]));
  // animation frames: the shown frame keeps what the layers look like now; the layers are written in its state
  const cur = d.frames[d.frame];
  if (cur) cur.state = d.compOf("", true, true, true, cur.state.id);
  const maskOf = (m: HTMLCanvasElement, off?: boolean) => ({ top: 0, left: 0, bottom: H, right: W, defaultColor: 255, disabled: !!off, canvas: m });

  const one = async (l: Layer): Promise<AgLayer> => {
    const a: AgLayer = {
      name: l.name,
      hidden: !l.visible,
      opacity: l.opacity,
      blendMode: toAgBlend(l.blend),
      clipping: !!l.clip,
      protected: { transparency: !!l.lockAlpha, all: !!l.lockAll, position: !!l.lockPos },
    };
    if (l.mask) a.mask = maskOf(l.mask, l.maskOff);
    if (l.vmask?.subs.length) a.vectorMask = { paths: subsTo(l.vmask.subs), disable: !!l.vmask.off, invert: !!l.vmask.invert };
    if (l.fx) {
      if (hasFx(l.fx)) a.effects = fxTo(l.fx);
      if (l.fx.patternOverlay.on && l.fx.patternOverlay.pattern) usedPatterns.add(l.fx.patternOverlay.pattern);
      if (l.fx.fill < 100) a.fillOpacity = l.fx.fill / 100;
      if (l.fx.interior) a.blendInteriorElements = true;
    }
    if (l.blendIf) a.blendingRanges = blendIfTo(l.blendIf);
    if (l.knockout) a.knockout = true;
    // comps: one setting per comp that has this layer
    const settings = d.comps.filter((c) => c.layers[l.id]).map((c) => {
      const s = c.layers[l.id];
      return { enabled: s.visible, compList: [compNo.get(c.id)!], ...(c.app && s.opacity !== undefined ? { opacity: s.opacity } : {}), ...(c.app && s.blend ? { blendMode: toAgBlend(s.blend) } : {}) };
    });
    if (settings.length) a.comps = { settings };
    // animation: runs of frames where the layer looks the same (visibility, opacity, offset from now)
    if (cur && d.frames.length) {
      const now = cur.state.layers[l.id];
      const states: NonNullable<AgLayer["animationFrames"]> = [];
      let key = "";
      d.frames.forEach((f, i) => {
        const s = f.state.layers[l.id] ?? now ?? { visible: l.visible };
        const off = s.at && now?.at ? { x: s.at[0] - now.at[0], y: s.at[1] - now.at[1] } : { x: 0, y: 0 };
        const k = `${s.visible}|${s.opacity ?? l.opacity}|${off.x},${off.y}`;
        if (k === key) states[states.length - 1].frames.push(i + 1);
        else states.push({ frames: [i + 1], enable: s.visible, opacity: s.opacity ?? l.opacity, offset: off });
        key = k;
      });
      a.animationFrames = states;
    }
    if (l.kind === "group") {
      a.opened = !l.collapsed;
      if (l.pass) a.blendMode = "pass through";
      if (l.board && !l.parent) a.artboard = { rect: { left: l.board[0], top: l.board[1], right: l.board[0] + l.board[2], bottom: l.board[1] + l.board[3] } };
      a.children = await kids(l.id);
      return a;
    }
    if (l.kind === "adjust") {
      if (l.adj) a.adjustment = adjTo(l.adj);
      if (!a.mask) a.mask = maskOf(maskCanvas({ defaultColor: 255 }, W, H));
      return a;
    }
    if (l.kind === "fill" && l.fillc) {
      const f = l.fillc;
      a.canvas = l.canvas;
      if (f.type === "color") a.vectorFill = { type: "color", color: colorOf(f.color) };
      else if (f.type === "pattern") {
        a.vectorFill = { type: "pattern", name: f.pattern, id: f.pattern, scale: f.scale / 100, phase: { x: 0, y: 0 } };
        usedPatterns.add(f.pattern);
      } else a.vectorFill = { ...gradTo(f.grad), style: f.style, angle: f.angle, scale: f.scale / 100, reverse: f.reverse, dither: false, align: true };
      return a;
    }
    // pixels, text, shapes, smart objects: the pixels are written as they are drawn now
    a.canvas = l.canvas;
    const tx = liveText(l);
    if (tx) a.text = textTo(tx);
    const vx = liveVec(l);
    if (vx) {
      a.vectorFill = { type: "color", color: colorOf(vx.fill ?? "#000000") };
      a.vectorStroke = { strokeEnabled: !!vx.stroke && vx.strokeW > 0, fillEnabled: !!vx.fill, lineWidth: pxu(vx.strokeW), lineAlignment: "center", lineCapType: "round", lineJoinType: "round", opacity: 1, blendMode: "normal", content: { type: "color", color: colorOf(vx.stroke ?? "#000000") }, lineDashSet: vx.dash ? [pxu(2), pxu(1.5)] : [] };
      a.vectorMask = { paths: subsTo(vx.subs) };
    }
    if (l.smart) {
      const id = crypto.randomUUID();
      linkedFiles.push({ id, name: `${l.name}.png`, type: "png ", creator: "8BIM", data: await pngBytes(l.smart.src) });
      a.placedLayer = { id, placed: id, type: "raster", transform: cornersOf(l.smart.geo), width: l.smart.src.width, height: l.smart.src.height, resolution: { units: "Density", value: 72 } };
    }
    return a;
  };
  const kids = async (parent: string | undefined): Promise<AgLayer[]> => {
    const out: AgLayer[] = [];
    for (const l of d.kids(parent)) out.push(await one(l));
    return out;
  };
  const children = await kids(undefined);
  // a 16-bit document: every layer and mask goes in as 16-bit data (ag-psd writes them in Lr16)
  const deep = d.depth === 16;
  if (deep) {
    const to16 = (list: AgLayer[]) => {
      for (const a of list) {
        if (a.canvas) {
          a.imageData = isDeep(a.canvas) ? pd16(a.canvas) : pd16(canvasDeep(a.canvas));
          delete a.canvas;
        }
        if (a.mask?.canvas) {
          a.mask.imageData = pd16(canvasDeep(a.mask.canvas));
          delete a.mask.canvas;
        }
        if (a.children) to16(a.children);
      }
    };
    to16(children);
  }
  const flat = d.flatten("#ffffff");
  const psd: Psd = {
    width: W,
    height: H,
    channels: 4,
    bitsPerChannel: deep ? 16 : 8,
    colorMode: 3,
    children,
    ...(deep ? { imageData: pd16(flat) } : { canvas: flat }),
    imageResources: {
      resolutionInfo: { horizontalResolution: 72, horizontalResolutionUnit: "PPI", widthUnit: "Inches", verticalResolution: 72, verticalResolutionUnit: "PPI", heightUnit: "Inches" },
      globalAngle: 120,
      globalAltitude: 30,
      iccProfile: iccBytes(profileById(d.profile)),
    },
  };
  if (d.comps.length) psd.imageResources!.layerComps = { list: d.comps.map((c) => ({ id: compNo.get(c.id)!, name: c.name, capturedInfo: (c.vis ? 1 : 0) | (c.pos ? 2 : 0) | (c.app ? 4 : 0) })) };
  if (linkedFiles.length) psd.linkedFiles = linkedFiles;
  if (d.frames.length)
    psd.imageResources!.animations = {
      activeAnimation: 0,
      frames: d.frames.map((f, i) => ({ id: i + 1, delay: f.delay / 1000 })),
      animations: [{ id: 1, frames: d.frames.map((_, i) => i + 1), repeats: d.loops, activeFrame: d.frame }],
    };
  // patterns the layers use
  const pats = [...usedPatterns].map((id) => {
    const c = fxPatterns.get(id);
    if (!c) return null;
    const img = ctx2d(c).getImageData(0, 0, c.width, c.height);
    return { name: id, id, x: 0, y: 0, bounds: { x: 0, y: 0, w: c.width, h: c.height }, data: new Uint8Array(img.data.buffer) };
  });
  if (pats.some(Boolean)) psd.patterns = pats.filter((p): p is NonNullable<typeof p> => !!p);
  return writePsdUint8Array(psd, { psb, trimImageData: true, noBackground: true, invalidateTextLayers: true });
}

