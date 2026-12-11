// TIFF: reading (strips and tiles; none / LZW / Deflate / PackBits; 8, 16 and 32-bit float; grey, palette,
// RGB, CMYK, Lab; alpha; ICC profile) and writing (Deflate with predictor, RGB / CMYK / Lab, ICC profile).
// Layers go in tag 37724 (ImageSourceData) the way Photoshop keeps them: the PSD layer section in
// "Adobe Photoshop Document Data Block" form. Written files are big-endian, so that block is PSD's own byte
// order; little-endian files (Photoshop's "IBM PC" order, with "MIB8" signatures) are turned around on reading.
import { canvas, ctx2d, readPx, tooBig, tooBigError, writePx, type PaintDoc } from "./doc";
import { iccBytes, labToXyz, parseIcc, profileById, SRGB, toLab, inv, applyMat, encode, type Profile } from "./icc";
import { inkPlanes, pressById, printedRgb, proofTable } from "./cmyk";

const SIG = "Adobe Photoshop Document Data Block\0";

// ------------------------------------------------------------ compression

async function inflate(b: Uint8Array): Promise<Uint8Array> {
  const s = new Blob([b as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}
async function deflate(b: Uint8Array): Promise<Uint8Array> {
  const s = new Blob([b as BlobPart]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}
/** TIFF LZW: codes from the high bit, 9 to 12 bits wide, widening one code early. */
function unLzw(src: Uint8Array, size: number): Uint8Array {
  const out = new Uint8Array(size);
  let op = 0;
  const pre = new Int32Array(4096),
    suf = new Uint8Array(4096),
    len = new Uint16Array(4096);
  for (let i = 0; i < 256; i++) {
    pre[i] = -1;
    suf[i] = i;
    len[i] = 1;
  }
  let next = 258,
    width = 9,
    bitPos = 0,
    old = -1;
  const read = () => {
    let v = 0;
    for (let i = 0; i < width; i++) {
      const byte = src[(bitPos >> 3)] ?? 0;
      v = (v << 1) | ((byte >> (7 - (bitPos & 7))) & 1);
      bitPos++;
    }
    return v;
  };
  const emit = (code: number) => {
    const l = len[code];
    let c = code;
    for (let i = l - 1; i >= 0; i--) {
      if (op + i < size) out[op + i] = suf[c];
      c = pre[c];
    }
    op += l;
  };
  const first = (code: number) => {
    let c = code;
    while (pre[c] >= 0) c = pre[c];
    return suf[c];
  };
  while (bitPos + width <= src.length * 8 && op < size) {
    const code = read();
    if (code === 257) break;
    if (code === 256) {
      next = 258;
      width = 9;
      old = -1;
      continue;
    }
    if (old < 0) {
      emit(code);
      old = code;
      continue;
    }
    if (code < next) {
      emit(code);
      if (next < 4096) {
        pre[next] = old;
        suf[next] = first(code);
        len[next] = len[old] + 1;
        next++;
      }
    } else {
      const f = first(old);
      if (next < 4096) {
        pre[next] = old;
        suf[next] = f;
        len[next] = len[old] + 1;
        next++;
      }
      emit(next - 1);
    }
    old = code;
    if (next + 1 >= 1 << width && width < 12) width++;
  }
  return out;
}
function unPackBits(src: Uint8Array, size: number): Uint8Array {
  const out = new Uint8Array(size);
  let i = 0,
    o = 0;
  while (i < src.length && o < size) {
    const n = (src[i++] << 24) >> 24;
    if (n >= 0) {
      for (let k = 0; k <= n && o < size; k++) out[o++] = src[i++];
    } else if (n !== -128) {
      const v = src[i++];
      for (let k = 0; k < 1 - n && o < size; k++) out[o++] = v;
    }
  }
  return out;
}

// ------------------------------------------------------------ reading

interface Ifd {
  get(tag: number): number[] | undefined;
  one(tag: number, def?: number): number;
  bytes(tag: number): Uint8Array | undefined;
}

export interface TiffImage {
  canvas: HTMLCanvasElement;
  profile: Profile | null;
  /** Photoshop's layers (tag 37724), as PSD layer-section blocks in big-endian order */
  layers: Uint8Array | null;
  mode: "rgb" | "cmyk" | "lab";
  dpi: number;
  /** 16 or 32 bits a sample: the canvas is a 16-bit one */
  deep: boolean;
}

/** Reads the first picture of a TIFF (null when it uses something this reader does not do, e.g. JPEG). */
export async function readTiff(buf: Uint8Array): Promise<TiffImage | null> {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const le = buf[0] === 0x49;
  if (dv.getUint16(2, le) !== 42) return null; // BigTIFF (43) and others
  const u16 = (o: number) => dv.getUint16(o, le),
    u32 = (o: number) => dv.getUint32(o, le);
  const SIZES: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };
  const at = u32(4);
  const n = u16(at);
  const entries = new Map<number, { type: number; count: number; off: number }>();
  for (let i = 0; i < n; i++) {
    const e = at + 2 + i * 12;
    const type = u16(e + 2),
      count = u32(e + 4);
    const size = (SIZES[type] ?? 1) * count;
    entries.set(u16(e), { type, count, off: size <= 4 ? e + 8 : u32(e + 8) });
  }
  const ifd: Ifd = {
    get(tag) {
      const e = entries.get(tag);
      if (!e) return undefined;
      const v: number[] = [];
      for (let i = 0; i < e.count; i++) {
        const o = e.off + i * (SIZES[e.type] ?? 1);
        if (o + (SIZES[e.type] ?? 1) > buf.length) break;
        if (e.type === 3) v.push(u16(o));
        else if (e.type === 4) v.push(u32(o));
        else if (e.type === 5) v.push(u32(o) / (u32(o + 4) || 1));
        else if (e.type === 8) v.push(dv.getInt16(o, le));
        else if (e.type === 9) v.push(dv.getInt32(o, le));
        else if (e.type === 11) v.push(dv.getFloat32(o, le));
        else if (e.type === 12) v.push(dv.getFloat64(o, le));
        else v.push(buf[o]);
      }
      return v;
    },
    one(tag, def = 0) {
      return this.get(tag)?.[0] ?? def;
    },
    bytes(tag) {
      const e = entries.get(tag);
      if (!e) return undefined;
      return buf.subarray(e.off, e.off + e.count * (SIZES[e.type] ?? 1));
    },
  };
  const W = ifd.one(256),
    H = ifd.one(257);
  const comp = ifd.one(259, 1);
  if (![1, 5, 8, 32946, 32773].includes(comp) || !W || !H) return null;
  const photo = ifd.one(262, 2);
  const spp = ifd.one(277, 1);
  const bps = ifd.one(258, 1);
  const fmt = ifd.one(339, 1);
  const planar = ifd.one(284, 1);
  const pred = ifd.one(317, 1);
  if (![8, 16, 32].includes(bps) || (bps === 32 && fmt !== 3) || pred === 3) return null;
  const B = bps / 8;
  if (tooBig(W, H)) throw tooBigError(W, H);
  const tiled = entries.has(322);
  const tw = tiled ? ifd.one(322) : W,
    th = tiled ? ifd.one(323) : ifd.one(278, H);
  const offs = ifd.get(tiled ? 324 : 273) ?? [],
    counts = ifd.get(tiled ? 325 : 279) ?? [];
  const planes = planar === 2 ? spp : 1;
  const per = planar === 2 ? 1 : spp; // samples in a chunk's pixel
  const across = Math.ceil(W / tw),
    down = Math.ceil(H / th);
  // every sample as a number 0…1 (floats as they are), interleaved
  const S = new Float32Array(W * H * spp);
  const read = (b: Uint8Array, o: number) => (B === 1 ? b[o] / 255 : B === 2 ? new DataView(b.buffer, b.byteOffset).getUint16(o, le) / 65535 : new DataView(b.buffer, b.byteOffset).getFloat32(o, le));
  for (let p = 0; p < planes; p++)
    for (let ty = 0; ty < down; ty++)
      for (let tx = 0; tx < across; tx++) {
        const k = p * across * down + ty * across + tx;
        const raw = buf.subarray(offs[k], offs[k] + counts[k]);
        const rows = tiled ? th : Math.min(th, H - ty * th);
        const size = tw * rows * per * B;
        let d = comp === 1 ? raw : comp === 5 ? unLzw(raw, size) : comp === 32773 ? unPackBits(raw, size) : await inflate(raw);
        if (d.byteOffset % 4) d = d.slice();
        // horizontal differencing
        if (pred === 2) {
          const ddv = new DataView(d.buffer, d.byteOffset, d.byteLength);
          for (let y = 0; y < rows; y++)
            for (let x = 1; x < tw; x++)
              for (let c = 0; c < per; c++) {
                const i = ((y * tw + x) * per + c) * B,
                  j = i - per * B;
                if (i + B > d.length) continue;
                if (B === 1) d[i] = (d[i] + d[j]) & 255;
                else ddv.setUint16(i, (ddv.getUint16(i, le) + ddv.getUint16(j, le)) & 65535, le);
              }
        }
        for (let y = 0; y < rows; y++) {
          const Y = ty * th + y;
          if (Y >= H) break;
          for (let x = 0; x < tw; x++) {
            const X = tx * tw + x;
            if (X >= W) continue;
            for (let c = 0; c < per; c++) {
              const o = ((y * tw + x) * per + c) * B;
              if (o + B > d.length) continue;
              S[(Y * W + X) * spp + (planar === 2 ? p : c)] = read(d, o);
            }
          }
        }
      }
  // to RGBA (16- and 32-bit pictures into a 16-bit canvas, palettes and CMYK stay 8-bit)
  const deep = bps > 8 && photo !== 3 && photo !== 5;
  const out = canvas(W, H, deep);
  const px = deep ? new Float32Array(W * H * 4) : new Uint8ClampedArray(W * H * 4);
  const extra = ifd.get(338) ?? [];
  const colours = photo === 5 ? 4 : photo <= 1 || photo === 3 ? 1 : 3;
  const alphaAt = spp > colours ? colours : -1;
  const assoc = extra[0] === 1;
  const map = photo === 3 ? ifd.get(320) : undefined;
  const lin = inv(SRGB.toXYZ);
  const press = pressById("coated");
  const inkCache = new Map<number, [number, number, number]>();
  const toByte = (v: number) => (bps === 32 ? encode(SRGB.trc, Math.max(0, Math.min(1, v))) : v) * 255;
  for (let i = 0; i < W * H; i++) {
    const s = i * spp;
    let r: number, g: number, b: number;
    if (photo === 0 || photo === 1) {
      const v = photo === 0 ? 1 - S[s] : S[s];
      r = g = b = toByte(v);
    } else if (photo === 3 && map) {
      const k = Math.round(S[s] * ((1 << bps) - 1));
      const nC = map.length / 3;
      r = map[k] / 257;
      g = map[nC + k] / 257;
      b = map[2 * nC + k] / 257;
    } else if (photo === 5) {
      const key = ((S[s] * 31) << 15) | ((S[s + 1] * 31) << 10) | ((S[s + 2] * 31) << 5) | (S[s + 3] * 31);
      let rgb = inkCache.get(key);
      if (!rgb) {
        rgb = printedRgb(press, S[s] * 100, S[s + 1] * 100, S[s + 2] * 100, S[s + 3] * 100);
        inkCache.set(key, rgb);
      }
      [r, g, b] = rgb;
    } else if (photo === 8) {
      // CIELab: L 0…100 over the full range, a and b signed
      const L = S[s] * 100;
      const sa = B === 1 ? ((S[s + 1] * 255) << 24) >> 24 : (((S[s + 1] * 65535) << 16) >> 16) / 256;
      const sb = B === 1 ? ((S[s + 2] * 255) << 24) >> 24 : (((S[s + 2] * 65535) << 16) >> 16) / 256;
      const rgb = applyMat(lin, ...labToXyz(L, sa, sb));
      r = encode(SRGB.trc, Math.max(0, Math.min(1, rgb[0]))) * 255;
      g = encode(SRGB.trc, Math.max(0, Math.min(1, rgb[1]))) * 255;
      b = encode(SRGB.trc, Math.max(0, Math.min(1, rgb[2]))) * 255;
    } else {
      r = toByte(S[s]);
      g = toByte(S[s + 1]);
      b = toByte(S[s + 2]);
    }
    let a = alphaAt >= 0 ? S[s + alphaAt] : 1;
    if (assoc && a > 0 && a < 1) {
      r /= a;
      g /= a;
      b /= a;
    }
    a = Math.max(0, Math.min(1, a));
    px[i * 4] = r;
    px[i * 4 + 1] = g;
    px[i * 4 + 2] = b;
    px[i * 4 + 3] = a * 255;
  }
  writePx(out, px, W, H);
  const icc = ifd.bytes(34675);
  const src = ifd.bytes(37724);
  let layers: Uint8Array | null = null;
  if (src && new TextDecoder().decode(src.subarray(0, SIG.length)) === SIG) {
    const body = src.subarray(SIG.length);
    layers = le && String.fromCharCode(...body.subarray(0, 4)) === "MIB8" ? swapBlocks(body) : body;
  }
  const res = ifd.one(282, 72),
    unit = ifd.one(296, 2);
  return {
    canvas: out,
    profile: icc && photo === 2 ? parseIcc(icc.slice()) : null,
    layers,
    mode: photo === 5 ? "cmyk" : photo === 8 ? "lab" : "rgb",
    dpi: unit === 3 ? res * 2.54 : res,
    deep,
  };
}

/**
 * A little-endian ImageSourceData block turned into PSD's big-endian form: the layer records and their
 * channel pixels, and of the extra layer blocks the Unicode name; the rest is left out.
 */
function swapBlocks(b: Uint8Array): Uint8Array | null {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const out: number[] = [];
  const w8 = (v: number) => out.push(v & 255);
  const w16 = (v: number) => out.push((v >> 8) & 255, v & 255);
  const w32 = (v: number) => out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
  const sig = (o: number) => String.fromCharCode(b[o + 3], b[o + 2], b[o + 1], b[o]);
  const wsig = (s: string) => {
    for (let i = 0; i < 4; i++) out.push(s.charCodeAt(i));
  };
  let o = 0;
  while (o + 12 <= b.length) {
    if (sig(o) !== "8BIM") break;
    const key = sig(o + 4);
    const len = dv.getUint32(o + 8, true);
    const start = o + 12;
    if (key === "Layr") {
      wsig("8BIM");
      wsig("Layr");
      const lenAt = out.length;
      w32(0);
      let p = start;
      const count = dv.getInt16(p, true);
      w16(count);
      p += 2;
      const chans: { len: number }[][] = [];
      for (let li = 0; li < Math.abs(count); li++) {
        for (let k = 0; k < 4; k++) w32(dv.getInt32(p + k * 4, true));
        p += 16;
        const nc = dv.getUint16(p, true);
        w16(nc);
        p += 2;
        const cl: { len: number }[] = [];
        for (let c = 0; c < nc; c++) {
          w16(dv.getInt16(p, true));
          const l = dv.getUint32(p + 2, true);
          w32(l);
          cl.push({ len: l });
          p += 6;
        }
        chans.push(cl);
        wsig("8BIM");
        wsig(sig(p + 4));
        p += 8;
        w8(b[p]);
        w8(b[p + 1]);
        w8(b[p + 2]);
        w8(0);
        p += 4;
        const extraLen = dv.getUint32(p, true);
        p += 4;
        const extraEnd = p + extraLen;
        const extraAt = out.length;
        w32(0);
        // mask
        const ml = dv.getUint32(p, true);
        w32(ml);
        p += 4;
        if (ml >= 16) {
          for (let k = 0; k < 4; k++) w32(dv.getInt32(p + k * 4, true));
          for (let k = 16; k < ml; k++) w8(b[p + k]);
          // rectangles after the first 16 bytes stay as they are (rare: a second, user mask)
        } else for (let k = 0; k < ml; k++) w8(b[p + k]);
        p += ml;
        // blending ranges
        const bl = dv.getUint32(p, true);
        w32(bl);
        p += 4;
        for (let k = 0; k < bl; k += 4) w32(dv.getUint32(p + k, true));
        p += bl;
        // name (Pascal, padded to 4)
        const nl = b[p];
        const padded = Math.ceil((nl + 1) / 4) * 4;
        for (let k = 0; k < padded; k++) w8(b[p + k]);
        p += padded;
        // extra blocks: the Unicode name only
        while (p + 12 <= extraEnd) {
          const k2 = sig(p + 4);
          const l2 = dv.getUint32(p + 8, true);
          if (k2 === "luni") {
            wsig("8BIM");
            wsig("luni");
            const chars = dv.getUint32(p + 12, true);
            const body: number[] = [];
            const bw32 = (v: number) => body.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
            bw32(chars);
            for (let k = 0; k < chars; k++) {
              const ch = dv.getUint16(p + 16 + k * 2, true);
              body.push((ch >> 8) & 255, ch & 255);
            }
            while (body.length % 4) body.push(0);
            w32(body.length);
            out.push(...body);
          }
          p += 12 + l2 + (l2 % 2);
        }
        p = extraEnd;
        const el = out.length - extraAt - 4;
        out[extraAt] = (el >>> 24) & 255;
        out[extraAt + 1] = (el >>> 16) & 255;
        out[extraAt + 2] = (el >>> 8) & 255;
        out[extraAt + 3] = el & 255;
      }
      // channel pixels: compression, then raw bytes or RLE (row byte counts are 16-bit numbers)
      for (let li = 0; li < chans.length; li++)
        for (const c of chans[li]) {
          const comp = dv.getUint16(p, true);
          w16(comp);
          if (comp === 1) {
            // the row counts come first: their number is the rest of the data's rows, found by summing
            let q = p + 2;
            const counts: number[] = [];
            let sum = 0;
            while (q + 2 <= p + c.len && 2 + counts.length * 2 + sum < c.len) {
              const v = dv.getUint16(q, true);
              counts.push(v);
              sum += v;
              q += 2;
            }
            for (const v of counts) w16(v);
            for (let k = q; k < p + c.len; k++) w8(b[k]);
          } else for (let k = p + 2; k < p + c.len; k++) w8(b[k]);
          p += c.len;
        }
      const ll = out.length - lenAt - 4;
      out[lenAt] = (ll >>> 24) & 255;
      out[lenAt + 1] = (ll >>> 16) & 255;
      out[lenAt + 2] = (ll >>> 8) & 255;
      out[lenAt + 3] = ll & 255;
    }
    o = start + len + ((4 - (len % 4)) % 4);
  }
  return out.length ? Uint8Array.from(out) : null;
}

/**
 * The PSD a layered TIFF amounts to: its composite and its layer blocks, for the PSD reader. The layer
 * section is rebuilt from the blocks: Layr (layer records), LMsk (global mask), and the rest as extra blocks.
 */
export function psdOfTiff(img: TiffImage): Uint8Array | null {
  if (!img.layers) return null;
  const b = img.layers;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let layr: Uint8Array | null = null,
    lmsk: Uint8Array = new Uint8Array(0);
  const rest: Uint8Array[] = [];
  let o = 0;
  while (o + 12 <= b.length) {
    const sig = String.fromCharCode(...b.subarray(o, o + 4));
    if (sig !== "8BIM" && sig !== "8B64") break;
    const key = String.fromCharCode(...b.subarray(o + 4, o + 8));
    const len = dv.getUint32(o + 8);
    const data = b.subarray(o + 12, o + 12 + len);
    if (key === "Layr") layr = data;
    else if (key === "LMsk") lmsk = data;
    else rest.push(b.subarray(o, o + 12 + len + ((4 - (len % 4)) % 4)));
    o += 12 + len + ((4 - (len % 4)) % 4);
  }
  if (!layr) return null;
  const W = img.canvas.width,
    H = img.canvas.height;
  const px = ctx2d(img.canvas).getImageData(0, 0, W, H).data;
  const parts: Uint8Array[] = [];
  const be = (n: number, v: number) => {
    const a = new Uint8Array(n);
    const d = new DataView(a.buffer);
    if (n === 2) d.setUint16(0, v);
    else d.setUint32(0, v);
    return a;
  };
  const head = new Uint8Array(26);
  const hv = new DataView(head.buffer);
  head.set([56, 66, 80, 83]);
  hv.setUint16(4, 1);
  hv.setUint16(12, 3);
  hv.setUint32(14, H);
  hv.setUint32(18, W);
  hv.setUint16(22, 8);
  hv.setUint16(24, 3);
  parts.push(head, be(4, 0), be(4, 0));
  const layrLen = layr.length + (layr.length % 2);
  const restLen = rest.reduce((s, r) => s + r.length, 0);
  const sectionLen = 4 + layrLen + 4 + lmsk.length + restLen;
  parts.push(be(4, sectionLen), be(4, layrLen), layr);
  if (layr.length % 2) parts.push(new Uint8Array(1));
  parts.push(be(4, lmsk.length), lmsk, ...rest);
  // the composite, uncompressed and planar
  const plane = new Uint8Array(W * H * 3);
  for (let c = 0; c < 3; c++) for (let i = 0; i < W * H; i++) plane[c * W * H + i] = px[i * 4 + c];
  parts.push(be(2, 0), plane);
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ------------------------------------------------------------ writing

/** The PSD bytes' layer section as ImageSourceData: Layr, LMsk and the extra blocks. */
export function sourceDataOf(psd: Uint8Array): Uint8Array | null {
  const dv = new DataView(psd.buffer, psd.byteOffset, psd.byteLength);
  if (dv.getUint16(4) !== 1) return null; // PSB keeps 8-byte lengths: not for TIFF
  let o = 26;
  o += 4 + dv.getUint32(o); // colour mode data
  o += 4 + dv.getUint32(o); // image resources
  const secLen = dv.getUint32(o);
  const secEnd = o + 4 + secLen;
  o += 4;
  const layrLen = dv.getUint32(o);
  const layr = psd.subarray(o + 4, o + 4 + layrLen);
  o += 4 + layrLen;
  const gmLen = dv.getUint32(o);
  const gm = psd.subarray(o + 4, o + 4 + gmLen);
  o += 4 + gmLen;
  const rest = psd.subarray(o, secEnd);
  const sig = new TextEncoder().encode(SIG);
  const block = (key: string, data: Uint8Array) => {
    const pad = (4 - (data.length % 4)) % 4;
    const a = new Uint8Array(12 + data.length + pad);
    a.set(new TextEncoder().encode("8BIM" + key));
    new DataView(a.buffer).setUint32(8, data.length);
    a.set(data, 12);
    return a;
  };
  const parts = [sig, block("Layr", layr), block("LMsk", gm), rest];
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export interface TiffOpts {
  /** the PSD of the document, for its layers (RGB documents only) */
  psd?: Uint8Array;
  alpha: boolean;
  dpi?: number;
}

/** The document as a TIFF: its composite in the document's mode, the profile, and the layers when given. */
export async function writeTiff(d: PaintDoc, o: TiffOpts): Promise<Uint8Array> {
  const W = d.w,
    H = d.h;
  const flat = d.flatten(o.alpha && d.mode === "rgb" ? null : "#ffffff");
  const mode = d.mode;
  // a 16-bit RGB document is written with 16 bits a sample (flat: Photoshop's layer block would have to be 16-bit too)
  const wide = d.depth === 16 && mode === "rgb";
  if (wide) o = { ...o, psd: undefined };
  const fpx = wide ? readPx(flat) : null;
  const px = ctx2d(flat).getImageData(0, 0, W, H).data;
  const spp = mode === "cmyk" ? 4 : mode === "lab" ? 3 : o.alpha ? 4 : 3;
  const samples = wide ? new Uint16Array(W * H * spp) : new Uint8Array(W * H * spp);
  if (fpx) {
    for (let i = 0; i < W * H; i++) for (let c = 0; c < spp; c++) samples[i * spp + c] = Math.round(Math.max(0, Math.min(255, fpx[i * 4 + c])) * 257);
  } else if (mode === "cmyk") {
    const planes = inkPlanes(px, proofTable(SRGB, pressById(d.press), false));
    for (let i = 0; i < W * H; i++) for (let c = 0; c < 4; c++) samples[i * 4 + c] = planes[c][i];
  } else if (mode === "lab") {
    const p = profileById(d.profile);
    const cache = new Map<number, [number, number, number]>();
    for (let i = 0; i < W * H; i++) {
      const key = (px[i * 4] << 16) | (px[i * 4 + 1] << 8) | px[i * 4 + 2];
      let lab = cache.get(key);
      if (!lab) {
        lab = toLab(p, px[i * 4], px[i * 4 + 1], px[i * 4 + 2]);
        if (cache.size < 200000) cache.set(key, lab);
      }
      samples[i * 3] = Math.round((lab[0] / 100) * 255);
      samples[i * 3 + 1] = Math.round(Math.max(-128, Math.min(127, lab[1]))) & 255;
      samples[i * 3 + 2] = Math.round(Math.max(-128, Math.min(127, lab[2]))) & 255;
    }
  } else
    for (let i = 0; i < W * H; i++) for (let c = 0; c < spp; c++) samples[i * spp + c] = px[i * 4 + c];
  // strips of about 64 KB, differenced (not Lab: its signed a and b) and deflated
  const rowVals = W * spp;
  const bytesPer = wide ? 2 : 1;
  const rps = Math.max(1, Math.floor(65536 / (rowVals * bytesPer)));
  const predictor = mode !== "lab";
  const mask = wide ? 65535 : 255;
  const strips: Uint8Array[] = [];
  for (let y = 0; y < H; y += rps) {
    const rows = Math.min(rps, H - y);
    const s = samples.slice(y * rowVals, (y + rows) * rowVals);
    if (predictor)
      for (let r = 0; r < rows; r++)
        for (let x = W - 1; x >= 1; x--)
          for (let c = 0; c < spp; c++) {
            const i = r * rowVals + x * spp + c;
            s[i] = (s[i] - s[i - spp]) & mask;
          }
    let bytes: Uint8Array;
    if (wide) {
      // big-endian samples, as the header says ("MM")
      bytes = new Uint8Array(s.length * 2);
      for (let i = 0; i < s.length; i++) {
        bytes[i * 2] = s[i] >> 8;
        bytes[i * 2 + 1] = s[i] & 255;
      }
    } else bytes = s as Uint8Array;
    strips.push(await deflate(bytes));
  }
  const icc = mode === "rgb" ? iccBytes(profileById(d.profile)) : null;
  const src = o.psd && mode === "rgb" ? sourceDataOf(o.psd) : null;
  const dpi = o.dpi ?? 72;
  // tags: [tag, type, values | bytes]
  type Tag = [number, number, number[] | Uint8Array];
  const tags: Tag[] = [
    [256, 4, [W]],
    [257, 4, [H]],
    [258, 3, new Array(spp).fill(wide ? 16 : 8)],
    [259, 3, [8]],
    [262, 3, [mode === "cmyk" ? 5 : mode === "lab" ? 8 : 2]],
    [273, 4, strips.map(() => 0)],
    [277, 3, [spp]],
    [278, 4, [rps]],
    [279, 4, strips.map((s) => s.length)],
    [282, 5, [dpi]],
    [283, 5, [dpi]],
    [284, 3, [1]],
    [296, 3, [2]],
    [305, 2, new TextEncoder().encode("NekoRMedia Paint\0")],
  ];
  if (predictor) tags.push([317, 3, [2]]);
  if (mode === "cmyk") tags.push([332, 3, [1]]);
  if (spp === 4 && mode === "rgb") tags.push([338, 3, [2]]);
  if (icc) tags.push([34675, 7, icc]);
  if (src) tags.push([37724, 7, src]);
  tags.sort((a, b) => a[0] - b[0]);
  // layout: header, IFD, values that do not fit in 4 bytes, then the strips
  const SIZE: Record<number, number> = { 2: 1, 3: 2, 4: 4, 5: 8, 7: 1 };
  const ifdAt = 8;
  const ifdLen = 2 + tags.length * 12 + 4;
  let dataAt = ifdAt + ifdLen;
  const big = tags.map(([, type, v]) => {
    const len = (v instanceof Uint8Array ? v.length : v.length) * SIZE[type];
    if (len <= 4) return -1;
    const at = dataAt;
    dataAt += len + (len % 2);
    return at;
  });
  let stripAt = dataAt;
  const stripOffs = strips.map((s) => {
    const a = stripAt;
    stripAt += s.length;
    return a;
  });
  tags.find((t) => t[0] === 273)![2] = stripOffs;
  const out = new Uint8Array(stripAt);
  const dv = new DataView(out.buffer);
  out.set([0x4d, 0x4d]);
  dv.setUint16(2, 42);
  dv.setUint32(4, ifdAt);
  dv.setUint16(ifdAt, tags.length);
  const put = (o2: number, type: number, v: number[] | Uint8Array) => {
    if (v instanceof Uint8Array) return out.set(v, o2);
    v.forEach((x, i) => {
      if (type === 3) dv.setUint16(o2 + i * 2, x);
      else if (type === 4) dv.setUint32(o2 + i * 4, x);
      else if (type === 5) {
        dv.setUint32(o2 + i * 8, Math.round(x * 10000));
        dv.setUint32(o2 + i * 8 + 4, 10000);
      } else out[o2 + i] = x;
    });
  };
  tags.forEach(([tag, type, v], i) => {
    const e = ifdAt + 2 + i * 12;
    dv.setUint16(e, tag);
    dv.setUint16(e + 2, type);
    dv.setUint32(e + 4, v.length);
    if (big[i] < 0) put(e + 8, type, v);
    else {
      dv.setUint32(e + 8, big[i]);
      put(big[i], type, v);
    }
  });
  dv.setUint32(ifdAt + 2 + tags.length * 12, 0);
  strips.forEach((s, i) => out.set(s, stripOffs[i]));
  return out;
}
