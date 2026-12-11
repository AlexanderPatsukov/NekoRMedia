// Tools for animators: motion paths (where an object or a bone goes over the frames, drawn in the viewport with a
// dot per frame and a bigger one per key), onion skin for meshes (ghosts of the frames around the current one), and
// the pose tweens: push (exaggerate away from the in-between), relax (back towards it), breakdown (a pose between
// the keys either side).
import * as THREE from "three";
import { evalTrack, trackOf } from "./anim";
import { evalMesh } from "./cache";
import { objWorld } from "./cons";
import type { MeshData } from "./mesh";
import { applyFrame, cloneScene, propDef, type Obj3, type Scene3 } from "./model";
import { poseMatrices } from "./rig";

/** What the viewport shows of the animation (kept in the scene). */
export interface AnimViz {
  paths: boolean;
  /** onion skin: ghosts of this many frames before and after the current one, every `step` frames */
  onion: boolean;
  before: number;
  after: number;
  step: number;
}

export const defaultViz = (): AnimViz => ({ paths: false, onion: false, before: 2, after: 2, step: 2 });

export interface Path {
  o: string;
  bone?: string;
  /** a point (world) per frame from `from` */
  from: number;
  pts: Float32Array;
  /** the frames that have keys */
  keys: number[];
}

/** The key frames of an object's (or a bone's) movement tracks. */
function keyFrames(s: Scene3, o: Obj3, bone?: string): number[] {
  const props = bone ? ["pos", "rot", "scl"].map((k) => `pose.${bone}.${k}`) : ["pos", "rot", "scl"];
  const set = new Set<number>();
  for (const p of props) for (const k of trackOf(s.tracks, o.id, p)?.keys ?? []) set.add(k.f);
  return [...set].sort((a, b) => a - b);
}

/**
 * The paths of objects (or of armature bones: `bone` set) over frames `from`…`to`, worked out on a copy of the
 * scene (with constraints, drivers, the NLA and the simulations).
 */
export function motionPaths(s0: Scene3, targets: { o: Obj3; bone?: string }[], from: number, to: number): Path[] {
  const s = cloneScene(s0);
  const n = Math.max(0, Math.round(to) - Math.round(from) + 1);
  const out: Path[] = targets.map(({ o, bone }) => ({ o: o.id, bone, from: Math.round(from), pts: new Float32Array(n * 3), keys: keyFrames(s0, o, bone) }));
  const v = new THREE.Vector3();
  for (let i = 0; i < n; i++) {
    const f = Math.round(from) + i;
    s.frame = f;
    applyFrame(s, f);
    targets.forEach(({ o, bone }, k) => {
      const c = s.objs.find((x) => x.id === o.id);
      if (!c) return;
      const W = objWorld(s, c);
      if (bone) {
        const m = poseMatrices(c, false, s).get(bone);
        v.setFromMatrixPosition(m ? W.clone().multiply(m) : W);
      } else v.setFromMatrixPosition(W);
      v.toArray(out[k].pts, i * 3);
    });
  }
  return out;
}

export interface Ghost {
  o: string;
  /** frames from the current one (−: before) */
  df: number;
  /** the mesh as it is then, in the world */
  m: MeshData;
}

/** Ghosts of meshes at the frames around `f` (as set in `viz`). */
export function onionGhosts(s0: Scene3, objs: Obj3[], f: number, viz: AnimViz): Ghost[] {
  const out: Ghost[] = [];
  const meshes = objs.filter((o) => o.mesh);
  if (!meshes.length) return out;
  const s = cloneScene(s0);
  const step = Math.max(1, Math.round(viz.step));
  const dfs: number[] = [];
  for (let k = 1; k <= Math.max(0, Math.round(viz.before)); k++) dfs.push(-k * step);
  for (let k = 1; k <= Math.max(0, Math.round(viz.after)); k++) dfs.push(k * step);
  for (const df of dfs) {
    const g = f + df;
    s.frame = g;
    applyFrame(s, g);
    for (const o of meshes) {
      const c = s.objs.find((x) => x.id === o.id);
      const m = c && evalMesh(s, c);
      if (!c || !m) continue;
      const W = objWorld(s, c);
      const p = new THREE.Vector3();
      const v = m.v.slice();
      for (let i = 0; i < v.length; i += 3) {
        p.set(v[i], v[i + 1], v[i + 2]).applyMatrix4(W);
        v[i] = p.x;
        v[i + 1] = p.y;
        v[i + 2] = p.z;
      }
      out.push({ o: o.id, df, m: { v, f: m.f } });
    }
  }
  return out;
}

export type Tween = "push" | "relax" | "breakdown";

/**
 * Moves the properties' current values against the keys either side of frame `f`:
 * push away from the in-between by `k` (0.25: a quarter more), relax towards it by `k`, or breakdown: the pose `k`
 * of the way from the key before to the key after. Returns the properties that changed (those with keys both sides).
 */
export function tweenPose(s: Scene3, o: Obj3, props: string[], f: number, mode: Tween, k: number): string[] {
  const done: string[] = [];
  for (const p of props) {
    const tr = trackOf(s.tracks, o.id, p);
    const def = propDef(p);
    if (!tr || !def) continue;
    const prev = [...tr.keys].reverse().find((x) => x.f < f - 1e-6);
    const next = tr.keys.find((x) => x.f > f + 1e-6);
    if (!prev || !next) continue;
    const P = evalTrack(tr, prev.f)!,
      N = evalTrack(tr, next.f)!;
    const C = def.get(o);
    if (!C) continue;
    const t = (f - prev.f) / (next.f - prev.f);
    const v = C.map((c, i) => {
      const mid = P[i] + (N[i] - P[i]) * t;
      if (mode === "push") return c + (c - mid) * k;
      if (mode === "relax") return c + (mid - c) * k;
      return P[i] + (N[i] - P[i]) * k;
    });
    def.set(o, v);
    done.push(p);
  }
  return done;
}

// ------------------------------------------------------------ drawing them

const PATH_BEFORE = new THREE.Color(0x4ea8ff),
  PATH_AFTER = new THREE.Color(0xffb347);

/** The paths as lines with a dot per frame (bigger, white ones at the keys), coloured past / to come. */
export function pathObjects(paths: Path[], frame: number): THREE.Object3D[] {
  const out: THREE.Object3D[] = [];
  for (const p of paths) {
    const n = p.pts.length / 3;
    if (n < 2) continue;
    const col = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) (p.from + i <= frame ? PATH_BEFORE : PATH_AFTER).toArray(col, i * 3);
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(p.pts.slice(), 3));
    g.setAttribute("color", new THREE.BufferAttribute(col, 3));
    out.push(new THREE.Line(g, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.85, depthTest: false })));
    out.push(new THREE.Points(g.clone(), new THREE.PointsMaterial({ vertexColors: true, size: 4, sizeAttenuation: false, depthTest: false })));
    const ks = p.keys.filter((f) => f >= p.from && f < p.from + n);
    if (ks.length) {
      const kp = new Float32Array(ks.length * 3);
      ks.forEach((f, i) => kp.set(p.pts.subarray((f - p.from) * 3, (f - p.from) * 3 + 3), i * 3));
      const kg = new THREE.BufferGeometry();
      kg.setAttribute("position", new THREE.BufferAttribute(kp, 3));
      out.push(new THREE.Points(kg, new THREE.PointsMaterial({ color: 0xffffff, size: 8, sizeAttenuation: false, depthTest: false })));
    }
  }
  for (const o of out) o.renderOrder = 10;
  return out;
}

/** The ghosts as see-through shapes: red before, green after, fainter further away. */
export function ghostObjects(ghosts: Ghost[], viz: AnimViz): THREE.Object3D[] {
  const out: THREE.Object3D[] = [];
  const far = Math.max(1, Math.max(viz.before, viz.after) * Math.max(1, viz.step));
  for (const gh of ghosts) {
    const pos: number[] = [];
    for (const f of gh.m.f) for (let k = 1; k + 1 < f.length; k++) for (const i of [f[0], f[k], f[k + 1]]) pos.push(gh.m.v[i * 3], gh.m.v[i * 3 + 1], gh.m.v[i * 3 + 2]);
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    g.computeVertexNormals();
    const op = 0.32 * (1 - (Math.abs(gh.df) - 1) / (far + 1));
    const mat = new THREE.MeshBasicMaterial({ color: gh.df < 0 ? 0xff5050 : 0x50d070, transparent: true, opacity: Math.max(0.06, op), depthWrite: false, side: THREE.DoubleSide });
    const mesh = new THREE.Mesh(g, mat);
    mesh.renderOrder = 5;
    out.push(mesh);
  }
  return out;
}
