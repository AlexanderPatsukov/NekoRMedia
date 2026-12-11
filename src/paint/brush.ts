// Brush engine: tip shapes, presets and the dabs a stroke leaves (spacing, smoothing, pressure, jitter, scatter).
// The editor draws the dabs: colour tips for painting, masks for clone / retouch tools.
import type { I18nKey } from "../i18n";
import { canvas, ctx2d } from "./doc";

export type TipShape = "round" | "square" | "chalk" | "spray";
/** a built-in shape, or "custom:<id>" for a sampled tip (Define brush, imported .abr) */
export type TipName = TipShape | `custom:${string}`;
export const TIPS: TipShape[] = ["round", "square", "chalk", "spray"];

export interface BrushSettings {
  tip: TipName;
  size: number;
  /** 0..100 */
  hardness: number;
  opacity: number;
  flow: number;
  /** distance between dabs, % of the size */
  spacing: number;
  /** degrees */
  angle: number;
  /** % (100 = round, smaller = flat) */
  roundness: number;
  /** lazy-mouse smoothing, % */
  smoothing: number;
  sizeJitter: number;
  angleJitter: number;
  opacityJitter: number;
  /** % of the size */
  scatter: number;
  count: number;
  /** % of a half turn of the colour wheel */
  hueJitter: number;
  pressureSize: boolean;
  pressureOpacity: boolean;
  /** keeps painting while the pointer holds still */
  airbrush: boolean;
  blend: GlobalCompositeOperation;
  /** colour dynamics, %: foreground / background mix, saturation and brightness jitter */
  fgbgJitter?: number;
  satJitter?: number;
  briJitter?: number;
  /** a pen's tilt and twist turn and flatten the tip */
  tilt?: boolean;
  /** texture: a pattern id, its scale (%) and depth (%) */
  texture?: string | null;
  texScale?: number;
  texDepth?: number;
  /** dual brush: a second tip that the stroke is cut through, its size (% of the brush) and scatter (%) */
  dualTip?: TipName | null;
  dualSize?: number;
  dualScatter?: number;
}

export const BRUSH_DEFAULT: BrushSettings = {
  tip: "round",
  size: 24,
  hardness: 80,
  opacity: 100,
  flow: 100,
  spacing: 10,
  angle: 0,
  roundness: 100,
  smoothing: 0,
  sizeJitter: 0,
  angleJitter: 0,
  opacityJitter: 0,
  scatter: 0,
  count: 1,
  hueJitter: 0,
  pressureSize: true,
  pressureOpacity: false,
  airbrush: false,
  blend: "source-over",
};

/** The look of a brush (size stays the tool's own when a preset is picked). */
export type BrushLook = Omit<Partial<BrushSettings>, "size">;

export interface Preset {
  id: string;
  key?: I18nKey;
  /** user presets carry their own name */
  name?: string;
  b: BrushLook;
}

const LOOK_RESET: BrushLook = {
  tip: "round",
  spacing: 10,
  angle: 0,
  roundness: 100,
  sizeJitter: 0,
  angleJitter: 0,
  opacityJitter: 0,
  scatter: 0,
  count: 1,
  hueJitter: 0,
  airbrush: false,
  flow: 100,
  smoothing: 0,
};

export const PRESETS: Preset[] = [
  { id: "hard", key: "pt.preset.hard", b: { ...LOOK_RESET, hardness: 100 } },
  { id: "soft", key: "pt.preset.soft", b: { ...LOOK_RESET, hardness: 0 } },
  { id: "medium", key: "pt.preset.medium", b: { ...LOOK_RESET, hardness: 60 } },
  { id: "air", key: "pt.preset.air", b: { ...LOOK_RESET, hardness: 0, flow: 8, airbrush: true } },
  { id: "ink", key: "pt.preset.ink", b: { ...LOOK_RESET, hardness: 95, spacing: 4, smoothing: 45, pressureSize: true } },
  { id: "callig", key: "pt.preset.callig", b: { ...LOOK_RESET, hardness: 95, roundness: 22, angle: 45, spacing: 4 } },
  { id: "marker", key: "pt.preset.marker", b: { ...LOOK_RESET, tip: "square", hardness: 85, roundness: 45, angle: 0, flow: 60, spacing: 6 } },
  { id: "chalk", key: "pt.preset.chalk", b: { ...LOOK_RESET, tip: "chalk", hardness: 70, spacing: 18, angleJitter: 100, sizeJitter: 15 } },
  { id: "spray", key: "pt.preset.spray", b: { ...LOOK_RESET, tip: "spray", spacing: 30, scatter: 30, count: 2, flow: 70, airbrush: true } },
  { id: "water", key: "pt.preset.water", b: { ...LOOK_RESET, hardness: 0, flow: 18, spacing: 14, sizeJitter: 30, opacityJitter: 40, scatter: 12 } },
  { id: "dots", key: "pt.preset.dots", b: { ...LOOK_RESET, hardness: 90, spacing: 160, sizeJitter: 60, scatter: 80, count: 2, hueJitter: 12 } },
  { id: "confetti", key: "pt.preset.confetti", b: { ...LOOK_RESET, tip: "square", hardness: 100, spacing: 120, sizeJitter: 50, angleJitter: 100, scatter: 140, count: 3, hueJitter: 100 } },
];

// ------------------------------------------------------------ randomness and colour

/** Small seeded generator (tips and previews look the same every time). */
export function rng(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function rgbOf(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1, 7), 16) || 0;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
export function hexOf(r: number, g: number, b: number): string {
  return `#${[r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("")}`;
}
/** The colour turned around the colour wheel by `deg`. */
export function shiftHue(hex: string, deg: number): string {
  if (!deg) return hex;
  const [r, g, b] = rgbOf(hex).map((v) => v / 255);
  const max = Math.max(r, g, b),
    min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (!d) return hex;
  const s = d / (1 - Math.abs(2 * l - 1));
  let hh = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  hh = (hh * 60 + deg + 720) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
  const m = l - c / 2;
  const [r1, g1, b1] = hh < 60 ? [c, x, 0] : hh < 120 ? [x, c, 0] : hh < 180 ? [0, c, x] : hh < 240 ? [0, x, c] : hh < 300 ? [x, 0, c] : [c, 0, x];
  return hexOf((r1 + m) * 255, (g1 + m) * 255, (b1 + m) * 255);
}

// ------------------------------------------------------------ tips

const tipCache = new Map<string, HTMLCanvasElement>();

/**
 * The brush tip as a `size`-pixel canvas in `color`. `aliased` tips (pencil) are hard pixels at the exact size,
 * drawn without smoothing.
 */
/** sampled tips (grey: white = paint), by id */
export const customTips = new Map<string, { name: string; img: HTMLCanvasElement }>();

export function tipCanvas(shape: TipName, size: number, hardness: number, color: string, aliased = false): HTMLCanvasElement {
  const s = aliased ? Math.max(1, Math.min(1024, Math.round(size))) : Math.max(2, Math.min(1024, Math.ceil(size)));
  const key = `${shape}|${s}|${aliased ? 100 : Math.round(hardness)}|${color}|${aliased ? 1 : 0}`;
  const hit = tipCache.get(key);
  if (hit) {
    tipCache.delete(key);
    tipCache.set(key, hit);
    return hit;
  }
  if (tipCache.size > 64) tipCache.delete(tipCache.keys().next().value!);
  const c = canvas(s, s);
  const x = ctx2d(c);
  const R = s / 2;
  const rand = rng(s * 7919 + 13);
  if (shape.startsWith("custom:")) {
    // a sampled tip: its grey levels as coverage, fitted into the square, in the colour
    const ct = customTips.get(shape.slice(7));
    if (ct) {
      const k = s / Math.max(ct.img.width, ct.img.height);
      const w = ct.img.width * k,
        h = ct.img.height * k;
      x.imageSmoothingQuality = "high";
      x.drawImage(ct.img, (s - w) / 2, (s - h) / 2, w, h);
      const img = x.getImageData(0, 0, s, s);
      const [r, g, b] = rgbOf(color);
      for (let i = 0; i < img.data.length; i += 4) {
        const a = (img.data[i] * img.data[i + 3]) / 255;
        img.data[i] = r;
        img.data[i + 1] = g;
        img.data[i + 2] = b;
        img.data[i + 3] = a;
      }
      x.putImageData(img, 0, 0);
    }
    tipCache.set(key, c);
    return c;
  }
  if (shape === "spray" && !aliased) {
    // fine droplets, denser in the middle
    const n = Math.max(8, Math.min(1600, Math.round((s * s) / 50)));
    const dot = Math.max(0.6, s / 70);
    x.fillStyle = color;
    for (let i = 0; i < n; i++) {
      const a = rand() * Math.PI * 2;
      const d = R * 0.95 * Math.pow(rand(), 0.75);
      x.globalAlpha = 0.45 + 0.55 * rand();
      x.beginPath();
      x.arc(R + Math.cos(a) * d, R + Math.sin(a) * d, dot * (0.6 + rand() * 0.8), 0, Math.PI * 2);
      x.fill();
    }
    x.globalAlpha = 1;
    tipCache.set(key, c);
    return c;
  }
  const [r, g, b] = rgbOf(color);
  const img = x.createImageData(s, s);
  const d = img.data;
  // the softest edge still gets about a pixel of antialiasing on hard tips
  const hard = aliased ? 1 : Math.min(hardness / 100, Math.max(0, 1 - 1.5 / R));
  for (let py = 0; py < s; py++)
    for (let px = 0; px < s; px++) {
      const dx = px + 0.5 - R,
        dy = py + 0.5 - R;
      const dist = (shape === "square" ? Math.max(Math.abs(dx), Math.abs(dy)) : Math.hypot(dx, dy)) / R;
      let a: number;
      if (aliased) a = dist <= 1 ? 1 : 0;
      else if (dist >= 1) a = 0;
      else if (dist <= hard) a = 1;
      else {
        const t = (dist - hard) / (1 - hard);
        a = 1 - t * t * (3 - 2 * t);
      }
      if (shape === "chalk" && a > 0) a *= rand() > 0.42 ? 0.5 + 0.5 * rand() : 0;
      const i = (py * s + px) * 4;
      d[i] = r;
      d[i + 1] = g;
      d[i + 2] = b;
      d[i + 3] = a * 255;
    }
  x.putImageData(img, 0, 0);
  tipCache.set(key, c);
  return c;
}

// ------------------------------------------------------------ strokes

export interface Dab {
  x: number;
  y: number;
  size: number;
  /** radians */
  angle: number;
  /** 0..1 squash across the angle */
  round: number;
  /** 0..1 */
  alpha: number;
  /** degrees */
  hue: number;
  /** colour dynamics: 0..1 toward the background colour, saturation and brightness change (-1..1) */
  mix?: number;
  sat?: number;
  bri?: number;
}

/** Turns pointer positions into evenly spaced dabs. */
export class StrokeEngine {
  private last: [number, number] | null = null;
  private lastPr = 1;
  private need = 0;
  private sm: [number, number] | null = null;
  private raw: [number, number] | null = null;
  private rawPr = 1;
  private rand: () => number;

  constructor(
    private b: BrushSettings,
    seed?: number,
  ) {
    this.rand = seed === undefined ? Math.random : rng(seed);
  }

  /** Where the brush is (after smoothing). */
  get pos(): [number, number] | null {
    return this.last;
  }

  private spacing(pr: number) {
    const s = this.b.size * (this.b.pressureSize ? pr : 1);
    return Math.max(0.5, (s * this.b.spacing) / 100);
  }

  /** The pointer moved to `p` with pen pressure `pr` (1 for a mouse). */
  to(p: [number, number], pr: number): Dab[] {
    this.raw = p;
    this.rawPr = pr;
    if (this.b.smoothing > 0 && this.sm) {
      const k = 1 - Math.min(0.92, (this.b.smoothing / 100) * 0.92);
      p = [this.sm[0] + (p[0] - this.sm[0]) * k, this.sm[1] + (p[1] - this.sm[1]) * k];
    }
    this.sm = p;
    return this.segment(p, pr);
  }

  /** At the end of a smoothed stroke: the brush catches up with the pointer. */
  finish(): Dab[] {
    if (!this.raw || !this.last || this.b.smoothing <= 0) return [];
    return this.segment(this.raw, this.rawPr);
  }

  /** Airbrush: more paint where the brush rests. */
  again(): Dab[] {
    return this.last ? this.dabs(this.last, this.lastPr) : [];
  }

  private segment(p: [number, number], pr: number): Dab[] {
    if (!this.last) {
      this.last = p;
      this.lastPr = pr;
      this.need = this.spacing(pr);
      return this.dabs(p, pr);
    }
    const a = this.last;
    const dist = Math.hypot(p[0] - a[0], p[1] - a[1]);
    const out: Dab[] = [];
    let travelled = 0;
    let guard = 0;
    while (dist - travelled >= this.need && guard++ < 20000) {
      travelled += this.need;
      const k = travelled / dist;
      const pp = this.lastPr + (pr - this.lastPr) * k;
      out.push(...this.dabs([a[0] + (p[0] - a[0]) * k, a[1] + (p[1] - a[1]) * k], pp));
      this.need = this.spacing(pp);
    }
    this.need -= dist - travelled;
    this.last = p;
    this.lastPr = pr;
    return out;
  }

  private dabs(p: [number, number], pr: number): Dab[] {
    const b = this.b;
    const r = this.rand;
    const out: Dab[] = [];
    const n = Math.max(1, Math.round(b.count));
    for (let i = 0; i < n; i++) {
      const size = b.size * (b.pressureSize ? pr : 1) * (1 - (r() * b.sizeJitter) / 100);
      let x = p[0],
        y = p[1];
      if (b.scatter > 0) {
        const a = r() * Math.PI * 2;
        const d = Math.sqrt(r()) * b.size * (b.scatter / 100);
        x += Math.cos(a) * d;
        y += Math.sin(a) * d;
      }
      out.push({
        x,
        y,
        size: Math.max(0.5, size),
        angle: ((b.angle + (r() * 2 - 1) * 180 * (b.angleJitter / 100)) * Math.PI) / 180,
        round: Math.max(0.02, b.roundness / 100),
        alpha: (b.flow / 100) * (b.pressureOpacity ? pr : 1) * (1 - (r() * b.opacityJitter) / 100),
        hue: b.hueJitter ? (r() * 2 - 1) * b.hueJitter * 1.8 : 0,
        mix: b.fgbgJitter ? (r() * b.fgbgJitter) / 100 : 0,
        sat: b.satJitter ? ((r() * 2 - 1) * b.satJitter) / 100 : 0,
        bri: b.briJitter ? ((r() * 2 - 1) * b.briJitter) / 100 : 0,
      });
    }
    return out;
  }
}

/** Draws one dab of `tip` (a tip at the brush's base size; aliased tips are at the dab's exact size). */
export function drawDab(x: CanvasRenderingContext2D, tip: HTMLCanvasElement, d: Dab, aliased = false) {
  x.globalAlpha = Math.max(0, Math.min(1, d.alpha));
  if (aliased) {
    const s = tip.width;
    x.imageSmoothingEnabled = false;
    x.drawImage(tip, Math.round(d.x - s / 2), Math.round(d.y - s / 2));
    x.imageSmoothingEnabled = true;
  } else if (!d.angle && d.round === 1) {
    x.drawImage(tip, d.x - d.size / 2, d.y - d.size / 2, d.size, d.size);
  } else {
    x.save();
    x.translate(d.x, d.y);
    x.rotate(d.angle);
    x.scale(1, d.round);
    x.drawImage(tip, -d.size / 2, -d.size / 2, d.size, d.size);
    x.restore();
  }
  x.globalAlpha = 1;
}

/** Dabs of a whole stroke in `color` (hue jitter rounded to steps so tips can be cached). */
export function paintDabs(x: CanvasRenderingContext2D, b: BrushSettings, dabs: Dab[], color: string, aliased = false, color2 = color) {
  for (const d of dabs) {
    let col = d.hue ? shiftHue(color, Math.round(d.hue / 15) * 15) : color;
    if (d.mix || d.sat || d.bri) col = dynColor(col, color2, Math.round((d.mix ?? 0) * 8) / 8, Math.round((d.sat ?? 0) * 8) / 8, Math.round((d.bri ?? 0) * 8) / 8);
    const tip = tipCanvas(b.tip, aliased ? d.size : b.size, b.hardness, col, aliased);
    drawDab(x, tip, d, aliased);
  }
}

/** A sample stroke (an S curve thinning at both ends) for preset buttons and the brush panel. */
export function strokePreview(b: BrushSettings, w: number, h: number, color = "#e6e6e6", aliased = false): HTMLCanvasElement {
  const c = canvas(w, h);
  const x = ctx2d(c);
  const size = Math.max(2, Math.min(h * 0.42, b.size));
  const pb = { ...b, size, smoothing: 0, airbrush: false, pressureSize: true, flow: Math.max(b.flow, b.airbrush ? 35 : b.flow) };
  const e = new StrokeEngine(pb, 7);
  const pad = size * 0.7 + 2;
  const steps = 48;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const px = pad + (w - pad * 2) * t;
    const py = h / 2 + Math.sin(t * Math.PI * 2) * (h / 2 - pad) * 0.55;
    const pr = 0.25 + 0.75 * Math.sin(t * Math.PI);
    paintDabs(x, pb, e.to([px, py], pr), color, aliased);
  }
  return c;
}

/** Colour dynamics: `c` mixed toward `c2`, with saturation and brightness changed (each -1..1). */
export function dynColor(c: string, c2: string, mix: number, sat: number, bri: number): string {
  let [r, g, b] = rgbOf(c);
  if (mix) {
    const [r2, g2, b2] = rgbOf(c2);
    r += (r2 - r) * mix;
    g += (g2 - g) * mix;
    b += (b2 - b) * mix;
  }
  if (sat) {
    const L = 0.299 * r + 0.587 * g + 0.114 * b;
    const k = 1 + sat;
    r = L + (r - L) * k;
    g = L + (g - L) * k;
    b = L + (b - L) * k;
  }
  if (bri) {
    const k = 1 + bri * 0.6;
    r *= k;
    g *= k;
    b *= k;
  }
  return hexOf(Math.max(0, Math.min(255, r)), Math.max(0, Math.min(255, g)), Math.max(0, Math.min(255, b)));
}

// ------------------------------------------------------------ sampled tips: from a selection, or Photoshop .abr files

const TIPS_KEY = "nv.paint.tips";
/** Loads the saved sampled tips (call once at start). */
export function loadCustomTips() {
  try {
    for (const t of JSON.parse(localStorage.getItem(TIPS_KEY) ?? "[]") as { id: string; name: string; url: string }[]) {
      const c = canvas(1, 1);
      const img = new Image();
      img.onload = () => {
        c.width = img.width;
        c.height = img.height;
        ctx2d(c).drawImage(img, 0, 0);
        tipCache.clear();
      };
      img.src = t.url;
      customTips.set(t.id, { name: t.name, img: c });
    }
  } catch {}
}
function saveCustomTips(): boolean {
  try {
    localStorage.setItem(TIPS_KEY, JSON.stringify([...customTips].map(([id, v]) => ({ id, name: v.name, url: v.img.toDataURL("image/png") }))));
    return true;
  } catch {
    return false;
  }
}
/** Adds a sampled tip (grey, white = paint); big ones are scaled to 512 px. Returns its tip name. */
export function addCustomTip(name: string, grey: HTMLCanvasElement): TipName {
  const k = Math.min(1, 512 / Math.max(grey.width, grey.height));
  const c = canvas(grey.width * k, grey.height * k);
  const x = ctx2d(c);
  x.imageSmoothingQuality = "high";
  x.drawImage(grey, 0, 0, c.width, c.height);
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  customTips.set(id, { name, img: c });
  saveCustomTips();
  return `custom:${id}`;
}
export function removeCustomTip(id: string) {
  customTips.delete(id);
  saveCustomTips();
}

/** Sampled brushes of a Photoshop .abr file (versions 6 and later), as grey canvases. */
export function readAbr(bytes: Uint8Array): HTMLCanvasElement[] {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let p = 0;
  const u16 = () => ((p += 2), v.getUint16(p - 2));
  const u32 = () => ((p += 4), v.getUint32(p - 4));
  const i32 = () => ((p += 4), v.getInt32(p - 4));
  const str = (n: number) => {
    let s = "";
    for (let i = 0; i < n; i++) s += String.fromCharCode(bytes[p + i]);
    p += n;
    return s;
  };
  const version = u16();
  const sub = u16();
  const out: HTMLCanvasElement[] = [];
  if (version < 6) {
    // versions 1 and 2: a list of brushes, sampled ones (type 2) hold an image
    const count = sub;
    for (let i = 0; i < count && p < bytes.length; i++) {
      const type = u16();
      const size = u32();
      const end = p + size;
      if (type === 2) {
        p += 4; // misc
        p += 2; // spacing
        if (version === 2) {
          const n = u32();
          p += n * 2;
        }
        p += 1; // antialiasing
        p += 8; // short bounds
        const top = i32(),
          left = i32(),
          bottom = i32(),
          right = i32();
        const depth = u16();
        const comp = bytes[p++];
        const img = abrImage(bytes, p, right - left, bottom - top, depth, comp, v);
        if (img) out.push(img);
      }
      p = end;
    }
    return out;
  }
  // version 6+: find the "samp" section
  while (p + 12 <= bytes.length) {
    const sig = str(4);
    const key = str(4);
    const len = u32();
    if (sig !== "8BIM") break;
    if (key !== "samp") {
      p += len + (len % 2);
      continue;
    }
    const end = p + len;
    while (p + 4 < end) {
      const size = u32();
      const next = p + Math.ceil(size / 4) * 4;
      p += sub === 1 ? 47 : 301;
      const top = i32(),
        left = i32(),
        bottom = i32(),
        right = i32();
      const depth = u16();
      const comp = bytes[p++];
      const img = abrImage(bytes, p, right - left, bottom - top, depth, comp, v);
      if (img) out.push(img);
      p = next;
    }
    break;
  }
  return out;
}
function abrImage(bytes: Uint8Array, p: number, w: number, h: number, depth: number, comp: number, v: DataView): HTMLCanvasElement | null {
  if (w <= 0 || h <= 0 || w > 5000 || h > 5000) return null;
  const bpp = depth === 16 ? 2 : 1;
  const raw = new Uint8Array(w * h * bpp);
  if (comp === 1) {
    const counts: number[] = [];
    for (let y = 0; y < h; y++) {
      counts.push(v.getUint16(p));
      p += 2;
    }
    let o = 0;
    for (let y = 0; y < h; y++) {
      const stop = p + counts[y];
      while (p < stop && o < raw.length) {
        const n = bytes[p++];
        if (n < 128) for (let k = 0; k <= n; k++) raw[o++] = bytes[p++];
        else if (n > 128) {
          const val = bytes[p++];
          for (let k = 0; k < 257 - n; k++) raw[o++] = val;
        }
      }
      p = stop;
    }
  } else raw.set(bytes.subarray(p, p + raw.length));
  const c = canvas(w, h);
  const x = ctx2d(c);
  const img = x.createImageData(w, h);
  for (let i = 0; i < w * h; i++) {
    const g = raw[i * bpp];
    img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = g;
    img.data[i * 4 + 3] = 255;
  }
  x.putImageData(img, 0, 0);
  return c;
}
