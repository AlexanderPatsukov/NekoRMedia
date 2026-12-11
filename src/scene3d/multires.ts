// Multiresolution: the mesh subdivided up to a number of levels, each level keeping its own sculpted detail as
// offsets from the smooth subdivision of the level below. The offsets are kept in each vertex's own frame (its normal
// and a tangent towards a neighbour), so the detail follows when the base mesh is bent by bones or edited. Sculpting
// works on one level at a time: the level's mesh is swapped in while sculpting and turned back into offsets after.
import { catmullClark, clone, vcount, type MeshData } from "./mesh";
import type { Modifier, Obj3 } from "./model";
import { vertexNormals } from "./mods";

export type MultiresMod = Extract<Modifier, { type: "multires" }>;

export const MAX_MULTIRES = 6;

/** Each vertex's frame: normal, and a tangent along the edge to its first neighbour. */
function frames(m: MeshData): { n: Float32Array; t: Float32Array } {
  const n = vertexNormals(m);
  const cnt = vcount(m);
  const t = new Float32Array(cnt * 3);
  const nb = new Int32Array(cnt).fill(-1);
  for (const f of m.f) for (let i = 0; i < f.length; i++) if (nb[f[i]] < 0) nb[f[i]] = f[(i + 1) % f.length];
  for (let i = 0; i < cnt; i++) {
    const j = nb[i];
    let x = 1,
      y = 0,
      z = 0;
    if (j >= 0) {
      x = m.v[j * 3] - m.v[i * 3];
      y = m.v[j * 3 + 1] - m.v[i * 3 + 1];
      z = m.v[j * 3 + 2] - m.v[i * 3 + 2];
    }
    // flattened onto the surface
    const nx = n[i * 3],
      ny = n[i * 3 + 1],
      nz = n[i * 3 + 2];
    const d = x * nx + y * ny + z * nz;
    x -= d * nx;
    y -= d * ny;
    z -= d * nz;
    let l = Math.hypot(x, y, z);
    if (l < 1e-12) {
      // any direction across the normal
      [x, y, z] = Math.abs(nx) < 0.9 ? [0, -nz, ny] : [nz, 0, -nx];
      l = Math.hypot(x, y, z) || 1;
    }
    t[i * 3] = x / l;
    t[i * 3 + 1] = y / l;
    t[i * 3 + 2] = z / l;
  }
  return { n, t };
}

/** Offsets into the frames' coordinates (tangent, bitangent, normal) and back. */
function toFrames(m: MeshData, d: number[]): number[] {
  const { n, t } = frames(m);
  const out = new Array<number>(d.length);
  for (let i = 0; i < d.length; i += 3) {
    const bx = n[i + 1] * t[i + 2] - n[i + 2] * t[i + 1],
      by = n[i + 2] * t[i] - n[i] * t[i + 2],
      bz = n[i] * t[i + 1] - n[i + 1] * t[i];
    out[i] = d[i] * t[i] + d[i + 1] * t[i + 1] + d[i + 2] * t[i + 2];
    out[i + 1] = d[i] * bx + d[i + 1] * by + d[i + 2] * bz;
    out[i + 2] = d[i] * n[i] + d[i + 1] * n[i + 1] + d[i + 2] * n[i + 2];
  }
  return out;
}

function addFromFrames(m: MeshData, d: number[]) {
  const { n, t } = frames(m);
  const v = m.v;
  for (let i = 0; i < d.length && i < v.length; i += 3) {
    const bx = n[i + 1] * t[i + 2] - n[i + 2] * t[i + 1],
      by = n[i + 2] * t[i] - n[i] * t[i + 2],
      bz = n[i] * t[i + 1] - n[i + 1] * t[i];
    v[i] += d[i] * t[i] + d[i + 1] * bx + d[i + 2] * n[i];
    v[i + 1] += d[i] * t[i + 1] + d[i + 1] * by + d[i + 2] * n[i + 1];
    v[i + 2] += d[i] * t[i + 2] + d[i + 1] * bz + d[i + 2] * n[i + 2];
  }
}

/** The mesh at a level, with the detail sculpted on every level up to it. */
export function multiresLevel(m: MeshData, md: MultiresMod, level: number): MeshData {
  let cur = m;
  const L = Math.max(0, Math.min(md.levels, Math.round(level)));
  for (let l = 1; l <= L; l++) {
    cur = catmullClark(cur);
    const d = md.disp?.[l - 1];
    if (d && d.length === cur.v.length) {
      if (cur === m) cur = clone(cur);
      addFromFrames(cur, d);
    }
  }
  return cur;
}

/** The first switched-on multires modifier, when it is the first of the stack (sculpting a level needs that). */
export const sculptMultires = (o: Obj3 | undefined): MultiresMod | undefined => {
  const md = o?.mods?.find((x) => x.on);
  return md?.type === "multires" && md.levels > 0 && md.sculpt > 0 ? md : undefined;
};

export const multiresSwapped = (o: Obj3 | undefined) => !!o?.mods?.some((x) => x.type === "multires" && x.base);

/** Swaps the level being sculpted in for the base mesh. */
export function beginMultires(o: Obj3): boolean {
  const md = sculptMultires(o);
  if (!md || md.base || !o.mesh) return false;
  md.base = o.mesh;
  const lv = multiresLevel(o.mesh, md, md.sculpt);
  o.mesh = lv === o.mesh ? clone(lv) : lv;
  // the sculpted level carries no shape keys or bone weights of its own
  delete o.mesh.sk;
  return true;
}

/** Turns the sculpted level back into its offsets and brings the base back. */
export function endMultires(o: Obj3) {
  const md = o.mods?.find((x): x is MultiresMod => x.type === "multires" && !!x.base);
  if (!md || !o.mesh) return;
  const base = md.base!;
  const lvl = Math.max(1, md.sculpt);
  const smooth = catmullClark(multiresLevel(base, md, lvl - 1));
  if (smooth.v.length === o.mesh.v.length) {
    const d = o.mesh.v.map((x, i) => x - smooth.v[i]);
    (md.disp ??= [])[lvl - 1] = toFrames(smooth, d).map((x) => Math.round(x * 1e6) / 1e6);
  }
  o.mesh = base;
  delete md.base;
}

/** One more level (its detail starts smooth). */
export function addMultiresLevel(md: MultiresMod) {
  if (md.levels >= MAX_MULTIRES) return;
  md.levels++;
  md.sculpt = md.render = md.levels;
  (md.disp ??= []).length = md.levels;
}

/** Drops the levels above the one shown. */
export function dropHigherLevels(md: MultiresMod) {
  md.levels = md.sculpt;
  md.render = Math.min(md.render, md.levels);
  if (md.disp) md.disp.length = md.levels;
}

/** The shown level becomes the mesh itself (the levels under it are gone). */
export function applyMultiresBase(o: Obj3, md: MultiresMod) {
  if (!o.mesh) return;
  o.mesh = multiresLevel(o.mesh, md, md.sculpt);
  md.disp = md.disp?.slice(md.sculpt);
  md.levels -= md.sculpt;
  md.render = Math.max(0, md.render - md.sculpt);
  md.sculpt = 0;
}
