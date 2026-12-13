// Program monitor: GPU canvas compositing of the sequence at the playhead + on-canvas transform gizmo.
import { planFrame, shakeOffset, type LayerDraw } from "./fx";
import { GLRenderer, type BlendMode, type Mat, type Src } from "./gl";
import { t } from "./i18n";
import { ensureProp, propAt, setPropValue } from "./keyframes";
import type { Clip, Project, PropName } from "./model";
import { MAX_NEST_DEPTH, clipEnd, nestedProject, sequenceDuration } from "./model";
import { rt } from "./media";
import { buildScopes, updateScopes } from "./scopes";
import { consumeDirty, invalidate, layerOnScreen, onTick, onViewScale, pause, play, previewRes, setPreviewRes, togglePlay, videoFor, type PreviewRes } from "./player";
import { S, commit, emit, on, primaryClip, selectClip, setTime, snapshot, trackById } from "./store";
import { rasterRatio, renderText } from "./text";
import { hitLayer, layerXf, toLayer, toSeq, type LayerXf } from "./transform";
import { h, icon, iconButton, select, timecode } from "./ui";

const BLUE = "#2d8ceb";
const GUIDE = "#e04fd0";

let canvas: HTMLCanvasElement;
let glCanvas: HTMLCanvasElement;
let gl: GLRenderer | null = null;
let ctx: CanvasRenderingContext2D;
let wrap: HTMLElement;
let tcEl: HTMLElement;
let durEl: HTMLElement;
let playBtn: HTMLButtonElement;
let emptyHint: HTMLElement;
let zoomMode: "fit" | number = "fit";
let pan = { x: 0, y: 0 };
let safe = false;
let guides: { v: number[]; h: number[] } = { v: [], h: [] };
let view = { s: 1, ox: 0, oy: 0, cw: 0, ch: 0 };
let scrubCv: HTMLCanvasElement;

export function buildMonitor(host: HTMLElement) {
  glCanvas = h("canvas", { class: "mon-canvas mon-gl" });
  try {
    gl = new GLRenderer(glCanvas);
    gl.onReady = () => invalidate();
  } catch (e) {
    console.error(e);
  }
  canvas = h("canvas", { class: "mon-canvas", "aria-label": t("panel.program") });
  ctx = canvas.getContext("2d")!;
  emptyHint = h("div", { class: "mon-empty" }, icon("clipboard", 20), h("span", {}, t("mon.empty")));
  const scopes = buildScopes(() => invalidate());
  wrap = h("div", { class: "mon-wrap" }, glCanvas, canvas, emptyHint, scopes.overlay);
  tcEl = h("span", { class: "tc tc-blue" }, "00:00:00:00");
  durEl = h("span", { class: "tc tc-dim" }, "00:00:00:00");
  playBtn = iconButton("play", t("mon.play"), () => togglePlay(), "ibtn-lg");
  const zoomSel = select(
    [["fit", t("mon.fit")], ["0.1", "10%"], ["0.25", "25%"], ["0.5", "50%"], ["1", "100%"], ["2", "200%"]],
    "fit",
    (v) => {
      zoomMode = v === "fit" ? "fit" : parseFloat(v);
      pan = { x: 0, y: 0 };
      invalidate();
    },
  );
  zoomSel.classList.add("sel-sm");
  // playback resolution of the own decoder: auto follows each layer's size on screen
  const resSel = select(
    [["auto", t("mon.resAuto")], ["1", "100%"], ["0.5", "50%"], ["0.25", "25%"]],
    previewRes(),
    (v) => setPreviewRes(v as PreviewRes),
  );
  resSel.classList.add("sel-sm");
  resSel.title = t("mon.res");
  onViewScale(() => view.s * (devicePixelRatio || 1));
  const safeBtn = iconButton("safe", t("mon.safe"), () => {
    safe = !safe;
    safeBtn.classList.toggle("on", safe);
    invalidate();
  });
  const bar = h(
    "div",
    { class: "mon-bar" },
    h("div", { class: "mon-bar-l" }, tcEl, zoomSel, resSel, scopes.picker),
    h(
      "div",
      { class: "mon-bar-c" },
      iconButton("toStart", t("mon.markIn"), () => markIn()),
      iconButton("toEnd", t("mon.markOut"), () => markOut()),
      h("span", { class: "gap" }),
      iconButton("skipBack", t("mon.toStart"), () => setTime(0)),
      iconButton("stepBack", t("mon.stepBack"), () => step(-1)),
      playBtn,
      iconButton("stepForward", t("mon.stepFwd"), () => step(1)),
      iconButton("skipForward", t("mon.toEnd"), () => setTime(sequenceDuration(S.project))),
      h("span", { class: "gap" }),
      safeBtn,
    ),
    h("div", { class: "mon-bar-r" }, durEl),
  );
  scrubCv = h("canvas", { class: "mon-scrub", "aria-label": "Program scrub bar" });
  scrubCv.addEventListener("pointerdown", onScrubDown);
  new ResizeObserver(() => drawScrub()).observe(scrubCv);
  host.append(wrap, scrubCv, bar);

  new ResizeObserver(() => invalidate()).observe(wrap);
  canvas.addEventListener("pointerdown", onDown);
  canvas.addEventListener("pointermove", onHover);
  canvas.addEventListener("dblclick", onDbl);
  canvas.addEventListener("wheel", onWheel, { passive: false });

  on("time", () => {
    tcEl.textContent = timecode(S.time, S.project.seq.fps);
    drawScrub();
    invalidate();
  });
  on("view", drawScrub);
  on("project", () => {
    durEl.textContent = timecode(sequenceDuration(S.project), S.project.seq.fps);
    emptyHint.hidden = S.project.clips.length > 0;
    drawScrub();
    invalidate();
  });
  on("selection", invalidate);
  on("view", invalidate);
  on("media", invalidate);
  on("play", () => {
    playBtn.replaceChildren(icon(S.playing ? "pause" : "play"));
  });
  let lastDraw = 0;
  onTick(() => {
    // keep drawing briefly after changes so freshly decoded frames land
    const now = performance.now();
    if (consumeDirty()) lastDraw = now;
    if (S.playing || now - lastDraw < 400) draw();
  });
}

export function markIn() {
  S.project.inPoint = S.time;
  if (S.project.outPoint !== null && S.project.outPoint <= S.time) S.project.outPoint = null;
  emit("project", "view");
}
export function markOut() {
  S.project.outPoint = S.time;
  if (S.project.inPoint !== null && S.project.inPoint >= S.time) S.project.inPoint = null;
  emit("project", "view");
}
export function step(frames: number) {
  if (S.playing) pause();
  setTime(S.time + frames / S.project.seq.fps);
}

// ------------------------------------------------------------ drawing

function computeView() {
  const dpr = devicePixelRatio || 1;
  const r = wrap.getBoundingClientRect();
  const cw = Math.max(1, r.width),
    ch = Math.max(1, r.height);
  for (const cv of [canvas, glCanvas]) {
    if (cv.width !== Math.round(cw * dpr) || cv.height !== Math.round(ch * dpr)) {
      cv.width = Math.round(cw * dpr);
      cv.height = Math.round(ch * dpr);
      cv.style.width = `${cw}px`;
      cv.style.height = `${ch}px`;
    }
  }
  const { width: W, height: H } = S.project.seq;
  const pad = 16;
  const fit = Math.min((cw - pad * 2) / W, (ch - pad * 2) / H);
  const s = zoomMode === "fit" ? fit : zoomMode;
  view = { s, ox: cw / 2 - (W * s) / 2 + pan.x, oy: ch / 2 - (H * s) / 2 + pan.y, cw, ch };
}

/** Visual clips at time t, bottom track first. */
export function visibleLayers(time: number): Clip[] {
  const p = S.project;
  const out: Clip[] = [];
  const vtracks = p.tracks.filter((tr) => tr.kind === "video");
  for (let i = vtracks.length - 1; i >= 0; i--) {
    const tr = vtracks[i];
    if (tr.hidden) continue;
    for (const c of p.clips) {
      if (c.trackId !== tr.id || c.kind === "audio") continue;
      if (time >= c.start && time < clipEnd(c)) out.push(c);
    }
  }
  return out;
}

/** `key` prefixes the clip id with the nest clips it sits in (see slotFor in player.ts). */
function sourceFor(c: Clip, key: string): Src | null {
  switch (c.kind) {
    case "video":
      return videoFor(key + c.id)?.el ?? null;
    case "image": {
      const img = c.mediaId ? rt(c.mediaId).image : null;
      return img && img.complete && img.naturalWidth > 0 ? img : null;
    }
    case "text":
      return c.text ? renderText(c.text, rasterRatio(c)).canvas : null;
    default:
      return null;
  }
}

/** Layer matrix with camera shake and transition offset/scale (scale is about the frame centre). */
export function layerMatrix(d: LayerDraw, p: Project = S.project): { m: Mat; x: LayerXf } {
  const x = layerXf(d.clip, d.t, p);
  const sh = shakeOffset(d.fx, d.t);
  const r = ((x.rot + sh.rot) * Math.PI) / 180;
  const co = Math.cos(r),
    si = Math.sin(r);
  let a = co * x.sx,
    b = si * x.sx,
    c = -si * x.sy,
    dd = co * x.sy;
  let e = x.px + sh.dx - (a * x.ax + c * x.ay);
  let f = x.py + sh.dy - (b * x.ax + dd * x.ay);
  const k = d.tx.scale;
  if (k !== 1 || d.tx.dx || d.tx.dy) {
    const cx = p.seq.width / 2,
      cy = p.seq.height / 2;
    a *= k;
    b *= k;
    c *= k;
    dd *= k;
    e = cx + (e - cx) * k + d.tx.dx;
    f = cy + (f - cy) * k + d.tx.dy;
  }
  return { m: { a, b, c, d: dd, e, f }, x };
}

/**
 * Draws the layers of `p` at time `time` (seconds of `p`) into the current GL target. A nest clip renders its
 * sub-sequence at the clip's local time into an offscreen texture first, then draws that like any other layer
 * (transform, effects, blend). `key` / `chain`: the nest clips and sequences above, for element keys and cycles.
 */
/** `k`: screen pixels per pixel of `p`'s sequence (how large its layers end up on screen). */
function drawLayers(g: GLRenderer, p: Project, time: number, key: string, chain: string[], k: number) {
  const { width: W, height: H } = p.seq;
  for (const d of planFrame(p, time)) {
    const { m, x } = layerMatrix(d, p);
    const opacity = x.opacity * d.tx.opacity;
    if (opacity <= 0) continue;
    const c = d.clip;
    const blend = (c.blend ?? "normal") as BlendMode;
    if (c.kind === "adjust") {
      if (d.fx.length || opacity < 1 || Object.keys(c.props).length) g.drawLayer(g.snapshot(W, H), null, [W, H], m, opacity, d.fx, d.tx, false, [W, H], blend);
    } else if (c.kind === "nest") {
      const sub = c.seqId && !chain.includes(c.seqId) && chain.length + 1 < MAX_NEST_DEPTH ? nestedProject(p, c) : null;
      if (!sub) continue;
      g.beginOffscreen(sub.seq.width, sub.seq.height);
      drawLayers(g, sub, d.srcTime, `${key}${c.id}/`, [...chain, c.seqId!], k * Math.max(Math.hypot(m.a, m.b), Math.hypot(m.c, m.d)) * (x.w / sub.seq.width));
      g.drawLayer(g.endOffscreen(), null, [x.w, x.h], m, opacity, d.fx, d.tx, false, [W, H], blend);
    } else if (c.kind === "solid") g.drawLayer(null, c.color ?? "#ffffff", [x.w, x.h], m, opacity, d.fx, d.tx, false, [W, H], blend);
    else {
      const src = sourceFor(c, key);
      // a video's picture is uploaded again only when it is current (while its element seeks, the last one stays)
      const v = c.kind === "video" ? videoFor(key + c.id) : null;
      // how large the file's pixels end up on screen: the own decoder's "auto" size
      if (c.kind === "video") layerOnScreen(key + c.id, k * Math.max(Math.hypot(m.a, m.b), Math.hypot(m.c, m.d)));
      const fresh = !!v?.fresh;
      // decoding or building a preview file: show the layer bounds instead of a hole
      if (src) g.drawLayer(src, null, [x.w, x.h], m, opacity, d.fx, d.tx, fresh, [W, H], blend, v?.texKey);
      else if (c.kind === "video") g.drawLayer(null, "#202020", [x.w, x.h], m, opacity, [], d.tx, false, [W, H]);
    }
  }
}

function draw() {
  computeView();
  const dpr = devicePixelRatio || 1;
  const { width: W, height: H, background } = S.project.seq;
  if (gl) {
    gl.begin({ ...view, dpr }, W, H, background, "#151515");
    drawLayers(gl, S.project, S.time, "", [], view.s * dpr);
  }
  if (gl) updateScopes(glCanvas, [view.ox * dpr, view.oy * dpr, W * view.s * dpr, H * view.s * dpr], S.playing);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, view.cw, view.ch);
  if (safe) drawSafe();
  drawGizmo();
  drawGuides();
}

/** The monitor's current frame (sequence area only), redrawn now and scaled to at most `maxW` pixels wide. */
export function monitorFrame(maxW: number): HTMLCanvasElement | null {
  if (!gl) return null;
  draw();
  const dpr = devicePixelRatio || 1;
  const { width: W, height: H } = S.project.seq;
  const sw = W * view.s * dpr,
    sh = H * view.s * dpr;
  const w = Math.max(16, Math.round(Math.min(maxW, sw)));
  const out = document.createElement("canvas");
  out.width = w;
  out.height = Math.round((w * H) / W);
  out.getContext("2d")!.drawImage(glCanvas, view.ox * dpr, view.oy * dpr, sw, sh, 0, 0, out.width, out.height);
  return out;
}

/** Colour under a monitor point (css px) for the chroma-key eyedropper. */
export function pickColor(clientX: number, clientY: number): [number, number, number] | null {
  if (!gl) return null;
  const r = glCanvas.getBoundingClientRect();
  return gl.pick(clientX - r.left, clientY - r.top);
}

function seqToScreen(qx: number, qy: number): [number, number] {
  return [view.ox + qx * view.s, view.oy + qy * view.s];
}
function screenToSeq(x: number, y: number): [number, number] {
  return [(x - view.ox) / view.s, (y - view.oy) / view.s];
}

function drawSafe() {
  const { width: W, height: H } = S.project.seq;
  ctx.strokeStyle = "rgba(255,255,255,0.35)";
  ctx.lineWidth = 1;
  for (const f of [0.9, 0.8]) {
    const [x0, y0] = seqToScreen((W * (1 - f)) / 2, (H * (1 - f)) / 2);
    const [x1, y1] = seqToScreen((W * (1 + f)) / 2, (H * (1 + f)) / 2);
    ctx.strokeRect(Math.round(x0) + 0.5, Math.round(y0) + 0.5, Math.round(x1 - x0), Math.round(y1 - y0));
  }
  const [cx, cy] = seqToScreen(W / 2, H / 2);
  ctx.beginPath();
  ctx.moveTo(cx - 8, cy + 0.5);
  ctx.lineTo(cx + 8, cy + 0.5);
  ctx.moveTo(cx + 0.5, cy - 8);
  ctx.lineTo(cx + 0.5, cy + 8);
  ctx.stroke();
}

function gizmoClip(): Clip | null {
  const c = primaryClip();
  if (!c || c.kind === "audio") return null;
  if (S.time < c.start || S.time >= clipEnd(c)) return null;
  const tr = trackById(c.trackId);
  if (!tr || tr.hidden) return null;
  return c;
}

interface Handles {
  corners: [number, number][]; // screen: tl, tr, br, bl
  edges: [number, number][]; // top, right, bottom, left
  anchor: [number, number];
}

function handlesOf(x: LayerXf): Handles {
  const pts: [number, number][] = [
    [0, 0],
    [x.w, 0],
    [x.w, x.h],
    [0, x.h],
  ];
  const corners = pts.map(([a, b]) => seqToScreen(...toSeq(x, a, b)));
  const edges = [
    [x.w / 2, 0],
    [x.w, x.h / 2],
    [x.w / 2, x.h],
    [0, x.h / 2],
  ].map(([a, b]) => seqToScreen(...toSeq(x, a, b)));
  const anchor = seqToScreen(x.px, x.py);
  return { corners, edges, anchor };
}

function drawGizmo() {
  const c = gizmoClip();
  if (!c) return;
  const x = layerXf(c, S.time);
  const hd = handlesOf(x);
  ctx.save();
  ctx.strokeStyle = BLUE;
  ctx.lineWidth = 1;
  ctx.beginPath();
  hd.corners.forEach(([a, b], i) => (i ? ctx.lineTo(a, b) : ctx.moveTo(a, b)));
  ctx.closePath();
  ctx.stroke();
  for (const [a, b] of [...hd.corners, ...hd.edges]) {
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(Math.round(a) - 4, Math.round(b) - 4, 8, 8);
    ctx.strokeRect(Math.round(a) - 3.5, Math.round(b) - 3.5, 7, 7);
  }
  // anchor point
  const [ax, ay] = hd.anchor;
  ctx.beginPath();
  ctx.arc(ax, ay, 6, 0, Math.PI * 2);
  ctx.moveTo(ax - 10, ay);
  ctx.lineTo(ax + 10, ay);
  ctx.moveTo(ax, ay - 10);
  ctx.lineTo(ax, ay + 10);
  ctx.strokeStyle = "#ffffff";
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.restore();
}

function drawGuides() {
  if (!guides.v.length && !guides.h.length) return;
  ctx.save();
  ctx.strokeStyle = GUIDE;
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 3]);
  for (const gx of guides.v) {
    const [sx] = seqToScreen(gx, 0);
    ctx.beginPath();
    ctx.moveTo(Math.round(sx) + 0.5, 0);
    ctx.lineTo(Math.round(sx) + 0.5, view.ch);
    ctx.stroke();
  }
  for (const gy of guides.h) {
    const [, sy] = seqToScreen(0, gy);
    ctx.beginPath();
    ctx.moveTo(0, Math.round(sy) + 0.5);
    ctx.lineTo(view.cw, Math.round(sy) + 0.5);
    ctx.stroke();
  }
  ctx.restore();
}

// ------------------------------------------------------------ interaction

type Mode =
  | { kind: "move" }
  | { kind: "scale"; corner: number; free: boolean }
  | { kind: "edge"; edge: number }
  | { kind: "rotate" }
  | { kind: "anchor" }
  | { kind: "pan" };

function local(e: PointerEvent | MouseEvent): [number, number] {
  const r = canvas.getBoundingClientRect();
  return [e.clientX - r.left, e.clientY - r.top];
}

const dist = (a: [number, number], b: [number, number]) => Math.hypot(a[0] - b[0], a[1] - b[1]);

function hitMode(c: Clip, p: [number, number], shift: boolean, ctrl = false): Mode | null {
  const x = layerXf(c, S.time);
  const hd = handlesOf(x);
  // the anchor sits in the middle of the layer, so moving it needs Ctrl (plain drag always moves the layer)
  if (ctrl && dist(p, hd.anchor) <= 10) return { kind: "anchor" };
  for (let i = 0; i < 4; i++) if (dist(p, hd.corners[i]) <= 7) return { kind: "scale", corner: i, free: shift };
  for (let i = 0; i < 4; i++) if (dist(p, hd.edges[i]) <= 7) return { kind: "edge", edge: i };
  const q = screenToSeq(...p);
  if (hitLayer(x, ...q)) return { kind: "move" };
  for (let i = 0; i < 4; i++) if (dist(p, hd.corners[i]) <= 24) return { kind: "rotate" };
  return null;
}

const ROTATE_CURSOR = `url("data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2.5" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/></svg>',
)}") 12 12, crosshair`;

function cursorFor(m: Mode | null, c: Clip | null): string {
  if (!m || !c) return "default";
  if (m.kind === "move") return "move";
  if (m.kind === "rotate") return ROTATE_CURSOR;
  if (m.kind === "anchor") return "crosshair";
  const rot = layerXf(c, S.time).rot;
  const base = m.kind === "scale" ? [135, 45, 135, 45][m.corner] : m.kind === "edge" ? [90, 0, 90, 0][m.edge] : 0;
  const a = (((base + rot) % 180) + 180) % 180;
  if (a < 22.5 || a >= 157.5) return "ew-resize";
  if (a < 67.5) return "nesw-resize";
  if (a < 112.5) return "ns-resize";
  return "nwse-resize";
}

function onHover(e: PointerEvent) {
  if (e.buttons) return;
  const c = gizmoClip();
  const m = c ? hitMode(c, local(e), e.shiftKey, e.ctrlKey) : null;
  if (m) canvas.style.cursor = cursorFor(m, c);
  else {
    const q = screenToSeq(...local(e));
    const under = [...visibleLayers(S.time)].reverse().find((l) => !trackById(l.trackId)?.locked && hitLayer(layerXf(l, S.time), ...q));
    canvas.style.cursor = under ? "pointer" : "default";
  }
}

function setVal(c: Clip, name: PropName, v: number[], def: number[]) {
  setPropValue(c, name, v, S.time, S.project.seq.fps, def);
}

function onDown(e: PointerEvent) {
  canvas.focus();
  const p = local(e);
  if (e.button === 1) {
    startPan(e);
    return;
  }
  if (e.button !== 0) return;
  let c = gizmoClip();
  let mode = c ? hitMode(c, p, e.shiftKey, e.ctrlKey) : null;
  if (!mode) {
    const q = screenToSeq(...p);
    const under = [...visibleLayers(S.time)].reverse().find((l) => !trackById(l.trackId)?.locked && hitLayer(layerXf(l, S.time), ...q));
    if (!under) {
      selectClip(null);
      return;
    }
    selectClip(under, e.ctrlKey);
    c = under;
    mode = { kind: "move" };
  }
  if (!c) return;
  if (trackById(c.trackId)?.locked) return;
  if (S.playing) pause();
  const clip = c;
  const before = snapshot();
  const x0 = layerXf(clip, S.time);
  const q0 = screenToSeq(...p);
  const seq = S.project.seq;
  const defPos = [seq.width / 2, seq.height / 2];
  canvas.setPointerCapture(e.pointerId);
  const m = mode;
  const move = (ev: PointerEvent) => {
    const q = screenToSeq(...local(ev));
    guides = { v: [], h: [] };
    if (m.kind === "move") {
      let dx = q[0] - q0[0],
        dy = q[1] - q0[1];
      if (ev.shiftKey) {
        if (Math.abs(dx) > Math.abs(dy)) dy = 0;
        else dx = 0;
      }
      [dx, dy] = snapMove(x0, dx, dy, ev.altKey);
      setVal(clip, "position", [x0.px + dx, x0.py + dy], defPos);
    } else if (m.kind === "scale") {
      const pivot: [number, number] = [x0.px, x0.py];
      if (!ev.shiftKey && clip.uniformScale !== false) {
        const r = dist(q, pivot) / Math.max(1e-6, dist(q0, pivot));
        setVal(clip, "scale", [round2(x0.sy * r * 100)], [100]);
      } else {
        const l0 = toLayer(x0, ...q0);
        const l1 = toLayer(x0, ...q);
        const rx = (l1[0] - x0.ax) / ((l0[0] - x0.ax) || 1e-6);
        const ry = (l1[1] - x0.ay) / ((l0[1] - x0.ay) || 1e-6);
        clip.uniformScale = false;
        ensureProp(clip, "scaleWidth", [x0.sx * 100]);
        setVal(clip, "scaleWidth", [round2(Math.abs(x0.sx * rx) * 100)], [x0.sx * 100]);
        setVal(clip, "scale", [round2(Math.abs(x0.sy * ry) * 100)], [100]);
      }
    } else if (m.kind === "edge") {
      const l0 = toLayer(x0, ...q0);
      const l1 = toLayer(x0, ...q);
      clip.uniformScale = false;
      ensureProp(clip, "scaleWidth", [x0.sx * 100]);
      if (m.edge === 1 || m.edge === 3) {
        const rx = (l1[0] - x0.ax) / ((l0[0] - x0.ax) || 1e-6);
        setVal(clip, "scaleWidth", [round2(Math.abs(x0.sx * rx) * 100)], [x0.sx * 100]);
      } else {
        const ry = (l1[1] - x0.ay) / ((l0[1] - x0.ay) || 1e-6);
        setVal(clip, "scale", [round2(Math.abs(x0.sy * ry) * 100)], [100]);
      }
    } else if (m.kind === "rotate") {
      const a0 = Math.atan2(q0[1] - x0.py, q0[0] - x0.px);
      const a1 = Math.atan2(q[1] - x0.py, q[0] - x0.px);
      let r = x0.rot + ((a1 - a0) * 180) / Math.PI;
      if (ev.shiftKey) r = Math.round(r / 15) * 15;
      setVal(clip, "rotation", [round2(r)], [0]);
    } else if (m.kind === "anchor") {
      // move the anchor without moving the layer (After Effects "pan behind")
      const la = toLayer(x0, ...q);
      setVal(clip, "anchor", [round2(la[0]), round2(la[1])], [x0.w / 2, x0.h / 2]);
      setVal(clip, "position", [round2(q[0]), round2(q[1])], defPos);
    }
    emit("project");
    invalidate();
  };
  const up = () => {
    canvas.removeEventListener("pointermove", move);
    canvas.removeEventListener("pointerup", up);
    guides = { v: [], h: [] };
    commit(before);
    invalidate();
  };
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerup", up);
}

const round2 = (v: number) => Math.round(v * 100) / 100;

/** Snaps the layer's bounding box (centre and edges) to the frame's centre and edges. Alt disables. */
function snapMove(x0: LayerXf, dx: number, dy: number, off: boolean): [number, number] {
  if (off) return [dx, dy];
  const { width: W, height: H } = S.project.seq;
  const thr = 7 / view.s;
  const corners = [
    [0, 0],
    [x0.w, 0],
    [x0.w, x0.h],
    [0, x0.h],
  ].map(([a, b]) => toSeq(x0, a, b));
  const xs = corners.map((p) => p[0]),
    ys = corners.map((p) => p[1]);
  const bx = [Math.min(...xs), (Math.min(...xs) + Math.max(...xs)) / 2, Math.max(...xs)];
  const by = [Math.min(...ys), (Math.min(...ys) + Math.max(...ys)) / 2, Math.max(...ys)];
  const tx = [0, W / 2, W];
  const ty = [0, H / 2, H];
  let bestX: [number, number] | null = null;
  for (const b of bx) for (const tt of tx) {
    const d = tt - (b + dx);
    if (Math.abs(d) < thr && (!bestX || Math.abs(d) < Math.abs(bestX[0]))) bestX = [d, tt];
  }
  let bestY: [number, number] | null = null;
  for (const b of by) for (const tt of ty) {
    const d = tt - (b + dy);
    if (Math.abs(d) < thr && (!bestY || Math.abs(d) < Math.abs(bestY[0]))) bestY = [d, tt];
  }
  if (bestX) {
    dx += bestX[0];
    guides.v.push(bestX[1]);
  }
  if (bestY) {
    dy += bestY[0];
    guides.h.push(bestY[1]);
  }
  return [dx, dy];
}

function startPan(e: PointerEvent) {
  e.preventDefault();
  if (zoomMode === "fit") zoomMode = view.s;
  const start = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y };
  canvas.setPointerCapture(e.pointerId);
  const move = (ev: PointerEvent) => {
    pan = { x: start.px + ev.clientX - start.x, y: start.py + ev.clientY - start.y };
    invalidate();
  };
  const up = () => {
    canvas.removeEventListener("pointermove", move);
    canvas.removeEventListener("pointerup", up);
  };
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerup", up);
}

function onWheel(e: WheelEvent) {
  if (!e.ctrlKey && !e.altKey) return;
  e.preventDefault();
  const before = view.s;
  const next = Math.min(8, Math.max(0.02, before * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
  // zoom around the cursor
  const [mx, my] = local(e);
  const [qx, qy] = screenToSeq(mx, my);
  zoomMode = next;
  computeView();
  const [sx, sy] = seqToScreen(qx, qy);
  pan.x += mx - sx;
  pan.y += my - sy;
  invalidate();
}

function onDbl(e: MouseEvent) {
  const c = gizmoClip();
  if (c?.kind === "text") {
    const q = screenToSeq(...local(e));
    if (hitLayer(layerXf(c, S.time), ...q)) {
      const ta = document.querySelector<HTMLTextAreaElement>(".fx-text textarea");
      ta?.focus();
      ta?.select();
    }
  }
}

export function monitorRect(): DOMRect {
  return wrap.getBoundingClientRect();
}

export { play };

// ------------------------------------------------------------ program scrub bar

function scrubSpan() {
  return Math.max(1, sequenceDuration(S.project));
}

function drawScrub() {
  if (!scrubCv) return;
  const dpr = devicePixelRatio || 1;
  const w = scrubCv.clientWidth,
    hh = scrubCv.clientHeight;
  if (!w || !hh) return;
  if (scrubCv.width !== Math.round(w * dpr) || scrubCv.height !== Math.round(hh * dpr)) {
    scrubCv.width = Math.round(w * dpr);
    scrubCv.height = Math.round(hh * dpr);
  }
  const c = scrubCv.getContext("2d")!;
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.fillStyle = "#1b1b1b";
  c.fillRect(0, 0, w, hh);
  const pad = 10;
  const span = scrubSpan();
  const x = (time: number) => pad + (time / span) * (w - pad * 2);
  // track line and ticks every tenth
  c.fillStyle = "#3a3a3a";
  c.fillRect(pad, hh - 6, w - pad * 2, 1);
  for (let i = 0; i <= 10; i++) c.fillRect(Math.round(x((span * i) / 10)), hh - 9, 1, 4);
  const p = S.project;
  if (p.inPoint !== null || p.outPoint !== null) {
    const a = x(p.inPoint ?? 0),
      b = x(p.outPoint ?? span);
    c.fillStyle = "rgba(45,140,235,0.5)";
    c.fillRect(a, hh - 8, b - a, 3);
  }
  const px = Math.round(x(Math.min(S.time, span))) + 0.5;
  c.fillStyle = BLUE;
  c.beginPath();
  c.moveTo(px - 5, 2);
  c.lineTo(px + 5, 2);
  c.lineTo(px + 5, 8);
  c.lineTo(px, 13);
  c.lineTo(px - 5, 8);
  c.closePath();
  c.fill();
  c.fillRect(px - 0.5, 12, 1, hh - 12);
}

function onScrubDown(e: PointerEvent) {
  if (e.button !== 0) return;
  if (S.playing) pause();
  scrubCv.setPointerCapture(e.pointerId);
  const at = (ev: PointerEvent) => {
    const r = scrubCv.getBoundingClientRect();
    const pad = 10;
    setTime(Math.max(0, Math.min(1, (ev.clientX - r.left - pad) / (r.width - pad * 2))) * scrubSpan());
  };
  at(e);
  const move = (ev: PointerEvent) => at(ev);
  const up = () => {
    scrubCv.removeEventListener("pointermove", move);
    scrubCv.removeEventListener("pointerup", up);
  };
  scrubCv.addEventListener("pointermove", move);
  scrubCv.addEventListener("pointerup", up);
}
