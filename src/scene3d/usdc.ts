// Binary USD (.usdc, the "Crate" format, version 0.4 and later; also the first .usdc inside a .usdz): the tokens,
// paths, fields and specs it packs (LZ4 and USD's integer compression), and the values the meshes need: numbers,
// vectors, matrices, tokens, arrays (compressed or not), time samples, list ops (references, payloads, relationship
// targets, connections) and variant selections. The arcs are followed by usdcomp.ts.
import type { UsdArc, UsdAttr, UsdNode, UsdStage } from "./cache";

// ------------------------------------------------------------ LZ4 and USD's compression

function lz4Into(src: Uint8Array, dst: Uint8Array, d: number): number {
  let s = 0;
  while (s < src.length) {
    const tok = src[s++];
    let lit = tok >> 4;
    if (lit === 15) {
      let b: number;
      do lit += b = src[s++];
      while (b === 255);
    }
    dst.set(src.subarray(s, s + lit), d);
    s += lit;
    d += lit;
    if (s >= src.length) break;
    const off = src[s] | (src[s + 1] << 8);
    s += 2;
    let ml = tok & 15;
    if (ml === 15) {
      let b: number;
      do ml += b = src[s++];
      while (b === 255);
    }
    ml += 4;
    let m = d - off;
    if (m < 0) throw new Error("bad LZ4 data");
    for (let i = 0; i < ml; i++) dst[d++] = dst[m++];
  }
  return d;
}

/** TfFastCompression: a chunk count, then one LZ4 block (none) or the chunks with their sizes. */
function fastDecompress(src: Uint8Array, size: number): Uint8Array {
  const out = new Uint8Array(size);
  const n = src[0];
  if (!n) return out.subarray(0, lz4Into(src.subarray(1), out, 0));
  const dv = new DataView(src.buffer, src.byteOffset, src.byteLength);
  let p = 1,
    d = 0;
  for (let i = 0; i < n; i++) {
    const sz = dv.getInt32(p, true);
    p += 4;
    d = lz4Into(src.subarray(p, p + sz), out, d);
    p += sz;
  }
  return out.subarray(0, d);
}

/** USD's integer compression (32 or 64 bit): the most common delta, 2-bit codes, then the other deltas by size. */
function decodeInts(buf: Uint8Array, n: number, wide: boolean): Float64Array {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const out = new Float64Array(n);
  let p = 0;
  const common = wide ? Number(dv.getBigInt64(0, true)) : dv.getInt32(0, true);
  p += wide ? 8 : 4;
  const codes = p;
  p += (n * 2 + 7) >> 3;
  let prev = 0;
  for (let i = 0; i < n; i++) {
    const code = (buf[codes + (i >> 2)] >> ((i & 3) * 2)) & 3;
    let dlt: number;
    if (code === 0) dlt = common;
    else if (code === 1) (dlt = wide ? dv.getInt16(p, true) : dv.getInt8(p)), (p += wide ? 2 : 1);
    else if (code === 2) (dlt = wide ? dv.getInt32(p, true) : dv.getInt16(p, true)), (p += wide ? 4 : 2);
    else (dlt = wide ? Number(dv.getBigInt64(p, true)) : dv.getInt32(p, true)), (p += wide ? 8 : 4);
    prev += dlt;
    if (!wide) prev |= 0;
    out[i] = prev;
  }
  return out;
}

// ------------------------------------------------------------ the file

const T = {
  Bool: 1, UChar: 2, Int: 3, UInt: 4, Int64: 5, UInt64: 6, Half: 7, Float: 8, Double: 9, String: 10, Token: 11, AssetPath: 12,
  Matrix2d: 13, Matrix3d: 14, Matrix4d: 15, Quatd: 16, Quatf: 17, Quath: 18,
  Vec2d: 19, Vec2f: 20, Vec2h: 21, Vec2i: 22, Vec3d: 23, Vec3f: 24, Vec3h: 25, Vec3i: 26, Vec4d: 27, Vec4f: 28, Vec4h: 29, Vec4i: 30,
  Dictionary: 31, TokenListOp: 32, StringListOp: 33, PathListOp: 34, ReferenceListOp: 35, IntListOp: 36,
  PathVector: 40, TokenVector: 41, Specifier: 42, Permission: 43, Variability: 44, VariantSelectionMap: 45, TimeSamples: 46, Payload: 47,
  DoubleVector: 48, StringVector: 50, ValueBlock: 51, PayloadListOp: 55, TimeCode: 56,
} as const;

/** Components and element kind of the vector-like types. */
const SHAPE: Record<number, [number, "d" | "f" | "h" | "i"]> = {
  [T.Matrix2d]: [4, "d"], [T.Matrix3d]: [9, "d"], [T.Matrix4d]: [16, "d"], [T.Quatd]: [4, "d"], [T.Quatf]: [4, "f"], [T.Quath]: [4, "h"],
  [T.Vec2d]: [2, "d"], [T.Vec2f]: [2, "f"], [T.Vec2h]: [2, "h"], [T.Vec2i]: [2, "i"], [T.Vec3d]: [3, "d"], [T.Vec3f]: [3, "f"], [T.Vec3h]: [3, "h"], [T.Vec3i]: [3, "i"],
  [T.Vec4d]: [4, "d"], [T.Vec4f]: [4, "f"], [T.Vec4h]: [4, "h"], [T.Vec4i]: [4, "i"],
  [T.Double]: [1, "d"], [T.Float]: [1, "f"], [T.Half]: [1, "h"], [T.Int]: [1, "i"], [T.TimeCode]: [1, "d"],
};

function half(h: number): number {
  const s = h & 0x8000 ? -1 : 1,
    e = (h >> 10) & 31,
    f = h & 1023;
  if (!e) return s * f * 2 ** -24;
  if (e === 31) return f ? NaN : s * Infinity;
  return s * (1 + f / 1024) * 2 ** (e - 15);
}

/** A value: a number, a string, numbers (vectors, matrices, arrays of them flattened), strings, or time samples. */
export type CrateValue =
  | number
  | boolean
  | string
  | number[]
  | string[]
  | { samples: [number, CrateValue][] }
  /** a list op's items (explicit, added, prepended and appended; deleted ones left out) */
  | { list: (string | number | UsdArc)[] }
  | { map: Record<string, string> }
  | null
  | undefined;

export interface CrateSpec {
  path: string;
  /** 1 attribute, 6 prim, 7 the pseudo-root, 8 relationship … */
  type: number;
  fields: Map<string, () => CrateValue>;
}

export class Crate {
  private dv: DataView;
  private ver: [number, number, number];
  tokens: string[] = [];
  strings: number[] = [];
  private fieldTok: Float64Array = new Float64Array();
  private fieldRep: [number, number][] = [];
  private fieldSets: Float64Array = new Float64Array();
  paths: string[] = [];
  specs: CrateSpec[] = [];

  constructor(private buf: Uint8Array) {
    this.dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    if (new TextDecoder().decode(buf.subarray(0, 8)) !== "PXR-USDC") throw new Error("not a binary USD file");
    this.ver = [buf[8], buf[9], buf[10]];
    if (this.ver[0] === 0 && this.ver[1] < 4) throw new Error(`USD crate ${this.ver.join(".")} is too old (0.4.0 and later are read)`);
    const toc = this.u64(16);
    const n = this.u64(toc);
    const sec = new Map<string, number>();
    for (let i = 0; i < n; i++) {
      const at = toc + 8 + i * 32;
      let e = at;
      while (e < at + 16 && buf[e]) e++;
      sec.set(new TextDecoder().decode(buf.subarray(at, e)), this.u64(at + 16));
    }
    const need = (k: string) => {
      const v = sec.get(k);
      if (v === undefined) throw new Error(`the USD file has no ${k}`);
      return v;
    };
    this.readTokens(need("TOKENS"));
    this.readStrings(need("STRINGS"));
    this.readFields(need("FIELDS"));
    this.readFieldSets(need("FIELDSETS"));
    this.readPaths(need("PATHS"));
    this.readSpecs(need("SPECS"));
  }

  private u64(p: number) {
    return Number(this.dv.getBigUint64(p, true));
  }
  private atLeast(a: number, b: number) {
    return this.ver[0] > 0 || this.ver[1] > a || (this.ver[1] === a && this.ver[2] >= b);
  }

  /** Compressed integers at `p` (their compressed size first); returns them and where the data ends. */
  private ints(p: number, n: number, wide = false): [Float64Array, number] {
    const size = this.u64(p);
    const raw = fastDecompress(this.buf.subarray(p + 8, p + 8 + size), (wide ? 8 : 4) + ((n * 2 + 7) >> 3) + n * (wide ? 8 : 4));
    return [decodeInts(raw, n, wide), p + 8 + size];
  }

  private readTokens(p: number) {
    const n = this.u64(p);
    const un = this.u64(p + 8),
      cn = this.u64(p + 16);
    const raw = fastDecompress(this.buf.subarray(p + 24, p + 24 + cn), un);
    const td = new TextDecoder();
    let s = 0;
    for (let i = 0; i < n; i++) {
      let e = s;
      while (e < raw.length && raw[e]) e++;
      this.tokens.push(td.decode(raw.subarray(s, e)));
      s = e + 1;
    }
  }
  private readStrings(p: number) {
    const n = this.u64(p);
    for (let i = 0; i < n; i++) this.strings.push(this.dv.getUint32(p + 8 + i * 4, true));
  }
  private readFields(p: number) {
    const n = this.u64(p);
    let q: number;
    [this.fieldTok, q] = this.ints(p + 8, n);
    const size = this.u64(q);
    const reps = fastDecompress(this.buf.subarray(q + 8, q + 8 + size), n * 8);
    const rv = new DataView(reps.buffer, reps.byteOffset, reps.byteLength);
    for (let i = 0; i < n; i++) this.fieldRep.push([rv.getUint32(i * 8, true), rv.getUint32(i * 8 + 4, true)]);
  }
  private readFieldSets(p: number) {
    const n = this.u64(p);
    [this.fieldSets] = this.ints(p + 8, n);
  }
  private readPaths(p: number) {
    const n = this.u64(p);
    const m = this.u64(p + 8);
    let q = p + 16;
    let idx: Float64Array, el: Float64Array, jump: Float64Array;
    [idx, q] = this.ints(q, m);
    [el, q] = this.ints(q, m);
    [jump] = this.ints(q, m);
    this.paths = new Array(n).fill("");
    const join = (parent: string, tok: string, prop: boolean) => (prop ? `${parent}.${tok}` : parent === "/" ? `/${tok}` : `${parent}/${tok}`);
    // the tree as written: each entry may have a child (the next entry) and a sibling (`jump` entries on)
    const stack: [number, string][] = [[0, ""]];
    while (stack.length) {
      let [cur, parent] = stack.pop()!;
      let more = true;
      while (more) {
        const i = cur++;
        let me: string;
        if (!parent) me = parent = "/";
        else {
          const t = el[i];
          me = join(parent, this.tokens[Math.abs(t)], t < 0);
        }
        this.paths[idx[i]] = me;
        const hasChild = jump[i] > 0 || jump[i] === -1,
          hasSib = jump[i] >= 0;
        if (hasChild) {
          if (hasSib) stack.push([i + jump[i], parent]);
          parent = me;
        }
        more = hasChild || hasSib;
      }
    }
  }
  private readSpecs(p: number) {
    const n = this.u64(p);
    let q = p + 8;
    let pi: Float64Array, fs: Float64Array, ty: Float64Array;
    [pi, q] = this.ints(q, n);
    [fs, q] = this.ints(q, n);
    [ty] = this.ints(q, n);
    for (let i = 0; i < n; i++) {
      const fields = new Map<string, () => CrateValue>();
      for (let j = fs[i]; j < this.fieldSets.length && this.fieldSets[j] >= 0; j++) {
        const f = this.fieldSets[j];
        const rep = this.fieldRep[f];
        fields.set(this.tokens[this.fieldTok[f]], () => this.value(rep[0], rep[1]));
      }
      this.specs.push({ path: this.paths[pi[i]], type: ty[i], fields });
    }
  }

  private str(i: number) {
    return this.tokens[this.strings[i]] ?? "";
  }

  /** Unpacks a value from its rep (low and high 32 bits). */
  value(lo: number, hi: number): CrateValue {
    const isArray = !!(hi & 0x80000000),
      inline = !!(hi & 0x40000000),
      comp = !!(hi & 0x20000000);
    const type = (hi >>> 16) & 255;
    const payload = lo + (hi & 0xffff) * 2 ** 32;
    if (type === T.ValueBlock) return null;
    if (inline) {
      const f32 = () => new Float32Array(Uint32Array.of(lo).buffer)[0];
      switch (type) {
        case T.Bool:
          return !!lo;
        case T.UChar:
        case T.UInt:
        case T.Specifier:
        case T.Permission:
        case T.Variability:
          return lo >>> 0;
        case T.Int:
          return lo | 0;
        case T.Float:
        case T.Double:
        case T.TimeCode:
          return f32();
        case T.Half:
          return half(lo & 0xffff);
        case T.Token:
        case T.AssetPath:
          return this.tokens[lo] ?? "";
        case T.String:
          return this.str(lo);
      }
      const sh = SHAPE[type];
      if (sh) {
        const b = (i: number) => ((lo >>> (8 * i)) << 24) >> 24;
        if (type === T.Matrix2d || type === T.Matrix3d || type === T.Matrix4d) {
          const d = Math.round(Math.sqrt(sh[0]));
          const m = new Array(sh[0]).fill(0);
          for (let i = 0; i < d; i++) m[i * d + i] = b(i);
          return m;
        }
        return Array.from({ length: sh[0] }, (_, i) => b(i));
      }
      return undefined;
    }
    const p = payload;
    if (isArray) return this.array(type, p, comp);
    switch (type) {
      case T.Int64:
        return Number(this.dv.getBigInt64(p, true));
      case T.UInt64:
        return this.u64(p);
      case T.Double:
      case T.TimeCode:
        return this.dv.getFloat64(p, true);
      case T.TokenVector: {
        const n = this.u64(p);
        return Array.from({ length: n }, (_, i) => this.tokens[this.dv.getUint32(p + 8 + i * 4, true)] ?? "");
      }
      case T.PathVector: {
        const n = this.u64(p);
        return Array.from({ length: n }, (_, i) => this.paths[this.dv.getUint32(p + 8 + i * 4, true)] ?? "");
      }
      case T.DoubleVector: {
        const n = this.u64(p);
        return Array.from({ length: n }, (_, i) => this.dv.getFloat64(p + 8 + i * 8, true));
      }
      case T.StringVector: {
        const n = this.u64(p);
        return Array.from({ length: n }, (_, i) => this.str(this.dv.getUint32(p + 8 + i * 4, true)));
      }
      case T.TokenListOp:
      case T.StringListOp:
      case T.PathListOp:
      case T.IntListOp:
      case T.ReferenceListOp:
      case T.PayloadListOp:
        return { list: this.listOp(type, p) };
      case T.Payload:
        return { list: [this.arcAt(p, false)[0]] };
      case T.VariantSelectionMap: {
        const n = this.u64(p);
        const map: Record<string, string> = {};
        for (let i = 0; i < n; i++) map[this.str(this.dv.getUint32(p + 8 + i * 8, true))] = this.str(this.dv.getUint32(p + 12 + i * 8, true));
        return { map };
      }
      case T.TimeSamples: {
        // a jump to the times' rep, then a jump to the values' reps
        let q = p + Number(this.dv.getBigInt64(p, true));
        const times = this.value(this.dv.getUint32(q, true), this.dv.getUint32(q + 4, true)) as number[] | undefined;
        q += 8;
        q += Number(this.dv.getBigInt64(q, true));
        const n = this.u64(q);
        const samples: [number, CrateValue][] = [];
        for (let i = 0; i < n; i++) samples.push([times?.[i] ?? i, this.value(this.dv.getUint32(q + 8 + i * 8, true), this.dv.getUint32(q + 12 + i * 8, true))]);
        return { samples };
      }
    }
    const sh = SHAPE[type];
    if (sh) return this.elems(p, sh[0], sh[1]);
    return undefined;
  }

  /** A reference or payload at `q`: its file, its prim, its layer offset (and a reference's custom data, which must be empty). */
  private arcAt(q: number, ref: boolean): [UsdArc, number, boolean] {
    const asset = this.str(this.dv.getUint32(q, true));
    const pi = this.dv.getUint32(q + 4, true);
    const prim = this.paths[pi] || undefined;
    q += 8;
    if (ref || this.atLeast(8, 0)) q += 16;
    let ok = true;
    if (ref) {
      ok = this.u64(q) === 0;
      q += 8;
    }
    return [{ asset, prim: prim === "/" ? undefined : prim }, q, ok];
  }

  /** A list op: a header of which lists it has, then each list (explicit, added, prepended, appended, deleted, ordered). */
  private listOp(type: number, p: number): (string | number | UsdArc)[] {
    const h = this.buf[p];
    let q = p + 1;
    const out: (string | number | UsdArc)[] = [];
    for (const bit of [2, 4, 32, 64, 8, 16]) {
      if (!(h & bit)) continue;
      const n = this.u64(q);
      q += 8;
      for (let i = 0; i < n; i++) {
        let item: string | number | UsdArc;
        if (type === T.ReferenceListOp || type === T.PayloadListOp) {
          let ok: boolean;
          [item, q, ok] = this.arcAt(q, type === T.ReferenceListOp);
          if (bit !== 8 && bit !== 16) out.push(item);
          if (!ok) return out;
          continue;
        }
        const x = this.dv.getUint32(q, true);
        q += 4;
        item = type === T.PathListOp ? this.paths[x] : type === T.TokenListOp ? (this.tokens[x] ?? "") : type === T.StringListOp ? this.str(x) : x | 0;
        if (bit !== 8 && bit !== 16) out.push(item);
      }
    }
    return out;
  }

  private elems(p: number, n: number, k: "d" | "f" | "h" | "i"): number[] {
    const out = new Array<number>(n);
    for (let i = 0; i < n; i++) out[i] = k === "d" ? this.dv.getFloat64(p + i * 8, true) : k === "f" ? this.dv.getFloat32(p + i * 4, true) : k === "h" ? half(this.dv.getUint16(p + i * 2, true)) : this.dv.getInt32(p + i * 4, true);
    return out;
  }

  private array(type: number, p: number, comp: boolean): CrateValue {
    if (!p) return [];
    const wideCount = this.atLeast(7, 0);
    const n = wideCount ? this.u64(p) : this.dv.getUint32(p, true);
    let q = p + (wideCount ? 8 : 4);
    if (type === T.Token || type === T.String || type === T.AssetPath) return Array.from({ length: n }, (_, i) => (type === T.String ? this.str(this.dv.getUint32(q + i * 4, true)) : (this.tokens[this.dv.getUint32(q + i * 4, true)] ?? "")));
    if (type === T.Bool || type === T.UChar) return Array.from(this.buf.subarray(q, q + n));
    const intLike = type === T.Int || type === T.UInt || type === T.Int64 || type === T.UInt64;
    const wide = type === T.Int64 || type === T.UInt64;
    if (comp && n >= 16 && intLike) return Array.from(this.ints(q, n, wide)[0]);
    if (comp && n >= 16 && (type === T.Float || type === T.Double || type === T.Half)) {
      const code = String.fromCharCode(this.buf[q]);
      q += 1;
      if (code === "i") return Array.from(this.ints(q, n)[0]);
      if (code === "t") {
        const lutN = this.dv.getUint32(q, true);
        q += 4;
        const k = type === T.Double ? "d" : type === T.Float ? "f" : "h";
        const lut = this.elems(q, lutN, k);
        q += lutN * (k === "d" ? 8 : k === "f" ? 4 : 2);
        const idx = this.ints(q, n)[0];
        return Array.from(idx, (i) => lut[i]);
      }
      throw new Error("unknown USD float compression");
    }
    if (type === T.UInt) return Array.from({ length: n }, (_, i) => this.dv.getUint32(q + i * 4, true));
    if (wide) return Array.from({ length: n }, (_, i) => Number(type === T.Int64 ? this.dv.getBigInt64(q + i * 8, true) : this.dv.getBigUint64(q + i * 8, true)));
    const sh = SHAPE[type];
    if (sh) return this.elems(q, n * sh[0], sh[1]);
    return undefined;
  }
}

// ------------------------------------------------------------ the stage

const SPEC_ATTR = 1,
  SPEC_PRIM = 6,
  SPEC_ROOT = 7,
  SPEC_REL = 8,
  SPEC_VARIANT = 10;

const listOf = (v: CrateValue) => (v && typeof v === "object" && "list" in v ? v.list : undefined);

const nums = (v: CrateValue): number[] | undefined => (Array.isArray(v) && (!v.length || typeof v[0] === "number") ? (v as number[]) : typeof v === "number" ? [v] : undefined);

/** A binary USD file as a stage: its prims (with their attributes) and how its units and axes go. */
export function readUsdcStage(buf: Uint8Array): UsdStage {
  const c = new Crate(buf);
  const byPath = new Map(c.specs.map((s) => [s.path, s]));
  const get = (s: CrateSpec | undefined, k: string) => s?.fields.get(k)?.();
  const root = byPath.get("/");
  const node = (path: string): UsdNode | null => {
    const sp = byPath.get(path);
    if (!sp || (sp.type !== SPEC_PRIM && sp.type !== SPEC_VARIANT)) return null;
    const kids = ((get(sp, "primChildren") as string[] | undefined) ?? []).map((k) => node(`${path}/${k}`)).filter((x): x is UsdNode => !!x);
    const sel = get(sp, "variantSelection");
    const selMap: Record<string, string> = sel && typeof sel === "object" && !Array.isArray(sel) && "map" in sel ? sel.map : {};
    const setNames = (listOf(get(sp, "variantSetNames")) ?? []).map(String);
    for (const k of Object.keys(selMap)) if (!setNames.includes(k)) setNames.push(k);
    const arcs = [...(listOf(get(sp, "references")) ?? []), ...(listOf(get(sp, "payload")) ?? [])].filter((x): x is UsdArc => typeof x === "object");
    const paths = (k: string, f: string) => {
      const v = listOf(get(byPath.get(k), f));
      return v ? v.map(String) : undefined;
    };
    return {
      name: path.slice(path.lastIndexOf("/") + 1),
      type: String(get(sp, "typeName") ?? ""),
      cls: get(sp, "specifier") === 2,
      kids,
      arcs,
      sels: selMap,
      vsets: setNames.map((name) => ({ name, variant: (s: string) => node(`${path}/{${name}=${s}}`) })),
      rel: (name) => (byPath.get(`${path}.${name}`)?.type === SPEC_REL ? paths(`${path}.${name}`, "targetPaths") : undefined),
      conn: (name) => paths(`${path}.${name}`, "connectionPaths"),
      attr: (name: string): UsdAttr | undefined => {
        const a = byPath.get(`${path}.${name}`);
        if (!a || a.type !== SPEC_ATTR) return undefined;
        const out: UsdAttr = {};
        const d = get(a, "default");
        if (get(a, "typeName") === "asset") out.asset = true;
        if (typeof d === "string") out.tok = d;
        else if (Array.isArray(d) && typeof d[0] === "string") out.toks = d as string[];
        else out.v = nums(d);
        const ts = get(a, "timeSamples");
        if (ts && typeof ts === "object" && "samples" in ts) out.samples = ts.samples.map(([t, v]) => [t, nums(v) ?? []] as [number, number[]]);
        const it = get(a, "interpolation");
        if (typeof it === "string") out.interp = it;
        return out;
      },
    };
  };
  const kids = ((get(root, "primChildren") as string[] | undefined) ?? []).map((k) => node(`/${k}`)).filter((x): x is UsdNode => !!x);
  void SPEC_ROOT;
  const num = (k: string) => {
    const v = get(root, k);
    return typeof v === "number" ? v : undefined;
  };
  const dp = get(root, "defaultPrim");
  return {
    up: get(root, "upAxis") === "Z" ? "Z" : "Y",
    mpu: num("metersPerUnit") ?? 1,
    tcps: num("timeCodesPerSecond") ?? num("framesPerSecond") ?? 0,
    defaultPrim: typeof dp === "string" ? dp : undefined,
    subLayers: ((get(root, "subLayers") as string[] | undefined) ?? []).filter((x) => typeof x === "string"),
    roots: kids,
  };
}

/** The files a .usdz holds (a zip that stores them as they are), by name. */
export function zipEntries(buf: Uint8Array): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let p = 0;
  while (p + 30 <= buf.length && dv.getUint32(p, true) === 0x04034b50) {
    const method = dv.getUint16(p + 8, true);
    const size = dv.getUint32(p + 18, true);
    const nl = dv.getUint16(p + 26, true),
      xl = dv.getUint16(p + 28, true);
    const name = new TextDecoder().decode(buf.subarray(p + 30, p + 30 + nl));
    const at = p + 30 + nl + xl;
    if (!method) out.set(name, buf.subarray(at, at + size));
    p = at + size;
  }
  return out;
}

/** The first .usdc (or .usd) inside a .usdz (a zip that stores its files as they are). */
export function usdzLayer(buf: Uint8Array): Uint8Array | null {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let p = 0;
  while (p + 30 <= buf.length && dv.getUint32(p, true) === 0x04034b50) {
    const method = dv.getUint16(p + 8, true);
    const size = dv.getUint32(p + 18, true);
    const nl = dv.getUint16(p + 26, true),
      xl = dv.getUint16(p + 28, true);
    const name = new TextDecoder().decode(buf.subarray(p + 30, p + 30 + nl));
    const at = p + 30 + nl + xl;
    if (!method && /\.usdc?$/i.test(name)) return buf.subarray(at, at + size);
    p = at + size;
  }
  return null;
}
