// The container of the old Office files (.doc, .xls): a "compound file" (OLE2), a small file system of streams
// laid out in sectors. Only reading: the streams by name.

const FREE = 0xffffffff;
const END = 0xfffffffe;

export interface CfbEntry {
  name: string;
  type: number; // 1 storage, 2 stream, 5 root
  start: number;
  size: number;
  left: number;
  right: number;
  child: number;
}

const SIG = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
export const isCfb = (b: Uint8Array) => b.length >= 512 && SIG.every((v, i) => b[i] === v);

/** the streams of the file, by name (all levels; a name met twice keeps the first) */
export function readCfb(buf: Uint8Array): Map<string, Uint8Array> {
  if (!isCfb(buf)) throw new Error("not a compound file");
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const u32 = (o: number) => (o + 4 <= buf.length ? dv.getUint32(o, true) : END);
  const secSize = 1 << dv.getUint16(0x1e, true);
  const miniSize = 1 << dv.getUint16(0x20, true);
  const nFat = u32(0x2c);
  const dirStart = u32(0x30);
  const cutoff = u32(0x38);
  const miniFatStart = u32(0x3c);
  let difat = u32(0x44);
  const nDifat = u32(0x48);
  const secOff = (s: number) => (s + 1) * secSize;
  // the FAT's own sectors: 109 in the header, the rest in a chain of DIFAT sectors
  const fatSecs: number[] = [];
  for (let i = 0; i < 109 && fatSecs.length < nFat; i++) {
    const s = u32(0x4c + i * 4);
    if (s !== FREE) fatSecs.push(s);
  }
  for (let n = 0; n < nDifat && difat !== END && difat !== FREE && fatSecs.length < nFat; n++) {
    const o = secOff(difat);
    const per = secSize / 4 - 1;
    for (let i = 0; i < per && fatSecs.length < nFat; i++) {
      const s = u32(o + i * 4);
      if (s !== FREE) fatSecs.push(s);
    }
    difat = u32(o + per * 4);
  }
  const fat: number[] = [];
  for (const s of fatSecs) {
    const o = secOff(s);
    for (let i = 0; i < secSize / 4; i++) fat.push(u32(o + i * 4));
  }
  const chain = (start: number, table: number[]) => {
    const out: number[] = [];
    const seen = new Set<number>();
    for (let s = start; s !== END && s !== FREE && s < table.length && !seen.has(s); s = table[s]) {
      seen.add(s);
      out.push(s);
    }
    return out;
  };
  const readChain = (start: number, size?: number) => {
    const secs = chain(start, fat);
    const out = new Uint8Array(secs.length * secSize);
    secs.forEach((s, i) => out.set(buf.subarray(secOff(s), Math.min(buf.length, secOff(s) + secSize)), i * secSize));
    return size === undefined ? out : out.subarray(0, Math.min(size, out.length));
  };
  // directory
  const dir = readChain(dirStart);
  const ddv = new DataView(dir.buffer, dir.byteOffset, dir.byteLength);
  const entries: CfbEntry[] = [];
  for (let o = 0; o + 128 <= dir.length; o += 128) {
    const nl = Math.min(64, ddv.getUint16(o + 0x40, true));
    let name = "";
    for (let i = 0; i + 1 < nl - 1; i += 2) name += String.fromCharCode(ddv.getUint16(o + i, true));
    entries.push({
      name,
      type: dir[o + 0x42],
      left: ddv.getUint32(o + 0x44, true),
      right: ddv.getUint32(o + 0x48, true),
      child: ddv.getUint32(o + 0x4c, true),
      start: ddv.getUint32(o + 0x74, true),
      size: ddv.getUint32(o + 0x78, true),
    });
  }
  const root = entries[0];
  // the mini stream (the root's stream) holds the small streams in 64-byte pieces
  const miniStream = root ? readChain(root.start, root.size) : new Uint8Array();
  const miniFat: number[] = [];
  if (miniFatStart !== END && miniFatStart !== FREE) {
    const mf = readChain(miniFatStart);
    const mdv = new DataView(mf.buffer, mf.byteOffset, mf.byteLength);
    for (let i = 0; i + 4 <= mf.length; i += 4) miniFat.push(mdv.getUint32(i, true));
  }
  const readMini = (start: number, size: number) => {
    const secs = chain(start, miniFat);
    const out = new Uint8Array(secs.length * miniSize);
    secs.forEach((s, i) => out.set(miniStream.subarray(s * miniSize, s * miniSize + miniSize), i * miniSize));
    return out.subarray(0, Math.min(size, out.length));
  };
  const streams = new Map<string, Uint8Array>();
  for (const e of entries.slice(1)) {
    if (e.type !== 2 || streams.has(e.name)) continue;
    streams.set(e.name, e.size < cutoff ? readMini(e.start, e.size) : readChain(e.start, e.size));
  }
  return streams;
}
