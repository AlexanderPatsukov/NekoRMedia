// The app's settings (everything it keeps under "nv." and "dlg:": the Player's playlists and folders, layouts,
// shortcuts, Paint's brushes and so on) kept in a file in the app data folder, settings.json, as well as in the page's
// storage. The page's storage belongs to the address the page is served from, and that differs between builds (the
// dev build's localhost, the release's tauri.localhost), so without the file each build had settings of its own.
// Imported first in main.ts: its top-level await holds the other modules back until the file is read, so they read
// the shared settings when they start.
//
// The file is what counts. A build that meets it for the first time (no "nv.sync" in its storage yet) keeps, key by
// key, the fuller of the two values (the longer text), so the settings made in either build survive the move; from
// then on the file replaces what the build had. Every change is written back to the file a moment later.
import { appLocalDataDir } from "@tauri-apps/api/path";
import { api, isTauri } from "./backend";

/** In this build's storage: it has joined the shared file. */
const JOINED = "nv.sync";
const shared = (k: string) => (k.startsWith("nv.") || k.startsWith("dlg:")) && k !== JOINED;

/** What a first meeting keeps: the fuller value of each key (exported for the tests). */
export function mergeFirst(local: Record<string, string>, file: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = { ...file };
  for (const [k, v] of Object.entries(local)) if (!(k in out) || v.length > out[k].length) out[k] = v;
  return out;
}

function collect(): Record<string, string> {
  const o: Record<string, string> = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && shared(k)) o[k] = localStorage.getItem(k) ?? "";
  }
  return o;
}

let path = "";
let timer = 0;

function writeNow() {
  window.clearTimeout(timer);
  timer = 0;
  if (path) void api.writeText(path, JSON.stringify(collect())).catch(() => {});
}

function later() {
  if (!timer) timer = window.setTimeout(writeNow, 700);
}

async function start() {
  if (!isTauri()) return;
  try {
    path = `${(await appLocalDataDir()).replace(/[\\/]+$/, "")}\\settings.json`;
  } catch {
    return;
  }
  let file: Record<string, string> | null = null;
  try {
    const raw = JSON.parse(await api.readText(path));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      file = {};
      for (const [k, v] of Object.entries(raw)) if (shared(k) && typeof v === "string") file[k] = v;
    }
  } catch {
    /* none yet (or unreadable): made from this build's settings */
  }
  try {
    const local = collect();
    const want = !file ? local : localStorage.getItem(JOINED) ? file : mergeFirst(local, file);
    for (const k of Object.keys(local)) if (!(k in want)) localStorage.removeItem(k);
    for (const [k, v] of Object.entries(want)) if (local[k] !== v) localStorage.setItem(k, v);
    localStorage.setItem(JOINED, "1");
  } catch {
    /* storage full or blocked: the build keeps its own */
  }
  writeNow();
  // every change goes to the file
  const st = Storage.prototype;
  const set = st.setItem;
  const del = st.removeItem;
  const clear = st.clear;
  st.setItem = function (this: Storage, k: string, v: string) {
    set.call(this, k, v);
    if (this === localStorage && shared(k)) later();
  };
  st.removeItem = function (this: Storage, k: string) {
    del.call(this, k);
    if (this === localStorage && shared(k)) later();
  };
  st.clear = function (this: Storage) {
    clear.call(this);
    if (this === localStorage) later();
  };
  window.addEventListener("pagehide", () => timer && writeNow());
}

await start();
