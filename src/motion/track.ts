// The Graphics tab's tracking and rotoscoping arithmetic (no DOM): following a patch of pixels from frame to frame
// (normalised cross-correlation, refined below a pixel), fitting how a group of tracked points moved (a shift, a
// shift with turn and scale, or a perspective change), and the Roto Brush: cutting an object out of a frame from a
// few strokes over it and around it, as a bezier mask.
//
// Pictures are grey levels (Gray) or RGBA rows (Rgba), top row first, in the pixels they were read at; callers scale
// between those and the layer's own pixels.
import type { M2, PathData } from "./model";

export interface Gray {
  w: number;
  h: number;
  /** 0..255 */
  v: Float32Array;
}
export interface Rgba {
  width: number;
  height: number;
  data: Uint8ClampedArray | Uint8Array;
}
export type Pt = [number, number];

export function grayOf(img: Rgba): Gray {
  const n = img.width * img.height;
  const v = new Float32Array(n);
  const d = img.data;
  for (let i = 0; i < n; i++) v[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
  return { w: img.width, h: img.height, v };
}

/** The grey level at a point between pixels (edges repeat). */
export function sample(g: Gray, x: number, y: number): number {
  const x0 = Math.max(0, Math.min(g.w - 1, Math.floor(x))),
    y0 = Math.max(0, Math.min(g.h - 1, Math.floor(y)));
  const x1 = Math.min(g.w - 1, x0 + 1),
    y1 = Math.min(g.h - 1, y0 + 1);
  const fx = Math.max(0, Math.min(1, x - x0)),
    fy = Math.max(0, Math.min(1, y - y0));
  const a = g.v[y0 * g.w + x0] * (1 - fx) + g.v[y0 * g.w + x1] * fx;
  const b = g.v[y1 * g.w + x0] * (1 - fx) + g.v[y1 * g.w + x1] * fx;
  return a * (1 - fy) + b * fy;
}

// ------------------------------------------------------------ patches

/** A feature: the grey levels of a rectangle around a point, ready to compare (mean taken out, unit length). */
export interface Patch {
  /** half sizes: the patch is (2·rw+1) × (2·rh+1) */
  rw: number;
  rh: number;
  v: Float32Array;
  /** false: flat (no detail to follow) */
  ok: boolean;
}

export function patchAt(g: Gray, cx: number, cy: number, rw: number, rh: number): Patch {
  rw = Math.max(1, Math.round(rw));
  rh = Math.max(1, Math.round(rh));
  const W = 2 * rw + 1,
    H = 2 * rh + 1;
  const v = new Float32Array(W * H);
  let sum = 0;
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) sum += v[j * W + i] = sample(g, cx - rw + i, cy - rh + j);
  const mean = sum / v.length;
  let ss = 0;
  for (let i = 0; i < v.length; i++) ss += (v[i] -= mean) ** 2;
  const norm = Math.sqrt(ss);
  if (norm > 1e-6) for (let i = 0; i < v.length; i++) v[i] /= norm;
  return { rw, rh, v, ok: norm / Math.sqrt(v.length) > 1.5 };
}

/** Sums of a picture and of its squares over rectangles in constant time. */
class Integral {
  readonly s: Float64Array;
  readonly q: Float64Array;
  readonly W: number;
  constructor(g: Gray) {
    const W = (this.W = g.w + 1);
    this.s = new Float64Array(W * (g.h + 1));
    this.q = new Float64Array(W * (g.h + 1));
    for (let y = 0; y < g.h; y++) {
      let rs = 0,
        rq = 0;
      for (let x = 0; x < g.w; x++) {
        const v = g.v[y * g.w + x];
        rs += v;
        rq += v * v;
        this.s[(y + 1) * W + x + 1] = this.s[y * W + x + 1] + rs;
        this.q[(y + 1) * W + x + 1] = this.q[y * W + x + 1] + rq;
      }
    }
  }
  /** sum and sum of squares over x0 ≤ x < x1, y0 ≤ y < y1 */
  box(x0: number, y0: number, x1: number, y1: number): [number, number] {
    const W = this.W;
    const f = (a: Float64Array) => a[y1 * W + x1] - a[y0 * W + x1] - a[y1 * W + x0] + a[y0 * W + x0];
    return [f(this.s), f(this.q)];
  }
}

const integrals = new WeakMap<Gray, Integral>();
const integralOf = (g: Gray) => {
  let it = integrals.get(g);
  if (!it) integrals.set(g, (it = new Integral(g)));
  return it;
};

export interface Match {
  x: number;
  y: number;
  /** 0..1: how alike the best place is (normalised correlation) */
  conf: number;
}

/**
 * Where a patch is best found in a picture, searching ±sw, ±sh pixels around (px, py). The answer is refined below a
 * pixel by fitting a parabola through the scores around the best one.
 */
export function findPatch(g: Gray, p: Patch, px: number, py: number, sw: number, sh: number): Match | null {
  const W = 2 * p.rw + 1,
    H = 2 * p.rh + 1,
    n = W * H;
  const it = integralOf(g);
  const cx = Math.round(px),
    cy = Math.round(py);
  const x0 = Math.max(p.rw, cx - Math.round(sw)),
    x1 = Math.min(g.w - 1 - p.rw, cx + Math.round(sw));
  const y0 = Math.max(p.rh, cy - Math.round(sh)),
    y1 = Math.min(g.h - 1 - p.rh, cy + Math.round(sh));
  if (x1 < x0 || y1 < y0) return null;
  const sw2 = x1 - x0 + 1;
  const score = new Float32Array(sw2 * (y1 - y0 + 1)).fill(-1);
  let best = -2,
    bx = cx,
    by = cy;
  for (let y = y0; y <= y1; y++)
    for (let x = x0; x <= x1; x++) {
      const [s, q] = it.box(x - p.rw, y - p.rh, x + p.rw + 1, y + p.rh + 1);
      const varr = q - (s * s) / n;
      if (varr < 1e-3) continue;
      let dot = 0;
      for (let j = 0; j < H; j++) {
        const row = (y - p.rh + j) * g.w + x - p.rw,
          pr = j * W;
        for (let i = 0; i < W; i++) dot += g.v[row + i] * p.v[pr + i];
      }
      // the patch's mean is 0, so the picture's mean drops out of the product
      const r = dot / Math.sqrt(varr);
      score[(y - y0) * sw2 + x - x0] = r;
      if (r > best) (best = r), (bx = x), (by = y);
    }
  if (best <= -2) return null;
  const at = (x: number, y: number) => (x < x0 || x > x1 || y < y0 || y > y1 ? best : score[(y - y0) * sw2 + x - x0]);
  const peak = (a: number, b: number, c: number) => {
    const d = a - 2 * b + c;
    return d < -1e-9 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / d)) : 0;
  };
  const [rx, ry] = refine(g, p, bx + peak(at(bx - 1, by), best, at(bx + 1, by)), by + peak(at(bx, by - 1), best, at(bx, by + 1)));
  return { x: rx, y: ry, conf: Math.max(0, Math.min(1, best)) };
}

/**
 * Moves a match below a pixel until the picture under the patch is as like it as it gets (Lucas-Kanade steps on the
 * normalised grey levels); a parabola through the scores alone pulls answers towards whole pixels.
 */
export function refine(g: Gray, p: Patch, x: number, y: number, steps = 6): Pt {
  const W = 2 * p.rw + 1,
    H = 2 * p.rh + 1,
    n = W * H;
  const I = new Float32Array(n),
    gx = new Float32Array(n),
    gy = new Float32Array(n);
  const x0 = x,
    y0 = y;
  for (let it = 0; it < steps; it++) {
    let sum = 0;
    for (let j = 0, k = 0; j < H; j++)
      for (let i = 0; i < W; i++, k++) {
        const u = x - p.rw + i,
          v = y - p.rh + j;
        sum += I[k] = sample(g, u, v);
        gx[k] = (sample(g, u + 0.5, v) - sample(g, u - 0.5, v));
        gy[k] = (sample(g, u, v + 0.5) - sample(g, u, v - 0.5));
      }
    const mean = sum / n;
    let ss = 0;
    for (let k = 0; k < n; k++) ss += (I[k] -= mean) ** 2;
    const norm = Math.sqrt(ss);
    if (norm < 1e-6) break;
    let a = 0,
      b = 0,
      c = 0,
      ex = 0,
      ey = 0;
    for (let k = 0; k < n; k++) {
      const jx = gx[k] / norm,
        jy = gy[k] / norm,
        e = p.v[k] - I[k] / norm;
      a += jx * jx;
      b += jx * jy;
      c += jy * jy;
      ex += jx * e;
      ey += jy * e;
    }
    const det = a * c - b * b;
    if (Math.abs(det) < 1e-12) break;
    const dx = (c * ex - b * ey) / det,
      dy = (a * ey - b * ex) / det;
    x += Math.max(-0.5, Math.min(0.5, dx));
    y += Math.max(-0.5, Math.min(0.5, dy));
    if (Math.abs(dx) + Math.abs(dy) < 0.005) break;
  }
  // it refines, it does not search: a step off by more than a pixel means it lost the feature
  return Math.hypot(x - x0, y - y0) > 1 ? [x0, y0] : [x, y];
}

/**
 * One step of a track point: the feature (from the frame it was last set or adapted on) found in the next frame.
 * `velocity` (pixels a frame) moves the search there first, as a moving object keeps going.
 */
export function trackStep(g: Gray, feature: Patch, from: Pt, velocity: Pt, search: Pt): Match | null {
  return findPatch(g, feature, from[0] + velocity[0], from[1] + velocity[1], search[0], search[1]);
}

// ------------------------------------------------------------ points worth following

/**
 * Up to `n` places with detail in two directions (corners, specks), the strongest first and `gap` pixels apart,
 * optionally only inside a polygon: the Shi-Tomasi measure (the smaller eigenvalue of the gradients' matrix).
 */
export function goodFeatures(g: Gray, n: number, gap: number, inside?: Pt[], r = 3): Pt[] {
  const cand: [number, number, number][] = [];
  let x0 = r + 1,
    y0 = r + 1,
    x1 = g.w - r - 2,
    y1 = g.h - r - 2;
  if (inside?.length) {
    x0 = Math.max(x0, Math.floor(Math.min(...inside.map((p) => p[0]))));
    x1 = Math.min(x1, Math.ceil(Math.max(...inside.map((p) => p[0]))));
    y0 = Math.max(y0, Math.floor(Math.min(...inside.map((p) => p[1]))));
    y1 = Math.min(y1, Math.ceil(Math.max(...inside.map((p) => p[1]))));
  }
  const step = Math.max(1, Math.round(gap / 3));
  for (let y = y0; y <= y1; y += step)
    for (let x = x0; x <= x1; x += step) {
      if (inside?.length && !inPoly(inside, x, y)) continue;
      let a = 0,
        b = 0,
        c = 0;
      for (let j = -r; j <= r; j++)
        for (let i = -r; i <= r; i++) {
          const k = (y + j) * g.w + x + i;
          const gx = (g.v[k + 1] - g.v[k - 1]) / 2,
            gy = (g.v[k + g.w] - g.v[k - g.w]) / 2;
          a += gx * gx;
          b += gx * gy;
          c += gy * gy;
        }
      const m = (a + c) / 2 - Math.sqrt(((a - c) / 2) ** 2 + b * b);
      if (m > 0) cand.push([m, x, y]);
    }
  cand.sort((p, q) => q[0] - p[0]);
  const top = cand.length ? cand[0][0] : 0;
  const out: Pt[] = [];
  for (const [m, x, y] of cand) {
    if (m < top * 0.02 || out.length >= n) break;
    if (out.every(([u, v]) => Math.hypot(u - x, v - y) >= gap)) out.push([x, y]);
  }
  return out;
}

export function inPoly(poly: Pt[], x: number, y: number): boolean {
  let on = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i],
      [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) on = !on;
  }
  return on;
}

// ------------------------------------------------------------ how a group of points moved

/** A perspective change: x' = (a·x + b·y + c) / (g·x + h·y + 1), y' = (d·x + e·y + f) / (g·x + h·y + 1). */
export type H3 = [number, number, number, number, number, number, number, number];

export const H_IDENT: H3 = [1, 0, 0, 0, 1, 0, 0, 0];
export const fromM2 = (m: M2): H3 => [m.a, m.c, m.e, m.b, m.d, m.f, 0, 0];

export function applyH(h: H3, x: number, y: number): Pt {
  const w = h[6] * x + h[7] * y + 1;
  return [(h[0] * x + h[1] * y + h[2]) / w, (h[3] * x + h[4] * y + h[5]) / w];
}

/** The shift that best takes `a` onto `b`. */
export function fitShift(a: Pt[], b: Pt[]): M2 {
  let dx = 0,
    dy = 0;
  for (let i = 0; i < a.length; i++) (dx += b[i][0] - a[i][0]), (dy += b[i][1] - a[i][1]);
  const n = Math.max(1, a.length);
  return { a: 1, b: 0, c: 0, d: 1, e: dx / n, f: dy / n };
}

/** The shift, turn and even scale that best take `a` onto `b` (least squares; a single point: a shift). */
export function fitSimilar(a: Pt[], b: Pt[]): M2 {
  const n = a.length;
  if (n < 2) return fitShift(a, b);
  let ax = 0,
    ay = 0,
    bx = 0,
    by = 0;
  for (let i = 0; i < n; i++) (ax += a[i][0]), (ay += a[i][1]), (bx += b[i][0]), (by += b[i][1]);
  (ax /= n), (ay /= n), (bx /= n), (by /= n);
  let sc = 0,
    ss = 0,
    aa = 0;
  for (let i = 0; i < n; i++) {
    const px = a[i][0] - ax,
      py = a[i][1] - ay,
      qx = b[i][0] - bx,
      qy = b[i][1] - by;
    sc += px * qx + py * qy;
    ss += px * qy - py * qx;
    aa += px * px + py * py;
  }
  if (aa < 1e-9) return fitShift(a, b);
  const c = sc / aa,
    s = ss / aa;
  return { a: c, b: s, c: -s, d: c, e: bx - c * ax + s * ay, f: by - s * ax - c * ay };
}

/** Solves A·x = y by elimination with pivoting (null: no single answer). */
export function solve(A: number[][], y: number[]): number[] | null {
  const n = y.length;
  const M = A.map((r, i) => [...r, y[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const k = M[r][c] / M[c][c];
      for (let j = c; j <= n; j++) M[r][j] -= k * M[c][j];
    }
  }
  return M.map((r, i) => r[n] / r[i]);
}

/** The perspective change that best takes `a` onto `b` (four points or more; fewer: a turn and scale). */
export function fitPerspective(a: Pt[], b: Pt[]): H3 {
  if (a.length < 4) return fromM2(fitSimilar(a, b));
  // move both sets to their middles and scale them to about 1, which keeps the equations well conditioned
  const norm = (p: Pt[]) => {
    const mx = p.reduce((s, q) => s + q[0], 0) / p.length,
      my = p.reduce((s, q) => s + q[1], 0) / p.length;
    const d = p.reduce((s, q) => s + Math.hypot(q[0] - mx, q[1] - my), 0) / p.length || 1;
    return { mx, my, k: Math.SQRT2 / d };
  };
  const na = norm(a),
    nb = norm(b);
  const AtA = Array.from({ length: 8 }, () => new Array(8).fill(0));
  const Atb = new Array(8).fill(0);
  const row = (r: number[], v: number) => {
    for (let i = 0; i < 8; i++) {
      Atb[i] += r[i] * v;
      for (let j = 0; j < 8; j++) AtA[i][j] += r[i] * r[j];
    }
  };
  for (let i = 0; i < a.length; i++) {
    const x = (a[i][0] - na.mx) * na.k,
      y = (a[i][1] - na.my) * na.k;
    const u = (b[i][0] - nb.mx) * nb.k,
      v = (b[i][1] - nb.my) * nb.k;
    row([x, y, 1, 0, 0, 0, -u * x, -u * y], u);
    row([0, 0, 0, x, y, 1, -v * x, -v * y], v);
  }
  const s = solve(AtA, Atb);
  if (!s) return fromM2(fitSimilar(a, b));
  // undo the normalisation: H = Tb⁻¹ · Hn · Ta
  const Hn = [s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7], 1];
  const Ta = [na.k, 0, -na.k * na.mx, 0, na.k, -na.k * na.my, 0, 0, 1];
  const Tbi = [1 / nb.k, 0, nb.mx, 0, 1 / nb.k, nb.my, 0, 0, 1];
  const m3 = (p: number[], q: number[]) => [0, 1, 2].flatMap((r) => [0, 1, 2].map((c) => p[r * 3] * q[c] + p[r * 3 + 1] * q[3 + c] + p[r * 3 + 2] * q[6 + c]));
  const H = m3(Tbi, m3(Hn, Ta));
  const w = H[8] || 1;
  return H.slice(0, 8).map((x) => x / w) as H3;
}

export type MaskMethod = "position" | "similar" | "perspective";

/**
 * How the points moved, ignoring the ones that went astray: fit them all, drop those far worse than the rest (three
 * times the middle error, and at least two pixels), fit again.
 */
export function fitMoved(a: Pt[], b: Pt[], method: MaskMethod): H3 {
  const fit = (p: Pt[], q: Pt[]): H3 => (method === "position" ? fromM2(fitShift(p, q)) : method === "similar" ? fromM2(fitSimilar(p, q)) : fitPerspective(p, q));
  let h = fit(a, b);
  if (a.length < 3) return h;
  const err = a.map((p, i) => {
    const q = applyH(h, p[0], p[1]);
    return Math.hypot(q[0] - b[i][0], q[1] - b[i][1]);
  });
  const mid = [...err].sort((x, y) => x - y)[Math.floor(err.length / 2)];
  const keep = err.map((e) => e <= Math.max(2, mid * 3));
  const need = method === "perspective" ? 4 : method === "similar" ? 2 : 1;
  if (keep.filter(Boolean).length >= need && keep.some((k) => !k)) h = fit(a.filter((_, i) => keep[i]), b.filter((_, i) => keep[i]));
  return h;
}

/** A bezier path moved by a perspective change: its vertices and the ends of its handles. */
export function movePath(p: PathData, h: H3): PathData {
  const out = p.slice();
  for (let i = 0; i + 5 < p.length; i += 6) {
    const [x, y] = applyH(h, p[i], p[i + 1]);
    const [ix, iy] = applyH(h, p[i] + p[i + 2], p[i + 1] + p[i + 3]);
    const [ox, oy] = applyH(h, p[i] + p[i + 4], p[i + 1] + p[i + 5]);
    out[i] = x;
    out[i + 1] = y;
    out[i + 2] = ix - x;
    out[i + 3] = iy - y;
    out[i + 4] = ox - x;
    out[i + 5] = oy - y;
  }
  return out;
}

// ------------------------------------------------------------ Roto Brush

export interface RotoStroke {
  /** pixels of the picture the brush went over */
  pts: Pt[];
  /** brush radius, px */
  r: number;
  /** a background stroke (After Effects: Alt-drag) */
  bg?: boolean;
}

/** Pixels a stroke covers, as indices. */
function strokeCover(s: RotoStroke, w: number, h: number): number[] {
  const out = new Set<number>();
  const r = Math.max(1, s.r);
  const dot = (cx: number, cy: number) => {
    for (let y = Math.max(0, Math.floor(cy - r)); y <= Math.min(h - 1, Math.ceil(cy + r)); y++)
      for (let x = Math.max(0, Math.floor(cx - r)); x <= Math.min(w - 1, Math.ceil(cx + r)); x++) if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) out.add(y * w + x);
  };
  for (let i = 0; i < s.pts.length; i++) {
    const [x, y] = s.pts[i];
    dot(x, y);
    const q = s.pts[i + 1];
    if (!q) continue;
    const d = Math.hypot(q[0] - x, q[1] - y),
      n = Math.ceil(d / Math.max(1, r / 2));
    for (let k = 1; k < n; k++) dot(x + ((q[0] - x) * k) / n, y + ((q[1] - y) * k) / n);
  }
  return [...out];
}

/** Colours a little closer to how the eye tells them apart than RGB. */
function lab3(d: Rgba["data"], i: number): [number, number, number] {
  const r = d[i * 4],
    g = d[i * 4 + 1],
    b = d[i * 4 + 2];
  return [0.299 * r + 0.587 * g + 0.114 * b, (r - g) * 0.9, (r + g) / 2 - b];
}

/** A few typical colours of a set of pixels (k-means). */
export function palette(cols: [number, number, number][], k: number): [number, number, number][] {
  if (!cols.length) return [];
  const step = Math.max(1, Math.floor(cols.length / 4000));
  const s = cols.filter((_, i) => i % step === 0);
  k = Math.min(k, s.length);
  // spread starting centres: each next one the colour farthest from those chosen
  const cen: [number, number, number][] = [s[0].slice() as [number, number, number]];
  const d2 = (a: number[], b: number[]) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;
  while (cen.length < k) {
    let far = 0,
      at = 0;
    for (let i = 0; i < s.length; i++) {
      const m = Math.min(...cen.map((c) => d2(c, s[i])));
      if (m > far) (far = m), (at = i);
    }
    if (far < 1) break;
    cen.push(s[at].slice() as [number, number, number]);
  }
  for (let it = 0; it < 8; it++) {
    const acc = cen.map(() => [0, 0, 0, 0]);
    for (const c of s) {
      let bi = 0,
        bd = Infinity;
      cen.forEach((q, i) => {
        const d = d2(q, c);
        if (d < bd) (bd = d), (bi = i);
      });
      const a = acc[bi];
      (a[0] += c[0]), (a[1] += c[1]), (a[2] += c[2]), a[3]++;
    }
    acc.forEach((a, i) => a[3] && (cen[i] = [a[0] / a[3], a[1] / a[3], a[2] / a[3]]));
  }
  return cen;
}

/**
 * The Roto Brush: the object the foreground strokes went over, told apart from what the background strokes (and,
 * unless the object touches it, the picture's border) went over by colour, and kept to the part joined to the
 * foreground strokes, with its holes filled. 1 marks the object.
 */
export function rotoSegment(img: Rgba, strokes: RotoStroke[]): Uint8Array {
  const w = img.width,
    h = img.height,
    d = img.data;
  const fgIdx = new Set<number>(),
    bgIdx = new Set<number>();
  for (const s of strokes) for (const i of strokeCover(s, w, h)) (s.bg ? bgIdx : fgIdx).add(i);
  for (const i of bgIdx) fgIdx.delete(i);
  const out = new Uint8Array(w * h);
  if (!fgIdx.size) return out;
  // the background is what the background strokes covered, and a ring along the border away from the object
  const fx = [...fgIdx].map((i) => i % w),
    fy = [...fgIdx].map((i) => Math.floor(i / w));
  const pad = Math.max(4, Math.round(Math.min(w, h) * 0.02));
  const bx0 = Math.min(...fx) - pad * 3,
    bx1 = Math.max(...fx) + pad * 3,
    by0 = Math.min(...fy) - pad * 3,
    by1 = Math.max(...fy) + pad * 3;
  const ring: number[] = [];
  const stepR = Math.max(1, Math.floor((w + h) / 1500));
  for (let y = 0; y < h; y += stepR)
    for (let x = 0; x < w; x += stepR) {
      const edge = x < pad || y < pad || x >= w - pad || y >= h - pad;
      if (edge && !(x >= bx0 && x <= bx1 && y >= by0 && y <= by1)) ring.push(y * w + x);
    }
  const fgP = palette([...fgIdx].map((i) => lab3(d, i)), 6);
  const bgP = palette([...bgIdx, ...ring].map((i) => lab3(d, i)), 8);
  // with nothing known of the background, anything unlike the object is background
  const near = (p: [number, number, number][], c: [number, number, number]) => Math.min(...p.map((q) => Math.hypot(q[0] - c[0], q[1] - c[1], q[2] - c[2])));
  const fgSpread = Math.max(12, ...[...fgIdx].filter((_, i) => i % 7 === 0).map((i) => near(fgP, lab3(d, i))));
  const like = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    if (bgIdx.has(i)) continue;
    const c = lab3(d, i);
    const df = near(fgP, c);
    like[i] = fgIdx.has(i) || (bgP.length ? df < near(bgP, c) * 0.95 : df < fgSpread * 1.5) ? 1 : 0;
  }
  // smooth the edge a little: close, then open, with a 3×3 square
  const morph = (src: Uint8Array, grow: boolean) => {
    const o = new Uint8Array(w * h);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        let v = grow ? 0 : 1;
        for (let j = -1; j <= 1 && v === (grow ? 0 : 1); j++)
          for (let i = -1; i <= 1; i++) {
            const xx = Math.min(w - 1, Math.max(0, x + i)),
              yy = Math.min(h - 1, Math.max(0, y + j));
            if (grow ? src[yy * w + xx] : !src[yy * w + xx]) {
              v = grow ? 1 : 0;
              break;
            }
          }
        o[y * w + x] = v;
      }
    return o;
  };
  let m = morph(morph(like, true), false);
  m = morph(morph(m, false), true);
  for (const i of fgIdx) m[i] = 1;
  for (const i of bgIdx) m[i] = 0;
  // keep what is joined to the foreground strokes
  const seen = new Uint8Array(w * h);
  const stack = [...fgIdx].filter((i) => m[i]);
  for (const i of stack) seen[i] = 1;
  while (stack.length) {
    const i = stack.pop()!;
    out[i] = 1;
    const x = i % w;
    for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) if (j >= 0 && j < w * h && m[j] && !seen[j]) (seen[j] = 1), stack.push(j);
  }
  return fillHoles(out, w, h);
}

/** Background pixels that the outside cannot reach become object pixels. */
export function fillHoles(m: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h).fill(1);
  const stack: number[] = [];
  const seed = (i: number) => !m[i] && out[i] && ((out[i] = 0), stack.push(i));
  for (let x = 0; x < w; x++) seed(x), seed((h - 1) * w + x);
  for (let y = 0; y < h; y++) seed(y * w), seed(y * w + w - 1);
  while (stack.length) {
    const i = stack.pop()!;
    const x = i % w;
    if (x > 0) seed(i - 1);
    if (x < w - 1) seed(i + 1);
    if (i >= w) seed(i - w);
    if (i < w * (h - 1)) seed(i + w);
  }
  return out;
}

/**
 * The outline of the biggest object in a mask (1 inside), walking pixel corners round it clockwise on screen. The
 * points are the corners, so a single pixel gives a 1×1 square.
 */
export function outline(m: Uint8Array, w: number, h: number): Pt[] {
  const at = (x: number, y: number) => x >= 0 && y >= 0 && x < w && y < h && m[y * w + x] === 1;
  // label the pieces and take the biggest
  const lab = new Int32Array(w * h).fill(-1);
  let best = -1,
    bestN = 0,
    bestStart = -1;
  for (let i = 0, id = 0; i < w * h; i++) {
    if (!m[i] || lab[i] >= 0) continue;
    let n = 0;
    const st = [i];
    lab[i] = id;
    while (st.length) {
      const k = st.pop()!;
      n++;
      const x = k % w;
      for (const j of [x > 0 ? k - 1 : -1, x < w - 1 ? k + 1 : -1, k - w, k + w]) if (j >= 0 && j < w * h && m[j] && lab[j] < 0) (lab[j] = id), st.push(j);
    }
    if (n > bestN) (bestN = n), (best = id), (bestStart = i);
    id++;
  }
  if (best < 0) return [];
  const inB = (x: number, y: number) => at(x, y) && lab[y * w + x] === best;
  // the top-left pixel of the piece: its top-left corner is on the outer edge; walk with the piece on the right
  const sx = bestStart % w,
    sy = Math.floor(bestStart / w);
  const out: Pt[] = [];
  // directions: 0 right, 1 down, 2 left, 3 up; from a corner (x, y) the pixels around it are (x-1|x, y-1|y)
  const DX = [1, 0, -1, 0],
    DY = [0, 1, 0, -1];
  let x = sx,
    y = sy,
    dir = 0;
  const limit = 4 * (w + 1) * (h + 1);
  for (let n = 0; n < limit; n++) {
    out.push([x, y]);
    x += DX[dir];
    y += DY[dir];
    if (x === sx && y === sy) break;
    // the pixels ahead-left and ahead-right of the corner just reached, going in `dir`
    const px = (d: number, side: 0 | 1): boolean => {
      // for each direction, the two pixels in front of the corner: left of the way and right of it
      const cells: [number, number][][] = [
        [[x, y - 1], [x, y]],
        [[x, y], [x - 1, y]],
        [[x - 1, y], [x - 1, y - 1]],
        [[x - 1, y - 1], [x, y - 1]],
      ];
      const [cx, cy] = cells[d][side];
      return inB(cx, cy);
    };
    const left = px(dir, 0),
      right = px(dir, 1);
    if (left) dir = (dir + 3) % 4;
    else if (!right) dir = (dir + 1) % 4;
  }
  return dropStraight(out);
}

/** Leaves out points in the middle of straight runs. */
function dropStraight(p: Pt[]): Pt[] {
  const n = p.length;
  if (n < 3) return p;
  return p.filter((q, i) => {
    const a = p[(i + n - 1) % n],
      b = p[(i + 1) % n];
    return (q[0] - a[0]) * (b[1] - q[1]) - (q[1] - a[1]) * (b[0] - q[0]) !== 0;
  });
}

/** Fewer points that stay within `eps` pixels of a closed outline (Ramer-Douglas-Peucker). */
export function simplify(p: Pt[], eps: number): Pt[] {
  if (p.length < 4) return p.slice();
  // start from the two points farthest apart, so a closed outline splits in two open runs
  const i0 = 0;
  let i1 = 0,
    far = -1;
  for (let i = 0; i < p.length; i++) {
    const d = Math.hypot(p[i][0] - p[0][0], p[i][1] - p[0][1]);
    if (d > far) (far = d), (i1 = i);
  }
  const run = (a: number, b: number): Pt[] => {
    const pts: Pt[] = [];
    for (let i = a; ; i = (i + 1) % p.length) {
      pts.push(p[i]);
      if (i === b) break;
    }
    return pts;
  };
  const rdp = (q: Pt[]): Pt[] => {
    if (q.length < 3) return q;
    const [ax, ay] = q[0],
      [bx, by] = q[q.length - 1];
    const L = Math.hypot(bx - ax, by - ay) || 1;
    let at = 0,
      dm = -1;
    for (let i = 1; i < q.length - 1; i++) {
      const d = Math.abs((bx - ax) * (ay - q[i][1]) - (ax - q[i][0]) * (by - ay)) / L;
      if (d > dm) (dm = d), (at = i);
    }
    if (dm <= eps) return [q[0], q[q.length - 1]];
    const l = rdp(q.slice(0, at + 1)),
      r = rdp(q.slice(at));
    return [...l.slice(0, -1), ...r];
  };
  const a = rdp(run(i0, i1)),
    b = rdp(run(i1, i0));
  return [...a.slice(0, -1), ...b.slice(0, -1)];
}

/** A smooth closed bezier path through points (handles a third of the way to the neighbours, Catmull-Rom). */
export function smoothPath(p: Pt[], tension = 1): PathData {
  const n = p.length;
  const out: PathData = [];
  for (let i = 0; i < n; i++) {
    const a = p[(i + n - 1) % n],
      b = p[(i + 1) % n];
    const tx = ((b[0] - a[0]) / 6) * tension,
      ty = ((b[1] - a[1]) / 6) * tension;
    out.push(p[i][0], p[i][1], -tx, -ty, tx, ty);
  }
  return out;
}

/** The Roto Brush's result as a mask outline: the object's edge simplified to about one point per `detail` px. */
export function rotoPath(m: Uint8Array, w: number, h: number, detail = 6): PathData {
  const o = outline(m, w, h);
  if (o.length < 3) return [];
  let s = simplify(o, Math.max(0.75, detail / 4));
  // never more than 120 points
  for (let e = detail / 4; s.length > 120; e *= 1.5) s = simplify(o, e);
  return smoothPath(s);
}

/**
 * `n` points evenly spaced along a closed outline, going round it the same way. The first is the one nearest `near`
 * (the previous frame's first point), so outlines of following frames blend point by point.
 */
export function resampleClosed(p: Pt[], n: number, near?: Pt): Pt[] {
  if (p.length < 2) return p.slice();
  const seg: number[] = [];
  let total = 0;
  for (let i = 0; i < p.length; i++) {
    const a = p[i],
      b = p[(i + 1) % p.length];
    seg.push(Math.hypot(b[0] - a[0], b[1] - a[1]));
    total += seg[i];
  }
  if (total < 1e-9) return Array.from({ length: n }, () => p[0].slice() as Pt);
  const out: Pt[] = [];
  for (let k = 0, i = 0, acc = 0; k < n; k++) {
    const want = (k / n) * total;
    while (i < p.length - 1 && acc + seg[i] < want) acc += seg[i++];
    const f = seg[i] > 0 ? (want - acc) / seg[i] : 0;
    const a = p[i],
      b = p[(i + 1) % p.length];
    out.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]);
  }
  if (!near) return out;
  let at = 0,
    bd = Infinity;
  out.forEach((q, i) => {
    const d = Math.hypot(q[0] - near[0], q[1] - near[1]);
    if (d < bd) (bd = d), (at = i);
  });
  return [...out.slice(at), ...out.slice(0, at)];
}

/** A soft matte (alpha 0..255, RGBA rows) as an object mask: 1 where it is more than half opaque. */
export function matteMask(img: Rgba): Uint8Array {
  const n = img.width * img.height,
    out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = img.data[i * 4 + 3] > 127 ? 1 : 0;
  return fillHoles(out, img.width, img.height);
}
