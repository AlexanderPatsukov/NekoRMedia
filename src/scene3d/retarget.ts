// Moving an animation from one armature onto another (a Mixamo clip onto your own rig): bones are matched by their
// names (Mixamo, Rigify, Unreal, Blender's usual names and plain ones like "LeftArm" / "upper_arm.L"), and each
// target bone is turned in the world as its matched source bone turns away from its own rest pose. The hips also
// move, scaled by how much taller one rig stands than the other. The result is baked into keys, frame by frame.
import * as THREE from "three";
import { setKey, type Track } from "./anim";
import { objWorld } from "./cons";
import { applyFrame, type ArmData, type Bone, type Obj3, type Scene3 } from "./model";
import { poseLocal, poseMatrices, restMatrix, setPoseFrom, sortedBones } from "./rig";

/** A bone's role from its name: "hips", "spine", "neck", "head", "l.upperarm", "r.index2"… (null: not a body bone). */
export function boneRole(name: string): string | null {
  let n = name.toLowerCase();
  n = n.replace(/^(mixamorig\d*[:_]?|bip0?1[ _]?|def[-_.]|org[-_.]|character\d*_|armature[|:_])/, "");
  // the side: a word "left"/"right", or l / r standing apart ("upper_arm.L", "thigh_l", "L_Hand")
  const raw = name.toLowerCase().replace(/^mixamorig\d*[:_]?/, "");
  let side = "";
  if (/left/.test(raw)) side = "l";
  else if (/right/.test(raw)) side = "r";
  else if (/(^|[._\-\s])l($|[._\-\s\d])/.test(raw)) side = "l";
  else if (/(^|[._\-\s])r($|[._\-\s\d])/.test(raw)) side = "r";
  const core = n.replace(/left|right/g, "").replace(/(^|[._\-\s])[lr](?=$|[._\-\s\d])/g, "$1").replace(/[^a-z0-9]/g, "");
  const num = (core.match(/(\d+)$/)?.[1] ?? "").replace(/^0+(?=\d)/, "");
  const has = (...w: string[]) => w.some((x) => core.includes(x));
  const s = side ? `${side}.` : "";
  const finger = ["thumb", "index", "middle", "ring", "pinky", "little"].find((f) => core.includes(f));
  if (finger) return side ? `${s}${finger === "little" ? "pinky" : finger}${num || "1"}` : null;
  if (has("toe", "ball")) return side ? `${s}toe` : null;
  if (has("foot", "ankle")) return side ? `${s}foot` : null;
  if (has("upleg", "thigh", "upperleg")) return side ? `${s}thigh` : null;
  if (has("calf", "shin", "knee", "lowerleg") || (core.includes("leg") && !core.includes("up"))) return side ? `${s}shin` : null;
  if (has("shoulder", "clavicle", "collar")) return side ? `${s}shoulder` : null;
  if (has("forearm", "lowerarm", "elbow")) return side ? `${s}forearm` : null;
  if (core.includes("arm")) return side ? `${s}upperarm` : null;
  if (has("hand", "wrist")) return side ? `${s}hand` : null;
  if (side) return null;
  if (has("hips", "pelvis")) return "hips";
  if (has("headtop", "headend", "head_end")) return null;
  if (has("neck")) return "neck";
  if (has("head")) return "head";
  if (has("spine", "chest", "torso", "abdomen", "waist")) return "spine";
  return null;
}

/** Target bone → source bone. Spine and neck chains of different lengths are matched along their length. */
export function boneMap(src: ArmData, dst: ArmData): Map<string, string> {
  const roles = (a: ArmData) => {
    const by = new Map<string, Bone[]>();
    for (const b of sortedBones(a)) {
      const r = boneRole(b.name);
      if (r) (by.get(r) ?? by.set(r, []).get(r)!).push(b);
    }
    return by;
  };
  const S = roles(src),
    D = roles(dst);
  const out = new Map<string, string>();
  for (const [r, ds] of D) {
    const ss = S.get(r);
    if (!ss?.length) continue;
    if (ds.length === 1 && ss.length === 1) out.set(ds[0].id, ss[0].id);
    else
      // a chain (parents first): spread over the other one's bones, the last on the last
      ds.forEach((b, j) => out.set(b.id, ss[ds.length === 1 ? ss.length - 1 : Math.round((j * (ss.length - 1)) / (ds.length - 1))].id));
  }
  // anything else by the same name
  const byName = new Map(src.bones.map((b) => [b.name.toLowerCase().replace(/^mixamorig\d*[:_]?/, ""), b.id]));
  for (const b of dst.bones) if (!out.has(b.id)) {
    const m = byName.get(b.name.toLowerCase().replace(/^mixamorig\d*[:_]?/, ""));
    if (m) out.set(b.id, m);
  }
  return out;
}

export interface RetargetResult {
  tracks: Track[];
  mapped: number;
  /** target bones that found no source bone */
  missing: string[];
}

const quatOf = (m: THREE.Matrix4) => {
  const p = new THREE.Vector3(),
    q = new THREE.Quaternion(),
    s = new THREE.Vector3();
  m.decompose(p, q, s);
  return q;
};
const posOf = (m: THREE.Matrix4) => new THREE.Vector3().setFromMatrixPosition(m);

/**
 * Bakes `src`'s motion between frames `from` and `to` onto `dst` (pose keys for every matched bone, and the hips'
 * move). Leaves the scene at its frame again; the keys are returned, not added.
 */
export function retarget(s: Scene3, src: Obj3, dst: Obj3, from: number, to: number, map = boneMap(src.arm!, dst.arm!)): RetargetResult {
  const order = sortedBones(dst.arm!);
  const srcBones = new Map(src.arm!.bones.map((b) => [b.id, b]));
  const hips = order.find((b) => map.has(b.id) && boneRole(b.name) === "hips") ?? order.find((b) => map.has(b.id) && !b.parent);
  const tracks = new Map<string, Track>();
  const track = (prop: string) => tracks.get(prop) ?? tracks.set(prop, { obj: dst.id, prop, keys: [] }).get(prop)!;
  const keepPose = structuredClone(dst.pose ?? {});
  const frame = s.frame;
  // the rest frames (they do not change while baking)
  const Rs = poseMatrices(src, true),
    Rt = poseMatrices(dst, true);
  const restOf = new Map(order.map((b) => [b.id, restMatrix(b)]));
  dst.pose = {};
  for (let f = from; f <= to; f++) {
    applyFrame(s, f);
    const Ws = objWorld(s, src),
      Wt = objWorld(s, dst);
    const Ps = poseMatrices(src, false, s);
    const qWt = quatOf(Wt),
      qWtInv = qWt.clone().invert();
    const posed = new Map<string, THREE.Matrix4>();
    // the hips' height above each armature's origin, for the move
    let k = 1;
    if (hips) {
      const sb = map.get(hips.id)!;
      const hs = posOf(Ws.clone().multiply(Rs.get(sb)!)).y - posOf(Ws).y;
      const ht = posOf(Wt.clone().multiply(Rt.get(hips.id)!)).y - posOf(Wt).y;
      k = Math.abs(hs) > 1e-6 ? ht / hs : 1;
    }
    for (const b of order) {
      const r = restOf.get(b.id)!;
      const base = b.parent && posed.has(b.parent) ? posed.get(b.parent)!.clone().multiply(restOf.get(b.parent)!.clone().invert()).multiply(r) : r.clone();
      const sb = map.get(b.id);
      if (!sb || !srcBones.has(sb) || !Ps.has(sb)) {
        // unmatched: stays at rest under its parent
        if (dst.pose) delete dst.pose[b.id];
        posed.set(b.id, base);
        continue;
      }
      const qs = quatOf(Ws.clone().multiply(Ps.get(sb)!)),
        qs0 = quatOf(Ws.clone().multiply(Rs.get(sb)!));
      const d = qs.multiply(qs0.invert());
      const qt0 = quatOf(Wt.clone().multiply(Rt.get(b.id)!));
      const qArm = qWtInv.clone().multiply(d.multiply(qt0));
      let pos = posOf(base);
      if (b === hips) {
        const ps = posOf(Ws.clone().multiply(Ps.get(sb)!)),
          ps0 = posOf(Ws.clone().multiply(Rs.get(sb)!));
        const world = posOf(Wt.clone().multiply(Rt.get(b.id)!)).add(ps.sub(ps0).multiplyScalar(k));
        pos = world.applyMatrix4(Wt.clone().invert());
      }
      const target = new THREE.Matrix4().compose(pos, qArm, new THREE.Vector3(1, 1, 1));
      setPoseFrom(dst, b.id, target, posed);
      posed.set(b.id, base.clone().multiply(poseLocal(dst.pose?.[b.id])));
      const p = dst.pose![b.id];
      setKey(track(`pose.${b.id}.rot`), f, p.rot, "linear");
      if (b === hips) setKey(track(`pose.${b.id}.pos`), f, p.pos, "linear");
    }
  }
  dst.pose = keepPose;
  applyFrame(s, frame);
  const mapped = order.filter((b) => map.has(b.id)).length;
  const missing = order.filter((b) => !map.has(b.id) && b.deform).map((b) => b.name);
  return { tracks: [...tracks.values()], mapped, missing };
}

/** The frames an object's keys span (its own and its strips' actions). */
export function keyedRange(s: Scene3, o: Obj3): [number, number] | null {
  let lo = Infinity,
    hi = -Infinity;
  for (const t of s.tracks) if (t.obj === o.id) for (const k of t.keys) (lo = Math.min(lo, k.f)), (hi = Math.max(hi, k.f));
  return lo <= hi ? [Math.floor(lo), Math.ceil(hi)] : null;
}
