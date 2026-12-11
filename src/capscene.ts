// The Record tab's scene: drawing HUD layers (pictures, text, panels), sending each run of them to the capture as one
// transparent picture, and moving and sizing layers with the mouse on the preview, like OBS.
import { fileUrl } from "./backend";
import { canCrop, cropOf, cropTo, expandText, isHud, rectPx, type Crop, type Layer } from "./capconfig";

type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

// ------------------------------------------------------------ pictures

const images = new Map<string, HTMLImageElement | "loading" | "error">();
let onImage: () => void = () => {};
export function onImageLoaded(fn: () => void) {
  onImage = fn;
}

/** A picture file, once loaded (null meanwhile; it asks for a redraw when it arrives). */
export function imageOf(path: string): HTMLImageElement | null {
  if (!path) return null;
  const v = images.get(path);
  if (v === undefined) {
    images.set(path, "loading");
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      images.set(path, img);
      onImage();
    };
    img.onerror = () => {
      images.set(path, "error");
      onImage();
    };
    img.src = fileUrl(path);
    return null;
  }
  return typeof v === "string" ? null : v;
}
const imageState = (path: string) => {
  const v = images.get(path);
  return v === undefined ? "none" : typeof v === "string" ? v : "ok";
};
export const imageFailed = (path: string) => images.get(path) === "error";

// ------------------------------------------------------------ drawing

export function fontCss(l: Layer, px: number) {
  return `${l.italic ? "italic " : ""}${l.bold ? 700 : 400} ${px}px "${(l.font || "Inter Variable").replace(/"/g, "")}", sans-serif`;
}

/** Lays out a text layer on a canvas `cw` × `ch` and sets its size (its box follows the words). */
export function layoutText(g: Ctx, l: Layer, cw: number, ch: number, now: Date) {
  const px = Math.max(4, (l.size ?? 0.06) * ch);
  g.font = fontCss(l, px);
  const lines = expandText(l.text ?? "", now).split("\n");
  const widths = lines.map((s) => g.measureText(s).width);
  const pad = l.box ? px * 0.35 : 0;
  const lineH = px * 1.2;
  const bw = Math.max(px * 0.5, ...widths) + pad * 2 + (l.outline ?? 0) * px * 2;
  const bh = lines.length * lineH + pad * 2;
  l.w = bw / cw;
  l.h = bh / ch;
  return { px, lines, widths, pad, lineH, bw, bh };
}

/** Draws one HUD layer onto a canvas `cw` × `ch` (in that canvas's pixels; the context may be scaled). */
export function drawHud(g: Ctx, l: Layer, cw: number, ch: number, now: Date) {
  if (!isHud(l) || !l.visible) return;
  g.save();
  g.globalAlpha *= Math.max(0, Math.min(1, l.opacity));
  const x = l.x * cw,
    y = l.y * ch;
  if (l.kind === "rect") {
    const w = l.w * cw,
      h = l.h * ch;
    const r = Math.min((l.radius ?? 0) * ch, Math.abs(w) / 2, Math.abs(h) / 2);
    g.beginPath();
    g.roundRect(x, y, w, h, r);
    g.fillStyle = l.fill ?? "#000";
    g.fill();
    if ((l.stroke ?? 0) > 0) {
      g.lineWidth = (l.stroke ?? 0) * ch;
      g.strokeStyle = l.strokeColor ?? "#fff";
      g.stroke();
    }
  } else if (l.kind === "image") {
    const img = imageOf(l.path ?? "");
    if (img) {
      const [cl, ct, cr, cb] = cropOf(l);
      const iw = img.naturalWidth,
        ih = img.naturalHeight;
      g.drawImage(img, cl * iw, ct * ih, Math.max(1, (1 - cl - cr) * iw), Math.max(1, (1 - ct - cb) * ih), x, y, l.w * cw, l.h * ch);
    }
  } else {
    const lay = layoutText(g, l, cw, ch, now);
    if (l.box) {
      g.fillStyle = l.box;
      g.beginPath();
      g.roundRect(x, y, lay.bw, lay.bh, lay.px * 0.22);
      g.fill();
    }
    g.textBaseline = "top";
    const align = l.align ?? "left";
    g.textAlign = align;
    const inset = lay.pad + (l.outline ?? 0) * lay.px;
    const tx = align === "left" ? x + inset : align === "right" ? x + lay.bw - inset : x + lay.bw / 2;
    const ol = (l.outline ?? 0) * lay.px * 2;
    if (l.shadow) {
      g.shadowColor = "rgba(0,0,0,0.55)";
      g.shadowBlur = lay.px * 0.12;
      g.shadowOffsetY = lay.px * 0.05;
    }
    lay.lines.forEach((s, i) => {
      const ty = y + lay.pad + i * lay.lineH + lay.px * 0.1;
      if (ol > 0) {
        g.lineJoin = "round";
        g.lineWidth = ol;
        g.strokeStyle = l.outlineColor ?? "#000";
        g.strokeText(s, tx, ty);
        g.shadowColor = "transparent";
      }
      g.fillStyle = l.color ?? "#fff";
      g.fillText(s, tx, ty);
      if (l.shadow && ol > 0) g.shadowColor = "rgba(0,0,0,0.55)";
    });
  }
  g.restore();
}

/** What a layer looks like now, to tell whether its picture must be sent again. */
function sigOf(l: Layer, now: Date) {
  return JSON.stringify([l, l.kind === "text" ? expandText(l.text ?? "", now) : "", l.kind === "image" ? imageState(l.path ?? "") : ""]);
}

// ------------------------------------------------------------ the HUD pictures

/**
 * Draws each group of HUD layers into a transparent PNG the canvas's size and sends the ones that changed (group k as
 * picture `base` + k), at most every `gap` ms (a drag sends a few a second; the capture shows them within a fraction
 * of a second).
 */
export class Planes {
  private sent = new Map<number, string>();
  private want: { groups: string[][]; layers: Layer[]; w: number; h: number; base: number } | null = null;
  private timer = 0;
  private running = false;
  private last = 0;
  constructor(
    private send: (k: number, png: Uint8Array) => Promise<void>,
    private gap = 150,
  ) {}
  /** Forget what was sent (a new run numbers its pictures afresh). */
  reset() {
    this.sent.clear();
  }
  request(groups: string[][], layers: Layer[], w: number, h: number, base = 0) {
    this.want = { groups, layers, w, h, base };
    if (this.timer || this.running) return;
    const wait = Math.max(0, this.last + this.gap - performance.now());
    this.timer = window.setTimeout(() => void this.flush(), wait);
  }
  /** Sends what is due now and waits for it (before a run starts, so it begins with the right pictures). */
  async now(groups: string[][], layers: Layer[], w: number, h: number, base = 0) {
    clearTimeout(this.timer);
    this.timer = 0;
    while (this.running) await new Promise((r) => setTimeout(r, 10));
    this.want = { groups, layers, w, h, base };
    await this.flush();
  }
  private async flush() {
    this.timer = 0;
    const want = this.want;
    if (!want) return;
    this.want = null;
    this.running = true;
    this.last = performance.now();
    try {
      const now = new Date();
      const byId = new Map(want.layers.map((l) => [l.id, l]));
      for (let k = 0; k < want.groups.length; k++) {
        const ids = new Set(want.groups[k]);
        const ls = want.layers.filter((l) => ids.has(l.id) && byId.has(l.id));
        const sig = `${want.w}x${want.h}|${ls.map((l) => sigOf(l, now)).join("|")}`;
        const at = want.base + k;
        if (this.sent.get(at) === sig) continue;
        const cv = new OffscreenCanvas(want.w, want.h);
        const g = cv.getContext("2d")!;
        for (const l of ls) drawHud(g, l, want.w, want.h, now);
        const png = new Uint8Array(await (await cv.convertToBlob({ type: "image/png" })).arrayBuffer());
        await this.send(at, png);
        this.sent.set(at, sig);
      }
    } catch {
      // the capture is gone or restarting: the next request tries again
      this.sent.clear();
    } finally {
      this.running = false;
      // (set again by a request that came while sending)
      const again = this.want as typeof want | null;
      if (again) this.request(again.groups, again.layers, again.w, again.h, again.base);
    }
  }
}

// ------------------------------------------------------------ moving and sizing on the preview

export type Handle = "move" | "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";
const HANDLES: Handle[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];

export interface View {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Where the canvas sits in an element of `ew` × `eh` (CSS pixels), letterboxed. */
export function viewIn(ew: number, eh: number, cw: number, ch: number): View {
  const k = Math.min(ew / cw, eh / ch);
  const w = cw * k,
    h = ch * k;
  return { x: (ew - w) / 2, y: (eh - h) / 2, w, h };
}

/** A layer's box on the view (a round camera is square). */
export function boxOf(l: Layer, v: View, cw: number, ch: number) {
  const [x, y, w, h] = rectPx(l, cw, ch);
  const k = v.w / cw;
  return { x: v.x + x * k, y: v.y + y * k, w: w * k, h: h * k };
}

function handlePoints(b: { x: number; y: number; w: number; h: number }): [Handle, number, number][] {
  const cx = b.x + b.w / 2,
    cy = b.y + b.h / 2,
    r = b.x + b.w,
    btm = b.y + b.h;
  const at: Record<string, [number, number]> = { nw: [b.x, b.y], n: [cx, b.y], ne: [r, b.y], e: [r, cy], se: [r, btm], s: [cx, btm], sw: [b.x, btm], w: [b.x, cy] };
  return HANDLES.map((k) => [k, at[k][0], at[k][1]]);
}

/** The handle (or the body) of a layer under a point of the view, if any. Text layers only scale from corners. */
export function hitHandle(l: Layer, v: View, cw: number, ch: number, px: number, py: number): Handle | null {
  const b = boxOf(l, v, cw, ch);
  for (const [k, x, y] of handlePoints(b)) {
    if (l.kind === "text" && k.length === 1) continue;
    if (Math.abs(px - x) <= 6 && Math.abs(py - y) <= 6) return k;
  }
  return px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h ? "move" : null;
}

export interface Drag {
  id: string;
  handle: Handle;
  /** the pointer and the layer when it began (fractions of the canvas) */
  sx: number;
  sy: number;
  start: { x: number; y: number; w: number; h: number; size: number; crop: Crop };
  /** snapped guide lines to show (fractions; x then y) */
  guides: { x: number[]; y: number[] };
}

/**
 * Moves or sizes a layer for a drag from (sx, sy) to (px, py), fractions of the canvas. Corners keep the shape
 * (`free` lets go of it), edges stretch, text scales its letters; edges and centres snap to the canvas's edges and
 * centre within `snap` (a fraction of the width). With `crop` (Alt held, as in OBS) an edge or corner of a source or
 * picture cuts it instead, the rest of it staying where it is.
 */
export function dragTo(l: Layer, d: Drag, px: number, py: number, aspect: number, snap: number, free: boolean, crop = false) {
  const s = d.start;
  const dx = px - d.sx,
    dy = py - d.sy;
  d.guides = { x: [], y: [] };
  if (crop && d.handle !== "move" && canCrop(l)) {
    const c0 = s.crop;
    const W = s.w / Math.max(0.02, 1 - c0[0] - c0[2]),
      H = s.h / Math.max(0.02, 1 - c0[1] - c0[3]);
    const c: Crop = [...c0];
    if (d.handle.includes("w")) c[0] = c0[0] + dx / W;
    if (d.handle.includes("e")) c[2] = c0[2] - dx / W;
    if (d.handle.includes("n")) c[1] = c0[1] + dy / H;
    if (d.handle.includes("s")) c[3] = c0[3] - dy / H;
    Object.assign(l, { x: s.x, y: s.y, w: s.w, h: s.h });
    if (c0.some((v) => v > 0)) l.crop = [...c0];
    else delete l.crop;
    cropTo(l, c);
    return;
  }
  const snapX = snap,
    snapY = snap * aspect;
  const near = (v: number, lines: number[], t: number) => lines.find((g) => Math.abs(v - g) <= t);
  if (d.handle === "move") {
    let x = s.x + dx,
      y = s.y + dy;
    for (const [off, lines] of [
      [0, [0, 0.5, 1]],
      [s.w / 2, [0.5]],
      [s.w, [0, 0.5, 1]],
    ] as [number, number[]][]) {
      const g = near(x + off, lines, snapX);
      if (g !== undefined) {
        x = g - off;
        d.guides.x.push(g);
        break;
      }
    }
    for (const [off, lines] of [
      [0, [0, 0.5, 1]],
      [s.h / 2, [0.5]],
      [s.h, [0, 0.5, 1]],
    ] as [number, number[]][]) {
      const g = near(y + off, lines, snapY);
      if (g !== undefined) {
        y = g - off;
        d.guides.y.push(g);
        break;
      }
    }
    l.x = x;
    l.y = y;
    return;
  }
  const hd = d.handle;
  let x0 = s.x,
    y0 = s.y,
    x1 = s.x + s.w,
    y1 = s.y + s.h;
  if (hd.includes("w")) x0 = Math.min(x1 - 0.01, s.x + dx);
  if (hd.includes("e")) x1 = Math.max(x0 + 0.01, s.x + s.w + dx);
  if (hd.includes("n")) y0 = Math.min(y1 - 0.01, s.y + dy);
  if (hd.includes("s")) y1 = Math.max(y0 + 0.01, s.y + s.h + dy);
  // the moving edges snap
  const sx = (v: number) => {
    const g = near(v, [0, 0.5, 1], snapX);
    if (g !== undefined) d.guides.x.push(g);
    return g ?? v;
  };
  const sy = (v: number) => {
    const g = near(v, [0, 0.5, 1], snapY);
    if (g !== undefined) d.guides.y.push(g);
    return g ?? v;
  };
  if (hd.includes("w")) x0 = sx(x0);
  if (hd.includes("e")) x1 = sx(x1);
  if (hd.includes("n")) y0 = sy(y0);
  if (hd.includes("s")) y1 = sy(y1);
  const corner = hd.length === 2;
  if ((corner && !free) || l.kind === "text") {
    // keep the shape: the larger change wins
    const k = Math.max((x1 - x0) / s.w, (y1 - y0) / s.h);
    const w = s.w * k,
      h = s.h * k;
    if (hd.includes("w")) x0 = x1 - w;
    else x1 = x0 + w;
    if (hd.includes("n")) y0 = y1 - h;
    else y1 = y0 + h;
    d.guides = { x: [], y: [] };
    if (l.kind === "text") l.size = Math.max(0.005, s.size * k);
  }
  l.x = x0;
  l.y = y0;
  l.w = x1 - x0;
  l.h = y1 - y0;
}

/** The selection: an outline, handles (none on a locked layer) and the snap guides. */
export function drawSelection(g: CanvasRenderingContext2D, l: Layer, v: View, cw: number, ch: number, guides: Drag["guides"] | null) {
  const b = boxOf(l, v, cw, ch);
  g.save();
  g.strokeStyle = l.locked ? "#9a9a9a" : "#2d8ceb";
  g.lineWidth = 1.5;
  g.setLineDash(l.locked ? [4, 3] : []);
  if (l.kind === "camera" && l.circle) {
    g.beginPath();
    g.ellipse(b.x + b.w / 2, b.y + b.h / 2, b.w / 2, b.h / 2, 0, 0, Math.PI * 2);
    g.stroke();
  }
  g.strokeRect(Math.round(b.x) + 0.5, Math.round(b.y) + 0.5, Math.round(b.w), Math.round(b.h));
  g.setLineDash([]);
  // the cropped sides in green, as in OBS
  const cut = cropOf(l);
  if (cut.some((v) => v > 0)) {
    const x0 = Math.round(b.x) + 0.5,
      y0 = Math.round(b.y) + 0.5,
      x1 = x0 + Math.round(b.w),
      y1 = y0 + Math.round(b.h);
    g.strokeStyle = "#3ddc84";
    g.lineWidth = 2;
    const side = (on: boolean, ax: number, ay: number, bx: number, by: number) => {
      if (!on) return;
      g.beginPath();
      g.moveTo(ax, ay);
      g.lineTo(bx, by);
      g.stroke();
    };
    side(cut[0] > 0, x0, y0, x0, y1);
    side(cut[1] > 0, x0, y0, x1, y0);
    side(cut[2] > 0, x1, y0, x1, y1);
    side(cut[3] > 0, x0, y1, x1, y1);
  }
  if (!l.locked) {
    for (const [k, x, y] of handlePoints(b)) {
      if (l.kind === "text" && k.length === 1) continue;
      g.fillStyle = "#fff";
      g.strokeStyle = "#2d8ceb";
      g.fillRect(x - 4, y - 4, 8, 8);
      g.strokeRect(x - 4 + 0.5, y - 4 + 0.5, 7, 7);
    }
  }
  if (guides) {
    g.strokeStyle = "rgba(255, 80, 200, 0.9)";
    g.lineWidth = 1;
    for (const gx of guides.x) {
      const x = Math.round(v.x + gx * v.w) + 0.5;
      g.beginPath();
      g.moveTo(x, v.y);
      g.lineTo(x, v.y + v.h);
      g.stroke();
    }
    for (const gy of guides.y) {
      const y = Math.round(v.y + gy * v.h) + 0.5;
      g.beginPath();
      g.moveTo(v.x, y);
      g.lineTo(v.x + v.w, y);
      g.stroke();
    }
  }
  g.restore();
}

export const CURSORS: Record<Handle, string> = { move: "move", n: "ns-resize", s: "ns-resize", e: "ew-resize", w: "ew-resize", ne: "nesw-resize", sw: "nesw-resize", nw: "nwse-resize", se: "nwse-resize" };
