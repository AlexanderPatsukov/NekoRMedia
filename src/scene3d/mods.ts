// The modifiers that need more than the mesh itself: booleans against another object, shrink-wrapping onto one,
// lattice and path deformation, decimation (edge collapse by quadric error), voxel remeshing (surface nets over an
// inside/outside grid found by rays) and displacement by noise, a picture or the material's nodes. Plain functions
// over MeshData; the other objects come from the scene passed in (`ModCtx`), in their own space, and are brought into
// the modified object's space by their world matrices.
import * as THREE from "three";
import { MeshBVH } from "three-mesh-bvh";
import { ADDITION, Brush, Evaluator, INTERSECTION, SUBTRACTION } from "three-bvh-csg";
import { clone, edges, faceNormalRaw, fromTriangles, mergeByDistance, triangulate, vcount, vec, vertFaces, vget, vset, type MeshData, type V3 } from "./mesh";
import { modsKey, type Modifier, type Obj3, type Scene3 } from "./model";
import { objWorld } from "./cons";
import { oceanMesh } from "./ocean";
import { quadRemesh } from "./topo";
import { bevelMod, castMod, hookMod, screwMod, skinMod, smoothMod, waveMod, weldMod, wireframeMod } from "./mods2";

export interface ModCtx {
  s?: Scene3;
  render: boolean;
  /** another object's mesh after its own modifiers (null while it is being built: a loop of targets) */
  final: (o: Obj3) => MeshData | null;
}

const DEG = Math.PI / 180;

// ------------------------------------------------------------ object matrices (from the data, as rig.ts does)

// world matrices with constraints (cons.ts)
const worldM = (s: Scene3, o: Obj3) => objWorld(s, o);
void DEG;
const find = (s: Scene3 | undefined, id: string | null | undefined) => (s && id ? s.objs.find((o) => o.id === id) : undefined);

/** The matrix that takes the target's local space into the modified object's local space. */
const relM = (s: Scene3, o: Obj3, t: Obj3) => worldM(s, o).invert().multiply(worldM(s, t));

/** The objects a modifier stack reads (so the mesh is rebuilt when one of them moves or changes). */
export function modDeps(s: Scene3, o: Obj3): string {
  const out: string[] = [];
  const seen = new Set<string>([o.id]);
  const visit = (x: Obj3) => {
    for (const md of x.mods ?? []) {
      if (!md.on || !("target" in md)) continue;
      const t = find(s, md.target);
      if (!t) continue;
      out.push(`${t.id}:${t.rev}:${worldM(s, t).elements.map((e) => e.toFixed(5)).join(",")}:${modsKey(t.mods)}`);
      if (!seen.has(t.id)) {
        seen.add(t.id);
        visit(t);
      }
    }
    for (const md of x.mods ?? []) if (md.on && md.type === "displace" && md.tex === "image" && md.image) out.push(`img:${pictures.has(md.image) ? 1 : 0}`);
    if ((x.mods ?? []).some((md) => md.on && md.type === "displace" && md.tex === "nodes")) out.push(`nodes:${JSON.stringify(x.mat?.nodes)}`);
    // the sea moves with time
    if ((x.mods ?? []).some((md) => md.on && (md.type === "ocean" || md.type === "wave"))) out.push(`t:${s.frame}/${s.fps}`);
  };
  if ((o.mods ?? []).some((m) => m.on && "target" in m)) out.push(worldM(s, o).elements.map((e) => e.toFixed(5)).join(","));
  visit(o);
  return out.join("|");
}

// ------------------------------------------------------------ geometry helpers

export function toGeometry(m: MeshData, mat?: THREE.Matrix4): THREE.BufferGeometry {
  const tr = triangulate(m, 0);
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(tr.pos, 3));
  g.setAttribute("normal", new THREE.BufferAttribute(tr.nrm, 3));
  g.setAttribute("uv", new THREE.BufferAttribute(tr.uv, 2));
  if (mat) g.applyMatrix4(mat);
  return g;
}

/** Area-weighted vertex normals. */
export function vertexNormals(m: MeshData): Float32Array {
  const n = new Float32Array(m.v.length);
  for (const f of m.f) {
    const fn = faceNormalRaw(m, f);
    for (const v of f) {
      n[v * 3] += fn[0];
      n[v * 3 + 1] += fn[1];
      n[v * 3 + 2] += fn[2];
    }
  }
  for (let i = 0; i < n.length; i += 3) {
    const l = Math.hypot(n[i], n[i + 1], n[i + 2]) || 1;
    n[i] /= l;
    n[i + 1] /= l;
    n[i + 2] /= l;
  }
  return n;
}

/** Each vertex's UV (from the first polygon corner that uses it). */
function vertexUvs(m: MeshData): Float32Array | null {
  if (!m.uv) return null;
  const out = new Float32Array(vcount(m) * 2);
  const done = new Uint8Array(vcount(m));
  m.f.forEach((f, fi) =>
    f.forEach((v, c) => {
      if (done[v]) return;
      done[v] = 1;
      out[v * 2] = m.uv![fi][c * 2];
      out[v * 2 + 1] = m.uv![fi][c * 2 + 1];
    }),
  );
  return out;
}

// cached target data (by the target's id, revision and modifiers)
const brushCache = new Map<string, Brush>();
const bvhCache = new Map<string, { geo: THREE.BufferGeometry; bvh: MeshBVH }>();
const targetKey = (t: Obj3, render: boolean) => `${t.id}|${t.rev}|${modsKey(t.mods)}|${render}`;

function cached<T>(map: Map<string, T>, key: string, make: () => T, drop?: (v: T) => void): T {
  let v = map.get(key);
  if (v) return v;
  // only the latest few are kept
  if (map.size > 24) {
    const first = map.keys().next().value as string;
    const old = map.get(first)!;
    drop?.(old);
    map.delete(first);
  }
  v = make();
  map.set(key, v);
  return v;
}

function targetBvh(t: Obj3, ctx: ModCtx) {
  const key = targetKey(t, ctx.render);
  const fm = () => ctx.final(t) ?? t.mesh ?? { v: [], f: [] };
  return cached(bvhCache, key, () => {
    const geo = toGeometry(fm());
    return { geo, bvh: new MeshBVH(geo) };
  }, (v) => v.geo.dispose());
}

// ------------------------------------------------------------ boolean

const evaluator = new Evaluator();
evaluator.attributes = ["position", "uv", "normal"];
evaluator.useGroups = false;

function booleanMod(m: MeshData, md: Extract<Modifier, { type: "boolean" }>, o: Obj3, ctx: ModCtx, stack: Set<string>): MeshData {
  const t = find(ctx.s, md.target);
  if (!t?.mesh || !ctx.s || stack.has(t.id) || !m.f.length) return m;
  const tm = ctx.final(t);
  if (!tm?.f.length) return m;
  const tb = cached(brushCache, targetKey(t, ctx.render), () => {
    const b = new Brush(toGeometry(tm));
    b.prepareGeometry();
    return b;
  }, (b) => (b.geometry.dispose(), b.disposeCacheData()));
  tb.matrix.copy(relM(ctx.s, o, t));
  tb.matrix.decompose(tb.position, tb.quaternion, tb.scale);
  tb.updateMatrixWorld(true);
  const a = new Brush(toGeometry(m));
  a.updateMatrixWorld(true);
  const op = md.op === "union" ? ADDITION : md.op === "inter" ? INTERSECTION : SUBTRACTION;
  let res: Brush;
  try {
    res = evaluator.evaluate(a, tb, op);
  } catch {
    a.geometry.dispose();
    return m;
  }
  const g = res.geometry;
  const pos = g.attributes.position.array as Float32Array;
  const uv = g.attributes.uv?.array as Float32Array | undefined;
  const out = fromTriangles(pos, g.index ? (g.index.array as ArrayLike<number>) : null, m.uv && uv ? uv : null);
  a.geometry.dispose();
  g.dispose();
  return out;
}

// ------------------------------------------------------------ shrinkwrap

function shrinkwrapMod(m: MeshData, md: Extract<Modifier, { type: "shrinkwrap" }>, o: Obj3, ctx: ModCtx, stack: Set<string>): MeshData {
  const t = find(ctx.s, md.target);
  if (!t?.mesh || !ctx.s || stack.has(t.id)) return m;
  const { geo, bvh } = targetBvh(t, ctx);
  if (!geo.attributes.position.count) return m;
  const A = relM(ctx.s, t, o); // object → target space
  const Ai = A.clone().invert();
  const nA = new THREE.Matrix3().getNormalMatrix(A);
  const out = clone(m);
  const vn = md.mode === "project" ? vertexNormals(m) : null;
  const p = new THREE.Vector3(),
    q = new THREE.Vector3(),
    nn = new THREE.Vector3(),
    tri = new THREE.Triangle();
  const hit = { point: new THREE.Vector3(), distance: 0, faceIndex: 0 };
  const posA = geo.attributes.position;
  const ray = new THREE.Ray();
  for (let i = 0; i < vcount(m); i++) {
    p.fromArray(m.v, i * 3).applyMatrix4(A);
    let found = false;
    if (vn) {
      nn.fromArray(vn, i * 3).applyMatrix3(nA).normalize();
      let best: THREE.Intersection | null = null;
      for (const dir of [1, -1]) {
        ray.origin.copy(p);
        ray.direction.copy(nn).multiplyScalar(dir);
        const h = bvh.raycastFirst(ray, THREE.DoubleSide);
        if (h && (!best || h.distance < best.distance)) best = h;
      }
      if (best) {
        q.copy(best.point);
        const f = best.faceIndex ?? 0;
        tri.setFromAttributeAndIndices(posA, f * 3, f * 3 + 1, f * 3 + 2);
        tri.getNormal(nn);
        found = true;
      }
    } else if (bvh.closestPointToPoint(p, hit)) {
      q.copy(hit.point);
      tri.setFromAttributeAndIndices(posA, hit.faceIndex * 3, hit.faceIndex * 3 + 1, hit.faceIndex * 3 + 2);
      tri.getNormal(nn);
      found = true;
    }
    if (!found) continue;
    q.addScaledVector(nn, md.offset).applyMatrix4(Ai);
    vset(out, i, [q.x, q.y, q.z]);
  }
  return out;
}

/** Retopology: moves the vertices `verts` of `o` onto the nearest point of the target's surface (`offset` off it). */
export function snapOnto(s: Scene3, o: Obj3, target: string, verts: Iterable<number>, offset: number, final: (x: Obj3) => MeshData | null) {
  if (!o.mesh || target === o.id) return;
  const done = shrinkwrapMod(o.mesh, { type: "shrinkwrap", target, mode: "nearest", offset, on: true }, o, { s, render: false, final }, new Set([o.id]));
  if (done === o.mesh) return;
  for (const i of verts) for (let k = 0; k < 3; k++) o.mesh.v[i * 3 + k] = done.v[i * 3 + k];
}

// ------------------------------------------------------------ lattice

/** A lattice object's rest point (a regular grid over -1…1 in its own space). */
export function latticeRest(res: V3, i: number, j: number, k: number): V3 {
  return [res[0] > 1 ? -1 + (2 * i) / (res[0] - 1) : 0, res[1] > 1 ? -1 + (2 * j) / (res[1] - 1) : 0, res[2] > 1 ? -1 + (2 * k) / (res[2] - 1) : 0];
}

/** A lattice: its grid of points with the edges between them. */
export function latticeMesh(res: V3): MeshData {
  const [nu, nv, nw] = res;
  const v: number[] = [];
  const e: [number, number][] = [];
  const id = (i: number, j: number, k: number) => i + j * nu + k * nu * nv;
  for (let k = 0; k < nw; k++)
    for (let j = 0; j < nv; j++)
      for (let i = 0; i < nu; i++) {
        v.push(...latticeRest(res, i, j, k));
        if (i + 1 < nu) e.push([id(i, j, k), id(i + 1, j, k)]);
        if (j + 1 < nv) e.push([id(i, j, k), id(i, j + 1, k)]);
        if (k + 1 < nw) e.push([id(i, j, k), id(i, j, k + 1)]);
      }
  return { v, f: [], e };
}

function bspline(t: number): [number, number, number, number] {
  const t2 = t * t,
    t3 = t2 * t;
  return [(1 - t) ** 3 / 6, (3 * t3 - 6 * t2 + 4) / 6, (-3 * t3 + 3 * t2 + 3 * t + 1) / 6, t3 / 6];
}

function latticeMod(m: MeshData, md: Extract<Modifier, { type: "lattice" }>, o: Obj3, ctx: ModCtx): MeshData {
  const t = find(ctx.s, md.target);
  const L = t?.lattice;
  if (!t?.mesh || !L || !ctx.s) return m;
  const res = L.res;
  const [nu, nv, nw] = res;
  if (vcount(t.mesh) !== nu * nv * nw) return m;
  const A = relM(ctx.s, t, o);
  const Ai = A.clone().invert();
  const disp = new Float32Array(nu * nv * nw * 3);
  for (let k = 0; k < nw; k++)
    for (let j = 0; j < nv; j++)
      for (let i = 0; i < nu; i++) {
        const id = i + j * nu + k * nu * nv;
        const r = latticeRest(res, i, j, k);
        for (let c = 0; c < 3; c++) disp[id * 3 + c] = t.mesh.v[id * 3 + c] - r[c];
      }
  const linear = L.interp === "linear";
  const axis = (x: number, n: number): [number[], number[]] => {
    if (n < 2) return [[0], [1]];
    const g = ((x + 1) / 2) * (n - 1);
    const i0 = Math.max(0, Math.min(n - 2, Math.floor(g)));
    const f = g - i0;
    if (linear) return [[i0, i0 + 1], [1 - f, f]];
    const w = bspline(Math.max(0, Math.min(1, f)));
    return [[i0 - 1, i0, i0 + 1, i0 + 2].map((q) => Math.max(0, Math.min(n - 1, q))), w];
  };
  const out = clone(m);
  const p = new THREE.Vector3();
  const strength = md.strength ?? 1;
  for (let vi = 0; vi < vcount(m); vi++) {
    p.fromArray(m.v, vi * 3).applyMatrix4(A);
    const [iu, wu] = axis(p.x, nu),
      [iv, wv] = axis(p.y, nv),
      [iw, ww] = axis(p.z, nw);
    let dx = 0,
      dy = 0,
      dz = 0;
    for (let c = 0; c < iw.length; c++)
      for (let b = 0; b < iv.length; b++)
        for (let a = 0; a < iu.length; a++) {
          const w = wu[a] * wv[b] * ww[c];
          if (!w) continue;
          const id = (iu[a] + iv[b] * nu + iw[c] * nu * nv) * 3;
          dx += disp[id] * w;
          dy += disp[id + 1] * w;
          dz += disp[id + 2] * w;
        }
    p.x += dx * strength;
    p.y += dy * strength;
    p.z += dz * strength;
    p.applyMatrix4(Ai);
    vset(out, vi, [p.x, p.y, p.z]);
  }
  return out;
}

// ------------------------------------------------------------ path (curve) deform

/** The path's points in order: the chain of loose edges from one end (or around, when it is closed). */
export function pathPoints(m: MeshData): { pts: V3[]; closed: boolean } | null {
  const es = m.e ?? [];
  if (!es.length) return null;
  const adj = new Map<number, number[]>();
  for (const [a, b] of es) {
    (adj.get(a) ?? adj.set(a, []).get(a)!).push(b);
    (adj.get(b) ?? adj.set(b, []).get(b)!).push(a);
  }
  let start = es[0][0];
  for (const [v, n] of adj)
    if (n.length === 1) {
      start = v;
      break;
    }
  const closed = [...adj.values()].every((n) => n.length === 2);
  const order = [start];
  const seen = new Set([start]);
  for (;;) {
    const nx = (adj.get(order[order.length - 1]) ?? []).find((x) => !seen.has(x));
    if (nx === undefined) break;
    seen.add(nx);
    order.push(nx);
  }
  return order.length > 1 ? { pts: order.map((i) => vget(m, i)), closed } : null;
}

/** A point and the direction along a path object's mesh at `t` (0 its start, 1 its end), in the path's space. */
export function pathFrame(m: MeshData, t: number): { p: THREE.Vector3; t: THREE.Vector3 } | null {
  const path = pathPoints(m);
  if (!path) return null;
  const curve = new THREE.CatmullRomCurve3(path.pts.map((p) => new THREE.Vector3(...p)), path.closed, "centripetal");
  const u = path.closed ? ((t % 1) + 1) % 1 : Math.max(0, Math.min(1, t));
  return { p: curve.getPointAt(u), t: curve.getTangentAt(u).normalize() };
}

interface PathSample {
  p: THREE.Vector3[];
  t: THREE.Vector3[];
  n: THREE.Vector3[];
  b: THREE.Vector3[];
  s: number[];
  length: number;
}

/** A smooth path (Catmull–Rom through the points) sampled with rotation-minimising frames. */
function samplePath(pts: V3[], closed: boolean, axis: 0 | 1 | 2): PathSample {
  const P = pts.map((p) => new THREE.Vector3(...p));
  const curve = new THREE.CatmullRomCurve3(P, closed, "centripetal");
  const n = Math.max(16, P.length * 16);
  const ps = curve.getSpacedPoints(n);
  const out: PathSample = { p: ps, t: [], n: [], b: [], s: [0], length: 0 };
  for (let i = 0; i < ps.length; i++) {
    const a = ps[Math.max(0, i - 1)],
      c = ps[Math.min(ps.length - 1, i + 1)];
    out.t.push(c.clone().sub(a).normalize());
    if (i) out.s.push(out.s[i - 1] + ps[i].distanceTo(ps[i - 1]));
  }
  out.length = out.s[out.s.length - 1];
  // the first frame: the object's next axis (cyclic after the deform axis) made square to the tangent
  const ax = [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)];
  const t0 = out.t[0];
  let n0 = ax[(axis + 1) % 3].clone();
  n0.addScaledVector(t0, -n0.dot(t0));
  if (n0.lengthSq() < 1e-8) n0 = ax[(axis + 2) % 3].clone().addScaledVector(t0, -ax[(axis + 2) % 3].dot(t0));
  n0.normalize();
  out.n.push(n0);
  out.b.push(t0.clone().cross(n0).normalize());
  const q = new THREE.Quaternion();
  for (let i = 1; i < ps.length; i++) {
    q.setFromUnitVectors(out.t[i - 1], out.t[i]);
    const ni = out.n[i - 1].clone().applyQuaternion(q);
    ni.addScaledVector(out.t[i], -ni.dot(out.t[i])).normalize();
    out.n.push(ni);
    out.b.push(out.t[i].clone().cross(ni).normalize());
  }
  return out;
}

function curveMod(m: MeshData, md: Extract<Modifier, { type: "curve" }>, o: Obj3, ctx: ModCtx): MeshData {
  const t = find(ctx.s, md.target);
  const path = t?.mesh ? pathPoints(t.mesh) : null;
  if (!t || !path || !ctx.s) return m;
  const S = samplePath(path.pts, path.closed, md.axis);
  if (S.length < 1e-6) return m;
  const A = relM(ctx.s, t, o);
  const Ai = A.clone().invert();
  const out = clone(m);
  const p = new THREE.Vector3(),
    r = new THREE.Vector3();
  const a = md.axis,
    b = (a + 1) % 3,
    c = (a + 2) % 3;
  const last = S.p.length - 1;
  for (let vi = 0; vi < vcount(m); vi++) {
    p.fromArray(m.v, vi * 3).applyMatrix4(A);
    const d = p.getComponent(a) + (md.offset ?? 0);
    const yb = p.getComponent(b),
      zc = p.getComponent(c);
    let base: THREE.Vector3, T: THREE.Vector3, N: THREE.Vector3, B: THREE.Vector3;
    let dd = path.closed ? ((d % S.length) + S.length) % S.length : d;
    if (dd <= 0 && !path.closed) {
      base = S.p[0].clone().addScaledVector(S.t[0], dd);
      [T, N, B] = [S.t[0], S.n[0], S.b[0]];
    } else if (dd >= S.length && !path.closed) {
      base = S.p[last].clone().addScaledVector(S.t[last], dd - S.length);
      [T, N, B] = [S.t[last], S.n[last], S.b[last]];
    } else {
      dd = Math.min(dd, S.length);
      let lo = 0,
        hi = last;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (S.s[mid] <= dd) lo = mid;
        else hi = mid;
      }
      const f = (dd - S.s[lo]) / Math.max(1e-9, S.s[hi] - S.s[lo]);
      base = S.p[lo].clone().lerp(S.p[hi], f);
      T = S.t[lo].clone().lerp(S.t[hi], f).normalize();
      N = S.n[lo].clone().lerp(S.n[hi], f).normalize();
      B = S.b[lo].clone().lerp(S.b[hi], f).normalize();
    }
    void T;
    r.copy(base).addScaledVector(N, yb).addScaledVector(B, zc).applyMatrix4(Ai);
    vset(out, vi, [r.x, r.y, r.z]);
  }
  return out;
}

// ------------------------------------------------------------ decimate (quadric edge collapse)

export function decimate(m: MeshData, ratio: number): MeshData {
  const r = Math.max(0.01, Math.min(1, ratio));
  if (r >= 0.999) return m;
  // triangles (fan) with their corner UVs
  const tris: number[] = [];
  const tuv: number[] = [];
  m.f.forEach((f, fi) => {
    for (let k = 1; k + 1 < f.length; k++) {
      tris.push(f[0], f[k], f[k + 1]);
      if (m.uv) {
        const u = m.uv[fi];
        tuv.push(u[0], u[1], u[k * 2], u[k * 2 + 1], u[(k + 1) * 2], u[(k + 1) * 2 + 1]);
      }
    }
  });
  const nv = vcount(m);
  const nt = tris.length / 3;
  const target = Math.max(2, Math.floor(nt * r));
  const P = Float64Array.from(m.v);
  const Q = new Float64Array(nv * 10);
  const alive = new Uint8Array(nt).fill(1);
  const vtris: Set<number>[] = Array.from({ length: nv }, () => new Set());
  for (let t = 0; t < nt; t++) for (let c = 0; c < 3; c++) vtris[tris[t * 3 + c]].add(t);
  const addQ = (v: number, a: number, b: number, c: number, d: number, w: number) => {
    const q = v * 10;
    Q[q] += w * a * a;
    Q[q + 1] += w * a * b;
    Q[q + 2] += w * a * c;
    Q[q + 3] += w * a * d;
    Q[q + 4] += w * b * b;
    Q[q + 5] += w * b * c;
    Q[q + 6] += w * b * d;
    Q[q + 7] += w * c * c;
    Q[q + 8] += w * c * d;
    Q[q + 9] += w * d * d;
  };
  const triN = (t: number): [number, number, number, number] => {
    const i = tris[t * 3] * 3,
      j = tris[t * 3 + 1] * 3,
      k = tris[t * 3 + 2] * 3;
    const ux = P[j] - P[i],
      uy = P[j + 1] - P[i + 1],
      uz = P[j + 2] - P[i + 2];
    const vx = P[k] - P[i],
      vy = P[k + 1] - P[i + 1],
      vz = P[k + 2] - P[i + 2];
    const nx = uy * vz - uz * vy,
      ny = uz * vx - ux * vz,
      nz = ux * vy - uy * vx;
    return [nx, ny, nz, Math.hypot(nx, ny, nz)];
  };
  for (let t = 0; t < nt; t++) {
    const [nx, ny, nz, l] = triN(t);
    if (l < 1e-20) continue;
    const a = nx / l,
      b = ny / l,
      c = nz / l;
    const v0 = tris[t * 3];
    const d = -(a * P[v0 * 3] + b * P[v0 * 3 + 1] + c * P[v0 * 3 + 2]);
    for (let q = 0; q < 3; q++) addQ(tris[t * 3 + q], a, b, c, d, l / 2);
  }
  // borders keep their shape: a steep plane along each open edge
  const ecount = new Map<number, number>();
  const ek = (a: number, b: number) => (a < b ? a * nv + b : b * nv + a);
  for (let t = 0; t < nt; t++)
    for (let q = 0; q < 3; q++) {
      const k = ek(tris[t * 3 + q], tris[t * 3 + ((q + 1) % 3)]);
      ecount.set(k, (ecount.get(k) ?? 0) + 1);
    }
  for (let t = 0; t < nt; t++) {
    const [nx, ny, nz, l] = triN(t);
    if (l < 1e-20) continue;
    for (let q = 0; q < 3; q++) {
      const a = tris[t * 3 + q],
        b = tris[t * 3 + ((q + 1) % 3)];
      if (ecount.get(ek(a, b)) !== 1) continue;
      const ex = P[b * 3] - P[a * 3],
        ey = P[b * 3 + 1] - P[a * 3 + 1],
        ez = P[b * 3 + 2] - P[a * 3 + 2];
      // plane through the edge, square to the triangle
      let px = ey * nz - ez * ny,
        py = ez * nx - ex * nz,
        pz = ex * ny - ey * nx;
      const pl = Math.hypot(px, py, pz) || 1;
      px /= pl;
      py /= pl;
      pz /= pl;
      const d = -(px * P[a * 3] + py * P[a * 3 + 1] + pz * P[a * 3 + 2]);
      const w = (ex * ex + ey * ey + ez * ez) * 10;
      addQ(a, px, py, pz, d, w);
      addQ(b, px, py, pz, d, w);
    }
  }
  const err = (q: Float64Array, x: number, y: number, z: number) =>
    q[0] * x * x + 2 * q[1] * x * y + 2 * q[2] * x * z + 2 * q[3] * x + q[4] * y * y + 2 * q[5] * y * z + 2 * q[6] * y + q[7] * z * z + 2 * q[8] * z + q[9];
  const tmpQ = new Float64Array(10);
  const best = (a: number, b: number): [number, number, number, number] => {
    for (let i = 0; i < 10; i++) tmpQ[i] = Q[a * 10 + i] + Q[b * 10 + i];
    const q = tmpQ;
    // solve the 3x3 system for the point of least error
    const A = [q[0], q[1], q[2], q[1], q[4], q[5], q[2], q[5], q[7]];
    const det = A[0] * (A[4] * A[8] - A[5] * A[7]) - A[1] * (A[3] * A[8] - A[5] * A[6]) + A[2] * (A[3] * A[7] - A[4] * A[6]);
    const cands: [number, number, number][] = [];
    if (Math.abs(det) > 1e-12) {
      const bx = -q[3],
        by = -q[6],
        bz = -q[8];
      const x = (bx * (A[4] * A[8] - A[5] * A[7]) - A[1] * (by * A[8] - A[5] * bz) + A[2] * (by * A[7] - A[4] * bz)) / det;
      const y = (A[0] * (by * A[8] - A[5] * bz) - bx * (A[3] * A[8] - A[5] * A[6]) + A[2] * (A[3] * bz - by * A[6])) / det;
      const z = (A[0] * (A[4] * bz - by * A[7]) - A[1] * (A[3] * bz - by * A[6]) + bx * (A[3] * A[7] - A[4] * A[6])) / det;
      // keep the point near the edge (a far solution is a sign of a nearly flat spot)
      const mx = (P[a * 3] + P[b * 3]) / 2,
        my = (P[a * 3 + 1] + P[b * 3 + 1]) / 2,
        mz = (P[a * 3 + 2] + P[b * 3 + 2]) / 2;
      const el = Math.hypot(P[a * 3] - P[b * 3], P[a * 3 + 1] - P[b * 3 + 1], P[a * 3 + 2] - P[b * 3 + 2]);
      if (Math.hypot(x - mx, y - my, z - mz) < el * 2) cands.push([x, y, z]);
    }
    cands.push([P[a * 3], P[a * 3 + 1], P[a * 3 + 2]], [P[b * 3], P[b * 3 + 1], P[b * 3 + 2]], [(P[a * 3] + P[b * 3]) / 2, (P[a * 3 + 1] + P[b * 3 + 1]) / 2, (P[a * 3 + 2] + P[b * 3 + 2]) / 2]);
    let bc = cands[0],
      be = Infinity;
    for (const c of cands) {
      const e = err(q, c[0], c[1], c[2]);
      if (e < be) (be = e), (bc = c);
    }
    return [bc[0], bc[1], bc[2], Math.max(0, be)];
  };
  // a heap of edges by cost (stale entries skipped by version)
  const ver = new Uint32Array(nv);
  type Ent = { c: number; a: number; b: number; va: number; vb: number };
  const heap: Ent[] = [];
  const push = (e: Ent) => {
    heap.push(e);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p].c <= heap[i].c) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const pop = (): Ent | undefined => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length && last) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1,
          r2 = l + 1;
        let s = i;
        if (l < heap.length && heap[l].c < heap[s].c) s = l;
        if (r2 < heap.length && heap[r2].c < heap[s].c) s = r2;
        if (s === i) break;
        [heap[s], heap[i]] = [heap[i], heap[s]];
        i = s;
      }
    }
    return top;
  };
  const pushEdge = (a: number, b: number) => push({ c: best(a, b)[3], a, b, va: ver[a], vb: ver[b] });
  for (const k of ecount.keys()) pushEdge(Math.floor(k / nv), k % nv);
  const vAlive = new Uint8Array(nv).fill(1);
  let live = nt;
  const nb = new Set<number>();
  while (live > target && heap.length) {
    const e = pop()!;
    const { a, b } = e;
    if (!vAlive[a] || !vAlive[b] || ver[a] !== e.va || ver[b] !== e.vb) continue;
    const [x, y, z] = best(a, b);
    // the triangles that would stay: none may flip
    let flips = false;
    for (const v of [a, b]) {
      for (const t of vtris[v]) {
        if (!alive[t]) continue;
        const c = [tris[t * 3], tris[t * 3 + 1], tris[t * 3 + 2]];
        if (c.includes(a) && c.includes(b)) continue;
        const [nx0, ny0, nz0] = triN(t);
        const save = [P[v * 3], P[v * 3 + 1], P[v * 3 + 2]];
        P[v * 3] = x;
        P[v * 3 + 1] = y;
        P[v * 3 + 2] = z;
        const [nx1, ny1, nz1, l1] = triN(t);
        P[v * 3] = save[0];
        P[v * 3 + 1] = save[1];
        P[v * 3 + 2] = save[2];
        if (l1 < 1e-20 || nx0 * nx1 + ny0 * ny1 + nz0 * nz1 <= 0) {
          flips = true;
          break;
        }
      }
      if (flips) break;
    }
    if (flips) continue;
    // collapse b into a
    P[a * 3] = x;
    P[a * 3 + 1] = y;
    P[a * 3 + 2] = z;
    for (let i = 0; i < 10; i++) Q[a * 10 + i] += Q[b * 10 + i];
    vAlive[b] = 0;
    for (const t of vtris[b]) {
      if (!alive[t]) continue;
      const c = [tris[t * 3], tris[t * 3 + 1], tris[t * 3 + 2]];
      if (c.includes(a)) {
        alive[t] = 0;
        live--;
        for (const v of c) vtris[v].delete(t);
        continue;
      }
      for (let q = 0; q < 3; q++) if (tris[t * 3 + q] === b) tris[t * 3 + q] = a;
      vtris[a].add(t);
    }
    vtris[b].clear();
    ver[a]++;
    nb.clear();
    for (const t of vtris[a]) for (let q = 0; q < 3; q++) if (tris[t * 3 + q] !== a) nb.add(tris[t * 3 + q]);
    for (const v of nb) {
      ver[v]++;
    }
    for (const v of nb) {
      pushEdge(a, v);
      for (const t of vtris[v]) for (let q = 0; q < 3; q++) {
        const w = tris[t * 3 + q];
        if (w !== v && w !== a) pushEdge(v, w);
      }
    }
  }
  // the result, renumbered
  const map = new Int32Array(nv).fill(-1);
  const out: MeshData = { v: [], f: [], uv: m.uv ? [] : undefined };
  const ws = m.w ? Object.keys(m.w) : [];
  if (ws.length) out.w = Object.fromEntries(ws.map((k) => [k, [] as number[]]));
  const vid = (v: number) => {
    if (map[v] < 0) {
      map[v] = out.v.length / 3;
      out.v.push(P[v * 3], P[v * 3 + 1], P[v * 3 + 2]);
      for (const k of ws) out.w![k].push(m.w![k][v] ?? 0);
    }
    return map[v];
  };
  for (let t = 0; t < nt; t++) {
    if (!alive[t]) continue;
    const c = [tris[t * 3], tris[t * 3 + 1], tris[t * 3 + 2]];
    if (new Set(c).size < 3) continue;
    out.f.push(c.map(vid));
    out.uv?.push(tuv.slice(t * 6, t * 6 + 6));
  }
  return out;
}

// ------------------------------------------------------------ voxel remesh (surface nets)

/** Rebuilds the surface as an even grid of quads (`size` is the voxel edge); `smooth` relaxes it onto the surface. */
export function remesh(m: MeshData, size: number, smooth: number): MeshData {
  if (!m.f.length) return m;
  const geo = toGeometry(m);
  const bvh = new MeshBVH(geo);
  geo.computeBoundingBox();
  const bb = geo.boundingBox!;
  const ext = bb.getSize(new THREE.Vector3());
  // at most 160 cells along the longest side
  const h = Math.max(size, Math.max(ext.x, ext.y, ext.z) / 160, 1e-4);
  const o = bb.min.clone().subScalar(h * 1.5);
  const N = [Math.ceil(ext.x / h) + 4, Math.ceil(ext.y / h) + 4, Math.ceil(ext.z / h) + 4];
  const [nx, ny, nz] = N;
  const id = (i: number, j: number, k: number) => i + nx * (j + ny * k);
  const votes = new Int8Array(nx * ny * nz);
  // edge crossings along each axis (fraction of the edge from the lower point; NaN: none)
  const cross = [new Float32Array(nx * ny * nz).fill(NaN), new Float32Array(nx * ny * nz).fill(NaN), new Float32Array(nx * ny * nz).fill(NaN)];
  const ray = new THREE.Ray();
  for (let a = 0; a < 3; a++) {
    const b = (a + 1) % 3,
      c = (a + 2) % 3;
    for (let jb = 0; jb < N[b]; jb++)
      for (let jc = 0; jc < N[c]; jc++) {
        const org = [0, 0, 0];
        org[a] = o.getComponent(a) - h;
        org[b] = o.getComponent(b) + jb * h;
        org[c] = o.getComponent(c) + jc * h;
        ray.origin.set(org[0], org[1], org[2]);
        ray.direction.set(a === 0 ? 1 : 0, a === 1 ? 1 : 0, a === 2 ? 1 : 0);
        const hits = bvh.raycast(ray, THREE.DoubleSide).map((x) => x.distance - h).sort((p, q) => p - q);
        // drop hits at the same spot (a ray through an edge hits both triangles)
        const ts: number[] = [];
        for (const t of hits) if (!ts.length || t - ts[ts.length - 1] > h * 1e-4) ts.push(t);
        let hi = 0;
        for (let i = 0; i < N[a]; i++) {
          const x = i * h;
          while (hi < ts.length && ts[hi] < x) hi++;
          const inside = hi % 2 === 1;
          const ii = [0, 0, 0];
          ii[a] = i;
          ii[b] = jb;
          ii[c] = jc;
          const cell = id(ii[0], ii[1], ii[2]);
          votes[cell] += inside ? 1 : -1;
          if (hi < ts.length && ts[hi] < x + h && i + 1 < N[a]) cross[a][cell] = (ts[hi] - x) / h;
        }
      }
  }
  const inside = (i: number, j: number, k: number) => votes[id(i, j, k)] > 0;
  // a vertex in each cell the surface passes through: the average of its edge crossings
  const vIndex = new Int32Array(nx * ny * nz).fill(-1);
  const verts: number[] = [];
  const corner = (i: number, j: number, k: number, a: number) => {
    const f = cross[a][id(i, j, k)];
    return Number.isNaN(f) ? 0.5 : f;
  };
  for (let k = 0; k + 1 < nz; k++)
    for (let j = 0; j + 1 < ny; j++)
      for (let i = 0; i + 1 < nx; i++) {
        let sx = 0,
          sy = 0,
          sz = 0,
          cnt = 0;
        const s0 = inside(i, j, k);
        let mixed = false;
        for (let q = 1; q < 8 && !mixed; q++) if (inside(i + (q & 1), j + ((q >> 1) & 1), k + ((q >> 2) & 1)) !== s0) mixed = true;
        if (!mixed) continue;
        // the 12 edges
        for (let u = 0; u < 2; u++)
          for (let v = 0; v < 2; v++) {
            // x edges
            if (inside(i, j + u, k + v) !== inside(i + 1, j + u, k + v)) (sx += corner(i, j + u, k + v, 0)), (sy += u), (sz += v), cnt++;
            if (inside(i + u, j, k + v) !== inside(i + u, j + 1, k + v)) (sx += u), (sy += corner(i + u, j, k + v, 1)), (sz += v), cnt++;
            if (inside(i + u, j + v, k) !== inside(i + u, j + v, k + 1)) (sx += u), (sy += v), (sz += corner(i + u, j + v, k, 2)), cnt++;
          }
        if (!cnt) continue;
        vIndex[id(i, j, k)] = verts.length / 3;
        verts.push(o.x + (i + sx / cnt) * h, o.y + (j + sy / cnt) * h, o.z + (k + sz / cnt) * h);
      }
  // a quad across each grid edge the surface crosses
  const faces: number[][] = [];
  const cellV = (i: number, j: number, k: number) => (i < 0 || j < 0 || k < 0 || i >= nx - 1 || j >= ny - 1 || k >= nz - 1 ? -1 : vIndex[id(i, j, k)]);
  for (let k = 0; k < nz; k++)
    for (let j = 0; j < ny; j++)
      for (let i = 0; i < nx; i++) {
        const s0 = inside(i, j, k);
        for (let a = 0; a < 3; a++) {
          const d = [0, 0, 0];
          d[a] = 1;
          if (i + d[0] >= nx || j + d[1] >= ny || k + d[2] >= nz) continue;
          if (inside(i + d[0], j + d[1], k + d[2]) === s0) continue;
          const b = (a + 1) % 3,
            c = (a + 2) % 3;
          const at = (ub: number, uc: number) => {
            const p = [i, j, k];
            p[b] -= ub;
            p[c] -= uc;
            return cellV(p[0], p[1], p[2]);
          };
          const q = [at(1, 1), at(0, 1), at(0, 0), at(1, 0)];
          if (q.some((x) => x < 0)) continue;
          faces.push(s0 ? q : q.slice().reverse());
        }
      }
  let out: MeshData = { v: verts, f: faces };
  // relax and settle back onto the original surface
  if (smooth > 0 && verts.length) {
    const vf = vertFaces(out);
    const nbrs: number[][] = vf.map(() => []);
    for (const [x, y] of edges(out)) nbrs[x].push(y), nbrs[y].push(x);
    const hit = { point: new THREE.Vector3(), distance: 0, faceIndex: 0 };
    const p = new THREE.Vector3();
    for (let it = 0; it < Math.min(20, Math.round(smooth)); it++) {
      const nvp = out.v.slice();
      for (let vi = 0; vi < nbrs.length; vi++) {
        const n = nbrs[vi];
        if (!n.length) continue;
        let x = 0,
          y = 0,
          z = 0;
        for (const w of n) (x += out.v[w * 3]), (y += out.v[w * 3 + 1]), (z += out.v[w * 3 + 2]);
        p.set((out.v[vi * 3] + x / n.length) / 2, (out.v[vi * 3 + 1] + y / n.length) / 2, (out.v[vi * 3 + 2] + z / n.length) / 2);
        if (bvh.closestPointToPoint(p, hit)) p.copy(hit.point);
        nvp[vi * 3] = p.x;
        nvp[vi * 3 + 1] = p.y;
        nvp[vi * 3 + 2] = p.z;
      }
      out = { v: nvp, f: out.f };
    }
  }
  mergeByDistance(out, h * 1e-3);
  if (m.uv) transferUvs(out, geo, bvh);
  geo.dispose();
  return out;
}

/** Gives a rebuilt surface the UVs of the one it was built from, so the picture painted on it stays in place. Each corner
 * takes the UV of the closest point on the old surface; a corner whose closest point is on another UV island than the
 * middle of its polygon (across a seam) is extended from the middle's triangle instead, so no polygon spans two islands. */
export function transferUvs(out: MeshData, geo: THREE.BufferGeometry, bvh: MeshBVH) {
  const pos = geo.attributes.position,
    uv = geo.attributes.uv;
  const idx = geo.index;
  const nt = (idx ? idx.count : pos.count) / 3;
  const vi = (t: number, c: number) => (idx ? idx.getX(t * 3 + c) : t * 3 + c);
  // UV islands: triangles sharing an edge with the same position and UV at both ends
  const parent = Int32Array.from({ length: nt }, (_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) x = parent[x] = parent[parent[x]];
    return x;
  };
  const q = (x: number) => Math.round(x * 1e5);
  const key = (i: number) => `${q(pos.getX(i))},${q(pos.getY(i))},${q(pos.getZ(i))},${q(uv.getX(i))},${q(uv.getY(i))}`;
  const ids = new Map<string, number>();
  const cid = (i: number) => {
    const k = key(i);
    let n = ids.get(k);
    if (n === undefined) ids.set(k, (n = ids.size));
    return n;
  };
  const firstTri = new Map<string, number>();
  for (let t = 0; t < nt; t++) {
    const c = [cid(vi(t, 0)), cid(vi(t, 1)), cid(vi(t, 2))];
    for (let e = 0; e < 3; e++) {
      const a = c[e],
        b = c[(e + 1) % 3];
      const ek = a < b ? `${a}_${b}` : `${b}_${a}`;
      const o = firstTri.get(ek);
      if (o === undefined) firstTri.set(ek, t);
      else parent[find(o)] = find(t);
    }
  }
  const tri = new THREE.Triangle();
  const bc = new THREE.Vector3();
  const hit = { point: new THREE.Vector3(), distance: 0, faceIndex: 0 };
  const p = new THREE.Vector3();
  const uvAt = (t: number, at: THREE.Vector3): [number, number] => {
    const a = vi(t, 0),
      b = vi(t, 1),
      c = vi(t, 2);
    tri.set(new THREE.Vector3().fromBufferAttribute(pos, a), new THREE.Vector3().fromBufferAttribute(pos, b), new THREE.Vector3().fromBufferAttribute(pos, c));
    if (!tri.getBarycoord(at, bc)) bc.set(1 / 3, 1 / 3, 1 / 3);
    return [bc.x * uv.getX(a) + bc.y * uv.getX(b) + bc.z * uv.getX(c), bc.x * uv.getY(a) + bc.y * uv.getY(b) + bc.z * uv.getY(c)];
  };
  out.uv = out.f.map((f) => {
    p.set(0, 0, 0);
    for (const v of f) p.x += out.v[v * 3], p.y += out.v[v * 3 + 1], p.z += out.v[v * 3 + 2];
    p.divideScalar(f.length);
    if (!bvh.closestPointToPoint(p, hit)) return f.flatMap(() => [0, 0]);
    const t0 = hit.faceIndex,
      isl = find(t0);
    return f.flatMap((v) => {
      p.set(out.v[v * 3], out.v[v * 3 + 1], out.v[v * 3 + 2]);
      if (bvh.closestPointToPoint(p, hit) && find(hit.faceIndex) === isl) return uvAt(hit.faceIndex, hit.point);
      return uvAt(t0, p);
    });
  });
  // seams follow the UV islands: edges where neighbouring polygons disagree on the UV
  const seen = new Map<string, [number, number, number, number]>();
  const seam: [number, number][] = [];
  out.f.forEach((f, fi) =>
    f.forEach((a, c) => {
      const d = (c + 1) % f.length,
        b = f[d];
      const u = out.uv![fi];
      const ek = a < b ? `${a}_${b}` : `${b}_${a}`;
      const mine: [number, number, number, number] = a < b ? [u[c * 2], u[c * 2 + 1], u[d * 2], u[d * 2 + 1]] : [u[d * 2], u[d * 2 + 1], u[c * 2], u[c * 2 + 1]];
      const o = seen.get(ek);
      if (!o) return void seen.set(ek, mine);
      if (o.some((x, i) => Math.abs(x - mine[i]) > 1e-4)) seam.push(a < b ? [a, b] : [b, a]);
    }),
  );
  if (seam.length) out.seam = seam;
}

// ------------------------------------------------------------ displace

let perm: Uint8Array | null = null;
let permSeed = -1;
function permFor(seed: number) {
  if (perm && permSeed === seed) return perm;
  const p = new Uint8Array(512);
  const a = Array.from({ length: 256 }, (_, i) => i);
  let s = (seed * 2654435761) >>> 0 || 1;
  for (let i = 255; i > 0; i--) {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    const j = s % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  for (let i = 0; i < 512; i++) p[i] = a[i & 255];
  perm = p;
  permSeed = seed;
  return p;
}
const fade = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);
function grad(h: number, x: number, y: number, z: number) {
  const u = h < 8 ? x : y,
    v = h < 4 ? y : h === 12 || h === 14 ? x : z;
  return ((h & 1) === 0 ? u : -u) + ((h & 2) === 0 ? v : -v);
}
/** Classic 3D gradient noise, about -1…1. */
export function noise3(x: number, y: number, z: number, seed = 0): number {
  const p = permFor(seed);
  const X = Math.floor(x) & 255,
    Y = Math.floor(y) & 255,
    Z = Math.floor(z) & 255;
  x -= Math.floor(x);
  y -= Math.floor(y);
  z -= Math.floor(z);
  const u = fade(x),
    v = fade(y),
    w = fade(z);
  const A = p[X] + Y,
    AA = p[A] + Z,
    AB = p[A + 1] + Z,
    B = p[X + 1] + Y,
    BA = p[B] + Z,
    BB = p[B + 1] + Z;
  const l = (a: number, b: number, t: number) => a + (b - a) * t;
  return l(
    l(l(grad(p[AA] & 15, x, y, z), grad(p[BA] & 15, x - 1, y, z), u), l(grad(p[AB] & 15, x, y - 1, z), grad(p[BB] & 15, x - 1, y - 1, z), u), v),
    l(l(grad(p[AA + 1] & 15, x, y, z - 1), grad(p[BA + 1] & 15, x - 1, y, z - 1), u), l(grad(p[AB + 1] & 15, x, y - 1, z - 1), grad(p[BB + 1] & 15, x - 1, y - 1, z - 1), u), v),
    w,
  );
}
/** Layered noise, 0…1. */
export function fbm(x: number, y: number, z: number, detail: number, seed: number): number {
  let s = 0,
    amp = 0.5,
    tot = 0,
    f = 1;
  for (let i = 0; i < Math.max(1, Math.min(8, Math.round(detail))); i++) {
    s += noise3(x * f, y * f, z * f, seed) * amp;
    tot += amp;
    amp *= 0.5;
    f *= 2;
  }
  return 0.5 + (s / tot) * 0.75;
}

// pictures for displacement, decoded to pixels once
const pictures = new Map<string, ImageData>();
const picLoading = new Set<string>();
const picListeners = new Set<() => void>();
/** Called when a picture a modifier waits for has loaded (the editor rebuilds the meshes). */
export const onModPicture = (f: () => void) => picListeners.add(f);
let picUrl: (src: string) => string = (s) => s;
export const setPictureUrl = (f: (src: string) => string) => (picUrl = f);

function picture(src: string): ImageData | null {
  const p = pictures.get(src);
  if (p) return p;
  if (!picLoading.has(src) && typeof Image !== "undefined") {
    picLoading.add(src);
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      const c = document.createElement("canvas");
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const g = c.getContext("2d", { willReadFrequently: true })!;
      g.drawImage(img, 0, 0);
      pictures.set(src, g.getImageData(0, 0, c.width, c.height));
      picLoading.delete(src);
      picListeners.forEach((f) => f());
    };
    img.onerror = () => picLoading.delete(src);
    img.src = picUrl(src);
  }
  return null;
}
function samplePic(p: ImageData, u: number, v: number): number {
  u -= Math.floor(u);
  v -= Math.floor(v);
  const x = u * (p.width - 1),
    y = (1 - v) * (p.height - 1);
  const x0 = Math.floor(x),
    y0 = Math.floor(y),
    x1 = Math.min(p.width - 1, x0 + 1),
    y1 = Math.min(p.height - 1, y0 + 1);
  const fx = x - x0,
    fy = y - y0;
  const L = (px: number, py: number) => {
    const i = (py * p.width + px) * 4;
    return (0.2126 * p.data[i] + 0.7152 * p.data[i + 1] + 0.0722 * p.data[i + 2]) / 255;
  };
  return (L(x0, y0) * (1 - fx) + L(x1, y0) * fx) * (1 - fy) + (L(x0, y1) * (1 - fx) + L(x1, y1) * fx) * fy;
}

/** The material's node graph run at every vertex (set by bake.ts, which has the GPU side). Brightness 0…1 per vertex. */
export type NodeSampler = (o: Obj3, pos: Float32Array, nrm: Float32Array, uv: Float32Array, box: THREE.Box3) => Float32Array | null;
let nodeSampler: NodeSampler | null = null;
/** Sets how the material's nodes are read for displacement; gives back the one there was. */
export function setNodeSampler(f: NodeSampler | null): NodeSampler | null {
  const was = nodeSampler;
  nodeSampler = f;
  return was;
}

function displaceMod(m: MeshData, md: Extract<Modifier, { type: "displace" }>, o: Obj3): MeshData {
  const n = vcount(m);
  if (!n) return m;
  const vn = vertexNormals(m);
  const uvs = vertexUvs(m);
  let vals: Float32Array | null = null;
  if (md.tex === "image") {
    const pic = md.image ? picture(md.image) : null;
    if (!pic || !uvs) return m;
    vals = new Float32Array(n);
    for (let i = 0; i < n; i++) vals[i] = samplePic(pic, uvs[i * 2] * md.scale, uvs[i * 2 + 1] * md.scale);
  } else if (md.tex === "nodes") {
    if (!nodeSampler || !o.mat?.nodes) return m;
    const box = new THREE.Box3().setFromArray(m.v);
    vals = nodeSampler(o, Float32Array.from(m.v), vn, uvs ?? new Float32Array(n * 2), box);
    if (!vals) return m;
  } else {
    vals = new Float32Array(n);
    const sc = 1 / Math.max(1e-4, md.scale);
    for (let i = 0; i < n; i++) vals[i] = fbm(m.v[i * 3] * sc + 31.7, m.v[i * 3 + 1] * sc + 11.3, m.v[i * 3 + 2] * sc + 5.1, md.detail, md.seed);
  }
  const out = clone(m);
  const dir: V3 | null = md.dir === "x" ? [1, 0, 0] : md.dir === "y" ? [0, 1, 0] : md.dir === "z" ? [0, 0, 1] : null;
  for (let i = 0; i < n; i++) {
    const d = (vals[i] - md.mid) * md.strength;
    const k: V3 = dir ?? [vn[i * 3], vn[i * 3 + 1], vn[i * 3 + 2]];
    vset(out, i, vec.add(vget(m, i), vec.mul(k, d)));
  }
  return out;
}

// ------------------------------------------------------------ the stack

/** Runs one of the modifiers defined here (the others return the mesh unchanged). */
export function runMod(m: MeshData, md: Modifier, o: Obj3, ctx: ModCtx, stack: Set<string>): MeshData {
  switch (md.type) {
    case "boolean":
      return booleanMod(m, md, o, ctx, stack);
    case "shrinkwrap":
      return shrinkwrapMod(m, md, o, ctx, stack);
    case "lattice":
      return latticeMod(m, md, o, ctx);
    case "curve":
      return curveMod(m, md, o, ctx);
    case "decimate":
      return decimate(m, md.ratio);
    case "remesh":
      return md.mode === "quad" ? quadRemesh(m, md.faces ?? 2000, md.smooth) : remesh(m, md.size, md.smooth);
    case "displace":
      return displaceMod(m, md, o);
    case "ocean":
      return oceanMesh(m, md, ctx.s ? ctx.s.frame / Math.max(1, ctx.s.fps) : 0);
    case "bevel":
      return bevelMod(m, md);
    case "screw":
      return screwMod(m, md);
    case "skin":
      return skinMod(m, md);
    case "wireframe":
      return wireframeMod(m, md);
    case "weld":
      return weldMod(m, md);
    case "smooth":
      return smoothMod(m, md);
    case "hook":
      return hookMod(m, md, o, ctx.s);
    case "wave":
      return waveMod(m, md, ctx.s ? ctx.s.frame / Math.max(1, ctx.s.fps) : 0);
    case "cast":
      return castMod(m, md);
    default:
      return m;
  }
}
