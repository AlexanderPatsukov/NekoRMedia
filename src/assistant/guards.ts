// Guards on the Assistant's tool calls: a call that wastes the model's time or the talk's room is held back once, with
// the words for what to do instead; the same call again runs (refuse once, then trust: a hard "no" costs a whole turn
// each time, more than it saves). What they catch: a call that failed made again the same way, the same read again
// and again with the same answer, a picture of a screen that has not changed, a window read again that has not
// changed, a big file read whole, a big file written whole again to change a part of it.
// Their memory is one request's.

import { invoke } from "../applog";
import { eventsSince, screenChange } from "./computer";

type Json = Record<string, unknown>;
export type GuardWhy = "repeat" | "loop" | "shot" | "tree" | "big" | "reread" | "rewrite";

/** files longer than this are not read whole or written whole again without a word first */
const BIG_LINES = 300;
/** a picture differs by less than this: the same picture */
const SAME = 0.005;
/** calls made again freely: waiting and looking at what changed are made again on purpose */
const FREE = new Set(["watch_until", "screen_changes", "batch"]);

interface Seen {
  seq: number;
  call: number;
}
interface St {
  /** guard and call → held back once ("held"), or made again after that and trusted for the rest of the request */
  refused: Map<string, "held" | "trusted">;
  /** call → its error, for a call that failed */
  failed: Map<string, string>;
  /** the last calls that worked: call and its answer */
  runs: { key: string; out: string }[];
  /** screen_shot's window ("" the screen) → when its last picture was taken */
  shots: Map<string, Seen>;
  /** the last call whose answer was a picture: a picture before it may be out of the model's sight */
  lastImage: string;
  /** ui_tree's call → when it was read */
  trees: Map<string, Seen>;
  /** fs_read's call → the file's change time then */
  reads: Map<string, number>;
  calls: number;
}
const fresh = (): St => ({ refused: new Map(), failed: new Map(), runs: [], shots: new Map(), lastImage: "", trees: new Map(), reads: new Map(), calls: 0 });
let st = fresh();
/** a new request: the guards forget */
export const resetGuards = () => void (st = fresh());

const sorted = (v: unknown): unknown => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v as Json).sort().map((k) => [k, sorted((v as Json)[k])])) : v);
const keyOf = (name: string, a: Json) => `${name} ${JSON.stringify(sorted(a))}`;
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const short = (p: unknown) => String(p ?? "").split(/[\\/]/).pop() || String(p ?? "");
const num = (v: unknown) => (typeof v === "number" ? v : undefined);
type Meta = { total: number; size: number; modified: number };
const fileMeta = (path: unknown) => (typeof path === "string" && path ? invoke<Meta>("assistant_fs_lines", { path, from: 0, to: 0, find: null, around: null }).catch(() => null) : Promise.resolve(null));
const tokensOf = (bytes: number) => `~${Math.max(1, Math.round(bytes / 3 / 1000))}K tokens`;

/** Before a call: the words holding it back once, or null to run it. */
export async function guardBefore(name: string, a: Json, read: boolean): Promise<{ text: string; why: GuardWhy } | null> {
  st.calls++;
  const key = keyOf(name, a);
  const once = (why: GuardWhy, text: string) => {
    const k = `${why} ${key}`;
    if (st.refused.has(k)) {
      st.refused.set(k, "trusted");
      return null;
    }
    st.refused.set(k, "held");
    return { why, text: `Not run. ${text}\n(Held back once: if you are sure, make exactly the same call again and it runs.)` };
  };
  if (FREE.has(name)) return null;

  const err = st.failed.get(key);
  // an error that says to try again in a moment is not held back
  if (err !== undefined && !/again in a moment|did not answer|busy|timed? ?out/i.test(err)) {
    const r = once("repeat", `Exactly this call failed a moment ago: "${cut(err, 300)}". Made the same way it fails the same way: change something (another path, element, text or way), or tell the person what stops you.`);
    if (r) return r;
  }
  if (read) {
    const same = st.runs.filter((r) => r.key === key);
    if (same.length >= 2 && same.every((r) => r.out === same[0].out)) {
      const r = once("loop", `You made exactly this call ${same.length} times and got the same answer each time: it is in the talk above. You are going round in circles: do the next step, try another way, or say what you are missing.`);
      if (r) return r;
    }
  }

  switch (name) {
    case "screen_shot": {
      // a closer look, another monitor, or the notes in it: not the picture already in sight
      if ((typeof a.save === "string" && a.save) || a.region !== undefined || a.notes === true || (typeof a.monitor === "string" && a.monitor)) return null;
      const w = num(a.window);
      const k = String(w ?? "");
      const prev = st.shots.get(k);
      // the last picture is still in sight: no picture came after it
      if (!prev || st.lastImage !== `shot:${k}` || st.calls - prev.call > 8) return null;
      const c = await screenChange(w, `shot:${k}`);
      if (c.changed === null || c.changed >= SAME) return null;
      const ev = await eventsSince(prev.seq).catch(() => null);
      if (!ev || ev.events.length) return null;
      return once("shot", `The ${w !== undefined ? "window" : "screen"} looks the same as on your last picture (${(c.changed * 100).toFixed(1)}% of it differs) and no window opened, closed or changed its title since: look at that picture above. To see what changes without a picture: screen_changes, watch_until.`);
    }
    case "ui_tree": {
      const w = num(a.window);
      const prev = st.trees.get(key);
      if (w === undefined || !prev) return null;
      const c = await screenChange(w, `tree:${w}`);
      if (c.changed === null || c.changed >= SAME) return null;
      const ev = await eventsSince(prev.seq).catch(() => null);
      if (!ev || ev.events.length) return null;
      return once("tree", `The window looks the same as when you read it ${st.calls - prev.call} call(s) ago and no window changed since: its elements and their numbers are as in that read above.`);
    }
    case "fs_read": {
      const m = await fileMeta(a.path);
      if (!m) return null;
      if (st.reads.get(key) === m.modified) return once("reread", `You read exactly this from ${short(a.path)} already and the file has not changed since: it is in the talk above.`);
      const whole = a.find === undefined && a.from === undefined;
      if (whole && m.total > BIG_LINES)
        return once(
          "big",
          `${short(a.path)} is ${m.total} lines (${tokensOf(m.size)}): too much to read whole. Find the part first: fs_outline gives its parts (sections, ids, functions, CSS rules) with line numbers; fs_read with find gives the lines that have a text. Then fs_read from/to around it (up to 400 lines). To change a part: fs_edit.`,
        );
      return null;
    }
    case "fs_write": {
      if (a.append === true) return null;
      const m = await fileMeta(a.path);
      if (!m || m.total <= BIG_LINES) return null;
      return once("rewrite", `${short(a.path)} is there already with ${m.total} lines (${tokensOf(m.size)}). To change a part of it: fs_edit (old → new), and the rest stays as it is; writing it all again costs the whole file. If you truly write it anew from the start, the same call again.`);
    }
  }
  return null;
}

/** After a call: what the guards keep of it. */
export async function guardAfter(name: string, a: Json, ok: boolean, text: string, image: boolean): Promise<void> {
  const key = keyOf(name, a);
  if (!ok) {
    st.failed.set(key, text);
    return;
  }
  st.failed.delete(key);
  st.runs.push({ key, out: text.slice(0, 4000) });
  if (st.runs.length > 40) st.runs.shift();
  if (image) st.lastImage = name;
  try {
    if (name === "screen_shot") {
      const w = num(a.window);
      const k = String(w ?? "");
      st.shots.set(k, { seq: (await eventsSince()).last, call: st.calls });
      st.lastImage = `shot:${k}`;
      await screenChange(w, `shot:${k}`);
    } else if (name === "ui_tree" && num(a.window) !== undefined) {
      st.trees.set(key, { seq: (await eventsSince()).last, call: st.calls });
      await screenChange(num(a.window), `tree:${num(a.window)}`);
    } else if (name === "fs_read") {
      const m = await fileMeta(a.path);
      if (m) st.reads.set(key, m.modified);
    } else if (name === "fs_write" || name === "fs_edit") {
      // the file changed: its reads are not the same any more
      st.reads.clear();
      st.failed.clear();
    }
  } catch {}
  // something was done: a window that was read may have changed even when its picture did not
  if (!/^(fs_read|fs_list|fs_search|fs_outline|ui_tree|screen_shot|windows_list|screen_changes|watch_until|page_read|browser_tabs|app_state)$/.test(name)) st.trees.clear();
}
