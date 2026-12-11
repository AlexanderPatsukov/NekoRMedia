// Changing a triangle mesh's density by local edits: edges longer than a length are split at their middle, shorter
// ones collapsed into a point, and edges flipped toward six edges a vertex. Dynamic topology (dyntopo) runs these
// under the sculpt brush; the quad remesher runs them over the whole surface (settling the points back onto the
// original after each pass), pairs the triangles into quads and subdivides once so that every face is a quad.
import * as THREE from "three";
import { MeshBVH } from "three-mesh-bvh";
import { catmullClark, triangulate, vcount, type MeshData } from "./mesh";

type Region = ((v: number) => boolean) | null;

const len = (v: number[], a: number, b: number) => Math.hypot(v[a * 3] - v[b * 3], v[a * 3 + 1] - v[b * 3 + 1], v[a * 3 + 2] - v[b * 3 + 2]);

/** The mesh as triangles (fans of its polygons), with the UVs and weights it had. */
export function toTriangles(m: MeshData): MeshData {
  if (m.f.every((f) => f.length === 3)) return m;
  const f: number[][] = [];
  const uv: number[][] | undefined = m.uv ? [] : undefined;
  m.f.forEach((p, fi) => {
    for (let k = 1; k + 1 < p.length; k++) {
      f.push([p[0], p[k], p[k + 1]]);
      if (uv) {
        const u = m.uv![fi] ?? [];
        uv.push([u[0] ?? 0, u[1] ?? 0, u[k * 2] ?? 0, u[k * 2 + 1] ?? 0, u[k * 2 + 2] ?? 0, u[k * 2 + 3] ?? 0]);
      }
    }
  });
  return { ...m, f, uv, e: undefined };
}

/** Triangles whose corners touch the region. */
function inPlay(m: MeshData, R: Region): number[] {
  const out: number[] = [];
  for (let t = 0; t < m.f.length; t++) {
    const q = m.f[t];
    if (!R || R(q[0]) || R(q[1]) || R(q[2])) out.push(t);
  }
  return out;
}

/** The edges of these triangles: [a, b, triangles…] with a < b. */
function edgeMap(m: MeshData, tris: number[]) {
  const n = vcount(m) + 1;
  const E = new Map<number, number[]>();
  for (const t of tris) {
    const q = m.f[t];
    for (let k = 0; k < 3; k++) {
      const a = Math.min(q[k], q[(k + 1) % 3]),
        b = Math.max(q[k], q[(k + 1) % 3]);
      const key = a * n + b;
      const e = E.get(key);
      if (e) e.push(t);
      else E.set(key, [a, b, t]);
    }
  }
  return E;
}

const uvAt = (m: MeshData, t: number, v: number): [number, number] => {
  const k = m.f[t].indexOf(v);
  const u = m.uv![t];
  return [u[k * 2] ?? 0, u[k * 2 + 1] ?? 0];
};

/** Splits the edges longer than `Lmax` (each triangle at most once a pass); returns how many. */
export function splitLong(m: MeshData, Lmax: number, R: Region = null): number {
  const E = edgeMap(m, inPlay(m, R));
  const list: { a: number; b: number; ts: number[]; l: number }[] = [];
  for (const e of E.values()) {
    const l = len(m.v, e[0], e[1]);
    if (l > Lmax && e.length <= 4) list.push({ a: e[0], b: e[1], ts: e.slice(2), l });
  }
  list.sort((x, y) => y.l - x.l);
  const used = new Set<number>();
  let count = 0;
  for (const { a, b, ts } of list) {
    if (ts.some((t) => used.has(t))) continue;
    const mid = vcount(m);
    m.v.push((m.v[a * 3] + m.v[b * 3]) / 2, (m.v[a * 3 + 1] + m.v[b * 3 + 1]) / 2, (m.v[a * 3 + 2] + m.v[b * 3 + 2]) / 2);
    if (m.w) for (const w of Object.values(m.w)) w.push(((w[a] ?? 0) + (w[b] ?? 0)) / 2);
    for (const t of ts) {
      const q = m.f[t];
      const i = q.indexOf(a);
      // the edge as the triangle runs it (x → y), and the corner across
      const [x, y] = q[(i + 1) % 3] === b ? [a, b] : [b, a];
      const c = q.find((z) => z !== a && z !== b)!;
      let uvA: number[] | null = null,
        uvB: number[] | null = null;
      if (m.uv) {
        const ux = uvAt(m, t, x),
          uy = uvAt(m, t, y),
          uc = uvAt(m, t, c);
        const um = [(ux[0] + uy[0]) / 2, (ux[1] + uy[1]) / 2];
        uvA = [...ux, ...um, ...uc];
        uvB = [...um, ...uy, ...uc];
      }
      m.f[t] = [x, mid, c];
      m.f.push([mid, y, c]);
      if (m.uv) (m.uv[t] = uvA!), m.uv.push(uvB!);
      used.add(t);
      used.add(m.f.length - 1);
    }
    count++;
  }
  return count;
}

/** Triangles per vertex. */
function vertTris(m: MeshData): number[][] {
  const vt: number[][] = Array.from({ length: vcount(m) }, () => []);
  m.f.forEach((q, t) => q.forEach((v) => vt[v].push(t)));
  return vt;
}

function triNormal(v: number[], a: number, b: number, c: number, out: THREE.Vector3) {
  const ax = v[b * 3] - v[a * 3],
    ay = v[b * 3 + 1] - v[a * 3 + 1],
    az = v[b * 3 + 2] - v[a * 3 + 2];
  const bx = v[c * 3] - v[a * 3],
    by = v[c * 3 + 1] - v[a * 3 + 1],
    bz = v[c * 3 + 2] - v[a * 3 + 2];
  return out.set(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx);
}

/** Vertices on an open edge (kept where they are). */
function boundary(m: MeshData): Uint8Array {
  const E = edgeMap(m, m.f.map((_, i) => i));
  const b = new Uint8Array(vcount(m));
  for (const e of E.values()) if (e.length === 3) (b[e[0]] = 1), (b[e[1]] = 1);
  return b;
}

/**
 * Collapses the edges shorter than `Lmin` into their middle, unless that would fold triangles over, make edges
 * longer than `Lmax` or pinch the surface; returns how many. The mesh is compacted after (vertex numbers change).
 */
export function collapseShort(m: MeshData, Lmin: number, Lmax: number, R: Region = null): number {
  const E = edgeMap(m, inPlay(m, R));
  const list: { a: number; b: number; l: number }[] = [];
  for (const e of E.values()) {
    if (e.length !== 4) continue;
    const l = len(m.v, e[0], e[1]);
    if (l < Lmin) list.push({ a: e[0], b: e[1], l });
  }
  if (!list.length) return 0;
  list.sort((x, y) => x.l - y.l);
  const vt = vertTris(m);
  const bnd = boundary(m);
  const dead = new Uint8Array(m.f.length);
  const gone = new Int32Array(vcount(m)).fill(-1);
  const busy = new Uint8Array(vcount(m));
  const n0 = new THREE.Vector3(),
    n1 = new THREE.Vector3();
  let count = 0;
  const live = (v: number) => vt[v].filter((t) => !dead[t]);
  for (const { a, b } of list) {
    if (busy[a] || busy[b] || gone[a] >= 0 || gone[b] >= 0 || bnd[a] || bnd[b]) continue;
    const ta = live(a),
      tb = live(b);
    const shared = ta.filter((t) => m.f[t].includes(b));
    if (shared.length !== 2) continue;
    const opp = shared.map((t) => m.f[t].find((z) => z !== a && z !== b)!);
    // the link condition: the two ends share no neighbour but the two corners across the edge
    const na = new Set<number>();
    for (const t of ta) for (const z of m.f[t]) if (z !== a) na.add(z);
    let common = 0;
    const nb = new Set<number>();
    for (const t of tb) for (const z of m.f[t]) if (z !== b) nb.add(z);
    for (const z of nb) if (na.has(z)) common++;
    if (common !== 2 || opp[0] === opp[1]) continue;
    const px = (m.v[a * 3] + m.v[b * 3]) / 2,
      py = (m.v[a * 3 + 1] + m.v[b * 3 + 1]) / 2,
      pz = (m.v[a * 3 + 2] + m.v[b * 3 + 2]) / 2;
    // the triangles that stay must not fold over or grow too long edges
    let ok = true;
    const save = [m.v[a * 3], m.v[a * 3 + 1], m.v[a * 3 + 2]];
    for (const t of [...ta, ...tb]) {
      if (shared.includes(t)) continue;
      const q = m.f[t].map((z) => (z === b ? a : z));
      triNormal(m.v, m.f[t][0], m.f[t][1], m.f[t][2], n0);
      m.v[a * 3] = px;
      m.v[a * 3 + 1] = py;
      m.v[a * 3 + 2] = pz;
      triNormal(m.v, q[0], q[1], q[2], n1);
      for (const z of q) if (z !== a && len(m.v, a, z) > Lmax) ok = false;
      m.v[a * 3] = save[0];
      m.v[a * 3 + 1] = save[1];
      m.v[a * 3 + 2] = save[2];
      if (n0.dot(n1) <= 0.2 * n0.length() * n1.length()) ok = false;
      if (!ok) break;
    }
    if (!ok) continue;
    m.v[a * 3] = px;
    m.v[a * 3 + 1] = py;
    m.v[a * 3 + 2] = pz;
    if (m.w) for (const w of Object.values(m.w)) w[a] = ((w[a] ?? 0) + (w[b] ?? 0)) / 2;
    for (const t of shared) dead[t] = 1;
    for (const t of tb) {
      if (dead[t]) continue;
      m.f[t] = m.f[t].map((z) => (z === b ? a : z));
      vt[a].push(t);
    }
    gone[b] = a;
    busy[a] = 1;
    for (const z of na) busy[z] = 1;
    for (const z of nb) busy[z] = 1;
    count++;
  }
  if (count) compact(m, dead, gone);
  return count;
}

/** Drops dead triangles and merged vertices, renumbering the rest. */
function compact(m: MeshData, dead: Uint8Array, gone: Int32Array) {
  const n = vcount(m);
  const map = new Int32Array(n).fill(-1);
  let k = 0;
  for (let i = 0; i < n; i++) if (gone[i] < 0) map[i] = k++;
  const v: number[] = new Array(k * 3);
  for (let i = 0; i < n; i++) if (map[i] >= 0) (v[map[i] * 3] = m.v[i * 3]), (v[map[i] * 3 + 1] = m.v[i * 3 + 1]), (v[map[i] * 3 + 2] = m.v[i * 3 + 2]);
  const f: number[][] = [];
  const uv: number[][] | undefined = m.uv ? [] : undefined;
  m.f.forEach((q, t) => {
    if (dead[t]) return;
    f.push(q.map((z) => map[z]));
    if (uv) uv.push(m.uv![t]);
  });
  if (m.w) for (const key of Object.keys(m.w)) m.w[key] = m.w[key].filter((_, i) => map[i] >= 0);
  m.v = v;
  m.f = f;
  if (uv) m.uv = uv;
  delete m.e;
  delete m.seam;
}

/** Flips edges where that brings the four vertices nearer six edges each (and does not fold the surface). */
export function flipEdges(m: MeshData, R: Region = null): number {
  const E = edgeMap(m, inPlay(m, R));
  const val = new Int32Array(vcount(m));
  const bnd = boundary(m);
  const all = edgeMap(m, m.f.map((_, i) => i));
  const N = vcount(m) + 1;
  const key = (p: number, q: number) => Math.min(p, q) * N + Math.max(p, q);
  for (const e of all.values()) val[e[0]]++, val[e[1]]++;
  const n0 = new THREE.Vector3(),
    n1 = new THREE.Vector3();
  const used = new Set<number>();
  let count = 0;
  for (const e of E.values()) {
    if (e.length !== 4) continue;
    const [a, b, t0, t1] = e;
    if (used.has(t0) || used.has(t1)) continue;
    const c = m.f[t0].find((z) => z !== a && z !== b)!,
      d = m.f[t1].find((z) => z !== a && z !== b)!;
    if (c === d) continue;
    const target = (v: number) => (bnd[v] ? 4 : 6);
    const dev = (x: number, y: number, z: number, w: number) => Math.abs(val[a] + x - target(a)) + Math.abs(val[b] + y - target(b)) + Math.abs(val[c] + z - target(c)) + Math.abs(val[d] + w - target(d));
    if (dev(-1, -1, 1, 1) >= dev(0, 0, 0, 0)) continue;
    // c–d must not already be an edge
    if (all.has(key(c, d))) continue;
    // the new pair keeps the orientation: t0 runs a→b, so the flipped triangles are (c, a, d) and (d, b, c)
    const q0 = m.f[t0];
    const i = q0.indexOf(a);
    const [x, y] = q0[(i + 1) % 3] === b ? [a, b] : [b, a];
    triNormal(m.v, ...(q0 as [number, number, number]), n0);
    const A = [c, x, d],
      B = [d, y, c];
    triNormal(m.v, A[0], A[1], A[2], n1);
    if (n1.dot(n0) <= 0.5 * n0.length() * n1.length()) continue;
    triNormal(m.v, B[0], B[1], B[2], n1);
    if (n1.dot(n0) <= 0.5 * n0.length() * n1.length()) continue;
    if (m.uv) {
      const u0 = (v: number) => uvAt(m, t0, v),
        u1 = (v: number) => uvAt(m, t1, v);
      const ua = [...u0(c), ...u0(x), ...u1(d)],
        ub = [...u1(d), ...u0(y), ...u0(c)];
      m.uv[t0] = ua;
      m.uv[t1] = ub;
    }
    m.f[t0] = A;
    m.f[t1] = B;
    val[a]--, val[b]--, val[c]++, val[d]++;
    all.delete(key(a, b));
    all.set(key(c, d), [Math.min(c, d), Math.max(c, d), t0, t1]);
    used.add(t0);
    used.add(t1);
    count++;
  }
  return count;
}

/** The area of the surface. */
export function surfaceArea(m: MeshData): number {
  const n = new THREE.Vector3();
  let A = 0;
  for (const f of m.f) for (let k = 1; k + 1 < f.length; k++) A += triNormal(m.v, f[0], f[k], f[k + 1], n).length() / 2;
  return A;
}

function bvhOf(m: MeshData) {
  const tr = triangulate(m, 0);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(tr.pos, 3));
  return { geo, bvh: new MeshBVH(geo) };
}

/** Moves each free vertex toward its neighbours' middle, then back onto the surface `bvh` describes. */
function relax(m: MeshData, bvh: MeshBVH, steps: number) {
  const bnd = boundary(m);
  const nb: number[][] = Array.from({ length: vcount(m) }, () => []);
  for (const e of edgeMap(m, m.f.map((_, i) => i)).values()) nb[e[0]].push(e[1]), nb[e[1]].push(e[0]);
  const p = new THREE.Vector3();
  const hit = { point: new THREE.Vector3(), distance: 0, faceIndex: 0 };
  for (let s = 0; s < steps; s++) {
    const v = m.v.slice();
    for (let i = 0; i < nb.length; i++) {
      if (bnd[i] || !nb[i].length) continue;
      let x = 0,
        y = 0,
        z = 0;
      for (const j of nb[i]) (x += m.v[j * 3]), (y += m.v[j * 3 + 1]), (z += m.v[j * 3 + 2]);
      const k = nb[i].length;
      p.set(m.v[i * 3] * 0.5 + (x / k) * 0.5, m.v[i * 3 + 1] * 0.5 + (y / k) * 0.5, m.v[i * 3 + 2] * 0.5 + (z / k) * 0.5);
      if (bvh.closestPointToPoint(p, hit)) p.copy(hit.point);
      v[i * 3] = p.x;
      v[i * 3 + 1] = p.y;
      v[i * 3 + 2] = p.z;
    }
    m.v = v;
  }
}

/**
 * Remeshes a surface into even triangles of edge `L` (isotropic remeshing: split, collapse, flip, relax onto the
 * original). The UVs are dropped; weights are carried.
 */
export function isoRemesh(src: MeshData, L: number, iters = 6): MeshData {
  const m = toTriangles({ ...src, v: src.v.slice(), f: src.f.map((f) => f.slice()), w: src.w ? Object.fromEntries(Object.entries(src.w).map(([k, w]) => [k, w.slice()])) : undefined, uv: undefined, sk: undefined, seam: undefined, e: undefined });
  const { geo, bvh } = bvhOf(src);
  try {
    // dense meshes first come down toward the length (and very coarse ones up) before the even passes
    for (let i = 0; i < 12 && splitLong(m, L * 1.33); i++);
    for (let i = 0; i < iters; i++) {
      splitLong(m, L * 1.33);
      collapseShort(m, L * 0.8, L * 1.33);
      flipEdges(m);
      relax(m, bvh, 2);
    }
    for (let i = 0; i < 8 && collapseShort(m, L * 0.8, L * 1.33); i++);
    relax(m, bvh, 2);
    // the relaxing can stretch a few edges past the length again
    for (let i = 0; i < 3 && splitLong(m, L * 1.33); i++);
  } finally {
    geo.dispose();
  }
  return m;
}

/** How square the quad a–b–c–d is: the largest corner's distance from a right angle (radians), and its fold. */
function quadBadness(v: number[], q: number[]): number {
  const P = q.map((i) => new THREE.Vector3(v[i * 3], v[i * 3 + 1], v[i * 3 + 2]));
  let worst = 0;
  for (let k = 0; k < 4; k++) {
    const a = P[(k + 3) % 4].clone().sub(P[k]),
      b = P[(k + 1) % 4].clone().sub(P[k]);
    worst = Math.max(worst, Math.abs(a.angleTo(b) - Math.PI / 2));
  }
  const n0 = new THREE.Vector3(),
    n1 = new THREE.Vector3();
  triNormal(v, q[0], q[1], q[2], n0);
  triNormal(v, q[0], q[2], q[3], n1);
  return worst + (1 - n0.normalize().dot(n1.normalize())) * 2;
}

/** Joins pairs of triangles into quads, squarest first (a triangle stays when no partner makes a fair quad). */
export function trisToQuads(m: MeshData, maxBad = 0.9): MeshData {
  const E = edgeMap(m, m.f.map((_, i) => i));
  const cands: { t0: number; t1: number; q: number[]; bad: number }[] = [];
  for (const e of E.values()) {
    if (e.length !== 4) continue;
    const [a, b, t0, t1] = e;
    const q0 = m.f[t0];
    const i = q0.indexOf(a);
    const [x, y] = q0[(i + 1) % 3] === b ? [a, b] : [b, a];
    const c = q0.find((z) => z !== a && z !== b)!;
    const d = m.f[t1].find((z) => z !== a && z !== b)!;
    // t0 = x, y, c; the quad runs x, d, y, c
    const q = [x, d, y, c];
    const bad = quadBadness(m.v, q);
    if (bad < maxBad) cands.push({ t0, t1, q, bad });
  }
  cands.sort((p, q) => p.bad - q.bad);
  const used = new Uint8Array(m.f.length);
  const f: number[][] = [];
  for (const c of cands) {
    if (used[c.t0] || used[c.t1]) continue;
    used[c.t0] = used[c.t1] = 1;
    f.push(c.q);
  }
  m.f.forEach((q, t) => !used[t] && f.push(q.slice()));
  return { ...m, f, uv: undefined };
}

/**
 * Quad remesh: about `faces` quads over the surface, every face a quad (even triangles, paired, then subdivided once
 * and settled back onto the original).
 */
export function quadRemesh(src: MeshData, faces: number, relaxSteps = 2): MeshData {
  if (!src.f.length) return src;
  const A = surfaceArea(src);
  const L = Math.sqrt((4.62 * A) / Math.max(8, faces));
  const quads = trisToQuads(isoRemesh(src, L));
  let out = catmullClark(quads);
  const { geo, bvh } = bvhOf(src);
  try {
    // the subdivision rounds the shape off: back onto the original surface, then a little evening
    const p = new THREE.Vector3();
    const hit = { point: new THREE.Vector3(), distance: 0, faceIndex: 0 };
    for (let i = 0; i < vcount(out); i++) {
      p.fromArray(out.v, i * 3);
      if (bvh.closestPointToPoint(p, hit)) out.v.splice(i * 3, 3, hit.point.x, hit.point.y, hit.point.z);
    }
    relax(out, bvh, relaxSteps);
  } finally {
    geo.dispose();
  }
  out = { ...out, uv: undefined };
  return out;
}

// ------------------------------------------------------------ dynamic topology

/**
 * Dyntopo under a brush: around `c` (radius `r`, object space) edges longer than `detail` are split and those
 * shorter than 0.4 of it collapsed. The mesh must be triangles. Returns whether anything changed.
 */
export function dyntopo(m: MeshData, c: THREE.Vector3, r: number, detail: number): boolean {
  const r2 = r * r;
  const R = (v: number) => {
    const dx = m.v[v * 3] - c.x,
      dy = m.v[v * 3 + 1] - c.y,
      dz = m.v[v * 3 + 2] - c.z;
    return dx * dx + dy * dy + dz * dz < r2;
  };
  let any = false;
  for (let i = 0; i < 3; i++) {
    const s = splitLong(m, detail, R);
    const k = collapseShort(m, detail * 0.4, detail, R);
    if (!s && !k) break;
    any = true;
  }
  return any;
}
