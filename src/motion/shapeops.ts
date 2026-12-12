// A shape layer's contents turned into what is drawn: each shape's outline with its paint, after the operators
// below it in the list (as in After Effects, an operator changes every shape above it): Repeater makes transformed
// copies, the others change the outlines (Offset Paths, Pucker & Bloat, Twist, Zig Zag, Wiggle Paths, Round Corners).
import { IDENT, flatten, invert, localMatrix, mul, pathBounds, shapePath, vtxCount, type M2, type PathData, type ShapeItem } from "./model";

export interface Drawn {
  s: ShapeItem;
  v: Record<string, number[]>;
  path: PathData;
  closed: boolean;
  /** the copy's matrix (Repeater), shape pixels -> layer pixels */
  m: M2;
  /** times the shape's own opacities (Repeater's start/end opacity) */
  alpha: number;
  /** the outline was changed by an operator: draw it as is (a rectangle's roundness no longer applies) */
  changed?: boolean;
}

/** The shapes to draw, top first, for the items (top first) and their values at layer seconds `k`. */
export function buildShapes(items: ShapeItem[], vals: Record<string, number[]>[], k: number): Drawn[] {
  let acc: Drawn[] = [];
  items.forEach((s, i) => {
    if (!s.on) return;
    const v = vals[i];
    switch (s.type) {
      case "repeater":
        acc = repeat(acc, v, s.composite ?? "below");
        return;
      case "offset":
        return each(acc, (p, c, d) => offsetPath(p, c, v.amount?.[0] ?? 0, v.miter?.[0] ?? 4, d.s.join ?? "round"));
      case "pucker":
        return each(acc, (p, c) => pucker(p, c, (v.amount?.[0] ?? 0) / 100));
      case "twist":
        return each(acc, (p, c) => twist(p, c, v.angle?.[0] ?? 0, v.center ?? [0, 0]));
      case "zigzag":
        return each(acc, (p, c) => zigzag(p, c, v.size?.[0] ?? 0, Math.round(v.ridges?.[0] ?? 0), !!s.smooth));
      case "roughen":
        return each(acc, (p, c) => roughen(p, c, v.size?.[0] ?? 0, v.detail?.[0] ?? 0, (v.speed?.[0] ?? 0) * k, v.seed?.[0] ?? 0));
      case "round":
        return each(acc, (p, c) => roundCorners(p, c, v.radius?.[0] ?? 0));
      default: {
        const { path, closed } = shapePath(s, v);
        acc.push({ s, v, path, closed, m: IDENT, alpha: 1 });
      }
    }
  });
  return acc;
}

/** Changes the outlines drawn so far. */
function each(acc: Drawn[], f: (p: PathData, closed: boolean, d: Drawn) => PathData) {
  for (const d of acc) {
    // a rounded rectangle is drawn from its values: its outline is made round first
    if (!d.changed && d.s.type === "rect" && (d.v.roundness?.[0] ?? 0) > 0) d.path = roundCorners(d.path, true, d.v.roundness[0]);
    const p = f(d.path, d.closed, d);
    if (p !== d.path) {
      d.path = p;
      d.changed = true;
    }
  }
}

/** The outline of a drawn shape as points in layer pixels (for bounds and hit tests). */
export function drawnPoints(d: Drawn, per = 12): [number, number][] {
  return flatten(d.path, d.closed, per).map(([x, y]) => [d.m.a * x + d.m.c * y + d.m.e, d.m.b * x + d.m.d * y + d.m.f]);
}

/** The bounds of what is drawn, in layer pixels. */
export function drawnBounds(ds: Drawn[]): [number, number, number, number] | null {
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (const d of ds)
    for (const [x, y] of drawnPoints(d, 8)) {
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x);
      y1 = Math.max(y1, y);
    }
  return Number.isFinite(x0) ? [x0, y0, x1, y1] : null;
}

// ------------------------------------------------------------ repeater

function repeat(acc: Drawn[], v: Record<string, number[]>, composite: "above" | "below"): Drawn[] {
  const n = Math.max(0, Math.min(500, Math.round(v.copies?.[0] ?? 3)));
  const off = v.offset?.[0] ?? 0;
  const anchor = v.anchor ?? [0, 0],
    pos = v.position ?? [0, 0],
    scale = v.scale ?? [100, 100],
    rot = v.rotation?.[0] ?? 0;
  const a0 = (v.startOpacity?.[0] ?? 100) / 100,
    a1 = (v.endOpacity?.[0] ?? 100) / 100;
  const step = localMatrix(anchor, [anchor[0] + pos[0], anchor[1] + pos[1]], scale, rot);
  const back = invert(step) ?? IDENT;
  /** the transform `i` steps on (whole steps as the step matrix again and again, a fraction by its values) */
  const at = (i: number): M2 => {
    const w = Math.trunc(i),
      f = i - w;
    let m = IDENT;
    const by = w >= 0 ? step : back;
    for (let j = 0; j < Math.min(1000, Math.abs(w)); j++) m = mul(by, m);
    if (Math.abs(f) > 1e-9) {
      const fr = localMatrix(anchor, [anchor[0] + pos[0] * f, anchor[1] + pos[1] * f], [100 * Math.pow(scale[0] / 100, f), 100 * Math.pow((scale[1] ?? scale[0]) / 100, f)], rot * f);
      m = mul(fr, m);
    }
    return m;
  };
  const copies: Drawn[][] = [];
  for (let j = 0; j < n; j++) {
    const m = at(j + off);
    const alpha = n > 1 ? a0 + ((a1 - a0) * j) / (n - 1) : a0;
    copies.push(acc.map((d) => ({ ...d, m: mul(m, d.m), alpha: d.alpha * alpha })));
  }
  // top first: below puts the first copy on top
  if (composite === "above") copies.reverse();
  return copies.flat();
}

// ------------------------------------------------------------ outline operators

const P = (x: number, y: number): number[] => [x, y, 0, 0, 0, 0];
/** A path through points (corners). */
function polyPath(pts: [number, number][]): PathData {
  return pts.flatMap(([x, y]) => P(x, y));
}

/** The centre of a path's bounds. */
function centreOf(p: PathData): [number, number] {
  const b = pathBounds(p);
  return b ? [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2] : [0, 0];
}

/** Offset Paths: the outline moved out (or in, below 0) by `amount`, with mitred corners up to `miter`. */
export function offsetPath(p: PathData, closed: boolean, amount: number, miter: number, join: CanvasLineJoin): PathData {
  if (Math.abs(amount) < 1e-6 || vtxCount(p) < 2) return p;
  let pts = flatten(p, closed, 12);
  if (closed && pts.length > 2) {
    const [ax, ay] = pts[0],
      [bx, by] = pts[pts.length - 1];
    if (Math.hypot(ax - bx, ay - by) < 1e-6) pts = pts.slice(0, -1);
  }
  const n = pts.length;
  if (n < 2) return p;
  // (dy, -dx) points out of an outline that runs clockwise on screen (y down), where this sum is positive
  let area = 0;
  for (let i = 0; i < n; i++) {
    const [x0, y0] = pts[i],
      [x1, y1] = pts[(i + 1) % n];
    area += x0 * y1 - x1 * y0;
  }
  const dir = closed ? (area > 0 ? 1 : -1) : 1;
  const normal = (i: number, j: number): [number, number] => {
    const dx = pts[j][0] - pts[i][0],
      dy = pts[j][1] - pts[i][1];
    const l = Math.hypot(dx, dy) || 1;
    return [(dy / l) * dir, (-dx / l) * dir];
  };
  const out: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const prev = closed ? (i - 1 + n) % n : Math.max(0, i - 1);
    const next = closed ? (i + 1) % n : Math.min(n - 1, i + 1);
    const na = i === prev ? normal(i, next) : normal(prev, i),
      nb = i === next ? normal(prev, i) : normal(i, next);
    let mx = na[0] + nb[0],
      my = na[1] + nb[1];
    const ml = Math.hypot(mx, my);
    if (ml < 1e-6) {
      mx = na[0];
      my = na[1];
    } else {
      mx /= ml;
      my /= ml;
    }
    const cos = mx * na[0] + my * na[1];
    let k = 1 / Math.max(1e-3, cos);
    const sharp = k > miter;
    if (sharp) k = join === "miter" ? miter : 1;
    if (sharp && join === "bevel") {
      out.push([pts[i][0] + na[0] * amount, pts[i][1] + na[1] * amount], [pts[i][0] + nb[0] * amount, pts[i][1] + nb[1] * amount]);
      continue;
    }
    out.push([pts[i][0] + mx * amount * k, pts[i][1] + my * amount * k]);
  }
  return polyPath(out);
}

/** Pucker & Bloat: above 0 the corners pull in and the sides bulge out, below 0 the other way round. */
export function pucker(p: PathData, _closed: boolean, a: number): PathData {
  if (Math.abs(a) < 1e-6) return p;
  const [cx, cy] = centreOf(p);
  const q = p.slice();
  for (let i = 0; i < vtxCount(p); i++) {
    const o = i * 6;
    const dx = p[o] - cx,
      dy = p[o + 1] - cy;
    q[o] = p[o] - dx * a;
    q[o + 1] = p[o + 1] - dy * a;
    // handles point away from the centre (outward when bloating, inward when puckering)
    q[o + 2] = p[o + 2] + dx * a * 0.8;
    q[o + 3] = p[o + 3] + dy * a * 0.8;
    q[o + 4] = p[o + 4] + dx * a * 0.8;
    q[o + 5] = p[o + 5] + dy * a * 0.8;
  }
  return q;
}

/** Twist: turns the outline around `centre` (relative to its middle), more the farther out. */
export function twist(p: PathData, closed: boolean, angle: number, centre: number[]): PathData {
  if (Math.abs(angle) < 1e-6) return p;
  const pts = flatten(p, closed, 24);
  const [mx, my] = centreOf(p);
  const cx = mx + (centre[0] ?? 0),
    cy = my + (centre[1] ?? 0);
  const far = Math.max(1e-6, ...pts.map(([x, y]) => Math.hypot(x - cx, y - cy)));
  return polyPath(
    pts.map(([x, y]) => {
      const r = Math.hypot(x - cx, y - cy);
      const t = ((angle * Math.PI) / 180) * (r / far);
      const co = Math.cos(t),
        si = Math.sin(t);
      return [cx + (x - cx) * co - (y - cy) * si, cy + (x - cx) * si + (y - cy) * co];
    }),
  );
}

/** Points every `step` px along a polyline, with the direction there. */
function along(pts: [number, number][], count: number): { x: number; y: number; nx: number; ny: number }[] {
  const lens = [0];
  for (let i = 1; i < pts.length; i++) lens.push(lens[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  const total = lens[lens.length - 1];
  const out: { x: number; y: number; nx: number; ny: number }[] = [];
  if (total <= 0 || pts.length < 2) return out;
  let j = 1;
  for (let i = 0; i <= count; i++) {
    const d = (total * i) / count;
    while (j < lens.length - 1 && lens[j] < d) j++;
    const u = (d - lens[j - 1]) / Math.max(1e-9, lens[j] - lens[j - 1]);
    const dx = pts[j][0] - pts[j - 1][0],
      dy = pts[j][1] - pts[j - 1][1];
    const l = Math.hypot(dx, dy) || 1;
    out.push({ x: pts[j - 1][0] + dx * u, y: pts[j - 1][1] + dy * u, nx: dy / l, ny: -dx / l });
  }
  return out;
}

/** A smooth path through points (Catmull-Rom as beziers). */
function smoothPath(pts: [number, number][], closed: boolean): PathData {
  const n = pts.length;
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = pts[closed ? (i - 1 + n) % n : Math.max(0, i - 1)],
      b = pts[closed ? (i + 1) % n : Math.min(n - 1, i + 1)];
    const tx = (b[0] - a[0]) / 6,
      ty = (b[1] - a[1]) / 6;
    out.push(pts[i][0], pts[i][1], -tx, -ty, tx, ty);
  }
  return out;
}

/** Zig Zag: `ridges` teeth on each of the outline's segments, `size` px tall, sharp or as waves. */
export function zigzag(p: PathData, closed: boolean, size: number, ridges: number, smooth: boolean): PathData {
  if (Math.abs(size) < 1e-6 || ridges < 1) return p;
  const segs = Math.max(1, vtxCount(p) - (closed ? 0 : 1));
  const count = Math.min(4000, segs * ridges * 2);
  const pts = along(flatten(p, closed, 24), count);
  if (closed) pts.pop();
  const zz: [number, number][] = pts.map((q, i) => {
    const s = i % 2 === 0 ? 0 : i % 4 === 1 ? size : -size;
    return [q.x + q.nx * s, q.y + q.ny * s];
  });
  return smooth ? smoothPath(zz, closed) : polyPath(zz);
}

const hash = (i: number) => {
  let x = (i | 0) ^ 0x9e3779b9;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
};
/** Smooth noise in −1..1. */
function noise(x: number, seed: number) {
  const i = Math.floor(x),
    f = x - i;
  const a = hash(i * 7919 + seed * 104729) * 2 - 1,
    b = hash((i + 1) * 7919 + seed * 104729) * 2 - 1;
  const u = f * f * (3 - 2 * f);
  return a + (b - a) * u;
}

/** Wiggle Paths: the outline broken into `detail` points per 100 px, each one moving by up to `size` px over time
 * (`phase` is wiggles so far). */
export function roughen(p: PathData, closed: boolean, size: number, detail: number, phase: number, seed: number): PathData {
  if (size < 1e-6 || detail <= 0) return p;
  const flat = flatten(p, closed, 24);
  let total = 0;
  for (let i = 1; i < flat.length; i++) total += Math.hypot(flat[i][0] - flat[i - 1][0], flat[i][1] - flat[i - 1][1]);
  const count = Math.max(3, Math.min(3000, Math.round((total / 100) * detail)));
  const pts = along(flat, count);
  if (closed) pts.pop();
  const s = Math.round(seed);
  const out: [number, number][] = pts.map((q, i) => [q.x + noise(phase + i * 0.37, s * 2 + i * 13) * size, q.y + noise(phase + i * 0.37 + 17.3, s * 2 + 1 + i * 13) * size]);
  return smoothPath(out, closed);
}

/** Round Corners: each sharp corner (a vertex without handles) cut into an arc of `radius`. */
export function roundCorners(p: PathData, closed: boolean, radius: number): PathData {
  const n = vtxCount(p);
  if (radius < 1e-6 || n < 3) return p;
  const out: number[] = [];
  const K = 0.5523;
  for (let i = 0; i < n; i++) {
    const o = i * 6;
    const corner = !p[o + 2] && !p[o + 3] && !p[o + 4] && !p[o + 5];
    const end = !closed && (i === 0 || i === n - 1);
    if (!corner || end) {
      out.push(...p.slice(o, o + 6));
      continue;
    }
    const pi = ((i - 1 + n) % n) * 6,
      ni = ((i + 1) % n) * 6;
    const x = p[o],
      y = p[o + 1];
    const ax = p[pi] - x,
      ay = p[pi + 1] - y,
      bx = p[ni] - x,
      by = p[ni + 1] - y;
    const la = Math.hypot(ax, ay),
      lb = Math.hypot(bx, by);
    if (la < 1e-6 || lb < 1e-6) {
      out.push(...p.slice(o, o + 6));
      continue;
    }
    const r = Math.min(radius, la / 2, lb / 2);
    const ux = ax / la,
      uy = ay / la,
      vx = bx / lb,
      vy = by / lb;
    // in from the previous side, round the corner, out along the next side
    out.push(x + ux * r, y + uy * r, 0, 0, -ux * r * K, -uy * r * K);
    out.push(x + vx * r, y + vy * r, -vx * r * K, -vy * r * K, 0, 0);
  }
  return out;
}
