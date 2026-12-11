// Several pictures into one: Auto-Align Layers (corner features matched between pictures, a homography found by
// RANSAC), Auto-Blend Layers (panorama seams or the sharpest parts of a focus stack, as layer masks), Photomerge
// (aligned and blended into a panorama) and Merge to HDR (exposure fusion of bracketed shots).
import { canvas, ctx2d, deepMode, newPix, pixCanvas, readPx, type Px } from "./doc";
import { applyH, homography, type P } from "./warps";

// `readPx` numbers: 16-bit layers keep their precision
const pixelsOf = (c: HTMLCanvasElement) => readPx(c);

interface Grey {
  d: Float32Array;
  w: number;
  h: number;
  /** grey pixel → picture pixel */
  s: number;
  /** where the picture is transparent (no features there) */
  a: Float32Array;
}
function greyOf(c: HTMLCanvasElement, max = 900): Grey {
  const s = Math.min(1, max / Math.max(c.width, c.height));
  const w = Math.max(8, Math.round(c.width * s)),
    h = Math.max(8, Math.round(c.height * s));
  const t = canvas(w, h);
  const g = ctx2d(t);
  g.imageSmoothingQuality = "high";
  g.drawImage(c, 0, 0, w, h);
  const p = pixelsOf(t);
  const d = new Float32Array(w * h),
    a = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    d[i] = (p[i * 4] * 0.299 + p[i * 4 + 1] * 0.587 + p[i * 4 + 2] * 0.114) / 255;
    a[i] = p[i * 4 + 3] / 255;
  }
  return { d: blur(d, w, h, 1), w, h, s: 1 / s, a };
}
function blur(d: Float32Array, w: number, h: number, r: number): Float32Array {
  // a box blur twice (close to a Gaussian)
  let src = d;
  for (let pass = 0; pass < 2; pass++) {
    const tmp = new Float32Array(w * h),
      out = new Float32Array(w * h);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        let s = 0,
          n = 0;
        for (let k = -r; k <= r; k++) {
          const xx = x + k;
          if (xx >= 0 && xx < w) {
            s += src[y * w + xx];
            n++;
          }
        }
        tmp[y * w + x] = s / n;
      }
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        let s = 0,
          n = 0;
        for (let k = -r; k <= r; k++) {
          const yy = y + k;
          if (yy >= 0 && yy < h) {
            s += tmp[yy * w + x];
            n++;
          }
        }
        out[y * w + x] = s / n;
      }
    src = out;
  }
  return src;
}

// ------------------------------------------------------------ features

interface Feat {
  x: number;
  y: number;
  v: Float32Array;
}
const R = 6; // descriptor radius (samples every 2 px)
function features(g: Grey, max = 900): Feat[] {
  const { d, w, h, a } = g;
  // Harris response
  const ixx = new Float32Array(w * h),
    iyy = new Float32Array(w * h),
    ixy = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx = d[i + 1] - d[i - 1],
        gy = d[i + w] - d[i - w];
      ixx[i] = gx * gx;
      iyy[i] = gy * gy;
      ixy[i] = gx * gy;
    }
  const sxx = blur(ixx, w, h, 2),
    syy = blur(iyy, w, h, 2),
    sxy = blur(ixy, w, h, 2);
  const resp = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) resp[i] = sxx[i] * syy[i] - sxy[i] * sxy[i] - 0.05 * (sxx[i] + syy[i]) ** 2;
  // local maxima away from the border and from transparent parts, strongest first
  const m = 2 * R + 2;
  const cand: [number, number, number][] = [];
  for (let y = m; y < h - m; y++)
    for (let x = m; x < w - m; x++) {
      const i = y * w + x;
      const r = resp[i];
      if (r <= 1e-7 || a[i] < 0.99) continue;
      let top = true;
      for (let dy = -3; dy <= 3 && top; dy++) for (let dx = -3; dx <= 3; dx++) if ((dx || dy) && resp[i + dy * w + dx] > r) { top = false; break; }
      if (top) cand.push([r, x, y]);
    }
  cand.sort((p, q) => q[0] - p[0]);
  // spread them out: keep the strongest per cell of a grid
  const cell = Math.max(8, Math.round(Math.sqrt((w * h) / max)));
  const used = new Set<number>();
  const out: Feat[] = [];
  for (const [, x, y] of cand) {
    const key = Math.floor(y / cell) * 100000 + Math.floor(x / cell);
    if (used.has(key)) continue;
    used.add(key);
    const v = new Float32Array((2 * R + 1) ** 2);
    let k = 0,
      mean = 0;
    for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) mean += v[k++] = d[(y + dy) * w + x + dx];
    mean /= v.length;
    let sd = 0;
    for (let i = 0; i < v.length; i++) sd += (v[i] -= mean) ** 2;
    sd = Math.sqrt(sd) || 1;
    for (let i = 0; i < v.length; i++) v[i] /= sd;
    out.push({ x: x * g.s, y: y * g.s, v });
    if (out.length >= max) break;
  }
  return out;
}

/** Pairs (a in A, b in B) whose descriptors match both ways and clearly better than the runner-up. */
function matches(A: Feat[], B: Feat[]): [P, P][] {
  const best = (f: Feat, list: Feat[]) => {
    let b1 = -1,
      d1 = Infinity,
      d2 = Infinity;
    list.forEach((g, j) => {
      let s = 0;
      for (let i = 0; i < f.v.length; i++) s += (f.v[i] - g.v[i]) ** 2;
      if (s < d1) {
        d2 = d1;
        d1 = s;
        b1 = j;
      } else if (s < d2) d2 = s;
    });
    return { j: b1, ok: d1 < 0.7 * 0.7 * d2 };
  };
  const out: [P, P][] = [];
  A.forEach((f, i) => {
    const m = best(f, B);
    if (!m.ok || m.j < 0) return;
    if (best(B[m.j], A).j !== i) return;
    out.push([[f.x, f.y], [B[m.j].x, B[m.j].y]]);
  });
  return out;
}

/** The homography from B's pixels to A's, found by RANSAC over the matched pairs (null when they do not agree). */
function ransac(pairs: [P, P][], tol: number, affineOnly = false): { H: number[]; n: number } | null {
  if (pairs.length < 4) return null;
  let best: number[] | null = null,
    bestN = 0;
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const inliers = (H: number[]) => pairs.filter(([a, b]) => {
    const p = applyH(H, b[0], b[1]);
    return Math.hypot(p[0] - a[0], p[1] - a[1]) < tol;
  });
  for (let it = 0; it < 1500; it++) {
    const ix = new Set<number>();
    while (ix.size < 4) ix.add(Math.floor(rnd() * pairs.length));
    const s = [...ix].map((i) => pairs[i]);
    const H = homography(s.map((p) => p[1]), s.map((p) => p[0]));
    if (H.some((v) => !isFinite(v))) continue;
    if (affineOnly && (Math.abs(H[6]) > 1e-3 || Math.abs(H[7]) > 1e-3)) continue;
    const n = inliers(H).length;
    if (n > bestN) {
      bestN = n;
      best = H;
    }
  }
  if (!best || bestN < Math.max(8, pairs.length * 0.15)) return null;
  // refit on all inliers (least squares through the normal equations of the 8-parameter form)
  const inl = inliers(best);
  return { H: refit(inl) ?? best, n: inl.length };
}
function refit(pairs: [P, P][]): number[] | null {
  const n = 8;
  const A = Array.from({ length: n }, () => new Array(n).fill(0));
  const b = new Array(n).fill(0);
  for (const [[u, v], [x, y]] of pairs)
    for (const [row, rhs] of [[[x, y, 1, 0, 0, 0, -u * x, -u * y], u], [[0, 0, 0, x, y, 1, -v * x, -v * y], v]] as [number[], number][]) {
      for (let i = 0; i < n; i++) {
        b[i] += row[i] * rhs;
        for (let j = 0; j < n; j++) A[i][j] += row[i] * row[j];
      }
    }
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    [A[c], A[p]] = [A[p], A[c]];
    [b[c], b[p]] = [b[p], b[c]];
    if (Math.abs(A[c][c]) < 1e-12) return null;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = A[r][c] / A[c][c];
      for (let k = c; k < n; k++) A[r][k] -= f * A[c][k];
      b[r] -= f * b[c];
    }
  }
  return [...b.map((v, i) => v / A[i][i]), 1];
}

/** The homography taking `mov`'s pixels onto `ref`'s (null when no match was found). */
export function alignHomography(ref: HTMLCanvasElement, mov: HTMLCanvasElement, affineOnly = false): number[] | null {
  const ga = greyOf(ref),
    gb = greyOf(mov);
  const pairs = matches(features(ga), features(gb));
  const r = ransac(pairs, Math.max(2, 3 * Math.max(ga.s, gb.s)), affineOnly);
  return r?.H ?? null;
}

/** `src` drawn through the homography `Hm` (src → out) onto an `w`×`h` canvas shifted by (ox, oy). */
export function warpByH(src: HTMLCanvasElement, Hm: number[], w: number, h: number, ox = 0, oy = 0): HTMLCanvasElement {
  const inv = invert(Hm);
  const S = pixelsOf(src);
  const W = src.width,
    H = src.height;
  const out = newPix(w, h);
  const O = out.data;
  // only where the picture lands
  const cs = [[0, 0], [W, 0], [W, H], [0, H]].map(([x, y]) => applyH(Hm, x, y));
  const x0 = Math.max(0, Math.floor(Math.min(...cs.map((p) => p[0])) - ox)),
    x1 = Math.min(w, Math.ceil(Math.max(...cs.map((p) => p[0])) - ox));
  const y0 = Math.max(0, Math.floor(Math.min(...cs.map((p) => p[1])) - oy)),
    y1 = Math.min(h, Math.ceil(Math.max(...cs.map((p) => p[1])) - oy));
  for (let y = y0; y < y1; y++)
    for (let x = x0; x < x1; x++) {
      const [sx, sy] = applyH(inv, x + ox + 0.5, y + oy + 0.5);
      const fx = sx - 0.5,
        fy = sy - 0.5;
      const xa = Math.floor(fx),
        ya = Math.floor(fy);
      if (xa < -1 || ya < -1 || xa >= W || ya >= H) continue;
      const tx = fx - xa,
        ty = fy - ya;
      let r = 0,
        g = 0,
        b = 0,
        a = 0;
      for (let n = 0; n < 4; n++) {
        const xx = xa + (n & 1),
          yy = ya + (n >> 1);
        if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
        const wt = (n & 1 ? tx : 1 - tx) * (n >> 1 ? ty : 1 - ty);
        const j = (yy * W + xx) * 4;
        const al = S[j + 3] * wt;
        r += S[j] * al;
        g += S[j + 1] * al;
        b += S[j + 2] * al;
        a += al;
      }
      const o = (y * w + x) * 4;
      O[o] = a ? r / a : 0;
      O[o + 1] = a ? g / a : 0;
      O[o + 2] = a ? b / a : 0;
      O[o + 3] = a;
    }
  return pixCanvas(out);
}
export function invert(m: number[]): number[] {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h,
    B = -(d * i - f * g),
    C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det, B / det, (a * i - c * g) / det, -(a * f - c * d) / det, C / det, -(a * h - b * g) / det, (a * e - b * d) / det];
}
const mul = (p: number[], q: number[]): number[] => {
  const r = new Array(9).fill(0);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) r[i * 3 + j] += p[i * 3 + k] * q[k * 3 + j];
  return r.map((v) => v / r[8]);
};

// ------------------------------------------------------------ blending masks

/** Panorama masks: each pixel goes to the picture whose edge is farthest away there (seams in overlaps). */
export function panoramaMasks(layers: HTMLCanvasElement[]): HTMLCanvasElement[] {
  const w = layers[0].width,
    h = layers[0].height;
  const dist = layers.map((c) => edgeDistance(pixelsOf(c), w, h));
  return masksFromScores(dist, w, h, 6);
}
/** Focus stack masks: each pixel goes to the picture that is sharpest there. */
export function stackMasks(layers: HTMLCanvasElement[]): HTMLCanvasElement[] {
  const w = layers[0].width,
    h = layers[0].height;
  const scores = layers.map((c) => {
    const p = pixelsOf(c);
    const g = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) g[i] = p[i * 4] * 0.299 + p[i * 4 + 1] * 0.587 + p[i * 4 + 2] * 0.114;
    const lap = new Float32Array(w * h);
    for (let y = 1; y < h - 1; y++)
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        lap[i] = p[i * 4 + 3] < 250 ? 0 : Math.abs(4 * g[i] - g[i - 1] - g[i + 1] - g[i - w] - g[i + w]);
      }
    // local energy, so the choice follows areas rather than single pixels
    return blur(blur(lap, w, h, 4), w, h, 4);
  });
  return masksFromScores(scores, w, h, 3);
}
function edgeDistance(p: Px, w: number, h: number): Float32Array {
  // two-pass chamfer distance to the nearest transparent pixel (or the border)
  const d = new Float32Array(w * h);
  const BIG = 1e9;
  for (let i = 0; i < w * h; i++) d[i] = p[i * 4 + 3] > 127 ? BIG : 0;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!d[i]) continue;
      let v = Math.min(d[i], x ? d[i - 1] + 1 : 1, y ? d[i - w] + 1 : 1);
      if (x && y) v = Math.min(v, d[i - w - 1] + 1.414);
      if (x < w - 1 && y) v = Math.min(v, d[i - w + 1] + 1.414);
      d[i] = v;
    }
  for (let y = h - 1; y >= 0; y--)
    for (let x = w - 1; x >= 0; x--) {
      const i = y * w + x;
      if (!d[i]) continue;
      let v = Math.min(d[i], x < w - 1 ? d[i + 1] + 1 : 1, y < h - 1 ? d[i + w] + 1 : 1);
      if (x < w - 1 && y < h - 1) v = Math.min(v, d[i + w + 1] + 1.414);
      if (x && y < h - 1) v = Math.min(v, d[i + w - 1] + 1.414);
      d[i] = v;
    }
  return d;
}
function masksFromScores(scores: Float32Array[], w: number, h: number, soft: number): HTMLCanvasElement[] {
  const n = scores.length;
  const win = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    let b = 0;
    for (let k = 1; k < n; k++) if (scores[k][i] > scores[b][i]) b = k;
    win[i] = b;
  }
  return scores.map((sc, k) => {
    // layers stack bottom first: a layer also covers where an upper one won (that one hides it there),
    // so the soft edge only fades into lower layers and never leaves a gap
    let m: Float32Array = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) m[i] = win[i] >= k ? 1 : 0;
    m = blur(m, w, h, soft);
    // nothing outside the picture's own pixels
    const img = new ImageData(w, h);
    for (let i = 0; i < w * h; i++) {
      const v = sc[i] > 0 ? Math.round(m[i] * 255) : 0;
      img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = v;
      img.data[i * 4 + 3] = 255;
    }
    return pixCanvas(img);
  });
}

// ------------------------------------------------------------ panorama

/** Photomerge: the pictures aligned to each other and placed on one canvas (planar), with their masks. */
export function photomerge(pics: HTMLCanvasElement[]): { w: number; h: number; layers: HTMLCanvasElement[]; masks: HTMLCanvasElement[]; failed: number } | null {
  if (pics.length < 2) return null;
  // the middle picture is the reference; the others chain to their neighbour towards it
  const mid = Math.floor(pics.length / 2);
  const Hs: (number[] | null)[] = pics.map(() => null);
  Hs[mid] = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  let failed = 0;
  for (let i = mid + 1; i < pics.length; i++) {
    const h = alignHomography(pics[i - 1], pics[i]);
    Hs[i] = h && Hs[i - 1] ? mul(Hs[i - 1]!, h) : null;
    if (!Hs[i]) failed++;
  }
  for (let i = mid - 1; i >= 0; i--) {
    const h = alignHomography(pics[i + 1], pics[i]);
    Hs[i] = h && Hs[i + 1] ? mul(Hs[i + 1]!, h) : null;
    if (!Hs[i]) failed++;
  }
  const ok = pics.map((p, i) => ({ p, H: Hs[i] })).filter((x) => x.H) as { p: HTMLCanvasElement; H: number[] }[];
  if (ok.length < 2) return null;
  // the canvas: all the corners (limited, so a bad match cannot make it enormous)
  const pts = ok.flatMap(({ p, H }) => [[0, 0], [p.width, 0], [p.width, p.height], [0, p.height]].map(([x, y]) => applyH(H, x, y)));
  const ref = pics[mid];
  const lim = 6 * Math.max(ref.width, ref.height);
  const x0 = Math.max(-lim, Math.floor(Math.min(...pts.map((p) => p[0])))),
    y0 = Math.max(-lim, Math.floor(Math.min(...pts.map((p) => p[1]))));
  const x1 = Math.min(lim, Math.ceil(Math.max(...pts.map((p) => p[0])))),
    y1 = Math.min(lim, Math.ceil(Math.max(...pts.map((p) => p[1]))));
  const w = x1 - x0,
    h = y1 - y0;
  const layers = ok.map(({ p, H }) => warpByH(p, H, w, h, x0, y0));
  return { w, h, layers, masks: panoramaMasks(layers), failed };
}

// ------------------------------------------------------------ exposure fusion (Merge to HDR)

type Img = { r: Float32Array; g: Float32Array; b: Float32Array; w: number; h: number };
function down(a: Float32Array, w: number, h: number): [Float32Array, number, number] {
  const nw = Math.max(1, (w + 1) >> 1),
    nh = Math.max(1, (h + 1) >> 1);
  const b = blur(a, w, h, 1);
  const o = new Float32Array(nw * nh);
  for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) o[y * nw + x] = b[Math.min(h - 1, y * 2) * w + Math.min(w - 1, x * 2)];
  return [o, nw, nh];
}
function up(a: Float32Array, w: number, h: number, W: number, H: number): Float32Array {
  const o = new Float32Array(W * H);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const fx = Math.min(w - 1, (x + 0.5) / 2 - 0.5),
        fy = Math.min(h - 1, (y + 0.5) / 2 - 0.5);
      const xa = Math.max(0, Math.floor(fx)),
        ya = Math.max(0, Math.floor(fy));
      const xb = Math.min(w - 1, xa + 1),
        yb = Math.min(h - 1, ya + 1);
      const tx = Math.max(0, fx - xa),
        ty = Math.max(0, fy - ya);
      o[y * W + x] = (a[ya * w + xa] * (1 - tx) + a[ya * w + xb] * tx) * (1 - ty) + (a[yb * w + xa] * (1 - tx) + a[yb * w + xb] * tx) * ty;
    }
  return o;
}
function gaussPyr(a: Float32Array, w: number, h: number, n: number) {
  const out: { d: Float32Array; w: number; h: number }[] = [{ d: a, w, h }];
  for (let i = 1; i < n; i++) {
    const p = out[i - 1];
    const [d, nw, nh] = down(p.d, p.w, p.h);
    out.push({ d, w: nw, h: nh });
  }
  return out;
}
function lapPyr(a: Float32Array, w: number, h: number, n: number) {
  const g = gaussPyr(a, w, h, n);
  return g.map((lv, i) => {
    if (i === n - 1) return lv;
    const u = up(g[i + 1].d, g[i + 1].w, g[i + 1].h, lv.w, lv.h);
    const d = new Float32Array(lv.d.length);
    for (let k = 0; k < d.length; k++) d[k] = lv.d[k] - u[k];
    return { d, w: lv.w, h: lv.h };
  });
}

/**
 * Exposure fusion (Mertens): each picture weighted per pixel by contrast, saturation and good exposure,
 * blended through Laplacian pyramids so there are no seams or halos. `focus` weights by contrast alone (a focus stack).
 */
export function fuse(pics: HTMLCanvasElement[], focus = false): HTMLCanvasElement {
  const w = pics[0].width,
    h = pics[0].height;
  const imgs: Img[] = pics.map((c) => {
    const p = pixelsOf(c);
    const r = new Float32Array(w * h),
      g = new Float32Array(w * h),
      b = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) {
      r[i] = p[i * 4] / 255;
      g[i] = p[i * 4 + 1] / 255;
      b[i] = p[i * 4 + 2] / 255;
    }
    return { r, g, b, w, h };
  });
  const weights = imgs.map((im) => {
    const W = new Float32Array(w * h);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const l = (j: number) => im.r[j] * 0.299 + im.g[j] * 0.587 + im.b[j] * 0.114;
        const c = x > 0 && y > 0 && x < w - 1 && y < h - 1 ? Math.abs(4 * l(i) - l(i - 1) - l(i + 1) - l(i - w) - l(i + w)) : 0;
        if (focus) {
          W[i] = c;
          continue;
        }
        const m = (im.r[i] + im.g[i] + im.b[i]) / 3;
        const s = Math.sqrt(((im.r[i] - m) ** 2 + (im.g[i] - m) ** 2 + (im.b[i] - m) ** 2) / 3);
        const e = Math.exp(-((im.r[i] - 0.5) ** 2) / 0.08) * Math.exp(-((im.g[i] - 0.5) ** 2) / 0.08) * Math.exp(-((im.b[i] - 0.5) ** 2) / 0.08);
        W[i] = (c + 0.02) * (s + 0.02) * e + 1e-12;
      }
    return focus ? blur(blur(W, w, h, 3), w, h, 3) : W;
  });
  // normalise; a focus stack takes the sharpest picture outright (soft weights would blur the result)
  for (let i = 0; i < w * h; i++) {
    if (focus) {
      let b = 0;
      for (let k = 1; k < weights.length; k++) if (weights[k][i] > weights[b][i]) b = k;
      for (let k = 0; k < weights.length; k++) weights[k][i] = k === b ? 1 : 0;
      continue;
    }
    let s = 0;
    for (const W of weights) s += W[i];
    for (const W of weights) W[i] /= s;
  }
  const levels = Math.max(1, Math.min(8, Math.floor(Math.log2(Math.min(w, h))) - 2));
  const out: Float32Array[] = [];
  for (const ch of ["r", "g", "b"] as const) {
    let acc: { d: Float32Array; w: number; h: number }[] | null = null;
    imgs.forEach((im, k) => {
      const L = lapPyr(im[ch], w, h, levels);
      const G = gaussPyr(weights[k], w, h, levels);
      if (!acc) acc = L.map((lv) => ({ d: new Float32Array(lv.d.length), w: lv.w, h: lv.h }));
      for (let n = 0; n < levels; n++) for (let i = 0; i < L[n].d.length; i++) acc![n].d[i] += L[n].d[i] * G[n].d[i];
    });
    // collapse the pyramid
    const A = acc! as { d: Float32Array; w: number; h: number }[];
    let cur = A[levels - 1].d;
    for (let n = levels - 2; n >= 0; n--) {
      const u = up(cur, A[n + 1].w, A[n + 1].h, A[n].w, A[n].h);
      for (let i = 0; i < u.length; i++) u[i] += A[n].d[i];
      cur = u;
    }
    out.push(cur);
  }
  // 16-bit in a 16-bit document
  const img = newPix(w, h, deepMode());
  for (let i = 0; i < w * h; i++) {
    img.data[i * 4] = Math.max(0, Math.min(255, out[0][i] * 255));
    img.data[i * 4 + 1] = Math.max(0, Math.min(255, out[1][i] * 255));
    img.data[i * 4 + 2] = Math.max(0, Math.min(255, out[2][i] * 255));
    img.data[i * 4 + 3] = 255;
  }
  return pixCanvas(img);
}

/** Bracketed shots aligned to the middle one (hand-held), then fused. */
export function mergeHdr(pics: HTMLCanvasElement[]): HTMLCanvasElement {
  const mid = Math.floor(pics.length / 2);
  const ref = pics[mid];
  const al = pics.map((p, i) => {
    if (i === mid) return p;
    const H = alignHomography(ref, p, true);
    if (!H) return p;
    const out = warpByH(p, H, ref.width, ref.height);
    // where the shifted shot does not reach, use the reference
    const g = ctx2d(out);
    g.globalCompositeOperation = "destination-over";
    g.drawImage(ref, 0, 0);
    return out;
  });
  return fuse(al.map((p) => (p.width === ref.width && p.height === ref.height ? p : (() => {
    const c = canvas(ref.width, ref.height);
    ctx2d(c).drawImage(p, 0, 0, ref.width, ref.height);
    return c;
  })())));
}
