// Layer transform: screen = position + R(rotation) * S(scale) * (p - anchor). Same as composite.rs.
import { propAt } from "./keyframes";
import type { Clip, Project } from "./model";
import { naturalSize } from "./media";
import { S } from "./store";
import { textNatural } from "./text";

export interface LayerXf {
  px: number;
  py: number;
  sx: number;
  sy: number;
  rot: number; // degrees
  ax: number;
  ay: number;
  opacity: number; // 0..1
  w: number; // natural size
  h: number;
}

/** Natural size of a layer in `p` (the project it is drawn in: a nested timeline has its own frame). */
export function natural(c: Clip, p: Project = S.project): [number, number] {
  if (c.kind === "text") return textNatural(c);
  if (c.kind === "solid") return c.size ?? [p.seq.width, p.seq.height];
  if (c.kind === "adjust") return [p.seq.width, p.seq.height];
  // a nest is the size of its own timeline
  if (c.kind === "nest") {
    const s = p.sequences?.find((x) => x.id === c.seqId)?.seq ?? p.seq;
    return [s.width, s.height];
  }
  return naturalSize(c);
}

export function layerXf(c: Clip, t: number, p: Project = S.project): LayerXf {
  const [w, h] = natural(c, p);
  const seq = p.seq;
  const pos = propAt(c, "position", t, [seq.width / 2, seq.height / 2]);
  const scale = propAt(c, "scale", t, [100])[0];
  const sw = c.uniformScale === false && c.props.scaleWidth ? propAt(c, "scaleWidth", t, [scale])[0] : scale;
  const rot = propAt(c, "rotation", t, [0])[0];
  const anchor = propAt(c, "anchor", t, [w / 2, h / 2]);
  const op = propAt(c, "opacity", t, [100])[0];
  return { px: pos[0], py: pos[1], sx: sw / 100, sy: scale / 100, rot, ax: anchor[0], ay: anchor[1], opacity: Math.min(1, Math.max(0, op / 100)), w, h };
}

/** Layer-space point (natural pixels) to sequence space. */
export function toSeq(x: LayerXf, lx: number, ly: number): [number, number] {
  const r = (x.rot * Math.PI) / 180;
  const c = Math.cos(r),
    s = Math.sin(r);
  const dx = (lx - x.ax) * x.sx;
  const dy = (ly - x.ay) * x.sy;
  return [x.px + c * dx - s * dy, x.py + s * dx + c * dy];
}

/** Sequence-space point to layer space. */
export function toLayer(x: LayerXf, qx: number, qy: number): [number, number] {
  const r = (-x.rot * Math.PI) / 180;
  const c = Math.cos(r),
    s = Math.sin(r);
  const dx = qx - x.px,
    dy = qy - x.py;
  const rx = c * dx - s * dy;
  const ry = s * dx + c * dy;
  return [rx / (x.sx || 1e-9) + x.ax, ry / (x.sy || 1e-9) + x.ay];
}

export function hitLayer(x: LayerXf, qx: number, qy: number): boolean {
  const [lx, ly] = toLayer(x, qx, qy);
  return lx >= 0 && ly >= 0 && lx <= x.w && ly <= x.h;
}
