// The face, seen up close: MediaPipe looks at a square cut around where the face was, taken from the camera's full
// picture (1280×720), not the 640-wide copy the hands and body get. A face far from the camera then still fills the
// landmark model's input, and its eyes and lips keep their detail. The cut follows the face slowly (a still face, a
// still cut: MediaPipe's own tracking keeps working), and the points are mapped back to the whole picture.
// No DOM here.
import type { Lm } from "./solve";

export interface Box {
  /** 0…1 of the picture */
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A square of the camera's picture, in its pixels. */
export interface Crop {
  sx: number;
  sy: number;
  size: number;
}

/** The face's bounds from its points (null: too few). */
export function faceBox(points: Lm[]): Box | null {
  if (points.length < 10) return null;
  let x0 = 1,
    y0 = 1,
    x1 = 0,
    y1 = 0;
  for (const p of points) {
    if (p.x < x0) x0 = p.x;
    if (p.x > x1) x1 = p.x;
    if (p.y < y0) y0 = p.y;
    if (p.y > y1) y1 = p.y;
  }
  if (x1 <= x0 || y1 <= y0) return null;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** How much bigger than the face the cut is (room to move and turn between frames). */
export const CROP_MARGIN = 1.9;
/** Never a cut smaller than this many camera pixels (a tiny face is better found in the whole picture). */
export const CROP_MIN = 160;

/**
 * Where to cut next, for a face at `box` in a `vw`×`vh` picture. With `prev` the cut eases toward it and stays put
 * while the face moves little inside it (a dead zone), so MediaPipe's tracking from the last frame still fits.
 * Null: no use cutting (the face fills most of the picture anyway, or it is too small to trust).
 */
export function nextCrop(prev: Crop | null, box: Box, vw: number, vh: number): Crop | null {
  const short = Math.min(vw, vh);
  const face = Math.max(box.w * vw, box.h * vh);
  const want = Math.min(short, Math.max(CROP_MIN, face * CROP_MARGIN));
  if (face < 24 || want >= short * 0.92) return null;
  const cx = (box.x + box.w / 2) * vw,
    cy = (box.y + box.h / 2) * vh;
  let size = want,
    mx = cx,
    my = cy;
  if (prev) {
    const pcx = prev.sx + prev.size / 2,
      pcy = prev.sy + prev.size / 2;
    // the size changes only past ±18% (leaning in and out), then halfway at a time
    size = Math.abs(want / prev.size - 1) > 0.18 ? prev.size + (want - prev.size) * 0.5 : prev.size;
    // the middle moves only for what is past 6% of the cut, half of it each frame
    const dz = prev.size * 0.06;
    const step = (d: number) => (Math.abs(d) <= dz ? 0 : (d - Math.sign(d) * dz) * 0.5);
    mx = pcx + step(cx - pcx);
    my = pcy + step(cy - pcy);
    // never so lazy that the face leaves the cut
    const half = size / 2,
      fh = face / 2;
    mx = Math.min(cx + half - fh, Math.max(cx - half + fh, mx));
    my = Math.min(cy + half - fh, Math.max(cy - half + fh, my));
  }
  size = Math.round(Math.min(short, size));
  const sx = Math.round(Math.min(vw - size, Math.max(0, mx - size / 2))),
    sy = Math.round(Math.min(vh - size, Math.max(0, my - size / 2)));
  return { sx, sy, size };
}

/** Points found in the cut, as places in the whole `vw`×`vh` picture (z keeps MediaPipe's scale: of the width). */
export function uncrop(points: Lm[], c: Crop, vw: number, vh: number): Lm[] {
  return points.map((p) => ({ x: (c.sx + p.x * c.size) / vw, y: (c.sy + p.y * c.size) / vh, z: (p.z * c.size) / vw, visibility: p.visibility }));
}

/** MediaPipe's face geometry sees through a camera 63° tall: its focal length, in picture heights. */
const FOCAL = 0.5 / Math.tan((63 / 2) * (Math.PI / 180));
/** Outer eye corner to outer eye corner on MediaPipe's canonical face, centimetres. */
const EYES_CM = 9;

/**
 * Where the head is (centimetres from the camera: x right, y up, z toward the viewer, so the face is at -z), from its
 * points in a `vw`×`vh` picture. The same for a cut and the whole picture, so the lean does not jump between them.
 */
export function headPos(points: Lm[], vw: number, vh: number): [number, number, number] | null {
  const a = points[33],
    b = points[263],
    n = points[1] ?? points[4];
  if (!a || !b || !n) return null;
  // 3-D eye distance in picture heights (MediaPipe's z is in widths): turning the head does not shorten it
  const ipd = Math.hypot(((b.x - a.x) * vw) / vh, b.y - a.y, ((b.z - a.z) * vw) / vh);
  if (!(ipd > 1e-4)) return null;
  const d = (EYES_CM * FOCAL) / ipd;
  const mx = (a.x + b.x) / 2,
    my = (a.y + b.y) / 2;
  return [(((mx - 0.5) * vw) / vh) * (d / FOCAL), -(my - 0.5) * (d / FOCAL), -d];
}

/** MediaPipe's matrix (column-major) with its place replaced by `pos` (its turn kept). */
export function withPos(m: number[] | null, pos: [number, number, number] | null): number[] | null {
  if (!m || !pos) return m;
  const o = m.slice();
  o[12] = pos[0];
  o[13] = pos[1];
  o[14] = pos[2];
  return o;
}
