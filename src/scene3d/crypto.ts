// Cryptomatte: masks by object, by material and by asset (the top of a parenting tree), made from the ID pass. In the
// compositor the ID mask node picks them; saved as an EXR they follow the Cryptomatte standard (each name hashed with
// MurmurHash3 into a float id, the ids with the most coverage per pixel ranked into RGBA layers, and a manifest of the
// names), so Nuke, Fusion or Blender can pick the same mattes later.
import type { Obj3, Scene3 } from "./model";
import { writeExr, type ExrChannel } from "./exr";

export type CryptoKind = "object" | "material" | "asset";
export const CRYPTO_LAYERS: Record<CryptoKind, string> = { object: "CryptoObject", material: "CryptoMaterial", asset: "CryptoAsset" };

/** The ID pass: object index + 1 per sub-pixel (0: nothing), rows from the bottom, at `ss` times the size. */
export interface Ids {
  data: Uint16Array;
  ss: number;
  objs: string[];
}

/** MurmurHash3 (x86, 32 bit, seed 0) of a string's UTF-8 bytes. */
export function mm3(s: string): number {
  const k8 = new TextEncoder().encode(s);
  let h = 0;
  const n = k8.length & ~3;
  for (let i = 0; i < n; i += 4) {
    let k = k8[i] | (k8[i + 1] << 8) | (k8[i + 2] << 16) | (k8[i + 3] << 24);
    k = Math.imul(k, 0xcc9e2d51);
    k = (k << 15) | (k >>> 17);
    k = Math.imul(k, 0x1b873593);
    h ^= k;
    h = (h << 13) | (h >>> 19);
    h = (Math.imul(h, 5) + 0xe6546b64) | 0;
  }
  const rest = k8.length & 3;
  if (rest) {
    let k = 0;
    if (rest === 3) k ^= k8[n + 2] << 16;
    if (rest >= 2) k ^= k8[n + 1] << 8;
    k ^= k8[n];
    k = Math.imul(k, 0xcc9e2d51);
    k = (k << 15) | (k >>> 17);
    k = Math.imul(k, 0x1b873593);
    h ^= k;
  }
  h ^= k8.length;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

const f32 = new Float32Array(1),
  u32 = new Uint32Array(f32.buffer);

/** A name's id as Cryptomatte keeps it: the hash's bits as a float (never a denormal, infinite or NaN one). */
export function cryptoBits(name: string): number {
  let h = mm3(name);
  const e = (h >>> 23) & 255;
  if (e === 0 || e === 255) h = (h ^ (1 << 23)) >>> 0;
  return h;
}
export function cryptoFloat(name: string): number {
  u32[0] = cryptoBits(name);
  return f32[0];
}
const hex = (x: number) => x.toString(16).padStart(8, "0");

// ------------------------------------------------------------ what a pixel's object counts as

/** The material's name: its own, or one made from what it looks like (the same look, the same matte). */
export function matKey(o: Obj3 | undefined): string {
  const m = o?.mat;
  if (!m) return "Default";
  if (m.name?.trim()) return m.name.trim();
  // long strings (pictures as data URLs) by their length and ends only
  const look = JSON.stringify(m, (k, v) => (k === "layers" || k === "layer" || k === "name" || k === "aov" ? undefined : typeof v === "string" && v.length > 160 ? `${v.length}:${v.slice(0, 64)}:${v.slice(-64)}` : v));
  return `Material.${hex(mm3(look)).slice(0, 6)}`;
}

/** The top of the object's parenting tree (the object itself when it has no parent). */
export function assetOf(s: Scene3, o: Obj3): Obj3 {
  let x = o;
  for (let i = 0; i < 64 && x.parent; i++) {
    const p = s.objs.find((y) => y.id === x.parent);
    if (!p) break;
    x = p;
  }
  return x;
}

/** The name an object goes by in a kind of matte. */
export function cryptoName(s: Scene3, o: Obj3, kind: CryptoKind): string {
  return kind === "object" ? o.name : kind === "material" ? matKey(o) : assetOf(s, o).name;
}

/** The objects in the same matte as any of `ids` (objects): the same material, or the same asset. */
export function matteMembers(s: Scene3, ids: string[], kind: CryptoKind): Set<string> {
  if (kind === "object") return new Set(ids);
  const want = new Set(ids.map((id) => s.objs.find((o) => o.id === id)).filter((o): o is Obj3 => !!o).map((o) => cryptoName(s, o, kind)));
  return new Set(s.objs.filter((o) => want.has(cryptoName(s, o, kind))).map((o) => o.id));
}

// ------------------------------------------------------------ the layers

/**
 * The ranked layers of one kind of matte: per pixel the names covering most of it, as (id, coverage) pairs, two to a
 * layer (RGBA), `ranks` of them; rows from the top. Also the manifest (name → hex id).
 */
export function cryptoLayers(s: Scene3, ids: Ids, w: number, h: number, kind: CryptoKind, ranks = 6): { layers: Float32Array[]; manifest: Record<string, string> } {
  const names: string[] = [];
  const nameIdx = new Map<string, number>();
  const of = new Int32Array(ids.objs.length + 1).fill(-1);
  ids.objs.forEach((id, i) => {
    const o = s.objs.find((x) => x.id === id);
    if (!o) return;
    const n = cryptoName(s, o, kind);
    let k = nameIdx.get(n);
    if (k === undefined) nameIdx.set(n, (k = names.length)), names.push(n);
    of[i + 1] = k;
  });
  const fl = names.map(cryptoFloat);
  const manifest: Record<string, string> = {};
  names.forEach((n) => (manifest[n] = hex(cryptoBits(n))));
  const nl = Math.ceil(ranks / 2);
  const layers = Array.from({ length: nl }, () => new Float32Array(w * h * 4));
  const ss = ids.ss,
    W = w * ss,
    per = 1 / (ss * ss);
  const cnt = new Map<number, number>();
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      cnt.clear();
      for (let j = 0; j < ss; j++)
        for (let i = 0; i < ss; i++) {
          const k = of[ids.data[(y * ss + j) * W + x * ss + i]];
          if (k >= 0) cnt.set(k, (cnt.get(k) ?? 0) + per);
        }
      if (!cnt.size) continue;
      const ranked = [...cnt].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, ranks);
      const o = ((h - 1 - y) * w + x) * 4;
      ranked.forEach(([k, c], r) => {
        const L = layers[r >> 1];
        L[o + (r & 1) * 2] = fl[k];
        L[o + (r & 1) * 2 + 1] = c;
      });
    }
  return { layers, manifest };
}

const lin = (v: number) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));

/**
 * The frame as an EXR: the picture (linear, premultiplied: from `hdr`, the render before tone mapping, rows from the
 * bottom, or else the picture decoded) and the Cryptomatte layers of each kind.
 */
export function cryptoExr(s: Scene3, ids: Ids | null, image: HTMLCanvasElement, opts: { hdr?: Float32Array | null; kinds?: CryptoKind[]; extra?: ExrChannel[] } = {}): Uint8Array {
  const comp = s.render.exrComp ?? "zip";
  const w = image.width,
    h = image.height;
  const R = new Float32Array(w * h),
    G = new Float32Array(w * h),
    B = new Float32Array(w * h),
    A = new Float32Array(w * h);
  if (opts.hdr && opts.hdr.length >= w * h * 4) {
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const i = y * w + x,
          k = ((h - 1 - y) * w + x) * 4;
        R[i] = opts.hdr[k];
        G[i] = opts.hdr[k + 1];
        B[i] = opts.hdr[k + 2];
        A[i] = opts.hdr[k + 3];
      }
  } else {
    const px = image.getContext("2d")!.getImageData(0, 0, w, h).data;
    for (let i = 0; i < w * h; i++) {
      const a = px[i * 4 + 3] / 255;
      R[i] = lin(px[i * 4] / 255) * a;
      G[i] = lin(px[i * 4 + 1] / 255) * a;
      B[i] = lin(px[i * 4 + 2] / 255) * a;
      A[i] = a;
    }
  }
  const ch: ExrChannel[] = [
    { name: "R", data: R },
    { name: "G", data: G },
    { name: "B", data: B },
    { name: "A", data: A },
    ...(opts.extra ?? []),
  ];
  const attrs: Record<string, string> = {};
  // (without ids: the picture and the extra layers only)
  for (const kind of ids ? (opts.kinds ?? (["object", "material", "asset"] as CryptoKind[])) : []) {
    if (!ids) break;
    const name = CRYPTO_LAYERS[kind];
    const { layers, manifest } = cryptoLayers(s, ids, w, h, kind);
    layers.forEach((L, li) => {
      const base = `${name}${String(li).padStart(2, "0")}`;
      "RGBA".split("").forEach((c, ci) => {
        const d = new Float32Array(w * h);
        for (let i = 0; i < w * h; i++) d[i] = L[i * 4 + ci];
        ch.push({ name: `${base}.${c}`, data: d });
      });
    });
    const key = hex(mm3(name)).slice(0, 7);
    attrs[`cryptomatte/${key}/name`] = name;
    attrs[`cryptomatte/${key}/hash`] = "MurmurHash3_32";
    attrs[`cryptomatte/${key}/conversion`] = "uint32_to_float32";
    attrs[`cryptomatte/${key}/manifest`] = JSON.stringify(manifest);
  }
  return writeExr(w, h, ch, attrs, comp);
}
