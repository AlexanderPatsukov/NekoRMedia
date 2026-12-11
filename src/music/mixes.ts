// The Player's listening history and the mixes made from it (the home page of the Anime look). Plain rules over
// what was played, how often and when, and over the library itself: no network and no model.
import { isVideo, rng, type Track } from "./lib";

/** What was played: how many times, when last (ms), and the latest first. */
export interface History {
  n: Record<string, number>;
  t: Record<string, number>;
  recent: string[];
}

export const RECENT_MAX = 60;

export function emptyHistory(): History {
  return { n: {}, t: {}, recent: [] };
}

/** A history read back from storage (anything else becomes an empty one). */
export function historyFrom(raw: unknown): History {
  const h = emptyHistory();
  if (!raw || typeof raw !== "object") return h;
  const r = raw as Partial<History>;
  if (r.n && typeof r.n === "object") for (const [k, v] of Object.entries(r.n)) if (typeof v === "number" && v > 0) h.n[k] = v;
  if (r.t && typeof r.t === "object") for (const [k, v] of Object.entries(r.t)) if (typeof v === "number" && v > 0) h.t[k] = v;
  if (Array.isArray(r.recent)) h.recent = r.recent.filter((x): x is string => typeof x === "string").slice(0, RECENT_MAX);
  return h;
}

/** A play of `path` at `now`: counted, and first among the recent ones. */
export function notePlay(h: History, path: string, now: number): void {
  h.n[path] = (h.n[path] ?? 0) + 1;
  h.t[path] = now;
  h.recent = [path, ...h.recent.filter((x) => x !== path)].slice(0, RECENT_MAX);
}

export type MixKind = "day" | "artist" | "loved" | "forgotten" | "clips" | "fresh";

export interface Mix {
  /** "day", "artist:<name>", "loved", "forgotten", "clips" or "fresh" */
  id: string;
  kind: MixKind;
  /** the artist of an artist's mix */
  artist?: string;
  paths: string[];
}

const DAY = 86_400_000;
/** played longer ago than this: forgotten */
export const FORGOTTEN_AFTER = 21 * DAY;
const MIN = 3;

/** The day's number (local time), so a mix stays the same all day and changes the next. */
export const dayOf = (now: number) => {
  const d = new Date(now);
  return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
};

function shuffled<T>(list: T[], seed: number): T[] {
  const r = rng(seed);
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function hashOf(s: string): number {
  let x = 2166136261;
  for (let i = 0; i < s.length; i++) x = Math.imul(x ^ s.charCodeAt(i), 16777619);
  return x >>> 0;
}

/** The mixes for `now`, in the order the home page shows them; a mix with too few tracks is left out. */
export function buildMixes(tracks: Track[], h: History, now: number): Mix[] {
  if (!tracks.length) return [];
  const day = dayOf(now);
  const plays = (t: Track) => h.n[t.path] ?? 0;
  const out: Mix[] = [];
  const add = (m: Mix, min = MIN) => {
    if (m.paths.length >= min) out.push(m);
  };

  // of the day: half what is loved, half anything, mixed; the same all day
  const loved = tracks.filter((t) => plays(t) >= 2).sort((a, b) => plays(b) - plays(a) || (h.t[b.path] ?? 0) - (h.t[a.path] ?? 0));
  const lovedSet = new Set(loved.slice(0, 20).map((t) => t.path));
  const rest = shuffled(
    tracks.filter((t) => !lovedSet.has(t.path)),
    day,
  ).slice(0, Math.max(10, 40 - lovedSet.size));
  add({ id: "day", kind: "day", paths: shuffled([...lovedSet, ...rest.map((t) => t.path)], day + 1).slice(0, 40) }, 1);

  // the artists played most (by plays, then by how many tracks they have here): three of them
  const byArtist = new Map<string, Track[]>();
  for (const t of tracks) {
    const a = t.artist.trim();
    if (!a) continue;
    const k = a.toLowerCase();
    const list = byArtist.get(k);
    if (list) list.push(t);
    else byArtist.set(k, [t]);
  }
  const artists = [...byArtist.values()]
    .filter((l) => l.length >= MIN)
    .map((l) => ({ l, score: l.reduce((s, t) => s + plays(t), 0) }))
    .sort((a, b) => b.score - a.score || b.l.length - a.l.length || a.l[0].artist.localeCompare(b.l[0].artist));
  for (const { l } of artists.slice(0, 3)) {
    const name = l[0].artist.trim();
    add({ id: `artist:${name}`, kind: "artist", artist: name, paths: shuffled(l, day ^ hashOf(name)).slice(0, 50).map((t) => t.path) });
  }

  add({ id: "loved", kind: "loved", paths: loved.slice(0, 50).map((t) => t.path) });

  // not heard for weeks, or never: the longest ago first (the never played mixed among themselves)
  const never = shuffled(
    tracks.filter((t) => !h.t[t.path]),
    day + 2,
  );
  const old = tracks.filter((t) => h.t[t.path] && now - h.t[t.path] > FORGOTTEN_AFTER).sort((a, b) => h.t[a.path] - h.t[b.path]);
  // with no history at all, "forgotten" would be the whole library: it waits until something was played
  if (Object.keys(h.t).length) add({ id: "forgotten", kind: "forgotten", paths: [...old, ...never].slice(0, 40).map((t) => t.path) });

  add({ id: "clips", kind: "clips", paths: tracks.filter((t) => isVideo(t.path)).sort((a, b) => b.modified - a.modified).slice(0, 60).map((t) => t.path) });

  const dated = tracks.filter((t) => t.modified > 0);
  // only when the dates tell something (a library that arrived at once has none to tell)
  if (dated.length >= MIN && new Set(dated.map((t) => Math.floor(t.modified / DAY))).size > 1)
    add({ id: "fresh", kind: "fresh", paths: dated.sort((a, b) => b.modified - a.modified).slice(0, 40).map((t) => t.path) });
  return out;
}
