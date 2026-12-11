// Camera tracking (match moving), the arithmetic: following points through video frames (corners found where the
// picture has texture both ways, then pyramidal Lucas–Kanade with a forward–backward check), and solving the camera
// from them (two views through the essential matrix, more views by resection, everything refined together by bundle
// adjustment; or a camera that only turns, when it stands on a tripod). Plain numbers, no scene objects: tested apart.
//
// Cameras use the vision convention here: x right, y down, looking along +z; a camera is R, t with x_cam = R·X + t.

// ------------------------------------------------------------ pictures

export interface Gray {
  w: number;
  h: number;
  d: Float32Array;
}

/** A picture's brightness 0…1. */
export function grayOf(px: Uint8ClampedArray, w: number, h: number): Gray {
  const d = new Float32Array(w * h);
  for (let i = 0, j = 0; i < d.length; i++, j += 4) d[i] = (0.299 * px[j] + 0.587 * px[j + 1] + 0.114 * px[j + 2]) / 255;
  return { w, h, d };
}

/** Half size by averaging 2×2 (after a light blur), `levels` pictures from full size down. */
export function pyramid(g: Gray, levels: number): Gray[] {
  const out = [g];
  for (let l = 1; l < levels; l++) {
    const a = out[l - 1];
    const w = Math.max(1, a.w >> 1),
      h = Math.max(1, a.h >> 1);
    if (w < 16 || h < 16) break;
    const d = new Float32Array(w * h);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        let s = 0;
        // 4×4 tent around the 2×2 block
        for (let dy = -1; dy <= 2; dy++)
          for (let dx = -1; dx <= 2; dx++) {
            const k = (dx === -1 || dx === 2 ? 1 : 3) * (dy === -1 || dy === 2 ? 1 : 3);
            const sx = Math.min(a.w - 1, Math.max(0, 2 * x + dx)),
              sy = Math.min(a.h - 1, Math.max(0, 2 * y + dy));
            s += a.d[sy * a.w + sx] * k;
          }
        d[y * w + x] = s / 64;
      }
    out.push({ w, h, d });
  }
  return out;
}

/** Bilinear sample (edges extended). */
function at(g: Gray, x: number, y: number): number {
  x = Math.min(g.w - 1.001, Math.max(0, x));
  y = Math.min(g.h - 1.001, Math.max(0, y));
  const x0 = x | 0,
    y0 = y | 0,
    fx = x - x0,
    fy = y - y0;
  const i = y0 * g.w + x0;
  return (g.d[i] * (1 - fx) + g.d[i + 1] * fx) * (1 - fy) + (g.d[i + g.w] * (1 - fx) + g.d[i + g.w + 1] * fx) * fy;
}

/**
 * Corners worth following (Shi–Tomasi: the smaller eigenvalue of the gradient's structure), best first, at least
 * `minDist` apart and away from `taken` points. Spread over the picture: no cell of a coarse grid gets too many.
 */
export function corners(g: Gray, n: number, minDist: number, taken: [number, number][] = [], border = 12): [number, number][] {
  const { w, h, d } = g;
  const gx = new Float32Array(w * h),
    gy = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      gx[i] = (d[i + 1] - d[i - 1]) * 0.5;
      gy[i] = (d[i + w] - d[i - w]) * 0.5;
    }
  const score = new Float32Array(w * h);
  const r = 3;
  let best = 0;
  for (let y = border; y < h - border; y++)
    for (let x = border; x < w - border; x++) {
      let a = 0,
        b = 0,
        c = 0;
      for (let dy = -r; dy <= r; dy++)
        for (let dx = -r; dx <= r; dx++) {
          const i = (y + dy) * w + x + dx;
          a += gx[i] * gx[i];
          b += gx[i] * gy[i];
          c += gy[i] * gy[i];
        }
      const tr = (a + c) / 2;
      const m = tr - Math.sqrt(Math.max(0, tr * tr - (a * c - b * b)));
      score[y * w + x] = m;
      if (m > best) best = m;
    }
  // local maxima above a share of the best
  const cand: [number, number, number][] = [];
  const thr = Math.max(best * 0.01, 1e-5);
  for (let y = border; y < h - border; y++)
    for (let x = border; x < w - border; x++) {
      const s = score[y * w + x];
      if (s < thr) continue;
      let max = true;
      for (let dy = -2; dy <= 2 && max; dy++) for (let dx = -2; dx <= 2; dx++) if ((dx || dy) && score[(y + dy) * w + x + dx] > s) (max = false);
      if (max) cand.push([s, x, y]);
    }
  cand.sort((p, q) => q[0] - p[0]);
  const cell = Math.max(minDist, Math.sqrt((w * h) / Math.max(1, n)) * 0.9);
  const grid = new Map<string, [number, number][]>();
  const near = (x: number, y: number) => {
    const cx = Math.floor(x / cell),
      cy = Math.floor(y / cell);
    for (let a = -1; a <= 1; a++)
      for (let b = -1; b <= 1; b++) for (const [px, py] of grid.get(`${cx + a},${cy + b}`) ?? []) if ((px - x) ** 2 + (py - y) ** 2 < minDist * minDist) return true;
    return false;
  };
  const put = (x: number, y: number) => {
    const k = `${Math.floor(x / cell)},${Math.floor(y / cell)}`;
    (grid.get(k) ?? grid.set(k, []).get(k)!).push([x, y]);
  };
  taken.forEach(([x, y]) => put(x, y));
  const out: [number, number][] = [];
  // a cell holds at most two new points, so the picture's busiest part does not take them all
  const perCell = new Map<string, number>();
  for (const [, x, y] of cand) {
    if (out.length >= n) break;
    if (near(x, y)) continue;
    const k = `${Math.floor(x / cell)},${Math.floor(y / cell)}`;
    if ((perCell.get(k) ?? 0) >= 2) continue;
    perCell.set(k, (perCell.get(k) ?? 0) + 1);
    out.push([x, y]);
    put(x, y);
  }
  return out;
}

/** One point followed from `a` to `b` (pyramids of the two frames); null when it was lost. */
function lkOne(a: Gray[], b: Gray[], x: number, y: number, guess: [number, number], half: number): [number, number] | null {
  let gx = guess[0] / 2 ** (a.length - 1),
    gy = guess[1] / 2 ** (a.length - 1);
  const n = (2 * half + 1) ** 2;
  const T = new Float32Array(n),
    IX = new Float32Array(n),
    IY = new Float32Array(n);
  for (let l = a.length - 1; l >= 0; l--) {
    const A = a[l],
      B = b[l];
    const k = 2 ** l;
    const px = x / k,
      py = y / k;
    let gxx = 0,
      gxy = 0,
      gyy = 0;
    let i = 0;
    for (let dy = -half; dy <= half; dy++)
      for (let dx = -half; dx <= half; dx++, i++) {
        const sx = px + dx,
          sy = py + dy;
        T[i] = at(A, sx, sy);
        IX[i] = (at(A, sx + 1, sy) - at(A, sx - 1, sy)) * 0.5;
        IY[i] = (at(A, sx, sy + 1) - at(A, sx, sy - 1)) * 0.5;
        gxx += IX[i] * IX[i];
        gxy += IX[i] * IY[i];
        gyy += IY[i] * IY[i];
      }
    const det = gxx * gyy - gxy * gxy;
    const tr = (gxx + gyy) / 2;
    const minEig = tr - Math.sqrt(Math.max(0, tr * tr - det));
    if (minEig / n < 1e-6 || Math.abs(det) < 1e-12) return null;
    let vx = 0,
      vy = 0;
    for (let it = 0; it < 24; it++) {
      let bx = 0,
        by = 0;
      i = 0;
      for (let dy = -half; dy <= half; dy++)
        for (let dx = -half; dx <= half; dx++, i++) {
          const e = T[i] - at(B, px + gx + vx + dx, py + gy + vy + dy);
          bx += e * IX[i];
          by += e * IY[i];
        }
      const ux = (gyy * bx - gxy * by) / det,
        uy = (gxx * by - gxy * bx) / det;
      vx += ux;
      vy += uy;
      if (ux * ux + uy * uy < 1e-4) break;
    }
    if (l > 0) {
      gx = 2 * (gx + vx);
      gy = 2 * (gy + vy);
    } else {
      gx += vx;
      gy += vy;
    }
  }
  const nx = x + gx,
    ny = y + gy;
  const B0 = b[0];
  if (!Number.isFinite(nx) || nx < 2 || ny < 2 || nx > B0.w - 3 || ny > B0.h - 3) return null;
  return [nx, ny];
}

/**
 * Follows points from one frame to the next. A point is lost when following it back does not land where it started
 * (within `fb` pixels), or when its patch no longer looks like itself.
 */
export function lkTrack(a: Gray[], b: Gray[], pts: [number, number][], half = 7, fb = 0.8, guesses?: ([number, number] | null)[]): ([number, number] | null)[] {
  return pts.map(([x, y], i) => {
    const g = guesses?.[i] ?? [0, 0];
    const p = lkOne(a, b, x, y, g, half);
    if (!p) return null;
    const back = lkOne(b, a, p[0], p[1], [-(p[0] - x), -(p[1] - y)], half);
    if (!back || Math.hypot(back[0] - x, back[1] - y) > fb) return null;
    // the patches still alike (normalised cross-correlation)
    let sa = 0,
      sb = 0,
      saa = 0,
      sbb = 0,
      sab = 0,
      n = 0;
    for (let dy = -half; dy <= half; dy += 2)
      for (let dx = -half; dx <= half; dx += 2) {
        const u = at(a[0], x + dx, y + dy),
          v = at(b[0], p[0] + dx, p[1] + dy);
        sa += u;
        sb += v;
        saa += u * u;
        sbb += v * v;
        sab += u * v;
        n++;
      }
    const cov = sab - (sa * sb) / n,
      va = saa - (sa * sa) / n,
      vb = sbb - (sb * sb) / n;
    if (va < 1e-6 || vb < 1e-6 || cov / Math.sqrt(va * vb) < 0.75) return null;
    return p;
  });
}

// ------------------------------------------------------------ small linear algebra

type M3 = number[]; // 3×3, row major

const mul3 = (a: M3, b: M3): M3 => {
  const o = new Array(9).fill(0);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) o[i * 3 + j] += a[i * 3 + k] * b[k * 3 + j];
  return o;
};
const tr3 = (a: M3): M3 => [a[0], a[3], a[6], a[1], a[4], a[7], a[2], a[5], a[8]];
const mv3 = (a: M3, v: number[]) => [a[0] * v[0] + a[1] * v[1] + a[2] * v[2], a[3] * v[0] + a[4] * v[1] + a[5] * v[2], a[6] * v[0] + a[7] * v[1] + a[8] * v[2]];
const det3 = (a: M3) => a[0] * (a[4] * a[8] - a[5] * a[7]) - a[1] * (a[3] * a[8] - a[5] * a[6]) + a[2] * (a[3] * a[7] - a[4] * a[6]);
const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const nrm = (a: number[]) => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};

/** Eigenvalues (ascending) and eigenvectors (columns of `v`, n×n row major) of a symmetric matrix (Jacobi). */
export function symEigen(A: number[], n: number): { vals: number[]; vecs: number[][] } {
  const a = A.slice();
  const v = new Array(n * n).fill(0);
  for (let i = 0; i < n; i++) v[i * n + i] = 1;
  for (let sweep = 0; sweep < 60; sweep++) {
    let off = 0;
    for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) off += a[p * n + q] ** 2;
    if (off < 1e-22) break;
    for (let p = 0; p < n; p++)
      for (let q = p + 1; q < n; q++) {
        const apq = a[p * n + q];
        if (Math.abs(apq) < 1e-300) continue;
        const th = (a[q * n + q] - a[p * n + p]) / (2 * apq);
        const t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1));
        const c = 1 / Math.sqrt(t * t + 1),
          s = t * c;
        for (let k = 0; k < n; k++) {
          const akp = a[k * n + p],
            akq = a[k * n + q];
          a[k * n + p] = c * akp - s * akq;
          a[k * n + q] = s * akp + c * akq;
        }
        for (let k = 0; k < n; k++) {
          const apk = a[p * n + k],
            aqk = a[q * n + k];
          a[p * n + k] = c * apk - s * aqk;
          a[q * n + k] = s * apk + c * aqk;
        }
        for (let k = 0; k < n; k++) {
          const vkp = v[k * n + p],
            vkq = v[k * n + q];
          v[k * n + p] = c * vkp - s * vkq;
          v[k * n + q] = s * vkp + c * vkq;
        }
      }
  }
  const idx = Array.from({ length: n }, (_, i) => i).sort((i, j) => a[i * n + i] - a[j * n + j]);
  return { vals: idx.map((i) => a[i * n + i]), vecs: idx.map((i) => Array.from({ length: n }, (_, k) => v[k * n + i])) };
}

/** 3×3 SVD: a = U·diag(s)·Vᵀ (s descending; U, V orthonormal, the smallest left vector by a cross product when it is near zero). */
function svd3(a: M3): { U: M3; s: number[]; V: M3 } {
  const { vals, vecs } = symEigen(mul3(tr3(a), a), 3);
  const vcols = [vecs[2], vecs[1], vecs[0]];
  const s = [vals[2], vals[1], vals[0]].map((x) => Math.sqrt(Math.max(0, x)));
  const tiny = Math.max(1e-300, s[0] * 1e-7);
  const ucols: number[][] = [];
  if (s[0] > tiny) ucols.push(nrm(mv3(a, vcols[0])));
  else ucols.push([1, 0, 0]);
  // the second: a·v2 without its part along u1 (it should be perpendicular already), or any perpendicular
  let u2 = s[1] > tiny ? mv3(a, vcols[1]) : Math.abs(ucols[0][0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const d = dot(u2, ucols[0]);
  u2 = nrm(u2.map((x, k) => x - d * ucols[0][k]));
  ucols.push(u2);
  if (s[2] > tiny) {
    let u3 = mv3(a, vcols[2]);
    const d1 = dot(u3, ucols[0]),
      d2 = dot(u3, ucols[1]);
    u3 = u3.map((x, k) => x - d1 * ucols[0][k] - d2 * ucols[1][k]);
    ucols.push(Math.hypot(u3[0], u3[1], u3[2]) > 1e-9 ? nrm(u3) : nrm(cross(ucols[0], ucols[1])));
  } else ucols.push(nrm(cross(ucols[0], ucols[1])));
  const U = [0, 1, 2].flatMap((r) => ucols.map((c) => c[r]));
  const V = [0, 1, 2].flatMap((r) => vcols.map((c) => c[r]));
  return { U, s, V };
}

/** Solves a symmetric positive definite system in place (Cholesky); false when it is not. */
function cholSolve(A: Float64Array, b: Float64Array, n: number): boolean {
  for (let j = 0; j < n; j++) {
    let s = A[j * n + j];
    for (let k = 0; k < j; k++) s -= A[j * n + k] ** 2;
    if (s <= 0 || !Number.isFinite(s)) return false;
    const d = Math.sqrt(s);
    A[j * n + j] = d;
    for (let i = j + 1; i < n; i++) {
      let t = A[i * n + j];
      for (let k = 0; k < j; k++) t -= A[i * n + k] * A[j * n + k];
      A[i * n + j] = t / d;
    }
  }
  for (let i = 0; i < n; i++) {
    let t = b[i];
    for (let k = 0; k < i; k++) t -= A[i * n + k] * b[k];
    b[i] = t / A[i * n + i];
  }
  for (let i = n - 1; i >= 0; i--) {
    let t = b[i];
    for (let k = i + 1; k < n; k++) t -= A[k * n + i] * b[k];
    b[i] = t / A[i * n + i];
  }
  return true;
}
function inv3(m: number[]): number[] | null {
  const d = det3(m);
  if (Math.abs(d) < 1e-300) return null;
  return [
    (m[4] * m[8] - m[5] * m[7]) / d,
    (m[2] * m[7] - m[1] * m[8]) / d,
    (m[1] * m[5] - m[2] * m[4]) / d,
    (m[5] * m[6] - m[3] * m[8]) / d,
    (m[0] * m[8] - m[2] * m[6]) / d,
    (m[2] * m[3] - m[0] * m[5]) / d,
    (m[3] * m[7] - m[4] * m[6]) / d,
    (m[1] * m[6] - m[0] * m[7]) / d,
    (m[0] * m[4] - m[1] * m[3]) / d,
  ];
}

/** Rotation from an axis·angle vector (Rodrigues) and back. */
export function rodrigues(w: number[]): M3 {
  const th = Math.hypot(w[0], w[1], w[2]);
  if (th < 1e-12) return [1, -w[2], w[1], w[2], 1, -w[0], -w[1], w[0], 1];
  const k = w.map((x) => x / th);
  const c = Math.cos(th),
    s = Math.sin(th),
    v = 1 - c;
  return [
    c + k[0] * k[0] * v,
    k[0] * k[1] * v - k[2] * s,
    k[0] * k[2] * v + k[1] * s,
    k[1] * k[0] * v + k[2] * s,
    c + k[1] * k[1] * v,
    k[1] * k[2] * v - k[0] * s,
    k[2] * k[0] * v - k[1] * s,
    k[2] * k[1] * v + k[0] * s,
    c + k[2] * k[2] * v,
  ];
}
export function axisAngle(R: M3): number[] {
  const c = Math.min(1, Math.max(-1, (R[0] + R[4] + R[8] - 1) / 2));
  const th = Math.acos(c);
  if (th < 1e-9) return [(R[7] - R[5]) / 2, (R[2] - R[6]) / 2, (R[3] - R[1]) / 2];
  if (Math.PI - th < 1e-6) {
    // half a turn: the axis from the diagonal
    const x = Math.sqrt(Math.max(0, (R[0] + 1) / 2)),
      y = Math.sqrt(Math.max(0, (R[4] + 1) / 2)) * (R[1] >= 0 ? 1 : -1),
      z = Math.sqrt(Math.max(0, (R[8] + 1) / 2)) * (R[2] >= 0 ? 1 : -1);
    return nrm([x, y, z]).map((a) => a * th);
  }
  const k = th / (2 * Math.sin(th));
  return [(R[7] - R[5]) * k, (R[2] - R[6]) * k, (R[3] - R[1]) * k];
}

/** The rotation turning the `a` directions onto the `b` ones best (Kabsch; weights optional). */
function kabsch(a: number[][], b: number[][], w?: number[]): M3 {
  const H = new Array(9).fill(0);
  a.forEach((p, i) => {
    const k = w ? w[i] : 1;
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) H[r * 3 + c] += p[r] * b[i][c] * k;
  });
  const { U, V } = svd3(H);
  const d = Math.sign(det3(mul3(V, tr3(U)))) || 1;
  return mul3(mul3(V, [1, 0, 0, 0, 1, 0, 0, 0, d]), tr3(U));
}

// ------------------------------------------------------------ geometry of views

export interface Pose {
  R: M3;
  t: number[];
}

const project = (P: Pose, X: number[]) => {
  const c = mv3(P.R, X);
  return [c[0] + P.t[0], c[1] + P.t[1], c[2] + P.t[2]];
};

/** A point from its normalised image positions in several views (linear, then the camera depths checked). */
export function triangulate(views: { P: Pose; x: [number, number] }[]): number[] | null {
  const A = new Array(16).fill(0);
  for (const { P, x } of views) {
    const M = [...P.R.slice(0, 3), P.t[0], ...P.R.slice(3, 6), P.t[1], ...P.R.slice(6, 9), P.t[2]];
    const rows = [
      [0, 1, 2, 3].map((j) => x[0] * M[8 + j] - M[j]),
      [0, 1, 2, 3].map((j) => x[1] * M[8 + j] - M[4 + j]),
    ];
    for (const r of rows) for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) A[i * 4 + j] += r[i] * r[j];
  }
  const { vecs } = symEigen(A, 4);
  const h = vecs[0];
  if (Math.abs(h[3]) < 1e-12) return null;
  const X = [h[0] / h[3], h[1] / h[3], h[2] / h[3]];
  for (const { P } of views) if (project(P, X)[2] <= 0) return null;
  return X;
}

/** The angle (radians) between the rays from two camera centres to a point: depth needs a few degrees of it. */
function rayAngle(a: Pose, b: Pose, X: number[]): number {
  const ca = mv3(tr3(a.R), a.t).map((v) => -v),
    cb = mv3(tr3(b.R), b.t).map((v) => -v);
  const u = nrm([X[0] - ca[0], X[1] - ca[1], X[2] - ca[2]]),
    v = nrm([X[0] - cb[0], X[1] - cb[1], X[2] - cb[2]]);
  return Math.acos(Math.min(1, Math.max(-1, dot(u, v))));
}

/** A tiny seeded random generator (the solve gives the same answer each time). */
function rnd(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

/** The essential matrix from 8+ matches (normalised coordinates), rank 2 enforced. */
function essential8(p1: [number, number][], p2: [number, number][]): M3 | null {
  const A = new Array(81).fill(0);
  for (let i = 0; i < p1.length; i++) {
    const [x1, y1] = p1[i],
      [x2, y2] = p2[i];
    const r = [x2 * x1, x2 * y1, x2, y2 * x1, y2 * y1, y2, x1, y1, 1];
    for (let a = 0; a < 9; a++) for (let b = 0; b < 9; b++) A[a * 9 + b] += r[a] * r[b];
  }
  const e = symEigen(A, 9).vecs[0];
  const { U, s, V } = svd3(e);
  if (!(s[0] > 0)) return null;
  return mul3(mul3(U, [1, 0, 0, 0, 1, 0, 0, 0, 0]), tr3(V));
}

/** Sampson distance of a match to the epipolar constraint (normalised units). */
function sampson(E: M3, a: [number, number], b: [number, number]): number {
  const x1 = [a[0], a[1], 1],
    x2 = [b[0], b[1], 1];
  const Ex1 = mv3(E, x1),
    Etx2 = mv3(tr3(E), x2);
  const r = dot(x2, Ex1);
  return (r * r) / (Ex1[0] ** 2 + Ex1[1] ** 2 + Etx2[0] ** 2 + Etx2[1] ** 2 || 1e-30);
}

/** The second camera relative to the first (R, t with |t| = 1) from matched points; null when there is too little to go on. */
export function relativePose(p1: [number, number][], p2: [number, number][], thr: number, seed = 1): { P: Pose; inliers: boolean[] } | null {
  const n = p1.length;
  if (n < 8) return null;
  const rand = rnd(seed);
  let bestE: M3 | null = null,
    bestIn: boolean[] = [],
    bestN = 0;
  const t2 = thr * thr;
  for (let it = 0; it < 300; it++) {
    const pick = new Set<number>();
    while (pick.size < 8) pick.add(Math.floor(rand() * n));
    const ids = [...pick];
    const E = essential8(
      ids.map((i) => p1[i]),
      ids.map((i) => p2[i]),
    );
    if (!E) continue;
    const inl = p1.map((a, i) => sampson(E, a, p2[i]) < t2);
    const c = inl.filter(Boolean).length;
    if (c > bestN) (bestN = c), (bestE = E), (bestIn = inl);
  }
  if (!bestE || bestN < 8) return null;
  // refit on all the inliers
  const ii = bestIn.map((b, i) => (b ? i : -1)).filter((i) => i >= 0);
  const E =
    essential8(
      ii.map((i) => p1[i]),
      ii.map((i) => p2[i]),
    ) ?? bestE;
  const inliers = p1.map((a, i) => sampson(E, a, p2[i]) < t2 * 2);
  const { U, V } = svd3(E);
  const W = [0, -1, 0, 1, 0, 0, 0, 0, 1];
  const fix = (R: M3) => (det3(R) < 0 ? R.map((x) => -x) : R);
  const Rs = [fix(mul3(mul3(U, W), tr3(V))), fix(mul3(mul3(U, tr3(W)), tr3(V)))];
  const u3 = [U[2], U[5], U[8]];
  const first: Pose = { R: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0] };
  let best: Pose | null = null,
    bestFront = -1;
  for (const R of Rs)
    for (const sg of [1, -1]) {
      const P = { R, t: u3.map((x) => x * sg) };
      let front = 0;
      for (let i = 0; i < n; i++) {
        if (!inliers[i]) continue;
        const X = triangulate([
          { P: first, x: p1[i] },
          { P, x: p2[i] },
        ]);
        if (X) front++;
      }
      if (front > bestFront) (bestFront = front), (best = P);
    }
  if (!best || bestFront < 8) return null;
  return { P: best, inliers };
}

// ------------------------------------------------------------ refinement (Levenberg–Marquardt)

export interface Obs {
  cam: number;
  pt: number;
  x: [number, number];
}

const huber = (r: number, k: number) => (r <= k ? 1 : k / r);

/** The camera's normalised view of a point (with the focal scale `f` applied to the error only through `fk`). */
function proj(P: Pose, X: number[]): [number, number] | null {
  const c = project(P, X);
  if (c[2] <= 1e-9) return null;
  return [c[0] / c[2], c[1] / c[2]];
}

/**
 * Bundle adjustment: moves the cameras (except the first, which holds the frame of reference) and the points so the
 * points land where they were seen. Observations are in pixels relative to the picture's centre divided by `focal`;
 * with `fitFocal` the focal length is refined too (and returned). `fixed` cameras do not move; points in `fixedPts`
 * neither. The scale is held by the second camera's distance from the first.
 */
export function bundleAdjust(
  cams: Pose[],
  pts: number[][],
  obs: Obs[],
  focal: number,
  opts: { fitFocal?: boolean; iters?: number; fixed?: Set<number>; fixedPts?: boolean; robust?: number; k1?: number; fitK1?: boolean } = {},
): { focal: number; k1: number; err: number } {
  const C = cams.length;
  // the shared settings refined with the cameras: the focal length and the lens's barrel / pincushion
  const FI = opts.fitFocal ? 0 : -1,
    KI = opts.fitK1 ? (opts.fitFocal ? 1 : 0) : -1;
  const G = (FI >= 0 ? 1 : 0) + (KI >= 0 ? 1 : 0);
  const fixed = opts.fixed ?? new Set([0]);
  const camVar = cams.map((_, i) => !fixed.has(i));
  const nc = 6 * C + G;
  // per point: its observations
  const byPt: number[][] = pts.map(() => []);
  obs.forEach((o, i) => byPt[o.pt].push(i));
  // pixel observations: o.x is normalised by the original focal, kept as pixels so the focal can change
  const px = obs.map((o) => [o.x[0] * focal, o.x[1] * focal]);
  let f = focal,
    kk = opts.k1 ?? 0;
  const robust = opts.robust ?? 2;
  const resid = (P: Pose, X: number[], o: number, ff: number, k = kk): [number, number] | null => {
    const q = proj(P, X);
    if (!q) return null;
    const d = 1 + k * (q[0] * q[0] + q[1] * q[1]);
    return [q[0] * d * ff - px[o][0], q[1] * d * ff - px[o][1]];
  };
  const cost = (cs: Pose[], ps: number[][], ff: number, k: number) => {
    let s = 0;
    for (let i = 0; i < obs.length; i++) {
      const r = resid(cs[obs[i].cam], ps[obs[i].pt], i, ff, k);
      if (!r) {
        s += 1e4;
        continue;
      }
      const e = Math.hypot(r[0], r[1]);
      s += e <= robust ? e * e : 2 * robust * e - robust * robust;
    }
    return s;
  };
  const params = cams.map((P) => [...axisAngle(P.R), ...P.t]);
  let lambda = 1e-3;
  let cur = cost(cams, pts, f, kk);
  const eps = 1e-6;
  for (let iter = 0; iter < (opts.iters ?? 30); iter++) {
    // normal equations with the points eliminated (Schur complement)
    const S = new Float64Array(nc * nc);
    const g = new Float64Array(nc);
    const Vinv: (number[] | null)[] = [];
    const Wt: Map<number, number[]>[] = []; // point → (camera block → 6×3), the focal as block -1 (1×3)
    const gp: number[][] = [];
    for (let j = 0; j < pts.length; j++) {
      const V = new Array(9).fill(0);
      const bj = [0, 0, 0];
      const W = new Map<number, number[]>();
      for (const oi of byPt[j]) {
        const o = obs[oi];
        const P = cams[o.cam];
        const r = resid(P, pts[j], oi, f);
        if (!r) continue;
        const e = Math.hypot(r[0], r[1]);
        const w = huber(e, robust);
        // Jacobians by finite differences: camera (6), point (3), focal (1)
        const Jc: number[][] = [];
        if (camVar[o.cam]) {
          const base = params[o.cam];
          for (let k = 0; k < 6; k++) {
            const pp = base.slice();
            pp[k] += eps;
            const Pk = { R: rodrigues(pp.slice(0, 3)), t: pp.slice(3) };
            const rk = resid(Pk, pts[j], oi, f);
            Jc.push(rk ? [(rk[0] - r[0]) / eps, (rk[1] - r[1]) / eps] : [0, 0]);
          }
        }
        const Jp: number[][] = [];
        if (!opts.fixedPts)
          for (let k = 0; k < 3; k++) {
            const X = pts[j].slice();
            X[k] += eps * Math.max(1, Math.abs(X[k]));
            const rk = resid(P, X, oi, f);
            const h = eps * Math.max(1, Math.abs(pts[j][k]));
            Jp.push(rk ? [(rk[0] - r[0]) / h, (rk[1] - r[1]) / h] : [0, 0]);
          }
        // the shared settings: d/dfocal = the distorted view, d/dk1 = view · r² · focal
        const Jg: number[][] = [];
        if (G) {
          const q = proj(P, pts[j])!;
          const r2 = q[0] * q[0] + q[1] * q[1];
          const dd = 1 + kk * r2;
          if (FI >= 0) Jg.push([q[0] * dd, q[1] * dd]);
          if (KI >= 0) Jg.push([q[0] * r2 * f, q[1] * r2 * f]);
        }
        // camera block and gradient
        if (camVar[o.cam]) {
          const off = o.cam * 6;
          for (let a = 0; a < 6; a++) {
            g[off + a] -= w * (Jc[a][0] * r[0] + Jc[a][1] * r[1]);
            for (let b = 0; b < 6; b++) S[(off + a) * nc + off + b] += w * (Jc[a][0] * Jc[b][0] + Jc[a][1] * Jc[b][1]);
            Jg.forEach((J, gi) => {
              const v = w * (Jc[a][0] * J[0] + Jc[a][1] * J[1]);
              S[(off + a) * nc + 6 * C + gi] += v;
              S[(6 * C + gi) * nc + off + a] += v;
            });
          }
        }
        Jg.forEach((J, gi) => {
          g[6 * C + gi] -= w * (J[0] * r[0] + J[1] * r[1]);
          Jg.forEach((J2, gj) => (S[(6 * C + gi) * nc + 6 * C + gj] += w * (J[0] * J2[0] + J[1] * J2[1])));
        });
        if (Jp.length) {
          for (let a = 0; a < 3; a++) {
            bj[a] -= w * (Jp[a][0] * r[0] + Jp[a][1] * r[1]);
            for (let b = 0; b < 3; b++) V[a * 3 + b] += w * (Jp[a][0] * Jp[b][0] + Jp[a][1] * Jp[b][1]);
          }
          if (camVar[o.cam]) {
            const blk = W.get(o.cam) ?? new Array(18).fill(0);
            for (let a = 0; a < 6; a++) for (let b = 0; b < 3; b++) blk[a * 3 + b] += w * (Jc[a][0] * Jp[b][0] + Jc[a][1] * Jp[b][1]);
            W.set(o.cam, blk);
          }
          if (G) {
            const blk = W.get(-1) ?? new Array(G * 3).fill(0);
            Jg.forEach((J, gi) => {
              for (let b = 0; b < 3; b++) blk[gi * 3 + b] += w * (J[0] * Jp[b][0] + J[1] * Jp[b][1]);
            });
            W.set(-1, blk);
          }
        }
      }
      for (let a = 0; a < 3; a++) V[a * 4] *= 1 + lambda;
      for (let a = 0; a < 3; a++) V[a * 4] += 1e-9;
      Vinv.push(opts.fixedPts ? null : inv3(V));
      Wt.push(W);
      gp.push(bj);
    }
    // the Schur complement: S -= W V⁻¹ Wᵀ, g -= W V⁻¹ b
    const off = (k: number) => (k === -1 ? 6 * C : k * 6);
    const rows = (k: number) => (k === -1 ? G : 6);
    for (let j = 0; j < pts.length; j++) {
      const Vi = Vinv[j];
      if (!Vi) continue;
      const entries = [...Wt[j].entries()];
      const WV = entries.map(([k, blk]) => {
        const n = rows(k);
        const out = new Array(n * 3).fill(0);
        for (let a = 0; a < n; a++) for (let b = 0; b < 3; b++) for (let c = 0; c < 3; c++) out[a * 3 + b] += blk[a * 3 + c] * Vi[c * 3 + b];
        return out;
      });
      entries.forEach(([k], ei) => {
        const n = rows(k),
          o = off(k);
        for (let a = 0; a < n; a++) g[o + a] -= WV[ei][a * 3] * gp[j][0] + WV[ei][a * 3 + 1] * gp[j][1] + WV[ei][a * 3 + 2] * gp[j][2];
        entries.forEach(([k2, blk2]) => {
          const n2 = rows(k2),
            o2 = off(k2);
          for (let a = 0; a < n; a++)
            for (let b = 0; b < n2; b++) S[(o + a) * nc + o2 + b] -= WV[ei][a * 3] * blk2[b * 3] + WV[ei][a * 3 + 1] * blk2[b * 3 + 1] + WV[ei][a * 3 + 2] * blk2[b * 3 + 2];
        });
      });
    }
    // fixed cameras: their rows pinned
    for (let i = 0; i < C; i++)
      if (!camVar[i])
        for (let a = 0; a < 6; a++) {
          const r = i * 6 + a;
          for (let c = 0; c < nc; c++) S[r * nc + c] = S[c * nc + r] = 0;
          S[r * nc + r] = 1;
          g[r] = 0;
        }
    let improved = false;
    for (let tries = 0; tries < 8 && !improved; tries++) {
      const A = Float64Array.from(S);
      for (let i = 0; i < nc; i++) A[i * nc + i] = A[i * nc + i] * (1 + lambda) + 1e-9;
      const dx = Float64Array.from(g);
      if (!cholSolve(A, dx, nc)) {
        lambda *= 10;
        continue;
      }
      const np = params.map((p, i) => p.map((v, k) => v + dx[i * 6 + k]));
      const nf = FI >= 0 ? Math.max(f * 0.2, f + dx[6 * C + FI]) : f;
      const nk = KI >= 0 ? Math.max(-0.8, Math.min(0.8, kk + dx[6 * C + KI])) : kk;
      const ncams = np.map((p, i) => (camVar[i] ? { R: rodrigues(p.slice(0, 3)), t: p.slice(3) } : cams[i]));
      // the points follow: dp = V⁻¹ (b − Wᵀ dc)
      const npts = pts.map((X, j) => {
        const Vi = Vinv[j];
        if (!Vi) return X;
        const r = gp[j].slice();
        for (const [k, blk] of Wt[j]) {
          const n = rows(k),
            o = off(k);
          for (let b = 0; b < 3; b++) for (let a = 0; a < n; a++) r[b] -= blk[a * 3 + b] * dx[o + a];
        }
        const d = mv3(Vi, r);
        return [X[0] + d[0], X[1] + d[1], X[2] + d[2]];
      });
      const c2 = cost(ncams, npts, nf, nk);
      if (c2 < cur) {
        improved = true;
        const rel = (cur - c2) / Math.max(1e-12, cur);
        cur = c2;
        for (let i = 0; i < C; i++) if (camVar[i]) (params[i] = np[i]), (cams[i] = ncams[i]);
        for (let j = 0; j < pts.length; j++) pts[j] = npts[j];
        f = nf;
        kk = nk;
        lambda = Math.max(1e-7, lambda / 3);
        if (rel < 1e-7) iter = 1e9;
      } else lambda *= 8;
    }
    if (!improved) break;
  }
  // mean error in pixels
  let s = 0,
    n = 0;
  for (let i = 0; i < obs.length; i++) {
    const r = resid(cams[obs[i].cam], pts[obs[i].pt], i, f);
    if (!r) continue;
    s += Math.hypot(r[0], r[1]);
    n++;
  }
  return { focal: f, k1: kk, err: n ? s / n : Infinity };
}

/** Places one camera from points it sees (they stay put), starting from `init`. `xs`: as seen (through the lens). */
export function resect(init: Pose, pts: number[][], xs: [number, number][], focal: number, k1 = 0): { P: Pose; err: number } {
  const cams = [init];
  const obs = xs.map((x, i) => ({ cam: 0, pt: i, x }));
  const ps = pts.map((p) => p.slice());
  const r = bundleAdjust(cams, ps, obs, focal, { fixed: new Set(), fixedPts: true, iters: 40, k1 });
  return { P: cams[0], err: r.err };
}

// ------------------------------------------------------------ the solve

export interface TrackIn {
  /** frame → pixel place (in a picture `w`×`h`) */
  at: Map<number, [number, number]>;
}

export interface Solved {
  /** frame → camera */
  cams: Map<number, Pose>;
  /** per track (same order as given): its place, or null when it could not be placed */
  pts: (number[] | null)[];
  /** per track: mean error in pixels */
  errs: (number | null)[];
  focal: number;
  /** the lens's radial distortion: a view q (x/z, y/z) is seen at q·(1 + k1·|q|²) */
  k1: number;
  err: number;
}

/** Where the lens shows a view (normalised by the focal length). */
export function distortN(q: [number, number], k1: number): [number, number] {
  const d = 1 + k1 * (q[0] * q[0] + q[1] * q[1]);
  return [q[0] * d, q[1] * d];
}
/** The straight view behind a place the lens shows (the inverse of `distortN`). */
export function undistortN(q: [number, number], k1: number): [number, number] {
  if (!k1) return q;
  let x = q[0],
    y = q[1];
  for (let i = 0; i < 8; i++) {
    const d = 1 + k1 * (x * x + y * y);
    if (d < 0.2) break;
    x = q[0] / d;
    y = q[1] / d;
  }
  return [x, y];
}

/**
 * Solves the camera from followed points. `w`, `h`: the picture the pixel places are in; `focal` in pixels (0: find
 * it). A camera that turns but does not move (`tripod`) is solved from directions only. `lens.k1`: the lens's
 * distortion (found too with `fitK1`). Progress goes to `step`.
 */
export async function solveCamera(
  tracks: TrackIn[],
  w: number,
  h: number,
  focal: number,
  tripod: boolean,
  step?: (f: number, text: string) => Promise<void> | void,
  lens: { k1?: number; fitK1?: boolean } = {},
): Promise<Solved | null> {
  const frames = [...new Set(tracks.flatMap((t) => [...t.at.keys()]))].sort((a, b) => a - b);
  if (frames.length < 2) return null;
  const cx = w / 2,
    cy = h / 2;
  const guesses = focal > 0 ? [focal] : [0.6, 0.8, 1.0, 1.3, 1.8, 2.6].map((k) => k * Math.max(w, h));
  const k0 = lens.k1 ?? 0;
  let best: Solved | null = null;
  for (let gi = 0; gi < guesses.length; gi++) {
    const f = guesses[gi];
    await step?.(gi / guesses.length, `${Math.round(f)} px`);
    let s: Solved | null;
    if (!tripod) s = solveFree(tracks, frames, cx, cy, f, focal <= 0, k0, !!lens.fitK1);
    else if (!lens.fitK1) s = solveTripod(tracks, frames, cx, cy, f, k0);
    else s = tripodLens(tracks, frames, cx, cy, f);
    if (s && (!best || s.err < best.err)) best = s;
  }
  return best;
}

/** A turning camera's lens distortion: the one that makes the directions agree best (golden section search). */
function tripodLens(tracks: TrackIn[], frames: number[], cx: number, cy: number, f: number): Solved | null {
  const g = (Math.sqrt(5) - 1) / 2;
  const at = (k: number) => solveTripod(tracks, frames, cx, cy, f, k);
  const e = (s: Solved | null) => s?.err ?? Infinity;
  let a = -0.5,
    b = 0.3;
  let c = b - g * (b - a),
    d = a + g * (b - a);
  let sc = at(c),
    sd = at(d);
  for (let i = 0; i < 16; i++) {
    if (e(sc) < e(sd)) {
      b = d;
      d = c;
      sd = sc;
      c = b - g * (b - a);
      sc = at(c);
    } else {
      a = c;
      c = d;
      sc = sd;
      d = a + g * (b - a);
      sd = at(d);
    }
  }
  const s = e(sc) < e(sd) ? sc : sd;
  // a straight lens unless the bend clearly helps
  const s0 = at(0);
  return s0 && e(s0) <= e(s) * 1.03 ? s0 : s;
}

const norm2 = (p: [number, number], cx: number, cy: number, f: number): [number, number] => [(p[0] - cx) / f, (p[1] - cy) / f];

/** A free moving camera: two keyframes, then the others by resection, refined together; every frame placed last. */
function solveFree(tracks: TrackIn[], frames: number[], cx: number, cy: number, f0: number, fitFocal: boolean, lensK = 0, fitK1 = false): Solved | null {
  const T = tracks.length;
  let kk = lensK;
  // as seen (through the lens), and straightened
  const nd = (p: [number, number], f: number) => norm2(p, cx, cy, f);
  const nu = (p: [number, number], f: number) => undistortN(norm2(p, cx, cy, f), kk);
  const seen = (fr: number) => tracks.map((t, i) => (t.at.has(fr) ? i : -1)).filter((i) => i >= 0);
  // keyframes: about 40 across the shot, each sharing enough points with the one before
  const stepK = Math.max(1, Math.round(frames.length / 40));
  const keys: number[] = [];
  for (let i = 0; i < frames.length; i += stepK) keys.push(frames[i]);
  if (keys[keys.length - 1] !== frames[frames.length - 1]) keys.push(frames[frames.length - 1]);
  // the starting pair: from the first keyframe, the furthest one still sharing plenty (enough parallax)
  const k0 = keys[0];
  const s0 = new Set(seen(k0));
  let k1i = -1,
    bestScore = 0;
  for (let i = 1; i < keys.length; i++) {
    const sh = seen(keys[i]).filter((x) => s0.has(x));
    if (sh.length < 12) break;
    const flow = sh.map((x) => Math.hypot(tracks[x].at.get(keys[i])![0] - tracks[x].at.get(k0)![0], tracks[x].at.get(keys[i])![1] - tracks[x].at.get(k0)![1])).sort((a, b) => a - b);
    const med = flow[flow.length >> 1];
    const score = Math.min(med, f0 * 0.15) * Math.sqrt(sh.length);
    if (score > bestScore) (bestScore = score), (k1i = i);
  }
  if (k1i < 0) return null;
  const k1 = keys[k1i];
  const shared = seen(k1).filter((x) => s0.has(x));
  const p1 = shared.map((x) => nu(tracks[x].at.get(k0)!, f0));
  const p2 = shared.map((x) => nu(tracks[x].at.get(k1)!, f0));
  const rel = relativePose(p1, p2, 1.5 / f0);
  if (!rel) return null;
  const poses = new Map<number, Pose>([
    [k0, { R: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0] }],
    [k1, rel.P],
  ]);
  const X: (number[] | null)[] = new Array(T).fill(null);
  const bad = new Set<number>();
  shared.forEach((x, i) => {
    if (!rel.inliers[i]) return;
    X[x] = triangulate([
      { P: poses.get(k0)!, x: p1[i] },
      { P: rel.P, x: p2[i] },
    ]);
  });
  const addPoints = () => {
    const solvedKeys = [...poses.keys()];
    for (let x = 0; x < T; x++) {
      if (X[x] || bad.has(x)) continue;
      const vs = solvedKeys.filter((k) => tracks[x].at.has(k)).map((k) => ({ P: poses.get(k)!, x: nu(tracks[x].at.get(k)!, f) }));
      if (vs.length < 2) continue;
      const p = triangulate(vs);
      if (!p) continue;
      // enough angle between the first and last view to place it in depth
      if (rayAngle(vs[0].P, vs[vs.length - 1].P, p) < (1.5 * Math.PI) / 180) continue;
      X[x] = p;
    }
  };
  let f = f0;
  const adjust = (iters: number, fit: boolean, fitK = false) => {
    const camIds = [...poses.keys()].sort((a, b) => a - b);
    const ci = new Map(camIds.map((k, i) => [k, i]));
    const ptIds = X.map((p, i) => (p ? i : -1)).filter((i) => i >= 0);
    const pi = new Map(ptIds.map((x, i) => [x, i]));
    const obs: Obs[] = [];
    for (const x of ptIds) for (const k of camIds) {
      const q = tracks[x].at.get(k);
      if (q) obs.push({ cam: ci.get(k)!, pt: pi.get(x)!, x: nd(q, f) });
    }
    const cams = camIds.map((k) => poses.get(k)!);
    const ps = ptIds.map((x) => X[x]!);
    // the first camera and the distance to the second hold the frame of reference
    const r = bundleAdjust(cams, ps, obs, f, { fitFocal: fit, iters, fixed: new Set([ci.get(k0)!]), k1: kk, fitK1: fitK });
    const d0 = Math.hypot(...cams[ci.get(k1)!].t) || 1;
    const sc = 1 / d0;
    camIds.forEach((k, i) => poses.set(k, { R: cams[i].R, t: cams[i].t.map((v) => v * sc) }));
    ptIds.forEach((x, i) => (X[x] = ps[i].map((v) => v * sc)));
    f = r.focal;
    kk = r.k1;
    return r.err;
  };
  addPoints();
  adjust(15, false);
  // the other keyframes, outward from the pair
  const order = keys.filter((k) => !poses.has(k));
  let added = 0;
  const nearestSolved = (k: number) => [...poses.keys()].reduce((a, b) => (Math.abs(b - k) < Math.abs(a - k) ? b : a));
  for (const k of order.sort((a, b) => Math.min(Math.abs(a - k0), Math.abs(a - k1)) - Math.min(Math.abs(b - k0), Math.abs(b - k1)))) {
    const vis = seen(k).filter((x) => X[x]);
    if (vis.length < 6) continue;
    const r = resect(poses.get(nearestSolved(k))!, vis.map((x) => X[x]!), vis.map((x) => nd(tracks[x].at.get(k)!, f)), f, kk);
    if (!(r.err < 20)) continue;
    poses.set(k, r.P);
    addPoints();
    if (++added % 6 === 0) adjust(8, false);
  }
  // throw out points that do not fit, then the whole lot together (the focal too when it is not known)
  adjust(20, false);
  for (let pass = 0; pass < 2; pass++) {
    const errs = pointErrors(tracks, X, poses, cx, cy, f, kk);
    const vals = errs.filter((e): e is number => e !== null).sort((a, b) => a - b);
    const med = vals[vals.length >> 1] ?? 1;
    errs.forEach((e, x) => {
      if (e !== null && e > Math.max(3, med * 4)) (X[x] = null), bad.add(x);
    });
    adjust(30, fitFocal && pass === 1, fitK1);
  }
  // every frame: placed from the points it sees, starting from the nearest keyframe
  for (const fr of frames) {
    if (poses.has(fr)) continue;
    const vis = seen(fr).filter((x) => X[x]);
    if (vis.length < 6) continue;
    const r = resect(poses.get(nearestSolved(fr))!, vis.map((x) => X[x]!), vis.map((x) => nd(tracks[x].at.get(fr)!, f)), f, kk);
    if (r.err < 30) poses.set(fr, r.P);
  }
  const errs = pointErrors(tracks, X, poses, cx, cy, f, kk);
  const vals = errs.filter((e): e is number => e !== null);
  const err = vals.length ? vals.reduce((a, b) => a + b) / vals.length : Infinity;
  // a solve that covers too little of the shot is no answer
  if (poses.size < frames.length * 0.5) return null;
  return { cams: poses, pts: X, errs, focal: f, k1: kk, err };
}

/** Each track's mean error in pixels (null when it has no place). */
function pointErrors(tracks: TrackIn[], X: (number[] | null)[], poses: Map<number, Pose>, cx: number, cy: number, f: number, k1 = 0): (number | null)[] {
  return tracks.map((t, x) => {
    const p = X[x];
    if (!p) return null;
    let s = 0,
      n = 0;
    for (const [fr, q] of t.at) {
      const P = poses.get(fr);
      if (!P) continue;
      const v0 = proj(P, p);
      if (!v0) {
        s += 100;
        n++;
        continue;
      }
      const v = distortN(v0, k1);
      s += Math.hypot(v[0] * f + cx - q[0], v[1] * f + cy - q[1]);
      n++;
    }
    return n ? s / n : null;
  });
}

/** A camera that only turns: rotations from the directions to the points (they are far away), chained then refined. */
function solveTripod(tracks: TrackIn[], frames: number[], cx: number, cy: number, f: number, k1 = 0): Solved | null {
  const bear = (p: [number, number]) => nrm([...undistortN([(p[0] - cx) / f, (p[1] - cy) / f], k1), 1]);
  const R = new Map<number, M3>([[frames[0], [1, 0, 0, 0, 1, 0, 0, 0, 1]]]);
  for (let i = 1; i < frames.length; i++) {
    const a = frames[i - 1],
      b = frames[i];
    const Ra = R.get(a);
    if (!Ra) continue;
    const both = tracks.filter((t) => t.at.has(a) && t.at.has(b));
    if (both.length < 3) continue;
    // the turn from a to b: b-directions ≈ Q · a-directions
    let Q = kabsch(both.map((t) => bear(t.at.get(a)!)), both.map((t) => bear(t.at.get(b)!)));
    const res = both.map((t) => Math.acos(Math.min(1, dot(mv3(Q, bear(t.at.get(a)!)), bear(t.at.get(b)!)))));
    const med = [...res].sort((p, q) => p - q)[res.length >> 1];
    const keep = both.filter((_, j) => res[j] <= Math.max(med * 3, 0.5 / f));
    if (keep.length >= 3) Q = kabsch(keep.map((t) => bear(t.at.get(a)!)), keep.map((t) => bear(t.at.get(b)!)));
    R.set(b, mul3(Q, Ra));
  }
  // world directions of the points, then each frame's turn against them; a few rounds
  let D: (number[] | null)[] = [];
  for (let round = 0; round < 6; round++) {
    D = tracks.map((t) => {
      const s = [0, 0, 0];
      let n = 0;
      for (const [fr, p] of t.at) {
        const Rf = R.get(fr);
        if (!Rf) continue;
        const d = mv3(tr3(Rf), bear(p));
        s[0] += d[0];
        s[1] += d[1];
        s[2] += d[2];
        n++;
      }
      return n >= 2 ? nrm(s) : null;
    });
    for (const fr of frames) {
      const vis = tracks.map((t, i) => (t.at.has(fr) && D[i] ? i : -1)).filter((i) => i >= 0);
      if (vis.length < 3) continue;
      R.set(fr, kabsch(vis.map((i) => D[i]!), vis.map((i) => bear(tracks[i].at.get(fr)!))));
    }
  }
  const cams = new Map<number, Pose>();
  for (const [fr, Rf] of R) cams.set(fr, { R: Rf, t: [0, 0, 0] });
  // points 10 units away along their directions
  const pts = D.map((d) => (d ? d.map((v) => v * 10) : null));
  const errs = pointErrors(tracks, pts, cams, cx, cy, f, k1);
  const vals = errs.filter((e): e is number => e !== null);
  const err = vals.length ? vals.reduce((a, b) => a + b) / vals.length : Infinity;
  if (cams.size < frames.length * 0.5) return null;
  return { cams, pts, errs, focal: f, k1, err };
}

// ------------------------------------------------------------ into the scene

/** A similarity (scale, rotation, offset) of solved space: X' = s·M·X + o. */
export interface Sim3 {
  s: number;
  M: M3;
  o: number[];
}

/** The plane most points lie on (RANSAC): its unit normal and a point on it, and the share of points near it. */
export function dominantPlane(pts: number[][], tol: number, seed = 7): { n: number[]; p: number[]; share: number } | null {
  if (pts.length < 3) return null;
  const rand = rnd(seed);
  let best: { n: number[]; p: number[]; c: number } | null = null;
  for (let it = 0; it < 400; it++) {
    const a = pts[Math.floor(rand() * pts.length)],
      b = pts[Math.floor(rand() * pts.length)],
      c = pts[Math.floor(rand() * pts.length)];
    const n = cross([b[0] - a[0], b[1] - a[1], b[2] - a[2]], [c[0] - a[0], c[1] - a[1], c[2] - a[2]]);
    if (Math.hypot(n[0], n[1], n[2]) < 1e-12) continue;
    const u = nrm(n);
    let cnt = 0;
    for (const q of pts) if (Math.abs(dot(u, [q[0] - a[0], q[1] - a[1], q[2] - a[2]])) < tol) cnt++;
    if (!best || cnt > best.c) best = { n: u, p: a, c: cnt };
  }
  if (!best) return null;
  // refit: the least-varying direction of the inliers
  const inl = pts.filter((q) => Math.abs(dot(best!.n, [q[0] - best!.p[0], q[1] - best!.p[1], q[2] - best!.p[2]])) < tol);
  const m = [0, 1, 2].map((k) => inl.reduce((s, q) => s + q[k], 0) / inl.length);
  const C = new Array(9).fill(0);
  for (const q of inl) for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) C[a * 3 + b] += (q[a] - m[a]) * (q[b] - m[b]);
  const n = symEigen(C, 3).vecs[0];
  return { n: nrm(n), p: m, share: inl.length / pts.length };
}

/** The camera centre of a pose. */
export const camCenter = (P: Pose) => mv3(tr3(P.R), P.t).map((v) => -v);

/**
 * How to place the solve in the scene: the floor (the plane under the points that the cameras look down on) level at
 * y = 0 with the first camera `height` above it, the first camera looking along −z; the origin on the floor where the
 * first camera looks (or under it). Without a floor: the first camera's own up.
 */
export function autoOrient(sol: Solved, height = 1.6, tripod = false): Sim3 {
  const pts = sol.pts.filter((p): p is number[] => !!p);
  const first = [...sol.cams.keys()].sort((a, b) => a - b)[0];
  const P0 = sol.cams.get(first)!;
  const c0 = camCenter(P0);
  // the scene's size: the points' spread around their middle
  const mid = [0, 1, 2].map((k) => pts.reduce((s, q) => s + q[k], 0) / Math.max(1, pts.length));
  const spread = pts.map((q) => Math.hypot(q[0] - mid[0], q[1] - mid[1], q[2] - mid[2])).sort((a, b) => a - b)[pts.length >> 1] ?? 1;
  // a camera that only turns sees no depth: the points are all on a sphere around it, no floor among them
  const pl = tripod ? null : dominantPlane(pts, spread * 0.04);
  // camera axes in solved space (vision: y down, z ahead)
  const Rt = tr3(P0.R);
  const camDown = [Rt[1], Rt[4], Rt[7]],
    camFwd = [Rt[2], Rt[5], Rt[8]];
  let up: number[];
  let floor: { n: number[]; p: number[] } | null = null;
  if (pl && pl.share > 0.25) {
    up = pl.n;
    // the cameras are above the floor
    if (dot(up, [c0[0] - pl.p[0], c0[1] - pl.p[1], c0[2] - pl.p[2]]) < 0) up = up.map((v) => -v);
    floor = { n: up, p: pl.p };
  } else up = camDown.map((v) => -v);
  // forward: the first camera's view, flattened onto the floor
  let fwd = camFwd.map((v, k) => v - dot(camFwd, up) * up[k]);
  if (Math.hypot(fwd[0], fwd[1], fwd[2]) < 1e-6) fwd = camDown.map((v, k) => v - dot(camDown, up) * up[k]);
  fwd = nrm(fwd);
  const right = nrm(cross(fwd, up));
  // rows: the new x (right), y (up), z (back = −forward)
  const M = [...right, ...up, ...fwd.map((v) => -v)];
  let s = 1,
    o = [0, 0, 0];
  if (floor) {
    const h = dot(up, [c0[0] - floor.p[0], c0[1] - floor.p[1], c0[2] - floor.p[2]]);
    s = h > 1e-9 ? height / h : 1;
    // where the first camera's view meets the floor (when it looks down at it within reach), else under the camera
    const den = dot(camFwd, up);
    let origin = c0.map((v, k) => v - h * up[k]);
    if (den < -0.05) {
      const tt = -h / den;
      if (tt < spread * 6) origin = c0.map((v, k) => v + camFwd[k] * tt);
    }
    const Mo = mv3(M, origin);
    o = Mo.map((v) => -v * s);
  } else {
    // no floor: the camera at the height asked, the scene's middle in front of it (a tripod's points stay 10 m out)
    const d = Math.hypot(mid[0] - c0[0], mid[1] - c0[1], mid[2] - c0[2]) || 1;
    s = tripod ? 1 : 5 / d;
    const Mc = mv3(M, c0);
    o = [-Mc[0] * s, height - Mc[1] * s, -Mc[2] * s];
  }
  return { s, M, o };
}

/** A pose's camera in the scene after the similarity: its centre and its turn (vision axes) as a 3×3 camera-to-world. */
export function placeCamera(P: Pose, T: Sim3): { pos: number[]; rot: M3 } {
  const c = camCenter(P);
  const pos = mv3(T.M, c).map((v, k) => v * T.s + T.o[k]);
  // camera-to-world in solved space is Rᵀ; then the similarity's turn; then vision axes to three.js ones (y, z flipped)
  const cw = mul3(T.M, tr3(P.R));
  const rot = mul3(cw, [1, 0, 0, 0, -1, 0, 0, 0, -1]);
  return { pos, rot };
}
export const placePoint = (X: number[], T: Sim3) => mv3(T.M, X).map((v, k) => v * T.s + T.o[k]);

/** The similarity that puts three or more chosen points on the floor (y = 0) and keeps the rest as they are. */
export function floorFrom(points: number[][], camPos: number[]): Sim3 | null {
  if (points.length < 3) return null;
  const pl = dominantPlane(points, Infinity);
  if (!pl) return null;
  let up = pl.n;
  if (dot(up, [camPos[0] - pl.p[0], camPos[1] - pl.p[1], camPos[2] - pl.p[2]]) < 0) up = up.map((v) => -v);
  // the smallest turn taking `up` to +y
  const y = [0, 1, 0];
  const ax = cross(up, y);
  const ang = Math.acos(Math.min(1, Math.max(-1, dot(up, y))));
  const M = Math.hypot(ax[0], ax[1], ax[2]) < 1e-9 ? (ang > 1 ? [1, 0, 0, 0, -1, 0, 0, 0, -1] : [1, 0, 0, 0, 1, 0, 0, 0, 1]) : rodrigues(nrm(ax).map((v) => v * ang));
  const p = mv3(M, pl.p);
  return { s: 1, M, o: [0, -p[1], 0] };
}

/** Applies a similarity to a placed camera (centre and camera-to-world turn). */
export function moveCamera(pos: number[], rot: M3, T: Sim3): { pos: number[]; rot: M3 } {
  return { pos: mv3(T.M, pos).map((v, k) => v * T.s + T.o[k]), rot: mul3(T.M, rot) };
}

export { mul3, tr3, mv3 };
