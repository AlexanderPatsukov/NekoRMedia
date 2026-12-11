// Turns a loaded model (glTF, FBX…) into scene objects, with its skeletons and animations: each bone hierarchy
// becomes an armature (bones at the bind pose), each skinned mesh is bound to it with the file's weights, and every
// animation clip is sampled once per frame into pose and object keys (thinned out where the motion is straight).
// The bones' frames from the file are kept exactly through the rest pose, so the mesh bends as in the file.
import * as THREE from "three";
import type { Track } from "./anim";
import { fromTriangles, type MeshData, type V3 } from "./mesh";
import { emptyObj, meshObj, newId, type ArmData, type Bone, type MatData, type Obj3 } from "./model";
import { boneName, restMatrix, setPoseFrom } from "./rig";

const DEG = 180 / Math.PI;

export interface ImportedClip {
  name: string;
  /** frames from 0 (the clip's start) to `frames` */
  frames: number;
  tracks: Track[];
}

export interface Converted {
  objs: Obj3[];
  clips: ImportedClip[];
}

const isBone = (o: THREE.Object3D) => (o as THREE.Bone).isBone === true;

interface ArmGroup {
  roots: THREE.Bone[];
  bones: THREE.Bone[];
  /** the object the armature sits in (its frame is the armature's space) */
  frame: THREE.Object3D;
  obj?: Obj3;
  /** bone → bone id; leaf "end" bones that only gave their parent a tail are missing */
  ids: Map<THREE.Bone, string>;
  /** the bones' bind frames in world space */
  bind: Map<THREE.Bone, THREE.Matrix4>;
  /** the armature space at load */
  a0: THREE.Matrix4;
}

/** Euler XYZ angles (degrees) closest to `prev`: the angles themselves or their twin, each turned by whole turns. */
function nearEuler(e: V3, prev: V3 | null): V3 {
  if (!prev) return e;
  const wrap = (a: number, p: number) => a + Math.round((p - a) / 360) * 360;
  const cand: V3[] = [e, [e[0] + 180, 180 - e[1], e[2] + 180]].map((c) => c.map((a, i) => wrap(a, prev[i])) as V3);
  const d = (c: V3) => Math.abs(c[0] - prev[0]) + Math.abs(c[1] - prev[1]) + Math.abs(c[2] - prev[2]);
  return d(cand[0]) <= d(cand[1]) + 1e-9 ? cand[0] : cand[1];
}

/** Keys at the frames where the motion bends (the rest is linear in between, within `tol`). */
function thin(vals: number[][], tol: number): number[] {
  const n = vals.length;
  if (n <= 2) return [...Array(n).keys()];
  const keep = [0];
  let last = 0;
  for (let i = 1; i < n - 1; i++) {
    const end = i + 1;
    let fits = true;
    for (let j = last + 1; j < end && fits; j++) {
      const t = (j - last) / (end - last);
      for (let c = 0; c < vals[j].length; c++) if (Math.abs(vals[last][c] + (vals[end][c] - vals[last][c]) * t - vals[j][c]) > tol) fits = false;
    }
    if (!fits) {
      keep.push(i);
      last = i;
    }
  }
  keep.push(n - 1);
  return keep;
}

function track(obj: string, prop: string, vals: number[][], tol: number, still: number[]): Track | null {
  const same = (a: number[], b: number[]) => a.every((x, i) => Math.abs(x - b[i]) <= tol);
  if (vals.every((v) => same(v, vals[0]))) {
    // a value that never changes: nothing to animate unless it differs from the object's own
    return same(vals[0], still) ? null : { obj, prop, keys: [{ f: 0, v: vals[0], e: "const" }] };
  }
  return { obj, prop, keys: thin(vals, tol).map((i) => ({ f: i, v: vals[i], e: "linear" })) };
}

function decompose(m: THREE.Matrix4, prevRot: V3 | null): { pos: V3; rot: V3; scl: V3 } {
  const p = new THREE.Vector3(),
    q = new THREE.Quaternion(),
    s = new THREE.Vector3();
  m.decompose(p, q, s);
  const e = new THREE.Euler().setFromQuaternion(q, "XYZ");
  return { pos: [p.x, p.y, p.z], rot: nearEuler([e.x * DEG, e.y * DEG, e.z * DEG], prevRot), scl: [s.x, s.y, s.z] };
}

const END = /(_end|\.end|_tip|_nub|end|tip|nub)$/i;

/** The armature's bones from a bone hierarchy (at the bind pose, in the frame's space at load). */
function buildArm(g: ArmGroup, inSkin: Set<THREE.Bone>): ArmData {
  const arm: ArmData = { bones: [], inFront: true };
  const inv = g.a0.clone().invert();
  const local = (b: THREE.Bone) => inv.clone().multiply(g.bind.get(b)!);
  const pos = (m: THREE.Matrix4) => new THREE.Vector3().setFromMatrixPosition(m);
  // a size for bones that have nothing to point at
  const box = new THREE.Box3();
  for (const b of g.bones) box.expandByPoint(pos(local(b)));
  const size = Math.max(1e-3, box.getSize(new THREE.Vector3()).length());
  const lens = new Map<THREE.Bone, number>();
  const order: THREE.Bone[] = [];
  // leaf bones that are only there to mark where their (only-child) parent ends: they become its tail
  const isEnd = (c: THREE.Bone) =>
    !inSkin.has(c) && !c.children.some(isBone) && END.test(c.name) && !!c.parent && isBone(c.parent) && c.parent.children.filter(isBone).length === 1;
  const visit = (b: THREE.Bone) => {
    if (isEnd(b)) return;
    order.push(b);
    for (const c of b.children) if (isBone(c)) visit(c as THREE.Bone);
  };
  g.roots.forEach(visit);
  for (const b of order) {
    const m = local(b);
    const head = pos(m);
    const kids = b.children.filter(isBone) as THREE.Bone[];
    const yAxis = new THREE.Vector3().setFromMatrixColumn(m, 1).normalize();
    let tail: THREE.Vector3 | null = null;
    let best = 0.3;
    for (const c of kids) {
      const d = pos(local(c)).sub(head);
      const l = d.length();
      if (l < size * 1e-4) continue;
      const al = d.dot(yAxis) / l;
      if (kids.length === 1 || al > best) {
        best = al;
        tail = pos(local(c));
        if (kids.length === 1) break;
      }
    }
    const parentLen = b.parent && isBone(b.parent) ? lens.get(b.parent as THREE.Bone) : undefined;
    if (!tail) tail = head.clone().addScaledVector(yAxis.lengthSq() > 0 ? yAxis : new THREE.Vector3(0, 1, 0), (parentLen ?? size * 0.1) * (parentLen ? 0.6 : 1));
    lens.set(b, tail.distanceTo(head));
    const bone: Bone = {
      id: newId(),
      name: "",
      parent: b.parent && isBone(b.parent) ? (g.ids.get(b.parent as THREE.Bone) ?? null) : null,
      head: [head.x, head.y, head.z],
      tail: [tail.x, tail.y, tail.z],
      roll: 0,
      connect: false,
      deform: inSkin.has(b),
    };
    // turn the bone around its axis so its Z matches the file's
    const r0 = restMatrix(bone);
    const dir = tail.clone().sub(head).normalize();
    const z0 = new THREE.Vector3().setFromMatrixColumn(r0, 2);
    const zt = new THREE.Vector3().setFromMatrixColumn(m, 2);
    zt.addScaledVector(dir, -zt.dot(dir));
    if (zt.lengthSq() > 1e-12) {
      zt.normalize();
      bone.roll = Math.atan2(z0.clone().cross(zt).dot(dir), z0.dot(zt)) * DEG;
    }
    bone.name = boneName(arm, b.name || "Bone");
    arm.bones.push(bone);
    g.ids.set(b, bone.id);
  }
  return arm;
}

/**
 * The model as scene objects. `matFrom` turns the file's materials into the scene's; `fps` sets the sampling of the
 * animation clips.
 */
export function convertModel(root: THREE.Object3D, clips: THREE.AnimationClip[], name: string, fps: number, matFrom: (m: THREE.Material | THREE.Material[]) => MatData): Converted {
  root.updateMatrixWorld(true);
  // ---- the skeletons: bind frames, and the bone hierarchies grouped into armatures
  const bind = new Map<THREE.Bone, THREE.Matrix4>();
  const inSkin = new Set<THREE.Bone>();
  const skinned: THREE.SkinnedMesh[] = [];
  root.traverse((o) => {
    const sm = o as THREE.SkinnedMesh;
    if (!sm.isSkinnedMesh || !sm.skeleton) return;
    skinned.push(sm);
    sm.skeleton.bones.forEach((b, i) => {
      inSkin.add(b);
      if (!bind.has(b)) bind.set(b, sm.skeleton.boneInverses[i].clone().invert());
    });
  });
  const allBones: THREE.Bone[] = [];
  root.traverse((o) => isBone(o) && allBones.push(o as THREE.Bone));
  for (const b of allBones) if (!bind.has(b)) bind.set(b, b.matrixWorld.clone());
  const topOf = (b: THREE.Object3D) => {
    let x = b;
    while (x.parent && isBone(x.parent)) x = x.parent;
    return x as THREE.Bone;
  };
  // hierarchies that share a skeleton are one armature
  const uf = new Map<THREE.Bone, THREE.Bone>();
  const find = (b: THREE.Bone): THREE.Bone => {
    let r = b;
    while (uf.get(r) && uf.get(r) !== r) r = uf.get(r)!;
    return r;
  };
  for (const b of allBones) if (topOf(b) === b) uf.set(b, b);
  for (const sm of skinned) {
    const tops = [...new Set(sm.skeleton.bones.map(topOf))];
    for (const t of tops.slice(1)) uf.set(find(t), find(tops[0]));
  }
  const groups = new Map<THREE.Bone, ArmGroup>();
  for (const top of uf.keys()) {
    const r = find(top);
    let g = groups.get(r);
    if (!g) {
      const frame = r.parent ?? root;
      g = { roots: [], bones: [], frame, ids: new Map(), bind, a0: frame.matrixWorld.clone() };
      groups.set(r, g);
    }
    g.roots.push(top);
    top.traverse((o) => isBone(o) && g!.bones.push(o as THREE.Bone));
  }
  const groupOfBone = new Map<THREE.Bone, ArmGroup>();
  for (const g of groups.values()) for (const b of g.bones) groupOfBone.set(b, g);

  // ---- the objects
  const out: Obj3[] = [];
  /** meshes with morph targets: their shape keys by target index (clips key them) */
  const morphs: { mesh: THREE.Mesh; ob: Obj3; ids: string[] }[] = [];
  /** each object with the three.js object whose world frame its parent stands for */
  const placed: { ob: Obj3; o: THREE.Object3D; frame: THREE.Object3D | null }[] = [];
  const setLocal = (ob: Obj3, o: THREE.Object3D, frame: THREE.Object3D | null) => {
    const m = frame ? frame.matrixWorld.clone().invert().multiply(o.matrixWorld) : o.matrixWorld.clone();
    const d = decompose(m, null);
    ob.pos = d.pos;
    ob.rot = d.rot;
    ob.scl = d.scl;
    placed.push({ ob, o, frame });
  };
  const makeArm = (g: ArmGroup, parent: string | null, convert?: Obj3) => {
    const ob = convert ?? emptyObj(g.frame.name ? `${g.frame.name}` : "Armature");
    ob.kind = "armature";
    ob.arm = buildArm(g, inSkin);
    ob.pose = {};
    if (!convert) {
      ob.parent = parent;
      ob.pos = [0, 0, 0];
      ob.rot = [0, 0, 0];
      ob.scl = [1, 1, 1];
      if (!parent) setLocal(ob, g.frame, null);
      out.push(ob);
    }
    g.obj = ob;
    return ob;
  };
  const meshOf = (mesh: THREE.Mesh, fallback: string): Obj3 => {
    const geo = mesh.geometry;
    const pos = geo.attributes.position.array;
    const map: { map?: Int32Array } = {};
    const md: MeshData = fromTriangles(pos, geo.index ? geo.index.array : null, geo.attributes.uv ? geo.attributes.uv.array : null, map);
    const ob = meshObj(mesh.name || fallback, md, geo.attributes.normal ? 40 : 0);
    ob.mat = matFrom(mesh.material);
    // morph targets become shape keys (offsets from the basis, by welded vertex)
    const morph = geo.morphAttributes.position;
    if (morph?.length && map.map) {
      const names: string[] = [];
      for (const [nm, k] of Object.entries(mesh.morphTargetDictionary ?? {})) names[k] = nm;
      md.sk = {};
      ob.shapes = [];
      const ids: string[] = [];
      morph.forEach((attr, k) => {
        const d = new Array<number>(md.v.length).fill(0);
        for (let i = 0; i < attr.count && i < map.map!.length; i++) {
          const v = map.map![i] * 3;
          for (let c = 0; c < 3; c++) d[v + c] = attr.getComponent(i, c) - (geo.morphTargetsRelative ? 0 : pos[i * 3 + c]);
        }
        const id = newId();
        md.sk![id] = d;
        ids.push(id);
        ob.shapes!.push({ id, name: names[k] ?? `Key ${k + 1}`, value: mesh.morphTargetInfluences?.[k] ?? 0, min: 0, max: 1 });
      });
      morphs.push({ mesh, ob, ids });
    }
    return ob;
  };
  const walk = (o: THREE.Object3D, parent: Obj3 | null, frame: THREE.Object3D | null) => {
    if (isBone(o)) {
      // things hung on bones go under the armature (their motion is baked into keys)
      const g = groupOfBone.get(o as THREE.Bone)!;
      for (const c of o.children) if (!isBone(c) && !(c as THREE.Light).isLight && !(c as THREE.Camera).isCamera) walk(c, g.obj ?? null, g.frame);
      return;
    }
    const mesh = o as THREE.Mesh;
    const isMesh = mesh.isMesh && !!mesh.geometry?.attributes.position;
    const ob = isMesh ? meshOf(mesh, name) : emptyObj(o.name || name);
    ob.parent = parent?.id ?? null;
    setLocal(ob, o, frame);
    out.push(ob);
    // armatures whose bones hang right under this object
    const here = [...groups.values()].filter((g) => g.frame === o && !g.obj);
    if (!isMesh && here.length === 1) makeArm(here[0], null, ob);
    else for (const g of here) makeArm(g, ob.id);
    const bonesFirst = [...o.children].sort((a, b) => Number(isBone(b)) - Number(isBone(a)));
    for (const c of bonesFirst) if (!(c as THREE.Light).isLight && !(c as THREE.Camera).isCamera) walk(c, ob, o);
  };
  const start = root.children.length === 1 && !(root as THREE.Mesh).isMesh && !isBone(root.children[0]) ? root.children[0] : root;
  // armatures sitting on the skipped root
  if (start !== root) for (const g of groups.values()) if (g.frame === root) makeArm(g, null);
  walk(start, null, start === root ? null : root);
  if (out[0] && !out[0].name) out[0].name = name;

  // ---- skins: the meshes' weights by bone
  const byThree = new Map(placed.map((p) => [p.o, p.ob]));
  for (const sm of skinned) {
    const ob = byThree.get(sm);
    const g = groupOfBone.get(sm.skeleton.bones[0]);
    if (!ob?.mesh || !g?.obj) continue;
    const geo = sm.geometry;
    const si = geo.attributes.skinIndex,
      sw = geo.attributes.skinWeight;
    if (!si || !sw) continue;
    const map: { map?: Int32Array } = {};
    fromTriangles(geo.attributes.position.array, geo.index ? geo.index.array : null, null, map);
    const n = ob.mesh.v.length / 3;
    const w: Record<string, number[]> = {};
    for (let i = 0; i < si.count; i++) {
      const v = map.map![i];
      for (let k = 0; k < si.itemSize; k++) {
        const wt = sw.getComponent(i, k);
        if (wt <= 0) continue;
        const id = g.ids.get(sm.skeleton.bones[si.getComponent(i, k)]);
        if (!id) continue;
        const a = (w[id] ??= new Array<number>(n).fill(0));
        a[v] = Math.max(a[v], wt);
      }
    }
    ob.mesh.w = w;
    ob.skin = g.obj.id;
  }

  // ---- poses: the pose at load, then each clip sampled per frame
  const boneOrder = (g: ArmGroup) => {
    const o: THREE.Bone[] = [];
    const visit = (b: THREE.Bone) => {
      if (g.ids.has(b)) o.push(b);
      for (const c of b.children) if (isBone(c)) visit(c as THREE.Bone);
    };
    g.roots.forEach(visit);
    return o;
  };
  const armGroups = [...groups.values()].filter((g) => g.obj);
  const order = new Map(armGroups.map((g) => [g, boneOrder(g)]));
  const restOf = new Map<string, THREE.Matrix4>();
  for (const g of armGroups) for (const b of g.obj!.arm!.bones) restOf.set(b.id, restMatrix(b));
  /** sets each armature's pose from where the file's bones are now */
  const poseNow = () => {
    for (const g of armGroups) {
      const ob = g.obj!;
      const toArm = g.frame.matrixWorld.clone().invert();
      const targets = new Map<string, THREE.Matrix4>();
      for (const b of order.get(g)!) {
        const id = g.ids.get(b)!;
        // where the file's bone moved since the bind pose, applied to the rest frame
        const tgt = toArm.clone().multiply(b.matrixWorld).multiply(g.bind.get(b)!.clone().invert()).multiply(g.a0).multiply(restOf.get(id)!);
        targets.set(id, tgt);
        const prev = ob.pose?.[id]?.rot as V3 | undefined;
        setPoseFrom(ob, id, tgt, targets);
        if (prev) ob.pose![id].rot = nearEuler(ob.pose![id].rot as V3, prev);
      }
    }
  };
  poseNow();
  for (const g of armGroups) {
    // a load pose that is only rounding noise is no pose
    const p = g.obj!.pose!;
    for (const [id, v] of Object.entries(p)) {
      const flat = v.pos.every((x) => Math.abs(x) < 1e-5) && v.rot.every((x) => Math.abs(x) < 1e-3) && v.scl.every((x) => Math.abs(x - 1) < 1e-5);
      if (flat) delete p[id];
    }
  }
  const loadPose = new Map(armGroups.map((g) => [g, structuredClone(g.obj!.pose!)]));

  const outClips: ImportedClip[] = [];
  const shape0 = new Map(morphs.flatMap((mo) => mo.ob.shapes!.map((k) => [k.id, k.value] as [string, number])));
  const mo0 = (id: string) => shape0.get(id) ?? 0;
  if (clips.length) {
    const mixer = new THREE.AnimationMixer(root);
    for (const clip of clips) {
      mixer.stopAllAction();
      const act = mixer.clipAction(clip);
      act.play();
      const frames = Math.max(1, Math.round(clip.duration * fps));
      const boneVals = new Map<string, { arm: string; pos: number[][]; rot: number[][]; scl: number[][] }>();
      const objVals = new Map<Obj3, { pos: number[][]; rot: number[][]; scl: number[][] }>();
      const shapeVals = new Map<string, { obj: string; v: number[][] }>();
      for (const g of armGroups) g.obj!.pose = structuredClone(loadPose.get(g)!);
      for (let f = 0; f <= frames; f++) {
        mixer.setTime(Math.min(clip.duration, f / fps));
        root.updateMatrixWorld(true);
        poseNow();
        for (const g of armGroups) {
          for (const [id, p] of Object.entries(g.obj!.pose!)) {
            let s = boneVals.get(id);
            if (!s) {
              s = { arm: g.obj!.id, pos: [], rot: [], scl: [] };
              // a bone that started moving late held its rest pose until then
              for (let k = 0; k < f; k++) s.pos.push([0, 0, 0]), s.rot.push([0, 0, 0]), s.scl.push([1, 1, 1]);
              boneVals.set(id, s);
            }
            s.pos.push(p.pos.slice());
            s.rot.push(p.rot.slice());
            s.scl.push(p.scl.slice());
          }
        }
        for (const pl of placed) {
          let s = objVals.get(pl.ob);
          if (!s) objVals.set(pl.ob, (s = { pos: [], rot: [], scl: [] }));
          const m = pl.frame ? pl.frame.matrixWorld.clone().invert().multiply(pl.o.matrixWorld) : pl.o.matrixWorld.clone();
          const d = decompose(m, (s.rot[s.rot.length - 1] as V3) ?? (pl.ob.rot as V3));
          s.pos.push(d.pos);
          s.rot.push(d.rot);
          s.scl.push(d.scl);
        }
        for (const mo of morphs)
          mo.ids.forEach((id, k) => {
            let s = shapeVals.get(id);
            if (!s) shapeVals.set(id, (s = { obj: mo.ob.id, v: [] }));
            s.v.push([mo.mesh.morphTargetInfluences?.[k] ?? 0]);
          });
      }
      act.stop();
      const tracks: Track[] = [];
      const push = (t: Track | null) => t && tracks.push(t);
      for (const [id, s] of boneVals) {
        push(track(s.arm, `pose.${id}.pos`, s.pos, 1e-5, [0, 0, 0]));
        push(track(s.arm, `pose.${id}.rot`, s.rot, 0.01, [0, 0, 0]));
        push(track(s.arm, `pose.${id}.scl`, s.scl, 1e-5, [1, 1, 1]));
      }
      for (const [ob, s] of objVals) {
        push(track(ob.id, "pos", s.pos, 1e-5, ob.pos));
        push(track(ob.id, "rot", s.rot, 0.01, ob.rot));
        push(track(ob.id, "scl", s.scl, 1e-5, ob.scl));
      }
      for (const [id, s] of shapeVals) {
        const still = [mo0(id)];
        push(track(s.obj, `shape.${id}`, s.v, 1e-4, still));
      }
      outClips.push({ name: clip.name || `Clip ${outClips.length + 1}`, frames, tracks });
    }
    mixer.stopAllAction();
    for (const g of armGroups) g.obj!.pose = structuredClone(loadPose.get(g)!);
  }
  return { objs: out, clips: outClips };
}
