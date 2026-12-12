// Changing a timeline's frame size without changing the picture: every layer is mapped through one uniform
// scale k about the frame and an offset o that centres the old frame in the new one (DaVinci's "mismatched
// resolution" options). Used by Sequence settings and by the export's output resolution.
import type { Clip, Effect, Project, Prop, Sequence } from "./model";

/** fit: the whole old frame stays visible (bars if the aspect differs); fill: the new frame is covered (crops);
 *  none: pixels keep their size, centred (crops or adds borders). */
export type FitMode = "fit" | "fill" | "none";

export interface Mapping {
  k: number;
  ox: number;
  oy: number;
}

export function frameMapping(from: { width: number; height: number }, w: number, h: number, mode: FitMode): Mapping {
  const sx = w / from.width,
    sy = h / from.height;
  const k = mode === "fill" ? Math.max(sx, sy) : mode === "none" ? 1 : Math.min(sx, sy);
  return { k, ox: (w - from.width * k) / 2, oy: (h - from.height * k) / 2 };
}

/** v -> v * k (+ o for points), on the value and every keyframe */
function mapProp(p: Prop | undefined, f: (v: number[]) => number[]) {
  if (!p) return;
  p.v = f(p.v);
  for (const key of p.keys) key.v = f(key.v);
}
const point = (m: Mapping) => (v: number[]) => [v[0] * m.k + m.ox, v[1] * m.k + m.oy];
const times = (k: number) => (v: number[]) => v.map((x) => x * k);

/** Effect params measured in the layer's own (natural) pixels: they follow the layer's scale. */
const NATURAL_PX: Record<string, string[]> = {
  blur: ["radius"],
  frame: ["radius", "border"],
  pixelate: ["size"],
  glow: ["radius"],
  grain: ["size"],
  rgbsplit: ["amount"],
};

function mapFx(fx: Effect[] | undefined, k: number, natural: boolean) {
  for (const e of fx ?? []) {
    // shake moves the layer in frame pixels
    if (e.type === "shake") mapProp(e.params.amount, times(k));
    if (natural) for (const key of NATURAL_PX[e.type] ?? []) mapProp(e.params[key], times(k));
  }
}

/** Scales `c.props[name]`, creating it at 100% when absent. */
function scaleProp(c: Clip, name: "scale" | "scaleWidth", k: number) {
  if (!c.props[name]) {
    if (name === "scaleWidth") return;
    c.props[name] = { v: [100], anim: false, keys: [] };
  }
  mapProp(c.props[name], times(k));
}

/**
 * Maps the clips of a timeline whose frame goes from `from` to the new size so the picture stays the same.
 * Frame-sized layers (adjustment layers) follow the frame instead of being scaled.
 */
export function rescaleClips(clips: Clip[], from: Sequence, m: Mapping) {
  for (const c of clips) {
    if (c.kind === "audio") continue;
    mapProp(c.props.position, point(m));
    if (c.kind === "adjust") {
      mapProp(c.props.anchor, point(m));
      mapFx(c.fx, m.k, true);
      continue;
    }
    // a frame-sized solid keeps its old size so it covers the same area
    if (c.kind === "solid" && !c.size) c.size = [from.width, from.height];
    scaleProp(c, "scale", m.k);
    scaleProp(c, "scaleWidth", m.k);
    mapFx(c.fx, m.k, false);
  }
}

/** Nest clips showing timeline `seqId` after its frame was mapped by `m`: they keep showing the same picture. */
export function refitNests(clips: Clip[], seqId: string, m: Mapping) {
  for (const c of clips) {
    if (c.kind !== "nest" || c.seqId !== seqId) continue;
    mapProp(c.props.anchor, point(m));
    scaleProp(c, "scale", 1 / m.k);
    scaleProp(c, "scaleWidth", 1 / m.k);
    mapFx(c.fx, m.k, true);
  }
}

/** Changes the frame of `p` (its own clips; nested timelines keep their own frames). */
export function rescaleProject(p: Project, w: number, h: number, mode: FitMode): Mapping {
  const m = frameMapping(p.seq, w, h, mode);
  if (w !== p.seq.width || h !== p.seq.height) rescaleClips(p.clips, p.seq, m);
  p.seq = { ...p.seq, width: w, height: h };
  return m;
}
