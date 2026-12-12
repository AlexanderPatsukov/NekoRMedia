// The graph editor, laid over the key rows of the Graphics tab's timeline (as After Effects' Graph Editor): the
// curves of the picked properties over time. The value graph draws each dimension, the speed graph how fast the
// property changes. Keys are picked and dragged (in time, and in value on the value graph); the handles beside a
// picked key bend the speed curve on that side of it: farther out is more influence, up and down is faster or slower.
import { t } from "../i18n";
import type { Keyframe, Prop } from "../model";
import { h, icon } from "../ui";
import { defLabel, defOf } from "./controls";
import { easeOf, keyedValue, segmentHandles, setEase, speedAt } from "./curves";
import { animated, moveKeys, propOf } from "./keys";
import { isSpatial, type Comp, type Layer } from "./model";
import { begin, M, changed, comp, commit, layerById, onChange, setTime, type KeyRef } from "./state";

export interface GraphHost {
  /** composition seconds -> x in the graph (the timeline's scale and scroll) */
  xOf: (time: number) => number;
  tOf: (x: number) => number;
  /** seconds a pixel */
  spp: () => number;
  zoomAt: (x: number, factor: number) => void;
  scrollBy: (dx: number) => void;
}

interface Curve {
  l: Layer;
  path: string;
  p: Prop;
  /** dimension drawn (value graph), -1: the speed */
  dim: number;
  color: string;
  lo: number;
  hi: number;
  label: string;
}

const DIM_COLORS = ["#e5534b", "#5fbf7f", "#4ea0f0", "#e4d84c"];
const PROP_COLORS = ["#e5534b", "#5fbf7f", "#4ea0f0", "#e4d84c", "#c97a9a", "#e7c19e", "#a9cbc7", "#8e7cf0"];

let host: GraphHost;
let root: HTMLElement;
let canvas: HTMLCanvasElement;
let modeBtn: HTMLElement;
let curves: Curve[] = [];
let rubber: { x0: number; y0: number; x1: number; y1: number } | null = null;
const PAD_T = 16,
  PAD_B = 16;

export function buildGraph(hst: GraphHost): HTMLElement {
  host = hst;
  canvas = h("canvas", { class: "mo-graph-cv" });
  modeBtn = h("button", { class: "btn sm", onclick: () => ((M.graphMode = M.graphMode === "value" ? "speed" : "value"), drawGraph()) });
  const bar = h(
    "div",
    { class: "mo-graph-bar" },
    modeBtn,
    h("span", { class: "mo-graph-hint" }, t("mo.graphHint")),
  );
  root = h("div", { class: "mo-graph", hidden: true }, canvas, bar);
  canvas.addEventListener("pointerdown", down);
  canvas.addEventListener("dblclick", dbl);
  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    const r = canvas.getBoundingClientRect();
    if (e.ctrlKey || e.metaKey) host.zoomAt(e.clientX - r.left, Math.pow(1.0015, -e.deltaY));
    else host.scrollBy(e.deltaX || e.deltaY);
  }, { passive: false });
  new ResizeObserver(() => drawGraph()).observe(root);
  onChange("doc", drawGraph);
  onChange("sel", drawGraph);
  onChange("time", drawGraph);
  return root;
}

export function showGraph(v: boolean) {
  root.hidden = !v;
  if (v) drawGraph();
}

// ------------------------------------------------------------ what is shown

const gkey = (l: Layer, path: string) => `${l.id}|${path}`;

/** The properties in the graph: the picked ones, or every animated property of the selected layers. */
function shownProps(c: Comp): { l: Layer; path: string; p: Prop }[] {
  const out: { l: Layer; path: string; p: Prop }[] = [];
  if (M.graphSel.size) {
    for (const k of M.graphSel) {
      const [id, path] = k.split("|");
      const l = layerById(c, id);
      const p = l ? propOf(l, path) : undefined;
      if (l && p) out.push({ l, path, p });
    }
    if (out.length) return out;
  }
  for (const l of c.layers) if (M.sel.has(l.id)) for (const { path, p } of animated(l)) out.push({ l, path, p });
  return out;
}

function buildCurves(c: Comp, t0: number, t1: number): Curve[] {
  const list: Curve[] = [];
  shownProps(c).forEach(({ l, path, p }, pi) => {
    const info = defOf(c, l, path);
    const kind = (info?.def as { kind?: string } | undefined)?.kind ?? "num";
    if (kind === "path" || kind === "color" || kind === "choice") return;
    const name = info ? defLabel(info.def) : path === "remap" ? t("mo.remap") : path;
    const sp = isSpatial(path);
    const local0 = t0 - l.start,
      local1 = t1 - l.start;
    const steps = 120;
    if (M.graphMode === "speed") {
      let hi = 1e-9;
      for (let i = 0; i <= steps; i++) hi = Math.max(hi, speedAt(p, local0 + ((local1 - local0) * i) / steps, sp));
      list.push({ l, path, p, dim: -1, color: PROP_COLORS[pi % PROP_COLORS.length], lo: 0, hi: hi * 1.1, label: `${l.name}: ${name}` });
      return;
    }
    const dims = (p.anim && p.keys.length ? p.keys[0].v : p.v).length;
    // one vertical scale for the property (its dimensions compare)
    let lo = Infinity,
      hi = -Infinity;
    const take = (v: number[]) => v.forEach((x) => ((lo = Math.min(lo, x)), (hi = Math.max(hi, x))));
    for (let i = 0; i <= steps; i++) take(keyedValue(p, local0 + ((local1 - local0) * i) / steps, sp));
    if (p.anim) for (const k of p.keys) take(k.v);
    if (!Number.isFinite(lo)) return;
    if (hi - lo < 1e-6) ((lo -= 1), (hi += 1));
    const m = (hi - lo) * 0.08;
    for (let d = 0; d < dims; d++)
      list.push({ l, path, p, dim: d, color: dims > 1 ? DIM_COLORS[d % DIM_COLORS.length] : PROP_COLORS[pi % PROP_COLORS.length], lo: lo - m, hi: hi + m, label: `${l.name}: ${name}` });
  });
  return list;
}

// ------------------------------------------------------------ drawing

const H = () => canvas.clientHeight;
const yOf = (cv: Curve, v: number) => PAD_T + (1 - (v - cv.lo) / Math.max(1e-12, cv.hi - cv.lo)) * (H() - PAD_T - PAD_B);
const vOf = (cv: Curve, y: number) => cv.lo + (1 - (y - PAD_T) / Math.max(1, H() - PAD_T - PAD_B)) * (cv.hi - cv.lo);

/** A curve's number at layer seconds `local` (a dimension of the value, or the speed). */
function sample(cv: Curve, local: number): number {
  const sp = isSpatial(cv.path);
  return cv.dim < 0 ? speedAt(cv.p, local, sp) : (keyedValue(cv.p, local, sp)[cv.dim] ?? 0);
}

/** The steady speed of a segment (value units a second): the scale the speed handles work in. */
function segSpeed(cv: Curve, a: Keyframe, b: Keyframe): number {
  const dt = Math.max(1e-9, b.t - a.t);
  if (cv.dim >= 0) return ((b.v[cv.dim] ?? 0) - (a.v[cv.dim] ?? 0)) / dt;
  // along the motion path: its length; else the size of the change
  const sp = isSpatial(cv.path);
  let len = 0;
  let prev = keyedValue(cv.p, a.t, sp);
  for (let i = 1; i <= 32; i++) {
    const cur = keyedValue(cv.p, a.t + (dt * i) / 32, sp);
    len += Math.hypot(...cur.map((x, n) => x - (prev[n] ?? 0)));
    prev = cur;
  }
  return len / dt;
}

interface HandleHit {
  cv: Curve;
  key: Keyframe;
  side: "in" | "out";
  x: number;
  y: number;
  /** the key at the other end of the segment */
  other: Keyframe;
}

/** The handles of the picked keys on curve `cv`, where they are drawn. */
function handlesOf(cv: Curve): HandleHit[] {
  const out: HandleHit[] = [];
  const ks = cv.p.anim ? cv.p.keys : [];
  ks.forEach((k, i) => {
    if (!isSel(cv.l, cv.path, k.id)) return;
    const prev = ks[i - 1],
      next = ks[i + 1];
    if (next && k.interp !== "hold") out.push(handlePos(cv, k, next, "out"));
    if (prev && prev.interp !== "hold") out.push(handlePos(cv, prev, k, "in"));
  });
  return out;
}

function handlePos(cv: Curve, a: Keyframe, b: Keyframe, side: "in" | "out"): HandleHit {
  const [x1, y1, x2, y2] = segmentHandles(a, b);
  const dt = b.t - a.t;
  const key = side === "out" ? a : b;
  const other = side === "out" ? b : a;
  const tx = cv.l.start + (side === "out" ? a.t + x1 * dt : a.t + x2 * dt);
  let y: number;
  if (cv.dim >= 0) {
    const va = a.v[cv.dim] ?? 0,
      vb = b.v[cv.dim] ?? 0;
    y = yOf(cv, va + (vb - va) * (side === "out" ? y1 : y2));
  } else {
    // on the speed graph a handle sits at the key's speed on that side
    const [, slope] = easeOf(key, side);
    y = yOf(cv, Math.abs(slope * segSpeed(cv, a, b)));
  }
  return { cv, key, side, x: host.xOf(tx), y, other };
}

function keyPos(cv: Curve, k: Keyframe): [number, number] {
  const x = host.xOf(cv.l.start + k.t);
  if (cv.dim >= 0) return [x, yOf(cv, k.v[cv.dim] ?? 0)];
  return [x, yOf(cv, sample(cv, k.t))];
}

const isSel = (l: Layer, path: string, id: string) => M.selKeys.some((r) => r.layer === l.id && r.prop === path && r.key === id);

export function drawGraph() {
  if (!root || root.hidden) return;
  modeBtn.replaceChildren(icon("spline", 13), t(M.graphMode === "value" ? "mo.graphValue" : "mo.graphSpeed"));
  const c = comp();
  const dpr = devicePixelRatio || 1;
  const w = canvas.clientWidth,
    hh = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(hh * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(hh * dpr);
  }
  const g = canvas.getContext("2d")!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, hh);
  g.fillStyle = "#1b1d21";
  g.fillRect(0, 0, w, hh);
  if (!c) return;
  const t0 = host.tOf(0),
    t1 = host.tOf(w);
  curves = buildCurves(c, t0, t1);
  // grid: time lines every second-ish, the composition's end
  g.strokeStyle = "rgba(255,255,255,0.05)";
  g.lineWidth = 1;
  const step = [1 / c.fps, 5 / c.fps, 0.5, 1, 2, 5, 10, 30, 60].find((s) => s / host.spp() >= 60) ?? 120;
  g.beginPath();
  for (let s = Math.ceil(t0 / step) * step; s <= t1; s += step) {
    const x = Math.round(host.xOf(s)) + 0.5;
    g.moveTo(x, 0);
    g.lineTo(x, hh);
  }
  for (let i = 1; i < 4; i++) {
    const y = Math.round(PAD_T + ((hh - PAD_T - PAD_B) * i) / 4) + 0.5;
    g.moveTo(0, y);
    g.lineTo(w, y);
  }
  g.stroke();
  const xe = host.xOf(c.dur);
  if (xe < w) {
    g.fillStyle = "rgba(0,0,0,0.35)";
    g.fillRect(xe, 0, w - xe, hh);
  }
  if (!curves.length) {
    g.fillStyle = "#8a8a8a";
    g.font = "12px system-ui, sans-serif";
    g.fillText(t("mo.graphEmpty"), 12, 28);
    return;
  }
  // curves
  for (const cv of curves) {
    g.strokeStyle = cv.color;
    g.lineWidth = 1.5;
    g.beginPath();
    for (let x = 0; x <= w; x += 2) {
      const y = yOf(cv, sample(cv, host.tOf(x) - cv.l.start));
      if (x === 0) g.moveTo(x, y);
      else g.lineTo(x, y);
    }
    g.stroke();
  }
  // handles of the picked keys, then the keys
  for (const cv of curves)
    for (const hd of handlesOf(cv)) {
      const [kx, ky] = keyPos(cv, hd.key);
      g.strokeStyle = "#ffd84a";
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(kx, ky);
      g.lineTo(hd.x, hd.y);
      g.stroke();
      g.fillStyle = "#ffd84a";
      g.beginPath();
      g.arc(hd.x, hd.y, 3.5, 0, Math.PI * 2);
      g.fill();
    }
  for (const cv of curves) {
    if (!cv.p.anim) continue;
    for (const k of cv.p.keys) {
      const [x, y] = keyPos(cv, k);
      const on = isSel(cv.l, cv.path, k.id);
      g.fillStyle = on ? "#ffd84a" : "#1b1d21";
      g.strokeStyle = on ? "#ffd84a" : cv.color;
      g.lineWidth = 1.5;
      g.fillRect(x - 3.5, y - 3.5, 7, 7);
      g.strokeRect(x - 3.5, y - 3.5, 7, 7);
    }
  }
  // the playhead
  const xp = Math.round(host.xOf(M.time)) + 0.5;
  g.strokeStyle = "#4ea0f0";
  g.beginPath();
  g.moveTo(xp, 0);
  g.lineTo(xp, hh);
  g.stroke();
  // names and the range of the first property
  g.font = "11px system-ui, sans-serif";
  const seen = new Set<string>();
  let ly = 14;
  for (const cv of curves) {
    const k = gkey(cv.l, cv.path);
    if (seen.has(k)) continue;
    seen.add(k);
    g.fillStyle = cv.dim >= 0 && curves.filter((q) => q.p === cv.p).length > 1 ? "#c9c9c9" : cv.color;
    g.fillText(cv.label, 8, ly);
    ly += 14;
  }
  const f = curves[0];
  g.fillStyle = "#7a7a7a";
  g.fillText(fmt(f.hi), w - 60, PAD_T + 10);
  g.fillText(fmt(f.lo), w - 60, hh - PAD_B - 2);
  if (rubber) {
    g.setLineDash([4, 3]);
    g.strokeStyle = "#fff";
    g.strokeRect(Math.min(rubber.x0, rubber.x1), Math.min(rubber.y0, rubber.y1), Math.abs(rubber.x1 - rubber.x0), Math.abs(rubber.y1 - rubber.y0));
    g.setLineDash([]);
  }
}
const fmt = (v: number) => (Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(2));

// ------------------------------------------------------------ pointer

function at(e: PointerEvent | MouseEvent): [number, number] {
  const r = canvas.getBoundingClientRect();
  return [e.clientX - r.left, e.clientY - r.top];
}

function keyHit(x: number, y: number): { cv: Curve; k: Keyframe } | null {
  for (let i = curves.length - 1; i >= 0; i--) {
    const cv = curves[i];
    if (!cv.p.anim) continue;
    for (const k of cv.p.keys) {
      const [kx, ky] = keyPos(cv, k);
      if (Math.abs(kx - x) <= 6 && Math.abs(ky - y) <= 6) return { cv, k };
    }
  }
  return null;
}

function handleHit(x: number, y: number): HandleHit | null {
  for (const cv of curves) for (const hd of handlesOf(cv)) if (Math.hypot(hd.x - x, hd.y - y) <= 6) return hd;
  return null;
}

function down(e: PointerEvent) {
  const c = comp();
  if (!c || e.button !== 0) return;
  const [x, y] = at(e);
  const hd = handleHit(x, y);
  if (hd) return handleDrag(e, c, hd);
  const hit = keyHit(x, y);
  if (hit) return keyDrag(e, c, hit.cv, hit.k);
  // empty space: a rubber band picks keys; a plain click moves the playhead
  if (!e.shiftKey) M.selKeys = [];
  rubber = { x0: x, y0: y, x1: x, y1: y };
  canvas.setPointerCapture(e.pointerId);
  const mv = (ev: PointerEvent) => {
    const [x1, y1] = at(ev);
    rubber = { ...rubber!, x1, y1 };
    drawGraph();
  };
  const up = () => {
    canvas.removeEventListener("pointermove", mv);
    canvas.removeEventListener("pointerup", up);
    const r = rubber!;
    rubber = null;
    if (Math.hypot(r.x1 - r.x0, r.y1 - r.y0) < 3) {
      setTime(Math.max(0, host.tOf(r.x0)));
      changed("doc");
      return;
    }
    const [ax, bx] = [Math.min(r.x0, r.x1), Math.max(r.x0, r.x1)],
      [ay, by] = [Math.min(r.y0, r.y1), Math.max(r.y0, r.y1)];
    const picked: KeyRef[] = [...M.selKeys];
    for (const cv of curves)
      if (cv.p.anim)
        for (const k of cv.p.keys) {
          const [kx, ky] = keyPos(cv, k);
          if (kx >= ax && kx <= bx && ky >= ay && ky <= by && !picked.some((q) => q.key === k.id)) picked.push({ layer: cv.l.id, prop: cv.path, key: k.id });
        }
    M.selKeys = picked;
    changed("doc");
  };
  canvas.addEventListener("pointermove", mv);
  canvas.addEventListener("pointerup", up);
}

/** Drags keys: in time (by frames) and, on the value graph, the dragged dimension's value. */
function keyDrag(e: PointerEvent, c: Comp, cv: Curve, k: Keyframe) {
  const on = isSel(cv.l, cv.path, k.id);
  if (e.shiftKey) M.selKeys = on ? M.selKeys.filter((q) => q.key !== k.id) : [...M.selKeys, { layer: cv.l.id, prop: cv.path, key: k.id }];
  else if (!on) M.selKeys = [{ layer: cv.l.id, prop: cv.path, key: k.id }];
  const before = begin();
  const [x0, y0] = at(e);
  const v0 = new Map<Keyframe, number>();
  // the picked keys on this property move in value with the dragged one
  if (cv.dim >= 0) for (const q of cv.p.keys) if (isSel(cv.l, cv.path, q.id)) v0.set(q, q.v[cv.dim] ?? 0);
  const lo = cv.lo,
    hi = cv.hi;
  let lastDt = 0;
  let moved = false;
  canvas.setPointerCapture(e.pointerId);
  const mv = (ev: PointerEvent) => {
    const [x, y] = at(ev);
    if (!moved && Math.hypot(x - x0, y - y0) < 3) return;
    moved = true;
    // vertical or horizontal only with Shift
    let dx = x - x0,
      dy = y - y0;
    if (ev.shiftKey) Math.abs(dx) > Math.abs(dy) ? (dy = 0) : (dx = 0);
    const dt = Math.round((dx * host.spp()) * c.fps) / c.fps;
    if (dt !== lastDt) {
      const step = dt - lastDt;
      lastDt = dt;
      for (const ref of M.selKeys) {
        const l = layerById(c, ref.layer);
        const p = l ? propOf(l, ref.prop) : undefined;
        if (p) moveKeys(p, new Set([ref.key]), step, c.fps);
      }
    }
    if (cv.dim >= 0) {
      const dv = ((-dy) / Math.max(1, H() - PAD_T - PAD_B)) * (hi - lo);
      for (const [q, v] of v0) {
        q.v = q.v.slice();
        q.v[cv.dim] = v + dv;
      }
    }
    changed("doc");
  };
  const up = () => {
    canvas.removeEventListener("pointermove", mv);
    canvas.removeEventListener("pointerup", up);
    if (moved) commit(before);
    else {
      setTime(cv.l.start + k.t);
    }
    changed("doc");
  };
  canvas.addEventListener("pointermove", mv);
  canvas.addEventListener("pointerup", up);
}

/** Drags a speed handle: its distance along time is the influence, its height the speed on that side of the key. */
function handleDrag(e: PointerEvent, c: Comp, hd: HandleHit) {
  const before = begin();
  const { cv, key, side, other } = hd;
  const [a, b] = side === "out" ? [key, other] : [other, key];
  const dt = Math.max(1e-9, b.t - a.t);
  const keysT = cv.l.start;
  canvas.setPointerCapture(e.pointerId);
  const mv = (ev: PointerEvent) => {
    const [x, y] = at(ev);
    const tl = host.tOf(x) - keysT;
    const inf = side === "out" ? (tl - a.t) / dt : (b.t - tl) / dt;
    let slope = easeOf(key, side)[1];
    if (cv.dim >= 0) {
      const va = a.v[cv.dim] ?? 0,
        vb = b.v[cv.dim] ?? 0;
      const dv = vb - va;
      if (Math.abs(dv) > 1e-9) {
        // the handle's height as a fraction of the change, over its reach: the slope
        const f = (vOf(cv, y) - va) / dv;
        const reach = Math.max(0.01, Math.min(1, inf));
        slope = side === "out" ? f / reach : (1 - f) / reach;
      }
    } else {
      const avg = segSpeed(cv, a, b);
      if (Math.abs(avg) > 1e-9) slope = Math.max(0, vOf(cv, y)) / Math.abs(avg);
    }
    setEase(key, side, [Math.max(0.01, Math.min(1, inf)), slope]);
    changed("doc");
  };
  const up = () => {
    canvas.removeEventListener("pointermove", mv);
    canvas.removeEventListener("pointerup", up);
    commit(before);
    changed("doc");
  };
  canvas.addEventListener("pointermove", mv);
  canvas.addEventListener("pointerup", up);
  void c;
}

/** A double click on a curve adds a key there (value graph), as in After Effects with the pen. */
function dbl(e: MouseEvent) {
  const c = comp();
  if (!c) return;
  const [x, y] = at(e);
  if (keyHit(x, y)) return;
  for (const cv of curves) {
    const local = host.tOf(x) - cv.l.start;
    if (Math.abs(yOf(cv, sample(cv, local)) - y) > 5) continue;
    const before = begin();
    const tt = Math.round(local * c.fps) / c.fps;
    const p = cv.p;
    if (!p.anim) break;
    if (p.keys.some((k) => Math.abs(k.t - tt) < 0.5 / c.fps)) break;
    const v = keyedValue(p, tt, isSpatial(cv.path)).slice();
    const prev = [...p.keys].reverse().find((k) => k.t < tt);
    const nk: Keyframe = { id: `k${Math.random().toString(36).slice(2, 10)}`, t: tt, v, interp: prev?.interp ?? "linear" };
    p.keys.push(nk);
    p.keys.sort((q, r) => q.t - r.t);
    M.selKeys = [{ layer: cv.l.id, prop: cv.path, key: nk.id }];
    commit(before);
    changed("doc");
    return;
  }
}

/** Puts a property in the graph (with Ctrl: adds it to the ones shown). */
export function graphPick(l: Layer, path: string, add: boolean) {
  const k = gkey(l, path);
  if (add) {
    if (M.graphSel.has(k)) M.graphSel.delete(k);
    else M.graphSel.add(k);
  } else M.graphSel = new Set([k]);
  changed("sel");
}
export const graphPicked = (l: Layer, path: string) => M.graphSel.has(gkey(l, path));
