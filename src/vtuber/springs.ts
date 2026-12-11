// Hair, ears, tails and skirts that swing: a spring on each bone of their chains, for glTF and FBX/MMD models (a VRM
// has its own spring bones, run by three-vrm). The chains are found by their bones' names; each bone's tip is a weight
// that keeps its speed, is pulled back toward where the bone points at rest and hangs a little, and the bone turns to
// point at it (VRM's spring bone, without colliders).
import { Bone, Object3D, Quaternion, Vector3 } from "three";

/** Names of bones that swing (hair, ears, tails, skirts, ribbons, breasts; MMD's Japanese names too). */
const SWING = /hair|kami|髪|bang|ahoge|アホ毛|ponytail|twintail|braid|tail|尻尾|しっぽ|ear(?!th)|耳|skirt|スカート|ribbon|リボン|cape|cloak|coat|scarf|tie|ネクタイ|sode|袖|sleeve|breast|bust|oppai|胸|spring|swing|jiggle|phys|揺れ/i;
/** …but never these (a forearm has "ear" in it) */
const NOT = /arm|leg|spine|neck|^head$|hand|finger|thumb|index|middle|ring|pinky|little|toe|foot|eye|jaw|tongue|twist|hips|pelvis|shoulder|clavicle|腕|足|脚|指|首|目/i;

export interface SpringOpts {
  /** how hard a bone goes back to its rest direction (per second) */
  stiffness: number;
  /** how much of its speed it loses each step (0…1) */
  drag: number;
  /** how far it hangs (a share of its length, per second) */
  gravity: number;
}
export const SPRING: SpringOpts = { stiffness: 1.4, drag: 0.45, gravity: 0.25 };

interface Joint {
  bone: Object3D;
  /** the bone's rest turn (local) and the line to its child in its own space (unit) */
  rest: Quaternion;
  axis: Vector3;
  /** the line's length in the world */
  len: number;
  tail: Vector3;
  prev: Vector3;
}

const _p = new Vector3(),
  _q = new Quaternion(),
  _v = new Vector3(),
  _w = new Vector3();

export class Springs {
  private joints: Joint[] = [];

  /** The swinging bones under `root`, not counting `skip` (the humanoid's own bones). */
  constructor(root: Object3D, skip: Set<Object3D> = new Set(), max = 256) {
    root.updateMatrixWorld(true);
    const seen = new Set<Object3D>();
    const add = (b: Object3D) => {
      if (seen.has(b) || skip.has(b) || this.joints.length >= max) return;
      seen.add(b);
      const child = b.children.find((c) => (c as Bone).isBone && !skip.has(c));
      if (child && child.position.lengthSq() > 1e-12) {
        const tail = child.getWorldPosition(new Vector3());
        const len = tail.distanceTo(b.getWorldPosition(new Vector3()));
        if (len > 1e-5) this.joints.push({ bone: b, rest: b.quaternion.clone(), axis: child.position.clone().normalize(), len, tail, prev: tail.clone() });
      }
      // the chain goes on down whatever its bones are called
      for (const c of b.children) if ((c as Bone).isBone) add(c);
    };
    root.traverse((o) => {
      if ((o as Bone).isBone && SWING.test(o.name) && !NOT.test(o.name)) add(o);
    });
  }

  get count() {
    return this.joints.length;
  }

  /** One step of `dt` seconds (the body already posed). */
  step(dt: number, o: SpringOpts = SPRING) {
    dt = Math.min(0.05, Math.max(0, dt));
    if (!dt) return;
    for (const j of this.joints) {
      const b = j.bone;
      const parent = b.parent;
      // where the bone would point now, unmoved by its own swing
      const pq = parent ? parent.getWorldQuaternion(_q) : _q.identity();
      const restWorld = pq.multiply(j.rest);
      const head = b.getWorldPosition(_p);
      const want = _v.copy(j.axis).applyQuaternion(restWorld);
      const next = _w
        .copy(j.tail)
        .addScaledVector(j.tail.clone().sub(j.prev), 1 - o.drag)
        .addScaledVector(want, o.stiffness * dt * j.len * 4)
        .add(new Vector3(0, -o.gravity * dt * j.len, 0));
      // kept at the bone's length from its head
      next.sub(head).setLength(j.len).add(head);
      j.prev.copy(j.tail);
      j.tail.copy(next);
      // the bone turned so its child points at the tip
      const to = next.clone().sub(head).normalize().applyQuaternion(restWorld.clone().invert());
      b.quaternion.copy(j.rest).multiply(new Quaternion().setFromUnitVectors(j.axis, to));
      b.updateMatrixWorld(true);
    }
  }

  /** Back to rest (the tips where the bones point now). */
  reset() {
    for (const j of this.joints) {
      j.bone.quaternion.copy(j.rest);
      j.bone.updateMatrixWorld(true);
    }
    for (const j of this.joints) {
      const c = j.bone.children.find((x) => (x as Bone).isBone);
      if (c) {
        c.getWorldPosition(j.tail);
        j.prev.copy(j.tail);
      }
    }
  }
}
