// Generator modifiers (what geometry nodes are mostly used for): copies of other objects strewn over a surface, put
// on every vertex, or lined up along a path. They leave the mesh itself as it is and give instances: a source object
// and a matrix in the host object's space for each copy. The viewport draws them instanced, the render and the
// exports merged into plain meshes (with the source's own material).
import * as THREE from "three";
import { faceNormalRaw, vcount, vget, type MeshData, type V3 } from "./mesh";
import { finalMesh, modsKey, type Modifier, type Obj3, type Scene3 } from "./model";
import { modDeps, pathPoints } from "./mods";

export type GenMod = Extract<Modifier, { type: "scatter" | "onVerts" | "pathArray" }>;
export const GEN_TYPES = ["scatter", "onVerts", "pathArray"] as const;
export const isGen = (md: Modifier): md is GenMod => (GEN_TYPES as readonly string[]).includes(md.type);

/** Copies of one source object: their matrices (16 numbers each) in the host's space. */
export interface InstGroup {
  src: Obj3;
  m: Float32Array;
  n: number;
}

const DEG = Math.PI / 180;

/** A seeded random number stream (mulberry32). */
export function rng(seed: number) {
  let a = (seed * 2654435761) >>> 0 || 1;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Collections: set by collections.ts (members of a collection by its id), so a generator can pick among them. */
let members: (s: Scene3, id: string) => Obj3[] = () => [];
export const setCollectionMembers = (f: typeof members) => (members = f);

/** The objects a generator copies: one object, or (target "coll:<id>") each member of a collection in turn at random. */
export function sourcesOf(s: Scene3, host: Obj3, target: string | null): Obj3[] {
  if (!target) return [];
  const list = target.startsWith("coll:") ? members(s, target.slice(5)) : s.objs.filter((o) => o.id === target);
  // never itself (nor anything that copies it back: a loop)
  return list.filter((o) => o.id !== host.id && !!o.mesh && !(o.mods ?? []).some((m) => m.on && isGen(m) && m.target === host.id));
}

/** The source's own turn and size (its place is left out: copies sit where the generator puts them). */
function srcMatrix(o: Obj3): THREE.Matrix4 {
  const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(o.rot[0] * DEG, o.rot[1] * DEG, o.rot[2] * DEG, "XYZ"));
  return new THREE.Matrix4().compose(new THREE.Vector3(), q, new THREE.Vector3(...o.scl));
}

// ------------------------------------------------------------ places

interface Spot {
  p: THREE.Vector3;
  /** the surface's normal (or the path's direction) */
  n: THREE.Vector3;
  /** a second direction for a path: its sideways (null on a surface) */
  side?: THREE.Vector3;
}

/** Points strewn evenly over the surface (no two closer than `spacing`; only where it is no steeper than `slope`). */
export function scatterSpots(m: MeshData, count: number, seed: number, spacing: number, slope: number): Spot[] {
  const tri: number[] = [];
  const nrm: V3[] = [];
  const cdf: number[] = [];
  let total = 0;
  const minUp = Math.cos(Math.min(180, Math.max(0, slope)) * DEG);
  for (const f of m.f) {
    const n = faceNormalRaw(m, f);
    const ln = Math.hypot(n[0], n[1], n[2]) || 1;
    const nn: V3 = [n[0] / ln, n[1] / ln, n[2] / ln];
    if (slope < 180 && nn[1] < minUp - 1e-9) continue;
    for (let k = 1; k + 1 < f.length; k++) {
      const a = vget(m, f[0]),
        b = vget(m, f[k]),
        c = vget(m, f[k + 1]);
      const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]],
        ac = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
      const area = Math.hypot(ab[1] * ac[2] - ab[2] * ac[1], ab[2] * ac[0] - ab[0] * ac[2], ab[0] * ac[1] - ab[1] * ac[0]) / 2;
      if (area <= 0) continue;
      total += area;
      tri.push(f[0], f[k], f[k + 1]);
      nrm.push(nn);
      cdf.push(total);
    }
  }
  const out: Spot[] = [];
  if (!total || count <= 0) return out;
  const r = rng(seed);
  // a grid of cells `spacing` wide to find near neighbours quickly
  const cell = spacing > 0 ? spacing : 0;
  const grid = new Map<string, THREE.Vector3[]>();
  const keyOf = (p: THREE.Vector3) => `${Math.floor(p.x / cell)},${Math.floor(p.y / cell)},${Math.floor(p.z / cell)}`;
  const near = (p: THREE.Vector3) => {
    const cx = Math.floor(p.x / cell),
      cy = Math.floor(p.y / cell),
      cz = Math.floor(p.z / cell);
    for (let x = cx - 1; x <= cx + 1; x++)
      for (let y = cy - 1; y <= cy + 1; y++)
        for (let z = cz - 1; z <= cz + 1; z++) for (const q of grid.get(`${x},${y},${z}`) ?? []) if (q.distanceToSquared(p) < cell * cell) return true;
    return false;
  };
  const tries = cell > 0 ? count * 30 : count;
  for (let i = 0; i < tries && out.length < count; i++) {
    const x = r() * total;
    let lo = 0,
      hi = cdf.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cdf[mid] < x) lo = mid + 1;
      else hi = mid;
    }
    let u = r(),
      v = r();
    if (u + v > 1) (u = 1 - u), (v = 1 - v);
    const a = vget(m, tri[lo * 3]),
      b = vget(m, tri[lo * 3 + 1]),
      c = vget(m, tri[lo * 3 + 2]);
    const p = new THREE.Vector3(a[0] + (b[0] - a[0]) * u + (c[0] - a[0]) * v, a[1] + (b[1] - a[1]) * u + (c[1] - a[1]) * v, a[2] + (b[2] - a[2]) * u + (c[2] - a[2]) * v);
    if (cell > 0) {
      if (near(p)) continue;
      const k = keyOf(p);
      (grid.get(k) ?? grid.set(k, []).get(k)!).push(p);
    }
    out.push({ p, n: new THREE.Vector3(...nrm[lo]) });
  }
  return out;
}

/** Each vertex with its normal (the average of the polygons around it). */
export function vertexSpots(m: MeshData): Spot[] {
  const n = vcount(m);
  const nn = Array.from({ length: n }, () => new THREE.Vector3());
  for (const f of m.f) {
    const fn = faceNormalRaw(m, f);
    for (const v of f) nn[v].x += fn[0], nn[v].y += fn[1], nn[v].z += fn[2];
  }
  return nn.map((d, i) => ({ p: new THREE.Vector3(...vget(m, i)), n: d.lengthSq() > 1e-20 ? d.normalize() : new THREE.Vector3(0, 1, 0) }));
}

/** Evenly spaced points along a path mesh (`count` of them, or one every `spacing` when that is set). */
export function pathSpots(m: MeshData, count: number, spacing: number): Spot[] {
  const path = pathPoints(m);
  if (!path) return [];
  const curve = new THREE.CatmullRomCurve3(path.pts.map((p) => new THREE.Vector3(...p)), path.closed, "centripetal");
  const len = curve.getLength();
  let n = spacing > 0 ? Math.floor(len / spacing + 1e-6) + (path.closed ? 0 : 1) : Math.round(count);
  n = Math.max(0, Math.min(100000, n));
  if (!n || len < 1e-9) return [];
  const out: Spot[] = [];
  // a sideways direction carried along the path (rotation minimising), starting square to it and to "up"
  let side: THREE.Vector3 | null = null;
  let prevT: THREE.Vector3 | null = null;
  for (let i = 0; i < n; i++) {
    const u = spacing > 0 ? Math.min(1, (i * spacing) / len) : path.closed ? i / n : n === 1 ? 0 : i / (n - 1);
    const p = curve.getPointAt(u),
      tg = curve.getTangentAt(u).normalize();
    if (!side || !prevT) {
      const up = Math.abs(tg.y) < 0.95 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1);
      side = tg.clone().cross(up).normalize();
    } else {
      side.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(prevT, tg));
      side.addScaledVector(tg, -side.dot(tg)).normalize();
    }
    prevT = tg;
    out.push({ p, n: tg, side: side.clone() });
  }
  return out;
}

// ------------------------------------------------------------ the copies

const UP = new THREE.Vector3(0, 1, 0);

function genMatrices(md: GenMod, host: MeshData, count: number): THREE.Matrix4[] {
  const out: THREE.Matrix4[] = [];
  const q = new THREE.Quaternion(),
    turn = new THREE.Quaternion(),
    sc = new THREE.Vector3(),
    tmp = new THREE.Matrix4();
  if (md.type === "pathArray") {
    for (const sp of pathSpots(host, md.count, md.spacing)) {
      if (md.align) {
        // the source's chosen axis along the path, the next one sideways
        const a = sp.n,
          b = sp.side!,
          c = a.clone().cross(b);
        const cols = md.axis === 0 ? [a, c.clone().negate(), b] : md.axis === 1 ? [b, a, c.clone().negate()] : [c, b.clone().negate(), a];
        // (each set of columns is a right-handed frame)
        tmp.makeBasis(cols[0], cols[1], cols[2]);
        q.setFromRotationMatrix(tmp);
      } else q.identity();
      out.push(new THREE.Matrix4().compose(sp.p, q, sc.setScalar(md.scale)));
    }
    return out;
  }
  const spots = md.type === "scatter" ? scatterSpots(host, count, md.seed, md.spacing, md.slope) : vertexSpots(host);
  const r = rng(md.seed + 7919);
  for (const sp of spots) {
    q.identity();
    if (md.align) q.setFromUnitVectors(UP, sp.n);
    const axis = md.align ? sp.n : UP;
    turn.setFromAxisAngle(axis, (r() - 0.5) * 2 * md.spin * DEG);
    q.premultiply(turn);
    if (md.type === "scatter" && md.tilt > 0) {
      // a lean in a random direction
      const d = new THREE.Vector3(r() - 0.5, 0, r() - 0.5);
      if (d.lengthSq() > 1e-9) q.premultiply(turn.setFromAxisAngle(d.normalize().applyQuaternion(q), r() * md.tilt * DEG));
    } else if (md.type === "scatter") r(), r(), r();
    const s = md.scale[0] + (md.scale[1] - md.scale[0]) * r();
    out.push(new THREE.Matrix4().compose(sp.p, q, sc.setScalar(s)));
  }
  return out;
}

const cache = new Map<string, InstGroup[]>();

/** The copies an object's generator modifiers make (grouped by source object), in the object's space. */
export function instancesOf(s: Scene3, o: Obj3, render: boolean): InstGroup[] {
  const gens = (o.mods ?? []).filter((m): m is GenMod => m.on && isGen(m));
  if (!gens.length || !o.mesh) return [];
  const srcKey = gens.map((g) => sourcesOf(s, o, g.target).map((x) => `${x.id}:${x.rot}:${x.scl}`).join(",")).join("|");
  const key = `${o.id}|${o.rev}|${render}|${modsKey(o.mods)}|${modDeps(s, o)}|${srcKey}`;
  const hit = cache.get(o.id + (render ? "|r" : ""));
  if (hit && (hit as InstGroup[] & { key?: string }).key === key) return hit;
  const host = finalMesh(o, render, false, null, s) ?? o.mesh;
  const by = new Map<string, { src: Obj3; ms: THREE.Matrix4[] }>();
  for (const g of gens) {
    const srcs = sourcesOf(s, o, g.target);
    if (!srcs.length) continue;
    const ms = genMatrices(g, host, g.type === "scatter" ? Math.min(200000, Math.round(g.count)) : 0);
    const pick = rng(g.type === "pathArray" ? 17 : g.seed + 31);
    for (const m of ms) {
      const src = srcs.length === 1 ? srcs[0] : srcs[Math.min(srcs.length - 1, Math.floor(pick() * srcs.length))];
      const e = by.get(src.id) ?? by.set(src.id, { src, ms: [] }).get(src.id)!;
      e.ms.push(m.multiply(srcMatrix(src)));
    }
  }
  const out = [...by.values()].map(({ src, ms }) => {
    const m = new Float32Array(ms.length * 16);
    ms.forEach((x, i) => m.set(x.elements, i * 16));
    return { src, m, n: ms.length };
  }) as InstGroup[] & { key?: string };
  out.key = key;
  cache.set(o.id + (render ? "|r" : ""), out);
  return out;
}

/** Whether the generators hide the object's own surface (a path never shows in the render anyway). */
export const hidesHost = (o: Obj3) => (o.mods ?? []).some((m) => m.on && (m.type === "scatter" || m.type === "onVerts") && !m.keep);

/** The copies as one mesh of the source's geometry (for the render and the exports). */
export function mergeCopies(base: THREE.BufferGeometry, g: InstGroup): THREE.BufferGeometry {
  const bp = base.attributes.position.array as Float32Array;
  const bn = base.attributes.normal.array as Float32Array;
  const bu = base.attributes.uv?.array as Float32Array | undefined;
  const k = bp.length / 3;
  const pos = new Float32Array(g.n * k * 3),
    nrm = new Float32Array(g.n * k * 3),
    uv = bu ? new Float32Array(g.n * k * 2) : null;
  const M = new THREE.Matrix4(),
    N = new THREE.Matrix3(),
    v = new THREE.Vector3();
  for (let i = 0; i < g.n; i++) {
    M.fromArray(g.m, i * 16);
    N.getNormalMatrix(M);
    for (let j = 0; j < k; j++) {
      const o = (i * k + j) * 3;
      v.fromArray(bp, j * 3).applyMatrix4(M).toArray(pos, o);
      v.fromArray(bn, j * 3).applyMatrix3(N).normalize().toArray(nrm, o);
    }
    if (uv && bu) uv.set(bu, i * k * 2);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  geo.setAttribute("normal", new THREE.BufferAttribute(nrm, 3));
  if (uv) geo.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
  return geo;
}

/** Turns the copies into real meshes of the scene ("Apply"): one object per source, parented like the host. */
export function realise(s: Scene3, o: Obj3, mk: (src: Obj3, m: THREE.Matrix4) => void) {
  for (const g of instancesOf(s, o, true)) for (let i = 0; i < g.n; i++) mk(g.src, new THREE.Matrix4().fromArray(g.m, i * 16));
}
