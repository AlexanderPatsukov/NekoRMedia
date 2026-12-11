// Crowds: one animated model shown by many empties (collection instances), each playing it at its own time (its
// offset; wrapped into the collection's loop, a walk cycle). A member that moves is worked out at each time the
// instances need, on copies of what moves it (its parents, its armature and what that aims at, its modifiers'
// objects), and the instances at the same time share that mesh.
import * as THREE from "three";
import { setKey, type Track } from "./anim";
import { instanceMembers } from "./collections";
import { objWorld } from "./cons";
import type { MeshData, V3 } from "./mesh";
import { applyFrame, byId, emptyObj, finalMesh, uniqueName, type Collection, type Obj3, type Scene3 } from "./model";
import { pathPoints } from "./mods";
import { deform } from "./rig";
import { mixShapes } from "./shapes";

/**
 * The frame an instance shows its collection at: the scene's frame `instOff` later, played at its own speed,
 * wrapped into the loop. (To a quarter of a frame: copies that close in time share their mesh.)
 */
export function instTime(e: Obj3, coll: Collection, f: number): number {
  let t = (f - (e.instOff ?? 0)) * (e.instRate ?? 1);
  const L = coll.loop;
  if (L && L[1] - L[0] >= 1) {
    const n = L[1] - L[0];
    t = L[0] + ((((t - L[0]) % n) + n) % n);
  }
  return Math.round(t * 4) / 4;
}

/** What a member's mesh and place depend on: it, its parents, its armature (and its parents), what they aim at, its modifiers' objects. */
function related(s: Scene3, m: Obj3): Obj3[] {
  const out = new Map<string, Obj3>();
  const add = (o: Obj3 | undefined, depth = 0) => {
    if (!o || out.has(o.id) || depth > 8) return;
    out.set(o.id, o);
    add(byId(s, o.parent), depth + 1);
    if (o.skin) add(byId(s, o.skin), depth + 1);
    for (const c of o.cons ?? []) add(byId(s, c.target), depth + 1);
    for (const l of Object.values(o.bcons ?? {})) for (const c of l) add(byId(s, c.target), depth + 1), c.type === "ik" && add(byId(s, c.pole), depth + 1);
    for (const md of o.mods ?? []) if (md.on && "target" in md && md.target) add(byId(s, md.target as string), depth + 1);
  };
  add(m);
  return [...out.values()];
}

/** True when the member changes over time (keys or strips on what moves it, a vertex cache). */
export function memberMoves(s: Scene3, m: Obj3): boolean {
  const rel = related(s, m);
  const ids = new Set(rel.map((o) => o.id));
  return rel.some((o) => o.cache || o.nla?.length || o.drivers?.length) || s.tracks.some((t) => ids.has(t.obj) && t.keys.length > 1);
}

/**
 * What the member's mesh at a time depends on besides the time: what is not keyed of the objects that move it (a
 * bone posed by hand, a shape key set), their bones and meshes' revisions, and the keys themselves.
 */
export function memberKey(s: Scene3, m: Obj3): string {
  const rel = related(s, m);
  const ids = new Set(rel.map((o) => o.id));
  const tracks = s.tracks.filter((t) => ids.has(t.obj));
  const keyed = new Set(tracks.map((t) => `${t.obj}|${t.prop}`));
  const free = (o: Obj3, prop: string, v: unknown) => (keyed.has(`${o.id}|${prop}`) ? null : v);
  return JSON.stringify([
    tracks,
    rel.map((o) => [
      o.id,
      o.rev,
      o.parent,
      o.skin,
      o.arm?.bones,
      o.cons,
      o.bcons,
      o.nla,
      (["pos", "rot", "scl"] as const).map((k) => free(o, k, o[k])),
      Object.entries(o.pose ?? {}).map(([b, p]) => [b, free(o, `pose.${b}.pos`, p.pos), free(o, `pose.${b}.rot`, p.rot), free(o, `pose.${b}.scl`, p.scl)]),
      o.shapes?.map((k) => [k.id, free(o, `shape.${k.id}`, k.value), k.mute]),
    ]),
    s.actions?.length ? s.actions : null,
  ]);
}

/** The member as it is at frame `t` (on copies: the scene itself is not touched), and the small scene they are in. */
export function memberAt(s: Scene3, m: Obj3, t: number): { s: Scene3; o: Obj3 } {
  const objs = related(s, m).map((o) => {
    // what the keys change is copied (the meshes are shared: nothing here changes them); simulations stay with the
    // scene's own objects (the copies play their keys only)
    const { body: _b, cloth: _c, fluid: _f, rag: _r, parts: _p, ...rest } = o;
    const c: Obj3 = { ...rest, pos: o.pos.slice() as V3, rot: o.rot.slice() as V3, scl: o.scl.slice() as V3 };
    for (const k of ["pose", "shapes", "cons", "bcons", "mat", "light", "cam", "nla"] as const) if (o[k] !== undefined) (c as unknown as Record<string, unknown>)[k] = structuredClone(o[k]);
    return c;
  });
  const sc: Scene3 = { ...s, objs, frame: Math.round(t) };
  applyFrame(sc, t);
  return { s: sc, o: objs[0] };
}

// ------------------------------------------------------------ walking

/** A member's mesh at its time in the collection's space (its points, from the copy `memberAt` made). */
function memberPoints(s: Scene3, m: Obj3, t: number, origin: THREE.Vector3): Float32Array | null {
  const at = memberAt(s, m, t);
  const o = at.o;
  const shaped = o.shapes?.length ? mixShapes(o) : null;
  const base = o.skin ? deform(at.s, o, shaped ?? o.mesh!) : shaped;
  const me: MeshData | null = finalMesh(o, false, false, base, at.s);
  if (!me) return null;
  const w = objWorld(at.s, o);
  const v = new THREE.Vector3();
  const out = new Float32Array(me.v.length);
  for (let i = 0; i < me.v.length; i += 3) {
    v.set(me.v[i], me.v[i + 1], me.v[i + 2]).applyMatrix4(w).sub(origin);
    out[i] = v.x;
    out[i + 1] = v.y;
    out[i + 2] = v.z;
  }
  return out;
}

const median = (a: number[]) => {
  const b = [...a].sort((x, y) => x - y);
  return b.length ? b[b.length >> 1] : 0;
};

/**
 * The collection's walk cycle (played in place): how far its feet on the ground go back each frame (m, at its own
 * speed) and the way it walks (in the collection's space, x and z). Null when nothing on the ground moves.
 */
export function strideOf(s: Scene3, coll: Collection): { perFrame: number; fwd: [number, number] } | null {
  const origin = new THREE.Vector3(...(coll.origin ?? [0, 0, 0]));
  const L = coll.loop;
  const t0 = L ? L[0] : s.start,
    t1 = L ? L[1] - 1 : Math.min(s.end - 1, s.start + 48);
  const pts = new Map<string, Float32Array | null>();
  const at = (m: Obj3, t: number) => {
    const k = `${m.id}@${t}`;
    if (!pts.has(k)) pts.set(k, memberPoints(s, m, t, origin));
    return pts.get(k)!;
  };
  const movers = instanceMembers(s, coll.id).filter((m) => memberMoves(s, m));
  if (!movers.length) return null;
  let lo = Infinity,
    hi = -Infinity;
  for (const m of movers)
    for (let t = t0; t <= t1 + 1; t++) {
      const p = at(m, t);
      for (let i = 1; p && i < p.length; i += 3) (lo = Math.min(lo, p[i])), (hi = Math.max(hi, p[i]));
    }
  if (!(hi > lo)) return null;
  // the points on the ground at both frames: the foot standing (it goes back as fast as the body would go on)
  const band = lo + Math.max(0.005, (hi - lo) * 0.02);
  const dx: number[] = [],
    dz: number[] = [];
  for (const m of movers)
    for (let t = t0; t <= t1; t++) {
      const a = at(m, t),
        b = at(m, t + 1);
      if (!a || !b || a.length !== b.length) continue;
      for (let i = 0; i < a.length; i += 3) if (a[i + 1] <= band && b[i + 1] <= band) dx.push(b[i] - a[i]), dz.push(b[i + 2] - a[i + 2]);
    }
  if (dx.length < 3) return null;
  const x = median(dx),
    z = median(dz);
  const v = Math.hypot(x, z);
  return v > 1e-5 ? { perFrame: v, fwd: [-x / v, -z / v] } : null;
}

export interface WalkOpts {
  /** where they go: to an object (spread around it as they started), or along a path object */
  goal: string | null;
  /** walking speed, m/s, and how much each differs */
  speed: number;
  speedVar: number;
  /** the room each keeps around itself, m */
  space: number;
  from: number;
  to: number;
  seed: number;
}

export const walkSet: WalkOpts = { goal: null, speed: 1.4, speedVar: 0.15, space: 0.35, from: 1, to: 250, seed: 1 };

/** The scene's obstacles on the ground: still bodies and collision objects, as circles (x, z, radius). */
function obstacles(s: Scene3, skip: Set<string>): [number, number, number][] {
  const out: [number, number, number][] = [];
  for (const o of s.objs) {
    if (skip.has(o.id) || !o.mesh || !(o.collision || o.body?.type === "passive")) continue;
    const m = finalMesh(o, false, false, null, s);
    if (!m || !m.v.length) continue;
    const b = new THREE.Box3();
    const w = objWorld(s, o);
    const v = new THREE.Vector3();
    for (let i = 0; i < m.v.length; i += 3) b.expandByPoint(v.set(m.v[i], m.v[i + 1], m.v[i + 2]).applyMatrix4(w));
    const sz = b.getSize(new THREE.Vector3());
    // (the floor is not in the way)
    if (sz.y < 0.05 || Math.max(sz.x, sz.z) > 60) continue;
    out.push([(b.min.x + b.max.x) / 2, (b.min.z + b.max.z) / 2, Math.hypot(sz.x, sz.z) / 2]);
  }
  return out;
}

/**
 * Walks the crowd's copies from `from` to `to`: each heads for the goal (or along the path), keeps its room from the
 * others and goes round the obstacles, and turns the way it goes; its walk cycle plays as fast as it walks (its feet
 * do not slide). Keys their place, turn and time offset (replacing the keys in that range). Gives the stride used.
 */
export function walkCrowd(s: Scene3, empties: Obj3[], o: WalkOpts): { stride: number | null; walked: number } {
  const agents = empties.filter((e) => e.instOf && !e.parent);
  const coll = agents.length ? s.colls?.find((c) => c.id === agents[0].instOf) : undefined;
  if (!coll) return { stride: null, walked: 0 };
  const st = strideOf(s, coll);
  const fwd = st ? Math.atan2(st.fwd[0], st.fwd[1]) : 0;
  const fps = Math.max(1, s.fps);
  const dt = 1 / fps;
  const f0 = Math.round(o.from),
    f1 = Math.max(f0 + 1, Math.round(o.to));
  let seed = Math.max(1, Math.round(o.seed)) * 7919 + 104729;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const R = Math.max(0.05, o.space);
  // where they start (as they stand at the first frame)
  const sc: Scene3 = { ...s, objs: s.objs.map((x) => (agents.includes(x) ? { ...x, pos: x.pos.slice() as V3, rot: x.rot.slice() as V3 } : x)) };
  applyFrame(sc, f0);
  const start = agents.map((e) => sc.objs.find((x) => x.id === e.id)!);
  const n = agents.length;
  const px = Float64Array.from(start, (e) => e.pos[0]),
    pz = Float64Array.from(start, (e) => e.pos[2]),
    vx = new Float64Array(n),
    vz = new Float64Array(n);
  const yaw = Float64Array.from(start, (e) => (e.rot[1] * Math.PI) / 180 + fwd);
  const phase = Float64Array.from(start, (e) => f0 - (e.instOff ?? 0));
  const speed = Float64Array.from(start, () => Math.max(0.05, o.speed * (1 + (rnd() * 2 - 1) * Math.max(0, o.speedVar))));
  // (a bigger copy takes longer steps)
  const size = Float64Array.from(start, (e) => (Math.abs(e.scl[0]) + Math.abs(e.scl[2])) / 2 || 1);
  // the goal: each its own spot around it (the crowd's shape kept, closer together), or a path to follow
  const g = byId(sc, o.goal);
  const path = g?.mesh && g.path ? pathPoints(finalMesh(g, false, false, null, sc) ?? g.mesh) : null;
  const gw = g ? objWorld(sc, g) : null;
  const line = path ? path.pts.map((p) => new THREE.Vector3(...p).applyMatrix4(gw!)) : null;
  const cx = px.reduce((a, x) => a + x, 0) / Math.max(1, n),
    cz = pz.reduce((a, x) => a + x, 0) / Math.max(1, n);
  const gp = gw ? new THREE.Vector3().setFromMatrixPosition(gw) : null;
  const tx = Float64Array.from(px, (x) => (gp ? gp.x + (x - cx) * 0.6 : x)),
    tz = Float64Array.from(pz, (z) => (gp ? gp.z + (z - cz) * 0.6 : z));
  // along a path: how far along each is, and how far to one side it keeps
  const segLen: number[] = [];
  let total = 0;
  if (line) for (let i = 0; i + 1 < line.length; i++) segLen.push(line[i].distanceTo(line[i + 1])), (total += segLen[segLen.length - 1]);
  const onPath = (d: number) => {
    d = Math.max(0, Math.min(total, d));
    for (let i = 0; i < segLen.length; i++) {
      if (d <= segLen[i] || i === segLen.length - 1) {
        const a = line![i],
          b = line![i + 1];
        const k = segLen[i] > 1e-9 ? Math.min(1, d / segLen[i]) : 0;
        const dir = new THREE.Vector3().subVectors(b, a).setY(0).normalize();
        return { x: a.x + (b.x - a.x) * k, z: a.z + (b.z - a.z) * k, nx: -dir.z, nz: dir.x };
      }
      d -= segLen[i];
    }
    return { x: 0, z: 0, nx: 0, nz: 0 };
  };
  const project = (x: number, z: number) => {
    let best = Infinity,
      along = 0,
      acc = 0,
      side = 0;
    for (let i = 0; i < segLen.length; i++) {
      const a = line![i],
        b = line![i + 1];
      const ex = b.x - a.x,
        ez = b.z - a.z;
      const L2 = ex * ex + ez * ez;
      const k = L2 > 1e-12 ? Math.max(0, Math.min(1, ((x - a.x) * ex + (z - a.z) * ez) / L2)) : 0;
      const qx = a.x + ex * k,
        qz = a.z + ez * k;
      const d = Math.hypot(x - qx, z - qz);
      if (d < best) {
        best = d;
        along = acc + segLen[i] * k;
        const L = Math.sqrt(L2) || 1;
        side = ((x - qx) * -ez + (z - qz) * ex) / L;
      }
      acc += segLen[i];
    }
    return { along, side };
  };
  const far = Float64Array.from(px, (x, i) => (line ? project(x, pz[i]).along : 0));
  const side = Float64Array.from(px, (x, i) => (line ? Math.max(-3, Math.min(3, project(x, pz[i]).side)) : 0));
  const obs = obstacles(sc, new Set([...agents.map((e) => e.id), ...instanceMembers(s, coll.id).map((m) => m.id), ...(g ? [g.id] : [])]));
  // the keys
  const tracks = new Map<string, Track>();
  const track = (id: string, prop: string) => {
    const k = `${id}|${prop}`;
    let tr = tracks.get(k);
    if (!tr) {
      tr = s.tracks.find((x) => x.obj === id && x.prop === prop);
      if (!tr) s.tracks.push((tr = { obj: id, prop, keys: [] }));
      tr.keys = tr.keys.filter((kk) => kk.f < f0 || kk.f > f1);
      tracks.set(k, tr);
    }
    return tr;
  };
  const key = (i: number, f: number) => {
    const e = agents[i];
    setKey(track(e.id, "pos"), f, [px[i], start[i].pos[1], pz[i]], "linear");
    setKey(track(e.id, "rot"), f, [start[i].rot[0], Math.round(((yaw[i] - fwd) * 180) / Math.PI * 100) / 100, start[i].rot[2]], "linear");
    setKey(track(e.id, "instOff"), f, [Math.round((f - phase[i]) * 1000) / 1000], "linear");
  };
  for (let i = 0; i < n; i++) key(i, f0);
  const cell = 2 * R;
  const fx = new Float64Array(n),
    fz = new Float64Array(n);
  for (let f = f0 + 1; f <= f1; f++) {
    // neighbours by a grid
    const grid = new Map<string, number[]>();
    for (let i = 0; i < n; i++) {
      const k = `${Math.floor(px[i] / cell)},${Math.floor(pz[i] / cell)}`;
      (grid.get(k) ?? grid.set(k, []).get(k)!).push(i);
    }
    const near = (i: number, out: (j: number) => void) => {
      const gx = Math.floor(px[i] / cell),
        gz = Math.floor(pz[i] / cell);
      for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (const j of grid.get(`${gx + a},${gz + b}`) ?? []) if (j !== i) out(j);
    };
    for (let i = 0; i < n; i++) {
      // where it heads
      let gx = tx[i],
        gz = tz[i],
        slow = 1;
      if (line) {
        far[i] = Math.max(far[i], project(px[i], pz[i]).along);
        const q = onPath(far[i] + 2);
        gx = q.x + q.nx * side[i] * 0.7;
        gz = q.z + q.nz * side[i] * 0.7;
        slow = Math.min(1, Math.max(0, total - far[i]) / 2);
      }
      const ex = gx - px[i],
        ez = gz - pz[i];
      const d = Math.hypot(ex, ez);
      // arriving: slower over the last two metres, stopped once there
      const want = d < 0.25 ? 0 : speed[i] * Math.min(1, d / 2, line ? slow + 0.15 : 1);
      let wx = d > 1e-9 ? (ex / d) * want : 0,
        wz = d > 1e-9 ? (ez / d) * want : 0;
      // the others' room
      near(i, (j) => {
        const rx = px[i] - px[j],
          rz = pz[i] - pz[j];
        const r = Math.hypot(rx, rz);
        if (r < 2 * R && r > 1e-9) {
          const k = ((2 * R - r) / (2 * R)) * speed[i] * 2;
          wx += (rx / r) * k;
          wz += (rz / r) * k;
        }
      });
      // round the obstacles: away from them, and sideways when heading into one
      for (const [ox, oz, orad] of obs) {
        const rx = px[i] - ox,
          rz = pz[i] - oz;
        const r = Math.hypot(rx, rz) || 1e-9;
        const reach = orad + R + 1.5;
        if (r > reach) continue;
        const k = ((reach - r) / 1.5) * speed[i];
        wx += (rx / r) * k * 0.6;
        wz += (rz / r) * k * 0.6;
        if (ex * -rx + ez * -rz > 0) {
          // the side it is already going round on
          const sgn = rx * ez - rz * ex >= 0 ? 1 : -1;
          wx += (-rz / r) * sgn * k;
          wz += (rx / r) * sgn * k;
        }
      }
      const wl = Math.hypot(wx, wz),
        top = speed[i] * 1.2;
      if (wl > top) (wx *= top / wl), (wz *= top / wl);
      // as fast as feet change speed
      let ax = wx - vx[i],
        az = wz - vz[i];
      const al = Math.hypot(ax, az),
        amax = 3 * dt;
      if (al > amax) (ax *= amax / al), (az *= amax / al);
      fx[i] = vx[i] + ax;
      fz[i] = vz[i] + az;
    }
    for (let i = 0; i < n; i++) {
      vx[i] = fx[i];
      vz[i] = fz[i];
      px[i] += vx[i] * dt;
      pz[i] += vz[i] * dt;
      // never inside an obstacle
      for (const [ox, oz, orad] of obs) {
        const rx = px[i] - ox,
          rz = pz[i] - oz;
        const r = Math.hypot(rx, rz) || 1e-9;
        if (r < orad + R) (px[i] = ox + (rx / r) * (orad + R)), (pz[i] = oz + (rz / r) * (orad + R));
      }
    }
    // nor in each other
    for (let i = 0; i < n; i++)
      near(i, (j) => {
        if (j < i) return;
        const rx = px[j] - px[i],
          rz = pz[j] - pz[i];
        const r = Math.hypot(rx, rz);
        const min = 1.6 * R;
        if (r >= min || r < 1e-9) return;
        const k = (min - r) / 2 / r;
        px[i] -= rx * k;
        pz[i] -= rz * k;
        px[j] += rx * k;
        pz[j] += rz * k;
      });
    for (let i = 0; i < n; i++) {
      const sp = Math.hypot(vx[i], vz[i]);
      if (sp > 0.05) {
        const to = Math.atan2(vx[i], vz[i]);
        let dy = to - yaw[i];
        dy = Math.atan2(Math.sin(dy), Math.cos(dy));
        yaw[i] += dy * (1 - Math.exp(-dt * 8));
      }
      // the walk cycle as far on as the feet went
      phase[i] += st ? (sp * dt) / (st.perFrame * size[i]) : sp / speed[i];
      if ((f - f0) % 2 === 0 || f === f1) key(i, f);
    }
  }
  for (const e of agents) delete e.instRate;
  return { stride: st ? st.perFrame : null, walked: n };
}

export interface CrowdOpts {
  count: number;
  /** the side of the square they stand in, m */
  spread: number;
  /** the offsets go from 0 to this many frames */
  offsets: number;
  /** each turned its own way about the vertical */
  turn: boolean;
  seed: number;
  /** each its own size (up to this share bigger or smaller), colour (this much of a random one) and pace (this share faster or slower) */
  scaleVar?: number;
  tint?: number;
  rateVar?: number;
}

export const crowdSet: CrowdOpts = { count: 100, spread: 20, offsets: 30, turn: true, seed: 1, scaleVar: 0.08, tint: 0.25, rateVar: 0.1 };

/**
 * Empties showing the instance's collection around it (in a square `spread` wide, not on top of each other), each
 * with its own time offset and, if asked, its own turn. Returns them (the scene gets them).
 */
export function makeCrowd(s: Scene3, from: Obj3, o: CrowdOpts): Obj3[] {
  if (!from.instOf) return [];
  let seed = Math.max(1, Math.round(o.seed)) * 9301 + 49297;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const n = Math.max(1, Math.min(10000, Math.round(o.count)));
  // spots on a jittered grid over the square
  const side = Math.ceil(Math.sqrt(n));
  const cell = o.spread / side;
  const spots: [number, number][] = [];
  for (let i = 0; i < side; i++) for (let j = 0; j < side; j++) spots.push([(i + 0.15 + 0.7 * rnd()) * cell - o.spread / 2, (j + 0.15 + 0.7 * rnd()) * cell - o.spread / 2]);
  for (let i = spots.length - 1; i > 0; i--) {
    const k = Math.floor(rnd() * (i + 1));
    [spots[i], spots[k]] = [spots[k], spots[i]];
  }
  const out: Obj3[] = [];
  for (let i = 0; i < n; i++) {
    const e = emptyObj(uniqueName(s, from.name));
    e.instOf = from.instOf;
    e.parent = from.parent;
    e.colls = from.colls?.slice();
    e.scl = from.scl.slice() as V3;
    e.pos = [from.pos[0] + spots[i][0], from.pos[1], from.pos[2] + spots[i][1]];
    e.rot = [from.rot[0], o.turn ? Math.round(rnd() * 3600) / 10 : from.rot[1], from.rot[2]];
    // (whole frames: the copies at one time share their mesh)
    e.instOff = Math.round(rnd() * Math.max(0, o.offsets));
    // each a little different
    const k = 1 + (rnd() * 2 - 1) * Math.max(0, o.scaleVar ?? 0);
    e.scl = from.scl.map((x) => Math.round(x * k * 1000) / 1000) as V3;
    const rv = Math.max(0, o.rateVar ?? 0);
    if (rv > 0) e.instRate = Math.round((1 + (rnd() * 2 - 1) * rv) * 100) / 100;
    const tn = Math.max(0, Math.min(1, o.tint ?? 0));
    if (tn > 0) e.instTint = "#" + new THREE.Color(1, 1, 1).lerp(new THREE.Color().setHSL(rnd(), 0.75, 0.55), tn).getHexString();
    s.objs.push(e);
    out.push(e);
  }
  return out;
}
