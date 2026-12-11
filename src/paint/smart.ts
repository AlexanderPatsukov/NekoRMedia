// Smart objects: a layer keeps its original pixels and how they are placed, so scaling, rotating or warping it
// again always starts from the original (no quality loss), and filters on it stay editable (smart filters).
import { uid } from "../model";
import { canvas, ctx2d, maskBounds, type Layer, type PaintDoc, type Smart, type SmartFilter } from "./doc";
import { renderXf, type Xf } from "./transform";
import { runFilter, type FilterCtx, type FilterKind } from "./filters";

/** The layer's pixels as a smart object (null when the layer is empty). */
export function toSmart(l: Layer): Smart | null {
  const b = maskBounds(l.canvas);
  if (!b) return null;
  const src = canvas(b[2], b[3]);
  ctx2d(src).drawImage(l.canvas, -b[0], -b[1]);
  return { src, geo: { cx: b[0] + b[2] / 2, cy: b[1] + b[3] / 2, w: b[2], h: b[3], rot: 0, quad: null, warp: null }, filters: [] };
}
/** A picture placed as a smart object (centred, scaled down to fit). */
export function placedSmart(src: HTMLCanvasElement, d: PaintDoc, x: number | null, y: number | null): Smart {
  const k = x === null ? Math.min(1, d.w / src.width, d.h / src.height) : 1;
  const w = src.width * k,
    h = src.height * k;
  const x0 = x ?? (d.w - w) / 2,
    y0 = y ?? (d.h - h) / 2;
  return { src, geo: { cx: x0 + w / 2, cy: y0 + h / 2, w, h, rot: 0, quad: null, warp: null }, filters: [] };
}

/** A free transform of the smart object's original pixels at its current placement. */
export function smartXf(l: Layer, d: PaintDoc): Xf {
  const s = l.smart!;
  return {
    layerId: l.id,
    float: s.src,
    base: canvas(d.w, d.h),
    mask: null,
    bx: 0,
    by: 0,
    bw: s.src.width,
    bh: s.src.height,
    ...s.geo,
    mode: s.geo.warp ? "warp" : s.geo.quad ? "distort" : "free",
  };
}

/** The placed pixels before the smart filters. */
export function smartPlaced(s: Smart, w: number, h: number, fine = true): HTMLCanvasElement {
  const x: Xf = { layerId: "", float: s.src, base: canvas(w, h), mask: null, bx: 0, by: 0, bw: s.src.width, bh: s.src.height, ...s.geo, mode: "free" };
  return renderXf(x, fine);
}
/** The smart object's pixels: placed, then through its smart filters. */
export function renderSmart(s: Smart, w: number, h: number, fc: FilterCtx, fine = true): HTMLCanvasElement {
  let c = smartPlaced(s, w, h, fine);
  for (const f of s.filters) if (f.on) c = runFilter(f.kind as FilterKind, c, f.v, f.v[f.v.length - 1] ?? 0, fc);
  return c;
}
export const smartFilter = (kind: FilterKind, v: number[], choice: number): SmartFilter => ({ id: uid("sf"), kind, v: [...v, choice], on: true });
