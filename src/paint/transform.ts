// Free transform (Ctrl+T): the active layer's pixels (or the selected ones) on a box, as in Photoshop.
// - free: move, scale (corners keep the proportions, Shift frees them, Alt scales from the centre), rotate (outside
//   the box), flip; Ctrl+corner distorts, Ctrl+side skews
// - skew / distort / perspective: corners and sides move alone (the box becomes any four-sided shape)
// - warp: a 4×4 Bézier mesh (grid at thirds); drag its points, their handles, or anywhere inside to bend the picture
import { canvas, cloneCanvas, ctx2d, isDeep, likePx, maskBounds, readPx, writePx, type PaintDoc } from "./doc";

export type P = [number, number];
export type XfMode = "free" | "skew" | "distort" | "perspective" | "warp";

export interface Xf {
  layerId: string;
  /** the lifted pixels, cropped to the box */
  float: HTMLCanvasElement;
  /** the layer without them */
  base: HTMLCanvasElement;
  /** the selection cropped like `float` (it is transformed too), or null */
  mask: HTMLCanvasElement | null;
  bx: number;
  by: number;
  bw: number;
  bh: number;
  /** box while it is a (rotated) rectangle: centre, size (negative = flipped) and angle (radians) */
  cx: number;
  cy: number;
  w: number;
  h: number;
  rot: number;
  /** the float's corners (top-left, top-right, bottom-right, bottom-left) once the box is any four-sided shape */
  quad: P[] | null;
  /** warp mesh: 16 Bézier control points, row by row, once warping started */
  warp: P[] | null;
  mode: XfMode;
}
export type XfSnap = Pick<Xf, "cx" | "cy" | "w" | "h" | "rot" | "quad" | "warp">;

export function startXf(d: PaintDoc): Xf | null {
  const l = d.layer();
  if (!l) return null;
  const b = d.sel ? d.sel.bounds : maskBounds(l.canvas);
  if (!b) return null;
  const [bx, by, bw, bh] = b;
  const float = canvas(bw, bh);
  const f = ctx2d(float);
  f.drawImage(l.canvas, -bx, -by);
  let base: HTMLCanvasElement;
  let mask: HTMLCanvasElement | null = null;
  if (d.sel) {
    f.globalCompositeOperation = "destination-in";
    f.drawImage(d.sel.mask, -bx, -by);
    base = cloneCanvas(l.canvas);
    const bx2 = ctx2d(base);
    bx2.globalCompositeOperation = "destination-out";
    bx2.drawImage(d.sel.mask, 0, 0);
    mask = canvas(bw, bh);
    ctx2d(mask).drawImage(d.sel.mask, -bx, -by);
  } else base = canvas(d.w, d.h);
  return { layerId: l.id, float, base, mask, bx, by, bw, bh, cx: bx + bw / 2, cy: by + bh / 2, w: bw, h: bh, rot: 0, quad: null, warp: null, mode: "free" };
}

export const snap = (x: Xf): XfSnap => ({
  cx: x.cx,
  cy: x.cy,
  w: x.w,
  h: x.h,
  rot: x.rot,
  quad: x.quad?.map((p) => [...p] as P) ?? null,
  warp: x.warp?.map((p) => [...p] as P) ?? null,
});
export const isAffine = (x: Xf) => !x.quad && !x.warp;

/** Maps the float's pixels (0..bw, 0..bh) to document coordinates (box still a rectangle). */
export function xfMatrix(x: Pick<Xf, "cx" | "cy" | "w" | "h" | "rot" | "bw" | "bh">): DOMMatrix {
  return new DOMMatrix()
    .translate(x.cx, x.cy)
    .rotate((x.rot * 180) / Math.PI)
    .scale(x.w / x.bw || 1e-6, x.h / x.bh || 1e-6)
    .translate(-x.bw / 2, -x.bh / 2);
}

function local(x: XfSnap, p: P): P {
  const dx = p[0] - x.cx,
    dy = p[1] - x.cy;
  const c = Math.cos(-x.rot),
    s = Math.sin(-x.rot);
  return [dx * c - dy * s, dx * s + dy * c];
}
function toDoc(x: XfSnap, l: P): P {
  const c = Math.cos(x.rot),
    s = Math.sin(x.rot);
  return [x.cx + l[0] * c - l[1] * s, x.cy + l[0] * s + l[1] * c];
}
const CORNER_SIGNS: P[] = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
/** warp control points that are the mesh's corners (top-left, top-right, bottom-right, bottom-left) */
const WARP_CORNERS = [0, 3, 15, 12];
/** a warp corner with its two handles */
const WARP_GROUP: Record<number, number[]> = { 0: [0, 1, 4], 3: [3, 2, 7], 15: [15, 14, 11], 12: [12, 13, 8] };

/** The box's corners in document space (top-left, top-right, bottom-right, bottom-left of the float). */
export function corners(x: Pick<Xf, "quad" | "warp"> & XfSnap): P[] {
  if (x.warp) return WARP_CORNERS.map((k) => x.warp![k]);
  if (x.quad) return x.quad;
  return CORNER_SIGNS.map(([sx, sy]) => toDoc(x, [(sx * x.w) / 2, (sy * x.h) / 2]));
}

// ------------------------------------------------------------ mapping (float unit square -> document)

/** Projective map of the unit square onto a four-sided shape (Heckbert). */
function squareToQuad(q: P[]): (u: number, v: number) => P {
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = q;
  const dx1 = x1 - x2,
    dx2 = x3 - x2,
    dx3 = x0 - x1 + x2 - x3;
  const dy1 = y1 - y2,
    dy2 = y3 - y2,
    dy3 = y0 - y1 + y2 - y3;
  let a, b, c, d, e, f, g, hh;
  const det = dx1 * dy2 - dx2 * dy1;
  if ((Math.abs(dx3) < 1e-9 && Math.abs(dy3) < 1e-9) || Math.abs(det) < 1e-9) {
    a = x1 - x0;
    b = x2 - x1;
    c = x0;
    d = y1 - y0;
    e = y2 - y1;
    f = y0;
    g = 0;
    hh = 0;
  } else {
    g = (dx3 * dy2 - dx2 * dy3) / det;
    hh = (dx1 * dy3 - dx3 * dy1) / det;
    a = x1 - x0 + g * x1;
    b = x3 - x0 + hh * x3;
    c = x0;
    d = y1 - y0 + g * y1;
    e = y3 - y0 + hh * y3;
    f = y0;
  }
  return (u, v) => {
    const w = g * u + hh * v + 1;
    return [(a * u + b * v + c) / w, (d * u + e * v + f) / w];
  };
}

const bern = (t: number): [number, number, number, number] => {
  const s = 1 - t;
  return [s * s * s, 3 * t * s * s, 3 * t * t * s, t * t * t];
};
/** Point of the Bézier mesh at (u, v). */
export function warpAt(c: P[], u: number, v: number): P {
  const bu = bern(u),
    bv = bern(v);
  let x = 0,
    y = 0;
  for (let i = 0; i < 4; i++)
    for (let j = 0; j < 4; j++) {
      const w = bv[i] * bu[j];
      x += c[i * 4 + j][0] * w;
      y += c[i * 4 + j][1] * w;
    }
  return [x, y];
}

function mapper(x: Xf): (u: number, v: number) => P {
  if (x.warp) {
    const c = x.warp;
    return (u, v) => warpAt(c, u, v);
  }
  return squareToQuad(corners(x));
}

/** The warp mesh that matches the box as it is now. */
export function initWarp(x: Xf): P[] {
  const m = squareToQuad(corners(x));
  const out: P[] = [];
  for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) out.push(m(j / 3, i / 3));
  return out;
}

export function setMode(x: Xf, mode: XfMode) {
  x.mode = mode;
  if (mode === "warp" && !x.warp) x.warp = initWarp(x);
}

// ------------------------------------------------------------ rendering

/** Draws `img` (float-sized) mapped by the box into `g` (document space). `fine`: denser mesh, for the result. */
function drawMapped(g: CanvasRenderingContext2D, x: Xf, img: HTMLCanvasElement, fine: boolean) {
  g.imageSmoothingQuality = "high";
  const cs = corners(x);
  const parallelogram = !x.warp && Math.hypot(cs[0][0] + cs[2][0] - cs[1][0] - cs[3][0], cs[0][1] + cs[2][1] - cs[1][1] - cs[3][1]) < 0.01;
  if (isAffine(x) || parallelogram) {
    if (isAffine(x)) g.setTransform(xfMatrix(x));
    else {
      const [p0, p1, , p3] = cs;
      g.setTransform((p1[0] - p0[0]) / x.bw, (p1[1] - p0[1]) / x.bw, (p3[0] - p0[0]) / x.bh, (p3[1] - p0[1]) / x.bh, p0[0], p0[1]);
    }
    g.drawImage(img, 0, 0);
    g.setTransform(1, 0, 0, 1, 0, 0);
    return;
  }
  const n = x.warp ? (fine ? 40 : 16) : fine ? 32 : 12;
  const map = mapper(x);
  const pts: P[] = [];
  for (let i = 0; i <= n; i++) for (let j = 0; j <= n; j++) pts.push(map(j / n, i / n));
  const W = x.bw,
    H = x.bh;
  if (fine) return meshExact(g, img, pts, n);
  for (let i = 0; i < n; i++)
    for (let j = 0; j < n; j++) {
      const s00: P = [(j / n) * W, (i / n) * H],
        s10: P = [((j + 1) / n) * W, (i / n) * H],
        s01: P = [(j / n) * W, ((i + 1) / n) * H],
        s11: P = [((j + 1) / n) * W, ((i + 1) / n) * H];
      const d00 = pts[i * (n + 1) + j],
        d10 = pts[i * (n + 1) + j + 1],
        d01 = pts[(i + 1) * (n + 1) + j],
        d11 = pts[(i + 1) * (n + 1) + j + 1];
      tri(g, img, s00, s10, s11, d00, d10, d11);
      tri(g, img, s00, s11, s01, d00, d11, d01);
    }
}

/**
 * The mesh drawn pixel by pixel (for the result): every pixel takes its colour from exactly one triangle, so there
 * are no seams; pixels up to one pixel outside the mesh take the fading edge of the picture (antialiased border).
 */
function meshExact(g: CanvasRenderingContext2D, img: HTMLCanvasElement, pts: P[], n: number) {
  const W = img.width,
    H = img.height;
  const cw = g.canvas.width,
    ch = g.canvas.height;
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (const [px, py] of pts) {
    x0 = Math.min(x0, px);
    y0 = Math.min(y0, py);
    x1 = Math.max(x1, px);
    y1 = Math.max(y1, py);
  }
  const ox = Math.max(0, Math.floor(x0) - 2),
    oy = Math.max(0, Math.floor(y0) - 2);
  const ow = Math.min(cw, Math.ceil(x1) + 2) - ox,
    oh = Math.min(ch, Math.ceil(y1) + 2) - oy;
  if (ow <= 0 || oh <= 0) return;
  // `readPx` numbers, so a 16-bit layer keeps its precision
  const sd = readPx(img);
  const tmp = canvas(ow, oh, isDeep(img));
  const od = likePx(sd, ow * oh * 4);
  /** 2 = set from inside a triangle, 1 = from just outside (edge fade) */
  const got = new Uint8Array(ow * oh);
  // bilinear sample with transparent pixels around the picture, in premultiplied alpha
  const sample = (u: number, v: number, o: number) => {
    const fx = u - 0.5,
      fy = v - 0.5;
    const ix = Math.floor(fx),
      iy = Math.floor(fy);
    const tx = fx - ix,
      ty = fy - iy;
    let r = 0,
      gg = 0,
      b = 0,
      a = 0;
    for (let k = 0; k < 4; k++) {
      const sx = ix + (k & 1),
        sy = iy + (k >> 1);
      if (sx < 0 || sy < 0 || sx >= W || sy >= H) continue;
      const w = (k & 1 ? tx : 1 - tx) * (k >> 1 ? ty : 1 - ty);
      const i = (sy * W + sx) * 4;
      const al = (sd[i + 3] / 255) * w;
      r += sd[i] * al;
      gg += sd[i + 1] * al;
      b += sd[i + 2] * al;
      a += al;
    }
    if (a > 0) {
      od[o] = r / a;
      od[o + 1] = gg / a;
      od[o + 2] = b / a;
    }
    od[o + 3] = a * 255;
  };
  const tri = (s0: P, s1: P, s2: P, d0: P, d1: P, d2: P) => {
    const den = (d1[1] - d2[1]) * (d0[0] - d2[0]) + (d2[0] - d1[0]) * (d0[1] - d2[1]);
    if (Math.abs(den) < 1e-9) return;
    // altitudes: barycentric weight × altitude = distance to that edge, for the one-pixel outer fade
    const len = (a: P, b: P) => Math.hypot(a[0] - b[0], a[1] - b[1]) || 1;
    const area2 = Math.abs(den);
    const h0 = area2 / len(d1, d2),
      h1 = area2 / len(d2, d0),
      h2 = area2 / len(d0, d1);
    const bx0 = Math.max(ox, Math.floor(Math.min(d0[0], d1[0], d2[0]) - 1)),
      by0 = Math.max(oy, Math.floor(Math.min(d0[1], d1[1], d2[1]) - 1));
    const bx1 = Math.min(ox + ow - 1, Math.ceil(Math.max(d0[0], d1[0], d2[0]) + 1)),
      by1 = Math.min(oy + oh - 1, Math.ceil(Math.max(d0[1], d1[1], d2[1]) + 1));
    for (let y = by0; y <= by1; y++) {
      const py = y + 0.5;
      for (let x = bx0; x <= bx1; x++) {
        const px = x + 0.5;
        const l0 = ((d1[1] - d2[1]) * (px - d2[0]) + (d2[0] - d1[0]) * (py - d2[1])) / den;
        const l1 = ((d2[1] - d0[1]) * (px - d2[0]) + (d0[0] - d2[0]) * (py - d2[1])) / den;
        const l2 = 1 - l0 - l1;
        const inside = l0 >= 0 && l1 >= 0 && l2 >= 0;
        const k = (y - oy) * ow + (x - ox);
        if (!inside) {
          if (got[k] || l0 * h0 < -1 || l1 * h1 < -1 || l2 * h2 < -1) continue;
        } else if (got[k] === 2) continue;
        got[k] = inside ? 2 : 1;
        sample(l0 * s0[0] + l1 * s1[0] + l2 * s2[0], l0 * s0[1] + l1 * s1[1] + l2 * s2[1], k * 4);
      }
    }
  };
  for (let i = 0; i < n; i++)
    for (let j = 0; j < n; j++) {
      const s00: P = [(j / n) * W, (i / n) * H],
        s10: P = [((j + 1) / n) * W, (i / n) * H],
        s01: P = [(j / n) * W, ((i + 1) / n) * H],
        s11: P = [((j + 1) / n) * W, ((i + 1) / n) * H];
      const d00 = pts[i * (n + 1) + j],
        d10 = pts[i * (n + 1) + j + 1],
        d01 = pts[(i + 1) * (n + 1) + j],
        d11 = pts[(i + 1) * (n + 1) + j + 1];
      tri(s00, s10, s11, d00, d10, d11);
      tri(s00, s11, s01, d00, d11, d01);
    }
  writePx(tmp, od, ow, oh);
  g.drawImage(tmp, ox, oy);
}

/** One textured triangle: source triangle `s` of `img` drawn onto destination triangle `d` (affine). */
function tri(g: CanvasRenderingContext2D, img: HTMLCanvasElement, s0: P, s1: P, s2: P, d0: P, d1: P, d2: P) {
  const den = (s1[0] - s0[0]) * (s2[1] - s0[1]) - (s2[0] - s0[0]) * (s1[1] - s0[1]);
  if (Math.abs(den) < 1e-9) return;
  const a = ((d1[0] - d0[0]) * (s2[1] - s0[1]) - (d2[0] - d0[0]) * (s1[1] - s0[1])) / den;
  const c = ((s1[0] - s0[0]) * (d2[0] - d0[0]) - (s2[0] - s0[0]) * (d1[0] - d0[0])) / den;
  const b = ((d1[1] - d0[1]) * (s2[1] - s0[1]) - (d2[1] - d0[1]) * (s1[1] - s0[1])) / den;
  const d = ((s1[0] - s0[0]) * (d2[1] - d0[1]) - (s2[0] - s0[0]) * (d1[1] - d0[1])) / den;
  const e = d0[0] - a * s0[0] - c * s0[1];
  const f = d0[1] - b * s0[0] - d * s0[1];
  // the clip is grown a little so neighbouring triangles overlap (no hairline seams)
  const mx = (d0[0] + d1[0] + d2[0]) / 3,
    my = (d0[1] + d1[1] + d2[1]) / 3;
  const grow = (p: P): P => {
    const dx = p[0] - mx,
      dy = p[1] - my;
    const l = Math.hypot(dx, dy) || 1;
    return [p[0] + (dx / l) * 0.6, p[1] + (dy / l) * 0.6];
  };
  const [g0, g1, g2] = [grow(d0), grow(d1), grow(d2)];
  g.save();
  g.beginPath();
  g.moveTo(g0[0], g0[1]);
  g.lineTo(g1[0], g1[1]);
  g.lineTo(g2[0], g2[1]);
  g.closePath();
  g.clip();
  g.setTransform(a, b, c, d, e, f);
  const sx = Math.max(0, Math.floor(Math.min(s0[0], s1[0], s2[0])) - 1),
    sy = Math.max(0, Math.floor(Math.min(s0[1], s1[1], s2[1])) - 1);
  const sx2 = Math.min(img.width, Math.ceil(Math.max(s0[0], s1[0], s2[0])) + 1),
    sy2 = Math.min(img.height, Math.ceil(Math.max(s0[1], s1[1], s2[1])) + 1);
  if (sx2 > sx && sy2 > sy) g.drawImage(img, sx, sy, sx2 - sx, sy2 - sy, sx, sy, sx2 - sx, sy2 - sy);
  g.restore();
}

/** The layer with the transformed pixels (`fine`: final quality). */
export function renderXf(x: Xf, fine = false): HTMLCanvasElement {
  const c = cloneCanvas(x.base);
  drawMapped(ctx2d(c), x, x.float, fine);
  return c;
}

/** The selection after the transform (doc-sized), or null. */
export function xfMask(x: Xf, w: number, h: number): HTMLCanvasElement | null {
  if (!x.mask) return null;
  const c = canvas(w, h);
  drawMapped(ctx2d(c), x, x.mask, true);
  return c;
}

// ------------------------------------------------------------ handles

export type Handle =
  | { kind: "move" }
  | { kind: "rotate" }
  | { kind: "scale"; hx: number; hy: number }
  | { kind: "corner"; i: number }
  | { kind: "edge"; i: number }
  | { kind: "warpPt"; k: number }
  | { kind: "warpIn"; u: number; v: number };

const EDGE_SIGNS: P[] = [[0, -1], [1, 0], [0, 1], [-1, 0]];
const mid = (a: P, b: P): P => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
const near = (a: P, b: P, tol: number) => Math.hypot(a[0] - b[0], a[1] - b[1]) <= tol;

function inside(poly: P[], p: P): boolean {
  let r = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i],
      [xj, yj] = poly[j];
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) r = !r;
  }
  return r;
}
/** The warp mesh's outline as a polygon. */
function warpOutline(c: P[], n = 24): P[] {
  const out: P[] = [];
  for (let k = 0; k < n; k++) out.push(warpAt(c, k / n, 0));
  for (let k = 0; k < n; k++) out.push(warpAt(c, 1, k / n));
  for (let k = n; k > 0; k--) out.push(warpAt(c, k / n, 1));
  for (let k = n; k > 0; k--) out.push(warpAt(c, 0, k / n));
  return out;
}
/** The (u, v) of the mesh point nearest to `p`. */
function warpParam(c: P[], p: P): [number, number] {
  let best = [0, 0, Infinity];
  const n = 24;
  for (let i = 0; i <= n; i++)
    for (let j = 0; j <= n; j++) {
      const q = warpAt(c, j / n, i / n);
      const d = (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2;
      if (d < best[2]) best = [j / n, i / n, d];
    }
  const s = 1 / n;
  const [u0, v0] = best;
  for (let i = -6; i <= 6; i++)
    for (let j = -6; j <= 6; j++) {
      const u = Math.min(1, Math.max(0, u0 + (j * s) / 6)),
        v = Math.min(1, Math.max(0, v0 + (i * s) / 6));
      const q = warpAt(c, u, v);
      const d = (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2;
      if (d < best[2]) best = [u, v, d];
    }
  return [best[0], best[1]];
}

/** What a press at document point `p` grabs (`zoom`: screen pixels per document pixel, `ctrl`: distort / skew). */
export function hitXf(x: Xf, p: P, zoom: number, ctrl = false): Handle {
  const tol = 8 / zoom;
  if (x.mode === "warp" && x.warp) {
    const c = x.warp;
    // corners first, then their handles, then the inner points
    for (const k of [0, 3, 15, 12, 1, 2, 4, 7, 8, 11, 13, 14, 5, 6, 9, 10]) if (near(c[k], p, tol)) return { kind: "warpPt", k };
    if (inside(warpOutline(c), p)) {
      const [u, v] = warpParam(c, p);
      return { kind: "warpIn", u, v };
    }
    return { kind: "move" };
  }
  const cs = corners(x);
  const free = x.mode === "free" && !ctrl;
  for (let i = 0; i < 4; i++) {
    if (near(cs[i], p, tol)) return free && isAffine(x) ? { kind: "scale", hx: CORNER_SIGNS[i][0], hy: CORNER_SIGNS[i][1] } : { kind: "corner", i };
    if (near(mid(cs[i], cs[(i + 1) % 4]), p, tol)) return free && isAffine(x) ? { kind: "scale", hx: EDGE_SIGNS[i][0], hy: EDGE_SIGNS[i][1] } : { kind: "edge", i };
  }
  return inside(cs, p) ? { kind: "move" } : { kind: "rotate" };
}

/** Called when a drag starts: a corner or side grabbed on a rectangular box turns it into a free shape. */
export function grabXf(x: Xf, hd: Handle) {
  if ((hd.kind === "corner" || hd.kind === "edge") && isAffine(x)) x.quad = corners(x).map((p) => [...p] as P);
}

/** CSS cursor for a handle (resize arrows follow the box's angle). */
export function xfCursor(x: Xf, hd: Handle): string {
  if (hd.kind === "move") return "move";
  if (hd.kind === "rotate") return "alias";
  if (hd.kind === "warpPt" || hd.kind === "warpIn" || hd.kind === "corner") return "crosshair";
  if (hd.kind === "edge") return "default";
  const a = Math.atan2(hd.hy * Math.sign(x.h || 1), hd.hx * Math.sign(x.w || 1)) + x.rot;
  const oct = ((Math.round(a / (Math.PI / 4)) % 4) + 4) % 4;
  return ["ew-resize", "nwse-resize", "ns-resize", "nesw-resize"][oct];
}

export interface Mods {
  shift: boolean;
  alt: boolean;
  ctrl: boolean;
}

/** The points a non-rectangular box is made of (quad corners or warp mesh). */
const ptsOf = (x: Pick<Xf, "quad" | "warp">) => x.warp ?? x.quad;
/** Indices (into the points) that move with corner `i`. */
const cornerGroup = (x: Xf, i: number) => (x.warp ? WARP_GROUP[WARP_CORNERS[i]] : [i]);

function moveIdx(x: Xf, s0: XfSnap, idx: number[], d: P) {
  const pts = ptsOf(x)!,
    p0 = ptsOf(s0)!;
  for (const k of idx) pts[k] = [p0[k][0] + d[0], p0[k][1] + d[1]];
}
function applyAll(x: Xf, s0: XfSnap, f: (p: P) => P) {
  const pts = ptsOf(x)!,
    p0 = ptsOf(s0)!;
  p0.forEach((p, k) => (pts[k] = f(p)));
}
const proj = (d: P, e: P): P => {
  const l = Math.hypot(e[0], e[1]) || 1;
  const k = (d[0] * e[0] + d[1] * e[1]) / l / l;
  return [e[0] * k, e[1] * k];
};

/** Changes the box: handle `hd` dragged from `a` to `p`, starting from `s0`. */
export function dragXf(x: Xf, s0: XfSnap, hd: Handle, a: P, p: P, m: Mods) {
  let d: P = [p[0] - a[0], p[1] - a[1]];
  if (hd.kind === "move") {
    if (m.shift) Math.abs(d[0]) > Math.abs(d[1]) ? (d[1] = 0) : (d[0] = 0);
    if (ptsOf(s0)) applyAll(x, s0, (q) => [q[0] + d[0], q[1] + d[1]]);
    else Object.assign(x, { cx: s0.cx + d[0], cy: s0.cy + d[1] });
    return;
  }
  if (hd.kind === "rotate") {
    const cs = corners(s0);
    const c: P = ptsOf(s0) ? [(cs[0][0] + cs[1][0] + cs[2][0] + cs[3][0]) / 4, (cs[0][1] + cs[1][1] + cs[2][1] + cs[3][1]) / 4] : [s0.cx, s0.cy];
    let da = Math.atan2(p[1] - c[1], p[0] - c[0]) - Math.atan2(a[1] - c[1], a[0] - c[0]);
    if (ptsOf(s0)) {
      if (m.shift) da = Math.round(da / (Math.PI / 12)) * (Math.PI / 12);
      const co = Math.cos(da),
        si = Math.sin(da);
      applyAll(x, s0, (q) => [c[0] + (q[0] - c[0]) * co - (q[1] - c[1]) * si, c[1] + (q[0] - c[0]) * si + (q[1] - c[1]) * co]);
    } else {
      let rot = s0.rot + da;
      if (m.shift) rot = Math.round(rot / (Math.PI / 12)) * (Math.PI / 12);
      x.rot = rot;
    }
    return;
  }
  if (hd.kind === "scale") {
    Object.assign(x, scaleBox(s0, hd.hx, hd.hy, p, m.shift, m.alt));
    return;
  }
  if (hd.kind === "warpPt") {
    moveIdx(x, s0, WARP_GROUP[hd.k] ?? [hd.k], d);
    return;
  }
  if (hd.kind === "warpIn") {
    // every control point moves by its weight at the grabbed spot, so that spot follows the pointer exactly
    const bu = bern(hd.u),
      bv = bern(hd.v);
    let s2 = 0;
    for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) s2 += (bv[i] * bu[j]) ** 2;
    applyAll(x, s0, (q) => q);
    const pts = x.warp!,
      p0 = s0.warp!;
    for (let i = 0; i < 4; i++)
      for (let j = 0; j < 4; j++) {
        const w = (bv[i] * bu[j]) / s2;
        pts[i * 4 + j] = [p0[i * 4 + j][0] + d[0] * w, p0[i * 4 + j][1] + d[1] * w];
      }
    return;
  }
  const cs = corners(s0);
  const mode = m.ctrl ? (hd.kind === "edge" && m.shift ? "skew" : "distort") : x.mode;
  if (hd.kind === "corner") {
    const i = hd.i;
    if (mode === "free") return frameScale(x, s0, i, d, m.shift);
    if (mode === "distort") return moveIdx(x, s0, cornerGroup(x, i), d);
    // skew / perspective: along the side the drag follows most
    const ea: P = [cs[(i + 1) % 4][0] - cs[i][0], cs[(i + 1) % 4][1] - cs[i][1]];
    const eb: P = [cs[(i + 3) % 4][0] - cs[i][0], cs[(i + 3) % 4][1] - cs[i][1]];
    const pa = proj(d, ea),
      pb = proj(d, eb);
    const useA = Math.hypot(...pa) >= Math.hypot(...pb);
    const dd = useA ? pa : pb;
    moveIdx(x, s0, cornerGroup(x, i), dd);
    if (mode === "perspective") moveIdx(x, s0, cornerGroup(x, useA ? (i + 1) % 4 : (i + 3) % 4), [-dd[0], -dd[1]]);
    return;
  }
  if (hd.kind === "edge") {
    const i = hd.i,
      j = (i + 1) % 4;
    const e: P = [cs[j][0] - cs[i][0], cs[j][1] - cs[i][1]];
    let dd = d;
    if (mode === "skew" || mode === "perspective") dd = proj(d, e);
    else if (mode === "free") dd = proj(d, [-e[1], e[0]]);
    moveIdx(x, s0, [...new Set([...cornerGroup(x, i), ...cornerGroup(x, j)])], dd);
  }
}

/** Scales a free shape from its opposite corner along its two sides (proportional unless `shift`). */
function frameScale(x: Xf, s0: XfSnap, i: number, d: P, shift: boolean) {
  const cs = corners(s0);
  const j = (i + 2) % 4;
  const o = cs[j];
  const u: P = [cs[(j + 1) % 4][0] - o[0], cs[(j + 1) % 4][1] - o[1]];
  const w: P = [cs[(j + 3) % 4][0] - o[0], cs[(j + 3) % 4][1] - o[1]];
  const det = u[0] * w[1] - w[0] * u[1];
  if (Math.abs(det) < 1e-9) return;
  const coef = (r: P): P => [(r[0] * w[1] - w[0] * r[1]) / det, (u[0] * r[1] - r[0] * u[1]) / det];
  const [a0, b0] = coef([cs[i][0] - o[0], cs[i][1] - o[1]]);
  const [a1, b1] = coef([cs[i][0] + d[0] - o[0], cs[i][1] + d[1] - o[1]]);
  let su = a0 ? a1 / a0 : 1,
    sw = b0 ? b1 / b0 : 1;
  if (!shift) su = sw = Math.abs(su) > Math.abs(sw) ? su : sw;
  applyAll(x, s0, (q) => {
    const [cu, cw] = coef([q[0] - o[0], q[1] - o[1]]);
    return [o[0] + cu * su * u[0] + cw * sw * w[0], o[1] + cu * su * u[1] + cw * sw * w[1]];
  });
}

/** The rectangular box after dragging scale handle (hx, hy) to `p`. */
function scaleBox(g0: XfSnap, hx: number, hy: number, p: P, shift: boolean, alt: boolean) {
  const l = local(g0, p);
  const ax = (-hx * g0.w) / 2,
    ay = (-hy * g0.h) / 2;
  let w = g0.w,
    h = g0.h;
  if (hx) w = alt ? 2 * l[0] * hx : (l[0] - ax) * hx;
  if (hy) h = alt ? 2 * l[1] * hy : (l[1] - ay) * hy;
  if (hx && hy && !shift) {
    const kx = w / g0.w,
      ky = h / g0.h;
    const k = Math.abs(kx) > Math.abs(ky) ? kx : ky;
    w = g0.w * k;
    h = g0.h * k;
  }
  if (Math.abs(w) < 1) w = Math.sign(w || 1);
  if (Math.abs(h) < 1) h = Math.sign(h || 1);
  const lc: P = [alt || !hx ? 0 : ax + (hx * w) / 2, alt || !hy ? 0 : ay + (hy * h) / 2];
  const [cx, cy] = toDoc(g0, lc);
  return { cx, cy, w, h };
}

/** Rotation by 90° / 180° and flips, for any kind of box. */
export function turnXf(x: Xf, kind: "cw" | "ccw" | "180" | "flipH" | "flipV") {
  if (isAffine(x)) {
    if (kind === "cw") x.rot += Math.PI / 2;
    else if (kind === "ccw") x.rot -= Math.PI / 2;
    else if (kind === "180") x.rot += Math.PI;
    else if (kind === "flipH") x.w = -x.w;
    else x.h = -x.h;
    return;
  }
  const cs = corners(x);
  const c: P = [(cs[0][0] + cs[1][0] + cs[2][0] + cs[3][0]) / 4, (cs[0][1] + cs[1][1] + cs[2][1] + cs[3][1]) / 4];
  const f = (q: P): P => {
    const dx = q[0] - c[0],
      dy = q[1] - c[1];
    if (kind === "cw") return [c[0] - dy, c[1] + dx];
    if (kind === "ccw") return [c[0] + dy, c[1] - dx];
    if (kind === "180") return [c[0] - dx, c[1] - dy];
    if (kind === "flipH") return [c[0] - dx, c[1] + dy];
    return [c[0] + dx, c[1] - dy];
  };
  const pts = ptsOf(x)!;
  pts.forEach((q, k) => (pts[k] = f(q)));
}

export function resetXf(x: Xf) {
  Object.assign(x, { cx: x.bx + x.bw / 2, cy: x.by + x.bh / 2, w: x.bw, h: x.bh, rot: 0, quad: null, warp: null });
  if (x.mode === "warp") x.warp = initWarp(x);
}

// ------------------------------------------------------------ on screen

/** Box, handles and centre (or the warp mesh), drawn on a context already in document space. */
export function drawXf(g: CanvasRenderingContext2D, x: Xf, zoom: number) {
  const lw = 1 / zoom;
  g.save();
  const line = (path: Path2D) => {
    g.lineWidth = lw * 2;
    g.strokeStyle = "rgba(0,0,0,0.55)";
    g.stroke(path);
    g.lineWidth = lw;
    g.strokeStyle = "#2d8ceb";
    g.stroke(path);
  };
  const square = (q: P, s = 7 * lw) => {
    g.fillStyle = "#fff";
    g.fillRect(q[0] - s / 2, q[1] - s / 2, s, s);
    g.lineWidth = lw;
    g.strokeStyle = "#2d8ceb";
    g.strokeRect(q[0] - s / 2, q[1] - s / 2, s, s);
  };
  const dot = (q: P, r = 3.5 * lw, fill = "#fff") => {
    g.beginPath();
    g.arc(q[0], q[1], r, 0, Math.PI * 2);
    g.fillStyle = fill;
    g.fill();
    g.lineWidth = lw;
    g.strokeStyle = "#2d8ceb";
    g.stroke();
  };
  if (x.mode === "warp" && x.warp) {
    const c = x.warp;
    const grid = new Path2D();
    const n = 32;
    for (const t of [0, 1 / 3, 2 / 3, 1]) {
      for (let k = 0; k <= n; k++) {
        const q = warpAt(c, k / n, t);
        k ? grid.lineTo(q[0], q[1]) : grid.moveTo(q[0], q[1]);
      }
      for (let k = 0; k <= n; k++) {
        const q = warpAt(c, t, k / n);
        k ? grid.lineTo(q[0], q[1]) : grid.moveTo(q[0], q[1]);
      }
    }
    line(grid);
    // corner handles: lines to the corner
    const hl = new Path2D();
    for (const [k, grp] of Object.entries(WARP_GROUP))
      for (const t of grp.slice(1)) {
        hl.moveTo(c[+k][0], c[+k][1]);
        hl.lineTo(c[t][0], c[t][1]);
      }
    g.lineWidth = lw;
    g.strokeStyle = "rgba(45,140,235,0.9)";
    g.stroke(hl);
    c.forEach((q, k) => (WARP_CORNERS.includes(k) ? square(q) : dot(q, [5, 6, 9, 10].includes(k) ? 3 * lw : 3.5 * lw, [5, 6, 9, 10].includes(k) ? "#2d8ceb" : "#fff")));
    g.restore();
    return;
  }
  const cs = corners(x);
  const box = new Path2D();
  cs.forEach((q, i) => (i ? box.lineTo(q[0], q[1]) : box.moveTo(q[0], q[1])));
  box.closePath();
  line(box);
  for (let i = 0; i < 4; i++) {
    square(cs[i]);
    square(mid(cs[i], cs[(i + 1) % 4]));
  }
  const c: P = isAffine(x) ? [x.cx, x.cy] : [(cs[0][0] + cs[1][0] + cs[2][0] + cs[3][0]) / 4, (cs[0][1] + cs[1][1] + cs[2][1] + cs[3][1]) / 4];
  g.beginPath();
  g.arc(c[0], c[1], 4 * lw, 0, Math.PI * 2);
  g.strokeStyle = "#fff";
  g.lineWidth = lw;
  g.stroke();
  g.restore();
}
