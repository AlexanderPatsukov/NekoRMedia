// Keyframe animation for the 3D tab: one track per animated property of an object (location, rotation, scale,
// material and light values). A key holds the property's whole value (three numbers for a location) and how the
// curve leaves it: smooth (auto-clamped Bézier, like a 3D package's default), linear or constant.

export type Ease = "bezier" | "linear" | "const";

export interface Key {
  f: number;
  v: number[];
  e: Ease;
}

export interface Track {
  obj: string;
  prop: string;
  keys: Key[];
}

/** Adds or replaces the key at frame `f` (keys stay sorted). */
export function setKey(tr: Track, f: number, v: number[], e?: Ease) {
  const i = tr.keys.findIndex((k) => Math.abs(k.f - f) < 1e-6);
  if (i >= 0) {
    tr.keys[i] = { f, v: v.slice(), e: e ?? tr.keys[i].e };
    return;
  }
  tr.keys.push({ f, v: v.slice(), e: e ?? "bezier" });
  tr.keys.sort((a, b) => a.f - b.f);
}

export function removeKey(tr: Track, f: number): boolean {
  const n = tr.keys.length;
  tr.keys = tr.keys.filter((k) => Math.abs(k.f - f) >= 1e-6);
  return tr.keys.length !== n;
}

/** Slope at key i for component c (auto-clamped: flat at peaks and at the ends, so the curve never overshoots). */
function slope(keys: Key[], i: number, c: number): number {
  if (i <= 0 || i >= keys.length - 1) return 0;
  const p = keys[i - 1].v[c],
    v = keys[i].v[c],
    n = keys[i + 1].v[c];
  if ((v - p) * (n - v) <= 0) return 0;
  const s = (n - p) / (keys[i + 1].f - keys[i - 1].f);
  // clamp so the curve stays between its neighbours
  const lim = 3 * Math.min(Math.abs(v - p) / (keys[i].f - keys[i - 1].f), Math.abs(n - v) / (keys[i + 1].f - keys[i].f));
  return Math.sign(s) * Math.min(Math.abs(s), lim);
}

/** The track's value at frame `f` (held before the first key and after the last). */
export function evalTrack(tr: Track, f: number): number[] | null {
  const k = tr.keys;
  if (!k.length) return null;
  if (f <= k[0].f) return k[0].v.slice();
  if (f >= k[k.length - 1].f) return k[k.length - 1].v.slice();
  let i = 0;
  while (i < k.length - 2 && f >= k[i + 1].f) i++;
  const a = k[i],
    b = k[i + 1];
  if (a.e === "const") return a.v.slice();
  const d = b.f - a.f;
  const t = (f - a.f) / d;
  if (a.e === "linear") return a.v.map((x, c) => x + (b.v[c] - x) * t);
  const t2 = t * t,
    t3 = t2 * t;
  const h00 = 2 * t3 - 3 * t2 + 1,
    h10 = t3 - 2 * t2 + t,
    h01 = -2 * t3 + 3 * t2,
    h11 = t3 - t2;
  return a.v.map((x, c) => h00 * x + h10 * d * slope(k, i, c) + h01 * b.v[c] + h11 * d * slope(k, i + 1, c));
}

export const trackOf = (tracks: Track[], obj: string, prop: string) => tracks.find((t) => t.obj === obj && t.prop === prop);

/** All key frames of an object's tracks (or of every track), each once, sorted. */
export function keyFrames(tracks: Track[], obj?: string): number[] {
  const s = new Set<number>();
  for (const t of tracks) if (!obj || t.obj === obj) for (const k of t.keys) s.add(k.f);
  return [...s].sort((a, b) => a - b);
}

/** Moves keys of the given objects at frame `from` to frame `to` (a key already at `to` is replaced). */
export function moveKeys(tracks: Track[], objs: Set<string> | null, from: number, to: number) {
  for (const t of tracks) {
    if (objs && !objs.has(t.obj)) continue;
    const k = t.keys.find((x) => Math.abs(x.f - from) < 1e-6);
    if (!k) continue;
    t.keys = t.keys.filter((x) => x === k || Math.abs(x.f - to) >= 1e-6);
    k.f = to;
    t.keys.sort((a, b) => a.f - b.f);
  }
}
