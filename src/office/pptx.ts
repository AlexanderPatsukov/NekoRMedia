// PowerPoint files (.pptx) for «Презентації»: reads a deck into slides of positioned shapes, with everything the
// slide inherits from its layout, master and theme worked out (sizes, colours, fonts, bullets, backgrounds), and
// writes it back. Saving keeps the package as it was: slides nobody touched are written byte for byte, and in a
// changed slide every shape keeps its own XML, with only what was edited (place, text, fill, line) put in.
import { el, kid, kids, parseXml, path, setAttr, textOf, writeXml, type XNode } from "./xml";
import { unzip, utf8, zip } from "./zip";

export const EMU = 12700; // one point
const te = new TextEncoder();

export interface Run {
  t: string;
  size: number;
  font: string;
  color: string;
  b?: boolean;
  i?: boolean;
  u?: boolean;
  s?: boolean;
  /** a line break inside the paragraph */
  br?: boolean;
}
export interface Para {
  runs: Run[];
  align: "l" | "ctr" | "r" | "just";
  /** the bullet's text ("•", "1."), none when empty */
  bu: string;
  /** numbered: arabicPeriod and the like */
  num?: string;
  buColor?: string;
  lvl: number;
  marL: number;
  indent: number;
  /** line spacing as a multiple (1 = single) */
  line: number;
  before: number;
  after: number;
  /** what new text in the paragraph looks like (its end mark) */
  size: number;
  font: string;
  color: string;
  b?: boolean;
  i?: boolean;
}
export interface Shape {
  id: number;
  kind: "sp" | "pic" | "cxn" | "grp" | "frame" | "other";
  name: string;
  /** preset geometry (rect, ellipse, …) or "cust" */
  geom: string;
  x: number;
  y: number;
  w: number;
  h: number;
  rot: number;
  flipH?: boolean;
  flipV?: boolean;
  fill: string | null;
  line: string | null;
  lineW: number;
  dash?: string;
  headEnd?: boolean;
  tailEnd?: boolean;
  /** text, when the shape can hold it */
  paras: Para[] | null;
  anchor: "t" | "ctr" | "b";
  inset: [number, number, number, number];
  wrap: boolean;
  /** an empty placeholder's prompt */
  prompt?: string;
  ph?: string;
  img?: string;
  crop?: [number, number, number, number];
  /** a custom geometry's outline, in the shape's own points */
  svg?: string;
  /** the box the outline was drawn in (it stretches with the shape) */
  vb?: [number, number];
  /** the box grows with its text (a text box) */
  grow?: boolean;
  /** a table, a chart: drawn from this HTML */
  html?: string;
  kids?: Shape[];
  /** a table's own XML (a:tbl), once its cells or rows were edited here */
  tbl?: XNode;
  /** the shape's XML as read (never changed in place) */
  node?: XNode;
  /** what was edited since it was read */
  mod?: { xfrm?: boolean; text?: boolean; fill?: boolean; line?: boolean; tbl?: boolean };
  /** kept for saving only: something this editor does not show (hidden, an ink stroke, …) */
  ghost?: boolean;
  /** a picture added here: its bytes go into the package when saved */
  newImg?: { bytes: Uint8Array; ext: string };
}
export interface Slide {
  shapes: Shape[];
  bg: string;
  /** the layout's and master's own drawings, shown under the slide */
  under: Shape[];
  layout: string;
  path?: string;
  node?: XNode;
  rels?: XNode;
  bgMod?: boolean;
  changed?: boolean;
  /** made by duplicating: these relationship ids are the ones that came along */
  hidden?: boolean;
  /** the speaker's notes, a line for each paragraph */
  notes?: string;
  notesMod?: boolean;
  /** how the show moves to this slide */
  transition?: Transition;
  transMod?: boolean;
}
export type Transition = "fade" | "push" | "wipe" | "cover" | "split" | "zoom";
export const TRANSITIONS: Transition[] = ["fade", "push", "wipe", "cover", "split", "zoom"];
export interface Deck {
  w: number;
  h: number;
  slides: Slide[];
  pkg: Map<string, Uint8Array>;
  layouts: { path: string; name: string; type: string }[];
  fonts: { major: string; minor: string };
  scheme: Record<string, string>;
  defStyle?: XNode;
}

// ------------------------------------------------------------------ paths and relationships
const dirOf = (p: string) => p.slice(0, p.lastIndexOf("/") + 1);
function resolve(base: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const out = dirOf(base).split("/").filter(Boolean);
  for (const s of target.split("/")) {
    if (s === "..") out.pop();
    else if (s && s !== ".") out.push(s);
  }
  return out.join("/");
}
const relsPath = (p: string) => `${dirOf(p)}_rels/${p.slice(p.lastIndexOf("/") + 1)}.rels`;
interface Rel {
  id: string;
  type: string;
  target: string;
  external: boolean;
}
function relsOf(pkg: Map<string, Uint8Array>, part: string): Map<string, Rel> {
  const m = new Map<string, Rel>();
  const x = pkg.get(relsPath(part));
  if (!x) return m;
  for (const r of kids(parseXml(utf8(x)), "Relationship")) {
    const ext = r.a.TargetMode === "External";
    m.set(r.a.Id, { id: r.a.Id, type: r.a.Type.slice(r.a.Type.lastIndexOf("/") + 1), target: ext ? r.a.Target : resolve(part, r.a.Target), external: ext });
  }
  return m;
}
const relOfType = (rels: Map<string, Rel>, type: string) => [...rels.values()].find((r) => r.type === type);
const xmlOf = (pkg: Map<string, Uint8Array>, p: string) => {
  const d = pkg.get(p);
  return d ? parseXml(utf8(d)) : undefined;
};

// ------------------------------------------------------------------ colours
function hex(r: number, g: number, b: number) {
  const c = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
  return `#${c(r)}${c(g)}${c(b)}`;
}
function rgbOf(h: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})/i.exec(h);
  const v = m ? parseInt(m[1], 16) : 0;
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}
function toHsl([r, g, b]: number[]): [number, number, number] {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  const l = (mx + mn) / 2;
  if (mx === mn) return [0, 0, l];
  const d = mx - mn;
  const s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  const hh = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [hh / 6, s, l];
}
function fromHsl([hh, s, l]: number[]): [number, number, number] {
  if (s === 0) return [l * 255, l * 255, l * 255];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
  const f = (t: number) => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    return t < 1 / 6 ? p + (q - p) * 6 * t : t < 1 / 2 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p;
  };
  return [f(hh + 1 / 3) * 255, f(hh) * 255, f(hh - 1 / 3) * 255];
}
const PRST: Record<string, string> = { black: "#000000", white: "#ffffff", red: "#ff0000", green: "#008000", blue: "#0000ff", yellow: "#ffff00", gray: "#808080", grey: "#808080", orange: "#ffa500", darkBlue: "#00008b", darkRed: "#8b0000", lightGray: "#d3d3d3" };

interface Ctx {
  scheme: Record<string, string>;
  map: Record<string, string>;
  fonts: { major: string; minor: string };
  lnW: number[];
  /** the colour a style reference passes down (phClr) */
  ph?: string;
}
/** the colour of a fill or colour element (solidFill, a:fgClr, the colour child itself) */
function colorOf(n: XNode | undefined, ctx: Ctx): string | null {
  if (!n) return null;
  const c = ["srgbClr", "schemeClr", "sysClr", "prstClr", "scrgbClr", "hslClr"].includes(n.n) ? n : kids(n).find((k) => ["srgbClr", "schemeClr", "sysClr", "prstClr", "scrgbClr", "hslClr"].includes(k.n));
  if (!c) return null;
  let base: string;
  if (c.n === "srgbClr") base = "#" + (c.a.val || "000000");
  else if (c.n === "sysClr") base = "#" + (c.a.lastClr || (c.a.val === "window" ? "ffffff" : "000000"));
  else if (c.n === "prstClr") base = PRST[c.a.val] ?? "#000000";
  else if (c.n === "scrgbClr") base = hex((+c.a.r / 1e5) * 255, (+c.a.g / 1e5) * 255, (+c.a.b / 1e5) * 255);
  else if (c.n === "hslClr") base = hex(...fromHsl([+c.a.hue / 21600000, +c.a.sat / 1e5, +c.a.lum / 1e5]));
  else {
    const v = c.a.val;
    if (v === "phClr") base = ctx.ph ?? "#000000";
    else base = ctx.scheme[ctx.map[v] ?? v] ?? ctx.scheme[v] ?? "#000000";
  }
  let rgb = rgbOf(base);
  let alpha = 1;
  for (const m of kids(c)) {
    const v = +m.a.val / 1e5;
    if (!isFinite(v)) continue;
    if (m.n === "alpha") alpha = v;
    else if (m.n === "lumMod" || m.n === "lumOff" || m.n === "satMod") {
      const hsl = toHsl(rgb);
      if (m.n === "lumMod") hsl[2] *= v;
      else if (m.n === "lumOff") hsl[2] += v;
      else hsl[1] *= v;
      hsl[1] = Math.min(1, hsl[1]);
      hsl[2] = Math.max(0, Math.min(1, hsl[2]));
      rgb = fromHsl(hsl);
    } else if (m.n === "tint") rgb = rgb.map((x) => x * v + 255 * (1 - v)) as typeof rgb;
    else if (m.n === "shade") rgb = rgb.map((x) => x * v) as typeof rgb;
  }
  return alpha < 1 ? `rgba(${rgb.map(Math.round).join(",")},${alpha.toFixed(3)})` : hex(...rgb);
}
/** a shape's or background's fill as CSS: a colour, a gradient, a picture; null for none, undefined when unsaid */
function fillOf(pr: XNode | undefined, ctx: Ctx, img?: (rid: string) => string | undefined): string | null | undefined {
  if (!pr) return undefined;
  for (const k of kids(pr)) {
    if (k.n === "noFill") return null;
    if (k.n === "solidFill") return colorOf(k, ctx);
    if (k.n === "gradFill") {
      const stops = kids(kid(k, "gsLst"), "gs").map((g) => `${colorOf(g, ctx) ?? "#000"} ${+g.a.pos / 1000}%`);
      const lin = kid(k, "lin");
      const ang = lin ? +lin.a.ang / 60000 + 90 : 180;
      if (!stops.length) return null;
      return kid(k, "path") ? `radial-gradient(${stops.join(", ")})` : `linear-gradient(${ang}deg, ${stops.join(", ")})`;
    }
    if (k.n === "blipFill" && img) {
      const rid = path(k, "blip")?.a.embed;
      const u = rid && img(rid);
      return u ? `url("${u}") center / cover no-repeat` : null;
    }
    if (k.n === "pattFill") return colorOf(kid(k, "fgClr"), ctx);
  }
  return undefined;
}
/** a plain colour out of a fill, for SVG and the editor's pickers */
export function solidOf(fill: string | null): string | null {
  if (!fill) return null;
  if (fill.startsWith("#") || fill.startsWith("rgb")) return fill;
  const m = /(#[0-9a-f]{6}|rgba?\([^)]*\))/i.exec(fill);
  return m ? m[1] : null;
}

// ------------------------------------------------------------------ text styles
/** one level's paragraph properties, merged from the style chain (later wins) */
interface Lvl {
  p: XNode[];
}
const LVL = (lst: XNode | undefined, lvl: number) => kid(lst, `lvl${lvl + 1}pPr`);
function fontName(t: string | undefined, ctx: Ctx): string | undefined {
  if (!t) return undefined;
  if (t.startsWith("+mj")) return ctx.fonts.major;
  if (t.startsWith("+mn")) return ctx.fonts.minor;
  return t;
}
interface RunPr {
  size: number;
  font: string;
  color: string;
  b?: boolean;
  i?: boolean;
  u?: boolean;
  s?: boolean;
}
function applyRPr(r: RunPr, n: XNode | undefined, ctx: Ctx) {
  if (!n) return;
  if (n.a.sz) r.size = +n.a.sz / 100;
  if (n.a.b !== undefined) r.b = n.a.b === "1" || n.a.b === "true";
  if (n.a.i !== undefined) r.i = n.a.i === "1" || n.a.i === "true";
  if (n.a.u !== undefined) r.u = n.a.u !== "none";
  if (n.a.strike !== undefined) r.s = n.a.strike !== "noStrike";
  const c = kid(n, "solidFill");
  if (c) r.color = colorOf(c, ctx) ?? r.color;
  const f = fontName(kid(n, "latin")?.a.typeface, ctx) ?? fontName(kid(n, "cs")?.a.typeface, ctx);
  if (f) r.font = f;
}
interface ParaPr {
  align: Para["align"];
  marL: number;
  indent: number;
  bu: string;
  num?: string;
  numStart?: number;
  buColor?: string;
  buFont?: string;
  line: number;
  before: number;
  beforePct?: number;
  after: number;
  afterPct?: number;
}
function applyPPr(p: ParaPr, n: XNode | undefined, ctx: Ctx) {
  if (!n) return;
  if (n.a.algn) p.align = (n.a.algn === "dist" ? "just" : n.a.algn) as Para["align"];
  if (n.a.marL) p.marL = +n.a.marL / EMU;
  if (n.a.indent) p.indent = +n.a.indent / EMU;
  for (const k of kids(n)) {
    if (k.n === "buNone") {
      p.bu = "";
      p.num = undefined;
    } else if (k.n === "buChar") {
      p.bu = k.a.char || "•";
      p.num = undefined;
    } else if (k.n === "buAutoNum") {
      p.num = k.a.type || "arabicPeriod";
      p.numStart = +(k.a.startAt || 1);
      p.bu = "";
    } else if (k.n === "buClr") p.buColor = colorOf(k, ctx) ?? undefined;
    else if (k.n === "buFont") p.buFont = k.a.typeface;
    else if (k.n === "lnSpc") {
      const pct = kid(k, "spcPct"), pts = kid(k, "spcPts");
      if (pct) p.line = +pct.a.val / 1e5;
      else if (pts) p.line = -(+pts.a.val / 100);
    } else if (k.n === "spcBef" || k.n === "spcAft") {
      const pct = kid(k, "spcPct"), pts = kid(k, "spcPts");
      const pt = pts ? +pts.a.val / 100 : 0;
      const pc = pct ? +pct.a.val / 1e5 : undefined;
      if (k.n === "spcBef") {
        p.before = pt;
        p.beforePct = pc;
      } else {
        p.after = pt;
        p.afterPct = pc;
      }
    }
  }
}
function numText(type: string, n: number): string {
  const roman = (v: number) => {
    const t: [number, string][] = [[1000, "m"], [900, "cm"], [500, "d"], [400, "cd"], [100, "c"], [90, "xc"], [50, "l"], [40, "xl"], [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"]];
    let s = "";
    for (const [k, r] of t) while (v >= k) {
      s += r;
      v -= k;
    }
    return s;
  };
  const alpha = (v: number) => String.fromCharCode(97 + ((v - 1) % 26));
  let core = String(n);
  if (type.startsWith("alphaLc")) core = alpha(n);
  else if (type.startsWith("alphaUc")) core = alpha(n).toUpperCase();
  else if (type.startsWith("romanLc")) core = roman(n);
  else if (type.startsWith("romanUc")) core = roman(n).toUpperCase();
  if (type.endsWith("ParenBoth")) return `(${core})`;
  if (type.endsWith("ParenR")) return `${core})`;
  if (type.endsWith("Plain")) return core;
  return `${core}.`;
}

/** the text of a txBody, each paragraph's look worked out from the chain of list styles */
function readText(tx: XNode | undefined, chain: (XNode | undefined)[], ctx: Ctx, base: RunPr, slideNo = 1, over?: Partial<RunPr>): Para[] | null {
  if (!tx) return null;
  const autofit = path(tx, "bodyPr", "normAutofit");
  const scale = autofit?.a.fontScale ? +autofit.a.fontScale / 1e5 : 1;
  const lnRed = autofit?.a.lnSpcReduction ? +autofit.a.lnSpcReduction / 1e5 : 0;
  const all = [...chain, kid(tx, "lstStyle")];
  const out: Para[] = [];
  const counters: number[] = [];
  for (const p of kids(tx, "p")) {
    const pPr = kid(p, "pPr");
    const lvl = +(pPr?.a.lvl ?? 0);
    const pp: ParaPr = { align: "l", marL: 0, indent: 0, bu: "", line: 1, before: 0, after: 0 };
    const rp: RunPr = { ...base };
    for (const lst of all) {
      applyPPr(pp, kid(lst, "defPPr"), ctx);
      applyRPr(rp, path(lst, "defPPr", "defRPr"), ctx);
      const l = LVL(lst, lvl);
      applyPPr(pp, l, ctx);
      applyRPr(rp, kid(l, "defRPr"), ctx);
    }
    // a shape's theme style (fontRef) outranks the deck's default text style
    if (over) Object.assign(rp, over);
    applyPPr(pp, pPr, ctx);
    const runs: Run[] = [];
    for (const r of kids(p)) {
      if (r.n === "r" || r.n === "fld") {
        const x: RunPr = { ...rp };
        applyRPr(x, kid(r, "rPr"), ctx);
        let t = textOf(kid(r, "t"));
        if (r.n === "fld" && r.a.type === "slidenum") t = String(slideNo);
        runs.push({ t, ...x, size: Math.round(x.size * scale * 10) / 10 });
      } else if (r.n === "br") {
        const x: RunPr = { ...rp };
        applyRPr(x, kid(r, "rPr"), ctx);
        runs.push({ t: "", br: true, ...x, size: Math.round(x.size * scale * 10) / 10 });
      }
    }
    const end: RunPr = { ...rp };
    applyRPr(end, kid(p, "endParaRPr"), ctx);
    const first = runs.find((r) => r.t) ?? end;
    let bu = pp.bu;
    if (pp.num) {
      counters.length = lvl + 1;
      counters[lvl] = (counters[lvl] ?? (pp.numStart ?? 1) - 1) + 1;
      bu = numText(pp.num, counters[lvl]);
    } else counters.length = lvl;
    // a bullet in a symbol font: Wingdings' "§" is a square, "Ø" an arrow; shown with plain characters
    if (bu && pp.buFont && /wingdings|symbol/i.test(pp.buFont)) bu = { "§": "▪", "Ø": "➢", "ü": "✓", "q": "❑", "v": "❖", "n": "■", "l": "●", "Ÿ": "•", "·": "•" }[bu] ?? "•";
    const size = Math.round(end.size * scale * 10) / 10;
    const fs = first.size * scale;
    out.push({
      runs,
      align: pp.align,
      // an empty paragraph keeps its bullet (it shows once something is typed)
      bu: bu || (pp.num ? numText(pp.num, 1) : ""),
      num: pp.num,
      buColor: pp.buColor,
      lvl,
      marL: pp.marL,
      indent: pp.indent,
      line: pp.line > 0 ? Math.max(0.5, pp.line - lnRed) : pp.line,
      before: pp.beforePct !== undefined ? pp.beforePct * fs * 1.2 : pp.before,
      after: pp.afterPct !== undefined ? pp.afterPct * fs * 1.2 : pp.after,
      size,
      font: (runs.find((r) => r.t) ?? end).font,
      color: (runs.find((r) => r.t) ?? end).color,
      b: end.b || undefined,
      i: end.i || undefined,
    });
  }
  return out;
}

// ------------------------------------------------------------------ geometry
/** SVG outlines of the common preset shapes, for a w×h box */
export function presetPath(prst: string, w: number, h: number): string | null {
  const P = (pts: [number, number][]) => "M" + pts.map(([x, y]) => `${(x * w).toFixed(2)} ${(y * h).toFixed(2)}`).join(" L") + " Z";
  const m = Math.min(w, h);
  switch (prst) {
    case "triangle": return P([[0.5, 0], [1, 1], [0, 1]]);
    case "rtTriangle": return P([[0, 0], [1, 1], [0, 1]]);
    case "diamond": return P([[0.5, 0], [1, 0.5], [0.5, 1], [0, 0.5]]);
    case "parallelogram": { const a = (m * 0.25) / w; return P([[a, 0], [1, 0], [1 - a, 1], [0, 1]]); }
    case "trapezoid": { const a = (m * 0.25) / w; return P([[a, 0], [1 - a, 0], [1, 1], [0, 1]]); }
    case "pentagon": return P([[0.5, 0], [1, 0.38], [0.81, 1], [0.19, 1], [0, 0.38]]);
    case "hexagon": { const a = (m * 0.25) / w; return P([[a, 0], [1 - a, 0], [1, 0.5], [1 - a, 1], [a, 1], [0, 0.5]]); }
    case "octagon": { const a = (m * 0.29) / w, b = (m * 0.29) / h; return P([[a, 0], [1 - a, 0], [1, b], [1, 1 - b], [1 - a, 1], [a, 1], [0, 1 - b], [0, b]]); }
    case "homePlate": { const a = (m * 0.5) / w; return P([[0, 0], [1 - a, 0], [1, 0.5], [1 - a, 1], [0, 1]]); }
    case "chevron": { const a = (m * 0.5) / w; return P([[0, 0], [1 - a, 0], [1, 0.5], [1 - a, 1], [0, 1], [a, 0.5]]); }
    case "rightArrow": { const a = Math.min(0.5, (m * 0.5) / w); return P([[0, 0.25], [1 - a, 0.25], [1 - a, 0], [1, 0.5], [1 - a, 1], [1 - a, 0.75], [0, 0.75]]); }
    case "leftArrow": { const a = Math.min(0.5, (m * 0.5) / w); return P([[1, 0.25], [a, 0.25], [a, 0], [0, 0.5], [a, 1], [a, 0.75], [1, 0.75]]); }
    case "upArrow": { const a = Math.min(0.5, (m * 0.5) / h); return P([[0.25, 1], [0.25, a], [0, a], [0.5, 0], [1, a], [0.75, a], [0.75, 1]]); }
    case "downArrow": { const a = Math.min(0.5, (m * 0.5) / h); return P([[0.25, 0], [0.75, 0], [0.75, 1 - a], [1, 1 - a], [0.5, 1], [0, 1 - a], [0.25, 1 - a]]); }
    case "leftRightArrow": { const a = Math.min(0.5, (m * 0.5) / w); return P([[0, 0.5], [a, 0], [a, 0.25], [1 - a, 0.25], [1 - a, 0], [1, 0.5], [1 - a, 1], [1 - a, 0.75], [a, 0.75], [a, 1]]); }
    case "plus": case "mathPlus": { const a = 0.25; return P([[a, 0], [1 - a, 0], [1 - a, a], [1, a], [1, 1 - a], [1 - a, 1 - a], [1 - a, 1], [a, 1], [a, 1 - a], [0, 1 - a], [0, a], [a, a]].map(([x, y]) => [x, y]) as [number, number][]); }
    case "star4": return P([[0.5, 0], [0.62, 0.38], [1, 0.5], [0.62, 0.62], [0.5, 1], [0.38, 0.62], [0, 0.5], [0.38, 0.38]]);
    case "star5": return P([[0.5, 0], [0.61, 0.35], [0.98, 0.35], [0.68, 0.57], [0.79, 0.91], [0.5, 0.7], [0.21, 0.91], [0.32, 0.57], [0.02, 0.35], [0.39, 0.35]]);
    case "star6": return P([[0.5, 0], [0.63, 0.25], [0.93, 0.25], [0.75, 0.5], [0.93, 0.75], [0.63, 0.75], [0.5, 1], [0.37, 0.75], [0.07, 0.75], [0.25, 0.5], [0.07, 0.25], [0.37, 0.25]]);
    case "flowChartDecision": return P([[0.5, 0], [1, 0.5], [0.5, 1], [0, 0.5]]);
    case "heart": return `M${w / 2} ${h * 0.25} C${w / 2} ${-h * 0.05} ${-w * 0.2} ${h * 0.05} ${w * 0.02} ${h * 0.4} C${w * 0.12} ${h * 0.62} ${w / 2} ${h * 0.85} ${w / 2} ${h} C${w / 2} ${h * 0.85} ${w * 0.88} ${h * 0.62} ${w * 0.98} ${h * 0.4} C${w * 1.2} ${h * 0.05} ${w / 2} ${-h * 0.05} ${w / 2} ${h * 0.25} Z`;
    case "wedgeRectCallout": case "wedgeRoundRectCallout": return P([[0, 0], [1, 0], [1, 0.8], [0.4, 0.8], [0.2, 1], [0.25, 0.8], [0, 0.8]]);
  }
  return null;
}
/** a custom geometry (custGeom) as an SVG path in the shape's points */
function custPath(g: XNode, w: number, h: number): string {
  let d = "";
  for (const p of kids(kid(g, "pathLst"), "path")) {
    const pw = +(p.a.w || 0) || w / 1, ph = +(p.a.h || 0) || h / 1;
    const sx = p.a.w ? w / pw : 1 / EMU, sy = p.a.h ? h / ph : 1 / EMU;
    const pt = (n: XNode | undefined): [number, number] => [+(n?.a.x ?? 0) * sx, +(n?.a.y ?? 0) * sy];
    let cx = 0, cy = 0;
    for (const c of kids(p)) {
      const pts = kids(c, "pt").map(pt);
      if (c.n === "moveTo" && pts[0]) {
        [cx, cy] = pts[0];
        d += `M${cx.toFixed(2)} ${cy.toFixed(2)}`;
      } else if (c.n === "lnTo" && pts[0]) {
        [cx, cy] = pts[0];
        d += `L${cx.toFixed(2)} ${cy.toFixed(2)}`;
      } else if (c.n === "cubicBezTo" && pts.length === 3) {
        d += `C${pts.map(([x, y]) => `${x.toFixed(2)} ${y.toFixed(2)}`).join(" ")}`;
        [cx, cy] = pts[2];
      } else if (c.n === "quadBezTo" && pts.length === 2) {
        d += `Q${pts.map(([x, y]) => `${x.toFixed(2)} ${y.toFixed(2)}`).join(" ")}`;
        [cx, cy] = pts[1];
      } else if (c.n === "arcTo") {
        const wr = +c.a.wR * sx, hr = +c.a.hR * sy;
        const st = ((+c.a.stAng / 60000) * Math.PI) / 180, sw = ((+c.a.swAng / 60000) * Math.PI) / 180;
        const ox = cx - wr * Math.cos(st), oy = cy - hr * Math.sin(st);
        const ex = ox + wr * Math.cos(st + sw), ey = oy + hr * Math.sin(st + sw);
        d += `A${wr.toFixed(2)} ${hr.toFixed(2)} 0 ${Math.abs(sw) > Math.PI ? 1 : 0} ${sw > 0 ? 1 : 0} ${ex.toFixed(2)} ${ey.toFixed(2)}`;
        cx = ex;
        cy = ey;
      } else if (c.n === "close") d += "Z";
    }
  }
  return d;
}

// ------------------------------------------------------------------ reading
interface Part {
  path: string;
  node: XNode;
  rels: Map<string, Rel>;
}
interface Tpl {
  master: Part;
  layout: Part;
  ctx: Ctx;
  txStyles: { title?: XNode; body?: XNode; other?: XNode };
  defStyle?: XNode;
}
function phOf(sp: XNode): { type: string; idx?: string } | undefined {
  const nv = kids(sp).find((k) => k.n.startsWith("nv"));
  const ph = path(nv, "nvPr", "ph");
  if (!ph) return undefined;
  return { type: ph.a.type || "body", idx: ph.a.idx };
}
const isTitle = (t: string) => t === "title" || t === "ctrTitle";
/** the placeholder a slide's shape inherits from in a layout or master */
function findPh(tree: XNode | undefined, ph: { type: string; idx?: string }, byIdx: boolean): XNode | undefined {
  if (!tree) return undefined;
  const sps = kids(tree, "sp");
  if (byIdx && ph.idx !== undefined) {
    const x = sps.find((s) => phOf(s)?.idx === ph.idx);
    if (x) return x;
  }
  const same = sps.find((s) => {
    const p = phOf(s);
    return p && (p.type === ph.type || (isTitle(p.type) && isTitle(ph.type)));
  });
  if (same) return same;
  // a master has one body placeholder for every kind of content
  if (!byIdx && !isTitle(ph.type) && !["dt", "ftr", "sldNum"].includes(ph.type)) return sps.find((s) => phOf(s)?.type === "body");
  return undefined;
}
const xfrmOf = (n: XNode | undefined) => {
  const x = n && (kid(n, "xfrm") ?? path(n, "spPr", "xfrm") ?? path(n, "grpSpPr", "xfrm"));
  const off = kid(x, "off"), ext = kid(x, "ext");
  if (!off || !ext) return undefined;
  return { x: +off.a.x / EMU, y: +off.a.y / EMU, w: +ext.a.cx / EMU, h: +ext.a.cy / EMU, rot: +(x!.a.rot ?? 0) / 60000, flipH: x!.a.flipH === "1", flipV: x!.a.flipV === "1", node: x! };
};

class Reader {
  slideNo = 1;
  pkg: Map<string, Uint8Array>;
  constructor(pkg: Map<string, Uint8Array>) {
    this.pkg = pkg;
  }
  img(part: Part, rid: string): string | undefined {
    const r = part.rels.get(rid);
    if (!r || r.external) return undefined;
    const d = this.pkg.get(r.target);
    if (!d) return undefined;
    const ext = r.target.slice(r.target.lastIndexOf(".") + 1).toLowerCase();
    const mime = ext === "svg" ? "image/svg+xml" : ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "emf" || ext === "wmf" ? "" : `image/${ext}`;
    if (!mime) return undefined;
    return `data:${mime};base64,${b64(d)}`;
  }
  /** the shapes of a tree; `lists` are the layout/master's for placeholders, none for their own decoration */
  shapes(tree: XNode | undefined, part: Part, tpl: Tpl, own: boolean, off = { x: 0, y: 0, sx: 1, sy: 1 }): Shape[] {
    const out: Shape[] = [];
    for (const n of kids(tree)) {
      if (n.n === "nvGrpSpPr" || n.n === "grpSpPr" || n.n === "extLst") continue;
      let s: Shape | null = null;
      try {
        s = this.shape(n, part, tpl, own);
      } catch {
        s = null;
      }
      // the slide's own tree keeps everything, shown or not, so that saving loses nothing
      if (!s && own) s = { id: 0, kind: "other", name: "", geom: "rect", x: 0, y: 0, w: 0, h: 0, rot: 0, fill: null, line: null, lineW: 0, paras: null, anchor: "t", inset: [0, 0, 0, 0], wrap: true, node: n, ghost: true };
      if (!s) continue;
      out.push(s);
    }
    void off;
    return out;
  }
  shape(n: XNode, part: Part, tpl: Tpl, own: boolean): Shape | null {
    const ctx = tpl.ctx;
    const kindOf: Record<string, Shape["kind"]> = { sp: "sp", pic: "pic", cxnSp: "cxn", grpSp: "grp", graphicFrame: "frame" };
    let kind = kindOf[n.n];
    let node = n;
    if (n.n === "AlternateContent") {
      // the fallback is what an older reader shows; edits keep the whole choice element
      const fb = kid(n, "Fallback");
      const inner = kids(fb)[0];
      if (!inner || !kindOf[inner.n]) return null;
      const s = this.shape(inner, part, tpl, own);
      if (s) {
        s.kind = "other";
        s.node = n;
      }
      return s;
    }
    if (!kind) return null;
    const nv = kids(n).find((k) => k.n.startsWith("nv"));
    const cNvPr = kid(nv, "cNvPr");
    if (cNvPr?.a.hidden === "1") return null;
    const ph = phOf(n);
    if (!own && ph) return null; // a layout's or master's placeholders are prompts, not drawings
    const spPr = kid(n, "spPr") ?? kid(n, "grpSpPr");
    // placeholders: where and how it looks comes from the layout, then the master
    let lay: XNode | undefined, mas: XNode | undefined;
    if (ph && own) {
      lay = findPh(path(tpl.layout.node, "cSld", "spTree"), ph, true);
      mas = findPh(path(tpl.master.node, "cSld", "spTree"), ph, false);
    }
    const xf = xfrmOf(n.n === "graphicFrame" ? n : spPr) ?? (n.n === "graphicFrame" ? xfrmOf(n) : undefined) ?? xfrmOf(kid(lay, "spPr")) ?? xfrmOf(kid(mas, "spPr"));
    if (!xf) return null;
    const style = kid(n, "style");
    const s: Shape = {
      id: +(cNvPr?.a.id ?? 0),
      kind,
      name: cNvPr?.a.name ?? "",
      geom: "rect",
      x: xf.x, y: xf.y, w: xf.w, h: xf.h, rot: xf.rot,
      flipH: xf.flipH || undefined, flipV: xf.flipV || undefined,
      fill: null, line: null, lineW: 0,
      paras: null, anchor: "t", inset: [7.2, 3.6, 7.2, 3.6], wrap: true,
      ph: ph?.type,
      node,
    };
    const geomOf = (pr: XNode | undefined) => {
      const g = kid(pr, "prstGeom");
      if (g) return g.a.prst;
      if (kid(pr, "custGeom")) return "cust";
      return undefined;
    };
    s.geom = geomOf(spPr) ?? geomOf(kid(lay, "spPr")) ?? geomOf(kid(mas, "spPr")) ?? "rect";
    if (s.geom === "cust") {
      s.svg = custPath(kid(spPr, "custGeom")!, s.w, s.h);
      s.vb = [s.w, s.h];
    }
    // fill and outline: own, then the placeholder's, then the theme style reference
    const imgOf = (rid: string) => this.img(part, rid);
    let fill = fillOf(spPr, ctx, imgOf);
    if (fill === undefined) fill = fillOf(kid(lay, "spPr"), ctx) ?? fillOf(kid(mas, "spPr"), ctx);
    if (fill === undefined && style) {
      const fr = kid(style, "fillRef");
      if (fr && +fr.a.idx > 0) fill = colorOf(fr, ctx);
    }
    s.fill = fill ?? null;
    const ln = kid(spPr, "ln") ?? kid(kid(lay, "spPr"), "ln") ?? kid(kid(mas, "spPr"), "ln");
    const lnRef = kid(style, "lnRef");
    let line: string | null | undefined = ln ? fillOf(ln, ctx) : undefined;
    if (line === undefined && lnRef && +lnRef.a.idx > 0) line = colorOf(lnRef, ctx);
    s.line = line ? solidOf(line) : null;
    s.lineW = ln?.a.w ? +ln.a.w / EMU : lnRef && +lnRef.a.idx > 0 ? ctx.lnW[+lnRef.a.idx - 1] ?? 0.75 : 0.75;
    const dash = kid(ln, "prstDash")?.a.val;
    if (dash && dash !== "solid") s.dash = dash;
    if (kid(ln, "headEnd") && kid(ln, "headEnd")!.a.type !== "none") s.headEnd = true;
    if (kid(ln, "tailEnd") && kid(ln, "tailEnd")!.a.type !== "none") s.tailEnd = true;

    if (kind === "pic") {
      const blip = path(n, "blipFill", "blip");
      const rid = blip?.a.embed;
      s.img = rid ? this.img(part, rid) : undefined;
      const src = path(n, "blipFill", "srcRect");
      if (src) {
        const c = ["l", "t", "r", "b"].map((k) => +(src.a[k] ?? 0) / 1e5) as [number, number, number, number];
        if (c.some((v) => v)) s.crop = c;
      }
      if (!s.img) s.html = `<div class="sl-missing">${rid && part.rels.get(rid)?.target.match(/\.(emf|wmf)$/i) ? "EMF" : ""}</div>`;
      s.line = ln ? s.line : null;
    }
    if (kind === "grp") {
      const x = path(spPr, "xfrm");
      const ch = { x: +(kid(x, "chOff")?.a.x ?? 0) / EMU, y: +(kid(x, "chOff")?.a.y ?? 0) / EMU, w: +(kid(x, "chExt")?.a.cx ?? 0) / EMU, h: +(kid(x, "chExt")?.a.cy ?? 0) / EMU };
      const sx = ch.w ? s.w / ch.w : 1, sy = ch.h ? s.h / ch.h : 1;
      s.kids = this.shapes(n, part, tpl, own).map((k) => {
        // children live in the group's own coordinates; kept as fractions of the group's box
        k.x = (k.x - ch.x) * sx;
        k.y = (k.y - ch.y) * sy;
        k.w *= sx;
        k.h *= sy;
        if (k.svg && k.geom === "cust") {
          k.svg = custPath(kid(kid(k.node, "spPr"), "custGeom")!, k.w, k.h);
          k.vb = [k.w, k.h];
        }
        return k;
      });
      s.fill = null;
      s.line = null;
    }
    if (kind === "frame") s.html = this.frame(n, part, tpl);
    if (kind === "cxn") s.geom = "line";

    // text
    const tx = kid(n, "txBody");
    if (tx || (kind === "sp" && ph)) {
      const bp = [kid(kid(mas, "txBody"), "bodyPr"), kid(kid(lay, "txBody"), "bodyPr"), kid(tx, "bodyPr")];
      for (const b of bp) {
        if (!b) continue;
        if (b.a.anchor) s.anchor = b.a.anchor as Shape["anchor"];
        const ins = ["lIns", "tIns", "rIns", "bIns"];
        ins.forEach((k, i) => b.a[k] !== undefined && (s.inset[i] = +b.a[k] / EMU));
        if (b.a.wrap) s.wrap = b.a.wrap !== "none";
        if (kid(b, "spAutoFit")) s.grow = true;
        else if (kid(b, "noAutofit") || kid(b, "normAutofit")) s.grow = false;
      }
      const fontRef = kid(style, "fontRef");
      const base: RunPr = { size: 18, font: ctx.fonts.minor, color: (fontRef && colorOf(fontRef, ctx)) || ctx.scheme[ctx.map.tx1 ?? "dk1"] || "#000000" };
      if (fontRef?.a.idx === "major") base.font = ctx.fonts.major;
      const ts = tpl.txStyles;
      const chain: (XNode | undefined)[] = ph ? [isTitle(ph.type) ? ts.title : ["body", "subTitle", "obj"].includes(ph.type) || !ph.type ? ts.body : ts.other] : [tpl.defStyle];
      if (ph) chain.push(kid(kid(mas, "txBody"), "lstStyle"), kid(kid(lay, "txBody"), "lstStyle"));
      const over: Partial<RunPr> = {};
      if (!ph && fontRef) {
        const c = colorOf(fontRef, ctx);
        if (c) over.color = c;
        over.font = fontRef.a.idx === "major" ? ctx.fonts.major : ctx.fonts.minor;
      }
      s.paras = readText(tx ?? el("p:txBody", {}, [el("a:bodyPr"), el("a:p")]), chain, ctx, base, this.slideNo, over);
      if (ph && (!s.paras || s.paras.every((p) => !p.runs.some((r) => r.t)))) {
        // an empty placeholder: shows the layout's prompt while editing
        const lp = textOf(kid(lay, "txBody")).trim() || textOf(kid(mas, "txBody")).trim();
        s.prompt = lp || " ";
      }
      if (!tx && s.paras?.length) s.paras = [s.paras[0]];
    }
    return s;
  }
  /** a table as HTML; a chart or diagram as a labelled box */
  frame(n: XNode, part: Part, tpl: Tpl): string {
    const gd = path(n, "graphic", "graphicData");
    const tbl = kid(gd, "tbl");
    if (!tbl) {
      const uri = gd?.a.uri ?? "";
      const what = uri.includes("chart") ? "chart" : uri.includes("diagram") ? "diagram" : "object";
      return `<div class="sl-obj" data-what="${what}"></div>`;
    }
    void part;
    return tblHtml(tbl, tpl);
  }
}

export function b64(d: Uint8Array): string {
  let s = "";
  for (let i = 0; i < d.length; i += 0x8000) s += String.fromCharCode(...d.subarray(i, i + 0x8000));
  return btoa(s);
}

/** a table as HTML: each cell carries its row and column for editing in place */
function tblHtml(tbl: XNode, tpl: Tpl): string {
  const ctx = tpl.ctx;
  const cols = kids(kid(tbl, "tblGrid"), "gridCol").map((c) => +c.a.w / EMU);
  const tp = kid(tbl, "tblPr");
  const styled = !!kid(tp, "tableStyleId") || !!textOf(kid(tp, "tableStyleId"));
  const acc = ctx.scheme.accent1 ?? "#4472c4";
  const [ar, ag, ab] = rgbOf(acc);
  let html = `<table class="sl-tbl"><colgroup>${cols.map((w) => `<col style="width:${w}pt">`).join("")}</colgroup>`;
  kids(tbl, "tr").forEach((tr, ri) => {
    html += `<tr style="height:${+tr.a.h / EMU}pt">`;
    kids(tr, "tc").forEach((tc, ci) => {
      if (tc.a.hMerge === "1" || tc.a.vMerge === "1") return;
      const pr = kid(tc, "tcPr");
      let bg = fillOf(pr, ctx);
      const header = styled && tp?.a.firstRow === "1" && ri === 0;
      const base: RunPr = { size: 18, font: ctx.fonts.minor, color: header ? "#ffffff" : ctx.scheme.dk1 ?? "#000000", b: header || undefined };
      if (bg === undefined && styled) bg = header ? acc : tp?.a.bandRow === "1" && ri % 2 === 1 ? `rgba(${ar},${ag},${ab},0.2)` : `rgba(${ar},${ag},${ab},0.08)`;
      const paras = readText(kid(tc, "txBody"), [tpl.defStyle], ctx, base) ?? [];
      const border = styled ? "1px solid #fff" : "1px solid #000";
      const bd = (side: string, k: string) => {
        const l = kid(pr, k);
        if (!l) return `border-${side}:${border}`;
        const c = fillOf(l, ctx);
        return c ? `border-${side}:${Math.max(1, +(l.a.w ?? 12700) / EMU)}pt solid ${solidOf(c)}` : `border-${side}:none`;
      };
      const ins = [pr?.a.marL ?? 91440, pr?.a.marT ?? 45720, pr?.a.marR ?? 91440, pr?.a.marB ?? 45720].map((v) => +v / EMU);
      const va = pr?.a.anchor === "ctr" ? "middle" : pr?.a.anchor === "b" ? "bottom" : "top";
      html += `<td data-r="${ri}" data-c="${ci}"${tc.a.gridSpan ? ` colspan="${tc.a.gridSpan}"` : ""}${tc.a.rowSpan ? ` rowspan="${tc.a.rowSpan}"` : ""} style="${bg ? `background:${bg};` : ""}padding:${ins[1]}pt ${ins[2]}pt ${ins[3]}pt ${ins[0]}pt;vertical-align:${va};${["left:lnL", "right:lnR", "top:lnT", "bottom:lnB"].map((x) => bd(...(x.split(":") as [string, string]))).join(";")}">${parasHtml(paras)}</td>`;
    });
    html += "</tr>";
  });
  return html + "</table>";
}

// ------------------------------------------------------------------ tables edited here
const tplCache = new WeakMap<Map<string, Uint8Array>, Map<string, Tpl>>();
const tblIn = (n: XNode | undefined) => (n?.n === "graphicFrame" ? kid(path(n, "graphic", "graphicData"), "tbl") : undefined);
/** the table's XML to edit: the shape's own copy, made on the first edit */
function editTbl(s: Shape): XNode | undefined {
  if (!s.tbl) {
    const t = tblIn(s.node);
    if (t) s.tbl = clone(t);
  }
  return s.tbl;
}
export const isTable = (s: Shape) => s.kind === "frame" && !!(s.tbl ?? tblIn(s.node));
/** merged cells: the table's rows and columns are then left as they are */
export const tableMerged = (s: Shape) => !!(s.tbl ?? tblIn(s.node)) && findAllEl((s.tbl ?? tblIn(s.node))!, "tc").some((c) => c.a.gridSpan || c.a.rowSpan || c.a.hMerge || c.a.vMerge);
/** the HTML again, after an edit */
export function refreshTable(deck: Deck, sl: Slide, s: Shape) {
  const t = s.tbl ?? tblIn(s.node);
  if (!t) return;
  let c = tplCache.get(deck.pkg);
  if (!c) tplCache.set(deck.pkg, (c = new Map()));
  s.html = tblHtml(t, templateOf(deck.pkg, sl.layout, deck.defStyle, c));
}
export function cellText(s: Shape, r: number, c: number): string {
  const tc = kids(kids(s.tbl ?? tblIn(s.node), "tr")[r], "tc")[c];
  return kids(kid(tc, "txBody"), "p").map(paraText).join("\n");
}
/** a cell's text; false when it was already that */
export function setCellText(s: Shape, r: number, c: number, text: string): boolean {
  if (cellText(s, r, c) === text) return false;
  const tc = kids(kids(editTbl(s), "tr")[r], "tc")[c];
  if (!tc) return false;
  let tx = kid(tc, "txBody");
  if (!tx) {
    tx = el("a:txBody", {}, [el("a:bodyPr"), el("a:lstStyle"), el("a:p")]);
    tc.c.unshift(tx);
  }
  setPlainText(tx, text);
  s.mod = { ...s.mod, tbl: true };
  return true;
}
export type TableOp = "rowAbove" | "rowBelow" | "colLeft" | "colRight" | "delRow" | "delCol";
/** rows and columns added or taken out; the new or nearest cell, or null when nothing changed */
export function tableOp(s: Shape, op: TableOp, r: number, c: number): { r: number; c: number } | null {
  if (tableMerged(s)) return null;
  const t = editTbl(s);
  if (!t) return null;
  const trs = kids(t, "tr");
  const grid = kid(t, "tblGrid");
  const gcs = kids(grid, "gridCol");
  if (!grid || !trs.length || !gcs.length) return null;
  r = Math.max(0, Math.min(r, trs.length - 1));
  c = Math.max(0, Math.min(c, gcs.length - 1));
  // ids that PowerPoint keeps per row and column must stay unique: copies go without them
  const bare = (n: XNode) => {
    const x = clone(n);
    x.c = x.c.filter((k) => typeof k === "string" || k.n !== "extLst");
    return x;
  };
  const blank = (tc: XNode) => {
    const x = bare(tc);
    const tx = kid(x, "txBody");
    if (tx) setPlainText(tx, "");
    return x;
  };
  if (op === "rowAbove" || op === "rowBelow") {
    const src = trs[r];
    const nr = bare(src);
    nr.c = nr.c.map((x) => (typeof x === "string" || x.n !== "tc" ? x : blank(x)));
    const after = op === "rowBelow" ? 1 : 0;
    t.c.splice(t.c.indexOf(src) + after, 0, nr);
    s.h += +(src.a.h ?? 0) / EMU;
    r += after;
  } else if (op === "colLeft" || op === "colRight") {
    const after = op === "colRight" ? 1 : 0;
    const g = gcs[c];
    grid.c.splice(grid.c.indexOf(g) + after, 0, bare(g));
    for (const tr of trs) {
      const tcs = kids(tr, "tc");
      const src = tcs[Math.min(c, tcs.length - 1)];
      if (src) tr.c.splice(tr.c.indexOf(src) + after, 0, blank(src));
    }
    s.w += +(g.a.w ?? 0) / EMU;
    c += after;
  } else if (op === "delRow") {
    if (trs.length < 2) return null;
    s.h -= +(trs[r].a.h ?? 0) / EMU;
    t.c = t.c.filter((x) => x !== trs[r]);
    r = Math.min(r, trs.length - 2);
  } else {
    if (gcs.length < 2) return null;
    s.w -= +(gcs[c].a.w ?? 0) / EMU;
    grid.c = grid.c.filter((x) => x !== gcs[c]);
    for (const tr of trs) {
      const tc = kids(tr, "tc")[c];
      if (tc) tr.c = tr.c.filter((x) => x !== tc);
    }
    c = Math.min(c, gcs.length - 2);
  }
  s.mod = { ...s.mod, tbl: true, xfrm: true };
  return { r, c };
}
/** a table sized with the mouse: its columns and rows take the new size */
export function scaleTable(s: Shape, fx: number, fy: number) {
  const t = editTbl(s);
  if (!t) return;
  if (Math.abs(fx - 1) > 1e-3) for (const g of kids(kid(t, "tblGrid"), "gridCol")) setAttr(g, "w", Math.round(+(g.a.w ?? 0) * fx));
  if (Math.abs(fy - 1) > 1e-3) for (const r of kids(t, "tr")) setAttr(r, "h", Math.round(+(r.a.h ?? 0) * fy));
  s.mod = { ...s.mod, tbl: true };
}
const TABLE_STYLE = "{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}";
/** a new table: a header row and banded rows in the theme's accent, as a table made in PowerPoint starts */
export function newTable(deck: Deck, sl: Slide, id: number, rows: number, cols: number): Shape {
  const w = Math.min(deck.w * 0.8, cols * 120), cw = Math.round((w / cols) * EMU), rh = 370840;
  const tc = `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="uk-UA" dirty="0"/></a:p></a:txBody><a:tcPr/></a:tc>`;
  const x = (deck.w - (cw * cols) / EMU) / 2, y = Math.max(0, (deck.h - (rh * rows) / EMU) / 2);
  const xml = `<p:graphicFrame ${NS}><p:nvGraphicFramePr><p:cNvPr id="${id}" name="Table ${id}"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="${emu(x)}" y="${emu(y)}"/><a:ext cx="${cw * cols}" cy="${rh * rows}"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1" bandRow="1"><a:tableStyleId>${TABLE_STYLE}</a:tableStyleId></a:tblPr><a:tblGrid>${`<a:gridCol w="${cw}"/>`.repeat(cols)}</a:tblGrid>${`<a:tr h="${rh}">${tc.repeat(cols)}</a:tr>`.repeat(rows)}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
  const n = parseXml(xml);
  n.k = (n.k ?? []).filter((k) => !k.startsWith("xmlns"));
  const s: Shape = { id, kind: "frame", name: `Table ${id}`, geom: "rect", x, y, w: (cw * cols) / EMU, h: (rh * rows) / EMU, rot: 0, fill: null, line: null, lineW: 0, paras: null, anchor: "t", inset: [0, 0, 0, 0], wrap: true, node: n, mod: { tbl: true } };
  editTbl(s);
  refreshTable(deck, sl, s);
  return s;
}

/** the theme, colour map and text styles a slide's layout brings */
function templateOf(pkg: Map<string, Uint8Array>, layoutPath: string, defStyle: XNode | undefined, cache: Map<string, Tpl>): Tpl {
  const hit = cache.get(layoutPath);
  if (hit) return hit;
  const layout: Part = { path: layoutPath, node: xmlOf(pkg, layoutPath) ?? el("p:sldLayout"), rels: relsOf(pkg, layoutPath) };
  const mp = relOfType(layout.rels, "slideMaster")?.target ?? "";
  const master: Part = { path: mp, node: xmlOf(pkg, mp) ?? el("p:sldMaster"), rels: relsOf(pkg, mp) };
  const theme = xmlOf(pkg, relOfType(master.rels, "theme")?.target ?? "");
  const te = kid(theme, "themeElements");
  const scheme: Record<string, string> = {};
  for (const c of kids(kid(te, "clrScheme"))) {
    const v = kids(c)[0];
    if (!v) continue;
    scheme[c.n] = "#" + (v.n === "sysClr" ? v.a.lastClr || "000000" : v.a.val || "000000");
  }
  const fs = kid(te, "fontScheme");
  const fonts = { major: path(fs, "majorFont", "latin")?.a.typeface || "Calibri Light", minor: path(fs, "minorFont", "latin")?.a.typeface || "Calibri" };
  const map: Record<string, string> = { ...(kid(master.node, "clrMap")?.a ?? { bg1: "lt1", tx1: "dk1", bg2: "lt2", tx2: "dk2" }) };
  const ovr = path(layout.node, "clrMapOvr", "overrideClrMapping");
  if (ovr) Object.assign(map, ovr.a);
  const lnW = kids(path(te, "fmtScheme", "lnStyleLst"), "ln").map((l) => +(l.a.w ?? 9525) / EMU);
  const ts = kid(master.node, "txStyles");
  const t: Tpl = { master, layout, ctx: { scheme, map, fonts, lnW }, txStyles: { title: kid(ts, "titleStyle"), body: kid(ts, "bodyStyle"), other: kid(ts, "otherStyle") }, defStyle };
  cache.set(layoutPath, t);
  return t;
}
function bgOf(node: XNode | undefined, ctx: Ctx, img: (rid: string) => string | undefined): string | undefined {
  const bg = path(node, "cSld", "bg");
  if (!bg) return undefined;
  const pr = kid(bg, "bgPr");
  if (pr) return fillOf(pr, ctx, img) ?? "#ffffff";
  const ref = kid(bg, "bgRef");
  if (ref) return colorOf(ref, ctx) ?? undefined;
  return undefined;
}

export async function readPptx(data: Uint8Array | ArrayBuffer): Promise<Deck> {
  return readPkg(await unzip(data));
}
export function readPkg(pkg: Map<string, Uint8Array>): Deck {
  const presPath = [...relsOfRoot(pkg).values()].find((r) => r.type === "officeDocument")?.target ?? "ppt/presentation.xml";
  const pres = xmlOf(pkg, presPath);
  if (!pres) throw new Error("not a presentation");
  const sz = kid(pres, "sldSz");
  const deck: Deck = { w: +(sz?.a.cx ?? 12192000) / EMU, h: +(sz?.a.cy ?? 6858000) / EMU, slides: [], pkg, layouts: [], fonts: { major: "Calibri Light", minor: "Calibri" }, scheme: {} };
  const prels = relsOf(pkg, presPath);
  const defStyle = kid(pres, "defaultTextStyle");
  const cache = new Map<string, Tpl>();
  const reader = new Reader(pkg);
  // the layouts, for new slides
  for (const mid of kids(kid(pres, "sldMasterIdLst"), "sldMasterId")) {
    const mp = prels.get(mid.a["r:id"] ?? mid.a.id)?.target;
    if (!mp) continue;
    const mr = relsOf(pkg, mp);
    for (const lid of kids(kid(xmlOf(pkg, mp), "sldLayoutIdLst"), "sldLayoutId")) {
      const lp = mr.get(lid.a["r:id"] ?? lid.a.id)?.target;
      if (!lp) continue;
      const ln = xmlOf(pkg, lp);
      deck.layouts.push({ path: lp, name: kid(ln, "cSld")?.a.name ?? "", type: ln?.a.type ?? "cust" });
    }
  }
  let no = 0;
  for (const sid of kids(kid(pres, "sldIdLst"), "sldId")) {
    const sp = prels.get(sid.a["r:id"] ?? sid.a.id)?.target;
    if (!sp || !pkg.has(sp)) continue;
    reader.slideNo = ++no;
    deck.slides.push(readSlide(pkg, sp, xmlOf(pkg, sp)!, reader, defStyle, cache));
  }
  const any = deck.layouts[0] ? templateOf(pkg, deck.layouts[0].path, defStyle, cache) : undefined;
  if (any) {
    deck.fonts = any.ctx.fonts;
    deck.scheme = Object.fromEntries(Object.keys(any.ctx.scheme).map((k) => [k, any.ctx.scheme[k]]));
    for (const [k, v] of Object.entries(any.ctx.map)) if (any.ctx.scheme[v]) deck.scheme[k] = any.ctx.scheme[v];
  }
  deck.defStyle = defStyle;
  return deck;
}
function relsOfRoot(pkg: Map<string, Uint8Array>) {
  const m = new Map<string, Rel>();
  const x = pkg.get("_rels/.rels");
  if (!x) return m;
  for (const r of kids(parseXml(utf8(x)), "Relationship")) m.set(r.a.Id, { id: r.a.Id, type: r.a.Type.slice(r.a.Type.lastIndexOf("/") + 1), target: r.a.Target.replace(/^\//, ""), external: false });
  return m;
}
function readSlide(pkg: Map<string, Uint8Array>, sp: string, node: XNode, reader: Reader, defStyle: XNode | undefined, cache: Map<string, Tpl>): Slide {
  const rels = relsOf(pkg, sp);
  const lp = relOfType(rels, "slideLayout")?.target ?? "";
  const tpl = templateOf(pkg, lp, defStyle, cache);
  const part: Part = { path: sp, node, rels };
  const img = (p: Part) => (rid: string) => reader.img(p, rid);
  const bg = bgOf(node, tpl.ctx, img(part)) ?? bgOf(tpl.layout.node, tpl.ctx, img(tpl.layout)) ?? bgOf(tpl.master.node, tpl.ctx, img(tpl.master)) ?? "#ffffff";
  const under: Shape[] = [];
  if (node.a.showMasterSp !== "0") {
    if (tpl.layout.node.a.showMasterSp !== "0") under.push(...reader.shapes(path(tpl.master.node, "cSld", "spTree"), tpl.master, tpl, false));
    under.push(...reader.shapes(path(tpl.layout.node, "cSld", "spTree"), tpl.layout, tpl, false));
  }
  const shapes = reader.shapes(path(node, "cSld", "spTree"), part, tpl, true);
  return { shapes, bg, under, layout: lp, path: sp, node, rels: pkg.get(relsPath(sp)) ? parseXml(utf8(pkg.get(relsPath(sp))!)) : undefined, hidden: node.a.show === "0" || undefined, notes: notesOf(pkg, rels), transition: transitionOf(node) };
}
/** a paragraph's text, a line break as a new line */
function paraText(p: XNode): string {
  let t = "";
  for (const k of kids(p)) {
    if (k.n === "r" || k.n === "fld") t += textOf(kid(k, "t"));
    else if (k.n === "br") t += "\n";
  }
  return t;
}
const bodyPh = (n: XNode | undefined) => kids(path(n, "cSld", "spTree"), "sp").find((x) => phOf(x)?.type === "body");
function notesOf(pkg: Map<string, Uint8Array>, rels: Map<string, Rel>): string | undefined {
  const np = relOfType(rels, "notesSlide")?.target;
  const body = bodyPh(np ? xmlOf(pkg, np) : undefined);
  const t = kids(kid(body, "txBody"), "p").map(paraText).join("\n");
  return t.trim() ? t.replace(/\s+$/, "") : undefined;
}
const TRANS_OF: Record<string, Transition> = { fade: "fade", dissolve: "fade", flash: "fade", push: "push", pull: "push", wipe: "wipe", randomBar: "wipe", blinds: "wipe", checker: "wipe", strips: "wipe", cover: "cover", split: "split", circle: "split", diamond: "split", plus: "split", wedge: "split", wheel: "split", zoom: "zoom", newsflash: "zoom" };
/** the slide's transition: its own, or in an alternate-content block the plain one meant for older readers */
function transitionOf(sld: XNode): Transition | undefined {
  const ac = kids(sld, "AlternateContent").find((a) => findAllEl(a, "transition").length);
  const all = [kid(sld, "transition"), ...(ac ? [...kids(ac, "Choice"), ...kids(ac, "Fallback")].map((x) => kid(x, "transition")) : [])].filter(Boolean) as XNode[];
  for (const t of all) for (const k of kids(t)) if (TRANS_OF[k.n]) return TRANS_OF[k.n];
  return all.some((t) => kids(t).some((k) => k.n !== "sndAc" && k.n !== "extLst")) ? "fade" : undefined;
}
function setTransition(root: XNode, t: Transition | undefined) {
  root.c = root.c.filter((x) => typeof x === "string" || (x.n !== "transition" && !(x.n === "AlternateContent" && findAllEl(x, "transition").length)));
  if (!t) return;
  const inner = t === "split" ? el("p:split", { orient: "vert", dir: "out" }) : el(`p:${t}`);
  const at = root.c.findIndex((x) => typeof x !== "string" && (x.n === "timing" || x.n === "extLst"));
  root.c.splice(at < 0 ? root.c.length : at, 0, el("p:transition", { spd: "med" }, [inner]));
}
/** a text body's paragraphs replaced by plain lines, keeping how the first one looked */
function setPlainText(tx: XNode, text: string) {
  const p0 = kids(tx, "p")[0];
  const pPr = kid(p0, "pPr");
  const rPr = kid(kids(p0, "r")[0], "rPr") ?? kid(p0, "endParaRPr");
  tx.c = tx.c.filter((x) => typeof x === "string" || x.n !== "p");
  for (const line of text.split("\n")) {
    const look = (q: string) => {
      const n = rPr ? clone(rPr) : el(q, { lang: "uk-UA", dirty: "0" });
      n.n = q.slice(2);
      n.q = q;
      return n;
    };
    const p = el("a:p", {}, pPr ? [clone(pPr)] : []);
    if (line) p.c.push(el("a:r", {}, [look("a:rPr"), el("a:t", {}, [line])]));
    p.c.push(look("a:endParaRPr"));
    tx.c.push(p);
  }
}
function relTo(from: string, to: string): string {
  const a = dirOf(from).split("/").filter(Boolean), b = to.split("/");
  let i = 0;
  while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++;
  return "../".repeat(a.length - i) + b.slice(i).join("/");
}

/** a new slide on a layout: its placeholders, read as a slide made in PowerPoint would be */
export function newSlide(deck: Deck, layoutPath: string): Slide {
  const lay = xmlOf(deck.pkg, layoutPath);
  let id = 2;
  const phs = kids(path(lay, "cSld", "spTree"), "sp").filter((s) => {
    const p = phOf(s);
    return p && !["dt", "ftr", "sldNum"].includes(p.type);
  });
  const sps = phs.map((s) => {
    const p = phOf(s)!;
    const nm = kid(kid(s, "nvSpPr"), "cNvPr")?.a.name ?? "Placeholder";
    return `<p:sp><p:nvSpPr><p:cNvPr id="${id++}" name="${esc(nm)}"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph${p.type !== "body" || p.idx === undefined ? ` type="${p.type}"` : ""}${p.idx !== undefined ? ` idx="${p.idx}"` : ""}/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="uk-UA"/></a:p></p:txBody></p:sp>`;
  });
  const xml = `<p:sld ${NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>${sps.join("")}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${R}/slideLayout" Target="../slideLayouts/${layoutPath.slice(layoutPath.lastIndexOf("/") + 1)}"/></Relationships>`;
  const tmp = new Map(deck.pkg);
  const p = "ppt/slides/__new.xml";
  tmp.set(p, te.encode(xml));
  tmp.set(relsPath(p), te.encode(rels));
  const s = readSlide(tmp, p, parseXml(xml), new Reader(tmp), deck.defStyle, new Map());
  s.path = undefined;
  s.changed = true;
  return s;
}

// ------------------------------------------------------------------ paragraphs as HTML (the editor's text)
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const r2 = (v: number) => Math.round(v * 100) / 100;
export function parasHtml(paras: Para[]): string {
  return paras
    .map((p) => {
      const st = [`text-align:${{ l: "left", ctr: "center", r: "right", just: "justify" }[p.align]}`];
      if (p.marL) st.push(`padding-left:${r2(p.marL)}pt`);
      if (p.indent) st.push(`text-indent:${r2(p.indent)}pt`);
      if (p.before) st.push(`margin-top:${r2(p.before)}pt`);
      if (p.after) st.push(`margin-bottom:${r2(p.after)}pt`);
      st.push(p.line > 0 ? `line-height:${r2(p.line * 1.2)}` : `line-height:${r2(-p.line)}pt`);
      st.push(`font-size:${p.size}pt`, `font-family:'${p.font.replace(/'/g, "")}'`, `color:${p.color}`);
      if (p.b) st.push("font-weight:bold");
      if (p.i) st.push("font-style:italic");
      if (p.bu) st.push(`--hang:${r2(Math.max(0, -p.indent))}pt`);
      if (p.buColor) st.push(`--bu:${p.buColor}`);
      const runs = p.runs
        .map((r) => {
          if (r.br) return "<br>";
          const rs = [`font-size:${r.size}pt`, `font-family:'${r.font.replace(/'/g, "")}'`, `color:${r.color}`];
          if (r.b) rs.push("font-weight:bold");
          if (r.i) rs.push("font-style:italic");
          const dec = [r.u && "underline", r.s && "line-through"].filter(Boolean);
          if (dec.length) rs.push(`text-decoration:${dec.join(" ")}`);
          return `<span style="${rs.join(";")}">${esc(r.t)}</span>`;
        })
        .join("");
      const attrs = [p.bu ? ` data-bu="${esc(p.bu)}"` : "", p.num ? ` data-num="${p.num}"` : "", ` data-lvl="${p.lvl}"`].join("");
      return `<p${attrs} style="${st.join(";")}">${runs || "<br>"}</p>`;
    })
    .join("");
}

// ------------------------------------------------------------------ writing
const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships";
const NS = `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${R}" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"`;
const CT = "application/vnd.openxmlformats-officedocument.presentationml";
const emu = (v: number) => String(Math.round(v * EMU));
const DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NOTES_BODY = `<p:sp ${NS}><p:nvSpPr><p:cNvPr id="ID" name="Notes Placeholder"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="uk-UA" dirty="0"/></a:p></p:txBody></p:sp>`;
const NOTES_SLIDE = `<p:notes ${NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr><p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp>${NOTES_BODY.replace(` ${NS}`, "").replace("ID", "3")}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:notes>`;
const NOTES_MASTER = `<p:notesMaster ${NS}><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr><p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldImg" idx="2"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="685800" y="1143000"/><a:ext cx="5486400" cy="3086100"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln w="12700"><a:solidFill><a:prstClr val="black"/></a:solidFill></a:ln></p:spPr></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" sz="quarter" idx="3"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="685800" y="4400550"/><a:ext cx="5486400" cy="3600450"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr vert="horz" lIns="91440" tIns="45720" rIns="91440" bIns="45720" rtlCol="0"/><a:lstStyle/><a:p><a:endParaRPr lang="uk-UA"/></a:p></p:txBody></p:sp></p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:notesStyle><a:lvl1pPr marL="0" algn="l" defTabSz="914400" rtl="0" eaLnBrk="1" latinLnBrk="0" hangingPunct="1"><a:defRPr sz="1200" kern="1200"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/><a:cs typeface="+mn-cs"/></a:defRPr></a:lvl1pPr></p:notesStyle></p:notesMaster>`;
const clone = (n: XNode): XNode => structuredClone(n);

function colorEl(c: string): XNode {
  const m = /^rgba\((\d+),(\d+),(\d+),([\d.]+)\)/.exec(c.replace(/\s/g, ""));
  if (m) return el("a:srgbClr", { val: hex(+m[1], +m[2], +m[3]).slice(1).toUpperCase() }, [el("a:alpha", { val: Math.round(+m[4] * 1e5) })]);
  const rgb = /^rgb\((\d+),(\d+),(\d+)\)/.exec(c.replace(/\s/g, ""));
  return el("a:srgbClr", { val: (rgb ? hex(+rgb[1], +rgb[2], +rgb[3]) : hex(...rgbOf(c))).slice(1).toUpperCase() });
}
const solidFill = (c: string) => el("a:solidFill", {}, [colorEl(c)]);
const FILLS = ["noFill", "solidFill", "gradFill", "blipFill", "pattFill", "grpFill"];

function txBodyOf(s: Shape, old: XNode | undefined, q: string): XNode {
  const body = old ? clone(old) : el(q, {}, [el("a:bodyPr", { wrap: "square", rtlCol: "0" }, [el("a:spAutoFit")]), el("a:lstStyle")]);
  // sizes were worked out with any shrink-to-fit already applied
  const bp = kid(body, "bodyPr");
  const fit = kid(bp, "normAutofit");
  if (fit) {
    setAttr(fit, "fontScale", undefined);
    setAttr(fit, "lnSpcReduction", undefined);
  }
  body.c = body.c.filter((x) => typeof x === "string" || x.n !== "p");
  for (const p of s.paras ?? []) {
    const pPr = el("a:pPr", { marL: p.marL ? emu(p.marL) : undefined, lvl: p.lvl || undefined, indent: p.indent ? emu(p.indent) : undefined, algn: p.align !== "l" ? p.align : undefined });
    if (p.line !== 1) pPr.c.push(el("a:lnSpc", {}, [p.line > 0 ? el("a:spcPct", { val: Math.round(p.line * 1e5) }) : el("a:spcPts", { val: Math.round(-p.line * 100) })]));
    if (p.before) pPr.c.push(el("a:spcBef", {}, [el("a:spcPts", { val: Math.round(p.before * 100) })]));
    if (p.after) pPr.c.push(el("a:spcAft", {}, [el("a:spcPts", { val: Math.round(p.after * 100) })]));
    if (p.num) pPr.c.push(el("a:buFont", { typeface: "+mj-lt" }), el("a:buAutoNum", { type: p.num }));
    else if (p.bu) pPr.c.push(el("a:buFont", { typeface: "Arial" }), el("a:buChar", { char: p.bu }));
    else pPr.c.push(el("a:buNone"));
    const rPr = (r: Run | Para, q2 = "a:rPr") => {
      const x = "t" in r ? r : null;
      const e = el(q2, { lang: "uk-UA", sz: Math.round((x ? x.size : (r as Para).size) * 100), b: x?.b ? "1" : x ? "0" : undefined, i: x?.i ? "1" : x ? "0" : undefined, u: x?.u ? "sng" : undefined, strike: x?.s ? "sngStrike" : undefined, dirty: "0" });
      if (x) e.c.push(solidFill(x.color), el("a:latin", { typeface: x.font }), el("a:cs", { typeface: x.font }));
      return e;
    };
    const runs: XNode[] = [];
    for (const r of p.runs) {
      if (r.br) runs.push(el("a:br", {}, [rPr(r)]));
      else if (r.t) runs.push(el("a:r", {}, [rPr(r), el("a:t", {}, [r.t])]));
    }
    const last = [...p.runs].reverse().find((r) => !r.br);
    const end = rPr(p, "a:endParaRPr");
    const ep = last ?? p;
    end.c.push(solidFill(ep.color), el("a:latin", { typeface: ep.font }), el("a:cs", { typeface: ep.font }));
    if (last) setAttr(end, "sz", Math.round(last.size * 100));
    body.c.push(el("a:p", {}, [pPr, ...runs, end]));
  }
  if (!s.paras?.length) body.c.push(el("a:p", {}, [el("a:endParaRPr", { lang: "uk-UA" })]));
  return body;
}

/** the shape's XML with what was edited put in */
function shapeXml(s: Shape, nextRel: (bytes: Uint8Array, ext: string) => string): XNode {
  if (!s.node) s.node = newShapeNode(s, nextRel);
  if (!s.mod) return s.node;
  const n = clone(s.node);
  const inner = n.n === "AlternateContent" ? undefined : n;
  if (!inner) return n; // an alternate-content shape is kept as it was
  const gd = inner.n === "graphicFrame" ? path(inner, "graphic", "graphicData") : undefined;
  if (s.mod.tbl && s.tbl && gd) {
    const old = kid(gd, "tbl");
    if (old) gd.c[gd.c.indexOf(old)] = clone(s.tbl);
  }
  if (s.mod.xfrm) {
    let xf: XNode | undefined;
    if (inner.n === "graphicFrame") {
      xf = kid(inner, "xfrm");
      if (!xf) {
        xf = el("p:xfrm");
        const at = inner.c.findIndex((x) => typeof x !== "string" && x.n === "graphic");
        inner.c.splice(at < 0 ? inner.c.length : at, 0, xf);
      }
    } else {
      const pr = kid(inner, inner.n === "grpSp" ? "grpSpPr" : "spPr") ?? el(inner.n === "grpSp" ? "p:grpSpPr" : "p:spPr");
      if (!inner.c.includes(pr)) {
        const at = inner.c.findIndex((x) => typeof x !== "string" && x.n.startsWith("nv"));
        inner.c.splice(at + 1, 0, pr);
      }
      xf = kid(pr, "xfrm");
      if (!xf) {
        xf = el("a:xfrm");
        pr.c.unshift(xf);
      }
    }
    setAttr(xf, "rot", s.rot ? Math.round(s.rot * 60000) : undefined);
    setAttr(xf, "flipH", s.flipH ? "1" : undefined);
    setAttr(xf, "flipV", s.flipV ? "1" : undefined);
    const keep = xf.c.filter((x) => typeof x !== "string" && (x.n === "chOff" || x.n === "chExt"));
    xf.c = [el("a:off", { x: emu(s.x), y: emu(s.y) }), el("a:ext", { cx: emu(s.w), cy: emu(s.h) }), ...keep];
    if (inner.n === "grpSp" && !keep.length) {
      // a group read without child offsets: its children were placed in its own box
      xf.c.push(el("a:chOff", { x: emu(s.x), y: emu(s.y) }), el("a:chExt", { cx: emu(s.w), cy: emu(s.h) }));
    }
  }
  const spPr = kid(inner, "spPr");
  if (spPr && (s.mod.fill || s.mod.line)) {
    const geomAt = () => spPr.c.findIndex((x) => typeof x !== "string" && (x.n === "prstGeom" || x.n === "custGeom"));
    if (s.mod.fill && inner.n !== "pic") {
      spPr.c = spPr.c.filter((x) => typeof x === "string" || !FILLS.includes(x.n));
      let at = geomAt();
      if (at < 0) {
        spPr.c.splice(kid(spPr, "xfrm") ? 1 : 0, 0, el("a:prstGeom", { prst: "rect" }, [el("a:avLst")]));
        at = geomAt();
      }
      spPr.c.splice(at + 1, 0, s.fill ? solidFill(solidOf(s.fill) ?? "#ffffff") : el("a:noFill"));
    }
    if (s.mod.line) {
      let ln = kid(spPr, "ln");
      if (!ln) {
        ln = el("a:ln");
        const after = spPr.c.findIndex((x) => typeof x !== "string" && ["effectLst", "effectDag", "scene3d", "sp3d", "extLst"].includes(x.n));
        spPr.c.splice(after < 0 ? spPr.c.length : after, 0, ln);
      }
      setAttr(ln, "w", s.line ? emu(s.lineW || 0.75) : undefined);
      const rest = ln.c.filter((x) => typeof x !== "string" && !FILLS.includes(x.n));
      ln.c = [s.line ? solidFill(s.line) : el("a:noFill"), ...rest];
    }
  }
  if (s.mod.text && s.paras && (inner.n === "sp")) {
    const old = kid(inner, "txBody");
    const nb = txBodyOf(s, old, "p:txBody");
    if (old) inner.c[inner.c.indexOf(old)] = nb;
    else inner.c.push(nb);
  }
  return n;
}
function newShapeNode(s: Shape, nextRel: (bytes: Uint8Array, ext: string) => string): XNode {
  const xfrm = `<a:xfrm${s.rot ? ` rot="${Math.round(s.rot * 60000)}"` : ""}${s.flipH ? ' flipH="1"' : ""}${s.flipV ? ' flipV="1"' : ""}><a:off x="${emu(s.x)}" y="${emu(s.y)}"/><a:ext cx="${emu(s.w)}" cy="${emu(s.h)}"/></a:xfrm>`;
  const nm = esc(s.name || "Shape");
  let xml: string;
  if (s.kind === "grp" && s.kids) {
    // a group made here: its children are written where they stand on the slide, the group's box their frame
    const box = `<a:off x="${emu(s.x)}" y="${emu(s.y)}"/><a:ext cx="${emu(s.w)}" cy="${emu(s.h)}"/>`;
    const g = parseXml(`<p:grpSp ${NS}><p:nvGrpSpPr><p:cNvPr id="${s.id}" name="${nm}"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm>${box}${box.replace("a:off", "a:chOff").replace("a:ext", "a:chExt")}</a:xfrm></p:grpSpPr></p:grpSp>`);
    g.k = (g.k ?? []).filter((k) => !k.startsWith("xmlns"));
    for (const k of s.kids) g.c.push(shapeXml({ ...k, x: s.x + k.x, y: s.y + k.y, mod: { ...(k.mod ?? {}), xfrm: true } }, nextRel));
    return g;
  }
  if (s.kind === "pic" && s.newImg) {
    const rid = nextRel(s.newImg.bytes, s.newImg.ext);
    xml = `<p:pic ${NS}><p:nvPicPr><p:cNvPr id="${s.id}" name="${nm}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>${xfrm}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`;
  } else if (s.kind === "cxn") {
    const ends = `${s.headEnd ? '<a:headEnd type="triangle"/>' : ""}${s.tailEnd ? '<a:tailEnd type="triangle"/>' : ""}`;
    xml = `<p:cxnSp ${NS}><p:nvCxnSpPr><p:cNvPr id="${s.id}" name="${nm}"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr>${xfrm}<a:prstGeom prst="line"><a:avLst/></a:prstGeom><a:ln w="${emu(s.lineW || 1.5)}">${s.line ? `<a:solidFill>${writeXml(colorEl(s.line))}</a:solidFill>` : "<a:noFill/>"}${ends}</a:ln></p:spPr></p:cxnSp>`;
  } else {
    const box = s.geom === "rect" && !s.fill && !s.line;
    xml = `<p:sp ${NS}><p:nvSpPr><p:cNvPr id="${s.id}" name="${nm}"/><p:cNvSpPr${box ? ' txBox="1"' : ""}/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm}<a:prstGeom prst="${s.geom}"><a:avLst/></a:prstGeom>${s.fill ? `<a:solidFill>${writeXml(colorEl(solidOf(s.fill) ?? "#ffffff"))}</a:solidFill>` : "<a:noFill/>"}${s.line ? `<a:ln w="${emu(s.lineW || 0.75)}"><a:solidFill>${writeXml(colorEl(s.line))}</a:solidFill></a:ln>` : ""}</p:spPr></p:sp>`;
  }
  const n = parseXml(xml);
  // the namespace declarations were only for parsing this piece on its own
  n.k = (n.k ?? []).filter((k) => !k.startsWith("xmlns"));
  if (n.n === "sp") {
    s.mod = { ...(s.mod ?? {}), text: true };
    const body = txBodyOf(s, undefined, "p:txBody");
    const bp = kid(body, "bodyPr")!;
    setAttr(bp, "anchor", s.anchor !== "t" ? s.anchor : undefined);
    if (s.geom !== "rect" || s.fill) {
      bp.c = [];
      setAttr(bp, "anchor", "ctr");
    }
    n.c.push(body);
  }
  return n;
}

/** a copy of a shape that saves as a shape of its own */
export function copyShape(s: Shape, id: number): Shape {
  const c: Shape = { ...s, id, paras: s.paras ? structuredClone(s.paras) : null, kids: s.kids?.map((k, i) => (s.node ? { ...k } : copyShape(k, id * 100 + i + 1))), tbl: s.tbl ? clone(s.tbl) : undefined, mod: { ...(s.mod ?? {}), xfrm: true } };
  if (c.node) {
    const n = clone(c.node);
    for (const pr of findAllEl(n, "cNvPr")) {
      setAttr(pr, "id", pr === findAllEl(n, "cNvPr")[0] ? id : id * 100 + Math.floor(Math.random() * 99));
    }
    c.node = n;
  }
  return c;
}
function findAllEl(n: XNode, name: string, out: XNode[] = []): XNode[] {
  for (const x of n.c) {
    if (typeof x === "string") continue;
    if (x.n === name) out.push(x);
    findAllEl(x, name, out);
  }
  return out;
}

function contentTypes(xml: string, add: { part: string; type: string }[], drop: string[], exts: string[]): string {
  const n = parseXml(xml);
  n.c = n.c.filter((x) => typeof x === "string" || x.n !== "Override" || !drop.includes(x.a.PartName));
  for (const a of add) if (!kids(n, "Override").some((o) => o.a.PartName === "/" + a.part)) n.c.push(el("Override", { PartName: "/" + a.part, ContentType: a.type }));
  const MIME: Record<string, string> = { png: "image/png", jpeg: "image/jpeg", jpg: "image/jpeg", gif: "image/gif", svg: "image/svg+xml", webp: "image/webp", bmp: "image/bmp" };
  for (const e of exts) if (!kids(n, "Default").some((d) => d.a.Extension.toLowerCase() === e)) n.c.unshift(el("Default", { Extension: e, ContentType: MIME[e] ?? "application/octet-stream" }));
  return DECL + writeXml(n);
}

/** the deck as a .pptx: untouched slides as they were, changed ones rewritten, the slide list put in order */
export async function writePptx(deck: Deck): Promise<Uint8Array> {
  const pkg = new Map(deck.pkg);
  const presPath = [...relsOfRoot(pkg).values()].find((r) => r.type === "officeDocument")?.target ?? "ppt/presentation.xml";
  const pres = parseXml(utf8(pkg.get(presPath)!));
  const prPath = relsPath(presPath);
  const prels = parseXml(utf8(pkg.get(prPath)!));
  const relByTarget = new Map(kids(prels, "Relationship").filter((r) => r.a.Type.endsWith("/slide")).map((r) => [resolve(presPath, r.a.Target), r.a.Id]));
  const oldIds = new Map(kids(kid(pres, "sldIdLst"), "sldId").map((s) => [s.a["r:id"] ?? s.a.id, s.a.id]));
  const keep = new Set(deck.slides.map((s) => s.path).filter(Boolean));
  const add: { part: string; type: string }[] = [];
  const drop: string[] = [];
  const exts = new Set<string>();
  // slides that were taken out: their parts and notes go too
  for (const [p, rid] of relByTarget) {
    if (keep.has(p)) continue;
    const r = relsOf(pkg, p);
    const notes = relOfType(r, "notesSlide")?.target;
    for (const x of [p, notes].filter(Boolean) as string[]) {
      pkg.delete(x);
      pkg.delete(relsPath(x));
      drop.push("/" + x);
    }
    prels.c = prels.c.filter((x) => typeof x === "string" || x.a.Id !== rid);
  }
  let nextSlide = Math.max(0, ...[...pkg.keys()].map((k) => +(/^ppt\/slides\/slide(\d+)\.xml$/.exec(k)?.[1] ?? 0))) + 1;
  let nextMedia = Math.max(0, ...[...pkg.keys()].map((k) => +(/^ppt\/media\/image(\d+)\./.exec(k)?.[1] ?? 0))) + 1;
  let nextRid = Math.max(0, ...kids(prels, "Relationship").map((r) => +(/^rId(\d+)$/.exec(r.a.Id)?.[1] ?? 0))) + 1;
  let nextId = Math.max(255, ...[...oldIds.values()].map(Number)) + 1;
  const freeRid = () => {
    while (kids(prels, "Relationship").some((r) => r.a.Id === `rId${nextRid}`)) nextRid++;
    return `rId${nextRid++}`;
  };
  // speaker notes: a notes slide needs the deck's notes master; a deck without one gets one
  let notesMaster: string | undefined;
  const masterOfNotes = (): string => {
    if (notesMaster) return notesMaster;
    const have = kids(prels, "Relationship").find((r) => r.a.Type.endsWith("/notesMaster"));
    if (have && pkg.has(resolve(presPath, have.a.Target))) return (notesMaster = resolve(presPath, have.a.Target));
    const sm = kids(prels, "Relationship").find((r) => r.a.Type.endsWith("/slideMaster"));
    const theme = sm ? relOfType(relsOf(pkg, resolve(presPath, sm.a.Target)), "theme")?.target : undefined;
    const tn = Math.max(0, ...[...pkg.keys()].map((k) => +(/^ppt\/theme\/theme(\d+)\.xml$/.exec(k)?.[1] ?? 0))) + 1;
    const tp = `ppt/theme/theme${tn}.xml`;
    pkg.set(tp, theme && pkg.get(theme) ? pkg.get(theme)! : te.encode(DECL + themeXml(DESIGNS[0])));
    add.push({ part: tp, type: "application/vnd.openxmlformats-officedocument.theme+xml" });
    let mn = 1;
    while (pkg.has(`ppt/notesMasters/notesMaster${mn}.xml`)) mn++;
    const mp = `ppt/notesMasters/notesMaster${mn}.xml`;
    pkg.set(mp, te.encode(DECL + NOTES_MASTER));
    pkg.set(relsPath(mp), te.encode(DECL + `<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${R}/theme" Target="${relTo(mp, tp)}"/></Relationships>`));
    add.push({ part: mp, type: `${CT}.notesMaster+xml` });
    const rid = freeRid();
    prels.c.push(el("Relationship", { Id: rid, Type: `${R}/notesMaster`, Target: mp.replace(dirOf(presPath), "") }));
    pres.c = pres.c.filter((x) => typeof x === "string" || x.n !== "notesMasterIdLst");
    const at = pres.c.findIndex((x) => typeof x !== "string" && x.n === "sldMasterIdLst");
    pres.c.splice(at + 1, 0, el("p:notesMasterIdLst", {}, [el("p:notesMasterId", { "r:id": rid })]));
    if (!kid(pres, "notesSz")) {
      const sz = pres.c.findIndex((x) => typeof x !== "string" && x.n === "sldSz");
      pres.c.splice(sz < 0 ? pres.c.length : sz + 1, 0, el("p:notesSz", { cx: 6858000, cy: 9144000 }));
    }
    return (notesMaster = mp);
  };
  const writeNotes = (s: Slide, sp: string, rels: XNode) => {
    const text = s.notes ?? "";
    const r = kids(rels, "Relationship").find((x) => x.a.Type.endsWith("/notesSlide"));
    let np = r ? resolve(sp, r.a.Target) : undefined;
    let node = np ? xmlOf(pkg, np) : undefined;
    if (!node) {
      if (r) rels.c = rels.c.filter((x) => x !== r);
      if (!text.trim()) return;
      const mp = masterOfNotes();
      const nn = Math.max(0, ...[...pkg.keys()].map((k) => +(/^ppt\/notesSlides\/notesSlide(\d+)\.xml$/.exec(k)?.[1] ?? 0))) + 1;
      np = `ppt/notesSlides/notesSlide${nn}.xml`;
      node = parseXml(NOTES_SLIDE);
      pkg.set(relsPath(np), te.encode(DECL + `<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${R}/notesMaster" Target="${relTo(np, mp)}"/><Relationship Id="rId2" Type="${R}/slide" Target="${relTo(np, sp)}"/></Relationships>`));
      add.push({ part: np, type: `${CT}.notesSlide+xml` });
      let k = 1;
      while (kids(rels, "Relationship").some((x) => x.a.Id === `rId${k}`)) k++;
      rels.c.push(el("Relationship", { Id: `rId${k}`, Type: `${R}/notesSlide`, Target: relTo(sp, np) }));
    }
    let body = bodyPh(node);
    if (!body) {
      const tree = path(node, "cSld", "spTree");
      if (!tree) return;
      body = parseXml(NOTES_BODY.replace("ID", String(Math.max(1, ...findAllEl(tree, "cNvPr").map((c) => +c.a.id || 0)) + 1)));
      body.k = (body.k ?? []).filter((k) => !k.startsWith("xmlns"));
      tree.c.push(body);
    }
    let tx = kid(body, "txBody");
    if (!tx) body.c.push((tx = el("p:txBody", {}, [el("a:bodyPr"), el("a:lstStyle"), el("a:p")])));
    setPlainText(tx, text);
    pkg.set(np!, te.encode(DECL + writeXml(node)));
  };
  const ids: XNode[] = [];
  for (const s of deck.slides) {
    if (s.path && !s.changed && !s.bgMod && !s.notesMod && !s.transMod && !s.shapes.some((x) => x.mod || !x.node)) {
      const rid = relByTarget.get(s.path)!;
      ids.push(el("p:sldId", { id: oldIds.get(rid) ?? nextId++, "r:id": rid }));
      continue;
    }
    const fresh = !s.path || !relByTarget.has(s.path);
    const sp = fresh ? `ppt/slides/slide${nextSlide++}.xml` : s.path!;
    // relationships: the slide's own, minus what a copy can't share (notes, comments)
    const rels = s.rels ? clone(s.rels) : parseXml(`<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${R}/slideLayout" Target="../slideLayouts/${s.layout.slice(s.layout.lastIndexOf("/") + 1)}"/></Relationships>`);
    if (fresh) rels.c = rels.c.filter((x) => typeof x === "string" || !/\/(notesSlide|comments)$/.test(x.a.Type));
    let rn = Math.max(0, ...kids(rels, "Relationship").map((r) => +(/^rId(\d+)$/.exec(r.a.Id)?.[1] ?? 0))) + 1;
    const nextRel = (bytes: Uint8Array, ext: string) => {
      const name = `image${nextMedia++}.${ext}`;
      pkg.set(`ppt/media/${name}`, bytes);
      exts.add(ext);
      const id = `rId${rn++}`;
      rels.c.push(el("Relationship", { Id: id, Type: `${R}/image`, Target: `../media/${name}` }));
      return id;
    };
    const root = s.node ? clone(s.node) : parseXml(`<p:sld ${NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`);
    const tree = path(root, "cSld", "spTree")!;
    const head = tree.c.filter((x) => typeof x !== "string" && (x.n === "nvGrpSpPr" || x.n === "grpSpPr"));
    const tail = tree.c.filter((x) => typeof x !== "string" && x.n === "extLst");
    // a shape whose parts did not come along (a chart in a copied slide) is left out rather than broken
    const all = s.shapes.map((x) => [x, shapeXml(x, nextRel)] as const);
    const known = new Set(kids(rels, "Relationship").map((r) => r.a.Id));
    const written = all.filter(([, n]) => findRefs(n).every((r) => known.has(r)));
    s.shapes = written.map(([x]) => x);
    tree.c = [...head, ...written.map(([, n]) => n), ...tail];
    if (s.bgMod) {
      const cSld = kid(root, "cSld")!;
      cSld.c = cSld.c.filter((x) => typeof x === "string" || x.n !== "bg");
      cSld.c.unshift(el("p:bg", {}, [el("p:bgPr", {}, [solidFill(solidOf(s.bg) ?? "#ffffff"), el("a:effectLst")])]));
    }
    setAttr(root, "show", s.hidden ? "0" : undefined);
    if (s.transMod) setTransition(root, s.transition);
    if (s.notesMod || (fresh && s.notes)) writeNotes(s, sp, rels);
    pkg.set(sp, te.encode(DECL + writeXml(root)));
    pkg.set(relsPath(sp), te.encode(DECL + writeXml(rels)));
    let rid = s.path ? relByTarget.get(s.path) : undefined;
    if (fresh || !rid) {
      rid = freeRid();
      prels.c.push(el("Relationship", { Id: rid, Type: `${R}/slide`, Target: sp.replace(dirOf(presPath), "") }));
      add.push({ part: sp, type: `${CT}.slide+xml` });
    }
    ids.push(el("p:sldId", { id: !fresh && oldIds.get(rid) ? oldIds.get(rid)! : nextId++, "r:id": rid }));
    s.path = sp;
  }
  // the slide list, in the deck's order
  let lst = kid(pres, "sldIdLst");
  if (!lst) {
    lst = el("p:sldIdLst");
    const at = pres.c.findIndex((x) => typeof x !== "string" && (x.n === "sldSz" || x.n === "notesMasterIdLst" || x.n === "handoutMasterIdLst"));
    pres.c.splice(at < 0 ? pres.c.length : at, 0, lst);
  }
  lst.c = ids;
  if (!ids.length) pres.c = pres.c.filter((x) => x !== lst);
  // sections and custom shows name slides by id; with slides added or removed they would no longer match
  pres.c = pres.c.filter((x) => typeof x === "string" || x.n !== "custShowLst");
  const extLst = kid(pres, "extLst");
  if (extLst) extLst.c = extLst.c.filter((x) => typeof x === "string" || !findAllEl(x, "sectionLst").length);
  pkg.set(presPath, te.encode(DECL + writeXml(pres)));
  pkg.set(prPath, te.encode(DECL + writeXml(prels)));
  // a show (.ppsx) or a template (.potx) opened here is saved as an ordinary presentation
  const ctXml = contentTypes(utf8(pkg.get("[Content_Types].xml")), add, drop, [...exts]).replace(new RegExp(`(PartName="/${presPath.replace(/[.]/g, "\\.")}" ContentType=")[^"]*`), `$1${CT}.presentation.main+xml`);
  pkg.set("[Content_Types].xml", te.encode(ctXml));
  const out = await zip(pkg);
  // what is saved is now the deck's package: the next save starts from it
  deck.pkg = pkg;
  for (const s of deck.slides) {
    s.changed = false;
    s.bgMod = false;
    s.notesMod = false;
    s.transMod = false;
    s.node = parseXml(utf8(pkg.get(s.path!)));
    s.rels = parseXml(utf8(pkg.get(relsPath(s.path!))));
    const tree = kids(path(s.node, "cSld", "spTree")).filter((x) => x.n !== "nvGrpSpPr" && x.n !== "grpSpPr" && x.n !== "extLst");
    // the shapes now stand for what was written: one for one, in the tree's order
    s.shapes.forEach((x, i) => {
      if (tree[i]) x.node = tree[i];
      x.mod = undefined;
      x.newImg = undefined;
    });
  }
  return out;
}
function findRefs(n: XNode, out: string[] = []): string[] {
  for (const k of n.k ?? []) if (k.startsWith("r:") && n.a[k]) out.push(n.a[k]);
  for (const x of n.c) if (typeof x !== "string") findRefs(x, out);
  return out;
}

// ------------------------------------------------------------------ new decks
export interface Design {
  key: string;
  bg: string;
  dk1: string;
  lt1: string;
  dk2: string;
  lt2: string;
  accents: string[];
  major: string;
  minor: string;
  /** the master's own drawing (a band, a bar) as DrawingML, on a 16:9 slide */
  decor?: string;
  /** text colour on the background */
  dark?: boolean;
}
export const DESIGNS: Design[] = [
  { key: "sl.dPlain", bg: "FFFFFF", dk1: "1F2328", lt1: "FFFFFF", dk2: "2B3A55", lt2: "EEF1F5", accents: ["3B6FD8", "F08C00", "2F9E6E", "C2410C", "7C5CC4", "0E9AA7"], major: "Calibri", minor: "Calibri" },
  {
    key: "sl.dBand", bg: "FFFFFF", dk1: "1F2328", lt1: "FFFFFF", dk2: "123B5C", lt2: "E8EEF4", accents: ["1F6FB2", "F08C00", "3A9D5D", "B83280", "6B7280", "0891B2"], major: "Georgia", minor: "Arial",
    decor: `<p:sp><p:nvSpPr><p:cNvPr id="20" name="Band"/><p:cNvSpPr/><p:nvPr userDrawn="1"/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="12192000" cy="228600"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:schemeClr val="accent1"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr></p:sp><p:sp><p:nvSpPr><p:cNvPr id="21" name="Line"/><p:cNvSpPr/><p:nvPr userDrawn="1"/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="6629400"/><a:ext cx="12192000" cy="228600"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:schemeClr val="accent2"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr></p:sp>`,
  },
  { key: "sl.dDark", bg: "1E2430", dk1: "1E2430", lt1: "F3F4F6", dk2: "111827", lt2: "A5B4C8", accents: ["F08C00", "38BDF8", "4ADE80", "F472B6", "A78BFA", "FACC15"], major: "Segoe UI", minor: "Segoe UI", dark: true,
    decor: `<p:sp><p:nvSpPr><p:cNvPr id="20" name="Bar"/><p:cNvSpPr/><p:nvPr userDrawn="1"/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="152400" cy="6858000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:schemeClr val="accent1"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr></p:sp>`,
  },
  { key: "sl.dWarm", bg: "FBF6EE", dk1: "3B2F2A", lt1: "FFFFFF", dk2: "6B3E26", lt2: "F2E8D9", accents: ["C2602B", "6E8B3D", "D9A441", "8C4A6E", "4A7A8C", "A0522D"], major: "Cambria", minor: "Calibri",
    decor: `<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="20" name="Rule"/><p:cNvCxnSpPr/><p:nvPr userDrawn="1"/></p:nvCxnSpPr><p:spPr><a:xfrm><a:off x="838200" y="1600200"/><a:ext cx="10515600" cy="0"/></a:xfrm><a:prstGeom prst="line"><a:avLst/></a:prstGeom><a:ln w="19050"><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></a:ln></p:spPr></p:cxnSp>`,
  },
];

function themeXml(d: Design): string {
  const c = (n: string, v: string) => `<a:${n}><a:srgbClr val="${v}"/></a:${n}>`;
  const font = (f: string) => `<a:latin typeface="${f}"/><a:ea typeface=""/><a:cs typeface=""/>`;
  const fill3 = `<a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"><a:tint val="60000"/></a:schemeClr></a:solidFill><a:solidFill><a:schemeClr val="phClr"><a:shade val="80000"/></a:schemeClr></a:solidFill>`;
  return `${DECL}<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="NekoR"><a:themeElements><a:clrScheme name="NekoR">${c("dk1", d.dk1)}${c("lt1", d.lt1)}${c("dk2", d.dk2)}${c("lt2", d.lt2)}${d.accents.map((v, i) => c(`accent${i + 1}`, v)).join("")}${c("hlink", d.accents[0])}${c("folHlink", d.accents[4])}</a:clrScheme><a:fontScheme name="NekoR"><a:majorFont>${font(d.major)}</a:majorFont><a:minorFont>${font(d.minor)}</a:minorFont></a:fontScheme><a:fmtScheme name="NekoR"><a:fillStyleLst>${fill3}</a:fillStyleLst><a:lnStyleLst><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="25400"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst>${fill3}</a:bgFillStyleLst></a:fmtScheme></a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>`;
}
function phSp(id: number, name: string, ph: string, x: number, y: number, w: number, h: number, body = "", anchor = "") {
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph ${ph}/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr${anchor}><a:normAutofit/></a:bodyPr><a:lstStyle>${body}</a:lstStyle><a:p><a:endParaRPr lang="uk-UA"/></a:p></p:txBody></p:sp>`;
}
const TREE_HEAD = `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>`;
function lvlStyle(i: number, sz: number, bullet: boolean, color = "tx1", font = "+mn-lt", extra = "") {
  const marL = bullet ? 228600 + i * 457200 : 0;
  return `<a:lvl${i + 1}pPr marL="${marL}" indent="${bullet ? -228600 : 0}" algn="l" defTabSz="914400" rtl="0" eaLnBrk="1" latinLnBrk="0" hangingPunct="1"><a:lnSpc><a:spcPct val="${extra ? 90000 : 100000}"/></a:lnSpc><a:spcBef><a:spcPts val="${bullet ? 1000 : 0}"/></a:spcBef>${bullet ? `<a:buClr><a:schemeClr val="accent1"/></a:buClr><a:buFont typeface="Arial"/><a:buChar char="${i % 2 ? "–" : "•"}"/>` : "<a:buNone/>"}<a:defRPr sz="${sz}" kern="1200"><a:solidFill><a:schemeClr val="${color}"/></a:solidFill><a:latin typeface="${font}"/><a:ea typeface="+mn-ea"/><a:cs typeface="${font.replace("lt", "cs")}"/></a:defRPr></a:lvl${i + 1}pPr>`;
}
/** a whole new .pptx in one of the designs: a 16:9 deck with a title slide and three layouts */
export function newPackage(d: Design): Map<string, Uint8Array> {
  const W = 12192000, H = 6858000;
  const files = new Map<string, Uint8Array>();
  const put = (p: string, s: string) => files.set(p, te.encode(s.startsWith("<?xml") ? s : DECL + s));
  const rels = (items: [string, string][]) => `<Relationships xmlns="${PKG_REL}">${items.map(([t, target], i) => `<Relationship Id="rId${i + 1}" Type="${t.startsWith("http") ? t : `${R}/${t}`}" Target="${target}"/>`).join("")}</Relationships>`;
  const LAYOUTS: [string, string, string][] = [
    ["title", "Title Slide", phSp(2, "Title 1", 'type="ctrTitle"', 1524000, 1600200, 9144000, 2209800, `<a:lvl1pPr algn="ctr"><a:defRPr sz="5400"/></a:lvl1pPr>`, ' anchor="b"') + phSp(3, "Subtitle 2", 'type="subTitle" idx="1"', 1524000, 3906000, 9144000, 1500000, `<a:lvl1pPr marL="0" indent="0" algn="ctr"><a:buNone/><a:defRPr sz="2400"><a:solidFill><a:schemeClr val="tx2"/></a:solidFill></a:defRPr></a:lvl1pPr>`)],
    ["obj", "Title and Content", phSp(2, "Title 1", 'type="title"', 838200, 365125, 10515600, 1325563) + phSp(3, "Content Placeholder 2", 'idx="1"', 838200, 1825625, 10515600, 4351338)],
    ["secHead", "Section Header", phSp(2, "Title 1", 'type="title"', 831850, 1709738, 10515600, 2852737, `<a:lvl1pPr><a:defRPr sz="6000"/></a:lvl1pPr>`, ' anchor="b"') + phSp(3, "Text Placeholder 2", 'type="body" idx="1"', 831850, 4589463, 10515600, 1500187, `<a:lvl1pPr marL="0" indent="0"><a:buNone/><a:defRPr sz="2400"><a:solidFill><a:schemeClr val="tx2"/></a:solidFill></a:defRPr></a:lvl1pPr>`)],
    ["twoObj", "Two Content", phSp(2, "Title 1", 'type="title"', 838200, 365125, 10515600, 1325563) + phSp(3, "Content Placeholder 2", 'sz="half" idx="1"', 838200, 1825625, 5181600, 4351338) + phSp(4, "Content Placeholder 3", 'sz="half" idx="2"', 6172200, 1825625, 5181600, 4351338)],
    ["titleOnly", "Title Only", phSp(2, "Title 1", 'type="title"', 838200, 365125, 10515600, 1325563)],
    ["blank", "Blank", ""],
  ];
  const ct = [
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="jpeg" ContentType="image/jpeg"/>`,
    `<Override PartName="/ppt/presentation.xml" ContentType="${CT}.presentation.main+xml"/>`,
    `<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="${CT}.slideMaster+xml"/>`,
    ...LAYOUTS.map((_, i) => `<Override PartName="/ppt/slideLayouts/slideLayout${i + 1}.xml" ContentType="${CT}.slideLayout+xml"/>`),
    `<Override PartName="/ppt/slides/slide1.xml" ContentType="${CT}.slide+xml"/>`,
    `<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>`,
    `<Override PartName="/ppt/presProps.xml" ContentType="${CT}.presProps+xml"/><Override PartName="/ppt/viewProps.xml" ContentType="${CT}.viewProps+xml"/><Override PartName="/ppt/tableStyles.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml"/>`,
    `<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>`,
  ];
  put("[Content_Types].xml", `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${ct.join("")}</Types>`);
  put("_rels/.rels", rels([["officeDocument", "ppt/presentation.xml"], ["http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties", "docProps/core.xml"], ["extended-properties", "docProps/app.xml"]]));
  put("docProps/core.xml", `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title></dc:title><dcterms:created xsi:type="dcterms:W3CDTF">${new Date().toISOString().replace(/\.\d+Z$/, "Z")}</dcterms:created></cp:coreProperties>`);
  put("docProps/app.xml", `<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>NekoR Media</Application></Properties>`);
  put("ppt/_rels/presentation.xml.rels", rels([["slideMaster", "slideMasters/slideMaster1.xml"], ["theme", "theme/theme1.xml"], ["presProps", "presProps.xml"], ["viewProps", "viewProps.xml"], ["tableStyles", "tableStyles.xml"], ["slide", "slides/slide1.xml"]]));
  const defStyle = Array.from({ length: 9 }, (_, i) => `<a:lvl${i + 1}pPr marL="${i * 457200}" algn="l" defTabSz="914400" rtl="0" eaLnBrk="1" latinLnBrk="0" hangingPunct="1"><a:defRPr sz="1800" kern="1200"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/><a:cs typeface="+mn-cs"/></a:defRPr></a:lvl${i + 1}pPr>`).join("");
  put("ppt/presentation.xml", `<p:presentation ${NS} saveSubsetFonts="1"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst><p:sldId id="256" r:id="rId6"/></p:sldIdLst><p:sldSz cx="${W}" cy="${H}"/><p:notesSz cx="6858000" cy="9144000"/><p:defaultTextStyle><a:defPPr><a:defRPr lang="uk-UA"/></a:defPPr>${defStyle}</p:defaultTextStyle></p:presentation>`);
  put("ppt/presProps.xml", `<p:presentationPr ${NS}/>`);
  put("ppt/viewProps.xml", `<p:viewPr ${NS}><p:normalViewPr><p:restoredLeft sz="15620"/><p:restoredTop sz="94660"/></p:normalViewPr><p:gridSpacing cx="72008" cy="72008"/></p:viewPr>`);
  put("ppt/tableStyles.xml", `<a:tblStyleLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>`);
  put("ppt/theme/theme1.xml", themeXml(d));
  const title = `<p:titleStyle>${lvlStyle(0, 4400, false, "tx1", "+mj-lt", "t")}</p:titleStyle>`;
  const body = `<p:bodyStyle>${[2800, 2400, 2000, 1800, 1800].map((sz, i) => lvlStyle(i, sz, true)).join("")}</p:bodyStyle>`;
  const other = `<p:otherStyle><a:defPPr><a:defRPr lang="uk-UA"/></a:defPPr>${lvlStyle(0, 1800, false)}</p:otherStyle>`;
  const map = `<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>`;
  // a dark design keeps the scheme as it is and swaps the map: text is light, the background dark
  const dmap = d.dark ? map.replace('bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2"', 'bg1="dk1" tx1="lt1" bg2="dk2" tx2="lt2"') : map;
  put("ppt/slideMasters/slideMaster1.xml", `<p:sldMaster ${NS}><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="${d.bg}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree>${TREE_HEAD}${d.decor ?? ""}${phSp(2, "Title Placeholder 1", 'type="title"', 838200, 365125, 10515600, 1325563, "", ' anchor="ctr"')}${phSp(3, "Text Placeholder 2", 'type="body" idx="1"', 838200, 1825625, 10515600, 4351338)}</p:spTree></p:cSld>${dmap}<p:sldLayoutIdLst>${LAYOUTS.map((_, i) => `<p:sldLayoutId id="${2147483649 + i}" r:id="rId${i + 1}"/>`).join("")}</p:sldLayoutIdLst><p:txStyles>${title}${body}${other}</p:txStyles></p:sldMaster>`);
  put("ppt/slideMasters/_rels/slideMaster1.xml.rels", rels([...LAYOUTS.map((_, i) => ["slideLayout", `../slideLayouts/slideLayout${i + 1}.xml`] as [string, string]), ["theme", "../theme/theme1.xml"]]));
  LAYOUTS.forEach(([type, name, sps], i) => {
    put(`ppt/slideLayouts/slideLayout${i + 1}.xml`, `<p:sldLayout ${NS} type="${type}" preserve="1"><p:cSld name="${name}"><p:spTree>${TREE_HEAD}${sps}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`);
    put(`ppt/slideLayouts/_rels/slideLayout${i + 1}.xml.rels`, rels([["slideMaster", "../slideMasters/slideMaster1.xml"]]));
  });
  put("ppt/slides/slide1.xml", `<p:sld ${NS}><p:cSld><p:spTree>${TREE_HEAD}<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="uk-UA"/></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="Subtitle 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="subTitle" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="uk-UA"/></a:p></p:txBody></p:sp></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`);
  put("ppt/slides/_rels/slide1.xml.rels", rels([["slideLayout", "../slideLayouts/slideLayout1.xml"]]));
  return files;
}
