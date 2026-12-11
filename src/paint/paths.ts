// Vector paths, as in Photoshop's Paths panel: Bézier anchors with handles, drawn with the pen and edited with the
// path / direct selection tools. Paths fill, stroke or become selections; vector shape layers keep one as their
// outline and stay editable.
import { uid } from "../model";
import { canvas, ctx2d } from "./doc";

export interface Node {
  x: number;
  y: number;
  /** handle into the anchor (from the previous segment) and out of it */
  ix: number;
  iy: number;
  ox: number;
  oy: number;
  /** a corner: the handles move on their own */
  corner?: boolean;
}
export interface SubPath {
  pts: Node[];
  closed: boolean;
}
export interface PathData {
  id: string;
  name: string;
  subs: SubPath[];
  /** the Work Path (a pen drawing not saved under a name yet) */
  work?: boolean;
}
export interface VecShape {
  subs: SubPath[];
  fill: string | null;
  stroke: string | null;
  strokeW: number;
  /** dashed outline */
  dash?: boolean;
}

export const node = (x: number, y: number): Node => ({ x, y, ix: x, iy: y, ox: x, oy: y, corner: true });
export const newPath = (name: string, work = false): PathData => ({ id: uid("path"), name, subs: [], work });

export function subsPath(subs: SubPath[], m?: DOMMatrix): Path2D {
  const p = new Path2D();
  for (const s of subs) {
    if (!s.pts.length) continue;
    const q = s.pts;
    p.moveTo(q[0].x, q[0].y);
    const seg = (a: Node, b: Node) => p.bezierCurveTo(a.ox, a.oy, b.ix, b.iy, b.x, b.y);
    for (let i = 1; i < q.length; i++) seg(q[i - 1], q[i]);
    if (s.closed && q.length > 1) {
      seg(q[q.length - 1], q[0]);
      p.closePath();
    }
  }
  if (!m) return p;
  const out = new Path2D();
  out.addPath(p, m);
  return out;
}

export function renderVec(v: VecShape, w: number, h: number): HTMLCanvasElement {
  const c = canvas(w, h);
  const g = ctx2d(c);
  const p = subsPath(v.subs);
  if (v.fill) {
    g.fillStyle = v.fill;
    g.fill(p, "nonzero");
  }
  if (v.stroke && v.strokeW > 0) {
    g.strokeStyle = v.stroke;
    g.lineWidth = v.strokeW;
    g.lineJoin = "round";
    g.lineCap = "round";
    if (v.dash) g.setLineDash([v.strokeW * 2, v.strokeW * 1.5]);
    g.stroke(p);
  }
  return c;
}

/** Point on a cubic segment. */
export function bez(a: Node, b: Node, t: number): [number, number] {
  const u = 1 - t;
  return [
    u * u * u * a.x + 3 * u * u * t * a.ox + 3 * u * t * t * b.ix + t * t * t * b.x,
    u * u * u * a.y + 3 * u * u * t * a.oy + 3 * u * t * t * b.iy + t * t * t * b.y,
  ];
}
/** Splits segment a→b at t (de Casteljau); returns the new anchor and updates a.out / b.in. */
export function splitAt(a: Node, b: Node, t: number): Node {
  const L = (p: number, q: number) => p + (q - p) * t;
  const x01 = L(a.x, a.ox), y01 = L(a.y, a.oy);
  const x12 = L(a.ox, b.ix), y12 = L(a.oy, b.iy);
  const x23 = L(b.ix, b.x), y23 = L(b.iy, b.y);
  const x012 = L(x01, x12), y012 = L(y01, y12);
  const x123 = L(x12, x23), y123 = L(y12, y23);
  const x = L(x012, x123), y = L(y012, y123);
  a.ox = x01;
  a.oy = y01;
  b.ix = x23;
  b.iy = y23;
  return { x, y, ix: x012, iy: y012, ox: x123, oy: y123, corner: false };
}

/** Polyline of a subpath (`n` points per segment). */
export function flattenSub(s: SubPath, n = 16): [number, number][] {
  const out: [number, number][] = [];
  const q = s.pts;
  if (!q.length) return out;
  out.push([q[0].x, q[0].y]);
  const segs = s.closed ? q.length : q.length - 1;
  for (let i = 0; i < segs; i++) {
    const a = q[i],
      b = q[(i + 1) % q.length];
    for (let k = 1; k <= n; k++) out.push(bez(a, b, k / n));
  }
  return out;
}

export type PathHit =
  | { kind: "anchor"; sub: number; i: number }
  | { kind: "in" | "out"; sub: number; i: number }
  | { kind: "segment"; sub: number; i: number; t: number }
  | null;

/** What of the path is under `p` (`tol` in document pixels). Handles only count when `handles` is on. */
export function hitPath(subs: SubPath[], p: [number, number], tol: number, handles = true): PathHit {
  const d2 = (x: number, y: number) => (x - p[0]) ** 2 + (y - p[1]) ** 2;
  const t2 = tol * tol;
  for (let s = 0; s < subs.length; s++)
    for (let i = 0; i < subs[s].pts.length; i++) {
      const n = subs[s].pts[i];
      if (d2(n.x, n.y) <= t2) return { kind: "anchor", sub: s, i };
      if (handles) {
        if ((n.ox !== n.x || n.oy !== n.y) && d2(n.ox, n.oy) <= t2) return { kind: "out", sub: s, i };
        if ((n.ix !== n.x || n.iy !== n.y) && d2(n.ix, n.iy) <= t2) return { kind: "in", sub: s, i };
      }
    }
  let best: PathHit = null;
  let bd = t2;
  for (let s = 0; s < subs.length; s++) {
    const q = subs[s].pts;
    const segs = subs[s].closed ? q.length : q.length - 1;
    for (let i = 0; i < segs; i++) {
      const a = q[i],
        b = q[(i + 1) % q.length];
      for (let k = 0; k <= 40; k++) {
        const [x, y] = bez(a, b, k / 40);
        const dd = d2(x, y);
        if (dd < bd) {
          bd = dd;
          best = { kind: "segment", sub: s, i, t: k / 40 };
        }
      }
    }
  }
  return best;
}

/** Inside any closed subpath (non-zero rule). */
export function insidePath(subs: SubPath[], p: [number, number]): boolean {
  const c = canvas(1, 1);
  return ctx2d(c).isPointInPath(subsPath(subs), p[0], p[1]);
}

export function pathBounds(subs: SubPath[]): [number, number, number, number] | null {
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (const s of subs)
    for (const q of flattenSub(s, 8)) {
      x0 = Math.min(x0, q[0]);
      y0 = Math.min(y0, q[1]);
      x1 = Math.max(x1, q[0]);
      y1 = Math.max(y1, q[1]);
    }
  return x0 === Infinity ? null : [x0, y0, x1 - x0, y1 - y0];
}

export function mapSubs(subs: SubPath[], f: (x: number, y: number) => [number, number]): SubPath[] {
  return subs.map((s) => ({
    closed: s.closed,
    pts: s.pts.map((n) => {
      const [x, y] = f(n.x, n.y);
      const [ix, iy] = f(n.ix, n.iy);
      const [ox, oy] = f(n.ox, n.oy);
      return { x, y, ix, iy, ox, oy, corner: n.corner };
    }),
  }));
}
export const cloneSubs = (subs: SubPath[]): SubPath[] => JSON.parse(JSON.stringify(subs));

// ------------------------------------------------------------ shapes as paths

const K = 0.5522847498;
export function rectSub(x: number, y: number, w: number, h: number, r = 0): SubPath {
  if (r <= 0) return { closed: true, pts: [node(x, y), node(x + w, y), node(x + w, y + h), node(x, y + h)] };
  r = Math.min(r, w / 2, h / 2);
  const k = r * K;
  const n = (px: number, py: number, ix: number, iy: number, ox: number, oy: number): Node => ({ x: px, y: py, ix, iy, ox, oy, corner: false });
  return {
    closed: true,
    pts: [
      n(x + r, y, x + r - k, y, x + r, y),
      n(x + w - r, y, x + w - r, y, x + w - r + k, y),
      n(x + w, y + r, x + w, y + r - k, x + w, y + r),
      n(x + w, y + h - r, x + w, y + h - r, x + w, y + h - r + k),
      n(x + w - r, y + h, x + w - r + k, y + h, x + w - r, y + h),
      n(x + r, y + h, x + r, y + h, x + r - k, y + h),
      n(x, y + h - r, x, y + h - r + k, x, y + h - r),
      n(x, y + r, x, y + r, x, y + r - k),
    ],
  };
}
export function ellipseSub(cx: number, cy: number, rx: number, ry: number): SubPath {
  const kx = rx * K,
    ky = ry * K;
  const n = (x: number, y: number, ix: number, iy: number, ox: number, oy: number): Node => ({ x, y, ix, iy, ox, oy, corner: false });
  return {
    closed: true,
    pts: [
      n(cx, cy - ry, cx - kx, cy - ry, cx + kx, cy - ry),
      n(cx + rx, cy, cx + rx, cy - ky, cx + rx, cy + ky),
      n(cx, cy + ry, cx + kx, cy + ry, cx - kx, cy + ry),
      n(cx - rx, cy, cx - rx, cy + ky, cx - rx, cy - ky),
    ],
  };
}
export function polySub(pts: [number, number][], closed = true): SubPath {
  return { closed, pts: pts.map(([x, y]) => node(x, y)) };
}

// ------------------------------------------------------------ path from a selection (Make Work Path)

/**
 * Outlines of a mask (alpha > 127) as polygons, simplified to `tol` pixels: marching squares, then
 * Ramer–Douglas–Peucker.
 */
export function maskToSubs(m: HTMLCanvasElement, tol = 1.5): SubPath[] {
  const { width: w, height: h } = m;
  const a = m.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, w, h).data;
  const on = (x: number, y: number) => x >= 0 && y >= 0 && x < w && y < h && a[(y * w + x) * 4 + 3] > 127;
  // edges between inside and outside pixels, as directed unit segments (inside on the left), chained into loops
  const next = new Map<number, number[]>();
  const key = (x: number, y: number) => y * (w + 1) + x;
  const addE = (x0: number, y0: number, x1: number, y1: number) => {
    const k = key(x0, y0);
    const l = next.get(k);
    if (l) l.push(key(x1, y1));
    else next.set(k, [key(x1, y1)]);
  };
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      if (!on(x, y)) continue;
      if (!on(x, y - 1)) addE(x, y, x + 1, y);
      if (!on(x + 1, y)) addE(x + 1, y, x + 1, y + 1);
      if (!on(x, y + 1)) addE(x + 1, y + 1, x, y + 1);
      if (!on(x - 1, y)) addE(x, y + 1, x, y);
    }
  const loops: [number, number][][] = [];
  for (const [start] of next) {
    if (!next.get(start)?.length) continue;
    const loop: [number, number][] = [];
    let k = start;
    for (let guard = 0; guard < 4 * w * h + 4; guard++) {
      const l = next.get(k);
      if (!l || !l.length) break;
      const n = l.pop()!;
      loop.push([k % (w + 1), Math.floor(k / (w + 1))]);
      k = n;
      if (k === start) break;
    }
    if (loop.length >= 4) loops.push(loop);
  }
  return loops.map((l) => polySub(rdp(l, tol), true)).filter((s) => s.pts.length >= 3);
}
function rdp(pts: [number, number][], tol: number): [number, number][] {
  if (pts.length < 4) return pts;
  // split the closed loop at its farthest point pair for a stable start
  const keep = new Uint8Array(pts.length);
  const rec = (i0: number, i1: number) => {
    let md = 0,
      mi = -1;
    const [ax, ay] = pts[i0],
      [bx, by] = pts[i1];
    const L = Math.hypot(bx - ax, by - ay) || 1;
    for (let i = i0 + 1; i < i1; i++) {
      const d = Math.abs((bx - ax) * (ay - pts[i][1]) - (ax - pts[i][0]) * (by - ay)) / L;
      if (d > md) {
        md = d;
        mi = i;
      }
    }
    if (md > tol && mi > 0) {
      keep[mi] = 1;
      rec(i0, mi);
      rec(mi, i1);
    }
  };
  const half = Math.floor(pts.length / 2);
  keep[0] = keep[half] = 1;
  rec(0, half);
  const ext = [...pts, pts[0]];
  const keep2 = new Uint8Array(ext.length);
  const rec2 = (i0: number, i1: number) => {
    let md = 0,
      mi = -1;
    const [ax, ay] = ext[i0],
      [bx, by] = ext[i1];
    const L = Math.hypot(bx - ax, by - ay) || 1;
    for (let i = i0 + 1; i < i1; i++) {
      const d = Math.abs((bx - ax) * (ay - ext[i][1]) - (ax - ext[i][0]) * (by - ay)) / L;
      if (d > md) {
        md = d;
        mi = i;
      }
    }
    if (md > tol && mi > 0) {
      keep2[mi] = 1;
      rec2(i0, mi);
      rec2(mi, i1);
    }
  };
  rec2(half, ext.length - 1);
  const out: [number, number][] = [];
  for (let i = 0; i < pts.length; i++) if (keep[i] || (i >= half && keep2[i])) out.push(pts[i]);
  return out;
}

/** A freehand polyline as a smooth path (Freeform Pen): simplified, then Catmull-Rom handles. */
export function smoothSub(pts: [number, number][], tol: number, closed: boolean): SubPath {
  const simple: [number, number][] = [];
  // RDP on an open polyline
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const rec = (i0: number, i1: number) => {
    let md = 0,
      mi = -1;
    const [ax, ay] = pts[i0],
      [bx, by] = pts[i1];
    const L = Math.hypot(bx - ax, by - ay) || 1;
    for (let i = i0 + 1; i < i1; i++) {
      const d = Math.abs((bx - ax) * (ay - pts[i][1]) - (ax - pts[i][0]) * (by - ay)) / L;
      if (d > md) {
        md = d;
        mi = i;
      }
    }
    if (md > tol && mi > 0) {
      keep[mi] = 1;
      rec(i0, mi);
      rec(mi, i1);
    }
  };
  if (pts.length > 2) rec(0, pts.length - 1);
  for (let i = 0; i < pts.length; i++) if (keep[i]) simple.push(pts[i]);
  const n = simple.length;
  const out: Node[] = simple.map(([x, y]) => ({ ...node(x, y), corner: false }));
  for (let i = 0; i < n; i++) {
    const p0 = simple[closed ? (i - 1 + n) % n : Math.max(0, i - 1)];
    const p2 = simple[closed ? (i + 1) % n : Math.min(n - 1, i + 1)];
    const tx = (p2[0] - p0[0]) / 6,
      ty = (p2[1] - p0[1]) / 6;
    out[i].ix = out[i].x - tx;
    out[i].iy = out[i].y - ty;
    out[i].ox = out[i].x + tx;
    out[i].oy = out[i].y + ty;
  }
  return { closed, pts: out };
}

// ------------------------------------------------------------ drawing paths on screen

/** The path's outline and, for `active` subpaths, the anchors and handles (`zoom` keeps them a fixed screen size). */
export function drawPathUI(g: CanvasRenderingContext2D, subs: SubPath[], zoom: number, sel: Set<string> | null, showHandles: boolean) {
  const lw = 1 / zoom;
  g.save();
  g.lineWidth = lw * 1.2;
  g.strokeStyle = "#2d8ceb";
  g.stroke(subsPath(subs));
  if (sel !== null) {
    const s = 3.5 / zoom;
    subs.forEach((sp, si) =>
      sp.pts.forEach((n, i) => {
        const on = sel.has(`${si}:${i}`);
        if (showHandles && on) {
          g.strokeStyle = "#2d8ceb";
          g.lineWidth = lw;
          g.beginPath();
          g.moveTo(n.ix, n.iy);
          g.lineTo(n.x, n.y);
          g.lineTo(n.ox, n.oy);
          g.stroke();
          for (const [hx, hy] of [[n.ix, n.iy], [n.ox, n.oy]]) {
            if (hx === n.x && hy === n.y) continue;
            g.beginPath();
            g.arc(hx, hy, s * 0.8, 0, Math.PI * 2);
            g.fillStyle = "#fff";
            g.fill();
            g.stroke();
          }
        }
        g.fillStyle = on ? "#2d8ceb" : "#fff";
        g.strokeStyle = "#2d8ceb";
        g.lineWidth = lw;
        g.fillRect(n.x - s, n.y - s, s * 2, s * 2);
        g.strokeRect(n.x - s, n.y - s, s * 2, s * 2);
      }),
    );
  }
  g.restore();
}

/** Text on a path: the polyline and its length table, to place characters along it. */
export function pathWalker(subs: SubPath[]): { len: number; at: (d: number) => { x: number; y: number; a: number } } | null {
  const s = subs[0];
  if (!s || s.pts.length < 2) return null;
  const pts = flattenSub(s, 40);
  const acc = [0];
  for (let i = 1; i < pts.length; i++) acc.push(acc[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  const len = acc[acc.length - 1];
  return {
    len,
    at(d: number) {
      const dd = Math.min(len, Math.max(0, d));
      let lo = 0,
        hi = acc.length - 1;
      while (hi - lo > 1) {
        const m = (lo + hi) >> 1;
        if (acc[m] <= dd) lo = m;
        else hi = m;
      }
      const k = acc[hi] > acc[lo] ? (dd - acc[lo]) / (acc[hi] - acc[lo]) : 0;
      const [x0, y0] = pts[lo],
        [x1, y1] = pts[hi];
      return { x: x0 + (x1 - x0) * k, y: y0 + (y1 - y0) * k, a: Math.atan2(y1 - y0, x1 - x0) };
    },
  };
}
