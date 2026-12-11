// Low light: a dark, flat webcam picture made brighter and clearer before MediaPipe looks at it. The levels (black
// point, white point, gamma) come from a small histogram of the picture's brightness and move slowly, so they do not
// pump. "strong" also blends each pixel with the last frame's where it barely changed (the noise of a dark sensor),
// and leaves moving parts alone (no smear on a turning head). Backlight (a bright window behind a dark face) gets a
// local contrast: each part of the picture lifted or dimmed toward mid-grey by its own neighbourhood. The face's cut
// (see crop.ts) is graded by its own histogram, so a dark face in a bright room comes up as well.

export type Enhance = "off" | "auto" | "strong";

export interface Levels {
  /** 0…1 of the brightness: below lo is black, above hi is white, gamma bends the middle (< 1 brightens) */
  lo: number;
  hi: number;
  gamma: number;
}

export const NO_LEVELS: Levels = { lo: 0, hi: 1, gamma: 1 };

/**
 * The levels for a picture whose brightness histogram (256 bins) is `hist`. "auto" lifts only a dark or flat picture
 * (a lit one is left as it is); "strong" always stretches it to the full range with its middle near mid-grey.
 */
export function levelsOf(hist: ArrayLike<number>, mode: Enhance): Levels {
  if (mode === "off") return { ...NO_LEVELS };
  let n = 0;
  for (let i = 0; i < 256; i++) n += hist[i];
  if (n <= 0) return { ...NO_LEVELS };
  const at = (part: number) => {
    let s = 0;
    for (let i = 0; i < 256; i++) {
      s += hist[i];
      if (s >= part * n) return i / 255;
    }
    return 1;
  };
  let mean = 0;
  for (let i = 0; i < 256; i++) mean += (hist[i] * i) / 255;
  mean /= n;
  const lo0 = at(0.01),
    hi0 = at(0.995);
  const dark = mean < 0.38 || hi0 - lo0 < 0.55;
  if (mode === "auto" && !dark) return { ...NO_LEVELS };
  // never stretch a nearly flat picture by more than ×6 (it would be all noise)
  let lo = lo0,
    hi = Math.max(hi0, lo0 + 1 / 6);
  if (hi > 1) {
    hi = 1;
    lo = Math.min(lo, 1 - 1 / 6);
  }
  const m = Math.min(0.95, Math.max(0.02, (mean - lo) / (hi - lo)));
  // the middle to about 0.45 (0.5 when strong)
  const want = mode === "strong" ? 0.5 : 0.45;
  const gamma = Math.min(1.4, Math.max(0.35, Math.log(want) / Math.log(m)));
  return { lo, hi, gamma };
}

/** A 256-entry table for the levels (applied to each of R, G, B). */
export function lutOf(l: Levels): Uint8ClampedArray {
  const out = new Uint8ClampedArray(256);
  const span = Math.max(1e-3, l.hi - l.lo);
  for (let i = 0; i < 256; i++) {
    const v = Math.min(1, Math.max(0, (i / 255 - l.lo) / span));
    out[i] = Math.round(Math.pow(v, l.gamma) * 255);
  }
  return out;
}

/** The brightness histogram of RGBA pixels, one in every `step` pixels. */
export function histOf(px: Uint8ClampedArray, step = 7): Uint32Array {
  const h = new Uint32Array(256);
  for (let i = 0; i < px.length; i += 4 * step) h[(px[i] * 77 + px[i + 1] * 150 + px[i + 2] * 29) >> 8]++;
  return h;
}

/** Mean brightness (0…1) of each of `n` columns × as many rows as keep the tiles square, row by row. */
export function tileMeans(px: Uint8ClampedArray, w: number, h: number, n: number): { cols: number; rows: number; m: Float32Array } {
  const cols = Math.max(1, Math.min(n, w)),
    rows = Math.max(1, Math.min(h, Math.round((n * h) / w)));
  const sum = new Float32Array(cols * rows),
    cnt = new Float32Array(cols * rows);
  // every other pixel of every other row is plenty for a mean
  for (let y = 0; y < h; y += 2) {
    const ty = Math.min(rows - 1, Math.floor((y * rows) / h));
    for (let x = 0; x < w; x += 2) {
      const i = (y * w + x) * 4;
      const t = ty * cols + Math.min(cols - 1, Math.floor((x * cols) / w));
      sum[t] += (px[i] * 77 + px[i + 1] * 150 + px[i + 2] * 29) / 65280;
      cnt[t]++;
    }
  }
  for (let i = 0; i < sum.length; i++) sum[i] = cnt[i] ? sum[i] / cnt[i] : 0.5;
  return { cols, rows, m: sum };
}

/** Backlight: a good part of the picture very bright while another good part is dark (a window behind a face). */
export function backlitOf(t: { m: Float32Array }): boolean {
  const v = Array.from(t.m).sort((a, b) => a - b);
  if (v.length < 4) return false;
  const p = (q: number) => v[Math.min(v.length - 1, Math.floor(q * v.length))];
  return p(0.88) > 0.72 && p(0.25) < 0.3 && p(0.88) - p(0.25) > 0.42;
}

/** How much one tile of mean brightness `m` is lifted (or a glaring one dimmed): toward mid-grey, by half. */
export function tileGain(m: number): number {
  return Math.min(2.6, Math.max(0.7, Math.sqrt(0.45 / Math.max(0.03, m))));
}

/**
 * Evens out light and shade: each pixel scaled by its neighbourhood's gain (tiles about 1/16 of the width, blended
 * smoothly between their middles), `amount` 0…1 of it. A face in front of a bright window comes up, the window down.
 */
export function localContrast(px: Uint8ClampedArray, w: number, h: number, amount: number) {
  const t = tileMeans(px, w, h, 16);
  const { cols, rows } = t;
  const g = new Float32Array(t.m.length);
  for (let i = 0; i < g.length; i++) g[i] = 1 + (tileGain(t.m[i]) - 1) * amount;
  const tw = w / cols,
    th = h / rows;
  for (let y = 0; y < h; y++) {
    const fy = Math.min(rows - 1, Math.max(0, (y + 0.5) / th - 0.5));
    const y0 = Math.floor(fy),
      y1 = Math.min(rows - 1, y0 + 1),
      ky = fy - y0;
    for (let x = 0; x < w; x++) {
      const fx = Math.min(cols - 1, Math.max(0, (x + 0.5) / tw - 0.5));
      const x0 = Math.floor(fx),
        x1 = Math.min(cols - 1, x0 + 1),
        kx = fx - x0;
      const a = g[y0 * cols + x0] + (g[y0 * cols + x1] - g[y0 * cols + x0]) * kx,
        b = g[y1 * cols + x0] + (g[y1 * cols + x1] - g[y1 * cols + x0]) * kx;
      const k = a + (b - a) * ky;
      const i = (y * w + x) * 4;
      px[i] = px[i] * k;
      px[i + 1] = px[i + 1] * k;
      px[i + 2] = px[i + 2] * k;
    }
  }
}

/** One picture's grading: its own levels (eased) and, when strong, its last frame for the denoise. */
class Grade {
  readonly canvas: HTMLCanvasElement;
  readonly ctx: CanvasRenderingContext2D;
  levels: Levels = { ...NO_LEVELS };
  private prev: Uint8ClampedArray | null = null;
  private frame = 0;
  gain = 1;
  /** backlight seen (the local contrast is on) */
  backlit = false;

  constructor() {
    this.canvas = document.createElement("canvas");
    this.ctx = this.canvas.getContext("2d", { willReadFrequently: true })!;
  }

  size(w: number, h: number) {
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.prev = null;
    }
  }

  /** Grades what was just drawn on the canvas (`local`: may even out light and shade across it, against backlight). */
  run(mode: Enhance, local: boolean) {
    const w = this.canvas.width,
      hh = this.canvas.height;
    if (mode === "off") {
      this.gain = 1;
      this.prev = null;
      this.backlit = false;
      return;
    }
    const img = this.ctx.getImageData(0, 0, w, hh);
    const px = img.data;
    // the levels every 4th frame, eased (no pumping)
    if (this.frame++ % 4 === 0) {
      const want = levelsOf(histOf(px), mode);
      const e = 0.25;
      this.levels = {
        lo: this.levels.lo + (want.lo - this.levels.lo) * e,
        hi: this.levels.hi + (want.hi - this.levels.hi) * e,
        gamma: this.levels.gamma + (want.gamma - this.levels.gamma) * e,
      };
      this.gain = (1 / Math.max(0.05, this.levels.hi - this.levels.lo)) * (1 / this.levels.gamma);
      this.backlit = local && (mode === "strong" || backlitOf(tileMeans(px, w, hh, 12)));
    }
    const lut = lutOf(this.levels);
    const strong = mode === "strong";
    const prev = this.prev;
    for (let i = 0; i < px.length; i += 4) {
      let r = lut[px[i]],
        g = lut[px[i + 1]],
        b = lut[px[i + 2]];
      if (strong && prev) {
        // still pixels keep 60% of the last frame (noise averages out); moving ones are taken as they are
        const d = Math.abs(r - prev[i]) + Math.abs(g - prev[i + 1]) + Math.abs(b - prev[i + 2]);
        if (d < 48) {
          const k2 = 0.6 * (1 - d / 48);
          r += (prev[i] - r) * k2;
          g += (prev[i + 1] - g) * k2;
          b += (prev[i + 2] - b) * k2;
        }
      }
      px[i] = r;
      px[i + 1] = g;
      px[i + 2] = b;
    }
    if (local && this.backlit) localContrast(px, w, hh, strong ? 1 : 0.75);
    this.prev = strong ? new Uint8ClampedArray(px) : null;
    this.ctx.putImageData(img, 0, 0);
  }
}

/** Turns the camera's picture into the ones the trackers see (and the panel shows): the whole of it, and the face. */
export class Enhancer {
  mode: Enhance = "auto";
  private full = new Grade();
  private face = new Grade();
  /** the whole picture as graded (the panel shows it) */
  get canvas() {
    return this.full.canvas;
  }
  /** how much it lifts now (for the panel: 1 is unchanged) */
  get gain() {
    return Math.max(this.full.gain, this.face.gain);
  }
  /** backlight was seen (the local contrast is on) */
  get backlit() {
    return this.full.backlit;
  }

  /** The whole picture to track, at most 640 wide. */
  process(video: HTMLVideoElement | HTMLCanvasElement): HTMLCanvasElement {
    const vw = video instanceof HTMLVideoElement ? video.videoWidth : video.width,
      vh = video instanceof HTMLVideoElement ? video.videoHeight : video.height;
    // trackers need no more than 640 wide; it keeps the pixel work small
    const k = Math.min(1, 640 / Math.max(1, vw));
    const w = Math.max(1, Math.round(vw * k)),
      hh = Math.max(1, Math.round(vh * k));
    this.full.size(w, hh);
    this.full.ctx.drawImage(video, 0, 0, w, hh);
    this.full.run(this.mode, true);
    return this.full.canvas;
  }

  /** A square of the camera's full picture, `out` pixels on a side, graded by what is in it (the face, mostly). */
  crop(video: HTMLVideoElement | HTMLCanvasElement, sx: number, sy: number, size: number, out: number): HTMLCanvasElement {
    this.face.size(out, out);
    this.face.ctx.drawImage(video, sx, sy, size, size, 0, 0, out, out);
    this.face.run(this.mode, false);
    return this.face.canvas;
  }

  /** The face's cut was lost or moved far: its levels start again from the whole picture's. */
  resetFace() {
    this.face.levels = { ...this.full.levels };
  }
}

/** Asks the camera itself for longer exposure and more gain where it lets us (many webcams do through the browser). */
export async function brightenTrack(track: MediaStreamTrack, on: boolean): Promise<boolean> {
  const caps = (track.getCapabilities?.() ?? {}) as Record<string, unknown>;
  const adv: Record<string, unknown> = {};
  const modes = caps.exposureMode as string[] | undefined;
  if (modes?.includes("continuous")) adv.exposureMode = "continuous";
  const comp = caps.exposureCompensation as { min: number; max: number } | undefined;
  if (comp) adv.exposureCompensation = on ? Math.min(comp.max, comp.min + (comp.max - comp.min) * 0.75) : (comp.min + comp.max) / 2;
  if (!Object.keys(adv).length) return false;
  try {
    await track.applyConstraints({ advanced: [adv as MediaTrackConstraintSet] });
    return true;
  } catch {
    return false;
  }
}
