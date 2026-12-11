// Text layers: the text and its settings are kept with the layer, so it stays editable (click it with the Text tool)
// until something paints on its pixels. Point text or paragraph text (wrapped in a box, justified), character
// styles for parts of the text, kerning, baseline shift, super- and subscript, small caps, type on a path and
// warped text (Photoshop's warp styles). Also the list of installed fonts.
import { fontFamilies } from "../fonts";
import { canvas, ctx2d } from "./doc";
import { pathWalker, type SubPath } from "./paths";
import { renderXf, type Xf } from "./transform";
import { fxFamily } from "./fontfx";

export type TextAlign = "left" | "center" | "right" | "justify";

export interface TextStyle {
  font: string;
  /** px */
  size: number;
  /** 100..900 */
  weight: number;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  /** all caps */
  caps: boolean;
  color: string;
  align: TextAlign;
  /** line spacing, % of the size */
  leading: number;
  /** letter spacing, 1/1000 em (as in Photoshop) */
  tracking: number;
  /** horizontal and vertical scale, % */
  hscale: number;
  vscale: number;
  /** outline width (px, 0 = none) and colour */
  outline: number;
  outlineColor: string;
  /** small caps, kerning off, baseline shift (px), superscript / subscript */
  smallCaps?: boolean;
  noKerning?: boolean;
  baseline?: number;
  script?: "sup" | "sub" | null;
  /** OpenType features and variable font axes, as CSS settings strings (`"dlig" 1, "ss01" 1`, `"wght" 650`) */
  features?: string;
  axes?: string;
  /** paragraph settings: vertical type (columns right to left), hyphenation, indents and spacing (px) */
  vertical?: boolean;
  hyphenate?: boolean;
  indentLeft?: number;
  indentRight?: number;
  spaceBefore?: number;
  spaceAfter?: number;
}
/** The settings a part of the text can have on its own. */
export type CharStyle = Partial<Pick<TextStyle, "font" | "size" | "weight" | "italic" | "underline" | "strike" | "caps" | "color" | "tracking" | "smallCaps" | "baseline" | "script" | "outline" | "outlineColor" | "features" | "axes">>;
export interface Run {
  /** characters [s, e) of the text */
  s: number;
  e: number;
  st: CharStyle;
}
export type WarpStyle = "none" | "arc" | "arcLower" | "arcUpper" | "arch" | "bulge" | "flag" | "wave" | "fish" | "rise" | "squeeze" | "inflate";
export const WARP_STYLES: WarpStyle[] = ["none", "arc", "arcLower", "arcUpper", "arch", "bulge", "flag", "wave", "fish", "rise", "squeeze", "inflate"];
export interface TextWarp {
  style: WarpStyle;
  /** -100..100 */
  bend: number;
  hdist: number;
  vdist: number;
}

export interface TextData extends TextStyle {
  text: string;
  /** anchor: top of the first line; left edge, centre or right edge of the lines by `align` (paragraph text: the box's top-left) */
  x: number;
  y: number;
  /** paragraph text: the box's width and height (lines wrap inside it) */
  box?: [number, number] | null;
  /** first-line indent (px) */
  indent?: number;
  runs?: Run[];
  /** type on a path: the path and where the text starts along it (0..1) */
  path?: SubPath[] | null;
  pathStart?: number;
  warp?: TextWarp | null;
}

export const TEXT_DEFAULT: TextStyle = {
  font: "Inter Variable",
  size: 96,
  weight: 700,
  italic: false,
  underline: false,
  strike: false,
  caps: false,
  color: "#ffffff",
  align: "left",
  leading: 120,
  tracking: 0,
  hscale: 100,
  vscale: 100,
  outline: 0,
  outlineColor: "#000000",
};

export const fontCss = (s: TextStyle | (CharStyle & { font: string; size: number; weight: number }), px = s.size!) =>
  `${s.italic ? "italic " : ""}${s.weight} ${px}px "${fxFamily(s.font, s.features, s.axes)}", "${s.font}", sans-serif`;

type Full = TextStyle & CharStyle;
/** The style of every character (the text's settings with its runs on top). */
function charStyles(d: TextData): Full[] {
  const out: Full[] = new Array(d.text.length);
  for (let i = 0; i < d.text.length; i++) out[i] = d;
  for (const r of d.runs ?? []) for (let i = Math.max(0, r.s); i < Math.min(d.text.length, r.e); i++) out[i] = { ...out[i], ...r.st };
  return out;
}
const sameSt = (a: Full, b: Full) => a === b || (a.font === b.font && a.size === b.size && a.weight === b.weight && a.italic === b.italic && a.color === b.color && a.tracking === b.tracking && a.caps === b.caps && a.smallCaps === b.smallCaps && a.baseline === b.baseline && a.script === b.script && a.underline === b.underline && a.strike === b.strike && a.outline === b.outline && a.outlineColor === b.outlineColor && a.features === b.features && a.axes === b.axes);
/** The size a character is drawn at (super- and subscript are smaller). */
const drawSize = (s: Full) => (s.script ? s.size * 0.58 : s.size);
function setFont(g: CanvasRenderingContext2D, s: Full, d: TextData) {
  g.font = fontCss(s as TextStyle, drawSize(s));
  g.letterSpacing = `${(s.tracking / 1000) * s.size}px`;
  g.fontKerning = d.noKerning ? "none" : "normal";
  g.fontVariantCaps = s.smallCaps ? "small-caps" : "normal";
}
const metricCache = new Map<string, { a: number; d: number }>();
function metrics(g: CanvasRenderingContext2D, s: Full) {
  const key = `${s.font}|${s.weight}|${s.italic}|${s.size}|${s.axes ?? ""}`;
  let m = metricCache.get(key);
  if (!m) {
    g.font = fontCss(s as TextStyle, s.size);
    const mm = g.measureText("Hgjy");
    m = { a: mm.fontBoundingBoxAscent ?? s.size * 0.8, d: mm.fontBoundingBoxDescent ?? s.size * 0.2 };
    metricCache.set(key, m);
  }
  return m;
}

interface Piece {
  text: string;
  st: Full;
  x: number;
  w: number;
  /** a space (stretched by justification) */
  space: boolean;
}
interface Line {
  pieces: Piece[];
  w: number;
  /** baseline from the text's top, line top and height */
  base: number;
  top: number;
  lh: number;
  a: number;
  x: number;
}

/** Lines of the text with every piece placed (x relative to the anchor, y from the top). */
function layout(g: CanvasRenderingContext2D, d: TextData): Line[] {
  const sts = charStyles(d);
  const txt = d.text;
  const hs = d.hscale / 100;
  const indL = (d.box ? (d.indentLeft ?? 0) : 0) / hs,
    indR = (d.box ? (d.indentRight ?? 0) : 0) / hs;
  const boxW = d.box ? Math.max(1, d.box[0] / hs - indL - indR) : Infinity;
  const lines: Line[] = [];
  let y = 0;
  let i = 0;
  const paras = txt.split("\n");
  for (let pi = 0; pi < paras.length; pi++) {
    const para = paras[pi];
    const start = i;
    if (pi > 0) y += d.spaceBefore ?? 0;
    // tokens: runs of spaces or of other characters, cut where the style changes
    const toks: { s: number; e: number; space: boolean }[] = [];
    let k = 0;
    while (k < para.length) {
      const sp = para[k] === " ";
      let e = k + 1;
      while (e < para.length && (para[e] === " ") === sp && sameSt(sts[start + e], sts[start + k])) e++;
      toks.push({ s: k, e, space: sp });
      k = e;
    }
    const meas = (t: { s: number; e: number }) => {
      const st = sts[start + t.s];
      setFont(g, st, d);
      const raw = para.slice(t.s, t.e);
      return g.measureText(st.caps ? raw.toUpperCase() : raw).width;
    };
    let line: Piece[] = [];
    let x = d.indent ?? 0;
    const flush = (last: boolean) => {
      // trailing spaces do not count for alignment
      while (line.length && line[line.length - 1].space && !last) line.pop();
      const w = line.length ? line[line.length - 1].x + line[line.length - 1].w : 0;
      const maxSize = Math.max(d.size, ...line.map((p) => p.st.size));
      const lh = (maxSize * d.leading) / 100;
      const a = Math.max(...line.map((p) => metrics(g, p.st).a), metrics(g, d).a);
      const de = Math.max(...line.map((p) => metrics(g, p.st).d), metrics(g, d).d);
      lines.push({ pieces: line, w, base: y + (lh - (a + de)) / 2 + a, top: y, lh, a, x: 0 });
      y += lh;
      line = [];
      x = 0;
    };
    for (let ti = 0; ti < toks.length; ti++) {
      const tk = toks[ti];
      const raw = para.slice(tk.s, tk.e);
      const st = sts[start + tk.s];
      let w = meas(tk);
      if (!tk.space && x + w > boxW && line.length && !line.every((p) => p.space)) {
        // hyphenation: as much of the word as fits, with a hyphen, and the rest on the next line
        if (d.hyphenate && d.box) {
          setFont(g, st, d);
          const hw = g.measureText("-").width;
          const cut = hyphenPoints(raw)
            .reverse()
            .find((c) => x + meas({ s: tk.s, e: tk.s + c }) + hw <= boxW);
          if (cut) {
            const head = para.slice(tk.s, tk.s + cut);
            const hwid = meas({ s: tk.s, e: tk.s + cut }) + hw;
            line.push({ text: (st.caps ? head.toUpperCase() : head) + "-", st, x, w: hwid, space: false });
            flush(false);
            toks.splice(ti + 1, 0, { s: tk.s + cut, e: tk.e, space: false });
            continue;
          }
        }
        flush(false);
      }
      if (!tk.space && w > boxW) {
        // a word longer than the box breaks between letters
        let s0 = tk.s;
        for (let c = tk.s + 1; c <= tk.e; c++) {
          const ww = meas({ s: s0, e: c });
          if (x + ww > boxW && c - 1 > s0) {
            const part = { s: s0, e: c - 1 };
            line.push({ text: para.slice(part.s, part.e), st, x, w: meas(part), space: false });
            flush(false);
            s0 = c - 1;
          }
        }
        w = meas({ s: s0, e: tk.e });
        line.push({ text: para.slice(s0, tk.e), st, x, w, space: false });
        x += w;
        continue;
      }
      if (tk.space && !line.length && lines.length && d.box) continue;
      line.push({ text: st.caps ? raw.toUpperCase() : raw, st, x, w, space: tk.space });
      x += w;
    }
    flush(true);
    const last = lines[lines.length - 1];
    (last as Line & { paraEnd?: boolean }).paraEnd = true;
    if (pi < paras.length - 1) y += d.spaceAfter ?? 0;
    i += para.length + 1;
  }
  // alignment (justify stretches the spaces of every line but a paragraph's last)
  for (const l of lines) {
    const free = (d.box ? boxW : 0) - l.w;
    if (d.align === "justify" && d.box && !(l as Line & { paraEnd?: boolean }).paraEnd) {
      const spaces = l.pieces.filter((p) => p.space).length;
      if (spaces) {
        let add = 0;
        for (const p of l.pieces) {
          p.x += add;
          if (p.space) {
            const extra = free / spaces;
            p.w += extra;
            add += extra;
          }
        }
        l.w = boxW;
      }
    } else if (d.box) l.x = d.align === "center" ? free / 2 : d.align === "right" ? free : 0;
    else l.x = d.align === "center" ? -l.w / 2 : d.align === "right" ? -l.w : 0;
    l.x += indL;
  }
  return lines;
}

// ------------------------------------------------------------ hyphenation

const VOWELS = /[aeiouyäöüéèêàâîôûæøåаеёиоуыэюяіїє]/i;
const LETTER = /\p{L}/u;
/**
 * Where a word may break (positions inside it), by syllables, for Latin and Cyrillic words alike:
 * before a single consonant between vowels, after the first consonant of a cluster between vowels,
 * between two vowels; never before ь, ъ, й, and never leaving fewer than two letters on a side.
 */
export function hyphenPoints(word: string): number[] {
  const out: number[] = [];
  const w = [...word];
  if (w.length < 5 || !w.every((c) => LETTER.test(c))) return out;
  const v = w.map((c) => VOWELS.test(c));
  const glue = (c: string) => /[ьъй]/i.test(c);
  const latin = /[a-z]/i.test(word);
  // Latin letter pairs that sound as one
  const digraph = (a: string, b: string) => latin && /^(ch|sh|th|ph|wh|ck|gh|qu|ng)$/i.test(a + b);
  for (let i = 2; i <= w.length - 3; i++) {
    if (glue(w[i]) || digraph(w[i - 1], w[i])) continue;
    if (latin && v[i - 1] && v[i]) continue;
    // a vowel must stay on each side
    if (!v.slice(0, i).some(Boolean) || !v.slice(i).some(Boolean)) continue;
    const va = v[i - 1],
      vb = v[i];
    if (va && !vb && i + 1 < w.length && v[i + 1]) out.push(i);
    else if (!va && !vb) {
      let j = i - 1;
      while (j >= 0 && !v[j]) j--;
      let k = i;
      while (k < w.length && !v[k]) k++;
      if (j >= 0 && k < w.length && i - 1 === j + 1) out.push(i);
    } else if (va && vb) out.push(i);
  }
  return out;
}

// ------------------------------------------------------------ vertical type

interface VChar {
  ch: string;
  st: Full;
  /** centre x of the column and top y of the character, from the anchor */
  cx: number;
  y: number;
  w: number;
}
/** Vertical type: characters stacked upright, columns from right to left (each paragraph starts a column). */
function layoutV(g: CanvasRenderingContext2D, d: TextData): { chars: VChar[]; cols: number; colW: number; h: number } {
  const sts = charStyles(d);
  const colW = (d.size * d.leading) / 100;
  const maxH = d.box ? d.box[1] : Infinity;
  const chars: VChar[] = [];
  let col = 0,
    y = 0,
    h = 0;
  const x0 = d.box ? d.box[0] - colW / 2 : -colW / 2;
  const arr = [...d.text];
  for (let i = 0; i < arr.length; i++) {
    const c = arr[i];
    if (c === "\n") {
      col++;
      y = 0;
      continue;
    }
    const st = sts[i];
    const adv = st.size + (st.tracking / 1000) * st.size;
    if (y + st.size > maxH && y > 0) {
      col++;
      y = 0;
    }
    setFont(g, st, d);
    const ch = st.caps ? c.toUpperCase() : c;
    chars.push({ ch, st, cx: x0 - col * colW, y, w: g.measureText(ch).width });
    y += adv;
    h = Math.max(h, y);
  }
  return { chars, cols: col + 1, colW, h };
}
function vBox(d: TextData, v: { cols: number; colW: number; h: number }): [number, number, number, number] {
  const pad = d.outline + 2;
  if (d.box) return [d.x - pad, d.y - pad, d.box[0] + pad * 2, d.box[1] + pad * 2];
  const w = v.cols * v.colW;
  return [d.x - w - pad, d.y - pad, w + pad * 2, Math.max(d.size, v.h) + pad * 2];
}

function lineBox(d: TextData, ls: Line[]): [number, number, number, number] {
  const hs = d.hscale / 100,
    vs = d.vscale / 100;
  const pad = d.outline + 2;
  if (d.box) return [d.x - pad, d.y - pad, d.box[0] + pad * 2, Math.max(d.box[1], ls.length ? (ls[ls.length - 1].top + ls[ls.length - 1].lh) * vs : 0) + pad * 2];
  const minX = Math.min(0, ...ls.map((l) => l.x)),
    maxX = Math.max(1, ...ls.map((l) => l.x + l.w));
  const hh = ls.length ? ls[ls.length - 1].top + ls[ls.length - 1].lh : d.size;
  return [d.x + minX * hs - pad, d.y - pad, Math.max(1, (maxX - minX) * hs) + pad * 2, hh * vs + pad * 2];
}

/** The box the text covers (document space): [x, y, w, h]. */
export function textBounds(d: TextData): [number, number, number, number] {
  const g = ctx2d(scratch());
  if (d.path?.length) {
    const c = renderText(d, 1, 1, true);
    void c;
    return pathBox ?? [d.x, d.y, 1, 1];
  }
  if (d.vertical) return vBox(d, layoutV(g, d));
  const b = lineBox(d, layout(g, d));
  if (d.warp && d.warp.style !== "none") {
    const pts = warpMesh(b, d.warp);
    const xs = pts.map((p) => p[0]),
      ys = pts.map((p) => p[1]);
    const x0 = Math.min(...xs, b[0]),
      y0 = Math.min(...ys, b[1]);
    return [x0, y0, Math.max(...xs, b[0] + b[2]) - x0, Math.max(...ys, b[1] + b[3]) - y0];
  }
  return b;
}
/** How far below `y` the first line's baseline is (Photoshop anchors point text on it). */
export function firstBaseline(d: TextData): number {
  if (d.vertical) return d.size * 0.88;
  const ls = layout(ctx2d(scratch()), d);
  return (ls[0]?.base ?? d.size * 0.8) * (d.vscale / 100);
}
let sc: HTMLCanvasElement | null = null;
const scratch = () => (sc ??= canvas(4, 4));
let pathBox: [number, number, number, number] | null = null;

function drawPiece(g: CanvasRenderingContext2D, p: Piece, x: number, base: number, d: TextData) {
  const st = p.st;
  setFont(g, st, d);
  const shift = (st.baseline ?? 0) + (st.script === "sup" ? -st.size * 0.33 : st.script === "sub" ? st.size * 0.15 : 0);
  const by = base - shift;
  if (st.outline > 0) {
    g.strokeStyle = st.outlineColor;
    g.lineWidth = st.outline * 2;
    g.strokeText(p.text, x, by);
  }
  g.fillStyle = st.color;
  g.fillText(p.text, x, by);
  const th = Math.max(1, st.size / 16);
  if (st.underline) g.fillRect(x, by + st.size * 0.09, p.w, th);
  if (st.strike) g.fillRect(x, by - metrics(g, st).a * 0.3 - th / 2, p.w, th);
}

/** The text drawn on a transparent canvas the size of the document. */
export function renderText(d: TextData, w: number, h: number, measureOnly = false): HTMLCanvasElement {
  const c = canvas(w, h);
  const g = ctx2d(c);
  g.textBaseline = "alphabetic";
  g.lineJoin = "round";
  if (d.path?.length) {
    // type on a path: each character stands on the path, turned with it
    const wk = pathWalker(d.path);
    if (!wk) return c;
    const sts = charStyles(d);
    let at = (d.pathStart ?? 0) * wk.len;
    let x0 = Infinity,
      y0 = Infinity,
      x1 = -Infinity,
      y1 = -Infinity;
    const chars = [...d.text.replace(/\n/g, " ")];
    // centre / right alignment along the path
    let total = 0;
    for (let i = 0; i < chars.length; i++) {
      setFont(g, sts[i], d);
      total += g.measureText(sts[i].caps ? chars[i].toUpperCase() : chars[i]).width;
    }
    if (d.align === "center") at += (wk.len - at - total) / 2;
    else if (d.align === "right") at = wk.len - total;
    for (let i = 0; i < chars.length; i++) {
      const st = sts[i];
      setFont(g, st, d);
      const ch = st.caps ? chars[i].toUpperCase() : chars[i];
      const cw = g.measureText(ch).width;
      if (at + cw / 2 > wk.len) break;
      const p = wk.at(at + cw / 2);
      x0 = Math.min(x0, p.x - st.size);
      y0 = Math.min(y0, p.y - st.size * 1.2);
      x1 = Math.max(x1, p.x + st.size);
      y1 = Math.max(y1, p.y + st.size * 0.4);
      if (!measureOnly) {
        g.save();
        g.translate(p.x, p.y);
        g.rotate(p.a);
        drawPiece(g, { text: ch, st, x: -cw / 2, w: cw, space: false }, -cw / 2, 0, d);
        g.restore();
      }
      at += cw;
    }
    pathBox = x0 === Infinity ? null : [x0, y0, x1 - x0, y1 - y0];
    return c;
  }
  if (d.vertical) {
    const v = layoutV(g, d);
    for (const ch of v.chars) {
      if (/\s/.test(ch.ch)) continue;
      const m = metrics(g, ch.st);
      drawPiece(g, { text: ch.ch, st: ch.st, x: 0, w: ch.w, space: false }, d.x + ch.cx - ch.w / 2, d.y + ch.y + (ch.st.size - (m.a + m.d)) / 2 + m.a, d);
    }
    return c;
  }
  const ls = layout(g, d);
  const draw = (t: CanvasRenderingContext2D, ox: number, oy: number) => {
    t.save();
    t.translate(ox, oy);
    t.scale(d.hscale / 100, d.vscale / 100);
    t.textBaseline = "alphabetic";
    t.lineJoin = "round";
    for (const l of ls) {
      // paragraph text: lines that do not fit in the box are not shown (as in Photoshop)
      if (d.box && l.top + l.lh > d.box[1] / (d.vscale / 100) + 0.5 && l !== ls[0]) break;
      for (const p of l.pieces) if (!p.space || p.st.underline || p.st.strike) drawPiece(t, p, l.x + p.x, l.base, d);
    }
    t.restore();
  };
  if (!d.warp || d.warp.style === "none") {
    draw(g, d.x, d.y);
    return c;
  }
  // warped: drawn flat on its own canvas, then bent through a Bézier envelope
  const b = lineBox(d, ls);
  const flat = canvas(Math.ceil(b[2]), Math.ceil(b[3]));
  draw(ctx2d(flat), d.x - b[0], d.y - b[1]);
  const x: Xf = { layerId: "", float: flat, base: c, mask: null, bx: b[0], by: b[1], bw: flat.width, bh: flat.height, cx: b[0] + b[2] / 2, cy: b[1] + b[3] / 2, w: flat.width, h: flat.height, rot: 0, quad: null, warp: warpMesh(b, d.warp), mode: "warp" };
  return renderXf(x, true);
}

/**
 * The 16 control points (row by row) of a warp style over box b: Photoshop's warp styles as Bézier envelopes,
 * with bend and horizontal / vertical distortion.
 */
export function warpMesh(b: [number, number, number, number], wp: TextWarp): [number, number][] {
  const [x, y, w, h] = b;
  const k = wp.bend / 100;
  const P: [number, number][] = [];
  for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) P.push([x + (c * w) / 3, y + (r * h) / 3]);
  const at = (r: number, c: number) => P[r * 4 + c];
  const mv = (r: number, c: number, dx: number, dy: number) => {
    at(r, c)[0] += dx;
    at(r, c)[1] += dy;
  };
  const inner = [1, 2];
  const B = h * 0.66 * k;
  switch (wp.style) {
    case "arc":
      for (let r = 0; r < 4; r++) for (const c of inner) mv(r, c, 0, -B);
      break;
    case "arcLower":
      for (const c of inner) mv(3, c, 0, B);
      for (const c of inner) mv(2, c, 0, B * 0.5);
      break;
    case "arcUpper":
      for (const c of inner) mv(0, c, 0, -B);
      for (const c of inner) mv(1, c, 0, -B * 0.5);
      break;
    case "arch":
      for (let r = 0; r < 4; r++) for (const c of inner) mv(r, c, 0, -B * (r === 3 ? 0.4 : 1));
      for (let r = 0; r < 3; r++) {
        mv(r, 0, -w * 0.06 * k * (3 - r), 0);
        mv(r, 3, w * 0.06 * k * (3 - r), 0);
      }
      break;
    case "bulge":
      for (const c of inner) {
        mv(0, c, 0, -B * 0.7);
        mv(3, c, 0, B * 0.7);
      }
      break;
    case "flag":
      for (let r = 0; r < 4; r++) {
        mv(r, 1, 0, -B * 0.8);
        mv(r, 2, 0, B * 0.8);
      }
      break;
    case "wave":
      mv(0, 1, 0, -B * 0.8);
      mv(0, 2, 0, B * 0.8);
      mv(3, 1, 0, B * 0.8);
      mv(3, 2, 0, -B * 0.8);
      break;
    case "fish":
      for (const c of inner) {
        mv(0, c, 0, -B * 0.6);
        mv(3, c, 0, B * 0.6);
      }
      mv(0, 3, 0, B * 0.3);
      mv(3, 3, 0, -B * 0.3);
      break;
    case "rise":
      for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) mv(r, c, 0, -B * (c / 3) * 0.9);
      break;
    case "squeeze":
      for (const c of inner) {
        mv(0, c, 0, B * 0.6);
        mv(3, c, 0, -B * 0.6);
      }
      break;
    case "inflate":
      for (const c of inner) {
        mv(0, c, 0, -B * 0.6);
        mv(3, c, 0, B * 0.6);
      }
      for (const r of inner) {
        mv(r, 0, -w * 0.12 * k, 0);
        mv(r, 3, w * 0.12 * k, 0);
      }
      break;
  }
  // distortion: one side taller (horizontal) or one end wider (vertical)
  const hd = wp.hdist / 100,
    vd = wp.vdist / 100;
  if (hd || vd) {
    const cy = y + h / 2,
      cx = x + w / 2;
    for (let r = 0; r < 4; r++)
      for (let c = 0; c < 4; c++) {
        const p = at(r, c);
        p[1] = cy + (p[1] - cy) * (1 + hd * ((c / 3) * 2 - 1));
        p[0] = cx + (p[0] - cx) * (1 + vd * (1 - (r / 3) * 2));
      }
  }
  return P;
}

/** CSS for the editing box so it shows the text as it will be drawn (`zoom`: screen px per document px). */
export function editorCss(d: TextStyle & { box?: [number, number] | null }, zoom: number): Partial<CSSStyleDeclaration> {
  const box = (d as TextData).box;
  return {
    font: fontCss(d, d.size * zoom),
    color: d.color,
    lineHeight: `${(d.size * d.leading * zoom) / 100}px`,
    letterSpacing: `${(d.tracking / 1000) * d.size * zoom}px`,
    textAlign: d.align,
    textTransform: d.caps ? "uppercase" : "none",
    fontVariantCaps: d.smallCaps ? "small-caps" : "normal",
    fontKerning: d.noKerning ? "none" : "normal",
    fontFeatureSettings: d.features ?? "normal",
    fontVariationSettings: d.axes ?? "normal",
    writingMode: d.vertical ? "vertical-rl" : "horizontal-tb",
    textOrientation: d.vertical ? "upright" : "mixed",
    textDecoration: [d.underline ? "underline" : "", d.strike ? "line-through" : ""].filter(Boolean).join(" ") || "none",
    webkitTextStroke: d.outline > 0 ? `${d.outline * zoom}px ${d.outlineColor}` : "",
    whiteSpace: box ? "pre-wrap" : "pre",
    transform: box ? `scale(${d.hscale / 100}, ${d.vscale / 100})` : `translateX(${d.align === "center" ? -50 : d.align === "right" ? -100 : 0}%) scale(${d.hscale / 100}, ${d.vscale / 100})`,
    transformOrigin: box ? "0 0" : d.align === "center" ? "50% 0" : d.align === "right" ? "100% 0" : "0 0",
  };
}

/** Keeps runs in place as the text is edited (characters inserted or deleted between `old` and `now`). */
export function shiftRuns(runs: Run[] | undefined, old: string, now: string): Run[] | undefined {
  if (!runs?.length) return runs;
  let p = 0;
  while (p < old.length && p < now.length && old[p] === now[p]) p++;
  let so = old.length,
    sn = now.length;
  while (so > p && sn > p && old[so - 1] === now[sn - 1]) {
    so--;
    sn--;
  }
  const delta = sn - so;
  return runs
    .map((r) => {
      const map = (i: number) => (i <= p ? i : i >= so ? i + delta : p + Math.min(i - p, sn - p));
      return { ...r, s: map(r.s), e: map(r.e) };
    })
    .filter((r) => r.e > r.s);
}
/** Adds a style to characters [s, e) (later runs win). */
export function addRun(runs: Run[] | undefined, s: number, e: number, st: CharStyle): Run[] {
  return [...(runs ?? []), { s, e, st }];
}

// ------------------------------------------------------------ installed fonts

const CANDIDATES = [
  "Inter Variable", "Arial", "Arial Black", "Arial Narrow", "Bahnschrift", "Calibri", "Cambria", "Candara", "Comic Sans MS",
  "Consolas", "Constantia", "Corbel", "Courier New", "Ebrima", "Franklin Gothic Medium", "Gabriola", "Gadugi", "Georgia",
  "Impact", "Ink Free", "Lucida Console", "Lucida Sans Unicode", "Malgun Gothic", "Microsoft Sans Serif", "Mongolian Baiti",
  "MV Boli", "Palatino Linotype", "Segoe Print", "Segoe Script", "Segoe UI", "Segoe UI Black", "Segoe UI Light",
  "Segoe UI Semibold", "Segoe UI Emoji", "Sitka Text", "Sylfaen", "Symbol", "Tahoma", "Times New Roman", "Trebuchet MS",
  "Verdana", "Webdings", "Wingdings", "Yu Gothic", "Book Antiqua", "Century Gothic", "Garamond", "Gill Sans MT",
  "Helvetica", "Helvetica Neue", "Futura", "Gotham", "Montserrat", "Roboto", "Open Sans", "Lato", "Oswald", "Raleway",
  "Poppins", "Noto Sans", "Noto Serif", "PT Sans", "PT Serif", "Ubuntu", "Source Sans Pro", "Bebas Neue", "Rubik",
  "Fira Sans", "JetBrains Mono", "Cascadia Code", "Cascadia Mono", "Lobster", "Pacifico", "Playfair Display",
];

/** Is `font` installed? (its text is measured against two different fallbacks) */
function installed(font: string): boolean {
  if (font === "Inter Variable") return true;
  const g = ctx2d(scratch());
  const probe = "mmmmmmmmmlliWWQ@#аяж";
  return ["monospace", "serif"].some((fb) => {
    g.font = `40px ${fb}`;
    const a = g.measureText(probe).width;
    g.font = `40px "${font}", ${fb}`;
    return g.measureText(probe).width !== a;
  });
}

let fontList: string[] | null = null;
/** Installed font families, sorted (the system's full list when the browser can give it). */
export async function listFonts(): Promise<string[]> {
  if (fontList) return fontList;
  // the backend's list of every installed face (or the browser's, when it may give it)
  let names: string[] = await fontFamilies().catch(() => []);
  if (!names.length) names = CANDIDATES.filter(installed);
  if (!names.includes("Inter Variable")) names.push("Inter Variable");
  fontList = names.sort((a, b) => a.localeCompare(b));
  return fontList;
}
