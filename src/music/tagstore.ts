// The Player's tag store: each track's tags (read once by music/tags.ts, kept in IndexedDB until the file changes)
// and the covers, made small (about 200 px) and kept once per album. Tags are read in the background, a few files at
// a time; the panel is told when some arrive. A video with no picture of its own gets a frame from itself instead
// (taken once, in the page from the playing address, or by ffmpeg when the page may not read its pixels).
import { api, isTauri } from "../backend";
import { isVideo, type Track } from "./lib";
import { readTags, type ByteReader, type Cover, type Tags } from "./tags";

/** What is kept of a file's tags; `sig` (size and time) tells whether the file is still the one read. */
export interface TagRec {
  sig: string;
  title?: string;
  artist?: string;
  album?: string;
  year?: number;
  trackNo?: number;
  lyrics?: string;
  /** its cover's key in the cover store */
  art?: string;
  /** the reader's version: videos read by an older one are read again (their covers were missed) */
  v?: number;
  /** a frame was tried for this video (the picture, when it came, is in `art`) */
  framed?: boolean;
}

/** 2: MP4 tags past long sample tables, Matroska/WebM tags and attached pictures, frames of videos */
const TAG_VER = 2;
/** a kept record still holds for the file */
const fresh = (r: TagRec | undefined, t: Track) => !!r && r.sig === sigOf(t) && (r.v === TAG_VER || !isVideo(t.path));

const recs = new Map<string, TagRec>();
const covers = new Map<string, string>();
/** files picked in a browser (no paths to read there) */
const files = new Map<string, File>();

export const sigOf = (t: Pick<Track, "size" | "modified">) => `${t.size}:${t.modified}`;
export const coverUrl = (art: string | undefined) => (art ? covers.get(art) : undefined);
export const tagsOf = (path: string) => recs.get(path);
export const registerFile = (path: string, f: File) => files.set(path, f);

// ------------------------------------------------------------ IndexedDB

let dbp: Promise<IDBDatabase | null> | null = null;
function db(): Promise<IDBDatabase | null> {
  dbp ??= new Promise((res) => {
    try {
      const rq = indexedDB.open("nv-music", 1);
      rq.onupgradeneeded = () => {
        rq.result.createObjectStore("tags");
        rq.result.createObjectStore("covers");
      };
      rq.onsuccess = () => res(rq.result);
      rq.onerror = () => res(null);
    } catch {
      res(null);
    }
  });
  return dbp;
}

async function put(store: string, key: string, value: unknown) {
  const d = await db();
  if (!d) return;
  try {
    d.transaction(store, "readwrite").objectStore(store).put(value, key);
  } catch {
    /* not kept */
  }
}

async function all<T>(store: string): Promise<[string, T][]> {
  const d = await db();
  if (!d) return [];
  return new Promise((res) => {
    try {
      const out: [string, T][] = [];
      const rq = d.transaction(store).objectStore(store).openCursor();
      rq.onsuccess = () => {
        const c = rq.result;
        if (!c) return res(out);
        out.push([String(c.key), c.value as T]);
        c.continue();
      };
      rq.onerror = () => res(out);
    } catch {
      res([]);
    }
  });
}

let loaded: Promise<void> | null = null;
/** Loads what was read before (once). */
export function loadTagStore(): Promise<void> {
  loaded ??= (async () => {
    for (const [k, v] of await all<TagRec>("tags")) recs.set(k, v);
    for (const [k, v] of await all<string>("covers")) covers.set(k, v);
  })();
  return loaded;
}

/** The tags kept follow files moved elsewhere (`to` gives a path's new place, or the path itself), so they are not
 *  read again. */
export async function rekeyTags(to: (path: string) => string) {
  await loadTagStore();
  const moves: [string, string, TagRec][] = [];
  for (const [k, v] of recs) {
    const n = to(k);
    if (n !== k) moves.push([k, n, v]);
  }
  if (!moves.length) return;
  for (const [k, n, v] of moves) {
    recs.delete(k);
    recs.set(n, v);
  }
  const d = await db();
  if (!d) return;
  try {
    const st = d.transaction("tags", "readwrite").objectStore("tags");
    for (const [k, n, v] of moves) {
      st.delete(k);
      st.put(v, n);
    }
  } catch {
    /* read again when wanted */
  }
}

// ------------------------------------------------------------ applying

/** Puts a file's known tags on its track (tags win over what the file name said). True when there were some. */
export function applyTags(t: Track): boolean {
  const r = recs.get(t.path);
  if (!r || r.sig !== sigOf(t)) return false;
  if (r.title) t.title = r.title;
  if (r.artist) t.artist = r.artist;
  t.album = r.album;
  t.year = r.year;
  t.trackNo = r.trackNo;
  t.art = r.art;
  return true;
}

/** A cover made small, as a data URL (JPEG), or "" when it cannot be decoded. */
async function smallCover(c: Cover, size = 200): Promise<string> {
  try {
    const bmp = await createImageBitmap(new Blob([c.data as BlobPart], { type: c.mime }));
    const url = smallOf(bmp, bmp.width, bmp.height, size);
    bmp.close();
    return url;
  } catch {
    return "";
  }
}

/** A picture made at most `size` px on its long side, as a JPEG data URL (throws when the page may not read it). */
function smallOf(src: CanvasImageSource, width: number, height: number, size: number): string {
  const k = Math.min(1, size / Math.max(width, height));
  const cv = document.createElement("canvas");
  cv.width = Math.max(1, Math.round(width * k));
  cv.height = Math.max(1, Math.round(height * k));
  cv.getContext("2d")!.drawImage(src, 0, 0, cv.width, cv.height);
  return cv.toDataURL("image/jpeg", 0.84);
}

function readerOf(path: string): ByteReader | null {
  const f = files.get(path);
  if (f) return async (o, n) => new Uint8Array(await f.slice(o, o + n).arrayBuffer());
  if (!isTauri()) return null;
  return async (o, n) => new Uint8Array(await api.grabRead(path, o, n));
}

async function readOne(t: Track): Promise<void> {
  const read = readerOf(t.path);
  if (!read) return;
  let tags: Tags = {};
  try {
    tags = await readTags(read, t.size || files.get(t.path)?.size || 0, t.name.slice(t.name.lastIndexOf(".") + 1));
  } catch {
    /* unreadable: kept as "no tags" so it is not read again */
  }
  const rec: TagRec = { sig: sigOf(t), title: tags.title, artist: tags.artist, album: tags.album, year: tags.year, trackNo: tags.trackNo, lyrics: tags.lyrics, v: TAG_VER };
  const video = isVideo(t.path);
  if (tags.cover) {
    // one cover per album (its tracks mostly carry the same picture); a video's picture is its own
    const key = tags.album && !video ? `a:${tags.album.toLowerCase()}\u0001${(tags.artist ?? "").toLowerCase()}` : `f:${t.path.toLowerCase()}`;
    if (!covers.has(key) || video) {
      // a video's picture is shown 16:9 and large (cards, the mini player): kept bigger than an album's
      const url = await smallCover(tags.cover, video ? 480 : 200);
      if (url) {
        covers.set(key, url);
        void put("covers", key, url);
      }
    }
    if (covers.has(key)) rec.art = key;
  }
  recs.set(t.path, rec);
  void put("tags", t.path, rec);
  applyTags(t);
  if (video && !rec.art) wantFrame(t);
}

// ------------------------------------------------------------ frames of videos with no picture

let frameSrc: ((path: string) => string) | null = null;
/** How the page plays a file (an asset address, or a picked file's object URL): set by the panel. */
export const setFrameSource = (fn: (path: string) => string) => (frameSrc = fn);

const frameWait: Track[] = [];
let framing = false;

function wantFrame(t: Track) {
  if (recs.get(t.path)?.framed || frameWait.some((x) => x.path === t.path)) return;
  frameWait.push(t);
  void frameNext();
}

async function frameNext() {
  if (framing) return;
  const t = frameWait.shift();
  if (!t) return;
  framing = true;
  try {
    const url = (await frameInPage(t).catch(() => "")) || (await frameByFfmpeg(t).catch(() => ""));
    const rec = recs.get(t.path);
    if (rec && rec.sig === sigOf(t)) {
      rec.framed = true;
      if (url) {
        const key = `v:${t.path.toLowerCase()}`;
        covers.set(key, url);
        void put("covers", key, url);
        rec.art = key;
      }
      void put("tags", t.path, rec);
      applyTags(t);
      told();
    }
  } finally {
    framing = false;
    void frameNext();
  }
}

/** Where to take the frame: a little in (past a fade from black), at most a minute and a half. */
const frameAt = (dur: number) => (Number.isFinite(dur) && dur > 0 ? Math.min(90, Math.max(Math.min(1, dur / 2), dur * 0.15)) : 1);

function once(el: HTMLMediaElement, ev: string, ms: number): Promise<void> {
  return new Promise((res, rej) => {
    const done = (ok: boolean) => {
      clearTimeout(tm);
      el.removeEventListener(ev, onOk);
      el.removeEventListener("error", onErr);
      if (ok) res();
      else rej(new Error(ev));
    };
    const onOk = () => done(true);
    const onErr = () => done(false);
    const tm = window.setTimeout(() => done(false), ms);
    el.addEventListener(ev, onOk);
    el.addEventListener("error", onErr);
  });
}

/** Mostly black (a fade, a title card): tried once more further in. */
function dark(url: string): Promise<boolean> {
  return new Promise((res) => {
    const img = new Image();
    img.onload = () => {
      const cv = document.createElement("canvas");
      cv.width = 16;
      cv.height = 9;
      const g = cv.getContext("2d")!;
      g.drawImage(img, 0, 0, 16, 9);
      const d = g.getImageData(0, 0, 16, 9).data;
      let sum = 0;
      for (let i = 0; i < d.length; i += 4) sum += d[i] + d[i + 1] + d[i + 2];
      res(sum / (d.length / 4) / 3 < 14);
    };
    img.onerror = () => res(false);
    img.src = url;
  });
}

async function frameInPage(t: Track): Promise<string> {
  if (!frameSrc) return "";
  const v = document.createElement("video");
  v.crossOrigin = "anonymous";
  v.muted = true;
  v.preload = "auto";
  v.playsInline = true;
  try {
    v.src = frameSrc(t.path);
    await once(v, "loadedmetadata", 15000);
    if (!v.videoWidth) return "";
    const shot = async (at: number) => {
      v.currentTime = at;
      await once(v, "seeked", 15000);
      return smallOf(v, v.videoWidth, v.videoHeight, 480);
    };
    const at = frameAt(v.duration);
    let url = await shot(at);
    if (Number.isFinite(v.duration) && v.duration > 4 && (await dark(url))) url = await shot(Math.min(v.duration * 0.45, at * 3 + 5));
    return url;
  } finally {
    v.removeAttribute("src");
    v.load();
  }
}

/** ffmpeg writes the frame to a file; its bytes are read back and the file removed. */
async function frameByFfmpeg(t: Track): Promise<string> {
  if (!isTauri() || files.has(t.path)) return "";
  const png = await api.extractFrame(t.path, frameAt(t.duration ?? 0));
  try {
    const bytes = new Uint8Array(await api.grabRead(png, 0, 32 << 20));
    return await smallCover({ mime: "image/png", data: bytes }, 480);
  } finally {
    void api.removeFile(png).catch(() => {});
  }
}

// ------------------------------------------------------------ the reading queue

const waiting: Track[] = [];
const queued = new Set<string>();
let running = 0;
let onTagged: (() => void) | null = null;
let tick = 0;

/** Called (at most every half second) while tags arrive. */
export function onTags(fn: () => void) {
  onTagged = fn;
}

/** Tells the panel (at most every half second). */
function told() {
  if (!tick)
    tick = window.setTimeout(() => {
      tick = 0;
      onTagged?.();
    }, 500);
}

/** Reads the tags of the tracks not read yet (or changed since). */
export function wantTags(list: Iterable<Track>) {
  for (const t of list) {
    if (queued.has(t.path)) continue;
    const r = recs.get(t.path);
    if (fresh(r, t)) {
      // read before the frames came: a video with no picture still gets one
      if (r && isVideo(t.path) && !r.art && !r.framed) wantFrame(t);
      continue;
    }
    if (!files.has(t.path) && !isTauri()) continue;
    queued.add(t.path);
    waiting.push(t);
  }
  pump();
}

/** How many files are still to read. */
export const tagsPending = () => waiting.length + running;

function pump() {
  while (running < 3 && waiting.length) {
    const t = waiting.shift()!;
    running++;
    void readOne(t).finally(() => {
      running--;
      queued.delete(t.path);
      told();
      pump();
    });
  }
}
