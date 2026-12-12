// Draws a composition at one moment with the video editor's renderer (gl.ts): its effects, blend modes and nesting
// are the same ones. Added here: masks (bezier outlines, feathered, combined top to bottom), track mattes, parenting,
// shape and solid layers, and nested compositions. Vector layers (shapes, text, masks) are drawn with Canvas 2D at the
// size they are seen, then composited on the graphics card.
//
// Footage frames arrive asynchronously (a hidden <video> seeked to each frame): the viewer draws what it has and asks
// again when newer frames land; the file render waits for exact frames before each one (prepare()).
import { fileUrl } from "../backend";
import { fxActive, shakeOffset, type ResolvedFx, type TxLayer } from "../fx";
import { GLRenderer, type BlendMode, type GLTex } from "../gl";
import { rt } from "../media";
import type { MediaItem } from "../model";
import { renderText } from "../text";
import {
  IDENT,
  MAX_DEPTH,
  is3D,
  isSpace,
  flatten,
  hasExpr,
  layerLocal,
  layerOn,
  localMatrix,
  mul,
  pathBounds,
  propValue,
  shapeValues,
  sourceTime,
  tracePath,
  trimPolyline,
  xfAt,
  type Comp,
  type Layer,
  type M2,
  type Mask,
} from "./model";
import { setNaturalSize, setWorldOf } from "./expr";
import { MfxRunner, isMfx, mfxDef } from "./mfx";
import type { PSource } from "./particles";
import type { SimIn, SimTex } from "./particlesgl";
import { PlaneRunner, type Caster } from "./plane3d";
import { cameraAt, cocAt, corners, depthOf, flatMatrix, lightsAt, materialOf, planeOf, screenScale, type Cam, type Plane } from "./three";
import { buildShapes, type Drawn } from "./shapeops";
import { animatorValues, drawPlaced, layoutText, pathPoints, placeGlyphs, placedBounds, type PathIn } from "./textanim";
import { compById, project } from "./state";

const NO_TX: TxLayer = { draw: true, opacity: 1, dx: 0, dy: 0, scale: 1, blur: 0, mask: null, dip: [0, 0, 0, 0] };

// ------------------------------------------------------------ footage

class FrameSource {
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
  /** The picture at source seconds `t`, drawn into `into` (at most `maxW` wide; 0: full size). */
  frame(t: number, maxW: number, into: HTMLCanvasElement): Promise<HTMLCanvasElement> {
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
      const w0 = this.img ? this.img.naturalWidth : (v?.videoWidth ?? 0);
      const h0 = this.img ? this.img.naturalHeight : (v?.videoHeight ?? 0);
      const k = maxW > 0 && w0 > maxW ? maxW / w0 : 1;
      const w = Math.max(1, Math.round(w0 * k)),
        h = Math.max(1, Math.round(h0 * k));
      if (into.width !== w || into.height !== h) (into.width = w), (into.height = h);
      const g = into.getContext("2d")!;
      g.clearRect(0, 0, w, h);
      g.drawImage((v ?? this.img)!, 0, 0, w, h);
      return into;
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }
}

const sources = new Map<string, FrameSource>();
/** the latest frame each footage layer has, per size: key -> { source seconds, picture } */
const frames = new Map<string, { t: number; canvas: HTMLCanvasElement }>();

const mediaOf = (l: Layer): MediaItem | undefined => (l.mediaId ? project().media.find((m) => m.id === l.mediaId) : undefined);

function sourceOf(key: string, m: MediaItem): FrameSource | null {
  const url = m.kind === "image" ? fileUrl(m.path) : rt(m.id).playUrl;
  if (!url) return null;
  let s = sources.get(key);
  if (!s || s.url !== url) {
    // a handful of players at most
    if (sources.size > 24) sources.delete(sources.keys().next().value as string);
    s = new FrameSource(url, m.kind === "image", m.fps);
    sources.set(key, s);
  }
  return s;
}

/** Source seconds for footage at composition time `t` (a still is always its one picture). */
const footTime = (l: Layer, m: MediaItem, t: number, c: Comp) => (m.kind === "image" ? 0 : Math.max(0, Math.min(m.duration - 1e-3, sourceTime(l, t, c))));

/** The compositions a layer's particles are drawn with (Composition particles), at their moment, looped. */
function spriteComps(c: Comp, l: Layer, t: number, depth: number): { sub: Comp; time: number }[] {
  if (depth + 1 >= MAX_DEPTH) return [];
  const k = layerLocal(l, t);
  const out: { sub: Comp; time: number }[] = [];
  for (const e of l.fx) {
    if (e.type !== "m.particles" || !fxActive(e, k) || !e.data?.comp) continue;
    if (Math.round(e.params.ptype?.v[0] ?? 1) !== 9) continue;
    const sub = compById(e.data.comp);
    if (!sub || sub.id === c.id) continue;
    const d = Math.max(1 / sub.fps, sub.dur);
    out.push({ sub, time: ((k % d) + d) % d });
  }
  return out;
}

/**
 * Fetches the footage frames a composition shows at time `t` (nested ones too). The viewer does not wait for it;
 * the file render does, before each frame.
 */
export async function prepare(c: Comp, t: number, maxW: number, chain = "", depth = 0): Promise<void> {
  const jobs: Promise<unknown>[] = [];
  for (const l of c.layers) {
    if (!layerOn(l, t)) continue;
    if (l.kind === "footage") {
      const m = mediaOf(l);
      const key = chain + l.id;
      const src = m ? sourceOf(key, m) : null;
      if (!m || !src) continue;
      const st = footTime(l, m, t, c);
      const fk = `${key}@${maxW}`;
      const have = frames.get(fk);
      if (have && Math.abs(have.t - st) < 1e-6) continue;
      const canvas = have?.canvas ?? document.createElement("canvas");
      jobs.push(src.frame(st, maxW, canvas).then(() => frames.set(fk, { t: st, canvas }), () => {}));
    } else if (l.kind === "comp" && depth + 1 < MAX_DEPTH) {
      const sub = compById(l.compId);
      if (sub) jobs.push(prepare(sub, sourceTime(l, t, c), maxW, `${chain}${l.id}/`, depth + 1));
    }
    for (const sp of spriteComps(c, l, t, depth)) jobs.push(prepare(sp.sub, sp.time, maxW, `${chain}${l.id}/sprite/`, depth + 1));
  }
  await Promise.all(jobs);
}

/**
 * A footage layer's own picture at composition time `t`, at most `maxW` pixels wide, for the tracker and the Roto
 * Brush: read from a player of its own, so the viewer's frames are left alone. Null when the layer has no picture.
 */
export async function footageFrame(c: Comp, l: Layer, t: number, maxW: number): Promise<HTMLCanvasElement | null> {
  const m = mediaOf(l);
  const src = m ? sourceOf(`analyse:${l.id}`, m) : null;
  if (!m || !src) return null;
  return src.frame(footTime(l, m, t, c), maxW, document.createElement("canvas")).catch(() => null);
}

/** Whether every footage frame needed at `t` has arrived (the viewer asks again until it has). */
export function framesReady(c: Comp, t: number, maxW: number, chain = "", depth = 0): boolean {
  for (const l of c.layers) {
    if (!layerOn(l, t)) continue;
    if (l.kind === "footage") {
      const m = mediaOf(l);
      if (!m) continue;
      const have = frames.get(`${chain}${l.id}@${maxW}`);
      if (!have || Math.abs(have.t - footTime(l, m, t, c)) > 1e-6) return false;
    } else if (l.kind === "comp" && depth + 1 < MAX_DEPTH) {
      const sub = compById(l.compId);
      if (sub && !framesReady(sub, sourceTime(l, t, c), maxW, `${chain}${l.id}/`, depth + 1)) return false;
    }
    for (const sp of spriteComps(c, l, t, depth)) if (!framesReady(sp.sub, sp.time, maxW, `${chain}${l.id}/sprite/`, depth + 1)) return false;
  }
  return true;
}

// ------------------------------------------------------------ sizes

/** A layer's own size in pixels. */
export function naturalOf(c: Comp, l: Layer): [number, number] {
  switch (l.kind) {
    case "solid":
      return l.size ?? [c.width, c.height];
    case "text": {
      if (!l.text) return [1, 1];
      const e = renderText(l.text, 1);
      return [e.w, e.h];
    }
    case "footage": {
      const m = mediaOf(l);
      return m && m.width > 0 ? [m.width, m.height] : [c.width, c.height];
    }
    case "comp": {
      const s = compById(l.compId);
      return s ? [s.width, s.height] : [c.width, c.height];
    }
    case "null":
      return [100, 100];
    case "camera":
    case "light":
      return [0, 0];
    default:
      return [c.width, c.height];
  }
}

/** The layer's effects that are on at composition time `t`, with their values. */
export function layerFx(l: Layer, t: number, c?: Comp): ResolvedFx[] {
  const k = layerLocal(l, t);
  return l.fx
    .filter((e) => fxActive(e, k))
    .map((e) => {
      const v: Record<string, number[]> = {};
      for (const [key, p] of Object.entries(e.params)) v[key] = propValue(p, k, p.v, c, l, `fx:${e.id}:${key}`);
      if (e.type === "grain") v.seed = [Math.floor(k * 24)];
      return { type: e.type, v, data: e.data, id: e.id };
    });
}

/**
 * A layer's matrix to composition pixels, through its parents, with camera shake from its effects. For a 3D layer:
 * the 2D matrix that matches how the camera sees it near its anchor point.
 */
export function layerMatrix(c: Comp, l: Layer, t: number, fx?: ResolvedFx[], seen: string[] = []): M2 {
  if (isSpace(l)) return flatMatrix(c, l, t, (q) => naturalOf(c, q));
  const x = xfAt(l, t, naturalOf(c, l), c);
  const sh = fx ? shakeOffset(fx, layerLocal(l, t)) : { dx: 0, dy: 0, rot: 0 };
  let m = localMatrix(x.anchor, [x.position[0] + sh.dx, x.position[1] + sh.dy], x.scale, x.rotation + sh.rot);
  const p = l.parent && !seen.includes(l.id) ? c.layers.find((q) => q.id === l.parent) : undefined;
  if (p) m = mul(layerMatrix(c, p, t, undefined, [...seen, l.id]), m);
  return m;
}

// ------------------------------------------------------------ vector pictures

/** A particle effect's settings at any moment of the layer (particles are worked out from their birth). */
function particleSource(c: Comp, l: Layer, id: string): PSource {
  const e = l.fx.find((x) => x.id === id);
  const d = mfxDef("m.particles")!;
  const nat = naturalOf(c, l);
  const fallback = (key: string) => {
    const pd = d.params.find((x) => x.key === key);
    if (!pd) return [0];
    return pd.point || pd.scaled ? [pd.def[0] * nat[0], pd.def[1] * nat[1]] : pd.def;
  };
  return {
    v: (key, tl) => {
      const p = e?.params[key];
      if (!p) return fallback(key);
      if (!p.anim && !hasExpr(p)) return p.v;
      return propValue(p, tl, p.v, c, l, `fx:${id}:${key}`);
    },
    varies: (key) => {
      const p = e?.params[key];
      return !!p && ((p.anim && p.keys.length > 1) || hasExpr(p));
    },
  };
}

/**
 * What the particle effects of a layer need besides their values: where the rest of their settings come from, the
 * motion blur shutter, and a Composition particle's picture (drawn now, before the layer's own picture, which may
 * use the same offscreen target). Returns them by effect id and how many render targets they took.
 */
function particleInputs(g: GLRenderer, c: Comp, l: Layer, t: number, fx: ResolvedFx[], o: DrawOpts, chain: string, depth: number): { sims: Map<string, SimIn>; took: number } {
  const sims = new Map<string, SimIn>();
  let took = 0;
  const parts = fx.filter((f) => f.type === "m.particles" && f.id);
  if (!parts.length) return { sims, took };
  const shutter = shutterTimes(c, l, t) ? Math.max(0, Math.min(720, c.mb?.angle ?? 180)) / 360 / c.fps : 0;
  const comb = combFor(g);
  for (const f of parts) {
    let sprite: SimTex | null = null;
    const sub = Math.round(f.v.ptype?.[0] ?? 1) === 9 && f.data?.comp ? compById(f.data.comp) : undefined;
    if (sub && sub.id !== c.id && depth + 1 < MAX_DEPTH) {
      const d = Math.max(1 / sub.fps, sub.dur);
      const k = layerLocal(l, t);
      g.beginOffscreen(sub.width, sub.height, Math.min(1, 256 / Math.max(sub.width, sub.height)));
      drawComp(g, sub, ((k % d) + d) % d, { ...o, bg: false }, `${chain}${l.id}/sprite/`, depth + 1);
      const pic = g.endOffscreen();
      // a copy of its own: the offscreen target is used again for the layer's picture
      const kept = comb.run({ tex: pic.glTex, w: pic.w, h: pic.h, flip: false, premul: true }, null, 0);
      took++;
      sprite = { tex: kept.glTex, w: kept.w, h: kept.h, flip: false, premul: true };
    }
    sims.set(f.id!, { src: particleSource(c, l, f.id!), shutter, sprite });
  }
  return { sims, took };
}

const rgba = (c: number[], a: number) => `rgba(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])},${Math.max(0, Math.min(1, a))})`;

/** A canvas for the vector picture of a layer: a new one whenever what it shows changes (the GPU uploads it once). */
const vecCache = new Map<string, { key: string; canvas: HTMLCanvasElement }>();
function cachedCanvas(slot: string, key: string, w: number, h: number, draw: (g: CanvasRenderingContext2D) => void): HTMLCanvasElement {
  const hit = vecCache.get(slot);
  if (hit && hit.key === key) return hit.canvas;
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(w));
  canvas.height = Math.max(1, Math.round(h));
  draw(canvas.getContext("2d")!);
  vecCache.set(slot, { key, canvas });
  if (vecCache.size > 400) vecCache.delete(vecCache.keys().next().value as string);
  return canvas;
}

/** A shape layer's picture at layer seconds `k`, `r` canvas pixels a layer pixel. */
function shapeCanvas(slot: string, c: Comp, l: Layer, nat: [number, number], k: number, r: number): HTMLCanvasElement {
  const items = l.shapes ?? [];
  const vals = items.map((s) => (s.on ? shapeValues(s, k, c, l) : {}));
  // wiggling outlines change with time by themselves
  const moving = items.some((s) => s.on && s.type === "roughen" && (vals[items.indexOf(s)].speed?.[0] ?? 0) !== 0);
  const key = JSON.stringify([r, nat, items.map((s) => [s.on, s.type, s.fill, s.stroke, s.closed, s.join, s.cap, s.grad, s.dashed, s.composite, s.smooth]), vals, moving ? k : 0]);
  return cachedCanvas(slot, key, nat[0] * r, nat[1] * r, (g) => {
    const ds = buildShapes(items, vals, k);
    // the list is top first: draw from the bottom up
    for (let i = ds.length - 1; i >= 0; i--) drawShape(g, ds[i], r);
  });
}

function drawShape(g: CanvasRenderingContext2D, d: Drawn, r: number) {
  const { s, v, path, closed, m } = d;
  g.setTransform(r * m.a, r * m.b, r * m.c, r * m.d, r * m.e, r * m.f);
  const t0 = (v.trimStart?.[0] ?? 0) / 100,
    t1 = (v.trimEnd?.[0] ?? 100) / 100;
  const trimmed = t0 > 0.0005 || t1 < 0.9995;
  const p = new Path2D();
  if (trimmed) {
    const pts = trimPolyline(flatten(path, closed, 24), t0, t1);
    pts.forEach(([x, y], j) => (j ? p.lineTo(x, y) : p.moveTo(x, y)));
  } else if (!d.changed && s.type === "rect" && (v.roundness?.[0] ?? 0) > 0) {
    const [w, h] = v.size;
    const pos = v.position;
    p.roundRect(pos[0] - w / 2, pos[1] - h / 2, w, h, Math.min(v.roundness[0], Math.abs(w) / 2, Math.abs(h) / 2));
  } else tracePath(p, path, closed, 1);
  const fa = (v.fillOpacity?.[0] ?? 100) / 100;
  if (s.fill && fa > 0 && v.fillColor) {
    if (s.grad && v.gradStart && v.gradEnd) {
      const b = pathBounds(path);
      const cx = b ? (b[0] + b[2]) / 2 : 0,
        cy = b ? (b[1] + b[3]) / 2 : 0;
      const x0 = cx + v.gradStart[0],
        y0 = cy + v.gradStart[1],
        x1 = cx + v.gradEnd[0],
        y1 = cy + v.gradEnd[1];
      const gr = s.grad === "radial" ? g.createRadialGradient(x0, y0, 0, x0, y0, Math.max(1e-3, Math.hypot(x1 - x0, y1 - y0))) : g.createLinearGradient(x0, y0, x1, y1);
      gr.addColorStop(0, rgba(v.fillColor, fa * d.alpha));
      gr.addColorStop(1, rgba(v.fillColor2 ?? [255, 255, 255], fa * d.alpha));
      g.fillStyle = gr;
    } else g.fillStyle = rgba(v.fillColor, fa * d.alpha);
    g.fill(p);
  }
  const sa = (v.strokeOpacity?.[0] ?? 100) / 100;
  if (s.stroke && (v.strokeWidth?.[0] ?? 0) > 0 && sa > 0 && v.strokeColor) {
    g.strokeStyle = rgba(v.strokeColor, sa * d.alpha);
    g.lineWidth = v.strokeWidth[0];
    g.lineJoin = s.join ?? "round";
    g.lineCap = s.cap ?? "round";
    if (s.dashed && (v.dash?.[0] ?? 0) > 0) {
      g.setLineDash([v.dash[0], Math.max(0, v.gap?.[0] ?? 0)]);
      g.lineDashOffset = -(v.dashOffset?.[0] ?? 0);
    } else g.setLineDash([]);
    g.stroke(p);
    g.setLineDash([]);
  }
}

/**
 * A text layer with animators or a path: its letters drawn one by one on a canvas that covers wherever they went.
 * `off`: the layer point at the canvas' top left; `size`: the layer pixels it covers. Null: plain text will do.
 */
function animatedText(slot: string, c: Comp, l: Layer, k: number, r: number): { canvas: HTMLCanvasElement; off: [number, number]; size: [number, number] } | null {
  const s = l.text;
  const anims = (l.textAnims ?? []).filter((a) => a.on);
  const pm = l.textPath ? l.masks?.find((m) => m.id === l.textPath!.mask) : undefined;
  if (!s || (!anims.length && !pm)) return null;
  const vals = anims.map((a) => ({ a, v: animatorValues(c, l, a, k) }));
  let path: PathIn | null = null;
  if (pm && l.textPath) {
    const data = propValue(pm.path, k, pm.path.v, c, l, `mask:${pm.id}:path`);
    const first = propValue(l.textPath.first, k, l.textPath.first.v, c, l, "tp:first")[0];
    path = { pts: pathPoints(data, !!l.textPath.reverse), perpendicular: l.textPath.perpendicular, first };
  }
  const nat = naturalOf(c, l);
  const placed = placeGlyphs(s, layoutText(s), vals, path);
  const b = placedBounds(s, placed);
  // the plain text's box stays inside, so masks and the anchor keep their place
  const x0 = Math.floor(Math.min(0, b[0])),
    y0 = Math.floor(Math.min(0, b[1])),
    x1 = Math.ceil(Math.max(nat[0], b[2])),
    y1 = Math.ceil(Math.max(nat[1], b[3]));
  const size: [number, number] = [Math.max(1, x1 - x0), Math.max(1, y1 - y0)];
  // keep the canvas within what the graphics card takes
  const rr = Math.min(r, 8192 / Math.max(size[0], size[1]));
  const off: [number, number] = [x0, y0];
  const key = JSON.stringify([rr, s, anims.map((a) => [a.basis, a.shape, a.random, a.seed, a.step]), vals.map((x) => x.v), path, off, size]);
  const canvas = cachedCanvas(`${slot}#text`, key, size[0] * rr, size[1] * rr, (g) => drawPlaced(g, s, placed, rr, off, nat, !!path));
  return { canvas, off, size };
}

const activeMasks = (l: Layer) => (l.masks ?? []).filter((m) => m.mode !== "none");

/**
 * The combined masks of a layer as an alpha picture `w`×`h` covering the layer's `nat` size (null: no masks).
 * Masks are combined top to bottom: Add puts its area in, Subtract takes it out, Intersect keeps only the overlap,
 * Difference keeps what only one of them covers. A list that starts with Subtract starts from the whole layer.
 */
function maskCanvas(slot: string, c: Comp, l: Layer, nat: [number, number], k: number, w: number, h: number, off: [number, number] = [0, 0]): HTMLCanvasElement | null {
  const masks = activeMasks(l);
  if (!masks.length) return null;
  const mv = (m: Mask, key: "path" | "feather" | "opacity" | "expansion") => propValue(m[key], k, m[key].v, c, l, `mask:${m.id}:${key}`);
  const vals = masks.map((m) => [mv(m, "path"), mv(m, "feather")[0], mv(m, "opacity")[0], mv(m, "expansion")[0]] as const);
  const key = JSON.stringify([w, h, nat, off, masks.map((m) => [m.mode, m.inverted]), vals]);
  return cachedCanvas(`${slot}#mask`, key, w, h, (g) => {
    const sx = w / nat[0],
      sy = h / nat[1];
    const one = document.createElement("canvas");
    one.width = w;
    one.height = h;
    const o = one.getContext("2d")!;
    if (masks[0].mode === "subtract") {
      g.fillStyle = "#fff";
      g.fillRect(0, 0, w, h);
    }
    masks.forEach((m: Mask, i) => {
      const [path, feather, opacity, expansion] = vals[i];
      o.setTransform(1, 0, 0, 1, 0, 0);
      o.globalCompositeOperation = "source-over";
      o.clearRect(0, 0, w, h);
      o.filter = feather > 0.05 ? `blur(${(feather / 2) * Math.min(sx, sy)}px)` : "none";
      const p = new Path2D();
      tracePath(p, path, true);
      o.setTransform(sx, 0, 0, sy, -off[0] * sx, -off[1] * sy);
      o.fillStyle = "#fff";
      o.strokeStyle = "#fff";
      o.lineJoin = "round";
      o.fill(p);
      if (Math.abs(expansion) > 0.05) {
        o.lineWidth = Math.abs(expansion) * 2;
        if (expansion < 0) o.globalCompositeOperation = "destination-out";
        o.stroke(p);
        o.globalCompositeOperation = "source-over";
      }
      if (m.inverted) {
        o.setTransform(1, 0, 0, 1, 0, 0);
        o.filter = "none";
        o.globalCompositeOperation = "xor";
        o.fillRect(0, 0, w, h);
        o.globalCompositeOperation = "source-over";
      }
      o.filter = "none";
      g.globalAlpha = Math.max(0, Math.min(1, opacity / 100));
      g.globalCompositeOperation = i === 0 && m.mode !== "subtract" ? "source-over" : ({ add: "source-over", subtract: "destination-out", intersect: "destination-in", difference: "xor", none: "source-over" } as const)[m.mode];
      g.drawImage(one, 0, 0);
      g.globalAlpha = 1;
      g.globalCompositeOperation = "source-over";
    });
  });
}

// ------------------------------------------------------------ masks and mattes on the GPU

const COMB_VS = `#version 300 es
layout(location = 0) in vec2 a_pos;
out vec2 v_uv;
void main() { v_uv = a_pos; gl_Position = vec4(a_pos * 2.0 - 1.0, 0.0, 1.0); }`;

// out = layer × (mask alpha | matte alpha | matte luminance), premultiplied, rows bottom-up
const COMB_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_src;
uniform int u_srcFlip;    // 1: rows top first (an uploaded canvas)
uniform int u_srcPremul;
uniform sampler2D u_m;
uniform int u_mFlip;
uniform int u_mode;       // 0 copy, 1 mask alpha, 2 alpha matte, 3 inverted alpha, 4 luma matte, 5 inverted luma
uniform float u_gain;     // 1, or the weight of one motion blur sample
out vec4 o;
void main() {
  vec4 c = texture(u_src, u_srcFlip == 1 ? vec2(v_uv.x, 1.0 - v_uv.y) : v_uv);
  if (u_srcPremul == 0) c.rgb *= c.a;
  float f = 1.0;
  if (u_mode > 0) {
    vec4 m = texture(u_m, u_mFlip == 1 ? vec2(v_uv.x, 1.0 - v_uv.y) : v_uv);
    // a matte from an offscreen target is premultiplied: its luminance is already 0 where it is see-through
    float l = dot(m.rgb, vec3(0.2126, 0.7152, 0.0722));
    if (u_mode == 1 || u_mode == 2) f = m.a;
    else if (u_mode == 3) f = 1.0 - m.a;
    else if (u_mode == 4) f = l;
    else f = 1.0 - l;
  }
  o = c * clamp(f, 0.0, 1.0) * u_gain;
}`;

interface Slot {
  fb: WebGLFramebuffer;
  tex: WebGLTexture;
  w: number;
  h: number;
  /** half floats: motion blur sums many faint samples */
  float: boolean;
}

/** Masks and mattes for one GL context: a small program and a stack of render targets. */
class Comb {
  private prog: WebGLProgram;
  private vao: WebGLVertexArrayObject;
  private slots: Slot[] = [];
  private top = 0;
  private uploads = new WeakMap<object, WebGLTexture>();
  private loc = new Map<string, WebGLUniformLocation | null>();
  constructor(readonly gl: WebGL2RenderingContext) {
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? "shader");
      return s;
    };
    const p = gl.createProgram()!;
    gl.attachShader(p, sh(gl.VERTEX_SHADER, COMB_VS));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, COMB_FS));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? "link");
    this.prog = p;
    this.vao = gl.createVertexArray()!;
    gl.bindVertexArray(this.vao);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
  }
  private u(n: string) {
    if (!this.loc.has(n)) this.loc.set(n, this.gl.getUniformLocation(this.prog, n));
    return this.loc.get(n)!;
  }
  private texture(): WebGLTexture {
    const gl = this.gl;
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }
  /** A canvas or picture on the GPU (uploaded again every time: its pixels may have changed). */
  upload(src: TexImageSource): WebGLTexture {
    const gl = this.gl;
    let t = this.uploads.get(src as object);
    if (!t) {
      t = this.texture();
      this.uploads.set(src as object, t);
    }
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
    return t;
  }
  /** Takes a render target `w`×`h` from the stack; give() returns the latest one. */
  private take(w: number, h: number, float = false): Slot {
    const gl = this.gl;
    let s = this.slots[this.top];
    if (!s) {
      s = { fb: gl.createFramebuffer()!, tex: this.texture(), w: 0, h: 0, float: false };
      this.slots[this.top] = s;
    }
    this.top++;
    if (s.w !== w || s.h !== h || s.float !== float) {
      gl.bindTexture(gl.TEXTURE_2D, s.tex);
      if (float) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
      else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      s.float = float;
      gl.bindFramebuffer(gl.FRAMEBUFFER, s.fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, s.tex, 0);
      s.w = w;
      s.h = h;
    }
    return s;
  }
  give() {
    this.top = Math.max(0, this.top - 1);
  }
  /** A render target off the stack, for the motion blur sum (give() it back). */
  takeSlot(w: number, h: number, float: boolean): Slot {
    return this.take(w, h, float);
  }
  /** Draws a premultiplied, bottom-up texture times `gain` into the bound target with the current blending. */
  drawCopy(tex: WebGLTexture, gain: number) {
    const gl = this.gl;
    gl.useProgram(this.prog);
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(this.u("u_src"), 0);
    gl.uniform1i(this.u("u_srcFlip"), 0);
    gl.uniform1i(this.u("u_srcPremul"), 1);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(this.u("u_m"), 1);
    gl.uniform1i(this.u("u_mFlip"), 0);
    gl.uniform1i(this.u("u_mode"), 0);
    gl.uniform1f(this.u("u_gain"), gain);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindVertexArray(null);
  }
  reset() {
    this.top = 0;
  }
  /**
   * Draws `src` (flipped: rows top first) times the mask or matte `m` into a new target and returns it as a
   * premultiplied, bottom-up texture the renderer draws like a nested frame. The caller give()s it back after use.
   */
  run(src: { tex: WebGLTexture; w: number; h: number; flip: boolean; premul: boolean }, m: { tex: WebGLTexture; flip: boolean } | null, mode: number): GLTex {
    const gl = this.gl;
    const prevFb = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    const vp = gl.getParameter(gl.VIEWPORT) as Int32Array;
    const scissor = gl.isEnabled(gl.SCISSOR_TEST);
    const s = this.take(src.w, src.h);
    gl.bindFramebuffer(gl.FRAMEBUFFER, s.fb);
    gl.viewport(0, 0, src.w, src.h);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.BLEND);
    gl.useProgram(this.prog);
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, src.tex);
    gl.uniform1i(this.u("u_src"), 0);
    gl.uniform1i(this.u("u_srcFlip"), src.flip ? 1 : 0);
    gl.uniform1i(this.u("u_srcPremul"), src.premul ? 1 : 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, m ? m.tex : src.tex);
    gl.uniform1i(this.u("u_m"), 1);
    gl.uniform1i(this.u("u_mFlip"), m?.flip ? 1 : 0);
    gl.uniform1i(this.u("u_mode"), m ? mode : 0);
    gl.uniform1f(this.u("u_gain"), 1);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindVertexArray(null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, prevFb);
    gl.viewport(vp[0], vp[1], vp[2], vp[3]);
    if (scissor) gl.enable(gl.SCISSOR_TEST);
    gl.enable(gl.BLEND);
    return { glTex: s.tex, w: src.w, h: src.h, rect: [0, 0, src.w, src.h], premul: true };
  }
}

/** Half-float targets can be drawn into (WebGL 2 needs an extension for that). */
const floatOk = new WeakMap<WebGL2RenderingContext, boolean>();

/**
 * Motion blur: the average of `n` pictures (each drawn by `frames` into an offscreen target, then added here at
 * 1/n). Returns the sum as a premultiplied picture; the caller give()s it back.
 */
function accumulate(comb: Comb, frames: () => Iterable<GLTex>, n: number): GLTex | null {
  const gl = comb.gl;
  if (!floatOk.has(gl)) floatOk.set(gl, !!gl.getExtension("EXT_color_buffer_float"));
  let acc: Slot | null = null;
  for (const f of frames()) {
    const prevFb = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    const vp = gl.getParameter(gl.VIEWPORT) as Int32Array;
    const scissor = gl.isEnabled(gl.SCISSOR_TEST);
    const blendOn = gl.isEnabled(gl.BLEND);
    const bf = [gl.BLEND_SRC_RGB, gl.BLEND_DST_RGB, gl.BLEND_SRC_ALPHA, gl.BLEND_DST_ALPHA].map((q) => gl.getParameter(q) as number);
    if (!acc) {
      acc = comb.takeSlot(f.w, f.h, floatOk.get(gl)!);
      gl.bindFramebuffer(gl.FRAMEBUFFER, acc.fb);
      const cc = gl.getParameter(gl.COLOR_CLEAR_VALUE) as Float32Array;
      gl.clearColor(0, 0, 0, 0);
      gl.disable(gl.SCISSOR_TEST);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.clearColor(cc[0], cc[1], cc[2], cc[3]);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, acc.fb);
    gl.viewport(0, 0, acc.w, acc.h);
    gl.disable(gl.SCISSOR_TEST);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ONE, gl.ONE);
    comb.drawCopy(f.glTex, 1 / n);
    gl.blendFuncSeparate(bf[0], bf[1], bf[2], bf[3]);
    if (!blendOn) gl.disable(gl.BLEND);
    gl.bindFramebuffer(gl.FRAMEBUFFER, prevFb);
    gl.viewport(vp[0], vp[1], vp[2], vp[3]);
    if (scissor) gl.enable(gl.SCISSOR_TEST);
  }
  return acc ? { glTex: acc.tex, w: acc.w, h: acc.h, rect: [0, 0, acc.w, acc.h], premul: true } : null;
}

const combs = new WeakMap<GLRenderer, Comb>();
function combFor(g: GLRenderer): Comb {
  let c = combs.get(g);
  if (!c) {
    c = new Comb(g.gl);
    combs.set(g, c);
  }
  return c;
}

const runners = new WeakMap<GLRenderer, MfxRunner>();
function runnerFor(g: GLRenderer): MfxRunner {
  let r = runners.get(g);
  if (!r) runners.set(g, (r = new MfxRunner(g.gl)));
  return r;
}
const planes = new WeakMap<GLRenderer, PlaneRunner>();
function planeRunner(g: GLRenderer): PlaneRunner {
  let r = planes.get(g);
  if (!r) planes.set(g, (r = new PlaneRunner(g.gl)));
  return r;
}

/**
 * The Graphics effects (generators, distortions) of a layer run on its picture `src`, `size` layer pixels big.
 * Returns the new picture and how many render targets to give back after drawing it.
 */
function withMfx(g: GLRenderer, comb: Comb, src: GLTex | { tex: WebGLTexture; w: number; h: number; flip: boolean; premul: boolean }, size: [number, number], mf: (ResolvedFx & { sim?: SimIn })[], k: number): { pic: GLTex; taken: number } {
  const base = "glTex" in src ? { tex: src.glTex, w: src.w, h: src.h, flip: false, premul: !!src.premul } : src;
  const r = runnerFor(g).run(comb, base, size, mf, k);
  return { pic: { glTex: r.out.tex, w: r.out.w, h: r.out.h, rect: [0, 0, r.out.w, r.out.h], premul: true }, taken: r.taken };
}

// ------------------------------------------------------------ drawing

export interface DrawOpts {
  /** vector layers are drawn at this many canvas pixels per composition pixel (1 for files) */
  ratio: number;
  /** footage frames of this size (0: full) */
  maxW: number;
  /** the composition's background is drawn (the outermost one, unless it is rendered see-through) */
  bg: boolean;
}

/** The layer below a track matte uses the one above it: that one is not drawn itself. */
export const isMatteSource = (c: Comp, i: number) => !!c.layers[i + 1]?.matte;

/** A layer with a picture of its own that shows at `t` (nulls, cameras and lights have none). */
const drawn = (l: Layer, t: number, anySolo: boolean) =>
  !l.hidden && (!anySolo || !!l.solo) && l.kind !== "null" && l.kind !== "camera" && l.kind !== "light" && layerOn(l, t);

/**
 * Draws composition `c` at its time `t` into the renderer's current target (a canvas view or an offscreen frame),
 * bottom layer first. `chain`: the nested layers above, for footage keys; `depth`: nesting level.
 */
export function drawComp(g: GLRenderer, c: Comp, t: number, o: DrawOpts, chain = "", depth = 0) {
  const W = c.width,
    H = c.height;
  if (o.bg && depth === 0) g.drawLayer(null, c.bg, [W, H], { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }, 1, [], NO_TX, false, [W, H]);
  const anySolo = c.layers.some((l) => l.solo && !l.hidden);
  const comb = combFor(g);
  for (let i = c.layers.length - 1; i >= 0; i--) {
    const l = c.layers[i];
    if (!drawn(l, t, anySolo) || isMatteSource(c, i)) continue;
    const matteLayer = l.matte ? c.layers[i - 1] : undefined;
    if (!matteLayer && is3D(l)) {
      // 3D layers next to each other are drawn together, farthest first, and throw shadows on each other;
      // a 2D layer, a track matte or the end of the list ends the run
      const run: Layer[] = [];
      let j = i;
      for (; j >= 0; j--) {
        const q = c.layers[j];
        if (!drawn(q, t, anySolo)) continue;
        if (!is3D(q) || q.matte || isMatteSource(c, j)) break;
        run.push(q);
      }
      draw3DRun(g, c, run, t, o, chain, depth);
      i = j + 1;
      continue;
    }
    if (!matteLayer) {
      drawBlurred(g, c, l, t, o, chain, depth, (l.blend ?? "normal") as BlendMode);
      continue;
    }
    // track matte: the matte layer and this one each on their own, then this one times the matte
    g.beginOffscreen(W, H);
    if (layerOn(matteLayer, t) && matteLayer.kind !== "null") drawBlurred(g, c, matteLayer, t, { ...o, bg: false }, chain, depth, "normal");
    const mt = g.endOffscreen();
    const keep = comb.run({ tex: mt.glTex, w: mt.w, h: mt.h, flip: false, premul: true }, null, 0);
    g.beginOffscreen(W, H);
    drawBlurred(g, c, l, t, { ...o, bg: false }, chain, depth, "normal");
    const lt = g.endOffscreen();
    const mode = { alpha: 2, alphaInv: 3, luma: 4, lumaInv: 5 }[l.matte!];
    const out = comb.run({ tex: lt.glTex, w: lt.w, h: lt.h, flip: false, premul: true }, { tex: keep.glTex, flip: false }, mode);
    g.drawLayer(out, null, [W, H], { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }, 1, [], NO_TX, false, [W, H], (l.blend ?? "normal") as BlendMode);
    comb.give();
    comb.give();
  }
}

/** The moments a frame's shutter is open for, when the layer is drawn with motion blur (else null). */
export function shutterTimes(c: Comp, l: Layer, t: number): number[] | null {
  const mb = c.mb;
  if (!mb?.on || !l.mb || l.kind === "adjust" || l.kind === "null") return null;
  const n = Math.max(2, Math.min(64, Math.round(mb.samples || 16)));
  const fr = 1 / c.fps;
  const ang = Math.max(0, Math.min(720, mb.angle ?? 180)) / 360,
    ph = (mb.phase ?? -90) / 360;
  if (ang <= 0) return null;
  return Array.from({ length: n }, (_, i) => t + (ph + ang * ((i + 0.5) / n)) * fr);
}

const sameM = (a: M2, b: M2) => Math.abs(a.a - b.a) + Math.abs(a.b - b.b) + Math.abs(a.c - b.c) + Math.abs(a.d - b.d) + Math.abs(a.e - b.e) + Math.abs(a.f - b.f) < 1e-4;

/**
 * Draws a layer with motion blur when it has it on: the average of the layer drawn at moments across the open
 * shutter (its transform and a shape layer's shapes move; footage, nested compositions and effects stay at the frame).
 * A layer that does not move during the shutter is drawn once.
 */
function drawBlurred(g: GLRenderer, c: Comp, l: Layer, t: number, o: DrawOpts, chain: string, depth: number, blend: BlendMode) {
  // a 3D layer blurs its plane's movement itself
  const times = is3D(l) ? null : shutterTimes(c, l, t);
  if (times) {
    const first = times[0],
      last = times[times.length - 1];
    let moves = !sameM(layerMatrix(c, l, first), layerMatrix(c, l, last)) || !sameM(layerMatrix(c, l, first), layerMatrix(c, l, t));
    if (!moves && l.kind === "shape") {
      const sv = (ts: number) => JSON.stringify((l.shapes ?? []).map((s) => shapeValues(s, layerLocal(l, ts), c, l)));
      moves = sv(first) !== sv(last);
    }
    if (moves) {
      const comb = combFor(g);
      const W = c.width,
        H = c.height;
      const sum = accumulate(
        comb,
        function* () {
          for (const ts of times) {
            g.beginOffscreen(W, H);
            drawLayer(g, c, l, t, { ...o, bg: false }, chain, depth, "normal", ts);
            yield g.endOffscreen();
          }
        },
        times.length,
      );
      if (sum) {
        g.drawLayer(sum, null, [W, H], IDENT, 1, [], NO_TX, false, [W, H], blend);
        comb.give();
      }
      return;
    }
  }
  drawLayer(g, c, l, t, o, chain, depth, blend);
}

/** A layer's picture, ready to draw: what gl.ts' drawLayer takes, and how many render targets to give back after. */
interface Pic {
  src: TexImageSource | GLTex | null;
  solid: string | null;
  dynamic: boolean;
  /** the layer pixels the picture covers (animated text reaches past the layer's own box), from `off` */
  drawNat: [number, number];
  drawM: M2;
  off: [number, number];
  /** the editor's effects still to apply (the Graphics ones are done) */
  fx: ResolvedFx[];
  took: number;
  opacity: number;
}

/**
 * Makes a layer's picture: its contents, masks and Graphics effects. `xt`: the moment its transform (and shapes) are
 * taken from, other than `t` for a motion blur sample. Null: nothing to draw.
 */
function picture(g: GLRenderer, c: Comp, l: Layer, t: number, o: DrawOpts, chain: string, depth: number, xt: number): Pic | null {
  const k = layerLocal(l, t);
  const fx = layerFx(l, t, c);
  const x = xfAt(l, xt, naturalOf(c, l), c);
  if (x.opacity <= 0) return null;
  const comb = combFor(g);
  const masked = activeMasks(l).length > 0;
  const slot = chain + l.id;

  const pin = particleInputs(g, c, l, t, fx, o, chain, depth);

  const m = layerMatrix(c, l, xt, fx);
  const nat = naturalOf(c, l);
  // canvas pixels a layer pixel for vector layers: the view's scale times the layer's own (crisp when scaled up)
  const sc = Math.max(Math.hypot(m.a, m.b), Math.hypot(m.c, m.d));
  const vr = Math.min(4, Math.max(0.05, Math.ceil(o.ratio * sc * 8) / 8));

  let src: TexImageSource | GLTex | null = null;
  let solid: string | null = null;
  let dynamic = false;
  // animated text covers more than the plain text's box: its canvas and where it sits
  let drawNat = nat,
    drawM = m,
    off: [number, number] = [0, 0];
  switch (l.kind) {
    case "solid":
      solid = l.color ?? "#ffffff";
      break;
    case "text": {
      if (!l.text) break;
      const at = animatedText(slot, c, l, layerLocal(l, xt), vr);
      if (at) {
        src = at.canvas;
        off = at.off;
        drawNat = at.size;
        drawM = mul(m, { a: 1, b: 0, c: 0, d: 1, e: off[0], f: off[1] });
      } else src = renderText(l.text, vr).canvas;
      break;
    }
    case "shape":
      src = shapeCanvas(slot, c, l, nat, layerLocal(l, xt), vr);
      break;
    case "footage": {
      const f = frames.get(`${slot}@${o.maxW}`);
      if (f) {
        src = f.canvas;
        dynamic = true;
      } else solid = "#202020";
      break;
    }
    case "comp": {
      const sub = compById(l.compId);
      if (!sub || depth + 1 >= MAX_DEPTH || sub.id === c.id) return null;
      g.beginOffscreen(sub.width, sub.height);
      drawComp(g, sub, sourceTime(l, t, c), { ...o, bg: false }, `${slot}/`, depth + 1);
      src = g.endOffscreen();
      break;
    }
    default:
      return null;
  }

  let took = pin.took;
  // generators and distortions need the picture as a texture, a solid's too
  const mf = fx.filter((f) => isMfx(f.type)).map((f) => (f.id && pin.sims.has(f.id) ? { ...f, sim: pin.sims.get(f.id) } : f));
  if (masked || mf.length) {
    // the layer's picture (a solid: a plain canvas of its colour) times its masks
    let base: { tex: WebGLTexture; w: number; h: number; flip: boolean; premul: boolean };
    if (src && "glTex" in src) base = { tex: src.glTex, w: src.w, h: src.h, flip: false, premul: !!src.premul };
    else {
      const pic = src ?? cachedCanvas(`${slot}#solid`, `${solid}|${nat}|${vr}`, nat[0] * Math.min(1, vr), nat[1] * Math.min(1, vr), (q) => ((q.fillStyle = solid ?? "#202020"), q.fillRect(0, 0, q.canvas.width, q.canvas.height)));
      const w = (pic as HTMLCanvasElement).width,
        h = (pic as HTMLCanvasElement).height;
      base = { tex: comb.upload(pic), w, h, flip: true, premul: false };
    }
    const mc = masked ? maskCanvas(slot, c, l, drawNat, k, base.w, base.h, off) : null;
    if (mc) {
      src = comb.run(base, { tex: comb.upload(mc), flip: true }, 1);
      solid = null;
      took++;
    }
    if (mf.length) {
      const r = withMfx(g, comb, mc ? (src as GLTex) : base, drawNat, mf, k);
      src = r.pic;
      solid = null;
      took += r.taken;
    }
  }
  return { src, solid, dynamic, drawNat, drawM, off, fx: mf.length ? fx.filter((f) => !isMfx(f.type)) : fx, took, opacity: x.opacity };
}

/**
 * Draws one layer: its picture, masks, effects, transform (with parents), opacity and blend mode. `xt`: the moment
 * its transform (and shapes) are taken from, other than `t` for a motion blur sample.
 */
function drawLayer(g: GLRenderer, c: Comp, l: Layer, t: number, o: DrawOpts, chain: string, depth: number, blend: BlendMode, xt = t) {
  const W = c.width,
    H = c.height;
  const comb = combFor(g);

  if (l.kind === "adjust") {
    // what is below, with this layer's effects; its masks keep the effects to their area
    const k = layerLocal(l, t);
    const fx = layerFx(l, t, c);
    const x = xfAt(l, xt, naturalOf(c, l), c);
    const masked = activeMasks(l).length > 0;
    if (x.opacity <= 0 || (!fx.length && !masked)) return;
    const pin = particleInputs(g, c, l, t, fx, o, chain, depth);
    const snap = g.snapshot(W, H);
    let src: GLTex = snap;
    // generators and distortions first, then the masks keep the change to their area
    const mf = fx.filter((f) => isMfx(f.type)).map((f) => (f.id && pin.sims.has(f.id) ? { ...f, sim: pin.sims.get(f.id) } : f));
    let taken = pin.took;
    if (mf.length) {
      const r = withMfx(g, comb, snap, [W, H], mf, k);
      src = r.pic;
      taken += r.taken;
    }
    const mc = masked ? maskCanvas(chain + l.id, c, l, [W, H], k, Math.min(snap.w, 2048), Math.min(snap.h, 2048)) : null;
    if (mc) (src = comb.run({ tex: src.glTex, w: src.w, h: src.h, flip: false, premul: !!src.premul }, { tex: comb.upload(mc), flip: true }, 1)), taken++;
    g.drawLayer(src, null, [W, H], IDENT, x.opacity, fx.filter((f) => !isMfx(f.type)), NO_TX, false, [W, H], blend);
    for (let i = 0; i < taken; i++) comb.give();
    return;
  }

  if (is3D(l)) {
    // a 3D layer on its own (one with a track matte): lit, without other layers' shadows
    const f = flat3D(g, c, l, t, o, chain, depth);
    if (!f) return;
    draw3D(g, c, l, t, f, [], blend);
    comb.give();
    return;
  }

  const p = picture(g, c, l, t, o, chain, depth, xt);
  if (!p) return;
  g.drawLayer(p.src, p.solid, p.drawNat, p.drawM, p.opacity, p.fx, NO_TX, p.dynamic, [W, H], blend);
  for (let i = 0; i < p.took; i++) comb.give();
}

// ------------------------------------------------------------ 3D layers

/** A 3D layer's flat picture on the GPU (one render target, to give back), the layer pixels it covers. */
interface Flat {
  tex: GLTex;
  rect: [number, number, number, number];
}

const natFn = (c: Comp) => (q: Layer) => naturalOf(c, q);

/**
 * A 3D layer's picture drawn flat, with all its effects, at the resolution it is seen at (and blurred for the
 * camera's depth of field). It stays in a render target until the caller gives it back.
 */
function flat3D(g: GLRenderer, c: Comp, l: Layer, t: number, o: DrawOpts, chain: string, depth: number): Flat | null {
  const comb = combFor(g);
  const p = picture(g, c, l, t, o, chain, depth, t);
  if (!p) return null;
  let src = p.src;
  let took = p.took;
  // a nested composition's frame is in the very target the flat picture is drawn into next: copy it out first
  if (src && "glTex" in src && l.kind === "comp" && took === 0) {
    src = comb.run({ tex: src.glTex, w: src.w, h: src.h, flip: false, premul: !!src.premul }, null, 0);
    took++;
  }
  const rect: [number, number, number, number] = [p.off[0], p.off[1], p.drawNat[0], p.drawNat[1]];
  const cam = cameraAt(c, t, natFn(c));
  const pl = planeOf(c, l, t, natFn(c), rect);
  const seen = screenScale(cam, pl);
  const k = Math.min(4, Math.max(0.05, o.ratio * seen));
  // depth of field: one blur for the layer, from how far its middle is from the focus
  const mid: [number, number, number] = [pl.O[0] + (pl.U[0] + pl.V[0]) / 2, pl.O[1] + (pl.U[1] + pl.V[1]) / 2, pl.O[2] + (pl.U[2] + pl.V[2]) / 2];
  const blur = cocAt(cam, mid) / 2 / Math.max(1e-6, seen);
  g.beginOffscreen(p.drawNat[0], p.drawNat[1], k);
  g.drawLayer(src, p.solid, p.drawNat, IDENT, 1, p.fx, blur > 0.05 ? { ...NO_TX, blur } : NO_TX, p.dynamic, p.drawNat, "normal");
  const out = g.endOffscreen();
  for (let i = 0; i < took; i++) comb.give();
  return { tex: comb.run({ tex: out.glTex, w: out.w, h: out.h, flip: false, premul: true }, null, 0), rect };
}

/** Draws a 3D layer's flat picture on its plane at `t` (with motion blur across the shutter when it moves). */
function draw3D(g: GLRenderer, c: Comp, l: Layer, t: number, f: Flat, casters: Caster[], blend: BlendMode) {
  const W = c.width,
    H = c.height;
  const nf = natFn(c);
  const opacity = xfAt(l, t, naturalOf(c, l), c).opacity;
  if (opacity <= 0 || l.casts === "only") return;
  const mat = materialOf(c, l, t);
  const at = (ts: number): GLTex => {
    const cam = cameraAt(c, ts, nf);
    const lights = lightsAt(c, ts, nf);
    g.beginOffscreen(W, H);
    planeRunner(g).draw({
      cam,
      tex: f.tex.glTex,
      pl: planeOf(c, l, ts, nf, f.rect),
      lit: lights.any && !l.noLights,
      ambient: lights.ambient,
      lights: lights.list,
      mat,
      takeShadows: !l.noShadows,
      casters,
    });
    return g.endOffscreen();
  };
  const times = shutterTimes(c, l, t);
  if (times && moves3D(c, l, f, times, t)) {
    const comb = combFor(g);
    const sum = accumulate(
      comb,
      function* () {
        for (const ts of times) yield at(ts);
      },
      times.length,
    );
    if (sum) {
      g.drawLayer(sum, null, [W, H], IDENT, opacity, [], NO_TX, false, [W, H], blend);
      comb.give();
    }
    return;
  }
  g.drawLayer(at(t), null, [W, H], IDENT, opacity, [], NO_TX, false, [W, H], blend);
}

/** Whether a 3D layer is seen moving while the shutter is open (it or the camera moves). */
function moves3D(c: Comp, l: Layer, f: Flat, times: number[], t: number): boolean {
  const nf = natFn(c);
  const seen = (ts: number) => corners(cameraAt(c, ts, nf), planeOf(c, l, ts, nf, f.rect)).flat();
  const a = seen(times[0]),
    b = seen(times[times.length - 1]),
    m = seen(t);
  const diff = (p: (number | null)[], q: (number | null)[]) => p.some((v, i) => v === null || q[i] === null || Math.abs((v as number) - (q[i] as number)) > 0.05);
  return diff(a, b) || diff(a, m);
}

/** A run of 3D layers: their flat pictures first (they throw shadows on each other), then each one, farthest first. */
function draw3DRun(g: GLRenderer, c: Comp, run: Layer[], t: number, o: DrawOpts, chain: string, depth: number) {
  const comb = combFor(g);
  const nf = natFn(c);
  const cam: Cam = cameraAt(c, t, nf);
  const items: { l: Layer; f: Flat; pl: Plane; z: number }[] = [];
  for (const l of run) {
    const f = flat3D(g, c, l, t, o, chain, depth);
    if (!f) continue;
    const pl = planeOf(c, l, t, nf, f.rect);
    const mid: [number, number, number] = [pl.O[0] + (pl.U[0] + pl.V[0]) / 2, pl.O[1] + (pl.U[1] + pl.V[1]) / 2, pl.O[2] + (pl.U[2] + pl.V[2]) / 2];
    items.push({ l, f, pl, z: depthOf(cam, mid) });
  }
  // the farthest first; layers at the same depth keep the timeline's order (lower ones first)
  const order = items.map((it, i) => ({ it, i })).sort((a, b) => b.it.z - a.it.z || a.i - b.i);
  const lights = lightsAt(c, t, nf);
  const shadowsOn = lights.list.some((x) => x.shadows);
  for (const { it } of order) {
    const casters: Caster[] = shadowsOn && !it.l.noShadows ? items.filter((q) => q !== it && q.l.casts).map((q) => ({ tex: q.f.tex.glTex, pl: q.pl })) : [];
    draw3D(g, c, it.l, t, it.f, casters, (it.l.blend ?? "normal") as BlendMode);
  }
  for (let i = 0; i < items.length; i++) comb.give();
}

// expressions see layer sizes and matrices through these (expr.ts does not import this file)
setNaturalSize(naturalOf);
setWorldOf((c, l, t) => layerMatrix(c, l, t));

/** Starts a frame: the stack of mask and matte targets is empty again (after an error midway, too). */
export function beginFrame(g: GLRenderer) {
  combFor(g).reset();
}
