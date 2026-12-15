// The BROWSER tab: tabs, an address bar that also searches, and a place where the shown tab's page sits. Each page is
// a WebView2 window of its own (src-tauri/src/browser/), laid over that place; the strip, the bar, the new-tab page,
// the certificate warning and the permission bar are drawn here. App windows over the page: cover.ts.
import { listen } from "@tauri-apps/api/event";
import { save } from "@tauri-apps/plugin-dialog";
import { api, isTauri } from "../backend";
import { invoke } from "../applog";
import { t, type I18nKey } from "../i18n";
import { dialog, h, icon, iconButton, isTyping, showMenu, toast, type IconName, type MenuItem } from "../ui";
import { coverBrowser, coverTarget, isCovered, uncoverBrowser } from "./cover";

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
}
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

const ENGINES: [string, string][] = [
  ["Google", "https://www.google.com/search?q=%s"],
  ["Яндекс", "https://yandex.ru/search/?text=%s"],
  ["DuckDuckGo", "https://duckduckgo.com/?q=%s"],
  ["Bing", "https://www.bing.com/search?q=%s"],
];
const ENGINE_KEY = "nv.browser.engine";
const ZOOM_KEY = "nv.browser.zoom";
const MAX_CLOSED = 25;

let root: HTMLElement | null = null;
let shown = false;
let tabs: Tab[] = [];
let active: number | null = null;
let full: "site" | "page" | null = null;
const early = new Map<number, TabInfo>();
const closed: { url: string; title: string; pinned: boolean; at: number }[] = [];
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

export const browserActive = () => shown;
const cur = () => tabs.find((x) => x.id === active) ?? null;
const byId = (id: number) => tabs.find((x) => x.id === id) ?? null;
const engine = () => localStorage.getItem(ENGINE_KEY) || ENGINES[0][1];
const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
};

// ------------------------------------------------------------------ the page's place

/** a tab with something of ours in place of its page (the new-tab page, the certificate warning) */
const ownPage = (x: Tab | null) => !x || x.home || !!x.cert || !x.url;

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
  hide: (pic) => {
    picture = pic;
    picEl.src = pic ?? "";
    picEl.hidden = !pic || ownPage(cur());
    syncShown();
  },
  show: () => {
    picture = null;
    picEl.hidden = true;
    picEl.removeAttribute("src");
    syncShown();
  },
});

// ------------------------------------------------------------------ tabs

function fromInfo(i: TabInfo): Tab {
  return { ...i, pinned: false, home: !i.url, cert: null, perms: [], popups: [], typed: null };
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
  const info = early.get(id) ?? ({ id, url: url ?? "", title: "", favicon: "", loading: false, canBack: false, canForward: false, audible: false, muted: false, zoom: 1, secure: "", private: priv, fullscreen: false, opener: null } as TabInfo);
  early.delete(id);
  const tab = fromInfo(info);
  tab.pinned = pinned;
  const i = tabs.findIndex((x) => x.id === active);
  if (pinned) tabs.splice(tabs.filter((x) => x.pinned).length, 0, tab);
  else tabs.splice(i < 0 ? tabs.length : Math.max(i + 1, tabs.filter((x) => x.pinned).length), 0, tab);
  if (activate) show(tab.id);
  else render();
  saveSession();
  return tab;
}

function show(id: number) {
  if (!byId(id)) return;
  if (active !== id && full) leaveFull();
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
  if (!x.private && x.url) {
    closed.push({ url: x.url, title: x.title, pinned: x.pinned, at: i });
    if (closed.length > MAX_CLOSED) closed.shift();
  }
  tabs.splice(i, 1);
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
  if (c) void newTab(c.url, false, true, c.pinned);
}

function move(id: number, to: number) {
  const i = tabs.findIndex((x) => x.id === id);
  if (i < 0) return;
  const [x] = tabs.splice(i, 1);
  const pins = tabs.filter((y) => y.pinned).length;
  // pinned tabs stay together at the start
  const at = x.pinned ? Math.min(to, pins) : Math.max(to, pins);
  tabs.splice(Math.max(0, Math.min(tabs.length, at)), 0, x);
  render();
  saveSession();
}

function togglePin(x: Tab) {
  x.pinned = !x.pinned;
  move(x.id, x.pinned ? tabs.filter((y) => y.pinned && y !== x).length : tabs.length);
}

function mute(x: Tab) {
  void invoke("browser_mute", { id: x.id, on: !x.muted }).catch(() => {});
}

/** go to what was typed: an address, a path or a search */
async function go(input: string, inNew = false) {
  const text = input.trim();
  if (!text) return;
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
  const { pinned, home, cert, perms, popups, typed } = x;
  // the new-tab page stays until the tab goes somewhere
  Object.assign(x, i, { pinned, home: home && (i.url === "" || i.url === wasUrl), cert, perms, popups, typed });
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
  render();
  if (ownPage(x) !== wasOwn) syncShown();
  if (!i.loading) saveSession();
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
    const kept = tabs.filter((x) => !x.private && x.url && !x.home);
    const json = JSON.stringify({ v: 1, active: kept.findIndex((x) => x.id === active), tabs: kept.map((x) => ({ url: x.url, title: x.title, pinned: x.pinned })) });
    void invoke("browser_session_save", { json }).catch(() => {});
  }, 600);
}
async function restore() {
  let s: { active?: number; tabs?: { url: string; title?: string; pinned?: boolean }[] } = {};
  try {
    const raw = await invoke<string>("browser_session_load");
    s = raw ? JSON.parse(raw) : {};
  } catch {
    s = {};
  }
  const list = Array.isArray(s.tabs) ? s.tabs.filter((x) => x && typeof x.url === "string" && x.url) : [];
  let first: number | null = null;
  for (const [i, x] of list.entries()) {
    const tab = await newTab(x.url, false, false, !!x.pinned);
    if (tab) {
      tab.title = x.title ?? "";
      tab.home = false;
      // only the shown tab loads now; the others when first shown
      if (i === (s.active ?? 0)) first = tab.id;
    }
  }
  if (!tabs.length) await newTab();
  else show(first ?? tabs[0].id);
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
  const k = e.key;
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
    const m: Record<string, string> = { n: "newPrivate", t: "reopen", Tab: "prevTab", b: "bookmarksBar", i: "devtools", r: "hardReload", "+": "zoomIn", "_": "zoomOut" };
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
    // the history, bookmarks and their bar come with the browser's data
    case "bookmark":
    case "history":
    case "bookmarksBar":
      return;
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

function mainMenu(e: MouseEvent) {
  const x = cur();
  const page = !!x && !ownPage(x);
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  const z = Math.round((x?.zoom ?? 1) * 100);
  showMenu(r.right - 240, r.bottom + 2, [
    { label: tt("br.newTab"), shortcut: "Ctrl+T", run: () => void newTab() },
    { label: tt("br.newPrivate"), shortcut: "Ctrl+Shift+N", run: () => void newTab(undefined, true) },
    { label: tt("br.reopen"), shortcut: "Ctrl+Shift+T", disabled: !closed.length, run: reopen },
    { sep: true },
    { label: tt("br.zoomIn"), shortcut: "Ctrl++", disabled: !page, run: () => x && zoom(x, 1) },
    { label: tt("br.zoomOut"), shortcut: "Ctrl+-", disabled: !page, run: () => x && zoom(x, -1) },
    { label: tt("br.zoomTo", { p: z }), shortcut: "Ctrl+0", disabled: !page || z === 100, run: () => x && zoom(x, 0) },
    { label: tt("br.fullscreen"), shortcut: "F11", run: () => (full ? leaveFull() : enterFull("page")) },
    { sep: true },
    { label: tt("br.find"), shortcut: "Ctrl+F", disabled: !page, run: openFind },
    { label: tt("br.print"), shortcut: "Ctrl+P", disabled: !page, run: () => x && void invoke("browser_print", { id: x.id }).catch(() => {}) },
    { label: tt("br.pdf"), disabled: !page, run: () => x && void savePdf(x) },
    { label: tt("br.dl.title"), shortcut: "Ctrl+J", run: openDownloads },
    { sep: true },
    { label: tt("br.engine"), sub: () => ENGINES.map(([name, url]) => ({ label: name, checked: engine() === url, run: () => localStorage.setItem(ENGINE_KEY, url) })) },
    { label: tt("br.devtools"), shortcut: "F12", disabled: !page, run: () => x && void invoke("browser_devtools", { id: x.id }).catch(() => {}) },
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
    let to = els.findIndex((t) => {
      const r = t.getBoundingClientRect();
      return e.clientX < r.left + r.width / 2;
    });
    if (to < 0) to = els.length;
    const from = tabs.findIndex((y) => y.id === id);
    if (to > from) to--;
    if (from >= 0 && to !== from) move(id, to);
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
  const fav = x.loading ? h("span", { class: "br-spin" }) : x.favicon ? h("img", { class: "br-fav", src: x.favicon, alt: "", draggable: false }) : icon(x.private ? "eyeOff" : "globe", 14);
  const title = x.home || !x.url ? (x.private ? tt("br.private") : tt("br.newTab")) : x.title || x.url;
  const el = h(
    "div",
    {
      class: `br-tab${x.id === active ? " on" : ""}${x.pinned ? " pinned" : ""}${x.private ? " private" : ""}`,
      role: "tab",
      "aria-selected": x.id === active,
      title: x.url ? `${title}\n${x.url}` : title,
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
  stripEl.replaceChildren(
    ...tabs.map(tabEl),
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
  if (document.activeElement !== addrEl) addrEl.value = x ? (x.typed ?? (ownPage(x) && !x.cert ? "" : x.cert ? x.cert.url : x.url)) : "";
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
  if (!own) return ownEl.replaceChildren();
  if (x?.cert) {
    const c = x.cert;
    const more = h("div", { class: "br-cert-more", hidden: true }, h("p", {}, tt("br.certCode", { code: `0x${(c.error >>> 0).toString(16)} (${c.error})` })), h("button", { class: "btn btn-sm br-cert-go", onclick: () => ((x.cert = null), void invoke("browser_cert", { id: x.id, proceed: true }).catch(() => {}), render(), syncShown()) }, tt("br.certAnyway", { host: c.host })));
    const back = h("button", { class: "btn primary", onclick: () => ((x.cert = null), void invoke("browser_cert", { id: x.id, proceed: false }).catch(() => {}), (x.home = !x.url || x.url === c.url), render(), syncShown()) }, tt("br.certBack"));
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
  ownEl.replaceChildren(
    h(
      "div",
      { class: "br-nt", "data-private": String(!!x?.private) },
      icon(x?.private ? "eyeOff" : "globe", 44),
      h("div", { class: "br-nt-box" }, icon("search", 16), input),
      h("div", { class: "br-nt-hint" }, x?.private ? tt("br.ntPrivate") : tt("br.ntHint")),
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
  reloadBtn = iconButton("refresh", tt("br.reload"), (e) => {
    const x = cur();
    if (!x) return;
    if (x.loading) void invoke("browser_stop", { id: x.id }).catch(() => {});
    else void invoke("browser_reload", { id: x.id, hard: e.ctrlKey || e.shiftKey }).catch(() => {});
  });
  const homeBtn = iconButton("home", tt("br.home"), () => {
    const x = cur();
    if (!x) return;
    x.home = true;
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
  const addr = h("div", { class: "br-addrbox" }, siteBtn, addrEl, zoomBtn, popupBtn);
  dlBtn = iconButton("download", tt("br.downloads"), toggleDownloads, "br-dlbtn");
  dlBtn.hidden = true;
  barEl = h("div", { class: "br-bar" }, backBtn, fwdBtn, reloadBtn, homeBtn, addr, dlBtn, iconButton("more", tt("br.menu"), mainMenu));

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
  root = h("section", { class: "br", hidden: true, "aria-label": tt("ws.browser") }, stripEl, barEl, permEl, findEl, pageEl);
  new ResizeObserver(sendBounds).observe(pageEl);
  window.addEventListener("resize", sendBounds);
  matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener?.("change", sendBounds);
  if (isTauri()) {
    void listenAll().then(restore);
  } else {
    pageEl.append(h("div", { class: "br-nt" }, h("div", { class: "br-nt-hint" }, tt("br.desktopOnly"))));
  }
  return root;
}

export function showBrowser(v: boolean) {
  if (!root || shown === v) return;
  shown = v;
  root.hidden = !v;
  document.body.classList.toggle("br-on", v);
  if (!v) {
    leaveFull();
    closeDownloads();
  }
  render();
  syncShown();
}
