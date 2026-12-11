// "For you": new tracks from YouTube, picked the way YouTube itself does it. Every video has a Mix (the endless list of
// similar ones by its side); yt-dlp reads it with no key and no account. A few tracks played most and lately are the
// seeds, their Mixes are pooled, and what several seeds bring goes first. What is here already, what was turned down,
// and what is not music (reactions, streams, hour-long compilations) is left out. Anything goes, not one genre: the
// seeds are whatever is played.
import { mediaIdOfPath, parseYtJson, type Hit } from "../grab/parse";
import { dayOf, type History } from "./mixes";
import { rng, type Track } from "./lib";

/** A seed: a track of the library and the YouTube video it is (its id, from the file name or found once by a search). */
export interface Seed {
  path: string;
  /** "artist — title", for the "because you play…" line */
  label: string;
}

export interface Rec {
  hit: Hit;
  /** how many seeds' Mixes brought it */
  by: number;
  /** the seeds that brought it (their labels) */
  from: string[];
}

/** What the "For you" list holds, kept a day. */
export interface RecStore {
  day: number;
  /** ms */
  at: number;
  seeds: string[];
  recs: Rec[];
}

export const RECS_MAX = 40;
const DAY = 86_400_000;
/** a play this long ago counts half */
const HALF_LIFE = 14 * DAY;

export const mixUrl = (id: string) => `https://www.youtube.com/watch?v=${id}&list=RD${id}`;
/** yt-dlp's arguments for a video's Mix: its list alone (no video read), the first `n` */
export const mixArgs = (id: string, n = 30) => ["-J", "--flat-playlist", "--playlist-end", String(n), "--no-warnings", "--encoding", "utf-8", "--", mixUrl(id)];
/** a search for a track with no video id of its own: "artist - title" */
export const findQuery = (t: Pick<Track, "artist" | "title">) => [t.artist.trim(), t.title.trim()].filter(Boolean).join(" - ");

const artistKey = (t: Track) => (t.artist.trim() || t.folder).toLowerCase();

/** Up to `max` seeds: the tracks played most and lately (a play weighs less as it gets older), one an artist, and one
 *  more picked by the day among the rest, so the list does not keep to the same corner. With nothing played yet, the
 *  newest tracks. */
export function pickSeeds(tracks: Track[], h: History, now: number, max = 5, salt = 0): Track[] {
  const weight = (t: Track) => {
    const n = h.n[t.path] ?? 0;
    if (!n) return 0;
    const age = Math.max(0, now - (h.t[t.path] ?? 0));
    return n * Math.pow(0.5, age / HALF_LIFE);
  };
  const played = tracks.filter((t) => (h.n[t.path] ?? 0) > 0).sort((a, b) => weight(b) - weight(a) || a.path.localeCompare(b.path));
  const pool = played.length ? played : tracks.slice().sort((a, b) => b.modified - a.modified || a.path.localeCompare(b.path));
  if (salt) {
    // another draw ("pick again"): a weighted random order, so what is played most still comes up most
    const r = rng(dayOf(now) ^ salt);
    const key = new Map(pool.map((t) => [t, -Math.log(1 - r()) / (weight(t) + 1e-6)]));
    pool.sort((a, b) => key.get(a)! - key.get(b)!);
  }
  const out: Track[] = [];
  const artists = new Set<string>();
  const take = (t: Track) => {
    const k = artistKey(t);
    if (artists.has(k)) return false;
    artists.add(k);
    out.push(t);
    return true;
  };
  for (const t of pool) {
    if (out.length >= Math.max(1, max - 1)) break;
    take(t);
  }
  // the last one by chance (the same all day), from what is left of the library
  const rest = tracks.filter((t) => !artists.has(artistKey(t)));
  if (out.length < max && rest.length) {
    const r = rng(dayOf(now) ^ (salt * 31));
    for (let tries = 0; tries < 8 && out.length < max; tries++) if (take(rest[Math.floor(r() * rest.length)])) break;
  }
  return out;
}

/** A track's own video id, from its file name ("… [dQw4w9WgXcQ].mp3"); "" when it has none. */
export const ownId = (path: string) => {
  const id = mediaIdOfPath(path);
  return /^[\w-]{11}$/.test(id) ? id : "";
};

const JUNK_LATIN = /\b(reaction|reacts?|reacting|livestream|live ?stream|streaming|podcast|interview|tutorial|lesson|unboxing|review|trailer|teaser|full album|compilation|nonstop|non-stop|playlist|\d+\s*(hours?|hrs?)|asmr|gameplay|walkthrough|let'?s play)\b/i;
const JUNK_CYR = /(реакци|стрим|подкаст|интервью|урок|обзор|трейлер|тизер|полный альбом|сборник|\d+\s*час)/i;
/** longer than this is not a track (a stream, a whole album) */
export const LONGEST = 10 * 60;
/** shorter than this is a Short or a clip, not a track */
export const SHORTEST = 50;

/** Not music, or not one track: a reaction, a stream, a podcast, an hour of something, a Short. */
export function isJunk(hit: Pick<Hit, "title" | "duration">, live = false): boolean {
  if (live) return true;
  const d = hit.duration ?? 0;
  if (d && (d > LONGEST || d < SHORTEST)) return true;
  return JUNK_LATIN.test(hit.title) || JUNK_CYR.test(hit.title);
}

/** A title boiled down for comparing: lower case, no "(Official Video)", "[4K]" and the like, letters and digits only. */
export function songKey(s: string): string {
  return s
    .toLowerCase()
    .replace(/[([{【「『][^)\]}】」』]*[)\]}】」』]/g, " ")
    .replace(/\b(official|music|video|audio|lyrics?|mv|hd|4k|remaster(ed)?|ft\.?|feat\.?)\b/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .trim();
}

/** yt-dlp gave a Mix (YouTube now and then answers with the video alone: asked again, it gives the list). */
export const isMix = (json: any) => Array.isArray(json?.entries) && json.entries.length >= 3;

/** An uploader boiled down, so "Aya - Topic", "AyaVEVO" and "Aya Official" are one artist. */
export const authorKey = (s: string) =>
  s
    .toLowerCase()
    .replace(/\s*-\s*topic$/, "")
    .replace(/vevo$|\bofficial\b|\bchannel\b|\bmusic\b/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, "");

/** A Mix's videos, with whether each is live (or was, or is to come). */
export function mixEntries(json: any): { hit: Hit; live: boolean }[] {
  const live = new Set<string>();
  for (const e of Array.isArray(json?.entries) ? json.entries : []) {
    const s = String(e?.live_status ?? "");
    if (e?.id && (s === "is_live" || s === "is_upcoming" || s === "was_live" || e?.is_live)) live.add(String(e.id));
  }
  return parseYtJson(json)
    .hits.filter((x) => !x.entries && /^yt:[\w-]{11}$/.test(x.id))
    .map((hit) => ({ hit, live: live.has(hit.id.slice(3)) }));
}

/** What is known not to be wanted: the videos here already (by id), turned down, or the seeds themselves, and the
 *  songs here already under another upload (by their boiled-down titles). */
export interface Leave {
  ids: Set<string>;
  songs: Set<string>;
  /** shown before (ids): kept, but after the ones not seen yet, so a list made again brings new ones */
  seen?: Set<string>;
}

/** The songs of the library, boiled down ("artist title" and the title alone when it is long enough to tell). */
export function librarySongs(tracks: Track[]): Set<string> {
  const s = new Set<string>();
  for (const t of tracks) {
    const title = songKey(t.title);
    if (t.artist.trim()) s.add(songKey(`${t.artist} ${t.title}`));
    if (title.length >= 8) s.add(title);
  }
  return s;
}

/** The pooled Mixes in order: by how many seeds brought each, then by how high they placed it (the first ones of a Mix
 *  are the closest), then by the day's chance. The same song twice (another upload) is kept once, and an artist at
 *  most `perArtist` times (a Mix leans on its seed's artist; the list should not be one artist's). */
export function rankRecs(mixes: { seed: string; entries: { hit: Hit; live: boolean }[] }[], leave: Leave, now: number, max = RECS_MAX, perArtist = 3, salt = 0): Rec[] {
  const by = new Map<string, { rec: Rec; w: number; key: string }>();
  for (const m of mixes)
    m.entries.forEach(({ hit, live }, pos) => {
      const id = hit.id.slice(3);
      if (leave.ids.has(id) || isJunk(hit, live)) return;
      const key = songKey(hit.title);
      const withAuthor = songKey(`${hit.author ?? ""} ${hit.title}`);
      if (key && (leave.songs.has(key) || leave.songs.has(withAuthor))) return;
      const w = 1 / (1 + pos / 6);
      const had = by.get(id);
      if (had) {
        if (!had.rec.from.includes(m.seed)) {
          had.rec.by++;
          had.rec.from.push(m.seed);
        }
        had.w += w;
      } else by.set(id, { rec: { hit, by: 1, from: [m.seed] }, w, key });
    });
  const r = rng(dayOf(now) ^ 0x5eed ^ salt);
  const tie = new Map([...by.keys()].map((k) => [k, r()]));
  // seen: the video, or the same song under another upload
  const seenSongs = new Set([...by.entries()].filter(([id, x]) => x.key && leave.seen?.has(id)).map(([, x]) => x.key));
  const old = (id: string) => (leave.seen?.has(id) || seenSongs.has(by.get(id)!.key) ? 1 : 0);
  const sorted = [...by.entries()].sort(([ia, a], [ib, b]) => old(ia) - old(ib) || b.rec.by - a.rec.by || b.w - a.w || tie.get(ia)! - tie.get(ib)!);
  const out: Rec[] = [];
  const songs = new Set<string>();
  const artists = new Map<string, number>();
  for (const [, x] of sorted) {
    if (x.key && songs.has(x.key)) continue;
    const a = authorKey(x.rec.hit.author ?? "");
    if (a && (artists.get(a) ?? 0) >= perArtist) continue;
    if (x.key) songs.add(x.key);
    if (a) artists.set(a, (artists.get(a) ?? 0) + 1);
    out.push(x.rec);
    if (out.length >= max) break;
  }
  return out;
}

/** A kept list read back (anything else: none). */
export function recStoreFrom(raw: unknown): RecStore | null {
  const r = raw as Partial<RecStore> | null;
  if (!r || typeof r !== "object" || typeof r.day !== "number" || !Array.isArray(r.recs)) return null;
  const recs = r.recs.filter((x): x is Rec => !!x && typeof x === "object" && !!x.hit && typeof x.hit.url === "string" && typeof x.hit.id === "string");
  return { day: r.day, at: Number(r.at) || 0, seeds: Array.isArray(r.seeds) ? r.seeds.filter((s) => typeof s === "string") : [], recs };
}

/** The list is old: made on another day. */
export const recsStale = (s: RecStore | null, now: number) => !s || s.day !== dayOf(now);

/** the most a list goes to, page after page (scrolled down) */
export const RECS_ALL = 400;

/** What a list holds already, left out of its next page: the videos (ids) and their songs (boiled-down titles, as
 *  `Leave.songs`). */
export function recsLeave(recs: Rec[]): { ids: string[]; songs: string[] } {
  const ids: string[] = [];
  const songs: string[] = [];
  for (const { hit } of recs) {
    ids.push(hit.id.slice(3));
    songs.push(songKey(`${hit.author ?? ""} ${hit.title}`));
    const t = songKey(hit.title);
    if (t.length >= 8) songs.push(t);
  }
  return { ids, songs };
}

/** A next page put after a list: what the list has already (the video, or the same song) left out, and an artist that
 *  has `cap` in the list already (each page's Mixes lean on their seeds' artists). */
export function joinRecs(have: Rec[], page: Rec[], cap: number): Rec[] {
  const ids = new Set(have.map((x) => x.hit.id));
  const songs = new Set(have.map((x) => songKey(x.hit.title)).filter(Boolean));
  const per = new Map<string, number>();
  for (const x of have) {
    const a = authorKey(x.hit.author ?? "");
    if (a) per.set(a, (per.get(a) ?? 0) + 1);
  }
  const out: Rec[] = [];
  for (const x of page) {
    const k = songKey(x.hit.title);
    if (ids.has(x.hit.id) || (k && songs.has(k))) continue;
    const a = authorKey(x.hit.author ?? "");
    if (a && (per.get(a) ?? 0) >= cap) continue;
    ids.add(x.hit.id);
    if (k) songs.add(k);
    if (a) per.set(a, (per.get(a) ?? 0) + 1);
    out.push(x);
  }
  return out;
}
