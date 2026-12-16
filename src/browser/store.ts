// What the browser keeps between runs besides its tabs: the settings page's choices (this page's localStorage) and the
// bookmarks (browser\bookmarks.json through src-tauri/src/browser/data.rs; the tree is edited here and sent back whole).
import { invoke } from "../applog";
import { isTauri } from "../backend";

// ------------------------------------------------------------------ settings

export const ENGINES: [string, string][] = [
  ["Google", "https://www.google.com/search?q=%s"],
  ["Яндекс", "https://yandex.ru/search/?text=%s"],
  ["DuckDuckGo", "https://duckduckgo.com/?q=%s"],
  ["Bing", "https://www.bing.com/search?q=%s"],
];
const ENGINE_KEY = "nv.browser.engine";
export const engine = () => localStorage.getItem(ENGINE_KEY) || ENGINES[0][1];
/** a search address of one's own: https, with %s where the words go */
export const validEngine = (s: string) => /^https:\/\/[^\s]+$/i.test(s) && s.includes("%s");
export function setEngine(url: string) {
  localStorage.setItem(ENGINE_KEY, url);
}

/** where the engine's own suggestions come from while typing (each answers `[typed, [suggestions…]]`) */
export function suggestUrl(q: string): string | null {
  const e = encodeURIComponent(q);
  const host = engine().toLowerCase();
  if (host.includes("google.")) return `https://suggestqueries.google.com/complete/search?client=firefox&ie=utf-8&oe=utf-8&q=${e}`;
  if (host.includes("yandex.")) return `https://suggest.yandex.ru/suggest-ff.cgi?part=${e}`;
  if (host.includes("duckduckgo.")) return `https://duckduckgo.com/ac/?q=${e}&type=list`;
  if (host.includes("bing.")) return `https://api.bing.com/osjson.aspx?query=${e}`;
  return null;
}

export interface Prefs {
  /** "" : the new-tab page */
  home: string;
  startup: "restore" | "newtab" | "home";
  /** "" : the system's Downloads folder */
  dlDir: string;
  dlAsk: boolean;
  passwords: boolean;
  autofill: boolean;
  /** the engine's own suggestions in the address bar (each letter typed goes to the engine) */
  suggest: boolean;
  /** the bookmarks bar under the address bar */
  bar: boolean;
  /** hidden tabs go to sleep after a while */
  sleep: boolean;
  /** the app's own links (help, sites in the other programs) open here and not in the Windows browser */
  appLinks: boolean;
}
const PREFS_KEY = "nv.browser.prefs";
const DEFAULTS: Prefs = { home: "", startup: "restore", dlDir: "", dlAsk: false, passwords: true, autofill: true, suggest: false, bar: true, sleep: true, appLinks: false };

export function prefs(): Prefs {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}") };
  } catch {
    return { ...DEFAULTS };
  }
}
export function setPrefs(p: Partial<Prefs>) {
  const all = { ...prefs(), ...p };
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(all));
  } catch {}
  if ("passwords" in p || "autofill" in p || "dlDir" in p || "dlAsk" in p) sendOptions();
}
/** what every page needs from the settings (passwords, forms, downloads) */
export function sendOptions() {
  if (!isTauri()) return;
  const p = prefs();
  void invoke("browser_options", { passwords: p.passwords, autofill: p.autofill, dir: p.dlDir, ask: p.dlAsk }).catch(() => {});
}

// ------------------------------------------------------------------ new-tab tiles

const TILES_KEY = "nv.browser.tiles";
interface Tiles {
  /** sites taken off the new-tab page */
  hidden: string[];
  /** sites kept on it, first */
  pinned: { url: string; title: string }[];
}
export function tiles(): Tiles {
  try {
    const t = JSON.parse(localStorage.getItem(TILES_KEY) ?? "{}");
    return { hidden: Array.isArray(t.hidden) ? t.hidden : [], pinned: Array.isArray(t.pinned) ? t.pinned : [] };
  } catch {
    return { hidden: [], pinned: [] };
  }
}
export function setTiles(t: Tiles) {
  try {
    localStorage.setItem(TILES_KEY, JSON.stringify(t));
  } catch {}
}

// ------------------------------------------------------------------ bookmarks

export interface BNode {
  id: string;
  title: string;
  url?: string;
  children?: BNode[];
}
/** the two folders at the top: the bar's and the rest */
export const BAR = "bar";
export const OTHER = "other";

let tree: BNode[] = [
  { id: BAR, title: "", children: [] },
  { id: OTHER, title: "", children: [] },
];
let loaded = false;
const watchers = new Set<() => void>();
let seq = Date.now();
const newId = () => (seq++).toString(36);

export function onBookmarks(f: () => void) {
  watchers.add(f);
}
const changed = () => {
  saveSoon();
  for (const f of watchers) f();
};

export async function loadBookmarks() {
  if (loaded || !isTauri()) return;
  loaded = true;
  try {
    const raw = await invoke<string>("browser_bookmarks_load");
    const v = raw ? JSON.parse(raw) : null;
    if (v && Array.isArray(v.bar) && Array.isArray(v.other)) {
      tree = [
        { id: BAR, title: "", children: fix(v.bar) },
        { id: OTHER, title: "", children: fix(v.other) },
      ];
    }
  } catch {}
  for (const f of watchers) f();
}
/** what came from disk or another browser, given ids and stripped of anything odd */
function fix(list: unknown[]): BNode[] {
  const out: BNode[] = [];
  for (const n of list as Partial<BNode>[]) {
    if (!n || typeof n.title !== "string") continue;
    if (typeof n.url === "string") out.push({ id: n.id || newId(), title: n.title, url: n.url });
    else if (Array.isArray(n.children)) out.push({ id: n.id || newId(), title: n.title, children: fix(n.children) });
  }
  return out;
}

let saveTimer = 0;
function saveSoon() {
  if (!isTauri()) return;
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    const json = JSON.stringify({ v: 1, bar: tree[0].children, other: tree[1].children });
    void invoke("browser_bookmarks_save", { json }).catch(() => {});
  }, 300);
}

export const barItems = () => tree[0].children!;
export const roots = () => tree;

/** a node and the folder it is in */
export function find(id: string, list: BNode[] = tree, parent: BNode | null = null): { node: BNode; parent: BNode | null } | null {
  for (const n of list) {
    if (n.id === id) return { node: n, parent };
    if (n.children) {
      const r = find(id, n.children, n);
      if (r) return r;
    }
  }
  return null;
}
export function all(list: BNode[] = tree): BNode[] {
  return list.flatMap((n) => (n.children ? all(n.children) : [n]));
}
export function folders(list: BNode[] = tree, depth = 0): { node: BNode; depth: number }[] {
  return list.flatMap((n) => (n.children ? [{ node: n, depth }, ...folders(n.children, depth + 1)] : []));
}
export const byUrl = (url: string) => (url ? all().find((n) => n.url === url) ?? null : null);

export function add(url: string, title: string, folder = BAR): BNode {
  const f = find(folder)?.node ?? tree[0];
  const n = { id: newId(), title, url };
  f.children!.push(n);
  changed();
  return n;
}
export function addFolder(title: string, folder = BAR): BNode {
  const f = find(folder)?.node ?? tree[0];
  const n = { id: newId(), title, children: [] };
  f.children!.push(n);
  changed();
  return n;
}
export function edit(id: string, title: string, url?: string) {
  const n = find(id)?.node;
  if (!n) return;
  n.title = title;
  if (url !== undefined && n.url !== undefined) n.url = url;
  changed();
}
export function remove(id: string) {
  const r = find(id);
  if (!r?.parent || id === BAR || id === OTHER) return;
  r.parent.children = r.parent.children!.filter((n) => n.id !== id);
  changed();
}
/** a node into a folder at a place (never into itself) */
export function move(id: string, folder: string, index: number) {
  const r = find(id);
  const to = find(folder)?.node;
  if (!r?.parent || !to?.children || id === BAR || id === OTHER) return;
  if (r.node.children && (r.node.id === folder || find(folder, r.node.children))) return;
  const from = r.parent.children!;
  const at = from.indexOf(r.node);
  from.splice(at, 1);
  if (from === to.children && at < index) index--;
  to.children.splice(Math.max(0, Math.min(to.children.length, index)), 0, r.node);
  changed();
}

/** Bookmarks read from another browser or a file go into a folder of their own; ones already kept are left out. */
export function bringIn(nodes: BNode[], name: string): number {
  const have = new Set(all().map((n) => n.url));
  let count = 0;
  const keep = (list: BNode[]): BNode[] =>
    fix(list).flatMap((n) => {
      if (n.url !== undefined) {
        if (have.has(n.url)) return [];
        have.add(n.url);
        count++;
        return [n];
      }
      const c = keep(n.children ?? []);
      return c.length ? [{ ...n, children: c }] : [];
    });
  const kept = keep(nodes);
  if (!count) return 0;
  tree[1].children!.push({ id: newId(), title: name, children: kept });
  changed();
  return count;
}

/** the tree as the HTML file writes it: the bar as a folder, then the rest */
export function forExport(barName: string): BNode[] {
  return [{ id: "", title: barName, children: tree[0].children }, ...tree[1].children!];
}
