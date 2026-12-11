// Constraints: an object (or a pose bone) placed by rules instead of only by its own keys — look at a target, copy
// its location, rotation or scale, ride along as its child, follow a path — and inverse kinematics for bone chains
// (the chain bends so its tip reaches a target, turned towards a pole). Everything is worked out from the scene data
// whenever a world matrix is asked for, so the viewport, the render and the modifiers see the same result.
import * as THREE from "three";
import type { BoneCon, Con, Obj3, Scene3 } from "./model";
import { pathFrame } from "./mods";

const DEG = Math.PI / 180;
const v3 = (p: number[]) => new THREE.Vector3(p[0], p[1], p[2]);
const find = (s: Scene3, id: string | null | undefined) => (id ? s.objs.find((o) => o.id === id) : undefined);

export function localMatrix(o: Obj3): THREE.Matrix4 {
  const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(o.rot[0] * DEG, o.rot[1] * DEG, o.rot[2] * DEG, "XYZ"));
  return new THREE.Matrix4().compose(v3(o.pos), q, v3(o.scl));
}

// bone frames of other armatures come from rig.ts (which uses this module for its world matrices)
type PoseFn = (o: Obj3, rest: boolean, s?: Scene3) => Map<string, THREE.Matrix4>;
let poseOf: PoseFn | null = null;
export const setPoseFn = (f: PoseFn) => (poseOf = f);

const busy = new Set<string>();

/** The object's place in the world: its parents, its own transform, then its constraints. */
export function objWorld(s: Scene3, o: Obj3): THREE.Matrix4 {
  const par = find(s, o.parent);
  const base = par && !busy.has(par.id) ? objWorld(s, par).multiply(localMatrix(o)) : localMatrix(o);
  if (!o.cons?.some((c) => c.on) || busy.has(o.id)) return base;
  busy.add(o.id);
  try {
    let w = base;
    for (const c of o.cons) if (c.on && c.mix > 0) w = applyCon(s, o, w, c);
    return w;
  } finally {
    busy.delete(o.id);
  }
}

/** The object's place without its own constraints (its parents' still count): what its keys and the gizmo move. */
export function baseWorld(s: Scene3, o: Obj3): THREE.Matrix4 {
  const par = find(s, o.parent);
  return par ? objWorld(s, par).multiply(localMatrix(o)) : localMatrix(o);
}

/** A target's frame: an object, or one of an armature's bones (at its head). */
function targetWorld(s: Scene3, id: string | null | undefined, sub?: string | null): THREE.Matrix4 | null {
  const t = find(s, id);
  if (!t || busy.has(t.id)) return null;
  const w = objWorld(s, t);
  if (sub && t.arm && poseOf) {
    const pm = poseOf(t, false, s).get(sub);
    if (pm) w.multiply(pm);
  }
  return w;
}

const AXES: Record<string, THREE.Vector3> = {
  x: new THREE.Vector3(1, 0, 0),
  y: new THREE.Vector3(0, 1, 0),
  z: new THREE.Vector3(0, 0, 1),
  "-x": new THREE.Vector3(-1, 0, 0),
  "-y": new THREE.Vector3(0, -1, 0),
  "-z": new THREE.Vector3(0, 0, -1),
};

/** A turn that points the local `axis` along `dir`, keeping the local up (Y, or Z when Y is the axis) towards world up. */
function aimRotation(axis: string, dir: THREE.Vector3): THREE.Quaternion {
  const a = AXES[axis] ?? AXES["-z"];
  const f = dir.clone().normalize();
  const upLocal = Math.abs(a.y) > 0.5 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0);
  let upW = new THREE.Vector3(0, 1, 0);
  if (Math.abs(f.dot(upW)) > 0.999) upW = new THREE.Vector3(0, 0, 1);
  // a frame where `a` maps to f and upLocal to the world up made square to f
  const u = upW.clone().addScaledVector(f, -upW.dot(f)).normalize();
  const local = new THREE.Matrix4().makeBasis(a, upLocal, a.clone().cross(upLocal));
  const world = new THREE.Matrix4().makeBasis(f, u, f.clone().cross(u));
  return new THREE.Quaternion().setFromRotationMatrix(world.multiply(local.transpose()));
}

function blend(w: THREE.Matrix4, to: THREE.Matrix4, mix: number): THREE.Matrix4 {
  if (mix >= 1) return to;
  const p0 = new THREE.Vector3(),
    q0 = new THREE.Quaternion(),
    s0 = new THREE.Vector3(),
    p1 = new THREE.Vector3(),
    q1 = new THREE.Quaternion(),
    s1 = new THREE.Vector3();
  w.decompose(p0, q0, s0);
  to.decompose(p1, q1, s1);
  return new THREE.Matrix4().compose(p0.lerp(p1, mix), q0.slerp(q1, mix), s0.lerp(s1, mix));
}

function applyCon(s: Scene3, o: Obj3, w: THREE.Matrix4, c: Con): THREE.Matrix4 {
  const p = new THREE.Vector3(),
    q = new THREE.Quaternion(),
    sc = new THREE.Vector3();
  w.decompose(p, q, sc);
  if (c.type === "follow") {
    const path = find(s, c.target);
    const fr = path?.mesh ? pathFrame(path.mesh, c.offset) : null;
    if (!path || !fr) return w;
    const pw = objWorld(s, path);
    const at = fr.p.applyMatrix4(pw);
    let rq = q;
    if (c.follow) rq = aimRotation(c.axis, fr.t.transformDirection(pw));
    return blend(w, new THREE.Matrix4().compose(at, rq, sc), c.mix);
  }
  const tw = targetWorld(s, c.target, c.sub);
  if (!tw) return w;
  const tp = new THREE.Vector3(),
    tq = new THREE.Quaternion(),
    ts = new THREE.Vector3();
  tw.decompose(tp, tq, ts);
  let to: THREE.Matrix4;
  switch (c.type) {
    case "track": {
      const d = tp.clone().sub(p);
      if (d.lengthSq() < 1e-12) return w;
      to = new THREE.Matrix4().compose(p, aimRotation(c.axis, d), sc);
      break;
    }
    case "copyLoc":
      to = new THREE.Matrix4().compose(new THREE.Vector3(c.axes[0] ? tp.x : p.x, c.axes[1] ? tp.y : p.y, c.axes[2] ? tp.z : p.z), q, sc);
      break;
    case "copyRot":
      to = new THREE.Matrix4().compose(p, tq, sc);
      break;
    case "copyScale":
      to = new THREE.Matrix4().compose(p, q, ts);
      break;
    case "childOf":
      to = tw.clone().multiply(new THREE.Matrix4().fromArray(c.inv)).multiply(w);
      break;
    default:
      return w;
  }
  return blend(w, to, c.mix);
}

/** "Child of" keeps the object where it is at the moment it is set: the target's frame then, inverted. */
export function childOfInverse(s: Scene3, c: Extract<Con, { type: "childOf" }>) {
  const tw = targetWorld(s, c.target, c.sub);
  c.inv = (tw ? tw.invert() : new THREE.Matrix4()).toArray();
}

// ------------------------------------------------------------ bones: inverse kinematics and the rest

interface BoneLite {
  id: string;
  parent: string | null;
  len: number;
}

/** Turns a bone (and everything under it) by a world-space change `d` of its frame. */
function moveSubtree(mats: Map<string, THREE.Matrix4>, kids: Map<string, string[]>, id: string, d: THREE.Matrix4) {
  const stack = [id];
  while (stack.length) {
    const b = stack.pop()!;
    const m = mats.get(b);
    if (m) m.premultiply(d);
    stack.push(...(kids.get(b) ?? []));
  }
}

/** Points a bone's Y axis from `head` towards `to` (its subtree follows), and puts its head at `head`. */
function aimBone(mats: Map<string, THREE.Matrix4>, kids: Map<string, string[]>, id: string, head: THREE.Vector3, to: THREE.Vector3, mix = 1) {
  const m = mats.get(id)!;
  const h0 = new THREE.Vector3().setFromMatrixPosition(m);
  const y = new THREE.Vector3().setFromMatrixColumn(m, 1).normalize();
  const want = to.clone().sub(head);
  if (want.lengthSq() < 1e-14 || y.lengthSq() < 1e-14) return;
  let r = new THREE.Quaternion().setFromUnitVectors(y, want.normalize());
  if (mix < 1) r = new THREE.Quaternion().slerp(r, mix);
  const d = new THREE.Matrix4()
    .makeTranslation(head.x, head.y, head.z)
    .multiply(new THREE.Matrix4().makeRotationFromQuaternion(r))
    .multiply(new THREE.Matrix4().makeTranslation(-h0.x, -h0.y, -h0.z));
  moveSubtree(mats, kids, id, d);
}

/**
 * Applies an armature's bone constraints to its posed frames (armature space), bone by bone from the root down:
 * IK chains (FABRIK, then a turn towards the pole), "track" (the bone's Y aims at the target) and "copy rotation".
 */
export function solveBoneCons(s: Scene3, arm: Obj3, mats: Map<string, THREE.Matrix4>, order: string[]) {
  const cons = arm.bcons;
  if (!cons || !arm.arm || busy.has(arm.id)) return;
  busy.add(arm.id);
  try {
    const bones = new Map<string, BoneLite>(
      arm.arm.bones.map((b) => [b.id, { id: b.id, parent: b.parent, len: Math.hypot(b.tail[0] - b.head[0], b.tail[1] - b.head[1], b.tail[2] - b.head[2]) }]),
    );
    const kids = new Map<string, string[]>();
    for (const b of bones.values()) if (b.parent) (kids.get(b.parent) ?? kids.set(b.parent, []).get(b.parent)!).push(b.id);
    const toArm = (() => {
      const w = baseOrWorld(s, arm);
      return w.invert();
    })();
    // a target in armature space (a bone of this armature is read from the frames as they are now)
    const target = (id: string | null | undefined, sub?: string | null): THREE.Vector3 | null => {
      if (!id) return null;
      if (id === arm.id && sub) {
        const m = mats.get(sub);
        return m ? new THREE.Vector3().setFromMatrixPosition(m) : null;
      }
      const tw = targetWorld(s, id, sub);
      return tw ? new THREE.Vector3().setFromMatrixPosition(tw).applyMatrix4(toArm) : null;
    };
    const targetRot = (id: string | null | undefined, sub?: string | null): THREE.Quaternion | null => {
      if (!id) return null;
      const m = id === arm.id && sub ? mats.get(sub)?.clone() : targetWorld(s, id, sub)?.premultiply(toArm);
      if (!m) return null;
      const q = new THREE.Quaternion();
      m.decompose(new THREE.Vector3(), q, new THREE.Vector3());
      return q;
    };
    for (const bid of order) {
      for (const c of cons[bid] ?? []) {
        if (!c.on || c.mix <= 0) continue;
        if (c.type === "ik") solveIK(c, bid, bones, kids, mats, target);
        else if (c.type === "track") {
          const to = target(c.target, c.sub);
          const m = mats.get(bid);
          if (to && m) aimBone(mats, kids, bid, new THREE.Vector3().setFromMatrixPosition(m), to, c.mix);
        } else if (c.type === "copyRot") {
          const tq = targetRot(c.target, c.sub);
          const m = mats.get(bid);
          if (!tq || !m) continue;
          const p = new THREE.Vector3(),
            q = new THREE.Quaternion(),
            sc = new THREE.Vector3();
          m.decompose(p, q, sc);
          const nm = new THREE.Matrix4().compose(p, q.clone().slerp(tq, c.mix), sc);
          moveSubtree(mats, kids, bid, nm.multiply(m.clone().invert()));
        }
      }
    }
  } finally {
    busy.delete(arm.id);
  }
}

const baseOrWorld = (s: Scene3, o: Obj3) => objWorld(s, o);

function solveIK(
  c: Extract<BoneCon, { type: "ik" }>,
  tip: string,
  bones: Map<string, BoneLite>,
  kids: Map<string, string[]>,
  mats: Map<string, THREE.Matrix4>,
  target: (id: string | null | undefined, sub?: string | null) => THREE.Vector3 | null,
) {
  const goal = target(c.target, c.sub);
  if (!goal) return;
  // the chain, root first (0: up to the top bone)
  const chain: string[] = [];
  for (let b: BoneLite | undefined = bones.get(tip); b && (c.chain <= 0 || chain.length < c.chain); b = b.parent ? bones.get(b.parent) : undefined) chain.unshift(b.id);
  if (!chain.length) return;
  const n = chain.length;
  const heads = chain.map((id) => new THREE.Vector3().setFromMatrixPosition(mats.get(id)!));
  const tipM = mats.get(tip)!;
  const tailOf = (id: string) => {
    const m = mats.get(id)!;
    const y = new THREE.Vector3().setFromMatrixColumn(m, 1);
    return new THREE.Vector3().setFromMatrixPosition(m).addScaledVector(y, bones.get(id)!.len);
  };
  void tipM;
  const P = [...heads.map((h) => h.clone()), tailOf(tip)];
  const L = chain.map((id, i) => P[i + 1].distanceTo(P[i]) || bones.get(id)!.len);
  const root = P[0].clone();
  let to = goal.clone();
  if (c.mix < 1) to = P[n].clone().lerp(goal, c.mix);
  const reach = L.reduce((a, b) => a + b, 0);
  if (root.distanceTo(to) >= reach) {
    // out of reach: the chain straightens towards the goal
    const dir = to.clone().sub(root).normalize();
    for (let i = 1; i <= n; i++) P[i] = P[i - 1].clone().addScaledVector(dir, L[i - 1]);
  } else {
    for (let it = 0; it < 24; it++) {
      P[n] = to.clone();
      for (let i = n - 1; i >= 0; i--) P[i] = P[i + 1].clone().add(P[i].clone().sub(P[i + 1]).setLength(L[i]));
      P[0] = root.clone();
      for (let i = 1; i <= n; i++) P[i] = P[i - 1].clone().add(P[i].clone().sub(P[i - 1]).setLength(L[i - 1]));
      if (P[n].distanceTo(to) < 1e-5) break;
    }
  }
  // the pole: the chain turns around the root–goal line so its bend faces the pole
  const pole = c.pole ? target(c.pole, c.poleSub) : null;
  if (pole && n >= 2) {
    const axis = P[n].clone().sub(root).normalize();
    if (axis.lengthSq() > 1e-12) {
      const flat = (v: THREE.Vector3) => v.clone().sub(root).addScaledVector(axis, -v.clone().sub(root).dot(axis));
      const mid = flat(P[1]);
      const want = flat(pole);
      if (mid.lengthSq() > 1e-12 && want.lengthSq() > 1e-12) {
        let ang = mid.angleTo(want);
        if (mid.clone().cross(want).dot(axis) < 0) ang = -ang;
        ang += (c.poleAngle ?? 0) * DEG;
        const q = new THREE.Quaternion().setFromAxisAngle(axis, ang);
        for (let i = 1; i < n; i++) P[i] = P[i].clone().sub(root).applyQuaternion(q).add(root);
      }
    }
  }
  for (let i = 0; i < n; i++) aimBone(mats, kids, chain[i], P[i], P[i + 1]);
}
