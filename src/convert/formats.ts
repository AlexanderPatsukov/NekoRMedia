// The Converter's table: what a file is, what it can become and what does the work. Pure (no DOM, no backend), so
// that the tab, the queue and the MCP tools offer the same choices and none that would fail.

/** what a file is, as far as converting goes */
export type Kind = "video" | "audio" | "image" | "anim" | "doc" | "book" | "csv" | "deck";
/** ffmpeg (src-tauri/src/convert.rs), the app's own picture decoders and encoders, or the office readers and PDF */
export type Engine = "ffmpeg" | "image" | "office";
export type Quality = "fast" | "balance" | "quality";

export const VIDEO_EXT = ["mp4", "mkv", "webm", "mov", "avi", "flv", "ts", "m4v", "wmv", "3gp", "mts", "m2ts", "mpg", "mpeg"];
export const AUDIO_EXT = ["mp3", "m4a", "aac", "ogg", "oga", "opus", "flac", "wav", "wma", "alac", "aif", "aiff"];
/** camera raw files; the same list as paint/camraw.ts (kept here so that this file stays free of the DOM) */
export const RAW_EXT = ["dng", "cr2", "cr3", "crw", "nef", "nrw", "arw", "srw", "raf", "orf", "rw2", "rwl", "pef", "erf", "kdc", "dcr", "mos", "mrw", "3fr", "fff", "iiq", "x3f", "srf", "sr2"];
/** still pictures; GIF and WebP are told apart from their animated kind when the file is read */
export const IMAGE_EXT = ["png", "jpg", "jpeg", "jfif", "webp", "avif", "heic", "heif", "bmp", "tif", "tiff", "ico", "psd", "psb", "gif", ...RAW_EXT];
export const DOC_EXT = ["docx", "doc"];
export const BOOK_EXT = ["xlsx", "xlsm", "xls"];
export const CSV_EXT = ["csv"];
export const DECK_EXT = ["pptx"];
export const ALL_EXT = [...VIDEO_EXT, ...AUDIO_EXT, ...IMAGE_EXT, ...DOC_EXT, ...BOOK_EXT, ...CSV_EXT, ...DECK_EXT];

export const extOf = (p: string) => (/\.([^.\\/]+)$/.exec(p)?.[1] ?? "").toLowerCase();
/** one spelling for each format, so that a .jpeg is not offered "jpg" as something new */
const canon = (e: string) => (e === "jpeg" || e === "jfif" ? "jpg" : e === "tif" ? "tiff" : e === "heif" ? "heic" : e === "psb" ? "psd" : e === "oga" ? "ogg" : e === "aif" ? "aiff" : e);

/** The kind from the name alone; null: not something the Converter reads. GIF counts as animated until read. */
export function kindByExt(path: string): Kind | null {
  const e = extOf(path);
  if (e === "gif") return "anim";
  if (VIDEO_EXT.includes(e)) return "video";
  if (AUDIO_EXT.includes(e)) return "audio";
  if (IMAGE_EXT.includes(e)) return "image";
  if (DOC_EXT.includes(e)) return "doc";
  if (BOOK_EXT.includes(e)) return "book";
  if (CSV_EXT.includes(e)) return "csv";
  if (DECK_EXT.includes(e)) return "deck";
  return null;
}

/** A WebP with more than one frame: the VP8X header's animation flag. */
export function isAnimWebp(b: Uint8Array): boolean {
  const s = (i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));
  return b.length > 21 && s(0, 4) === "RIFF" && s(8, 4) === "WEBP" && s(12, 4) === "VP8X" && (b[20] & 0x02) !== 0;
}

export const VIDEO_TO = ["mp4", "webm", "mkv", "mov", "gif", "webp", "mp3", "m4a", "ogg", "opus", "flac", "wav", "png", "jpg"];
export const AUDIO_TO = ["mp3", "m4a", "ogg", "opus", "flac", "wav"];
export const IMAGE_TO = ["png", "jpg", "webp", "avif", "heic", "bmp", "tiff", "ico"];
export const ANIM_TO = ["mp4", "webm", "gif", "webp", "png", "jpg"];
const OFFICE_TO: Record<"doc" | "book" | "csv" | "deck", string[]> = { doc: ["pdf", "html", "txt"], book: ["csv", "pdf"], csv: ["xlsx", "pdf"], deck: ["pdf", "png"] };
const AUDIO_FMT = new Set(AUDIO_TO);

/** what was learnt about a file once read */
export interface Facts {
  kind: Kind;
  /** a picture to work with (video, animation) */
  video?: boolean;
  /** sound to take (video) */
  audio?: boolean;
}

/** The formats a file can become; its own format is left out (a smaller copy of it is "compress"). */
export function targetsFor(path: string, f: Facts): string[] {
  const own = canon(extOf(path));
  let list: string[];
  switch (f.kind) {
    case "video":
      list = VIDEO_TO.filter((x) => (AUDIO_FMT.has(x) ? f.audio !== false : f.video !== false));
      break;
    case "audio":
      list = AUDIO_TO;
      break;
    case "anim":
      list = ANIM_TO;
      break;
    case "image":
      list = IMAGE_TO;
      break;
    default:
      list = OFFICE_TO[f.kind];
  }
  return list.filter((x) => x !== own);
}

/** What does the work. An animated WebP is turned into PNG frames first (ffmpeg cannot read its animation). */
export function engineFor(kind: Kind, target: string): Engine {
  if (kind === "doc" || kind === "book" || kind === "csv" || kind === "deck") return "office";
  if (kind === "image") return "image";
  return "ffmpeg";
}

/** the format the file is given when nothing is chosen: the most common next step for its kind */
export function defaultTarget(path: string, f: Facts): string {
  const t = targetsFor(path, f);
  const pref: Record<Kind, string[]> = {
    video: ["mp4", "mp3", "webm"],
    audio: ["mp3", "m4a"],
    anim: ["mp4", "gif"],
    image: ["png", "jpg"],
    doc: ["pdf"],
    book: ["pdf", "csv"],
    csv: ["xlsx"],
    deck: ["pdf"],
  };
  return pref[f.kind].find((x) => t.includes(x)) ?? t[0] ?? "";
}

// ------------------------------------------------------------------ quick actions
export type Action = "compress" | "mp3" | "gif" | "mp4" | "png" | "jpg";
/** Whether a quick action applies to a file: the buttons act on the files it fits and say how many they skip. */
export function actionFits(a: Action, path: string, f: Facts): boolean {
  if (a === "compress") return f.kind === "video" && f.video !== false;
  if (a === "mp3") return (f.kind === "video" && f.audio !== false) || (f.kind === "audio" && canon(extOf(path)) !== "mp3");
  if (a === "gif") return (f.kind === "video" && f.video !== false) || (f.kind === "anim" && canon(extOf(path)) !== "gif");
  return targetsFor(path, f).includes(a);
}

// ------------------------------------------------------------------ compress to a size (the same sums as convert.rs)
/** the sound's share of a size: 128 kbit/s, or 64 kbit/s in mono when the whole budget is small */
export function audioFor(mb: number, dur: number): { kbps: number; mono: boolean } {
  const total = (mb * 8 * 1024 * 1024 * 0.95) / Math.max(dur, 0.1) / 1000;
  return total < 600 ? { kbps: 64, mono: true } : { kbps: 128, mono: false };
}
/** the picture's bitrate (kbit/s) that fills `mb` megabytes over `dur` seconds with `audioKbps` of sound beside it */
export function videoKbps(mb: number, dur: number, audioKbps: number): number {
  return (mb * 8 * 1024 * 1024 * 0.95) / Math.max(dur, 0.1) / 1000 - audioKbps;
}
/** Too small to be worth trying: under 40 kbit/s of picture is mush at any size. */
export function compressible(mb: number, dur: number): boolean {
  if (!(dur > 0)) return true;
  return videoKbps(mb, dur, audioFor(mb, dur).kbps) >= 40;
}

// ------------------------------------------------------------------ names
/** the folder of a path, and the separator it uses */
export function dirOf(p: string): string {
  const i = Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/"));
  return i < 0 ? "" : p.slice(0, i);
}
export const sepOf = (p: string) => (p.includes("\\") ? "\\" : "/");
export const stemOf = (p: string) => p.slice(Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/")) + 1).replace(/\.[^.]+$/, "");
/** characters Windows does not allow in a name (a sheet or slide name put into one) */
export const safeName = (s: string) => s.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/[. ]+$/, "").slice(0, 80) || "_";

/**
 * The name to write: `name (tag).ext` or `name.ext`, in `dir` or next to the source. A file there already is not
 * replaced: the backend takes the next free name (`name (2).ext`) when it reserves it.
 */
export function outPath(src: string, ext: string, o: { dir?: string; tag?: string; part?: string } = {}): string {
  const dir = o.dir || dirOf(src);
  const sep = sepOf(dir || src);
  const name = `${stemOf(src)}${o.part ? ` - ${safeName(o.part)}` : ""}${o.tag ? ` (${o.tag})` : ""}.${ext}`;
  return dir ? `${dir}${dir.endsWith(sep) ? "" : sep}${name}` : name;
}

// ------------------------------------------------------------------ showing numbers
/** 84 MB / 84 МБ, with the language's decimal comma */
export function fmtSize(n: number, ru: boolean): string {
  if (!(n > 0)) return ru ? "0 Б" : "0 B";
  const u = ru ? ["Б", "КБ", "МБ", "ГБ", "ТБ"] : ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  const v = i === 0 || n >= 100 ? String(Math.round(n)) : n.toFixed(1).replace(/\.0$/, "");
  return `${ru ? v.replace(".", ",") : v} ${u[i]}`;
}
/** 1:05 or 1:02:05 */
export function fmtDur(s: number): string {
  if (!(s > 0)) return "";
  const t = Math.round(s);
  const hh = Math.floor(t / 3600),
    mm = Math.floor((t % 3600) / 60),
    ss = t % 60;
  return hh ? `${hh}:${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}` : `${mm}:${String(ss).padStart(2, "0")}`;
}
/** "0:05" or "65" or "1:02.5" → seconds; NaN when it is not a time */
export function parseTime(s: string): number {
  const p = s.trim().replace(",", ".").split(":");
  if (!p.length || p.length > 3 || p.some((x) => !/^\d+(\.\d+)?$/.test(x))) return NaN;
  return p.reduce((a, x) => a * 60 + Number(x), 0);
}
