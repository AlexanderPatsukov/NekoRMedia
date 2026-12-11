// Armatures for the 3D tab: bone rest frames, poses, the bending of meshes by their bones (each vertex follows its
// bones by its weights, before the mesh's modifiers) and automatic weights. The bending runs on the CPU from plain
// data, so the viewport, the path tracer and the final render all see the same bent mesh.
import * as THREE from "three";
import { fitWeights, vcount, type MeshData, type V3 } from "./mesh";
import { byId, newId, type ArmData, type Bone, type Obj3, type PoseBone, type Scene3 } from "./model";
import { localMatrix, objWorld, setPoseFn, solveBoneCons } from "./cons";

const DEG = Math.PI / 180;
const UP = new THREE.Vector3(0, 1, 0);
const v3 = (p: V3) => new THREE.Vector3(p[0], p[1], p[2]);

// ------------------------------------------------------------ object matrices from the scene data

export { localMatrix };

/** The object's world matrix (parents and constraints included). */
export const objMatrix = (s: Scene3, o: Obj3): THREE.Matrix4 => objWorld(s, o);

// ------------------------------------------------------------ bones at rest and posed

export const boneLen = (b: Bone) => Math.hypot(b.tail[0] - b.head[0], b.tail[1] - b.head[1], b.tail[2] - b.head[2]);

/** The bone's rest frame in armature space: at its head, Y towards the tail, turned by its roll. */
export function restMatrix(b: Bone): THREE.Matrix4 {
  const d = v3(b.tail).sub(v3(b.head));
  const q = d.lengthSq() > 1e-12 ? new THREE.Quaternion().setFromUnitVectors(UP, d.normalize()) : new THREE.Quaternion();
  q.multiply(new THREE.Quaternion().setFromAxisAngle(UP, b.roll * DEG));
  return new THREE.Matrix4().compose(v3(b.head), q, new THREE.Vector3(1, 1, 1));
}

export const restPose = (): PoseBone => ({ pos: [0, 0, 0], rot: [0, 0, 0], scl: [1, 1, 1] });

export function poseLocal(p: PoseBone | undefined): THREE.Matrix4 {
  if (!p) return new THREE.Matrix4();
  const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(p.rot[0] * DEG, p.rot[1] * DEG, p.rot[2] * DEG, "XYZ"));
  return new THREE.Matrix4().compose(v3(p.pos), q, v3(p.scl));
}

/** Bones with every parent before its children. */
export function sortedBones(a: ArmData): Bone[] {
  const by = new Map(a.bones.map((b) => [b.id, b]));
  const out: Bone[] = [];
  const done = new Set<string>();
  const visit = (b: Bone, depth: number) => {
    if (done.has(b.id) || depth > 256) return;
    const p = b.parent ? by.get(b.parent) : undefined;
    if (p) visit(p, depth + 1);
    done.add(b.id);
    out.push(b);
  };
  a.bones.forEach((b) => visit(b, 0));
  return out;
}

/** Each bone's frame in armature space, posed (or at rest). With the scene, bone constraints (IK…) are applied too. */
export function poseMatrices(o: Obj3, rest = false, s?: Scene3): Map<string, THREE.Matrix4> {
  const out = new Map<string, THREE.Matrix4>();
  if (!o.arm) return out;
  const restOf = new Map(o.arm.bones.map((b) => [b.id, restMatrix(b)]));
  const order = sortedBones(o.arm);
  for (const b of order) {
    const r = restOf.get(b.id)!;
    const local = rest ? new THREE.Matrix4() : poseLocal(o.pose?.[b.id]);
    const pm = b.parent ? out.get(b.parent) : undefined;
    const m = pm ? pm.clone().multiply(restOf.get(b.parent!)!.clone().invert()).multiply(r) : r.clone();
    out.set(b.id, m.multiply(local));
  }
  if (!rest && s && o.bcons) solveBoneCons(s, o, out, order.map((b) => b.id));
  if (!rest && s && o.rag?.on) ragFn?.(s, o, out);
  return out;
}
setPoseFn(poseMatrices);

type RagFn = (s: Scene3, o: Obj3, mats: Map<string, THREE.Matrix4>) => void;
let ragFn: RagFn | null = null;
/** The ragdolls (sim.ts) put their bones where the physics has them, over the animated pose. */
export const setRagFn = (f: RagFn) => (ragFn = f);

/** Sets a bone's pose so its frame lands on `target` (armature space); connected bones keep their head on the parent. */
export function setPoseFrom(o: Obj3, bid: string, target: THREE.Matrix4, posed = poseMatrices(o)) {
  const b = o.arm?.bones.find((x) => x.id === bid);
  if (!b) return;
  const r = restMatrix(b);
  const par = b.parent ? o.arm!.bones.find((x) => x.id === b.parent) : undefined;
  const base = par ? posed.get(par.id)!.clone().multiply(restMatrix(par).invert()).multiply(r) : r;
  const local = base.clone().invert().multiply(target);
  const pos = new THREE.Vector3(),
    q = new THREE.Quaternion(),
    s = new THREE.Vector3();
  local.decompose(pos, q, s);
  const e = new THREE.Euler().setFromQuaternion(q, "XYZ");
  const old = o.pose?.[bid] ?? restPose();
  const near = (a: number, prev: number) => a + Math.round((prev - a) / 360) * 360;
  const p: PoseBone = {
    pos: b.connect ? [0, 0, 0] : [pos.x, pos.y, pos.z],
    rot: [near(e.x / DEG, old.rot[0]), near(e.y / DEG, old.rot[1]), near(e.z / DEG, old.rot[2])],
    scl: [s.x, s.y, s.z],
  };
  const clean = (x: number) => (Math.abs(x) < 1e-9 ? 0 : x);
  p.pos = p.pos.map(clean) as V3;
  p.rot = p.rot.map(clean) as V3;
  p.scl = p.scl.map((x) => (Math.abs(x - 1) < 1e-9 ? 1 : x)) as V3;
  (o.pose ??= {})[bid] = p;
}

// ------------------------------------------------------------ bending meshes

/** The mesh bent by its armature (a new vertex list; the polygons are shared). Null when nothing bends it. */
export function deform(s: Scene3, o: Obj3, m: MeshData): MeshData | null {
  const arm = byId(s, o.skin);
  if (!arm?.arm || !m.w) return null;
  // vertices added since the weights were made take their neighbours' weights
  if (Object.values(m.w).some((a) => a.length !== vcount(m))) fitWeights(m);
  const toArm = objMatrix(s, arm).invert().multiply(objMatrix(s, o));
  const back = toArm.clone().invert();
  const posed = poseMatrices(arm, false, s);
  const mats: { w: number[]; e: Float32Array }[] = [];
  for (const b of arm.arm.bones) {
    const w = m.w[b.id];
    if (!b.deform || !w) continue;
    const skin = posed.get(b.id)!.clone().multiply(restMatrix(b).invert());
    const full = back.clone().multiply(skin).multiply(toArm);
    mats.push({ w, e: new Float32Array(full.elements) });
  }
  if (!mats.length) return null;
  const n = vcount(m);
  const v = new Array<number>(n * 3);
  for (let i = 0; i < n; i++) {
    const x = m.v[i * 3],
      y = m.v[i * 3 + 1],
      z = m.v[i * 3 + 2];
    let sx = 0,
      sy = 0,
      sz = 0,
      sw = 0;
    for (const { w, e } of mats) {
      const k = w[i];
      if (!k) continue;
      sx += k * (e[0] * x + e[4] * y + e[8] * z + e[12]);
      sy += k * (e[1] * x + e[5] * y + e[9] * z + e[13]);
      sz += k * (e[2] * x + e[6] * y + e[10] * z + e[14]);
      sw += k;
    }
    if (sw < 1e-6) {
      v[i * 3] = x;
      v[i * 3 + 1] = y;
      v[i * 3 + 2] = z;
    } else {
      // weights that add up to less than 1 leave the rest of the vertex where it was
      const rest = Math.max(0, 1 - sw);
      const tot = sw + rest;
      v[i * 3] = (sx + rest * x) / tot;
      v[i * 3 + 1] = (sy + rest * y) / tot;
      v[i * 3 + 2] = (sz + rest * z) / tot;
    }
  }
  return { ...m, v };
}

/** A key that changes whenever the bending of a mesh would (for the viewport's geometry cache). */
export function deformKey(s: Scene3, o: Obj3): string {
  const arm = byId(s, o.skin);
  if (!arm?.arm) return "";
  // with bone constraints or a ragdoll the frames themselves are the key (their targets can move)
  const cons = (arm.bcons && Object.values(arm.bcons).some((l) => l.some((c) => c.on))) || arm.rag?.on ? [...poseMatrices(arm, false, s).values()].map((m) => m.elements.map((x) => x.toFixed(5)).join(",")) : null;
  return JSON.stringify([arm.pose, arm.arm.bones, objMatrix(s, arm).elements, objMatrix(s, o).elements, cons]);
}

function segDist(p: THREE.Vector3, a: THREE.Vector3, b: THREE.Vector3): number {
  const ab = b.clone().sub(a);
  const t = Math.max(0, Math.min(1, p.clone().sub(a).dot(ab) / Math.max(1e-12, ab.lengthSq())));
  return p.distanceTo(a.clone().addScaledVector(ab, t));
}

/**
 * Automatic weights: each vertex follows its nearest bones (inverse distance to the bone's segment, four at most),
 * then the weights are smoothed over the surface so the bends are soft.
 */
export function autoWeights(s: Scene3, o: Obj3, arm: Obj3): Record<string, number[]> {
  const m = o.mesh!;
  const bones = arm.arm!.bones.filter((b) => b.deform);
  const toArm = objMatrix(s, arm).invert().multiply(objMatrix(s, o));
  const n = vcount(m);
  const segs = bones.map((b) => [v3(b.head), v3(b.tail)] as const);
  const W = bones.map(() => new Float32Array(n));
  const p = new THREE.Vector3();
  for (let i = 0; i < n; i++) {
    p.set(m.v[i * 3], m.v[i * 3 + 1], m.v[i * 3 + 2]).applyMatrix4(toArm);
    const d = segs.map(([a, b]) => segDist(p, a, b));
    const order = d.map((_, j) => j).sort((a, b) => d[a] - d[b]);
    const near = d[order[0]] + 1e-4;
    let sum = 0;
    for (const j of order.slice(0, 4)) {
      // bones much farther than the nearest one get nothing
      const k = d[j] > near * 3 + 0.05 ? 0 : Math.pow(near / (d[j] + 1e-4), 4);
      W[j][i] = k;
      sum += k;
    }
    if (sum > 0) for (const j of order.slice(0, 4)) W[j][i] /= sum;
  }
  // soften over the surface (near neighbours count more than far ones, so long edges do not smear)
  const nb: { j: number; k: number }[][] = Array.from({ length: n }, () => []);
  const seen = new Set<number>();
  for (const f of m.f)
    for (let i = 0; i < f.length; i++) {
      const a = f[i],
        b = f[(i + 1) % f.length];
      const key = a < b ? a * n + b : b * n + a;
      if (seen.has(key)) continue;
      seen.add(key);
      const l = Math.hypot(m.v[a * 3] - m.v[b * 3], m.v[a * 3 + 1] - m.v[b * 3 + 1], m.v[a * 3 + 2] - m.v[b * 3 + 2]);
      const k = 1 / Math.max(1e-4, l);
      nb[a].push({ j: b, k });
      nb[b].push({ j: a, k });
    }
  // the typical edge: a neighbour that far away counts as much as the vertex itself
  const lens = [...nb.flat()].map((e) => e.k).sort((x, y) => x - y);
  const typical = lens.length ? lens[Math.floor(lens.length / 2)] : 1;
  for (let it = 0; it < 3; it++)
    for (const w of W) {
      const prev = Float32Array.from(w);
      for (let i = 0; i < n; i++) {
        if (!nb[i].length) continue;
        let a = prev[i] * typical,
          sum = typical;
        for (const { j, k } of nb[i]) (a += prev[j] * k * 0.5), (sum += k * 0.5);
        w[i] = a / sum;
      }
    }
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (const w of W) sum += w[i];
    if (sum > 0) for (const w of W) w[i] /= sum;
  }
  const out: Record<string, number[]> = {};
  bones.forEach((b, j) => {
    if (W[j].some((x) => x > 1e-3)) out[b.id] = Array.from(W[j], (x) => (x < 1e-3 ? 0 : Math.round(x * 1000) / 1000));
  });
  return out;
}

// ------------------------------------------------------------ editing bones

/** "<bone>:h" / "<bone>:t": the joint; a connected bone's head is its parent's tail. */
export function canonJoint(a: ArmData, key: string): string {
  const [id, end] = key.split(":");
  if (end === "h") {
    const b = a.bones.find((x) => x.id === id);
    if (b?.connect && b.parent) return `${b.parent}:t`;
  }
  return key;
}

export function jointPos(a: ArmData, key: string): V3 | null {
  const [id, end] = key.split(":");
  const b = a.bones.find((x) => x.id === id);
  return b ? ((end === "h" ? b.head : b.tail).slice() as V3) : null;
}

/** Moves a joint (and the connected heads that sit on it). */
export function setJoint(a: ArmData, key: string, p: V3) {
  const k = canonJoint(a, key);
  const [id, end] = k.split(":");
  const b = a.bones.find((x) => x.id === id);
  if (!b) return;
  if (end === "h") b.head = [...p];
  else {
    b.tail = [...p];
    for (const c of a.bones) if (c.parent === b.id && c.connect) c.head = [...p];
  }
}

/** All joints, each once (connected heads folded into their parent's tail). */
export function joints(a: ArmData): string[] {
  const out: string[] = [];
  for (const b of a.bones) {
    if (!(b.connect && b.parent)) out.push(`${b.id}:h`);
    out.push(`${b.id}:t`);
  }
  return out;
}

export function newBone(a: ArmData, name: string, head: V3, tail: V3, parent: string | null, connect: boolean): Bone {
  const b: Bone = { id: newId(), name, parent, head: [...head], tail: [...tail], roll: 0, connect, deform: true };
  a.bones.push(b);
  return b;
}

/** Removes bones; their children move up to the removed bone's parent. */
export function deleteBones(o: Obj3, ids: Set<string>) {
  const a = o.arm!;
  const by = new Map(a.bones.map((b) => [b.id, b]));
  const up = (id: string | null): string | null => {
    let p = id;
    while (p && ids.has(p)) p = by.get(p)?.parent ?? null;
    return p;
  };
  for (const b of a.bones)
    if (!ids.has(b.id) && b.parent && ids.has(b.parent)) {
      b.parent = up(b.parent);
      b.connect = false;
    }
  a.bones = a.bones.filter((b) => !ids.has(b.id));
  if (o.pose) for (const id of ids) delete o.pose[id];
}

/** A name not used by another bone ("Bone", "Bone.001"…). */
export function boneName(a: ArmData, name: string): string {
  const used = new Set(a.bones.map((b) => b.name));
  const stem = name.replace(/\.\d{3}$/, "");
  if (!used.has(stem)) return stem;
  for (let i = 1; ; i++) {
    const n = `${stem}.${String(i).padStart(3, "0")}`;
    if (!used.has(n)) return n;
  }
}

/** The colour of a weight: blue (0) through green and yellow to red (1). */
export function weightColor(w: number): [number, number, number] {
  const x = Math.max(0, Math.min(1, w));
  if (x < 0.25) return [0, x * 4, 1];
  if (x < 0.5) return [0, 1, 1 - (x - 0.25) * 4];
  if (x < 0.75) return [(x - 0.5) * 4, 1, 0];
  return [1, 1 - (x - 0.75) * 4, 0];
}

/** An eight-sided bone shape from (0,0,0) to (0,1,0), thickest a tenth of the way along. */
export function boneShape(): THREE.BufferGeometry {
  const r = 0.1,
    y = 0.1;
  const p = [
    [0, 0, 0],
    [r, y, r],
    [r, y, -r],
    [-r, y, -r],
    [-r, y, r],
    [0, 1, 0],
  ];
  const tri = [
    [0, 2, 1],
    [0, 3, 2],
    [0, 4, 3],
    [0, 1, 4],
    [5, 1, 2],
    [5, 2, 3],
    [5, 3, 4],
    [5, 4, 1],
  ];
  const pos: number[] = [];
  for (const t of tri) for (const i of t) pos.push(...p[i]);
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  return g;
}

/** The outline of the same shape (for the wire look over the solid). */
export function boneEdges(): THREE.BufferGeometry {
  const r = 0.1,
    y = 0.1;
  const q = [
    [r, y, r],
    [r, y, -r],
    [-r, y, -r],
    [-r, y, r],
  ];
  const pos: number[] = [];
  for (let i = 0; i < 4; i++) pos.push(0, 0, 0, ...q[i], ...q[i], 0, 1, 0, ...q[i], ...q[(i + 1) % 4]);
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  return g;
}
