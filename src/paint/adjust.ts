// Colour corrections, as in Photoshop's Adjustments: they run on pixels (Image → Adjustments) or live, as
// adjustment layers that change everything under them and stay editable. One dialog edits them both.
import { t, type I18nKey } from "../i18n";
import { dialog, field, h, select } from "../ui";
import { openColorPicker } from "../colorpicker";
import { canvas, ctx2d, deepMode, isDeep, readPx, writePx } from "./doc";
import { rgbOf } from "./brush";
import { grad2, gradEditor, gradLut, type Grad } from "./gradient";
import { dragByHeader } from "./styledlg";

export type AdjKind =
  | "brightness" | "levels" | "curves" | "exposure" | "vibrance" | "hsl" | "colorBalance" | "bw" | "photoFilter"
  | "channelMixer" | "invert" | "posterize" | "threshold" | "gradientMap" | "selectiveColor";

/** In the order of Photoshop's Adjustments menu. */
export const ADJ_KINDS: AdjKind[] = [
  "brightness", "levels", "curves", "exposure", "vibrance", "hsl", "colorBalance", "bw", "photoFilter", "channelMixer",
  "invert", "posterize", "threshold", "gradientMap", "selectiveColor",
];
export const ADJ_LABEL: Record<AdjKind, I18nKey> = {
  brightness: "pt.adjust.brightness",
  levels: "pt.adjust.levels",
  curves: "adj.curves",
  exposure: "adj.exposure",
  vibrance: "pt.adjust.vibrance",
  hsl: "pt.adjust.hsl",
  colorBalance: "adj.colorBalance",
  bw: "adj.bw",
  photoFilter: "adj.photoFilter",
  channelMixer: "adj.channelMixer",
  invert: "pt.adjust.invert",
  posterize: "pt.adjust.posterize",
  threshold: "pt.adjust.threshold",
  gradientMap: "adj.gradientMap",
  selectiveColor: "adj.selectiveColor",
};

export interface Adj {
  kind: AdjKind;
  /** numbers whose meaning depends on the kind (see `defaultAdj`) */
  v: number[];
  /** levels, per channel (RGB, R, G, B): in black, gamma ×100, in white, out black, out white */
  lv?: number[][];
  /** curves, per channel (RGB, R, G, B): points (input, output), 0..255 */
  cv?: [number, number][][];
  /** photo filter colour */
  color?: string;
  /** gradient map */
  grad?: Grad;
}

export function defaultAdj(kind: AdjKind): Adj {
  switch (kind) {
    case "brightness":
      return { kind, v: [0, 0] };
    case "levels":
      return { kind, v: [], lv: [0, 1, 2, 3].map(() => [0, 100, 255, 0, 255]) };
    case "curves":
      return { kind, v: [], cv: [0, 1, 2, 3].map(() => [[0, 0], [255, 255]] as [number, number][]) };
    case "exposure":
      // exposure (stops ×100), offset (×1000), gamma (×100)
      return { kind, v: [0, 0, 100] };
    case "vibrance":
      return { kind, v: [0, 0] };
    case "hsl":
      // hue, saturation, lightness, colorize
      return { kind, v: [0, 0, 0, 0] };
    case "colorBalance":
      // shadows (cyan-red, magenta-green, yellow-blue), midtones, highlights, preserve luminosity
      return { kind, v: [0, 0, 0, 0, 0, 0, 0, 0, 0, 1] };
    case "bw":
      // reds, yellows, greens, cyans, blues, magentas, tint on, tint hue, tint saturation
      return { kind, v: [40, 60, 40, 60, 20, 80, 0, 35, 25] };
    case "photoFilter":
      return { kind, v: [25, 1], color: "#ec8a00" };
    case "channelMixer":
      // rows R, G, B (from R, G, B, %), constants R, G, B, monochrome
      return { kind, v: [100, 0, 0, 0, 100, 0, 0, 0, 100, 0, 0, 0, 0] };
    case "invert":
      return { kind, v: [] };
    case "posterize":
      return { kind, v: [4] };
    case "threshold":
      return { kind, v: [128] };
    case "gradientMap":
      return { kind, v: [0], grad: grad2("#000000", "#ffffff") };
    case "selectiveColor":
      // 9 ranges × (cyan, magenta, yellow, black), then relative (1) / absolute (0)
      return { kind, v: [...new Array(36).fill(0), 1] };
  }
}
export const fullAdj = (a: Adj): Adj => ({ ...defaultAdj(a.kind), ...a });

// ------------------------------------------------------------ curves and look-up tables

const clamp = (v: number, a = 0, b = 255) => (v < a ? a : v > b ? b : v);

/** A tone curve as a function: 0..255 in, 0..255 out (fractions are kept, for 16-bit pictures). */
export type ToneFn = (x: number) => number;
/** The function as a table of `n` entries spread over 0..255. */
export function tableOf(f: ToneFn, n: number): Float32Array {
  const t = new Float32Array(n);
  for (let i = 0; i < n; i++) t[i] = f((i * 255) / (n - 1));
  return t;
}
/** Entries of the tables 16-bit pixels are looked up in (with linear interpolation between them). */
export const HI = 4096;

export function levelsFn(l: number[]): ToneFn {
  const [ib, gm, iw, ob, ow] = l;
  const g = Math.max(0.01, gm / 100);
  return (i) => {
    const x = clamp((i - ib) / Math.max(1, iw - ib), 0, 1);
    return ob + Math.pow(x, 1 / g) * (ow - ob);
  };
}
export function levelsLut(l: number[]): Uint8ClampedArray {
  return Uint8ClampedArray.from(tableOf(levelsFn(l), 256));
}

/** A smooth curve through the points (monotone cubic, so it never overshoots). */
export function curveFn(pts0: [number, number][]): ToneFn {
  const pts = [...pts0].sort((a, b) => a[0] - b[0]);
  const n = pts.length;
  if (n < 2) return (x) => x;
  const dx: number[] = [],
    m: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    dx[i] = Math.max(1e-6, pts[i + 1][0] - pts[i][0]);
    m[i] = (pts[i + 1][1] - pts[i][1]) / dx[i];
  }
  const tg: number[] = [m[0]];
  for (let i = 1; i < n - 1; i++) tg[i] = m[i - 1] * m[i] <= 0 ? 0 : (m[i - 1] + m[i]) / 2;
  tg[n - 1] = m[n - 2];
  for (let i = 0; i < n - 1; i++) {
    if (m[i] === 0) {
      tg[i] = tg[i + 1] = 0;
      continue;
    }
    const a = tg[i] / m[i],
      b = tg[i + 1] / m[i];
    const s = a * a + b * b;
    if (s > 9) {
      const k = 3 / Math.sqrt(s);
      tg[i] = k * a * m[i];
      tg[i + 1] = k * b * m[i];
    }
  }
  return (x) => {
    if (x <= pts[0][0]) return clamp(pts[0][1]);
    if (x >= pts[n - 1][0]) return clamp(pts[n - 1][1]);
    let seg = 0;
    while (seg < n - 2 && x > pts[seg + 1][0]) seg++;
    const h0 = dx[seg];
    const tt = (x - pts[seg][0]) / h0;
    const t2 = tt * tt,
      t3 = t2 * tt;
    return clamp((2 * t3 - 3 * t2 + 1) * pts[seg][1] + (t3 - 2 * t2 + tt) * h0 * tg[seg] + (-2 * t3 + 3 * t2) * pts[seg + 1][1] + (t3 - t2) * h0 * tg[seg + 1]);
  };
}
/** The curve as a 256-entry table. */
export function curveLut(pts0: [number, number][]): Uint8ClampedArray {
  return Uint8ClampedArray.from(tableOf(curveFn(pts0), 256));
}

const lum = (r: number, g: number, b: number) => 0.299 * r + 0.587 * g + 0.114 * b;

function rgb2hsl(r: number, g: number, b: number): [number, number, number] {
  const mx = Math.max(r, g, b),
    mn = Math.min(r, g, b);
  const l = (mx + mn) / 2;
  if (mx === mn) return [0, 0, l];
  const d = mx - mn;
  const s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  let hh = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [hh * 60, s, l];
}
function hue2(p: number, q: number, t0: number) {
  let tt = t0;
  if (tt < 0) tt += 1;
  if (tt > 1) tt -= 1;
  if (tt < 1 / 6) return p + (q - p) * 6 * tt;
  if (tt < 1 / 2) return q;
  if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
  return p;
}
function hsl2rgb(hh: number, s: number, l: number): [number, number, number] {
  if (s <= 0) return [l, l, l];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const k = (((hh % 360) + 360) % 360) / 360;
  return [hue2(p, q, k + 1 / 3), hue2(p, q, k), hue2(p, q, k - 1 / 3)];
}

/** Applies a correction to RGBA pixels (straight alpha) in place. */
/**
 * Applies a correction to RGBA pixels: 8-bit ones, or 16-bit ones as numbers 0..255 with fractions (see `readPx`),
 * which keep their precision (tone curves are looked up in 4096-entry tables and interpolated).
 */
/**
 * The per-channel tone functions of the corrections that are only that (brightness, levels, curves, exposure,
 * invert, posterize), red, green, blue; null for the others. The CPU and the graphics card look them up the same way.
 */
export function toneFns(a0: Adj): [ToneFn, ToneFn, ToneFn] | null {
  const a = fullAdj(a0);
  const v = a.v;
  const tri = (f: ToneFn): [ToneFn, ToneFn, ToneFn] => [f, f, f];
  switch (a.kind) {
    case "brightness": {
      const b = v[0],
        c = v[1];
      const k = c >= 0 ? 1 + c / 50 : 1 + c / 100;
      return tri((i) => {
        // brightness lifts the midtones more than the ends, as in Photoshop's newer algorithm
        const x = i / 255;
        const br = b >= 0 ? x + (b / 150) * (1 - x) * Math.pow(1 - x * 0.5, 1) * 0.9 : x * (1 + b / 150);
        return clamp(((br - 0.5) * k + 0.5) * 255);
      });
    }
    case "levels": {
      const lv = a.lv!;
      const master = levelsFn(lv[0]);
      const ch = [1, 2, 3].map((c): ToneFn => {
        const l = levelsFn(lv[c]);
        return (x) => clamp(master(clamp(l(x))));
      });
      return [ch[0], ch[1], ch[2]];
    }
    case "curves": {
      const cv = a.cv!;
      const master = curveFn(cv[0]);
      const ch = [1, 2, 3].map((c): ToneFn => {
        const l = curveFn(cv[c]);
        return (x) => master(l(x));
      });
      return [ch[0], ch[1], ch[2]];
    }
    case "exposure": {
      const e = Math.pow(2, v[0] / 100),
        off = v[1] / 1000,
        gm = Math.max(0.01, v[2] / 100);
      return tri((i) => {
        // in linear light, as Photoshop does
        const s = i / 255;
        const lin = s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        let x = Math.max(0, lin * e + off);
        x = Math.pow(x, 1 / gm);
        const srgb = x <= 0.0031308 ? x * 12.92 : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
        return clamp(srgb * 255);
      });
    }
    case "invert": {
      return tri((i) => 255 - i);
    }
    case "posterize": {
      const n = Math.max(2, Math.round(v[0]));
      return tri((i) => (Math.round((i / 255) * (n - 1)) / (n - 1)) * 255);
    }
  }
  return null;
}

export function adjPixels(px: Uint8ClampedArray | Float32Array, a0: Adj) {
  const a = fullAdj(a0);
  const v = a.v;
  const N = px.length;
  const deep = px instanceof Float32Array;
  const lutPass = (fr: ToneFn, fg: ToneFn = fr, fb: ToneFn = fr) => {
    if (!deep) {
      const [lr, lg, lb] = [fr, fg, fb].map((f) => tableOf(f, 256));
      for (let i = 0; i < N; i += 4) {
        if (!px[i + 3]) continue;
        px[i] = lr[px[i]];
        px[i + 1] = lg[px[i + 1]];
        px[i + 2] = lb[px[i + 2]];
      }
      return;
    }
    const tabs = [fr, fg, fb].map((f) => tableOf(f, HI));
    const k = (HI - 1) / 255;
    for (let i = 0; i < N; i += 4) {
      if (!px[i + 3]) continue;
      for (let c = 0; c < 3; c++) {
        const t = tabs[c];
        const p = clamp(px[i + c], 0, 255) * k;
        const j = Math.min(HI - 2, p | 0);
        px[i + c] = t[j] + (t[j + 1] - t[j]) * (p - j);
      }
    }
  };
  switch (a.kind) {
    case "brightness":
    case "levels":
    case "curves":
    case "exposure":
      lutPass(...toneFns(a)!);
      break;
    case "vibrance": {
      const vib = v[0] / 100,
        sat = v[1] / 100;
      for (let i = 0; i < N; i += 4) {
        if (!px[i + 3]) continue;
        const r = px[i],
          g = px[i + 1],
          b = px[i + 2];
        const mx = Math.max(r, g, b),
          mn = Math.min(r, g, b);
        const s0 = mx ? (mx - mn) / mx : 0;
        // vibrance pushes dull colours more and keeps skin (red-yellow) tones gentler
        const skin = r > g && g > b ? 0.5 : 1;
        const k = 1 + sat + vib * (1 - s0) * skin * (vib > 0 ? 1.5 : 1);
        const L = lum(r, g, b);
        px[i] = L + (r - L) * k;
        px[i + 1] = L + (g - L) * k;
        px[i + 2] = L + (b - L) * k;
      }
      break;
    }
    case "hsl": {
      const dh = v[0],
        ds = v[1] / 100,
        dl = v[2] / 100,
        colorize = !!v[3];
      for (let i = 0; i < N; i += 4) {
        if (!px[i + 3]) continue;
        let [hh, s, l] = rgb2hsl(px[i] / 255, px[i + 1] / 255, px[i + 2] / 255);
        if (colorize) {
          hh = ((dh % 360) + 360) % 360;
          s = Math.max(0, Math.min(1, (ds + 1) * 0.25));
        } else {
          hh += dh;
          s = ds >= 0 ? s + (1 - s) * ds * s * 1.5 + s * ds * 0.5 : s * (1 + ds);
          s = Math.max(0, Math.min(1, s));
        }
        l = dl >= 0 ? l + (1 - l) * dl : l * (1 + dl);
        const c = hsl2rgb(hh, s, l);
        px[i] = c[0] * 255;
        px[i + 1] = c[1] * 255;
        px[i + 2] = c[2] * 255;
      }
      break;
    }
    case "colorBalance": {
      const sc = v.slice(0, 9).map((x) => x / 100);
      const keep = !!v[9];
      const A = 0.25,
        B = 0.333,
        SC = 0.7;
      const cl = (x: number) => Math.max(0, Math.min(1, x));
      for (let i = 0; i < N; i += 4) {
        if (!px[i + 3]) continue;
        const r0 = px[i] / 255,
          g0 = px[i + 1] / 255,
          b0 = px[i + 2] / 255;
        const [hh0, s0, l0] = rgb2hsl(r0, g0, b0);
        void hh0;
        void s0;
        const out = [r0, g0, b0].map((x, c) => {
          const sh = cl((x - B) / -A + 0.5) * SC;
          const md = cl((x - B) / A + 0.5) * cl((x + B - 1) / -A + 0.5) * SC;
          const hi = cl((x + B - 1) / A + 0.5) * SC;
          return cl(x + sc[c] * sh + sc[3 + c] * md + sc[6 + c] * hi);
        });
        if (keep) {
          const [hh, s] = rgb2hsl(out[0], out[1], out[2]);
          const c = hsl2rgb(hh, s, l0);
          out[0] = c[0];
          out[1] = c[1];
          out[2] = c[2];
        }
        px[i] = out[0] * 255;
        px[i + 1] = out[1] * 255;
        px[i + 2] = out[2] * 255;
      }
      break;
    }
    case "bw": {
      const w = v.slice(0, 6).map((x) => x / 100); // R Y G C B M
      const tint = v[6] ? hsl2rgb(v[7], v[8] / 100, 0.5) : null;
      for (let i = 0; i < N; i += 4) {
        if (!px[i + 3]) continue;
        const r = px[i],
          g = px[i + 1],
          b = px[i + 2];
        // the grey is the minimum plus the primary and secondary hue parts, each weighted by its slider
        const mn = Math.min(r, g, b),
          mx = Math.max(r, g, b);
        const mid = r + g + b - mn - mx;
        let prim: number, sec: number;
        if (mx === r) {
          prim = w[0];
          sec = mn === b ? w[1] : w[5];
        } else if (mx === g) {
          prim = w[2];
          sec = mn === b ? w[1] : w[3];
        } else {
          prim = w[4];
          sec = mn === r ? w[3] : w[5];
        }
        let y = mn + (mid - mn) * sec + (mx - mid) * prim;
        y = clamp(y);
        if (tint) {
          const l = y / 255;
          const c = hsl2rgb(v[7], v[8] / 100, l);
          px[i] = c[0] * 255;
          px[i + 1] = c[1] * 255;
          px[i + 2] = c[2] * 255;
        } else px[i] = px[i + 1] = px[i + 2] = y;
      }
      break;
    }
    case "photoFilter": {
      const [fr, fg, fb] = rgbOf(a.color ?? "#ec8a00");
      const d = v[0] / 100,
        keep = !!v[1];
      for (let i = 0; i < N; i += 4) {
        if (!px[i + 3]) continue;
        const r = px[i],
          g = px[i + 1],
          b = px[i + 2];
        let nr = r + (((r * fr) / 255) * 1.6 - r) * d,
          ng = g + (((g * fg) / 255) * 1.6 - g) * d,
          nb = b + (((b * fb) / 255) * 1.6 - b) * d;
        if (keep) {
          const k = lum(r, g, b) / Math.max(1, lum(nr, ng, nb));
          nr *= k;
          ng *= k;
          nb *= k;
        }
        px[i] = nr;
        px[i + 1] = ng;
        px[i + 2] = nb;
      }
      break;
    }
    case "channelMixer": {
      const m = v.slice(0, 9).map((x) => x / 100);
      const cst = v.slice(9, 12).map((x) => (x / 100) * 255);
      const mono = !!v[12];
      for (let i = 0; i < N; i += 4) {
        if (!px[i + 3]) continue;
        const r = px[i],
          g = px[i + 1],
          b = px[i + 2];
        if (mono) {
          px[i] = px[i + 1] = px[i + 2] = r * m[0] + g * m[1] + b * m[2] + cst[0];
          continue;
        }
        px[i] = r * m[0] + g * m[1] + b * m[2] + cst[0];
        px[i + 1] = r * m[3] + g * m[4] + b * m[5] + cst[1];
        px[i + 2] = r * m[6] + g * m[7] + b * m[8] + cst[2];
      }
      break;
    }
    case "invert":
    case "posterize":
      lutPass(...toneFns(a)!);
      break;
    case "threshold": {
      const lv = v[0];
      for (let i = 0; i < N; i += 4) {
        if (!px[i + 3]) continue;
        px[i] = px[i + 1] = px[i + 2] = lum(px[i], px[i + 1], px[i + 2]) >= lv ? 255 : 0;
      }
      break;
    }
    case "gradientMap": {
      const lut = gradLut(a.grad ?? grad2("#000000", "#ffffff"), !!v[0]);
      for (let i = 0; i < N; i += 4) {
        if (!px[i + 3]) continue;
        const k = Math.round(lum(px[i], px[i + 1], px[i + 2])) * 4;
        px[i] = lut[k];
        px[i + 1] = lut[k + 1];
        px[i + 2] = lut[k + 2];
      }
      break;
    }
    case "selectiveColor": {
      const rel = !!v[36];
      const adj = (val: number, amt: number, wgt: number) => {
        if (!amt || wgt <= 0) return val;
        const d = rel ? amt * wgt * (amt > 0 ? val : val) : amt * wgt;
        return Math.max(0, Math.min(1, val + d));
      };
      for (let i = 0; i < N; i += 4) {
        if (!px[i + 3]) continue;
        const r = px[i] / 255,
          g = px[i + 1] / 255,
          b = px[i + 2] / 255;
        const mx = Math.max(r, g, b),
          mn = Math.min(r, g, b);
        const mid = r + g + b - mx - mn;
        // how much of each range this pixel holds: reds, yellows, greens, cyans, blues, magentas, whites, neutrals, blacks
        const wt = new Array(9).fill(0);
        if (mx === r && mx > mid) wt[0] = mx - mid;
        else if (mx === g && mx > mid) wt[2] = mx - mid;
        else if (mx === b && mx > mid) wt[4] = mx - mid;
        if (mid > mn) {
          if (mn === b) wt[1] = mid - mn;
          else if (mn === r) wt[3] = mid - mn;
          else wt[5] = mid - mn;
        }
        wt[6] = mn > 0.5 ? (mn - 0.5) * 2 : 0;
        wt[8] = mx < 0.5 ? (0.5 - mx) * 2 : 0;
        wt[7] = Math.max(0, 1 - Math.abs(mx - 0.5) - Math.abs(mn - 0.5));
        let c = 1 - r,
          m = 1 - g,
          y = 1 - b;
        for (let k = 0; k < 9; k++) {
          if (!wt[k]) continue;
          const o = k * 4;
          c = adj(c, v[o] / 100, wt[k]);
          m = adj(m, v[o + 1] / 100, wt[k]);
          y = adj(y, v[o + 2] / 100, wt[k]);
          const kk = v[o + 3] / 100;
          if (kk) {
            c = adj(c, kk, wt[k]);
            m = adj(m, kk, wt[k]);
            y = adj(y, kk, wt[k]);
          }
        }
        px[i] = (1 - c) * 255;
        px[i + 1] = (1 - m) * 255;
        px[i + 2] = (1 - y) * 255;
      }
      break;
    }
  }
  // 8-bit arrays clamp by themselves
  if (deep) for (let i = 0; i < N; i++) if ((i & 3) !== 3) px[i] = clamp(px[i]);
}

/** The canvas with a correction applied (a new canvas). */
export function applyAdj(src: HTMLCanvasElement, a: Adj): HTMLCanvasElement {
  const c = canvas(src.width, src.height, isDeep(src) || deepMode());
  if (!src.width || !src.height) return c;
  // 16-bit canvases are read and written in floats
  const px = readPx(src);
  adjPixels(px, a);
  writePx(c, px, src.width, src.height);
  return c;
}

// ------------------------------------------------------------ histograms and the automatic corrections

/** Histogram of a channel (0 = luminosity, 1..3 = R, G, B), sampled on large pictures. */
export function histogram(src: HTMLCanvasElement, ch: number): Uint32Array {
  const out = new Uint32Array(256);
  const { width: w, height: hh } = src;
  if (!w || !hh) return out;
  const px = src.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, w, hh).data;
  const step = Math.max(1, Math.floor((w * hh) / 600000)) * 4;
  for (let i = 0; i < px.length; i += step) {
    if (px[i + 3] < 8) continue;
    out[Math.min(255, Math.round(ch === 0 ? lum(px[i], px[i + 1], px[i + 2]) : px[i + ch - 1]))]++;
  }
  return out;
}
function clipEnds(hst: Uint32Array, frac = 0.001): [number, number] {
  let total = 0;
  for (const x of hst) total += x;
  const cut = total * frac;
  let lo = 0,
    hi = 255,
    s = 0;
  while (lo < 254 && (s += hst[lo]) <= cut) lo++;
  s = 0;
  while (hi > lo + 1 && (s += hst[hi]) <= cut) hi--;
  return [lo, hi];
}

/** Auto tone (each channel stretched), auto contrast (all channels together) or auto colour (also neutral midtones). */
export function autoLevels(src: HTMLCanvasElement, mode: "tone" | "contrast" | "color"): Adj {
  const a = defaultAdj("levels");
  if (mode === "contrast") {
    const hs = [1, 2, 3].map((c) => histogram(src, c));
    const all = new Uint32Array(256);
    for (const hh of hs) for (let i = 0; i < 256; i++) all[i] += hh[i];
    const [lo, hi] = clipEnds(all);
    a.lv![0] = [lo, 100, hi, 0, 255];
    return a;
  }
  const means: number[] = [];
  for (let c = 1; c <= 3; c++) {
    const hh = histogram(src, c);
    const [lo, hi] = clipEnds(hh);
    a.lv![c] = [lo, 100, hi, 0, 255];
    let s = 0,
      n = 0;
    for (let i = 0; i < 256; i++) {
      s += hh[i] * Math.min(1, Math.max(0, (i - lo) / Math.max(1, hi - lo)));
      n += hh[i];
    }
    means.push(n ? s / n : 0.5);
  }
  if (mode === "color") {
    const target = (means[0] + means[1] + means[2]) / 3;
    for (let c = 0; c < 3; c++) {
      const m = Math.min(0.98, Math.max(0.02, means[c]));
      const gm = Math.log(m) / Math.log(Math.min(0.98, Math.max(0.02, target)));
      a.lv![c + 1][1] = Math.round(Math.min(200, Math.max(50, gm * 100)));
    }
  }
  return a;
}

/** Image → Adjustments → Equalize: spreads the brightness levels evenly. */
export function equalize(src: HTMLCanvasElement): HTMLCanvasElement {
  const hs = [1, 2, 3].map((c) => histogram(src, c));
  const all = new Float64Array(256);
  for (const hh of hs) for (let i = 0; i < 256; i++) all[i] += hh[i];
  let total = 0;
  for (const x of all) total += x;
  const lut = new Float32Array(257);
  let s = 0;
  for (let i = 0; i < 256; i++) {
    s += all[i];
    lut[i] = total ? (s / total) * 255 : i;
  }
  lut[256] = lut[255];
  const deep = isDeep(src);
  const out = canvas(src.width, src.height, deep || deepMode());
  const px = readPx(src);
  // 16-bit values fall between the table's entries
  const map = (v: number) => {
    if (!deep) return lut[v];
    const x = Math.max(0, Math.min(255, v)),
      j = Math.floor(x);
    return lut[j] + (lut[j + 1] - lut[j]) * (x - j);
  };
  for (let i = 0; i < px.length; i += 4) {
    px[i] = map(px[i]);
    px[i + 1] = map(px[i + 1]);
    px[i + 2] = map(px[i + 2]);
  }
  writePx(out, px, src.width, src.height);
  return out;
}

/** Image → Adjustments → Shadows/Highlights: lifts dark areas and recovers bright ones (`radius`: how local). */
export function shadowsHighlights(src: HTMLCanvasElement, shadows: number, highlights: number, radius: number): HTMLCanvasElement {
  const { width: w, height: hh } = src;
  const blur = canvas(w, hh);
  const bg = ctx2d(blur);
  bg.filter = `grayscale(1) blur(${Math.max(0.5, radius)}px)`;
  bg.drawImage(src, 0, 0);
  bg.filter = "none";
  const L = bg.getImageData(0, 0, w, hh).data;
  const px = readPx(src);
  const s = shadows / 100,
    hl = highlights / 100;
  for (let i = 0; i < px.length; i += 4) {
    if (!px[i + 3]) continue;
    const l = L[i] / 255;
    const ws = (1 - l) * (1 - l),
      wh = l * l;
    for (let c = 0; c < 3; c++) {
      let x = px[i + c] / 255;
      x = x + s * ws * (1 - x) * 1.4 * Math.sqrt(x + 0.02);
      x = x - hl * wh * x * 0.9 * (1 - (1 - x) * 0.5);
      px[i + c] = x * 255;
    }
  }
  const out = canvas(w, hh, isDeep(src) || deepMode());
  writePx(out, px, w, hh);
  return out;
}

// ------------------------------------------------------------ the dialog

export interface AdjDialogOpts {
  title: string;
  adj: Adj;
  /** the pixels the histograms are drawn from */
  source: () => HTMLCanvasElement;
  onInput: (a: Adj) => void;
  onOk: (a: Adj) => void;
  onCancel: () => void;
}

/** A slider with a number box; `scale` divides the stored integer for display (100 → two decimals). */
export function slider(label: string, value: number, min: number, max: number, onInput: (v: number) => void, scale = 1): HTMLElement {
  const dec = Math.round(Math.log10(scale));
  const fmt = (x: number) => (x / scale).toFixed(dec);
  const out = h("input", { class: "inp sm pt-adjnum", type: "number", step: 1 / scale, value: fmt(value) }) as HTMLInputElement;
  const r = h("input", { type: "range", class: "pt-range", min, max, step: 1, value }) as HTMLInputElement;
  r.addEventListener("input", () => {
    out.value = fmt(+r.value);
    onInput(+r.value);
  });
  out.addEventListener("change", () => {
    const parsed = parseFloat(out.value);
    if (!Number.isFinite(parsed)) return;
    r.value = String(Math.min(max, Math.max(min, Math.round(parsed * scale))));
    out.value = fmt(+r.value);
    onInput(+r.value);
  });
  out.addEventListener("keydown", (e) => e.stopPropagation());
  return h("div", { class: "pt-adjrow" }, h("span", { class: "pt-adjlabel" }, label), r, out);
}
function check(label: string, on: boolean, set: (v: boolean) => void): HTMLElement {
  const c = h("input", { type: "checkbox", class: "chk", checked: on }) as HTMLInputElement;
  c.addEventListener("change", () => set(c.checked));
  return h("label", { class: "check-line" }, c, h("span", {}, label));
}
function swatch(get: () => string, set: (c: string) => void, label: string): HTMLElement {
  const b = h("button", { class: "pt-tswatch", title: label, style: `background:${get()}` });
  b.addEventListener("click", () => {
    const orig = get();
    openColorPicker({
      value: orig,
      title: label,
      anchor: b,
      onInput: (c) => ((b.style.background = c), set(c)),
      onDone: (c) => ((b.style.background = c), set(c)),
      onCancel: () => ((b.style.background = orig), set(orig)),
    });
  });
  return h("label", { class: "pt-adjrow" }, h("span", { class: "pt-adjlabel" }, label), b);
}

function drawHist(x: CanvasRenderingContext2D, hst: Uint32Array, w: number, hh: number, color = "rgba(200,200,200,0.35)") {
  let mx = 1;
  const sorted = [...hst].sort((a, b) => b - a);
  mx = Math.max(1, sorted[3] ?? sorted[0]);
  x.fillStyle = color;
  for (let i = 0; i < 256; i++) {
    const v = Math.min(1, hst[i] / mx);
    x.fillRect((i / 256) * w, hh - v * hh, w / 256 + 0.5, v * hh);
  }
}

const CH_LABELS = (): [string, string][] => [["0", "RGB"], ["1", t("adj.red")], ["2", t("adj.green")], ["3", t("adj.blue")]];

/** The curves graph: click adds a point, drag moves it, drag it out of the graph removes it. */
function curvesUI(a: Adj, source: HTMLCanvasElement, emit: () => void): HTMLElement {
  let ch = 0;
  const S = 256;
  const cv = canvas(S, S);
  cv.className = "pt-curves";
  const x = ctx2d(cv);
  const hists = [0, 1, 2, 3].map((c) => histogram(source, c));
  const io = h("span", { class: "pt-hint" }, "");
  const pts = () => a.cv![ch];
  const color = ["#ddd", "#ff5a4f", "#4fd16a", "#4f8dff"];
  const paint = () => {
    x.fillStyle = "#1b1b1b";
    x.fillRect(0, 0, S, S);
    drawHist(x, hists[ch], S, S);
    x.strokeStyle = "rgba(255,255,255,0.12)";
    x.lineWidth = 1;
    for (let i = 1; i < 4; i++) {
      x.beginPath();
      x.moveTo((i * S) / 4 + 0.5, 0);
      x.lineTo((i * S) / 4 + 0.5, S);
      x.moveTo(0, (i * S) / 4 + 0.5);
      x.lineTo(S, (i * S) / 4 + 0.5);
      x.stroke();
    }
    x.beginPath();
    x.moveTo(0, S);
    x.lineTo(S, 0);
    x.stroke();
    const lut = curveLut(pts());
    x.strokeStyle = color[ch];
    x.lineWidth = 1.6;
    x.beginPath();
    for (let i = 0; i < 256; i++) {
      const px = (i / 255) * (S - 1),
        py = S - 1 - (lut[i] / 255) * (S - 1);
      i ? x.lineTo(px, py) : x.moveTo(px, py);
    }
    x.stroke();
    for (const p of pts()) {
      x.fillStyle = "#fff";
      x.fillRect((p[0] / 255) * (S - 1) - 3, S - 1 - (p[1] / 255) * (S - 1) - 3, 6, 6);
    }
  };
  const toV = (e: PointerEvent): [number, number] => {
    const r = cv.getBoundingClientRect();
    return [((e.clientX - r.left) / r.width) * 255, (1 - (e.clientY - r.top) / r.height) * 255];
  };
  cv.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    const [vx, vy] = toV(e);
    const list = pts();
    let i = list.findIndex((p) => Math.abs(p[0] - vx) < 8 && Math.abs(p[1] - vy) < 10);
    if (i < 0) {
      list.push([clamp(Math.round(vx)), clamp(Math.round(vy))]);
      list.sort((p, q) => p[0] - q[0]);
      i = list.findIndex((p) => p[0] === clamp(Math.round(vx)));
    }
    const pt = list[i];
    cv.setPointerCapture(e.pointerId);
    let gone = false;
    const move = (ev: PointerEvent) => {
      const [mx, my] = toV(ev);
      const k = list.indexOf(pt);
      const lo = k > 0 ? list[k - 1][0] + 1 : 0,
        hi = k < list.length - 1 ? list[k + 1][0] - 1 : 255;
      const out = (mx < -25 || mx > 280 || my < -25 || my > 280) && list.length > 2;
      gone = out;
      pt[0] = clamp(Math.round(mx), lo, hi);
      pt[1] = clamp(Math.round(my));
      io.textContent = `${t("adj.input")}: ${pt[0]}  ${t("adj.output")}: ${pt[1]}`;
      if (out) list.splice(k, 1);
      else if (!list.includes(pt)) list.splice(k, 0, pt);
      paint();
      emit();
    };
    const up = () => {
      cv.removeEventListener("pointermove", move);
      cv.removeEventListener("pointerup", up);
      if (gone && list.includes(pt)) list.splice(list.indexOf(pt), 1);
      paint();
      emit();
    };
    cv.addEventListener("pointermove", move);
    cv.addEventListener("pointerup", up);
    paint();
    emit();
  });
  const chSel = select(CH_LABELS(), "0", (v) => ((ch = +v), paint()));
  const reset = h("button", { class: "btn btn-sm", onclick: () => ((a.cv![ch] = [[0, 0], [255, 255]]), paint(), emit()) }, t("ls.resetDefaults"));
  paint();
  return h("div", { class: "pt-curvesbox" }, h("div", { class: "pt-adjrow" }, field(t("adj.channel"), chSel), reset), cv, io, h("p", { class: "pt-hint" }, t("adj.curvesHint")));
}

function levelsUI(a: Adj, source: HTMLCanvasElement, emit: () => void, rebuild: () => void): HTMLElement {
  let ch = 0;
  const box = h("div", { class: "pt-levels" });
  const hists = [0, 1, 2, 3].map((c) => histogram(source, c));
  const build = () => {
    const l = a.lv![ch];
    const hc = canvas(256, 90);
    hc.className = "pt-lvhist";
    const hx = ctx2d(hc);
    hx.fillStyle = "#1b1b1b";
    hx.fillRect(0, 0, 256, 90);
    drawHist(hx, hists[ch], 256, 90, "rgba(220,220,220,0.8)");
    box.replaceChildren(
      h("div", { class: "pt-adjrow" }, field(t("adj.channel"), select(CH_LABELS(), String(ch), (v) => ((ch = +v), build()))), h("button", { class: "btn btn-sm", onclick: () => { Object.assign(a, { lv: autoLevels(source, "tone").lv }); rebuild(); emit(); } }, t("adj.auto"))),
      hc,
      slider(t("pt.adj.inBlack"), l[0], 0, 253, (v) => ((l[0] = Math.min(v, l[2] - 2)), emit())),
      slider(t("pt.adj.gamma"), l[1], 10, 999, (v) => ((l[1] = v), emit()), 100),
      slider(t("pt.adj.inWhite"), l[2], 2, 255, (v) => ((l[2] = Math.max(v, l[0] + 2)), emit())),
      slider(t("pt.adj.outBlack"), l[3], 0, 255, (v) => ((l[3] = v), emit())),
      slider(t("pt.adj.outWhite"), l[4], 0, 255, (v) => ((l[4] = v), emit())),
    );
  };
  build();
  return box;
}

/** The controls of one correction (also used by the Properties of an adjustment layer). */
export function adjControls(a: Adj, source: HTMLCanvasElement, emit: () => void): HTMLElement {
  const v = a.v;
  const box = h("div", { class: "pt-adjbox" });
  const S = (label: I18nKey, i: number, min: number, max: number, scale = 1) => slider(t(label), v[i], min, max, (x) => ((v[i] = x), emit()), scale);
  const rebuild = () => box.replaceChildren(...build());
  const build = (): HTMLElement[] => {
    switch (a.kind) {
      case "brightness":
        return [S("pt.adj.brightness", 0, -150, 150), S("pt.adj.contrast", 1, -50, 100)];
      case "levels":
        return [levelsUI(a, source, emit, rebuild)];
      case "curves":
        return [curvesUI(a, source, emit)];
      case "exposure":
        return [S("adj.exposure", 0, -500, 500, 100), S("adj.offset", 1, -500, 500, 1000), S("adj.gammaCorr", 2, 1, 999, 100)];
      case "vibrance":
        return [S("pt.adj.vibrance", 0, -100, 100), S("pt.adj.saturation", 1, -100, 100)];
      case "hsl":
        return [S("pt.adj.hue", 0, -180, 180), S("pt.adj.saturation", 1, -100, 100), S("pt.adj.lightness", 2, -100, 100), check(t("adj.colorize"), !!v[3], (x) => ((v[3] = x ? 1 : 0), emit()))];
      case "colorBalance": {
        let tone = 1;
        const rows = h("div", {});
        const make = () =>
          rows.replaceChildren(
            S("adj.cyanRed", tone * 3, -100, 100),
            S("adj.magentaGreen", tone * 3 + 1, -100, 100),
            S("adj.yellowBlue", tone * 3 + 2, -100, 100),
          );
        make();
        return [
          field(t("adj.tone"), select([["0", t("pt.range.shadows")], ["1", t("pt.range.midtones")], ["2", t("pt.range.highlights")]], "1", (x) => ((tone = +x), make()))),
          rows,
          check(t("adj.preserveLum"), !!v[9], (x) => ((v[9] = x ? 1 : 0), emit())),
        ];
      }
      case "bw":
        return [
          h("div", { class: "pt-adjrow" }, h("button", { class: "btn btn-sm", onclick: () => { v.splice(0, 6, 40, 60, 40, 60, 20, 80); rebuild(); emit(); } }, t("ls.resetDefaults"))),
          S("adj.reds", 0, -200, 300),
          S("adj.yellows", 1, -200, 300),
          S("adj.greens", 2, -200, 300),
          S("adj.cyans", 3, -200, 300),
          S("adj.blues", 4, -200, 300),
          S("adj.magentas", 5, -200, 300),
          check(t("adj.tint"), !!v[6], (x) => ((v[6] = x ? 1 : 0), emit())),
          S("pt.adj.hue", 7, 0, 360),
          S("pt.adj.saturation", 8, 0, 100),
        ];
      case "photoFilter":
        return [swatch(() => a.color ?? "#ec8a00", (c) => ((a.color = c), emit()), t("ls.color")), S("adj.density", 0, 1, 100), check(t("adj.preserveLum"), !!v[1], (x) => ((v[1] = x ? 1 : 0), emit()))];
      case "channelMixer": {
        let out = 0;
        const rows = h("div", {});
        const make = () =>
          rows.replaceChildren(
            S("adj.red", out * 3, -200, 200),
            S("adj.green", out * 3 + 1, -200, 200),
            S("adj.blue", out * 3 + 2, -200, 200),
            S("adj.constant", 9 + out, -200, 200),
          );
        make();
        return [
          field(t("adj.outChannel"), select([["0", t("adj.red")], ["1", t("adj.green")], ["2", t("adj.blue")]], "0", (x) => ((out = +x), make()))),
          rows,
          check(t("adj.mono"), !!v[12], (x) => ((v[12] = x ? 1 : 0), (out = 0), make(), emit())),
        ];
      }
      case "invert":
        return [h("p", { class: "pt-hint" }, t("adj.noSettings"))];
      case "posterize":
        return [S("pt.adj.levels", 0, 2, 255)];
      case "threshold": {
        const hc = canvas(256, 70);
        hc.className = "pt-lvhist";
        const hx = ctx2d(hc);
        hx.fillStyle = "#1b1b1b";
        hx.fillRect(0, 0, 256, 70);
        drawHist(hx, histogram(source, 0), 256, 70, "rgba(220,220,220,0.8)");
        return [hc, S("pt.adj.level", 0, 1, 255)];
      }
      case "gradientMap":
        return [gradEditor(a.grad ?? grad2("#000000", "#ffffff"), (g) => ((a.grad = g), emit())), check(t("pt.opt.reverse"), !!v[0], (x) => ((v[0] = x ? 1 : 0), emit()))];
      case "selectiveColor": {
        let range = 0;
        const rows = h("div", {});
        const names: I18nKey[] = ["adj.reds", "adj.yellows", "adj.greens", "adj.cyans", "adj.blues", "adj.magentas", "adj.whites", "adj.neutrals", "adj.blacks"];
        const make = () =>
          rows.replaceChildren(
            S("adj.cyan", range * 4, -100, 100),
            S("adj.magenta", range * 4 + 1, -100, 100),
            S("adj.yellow", range * 4 + 2, -100, 100),
            S("adj.black", range * 4 + 3, -100, 100),
          );
        make();
        return [
          field(t("adj.colors"), select(names.map((k, i) => [String(i), t(k)]), "0", (x) => ((range = +x), make()))),
          rows,
          field(t("adj.method"), select([["1", t("adj.relative")], ["0", t("adj.absolute")]], String(v[36]), (x) => ((v[36] = +x), emit()))),
        ];
      }
    }
  };
  rebuild();
  return box;
}

/** A correction's dialog: live preview while it is open; OK keeps it, Cancel puts things back. */
export function adjDialog(o: AdjDialogOpts) {
  const a: Adj = JSON.parse(JSON.stringify(fullAdj(o.adj)));
  let raf = 0;
  let ok = false;
  const emit = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      o.onInput(JSON.parse(JSON.stringify(a)));
    });
  };
  const dl = dialog(
    o.title,
    adjControls(a, o.source(), emit),
    [
      h("button", { class: "btn", onclick: () => dl.close() }, t("dlg.cancel")),
      h(
        "button",
        {
          class: "btn primary",
          onclick: () => {
            ok = true;
            cancelAnimationFrame(raf);
            dl.close();
            o.onOk(JSON.parse(JSON.stringify(a)));
          },
        },
        t("dlg.ok"),
      ),
    ],
    () => {
      cancelAnimationFrame(raf);
      if (!ok) o.onCancel();
    },
  );
  dl.el.classList.add("pt-fxdialog", "pt-adjdlg");
  dragByHeader(dl.el);
  o.onInput(JSON.parse(JSON.stringify(a)));
}
