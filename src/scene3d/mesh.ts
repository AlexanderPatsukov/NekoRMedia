// Editable polygon meshes for the 3D tab: primitives, the operations of edit mode (extrude, inset, loop cut, merge,
// fill, delete…), Catmull–Clark subdivision and the conversion to triangles for drawing. Plain data and plain
// functions (no three.js scene objects), so they can be saved, undone and tested.
//
// A mesh is a list of vertex positions and a list of polygons (vertex indices, counter-clockwise seen from outside).
// `uv`, when present, holds each polygon's corner coordinates ([u, v] per corner, same order as the polygon).
// `e` holds loose edges (edges that belong to no polygon, made by extruding a single vertex).

export interface MeshData {
  v: number[];
  f: number[][];
  uv?: number[][];
  e?: [number, number][];
  /** bone weights: one value per vertex for each bone (by bone id) */
  w?: Record<string, number[]>;
  /** UV seams: edges where the unwrap cuts the surface open */
  seam?: [number, number][];
  /** shape keys: each key's offset from this shape, three numbers per vertex (by key id; see shapes.ts) */
  sk?: Record<string, number[]>;
  /** foam on the breaking crests (the ocean modifier), 0…1 per vertex: the surface turns white there */
  foam?: number[];
}

/** Vertex groups live beside the bone weights in `w` under this prefix (so every mesh operation carries them). */
export const VG = "vg:";
export const groupKeys = (m: MeshData | undefined): string[] => Object.keys(m?.w ?? {}).filter((k) => k.startsWith(VG));

/** While a shape key is edited, the basis shape waits under this name in `sk`. */
export const SK_BASIS = "__basis";

/** Gives vertices added since the shape keys were made their place: no offset (the waiting basis takes their position). */
export function fitShapes(m: MeshData) {
  if (!m.sk) return;
  const n = m.v.length;
  for (const [k, a] of Object.entries(m.sk)) {
    if (a.length > n) a.length = n;
    for (let i = a.length; i < n; i++) a.push(k === SK_BASIS ? m.v[i] : 0);
  }
}

export type V3 = [number, number, number];

// ------------------------------------------------------------ small vector helpers

export const vget = (m: MeshData, i: number): V3 => [m.v[i * 3], m.v[i * 3 + 1], m.v[i * 3 + 2]];
export function vset(m: MeshData, i: number, p: V3) {
  m.v[i * 3] = p[0];
  m.v[i * 3 + 1] = p[1];
  m.v[i * 3 + 2] = p[2];
}
export const vcount = (m: MeshData) => m.v.length / 3;
const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const mul = (a: V3, s: number): V3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a: V3) => Math.hypot(a[0], a[1], a[2]);
const norm = (a: V3): V3 => {
  const l = len(a);
  return l > 1e-12 ? mul(a, 1 / l) : [0, 0, 0];
};
const lerp = (a: V3, b: V3, t: number): V3 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

/** The polygon's normal, not normalised (its length is twice the area: Newell's method). */
export function faceNormalRaw(m: MeshData, f: number[]): V3 {
  let x = 0,
    y = 0,
    z = 0;
  for (let i = 0; i < f.length; i++) {
    const a = f[i] * 3,
      b = f[(i + 1) % f.length] * 3;
    const v = m.v;
    x += (v[a + 1] - v[b + 1]) * (v[a + 2] + v[b + 2]);
    y += (v[a + 2] - v[b + 2]) * (v[a] + v[b]);
    z += (v[a] - v[b]) * (v[a + 1] + v[b + 1]);
  }
  return [x, y, z];
}
export const faceNormal = (m: MeshData, f: number[]) => norm(faceNormalRaw(m, f));
export function faceCenter(m: MeshData, f: number[]): V3 {
  let c: V3 = [0, 0, 0];
  for (const i of f) c = add(c, vget(m, i));
  return mul(c, 1 / f.length);
}

export const clone = (m: MeshData): MeshData => ({
  v: m.v.slice(),
  f: m.f.map((f) => f.slice()),
  uv: m.uv?.map((u) => u.slice()),
  e: m.e?.map((e) => [e[0], e[1]] as [number, number]),
  ...(m.w ? { w: Object.fromEntries(Object.entries(m.w).map(([k, a]) => [k, a.slice()])) } : {}),
  ...(m.seam ? { seam: m.seam.map((e) => [e[0], e[1]] as [number, number]) } : {}),
  ...(m.sk ? { sk: Object.fromEntries(Object.entries(m.sk).map(([k, a]) => [k, a.slice()])) } : {}),
});

/** An undirected edge's key. */
export const ekey = (a: number, b: number) => (a < b ? a * 0x200000 + b : b * 0x200000 + a);
export const ekeyParts = (k: number): [number, number] => [Math.floor(k / 0x200000), k % 0x200000];

/** Every edge once: polygon edges first (in polygon order), then loose ones. */
export function edges(m: MeshData): [number, number][] {
  const seen = new Set<number>();
  const out: [number, number][] = [];
  for (const f of m.f)
    for (let i = 0; i < f.length; i++) {
      const a = f[i],
        b = f[(i + 1) % f.length];
      const k = ekey(a, b);
      if (!seen.has(k)) {
        seen.add(k);
        out.push([a, b]);
      }
    }
  for (const [a, b] of m.e ?? []) {
    const k = ekey(a, b);
    if (!seen.has(k)) {
      seen.add(k);
      out.push([a, b]);
    }
  }
  return out;
}

/** Which polygons use each edge. */
export function edgeFaces(m: MeshData): Map<number, number[]> {
  const map = new Map<number, number[]>();
  m.f.forEach((f, fi) => {
    for (let i = 0; i < f.length; i++) {
      const k = ekey(f[i], f[(i + 1) % f.length]);
      const l = map.get(k);
      if (l) l.push(fi);
      else map.set(k, [fi]);
    }
  });
  return map;
}

/** Which polygons use each vertex. */
export function vertFaces(m: MeshData): number[][] {
  const out: number[][] = Array.from({ length: vcount(m) }, () => []);
  m.f.forEach((f, fi) => {
    for (const v of f) out[v].push(fi);
  });
  return out;
}

// ------------------------------------------------------------ primitives

/** Reverses the polygon (and its corner coordinates) when it faces away from `out`. */
function orient(m: MeshData, fi: number, out: V3) {
  if (dot(faceNormalRaw(m, m.f[fi]), out) < 0) {
    m.f[fi].reverse();
    if (m.uv) {
      const u = m.uv[fi];
      const pairs: number[][] = [];
      for (let i = 0; i < u.length; i += 2) pairs.push([u[i], u[i + 1]]);
      m.uv[fi] = pairs.reverse().flat();
    }
  }
}

export function cube(s = 1): MeshData {
  const v: number[] = [];
  for (let i = 0; i < 8; i++) v.push(i & 1 ? s : -s, i & 2 ? s : -s, i & 4 ? s : -s);
  const f = [
    [0, 2, 6, 4], // -X
    [1, 5, 7, 3], // +X
    [0, 4, 5, 1], // -Y
    [2, 3, 7, 6], // +Y
    [0, 1, 3, 2], // -Z
    [4, 6, 7, 5], // +Z
  ];
  const m: MeshData = { v, f, uv: f.map(() => [0, 0, 1, 0, 1, 1, 0, 1]) };
  m.f.forEach((p, i) => orient(m, i, faceCenter(m, p)));
  return m;
}

/** A flat grid on the ground (XZ), facing up. */
export function grid(size = 2, nx = 1, nz = 1): MeshData {
  const v: number[] = [];
  for (let j = 0; j <= nz; j++) for (let i = 0; i <= nx; i++) v.push((i / nx - 0.5) * size, 0, (j / nz - 0.5) * size);
  const f: number[][] = [];
  const uv: number[][] = [];
  const at = (i: number, j: number) => j * (nx + 1) + i;
  for (let j = 0; j < nz; j++)
    for (let i = 0; i < nx; i++) {
      // counter-clockwise seen from above (+Y)
      f.push([at(i, j), at(i, j + 1), at(i + 1, j + 1), at(i + 1, j)]);
      uv.push([i / nx, 1 - j / nz, i / nx, 1 - (j + 1) / nz, (i + 1) / nx, 1 - (j + 1) / nz, (i + 1) / nx, 1 - j / nz]);
    }
  const m = { v, f, uv };
  m.f.forEach((_, i) => orient(m, i, [0, 1, 0]));
  return m;
}

export const plane = (size = 2) => grid(size, 1, 1);

export function uvSphere(r = 1, seg = 32, rings = 16): MeshData {
  const v: number[] = [0, r, 0];
  for (let j = 1; j < rings; j++) {
    const th = (j / rings) * Math.PI;
    for (let i = 0; i < seg; i++) {
      const ph = (i / seg) * Math.PI * 2;
      v.push(r * Math.sin(th) * Math.cos(ph), r * Math.cos(th), -r * Math.sin(th) * Math.sin(ph));
    }
  }
  v.push(0, -r, 0);
  const bottom = v.length / 3 - 1;
  const at = (j: number, i: number) => 1 + (j - 1) * seg + (i % seg);
  const f: number[][] = [];
  const uv: number[][] = [];
  for (let i = 0; i < seg; i++) {
    f.push([0, at(1, i), at(1, i + 1)]);
    uv.push([(i + 0.5) / seg, 1, i / seg, 1 - 1 / rings, (i + 1) / seg, 1 - 1 / rings]);
  }
  for (let j = 1; j < rings - 1; j++)
    for (let i = 0; i < seg; i++) {
      f.push([at(j, i), at(j + 1, i), at(j + 1, i + 1), at(j, i + 1)]);
      const u0 = i / seg,
        u1 = (i + 1) / seg,
        v0 = 1 - j / rings,
        v1 = 1 - (j + 1) / rings;
      uv.push([u0, v0, u0, v1, u1, v1, u1, v0]);
    }
  for (let i = 0; i < seg; i++) {
    f.push([at(rings - 1, i), bottom, at(rings - 1, i + 1)]);
    uv.push([i / seg, 1 / rings, (i + 0.5) / seg, 0, (i + 1) / seg, 1 / rings]);
  }
  const m = { v, f, uv };
  m.f.forEach((p, i) => orient(m, i, faceCenter(m, p)));
  return m;
}

export function icoSphere(r = 1, subdiv = 2): MeshData {
  const t = (1 + Math.sqrt(5)) / 2;
  let pts: V3[] = [
    [-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0],
    [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t],
    [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1],
  ].map((p) => norm(p as V3));
  let tris = [
    [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11], [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9], [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
  ];
  for (let s = 0; s < subdiv; s++) {
    const mid = new Map<number, number>();
    const m = (a: number, b: number) => {
      const k = ekey(a, b);
      let i = mid.get(k);
      if (i === undefined) {
        i = pts.length;
        pts.push(norm(lerp(pts[a], pts[b], 0.5)));
        mid.set(k, i);
      }
      return i;
    };
    const nt: number[][] = [];
    for (const [a, b, c] of tris) {
      const ab = m(a, b),
        bc = m(b, c),
        ca = m(c, a);
      nt.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]);
    }
    tris = nt;
  }
  pts = pts.map((p) => mul(p, r));
  const mesh: MeshData = { v: pts.flat(), f: tris };
  mesh.uv = mesh.f.map((f) =>
    f.flatMap((i) => {
      const p = norm(vget(mesh, i));
      return [0.5 + Math.atan2(-p[2], p[0]) / (2 * Math.PI), 0.5 + Math.asin(p[1]) / Math.PI];
    }),
  );
  mesh.f.forEach((p, i) => orient(mesh, i, faceCenter(mesh, p)));
  return mesh;
}

/** A cylinder (or a cone when `top` is 0) standing on the origin's height centre. */
export function cylinder(r = 1, h = 2, seg = 32, top = r): MeshData {
  const v: number[] = [];
  for (let i = 0; i < seg; i++) {
    const a = (i / seg) * Math.PI * 2;
    v.push(r * Math.cos(a), -h / 2, -r * Math.sin(a));
  }
  const cone = top <= 0;
  if (cone) v.push(0, h / 2, 0);
  else
    for (let i = 0; i < seg; i++) {
      const a = (i / seg) * Math.PI * 2;
      v.push(top * Math.cos(a), h / 2, -top * Math.sin(a));
    }
  const f: number[][] = [];
  const uv: number[][] = [];
  for (let i = 0; i < seg; i++) {
    const j = (i + 1) % seg;
    const u0 = i / seg,
      u1 = (i + 1) / seg;
    if (cone) {
      f.push([i, j, seg]);
      uv.push([u0, 0, u1, 0, (u0 + u1) / 2, 1]);
    } else {
      f.push([i, j, seg + j, seg + i]);
      uv.push([u0, 0, u1, 0, u1, 1, u0, 1]);
    }
  }
  const cap = (base: number, y: number) => {
    const ring = Array.from({ length: seg }, (_, i) => base + i);
    f.push(ring);
    uv.push(ring.flatMap((_, i) => [0.5 + 0.5 * Math.cos((i / seg) * Math.PI * 2), 0.5 + 0.5 * Math.sin((i / seg) * Math.PI * 2)]));
    return y;
  };
  cap(0, -h / 2);
  if (!cone) cap(seg, h / 2);
  const m = { v, f, uv };
  const n = m.f.length;
  m.f.forEach((p, i) => {
    const c = faceCenter(m, p);
    // caps face straight down / up; the sides face away from the axis
    const out: V3 = i >= n - (cone ? 1 : 2) ? [0, c[1], 0] : [c[0], 0, c[2]];
    orient(m, i, out);
  });
  return m;
}

export const cone = (r = 1, h = 2, seg = 32) => cylinder(r, h, seg, 0);

export function torus(R = 1, r = 0.25, seg = 48, sides = 12): MeshData {
  const v: number[] = [];
  for (let i = 0; i < seg; i++) {
    const a = (i / seg) * Math.PI * 2;
    for (let j = 0; j < sides; j++) {
      const b = (j / sides) * Math.PI * 2;
      const d = R + r * Math.cos(b);
      v.push(d * Math.cos(a), r * Math.sin(b), -d * Math.sin(a));
    }
  }
  const at = (i: number, j: number) => (i % seg) * sides + (j % sides);
  const f: number[][] = [];
  const uv: number[][] = [];
  for (let i = 0; i < seg; i++)
    for (let j = 0; j < sides; j++) {
      f.push([at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1)]);
      uv.push([i / seg, j / sides, (i + 1) / seg, j / sides, (i + 1) / seg, (j + 1) / sides, i / seg, (j + 1) / sides]);
    }
  const m = { v, f, uv };
  m.f.forEach((p, i) => {
    const c = faceCenter(m, p);
    const a = Math.atan2(-c[2], c[0]);
    const ring: V3 = [R * Math.cos(a), 0, -R * Math.sin(a)];
    orient(m, i, sub(c, ring));
  });
  return m;
}

// ------------------------------------------------------------ triangles for drawing

export interface Tris {
  pos: Float32Array;
  nrm: Float32Array;
  uv: Float32Array;
  /** the polygon each triangle came from */
  face: Int32Array;
}

/**
 * Fan-triangulates the polygons. `smooth` is the auto-smooth angle in degrees: 0 gives flat shading, 180 smooths
 * everything, values between keep edges sharper than the angle sharp.
 */
export function triangulate(m: MeshData, smooth: number): Tris {
  let nt = 0;
  for (const f of m.f) nt += Math.max(0, f.length - 2);
  const pos = new Float32Array(nt * 9),
    nrm = new Float32Array(nt * 9),
    uv = new Float32Array(nt * 6),
    face = new Int32Array(nt);
  const fn = m.f.map((f) => faceNormalRaw(m, f));
  const fu = fn.map(norm);
  const vf = smooth > 0 ? vertFaces(m) : null;
  const cosLim = Math.cos((Math.min(180, smooth) * Math.PI) / 180) - 1e-6;
  const cornerN = (fi: number, v: number): V3 => {
    if (!vf) return fu[fi];
    let s: V3 = [0, 0, 0];
    for (const g of vf[v]) if (smooth >= 180 || dot(fu[fi], fu[g]) >= cosLim) s = add(s, fn[g]);
    return norm(s);
  };
  let t = 0;
  m.f.forEach((f, fi) => {
    const u = m.uv?.[fi];
    for (let k = 1; k + 1 < f.length; k++) {
      const c = [0, k, k + 1];
      for (let q = 0; q < 3; q++) {
        const vi = f[c[q]];
        const n = cornerN(fi, vi);
        pos.set([m.v[vi * 3], m.v[vi * 3 + 1], m.v[vi * 3 + 2]], t * 9 + q * 3);
        nrm.set(n, t * 9 + q * 3);
        if (u) uv.set([u[c[q] * 2], u[c[q] * 2 + 1]], t * 6 + q * 2);
      }
      face[t++] = fi;
    }
  });
  return { pos, nrm, uv, face };
}

// ------------------------------------------------------------ cleanup

/** Drops vertices no polygon or loose edge uses (only those in `among` when given) and renumbers. */
export function removeUnused(m: MeshData, among?: Set<number>): number[] {
  // vertices added since the weights and shape keys were set get theirs before the renumbering
  fitWeights(m);
  fitShapes(m);
  const n = vcount(m);
  const used = new Uint8Array(n);
  for (const f of m.f) for (const v of f) used[v] = 1;
  for (const [a, b] of m.e ?? []) used[a] = used[b] = 1;
  const map = new Array<number>(n);
  const v: number[] = [];
  let k = 0;
  for (let i = 0; i < n; i++) {
    if (!used[i] && (!among || among.has(i))) {
      map[i] = -1;
      continue;
    }
    map[i] = k++;
    v.push(m.v[i * 3], m.v[i * 3 + 1], m.v[i * 3 + 2]);
  }
  m.v = v;
  m.f = m.f.map((f) => f.map((i) => map[i]));
  if (m.e) m.e = m.e.map(([a, b]) => [map[a], map[b]] as [number, number]);
  remapVertexData(m, map, k);
  return map;
}

/** Carries the per-vertex data (bone weights, seams) through a renumbering (`map[old]` = new index or -1). */
export function remapVertexData(m: MeshData, map: number[], n: number) {
  if (m.w)
    for (const k of Object.keys(m.w)) {
      const a = m.w[k],
        out = new Array<number>(n).fill(0);
      for (let i = 0; i < map.length; i++) if (map[i] >= 0 && i < a.length) out[map[i]] = Math.max(out[map[i]], a[i]);
      m.w[k] = out;
    }
  if (m.sk)
    for (const k of Object.keys(m.sk)) {
      const a = m.sk[k],
        out = new Array<number>(n * 3).fill(0);
      for (let i = 0; i < map.length; i++) if (map[i] >= 0 && i * 3 + 2 < a.length) for (let c = 0; c < 3; c++) out[map[i] * 3 + c] = a[i * 3 + c];
      m.sk[k] = out;
    }
  if (m.seam) {
    const seen = new Set<number>();
    m.seam = m.seam.flatMap(([a, b]) => {
      const x = map[a],
        y = map[b];
      if (x === undefined || y === undefined || x < 0 || y < 0 || x === y || seen.has(ekey(x, y))) return [];
      seen.add(ekey(x, y));
      return [[x, y] as [number, number]];
    });
  }
}

/**
 * Gives vertices added since the weights were painted (by an extrusion, a loop cut…) the weights of the nearest
 * older vertex, so new geometry bends with the bones around it.
 */
export function fitWeights(m: MeshData) {
  if (!m.w) return;
  const n = vcount(m);
  for (const k of Object.keys(m.w)) {
    const a = m.w[k];
    if (a.length > n) a.length = n;
  }
  const old = Math.min(...Object.values(m.w).map((a) => a.length));
  if (old >= n || old === 0) {
    if (old === 0) for (const k of Object.keys(m.w)) m.w[k] = new Array(n).fill(0);
    return;
  }
  for (let i = old; i < n; i++) {
    let best = 0,
      bd = Infinity;
    for (let j = 0; j < old; j++) {
      const d = (m.v[i * 3] - m.v[j * 3]) ** 2 + (m.v[i * 3 + 1] - m.v[j * 3 + 1]) ** 2 + (m.v[i * 3 + 2] - m.v[j * 3 + 2]) ** 2;
      if (d < bd) (bd = d), (best = j);
    }
    for (const k of Object.keys(m.w)) m.w[k][i] = m.w[k][best] ?? 0;
  }
}

/** Removes repeated corners (after a merge) and polygons left with fewer than three. */
function cleanFaces(m: MeshData) {
  const f: number[][] = [];
  const uv: number[][] = [];
  m.f.forEach((p, fi) => {
    const keep: number[] = [];
    const ku: number[] = [];
    for (let i = 0; i < p.length; i++) {
      if (p[i] === p[(i + 1) % p.length]) continue;
      keep.push(p[i]);
      if (m.uv) ku.push(m.uv[fi][i * 2], m.uv[fi][i * 2 + 1]);
    }
    if (keep.length >= 3 && new Set(keep).size === keep.length) {
      f.push(keep);
      uv.push(ku);
    }
  });
  m.f = f;
  if (m.uv) m.uv = uv;
  if (m.e) {
    const faceEdges = new Set(edges({ v: m.v, f: m.f }).map(([a, b]) => ekey(a, b)));
    const seen = new Set<number>();
    m.e = m.e.filter(([a, b]) => {
      const k = ekey(a, b);
      if (a === b || faceEdges.has(k) || seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }
}

/** Joins vertices closer than `dist`; returns how many were removed. */
export function mergeByDistance(m: MeshData, dist = 1e-4, only?: Set<number>): number {
  const n = vcount(m);
  const cell = Math.max(dist, 1e-9);
  const grid = new Map<string, number[]>();
  const map = Array.from({ length: n }, (_, i) => i);
  for (let i = 0; i < n; i++) {
    if (only && !only.has(i)) continue;
    const p = vget(m, i);
    const c = p.map((x) => Math.floor(x / cell));
    let hit = -1;
    for (let dx = -1; dx <= 1 && hit < 0; dx++)
      for (let dy = -1; dy <= 1 && hit < 0; dy++)
        for (let dz = -1; dz <= 1 && hit < 0; dz++)
          for (const j of grid.get(`${c[0] + dx},${c[1] + dy},${c[2] + dz}`) ?? [])
            if (len(sub(vget(m, j), p)) <= dist) {
              hit = j;
              break;
            }
    if (hit >= 0) map[i] = hit;
    else {
      const k = c.join(",");
      const l = grid.get(k);
      if (l) l.push(i);
      else grid.set(k, [i]);
    }
  }
  const removed = map.filter((t, i) => t !== i).length;
  if (!removed) return 0;
  m.f = m.f.map((f) => f.map((i) => map[i]));
  if (m.e) m.e = m.e.map(([a, b]) => [map[a], map[b]] as [number, number]);
  cleanFaces(m);
  removeUnused(m);
  return removed;
}

// ------------------------------------------------------------ edit operations
// Selections are sets of vertex indices; face operations take polygon indices.

/** Polygons whose corners are all selected. */
export const facesOf = (m: MeshData, verts: Set<number>) => m.f.flatMap((f, i) => (f.every((v) => verts.has(v)) ? [i] : []));

/** Deletes polygons (and the vertices only they used when `verts` is true). */
export function deleteFaces(m: MeshData, faces: Set<number>, verts = true) {
  const used = new Set<number>();
  faces.forEach((fi) => m.f[fi].forEach((v) => used.add(v)));
  const keep = m.f.map((_, i) => !faces.has(i));
  m.f = m.f.filter((_, i) => keep[i]);
  if (m.uv) m.uv = m.uv.filter((_, i) => keep[i]);
  if (verts) removeUnused(m, used);
}

/** Deletes vertices with every polygon and edge that uses them. */
export function deleteVerts(m: MeshData, verts: Set<number>) {
  deleteFaces(m, new Set(m.f.flatMap((f, i) => (f.some((v) => verts.has(v)) ? [i] : []))), false);
  if (m.e) m.e = m.e.filter(([a, b]) => !verts.has(a) && !verts.has(b));
  const map = removeUnused(m, verts);
  // selected vertices no longer used are gone; a selected one still used elsewhere cannot be (it was removed with its faces)
  void map;
}

/** Deletes the edges between selected vertices (with their polygons), keeping the vertices other polygons use. */
export function deleteEdges(m: MeshData, verts: Set<number>) {
  const ef = edgeFaces(m);
  const faces = new Set<number>();
  for (const [k, fs] of ef) {
    const [a, b] = ekeyParts(k);
    if (verts.has(a) && verts.has(b)) fs.forEach((f) => faces.add(f));
  }
  if (m.e) m.e = m.e.filter(([a, b]) => !(verts.has(a) && verts.has(b)));
  deleteFaces(m, faces, false);
  removeUnused(m, verts);
}

/**
 * Extrudes a region of polygons: the region is lifted on new vertices and walls join it to the rest. Returns the
 * new vertices (the region's corners now), so the caller can move them.
 */
export function extrudeFaces(m: MeshData, faces: Set<number>): Set<number> {
  const region = [...faces];
  const verts = new Set<number>();
  region.forEach((fi) => m.f[fi].forEach((v) => verts.add(v)));
  // an edge used once inside the region is on its border: it gets a wall
  const count = new Map<number, number>();
  for (const fi of region) {
    const f = m.f[fi];
    for (let i = 0; i < f.length; i++) {
      const k = ekey(f[i], f[(i + 1) % f.length]);
      count.set(k, (count.get(k) ?? 0) + 1);
    }
  }
  const dup = new Map<number, number>();
  for (const v of verts) {
    dup.set(v, vcount(m));
    m.v.push(...vget(m, v));
  }
  const walls: number[][] = [];
  for (const fi of region) {
    const f = m.f[fi];
    for (let i = 0; i < f.length; i++) {
      const a = f[i],
        b = f[(i + 1) % f.length];
      if (count.get(ekey(a, b)) === 1) walls.push([a, b, dup.get(b)!, dup.get(a)!]);
    }
    m.f[fi] = f.map((v) => dup.get(v)!);
  }
  for (const w of walls) {
    m.f.push(w);
    m.uv?.push([0, 0, 1, 0, 1, 1, 0, 1]);
  }
  // the region's inner vertices are not used by anything now
  const map = removeUnused(m, verts);
  return new Set([...dup.values()].map((v) => map[v]));
}

/** Extrudes edges (no polygons selected): each selected edge gets a new quad; lone vertices get a loose edge. */
export function extrudeEdges(m: MeshData, verts: Set<number>): Set<number> {
  const es = edges(m).filter(([a, b]) => verts.has(a) && verts.has(b));
  const dup = new Map<number, number>();
  const d = (v: number) => {
    let n = dup.get(v);
    if (n === undefined) {
      n = vcount(m);
      m.v.push(...vget(m, v));
      dup.set(v, n);
    }
    return n;
  };
  const ef = edgeFaces(m);
  const inEdge = new Set<number>();
  for (const [a, b] of es) {
    inEdge.add(a);
    inEdge.add(b);
    // the new wall continues the polygon that had this edge, so its winding matches
    const owner = ef.get(ekey(a, b))?.[0];
    let x = a,
      y = b;
    if (owner !== undefined) {
      const f = m.f[owner];
      const i = f.indexOf(a);
      if (f[(i + 1) % f.length] === b) [x, y] = [b, a];
    }
    m.f.push([x, y, d(y), d(x)]);
    m.uv?.push([0, 0, 1, 0, 1, 1, 0, 1]);
  }
  for (const v of verts)
    if (!inEdge.has(v)) {
      (m.e ??= []).push([v, d(v)]);
    }
  if (m.e) cleanFaces(m);
  return new Set(dup.values());
}

/** Insets each polygon: a smaller copy inside it joined by a ring of quads. `t` is the fraction towards the centre. */
export function insetFaces(m: MeshData, faces: Set<number>, t = 0.25): Set<number> {
  const out = new Set<number>();
  for (const fi of faces) {
    const f = m.f[fi];
    const c = faceCenter(m, f);
    const inner = f.map((v) => {
      const n = vcount(m);
      m.v.push(...lerp(vget(m, v), c, t));
      out.add(n);
      return n;
    });
    const u = m.uv?.[fi];
    for (let i = 0; i < f.length; i++) {
      const j = (i + 1) % f.length;
      m.f.push([f[i], f[j], inner[j], inner[i]]);
      if (m.uv && u) {
        const uc = [0, 0];
        for (let q = 0; q < f.length; q++) (uc[0] += u[q * 2] / f.length), (uc[1] += u[q * 2 + 1] / f.length);
        const iu = (q: number) => [u[q * 2] + (uc[0] - u[q * 2]) * t, u[q * 2 + 1] + (uc[1] - u[q * 2 + 1]) * t];
        m.uv.push([u[i * 2], u[i * 2 + 1], u[j * 2], u[j * 2 + 1], ...iu(j), ...iu(i)]);
      }
    }
    if (m.uv && u) {
      const uc = [0, 0];
      for (let q = 0; q < f.length; q++) (uc[0] += u[q * 2] / f.length), (uc[1] += u[q * 2 + 1] / f.length);
      m.uv[fi] = f.flatMap((_, q) => [u[q * 2] + (uc[0] - u[q * 2]) * t, u[q * 2 + 1] + (uc[1] - u[q * 2 + 1]) * t]);
    }
    m.f[fi] = inner;
  }
  return out;
}

/** Joins the selected vertices into one at their centre (or at `to`). */
export function mergeVerts(m: MeshData, verts: Set<number>, to?: V3): number {
  const list = [...verts];
  if (list.length < 2) return -1;
  let c: V3 = [0, 0, 0];
  for (const v of list) c = add(c, vget(m, v));
  c = to ?? mul(c, 1 / list.length);
  const keep = Math.min(...list);
  vset(m, keep, c);
  const map = (i: number) => (verts.has(i) ? keep : i);
  m.f = m.f.map((f) => f.map(map));
  if (m.e) m.e = m.e.map(([a, b]) => [map(a), map(b)] as [number, number]);
  cleanFaces(m);
  const r = removeUnused(m, verts);
  return r[keep];
}

/**
 * Makes a polygon from the selected vertices (two vertices: an edge). The corners are taken in order around their
 * centre, and the winding follows the polygons next to it.
 */
export function fill(m: MeshData, verts: Set<number>): boolean {
  const list = [...verts];
  if (list.length === 2) {
    const [a, b] = list;
    if (edges(m).some(([x, y]) => ekey(x, y) === ekey(a, b))) return false;
    (m.e ??= []).push([a, b]);
    return true;
  }
  if (list.length < 3) return false;
  const pts = list.map((v) => vget(m, v));
  let c: V3 = [0, 0, 0];
  for (const p of pts) c = add(c, p);
  c = mul(c, 1 / pts.length);
  // the plane: the normal of the points around the centre (Newell over the points sorted by any rough order)
  let n: V3 = [0, 0, 0];
  for (let i = 0; i < pts.length; i++) n = add(n, cross(sub(pts[i], c), sub(pts[(i + 1) % pts.length], c)));
  if (len(n) < 1e-9) {
    // collinear-ish: try the best axis
    n = [0, 1, 0];
  }
  n = norm(n);
  const ax = norm(Math.abs(n[0]) < 0.9 ? cross(n, [1, 0, 0]) : cross(n, [0, 1, 0]));
  const ay = cross(n, ax);
  const order = list
    .map((v, i) => ({ v, a: Math.atan2(dot(sub(pts[i], c), ay), dot(sub(pts[i], c), ax)) }))
    .sort((p, q) => p.a - q.a)
    .map((p) => p.v);
  // an edge of the new polygon that a neighbour already runs the same way means ours must run the other way
  const ef = edgeFaces(m);
  let flip = false;
  for (let i = 0; i < order.length && !flip; i++) {
    const a = order[i],
      b = order[(i + 1) % order.length];
    for (const fi of ef.get(ekey(a, b)) ?? []) {
      const f = m.f[fi];
      const k = f.indexOf(a);
      if (f[(k + 1) % f.length] === b) flip = true;
    }
  }
  if (flip) order.reverse();
  m.f.push(order);
  m.uv?.push(order.flatMap((_, i) => [0.5 + 0.5 * Math.cos((i / order.length) * Math.PI * 2), 0.5 + 0.5 * Math.sin((i / order.length) * Math.PI * 2)]));
  if (m.e) cleanFaces(m);
  return true;
}

export function flipFaces(m: MeshData, faces: Set<number>) {
  for (const fi of faces) {
    m.f[fi].reverse();
    if (m.uv) {
      const u = m.uv[fi];
      const p: number[][] = [];
      for (let i = 0; i < u.length; i += 2) p.push([u[i], u[i + 1]]);
      m.uv[fi] = p.reverse().flat();
    }
  }
}

/** Splits an edge in every polygon that uses it; returns the new vertex. */
export function splitEdge(m: MeshData, a: number, b: number, t = 0.5): number {
  const n = vcount(m);
  m.v.push(...lerp(vget(m, a), vget(m, b), t));
  m.f.forEach((f, fi) => {
    for (let i = 0; i < f.length; i++) {
      const x = f[i],
        y = f[(i + 1) % f.length];
      if ((x === a && y === b) || (x === b && y === a)) {
        const tt = x === a ? t : 1 - t;
        f.splice(i + 1, 0, n);
        if (m.uv) {
          const u = m.uv[fi];
          const j = (i + 1) % (f.length - 1);
          const mu = [u[i * 2] + (u[j * 2] - u[i * 2]) * tt, u[i * 2 + 1] + (u[j * 2 + 1] - u[i * 2 + 1]) * tt];
          u.splice((i + 1) * 2, 0, ...mu);
        }
        break;
      }
    }
  });
  if (m.e) m.e = m.e.flatMap(([x, y]) => (ekey(x, y) === ekey(a, b) ? [[x, n] as [number, number], [n, y] as [number, number]] : [[x, y] as [number, number]]));
  return n;
}

/** Cuts polygon `fi` in two along its corners `a` and `b`. */
export function splitFace(m: MeshData, fi: number, a: number, b: number) {
  const f = m.f[fi];
  const i = f.indexOf(a),
    j = f.indexOf(b);
  if (i < 0 || j < 0 || Math.abs(i - j) === 1 || Math.abs(i - j) === f.length - 1) return;
  const [lo, hi] = i < j ? [i, j] : [j, i];
  const p1 = f.slice(lo, hi + 1);
  const p2 = [...f.slice(hi), ...f.slice(0, lo + 1)];
  m.f[fi] = p1;
  m.f.push(p2);
  if (m.uv) {
    const u = m.uv[fi];
    const pick = (idx: number[]) => idx.flatMap((q) => [u[q * 2], u[q * 2 + 1]]);
    const idx1 = Array.from({ length: hi - lo + 1 }, (_, k) => lo + k);
    const idx2 = [...Array.from({ length: f.length - hi }, (_, k) => hi + k), ...Array.from({ length: lo + 1 }, (_, k) => k)];
    m.uv[fi] = pick(idx1);
    m.uv.push(pick(idx2));
  }
}

/**
 * The ring of edges a loop cut through edge (a, b) crosses: across each quad to the opposite edge, both ways, until
 * a polygon that is not a quad or the mesh's border.
 */
export function edgeRing(m: MeshData, a: number, b: number): { edges: [number, number][]; faces: number[] } {
  const ef = edgeFaces(m);
  const ring: [number, number][] = [[a, b]];
  const faces: number[] = [];
  const seenF = new Set<number>();
  const walk = (start: [number, number], dir: 0 | 1) => {
    let e = start;
    let from = -1;
    const out: { e: [number, number]; f: number }[] = [];
    for (let guard = 0; guard < 100000; guard++) {
      const fs = (ef.get(ekey(e[0], e[1])) ?? []).filter((f) => f !== from);
      const fi = dir === 0 ? fs[0] : fs[fs.length - 1];
      if (fi === undefined || seenF.has(fi) || m.f[fi].length !== 4) break;
      seenF.add(fi);
      const f = m.f[fi];
      const i = f.indexOf(e[0]);
      const j = f.indexOf(e[1]);
      const k = (i + 1) % 4 === j ? i : j; // the edge starts at corner k
      const opp: [number, number] = [f[(k + 2) % 4], f[(k + 3) % 4]];
      out.push({ e: opp, f: fi });
      from = fi;
      e = opp;
      if (ekey(opp[0], opp[1]) === ekey(a, b)) break;
    }
    return out;
  };
  const fwd = walk([a, b], 0);
  for (const s of fwd) {
    faces.push(s.f);
    if (ekey(s.e[0], s.e[1]) !== ekey(a, b)) ring.push(s.e);
  }
  const closed = fwd.length > 0 && ekey(fwd[fwd.length - 1].e[0], fwd[fwd.length - 1].e[1]) === ekey(a, b);
  if (!closed) {
    const back = walk([a, b], 1);
    for (const s of back) {
      faces.unshift(s.f);
      ring.unshift(s.e);
    }
  }
  return { edges: ring, faces };
}

/** Loop cut: splits every edge of the ring through (a, b) and joins the new vertices across the quads. */
export function loopCut(m: MeshData, a: number, b: number): Set<number> {
  const { edges: ring, faces } = edgeRing(m, a, b);
  // each edge is cut at its middle (the new vertices can then be slid with the move tool)
  const mids = new Set<number>();
  for (const [x, y] of ring) mids.add(splitEdge(m, x, y, 0.5));
  for (const fi of faces) {
    const ins = m.f[fi].filter((v) => mids.has(v));
    if (ins.length === 2) splitFace(m, fi, ins[0], ins[1]);
  }
  return mids;
}

/** An edge loop through (a, b): continues straight across vertices that have four edges. */
export function edgeLoop(m: MeshData, a: number, b: number): Set<number> {
  const ef = edgeFaces(m);
  const vEdges = new Map<number, number[]>();
  for (const [x, y] of edges(m)) {
    (vEdges.get(x) ?? vEdges.set(x, []).get(x)!).push(y);
    (vEdges.get(y) ?? vEdges.set(y, []).get(y)!).push(x);
  }
  const out = new Set<number>([a, b]);
  const go = (p: number, q: number) => {
    for (let guard = 0; guard < 100000; guard++) {
      const nb = vEdges.get(q) ?? [];
      if (nb.length !== 4) return;
      const fs = new Set(ef.get(ekey(p, q)) ?? []);
      // the next edge shares no polygon with the current one
      const next = nb.find((r) => r !== p && !(ef.get(ekey(q, r)) ?? []).some((f) => fs.has(f)));
      if (next === undefined || out.has(next)) return;
      out.add(next);
      p = q;
      q = next;
    }
  };
  go(a, b);
  go(b, a);
  return out;
}

/** Everything connected to the given vertices. */
export function linked(m: MeshData, verts: Set<number>): Set<number> {
  const nb: number[][] = Array.from({ length: vcount(m) }, () => []);
  for (const [a, b] of edges(m)) {
    nb[a].push(b);
    nb[b].push(a);
  }
  const out = new Set(verts);
  const stack = [...verts];
  while (stack.length) {
    const v = stack.pop()!;
    for (const w of nb[v])
      if (!out.has(w)) {
        out.add(w);
        stack.push(w);
      }
  }
  return out;
}

// ------------------------------------------------------------ modifiers

/** One Catmull–Clark step (quads everywhere; borders stay put as curves; coordinates are split linearly). */
export function catmullClark(m: MeshData): MeshData {
  const nv = vcount(m);
  const P = (i: number) => vget(m, i);
  const fp = m.f.map((f) => faceCenter(m, f));
  const ef = edgeFaces(m);
  const eIndex = new Map<number, number>();
  const ePts: V3[] = [];
  for (const [k, fs] of ef) {
    const [a, b] = ekeyParts(k);
    eIndex.set(k, nv + ePts.length);
    ePts.push(fs.length === 2 ? mul(add(add(P(a), P(b)), add(fp[fs[0]], fp[fs[1]])), 0.25) : lerp(P(a), P(b), 0.5));
  }
  // vertex positions
  const vf = vertFaces(m);
  const vE = new Map<number, number[]>();
  for (const k of ef.keys()) {
    const [a, b] = ekeyParts(k);
    (vE.get(a) ?? vE.set(a, []).get(a)!).push(k);
    (vE.get(b) ?? vE.set(b, []).get(b)!).push(k);
  }
  const newV: V3[] = [];
  for (let i = 0; i < nv; i++) {
    const es = vE.get(i) ?? [];
    const border = es.filter((k) => ef.get(k)!.length !== 2);
    if (!es.length) newV.push(P(i));
    else if (border.length) {
      if (border.length !== 2) newV.push(P(i));
      else {
        let s = mul(P(i), 6);
        for (const k of border) {
          const [a, b] = ekeyParts(k);
          s = add(s, P(a === i ? b : a));
        }
        newV.push(mul(s, 1 / 8));
      }
    } else {
      const n = es.length;
      let F: V3 = [0, 0, 0];
      for (const fi of vf[i]) F = add(F, fp[fi]);
      F = mul(F, 1 / vf[i].length);
      let R: V3 = [0, 0, 0];
      for (const k of es) {
        const [a, b] = ekeyParts(k);
        R = add(R, lerp(P(a), P(b), 0.5));
      }
      R = mul(R, 1 / n);
      newV.push(mul(add(add(F, mul(R, 2)), mul(P(i), n - 3)), 1 / n));
    }
  }
  const out: MeshData = { v: [...newV.flat(), ...ePts.flat()], f: [], uv: m.uv ? [] : undefined };
  const fBase = vcount(out);
  out.v.push(...fp.flat());
  m.f.forEach((f, fi) => {
    const n = f.length;
    const u = m.uv?.[fi];
    let uc = [0, 0];
    if (u) for (let q = 0; q < n; q++) uc = [uc[0] + u[q * 2] / n, uc[1] + u[q * 2 + 1] / n];
    const um = (q: number, r: number) => [(u![q * 2] + u![r * 2]) / 2, (u![q * 2 + 1] + u![r * 2 + 1]) / 2];
    for (let i = 0; i < n; i++) {
      const prev = (i + n - 1) % n,
        next = (i + 1) % n;
      out.f.push([f[i], eIndex.get(ekey(f[i], f[next]))!, fBase + fi, eIndex.get(ekey(f[prev], f[i]))!]);
      if (u) out.uv!.push([u[i * 2], u[i * 2 + 1], ...um(i, next), ...uc, ...um(prev, i)]);
    }
  });
  // loose edges are kept as they were
  if (m.e?.length) out.e = m.e.map(([a, b]) => [a, b] as [number, number]);
  return out;
}

export function subdivide(m: MeshData, levels: number): MeshData {
  let r = m;
  for (let i = 0; i < Math.min(5, levels); i++) r = catmullClark(r);
  return r;
}

/** Mirror: a flipped copy across the object's axis, with the vertices on the mirror plane joined. */
export function mirror(m: MeshData, axis: 0 | 1 | 2, merge = 1e-3): MeshData {
  const out = clone(m);
  const n = vcount(m);
  for (let i = 0; i < n; i++) {
    const p = vget(m, i);
    p[axis] = -p[axis];
    out.v.push(...p);
  }
  m.f.forEach((f, fi) => {
    out.f.push(f.map((v) => v + n).reverse());
    if (out.uv) {
      const u = m.uv![fi];
      const p: number[][] = [];
      for (let i = 0; i < u.length; i += 2) p.push([u[i], u[i + 1]]);
      out.uv.push(p.reverse().flat());
    }
  });
  for (const [a, b] of m.e ?? []) (out.e ??= []).push([a + n, b + n]);
  if (merge > 0) {
    const onPlane = new Set<number>();
    for (let i = 0; i < n * 2; i++) if (Math.abs(out.v[i * 3 + axis]) <= merge) onPlane.add(i);
    mergeByDistance(out, merge, onPlane);
  }
  return out;
}

/** Array: copies shifted by `offset` (in object units). */
export function arrayCopies(m: MeshData, count: number, offset: V3): MeshData {
  const out: MeshData = { v: [], f: [], uv: m.uv ? [] : undefined };
  const n = vcount(m);
  for (let c = 0; c < Math.max(1, Math.min(1000, count)); c++) {
    for (let i = 0; i < n; i++) out.v.push(...add(vget(m, i), mul(offset, c)));
    m.f.forEach((f, fi) => {
      out.f.push(f.map((v) => v + c * n));
      out.uv?.push(m.uv![fi].slice());
    });
    for (const [a, b] of m.e ?? []) (out.e ??= []).push([a + c * n, b + c * n]);
  }
  return out;
}

/** Solidify: a shell of the given thickness (inner copy pushed along the vertex normals, borders closed). */
export function solidify(m: MeshData, thick: number): MeshData {
  const out = clone(m);
  const n = vcount(m);
  const vf = vertFaces(m);
  const fn = m.f.map((f) => faceNormal(m, f));
  for (let i = 0; i < n; i++) {
    let s: V3 = [0, 0, 0];
    for (const fi of vf[i]) s = add(s, fn[fi]);
    out.v.push(...sub(vget(m, i), mul(norm(s), thick)));
  }
  m.f.forEach((f, fi) => {
    out.f.push(f.map((v) => v + n).reverse());
    out.uv?.push(m.uv![fi].slice());
  });
  const ef = edgeFaces(m);
  m.f.forEach((f) => {
    for (let i = 0; i < f.length; i++) {
      const a = f[i],
        b = f[(i + 1) % f.length];
      if (ef.get(ekey(a, b))!.length === 1) {
        out.f.push([b, a, a + n, b + n]);
        out.uv?.push([0, 0, 1, 0, 1, 1, 0, 1]);
      }
    }
  });
  return out;
}

// ------------------------------------------------------------ from triangles (imported models)

/** A mesh from triangle soup: corners at the same place become one vertex (so edit mode can move them together). */
/** A mesh from triangles; vertices at the same place are merged (`out.map` gives each input vertex its vertex). */
export function fromTriangles(pos: ArrayLike<number>, index: ArrayLike<number> | null, uv: ArrayLike<number> | null, out?: { map?: Int32Array }): MeshData {
  const count = index ? index.length : pos.length / 3;
  const key = new Map<string, number>();
  const v: number[] = [];
  const map = new Int32Array(pos.length / 3);
  for (let i = 0; i < pos.length / 3; i++) {
    const k = `${Math.round(pos[i * 3] * 1e5)},${Math.round(pos[i * 3 + 1] * 1e5)},${Math.round(pos[i * 3 + 2] * 1e5)}`;
    let j = key.get(k);
    if (j === undefined) {
      j = v.length / 3;
      v.push(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]);
      key.set(k, j);
    }
    map[i] = j;
  }
  if (out) out.map = map;
  const f: number[][] = [];
  const uvs: number[][] = [];
  for (let t = 0; t + 2 < count; t += 3) {
    const c = [0, 1, 2].map((q) => (index ? index[t + q] : t + q));
    const tri = c.map((i) => map[i]);
    if (new Set(tri).size < 3) continue;
    f.push(tri);
    if (uv) uvs.push(c.flatMap((i) => [uv[i * 2], uv[i * 2 + 1]]));
  }
  return { v, f, uv: uv ? uvs : undefined };
}

/** Bounding box of some vertices (all when no set). */
export function bounds(m: MeshData, verts?: Iterable<number>): { min: V3; max: V3 } | null {
  const min: V3 = [Infinity, Infinity, Infinity],
    max: V3 = [-Infinity, -Infinity, -Infinity];
  let any = false;
  const each = verts ?? Array.from({ length: vcount(m) }, (_, i) => i);
  for (const i of each) {
    any = true;
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k], m.v[i * 3 + k]);
      max[k] = Math.max(max[k], m.v[i * 3 + k]);
    }
  }
  return any ? { min, max } : null;
}

export const vec = { add, sub, mul, dot, cross, len, norm, lerp };

// ------------------------------------------------------------ bevel

/**
 * Bevels (chamfers) the selected edges (both ends selected, two polygons on it) by `width`: each edge becomes a
 * strip, its ends are capped, the polygons beside it are trimmed. Returns the new vertices.
 */
export function bevelEdges(m: MeshData, verts: Set<number>, width: number, only?: Set<number>): Set<number> {
  const ef = edgeFaces(m);
  const bev = new Set<number>();
  for (const [k, fs] of ef) {
    const [a, b] = ekeyParts(k);
    // (`only`: these edges, by key, instead of those between the selected vertices)
    if ((only ? only.has(k) : verts.has(a) && verts.has(b)) && fs.length === 2) bev.add(k);
  }
  if (!bev.size || width <= 0) return new Set();
  const n0 = vcount(m);
  const bv = new Set<number>();
  for (const k of bev) ekeyParts(k).forEach((v) => bv.add(v));
  // the width may not pass the middle of an edge it slides along
  let lim = Infinity;
  for (const k of ef.keys()) {
    const [a, b] = ekeyParts(k);
    if ((bv.has(a) || bv.has(b)) && !bev.has(k)) lim = Math.min(lim, len(sub(vget(m, a), vget(m, b))) * (bv.has(a) && bv.has(b) ? 0.49 : 0.98));
  }
  const d = Math.min(width, lim);
  const out = new Set<number>();
  const nv = (p: V3) => {
    const i = vcount(m);
    m.v.push(p[0], p[1], p[2]);
    out.add(i);
    return i;
  };
  const uvAt = new Map<string, [number, number]>();
  const uvOf = (fi: number, c: number): [number, number] => {
    const u = m.uv?.[fi];
    return u ? [u[c * 2], u[c * 2 + 1]] : [0, 0];
  };
  const ulerp = (a: [number, number], b: [number, number], t: number): [number, number] => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  // points on the edges the strips slide along: "v>n" sits on edge v–n at `d` from v
  const split = new Map<string, number>();
  const splitOn = (v: number, n: number) => {
    const key = `${v}>${n}`;
    let i = split.get(key);
    if (i === undefined) {
      const V = vget(m, v);
      i = nv(add(V, mul(norm(sub(vget(m, n), V)), d)));
      split.set(key, i);
    }
    return i;
  };
  // which vertex replaces each corner of each polygon
  const corner = new Map<string, number>();
  const rep: number[][] = m.f.map((f, fi) =>
    f.map((v, i) => {
      if (!bv.has(v)) return v;
      const p = f[(i + f.length - 1) % f.length],
        n = f[(i + 1) % f.length];
      const bp = bev.has(ekey(p, v)),
        bn = bev.has(ekey(v, n));
      const V = vget(m, v);
      let r = v;
      let uv: [number, number] = uvOf(fi, i);
      if (bp && bn) {
        const a = norm(sub(vget(m, p), V)),
          b = norm(sub(vget(m, n), V));
        let dir = add(a, b);
        if (len(dir) < 1e-6) dir = cross(faceNormal(m, f), a);
        const half = Math.acos(Math.max(-1, Math.min(1, dot(a, b)))) / 2;
        const dist = d / Math.max(0.05, Math.sin(half));
        r = nv(add(V, mul(norm(dir), dist)));
        const lp = len(sub(vget(m, p), V)) || 1,
          ln = len(sub(vget(m, n), V)) || 1;
        const up = uvOf(fi, (i + f.length - 1) % f.length),
          un = uvOf(fi, (i + 1) % f.length);
        uv = [uv[0] + ((up[0] - uv[0]) / lp + (un[0] - uv[0]) / ln) * d, uv[1] + ((up[1] - uv[1]) / lp + (un[1] - uv[1]) / ln) * d];
      } else if (bp) {
        r = splitOn(v, n);
        uv = ulerp(uv, uvOf(fi, (i + 1) % f.length), d / (len(sub(vget(m, n), V)) || 1));
      } else if (bn) {
        r = splitOn(v, p);
        uv = ulerp(uv, uvOf(fi, (i + f.length - 1) % f.length), d / (len(sub(vget(m, p), V)) || 1));
      }
      if (r !== v) corner.set(`${fi}:${v}`, r);
      uvAt.set(`${fi}:${r}`, uv);
      return r;
    }),
  );
  // the trimmed polygons, with the slide points of their neighbours put into their edges
  const nf: number[][] = [];
  const nuv: number[][] = [];
  const anyUv = new Map<number, [number, number]>();
  m.f.forEach((f, fi) => {
    const poly: number[] = [];
    const pu: number[] = [];
    const push = (x: number, uv: [number, number]) => {
      poly.push(x);
      pu.push(uv[0], uv[1]);
      anyUv.set(x, uv);
    };
    for (let i = 0; i < f.length; i++) {
      const j = (i + 1) % f.length;
      const v = f[i],
        n = f[j];
      push(rep[fi][i], uvAt.get(`${fi}:${rep[fi][i]}`) ?? uvOf(fi, i));
      const s1 = split.get(`${v}>${n}`),
        s2 = split.get(`${n}>${v}`);
      const L = len(sub(vget(m, n), vget(m, v))) || 1;
      if (s1 !== undefined && s1 !== rep[fi][i]) push(s1, ulerp(uvOf(fi, i), uvOf(fi, j), d / L));
      if (s2 !== undefined && s2 !== rep[fi][j]) push(s2, ulerp(uvOf(fi, j), uvOf(fi, i), d / L));
    }
    nf.push(poly);
    nuv.push(pu);
  });
  // a strip along each bevelled edge
  for (const k of bev) {
    const [a, b] = ekeyParts(k);
    const [f1, f2] = ef.get(k)!;
    const fwd = (fi: number) => {
      const f = m.f[fi];
      const i = f.indexOf(a);
      return f[(i + 1) % f.length] === b;
    };
    const [F1, F2] = fwd(f1) ? [f1, f2] : [f2, f1];
    const a1 = corner.get(`${F1}:${a}`)!,
      b1 = corner.get(`${F1}:${b}`)!,
      a2 = corner.get(`${F2}:${a}`)!,
      b2 = corner.get(`${F2}:${b}`)!;
    if ([a1, b1, a2, b2].some((x) => x === undefined)) continue;
    nf.push([b1, a1, a2, b2]);
    const g = (fi: number, x: number) => uvAt.get(`${fi}:${x}`) ?? [0, 0];
    nuv.push([...g(F1, b1), ...g(F1, a1), ...g(F2, a2), ...g(F2, b2)]);
  }
  // caps: the holes left around each bevelled vertex
  const half = new Set<string>();
  for (const f of nf) for (let i = 0; i < f.length; i++) half.add(`${f[i]}>${f[(i + 1) % f.length]}`);
  const oldBoundary = new Set<number>();
  for (const [k, fs] of ef) if (fs.length === 1) oldBoundary.add(k);
  const next = new Map<number, number>();
  const bad = new Set<number>();
  for (const f of nf)
    for (let i = 0; i < f.length; i++) {
      const u = f[i],
        w = f[(i + 1) % f.length];
      if (half.has(`${w}>${u}`)) continue;
      const okV = (x: number) => x >= n0 || bv.has(x);
      if (!okV(u) || !okV(w) || (u < n0 && w < n0 && oldBoundary.has(ekey(u, w)))) continue;
      if (next.has(w)) bad.add(w);
      next.set(w, u);
    }
  const done = new Set<number>();
  for (const s of next.keys()) {
    if (done.has(s) || bad.has(s)) continue;
    const loop: number[] = [];
    let x: number | undefined = s;
    while (x !== undefined && !done.has(x) && loop.length < 64) {
      loop.push(x);
      done.add(x);
      x = next.get(x);
    }
    if (x === s && loop.length >= 3 && !loop.some((q) => bad.has(q))) {
      nf.push(loop);
      nuv.push(loop.flatMap((q) => anyUv.get(q) ?? [0, 0]));
    }
  }
  m.f = nf;
  if (m.uv) m.uv = nuv;
  delete m.seam;
  const map = removeUnused(m, bv);
  const res = new Set<number>();
  for (const i of out) if (map[i] >= 0) res.add(map[i]);
  return res;
}
