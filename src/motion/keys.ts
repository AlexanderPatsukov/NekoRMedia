// Keyframes of the Graphics tab. Keys are kept in layer seconds (composition time minus the layer's start), so a
// layer moved in time takes its animation along. A property is named by a path string, so the timeline, the panel
// and the viewer can point at the same one: "xf:position", "fx:<effect id>:<param>", "mask:<mask id>:<path|feather|
// opacity|expansion>", "shape:<shape id>:<param>", "ta:<text animator id>:<param>", "tp:first" (text on a path),
// "remap", "x3:<key>" (a camera's, a light's or a 3D layer's material values), "trk:<tracker id>:<point id>" (a track
// point's centre).
import type { Interp, Keyframe, Prop } from "../model";
import { uid } from "../model";
import { clearEase, keyedValue } from "./curves";
import { isSpatial, layerLocal, prop, type Comp, type Layer, type XfName } from "./model";

/** The property a path names, or undefined (an `xf:` property the layer never set). */
export function propOf(l: Layer, path: string): Prop | undefined {
  const [kind, id, key] = path.split(":");
  switch (kind) {
    case "xf":
      return l.props[id as XfName];
    case "fx":
      return l.fx.find((e) => e.id === id)?.params[key];
    case "mask": {
      const m = l.masks?.find((x) => x.id === id);
      return m ? (m as unknown as Record<string, Prop>)[key] : undefined;
    }
    case "shape":
      return l.shapes?.find((s) => s.id === id)?.params[key];
    case "remap":
      return l.remap;
    case "ta":
      return l.textAnims?.find((a) => a.id === id)?.props[key];
    case "tp":
      return l.textPath?.first;
    case "x3":
      return l.x3?.[id];
    case "trk":
      return l.trackers?.find((x) => x.id === id)?.points.find((p) => p.id === key)?.center;
  }
  return undefined;
}

/** The property a path names, made with `def` when a transform property was never set. */
export function ensure(l: Layer, path: string, def: number[]): Prop | undefined {
  const [kind, id] = path.split(":");
  if (kind === "xf") return (l.props[id as XfName] ??= prop(def));
  if (kind === "x3") return ((l.x3 ??= {})[id] ??= prop(def));
  return propOf(l, path);
}

/** Every animated property of a layer, in the order the timeline lists them. */
export function animated(l: Layer): { path: string; p: Prop }[] {
  const out: { path: string; p: Prop }[] = [];
  const add = (path: string, p: Prop | undefined) => p?.anim && p.keys.length && out.push({ path, p });
  for (const s of l.shapes ?? []) for (const [k, p] of Object.entries(s.params)) add(`shape:${s.id}:${k}`, p);
  for (const m of l.masks ?? []) for (const k of ["path", "feather", "opacity", "expansion"]) add(`mask:${m.id}:${k}`, (m as unknown as Record<string, Prop>)[k]);
  for (const e of l.fx) for (const [k, p] of Object.entries(e.params)) add(`fx:${e.id}:${k}`, p);
  for (const a of l.textAnims ?? []) for (const [k, p] of Object.entries(a.props)) add(`ta:${a.id}:${k}`, p);
  add("tp:first", l.textPath?.first);
  for (const [k, p] of Object.entries(l.props)) add(`xf:${k}`, p);
  for (const [k, p] of Object.entries(l.x3 ?? {})) add(`x3:${k}`, p);
  add("remap", l.remap);
  return out;
}

const eps = (fps: number) => 0.5 / fps;
const snapT = (t: number, fps: number) => Math.round(t * fps) / fps;
export const keyAt = (p: Prop, local: number, fps: number) => p.keys.find((k) => Math.abs(k.t - local) < eps(fps));
const sortKeys = (p: Prop) => p.keys.sort((a, b) => a.t - b.t);

/** The keyed value at layer seconds `local` (a position along its motion path). */
const keyed = (p: Prop, local: number, path: string) => keyedValue(p, local, isSpatial(path));

/** Sets a key at layer seconds `local` (the stopwatch goes on): the key there when there is one, a new one if not. */
export function putKey(p: Prop, local: number, v: number[], fps: number, interp: Interp = "linear") {
  if (!p.anim) {
    p.anim = true;
    p.keys = [];
  }
  const k = keyAt(p, local, fps);
  if (k) k.v = v.slice();
  else {
    p.keys.push({ id: uid("k"), t: snapT(local, fps), v: v.slice(), interp });
    sortKeys(p);
  }
  p.v = v.slice();
  return keyAt(p, local, fps)!;
}

/** Sets a value: with the stopwatch on, at a key at the current time (a new one when there is none). */
export function setValue(c: Comp, l: Layer, p: Prop, v: number[], t: number) {
  if (!p.anim) {
    p.v = v.slice();
    return;
  }
  const local = layerLocal(l, t);
  const k = keyAt(p, local, c.fps);
  if (k) k.v = v.slice();
  else {
    const prev = [...p.keys].reverse().find((x) => x.t < local);
    p.keys.push({ id: uid("k"), t: snapT(local, c.fps), v: v.slice(), interp: prev?.interp ?? "linear" });
    sortKeys(p);
  }
}

/** The stopwatch: on, the first key at the current time; off, the current value stays and the keys go. */
export function toggleAnim(c: Comp, l: Layer, p: Prop, t: number, path = "") {
  const local = layerLocal(l, t);
  if (p.anim) {
    p.v = keyed(p, local, path).slice();
    p.anim = false;
    p.keys = [];
  } else {
    p.anim = true;
    p.keys = [{ id: uid("k"), t: snapT(local, c.fps), v: p.v.slice(), interp: "linear" }];
  }
}

/** The diamond beside a property: adds a key at the current time, or takes away the one there. */
export function addOrRemoveKey(c: Comp, l: Layer, p: Prop, t: number, path = "") {
  if (!p.anim) return toggleAnim(c, l, p, t, path);
  const local = layerLocal(l, t);
  const k = keyAt(p, local, c.fps);
  if (k) {
    p.keys = p.keys.filter((x) => x !== k);
    if (!p.keys.length) {
      p.anim = false;
      p.v = k.v.slice();
    }
  } else {
    p.keys.push({ id: uid("k"), t: snapT(local, c.fps), v: keyed(p, local, path).slice(), interp: "linear" });
    sortKeys(p);
  }
}

export function removeKeys(p: Prop, ids: Set<string>) {
  const gone = p.keys.filter((k) => ids.has(k.id));
  if (!gone.length) return;
  p.keys = p.keys.filter((k) => !ids.has(k.id));
  if (!p.keys.length) {
    p.anim = false;
    p.v = gone[0].v.slice();
  }
}

/** Moves keys by `dt` seconds (snapped to frames); keys landing on another one replace it. */
export function moveKeys(p: Prop, ids: Set<string>, dt: number, fps: number) {
  const moved = p.keys.filter((k) => ids.has(k.id));
  for (const k of moved) k.t = snapT(k.t + dt, fps);
  p.keys = p.keys.filter((k) => ids.has(k.id) || !moved.some((m) => Math.abs(m.t - k.t) < eps(fps)));
  sortKeys(p);
}

/** The right-click interpolations: they also drop the keys' own speed curves from the graph editor. */
export function setInterp(p: Prop, ids: Set<string>, interp: Interp) {
  for (const k of p.keys)
    if (ids.has(k.id)) {
      k.interp = interp;
      clearEase(k);
    }
}

/** The next or previous key time of the layer's animated properties (composition seconds), from `t`. */
export function nextKeyTime(l: Layer, t: number, dir: 1 | -1, only?: string): number | null {
  let best: number | null = null;
  for (const { path, p } of animated(l)) {
    if (only && path !== only) continue;
    for (const k of p.keys) {
      const at = l.start + k.t;
      if (dir > 0 ? at > t + 1e-6 && (best === null || at < best) : at < t - 1e-6 && (best === null || at > best)) best = at;
    }
  }
  return best;
}

/** Keys copied with Ctrl+C: their property path and times relative to the earliest copied key. */
export interface KeyClip {
  path: string;
  keys: Keyframe[];
}

/** Puts copied keys into `p` from layer seconds `at` on (the first one lands there); returns the new keys' ids. */
export function pasteKeys(c: Comp, p: Prop, keys: Keyframe[], at: number): string[] {
  if (!p.anim) {
    p.anim = true;
    p.keys = [];
  }
  const ids: string[] = [];
  for (const k of keys) {
    const t = snapT(at + k.t, c.fps);
    p.keys = p.keys.filter((x) => Math.abs(x.t - t) >= eps(c.fps));
    const nk: Keyframe = { ...structuredClone(k), id: uid("k"), t };
    p.keys.push(nk);
    ids.push(nk.id);
  }
  sortKeys(p);
  return ids;
}
