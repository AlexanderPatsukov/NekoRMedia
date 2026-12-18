// The BROWSER tab: tabs, an address bar that also searches, and a place where the shown tab's page sits. Each page is
// a WebView2 window of its own (src-tauri/src/browser/), laid over that place; the strip, the bar, the new-tab page,
// the certificate warning and the permission bar are drawn here. App windows over the page: cover.ts.
import { listen } from "@tauri-apps/api/event";
import { save } from "@tauri-apps/plugin-dialog";
import { api, isTauri, setOpenUrlHook } from "../backend";
import { invoke } from "../applog";
import { t, type I18nKey } from "../i18n";
import { askName, dialog, h, icon, iconButton, isTyping, showMenu, toast, type IconName, type MenuItem } from "../ui";
import { coverBrowser, coverTarget, isCovered, uncoverBrowser } from "./cover";
import { adState, allowedOn, exceptionFor, onAdState, setAdblock, setSiteAllowed, siteOf, startAdblock } from "./adblock";
import { extPage, exts, loadExts, onExts, removeExt, setExtEnabled } from "./extensions";
import { grabVideo, paintImage, saveShot, sendMenuLabels, shotData, shotToEdit, videoPage } from "./links";
import { attachOmni } from "./omni";
import { bookmarkDialog, clearData, folderName, nodeMenu, newFolder, pageOf, pageTitle, pageUrl, renderPage, type PageCtx, type PageKind } from "./pages";
import * as B from "./store";
import { aiPrefs, LANGS, setAiPrefs } from "./ai";
import { buildHelper, helperOpen, toggleHelper } from "./helper";
import { REPLACE_JS } from "./replace";
import { onTranslate, pageChanged, showOriginal, stopImages, tabClosed, translateImageAt, translateImages, translatePage, translateSelection, translating, translatingImages } from "./translate";

const tt = (k: string, p?: Record<string, string | number>) => t(k as I18nKey, p);

/** a tab as the Rust side tells it (`browser://tab`) */
interface TabInfo {
  id: number;
  url: string;
  title: string;
  favicon: string;
  loading: boolean;
  canBack: boolean;
  canForward: boolean;
  audible: boolean;
  muted: boolean;
  zoom: number;
  secure: "" | "secure" | "insecure" | "file" | "warned";
  private: boolean;
  fullscreen: boolean;
  opener: number | null;
  /** the page was given the camera or the microphone */
  media: boolean;
  /** asleep while out of sight */
  asleep: boolean;
  /** requests the blocker cut on this page */
  blocked: number;
}
interface Perm {
  req: number;
  origin: string;
  kind: string;
}
interface Tab extends TabInfo {
  pinned: boolean;
  /** the new-tab page shows in place of the page (a new tab, or Home) */
  home: boolean;
  cert: { url: string; host: string; error: number } | null;
  perms: Perm[];
  /** pop-ups the page tried to open by itself */
  popups: string[];
  /** what was typed in the address bar and not sent yet */
  typed: string | null;
  /** one of the browser's own pages shows in place of the page (History, Bookmarks, Settings) */
  page: PageKind | null;
  /** the group the tab is in (`Group.id`) */
  group: string | null;
}
/** Tabs kept together under a name and a colour; a group's tabs are always next to each other. */
interface Group {
  id: string;
  name: string;
  color: string;
  collapsed: boolean;
}
/** the colours a group can have (the names other browsers use, so imported groups keep theirs) */
export const GROUP_COLORS: Record<string, string> = {
  grey: "#8b949e",
  blue: "#4c8df6",
  red: "#f0605a",
  yellow: "#e8b931",
  green: "#3fb966",
  pink: "#f06fb4",
  purple: "#a371f7",
  cyan: "#2fc1d3",
  orange: "#f08a3c",
};
interface Download {
  id: number;
  url: string;
  path: string;
  name: string;
  received: number;
  total: number;
  state: "running" | "paused" | "done" | "cancelled" | "failed";
  reason: string;
  private: boolean;
  speed: number;
  at: number;
  was: number;
}

const ZOOM_KEY = "nv.browser.zoom";
const MAX_CLOSED = 25;

let root: HTMLElement | null = null;
let shown = false;
let tabs: Tab[] = [];
let groups: Group[] = [];
let active: number | null = null;
let full: "site" | "page" | null = null;
const early = new Map<number, TabInfo>();
// the tabs closed last, for Ctrl+Shift+T, kept over a restart (never private ones)
const CLOSED_KEY = "nv.browser.closed";
const closed: { url: string; title: string; pinned: boolean; at: number }[] = (() => {
  try {
    const v = JSON.parse(localStorage.getItem(CLOSED_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((c) => c && typeof c.url === "string").slice(-MAX_CLOSED) : [];
  } catch {
    return [];
  }
})();
const saveClosed = () => {
  try {
    localStorage.setItem(CLOSED_KEY, JSON.stringify(closed));
  } catch {}
};
window.addEventListener("nv:closed-clear", () => {
  closed.length = 0;
  saveClosed();
});
const downloads = new Map<number, Download>();
let picture: string | null = null;

let stripEl: HTMLElement;
let barEl: HTMLElement;
let backBtn: HTMLButtonElement;
let fwdBtn: HTMLButtonElement;
let reloadBtn: HTMLButtonElement;
let siteBtn: HTMLButtonElement;
let addrEl: HTMLInputElement;
let zoomBtn: HTMLButtonElement;
let popupBtn: HTMLButtonElement;
let dlBtn: HTMLButtonElement;
let findEl: HTMLElement;
let findInput: HTMLInputElement;
let findCount: HTMLElement;
let findCase = false;
let permEl: HTMLElement;
let pageEl: HTMLElement;
let ownEl: HTMLElement;
let picEl: HTMLImageElement;
let dlPanel: HTMLElement | null = null;
let starBtn: HTMLButtonElement;
let adBtn: HTMLButtonElement;
let vidBtn: HTMLButtonElement;
let extBar: HTMLElement;
let barBm: HTMLElement;
let trBtn: HTMLButtonElement;
let aiBtn: HTMLButtonElement;
/** when each tab went out of sight (tabs asleep after a while) */
const hiddenAt = new Map<number, number>();

export const browserActive = () => shown;
/** the tabs from last time are back (or a first tab is open): what comes from outside waits for it */
let markReady: () => void = () => {};
const ready = new Promise<void>((r) => (markReady = r));
const cur = () => tabs.find((x) => x.id === active) ?? null;
const byId = (id: number) => tabs.find((x) => x.id === id) ?? null;
const engine = B.engine;
const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
};

// ------------------------------------------------------------------ the page's place

/** a tab with something of ours in place of its page (the new-tab page, the certificate warning) */
const ownPage = (x: Tab | null) => !x || x.home || !!x.cert || !!x.page || !x.url;

/** which page shows: none while the tab is hidden, covered or on a page of ours */
function syncShown() {
  if (!isTauri()) return;
  const x = cur();
  const id = shown && !isCovered() && x && !ownPage(x) ? x.id : null;
  void invoke("browser_show", { id }).catch(() => {});
}
let boundsQueued = false;
function sendBounds() {
  if (boundsQueued) return;
  boundsQueued = true;
  requestAnimationFrame(() => {
    boundsQueued = false;
    if (!shown || !isTauri()) return;
    const r = pageEl.getBoundingClientRect();
    const k = devicePixelRatio || 1;
    void invoke("browser_bounds", { bounds: { x: Math.round(r.left * k), y: Math.round(r.top * k), w: Math.round(r.width * k), h: Math.round(r.height * k) } }).catch(() => {});
  });
}

coverTarget({
  capture: async () => {
    const x = cur();
    if (!shown || !x || ownPage(x)) return null;
    return invoke<string>("browser_capture", { id: x.id });
  },
  // a menu or a dialog can open before the Browser tab was ever opened: there is no picture element yet then
  hide: (pic) => {
    picture = pic;
    if (picEl) {
      picEl.src = pic ?? "";
      picEl.hidden = !pic || ownPage(cur());
    }
    syncShown();
  },
  show: () => {
    picture = null;
    if (picEl) {
      picEl.hidden = true;
      picEl.removeAttribute("src");
    }
    syncShown();
  },
});

// ------------------------------------------------------------------ tabs

function fromInfo(i: TabInfo): Tab {
  return { ...i, pinned: false, home: !i.url, cert: null, perms: [], popups: [], typed: null, page: null, group: null };
}

/** A new tab, after the shown one (or at the end); its page is made when it is first shown. */
async function newTab(url?: string, priv = false, activate = true, pinned = false): Promise<Tab | null> {
  if (!isTauri()) return null;
  let id: number;
  try {
    id = await invoke<number>("browser_new_tab", { url: url ?? null, private: priv });
  } catch (e) {
    toast(tt("br.failed", { e: String(e) }), "error");
    return null;
  }
  const info = early.get(id) ?? ({ id, url: url ?? "", title: "", favicon: "", loading: false, canBack: false, canForward: false, audible: false, muted: false, zoom: 1, secure: "", private: priv, fullscreen: false, opener: null, media: false, asleep: false, blocked: 0 } as TabInfo);
  early.delete(id);
  const tab = fromInfo(info);
  tab.pinned = pinned;
  const i = tabs.findIndex((x) => x.id === active);
  if (pinned) tabs.splice(tabs.filter((x) => x.pinned).length, 0, tab);
  else {
    // beside the shown tab, and in its group if it has one (a group's tabs stay together)
    const at = i < 0 ? tabs.length : Math.max(i + 1, tabs.filter((x) => x.pinned).length);
    tabs.splice(at, 0, tab);
    const before = tabs[at - 1];
    if (before?.group && (before.id === active || tabs[at + 1]?.group === before.group)) tab.group = before.group;
  }
  if (activate) show(tab.id);
  else render();
  saveSession();
  return tab;
}

function show(id: number) {
  if (!byId(id)) return;
  if (active !== id && full) leaveFull();
  if (active != null && active !== id) hiddenAt.set(active, Date.now());
  hiddenAt.delete(id);
  active = id;
  render();
  syncShown();
  const x = cur()!;
  if (ownPage(x) && !x.cert) focusNewTab();
  saveSession();
}

function closeTab(id: number) {
  const i = tabs.findIndex((x) => x.id === id);
  if (i < 0) return;
  const x = tabs[i];
  hiddenAt.delete(id);
  recorded.delete(id);
  tabClosed(id);
  if (!x.private && x.url && !x.page) {
    closed.push({ url: x.url, title: x.title, pinned: x.pinned, at: i });
    if (closed.length > MAX_CLOSED) closed.shift();
    saveClosed();
  }
  tabs.splice(i, 1);
  dropEmptyGroups();
  void invoke("browser_close_tab", { id }).catch(() => {});
  if (active === id) {
    // the tab that opened this one, else the one to its right, else to its left
    const next = (x.opener != null && byId(x.opener)) || tabs[i] || tabs[i - 1] || null;
    active = null;
    if (next) show(next.id);
    else void newTab();
  } else render();
  saveSession();
}

function reopen() {
  const c = closed.pop();
  saveClosed();
  if (c) void newTab(c.url, false, true, c.pinned);
}

function move(id: number, to: number) {
  const i = tabs.findIndex((x) => x.id === id);
  if (i < 0) return;
  const [x] = tabs.splice(i, 1);
  const pins = tabs.filter((y) => y.pinned).length;
  // pinned tabs stay together at the start
  const at = Math.max(0, Math.min(tabs.length, x.pinned ? Math.min(to, pins) : Math.max(to, pins)));
  tabs.splice(at, 0, x);
  // dropped inside a group it joins it; dropped away from its own group it leaves it
  const l = tabs[at - 1]?.group ?? null;
  const r = tabs[at + 1]?.group ?? null;
  if (x.pinned) x.group = null;
  else if (l && l === r) x.group = l;
  else if (x.group && l !== x.group && r !== x.group) x.group = null;
  tidyGroups();
  render();
  saveSession();
}

function togglePin(x: Tab) {
  x.pinned = !x.pinned;
  if (x.pinned) x.group = null;
  move(x.id, x.pinned ? tabs.filter((y) => y.pinned && y !== x).length : tabs.length);
}

// ------------------------------------------------------------------ groups

const groupOf = (x: Tab | null) => (x?.group ? (groups.find((g) => g.id === x.group) ?? null) : null);
const inGroup = (g: Group) => tabs.filter((x) => x.group === g.id);

/** A group's tabs next to each other, where its first tab is; groups with no tabs go. */
function tidyGroups() {
  const out: Tab[] = [];
  const placed = new Set<string>();
  for (const x of tabs) {
    if (!x.group) out.push(x);
    else if (!placed.has(x.group)) {
      placed.add(x.group);
      out.push(...tabs.filter((y) => y.group === x.group));
    }
  }
  tabs = out;
  dropEmptyGroups();
}
function dropEmptyGroups() {
  groups = groups.filter((g) => tabs.some((x) => x.group === g.id));
}
function newGroup(list: Tab[], name = "", color?: string): Group {
  const used = new Set(groups.map((g) => g.color));
  const free = Object.keys(GROUP_COLORS).filter((c) => !used.has(c));
  const g: Group = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name, color: color && GROUP_COLORS[color] ? color : (free[0] ?? "grey"), collapsed: false };
  groups.push(g);
  for (const x of list) {
    x.pinned = false;
    x.group = g.id;
  }
  tidyGroups();
  render();
  saveSession();
  return g;
}
function addToGroup(x: Tab, g: Group) {
  x.pinned = false;
  x.group = null;
  const i = tabs.indexOf(x);
  tabs.splice(i, 1);
  const last = tabs.map((y) => y.group).lastIndexOf(g.id);
  tabs.splice(last + 1, 0, x);
  x.group = g.id;
  if (g.collapsed && x.id === active) g.collapsed = false;
  tidyGroups();
  render();
  saveSession();
}
function ungroup(list: Tab[]) {
  for (const x of list) x.group = null;
  dropEmptyGroups();
  render();
  saveSession();
}
function collapse(g: Group, on = !g.collapsed) {
  g.collapsed = on;
  // the shown tab never hides: the next tab outside the group shows instead
  const x = cur();
  if (on && x?.group === g.id) {
    const i = tabs.indexOf(x);
    const next = tabs.slice(i).find((y) => y.group !== g.id) ?? [...tabs.slice(0, i)].reverse().find((y) => y.group !== g.id);
    if (next) show(next.id);
    else void newTab();
  }
  render();
  saveSession();
}
async function renameGroup(g: Group) {
  const name = await askName(tt("br.grp.rename"), g.name, tt("br.grp.ok"), tt("br.cancel"));
  if (name == null) return;
  g.name = name;
  render();
  saveSession();
}
function groupMenu(g: Group, e: MouseEvent) {
  const list = inGroup(g);
  showMenu(e.clientX, e.clientY, [
    { label: tt("br.grp.rename"), run: () => void renameGroup(g) },
    { swatches: Object.entries(GROUP_COLORS).map(([c, hex]) => ({ color: hex, on: g.color === c, run: () => ((g.color = c), render(), saveSession()) })) },
    { sep: true },
    { label: tt("br.grp.newTab"), run: () => void newTab(undefined, false, true).then((x) => x && addToGroup(x, g)) },
    { label: g.collapsed ? tt("br.grp.expand") : tt("br.grp.collapse"), run: () => collapse(g) },
    { label: tt("br.grp.ungroup"), run: () => ungroup(list) },
    { sep: true },
    { label: tt("br.grp.close"), run: () => list.forEach((x) => closeTab(x.id)) },
  ]);
}
function groupEl(g: Group): HTMLElement {
  const n = inGroup(g).length;
  return h(
    "button",
    {
      class: `br-grp${g.collapsed ? " collapsed" : ""}${g.name ? "" : " dot"}`,
      style: `--gc: ${GROUP_COLORS[g.color] ?? GROUP_COLORS.grey}`,
      title: `${g.name || tt("br.grp.unnamed")} · ${tt("br.grp.count", { n })}`,
      "aria-expanded": !g.collapsed,
      onclick: () => collapse(g),
      oncontextmenu: (e: MouseEvent) => (e.preventDefault(), groupMenu(g, e)),
    },
    g.name ? h("span", { class: "br-grp-t" }, g.name) : null,
    g.collapsed ? h("span", { class: "br-grp-n" }, String(n)) : null,
  );
}

function mute(x: Tab) {
  void invoke("browser_mute", { id: x.id, on: !x.muted }).catch(() => {});
}

/** go to what was typed: an address, a path or a search */
async function go(input: string, inNew = false) {
  const text = input.trim();
  if (!text) return;
  const kind = pageOf(text);
  if (kind) return void openPage(kind, inNew ? "new" : "here");
  let url: string;
  try {
    url = await invoke<string>("browser_resolve", { input: text, engine: engine() });
  } catch (e) {
    return void toast(String(e), "error");
  }
  const x = cur();
  if (inNew || !x) return void newTab(url, x?.private ?? false);
  navigate(x, url);
}
function navigate(x: Tab, url: string) {
  x.home = false;
  x.page = null;
  x.cert = null;
  x.typed = null;
  x.url = url;
  x.loading = true;
  void invoke("browser_navigate", { id: x.id, url }).catch((e) => toast(tt("br.failed", { e: String(e) }), "error"));
  render();
  syncShown();
  if (x.id === active && !isCovered()) void invoke("browser_focus", { id: x.id }).catch(() => {});
  saveSession();
}

// ------------------------------------------------------------------ what the pages say

let listening = false;
async function listenAll() {
  if (listening || !isTauri()) return;
  listening = true;
  onAdState(render);
  void startAdblock();
  await listen<TabInfo>("browser://tab", (e) => onTab(e.payload));
  await listen<Omit<Download, "speed" | "at" | "was">>("browser://download", (e) => onDownload(e.payload));
  await listen<{ id: number; key: string }>("browser://key", (e) => {
    if (e.payload.id === active) doKey(e.payload.key);
  });
  await listen<Perm & { id: number }>("browser://permission", (e) => {
    const x = byId(e.payload.id);
    if (!x) return void invoke("browser_permission", { req: e.payload.req, allow: false, remember: false }).catch(() => {});
    x.perms.push({ req: e.payload.req, origin: e.payload.origin, kind: e.payload.kind });
    render();
  });
  await listen<{ id: number; on: boolean }>("browser://fullscreen", (e) => {
    if (e.payload.id !== active) return;
    if (e.payload.on) enterFull("site");
    else if (full === "site") leaveFull();
  });
  await listen<{ id: number }>("browser://close", (e) => closeTab(e.payload.id));
  await listen<{ id: number; url: string }>("browser://popup", (e) => {
    const x = byId(e.payload.id);
    if (!x) return;
    if (!x.popups.includes(e.payload.url)) x.popups.push(e.payload.url);
    render();
  });
  await listen<{ id: number; url: string; host: string; error: number }>("browser://cert", (e) => {
    const x = byId(e.payload.id);
    if (!x) return;
    x.cert = { url: e.payload.url, host: e.payload.host, error: e.payload.error };
    x.loading = false;
    render();
    syncShown();
  });
  await listen<{ id: number; count: number; index: number; error?: string }>("browser://find", (e) => {
    if (e.payload.id !== active) return;
    if (e.payload.error) {
      findCount.textContent = tt("br.findFailed");
      return;
    }
    const n = e.payload.count;
    findCount.textContent = !findInput.value ? "" : n <= 0 ? tt("br.findNone") : tt("br.findN", { i: Math.min(n, Math.max(1, e.payload.index + 1)), n });
  });
  await listen<{ id: number; error: string }>("browser://failed", (e) => toast(tt("br.failed", { e: e.payload.error }), "error"));
  await listen<{ id: number; action: string; url: string; x: number; y: number }>("browser://menu", (e) => {
    const x = byId(e.payload.id);
    if (!x) return;
    const { action, url } = e.payload;
    if (action === "translateSel") void translateSelection(url);
    else if (action === "translateImage") void translateImageAt(x.id, x.url, e.payload.x, e.payload.y);
    else if (action === "translatePage") startTranslate(x);
    else if (action === "paintImage") void paintImage(url, x.url);
    else if (action === "grabLink" || action === "grabPage") grabVideo(url);
    else if (action === "shotEdit") void shotToEdit(x, true);
  });
}

function onTab(i: TabInfo) {
  let x = byId(i.id);
  if (!x) {
    // a window a page opened after a click: a tab after its opener
    if (i.opener != null && byId(i.opener)) {
      x = fromInfo(i);
      const at = tabs.findIndex((y) => y.id === i.opener);
      tabs.splice(at + 1, 0, x);
      show(x.id);
      return;
    }
    early.set(i.id, i);
    return;
  }
  const was = hostOf(x.url);
  const wasUrl = x.url;
  const wasZoom = x.zoom;
  const wasOwn = ownPage(x);
  const wasLoading = x.loading;
  const { pinned, home, cert, perms, popups, typed, page } = x;
  // the new-tab page stays until the tab goes somewhere
  Object.assign(x, i, { pinned, home: home && (i.url === "" || i.url === wasUrl), cert, perms, popups, typed, page: page && (i.url === "" || i.url === wasUrl) ? page : null });
  record(x);
  // the zoom is kept by site: a new site gets its own; a change on the same site is remembered
  const host = hostOf(i.url);
  if (host && host !== was) {
    const z = zooms()[host] ?? 1;
    if (Math.abs(z - i.zoom) > 0.001) void invoke("browser_zoom", { id: i.id, factor: z }).catch(() => {});
    x.perms = x.perms.filter((p) => hostOf(p.origin) === host);
    x.popups = [];
  } else if (host && Math.abs(wasZoom - i.zoom) > 0.001 && !i.private) {
    const m = zooms();
    if (Math.abs(i.zoom - 1) < 0.001) delete m[host];
    else m[host] = i.zoom;
    try {
      localStorage.setItem(ZOOM_KEY, JSON.stringify(m));
    } catch {}
  }
  if (i.url !== wasUrl) pageChanged(i.id, i.url);
  // a site set to be translated always: as soon as its page has loaded
  if (wasLoading && !i.loading && !i.private && host && aiPrefs().auto.includes(host) && !translating(i.id)) void translatePage(i.id, i.url, () => byId(i.id)?.title ?? "");
  // …and one whose pictures are
  if (wasLoading && !i.loading && !i.private && host && aiPrefs().autoPics.includes(host) && !translatingImages(i.id)) void translateImages(i.id, i.url);
  render();
  if (ownPage(x) !== wasOwn) syncShown();
  if (!i.loading) saveSession();
}

// ------------------------------------------------------------------ translating and the helper

function startTranslate(x: Tab) {
  void translatePage(x.id, x.url, () => byId(x.id)?.title ?? "");
}
function trMenu(e: MouseEvent) {
  const x = cur();
  if (!x || ownPage(x)) return;
  const p = aiPrefs();
  const host = hostOf(x.url);
  const on = translating(x.id);
  const pics = translatingImages(x.id);
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  showMenu(r.left, r.bottom + 2, [
    on ? { label: tt("br.tr.original"), run: () => void showOriginal(x.id) } : { label: tt("br.tr.page"), run: () => startTranslate(x) },
    pics ? { label: tt("br.tr.picsStop"), run: () => stopImages(x.id) } : { label: tt("br.tr.pics"), run: () => void translateImages(x.id, x.url) },
    {
      label: tt("br.tr.always", { host }),
      checked: p.auto.includes(host),
      disabled: !host || x.private,
      run: () => {
        const auto = p.auto.includes(host) ? p.auto.filter((h) => h !== host) : [...p.auto, host];
        setAiPrefs({ auto });
        if (auto.includes(host) && !translating(x.id)) startTranslate(x);
      },
    },
    {
      label: tt("br.tr.alwaysPics", { host }),
      checked: p.autoPics.includes(host),
      disabled: !host || x.private,
      run: () => {
        const autoPics = p.autoPics.includes(host) ? p.autoPics.filter((h) => h !== host) : [...p.autoPics, host];
        setAiPrefs({ autoPics });
        if (autoPics.includes(host) && !translatingImages(x.id)) void translateImages(x.id, x.url);
      },
    },
    { sep: true },
    { label: tt("br.tr.to"), sub: () => LANGS.map(([code, name]) => ({ label: name, checked: p.to === code, run: () => setAiPrefs({ to: code }) })) },
    {
      label: tt("br.tr.engine"),
      sub: () => [
        { label: tt("br.tr.engine.google"), checked: p.engine === "google", run: () => setAiPrefs({ engine: "google" }) },
        { label: tt("br.tr.engine.llm"), checked: p.engine === "llm", run: () => setAiPrefs({ engine: "llm" }) },
        { label: tt("br.tr.engine.ms"), checked: p.engine === "ms", disabled: !p.msKey, run: () => setAiPrefs({ engine: "ms" }) },
      ],
    },
    { label: tt("br.tr.settings"), run: () => openPage("settings", "new") },
  ]);
}
function renderTr(x: Tab | null) {
  const page = !!x && !ownPage(x);
  trBtn.hidden = !page;
  const busy = !!x && (translating(x.id) || translatingImages(x.id));
  trBtn.classList.toggle("on", busy);
  trBtn.title = busy ? tt("br.tr.onTip") : tt("br.tr.tip");
  aiBtn.classList.toggle("on", helperOpen());
}
/** a page that finished loading goes into the history (not a private tab's) */
const recorded = new Map<number, string>();
function record(x: Tab) {
  if (x.loading || x.private || !x.url || x.page || x.cert) return;
  const key = `${x.url}\n${x.title}`;
  if (recorded.get(x.id) === key) return;
  recorded.set(x.id, key);
  void invoke("browser_history_add", { url: x.url, title: x.title }).catch(() => {});
}
function zooms(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(ZOOM_KEY) ?? "{}");
  } catch {
    return {};
  }
}

// ------------------------------------------------------------------ the session

let saveTimer = 0;
function saveSession() {
  if (!isTauri()) return;
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    // private tabs are never written down
    const kept = tabs.filter((x) => !x.private && (x.page || (x.url && !x.home)));
    const json = JSON.stringify({
      v: 2,
      active: kept.findIndex((x) => x.id === active),
      tabs: kept.map((x) => ({ url: x.page ? pageUrl(x.page) : x.url, title: x.page ? "" : x.title, pinned: x.pinned, group: x.group ?? undefined })),
      groups: groups.filter((g) => kept.some((x) => x.group === g.id)),
    });
    void invoke("browser_session_save", { json }).catch(() => {});
  }, 600);
}
async function restore() {
  let s: { active?: number; tabs?: { url: string; title?: string; pinned?: boolean; group?: string }[]; groups?: Group[] } = {};
  try {
    const raw = await invoke<string>("browser_session_load");
    s = raw ? JSON.parse(raw) : {};
  } catch {
    s = {};
  }
  const p = B.prefs();
  // the settings say what opens at start: the tabs as they were (pinned ones always), a new tab, or the home page
  const list = (Array.isArray(s.tabs) ? s.tabs.filter((x) => x && typeof x.url === "string" && x.url) : []).filter((x) => p.startup === "restore" || x.pinned);
  if (p.startup !== "restore") s.active = -1;
  let first: number | null = null;
  const known = new Map((Array.isArray(s.groups) ? s.groups : []).filter((g) => g && typeof g.id === "string").map((g) => [g.id, g]));
  for (const [i, x] of list.entries()) {
    const kind = pageOf(x.url);
    const tab = await newTab(kind ? undefined : x.url, false, false, !!x.pinned);
    if (tab) {
      tab.title = x.title ?? "";
      tab.home = false;
      tab.page = kind;
      const g = x.group && !x.pinned ? known.get(x.group) : undefined;
      tab.group = g ? g.id : null;
      if (g && !groups.includes(g)) groups.push({ id: g.id, name: String(g.name ?? ""), color: GROUP_COLORS[g.color] ? g.color : "grey", collapsed: !!g.collapsed });
      // only the shown tab loads now; the others when first shown
      if (i === (s.active ?? 0)) first = tab.id;
    }
  }
  tidyGroups();
  if (p.startup === "home" && p.home) await newTab(p.home);
  else if (p.startup !== "restore" || !tabs.length) await newTab();
  else {
    const f = byId(first ?? tabs[0].id) ?? tabs[0];
    const g = groupOf(f);
    if (g) g.collapsed = false;
    show(f.id);
  }
}

// ------------------------------------------------------------------ full screen

function enterFull(kind: "site" | "page") {
  full = kind;
  document.body.classList.add("br-full");
  void invoke("browser_fullscreen", { on: true }).catch(() => {});
  sendBounds();
  setTimeout(sendBounds, 250);
}
function leaveFull() {
  if (!full) return;
  full = null;
  document.body.classList.remove("br-full");
  void invoke("browser_fullscreen", { on: false }).catch(() => {});
  sendBounds();
  setTimeout(sendBounds, 250);
}

// ------------------------------------------------------------------ keys

/** a key pressed in the app's page while the Browser tab shows (the page's own come as `browser://key`) */
export function browserKey(e: KeyboardEvent) {
  const typing = isTyping(e);
  const c = e.ctrlKey || e.metaKey;
  // letters and digits by the key itself, not the layout's character (Ctrl+Shift+T is "Е" in a Russian layout)
  const k = /^Key[A-Z]$/.test(e.code) ? e.code.slice(3).toLowerCase() : /^Digit[0-9]$/.test(e.code) ? e.code.slice(5) : e.key;
  let name: string | null = null;
  if (c && !e.shiftKey && !e.altKey) {
    const m: Record<string, string> = { t: "newTab", w: "closeTab", l: "address", r: "reload", f: "find", d: "bookmark", h: "history", j: "downloads", p: "print", "=": "zoomIn", "+": "zoomIn", "-": "zoomOut", "0": "zoomReset", "9": "lastTab", Tab: "nextTab", PageDown: "nextTab", PageUp: "prevTab", F4: "closeTab", F5: "hardReload" };
    name = m[k.length === 1 ? k.toLowerCase() : k] ?? (/^[1-8]$/.test(k) ? `tab${k}` : null);
    if (!name && e.code === "KeyV" && !typing) {
      e.preventDefault();
      void navigator.clipboard.readText().then(pasteLink, () => {});
      return;
    }
  } else if (c && e.shiftKey && !e.altKey) {
    const m: Record<string, string> = { n: "newPrivate", t: "reopen", Tab: "prevTab", b: "bookmarksBar", o: "bookmarks", i: "devtools", r: "hardReload", Delete: "clearData", "+": "zoomIn", "_": "zoomOut" };
    name = m[k.length === 1 ? k.toLowerCase() : k] ?? null;
  } else if (e.altKey && !c) {
    name = k === "ArrowLeft" && !typing ? "back" : k === "ArrowRight" && !typing ? "forward" : k.toLowerCase() === "d" ? "address" : null;
  } else if (!c && !e.altKey) {
    name = k === "F5" ? (e.shiftKey ? "hardReload" : "reload") : k === "F6" ? "address" : k === "F11" ? "fullscreen" : k === "F12" ? "devtools" : k === "F3" ? (e.shiftKey ? "findPrev" : "findNext") : k === "Escape" && !typing ? "escape" : null;
  }
  if (!name) return;
  e.preventDefault();
  e.stopPropagation();
  doKey(name);
}

function doKey(name: string) {
  const x = cur();
  const tabAt = (n: number) => tabs[n] && show(tabs[n].id);
  const i = tabs.findIndex((y) => y.id === active);
  switch (name) {
    case "newTab":
      return void newTab();
    case "newPrivate":
      return void newTab(undefined, true);
    case "closeTab":
      return x && closeTab(x.id);
    case "reopen":
      return reopen();
    case "nextTab":
      return tabs.length && tabAt((i + 1) % tabs.length);
    case "prevTab":
      return tabs.length && tabAt((i - 1 + tabs.length) % tabs.length);
    case "lastTab":
      return tabAt(tabs.length - 1);
    case "address":
      return focusAddress();
    case "reload":
    case "hardReload":
      return x && !ownPage(x) && void invoke("browser_reload", { id: x.id, hard: name === "hardReload" }).catch(() => {});
    case "back":
      return goBack();
    case "forward":
      return x && x.canForward && void invoke("browser_forward", { id: x.id }).catch(() => {});
    case "escape":
      if (full) return leaveFull();
      if (!findEl.hidden) return closeFind();
      return x && x.loading && void invoke("browser_stop", { id: x.id }).catch(() => {});
    case "find":
      return openFind();
    case "findNext":
    case "findPrev":
      if (findEl.hidden) return openFind();
      return findStep(name === "findNext" ? 1 : -1);
    case "downloads":
      return toggleDownloads();
    case "print":
      return x && !ownPage(x) && void invoke("browser_print", { id: x.id }).catch(() => {});
    case "zoomIn":
    case "zoomOut":
    case "zoomReset":
      return x && zoom(x, name === "zoomIn" ? 1 : name === "zoomOut" ? -1 : 0);
    case "fullscreen":
      return full ? leaveFull() : enterFull("page");
    case "devtools":
      return x && !ownPage(x) && void invoke("browser_devtools", { id: x.id }).catch(() => {});
    case "bookmark":
      return x && !ownPage(x) && !x.private && bookmarkDialog(x.url, x.title);
    case "history":
      return openPage("history", "new");
    case "bookmarks":
      return openPage("bookmarks", "new");
    case "bookmarksBar":
      return toggleBar();
    case "clearData":
      return clearData(pageCtx);
  }
  if (/^tab[1-8]$/.test(name)) tabAt(Number(name.slice(3)) - 1);
}

const STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];
function zoom(x: Tab, dir: number) {
  let z = 1;
  if (dir > 0) z = STEPS.find((s) => s > x.zoom + 0.001) ?? 5;
  else if (dir < 0) z = [...STEPS].reverse().find((s) => s < x.zoom - 0.001) ?? 0.25;
  void invoke("browser_zoom", { id: x.id, factor: z }).catch(() => {});
}

function goBack() {
  const x = cur();
  if (!x) return;
  // from the new-tab page shown by Home, back to the page it covered
  if (x.home && x.url) {
    x.home = false;
    render();
    return syncShown();
  }
  if (x.canBack) void invoke("browser_back", { id: x.id }).catch(() => {});
}

function pasteLink(text: string) {
  const s = text.trim();
  if (!s || /\s/.test(s) || s.length > 4000) return;
  if (/^(https?:\/\/|[\w-]+(\.[\w-]+)+(\/|$))/i.test(s)) void go(s, true);
}

/** Files and folders dropped on the tab: each opens in a new tab. */
export function browserDrop(paths: string[]) {
  for (const p of paths.slice(0, 20)) void go(p, true);
}

// ------------------------------------------------------------------ find on the page

function openFind() {
  const x = cur();
  if (!x || ownPage(x)) return;
  findEl.hidden = false;
  sendBounds();
  findInput.focus();
  findInput.select();
  if (findInput.value) runFind();
}
function closeFind() {
  findEl.hidden = true;
  findCount.textContent = "";
  const x = cur();
  if (x) void invoke("browser_find", { id: x.id, text: "", case: false, step: 0 }).catch(() => {});
  sendBounds();
  if (x && !ownPage(x)) void invoke("browser_focus", { id: x.id }).catch(() => {});
}
function runFind() {
  const x = cur();
  if (!x) return;
  if (!findInput.value) findCount.textContent = "";
  void invoke("browser_find", { id: x.id, text: findInput.value, case: findCase, step: 0 }).catch(() => {});
}
function findStep(step: number) {
  const x = cur();
  if (x && findInput.value) void invoke("browser_find", { id: x.id, text: findInput.value, case: findCase, step }).catch(() => {});
}

// ------------------------------------------------------------------ downloads

function onDownload(d: Omit<Download, "speed" | "at" | "was">) {
  const old = downloads.get(d.id);
  const now = performance.now();
  const dl: Download = { ...d, speed: old?.speed ?? 0, at: old?.at ?? now, was: old?.was ?? d.received };
  if (now - dl.at > 900) {
    dl.speed = ((d.received - dl.was) * 1000) / (now - dl.at);
    dl.at = now;
    dl.was = d.received;
  }
  downloads.set(d.id, dl);
  if (!old) toast(tt("br.dl.started", { name: d.name }), "info", { label: tt("br.dl.title"), run: () => openDownloads() });
  else if (old.state !== "done" && d.state === "done") toast(tt("br.dl.finished", { name: d.name }), "info", { label: tt("br.dl.open"), run: () => void api.openPath(d.path).catch((e) => toast(String(e), "error")) });
  else if (old.state !== "failed" && d.state === "failed") toast(tt("br.dl.failed", { why: d.reason || "?" }) + ` — ${d.name}`, "error");
  renderDownloads();
  renderDlButton();
}
const running = () => [...downloads.values()].filter((d) => d.state === "running" || d.state === "paused");

function size(n: number) {
  if (n < 0) return "?";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 && i ? v.toFixed(1) : Math.round(v)} ${u[i]}`;
}

function renderDlButton() {
  if (!dlBtn) return;
  const r = running();
  const total = r.reduce((a, d) => a + Math.max(0, d.total), 0);
  const got = r.reduce((a, d) => a + d.received, 0);
  const p = r.length && total > 0 ? Math.min(1, got / total) : r.length ? 0.15 : 0;
  dlBtn.hidden = !downloads.size;
  dlBtn.classList.toggle("busy", r.length > 0);
  dlBtn.style.setProperty("--p", `${Math.round(p * 360)}deg`);
}

function toggleDownloads() {
  if (dlPanel) closeDownloads();
  else openDownloads();
}
function openDownloads() {
  if (dlPanel || !root) return;
  dlPanel = h("div", { class: "br-dl", role: "dialog", "aria-label": tt("br.dl.title") });
  root.append(dlPanel);
  coverBrowser();
  renderDownloads();
  setTimeout(() => document.addEventListener("pointerdown", outsideDl, true));
}
function closeDownloads() {
  if (!dlPanel) return;
  dlPanel.remove();
  dlPanel = null;
  document.removeEventListener("pointerdown", outsideDl, true);
  uncoverBrowser();
}
function outsideDl(e: PointerEvent) {
  const el = e.target as HTMLElement;
  if (dlPanel && !dlPanel.contains(el) && !dlBtn.contains(el)) closeDownloads();
}
function renderDownloads() {
  if (!dlPanel) return;
  const list = [...downloads.values()].reverse();
  const act = (ic: IconName, label: string, run: () => void) => iconButton(ic, label, (e) => (e.stopPropagation(), run()));
  const dlAct = (d: Download, a: string) => void invoke("browser_download", { id: d.id, act: a }).catch((e) => toast(String(e), "error"));
  dlPanel.replaceChildren(
    h("div", { class: "br-dl-head" }, h("b", {}, tt("br.dl.title")), h("span", { class: "grow" }), list.some((d) => d.state !== "running" && d.state !== "paused") ? h("button", { class: "btn btn-sm", onclick: () => (clearDownloads(), renderDownloads()) }, tt("br.dl.clear")) : null),
    list.length
      ? h(
          "div",
          { class: "br-dl-list" },
          ...list.map((d) => {
            const p = d.total > 0 ? Math.min(100, (d.received / d.total) * 100) : 0;
            const state =
              d.state === "running"
                ? `${size(d.received)} / ${d.total > 0 ? size(d.total) : "?"}${d.speed > 0 ? ` · ${tt("br.dl.speed", { s: size(d.speed) })}` : ""}`
                : d.state === "paused"
                  ? `${tt("br.dl.paused")} · ${size(d.received)} / ${d.total > 0 ? size(d.total) : "?"}`
                  : d.state === "done"
                    ? size(d.received)
                    : d.state === "cancelled"
                      ? tt("br.dl.cancelled")
                      : tt("br.dl.failed", { why: d.reason || "?" });
            return h(
              "div",
              { class: `br-dl-row s-${d.state}`, title: d.path || d.url, ondblclick: () => d.state === "done" && void api.openPath(d.path).catch((e) => toast(String(e), "error")) },
              icon(d.state === "failed" ? "warn" : "download", 16),
              h(
                "div",
                { class: "br-dl-info" },
                h("div", { class: "br-dl-name" }, d.name),
                h("div", { class: "br-dl-state" }, state),
                d.state === "running" || d.state === "paused" ? h("div", { class: "br-dl-bar" }, h("i", { style: `width:${d.total > 0 ? p : 30}%` })) : null,
              ),
              d.state === "running" ? act("pause", tt("br.dl.pause"), () => dlAct(d, "pause")) : null,
              d.state === "paused" ? act("play", tt("br.dl.resume"), () => dlAct(d, "resume")) : null,
              d.state === "running" || d.state === "paused" ? act("x", tt("br.dl.cancel"), () => dlAct(d, "cancel")) : null,
              d.state === "done" ? act("open", tt("br.dl.open"), () => void api.openPath(d.path).catch((e) => toast(String(e), "error"))) : null,
              d.state === "done" ? act("folder", tt("br.dl.show"), () => void api.reveal(d.path).catch((e) => toast(String(e), "error"))) : null,
            );
          }),
        )
      : h("div", { class: "br-dl-empty" }, tt("br.dl.empty")),
  );
}
function clearDownloads() {
  for (const [id, d] of downloads) if (d.state !== "running" && d.state !== "paused") downloads.delete(id);
  renderDlButton();
}

/** Closing the window while files are downloading: asks first; the unfinished files are deleted (browser/win.rs). */
/** downloads running or paused (an update waits for them, src/update.ts) */
export const browserBusy = () => running().length;

export function browserConfirmClose(): Promise<boolean> {
  const n = running().length;
  if (!n) return Promise.resolve(true);
  return new Promise((done) => {
    let yes = false;
    const dl = dialog(
      tt("br.closeT"),
      h("p", { class: "cv-closep" }, tt("br.closeD", { n })),
      [h("button", { class: "btn", onclick: () => dl.close() }, tt("br.closeWait")), h("button", { class: "btn primary", onclick: () => ((yes = true), dl.close()) }, tt("br.closeStop"))],
      () => done(yes),
    );
  });
}

// ------------------------------------------------------------------ menus

function tabMenu(x: Tab, e: MouseEvent) {
  const i = tabs.indexOf(x);
  const items: MenuItem[] = [
    { label: tt("br.newTab"), shortcut: "Ctrl+T", run: () => void newTab() },
    { sep: true },
    { label: x.pinned ? tt("br.unpin") : tt("br.pin"), run: () => togglePin(x) },
    groups.length
      ? {
          label: tt("br.grp.addTo"),
          sub: () => [
            { label: tt("br.grp.new"), run: () => void newGroupAsk([x]) },
            { sep: true },
            ...groups.map((g) => ({ label: g.name || tt("br.grp.unnamed"), checked: x.group === g.id, disabled: x.group === g.id, run: () => addToGroup(x, g) })),
          ],
        }
      : { label: tt("br.grp.new"), run: () => void newGroupAsk([x]) },
    ...(x.group ? [{ label: tt("br.grp.remove"), run: () => ungroup([x]) }] : []),
    { label: tt("br.duplicate"), disabled: !x.url || x.home, run: () => void newTab(x.url, x.private) },
    { label: x.muted ? tt("br.unmute") : tt("br.mute"), run: () => mute(x) },
    { sep: true },
    { label: tt("br.close"), shortcut: "Ctrl+W", run: () => closeTab(x.id) },
    { label: tt("br.closeOthers"), disabled: tabs.length < 2, run: () => tabs.filter((y) => y !== x && !y.pinned).forEach((y) => closeTab(y.id)) },
    { label: tt("br.closeRight"), disabled: i >= tabs.length - 1, run: () => tabs.slice(i + 1).forEach((y) => closeTab(y.id)) },
    { label: tt("br.reopen"), shortcut: "Ctrl+Shift+T", disabled: !closed.length, run: reopen },
  ];
  showMenu(e.clientX, e.clientY, items);
}

interface InTab {
  url: string;
  title: string;
  pinned: boolean;
  group: [string, string] | null;
}
/** Opens the tabs open in another browser on this computer (each loads when first shown), groups and all. */
async function importTabs() {
  let sources: { name: string; path: string }[] = [];
  try {
    sources = await invoke("browser_tabs_sources");
  } catch {}
  const bring = async (path: string, name: string) => {
    d.close();
    let list: InTab[];
    try {
      list = await invoke<InTab[]>("browser_tabs_import", { path });
    } catch (e) {
      return void toast(String(e) === "busy" ? tt("br.tabsIn.busy", { name }) : tt("br.tabsIn.failed", { e: String(e) }), "error");
    }
    const open = new Set(tabs.map((x) => x.url));
    const fresh = list.filter((x) => !open.has(x.url));
    if (!fresh.length) return void toast(list.length ? tt("br.tabsIn.already") : tt("br.tabsIn.none", { name }));
    const made = new Map<string, Group>();
    for (const x of fresh) {
      const tab = await newTab(x.url, false, false, x.pinned);
      if (!tab) continue;
      tab.title = x.title;
      tab.home = false;
      if (x.group && !x.pinned) {
        const key = x.group.join("\n");
        let g = made.get(key);
        if (!g) {
          g = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name: x.group[0], color: GROUP_COLORS[x.group[1]] ? x.group[1] : "grey", collapsed: true };
          groups.push(g);
          made.set(key, g);
        }
        tab.group = g.id;
        // at the end, so the group's tabs come together
        tabs.splice(tabs.indexOf(tab), 1);
        tabs.push(tab);
      }
    }
    tidyGroups();
    render();
    saveSession();
    toast(tt("br.tabsIn.done", { n: fresh.length, name }));
  };
  const d = dialog(
    tt("br.tabsIn.title"),
    h(
      "div",
      { class: "form" },
      h("p", {}, sources.length ? tt("br.tabsIn.from") : tt("br.tabsIn.nothing")),
      ...sources.map((s) => h("button", { class: "btn brp-src", title: s.path, onclick: () => void bring(s.path, s.name) }, icon("globe", 15), s.name)),
    ),
    [h("button", { class: "btn", onclick: () => d.close() }, tt("br.cancel"))],
  );
}

async function newGroupAsk(list: Tab[]) {
  const g = newGroup(list);
  await renameGroup(g);
}

function mainMenu(e: MouseEvent) {
  const x = cur();
  const page = !!x && !ownPage(x);
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  const z = Math.round((x?.zoom ?? 1) * 100);
  showMenu(r.right - 240, r.bottom + 2, [
    { label: tt("br.newTab"), shortcut: "Ctrl+T", run: () => void newTab() },
    { label: tt("br.newPrivate"), shortcut: "Ctrl+Shift+N", run: () => void newTab(undefined, true) },
    { label: tt("br.reopen"), shortcut: "Ctrl+Shift+T", disabled: !closed.length, run: reopen },
    { label: tt("br.tabsIn.open"), run: () => void importTabs() },
    { sep: true },
    { label: tt("br.zoomIn"), shortcut: "Ctrl++", disabled: !page, run: () => x && zoom(x, 1) },
    { label: tt("br.zoomOut"), shortcut: "Ctrl+-", disabled: !page, run: () => x && zoom(x, -1) },
    { label: tt("br.zoomTo", { p: z }), shortcut: "Ctrl+0", disabled: !page || z === 100, run: () => x && zoom(x, 0) },
    { label: tt("br.fullscreen"), shortcut: "F11", run: () => (full ? leaveFull() : enterFull("page")) },
    { sep: true },
    { label: tt("br.find"), shortcut: "Ctrl+F", disabled: !page, run: openFind },
    { label: tt("br.print"), shortcut: "Ctrl+P", disabled: !page, run: () => x && void invoke("browser_print", { id: x.id }).catch(() => {}) },
    { label: tt("br.pdf"), disabled: !page, run: () => x && void savePdf(x) },
    {
      label: tt("br.shot"),
      disabled: !page,
      sub: () => [
        { label: tt("br.shot.visEdit"), run: () => x && void shotToEdit(x, false) },
        { label: tt("br.shot.fullEdit"), run: () => x && void shotToEdit(x, true) },
        { sep: true },
        { label: tt("br.shot.visSave"), run: () => x && void saveShot(x, false) },
        { label: tt("br.shot.fullSave"), run: () => x && void saveShot(x, true) },
      ],
    },
    { label: tt("br.vid"), disabled: !page, run: () => x && grabVideo(x.url) },
    { sep: true },
    { label: tt("br.page.history"), shortcut: "Ctrl+H", run: () => openPage("history", "new") },
    { label: tt("br.dl.title"), shortcut: "Ctrl+J", run: openDownloads },
    {
      label: tt("br.page.bookmarks"),
      sub: () => [
        { label: B.byUrl(x?.url ?? "") ? tt("br.bm.edit") : tt("br.bm.add"), shortcut: "Ctrl+D", disabled: !page || !!x?.private, run: () => x && bookmarkDialog(x.url, x.title) },
        { label: tt("br.bm.showBar"), shortcut: "Ctrl+Shift+B", checked: B.prefs().bar, run: toggleBar },
        { label: tt("br.bm.manager"), shortcut: "Ctrl+Shift+O", run: () => openPage("bookmarks", "new") },
        { sep: true },
        ...bmMenu(B.barItems()),
        ...(B.roots()[1].children!.length ? [{ label: tt("br.bm.other"), sub: () => bmMenu(B.roots()[1].children!) }] : []),
      ],
    },
    { label: tt("br.clear.open"), shortcut: "Ctrl+Shift+Del", run: () => clearData(pageCtx) },
    { sep: true },
    { label: tt("br.engine"), sub: () => B.ENGINES.map(([name, url]) => ({ label: name, checked: engine() === url, run: () => B.setEngine(url) })) },
    { label: tt("br.devtools"), shortcut: "F12", disabled: !page, run: () => x && void invoke("browser_devtools", { id: x.id }).catch(() => {}) },
    { label: tt("br.page.settings"), run: () => openPage("settings", "new") },
  ]);
}

async function savePdf(x: Tab) {
  const base = (x.title || hostOf(x.url) || "page").replace(/[\\/:*?"<>|]+/g, " ").trim().slice(0, 80) || "page";
  const path = await save({ defaultPath: `${base}.pdf`, filters: [{ name: "PDF", extensions: ["pdf"] }] });
  if (!path) return;
  try {
    await invoke("browser_pdf", { id: x.id, path });
    toast(tt("br.pdfSaved", { name: path.split(/[\\/]/).pop() ?? path }), "info", { label: tt("br.dl.show"), run: () => void api.reveal(path).catch(() => {}) });
  } catch (e) {
    toast(String(e), "error");
  }
}

/** The buttons of the extensions that are on, right of the address bar. WebView2 has no popup window for them: the
 * popup page opens as a tab (it works for most, though a page that asks for "the current tab" sees itself). */
function renderExts() {
  if (!extBar) return;
  const on = exts().filter((e) => e.enabled && (e.popup || e.options));
  extBar.replaceChildren(
    ...on.map((e) => {
      const page = e.popup || e.options;
      const b = h(
        "button",
        {
          class: "br-ext",
          title: `${e.name}\n${tt(e.popup ? "br.ext.popupTip" : "br.ext.optionsTip")}`,
          onclick: () => void newTab(extPage(e, page)),
          oncontextmenu: (ev: MouseEvent) => {
            ev.preventDefault();
            showMenu(ev.clientX, ev.clientY, [
              { label: e.name, disabled: true },
              { sep: true },
              ...(e.popup ? [{ label: tt("br.ext.openPopup"), run: () => void newTab(extPage(e, e.popup)) }] : []),
              ...(e.options ? [{ label: tt("br.ext.options"), run: () => void newTab(extPage(e, e.options)) }] : []),
              { label: tt("br.ext.turnOff"), run: () => void setExtEnabled(e, false) },
              { label: tt("br.ext.remove"), run: () => removeExt(e) },
              { sep: true },
              { label: tt("br.ext.manage"), run: () => openPage("settings", "new") },
            ]);
          },
        },
        e.icon ? h("img", { src: e.icon, alt: "" }) : h("span", { class: "br-ext-l" }, e.name.slice(0, 1).toUpperCase()),
      );
      return b;
    }),
  );
  extBar.hidden = !on.length;
}

function siteMenu(e: MouseEvent) {
  const x = cur();
  if (!x || ownPage(x)) return;
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  const host = hostOf(x.url) || x.url;
  const what = x.secure === "secure" ? tt("br.secure") : x.secure === "warned" ? tt("br.warned") : x.secure === "file" ? tt("br.file") : tt("br.insecure");
  showMenu(r.left, r.bottom + 2, [
    { label: what, hint: host, disabled: true },
    { sep: true },
    {
      label: tt("br.clearSite"),
      disabled: x.secure === "file",
      run: () => void invoke("browser_clear_site", { id: x.id }).then(() => toast(tt("br.siteCleared", { site: host })), (err) => toast(String(err), "error")),
    },
    {
      label: tt("br.forgetPerms"),
      disabled: x.secure === "file",
      run: () =>
        void invoke("browser_permission_forget", { url: x.url, kind: "" }).then(
          () => toast(tt("br.permsForgot", { site: host })),
          (err) => toast(String(err), "error"),
        ),
    },
  ]);
}

// ------------------------------------------------------------------ the blocker's shield in the address bar

function renderAd(x: Tab | null) {
  const site = x && !ownPage(x) ? siteOf(x.url) : "";
  adBtn.hidden = !site;
  if (!x || !site) return;
  const ad = adState();
  const off = !ad.on || allowedOn(x.url);
  adBtn.classList.toggle("off", off);
  const n = off ? 0 : x.blocked;
  adBtn.replaceChildren(icon(off ? "shieldOff" : "shield", 14));
  if (n) adBtn.append(h("span", { class: "br-ad-n" }, n > 99 ? "99+" : String(n)));
  adBtn.title = !ad.on
    ? tt("br.ad.offAll")
    : off
      ? tt("br.ad.offSite", { site })
      : !ad.ready
        ? tt("br.ad.noLists")
        : tt("br.ad.on", { n: x.blocked, site });
  adBtn.setAttribute("aria-pressed", String(!off));
}

/** One press switches the blocker off for the site (or on again) and loads the page anew. */
function adClick(e: MouseEvent) {
  const x = cur();
  if (!x || ownPage(x)) return;
  if (!adState().on) return adMenu(e);
  const allowed = allowedOn(x.url);
  const site = allowed ? exceptionFor(x.url) : siteOf(x.url);
  if (!site) return;
  void setSiteAllowed(site, !allowed).then(() => {
    toast(allowed ? tt("br.ad.siteOn", { site }) : tt("br.ad.siteOff", { site }));
    void invoke("browser_reload", { id: x.id, hard: false }).catch(() => {});
  });
}

function adMenu(e: MouseEvent) {
  e.preventDefault();
  const x = cur();
  if (!x || ownPage(x)) return;
  const ad = adState();
  const allowed = allowedOn(x.url);
  const site = allowed ? exceptionFor(x.url) : siteOf(x.url);
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  const reload = () => void invoke("browser_reload", { id: x.id, hard: false }).catch(() => {});
  showMenu(r.left, r.bottom + 2, [
    { label: ad.on && !allowed ? tt("br.ad.count", { n: x.blocked }) : tt("br.ad.title"), hint: site, disabled: true },
    { sep: true },
    {
      label: allowed ? tt("br.ad.siteEnable") : tt("br.ad.siteDisable"),
      disabled: !ad.on || !site,
      run: () => void setSiteAllowed(site, !allowed).then(reload),
    },
    { label: ad.on ? tt("br.ad.allOff") : tt("br.ad.allOn"), run: () => void setAdblock(!ad.on).then(reload) },
    { label: tt("br.ad.settings"), run: () => openPage("settings", "new") },
  ]);
}

function popupMenu(e: MouseEvent) {
  const x = cur();
  if (!x || !x.popups.length) return;
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  showMenu(r.left, r.bottom + 2, [
    { label: tt("br.popup"), disabled: true },
    { sep: true },
    ...x.popups.map((u) => ({ label: u.length > 70 ? `${u.slice(0, 67)}…` : u, hint: u, run: () => void newTab(u, x.private) })),
  ]);
}

// ------------------------------------------------------------------ the browser's own pages, bookmarks

const PAGE_ICON: Record<PageKind, IconName> = { history: "history", bookmarks: "star", settings: "settings" };

/** what the own pages may do with the tabs */
const pageCtx: PageCtx = {
  open: (url, how) => {
    const x = cur();
    if (how === "here" && x) navigate(x, url);
    else void newTab(url, x?.private ?? false, how === "new");
  },
  clearDownloads: () => {
    clearDownloads();
    renderDownloads();
  },
  importTabs: () => void importTabs(),
};

/** History, Bookmarks or Settings: the tab that already shows it, or one of its own */
function openPage(kind: PageKind, how: "here" | "new") {
  const there = tabs.find((y) => y.page === kind && !y.private);
  if (there) return show(there.id);
  const x = cur();
  const put = (t: Tab) => {
    t.page = kind;
    t.home = false;
    t.cert = null;
    t.typed = null;
    show(t.id);
  };
  if (how === "here" && x && !x.private) put(x);
  else void newTab(undefined, false, false).then((t) => t && put(t));
}

function toggleBar() {
  B.setPrefs({ bar: !B.prefs().bar });
  renderBar();
}

/** bookmarks as a menu: a folder opens beside its line */
function bmMenu(list: B.BNode[]): MenuItem[] {
  if (!list.length) return [{ label: tt("br.bm.emptyFolder"), disabled: true }];
  return list.slice(0, 60).map((n) =>
    n.url !== undefined
      ? { label: (n.title || n.url).slice(0, 60), hint: hostOf(n.url), run: () => pageCtx.open(n.url!, "here") }
      : { label: folderName(n), sub: () => [...bmMenu(n.children ?? []), ...(n.children?.length ? [{ sep: true }, { label: tt("br.bm.openAll"), run: () => B.all(n.children ?? []).slice(0, 30).forEach((b) => pageCtx.open(b.url!, "back")) }] : [])] },
  );
}

/** the bookmarks bar: its bookmarks and folders, moved by dragging; those that do not fit under » */
function renderBar() {
  if (!barBm) return;
  const on = B.prefs().bar;
  barBm.hidden = !on;
  sendBounds();
  if (!on) return barBm.replaceChildren();
  const items = B.barItems();
  let drag: string | null = null;
  const els = items.map((n, i) => {
    const el = h(
      "button",
      {
        class: `br-bm${n.url === undefined ? " folder" : ""}`,
        title: n.url ? `${n.title}\n${n.url}` : folderName(n),
        draggable: "true",
        onclick: (e: MouseEvent) => {
          if (n.url !== undefined) return pageCtx.open(n.url, e.ctrlKey || e.metaKey ? "back" : e.shiftKey ? "new" : "here");
          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
          showMenu(r.left, r.bottom + 2, bmMenu(n.children ?? []));
        },
        onauxclick: (e: MouseEvent) => e.button === 1 && n.url !== undefined && pageCtx.open(n.url, "back"),
        oncontextmenu: (e: MouseEvent) => (e.preventDefault(), e.stopPropagation(), nodeMenu(n, e.clientX, e.clientY, pageCtx)),
        ondragstart: (e: DragEvent) => {
          drag = n.id;
          e.dataTransfer?.setData("text/plain", n.url ?? n.title);
        },
        ondragover: (e: DragEvent) => {
          if (!drag || drag === n.id) return;
          e.preventDefault();
          el.classList.add("drop");
        },
        ondragleave: () => el.classList.remove("drop"),
        ondrop: (e: DragEvent) => {
          e.preventDefault();
          el.classList.remove("drop");
          if (!drag) return;
          // onto a folder: into it; onto a bookmark: before it
          if (n.url === undefined && drag !== n.id) B.move(drag, n.id, Number.MAX_SAFE_INTEGER);
          else B.move(drag, B.BAR, i);
          drag = null;
        },
      },
      n.url === undefined ? icon("folder", 13) : h("span", { class: "br-bm-l" }, (hostOf(n.url).replace(/^www\./, "")[0] ?? "?").toUpperCase()),
      h("span", {}, n.url === undefined ? folderName(n) : n.title || hostOf(n.url)),
    );
    return el;
  });
  const more = h("button", { class: "br-bm more", title: tt("br.bm.more"), hidden: true }, "»") as HTMLButtonElement;
  barBm.replaceChildren(...(els.length ? els : [h("span", { class: "br-bm-empty" }, tt("br.bm.barEmpty"))]), more);
  // the ones past the edge go to the » menu (once the bar is on screen)
  requestAnimationFrame(() => {
    if (!barBm.offsetWidth) return;
    const edge = barBm.getBoundingClientRect().right - 32;
    const over = els.map((e, i) => [e, i] as const).filter(([e]) => e.getBoundingClientRect().right > edge);
    for (const [e] of over) e.hidden = true;
    more.hidden = !over.length;
    more.onclick = () => {
      const r = more.getBoundingClientRect();
      showMenu(r.right - 240, r.bottom + 2, bmMenu(over.map(([, i]) => items[i])));
    };
  });
}

/** a long press or right click on Back or Forward: where it goes */
async function navMenu(btn: HTMLElement, dir: -1 | 1) {
  const x = cur();
  if (!x || ownPage(x)) return;
  let hist: { current: number; entries: { id: number; url: string; title: string }[] };
  try {
    hist = await invoke("browser_nav_history", { id: x.id });
  } catch {
    return;
  }
  const list = dir < 0 ? hist.entries.slice(0, hist.current).reverse() : hist.entries.slice(hist.current + 1);
  if (!list.length) return;
  const r = btn.getBoundingClientRect();
  showMenu(r.left, r.bottom + 2, [
    ...list.slice(0, 15).map((e) => ({ label: (e.title || e.url).slice(0, 70), hint: hostOf(e.url), run: () => void invoke("browser_nav_go", { id: x.id, entry: e.id }).catch(() => {}) })),
    { sep: true },
    { label: tt("br.page.history"), shortcut: "Ctrl+H", run: () => openPage("history", "new") },
  ]);
}
/** a button that also opens `menu` when held or right-clicked; `click` only for a plain press */
function holdMenu(btn: HTMLButtonElement, menu: () => void) {
  let timer = 0;
  let held = false;
  btn.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    held = false;
    timer = window.setTimeout(() => ((held = true), menu()), 450);
  });
  const stop = () => clearTimeout(timer);
  btn.addEventListener("pointerup", stop);
  btn.addEventListener("pointerleave", stop);
  btn.addEventListener("contextmenu", (e) => (e.preventDefault(), stop(), menu()));
  // the click after a hold is not a press
  btn.addEventListener(
    "click",
    (e) => {
      if (held) {
        held = false;
        e.stopImmediatePropagation();
      }
    },
    true,
  );
}

// hidden tabs fall asleep after five minutes (not pinned ones, ones playing sound or using the camera or microphone)
const SLEEP_AFTER = 5 * 60e3;
function sleepTick() {
  if (!B.prefs().sleep) return;
  const now = Date.now();
  for (const x of tabs) {
    if (shown && x.id === active) {
      hiddenAt.delete(x.id);
      continue;
    }
    const since = hiddenAt.get(x.id);
    if (since === undefined) hiddenAt.set(x.id, now);
    else if (now - since > SLEEP_AFTER && !x.pinned && !x.audible && !x.media && !x.asleep && x.url && !x.page) void invoke("browser_sleep", { id: x.id }).catch(() => {});
  }
}

// ------------------------------------------------------------------ drawing

function focusAddress() {
  addrEl.focus();
  addrEl.select();
}
function focusNewTab() {
  requestAnimationFrame(() => (ownEl.querySelector(".br-nt-input") as HTMLInputElement | null)?.focus());
}

/** a tab pressed: a click shows it, a drag along the strip moves it */
function startDrag(id: number, x0: number) {
  let moved = false;
  const mv = (e: PointerEvent) => {
    if (!moved && Math.abs(e.clientX - x0) < 6) return;
    moved = true;
    // the slot under the pointer, by the tabs' centres
    const els = [...stripEl.querySelectorAll<HTMLElement>(".br-tab")];
    const slot = els.find((t) => {
      const r = t.getBoundingClientRect();
      return e.clientX < r.left + r.width / 2;
    });
    let to = slot ? tabs.findIndex((y) => y.id === Number(slot.dataset.id)) : tabs.length;
    const from = tabs.findIndex((y) => y.id === id);
    if (to > from) to--;
    if (from >= 0 && to >= 0 && to !== from) move(id, to);
  };
  const up = (e: PointerEvent) => {
    window.removeEventListener("pointermove", mv);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", up);
    if (!moved && e.type === "pointerup") show(id);
  };
  window.addEventListener("pointermove", mv);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", up);
}
function tabEl(x: Tab): HTMLElement {
  const fav = x.page
    ? icon(PAGE_ICON[x.page], 14)
    : x.loading
      ? h("span", { class: "br-spin" })
      : x.favicon
        ? h("img", { class: "br-fav", src: x.favicon, alt: "", draggable: false })
        : icon(x.private ? "eyeOff" : "globe", 14);
  const title = x.page ? pageTitle(x.page) : x.home || !x.url ? (x.private ? tt("br.private") : tt("br.newTab")) : x.title || x.url;
  const el = h(
    "div",
    {
      class: `br-tab${x.id === active ? " on" : ""}${x.pinned ? " pinned" : ""}${x.private ? " private" : ""}${x.asleep ? " asleep" : ""}${x.group ? " grouped" : ""}`,
      style: x.group ? `--gc: ${GROUP_COLORS[groupOf(x)?.color ?? "grey"] ?? GROUP_COLORS.grey}` : undefined,
      "data-id": x.id,
      role: "tab",
      "aria-selected": x.id === active,
      title: x.asleep ? `${title}\n${tt("br.asleep")}` : x.url && !x.page ? `${title}\n${x.url}` : title,
      onauxclick: (e: MouseEvent) => {
        if (e.button === 1) closeTab(x.id);
      },
      oncontextmenu: (e: MouseEvent) => {
        e.preventDefault();
        tabMenu(x, e);
      },
      onpointerdown: (e: PointerEvent) => {
        if (e.button === 1) e.preventDefault();
        if (e.button !== 0 || (e.target as HTMLElement).closest(".br-tab-x, .br-tab-snd")) return;
        startDrag(x.id, e.clientX);
      },
    },
    fav,
    x.pinned ? null : h("span", { class: "br-tab-t" }, title),
    x.audible || x.muted
      ? h("button", { class: "br-tab-snd", title: x.muted ? tt("br.unmute") : tt("br.mute"), "aria-label": x.muted ? tt("br.unmute") : tt("br.mute"), onclick: (e: MouseEvent) => (e.stopPropagation(), mute(x)) }, icon(x.muted ? "mute" : "volume", 13))
      : null,
    x.pinned ? null : h("button", { class: "br-tab-x", title: tt("br.close"), "aria-label": tt("br.close"), onclick: (e: MouseEvent) => (e.stopPropagation(), closeTab(x.id)) }, icon("x", 12)),
  );
  return el;
}

function render() {
  if (!root) return;
  const x = cur();
  const strip: HTMLElement[] = [];
  let last: string | null = null;
  for (const t of tabs) {
    const g = groupOf(t);
    if (g && t.group !== last) strip.push(groupEl(g));
    last = t.group;
    if (!g?.collapsed) strip.push(tabEl(t));
  }
  stripEl.replaceChildren(
    ...strip,
    h("button", { class: "br-new", title: `${tt("br.newTab")} (Ctrl+T)`, "aria-label": tt("br.newTab"), onclick: () => void newTab() }, icon("plus", 14)),
  );
  root.classList.toggle("private", !!x?.private);
  backBtn.disabled = !x || !(x.canBack || (x.home && !!x.url));
  fwdBtn.disabled = !x || !x.canForward || x.home;
  reloadBtn.replaceChildren(icon(x?.loading ? "x" : "refresh", 15));
  reloadBtn.title = x?.loading ? tt("br.stop") : tt("br.reload");
  reloadBtn.disabled = !x || ownPage(x);
  const sec = x && !ownPage(x) ? x.secure : "";
  siteBtn.hidden = !sec;
  siteBtn.className = `br-site s-${sec}`;
  siteBtn.replaceChildren(icon(sec === "secure" ? "lock" : sec === "file" ? "fileText" : sec === "warned" ? "warn" : "unlock", 13));
  siteBtn.title = sec === "secure" ? tt("br.secure") : sec === "warned" ? tt("br.warned") : sec === "file" ? tt("br.file") : tt("br.insecure");
  if (document.activeElement !== addrEl) addrEl.value = x ? (x.typed ?? (x.page ? pageUrl(x.page) : ownPage(x) && !x.cert ? "" : x.cert ? x.cert.url : x.url)) : "";
  const marked = !!x && !ownPage(x) && !!B.byUrl(x.url);
  starBtn.hidden = !x || ownPage(x) || x.private;
  starBtn.classList.toggle("on", marked);
  starBtn.title = `${marked ? tt("br.bm.edit") : tt("br.bm.add")} (Ctrl+D)`;
  renderAd(x);
  renderTr(x);
  vidBtn.hidden = !x || ownPage(x) || !videoPage(x.url);
  const z = Math.round((x?.zoom ?? 1) * 100);
  zoomBtn.hidden = !x || ownPage(x) || z === 100;
  zoomBtn.textContent = `${z}%`;
  zoomBtn.title = tt("br.zoomReset", { p: z });
  popupBtn.hidden = !x?.popups.length;
  popupBtn.title = tt("br.popup");
  renderDlButton();
  renderPerm(x);
  renderOwn(x);
  picEl.hidden = !picture || ownPage(x);
  sendBounds();
}

function renderPerm(x: Tab | null) {
  const p = x?.perms[0];
  permEl.hidden = !p;
  if (!p || !x) {
    permEl.replaceChildren();
    return;
  }
  const box = h("input", { type: "checkbox" }) as HTMLInputElement;
  const answer = (allow: boolean) => {
    x.perms.shift();
    void invoke("browser_permission", { req: p.req, allow, remember: box.checked }).catch(() => {});
    render();
  };
  const what = ["camera", "mic", "location", "notifications", "clipboard", "midi", "sensors", "downloads", "files", "autoplay", "fonts", "windows"].includes(p.kind) ? tt(`br.perm.${p.kind}`) : tt("br.perm.other", { kind: p.kind });
  permEl.replaceChildren(
    icon("warn", 14),
    h("span", { class: "br-perm-t" }, tt("br.wants", { site: hostOf(p.origin) || p.origin, what })),
    h("button", { class: "btn btn-sm primary", onclick: () => answer(true) }, tt("br.allow")),
    h("button", { class: "btn btn-sm", onclick: () => answer(false) }, tt("br.deny")),
    h("label", { class: "br-perm-r" }, box, tt("br.remember")),
  );
}

function renderOwn(x: Tab | null) {
  const own = ownPage(x);
  ownEl.hidden = !own;
  pageEl.classList.toggle("own", own);
  ownEl.classList.toggle("doc", !!x?.page && !x.cert);
  if (!own) return ownEl.replaceChildren();
  if (x?.page && !x.cert) {
    if (ownEl.getAttribute("data-page") === `${x.id}:${x.page}`) return;
    ownEl.setAttribute("data-page", `${x.id}:${x.page}`);
    return renderPage(x.page, ownEl, pageCtx);
  }
  ownEl.removeAttribute("data-page");
  if (x?.cert) {
    const c = x.cert;
    const more = h("div", { class: "br-cert-more", hidden: true }, h("p", {}, tt("br.certCode", { code: `0x${(c.error >>> 0).toString(16)} (${c.error})` })), h("button", { class: "btn btn-sm br-cert-go", onclick: () => ((x.cert = null), void invoke("browser_cert", { id: x.id, proceed: true }).catch(() => {}), render(), syncShown()) }, tt("br.certAnyway", { host: c.host })));
    const back = h("button", { class: "btn primary", onclick: () => ((x.cert = null), void invoke("browser_cert", { id: x.id, proceed: false }).catch(() => {}), (x.home = !x.url || x.url === c.url), render(), syncShown()) }, tt("br.certBack"));
    ownEl.removeAttribute("data-page");
    ownEl.replaceChildren(
      h(
        "div",
        { class: "br-cert" },
        icon("warn", 40),
        h("h1", {}, tt("br.certT")),
        h("p", {}, tt("br.certD", { host: c.host })),
        h("div", { class: "br-cert-b" }, back, h("button", { class: "btn", onclick: () => (more.hidden = !more.hidden) }, tt("br.certMore"))),
        more,
      ),
    );
    requestAnimationFrame(() => back.focus());
    return;
  }
  // the new-tab page: ours, so it asks nothing of the internet
  if (ownEl.querySelector(".br-nt")?.getAttribute("data-private") === String(!!x?.private)) return;
  const input = h("input", { class: "br-nt-input", type: "text", placeholder: tt("br.address"), spellcheck: false, "aria-label": tt("br.address") }) as HTMLInputElement;
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") void go(input.value, e.altKey);
  });
  const tilesEl = h("div", { class: "br-tiles" });
  ownEl.replaceChildren(
    h(
      "div",
      { class: "br-nt", "data-private": String(!!x?.private) },
      icon(x?.private ? "eyeOff" : "globe", 44),
      h("div", { class: "br-nt-box" }, icon("search", 16), input),
      x?.private ? null : tilesEl,
      h("div", { class: "br-nt-hint" }, x?.private ? tt("br.ntPrivate") : tt("br.ntHint")),
    ),
  );
  if (!x?.private) void fillTiles(tilesEl);
}

/** the new-tab page's sites: the ones kept there first, then the most visited (one page each) */
async function fillTiles(el: HTMLElement) {
  if (!isTauri()) return;
  let top: { url: string; title: string }[] = [];
  try {
    top = await invoke("browser_top_sites", { limit: 16 });
  } catch {}
  const t = B.tiles();
  const hidden = new Set(t.hidden);
  const pinned = new Set(t.pinned.map((p) => hostOf(p.url)));
  const list = [...t.pinned.map((p) => ({ ...p, pin: true })), ...top.filter((s) => !hidden.has(hostOf(s.url)) && !pinned.has(hostOf(s.url))).map((s) => ({ ...s, pin: false }))].slice(0, 8);
  el.replaceChildren(
    ...list.map((s) =>
      h(
        "div",
        {
          class: `br-tile${s.pin ? " pin" : ""}`,
          title: s.url,
          onclick: (e: MouseEvent) => {
            if ((e.target as HTMLElement).closest("button")) return;
            const x = cur();
            if (e.ctrlKey || e.button === 1) void newTab(s.url, false, false);
            else if (x) navigate(x, s.url);
          },
          onauxclick: (e: MouseEvent) => e.button === 1 && void newTab(s.url, false, false),
        },
        h("span", { class: "br-tile-l" }, (hostOf(s.url).replace(/^www\./, "")[0] ?? "?").toUpperCase()),
        h("span", { class: "br-tile-t" }, s.title || hostOf(s.url)),
        h(
          "span",
          { class: "br-tile-b" },
          iconButton(s.pin ? "pinOff" : "pin", s.pin ? tt("br.tile.unpin") : tt("br.tile.pin"), () => {
            const now = B.tiles();
            if (s.pin) now.pinned = now.pinned.filter((p) => hostOf(p.url) !== hostOf(s.url));
            else now.pinned = [...now.pinned, { url: s.url, title: s.title }].slice(0, 8);
            B.setTiles(now);
            void fillTiles(el);
          }),
          iconButton("x", tt("br.tile.remove"), () => {
            const now = B.tiles();
            now.pinned = now.pinned.filter((p) => hostOf(p.url) !== hostOf(s.url));
            now.hidden = [...new Set([...now.hidden, hostOf(s.url)])].slice(-200);
            B.setTiles(now);
            void fillTiles(el);
          }),
        ),
      ),
    ),
  );
}

// ------------------------------------------------------------------ building

export function buildBrowser(): HTMLElement {
  stripEl = h("div", { class: "br-strip", role: "tablist" });
  stripEl.addEventListener("dblclick", (e) => {
    if (e.target === stripEl) void newTab();
  });
  backBtn = iconButton("left", tt("br.back"), goBack);
  fwdBtn = iconButton("right", tt("br.forward"), () => doKey("forward"));
  holdMenu(backBtn, () => void navMenu(backBtn, -1));
  holdMenu(fwdBtn, () => void navMenu(fwdBtn, 1));
  reloadBtn = iconButton("refresh", tt("br.reload"), (e) => {
    const x = cur();
    if (!x) return;
    if (x.loading) void invoke("browser_stop", { id: x.id }).catch(() => {});
    else void invoke("browser_reload", { id: x.id, hard: e.ctrlKey || e.shiftKey }).catch(() => {});
  });
  const homeBtn = iconButton("home", tt("br.home"), () => {
    const x = cur();
    if (!x) return;
    const home = B.prefs().home;
    if (home && !x.private) return navigate(x, home);
    x.home = true;
    x.page = null;
    x.cert = null;
    render();
    syncShown();
    focusNewTab();
  });
  siteBtn = h("button", { class: "br-site", onclick: siteMenu }) as HTMLButtonElement;
  addrEl = h("input", { class: "br-addr", type: "text", spellcheck: false, placeholder: tt("br.address"), "aria-label": tt("br.address") }) as HTMLInputElement;
  addrEl.addEventListener("focus", () => requestAnimationFrame(() => addrEl.select()));
  addrEl.addEventListener("input", () => {
    const x = cur();
    if (x) x.typed = addrEl.value;
  });
  addrEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void go(addrEl.value, e.altKey);
      addrEl.blur();
    } else if (e.key === "Escape") {
      const x = cur();
      if (x) x.typed = null;
      render();
      addrEl.select();
    }
  });
  addrEl.addEventListener("blur", () => render());
  zoomBtn = h("button", { class: "br-zoom", hidden: true, onclick: () => cur() && zoom(cur()!, 0) }) as HTMLButtonElement;
  popupBtn = h("button", { class: "br-popup", hidden: true, onclick: popupMenu }, icon("ban", 14)) as HTMLButtonElement;
  starBtn = h("button", { class: "br-star", hidden: true, onclick: () => doKey("bookmark") }, icon("star", 14)) as HTMLButtonElement;
  adBtn = h("button", { class: "br-ad", hidden: true, onclick: adClick, oncontextmenu: adMenu }) as HTMLButtonElement;
  vidBtn = h("button", { class: "br-vid", hidden: true, title: tt("br.vidTip"), onclick: () => cur() && grabVideo(cur()!.url) }, icon("download", 13), h("span", {}, tt("br.vidShort"))) as HTMLButtonElement;
  trBtn = h("button", { class: "br-tr", hidden: true, title: tt("br.tr.tip"), "aria-label": tt("br.tr.tip"), onclick: trMenu }, icon("earth", 14)) as HTMLButtonElement;
  const addr = h("div", { class: "br-addrbox" }, siteBtn, addrEl, zoomBtn, popupBtn, vidBtn, trBtn, adBtn, starBtn);
  extBar = h("div", { class: "br-exts" });
  onExts(renderExts);
  dlBtn = iconButton("download", tt("br.downloads"), toggleDownloads, "br-dlbtn");
  dlBtn.hidden = true;
  aiBtn = iconButton("sparkle", tt("br.ai.title"), () => (toggleHelper(), render()));
  aiBtn.classList.add("br-aibtn");
  barEl = h("div", { class: "br-bar" }, backBtn, fwdBtn, reloadBtn, homeBtn, addr, extBar, dlBtn, aiBtn, iconButton("more", tt("br.menu"), mainMenu));

  findInput = h("input", { type: "text", spellcheck: false, placeholder: tt("br.findPh"), "aria-label": tt("br.findPh") }) as HTMLInputElement;
  findInput.addEventListener("input", runFind);
  findInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") findStep(e.shiftKey ? -1 : 1);
    else if (e.key === "Escape") closeFind();
  });
  findCount = h("span", { class: "br-find-n" });
  const caseBtn = h("button", { class: "br-find-case", title: tt("br.findCase"), "aria-pressed": "false" }, "Aa") as HTMLButtonElement;
  caseBtn.addEventListener("click", () => {
    findCase = !findCase;
    caseBtn.setAttribute("aria-pressed", String(findCase));
    caseBtn.classList.toggle("on", findCase);
    runFind();
  });
  findEl = h("div", { class: "br-find", hidden: true }, icon("search", 14), findInput, findCount, caseBtn, iconButton("up", tt("br.findPrev"), () => findStep(-1)), iconButton("down", tt("br.findNext"), () => findStep(1)), iconButton("x", tt("br.findClose"), closeFind));

  permEl = h("div", { class: "br-perm", hidden: true, role: "alert" });
  ownEl = h("div", { class: "br-own", hidden: true });
  picEl = h("img", { class: "br-pic", alt: "", hidden: true, draggable: false }) as HTMLImageElement;
  pageEl = h("div", { class: "br-page" }, picEl, ownEl);
  barBm = h("div", { class: "br-bmbar", hidden: true });
  barBm.addEventListener("contextmenu", (e) => {
    if (e.target !== barBm && !(e.target as HTMLElement).classList.contains("br-bm-empty")) return;
    e.preventDefault();
    const x = cur();
    showMenu(e.clientX, e.clientY, [
      { label: tt("br.bm.addPage"), disabled: !x || ownPage(x) || x.private, run: () => x && bookmarkDialog(x.url, x.title) },
      { label: tt("br.bm.newFolder"), run: () => void newFolder(B.BAR) },
      { sep: true },
      { label: tt("br.bm.showBar"), shortcut: "Ctrl+Shift+B", checked: true, run: toggleBar },
      { label: tt("br.bm.manager"), shortcut: "Ctrl+Shift+O", run: () => openPage("bookmarks", "new") },
    ]);
  });
  const helperEl = buildHelper({
    tab: () => {
      const x = cur();
      return x && !ownPage(x) ? { id: x.id, url: x.url, title: x.title, private: x.private } : null;
    },
    translatePage: () => {
      const x = cur();
      if (x && !ownPage(x)) startTranslate(x);
    },
    translateImages: () => {
      const x = cur();
      if (x && !ownPage(x)) void translateImages(x.id, x.url);
    },
  });
  onTranslate(render);
  root = h("section", { class: "br", hidden: true, "aria-label": tt("ws.browser") }, stripEl, barEl, barBm, permEl, findEl, h("div", { class: "br-body" }, pageEl, helperEl));
  // a link dragged here from the app (a row in the Downloader, a link in a document): a new tab
  root.addEventListener("dragover", (e) => {
    if (e.dataTransfer?.types.some((k) => k === "text/uri-list" || k === "text/plain")) e.preventDefault();
  });
  root.addEventListener("drop", (e) => {
    const text = e.dataTransfer?.getData("text/uri-list") || e.dataTransfer?.getData("text/plain") || "";
    const url = text.split(/\r?\n/).find((l) => l && !l.startsWith("#")) ?? "";
    if (!url || (e.target as HTMLElement).closest(".br-addrbox, .br-strip, .br-bmbar")) return;
    e.preventDefault();
    pasteLink(url);
  });
  attachOmni({
    input: addrEl,
    anchor: addr,
    host: root,
    tabs: () => tabs.filter((y) => !y.page && !y.home),
    current: () => cur(),
    go: (text, inNew) => void go(text, inNew),
    open: (url, inNew) => pageCtx.open(url, inNew ? "new" : "here"),
    switchTo: (id) => show(id),
  });
  B.onBookmarks(() => {
    renderBar();
    render();
  });
  window.addEventListener("nv-browser-bar", renderBar);
  let barW = 0;
  new ResizeObserver(() => {
    // the bar is laid out again when its width changes (not when it is drawn)
    if (Math.abs(barBm.offsetWidth - barW) < 1) return;
    barW = barBm.offsetWidth;
    if (barW) renderBar();
  }).observe(barBm);
  new ResizeObserver(sendBounds).observe(pageEl);
  window.addEventListener("resize", sendBounds);
  matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener?.("change", sendBounds);
  if (isTauri()) {
    B.sendOptions();
    void B.loadBookmarks();
    renderBar();
    setInterval(sleepTick, 30e3);
    void listenAll()
      .then(restore)
      .finally(markReady)
      .then(loadExts);
  } else {
    pageEl.append(h("div", { class: "br-nt" }, h("div", { class: "br-nt-hint" }, tt("br.desktopOnly"))));
  }
  return root;
}

export function showBrowser(v: boolean) {
  if (!root || shown === v) return;
  shown = v;
  root.hidden = !v;
  if (v && isTauri()) sendMenuLabels();
  document.body.classList.toggle("br-on", v);
  if (!v) {
    leaveFull();
    closeDownloads();
  }
  render();
  syncShown();
}

// ------------------------------------------------------------------ the app's own links

/** The app's links (help, a page in the Downloader or the Player) open in a tab here when the setting says so. */
setOpenUrlHook((url) => {
  if (!isTauri() || !B.prefs().appLinks || !/^https?:\/\//i.test(url)) return false;
  window.dispatchEvent(new CustomEvent("nv-workspace", { detail: "browser" }));
  void ready.then(() => newTab(url));
  return true;
});

/** A page opened in a new tab here whatever that setting says (a link kept on a Calendar record). */
export function openInBrowser(url: string) {
  if (!isTauri()) return void api.openUrl(url);
  window.dispatchEvent(new CustomEvent("nv-workspace", { detail: "browser" }));
  void ready.then(() => newTab(url));
}

// ------------------------------------------------------------------ for AI apps (MCP)

/** what an AI app sees of a tab: never a private one */
const visible = (x: Tab | null): x is Tab => !!x && !x.private;
/** tabs an AI app opened: it closes them without asking */
const aiTabs = new Set<number>();
const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function loaded(id: number, ms = 30_000) {
  const end = Date.now() + ms;
  await sleepMs(250);
  while (Date.now() < end) {
    const x = byId(id);
    if (!x) throw new Error("the tab was closed");
    if (!x.loading && x.url) return;
    await sleepMs(200);
  }
}
function aiTab(id: number | undefined): Tab {
  const x = id === undefined ? (visible(cur()) ? cur() : null) : byId(id);
  if (!visible(x)) throw new Error(id === undefined ? "no tab is open (or the shown tab is private)" : `no tab ${id}`);
  if (ownPage(x) && !x.url) throw new Error("the tab shows the new tab page");
  if (x.page || x.cert) throw new Error("the tab shows one of the browser's own pages");
  // an extension's own page can hold what it keeps (a password manager's vault)
  if (/^chrome-extension:/i.test(x.url)) throw new Error("extension pages are not open to AI apps");
  return x;
}
const brief = (x: Tab) => ({ id: x.id, url: x.url, title: x.title, active: x.id === active, loading: x.loading || undefined, pinned: x.pinned || undefined });

/** The Browser for the MCP tools: tabs, opening a page, its text and a picture of it. Nothing runs a script of the AI
 * app's on a page, types or clicks there: the browser is signed in to the person's sites. Private tabs are not seen. */
export const browserMcp = {
  async ready() {
    if (!isTauri()) throw new Error("the browser works in the desktop app only");
    document.dispatchEvent(new CustomEvent("nv:needApp", { detail: "browser" }));
    await ready;
  },
  tabs() {
    return tabs.filter(visible).map(brief);
  },
  async open(input: string, inNew: boolean) {
    const text = input.trim();
    if (!text) throw new Error("an address or a search is required");
    if (pageOf(text)) throw new Error("the browser's own pages are not open to AI apps");
    const url = await invoke<string>("browser_resolve", { input: text, engine: engine() });
    if (/^chrome-extension:/i.test(url)) throw new Error("extension pages are not open to AI apps");
    let x = visible(cur()) && !inNew ? cur()! : null;
    if (x && x.pinned && !aiTabs.has(x.id)) x = null;
    if (x) navigate(x, url);
    else {
      x = await newTab(url, false, false);
      if (!x) throw new Error("the tab was not opened");
      aiTabs.add(x.id);
      x.loading = true;
      await invoke("browser_load", { id: x.id });
    }
    await loaded(x.id);
    return brief(byId(x.id) ?? x);
  },
  async read(id: number | undefined, max: number) {
    const x = aiTab(id);
    await invoke("browser_load", { id: x.id });
    await loaded(x.id, 15_000);
    return invoke<{ title: string; url: string; text: string; truncated: boolean; links: { text: string; url: string }[] }>("browser_read", { id: x.id, max });
  },
  async screenshot(id: number | undefined, full: boolean) {
    const x = aiTab(id);
    await invoke("browser_load", { id: x.id });
    await loaded(x.id, 15_000);
    return { tab: brief(x), png: await shotData(x.id, full) };
  },
  /** whether closing it needs the person's word (a tab of theirs, not one the AI app opened) */
  theirs(id: number) {
    const x = byId(id);
    if (!visible(x)) throw new Error(`no tab ${id}`);
    return aiTabs.has(id) ? null : x.title || x.url;
  },
  close(id: number) {
    if (!visible(byId(id))) throw new Error(`no tab ${id}`);
    aiTabs.delete(id);
    closeTab(id);
  },
};

// ------------------------------------------------------------------ for the Assistant (never for outside AI apps)

/** what the Assistant sees: private tabs too only when the person asked it from a private tab */
const seen = (x: Tab | null | undefined, priv: boolean): x is Tab => !!x && (priv || !x.private);
const tabFull = (x: Tab) => {
  const g = groupOf(x);
  return {
    ...brief(x),
    group: g ? g.name || tt("br.grp.unnamed") : undefined,
    audible: x.audible || undefined,
    muted: x.muted || undefined,
    asleep: x.asleep || undefined,
    private: x.private || undefined,
    ownPage: ownPage(x) ? (x.page ?? "new tab") : undefined,
  };
};
/** the shown tab first, then the others from the one seen last */
const byRecent = () => {
  const c = cur();
  const rest = tabs.filter((x) => x !== c).sort((a, b) => (hiddenAt.get(b.id) ?? 0) - (hiddenAt.get(a.id) ?? 0));
  return c ? [c, ...rest] : rest;
};

/** The Browser for the Assistant: everything the person does with tabs (see, show, close, open, go back, group). */
export const browserAsst = {
  ready: () => browserMcp.ready(),
  /** made already (the Assistant does not make the Browser just to say what is open) */
  built: () => !!root,
  /** the shown tab, for the Assistant's picture of what is open */
  shown(): { id: number; url: string; title: string; private: boolean } | null {
    const x = cur();
    return x && !ownPage(x) ? { id: x.id, url: x.url, title: x.title, private: x.private } : null;
  },
  tabs(priv: boolean) {
    return tabs.filter((x) => seen(x, priv)).map(tabFull);
  },
  switchTo(id: number, priv: boolean) {
    const x = byId(id);
    if (!seen(x, priv)) throw new Error(`no tab ${id}`);
    const g = groupOf(x);
    if (g?.collapsed) g.collapsed = false;
    show(id);
    return brief(x);
  },
  /** closes them; they go to the list Ctrl+Shift+T opens again (all but private ones) */
  close(ids: number[], priv: boolean) {
    const closedNow: { id: number; title: string; url: string }[] = [];
    const missing: number[] = [];
    for (const id of ids) {
      const x = byId(id);
      if (!seen(x, priv)) {
        missing.push(id);
        continue;
      }
      closedNow.push({ id, title: x.title, url: x.url });
      aiTabs.delete(id);
      closeTab(id);
    }
    return { closed: closedNow, missing };
  },
  /** opens an address or a search: in a tab already on that site (by default), the shown tab or a new one */
  async open(input: string, where: "existing" | "current" | "new", priv: boolean) {
    const text = input.trim();
    if (!text) throw new Error("an address or a search is required");
    if (pageOf(text)) throw new Error("the browser's own pages are not open to the assistant");
    const url = await invoke<string>("browser_resolve", { input: text, engine: engine() });
    if (/^chrome-extension:/i.test(url)) throw new Error("extension pages are not open to the assistant");
    let x: Tab | null = null;
    let reused = false;
    if (where === "existing") {
      const list = byRecent().filter((y) => seen(y, priv) && y.url && !y.page && !y.cert);
      const pick = await invoke<{ id: number; navigate: boolean } | null>("assistant_pick_tab", { tabs: list.map((y) => ({ id: y.id, url: y.url, private: y.private })), url, privateOk: priv });
      const y = pick ? byId(pick.id) : null;
      if (pick && y) {
        x = y;
        reused = true;
        if (pick.navigate || y.home) navigate(y, url);
        const g = groupOf(y);
        if (g?.collapsed) g.collapsed = false;
        show(y.id);
      }
    } else if (where === "current") {
      const c = cur();
      if (seen(c, priv) && !(c.pinned && !aiTabs.has(c.id))) {
        x = c;
        navigate(c, url);
      }
    }
    if (!x) {
      x = await newTab(url, priv && !!cur()?.private, true);
      if (!x) throw new Error("the tab was not opened");
      aiTabs.add(x.id);
      x.loading = true;
    }
    await invoke("browser_load", { id: x.id }).catch(() => {});
    await loaded(x.id).catch(() => {});
    return { ...brief(byId(x.id) ?? x), reused: reused || undefined };
  },
  nav(id: number | undefined, what: "back" | "forward" | "reload", priv: boolean) {
    const x = id === undefined ? cur() : byId(id);
    if (!seen(x, priv)) throw new Error(id === undefined ? "no tab is shown" : `no tab ${id}`);
    if (what === "back") {
      if (!x.canBack && !(x.home && x.url)) throw new Error("this tab has no page to go back to");
      if (x.id === active) goBack();
      else void invoke("browser_back", { id: x.id });
    } else if (what === "forward") {
      if (!x.canForward) throw new Error("this tab has no page to go forward to");
      void invoke("browser_forward", { id: x.id });
    } else void invoke("browser_reload", { id: x.id, hard: false });
    return brief(x);
  },
  /** puts tabs in a group (a new one, or the one with that name), or renames a group */
  group(ids: number[], group: string | undefined, name: string | undefined, color: string | undefined, priv: boolean) {
    const find = (n: string | undefined) => (n ? (groups.find((g) => g.name.toLowerCase() === n.trim().toLowerCase()) ?? null) : null);
    const list = ids.map((id) => byId(id)).filter((x): x is Tab => seen(x, priv));
    if (ids.length && !list.length) throw new Error("none of those tabs is open");
    const there = find(group) ?? (list.length ? null : find(name));
    if (list.length) {
      if (there) {
        for (const x of list) addToGroup(x, there);
        if (name) there.name = name;
        if (color && GROUP_COLORS[color]) there.color = color;
        render();
        saveSession();
        return { group: there.name, tabs: inGroup(there).map((x) => x.id) };
      }
      const g = newGroup(list, name ?? group ?? "", color);
      return { group: g.name, tabs: inGroup(g).map((x) => x.id) };
    }
    if (!there) throw new Error(`no group named ${group ?? name ?? "?"}`);
    if (name) there.name = name;
    if (color && GROUP_COLORS[color]) there.color = color;
    render();
    saveSession();
    return { group: there.name, tabs: inGroup(there).map((x) => x.id) };
  },
  /** a tab with a web page for the Assistant's page tools (the shown one without an id), made and loaded */
  async pageTab(id: number | undefined, priv: boolean) {
    const x = id === undefined ? cur() : byId(id);
    if (!seen(x, priv)) throw new Error(id === undefined ? "no tab is shown" : `no tab ${id}`);
    if (ownPage(x)) throw new Error("that tab shows no web page");
    await invoke("browser_load", { id: x.id }).catch(() => {});
    await loaded(x.id, 15_000).catch(() => {});
    const y = byId(x.id) ?? x;
    return { id: y.id, url: y.url, title: y.title, private: y.private };
  },
  /** the tab is brought into sight before the Assistant presses or types there, so the person sees it */
  bring(id: number) {
    const x = byId(id);
    if (!x || x.id === active) return;
    const g = groupOf(x);
    if (g?.collapsed) g.collapsed = false;
    show(id);
  },
  /** a PNG (base64) of what the tab shows */
  shot: (id: number) => shotData(id, false),
  /** the shown page, for the page's tools (translating, changing its words) */
  page(priv: boolean): Tab {
    const x = cur();
    if (!seen(x, priv) || ownPage(x)) throw new Error("no web page is shown in the browser");
    return x;
  },
  translatePage(priv: boolean) {
    startTranslate(this.page(priv));
  },
  translateImages(priv: boolean) {
    const x = this.page(priv);
    void translateImages(x.id, x.url);
  },
  showOriginal(priv: boolean) {
    void showOriginal(this.page(priv).id);
  },
  async replaceText(find: string, rep: string, priv: boolean) {
    return invoke<number>("browser_eval", { id: this.page(priv).id, js: REPLACE_JS(find, rep) }).catch(() => 0);
  },
};
