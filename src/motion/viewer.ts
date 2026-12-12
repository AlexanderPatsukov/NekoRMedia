// The Graphics tab's composition viewer: the picture (gl.ts through render.ts) and, over it, the handles: the
// selected layers' boxes (move, scale from a side or corner, turn outside a corner), anchor points, mask and shape
// outlines with their points and bezier handles, and the tools that draw (rectangle, ellipse, star, polygon, pen,
// text). Wheel zooms around the pointer, the hand tool or the middle button or Space pans.
import { GLRenderer } from "../gl";
import { getLang, t } from "../i18n";
import { askName, h, toast } from "../ui";
import { tangents } from "./curves";
import { mfxDef, newMfx } from "./mfx";
import { uid, type Effect } from "../model";
import { bend, bentPoint, pinKey, pinsOf, restPoint, writePins, type PinInfo, type PinKind } from "./puppet";
import { meshOf, pinsNow } from "./puppetgl";
import { particleShown } from "./particles";
import { buildShapes, drawnBounds, drawnPoints, type Drawn } from "./shapeops";
import { ensure, propOf, putKey, setValue } from "./keys";
import {
  apply,
  ellipsePath,
  evalAt,
  flatten,
  insidePolygon,
  invert,
  is3D,
  isSpace,
  mul,
  layerLocal,
  layerOn,
  newMask,
  prop,
  propValue,
  newShape,
  pathBounds,
  rectPath,
  shapeLayer,
  shapePath,
  shapeValues,
  starPath,
  textLayer,
  vtxCount,
  xfAt,
  type Comp,
  type Layer,
  type M2,
  type PathData,
} from "./model";
import { beginFrame, drawComp, framesReady, layerMatrix, naturalOf, prepare } from "./render";
import { cameraAt, corners, dir, local4, planeOf, project, pt, screenMove, unproject, world4, type V3 } from "./three";
import { begin, M, changed, comp, commit, edit, layerById, onChange, primary, selLayers, selectLayer, setTime, type Tool } from "./state";
import { rotoBrush } from "./tracker";
import type { RotoStroke } from "./track";

interface View {
  s: number;
  ox: number;
  oy: number;
  cw: number;
  ch: number;
}

let wrap: HTMLElement;
let glCanvas: HTMLCanvasElement;
let over: HTMLCanvasElement;
let ctx: CanvasRenderingContext2D;
let gl: GLRenderer | null = null;
let view: View = { s: 1, ox: 0, oy: 0, cw: 1, ch: 1 };
/** "fit", or a fixed zoom (canvas pixels per composition pixel) */
let zoom: "fit" | number = "fit";
const pan = { x: 0, y: 0 };
let spaceDown = false;
/** what the pen is drawing: the outline being added to */
let penTarget: { layer: string; path: string } | null = null;
/** the rectangle a drawing tool is dragging, in composition pixels */
let rubber: { x0: number; y0: number; x1: number; y1: number } | null = null;
let raf = 0;
let infoEl: HTMLElement;

export const viewZoom = () => view.s;

export function buildViewer(): HTMLElement {
  glCanvas = h("canvas", { class: "mo-gl" });
  over = h("canvas", { class: "mo-over" });
  ctx = over.getContext("2d")!;
  infoEl = h("div", { class: "mo-vinfo" });
  wrap = h("div", { class: "mo-view", tabindex: -1 }, glCanvas, over, infoEl);
  try {
    gl = new GLRenderer(glCanvas);
    gl.onReady = () => requestDraw();
  } catch (e) {
    wrap.append(h("div", { class: "mo-nogl" }, String(e)));
  }
  over.addEventListener("pointerdown", down);
  over.addEventListener("pointermove", hover);
  over.addEventListener("dblclick", dbl);
  over.addEventListener("wheel", wheel, { passive: false });
  new ResizeObserver(() => requestDraw()).observe(wrap);
  for (const p of ["view", "time", "doc", "sel", "tool"] as const) onChange(p, requestDraw);
  return wrap;
}

export function requestDraw() {
  if (raf) return;
  raf = requestAnimationFrame(() => {
    raf = 0;
    draw();
  });
}

export function setZoom(z: "fit" | number) {
  zoom = z;
  if (z === "fit") pan.x = pan.y = 0;
  requestDraw();
}
export const zoomLabel = () => (zoom === "fit" ? t("mo.fit") : `${Math.round(view.s * 100)}%`);

function computeView(c: Comp) {
  const dpr = devicePixelRatio || 1;
  const r = wrap.getBoundingClientRect();
  const cw = Math.max(1, r.width),
    ch = Math.max(1, r.height);
  for (const cv of [glCanvas, over]) {
    if (cv.width !== Math.round(cw * dpr) || cv.height !== Math.round(ch * dpr)) {
      cv.width = Math.round(cw * dpr);
      cv.height = Math.round(ch * dpr);
      cv.style.width = `${cw}px`;
      cv.style.height = `${ch}px`;
    }
  }
  const pad = 24;
  const fit = Math.min((cw - pad * 2) / c.width, (ch - pad * 2) / c.height);
  const s = zoom === "fit" ? fit : zoom;
  view = { s, ox: cw / 2 - (c.width * s) / 2 + pan.x, oy: ch / 2 - (c.height * s) / 2 + pan.y, cw, ch };
}

/** The largest footage size worth decoding for the viewer (sharp at the zoom, never larger than the file). */
const previewW = (c: Comp) => Math.min(c.width, Math.max(320, Math.ceil((c.width * view.s * (devicePixelRatio || 1)) / 256) * 256));

function draw() {
  const c = comp();
  const dpr = devicePixelRatio || 1;
  if (!c) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, over.width, over.height);
    return;
  }
  computeView(c);
  if (gl) {
    try {
      gl.begin({ ...view, dpr }, c.width, c.height, c.transparent ? "#2a2a2a" : c.bg, "#161616");
      beginFrame(gl);
      const maxW = previewW(c);
      drawComp(gl, c, M.time, { ratio: view.s * dpr, maxW, bg: false });
      if (!framesReady(c, M.time, maxW)) {
        const at = M.time;
        void prepare(c, at, maxW).then(() => at === M.time && requestDraw());
      }
    } catch (e) {
      console.error(e);
    }
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, view.cw, view.ch);
  drawOverlay(c);
  infoEl.textContent = zoomLabel();
}

// ------------------------------------------------------------ coordinates

const toScreen = (x: number, y: number): [number, number] => [view.ox + x * view.s, view.oy + y * view.s];
const toComp = (sx: number, sy: number): [number, number] => [(sx - view.ox) / view.s, (sy - view.oy) / view.s];
function local(e: PointerEvent | MouseEvent): [number, number] {
  const r = over.getBoundingClientRect();
  return [e.clientX - r.left, e.clientY - r.top];
}

/** The box a layer is picked and scaled by, in its own pixels: its size, or for shapes the area they cover. */
export function layerBox(c: Comp, l: Layer, time: number): [number, number, number, number] {
  if (l.kind === "shape") {
    let b: [number, number, number, number] | null = null;
    // what is drawn, after the repeaters and other operators
    for (const d of drawnShapes(l, time - l.start)) {
      const pb = drawnBounds([d]);
      if (!pb) continue;
      const sw = d.s.stroke ? ((d.v.strokeWidth?.[0] ?? 0) / 2) * Math.hypot(d.m.a, d.m.b) : 0;
      const q: [number, number, number, number] = [pb[0] - sw, pb[1] - sw, pb[2] + sw, pb[3] + sw];
      b = b ? [Math.min(b[0], q[0]), Math.min(b[1], q[1]), Math.max(b[2], q[2]), Math.max(b[3], q[3])] : q;
    }
    return b ?? [0, 0, 0, 0];
  }
  if (l.kind === "null") return [0, 0, 100, 100];
  const [w, hh] = naturalOf(c, l);
  return [0, 0, w, hh];
}

const matOf = (c: Comp, l: Layer) => layerMatrix(c, l, M.time);
const natFn = (c: Comp) => (q: Layer) => naturalOf(c, q);

/** Where a light is on screen (composition pixels), null behind the camera. */
function lightAt(c: Comp, l: Layer): [number, number] | null {
  const q = project(cameraAt(c, M.time, natFn(c)), pt(world4(c, l, M.time, natFn(c)), 0, 0, 0));
  return q ? [q[0], q[1]] : null;
}

/** A 3D layer's outline as the camera sees it, in screen pixels (null when a corner is behind the camera). */
function screenCorners(c: Comp, l: Layer): [number, number][] | null {
  const b = layerBox(c, l, M.time);
  const cs = corners(cameraAt(c, M.time, natFn(c)), planeOf(c, l, M.time, natFn(c), [b[0], b[1], b[2] - b[0], b[3] - b[1]]));
  return cs.every((q) => q) ? (cs as [number, number][]).map((q) => toScreen(q[0], q[1])) : null;
}

/** A light: a small sun where it is and, picked, a line to where it shines. */
function drawLight(c: Comp, l: Layer, sel: boolean) {
  const at = lightAt(c, l);
  if (!at) return;
  const g = ctx;
  const [x, y] = toScreen(at[0], at[1]);
  g.save();
  g.strokeStyle = sel ? "#ffd84a" : "rgba(255,216,74,0.7)";
  g.lineWidth = 1.2;
  g.beginPath();
  g.arc(x, y, 5, 0, Math.PI * 2);
  for (let i = 0; i < 8; i++) {
    const a = (i * Math.PI) / 4;
    g.moveTo(x + Math.cos(a) * 8, y + Math.sin(a) * 8);
    g.lineTo(x + Math.cos(a) * 11, y + Math.sin(a) * 11);
  }
  g.stroke();
  const type = l.light?.type ?? "point";
  if (sel && (type === "spot" || type === "parallel")) {
    const xp = xfAt(l, M.time, [0, 0], c).poi;
    const parentM = l.parent ? world4(c, layerById(c, l.parent)!, M.time, natFn(c)) : null;
    const wp: V3 = parentM ? pt(parentM, xp[0], xp[1], xp[2] ?? 0) : [xp[0], xp[1], xp[2] ?? 0];
    const q = project(cameraAt(c, M.time, natFn(c)), wp);
    if (q) {
      const [px, py] = toScreen(q[0], q[1]);
      g.setLineDash([4, 3]);
      g.beginPath();
      g.moveTo(x, y);
      g.lineTo(px, py);
      g.stroke();
      g.setLineDash([]);
      g.strokeRect(px - 3, py - 3, 6, 6);
    }
  }
  g.restore();
}

/** A shape layer's shapes as drawn at layer seconds `k` (keyed values, without expressions: quick enough to hover). */
function drawnShapes(l: Layer, k: number): Drawn[] {
  const items = l.shapes ?? [];
  return buildShapes(items, items.map((s) => (s.on ? shapeValues(s, k) : {})), k);
}

/** The topmost layer under a composition point (skipping hidden, locked and absent ones). */
function pick(c: Comp, x: number, y: number): Layer | undefined {
  for (const l of c.layers) {
    if (l.hidden || l.locked || !layerOn(l, M.time)) continue;
    if (l.kind === "camera") continue;
    if (l.kind === "light") {
      const at = lightAt(c, l);
      if (at && Math.hypot(at[0] - x, at[1] - y) * view.s < 12) return l;
      continue;
    }
    if (is3D(l)) {
      // the layer pixel under the pointer, through the camera
      const b = layerBox(c, l, M.time);
      const q = unproject(cameraAt(c, M.time, natFn(c)), planeOf(c, l, M.time, natFn(c), [b[0], b[1], b[2] - b[0], b[3] - b[1]]), x, y);
      if (q && q[0] >= b[0] && q[0] <= b[2] && q[1] >= b[1] && q[1] <= b[3]) return l;
      continue;
    }
    const inv = invert(matOf(c, l));
    if (!inv) continue;
    const [lx, ly] = apply(inv, x, y);
    const b = layerBox(c, l, M.time);
    if (lx >= b[0] && lx <= b[2] && ly >= b[1] && ly <= b[3]) {
      if (l.kind === "shape") {
        // inside one of its outlines, or near a stroke
        const k = M.time - l.start;
        const hit = drawnShapes(l, k).some((d) => {
          const pts = drawnPoints(d, 8);
          return (d.closed && insidePolygon(pts, lx, ly)) || nearLine(pts, lx, ly, Math.max(6 / view.s, (d.v.strokeWidth?.[0] ?? 0) / 2));
        });
        if (!hit) continue;
      }
      return l;
    }
  }
  return undefined;
}

function nearLine(pts: [number, number][], x: number, y: number, r: number) {
  for (let i = 1; i < pts.length; i++) {
    const [ax, ay] = pts[i - 1],
      [bx, by] = pts[i];
    const dx = bx - ax,
      dy = by - ay;
    const u = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / Math.max(1e-9, dx * dx + dy * dy)));
    if (Math.hypot(ax + dx * u - x, ay + dy * u - y) <= r) return true;
  }
  return false;
}

// ------------------------------------------------------------ the outline being edited

/** The prop path of the selected mask or shape outline, with whether it is a path one can edit point by point. */
function partPath(l: Layer): string | null {
  const p = M.part;
  if (!p || p.layer !== l.id) return null;
  if (p.kind === "mask") return `mask:${p.id}:path`;
  const s = l.shapes?.find((x) => x.id === p.id);
  return s?.type === "path" ? `shape:${p.id}:path` : null;
}

function partValue(l: Layer, path: string): PathData {
  const p = propOf(l, path);
  return p ? evalAt(p, M.time - l.start, []) : [];
}

const isClosed = (l: Layer, path: string) => path.startsWith("mask:") || !!l.shapes?.find((s) => path.startsWith(`shape:${s.id}:`))?.closed;

// ------------------------------------------------------------ overlay

const ACCENT = "#4ea0f0";

function drawOverlay(c: Comp) {
  const g = ctx;
  // frame outline
  const [fx0, fy0] = toScreen(0, 0);
  g.strokeStyle = "rgba(255,255,255,0.25)";
  g.lineWidth = 1;
  g.strokeRect(Math.round(fx0) + 0.5, Math.round(fy0) + 0.5, Math.round(c.width * view.s), Math.round(c.height * view.s));
  if (!M.guides) return;
  for (const l of c.layers) {
    if (l.hidden || !layerOn(l, M.time)) continue;
    const sel = M.sel.has(l.id);
    if (l.kind === "light") {
      drawLight(c, l, sel);
      continue;
    }
    if (l.kind === "camera") continue;
    const m = matOf(c, l);
    // nulls are seen only as their square
    if (l.kind === "null" && !sel) quad(m, layerBox(c, l, M.time), "rgba(200,60,60,0.8)", false);
    // masks of the selected layers, in their colours
    if (sel)
      for (const mk of l.masks ?? []) {
        const path = partValue(l, `mask:${mk.id}:path`);
        g.save();
        g.beginPath();
        traceScreen(m, path, true);
        g.strokeStyle = mk.color;
        g.lineWidth = M.part?.id === mk.id ? 1.6 : 1;
        g.stroke();
        g.restore();
      }
  }
  for (const l of selLayers()) {
    if (!layerOn(l, M.time) || l.hidden || l.kind === "camera" || l.kind === "light") continue;
    const m = matOf(c, l);
    const b = layerBox(c, l, M.time);
    const path = partPath(l);
    if (is3D(l)) {
      // its outline as the camera sees it; moved by dragging, turned and scaled by its values
      const sc = screenCorners(c, l);
      if (sc && !path) {
        g.strokeStyle = l.label ?? ACCENT;
        g.lineWidth = 1;
        g.beginPath();
        sc.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
        g.closePath();
        g.stroke();
      }
    } else if (!path) quad(m, b, l.label ?? ACCENT, true);
    // anchor point
    const x = xfAt(l, M.time, naturalOf(c, l), c);
    const [ax, ay] = toScreen(...apply(m, x.anchor[0], x.anchor[1]));
    g.strokeStyle = "#fff";
    g.lineWidth = 1;
    g.beginPath();
    g.arc(ax, ay, 5, 0, Math.PI * 2);
    g.moveTo(ax - 9, ay);
    g.lineTo(ax + 9, ay);
    g.moveTo(ax, ay - 9);
    g.lineTo(ax, ay + 9);
    g.stroke();
    if (path) drawPathHandles(l, m, path);
    else {
      drawMotionPath(c, l);
      drawFxPoints(l, m);
      drawPuppet(c, l, m);
    }
    // the outlines of a shape layer's shapes
    if (l.kind === "shape" && !path)
      for (const d of drawnShapes(l, M.time - l.start)) {
        g.beginPath();
        traceScreen(mul(m, d.m), d.path, d.closed);
        g.strokeStyle = M.part?.id === d.s.id ? "#ffd84a" : "rgba(78,160,240,0.55)";
        g.lineWidth = 1;
        g.stroke();
      }
  }
  for (const l of selLayers()) if (l.trackers?.length && layerOn(l, M.time) && !l.hidden && !partPath(l)) drawTrackers(c, l);
  drawRoto(c);
  if (rubber) {
    const [x0, y0] = toScreen(rubber.x0, rubber.y0);
    const [x1, y1] = toScreen(rubber.x1, rubber.y1);
    g.setLineDash([4, 3]);
    g.strokeStyle = "#fff";
    if (M.tool === "ellipse") {
      g.beginPath();
      g.ellipse((x0 + x1) / 2, (y0 + y1) / 2, Math.abs(x1 - x0) / 2, Math.abs(y1 - y0) / 2, 0, 0, Math.PI * 2);
      g.stroke();
    } else g.strokeRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
    g.setLineDash([]);
  }
}

// ------------------------------------------------------------ effect points

/** The places (layer pixels) of a layer's Graphics effects that are on: each one's property path and value. */
function fxPoints(l: Layer): { path: string; fx: string; at: [number, number] }[] {
  const out: { path: string; fx: string; at: [number, number] }[] = [];
  const k = M.time - l.start;
  for (const e of l.fx) {
    const d = e.on ? mfxDef(e.type) : undefined;
    if (!d) continue;
    const val = (q: string) => {
      const pp = e.params[q];
      return pp ? (evalAt(pp, k, pp.v, `fx:${e.id}:${q}`)[0] ?? 0) : 0;
    };
    for (const p of d.params) {
      const prop = p.point ? e.params[p.key] : undefined;
      if (!prop) continue;
      if (e.type === "m.particles" && !particleShown(p.key, val)) continue;
      const path = `fx:${e.id}:${p.key}`;
      const v = evalAt(prop, k, prop.v, path);
      out.push({ path, fx: e.id, at: [v[0] ?? 0, v[1] ?? 0] });
    }
  }
  return out;
}

/** A particle emitter's area (line, box, disc, ring) and the floor, dashed. */
function drawEmitter(l: Layer, e: Effect, m: M2) {
  const k = M.time - l.start;
  const val = (q: string) => {
    const pp = e.params[q];
    return pp ? evalAt(pp, k, pp.v, `fx:${e.id}:${q}`) : [0, 0];
  };
  const g = ctx;
  const line = (pts: [number, number][], close: boolean) => {
    g.beginPath();
    pts.forEach(([x, y], i) => {
      const [sx, sy] = toScreen(...apply(m, x, y));
      if (i) g.lineTo(sx, sy);
      else g.moveTo(sx, sy);
    });
    if (close) g.closePath();
    g.stroke();
  };
  g.setLineDash([4, 3]);
  const em = Math.round(val("emitter")[0] ?? 0);
  if (em >= 1 && em <= 4) {
    const [px, py] = val("position");
    const [w, hh] = val("esize");
    const a = ((val("erot")[0] ?? 0) * Math.PI) / 180;
    const at = (x: number, y: number): [number, number] => [px + x * Math.cos(a) - y * Math.sin(a), py + x * Math.sin(a) + y * Math.cos(a)];
    if (em === 1) line([at(-w / 2, 0), at(w / 2, 0)], false);
    else if (em === 2) line([at(-w / 2, -hh / 2), at(w / 2, -hh / 2), at(w / 2, hh / 2), at(-w / 2, hh / 2)], true);
    else line(Array.from({ length: 48 }, (_, i) => at((Math.cos((i / 48) * Math.PI * 2) * w) / 2, (Math.sin((i / 48) * Math.PI * 2) * hh) / 2)), true);
  }
  if ((val("floorOn")[0] ?? 0) > 0.5) {
    const y = val("floor")[1] ?? 0;
    const [w] = naturalOf(comp()!, l);
    line([[0, y], [w, y]], false);
  }
  g.setLineDash([]);
}

/** Crosshairs on the effects' points, and corner pin's outline. */
function drawFxPoints(l: Layer, m: M2) {
  const pts = fxPoints(l);
  if (!pts.length) return;
  const g = ctx;
  g.save();
  g.strokeStyle = "#5ee0d0";
  g.lineWidth = 1;
  for (const e of l.fx) {
    if (!e.on || e.type !== "m.pin") continue;
    const q = ["ul", "ur", "lr", "ll"].map((key) => pts.find((p) => p.path === `fx:${e.id}:${key}`)?.at).filter((x): x is [number, number] => !!x);
    if (q.length !== 4) continue;
    g.setLineDash([4, 3]);
    g.beginPath();
    q.forEach(([x, y], i) => {
      const [sx, sy] = toScreen(...apply(m, x, y));
      if (i) g.lineTo(sx, sy);
      else g.moveTo(sx, sy);
    });
    g.closePath();
    g.stroke();
    g.setLineDash([]);
  }
  for (const e of l.fx) if (e.on && e.type === "m.particles") drawEmitter(l, e, m);
  for (const p of pts) {
    const [sx, sy] = toScreen(...apply(m, p.at[0], p.at[1]));
    g.beginPath();
    g.arc(sx, sy, 4, 0, Math.PI * 2);
    g.moveTo(sx - 7, sy);
    g.lineTo(sx - 4, sy);
    g.moveTo(sx + 4, sy);
    g.lineTo(sx + 7, sy);
    g.moveTo(sx, sy - 7);
    g.lineTo(sx, sy - 4);
    g.moveTo(sx, sy + 4);
    g.lineTo(sx, sy + 7);
    g.stroke();
  }
  g.restore();
}

/** Drags an effect's point (in the layer's own pixels). */
function fxPointDrag(e: PointerEvent, c: Comp, l: Layer, path: string) {
  const before = begin();
  startDrag(
    e,
    (_ev, x, y) => {
      const inv = invert(matOf(c, l));
      const p = propOf(l, path);
      if (!inv || !p) return;
      setValue(c, l, p, apply(inv, x, y), M.time);
      changed("doc");
    },
    () => commit(before),
  );
}

// ------------------------------------------------------------ motion path

/** The animated position of a layer, with the matrix of the space its values are in (the parent's, or the
 * composition's). */
function motionOf(c: Comp, l: Layer): { p: NonNullable<ReturnType<typeof propOf>>; pm: M2 } | null {
  const p = propOf(l, "xf:position");
  // a path through depth is not drawn (the viewer shows the camera's view only)
  if (!p?.anim || p.keys.length < 2 || isSpace(l)) return null;
  const par = l.parent ? layerById(c, l.parent) : undefined;
  return { p, pm: par ? layerMatrix(c, par, M.time) : { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 } };
}

const posKeySel = (l: Layer, id: string) => M.selKeys.some((r) => r.layer === l.id && r.prop === "xf:position" && r.key === id);

/** As in After Effects: the path the layer's position takes (a dot a frame), its keys as squares and, at the picked
 * keys, the handles that bend the path. */
function drawMotionPath(c: Comp, l: Layer) {
  const mo = motionOf(c, l);
  if (!mo) return;
  const { p, pm } = mo;
  const g = ctx;
  const sc = (v: number[]) => toScreen(...apply(pm, v[0] ?? 0, v[1] ?? 0));
  const t0 = p.keys[0].t,
    t1 = p.keys[p.keys.length - 1].t;
  const n = Math.min(600, Math.max(2, Math.round((t1 - t0) * c.fps)));
  g.save();
  g.strokeStyle = "rgba(255,255,255,0.45)";
  g.fillStyle = "rgba(255,255,255,0.7)";
  g.lineWidth = 1;
  g.beginPath();
  const pts: [number, number][] = [];
  for (let i = 0; i <= n; i++) {
    const v = evalAt(p, t0 + ((t1 - t0) * i) / n, [], "xf:position");
    const q = sc(v);
    pts.push(q);
    if (i === 0) g.moveTo(...q);
    else g.lineTo(...q);
  }
  g.stroke();
  for (const [x, y] of pts) g.fillRect(x - 1, y - 1, 2, 2);
  p.keys.forEach((k, i) => {
    const [kx, ky] = sc(k.v);
    const on = posKeySel(l, k.id);
    if (on) {
      const { si, so } = tangents(p.keys, i);
      for (const [tg, show] of [[si, i > 0], [so, i < p.keys.length - 1]] as const) {
        if (!show) continue;
        const [hx, hy] = sc(k.v.map((x, d) => x + (tg[d] ?? 0)));
        g.strokeStyle = "#ffd84a";
        g.beginPath();
        g.moveTo(kx, ky);
        g.lineTo(hx, hy);
        g.stroke();
        g.fillStyle = "#ffd84a";
        g.beginPath();
        g.arc(hx, hy, 3, 0, Math.PI * 2);
        g.fill();
      }
    }
    g.fillStyle = on ? "#ffd84a" : "#1b1d21";
    g.strokeStyle = on ? "#ffd84a" : l.label ?? ACCENT;
    g.fillRect(kx - 3.5, ky - 3.5, 7, 7);
    g.strokeRect(kx - 3.5, ky - 3.5, 7, 7);
  });
  g.restore();
}

/** A key or a tangent handle of a selected layer's motion path under a screen point. */
function motionHit(c: Comp, l: Layer, sx: number, sy: number): Hit | null {
  const mo = motionOf(c, l);
  if (!mo) return null;
  const { p, pm } = mo;
  const sc = (v: number[]) => toScreen(...apply(pm, v[0] ?? 0, v[1] ?? 0));
  for (let i = 0; i < p.keys.length; i++) {
    const k = p.keys[i];
    if (!posKeySel(l, k.id)) continue;
    const { si, so } = tangents(p.keys, i);
    for (const [tg, o, show] of [[si, 2, i > 0], [so, 4, i < p.keys.length - 1]] as const) {
      if (!show) continue;
      const [hx, hy] = sc(k.v.map((x, d) => x + (tg[d] ?? 0)));
      if (Math.hypot(hx - sx, hy - sy) < 6) return { kind: "pathTan", layer: l, i, o };
    }
  }
  for (let i = 0; i < p.keys.length; i++) {
    const [kx, ky] = sc(p.keys[i].v);
    if (Math.abs(kx - sx) < 6 && Math.abs(ky - sy) < 6) return { kind: "pathKey", layer: l, i };
  }
  return null;
}

/** Drags a motion path key (its position value) or one of its tangents (Alt: that side alone, a corner; else both
 * sides stay in line). */
function motionDrag(e: PointerEvent, c: Comp, hit: Hit, x0: number, y0: number) {
  const mo = motionOf(c, hit.layer);
  if (!mo) return;
  const { p, pm } = mo;
  const inv = invert(pm) ?? { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  const k = p.keys[hit.i];
  const l = hit.layer;
  if (hit.kind === "pathKey") {
    if (e.shiftKey) M.selKeys = posKeySel(l, k.id) ? M.selKeys.filter((r) => r.key !== k.id) : [...M.selKeys, { layer: l.id, prop: "xf:position", key: k.id }];
    else if (!posKeySel(l, k.id)) M.selKeys = [{ layer: l.id, prop: "xf:position", key: k.id }];
    changed("doc");
  }
  const before = begin();
  const v0 = k.v.slice();
  const tg0 = tangents(p.keys, hit.i);
  let moved = false;
  startDrag(
    e,
    (_ev, x, y) => {
      const dx = x - x0,
        dy = y - y0;
      if (!moved && Math.hypot(dx, dy) * view.s < 2) return;
      moved = true;
      const ddx = inv.a * dx + inv.c * dy,
        ddy = inv.b * dx + inv.d * dy;
      if (hit.kind === "pathKey") {
        k.v = v0.slice();
        k.v[0] = v0[0] + ddx;
        k.v[1] = v0[1] + ddy;
      } else {
        const side = hit.o === 2 ? "si" : "so";
        const other = side === "si" ? "so" : "si";
        const base = tg0[side];
        const nt = base.slice();
        nt[0] = (base[0] ?? 0) + ddx;
        nt[1] = (base[1] ?? 0) + ddy;
        k[side] = nt;
        if (_ev.altKey) k[other] = tg0[other].slice();
        else {
          // keep the other handle on the same line, at its own length
          const ol = Math.hypot(tg0[other][0] ?? 0, tg0[other][1] ?? 0);
          const nl = Math.hypot(nt[0], nt[1]) || 1;
          const o = tg0[other].slice();
          o[0] = (-nt[0] / nl) * ol;
          o[1] = (-nt[1] / nl) * ol;
          k[other] = o;
        }
      }
      changed("doc");
    },
    () => (moved ? commit(before) : (setTime(l.start + k.t), changed("doc"))),
  );
}

function traceScreen(m: M2, p: PathData, closed: boolean) {
  const n = vtxCount(p);
  if (!n) return;
  const pt = (x: number, y: number) => toScreen(...apply(m, x, y));
  ctx.moveTo(...pt(p[0], p[1]));
  const seg = (i: number, j: number) => {
    const a = i * 6,
      b = j * 6;
    const c1 = pt(p[a] + p[a + 4], p[a + 1] + p[a + 5]);
    const c2 = pt(p[b] + p[b + 2], p[b + 1] + p[b + 3]);
    const e = pt(p[b], p[b + 1]);
    ctx.bezierCurveTo(c1[0], c1[1], c2[0], c2[1], e[0], e[1]);
  };
  for (let i = 0; i + 1 < n; i++) seg(i, i + 1);
  if (closed && n > 1) {
    seg(n - 1, 0);
    ctx.closePath();
  }
}

/** The 8 handles of a box (corners, then sides) in screen pixels. */
function boxHandles(m: M2, b: [number, number, number, number]): { x: number; y: number; lx: number; ly: number }[] {
  const [x0, y0, x1, y1] = b;
  const xm = (x0 + x1) / 2,
    ym = (y0 + y1) / 2;
  return [
    [x0, y0],
    [x1, y0],
    [x1, y1],
    [x0, y1],
    [xm, y0],
    [x1, ym],
    [xm, y1],
    [x0, ym],
  ].map(([lx, ly]) => {
    const [x, y] = toScreen(...apply(m, lx, ly));
    return { x, y, lx, ly };
  });
}

function quad(m: M2, b: [number, number, number, number], color: string, handles: boolean) {
  const hs = boxHandles(m, b);
  const g = ctx;
  g.strokeStyle = color;
  g.lineWidth = 1;
  g.beginPath();
  for (let i = 0; i < 4; i++) (i ? g.lineTo : g.moveTo).call(g, hs[i].x, hs[i].y);
  g.closePath();
  g.stroke();
  if (!handles) return;
  g.fillStyle = "#fff";
  for (const p of hs) {
    g.fillRect(p.x - 3.5, p.y - 3.5, 7, 7);
    g.strokeRect(p.x - 3.5, p.y - 3.5, 7, 7);
  }
}

function drawPathHandles(l: Layer, m: M2, path: string) {
  const p = partValue(l, path);
  const n = vtxCount(p);
  const g = ctx;
  g.beginPath();
  traceScreen(m, p, isClosed(l, path));
  g.strokeStyle = "#ffd84a";
  g.lineWidth = 1.5;
  g.stroke();
  for (let i = 0; i < n; i++) {
    const [vx, vy] = toScreen(...apply(m, p[i * 6], p[i * 6 + 1]));
    const on = M.vsel.has(i);
    if (on) {
      for (const o of [2, 4]) {
        if (!p[i * 6 + o] && !p[i * 6 + o + 1]) continue;
        const [hx, hy] = toScreen(...apply(m, p[i * 6] + p[i * 6 + o], p[i * 6 + 1] + p[i * 6 + o + 1]));
        g.strokeStyle = "rgba(255,216,74,0.8)";
        g.beginPath();
        g.moveTo(vx, vy);
        g.lineTo(hx, hy);
        g.stroke();
        g.beginPath();
        g.arc(hx, hy, 3.5, 0, Math.PI * 2);
        g.fillStyle = "#ffd84a";
        g.fill();
      }
    }
    g.fillStyle = on ? "#ffd84a" : "#1b1b1b";
    g.strokeStyle = "#ffd84a";
    g.fillRect(vx - 3.5, vy - 3.5, 7, 7);
    g.strokeRect(vx - 3.5, vy - 3.5, 7, 7);
  }
}

// ------------------------------------------------------------ pointer

type Drag = (e: PointerEvent, x: number, y: number) => void;

function startDrag(e: PointerEvent, move: Drag, end?: () => void) {
  over.setPointerCapture(e.pointerId);
  const mv = (ev: PointerEvent) => {
    const [sx, sy] = local(ev);
    move(ev, ...toComp(sx, sy));
  };
  const up = () => {
    over.removeEventListener("pointermove", mv);
    over.removeEventListener("pointerup", up);
    over.removeEventListener("pointercancel", up);
    end?.();
  };
  over.addEventListener("pointermove", mv);
  over.addEventListener("pointerup", up);
  over.addEventListener("pointercancel", up);
}

function panDrag(e: PointerEvent) {
  const sx = e.clientX,
    sy = e.clientY,
    px = pan.x,
    py = pan.y;
  if (zoom === "fit") zoom = view.s;
  over.style.cursor = "grabbing";
  startDrag(
    e,
    (ev) => {
      pan.x = px + ev.clientX - sx;
      pan.y = py + ev.clientY - sy;
      changed("view");
    },
    () => (over.style.cursor = ""),
  );
}

function wheel(e: WheelEvent) {
  const c = comp();
  if (!c) return;
  e.preventDefault();
  const [sx, sy] = local(e);
  const [cx, cy] = toComp(sx, sy);
  const s = Math.min(32, Math.max(0.02, view.s * Math.pow(1.0015, -e.deltaY)));
  zoom = s;
  // keep the point under the pointer
  computeView(c);
  const [nx, ny] = toScreen(cx, cy);
  pan.x += sx - nx;
  pan.y += sy - ny;
  changed("view");
}

export function setSpace(v: boolean) {
  spaceDown = v;
  over.style.cursor = v ? "grab" : "";
}

function hover(e: PointerEvent) {
  rotoHover(e);
  if (e.buttons) return;
  const c = comp();
  if (!c || spaceDown) return;
  const [sx, sy] = local(e);
  const hit = handleAt(c, sx, sy);
  over.style.cursor =
    M.tool === "hand" ? "grab" : M.tool === "select" || M.tool === "anchor" ? (hit?.kind === "scale" ? "nwse-resize" : hit?.kind === "rotate" ? "alias" : hit?.kind === "anchor" || hit?.kind === "fxPoint" || hit?.kind === "track" ? "move" : "default") : M.tool === "text" ? "text" : "crosshair";
}

interface Hit {
  kind: "scale" | "rotate" | "anchor" | "vertex" | "handle" | "pathKey" | "pathTan" | "fxPoint" | "track";
  /** track: the tracker, the point and what of it is grabbed */
  trk?: TrackHit;
  layer: Layer;
  i: number;
  o?: 2 | 4;
  /** fxPoint: the property path of the point */
  path?: string;
}

/** A handle of the selection under a screen point. */
function handleAt(c: Comp, sx: number, sy: number): Hit | null {
  for (const l of selLayers()) {
    if (!layerOn(l, M.time) || l.hidden || l.kind === "camera" || l.kind === "light") continue;
    const m = matOf(c, l);
    const path = partPath(l);
    if (path) {
      const p = partValue(l, path);
      const n = vtxCount(p);
      for (const i of M.vsel)
        for (const o of [2, 4] as const) {
          if (i >= n || (!p[i * 6 + o] && !p[i * 6 + o + 1])) continue;
          const [hx, hy] = toScreen(...apply(m, p[i * 6] + p[i * 6 + o], p[i * 6 + 1] + p[i * 6 + o + 1]));
          if (Math.hypot(hx - sx, hy - sy) < 6) return { kind: "handle", layer: l, i, o };
        }
      for (let i = 0; i < n; i++) {
        const [vx, vy] = toScreen(...apply(m, p[i * 6], p[i * 6 + 1]));
        if (Math.hypot(vx - sx, vy - sy) < 6) return { kind: "vertex", layer: l, i };
      }
      continue;
    }
    const th = trackHit(c, l, sx, sy);
    if (th) return { kind: "track", layer: l, i: -1, trk: th };
    const mh = motionHit(c, l, sx, sy);
    if (mh) return mh;
    for (const p of fxPoints(l)) {
      const [px, py] = toScreen(...apply(m, p.at[0], p.at[1]));
      if (Math.hypot(px - sx, py - sy) < 7) return { kind: "fxPoint", layer: l, i: -1, path: p.path };
    }
    const x = xfAt(l, M.time, naturalOf(c, l), c);
    const [ax, ay] = toScreen(...apply(m, x.anchor[0], x.anchor[1]));
    if (Math.hypot(ax - sx, ay - sy) < 7) return { kind: "anchor", layer: l, i: -1 };
    if (M.tool === "anchor" || isSpace(l)) continue;
    const hs = boxHandles(m, layerBox(c, l, M.time));
    for (let i = 0; i < hs.length; i++) if (Math.abs(hs[i].x - sx) < 6 && Math.abs(hs[i].y - sy) < 6) return { kind: "scale", layer: l, i };
    for (let i = 0; i < 4; i++) if (Math.hypot(hs[i].x - sx, hs[i].y - sy) < 22) return { kind: "rotate", layer: l, i };
  }
  return null;
}

function down(e: PointerEvent) {
  const c = comp();
  if (!c) return;
  wrap.focus({ preventScroll: true });
  if (e.button === 1 || (e.button === 0 && (spaceDown || M.tool === "hand"))) return void (e.preventDefault(), panDrag(e));
  if (e.button !== 0) return;
  const [sx, sy] = local(e);
  const [x, y] = toComp(sx, sy);
  switch (M.tool as Tool) {
    case "select":
    case "anchor":
      return selectDown(e, c, sx, sy, x, y);
    case "rect":
    case "ellipse":
    case "star":
    case "polygon":
      return shapeDown(e, c, x, y);
    case "pen":
      return penDown(e, c, x, y);
    case "text":
      return void textAt(c, x, y);
    case "roto":
      return rotoDown(e, c, x, y);
    case "puppet":
    case "pstarch":
    case "poverlap":
      return puppetDown(e, c, sx, sy, x, y);
  }
}

function dbl(e: MouseEvent) {
  const c = comp();
  if (!c || M.tool !== "select") return;
  const [sx, sy] = local(e);
  const [x, y] = toComp(sx, sy);
  // a double click on a mask's or a shape's outline edits its points; on empty space ends that
  for (const l of selLayers()) {
    const m = matOf(c, l);
    const inv = invert(m);
    if (!inv) continue;
    const [lx, ly] = apply(inv, x, y);
    const r = 8 / view.s / Math.max(1e-6, Math.hypot(m.a, m.b));
    for (const mk of l.masks ?? []) {
      const pts = flatten(partValue(l, `mask:${mk.id}:path`), true, 12);
      if (nearLine(pts, lx, ly, r) || insidePolygon(pts, lx, ly)) {
        M.part = { layer: l.id, kind: "mask", id: mk.id };
        M.vsel.clear();
        return changed("sel", "view");
      }
    }
    for (const s of l.shapes ?? []) {
      if (s.type !== "path") continue;
      const v = shapeValues(s, M.time - l.start);
      const pts = flatten(v.path ?? [], !!s.closed, 12);
      if (nearLine(pts, lx, ly, r) || (s.closed && insidePolygon(pts, lx, ly))) {
        M.part = { layer: l.id, kind: "shape", id: s.id };
        M.vsel.clear();
        return changed("sel", "view");
      }
    }
  }
  if (M.part) {
    M.part = null;
    M.vsel.clear();
    changed("sel", "view");
  }
}

// ------------------------------------------------------------ select tool

function selectDown(e: PointerEvent, c: Comp, sx: number, sy: number, x: number, y: number) {
  const hit = handleAt(c, sx, sy);
  if (hit) {
    if (hit.layer.locked) return;
    if (hit.kind === "vertex" || hit.kind === "handle") return vertexDrag(e, c, hit, x, y);
    if (hit.kind === "pathKey" || hit.kind === "pathTan") return motionDrag(e, c, hit, x, y);
    if (hit.kind === "anchor") return anchorDrag(e, c, hit.layer);
    if (hit.kind === "fxPoint" && hit.path) return fxPointDrag(e, c, hit.layer, hit.path);
    if (hit.kind === "track" && hit.trk) return trackDrag(e, c, hit.layer, hit.trk);
    if (hit.kind === "scale") return scaleDrag(e, c, hit.layer, hit.i);
    if (hit.kind === "rotate") return rotateDrag(e, c, hit.layer, x, y);
  }
  // a click inside the outline being edited, off its points, keeps editing it and drags the whole outline
  const l = pick(c, x, y);
  if (!l) {
    if (!e.shiftKey) selectLayer(null);
    M.part = null;
    return;
  }
  if (!M.sel.has(l.id) || e.shiftKey) selectLayer(l.id, e.shiftKey);
  if (M.tool === "anchor") return;
  moveDrag(e, c, x, y);
}

/** Composition pixels -> the parent's space (where position lives). */
function parentInv(c: Comp, l: Layer): M2 {
  const p = l.parent ? layerById(c, l.parent) : undefined;
  return (p && invert(layerMatrix(c, p, M.time))) || { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
}

function xfProp(c: Comp, l: Layer, name: "position" | "scale" | "rotation" | "anchor") {
  const x = xfAt(l, M.time, naturalOf(c, l), c);
  const def = name === "rotation" ? [x.rotation] : x[name];
  return ensure(l, `xf:${name}`, def)!;
}

/** Where a layer in 3D space is (its anchor point, a light's place), or null for a 2D layer. */
function spacePoint(c: Comp, l: Layer): V3 | null {
  if (!isSpace(l)) return null;
  const x = xfAt(l, M.time, naturalOf(c, l), c);
  return l.kind === "light" || l.kind === "camera" ? pt(world4(c, l, M.time, natFn(c)), 0, 0, 0) : pt(world4(c, l, M.time, natFn(c)), x.anchor[0], x.anchor[1], x.anchor[2] ?? 0);
}

function moveDrag(e: PointerEvent, c: Comp, x0: number, y0: number) {
  const before = begin();
  const layers = selLayers().filter((l) => !l.locked);
  const start = layers.map((l) => ({ l, pos: xfAt(l, M.time, naturalOf(c, l), c).position.slice(), inv: parentInv(c, l), at: spacePoint(c, l) }));
  // a layer whose parent is also selected moves with it
  const moving = start.filter((s) => !s.l.parent || !M.sel.has(s.l.parent));
  let moved = false;
  startDrag(
    e,
    (ev, x, y) => {
      let dx = x - x0,
        dy = y - y0;
      if (ev.shiftKey) Math.abs(dx) > Math.abs(dy) ? (dy = 0) : (dx = 0);
      if (!moved && Math.hypot(dx, dy) * view.s < 2) return;
      moved = true;
      for (const s of moving) {
        if (s.at) {
          // in space: across the camera's view, at the layer's depth
          const d = screenMove(c, s.l, M.time, natFn(c), s.at, dx, dy);
          setValue(c, s.l, xfProp(c, s.l, "position"), [s.pos[0] + d[0], s.pos[1] + d[1], (s.pos[2] ?? 0) + d[2]], M.time);
          continue;
        }
        const ddx = s.inv.a * dx + s.inv.c * dy,
          ddy = s.inv.b * dx + s.inv.d * dy;
        setValue(c, s.l, xfProp(c, s.l, "position"), [s.pos[0] + ddx, s.pos[1] + ddy, ...s.pos.slice(2)], M.time);
      }
      changed("doc");
    },
    () => commit(before),
  );
}

function scaleDrag(e: PointerEvent, c: Comp, l: Layer, i: number) {
  const before = begin();
  const nat = naturalOf(c, l);
  const x0 = xfAt(l, M.time, nat, c);
  const b = layerBox(c, l, M.time);
  const hs = boxHandles(matOf(c, l), b);
  const { lx, ly } = hs[i];
  const ax = lx - x0.anchor[0],
    ay = ly - x0.anchor[1];
  const inv = parentInv(c, l);
  const r = (-x0.rotation * Math.PI) / 180;
  const sideX = i === 5 || i === 7,
    sideY = i === 4 || i === 6;
  startDrag(
    e,
    (ev, x, y) => {
      // the pointer in the parent's space, relative to the position, turned back by the rotation
      const [px, py] = apply(inv, x, y);
      const dx = px - x0.position[0],
        dy = py - x0.position[1];
      const ux = dx * Math.cos(r) - dy * Math.sin(r),
        uy = dx * Math.sin(r) + dy * Math.cos(r);
      let sx = Math.abs(ax) > 1e-6 && !sideY ? (ux / ax) * 100 : x0.scale[0];
      let sy = Math.abs(ay) > 1e-6 && !sideX ? (uy / ay) * 100 : x0.scale[1];
      if (ev.shiftKey && !sideX && !sideY) {
        const k = Math.abs(sx / x0.scale[0]) > Math.abs(sy / x0.scale[1]) ? sx / x0.scale[0] : sy / x0.scale[1];
        sx = x0.scale[0] * k;
        sy = x0.scale[1] * k;
      }
      setValue(c, l, xfProp(c, l, "scale"), [sx, sy, ...x0.scale.slice(2)], M.time);
      changed("doc");
    },
    () => commit(before),
  );
}

function rotateDrag(e: PointerEvent, c: Comp, l: Layer, x: number, y: number) {
  const before = begin();
  const nat = naturalOf(c, l);
  const x0 = xfAt(l, M.time, nat, c);
  const [cx, cy] = apply(matOf(c, l), x0.anchor[0], x0.anchor[1]);
  let last = Math.atan2(y - cy, x - cx);
  let turned = 0;
  startDrag(
    e,
    (ev, px, py) => {
      // unwrapped step by step, so turning past half a turn keeps counting
      const a = Math.atan2(py - cy, px - cx);
      let d = a - last;
      if (d > Math.PI) d -= 2 * Math.PI;
      if (d < -Math.PI) d += 2 * Math.PI;
      last = a;
      turned += (d * 180) / Math.PI;
      let r = x0.rotation + turned;
      if (ev.shiftKey) r = Math.round(r / 15) * 15;
      setValue(c, l, xfProp(c, l, "rotation"), [r], M.time);
      changed("doc");
    },
    () => commit(before),
  );
}

/** Moves the anchor point; the position follows so the layer stays where it is. */
function anchorDrag(e: PointerEvent, c: Comp, l: Layer) {
  const before = begin();
  startDrag(
    e,
    (_ev, x, y) => {
      const m = matOf(c, l);
      const inv = invert(m);
      if (!inv) return;
      const [lx, ly] = apply(inv, x, y);
      if (isSpace(l)) {
        // the position moves by the anchor's move through the layer's own turn and scale, so nothing shifts
        const x0 = xfAt(l, M.time, naturalOf(c, l), c);
        const d = dir(local4(c, l, M.time, naturalOf(c, l)), lx - x0.anchor[0], ly - x0.anchor[1], 0);
        setValue(c, l, xfProp(c, l, "anchor"), [lx, ly, x0.anchor[2] ?? 0], M.time);
        setValue(c, l, xfProp(c, l, "position"), [x0.position[0] + d[0], x0.position[1] + d[1], (x0.position[2] ?? 0) + d[2]], M.time);
        changed("doc");
        return;
      }
      const [wx, wy] = apply(parentInv(c, l), ...apply(m, lx, ly));
      setValue(c, l, xfProp(c, l, "anchor"), [lx, ly], M.time);
      setValue(c, l, xfProp(c, l, "position"), [wx, wy], M.time);
      changed("doc");
    },
    () => commit(before),
  );
}

function vertexDrag(e: PointerEvent, c: Comp, hit: Hit, x0: number, y0: number) {
  const l = hit.layer;
  const path = partPath(l)!;
  const before = begin();
  if (hit.kind === "vertex") {
    if (e.shiftKey) M.vsel.has(hit.i) ? M.vsel.delete(hit.i) : M.vsel.add(hit.i);
    else if (!M.vsel.has(hit.i)) (M.vsel.clear(), M.vsel.add(hit.i));
  }
  const start = partValue(l, path).slice();
  const inv = invert(matOf(c, l));
  if (!inv) return;
  const [lx0, ly0] = apply(inv, x0, y0);
  // Alt on a point pulls new handles out of it (a corner becomes smooth)
  const pull = hit.kind === "vertex" && e.altKey;
  changed("view");
  startDrag(
    e,
    (_ev, x, y) => {
      const [lx, ly] = apply(inv, x, y);
      const dx = lx - lx0,
        dy = ly - ly0;
      const p = start.slice();
      if (pull) {
        const i = hit.i * 6;
        p[i + 4] = dx;
        p[i + 5] = dy;
        p[i + 2] = -dx;
        p[i + 3] = -dy;
      } else if (hit.kind === "handle") {
        const i = hit.i * 6,
          o = hit.o!;
        p[i + o] = start[i + o] + dx;
        p[i + o + 1] = start[i + o + 1] + dy;
        // the other handle stays in line (a smooth point), unless Alt breaks it
        if (!_ev.altKey) {
          const q = o === 2 ? 4 : 2;
          const len = Math.hypot(start[i + q], start[i + q + 1]);
          const a = Math.atan2(p[i + o + 1], p[i + o]) + Math.PI;
          if (len > 0) {
            p[i + q] = Math.cos(a) * len;
            p[i + q + 1] = Math.sin(a) * len;
          }
        }
      } else
        for (const v of M.vsel) {
          p[v * 6] += dx;
          p[v * 6 + 1] += dy;
        }
      const pr = propOf(l, path);
      if (pr) setValue(c, l, pr, p, M.time);
      changed("doc");
    },
    () => commit(before),
  );
}

// ------------------------------------------------------------ drawing tools

/** Where a drawing tool puts what it draws: a mask on the selected layer, a shape in the selected shape layer, or
 * a new shape layer. */
function drawTarget(c: Comp): { kind: "mask" | "shape"; layer: Layer | null } {
  const l = primary();
  if (l && !l.locked && (M.maskMode || (l.kind !== "shape" && l.kind !== "null"))) return { kind: "mask", layer: l };
  if (l && l.kind === "shape" && !l.locked) return { kind: "shape", layer: l };
  void c;
  return { kind: "shape", layer: null };
}

/** A path in composition pixels mapped into a layer's own pixels (points and handles). */
function pathToLayer(p: PathData, inv: M2): PathData {
  const out = p.slice();
  for (let i = 0; i + 5 < p.length; i += 6) {
    const [x, y] = apply(inv, p[i], p[i + 1]);
    out[i] = x;
    out[i + 1] = y;
    for (const o of [2, 4]) {
      out[i + o] = inv.a * p[i + o] + inv.c * p[i + o + 1];
      out[i + o + 1] = inv.b * p[i + o] + inv.d * p[i + o + 1];
    }
  }
  return out;
}

function newShapeLayer(c: Comp): Layer {
  const n = c.layers.filter((l) => l.kind === "shape").length + 1;
  const l = shapeLayer(c, 0, `${t("mo.shapeLayer")} ${n}`);
  c.layers.unshift(l);
  return l;
}

function shapeDown(e: PointerEvent, c: Comp, x0: number, y0: number) {
  rubber = { x0, y0, x1: x0, y1: y0 };
  startDrag(
    e,
    (ev, x, y) => {
      let dx = x - x0,
        dy = y - y0;
      if (ev.shiftKey) {
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        dx = Math.sign(dx || 1) * d;
        dy = Math.sign(dy || 1) * d;
      }
      // Alt: from the centre
      rubber = ev.altKey ? { x0: x0 - dx, y0: y0 - dy, x1: x0 + dx, y1: y0 + dy } : { x0, y0, x1: x0 + dx, y1: y0 + dy };
      requestDraw();
    },
    () => {
      const r = rubber!;
      rubber = null;
      const w = Math.abs(r.x1 - r.x0),
        hh = Math.abs(r.y1 - r.y0);
      if (w * view.s < 3 && hh * view.s < 3) return requestDraw();
      const cx = (r.x0 + r.x1) / 2,
        cy = (r.y0 + r.y1) / 2;
      const tool = M.tool as "rect" | "ellipse" | "star" | "polygon";
      edit(() => {
        const tg = drawTarget(c);
        if (tg.kind === "mask" && tg.layer) {
          const l = tg.layer;
          const inv = invert(matOf(c, l));
          if (!inv) return;
          const rad = Math.max(w, hh) / 2;
          const cp = tool === "rect" ? rectPath(cx, cy, w, hh) : tool === "ellipse" ? ellipsePath(cx, cy, w, hh) : starPath(cx, cy, tool === "star" ? 5 : 6, rad, tool === "star" ? rad * 0.45 : -1, 0);
          const mk = newMask(pathToLayer(cp, inv), (l.masks?.length ?? 0) + 1);
          (l.masks ??= []).push(mk);
          M.part = { layer: l.id, kind: "mask", id: mk.id };
          M.open.add(l.id);
          M.open.add(`${l.id}/masks`);
          return;
        }
        const l = tg.layer ?? newShapeLayer(c);
        const inv = invert(matOf(c, l)) ?? { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
        const [lx, ly] = apply(inv, cx, cy);
        const k = Math.hypot(inv.a, inv.b);
        const lw = w * k,
          lh = hh * k;
        const extra: Record<string, number[]> = tool === "rect" || tool === "ellipse" ? { size: [lw, lh] } : { outer: [Math.max(lw, lh) / 2], inner: [Math.max(lw, lh) * 0.225] };
        const s = newShape(tool, [lx, ly], (l.shapes?.length ?? 0) + 1, extra);
        (l.shapes ??= []).unshift(s);
        M.sel = new Set([l.id]);
        M.part = { layer: l.id, kind: "shape", id: s.id };
        M.open.add(l.id);
      });
    },
  );
}

function penDown(e: PointerEvent, c: Comp, x: number, y: number) {
  const before = begin();
  let l = penTarget ? layerById(c, penTarget.layer) : undefined;
  let path = l && penTarget ? penTarget.path : null;
  let pr = l && path ? propOf(l, path) : undefined;
  if (!l || !path || !pr) {
    // a new outline: a mask on the selected layer, or a path in a shape layer
    const tg = drawTarget(c);
    if (tg.kind === "mask" && tg.layer) {
      l = tg.layer;
      const mk = newMask([], (l.masks?.length ?? 0) + 1);
      (l.masks ??= []).push(mk);
      path = `mask:${mk.id}:path`;
      M.part = { layer: l.id, kind: "mask", id: mk.id };
    } else {
      l = tg.layer ?? newShapeLayer(c);
      const s = newShape("path", [0, 0], (l.shapes?.length ?? 0) + 1);
      (l.shapes ??= []).unshift(s);
      path = `shape:${s.id}:path`;
      M.sel = new Set([l.id]);
      M.part = { layer: l.id, kind: "shape", id: s.id };
    }
    M.open.add(l.id);
    penTarget = { layer: l.id, path };
    pr = propOf(l, path)!;
  }
  const lay = l;
  const inv = invert(matOf(c, lay));
  if (!inv) return;
  const [lx, ly] = apply(inv, x, y);
  const cur = partValue(lay, path!).slice();
  const n = vtxCount(cur);
  // a click on the first point closes the outline and ends it
  if (n >= 2) {
    const [fx, fy] = toScreen(...apply(matOf(c, lay), cur[0], cur[1]));
    const [sx, sy] = toScreen(x, y);
    if (Math.hypot(fx - sx, fy - sy) < 8) {
      const s = lay.shapes?.find((q) => path!.startsWith(`shape:${q.id}:`));
      if (s) s.closed = true;
      penTarget = null;
      commit(before);
      return changed("doc");
    }
  }
  cur.push(lx, ly, 0, 0, 0, 0);
  setValue(c, lay, pr, cur, M.time);
  M.vsel = new Set([n]);
  changed("doc");
  // dragging pulls the new point's handles out
  startDrag(
    e,
    (_ev, px, py) => {
      const [qx, qy] = apply(inv, px, py);
      const p = cur.slice();
      p[n * 6 + 4] = qx - lx;
      p[n * 6 + 5] = qy - ly;
      p[n * 6 + 2] = -(qx - lx);
      p[n * 6 + 3] = -(qy - ly);
      setValue(c, lay, pr!, p, M.time);
      changed("doc");
    },
    () => commit(before),
  );
}

/** Ends the outline the pen is drawing (Enter, Escape, another tool). */
export function endPen() {
  if (!penTarget) return;
  const c = comp();
  const l = layerById(c, penTarget.layer);
  // an outline of fewer than two points is nothing
  if (c && l) {
    const p = propOf(l, penTarget.path);
    if (p && vtxCount(p.anim ? p.keys[0]?.v ?? [] : p.v) < 2)
      edit(() => {
        l.masks = l.masks?.filter((m) => !penTarget!.path.startsWith(`mask:${m.id}:`));
        l.shapes = l.shapes?.filter((s) => !penTarget!.path.startsWith(`shape:${s.id}:`));
        M.part = null;
      });
  }
  penTarget = null;
  changed("view");
}

async function textAt(c: Comp, x: number, y: number) {
  const s = await askName(t("mo.newText"), t("mo.textDefault"), t("dlg.ok"), t("dlg.cancel"));
  if (!s) return;
  edit(() => {
    const l = textLayer(c, M.time, s);
    l.start = 0;
    l.dur = c.dur;
    l.props.position = { v: [x, y], anim: false, keys: [] };
    c.layers.unshift(l);
    M.sel = new Set([l.id]);
    M.part = null;
  });
  M.tool = "select";
  changed("tool");
}

/** Deletes the selected points of the outline being edited; false when there is none. */
export function deleteVertices(): boolean {
  const c = comp();
  const l = primary();
  if (!c || !l || !M.vsel.size) return false;
  const path = partPath(l);
  const pr = path ? propOf(l, path) : undefined;
  if (!pr || !path) return false;
  edit(() => {
    const keep = (p: number[]) => p.filter((_, j) => !M.vsel.has(Math.floor(j / 6)));
    if (pr.anim) for (const k of pr.keys) k.v = keep(k.v);
    else pr.v = keep(pr.v);
    M.vsel.clear();
  });
  return true;
}

/** Nudges the selection by a pixel (ten with Shift): the points being edited, else the layers' positions. */
export function nudge(dx: number, dy: number) {
  const c = comp();
  if (!c) return;
  const l = primary();
  const path = l ? partPath(l) : null;
  edit(() => {
    if (l && path && M.vsel.size) {
      const pr = propOf(l, path)!;
      const p = partValue(l, path).slice();
      const inv = invert(matOf(c, l));
      if (!inv) return;
      const ldx = inv.a * dx + inv.c * dy,
        ldy = inv.b * dx + inv.d * dy;
      for (const v of M.vsel) (p[v * 6] += ldx), (p[v * 6 + 1] += ldy);
      setValue(c, l, pr, p, M.time);
      return;
    }
    for (const q of selLayers()) {
      if (q.locked) continue;
      const inv = parentInv(c, q);
      const pos = xfAt(q, M.time, naturalOf(c, q), c).position;
      const at = spacePoint(c, q);
      if (at) {
        const d = screenMove(c, q, M.time, natFn(c), at, dx, dy);
        setValue(c, q, xfProp(c, q, "position"), [pos[0] + d[0], pos[1] + d[1], (pos[2] ?? 0) + d[2]], M.time);
        continue;
      }
      setValue(c, q, xfProp(c, q, "position"), [pos[0] + inv.a * dx + inv.c * dy, pos[1] + inv.b * dx + inv.d * dy, ...pos.slice(2)], M.time);
    }
  });
}

/** The current frame of the viewer as a picture (composition pixels at the view's zoom). */
export function viewerSnapshot(): HTMLCanvasElement | null {
  const c = comp();
  if (!c || !gl) return null;
  draw();
  const dpr = devicePixelRatio || 1;
  const w = Math.round(c.width * view.s * dpr),
    hh = Math.round(c.height * view.s * dpr);
  const out = h("canvas", { width: w, height: hh });
  out.getContext("2d")!.drawImage(glCanvas, view.ox * dpr, view.oy * dpr, w, hh, 0, 0, w, hh);
  return out;
}


// ------------------------------------------------------------ track points

const TRACK_COLOR = "#e8c64a";

interface TrackHit {
  tr: string;
  pt: string;
  /** move the point; resize the feature or search box; move the attach point */
  part: "move" | "feature" | "search" | "attach";
}

/** A track point's centre at the current time, layer pixels. */
function trackCenter(l: Layer, p: NonNullable<Layer["trackers"]>[number]["points"][number]): [number, number] {
  const v = evalAt(p.center, M.time - l.start, p.center.v, "");
  return [v[0] ?? 0, v[1] ?? 0];
}

/** As After Effects shows a track point: the feature box, the search box (dashed) around it, the attach point (+),
 * and the path the feature took (a dot a tracked frame, amber where the match was weak, red where it was poor). */
function drawTrackers(c: Comp, l: Layer) {
  const g = ctx;
  const m = matOf(c, l);
  const box = (cx: number, cy: number, w: number, hh: number) => {
    g.beginPath();
    [
      [cx - w, cy - hh],
      [cx + w, cy - hh],
      [cx + w, cy + hh],
      [cx - w, cy + hh],
    ].forEach(([x, y], i) => {
      const [sx, sy] = toScreen(...apply(m, x, y));
      if (i) g.lineTo(sx, sy);
      else g.moveTo(sx, sy);
    });
    g.closePath();
    g.stroke();
  };
  g.save();
  g.lineWidth = 1;
  for (const tr of l.trackers ?? []) {
    tr.points.forEach((p, idx) => {
      // the path
      if (p.center.keys.length > 1) {
        g.strokeStyle = "rgba(232,198,74,0.45)";
        g.beginPath();
        p.center.keys.forEach((k, i) => {
          const [sx, sy] = toScreen(...apply(m, k.v[0], k.v[1]));
          if (i) g.lineTo(sx, sy);
          else g.moveTo(sx, sy);
        });
        g.stroke();
        for (const k of p.center.keys) {
          const cf = p.conf?.[k.id] ?? 1;
          const [sx, sy] = toScreen(...apply(m, k.v[0], k.v[1]));
          g.fillStyle = cf < 0.5 ? "#e5534b" : cf < 0.8 ? "#f2b632" : TRACK_COLOR;
          g.fillRect(sx - 1, sy - 1, 2, 2);
        }
      }
      const [cx, cy] = trackCenter(l, p);
      g.strokeStyle = TRACK_COLOR;
      box(cx, cy, p.feature[0], p.feature[1]);
      g.setLineDash([4, 3]);
      box(cx, cy, p.feature[0] + p.search[0], p.feature[1] + p.search[1]);
      g.setLineDash([]);
      const [ax, ay] = toScreen(...apply(m, cx + p.attach[0], cy + p.attach[1]));
      g.beginPath();
      g.moveTo(ax - 6, ay);
      g.lineTo(ax + 6, ay);
      g.moveTo(ax, ay - 6);
      g.lineTo(ax, ay + 6);
      g.stroke();
      const [lx, ly] = toScreen(...apply(m, cx - p.feature[0] - p.search[0], cy - p.feature[1] - p.search[1]));
      g.fillStyle = TRACK_COLOR;
      g.font = "10px sans-serif";
      g.fillText(`${tr.points.length > 1 ? idx + 1 : ""}`, lx + 2, ly - 3);
    });
  }
  g.restore();
}

/** The part of a track point under a screen point: the attach point, a corner of a box, or inside the feature box. */
function trackHit(c: Comp, l: Layer, sx: number, sy: number): TrackHit | null {
  if (!l.trackers?.length) return null;
  const m = matOf(c, l);
  const inv = invert(m);
  if (!inv) return null;
  const [lx, ly] = apply(inv, ...toComp(sx, sy));
  for (const tr of l.trackers)
    for (const p of tr.points) {
      const [cx, cy] = trackCenter(l, p);
      const at = (x: number, y: number) => {
        const [qx, qy] = toScreen(...apply(m, x, y));
        return Math.hypot(qx - sx, qy - sy) < 6;
      };
      if (at(cx + p.attach[0], cy + p.attach[1]) && (p.attach[0] || p.attach[1])) return { tr: tr.id, pt: p.id, part: "attach" };
      const fw = p.feature[0],
        fh = p.feature[1],
        ow = fw + p.search[0],
        oh = fh + p.search[1];
      for (const [dx, dy] of [
        [-1, -1],
        [1, -1],
        [1, 1],
        [-1, 1],
      ]) {
        if (at(cx + dx * fw, cy + dy * fh)) return { tr: tr.id, pt: p.id, part: "feature" };
        if (at(cx + dx * ow, cy + dy * oh)) return { tr: tr.id, pt: p.id, part: "search" };
      }
      if (Math.abs(lx - cx) <= fw && Math.abs(ly - cy) <= fh) return { tr: tr.id, pt: p.id, part: "move" };
    }
  return null;
}

/** Drags a track point (moving it keys its centre at the current frame), its boxes' corners or its attach point. */
function trackDrag(e: PointerEvent, c: Comp, l: Layer, hit: TrackHit) {
  const before = begin();
  const inv = invert(matOf(c, l));
  const p = l.trackers?.find((x) => x.id === hit.tr)?.points.find((x) => x.id === hit.pt);
  if (!inv || !p) return;
  const [x0, y0] = apply(inv, ...toComp(...local(e)));
  const c0 = trackCenter(l, p);
  startDrag(
    e,
    (_ev, x, y) => {
      const [lx, ly] = apply(inv, x, y);
      const [cx, cy] = trackCenter(l, p);
      if (hit.part === "move") {
        const v = [c0[0] + lx - x0, c0[1] + ly - y0];
        // with tracked keys, the key at this frame holds the new place
        setValue(c, l, p.center, v, M.time);
      } else if (hit.part === "feature") p.feature = [Math.max(3, Math.abs(lx - cx)), Math.max(3, Math.abs(ly - cy))];
      else if (hit.part === "search") p.search = [Math.max(1, Math.abs(lx - cx) - p.feature[0]), Math.max(1, Math.abs(ly - cy) - p.feature[1])];
      else p.attach = [lx - cx, ly - cy];
      changed("doc");
    },
    () => commit(before),
  );
}

// ------------------------------------------------------------ Roto Brush

/** The strokes made on one frame of one layer; a new frame or layer starts a new set (and keys the same mask). */
let roto: { layer: string; t: number; mask: string | null; strokes: RotoStroke[]; busy: boolean } | null = null;
/** brush radius, screen px */
let rotoR = 14;
let rotoLive: { pts: [number, number][]; bg: boolean; layer: string } | null = null;
let rotoAt: [number, number] | null = null;

const layerScale = (m: M2) => Math.sqrt(Math.abs(m.a * m.d - m.b * m.c)) || 1;

/** The footage layer the Roto Brush works on: the selected one, or the one under the pointer. */
function rotoLayer(c: Comp, x: number, y: number): Layer | undefined {
  const p = primary();
  if (p?.kind === "footage" && !is3D(p)) return p;
  const l = pick(c, x, y);
  return l?.kind === "footage" && !is3D(l) ? l : undefined;
}

function rotoDown(e: PointerEvent, c: Comp, x: number, y: number) {
  // Ctrl-drag sizes the brush, as in After Effects
  if (e.ctrlKey) {
    const r0 = rotoR,
      sx0 = e.clientX;
    return startDrag(e, (ev) => {
      rotoR = Math.max(2, Math.min(200, r0 + (ev.clientX - sx0) / 2));
      requestDraw();
    });
  }
  const l = rotoLayer(c, x, y);
  if (!l) return void toast(t("mo.roto.needFootage"));
  if (!M.sel.has(l.id)) selectLayer(l.id);
  if (!roto || roto.layer !== l.id || Math.abs(roto.t - M.time) > 1e-6) {
    // the next frame keys the mask the strokes made before, when there is one on this layer
    const keep = roto?.layer === l.id && roto.mask && l.masks?.some((q) => q.id === roto!.mask) ? roto.mask : null;
    roto = { layer: l.id, t: M.time, mask: keep, strokes: [], busy: false };
  }
  const inv = invert(matOf(c, l));
  if (!inv || roto.busy) return;
  rotoLive = { pts: [apply(inv, x, y)], bg: e.altKey, layer: l.id };
  startDrag(
    e,
    (_ev, px, py) => {
      rotoLive?.pts.push(apply(inv, px, py));
      rotoAt = [px, py];
      requestDraw();
    },
    () => void rotoUp(c, l),
  );
}

async function rotoUp(c: Comp, l: Layer) {
  const live = rotoLive;
  rotoLive = null;
  if (!live || !roto) return;
  // the brush's radius in the layer's own pixels
  const r = rotoR / view.s / layerScale(matOf(c, l));
  roto.strokes.push({ pts: live.pts, r, bg: live.bg || undefined });
  roto.busy = true;
  requestDraw();
  const before = begin();
  try {
    const id = await rotoBrush(c, l, roto.strokes, roto.mask);
    if (roto) roto.mask = id;
  } finally {
    if (roto) roto.busy = false;
    commit(before);
    changed("doc");
  }
}

/** The strokes of the current frame (green: the object, red: the background) and the brush. */
function drawRoto(c: Comp) {
  if (M.tool !== "roto") return;
  const g = ctx;
  const l = roto ? layerById(c, roto.layer) : undefined;
  const sets: { pts: [number, number][]; bg: boolean; r: number }[] = [];
  if (l && roto && Math.abs(roto.t - M.time) < 1e-6) for (const s of roto.strokes) sets.push({ pts: s.pts, bg: !!s.bg, r: s.r });
  const ll = rotoLive ? layerById(c, rotoLive.layer) : undefined;
  if (rotoLive && ll) sets.push({ pts: rotoLive.pts, bg: rotoLive.bg, r: 0 });
  const lay = ll ?? l;
  if (lay) {
    const m = matOf(c, lay);
    g.save();
    g.lineCap = g.lineJoin = "round";
    for (const s of sets) {
      g.strokeStyle = s.bg ? "rgba(229,83,75,0.55)" : "rgba(95,191,127,0.55)";
      g.lineWidth = s.r ? s.r * 2 * view.s * layerScale(m) : rotoR * 2;
      g.beginPath();
      s.pts.forEach(([x, y], i) => {
        const [sx, sy] = toScreen(...apply(m, x, y));
        if (i) g.lineTo(sx, sy);
        else g.moveTo(sx, sy);
      });
      if (s.pts.length === 1) g.lineTo(...toScreen(...apply(m, s.pts[0][0] + 0.01, s.pts[0][1])));
      g.stroke();
    }
    g.restore();
  }
  if (rotoAt) {
    const [sx, sy] = toScreen(...rotoAt);
    g.save();
    g.strokeStyle = roto?.busy ? "rgba(255,255,255,0.4)" : "#fff";
    g.beginPath();
    g.arc(sx, sy, rotoR, 0, Math.PI * 2);
    g.stroke();
    g.restore();
  }
}

/** Remembers where the brush is, to draw its circle. */
function rotoHover(e: PointerEvent) {
  if (M.tool !== "roto") return;
  rotoAt = toComp(...local(e));
  requestDraw();
}

// ------------------------------------------------------------ puppet

const PIN_COLOR: Record<PinKind, string> = { d: "#f2c94c", s: "#e5534b", o: "#4ea0f0" };
/** The selected pin of a Puppet effect (Delete removes it). */
let pinSel: { layer: string; fx: string; pin: string } | null = null;

const isPuppetTool = (tl: Tool) => tl === "puppet" || tl === "pstarch" || tl === "poverlap";
const puppetOf = (l: Layer): Effect | undefined => l.fx.find((e) => e.type === "m.puppet");

/** A Puppet effect now: its values, mesh (once drawn), pins and the mesh bent by them. */
function puppetNow(c: Comp, l: Layer, e: Effect) {
  const k = layerLocal(l, M.time);
  const v: Record<string, number[]> = {};
  for (const [key, p] of Object.entries(e.params)) v[key] = propValue(p, k, p.v, c, l, `fx:${e.id}:${key}`);
  const size = naturalOf(c, l);
  const mesh = meshOf(v, e.data, size);
  const pins = pinsOf(e.data);
  const now = pinsNow(v, e.data);
  const bent = mesh && e.on ? bend(mesh, now) : null;
  /** where a pin shows: a deform pin at its position, the others where their point of the layer went */
  const at = (i: number): [number, number] => {
    const p = now[i];
    if (p.kind === "d" || !mesh || !bent) return p.pos;
    return bentPoint(mesh, bent, p.rest[0], p.rest[1]) ?? p.pos;
  };
  return { v, size, mesh, pins, now, bent, at };
}

/** The mesh (when shown) and the pins of the selected layers' Puppet. */
function drawPuppet(c: Comp, l: Layer, m: M2) {
  const e = puppetOf(l);
  if (!e) return;
  const pn = puppetNow(c, l, e);
  const g = ctx;
  g.save();
  if (pn.mesh && (e.data?.showMesh === "1" || isPuppetTool(M.tool))) {
    const pos = pn.bent?.pos ?? pn.mesh.v;
    g.strokeStyle = e.data?.showMesh === "1" ? "rgba(242,201,76,0.55)" : "rgba(242,201,76,0.18)";
    g.lineWidth = 1;
    g.beginPath();
    const tri = pn.mesh.t;
    for (let k = 0; k < tri.length; k += 3) {
      const a = toScreen(...apply(m, pos[tri[k] * 2], pos[tri[k] * 2 + 1]));
      const b = toScreen(...apply(m, pos[tri[k + 1] * 2], pos[tri[k + 1] * 2 + 1]));
      const cc = toScreen(...apply(m, pos[tri[k + 2] * 2], pos[tri[k + 2] * 2 + 1]));
      g.moveTo(...a);
      g.lineTo(...b);
      g.lineTo(...cc);
      g.closePath();
    }
    g.stroke();
  }
  const sc = view.s * layerScale(m);
  pn.pins.forEach((p, i) => {
    const [sx, sy] = toScreen(...apply(m, ...pn.at(i)));
    const sel = pinSel?.fx === e.id && pinSel.pin === p.id;
    if (p.kind === "o") {
      g.setLineDash([4, 3]);
      g.strokeStyle = "rgba(78,160,240,0.7)";
      g.beginPath();
      g.arc(sx, sy, Math.max(2, (pn.now[i].ext ?? 0) * sc), 0, Math.PI * 2);
      g.stroke();
      g.setLineDash([]);
    }
    g.fillStyle = PIN_COLOR[p.kind];
    g.strokeStyle = sel ? "#fff" : "rgba(0,0,0,0.7)";
    g.lineWidth = sel ? 2 : 1;
    g.beginPath();
    g.arc(sx, sy, 5, 0, Math.PI * 2);
    g.fill();
    g.stroke();
  });
  g.restore();
}

/** The pin of a selected layer's Puppet under a screen point. */
function pinHit(c: Comp, sx: number, sy: number): { l: Layer; e: Effect; pin: PinInfo } | null {
  for (const l of selLayers()) {
    const e = puppetOf(l);
    if (!e || !layerOn(l, M.time) || l.hidden) continue;
    const m = matOf(c, l);
    const pn = puppetNow(c, l, e);
    for (let i = pn.pins.length - 1; i >= 0; i--) {
      const [px, py] = toScreen(...apply(m, ...pn.at(i)));
      if (Math.hypot(px - sx, py - sy) < 8) return { l, e, pin: pn.pins[i] };
    }
  }
  return null;
}

/** The layer a puppet tool works on: the selected one under the pointer, else the top one there. */
function puppetLayer(c: Comp, x: number, y: number): Layer | undefined {
  const ok = (l: Layer | undefined) => !!l && !is3D(l) && ["footage", "solid", "text", "shape", "comp"].includes(l.kind) && layerOn(l, M.time) && !l.hidden && !l.locked;
  const p = primary();
  if (ok(p)) {
    const inv = invert(matOf(c, p!));
    const n = naturalOf(c, p!);
    if (inv) {
      const [lx, ly] = apply(inv, x, y);
      if (lx >= 0 && ly >= 0 && lx <= n[0] && ly <= n[1]) return p;
    }
  }
  const l = pick(c, x, y);
  return ok(l) ? l : undefined;
}

function puppetDown(e: PointerEvent, c: Comp, sx: number, sy: number, x: number, y: number) {
  const hit = pinHit(c, sx, sy);
  if (hit) {
    pinSel = { layer: hit.l.id, fx: hit.e.id, pin: hit.pin.id };
    changed("view");
    return pinDrag(e, c, hit.l, hit.e, hit.pin);
  }
  const l = puppetLayer(c, x, y);
  if (!l) return void toast(t("mo.puppet.needLayer"));
  if (!M.sel.has(l.id)) selectLayer(l.id);
  const inv = invert(matOf(c, l));
  if (!inv) return;
  const lp = apply(inv, x, y);
  const old = puppetOf(l);
  const pn = old ? puppetNow(c, l, old) : null;
  // a pin goes on the mesh: where the point under the pointer was on the unbent layer
  let rest: [number, number] = lp;
  if (pn?.mesh) {
    const r = restPoint(pn.mesh, pn.bent, lp[0], lp[1]);
    if (!r) return void toast(t("mo.puppet.offMesh"));
    rest = r;
  }
  const kind: PinKind = M.tool === "pstarch" ? "s" : M.tool === "poverlap" ? "o" : "d";
  let made: { e: Effect; pin: PinInfo } | null = null;
  edit(() => {
    let fx = puppetOf(l);
    if (!fx) {
      fx = newMfx("m.puppet", naturalOf(c, l));
      l.fx.push(fx);
    }
    const data = (fx.data ??= {});
    const pins = pinsOf(data);
    const id = uid("p");
    const n = pins.filter((p) => p.kind === kind).length + 1;
    const ru = getLang() === "ru";
    const base = kind === "d" ? (ru ? "Булавка" : "Puppet Pin") : kind === "s" ? (ru ? "Жёсткость" : "Starch Pin") : ru ? "Перекрытие" : "Overlap Pin";
    const pin: PinInfo = { id, kind, name: `${base} ${n}`, rest };
    if (kind === "d") {
      // a deform pin is keyed where it is put, as After Effects does
      const p = prop(lp);
      putKey(p, layerLocal(l, M.time), lp, c.fps);
      fx.params[pinKey.pos(id)] = p;
    } else fx.params[pinKey.pos(id)] = prop(rest);
    if (kind === "s") fx.params[pinKey.amt(id)] = prop([0.5]);
    if (kind === "o") {
      const cell = pn?.mesh ? Math.max(pn.mesh.w / pn.mesh.cols, pn.mesh.h / pn.mesh.rows) : 30;
      fx.params[pinKey.front(id)] = prop([50]);
      fx.params[pinKey.ext(id)] = prop([Math.round(Math.max(15, cell * 1.5))]);
    }
    writePins(data, [...pins, pin]);
    M.open.add(l.id);
    M.open.add(`${l.id}/fx`);
    M.open.add(`${l.id}/fx/${fx.id}`);
    made = { e: fx, pin };
  });
  if (!made) return;
  const { e: fx, pin } = made as { e: Effect; pin: PinInfo };
  pinSel = { layer: l.id, fx: fx.id, pin: pin.id };
  changed("view");
  pinDrag(e, c, l, fx, pin);
}

/** Drags a pin: a deform pin's position follows the pointer; a starch or overlap pin moves on the unbent layer. */
function pinDrag(e: PointerEvent, c: Comp, l: Layer, fx: Effect, pin: PinInfo) {
  const before = begin();
  const path = `fx:${fx.id}:${pinKey.pos(pin.id)}`;
  startDrag(
    e,
    (_ev, x, y) => {
      const inv = invert(matOf(c, l));
      const p = propOf(l, path);
      if (!inv || !p) return;
      let at = apply(inv, x, y);
      if (pin.kind !== "d") {
        const pn = puppetNow(c, l, fx);
        const r = pn.mesh ? restPoint(pn.mesh, pn.bent, at[0], at[1]) : at;
        if (!r) return;
        at = r;
      }
      setValue(c, l, p, at, M.time);
      changed("doc");
    },
    () => commit(before),
  );
}

/** Removes the selected Puppet pin with its values; false when none is selected. */
export function deletePin(): boolean {
  const c = comp();
  const l = layerById(c, pinSel?.layer);
  const fx = l?.fx.find((e) => e.id === pinSel?.fx);
  if (!c || !l || !fx?.data || !pinSel || !isPuppetTool(M.tool) || !M.sel.has(l.id)) return false;
  const id = pinSel.pin;
  edit(() => {
    writePins(fx.data!, pinsOf(fx.data).filter((p) => p.id !== id));
    for (const key of [pinKey.pos(id), pinKey.amt(id), pinKey.front(id), pinKey.ext(id)]) delete fx.params[key];
    M.selKeys = M.selKeys.filter((r) => !(r.layer === l.id && r.prop.startsWith(`fx:${fx.id}:`) && r.prop.endsWith(`_${id}`)));
  });
  pinSel = null;
  return true;
}
