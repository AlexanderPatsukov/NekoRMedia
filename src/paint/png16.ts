// 16-bit PNG (RGBA, 16 bits a sample): written for 16-bit documents (export and the layers of .nvpaint files) and
// read back without losing the low bits, which the browser's own decoder drops.
import { canvas, readPx, tooBig, writePx } from "./doc";
import { crc32 } from "./icc";

async function zlib(b: Uint8Array, inflate: boolean): Promise<Uint8Array> {
  const s = new Blob([b as BlobPart]).stream().pipeThrough(inflate ? new DecompressionStream("deflate") : new CompressionStream("deflate"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** A canvas as a 16-bit RGBA PNG (an 8-bit canvas is widened). */
export async function encodePng16(c: HTMLCanvasElement): Promise<Uint8Array> {
  const W = c.width,
    H = c.height;
  const px = readPx(c);
  const stride = W * 8;
  const raw = new Uint8Array(H * (stride + 1));
  const row = new Uint8Array(stride);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W * 4; x++) {
      const v = Math.round(Math.max(0, Math.min(255, px[y * W * 4 + x])) * 257);
      row[x * 2] = v >> 8;
      row[x * 2 + 1] = v & 255;
    }
    // filter 1 (Sub): each byte less the one a pixel (8 bytes) before it
    const o = y * (stride + 1);
    raw[o] = 1;
    for (let i = 0; i < stride; i++) raw[o + 1 + i] = (row[i] - (i >= 8 ? row[i - 8] : 0)) & 255;
  }
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, W);
  dv.setUint32(4, H);
  ihdr.set([16, 6, 0, 0, 0], 8);
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", await zlib(raw, false)), chunk("IEND", new Uint8Array())];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Whether PNG bytes hold 16 bits a sample. */
export function isPng16(b: Uint8Array): boolean {
  return b.length > 33 && b[0] === 137 && b[1] === 80 && String.fromCharCode(...b.subarray(12, 16)) === "IHDR" && b[24] === 16;
}

/**
 * A 16-bit PNG as a 16-bit canvas (grey, grey + alpha, RGB, RGBA; not interlaced), or null for anything else
 * (the browser reads those).
 */
export async function decodePng16(b: Uint8Array): Promise<HTMLCanvasElement | null> {
  if (!isPng16(b)) return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const W = dv.getUint32(16),
    H = dv.getUint32(20);
  const type = b[25],
    interlace = b[28];
  const spp = ({ 0: 1, 2: 3, 4: 2, 6: 4 } as Record<number, number>)[type];
  // bigger than a canvas holds: the browser's decoder and a smaller copy (see `fitImage`)
  if (!spp || interlace || tooBig(W, H)) return null;
  const idat: Uint8Array[] = [];
  for (let at = 8; at + 8 <= b.length; ) {
    const len = dv.getUint32(at);
    const t = String.fromCharCode(...b.subarray(at + 4, at + 8));
    if (t === "IDAT") idat.push(b.subarray(at + 8, at + 8 + len));
    if (t === "IEND") break;
    at += 12 + len;
  }
  const z = new Uint8Array(idat.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of idat) {
    z.set(p, o);
    o += p.length;
  }
  const raw = await zlib(z, true);
  const bpp = spp * 2,
    stride = W * bpp;
  const cur = new Uint8Array(stride),
    prev = new Uint8Array(stride);
  const px = new Float32Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    const r = y * (stride + 1);
    const f = raw[r];
    for (let i = 0; i < stride; i++) {
      const x = raw[r + 1 + i];
      const a = i >= bpp ? cur[i - bpp] : 0,
        up = prev[i],
        c = i >= bpp ? prev[i - bpp] : 0;
      let v: number;
      if (f === 0) v = x;
      else if (f === 1) v = x + a;
      else if (f === 2) v = x + up;
      else if (f === 3) v = x + ((a + up) >> 1);
      else {
        const p = a + up - c;
        const pa = Math.abs(p - a),
          pb = Math.abs(p - up),
          pc = Math.abs(p - c);
        v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? up : c);
      }
      cur[i] = v & 255;
    }
    for (let x = 0; x < W; x++) {
      const s = (k: number) => ((cur[x * bpp + k * 2] << 8) | cur[x * bpp + k * 2 + 1]) / 257;
      const o4 = (y * W + x) * 4;
      if (spp >= 3) {
        px[o4] = s(0);
        px[o4 + 1] = s(1);
        px[o4 + 2] = s(2);
      } else px[o4] = px[o4 + 1] = px[o4 + 2] = s(0);
      px[o4 + 3] = spp === 4 ? s(3) : spp === 2 ? s(1) : 255;
    }
    prev.set(cur);
  }
  const out = canvas(W, H, true);
  writePx(out, px, W, H);
  return out;
}
