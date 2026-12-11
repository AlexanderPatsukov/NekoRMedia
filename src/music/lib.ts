// The Player tab's pure part: tracks from file names (and their tags), searching and sorting the library, albums,
// the play queue with shuffle and repeat, M3U playlists, LRC lyrics, equalizer presets and the waveform's bars.
// Tested in tests/paint/tests.ts ("Player:"). Tags themselves are read in music/tags.ts.

/** What the player plays (what the WebView's audio element can decode). */
export const AUDIO_EXT = ["mp3", "flac", "ogg", "oga", "opus", "m4a", "aac", "wav", "weba"];

export const isAudio = (path: string) => AUDIO_EXT.includes(path.slice(path.lastIndexOf(".") + 1).toLowerCase());
/** Video files the player shows (music videos downloaded from YouTube and the like). */
export const VIDEO_EXT = ["mp4", "m4v", "webm", "mkv", "mov"];
export const isVideo = (path: string) => VIDEO_EXT.includes(path.slice(path.lastIndexOf(".") + 1).toLowerCase());
/** Everything the library lists. */
export const PLAY_EXT = [...AUDIO_EXT, ...VIDEO_EXT];
export const isPlayable = (path: string) => isAudio(path) || isVideo(path);

export interface Track {
  path: string;
  /** the file name */
  name: string;
  /** the folder it is in */
  folder: string;
  size: number;
  /** ms since 1970 */
  modified: number;
  title: string;
  artist: string;
  /** seconds, once known (from playing it) */
  duration?: number;
  /** from its tags, once read */
  album?: string;
  year?: number;
  trackNo?: number;
  /** its cover's key in the cover store (the album's, or the file's own) */
  art?: string;
}

/** A track from its path: "Artist - Title.mp3" gives both; a leading track number ("01 - ", "01. ") and a trailing
 *  YouTube id ("[dQw4w9WgXcQ]") are dropped. */
export function trackFrom(path: string, size = 0, modified = 0): Track {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const name = path.slice(cut + 1);
  const folder = cut > 0 ? path.slice(0, cut) : "";
  let stem = name.replace(/\.[^.]+$/, "");
  stem = stem.replace(/\s*\[(?:[\w-]{11}|\d{6,})\]\s*$/, "").replace(/^\s*\d{1,3}\s*(?:[-.)_]\s*|\s+-\s+)/, "").trim();
  let artist = "";
  let title = stem;
  const m = /^(.+?)\s+[-–—]\s+(.+)$/.exec(stem);
  if (m) {
    artist = m[1].trim();
    title = m[2].trim();
  }
  return { path, name, folder, size, modified, title: title || name, artist };
}

/** The tracks matching every word of `q` in their title, artist or file name (any case). */
export function filterTracks(list: Track[], q: string): Track[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return list;
  return list.filter((t) => {
    const hay = `${t.title} ${t.artist} ${t.album ?? ""} ${t.name}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

export type SortBy = "title" | "artist" | "album" | "added" | "folder";

const coll = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

export function sortTracks(list: Track[], by: SortBy): Track[] {
  const out = [...list];
  if (by === "added") out.sort((a, b) => b.modified - a.modified || coll.compare(a.name, b.name));
  else if (by === "artist") out.sort((a, b) => coll.compare(a.artist || "￿", b.artist || "￿") || coll.compare(a.title, b.title));
  else if (by === "folder") out.sort((a, b) => coll.compare(a.folder, b.folder) || coll.compare(a.name, b.name));
  else if (by === "album") out.sort(byAlbumOrder);
  else out.sort((a, b) => coll.compare(a.title, b.title));
  return out;
}

/** A seeded random source (mulberry32), so a shuffle can be checked. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(a: T[], rand: () => number): T[] {
  const out = [...a];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export type Repeat = "off" | "all" | "one";

/** What plays and in which order. `items` are track paths in list order; `order` the order they play in (the
 *  same, or shuffled with the current one first). */
export class PlayQueue {
  items: string[] = [];
  order: number[] = [];
  pos = -1;
  shuffle = false;
  repeat: Repeat = "off";
  constructor(private rand: () => number = Math.random) {}

  /** Plays `items` from `start` (an index into items). */
  set(items: string[], start = 0) {
    this.items = [...items];
    const s = Math.max(0, Math.min(items.length - 1, start));
    this.order = this.items.map((_, i) => i);
    if (this.shuffle) this.order = [s, ...shuffled(this.order.filter((i) => i !== s), this.rand)];
    this.pos = items.length ? this.order.indexOf(s) : -1;
  }

  current(): string | null {
    return this.pos >= 0 && this.pos < this.order.length ? this.items[this.order[this.pos]] : null;
  }

  /** The next track. `auto` (the last one ended) repeats the same one under "repeat one"; past the end it wraps
   *  under "repeat all" (reshuffled when shuffling) and stops (null) otherwise. */
  next(auto = false): string | null {
    if (!this.order.length) return null;
    if (auto && this.repeat === "one") return this.current();
    if (this.pos + 1 < this.order.length) {
      this.pos++;
      return this.current();
    }
    if (this.repeat === "off" && auto) return null;
    if (this.repeat === "off") return this.current();
    if (this.shuffle && this.order.length > 2) {
      const last = this.order[this.pos];
      // a new round in a new order; the track that just played comes last, so it does not play twice in a row
      this.order = [...shuffled(this.order.filter((i) => i !== last), this.rand), last];
    }
    this.pos = 0;
    return this.current();
  }

  /** The track before (wraps under "repeat all", else stays on the first). */
  prev(): string | null {
    if (!this.order.length) return null;
    if (this.pos > 0) this.pos--;
    else if (this.repeat === "all") this.pos = this.order.length - 1;
    return this.current();
  }

  /** Jumps to a track that is in the queue. */
  jump(path: string): boolean {
    const i = this.items.indexOf(path);
    if (i < 0) return false;
    this.pos = this.order.indexOf(i);
    return true;
  }

  /** Turns shuffle on or off; the current track stays current and the rest is shuffled after it (or put back in
   *  list order). */
  setShuffle(on: boolean) {
    this.shuffle = on;
    const cur = this.pos >= 0 ? this.order[this.pos] : -1;
    const all = this.items.map((_, i) => i);
    if (on) {
      this.order = cur >= 0 ? [cur, ...shuffled(all.filter((i) => i !== cur), this.rand)] : shuffled(all, this.rand);
      this.pos = cur >= 0 ? 0 : -1;
    } else {
      this.order = all;
      this.pos = cur;
    }
  }

  /** Puts a track right after the current one. */
  playNext(path: string) {
    this.items.push(path);
    const idx = this.items.length - 1;
    this.order.splice(this.pos + 1, 0, idx);
    if (this.pos < 0) this.pos = 0;
  }

  /** Adds a track at the end. */
  enqueue(path: string) {
    this.items.push(path);
    this.order.push(this.items.length - 1);
    if (this.pos < 0) this.pos = 0;
  }

  /** The tracks still to come, in play order. */
  upcoming(n = 50): string[] {
    return this.order.slice(this.pos + 1, this.pos + 1 + n).map((i) => this.items[i]);
  }

  /** Drops a track from the queue (every occurrence); the current one stays current when it is another. */
  remove(path: string) {
    const cur = this.current();
    const keep = this.items.map((p, i) => (p === path ? -1 : i));
    const map = new Map<number, number>();
    const items: string[] = [];
    keep.forEach((i) => {
      if (i >= 0) {
        map.set(i, items.length);
        items.push(this.items[i]);
      }
    });
    const before = this.order.slice(0, this.pos).filter((i) => map.has(i)).length;
    this.order = this.order.filter((i) => map.has(i)).map((i) => map.get(i)!);
    this.items = items;
    if (cur !== null && cur !== path) this.pos = this.order.indexOf(this.items.indexOf(cur));
    else this.pos = Math.min(before, this.order.length - 1);
  }
}

/** A saved playlist: a name and track paths. */
export interface Playlist {
  id: string;
  name: string;
  paths: string[];
  /** the address of the YouTube or SoundCloud playlist it was downloaded from ("Update" brings what is new there) */
  src?: string;
}

/** An M3U/M3U8 file's tracks, relative paths resolved against `dir`. */
export function parseM3u(text: string, dir: string): string[] {
  const sep = dir.includes("\\") ? "\\" : "/";
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => (/^([a-z]:[\\/]|[\\/]|[a-z]+:\/\/)/i.test(l) ? l : `${dir.replace(/[\\/]+$/, "")}${sep}${l.replace(/[\\/]/g, sep)}`));
}

/** An M3U8 file for tracks (absolute paths, #EXTINF with the length and name). */
export function toM3u(tracks: Pick<Track, "path" | "title" | "artist" | "duration">[]): string {
  const lines = ["#EXTM3U"];
  for (const t of tracks) {
    lines.push(`#EXTINF:${Math.round(t.duration ?? -1)},${t.artist ? `${t.artist} - ` : ""}${t.title}`, t.path);
  }
  return lines.join("\r\n") + "\r\n";
}

/** Seconds as "3:07". */
export function fmtTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const s = Math.floor(sec);
  const pad = (n: number) => String(n).padStart(2, "0");
  return s >= 3600 ? `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}` : `${Math.floor(s / 60)}:${pad(s % 60)}`;
}

// ------------------------------------------------------------ albums

const LAST = "￿";

/** In an album's order: album, then disc order by track number, then title. */
export function byAlbumOrder(a: Track, b: Track): number {
  return coll.compare(a.album || LAST, b.album || LAST) || (a.trackNo ?? 9999) - (b.trackNo ?? 9999) || coll.compare(a.title, b.title);
}

export interface Album {
  key: string;
  title: string;
  /** the artist, or "" when its tracks have different ones */
  artist: string;
  year?: number;
  /** the first cover found among its tracks */
  art?: string;
  tracks: Track[];
}

/** What album a track counts in: its album tag (with the artist, so two "Greatest Hits" stay apart), or its folder
 *  when it has none. */
export function albumKey(t: Pick<Track, "album" | "artist" | "folder">): string {
  return t.album ? `a:${t.album.toLowerCase()}\u0001${(t.artist || "").toLowerCase()}` : `d:${t.folder.toLowerCase()}`;
}

/** The library as albums. Tracks with the same album tag but different artists (a compilation) stay one album when
 *  they are in one folder. Sorted by artist, then title. */
export function groupAlbums(list: Track[]): Album[] {
  const byTag = new Map<string, Album>();
  const out: Album[] = [];
  for (const t of [...list].sort(byAlbumOrder)) {
    // a compilation: one album per album tag and folder, whatever the artists
    const key = t.album ? `a:${t.album.toLowerCase()}\u0001${t.folder.toLowerCase()}` : albumKey(t);
    let a = byTag.get(key);
    if (!a) {
      const name = t.album || t.folder.replace(/[\\/]+$/, "").replace(/^.*[\\/]/, "") || t.folder;
      a = { key, title: name, artist: t.artist, year: t.year, art: t.art, tracks: [] };
      byTag.set(key, a);
      out.push(a);
    }
    a.tracks.push(t);
    if (a.artist && t.artist && a.artist.toLowerCase() !== t.artist.toLowerCase()) a.artist = "";
    a.year ??= t.year;
    a.art ??= t.art;
  }
  for (const a of out) a.tracks.sort(byAlbumOrder);
  return out.sort((x, y) => coll.compare(x.artist || LAST, y.artist || LAST) || coll.compare(x.title, y.title));
}

// ------------------------------------------------------------ lyrics

export interface LyricLine {
  /** seconds; -1 in plain (unsynced) lyrics */
  t: number;
  text: string;
}

export interface Lyrics {
  synced: boolean;
  lines: LyricLine[];
}

/** LRC lyrics ("[01:02.50]words", several times on one line allowed, [offset:+250] in ms) or plain text. */
export function parseLrc(text: string): Lyrics {
  let offset = 0;
  const timed: LyricLine[] = [];
  const plain: LyricLine[] = [];
  for (const raw of text.replace(/^﻿/, "").split(/\r?\n/)) {
    const off = /^\s*\[offset:\s*([+-]?\d+)\s*\]/i.exec(raw);
    if (off) {
      offset = Number(off[1]) / 1000;
      continue;
    }
    const stamps: number[] = [];
    let rest = raw;
    for (;;) {
      const m = /^\s*\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/.exec(rest);
      if (!m) break;
      const frac = m[3] ? Number(m[3]) / 10 ** m[3].length : 0;
      stamps.push(Number(m[1]) * 60 + Number(m[2]) + frac);
      rest = rest.slice(m[0].length);
    }
    if (stamps.length) {
      for (const t of stamps) timed.push({ t, text: rest.trim() });
    } else if (!/^\s*\[[a-z]+:.*\]\s*$/i.test(raw)) plain.push({ t: -1, text: raw.trim() });
  }
  if (timed.length) {
    // a positive offset shows the words sooner
    return { synced: true, lines: timed.map((l) => ({ t: Math.max(0, l.t - offset), text: l.text })).sort((a, b) => a.t - b.t) };
  }
  while (plain.length && !plain[0].text) plain.shift();
  while (plain.length && !plain[plain.length - 1].text) plain.pop();
  return { synced: false, lines: plain };
}

/** The line being sung at `time` (the last one started), or -1 before the first. */
export function lyricAt(lines: LyricLine[], time: number): number {
  let lo = 0;
  let hi = lines.length - 1;
  let at = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].t <= time) {
      at = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return at;
}

// LRCLIB (lrclib.net): the search address and the best entry of its answer

/** An LRCLIB search answer's best entry for a track: synced lyrics first, then the closest length. */
export function pickLrclib(json: unknown, duration?: number): { synced: string; plain: string } | null {
  if (!Array.isArray(json)) return null;
  let best: { synced: string; plain: string } | null = null;
  let bestScore = Infinity;
  for (const x of json as any[]) {
    if (!x || x.instrumental) continue;
    const synced = typeof x.syncedLyrics === "string" ? x.syncedLyrics : "";
    const plain = typeof x.plainLyrics === "string" ? x.plainLyrics : "";
    if (!synced && !plain) continue;
    const off = duration && x.duration ? Math.abs(Number(x.duration) - duration) : 30;
    if (duration && off > 20) continue;
    const score = (synced ? 0 : 1000) + off;
    if (score < bestScore) {
      bestScore = score;
      best = { synced, plain };
    }
  }
  return best;
}

export function lrclibUrl(t: Pick<Track, "title" | "artist">): string {
  const p = t.artist ? new URLSearchParams({ track_name: t.title, artist_name: t.artist }) : new URLSearchParams({ q: t.title });
  return `https://lrclib.net/api/search?${p}`;
}

// ------------------------------------------------------------ equalizer

/** The equalizer's band centres, Hz (the lowest is a low shelf, the highest a high shelf). */
export const EQ_BANDS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];

/** Presets: a gain in dB per band. */
export const EQ_PRESETS: Record<string, number[]> = {
  flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  bass: [6, 5, 4, 2, 0, 0, 0, 0, 0, 0],
  treble: [0, 0, 0, 0, 0, 1, 2, 4, 5, 6],
  vocal: [-2, -2, -1, 1, 3, 4, 3, 1, 0, -1],
  rock: [4, 3, 2, 0, -1, -1, 1, 2, 3, 4],
  pop: [-1, 1, 3, 4, 2, 0, -1, -1, 1, 2],
  jazz: [3, 2, 1, 2, -1, -1, 0, 1, 2, 3],
  classical: [4, 3, 2, 1, 0, 0, 0, 1, 2, 3],
  electronic: [5, 4, 1, 0, -2, 1, 0, 1, 4, 5],
  loudness: [5, 3, 0, 0, -1, 0, 0, 0, 3, 4],
};

/** The preset `gains` match, or "" for none (a custom setting). */
export function eqPresetOf(gains: number[]): string {
  for (const [k, v] of Object.entries(EQ_PRESETS)) if (v.every((g, i) => Math.abs(g - (gains[i] ?? 0)) < 0.05)) return k;
  return "";
}

/** How much to turn the sound down so boosted bands do not clip: the largest boost, as negative dB. */
export const eqHeadroom = (gains: number[], preamp = 0) => Math.min(0, -Math.max(0, ...gains) * 0.5 + preamp);

// ------------------------------------------------------------ waveform

/** `n` bars from a track's peaks (one byte per 10 ms): the loudest peak in each bar's share, 0..1. */
export function resamplePeaks(peaks: Uint8Array, n: number): Float32Array {
  const out = new Float32Array(Math.max(0, n));
  if (!peaks.length || n <= 0) return out;
  for (let i = 0; i < n; i++) {
    const a = Math.floor((i * peaks.length) / n);
    const b = Math.max(a + 1, Math.floor(((i + 1) * peaks.length) / n));
    let m = 0;
    for (let k = a; k < b && k < peaks.length; k++) if (peaks[k] > m) m = peaks[k];
    out[i] = m / 255;
  }
  return out;
}
