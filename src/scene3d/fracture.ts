// Cell fracture: a mesh broken into pieces along Voronoi cells (the space nearest each of a set of random points
// inside it). Each cell is a convex block cut out of the box around the mesh by the planes halfway to the other
// points; the piece is that block's overlap with the mesh (so hollow and bent shapes break right). The pieces become
// active rigid bodies, glued to their neighbours by joints that break when they are hit hard enough.
import * as THREE from "three";
import { MeshBVH } from "three-mesh-bvh";
import { Brush, Evaluator, INTERSECTION } from "three-bvh-csg";
import { addTo, newCollection } from "./collections";
import { fromTriangles, vcount, type MeshData, type V3 } from "./mesh";
import { defaultBody, defaultJoint, emptyObj, meshObj, uniqueName, type Obj3, type Scene3 } from "./model";
import { toGeometry } from "./mods";

function rng(seed: number) {
  let a = seed >>> 0 || 1;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type P3 = THREE.Vector3;
/** A convex block: its faces (points in order), each with the cell across it (-1: the outer box). */
interface Block {
  faces: { pts: P3[]; across: number }[];
}

const boxBlock = (b: THREE.Box3): Block => {
  const { min: a, max: z } = b;
  const P = (x: number, y: number, w: number) => new THREE.Vector3(x, y, w);
  const c = [P(a.x, a.y, a.z), P(z.x, a.y, a.z), P(z.x, z.y, a.z), P(a.x, z.y, a.z), P(a.x, a.y, z.z), P(z.x, a.y, z.z), P(z.x, z.y, z.z), P(a.x, z.y, z.z)];
  const quads = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [2, 3, 7, 6], [1, 2, 6, 5], [0, 4, 7, 3]];
  return { faces: quads.map((q) => ({ pts: q.map((i) => c[i].clone()), across: -1 })) };
};

/** Cuts the block by the plane n·x = d, keeping n·x <= d; the new face looks across to cell `across`. */
function clip(b: Block, n: P3, d: number, across: number): Block {
  const EPS = 1e-9;
  const out: Block["faces"] = [];
  const cut: P3[] = [];
  for (const f of b.faces) {
    const kept: P3[] = [];
    for (let i = 0; i < f.pts.length; i++) {
      const p = f.pts[i],
        q = f.pts[(i + 1) % f.pts.length];
      const dp = n.dot(p) - d,
        dq = n.dot(q) - d;
      if (dp <= EPS) kept.push(p);
      if ((dp < -EPS && dq > EPS) || (dp > EPS && dq < -EPS)) {
        const x = p.clone().lerp(q, dp / (dp - dq));
        kept.push(x);
        cut.push(x);
      } else if (Math.abs(dp) <= EPS) cut.push(p);
    }
    if (kept.length >= 3) out.push({ pts: kept, across: f.across });
  }
  if (cut.length >= 3) {
    // the new face: the cut points in turn around their middle (anticlockwise seen from outside, along n)
    const c = cut.reduce((a, p) => a.add(p), new THREE.Vector3()).multiplyScalar(1 / cut.length);
    const u = new THREE.Vector3().subVectors(cut[0], c);
    if (u.lengthSq() < 1e-20) u.set(1, 0, 0).cross(n);
    u.normalize();
    const v = new THREE.Vector3().crossVectors(n, u);
    const ring = cut
      .map((p) => ({ p, a: Math.atan2(v.dot(new THREE.Vector3().subVectors(p, c)), u.dot(new THREE.Vector3().subVectors(p, c))) }))
      .sort((x, y) => x.a - y.a)
      .map((x) => x.p)
      .filter((p, i, arr) => i === 0 || p.distanceToSquared(arr[i - 1]) > 1e-16);
    if (ring.length > 3 && ring[0].distanceToSquared(ring[ring.length - 1]) < 1e-16) ring.pop();
    if (ring.length >= 3) out.push({ pts: ring, across });
  }
  return { faces: out };
}

const area = (pts: P3[]) => {
  const s = new THREE.Vector3();
  for (let i = 1; i + 1 < pts.length; i++) s.add(new THREE.Vector3().subVectors(pts[i], pts[0]).cross(new THREE.Vector3().subVectors(pts[i + 1], pts[0])));
  return s.length() / 2;
};

/** The Voronoi cells of the points within the box: each as a block and the cells next to it. */
export function voronoiCells(box: THREE.Box3, pts: P3[]): { block: Block; next: number[] }[] {
  return pts.map((p, i) => {
    let b = boxBlock(box);
    // nearer points first: the block shrinks fast, the far planes then miss it
    const order = pts.map((q, j) => ({ j, d: q.distanceToSquared(p) })).filter((x) => x.j !== i).sort((x, y) => x.d - y.d);
    for (const { j } of order) {
      const q = pts[j];
      const n = new THREE.Vector3().subVectors(q, p);
      const len = n.length();
      if (len < 1e-9) continue;
      n.divideScalar(len);
      const d = n.dot(new THREE.Vector3().addVectors(p, q).multiplyScalar(0.5));
      // the whole block is on this side already
      let far = -Infinity;
      for (const f of b.faces) for (const x of f.pts) far = Math.max(far, n.dot(x) - d);
      if (far <= 1e-9) continue;
      b = clip(b, n, d, j);
      if (!b.faces.length) break;
    }
    const next = [...new Set(b.faces.filter((f) => f.across >= 0 && area(f.pts) > 1e-8).map((f) => f.across))];
    return { block: b, next };
  });
}

const blockMesh = (b: Block): MeshData => {
  const pos: number[] = [];
  for (const f of b.faces) for (let k = 1; k + 1 < f.pts.length; k++) for (const p of [f.pts[0], f.pts[k], f.pts[k + 1]]) pos.push(p.x, p.y, p.z);
  return fromTriangles(pos, null, null);
};

/** Points inside a mesh (by the crossings of a ray), in its bounds; falls back to the box when it is open. */
function insidePoints(m: MeshData, n: number, seed: number, box: THREE.Box3): P3[] {
  const r = rng(seed * 7919 + 101);
  const g = toGeometry(m);
  const bvh = new MeshBVH(g);
  const ray = new THREE.Ray(new THREE.Vector3(), new THREE.Vector3(1, 0.0137, 0.0071).normalize());
  const out: P3[] = [];
  for (let tries = 0; out.length < n && tries < n * 60; tries++) {
    ray.origin.set(box.min.x + r() * (box.max.x - box.min.x), box.min.y + r() * (box.max.y - box.min.y), box.min.z + r() * (box.max.z - box.min.z));
    if (bvh.raycast(ray, THREE.DoubleSide).length % 2 === 1) out.push(ray.origin.clone());
  }
  while (out.length < n) out.push(new THREE.Vector3(box.min.x + r() * (box.max.x - box.min.x), box.min.y + r() * (box.max.y - box.min.y), box.min.z + r() * (box.max.z - box.min.z)));
  g.dispose();
  return out;
}

export interface Piece {
  /** the piece around its own middle */
  mesh: MeshData;
  /** its middle, in the source mesh's space */
  center: V3;
  /** the other pieces it touches (indices into the list) */
  next: number[];
  volume: number;
}

const evaluator = new Evaluator();
evaluator.attributes = ["position", "uv", "normal"];
evaluator.useGroups = false;

/** Breaks a mesh into about `count` pieces. */
export function fractureMesh(m: MeshData, count: number, seed: number): Piece[] {
  const box = new THREE.Box3().setFromArray(m.v);
  if (box.isEmpty() || !m.f.length) return [];
  const n = Math.max(2, Math.min(250, Math.round(count)));
  const pts = insidePoints(m, n, seed, box);
  const big = box.clone().expandByScalar(box.getSize(new THREE.Vector3()).length() * 0.01 + 1e-4);
  const cells = voronoiCells(big, pts);
  const src = new Brush(toGeometry(m));
  src.updateMatrixWorld(true);
  const raw: (Piece | null)[] = cells.map((c) => {
    if (!c.block.faces.length) return null;
    const cb = new Brush(toGeometry(blockMesh(c.block)));
    cb.updateMatrixWorld(true);
    let res: Brush;
    try {
      res = evaluator.evaluate(src, cb, INTERSECTION);
    } catch {
      cb.geometry.dispose();
      return null;
    }
    cb.geometry.dispose();
    const g = res.geometry;
    const pos = g.attributes.position.array as Float32Array;
    const uv = g.attributes.uv?.array as Float32Array | undefined;
    const pm = fromTriangles(pos, g.index ? (g.index.array as ArrayLike<number>) : null, m.uv && uv ? uv : null);
    g.dispose();
    if (!pm.f.length || vcount(pm) < 4) return null;
    // its volume and middle (by the signed tetrahedra to the origin)
    let vol = 0;
    const c3 = new THREE.Vector3();
    const a = new THREE.Vector3(),
      b = new THREE.Vector3(),
      d = new THREE.Vector3();
    for (const f of pm.f)
      for (let k = 1; k + 1 < f.length; k++) {
        a.fromArray(pm.v, f[0] * 3);
        b.fromArray(pm.v, f[k] * 3);
        d.fromArray(pm.v, f[k + 1] * 3);
        const v6 = a.dot(new THREE.Vector3().crossVectors(b, d));
        vol += v6;
        c3.addScaledVector(a.clone().add(b).add(d), v6 / 4);
      }
    if (Math.abs(vol) < 1e-12) return null;
    c3.divideScalar(vol);
    vol /= 6;
    for (let i = 0; i < pm.v.length; i += 3) {
      pm.v[i] -= c3.x;
      pm.v[i + 1] -= c3.y;
      pm.v[i + 2] -= c3.z;
    }
    return { mesh: pm, center: [c3.x, c3.y, c3.z], next: c.next, volume: Math.abs(vol) };
  });
  src.geometry.dispose();
  // renumber past the cells that came out empty
  const idx = new Map<number, number>();
  const out: Piece[] = [];
  raw.forEach((p, i) => {
    if (!p) return;
    idx.set(i, out.length);
    out.push(p);
  });
  for (const p of out) p.next = p.next.filter((j) => idx.has(j)).map((j) => idx.get(j)!);
  return out;
}

export interface FractureOpts {
  count: number;
  seed: number;
  /** glue neighbouring pieces with joints that break when hit harder than `breakAt` newtons (0: loose pieces) */
  glue: boolean;
  breakAt: number;
}

/**
 * Breaks an object into pieces in the scene: the pieces (active bodies sharing its mass by volume) and their glue
 * joints go into a new collection, the object itself is hidden. Returns the pieces.
 */
export function fractureObj(s: Scene3, o: Obj3, mesh: MeshData, opts: FractureOpts): Obj3[] {
  const pieces = fractureMesh(mesh, opts.count, opts.seed);
  if (pieces.length < 2) return [];
  const local = new THREE.Matrix4().compose(
    new THREE.Vector3(...o.pos),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(...(o.rot.map((r) => (r * Math.PI) / 180) as V3), "XYZ")),
    new THREE.Vector3(...o.scl),
  );
  const total = pieces.reduce((a, p) => a + p.volume, 0) || 1;
  const mass = o.body?.type === "active" ? o.body.mass : 1;
  const objs = pieces.map((p, i) => {
    const po = meshObj(uniqueName(s, `${o.name}.${String(i + 1).padStart(3, "0")}`), p.mesh, o.smooth ?? 0);
    const at = new THREE.Vector3(...p.center).applyMatrix4(local);
    po.pos = [at.x, at.y, at.z];
    po.rot = o.rot.slice() as V3;
    po.scl = o.scl.slice() as V3;
    po.parent = o.parent;
    if (o.mat) po.mat = structuredClone(o.mat);
    po.body = { ...defaultBody("active"), ...(o.body ? { friction: o.body.friction, bounce: o.body.bounce, damp: o.body.damp, angDamp: o.body.angDamp } : {}), shape: "hull", mass: Math.max(1e-3, (mass * p.volume) / total), rest: { pos: po.pos.slice() as V3, rot: po.rot.slice() as V3 } };
    s.objs.push(po);
    return po;
  });
  const coll = newCollection(s, `${o.name} pieces`, objs);
  for (const cid of o.colls ?? []) {
    const c = s.colls?.find((x) => x.id === cid);
    if (c && !coll.parent) coll.parent = c.id;
  }
  if (opts.glue) {
    // a joint halfway between each pair of touching pieces, in the world
    const world = new THREE.Matrix4();
    for (let p = s.objs.find((x) => x.id === o.parent); p; p = s.objs.find((x) => x.id === p!.parent))
      world.premultiply(
        new THREE.Matrix4().compose(new THREE.Vector3(...p.pos), new THREE.Quaternion().setFromEuler(new THREE.Euler(...(p.rot.map((r) => (r * Math.PI) / 180) as V3), "XYZ")), new THREE.Vector3(...p.scl)),
      );
    world.multiply(local);
    pieces.forEach((p, i) =>
      p.next.forEach((j) => {
        if (j <= i) return;
        const m = new THREE.Vector3(...p.center).add(new THREE.Vector3(...pieces[j].center)).multiplyScalar(0.5).applyMatrix4(world);
        const e = emptyObj(uniqueName(s, `${o.name} glue`));
        e.pos = [m.x, m.y, m.z];
        e.joint = { ...defaultJoint("fixed"), a: objs[i].id, b: objs[j].id, breakAt: Math.max(0, opts.breakAt) };
        e.visible = false;
        s.objs.push(e);
        addTo(e, coll.id);
      }),
    );
  }
  // the whole object steps out (its pieces take its place in the simulation too)
  o.visible = false;
  o.render = false;
  delete o.body;
  return objs;
}
