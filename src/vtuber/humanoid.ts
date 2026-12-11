// Puts a RigState on a humanoid skeleton: VRM's normalized bones, or a glTF's own bones found by their names
// (Mixamo, Blender, Unreal, VRoid…). Everything is worked out in the world as a turn from the bone's rest pose, so it
// does not matter whether the model was made in a T-pose or an A-pose, nor how each bone's own axes point.
import { Object3D, Quaternion, Vector3, Euler } from "three";
import { PALM_DOWN, angleOf, frameDelta, handRestFwd, restHand, type RigState, type Side } from "./solve";

export const FINGER_NAMES = ["Thumb", "Index", "Middle", "Ring", "Little"] as const;
const JOINTS = [
  ["Metacarpal", "Proximal", "Distal"],
  ["Proximal", "Intermediate", "Distal"],
] as const;
/** VRM 1.0's name of finger `f`'s joint `j` on `side` ("leftThumbMetacarpal", "rightIndexIntermediate"…). */
export const fingerBone = (side: Side, f: number, j: number) => `${side === "L" ? "left" : "right"}${FINGER_NAMES[f]}${JOINTS[f === 0 ? 0 : 1][j]}`;

export const BODY_BONES = ["hips", "spine", "chest", "upperChest", "neck", "head", "leftEye", "rightEye"] as const;
export const ARM_BONES = (side: Side) => {
  const s = side === "L" ? "left" : "right";
  return [`${s}Shoulder`, `${s}UpperArm`, `${s}LowerArm`, `${s}Hand`];
};
export const ALL_BONES: string[] = [
  ...BODY_BONES,
  ...(["L", "R"] as Side[]).flatMap((s) => [...ARM_BONES(s), ...[0, 1, 2, 3, 4].flatMap((f) => [0, 1, 2].map((j) => fingerBone(s, f, j)))]),
];

// ------------------------------------------------------------ bones by name (glTF without VRM)

/** A bone's name made plain: lower case, no rig prefix ("mixamorig:", "DEF-", "Bip01 "…), separators gone. */
function plain(n: string) {
  return n
    .toLowerCase()
    .replace(/^.*[:|]/, "")
    .replace(/^(mixamorig\d*|def|org|mch|bip0?1|bone|armature|j_bip_c|j_bip_l|j_bip_r|j_bip|cc_base)[_\-. ]?/, "")
    .replace(/[_\-. ]/g, "");
}

function sideOf(raw: string): Side | null {
  const n = raw.toLowerCase().replace(/^.*[:|]/, "");
  if (/left|(^|[_\-. ])l([_\-. ]|$)|[_\-.]l$|^l(?=[A-Z_\-. ])|j_bip_l/.test(n) || /^L(?=[A-Z_])/.test(raw.replace(/^.*[:|]/, ""))) return "L";
  if (/right|(^|[_\-. ])r([_\-. ]|$)|[_\-.]r$|^r(?=[A-Z_\-. ])|j_bip_r/.test(n) || /^R(?=[A-Z_])/.test(raw.replace(/^.*[:|]/, ""))) return "R";
  return null;
}

/** A finger's index from a name part, or -1. */
function fingerOf(n: string): number {
  if (/thumb|thmb|oya/.test(n)) return 0;
  if (/index|point|hitosashi|fore/.test(n)) return 1;
  if (/middle|mid|naka/.test(n)) return 2;
  if (/ring|kusuri/.test(n)) return 3;
  if (/little|pinky|pinkie|small|ko(yubi)?/.test(n)) return 4;
  return -1;
}

const MMD_BODY: Record<string, string> = { 下半身: "hips", 上半身: "spine", 上半身2: "chest", 上半身3: "upperChest", 首: "neck", 頭: "head" };
const MMD_SIDE: Record<string, string> = { 肩: "Shoulder", 腕: "UpperArm", ひじ: "LowerArm", 肘: "LowerArm", 手首: "Hand", 目: "Eye" };
const MMD_FINGER: [RegExp, number][] = [
  [/^親指/, 0],
  [/^人差?指/, 1],
  [/^中指/, 2],
  [/^薬指/, 3],
  [/^小指/, 4],
];

/**
 * An MMD model's bone (Japanese names: 上半身, 頭, 腕.L or 左腕, ひじ, 手首, 人指１…), as a humanoid bone; null for one of
 * its own that is none (twist, dummy and shadow bones, tips); undefined when the name is not Japanese. Full-width
 * digits count; three's FBX loader drops the dot ("腕L").
 */
export function mmdBone(raw: string): string | null | undefined {
  let n = raw.normalize("NFKC").replace(/^.*[:|]/, "").trim();
  if (!/[぀-ヿ㐀-鿿]/.test(n)) return undefined;
  if (n.startsWith("_")) return null;
  let side: Side | null = null;
  const end = /^(.+?)[._ ]?([LR])$/.exec(n);
  if (end) {
    n = end[1];
    side = end[2] as Side;
  } else {
    const pre = /^([左右])(.+)$/.exec(n);
    if (pre) {
      side = pre[1] === "左" ? "L" : "R";
      n = pre[2];
    }
  }
  if (!side) return MMD_BODY[n] ?? null;
  const s = side === "L" ? "left" : "right";
  if (MMD_SIDE[n]) return `${s}${MMD_SIDE[n]}`;
  for (const [re, f] of MMD_FINGER) {
    if (!re.test(n)) continue;
    const d = /(\d)$/.exec(n);
    if (!d) return null;
    // the thumb counts from 0 (親指０ is its root), the others from 1
    const j = f === 0 ? parseInt(d[1], 10) : parseInt(d[1], 10) - 1;
    return j >= 0 && j <= 2 ? fingerBone(side, f, j) : null;
  }
  return null;
}

/**
 * The humanoid bone a glTF node's name means (VRM 1.0's names), or null. Knows Mixamo ("mixamorig:LeftForeArm",
 * "LeftHandIndex2"), Blender/Rigify ("upper_arm.L", "f_index.02.L"), Unreal ("lowerarm_l", "index_02_r") and VRoid's
 * own ("J_Bip_L_UpperArm").
 */
export function guessBone(name: string): string | null {
  const mmd = mmdBone(name);
  if (mmd !== undefined) return mmd;
  const n = plain(name);
  const side = sideOf(name);
  const s = side === "L" ? "left" : side === "R" ? "right" : null;
  const strip = n.replace(/left|right/g, "").replace(/^[lr](?=[a-z])/, "").replace(/[lr]$/, "");
  // fingers: the finger and the joint's number (1–3; Rigify's 01–03; a 4th is the tip)
  const f = fingerOf(strip);
  if (s && f >= 0 && /(hand|finger|f)?/.test(strip)) {
    const m = /(\d+)$/.exec(strip) ?? /(proximal|intermediate|distal|metacarpal)/.exec(strip);
    if (m) {
      const word = m[1];
      const j = /^\d+$/.test(word) ? parseInt(word, 10) - 1 : { metacarpal: 0, proximal: f === 0 ? 1 : 0, intermediate: 1, distal: 2 }[word]!;
      if (j >= 0 && j <= 2) return fingerBone(side!, f, j);
      return null;
    }
  }
  if (s) {
    if (/^(shoulder|clavicle|collar)/.test(strip)) return `${s}Shoulder`;
    if (/^(upperarm|arm|uparm)$/.test(strip)) return `${s}UpperArm`;
    if (/^(lowerarm|forearm|elbow|lowarm)$/.test(strip)) return `${s}LowerArm`;
    if (/^(hand|wrist)$/.test(strip)) return `${s}Hand`;
    if (/^eye$/.test(strip)) return `${s}Eye`;
    return null;
  }
  // (Unreal's "root" is the ground under the feet, not the hips)
  if (/^(hips|pelvis|hip)$/.test(n)) return "hips";
  // Mixamo: Spine, Spine1, Spine2; Unreal: spine_01, spine_02, spine_03
  if (/^(spine|spine0|spine01|abdomen|waist)$/.test(n)) return "spine";
  if (/^(chest|spine1|spine02|chestlower)$/.test(n)) return "chest";
  if (/^(upperchest|spine2|spine03|chestupper)$/.test(n)) return "upperChest";
  if (/^(neck|neck1|neck01)$/.test(n)) return "neck";
  if (/^(head)$/.test(n)) return "head";
  return null;
}

/** Each humanoid bone in `root` found by its name (the first node for each). */
export function bonesByName(root: Object3D): Map<string, Object3D> {
  const out = new Map<string, Object3D>();
  root.traverse((o) => {
    if (!o.name) return;
    const b = guessBone(o.name);
    if (b && !out.has(b)) out.set(b, o);
  });
  // "Spine" then "Spine1", "Spine2": when chest was missed, the spine's child spine is it
  return out;
}

// ------------------------------------------------------------ the driver

interface Bone {
  node: Object3D;
  restLocal: Quaternion;
  restWorld: Quaternion;
}

const _q = new Quaternion(),
  _q2 = new Quaternion(),
  _v = new Vector3(),
  _v2 = new Vector3();

/** Turns `node` by `d` in the world (keeping what its parents do). */
function turnInWorld(node: Object3D, d: Quaternion) {
  const pw = node.parent ? node.parent.getWorldQuaternion(_q2) : _q2.identity();
  // local' = pw⁻¹ · d · pw · local
  const inv = pw.clone().invert();
  node.quaternion.premultiply(pw).premultiply(d).premultiply(inv);
  node.updateMatrixWorld(true);
}

/** Sets `node`'s world turn to `w`. */
function setWorld(node: Object3D, w: Quaternion) {
  const pw = node.parent ? node.parent.getWorldQuaternion(_q2) : _q2.identity();
  node.quaternion.copy(pw.invert().multiply(w));
  node.updateMatrixWorld(true);
}

export interface DriveOpts {
  /** how much of the head's turn goes into the neck (the rest into the head) */
  neckShare: number;
  /** the arms are posed (tracked, else relaxed at the sides); false leaves the model's bind pose */
  arms: boolean;
  /** the fingers follow the tracking (else they rest a little curled) */
  fingers: boolean;
  /** breathing and a slight sway */
  idle: boolean;
  /** hair, ears, skirts swing (spring bones) */
  hair?: boolean;
}

const RELAXED = { L: restHand("L"), R: restHand("R") };

export class HumanoidDriver {
  readonly bones = new Map<string, Bone>();
  /** each hand's rest frame turned into the T-pose's (fingers out along ±X, palm down) */
  private handToT: Record<Side, Quaternion> = { L: new Quaternion(), R: new Quaternion() };
  /** each finger joint's bending axis (the bone's own space) and the palm's normal (likewise) */
  private curlAxis = new Map<string, Vector3>();
  private spreadAxis = new Map<string, Vector3>();
  /** each arm's two bones (shoulder to elbow, elbow to wrist), in the model's world, or null */
  private armLen: Record<Side, [number, number] | null> = { L: null, R: null };
  readonly found: string[];

  constructor(
    get: (name: string) => Object3D | null | undefined,
    private root: Object3D,
  ) {
    root.updateMatrixWorld(true);
    for (const n of ALL_BONES) {
      const node = get(n);
      if (node) this.bones.set(n, { node, restLocal: node.quaternion.clone(), restWorld: node.getWorldQuaternion(new Quaternion()) });
    }
    this.found = [...this.bones.keys()];
    for (const side of ["L", "R"] as Side[]) {
      this.restHand(side);
      const s = side === "L" ? "left" : "right";
      const a = this.pos(`${s}UpperArm`),
        b = this.pos(`${s}LowerArm`),
        c = this.pos(`${s}Hand`);
      if (a && b && c && a.distanceTo(b) > 1e-6 && b.distanceTo(c) > 1e-6) this.armLen[side] = [a.distanceTo(b), b.distanceTo(c)];
    }
  }

  private pos(n: string): Vector3 | null {
    const b = this.bones.get(n);
    return b ? b.node.getWorldPosition(new Vector3()) : null;
  }

  /** The rest hand's frame and its fingers' axes. */
  private restHand(side: Side) {
    const s = side === "L" ? "left" : "right";
    const hand = this.pos(`${s}Hand`);
    if (!hand) return;
    const mid = this.pos(fingerBone(side, 2, 0)) ?? this.pos(`${s}LowerArm`)?.sub(hand).negate().add(hand) ?? null;
    const idx = this.pos(fingerBone(side, 1, 0)),
      lit = this.pos(fingerBone(side, 4, 0));
    const fwd = mid ? mid.clone().sub(hand).normalize() : handRestFwd(side);
    let palm = PALM_DOWN.clone();
    if (idx && lit) {
      const n = new Vector3().crossVectors(idx.clone().sub(hand), lit.clone().sub(hand)).normalize();
      palm = side === "L" ? n.negate() : n;
      // nearly in line (a hand modelled flat with its fingers on one line): the T-pose's down
      if (!(palm.lengthSq() > 0.5)) palm = PALM_DOWN.clone();
    }
    this.handToT[side] = frameDelta(fwd, palm, handRestFwd(side), PALM_DOWN);
    // each joint bends about the line square to it in the palm's plane; it spreads about the palm's normal
    for (let f = 0; f < 5; f++) {
      for (let j = 0; j < 3; j++) {
        const name = fingerBone(side, f, j);
        const b = this.bones.get(name);
        if (!b) continue;
        const p = b.node.getWorldPosition(new Vector3());
        const next = this.pos(fingerBone(side, f, j + 1)) ?? (b.node.children[0] ? b.node.children[0].getWorldPosition(new Vector3()) : null);
        let dir = next ? next.sub(p) : null;
        if (!dir || dir.lengthSq() < 1e-10) {
          const prev = j > 0 ? this.pos(fingerBone(side, f, j - 1)) : hand.clone();
          dir = prev ? p.clone().sub(prev) : fwd.clone();
        }
        dir.normalize();
        const axisW = new Vector3().crossVectors(dir, palm).normalize();
        const toLocal = b.restWorld.clone().invert();
        this.curlAxis.set(name, axisW.applyQuaternion(toLocal));
        this.spreadAxis.set(name, palm.clone().applyQuaternion(toLocal));
      }
    }
  }

  /** Aims `bone` (turning it in the world) so that the line to `child` points along `dir`. */
  private aim(bone: string, child: string, dir: Vector3) {
    const b = this.bones.get(bone),
      c = this.bones.get(child);
    if (!b || !c) return;
    const p = b.node.getWorldPosition(_v);
    const cur = c.node.getWorldPosition(_v2).sub(p);
    if (cur.lengthSq() < 1e-12) return;
    turnInWorld(b.node, new Quaternion().setFromUnitVectors(cur.normalize(), dir.clone().normalize()));
  }

  /**
   * Two-bone IK: the arm of `side` reaches its wrist to `target` (the world), its elbow bent toward `elbowDir` (the way
   * the upper arm goes); a target out of reach gets a straight arm toward it.
   */
  private reachTo(side: Side, target: Vector3, elbowDir: Vector3) {
    const s = side === "L" ? "left" : "right";
    const len = this.armLen[side];
    const S = this.pos(`${s}UpperArm`);
    if (!len || !S) return false;
    const [lu, ll] = len;
    const t = target.clone().sub(S);
    let D = t.length();
    const dir = D > 1e-9 ? t.divideScalar(D) : elbowDir.clone().normalize();
    D = Math.min(Math.max(D, Math.abs(lu - ll) + 1e-4), (lu + ll) * 0.9999);
    const a = Math.acos(Math.max(-1, Math.min(1, (lu * lu + D * D - ll * ll) / (2 * lu * D))));
    let pole = elbowDir.clone().sub(dir.clone().multiplyScalar(elbowDir.dot(dir)));
    if (pole.lengthSq() < 1e-8) pole = new Vector3(0, -1, 0).sub(dir.clone().multiplyScalar(-dir.y));
    if (pole.lengthSq() < 1e-8) pole = new Vector3(0, 0, 1);
    pole.normalize();
    this.aim(`${s}UpperArm`, `${s}LowerArm`, dir.clone().multiplyScalar(Math.cos(a)).addScaledVector(pole, Math.sin(a)));
    const E = this.pos(`${s}LowerArm`)!;
    this.aim(`${s}LowerArm`, `${s}Hand`, target.clone().sub(E));
    return true;
  }

  /** Every bone back to its rest pose (where things are fixed to the model, then posed again). */
  toRest() {
    for (const b of this.bones.values()) b.node.quaternion.copy(b.restLocal);
    this.root.updateMatrixWorld(true);
  }

  /** The bone nodes it drives (springs leave them alone). */
  nodes(): Set<Object3D> {
    return new Set([...this.bones.values()].map((b) => b.node));
  }

  apply(st: RigState, t: number, o: DriveOpts) {
    for (const b of this.bones.values()) b.node.quaternion.copy(b.restLocal);
    this.root.updateMatrixWorld(true);
    const B = (n: string) => this.bones.get(n);
    // the body: its tilt (the shoulders' line, else the head's move over the hips), its lean, breathing
    const breath = o.idle ? Math.sin(t * 1.3) * 0.012 : 0;
    const sway = o.idle ? Math.sin(t * 0.45) * 0.01 : 0;
    const bodyRoll = st.body.roll + sway;
    const bodyYaw = st.body.yaw * 0.6 + st.yaw * 0.12;
    const bodyPitch = -st.body.pitch + st.pitch * 0.06;
    const spineD = new Quaternion().setFromEuler(new Euler(-bodyPitch * 0.5, bodyYaw * 0.4, bodyRoll * 0.5, "YXZ"));
    const chestD = new Quaternion().setFromEuler(new Euler(-bodyPitch * 0.5 - breath, bodyYaw * 0.6, bodyRoll * 0.5, "YXZ"));
    if (B("spine")) turnInWorld(B("spine")!.node, spineD);
    const chest = B("upperChest") && !B("chest") ? "upperChest" : "chest";
    if (B(chest)) turnInWorld(B(chest)!.node, chestD);
    // the head: its world turn is the face's (some of it through the neck)
    const neck = B("neck"),
      head = B("head");
    if (neck) turnInWorld(neck.node, new Quaternion().slerp(st.head, o.neckShare));
    if (head) setWorld(head.node, st.head.clone().multiply(head.restWorld));
    // eyes without VRM's look-at (a glTF's eye bones)
    for (const n of ["leftEye", "rightEye"]) {
      const e = B(n);
      if (e) turnInWorld(e.node, new Quaternion().setFromEuler(new Euler(-st.lookY * 0.35, st.lookX * 0.45, 0, "YXZ")));
    }
    const SIDES = ["L", "R"] as Side[];
    if (o.arms) {
      // the shoulders lift a little with an arm raised above them
      for (const side of SIDES) {
        const sh = B(`${side === "L" ? "left" : "right"}Shoulder`);
        if (!sh) continue;
        const lift = Math.max(0, st.arms[side].upper.y) * 0.25;
        turnInWorld(sh.node, new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), side === "L" ? lift : -lift));
      }
    }
    // the hands go where the person's are from the middle of the shoulders, in arm reaches times the model's own
    const pl = this.pos("leftUpperArm"),
      pr = this.pos("rightUpperArm");
    const reaches = SIDES.map((s) => this.armLen[s]).filter((l): l is [number, number] => !!l);
    const reach = reaches.length ? reaches.reduce((a, l) => a + l[0] + l[1], 0) / reaches.length : 0;
    const mid = pl && pr && reach > 0 ? pl.add(pr).multiplyScalar(0.5) : null;
    for (const side of SIDES) {
      const s = side === "L" ? "left" : "right";
      if (o.arms) {
        const arm = st.arms[side];
        if (!(mid && this.reachTo(side, mid.clone().addScaledVector(arm.hand, reach), arm.upper))) {
          this.aim(`${s}UpperArm`, `${s}LowerArm`, arm.upper);
          this.aim(`${s}LowerArm`, `${s}Hand`, arm.lower);
        }
        const hand = B(`${s}Hand`);
        if (hand) {
          // the wrist as tracked, kept within a natural bend of the forearm
          const want = st.hands[side].rot.clone().multiply(this.handToT[side]).multiply(hand.restWorld);
          const fore = hand.node.getWorldQuaternion(new Quaternion());
          const ang = 2 * Math.acos(Math.min(1, Math.abs(fore.dot(want))));
          const lim = 1.4;
          setWorld(hand.node, ang > lim ? fore.slerp(want, lim / ang) : want);
        }
      }
      {
        // the fingers as tracked, else relaxed (a little curled), never the bind pose's flat hand
        const hp = o.fingers ? st.hands[side] : RELAXED[side];
        for (let f = 0; f < 5; f++) {
          for (let j = 0; j < 3; j++) {
            const name = fingerBone(side, f, j);
            const b = B(name);
            const ax = this.curlAxis.get(name);
            if (!b || !ax) continue;
            const q = new Quaternion().setFromAxisAngle(ax, hp.curl[f * 3 + j] * (f === 0 ? 0.8 : 1));
            if (j === 0 && f > 0) q.premultiply(new Quaternion().setFromAxisAngle(this.spreadAxis.get(name)!, hp.spread[f] * (side === "L" ? 1 : -1)));
            b.node.quaternion.copy(b.restLocal).multiply(q);
          }
        }
      }
    }
    this.root.updateMatrixWorld(true);
  }

  /** The head's place in the world (the camera frames it), or null. */
  headPos(): Vector3 | null {
    return this.pos("head");
  }
  /** How tall the model is from the hips to the head (for framing), or 1. */
  scale(): number {
    const a = this.pos("hips"),
      b = this.pos("head");
    return a && b ? Math.max(0.1, a.distanceTo(b)) : 1;
  }
}

export { angleOf };
