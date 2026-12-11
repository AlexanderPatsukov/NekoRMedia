// Cloth and soft bodies: the mesh's vertices as particles held together by constraints (XPBD, so the stiffness does
// not depend on the number of iterations): edges keep their length, neighbouring faces resist folding, a soft body
// also keeps its volume and is pulled back towards its own (animated) shape. Pinned vertices go with the object as
// it is animated (bones and shape keys included). Gravity, the force fields (wind pushes on the cloth's faces), the
// collision meshes and, when asked, the cloth itself get in the way. Simulated forward from the scene's first frame
// and cached per frame, like the particles; the result goes in before the modifiers.
import * as THREE from "three";
import { MeshBVH } from "three-mesh-bvh";
import { evalTrack } from "./anim";
import { edges, vcount, type MeshData } from "./mesh";
import { byId, defaultPhysics, finalMesh, propDef, type ClothData, type Obj3, type Scene3 } from "./model";
import { deform } from "./rig";
import { mixShapes } from "./shapes";
import { addCoupler, bodiesUpTo, fieldAccel, fieldsAt, moves, worldAt, type Push } from "./sim";

export type { ClothData };

export const defaultCloth = (kind: ClothData["kind"] = "cloth"): ClothData =>
  kind === "cloth"
    ? { kind, mass: 0.05, stretch: 0.95, bend: 0.3, damp: 0.5, volume: 0, shape: 0, friction: 0.5, thick: 0.02, self: false, gravity: 1, quality: 8 }
    : { kind, mass: 0.1, stretch: 0.8, bend: 0.6, damp: 0.8, volume: 0.9, shape: 0.2, friction: 0.5, thick: 0.02, self: false, gravity: 1, quality: 8 };

// stiffness 0…1 to compliance (m/N): 1 is rigid
const stretchC = (s: number) => (1 - Math.min(1, Math.max(0, s))) ** 2 * 2e-3;
const bendC = (s: number) => (1 - Math.min(1, Math.max(0, s))) ** 2 * 0.2 + 1e-7;
const shapeC = (s: number) => (1 - Math.min(1, Math.max(0, s))) ** 2 * 0.05 + 1e-7;
const volumeC = (s: number) => (1 - Math.min(1, Math.max(0, s))) ** 2 * 1e-2 + 1e-9;

interface Collider {
  o: Obj3;
  bvh: MeshBVH;
  w: THREE.Matrix4;
  inv: THREE.Matrix4;
  moving: boolean;
  fric: number;
  box: THREE.Box3;
  /** an active rigid body (coupled cloth pushes it back) */
  body?: string;
}

/** Where a rigid body is now, mid-frame (coupled cloth steps between the bodies' steps). */
type Live = (id: string) => THREE.Matrix4 | null;

interface CCache {
  key: string;
  f0: number;
  n: number;
  x: Float32Array;
  v: Float32Array;
  invMass: Float32Array;
  /** distance constraints: pairs, rest lengths, compliance class (0 stretch, 1 bend) */
  ca: Int32Array;
  cb: Int32Array;
  rest: Float32Array;
  kind: Uint8Array;
  /** triangles (for the volume and the wind) */
  tri: Int32Array;
  vol0: number;
  /** neighbours that self collision leaves alone */
  linked: Set<number>;
  colliders: Collider[];
  /** world positions per frame from f0 */
  frames: Float32Array[];
  /** the animated shape at the end of the last frame stepped (the next one starts from it) */
  goal: { f: number; x: Float32Array } | null;
  /** soft bodies: the turn of the shape that fits it best, kept from step to step */
  rot: THREE.Quaternion;
  /** the pin group's partial weights (how firmly each vertex is pulled back to the animated shape) */
  goalW: Float32Array | null;
}

const caches = new Map<string, CCache>();

/** The object as its own tracks have it at frame f (transform, pose, shape keys), without changing it. */
function objAt(s: Scene3, o: Obj3, f: number): Obj3 {
  const c: Obj3 = { ...o, pos: [...o.pos], rot: [...o.rot], scl: [...o.scl], pose: o.pose && structuredClone(o.pose), shapes: o.shapes?.map((k) => ({ ...k })) };
  for (const tr of s.tracks) {
    if (tr.obj !== o.id) continue;
    const v = evalTrack(tr, f);
    if (v) propDef(tr.prop)?.set(c, v);
  }
  return c;
}

/** Where the mesh's vertices would be at frame f without the simulation (world space). */
function goalAt(s: Scene3, o: Obj3, f: number, out: Float32Array) {
  const of = objAt(s, o, f);
  const arm = byId(s, o.skin);
  const sf = arm ? { ...s, objs: s.objs.map((x) => (x.id === arm.id ? objAt(s, arm, f) : x.id === o.id ? of : x)) } : s;
  const shaped = mixShapes(of) ?? o.mesh!;
  const m = (arm ? deform(sf, of, shaped) : null) ?? shaped;
  const w = worldAt(s, o, f).elements;
  const n = vcount(o.mesh!);
  for (let i = 0; i < n; i++) {
    const x = m.v[i * 3],
      y = m.v[i * 3 + 1],
      z = m.v[i * 3 + 2];
    out[i * 3] = w[0] * x + w[4] * y + w[8] * z + w[12];
    out[i * 3 + 1] = w[1] * x + w[5] * y + w[9] * z + w[13];
    out[i * 3 + 2] = w[2] * x + w[6] * y + w[10] * z + w[14];
  }
}

export function clothKey(s: Scene3, o: Obj3): string {
  // what the tracks drive changes every frame: the tracks stand for it (else the cache would start over each frame)
  const tracked = (x: Obj3) => new Set(s.tracks.filter((t) => t.obj === x.id && t.keys.length).map((t) => t.prop));
  const own = (x: Obj3) => {
    const tr = tracked(x);
    // a simulated body: where it starts (the simulation writes where it is each frame)
    if (x.body?.type === "active") return [x.id, x.body, x.scl, x.parent, s.tracks.filter((t) => t.obj === x.id)];
    return [x.id, tr.has("pos") ? null : x.pos, tr.has("rot") ? null : x.rot, tr.has("scl") ? null : x.scl, s.tracks.filter((t) => t.obj === x.id)];
  };
  const ot = tracked(o);
  const deps: unknown[] = [o.cloth, o.rev, o.shapes?.map((k) => ({ ...k, value: ot.has(`shape.${k.id}`) ? null : k.value })), s.fps, s.start, s.physics ?? defaultPhysics(), o.skin];
  for (let p: Obj3 | undefined = o; p; p = byId(s, p.parent)) deps.push(...own(p));
  const arm = byId(s, o.skin);
  if (arm) {
    const at = tracked(arm);
    const pose = Object.fromEntries(Object.entries(arm.pose ?? {}).map(([id, p]) => [id, [at.has(`pose.${id}.pos`) ? null : p.pos, at.has(`pose.${id}.rot`) ? null : p.rot, at.has(`pose.${id}.scl`) ? null : p.scl]]));
    deps.push(...own(arm), pose, arm.arm, arm.bcons);
  }
  for (const c of s.objs) {
    if (c.collision && c.mesh && c.id !== o.id) deps.push(c.collision, c.rev, c.mods, ...own(c));
    else if (o.cloth?.couple && c.body?.type === "active" && c.mesh && c.id !== o.id) deps.push(c.rev, c.mods, ...own(c));
    if (c.field) deps.push(c.field, c.visible, ...own(c));
  }
  return JSON.stringify(deps);
}

function bvhOf(m: MeshData): MeshBVH {
  const idx: number[] = [];
  for (const f of m.f) for (let k = 1; k + 1 < f.length; k++) idx.push(f[0], f[k], f[k + 1]);
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(new Float32Array(m.v), 3));
  g.setIndex(idx);
  return new MeshBVH(g);
}

function makeCache(s: Scene3, o: Obj3, key: string): CCache {
  const m = o.mesh!;
  const cd = o.cloth!;
  const n = vcount(m);
  const x = new Float32Array(n * 3);
  goalAt(s, o, s.start, x);
  const invMass = new Float32Array(n).fill(1 / Math.max(1e-4, cd.mass));
  for (const p of cd.pins ?? []) if (p < n) invMass[p] = 0;
  // a pin group: full weight is pinned, a part of it pulls the vertex back to the animated shape (a jiggle)
  const gw = cd.pinGroup ? m.w?.[cd.pinGroup] : undefined;
  let goalW: Float32Array | null = null;
  if (gw)
    for (let i = 0; i < n; i++) {
      const wv = gw[i] ?? 0;
      if (wv >= 0.999) invMass[i] = 0;
      else if (wv > 0.001) (goalW ??= new Float32Array(n))[i] = wv;
    }
  const ca: number[] = [],
    cb: number[] = [],
    kind: number[] = [];
  const linked = new Set<number>();
  const link = (a: number, b: number) => linked.add(a < b ? a * n + b : b * n + a);
  for (const [a, b] of edges(m)) ca.push(a), cb.push(b), kind.push(0), link(a, b);
  // across each edge between two faces: the corners off the edge (resists folding)
  const opp = new Map<string, number[]>();
  for (const f of m.f)
    for (let i = 0; i < f.length; i++) {
      const a = f[i],
        b = f[(i + 1) % f.length];
      const k = a < b ? `${a},${b}` : `${b},${a}`;
      (opp.get(k) ?? opp.set(k, []).get(k)!).push(f[(i + 2) % f.length]);
    }
  for (const l of opp.values()) if (l.length === 2 && l[0] !== l[1]) ca.push(l[0]), cb.push(l[1]), kind.push(1), link(l[0], l[1]);
  // quads: both diagonals keep the face from shearing
  for (const f of m.f) if (f.length === 4) ca.push(f[0], f[1]), cb.push(f[2], f[3]), kind.push(0, 0), link(f[0], f[2]), link(f[1], f[3]);
  const rest = new Float32Array(ca.length);
  for (let i = 0; i < ca.length; i++) {
    const a = ca[i] * 3,
      b = cb[i] * 3;
    rest[i] = Math.hypot(x[a] - x[b], x[a + 1] - x[b + 1], x[a + 2] - x[b + 2]);
  }
  const tri: number[] = [];
  for (const f of m.f) for (let k = 1; k + 1 < f.length; k++) tri.push(f[0], f[k], f[k + 1]);
  const colliders: Collider[] = [];
  for (const c of s.objs) {
    // coupled: the active rigid bodies collide with it too (and it pushes them)
    const body = cd.couple && c.body?.type === "active" ? c.id : undefined;
    if ((!c.collision && !body) || !c.mesh || c.id === o.id) continue;
    const cm = finalMesh(c, false, false, null, s);
    if (!cm || !cm.f.length) continue;
    const w = worldAt(s, c, s.start);
    const bvh = bvhOf(cm);
    const box = new THREE.Box3();
    bvh.getBoundingBox(box);
    colliders.push({ o: c, bvh, w, inv: w.clone().invert(), moving: moves(s, c), fric: c.collision?.friction ?? c.body?.friction ?? 0.5, box, body });
  }
  const c: CCache = {
    key,
    f0: s.start,
    n,
    x,
    v: new Float32Array(n * 3),
    invMass,
    ca: new Int32Array(ca),
    cb: new Int32Array(cb),
    rest,
    kind: new Uint8Array(kind),
    tri: new Int32Array(tri),
    vol0: 0,
    linked,
    colliders,
    frames: [new Float32Array(x)],
    goal: null,
    rot: new THREE.Quaternion(),
    goalW,
  };
  c.vol0 = volume(c.x, c.tri);
  return c;
}

function volume(x: Float32Array, tri: Int32Array): number {
  let v = 0;
  for (let t = 0; t < tri.length; t += 3) {
    const a = tri[t] * 3,
      b = tri[t + 1] * 3,
      c = tri[t + 2] * 3;
    v += x[a] * (x[b + 1] * x[c + 2] - x[b + 2] * x[c + 1]) + x[a + 1] * (x[b + 2] * x[c] - x[b] * x[c + 2]) + x[a + 2] * (x[b] * x[c + 1] - x[b + 1] * x[c]);
  }
  return v / 6;
}

const cp = { point: new THREE.Vector3(), distance: 0, faceIndex: 0 } as { point: THREE.Vector3; distance: number; faceIndex: number };
const tv = new THREE.Vector3(),
  ta = new THREE.Vector3(),
  tb = new THREE.Vector3(),
  tc = new THREE.Vector3(),
  tn = new THREE.Vector3();

/** One frame forward. */
function stepFrame(c: CCache, s: Scene3, o: Obj3) {
  const run = stepRun(c, s, o);
  while (!run.next().done);
}

/** A frame's steps, yielding the share of the frame done after each (coupled: the bodies step in between). */
function* stepRun(c: CCache, s: Scene3, o: Obj3, push?: Push, live?: Live): Generator<number, void> {
  const cd = o.cloth!;
  const ph = s.physics ?? defaultPhysics();
  const sub = Math.max(2, ph.substeps * 2);
  const h = 1 / (s.fps * sub);
  const g = ph.gravity.map((x) => x * cd.gravity);
  const f0 = c.f0 + c.frames.length - 1;
  const n = c.n;
  const x = c.x,
    v = c.v,
    w = c.invMass;
  const p = new Float32Array(n * 3);
  // the animated shape at both ends of the frame (pins and the soft body's pull follow it)
  const pins = (cd.pins ?? []).filter((i: number) => i < n);
  const needGoal = pins.length || (cd.kind === "soft" && cd.shape > 0) || c.goalW || w.some((x) => x === 0);
  const g0 = new Float32Array(n * 3),
    g1 = new Float32Array(n * 3);
  if (needGoal) {
    if (c.goal?.f === f0) g0.set(c.goal.x);
    else goalAt(s, o, f0, g0);
    goalAt(s, o, f0 + 1, g1);
    c.goal = { f: f0 + 1, x: g1 };
  }
  const hasFields = s.objs.some((q) => q.field);
  const lam = new Float32Array(c.ca.length);
  const acc = new THREE.Vector3(),
    pv = new THREE.Vector3(),
    vv = new THREE.Vector3();
  // vertex normals for the wind (cloth catches it with its faces)
  const nrm = new Float32Array(n * 3);
  for (let k = 1; k <= sub; k++) {
    const t = k / sub;
    const tf = f0 + t;
    for (const col of c.colliders)
      if (col.moving) {
        col.w = (col.body && live?.(col.body)) || worldAt(s, col.o, tf);
        col.inv = col.w.clone().invert();
      }
    const fields = hasFields ? fieldsAt(s, tf) : [];
    if (fields.length) {
      nrm.fill(0);
      for (let q = 0; q < c.tri.length; q += 3) {
        const a = c.tri[q] * 3,
          b = c.tri[q + 1] * 3,
          d = c.tri[q + 2] * 3;
        ta.set(x[b] - x[a], x[b + 1] - x[a + 1], x[b + 2] - x[a + 2]);
        tb.set(x[d] - x[a], x[d + 1] - x[a + 1], x[d + 2] - x[a + 2]);
        tn.crossVectors(ta, tb);
        for (const i of [a, b, d]) (nrm[i] += tn.x), (nrm[i + 1] += tn.y), (nrm[i + 2] += tn.z);
      }
    }
    // predict
    for (let i = 0; i < n; i++) {
      const j = i * 3;
      if (w[i] === 0) {
        for (let q = 0; q < 3; q++) p[j + q] = g0[j + q] + (g1[j + q] - g0[j + q]) * t;
        continue;
      }
      acc.set(g[0], g[1], g[2]);
      if (fields.length) {
        pv.set(x[j], x[j + 1], x[j + 2]);
        vv.set(v[j], v[j + 1], v[j + 2]);
        const fa = new THREE.Vector3();
        fieldAccel(fields, pv, vv, tf / s.fps, fa);
        if (cd.kind === "cloth") {
          // pushed along the face normal, a little along the flow
          tn.set(nrm[j], nrm[j + 1], nrm[j + 2]);
          const l = tn.length();
          if (l > 1e-12) tn.divideScalar(l), acc.addScaledVector(tn, tn.dot(fa)), acc.addScaledVector(fa, 0.15);
          else acc.add(fa);
        } else acc.add(fa);
      }
      const damp = Math.max(0, 1 - cd.damp * h);
      for (let q = 0; q < 3; q++) {
        v[j + q] = (v[j + q] + acc.getComponent(q) * h) * damp;
        p[j + q] = x[j + q] + v[j + q] * h;
      }
    }
    // constraints
    lam.fill(0);
    let lamV = 0;
    const lamS = cd.kind === "soft" && cd.shape > 0 ? new Float32Array(n) : null;
    const aS = [stretchC(cd.stretch) / (h * h), bendC(cd.bend) / (h * h)];
    const iters = Math.max(1, Math.round(cd.quality));
    for (let it = 0; it < iters; it++) {
      for (let q = 0; q < c.ca.length; q++) {
        const a = c.ca[q],
          b = c.cb[q];
        const wa = w[a],
          wb = w[b];
        const ws = wa + wb;
        if (ws === 0) continue;
        const ia = a * 3,
          ib = b * 3;
        const dx = p[ia] - p[ib],
          dy = p[ia + 1] - p[ib + 1],
          dz = p[ia + 2] - p[ib + 2];
        const len = Math.hypot(dx, dy, dz);
        if (len < 1e-12) continue;
        const C = len - c.rest[q];
        const al = aS[c.kind[q]];
        const dl = (-C - al * lam[q]) / (ws + al);
        lam[q] += dl;
        const sx = (dx / len) * dl,
          sy = (dy / len) * dl,
          sz = (dz / len) * dl;
        p[ia] += sx * wa;
        p[ia + 1] += sy * wa;
        p[ia + 2] += sz * wa;
        p[ib] -= sx * wb;
        p[ib + 1] -= sy * wb;
        p[ib + 2] -= sz * wb;
      }
      if (cd.kind === "soft" && cd.volume > 0 && c.vol0 > 1e-9) {
        // the volume: one constraint over the whole surface
        const grad = new Float32Array(n * 3);
        for (let q = 0; q < c.tri.length; q += 3) {
          const a = c.tri[q] * 3,
            b = c.tri[q + 1] * 3,
            d = c.tri[q + 2] * 3;
          grad[a] += (p[b + 1] * p[d + 2] - p[b + 2] * p[d + 1]) / 6;
          grad[a + 1] += (p[b + 2] * p[d] - p[b] * p[d + 2]) / 6;
          grad[a + 2] += (p[b] * p[d + 1] - p[b + 1] * p[d]) / 6;
          grad[b] += (p[d + 1] * p[a + 2] - p[d + 2] * p[a + 1]) / 6;
          grad[b + 1] += (p[d + 2] * p[a] - p[d] * p[a + 2]) / 6;
          grad[b + 2] += (p[d] * p[a + 1] - p[d + 1] * p[a]) / 6;
          grad[d] += (p[a + 1] * p[b + 2] - p[a + 2] * p[b + 1]) / 6;
          grad[d + 1] += (p[a + 2] * p[b] - p[a] * p[b + 2]) / 6;
          grad[d + 2] += (p[a] * p[b + 1] - p[a + 1] * p[b]) / 6;
        }
        let den = 0;
        for (let i = 0; i < n; i++) den += w[i] * (grad[i * 3] ** 2 + grad[i * 3 + 1] ** 2 + grad[i * 3 + 2] ** 2);
        // air pumped in (or let out) is kept firmly: the fabric gives way instead
        const pr = Math.max(0.05, cd.pressure ?? 1);
        const al = volumeC(pr !== 1 ? Math.max(cd.volume, 0.98) : cd.volume) / (h * h);
        const C = volume(p, c.tri) - c.vol0 * pr;
        if (den > 1e-18) {
          const dl = (-C - al * lamV) / (den + al);
          lamV += dl;
          for (let i = 0; i < n; i++) for (let q = 0; q < 3; q++) p[i * 3 + q] += w[i] * grad[i * 3 + q] * dl;
        }
      }
      if (lamS) {
        // back towards its own (animated) shape, wherever it has moved and however it has turned: the shape's
        // offsets from its centre, turned by the rotation that fits the current points best (shape matching)
        const al = shapeC(cd.shape) / (h * h);
        const q = new Float32Array(n * 3);
        let qx = 0,
          qy = 0,
          qz = 0,
          cx = 0,
          cy = 0,
          cz = 0;
        for (let i = 0; i < n; i++) {
          const j = i * 3;
          q[j] = g0[j] + (g1[j] - g0[j]) * t;
          q[j + 1] = g0[j + 1] + (g1[j + 1] - g0[j + 1]) * t;
          q[j + 2] = g0[j + 2] + (g1[j + 2] - g0[j + 2]) * t;
          qx += q[j];
          qy += q[j + 1];
          qz += q[j + 2];
          cx += p[j];
          cy += p[j + 1];
          cz += p[j + 2];
        }
        qx /= n, qy /= n, qz /= n, cx /= n, cy /= n, cz /= n;
        const A = new THREE.Matrix3().set(0, 0, 0, 0, 0, 0, 0, 0, 0);
        const e = A.elements;
        for (let i = 0; i < n; i++) {
          const j = i * 3;
          q[j] -= qx;
          q[j + 1] -= qy;
          q[j + 2] -= qz;
          const px = p[j] - cx,
            py = p[j + 1] - cy,
            pz = p[j + 2] - cz;
          // column-major: A = Σ p qᵀ
          e[0] += px * q[j], e[3] += px * q[j + 1], e[6] += px * q[j + 2];
          e[1] += py * q[j], e[4] += py * q[j + 1], e[7] += py * q[j + 2];
          e[2] += pz * q[j], e[5] += pz * q[j + 1], e[8] += pz * q[j + 2];
        }
        c.rot = fitRotation(A, c.rot);
        const R = new THREE.Matrix4().makeRotationFromQuaternion(c.rot).elements;
        for (let i = 0; i < n; i++) {
          if (!w[i]) continue;
          const j = i * 3;
          const gx = cx + R[0] * q[j] + R[4] * q[j + 1] + R[8] * q[j + 2] - p[j],
            gy = cy + R[1] * q[j] + R[5] * q[j + 1] + R[9] * q[j + 2] - p[j + 1],
            gz = cz + R[2] * q[j] + R[6] * q[j + 1] + R[10] * q[j + 2] - p[j + 2];
          const len = Math.hypot(gx, gy, gz);
          if (len < 1e-12) continue;
          const dl = (len - al * lamS[i]) / (w[i] + al);
          lamS[i] += dl;
          const k2 = (dl * w[i]) / len;
          p[j] += gx * k2;
          p[j + 1] += gy * k2;
          p[j + 2] += gz * k2;
        }
      }
    }
    if (c.goalW) {
      // the pin group's soft part: each vertex on a spring to where the animation puts it
      const gw = c.goalW;
      for (let i = 0; i < n; i++) {
        const k = gw[i];
        if (!k || !w[i]) continue;
        // weight 0…1 to a share of the way back per step (stiff near 1, a loose jiggle near 0)
        const a = 1 - Math.pow(1 - Math.min(0.999, k), 3 / sub);
        const j = i * 3;
        for (let q = 0; q < 3; q++) p[j + q] += (g0[j + q] + (g1[j + q] - g0[j + q]) * t - p[j + q]) * a * 0.5;
      }
    }
    if (cd.self) selfCollide(c, p, cd.thick);
    // colliders: out of their surface by the thickness, sliding with friction
    const hit = new Uint8Array(n);
    for (const col of c.colliders) {
      const fr = Math.max(cd.friction, col.fric);
      const sc = new THREE.Vector3().setFromMatrixScale(col.w);
      const toLocal = cd.thick / Math.max(1e-9, Math.min(sc.x, sc.y, sc.z));
      const geo = col.bvh.geometry;
      const box = col.box.clone().expandByScalar(toLocal);
      const pos = geo.attributes.position,
        idx = geo.index!;
      for (let i = 0; i < n; i++) {
        if (!w[i]) continue;
        const j = i * 3;
        tv.set(p[j], p[j + 1], p[j + 2]).applyMatrix4(col.inv);
        // only near the collider's box (the nearest point is then looked for without a limit, so a vertex that went
        // deep inside still comes back out)
        if (!box.containsPoint(tv) || !col.bvh.closestPointToPoint(tv, cp)) continue;
        const fi = cp.faceIndex;
        ta.fromBufferAttribute(pos, idx.getX(fi * 3));
        tb.fromBufferAttribute(pos, idx.getX(fi * 3 + 1));
        tc.fromBufferAttribute(pos, idx.getX(fi * 3 + 2));
        tn.subVectors(tb, ta).cross(tc.sub(ta)).normalize();
        const side = tv.clone().sub(cp.point).dot(tn);
        if (side >= toLocal) continue;
        // pushed out to the thickness (in world units), along the face's normal
        const out = cp.point.clone().addScaledVector(tn, toLocal).applyMatrix4(col.w);
        if (push && col.body) {
          // the momentum the vertex gets from the push, the body loses
          const jv = new THREE.Vector3(p[j] - out.x, p[j + 1] - out.y, p[j + 2] - out.z).multiplyScalar(1 / (w[i] * h));
          push(col.body, jv, out, new THREE.Vector3((p[j] - x[j]) / h, (p[j + 1] - x[j + 1]) / h, (p[j + 2] - x[j + 2]) / h));
        }
        p[j] = out.x;
        p[j + 1] = out.y;
        p[j + 2] = out.z;
        hit[i] = 1 + Math.round(fr * 100);
      }
    }
    // velocities from the motion
    for (let i = 0; i < n; i++) {
      const j = i * 3;
      if (w[i]) {
        let vx = (p[j] - x[j]) / h,
          vy = (p[j + 1] - x[j + 1]) / h,
          vz = (p[j + 2] - x[j + 2]) / h;
        if (hit[i]) {
          const k2 = 1 - Math.min(1, (hit[i] - 1) / 100);
          vx *= k2;
          vy *= k2;
          vz *= k2;
        }
        v[j] = vx;
        v[j + 1] = vy;
        v[j + 2] = vz;
      } else v[j] = v[j + 1] = v[j + 2] = 0;
    }
    x.set(p);
    yield t;
  }
  c.frames.push(new Float32Array(x));
}

/** The rotation nearest to A (its polar part), refined from `q` (Müller et al. 2016). */
function fitRotation(A: THREE.Matrix3, q: THREE.Quaternion): THREE.Quaternion {
  const a = A.elements;
  const ac = [0, 1, 2].map((k) => new THREE.Vector3(a[k * 3], a[k * 3 + 1], a[k * 3 + 2]));
  const r = new THREE.Quaternion().copy(q);
  const m = new THREE.Matrix4();
  const rc = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  const om = new THREE.Vector3(),
    tmp = new THREE.Vector3();
  for (let it = 0; it < 20; it++) {
    m.makeRotationFromQuaternion(r);
    m.extractBasis(rc[0], rc[1], rc[2]);
    om.set(0, 0, 0);
    let d = 0;
    for (let k = 0; k < 3; k++) om.add(tmp.crossVectors(rc[k], ac[k])), (d += rc[k].dot(ac[k]));
    om.multiplyScalar(1 / (Math.abs(d) + 1e-9));
    const wl = om.length();
    if (wl < 1e-9) break;
    r.premultiply(new THREE.Quaternion().setFromAxisAngle(om.divideScalar(wl), wl)).normalize();
  }
  return r;
}

/** Vertices closer than the thickness push apart (neighbours on the mesh excepted). */
function selfCollide(c: CCache, p: Float32Array, thick: number) {
  const r = Math.max(1e-4, thick * 2);
  const cell = (q: number) => Math.floor(q / r);
  const grid = new Map<string, number[]>();
  const n = c.n;
  for (let i = 0; i < n; i++) {
    const k = `${cell(p[i * 3])},${cell(p[i * 3 + 1])},${cell(p[i * 3 + 2])}`;
    (grid.get(k) ?? grid.set(k, []).get(k)!).push(i);
  }
  for (let i = 0; i < n; i++) {
    const cx = cell(p[i * 3]),
      cy = cell(p[i * 3 + 1]),
      cz = cell(p[i * 3 + 2]);
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++)
          for (const j of grid.get(`${cx + dx},${cy + dy},${cz + dz}`) ?? []) {
            if (j <= i || c.linked.has(i * n + j)) continue;
            const wi = c.invMass[i],
              wj = c.invMass[j];
            if (!wi && !wj) continue;
            const ex = p[i * 3] - p[j * 3],
              ey = p[i * 3 + 1] - p[j * 3 + 1],
              ez = p[i * 3 + 2] - p[j * 3 + 2];
            const d = Math.hypot(ex, ey, ez);
            if (d >= r || d < 1e-12) continue;
            const k = (r - d) / d / (wi + wj);
            p[i * 3] += ex * k * wi;
            p[i * 3 + 1] += ey * k * wi;
            p[i * 3 + 2] += ez * k * wi;
            p[j * 3] -= ex * k * wj;
            p[j * 3 + 1] -= ey * k * wj;
            p[j * 3 + 2] -= ez * k * wj;
          }
  }
}

const MAX_FRAMES = 20000;

/** The simulated mesh at frame f, in the object's own space at that frame (null: no simulation for it). */
export function clothAt(s: Scene3, o: Obj3, f: number): MeshData | null {
  if (!o.cloth || !o.mesh || !vcount(o.mesh)) return null;
  // coupled: stepped along with the rigid bodies (alone while the engine loads)
  if (o.cloth.couple) bodiesUpTo(s, Math.min(f, s.start + MAX_FRAMES));
  const c = cacheOf(s, o);
  const k = Math.max(0, Math.min(MAX_FRAMES, Math.round(f) - c.f0));
  while (c.frames.length <= k) stepFrame(c, s, o);
  const fr = c.frames[k];
  const inv = worldAt(s, o, f).invert().elements;
  const v = new Array<number>(fr.length);
  for (let i = 0; i < fr.length; i += 3) {
    const x = fr[i],
      y = fr[i + 1],
      z = fr[i + 2];
    v[i] = inv[0] * x + inv[4] * y + inv[8] * z + inv[12];
    v[i + 1] = inv[1] * x + inv[5] * y + inv[9] * z + inv[13];
    v[i + 2] = inv[2] * x + inv[6] * y + inv[10] * z + inv[14];
  }
  return { ...o.mesh, v };
}

function cacheOf(s: Scene3, o: Obj3): CCache {
  const key = clothKey(s, o);
  let c = caches.get(o.id);
  if (!c || c.key !== key || c.n !== vcount(o.mesh!)) {
    c = makeCache(s, o, key);
    caches.set(o.id, c);
  }
  return c;
}

// Coupled cloth and soft bodies take their steps along with the rigid bodies, frame by frame, and push them back.
const coupled = (s: Scene3) => s.objs.filter((o) => o.cloth?.couple && o.mesh && vcount(o.mesh));
addCoupler({
  key: (s) => {
    const cs = coupled(s);
    return cs.length ? JSON.stringify(cs.map((o) => clothKey(s, o))) : "";
  },
  reset: (s) => {
    for (const o of coupled(s)) caches.delete(o.id);
  },
  frame: (s, f, push, live) => {
    // (no pressures: the cloth's pushes say how fast it went)
    const runs: Generator<number, void>[] = [];
    for (const o of coupled(s)) {
      const c = cacheOf(s, o);
      // (catching up after its cache was dropped: alone up to the frame before)
      while (c.f0 + c.frames.length < f && c.frames.length <= MAX_FRAMES) stepFrame(c, s, o);
      if (c.f0 + c.frames.length === f) runs.push(stepRun(c, s, o, push, live));
    }
    return runs;
  },
});

/** A key that changes when the simulated shape at frame f may change (for the viewport's geometry cache). */
export const clothStamp = (s: Scene3, o: Obj3, f: number) => (o.cloth ? `${Math.round(f)}|${clothKey(s, o)}` : "");

/** Frames simulated so far for the scene as it is now (0: none, or out of date). */
export function clothReady(s: Scene3, o: Obj3): number {
  const c = caches.get(o.id);
  return c && o.mesh && c.n === vcount(o.mesh) && c.key === clothKey(s, o) ? c.frames.length : 0;
}

/** A cloth's simulation so far (its frames from `from` on) and where it stands: another copy of the scene goes on from it. */
export interface ClothSnap {
  kind: "cloth";
  id: string;
  key: string;
  n: number;
  from: number;
  frames: Float32Array[];
  x: Float32Array;
  v: Float32Array;
  goalF: number;
  goal: Float32Array | null;
  rot: number[];
}

export function clothSnap(s: Scene3, o: Obj3, from = 0): ClothSnap | null {
  const c = caches.get(o.id);
  if (!c || c.frames.length <= from || !o.mesh || c.n !== vcount(o.mesh) || c.key !== clothKey(s, o)) return null;
  return { kind: "cloth", id: o.id, key: c.key, n: c.n, from, frames: c.frames.slice(from), x: c.x.slice(), v: c.v.slice(), goalF: c.goal?.f ?? 0, goal: c.goal ? c.goal.x.slice() : null, rot: c.rot.toArray() };
}

/** What taking over frames worked out elsewhere came to: taken, nothing new, a gap before them, or another scene's. */
export type Adopted = "took" | "have" | "gap" | "stale";

/** Takes over a cloth's frames worked out elsewhere (the worker, a file) when they carry on from what is here. */
export function adoptCloth(s: Scene3, o: Obj3, p: ClothSnap): Adopted {
  if (!o.cloth || !o.mesh || p.n !== vcount(o.mesh) || p.key !== clothKey(s, o)) return "stale";
  const c = cacheOf(s, o);
  const have = c.frames.length;
  if (p.from > have) return "gap";
  if (p.from + p.frames.length <= have) return "have";
  for (let i = have - p.from; i < p.frames.length; i++) c.frames.push(p.frames[i]);
  c.x.set(p.x);
  c.v.set(p.v);
  c.goal = p.goal ? { f: p.goalF, x: p.goal } : null;
  c.rot.fromArray(p.rot);
  return "took";
}

/** Frames simulated so far. */
export const clothFrames = (o: Obj3) => caches.get(o.id)?.frames.length ?? 0;

export function clearClothCaches() {
  caches.clear();
}
