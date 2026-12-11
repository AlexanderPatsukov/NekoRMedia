// Flat things in the shot: a plane followed through the video by the picture inside four corners (a phone's screen,
// a sign, a wall), and its place in 3D from those corners; and the 2D motion of the whole frame for stabilising it.
// Pixel places are x right, y down.
import { corners, lkTrack, symEigen, type Gray } from "./track";

export type Quad = [number, number][]; // top left, top right, bottom right, bottom left
export type H3 = number[]; // 3×3 row major

export function applyH(H: H3, p: [number, number]): [number, number] {
  const w = H[6] * p[0] + H[7] * p[1] + H[8];
  return [(H[0] * p[0] + H[1] * p[1] + H[2]) / w, (H[3] * p[0] + H[4] * p[1] + H[5]) / w];
}

/** Points moved and scaled so they sit around 0 at about √2 away (for a well-conditioned fit), and the move. */
function normalise(p: [number, number][]): { q: [number, number][]; T: H3 } {
  let cx = 0,
    cy = 0;
  for (const [x, y] of p) (cx += x), (cy += y);
  cx /= p.length;
  cy /= p.length;
  let d = 0;
  for (const [x, y] of p) d += Math.hypot(x - cx, y - cy);
  const s = Math.SQRT2 / Math.max(1e-9, d / p.length);
  return { q: p.map(([x, y]) => [(x - cx) * s, (y - cy) * s]), T: [s, 0, -cx * s, 0, s, -cy * s, 0, 0, 1] };
}

const mulH = (a: H3, b: H3): H3 => {
  const o = new Array(9).fill(0);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) o[i * 3 + j] += a[i * 3 + k] * b[k * 3 + j];
  return o;
};
export function invH(m: H3): H3 | null {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h,
    B = -(d * i - f * g),
    C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-15) return null;
  return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det, B / det, (a * i - c * g) / det, -(a * f - c * d) / det, C / det, -(a * h - b * g) / det, (a * e - b * d) / det];
}

/** The homography taking `a` to `b` (4 or more matches, least squares). */
export function homography(a: [number, number][], b: [number, number][]): H3 | null {
  if (a.length < 4) return null;
  const na = normalise(a),
    nb = normalise(b);
  const M = new Array(81).fill(0);
  const row = (r: number[]) => {
    for (let i = 0; i < 9; i++) for (let j = 0; j < 9; j++) M[i * 9 + j] += r[i] * r[j];
  };
  for (let k = 0; k < a.length; k++) {
    const [x, y] = na.q[k],
      [u, v] = nb.q[k];
    row([-x, -y, -1, 0, 0, 0, u * x, u * y, u]);
    row([0, 0, 0, -x, -y, -1, v * x, v * y, v]);
  }
  const h = symEigen(M, 9).vecs[0];
  const Tb = invH(nb.T);
  if (!Tb) return null;
  const H = mulH(mulH(Tb, h), na.T);
  const s = H[8] || 1;
  return H.map((x) => x / s);
}

function rnd(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

/** A homography from matches with some wrong ones among them (RANSAC, then refit on the ones that agree). */
export function robustHomography(a: [number, number][], b: [number, number][], thr = 2, iters = 300, seed = 3): { H: H3; inliers: boolean[] } | null {
  const n = a.length;
  if (n < 4) return null;
  const r = rnd(seed);
  let best: boolean[] | null = null,
    bestN = 0;
  const count = (H: H3) => {
    const ins = a.map((p, i) => {
      const q = applyH(H, p);
      return Math.hypot(q[0] - b[i][0], q[1] - b[i][1]) < thr;
    });
    return { ins, k: ins.filter(Boolean).length };
  };
  for (let it = 0; it < iters; it++) {
    const pick = new Set<number>();
    while (pick.size < 4) pick.add(Math.floor(r() * n));
    const ids = [...pick];
    const H = homography(ids.map((i) => a[i]), ids.map((i) => b[i]));
    if (!H) continue;
    const { ins, k } = count(H);
    if (k > bestN) (bestN = k), (best = ins);
    if (bestN > n * 0.9) break;
  }
  if (!best || bestN < Math.max(4, n * 0.25)) return null;
  let H = homography(a.filter((_, i) => best![i]), b.filter((_, i) => best![i]));
  if (!H) return null;
  // once more with the matches the refit agrees with
  const again = count(H);
  if (again.k >= bestN) {
    const H2 = homography(a.filter((_, i) => again.ins[i]), b.filter((_, i) => again.ins[i]));
    if (H2) (H = H2), (best = again.ins);
  }
  return { H, inliers: best };
}

const inside = (q: Quad, p: [number, number]) => {
  // a convex quad (either winding): the point on the same side of every edge
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i],
      b = q[(i + 1) % 4];
    const c = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
    if (Math.abs(c) < 1e-9) continue;
    const s = Math.sign(c);
    if (sign && s !== sign) return false;
    sign = s;
  }
  return true;
};

/** The quad shrunk towards its middle (points right at its edge often belong to what is behind). */
function shrink(q: Quad, k: number): Quad {
  const cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4,
    cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4;
  return q.map(([x, y]) => [cx + (x - cx) * k, cy + (y - cy) * k]) as Quad;
}

/**
 * Follows a plane from one frame to the next: corners found inside its quad (pixels of `a`), followed into `b`, and
 * the homography between the two moves the quad. Null when it was lost.
 */
export function followQuad(a: Gray[], b: Gray[], q: Quad, guess?: H3 | null): { quad: Quad; H: H3; n: number } | null {
  const w = a[0].w,
    hh = a[0].h;
  const inner = shrink(q, 0.94);
  const xs = inner.map((p) => p[0]),
    ys = inner.map((p) => p[1]);
  const area = Math.abs(
    inner.reduce((s, p, i) => {
      const n = inner[(i + 1) % 4];
      return s + p[0] * n[1] - n[0] * p[1];
    }, 0) / 2,
  );
  if (area < 64) return null;
  // corners inside: spaced by the quad's size, more for a larger one
  const want = Math.max(30, Math.min(260, Math.round(area / 300)));
  const all = corners(a[0], want * 4, Math.max(4, Math.sqrt(area / want) * 0.6), [], 6);
  const pts = all.filter((p) => p[0] >= Math.min(...xs) && p[0] <= Math.max(...xs) && p[1] >= Math.min(...ys) && p[1] <= Math.max(...ys) && inside(inner, p)).slice(0, want);
  if (pts.length < 8) return null;
  const guesses = guess ? pts.map((p) => {
    const g = applyH(guess, p);
    return [g[0] - p[0], g[1] - p[1]] as [number, number];
  }) : undefined;
  const got = lkTrack(a, b, pts, 7, 0.8, guesses);
  const src: [number, number][] = [],
    dst: [number, number][] = [];
  got.forEach((g, i) => {
    if (g && g[0] >= 0 && g[1] >= 0 && g[0] < w && g[1] < hh) src.push(pts[i]), dst.push(g);
  });
  if (src.length < 8) return null;
  const fit = robustHomography(src, dst, 1.5);
  if (!fit) return null;
  return { quad: q.map((p) => applyH(fit.H, p)) as Quad, H: fit.H, n: fit.inliers.filter(Boolean).length };
}

// ------------------------------------------------------------ the plane in 3D

/**
 * A rectangle's place in front of the camera from its four corners (straight views: pixels from the picture's centre
 * divided by the focal length). The rectangle is `wide` across; `aspect` (width / height) is found from the corners
 * when not given. Returns its turn R (columns: its x right, y down and normal into the scene, in the camera's x right,
 * y down, z forward) and its middle t, or null for corners no rectangle could make.
 */
export function rectPose(q: Quad, wide = 1, aspect?: number): { R: number[]; t: number[]; aspect: number } | null {
  // the unit square to the corners
  const H = homography(
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ],
    q,
  );
  if (!H) return null;
  const h1 = [H[0], H[3], H[6]],
    h2 = [H[1], H[4], H[7]],
    h3 = [H[2], H[5], H[8]];
  const l1 = Math.hypot(...h1),
    l2 = Math.hypot(...h2);
  if (!(l1 > 0 && l2 > 0)) return null;
  // the square's sides are the rectangle's: their lengths in space give its shape
  const asp = aspect ?? l1 / l2;
  // x = h1 / l1, y = h2 / l2, made exactly square to each other
  let x = h1.map((v) => v / l1),
    y = h2.map((v) => v / l2);
  const bis = [x[0] + y[0], x[1] + y[1], x[2] + y[2]],
    dif = [x[0] - y[0], x[1] - y[1], x[2] - y[2]];
  const lb = Math.hypot(...bis),
    ld = Math.hypot(...dif);
  x = bis.map((v, k) => (v / lb + dif[k] / ld) * Math.SQRT1_2);
  y = bis.map((v, k) => (v / lb - dif[k] / ld) * Math.SQRT1_2);
  const z = [x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0]];
  // the unit square's corner (0,0) sits at h3 / scale; a side of length `wide` along x
  const scale = l1 / wide;
  let corner = h3.map((v) => v / scale);
  let R = [x[0], y[0], z[0], x[1], y[1], z[1], x[2], y[2], z[2]];
  if (corner[2] < 0) {
    // behind the camera: the other sign of the homography
    corner = corner.map((v) => -v);
    R = [-x[0], -y[0], z[0], -x[1], -y[1], z[1], -x[2], -y[2], z[2]];
  }
  const tall = wide / asp;
  // from the corner to the middle along its own sides
  const t = [0, 1, 2].map((k) => corner[k] + R[k * 3] * (wide / 2) + R[k * 3 + 1] * (tall / 2));
  return { R, t, aspect: asp };
}

// ------------------------------------------------------------ stabilising

/** x' = s·R(a)·x + t: a turn, a size and a move in the picture. */
export interface Sim2 {
  s: number;
  a: number;
  tx: number;
  ty: number;
}
export const simApply = (m: Sim2, p: [number, number]): [number, number] => {
  const c = Math.cos(m.a) * m.s,
    s = Math.sin(m.a) * m.s;
  return [c * p[0] - s * p[1] + m.tx, s * p[0] + c * p[1] + m.ty];
};
export const simMul = (m: Sim2, n: Sim2): Sim2 => {
  const [tx, ty] = simApply(m, [n.tx, n.ty]);
  return { s: m.s * n.s, a: m.a + n.a, tx, ty };
};
export const simInv = (m: Sim2): Sim2 => {
  const s = 1 / m.s,
    a = -m.a;
  const c = Math.cos(a) * s,
    sn = Math.sin(a) * s;
  return { s, a, tx: -(c * m.tx - sn * m.ty), ty: -(sn * m.tx + c * m.ty) };
};

/** The best similarity taking `a` to `b` (least squares). `fit`: what may change (a move always). */
export function fitSim(a: [number, number][], b: [number, number][], fit: { turn: boolean; size: boolean }): Sim2 | null {
  const n = a.length;
  if (!n) return null;
  let ax = 0,
    ay = 0,
    bx = 0,
    by = 0;
  for (let i = 0; i < n; i++) (ax += a[i][0]), (ay += a[i][1]), (bx += b[i][0]), (by += b[i][1]);
  (ax /= n), (ay /= n), (bx /= n), (by /= n);
  let sxx = 0,
    sxy = 0,
    va = 0,
    vb = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i][0] - ax,
      y = a[i][1] - ay,
      u = b[i][0] - bx,
      v = b[i][1] - by;
    sxx += x * u + y * v;
    sxy += x * v - y * u;
    va += x * x + y * y;
    vb += u * u + v * v;
  }
  const ang = fit.turn && n >= 2 ? Math.atan2(sxy, sxx) : 0;
  let s = 1;
  if (fit.size && n >= 2 && va > 1e-9) s = Math.max(0.5, Math.min(2, (Math.cos(ang) * sxx + Math.sin(ang) * sxy) / va));
  const m: Sim2 = { s, a: ang, tx: 0, ty: 0 };
  const [px, py] = simApply(m, [ax, ay]);
  m.tx = bx - px;
  m.ty = by - py;
  void vb;
  return m;
}

/** A similarity from matches, the wrong ones left out (RANSAC on pairs). */
export function robustSim(a: [number, number][], b: [number, number][], fit: { turn: boolean; size: boolean }, thr = 2, seed = 5): Sim2 | null {
  const n = a.length;
  if (!n) return null;
  if (n < 3) return fitSim(a, b, fit);
  const r = rnd(seed);
  let best: number[] = [];
  for (let it = 0; it < 120; it++) {
    const i = Math.floor(r() * n);
    let j = Math.floor(r() * n);
    if (j === i) j = (i + 1) % n;
    const m = fitSim([a[i], a[j]], [b[i], b[j]], fit);
    if (!m) continue;
    const ins: number[] = [];
    for (let k = 0; k < n; k++) {
      const q = simApply(m, a[k]);
      if (Math.hypot(q[0] - b[k][0], q[1] - b[k][1]) < thr) ins.push(k);
    }
    if (ins.length > best.length) best = ins;
    if (best.length > n * 0.9) break;
  }
  if (best.length < 2) return fitSim(a, b, fit);
  return fitSim(best.map((k) => a[k]), best.map((k) => b[k]), fit);
}

export interface StabOpts {
  /** frames of smoothing either side (0: hold the first frame still) */
  smooth: number;
  turn: boolean;
  size: boolean;
}

/**
 * The correction for each frame that steadies the shot: the frame's motion from the followed points (`at`: per
 * point, frame → pixel place), smoothed (or held), and the difference as a similarity on the frame's pixels.
 */
export function stabilise(at: Map<number, [number, number]>[], frames: number[], opts: StabOpts): Map<number, Sim2> {
  const fit = { turn: opts.turn, size: opts.size };
  // the camera's path: frame 0 to each frame
  const path = new Map<number, Sim2>();
  let acc: Sim2 = { s: 1, a: 0, tx: 0, ty: 0 };
  path.set(frames[0], acc);
  for (let i = 1; i < frames.length; i++) {
    const f0 = frames[i - 1],
      f1 = frames[i];
    const a: [number, number][] = [],
      b: [number, number][] = [];
    for (const p of at) {
      const p0 = p.get(f0),
        p1 = p.get(f1);
      if (p0 && p1) a.push(p0), b.push(p1);
    }
    const step = robustSim(a, b, fit) ?? { s: 1, a: 0, tx: 0, ty: 0 };
    acc = simMul(step, acc);
    path.set(f1, acc);
  }
  // the smoothed path (its parameters averaged over a window), or held at the first frame
  const out = new Map<number, Sim2>();
  const P = frames.map((f) => path.get(f)!);
  const R = opts.smooth;
  for (let i = 0; i < frames.length; i++) {
    let goal: Sim2 = { s: 1, a: 0, tx: 0, ty: 0 };
    if (R > 0) {
      let ws = 0,
        ls = 0,
        as = 0,
        tx = 0,
        ty = 0;
      for (let k = -Math.ceil(R * 2); k <= Math.ceil(R * 2); k++) {
        // the window shrinks at the ends so the first and last frames are not pulled
        const j = i + k;
        if (j < 0 || j >= frames.length) continue;
        const w = Math.exp(-(k * k) / (2 * R * R));
        ws += w;
        ls += w * Math.log(P[j].s);
        as += w * P[j].a;
        tx += w * P[j].tx;
        ty += w * P[j].ty;
      }
      goal = { s: Math.exp(ls / ws), a: as / ws, tx: tx / ws, ty: ty / ws };
    }
    // a point seen at x in this frame was at path⁻¹(x) in the first; it should show at goal(path⁻¹(x))
    out.set(frames[i], simMul(goal, simInv(P[i])));
  }
  return out;
}

/** How much to enlarge the steadied frames (about the middle) so no edge ever shows. `w`, `h`: the frame. */
export function coverZoom(fix: Iterable<Sim2>, w: number, h: number, max = 1.5): number {
  let z = 1;
  const cx = w / 2,
    cy = h / 2;
  for (const m of fix) {
    // every corner of the shown frame must come from inside the picture: corners pulled in by z, mapped back
    const inv = simInv(m);
    let lo = 1,
      hi = max;
    const ok = (zz: number) =>
      [
        [0, 0],
        [w, 0],
        [w, h],
        [0, h],
      ].every(([x, y]) => {
        const p = simApply(inv, [cx + (x - cx) / zz, cy + (y - cy) / zz]);
        return p[0] >= -0.5 && p[1] >= -0.5 && p[0] <= w + 0.5 && p[1] <= h + 0.5;
      });
    if (ok(z)) continue;
    if (!ok(max)) return max;
    for (let k = 0; k < 20; k++) {
      const mid = (lo + hi) / 2;
      if (ok(mid)) hi = mid;
      else lo = mid;
    }
    z = Math.max(z, hi);
  }
  return Math.min(max, z * 1.005);
}
