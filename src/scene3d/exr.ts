// OpenEXR of scanlines and 32-bit float channels: uncompressed, ZIP (zlib over 16-line blocks) or PIZ (a wavelet and
// Huffman over 32-line blocks, as OpenEXR does it). Enough for the passes to go to other compositors (Nuke, Fusion,
// Blender) with their Cryptomatte layers. A reader is here too: scanline files of any of the usual compressions (none,
// RLE, ZIPS, ZIP, PIZ) with half, float or uint channels.
import { unzlibSync, zlibSync } from "three/examples/jsm/libs/fflate.module.js";

export interface ExrChannel {
  name: string;
  /** a value per pixel, rows from the top */
  data: Float32Array;
}

export type ExrCompression = "none" | "zip" | "piz";
const COMP = { none: 0, zip: 3, piz: 4 } as const;
const BLOCK = { none: 1, zip: 16, piz: 32 } as const;

const enc = new TextEncoder();

class Out {
  parts: Uint8Array[] = [];
  size = 0;
  bytes(b: Uint8Array) {
    this.parts.push(b);
    this.size += b.length;
  }
  str(s: string, zero = true) {
    this.bytes(enc.encode(s));
    if (zero) this.bytes(new Uint8Array(1));
  }
  i32(...v: number[]) {
    const b = new Uint8Array(v.length * 4);
    const d = new DataView(b.buffer);
    v.forEach((x, i) => d.setInt32(i * 4, x, true));
    this.bytes(b);
  }
  f32(...v: number[]) {
    const b = new Uint8Array(v.length * 4);
    const d = new DataView(b.buffer);
    v.forEach((x, i) => d.setFloat32(i * 4, x, true));
    this.bytes(b);
  }
  u8(...v: number[]) {
    this.bytes(Uint8Array.from(v));
  }
  attr(name: string, type: string, body: (o: Out) => void) {
    const o = new Out();
    body(o);
    this.str(name);
    this.str(type);
    this.i32(o.size);
    o.parts.forEach((p) => this.bytes(p));
  }
  join(): Uint8Array {
    const out = new Uint8Array(this.size);
    let k = 0;
    for (const p of this.parts) out.set(p, k), (k += p.length);
    return out;
  }
}

/** An EXR file of float channels (sorted by name, as the format wants) and string attributes. */
export function writeExr(w: number, h: number, channels: ExrChannel[], attrs: Record<string, string> = {}, compression: ExrCompression = "none"): Uint8Array {
  const ch = [...channels].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const o = new Out();
  o.u8(0x76, 0x2f, 0x31, 0x01);
  o.i32(2);
  o.attr("channels", "chlist", (b) => {
    for (const c of ch) {
      b.str(c.name);
      b.i32(2); // FLOAT
      b.u8(0, 0, 0, 0);
      b.i32(1, 1);
    }
    b.u8(0);
  });
  o.attr("compression", "compression", (b) => b.u8(COMP[compression]));
  o.attr("dataWindow", "box2i", (b) => b.i32(0, 0, w - 1, h - 1));
  o.attr("displayWindow", "box2i", (b) => b.i32(0, 0, w - 1, h - 1));
  o.attr("lineOrder", "lineOrder", (b) => b.u8(0));
  o.attr("pixelAspectRatio", "float", (b) => b.f32(1));
  o.attr("screenWindowCenter", "v2f", (b) => b.f32(0, 0));
  o.attr("screenWindowWidth", "float", (b) => b.f32(1));
  for (const [k, v] of Object.entries(attrs)) o.attr(k, "string", (b) => b.str(v, false));
  o.u8(0);
  // the blocks (a line, or 16 or 32 lines): each its first y, its size and its data; their offsets first
  const lines = BLOCK[compression];
  const blocks: Uint8Array[] = [];
  for (let y0 = 0; y0 < h; y0 += lines) {
    const ny = Math.min(lines, h - y0);
    // the raw block: each line, each channel's values in turn
    const raw = new Float32Array(ch.length * w * ny);
    for (let y = 0; y < ny; y++) ch.forEach((c, i) => raw.set(c.data.subarray((y0 + y) * w, (y0 + y) * w + w), (y * ch.length + i) * w));
    const bytes = new Uint8Array(raw.buffer);
    const packed = compression === "zip" ? zipBlock(bytes) : compression === "piz" ? pizBlock(raw, w, ny, ch.length) : bytes;
    // a block that would not get smaller goes as it is (readers tell by its size)
    blocks.push(packed.length < bytes.length ? packed : bytes);
  }
  const offs = new Uint8Array(blocks.length * 8);
  const dv = new DataView(offs.buffer);
  let at = o.size + blocks.length * 8;
  blocks.forEach((b, i) => {
    dv.setBigUint64(i * 8, BigInt(at), true);
    at += 8 + b.length;
  });
  o.bytes(offs);
  blocks.forEach((b, i) => {
    o.i32(i * lines, b.length);
    o.bytes(b);
  });
  return o.join();
}

// ZIP: the bytes split into the even and the odd ones, each byte as the difference from the one before, then zlib.
function zipBlock(raw: Uint8Array): Uint8Array {
  const t = new Uint8Array(raw.length);
  const half = (raw.length + 1) >> 1;
  for (let i = 0, a = 0, b = half; i < raw.length; i++) t[i & 1 ? b++ : a++] = raw[i];
  for (let i = raw.length - 1; i > 0; i--) t[i] = (t[i] - t[i - 1] + 128 + 256) & 255;
  return zlibSync(t, { level: 6 });
}

// PIZ (OpenEXR's ImfPizCompressor): the 16-bit words of each channel (a float as two) in a plane of their own; the
// values in use mapped to 0..n by a bitmap; a Haar wavelet over each plane; Huffman over all of it.
function pizBlock(raw: Float32Array, nx: number, ny: number, nch: number): Uint8Array {
  const words = new Uint16Array(raw.buffer, raw.byteOffset, raw.length * 2);
  const size = 2;
  const row = nx * size;
  const plane = row * ny;
  // per channel, its lines one after another
  const data = new Uint16Array(words.length);
  for (let y = 0; y < ny; y++)
    for (let c = 0; c < nch; c++) data.set(words.subarray((y * nch + c) * row, (y * nch + c + 1) * row), c * plane + y * row);
  // the bitmap of values used (zero never stored), and the lookup to 0..maxValue
  const bitmap = new Uint8Array(8192);
  for (let i = 0; i < data.length; i++) bitmap[data[i] >> 3] |= 1 << (data[i] & 7);
  bitmap[0] &= ~1;
  let minNZ = 8191,
    maxNZ = 0;
  for (let i = 0; i < 8192; i++)
    if (bitmap[i]) {
      if (minNZ > i) minNZ = i;
      if (maxNZ < i) maxNZ = i;
    }
  const lut = new Uint16Array(65536);
  let k = 0;
  for (let i = 0; i < 65536; i++) if (i === 0 || bitmap[i >> 3] & (1 << (i & 7))) lut[i] = k++;
  const maxValue = k - 1;
  for (let i = 0; i < data.length; i++) data[i] = lut[data[i]];
  for (let c = 0; c < nch; c++) for (let j = 0; j < size; j++) wav2Encode(data, c * plane + j, nx, size, ny, row, maxValue);
  const huf = hufCompress(data);
  const head = minNZ <= maxNZ ? maxNZ - minNZ + 1 : 0;
  const out = new Uint8Array(4 + head + 4 + huf.length);
  const d = new DataView(out.buffer);
  d.setUint16(0, minNZ, true);
  d.setUint16(2, maxNZ, true);
  if (head) out.set(bitmap.subarray(minNZ, maxNZ + 1), 4);
  d.setInt32(4 + head, huf.length, true);
  out.set(huf, 8 + head);
  return out;
}

const MOD = 0xffff;
const s16 = (v: number) => (v << 16) >> 16;

/** OpenEXR's 2D Haar wavelet, in place: 14-bit (signed) when the values fit, 16-bit modular otherwise. */
function wav2Encode(buf: Uint16Array, j: number, nx: number, ox: number, ny: number, oy: number, mx: number) {
  const w14 = mx < 1 << 14;
  const enc = w14
    ? (a: number, b: number): [number, number] => {
        const as = s16(a),
          bs = s16(b);
        return [((as + bs) >> 1) & MOD, (as - bs) & MOD];
      }
    : (a: number, b: number): [number, number] => {
        const ao = (a + 32768) & MOD;
        let m = (ao + b) >> 1;
        const dd = ao - b;
        if (dd < 0) m = (m + 32768) & MOD;
        return [m, dd & MOD];
      };
  const n = nx > ny ? ny : nx;
  let p = 1,
    p2 = 2;
  while (p2 <= n) {
    let py = j;
    const ey = j + oy * (ny - p2);
    const oy1 = oy * p,
      oy2 = oy * p2,
      ox1 = ox * p,
      ox2 = ox * p2;
    for (; py <= ey; py += oy2) {
      let px = py;
      const ex = py + ox * (nx - p2);
      for (; px <= ex; px += ox2) {
        const p01 = px + ox1,
          p10 = px + oy1,
          p11 = p10 + ox1;
        const [i00, i01] = enc(buf[px], buf[p01]);
        const [i10, i11] = enc(buf[p10], buf[p11]);
        [buf[px], buf[p10]] = enc(i00, i10);
        [buf[p01], buf[p11]] = enc(i01, i11);
      }
      if (nx & p) {
        const p10 = px + oy1;
        const [i00, hi] = enc(buf[px], buf[p10]);
        buf[p10] = hi;
        buf[px] = i00;
      }
    }
    if (ny & p) {
      let px = py;
      const ex = py + ox * (nx - p2);
      for (; px <= ex; px += ox2) {
        const p01 = px + ox1;
        const [i00, hi] = enc(buf[px], buf[p01]);
        buf[p01] = hi;
        buf[px] = i00;
      }
    }
    p = p2;
    p2 <<= 1;
  }
}

class Bits {
  out: number[] = [];
  private acc = 0;
  private lc = 0;
  private put(n: number, v: number) {
    this.acc = (this.acc << n) | v;
    this.lc += n;
    while (this.lc >= 8) {
      this.lc -= 8;
      this.out.push((this.acc >>> this.lc) & 255);
    }
    this.acc &= (1 << this.lc) - 1;
  }
  /** the low `n` bits of `v` (n up to 52), the high ones first */
  bits(n: number, v: number) {
    while (n > 16) {
      n -= 16;
      const hi = Math.floor(v / 2 ** n);
      this.put(16, hi & 0xffff);
      v -= hi * 2 ** n;
    }
    this.put(n, v);
  }
  /** pads the last byte; the number of bits written */
  end(): number {
    const nBits = this.out.length * 8 + this.lc;
    if (this.lc) this.out.push((this.acc << (8 - this.lc)) & 255);
    return nBits;
  }
}

const ENCSIZE = 65537;

/** OpenEXR's Huffman (ImfHuf): the code lengths packed, then the codes; a run of a value as the value, a run code, a count. */
function hufCompress(raw: Uint16Array): Uint8Array {
  if (!raw.length) return new Uint8Array(0);
  const frq = new Float64Array(ENCSIZE);
  for (let i = 0; i < raw.length; i++) frq[raw[i]]++;
  let im = 0;
  while (!frq[im]) im++;
  let iM = im;
  for (let i = im; i < ENCSIZE; i++) if (frq[i]) iM = i;
  // the run-length pseudo-symbol
  iM++;
  frq[iM] = 1;
  // the code lengths of a Huffman tree (over a binary heap of the symbols in use)
  const len = new Uint8Array(ENCSIZE);
  const link = new Int32Array(ENCSIZE);
  const heap: number[] = [];
  for (let i = im; i <= iM; i++) {
    link[i] = i;
    if (frq[i]) heap.push(i);
  }
  const less = (a: number, b: number) => frq[a] < frq[b] || (frq[a] === frq[b] && a < b);
  const down = (i: number) => {
    for (;;) {
      const l = i * 2 + 1,
        r = l + 1;
      let m = i;
      if (l < heap.length && less(heap[l], heap[m])) m = l;
      if (r < heap.length && less(heap[r], heap[m])) m = r;
      if (m === i) return;
      [heap[i], heap[m]] = [heap[m], heap[i]];
      i = m;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop()!;
    if (heap.length) (heap[0] = last), down(0);
    return top;
  };
  const push = (v: number) => {
    heap.push(v);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!less(heap[i], heap[p])) break;
      [heap[i], heap[p]] = [heap[p], heap[i]];
      i = p;
    }
  };
  for (let i = (heap.length >> 1) - 1; i >= 0; i--) down(i);
  while (heap.length > 1) {
    const mm = pop();
    const m = pop();
    frq[m] += frq[mm];
    push(m);
    for (let j = m; ; j = link[j]) {
      len[j]++;
      if (link[j] === j) {
        link[j] = mm;
        break;
      }
    }
    for (let j = mm; ; j = link[j]) {
      len[j]++;
      if (link[j] === j) break;
    }
  }
  for (let i = im; i <= iM; i++) if (len[i] > 52) throw new Error("PIZ: a Huffman code too long");
  // the canonical codes (as the reader makes them from the lengths)
  const code = new Float64Array(ENCSIZE);
  const cnt = new Float64Array(59);
  for (let i = 0; i < ENCSIZE; i++) cnt[len[i]]++;
  let c = 0;
  for (let i = 58; i > 0; i--) {
    const nc = Math.floor((c + cnt[i]) / 2);
    cnt[i] = c;
    c = nc;
  }
  for (let i = 0; i < ENCSIZE; i++) if (len[i]) code[i] = cnt[len[i]]++;
  // the table: each length in 6 bits, runs of zero lengths shortened
  const tb = new Bits();
  for (let i = im; i <= iM; i++) {
    const l = len[i];
    if (l === 0) {
      let run = 1;
      while (i < iM && run < 261 && !len[i + 1]) i++, run++;
      if (run >= 2) {
        if (run >= 6) tb.bits(6, 63), tb.bits(8, run - 6);
        else tb.bits(6, 59 + run - 2);
        continue;
      }
    }
    tb.bits(6, l);
  }
  tb.end();
  // the data
  const db = new Bits();
  const send = (s: number, run: number) => {
    if (len[s] + len[iM] + 8 < len[s] * run) {
      db.bits(len[s], code[s]);
      db.bits(len[iM], code[iM]);
      db.bits(8, run);
    } else for (let r = 0; r <= run; r++) db.bits(len[s], code[s]);
  };
  let s = raw[0],
    cs = 0;
  for (let i = 1; i < raw.length; i++) {
    if (s === raw[i] && cs < 255) cs++;
    else send(s, cs), (cs = 0);
    s = raw[i];
  }
  send(s, cs);
  const nBits = db.end();
  const out = new Uint8Array(20 + tb.out.length + db.out.length);
  const d = new DataView(out.buffer);
  d.setUint32(0, im, true);
  d.setUint32(4, iM, true);
  d.setUint32(8, tb.out.length, true);
  d.setUint32(12, nBits, true);
  out.set(tb.out, 20);
  out.set(db.out, 20 + tb.out.length);
  return out;
}

// ------------------------------------------------------------ reading

/** RLE: a signed count, then that many bytes as they are (below 0) or one byte that many times and one more. */
function unRle(packed: Uint8Array, size: number): Uint8Array {
  const t = new Uint8Array(size);
  let o = 0;
  for (let i = 0; i < packed.length && o < size; ) {
    const n = (packed[i++] << 24) >> 24;
    if (n < 0) {
      const k = Math.min(-n, size - o);
      t.set(packed.subarray(i, i + k), o);
      (o += k), (i += -n);
    } else {
      t.fill(packed[i++], o, Math.min(size, o + n + 1));
      o += n + 1;
    }
  }
  return t;
}

/** The ZIP and RLE predictor and byte split undone. */
function unPredict(t: Uint8Array, size: number): Uint8Array {
  for (let i = 1; i < t.length; i++) t[i] = (t[i - 1] + t[i] - 128) & 255;
  const out = new Uint8Array(size);
  const half = (size + 1) >> 1;
  for (let i = 0, a = 0, b = half; i < size; i++) out[i] = t[i & 1 ? b++ : a++];
  return out;
}

/** OpenEXR's 2D Haar wavelet undone, in place. */
function wav2Decode(buf: Uint16Array, j: number, nx: number, ox: number, ny: number, oy: number, mx: number) {
  const w14 = mx < 1 << 14;
  const dec = w14
    ? (l: number, hh: number): [number, number] => {
        const hs = s16(hh);
        const ai = s16(l) + (hs & 1) + (hs >> 1);
        return [ai & MOD, (ai - hs) & MOD];
      }
    : (l: number, hh: number): [number, number] => {
        const bb = (l - (hh >> 1)) & MOD;
        return [(hh + bb - 32768) & MOD, bb];
      };
  const n = nx > ny ? ny : nx;
  let p = 1;
  while (p <= n) p <<= 1;
  p >>= 1;
  let p2 = p;
  p >>= 1;
  while (p >= 1) {
    let py = j;
    const ey = j + oy * (ny - p2);
    const oy1 = oy * p,
      oy2 = oy * p2,
      ox1 = ox * p,
      ox2 = ox * p2;
    for (; py <= ey; py += oy2) {
      let px = py;
      const ex = py + ox * (nx - p2);
      for (; px <= ex; px += ox2) {
        const p01 = px + ox1,
          p10 = px + oy1,
          p11 = p10 + ox1;
        const [i00, i10] = dec(buf[px], buf[p10]);
        const [i01, i11] = dec(buf[p01], buf[p11]);
        [buf[px], buf[p01]] = dec(i00, i01);
        [buf[p10], buf[p11]] = dec(i10, i11);
      }
      if (nx & p) {
        const p10 = px + oy1;
        [buf[px], buf[p10]] = dec(buf[px], buf[p10]);
      }
    }
    if (ny & p) {
      let px = py;
      const ex = py + ox * (nx - p2);
      for (; px <= ex; px += ox2) {
        const p01 = px + ox1;
        [buf[px], buf[p01]] = dec(buf[px], buf[p01]);
      }
    }
    p2 = p;
    p >>= 1;
  }
}

/** Bits from the high end of each byte. */
class InBits {
  private acc = 0;
  private lc = 0;
  constructor(
    private b: Uint8Array,
    public p: number,
  ) {}
  /** where it is (to come back to) */
  mark(): [number, number, number] {
    return [this.p, this.acc, this.lc];
  }
  back(m: [number, number, number]) {
    [this.p, this.acc, this.lc] = m;
  }
  get(n: number): number {
    let v = 0;
    while (n > 0) {
      if (!this.lc) {
        if (this.p >= this.b.length) throw new Error("PIZ: the data ends early");
        this.acc = this.b[this.p++];
        this.lc = 8;
      }
      const k = Math.min(n, this.lc);
      this.lc -= k;
      v = v * 2 ** k + ((this.acc >> this.lc) & ((1 << k) - 1));
      n -= k;
    }
    return v;
  }
}

/** OpenEXR's Huffman undone: `n` 16-bit words. */
function hufUncompress(b: Uint8Array, n: number): Uint16Array {
  const out = new Uint16Array(n);
  if (!n) return out;
  const d = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const im = d.getUint32(0, true),
    iM = d.getUint32(4, true),
    nBits = d.getUint32(12, true);
  if (im >= ENCSIZE || iM >= ENCSIZE) throw new Error("PIZ: a bad Huffman table");
  // the code lengths
  const len = new Uint8Array(ENCSIZE);
  const tb = new InBits(b, 20);
  for (let i = im; i <= iM; i++) {
    const l = tb.get(6);
    if (l === 63) i += tb.get(8) + 6 - 1;
    else if (l >= 59) i += l - 59 + 2 - 1;
    else len[i] = l;
  }
  // the canonical codes, as the writer makes them: per length, a first code and the symbols in order
  const cnt = new Float64Array(59);
  for (let i = 0; i < ENCSIZE; i++) cnt[len[i]]++;
  const first = new Float64Array(59);
  let c = 0;
  for (let i = 58; i > 0; i--) {
    const nc = Math.floor((c + cnt[i]) / 2);
    first[i] = c;
    c = nc;
  }
  const syms: number[][] = Array.from({ length: 59 }, () => []);
  for (let i = 0; i < ENCSIZE; i++) if (len[i]) syms[len[i]].push(i);
  // a table for the codes up to 12 bits, bit by bit beyond
  const FAST = 12;
  const fast = new Int32Array(1 << FAST).fill(-1);
  for (let l = 1; l <= FAST; l++)
    syms[l].forEach((sym, k) => {
      const code = first[l] + k;
      const lo = code * (1 << (FAST - l));
      for (let q = 0; q < 1 << (FAST - l); q++) fast[lo + q] = (sym << 6) | l;
    });
  const data = new InBits(b, tb.p);
  // (the bits in use: read one at a time so as not to run past them)
  let left = nBits;
  let o = 0;
  const bit = () => (left--, data.get(1));
  const symbol = (): number => {
    let v = 0;
    let l = 0;
    // whole steps through the table while there are bits for it
    if (left >= FAST) {
      const m = data.mark();
      const e = fast[data.get(FAST)];
      // (back, then on by the code's own length)
      data.back(m);
      if (e >= 0) {
        data.get(e & 63);
        left -= e & 63;
        return e >> 6;
      }
    }
    for (;;) {
      if (left <= 0 || l >= 58) throw new Error("PIZ: a bad Huffman code");
      v = v * 2 + bit();
      l++;
      const k = v - first[l];
      if (k >= 0 && k < syms[l].length) return syms[l][k];
    }
  };
  while (o < n && left > 0) {
    const sym = symbol();
    if (sym === iM) {
      // a run: the word before, that many times more
      const r = data.get(8);
      left -= 8;
      if (!o) throw new Error("PIZ: a run with nothing before it");
      const w = out[o - 1];
      for (let q = 0; q < r && o < n; q++) out[o++] = w;
    } else out[o++] = sym;
  }
  if (o !== n) throw new Error("PIZ: the data came short");
  return out;
}

/** A PIZ block undone: the channels' words (per channel, its lines one after another) back in their order. */
function unPiz(b: Uint8Array, nx: number, ny: number, sizes: number[]): Uint8Array {
  const d = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const minNZ = d.getUint16(0, true),
    maxNZ = d.getUint16(2, true);
  const bitmap = new Uint8Array(8192);
  let p = 4;
  if (minNZ <= maxNZ) {
    bitmap.set(b.subarray(4, 4 + maxNZ - minNZ + 1), minNZ);
    p += maxNZ - minNZ + 1;
  }
  const lut = new Uint16Array(65536);
  let k = 0;
  for (let i = 0; i < 65536; i++) if (i === 0 || bitmap[i >> 3] & (1 << (i & 7))) lut[k++] = i;
  const maxValue = k - 1;
  const hl = d.getInt32(p, true);
  p += 4;
  const total = sizes.reduce((a, s) => a + s, 0) * nx * ny;
  const data = hufUncompress(b.subarray(p, p + hl), total);
  let start = 0;
  for (const size of sizes) {
    for (let j = 0; j < size; j++) wav2Decode(data, start + j, nx, size, ny, nx * size, maxValue);
    start += nx * ny * size;
  }
  for (let i = 0; i < data.length; i++) data[i] = lut[data[i]];
  // back to lines of channels
  const out = new Uint16Array(total);
  let o = 0;
  const starts: number[] = [];
  start = 0;
  for (const size of sizes) starts.push(start), (start += nx * ny * size);
  for (let y = 0; y < ny; y++)
    sizes.forEach((size, c) => {
      const row = nx * size;
      out.set(data.subarray(starts[c] + y * row, starts[c] + (y + 1) * row), o);
      o += row;
    });
  return new Uint8Array(out.buffer);
}

/** A half float's value. */
function halfToFloat(hv: number): number {
  const s = hv & 0x8000 ? -1 : 1;
  const e = (hv >> 10) & 31;
  const m = hv & 1023;
  if (e === 0) return s * m * 2 ** -24;
  if (e === 31) return m ? NaN : s * Infinity;
  return s * (1 + m / 1024) * 2 ** (e - 15);
}

/** Reads an EXR of scanlines (any of the usual compressions; half, float or uint channels): its size, channels and string attributes. */
export function readExr(buf: Uint8Array): { w: number; h: number; channels: Record<string, Float32Array>; attrs: Record<string, string> } {
  const d = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (d.getUint32(0, true) !== 20000630) throw new Error("not an EXR file");
  let p = 8;
  const cstr = () => {
    let e = p;
    while (buf[e]) e++;
    const s = new TextDecoder().decode(buf.subarray(p, e));
    p = e + 1;
    return s;
  };
  const names: string[] = [];
  /** per channel: 0 uint, 1 half, 2 float */
  const types: number[] = [];
  const attrs: Record<string, string> = {};
  let w = 0,
    h = 0,
    y0w = 0,
    comp = 0;
  for (;;) {
    const name = cstr();
    if (!name) break;
    const type = cstr();
    const size = d.getInt32(p, true);
    p += 4;
    const end = p + size;
    if (type === "chlist") {
      while (buf[p]) {
        names.push(cstr());
        const ty = d.getInt32(p, true);
        if (ty < 0 || ty > 2) throw new Error("an EXR channel of an unknown type");
        if (d.getInt32(p + 8, true) !== 1 || d.getInt32(p + 12, true) !== 1) throw new Error("subsampled EXR channels are not read");
        types.push(ty);
        p += 16;
      }
    } else if (name === "dataWindow") {
      y0w = d.getInt32(p + 4, true);
      w = d.getInt32(p + 8, true) - d.getInt32(p, true) + 1;
      h = d.getInt32(p + 12, true) - d.getInt32(p + 4, true) + 1;
    } else if (type === "compression") comp = buf[p];
    else if (type === "string") attrs[name] = new TextDecoder().decode(buf.subarray(p, end));
    p = end;
  }
  if (comp > 4) throw new Error("this EXR compression is not read (none, RLE, ZIPS, ZIP and PIZ are)");
  const lines = comp === 3 ? 16 : comp === 4 ? 32 : 1;
  const bytes = types.map((ty) => (ty === 1 ? 2 : 4));
  const px = bytes.reduce((a, b) => a + b, 0);
  const channels: Record<string, Float32Array> = {};
  for (const n of names) channels[n] = new Float32Array(w * h);
  const nb = Math.ceil(h / lines);
  for (let b = 0; b < nb; b++) {
    const q = Number(d.getBigUint64(p + b * 8, true));
    const y0 = d.getInt32(q, true);
    const size = d.getInt32(q + 4, true);
    const ny = Math.min(lines, h - y0);
    const full = px * w * ny;
    let block = buf.subarray(q + 8, q + 8 + size);
    // (a block that would not shrink is kept as it is)
    if (size < full) {
      if (comp === 1) block = unPredict(unRle(block, full), full);
      else if (comp === 4) block = unPiz(block, w, ny, bytes.map((x) => x / 2));
      else block = unPredict(unzlibSync(block), full);
    }
    const bd = new DataView(block.buffer, block.byteOffset, block.byteLength);
    let k = 0;
    for (let y = 0; y < ny; y++)
      names.forEach((n, c) => {
        const ch = channels[n],
          row = (y0 - y0w + y) * w;
        const ty = types[c];
        for (let x = 0; x < w; x++) ch[row + x] = ty === 2 ? bd.getFloat32(k + x * 4, true) : ty === 1 ? halfToFloat(bd.getUint16(k + x * 2, true)) : bd.getUint32(k + x * 4, true);
        k += w * bytes[c];
      });
  }
  return { w, h, channels, attrs };
}
