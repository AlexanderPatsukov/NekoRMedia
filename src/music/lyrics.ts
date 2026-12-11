// Lyrics for the playing track: an .lrc file beside it (same name), the lyrics in its tags, or, when the user lets
// it, LRCLIB (lrclib.net, free, no key): searched by title and artist, the synced version closest in length wins.
import { api, isTauri } from "../backend";
import { lrclibUrl, parseLrc, pickLrclib, type Lyrics, type Track } from "./lib";
import { tagsOf } from "./tagstore";

export { lrclibUrl, pickLrclib };

export type LyricsFrom = "file" | "tags" | "lrclib";

export interface Found {
  lyrics: Lyrics;
  from: LyricsFrom;
}

const online = new Map<string, Found | null>();

async function getText(url: string): Promise<string> {
  if (isTauri()) return api.grabGet(url);
  const r = await fetch(url);
  if (!r.ok) throw new Error(String(r.status));
  return r.text();
}

/** The track's lyrics, from the nearest source; `allowOnline` lets it ask LRCLIB. */
export async function findLyrics(t: Track, allowOnline: boolean): Promise<Found | null> {
  if (isTauri()) {
    const stem = t.path.replace(/\.[^.\\/]+$/, "");
    for (const ext of [".lrc", ".LRC"]) {
      try {
        const text = await api.readText(stem + ext);
        const lyrics = parseLrc(text);
        if (lyrics.lines.length) return { lyrics, from: "file" };
      } catch {
        /* no such file */
      }
    }
  }
  const tagged = tagsOf(t.path)?.lyrics;
  if (tagged) {
    const lyrics = parseLrc(tagged);
    if (lyrics.lines.length) return { lyrics, from: "tags" };
  }
  if (!allowOnline) return null;
  if (online.has(t.path)) return online.get(t.path) ?? null;
  let found: Found | null = null;
  try {
    const best = pickLrclib(JSON.parse(await getText(lrclibUrl(t))), t.duration);
    if (best) {
      const lyrics = parseLrc(best.synced || best.plain);
      if (lyrics.lines.length) found = { lyrics, from: "lrclib" };
    }
  } catch {
    // not kept: the next try asks again
    return null;
  }
  online.set(t.path, found);
  return found;
}
