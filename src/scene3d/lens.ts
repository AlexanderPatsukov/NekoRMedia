// The real lens's distortion, as camera tracking found it (a barrel or pincushion bend: a view q, normalised by the
// focal length, shows at q·(1 + k1·|q|²)). The 3D camera is a straight one, so the two have to meet: in the viewport
// the plate is straightened behind the scene; in the final render the scene is bent like the lens bent the shot
// (rendered a little wider first, so the bend has picture to pull in from the edges).
import * as THREE from "three";
import type { Scene3 } from "./model";
import { distortN, undistortN } from "./track";

export interface Lens {
  k1: number;
  /** the focal length as a share of the picture's width */
  fw: number;
}

/** The lens the render and the viewport follow (none while it is straight, unknown or switched off). */
export function lensOf(s: Scene3): Lens | null {
  const t = s.track;
  if (!t || !t.k1 || !t.fw || t.lensRender === false || !s.plate) return null;
  return { k1: t.k1, fw: t.fw };
}

/** How much wider than the frame the straight render has to be so the bent one has no empty corners (≥ 1). */
export function overscan(L: Lens, aspect: number): number {
  let s = 1;
  const hx = 0.5 / L.fw,
    hy = hx / aspect;
  for (const [x, y] of [
    [hx, hy],
    [hx, 0],
    [0, hy],
  ]) {
    const u = undistortN([x, y], L.k1);
    s = Math.max(s, Math.abs(u[0]) / hx || 0, Math.abs(u[1]) / hy || 0);
  }
  return Math.min(1.6, s * 1.01);
}

/** A vertical field of view widened by `s` (the same focal length over a larger frame). */
export const widerFov = (fovDeg: number, s: number) => (2 * Math.atan(Math.tan((fovDeg * Math.PI) / 360) * s) * 180) / Math.PI;

const maps = new Map<string, Float32Array>();

/**
 * Bends a straight picture rendered `s` times wider than the frame (`src`) like the lens did: the result is `w`×`h`,
 * each pixel taken from where its straight view lands in `src`.
 */
/** Where each pixel of the bent `w`×`h` frame reads the straight picture (`sw` wide), rows top first. */
function lensMap(L: Lens, s: number, w: number, h: number, sw: number): Float32Array {
  const key = `${w}x${h}|${sw}|${L.k1}|${L.fw}|${s}`;
  let map = maps.get(key);
  if (!map) {
    if (maps.size > 6) maps.delete(maps.keys().next().value as string);
    map = new Float32Array(w * h * 2);
    const f = L.fw * w;
    // the straight picture: same focal length, `s` times the frame, at its own pixel size
    const k = sw / (w * s);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const q = undistortN([(x + 0.5 - w / 2) / f, (y + 0.5 - h / 2) / f], L.k1);
        const i = (y * w + x) * 2;
        map[i] = (q[0] * f + (w * s) / 2) * k - 0.5;
        map[i + 1] = (q[1] * f + (h * s) / 2) * k - 0.5;
      }
    maps.set(key, map);
  }
  return map;
}

/**
 * The same bend for data laid out as the GPU reads it (rows bottom first, `n` numbers a pixel, the frame's size):
 * depth, object ids (`nearest`: no mixing of values) or linear light. Outside the straight picture: `fill`.
 */
export function bendData<T extends Float32Array | Uint16Array>(src: T, n: number, L: Lens, s: number, w: number, h: number, nearest: boolean, fill = 0): T {
  const map = lensMap(L, s, w, h, w);
  const out = new (src.constructor as { new (len: number): T })(w * h * n);
  out.fill(fill);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const mx = map[i * 2],
        my = map[i * 2 + 1];
      if (mx < -0.5 || my < -0.5 || mx > w - 0.5 || my > h - 0.5) continue;
      // the output row y (top first) is row h-1-y of the data, and so is the source's
      const o = ((h - 1 - y) * w + x) * n;
      if (nearest) {
        const sx = Math.min(w - 1, Math.max(0, Math.round(mx))),
          sy = Math.min(h - 1, Math.max(0, Math.round(my)));
        const a = ((h - 1 - sy) * w + sx) * n;
        for (let c = 0; c < n; c++) out[o + c] = src[a + c];
        continue;
      }
      const cx = Math.max(0, Math.min(w - 1, mx)),
        cy = Math.max(0, Math.min(h - 1, my));
      const x0 = cx | 0,
        y0 = cy | 0,
        fx = cx - x0,
        fy = cy - y0;
      const x1 = Math.min(w - 1, x0 + 1),
        y1 = Math.min(h - 1, y0 + 1);
      const r0 = (h - 1 - y0) * w,
        r1 = (h - 1 - y1) * w;
      for (let c = 0; c < n; c++)
        out[o + c] = (src[(r0 + x0) * n + c] * (1 - fx) + src[(r0 + x1) * n + c] * fx) * (1 - fy) + (src[(r1 + x0) * n + c] * (1 - fx) + src[(r1 + x1) * n + c] * fx) * fy;
    }
  return out;
}

export function bendPicture(src: HTMLCanvasElement, L: Lens, s: number, w: number, h: number): HTMLCanvasElement {
  const map = lensMap(L, s, w, h, src.width);
  const sw = src.width,
    sh = src.height;
  const sp = src.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, sw, sh).data;
  const out = document.createElement("canvas");
  out.width = w;
  out.height = h;
  const g = out.getContext("2d")!;
  const img = g.createImageData(w, h);
  const d = img.data;
  for (let i = 0, n = w * h; i < n; i++) {
    const x = map[i * 2],
      y = map[i * 2 + 1];
    if (x < 0 || y < 0 || x > sw - 1 || y > sh - 1) continue;
    const x0 = x | 0,
      y0 = y | 0,
      fx = x - x0,
      fy = y - y0;
    const x1 = Math.min(sw - 1, x0 + 1),
      y1 = Math.min(sh - 1, y0 + 1);
    const a = (y0 * sw + x0) * 4,
      b = (y0 * sw + x1) * 4,
      c = (y1 * sw + x0) * 4,
      e = (y1 * sw + x1) * 4;
    for (let ch = 0; ch < 4; ch++) d[i * 4 + ch] = (sp[a + ch] * (1 - fx) + sp[b + ch] * fx) * (1 - fy) + (sp[c + ch] * (1 - fx) + sp[e + ch] * fx) * fy;
  }
  g.putImageData(img, 0, 0);
  return out;
}

/** Where a point seen by the straight camera (0…1 of the frame, y down) shows through the lens. */
export function bendUv(u: number, v: number, L: Lens, aspect: number): [number, number] {
  const q = distortN([(u - 0.5) / L.fw, ((v - 0.5) / L.fw) / aspect], L.k1);
  return [0.5 + q[0] * L.fw, 0.5 + q[1] * L.fw * aspect];
}

/**
 * Makes a picture material show its map straightened (the plate behind the straight 3D camera). The lens is read
 * from `mat.userData.lens` ({ k1, fw, aspect }) on every draw; k1 = 0 shows the map as it is.
 */
export function straightenMap(mat: THREE.MeshBasicMaterial) {
  const u = { uK1: { value: 0 }, uFw: { value: 1 }, uAsp: { value: 1 } };
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, u);
    sh.fragmentShader = sh.fragmentShader
      .replace("void main() {", "uniform float uK1;\nuniform float uFw;\nuniform float uAsp;\nvoid main() {")
      .replace(
        "#include <map_fragment>",
        `#ifdef USE_MAP
          // the straight view at this pixel, and where the lens showed it
          vec2 q = (vMapUv - 0.5) / uFw * vec2(1.0, 1.0 / uAsp);
          vec2 st = 0.5 + q * (1.0 + uK1 * dot(q, q)) * uFw * vec2(1.0, uAsp);
          vec4 sampledDiffuseColor = texture2D(map, st);
          if (st.x < 0.0 || st.y < 0.0 || st.x > 1.0 || st.y > 1.0) sampledDiffuseColor = vec4(0.0, 0.0, 0.0, 1.0);
          diffuseColor *= sampledDiffuseColor;
        #endif`,
      );
  };
  mat.customProgramCacheKey = () => "nv-straighten";
  (mat.userData as { lensU?: typeof u }).lensU = u;
}

/** Sets the lens a material made by `straightenMap` follows. */
export function setStraighten(mat: THREE.MeshBasicMaterial, L: Lens | null, aspect: number) {
  const u = (mat.userData as { lensU?: { uK1: { value: number }; uFw: { value: number }; uAsp: { value: number } } }).lensU;
  if (!u) return;
  u.uK1.value = L?.k1 ?? 0;
  u.uFw.value = L?.fw ?? 1;
  u.uAsp.value = aspect;
}
