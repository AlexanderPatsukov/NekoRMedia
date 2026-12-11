// The scene made ready for a rigged export (glTF, FBX): armatures become bone hierarchies, meshes bound to them
// become skinned meshes in their rest shape with the weights (four per vertex, as the formats want), shape keys
// become morph targets, and the timeline from the first to the last frame is sampled into one animation clip:
// objects, bones (with their constraints and IK baked in) and shape key values.
import * as THREE from "three";
import { evalTrack } from "./anim";
import { Builder } from "./build";
import { objWorld } from "./cons";
import { vcount, triangulate, type MeshData } from "./mesh";
import { byId, finalMesh, propDef, type Obj3, type Scene3 } from "./model";
import { poseMatrices, sortedBones } from "./rig";

/** A mesh as written: its final shape, and (when rigged) every vertex's bones and (with shape keys) the offsets. */
export interface ExportMesh {
  o: Obj3;
  node: THREE.Mesh;
  fin: MeshData;
  /** bones by index into `bones` (0: the armature's still root), weights adding up to 1, per vertex of `fin` */
  skin?: { arm: string; bones: THREE.Bone[]; per: [number, number][][] };
  morphs: { id: string; name: string; off: Float32Array }[];
}

export interface Prepared {
  scene: THREE.Scene;
  clips: THREE.AnimationClip[];
  meshes: ExportMesh[];
  fps: number;
}

/** For each vertex of `to`, the nearest vertex of `from` (a grid search: meshes changed by modifiers keep their data). */
function nearestMap(from: MeshData, to: MeshData): Int32Array {
  const n = vcount(from);
  const out = new Int32Array(vcount(to));
  if (!n) return out;
  let min = [Infinity, Infinity, Infinity],
    max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n; i++)
    for (let c = 0; c < 3; c++) (min[c] = Math.min(min[c], from.v[i * 3 + c])), (max[c] = Math.max(max[c], from.v[i * 3 + c]));
  const size = Math.max(1e-6, Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / Math.cbrt(Math.max(1, n)));
  const cell = (x: number, c: number) => Math.floor((x - min[c]) / size);
  const grid = new Map<string, number[]>();
  for (let i = 0; i < n; i++) {
    const k = `${cell(from.v[i * 3], 0)},${cell(from.v[i * 3 + 1], 1)},${cell(from.v[i * 3 + 2], 2)}`;
    (grid.get(k) ?? grid.set(k, []).get(k)!).push(i);
  }
  for (let j = 0; j < out.length; j++) {
    const p = [to.v[j * 3], to.v[j * 3 + 1], to.v[j * 3 + 2]];
    const c0 = p.map((x, c) => cell(x, c));
    let best = -1,
      bd = Infinity;
    // grow the search until something is found, then one ring more (a nearer point may sit just outside)
    for (let r = 0, found = -1; r < 64 && (found < 0 || r <= found + 1); r++) {
      for (let x = -r; x <= r; x++)
        for (let y = -r; y <= r; y++)
          for (let z = -r; z <= r; z++) {
            if (Math.max(Math.abs(x), Math.abs(y), Math.abs(z)) !== r) continue;
            for (const i of grid.get(`${c0[0] + x},${c0[1] + y},${c0[2] + z}`) ?? []) {
              const d = (from.v[i * 3] - p[0]) ** 2 + (from.v[i * 3 + 1] - p[1]) ** 2 + (from.v[i * 3 + 2] - p[2]) ** 2;
              if (d < bd) (bd = d), (best = i);
            }
          }
      if (best >= 0 && found < 0) found = r;
    }
    out[j] = Math.max(0, best);
  }
  return out;
}

/** The vertex behind each triangle corner (the same fan order as `triangulate`). */
function cornerVerts(m: MeshData): Int32Array {
  let n = 0;
  for (const f of m.f) n += Math.max(0, f.length - 2) * 3;
  const out = new Int32Array(n);
  let t = 0;
  for (const f of m.f) for (let k = 1; k + 1 < f.length; k++) (out[t++] = f[0]), (out[t++] = f[k]), (out[t++] = f[k + 1]);
  return out;
}

const decomp = (m: THREE.Matrix4) => {
  const p = new THREE.Vector3(),
    q = new THREE.Quaternion(),
    s = new THREE.Vector3();
  m.decompose(p, q, s);
  return { p, q, s };
};

/** Bone frames (armature space) as local transforms of the bone nodes. */
function setBones(arm: Obj3, bones: Map<string, THREE.Bone>, mats: Map<string, THREE.Matrix4>) {
  for (const b of arm.arm!.bones) {
    const node = bones.get(b.id)!;
    const m = mats.get(b.id)!;
    const local = b.parent && mats.get(b.parent) ? mats.get(b.parent)!.clone().invert().multiply(m) : m.clone();
    local.decompose(node.position, node.quaternion, node.scale);
  }
}

/** Names that the formats and three's track bindings take, each one used once. */
function namer() {
  const used = new Set<string>();
  return (raw: string) => {
    const base = THREE.PropertyBinding.sanitizeNodeName(raw || "Object").replace(/[[\]]/g, "_") || "Object";
    let n = base;
    for (let i = 2; used.has(n); i++) n = `${base}_${i}`;
    used.add(n);
    return n;
  };
}

/**
 * Builds the export scene. `only`: the objects to take (null: everything). The scene itself is changed while the
 * frames are sampled and put back afterwards.
 */
export function prepareExport(s: Scene3, only: Set<string> | null, animate = true): Prepared {
  const part: Scene3 = only ? { ...s, objs: s.objs.filter((o) => only.has(o.id)).map((o) => (only.has(o.parent ?? "") ? o : { ...o, parent: null })) } : s;
  const sc = new THREE.Scene();
  const builder = new Builder(sc);
  builder.sync(part, { render: true, shading: "material", aspect: s.render.w / s.render.h });
  sc.updateMatrixWorld(true);
  const groups = new Map<string, THREE.Group>();
  sc.traverse((x) => {
    if ((x as THREE.Group).isGroup && x.userData.id && !groups.has(x.userData.id)) groups.set(x.userData.id, x as THREE.Group);
  });
  const name = namer();
  for (const o of part.objs) {
    const g = groups.get(o.id);
    if (g) g.name = name(o.name);
  }

  // ---- armatures: a bone per bone, under a still root bone that holds what no bone weighs
  const arms = new Map<string, { o: Obj3; root: THREE.Bone; bones: Map<string, THREE.Bone>; list: THREE.Bone[]; skeleton?: THREE.Skeleton }>();
  for (const o of part.objs) {
    const g = groups.get(o.id);
    if (!o.arm || !g) continue;
    // the viewport's bone shapes stay out of the file
    for (const c of [...g.children]) if (!(c as THREE.Group).isGroup) c.removeFromParent();
    const root = new THREE.Bone();
    root.name = name(`${o.name}_root`);
    g.add(root);
    const bones = new Map<string, THREE.Bone>();
    for (const b of sortedBones(o.arm)) {
      const node = new THREE.Bone();
      node.name = name(b.name);
      (b.parent ? bones.get(b.parent)! : root).add(node);
      bones.set(b.id, node);
    }
    arms.set(o.id, { o, root, bones, list: [root, ...sortedBones(o.arm).map((b) => bones.get(b.id)!)] });
  }
  for (const a of arms.values()) setBones(a.o, a.bones, poseMatrices(a.o, true, part));
  sc.updateMatrixWorld(true);

  // ---- meshes: the final shape (modifiers applied); with bones or shape keys rebuilt in the rest shape
  const meshes: ExportMesh[] = [];
  for (const o of part.objs) {
    const g = groups.get(o.id);
    if (!g || !o.mesh) continue;
    const old = g.children.find((c) => (c as THREE.Mesh).isMesh && c.userData.id === o.id) as THREE.Mesh | undefined;
    if (!old) continue;
    const arm = arms.get(o.skin ?? "");
    const keys = (o.shapes ?? []).filter((k) => o.mesh?.sk?.[k.id]);
    const base = o.mesh;
    const fin = finalMesh(o, true, false, null, part) ?? base;
    const rec: ExportMesh = { o, node: old, fin, morphs: [] };
    meshes.push(rec);
    if (!(arm && base.w) && !keys.length) {
      old.name = name(`${o.name}_mesh`);
      continue;
    }
    const tr = triangulate(fin, o.smooth ?? 0);
    const corners = cornerVerts(fin);
    if (corners.length * 3 !== tr.pos.length) continue;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(tr.pos, 3));
    geo.setAttribute("normal", new THREE.BufferAttribute(tr.nrm, 3));
    geo.setAttribute("uv", new THREE.BufferAttribute(tr.uv, 2));
    // the final mesh's vertices back to the mesh's own (the weights and offsets belong to those)
    const same = vcount(fin) === vcount(base);
    const src = same ? null : nearestMap(base, fin);
    const srcOf = (v: number) => (src ? src[v] : v);
    const nv = vcount(fin);
    let mesh: THREE.Mesh;
    if (arm && base.w) {
      // every bone that bends the mesh, by its place in the skeleton (0: the still root)
      const deformIdx = sortedBones(arm.o.arm!)
        .map((b, i) => ({ b, i: i + 1 }))
        .filter(({ b }) => b.deform && base.w![b.id]);
      const per: [number, number][][] = [];
      for (let v = 0; v < nv; v++) {
        const sv = srcOf(v);
        const w: [number, number][] = [];
        let sum = 0;
        for (const { b, i } of deformIdx) {
          const k = base.w![b.id][sv] ?? 0;
          if (k > 0) w.push([i, k]), (sum += k);
        }
        // as in the viewport: weights under 1 leave the rest of the vertex where it was (with the root bone)
        if (sum < 1) w.push([0, 1 - sum]);
        const tot = Math.max(1, sum);
        per.push(w.map(([i, k]) => [i, k / tot] as [number, number]).sort((a, b) => b[1] - a[1]));
      }
      const nc = corners.length;
      const si = new Uint16Array(nc * 4),
        sw = new Float32Array(nc * 4);
      for (let c = 0; c < nc; c++) {
        const top = per[corners[c]].slice(0, 4);
        const tot = top.reduce((a, x) => a + x[1], 0) || 1;
        top.forEach(([i, k], j) => {
          si[c * 4 + j] = i;
          sw[c * 4 + j] = k / tot;
        });
      }
      geo.setAttribute("skinIndex", new THREE.BufferAttribute(si, 4));
      geo.setAttribute("skinWeight", new THREE.BufferAttribute(sw, 4));
      mesh = new THREE.SkinnedMesh(geo, old.material);
      rec.skin = { arm: arm.o.id, bones: arm.list, per };
    } else mesh = new THREE.Mesh(geo, old.material);
    mesh.name = name(`${o.name}_mesh`);
    mesh.userData.id = o.id;
    mesh.castShadow = mesh.receiveShadow = true;
    g.add(mesh);
    old.removeFromParent();
    old.geometry.dispose();
    rec.node = mesh;
    // shape keys as morph targets (dropped where the modifiers change the topology between shapes)
    if (keys.length) {
      const targets: THREE.BufferAttribute[] = [];
      const kname = namer();
      for (const k of keys) {
        const d = base.sk![k.id];
        let off: Float32Array;
        if (same) {
          const shaped: MeshData = { ...base, v: base.v.map((x, i) => x + (d[i] ?? 0)) };
          const kf = finalMesh(o, true, false, shaped, part) ?? shaped;
          if (vcount(kf) !== nv) continue;
          off = new Float32Array(nv * 3);
          for (let i = 0; i < nv * 3; i++) off[i] = kf.v[i] - fin.v[i];
        } else {
          off = new Float32Array(nv * 3);
          for (let v = 0; v < nv; v++) for (let q = 0; q < 3; q++) off[v * 3 + q] = d[srcOf(v) * 3 + q] ?? 0;
        }
        const arr = new Float32Array(corners.length * 3);
        for (let c = 0; c < corners.length; c++) for (let q = 0; q < 3; q++) arr[c * 3 + q] = off[corners[c] * 3 + q];
        targets.push(new THREE.BufferAttribute(arr, 3));
        rec.morphs.push({ id: k.id, name: kname(k.name), off });
      }
      if (targets.length) {
        geo.morphAttributes.position = targets;
        geo.morphTargetsRelative = true;
        mesh.updateMorphTargets();
        mesh.morphTargetDictionary = Object.fromEntries(rec.morphs.map((k, i) => [k.name, i]));
        rec.morphs.forEach((k, i) => {
          const sk = o.shapes!.find((x) => x.id === k.id)!;
          mesh.morphTargetInfluences![i] = sk.mute ? 0 : sk.value;
        });
      }
    }
    if (rec.skin) {
      sc.updateMatrixWorld(true);
      arm!.skeleton ??= new THREE.Skeleton(arm!.list);
      (mesh as THREE.SkinnedMesh).bind(arm!.skeleton, mesh.matrixWorld.clone());
    }
  }
  const morphMeshes = meshes.filter((m) => m.morphs.length).map((m) => ({ o: m.o, mesh: m.node, keys: m.morphs }));

  // ---- the animation: every frame of the timeline
  const clips: THREE.AnimationClip[] = [];
  const animated = s.tracks.some((tr) => byId(part, tr.obj));
  const consMove = part.objs.some((o) => o.cons?.some((c) => c.on) || (o.bcons && Object.keys(o.bcons).length));
  if (animate && (animated || consMove) && s.end > s.start) {
    // what the tracks touch, to be put back afterwards (a value moved but not keyed stays as the user left it)
    const keep = s.tracks.map((tr) => {
      const o = byId(part, tr.obj);
      const def = propDef(tr.prop);
      return { o, def, v: o && def ? def.get(o) : null };
    });
    const times: number[] = [];
    const nodes = new Map<THREE.Object3D, { p: number[]; q: number[]; s: number[] }>();
    const rec = (node: THREE.Object3D, m: THREE.Matrix4) => {
      let r = nodes.get(node);
      if (!r) nodes.set(node, (r = { p: [], q: [], s: [] }));
      const d = decomp(m);
      // quaternions kept on one side, so the motion between keys takes the short way
      const n = r.q.length;
      if (n && d.q.x * r.q[n - 4] + d.q.y * r.q[n - 3] + d.q.z * r.q[n - 2] + d.q.w * r.q[n - 1] < 0) d.q.set(-d.q.x, -d.q.y, -d.q.z, -d.q.w);
      r.p.push(d.p.x, d.p.y, d.p.z);
      r.q.push(d.q.x, d.q.y, d.q.z, d.q.w);
      r.s.push(d.s.x, d.s.y, d.s.z);
    };
    const morphVals = new Map<THREE.Mesh, number[][]>();
    try {
      for (let f = s.start; f <= s.end; f++) {
        for (const tr of s.tracks) {
          const o = byId(part, tr.obj);
          const def = propDef(tr.prop);
          if (!o || !def) continue;
          // the same as applyFrame, without the simulations
          const v = evalTrack(tr, f);
          if (v) def.set(o, v);
        }
        times.push((f - s.start) / s.fps);
        for (const o of part.objs) {
          const g = groups.get(o.id);
          if (!g) continue;
          const par = byId(part, o.parent);
          rec(g, (par ? objWorld(part, par).invert() : new THREE.Matrix4()).multiply(objWorld(part, o)));
        }
        for (const a of arms.values()) {
          const mats = poseMatrices(a.o, false, part);
          for (const b of a.o.arm!.bones) {
            const m = mats.get(b.id)!;
            rec(a.bones.get(b.id)!, b.parent && mats.get(b.parent) ? mats.get(b.parent)!.clone().invert().multiply(m) : m.clone());
          }
        }
        for (const mm of morphMeshes) {
          let r = morphVals.get(mm.mesh);
          if (!r) morphVals.set(mm.mesh, (r = mm.keys.map(() => [])));
          mm.keys.forEach((k, i) => {
            const sk = mm.o.shapes!.find((x) => x.id === k.id)!;
            r![i].push(sk.mute ? 0 : sk.value);
          });
        }
      }
    } finally {
      for (const k of keep) if (k.o && k.def && k.v) k.def.set(k.o, k.v);
    }
    const tracks: THREE.KeyframeTrack[] = [];
    const moves = (a: number[], w: number) => {
      for (let i = w; i < a.length; i++) if (Math.abs(a[i] - a[i % w]) > 1e-6) return true;
      return false;
    };
    for (const [node, r] of nodes) {
      if (moves(r.p, 3)) tracks.push(new THREE.VectorKeyframeTrack(`${node.name}.position`, times, r.p));
      if (moves(r.q, 4)) tracks.push(new THREE.QuaternionKeyframeTrack(`${node.name}.quaternion`, times, r.q));
      if (moves(r.s, 3)) tracks.push(new THREE.VectorKeyframeTrack(`${node.name}.scale`, times, r.s));
    }
    for (const mm of morphMeshes) {
      const r = morphVals.get(mm.mesh)!;
      if (r.some((vals) => moves(vals, 1))) mm.keys.forEach((k, i) => tracks.push(new THREE.NumberKeyframeTrack(`${mm.mesh.name}.morphTargetInfluences[${k.name}]`, times, r[i])));
    }
    if (tracks.length) clips.push(new THREE.AnimationClip(THREE.PropertyBinding.sanitizeNodeName(s.name || "Scene") || "Scene", times[times.length - 1], tracks));
  }
  // the still scene shows the current frame's pose
  for (const a of arms.values()) setBones(a.o, a.bones, poseMatrices(a.o, false, part));
  sc.updateMatrixWorld(true);
  return { scene: sc, clips, meshes, fps: s.fps };
}

