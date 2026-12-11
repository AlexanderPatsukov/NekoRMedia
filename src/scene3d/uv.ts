// UV unwrapping for the 3D tab: cutting a mesh into islands (by seams, or by how far the polygons turn), laying each
// island flat (least-squares conformal maps, or a straight projection for near-flat islands), and packing the
// islands into the 0…1 square. Also the simple projections (box, cylinder, sphere, from the view). Plain data in and
// out: the result is the mesh's per-corner `uv`.
import { edgeFaces, ekey, faceNormalRaw, vcount, vec, vget, type MeshData, type V3 } from "./mesh";

const { add, sub, mul, dot, cross, len, norm } = vec;

type P2 = [number, number];

// ------------------------------------------------------------ islands

/** Polygons in islands: split at seams, at open edges, and (with `angle`) where the surface turns more than that. */
export function islands(m: MeshData, opt: { seams: boolean; angle?: number; faces?: number[] }): number[][] {
  const only = opt.faces ? new Set(opt.faces) : null;
  const ef = edgeFaces(m);
  const seam = new Set((opt.seams ? (m.seam ?? []) : []).map(([a, b]) => ekey(a, b)));
  const nrm = m.f.map((f) => norm(faceNormalRaw(m, f)));
  const area = m.f.map((f) => len(faceNormalRaw(m, f)));
  const cosLim = opt.angle !== undefined ? Math.cos((opt.angle * Math.PI) / 180) : -2;
  const owner = new Int32Array(m.f.length).fill(-1);
  const order = m.f.map((_, i) => i).filter((i) => !only || only.has(i));
  // big polygons first: they make the island's direction
  if (opt.angle !== undefined) order.sort((a, b) => area[b] - area[a]);
  const out: number[][] = [];
  for (const seed of order) {
    if (owner[seed] >= 0) continue;
    const id = out.length;
    const list = [seed];
    owner[seed] = id;
    let dir = nrm[seed];
    let acc: V3 = mul(nrm[seed], area[seed]);
    for (let q = 0; q < list.length; q++) {
      const f = m.f[list[q]];
      for (let i = 0; i < f.length; i++) {
        const k = ekey(f[i], f[(i + 1) % f.length]);
        if (seam.has(k)) continue;
        for (const g of ef.get(k) ?? []) {
          if (owner[g] >= 0 || (only && !only.has(g))) continue;
          if (opt.angle !== undefined && dot(nrm[g], dir) < cosLim) continue;
          owner[g] = id;
          list.push(g);
          acc = add(acc, mul(nrm[g], area[g]));
          if (opt.angle !== undefined && len(acc) > 1e-9) dir = norm(acc);
        }
      }
    }
    out.push(list);
  }
  return out;
}

// ------------------------------------------------------------ laying an island flat

/** Two directions across a plane with normal n. */
function basis(n: V3): [V3, V3] {
  const a: V3 = Math.abs(n[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const u = norm(cross(a, n));
  return [u, cross(n, u)];
}

/** Each corner of the island's polygons: its vertex and where it lands. */
interface Flat {
  faces: number[];
  /** per polygon, per corner */
  uv: P2[][];
}

function project(m: MeshData, faces: number[]): Flat {
  let acc: V3 = [0, 0, 0];
  for (const fi of faces) acc = add(acc, faceNormalRaw(m, m.f[fi]));
  const n = len(acc) > 1e-12 ? norm(acc) : ([0, 0, 1] as V3);
  const [u, v] = basis(n);
  return { faces, uv: faces.map((fi) => m.f[fi].map((x) => [dot(vget(m, x), u), dot(vget(m, x), v)] as P2)) };
}

/**
 * Least-squares conformal map of an island (angles kept as well as a flat sheet can): solved with conjugate
 * gradients from the straight projection, two far-apart vertices pinned.
 */
function lscm(m: MeshData, faces: number[]): Flat {
  const start = project(m, faces);
  // unknowns are corners joined across the island's uncut edges: a vertex on a seam gets one per side
  const fpos = new Map(faces.map((fi, q) => [fi, q]));
  const base: number[] = [];
  faces.forEach((fi) => m.f[fi].forEach(() => base.push(base.length)));
  const off: number[] = [];
  let acc = 0;
  for (const fi of faces) off.push(acc), (acc += m.f[fi].length);
  const parent = base.slice();
  const find = (x: number): number => {
    while (parent[x] !== x) x = parent[x] = parent[parent[x]];
    return x;
  };
  const join = (a: number, b: number) => {
    const ra = find(a),
      rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };
  const seam = new Set((m.seam ?? []).map(([a, b]) => ekey(a, b)));
  const ef = edgeFaces(m);
  faces.forEach((fi, q) => {
    const f = m.f[fi];
    for (let i = 0; i < f.length; i++) {
      const a = f[i],
        b = f[(i + 1) % f.length];
      if (seam.has(ekey(a, b))) continue;
      for (const g of ef.get(ekey(a, b)) ?? []) {
        const r = fpos.get(g);
        if (r === undefined || g === fi) continue;
        const h = m.f[g];
        join(off[q] + i, off[r] + h.indexOf(a));
        join(off[q] + ((i + 1) % f.length), off[r] + h.indexOf(b));
      }
    }
  });
  const ids = new Map<number, number>();
  const cornerId = base.map((c) => {
    const r = find(c);
    let k = ids.get(r);
    if (k === undefined) ids.set(r, (k = ids.size));
    return k;
  });
  const idOf = (q: number, c: number) => cornerId[off[q] + c];
  const n = ids.size;
  if (n < 4) return start;
  // starting guess and pins from the projection
  const x0 = new Float64Array(n * 2);
  faces.forEach((fi, q) => m.f[fi].forEach((_, c) => x0.set(start.uv[q][c], idOf(q, c) * 2)));
  let pa = 0,
    pb = 0,
    best = -1;
  // the two vertices farthest apart along the island's longest direction
  {
    let minI = 0,
      maxI = 0;
    for (let i = 0; i < n; i++) {
      if (x0[i * 2] < x0[minI * 2]) minI = i;
      if (x0[i * 2] > x0[maxI * 2]) maxI = i;
    }
    let minJ = 0,
      maxJ = 0;
    for (let i = 0; i < n; i++) {
      if (x0[i * 2 + 1] < x0[minJ * 2 + 1]) minJ = i;
      if (x0[i * 2 + 1] > x0[maxJ * 2 + 1]) maxJ = i;
    }
    for (const [a, b] of [
      [minI, maxI],
      [minJ, maxJ],
    ]) {
      const d = Math.hypot(x0[a * 2] - x0[b * 2], x0[a * 2 + 1] - x0[b * 2 + 1]);
      if (d > best) (best = d), (pa = a), (pb = b);
    }
  }
  if (pa === pb || best < 1e-12) return start;
  // triangles: their corners (local ids) and the complex weights of the conformal energy
  const tri: number[] = [];
  const wr: number[] = [];
  const wi: number[] = [];
  faces.forEach((fi, q) => {
    const f = m.f[fi];
    for (let k = 1; k + 1 < f.length; k++) {
      const cs = [0, k, k + 1];
      const P = cs.map((c) => vget(m, f[c]));
      const e1 = sub(P[1], P[0]),
        e2 = sub(P[2], P[0]);
      const l1 = len(e1);
      const nn = cross(e1, e2);
      const area2 = len(nn);
      if (l1 < 1e-12 || area2 < 1e-14) continue;
      const ax = mul(e1, 1 / l1);
      const ay = norm(cross(nn, ax));
      // corners in the triangle's own plane
      const p = [
        [0, 0],
        [l1, 0],
        [dot(e2, ax), dot(e2, ay)],
      ];
      const s = 1 / Math.sqrt(area2);
      for (let j = 0; j < 3; j++) {
        const a = p[(j + 2) % 3],
          b = p[(j + 1) % 3];
        tri.push(idOf(q, cs[j]));
        wr.push((a[0] - b[0]) * s);
        wi.push((a[1] - b[1]) * s);
      }
    }
  });
  const nt = tri.length / 3;
  const pinned = new Uint8Array(n);
  pinned[pa] = pinned[pb] = 1;
  // A·x: two rows per triangle (real and imaginary part of Σ W·U)
  const Ax = (x: Float64Array, out: Float64Array) => {
    for (let t = 0; t < nt; t++) {
      let re = 0,
        im = 0;
      for (let j = 0; j < 3; j++) {
        const q = t * 3 + j,
          i = tri[q];
        const u = x[i * 2],
          v = x[i * 2 + 1];
        re += wr[q] * u - wi[q] * v;
        im += wi[q] * u + wr[q] * v;
      }
      out[t * 2] = re;
      out[t * 2 + 1] = im;
    }
  };
  const ATy = (y: Float64Array, out: Float64Array) => {
    out.fill(0);
    for (let t = 0; t < nt; t++) {
      const re = y[t * 2],
        im = y[t * 2 + 1];
      for (let j = 0; j < 3; j++) {
        const q = t * 3 + j,
          i = tri[q];
        out[i * 2] += wr[q] * re + wi[q] * im;
        out[i * 2 + 1] += -wi[q] * re + wr[q] * im;
      }
    }
  };
  const x = Float64Array.from(x0);
  const tmp = new Float64Array(nt * 2);
  const g = new Float64Array(n * 2);
  const mask = (v: Float64Array) => {
    for (let i = 0; i < n; i++) if (pinned[i]) v[i * 2] = v[i * 2 + 1] = 0;
  };
  // residual r = -AᵀA·x (pins fixed)
  Ax(x, tmp);
  ATy(tmp, g);
  const r = g.map((z) => -z);
  mask(r);
  const p = Float64Array.from(r);
  const Ap = new Float64Array(n * 2);
  let rr = r.reduce((s, z) => s + z * z, 0);
  const tol = rr * 1e-12;
  const iters = Math.min(4000, 40 + n * 4);
  for (let it = 0; it < iters && rr > tol && rr > 1e-30; it++) {
    Ax(p, tmp);
    ATy(tmp, Ap);
    mask(Ap);
    let pAp = 0;
    for (let i = 0; i < n * 2; i++) pAp += p[i] * Ap[i];
    if (pAp <= 1e-30) break;
    const a = rr / pAp;
    let nr = 0;
    for (let i = 0; i < n * 2; i++) {
      x[i] += a * p[i];
      r[i] -= a * Ap[i];
      nr += r[i] * r[i];
    }
    const b = nr / rr;
    rr = nr;
    for (let i = 0; i < n * 2; i++) p[i] = r[i] + b * p[i];
  }
  if (!x.every(Number.isFinite)) return start;
  return { faces, uv: faces.map((fi, q) => m.f[fi].map((_, c) => [x[idOf(q, c) * 2], x[idOf(q, c) * 2 + 1]] as P2)) };
}

// ------------------------------------------------------------ fitting and packing

function area3(m: MeshData, faces: number[]) {
  let a = 0;
  for (const fi of faces) a += len(faceNormalRaw(m, m.f[fi])) / 2;
  return a;
}
function area2(fl: Flat) {
  let a = 0;
  for (const u of fl.uv) for (let i = 0; i < u.length; i++) a += (u[i][0] * u[(i + 1) % u.length][1] - u[(i + 1) % u.length][0] * u[i][1]) / 2;
  return a;
}

/** Scales an island to its surface size, flips it if it came out mirrored, turns it to its smallest box. */
function settle(m: MeshData, fl: Flat) {
  let a2 = area2(fl);
  if (a2 < 0) {
    for (const u of fl.uv) for (const p of u) p[0] = -p[0];
    a2 = -a2;
  }
  const s = a2 > 1e-14 ? Math.sqrt(area3(m, fl.faces) / a2) : 1;
  const pts = fl.uv.flat();
  for (const p of pts) (p[0] *= s), (p[1] *= s);
  // the turn that gives the smallest box (tried every 2°)
  let bestA = 0,
    bestArea = Infinity;
  for (let d = 0; d < 90; d += 2) {
    const a = (d * Math.PI) / 180,
      c = Math.cos(a),
      sn = Math.sin(a);
    let x0 = Infinity,
      x1 = -Infinity,
      y0 = Infinity,
      y1 = -Infinity;
    for (const p of pts) {
      const x = p[0] * c - p[1] * sn,
        y = p[0] * sn + p[1] * c;
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      y0 = Math.min(y0, y);
      y1 = Math.max(y1, y);
    }
    const ar = (x1 - x0) * (y1 - y0);
    if (ar < bestArea - 1e-12) (bestArea = ar), (bestA = a);
  }
  const c = Math.cos(bestA),
    sn = Math.sin(bestA);
  for (const p of pts) {
    const x = p[0] * c - p[1] * sn,
      y = p[0] * sn + p[1] * c;
    p[0] = x;
    p[1] = y;
  }
}

/** Puts the islands side by side in rows inside 0…1 (tallest first), with a gap of `margin` (in 0…1 units). */
export function pack(islandsUv: P2[][][], margin = 0.01) {
  const boxes = islandsUv.map((uv, i) => {
    const pts = uv.flat();
    let x0 = Infinity,
      x1 = -Infinity,
      y0 = Infinity,
      y1 = -Infinity;
    for (const p of pts) {
      x0 = Math.min(x0, p[0]);
      x1 = Math.max(x1, p[0]);
      y0 = Math.min(y0, p[1]);
      y1 = Math.max(y1, p[1]);
    }
    if (!pts.length) x0 = x1 = y0 = y1 = 0;
    return { i, pts, x0, y0, w: x1 - x0, h: y1 - y0, x: 0, y: 0 };
  });
  const total = boxes.reduce((s, b) => s + b.w * b.h, 0);
  if (total <= 0) return;
  // the gap in the islands' own units: scale ≈ 1 / side
  let side = Math.sqrt(total) * 1.15;
  let best: { side: number; place: { x: number; y: number }[] } | null = null;
  const order = [...boxes].sort((a, b) => b.h - a.h);
  for (let tries = 0; tries < 12; tries++) {
    const gap = margin * side;
    let x = gap,
      y = gap,
      rowH = 0,
      wMax = 0;
    const place: { x: number; y: number }[] = new Array(boxes.length);
    for (const b of order) {
      if (x + b.w + gap > side && x > gap) {
        x = gap;
        y += rowH + gap;
        rowH = 0;
      }
      place[b.i] = { x, y };
      x += b.w + gap;
      rowH = Math.max(rowH, b.h);
      wMax = Math.max(wMax, x);
    }
    const used = Math.max(wMax, y + rowH + gap);
    if (!best || used < best.side) best = { side: used, place };
    // a wide, low result packs better a little narrower; a tall one wider
    side = y + rowH + gap > side ? side * 1.06 : side * 0.96;
  }
  const s = 1 / best!.side;
  for (const b of boxes) {
    const pl = best!.place[b.i];
    for (const p of b.pts) {
      p[0] = (p[0] - b.x0 + pl.x) * s;
      p[1] = (p[1] - b.y0 + pl.y) * s;
    }
  }
}

/** Writes island corners back into the mesh's `uv` (polygons not in any island keep theirs, or get zeros). */
function store(m: MeshData, flats: Flat[]) {
  if (!m.uv || m.uv.length !== m.f.length) m.uv = m.f.map((f, i) => m.uv?.[i]?.length === f.length * 2 ? m.uv[i] : new Array(f.length * 2).fill(0));
  for (const fl of flats) fl.faces.forEach((fi, q) => (m.uv![fi] = fl.uv[q].flat()));
}

// ------------------------------------------------------------ the commands

/** Unwrap: cut at the seams, lay each piece flat (conformal), pack. `faces` limits it to those polygons. */
export function unwrap(m: MeshData, faces?: number[], margin = 0.01) {
  const flats = islands(m, { seams: true, faces }).map((is) => lscm(m, is));
  flats.forEach((f) => settle(m, f));
  pack(
    flats.map((f) => f.uv),
    margin,
  );
  store(m, flats);
  return flats.length;
}

/** Smart projection: pieces where the surface turns less than `angle`, each projected flat, packed. */
export function smartProject(m: MeshData, angle = 66, faces?: number[], margin = 0.01) {
  const flats = islands(m, { seams: true, angle, faces }).map((is) => project(m, is));
  flats.forEach((f) => settle(m, f));
  pack(
    flats.map((f) => f.uv),
    margin,
  );
  store(m, flats);
  return flats.length;
}

/**
 * How much of the used UV area two or more polygons share (0…1), sampled on a `n`×`n` grid of the 0…1 square.
 * Painting repeats on every polygon that shares the spot, so a layout like the primitive cube's (each face on the whole square) gives 1.
 */
export function uvOverlap(m: MeshData, n = 64): number {
  if (!m.uv) return 0;
  const owner = new Int32Array(n * n).fill(-1);
  const shared = new Uint8Array(n * n);
  m.uv.forEach((u, fi) => {
    const k = u.length / 2;
    for (let i = 1; i + 1 < k; i++) {
      const ax = u[0] * n, ay = u[1] * n, bx = u[i * 2] * n, by = u[i * 2 + 1] * n, cx = u[i * 2 + 2] * n, cy = u[i * 2 + 3] * n;
      const d = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
      if (Math.abs(d) < 1e-12) continue;
      const x0 = Math.max(0, Math.floor(Math.min(ax, bx, cx))), x1 = Math.min(n - 1, Math.ceil(Math.max(ax, bx, cx)));
      const y0 = Math.max(0, Math.floor(Math.min(ay, by, cy))), y1 = Math.min(n - 1, Math.ceil(Math.max(ay, by, cy)));
      for (let y = y0; y <= y1; y++)
        for (let x = x0; x <= x1; x++) {
          const px = x + 0.5, py = y + 0.5;
          const w1 = ((bx - px) * (cy - py) - (by - py) * (cx - px)) / d;
          const w2 = ((cx - px) * (ay - py) - (cy - py) * (ax - px)) / d;
          if (w1 < 0 || w2 < 0 || w1 + w2 > 1) continue;
          const c = y * n + x;
          if (owner[c] === -1) owner[c] = fi;
          else if (owner[c] !== fi) shared[c] = 1;
        }
    }
  });
  let used = 0, both = 0;
  for (let c = 0; c < n * n; c++) if (owner[c] !== -1) (used++, (both += shared[c]));
  return used ? both / used : 0;
}

const facesOrAll = (m: MeshData, faces?: number[]) => faces ?? m.f.map((_, i) => i);

/** Box mapping: each polygon projected along the axis it faces most, `size` metres per texture repeat. */
export function cubeProject(m: MeshData, faces?: number[], size = 2) {
  const flats: Flat[] = [];
  for (const fi of facesOrAll(m, faces)) {
    const f = m.f[fi];
    const n = faceNormalRaw(m, f);
    const ax = [Math.abs(n[0]), Math.abs(n[1]), Math.abs(n[2])];
    const k = ax[0] >= ax[1] && ax[0] >= ax[2] ? 0 : ax[1] >= ax[2] ? 1 : 2;
    const s = Math.sign(n[k]) || 1;
    flats.push({
      faces: [fi],
      uv: [
        f.map((x) => {
          const p = vget(m, x);
          const uv: P2 = k === 0 ? [-s * p[2], p[1]] : k === 1 ? [p[0], -s * p[2]] : [s * p[0], p[1]];
          return [uv[0] / size + 0.5, uv[1] / size + 0.5];
        }),
      ],
    });
  }
  store(m, flats);
}

/** Fixes the jump at the wrap-around (u from 0.99 to 0.01 inside one polygon). */
function unwrapU(u: P2[]) {
  const base = u[0][0];
  for (const p of u) {
    if (p[0] - base > 0.5) p[0] -= 1;
    if (base - p[0] > 0.5) p[0] += 1;
  }
}

function centre(m: MeshData, faces: number[]): V3 {
  let lo: V3 = [Infinity, Infinity, Infinity],
    hi: V3 = [-Infinity, -Infinity, -Infinity];
  for (const fi of faces)
    for (const x of m.f[fi]) {
      const p = vget(m, x);
      lo = [Math.min(lo[0], p[0]), Math.min(lo[1], p[1]), Math.min(lo[2], p[2])];
      hi = [Math.max(hi[0], p[0]), Math.max(hi[1], p[1]), Math.max(hi[2], p[2])];
    }
  return [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2];
}

/** Cylinder mapping around the vertical axis. */
export function cylinderProject(m: MeshData, faces?: number[]) {
  const fs = facesOrAll(m, faces);
  const c = centre(m, fs);
  let y0 = Infinity,
    y1 = -Infinity;
  for (const fi of fs) for (const x of m.f[fi]) (y0 = Math.min(y0, m.v[x * 3 + 1])), (y1 = Math.max(y1, m.v[x * 3 + 1]));
  const hgt = y1 - y0 || 1;
  const flats: Flat[] = fs.map((fi) => {
    const u = m.f[fi].map((x) => {
      const p = sub(vget(m, x), c);
      return [0.5 + Math.atan2(p[0], p[2]) / (Math.PI * 2), (p[1] + c[1] - y0) / hgt] as P2;
    });
    unwrapU(u);
    return { faces: [fi], uv: [u] };
  });
  store(m, flats);
}

/** Sphere mapping (longitude and latitude around the middle). */
export function sphereProject(m: MeshData, faces?: number[]) {
  const fs = facesOrAll(m, faces);
  const c = centre(m, fs);
  const flats: Flat[] = fs.map((fi) => {
    const u = m.f[fi].map((x) => {
      const p = norm(sub(vget(m, x), c));
      return [0.5 + Math.atan2(p[0], p[2]) / (Math.PI * 2), 0.5 + Math.asin(Math.max(-1, Math.min(1, p[1]))) / Math.PI] as P2;
    });
    unwrapU(u);
    return { faces: [fi], uv: [u] };
  });
  store(m, flats);
}

/** Projection from the view: `toView` takes a vertex (object space) to the screen's −1…1 square. */
export function viewProject(m: MeshData, toView: (p: V3) => P2, faces?: number[]) {
  const fs = facesOrAll(m, faces);
  const flats: Flat[] = fs.map((fi) => ({ faces: [fi], uv: [m.f[fi].map((x) => toView(vget(m, x)))] }));
  // fit the projected part into 0…1, keeping its proportions
  const pts = flats.flatMap((f) => f.uv.flat());
  let x0 = Infinity,
    x1 = -Infinity,
    y0 = Infinity,
    y1 = -Infinity;
  for (const p of pts) (x0 = Math.min(x0, p[0])), (x1 = Math.max(x1, p[0])), (y0 = Math.min(y0, p[1])), (y1 = Math.max(y1, p[1]));
  const s = 1 / Math.max(x1 - x0, y1 - y0, 1e-9);
  for (const p of pts) (p[0] = (p[0] - x0) * s), (p[1] = (p[1] - y0) * s);
  store(m, flats);
}

/** Re-packs the islands the mesh's UVs already form (pieces that share UV corners). */
export function repack(m: MeshData, faces?: number[], margin = 0.01) {
  if (!m.uv) return 0;
  const fs = facesOrAll(m, faces);
  // islands in UV space: polygons sharing an edge with the same UVs on both sides
  const ef = edgeFaces(m);
  const owner = new Map<number, number>();
  const groups: number[][] = [];
  const uvKey = (fi: number, v: number) => {
    const c = m.f[fi].indexOf(v);
    return `${m.uv![fi][c * 2].toFixed(5)},${m.uv![fi][c * 2 + 1].toFixed(5)}`;
  };
  const inSet = new Set(fs);
  for (const s of fs) {
    if (owner.has(s)) continue;
    const g = [s];
    owner.set(s, groups.length);
    for (let q = 0; q < g.length; q++) {
      const f = m.f[g[q]];
      for (let i = 0; i < f.length; i++) {
        const a = f[i],
          b = f[(i + 1) % f.length];
        for (const o of ef.get(ekey(a, b)) ?? []) {
          if (owner.has(o) || !inSet.has(o)) continue;
          if (uvKey(o, a) === uvKey(g[q], a) && uvKey(o, b) === uvKey(g[q], b)) {
            owner.set(o, groups.length);
            g.push(o);
          }
        }
      }
    }
    groups.push(g);
  }
  const flats: Flat[] = groups.map((g) => ({ faces: g, uv: g.map((fi) => m.f[fi].map((_, c) => [m.uv![fi][c * 2], m.uv![fi][c * 2 + 1]] as P2)) }));
  // keep the shapes (shared corners are separate points here, so move them as one by island)
  pack(
    flats.map((f) => f.uv),
    margin,
  );
  store(m, flats);
  return flats.length;
}

/** Marks (or clears) the edges between the given vertices as seams. */
export function markSeams(m: MeshData, verts: Set<number>, on: boolean) {
  const ef = edgeFaces(m);
  const cur = new Map((m.seam ?? []).map((e) => [ekey(e[0], e[1]), e] as const));
  for (const k of ef.keys()) {
    const a = Math.floor(k / 0x200000),
      b = k % 0x200000;
    if (!verts.has(a) || !verts.has(b)) continue;
    if (on) cur.set(k, [a, b]);
    else cur.delete(k);
  }
  m.seam = [...cur.values()];
  if (!m.seam.length) delete m.seam;
  void vcount;
}
