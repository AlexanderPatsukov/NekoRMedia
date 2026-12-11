// Grease Pencil: drawing with strokes in 3D space. A pencil object (an empty holding `gp`) has layers; a layer has
// drawings on frames (each shows until the layer's next drawing: frame-by-frame animation), a drawing has strokes, a
// stroke is points with pressure and a material (a line colour, a fill colour or both). Strokes are drawn as flat
// bands turned towards the camera (like ink on glass), closed strokes with a fill are filled. Onion skin shows the
// drawings before and after the current one faintly. Line Art draws the outlines of meshes (silhouettes, creases and
// open edges, only where the camera sees them) as strokes of its own, again every frame.
import * as THREE from "three";
import { MeshBVH } from "three-mesh-bvh";
import { collMembers } from "./collections";
import { evalMesh } from "./cache";
import { objWorld } from "./cons";
import { newId, type Obj3, type Scene3 } from "./model";

export interface GPStroke {
  /** x, y, z (in the object's space) and pressure (0…1) per point */
  p: number[];
  /** material index */
  mat: number;
  /** line width at full pressure (world units, before the object's thickness) */
  w: number;
  /** joined back to its first point (a fill needs it) */
  cyclic?: boolean;
}
export interface GPFrame {
  f: number;
  strokes: GPStroke[];
}
export interface GPLayer {
  id: string;
  name: string;
  show: boolean;
  lock: boolean;
  opacity: number;
  frames: GPFrame[];
}
export interface GPMat {
  name: string;
  /** line colour (null: no line) and fill colour (null: no fill), hex */
  stroke: string | null;
  fill: string | null;
}
export interface LineArt {
  on: boolean;
  /** which meshes: the whole scene, a collection or one object */
  source: "scene" | "coll" | "obj";
  target?: string;
  /** edges bent more than this (degrees) count as creases */
  crease: number;
  /** also open edges (a single polygon) and creases, not only silhouettes */
  creases: boolean;
  borders: boolean;
  width: number;
  mat: number;
}
export interface GPData {
  layers: GPLayer[];
  active: string;
  mats: GPMat[];
  /** the material new strokes get */
  mat: number;
  /** all strokes' width multiplier */
  thick: number;
  /** widths are screen pixels (the same on screen near and far) instead of world units */
  px?: boolean;
  onion: { on: boolean; before: number; after: number; opacity: number };
  lineart?: LineArt;
}

export function newGP(): GPData {
  const l = newLayer("Lines");
  return {
    layers: [l],
    active: l.id,
    mats: [
      { name: "Black", stroke: "#111111", fill: null },
      { name: "Red", stroke: "#d02a2a", fill: null },
      { name: "Fill", stroke: "#1a1a1a", fill: "#e0b060" },
    ],
    mat: 0,
    thick: 1,
    onion: { on: false, before: 2, after: 2, opacity: 0.35 },
  };
}
export const newLayer = (name: string): GPLayer => ({ id: newId(), name, show: true, lock: false, opacity: 1, frames: [] });

/** The drawing of a layer that shows at frame `f` (the last one starting at or before it). */
export function frameAt(l: GPLayer, f: number): GPFrame | undefined {
  let best: GPFrame | undefined;
  for (const fr of l.frames) if (fr.f <= f + 1e-6 && (!best || fr.f > best.f)) best = fr;
  return best;
}

/** The drawing to put strokes on at frame `f`: the one starting there, made (empty) when there is none. */
export function drawFrame(l: GPLayer, f: number): GPFrame {
  const at = Math.round(f);
  let fr = l.frames.find((x) => x.f === at);
  if (!fr) {
    fr = { f: at, strokes: [] };
    l.frames.push(fr);
    l.frames.sort((a, b) => a.f - b.f);
  }
  return fr;
}

/** The drawings before and after the one showing at `f` (for onion skin): [frame, how far away (−n…n)]. */
export function onionFrames(l: GPLayer, f: number, before: number, after: number): [GPFrame, number][] {
  const cur = frameAt(l, f);
  const i = cur ? l.frames.indexOf(cur) : -1;
  const out: [GPFrame, number][] = [];
  for (let k = 1; k <= before; k++) if (i - k >= 0) out.push([l.frames[i - k], -k]);
  for (let k = 1; k <= after; k++) {
    const j = cur ? i + k : k - 1;
    if (j >= 0 && j < l.frames.length && l.frames[j].f > f) out.push([l.frames[j], k]);
  }
  return out;
}

// ------------------------------------------------------------ geometry

/** Smooths a stroke as drawn (a light average along it; the ends stay). */
export function smoothStroke(p: number[], passes = 2): number[] {
  const n = p.length / 4;
  if (n < 3) return p;
  let a = p.slice();
  for (let k = 0; k < passes; k++) {
    const b = a.slice();
    for (let i = 1; i < n - 1; i++) for (let j = 0; j < 3; j++) b[i * 4 + j] = a[(i - 1) * 4 + j] * 0.25 + a[i * 4 + j] * 0.5 + a[(i + 1) * 4 + j] * 0.25;
    a = b;
  }
  return a;
}

/** Leaves out points closer than `min` to the last one kept. */
export function thinStroke(p: number[], min: number): number[] {
  const out: number[] = p.slice(0, 4);
  for (let i = 4; i < p.length; i += 4) {
    const l = out.length - 4;
    const d = Math.hypot(p[i] - out[l], p[i + 1] - out[l + 1], p[i + 2] - out[l + 2]);
    if (d >= min || i === p.length - 4) out.push(p[i], p[i + 1], p[i + 2], p[i + 3]);
  }
  return out;
}

/**
 * Bands for strokes, turned towards the camera at `eye` (in the object's space): two vertices per point, `thick`
 * scaling every width. Later strokes sit a hair nearer the camera, so they cover earlier ones on the same plane.
 */
/**
 * `pxk`: widths are pixels, and one pixel is `pxk` units at a distance of 1 (perspective) or everywhere (`ortho`).
 */
export function strokeBands(strokes: GPStroke[], eye: THREE.Vector3, thick: number, lift = 0, pad = false, pxk = 0, ortho = false): THREE.BufferGeometry {
  const pos: number[] = [];
  const idx: number[] = [];
  const a = new THREE.Vector3(),
    b = new THREE.Vector3(),
    c = new THREE.Vector3(),
    tan = new THREE.Vector3(),
    to = new THREE.Vector3(),
    side = new THREE.Vector3();
  strokes.forEach((st, si) => {
    const n = st.p.length / 4;
    if (n < 1) return;
    const cyc = !!st.cyclic && n > 2;
    const base = pos.length / 3;
    const P = (i: number, v: THREE.Vector3) => v.set(st.p[i * 4], st.p[i * 4 + 1], st.p[i * 4 + 2]);
    for (let i = 0; i < n; i++) {
      P(i, b);
      const ip = cyc ? (i - 1 + n) % n : Math.max(0, i - 1),
        inx = cyc ? (i + 1) % n : Math.min(n - 1, i + 1);
      P(ip, a);
      P(inx, c);
      tan.subVectors(c, a);
      if (tan.lengthSq() < 1e-16) tan.set(1, 0, 0);
      tan.normalize();
      to.subVectors(eye, b);
      const dist = Math.max(1e-6, to.length());
      to.divideScalar(dist);
      side.crossVectors(tan, to);
      if (side.lengthSq() < 1e-12) side.set(0, 1, 0);
      side.normalize();
      // pressure thins the line; a single point is a dot
      const pr = Math.max(0.05, st.p[i * 4 + 3] ?? 1);
      const hw = st.w * thick * pr * 0.5 * (pxk > 0 ? (ortho ? pxk : dist * pxk) : 1);
      // (pad: the band also lifted by its half width, so lines on a surface's edge are not half inside it)
      const near = (si * 2e-5 + lift) * dist + (pad ? hw : 0);
      const x = b.x + to.x * near,
        y = b.y + to.y * near,
        z = b.z + to.z * near;
      pos.push(x + side.x * hw, y + side.y * hw, z + side.z * hw, x - side.x * hw, y - side.y * hw, z - side.z * hw);
    }
    if (n === 1) {
      // a dot: a small square across the band
      const hw = st.w * thick * Math.max(0.05, st.p[3]) * 0.5;
      tan.crossVectors(side, to).normalize().multiplyScalar(hw);
      pos.splice(base * 3, 6, b.x + side.x * hw + tan.x, b.y + side.y * hw + tan.y, b.z + side.z * hw + tan.z, b.x - side.x * hw + tan.x, b.y - side.y * hw + tan.y, b.z - side.z * hw + tan.z);
      pos.push(b.x + side.x * hw - tan.x, b.y + side.y * hw - tan.y, b.z + side.z * hw - tan.z, b.x - side.x * hw - tan.x, b.y - side.y * hw - tan.y, b.z - side.z * hw - tan.z);
      idx.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
      return;
    }
    const segs = cyc ? n : n - 1;
    for (let i = 0; i < segs; i++) {
      const p0 = base + i * 2,
        p1 = base + ((i + 1) % n) * 2;
      idx.push(p0, p0 + 1, p1, p0 + 1, p1 + 1, p1);
    }
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeBoundingSphere();
  return g;
}

/** Fills of closed strokes: each outline laid flat on its own plane and cut into triangles. */
export function strokeFills(strokes: GPStroke[]): THREE.BufferGeometry {
  const pos: number[] = [];
  const idx: number[] = [];
  for (const st of strokes) {
    const n = st.p.length / 4;
    if (n < 3) continue;
    const pts: THREE.Vector3[] = [];
    for (let i = 0; i < n; i++) pts.push(new THREE.Vector3(st.p[i * 4], st.p[i * 4 + 1], st.p[i * 4 + 2]));
    // the plane: Newell's normal
    const nm = new THREE.Vector3();
    for (let i = 0; i < n; i++) {
      const a = pts[i],
        b = pts[(i + 1) % n];
      nm.x += (a.y - b.y) * (a.z + b.z);
      nm.y += (a.z - b.z) * (a.x + b.x);
      nm.z += (a.x - b.x) * (a.y + b.y);
    }
    if (nm.lengthSq() < 1e-14) continue;
    nm.normalize();
    const u = new THREE.Vector3().crossVectors(Math.abs(nm.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0), nm).normalize();
    const v = new THREE.Vector3().crossVectors(nm, u);
    const flat = pts.map((p) => new THREE.Vector2(p.dot(u), p.dot(v)));
    const tris = THREE.ShapeUtils.triangulateShape(flat, []);
    const base = pos.length / 3;
    for (const p of pts) pos.push(p.x, p.y, p.z);
    for (const t of tris) idx.push(base + t[0], base + t[1], base + t[2]);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeBoundingSphere();
  return g;
}

// ------------------------------------------------------------ erasing

/** Takes away the parts of strokes within `r` of a point (strokes fall apart where points went). Returns whether any did. */
export function eraseAt(fr: GPFrame, at: THREE.Vector3, r: number, dist: (p: THREE.Vector3) => number = (p) => p.distanceTo(at)): boolean {
  let any = false;
  const out: GPStroke[] = [];
  const v = new THREE.Vector3();
  for (const st of fr.strokes) {
    const n = st.p.length / 4;
    let cur: number[] = [];
    const parts: number[][] = [];
    let hit = false;
    for (let i = 0; i < n; i++) {
      v.set(st.p[i * 4], st.p[i * 4 + 1], st.p[i * 4 + 2]);
      if (dist(v) < r) {
        hit = true;
        if (cur.length) parts.push(cur), (cur = []);
      } else cur.push(st.p[i * 4], st.p[i * 4 + 1], st.p[i * 4 + 2], st.p[i * 4 + 3]);
    }
    if (cur.length) parts.push(cur);
    if (!hit) {
      out.push(st);
      continue;
    }
    any = true;
    for (const p of parts) if (p.length >= 8) out.push({ ...st, p, cyclic: false });
  }
  if (any) fr.strokes = out;
  return any;
}

// ------------------------------------------------------------ line art

interface Edge {
  a: number;
  b: number;
}

/** The meshes Line Art draws (world space). */
function lineArtMeshes(s: Scene3, la: LineArt, self: Obj3): { v: Float32Array; f: number[][] }[] {
  const objs = la.source === "obj" ? s.objs.filter((o) => o.id === la.target) : la.source === "coll" && la.target ? collMembers(s, la.target) : s.objs;
  const out: { v: Float32Array; f: number[][] }[] = [];
  for (const o of objs) {
    if (o.id === self.id || o.kind !== "mesh" || !o.mesh || !o.visible || o.render === false) continue;
    const m = evalMesh(s, o);
    // as drawn: bent by its bones, shape keys and cloth too
    if (!m || !m.f.length) continue;
    const W = objWorld(s, o);
    const v = new Float32Array(m.v.length);
    const p = new THREE.Vector3();
    for (let i = 0; i < m.v.length; i += 3) {
      p.set(m.v[i], m.v[i + 1], m.v[i + 2]).applyMatrix4(W);
      v[i] = p.x;
      v[i + 1] = p.y;
      v[i + 2] = p.z;
    }
    out.push({ v, f: m.f });
  }
  return out;
}

/**
 * Line Art strokes (world space) seen from `eye`: silhouette edges (one polygon faces the camera, the other away),
 * creases and open edges, cut where something hides them, joined into strokes.
 */
export function lineArt(s: Scene3, self: Obj3, la: LineArt, eye: THREE.Vector3): number[][] {
  const meshes = lineArtMeshes(s, la, self);
  if (!meshes.length) return [];
  // every mesh of the scene hides lines (not only those drawn): one triangle soup for the visibility rays
  const blockers = la.source === "scene" ? meshes : lineArtMeshes(s, { ...la, source: "scene" }, self);
  const tri: number[] = [];
  for (const m of blockers)
    for (const f of m.f)
      for (let k = 1; k + 1 < f.length; k++) for (const i of [f[0], f[k], f[k + 1]]) tri.push(m.v[i * 3], m.v[i * 3 + 1], m.v[i * 3 + 2]);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(tri, 3));
  const bvh = new MeshBVH(geo);
  const cosC = Math.cos((la.crease * Math.PI) / 180);
  const segs: [THREE.Vector3, THREE.Vector3][] = [];
  const A = new THREE.Vector3(),
    B = new THREE.Vector3(),
    C = new THREE.Vector3();
  let size = 0;
  {
    const box = new THREE.Box3().setFromBufferAttribute(geo.getAttribute("position") as THREE.BufferAttribute);
    size = box.getSize(new THREE.Vector3()).length();
  }
  const ray = new THREE.Ray();
  const visible = (p: THREE.Vector3) => {
    const d = p.distanceTo(eye);
    if (d < 1e-6) return true;
    ray.origin.copy(eye);
    ray.direction.subVectors(p, eye).divideScalar(d);
    const hit = bvh.raycastFirst(ray, THREE.DoubleSide);
    return !hit || hit.distance > d - Math.max(1e-4, d * 2e-3);
  };
  for (const m of meshes) {
    const nrm: THREE.Vector3[] = [];
    const cen: THREE.Vector3[] = [];
    for (const f of m.f) {
      const n = new THREE.Vector3();
      const c = new THREE.Vector3();
      for (let k = 0; k < f.length; k++) {
        A.fromArray(m.v, f[k] * 3);
        B.fromArray(m.v, f[(k + 1) % f.length] * 3);
        n.x += (A.y - B.y) * (A.z + B.z);
        n.y += (A.z - B.z) * (A.x + B.x);
        n.z += (A.x - B.x) * (A.y + B.y);
        c.add(A);
      }
      nrm.push(n.normalize());
      cen.push(c.divideScalar(f.length));
    }
    const edges = new Map<string, { e: Edge; faces: number[] }>();
    m.f.forEach((f, fi) => {
      for (let k = 0; k < f.length; k++) {
        const a = f[k],
          b = f[(k + 1) % f.length];
        const key = a < b ? `${a},${b}` : `${b},${a}`;
        let e = edges.get(key);
        if (!e) edges.set(key, (e = { e: { a: Math.min(a, b), b: Math.max(a, b) }, faces: [] }));
        e.faces.push(fi);
      }
    });
    const facing = m.f.map((_, fi) => nrm[fi].dot(C.subVectors(eye, cen[fi])) > 0);
    for (const { e, faces } of edges.values()) {
      let take = false;
      if (faces.length === 1) take = la.borders && facing[faces[0]];
      else if (faces.length === 2) {
        const [f0, f1] = faces;
        if (facing[f0] !== facing[f1]) take = true;
        else if (la.creases && (facing[f0] || facing[f1]) && nrm[f0].dot(nrm[f1]) < cosC) take = true;
      }
      if (!take) continue;
      A.fromArray(m.v, e.a * 3);
      B.fromArray(m.v, e.b * 3);
      // looked at in steps: the visible runs of the edge
      const len = A.distanceTo(B);
      const steps = Math.max(1, Math.min(64, Math.ceil(len / Math.max(1e-4, size / 200))));
      let start: THREE.Vector3 | null = null;
      // a hair off the surface, towards the camera, so an edge does not hide itself
      const lift = (p: THREE.Vector3) => p.clone().addScaledVector(C.subVectors(eye, p).normalize(), Math.max(1e-4, size * 1e-3));
      for (let i = 0; i <= steps; i++) {
        const p = A.clone().lerp(B, i / steps);
        const vis = visible(lift(p));
        if (vis && !start) start = p;
        if ((!vis || i === steps) && start) {
          const end = vis ? p : A.clone().lerp(B, Math.max(0, i - 0.5) / steps);
          if (end.distanceToSquared(start) > 1e-14) segs.push([start, end]);
          start = null;
        }
      }
    }
  }
  geo.dispose();
  return chain(segs, size * 1e-4);
}

/** Joins segments that meet end to end into strokes (flat lists of x, y, z). */
export function chain(segs: [THREE.Vector3, THREE.Vector3][], eps: number): number[][] {
  const key = (p: THREE.Vector3) => `${Math.round(p.x / eps)},${Math.round(p.y / eps)},${Math.round(p.z / eps)}`;
  const at = new Map<string, number[]>();
  segs.forEach(([a, b], i) => {
    for (const k of [key(a), key(b)]) (at.get(k) ?? at.set(k, []).get(k)!).push(i);
  });
  const used = new Uint8Array(segs.length);
  const out: number[][] = [];
  for (let i = 0; i < segs.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    const pts: THREE.Vector3[] = [segs[i][0], segs[i][1]];
    // grow both ways
    for (const dir of [1, 0]) {
      for (;;) {
        const end = dir ? pts[pts.length - 1] : pts[0];
        const next = (at.get(key(end)) ?? []).find((j) => !used[j]);
        if (next === undefined) break;
        used[next] = 1;
        const [a, b] = segs[next];
        const other = key(a) === key(end) ? b : a;
        if (dir) pts.push(other);
        else pts.unshift(other);
      }
    }
    out.push(pts.flatMap((p) => [p.x, p.y, p.z]));
  }
  return out;
}

// ------------------------------------------------------------ drawing it

const ONION_BEFORE = new THREE.Color("#3fd25a"),
  ONION_AFTER = new THREE.Color("#4a86ff");

interface BandList {
  strokes: GPStroke[];
  mesh: THREE.Mesh;
  lift: number;
  pad: boolean;
}

/** What shows a pencil object: its strokes' bands (turned to the camera on `face`) and fills. */
export class GPView {
  readonly group = new THREE.Group();
  private bands: BandList[] = [];
  private fills: THREE.Mesh[] = [];
  private mats: THREE.Material[] = [];
  private key = "";
  private eye = new THREE.Vector3(NaN, NaN, NaN);
  private thick = 1;
  private px = false;
  /** a pixel's size at a distance of 1 (pixel widths) */
  private pxk = 0;
  private ortho = false;
  private laKey = "";
  private laStrokes: GPStroke[] = [];

  constructor() {
    this.group.name = "pencil";
  }

  /** Brings it in line with the object at the scene's frame (`path`: materials the path tracer shows as drawn). */
  update(s: Scene3, ob: Obj3, opts: { render: boolean; path: boolean }) {
    const gp = ob.gp;
    if (!gp) return;
    const f = s.frame;
    const la = gp.lineart?.on ? gp.lineart : null;
    if (la) this.lineArt(s, ob, la);
    else (this.laStrokes = []), (this.laKey = "");
    const shown = gp.layers.map((l) => frameAt(l, f)?.f ?? "-").join(",");
    const onion = gp.onion.on && !opts.render ? gp.layers.map((l) => onionFrames(l, f, gp.onion.before, gp.onion.after).map(([fr]) => fr.f).join(".")).join(",") : "";
    const meta = JSON.stringify([gp.mats, gp.thick, gp.onion, gp.layers.map((l) => [l.show, l.opacity]), la]);
    const key = `${ob.rev}|${shown}|${onion}|${meta}|${opts.render}|${opts.path}|${this.laKey}`;
    if (key === this.key) return;
    this.key = key;
    this.clear();
    this.thick = gp.thick;
    this.px = !!gp.px;
    let order = 0;
    const add = (strokes: GPStroke[], color: THREE.Color, opacity: number, fill: boolean, lift: number, pad = false) => {
      if (!strokes.length) return;
      const mat = opts.path
        ? new THREE.MeshStandardMaterial({ color: 0x000000, emissive: color, roughness: 1, metalness: 0, side: THREE.DoubleSide, transparent: opacity < 1, opacity })
        : new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide, transparent: opacity < 1, opacity, toneMapped: false, polygonOffset: fill, polygonOffsetFactor: fill ? 1 : 0, polygonOffsetUnits: fill ? 1 : 0 });
      this.mats.push(mat);
      const mesh = new THREE.Mesh(fill ? strokeFills(strokes) : new THREE.BufferGeometry(), mat);
      mesh.renderOrder = order++;
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      mesh.raycast = () => {};
      this.group.add(mesh);
      if (fill) this.fills.push(mesh);
      else this.bands.push({ strokes, mesh, lift, pad });
    };
    const byMat = (strokes: GPStroke[]) => {
      const m = new Map<number, GPStroke[]>();
      for (const st of strokes) (m.get(st.mat) ?? m.set(st.mat, []).get(st.mat)!).push(st);
      return m;
    };
    gp.layers.forEach((l, li) => {
      if (!l.show) return;
      // onion skin under the layer's drawing
      if (onion)
        for (const [fr, d] of onionFrames(l, f, gp.onion.before, gp.onion.after)) {
          const k = Math.abs(d);
          const n = d < 0 ? gp.onion.before : gp.onion.after;
          add(fr.strokes, d < 0 ? ONION_BEFORE : ONION_AFTER, gp.onion.opacity * (1 - (k - 1) / Math.max(1, n)) * l.opacity, false, li * 1e-4);
        }
      const fr = frameAt(l, f);
      if (!fr) return;
      const groups = byMat(fr.strokes);
      for (const [mi, sts] of groups) {
        const gm = gp.mats[mi] ?? gp.mats[0];
        if (gm?.fill) add(sts, new THREE.Color(gm.fill), l.opacity, true, 0);
      }
      for (const [mi, sts] of groups) {
        const gm = gp.mats[mi] ?? gp.mats[0];
        if (gm?.stroke) add(sts, new THREE.Color(gm.stroke), l.opacity, false, li * 1e-4 + 5e-5);
      }
    });
    if (this.laStrokes.length && la) {
      const gm = gp.mats[la.mat] ?? gp.mats[0];
      add(this.laStrokes, new THREE.Color(gm?.stroke ?? "#111111"), 1, false, 1e-3, true);
    }
    this.eye.set(NaN, NaN, NaN);
  }

  /** Line Art from the scene's camera, again only when the camera or the meshes moved. */
  private lineArt(s: Scene3, ob: Obj3, la: LineArt) {
    const cam = s.objs.find((o) => o.id === s.cam);
    if (!cam) return void ((this.laStrokes = []), (this.laKey = ""));
    const src = s.objs.filter((o) => o.kind === "mesh" && o.id !== ob.id).map((o) => [o.id, o.rev, o.pos, o.rot, o.scl, o.visible, o.colls, o.parent, o.mods?.length]);
    const camW = objWorld(s, cam);
    const W = objWorld(s, ob);
    // posed bones bend the meshes the lines are drawn from
    const arms = s.objs.filter((o) => o.kind === "armature").map((o) => [o.id, o.rev, o.pose, o.pos, o.rot, o.scl]);
    const key = JSON.stringify([src, arms, camW.elements.map((x) => +x.toFixed(5)), W.elements.map((x) => +x.toFixed(5)), la, s.frame]);
    if (key === this.laKey) return;
    this.laKey = key;
    const eye = new THREE.Vector3().setFromMatrixPosition(camW);
    const inv = W.clone().invert();
    const p = new THREE.Vector3();
    this.laStrokes = lineArt(s, ob, la, eye).map((pts) => {
      const out: number[] = [];
      for (let i = 0; i < pts.length; i += 3) {
        p.set(pts[i], pts[i + 1], pts[i + 2]).applyMatrix4(inv);
        out.push(p.x, p.y, p.z, 1);
      }
      return { p: out, mat: la.mat, w: la.width };
    });
  }

  /** Turns the bands towards a camera at `eye` (in the object's space); `pxk`: a pixel's size at distance 1. */
  face(eye: THREE.Vector3, pxk = 0, ortho = false) {
    const k = this.px ? pxk : 0;
    if (eye.distanceToSquared(this.eye) < 1e-10 && Math.abs(k - this.pxk) < 1e-9 && ortho === this.ortho) return;
    this.eye.copy(eye);
    this.pxk = k;
    this.ortho = ortho;
    for (const b of this.bands) {
      b.mesh.geometry.dispose();
      b.mesh.geometry = strokeBands(b.strokes, eye, this.thick, b.lift, b.pad, k, ortho);
    }
  }

  private clear() {
    for (const b of this.bands) b.mesh.geometry.dispose();
    for (const m of this.fills) m.geometry.dispose();
    for (const m of this.mats) m.dispose();
    this.bands = [];
    this.fills = [];
    this.mats = [];
    this.group.clear();
  }

  dispose() {
    this.clear();
    this.group.removeFromParent();
  }
}

/** Where a camera is, in an object's space (a far point behind an orthographic camera). */
export function eyeIn(cam: THREE.Camera, obj: THREE.Object3D): THREE.Vector3 {
  cam.updateMatrixWorld();
  const e = new THREE.Vector3().setFromMatrixPosition(cam.matrixWorld);
  if ((cam as THREE.OrthographicCamera).isOrthographicCamera) e.add(new THREE.Vector3(0, 0, 1).transformDirection(cam.matrixWorld).multiplyScalar(1e4));
  return obj.worldToLocal(e);
}
