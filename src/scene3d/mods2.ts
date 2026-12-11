// More modifiers: bevel by angle, screw (a profile swept round an axis), skin (a smooth hull round the edges),
// wireframe (a strut along each edge), weld, smooth, hook (vertices pulled along by another object), wave and cast.
import * as THREE from "three";
import { isoSurface } from "./meta";
import { bevelEdges, clone, edgeFaces, edges, ekey, faceNormal, mergeByDistance, vcount, type MeshData, type V3 } from "./mesh";
import type { Modifier, Obj3, Scene3 } from "./model";
import { objWorld } from "./cons";

type M<T extends Modifier["type"]> = Extract<Modifier, { type: T }>;
const P = (m: MeshData, i: number) => new THREE.Vector3(m.v[i * 3], m.v[i * 3 + 1], m.v[i * 3 + 2]);

// ------------------------------------------------------------ bevel

/** Chamfers the edges where the surface bends more than `angle` degrees (0: every edge between two polygons). */
export function bevelMod(m: MeshData, md: M<"bevel">): MeshData {
  if (!m.f.length || md.width <= 0) return m;
  const ef = edgeFaces(m);
  const pick = new Set<number>();
  const cos = Math.cos((Math.max(0, md.angle) * Math.PI) / 180);
  for (const [k, fs] of ef) {
    if (fs.length !== 2) continue;
    const a = faceNormal(m, m.f[fs[0]]),
      b = faceNormal(m, m.f[fs[1]]);
    if (md.angle <= 0 || a[0] * b[0] + a[1] * b[1] + a[2] * b[2] < cos - 1e-6) pick.add(k);
  }
  if (!pick.size) return m;
  const out = clone(m);
  bevelEdges(out, new Set(), md.width, pick);
  return out;
}

// ------------------------------------------------------------ screw

/**
 * Sweeps the edges round an axis through the origin: `steps` copies over `angle` degrees, rising `height` along
 * the axis over the sweep. A full turn without rise closes on itself; points on the axis are shared.
 */
export function screwMod(m: MeshData, md: M<"screw">): MeshData {
  const es = edges(m);
  const n = vcount(m);
  if (!es.length || !n) return m;
  const steps = Math.max(1, Math.min(512, Math.round(md.steps)));
  const full = Math.abs(Math.abs(md.angle) - 360) < 1e-6 && Math.abs(md.height) < 1e-9;
  const rings = full ? steps : steps + 1;
  const axis = new THREE.Vector3(md.axis === 0 ? 1 : 0, md.axis === 1 ? 1 : 0, md.axis === 2 ? 1 : 0);
  const v: number[] = [];
  const q = new THREE.Quaternion();
  const p = new THREE.Vector3();
  for (let r = 0; r < rings; r++) {
    const t = r / steps;
    q.setFromAxisAngle(axis, (md.angle * Math.PI * t) / 180);
    for (let i = 0; i < n; i++) {
      p.set(m.v[i * 3], m.v[i * 3 + 1], m.v[i * 3 + 2]).applyQuaternion(q).addScaledVector(axis, md.height * t);
      v.push(p.x, p.y, p.z);
    }
  }
  const f: number[][] = [];
  for (let r = 0; r < steps; r++) {
    const r1 = full ? (r + 1) % rings : r + 1;
    for (const [a, b] of es) f.push([r * n + a, r * n + b, r1 * n + b, r1 * n + a]);
  }
  const out: MeshData = { v, f };
  // points on the axis come round onto themselves
  mergeByDistance(out, 1e-6);
  out.f = out.f.map((fc) => fc.filter((x, i) => x !== fc[(i + 1) % fc.length])).filter((fc) => new Set(fc).size >= 3);
  return out;
}

// ------------------------------------------------------------ skin

/** A smooth hull round every edge (tubes `radius` thick, rounded where they meet), as a quad mesh. */
export function skinMod(m: MeshData, md: M<"skin">): MeshData {
  const es = edges(m);
  const n = vcount(m);
  if (!n) return m;
  const r = Math.max(1e-4, md.radius);
  const box = new THREE.Box3().setFromArray(m.v).expandByScalar(r * 1.6);
  const size = box.getSize(new THREE.Vector3());
  // cells: `detail` across the radius, at most about two million in all
  let h = r / Math.max(1, Math.min(8, md.detail));
  const cells = (size.x / h) * (size.y / h) * (size.z / h);
  if (cells > 2e6) h *= Math.cbrt(cells / 2e6);
  const nx = Math.ceil(size.x / h) + 1,
    ny = Math.ceil(size.y / h) + 1,
    nz = Math.ceil(size.z / h) + 1;
  const field = new Float32Array(nx * ny * nz).fill(-1e9);
  const segs: [THREE.Vector3, THREE.Vector3][] = es.length ? es.map(([a, b]) => [P(m, a), P(m, b)]) : Array.from({ length: n }, (_, i) => [P(m, i), P(m, i)]);
  const lim = Math.ceil((r * 1.5) / h);
  const ab = new THREE.Vector3(),
    ap = new THREE.Vector3(),
    x = new THREE.Vector3();
  for (const [a, b] of segs) {
    // the cells near this segment only
    const lo = a.clone().min(b).sub(box.min).divideScalar(h).floor().subScalar(lim);
    const hi = a.clone().max(b).sub(box.min).divideScalar(h).ceil().addScalar(lim);
    ab.subVectors(b, a);
    const L2 = ab.lengthSq();
    for (let k = Math.max(0, lo.z); k <= Math.min(nz - 1, hi.z); k++)
      for (let j = Math.max(0, lo.y); j <= Math.min(ny - 1, hi.y); j++)
        for (let i = Math.max(0, lo.x); i <= Math.min(nx - 1, hi.x); i++) {
          x.set(box.min.x + i * h, box.min.y + j * h, box.min.z + k * h);
          ap.subVectors(x, a);
          const t = L2 > 1e-20 ? Math.max(0, Math.min(1, ap.dot(ab) / L2)) : 0;
          const d = ap.addScaledVector(ab, -t).length();
          const id = i + nx * (j + ny * k);
          // a smooth union of the tubes (rounded where they meet)
          const s = r - d;
          const old = field[id];
          const kk = r * 0.25;
          const hh = Math.max(kk - Math.abs(s - old), 0) / kk;
          field[id] = Math.max(s, old) + hh * hh * kk * 0.25;
        }
  }
  return isoSurface(field, [nx, ny, nz], [box.min.x, box.min.y, box.min.z], h, 0);
}

// ------------------------------------------------------------ wireframe

/** A square strut `thick` wide along every edge, lying flat on the surface (loose edges stand up). */
export function wireframeMod(m: MeshData, md: M<"wireframe">): MeshData {
  const es = edges(m);
  if (!es.length) return m;
  const t = Math.max(1e-5, md.thick) / 2;
  const ef = edgeFaces(m);
  const v: number[] = [];
  const f: number[][] = [];
  const up = new THREE.Vector3(0, 1, 0);
  for (const [a, b] of es) {
    const A = P(m, a),
      B = P(m, b);
    const d = new THREE.Vector3().subVectors(B, A);
    const L = d.length();
    if (L < 1e-12) continue;
    d.divideScalar(L);
    // the surface's normal along the edge
    const nn = new THREE.Vector3();
    for (const fi of ef.get(ekey(a, b)) ?? []) nn.add(new THREE.Vector3(...faceNormal(m, m.f[fi])));
    if (nn.lengthSq() < 1e-12) nn.copy(Math.abs(d.dot(up)) < 0.9 ? up : new THREE.Vector3(1, 0, 0));
    nn.addScaledVector(d, -nn.dot(d)).normalize();
    const side = new THREE.Vector3().crossVectors(d, nn).normalize();
    // into the corners by half the width, so the struts meet
    const a0 = A.clone().addScaledVector(d, -t),
      b0 = B.clone().addScaledVector(d, t);
    const base = v.length / 3;
    for (const c of [a0, b0])
      for (const [sx, sy] of [[1, 1], [-1, 1], [-1, -1], [1, -1]]) {
        const p = c.clone().addScaledVector(side, sx * t).addScaledVector(nn, sy * t);
        v.push(p.x, p.y, p.z);
      }
    for (let k = 0; k < 4; k++) {
      const k1 = (k + 1) % 4;
      f.push([base + k, base + k1, base + 4 + k1, base + 4 + k]);
    }
    f.push([base + 3, base + 2, base + 1, base], [base + 4, base + 5, base + 6, base + 7]);
  }
  return { v, f };
}

// ------------------------------------------------------------ weld, smooth

export function weldMod(m: MeshData, md: M<"weld">): MeshData {
  const out = clone(m);
  if (!mergeByDistance(out, Math.max(1e-7, md.dist))) return m;
  return out;
}

/** Each vertex moves `factor` of the way to the middle of its neighbours, `repeat` times. */
export function smoothMod(m: MeshData, md: M<"smooth">): MeshData {
  const n = vcount(m);
  if (!n || !md.repeat || !md.factor) return m;
  const nb: number[][] = Array.from({ length: n }, () => []);
  for (const [a, b] of edges(m)) nb[a].push(b), nb[b].push(a);
  const out = clone(m);
  let cur = Float64Array.from(m.v);
  for (let it = 0; it < Math.min(200, Math.round(md.repeat)); it++) {
    const next = Float64Array.from(cur);
    for (let i = 0; i < n; i++) {
      const l = nb[i];
      if (!l.length) continue;
      for (let c = 0; c < 3; c++) {
        let s = 0;
        for (const j of l) s += cur[j * 3 + c];
        next[i * 3 + c] = cur[i * 3 + c] + (s / l.length - cur[i * 3 + c]) * md.factor;
      }
    }
    cur = next;
  }
  out.v = Array.from(cur);
  return out;
}

// ------------------------------------------------------------ hook

const local = (s: Scene3, o: Obj3, t: Obj3) => objWorld(s, o).invert().multiply(objWorld(s, t));

/** Takes the target where it is now as the hook's rest: from here on the vertices follow its moves. */
export function hookAssign(s: Scene3, o: Obj3, md: M<"hook">) {
  const t = s.objs.find((x) => x.id === md.target);
  md.inv = t ? local(s, o, t).invert().elements.slice() : undefined;
}

/**
 * The vertices (of the group, if one is set) moved along with the target since it was assigned; `radius` > 0 fades
 * the pull out with the distance from where the target was.
 */
export function hookMod(m: MeshData, md: M<"hook">, o: Obj3, s?: Scene3): MeshData {
  const t = s?.objs.find((x) => x.id === md.target);
  if (!t || !s || !md.inv) return m;
  const inv = new THREE.Matrix4().fromArray(md.inv);
  const H = local(s, o, t).multiply(inv);
  if (H.equals(new THREE.Matrix4())) return m;
  // where the target sat when assigned (in the object's space)
  const c0 = new THREE.Vector3().setFromMatrixPosition(inv.clone().invert());
  const w = md.group ? m.w?.[md.group] : undefined;
  const out = clone(m);
  const p = new THREE.Vector3(),
    q = new THREE.Vector3();
  for (let i = 0; i < vcount(m); i++) {
    let k = md.strength * (w ? w[i] ?? 0 : 1);
    p.set(m.v[i * 3], m.v[i * 3 + 1], m.v[i * 3 + 2]);
    if (md.radius > 0) {
      const d = p.distanceTo(c0) / md.radius;
      k *= d >= 1 ? 0 : 1 - d * d * (3 - 2 * d);
    }
    if (k <= 0) continue;
    q.copy(p).applyMatrix4(H);
    p.lerp(q, k);
    out.v[i * 3] = p.x;
    out.v[i * 3 + 1] = p.y;
    out.v[i * 3 + 2] = p.z;
  }
  return out;
}

// ------------------------------------------------------------ wave, cast

/** Ripples up and down (the object's Y): along X, or out from the middle in rings; they run with time (seconds). */
export function waveMod(m: MeshData, md: M<"wave">, time: number): MeshData {
  const n = vcount(m);
  if (!n || !md.height) return m;
  const out = clone(m);
  const w = Math.max(1e-4, md.width);
  for (let i = 0; i < n; i++) {
    const x = m.v[i * 3],
      z = m.v[i * 3 + 2];
    const d = md.radial ? Math.hypot(x, z) : x;
    out.v[i * 3 + 1] += md.height * Math.sin(2 * Math.PI * (d / w - md.speed * time));
  }
  return out;
}

/** Pulls the mesh towards a sphere, a cylinder (round the Y axis) or a cube round its middle. */
export function castMod(m: MeshData, md: M<"cast">): MeshData {
  const n = vcount(m);
  if (!n || !md.factor) return m;
  const box = new THREE.Box3().setFromArray(m.v);
  const c = box.getCenter(new THREE.Vector3());
  const d = new THREE.Vector3();
  // the shape's size: the mean reach of the points from the middle
  let R = 0;
  for (let i = 0; i < n; i++) {
    d.copy(P(m, i)).sub(c);
    if (md.shape === "cylinder") d.y = 0;
    R += md.shape === "cube" ? Math.max(Math.abs(d.x), Math.abs(d.y), Math.abs(d.z)) : d.length();
  }
  R /= n;
  const out = clone(m);
  for (let i = 0; i < n; i++) {
    d.copy(P(m, i)).sub(c);
    let tgt: V3;
    if (md.shape === "sphere") {
      const l = d.length();
      tgt = l > 1e-12 ? [c.x + (d.x * R) / l, c.y + (d.y * R) / l, c.z + (d.z * R) / l] : [c.x, c.y, c.z];
    } else if (md.shape === "cylinder") {
      const l = Math.hypot(d.x, d.z);
      tgt = l > 1e-12 ? [c.x + (d.x * R) / l, c.y + d.y, c.z + (d.z * R) / l] : [c.x, c.y + d.y, c.z];
    } else {
      const l = Math.max(Math.abs(d.x), Math.abs(d.y), Math.abs(d.z));
      tgt = l > 1e-12 ? [c.x + (d.x * R) / l, c.y + (d.y * R) / l, c.z + (d.z * R) / l] : [c.x, c.y, c.z];
    }
    for (let k = 0; k < 3; k++) out.v[i * 3 + k] = m.v[i * 3 + k] + (tgt[k] - m.v[i * 3 + k]) * md.factor;
  }
  return out;
}
