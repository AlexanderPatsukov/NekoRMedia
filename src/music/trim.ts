// Cuts in a track: parts the Player skips (an intro, the silence before the music, an advert at the end). The file
// itself is not changed; the cuts are kept per file in localStorage. A cut that begins the track moves its start, one
// that runs to the end ends it, one in the middle is jumped over.
// Suggestions come from the waveform (silence at either end) and, for a file whose name holds a YouTube id
// ("Title [dQw4w9WgXcQ].mp3", as the downloader names them), from SponsorBlock: only the first four characters of the
// id's SHA-256 go out, the matching video is picked here.
// The pure part is tested in tests/paint/tests.ts ("Player: trimming").

/** A part to skip: [from, to] in seconds. */
export type Cut = [number, number];

/** Shortest cut kept (anything shorter is a slip of the mouse). */
const MIN_CUT = 0.2;
/** How close to the end a cut must reach to end the track there. */
const END_SLACK = 0.25;

/** Cuts in order, overlapping ones joined, each inside [0, dur] (dur 0 = not known: only below 0 is cut off). */
export function normCuts(cuts: readonly Cut[], dur = 0): Cut[] {
  const max = dur > 0 ? dur : Infinity;
  const list = cuts
    .map(([a, b]): Cut => [Math.max(0, Math.min(a, b)), Math.min(max, Math.max(a, b))])
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b - a >= MIN_CUT)
    .sort((x, y) => x[0] - y[0]);
  const out: Cut[] = [];
  for (const c of list) {
    const last = out[out.length - 1];
    if (last && c[0] <= last[1] + 0.05) last[1] = Math.max(last[1], c[1]);
    else out.push([c[0], c[1]]);
  }
  // a cut that (nearly) reaches the end runs to it
  if (dur > 0 && out.length && out[out.length - 1][1] >= dur - END_SLACK) out[out.length - 1][1] = dur;
  return out;
}

/** Where playback starts for a wished start `at`: past every cut that holds it. */
export function startAfterCuts(cuts: readonly Cut[], at = 0): number {
  let t = Math.max(0, at);
  for (const [a, b] of cuts) if (t >= a - 0.05 && t < b) t = b;
  return t;
}

/** When the track is over: the start of a cut that runs to its end, else its length. */
export function endWithCuts(cuts: readonly Cut[], dur: number): number {
  const last = cuts[cuts.length - 1];
  return last && dur > 0 && last[1] >= dur - END_SLACK ? Math.min(dur, last[0]) : dur;
}

/** Where to jump when `t` is inside a cut (its end; at or past `dur` the track is over), or null. */
export function skipTarget(cuts: readonly Cut[], t: number): number | null {
  for (const [a, b] of cuts) if (t >= a && t < b - 0.05) return b;
  return null;
}

/** The cut that playback ran into between two moments (from outside it to inside), or null. A cut the user sought
 *  into is not skipped: they wanted to hear it. */
export function crossedCut(cuts: readonly Cut[], from: number, to: number): Cut | null {
  if (from < 0 || to < from) return null;
  for (const c of cuts) if (from < c[0] && to >= c[0] && to < c[1] - 0.05) return c;
  return null;
}

/** The next cut's start after `t` (Infinity when none). */
export function nextCutStart(cuts: readonly Cut[], t: number): number {
  for (const [a] of cuts) if (a > t) return a;
  return Infinity;
}

/** What is left to hear. */
export function keptLength(cuts: readonly Cut[], dur: number): number {
  return Math.max(0, dur - normCuts(cuts, dur).reduce((s, [a, b]) => s + (b - a), 0));
}

/** The editor's view of cuts: where the kept part starts and ends, and the cuts in between. */
export function splitCuts(cuts: readonly Cut[], dur: number): { a: number; b: number; mid: Cut[] } {
  const list = normCuts(cuts, dur);
  let a = 0;
  let b = dur;
  if (list.length && list[0][0] <= 0.05) a = list.shift()![1];
  if (list.length && dur > 0 && list[list.length - 1][1] >= dur - END_SLACK) b = list.pop()![0];
  return { a, b, mid: list };
}

/** The other way round: a start, an end and the cuts in between as one list. */
export function joinCuts(a: number, b: number, mid: readonly Cut[], dur: number): Cut[] {
  const out: Cut[] = [...mid];
  if (a > 0.05) out.push([0, a]);
  if (dur > 0 && b < dur - 0.05) out.push([b, dur]);
  return normCuts(out, dur);
}

/** "m:ss.s" (or "h:mm:ss.s"). */
export function fmtCut(t: number): string {
  const s = Math.max(0, Math.round(t * 10) / 10);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = (s % 60).toFixed(1).padStart(4, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

/** A time typed by the user: "83", "1:23", "1:23.5", "1:02:03" (and a comma for the point); NaN when it is not one. */
export function parseCut(s: string): number {
  const parts = s.trim().replace(",", ".").split(":");
  if (!parts.length || parts.length > 3 || parts.some((p) => !/^\d+(\.\d*)?$/.test(p))) return NaN;
  return parts.reduce((acc, p) => acc * 60 + Number(p), 0);
}

// ------------------------------------------------------------ suggestions

/** Silence at either end of a track, from its peaks (one 0–255 value per `step` seconds, 0 at −48 dB, 255 at 0 dB):
 *  cuts for a quiet stretch of at least `min` seconds, keeping a breath before and after the sound. */
export function silentEdges(peaks: ArrayLike<number>, step = 0.01, floor = 16, min = 2): Cut[] {
  const n = peaks.length;
  let i = 0;
  while (i < n && peaks[i] <= floor) i++;
  if (i >= n) return []; // all of it is quiet: nothing to keep
  let j = n;
  while (j > i && peaks[j - 1] <= floor) j--;
  const dur = n * step;
  const out: Cut[] = [];
  if (i * step >= min) out.push([0, Math.max(0, i * step - 0.15)]);
  if (dur - j * step >= min) out.push([Math.min(dur, j * step + 0.3), dur]);
  return out;
}

/** The YouTube id in a file's name ("Title [dQw4w9WgXcQ].mp3"), or "". */
export function youtubeIdOfPath(path: string): string {
  const name = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  return /\[([\w-]{11})\]\s*\.[^.]+$/.exec(name)?.[1] ?? "";
}

/** The SponsorBlock parts worth skipping in music. */
export const SB_CATEGORIES = ["sponsor", "selfpromo", "interaction", "intro", "outro", "preview", "music_offtopic"] as const;
export type SbCategory = (typeof SB_CATEGORIES)[number];

/** SponsorBlock's search by the start of the id's hash (k-anonymity: the server never learns which video). */
export function sponsorUrl(hashPrefix: string): string {
  return `https://sponsor.ajay.app/api/skipSegments/${encodeURIComponent(hashPrefix.slice(0, 4).toLowerCase())}?${new URLSearchParams({ categories: JSON.stringify(SB_CATEGORIES) })}`;
}

/** The first four hex characters of SHA-256(id). */
export async function hashPrefix(id: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id)));
  return [...d.slice(0, 2)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The skips SponsorBlock knows for one video: its cuts, their categories, and the video's length (0 when not said). */
export function sponsorCuts(json: unknown, videoId: string): { cuts: Cut[]; cats: SbCategory[]; dur: number } {
  const list: any[] = Array.isArray(json) ? json : [];
  const v = list.find((x) => x?.videoID === videoId);
  const segs: any[] = Array.isArray(v?.segments) ? v.segments : [];
  const cuts: Cut[] = [];
  const cats: SbCategory[] = [];
  let dur = 0;
  for (const s of segs) {
    if (s?.actionType && s.actionType !== "skip") continue;
    if (!SB_CATEGORIES.includes(s?.category)) continue;
    const [a, b] = Array.isArray(s.segment) ? s.segment.map(Number) : [NaN, NaN];
    if (!(b > a) || a < 0) continue;
    cuts.push([a, b]);
    if (!cats.includes(s.category)) cats.push(s.category);
    if (Number(s.videoDuration) > 0) dur = Number(s.videoDuration);
  }
  return { cuts: normCuts(cuts, dur), cats, dur };
}

// ------------------------------------------------------------ kept per file

interface Entry {
  cuts?: Cut[];
  /** the suggestions were turned down: not offered again */
  no?: boolean;
}

const KEY = "nv.music.cuts";
let store: Record<string, Entry> = {};
try {
  store = JSON.parse(localStorage.getItem(KEY) ?? "{}") ?? {};
} catch {
  store = {};
}
const keyOf = (path: string) => path.replace(/\//g, "\\").toLowerCase();
function persist() {
  try {
    localStorage.setItem(KEY, JSON.stringify(store));
  } catch {
    /* not kept */
  }
}

export function cutsOf(path: string): Cut[] {
  return store[keyOf(path)]?.cuts ?? [];
}

export function setCuts(path: string, cuts: Cut[], dur = 0) {
  const k = keyOf(path);
  const list = normCuts(cuts, dur);
  if (list.length) store[k] = { ...store[k], cuts: list };
  else if (store[k]?.no) store[k] = { no: true };
  else delete store[k];
  persist();
}

export const declined = (path: string) => !!store[keyOf(path)]?.no;

/** The cuts follow files moved elsewhere (`to` gives a path's new place, or the path itself). */
export function rekeyCuts(to: (path: string) => string) {
  const out: Record<string, Entry> = {};
  for (const [k, v] of Object.entries(store)) {
    const n = keyOf(to(k));
    if (n === k || !(n in out)) out[n] = v;
  }
  store = out;
  persist();
}

export function decline(path: string) {
  const k = keyOf(path);
  store[k] = { ...store[k], no: true };
  persist();
}
