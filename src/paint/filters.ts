// Filters, as in Photoshop's Filter menu: blurs (motion, radial, lens, surface), sharpening (unsharp mask, smart
// sharpen, high pass), noise (reduce, median, dust & scratches), distortions (spherize, twirl, pinch, wave,
// ripple, polar coordinates, lens correction), stylize (emboss, find edges, solarize), other (offset, minimum,
// maximum) and render (clouds). Each takes a canvas and returns a new one.
import type { I18nKey } from "../i18n";
import { canvas, cloneCanvas, ctx2d, deepPx, likePx, newPix, pixCanvas, readPix, type Px } from "./doc";
import { rgbOf } from "./brush";
import { gpuFilter } from "./gpu";

export type FilterKind =
  | "gaussian" | "boxBlur" | "motionBlur" | "radialBlur" | "lensBlur" | "surfaceBlur"
  | "sharpenMore" | "unsharp" | "smartSharpen" | "highPass"
  | "addNoise" | "reduceNoise" | "median" | "dust"
  | "spherize" | "twirl" | "pinch" | "wave" | "ripple" | "polar" | "lensCorrection"
  | "emboss" | "findEdges" | "solarize" | "mosaic"
  | "offset" | "minimum" | "maximum" | "clouds";

/** [label, min, max, default, display scale] */
export type Param = [I18nKey, number, number, number, number?];
export interface FilterDef {
  group: "blur" | "sharpen" | "noise" | "distort" | "stylize" | "pixelate" | "other" | "render";
  label: I18nKey;
  params: Param[];
  /** a choice shown as a select: [label, options] */
  choice?: [I18nKey, [number, I18nKey][]];
}

export const FILTERS: Record<FilterKind, FilterDef> = {
  gaussian: { group: "blur", label: "flt.gaussian", params: [["pt.adj.radius", 1, 2500, 40, 10]] },
  boxBlur: { group: "blur", label: "flt.boxBlur", params: [["pt.adj.radius", 1, 200, 8]] },
  motionBlur: { group: "blur", label: "flt.motionBlur", params: [["ls.angle", -180, 180, 0], ["ls.distance", 1, 500, 30]] },
  radialBlur: { group: "blur", label: "flt.radialBlur", params: [["pt.adj.amount", 1, 100, 20], ["flt.centerX", 0, 100, 50], ["flt.centerY", 0, 100, 50]], choice: ["flt.method", [[0, "flt.spin"], [1, "flt.zoom"]]] },
  lensBlur: { group: "blur", label: "flt.lensBlur", params: [["pt.adj.radius", 1, 100, 12], ["flt.bright", 0, 100, 30]] },
  surfaceBlur: { group: "blur", label: "flt.surfaceBlur", params: [["pt.adj.radius", 1, 30, 5], ["pt.adj.level", 2, 255, 15]] },
  sharpenMore: { group: "sharpen", label: "flt.sharpenMore", params: [["pt.adj.amount", 0, 300, 60]] },
  unsharp: { group: "sharpen", label: "flt.unsharp", params: [["pt.adj.amount", 1, 500, 100], ["pt.adj.radius", 1, 2500, 10, 10], ["flt.threshold", 0, 255, 0]] },
  smartSharpen: { group: "sharpen", label: "flt.smartSharpen", params: [["pt.adj.amount", 1, 500, 150], ["pt.adj.radius", 1, 640, 10, 10], ["flt.noiseReduce", 0, 100, 10]] },
  highPass: { group: "other", label: "flt.highPass", params: [["pt.adj.radius", 1, 2500, 100, 10]] },
  addNoise: { group: "noise", label: "flt.addNoise", params: [["pt.adj.amount", 0, 100, 12], ["pt.adj.colorNoise", 0, 100, 0]] },
  reduceNoise: { group: "noise", label: "flt.reduceNoise", params: [["flt.strength", 1, 10, 6], ["flt.details", 0, 100, 60]] },
  median: { group: "noise", label: "flt.median", params: [["pt.adj.radius", 1, 20, 2]] },
  dust: { group: "noise", label: "flt.dust", params: [["pt.adj.radius", 1, 20, 2], ["flt.threshold", 0, 255, 12]] },
  spherize: { group: "distort", label: "flt.spherize", params: [["pt.adj.amount", -100, 100, 60]] },
  twirl: { group: "distort", label: "flt.twirl", params: [["ls.angle", -999, 999, 120]] },
  pinch: { group: "distort", label: "flt.pinch", params: [["pt.adj.amount", -100, 100, 50]] },
  wave: { group: "distort", label: "flt.wave", params: [["flt.wavelength", 2, 999, 120], ["flt.amplitude", 1, 999, 12]] },
  ripple: { group: "distort", label: "flt.ripple", params: [["pt.adj.amount", -999, 999, 100], ["flt.size", 1, 3, 2]] },
  polar: { group: "distort", label: "flt.polar", params: [], choice: ["flt.method", [[0, "flt.toPolar"], [1, "flt.fromPolar"]]] },
  lensCorrection: { group: "distort", label: "flt.lensCorrection", params: [["flt.distortion", -100, 100, 0], ["flt.vignette", -100, 100, 0], ["flt.chroma", -100, 100, 0]] },
  emboss: { group: "stylize", label: "flt.emboss", params: [["ls.angle", -180, 180, 135], ["flt.height", 1, 10, 3], ["pt.adj.amount", 1, 500, 100]] },
  findEdges: { group: "stylize", label: "flt.findEdges", params: [] },
  solarize: { group: "stylize", label: "flt.solarize", params: [] },
  mosaic: { group: "pixelate", label: "pt.adjust.mosaic", params: [["pt.adj.cell", 2, 200, 12]] },
  offset: { group: "other", label: "flt.offset", params: [["flt.horizontal", -2000, 2000, 50], ["flt.vertical", -2000, 2000, 0]], choice: ["flt.edges", [[1, "flt.wrap"], [0, "flt.transparent"]]] },
  minimum: { group: "other", label: "flt.minimum", params: [["pt.adj.radius", 1, 50, 2]] },
  maximum: { group: "other", label: "flt.maximum", params: [["pt.adj.radius", 1, 50, 2]] },
  clouds: { group: "render", label: "flt.clouds", params: [["ls.scale", 5, 400, 100], ["flt.seed", 1, 999, 1]] },
};
export const FILTER_GROUPS: [FilterDef["group"], I18nKey][] = [
  ["blur", "flt.g.blur"], ["sharpen", "flt.g.sharpen"], ["noise", "flt.g.noise"], ["distort", "flt.g.distort"],
  ["stylize", "flt.g.stylize"], ["pixelate", "flt.g.pixelate"], ["render", "flt.g.render"], ["other", "flt.g.other"],
];

// pixels as `readPx` numbers (16-bit layers keep their precision); `put` makes a canvas of the same depth
const read = (c: HTMLCanvasElement) => readPix(c);
const put = pixCanvas;
function cssBlur(src: HTMLCanvasElement, r: number): HTMLCanvasElement {
  const c = canvas(src.width, src.height);
  const g = ctx2d(c);
  if (r > 0) g.filter = `blur(${r}px)`;
  g.drawImage(src, 0, 0);
  return c;
}
/** Averages copies of `src`, each drawn through `place(g, k)` (running average: copy k at alpha 1/(k+1)). */
function average(src: HTMLCanvasElement, n: number, place: (g: CanvasRenderingContext2D, k: number) => void): HTMLCanvasElement {
  const c = canvas(src.width, src.height);
  const g = ctx2d(c);
  for (let k = 0; k < n; k++) {
    g.save();
    g.globalAlpha = 1 / (k + 1);
    place(g, k);
    g.drawImage(src, 0, 0);
    g.restore();
  }
  return c;
}
/** Inverse mapping with bilinear sampling: each output pixel takes the source at `fn(x, y)` (null = transparent). */
function remap(src: HTMLCanvasElement, fn: (x: number, y: number) => [number, number] | null): HTMLCanvasElement {
  const { width: w, height: h } = src;
  const s = read(src).data;
  const out = newPix(w, h, deepPx(s));
  const o = out.data;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const q = fn(x + 0.5, y + 0.5);
      if (!q) continue;
      const fx = q[0] - 0.5,
        fy = q[1] - 0.5;
      const x0 = Math.floor(fx),
        y0 = Math.floor(fy);
      const ax = fx - x0,
        ay = fy - y0;
      const i = (y * w + x) * 4;
      let r = 0,
        g = 0,
        b = 0,
        a = 0;
      for (let k = 0; k < 4; k++) {
        const xx = x0 + (k & 1),
          yy = y0 + (k >> 1);
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const wgt = (k & 1 ? ax : 1 - ax) * (k >> 1 ? ay : 1 - ay);
        const j = (yy * w + xx) * 4;
        const al = s[j + 3] * wgt;
        r += s[j] * al;
        g += s[j + 1] * al;
        b += s[j + 2] * al;
        a += al;
      }
      if (a > 0) {
        o[i] = r / a;
        o[i + 1] = g / a;
        o[i + 2] = b / a;
        o[i + 3] = a;
      }
    }
  return put(out);
}

/** Bilateral-style blur that keeps edges (surface blur, reduce noise), separable for speed. */
function edgeBlur(src: HTMLCanvasElement, r: number, thr: number): HTMLCanvasElement {
  const img = read(src);
  const { width: w, height: h } = img;
  const pass = (data: Px, horiz: boolean) => {
    const out = likePx(data, data.length);
    const t2 = thr * 2.5;
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        let sr = 0,
          sg = 0,
          sb = 0,
          sw = 0;
        for (let k = -r; k <= r; k++) {
          const xx = horiz ? x + k : x,
            yy = horiz ? y : y + k;
          if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
          const j = (yy * w + xx) * 4;
          const d = Math.abs(data[j] - data[i]) + Math.abs(data[j + 1] - data[i + 1]) + Math.abs(data[j + 2] - data[i + 2]);
          const wt = Math.max(0, 1 - d / t2);
          sr += data[j] * wt;
          sg += data[j + 1] * wt;
          sb += data[j + 2] * wt;
          sw += wt;
        }
        out[i] = sr / sw;
        out[i + 1] = sg / sw;
        out[i + 2] = sb / sw;
        out[i + 3] = data[i + 3];
      }
    return out;
  };
  img.data = pass(pass(img.data, true), false);
  return put(img);
}

/**
 * Median per channel in a square window (Huang's sliding histogram, two levels: 16 fine bins in each coarse one,
 * so 16-bit pixels are binned in 1/16 steps of 0..255 at little extra cost). `thr`: only pixels that differ that
 * much change.
 */
function median(src: HTMLCanvasElement, r: number, thr = -1): HTMLCanvasElement {
  const img = read(src);
  const { width: w, height: h } = img;
  const Q = deepPx(img.data) ? 16 : 1;
  const s = img.data;
  const o = likePx(s);
  const bin = (v: number) => Math.round(Math.max(0, Math.min(255, v)) * Q);
  const fineN = 256 * Q,
    coarseN = fineN >> 4;
  const n = (2 * r + 1) * (2 * r + 1);
  const half = n >> 1;
  const fine = new Uint32Array(fineN),
    coarse = new Uint32Array(coarseN);
  const add = (v: number, d: number) => {
    const b = bin(v);
    fine[b] += d;
    coarse[b >> 4] += d;
  };
  for (let c = 0; c < 3; c++)
    for (let y = 0; y < h; y++) {
      fine.fill(0);
      coarse.fill(0);
      for (let dy = -r; dy <= r; dy++)
        for (let dx = -r; dx <= r; dx++) {
          const yy = Math.min(h - 1, Math.max(0, y + dy)),
            xx = Math.min(w - 1, Math.max(0, dx));
          add(s[(yy * w + xx) * 4 + c], 1);
        }
      for (let x = 0; x < w; x++) {
        if (x > 0)
          for (let dy = -r; dy <= r; dy++) {
            const yy = Math.min(h - 1, Math.max(0, y + dy));
            add(s[(yy * w + Math.min(w - 1, Math.max(0, x - r - 1))) * 4 + c], -1);
            add(s[(yy * w + Math.min(w - 1, x + r)) * 4 + c], 1);
          }
        let acc = 0,
          k = 0;
        for (; k < coarseN - 1 && acc + coarse[k] <= half; k++) acc += coarse[k];
        let m = k << 4;
        for (; m < fineN - 1; m++) {
          acc += fine[m];
          if (acc > half) break;
        }
        const i = (y * w + x) * 4 + c;
        const mv = m / Q;
        if (thr < 0 || Math.abs(s[i] - mv) > thr) o[i] = mv;
      }
    }
  img.data = o;
  return put(img);
}

function minMax(src: HTMLCanvasElement, r: number, max: boolean): HTMLCanvasElement {
  const img = read(src);
  const { width: w, height: h } = img;
  const pass = (d: Px, horiz: boolean) => {
    const out = likePx(d);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        for (let c = 0; c < 3; c++) {
          let v = max ? 0 : 255;
          for (let k = -r; k <= r; k++) {
            const xx = horiz ? x + k : x,
              yy = horiz ? y : y + k;
            if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
            const q = d[(yy * w + xx) * 4 + c];
            v = max ? Math.max(v, q) : Math.min(v, q);
          }
          out[i + c] = v;
        }
      }
    return out;
  };
  img.data = pass(pass(img.data, true), false);
  return put(img);
}

function unsharp(src: HTMLCanvasElement, amount: number, radius: number, thr: number): HTMLCanvasElement {
  const b = read(cssBlur(src, radius)).data;
  const img = read(src);
  const p = img.data;
  const k = amount / 100;
  for (let i = 0; i < p.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      const d = p[i + c] - (b[i + 3] ? b[i + c] : p[i + c]);
      if (Math.abs(d) >= thr) p[i + c] = p[i + c] + d * k;
    }
  }
  return put(img);
}

function hash(x: number, y: number, seed: number) {
  let n = x * 374761393 + y * 668265263 + seed * 2147483647;
  n = (n ^ (n >>> 13)) * 1274126177;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}
function valueNoise(x: number, y: number, seed: number) {
  const x0 = Math.floor(x),
    y0 = Math.floor(y);
  const fx = x - x0,
    fy = y - y0;
  const sx = fx * fx * (3 - 2 * fx),
    sy = fy * fy * (3 - 2 * fy);
  const a = hash(x0, y0, seed),
    b = hash(x0 + 1, y0, seed),
    c = hash(x0, y0 + 1, seed),
    d = hash(x0 + 1, y0 + 1, seed);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

export interface FilterCtx {
  color: string;
  color2: string;
}

/** Runs a filter on a canvas (a new canvas comes back). */
export function runFilter(kind: FilterKind, src: HTMLCanvasElement, v: number[], choice: number, fc: FilterCtx): HTMLCanvasElement {
  // the graphics card's version first (most distortions, blurs, sharpening and stylize filters have one)
  const fast = gpuFilter(kind, src, v, choice, [rgbOf(fc.color), rgbOf(fc.color2)]);
  if (fast) return fast;
  return cpuFilter(kind, src, v, choice, fc);
}
/** The CPU version of every filter. */
export function cpuFilter(kind: FilterKind, src: HTMLCanvasElement, v: number[], choice: number, fc: FilterCtx): HTMLCanvasElement {
  const { width: w, height: h } = src;
  const cx = w / 2,
    cy = h / 2;
  const R = Math.hypot(cx, cy);
  switch (kind) {
    case "gaussian":
      return cssBlur(src, v[0] / 10);
    case "boxBlur": {
          const r = Math.round(v[0]);
      const n = Math.min(64, 2 * r + 1);
      const along = (c: HTMLCanvasElement, horiz: boolean) => average(c, n, (g, k) => {
        const o = ((k / Math.max(1, n - 1)) * 2 - 1) * r;
        g.translate(horiz ? o : 0, horiz ? 0 : o);
      });
      return along(along(src, true), false);
    }
    case "motionBlur": {
      const a = (v[0] * Math.PI) / 180,
        dist = v[1];
      const n = Math.min(96, Math.max(4, Math.round(dist)));
      return average(src, n, (g, k) => {
        const t = (k / (n - 1) - 0.5) * dist;
        g.translate(Math.cos(a) * t, -Math.sin(a) * t);
      });
    }
    case "radialBlur": {
      const px = (v[1] / 100) * w,
        py = (v[2] / 100) * h;
      const n = 48;
      if (choice === 1)
        return average(src, n, (g, k) => {
          const s = 1 + ((k / (n - 1)) * v[0]) / 200;
          g.translate(px, py);
          g.scale(s, s);
          g.translate(-px, -py);
        });
      return average(src, n, (g, k) => {
        const a = ((k / (n - 1) - 0.5) * v[0] * Math.PI) / 180;
        g.translate(px, py);
        g.rotate(a);
        g.translate(-px, -py);
      });
    }
    case "lensBlur": {
      // bright parts bloom into discs (the picture is blurred in a brighter space, then brought back)
      const gamma = 1 + (v[1] / 100) * 2.5;
      const img = read(src);
      const p = img.data;
      for (let i = 0; i < p.length; i += 4) for (let c = 0; c < 3; c++) p[i + c] = Math.pow(Math.max(0, p[i + c]) / 255, gamma) * 255;
      const lin = put(img);
      const r = v[0];
      const taps: [number, number][] = [[0, 0]];
      for (let ring = 1; ring <= 4; ring++) {
        const cnt = ring * 8;
        for (let k = 0; k < cnt; k++) taps.push([(Math.cos((k / cnt) * Math.PI * 2) * r * ring) / 4, (Math.sin((k / cnt) * Math.PI * 2) * r * ring) / 4]);
      }
      const bl = average(lin, taps.length, (g, k) => g.translate(taps[k][0], taps[k][1]));
      const out = read(bl);
      const q = out.data;
      for (let i = 0; i < q.length; i += 4) for (let c = 0; c < 3; c++) q[i + c] = Math.pow(q[i + c] / 255, 1 / gamma) * 255;
      return put(out);
    }
    case "surfaceBlur":
      return edgeBlur(src, Math.round(v[0]), v[1]);
    case "sharpenMore":
      return unsharp(src, v[0] * 1.5, 1, 0);
    case "unsharp":
      return unsharp(src, v[0], v[1] / 10, v[2]);
    case "smartSharpen": {
      const base = v[2] > 0 ? edgeBlur(src, 2, 4 + v[2] * 0.3) : src;
      return unsharp(base, v[0], v[1] / 10, 2);
    }
    case "highPass": {
      const b = read(cssBlur(src, v[0] / 10)).data;
      const img = read(src);
      const p = img.data;
      for (let i = 0; i < p.length; i += 4) for (let c = 0; c < 3; c++) p[i + c] = 128 + p[i + c] - (b[i + 3] ? b[i + c] : p[i + c]);
      return put(img);
    }
    case "addNoise": {
      const img = read(src);
      const p = img.data;
      const amt = (v[0] / 100) * 255,
        colr = v[1] / 100;
      for (let i = 0; i < p.length; i += 4) {
        const m = (Math.random() - 0.5) * amt;
        for (let c = 0; c < 3; c++) p[i + c] += m * (1 - colr) + (Math.random() - 0.5) * amt * colr;
      }
      return put(img);
    }
    case "reduceNoise": {
      const sm = edgeBlur(src, Math.round(1 + v[0] / 3), 6 + v[0] * 3);
      if (v[1] <= 0) return sm;
      // bring back some fine detail
      const a = read(sm),
        b = read(src).data;
      const k = (v[1] / 100) * 0.45;
      for (let i = 0; i < a.data.length; i += 4) for (let c = 0; c < 3; c++) a.data[i + c] += (b[i + c] - a.data[i + c]) * k;
      return put(a);
    }
    case "median":
      return median(src, Math.round(v[0]));
    case "dust":
      return median(src, Math.round(v[0]), v[1]);
    case "spherize": {
      const amt = v[0] / 100;
      const rad = Math.min(cx, cy);
      return remap(src, (x, y) => {
        const dx = x - cx,
          dy = y - cy;
        const r = Math.hypot(dx, dy);
        if (r >= rad || r === 0) return [x, y];
        const n = r / rad;
        const sr = amt >= 0 ? (Math.asin(n) / (Math.PI / 2)) * rad : Math.sin((n * Math.PI) / 2) * rad;
        const k = (r + (sr - r) * Math.abs(amt)) / r;
        return [cx + dx * k, cy + dy * k];
      });
    }
    case "twirl": {
      const ang = (v[0] * Math.PI) / 180;
      const rad = Math.min(cx, cy);
      return remap(src, (x, y) => {
        const dx = x - cx,
          dy = y - cy;
        const r = Math.hypot(dx, dy);
        if (r >= rad) return [x, y];
        const a = Math.atan2(dy, dx) + ang * (1 - r / rad) ** 2;
        return [cx + Math.cos(a) * r, cy + Math.sin(a) * r];
      });
    }
    case "pinch": {
      const amt = v[0] / 100;
      const rad = Math.min(cx, cy);
      return remap(src, (x, y) => {
        const dx = x - cx,
          dy = y - cy;
        const r = Math.hypot(dx, dy);
        if (r >= rad || r === 0) return [x, y];
        const k = Math.pow(Math.sin((Math.PI / 2) * (r / rad)), -amt * 0.9);
        return [cx + dx * k, cy + dy * k];
      });
    }
    case "wave": {
      const wl = v[0],
        amp = v[1];
      return remap(src, (x, y) => [x + amp * Math.sin((2 * Math.PI * y) / wl), y + amp * Math.sin((2 * Math.PI * x) / wl)]);
    }
    case "ripple": {
      const amp = v[0] / 30,
        wl = [8, 16, 32][Math.round(v[1]) - 1] ?? 16;
      return remap(src, (x, y) => [x + amp * Math.sin((2 * Math.PI * y) / wl), y + amp * Math.cos((2 * Math.PI * x) / wl)]);
    }
    case "polar": {
      const rad = Math.min(cx, cy);
      if (choice === 0)
        return remap(src, (x, y) => {
          const dx = x - cx,
            dy = y - cy;
          const a = (Math.atan2(dx, -dy) + Math.PI) / (Math.PI * 2);
          const r = Math.hypot(dx, dy) / rad;
          if (r > 1) return null;
          return [a * w, r * h];
        });
      return remap(src, (x, y) => {
        const a = (x / w) * Math.PI * 2 - Math.PI;
        const r = (y / h) * rad;
        return [cx + Math.sin(a) * r, cy - Math.cos(a) * r];
      });
    }
    case "lensCorrection": {
      const k = -v[0] / 300,
        vig = v[1] / 100,
        ca = v[2] / 3000;
      const s = read(src).data;
      const out = newPix(w, h, deepPx(s));
      const o = out.data;
      const sample = (x: number, y: number, c: number) => {
        const xi = Math.min(w - 1, Math.max(0, Math.round(x))),
          yi = Math.min(h - 1, Math.max(0, Math.round(y)));
        return s[(yi * w + xi) * 4 + c];
      };
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const nx = (x - cx) / R,
            ny = (y - cy) / R;
          const r2 = nx * nx + ny * ny;
          const f = 1 + k * r2;
          const i = (y * w + x) * 4;
          for (let c = 0; c < 3; c++) {
            const fc = f * (1 + (c - 1) * ca * r2 * 40);
            o[i + c] = sample(cx + nx * fc * R, cy + ny * fc * R, c) * (1 + vig * r2 * 1.6);
          }
          o[i + 3] = sample(cx + nx * f * R, cy + ny * f * R, 3);
        }
      return put(out);
    }
    case "emboss": {
      const a = (v[0] * Math.PI) / 180,
        hgt = v[1],
        amt = v[2] / 100;
      const img = read(src);
      const p = likePx(img.data);
      const o = img.data;
      const dx = Math.round(Math.cos(a) * hgt),
        dy = Math.round(-Math.sin(a) * hgt);
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          const x1 = Math.min(w - 1, Math.max(0, x + dx)),
            y1 = Math.min(h - 1, Math.max(0, y + dy));
          const x2 = Math.min(w - 1, Math.max(0, x - dx)),
            y2 = Math.min(h - 1, Math.max(0, y - dy));
          const j = (y1 * w + x1) * 4,
            k2 = (y2 * w + x2) * 4;
          const L = (q: number) => p[q] * 0.299 + p[q + 1] * 0.587 + p[q + 2] * 0.114;
          const val = 128 + (L(j) - L(k2)) * amt;
          o[i] = o[i + 1] = o[i + 2] = val;
        }
      return put(img);
    }
    case "findEdges": {
      const img = read(src);
      const p = likePx(img.data);
      const o = img.data;
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          for (let c = 0; c < 3; c++) {
            const at = (xx: number, yy: number) => p[(Math.min(h - 1, Math.max(0, yy)) * w + Math.min(w - 1, Math.max(0, xx))) * 4 + c];
            const gx = at(x + 1, y - 1) + 2 * at(x + 1, y) + at(x + 1, y + 1) - at(x - 1, y - 1) - 2 * at(x - 1, y) - at(x - 1, y + 1);
            const gy = at(x - 1, y + 1) + 2 * at(x, y + 1) + at(x + 1, y + 1) - at(x - 1, y - 1) - 2 * at(x, y - 1) - at(x + 1, y - 1);
            o[i + c] = 255 - Math.min(255, Math.hypot(gx, gy) * 0.5);
          }
        }
      return put(img);
    }
    case "solarize": {
      const img = read(src);
      const p = img.data;
      for (let i = 0; i < p.length; i += 4) for (let c = 0; c < 3; c++) if (p[i + c] > 127) p[i + c] = 255 - p[i + c];
      return put(img);
    }
    case "mosaic": {
      const n = Math.max(2, Math.round(v[0]));
      const small = canvas(Math.ceil(w / n), Math.ceil(h / n));
      const sg = ctx2d(small);
      sg.imageSmoothingQuality = "high";
      sg.drawImage(src, 0, 0, small.width, small.height);
      const c = canvas(w, h);
      const g = ctx2d(c);
      g.imageSmoothingEnabled = false;
      g.drawImage(small, 0, 0, small.width * n, small.height * n);
      return c;
    }
    case "offset": {
      const c = canvas(w, h);
      const g = ctx2d(c);
      const ox = Math.round(v[0]),
        oy = Math.round(v[1]);
      if (choice === 1) {
        const mx = ((ox % w) + w) % w,
          my = ((oy % h) + h) % h;
        for (const ax of [mx - w, mx]) for (const ay of [my - h, my]) g.drawImage(src, ax, ay);
      } else g.drawImage(src, ox, oy);
      return c;
    }
    case "minimum":
      return minMax(src, Math.round(v[0]), false);
    case "maximum":
      return minMax(src, Math.round(v[0]), true);
    case "clouds": {
      const out = newPix(w, h);
      const o = out.data;
      const [r1, g1, b1] = rgbOf(fc.color),
        [r2, g2, b2] = rgbOf(fc.color2);
      const sc = (v[0] / 100) * Math.max(w, h) * 0.25;
      const seed = Math.round(v[1]);
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          let n = 0,
            amp = 0.5,
            f = 1 / sc;
          for (let oct = 0; oct < 6; oct++) {
            n += valueNoise(x * f, y * f, seed + oct) * amp;
            amp *= 0.5;
            f *= 2;
          }
          const i = (y * w + x) * 4;
          o[i] = r1 + (r2 - r1) * n;
          o[i + 1] = g1 + (g2 - g1) * n;
          o[i + 2] = b1 + (b2 - b1) * n;
          o[i + 3] = 255;
        }
      return put(out);
    }
  }
  return cloneCanvas(src);
}
