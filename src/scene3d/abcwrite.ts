// Writing Alembic (.abc, Ogawa): the baked vertex cache, every mesh's world points at every frame (polygons, UVs
// and corner normals kept), laid out as Alembic's own writer lays it out: an archive of objects, each with its
// compound of properties, each property with its samples (a digest before every one).
import type { Baked } from "./cache";
import type { MeshData } from "./mesh";
import type { Scene3 } from "./model";
import { cornerNormals } from "./usdscene";

const DATA = 2n ** 63n;

/** A 128-bit digest of a sample (four lanes of multiply-rotate mixing; Alembic only compares them). */
function digest(b: Uint8Array): Uint8Array {
  const h = new Uint32Array([0x9747b28c, 0x85ebca6b, 0xc2b2ae35, 0x27d4eb2f]);
  for (let i = 0; i < b.length; i++) {
    const l = i & 3;
    let x = Math.imul(h[l] ^ b[i], 0x01000193);
    x = (x << 13) | (x >>> 19);
    h[l] = Math.imul(x, 5) + 0xe6546b64 + i;
  }
  for (let r = 0; r < 4; r++) {
    let x = h[r] ^ b.length ^ h[(r + 1) & 3];
    x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
    x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
    h[r] = x ^ (x >>> 16);
  }
  return new Uint8Array(h.buffer);
}

class Out {
  buf = new Uint8Array(1 << 20);
  n = 0;
  ensure(k: number) {
    if (this.n + k <= this.buf.length) return;
    let s = this.buf.length;
    while (s < this.n + k) s *= 2;
    const b = new Uint8Array(s);
    b.set(this.buf.subarray(0, this.n));
    this.buf = b;
  }
  u64(at: number, x: bigint) {
    new DataView(this.buf.buffer).setBigUint64(at, x, true);
  }
  /** a data block: its size, then the bytes; returns its position as a child */
  data(b: Uint8Array): bigint {
    if (!b.length) return DATA;
    this.ensure(8 + b.length);
    const at = this.n;
    this.u64(at, BigInt(b.length));
    this.buf.set(b, at + 8);
    this.n += 8 + b.length;
    return DATA | BigInt(at);
  }
  /** a group: how many children, then where each is */
  group(kids: bigint[]): bigint {
    if (!kids.length) return 0n;
    this.ensure(8 + kids.length * 8);
    const at = this.n;
    this.u64(at, BigInt(kids.length));
    kids.forEach((k, i) => this.u64(at + 8 + i * 8, k));
    this.n += 8 + kids.length * 8;
    return BigInt(at);
  }
}

/** POD codes: uint8 1, int8 2, uint32 5, int32 6, float32 10, float64 11. */
type Pod = 1 | 2 | 5 | 6 | 10 | 11;
const podBytes = (pod: Pod, v: number[]): Uint8Array => {
  const size = pod === 11 ? 8 : pod === 1 || pod === 2 ? 1 : 4;
  const b = new Uint8Array(v.length * size);
  const dv = new DataView(b.buffer);
  v.forEach((x, i) => (pod === 11 ? dv.setFloat64(i * 8, x, true) : pod === 10 ? dv.setFloat32(i * 4, x, true) : pod === 6 ? dv.setInt32(i * 4, x, true) : pod === 5 ? dv.setUint32(i * 4, x, true) : pod === 2 ? dv.setInt8(i, x) : dv.setUint8(i, x)));
  return b;
};

interface PropW {
  name: string;
  /** 0 compound, 1 scalar, 2 array */
  kind: 0 | 1 | 2;
  pod?: Pod;
  extent?: number;
  /** its samples (all the same: one is kept) */
  samples?: number[][];
  /** time sampling index (0: the default, a sample at time 0) */
  ts?: number;
  meta: string;
  kids?: PropW[];
}
interface ObjW {
  name: string;
  meta: string;
  props: PropW[];
  kids: ObjW[];
}

const metaPrefix = (s: string) => new TextEncoder().encode(s);

function writeProps(o: Out, props: PropW[]): bigint {
  if (!props.length) return 0n;
  const kids: bigint[] = [];
  const head: number[] = [];
  const u32 = (x: number) => head.push(x & 255, (x >>> 8) & 255, (x >>> 16) & 255, (x >>> 24) & 255);
  for (const p of props) {
    const meta = metaPrefix(p.meta);
    const name = metaPrefix(p.name);
    if (p.kind === 0) {
      kids.push(writeProps(o, p.kids ?? []));
      u32(0 | (2 << 2) | (0xff << 20));
      u32(name.length);
      head.push(...name);
      u32(meta.length);
      head.push(...meta);
      continue;
    }
    const S = p.samples ?? [];
    const key = (s: number[]) => s.join(",");
    const constant = S.every((s) => key(s) === key(S[0]));
    const stored = constant ? S.slice(0, 1) : S;
    const ch: bigint[] = [];
    for (const s of stored) {
      const bytes = podBytes(p.pod!, s);
      const d = new Uint8Array(16 + bytes.length);
      d.set(digest(bytes));
      d.set(bytes, 16);
      ch.push(o.data(d));
      if (p.kind === 2) ch.push(DATA); // the dimensions: none (the count follows from the size)
    }
    kids.push(o.group(ch));
    const homog = p.kind === 1 || S.every((s) => s.length === S[0].length);
    let info = p.kind | (2 << 2) | (p.pod! << 4) | ((p.extent ?? 1) << 12) | (0xff << 20);
    if (p.ts) info |= 0x100;
    if (homog) info |= 0x400;
    if (constant) info |= 0x800;
    u32(info >>> 0);
    u32(S.length);
    if (p.ts) u32(p.ts);
    u32(name.length);
    head.push(...name);
    u32(meta.length);
    head.push(...meta);
  }
  kids.push(o.data(Uint8Array.from(head)));
  return o.group(kids);
}

function writeObj(o: Out, ob: ObjW): bigint {
  const kids: bigint[] = [writeProps(o, ob.props)];
  const head: number[] = [];
  for (const k of ob.kids) {
    kids.push(writeObj(o, k));
    const name = metaPrefix(k.name),
      meta = metaPrefix(k.meta);
    const n = name.length,
      m = meta.length;
    head.push(n & 255, (n >>> 8) & 255, (n >>> 16) & 255, n >>> 24, ...name, 0xff, m & 255, (m >>> 8) & 255, (m >>> 16) & 255, m >>> 24, ...meta);
  }
  // this object's own digests (of its properties and of its children)
  const h = digest(Uint8Array.from([...metaPrefix(ob.name), ...head]));
  head.push(...h, ...h);
  kids.push(o.data(Uint8Array.from(head)));
  return o.group(kids);
}

/** An archive of objects under the top one, sampled at `fps` from frame `from`. */
function archive(top: ObjW[], fps: number, from: number, frames: number): Uint8Array {
  const o = new Out();
  o.buf.set([0x4f, 0x67, 0x61, 0x77, 0x61, 0xff, 0x00, 0x01]); // "Ogawa", frozen, version 1
  o.n = 16;
  const ver = o.data(podBytes(6, [0]));
  const lib = o.data(podBytes(6, [10803]));
  const topPos = writeObj(o, { name: "ABC", meta: "", props: [], kids: top });
  const meta = o.data(metaPrefix(`FramesPerTimeUnit=${fps.toFixed(6)};_ai_Application=NekoRMedia;_ai_Description=vertex cache`));
  // time samplings: the default (one sample at 0), and one per frame from `from`
  const tsb = new DataView(new ArrayBuffer(2 * 24));
  tsb.setUint32(0, 1, true);
  tsb.setFloat64(4, 1, true);
  tsb.setUint32(12, 1, true);
  tsb.setFloat64(16, 0, true);
  tsb.setUint32(24, frames, true);
  tsb.setFloat64(28, 1 / fps, true);
  tsb.setUint32(36, 1, true);
  tsb.setFloat64(40, from / fps, true);
  const tsPos = o.data(new Uint8Array(tsb.buffer));
  const im = o.data(new Uint8Array(0));
  const root = o.group([ver, lib, topPos, meta, tsPos, im]);
  o.u64(8, root);
  return o.buf.slice(0, o.n);
}

/** Alembic winds polygons the other way: each face's corners reversed (and the per-corner values with them). */
const rev = (m: MeshData) => m.f.map((f) => f.slice().reverse());

const GEO = "schema=AbcGeom_PolyMesh_v1;schemaBaseType=AbcGeom_GeomBase_v1";

/** The baked vertex cache as an Alembic archive: a PolyMesh per object, its points (and normals) at every frame. */
export function abcBytes(s: Scene3, baked: Baked[], from: number, to: number): Uint8Array {
  const used = new Set<string>();
  const objs: ObjW[] = [];
  const frames = to - from + 1;
  for (const b of baked) {
    let name = b.o.name.replace(/[/\\]/g, "_") || "Mesh";
    for (let k = 1; used.has(name); k++) name = `${b.o.name}_${k}`;
    used.add(name);
    const m0 = b.frames[0].m;
    const sameTopo = b.frames.every((x) => x.m.f.length === m0.f.length && x.m.f.every((f, i) => f.length === m0.f[i].length && f.every((v, j) => v === m0.f[i][j])));
    const all = sameTopo ? b.frames.map((x) => ({ ...m0, v: x.m.v })) : b.frames.map((x) => x.m);
    const ts = frames > 1 ? 1 : 0;
    const props: PropW[] = [
      { name: "P", kind: 2, pod: 10, extent: 3, ts, meta: "geoScope=vtx;interpretation=point", samples: all.map((m) => m.v) },
      { name: ".faceIndices", kind: 2, pod: 6, ts, meta: "", samples: all.map((m) => rev(m).flat()) },
      { name: ".faceCounts", kind: 2, pod: 6, ts, meta: "", samples: all.map((m) => m.f.map((f) => f.length)) },
      {
        name: ".selfBnds",
        kind: 1,
        pod: 11,
        extent: 6,
        ts,
        meta: "interpretation=box",
        samples: all.map((m) => {
          const lo = [Infinity, Infinity, Infinity],
            hi = [-Infinity, -Infinity, -Infinity];
          m.v.forEach((x, i) => ((lo[i % 3] = Math.min(lo[i % 3], x)), (hi[i % 3] = Math.max(hi[i % 3], x))));
          return [...lo, ...hi];
        }),
      },
    ];
    // normals per corner (the smoothing kept), and the UVs, both in the file's corner order
    props.push({
      name: "N",
      kind: 2,
      pod: 10,
      extent: 3,
      ts,
      meta: "arrayExtent=1;geoScope=fvr;interpretation=normal;isGeomParam=true;podExtent=3;podName=float32_t",
      samples: all.map((m) => cornerNormals(m, b.o.smooth ?? 0).flatMap((c) => { const out: number[] = []; for (let k = c.length / 3 - 1; k >= 0; k--) out.push(c[k * 3], c[k * 3 + 1], c[k * 3 + 2]); return out; })),
    });
    if (sameTopo && m0.uv && m0.uv.length === m0.f.length) {
      const vals: number[] = [];
      m0.f.forEach((f, fi) => {
        for (let k = f.length - 1; k >= 0; k--) vals.push(m0.uv![fi][k * 2] ?? 0, m0.uv![fi][k * 2 + 1] ?? 0);
      });
      const um = "arrayExtent=1;geoScope=fvr;interpretation=vector;isGeomParam=true;podExtent=2;podName=float32_t;sourceName=UVMap";
      props.push({
        name: "uv",
        kind: 0,
        meta: um,
        kids: [
          { name: ".vals", kind: 2, pod: 10, extent: 2, ts, meta: um, samples: [vals] },
          { name: ".indices", kind: 2, pod: 5, ts, meta: "", samples: [vals.map((_, i) => i).filter((i) => i < vals.length / 2)] },
        ],
      });
    }
    objs.push({ name, meta: `${GEO};schemaObjTitle=AbcGeom_PolyMesh_v1:.geom`, props: [{ name: ".geom", kind: 0, meta: GEO, kids: props }], kids: [] });
  }
  return archive(objs, s.fps, from, frames);
}
