// Text animators and text on a path (After Effects' Animate menu and Path Options): each letter of a text layer gets
// its own transform, opacity, colour and blur. An animator's range selector picks letters (or words or lines) by
// start, end and offset in percent; the shape decides how strongly each one is picked; its properties are what a
// fully picked letter becomes. Animators stack top to bottom. With a path, the letters run along a mask's outline.
import type { TextStyle } from "../model";
import { fontString, margin, measureCtx, textMetrics } from "../text";
import { IDENT, flatten, mul, propValue, type Comp, type Layer, type M2, type SelShape, type TextAnimator } from "./model";

/** One letter laid out as plain text: left end of its baseline, advance width, unit indices. */
export interface Glyph {
  ch: string;
  line: number;
  x: number;
  y: number;
  w: number;
  /** index in each basis, -1 when the basis skips it (spaces for words and letters without spaces) */
  unit: Record<"chars" | "charsNoSpace" | "words" | "lines", number>;
}

export interface Placed {
  g: Glyph;
  /** the letter's own space (origin: left end of its baseline) to layer pixels */
  m: M2;
  alpha: number;
  /** fill colour mix: [r, g, b] and how far toward it, 0..1 */
  tint: [number, number, number, number];
  blur: number;
}

const T = (x: number, y: number): M2 => ({ a: 1, b: 0, c: 0, d: 1, e: x, f: y });
const R = (deg: number): M2 => {
  const r = (deg * Math.PI) / 180;
  return { a: Math.cos(r), b: Math.sin(r), c: -Math.sin(r), d: Math.cos(r), e: 0, f: 0 };
};
const S = (sx: number, sy: number): M2 => ({ a: sx, b: 0, c: 0, d: sy, e: 0, f: 0 });
const K = (deg: number): M2 => ({ a: 1, b: 0, c: Math.tan((Math.max(-85, Math.min(85, deg)) * Math.PI) / 180) * -1, d: 1, e: 0, f: 0 });

/** The letters of a text style, where renderText puts them. */
export function layoutText(s: TextStyle): Glyph[] {
  const m = textMetrics(s);
  const ctx = measureCtx();
  ctx.font = fontString(s, s.size);
  const pad = s.bgOpacity > 0 ? s.bgPad : 0;
  const extra = margin(s);
  const inner = m.w - (pad + extra) * 2;
  const lh = s.size * s.lineHeight;
  const out: Glyph[] = [];
  let ci = 0,
    cn = 0,
    wi = -1;
  m.lines.forEach((line, i) => {
    const lw = m.widths[i];
    const x0 = pad + extra + (s.align === "left" ? 0 : s.align === "right" ? inner - lw : (inner - lw) / 2);
    const y = pad + extra + i * lh + lh / 2 + s.size * 0.36;
    const chars = Array.from(line);
    let prefix = "",
      prevW = 0,
      inWord = false;
    for (const ch of chars) {
      prefix += ch;
      const wNow = ctx.measureText(prefix).width;
      const space = /\s/.test(ch);
      if (!space && !inWord) wi++;
      inWord = !space;
      out.push({ ch, line: i, x: x0 + prevW, y, w: wNow - prevW, unit: { chars: ci++, charsNoSpace: space ? -1 : cn++, words: space ? -1 : wi, lines: i } });
      prevW = wNow;
    }
    inWord = false;
  });
  return out;
}

/** Number of units in a basis. */
export function unitCount(gs: Glyph[], basis: TextAnimator["basis"]): number {
  let n = 0;
  for (const g of gs) n = Math.max(n, g.unit[basis] + 1);
  return n;
}

/** Seeded shuffle: rank[i] is where unit i stands in the random order. */
export function randomRanks(n: number, seed: number): number[] {
  let a = (seed * 2654435761) >>> 0 || 1;
  const rnd = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const order = [...Array(n).keys()];
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  const rank = new Array(n);
  order.forEach((u, r) => (rank[u] = r));
  return rank;
}

/**
 * How strongly unit `i` (0..n-1, by its place `pos` in the order) is picked, 0..1 before the amount.
 * start/end/offset are percent of the whole text.
 */
export function selectAt(pos: number, n: number, shape: SelShape, start: number, end: number, offset: number, step = false): number {
  if (n <= 0) return 0;
  let lo = ((start + offset) / 100) * n,
    hi = ((end + offset) / 100) * n;
  if (lo > hi) [lo, hi] = [hi, lo];
  if (shape === "square") {
    if (step) return pos + 0.5 >= lo && pos + 0.5 < hi ? 1 : 0;
    return Math.max(0, Math.min(1, Math.min(hi, pos + 1) - Math.max(lo, pos)));
  }
  const u = pos + 0.5;
  if (hi - lo < 1e-9) return shape === "rampUp" ? (u >= hi ? 1 : 0) : shape === "rampDown" ? (u < lo ? 1 : 0) : 0;
  const x = (u - lo) / (hi - lo);
  switch (shape) {
    case "rampUp":
      return Math.max(0, Math.min(1, x));
    case "rampDown":
      return 1 - Math.max(0, Math.min(1, x));
    default:
      if (x < 0 || x > 1) return 0;
      if (shape === "triangle") return 1 - Math.abs(2 * x - 1);
      if (shape === "round") return Math.sqrt(Math.max(0, 1 - (2 * x - 1) ** 2));
      return 0.5 - 0.5 * Math.cos(2 * Math.PI * x);
  }
}

/** An animator's values at layer seconds `k` (its range and properties). */
export function animatorValues(c: Comp | undefined, l: Layer | undefined, a: TextAnimator, k: number): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  for (const [key, p] of Object.entries(a.props)) out[key] = propValue(p, k, p.v, c, l, `ta:${a.id}:${key}`);
  return out;
}

/** A point at `d` px along a polyline and the direction there (past the ends: straight on). */
function along(pts: [number, number][], cum: number[], d: number): [number, number, number, number] {
  const n = pts.length;
  if (n < 2) return [pts[0]?.[0] ?? 0, pts[0]?.[1] ?? 0, 1, 0];
  let i = 0;
  if (d <= 0) i = 0;
  else if (d >= cum[n - 1]) i = n - 2;
  else {
    let a = 0,
      b = n - 1;
    while (b - a > 1) {
      const mid = (a + b) >> 1;
      if (cum[mid] <= d) a = mid;
      else b = mid;
    }
    i = a;
  }
  const [x0, y0] = pts[i],
    [x1, y1] = pts[i + 1];
  const len = Math.hypot(x1 - x0, y1 - y0) || 1e-9;
  const tx = (x1 - x0) / len,
    ty = (y1 - y0) / len;
  const t = d - cum[i];
  return [x0 + tx * t, y0 + ty * t, tx, ty];
}

export interface PathIn {
  pts: [number, number][];
  perpendicular: boolean;
  first: number;
}

/**
 * Where each letter goes: animators (resolved values, top first) and an optional path.
 * `sel` of a letter is multiplied by each animator's amount.
 */
export function placeGlyphs(s: TextStyle, gs: Glyph[], anims: { a: TextAnimator; v: Record<string, number[]> }[], path: PathIn | null): Placed[] {
  const n = gs.length;
  const pos = gs.map(() => [0, 0]),
    sc = gs.map(() => [1, 1]),
    rot = new Array(n).fill(0),
    skew = new Array(n).fill(0),
    alpha = new Array(n).fill(1),
    track = new Array(n).fill(0),
    blur = new Array(n).fill(0);
  const tint: [number, number, number, number][] = gs.map(() => [0, 0, 0, 0]);
  for (const { a, v } of anims) {
    if (!a.on) continue;
    const units = unitCount(gs, a.basis);
    const rank = a.random ? randomRanks(units, a.seed ?? 1) : null;
    const amt = (v.amount?.[0] ?? 100) / 100;
    gs.forEach((g, i) => {
      const u = g.unit[a.basis];
      if (u < 0) return;
      const w = selectAt(rank ? rank[u] : u, units, a.shape, v.start?.[0] ?? 0, v.end?.[0] ?? 100, v.offset?.[0] ?? 0, a.step) * amt;
      if (w === 0) return;
      if (v.position) (pos[i][0] += v.position[0] * w), (pos[i][1] += (v.position[1] ?? 0) * w);
      if (v.scale) (sc[i][0] *= 1 + (v.scale[0] / 100 - 1) * w), (sc[i][1] *= 1 + ((v.scale[1] ?? v.scale[0]) / 100 - 1) * w);
      if (v.rotation) rot[i] += v.rotation[0] * w;
      if (v.skew) skew[i] += v.skew[0] * w;
      if (v.opacity) alpha[i] *= Math.max(0, 1 + (v.opacity[0] / 100 - 1) * w);
      if (v.tracking) track[i] += v.tracking[0] * w;
      if (v.blur) blur[i] += Math.max(0, v.blur[0] * w);
      if (v.fillColor) {
        const t = tint[i];
        const f = Math.max(0, Math.min(1, w));
        // blend this animator's colour over what earlier ones gave
        const nt = t[3] + f * (1 - t[3]);
        if (nt > 0) for (let j = 0; j < 3; j++) t[j] = (t[j] * t[3] * (1 - f) + v.fillColor[j] * f) / nt;
        t[3] = nt;
      }
    });
  }
  // tracking moves the letters after it on the same line; the line keeps its alignment
  const shift = new Array(n).fill(0);
  const lineTotal = new Map<number, number>();
  let run = 0,
    cur = -1;
  gs.forEach((g, i) => {
    if (g.line !== cur) (cur = g.line), (run = 0);
    shift[i] = run;
    run += track[i];
    lineTotal.set(g.line, run);
  });
  const al = s.align === "left" ? 0 : s.align === "right" ? 1 : 0.5;
  // on a path: the text's lines measured from their first letter
  let cum: number[] = [];
  const lineStart = new Map<number, number>(),
    lineWidth = new Map<number, number>();
  if (path) {
    cum = [0];
    for (let i = 1; i < path.pts.length; i++) cum.push(cum[i - 1] + Math.hypot(path.pts[i][0] - path.pts[i - 1][0], path.pts[i][1] - path.pts[i - 1][1]));
    gs.forEach((g) => {
      lineStart.set(g.line, Math.min(lineStart.get(g.line) ?? Infinity, g.x));
      lineWidth.set(g.line, Math.max(lineWidth.get(g.line) ?? 0, g.x + g.w));
    });
  }
  const total = cum[cum.length - 1] ?? 0;
  const lh = s.size * s.lineHeight;
  const py = -s.size * 0.3;
  return gs.map((g, i) => {
    const sx = shift[i] - (lineTotal.get(g.line) ?? 0) * al;
    let base: M2;
    if (path && path.pts.length) {
      const x0 = lineStart.get(g.line) ?? 0;
      const lw = (lineWidth.get(g.line) ?? 0) - x0 + (lineTotal.get(g.line) ?? 0);
      // left: from the first margin; right: ending at the path's end; centre: midway between
      const d0 = path.first + (total - path.first - lw) * al;
      const d = d0 + (g.x - x0) + shift[i] + g.w / 2;
      const [x, y, tx, ty] = along(path.pts, cum, d);
      const nx = -ty,
        ny = tx;
      const off = g.line * lh;
      const ang = path.perpendicular ? (Math.atan2(ty, tx) * 180) / Math.PI : 0;
      base = mul(T(x + nx * off, y + ny * off), mul(R(ang), T(-g.w / 2, 0)));
    } else base = T(g.x + sx, g.y);
    const local = mul(T(g.w / 2 + pos[i][0], py + pos[i][1]), mul(R(rot[i]), mul(K(skew[i]), mul(S(sc[i][0], sc[i][1]), T(-g.w / 2, -py)))));
    return { g, m: mul(base, local), alpha: Math.max(0, Math.min(1, alpha[i])), tint: tint[i], blur: blur[i] };
  });
}

/** Path for text from a mask's outline (PathData, layer pixels), reversed when asked. */
export function pathPoints(data: number[], reverse: boolean): [number, number][] {
  const pts = flatten(data, true, 24);
  return reverse ? pts.reverse() : pts;
}

/** Layer-pixel bounds of the placed letters, including room for outlines, glow and blur. */
export function placedBounds(s: TextStyle, ps: Placed[]): [number, number, number, number] {
  const e = margin(s);
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (const p of ps) {
    const r = e + p.blur * 2 + 2;
    for (const [x, y] of [
      [-r, -s.size - r],
      [p.g.w + r, -s.size - r],
      [-r, s.size * 0.4 + r],
      [p.g.w + r, s.size * 0.4 + r],
    ]) {
      const X = p.m.a * x + p.m.c * y + p.m.e,
        Y = p.m.b * x + p.m.d * y + p.m.f;
      x0 = Math.min(x0, X);
      y0 = Math.min(y0, Y);
      x1 = Math.max(x1, X);
      y1 = Math.max(y1, Y);
    }
  }
  return [x0, y0, x1, y1];
}

const hexRgb = (hex: string): [number, number, number] => {
  const n = parseInt((hex || "#000").replace("#", "").slice(0, 6), 16) || 0;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
const css = (c: number[], a = 1) => `rgba(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])},${Math.max(0, Math.min(1, a))})`;
const mix = (hex: string, t: number[]) => {
  const c = hexRgb(hex);
  return css(c.map((v, j) => v + (t[j] - v) * t[3]));
};

/**
 * Draws placed letters with the text's look (glow, shadow, outlines, gradient) onto `g`, whose pixel (0,0) is the
 * layer point `off` and which has `r` pixels a layer pixel. The background box stays where the plain text has it.
 */
export function drawPlaced(g: CanvasRenderingContext2D, s: TextStyle, ps: Placed[], r: number, off: [number, number], nat: [number, number], onPath: boolean) {
  const at = (m: M2) => g.setTransform(r * m.a, r * m.b, r * m.c, r * m.d, r * (m.e - off[0]), r * (m.f - off[1]));
  if (s.bgOpacity > 0 && !onPath) {
    const extra = margin(s);
    at(IDENT);
    g.fillStyle = css(hexRgb(s.bgColor), s.bgOpacity / 100);
    g.beginPath();
    g.roundRect(extra, extra, nat[0] - extra * 2, nat[1] - extra * 2, Math.min(s.size * 0.18, 24));
    g.fill();
  }
  g.font = fontString(s, s.size);
  g.textBaseline = "alphabetic";
  g.lineJoin = "round";
  const outline = s.strokeWidth + (s.stroke2Width ?? 0);
  const each = (fn: (p: Placed) => void) => {
    for (const p of ps) {
      if (p.alpha <= 0.001 || /\s/.test(p.g.ch)) continue;
      g.save();
      at(p.m);
      g.globalAlpha = p.alpha;
      if (p.blur > 0.05) g.filter = `blur(${p.blur * r * Math.sqrt(Math.abs(p.m.a * p.m.d - p.m.b * p.m.c))}px)`;
      fn(p);
      g.restore();
    }
  };
  const silhouette = (p: Placed, style: string) => {
    g.fillStyle = style;
    g.fillText(p.g.ch, 0, 0);
    if (outline > 0) {
      g.strokeStyle = style;
      g.lineWidth = outline * 2;
      g.strokeText(p.g.ch, 0, 0);
    }
  };
  if (s.glow && s.glow > 0) {
    const gc = s.glowColor || "#ffd400";
    each((p) => {
      g.shadowColor = gc;
      g.shadowBlur = s.glow! * r;
      silhouette(p, gc);
      silhouette(p, gc);
    });
  }
  if (s.shadow) {
    const d = (s.size * (s.shadowDist ?? 4)) / 100;
    each((p) => {
      g.shadowColor = s.shadowColor ? css(hexRgb(s.shadowColor), 0.85) : "rgba(0,0,0,0.55)";
      g.shadowBlur = ((s.size * (s.shadowBlur ?? 12)) / 100) * r;
      g.shadowOffsetX = d * 0.6 * r;
      g.shadowOffsetY = d * r;
      silhouette(p, mix(s.color, p.tint));
    });
  }
  each((p) => {
    if ((s.stroke2Width ?? 0) > 0) {
      g.strokeStyle = s.stroke2Color || "#000000";
      g.lineWidth = outline * 2;
      g.strokeText(p.g.ch, 0, 0);
    }
    if (s.strokeWidth > 0) {
      g.strokeStyle = s.strokeColor;
      g.lineWidth = s.strokeWidth * 2;
      g.strokeText(p.g.ch, 0, 0);
    }
  });
  each((p) => {
    if (s.color2) {
      const gr = g.createLinearGradient(0, -s.size * 0.75, 0, s.size * 0.1);
      gr.addColorStop(0, mix(s.color, p.tint));
      gr.addColorStop(1, mix(s.color2, p.tint));
      g.fillStyle = gr;
    } else g.fillStyle = mix(s.color, p.tint);
    g.fillText(p.g.ch, 0, 0);
  });
}
