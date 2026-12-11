// More edit-mode operations on polygon meshes: subdivide (with any number of cuts), dissolve (vertices, edges, faces
// without leaving holes) and bridge (join two edge loops with a band of quads). Plain data, like mesh.ts.
import { edgeFaces, edges, ekey, ekeyParts, facesOf, removeUnused, vcount, vget, vec, type MeshData, type V3 } from "./mesh";

const lerp2 = (a: number[], b: number[], t: number) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];

// ------------------------------------------------------------ subdivide

/**
 * Cuts the faces into smaller ones: every edge of them gets `cuts` new points, quads become a grid, other polygons a
 * fan of quads around their centre (one cut) or of triangles (more). Neighbouring faces take the new points into their
 * edges, so no cracks open. Returns the vertices of the new faces.
 */
export function subdivideFaces(m: MeshData, faces: Set<number>, cuts = 1): Set<number> {
  const n = Math.max(1, Math.min(20, Math.round(cuts)));
  const out = new Set<number>();
  if (!faces.size) return out;
  const nv = (p: V3) => {
    m.v.push(p[0], p[1], p[2]);
    return vcount(m) - 1;
  };
  // the points on each cut edge, from the lower vertex index to the higher
  const ep = new Map<number, number[]>();
  for (const fi of faces) {
    const f = m.f[fi];
    for (let i = 0; i < f.length; i++) {
      const a = f[i],
        b = f[(i + 1) % f.length];
      const k = ekey(a, b);
      if (ep.has(k)) continue;
      const lo = Math.min(a, b),
        hi = Math.max(a, b);
      const P = vget(m, lo),
        Q = vget(m, hi);
      ep.set(k, Array.from({ length: n }, (_, j) => nv(vec.lerp(P, Q, (j + 1) / (n + 1)))));
    }
  }
  // the points along a directed edge a→b (without its ends)
  const along = (a: number, b: number) => {
    const pts = ep.get(ekey(a, b))!;
    return a < b ? pts : pts.slice().reverse();
  };
  const nf: number[][] = [];
  const nuv: number[][] = [];
  const hasUv = !!m.uv;
  m.f.forEach((f, fi) => {
    const u = m.uv?.[fi] ?? [];
    const uvc = (c: number) => [u[c * 2] ?? 0, u[c * 2 + 1] ?? 0];
    if (!faces.has(fi)) {
      // a neighbour: the new points go into its cut edges
      const poly: number[] = [];
      const pu: number[] = [];
      for (let i = 0; i < f.length; i++) {
        const a = f[i],
          b = f[(i + 1) % f.length];
        poly.push(a);
        if (hasUv) pu.push(...uvc(i));
        if (ep.has(ekey(a, b))) {
          along(a, b).forEach((v, j) => {
            poly.push(v);
            if (hasUv) pu.push(...lerp2(uvc(i), uvc((i + 1) % f.length), (j + 1) / (n + 1)));
          });
        }
      }
      nf.push(poly);
      nuv.push(pu);
      return;
    }
    if (f.length === 4) {
      // a grid: (i, j) runs along corner 0→1 and 0→3
      const [c0, c1, c2, c3] = f;
      const N = n + 1;
      const g: number[][] = Array.from({ length: N + 1 }, () => new Array<number>(N + 1));
      g[0][0] = c0;
      g[N][0] = c1;
      g[N][N] = c2;
      g[0][N] = c3;
      along(c0, c1).forEach((v, k) => (g[k + 1][0] = v));
      along(c3, c2).forEach((v, k) => (g[k + 1][N] = v));
      along(c0, c3).forEach((v, k) => (g[0][k + 1] = v));
      along(c1, c2).forEach((v, k) => (g[N][k + 1] = v));
      const P = [c0, c1, c2, c3].map((c) => vget(m, c));
      for (let i = 1; i < N; i++)
        for (let j = 1; j < N; j++) {
          const s = i / N,
            t = j / N;
          const a = vec.lerp(P[0], P[1], s),
            b = vec.lerp(P[3], P[2], s);
          g[i][j] = nv(vec.lerp(a, b, t));
        }
      const U = [0, 1, 2, 3].map(uvc);
      const uvAt = (i: number, j: number) => lerp2(lerp2(U[0], U[1], i / N), lerp2(U[3], U[2], i / N), j / N);
      for (let i = 0; i < N; i++)
        for (let j = 0; j < N; j++) {
          const q = [g[i][j], g[i + 1][j], g[i + 1][j + 1], g[i][j + 1]];
          nf.push(q);
          nuv.push(hasUv ? [...uvAt(i, j), ...uvAt(i + 1, j), ...uvAt(i + 1, j + 1), ...uvAt(i, j + 1)] : []);
          q.forEach((v) => out.add(v));
        }
      return;
    }
    // another polygon: a centre point and a fan
    const c = nv(vec.mul(f.map((v) => vget(m, v)).reduce((s, p) => vec.add(s, p), [0, 0, 0] as V3), 1 / f.length));
    let cu = [0, 0];
    for (let i = 0; i < f.length; i++) cu = [cu[0] + uvc(i)[0] / f.length, cu[1] + uvc(i)[1] / f.length];
    out.add(c);
    if (n === 1) {
      for (let i = 0; i < f.length; i++) {
        const p = (i + f.length - 1) % f.length;
        const mPrev = along(f[p], f[i])[0],
          mNext = along(f[i], f[(i + 1) % f.length])[0];
        const q = [f[i], mNext, c, mPrev];
        nf.push(q);
        nuv.push(hasUv ? [...uvc(i), ...lerp2(uvc(i), uvc((i + 1) % f.length), 0.5), ...cu, ...lerp2(uvc(p), uvc(i), 0.5)] : []);
        q.forEach((v) => out.add(v));
      }
      return;
    }
    const ring: number[] = [];
    const ru: number[][] = [];
    for (let i = 0; i < f.length; i++) {
      ring.push(f[i]);
      ru.push(uvc(i));
      along(f[i], f[(i + 1) % f.length]).forEach((v, j) => {
        ring.push(v);
        ru.push(lerp2(uvc(i), uvc((i + 1) % f.length), (j + 1) / (n + 1)));
      });
    }
    for (let i = 0; i < ring.length; i++) {
      const j = (i + 1) % ring.length;
      nf.push([ring[i], ring[j], c]);
      nuv.push(hasUv ? [...ru[i], ...ru[j], ...cu] : []);
      out.add(ring[i]);
    }
  });
  m.f = nf;
  if (hasUv) m.uv = nuv;
  return out;
}

// ------------------------------------------------------------ dissolve

/**
 * Removes edges and joins the two faces on each into one polygon (faces left with a hole inside are kept as they
 * were). With `verts`, the corners left between just two edges are removed too. Returns how many edges went.
 */
export function dissolveEdges(m: MeshData, keys: Set<number>, verts = true): number {
  const ef = edgeFaces(m);
  const parent = m.f.map((_, i) => i);
  const findp = (i: number): number => (parent[i] === i ? i : (parent[i] = findp(parent[i])));
  let joined = 0;
  for (const k of keys) {
    const fs = ef.get(k);
    if (!fs || fs.length !== 2) continue;
    const a = findp(fs[0]),
      b = findp(fs[1]);
    if (a !== b) parent[a] = b;
  }
  const groups = new Map<number, number[]>();
  m.f.forEach((_, i) => {
    const r = findp(i);
    (groups.get(r) ?? groups.set(r, []).get(r)!).push(i);
  });
  const nf: number[][] = [];
  const nuv: number[][] = [];
  const touched = new Set<number>();
  for (const fs of groups.values()) {
    if (fs.length === 1) {
      nf.push(m.f[fs[0]]);
      if (m.uv) nuv.push(m.uv[fs[0]]);
      continue;
    }
    const inGroup = new Set(fs);
    // the boundary of the group: half-edges whose edge is not shared inside it
    const next = new Map<number, number>();
    const cornerUv = new Map<number, number[]>();
    let bad = false;
    for (const fi of fs) {
      const f = m.f[fi];
      for (let i = 0; i < f.length; i++) {
        const a = f[i],
          b = f[(i + 1) % f.length];
        const k = ekey(a, b);
        const inner = (ef.get(k) ?? []).filter((x) => inGroup.has(x)).length === 2;
        if (inner) {
          touched.add(a);
          touched.add(b);
          continue;
        }
        if (next.has(a)) bad = true;
        next.set(a, b);
        if (m.uv) cornerUv.set(a, [m.uv[fi][i * 2], m.uv[fi][i * 2 + 1]]);
      }
    }
    let poly: number[] = [];
    if (!bad && next.size) {
      const start = next.keys().next().value as number;
      let v = start;
      do {
        poly.push(v);
        v = next.get(v)!;
      } while (v !== undefined && v !== start && poly.length <= next.size);
      if (v !== start || poly.length !== next.size) poly = [];
    }
    if (poly.length < 3) {
      // a hole or a strange shape: left as it was
      for (const fi of fs) {
        nf.push(m.f[fi]);
        if (m.uv) nuv.push(m.uv[fi]);
      }
      continue;
    }
    joined += fs.length - 1;
    nf.push(poly);
    if (m.uv) nuv.push(poly.flatMap((v) => cornerUv.get(v) ?? [0, 0]));
  }
  m.f = nf;
  if (m.uv) m.uv = nuv;
  if (verts && touched.size) dropTwoEdgeCorners(m, touched);
  removeUnused(m);
  return joined;
}

/** Takes corners that now sit between just two edges (and two faces) out of the polygons. */
function dropTwoEdgeCorners(m: MeshData, among: Set<number>) {
  const deg = new Map<number, number>();
  for (const [a, b] of edges(m)) {
    deg.set(a, (deg.get(a) ?? 0) + 1);
    deg.set(b, (deg.get(b) ?? 0) + 1);
  }
  const faceCount = new Map<number, number>();
  for (const f of m.f) for (const v of f) faceCount.set(v, (faceCount.get(v) ?? 0) + 1);
  const drop = new Set([...among].filter((v) => deg.get(v) === 2 && (faceCount.get(v) ?? 0) === 2));
  if (!drop.size) return;
  m.f.forEach((f, fi) => {
    if (!f.some((v) => drop.has(v))) return;
    const keep = f.map((v, i) => [v, i] as const).filter(([v]) => !drop.has(v));
    if (keep.length < 3) return;
    m.f[fi] = keep.map(([v]) => v);
    if (m.uv) m.uv[fi] = keep.flatMap(([, i]) => [m.uv![fi][i * 2], m.uv![fi][i * 2 + 1]]);
  });
}

/** Dissolves the selected vertices: the faces around each join into one and the vertex goes. */
export function dissolveVerts(m: MeshData, verts: Set<number>): number {
  const keys = new Set<number>();
  for (const [a, b] of edges(m)) if (verts.has(a) || verts.has(b)) keys.add(ekey(a, b));
  const n = dissolveEdges(m, keys, false);
  // vertices left on a border are taken out of their polygon
  m.f.forEach((f, fi) => {
    if (!f.some((v) => verts.has(v))) return;
    const keep = f.map((v, i) => [v, i] as const).filter(([v]) => !verts.has(v));
    if (keep.length < 3) return;
    m.f[fi] = keep.map(([v]) => v);
    if (m.uv) m.uv[fi] = keep.flatMap(([, i]) => [m.uv![fi][i * 2], m.uv![fi][i * 2 + 1]]);
  });
  if (m.e) m.e = m.e.filter(([a, b]) => !verts.has(a) && !verts.has(b));
  removeUnused(m);
  return n;
}

/** Dissolves the edges between the selected vertices (both ends selected). */
export function dissolveSelectedEdges(m: MeshData, verts: Set<number>): number {
  const keys = new Set<number>();
  for (const [a, b] of edges(m)) if (verts.has(a) && verts.has(b)) keys.add(ekey(a, b));
  return dissolveEdges(m, keys, true);
}

/** Joins the selected faces that touch into one polygon each. */
export function dissolveFaces(m: MeshData, verts: Set<number>): number {
  const sel = new Set(facesOf(m, verts));
  const keys = new Set<number>();
  for (const [k, fs] of edgeFaces(m)) if (fs.length === 2 && sel.has(fs[0]) && sel.has(fs[1])) keys.add(k);
  return dissolveEdges(m, keys, true);
}

// ------------------------------------------------------------ bridge

/** The selected edges as chains (each in order); null when they branch. */
function chains(keys: number[]): { pts: number[]; closed: boolean }[] | null {
  const adj = new Map<number, number[]>();
  for (const k of keys) {
    const [a, b] = ekeyParts(k);
    (adj.get(a) ?? adj.set(a, []).get(a)!).push(b);
    (adj.get(b) ?? adj.set(b, []).get(b)!).push(a);
  }
  if ([...adj.values()].some((n) => n.length > 2)) return null;
  const seen = new Set<number>();
  const out: { pts: number[]; closed: boolean }[] = [];
  const walk = (s: number) => {
    const pts = [s];
    seen.add(s);
    for (;;) {
      const nx = adj.get(pts[pts.length - 1])!.find((x) => !seen.has(x));
      if (nx === undefined) break;
      seen.add(nx);
      pts.push(nx);
    }
    return pts;
  };
  // open chains from their ends first, then the loops
  for (const [v, n] of adj) if (n.length === 1 && !seen.has(v)) out.push({ pts: walk(v), closed: false });
  for (const v of adj.keys()) if (!seen.has(v)) out.push({ pts: walk(v), closed: true });
  return out;
}

/**
 * Bridges two edge loops (or two open chains) of the same length with quads. Selected faces between them are removed
 * first (so two facing caps become a tube). Returns the new faces' vertices, or a reason it could not.
 */
export function bridgeLoops(m: MeshData, verts: Set<number>): Set<number> | "count" | "loops" {
  const fsel = facesOf(m, verts);
  if (fsel.length) {
    const drop = new Set(fsel);
    m.f = m.f.filter((_, i) => !drop.has(i));
    if (m.uv) m.uv = m.uv.filter((_, i) => !drop.has(i));
  }
  const ef = edgeFaces(m);
  let keys = edges(m).filter(([a, b]) => verts.has(a) && verts.has(b)).map(([a, b]) => ekey(a, b));
  const border = keys.filter((k) => (ef.get(k)?.length ?? 0) <= 1);
  if (border.length) keys = border;
  const cs = chains(keys);
  if (!cs || cs.length !== 2) return "loops";
  let [A, B] = cs;
  if (A.closed !== B.closed) return "loops";
  if (A.pts.length !== B.pts.length) return "count";
  const n = A.pts.length;
  const P = (i: number) => vget(m, i);
  const d2 = (p: V3, q: V3) => (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 + (p[2] - q[2]) ** 2;
  // line B up with A: its direction and (for loops) where it starts
  let best = { cost: Infinity, pts: B.pts };
  for (const dir of [B.pts, B.pts.slice().reverse()]) {
    for (let off = 0; off < (A.closed ? n : 1); off++) {
      const r = A.closed ? [...dir.slice(off), ...dir.slice(0, off)] : dir;
      let c = 0;
      for (let i = 0; i < n; i++) c += d2(P(A.pts[i]), P(r[i]));
      if (c < best.cost) best = { cost: c, pts: r };
    }
  }
  B = { ...B, pts: best.pts };
  // the faces' turn: against the faces already on the loops' edges
  let flip = false;
  const faceHas = (a: number, b: number) => {
    for (const fi of ef.get(ekey(a, b)) ?? []) {
      const f = m.f[fi];
      if (!f) continue;
      const i = f.indexOf(a);
      if (i >= 0 && f[(i + 1) % f.length] === b) return 1;
      if (i >= 0 && f[(i + f.length - 1) % f.length] === b) return -1;
    }
    return 0;
  };
  for (let i = 0; i + 1 < n || (A.closed && i < n); i++) {
    const a = A.pts[i],
      b = A.pts[(i + 1) % n];
    const s = faceHas(a, b);
    if (s) {
      flip = s > 0;
      break;
    }
    const s2 = faceHas(B.pts[i], B.pts[(i + 1) % n]);
    if (s2) {
      flip = s2 < 0;
      break;
    }
  }
  const out = new Set<number>();
  const segs = A.closed ? n : n - 1;
  for (let i = 0; i < segs; i++) {
    const j = (i + 1) % n;
    let q = [A.pts[i], A.pts[j], B.pts[j], B.pts[i]];
    if (flip) q = q.reverse();
    m.f.push(q);
    m.uv?.push([0, 0, 1, 0, 1, 1, 0, 1].map((x, k) => (k % 2 === 0 ? (i + x) / segs : x)));
    q.forEach((v) => out.add(v));
  }
  const map = removeUnused(m);
  return new Set([...out].map((v) => map[v]).filter((v) => v >= 0));
}
