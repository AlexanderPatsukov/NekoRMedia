// Colour profiles: the RGB working spaces (sRGB, Adobe RGB (1998), Display P3, ProPhoto RGB, Rec. 2020),
// matrix/TRC ICC profiles read from files and written into exports (PNG iCCP, JPEG APP2, PSD resource 1039),
// and conversions between them (relative colorimetric, or perceptual with a soft gamut compression).

export type Mat = [number, number, number, number, number, number, number, number, number];
type Trc = { kind: "srgb" } | { kind: "gamma"; g: number } | { kind: "table"; t: Float32Array } | { kind: "para"; p: number[] };
export interface Profile {
  id: string;
  name: string;
  /** linear RGB → XYZ, adapted to D50 (the ICC connection space) */
  toXYZ: Mat;
  trc: Trc;
  /** the bytes it came with (a profile read from a file is written back as it was) */
  bytes?: Uint8Array;
}

const D50: [number, number, number] = [0.9642, 1, 0.8249];
const D65: [number, number, number] = [0.95047, 1, 1.08883];

export const mul = (a: Mat, b: Mat): Mat => [
  a[0] * b[0] + a[1] * b[3] + a[2] * b[6], a[0] * b[1] + a[1] * b[4] + a[2] * b[7], a[0] * b[2] + a[1] * b[5] + a[2] * b[8],
  a[3] * b[0] + a[4] * b[3] + a[5] * b[6], a[3] * b[1] + a[4] * b[4] + a[5] * b[7], a[3] * b[2] + a[4] * b[5] + a[5] * b[8],
  a[6] * b[0] + a[7] * b[3] + a[8] * b[6], a[6] * b[1] + a[7] * b[4] + a[8] * b[7], a[6] * b[2] + a[7] * b[5] + a[8] * b[8],
];
export function inv(m: Mat): Mat {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h,
    B = -(d * i - f * g),
    C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det, B / det, (a * i - c * g) / det, -(a * f - c * d) / det, C / det, -(a * h - b * g) / det, (a * e - b * d) / det];
}
const apply = (m: Mat, x: number, y: number, z: number): [number, number, number] => [m[0] * x + m[1] * y + m[2] * z, m[3] * x + m[4] * y + m[5] * z, m[6] * x + m[7] * y + m[8] * z];

const BRADFORD: Mat = [0.8951, 0.2664, -0.1614, -0.7502, 1.7135, 0.0367, 0.0389, -0.0685, 1.0296];
/** Chromatic adaptation from one white to another (Bradford). */
function adapt(from: [number, number, number], to: [number, number, number]): Mat {
  const s = apply(BRADFORD, ...from),
    d = apply(BRADFORD, ...to);
  return mul(inv(BRADFORD), mul([d[0] / s[0], 0, 0, 0, d[1] / s[1], 0, 0, 0, d[2] / s[2]], BRADFORD));
}
/** RGB → XYZ for primaries and a white (xy chromaticities), adapted to D50. */
function matrixOf(r: [number, number], g: [number, number], b: [number, number], white: [number, number, number]): Mat {
  const col = ([x, y]: [number, number]) => [x / y, 1, (1 - x - y) / y];
  const R = col(r),
    G = col(g),
    B = col(b);
  const M: Mat = [R[0], G[0], B[0], R[1], G[1], B[1], R[2], G[2], B[2]];
  const S = apply(inv(M), ...white);
  const m: Mat = [M[0] * S[0], M[1] * S[1], M[2] * S[2], M[3] * S[0], M[4] * S[1], M[5] * S[2], M[6] * S[0], M[7] * S[1], M[8] * S[2]];
  return white === D50 ? m : mul(adapt(white, D50), m);
}

export const PROFILES: Profile[] = [
  { id: "srgb", name: "sRGB IEC61966-2.1", toXYZ: matrixOf([0.64, 0.33], [0.3, 0.6], [0.15, 0.06], D65), trc: { kind: "srgb" } },
  { id: "adobergb", name: "Adobe RGB (1998)", toXYZ: matrixOf([0.64, 0.33], [0.21, 0.71], [0.15, 0.06], D65), trc: { kind: "gamma", g: 563 / 256 } },
  { id: "p3", name: "Display P3", toXYZ: matrixOf([0.68, 0.32], [0.265, 0.69], [0.15, 0.06], D65), trc: { kind: "srgb" } },
  { id: "prophoto", name: "ProPhoto RGB", toXYZ: matrixOf([0.7347, 0.2653], [0.1596, 0.8404], [0.0366, 0.0001], D50), trc: { kind: "gamma", g: 1.8 } },
  { id: "rec2020", name: "Rec. ITU-R BT.2020", toXYZ: matrixOf([0.708, 0.292], [0.17, 0.797], [0.131, 0.046], D65), trc: { kind: "para", p: [1 / 0.45, 1 / 1.0993, 0.0993 / 1.0993, 1 / 4.5, 0.081] } },
];
export const SRGB = PROFILES[0];
const custom = new Map<string, Profile>();
export const profileById = (id: string | undefined): Profile => PROFILES.find((p) => p.id === id) ?? custom.get(id ?? "") ?? SRGB;
export const isSrgb = (id: string | undefined) => profileById(id).id === "srgb";

// ------------------------------------------------------------ tone curves

export function decode(trc: Trc, v: number): number {
  switch (trc.kind) {
    case "srgb":
      return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    case "gamma":
      return Math.pow(v, trc.g);
    case "para": {
      // ICC parametric curve type 3: Y = (aX + b)^g for X ≥ d, cX below
      const [g, a, b, c, d] = trc.p;
      return v >= d ? Math.pow(a * v + b, g) : c * v;
    }
    case "table": {
      const t = trc.t;
      const f = Math.min(1, Math.max(0, v)) * (t.length - 1);
      const i = Math.min(t.length - 2, f | 0);
      return t[i] + (t[i + 1] - t[i]) * (f - i);
    }
  }
}
/** The inverse of a curve, through bisection for tables (they only rise). */
export function encode(trc: Trc, v: number): number {
  v = Math.min(1, Math.max(0, v));
  switch (trc.kind) {
    case "srgb":
      return v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
    case "gamma":
      return Math.pow(v, 1 / trc.g);
    default: {
      let lo = 0,
        hi = 1;
      for (let k = 0; k < 24; k++) {
        const m = (lo + hi) / 2;
        if (decode(trc, m) < v) lo = m;
        else hi = m;
      }
      return (lo + hi) / 2;
    }
  }
}
const decLut = new Map<Trc, Float32Array>();
/** 8-bit → linear */
export function decodeLut(trc: Trc): Float32Array {
  let l = decLut.get(trc);
  if (!l) {
    l = new Float32Array(256);
    for (let i = 0; i < 256; i++) l[i] = decode(trc, i / 255);
    decLut.set(trc, l);
  }
  return l;
}
const ENC = 4096;
const encLut = new Map<Trc, Uint8ClampedArray>();
/** linear (0…1 in ENC steps) → 8-bit */
export function encodeLut(trc: Trc): Uint8ClampedArray {
  let l = encLut.get(trc);
  if (!l) {
    l = new Uint8ClampedArray(ENC + 1);
    for (let i = 0; i <= ENC; i++) l[i] = Math.round(encode(trc, i / ENC) * 255);
    encLut.set(trc, l);
  }
  return l;
}

// ------------------------------------------------------------ conversions

export type Intent = "relative" | "perceptual";

/** Converts RGBA pixels in place from one profile to another. Returns how many pixels were out of the target's gamut. */
export function convertPixels(px: Uint8ClampedArray, from: Profile, to: Profile, intent: Intent = "relative", warn?: (i: number) => void): number {
  if (from === to || (from.id === to.id && !from.bytes && !to.bytes)) return 0;
  const M = mul(inv(to.toXYZ), from.toXYZ);
  const dl = decodeLut(from.trc),
    el = encodeLut(to.trc);
  // luminance in the target space (its middle row of RGB → XYZ)
  const ly = [to.toXYZ[3], to.toXYZ[4], to.toXYZ[5]];
  let out = 0;
  for (let i = 0; i < px.length; i += 4) {
    const r = dl[px[i]],
      g = dl[px[i + 1]],
      b = dl[px[i + 2]];
    let R = M[0] * r + M[1] * g + M[2] * b,
      G = M[3] * r + M[4] * g + M[5] * b,
      B = M[6] * r + M[7] * g + M[8] * b;
    const mn = Math.min(R, G, B),
      mx = Math.max(R, G, B);
    if (mn < -1e-4 || mx > 1 + 1e-4) {
      out++;
      warn?.(i);
      if (intent === "perceptual") {
        // towards grey of the same luminance until the colour fits
        const Y = Math.min(1, Math.max(0, ly[0] * R + ly[1] * G + ly[2] * B));
        let k = 1;
        if (mn < 0) k = Math.min(k, Y / (Y - mn));
        if (mx > 1) k = Math.min(k, (1 - Y) / (mx - Y));
        k = Math.max(0, k);
        R = Y + (R - Y) * k;
        G = Y + (G - Y) * k;
        B = Y + (B - Y) * k;
      }
    }
    px[i] = el[Math.round(Math.min(1, Math.max(0, R)) * ENC)];
    px[i + 1] = el[Math.round(Math.min(1, Math.max(0, G)) * ENC)];
    px[i + 2] = el[Math.round(Math.min(1, Math.max(0, B)) * ENC)];
  }
  return out;
}
export function convertCanvas(c: HTMLCanvasElement, from: Profile, to: Profile, intent: Intent = "relative") {
  const g = c.getContext("2d", { willReadFrequently: true })!;
  const img = g.getImageData(0, 0, c.width, c.height);
  convertPixels(img.data, from, to, intent);
  g.putImageData(img, 0, 0);
}

/** A colour (0…255) to Lab (D50). */
export function toLab(p: Profile, r: number, g: number, b: number): [number, number, number] {
  const dl = decodeLut(p.trc);
  const [X, Y, Z] = apply(p.toXYZ, dl[r | 0], dl[g | 0], dl[b | 0]);
  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116);
  const fx = f(X / D50[0]),
    fy = f(Y),
    fz = f(Z / D50[2]);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}
export function labToXyz(L: number, a: number, b: number): [number, number, number] {
  const fy = (L + 16) / 116,
    fx = fy + a / 500,
    fz = fy - b / 200;
  const fi = (t: number) => (t * t * t > 216 / 24389 ? t * t * t : (116 * t - 16) / (24389 / 27));
  return [fi(fx) * D50[0], fi(fy), fi(fz) * D50[2]];
}
export function xyzToLab(X: number, Y: number, Z: number): [number, number, number] {
  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116);
  const fx = f(X / D50[0]),
    fy = f(Y),
    fz = f(Z / D50[2]);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}
export const D50_WHITE = D50;
export const applyMat = apply;

// ------------------------------------------------------------ ICC files

const s15 = (v: number) => Math.round(v * 65536) | 0;
const tag4 = (s: string) => [...s].map((c) => c.charCodeAt(0));

/** An ICC v2 display profile (matrix and tone curves) for one of the working spaces. */
export function iccBytes(p: Profile): Uint8Array {
  if (p.bytes) return p.bytes;
  const parts: [string, number[]][] = [];
  const xyz = (x: number, y: number, z: number) => {
    const b = [...tag4("XYZ "), 0, 0, 0, 0];
    for (const v of [x, y, z]) {
      const n = s15(v);
      b.push((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
    }
    return b;
  };
  const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const desc = (s: string) => {
    const a = [...s].map((c) => c.charCodeAt(0) & 127);
    return [...tag4("desc"), 0, 0, 0, 0, ...u32(a.length + 1), ...a, 0, ...u32(0), ...u32(0), 0, 0, 0, ...new Array(67).fill(0)];
  };
  const curv = () => {
    const t = p.trc;
    if (t.kind === "gamma") {
      const g = Math.round(t.g * 256);
      return [...tag4("curv"), 0, 0, 0, 0, ...u32(1), (g >> 8) & 255, g & 255];
    }
    const n = 1024;
    const b = [...tag4("curv"), 0, 0, 0, 0, ...u32(n)];
    for (let i = 0; i < n; i++) {
      const v = Math.round(decode(t, i / (n - 1)) * 65535);
      b.push((v >> 8) & 255, v & 255);
    }
    return b;
  };
  const m = p.toXYZ;
  const tr = curv();
  parts.push(["desc", desc(p.name)]);
  parts.push(["cprt", [...tag4("text"), 0, 0, 0, 0, ...tag4("No copyright, use freely"), 0]]);
  parts.push(["wtpt", xyz(...D50)]);
  parts.push(["rXYZ", xyz(m[0], m[3], m[6])]);
  parts.push(["gXYZ", xyz(m[1], m[4], m[7])]);
  parts.push(["bXYZ", xyz(m[2], m[5], m[8])]);
  parts.push(["rTRC", tr]);
  parts.push(["gTRC", tr]);
  parts.push(["bTRC", tr]);
  const head = 128 + 4 + parts.length * 12;
  // the three curves share one copy of the data
  const offs: number[] = [];
  let at = head;
  const body: number[] = [];
  let curveAt = -1;
  for (const [sig, data] of parts) {
    if (sig.endsWith("TRC") && curveAt >= 0) {
      offs.push(curveAt);
      continue;
    }
    while (at % 4) {
      body.push(0);
      at++;
    }
    if (sig.endsWith("TRC")) curveAt = at;
    offs.push(at);
    body.push(...data);
    at += data.length;
  }
  while (at % 4) {
    body.push(0);
    at++;
  }
  const out = new Uint8Array(at);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, at);
  out.set(tag4("lcms"), 4);
  dv.setUint32(8, 0x02100000);
  out.set(tag4("mntr"), 12);
  out.set(tag4("RGB "), 16);
  out.set(tag4("XYZ "), 20);
  const now = new Date();
  [now.getUTCFullYear(), now.getUTCMonth() + 1, now.getUTCDate(), now.getUTCHours(), now.getUTCMinutes(), now.getUTCSeconds()].forEach((v, i) => dv.setUint16(24 + i * 2, v));
  out.set(tag4("acsp"), 36);
  out.set(tag4("MSFT"), 40);
  dv.setInt32(68, s15(D50[0]));
  dv.setInt32(72, s15(D50[1]));
  dv.setInt32(76, s15(D50[2]));
  dv.setUint32(128, parts.length);
  parts.forEach(([sig, data], i) => {
    out.set(tag4(sig), 132 + i * 12);
    dv.setUint32(136 + i * 12, offs[i]);
    dv.setUint32(140 + i * 12, data.length);
  });
  out.set(body, head);
  return out;
}

/** A matrix/TRC RGB profile from ICC bytes (CMYK, grey and table-based profiles give null). */
export function parseIcc(bytes: Uint8Array): Profile | null {
  try {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const sig = (o: number) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
    if (sig(36) !== "acsp" || sig(16) !== "RGB ") return null;
    const tags = new Map<string, [number, number]>();
    const n = dv.getUint32(128);
    for (let i = 0; i < n; i++) tags.set(sig(132 + i * 12), [dv.getUint32(136 + i * 12), dv.getUint32(140 + i * 12)]);
    const xyz = (t: string) => {
      const o = tags.get(t)?.[0];
      if (o === undefined) throw 0;
      return [dv.getInt32(o + 8) / 65536, dv.getInt32(o + 12) / 65536, dv.getInt32(o + 16) / 65536];
    };
    const r = xyz("rXYZ"),
      g = xyz("gXYZ"),
      b = xyz("bXYZ");
    const trcAt = (t: string): Trc => {
      const o = tags.get(t)?.[0];
      if (o === undefined) throw 0;
      if (sig(o) === "curv") {
        const cnt = dv.getUint32(o + 8);
        if (cnt === 0) return { kind: "gamma", g: 1 };
        if (cnt === 1) return { kind: "gamma", g: dv.getUint16(o + 12) / 256 };
        const tb = new Float32Array(cnt);
        for (let i = 0; i < cnt; i++) tb[i] = dv.getUint16(o + 12 + i * 2) / 65535;
        return { kind: "table", t: tb };
      }
      if (sig(o) === "para") {
        const type = dv.getUint16(o + 8);
        const k = [1, 3, 4, 5, 7][type] ?? 1;
        const p: number[] = [];
        for (let i = 0; i < k; i++) p.push(dv.getInt32(o + 12 + i * 4) / 65536);
        if (type === 0) return { kind: "gamma", g: p[0] };
        // types 1 and 2 as type 3 (no linear part)
        if (type === 1 || type === 2) return { kind: "para", p: [p[0], p[1], p[2], 0, -p[2] / p[1]] };
        return { kind: "para", p: p.slice(0, 5) };
      }
      throw 0;
    };
    const trc = trcAt("rTRC");
    let name = "ICC profile";
    const d = tags.get("desc");
    if (d) {
      const o = d[0];
      if (sig(o) === "desc") {
        const len = dv.getUint32(o + 8);
        name = String.fromCharCode(...bytes.subarray(o + 12, o + 12 + Math.max(0, len - 1)));
      } else if (sig(o) === "mluc") {
        // the first record: language, country, length, offset
        const sl = dv.getUint32(o + 20),
          so = dv.getUint32(o + 24);
        let s = "";
        for (let i = 0; i < sl; i += 2) s += String.fromCharCode(dv.getUint16(o + so + i));
        name = s;
      }
    }
    const toXYZ: Mat = [r[0], g[0], b[0], r[1], g[1], b[1], r[2], g[2], b[2]];
    // a known space under another name is that space
    const near = PROFILES.find((q) => q.toXYZ.every((v, i) => Math.abs(v - toXYZ[i]) < 0.003) && sameCurve(q.trc, trc));
    if (near) return near;
    const id = `icc:${name}:${toXYZ.map((v) => v.toFixed(4)).join(",")}`;
    const p: Profile = { id, name, toXYZ, trc, bytes: bytes.slice() };
    custom.set(id, p);
    return p;
  } catch {
    return null;
  }
}
function sameCurve(a: Trc, b: Trc): boolean {
  for (const v of [0.02, 0.1, 0.3, 0.5, 0.8]) if (Math.abs(decode(a, v) - decode(b, v)) > 0.004) return false;
  return true;
}

// ------------------------------------------------------------ embedding

let crcTable: Uint32Array | null = null;
export function crc32(b: Uint8Array): number {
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
async function zlib(b: Uint8Array): Promise<Uint8Array> {
  const s = new Blob([b as BlobPart]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}
/** A PNG with the profile in an iCCP chunk (and without sRGB, gAMA or cHRM chunks that would contradict it). */
export async function embedPng(png: Uint8Array, p: Profile): Promise<Uint8Array> {
  const z = await zlib(iccBytes(p));
  const name = new TextEncoder().encode("ICC Profile");
  const data = new Uint8Array(name.length + 2 + z.length);
  data.set(name);
  data.set(z, name.length + 2);
  const type = new TextEncoder().encode("iCCP");
  const chunk = new Uint8Array(12 + data.length);
  const dv = new DataView(chunk.buffer);
  dv.setUint32(0, data.length);
  chunk.set(type, 4);
  chunk.set(data, 8);
  const crcIn = new Uint8Array(4 + data.length);
  crcIn.set(type);
  crcIn.set(data, 4);
  dv.setUint32(8 + data.length, crc32(crcIn));
  const parts: Uint8Array[] = [png.subarray(0, 8)];
  const pv = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let o = 8;
  while (o + 8 <= png.length) {
    const len = pv.getUint32(o);
    const t = String.fromCharCode(...png.subarray(o + 4, o + 8));
    const end = o + 12 + len;
    if (!["iCCP", "sRGB", "gAMA", "cHRM"].includes(t)) parts.push(png.subarray(o, end));
    if (t === "IHDR") parts.push(chunk);
    o = end;
  }
  const out = new Uint8Array(parts.reduce((a, b) => a + b.length, 0));
  let at = 0;
  for (const x of parts) {
    out.set(x, at);
    at += x.length;
  }
  return out;
}
/** A JPEG with the profile in APP2 ICC_PROFILE segments, after its JFIF header. */
export function embedJpeg(jpg: Uint8Array, p: Profile): Uint8Array {
  const icc = iccBytes(p);
  const MAX = 65519;
  const count = Math.ceil(icc.length / MAX);
  const segs: Uint8Array[] = [];
  const id = new TextEncoder().encode("ICC_PROFILE\0");
  for (let i = 0; i < count; i++) {
    const part = icc.subarray(i * MAX, (i + 1) * MAX);
    const s = new Uint8Array(4 + id.length + 2 + part.length);
    s[0] = 0xff;
    s[1] = 0xe2;
    const len = 2 + id.length + 2 + part.length;
    s[2] = len >> 8;
    s[3] = len & 255;
    s.set(id, 4);
    s[4 + id.length] = i + 1;
    s[5 + id.length] = count;
    s.set(part, 6 + id.length);
    segs.push(s);
  }
  // without the ICC segments it had (the browser's encoder puts its own sRGB profile in)
  const kept: Uint8Array[] = [jpg.subarray(0, 2)];
  let q = 2;
  while (q + 4 < jpg.length && jpg[q] === 0xff && jpg[q + 1] !== 0xda) {
    const len = (jpg[q + 2] << 8) | jpg[q + 3];
    const isIcc = jpg[q + 1] === 0xe2 && String.fromCharCode(...jpg.subarray(q + 4, q + 15)) === "ICC_PROFILE";
    if (!isIcc) kept.push(jpg.subarray(q, q + 2 + len));
    q += 2 + len;
  }
  kept.push(jpg.subarray(q));
  jpg = new Uint8Array(kept.reduce((a, b) => a + b.length, 0));
  let w = 0;
  for (const k of kept) {
    jpg.set(k, w);
    w += k.length;
  }
  // after SOI and an APP0 (JFIF) when there is one
  let at = 2;
  if (jpg[2] === 0xff && jpg[3] === 0xe0) at = 4 + ((jpg[4] << 8) | jpg[5]);
  const total = jpg.length + segs.reduce((a, b) => a + b.length, 0);
  const out = new Uint8Array(total);
  out.set(jpg.subarray(0, at));
  let o = at;
  for (const s of segs) {
    out.set(s, o);
    o += s.length;
  }
  out.set(jpg.subarray(at), o);
  return out;
}
/** The profile embedded in a PNG or JPEG file, when there is one. */
export async function profileOfFile(b: Uint8Array): Promise<Profile | null> {
  if (b[0] === 0x89 && b[1] === 0x50) {
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    let o = 8;
    while (o + 8 <= b.length) {
      const len = dv.getUint32(o);
      const t = String.fromCharCode(...b.subarray(o + 4, o + 8));
      if (t === "iCCP") {
        const data = b.subarray(o + 8, o + 8 + len);
        const z = data.indexOf(0) + 2;
        const s = new Blob([data.subarray(z) as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate"));
        return parseIcc(new Uint8Array(await new Response(s).arrayBuffer()));
      }
      if (t === "IDAT") break;
      o += 12 + len;
    }
    return null;
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    const parts: Uint8Array[] = [];
    let o = 2;
    while (o + 4 < b.length && b[o] === 0xff) {
      const m = b[o + 1];
      const len = (b[o + 2] << 8) | b[o + 3];
      if (m === 0xe2 && String.fromCharCode(...b.subarray(o + 4, o + 15)) === "ICC_PROFILE") parts[b[o + 16] - 1] = b.subarray(o + 18, o + 2 + len);
      if (m === 0xda) break;
      o += 2 + len;
    }
    if (!parts.length) return null;
    const all = new Uint8Array(parts.reduce((a, x) => a + (x?.length ?? 0), 0));
    let at = 0;
    for (const x of parts) {
      if (!x) continue;
      all.set(x, at);
      at += x.length;
    }
    return parseIcc(all);
  }
  return null;
}
