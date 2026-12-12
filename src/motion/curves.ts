// How the Graphics tab moves between keys. Time: each side of a key has its own speed curve, as in After Effects'
// graph editor: an influence (how far into the segment the handle reaches, 0..1) and a slope (the speed there, 1 being
// the steady speed of a straight line). Keys without their own curve use their interpolation (Easy Ease is influence
// 1/3, slope 0), which is the video editor's curve exactly. Space: a position moves along a bezier motion path whose
// handles are worked out from the neighbouring keys (smooth) unless set by hand; the speed curve then says how far
// along that path the layer is.
import type { Interp, Keyframe, Prop } from "../model";

export type Ease = [number, number];

const eased = (i: Interp, side: "in" | "out") => i === "ease" || (side === "out" ? i === "easeOut" : i === "easeIn");

/** The speed curve on one side of a key. */
export function easeOf(k: Keyframe, side: "in" | "out"): Ease {
  const own = side === "out" ? k.eo : k.ei;
  if (own) return own;
  return eased(k.interp, side) ? [1 / 3, 0] : [1 / 3, 1];
}

const MIN_INF = 0.001;

/** Bezier control points of the segment from `a` to `b` in the unit square (time, progress). */
export function segmentHandles(a: Keyframe, b: Keyframe): [number, number, number, number] {
  const [io, so] = easeOf(a, "out");
  const [ii, si] = easeOf(b, "in");
  const x1 = Math.min(1, Math.max(MIN_INF, io)),
    x2 = 1 - Math.min(1, Math.max(MIN_INF, ii));
  return [x1, x1 * so, x2, 1 - (1 - x2) * si];
}

/** Progress 0..1 (it may overshoot) at `x` 0..1 of the way from key `a` to key `b`. */
export function progressAt(a: Keyframe, b: Keyframe, x: number): number {
  if (a.interp === "hold") return 0;
  const [x1, y1, x2, y2] = segmentHandles(a, b);
  if (Math.abs(x1 - y1) < 1e-9 && Math.abs(x2 - y2) < 1e-9) return x;
  const bx = (u: number) => 3 * (1 - u) * (1 - u) * u * x1 + 3 * (1 - u) * u * u * x2 + u * u * u;
  const by = (u: number) => 3 * (1 - u) * (1 - u) * u * y1 + 3 * (1 - u) * u * u * y2 + u * u * u;
  let lo = 0,
    hi = 1;
  for (let i = 0; i < 40; i++) {
    const mid = 0.5 * (lo + hi);
    if (bx(mid) < x) lo = mid;
    else hi = mid;
  }
  return by(0.5 * (lo + hi));
}

// ------------------------------------------------------------ motion paths

const sub = (a: number[], b: number[]) => a.map((x, i) => x - (b[i] ?? 0));
const len = (a: number[]) => Math.hypot(...a);

/** The motion path's handles at key `i` (relative to its value): its own, or smooth ones from the neighbours. */
export function tangents(keys: Keyframe[], i: number): { si: number[]; so: number[] } {
  const k = keys[i];
  const dims = k.v.length;
  const zero = new Array(dims).fill(0);
  let si = k.si,
    so = k.so;
  if (!si || !so) {
    const prev = keys[i - 1],
      next = keys[i + 1];
    let ai = zero,
      ao = zero;
    if (prev && next) {
      // the direction from the previous key to the next one, a third of each segment long
      const d = sub(next.v, prev.v);
      const l = len(d) || 1;
      const lin = len(sub(k.v, prev.v)) / 3,
        lout = len(sub(next.v, k.v)) / 3;
      ao = d.map((x) => (x / l) * lout);
      ai = d.map((x) => (-x / l) * lin);
    }
    si ??= ai;
    so ??= ao;
  }
  return { si, so };
}

/** Is the motion path between keys `i` and `i+1` straight? */
function straight(keys: Keyframe[], i: number): boolean {
  const a = tangents(keys, i).so,
    b = tangents(keys, i + 1).si;
  if (len(a) < 1e-9 && len(b) < 1e-9) return true;
  // handles along the line itself also make a straight path, but its speed would not be even: treat as a curve
  return false;
}

/** A point on the cubic from key `i` to key `i+1` at curve parameter `u`. */
export function pathPoint(keys: Keyframe[], i: number, u: number): number[] {
  const a = keys[i],
    b = keys[i + 1];
  const p1 = a.v.map((x, n) => x + (tangents(keys, i).so[n] ?? 0));
  const p2 = b.v.map((x, n) => x + (tangents(keys, i + 1).si[n] ?? 0));
  const w = 1 - u;
  return a.v.map((x, n) => w * w * w * x + 3 * w * w * u * p1[n] + 3 * w * u * u * p2[n] + u * u * u * b.v[n]);
}

const SAMPLES = 48;
/** The point `f` (0..1, it may overshoot) of the way along the path from key `i` to key `i+1`, by length. */
function alongPath(keys: Keyframe[], i: number, f: number): number[] {
  const pts: number[][] = [];
  const acc: number[] = [0];
  for (let s = 0; s <= SAMPLES; s++) {
    pts.push(pathPoint(keys, i, s / SAMPLES));
    if (s) acc.push(acc[s - 1] + len(sub(pts[s], pts[s - 1])));
  }
  const total = acc[SAMPLES];
  if (total < 1e-9) return keys[i].v.slice();
  if (f <= 0 || f >= 1) {
    // overshoot runs on along the end handle's direction
    const [p, q] = f <= 0 ? [pts[0], pts[1]] : [pts[SAMPLES], pts[SAMPLES - 1]];
    const d = sub(p, q);
    const l = len(d) || 1;
    const extra = (f <= 0 ? -f : f - 1) * total;
    return p.map((x, n) => x + (d[n] / l) * extra);
  }
  const want = f * total;
  let s = 1;
  while (s < SAMPLES && acc[s] < want) s++;
  const r = (want - acc[s - 1]) / Math.max(1e-9, acc[s] - acc[s - 1]);
  return pts[s - 1].map((x, n) => x + (pts[s][n] - x) * r);
}

// ------------------------------------------------------------ values

/** The keyed value of `p` at layer seconds `local` (no expression); `spatial`: a position that follows its path. */
export function keyedValue(p: Prop, local: number, spatial = false): number[] {
  if (!p.anim || p.keys.length === 0) return p.v;
  const k = p.keys;
  if (local <= k[0].t) return k[0].v;
  const last = k[k.length - 1];
  if (local >= last.t) return last.v;
  let i = 0;
  for (let j = k.length - 1; j >= 0; j--)
    if (k[j].t <= local) {
      i = j;
      break;
    }
  const a = k[i],
    b = k[i + 1];
  const f = progressAt(a, b, (local - a.t) / Math.max(1e-9, b.t - a.t));
  if (spatial && a.v.length >= 2 && !straight(k, i)) return alongPath(k, i, f);
  return a.v.map((x, n) => x + ((b.v[n] ?? x) - x) * f);
}

/** Speed (value units a second, the length of the change for several dimensions) at `local`, from nearby values. */
export function speedAt(p: Prop, local: number, spatial = false, dt = 1 / 240): number {
  const a = keyedValue(p, local - dt / 2, spatial),
    b = keyedValue(p, local + dt / 2, spatial);
  return len(sub(b, a)) / dt;
}

/** Sets the speed curve of one side of a key (both sides of a key share an influence change only when asked). */
export function setEase(k: Keyframe, side: "in" | "out", e: Ease) {
  const v: Ease = [Math.min(1, Math.max(0.01, e[0])), e[1]];
  if (side === "out") k.eo = v;
  else k.ei = v;
}

/** Back to the plain interpolation curve (what the right-click interpolations do). */
export function clearEase(k: Keyframe) {
  delete k.eo;
  delete k.ei;
}
