// Metaballs: blobs that melt into one another. Each metaball object adds a soft field around itself (a ball, a capsule
// along its X axis or a rounded box; a negative one takes away); the surface is where the summed field reaches the
// threshold, built as quads over a grid (surface nets with the crossings found along the grid's edges). As in Blender
// the metaballs whose names share the part before the first dot ("Meta", "Meta.001") are one family: the first of them
// by name carries the whole surface, in its own space, with its resolution and threshold; the others draw nothing.
import * as THREE from "three";
import { objWorld } from "./cons";
import type { MeshData, V3 } from "./mesh";
import type { Obj3, Scene3 } from "./model";

export interface MetaData {
  shape: "ball" | "capsule" | "box";
  /** how far the field reaches (the surface sits inside it, about 0.6 of it at the default threshold) */
  r: number;
  /** capsule: half length along X; box: half sizes */
  size: V3;
  /** how strongly it pulls (more: rounder and larger) */
  stiff: number;
  neg: boolean;
  /** the family's first metaball: the grid's cell size (viewport, render) and the threshold */
  res: number;
  renderRes: number;
  thresh: number;
}

export const defaultMeta = (shape: MetaData["shape"] = "ball"): MetaData => ({
  shape,
  r: 2,
  size: shape === "box" ? [0.5, 0.5, 0.5] : [0.5, 0, 0],
  stiff: 2,
  neg: false,
  res: 0.15,
  renderRes: 0.08,
  thresh: 0.6,
});

const famName = (o: Obj3) => o.name.split(".")[0];

/** The metaballs that melt with this one (itself included), the first by name first. */
export function metaFamily(s: Scene3, o: Obj3): Obj3[] {
  const f = famName(o);
  return s.objs.filter((x) => x.meta && famName(x) === f && x.visible).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export const isMetaBase = (s: Scene3, o: Obj3) => metaFamily(s, o)[0]?.id === o.id;

/** A key that changes whenever the family's surface may (for the viewport's geometry cache). */
export function metaStamp(s: Scene3, o: Obj3): string {
  if (!o.meta) return "";
  const fam = metaFamily(s, o);
  if (fam[0]?.id !== o.id) return "-";
  return JSON.stringify(fam.map((x) => [x.id, x.meta, objWorld(s, x).elements.map((e) => +e.toFixed(5))]));
}

interface Elem {
  inv: Float32Array;
  r: number;
  size: V3;
  stiff: number;
  sign: number;
  shape: MetaData["shape"];
  box: THREE.Box3;
}

/** The distance from a point (in the element's space) to its core. */
function coreDist(e: Elem, x: number, y: number, z: number): number {
  if (e.shape === "capsule") {
    const cx = Math.max(-e.size[0], Math.min(e.size[0], x));
    return Math.hypot(x - cx, y, z);
  }
  if (e.shape === "box") {
    const dx = Math.max(0, Math.abs(x) - e.size[0]),
      dy = Math.max(0, Math.abs(y) - e.size[1]),
      dz = Math.max(0, Math.abs(z) - e.size[2]);
    return Math.hypot(dx, dy, dz);
  }
  return Math.hypot(x, y, z);
}

/** The family's surface, in the base metaball's space (an empty mesh for the others). */
export function metaMesh(s: Scene3, o: Obj3, render = false): MeshData {
  const fam = metaFamily(s, o);
  if (!o.meta || fam[0]?.id !== o.id) return { v: [], f: [] };
  const md = o.meta;
  const toBase = objWorld(s, o).invert();
  const elems: Elem[] = [];
  const box = new THREE.Box3();
  for (const x of fam) {
    const d = x.meta!;
    // the element's space from the base's
    const m = toBase.clone().multiply(objWorld(s, x));
    const inv = new Float32Array(m.clone().invert().elements);
    const reach = d.r + Math.max(d.size[0], d.size[1], d.size[2]);
    const eb = new THREE.Box3(new THREE.Vector3(-reach, -reach, -reach), new THREE.Vector3(reach, reach, reach)).applyMatrix4(m);
    elems.push({ inv, r: Math.max(1e-4, d.r), size: d.size, stiff: d.stiff, sign: d.neg ? -1 : 1, shape: d.shape, box: eb });
    if (!d.neg) box.union(eb);
  }
  if (box.isEmpty()) return { v: [], f: [] };
  const ext = box.getSize(new THREE.Vector3());
  // at most 128 cells along the longest side
  const h = Math.max(render ? md.renderRes : md.res, Math.max(ext.x, ext.y, ext.z) / 128, 1e-3);
  const org = box.min.clone().subScalar(h);
  const nx = Math.ceil(ext.x / h) + 3,
    ny = Math.ceil(ext.y / h) + 3,
    nz = Math.ceil(ext.z / h) + 3;
  const id = (i: number, j: number, k: number) => i + nx * (j + ny * k);
  const field = new Float32Array(nx * ny * nz);
  for (const e of elems) {
    // only the grid points the element reaches
    const i0 = Math.max(0, Math.floor((e.box.min.x - org.x) / h)),
      i1 = Math.min(nx - 1, Math.ceil((e.box.max.x - org.x) / h));
    const j0 = Math.max(0, Math.floor((e.box.min.y - org.y) / h)),
      j1 = Math.min(ny - 1, Math.ceil((e.box.max.y - org.y) / h));
    const k0 = Math.max(0, Math.floor((e.box.min.z - org.z) / h)),
      k1 = Math.min(nz - 1, Math.ceil((e.box.max.z - org.z) / h));
    const w = e.inv;
    for (let k = k0; k <= k1; k++)
      for (let j = j0; j <= j1; j++)
        for (let i = i0; i <= i1; i++) {
          const px = org.x + i * h,
            py = org.y + j * h,
            pz = org.z + k * h;
          const x = w[0] * px + w[4] * py + w[8] * pz + w[12],
            y = w[1] * px + w[5] * py + w[9] * pz + w[13],
            z = w[2] * px + w[6] * py + w[10] * pz + w[14];
          const q = coreDist(e, x, y, z) / e.r;
          if (q >= 1) continue;
          const a = 1 - q * q;
          field[id(i, j, k)] += e.sign * e.stiff * a * a * a;
        }
  }
  return isoSurface(field, [nx, ny, nz], [org.x, org.y, org.z], h, md.thresh);
}

/** Quads where a sampled field crosses a level (inside: above it), one vertex per cell the surface passes through. */
export function isoSurface(field: Float32Array, dims: [number, number, number], org: V3, h: number, level: number): MeshData {
  const [nx, ny, nz] = dims;
  const id = (i: number, j: number, k: number) => i + nx * (j + ny * k);
  const inside = (i: number, j: number, k: number) => field[id(i, j, k)] > level;
  const vIndex = new Int32Array(nx * ny * nz).fill(-1);
  const verts: number[] = [];
  // where along an edge between two grid points the field crosses the level
  const at = (a: number, b: number) => {
    const fa = field[a] - level,
      fb = field[b] - level;
    return Math.abs(fa - fb) < 1e-12 ? 0.5 : Math.max(0, Math.min(1, fa / (fa - fb)));
  };
  for (let k = 0; k + 1 < nz; k++)
    for (let j = 0; j + 1 < ny; j++)
      for (let i = 0; i + 1 < nx; i++) {
        const s0 = inside(i, j, k);
        let mixed = false;
        for (let q = 1; q < 8 && !mixed; q++) if (inside(i + (q & 1), j + ((q >> 1) & 1), k + ((q >> 2) & 1)) !== s0) mixed = true;
        if (!mixed) continue;
        let sx = 0,
          sy = 0,
          sz = 0,
          cnt = 0;
        for (let u = 0; u < 2; u++)
          for (let v = 0; v < 2; v++) {
            if (inside(i, j + u, k + v) !== inside(i + 1, j + u, k + v)) (sx += at(id(i, j + u, k + v), id(i + 1, j + u, k + v))), (sy += u), (sz += v), cnt++;
            if (inside(i + u, j, k + v) !== inside(i + u, j + 1, k + v)) (sx += u), (sy += at(id(i + u, j, k + v), id(i + u, j + 1, k + v))), (sz += v), cnt++;
            if (inside(i + u, j + v, k) !== inside(i + u, j + v, k + 1)) (sx += u), (sy += v), (sz += at(id(i + u, j + v, k), id(i + u, j + v, k + 1))), cnt++;
          }
        if (!cnt) continue;
        vIndex[id(i, j, k)] = verts.length / 3;
        verts.push(org[0] + (i + sx / cnt) * h, org[1] + (j + sy / cnt) * h, org[2] + (k + sz / cnt) * h);
      }
  const faces: number[][] = [];
  const cellV = (i: number, j: number, k: number) => (i < 0 || j < 0 || k < 0 || i >= nx - 1 || j >= ny - 1 || k >= nz - 1 ? -1 : vIndex[id(i, j, k)]);
  for (let k = 0; k < nz; k++)
    for (let j = 0; j < ny; j++)
      for (let i = 0; i < nx; i++) {
        const s0 = inside(i, j, k);
        for (let a = 0; a < 3; a++) {
          const d = [0, 0, 0];
          d[a] = 1;
          if (i + d[0] >= nx || j + d[1] >= ny || k + d[2] >= nz) continue;
          if (inside(i + d[0], j + d[1], k + d[2]) === s0) continue;
          const b = (a + 1) % 3,
            c = (a + 2) % 3;
          const cv = (ub: number, uc: number) => {
            const p = [i, j, k];
            p[b] -= ub;
            p[c] -= uc;
            return cellV(p[0], p[1], p[2]);
          };
          const q = [cv(1, 1), cv(0, 1), cv(0, 0), cv(1, 0)];
          if (q.some((x) => x < 0)) continue;
          faces.push(s0 ? q : q.slice().reverse());
        }
      }
  return { v: verts, f: faces };
}

/** Rings showing a metaball's reach (where it can be picked and moved). */
export function metaHelper(d: MetaData): number[] {
  const p: number[] = [];
  const ring = (r: number, cx: number, plane: "xy" | "xz" | "yz") => {
    const n = 32;
    for (let i = 0; i < n; i++) {
      const a0 = (i / n) * Math.PI * 2,
        a1 = ((i + 1) / n) * Math.PI * 2;
      const pt = (a: number): V3 => (plane === "xy" ? [cx + Math.cos(a) * r, Math.sin(a) * r, 0] : plane === "xz" ? [cx + Math.cos(a) * r, 0, Math.sin(a) * r] : [cx, Math.cos(a) * r, Math.sin(a) * r]);
      p.push(...pt(a0), ...pt(a1));
    }
  };
  const r = d.r * 0.6;
  if (d.shape === "capsule") {
    ring(r, -d.size[0], "yz");
    ring(r, d.size[0], "yz");
    for (const [y, z] of [[r, 0], [-r, 0], [0, r], [0, -r]]) p.push(-d.size[0], y, z, d.size[0], y, z);
  } else if (d.shape === "box") {
    const [a, b, c] = d.size.map((x) => x + r * 0.3);
    const cs = [[-a, -b, -c], [a, -b, -c], [a, b, -c], [-a, b, -c], [-a, -b, c], [a, -b, c], [a, b, c], [-a, b, c]];
    for (const [u, v] of [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]]) p.push(...cs[u], ...cs[v]);
  } else {
    ring(r, 0, "xy");
    ring(r, 0, "xz");
    ring(r, 0, "yz");
  }
  return p;
}
