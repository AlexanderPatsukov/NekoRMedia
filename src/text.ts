// Text clips are rasterised once per style; the monitor draws the bitmap and the exporter receives the same pixels.
import type { Clip, TextStyle } from "./model";

interface Entry {
  key: string;
  canvas: HTMLCanvasElement;
  /** natural size (pixels at 100% scale) */
  w: number;
  h: number;
  ratio: number;
}
const cache = new Map<string, Entry>();

export function fontString(s: TextStyle, px: number) {
  return `${s.italic ? "italic " : ""}${s.weight} ${px}px "${s.font}", "Inter Variable", "Segoe UI", sans-serif`;
}

export function textMetrics(s: TextStyle): { w: number; h: number; lines: string[]; widths: number[] } {
  const ctx = measureCtx();
  ctx.font = fontString(s, s.size);
  const lines = (s.content || " ").split("\n");
  const widths = lines.map((l) => ctx.measureText(l || " ").width);
  const pad = s.bgOpacity > 0 ? s.bgPad : 0;
  const extra = margin(s);
  const w = Math.ceil(Math.max(...widths) + pad * 2 + extra * 2);
  const h = Math.ceil(lines.length * s.size * s.lineHeight + pad * 2 + extra * 2);
  return { w: Math.max(1, w), h: Math.max(1, h), lines, widths };
}

/** Room around the letters for outlines, glow and shadow. */
export function margin(s: TextStyle): number {
  const sh = s.shadow ? (s.size * ((s.shadowBlur ?? 12) + (s.shadowDist ?? 4))) / 100 : 0;
  return s.strokeWidth + (s.stroke2Width ?? 0) + Math.max(sh, (s.glow ?? 0) * 1.5);
}

let mctx: CanvasRenderingContext2D | null = null;
export function measureCtx() {
  if (!mctx) mctx = document.createElement("canvas").getContext("2d")!;
  return mctx;
}

function hexA(hex: string, a: number) {
  const n = parseInt(hex.replace("#", "").slice(0, 6), 16) || 0;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

export function renderText(s: TextStyle, ratio: number): Entry {
  const key = JSON.stringify(s) + "@" + ratio;
  const hit = cache.get(key);
  if (hit) return hit;
  const m = textMetrics(s);
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(m.w * ratio);
  canvas.height = Math.ceil(m.h * ratio);
  const ctx = canvas.getContext("2d")!;
  ctx.scale(ratio, ratio);
  const pad = s.bgOpacity > 0 ? s.bgPad : 0;
  const extra = margin(s);
  if (s.bgOpacity > 0) {
    ctx.fillStyle = hexA(s.bgColor, s.bgOpacity / 100);
    const r = Math.min(s.size * 0.18, 24);
    ctx.beginPath();
    ctx.roundRect(extra, extra, m.w - extra * 2, m.h - extra * 2, r);
    ctx.fill();
  }
  ctx.font = fontString(s, s.size);
  ctx.textBaseline = "alphabetic";
  ctx.lineJoin = "round";
  const lh = s.size * s.lineHeight;
  const inner = m.w - (pad + extra) * 2;
  m.lines.forEach((line, i) => {
    const lw = m.widths[i];
    const x = pad + extra + (s.align === "left" ? 0 : s.align === "right" ? inner - lw : (inner - lw) / 2);
    const y = pad + extra + i * lh + lh / 2 + s.size * 0.36;
    const outline = s.strokeWidth + (s.stroke2Width ?? 0);
    // the letter silhouette including its outlines, used for glow and shadow
    const silhouette = (style: string) => {
      ctx.fillStyle = style;
      ctx.fillText(line, x, y);
      if (outline > 0) {
        ctx.strokeStyle = style;
        ctx.lineWidth = outline * 2;
        ctx.strokeText(line, x, y);
      }
    };
    if (s.glow && s.glow > 0) {
      ctx.save();
      ctx.shadowColor = s.glowColor || "#ffd400";
      ctx.shadowBlur = s.glow * ratio;
      // two passes make the glow read at thumbnail size
      silhouette(s.glowColor || "#ffd400");
      silhouette(s.glowColor || "#ffd400");
      ctx.restore();
    }
    if (s.shadow) {
      ctx.save();
      const d = (s.size * (s.shadowDist ?? 4)) / 100;
      ctx.shadowColor = s.shadowColor ? hexA(s.shadowColor, 0.85) : "rgba(0,0,0,0.55)";
      ctx.shadowBlur = ((s.size * (s.shadowBlur ?? 12)) / 100) * ratio;
      ctx.shadowOffsetX = d * 0.6 * ratio;
      ctx.shadowOffsetY = d * ratio;
      silhouette(s.color);
      ctx.restore();
    }
    if ((s.stroke2Width ?? 0) > 0) {
      ctx.strokeStyle = s.stroke2Color || "#000000";
      ctx.lineWidth = outline * 2;
      ctx.strokeText(line, x, y);
    }
    if (s.strokeWidth > 0) {
      ctx.strokeStyle = s.strokeColor;
      ctx.lineWidth = s.strokeWidth * 2;
      ctx.strokeText(line, x, y);
    }
    if (s.color2) {
      const g = ctx.createLinearGradient(0, y - s.size * 0.75, 0, y + s.size * 0.1);
      g.addColorStop(0, s.color);
      g.addColorStop(1, s.color2);
      ctx.fillStyle = g;
    } else ctx.fillStyle = s.color;
    ctx.fillText(line, x, y);
  });
  const e: Entry = { key, canvas, w: m.w, h: m.h, ratio };
  if (cache.size > 64) cache.delete(cache.keys().next().value!);
  cache.set(key, e);
  return e;
}

/** Raster ratio that keeps text sharp at the clip's largest scale (capped). */
export function rasterRatio(c: Clip): number {
  let m = 1;
  for (const name of ["scale", "scaleWidth"] as const) {
    const p = c.props[name];
    if (!p) continue;
    m = Math.max(m, p.v[0] / 100);
    if (p.anim) for (const k of p.keys) m = Math.max(m, k.v[0] / 100);
  }
  return Math.min(4, Math.max(1, Math.ceil(m * 2) / 2));
}

export function textNatural(c: Clip): [number, number] {
  if (!c.text) return [1, 1];
  const m = textMetrics(c.text);
  return [m.w, m.h];
}
