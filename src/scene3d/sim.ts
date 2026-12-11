// Simulations over the timeline: rigid bodies (Rapier) and the force fields that push them and the particles.
// Results are cached per frame and worked out forward on demand, so scrubbing back is instant and jumping ahead
// simulates up to that frame. A cache stays valid while nothing it depends on changes (its key is built from the
// bodies, fields, gravity and frame rate); the final render's copy of the scene finds the same cache.
// An active body's place on the scene's first frame is its starting point (`body.rest`); on later frames its
// location and rotation are written by the simulation. Moving it by hand makes that the new starting point.
import RAPIER from "@dimforge/rapier3d-compat";
import * as THREE from "three";
import { evalTrack, trackOf } from "./anim";
import { vcount, type V3 } from "./mesh";
import { byId, defaultPhysics, finalMesh, propDef, setSimHook, type FieldData, type Obj3, type Scene3 } from "./model";
import { applyNla } from "./nla";
import { boneLen, poseMatrices, setRagFn, sortedBones } from "./rig";

const DEG = Math.PI / 180;

// ------------------------------------------------------------ the engine (WebAssembly, loaded on first use)

let R: typeof RAPIER | null = null;
let loadingR: Promise<void> | null = null;
const readyFns = new Set<() => void>();

/** Called once the physics engine has loaded (the scene then needs its frame applied again). */
export const onPhysicsReady = (f: () => void) => readyFns.add(f);

export function physicsReady(): Promise<void> {
  if (R) return Promise.resolve();
  loadingR ??= RAPIER.init().then(() => {
    R = RAPIER;
    readyFns.forEach((f) => f());
  });
  return loadingR;
}

export const hasBodies = (s: Scene3) => s.objs.some((o) => (o.body && o.mesh) || ragBones(o).length);

// ------------------------------------------------------------ transforms at any (fractional) frame

const mat = (pos: number[], rot: number[], scl: number[]) =>
  new THREE.Matrix4().compose(new THREE.Vector3(pos[0], pos[1], pos[2]), new THREE.Quaternion().setFromEuler(new THREE.Euler(rot[0] * DEG, rot[1] * DEG, rot[2] * DEG, "XYZ")), new THREE.Vector3(scl[0], scl[1], scl[2]));

export const animated = (s: Scene3, o: Obj3) => s.tracks.some((t) => t.obj === o.id && (t.prop === "pos" || t.prop === "rot" || t.prop === "scl") && t.keys.length > 1);

/** True when an object or one of its parents moves over time (keys, or a simulation). */
export function moves(s: Scene3, o: Obj3): boolean {
  for (let p: Obj3 | undefined = o; p; p = byId(s, p.parent)) if (animated(s, p) || p.body?.type === "active") return true;
  return false;
}

/** An object's own transform at frame `f` (its keys there; a simulated body's place from the cache). */
function localAt(s: Scene3, o: Obj3, f: number): THREE.Matrix4 {
  if (o.body?.type === "active" && cache) {
    const w = bodyWorld(o.id, f, s);
    if (w) {
      const p = byId(s, o.parent);
      return p ? worldAt(s, p, f).invert().multiply(w) : w;
    }
  }
  const v = (prop: "pos" | "rot" | "scl") => {
    const tr = trackOf(s.tracks, o.id, prop);
    return (tr && evalTrack(tr, f)) || o[prop];
  };
  return mat(v("pos"), v("rot"), v("scl"));
}

/** An object's world matrix at frame `f`. */
export function worldAt(s: Scene3, o: Obj3, f: number): THREE.Matrix4 {
  const m = localAt(s, o, f);
  for (let p = byId(s, o.parent); p; p = byId(s, p.parent)) m.premultiply(localAt(s, p, f));
  return m;
}

// ------------------------------------------------------------ force fields

export interface Field {
  d: FieldData;
  c: THREE.Vector3;
  /** the empty's Z axis */
  axis: THREE.Vector3;
}

export function fieldsAt(s: Scene3, f: number): Field[] {
  const out: Field[] = [];
  for (const o of s.objs) {
    if (!o.field || !o.visible) continue;
    const w = worldAt(s, o, f);
    out.push({ d: o.field, c: new THREE.Vector3().setFromMatrixPosition(w), axis: new THREE.Vector3().setFromMatrixColumn(w, 2).normalize() });
  }
  return out;
}

const hash = (x: number, y: number, z: number, s: number) => {
  let h = (x * 374761393 + y * 668265263 + z * 2147483647 + s * 1274126177) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
};
/** Smooth value noise in -1…1. */
function noise(x: number, y: number, z: number, seed: number): number {
  const ix = Math.floor(x),
    iy = Math.floor(y),
    iz = Math.floor(z);
  const fx = x - ix,
    fy = y - iy,
    fz = z - iz;
  const sx = fx * fx * (3 - 2 * fx),
    sy = fy * fy * (3 - 2 * fy),
    sz = fz * fz * (3 - 2 * fz);
  const l = (a: number, b: number, t: number) => a + (b - a) * t;
  const n = (dx: number, dy: number, dz: number) => hash(ix + dx, iy + dy, iz + dz, seed);
  return (
    l(l(l(n(0, 0, 0), n(1, 0, 0), sx), l(n(0, 1, 0), n(1, 1, 0), sx), sy), l(l(n(0, 0, 1), n(1, 0, 1), sx), l(n(0, 1, 1), n(1, 1, 1), sx), sy), sz) * 2 - 1
  );
}

/** The acceleration the fields give at point p moving at v (time t in seconds), added into `out`. */
export function fieldAccel(fields: Field[], p: THREE.Vector3, v: THREE.Vector3, t: number, out: THREE.Vector3) {
  const d = new THREE.Vector3();
  for (const f of fields) {
    d.copy(p).sub(f.c);
    const dist = d.length();
    const fall = f.d.radius > 0 ? Math.max(0, 1 - dist / f.d.radius) : 1;
    if (fall <= 0) continue;
    const k = f.d.strength * fall;
    switch (f.d.type) {
      case "wind":
        out.addScaledVector(f.axis, k);
        break;
      case "force":
        if (dist > 1e-6) out.addScaledVector(d, k / dist);
        break;
      case "vortex": {
        const tng = new THREE.Vector3().crossVectors(f.axis, d);
        const l = tng.length();
        if (l > 1e-6) out.addScaledVector(tng, k / l);
        break;
      }
      case "turbulence": {
        const sz = Math.max(1e-3, f.d.size);
        const x = p.x / sz,
          y = p.y / sz,
          z = p.z / sz + t * 0.3;
        out.x += k * noise(x, y, z, f.d.seed * 3 + 1);
        out.y += k * noise(x + 31.4, y, z, f.d.seed * 3 + 2);
        out.z += k * noise(x, y + 17.7, z, f.d.seed * 3 + 3);
        break;
      }
      case "drag":
        out.addScaledVector(v, -k);
        break;
    }
  }
}

// ------------------------------------------------------------ rigid bodies

// Every body starts unturned in the engine, its own turn put into its collider: then the bodies' frames all line up
// at the start, so a joint's axis and anchors read the same in both (the engine's joints take one axis for both).
interface Act {
  id: string;
  rb: RAPIER.RigidBody;
  col: RAPIER.Collider;
  mass: number;
  damp: number;
  scl: THREE.Vector3;
  /** the object's turn at the start (in the collider) */
  q0: THREE.Quaternion;
  /** a ragdoll's bone: its armature and bone, the frame the physics takes it over on, its length in the world */
  rag?: RagBone;
}
interface RagBone {
  arm: string;
  bone: string;
  from: number;
  len: number;
  stiff: number;
  /** the body above it (its joint's other side) */
  up: Act | null;
  /** its turn against the bone above in the rest pose, and how far from that it may swing and twist (radians) */
  rel0: THREE.Quaternion;
  swing: number;
  twist: number;
  muscle: number;
  hold: number;
}
interface LiveJoint {
  id: string;
  j: RAPIER.ImpulseJoint;
  /** the bodies it holds (ids), and the force that breaks it */
  a: string;
  b: string | null;
  breakAt: number;
  loadAt: number;
  broken: boolean;
}
interface BodyCache {
  key: string;
  start: number;
  world: RAPIER.World;
  act: Act[];
  kin: { o: Obj3; rb: RAPIER.RigidBody; q0: THREE.Quaternion }[];
  joints: LiveJoint[];
  /** collider handle → body id (for the hits that break joints) */
  owner: Map<number, string>;
  events: RAPIER.EventQueue | null;
  /** joint index → the frame it broke on */
  brokenAt: Map<number, number>;
  /** per frame from `start`: 7 numbers per active body (position, rotation quaternion) */
  frames: Float32Array[];
  /** per frame from `start`: the load each joint carried (N, the frame's mean; when there are joints) */
  loads: Float32Array[];
  scene: Scene3;
  /** the contacts left out (a ragdoll's bones touching at their joints), and the queue the engine needs to ask */
  hooks: RAPIER.PhysicsHooks | null;
  hookQ: RAPIER.EventQueue | null;
}
let cache: BodyCache | null = null;

const startOf = (s: Scene3) => s.start;

/** The rest transform's matrix (in the parent's frame at the start). */
function restWorld(s: Scene3, o: Obj3): THREE.Matrix4 {
  const r = o.body!.rest ?? { pos: o.pos, rot: o.rot };
  const m = mat(r.pos, r.rot, o.scl);
  const p = byId(s, o.parent);
  return p ? worldAt(s, p, startOf(s)).multiply(m) : m;
}

export function bodyKey(s: Scene3): string {
  const ph = s.physics ?? defaultPhysics();
  const parts: unknown[] = [ph, s.fps, s.start];
  for (const o of s.objs) {
    if (o.body && o.mesh) {
      const { rest, ...b } = o.body;
      parts.push(o.id, b, o.body.type === "active" ? rest ?? [o.pos, o.rot] : null, o.scl, o.rev, o.mods, o.parent);
      if (o.body.type === "passive" || o.parent) parts.push(s.tracks.filter((t) => t.obj === o.id || t.obj === o.parent));
    }
    if (o.field) parts.push(o.id, o.field, o.visible, o.pos, o.rot, o.parent, s.tracks.filter((t) => t.obj === o.id));
    if (o.joint) parts.push(o.id, o.joint, o.pos, o.rot, o.scl, o.parent);
    if (ragBones(o).length) {
      // the animation it follows up to the handover (the keyed bones' poses change with the frame: their keys instead)
      const mine = s.tracks.filter((t) => t.obj === o.id || t.obj === o.parent);
      const keyed = new Set(mine.map((t) => /^pose\.(.+)\.(pos|rot|scl)$/.exec(t.prop)?.[1]).filter(Boolean));
      const nla = (o.nla ?? []).map((st) => s.actions?.find((a) => a.id === st.action));
      for (const a of nla) for (const t of a?.tracks ?? []) keyed.add(/^pose\.(.+)\.(pos|rot|scl)$/.exec(t.prop)?.[1]);
      const pose = Object.entries(o.pose ?? {}).filter(([b]) => !keyed.has(b));
      const own = (["pos", "rot", "scl"] as const).map((k) => (mine.some((t) => t.obj === o.id && t.prop === k) ? null : o[k]));
      parts.push(o.id, o.rag, o.arm, o.bcons, o.parent, own, pose, mine, o.nla, nla);
    }
  }
  for (const c of couplers) parts.push(c.key(s));
  return JSON.stringify(parts);
}

function shapeOf(s: Scene3, o: Obj3, scl: THREE.Vector3, active: boolean): RAPIER.ColliderDesc {
  const m = finalMesh(o, false, false, null, s)!;
  const n = vcount(m);
  const pts = new Float32Array(n * 3);
  const min = new THREE.Vector3(Infinity, Infinity, Infinity),
    max = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
  for (let i = 0; i < n; i++) {
    const x = m.v[i * 3] * scl.x,
      y = m.v[i * 3 + 1] * scl.y,
      z = m.v[i * 3 + 2] * scl.z;
    pts[i * 3] = x;
    pts[i * 3 + 1] = y;
    pts[i * 3 + 2] = z;
    min.min(new THREE.Vector3(x, y, z));
    max.max(new THREE.Vector3(x, y, z));
  }
  if (!n) return R!.ColliderDesc.ball(0.05);
  const c = min.clone().add(max).multiplyScalar(0.5);
  const hx = Math.max(1e-3, (max.x - min.x) / 2),
    hy = Math.max(1e-3, (max.y - min.y) / 2),
    hz = Math.max(1e-3, (max.z - min.z) / 2);
  const box = () => R!.ColliderDesc.cuboid(hx, hy, hz).setTranslation(c.x, c.y, c.z);
  switch (o.body!.shape) {
    case "box":
      return box();
    case "sphere":
      return R!.ColliderDesc.ball(Math.max(hx, hy, hz)).setTranslation(c.x, c.y, c.z);
    case "capsule": {
      const r = Math.max(hx, hz);
      return R!.ColliderDesc.capsule(Math.max(1e-3, hy - r), r).setTranslation(c.x, c.y, c.z);
    }
    case "cylinder":
      return R!.ColliderDesc.cylinder(hy, Math.max(hx, hz)).setTranslation(c.x, c.y, c.z);
    case "mesh": {
      // moving bodies collide by their convex hull
      if (active) return R!.ColliderDesc.convexHull(pts) ?? box();
      const idx: number[] = [];
      for (const f of m.f) for (let k = 1; k + 1 < f.length; k++) idx.push(f[0], f[k], f[k + 1]);
      return R!.ColliderDesc.trimesh(pts, new Uint32Array(idx));
    }
    default:
      return R!.ColliderDesc.convexHull(pts) ?? box();
  }
}

function buildCache(s: Scene3, key: string): BodyCache {
  const ph = s.physics ?? defaultPhysics();
  const world = new R!.World({ x: ph.gravity[0], y: ph.gravity[1], z: ph.gravity[2] });
  world.timestep = 1 / (s.fps * Math.max(1, ph.substeps));
  const act: Act[] = [];
  const kin: BodyCache["kin"] = [];
  const t = new THREE.Vector3(),
    q = new THREE.Quaternion(),
    sc = new THREE.Vector3();
  const rbs = new Map<string, { rb: RAPIER.RigidBody; t: THREE.Vector3 }>();
  const owner = new Map<number, string>();
  // bodies whose hits can break a joint report them
  const breakable = new Map<string, number>();
  for (const o of s.objs) {
    const j = o.joint;
    if (!j || !(j.breakAt > 0)) continue;
    for (const id of [j.a, j.b]) if (id) breakable.set(id, Math.min(breakable.get(id) ?? Infinity, j.breakAt));
  }
  for (const o of s.objs) {
    if (!o.body || !o.mesh) continue;
    const b = o.body;
    const active = b.type === "active";
    const moving = !active && moves(s, o);
    (active ? restWorld(s, o) : worldAt(s, o, s.start)).decompose(t, q, sc);
    const desc = (active ? R!.RigidBodyDesc.dynamic() : moving ? R!.RigidBodyDesc.kinematicPositionBased() : R!.RigidBodyDesc.fixed())
      .setTranslation(t.x, t.y, t.z)
      .setLinearDamping(b.damp)
      .setAngularDamping(b.angDamp);
    if (active) desc.setCcdEnabled(true);
    const rb = world.createRigidBody(desc);
    const cd = shapeOf(s, o, sc.clone(), active).setFriction(b.friction).setRestitution(b.bounce);
    // the object's turn goes into the collider
    const ct = new THREE.Vector3(cd.translation.x, cd.translation.y, cd.translation.z).applyQuaternion(q);
    const cr = q.clone().multiply(new THREE.Quaternion(cd.rotation.x, cd.rotation.y, cd.rotation.z, cd.rotation.w));
    cd.setTranslation(ct.x, ct.y, ct.z).setRotation({ x: cr.x, y: cr.y, z: cr.z, w: cr.w });
    if (active) cd.setMass(Math.max(1e-4, b.mass));
    const lim = breakable.get(o.id);
    if (lim !== undefined) cd.setActiveEvents(R!.ActiveEvents.CONTACT_FORCE_EVENTS).setContactForceEventThreshold(lim);
    const col = world.createCollider(cd, rb);
    owner.set(col.handle, o.id);
    rbs.set(o.id, { rb, t: t.clone() });
    if (active) act.push({ id: o.id, rb, col, mass: Math.max(1e-4, b.mass), damp: b.damp, scl: sc.clone(), q0: q.clone() });
    else if (moving) kin.push({ o, rb, q0: q.clone() });
  }
  const skip = new Set<string>();
  ragBuild(s, world, act, owner, skip);
  const joints = makeJoints(s, world, rbs);
  const pair = (a: number, b: number) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  const hooks: RAPIER.PhysicsHooks | null = skip.size
    ? { filterContactPair: (a, b) => (skip.has(pair(a, b)) ? null : R!.SolverFlags.COMPUTE_IMPULSE), filterIntersectionPair: () => true }
    : null;
  const c: BodyCache = {
    key,
    start: s.start,
    world,
    act,
    kin,
    joints,
    owner,
    events: breakable.size ? new R!.EventQueue(true) : null,
    brokenAt: new Map(),
    frames: [],
    loads: [],
    scene: s,
    hooks,
    hookQ: hooks && !breakable.size ? new R!.EventQueue(true) : null,
  };
  c.frames.push(snapshot(c));
  c.loads.push(new Float32Array(joints.length));
  return c;
}

// ------------------------------------------------------------ ragdolls

/** A ragdoll's bodies: its armature's bones that move the mesh and have a length (parents first). */
function ragBones(o: Obj3) {
  return o.rag?.on && o.arm ? sortedBones(o.arm).filter((b) => b.deform && boneLen(b) > 1e-4) : [];
}
const ragId = (arm: string, bone: string) => `rag:${arm}:${bone}`;

/** The armature's bones in the world at frame `f` (sub-frames too) as its animation has them. */
function animBones(s: Scene3, o: Obj3, f: number): Map<string, THREE.Matrix4> {
  const c: Obj3 = { ...o, pose: structuredClone(o.pose ?? {}), rag: undefined };
  if (c.nla?.length) applyNla(s, c, f, propDef);
  for (const tr of s.tracks) {
    if (tr.obj !== o.id || !tr.prop.startsWith("pose.")) continue;
    const v = evalTrack(tr, f);
    if (v) propDef(tr.prop)?.set(c, v);
  }
  const arm = worldAt(s, o, f);
  const out = poseMatrices(c, false, s);
  for (const m of out.values()) m.premultiply(arm);
  return out;
}

/** The distance between segments ab and cd. */
function segDist(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, d: THREE.Vector3): number {
  const u = b.clone().sub(a),
    v = d.clone().sub(c),
    w = a.clone().sub(c);
  const A = u.dot(u),
    B = u.dot(v),
    C = v.dot(v),
    D = u.dot(w),
    E = v.dot(w);
  const den = A * C - B * B;
  let sN = den < 1e-12 ? 0 : (B * E - C * D) / den;
  sN = Math.max(0, Math.min(1, sN));
  let tN = C < 1e-12 ? 0 : (B * sN + E) / C;
  if (tN < 0 || tN > 1) {
    tN = Math.max(0, Math.min(1, tN));
    sN = A < 1e-12 ? 0 : Math.max(0, Math.min(1, (B * tN - D) / A));
  }
  return a.clone().addScaledVector(u, sN).distanceTo(c.clone().addScaledVector(v, tN));
}

/**
 * The ragdolls' bodies: a capsule along each bone, held to the nearest bone above it at its head. They follow the
 * animation (driven, pushing what they hit) up to the handover. They hit everything else, other ragdolls too, and
 * (if asked) their own bones, except the ones touching in the rest pose (at the joints): those pairs go in `skip`.
 */
function ragBuild(s: Scene3, world: RAPIER.World, act: Act[], owner: Map<number, string>, skip: Set<string>) {
  const t = new THREE.Vector3(),
    q = new THREE.Quaternion(),
    sc = new THREE.Vector3();
  const v = (x: THREE.Vector3) => ({ x: x.x, y: x.y, z: x.z });
  for (const o of s.objs) {
    const bones = ragBones(o);
    if (!bones.length) continue;
    const r = o.rag!;
    const at = animBones(s, o, s.start);
    const rest = poseMatrices(o, true, s);
    const deg = Math.PI / 180;
    const size = bones.map((b) => {
      at.get(b.id)!.decompose(t, q, sc);
      const len = boneLen(b) * sc.y;
      const rad = Math.max(1e-3, (len * Math.max(0.01, r.thick)) / 2);
      return { len, rad, vol: Math.PI * rad * rad * len + (4 / 3) * Math.PI * rad ** 3 };
    });
    const sum = size.reduce((a, x) => a + x.vol, 0);
    const placed = new Map<string, { rb: RAPIER.RigidBody; t: THREE.Vector3; mass: number; len: number; a: Act; col: number; seg: [THREE.Vector3, THREE.Vector3]; rad: number }>();
    bones.forEach((b, i) => {
      at.get(b.id)!.decompose(t, q, sc);
      const { len, rad } = size[i];
      const mass = Math.max(1e-3, (Math.max(0.01, r.mass) * size[i].vol) / sum);
      const driven = r.from > s.start;
      const rb = world.createRigidBody(
        (driven ? R!.RigidBodyDesc.kinematicPositionBased() : R!.RigidBodyDesc.dynamic()).setTranslation(t.x, t.y, t.z).setLinearDamping(0.05).setAngularDamping(0.5).setCcdEnabled(true),
      );
      // along the bone (its Y) from the head, turned as the bone is at the start
      const ct = new THREE.Vector3(0, len / 2, 0).applyQuaternion(q);
      const cd = R!.ColliderDesc.capsule(Math.max(1e-3, len / 2 - rad), rad)
        .setTranslation(ct.x, ct.y, ct.z)
        .setRotation({ x: q.x, y: q.y, z: q.z, w: q.w })
        .setFriction(r.friction)
        .setRestitution(r.bounce)
        .setMass(mass)
        .setActiveHooks(R!.ActiveHooks.FILTER_CONTACT_PAIRS);
      const col = world.createCollider(cd, rb);
      const id = ragId(o.id, b.id);
      owner.set(col.handle, id);
      const rg: RagBone = {
        arm: o.id,
        bone: b.id,
        from: r.from,
        len,
        stiff: Math.max(0, r.stiff),
        up: null,
        rel0: new THREE.Quaternion(),
        swing: Math.max(0, r.swing ?? 180) * deg,
        twist: Math.max(0, r.twist ?? 180) * deg,
        muscle: Math.max(0, r.muscle ?? 0),
        hold: Math.max(0, r.hold ?? 0),
      };
      const a: Act = { id, rb, col, mass, damp: 0.05, scl: sc.clone(), q0: q.clone(), rag: rg };
      act.push(a);
      const tail = new THREE.Vector3(0, len, 0).applyQuaternion(q).add(t);
      placed.set(b.id, { rb, t: t.clone(), mass, len, a, col: col.handle, seg: [t.clone(), tail], rad });
    });
    const by = new Map(o.arm!.bones.map((b) => [b.id, b]));
    for (const b of bones) {
      let p = b.parent ? by.get(b.parent) : undefined;
      while (p && !placed.has(p.id)) p = p.parent ? by.get(p.parent) : undefined;
      if (!p) continue;
      const A = placed.get(p.id)!,
        B = placed.get(b.id)!;
      world.createImpulseJoint(R!.JointData.spherical(v(B.t.clone().sub(A.t)), { x: 0, y: 0, z: 0 }), A.rb, B.rb, true);
      const rg = B.a.rag!;
      rg.up = A.a;
      const qp = new THREE.Quaternion(),
        qc = new THREE.Quaternion();
      rest.get(p.id)?.decompose(t, qp, sc);
      rest.get(b.id)?.decompose(t, qc, sc);
      rg.rel0.copy(qp.invert().multiply(qc));
    }
    // the pairs of its own bones that never touch: all of them when it does not hit itself, else the ones touching
    // at the start (joined, or side by side at a joint)
    const ps = [...placed.values()];
    for (let i = 0; i < ps.length; i++)
      for (let j = i + 1; j < ps.length; j++) {
        const A = ps[i],
          B = ps[j];
        const near = segDist(A.seg[0], A.seg[1], B.seg[0], B.seg[1]) < (A.rad + B.rad) * 1.15;
        if (r.self === false || near || A.a.rag!.up === B.a || B.a.rag!.up === A.a) skip.add(A.col < B.col ? `${A.col}|${B.col}` : `${B.col}|${A.col}`);
      }
  }
}

const turnVec = (d: THREE.Quaternion, out: THREE.Vector3) => {
  // the rotation as axis × angle (the short way)
  if (d.w < 0) d.set(-d.x, -d.y, -d.z, -d.w);
  const ang = 2 * Math.acos(Math.min(1, d.w));
  const sn = Math.sqrt(Math.max(0, 1 - d.w * d.w));
  return sn > 1e-9 ? out.set(d.x, d.y, d.z).multiplyScalar(ang / sn) : out.set(0, 0, 0);
};

/** A bone's turn in the world as its body has it. */
const boneTurn = (a: Act, out: THREE.Quaternion) => {
  const r = a.rb.rotation();
  return out.set(r.x, r.y, r.z, r.w).multiply(a.q0);
};

/** Clamps an angle-axis rotation (unit quaternion) to `lim` radians; true when it was further. */
function clampTurn(q: THREE.Quaternion, lim: number): boolean {
  if (q.w < 0) q.set(-q.x, -q.y, -q.z, -q.w);
  const ang = 2 * Math.acos(Math.min(1, q.w));
  if (ang <= lim + 1e-6) return false;
  const sn = Math.sqrt(Math.max(1e-12, 1 - q.w * q.w));
  const k = Math.sin(lim / 2) / sn;
  q.set(q.x * k, q.y * k, q.z * k, Math.cos(lim / 2));
  return true;
}

/**
 * After a step: the ragdolls' joints kept within their angles. A bone swung or twisted further from its rest pose
 * (against the bone above it) than it may is turned back to the limit about its head (where its joint is), and loses
 * the turning that took it further.
 */
function ragLimit(c: BodyCache) {
  const P = new THREE.Quaternion(),
    C = new THREE.Quaternion(),
    d = new THREE.Quaternion(),
    tw = new THREE.Quaternion(),
    sw = new THREE.Quaternion(),
    frame = new THREE.Quaternion(),
    ax = new THREE.Vector3(),
    wr = new THREE.Vector3();
  for (const a of c.act) {
    const rg = a.rag;
    const up = rg?.up;
    if (!rg || !up || a.rb.isKinematic() || up.rb.isKinematic() || (rg.swing >= Math.PI && rg.twist >= Math.PI)) continue;
    boneTurn(up, P);
    boneTurn(a, C);
    // the turn from the rest pose, in the bone's rest frame below the one above: a swing after a twist about its length
    frame.copy(P).multiply(rg.rel0);
    d.copy(frame).invert().multiply(C);
    if (d.w < 0) d.set(-d.x, -d.y, -d.z, -d.w);
    const tl = Math.hypot(d.y, d.w);
    if (tl < 1e-9) tw.identity();
    else tw.set(0, d.y / tl, 0, d.w / tl);
    sw.copy(d).multiply(tw.clone().invert());
    const swOut = clampTurn(sw, rg.swing);
    const twOut = clampTurn(tw, rg.twist);
    if (!swOut && !twOut) continue;
    const nq = frame.clone().multiply(sw).multiply(tw);
    const body = nq.clone().multiply(a.q0.clone().invert());
    a.rb.setRotation({ x: body.x, y: body.y, z: body.z, w: body.w }, true);
    // the turning against the bone above that went further out: taken off
    const w1 = a.rb.angvel(),
      w0 = up.rb.angvel();
    wr.set(w1.x - w0.x, w1.y - w0.y, w1.z - w0.z);
    const away = (axis: THREE.Vector3) => {
      const k = wr.dot(axis);
      if (k > 0) wr.addScaledVector(axis, -k);
    };
    if (swOut) away(turnVec(sw.clone(), ax).applyQuaternion(frame).normalize());
    if (twOut) away(turnVec(tw.clone(), ax).applyQuaternion(frame.clone().multiply(sw)).normalize());
    a.rb.setAngvel({ x: w0.x + wr.x, y: w0.y + wr.y, z: w0.z + wr.z }, true);
  }
}

/**
 * Before a step to frame `f`: the ragdolls' bones still driven go to their animated places; past the handover they
 * are given to the physics, with the speed the animation had.
 */
function ragDrive(c: BodyCache, s: Scene3, f: number, h: number) {
  const got = new Map<string, Map<string, THREE.Matrix4>>();
  const at = (arm: Obj3, ff: number) => {
    const k = `${arm.id}@${ff}`;
    let m = got.get(k);
    if (!m) got.set(k, (m = animBones(s, arm, ff)));
    return m;
  };
  const t = new THREE.Vector3(),
    q = new THREE.Quaternion(),
    sc = new THREE.Vector3();
  const qi = new THREE.Quaternion();
  const dt = c.world.timestep;
  for (const a of c.act) {
    const rg = a.rag;
    if (!rg) continue;
    if (!a.rb.isKinematic()) {
      ragMuscle(a, rg, f, dt, s, at);
      // stiff joints: the turning of a bone against the one above it calmed (their turns drawn together)
      const up = rg.up && rg.stiff > 0 ? rg.up : undefined;
      if (!up || up.rb.isKinematic()) continue;
      const k = 1 - Math.exp(-dt * rg.stiff * 40);
      const w1 = a.rb.angvel(),
        w0 = up.rb.angvel();
      const m = a.mass + up.mass;
      const wc = { x: (w1.x * a.mass + w0.x * up.mass) / m, y: (w1.y * a.mass + w0.y * up.mass) / m, z: (w1.z * a.mass + w0.z * up.mass) / m };
      const to = (w: RAPIER.Vector, rb: RAPIER.RigidBody) => rb.setAngvel({ x: w.x + (wc.x - w.x) * k, y: w.y + (wc.y - w.y) * k, z: w.z + (wc.z - w.z) * k }, true);
      to(w1, a.rb);
      to(w0, up.rb);
      continue;
    }
    const arm = byId(s, rg.arm);
    if (!arm) continue;
    if (f <= rg.from + 1e-6) {
      const m = at(arm, f).get(rg.bone);
      if (!m) continue;
      m.decompose(t, q, sc);
      q.multiply(qi.copy(a.q0).invert());
      a.rb.setNextKinematicTranslation({ x: t.x, y: t.y, z: t.z });
      a.rb.setNextKinematicRotation({ x: q.x, y: q.y, z: q.z, w: q.w });
      continue;
    }
    // handed over: off with the speed its middle and its turn had
    const m1 = at(arm, f - h).get(rg.bone),
      m0 = at(arm, f - 2 * h).get(rg.bone);
    a.rb.setBodyType(R!.RigidBodyType.Dynamic, true);
    if (!m0 || !m1) continue;
    const mid = (m: THREE.Matrix4) => new THREE.Vector3(0, rg.len / 2 / Math.max(1e-9, a.scl.y), 0).applyMatrix4(m);
    const lv = mid(m1).sub(mid(m0)).divideScalar(dt);
    const q0 = new THREE.Quaternion(),
      q1 = new THREE.Quaternion();
    m0.decompose(t, q0, sc);
    m1.decompose(t, q1, sc);
    const d = q1.multiply(q0.invert());
    if (d.w < 0) d.set(-d.x, -d.y, -d.z, -d.w);
    const ang = 2 * Math.acos(Math.min(1, d.w));
    const sn = Math.sqrt(Math.max(0, 1 - d.w * d.w));
    const av = sn > 1e-9 ? new THREE.Vector3(d.x, d.y, d.z).multiplyScalar(ang / sn / dt) : new THREE.Vector3();
    a.rb.setLinvel({ x: lv.x, y: lv.y, z: lv.z }, true);
    a.rb.setAngvel({ x: av.x, y: av.y, z: av.z }, true);
  }
}

/**
 * An active ragdoll: its muscles turn each bone toward the pose the animation has it in against the bone above it,
 * and its top bones are held toward where the animation has them (the hold): it reacts to hits and stays on its feet.
 */
function ragMuscle(a: Act, rg: RagBone, f: number, dt: number, s: Scene3, at: (arm: Obj3, f: number) => Map<string, THREE.Matrix4>) {
  const up = rg.up;
  const pull = up ? rg.muscle : rg.hold;
  if (!(pull > 0) || (up && up.rb.isKinematic())) return;
  const arm = byId(s, rg.arm);
  const mc = arm && at(arm, f).get(rg.bone);
  if (!mc) return;
  const t = new THREE.Vector3(),
    sc = new THREE.Vector3(),
    Ca = new THREE.Quaternion(),
    C = boneTurn(a, new THREE.Quaternion()),
    want = new THREE.Quaternion(),
    e = new THREE.Vector3();
  mc.decompose(t, Ca, sc);
  let w0 = { x: 0, y: 0, z: 0 };
  if (up) {
    // the animated turn against the bone above, on the bone above as it is now
    const mp = at(arm!, f).get(up.rag!.bone);
    if (!mp) return;
    const Pa = new THREE.Quaternion();
    mp.decompose(sc.clone(), Pa, sc.clone());
    want.copy(boneTurn(up, new THREE.Quaternion())).multiply(Pa.invert().multiply(Ca));
    w0 = up.rb.angvel();
  } else {
    want.copy(Ca);
    // and its place: toward the animated one
    const p = a.rb.translation(),
      v = a.rb.linvel();
    const kl = 1 - Math.exp(-dt * pull * 30);
    const lv = t.clone().sub(new THREE.Vector3(p.x, p.y, p.z)).multiplyScalar(pull * 12);
    a.rb.setLinvel({ x: v.x + (lv.x - v.x) * kl, y: v.y + (lv.y - v.y) * kl, z: v.z + (lv.z - v.z) * kl }, true);
  }
  turnVec(want.multiply(C.invert()), e);
  const w = a.rb.angvel();
  const tx = w0.x + e.x * pull * 20,
    ty = w0.y + e.y * pull * 20,
    tz = w0.z + e.z * pull * 20;
  const k = 1 - Math.exp(-dt * pull * 50);
  a.rb.setAngvel({ x: w.x + (tx - w.x) * k, y: w.y + (ty - w.y) * k, z: w.z + (tz - w.z) * k }, true);
}

/** The frame each scene was last put at (its sub-frame: for the ragdolls' poses). */
const frameOf = new WeakMap<Scene3, number>();

/** A ragdoll's pose past the handover: its bones where the physics has them (blended from the animated ones). */
setRagFn((s, o, mats) => {
  const r = o.rag!;
  const f = frameOf.get(s) ?? s.frame;
  if (!cache || !R || f <= r.from) return;
  const bones = ragBones(o);
  if (!bones.length) return;
  const w = r.blend > 0 ? Math.min(1, (f - r.from) / r.blend) : 1;
  const inv = worldAt(s, o, f).invert();
  const old = new Map([...mats].map(([k, m]) => [k, m.clone()]));
  const body = new Set(bones.map((b) => b.id));
  const ta = new THREE.Vector3(),
    qa2 = new THREE.Quaternion(),
    sa = new THREE.Vector3(),
    tb = new THREE.Vector3(),
    qb = new THREE.Quaternion(),
    sb = new THREE.Vector3();
  for (const b of sortedBones(o.arm!)) {
    const anim = old.get(b.id);
    if (!anim) continue;
    const pw = body.has(b.id) ? bodyWorld(ragId(o.id, b.id), f, s) : null;
    if (pw) {
      anim.decompose(ta, qa2, sa);
      inv.clone().multiply(pw).decompose(tb, qb, sb);
      mats.set(b.id, new THREE.Matrix4().compose(ta.lerp(tb, w), qa2.slerp(qb, w), sa));
    } else if (b.parent && mats.has(b.parent)) {
      // carried along by the bone above it
      mats.set(b.id, mats.get(b.parent)!.clone().multiply(old.get(b.parent)!.clone().invert()).multiply(anim));
    }
  }
});

/** The joints of the scene, at their empties' places at the start (joints to objects with no body are skipped). */
function makeJoints(s: Scene3, world: RAPIER.World, rbs: Map<string, { rb: RAPIER.RigidBody; t: THREE.Vector3 }>): LiveJoint[] {
  const out: LiveJoint[] = [];
  let ground: RAPIER.RigidBody | null = null;
  const t = new THREE.Vector3(),
    q = new THREE.Quaternion(),
    sc = new THREE.Vector3();
  for (const o of s.objs) {
    const j = o.joint;
    if (!j || !j.a || j.a === j.b) continue;
    const A = rbs.get(j.a);
    let B = j.b ? rbs.get(j.b) : undefined;
    if (!A || (j.b && !B)) continue;
    if (!B) {
      // held to the world: a still body at the origin
      ground ??= world.createRigidBody(R!.RigidBodyDesc.fixed());
      B = { rb: ground, t: new THREE.Vector3() };
    }
    worldAt(s, o, s.start).decompose(t, q, sc);
    const axis = new THREE.Vector3(0, 0, 1).applyQuaternion(q).normalize();
    const a1 = t.clone().sub(A.t),
      a2 = t.clone().sub(B.t);
    const v = (x: THREE.Vector3) => ({ x: x.x, y: x.y, z: x.z });
    let jd: RAPIER.JointData;
    switch (j.type) {
      case "hinge":
        jd = R!.JointData.revolute(v(a1), v(a2), v(axis));
        break;
      case "slider":
        jd = R!.JointData.prismatic(v(a1), v(a2), v(axis));
        break;
      case "point":
        jd = R!.JointData.spherical(v(a1), v(a2));
        break;
      case "spring":
        jd = R!.JointData.spring(0, Math.max(0, j.stiff), Math.max(0, j.damp), v(a1), v(a2));
        break;
      case "rope": {
        // between the bodies' middles (held to the world: at the empty)
        const b2 = j.b ? new THREE.Vector3() : a2;
        const len = j.length && j.length > 0 ? j.length : (j.b ? B.t : t).distanceTo(A.t);
        jd = R!.JointData.rope(Math.max(1e-3, len), v(new THREE.Vector3()), v(b2));
        break;
      }
      default:
        jd = R!.JointData.fixed(v(a1), { x: 0, y: 0, z: 0, w: 1 }, v(a2), { x: 0, y: 0, z: 0, w: 1 });
    }
    const lj = world.createImpulseJoint(jd, A.rb, B.rb, true);
    // (the engine reads a hinge's limits only off the joint once it is made)
    if (j.limit && (j.type === "hinge" || j.type === "slider")) {
      const k = j.type === "hinge" ? DEG : 1;
      (lj as RAPIER.RevoluteImpulseJoint).setLimits(Math.min(j.lo, j.hi) * k, Math.max(j.lo, j.hi) * k);
    }
    lj.setContactsEnabled(!!j.collide);
    out.push({ id: o.id, j: lj, a: j.a, b: j.b, breakAt: j.breakAt, loadAt: j.loadAt ?? 0, broken: false });
  }
  return out;
}

/** Breaks the joints whose bodies were hit harder than they hold (after a step). */
function breakJoints(c: BodyCache, frame: number) {
  if (!c.events) return;
  const hit = new Map<string, number>();
  c.events.drainContactForceEvents((e) => {
    const f = e.totalForceMagnitude();
    for (const hd of [e.collider1(), e.collider2()]) {
      const id = c.owner.get(hd);
      if (id) hit.set(id, Math.max(hit.get(id) ?? 0, f));
    }
  });
  if (!hit.size) return;
  c.joints.forEach((lj, i) => {
    if (lj.broken || !(lj.breakAt > 0)) return;
    const f = Math.max(hit.get(lj.a) ?? 0, lj.b ? hit.get(lj.b) ?? 0 : 0);
    if (f <= lj.breakAt) return;
    lj.broken = true;
    c.world.removeImpulseJoint(lj.j, true);
    c.brokenAt.set(i, frame);
  });
}

// The load on each joint, from how its bodies moved over a step: what moved them that was not gravity, the fields,
// the air or a contact was the joints. A body held by one joint takes it all from that joint; going in from the free
// ends of a chain (or any tree of joints), each joint then carries what the bodies beyond it need. Where joints make
// a loop, the bodies' remainder is shared between the joints left.
function jointLoads(c: BodyCache, h: number, v0: Float32Array, field: Float32Array | null, g: THREE.Vector3, ext: Float32Array | null): Float32Array {
  const out = new Float32Array(c.joints.length);
  const idx = new Map(c.act.map((a, i) => [a.id, i]));
  const res = c.act.map(() => new THREE.Vector3());
  const nv = new THREE.Vector3(),
    pt = new THREE.Vector3(),
    rel = new THREE.Vector3();
  c.act.forEach((a, i) => {
    const v = a.rb.linvel();
    const r = res[i];
    // what the joints and contacts gave it: its change of momentum, less gravity, fields and the air
    r.set(v.x - v0[i * 3], v.y - v0[i * 3 + 1], v.z - v0[i * 3 + 2]).multiplyScalar(a.mass);
    r.addScaledVector(g, -a.mass * h);
    if (field) (r.x -= field[i * 3] * h), (r.y -= field[i * 3 + 1] * h), (r.z -= field[i * 3 + 2] * h);
    // (and the pushes of the coupled simulations)
    if (ext) (r.x -= ext[i * 3]), (r.y -= ext[i * 3 + 1]), (r.z -= ext[i * 3 + 2]);
    r.x += v.x * a.damp * h * a.mass;
    r.y += v.y * a.damp * h * a.mass;
    r.z += v.z * a.damp * h * a.mass;
    // less the contacts' pushes, and their friction (the engine does not tell it: Coulomb's, from how they slide)
    const stick: { n: THREE.Vector3; cap: number }[] = [];
    c.world.contactPairsWith(a.col, (other) => {
      c.world.contactPair(a.col, other, (man, flipped) => {
        let sum = 0;
        for (let k = 0; k < man.numContacts(); k++) sum += man.contactImpulse(k);
        if (!sum) return;
        const m = man.normal();
        // (the normal goes from the pair's first to its second: here, from the body out)
        nv.set(m.x, m.y, m.z);
        if (flipped) nv.negate();
        r.addScaledVector(nv, sum);
        const ns = man.numSolverContacts();
        if (!ns) return;
        pt.set(0, 0, 0);
        for (let k = 0; k < ns; k++) {
          const q = man.solverContactPoint(k);
          if (q) pt.x += q.x / ns, (pt.y += q.y / ns), (pt.z += q.z / ns);
        }
        const mu = (a.col.friction() + other.friction()) / 2;
        const va = a.rb.velocityAtPoint(pt);
        const ob = other.parent();
        const vb = ob ? ob.velocityAtPoint(pt) : { x: 0, y: 0, z: 0 };
        rel.set(va.x - vb.x, va.y - vb.y, va.z - vb.z);
        rel.addScaledVector(nv, -nv.dot(rel));
        const sl = rel.length();
        // sliding: against the way it slides; held: as much of what is left along the surface as it can take
        if (sl > 1e-3) r.addScaledVector(rel, (mu * sum) / sl);
        else stick.push({ n: nv.clone(), cap: mu * sum });
      });
    });
    for (const { n, cap } of stick) {
      rel.copy(r).addScaledVector(n, -n.dot(r));
      const l = rel.length();
      if (l > 1e-12) r.addScaledVector(rel, -Math.min(1, cap / l));
    }
  });
  const live = c.joints.map((lj) => !lj.broken);
  const ends = c.joints.map((lj) => [idx.get(lj.a) ?? -1, lj.b ? idx.get(lj.b) ?? -1 : -1]);
  const deg = new Int32Array(c.act.length);
  ends.forEach((e, q) => live[q] && e.forEach((i) => i >= 0 && deg[i]++));
  const todo = new Set<number>(c.joints.map((_, q) => q).filter((q) => live[q] && ends[q].some((i) => i >= 0)));
  const stack: number[] = [];
  deg.forEach((d, i) => d === 1 && stack.push(i));
  while (stack.length) {
    const i = stack.pop()!;
    if (deg[i] !== 1) continue;
    const q = [...todo].find((x) => ends[x].includes(i));
    if (q === undefined) continue;
    todo.delete(q);
    deg[i] = 0;
    // all of the body's remainder came through this joint; the body at its other end gave it
    const J = res[i].clone();
    out[q] = J.length() / h;
    const k = ends[q][0] === i ? ends[q][1] : ends[q][0];
    if (k >= 0 && k !== i) {
      res[k].add(J);
      if (--deg[k] === 1) stack.push(k);
    }
  }
  for (const q of todo) for (const i of ends[q]) if (i >= 0 && deg[i] > 0) out[q] = Math.max(out[q], res[i].length() / deg[i] / h);
  return out;
}

/** The load the joint (by its empty's id) carried on frame f, N (the frame's mean). */
export function jointLoad(id: string, f: number): number | null {
  const c = cache;
  if (!c) return null;
  const q = c.joints.findIndex((lj) => lj.id === id);
  const k = Math.round(f) - c.start;
  if (q < 0 || k < 0 || k >= c.loads.length) return null;
  return c.loads[k][q];
}

/** The joint empties that have broken by frame f. */
export function brokenJoints(f: number): Set<string> {
  const out = new Set<string>();
  if (!cache) return out;
  for (const [i, at] of cache.brokenAt) if (at <= f) out.add(cache.joints[i].id);
  return out;
}

const qa = new THREE.Quaternion();
function snapshot(c: BodyCache): Float32Array {
  const out = new Float32Array(c.act.length * 7);
  c.act.forEach((a, i) => {
    const p = a.rb.translation(),
      r = a.rb.rotation();
    // the object's turn: the body's since the start, after its own at the start
    qa.set(r.x, r.y, r.z, r.w).multiply(a.q0);
    out.set([p.x, p.y, p.z, qa.x, qa.y, qa.z, qa.w], i * 7);
  });
  return out;
}

/** Simulates one more frame. */
function stepFrame(c: BodyCache, s: Scene3) {
  const ph = s.physics ?? defaultPhysics();
  const n = Math.max(1, ph.substeps);
  const f0 = c.start + c.frames.length - 1;
  const hasFields = s.objs.some((o) => o.field);
  const t = new THREE.Vector3(),
    q = new THREE.Quaternion(),
    sc = new THREE.Vector3();
  const h = c.world.timestep;
  const g = new THREE.Vector3(...ph.gravity);
  const loads = new Float32Array(c.joints.length);
  const v0 = new Float32Array(c.act.length * 3);
  const field = hasFields ? new Float32Array(c.act.length * 3) : null;
  // the simulations coupled to the bodies: they step between the bodies' steps, seeing them where they are, and push
  const cp = couplers.length ? coupling(c, s, f0 + 1) : null;
  for (let k = 1; k <= n; k++) {
    const f = f0 + k / n;
    const ext = cp ? cp.upTo(k / n) : null;
    ragDrive(c, s, f, 1 / n);
    for (const { o, rb, q0 } of c.kin) {
      worldAt(s, o, f).decompose(t, q, sc);
      q.multiply(q0.clone().invert());
      rb.setNextKinematicTranslation({ x: t.x, y: t.y, z: t.z });
      rb.setNextKinematicRotation({ x: q.x, y: q.y, z: q.z, w: q.w });
    }
    if (hasFields) {
      const fields = fieldsAt(s, f);
      const a = new THREE.Vector3();
      for (const b of c.act) {
        const p = b.rb.translation(),
          v = b.rb.linvel();
        a.set(0, 0, 0);
        fieldAccel(fields, t.set(p.x, p.y, p.z), new THREE.Vector3(v.x, v.y, v.z), f / s.fps, a);
        b.rb.resetForces(false);
        b.rb.addForce({ x: a.x * b.mass, y: a.y * b.mass, z: a.z * b.mass }, true);
        if (field) field.set([a.x * b.mass, a.y * b.mass, a.z * b.mass], c.act.indexOf(b) * 3);
      }
    }
    if (c.joints.length)
      c.act.forEach((a, i) => {
        const v = a.rb.linvel();
        v0.set([v.x, v.y, v.z], i * 3);
      });
    if (c.events) {
      c.world.step(c.events, c.hooks ?? undefined);
      breakJoints(c, f0 + 1);
    } else if (c.hookQ) c.world.step(c.hookQ, c.hooks ?? undefined);
    else c.world.step();
    ragLimit(c);
    if (c.joints.length) {
      const l = jointLoads(c, h, v0, field, g, ext);
      for (let q2 = 0; q2 < l.length; q2++) loads[q2] += l[q2] / n;
    }
  }
  // joints that carried more than they hold, over the frame, give way
  c.joints.forEach((lj, i) => {
    if (lj.broken || !(lj.loadAt > 0) || loads[i] <= lj.loadAt) return;
    lj.broken = true;
    c.world.removeImpulseJoint(lj.j, true);
    c.brokenAt.set(i, f0 + 1);
  });
  cp?.finish();
  c.frames.push(snapshot(c));
  c.loads.push(loads);
}

/**
 * The coupled simulations' frame f: `upTo(t)` runs their steps up to that share of the frame (with the bodies where
 * they are now) and gives the bodies their pushes; it returns the impulses given, 3 per active body.
 */
function coupling(c: BodyCache, s: Scene3, f: number) {
  const got = new Map<number, { js: [THREE.Vector3, THREE.Vector3][]; sum: THREE.Vector3; v: THREE.Vector3; w: number }>();
  const index = new Map(c.act.map((a, i) => [a.id, i]));
  const free = new Float32Array(c.act.length * 3);
  const push: Push = (id, j, at, v) => {
    const i = index.get(id);
    if (i === undefined) return;
    if (!v) {
      c.act[i].rb.applyImpulseAtPoint({ x: j.x, y: j.y, z: j.z }, { x: at.x, y: at.y, z: at.z }, true);
      free[i * 3] += j.x;
      free[i * 3 + 1] += j.y;
      free[i * 3 + 2] += j.z;
      return;
    }
    let e = got.get(i);
    if (!e) got.set(i, (e = { js: [], sum: new THREE.Vector3(), v: new THREE.Vector3(), w: 0 }));
    e.js.push([j.clone(), at.clone()]);
    e.sum.add(j);
    const m = j.length();
    e.v.addScaledVector(v, m);
    e.w += m;
  };
  const qq = new THREE.Quaternion();
  const live = (id: string): THREE.Matrix4 | null => {
    const i = index.get(id);
    if (i === undefined) return null;
    const a = c.act[i];
    const p = a.rb.translation(),
      r = a.rb.rotation();
    qq.set(r.x, r.y, r.z, r.w).multiply(a.q0);
    return new THREE.Matrix4().compose(new THREE.Vector3(p.x, p.y, p.z), qq, a.scl);
  };
  const vel = (id: string, p: THREE.Vector3): THREE.Vector3 | null => {
    const i = index.get(id);
    if (i === undefined) return null;
    const v = c.act[i].rb.velocityAtPoint({ x: p.x, y: p.y, z: p.z });
    return new THREE.Vector3(v.x, v.y, v.z);
  };
  const runs = couplers.flatMap((cp) => cp.frame(s, f, push, live, vel));
  const at = runs.map(() => 0);
  const give = () => {
    const ext = free.slice();
    free.fill(0);
    for (const [i, e] of got) {
      // the stuff pushing took the push as if the body would not give: a body pushed (or caught) ends up no faster
      // along the push than that stuff itself was going (it stops, like a dull hit, and never flies off)
      const a = c.act[i];
      const len = e.sum.length();
      if (len < 1e-12) continue;
      const n = e.sum.clone().divideScalar(len);
      const lv = a.rb.linvel();
      const vc = e.v.divideScalar(Math.max(1e-12, e.w));
      const cap = a.mass * Math.max(0, vc.dot(n) - (lv.x * n.x + lv.y * n.y + lv.z * n.z));
      const k = len > cap ? cap / len : 1;
      for (const [j, p] of e.js) a.rb.applyImpulseAtPoint({ x: j.x * k, y: j.y * k, z: j.z * k }, { x: p.x, y: p.y, z: p.z }, true);
      ext[i * 3] += e.sum.x * k;
      ext[i * 3 + 1] += e.sum.y * k;
      ext[i * 3 + 2] += e.sum.z * k;
    }
    got.clear();
    return ext;
  };
  return {
    upTo(t: number): Float32Array {
      runs.forEach((r, i) => {
        while (at[i] < t - 1e-9) {
          const x = r.next();
          if (x.done) {
            at[i] = 2;
            break;
          }
          at[i] = x.value;
        }
      });
      return give();
    },
    finish() {
      runs.forEach((r) => {
        while (!r.next().done);
      });
      give();
    },
  };
}

/**
 * A simulation stepped along with the rigid bodies, frame by frame, that pushes back on them (cloth and soft bodies,
 * liquids): it takes its step once the bodies have taken theirs, and its pushes go into their next one.
 */
export interface Coupler {
  /** what it depends on (part of the bodies' cache key: a change starts both over) */
  key(s: Scene3): string;
  /** the bodies start over: so does it */
  reset(s: Scene3): void;
  /**
   * its steps to frame f from the frame before, as runs that yield the share of the frame done after each step (the
   * bodies take theirs in between). `push` gives an active body (by id) an impulse, N*s, at a world point, from stuff
   * going at `v` there (by itself, before the push); `live` is where an active body is now (its world matrix).
   */
  frame(s: Scene3, f: number, push: Push, live: (id: string) => THREE.Matrix4 | null, vel: (id: string, at: THREE.Vector3) => THREE.Vector3 | null): Iterator<number, void>[];
}
/** A push on an active body; `v`: how fast what pushes went there by itself (null: a pressure, given as it is). */
export type Push = (id: string, j: THREE.Vector3, at: THREE.Vector3, v: THREE.Vector3 | null) => void;
const couplers: Coupler[] = [];
export const addCoupler = (c: Coupler) => void couplers.push(c);

/** Simulates the bodies (and what is coupled to them) up to frame f; false while the engine loads or with no bodies. */
export const bodiesUpTo = (s: Scene3, f: number): boolean => !!bodiesTo(s, f);

const MAX_FRAMES = 20000;

/** The cache for this scene, simulated up to frame f (null while the engine loads or with no bodies). */
function bodiesTo(s: Scene3, f: number): BodyCache | null {
  if (!R) return null;
  const key = bodyKey(s);
  if (!cache || cache.key !== key) {
    cache?.events?.free();
    cache?.world.free();
    cache = buildCache(s, key);
    for (const cp of couplers) cp.reset(s);
  }
  cache.scene = s;
  const want = Math.min(MAX_FRAMES, Math.max(0, Math.round(f) - cache.start));
  while (cache.frames.length <= want) stepFrame(cache, s);
  return cache;
}

/** A simulated body's world matrix at frame f (between frames, between the two: the motion blur, the cloth's steps). */
function bodyWorld(id: string, f: number, s: Scene3): THREE.Matrix4 | null {
  const c = cache;
  if (!c) return null;
  const i = c.act.findIndex((a) => a.id === id);
  if (i < 0) return null;
  const near = Math.max(0, Math.round(f) - c.start);
  if (near >= c.frames.length) bodiesTo(s, f);
  const k = Math.max(0, Math.floor(f + 1e-6) - c.start);
  const u = f - c.start - k;
  const last = c.frames.length - 1;
  const a = c.frames[Math.min(k, last)].subarray(i * 7, i * 7 + 7);
  const p = new THREE.Vector3(a[0], a[1], a[2]),
    q = new THREE.Quaternion(a[3], a[4], a[5], a[6]);
  if (u > 1e-6 && k + 1 <= last) {
    const b = c.frames[k + 1].subarray(i * 7, i * 7 + 7);
    p.lerp(new THREE.Vector3(b[0], b[1], b[2]), u);
    q.slerp(new THREE.Quaternion(b[3], b[4], b[5], b[6]), u);
  }
  return new THREE.Matrix4().compose(p, q, c.act[i].scl);
}

/** Simulates the whole frame range ahead of time (for the bake button); calls `step` with 0…1. */
export async function bakeBodies(s: Scene3, step?: (f: number) => void) {
  await physicsReady();
  const n = s.end - s.start;
  for (let f = s.start; f <= s.end; f += 10) {
    bodiesTo(s, f);
    step?.((f - s.start) / Math.max(1, n));
    await new Promise((r) => setTimeout(r, 0));
  }
  bodiesTo(s, s.end);
}

/** Frames simulated so far for the scene as it is now (0: none, or the cache is out of date). */
export const bodiesReady = (s: Scene3): number => (cache && R && cache.key === bodyKey(s) ? cache.frames.length : 0);
export const physicsLoaded = () => !!R;

/** Frames simulated so far (for the timeline's cache bar). */
export const bakedFrames = (): [number, number] | null => (cache ? [cache.start, cache.start + cache.frames.length - 1] : null);

/** The bodies' simulation so far (its frames from `from` on) and where it stands (the engine's whole world). */
export interface BodySnap {
  kind: "bodies";
  key: string;
  from: number;
  frames: Float32Array[];
  loads: Float32Array[];
  broken: Uint8Array;
  brokenAt: number[][];
  world: Uint8Array;
}

export function bodiesSnap(s: Scene3, from = 0): BodySnap | null {
  const c = cache;
  if (!c || !R || c.frames.length <= from || c.key !== bodyKey(s)) return null;
  return {
    kind: "bodies",
    key: c.key,
    from,
    frames: c.frames.slice(from),
    loads: c.loads.slice(from),
    broken: Uint8Array.from(c.joints.map((j) => (j.broken ? 1 : 0))),
    brokenAt: [...c.brokenAt],
    world: c.world.takeSnapshot(),
  };
}

/** Takes over the bodies' frames worked out elsewhere when they carry on from what is here ("stale" too while the engine loads). */
export function adoptBodies(s: Scene3, p: BodySnap): "took" | "have" | "gap" | "stale" {
  if (!R || p.key !== bodyKey(s)) return "stale";
  if (!cache || cache.key !== p.key) {
    cache?.events?.free();
    cache?.world.free();
    cache = buildCache(s, p.key);
    for (const cp of couplers) cp.reset(s);
  }
  const c = cache;
  c.scene = s;
  const have = c.frames.length;
  if (p.from > have) return "gap";
  if (p.from + p.frames.length <= have) return "have";
  if (p.broken.length !== c.joints.length) return "stale";
  for (let i = have - p.from; i < p.frames.length; i++) c.frames.push(p.frames[i]), c.loads.push(p.loads[i]);
  const w = R.World.restoreSnapshot(p.world);
  w.timestep = c.world.timestep;
  c.world.free();
  c.world = w;
  // the same handles in the copy
  for (const a of c.act) (a.rb = w.getRigidBody(a.rb.handle)), (a.col = w.getCollider(a.col.handle));
  for (const k of c.kin) k.rb = w.getRigidBody(k.rb.handle);
  c.joints.forEach((lj, i) => {
    lj.broken = !!p.broken[i];
    if (!lj.broken) lj.j = w.getImpulseJoint(lj.j.handle);
  });
  c.brokenAt = new Map(p.brokenAt.map(([i, f]) => [i, f]));
  return "took";
}

export function clearBodyCache() {
  cache?.events?.free();
  cache?.world.free();
  cache = null;
}

// ------------------------------------------------------------ writing the bodies' places into the scene

/** The last place the simulation wrote into each object (a different one means it was moved by hand). */
const written = new WeakMap<Obj3, { pos: V3; rot: V3 }>();
const same = (a: number[], b: number[]) => a.every((x, i) => Math.abs(x - b[i]) < 1e-7);

function applyBodies(s: Scene3, f: number) {
  frameOf.set(s, f);
  const act = s.objs.filter((o) => o.body?.type === "active" && o.mesh);
  if (!act.length && !s.objs.some((o) => ragBones(o).length)) return;
  for (const o of act) {
    const b = o.body!;
    const tp = trackOf(s.tracks, o.id, "pos"),
      tr = trackOf(s.tracks, o.id, "rot");
    if (tp || tr) {
      // keyed bodies start from their keys at the first frame
      b.rest = { pos: ((tp && evalTrack(tp, s.start)) || o.pos).slice() as V3, rot: ((tr && evalTrack(tr, s.start)) || o.rot).slice() as V3 };
      continue;
    }
    const w = written.get(o);
    if (!b.rest || (w && (!same(w.pos, o.pos) || !same(w.rot, o.rot)))) b.rest = { pos: o.pos.slice() as V3, rot: o.rot.slice() as V3 };
  }
  if (!R) {
    void physicsReady();
    return;
  }
  const c = bodiesTo(s, f);
  if (!c) return;
  for (const o of act) {
    let pos: V3, rot: V3;
    if (Math.round(f) <= c.start) {
      pos = o.body!.rest!.pos.slice() as V3;
      rot = o.body!.rest!.rot.slice() as V3;
    } else {
      const w = bodyWorld(o.id, f, s);
      if (!w) continue;
      const p = byId(s, o.parent);
      const local = p ? worldAt(s, p, f).invert().multiply(w) : w;
      const t = new THREE.Vector3(),
        q = new THREE.Quaternion(),
        sc = new THREE.Vector3();
      local.decompose(t, q, sc);
      const e = new THREE.Euler().setFromQuaternion(q, "XYZ");
      const near = (a: number, prev: number) => a + Math.round((prev - a) / 360) * 360;
      pos = [t.x, t.y, t.z];
      rot = [near(e.x / DEG, o.rot[0]), near(e.y / DEG, o.rot[1]), near(e.z / DEG, o.rot[2])];
    }
    o.pos = pos;
    o.rot = rot;
    written.set(o, { pos: pos.slice() as V3, rot: rot.slice() as V3 });
  }
}

setSimHook(applyBodies);
