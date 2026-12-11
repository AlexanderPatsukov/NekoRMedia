// Alembic (.abc, the Ogawa kind every program writes today): its objects, their properties and samples, read straight
// from the file. Polygon meshes (and subdivision surfaces, as their cage) come in with their UVs, placed by the
// transforms above them, and how smooth their normals say they are; points or transforms that change over time
// become the mesh's vertex cache. Cameras come with their lens and moves; curves become hair strands. Points and the
// old HDF5 kind of file are not read.
import * as THREE from "three";
import { setKey, type Track } from "./anim";
import { smoothFromNormals } from "./cache";
import type { V3 } from "./mesh";
import { cameraObj, defaultParticles, meshObj, type Obj3 } from "./model";
import type { VertexCache } from "./vcache";

const DATA = 2n ** 63n;

class Ogawa {
  dv: DataView;
  constructor(public buf: Uint8Array) {
    this.dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    if (new TextDecoder().decode(buf.subarray(0, 5)) !== "Ogawa") throw new Error("not an Alembic (Ogawa) file");
  }
  root(): number {
    return Number(this.dv.getBigUint64(8, true));
  }
  /** A group's children: [isData, position]. */
  group(pos: number): [boolean, number][] {
    if (!pos) return [];
    const n = Number(this.dv.getBigUint64(pos, true));
    const out: [boolean, number][] = [];
    for (let i = 0; i < n; i++) {
      const v = this.dv.getBigUint64(pos + 8 + i * 8, true);
      out.push([v >= DATA, Number(v & (DATA - 1n))]);
    }
    return out;
  }
  data(pos: number): Uint8Array {
    if (!pos) return new Uint8Array(0);
    const n = Number(this.dv.getBigUint64(pos, true));
    return this.buf.subarray(pos + 8, pos + 8 + n);
  }
}

/** POD types: their byte size and how to read one. */
const POD: [number, (d: DataView, p: number) => number][] = [
  [1, (d, p) => d.getUint8(p)], // bool
  [1, (d, p) => d.getUint8(p)],
  [1, (d, p) => d.getInt8(p)],
  [2, (d, p) => d.getUint16(p, true)],
  [2, (d, p) => d.getInt16(p, true)],
  [4, (d, p) => d.getUint32(p, true)],
  [4, (d, p) => d.getInt32(p, true)],
  [8, (d, p) => Number(d.getBigUint64(p, true))],
  [8, (d, p) => Number(d.getBigInt64(p, true))],
  [2, (d, p) => THREE.DataUtils.fromHalfFloat(d.getUint16(p, true))],
  [4, (d, p) => d.getFloat32(p, true)],
  [8, (d, p) => d.getFloat64(p, true)],
];

interface TimeSampling {
  tpc: number;
  times: number[];
}

interface Prop {
  name: string;
  /** 0 compound, 1 scalar, 2 array, 3 an array that holds one value per sample */
  kind: number;
  pod: number;
  extent: number;
  next: number;
  first: number;
  last: number;
  ts: number;
  meta: Record<string, string>;
  group: number;
  /** compound: its properties */
  kids?: Prop[];
}

interface AObj {
  name: string;
  meta: Record<string, string>;
  props: Prop[];
  kids: AObj[];
}

const parseMeta = (s: string): Record<string, string> => Object.fromEntries(s.split(";").filter(Boolean).map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]));

export class Alembic {
  private o: Ogawa;
  private metas: Record<string, string>[] = [{}];
  ts: TimeSampling[] = [];
  /** the archive's frames per second (when it says) */
  fps = 0;
  top: AObj;

  constructor(buf: Uint8Array) {
    this.o = new Ogawa(buf);
    const root = this.o.group(this.o.root());
    if (root.length < 6) throw new Error("not an Alembic archive");
    const td = new TextDecoder();
    // indexed metadata: a byte of size, then the text
    const im = this.o.data(root[5][1]);
    for (let p = 0; p < im.length; ) {
      const n = im[p++];
      this.metas.push(parseMeta(td.decode(im.subarray(p, p + n))));
      p += n;
    }
    const am = parseMeta(td.decode(this.o.data(root[3][1])));
    this.fps = Number(am.FramesPerTimeUnit) || 0;
    // time samplings: max sample, time per cycle, the times of a cycle
    const tsd = this.o.data(root[4][1]);
    const dv = new DataView(tsd.buffer, tsd.byteOffset, tsd.byteLength);
    for (let p = 0; p + 16 <= tsd.length; ) {
      p += 4;
      const tpc = dv.getFloat64(p, true);
      p += 8;
      const n = dv.getUint32(p, true);
      p += 4;
      const times: number[] = [];
      for (let i = 0; i < n; i++, p += 8) times.push(dv.getFloat64(p, true));
      this.ts.push({ tpc, times });
    }
    this.top = this.object(root[2][1], "", {});
  }

  /** The time of sample `i` of a time sampling. */
  time(ts: number, i: number): number {
    const T = this.ts[ts] ?? { tpc: 1, times: [0] };
    const n = T.times.length || 1;
    if (n === 1) return (T.times[0] ?? 0) + i * T.tpc;
    if (T.tpc > 1e300) return T.times[Math.min(i, n - 1)];
    return T.times[i % n] + Math.floor(i / n) * T.tpc;
  }

  private object(pos: number, name: string, meta: Record<string, string>): AObj {
    const ch = this.o.group(pos);
    const props = ch.length && !ch[0][0] ? this.compound(ch[0][1]) : [];
    const kids: AObj[] = [];
    if (ch.length >= 2 && ch[ch.length - 1][0]) {
      const heads = this.objectHeaders(this.o.data(ch[ch.length - 1][1]));
      heads.forEach((h, i) => {
        const c = ch[1 + i];
        if (c && !c[0]) kids.push(this.object(c[1], h.name, h.meta));
      });
    }
    return { name, meta, props, kids };
  }

  private objectHeaders(b: Uint8Array): { name: string; meta: Record<string, string> }[] {
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const td = new TextDecoder();
    const out: { name: string; meta: Record<string, string> }[] = [];
    const end = b.length - 32;
    for (let p = 0; p < end; ) {
      const n = dv.getUint32(p, true);
      p += 4;
      const name = td.decode(b.subarray(p, p + n));
      p += n;
      const mi = b[p++];
      let meta: Record<string, string>;
      if (mi === 0xff) {
        const m = dv.getUint32(p, true);
        p += 4;
        meta = parseMeta(td.decode(b.subarray(p, p + m)));
        p += m;
      } else meta = this.metas[mi] ?? {};
      out.push({ name, meta });
    }
    return out;
  }

  private compound(pos: number): Prop[] {
    const ch = this.o.group(pos);
    if (!ch.length || !ch[ch.length - 1][0]) return [];
    const heads = this.propHeaders(this.o.data(ch[ch.length - 1][1]));
    heads.forEach((h, i) => {
      h.group = ch[i] && !ch[i][0] ? ch[i][1] : 0;
      if (h.kind === 0) h.kids = this.compound(h.group);
    });
    return heads;
  }

  private propHeaders(b: Uint8Array): Prop[] {
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const td = new TextDecoder();
    const out: Prop[] = [];
    for (let p = 0; p + 4 <= b.length; ) {
      const info = dv.getUint32(p, true);
      p += 4;
      const hint = (info & 0xc) >> 2;
      const uint = () => {
        const v = hint === 0 ? b[p] : hint === 1 ? dv.getUint16(p, true) : dv.getUint32(p, true);
        p += hint === 0 ? 1 : hint === 1 ? 2 : 4;
        return v;
      };
      const kind = info & 3;
      const pr: Prop = { name: "", kind, pod: (info & 0xf0) >> 4, extent: (info & 0xff000) >> 12, next: 0, first: 0, last: 0, ts: 0, meta: {}, group: 0 };
      if (kind !== 0) {
        pr.next = uint();
        if (info & 0x200) (pr.first = uint()), (pr.last = uint());
        else if (info & 0x800) pr.first = pr.last = 0;
        else (pr.first = 1), (pr.last = pr.next - 1);
        if (info & 0x100) pr.ts = uint();
      }
      const nl = uint();
      pr.name = td.decode(b.subarray(p, p + nl));
      p += nl;
      const mi = (info & 0x0ff00000) >> 20;
      if (mi === 0xff) {
        const m = uint();
        pr.meta = parseMeta(td.decode(b.subarray(p, p + m)));
        p += m;
      } else pr.meta = this.metas[mi] ?? {};
      out.push(pr);
    }
    return out;
  }

  /** The stored sample behind sample `i` (repeats are kept once). */
  private stored(pr: Prop, i: number): number {
    if (i < pr.first || (pr.first === 0 && pr.last === 0)) return 0;
    if (i >= pr.last) return pr.last - pr.first + 1;
    return i - pr.first + 1;
  }

  /** Sample `i` of a scalar or array property, as numbers (all its elements and their components in a row). */
  sample(pr: Prop, i: number): number[] {
    const ch = this.o.group(pr.group);
    const k = this.stored(pr, Math.max(0, Math.min(pr.next - 1, i)));
    const at = pr.kind >= 2 ? ch[k * 2] : ch[k];
    if (!at || !at[0]) return [];
    const d = this.o.data(at[1]);
    if (d.length <= 16) return [];
    const [size, read] = POD[pr.pod] ?? [0, () => 0];
    if (!size) return [];
    const dv = new DataView(d.buffer, d.byteOffset + 16, d.length - 16);
    const n = Math.floor((d.length - 16) / size);
    const out = new Array<number>(n);
    for (let j = 0; j < n; j++) out[j] = read(dv, j * size);
    return out;
  }

  /** The times of a property's samples. */
  times(pr: Prop): number[] {
    return Array.from({ length: Math.max(1, pr.next) }, (_, i) => this.time(pr.ts, i));
  }

  /** A property's numbers at time `t` (between samples straight when their sizes agree). */
  at(pr: Prop | undefined, t: number): number[] {
    if (!pr) return [];
    if (pr.next <= 1) return this.sample(pr, 0);
    const T = this.times(pr);
    if (t <= T[0]) return this.sample(pr, 0);
    if (t >= T[T.length - 1]) return this.sample(pr, T.length - 1);
    let j = 0;
    while (j + 1 < T.length && T[j + 1] <= t) j++;
    const a = this.sample(pr, j),
      b = this.sample(pr, j + 1);
    if (a.length !== b.length || T[j + 1] <= T[j]) return a;
    const k = (t - T[j]) / (T[j + 1] - T[j]);
    return a.map((x, i) => x + (b[i] - x) * k);
  }
}

const find = (ps: Prop[] | undefined, name: string) => ps?.find((p) => p.name === name);

/** An Xform object's own matrix at time `t` (and whether it keeps its parent's). */
function xformAt(A: Alembic, o: AObj, t: number): { M: THREE.Matrix4; inherits: boolean } {
  const x = find(o.props, ".xform")?.kids;
  const M = new THREE.Matrix4();
  if (!x) return { M, inherits: true };
  const ops = A.at(find(x, ".ops"), t);
  const vals = A.at(find(x, ".vals"), t);
  const inh = A.at(find(x, ".inherits"), t);
  let c = 0;
  const D = Math.PI / 180;
  for (const op of ops) {
    const type = op >> 4;
    const m = new THREE.Matrix4();
    if (type === 0) m.makeScale(vals[c], vals[c + 1], vals[c + 2]), (c += 3);
    else if (type === 1) m.makeTranslation(vals[c], vals[c + 1], vals[c + 2]), (c += 3);
    else if (type === 2) m.makeRotationAxis(new THREE.Vector3(vals[c], vals[c + 1], vals[c + 2]).normalize(), vals[c + 3] * D), (c += 4);
    else if (type === 3) {
      // row vectors (the translation in the last row)
      const v = vals.slice(c, c + 16);
      m.set(v[0], v[4], v[8], v[12], v[1], v[5], v[9], v[13], v[2], v[6], v[10], v[14], v[3], v[7], v[11], v[15]);
      c += 16;
    } else if (type >= 4 && type <= 6) (type === 4 ? m.makeRotationX(vals[c] * D) : type === 5 ? m.makeRotationY(vals[c] * D) : m.makeRotationZ(vals[c] * D)), (c += 1);
    M.multiply(m);
  }
  return { M, inherits: inh.length ? !!inh[0] : true };
}

const isMesh = (o: AObj) => /PolyMesh|SubD/.test(o.meta.schema ?? "");
const isCamera = (o: AObj) => /Camera/.test(o.meta.schema ?? "");
const isCurves = (o: AObj) => /Curve/.test(o.meta.schema ?? "");

/** The times anything moves along an object's chain (its points, or a transform above it). */
function chainTimes(A: Alembic, chain: AObj[], geom: Prop[] | undefined, own = "P"): number[] {
  const set = new Set<number>();
  const add = (p: Prop | undefined) => {
    // (all samples the same: it does not move)
    if (p && p.next > 1 && !(p.first === 0 && p.last === 0)) for (const t of A.times(p)) set.add(t);
  };
  for (const o of chain) {
    const x = find(o.props, ".xform")?.kids;
    add(find(x, ".vals"));
    add(find(x, ".ops"));
  }
  add(find(geom, own));
  return [...set].sort((a, b) => a - b);
}

/** A geometry parameter (`uv`, `N`): its values and indices (when indexed) and where it lives. */
function geomParam(A: Alembic, geom: Prop[] | undefined, name: string, t: number) {
  const p = find(geom, name);
  if (!p) return null;
  const vp = p.kind === 0 ? find(p.kids, ".vals") : p;
  if (!vp) return null;
  const ix = p.kind === 0 ? A.at(find(p.kids, ".indices"), t) : null;
  return { vals: A.at(vp, t), ix: ix?.length ? ix : null, scope: vp.meta.geoScope ?? p.meta.geoScope ?? "fvr" };
}

/** A strand resampled to `segs` even steps along its length. */
function resample(pts: number[], start: number, count: number, segs: number): number[] {
  const P = (i: number) => new THREE.Vector3(pts[(start + i) * 3], pts[(start + i) * 3 + 1], pts[(start + i) * 3 + 2]);
  const acc = [0];
  for (let i = 1; i < count; i++) acc.push(acc[i - 1] + P(i).distanceTo(P(i - 1)));
  const len = acc[count - 1] || 1;
  const out: number[] = [];
  let j = 0;
  for (let k = 0; k <= segs; k++) {
    const d = (len * k) / segs;
    while (j + 2 < count && acc[j + 1] < d) j++;
    const a = P(j),
      b = P(Math.min(count - 1, j + 1));
    const span = acc[Math.min(count - 1, j + 1)] - acc[j];
    out.push(...a.lerp(b, span > 0 ? Math.max(0, Math.min(1, (d - acc[j]) / span)) : 0).toArray());
  }
  return out;
}

/** An imported animation: keys from frame 0 (the clip's start). */
export interface AbcClip {
  name: string;
  frames: number;
  tracks: Track[];
}

/**
 * An Alembic file's objects (in the world): a mesh per PolyMesh (or SubD cage), with UVs and the smoothing its
 * normals show; when anything moves over time the mesh gets a vertex cache at the scene's frames (times in seconds
 * × `fps`). Cameras come with their lens (and their moves as keys); curves become hair strands.
 */
export function readAbcScene(buf: Uint8Array, fps: number, sceneStart: number): { objs: Obj3[]; clips: AbcClip[] } {
  const A = new Alembic(buf);
  const out: Obj3[] = [];
  const clips: AbcClip[] = [];
  const worldAt = (chain: AObj[], t: number) => {
    const W = new THREE.Matrix4();
    for (const o of chain) {
      const { M, inherits } = xformAt(A, o, t);
      if (!inherits) W.identity();
      W.multiply(M);
    }
    return W;
  };
  const place = (src: number[], W: THREE.Matrix4) => {
    const v = src.slice();
    const q = new THREE.Vector3();
    for (let i = 0; i + 2 < v.length; i += 3) {
      q.set(v[i], v[i + 1], v[i + 2]).applyMatrix4(W);
      v[i] = q.x;
      v[i + 1] = q.y;
      v[i + 2] = q.z;
    }
    return v;
  };
  const named = (o: AObj, chain: AObj[], parent: AObj | null) => (parent && !isMesh(parent) && parent.kids.length === 1 && chain.length >= 2 ? parent.name : o.name);
  const mesh = (o: AObj, chain: AObj[], parent: AObj | null) => {
    const geom = find(o.props, ".geom")?.kids;
    const times = chainTimes(A, chain, geom);
    const t0 = times[0] ?? A.time(find(geom, "P")?.ts ?? 0, 0);
    const counts = A.at(find(geom, ".faceCounts"), t0);
    const idx = A.at(find(geom, ".faceIndices"), t0);
    const P = find(geom, "P");
    const raw0 = A.at(P, t0);
    // Alembic winds its faces the other way round
    const fFile: number[][] = [];
    let k = 0;
    for (const c of counts) fFile.push(idx.slice(k, (k += c)));
    const f = fFile.map((x) => x.slice().reverse());
    if (!f.length || !raw0.length) return;
    const v0 = place(raw0, worldAt(chain, t0));
    const ob = meshObj(named(o, chain, parent) || "Mesh", { v: v0, f });
    // UVs: values (and indices) per corner, or per point
    const uv = geomParam(A, geom, "uv", t0);
    if (uv) {
      const perPoint = uv.scope === "vtx" || uv.scope === "var";
      let c = 0;
      ob.mesh!.uv = counts.map((n) => {
        const a: number[] = [];
        for (let j = n - 1; j >= 0; j--) {
          const corner = c + j;
          const u = uv.ix ? uv.ix[corner] : perPoint ? idx[corner] : corner;
          a.push(uv.vals[u * 2] ?? 0, uv.vals[u * 2 + 1] ?? 0);
        }
        c += n;
        return a;
      });
    }
    // how smooth: from the normals written (per corner, per point or per face), in the file's own order
    const N = geomParam(A, geom, "N", t0);
    if (N?.vals.length) {
      const interp = N.scope === "fvr" ? "faceVarying" : N.scope === "uni" ? "uniform" : "vertex";
      ob.smooth = smoothFromNormals(raw0, fFile, N.vals, interp, N.ix ?? undefined);
    } else ob.smooth = 180;
    if (times.length > 1) {
      const f0 = Math.round(times[0] * fps),
        f1 = Math.round(times[times.length - 1] * fps);
      const cache: VertexCache = { start: f0 <= 1 ? sceneStart : f0, pts: [] };
      for (let fr = f0; fr <= f1; fr++) {
        const t = fr / fps;
        const raw = A.at(P, t);
        cache.pts.push(raw.length === raw0.length ? place(raw, worldAt(chain, t)) : v0.slice());
      }
      ob.cache = cache;
    }
    out.push(ob);
  };
  const camera = (o: AObj, chain: AObj[], parent: AObj | null) => {
    const geom = find(o.props, ".geom")?.kids;
    const core = A.at(find(geom, ".core"), 0);
    const ob = cameraObj(named(o, chain, parent) || "Camera");
    const c = ob.cam!;
    // focal length (mm), apertures (cm), … the f-stop, the focus distance, … the clipping planes
    const fl = core[0] || 35,
      ha = core[1] || 3.6,
      va = core[3] || 2.4;
    // the picture's own shape when the file says (Blender's resx / resy): its width spans the horizontal aperture
    const up = find(geom, ".userProperties")?.kids;
    const rx = A.at(find(up, "resx"), 0)[0],
      ry = A.at(find(up, "resy"), 0)[0];
    const half = rx && ry ? (ha * 10) / 2 / (rx / ry) : (va * 10) / 2;
    c.fov = (2 * Math.atan(half / fl) * 180) / Math.PI;
    if (core[10]) c.fstop = core[10];
    if (core[11]) c.focus = core[11];
    if (core[14] > 0) c.near = core[14];
    if (core[15] > 0) c.far = core[15];
    const times = chainTimes(A, chain, geom, ".core");
    const at = (t: number) => {
      const pos = new THREE.Vector3(),
        q = new THREE.Quaternion(),
        s = new THREE.Vector3();
      worldAt(chain, t).decompose(pos, q, s);
      const e = new THREE.Euler().setFromQuaternion(q, "XYZ");
      return { pos: pos.toArray() as V3, rot: [e.x, e.y, e.z].map((x) => (x * 180) / Math.PI) as V3 };
    };
    const s0 = at(times[0] ?? 0);
    ob.pos = s0.pos;
    ob.rot = s0.rot;
    if (times.length > 1) {
      const f0 = Math.round(times[0] * fps),
        f1 = Math.round(times[times.length - 1] * fps);
      const tp: Track = { obj: ob.id, prop: "pos", keys: [] },
        tr: Track = { obj: ob.id, prop: "rot", keys: [] };
      let prev = s0.rot;
      for (let fr = f0; fr <= f1; fr++) {
        const s = at(fr / fps);
        s.rot = s.rot.map((x, i) => x + Math.round((prev[i] - x) / 360) * 360) as V3;
        prev = s.rot;
        setKey(tp, fr - f0, s.pos, "linear");
        setKey(tr, fr - f0, s.rot, "linear");
      }
      clips.push({ name: ob.name, frames: f1 - f0, tracks: [tp, tr] });
    }
    out.push(ob);
  };
  const curves = (o: AObj, chain: AObj[], parent: AObj | null) => {
    const geom = find(o.props, ".geom")?.kids;
    const t0 = chainTimes(A, chain, geom)[0] ?? 0;
    const pts = place(A.at(find(geom, "P"), t0), worldAt(chain, t0));
    const nv = A.at(find(geom, "nVertices"), t0);
    if (!nv.length || !pts.length) return;
    const segs = Math.max(1, Math.min(32, Math.max(...nv) - 1));
    const groom: number[] = [];
    const e: [number, number][] = [];
    let start = 0,
      total = 0;
    for (const n of nv) {
      if (n >= 2) {
        const at = groom.length / 3;
        for (let k = 0; k < segs; k++) e.push([at + k, at + k + 1]);
        groom.push(...resample(pts, start, n, segs));
        for (let k = 1; k < n; k++) total += Math.hypot(pts[(start + k) * 3] - pts[(start + k - 1) * 3], pts[(start + k) * 3 + 1] - pts[(start + k - 1) * 3 + 1], pts[(start + k) * 3 + 2] - pts[(start + k - 1) * 3 + 2]);
      }
      start += n;
    }
    const count = groom.length / 3 / (segs + 1);
    if (!count) return;
    const w = A.at(find(geom, "width"), t0);
    const ob = meshObj(named(o, chain, parent) || "Curves", { v: groom.slice(), f: [], e });
    const ps = defaultParticles("Hair", "hair");
    ps.count = count;
    ps.segs = segs;
    ps.length = total / count;
    ps.showEmitter = false;
    ps.hairRand = 0;
    ps.droop = 0;
    if (w.length) ps.thick = Math.max(1e-4, w[0]);
    ps.groom = { segs, pts: groom };
    ob.parts = [ps];
    out.push(ob);
  };
  const walk = (o: AObj, chain: AObj[], parent: AObj | null) => {
    if (isMesh(o)) mesh(o, chain, parent);
    else if (isCamera(o)) camera(o, chain, parent);
    else if (isCurves(o)) curves(o, chain, parent);
    for (const c of o.kids) walk(c, [...chain, c], o);
  };
  for (const c of A.top.kids) walk(c, [c], null);
  return { objs: out, clips };
}

/** An Alembic file's objects (see readAbcScene). */
export function readAbc(buf: Uint8Array, fps: number, sceneStart: number): Obj3[] {
  return readAbcScene(buf, fps, sceneStart).objs;
}
