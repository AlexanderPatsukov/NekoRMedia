// Writing USD: a layer (prims, attributes with values or time samples, relationships, connections) as text (.usda),
// as the binary "Crate" format (.usdc, version 0.8) or packed with its pictures (.usdz); and the scene as such a
// layer: transforms (moving ones sampled per frame), meshes with UVs, normals and blend shapes, UsdPreviewSurface
// materials with their pictures, cameras.
import * as THREE from "three";

// ------------------------------------------------------------ the layer

/** A value: a number, a vector or array (flattened), a token or tokens, a file path. */
export type UVal = number | boolean | string | number[] | string[] | { asset: string };

export interface UAttr {
  name: string;
  /** the USD type name: `point3f[]`, `color3f`, `token`, `asset`, `matrix4d` … */
  type: string;
  v?: UVal;
  samples?: [number, UVal][];
  uniform?: boolean;
  interp?: string;
  /** connected to this property path */
  conn?: string;
}
export interface UPrim {
  name: string;
  type: string;
  attrs: UAttr[];
  rels: { name: string; targets: string[] }[];
  kids: UPrim[];
  api?: string[];
}
export interface ULayer {
  defaultPrim?: string;
  up: "Y" | "Z";
  mpu: number;
  tcps?: number;
  start?: number;
  end?: number;
  roots: UPrim[];
}

export const uprim = (name: string, type: string, kids: UPrim[] = []): UPrim => ({ name, type, attrs: [], rels: [], kids });

/** A USD identifier from any name (unique among `used`). */
export function usdName(name: string, used: Set<string>): string {
  let id = name.replace(/[^A-Za-z0-9_]/g, "_");
  if (!/^[A-Za-z_]/.test(id)) id = `_${id}`;
  let k = id,
    n = 1;
  while (used.has(k)) k = `${id}_${n++}`;
  used.add(k);
  return k;
}

/** Components per element of a type (`point3f[]` → 3; matrices 16). */
const comps = (type: string) => {
  const t = type.replace("[]", "");
  if (t.startsWith("matrix4")) return 16;
  if (t.startsWith("quat")) return 4;
  const m = /(\d)[dfhi]?$/.exec(t);
  return m ? Number(m[1]) : 1;
};

// ------------------------------------------------------------ text (.usda)

const num = (x: number) => (Number.isInteger(x) ? String(x) : String(+x.toPrecision(7)));

function valText(type: string, v: UVal): string {
  if (typeof v === "object" && !Array.isArray(v)) return `@${v.asset}@`;
  const arr = type.endsWith("[]");
  const c = comps(type);
  const one = (x: number[]) => (c === 16 ? `( ${[0, 1, 2, 3].map((r) => `(${x.slice(r * 4, r * 4 + 4).map(num).join(", ")})`).join(", ")} )` : c > 1 ? `(${x.map(num).join(", ")})` : num(x[0]));
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") return num(v);
  if (typeof v === "boolean") return v ? "true" : "false";
  if (v.length && typeof v[0] === "string") return `[${(v as string[]).map((x) => JSON.stringify(x)).join(", ")}]`;
  const n = v as number[];
  if (!arr) return one(n);
  const out: string[] = [];
  for (let i = 0; i < n.length; i += c) out.push(one(n.slice(i, i + c)));
  return `[${out.join(", ")}]`;
}

/** A layer as USD text. */
export function usdaText(L: ULayer): string {
  const out: string[] = ["#usda 1.0", "("];
  if (L.defaultPrim) out.push(`    defaultPrim = "${L.defaultPrim}"`);
  if (L.end !== undefined) out.push(`    endTimeCode = ${num(L.end)}`);
  if (L.tcps) out.push(`    framesPerSecond = ${num(L.tcps)}`);
  out.push(`    metersPerUnit = ${num(L.mpu)}`);
  if (L.start !== undefined) out.push(`    startTimeCode = ${num(L.start)}`);
  if (L.tcps) out.push(`    timeCodesPerSecond = ${num(L.tcps)}`);
  out.push(`    upAxis = "${L.up}"`, ")", "");
  const prim = (p: UPrim, ind: string) => {
    const meta = p.api?.length ? ` (\n${ind}    prepend apiSchemas = [${p.api.map((a) => `"${a}"`).join(", ")}]\n${ind})` : "";
    out.push(`${ind}def ${p.type ? `${p.type} ` : ""}"${p.name}"${meta}`, `${ind}{`);
    const i2 = ind + "    ";
    for (const a of p.attrs) {
      const head = `${i2}${a.uniform ? "uniform " : ""}${a.type} ${a.name}`;
      const im = a.interp ? ` (\n${i2}    interpolation = "${a.interp}"\n${i2})` : "";
      if (a.conn) out.push(`${head}.connect = <${a.conn}>`);
      if (a.samples) {
        out.push(`${head}.timeSamples = {`);
        for (const [t, v] of a.samples) out.push(`${i2}    ${num(t)}: ${valText(a.type, v)},`);
        out.push(`${i2}}${im}`);
      } else if (a.v !== undefined) out.push(`${head} = ${valText(a.type, a.v)}${im}`);
      else if (!a.conn) out.push(`${head}${im}`);
    }
    for (const r of p.rels) out.push(`${i2}rel ${r.name} = ${r.targets.length === 1 ? `<${r.targets[0]}>` : `[${r.targets.map((x) => `<${x}>`).join(", ")}]`}`);
    for (const k of p.kids) {
      out.push("");
      prim(k, i2);
    }
    out.push(`${ind}}`);
  };
  for (const r of L.roots) {
    prim(r, "");
    out.push("");
  }
  return out.join("\n");
}

// ------------------------------------------------------------ binary (.usdc)

/** LZ4 as TfFastCompression wants it: no chunks, one block of plain literals (valid, if not small). */
function fastCompress(src: Uint8Array): Uint8Array {
  const n = src.length;
  const ext = n >= 15 ? Math.floor((n - 15) / 255) + 1 : 0;
  const out = new Uint8Array(2 + ext + n);
  let p = 0;
  out[p++] = 0; // no chunks
  out[p++] = Math.min(15, n) << 4;
  if (n >= 15) {
    let r = n - 15;
    while (r >= 255) (out[p++] = 255), (r -= 255);
    out[p++] = r;
  }
  out.set(src, p);
  return out.subarray(0, p + n);
}

/** USD's integer compression with every delta written as 32 bits (the plainest form it reads). */
function packInts(a: ArrayLike<number>): Uint8Array {
  const n = a.length;
  const codes = (n * 2 + 7) >> 3;
  const b = new Uint8Array(4 + codes + n * 4);
  const dv = new DataView(b.buffer);
  dv.setInt32(0, 0, true);
  b.fill(0xff, 4, 4 + codes);
  let prev = 0;
  for (let i = 0; i < n; i++) {
    dv.setInt32(4 + codes + i * 4, (a[i] - prev) | 0, true);
    prev = a[i];
  }
  return fastCompress(b);
}

const T = { Bool: 1, Int: 3, Float: 8, Double: 9, String: 10, Token: 11, AssetPath: 12, Matrix4d: 15, Quatf: 17, Vec2f: 20, Vec3d: 23, Vec3f: 24, Vec4f: 28, TokenListOp: 32, PathListOp: 34, TokenVector: 41, Specifier: 42, Variability: 44, TimeSamples: 46, DoubleVector: 48 } as const;

/** The crate type of a USD type name. */
function crateType(type: string): number {
  const t = type.replace("[]", "");
  if (t === "asset") return T.AssetPath;
  if (t === "token") return T.Token;
  if (t === "string") return T.String;
  if (t === "bool") return T.Bool;
  if (t === "int") return T.Int;
  if (t === "float" || t === "half") return T.Float;
  if (t === "double" || t === "timecode") return T.Double;
  if (t.startsWith("matrix4")) return T.Matrix4d;
  if (t.startsWith("quat")) return T.Quatf;
  const c = comps(t);
  if (/\dd$/.test(t) || t.startsWith("double")) return c === 3 ? T.Vec3d : T.Double;
  return c === 2 ? T.Vec2f : c === 3 ? T.Vec3f : c === 4 ? T.Vec4f : T.Float;
}

class Bytes {
  buf = new Uint8Array(1 << 16);
  n = 0;
  private grow(k: number) {
    if (this.n + k <= this.buf.length) return;
    let s = this.buf.length;
    while (s < this.n + k) s *= 2;
    const b = new Uint8Array(s);
    b.set(this.buf.subarray(0, this.n));
    this.buf = b;
  }
  private dv(k: number) {
    this.grow(k);
    return new DataView(this.buf.buffer, this.n, k);
  }
  u8(x: number) {
    this.grow(1);
    this.buf[this.n++] = x;
  }
  u32(x: number) {
    this.dv(4).setUint32(0, x >>> 0, true);
    this.n += 4;
  }
  i32(x: number) {
    this.dv(4).setInt32(0, x, true);
    this.n += 4;
  }
  u64(x: number) {
    this.dv(8).setBigUint64(0, BigInt(x), true);
    this.n += 8;
  }
  i64(x: number) {
    this.dv(8).setBigInt64(0, BigInt(x), true);
    this.n += 8;
  }
  f32(x: number) {
    this.dv(4).setFloat32(0, x, true);
    this.n += 4;
  }
  f64(x: number) {
    this.dv(8).setFloat64(0, x, true);
    this.n += 8;
  }
  bytes(b: Uint8Array) {
    this.grow(b.length);
    this.buf.set(b, this.n);
    this.n += b.length;
  }
  str(s: string, len: number) {
    const b = new TextEncoder().encode(s);
    for (let i = 0; i < len; i++) this.u8(b[i] ?? 0);
  }
  out() {
    return this.buf.slice(0, this.n);
  }
}

/** A layer in the binary format. */
export function usdcBytes(L: ULayer): Uint8Array {
  const tokens: string[] = [];
  const tokIx = new Map<string, number>();
  const tok = (s: string) => {
    let i = tokIx.get(s);
    if (i === undefined) tokIx.set(s, (i = tokens.length)), tokens.push(s);
    return i;
  };
  tok(";-)"); // index 0 is never a property name (a property's index is written negative)
  const strings: number[] = [];
  const strIx = new Map<string, number>();
  const str = (s: string) => {
    let i = strIx.get(s);
    if (i === undefined) strIx.set(s, (i = strings.length)), strings.push(tok(s));
    return i;
  };
  const paths: string[] = [];
  const pathIx = new Map<string, number>();
  const path = (p: string) => {
    let i = pathIx.get(p);
    if (i === undefined) pathIx.set(p, (i = paths.length)), paths.push(p);
    return i;
  };
  const D = new Bytes();
  D.str("PXR-USDC", 8);
  for (const b of [0, 8, 0, 0, 0, 0, 0, 0]) D.u8(b);
  D.u64(0); // the table of contents, filled in at the end
  for (let i = 0; i < 8; i++) D.u64(0);

  /** a value rep: [low 32, high 32] */
  type Rep = [number, number];
  const rep = (type: number, payload: number, flags: { array?: boolean; inline?: boolean } = {}): Rep => [payload >>> 0, (flags.array ? 0x80000000 : 0) | (flags.inline ? 0x40000000 : 0) | (type << 16) | Math.floor(payload / 2 ** 32)];
  const inl = (type: number, x: number) => rep(type, x, { inline: true });
  const elem = (k: number, x: number) => (k === T.Double || k === T.Matrix4d || k === T.Vec3d ? D.f64(x) : k === T.Int ? D.i32(x) : D.f32(x));
  const value = (type: string, v: UVal): Rep => {
    const k = crateType(type);
    if (typeof v === "object" && !Array.isArray(v)) return inl(T.AssetPath, tok(v.asset));
    if (type.endsWith("[]")) {
      const a = v as (number | string)[];
      if (!a.length) return rep(k, 0, { array: true });
      const at = D.n;
      if (k === T.Token || k === T.AssetPath || k === T.String) {
        D.u64(a.length);
        for (const x of a as string[]) D.u32(k === T.String ? str(x) : tok(x));
      } else {
        const c = comps(type);
        D.u64(a.length / c);
        for (const x of a as number[]) elem(k, x);
      }
      return rep(k, at, { array: true });
    }
    if (typeof v === "string") return k === T.String ? inl(T.String, str(v)) : inl(k === T.AssetPath ? T.AssetPath : T.Token, tok(v));
    if (typeof v === "boolean") return inl(T.Bool, v ? 1 : 0);
    if (typeof v === "number") {
      if (k === T.Int) return inl(T.Int, v | 0);
      if (k === T.Float) return inl(T.Float, new Uint32Array(Float32Array.of(v).buffer)[0]);
      const at = D.n;
      D.f64(v);
      return rep(T.Double, at);
    }
    const at = D.n;
    for (const x of v as number[]) elem(k, x);
    return rep(k, at);
  };
  const tokVec = (a: string[]): Rep => {
    const at = D.n;
    D.u64(a.length);
    for (const x of a) D.u32(tok(x));
    return rep(T.TokenVector, at);
  };
  const dbl = (x: number): Rep => {
    const at = D.n;
    D.f64(x);
    return rep(T.Double, at);
  };
  const listOp = (type: number, items: number[]): Rep => {
    const at = D.n;
    D.u8(32); // prepended items
    D.u64(items.length);
    for (const x of items) D.u32(x);
    return rep(type, at);
  };
  const samples = (type: string, s: [number, UVal][]): Rep => {
    const reps = s.map(([, v]) => value(type, v));
    const timesAt = D.n;
    D.u64(s.length);
    for (const [t] of s) D.f64(t);
    const at = D.n;
    D.i64(8);
    const tr = rep(T.DoubleVector, timesAt);
    D.u32(tr[0]);
    D.u32(tr[1]);
    D.i64(8);
    D.u64(s.length);
    for (const r of reps) D.u32(r[0]), D.u32(r[1]);
    return rep(T.TimeSamples, at);
  };

  // fields (token, rep), shared when the same; field sets; specs
  const fieldTok: number[] = [],
    fieldRep: Rep[] = [];
  const fieldIx = new Map<string, number>();
  const field = (name: string, r: Rep) => {
    const key = `${tok(name)}:${r[0]}:${r[1]}`;
    let i = fieldIx.get(key);
    if (i === undefined) fieldIx.set(key, (i = fieldTok.length)), fieldTok.push(tok(name)), fieldRep.push(r);
    return i;
  };
  const fieldSets: number[] = [];
  const specs: [number, number, number][] = [];
  const spec = (p: string, type: number, fields: number[]) => {
    const fs = fieldSets.length;
    fieldSets.push(...fields, -1);
    specs.push([path(p), fs, type]);
  };
  const tree: { p: string; el: number; kids: unknown[] } = { p: "/", el: 0, kids: [] };
  type Node = typeof tree;
  const nodeOf = (parent: Node, p: string, el: number): Node => {
    const n: Node = { p, el, kids: [] };
    parent.kids.push(n);
    return n;
  };

  const rootFields = [
    ...(L.defaultPrim ? [field("defaultPrim", inl(T.Token, tok(L.defaultPrim)))] : []),
    field("upAxis", inl(T.Token, tok(L.up))),
    field("metersPerUnit", dbl(L.mpu)),
    ...(L.tcps ? [field("timeCodesPerSecond", dbl(L.tcps)), field("framesPerSecond", dbl(L.tcps))] : []),
    ...(L.start !== undefined ? [field("startTimeCode", dbl(L.start))] : []),
    ...(L.end !== undefined ? [field("endTimeCode", dbl(L.end))] : []),
    field("primChildren", tokVec(L.roots.map((r) => r.name))),
  ];
  spec("/", 7, rootFields);
  const walk = (p: UPrim, at: string, parent: Node) => {
    const me = at === "/" ? `/${p.name}` : `${at}/${p.name}`;
    const node = nodeOf(parent, me, tok(p.name));
    const props = [...p.attrs.map((a) => a.name), ...p.rels.map((r) => r.name)];
    const f = [field("specifier", inl(T.Specifier, 0))];
    if (p.type) f.push(field("typeName", inl(T.Token, tok(p.type))));
    if (p.api?.length) f.push(field("apiSchemas", listOp(T.TokenListOp, p.api.map(tok))));
    if (props.length) f.push(field("properties", tokVec(props)));
    if (p.kids.length) f.push(field("primChildren", tokVec(p.kids.map((k) => k.name))));
    spec(me, 6, f);
    for (const a of p.attrs) {
      const ap = `${me}.${a.name}`;
      nodeOf(node, ap, -tok(a.name));
      const af = [field("typeName", inl(T.Token, tok(a.type)))];
      if (a.uniform) af.push(field("variability", inl(T.Variability, 1)));
      if (a.v !== undefined) af.push(field("default", value(a.type, a.v)));
      if (a.samples) af.push(field("timeSamples", samples(a.type, a.samples)));
      if (a.interp) af.push(field("interpolation", inl(T.Token, tok(a.interp))));
      if (a.conn) af.push(field("connectionPaths", listOp(T.PathListOp, [path(a.conn)])));
      spec(ap, 1, af);
    }
    for (const r of p.rels) {
      const rp = `${me}.${r.name}`;
      nodeOf(node, rp, -tok(r.name));
      spec(rp, 8, [field("variability", inl(T.Variability, 1)), field("targetPaths", listOp(T.PathListOp, r.targets.map(path)))]);
    }
    for (const k of p.kids) walk(k, me, node);
  };
  for (const r of L.roots) walk(r, "/", tree);
  // the targets and connections named are paths too (they are already in the tree when they are on this layer)

  // the path tree, depth first: each entry's jump says whether a child follows and where its next sibling is
  path("/");
  const pIdx: number[] = [],
    pEl: number[] = [],
    pJump: number[] = [];
  const emit = (n: Node, sib: boolean) => {
    const i = pIdx.length;
    pIdx.push(path(n.p));
    pEl.push(n.el);
    pJump.push(0);
    const kids = n.kids as Node[];
    kids.forEach((k, j) => emit(k, j < kids.length - 1));
    pJump[i] = kids.length ? (sib ? pIdx.length - i : -1) : sib ? 0 : -2;
  };
  emit(tree, false);

  // the sections
  const toc: [string, number, number][] = [];
  const section = (name: string, write: () => void) => {
    const at = D.n;
    write();
    toc.push([name, at, D.n - at]);
  };
  const ints = (a: ArrayLike<number>) => {
    const c = packInts(a);
    D.u64(c.length);
    D.bytes(c);
  };
  section("TOKENS", () => {
    const raw = new TextEncoder().encode(tokens.map((x) => `${x}\0`).join(""));
    const c = fastCompress(raw);
    D.u64(tokens.length);
    D.u64(raw.length);
    D.u64(c.length);
    D.bytes(c);
  });
  section("STRINGS", () => {
    D.u64(strings.length);
    for (const s of strings) D.u32(s);
  });
  section("FIELDS", () => {
    D.u64(fieldTok.length);
    ints(fieldTok);
    const r = new Uint8Array(fieldRep.length * 8);
    const dv = new DataView(r.buffer);
    fieldRep.forEach(([lo, hi], i) => (dv.setUint32(i * 8, lo, true), dv.setUint32(i * 8 + 4, hi, true)));
    const c = fastCompress(r);
    D.u64(c.length);
    D.bytes(c);
  });
  section("FIELDSETS", () => {
    D.u64(fieldSets.length);
    ints(fieldSets);
  });
  section("PATHS", () => {
    D.u64(paths.length);
    D.u64(pIdx.length);
    ints(pIdx);
    ints(pEl);
    ints(pJump);
  });
  section("SPECS", () => {
    D.u64(specs.length);
    ints(specs.map((x) => x[0]));
    ints(specs.map((x) => x[1]));
    ints(specs.map((x) => x[2]));
  });
  const tocAt = D.n;
  D.u64(toc.length);
  for (const [name, at, size] of toc) {
    D.str(name, 16);
    D.u64(at);
    D.u64(size);
  }
  const out = D.out();
  new DataView(out.buffer).setBigUint64(16, BigInt(tocAt), true);
  return out;
}

// ------------------------------------------------------------ packages (.usdz)

let crcTable: Uint32Array | null = null;
function crc32(b: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A .usdz: a zip that stores its files as they are, each one's data starting on a 64-byte boundary. */
export function usdzBytes(files: [string, Uint8Array][]): Uint8Array {
  const D = new Bytes();
  const central: { name: Uint8Array; crc: number; size: number; at: number }[] = [];
  for (const [name, data] of files) {
    const nm = new TextEncoder().encode(name);
    const at = D.n;
    // padding in the extra field so the data lands on 64 bytes
    let pad = (64 - ((at + 30 + nm.length + 4) % 64)) % 64;
    const crc = crc32(data);
    D.u32(0x04034b50);
    D.u8(10), D.u8(0); // version
    D.u8(0), D.u8(0); // flags
    D.u8(0), D.u8(0); // stored
    D.u32(0); // time, date
    D.u32(crc);
    D.u32(data.length);
    D.u32(data.length);
    D.u8(nm.length & 255), D.u8(nm.length >> 8);
    D.u8((pad + 4) & 255), D.u8((pad + 4) >> 8);
    D.bytes(nm);
    D.u8(0x86), D.u8(0x19); // the padding's own id
    D.u8(pad & 255), D.u8(pad >> 8);
    while (pad--) D.u8(0);
    D.bytes(data);
    central.push({ name: nm, crc, size: data.length, at });
  }
  const cdAt = D.n;
  for (const c of central) {
    D.u32(0x02014b50);
    D.u8(10), D.u8(0), D.u8(10), D.u8(0); // made by, needed
    D.u8(0), D.u8(0), D.u8(0), D.u8(0); // flags, stored
    D.u32(0);
    D.u32(c.crc);
    D.u32(c.size);
    D.u32(c.size);
    D.u8(c.name.length & 255), D.u8(c.name.length >> 8);
    for (let i = 0; i < 12; i++) D.u8(0); // extra, comment, disk, attributes (internal 2 + external 4)
    D.u32(c.at);
    D.bytes(c.name);
  }
  const cdSize = D.n - cdAt;
  D.u32(0x06054b50);
  D.u32(0);
  D.u8(central.length & 255), D.u8(central.length >> 8), D.u8(central.length & 255), D.u8(central.length >> 8);
  D.u32(cdSize);
  D.u32(cdAt);
  D.u8(0), D.u8(0);
  return D.out();
}

// ------------------------------------------------------------ helpers for the scene

/** A matrix as USD writes it (row vectors: the translation in the last row, which is three's own order). */
export const usdMatrix = (M: THREE.Matrix4): number[] => M.toArray().slice();
