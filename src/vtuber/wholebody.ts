// The body from a whole-body keypoint model (RTMW, ViTPose: COCO-WholeBody's 133 points, run with onnxruntime-web)
// as MediaPipe's 33-point body, so the solver takes it as it is. These models see the picture only (2D): the depth
// MediaPipe guesses is made here from each bone's length (a bone that looks short points at the camera). No DOM:
// the body worker and the tests use it.
import type { Lm, PoseRaw } from "./solve";

export type WholeKind = "simcc" | "heatmap";

/** The models one can choose, as the panel lists them (the size is the file's, exactly). */
export interface WholeModel {
  key: "rtmw-m" | "rtmw-x" | "vitpose-s";
  /** its name, as people know it */
  name: string;
  file: string;
  url: string;
  size: number;
  /** where it comes from, for the download dialog */
  host: string;
  kind: WholeKind;
  /** the model's picture, pixels */
  w: number;
  h: number;
  /** the model's scores from unsure to sure: each model has its own scale (RTMW-x's run to about 5) */
  sure: [number, number];
}

export const WHOLE_MODELS: readonly WholeModel[] = [
  {
    key: "rtmw-m",
    name: "RTMW-m",
    file: "rtmw-m_cocktail14_256x192.onnx",
    url: "https://huggingface.co/pocketpose/onnx-models/resolve/main/rtmw/coco133_td-cc_rtmw-m_cocktail14_256x192.onnx",
    size: 62376212,
    host: "huggingface.co/pocketpose/onnx-models",
    kind: "simcc",
    w: 192,
    h: 256,
    sure: [0.1, 0.6],
  },
  {
    key: "rtmw-x",
    name: "RTMW-x",
    file: "rtmw-dw-x-l_simcc-cocktail14_270e-384x288_20231122.onnx",
    url: "https://huggingface.co/SceneWorks/dwpose-onnx/resolve/main/rtmw-dw-x-l_simcc-cocktail14_270e-384x288_20231122.onnx",
    size: 229320930,
    host: "huggingface.co/SceneWorks/dwpose-onnx",
    kind: "simcc",
    w: 288,
    h: 384,
    sure: [0.8, 2.8],
  },
  {
    key: "vitpose-s",
    name: "ViTPose-S",
    file: "vitpose-s-wholebody.onnx",
    url: "https://huggingface.co/JunkyByte/easy_ViTPose/resolve/main/onnx/wholebody/vitpose-s-wholebody.onnx",
    size: 97427067,
    host: "huggingface.co/JunkyByte/easy_ViTPose",
    kind: "heatmap",
    w: 192,
    h: 256,
    sure: [0.15, 0.65],
  },
];

export const wholeModel = (key: string) => WHOLE_MODELS.find((m) => m.key === key) ?? null;

/** COCO-WholeBody's 133 points */
export const WB_N = 133;
/** the hands' 21 points start here (the person's left, then right); in MediaPipe's order */
export const WB_LHAND = 91;
export const WB_RHAND = 112;

/** ImageNet's mean and spread (RGB, 0…255): both models were trained with them */
const MEAN = [123.675, 116.28, 103.53];
const STD = [58.395, 57.12, 57.375];

/** RGBA pixels (the model's size) as the model's input: RGB planes, normalised. */
export function toInput(rgba: Uint8ClampedArray, w: number, h: number): Float32Array {
  const n = w * h;
  const out = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    out[i] = (rgba[i * 4] - MEAN[0]) / STD[0];
    out[n + i] = (rgba[i * 4 + 1] - MEAN[1]) / STD[1];
    out[2 * n + i] = (rgba[i * 4 + 2] - MEAN[2]) / STD[2];
  }
  return out;
}

/**
 * SimCC's answer (RTMW): for each point a row over x and one over y, `split` bins a pixel. Out: x, y (the model's
 * pixels) and a score per point, `k` × 3. The score is the less sure of the two rows (as RTMPose does).
 */
export function decodeSimcc(sx: Float32Array, sy: Float32Array, k: number, split = 2): Float32Array {
  const nx = sx.length / k,
    ny = sy.length / k;
  const out = new Float32Array(k * 3);
  for (let j = 0; j < k; j++) {
    let bx = 0,
      vx = -Infinity,
      by = 0,
      vy = -Infinity;
    for (let i = 0, o = j * nx; i < nx; i++)
      if (sx[o + i] > vx) {
        vx = sx[o + i];
        bx = i;
      }
    for (let i = 0, o = j * ny; i < ny; i++)
      if (sy[o + i] > vy) {
        vy = sy[o + i];
        by = i;
      }
    out[j * 3] = bx / split;
    out[j * 3 + 1] = by / split;
    out[j * 3 + 2] = Math.max(0, Math.min(vx, vy));
  }
  return out;
}

/**
 * Heatmaps' answer (ViTPose): `k` maps of `hw` × `hh`, the model's picture `scale` times as big. The peak, moved a
 * quarter of a cell toward its higher neighbour (as ViTPose does); the score is the peak's height.
 */
export function decodeHeatmap(hm: Float32Array, k: number, hw: number, hh: number, scale = 4): Float32Array {
  const out = new Float32Array(k * 3);
  const n = hw * hh;
  for (let j = 0; j < k; j++) {
    const o = j * n;
    let b = 0,
      v = -Infinity;
    for (let i = 0; i < n; i++)
      if (hm[o + i] > v) {
        v = hm[o + i];
        b = i;
      }
    const x = b % hw,
      y = (b - x) / hw;
    let fx = x,
      fy = y;
    if (x > 0 && x < hw - 1) fx += Math.sign(hm[o + b + 1] - hm[o + b - 1]) * 0.25;
    if (y > 0 && y < hh - 1) fy += Math.sign(hm[o + b + hw] - hm[o + b - hw]) * 0.25;
    out[j * 3] = (fx + 0.5) * scale - 0.5;
    out[j * 3 + 1] = (fy + 0.5) * scale - 0.5;
    out[j * 3 + 2] = Math.max(0, v);
  }
  return out;
}

/** A square-ish cut of the camera picture (pixels): where the model looks; may reach past the picture's edges. */
export interface Cut {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A model's points (its own pixels, its scores) as points of the camera picture (0…1), each with how sure (0…1,
 * as MediaPipe's visibility: from the model's unsure score to its sure one). */
export function fromCut(pts: Float32Array, cut: Cut, m: Pick<WholeModel, "w" | "h" | "sure">, vw: number, vh: number): Float32Array {
  const out = new Float32Array(pts.length);
  const [lo, hi] = m.sure;
  for (let j = 0; j < pts.length / 3; j++) {
    out[j * 3] = (cut.x + ((pts[j * 3] + 0.5) / m.w) * cut.w) / vw;
    out[j * 3 + 1] = (cut.y + ((pts[j * 3 + 1] + 0.5) / m.h) * cut.h) / vh;
    out[j * 3 + 2] = Math.max(0, Math.min(1, (pts[j * 3 + 2] - lo) / (hi - lo)));
  }
  return out;
}

/**
 * Where the model should look next (camera pixels, the model's shape `ratio` = width / height): around what it saw
 * last (its sure points), else around the face (a body is about seven faces tall under and around it), taking in
 * the hands MediaPipe sees. `boxes`: picture boxes (0…1: x0, y0, x1, y1) that must be inside.
 */
export function nextCut(prev: Cut | null, last: Float32Array | null, boxes: [number, number, number, number][], vw: number, vh: number, ratio: number): Cut | null {
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  const take = (x: number, y: number) => {
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x);
    y0 = Math.min(y0, y);
    y1 = Math.max(y1, y);
  };
  if (last)
    for (let j = 0; j < 23; j++) if (last[j * 3 + 2] > 0.4) take(last[j * 3] * vw, last[j * 3 + 1] * vh);
  for (const b of boxes) {
    take(b[0] * vw, b[1] * vh);
    take(b[2] * vw, b[3] * vh);
  }
  if (!isFinite(x0) || x1 - x0 < 4 || y1 - y0 < 4) return null;
  // a quarter more all round (RTMPose's 1.25)
  let cx = (x0 + x1) / 2,
    cy = (y0 + y1) / 2,
    w = (x1 - x0) * 1.25,
    h = (y1 - y0) * 1.25;
  if (w / h > ratio) h = w / ratio;
  else w = h * ratio;
  // never smaller than a fifth of the picture, never more than twice it
  const minH = vh * 0.2,
    maxH = vh * 2;
  h = Math.min(maxH, Math.max(minH, h));
  w = h * ratio;
  // the cut stays put while what it holds moves a little in it (a cut that shifts each frame shifts the points)
  if (prev) {
    const pcx = prev.x + prev.w / 2,
      pcy = prev.y + prev.h / 2;
    const near = Math.abs(cx - pcx) < prev.w * 0.08 && Math.abs(cy - pcy) < prev.h * 0.08 && Math.abs(h / prev.h - 1) < 0.12;
    if (near) return prev;
    cx = pcx + (cx - pcx) * 0.6;
    cy = pcy + (cy - pcy) * 0.6;
    h = prev.h + (h - prev.h) * 0.6;
    w = h * ratio;
  }
  return { x: cx - w / 2, y: cy - h / 2, w, h };
}

/** The body's box from the face's points (0…1): the head and shoulders, arms raised beside it. */
export function bodyFromFace(face: Lm[] | null | undefined, aspect: number): [number, number, number, number] | null {
  if (!face || face.length < 10) return null;
  let x0 = 1,
    x1 = 0,
    y0 = 1,
    y1 = 0;
  for (const p of face) {
    x0 = Math.min(x0, p.x);
    x1 = Math.max(x1, p.x);
    y0 = Math.min(y0, p.y);
    y1 = Math.max(y1, p.y);
  }
  const fh = y1 - y0,
    cx = (x0 + x1) / 2;
  if (fh <= 0) return null;
  const half = (fh * 2.6) / aspect;
  return [cx - half, y0 - fh * 0.8, cx + half, y1 + fh * 3.5];
}

/** COCO-WholeBody's body points, by MediaPipe's index */
const FROM_COCO: Record<number, number> = {
  0: 0,
  2: 1,
  5: 2,
  7: 3,
  8: 4,
  11: 5,
  12: 6,
  13: 7,
  14: 8,
  15: 9,
  16: 10,
  23: 11,
  24: 12,
  25: 13,
  26: 14,
  27: 15,
  28: 16,
  // the hands' knuckles: the little finger's, the index's, the thumb's (MediaPipe's 17–22)
  17: WB_LHAND + 17,
  18: WB_RHAND + 17,
  19: WB_LHAND + 5,
  20: WB_RHAND + 5,
  21: WB_LHAND + 2,
  22: WB_RHAND + 2,
  // the eyes' corners and the mouth's from the face's 68 points (23…90)
  1: 23 + 39,
  3: 23 + 36,
  4: 23 + 42,
  6: 23 + 45,
  9: 23 + 54,
  10: 23 + 48,
  29: 19,
  30: 22,
  31: 17,
  32: 20,
};

/** A person's shoulders (metres) and arm bones, in shoulder widths (as the solver's arm) */
const SHOULDERS_M = 0.37;
const UPPER = 0.85,
  FORE = 0.75;

/**
 * The 133 points (picture 0…1, how sure 0…1: see fromCut) as MediaPipe's body: the picture's points as they are; the world's (metres,
 * y down, z away from the camera) from the picture, scaled by the shoulders, each arm bone given the depth its length
 * says (toward the camera: arms reach forward far more often than back; a little less than it says, as a bone
 * a little short in the picture is as often the points' error). `aspect`: the picture's width over height.
 */
export function wholeToPose(pts: Float32Array, aspect: number): PoseRaw {
  const image: Lm[] = [],
    world: Lm[] = [];
  for (let i = 0; i < 33; i++) {
    const j = FROM_COCO[i];
    if (j === undefined) image.push({ x: 0, y: 0, z: 0, visibility: 0 });
    else image.push({ x: pts[j * 3], y: pts[j * 3 + 1], z: 0, visibility: pts[j * 3 + 2] });
  }
  const P = (i: number) => [image[i].x * aspect, image[i].y] as const;
  const [lx, ly] = P(11),
    [rx, ry] = P(12);
  // metres per picture height: the shoulders' width, or (the body turned) the ears' twice over
  let sw = Math.hypot(lx - rx, ly - ry);
  const ears = Math.hypot(image[7].x * aspect - image[8].x * aspect, image[7].y - image[8].y);
  if ((image[7].visibility ?? 0) > 0.3 && (image[8].visibility ?? 0) > 0.3) sw = Math.max(sw, ears * 2);
  const k = SHOULDERS_M / Math.max(1e-3, sw);
  const mx = (lx + rx) / 2,
    my = (ly + ry) / 2;
  for (let i = 0; i < 33; i++) {
    const [x, y] = P(i);
    world.push({ x: (x - mx) * k, y: (y - my) * k, z: 0, visibility: image[i].visibility });
  }
  // each arm: the elbow, then the wrist (and the hand's knuckles with it), as deep as the bone's length says
  for (const [s, e, w, hs] of [
    [11, 13, 15, [17, 19, 21]],
    [12, 14, 16, [18, 20, 22]],
  ] as const) {
    const bone = (a: Lm, b: Lm, len: number) => {
      const d = Math.hypot(b.x - a.x, b.y - a.y);
      return a.z - 0.85 * Math.sqrt(Math.max(0, len * len - d * d));
    };
    world[e].z = bone(world[s], world[e], UPPER * SHOULDERS_M);
    const wz = bone(world[e], world[w], FORE * SHOULDERS_M);
    const dz = wz - world[w].z;
    world[w].z = wz;
    for (const h of hs) world[h].z += dz;
  }
  return { image, world };
}
