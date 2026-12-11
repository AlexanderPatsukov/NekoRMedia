// Particle systems: particles thrown from a mesh's surface (or its vertices, or its inside) over a range of frames,
// pulled by gravity and the force fields, slowed by drag and bouncing off collision meshes; and hair strands grown
// along the surface normals. Particle motion is simulated forward and cached per frame like the rigid bodies.
import * as THREE from "three";
import { MeshBVH } from "three-mesh-bvh";
import { faceNormal, vcount, vget, type MeshData, type V3 } from "./mesh";
import { defaultPhysics, finalMesh, type Obj3, type ParticleSet, type Scene3 } from "./model";
import { fieldAccel, fieldsAt, moves, worldAt } from "./sim";

/** A seeded random number stream (mulberry32). */
export function rng(seed: number) {
  let a = seed >>> 0 || 1;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const randDir = (r: () => number, out: THREE.Vector3) => {
  const z = r() * 2 - 1,
    a = r() * Math.PI * 2,
    s = Math.sqrt(1 - z * z);
  return out.set(s * Math.cos(a), s * Math.sin(a), z);
};

// ------------------------------------------------------------ places on the mesh

/** Triangles with their areas summed up, to pick points evenly over the surface. */
function surface(m: MeshData) {
  const tri: number[] = [];
  const nrm: V3[] = [];
  const cdf: number[] = [];
  let total = 0;
  for (const f of m.f) {
    const n = faceNormal(m, f);
    for (let k = 1; k + 1 < f.length; k++) {
      const a = vget(m, f[0]),
        b = vget(m, f[k]),
        c = vget(m, f[k + 1]);
      const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]],
        ac = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
      const cr = [ab[1] * ac[2] - ab[2] * ac[1], ab[2] * ac[0] - ab[0] * ac[2], ab[0] * ac[1] - ab[1] * ac[0]];
      total += Math.hypot(cr[0], cr[1], cr[2]) / 2;
      tri.push(f[0], f[k], f[k + 1]);
      nrm.push(n);
      cdf.push(total);
    }
  }
  return { tri, nrm, cdf, total };
}

/** Vertex normals (the average of the polygons around each vertex). */
function vertNormals(m: MeshData): V3[] {
  const out: V3[] = Array.from({ length: vcount(m) }, () => [0, 0, 0] as V3);
  for (const f of m.f) {
    const n = faceNormal(m, f);
    for (const v of f) for (let c = 0; c < 3; c++) out[v][c] += n[c];
  }
  return out.map((n) => {
    const l = Math.hypot(n[0], n[1], n[2]) || 1;
    return [n[0] / l, n[1] / l, n[2] / l] as V3;
  });
}

export function bvhOf(m: MeshData): MeshBVH {
  const pos = new Float32Array(m.v);
  const idx: number[] = [];
  for (const f of m.f) for (let k = 1; k + 1 < f.length; k++) idx.push(f[0], f[k], f[k + 1]);
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  g.setIndex(idx);
  return new MeshBVH(g);
}

/** Points (local) and their normals where the particles or hairs start. */
function seeds(m: MeshData, ps: ParticleSet, n: number, r: () => number): { p: V3; n: V3 }[] {
  const out: { p: V3; n: V3 }[] = [];
  if (!m.f.length || !vcount(m)) return out;
  if (ps.from === "verts") {
    const vn = vertNormals(m);
    for (let i = 0; i < n; i++) {
      const v = Math.min(vcount(m) - 1, Math.floor(r() * vcount(m)));
      out.push({ p: vget(m, v), n: vn[v] });
    }
    return out;
  }
  if (ps.from === "volume") {
    const bvh = bvhOf(m);
    const box = new THREE.Box3();
    bvh.getBoundingBox(box);
    const ray = new THREE.Ray(new THREE.Vector3(), new THREE.Vector3(1, 0.0137, 0.0071).normalize());
    for (let i = 0; i < n; i++) {
      let p: V3 | null = null;
      for (let tries = 0; tries < 40 && !p; tries++) {
        ray.origin.set(box.min.x + r() * (box.max.x - box.min.x), box.min.y + r() * (box.max.y - box.min.y), box.min.z + r() * (box.max.z - box.min.z));
        // inside when a ray out of it crosses the surface an odd number of times
        if (bvh.raycast(ray, THREE.DoubleSide).length % 2 === 1) p = [ray.origin.x, ray.origin.y, ray.origin.z];
      }
      const d = randDir(r, new THREE.Vector3());
      out.push({ p: p ?? vget(m, 0), n: [d.x, d.y, d.z] });
    }
    return out;
  }
  const s = surface(m);
  for (let i = 0; i < n; i++) {
    const x = r() * s.total;
    let lo = 0,
      hi = s.cdf.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (s.cdf[mid] < x) lo = mid + 1;
      else hi = mid;
    }
    let u = r(),
      v = r();
    if (u + v > 1) (u = 1 - u), (v = 1 - v);
    const a = vget(m, s.tri[lo * 3]),
      b = vget(m, s.tri[lo * 3 + 1]),
      c = vget(m, s.tri[lo * 3 + 2]);
    out.push({ p: [a[0] + (b[0] - a[0]) * u + (c[0] - a[0]) * v, a[1] + (b[1] - a[1]) * u + (c[1] - a[1]) * v, a[2] + (b[2] - a[2]) * u + (c[2] - a[2]) * v], n: s.nrm[lo] });
  }
  return out;
}

// ------------------------------------------------------------ the simulation

interface Collider {
  o: Obj3;
  bvh: MeshBVH;
  /** world → collider space and back, at the frame they were last set for */
  inv: THREE.Matrix4;
  w: THREE.Matrix4;
  moving: boolean;
}

interface PCache {
  key: string;
  f0: number;
  n: number;
  /** per particle: where (local), its normal, birth frame, life (frames), size, random spin */
  home: { p: V3; n: V3 }[];
  birth: Float32Array;
  life: Float32Array;
  size: Float32Array;
  spinAxis: Float32Array;
  spin0: Float32Array;
  rdir: Float32Array;
  /** the live state */
  pos: Float32Array;
  vel: Float32Array;
  state: Uint8Array; // 0 not born, 1 alive, 2 dead
  colliders: Collider[];
  /** per frame from f0: positions and ages (age < 0: not there) */
  frames: { pos: Float32Array; age: Float32Array }[];
}

const caches = new Map<string, PCache>();

function pKey(s: Scene3, o: Obj3, ps: ParticleSet): string {
  const deps: unknown[] = [ps, o.rev, o.mods, s.fps, s.start, s.physics ?? defaultPhysics()];
  for (let p: Obj3 | undefined = o; p; p = s.objs.find((x) => x.id === p!.parent)) deps.push(p.id, p.pos, p.rot, p.scl, p.body?.type === "active" ? p.body : null, s.tracks.filter((t) => t.obj === p!.id));
  for (const c of s.objs) {
    if (c.collision && c.mesh) deps.push(c.id, c.collision, c.rev, c.mods, moves(s, c) ? s.tracks.filter((t) => t.obj === c.id) : [c.pos, c.rot, c.scl]);
    if (c.field) deps.push(c.id, c.field, c.visible, c.pos, c.rot, s.tracks.filter((t) => t.obj === c.id));
  }
  return JSON.stringify(deps);
}

function makeCache(s: Scene3, o: Obj3, ps: ParticleSet, key: string): PCache {
  const n = Math.max(0, Math.min(200000, Math.round(ps.count)));
  const r = rng(ps.seed * 7919 + 17);
  const m = finalMesh(o, false, false, null, s) ?? { v: [], f: [] };
  const home = seeds(m, ps, n, r);
  const birth = new Float32Array(n),
    life = new Float32Array(n),
    size = new Float32Array(n),
    spinAxis = new Float32Array(n * 3),
    spin0 = new Float32Array(n * 4),
    rdir = new Float32Array(n * 3);
  const span = Math.max(0, ps.end - ps.start);
  const d = new THREE.Vector3();
  const q = new THREE.Quaternion();
  for (let i = 0; i < n; i++) {
    birth[i] = ps.start + (span * (i + r())) / Math.max(1, n);
    life[i] = Math.max(1, ps.life * (1 - ps.lifeRand * r()));
    size[i] = ps.size * (1 - ps.sizeRand * r());
    randDir(r, d).toArray(spinAxis, i * 3);
    q.setFromAxisAngle(randDir(r, d), r() * Math.PI * 2).toArray(spin0, i * 4);
    randDir(r, d).toArray(rdir, i * 3);
  }
  const colliders: Collider[] = [];
  for (const c of s.objs) {
    if (!c.collision || !c.mesh) continue;
    const cm = finalMesh(c, false, false, null, s);
    if (!cm || !cm.f.length) continue;
    const w = worldAt(s, c, ps.start);
    colliders.push({ o: c, bvh: bvhOf(cm), w, inv: w.clone().invert(), moving: moves(s, c) });
  }
  const f0 = Math.min(s.start, Math.floor(ps.start));
  return {
    key,
    f0,
    n,
    home,
    birth,
    life,
    size,
    spinAxis,
    spin0,
    rdir,
    pos: new Float32Array(n * 3),
    vel: new Float32Array(n * 3),
    state: new Uint8Array(n),
    colliders,
    frames: [{ pos: new Float32Array(n * 3), age: new Float32Array(n).fill(-1) }],
  };
}

const ray = new THREE.Ray();
const tmp = new THREE.Vector3();

/** Moves particle i from p by its velocity over h seconds, bouncing off the colliders. */
function moveOne(c: PCache, i: number, h: number) {
  const p = new THREE.Vector3().fromArray(c.pos, i * 3);
  const v = new THREE.Vector3().fromArray(c.vel, i * 3);
  const step = v.length() * h;
  if (step > 0 && c.colliders.length) {
    let best: { d: number; point: THREE.Vector3; n: THREE.Vector3; col: Collider } | null = null;
    for (const col of c.colliders) {
      // the ray in the collider's own space (distances scale with it)
      const a = p.clone().applyMatrix4(col.inv);
      const b = p.clone().addScaledVector(v, h).applyMatrix4(col.inv);
      const dir = b.clone().sub(a);
      const len = dir.length();
      if (len < 1e-12) continue;
      ray.origin.copy(a);
      ray.direction.copy(dir).divideScalar(len);
      const hit = col.bvh.raycastFirst(ray, THREE.DoubleSide, 0, len);
      if (!hit) continue;
      const frac = hit.distance / len;
      if (!best || frac < best.d) {
        const wp = hit.point.clone().applyMatrix4(col.w);
        const wn = (hit.face?.normal ?? new THREE.Vector3(0, 1, 0)).clone().transformDirection(col.w);
        best = { d: frac, point: wp, n: wn, col };
      }
    }
    if (best) {
      const cd = best.col.o.collision!;
      if (cd.kill) {
        c.state[i] = 2;
        return;
      }
      const nrm = best.n;
      if (nrm.dot(v) > 0) nrm.negate();
      const vn = v.dot(nrm);
      // bounce back along the normal, slide (with friction) along the surface
      const tang = v.clone().addScaledVector(nrm, -vn).multiplyScalar(1 - cd.friction);
      v.copy(tang).addScaledVector(nrm, -vn * cd.bounce);
      p.copy(best.point).addScaledVector(nrm, 1e-4);
      p.toArray(c.pos, i * 3);
      v.toArray(c.vel, i * 3);
      return;
    }
  }
  p.addScaledVector(v, h).toArray(c.pos, i * 3);
}

function stepFrame(c: PCache, s: Scene3, o: Obj3, ps: ParticleSet) {
  const sub = Math.max(1, (s.physics ?? defaultPhysics()).substeps);
  const g = (s.physics ?? defaultPhysics()).gravity;
  const fps = s.fps;
  const f0 = c.f0 + c.frames.length - 1;
  const h = 1 / (fps * sub);
  const hasFields = s.objs.some((x) => x.field);
  const acc = new THREE.Vector3();
  const pv = new THREE.Vector3(),
    vv = new THREE.Vector3();
  // an emitter that stays put has one matrix
  const still = moves(s, o) ? null : worldAt(s, o, f0);
  for (let k = 1; k <= sub; k++) {
    const ta = f0 + (k - 1) / sub,
      tb = f0 + k / sub;
    for (const col of c.colliders)
      if (col.moving) {
        col.w = worldAt(s, col.o, tb);
        col.inv = col.w.clone().invert();
      }
    const fields = hasFields ? fieldsAt(s, tb) : [];
    // births in this step
    for (let i = 0; i < c.n; i++) {
      if (c.state[i] !== 0 || c.birth[i] > tb) continue;
      const bt = Math.max(ta, c.birth[i]);
      const w = still ?? worldAt(s, o, bt);
      const hm = c.home[i];
      const p = new THREE.Vector3(...hm.p).applyMatrix4(w);
      const nrm = new THREE.Vector3(...hm.n).transformDirection(w);
      const v = nrm.multiplyScalar(ps.normal).addScaledVector(tmp.fromArray(c.rdir, i * 3), ps.rand).add(new THREE.Vector3(...ps.vel));
      if (ps.inherit && !still) {
        const dt = 0.25;
        const before = new THREE.Vector3(...hm.p).applyMatrix4(worldAt(s, o, bt - dt));
        const after = new THREE.Vector3(...hm.p).applyMatrix4(worldAt(s, o, bt + dt));
        v.addScaledVector(after.sub(before).multiplyScalar(fps / (2 * dt)), ps.inherit);
      }
      p.toArray(c.pos, i * 3);
      v.toArray(c.vel, i * 3);
      c.state[i] = 1;
      // the rest of this step after its birth
      const rest = ((tb - bt) / (tb - ta)) * h;
      if (rest > 0) moveOne(c, i, rest);
    }
    for (let i = 0; i < c.n; i++) {
      if (c.state[i] !== 1) continue;
      if (tb - c.birth[i] > c.life[i]) {
        c.state[i] = 2;
        continue;
      }
      if (c.birth[i] > ta) continue; // born in this step: already moved
      pv.fromArray(c.pos, i * 3);
      vv.fromArray(c.vel, i * 3);
      acc.set(g[0] * ps.gravity, g[1] * ps.gravity, g[2] * ps.gravity);
      if (fields.length) fieldAccel(fields, pv, vv, tb / fps, acc);
      vv.addScaledVector(acc, h);
      if (ps.drag) vv.multiplyScalar(Math.max(0, 1 - ps.drag * h));
      vv.toArray(c.vel, i * 3);
      moveOne(c, i, h);
    }
  }
  const fr = { pos: new Float32Array(c.pos), age: new Float32Array(c.n) };
  const f1 = f0 + 1;
  for (let i = 0; i < c.n; i++) fr.age[i] = c.state[i] === 1 ? f1 - c.birth[i] : -1;
  c.frames.push(fr);
}

/** The particles of one system at frame f: their world positions, rotations and sizes (only those alive). */
export interface PFrame {
  n: number;
  pos: Float32Array;
  quat: Float32Array;
  size: Float32Array;
}

const MAX_FRAMES = 20000;

export function particlesAt(s: Scene3, o: Obj3, ps: ParticleSet, f: number): PFrame {
  const id = `${o.id}/${ps.id}`;
  const key = pKey(s, o, ps);
  let c = caches.get(id);
  if (!c || c.key !== key) {
    c = makeCache(s, o, ps, key);
    caches.set(id, c);
  }
  const k = Math.max(0, Math.min(MAX_FRAMES, Math.round(f) - c.f0));
  while (c.frames.length <= k) stepFrame(c, s, o, ps);
  const fr = c.frames[k];
  const prev = k > 0 ? c.frames[k - 1] : null;
  let n = 0;
  for (let i = 0; i < c.n; i++) if (fr.age[i] >= 0) n++;
  const out: PFrame = { n, pos: new Float32Array(n * 3), quat: new Float32Array(n * 4), size: new Float32Array(n) };
  const q = new THREE.Quaternion(),
    q2 = new THREE.Quaternion(),
    ax = new THREE.Vector3(),
    dv = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0);
  let j = 0;
  for (let i = 0; i < c.n; i++) {
    const age = fr.age[i];
    if (age < 0) continue;
    out.pos.set(fr.pos.subarray(i * 3, i * 3 + 3), j * 3);
    out.size[j] = c.size[i];
    if (ps.align && prev && prev.age[i] >= 0) {
      dv.set(fr.pos[i * 3] - prev.pos[i * 3], fr.pos[i * 3 + 1] - prev.pos[i * 3 + 1], fr.pos[i * 3 + 2] - prev.pos[i * 3 + 2]);
      if (dv.lengthSq() > 1e-14) q.setFromUnitVectors(up, dv.normalize());
      else q.identity();
    } else {
      q.fromArray(c.spin0, i * 4);
      if (ps.spin) q.premultiply(q2.setFromAxisAngle(ax.fromArray(c.spinAxis, i * 3), ((ps.spin * Math.PI) / 180) * (age / s.fps)));
    }
    q.toArray(out.quat, j * 4);
    j++;
  }
  return out;
}

/** Frames simulated so far for a system. */
export function particleFrames(o: Obj3, ps: ParticleSet): number {
  return caches.get(`${o.id}/${ps.id}`)?.frames.length ?? 0;
}

export function clearParticleCaches() {
  caches.clear();
}

// ------------------------------------------------------------ hair

/** Hair strands as points (the emitter's own space): `segs + 1` per strand, root first. */
export interface Strands {
  n: number;
  segs: number;
  pts: Float32Array;
}

/** The groomed strands: grown along the normals, drooping towards `down` (the world's down in the emitter's space). */
export function hairRest(o: Obj3, ps: ParticleSet, down: THREE.Vector3, s?: Scene3): Strands {
  if (ps.groom) {
    const ring = ps.groom.segs + 1;
    const n = Math.max(0, Math.min(Math.floor(ps.groom.pts.length / 3 / ring), Math.round(ps.count)));
    return { n, segs: ps.groom.segs, pts: Float32Array.from(ps.groom.pts.slice(0, n * ring * 3)) };
  }
  const m = finalMesh(o, false, false, null, s) ?? { v: [], f: [] };
  const n = Math.max(0, Math.min(200000, Math.round(ps.count)));
  const r = rng(ps.seed * 104729 + 3);
  const roots = seeds(m, { ...ps, from: ps.from === "volume" ? "faces" : ps.from }, n, r);
  const segs = Math.max(1, Math.min(32, Math.round(ps.segs)));
  const ring = segs + 1;
  const pts = new Float32Array(roots.length * ring * 3);
  const p = new THREE.Vector3(),
    d = new THREE.Vector3(),
    d0 = new THREE.Vector3(),
    jit = new THREE.Vector3();
  const dn = down.clone().normalize();
  roots.forEach((rt, i) => {
    const len = ps.length * (1 - ps.hairRand * 0.5 * r());
    d0.set(...rt.n).addScaledVector(randDir(r, jit), ps.hairRand * 0.6).normalize();
    p.set(...rt.p);
    for (let k = 0; k <= segs; k++) {
      p.toArray(pts, (i * ring + k) * 3);
      if (k === segs) break;
      // bends down under gravity towards the tip, with a little wobble
      const t = (k + 1) / segs;
      d.copy(d0).lerp(dn, Math.min(1, ps.droop * t)).addScaledVector(randDir(r, jit), ps.hairRand * 0.15).normalize();
      p.addScaledVector(d, len / segs);
    }
  });
  return { n: roots.length, segs, pts };
}

/** Strands as thin tapered tubes (three sides), thinning from `thick` at the root. */
export function strandTubes(h: Strands, thick: number): THREE.BufferGeometry {
  const { n, segs, pts } = h;
  const SIDES = 3;
  const ring = segs + 1;
  const pos = new Float32Array(n * ring * SIDES * 3);
  const nrm = new Float32Array(pos.length);
  const idx: number[] = [];
  const p = new THREE.Vector3(),
    q = new THREE.Vector3(),
    d = new THREE.Vector3(),
    side = new THREE.Vector3(),
    side2 = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0),
    right = new THREE.Vector3(1, 0, 0);
  let vi = 0;
  for (let s = 0; s < n; s++) {
    const base = s * ring * SIDES;
    for (let k = 0; k <= segs; k++) {
      p.fromArray(pts, (s * ring + k) * 3);
      // along the strand here
      if (k < segs) d.subVectors(q.fromArray(pts, (s * ring + k + 1) * 3), p);
      else d.subVectors(p, q.fromArray(pts, (s * ring + k - 1) * 3));
      if (d.lengthSq() < 1e-20) d.set(0, 1, 0);
      d.normalize();
      side.crossVectors(d, Math.abs(d.y) < 0.9 ? up : right).normalize();
      side2.crossVectors(d, side).normalize();
      const rad = thick * (1 - (0.8 * k) / segs);
      for (let a = 0; a < SIDES; a++) {
        const ang = (a / SIDES) * Math.PI * 2;
        const cx = Math.cos(ang),
          sx = Math.sin(ang);
        const ox = side.x * cx + side2.x * sx,
          oy = side.y * cx + side2.y * sx,
          oz = side.z * cx + side2.z * sx;
        pos[vi * 3] = p.x + ox * rad;
        pos[vi * 3 + 1] = p.y + oy * rad;
        pos[vi * 3 + 2] = p.z + oz * rad;
        nrm[vi * 3] = ox;
        nrm[vi * 3 + 1] = oy;
        nrm[vi * 3 + 2] = oz;
        vi++;
      }
    }
    for (let k = 0; k < segs; k++)
      for (let a = 0; a < SIDES; a++) {
        const a1 = (a + 1) % SIDES;
        const i0 = base + k * SIDES + a,
          i1 = base + k * SIDES + a1,
          i2 = base + (k + 1) * SIDES + a,
          i3 = base + (k + 1) * SIDES + a1;
        idx.push(i0, i2, i1, i1, i2, i3);
      }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  g.setAttribute("normal", new THREE.BufferAttribute(nrm, 3));
  g.setIndex(idx);
  g.computeBoundingSphere();
  return g;
}

/** Hair strands as thin tapered tubes, in the emitter's own space (`down` is the world's down in that space). */
export function hairGeometry(o: Obj3, ps: ParticleSet, down: THREE.Vector3, s?: Scene3): THREE.BufferGeometry {
  return strandTubes(hairRest(o, ps, down, s), ps.thick);
}
