// The Player's downloads moved to another folder (another disk, when the first one fills up): the files are moved by
// the app (grab_move_dir), and everything kept by path follows them here — the library's folders, the playlists, the
// download folder, the last track, the play history, the durations, the cuts. All of it is under "nv." in the page's
// storage, which every build shares through settings.json, so another build that starts later finds the new places.
import type { History } from "./mixes";
import type { Playlist } from "./lib";

/** A path as Windows compares them: slashes one way, letters one case, no slash at the end. */
export const pathKey = (p: string) => p.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();

/** `p` is `dir` or inside it. */
export const inDir = (p: string, dir: string) => {
  const a = pathKey(p);
  const d = pathKey(dir);
  return !!d && (a === d || a.startsWith(`${d}\\`));
};

/** What a move came to, looked up by old path. */
export type MoveMap = Map<string, string>;

export function moveMap(moved: { from: string; to: string }[]): MoveMap {
  return new Map(moved.map((m) => [pathKey(m.from), m.to]));
}

/** The path a file has now (the same when it was not moved). */
export const movedTo = (m: MoveMap, p: string) => m.get(pathKey(p)) ?? p;

/** A record keyed by path, its keys renamed; a key moved onto one there already keeps the one there. */
export function remapKeys<T>(o: Record<string, T>, m: MoveMap): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(o)) {
    const n = movedTo(m, k);
    if (n === k || !(n in out)) out[n] = v;
  }
  return out;
}

/** The play history with the moved files under their new paths (their plays and times kept). */
export function remapHistory(h: History, m: MoveMap): History {
  const recent: string[] = [];
  for (const p of h.recent.map((p) => movedTo(m, p))) if (!recent.includes(p)) recent.push(p);
  return { n: remapKeys(h.n, m), t: remapKeys(h.t, m), recent };
}

/** The Player's settings that hold paths. */
export interface PathsSaved {
  folders: string[];
  playlists: Playlist[];
  dlDir: string;
  last?: { path: string; time: number };
}

/** The settings after `from` was moved into `to`: playlists and the last track follow their files; the download
 *  folder is `to`; among the library's folders `to` takes the place of `from` (and folders inside `from` move with it),
 *  unless some files stayed behind (`whole` false), when both are kept. */
export function remapSaved<T extends PathsSaved>(s: T, m: MoveMap, from: string, to: string, whole: boolean): T {
  const folders: string[] = [];
  const add = (f: string) => {
    // a folder inside another one of the library is scanned with it already
    if (!folders.some((x) => inDir(f, x))) {
      for (let i = folders.length - 1; i >= 0; i--) if (inDir(folders[i], f)) folders.splice(i, 1);
      folders.push(f);
    }
  };
  for (const f of s.folders) {
    if (!inDir(f, from)) add(f);
    else {
      if (!whole) add(f);
      add(pathKey(f) === pathKey(from) ? to : to.replace(/[\\/]+$/, "") + f.replace(/\//g, "\\").slice(from.replace(/[\\/]+$/, "").length));
    }
  }
  if (!folders.some((x) => inDir(to, x))) add(to);
  return {
    ...s,
    folders,
    dlDir: to,
    playlists: s.playlists.map((p) => ({ ...p, paths: p.paths.map((x) => movedTo(m, x)) })),
    last: s.last ? { ...s.last, path: movedTo(m, s.last.path) } : s.last,
  };
}
