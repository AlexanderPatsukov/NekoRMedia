// Tags and cover pictures of audio files, read with no library: ID3v2.2/2.3/2.4 and ID3v1 (MP3), FLAC's Vorbis
// comments and PICTURE blocks, Ogg Vorbis/Opus comments (with METADATA_BLOCK_PICTURE covers), MP4/M4A "ilst"
// items, and Matroska/WebM tags and attached pictures. Only the parts that hold tags are read, through a reader the caller gives (the app reads byte ranges of the
// file; tests give a buffer). Pure: tested in tests/paint/tests.ts ("Player:").

export interface Cover {
  mime: string;
  data: Uint8Array;
}

export interface Tags {
  title?: string;
  artist?: string;
  album?: string;
  year?: number;
  trackNo?: number;
  /** unsynchronised lyrics (USLT, LYRICS, ©lyr) */
  lyrics?: string;
  cover?: Cover;
}

/** Reads `len` bytes from `offset` (fewer at the end of the file). */
export type ByteReader = (offset: number, len: number) => Promise<Uint8Array>;

/** The most a tag block may take (larger ones are cut there: the cover is then left out). */
const MAX_BLOCK = 16 * 1024 * 1024;

// ------------------------------------------------------------ text

const dec = (label: string, b: Uint8Array) => {
  try {
    return new TextDecoder(label).decode(b);
  } catch {
    return "";
  }
};

/** One-byte text: Latin-1, unless it reads as Cyrillic in Windows-1251 (old Russian MP3 tags were written so):
 *  then most letters are bytes from 0xC0 up (or Ё/ё), not ASCII letters. */
export function decodeLatin(b: Uint8Array): string {
  let ascii = 0;
  let cyr = 0;
  let other = 0;
  for (const c of b) {
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) ascii++;
    else if (c >= 0xc0 || c === 0xa8 || c === 0xb8) cyr++;
    else if (c >= 0x80) other++;
  }
  return dec(cyr > ascii && cyr > other * 4 ? "windows-1251" : "latin1", b);
}

const clean = (s: string) => s.replace(/\0+$/, "").replace(/\0/g, " / ").trim();

/** ID3 text in one of its four encodings (0 Latin-1, 1 UTF-16 with a BOM, 2 UTF-16BE, 3 UTF-8). */
function id3Text(enc: number, b: Uint8Array): string {
  if (enc === 1) {
    if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) return dec("utf-16be", b.subarray(2));
    if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return dec("utf-16le", b.subarray(2));
    return dec("utf-16le", b);
  }
  if (enc === 2) return dec("utf-16be", b);
  if (enc === 3) return dec("utf-8", b);
  return decodeLatin(b);
}

/** Where a string in encoding `enc` ends (its terminator: one zero byte, or two on an even offset for UTF-16). */
function textEnd(b: Uint8Array, from: number, enc: number): number {
  if (enc === 1 || enc === 2) {
    for (let i = from; i + 1 < b.length; i += 2) if (b[i] === 0 && b[i + 1] === 0) return i;
    return b.length;
  }
  const i = b.indexOf(0, from);
  return i < 0 ? b.length : i;
}
const termLen = (enc: number) => (enc === 1 || enc === 2 ? 2 : 1);

const num = (s: string | undefined) => {
  const m = /\d+/.exec(s ?? "");
  return m ? Number(m[0]) : undefined;
};
const yearOf = (s: string | undefined) => {
  const m = /\b(\d{4})\b/.exec(s ?? "");
  return m ? Number(m[1]) : undefined;
};

/** Picture bytes' type from their first bytes (some tags name it wrongly or not at all). */
export function sniffImage(b: Uint8Array, fallback = "image/jpeg"): string {
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "image/gif";
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57) return "image/webp";
  if (b[0] === 0x42 && b[1] === 0x4d) return "image/bmp";
  return fallback;
}

// ------------------------------------------------------------ ID3v2 / ID3v1

const syncsafe = (b: Uint8Array, o: number) => ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
const u32be = (b: Uint8Array, o: number) => ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
const u32le = (b: Uint8Array, o: number) => ((b[o + 3] << 24) >>> 0) + (b[o + 2] << 16) + (b[o + 1] << 8) + b[o];
const ascii = (b: Uint8Array, o: number, n: number) => String.fromCharCode(...b.subarray(o, o + n));

/** Undoes ID3 unsynchronisation (every 0xFF 0x00 back to 0xFF). */
function unsync(b: Uint8Array): Uint8Array {
  const out = new Uint8Array(b.length);
  let n = 0;
  for (let i = 0; i < b.length; i++) {
    out[n++] = b[i];
    if (b[i] === 0xff && b[i + 1] === 0) i++;
  }
  return out.subarray(0, n);
}

/** The size of an ID3v2 tag that starts the file (header and footer included), or 0. */
export function id3Size(head: Uint8Array): number {
  if (head.length < 10 || ascii(head, 0, 3) !== "ID3") return 0;
  return 10 + syncsafe(head, 6) + (head[5] & 0x10 ? 10 : 0);
}

/** An ID3v2 tag's fields (the tag from its "ID3" header on). */
export function parseId3v2(tag: Uint8Array): Tags {
  const out: Tags = {};
  if (id3Size(tag) === 0) return out;
  const ver = tag[3];
  const flags = tag[5];
  const end = Math.min(tag.length, 10 + syncsafe(tag, 6));
  let body = tag.subarray(10, end);
  if (ver < 4 && flags & 0x80) body = unsync(body);
  let p = 0;
  if (flags & 0x40) p = ver === 3 ? 4 + u32be(body, 0) : ver === 4 ? syncsafe(body, 0) : 0;
  const idLen = ver === 2 ? 3 : 4;
  const hdrLen = ver === 2 ? 6 : 10;
  let picType = -1;
  while (p + hdrLen <= body.length) {
    const id = ascii(body, p, idLen);
    if (!/^[A-Z0-9]+$/.test(id)) break; // padding
    const size = ver === 2 ? (body[p + 3] << 16) | (body[p + 4] << 8) | body[p + 5] : ver === 4 ? syncsafe(body, p + 4) : u32be(body, p + 4);
    const fmt = ver === 2 ? 0 : body[p + 9];
    let data = body.subarray(p + hdrLen, Math.min(body.length, p + hdrLen + size));
    p += hdrLen + size;
    if (ver === 4) {
      if (fmt & 0x0c) continue; // compressed or encrypted
      if (fmt & 0x01) data = data.subarray(4);
      if (fmt & 0x02) data = unsync(data);
    } else if (ver === 3) {
      if (fmt & 0xc0) continue;
      if (fmt & 0x20) data = data.subarray(1);
    }
    if (!data.length) continue;
    const enc = data[0];
    const text = () => clean(id3Text(enc, data.subarray(1)));
    switch (id) {
      case "TIT2":
      case "TT2":
        out.title = text() || out.title;
        break;
      case "TPE1":
      case "TP1":
        out.artist = text() || out.artist;
        break;
      case "TPE2":
      case "TP2":
        if (!out.artist) out.artist = text() || undefined;
        break;
      case "TALB":
      case "TAL":
        out.album = text() || out.album;
        break;
      case "TYER":
      case "TYE":
      case "TDRC":
      case "TORY":
        out.year = out.year ?? yearOf(text());
        break;
      case "TRCK":
      case "TRK":
        out.trackNo = num(text());
        break;
      case "USLT":
      case "ULT": {
        // encoding, language (3), a description, then the text
        const d = textEnd(data, 4, enc);
        const lyr = id3Text(enc, data.subarray(d + termLen(enc))).replace(/\0+$/, "").trim();
        if (lyr && !out.lyrics) out.lyrics = lyr;
        break;
      }
      case "APIC":
      case "PIC": {
        let q: number;
        let mime: string;
        if (id === "PIC") {
          const f = ascii(data, 1, 3).toUpperCase();
          mime = f === "PNG" ? "image/png" : "image/jpeg";
          q = 4;
        } else {
          const m = data.indexOf(0, 1);
          if (m < 0) break;
          mime = ascii(data, 1, m - 1).toLowerCase();
          if (mime && !mime.includes("/")) mime = `image/${mime === "jpg" ? "jpeg" : mime}`;
          q = m + 1;
        }
        const type = data[q];
        const d = textEnd(data, q + 1, enc);
        const img = data.subarray(d + termLen(enc));
        // the front cover (type 3) wins over any other picture
        if (img.length > 16 && (picType < 0 || (type === 3 && picType !== 3))) {
          out.cover = { mime: sniffImage(img, mime || "image/jpeg"), data: img };
          picType = type;
        }
        break;
      }
    }
  }
  return out;
}

/** The 128-byte ID3v1 tag at a file's end. */
export function parseId3v1(b: Uint8Array): Tags {
  if (b.length < 128 || ascii(b, 0, 3) !== "TAG") return {};
  const f = (o: number, n: number) => clean(decodeLatin(b.subarray(o, o + n))) || undefined;
  return { title: f(3, 30), artist: f(33, 30), album: f(63, 30), year: yearOf(f(93, 4)), trackNo: b[125] === 0 && b[126] ? b[126] : undefined };
}

// ------------------------------------------------------------ Vorbis comments and FLAC pictures

/** A FLAC PICTURE block (also what METADATA_BLOCK_PICTURE holds, base64): type, MIME, description, sizes, data. */
export function parseFlacPicture(b: Uint8Array): (Cover & { type: number }) | null {
  if (b.length < 32) return null;
  const type = u32be(b, 0);
  const ml = u32be(b, 4);
  const mime = ascii(b, 8, ml);
  let o = 8 + ml;
  const dl = u32be(b, o);
  o += 4 + dl + 16;
  const n = u32be(b, o);
  o += 4;
  if (o + n > b.length || n < 16) return null;
  const data = b.subarray(o, o + n);
  return { type, mime: sniffImage(data, mime || "image/jpeg"), data };
}

const unb64 = (s: string) => {
  try {
    const bin = atob(s.replace(/\s+/g, ""));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return new Uint8Array(0);
  }
};

/** A Vorbis comment block (FLAC's VORBIS_COMMENT, Ogg's comment header without its packet prefix). */
export function parseVorbisComment(b: Uint8Array): Tags {
  const out: Tags = {};
  if (b.length < 8) return out;
  let o = 4 + u32le(b, 0);
  const count = u32le(b, o);
  o += 4;
  const artists: string[] = [];
  let coverMime = "";
  let picType = -1;
  for (let i = 0; i < count && o + 4 <= b.length; i++) {
    const len = u32le(b, o);
    o += 4;
    const s = dec("utf-8", b.subarray(o, Math.min(b.length, o + len)));
    o += len;
    const eq = s.indexOf("=");
    if (eq < 0) continue;
    const key = s.slice(0, eq).toUpperCase();
    const val = s.slice(eq + 1).trim();
    if (!val) continue;
    switch (key) {
      case "TITLE":
        out.title ??= val;
        break;
      case "ARTIST":
        artists.push(val);
        break;
      case "ALBUMARTIST":
      case "ALBUM ARTIST":
        if (!artists.length) artists.push(val);
        break;
      case "ALBUM":
        out.album ??= val;
        break;
      case "DATE":
      case "YEAR":
      case "ORIGINALDATE":
        out.year ??= yearOf(val);
        break;
      case "TRACKNUMBER":
        out.trackNo ??= num(val);
        break;
      case "LYRICS":
      case "UNSYNCEDLYRICS":
        out.lyrics ??= val;
        break;
      case "METADATA_BLOCK_PICTURE": {
        const pic = parseFlacPicture(unb64(val));
        if (pic && (picType < 0 || (pic.type === 3 && picType !== 3))) {
          out.cover = { mime: pic.mime, data: pic.data };
          picType = pic.type;
        }
        break;
      }
      case "COVERARTMIME":
        coverMime = val;
        break;
      case "COVERART": {
        const data = unb64(val);
        if (data.length > 16 && !out.cover) out.cover = { mime: sniffImage(data, coverMime || "image/jpeg"), data };
        break;
      }
    }
  }
  if (artists.length) out.artist = [...new Set(artists)].join(", ");
  return out;
}

// ------------------------------------------------------------ Ogg

/** The first packets of an Ogg file's first stream, from as many bytes of it as were read (a packet cut by the end
 *  of `b` is left out). */
export function oggPackets(b: Uint8Array, want = 2): Uint8Array[] {
  const packets: Uint8Array[] = [];
  let parts: Uint8Array[] = [];
  let serial = -1;
  let o = 0;
  while (o + 27 <= b.length && packets.length < want) {
    if (ascii(b, o, 4) !== "OggS") break;
    const sn = u32le(b, o + 14);
    const nseg = b[o + 26];
    const segs = b.subarray(o + 27, o + 27 + nseg);
    let d = o + 27 + nseg;
    if (serial < 0) serial = sn;
    const mine = sn === serial;
    for (const len of segs) {
      if (d + len > b.length) return packets;
      if (mine) parts.push(b.subarray(d, d + len));
      d += len;
      if (len < 255 && mine) {
        const total = parts.reduce((n, x) => n + x.length, 0);
        const pk = new Uint8Array(total);
        let k = 0;
        for (const x of parts) {
          pk.set(x, k);
          k += x.length;
        }
        packets.push(pk);
        parts = [];
        if (packets.length >= want) return packets;
      }
    }
    o = d;
  }
  return packets;
}

/** Tags from an Ogg file's comment header (Vorbis "\x03vorbis…" or Opus "OpusTags…"); null when the bytes read did
 *  not hold all of it. */
export function parseOggTags(b: Uint8Array): Tags | null {
  const pk = oggPackets(b, 2);
  if (pk.length < 2) return null;
  const c = pk[1];
  if (c[0] === 3 && ascii(c, 1, 6) === "vorbis") return parseVorbisComment(c.subarray(7));
  if (ascii(c, 0, 8) === "OpusTags") return parseVorbisComment(c.subarray(8));
  return {};
}

// ------------------------------------------------------------ MP4 / M4A

interface Atom {
  type: string;
  start: number;
  /** where its content starts */
  body: number;
  end: number;
}

/** The atoms in b[from, to). */
function atoms(b: Uint8Array, from: number, to: number): Atom[] {
  const out: Atom[] = [];
  let o = from;
  while (o + 8 <= to) {
    let size = u32be(b, o);
    const type = dec("latin1", b.subarray(o + 4, o + 8));
    let body = o + 8;
    if (size === 1) {
      if (o + 16 > to) break;
      size = u32be(b, o + 8) * 2 ** 32 + u32be(b, o + 12);
      body = o + 16;
    } else if (size === 0) size = to - o;
    if (size < 8) break;
    out.push({ type, start: o, body, end: Math.min(to, o + size) });
    o += size;
  }
  return out;
}
const child = (b: Uint8Array, a: Atom | undefined, type: string, skip = 0) => (a ? atoms(b, a.body + skip, a.end).find((x) => x.type === type) : undefined);

/** Tags from an MP4 "moov" atom (all of it, from its size field on). */
export function parseMp4Moov(b: Uint8Array): Tags {
  const out: Tags = {};
  const moov = atoms(b, 0, b.length).find((a) => a.type === "moov");
  const udta = child(b, moov, "udta");
  // "meta" is a full box (4 bytes of version and flags) in the ISO form; QuickTime's has none
  let meta = child(b, udta, "meta");
  if (!meta) return out;
  let ilst = child(b, meta, "ilst", 4) ?? child(b, meta, "ilst");
  if (!ilst) {
    meta = child(b, moov, "meta");
    ilst = child(b, meta, "ilst", 4) ?? child(b, meta, "ilst");
  }
  if (!ilst) return out;
  for (const item of atoms(b, ilst.body, ilst.end)) {
    const data = child(b, item, "data");
    if (!data || data.end - data.body < 8) continue;
    const kind = u32be(b, data.body) & 0xffffff;
    const v = b.subarray(data.body + 8, data.end);
    const s = () => dec("utf-8", v).trim();
    switch (item.type) {
      case "©nam":
        out.title = s() || undefined;
        break;
      case "©ART":
        out.artist = s() || out.artist;
        break;
      case "aART":
        if (!out.artist) out.artist = s() || undefined;
        break;
      case "©alb":
        out.album = s() || undefined;
        break;
      case "©day":
        out.year = yearOf(s());
        break;
      case "©lyr":
        out.lyrics = s() || undefined;
        break;
      case "trkn":
        if (v.length >= 4) out.trackNo = (v[2] << 8) | v[3] || undefined;
        break;
      case "covr":
        if (v.length > 16) out.cover = { mime: sniffImage(v, kind === 14 ? "image/png" : "image/jpeg"), data: v };
        break;
    }
  }
  return out;
}

// ------------------------------------------------------------ reading a file

/** A file's tags by its extension, reading only what holds them. */
export async function readTags(read: ByteReader, size: number, ext: string): Promise<Tags> {
  ext = ext.toLowerCase();
  if (ext === "mp3" || ext === "aac") {
    const head = await read(0, 10);
    const n = id3Size(head);
    const v2 = n ? parseId3v2(await read(0, Math.min(n, MAX_BLOCK))) : {};
    if (v2.title || !size || size < 128) return v2;
    // no ID3v2 title: an ID3v1 tag at the end, perhaps
    const v1 = parseId3v1(await read(size - 128, 128));
    return { ...v1, ...v2, title: v2.title ?? v1.title, artist: v2.artist ?? v1.artist, album: v2.album ?? v1.album };
  }
  if (ext === "flac") {
    const out: Tags = {};
    if (ascii(await read(0, 4), 0, 4) !== "fLaC") return out;
    let o = 4;
    for (let i = 0; i < 64; i++) {
      const hd = await read(o, 4);
      if (hd.length < 4) break;
      const last = hd[0] & 0x80;
      const type = hd[0] & 0x7f;
      const len = (hd[1] << 16) | (hd[2] << 8) | hd[3];
      if (type === 4) {
        const had = out.cover;
        Object.assign(out, parseVorbisComment(await read(o + 4, Math.min(len, MAX_BLOCK))));
        if (had) out.cover = had;
      }
      if (type === 6 && len <= MAX_BLOCK) {
        const pic = parseFlacPicture(await read(o + 4, len));
        if (pic && (!out.cover || pic.type === 3)) out.cover = { mime: pic.mime, data: pic.data };
      }
      o += 4 + len;
      if (last) break;
    }
    return out;
  }
  if (ext === "ogg" || ext === "oga" || ext === "opus") {
    // the comment header comes right after the first page; a cover in it can make it long
    for (let n = 256 * 1024; n <= MAX_BLOCK; n *= 4) {
      const b = await read(0, n);
      const t = parseOggTags(b);
      if (t) return t;
      if (b.length < n) break;
    }
    return {};
  }
  if (ext === "m4a" || ext === "mp4" || ext === "m4b" || ext === "m4v" || ext === "mov") {
    // the top-level atoms: moov may come after the sound ("mdat"), so it is looked for by its headers
    let o = 0;
    for (let i = 0; i < 32 && (!size || o < size); i++) {
      const hd = await read(o, 16);
      if (hd.length < 8) break;
      let len = u32be(hd, 0);
      const type = dec("latin1", hd.subarray(4, 8));
      if (len === 1) len = u32be(hd, 8) * 2 ** 32 + u32be(hd, 12);
      else if (len === 0) len = size ? size - o : MAX_BLOCK;
      if (len < 8) break;
      if (type === "moov") return parseMp4Moov(await mp4MetaOnly(read, o, len));
      o += len;
    }
    return {};
  }
  if (ext === "mkv" || ext === "webm" || ext === "mka" || ext === "mk3d") return readMatroska(read, size);
  return {};
}

/** The moov atom with only its children that hold tags ("udta", "meta"): a long video's sample tables can take tens
 *  of MB (a moov read whole was cut there, and the tags after them lost), so the children are found by their
 *  headers and only those two are read. */
async function mp4MetaOnly(read: ByteReader, at: number, len: number): Promise<Uint8Array> {
  if (len <= 2 * 1024 * 1024) return read(at, len);
  const parts: Uint8Array[] = [];
  const end = at + len;
  let o = at + 8;
  for (let i = 0; i < 4096 && o + 8 <= end; i++) {
    const hd = await read(o, 16);
    if (hd.length < 8) break;
    let n = u32be(hd, 0);
    const type = dec("latin1", hd.subarray(4, 8));
    if (n === 1) n = u32be(hd, 8) * 2 ** 32 + u32be(hd, 12);
    else if (n === 0) n = end - o;
    if (n < 8) break;
    if ((type === "udta" || type === "meta") && n <= MAX_BLOCK) parts.push(await read(o, n));
    o += n;
  }
  const size = 8 + parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(size);
  out.set([(size >>> 24) & 255, (size >>> 16) & 255, (size >>> 8) & 255, size & 255, 0x6d, 0x6f, 0x6f, 0x76]);
  let k = 8;
  for (const p of parts) {
    out.set(p, k);
    k += p.length;
  }
  return out;
}

// ------------------------------------------------------------ Matroska / WebM

const MKV = {
  ebml: 0x1a45dfa3,
  segment: 0x18538067,
  seekHead: 0x114d9b74,
  seek: 0x4dbb,
  seekId: 0x53ab,
  seekPos: 0x53ac,
  info: 0x1549a966,
  title: 0x7ba9,
  tags: 0x1254c367,
  tag: 0x7373,
  simpleTag: 0x67c8,
  tagName: 0x45a3,
  tagString: 0x4487,
  attachments: 0x1941a469,
  file: 0x61a7,
  fileName: 0x466e,
  fileMime: 0x4660,
  fileData: 0x465c,
  cluster: 0x1f43b675,
};

/** An EBML number at b[o] and its length in bytes. An element id keeps its length marker; a size drops it (all ones:
 *  "unknown", as a live stream's segment has). */
function vint(b: Uint8Array, o: number, id: boolean): { v: number; n: number; unknown: boolean } | null {
  const first = b[o];
  if (first === undefined || first === 0) return null;
  let n = 1;
  while (!(first & (0x80 >> (n - 1)))) n++;
  if (o + n > b.length) return null;
  let v = id ? first : first & (0xff >> n);
  let ones = v === 0xff >> n;
  for (let i = 1; i < n; i++) {
    v = v * 256 + b[o + i];
    if (b[o + i] !== 0xff) ones = false;
  }
  return { v, n, unknown: !id && ones };
}

interface Ebml {
  id: number;
  /** where its content starts and ends in the buffer (end Infinity: unknown size) */
  body: number;
  end: number;
}

function ebml(b: Uint8Array, o: number): Ebml | null {
  const i = vint(b, o, true);
  if (!i) return null;
  const s = vint(b, o + i.n, false);
  if (!s) return null;
  const body = o + i.n + s.n;
  return { id: i.v, body, end: s.unknown ? Infinity : body + s.v };
}

/** The elements in b[from, to). */
function ebmlKids(b: Uint8Array, from: number, to: number): Ebml[] {
  const out: Ebml[] = [];
  let o = from;
  while (o < to) {
    const e = ebml(b, o);
    if (!e || e.end === Infinity) break;
    out.push({ ...e, end: Math.min(e.end, to) });
    o = e.end;
  }
  return out;
}

const ebmlUint = (b: Uint8Array, e: Ebml) => {
  let v = 0;
  for (let i = e.body; i < e.end; i++) v = v * 256 + b[i];
  return v;
};
const ebmlText = (b: Uint8Array, e: Ebml) => clean(dec("utf-8", b.subarray(e.body, e.end)));

/** The picture among a Matroska file's attachments (the content of "Attachments"): a landscape cover first (yt-dlp
 *  and mkvmerge name them cover_land / cover / small_cover), else any picture. */
export function parseMkvAttachments(b: Uint8Array): Cover | undefined {
  let best: { rank: number; cover: Cover } | undefined;
  for (const f of ebmlKids(b, 0, b.length)) {
    if (f.id !== MKV.file) continue;
    let name = "";
    let mime = "";
    let data: Uint8Array | undefined;
    for (const k of ebmlKids(b, f.body, f.end)) {
      if (k.id === MKV.fileName) name = ebmlText(b, k).toLowerCase();
      else if (k.id === MKV.fileMime) mime = ebmlText(b, k).toLowerCase();
      else if (k.id === MKV.fileData) data = b.subarray(k.body, k.end);
    }
    if (!data || data.length < 16) continue;
    const isPic = mime.startsWith("image/") || /\.(jpe?g|png|webp|gif|bmp)$/.test(name);
    if (!isPic) continue;
    const rank = name.startsWith("cover_land") ? 0 : name.startsWith("cover") ? 1 : name.startsWith("small_cover") ? 3 : 2;
    if (!best || rank < best.rank) best = { rank, cover: { mime: sniffImage(data, mime || "image/jpeg"), data } };
  }
  return best?.cover;
}

/** Tags from a Matroska "Tags" element's content (the first of each name; nested tags are left out). */
export function parseMkvTags(b: Uint8Array): Tags {
  const out: Tags = {};
  for (const tag of ebmlKids(b, 0, b.length)) {
    if (tag.id !== MKV.tag) continue;
    for (const st of ebmlKids(b, tag.body, tag.end)) {
      if (st.id !== MKV.simpleTag) continue;
      let name = "";
      let val = "";
      for (const k of ebmlKids(b, st.body, st.end)) {
        if (k.id === MKV.tagName) name = ebmlText(b, k).toUpperCase();
        else if (k.id === MKV.tagString) val = ebmlText(b, k);
      }
      if (!val) continue;
      if (name === "TITLE") out.title ??= val;
      else if (name === "ARTIST") out.artist ??= val;
      else if (name === "ALBUM_ARTIST") out.artist ??= val;
      else if (name === "ALBUM") out.album ??= val;
      else if (name === "DATE" || name === "DATE_RELEASED" || name === "DATE_RECORDED") out.year ??= yearOf(val);
      else if (name === "LYRICS") out.lyrics ??= val;
    }
  }
  return out;
}

/** Tags and the cover of a Matroska/WebM file: its top elements up to the first cluster are walked by their headers,
 *  and the seek head tells where the ones after the clusters are (attachments are often written at the end). */
async function readMatroska(read: ByteReader, size: number): Promise<Tags> {
  const out: Tags = {};
  const head = await read(0, 4096);
  const e0 = ebml(head, 0);
  if (!e0 || e0.id !== MKV.ebml || e0.end === Infinity) return out;
  const seg = ebml(head, e0.end);
  if (!seg || seg.id !== MKV.segment) return out;
  const segStart = seg.body;
  const segEnd = seg.end === Infinity ? size || Infinity : seg.end;
  const wanted = new Map<number, number>();
  const done = new Set<number>();
  const take = (id: number, b: Uint8Array) => {
    done.add(id);
    if (id === MKV.seekHead) {
      for (const s of ebmlKids(b, 0, b.length)) {
        if (s.id !== MKV.seek) continue;
        let sid = 0;
        let pos = -1;
        for (const k of ebmlKids(b, s.body, s.end)) {
          if (k.id === MKV.seekId) sid = ebmlUint(b, k);
          else if (k.id === MKV.seekPos) pos = ebmlUint(b, k);
        }
        if (pos >= 0 && (sid === MKV.tags || sid === MKV.attachments || sid === MKV.info) && !wanted.has(sid)) wanted.set(sid, pos);
      }
    } else if (id === MKV.info) {
      const t = ebmlKids(b, 0, b.length).find((k) => k.id === MKV.title);
      if (t) out.title ??= ebmlText(b, t) || undefined;
    } else if (id === MKV.tags) {
      const t = parseMkvTags(b);
      // a title in the tags wins over the segment's
      Object.assign(out, Object.fromEntries(Object.entries(t).filter(([, v]) => v !== undefined)));
    } else if (id === MKV.attachments) out.cover ??= parseMkvAttachments(b);
  };
  const useful = (id: number) => id === MKV.seekHead || id === MKV.info || id === MKV.tags || id === MKV.attachments;
  let o = segStart;
  for (let i = 0; i < 64 && o < segEnd; i++) {
    const hd = await read(o, 16);
    const e = ebml(hd, 0);
    if (!e || e.id === MKV.cluster || e.end === Infinity) break;
    const len = e.end - e.body;
    if (useful(e.id) && len <= MAX_BLOCK) take(e.id, await read(o + e.body, len));
    o += e.end;
  }
  for (const [id, pos] of wanted) {
    if (done.has(id)) continue;
    const at = segStart + pos;
    const hd = await read(at, 16);
    const e = ebml(hd, 0);
    if (!e || e.id !== id || e.end === Infinity || e.end - e.body > MAX_BLOCK) continue;
    take(id, await read(at + e.body, e.end - e.body));
  }
  return out;
}
