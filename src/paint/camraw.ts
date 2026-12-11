// Camera Raw: develops camera raw files (and, as Filter → Camera Raw Filter, any layer).
// The picture stays scene-linear (sRGB primaries, 1.0 = diffuse white, two stops above it kept) until the tone curve:
//   white balance, exposure, lens corrections → local tone (highlights, shadows, clarity), dehaze →
//   whites and blacks, the base curve, contrast → vibrance, saturation → noise reduction, sharpening.
// The dialog develops a reduced copy for its preview; OK develops the full picture with the same settings.
import { t, type I18nKey } from "../i18n";
import { api } from "../backend";
import { h } from "../ui";
import { canvas, ctx2d, readPx, writePx, type Px } from "./doc";
import { slider } from "./adjust";
import { workspace } from "./warps";

/** Linear RGB, interleaved, `one` steps per 1.0. */
export interface RawPic {
  w: number;
  h: number;
  one: number;
  data: Uint16Array;
  info: RawInfo;
}
export interface RawInfo {
  make?: string;
  model?: string;
  lens?: string | null;
  iso?: number | null;
  exposure?: number | null;
  fnumber?: number | null;
  focal?: number | null;
  date?: string | null;
}

export const RAW_EXT = ["dng", "cr2", "cr3", "crw", "nef", "nrw", "arw", "srw", "raf", "orf", "rw2", "rwl", "pef", "erf", "kdc", "dcr", "mos", "mrw", "3fr", "fff", "iiq", "x3f", "srf", "sr2"];
export const isRaw = (p: string) => new RegExp(`\\.(${RAW_EXT.join("|")})$`, "i").test(p);

export async function decodeRaw(path: string): Promise<RawPic> {
  const buf = await api.decodeRaw(path);
  const b = new Uint8Array(buf);
  if (String.fromCharCode(...b.subarray(0, 4)) !== "NVRW") throw new Error("not a decoded raw");
  const len = new DataView(buf).getUint32(4, true);
  const info = JSON.parse(new TextDecoder().decode(b.subarray(8, 8 + len)));
  const data = new Uint16Array(buf, 8 + len, info.w * info.h * 3);
  return { w: info.w, h: info.h, one: info.one, data, info };
}

/** A layer as a picture for the Camera Raw Filter (sRGB decoded to linear). Transparent pixels keep their colour. */
export function picOfCanvas(c: HTMLCanvasElement): RawPic {
  const px = readPx(c);
  const one = 16384;
  const n = c.width * c.height;
  const data = new Uint16Array(n * 3);
  if (px instanceof Float32Array) {
    // a 16-bit layer: every value decoded on its own
    for (let i = 0; i < n * 3; i++) data[i] = Math.round(toLin(px[(i / 3) * 4 + (i % 3)] / 255) * one);
  } else {
    const lut = new Uint16Array(256);
    for (let i = 0; i < 256; i++) lut[i] = Math.round(toLin(i / 255) * one);
    for (let i = 0; i < n; i++) {
      data[i * 3] = lut[px[i * 4]];
      data[i * 3 + 1] = lut[px[i * 4 + 1]];
      data[i * 3 + 2] = lut[px[i * 4 + 2]];
    }
  }
  return { w: c.width, h: c.height, one, data, info: {} };
}

// ------------------------------------------------------------ settings

export interface CrParams {
  temp: number; // -100…100, relative to as shot
  tint: number;
  exposure: number; // stops ×100
  contrast: number; // -100…100 from here on
  highlights: number;
  shadows: number;
  whites: number;
  blacks: number;
  clarity: number;
  dehaze: number;
  vibrance: number;
  saturation: number;
  sharpen: number; // 0…150
  sharpRadius: number; // ×10, 5…30
  sharpMask: number; // 0…100
  nrLuma: number; // 0…100
  nrColor: number; // 0…100
  distortion: number; // -100…100
  vignette: number; // -100…100
  caRed: number; // -100…100
  caBlue: number;
}
export const CR_DEFAULT: CrParams = {
  temp: 0,
  tint: 0,
  exposure: 0,
  contrast: 0,
  highlights: 0,
  shadows: 0,
  whites: 0,
  blacks: 0,
  clarity: 0,
  dehaze: 0,
  vibrance: 0,
  saturation: 0,
  sharpen: 0,
  sharpRadius: 10,
  sharpMask: 0,
  nrLuma: 0,
  nrColor: 0,
  distortion: 0,
  vignette: 0,
  caRed: 0,
  caBlue: 0,
};
/** A raw file starts with some sharpening and colour noise reduction, as raw developers do. */
export const CR_RAW_DEFAULT: CrParams = { ...CR_DEFAULT, sharpen: 40, nrColor: 25 };

// ------------------------------------------------------------ helpers

const toLin = (v: number) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
const toSrgb = (v: number) => (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055);
const smooth = (a: number, b: number, x: number) => {
  const u = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return u * u * (3 - 2 * u);
};

type F32 = Float32Array<ArrayBuffer>;
/** A box blur of a plane, `r` pixels each side (edges repeat); three of them make a near-gaussian. */
function box(src: F32, w: number, h: number, r: number): F32 {
  r = Math.max(0, Math.round(r));
  if (!r) return src.slice();
  r = Math.min(r, Math.max(w, h));
  const tmp = new Float32Array(src.length);
  const out = new Float32Array(src.length);
  const k = 1 / (2 * r + 1);
  // rows: a running sum, with the edge pixel standing in beyond the ends
  for (let y = 0; y < h; y++) {
    const o = y * w;
    const first = src[o],
      last = src[o + w - 1];
    let acc = first * (r + 1);
    for (let i = 1; i <= r; i++) acc += i < w ? src[o + i] : last;
    for (let x = 0; x < w; x++) {
      tmp[o + x] = acc * k;
      const add = x + r + 1 < w ? src[o + x + r + 1] : last;
      const sub = x - r >= 0 ? src[o + x - r] : first;
      acc += add - sub;
    }
  }
  // columns: all of them at once, row after row (keeps to memory order)
  const acc = new Float32Array(w);
  for (let x = 0; x < w; x++) acc[x] = tmp[x] * (r + 1);
  for (let i = 1; i <= r; i++) {
    const o = Math.min(h - 1, i) * w;
    for (let x = 0; x < w; x++) acc[x] += tmp[o + x];
  }
  for (let y = 0; y < h; y++) {
    const o = y * w;
    const ao = (y + r + 1 < h ? y + r + 1 : h - 1) * w;
    const so = (y - r >= 0 ? y - r : 0) * w;
    for (let x = 0; x < w; x++) {
      out[o + x] = acc[x] * k;
      acc[x] += tmp[ao + x] - tmp[so + x];
    }
  }
    return out;
}
const gauss = (src: F32, w: number, h: number, sigma: number): F32 => {
  // three box passes with the width that matches the sigma
  const r = Math.max(0, Math.round((Math.sqrt((12 * sigma * sigma) / 3 + 1) - 1) / 2));
  if (!r) return src.slice();
  return box(box(box(src, w, h, r), w, h, r), w, h, r);
};

const EXP = new Float32Array(4097);
for (let i = 0; i <= 4096; i++) EXP[i] = Math.pow(2, (i / 4096) * 16 - 8);
/** 2^x for -8…8, from a table */
const exp2 = (x: number) => {
  const f = Math.min(4096, Math.max(0, ((x + 8) / 16) * 4096));
  const i = f | 0;
  return i >= 4096 ? EXP[4096] : EXP[i] + (EXP[i + 1] - EXP[i]) * (f - i);
};

/** A smaller copy (area average) that fits `max` pixels on its long side. */
export function shrinkPic(p: RawPic, max: number): RawPic {
  const f = Math.max(1, Math.ceil(Math.max(p.w, p.h) / max));
  if (f === 1) return p;
  const w = Math.floor(p.w / f),
    h = Math.floor(p.h / f);
  const data = new Uint16Array(w * h * 3);
  const area = f * f;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let r = 0,
        g = 0,
        b = 0;
      for (let j = 0; j < f; j++) {
        let s = ((y * f + j) * p.w + x * f) * 3;
        for (let i = 0; i < f; i++, s += 3) {
          r += p.data[s];
          g += p.data[s + 1];
          b += p.data[s + 2];
        }
      }
      const o = (y * w + x) * 3;
      data[o] = r / area;
      data[o + 1] = g / area;
      data[o + 2] = b / area;
    }
  return { ...p, w, h, data };
}

/** White balance multipliers (relative to as shot, green keeps its level on average). */
export function wbGains(temp: number, tint: number): [number, number, number] {
  const t = (temp / 100) * 1.5,
    g = Math.pow(2, -tint / 100);
  const r = Math.pow(2, t),
    b = Math.pow(2, -t);
  const norm = 3 / (r + g + b);
  return [r * norm, g * norm, b * norm];
}
/** Temperature and tint that make the colour (linear, as shot) grey. */
export function wbFrom(r: number, g: number, b: number): { temp: number; tint: number } {
  if (r <= 0 || g <= 0 || b <= 0) return { temp: 0, tint: 0 };
  const tt = Math.log2(b / r) / 2;
  const mg = (r * Math.pow(2, tt)) / g;
  const clamp = (v: number) => Math.round(Math.min(100, Math.max(-100, v)));
  return { temp: clamp((tt / 1.5) * 100), tint: clamp(-Math.log2(mg) * 100) };
}

// ------------------------------------------------------------ develop

/** Large-scale maps (blurred log luminance, blurred dark channel), made from a small copy and read at any size. */
interface Guides {
  w: number;
  h: number;
  wide: F32 | null;
  mid: F32 | null;
  dark: F32 | null;
  air: number;
}
const MID_GREY = Math.log2(0.18);

/** Step 1: white balance, exposure, lens corrections, for rows y0…y1 of `p`. */
function linear(p: RawPic, s: CrParams, base: boolean, y0: number, y1: number, R: F32, G: F32, B: F32) {
  const { w, h } = p;
  const inv = 1 / p.one;
  const [wr, wg, wb] = wbGains(s.temp, s.tint);
  const ev = Math.pow(2, s.exposure / 100) * (base ? 1.25 : 1); // raw files: the baseline exposure of camera renderings
  const cx = (w - 1) / 2,
    cy = (h - 1) / 2;
  const rn2 = 1 / (cx * cx + cy * cy);
  const kd = (s.distortion / 100) * 0.12;
  // the corners must stay inside the picture: shrink the lookup when they would leave it
  const fit = kd > 0 ? 1 / (1 + kd) : 1;
  const kr = 1 + (s.caRed / 100) * 0.003,
    kb = 1 + (s.caBlue / 100) * 0.003;
  const kv = (s.vignette / 100) * 1.5;
  const geo = kd !== 0 || s.caRed !== 0 || s.caBlue !== 0;
  const D = p.data;
  const sample = (x: number, y: number, c: number) => {
    x = x < 0 ? 0 : x > w - 1 ? w - 1 : x;
    y = y < 0 ? 0 : y > h - 1 ? h - 1 : y;
    const xa = x | 0,
      ya = y | 0;
    const xb = xa + 1 < w ? xa + 1 : xa,
      yb = ya + 1 < h ? ya + 1 : ya;
    const ax = x - xa,
      ay = y - ya;
    const a = D[(ya * w + xa) * 3 + c] * (1 - ax) + D[(ya * w + xb) * 3 + c] * ax;
    const b = D[(yb * w + xa) * 3 + c] * (1 - ax) + D[(yb * w + xb) * 3 + c] * ax;
    return a * (1 - ay) + b * ay;
  };
  const kR = inv * ev * wr,
    kG = inv * ev * wg,
    kB = inv * ev * wb;
  for (let y = y0, o = 0; y < y1; y++) {
    const dy = y - cy;
    for (let x = 0; x < w; x++, o++) {
      const dx = x - cx;
      const r2 = (dx * dx + dy * dy) * rn2;
      let r: number, g: number, b: number;
      if (geo) {
        const m = (1 + kd * r2) * fit;
        g = sample(cx + dx * m, cy + dy * m, 1);
        r = sample(cx + dx * m * kr, cy + dy * m * kr, 0);
        b = sample(cx + dx * m * kb, cy + dy * m * kb, 2);
      } else {
        const i = (y * w + x) * 3;
        r = D[i];
        g = D[i + 1];
        b = D[i + 2];
      }
      const v = kv ? Math.max(0, 1 + kv * r2 * r2) : 1;
      R[o] = r * kR * v;
      G[o] = g * kG * v;
      B[o] = b * kB * v;
    }
  }
}

/** The maps for local tone and dehaze, from a copy at most 800 pixels across. */
function guidesFor(p: RawPic, s: CrParams, base: boolean): Guides {
  const need = !!(s.highlights || s.shadows || s.clarity || s.dehaze);
  const sm = need ? shrinkPic(p, 800) : p;
  const g: Guides = { w: sm.w, h: sm.h, wide: null, mid: null, dark: null, air: 1 };
  if (!need) return g;
  const n = sm.w * sm.h;
  const R = new Float32Array(n),
    G = new Float32Array(n),
    B = new Float32Array(n);
  linear(sm, s, base, 0, sm.h, R, G, B);
  // radii as parts of the picture's diagonal
  const diag = Math.hypot(sm.w, sm.h);
  if (s.highlights || s.shadows || s.clarity) {
    const L = new Float32Array(n);
    for (let i = 0; i < n; i++) L[i] = Math.log2(Math.max(1e-5, 0.2126 * R[i] + 0.7152 * G[i] + 0.0722 * B[i]));
    if (s.highlights || s.shadows) g.wide = gauss(L, sm.w, sm.h, diag * 0.02);
    if (s.clarity) g.mid = gauss(L, sm.w, sm.h, diag * 0.006);
  }
  if (s.dehaze) {
    const dark = new Float32Array(n);
    for (let i = 0; i < n; i++) dark[i] = Math.min(R[i], G[i], B[i]);
    const db = gauss(dark, sm.w, sm.h, diag * 0.01);
    let air = 0;
    for (let i = 0; i < n; i++) air = Math.max(air, db[i]);
    g.dark = db;
    g.air = Math.max(0.05, Math.min(1.5, air));
  }
  return g;
}

/** A guide map read for rows y0…y1 of a W × H picture (bilinear). */
function upsample(m: F32, gw: number, gh: number, W: number, H: number, y0: number, y1: number): F32 {
  const out = new Float32Array(W * (y1 - y0));
  const x0s = new Int32Array(W),
    x1s = new Int32Array(W),
    axs = new Float32Array(W);
  for (let x = 0; x < W; x++) {
    const fx = Math.min(gw - 1, Math.max(0, ((x + 0.5) * gw) / W - 0.5));
    x0s[x] = fx | 0;
    x1s[x] = Math.min(gw - 1, x0s[x] + 1);
    axs[x] = fx - x0s[x];
  }
  for (let y = y0, o = 0; y < y1; y++) {
    const fy = Math.min(gh - 1, Math.max(0, ((y + 0.5) * gh) / H - 0.5));
    const ya = fy | 0,
      yb = Math.min(gh - 1, ya + 1),
      ay = fy - ya;
    const r0 = ya * gw,
      r1 = yb * gw;
    for (let x = 0; x < W; x++, o++) {
      const ax = axs[x];
      const top = m[r0 + x0s[x]] + (m[r0 + x1s[x]] - m[r0 + x0s[x]]) * ax;
      const bot = m[r1 + x0s[x]] + (m[r1 + x1s[x]] - m[r1 + x0s[x]]) * ax;
      out[o] = top + (bot - top) * ay;
    }
  }
  return out;
}

/** Step 2: highlights, shadows, clarity and dehaze, for rows y0…y1. */
function local(s: CrParams, gd: Guides, W: number, H: number, y0: number, y1: number, R: F32, G: F32, B: F32) {
  const n = W * (y1 - y0);
  const wide = gd.wide && upsample(gd.wide, gd.w, gd.h, W, H, y0, y1);
  const mid = gd.mid && upsample(gd.mid, gd.w, gd.h, W, H, y0, y1);
  if (wide || mid) {
    const hs = (s.highlights / 100) * 1.6,
      ss = (s.shadows / 100) * 1.8,
      cl = (s.clarity / 100) * 0.7;
    for (let i = 0; i < n; i++) {
      let d = 0;
      if (wide) {
        const u = wide[i] - MID_GREY;
        d = hs * smooth(-0.5, 2.5, u) + ss * smooth(0.5, -4.5, u);
      }
      if (mid) {
        const m = mid[i];
        const L = Math.log2(Math.max(1e-5, 0.2126 * R[i] + 0.7152 * G[i] + 0.0722 * B[i]));
        d += cl * Math.max(-1.5, Math.min(1.5, L - m)) * (1 - smooth(1.5, 4, Math.abs(m - MID_GREY)));
      }
      if (d) {
        const k = exp2(d);
        R[i] *= k;
        G[i] *= k;
        B[i] *= k;
      }
    }
  }
  if (gd.dark) {
    // dehaze: the haze from the blurred dark channel, the air light from the brightest surroundings
    const db = upsample(gd.dark, gd.w, gd.h, W, H, y0, y1);
    const air = gd.air,
      d = s.dehaze / 100;
    for (let i = 0; i < n; i++) {
      if (d > 0) {
        const tr = Math.max(0.2, 1 - 0.9 * d * Math.min(1, db[i] / air));
        R[i] = Math.max(0, (R[i] - air) / tr + air);
        G[i] = Math.max(0, (G[i] - air) / tr + air);
        B[i] = Math.max(0, (B[i] - air) / tr + air);
      } else {
        const m = -d * 0.6;
        R[i] += (air - R[i]) * m;
        G[i] += (air - G[i]) * m;
        B[i] += (air - B[i]) * m;
      }
    }
  }
}

const TONE_N = 16384,
  TONE_TOP = 4; // the table covers 0…4 (two stops above white)
/** Blacks, whites, the base curve and contrast, as one table of the linear value. */
function toneTable(s: CrParams, base: boolean): F32 {
  const lut = new Float32Array(TONE_N + 2);
  const bo = (-s.blacks / 100) * 0.02;
  const wp = 4 * Math.pow(2, (-s.whites / 100) * 1.5);
  const wmul = Math.pow(2, (s.whites / 100) * 0.5);
  const c = s.contrast / 100;
  const gamma = 1 + c * (c > 0 ? 0.9 : 0.6);
  const midG = toSrgb(base ? (0.225 * (1 + 0.225 / 16)) / 1.225 : 0.18);
  for (let k = 0; k <= TONE_N; k++) {
    let v = (k / TONE_N) * TONE_TOP;
    v = Math.max(0, (v - bo) / (1 - bo));
    // raw files: a highlight roll-off (extended Reinhard, the white point wp lands on 1)
    v = base ? (v * (1 + v / (wp * wp))) / (1 + v) : v * wmul;
    let g = toSrgb(Math.min(1, Math.max(0, v)));
    if (c) g = g < midG ? midG * Math.pow(g / midG, gamma) : 1 - (1 - midG) * Math.pow((1 - g) / (1 - midG), gamma);
    lut[k] = g;
  }
  lut[TONE_N + 1] = lut[TONE_N];
  return lut;
}

/** Step 3: tones, then vibrance and saturation; the planes come out display-encoded (0…1). */
function tones(s: CrParams, lut: F32, n: number, R: F32, G: F32, B: F32) {
  const vib = s.vibrance / 100,
    sat = s.saturation / 100;
  const K = TONE_N / TONE_TOP;
  for (let i = 0; i < n; i++) {
    let f = R[i] * K;
    f = f < 0 ? 0 : f > TONE_N ? TONE_N : f;
    let j = f | 0;
    let r = lut[j] + (lut[j + 1] - lut[j]) * (f - j);
    f = G[i] * K;
    f = f < 0 ? 0 : f > TONE_N ? TONE_N : f;
    j = f | 0;
    let g = lut[j] + (lut[j + 1] - lut[j]) * (f - j);
    f = B[i] * K;
    f = f < 0 ? 0 : f > TONE_N ? TONE_N : f;
    j = f | 0;
    let b = lut[j] + (lut[j + 1] - lut[j]) * (f - j);
    if (vib || sat) {
      const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const cs = Math.max(r, g, b) - Math.min(r, g, b);
      // vibrance favours the dull colours and spares skin (red above green above blue)
      const skin = r > g && g > b ? 0.5 : 1;
      const k = Math.max(0, 1 + sat + vib * (1 - Math.min(1, cs * 1.6)) * (vib > 0 ? skin : 1));
      r = l + (r - l) * k;
      g = l + (g - l) * k;
      b = l + (b - l) * k;
    }
    R[i] = r;
    G[i] = g;
    B[i] = b;
  }
}

/** How far the detail step reads around a pixel (the strips' overlap). */
function detailReach(s: CrParams, scale: number): number {
  let m = 2;
  if (s.nrColor) m += Math.ceil((0.5 + (s.nrColor / 100) * 5) * scale * 2 * 3) + 3;
  if (s.nrLuma) m += 2 * Math.max(1, Math.round((1 + (s.nrLuma / 100) * 3) * scale)) + 2;
  if (s.sharpen) m += Math.ceil((s.sharpRadius / 10) * Math.max(0.35, scale) * 3) + 3;
  return m;
}

/** Step 4: noise reduction and sharpening, on luminance and two colour differences. */
function detail(s: CrParams, scale: number, w: number, h: number, R: F32, G: F32, B: F32) {
  if (!s.nrLuma && !s.nrColor && !s.sharpen) return;
  const n = w * h;
  let Y: F32 = new Float32Array(n);
  let cb: F32 = new Float32Array(n),
    cr: F32 = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    Y[i] = 0.2126 * R[i] + 0.7152 * G[i] + 0.0722 * B[i];
    cb[i] = B[i] - Y[i];
    cr[i] = R[i] - Y[i];
  }
  if (s.nrColor) {
    const sg = (0.5 + (s.nrColor / 100) * 5) * scale * 2;
    cb = gauss(cb, w, h, sg);
    cr = gauss(cr, w, h, sg);
  }
  if (s.nrLuma) {
    // a guided filter of the luminance by itself: flat areas are smoothed, edges kept
    const a = s.nrLuma / 100;
    const r = Math.max(1, Math.round((1 + a * 3) * scale));
    const eps = Math.pow(0.004 + a * 0.03, 2);
    const II = new Float32Array(n);
    for (let i = 0; i < n; i++) II[i] = Y[i] * Y[i];
    const mI = box(Y, w, h, r),
      mII = box(II, w, h, r);
    for (let i = 0; i < n; i++) {
      const v = mII[i] - mI[i] * mI[i];
      const A = v / (v + eps);
      mII[i] = A;
      mI[i] = mI[i] - A * mI[i];
    }
    const mA = box(mII, w, h, r),
      mB = box(mI, w, h, r);
    for (let i = 0; i < n; i++) mA[i] = mA[i] * Y[i] + mB[i];
    Y = mA;
  }
  if (s.sharpen) {
    const amt = (s.sharpen / 100) * 1.2;
    const bl = gauss(Y, w, h, (s.sharpRadius / 10) * Math.max(0.35, scale));
    const mask = s.sharpMask / 100;
    const out = new Float32Array(n);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        let k = amt;
        if (mask) {
          // masking: only where the picture has edges
          const gx = Y[y * w + Math.min(w - 1, x + 1)] - Y[y * w + Math.max(0, x - 1)];
          const gy = Y[Math.min(h - 1, y + 1) * w + x] - Y[Math.max(0, y - 1) * w + x];
          k *= smooth(mask * 0.05, mask * 0.15 + 0.001, Math.hypot(gx, gy));
        }
        out[i] = Y[i] + (Y[i] - bl[i]) * k;
      }
    Y = out;
  }
  for (let i = 0; i < n; i++) {
    R[i] = Y[i] + cr[i];
    B[i] = Y[i] + cb[i];
    G[i] = (Y[i] - 0.2126 * R[i] - 0.0722 * B[i]) / 0.7152;
  }
}

/**
 * Develops `p` into RGBA. `scale` is the picture's size against the full one (radii follow it),
 * `base` puts a camera's tone curve on (raw files); without it the picture keeps its tones at zero settings.
 * The picture goes through in strips of rows, with an overlap for the detail step.
 */
export function develop(p: RawPic, s: CrParams, base: boolean, scale = 1, alpha?: Px): Uint8ClampedArray<ArrayBuffer> {
  return developPx(p, s, base, scale, alpha, false) as Uint8ClampedArray<ArrayBuffer>;
}
/** `develop`, into 16-bit numbers (0..255 with fractions, see `readPx`) when `deep`. */
function developPx(p: RawPic, s: CrParams, base: boolean, scale: number, alpha: Px | undefined, deep: boolean): Px {
  const { w: W, h: H } = p;
  const out = deep ? new Float32Array(W * H * 4) : new Uint8ClampedArray(W * H * 4);
  const half = deep ? 0 : 0.5;
  const gd = guidesFor(p, s, base);
  const lut = toneTable(s, base);
  const reach = detailReach(s, scale);
  const strip = Math.max(64, Math.floor(2_000_000 / W));
  for (let y0 = 0; y0 < H; y0 += strip) {
    const y1 = Math.min(H, y0 + strip);
    const a = Math.max(0, y0 - reach),
      b = Math.min(H, y1 + reach);
    const n = W * (b - a);
    const R = new Float32Array(n),
      G = new Float32Array(n),
      B = new Float32Array(n);
    linear(p, s, base, a, b, R, G, B);
    local(s, gd, W, H, a, b, R, G, B);
    tones(s, lut, n, R, G, B);
    detail(s, scale, W, b - a, R, G, B);
    for (let y = y0; y < y1; y++) {
      const so = (y - a) * W,
        oo = y * W;
      for (let x = 0; x < W; x++) {
        const i = so + x,
          o = (oo + x) * 4;
        out[o] = R[i] * 255 + half;
        out[o + 1] = G[i] * 255 + half;
        out[o + 2] = B[i] * 255 + half;
        out[o + 3] = alpha ? alpha[o + 3] : 255;
      }
    }
  }
  return out;
}

/** The developed picture as a canvas: 16-bit when `deep`. */
export function developCanvas(p: RawPic, s: CrParams, base: boolean, alpha?: Px, deep = false): HTMLCanvasElement {
  const c = canvas(p.w, p.h, deep);
  writePx(c, developPx(p, s, base, 1, alpha, deep), p.w, p.h);
  return c;
}

/** Exposure, whites and blacks from the picture's luminance spread. */
export function autoTone(p: RawPic, base: boolean): Partial<CrParams> {
  const small = shrinkPic(p, 400);
  const ys: number[] = [];
  for (let i = 0; i < small.w * small.h; i++) {
    const o = i * 3;
    ys.push((0.2126 * small.data[o] + 0.7152 * small.data[o + 1] + 0.0722 * small.data[o + 2]) / p.one);
  }
  ys.sort((a, b) => a - b);
  const at = (q: number) => ys[Math.min(ys.length - 1, Math.floor(q * ys.length))] || 1e-4;
  const med = Math.max(1e-4, at(0.5));
  const exposure = Math.round(Math.min(3, Math.max(-3, Math.log2((base ? 0.14 : 0.18) / med))) * 100);
  const k = Math.pow(2, exposure / 100);
  const hi = at(0.995) * k,
    lo = at(0.005) * k;
  const clamp = (v: number) => Math.round(Math.min(100, Math.max(-100, v)));
  return {
    exposure,
    // a bright scene gets its highlights brought down, a dark one its shadows lifted
    highlights: clamp(hi > 2 ? -40 - (hi - 2) * 10 : hi > 1 ? -20 : 0),
    shadows: clamp(lo < 0.002 ? 30 : lo < 0.01 ? 15 : 0),
    whites: clamp(hi < 0.7 ? (0.7 - hi) * 80 : 0),
    blacks: clamp(lo > 0.02 ? -20 : 0),
  };
}

// ------------------------------------------------------------ the dialog

type Group = { title: I18nKey; rows: [keyof CrParams, I18nKey, number, number, number?][] };
const GROUPS: Group[] = [
  {
    title: "cr.wb",
    rows: [
      ["temp", "cr.temp", -100, 100],
      ["tint", "cr.tint", -100, 100],
    ],
  },
  {
    title: "cr.tone",
    rows: [
      ["exposure", "cr.exposure", -500, 500, 100],
      ["contrast", "cr.contrast", -100, 100],
      ["highlights", "cr.highlights", -100, 100],
      ["shadows", "cr.shadows", -100, 100],
      ["whites", "cr.whites", -100, 100],
      ["blacks", "cr.blacks", -100, 100],
    ],
  },
  {
    title: "cr.presence",
    rows: [
      ["clarity", "cr.clarity", -100, 100],
      ["dehaze", "cr.dehaze", -100, 100],
      ["vibrance", "cr.vibrance", -100, 100],
      ["saturation", "cr.saturation", -100, 100],
    ],
  },
  {
    title: "cr.detail",
    rows: [
      ["sharpen", "cr.sharpen", 0, 150],
      ["sharpRadius", "cr.radius", 5, 30, 10],
      ["sharpMask", "cr.masking", 0, 100],
      ["nrLuma", "cr.nrLuma", 0, 100],
      ["nrColor", "cr.nrColor", 0, 100],
    ],
  },
  {
    title: "cr.optics",
    rows: [
      ["distortion", "cr.distortion", -100, 100],
      ["vignette", "cr.vignette", -100, 100],
      ["caRed", "cr.caRed", -100, 100],
      ["caBlue", "cr.caBlue", -100, 100],
    ],
  },
];

let lastRaw: CrParams | null = null;

/**
 * The Camera Raw window. `base` for raw files (a camera's tone curve). OK hands back the settings;
 * the caller develops the full picture with them.
 */
export function cameraRawDialog(pic: RawPic, title: string, base: boolean, onOk: (s: CrParams) => void) {
  const fresh = base ? CR_RAW_DEFAULT : CR_DEFAULT;
  let s: CrParams = { ...fresh };
  const prev = shrinkPic(pic, Math.min(2000, Math.max(900, Math.round(Math.max(screen.width, screen.height) * 0.8))));
  const scale = prev.w / pic.w;
  // while a slider moves: a quarter of the preview's pixels, then the whole preview once it rests
  const draft = shrinkPic(prev, Math.max(400, Math.round(Math.max(prev.w, prev.h) / 2)));
  const draftView = canvas(draft.w, draft.h);
  let drafting = false,
    idle = 0;
  const view = canvas(prev.w, prev.h);
  const before = canvas(prev.w, prev.h);
  let showBefore = false,
    picking = false;
  ctx2d(before).putImageData(new ImageData(develop(prev, fresh, base, scale), prev.w, prev.h), 0, 0);
  const hist = h("canvas", { class: "cr-hist", width: 256, height: 90 }) as HTMLCanvasElement;
  let queued = 0;
  const render = () => {
    queued = 0;
    drafting = false;
    const px = develop(prev, s, base, scale);
    ctx2d(view).putImageData(new ImageData(px, prev.w, prev.h), 0, 0);
    drawHist(hist, px);
    sp.repaint();
  };
  const renderDraft = () => {
    queued = 0;
    drafting = true;
    const px = develop(draft, s, base, scale * (draft.w / prev.w));
    ctx2d(draftView).putImageData(new ImageData(px, draft.w, draft.h), 0, 0);
    drawHist(hist, px);
    sp.repaint();
  };
  const update = () => {
    if (!queued) queued = requestAnimationFrame(renderDraft);
    clearTimeout(idle);
    idle = window.setTimeout(() => {
      cancelAnimationFrame(queued);
      render();
    }, 250);
  };

  const sliders = new Map<keyof CrParams, HTMLElement>();
  const groups = h("div", { class: "cr-groups" });
  const build = () => {
    groups.replaceChildren();
    for (const g of GROUPS) {
      const body = h("div", { class: "cr-group" });
      for (const [key, label, min, max, sc] of g.rows) {
        const row = slider(t(label), s[key], min, max, (v) => ((s[key] = v), update()), sc ?? 1);
        // double-click a slider: back to its starting value
        row.addEventListener("dblclick", () => {
          s[key] = fresh[key];
          build();
          update();
        });
        sliders.set(key, row);
        body.append(row);
      }
      groups.append(h("div", { class: "cr-ghead" }, t(g.title)), body);
    }
  };
  build();

  const inf = pic.info;
  const meta: string[] = [];
  if (inf.make || inf.model) meta.push([inf.make, inf.model].filter(Boolean).join(" "));
  if (inf.lens) meta.push(inf.lens);
  const ex: string[] = [];
  if (inf.iso) ex.push(`ISO ${inf.iso}`);
  if (inf.exposure) ex.push(inf.exposure < 1 ? `1/${Math.round(1 / inf.exposure)} s` : `${inf.exposure.toFixed(1)} s`);
  if (inf.fnumber) ex.push(`f/${inf.fnumber.toFixed(1)}`);
  if (inf.focal) ex.push(`${Math.round(inf.focal)} mm`);
  if (ex.length) meta.push(ex.join("  "));
  meta.push(`${pic.w} × ${pic.h}`);

  const pickBtn = h("button", { class: "btn sm", title: t("cr.pickTip") }, t("cr.pick")) as HTMLButtonElement;
  pickBtn.addEventListener("click", () => {
    picking = !picking;
    pickBtn.classList.toggle("primary", picking);
    sp.view.style.cursor = picking ? "crosshair" : "";
  });
  const beforeBtn = h("button", { class: "btn sm", title: "P" }, t("cr.before")) as HTMLButtonElement;
  const setBefore = (on: boolean) => {
    showBefore = on;
    beforeBtn.classList.toggle("primary", on);
    sp.repaint();
  };
  beforeBtn.addEventListener("click", () => setBefore(!showBefore));
  const panel = h(
    "div",
    { class: "cr-panel" },
    hist,
    h("div", { class: "cr-meta" }, ...meta.map((m) => h("div", {}, m))),
    h(
      "div",
      { class: "cr-btns" },
      h("button", { class: "btn sm", onclick: () => ((s = { ...s, ...autoTone(pic, base) }), build(), update()) }, t("cr.auto")),
      h("button", { class: "btn sm", onclick: () => ((s = { ...fresh }), build(), update()) }, t("cr.reset")),
      ...(base && lastRaw ? [h("button", { class: "btn sm", title: t("cr.previousTip"), onclick: () => ((s = { ...lastRaw! }), build(), update()) }, t("cr.previous"))] : []),
    ),
    h("div", { class: "cr-btns" }, pickBtn, beforeBtn),
    groups,
  );

  const sp = workspace(
    title,
    prev.w,
    prev.h,
    panel,
    (g, sp) => {
      const [x, y] = sp.toScreen([0, 0]);
      g.drawImage(showBefore ? before : drafting ? draftView : view, x, y, prev.w * sp.k(), prev.h * sp.k());
    },
    (ok) => {
      removeEventListener("keydown", keys, true);
      clearTimeout(idle);
      cancelAnimationFrame(queued);
      if (!ok) return;
      if (base) lastRaw = { ...s };
      onOk(s);
    },
  );
  const keys = (e: KeyboardEvent) => {
    if (e.target instanceof HTMLInputElement) return;
    if (e.key === "p" || e.key === "P") {
      e.preventDefault();
      setBefore(!showBefore);
    }
  };
  addEventListener("keydown", keys, true);
  sp.view.addEventListener("pointerdown", (e) => {
    if (!picking) return;
    const [px, py] = sp.toPic(e.clientX, e.clientY);
    const x = Math.round(px),
      y = Math.round(py);
    if (x < 0 || y < 0 || x >= prev.w || y >= prev.h) return;
    // the average around the click, as shot
    let r = 0,
      g = 0,
      b = 0,
      c = 0;
    for (let j = -2; j <= 2; j++)
      for (let i = -2; i <= 2; i++) {
        const xx = Math.min(prev.w - 1, Math.max(0, x + i)),
          yy = Math.min(prev.h - 1, Math.max(0, y + j));
        const o = (yy * prev.w + xx) * 3;
        r += prev.data[o];
        g += prev.data[o + 1];
        b += prev.data[o + 2];
        c++;
      }
    Object.assign(s, wbFrom(r / c, g / c, b / c));
    picking = false;
    pickBtn.classList.remove("primary");
    sp.view.style.cursor = "";
    build();
    update();
  });
  render();
}

function drawHist(c: HTMLCanvasElement, px: Uint8ClampedArray) {
  const bins = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  for (let i = 0; i < px.length; i += 8) {
    bins[0][px[i]]++;
    bins[1][px[i + 1]]++;
    bins[2][px[i + 2]]++;
  }
  let top = 1;
  for (const b of bins) for (let i = 1; i < 255; i++) top = Math.max(top, b[i]);
  const g = ctx2d(c);
  g.clearRect(0, 0, c.width, c.height);
  g.fillStyle = "#111";
  g.fillRect(0, 0, c.width, c.height);
  g.globalCompositeOperation = "lighter";
  ["#e33", "#3c3", "#36f"].forEach((col, k) => {
    g.fillStyle = col;
    g.globalAlpha = 0.7;
    g.beginPath();
    g.moveTo(0, c.height);
    for (let i = 0; i < 256; i++) g.lineTo(i, c.height - Math.min(1, bins[k][i] / top) * (c.height - 2));
    g.lineTo(255, c.height);
    g.fill();
  });
  g.globalAlpha = 1;
  g.globalCompositeOperation = "source-over";
  // clipped shadows and highlights
  const clipLo = bins[0][0] + bins[1][0] + bins[2][0],
    clipHi = bins[0][255] + bins[1][255] + bins[2][255];
  const total = px.length / 8;
  g.fillStyle = clipLo / total > 0.002 ? "#3af" : "#444";
  g.fillRect(0, 0, 8, 8);
  g.fillStyle = clipHi / total > 0.002 ? "#f44" : "#444";
  g.fillRect(c.width - 8, 0, 8, 8);
}
