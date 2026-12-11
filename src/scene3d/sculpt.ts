// Sculpt mode and weight paint for the 3D tab: brush strokes on the active mesh. A stroke drops a dab every few
// pixels where the mouse ray meets the surface; each dab moves the vertices inside the brush (or changes their weight
// for the active bone) with a soft falloff. The viewport's geometry is patched in place while the stroke runs, and
// the mesh data is the result, so undo and saving see the stroke as one change.
import * as THREE from "three";
import { triangulate, vcount, type MeshData } from "./mesh";
import { dyntopo, toTriangles } from "./topo";
import type { Obj3 } from "./model";
import { weightColor } from "./rig";
import type { Viewport } from "./view";

export type SculptTool = "draw" | "clay" | "inflate" | "smooth" | "grab" | "flatten" | "pinch" | "crease";
export type WeightTool = "add" | "sub" | "smooth" | "set";

export const SCULPT_TOOLS: SculptTool[] = ["draw", "clay", "inflate", "smooth", "grab", "flatten", "pinch", "crease"];
export const WEIGHT_TOOLS: WeightTool[] = ["add", "sub", "smooth", "set"];

/** Brush settings (shared by sculpting and weight paint; kept while the app runs). */
export const brush = {
  tool: "draw" as SculptTool,
  wtool: "add" as WeightTool,
  /** screen pixels */
  radius: 60,
  strength: 0.5,
  /** weight paint: the value "set" paints, and the target of "add" */
  value: 1,
  /** mirror strokes across the object's X */
  symX: true,
  /** dynamic topology: the brush adds detail where it goes (edges about `detail` screen pixels long) */
  dyntopo: false,
  detail: 10,
};

interface Stroke {
  o: Obj3;
  m: MeshData;
  kind: "sculpt" | "weight";
  bone: string | null;
  geo: THREE.BufferGeometry;
  mesh: THREE.Mesh;
  inv: THREE.Matrix4;
  /** vertex positions the brush measures against (object space) */
  P: Float32Array;
  /** corners of the drawn geometry per vertex (CSR) */
  cStart: Int32Array;
  cList: Int32Array;
  /** polygons per vertex (CSR) */
  fStart: Int32Array;
  fList: Int32Array;
  /** neighbouring vertices (CSR, made when first needed) */
  nStart?: Int32Array;
  nList?: Int32Array;
  smooth: boolean;
  last: { x: number; y: number } | null;
  /** grab: the vertices caught at the start, their weight and start position */
  grab?: { i: number; w: number; p: [number, number, number] }[];
  grab0?: THREE.Vector3;
  grabAt?: THREE.Vector3;
  invert: boolean;
  soften: boolean;
  dabs: number;
  /** dyntopo changed the mesh's polygons */
  topo?: boolean;
}

let lastTopo = false;
/** Whether the last stroke changed the polygons (dyntopo). */
export const lastStrokeTopo = () => lastTopo;

const dynOn = (o: Obj3) => brush.dyntopo && !o.mesh?.sk;

/** The drawn geometry made again from the mesh (after dyntopo changed its polygons). */
function remake(geo: THREE.BufferGeometry, m: MeshData, smooth: number) {
  const tr = triangulate(m, smooth);
  geo.setAttribute("position", new THREE.BufferAttribute(tr.pos, 3));
  geo.setAttribute("normal", new THREE.BufferAttribute(tr.nrm, 3));
  geo.setAttribute("uv", new THREE.BufferAttribute(tr.uv, 2));
  for (const k of ["tangent", "nvRest", "nvRestN", "color"]) if (geo.getAttribute(k)) geo.deleteAttribute(k);
  geo.userData.face = tr.face;
  geo.disposeBoundsTree?.();
  geo.computeBoundsTree();
  geo.computeBoundingSphere();
}

/** The stroke's lookup tables for the mesh as it is now. */
function tables(m: MeshData) {
  const n = vcount(m);
  const corner: number[] = [];
  for (const f of m.f) for (let k = 1; k + 1 < f.length; k++) corner.push(f[0], f[k], f[k + 1]);
  const [cStart, cList] = csr(n, (push) => corner.forEach((v, c) => push(v, c)));
  const [fStart, fList] = csr(n, (push) => m.f.forEach((f, fi) => f.forEach((v) => push(v, fi))));
  return { corner, cStart, cList, fStart, fList };
}

let st: Stroke | null = null;
export const stroking = () => !!st;

function csr(n: number, add: (push: (v: number, x: number) => void) => void): [Int32Array, Int32Array] {
  const count = new Int32Array(n + 1);
  add((v) => count[v + 1]++);
  for (let i = 0; i < n; i++) count[i + 1] += count[i];
  const list = new Int32Array(count[n]);
  const fill = count.slice(0, n);
  add((v, x) => (list[fill[v]++] = x));
  return [count, list];
}

function neighbours(s: Stroke) {
  if (s.nStart) return;
  const n = vcount(s.m);
  const pairs: number[] = [];
  for (const f of s.m.f) for (let i = 0; i < f.length; i++) pairs.push(f[i], f[(i + 1) % f.length]);
  [s.nStart, s.nList] = csr(n, (push) => {
    for (let i = 0; i < pairs.length; i += 2) {
      push(pairs[i], pairs[i + 1]);
      push(pairs[i + 1], pairs[i]);
    }
  });
}

/** Starts a stroke at a screen point; false when the brush is not over the mesh. */
export function strokeBegin(view: Viewport, o: Obj3, cx: number, cy: number, mods: { ctrl: boolean; shift: boolean }, kind: "sculpt" | "weight", bone: string | null): boolean {
  const it = view.build.items.get(o.id);
  if (!it?.mesh || !o.mesh) return false;
  if (!view.pickSurface(cx, cy, o.id)) return false;
  const geo = it.mesh.geometry;
  const m = o.mesh;
  // dyntopo works on triangles
  if (kind === "sculpt" && dynOn(o) && m.f.some((f) => f.length !== 3)) {
    Object.assign(m, toTriangles(m));
    remake(geo, m, o.smooth ?? 0);
  }
  const n = vcount(m);
  const pos = geo.getAttribute("position") as THREE.BufferAttribute;
  // the drawn corners follow the polygons fan by fan (see triangulate)
  const corner: number[] = [];
  for (const f of m.f) for (let k = 1; k + 1 < f.length; k++) corner.push(f[0], f[k], f[k + 1]);
  if (corner.length !== pos.count) return false;
  const [cStart, cList] = csr(n, (push) => corner.forEach((v, c) => push(v, c)));
  const [fStart, fList] = csr(n, (push) => m.f.forEach((f, fi) => f.forEach((v) => push(v, fi))));
  // where the vertices are drawn (bent by bones in weight paint)
  const P = new Float32Array(n * 3);
  if (kind === "weight") {
    for (let v = 0; v < n; v++) {
      const c = cStart[v] < cStart[v + 1] ? cList[cStart[v]] : -1;
      if (c >= 0) P.set([pos.getX(c), pos.getY(c), pos.getZ(c)], v * 3);
      else P.set([m.v[v * 3], m.v[v * 3 + 1], m.v[v * 3 + 2]], v * 3);
    }
  } else P.set(m.v);
  if (kind === "weight" && bone && m.w) m.w[bone] ??= new Array(n).fill(0);
  if (kind === "weight" && bone && !m.w) m.w = { [bone]: new Array(n).fill(0) };
  if (!geo.boundsTree) geo.computeBoundsTree();
  it.mesh.updateMatrixWorld();
  st = {
    o,
    m,
    kind,
    bone,
    geo,
    mesh: it.mesh,
    inv: it.mesh.matrixWorld.clone().invert(),
    P,
    cStart,
    cList,
    fStart,
    fList,
    smooth: (o.smooth ?? 0) > 0,
    last: null,
    invert: mods.ctrl,
    soften: mods.shift,
    dabs: 0,
  };
  if (kind === "sculpt" && brush.tool === "grab" && !mods.shift) beginGrab(view, cx, cy);
  else dabAt(view, cx, cy);
  st.last = { x: cx, y: cy };
  return true;
}

/** Continues the stroke to a screen point (dabs spaced along the way). */
export function strokeMove(view: Viewport, cx: number, cy: number) {
  const s = st;
  if (!s || !s.last) return;
  if (s.grab) return moveGrab(view, cx, cy);
  const step = Math.max(2, brush.radius * 0.18);
  const dx = cx - s.last.x,
    dy = cy - s.last.y;
  const d = Math.hypot(dx, dy);
  if (d < step) return;
  const n = Math.floor(d / step);
  for (let i = 1; i <= n; i++) dabAt(view, s.last.x + (dx * i * step) / d, s.last.y + (dy * i * step) / d);
  s.last = { x: s.last.x + (dx * n * step) / d, y: s.last.y + (dy * n * step) / d };
}

/** Ends the stroke; true when it changed something. */
export function strokeEnd(): boolean {
  const s = st;
  st = null;
  lastTopo = !!s?.topo;
  if (!s) return false;
  s.geo.computeBoundingSphere();
  s.geo.computeBoundingBox();
  return s.dabs > 0 || !!s.grab;
}

// ------------------------------------------------------------ dabs

const fall = (d: number, r: number) => {
  const x = 1 - (d * d) / (r * r);
  return x > 0 ? x * x : 0;
};

/** The brush radius in object space at a world point. */
function localRadius(view: Viewport, s: Stroke, at: THREE.Vector3) {
  const world = brush.radius * view.pixelSize(at);
  const sc = new THREE.Vector3();
  s.mesh.matrixWorld.decompose(new THREE.Vector3(), new THREE.Quaternion(), sc);
  return world / Math.max(1e-6, (Math.abs(sc.x) + Math.abs(sc.y) + Math.abs(sc.z)) / 3);
}

function dabAt(view: Viewport, cx: number, cy: number) {
  const s = st!;
  const hit = view.pickSurface(cx, cy, s.o.id);
  if (!hit) return;
  const c = hit.point.clone().applyMatrix4(s.inv);
  const r = localRadius(view, s, hit.point);
  const centres: [THREE.Vector3, number][] = [[c, 1]];
  if (brush.symX && Math.abs(c.x) > r * 0.05) centres.push([new THREE.Vector3(-c.x, c.y, c.z), -1]);
  const touched = new Set<number>();
  for (const [p, mx] of centres) dab(s, p, r, mx, touched);
  if (touched.size) patch(s, touched);
  s.dabs++;
  // dynamic topology: finer edges where the brush went, then the drawn mesh and the tables again
  if (s.kind === "sculpt" && dynOn(s.o) && brush.tool !== "grab") {
    const detail = (r * brush.detail) / Math.max(1, brush.radius);
    let any = false;
    for (const [p] of centres) any = dyntopo(s.m, p, r, detail) || any;
    if (any) {
      s.topo = true;
      remake(s.geo, s.m, s.o.smooth ?? 0);
      const tb = tables(s.m);
      Object.assign(s, { cStart: tb.cStart, cList: tb.cList, fStart: tb.fStart, fList: tb.fList, P: Float32Array.from(s.m.v), nStart: undefined, nList: undefined });
    }
  }
}

/** Vertices inside the brush, with their falloff. */
function inside(s: Stroke, c: THREE.Vector3, r: number): { i: number; f: number }[] {
  const P = s.P;
  const out: { i: number; f: number }[] = [];
  const r2 = r * r;
  for (let i = 0, n = P.length / 3; i < n; i++) {
    const dx = P[i * 3] - c.x;
    if (dx > r || dx < -r) continue;
    const dy = P[i * 3 + 1] - c.y,
      dz = P[i * 3 + 2] - c.z;
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 < r2) out.push({ i, f: fall(Math.sqrt(d2), r) });
  }
  return out;
}

/** A vertex's normal from its polygons (object space, from the current positions). */
function vnormal(s: Stroke, v: number, out: THREE.Vector3) {
  out.set(0, 0, 0);
  const P = s.P;
  for (let k = s.fStart[v]; k < s.fStart[v + 1]; k++) {
    const f = s.m.f[s.fList[k]];
    // Newell's normal of the polygon
    let nx = 0,
      ny = 0,
      nz = 0;
    for (let i = 0; i < f.length; i++) {
      const a = f[i] * 3,
        b = f[(i + 1) % f.length] * 3;
      nx += (P[a + 1] - P[b + 1]) * (P[a + 2] + P[b + 2]);
      ny += (P[a + 2] - P[b + 2]) * (P[a] + P[b]);
      nz += (P[a] - P[b]) * (P[a + 1] + P[b + 1]);
    }
    out.x += nx;
    out.y += ny;
    out.z += nz;
  }
  return out.normalize();
}

function dab(s: Stroke, c: THREE.Vector3, r: number, mx: number, touched: Set<number>) {
  const list = inside(s, c, r);
  if (!list.length) return;
  const P = s.P;
  const k = brush.strength;
  if (s.kind === "weight") return weightDab(s, list, touched);
  const tool: SculptTool = s.soften ? "smooth" : brush.tool;
  const sign = s.invert ? -1 : 1;
  // the area's plane: average normal and centre of the vertices under the brush
  const N = new THREE.Vector3(),
    A = new THREE.Vector3(),
    tmp = new THREE.Vector3();
  let wsum = 0;
  for (const { i, f } of list) {
    N.addScaledVector(vnormal(s, i, tmp), f);
    A.add(tmp.set(P[i * 3], P[i * 3 + 1], P[i * 3 + 2]).multiplyScalar(f));
    wsum += f;
  }
  if (N.lengthSq() < 1e-12) N.set(0, mx, 0);
  N.normalize();
  A.multiplyScalar(1 / Math.max(1e-9, wsum));
  if (tool === "smooth") neighbours(s);
  const moves: [number, number, number, number][] = [];
  for (const { i, f } of list) {
    const x = P[i * 3],
      y = P[i * 3 + 1],
      z = P[i * 3 + 2];
    let dx = 0,
      dy = 0,
      dz = 0;
    if (tool === "draw" || tool === "crease") {
      const a = r * 0.1 * k * f * sign * (tool === "crease" ? f : 1);
      dx = N.x * a;
      dy = N.y * a;
      dz = N.z * a;
      if (tool === "crease") {
        // and pull in towards the stroke's line
        const p = 0.12 * k * f;
        dx += (c.x - x) * p;
        dy += (c.y - y) * p;
        dz += (c.z - z) * p;
      }
    } else if (tool === "inflate") {
      vnormal(s, i, tmp);
      const a = r * 0.08 * k * f * sign;
      dx = tmp.x * a;
      dy = tmp.y * a;
      dz = tmp.z * a;
    } else if (tool === "clay" || tool === "flatten") {
      // clay builds up to a plane a little above the surface; flatten pulls to the surface's own plane
      const off = tool === "clay" ? r * 0.12 * k * sign : 0;
      const d = (x - A.x) * N.x + (y - A.y) * N.y + (z - A.z) * N.z - off;
      if (tool === "clay" && d * sign > 0) continue;
      const a = -d * f * Math.min(1, k * (tool === "clay" ? 0.6 : 0.5));
      dx = N.x * a;
      dy = N.y * a;
      dz = N.z * a;
    } else if (tool === "pinch") {
      const p = 0.15 * k * f * sign;
      let ox = c.x - x,
        oy = c.y - y,
        oz = c.z - z;
      const along = ox * N.x + oy * N.y + oz * N.z;
      ox -= N.x * along;
      oy -= N.y * along;
      oz -= N.z * along;
      dx = ox * p;
      dy = oy * p;
      dz = oz * p;
    } else if (tool === "smooth") {
      let ax = 0,
        ay = 0,
        az = 0;
      const a0 = s.nStart![i],
        a1 = s.nStart![i + 1];
      if (a1 === a0) continue;
      for (let q = a0; q < a1; q++) {
        const j = s.nList![q] * 3;
        ax += P[j];
        ay += P[j + 1];
        az += P[j + 2];
      }
      const cnt = a1 - a0;
      const t = Math.min(1, f * Math.max(0.15, k) * 0.9);
      dx = (ax / cnt - x) * t;
      dy = (ay / cnt - y) * t;
      dz = (az / cnt - z) * t;
    }
    moves.push([i, dx, dy, dz]);
  }
  for (const [i, dx, dy, dz] of moves) {
    P[i * 3] += dx;
    P[i * 3 + 1] += dy;
    P[i * 3 + 2] += dz;
    s.m.v[i * 3] = P[i * 3];
    s.m.v[i * 3 + 1] = P[i * 3 + 1];
    s.m.v[i * 3 + 2] = P[i * 3 + 2];
    touched.add(i);
  }
}

function weightDab(s: Stroke, list: { i: number; f: number }[], touched: Set<number>) {
  if (!s.bone) return;
  const w = s.m.w![s.bone];
  const k = brush.strength;
  const tool: WeightTool = s.soften ? "smooth" : s.invert && brush.wtool === "add" ? "sub" : s.invert && brush.wtool === "sub" ? "add" : brush.wtool;
  if (tool === "smooth") neighbours(s);
  const next: [number, number][] = [];
  for (const { i, f } of list) {
    const cur = w[i] ?? 0;
    const t = Math.min(1, f * k);
    let v = cur;
    if (tool === "add") v = cur + (brush.value - cur) * t * 0.5;
    else if (tool === "sub") v = cur - cur * t * 0.5;
    else if (tool === "set") v = cur + (brush.value - cur) * t;
    else {
      let a = 0;
      const a0 = s.nStart![i],
        a1 = s.nStart![i + 1];
      for (let q = a0; q < a1; q++) a += w[s.nList![q]] ?? 0;
      if (a1 > a0) v = cur + (a / (a1 - a0) - cur) * t;
    }
    next.push([i, Math.max(0, Math.min(1, Math.round(v * 1000) / 1000))]);
  }
  for (const [i, v] of next) {
    w[i] = v;
    touched.add(i);
  }
}

// ------------------------------------------------------------ grab

function beginGrab(view: Viewport, cx: number, cy: number) {
  const s = st!;
  const hit = view.pickSurface(cx, cy, s.o.id)!;
  const c = hit.point.clone().applyMatrix4(s.inv);
  const r = localRadius(view, s, hit.point);
  const caught: { i: number; w: number; p: [number, number, number] }[] = [];
  const add = (cc: THREE.Vector3) => {
    for (const { i, f } of inside(s, cc, r)) caught.push({ i, w: f * Math.min(1, brush.strength * 1.6), p: [s.P[i * 3], s.P[i * 3 + 1], s.P[i * 3 + 2]] });
  };
  add(c);
  const mirror = brush.symX && Math.abs(c.x) > r * 0.05;
  const n0 = caught.length;
  if (mirror) add(new THREE.Vector3(-c.x, c.y, c.z));
  s.grab = caught.map((g, k) => ({ ...g, w: k >= n0 ? -g.w : g.w }));
  s.grab0 = hit.point.clone();
  s.grabAt = hit.point.clone();
}

function moveGrab(view: Viewport, cx: number, cy: number) {
  const s = st!;
  const p = view.viewPlanePoint(cx, cy, s.grab0!);
  if (!p) return;
  // the move in object space
  const a = s.grab0!.clone().applyMatrix4(s.inv),
    b = p.clone().applyMatrix4(s.inv);
  const d = b.sub(a);
  const touched = new Set<number>();
  for (const g of s.grab!) {
    const w = Math.abs(g.w);
    const mx = g.w < 0 ? -1 : 1;
    s.P[g.i * 3] = g.p[0] + d.x * w * mx;
    s.P[g.i * 3 + 1] = g.p[1] + d.y * w;
    s.P[g.i * 3 + 2] = g.p[2] + d.z * w;
    s.m.v[g.i * 3] = s.P[g.i * 3];
    s.m.v[g.i * 3 + 1] = s.P[g.i * 3 + 1];
    s.m.v[g.i * 3 + 2] = s.P[g.i * 3 + 2];
    touched.add(g.i);
  }
  patch(s, touched);
  s.dabs++;
}

// ------------------------------------------------------------ updating the drawn geometry

function patch(s: Stroke, touched: Set<number>) {
  const geo = s.geo;
  if (s.kind === "weight") {
    const col = geo.getAttribute("color") as THREE.BufferAttribute | undefined;
    if (!col || !s.bone) return;
    const w = s.m.w![s.bone];
    for (const v of touched) {
      const c = weightColor(w[v] ?? 0);
      for (let k = s.cStart[v]; k < s.cStart[v + 1]; k++) col.setXYZ(s.cList[k], c[0], c[1], c[2]);
    }
    col.needsUpdate = true;
    return;
  }
  const pos = geo.getAttribute("position") as THREE.BufferAttribute;
  const nrm = geo.getAttribute("normal") as THREE.BufferAttribute;
  const P = s.P;
  for (const v of touched) for (let k = s.cStart[v]; k < s.cStart[v + 1]; k++) pos.setXYZ(s.cList[k], P[v * 3], P[v * 3 + 1], P[v * 3 + 2]);
  // normals of everything the moved vertices touch
  const faces = new Set<number>();
  for (const v of touched) for (let k = s.fStart[v]; k < s.fStart[v + 1]; k++) faces.add(s.fList[k]);
  const tmp = new THREE.Vector3();
  if (s.smooth) {
    const verts = new Set<number>();
    for (const fi of faces) for (const v of s.m.f[fi]) verts.add(v);
    for (const v of verts) {
      vnormal(s, v, tmp);
      for (let k = s.cStart[v]; k < s.cStart[v + 1]; k++) nrm.setXYZ(s.cList[k], tmp.x, tmp.y, tmp.z);
    }
  } else {
    // flat: each polygon's corners share its normal; corners are found through the vertices
    const fn = new Map<number, THREE.Vector3>();
    for (const fi of faces) {
      const f = s.m.f[fi];
      let nx = 0,
        ny = 0,
        nz = 0;
      for (let i = 0; i < f.length; i++) {
        const a = f[i] * 3,
          b = f[(i + 1) % f.length] * 3;
        nx += (P[a + 1] - P[b + 1]) * (P[a + 2] + P[b + 2]);
        ny += (P[a + 2] - P[b + 2]) * (P[a] + P[b]);
        nz += (P[a] - P[b]) * (P[a + 1] + P[b + 1]);
      }
      fn.set(fi, new THREE.Vector3(nx, ny, nz).normalize());
    }
    const faceOf = s.geo.userData.face as Int32Array | undefined;
    if (faceOf)
      for (const fi of faces) {
        const n = fn.get(fi)!;
        for (const v of s.m.f[fi])
          for (let k = s.cStart[v]; k < s.cStart[v + 1]; k++) {
            const c = s.cList[k];
            if (faceOf[Math.floor(c / 3)] === fi) nrm.setXYZ(c, n.x, n.y, n.z);
          }
      }
  }
  pos.needsUpdate = true;
  nrm.needsUpdate = true;
  // keep the ray tests right for the next dab
  geo.boundsTree?.refit();
}

/** Grows or shrinks the brush (F drag), or changes its strength (Shift+F drag). */
export function setRadius(px: number) {
  brush.radius = Math.max(4, Math.min(600, Math.round(px)));
}
