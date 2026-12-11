// Hair dynamics: the strands of a hair system as chains of points simulated over the timeline. Each root stays on
// the emitter; the rest swing with it, fall under gravity, are pushed by the force fields, slowed by the air, pulled
// back towards the groomed shape by the stiffness (firmer near the root), kept at their length, and pushed out of
// the collision meshes (and the emitter itself). Like the particles, frames are simulated forward and cached.
import * as THREE from "three";
import type { MeshBVH } from "three-mesh-bvh";
import { defaultPhysics, finalMesh, type Obj3, type ParticleSet, type Scene3 } from "./model";
import { bvhOf, hairRest, type Strands } from "./particles";
import { fieldAccel, fieldsAt, moves, worldAt } from "./sim";

/** At most this many strands move (more are drawn still). */
export const MAX_DYN_STRANDS = 20000;

interface Col {
  o: Obj3;
  bvh: MeshBVH;
  w: THREE.Matrix4;
  inv: THREE.Matrix4;
  moving: boolean;
}

interface HCache {
  key: string;
  f0: number;
  rest: Strands;
  /** segment lengths, per strand and segment */
  len: Float32Array;
  pos: Float32Array;
  prev: Float32Array;
  cols: Col[];
  /** world points per frame from f0 */
  frames: Float32Array[];
}

const caches = new Map<string, HCache>();

function hKey(s: Scene3, o: Obj3, ps: ParticleSet): string {
  const deps: unknown[] = [ps, o.rev, o.mods, s.fps, s.start, s.physics ?? defaultPhysics()];
  for (let p: Obj3 | undefined = o; p; p = s.objs.find((x) => x.id === p!.parent)) deps.push(p.id, p.pos, p.rot, p.scl, p.body?.type === "active" ? p.body : null, s.tracks.filter((t) => t.obj === p!.id));
  for (const c of s.objs) {
    if (c.collision && c.mesh && c !== o) deps.push(c.id, c.collision, c.rev, c.mods, moves(s, c) ? s.tracks.filter((t) => t.obj === c.id) : [c.pos, c.rot, c.scl]);
    if (c.field) deps.push(c.id, c.field, c.visible, c.pos, c.rot, s.tracks.filter((t) => t.obj === c.id));
  }
  return JSON.stringify(deps);
}

const ptsWorld = (rest: Float32Array, w: THREE.Matrix4, out: Float32Array) => {
  const v = new THREE.Vector3();
  for (let i = 0; i < rest.length; i += 3) v.fromArray(rest, i).applyMatrix4(w).toArray(out, i);
  return out;
};

function makeCache(s: Scene3, o: Obj3, ps: ParticleSet, key: string): HCache {
  const w0 = worldAt(s, o, s.start);
  const down = new THREE.Vector3(0, -1, 0).transformDirection(w0.clone().invert());
  const rest = hairRest(o, { ...ps, count: Math.min(ps.count, MAX_DYN_STRANDS) }, down, s);
  const { n, segs, pts } = rest;
  const ring = segs + 1;
  const len = new Float32Array(n * segs);
  const pos = ptsWorld(pts, w0, new Float32Array(pts.length));
  for (let i = 0; i < n; i++)
    for (let k = 0; k < segs; k++) {
      const a = (i * ring + k) * 3,
        b = a + 3;
      len[i * segs + k] = Math.hypot(pos[b] - pos[a], pos[b + 1] - pos[a + 1], pos[b + 2] - pos[a + 2]);
    }
  const cols: Col[] = [];
  for (const c of s.objs) {
    const self = c === o;
    if (!c.mesh || (self ? !ps.dyn?.collide : !c.collision || !ps.dyn?.collide)) continue;
    const cm = finalMesh(c, false, false, null, s);
    if (!cm?.f.length) continue;
    const w = worldAt(s, c, s.start);
    cols.push({ o: c, bvh: bvhOf(cm), w, inv: w.clone().invert(), moving: moves(s, c) });
  }
  return { key, f0: s.start, rest, len, pos, prev: new Float32Array(pos), cols, frames: [new Float32Array(pos)] };
}

const hit = { point: new THREE.Vector3(), distance: 0, faceIndex: 0 };
const tri = new THREE.Triangle();

/** Pushes a point (world) out of a collider, `margin` off its surface; true when it moved. */
function pushOut(c: Col, p: THREE.Vector3, margin: number, reach: number): boolean {
  const lp = p.clone().applyMatrix4(c.inv);
  // distances in the collider's space (scaled like it)
  const sc = c.w.getMaxScaleOnAxis() || 1;
  const r = c.bvh.closestPointToPoint(lp, hit, 0, reach / sc);
  if (!r) return false;
  const g = c.bvh.geometry;
  const ix = g.index!.array;
  const pa = g.attributes.position as THREE.BufferAttribute;
  tri.setFromAttributeAndIndices(pa, ix[r.faceIndex * 3], ix[r.faceIndex * 3 + 1], ix[r.faceIndex * 3 + 2]);
  const nrm = tri.getNormal(new THREE.Vector3());
  const off = lp.clone().sub(r.point).dot(nrm);
  const m = margin / sc;
  if (off >= m) return false;
  lp.copy(r.point).addScaledVector(nrm, m);
  p.copy(lp.applyMatrix4(c.w));
  return true;
}

function stepFrame(c: HCache, s: Scene3, o: Obj3, ps: ParticleSet) {
  const ph = s.physics ?? defaultPhysics();
  const sub = Math.max(2, ph.substeps);
  const g = ph.gravity;
  const h = 1 / (s.fps * sub);
  const d = ps.dyn!;
  const { n, segs, pts } = c.rest;
  const ring = segs + 1;
  const f0 = c.f0 + c.frames.length - 1;
  const goal = new Float32Array(pts.length);
  const hasFields = s.objs.some((x) => x.field);
  const air = Math.pow(Math.max(0, 1 - d.damp), 1 / sub);
  const stiff = Math.max(0, Math.min(1, d.stiff));
  const margin = Math.max(0.001, ps.thick * 1.5);
  const p = new THREE.Vector3(),
    q = new THREE.Vector3(),
    v = new THREE.Vector3(),
    acc = new THREE.Vector3();
  for (let k = 1; k <= sub; k++) {
    const t = f0 + k / sub;
    ptsWorld(pts, worldAt(s, o, t), goal);
    for (const col of c.cols)
      if (col.moving || col.o === o) {
        col.w = worldAt(s, col.o, t);
        col.inv = col.w.clone().invert();
      }
    const fields = hasFields ? fieldsAt(s, t) : [];
    for (let i = 0; i < n; i++) {
      const r0 = i * ring * 3;
      // the root sits on the emitter
      c.pos.set(goal.subarray(r0, r0 + 3), r0);
      c.prev.set(goal.subarray(r0, r0 + 3), r0);
      for (let j = 1; j <= segs; j++) {
        const a = r0 + j * 3;
        p.fromArray(c.pos, a);
        v.set(p.x - c.prev[a], p.y - c.prev[a + 1], p.z - c.prev[a + 2]).multiplyScalar(air);
        acc.set(g[0], g[1], g[2]);
        if (fields.length) fieldAccel(fields, p, v.clone().divideScalar(h), t / s.fps, acc);
        c.prev.set([p.x, p.y, p.z], a);
        p.add(v).addScaledVector(acc, h * h);
        // back towards the groomed shape, firmer near the root
        const kk = stiff * stiff * (1 - (0.75 * (j - 1)) / segs);
        p.lerp(q.fromArray(goal, a), Math.min(1, kk / sub * 4));
        p.toArray(c.pos, a);
      }
      // each segment at its length, from the root out (the moves don't count as speed)
      for (let j = 1; j <= segs; j++) {
        const a = r0 + j * 3,
          b = a - 3;
        p.fromArray(c.pos, a);
        q.fromArray(c.pos, b);
        const L = c.len[i * segs + j - 1];
        const dir = p.clone().sub(q);
        const dl = dir.length();
        if (dl < 1e-12) dir.fromArray(goal, a).sub(q.fromArray(goal, b)).normalize();
        else dir.divideScalar(dl);
        const np = q.fromArray(c.pos, b).addScaledVector(dir, L);
        // out of the colliders (on the last step of the frame only: they barely move in between)
        if (k === sub) for (const col of c.cols) pushOut(col, np, margin, L * 2);
        c.prev[a] += np.x - p.x;
        c.prev[a + 1] += np.y - p.y;
        c.prev[a + 2] += np.z - p.z;
        np.toArray(c.pos, a);
      }
    }
  }
  c.frames.push(new Float32Array(c.pos));
}

const MAX_FRAMES = 20000;

/** The strands at frame f in the emitter's own space (null when the system has no dynamics on). */
export function hairAt(s: Scene3, o: Obj3, ps: ParticleSet, f: number): Strands | null {
  if (!ps.dyn?.on || ps.kind !== "hair") return null;
  const id = `${o.id}/${ps.id}`;
  const key = hKey(s, o, ps);
  let c = caches.get(id);
  if (!c || c.key !== key) {
    c = makeCache(s, o, ps, key);
    caches.set(id, c);
  }
  const k = Math.max(0, Math.min(MAX_FRAMES, Math.round(f) - c.f0));
  while (c.frames.length <= k) stepFrame(c, s, o, ps);
  const inv = worldAt(s, o, Math.max(c.f0, Math.round(f))).invert();
  return { n: c.rest.n, segs: c.rest.segs, pts: ptsWorld(c.frames[k], inv, new Float32Array(c.frames[k].length)) };
}

/** Frames of a hair system simulated so far. */
export const hairFrames = (o: Obj3, ps: ParticleSet) => caches.get(`${o.id}/${ps.id}`)?.frames.length ?? 0;

export function clearHairCaches() {
  caches.clear();
}
