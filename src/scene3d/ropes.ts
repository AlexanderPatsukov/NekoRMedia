// Ropes and chains made of rigid bodies: links (short rods for a rope, rings turned a quarter from each other for a
// chain) held end to end by ball joints, between two places (held to the bodies there, or to the world) or hanging
// from one with a free end. The links and their joints go under an empty of their own.
import * as THREE from "three";
import { cylinder, torus, type V3 } from "./mesh";
import { defaultBody, defaultJoint, emptyObj, meshObj, uniqueName, type Obj3, type Scene3 } from "./model";

export interface RopeOpts {
  kind: "rope" | "chain";
  /** links (0: from the length and the thickness) */
  links: number;
  /** the rope's thickness, or the chain's wire, m */
  thick: number;
  /** the whole rope's mass, kg */
  mass: number;
  /** the joints break under this load, N (0: never) */
  loadAt: number;
  /** between two places: how much longer than the span it is (0.1: a tenth), hanging down in an arc */
  slack: number;
}

export const defaultRope = (kind: RopeOpts["kind"] = "rope"): RopeOpts => ({ kind, links: 0, thick: kind === "rope" ? 0.04 : 0.025, mass: kind === "rope" ? 0.5 : 2, loadAt: 0, slack: 0.1 });

/** An end of the rope: a place, and the object there (held to its body, if it has one; else to the world). */
export interface RopeEnd {
  at: V3;
  obj: Obj3 | null;
}

const DEG = 180 / Math.PI;

/** Makes the rope from `a` to `b` (or hanging straight down `len` metres from `a` with a free end). Returns the group. */
export function makeRope(s: Scene3, a: RopeEnd, b: RopeEnd | null, o: RopeOpts, len = 2): Obj3 {
  const A = new THREE.Vector3(...a.at);
  const B = b ? new THREE.Vector3(...b.at) : A.clone().add(new THREE.Vector3(0, -len, 0));
  const span = B.clone().sub(A);
  // the curve it lies along: the straight line, sagging down in a parabola as far as its slack needs
  const down = new THREE.Vector3(0, -1, 0);
  const side = down.clone().addScaledVector(span, -down.dot(span) / Math.max(1e-12, span.lengthSq()));
  if (side.lengthSq() < 1e-9) side.set(1, 0, 0);
  side.normalize();
  const K = 256;
  const curve = (sag: number) => Array.from({ length: K + 1 }, (_, i) => A.clone().addScaledVector(span, i / K).addScaledVector(side, sag * 4 * (i / K) * (1 - i / K)));
  const lengthOf = (pts: THREE.Vector3[]) => pts.reduce((acc, p, i) => (i ? acc + p.distanceTo(pts[i - 1]) : 0), 0);
  const want = span.length() * (1 + (b ? Math.max(0, o.slack) : 0));
  let lo = 0,
    hi = span.length() + 1;
  for (let it = 0; it < 40 && b && o.slack > 0; it++) {
    const mid = (lo + hi) / 2;
    if (lengthOf(curve(mid)) < want) lo = mid;
    else hi = mid;
  }
  const pts = curve(b && o.slack > 0 ? (lo + hi) / 2 : 0);
  const cum = pts.map(() => 0);
  for (let i = 1; i <= K; i++) cum[i] = cum[i - 1] + pts[i].distanceTo(pts[i - 1]);
  const L = Math.max(1e-3, cum[K]);
  /** the point `u` metres along the curve */
  const along = (u: number) => {
    let i = 1;
    while (i < K && cum[i] < u) i++;
    const k = (u - cum[i - 1]) / Math.max(1e-12, cum[i] - cum[i - 1]);
    return pts[i - 1].clone().lerp(pts[i], Math.max(0, Math.min(1, k)));
  };
  const thick = Math.max(1e-3, o.thick);
  const n = Math.max(2, Math.min(200, Math.round(o.links > 0 ? o.links : L / (thick * (o.kind === "rope" ? 4 : 5)))));
  const l = L / n;
  const group = emptyObj(uniqueName(s, o.kind === "rope" ? "Rope" : "Chain"));
  s.objs.push(group);
  // links along the curve, each from one joint to the next: a rod stands along its Y axis; a ring lies across its Y
  // axis, so its X goes along the curve (and every other one is turned a quarter about it)
  const rod = cylinder(thick / 2, l, 8);
  const ring = torus(Math.max(thick, l * 0.62 - thick / 2), thick / 2, 16, 6);
  const links: Obj3[] = [];
  const at: THREE.Vector3[] = Array.from({ length: n + 1 }, (_, i) => along(i * l));
  for (let i = 0; i < n; i++) {
    const m = meshObj(`${group.name}.${String(i + 1).padStart(3, "0")}`, structuredClone(o.kind === "rope" ? rod : ring));
    const c = at[i].clone().add(at[i + 1]).multiplyScalar(0.5);
    const d = at[i + 1].clone().sub(at[i]).normalize();
    const q =
      o.kind === "rope"
        ? new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), d)
        : new THREE.Quaternion().setFromAxisAngle(d, i % 2 ? Math.PI / 2 : 0).multiply(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(1, 0, 0), d));
    const e = new THREE.Euler().setFromQuaternion(q, "XYZ");
    m.pos = [c.x, c.y, c.z];
    m.rot = [e.x * DEG, e.y * DEG, e.z * DEG];
    m.parent = group.id;
    m.body = { ...defaultBody("active"), shape: o.kind === "rope" ? "capsule" : "hull", mass: Math.max(1e-4, o.mass / n), angDamp: 0.6, damp: 0.1, rest: { pos: [c.x, c.y, c.z], rot: [...m.rot] as V3 } };
    s.objs.push(m);
    links.push(m);
  }
  const joint = (at: THREE.Vector3, x: Obj3, y: Obj3 | null, i: number) => {
    const j = emptyObj(`${group.name}.joint.${String(i).padStart(3, "0")}`);
    j.pos = [at.x, at.y, at.z];
    j.parent = group.id;
    j.joint = { ...defaultJoint("point"), a: x.id, b: y?.id ?? null, loadAt: o.loadAt };
    s.objs.push(j);
  };
  const bodyOf = (e: RopeEnd) => (e.obj?.body && e.obj.mesh ? e.obj : null);
  joint(at[0], links[0], bodyOf(a), 0);
  for (let i = 1; i < n; i++) joint(at[i], links[i - 1], links[i], i);
  if (b) joint(at[n], links[n - 1], bodyOf(b), n);
  return group;
}
