// Fluids in a domain box. Smoke and fire: a grid of velocities, smoke density, heat and flame (stable fluids:
// sources, buoyancy and swirl kept by vorticity confinement, advection back along the flow, the pressure made even so
// it neither piles up nor empties out). Liquid: particles carried by a staggered grid (FLIP: the grid's change added
// to each particle's own velocity), its pressure solved over the cells they fill, and its surface meshed from them
// (surface nets). Flow objects give off smoke, fire or liquid; effectors are solid. Frames are simulated forward and
// kept, like the other simulations.
import * as THREE from "three";
import { MeshBVH } from "three-mesh-bvh";
import { bounds, triangulate, type MeshData, type V3 } from "./mesh";
import { defaultPhysics, finalMesh, modsKey, type FluidData, type Obj3, type Scene3 } from "./model";
import type { Adopted } from "./cloth";
import { addCoupler, bodiesUpTo, worldAt, type Push } from "./sim";

/** A liquid stepped along with the rigid bodies: their pushes, where they are now, and how fast a point of them goes. */
interface Cpl {
  push: Push;
  live: (id: string) => THREE.Matrix4 | null;
  vel: (id: string, at: THREE.Vector3) => THREE.Vector3 | null;
}

export type DomainData = Extract<FluidData, { role: "domain" }>;
export type FlowData = Extract<FluidData, { role: "flow" }>;

export function defaultDomain(type: DomainData["type"]): DomainData {
  return { role: "domain", type, res: type === "smoke" ? 48 : 40, heat: 1, weight: 0.2, swirl: 0.3, fade: 0.15, cool: 0.6, flameLife: 0.35, soot: 0.6, thick: 1, color: "#9a9a9a", flip: 0.95, seeds: 2, smooth: 3 };
}
export function defaultFlow(kind: FlowData["kind"], start: number, end: number): FlowData {
  return { role: "flow", kind, mode: kind === "liquid" ? "fill" : "inflow", amount: 1, temp: 1, vel: [0, 0, 0], from: start, to: kind === "liquid" ? start : end };
}

// ------------------------------------------------------------ the grid and the objects in it

interface Grid {
  nx: number;
  ny: number;
  nz: number;
  n: number;
  /** cell size (world metres) */
  h: number;
  /** the box in the domain's own space, and the domain's scale (local units × scale = metres) */
  min: THREE.Vector3;
  scl: THREE.Vector3;
}

function gridOf(dom: Obj3, d: DomainData): Grid | null {
  const b = dom.mesh ? bounds(dom.mesh) : null;
  if (!b) return null;
  const scl = new THREE.Vector3(...dom.scl.map((x) => Math.abs(x) || 1));
  const ext = new THREE.Vector3(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]).multiply(scl);
  const longest = Math.max(ext.x, ext.y, ext.z);
  if (!(longest > 1e-6)) return null;
  const res = Math.max(8, Math.min(160, Math.round(d.res)));
  const h = longest / res;
  const nx = Math.max(2, Math.round(ext.x / h)),
    ny = Math.max(2, Math.round(ext.y / h)),
    nz = Math.max(2, Math.round(ext.z / h));
  return { nx, ny, nz, n: nx * ny * nz, h, min: new THREE.Vector3(...b.min), scl };
}

/** A mesh object ready for inside / distance tests: its triangles in its own space, with face normals. */
interface Shape {
  bvh: MeshBVH;
  nrm: Float32Array;
  box: THREE.Box3;
}
const shapes = new Map<string, { key: string; shape: Shape }>();
function shapeOf(s: Scene3, o: Obj3): Shape | null {
  const key = `${o.rev}|${modsKey(o.mods)}`;
  const hit = shapes.get(o.id);
  if (hit && hit.key === key) return hit.shape;
  const m = finalMesh(o, true, false, null, s) ?? o.mesh;
  if (!m || !m.f.length) return null;
  const tr = triangulate(m, 0);
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(tr.pos, 3));
  const nrm = new Float32Array(tr.pos.length / 3);
  const a = new THREE.Vector3(),
    b = new THREE.Vector3(),
    c = new THREE.Vector3();
  for (let t = 0; t < tr.pos.length / 9; t++) {
    a.fromArray(tr.pos, t * 9);
    b.fromArray(tr.pos, t * 9 + 3);
    c.fromArray(tr.pos, t * 9 + 6);
    b.sub(a);
    c.sub(a);
    b.cross(c).normalize().toArray(nrm, t * 3);
  }
  const bvh = new MeshBVH(g);
  g.computeBoundingBox();
  const shape = { bvh, nrm, box: g.boundingBox!.clone() };
  shapes.set(o.id, { key, shape });
  return shape;
}

const cp = { point: new THREE.Vector3(), distance: 0, faceIndex: 0 } as { point: THREE.Vector3; distance: number; faceIndex: number };

/**
 * The cells an object fills at frame f: inside its surface, or within `shell` cells of it (so flat and open shapes
 * still give off). `Wd`: the domain's world matrix.
 */
function cellsOf(g: Grid, Wd: THREE.Matrix4, s: Scene3, o: Obj3, f: number, shell: number, at?: THREE.Matrix4): Int32Array {
  const sh = shapeOf(s, o);
  if (!sh) return new Int32Array(0);
  const Wo = at ?? worldAt(s, o, f);
  const toObj = Wo.clone().invert().multiply(Wd);
  const toDom = Wd.clone().invert().multiply(Wo);
  // the object's box in cells
  const lo = [Infinity, Infinity, Infinity],
    hi = [-Infinity, -Infinity, -Infinity];
  const v = new THREE.Vector3();
  for (let i = 0; i < 8; i++) {
    v.set(i & 1 ? sh.box.max.x : sh.box.min.x, i & 2 ? sh.box.max.y : sh.box.min.y, i & 4 ? sh.box.max.z : sh.box.min.z).applyMatrix4(toDom);
    const c = [(v.x - g.min.x) * g.scl.x, (v.y - g.min.y) * g.scl.y, (v.z - g.min.z) * g.scl.z];
    for (let k = 0; k < 3; k++) (lo[k] = Math.min(lo[k], c[k])), (hi[k] = Math.max(hi[k], c[k]));
  }
  const N = [g.nx, g.ny, g.nz];
  const r0 = [0, 1, 2].map((k) => Math.max(0, Math.floor(lo[k] / g.h - shell - 1)));
  const r1 = [0, 1, 2].map((k) => Math.min(N[k] - 1, Math.ceil(hi[k] / g.h + shell + 1)));
  const out: number[] = [];
  const p = new THREE.Vector3(),
    q = new THREE.Vector3(),
    w = new THREE.Vector3(),
    cw = new THREE.Vector3();
  const lim = shell * g.h;
  for (let k = r0[2]; k <= r1[2]; k++)
    for (let j = r0[1]; j <= r1[1]; j++)
      for (let i = r0[0]; i <= r1[0]; i++) {
        p.set(g.min.x + ((i + 0.5) * g.h) / g.scl.x, g.min.y + ((j + 0.5) * g.h) / g.scl.y, g.min.z + ((k + 0.5) * g.h) / g.scl.z);
        q.copy(p).applyMatrix4(toObj);
        const hit = sh.bvh.closestPointToPoint(q, cp);
        if (!hit) continue;
        const n = sh.nrm;
        const fi = hit.faceIndex * 3;
        const inside = (q.x - hit.point.x) * n[fi] + (q.y - hit.point.y) * n[fi + 1] + (q.z - hit.point.z) * n[fi + 2] < 0;
        let ok = inside;
        if (!ok && lim > 0) {
          w.copy(p).applyMatrix4(Wd);
          cw.copy(hit.point).applyMatrix4(Wo);
          ok = w.distanceTo(cw) < lim;
        }
        if (ok) out.push(i + g.nx * (j + g.ny * k));
      }
  return Int32Array.from(out);
}

// ------------------------------------------------------------ the cache

interface SmokeState {
  u: Float32Array;
  v: Float32Array;
  w: Float32Array;
  d: Float32Array;
  T: Float32Array;
  F: Float32Array;
}
interface LiquidState {
  n: number;
  p: Float32Array;
  vel: Float32Array;
}
interface FCache {
  key: string;
  g: Grid;
  d: DomainData;
  f0: number;
  /** smoke: density and flame per cell (bytes), per frame; liquid: the surface per frame */
  vol: Uint8Array[];
  surf: MeshData[];
  smoke?: SmokeState;
  liquid?: LiquidState;
  solid: Uint8Array;
  solidKey: string;
  /** per solid cell: the effector it is of, when that is a rigid body the liquid pushes (else -1) */
  owner: Int16Array;
  effs: Obj3[];
  effAt: THREE.Matrix4[];
  /** the last pressure per cell, over the step's length (the next step starts from it) */
  pw: Float32Array | null;
}
const caches = new Map<string, FCache>();

const tracked = (s: Scene3, x: Obj3) => new Set(s.tracks.filter((t) => t.obj === x.id && t.keys.length).map((t) => t.prop));
function own(s: Scene3, x: Obj3): unknown[] {
  // a simulated body: where it starts (the simulation writes where it is each frame)
  if (x.body?.type === "active") return [x.id, x.body, x.scl, x.parent, s.tracks.filter((t) => t.obj === x.id)];
  const tr = tracked(s, x);
  return [x.id, tr.has("pos") ? null : x.pos, tr.has("rot") ? null : x.rot, tr.has("scl") ? null : x.scl, x.parent, s.tracks.filter((t) => t.obj === x.id), x.nla];
}
export function fluidKey(s: Scene3, dom: Obj3): string {
  const deps: unknown[] = [dom.fluid, dom.rev, dom.mesh ? bounds(dom.mesh) : null, ...own(s, dom), s.fps, s.start, (s.physics ?? defaultPhysics()).gravity];
  for (const o of s.objs) if (o.id !== dom.id && o.fluid && o.fluid.role !== "domain" && o.mesh) deps.push(o.fluid, o.rev, o.mods, ...own(s, o));
  return JSON.stringify(deps);
}

function makeCache(s: Scene3, dom: Obj3, key: string): FCache | null {
  const d = dom.fluid as DomainData;
  const g = gridOf(dom, d);
  if (!g) return null;
  const c: FCache = { key, g, d, f0: s.start, vol: [], surf: [], solid: new Uint8Array(g.n), solidKey: "", owner: new Int16Array(g.n).fill(-1), effs: [], effAt: [], pw: null };
  if (d.type === "smoke") c.smoke = { u: new Float32Array(g.n), v: new Float32Array(g.n), w: new Float32Array(g.n), d: new Float32Array(g.n), T: new Float32Array(g.n), F: new Float32Array(g.n) };
  else c.liquid = { n: 0, p: new Float32Array(3 * 4096), vel: new Float32Array(3 * 4096) };
  return c;
}

/** The domain's frame: its world matrix, the gravity and a world direction in the grid's axes. */
function frameOf(s: Scene3, dom: Obj3, f: number) {
  const Wd = worldAt(s, dom, f);
  const q = new THREE.Quaternion();
  Wd.decompose(new THREE.Vector3(), q, new THREE.Vector3());
  const qi = q.invert();
  const toGrid = (v: V3) => new THREE.Vector3(...v).applyQuaternion(qi);
  return { Wd, g: toGrid((s.physics ?? defaultPhysics()).gravity), toGrid };
}

/** The solid cells (effectors), worked out again only when an effector moves. */
function solidAt(c: FCache, s: Scene3, Wd: THREE.Matrix4, f: number, cpl?: Cpl) {
  const effs = s.objs.filter((o) => o.fluid?.role === "effector" && o.mesh);
  // (coupled: the rigid bodies where they are now, between their steps)
  const at = effs.map((o) => (cpl && o.body?.type === "active" && cpl.live(o.id)) || worldAt(s, o, f));
  const key = JSON.stringify([Wd.elements, effs.map((o, i) => [o.id, o.rev, at[i].elements])]);
  if (key === c.solidKey) return;
  c.solidKey = key;
  c.solid.fill(0);
  c.owner.fill(-1);
  c.effs = effs;
  c.effAt = at;
  effs.forEach((o, e) => {
    const body = !!cpl && o.body?.type === "active";
    for (const i of cellsOf(c.g, Wd, s, o, f, 0.5, at[e])) {
      c.solid[i] = 1;
      if (body) c.owner[i] = e;
    }
  });
}

/** The cell's middle in the world. */
function cellWorld(g: Grid, Wd: THREE.Matrix4, x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
  return out.set(g.min.x + x / g.scl.x, g.min.y + y / g.scl.y, g.min.z + z / g.scl.z).applyMatrix4(Wd);
}

const flowsAt = (s: Scene3, f: number) => s.objs.filter((o): o is Obj3 & { fluid: FlowData } => o.fluid?.role === "flow" && !!o.mesh && f >= o.fluid.from - 1e-6 && f <= o.fluid.to + 1e-6);

// ------------------------------------------------------------ smoke and fire

function sample(q: Float32Array, g: Grid, x: number, y: number, z: number): number {
  x = Math.max(0, Math.min(g.nx - 1.001, x));
  y = Math.max(0, Math.min(g.ny - 1.001, y));
  z = Math.max(0, Math.min(g.nz - 1.001, z));
  const i = x | 0,
    j = y | 0,
    k = z | 0;
  const fx = x - i,
    fy = y - j,
    fz = z - k;
  const sx = 1,
    sy = g.nx,
    sz = g.nx * g.ny;
  const o = i + sy * j + sz * k;
  const a = q[o] + (q[o + sx] - q[o]) * fx,
    b = q[o + sy] + (q[o + sy + sx] - q[o + sy]) * fx,
    c = q[o + sz] + (q[o + sz + sx] - q[o + sz]) * fx,
    e = q[o + sz + sy] + (q[o + sz + sy + sx] - q[o + sz + sy]) * fx;
  const ab = a + (b - a) * fy,
    ce = c + (e - c) * fy;
  return ab + (ce - ab) * fz;
}

function advect(g: Grid, src: Float32Array, out: Float32Array, u: Float32Array, v: Float32Array, w: Float32Array, dt: number) {
  const k0 = dt / g.h;
  let o = 0;
  for (let k = 0; k < g.nz; k++)
    for (let j = 0; j < g.ny; j++)
      for (let i = 0; i < g.nx; i++, o++) {
        // back along the flow (the midpoint, for a straighter path)
        const mx = i - 0.5 * k0 * u[o],
          my = j - 0.5 * k0 * v[o],
          mz = k - 0.5 * k0 * w[o];
        const um = sample(u, g, mx, my, mz),
          vm = sample(v, g, mx, my, mz),
          wm = sample(w, g, mx, my, mz);
        out[o] = sample(src, g, i - k0 * um, j - k0 * vm, k - k0 * wm);
      }
}

function smokeStep(c: FCache, s: Scene3, dom: Obj3, f: number, dt: number, cpl?: Cpl) {
  const g = c.g,
    d = c.d,
    S = c.smoke!;
  const { nx, ny, nz, n, h } = g;
  const sy = nx,
    sz = nx * ny;
  const fr = frameOf(s, dom, f);
  solidAt(c, s, fr.Wd, f, cpl);
  // coupled: the bodies' cells go at their speed (the air goes round them), and the air pushes them
  const bodyV = bodyCells(c, fr, cpl);
  // sources
  for (const o of flowsAt(s, f)) {
    const fl = o.fluid;
    if (fl.kind === "liquid") continue;
    const vel = fl.vel.some((x) => x) ? fr.toGrid(fl.vel) : null;
    for (const i of cellsOf(g, fr.Wd, s, o, f, 0.75)) {
      if (fl.kind === "fire") {
        S.F[i] = Math.max(S.F[i], fl.amount);
        S.T[i] = Math.max(S.T[i], fl.temp + 0.5);
      } else {
        S.d[i] = Math.max(S.d[i], fl.amount);
        S.T[i] = Math.max(S.T[i], fl.temp);
      }
      if (vel) (S.u[i] = vel.x), (S.v[i] = vel.y), (S.w[i] = vel.z);
    }
  }
  // flames burn out, leaving soot and heat
  const burn = dt / Math.max(0.02, d.flameLife);
  for (let i = 0; i < n; i++) {
    if (S.F[i] <= 0) continue;
    const b = Math.min(S.F[i], burn);
    S.F[i] -= b;
    S.d[i] += b * d.soot;
    S.T[i] = Math.max(S.T[i], S.F[i] + 0.3);
  }
  // buoyancy: heat rises, smoke weighs down (against the gravity's direction)
  const up = fr.g.clone().normalize().negate();
  const lift = 4 * dt;
  for (let i = 0; i < n; i++) {
    const a = (d.heat * S.T[i] - d.weight * S.d[i]) * lift;
    if (!a) continue;
    S.u[i] += up.x * a;
    S.v[i] += up.y * a;
    S.w[i] += up.z * a;
  }
  // swirl kept (vorticity confinement)
  if (d.swirl > 0) {
    const cx = new Float32Array(n),
      cy = new Float32Array(n),
      cz = new Float32Array(n),
      cm = new Float32Array(n);
    for (let k = 1; k < nz - 1; k++)
      for (let j = 1; j < ny - 1; j++)
        for (let i = 1; i < nx - 1; i++) {
          const o = i + sy * j + sz * k;
          const x = (S.w[o + sy] - S.w[o - sy] - (S.v[o + sz] - S.v[o - sz])) / (2 * h);
          const y = (S.u[o + sz] - S.u[o - sz] - (S.w[o + 1] - S.w[o - 1])) / (2 * h);
          const z = (S.v[o + 1] - S.v[o - 1] - (S.u[o + sy] - S.u[o - sy])) / (2 * h);
          cx[o] = x;
          cy[o] = y;
          cz[o] = z;
          cm[o] = Math.hypot(x, y, z);
        }
    const e = d.swirl * h * dt * 10;
    for (let k = 1; k < nz - 1; k++)
      for (let j = 1; j < ny - 1; j++)
        for (let i = 1; i < nx - 1; i++) {
          const o = i + sy * j + sz * k;
          let gx = cm[o + 1] - cm[o - 1],
            gy = cm[o + sy] - cm[o - sy],
            gz = cm[o + sz] - cm[o - sz];
          const l = Math.hypot(gx, gy, gz);
          if (l < 1e-9) continue;
          gx /= l;
          gy /= l;
          gz /= l;
          S.u[o] += e * (gy * cz[o] - gz * cy[o]);
          S.v[o] += e * (gz * cx[o] - gx * cz[o]);
          S.w[o] += e * (gx * cy[o] - gy * cx[o]);
        }
  }
  // moved along themselves
  const u2 = new Float32Array(n),
    v2 = new Float32Array(n),
    w2 = new Float32Array(n);
  advect(g, S.u, u2, S.u, S.v, S.w, dt);
  advect(g, S.v, v2, S.u, S.v, S.w, dt);
  advect(g, S.w, w2, S.u, S.v, S.w, dt);
  S.u.set(u2);
  S.v.set(v2);
  S.w.set(w2);
  for (let i = 0; i < n; i++)
    if (c.solid[i]) {
      if (bodyV && c.owner[i] >= 0) (S.u[i] = bodyV[i * 3]), (S.v[i] = bodyV[i * 3 + 1]), (S.w[i] = bodyV[i * 3 + 2]);
      else S.u[i] = S.v[i] = S.w[i] = 0;
    }
  // pressure made even (open borders: smoke leaves the box)
  const div = new Float32Array(n),
    p = new Float32Array(n);
  for (let k = 0; k < nz; k++)
    for (let j = 0; j < ny; j++)
      for (let i = 0; i < nx; i++) {
        const o = i + sy * j + sz * k;
        if (c.solid[o]) continue;
        const ux = (i < nx - 1 ? S.u[o + 1] : 0) - (i > 0 ? S.u[o - 1] : 0);
        const vy = (j < ny - 1 ? S.v[o + sy] : 0) - (j > 0 ? S.v[o - sy] : 0);
        const wz = (k < nz - 1 ? S.w[o + sz] : 0) - (k > 0 ? S.w[o - sz] : 0);
        div[o] = (ux + vy + wz) / (2 * h);
      }
  const h2 = h * h;
  for (let it = 0; it < 30; it++)
    for (let k = 0; k < nz; k++)
      for (let j = 0; j < ny; j++)
        for (let i = 0; i < nx; i++) {
          const o = i + sy * j + sz * k;
          if (c.solid[o]) continue;
          const pc = p[o];
          const nb = (q: number, ok: boolean) => (ok ? (c.solid[q] ? pc : p[q]) : 0);
          p[o] = (nb(o - 1, i > 0) + nb(o + 1, i < nx - 1) + nb(o - sy, j > 0) + nb(o + sy, j < ny - 1) + nb(o - sz, k > 0) + nb(o + sz, k < nz - 1) - div[o] * h2) / 6;
        }
  for (let k = 0; k < nz; k++)
    for (let j = 0; j < ny; j++)
      for (let i = 0; i < nx; i++) {
        const o = i + sy * j + sz * k;
        if (c.solid[o]) continue;
        const at = (q: number, ok: boolean) => (ok ? (c.solid[q] ? p[o] : p[q]) : 0);
        S.u[o] -= (at(o + 1, i < nx - 1) - at(o - 1, i > 0)) / (2 * h);
        S.v[o] -= (at(o + sy, j < ny - 1) - at(o - sy, j > 0)) / (2 * h);
        S.w[o] -= (at(o + sz, k < nz - 1) - at(o - sz, k > 0)) / (2 * h);
      }
  // smoke, heat and flames carried, thinning and cooling
  const tmp = new Float32Array(n);
  for (const q of [S.d, S.T, S.F]) {
    advect(g, q, tmp, S.u, S.v, S.w, dt);
    q.set(tmp);
  }
  const fade = Math.exp(-d.fade * dt),
    cool = Math.exp(-d.cool * dt);
  for (let i = 0; i < n; i++) {
    if (c.solid[i]) {
      S.d[i] = S.T[i] = S.F[i] = 0;
      continue;
    }
    S.d[i] *= fade;
    S.T[i] *= cool;
  }
  // what reaches the border leaves
  for (let k = 0; k < nz; k++)
    for (let j = 0; j < ny; j++)
      for (let i = 0; i < nx; i++)
        if (!i || !j || !k || i === nx - 1 || j === ny - 1 || k === nz - 1) {
          const o = i + sy * j + sz * k;
          S.d[o] *= 0.5;
          S.F[o] *= 0.5;
        }
  if (cpl && bodyV) smokePush(c, s, fr, dt, cpl);
}

// ------------------------------------------------------------ liquid

function addParticles(L: LiquidState, xs: number[], vs: number[]) {
  const need = (L.n + xs.length / 3) * 3;
  if (need > L.p.length) {
    let cap = L.p.length;
    while (cap < need) cap *= 2;
    const p = new Float32Array(cap),
      v = new Float32Array(cap);
    p.set(L.p.subarray(0, L.n * 3));
    v.set(L.vel.subarray(0, L.n * 3));
    L.p = p;
    L.vel = v;
  }
  L.p.set(xs, L.n * 3);
  L.vel.set(vs, L.n * 3);
  L.n += xs.length / 3;
}

/** Fills cells with jittered particles (`seeds` per side of each cell), skipping cells that have some already. */
function seedCells(c: FCache, cells: Int32Array, vel: THREE.Vector3 | null, occupied: Uint8Array | null) {
  const g = c.g,
    L = c.liquid!;
  const m = Math.max(1, Math.min(4, Math.round(c.d.seeds)));
  const xs: number[] = [],
    vs: number[] = [];
  let r = 12345 + L.n;
  const rnd = () => ((r = (r * 1103515245 + 12345) >>> 0) / 4294967296);
  for (const ci of cells) {
    if (c.solid[ci] || (occupied && occupied[ci])) continue;
    const i = ci % g.nx,
      j = Math.floor(ci / g.nx) % g.ny,
      k = Math.floor(ci / (g.nx * g.ny));
    for (let a = 0; a < m; a++)
      for (let b = 0; b < m; b++)
        for (let e = 0; e < m; e++) {
          xs.push((i + (a + 0.25 + rnd() * 0.5) / m) * g.h, (j + (b + 0.25 + rnd() * 0.5) / m) * g.h, (k + (e + 0.25 + rnd() * 0.5) / m) * g.h);
          vs.push(vel?.x ?? 0, vel?.y ?? 0, vel?.z ?? 0);
        }
  }
  if (xs.length) addParticles(L, xs, vs);
}

/** The staggered grid's three velocity arrays. */
interface Mac {
  u: Float32Array;
  v: Float32Array;
  w: Float32Array;
}
const macOf = (g: Grid): Mac => ({ u: new Float32Array((g.nx + 1) * g.ny * g.nz), v: new Float32Array(g.nx * (g.ny + 1) * g.nz), w: new Float32Array(g.nx * g.ny * (g.nz + 1)) });

/** A velocity component at a point (grid units of metres), from its faces: `c` 0 u, 1 v, 2 w. */
function macSample(g: Grid, m: Mac, comp: number, x: number, y: number, z: number): number {
  const dims = comp === 0 ? [g.nx + 1, g.ny, g.nz] : comp === 1 ? [g.nx, g.ny + 1, g.nz] : [g.nx, g.ny, g.nz + 1];
  const q = comp === 0 ? m.u : comp === 1 ? m.v : m.w;
  // the faces of this component sit half a cell off in the other two axes
  let fx = x / g.h - (comp === 0 ? 0 : 0.5),
    fy = y / g.h - (comp === 1 ? 0 : 0.5),
    fz = z / g.h - (comp === 2 ? 0 : 0.5);
  fx = Math.max(0, Math.min(dims[0] - 1.001, fx));
  fy = Math.max(0, Math.min(dims[1] - 1.001, fy));
  fz = Math.max(0, Math.min(dims[2] - 1.001, fz));
  const i = fx | 0,
    j = fy | 0,
    k = fz | 0;
  const ax = fx - i,
    ay = fy - j,
    az = fz - k;
  const sy = dims[0],
    sz = dims[0] * dims[1];
  const o = i + sy * j + sz * k;
  const a = q[o] + (q[o + 1] - q[o]) * ax,
    b = q[o + sy] + (q[o + sy + 1] - q[o + sy]) * ax,
    c = q[o + sz] + (q[o + sz + 1] - q[o + sz]) * ax,
    e = q[o + sz + sy] + (q[o + sz + sy + 1] - q[o + sz + sy]) * ax;
  const ab = a + (b - a) * ay,
    ce = c + (e - c) * ay;
  return ab + (ce - ab) * az;
}

/**
 * The liquid on the rigid bodies in it (coupled): what holds them up (the weight of the liquid that the body's part
 * under the surface puts aside, at that part's middle, so a body also rights itself) and its drag (on each bit of the
 * body under the surface, against how fast that bit goes through the liquid). The surface: how high the liquid stands
 * round the body. (Pressures off the grid would be truer, but against a light body they feed on themselves.)
 */
function floatBodies(c: FCache, s: Scene3, fr: ReturnType<typeof frameOf>, dt: number, cpl: Cpl) {
  const g = c.g,
    L = c.liquid!;
  const { nx, ny, nz, h } = g;
  const gl = fr.g.length();
  // (with gravity along the grid's Y: the domain stands upright, or upside down)
  if (gl < 1e-9 || Math.abs(fr.g.y) < 0.9 * gl) return;
  const upY = fr.g.y < 0 ? 1 : -1;
  // how high the liquid stands in each column (grid metres along Y): from its lowest particle, as deep as its
  // particles would fill (a splash flung up hardly counts)
  const rest = Math.max(1, Math.min(4, Math.round(c.d.seeds)));
  const spacing = h / rest;
  const low = new Float32Array(nx * nz).fill(NaN),
    count = new Float32Array(nx * nz),
    flow = new Float32Array(nx * nz * 3);
  for (let p = 0; p < L.n; p++) {
    const i = Math.min(nx - 1, Math.max(0, Math.floor(L.p[p * 3] / h))),
      k = Math.min(nz - 1, Math.max(0, Math.floor(L.p[p * 3 + 2] / h)));
    const y = L.p[p * 3 + 1],
      t = low[i + nx * k];
    if (Number.isNaN(t) || (upY > 0 ? y < t : y > t)) low[i + nx * k] = y;
    count[i + nx * k]++;
    for (let q = 0; q < 3; q++) flow[(i + nx * k) * 3 + q] += L.vel[p * 3 + q];
  }
  const top = low.map((y, col) => y - (upY * spacing) / 2 + (upY * count[col] * h) / rest ** 3);
  const rho = Math.max(1, c.d.density ?? 1000);
  const q = new THREE.Quaternion();
  fr.Wd.decompose(new THREE.Vector3(), q, new THREE.Vector3());
  const up = new THREE.Vector3(0, upY, 0).applyQuaternion(q).normalize();
  const a = new THREE.Vector3(),
    b = new THREE.Vector3(),
    e3 = new THREE.Vector3();
  c.effs.forEach((o, e) => {
    if (o.body?.type !== "active") return;
    // the columns it stands in, and the liquid's height round them
    const foot = new Set<number>();
    for (let q2 = 0; q2 < g.n; q2++) if (c.owner[q2] === e) foot.add((q2 % nx) + nx * Math.floor(q2 / (nx * ny)));
    if (!foot.size) return;
    const ring = new Set<number>();
    for (const col of foot) {
      const i = col % nx,
        k = Math.floor(col / nx);
      for (let dk = -2; dk <= 2; dk++)
        for (let di = -2; di <= 2; di++) {
          const i2 = i + di,
            k2 = k + dk;
          if (i2 < 0 || k2 < 0 || i2 >= nx || k2 >= nz || foot.has(i2 + nx * k2) || Number.isNaN(top[i2 + nx * k2])) continue;
          ring.add(i2 + nx * k2);
        }
    }
    if (!ring.size) return;
    // the surface: the middle of the heights round it
    const hs = [...ring].map((col) => top[col]).sort((x, y) => x - y);
    const level = hs[hs.length >> 1];
    const P0 = cellWorld(g, fr.Wd, 0, level, 0, new THREE.Vector3());
    // the body's surface in the world, cut at the liquid's: the volume under it (tetrahedra to a point on the cut,
    // so the cut's own face adds nothing) and its middle; and the bits of surface under it
    const sh = shapeOf(s, o);
    if (!sh) return;
    const pos = sh.bvh.geometry.attributes.position;
    const W = c.effAt[e];
    let V = 0;
    const cen = new THREE.Vector3();
    const bits: { mid: THREE.Vector3; area: number }[] = [];
    const dist = (v: THREE.Vector3) => (v.x - P0.x) * up.x + (v.y - P0.y) * up.y + (v.z - P0.z) * up.z;
    const tet = (p0: THREE.Vector3, p1: THREE.Vector3, p2: THREE.Vector3) => {
      const ax = p0.x - P0.x,
        ay = p0.y - P0.y,
        az = p0.z - P0.z,
        bx = p1.x - P0.x,
        by = p1.y - P0.y,
        bz = p1.z - P0.z,
        cx = p2.x - P0.x,
        cy = p2.y - P0.y,
        cz = p2.z - P0.z;
      const vol = (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6;
      V += vol;
      cen.x += (vol * (P0.x + p0.x + p1.x + p2.x)) / 4;
      cen.y += (vol * (P0.y + p0.y + p1.y + p2.y)) / 4;
      cen.z += (vol * (P0.z + p0.z + p1.z + p2.z)) / 4;
      const ar = new THREE.Vector3().subVectors(p1, p0).cross(new THREE.Vector3().subVectors(p2, p0)).length() / 2;
      if (ar > 1e-12) bits.push({ mid: p0.clone().add(p1).add(p2).divideScalar(3), area: ar });
    };
    for (let t = 0; t < pos.count; t += 3) {
      a.fromBufferAttribute(pos, t).applyMatrix4(W);
      b.fromBufferAttribute(pos, t + 1).applyMatrix4(W);
      e3.fromBufferAttribute(pos, t + 2).applyMatrix4(W);
      const vs = [a, b, e3],
        ds = vs.map(dist);
      if (ds[0] > 0 && ds[1] > 0 && ds[2] > 0) continue;
      // the part under the surface (a triangle, or a four-sided bit cut off it)
      const poly: THREE.Vector3[] = [];
      for (let m = 0; m < 3; m++) {
        const v0 = vs[m],
          v1 = vs[(m + 1) % 3],
          d0 = ds[m],
          d1 = ds[(m + 1) % 3];
        if (d0 <= 0) poly.push(v0.clone());
        if (d0 <= 0 !== d1 <= 0) poly.push(v0.clone().lerp(v1, d0 / (d0 - d1)));
      }
      for (let m = 1; m + 1 < poly.length; m++) tet(poly[0], poly[m], poly[m + 1]);
    }
    if (Math.abs(V) < 1e-9) return;
    cen.divideScalar(V);
    V = Math.abs(V);
    cpl.push(o.id, up.clone().multiplyScalar(rho * gl * V * dt), cen, null);
    // drag, against its speed through the liquid round it (no more than calms it within a step)
    const vf = new THREE.Vector3();
    let nf = 0;
    for (const col of ring) (vf.x += flow[col * 3]), (vf.y += flow[col * 3 + 1]), (vf.z += flow[col * 3 + 2]), (nf += count[col]);
    vf.divideScalar(Math.max(1, nf)).applyQuaternion(q);
    const area = bits.reduce((x, bt) => x + bt.area, 0);
    const kd = Math.min(DRAG * rho * V, (0.5 * Math.max(1e-4, o.body.mass)) / dt);
    for (const bt of bits) {
      const vb = cpl.vel(o.id, bt.mid);
      if (!vb) continue;
      cpl.push(o.id, vb.sub(vf).multiplyScalar((-kd * dt * bt.area) / area), bt.mid, null);
    }
  });
}

/** Coupled: how fast the rigid bodies' cells go (grid axes, 3 per cell; null with no bodies in it). */
function bodyCells(c: FCache, fr: ReturnType<typeof frameOf>, cpl?: Cpl): Float32Array | null {
  if (!cpl || !c.owner.some((x) => x >= 0)) return null;
  const g = c.g;
  const { nx, ny, nz, n, h } = g;
  const bodyV = new Float32Array(n * 3);
  const wp = new THREE.Vector3();
  for (let k = 0; k < nz; k++)
    for (let j = 0; j < ny; j++)
      for (let i = 0; i < nx; i++) {
        const o = i + nx * (j + ny * k);
        if (c.owner[o] < 0) continue;
        const v = cpl.vel(c.effs[c.owner[o]].id, cellWorld(g, fr.Wd, (i + 0.5) * h, (j + 0.5) * h, (k + 0.5) * h, wp));
        if (v) fr.toGrid([v.x, v.y, v.z]).toArray(bodyV, o * 3);
      }
  return bodyV;
}

/**
 * Smoke and fire push the rigid bodies in them: the air going at a face presses on it (its density times the face's
 * area times the square of how fast it comes at it), so a body is blown along, and one going through still air is
 * held back. No more in a step than brings it to the air's pace.
 */
function smokePush(c: FCache, s: Scene3, fr: ReturnType<typeof frameOf>, dt: number, cpl: Cpl) {
  const g = c.g,
    S = c.smoke!;
  const rho = Math.max(0, c.d.density ?? AIR);
  if (!rho) return;
  const q = new THREE.Quaternion();
  fr.Wd.decompose(new THREE.Vector3(), q, new THREE.Vector3());
  const inv = fr.Wd.clone().invert();
  const a = new THREE.Vector3(),
    b = new THREE.Vector3(),
    e3 = new THREE.Vector3(),
    nrm = new THREE.Vector3(),
    at = new THREE.Vector3(),
    air = new THREE.Vector3();
  c.effs.forEach((o, e) => {
    if (o.body?.type !== "active") return;
    const sh = shapeOf(s, o);
    if (!sh) return;
    const pos = sh.bvh.geometry.attributes.position;
    const W = c.effAt[e];
    const js: [THREE.Vector3, THREE.Vector3][] = [];
    const sum = new THREE.Vector3();
    let fastest = 0;
    for (let t = 0; t < pos.count; t += 3) {
      a.fromBufferAttribute(pos, t).applyMatrix4(W);
      b.fromBufferAttribute(pos, t + 1).applyMatrix4(W);
      e3.fromBufferAttribute(pos, t + 2).applyMatrix4(W);
      nrm.subVectors(b, a).cross(at.subVectors(e3, a));
      const area = nrm.length() / 2;
      if (area < 1e-12) continue;
      nrm.normalize();
      const mid = a.clone().add(b).add(e3).divideScalar(3);
      // the air a cell out from the face (in the grid's cells, from their middles)
      at.copy(mid).addScaledVector(nrm, g.h).applyMatrix4(inv);
      const x = (at.x - g.min.x) * g.scl.x,
        y = (at.y - g.min.y) * g.scl.y,
        z = (at.z - g.min.z) * g.scl.z;
      if (x < 0 || y < 0 || z < 0 || x > g.nx * g.h || y > g.ny * g.h || z > g.nz * g.h) continue;
      const cx = x / g.h - 0.5,
        cy = y / g.h - 0.5,
        cz = z / g.h - 0.5;
      air.set(sample(S.u, g, cx, cy, cz), sample(S.v, g, cx, cy, cz), sample(S.w, g, cx, cy, cz)).applyQuaternion(q);
      const vb = cpl.vel(o.id, mid);
      if (!vb) continue;
      const vn = air.sub(vb).dot(nrm);
      // (air going away from the face does not pull it)
      if (vn >= 0) continue;
      fastest = Math.max(fastest, -vn);
      const j = nrm.clone().multiplyScalar(-rho * area * vn * vn * dt);
      sum.add(j);
      js.push([j, mid]);
    }
    const len = sum.length();
    if (!js.length || len < 1e-12) return;
    const k = Math.min(1, (0.5 * Math.max(1e-4, o.body.mass) * fastest) / len);
    for (const [j, mid] of js) cpl.push(o.id, j.multiplyScalar(k), mid, null);
  });
}

/** Air's density (kg/m³): how hard smoke pushes bodies unless the domain says otherwise. */
export const AIR = 1.2;

/** How hard a liquid holds back a body going through it, per second (of the body's own pace). */
const DRAG = 3;

function liquidStep(c: FCache, s: Scene3, dom: Obj3, f: number, dt: number, first: boolean, cpl?: Cpl) {
  const g = c.g,
    L = c.liquid!,
    d = c.d;
  const { nx, ny, nz, n, h } = g;
  const fr = frameOf(s, dom, f);
  solidAt(c, s, fr.Wd, f, cpl);
  // coupled: the bodies' cells go at the bodies' speed (grid axes), so the liquid is pushed by them and pushes back
  const bodyV = bodyCells(c, fr, cpl);
  // where particles are now (for pouring only into empty cells)
  const cellOf = (x: number, y: number, z: number) => {
    const i = Math.min(nx - 1, Math.max(0, Math.floor(x / h))),
      j = Math.min(ny - 1, Math.max(0, Math.floor(y / h))),
      k = Math.min(nz - 1, Math.max(0, Math.floor(z / h)));
    return i + nx * (j + ny * k);
  };
  const occ = new Uint8Array(n);
  for (let p = 0; p < L.n; p++) occ[cellOf(L.p[p * 3], L.p[p * 3 + 1], L.p[p * 3 + 2])] = 1;
  for (const o of flowsAt(s, f)) {
    const fl = o.fluid;
    if (fl.kind !== "liquid") continue;
    if (fl.mode === "fill" && !first && Math.abs(f - fl.from) > 1e-6) continue;
    const vel = fr.toGrid(fl.vel);
    const cells = cellsOf(g, fr.Wd, s, o, f, fl.mode === "fill" ? 0 : 0.75);
    seedCells(c, cells, vel, fl.mode === "inflow" ? occ : null);
    for (const i of cells) occ[i] = 1;
  }
  if (!L.n) return;
  // particles to the grid (weighted by the trilinear kernel), the old grid kept for FLIP
  const M = macOf(g),
    W = macOf(g);
  const splat = (comp: number) => {
    const dims = comp === 0 ? [nx + 1, ny, nz] : comp === 1 ? [nx, ny + 1, nz] : [nx, ny, nz + 1];
    const q = comp === 0 ? M.u : comp === 1 ? M.v : M.w,
      wq = comp === 0 ? W.u : comp === 1 ? W.v : W.w;
    const sy = dims[0],
      sz = dims[0] * dims[1];
    for (let p = 0; p < L.n; p++) {
      const fx = Math.max(0, Math.min(dims[0] - 1.001, L.p[p * 3] / h - (comp === 0 ? 0 : 0.5))),
        fy = Math.max(0, Math.min(dims[1] - 1.001, L.p[p * 3 + 1] / h - (comp === 1 ? 0 : 0.5))),
        fz = Math.max(0, Math.min(dims[2] - 1.001, L.p[p * 3 + 2] / h - (comp === 2 ? 0 : 0.5)));
      const i = fx | 0,
        j = fy | 0,
        k = fz | 0;
      const ax = fx - i,
        ay = fy - j,
        az = fz - k;
      const val = L.vel[p * 3 + comp];
      for (let e = 0; e < 8; e++) {
        const wx = e & 1 ? ax : 1 - ax,
          wy = e & 2 ? ay : 1 - ay,
          wz = e & 4 ? az : 1 - az;
        const wt = wx * wy * wz;
        const o = i + (e & 1) + sy * (j + (e & 2 ? 1 : 0)) + sz * (k + (e & 4 ? 1 : 0));
        q[o] += val * wt;
        wq[o] += wt;
      }
    }
    for (let o = 0; o < q.length; o++) q[o] = wq[o] > 1e-9 ? q[o] / wq[o] : 0;
  };
  splat(0);
  splat(1);
  splat(2);
  const old: Mac = { u: M.u.slice(), v: M.v.slice(), w: M.w.slice() };
  // the cells: 2 solid, 1 liquid, 0 air
  const type = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (c.solid[i]) type[i] = 2;
  for (let p = 0; p < L.n; p++) {
    const ci = cellOf(L.p[p * 3], L.p[p * 3 + 1], L.p[p * 3 + 2]);
    if (type[ci] !== 2) type[ci] = 1;
  }
  // gravity
  for (let o = 0; o < M.u.length; o++) M.u[o] += fr.g.x * dt;
  for (let o = 0; o < M.v.length; o++) M.v[o] += fr.g.y * dt;
  for (let o = 0; o < M.w.length; o++) M.w[o] += fr.g.z * dt;
  const cid = (i: number, j: number, k: number) => i + nx * (j + ny * k);
  const solidAtCell = (i: number, j: number, k: number) => i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz || type[cid(i, j, k)] === 2;
  // a face's speed between two cells where one is solid: a body's speed (the mean of the two, if both are), else 0
  const wallV = (comp: number, i: number, j: number, k: number, i2: number, j2: number, k2: number) => {
    if (!bodyV) return 0;
    let v = 0,
      m = 0;
    for (const [a, b, e] of [
      [i, j, k],
      [i2, j2, k2],
    ]) {
      if (a < 0 || b < 0 || e < 0 || a >= nx || b >= ny || e >= nz) continue;
      const o = cid(a, b, e);
      if (c.owner[o] >= 0) (v += bodyV[o * 3 + comp]), m++;
    }
    return m ? v / m : 0;
  };
  // the walls and solids: nothing flows through them (a moving body's faces: as fast as it goes)
  const walls = () => {
    for (let k = 0; k < nz; k++)
      for (let j = 0; j < ny; j++)
        for (let i = 0; i <= nx; i++) if (solidAtCell(i - 1, j, k) || solidAtCell(i, j, k)) M.u[i + (nx + 1) * (j + ny * k)] = wallV(0, i - 1, j, k, i, j, k);
    for (let k = 0; k < nz; k++)
      for (let j = 0; j <= ny; j++)
        for (let i = 0; i < nx; i++) if (solidAtCell(i, j - 1, k) || solidAtCell(i, j, k)) M.v[i + nx * (j + (ny + 1) * k)] = wallV(1, i, j - 1, k, i, j, k);
    for (let k = 0; k <= nz; k++)
      for (let j = 0; j < ny; j++)
        for (let i = 0; i < nx; i++) if (solidAtCell(i, j, k - 1) || solidAtCell(i, j, k)) M.w[i + nx * (j + ny * k)] = wallV(2, i, j, k - 1, i, j, k);
  };
  walls();
  // pressure over the liquid cells (air: none; solid: no flow through)
  const U = (i: number, j: number, k: number) => M.u[i + (nx + 1) * (j + ny * k)];
  const V = (i: number, j: number, k: number) => M.v[i + nx * (j + (ny + 1) * k)];
  const Wv = (i: number, j: number, k: number) => M.w[i + nx * (j + ny * k)];
  const div = new Float32Array(n),
    pr = new Float32Array(n);
  // from the last step's pressure (so the weight of the liquid is felt at once, all the way down)
  if (c.pw) for (let o = 0; o < n; o++) if (type[o] === 1) pr[o] = c.pw[o] * dt;
  // cells packed fuller than the liquid was poured spread out again (else it slowly sinks into itself)
  const fill = new Uint16Array(n);
  if (!first) for (let p = 0; p < L.n; p++) fill[cellOf(L.p[p * 3], L.p[p * 3 + 1], L.p[p * 3 + 2])]++;
  const rest = Math.max(1, Math.min(4, Math.round(d.seeds))) ** 3;
  for (let k = 0; k < nz; k++)
    for (let j = 0; j < ny; j++)
      for (let i = 0; i < nx; i++) {
        const o = cid(i, j, k);
        if (type[o] !== 1) continue;
        div[o] = (U(i + 1, j, k) - U(i, j, k) + V(i, j + 1, k) - V(i, j, k) + Wv(i, j, k + 1) - Wv(i, j, k)) / h;
        if (!first && fill[o] > rest) div[o] -= (0.5 * Math.min(2, fill[o] / rest - 1)) / dt;
      }
  const h2 = h * h;
  // Gauss-Seidel, over-relaxed
  for (let it = 0; it < 80; it++)
    for (let k = 0; k < nz; k++)
      for (let j = 0; j < ny; j++)
        for (let i = 0; i < nx; i++) {
          const o = cid(i, j, k);
          if (type[o] !== 1) continue;
          let sum = 0,
            cnt = 0;
          const nb = (a: number, b: number, e: number) => {
            if (solidAtCell(a, b, e)) return;
            cnt++;
            const q = cid(a, b, e);
            if (type[q] === 1) sum += pr[q];
          };
          nb(i - 1, j, k);
          nb(i + 1, j, k);
          nb(i, j - 1, k);
          nb(i, j + 1, k);
          nb(i, j, k - 1);
          nb(i, j, k + 1);
          if (cnt) pr[o] += 1.7 * ((sum - div[o] * h2) / cnt - pr[o]);
        }
  c.pw ??= new Float32Array(n);
  for (let o = 0; o < n; o++) c.pw[o] = type[o] === 1 ? pr[o] / dt : 0;
  if (bodyV && cpl) floatBodies(c, s, fr, dt, cpl);
  const P = (i: number, j: number, k: number) => (i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz ? 0 : type[cid(i, j, k)] === 1 ? pr[cid(i, j, k)] : 0);
  const live = (i: number, j: number, k: number) => i >= 0 && j >= 0 && k >= 0 && i < nx && j < ny && k < nz && type[cid(i, j, k)] === 1;
  for (let k = 0; k < nz; k++)
    for (let j = 0; j < ny; j++)
      for (let i = 1; i < nx; i++) if (live(i - 1, j, k) || live(i, j, k)) M.u[i + (nx + 1) * (j + ny * k)] -= (P(i, j, k) - P(i - 1, j, k)) / h;
  for (let k = 0; k < nz; k++)
    for (let j = 1; j < ny; j++)
      for (let i = 0; i < nx; i++) if (live(i, j - 1, k) || live(i, j, k)) M.v[i + nx * (j + (ny + 1) * k)] -= (P(i, j, k) - P(i, j - 1, k)) / h;
  for (let k = 1; k < nz; k++)
    for (let j = 0; j < ny; j++)
      for (let i = 0; i < nx; i++) if (live(i, j, k - 1) || live(i, j, k)) M.w[i + nx * (j + ny * k)] -= (P(i, j, k) - P(i, j, k - 1)) / h;
  walls();
  // back to the particles (FLIP: their own velocity plus the grid's change; PIC: the grid's), then moved
  const flip = Math.max(0, Math.min(1, d.flip));
  const lo = h * 0.501,
    hiX = nx * h - lo,
    hiY = ny * h - lo,
    hiZ = nz * h - lo;
  for (let p = 0; p < L.n; p++) {
    const x = L.p[p * 3],
      y = L.p[p * 3 + 1],
      z = L.p[p * 3 + 2];
    for (let comp = 0; comp < 3; comp++) {
      const nw = macSample(g, M, comp, x, y, z),
        od = macSample(g, old, comp, x, y, z);
      L.vel[p * 3 + comp] = flip * (L.vel[p * 3 + comp] + nw - od) + (1 - flip) * nw;
    }
    // midpoint step through the grid's flow
    const mx = x + 0.5 * dt * macSample(g, M, 0, x, y, z),
      my = y + 0.5 * dt * macSample(g, M, 1, x, y, z),
      mz = z + 0.5 * dt * macSample(g, M, 2, x, y, z);
    let nx2 = x + dt * macSample(g, M, 0, mx, my, mz),
      ny2 = y + dt * macSample(g, M, 1, mx, my, mz),
      nz2 = z + dt * macSample(g, M, 2, mx, my, mz);
    nx2 = Math.max(lo, Math.min(hiX, nx2));
    ny2 = Math.max(lo, Math.min(hiY, ny2));
    nz2 = Math.max(lo, Math.min(hiZ, nz2));
    if (c.solid[cellOf(nx2, ny2, nz2)]) {
      const was = cellOf(x, y, z);
      if (!c.solid[was]) {
        // into a solid: stays, and stops going that way
        nx2 = x;
        ny2 = y;
        nz2 = z;
        L.vel[p * 3] *= -0.1;
        L.vel[p * 3 + 1] *= -0.1;
        L.vel[p * 3 + 2] *= -0.1;
      } else {
        // a body came over it: out to the nearest free cell, going with the body
        const ci = was % nx,
          cj = Math.floor(was / nx) % ny,
          ck = Math.floor(was / (nx * ny));
        let best = -1,
          bd = Infinity;
        for (let r = 1; r <= 3 && best < 0; r++)
          for (let e = -r; e <= r; e++)
            for (let b = -r; b <= r; b++)
              for (let a = -r; a <= r; a++) {
                if (Math.max(Math.abs(a), Math.abs(b), Math.abs(e)) !== r) continue;
                const i2 = ci + a,
                  j2 = cj + b,
                  k2 = ck + e;
                if (i2 < 0 || j2 < 0 || k2 < 0 || i2 >= nx || j2 >= ny || k2 >= nz || c.solid[cid(i2, j2, k2)]) continue;
                const dd = a * a + b * b + e * e;
                if (dd < bd) (bd = dd), (best = cid(i2, j2, k2));
              }
        if (best >= 0) {
          const jit = () => (Math.random() - 0.5) * 0.6 * h;
          nx2 = ((best % nx) + 0.5) * h + jit();
          ny2 = ((Math.floor(best / nx) % ny) + 0.5) * h + jit();
          nz2 = (Math.floor(best / (nx * ny)) + 0.5) * h + jit();
          if (bodyV && c.owner[was] >= 0) for (let q = 0; q < 3; q++) L.vel[p * 3 + q] = bodyV[was * 3 + q];
        }
      }
    }
    L.p[p * 3] = nx2;
    L.p[p * 3 + 1] = ny2;
    L.p[p * 3 + 2] = nz2;
  }
}

/** The liquid's surface around its particles (surface nets over a smoothed particle density), in the domain's space. */
export function liquidSurface(g: Grid, P: Float32Array, count: number, smooth: number, seeds: number): MeshData {
  const hs = g.h * 0.5;
  const pad = 2;
  const gx = Math.ceil((g.nx * g.h) / hs) + 2 * pad + 1,
    gy = Math.ceil((g.ny * g.h) / hs) + 2 * pad + 1,
    gz = Math.ceil((g.nz * g.h) / hs) + 2 * pad + 1;
  const field = new Float32Array(gx * gy * gz);
  const r = g.h * 1.6,
    r2 = r * r;
  const R = Math.ceil(r / hs);
  for (let p = 0; p < count; p++) {
    const x = P[p * 3] / hs + pad,
      y = P[p * 3 + 1] / hs + pad,
      z = P[p * 3 + 2] / hs + pad;
    const ci = Math.round(x),
      cj = Math.round(y),
      ck = Math.round(z);
    for (let k = ck - R; k <= ck + R; k++) {
      if (k < 0 || k >= gz) continue;
      for (let j = cj - R; j <= cj + R; j++) {
        if (j < 0 || j >= gy) continue;
        for (let i = ci - R; i <= ci + R; i++) {
          if (i < 0 || i >= gx) continue;
          const dx = (i - x) * hs,
            dy = (j - y) * hs,
            dz = (k - z) * hs;
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 >= r2) continue;
          const t = 1 - d2 / r2;
          field[i + gx * (j + gy * k)] += t * t * t;
        }
      }
    }
  }
  // a cell full of particles sums to about this
  const m = Math.max(1, Math.min(4, Math.round(seeds)));
  const full = m * m * m * 0.638 * (r / g.h) ** 3;
  const iso = 0.4 * full;
  // surface nets: a vertex in each cube the surface crosses, a quad across each crossed edge
  const vid = new Int32Array(gx * gy * gz).fill(-1);
  const v: number[] = [];
  const at = (i: number, j: number, k: number) => field[i + gx * (j + gy * k)] - iso;
  for (let k = 0; k < gz - 1; k++)
    for (let j = 0; j < gy - 1; j++)
      for (let i = 0; i < gx - 1; i++) {
        let mask = 0;
        const vals: number[] = [];
        for (let e = 0; e < 8; e++) {
          const val = at(i + (e & 1), j + ((e >> 1) & 1), k + ((e >> 2) & 1));
          vals.push(val);
          if (val > 0) mask |= 1 << e;
        }
        if (!mask || mask === 255) continue;
        let sx = 0,
          sy = 0,
          sz = 0,
          cnt = 0;
        for (let a = 0; a < 8; a++)
          for (const b of [a | 1, a | 2, a | 4]) {
            if (b === a) continue;
            const va = vals[a],
              vb = vals[b];
            if (va > 0 === vb > 0) continue;
            const t = va / (va - vb);
            sx += (a & 1) + ((b & 1) - (a & 1)) * t;
            sy += ((a >> 1) & 1) + (((b >> 1) & 1) - ((a >> 1) & 1)) * t;
            sz += ((a >> 2) & 1) + (((b >> 2) & 1) - ((a >> 2) & 1)) * t;
            cnt++;
          }
        vid[i + gx * (j + gy * k)] = v.length / 3;
        v.push(i + sx / cnt, j + sy / cnt, k + sz / cnt);
      }
  const f: number[][] = [];
  const cube = (i: number, j: number, k: number) => vid[i + gx * (j + gy * k)];
  for (let k = 1; k < gz - 1; k++)
    for (let j = 1; j < gy - 1; j++)
      for (let i = 1; i < gx - 1; i++) {
        const inside = at(i, j, k) > 0;
        // along x to (i+1): the four cubes around that edge
        if (i < gx - 1 && inside !== at(i + 1, j, k) > 0) {
          const q = [cube(i, j - 1, k - 1), cube(i, j, k - 1), cube(i, j, k), cube(i, j - 1, k)];
          if (q.every((x) => x >= 0)) f.push(inside ? q : q.reverse());
        }
        if (j < gy - 1 && inside !== at(i, j + 1, k) > 0) {
          const q = [cube(i - 1, j, k - 1), cube(i - 1, j, k), cube(i, j, k), cube(i, j, k - 1)];
          if (q.every((x) => x >= 0)) f.push(inside ? q : q.reverse());
        }
        if (k < gz - 1 && inside !== at(i, j, k + 1) > 0) {
          const q = [cube(i - 1, j - 1, k), cube(i, j - 1, k), cube(i, j, k), cube(i - 1, j, k)];
          if (q.every((x) => x >= 0)) f.push(inside ? q : q.reverse());
        }
      }
  // smoothed (each vertex towards the middle of its neighbours)
  const nv = v.length / 3;
  if (smooth > 0 && nv) {
    const nbr: number[][] = Array.from({ length: nv }, () => []);
    for (const q of f) for (let a = 0; a < 4; a++) nbr[q[a]].push(q[(a + 1) % 4]);
    for (let it = 0; it < smooth; it++) {
      const nvv = v.slice();
      for (let i = 0; i < nv; i++) {
        const nb = nbr[i];
        if (!nb.length) continue;
        let x = 0,
          y = 0,
          z = 0;
        for (const b of nb) (x += v[b * 3]), (y += v[b * 3 + 1]), (z += v[b * 3 + 2]);
        nvv[i * 3] = v[i * 3] * 0.5 + (x / nb.length) * 0.5;
        nvv[i * 3 + 1] = v[i * 3 + 1] * 0.5 + (y / nb.length) * 0.5;
        nvv[i * 3 + 2] = v[i * 3 + 2] * 0.5 + (z / nb.length) * 0.5;
      }
      for (let i = 0; i < nvv.length; i++) v[i] = nvv[i];
    }
  }
  // node units to the domain's own space
  const out = new Array<number>(v.length);
  for (let i = 0; i < nv; i++) {
    out[i * 3] = g.min.x + ((v[i * 3] - pad) * hs) / g.scl.x;
    out[i * 3 + 1] = g.min.y + ((v[i * 3 + 1] - pad) * hs) / g.scl.y;
    out[i * 3 + 2] = g.min.z + ((v[i * 3 + 2] - pad) * hs) / g.scl.z;
  }
  return { v: out, f };
}

// ------------------------------------------------------------ frames

function stepFrame(c: FCache, s: Scene3, dom: Obj3) {
  const run = c.smoke ? smokeRun(c, s, dom) : liquidRun(c, s, dom);
  while (!run.next().done);
}

/** A smoke domain's frame: its steps (yielding the share of the frame done after each; coupled, the bodies step between). */
function* smokeRun(c: FCache, s: Scene3, dom: Obj3, cpl?: Cpl): Generator<number, void> {
  const f = c.f0 + c.vol.length;
  const first = c.vol.length === 0;
  const fdt = 1 / (s.fps || 30);
  const S = c.smoke!;
  if (!first) {
    // steps short enough that nothing crosses more than two cells at once
    let vmax = 0;
    for (let i = 0; i < c.g.n; i += 7) vmax = Math.max(vmax, Math.abs(S.u[i]) + Math.abs(S.v[i]) + Math.abs(S.w[i]));
    const min = cpl ? Math.max(1, (s.physics ?? defaultPhysics()).substeps) : 1;
    const steps = Math.max(min, Math.min(6, Math.ceil((vmax * fdt) / (2 * c.g.h))));
    for (let k = 0; k < steps; k++) {
      smokeStep(c, s, dom, f - 1 + (k + 1) / steps, fdt / steps, cpl);
      yield (k + 1) / steps;
    }
  } else smokeStep(c, s, dom, f, 1e-4, cpl);
  const out = new Uint8Array(c.g.n * 2);
  for (let i = 0; i < c.g.n; i++) {
    out[i * 2] = Math.min(255, Math.round(S.d[i] * 255));
    out[i * 2 + 1] = Math.min(255, Math.round(S.F[i] * 255));
  }
  c.vol.push(out);
}

/** A liquid's frame: its steps (yielding the share of the frame done after each; coupled, the bodies step between). */
function* liquidRun(c: FCache, s: Scene3, dom: Obj3, cpl?: Cpl): Generator<number, void> {
  const f = c.f0 + c.vol.length + c.surf.length;
  const first = c.vol.length + c.surf.length === 0;
  const fdt = 1 / (s.fps || 30);
  const L = c.liquid!;
  if (first) liquidStep(c, s, dom, f, 1e-4, true);
  else {
    let vmax = 0;
    for (let i = 0; i < L.n * 3; i += 3) vmax = Math.max(vmax, Math.hypot(L.vel[i], L.vel[i + 1], L.vel[i + 2]));
    vmax += Math.hypot(...(s.physics ?? defaultPhysics()).gravity) * fdt;
    // (coupled: at least one step per the bodies' step, so they see each other often)
    const min = cpl ? Math.max(1, (s.physics ?? defaultPhysics()).substeps) : 1;
    const steps = Math.max(min, Math.min(10, Math.ceil((vmax * fdt) / c.g.h)));
    for (let k = 0; k < steps; k++) {
      liquidStep(c, s, dom, f - 1 + (k + 1) / steps, fdt / steps, false, cpl);
      yield (k + 1) / steps;
    }
  }
  c.surf.push(liquidSurface(c.g, L.p, L.n, c.d.smooth, c.d.seeds));
}

// Liquids and smoke with rigid bodies as effectors in them step along with the bodies, and push them (they float, or
// sink slower; smoke blows them along).
const coupledDomain = (s: Scene3, dom: Obj3) =>
  dom.fluid?.role === "domain" && !!dom.mesh && s.objs.some((o) => o.fluid?.role === "effector" && o.body?.type === "active" && o.mesh);
const coupledDomains = (s: Scene3) => s.objs.filter((o) => coupledDomain(s, o));
addCoupler({
  key: (s) => {
    const ds = coupledDomains(s);
    return ds.length ? JSON.stringify(ds.map((o) => fluidKey(s, o))) : "";
  },
  reset: (s) => {
    for (const o of coupledDomains(s)) caches.delete(o.id);
  },
  frame: (s, f, push, live, vel) => {
    const runs: Generator<number, void>[] = [];
    for (const dom of coupledDomains(s)) {
      const c = cacheFor(s, dom);
      if (!c) continue;
      const have = () => c.vol.length + c.surf.length;
      // (catching up after its cache was dropped: alone up to the frame before)
      while (c.f0 + have() < f && have() <= MAX_FRAMES) stepFrame(c, s, dom);
      if (c.f0 + have() === f) runs.push(c.smoke ? smokeRun(c, s, dom, { push, live, vel }) : liquidRun(c, s, dom, { push, live, vel }));
    }
    return runs;
  },
});

const MAX_FRAMES = 2000;

function cacheFor(s: Scene3, dom: Obj3): FCache | null {
  if (dom.fluid?.role !== "domain" || !dom.mesh) return null;
  const key = fluidKey(s, dom);
  let c = caches.get(dom.id);
  if (!c || c.key !== key) {
    const made = makeCache(s, dom, key);
    if (!made) return null;
    c = made;
    caches.set(dom.id, c);
  }
  return c;
}

export interface SmokeFrame {
  /** density and flame per cell (two bytes), x fastest */
  data: Uint8Array;
  nx: number;
  ny: number;
  nz: number;
  /** the box in the domain's own space */
  min: V3;
  max: V3;
}

/** A smoke domain at frame f (null: not a smoke domain). */
export function smokeAt(s: Scene3, dom: Obj3, f: number): SmokeFrame | null {
  // with rigid bodies in it: stepped along with them (alone while the engine loads)
  if (coupledDomain(s, dom)) bodiesUpTo(s, Math.min(f, s.start + MAX_FRAMES));
  const c = cacheFor(s, dom);
  if (!c?.smoke) return null;
  const k = Math.max(0, Math.min(MAX_FRAMES, Math.round(f) - c.f0));
  while (c.vol.length <= k) stepFrame(c, s, dom);
  const g = c.g;
  return {
    data: c.vol[k],
    nx: g.nx,
    ny: g.ny,
    nz: g.nz,
    min: [g.min.x, g.min.y, g.min.z],
    max: [g.min.x + (g.nx * g.h) / g.scl.x, g.min.y + (g.ny * g.h) / g.scl.y, g.min.z + (g.nz * g.h) / g.scl.z],
  };
}

/** A liquid domain's surface at frame f, in the domain's own space (null: not a liquid domain). */
export function liquidAt(s: Scene3, dom: Obj3, f: number): MeshData | null {
  // with rigid bodies in it: stepped along with them (alone while the engine loads)
  if (coupledDomain(s, dom)) bodiesUpTo(s, Math.min(f, s.start + MAX_FRAMES));
  const c = cacheFor(s, dom);
  if (!c?.liquid) return null;
  const k = Math.max(0, Math.min(MAX_FRAMES, Math.round(f) - c.f0));
  while (c.surf.length <= k) stepFrame(c, s, dom);
  return c.surf[k];
}

/** Changes when what the domain shows at frame f may change. */
export const fluidStamp = (s: Scene3, o: Obj3, f: number) => (o.fluid?.role === "domain" ? `${Math.round(f)}|${fluidKey(s, o)}` : "");

/** Frames simulated so far for the scene as it is now (0: none, or out of date). */
export function fluidReady(s: Scene3, o: Obj3): number {
  const c = caches.get(o.id);
  return c && c.key === fluidKey(s, o) ? c.vol.length + c.surf.length : 0;
}

/** Frames simulated so far. */
export const fluidFrames = (o: Obj3) => {
  const c = caches.get(o.id);
  return c ? c.vol.length + c.surf.length : 0;
};

/** A mesh in a few flat arrays (faces as their corner count, then the corners). */
export interface PackedMesh {
  v: Float32Array;
  f: Int32Array;
}
const packMesh = (m: MeshData): PackedMesh => {
  const f: number[] = [];
  for (const x of m.f) f.push(x.length, ...x);
  return { v: Float32Array.from(m.v), f: Int32Array.from(f) };
};
const unpackMesh = (p: PackedMesh): MeshData => {
  const f: number[][] = [];
  for (let i = 0; i < p.f.length; i += p.f[i] + 1) f.push(Array.from(p.f.subarray(i + 1, i + 1 + p.f[i])));
  return { v: Array.from(p.v), f };
};

/** A domain's simulation so far (its frames from `from` on) and where it stands. */
export interface FluidSnap {
  kind: "fluid";
  id: string;
  key: string;
  from: number;
  vol: Uint8Array[];
  surf: PackedMesh[];
  smoke?: SmokeState;
  liquid?: LiquidState;
  pw: Float32Array | null;
  solid: Uint8Array;
  owner: Int16Array;
  solidKey: string;
  effAt: number[][];
}

export function fluidSnap(s: Scene3, dom: Obj3, from = 0): FluidSnap | null {
  const c = caches.get(dom.id);
  if (!c || c.vol.length + c.surf.length <= from || c.key !== fluidKey(s, dom)) return null;
  const cp = <T extends Float32Array>(a: T) => a.slice() as T;
  const S = c.smoke;
  return {
    kind: "fluid",
    id: dom.id,
    key: c.key,
    from,
    vol: c.vol.slice(from),
    surf: c.surf.slice(from).map(packMesh),
    smoke: S && { u: cp(S.u), v: cp(S.v), w: cp(S.w), d: cp(S.d), T: cp(S.T), F: cp(S.F) },
    liquid: c.liquid && { n: c.liquid.n, p: c.liquid.p.slice(0, c.liquid.n * 3), vel: c.liquid.vel.slice(0, c.liquid.n * 3) },
    pw: c.pw && c.pw.slice(),
    solid: c.solid.slice(),
    owner: c.owner.slice(),
    solidKey: c.solidKey,
    effAt: c.effAt.map((m) => m.elements.slice()),
  };
}

/** Takes over a domain's frames worked out elsewhere when they carry on from what is here. */
export function adoptFluid(s: Scene3, dom: Obj3, p: FluidSnap): Adopted {
  if (p.key !== fluidKey(s, dom)) return "stale";
  const c = cacheFor(s, dom);
  if (!c || !!c.smoke !== !!p.smoke) return "stale";
  const have = c.vol.length + c.surf.length;
  if (p.from > have) return "gap";
  if (p.from + p.vol.length + p.surf.length <= have) return "have";
  for (let i = have - p.from; i < p.vol.length; i++) c.vol.push(p.vol[i]);
  for (let i = have - p.from; i < p.surf.length; i++) c.surf.push(unpackMesh(p.surf[i]));
  if (p.smoke) c.smoke = p.smoke;
  if (p.liquid) {
    // (room to grow, as the flows add particles)
    const cap = Math.max(3 * 4096, p.liquid.p.length * 2);
    const P = new Float32Array(cap),
      V = new Float32Array(cap);
    P.set(p.liquid.p);
    V.set(p.liquid.vel);
    c.liquid = { n: p.liquid.n, p: P, vel: V };
  }
  c.pw = p.pw;
  c.solid.set(p.solid);
  c.owner.set(p.owner);
  c.solidKey = p.solidKey;
  c.effAt = p.effAt.map((e) => new THREE.Matrix4().fromArray(e));
  c.effs = s.objs.filter((o) => o.fluid?.role === "effector" && o.mesh);
  return "took";
}

/** The particle count of a liquid (for the panel). */
export const liquidCount = (o: Obj3) => caches.get(o.id)?.liquid?.n ?? 0;

export function clearFluidCaches() {
  caches.clear();
  shapes.clear();
}

