// Keyframe evaluation. Must match src-tauri/src/model.rs exactly (export = monitor).
import type { Clip, Interp, Keyframe, Prop, PropName } from "./model";
import { clipLocal, uid } from "./model";

const easedOut = (i: Interp) => i === "ease" || i === "easeOut";
const easedIn = (i: Interp) => i === "ease" || i === "easeIn";

function bezier(x1: number, y1: number, x2: number, y2: number, x: number): number {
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

export function segmentProgress(out: Interp, inn: Interp, x: number): number {
  if (out === "hold") return 0;
  const [x1, y1] = easedOut(out) ? [1 / 3, 0] : [1 / 3, 1 / 3];
  const [x2, y2] = easedIn(inn) ? [2 / 3, 1] : [2 / 3, 2 / 3];
  if (Math.abs(x1 - y1) < 1e-9 && Math.abs(x2 - y2) < 1e-9) return x;
  return bezier(x1, y1, x2, y2, x);
}

export function evalProp(p: Prop, t: number): number[] {
  if (!p.anim || p.keys.length === 0) return p.v;
  const k = p.keys;
  if (t <= k[0].t) return k[0].v;
  const last = k[k.length - 1];
  if (t >= last.t) return last.v;
  let i = 0;
  for (let j = k.length - 1; j >= 0; j--)
    if (k[j].t <= t) {
      i = j;
      break;
    }
  const a = k[i],
    b = k[i + 1];
  const p01 = segmentProgress(a.interp, b.interp, (t - a.t) / Math.max(1e-9, b.t - a.t));
  return a.v.map((x, n) => x + (b.v[n] - x) * p01);
}

export interface PropDef {
  name: PropName;
  dims: number;
  min?: number;
  max?: number;
  step: number;
  unit: string;
  decimals: number;
}

export const PROP_DEFS: Record<PropName, PropDef> = {
  position: { name: "position", dims: 2, step: 1, unit: "", decimals: 1 },
  scale: { name: "scale", dims: 1, min: 0, max: 10000, step: 0.5, unit: "%", decimals: 1 },
  scaleWidth: { name: "scaleWidth", dims: 1, min: 0, max: 10000, step: 0.5, unit: "%", decimals: 1 },
  rotation: { name: "rotation", dims: 1, step: 0.5, unit: "°", decimals: 1 },
  anchor: { name: "anchor", dims: 2, step: 1, unit: "", decimals: 1 },
  opacity: { name: "opacity", dims: 1, min: 0, max: 100, step: 0.5, unit: "%", decimals: 1 },
  volume: { name: "volume", dims: 1, min: -60, max: 15, step: 0.1, unit: " dB", decimals: 1 },
};

/** Value of a property at timeline time `t`. `fallback` is used when the clip has no such prop. */
export function propAt(c: Clip, name: PropName, t: number, fallback: number[]): number[] {
  const p = c.props[name];
  if (!p) return fallback;
  return evalProp(p, clipLocal(c, t));
}

export function ensureProp(c: Clip, name: PropName, def: number[]): Prop {
  let p = c.props[name];
  if (!p) {
    p = { v: def.slice(), anim: false, keys: [] };
    c.props[name] = p;
  }
  return p;
}

/** Half a frame: two keys closer than this are the same key. */
export function keyAt(p: Prop, local: number, fps: number): Keyframe | undefined {
  const eps = 0.5 / fps;
  return p.keys.find((k) => Math.abs(k.t - local) < eps);
}

export function sortKeys(p: Prop) {
  p.keys.sort((a, b) => a.t - b.t);
}

/**
 * Sets a property value the way Premiere does: with the stopwatch on, writes (or adds) a keyframe at the playhead;
 * otherwise sets the static value.
 */
export function setPropValue(c: Clip, name: PropName, value: number[], t: number, fps: number, def: number[]) {
  const p = ensureProp(c, name, def);
  if (p.anim) {
    const local = clipLocal(c, t);
    const k = keyAt(p, local, fps);
    if (k) k.v = value.slice();
    else {
      // new keys inherit the interpolation of the previous key so an eased animation stays eased
      const prev = [...p.keys].reverse().find((x) => x.t < local);
      p.keys.push({ id: uid("k"), t: Math.round(local * fps) / fps, v: value.slice(), interp: prev?.interp ?? "linear" });
      sortKeys(p);
    }
  } else {
    p.v = value.slice();
  }
}

export function toggleAnim(c: Clip, name: PropName, t: number, fps: number, def: number[]) {
  const p = ensureProp(c, name, def);
  if (p.anim) {
    // turning the stopwatch off keeps the current value, like Premiere
    p.v = evalProp(p, clipLocal(c, t)).slice();
    p.anim = false;
    p.keys = [];
  } else {
    p.anim = true;
    p.keys = [{ id: uid("k"), t: Math.round(clipLocal(c, t) * fps) / fps, v: p.v.slice(), interp: "linear" }];
  }
}

export function addOrRemoveKey(c: Clip, name: PropName, t: number, fps: number, def: number[]) {
  const p = ensureProp(c, name, def);
  const local = clipLocal(c, t);
  if (!p.anim) {
    toggleAnim(c, name, t, fps, def);
    return;
  }
  const k = keyAt(p, local, fps);
  if (k) {
    p.keys = p.keys.filter((x) => x !== k);
    if (p.keys.length === 0) {
      p.anim = false;
      p.v = k.v.slice();
    }
  } else {
    const v = evalProp(p, local).slice();
    p.keys.push({ id: uid("k"), t: Math.round(local * fps) / fps, v, interp: "linear" });
    sortKeys(p);
  }
}

export function allKeys(c: Clip): { prop: PropName; key: Keyframe }[] {
  const out: { prop: PropName; key: Keyframe }[] = [];
  for (const [name, p] of Object.entries(c.props) as [PropName, Prop][]) {
    if (p && p.anim) for (const key of p.keys) out.push({ prop: name, key });
  }
  return out;
}

// ------------------------------------------------------------ the same operations on any Prop
// (effect parameters live in clip.fx[i].params, not in clip.props)

export function setOn(p: Prop, c: Clip, value: number[], t: number, fps: number) {
  if (p.anim) {
    const local = clipLocal(c, t);
    const k = keyAt(p, local, fps);
    if (k) k.v = value.slice();
    else {
      const prev = [...p.keys].reverse().find((x) => x.t < local);
      p.keys.push({ id: uid("k"), t: Math.round(local * fps) / fps, v: value.slice(), interp: prev?.interp ?? "linear" });
      sortKeys(p);
    }
  } else p.v = value.slice();
}

export function toggleOn(p: Prop, c: Clip, t: number, fps: number) {
  if (p.anim) {
    p.v = evalProp(p, clipLocal(c, t)).slice();
    p.anim = false;
    p.keys = [];
  } else {
    p.anim = true;
    p.keys = [{ id: uid("k"), t: Math.round(clipLocal(c, t) * fps) / fps, v: p.v.slice(), interp: "linear" }];
  }
}

export function addOrRemoveOn(p: Prop, c: Clip, t: number, fps: number) {
  if (!p.anim) return toggleOn(p, c, t, fps);
  const local = clipLocal(c, t);
  const k = keyAt(p, local, fps);
  if (k) {
    p.keys = p.keys.filter((x) => x !== k);
    if (!p.keys.length) {
      p.anim = false;
      p.v = k.v.slice();
    }
  } else {
    p.keys.push({ id: uid("k"), t: Math.round(local * fps) / fps, v: evalProp(p, local).slice(), interp: "linear" });
    sortKeys(p);
  }
}
