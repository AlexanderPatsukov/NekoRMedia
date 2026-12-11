// Pixel work behind the retouch tools and menu commands: content-aware healing (multi-scale PatchMatch),
// blur / sharpen / smudge / dodge / burn / sponge dabs, selection grow / shrink / feather, and pixel adjustments.
import { canvas, cloneCanvas, ctx2d, deepMode, deepPx, isDeep, maskBounds, newPix, pixCanvas, readPix, writePx } from "./doc";
import { rng } from "./brush";
import { NO_ADAPT, healCore, type HealAdapt, type HealJob } from "./healcore";

// pixels as `readPx` numbers, so 16-bit layers keep their precision
const read = readPix;

// ------------------------------------------------------------ scratch canvases (dabs reuse them)

const scratch: HTMLCanvasElement[] = [];
/** A cleared `s`×`s` canvas from slot `i`. */
export function scratchCanvas(i: number, s: number): HTMLCanvasElement {
  let c = scratch[i];
  // made again when the document's depth changed (a 16-bit document's dabs are 16-bit)
  if (!c || isDeep(c) !== deepMode()) c = scratch[i] = canvas(s, s);
  if (c.width !== s || c.height !== s) {
    c.width = s;
    c.height = s;
  } else ctx2d(c).clearRect(0, 0, s, s);
  return c;
}

/**
 * Mixes `effect` into `work` at (x0, y0) through `mask`: work = work·(1−a) + effect·a, a = mask alpha.
 * `effect` is masked in place.
 */
export function blendIn(work: HTMLCanvasElement, effect: HTMLCanvasElement, mask: HTMLCanvasElement, x0: number, y0: number) {
  const e = ctx2d(effect);
  e.globalCompositeOperation = "destination-in";
  e.drawImage(mask, 0, 0);
  e.globalCompositeOperation = "source-over";
  const w = ctx2d(work);
  w.globalCompositeOperation = "destination-out";
  w.drawImage(mask, x0, y0);
  w.globalCompositeOperation = "lighter";
  w.drawImage(effect, x0, y0);
  w.globalCompositeOperation = "source-over";
}

/** The `s`-pixel square of `src` at (x0, y0), blurred (padding read around it so the edges stay right). */
export function regionBlur(src: HTMLCanvasElement, x0: number, y0: number, s: number, radius: number, slot = 3): HTMLCanvasElement {
  const pad = Math.ceil(radius * 3);
  const big = scratchCanvas(slot + 1, s + pad * 2);
  ctx2d(big).drawImage(src, -(x0 - pad), -(y0 - pad));
  const out = scratchCanvas(slot, s);
  const o = ctx2d(out);
  o.filter = `blur(${radius}px)`;
  o.drawImage(big, -pad, -pad);
  o.filter = "none";
  return out;
}

/** The square at (x0, y0) through a CSS filter (saturate for the sponge). */
export function regionFilter(src: HTMLCanvasElement, x0: number, y0: number, s: number, filter: string, slot = 3): HTMLCanvasElement {
  const out = scratchCanvas(slot, s);
  const o = ctx2d(out);
  o.filter = filter;
  o.drawImage(src, -x0, -y0);
  o.filter = "none";
  return out;
}

export function regionCopy(src: HTMLCanvasElement, x0: number, y0: number, s: number, slot = 3): HTMLCanvasElement {
  const out = scratchCanvas(slot, s);
  ctx2d(out).drawImage(src, -x0, -y0);
  return out;
}

/** Unsharp-style sharpening of a canvas (`amount` %). */
export function sharpenCanvas(src: HTMLCanvasElement, amount: number): HTMLCanvasElement {
  const { width: w, height: hh } = src;
  const inp = read(src);
  const res = newPix(w, hh, deepPx(inp.data));
  const a = amount / 100;
  const s = inp.data,
    o = res.data;
  for (let y = 0; y < hh; y++)
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      for (let ch = 0; ch < 3; ch++) {
        const c = s[i + ch];
        const n = (x > 0 ? s[i - 4 + ch] : c) + (x < w - 1 ? s[i + 4 + ch] : c) + (y > 0 ? s[i - w * 4 + ch] : c) + (y < hh - 1 ? s[i + w * 4 + ch] : c);
        o[i + ch] = c + a * (4 * c - n);
      }
      o[i + 3] = s[i + 3];
    }
  return pixCanvas(res);
}

export type ToneRange = "shadows" | "midtones" | "highlights";

/** Dodge (lighten) or burn (darken) the square at (x0, y0); `exposure` 0..1 per dab. */
export function regionTone(src: HTMLCanvasElement, x0: number, y0: number, s: number, dodge: boolean, range: ToneRange, exposure: number, slot = 3): HTMLCanvasElement {
  const out = regionCopy(src, x0, y0, s, slot);
  const d = read(out).data;
  for (let i = 0; i < d.length; i += 4) {
    if (!d[i + 3]) continue;
    const l = (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]) / 255;
    const wgt = range === "shadows" ? (1 - l) * (1 - l) : range === "highlights" ? l * l : 1 - Math.abs(2 * l - 1) * 0.85;
    const k = exposure * wgt;
    for (let c = 0; c < 3; c++) d[i + c] = dodge ? d[i + c] + (255 - d[i + c]) * k : d[i + c] * (1 - k);
  }
  writePx(out, d, s, s);
  return out;
}

// ------------------------------------------------------------ healing

/** How far around the hole the patches come from (auto sampling area). */
export function healMargin(bw: number, bh: number): number {
  return Math.round(Math.min(260, Math.max(40, Math.max(bw, bh) * 1.25)));
}

export interface HealOpts {
  /** What is visible: the patches come from it when the layer has nothing around the hole, or always with `sampleAll`. */
  sample?: () => HTMLCanvasElement;
  sampleAll?: boolean;
  /** Where patches may come from (alpha > 0), the document's size; none: around the hole. */
  allow?: HTMLCanvasElement | null;
  adapt?: HealAdapt;
}

/** the most pixels one fill works on (memory: four floats each, plus the pyramid) */
const HEAL_AREA = 12e6;

/** Reads what a fill needs; a canvas when there is nothing to do, null when there is nothing to copy. */
function prepHeal(src: HTMLCanvasElement, hole: HTMLCanvasElement, bounds: [number, number, number, number], o: HealOpts): { job: HealJob; finish: (v: Float32Array) => HTMLCanvasElement } | HTMLCanvasElement | null {
  const W = src.width,
    H = src.height;
  const [bx, by, bw, bh] = bounds;
  const M = healMargin(bw, bh);
  let x0 = bx - M,
    y0 = by - M,
    x1 = bx + bw + M,
    y1 = by + bh + M;
  if (o.allow) {
    const ab = maskBounds(o.allow);
    if (!ab) return null;
    x0 = Math.min(bx - 8, ab[0]);
    y0 = Math.min(by - 8, ab[1]);
    x1 = Math.max(bx + bw + 8, ab[0] + ab[2]);
    y1 = Math.max(by + bh + 8, ab[1] + ab[3]);
  }
  // a very big sampling area is cut down around the hole
  const ext = Math.max(M, Math.floor((Math.sqrt(HEAL_AREA) - Math.max(bw, bh)) / 2));
  const rx = Math.max(0, Math.floor(Math.max(x0, bx - ext))),
    ry = Math.max(0, Math.floor(Math.max(y0, by - ext)));
  const rw = Math.min(W, Math.ceil(Math.min(x1, bx + bw + ext))) - rx,
    rh = Math.min(H, Math.ceil(Math.min(y1, by + bh + ext))) - ry;
  if (rw < 4 || rh < 4) return cloneCanvas(src);
  const px = read(src, rx, ry, rw, rh).data;
  const hm = read(hole, rx, ry, rw, rh).data;
  const N = rw * rh;
  const holeAt = new Uint8Array(N);
  let any = false;
  for (let i = 0; i < N; i++)
    if (hm[i * 4 + 3] > 0) {
      holeAt[i] = 1;
      any = true;
    }
  if (!any) return cloneCanvas(src);
  let allowAt: Uint8Array | null = null;
  if (o.allow) {
    const am = read(o.allow, rx, ry, rw, rh).data;
    allowAt = new Uint8Array(N);
    for (let i = 0; i < N; i++) allowAt[i] = am[i * 4 + 3] > 0 ? 1 : 0;
  }
  // the patches come from the layer, or from what is visible (asked for, or the layer has nothing to give)
  const hasPixels = (p: ArrayLike<number>) => {
    for (let i = 0; i < N; i++) if (!holeAt[i] && (!allowAt || allowAt[i]) && p[i * 4 + 3] > 0) return true;
    return false;
  };
  let from: ArrayLike<number> = px;
  if (o.sample && (o.sampleAll || !hasPixels(px))) from = read(o.sample(), rx, ry, rw, rh).data;
  if (!hasPixels(from)) return null;
  const job: HealJob = { w: rw, h: rh, val: Float32Array.from(from), hole: holeAt, allow: allowAt, bw, bh, adapt: o.adapt ?? NO_ADAPT };
  const finish = (v: Float32Array) => {
    // the brush's soft edge blends in; most of its footprint is replaced outright (colours weighted by their alpha,
    // so a transparent layer takes the filled colour, not black)
    for (let i = 0; i < N; i++) {
      if (!(hm[i * 4 + 3] > 0)) continue;
      const m = Math.min(1, (hm[i * 4 + 3] / 255) * 2.5);
      const q = i * 4;
      const w0 = px[q + 3] * (1 - m),
        w1 = v[q + 3] * m,
        a = w0 + w1;
      for (let ch = 0; ch < 3; ch++) px[q + ch] = a > 0 ? (px[q + ch] * w0 + v[q + ch] * w1) / a : v[q + ch];
      px[q + 3] = a;
    }
    const out = cloneCanvas(src);
    writePx(out, px, rw, rh, rx, ry);
    return out;
  };
  return { job, finish };
}

/**
 * Content-aware healing (spot healing brush, Remove tool, content-aware fill): the hole is rebuilt from patches of
 * the picture around it (healcore.ts). Returns a new canvas the size of `src`; null when there is nothing to copy (an
 * empty layer over nothing, an empty sampling area). Patches come from `src`, or from `o.sample()` when `src` has
 * nothing around the hole or `o.sampleAll` says so; only the hole is written.
 */
export function heal(src: HTMLCanvasElement, hole: HTMLCanvasElement, bounds: [number, number, number, number], o: HealOpts = {}): HTMLCanvasElement | null {
  const p = prepHeal(src, hole, bounds, o);
  if (!p || p instanceof HTMLCanvasElement) return p;
  return p.finish(healCore(p.job));
}

/**
 * `heal` in a background worker: the window keeps answering, `progress` gets 0..1, and `signal` cancels it (the
 * promise then fails with an AbortError).
 */
export function healAsync(src: HTMLCanvasElement, hole: HTMLCanvasElement, bounds: [number, number, number, number], o: HealOpts = {}, progress?: (f: number) => void, signal?: AbortSignal): Promise<HTMLCanvasElement | null> {
  if (signal?.aborted) return Promise.reject(new DOMException("cancelled", "AbortError"));
  const p = prepHeal(src, hole, bounds, o);
  if (!p || p instanceof HTMLCanvasElement) return Promise.resolve(p);
  return new Promise((res, rej) => {
    let wk: Worker;
    try {
      wk = new Worker(new URL("./healworker.ts", import.meta.url), { type: "module" });
    } catch {
      // no workers here: on the page, then
      return res(p.finish(healCore(p.job, progress)));
    }
    const end = () => {
      signal?.removeEventListener("abort", stop);
      wk.terminate();
    };
    const stop = () => {
      end();
      rej(new DOMException("cancelled", "AbortError"));
    };
    signal?.addEventListener("abort", stop, { once: true });
    wk.onmessage = (e: MessageEvent<{ progress?: number; val?: Float32Array }>) => {
      if (e.data.val) {
        end();
        res(p.finish(e.data.val));
      } else if (e.data.progress !== undefined) progress?.(e.data.progress);
    };
    wk.onerror = (e) => {
      end();
      rej(new Error(e.message || "healing failed"));
    };
    const j = p.job;
    wk.postMessage(j, j.allow ? [j.val.buffer, j.hole.buffer, j.allow.buffer] : [j.val.buffer, j.hole.buffer]);
  });
}

// ------------------------------------------------------------ selection masks

/** The mask grown by `r` pixels. */
export function dilate(mask: HTMLCanvasElement, r: number): HTMLCanvasElement {
  const out = cloneCanvas(mask);
  if (r <= 0) return out;
  const x = ctx2d(out);
  for (const rr of [r, r * 0.7, r * 0.4]) {
    const n = Math.max(8, Math.min(256, Math.ceil((2 * Math.PI * rr) / 1.5)));
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      x.drawImage(mask, Math.cos(a) * rr, Math.sin(a) * rr);
    }
  }
  return out;
}

function invert(mask: HTMLCanvasElement): HTMLCanvasElement {
  const out = canvas(mask.width, mask.height);
  const x = ctx2d(out);
  x.fillRect(0, 0, out.width, out.height);
  x.globalCompositeOperation = "destination-out";
  x.drawImage(mask, 0, 0);
  return out;
}

/** The mask shrunk by `r` pixels. */
export function erode(mask: HTMLCanvasElement, r: number): HTMLCanvasElement {
  return r <= 0 ? cloneCanvas(mask) : invert(dilate(invert(mask), r));
}

/** Soft edges, `r` pixels wide. */
export function feather(mask: HTMLCanvasElement, r: number): HTMLCanvasElement {
  const out = canvas(mask.width, mask.height);
  const x = ctx2d(out);
  x.filter = `blur(${Math.max(0.1, r / 2)}px)`;
  x.drawImage(mask, 0, 0);
  x.filter = "none";
  return out;
}

/** A band along the mask's edge (`inner` px inside, `outer` px outside). */
export function border(mask: HTMLCanvasElement, inner: number, outer: number): HTMLCanvasElement {
  const out = dilate(mask, outer);
  const x = ctx2d(out);
  x.globalCompositeOperation = "destination-out";
  x.drawImage(erode(mask, inner), 0, 0);
  return out;
}

// ------------------------------------------------------------ pixel adjustments

export type PixelAdjust = "levels" | "threshold" | "posterize" | "noise" | "mosaic" | "vibrance";

export function pixelAdjust(kind: PixelAdjust, src: HTMLCanvasElement, v: number[]): HTMLCanvasElement {
  const { width: w, height: h } = src;
  if (kind === "mosaic") {
    const cell = Math.max(1, v[0]);
    const small = canvas(Math.ceil(w / cell), Math.ceil(h / cell));
    const sx = ctx2d(small);
    sx.imageSmoothingQuality = "high";
    sx.drawImage(src, 0, 0, small.width, small.height);
    const out = canvas(w, h);
    const o = ctx2d(out);
    o.imageSmoothingEnabled = false;
    o.drawImage(small, 0, 0, small.width * cell, small.height * cell);
    return out;
  }
  const img = read(src);
  const d = img.data;
  if (kind === "levels") {
    const [ib, gam, iw, ob, ow] = v;
    const g = 100 / Math.max(1, gam);
    const f = (i: number) => ob + Math.pow(Math.min(1, Math.max(0, (i - ib) / Math.max(1, iw - ib))), g) * (ow - ob);
    for (let i = 0; i < d.length; i += 4) {
      d[i] = f(d[i]);
      d[i + 1] = f(d[i + 1]);
      d[i + 2] = f(d[i + 2]);
    }
  } else if (kind === "threshold") {
    for (let i = 0; i < d.length; i += 4) {
      const l = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      d[i] = d[i + 1] = d[i + 2] = l >= v[0] ? 255 : 0;
    }
  } else if (kind === "posterize") {
    const n = Math.max(2, v[0]) - 1;
    for (let i = 0; i < d.length; i += 4) for (let c = 0; c < 3; c++) d[i + c] = Math.round((d[i + c] / 255) * n) * (255 / n);
  } else if (kind === "noise") {
    const amt = v[0] * 1.6;
    const colour = v[1] / 100;
    const rand = rng(12345);
    for (let i = 0; i < d.length; i += 4) {
      const m = (rand() * 2 - 1) * amt;
      for (let c = 0; c < 3; c++) d[i + c] = d[i + c] + m * (1 - colour) + (rand() * 2 - 1) * amt * colour;
    }
  } else if (kind === "vibrance") {
    // boosts dull colours more than vivid ones
    const k = v[0] / 100;
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i],
        g = d[i + 1],
        b = d[i + 2];
      const max = Math.max(r, g, b);
      const avg = (r + g + b) / 3;
      const sat = (max - Math.min(r, g, b)) / 255;
      const amt = k * (1 - sat) * 1.5;
      d[i] = r + (r - avg) * amt;
      d[i + 1] = g + (g - avg) * amt;
      d[i + 2] = b + (b - avg) * amt;
    }
  }
  return pixCanvas(img);
}
