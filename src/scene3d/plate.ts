// The video plate: a clip from the project behind the 3D scene. Its frames come from a hidden <video> (seeked to each
// scene frame), drawn behind the camera view in the viewport, under the final render, and fed to camera tracking.
import * as THREE from "three";
import { fileUrl } from "../backend";
import { rt } from "../media";
import type { Clip, MediaItem } from "../model";
import { S } from "../store";
import { trackOf } from "./anim";
import { objWorld } from "./cons";
import type { V3 } from "./mesh";
import { byId, finalMesh, isUnder, type Obj3, type Plate, type Scene3 } from "./model";

export const plateMedia = (p: Plate | undefined): MediaItem | undefined => (p ? S.project.media.find((m) => m.id === p.mediaId) : undefined);

/** The source seconds shown at scene frame `f`. */
export const plateTime = (s: Scene3, f: number) => (s.plate ? s.plate.start + (f - s.start) / s.fps : 0);

/** A plate for a timeline clip (its picture from the clip's first frame). */
export function plateOf(c: Clip, m: MediaItem): Plate {
  return { mediaId: m.id, name: c.name || m.name, clipId: c.id, start: c.in, opacity: 1, show: true, inRender: true };
}

/** The selected video or picture clip on the timeline (with its media). */
export function selectedClip(): { c: Clip; m: MediaItem } | null {
  for (const id of S.selClips) {
    const c = S.project.clips.find((x) => x.id === id);
    const m = c?.mediaId ? S.project.media.find((x) => x.id === c.mediaId) : undefined;
    if (c && m && (c.kind === "video" || c.kind === "image")) return { c, m };
  }
  return null;
}

/** Makes the scene fit the plate: its frame rate, its length, and a render the video's shape. */
export function fitSceneToPlate(s: Scene3, m: MediaItem, dur: number) {
  if (m.kind === "video" && m.fps > 0) s.fps = Math.round(m.fps * 1000) / 1000;
  s.end = s.start + Math.max(1, Math.round(dur * s.fps)) - 1;
  if (m.width > 0 && m.height > 0) {
    const k = Math.min(1, 3840 / Math.max(m.width, m.height));
    s.render.w = Math.round((m.width * k) / 2) * 2;
    s.render.h = Math.round((m.height * k) / 2) * 2;
  }
}

// ------------------------------------------------------------ frames

/** A hidden player for one media file: frames by time, one request at a time. */
class Source {
  private video: HTMLVideoElement | null = null;
  private img: HTMLImageElement | null = null;
  private ready: Promise<void>;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(
    readonly url: string,
    readonly still: boolean,
    readonly fps: number,
  ) {
    if (still) {
      const img = (this.img = new Image());
      img.crossOrigin = "anonymous";
      img.src = url;
      this.ready = img.decode();
    } else {
      const v = (this.video = document.createElement("video"));
      v.crossOrigin = "anonymous";
      v.muted = true;
      v.preload = "auto";
      v.playsInline = true;
      v.src = url;
      this.ready = new Promise((res, rej) => {
        v.addEventListener("loadeddata", () => res(), { once: true });
        v.addEventListener("error", () => rej(new Error(`cannot play ${url}`)), { once: true });
      });
    }
  }
  get size(): [number, number] {
    if (this.img) return [this.img.naturalWidth, this.img.naturalHeight];
    return [this.video?.videoWidth ?? 0, this.video?.videoHeight ?? 0];
  }
  get duration() {
    return this.video?.duration ?? Infinity;
  }
  /** The picture at source time `t`, drawn into `into` (made at most `maxW` wide). */
  frame(t: number, maxW = 0, into?: HTMLCanvasElement): Promise<HTMLCanvasElement> {
    const run = async () => {
      await this.ready;
      const v = this.video;
      if (v) {
        // the middle of the frame, so rounding never lands on the one before
        const want = Math.max(0, Math.min((v.duration || 0) - 1e-3, t + 0.5 / (this.fps || 30)));
        if (Math.abs(v.currentTime - want) > 1e-4 || v.seeking) {
          await new Promise<void>((res) => {
            const done = () => (clearTimeout(timer), res());
            const timer = setTimeout(done, 4000);
            v.addEventListener("seeked", done, { once: true });
            v.currentTime = want;
          });
        }
      }
      const [w0, h0] = this.size;
      const k = maxW > 0 && w0 > maxW ? maxW / w0 : 1;
      const c = into ?? document.createElement("canvas");
      const w = Math.max(1, Math.round(w0 * k)),
        hh = Math.max(1, Math.round(h0 * k));
      if (c.width !== w || c.height !== hh) (c.width = w), (c.height = hh);
      c.getContext("2d", { willReadFrequently: true })!.drawImage((v ?? this.img)!, 0, 0, w, hh);
      return c;
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }
}

const sources = new Map<string, Source>();

/** The player for a plate's media (null while the media is not playable yet, e.g. a proxy still being made). */
export function plateSource(p: Plate | undefined): Source | null {
  const m = plateMedia(p);
  if (!m) return null;
  const url = m.kind === "image" ? fileUrl(m.path) : rt(m.id).playUrl;
  if (!url) return null;
  let s = sources.get(url);
  if (!s) {
    // a few players at most
    if (sources.size > 3) sources.delete(sources.keys().next().value as string);
    s = new Source(url, m.kind === "image", m.fps);
    sources.set(url, s);
  }
  return s;
}

/** The plate's picture at a scene frame (full size). */
export async function plateFrame(s: Scene3, f: number, maxW = 0): Promise<HTMLCanvasElement | null> {
  const src = plateSource(s.plate);
  if (!src) return null;
  try {
    return await src.frame(plateTime(s, f), maxW);
  } catch {
    return null;
  }
}

// the viewport's picture: fetched when the frame changes, shown when it arrives
let shown: { key: string; c: HTMLCanvasElement } | null = null;
let pending = "";
const viewCanvas = document.createElement("canvas");

/** The plate's picture for the viewport at the scene's frame; `onReady` is called when a newer one has arrived. */
export function viewPlate(s: Scene3, onReady: () => void): HTMLCanvasElement | null {
  const src = plateSource(s.plate);
  if (!src || !s.plate) return null;
  const key = `${src.url}|${plateTime(s, s.frame).toFixed(4)}`;
  if (shown?.key !== key && pending !== key) {
    pending = key;
    src
      .frame(plateTime(s, s.frame), 1920, viewCanvas)
      .then((c) => {
        shown = { key, c };
        if (pending === key) pending = "";
        onReady();
      })
      .catch(() => (pending = ""));
  }
  return shown ? shown.c : null;
}
/** The version of the viewport's picture (changes when a new frame arrived). */
export const viewPlateKey = () => shown?.key ?? "";

/** Draws `pic` over all of `c` (cut to fit, like the render's frame). */
export function drawCover(g: CanvasRenderingContext2D, pic: CanvasImageSource & { width: number; height: number }, w: number, hh: number) {
  const k = Math.max(w / pic.width, hh / pic.height);
  const dw = pic.width * k,
    dh = pic.height * k;
  g.drawImage(pic, (w - dw) / 2, (hh - dh) / 2, dw, dh);
}

// ------------------------------------------------------------ light from the plate

/**
 * An environment picture (equirectangular, 1024×512) made from a plate frame, so models are lit and reflect in the
 * colours of the shot: in front of the camera the frame itself, around it the frame's edges stretched and blurred,
 * behind it the frame mirrored and blurred. `camWorld`: the camera's world matrix; `fov`: its vertical field (degrees).
 */
export function envFromFrame(pic: HTMLCanvasElement, camWorld: THREE.Matrix4, fov: number): HTMLCanvasElement {
  const small = (w: number) => {
    const c = document.createElement("canvas");
    c.width = w;
    c.height = Math.max(1, Math.round((w * pic.height) / pic.width));
    const g = c.getContext("2d", { willReadFrequently: true })!;
    g.imageSmoothingQuality = "high";
    g.drawImage(pic, 0, 0, c.width, c.height);
    return { w: c.width, h: c.height, d: g.getImageData(0, 0, c.width, c.height).data };
  };
  const sharp = small(320),
    blur = small(12);
  const sample = (img: { w: number; h: number; d: Uint8ClampedArray }, u: number, v: number, out: number[]) => {
    const x = Math.min(img.w - 1.001, Math.max(0, u * img.w - 0.5)),
      y = Math.min(img.h - 1.001, Math.max(0, v * img.h - 0.5));
    const x0 = x | 0,
      y0 = y | 0,
      fx = x - x0,
      fy = y - y0;
    for (let k = 0; k < 3; k++) {
      const i = (y0 * img.w + x0) * 4 + k;
      out[k] = (img.d[i] * (1 - fx) + img.d[i + 4] * fx) * (1 - fy) + (img.d[i + img.w * 4] * (1 - fx) + img.d[i + img.w * 4 + 4] * fx) * fy;
    }
  };
  const W = 1024,
    H = 512;
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const g = c.getContext("2d")!;
  const img = g.createImageData(W, H);
  const inv = new THREE.Matrix4().copy(camWorld).invert();
  const rot = new THREE.Matrix3().setFromMatrix4(inv);
  const ty = Math.tan((fov * Math.PI) / 360),
    tx = ty * (pic.width / pic.height);
  const d = new THREE.Vector3();
  const a = [0, 0, 0],
    b = [0, 0, 0];
  for (let j = 0; j < H; j++) {
    const lat = (0.5 - (j + 0.5) / H) * Math.PI;
    for (let i = 0; i < W; i++) {
      // three.js's equirectangular layout: u = atan2(z, x) / 2π + 0.5
      const lon = ((i + 0.5) / W - 0.5) * 2 * Math.PI;
      d.set(Math.cos(lat) * Math.cos(lon), Math.sin(lat), Math.cos(lat) * Math.sin(lon)).applyMatrix3(rot);
      // camera space (looking down −z); behind the camera: the mirrored front
      const behind = d.z > 0;
      const z = Math.max(1e-3, Math.abs(d.z));
      const px = (d.x / z / tx) * (behind ? -1 : 1),
        py = d.y / z / ty;
      const u = 0.5 + px / 2,
        v = 0.5 - py / 2;
      const inside = !behind && u >= 0 && u <= 1 && v >= 0 && v <= 1;
      sample(blur, u, v, b);
      let out = b;
      if (inside) {
        sample(sharp, u, v, a);
        // the frame's own picture, fading into the blur near its edges
        const edge = Math.min(u, 1 - u, v, 1 - v) * 12;
        const k = Math.min(1, edge);
        out = [a[0] * k + b[0] * (1 - k), a[1] * k + b[1] * (1 - k), a[2] * k + b[2] * (1 - k)];
      }
      const o = (j * W + i) * 4;
      img.data[o] = out[0];
      img.data[o + 1] = out[1];
      img.data[o + 2] = out[2];
      img.data[o + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  return c;
}

// ------------------------------------------------------------ objects into the shot

/**
 * Moves objects (together) so the bottom middle of what they show stands on `p` (a solved track point, in the
 * scene): only the topmost of them move (their children ride along), keyed positions move with them.
 */
export function standOn(s: Scene3, ids: string[], p: V3) {
  const objs = ids.map((id) => byId(s, id)).filter((o): o is Obj3 => !!o && o.kind !== "camera");
  if (!objs.length) return;
  const box = new THREE.Box3();
  const q = new THREE.Vector3();
  for (const o of objs) {
    const W = objWorld(s, o);
    const m = o.mesh ? finalMesh(o, false, false, null, s) : null;
    if (m?.v.length) for (let i = 0; i < m.v.length; i += 3) box.expandByPoint(q.set(m.v[i], m.v[i + 1], m.v[i + 2]).applyMatrix4(W));
    else box.expandByPoint(q.setFromMatrixPosition(W));
  }
  const d = new THREE.Vector3(p[0] - (box.min.x + box.max.x) / 2, p[1] - box.min.y, p[2] - (box.min.z + box.max.z) / 2);
  for (const o of objs.filter((o) => !objs.some((t) => t !== o && isUnder(s, o.id, t.id)))) {
    // the move in the parent's space
    const par = byId(s, o.parent);
    const dl = par ? d.clone().applyMatrix3(new THREE.Matrix3().setFromMatrix4(objWorld(s, par)).invert()) : d.clone();
    o.pos = [o.pos[0] + dl.x, o.pos[1] + dl.y, o.pos[2] + dl.z];
    const tr = trackOf(s.tracks, o.id, "pos");
    if (tr) for (const k of tr.keys) k.v = [k.v[0] + dl.x, k.v[1] + dl.y, k.v[2] + dl.z];
  }
}

// ------------------------------------------------------------ the shot's light

/**
 * The key light of an environment picture (equirectangular, as envFromFrame makes it): the direction of its
 * brightest patch (towards the light), that patch's colour (its brightest channel at 1), how much it stands out
 * from the rest (peak over mean, ≥ 1), and the mean colour (the fill).
 */
export function keyFromEnv(env: HTMLCanvasElement): { dir: V3; color: string; contrast: number; fill: string } {
  const W = 64,
    H = 32;
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const g = c.getContext("2d", { willReadFrequently: true })!;
  g.imageSmoothingQuality = "high";
  g.drawImage(env, 0, 0, W, H);
  const d = g.getImageData(0, 0, W, H).data;
  // in light, not in picture values; each pixel weighed by the sky it covers
  const lin = (v: number) => Math.pow(v / 255, 2.2);
  const L = new Float32Array(W * H);
  const mean = [0, 0, 0];
  let wsum = 0;
  for (let j = 0; j < H; j++) {
    const w = Math.cos((0.5 - (j + 0.5) / H) * Math.PI);
    for (let i = 0; i < W; i++) {
      const k = (j * W + i) * 4;
      const r = lin(d[k]),
        gg = lin(d[k + 1]),
        b = lin(d[k + 2]);
      L[j * W + i] = 0.2126 * r + 0.7152 * gg + 0.0722 * b;
      mean[0] += r * w;
      mean[1] += gg * w;
      mean[2] += b * w;
      wsum += w;
    }
  }
  // the brightest patch: a little blurred, so one hot pixel does not win
  let best = -1,
    bi = 0,
    bj = 0;
  for (let j = 1; j < H - 1; j++)
    for (let i = 0; i < W; i++) {
      let s = 0;
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) s += L[(j + dj) * W + ((i + di + W) % W)];
      if (s > best) (best = s), (bi = i), (bj = j);
    }
  const lat = (0.5 - (bj + 0.5) / H) * Math.PI,
    lon = ((bi + 0.5) / W - 0.5) * 2 * Math.PI;
  const dir: V3 = [Math.cos(lat) * Math.cos(lon), Math.sin(lat), Math.cos(lat) * Math.sin(lon)];
  // the patch's colour: the pixels near it
  const col = [0, 0, 0];
  for (let dj = -1; dj <= 1; dj++)
    for (let di = -1; di <= 1; di++) {
      const k = ((bj + dj) * W + ((bi + di + W) % W)) * 4;
      for (let ch = 0; ch < 3; ch++) col[ch] += lin(d[k + ch]);
    }
  const m = Math.max(...col, 1e-6);
  const fill = mean.map((x) => x / wsum);
  const meanL = 0.2126 * fill[0] + 0.7152 * fill[1] + 0.0722 * fill[2];
  const hex = (v: number[]) => `#${new THREE.Color(v[0], v[1], v[2]).getHexString()}`;
  const fm = Math.max(...fill, 1e-6);
  return { dir, color: hex(col.map((x) => x / m)), contrast: Math.max(1, best / 9 / Math.max(1e-6, meanL)), fill: hex(fill.map((x) => x / fm)) };
}
