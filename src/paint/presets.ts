// Photoshop preset files: layer styles (.asl), patterns (.pat, Photoshop's and GIMP's), gradients (.grd).
// Layer styles come through the same conversion as styles inside .psd files.
import { createReader, readPattern, readUint16, readUint32, readSignature, readUnicodeString, readPascalString, readUint8 } from "ag-psd/dist/psdReader";
import { readVersionAndDescriptor, parseEffects, parseVectorContent } from "ag-psd/dist/descriptor";
import type { EffectSolidGradient, LayerEffectsInfo, PatternInfo } from "ag-psd";
import { canvas, ctx2d } from "./doc";
import type { Grad } from "./gradient";
import type { LayerFx } from "./layerfx";
import { fxFromPsd, gradFromPsd } from "./psd";

export interface PatternPreset {
  id: string;
  name: string;
  canvas: HTMLCanvasElement;
}
export interface StylePreset {
  name: string;
  fx: LayerFx;
}
export interface GradPreset {
  name: string;
  grad: Grad;
}

function patternCanvas(p: PatternInfo): HTMLCanvasElement {
  const c = canvas(p.bounds.w, p.bounds.h);
  const img = new ImageData(Math.max(1, p.bounds.w), Math.max(1, p.bounds.h));
  img.data.set(p.data.subarray(0, img.data.length));
  ctx2d(c).putImageData(img, 0, 0);
  return c;
}
const nameOf = (s: string) => s.replace(/^\$\$\$\/[^=]*=/, "");

/** Patterns stored one after another, each with its length first (in .asl files and the PSD "Patt" block). */
function patternsSized(bytes: Uint8Array, start: number, end: number): PatternPreset[] {
  const r = createReader(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  r.offset = start;
  const out: PatternPreset[] = [];
  while (r.offset + 8 < end) {
    const at = r.offset;
    let len = r.view.getUint32(at);
    while (len % 4) len++;
    try {
      const p = readPattern(r);
      out.push({ id: p.id, name: nameOf(p.name), canvas: patternCanvas(p) });
    } catch {
      // skipped (a colour mode or depth not read)
    }
    r.offset = at + 4 + len;
  }
  return out;
}

/** A .pat file (Photoshop's "8BPT" or GIMP's "GPAT"). */
export function readPat(bytes: Uint8Array, fileName = "pattern"): PatternPreset[] {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sig = String.fromCharCode(...bytes.subarray(0, 4));
  if (sig === "8BPT") {
    const count = dv.getUint32(6);
    const out: PatternPreset[] = [];
    let p = 10;
    for (let i = 0; i < count && p + 8 < bytes.length; i++) {
      // each pattern: version, colour mode, a point, names, a palette when indexed, then image data with its length
      const r = createReader(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      r.offset = p;
      const version = readUint32(r);
      if (version !== 1) break;
      const mode = readUint32(r);
      r.offset += 4;
      readUnicodeString(r);
      readPascalString(r, 1);
      if (mode === 2) r.offset += 256 * 3 + (r.view.getUint32(r.offset) !== 3 ? 4 : 0);
      readUint32(r); // image data version (3)
      const len = readUint32(r);
      const end = r.offset + len;
      // read it as a length-prefixed pattern
      const one = new Uint8Array(4 + (end - p));
      new DataView(one.buffer).setUint32(0, end - p);
      one.set(bytes.subarray(p, end), 4);
      try {
        const pi = readPattern(createReader(one.buffer));
        out.push({ id: pi.id, name: nameOf(pi.name), canvas: patternCanvas(pi) });
      } catch {}
      p = end;
    }
    return out;
  }
  // GIMP: header size, version, width, height, bytes per pixel, "GPAT", name, then the pixels
  const hs = dv.getUint32(0),
    w = dv.getUint32(8),
    h = dv.getUint32(12),
    bpp = dv.getUint32(16);
  if (String.fromCharCode(...bytes.subarray(20, 24)) !== "GPAT" || !w || !h || bpp < 1 || bpp > 4) throw new Error("not a pattern file");
  const name = new TextDecoder().decode(bytes.subarray(24, hs)).replace(/\0+$/, "") || fileName;
  const img = new ImageData(w, h);
  const src = bytes.subarray(hs);
  for (let i = 0; i < w * h; i++) {
    const s = src.subarray(i * bpp, i * bpp + bpp);
    const [r, g, b, a] = bpp === 1 ? [s[0], s[0], s[0], 255] : bpp === 2 ? [s[0], s[0], s[0], s[1]] : bpp === 3 ? [s[0], s[1], s[2], 255] : [s[0], s[1], s[2], s[3]];
    img.data.set([r, g, b, a], i * 4);
  }
  const c = canvas(w, h);
  ctx2d(c).putImageData(img, 0, 0);
  return [{ id: `gimp-${name}-${w}x${h}`, name, canvas: c }];
}

/** A .asl file: its patterns, and its styles as our layer styles. */
export function readAsl(bytes: Uint8Array): { patterns: PatternPreset[]; styles: StylePreset[] } {
  const r = createReader(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  readUint16(r);
  if (readSignature(r) !== "8BSL") throw new Error("not a styles file");
  readUint16(r); // patterns' version
  const plen = readUint32(r);
  const patterns = patternsSized(bytes, r.offset, r.offset + plen);
  r.offset += plen;
  const count = readUint32(r);
  const styles: StylePreset[] = [];
  for (let i = 0; i < count && r.offset + 4 < bytes.length; i++) {
    const len = readUint32(r);
    const start = r.offset;
    try {
      const head = readVersionAndDescriptor(r);
      const body = readVersionAndDescriptor(r);
      const lefx = body?.Lefx ?? body?.lefx;
      if (lefx) {
        const fx = fxFromPsd(parseEffects(lefx, r) as LayerEffectsInfo, 120);
        if (fx) styles.push({ name: nameOf(String(head?.["Nm  "] ?? `Style ${i + 1}`)), fx });
      }
    } catch {
      // a style we cannot read is skipped
    }
    // the next style starts on a 4-byte boundary
    r.offset = start + len;
    while (r.offset % 4) r.offset++;
  }
  return { patterns, styles };
}

/** A .grd file (Photoshop 6 and later). */
export function readGrd(bytes: Uint8Array): GradPreset[] {
  const r = createReader(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (readSignature(r) !== "8BGR") throw new Error("not a gradients file");
  const version = readUint16(r);
  if (version === 5) {
    const d = readVersionAndDescriptor(r);
    const out: GradPreset[] = [];
    for (const item of d?.GrdL ?? []) {
      try {
        const g = parseVectorContent({ Grad: item.Grad, Type: "GrdT.Lnr " } as never) as unknown as EffectSolidGradient;
        if (g.type === "solid") out.push({ name: nameOf(g.name ?? ""), grad: gradFromPsd(g) });
      } catch {}
    }
    return out;
  }
  // version 3 (Photoshop 5): plain records
  const n = readUint16(r);
  const out: GradPreset[] = [];
  for (let i = 0; i < n; i++) {
    const nl = readUint8(r);
    let name = "";
    for (let k = 0; k < nl; k++) name += String.fromCharCode(readUint8(r));
    const nc = readUint16(r);
    const stops: Grad["stops"] = [];
    for (let k = 0; k < nc; k++) {
      const loc = readUint32(r);
      readUint32(r); // midpoint
      const model = readUint16(r);
      const v = [readUint16(r), readUint16(r), readUint16(r), readUint16(r)];
      readUint16(r); // user, foreground or background colour
      const hx = (x: number) => Math.round(x / 257).toString(16).padStart(2, "0");
      stops.push({ p: loc / 4096, c: model === 0 ? `#${hx(v[0])}${hx(v[1])}${hx(v[2])}` : "#808080" });
    }
    const nt = readUint16(r);
    const alpha: Grad["alpha"] = [];
    for (let k = 0; k < nt; k++) {
      const loc = readUint32(r);
      readUint32(r);
      alpha.push({ p: loc / 4096, a: readUint16(r) / 255 });
    }
    r.offset += 6; // extra fields
    if (stops.length) out.push({ name, grad: { stops, alpha: alpha.length ? alpha : [{ p: 0, a: 1 }, { p: 1, a: 1 }] } });
  }
  return out;
}
