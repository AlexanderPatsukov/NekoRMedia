// 3D space of the Graphics tab, as in After Effects: a 3D layer is a flat picture placed in space (x right, y down,
// z away from the viewer), seen through the topmost camera layer (or a default one that shows depth 0 exactly as
// the composition), and lit by the light layers. Plain arithmetic only: the drawing is in plane3d.ts.
//
// Matrices are 4×4, column-major (m[col * 4 + row]); a layer's takes its own pixels (z = 0) into the composition's
// space.
import { layerOn, localMatrix, propValue, xfAt, layerLocal, defaultZoom, isSpace, type Comp, type Layer, type M2 } from "./model";

export type V3 = [number, number, number];
export type M4 = number[];

export const I4 = (): M4 => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/** a ∘ b: b first, then a */
export function mul4(a: M4, b: M4): M4 {
  const o = new Array<number>(16);
  for (let c = 0; c < 4; c++)
    for (let r = 0; r < 4; r++) o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
  return o;
}
export const pt = (m: M4, x: number, y: number, z: number): V3 => [m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]];
export const dir = (m: M4, x: number, y: number, z: number): V3 => [m[0] * x + m[4] * y + m[8] * z, m[1] * x + m[5] * y + m[9] * z, m[2] * x + m[6] * y + m[10] * z];

export const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const scl = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k];
export const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const len = (a: V3) => Math.hypot(a[0], a[1], a[2]);
export const norm = (a: V3): V3 => {
  const n = len(a);
  return n > 1e-12 ? [a[0] / n, a[1] / n, a[2] / n] : [0, 0, 0];
};

export const translate = (x: number, y: number, z: number): M4 => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];
export const scale4 = (x: number, y: number, z: number): M4 => [x, 0, 0, 0, 0, y, 0, 0, 0, 0, z, 0, 0, 0, 0, 1];
const rad = (d: number) => (d * Math.PI) / 180;
/** Z turns the way 2D rotation does (clockwise on screen, y being down). */
export function rotZ(deg: number): M4 {
  const c = Math.cos(rad(deg)),
    s = Math.sin(rad(deg));
  return [c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}
export function rotX(deg: number): M4 {
  const c = Math.cos(rad(deg)),
    s = Math.sin(rad(deg));
  return [1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, 0, 0, 0, 1];
}
export function rotY(deg: number): M4 {
  const c = Math.cos(rad(deg)),
    s = Math.sin(rad(deg));
  return [c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1];
}
/** Orientation (x, y, z degrees) then the X, Y and Z rotations, as After Effects applies them. */
export const turn = (o: number[], rx: number, ry: number, rz: number): M4 =>
  [rotX(o[0] ?? 0), rotY(o[1] ?? 0), rotZ(o[2] ?? 0), rotX(rx), rotY(ry), rotZ(rz)].reduce(mul4);

/** A 2D matrix as a 4×4 one (z passes through). */
export const embed = (m: M2): M4 => [m.a, m.b, 0, 0, m.c, m.d, 0, 0, 0, 0, 1, 0, m.e, m.f, 0, 1];

export function inv4(m: M4): M4 | null {
  const [a00, a01, a02, a03, a10, a11, a12, a13, a20, a21, a22, a23, a30, a31, a32, a33] = m;
  const b00 = a00 * a11 - a01 * a10,
    b01 = a00 * a12 - a02 * a10,
    b02 = a00 * a13 - a03 * a10,
    b03 = a01 * a12 - a02 * a11,
    b04 = a01 * a13 - a03 * a11,
    b05 = a02 * a13 - a03 * a12,
    b06 = a20 * a31 - a21 * a30,
    b07 = a20 * a32 - a22 * a30,
    b08 = a20 * a33 - a23 * a30,
    b09 = a21 * a32 - a22 * a31,
    b10 = a21 * a33 - a23 * a31,
    b11 = a22 * a33 - a23 * a32;
  const det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (Math.abs(det) < 1e-18) return null;
  const k = 1 / det;
  return [
    (a11 * b11 - a12 * b10 + a13 * b09) * k,
    (a02 * b10 - a01 * b11 - a03 * b09) * k,
    (a31 * b05 - a32 * b04 + a33 * b03) * k,
    (a22 * b04 - a21 * b05 - a23 * b03) * k,
    (a12 * b08 - a10 * b11 - a13 * b07) * k,
    (a00 * b11 - a02 * b08 + a03 * b07) * k,
    (a32 * b02 - a30 * b05 - a33 * b01) * k,
    (a20 * b05 - a22 * b02 + a23 * b01) * k,
    (a10 * b10 - a11 * b08 + a13 * b06) * k,
    (a01 * b08 - a00 * b10 - a03 * b06) * k,
    (a30 * b04 - a31 * b02 + a33 * b00) * k,
    (a21 * b02 - a20 * b04 - a23 * b00) * k,
    (a11 * b07 - a10 * b09 - a12 * b06) * k,
    (a00 * b09 - a01 * b07 + a02 * b06) * k,
    (a31 * b01 - a30 * b03 - a32 * b00) * k,
    (a20 * b03 - a21 * b01 + a22 * b00) * k,
  ];
}

/** The turn that looks from `from` toward `to`: columns right, down, forward (y being down). */
export function lookAt(from: V3, to: V3): M4 {
  const f = norm(sub(to, from));
  if (len(f) < 0.5) return I4();
  let r = norm(cross([0, 1, 0], f));
  // straight up or down: any right will do
  if (len(r) < 0.5) r = [1, 0, 0];
  const d = cross(f, r);
  return [r[0], r[1], r[2], 0, d[0], d[1], d[2], 0, f[0], f[1], f[2], 0, 0, 0, 0, 1];
}

/** Breaks a turn back into x, y, z degrees for `turn(o, 0, 0, 0)` (orientation). */
export function eulerOf(m: M4): V3 {
  const R = (r: number, c: number) => m[c * 4 + r];
  const sb = Math.max(-1, Math.min(1, R(0, 2)));
  const b = Math.asin(sb);
  let a: number, c: number;
  if (Math.abs(sb) < 0.99999) {
    a = Math.atan2(-R(1, 2), R(2, 2));
    c = Math.atan2(-R(0, 1), R(0, 0));
  } else {
    a = Math.atan2(R(2, 1), R(1, 1));
    c = 0;
  }
  const deg = (x: number) => (x * 180) / Math.PI;
  return [deg(a), deg(b), deg(c)];
}

// ------------------------------------------------------------ layers in space

export type NatOf = (l: Layer) => [number, number];

/** A layer's own matrix (to its parent's space) at composition time `t`. */
export function local4(c: Comp, l: Layer, t: number, nat: [number, number]): M4 {
  const x = xfAt(l, t, nat, c);
  if (l.kind === "camera") {
    const p = x.position as V3;
    const look = l.oneNode ? I4() : lookAt(p, x.poi as V3);
    return mul4(translate(p[0], p[1], p[2]), mul4(look, turn(x.orientation, x.rotX, x.rotY, x.rotation)));
  }
  if (l.kind === "light") return translate(x.position[0], x.position[1], x.position[2] ?? 0);
  if (!l.threeD) return embed(localMatrix(x.anchor, x.position, x.scale, x.rotation));
  const [px, py, pz] = x.position,
    [ax, ay, az] = x.anchor,
    [sx, sy, sz] = x.scale;
  return [translate(px, py, pz ?? 0), turn(x.orientation, x.rotX, x.rotY, x.rotation), scale4(sx / 100, (sy ?? sx) / 100, (sz ?? 100) / 100), translate(-ax, -ay, -(az ?? 0))].reduce(mul4);
}

/** A layer's matrix to the composition's space, through its parents. */
export function world4(c: Comp, l: Layer, t: number, natOf: NatOf, seen: string[] = []): M4 {
  let m = local4(c, l, t, natOf(l));
  const p = l.parent && !seen.includes(l.id) ? c.layers.find((q) => q.id === l.parent) : undefined;
  if (p) m = mul4(world4(c, p, t, natOf, [...seen, l.id]), m);
  return m;
}
/** The parent's matrix (the space a layer's position is in). */
export function parent4(c: Comp, l: Layer, t: number, natOf: NatOf): M4 {
  const p = l.parent ? c.layers.find((q) => q.id === l.parent) : undefined;
  return p ? world4(c, p, t, natOf, [l.id]) : I4();
}

// ------------------------------------------------------------ the camera

export interface Cam {
  pos: V3;
  /** columns: right, down, forward */
  R: [V3, V3, V3];
  /** px from the eye to the picture plane */
  zoom: number;
  W: number;
  H: number;
  /** depth of field: focus distance and aperture px, blur level (1 = 100%) */
  dof: { focus: number; aperture: number; level: number } | null;
  /** the camera layer seen through (none: the default camera) */
  layer: Layer | null;
}

const x3v = (c: Comp, l: Layer, t: number, key: string, def: number[]) => propValue(l.x3?.[key], layerLocal(l, t), def, c, l, `x3:${key}`);

/** The camera the composition is seen through at `t`: the topmost camera layer there, or the default one. */
export function cameraAt(c: Comp, t: number, natOf: NatOf): Cam {
  const W = c.width,
    H = c.height;
  const l = c.layers.find((q) => q.kind === "camera" && !q.hidden && layerOn(q, t));
  const z0 = defaultZoom(c);
  if (!l) return { pos: [W / 2, H / 2, -z0], R: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], zoom: z0, W, H, dof: null, layer: null };
  const m = world4(c, l, t, natOf);
  const zoom = Math.max(1, x3v(c, l, t, "zoom", [z0])[0]);
  const dof = l.dof ? { focus: Math.max(1, x3v(c, l, t, "focus", [zoom])[0]), aperture: Math.max(0, x3v(c, l, t, "aperture", [25.3])[0]), level: Math.max(0, x3v(c, l, t, "blurLevel", [100])[0] / 100) } : null;
  return { pos: pt(m, 0, 0, 0), R: [norm(dir(m, 1, 0, 0)), norm(dir(m, 0, 1, 0)), norm(dir(m, 0, 0, 1))], zoom, W, H, dof, layer: l };
}

/** A point in space seen by the camera: composition pixels and depth (null behind the eye). */
export function project(cam: Cam, p: V3): V3 | null {
  const d = sub(p, cam.pos);
  const x = dot(d, cam.R[0]),
    y = dot(d, cam.R[1]),
    z = dot(d, cam.R[2]);
  if (z <= 1e-6) return null;
  return [cam.W / 2 + (cam.zoom * x) / z, cam.H / 2 + (cam.zoom * y) / z, z];
}
/** How far in front of the camera a point is. */
export const depthOf = (cam: Cam, p: V3) => dot(sub(p, cam.pos), cam.R[2]);

/** The ray from the camera through a composition pixel. */
export function ray(cam: Cam, sx: number, sy: number): V3 {
  const [r, d, f] = cam.R;
  const a = sx - cam.W / 2,
    b = sy - cam.H / 2;
  return [r[0] * a + d[0] * b + f[0] * cam.zoom, r[1] * a + d[1] * b + f[1] * cam.zoom, r[2] * a + d[2] * b + f[2] * cam.zoom];
}

// ------------------------------------------------------------ planes

/** A layer's picture in space: the corner of its rectangle (layer pixels `rect`) and its two edges. */
export interface Plane {
  O: V3;
  U: V3;
  V: V3;
  /** the layer pixels it covers: x, y, w, h */
  rect: [number, number, number, number];
}

export function planeOf(c: Comp, l: Layer, t: number, natOf: NatOf, rect: [number, number, number, number]): Plane {
  const m = world4(c, l, t, natOf);
  const [x, y, w, h] = rect;
  const O = pt(m, x, y, 0);
  return { O, U: sub(pt(m, x + w, y, 0), O), V: sub(pt(m, x, y + h, 0), O), rect };
}

/** Where on a plane (fractions of its edges) a point of space lies, the point being on it. */
export function planeUV(pl: Plane, p: V3): [number, number] {
  const d = sub(p, pl.O);
  const uu = dot(pl.U, pl.U),
    uv = dot(pl.U, pl.V),
    vv = dot(pl.V, pl.V);
  const du = dot(d, pl.U),
    dv = dot(d, pl.V);
  const det = uu * vv - uv * uv;
  if (Math.abs(det) < 1e-12) return [NaN, NaN];
  return [(du * vv - dv * uv) / det, (dv * uu - du * uv) / det];
}

/** The layer pixel under a composition pixel (null: the plane is not seen there). */
export function unproject(cam: Cam, pl: Plane, sx: number, sy: number): [number, number] | null {
  const r = ray(cam, sx, sy);
  const n = cross(pl.U, pl.V);
  const den = dot(r, n);
  if (Math.abs(den) < 1e-12) return null;
  const k = dot(sub(pl.O, cam.pos), n) / den;
  if (k <= 0) return null;
  const [a, b] = planeUV(pl, add(cam.pos, scl(r, k)));
  return [pl.rect[0] + a * pl.rect[2], pl.rect[1] + b * pl.rect[3]];
}

/** The plane's four corners on screen (null where one is behind the camera). */
export function corners(cam: Cam, pl: Plane): ([number, number] | null)[] {
  return [pl.O, add(pl.O, pl.U), add(add(pl.O, pl.U), pl.V), add(pl.O, pl.V)].map((p) => {
    const q = project(cam, p);
    return q ? [q[0], q[1]] : null;
  });
}

/**
 * A 2D matrix that matches how a layer is seen near its anchor point (the projection's slope there): for the
 * viewer's handles, picking and expressions, which work in 2D.
 */
export function flatMatrix(c: Comp, l: Layer, t: number, natOf: NatOf): M2 {
  const nat = natOf(l);
  const cam = cameraAt(c, t, natOf);
  const m = world4(c, l, t, natOf);
  const x = xfAt(l, t, nat, c);
  const ax = x.anchor[0],
    ay = x.anchor[1];
  const step = Math.max(1, Math.max(nat[0], nat[1]) / 100);
  const s0 = project(cam, pt(m, ax, ay, 0)),
    sx = project(cam, pt(m, ax + step, ay, 0)),
    sy = project(cam, pt(m, ax, ay + step, 0));
  if (!s0 || !sx || !sy) return { a: 1e-6, b: 0, c: 0, d: 1e-6, e: -1e6, f: -1e6 };
  const a = (sx[0] - s0[0]) / step,
    b = (sx[1] - s0[1]) / step,
    cc = (sy[0] - s0[0]) / step,
    d = (sy[1] - s0[1]) / step;
  return { a, b, c: cc, d, e: s0[0] - a * ax - cc * ay, f: s0[1] - b * ax - d * ay };
}

/** How many composition pixels a layer pixel takes at most on screen (for the resolution it is drawn at). */
export function screenScale(cam: Cam, pl: Plane): number {
  const cs = corners(cam, pl);
  if (cs.some((q) => !q)) return 1;
  const p = cs as [number, number][];
  const e = (i: number, j: number) => Math.hypot(p[j][0] - p[i][0], p[j][1] - p[i][1]);
  return Math.max(e(0, 1) / Math.max(1e-6, pl.rect[2]), e(3, 2) / Math.max(1e-6, pl.rect[2]), e(0, 3) / Math.max(1e-6, pl.rect[3]), e(1, 2) / Math.max(1e-6, pl.rect[3]));
}

/** A drag of (dx, dy) composition pixels as a move of a point of space at `p`, in the parent's space of `l`. */
export function screenMove(c: Comp, l: Layer, t: number, natOf: NatOf, p: V3, dx: number, dy: number): V3 {
  const cam = cameraAt(c, t, natOf);
  const z = Math.max(1, depthOf(cam, p));
  const k = z / cam.zoom;
  const w = add(scl(cam.R[0], dx * k), scl(cam.R[1], dy * k));
  const inv = inv4(parent4(c, l, t, natOf));
  return inv ? dir(inv, w[0], w[1], w[2]) : w;
}

// ------------------------------------------------------------ lights

export interface Light {
  type: 0 | 1 | 2;
  pos: V3;
  /** where it shines (parallel and spot) */
  dir: V3;
  /** colour × intensity, 0..1 a channel at 100% */
  col: V3;
  /** spot: cosines of the cone's outer and inner half angles */
  cone: [number, number];
  /** 0 none, 1 smooth, 2 inverse square; radius; falloff distance */
  fall: [number, number, number];
  shadows: boolean;
  /** 0..1 */
  dark: number;
  /** px */
  diffusion: number;
}

/** The lights at `t`: ambient light summed, the others one by one. `any`: the composition has a light on. */
export function lightsAt(c: Comp, t: number, natOf: NatOf): { any: boolean; ambient: V3; list: Light[] } {
  const out = { any: false, ambient: [0, 0, 0] as V3, list: [] as Light[] };
  for (const l of c.layers) {
    if (l.kind !== "light" || l.hidden || !layerOn(l, t)) continue;
    const o = l.light ?? { type: "point", falloff: "none", shadows: false };
    out.any = true;
    const v = (key: string, def: number[]) => x3v(c, l, t, key, def);
    const k = v("intensity", [100])[0] / 100;
    const cc = v("color", [255, 255, 255]);
    const col: V3 = [(cc[0] / 255) * k, (cc[1] / 255) * k, (cc[2] / 255) * k];
    if (o.type === "ambient") {
      out.ambient = add(out.ambient, col);
      continue;
    }
    const m = world4(c, l, t, natOf);
    const pos = pt(m, 0, 0, 0);
    const x = xfAt(l, t, natOf(l), c);
    const pm = parent4(c, l, t, natOf);
    const poi = pt(pm, x.poi[0], x.poi[1], x.poi[2] ?? 0);
    const half = Math.max(0.01, Math.min(89.99, v("cone", [90])[0] / 2));
    const feather = Math.max(0, Math.min(100, v("coneFeather", [50])[0])) / 100;
    const outer = Math.cos(rad(half)),
      inner = Math.cos(rad(half * (1 - feather)));
    out.list.push({
      type: o.type === "parallel" ? 0 : o.type === "spot" ? 1 : 2,
      pos,
      dir: norm(sub(poi, pos)),
      col,
      cone: [outer, Math.max(outer + 1e-4, inner)],
      fall: [o.type === "parallel" || o.falloff === "none" ? 0 : o.falloff === "smooth" ? 1 : 2, Math.max(0, v("radius", [500])[0]), Math.max(0, v("falloffDist", [500])[0])],
      shadows: o.shadows,
      dark: Math.max(0, Math.min(100, v("shadowDark", [100])[0])) / 100,
      diffusion: Math.max(0, v("shadowDiff", [0])[0]),
    });
  }
  return out;
}

/** A 3D layer's material (After Effects' defaults until changed). */
export function materialOf(c: Comp, l: Layer, t: number) {
  const v = (key: string, def: number) => x3v(c, l, t, key, [def])[0] / 100;
  return { ambient: v("ambient", 100), diffuse: v("diffuse", 50), specular: v("specular", 50), shininess: 2 + Math.max(0, v("shininess", 5)) * 200, metal: Math.max(0, Math.min(1, v("metal", 100))) };
}

/**
 * Depth of field as a blur for a whole layer: the circle of confusion at its middle, composition pixels (half of it
 * is the blur's standard deviation).
 */
export function cocAt(cam: Cam, p: V3): number {
  if (!cam.dof) return 0;
  const z = depthOf(cam, p);
  if (z <= 1) return 0;
  return (cam.dof.level * cam.dof.aperture * Math.abs(z - cam.dof.focus)) / z;
}

/** Whether a layer is part of 3D space at all (for the viewer and the panels). */
export { isSpace };
