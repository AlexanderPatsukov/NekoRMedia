// The browser's own pages, drawn here in a tab's place: History, Bookmarks and Settings; and the dialogs that go with
// them (clear browsing data, add or edit a bookmark, bring bookmarks in).
import { open, save } from "@tauri-apps/plugin-dialog";
import { invoke } from "../applog";
import { t, type I18nKey } from "../i18n";
import { dialog, h, icon, iconButton, showMenu, toast } from "../ui";
import * as A from "./adblock";
import * as X from "./extensions";
import * as B from "./store";
import * as AI from "./ai";
import { setStory, storyOf } from "./translate";

const tt = (k: string, p?: Record<string, string | number>) => t(k as I18nKey, p);

export type PageKind = "history" | "bookmarks" | "settings";
export const PAGES: PageKind[] = ["history", "bookmarks", "settings"];
export const pageUrl = (k: PageKind) => `nekor://${k}`;
export function pageOf(url: string): PageKind | null {
  const m = /^nekor:\/\/([a-z]+)\/?$/i.exec(url.trim());
  const k = m?.[1].toLowerCase() as PageKind | undefined;
  return k && PAGES.includes(k) ? k : null;
}
export const pageTitle = (k: PageKind) => tt(`br.page.${k}`);

export interface PageCtx {
  /** opens an address: in this tab, a new shown one, or a new one behind */
  open: (url: string, how: "here" | "new" | "back") => void;
  /** the downloads list the browser keeps (cleared with the history) */
  clearDownloads: () => void;
  /** opens the tabs open in another browser */
  importTabs: () => void;
}

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};
/** how a click opens a link: Ctrl or the middle button behind, Shift in front */
const how = (e: MouseEvent): "here" | "new" | "back" => (e.button === 1 || e.ctrlKey || e.metaKey ? "back" : e.shiftKey ? "new" : "here");
function linkRow(url: string, title: string, ctx: PageCtx, ...extra: (HTMLElement | null)[]) {
  return h(
    "div",
    {
      class: "brp-row",
      title: url,
      onclick: (e: MouseEvent) => {
        if ((e.target as HTMLElement).closest("button, input")) return;
        ctx.open(url, how(e));
      },
      onauxclick: (e: MouseEvent) => {
        if (e.button === 1 && !(e.target as HTMLElement).closest("button")) ctx.open(url, "back");
      },
    },
    h("span", { class: "brp-letter" }, (hostOf(url).replace(/^www\./, "")[0] ?? "?").toUpperCase()),
    h("span", { class: "brp-title" }, title || url),
    h("span", { class: "brp-host" }, hostOf(url)),
    ...extra,
  );
}

export function renderPage(kind: PageKind, el: HTMLElement, ctx: PageCtx) {
  if (kind === "history") return historyPage(el, ctx);
  if (kind === "bookmarks") return bookmarksPage(el, ctx);
  return settingsPage(el, ctx);
}

// ------------------------------------------------------------------ History

interface Visit {
  url: string;
  title: string;
  at: number;
}
const PAGE_SIZE = 300;

function dayName(at: number) {
  const d = new Date(at);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const day = new Date(d);
  day.setHours(0, 0, 0, 0);
  const diff = Math.round((today.getTime() - day.getTime()) / 86400000);
  const date = d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" });
  return diff === 0 ? `${tt("br.h.today")} · ${date}` : diff === 1 ? `${tt("br.h.yesterday")} · ${date}` : date;
}

function historyPage(el: HTMLElement, ctx: PageCtx) {
  const search = h("input", { class: "brp-search", type: "search", placeholder: tt("br.h.search"), spellcheck: false }) as HTMLInputElement;
  const list = h("div", { class: "brp-list" });
  const more = h("button", { class: "btn", hidden: true }, tt("br.h.more")) as HTMLButtonElement;
  let shown: Visit[] = [];
  let timer = 0;

  async function load(reset: boolean) {
    const before = reset || !shown.length ? 0 : shown[shown.length - 1].at;
    let got: Visit[] = [];
    try {
      got = await invoke<Visit[]>("browser_history_list", { query: search.value, before, limit: PAGE_SIZE });
    } catch (e) {
      toast(String(e), "error");
    }
    shown = reset ? got : [...shown, ...got];
    more.hidden = got.length < PAGE_SIZE;
    draw();
  }
  function draw() {
    const days = new Map<string, Visit[]>();
    for (const v of shown) {
      const k = new Date(v.at).toDateString();
      if (!days.has(k)) days.set(k, []);
      days.get(k)!.push(v);
    }
    if (!shown.length) return void list.replaceChildren(h("div", { class: "brp-empty" }, search.value ? tt("br.h.none") : tt("br.h.empty")));
    list.replaceChildren(
      ...[...days.values()].map((vs) =>
        h(
          "section",
          { class: "brp-day" },
          h(
            "div",
            { class: "brp-dayhead" },
            h("b", {}, dayName(vs[0].at)),
            h("span", { class: "grow" }),
            h(
              "button",
              {
                class: "btn btn-sm",
                onclick: () => {
                  void invoke("browser_history_delete", { visits: vs.map((v) => [v.url, v.at]) }).then(() => {
                    const gone = new Set(vs);
                    shown = shown.filter((v) => !gone.has(v));
                    draw();
                  });
                },
              },
              tt("br.h.delDay"),
            ),
          ),
          ...vs.map((v) => {
            const row = linkRow(
              v.url,
              v.title,
              ctx,
              iconButton("x", tt("br.h.del"), () => {
                void invoke("browser_history_delete", { visits: [[v.url, v.at]] }).then(() => {
                  shown = shown.filter((x) => x !== v);
                  row.remove();
                });
              }),
            );
            row.prepend(h("span", { class: "brp-time" }, new Date(v.at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })));
            return row;
          }),
        ),
      ),
    );
  }
  search.addEventListener("input", () => {
    clearTimeout(timer);
    timer = window.setTimeout(() => void load(true), 200);
  });
  more.addEventListener("click", () => void load(false));
  el.replaceChildren(
    h(
      "div",
      { class: "brp" },
      h("div", { class: "brp-head" }, icon("history", 22), h("h1", {}, tt("br.page.history")), h("span", { class: "grow" }), h("button", { class: "btn", onclick: () => clearData(ctx, () => void load(true)) }, tt("br.clear.open"))),
      h("div", { class: "brp-tools" }, icon("search", 15), search),
      list,
      h("div", { class: "brp-more" }, more),
    ),
  );
  void load(true);
  requestAnimationFrame(() => search.focus());
}

// ------------------------------------------------------------------ clearing browsing data

const PERIODS: [string, number][] = [
  ["hour", 3600e3],
  ["day", 86400e3],
  ["week", 7 * 86400e3],
  ["month", 28 * 86400e3],
  ["all", 0],
];

/** "Clear browsing data": what to clear, and since when. */
export function clearData(ctx: PageCtx, after?: () => void) {
  const kinds: [string, boolean][] = [
    ["history", true],
    ["cookies", true],
    ["cache", true],
    ["downloads", false],
    ["passwords", false],
    ["autofill", false],
  ];
  const boxes = new Map<string, HTMLInputElement>();
  const period = h("select", { class: "sel" }, ...PERIODS.map(([k]) => h("option", { value: k }, tt(`br.clear.p.${k}`)))) as HTMLSelectElement;
  period.value = "day";
  const body = h(
    "div",
    { class: "form brp-clear" },
    h("label", { class: "field" }, h("span", {}, tt("br.clear.period")), period),
    ...kinds.map(([k, on]) => {
      const b = h("input", { type: "checkbox", class: "chk", checked: on }) as HTMLInputElement;
      boxes.set(k, b);
      return h("label", { class: "brp-chk" }, b, h("span", {}, h("b", {}, tt(`br.clear.${k}`)), h("small", {}, tt(`br.clear.${k}.d`))));
    }),
  );
  const run = async () => {
    const ms = PERIODS.find(([k]) => k === period.value)?.[1] ?? 0;
    const since = ms ? Date.now() - ms : 0;
    const on = (k: string) => !!boxes.get(k)?.checked;
    const wv: string[] = [];
    if (on("history")) wv.push("history");
    if (on("cookies")) wv.push("cookies", "site");
    if (on("cache")) wv.push("cache");
    if (on("downloads")) wv.push("downloads");
    if (on("passwords")) wv.push("passwords");
    if (on("autofill")) wv.push("autofill");
    d.close();
    try {
      if (on("history")) {
        await invoke("browser_history_clear", { from: since, to: 0 });
        // the closed tabs (Ctrl+Shift+T) are history too
        window.dispatchEvent(new Event("nv:closed-clear"));
      }
      if (on("downloads")) ctx.clearDownloads();
      await invoke("browser_clear_data", { kinds: wv, since });
      toast(tt("br.clear.done"));
    } catch (e) {
      toast(tt("br.failed", { e: String(e) }), "error");
    }
    after?.();
  };
  const d = dialog(tt("br.clear.title"), body, [h("button", { class: "btn", onclick: () => d.close() }, tt("br.cancel")), h("button", { class: "btn primary", onclick: () => void run() }, tt("br.clear.run"))]);
}

// ------------------------------------------------------------------ bookmarks: the dialog of the star

/** Ctrl+D or the star: the page as a bookmark, its name and folder; removed from here too. */
export function bookmarkDialog(url: string, title: string) {
  const had = B.byUrl(url);
  const node = had ?? B.add(url, title || hostOf(url));
  const name = h("input", { class: "inp", value: node.title, spellcheck: false }) as HTMLInputElement;
  const addr = h("input", { class: "inp", value: node.url ?? "", spellcheck: false }) as HTMLInputElement;
  const folder = folderSelect(B.find(node.id)?.parent?.id ?? B.BAR);
  const done = () => {
    const u = addr.value.trim();
    B.edit(node.id, name.value.trim() || u, u || node.url);
    const r = B.find(node.id);
    if (r?.parent && r.parent.id !== folder.value) B.move(node.id, folder.value, Number.MAX_SAFE_INTEGER);
    d.close();
  };
  name.addEventListener("keydown", (e) => e.key === "Enter" && done());
  const d = dialog(
    had ? tt("br.bm.edit") : tt("br.bm.added"),
    h("div", { class: "form" }, h("label", { class: "field" }, h("span", {}, tt("br.bm.name")), name), h("label", { class: "field" }, h("span", {}, tt("br.bm.url")), addr), h("label", { class: "field" }, h("span", {}, tt("br.bm.folder")), folder)),
    [h("button", { class: "btn", onclick: () => (B.remove(node.id), d.close()) }, tt("br.bm.remove")), h("span", { class: "grow" }), h("button", { class: "btn primary", onclick: done }, tt("br.bm.done"))],
  );
  setTimeout(() => (name.focus(), name.select()), 0);
}

function folderSelect(current: string): HTMLSelectElement {
  const s = h(
    "select",
    { class: "sel" },
    ...B.folders().map(({ node, depth }) => h("option", { value: node.id }, `${"  ".repeat(depth)}${folderName(node)}`)),
  ) as HTMLSelectElement;
  s.value = current;
  return s;
}
export const folderName = (n: B.BNode) => (n.id === B.BAR ? tt("br.bm.bar") : n.id === B.OTHER ? tt("br.bm.other") : n.title || tt("br.bm.untitled"));

/** a bookmark's or folder's name (and address) changed */
export function editNode(n: B.BNode) {
  const name = h("input", { class: "inp", value: n.title, spellcheck: false }) as HTMLInputElement;
  const addr = n.url !== undefined ? (h("input", { class: "inp", value: n.url, spellcheck: false }) as HTMLInputElement) : null;
  const ok = () => {
    B.edit(n.id, name.value.trim() || n.title, addr ? addr.value.trim() || n.url : undefined);
    d.close();
  };
  name.addEventListener("keydown", (e) => e.key === "Enter" && ok());
  const d = dialog(
    n.url !== undefined ? tt("br.bm.edit") : tt("br.bm.rename"),
    h("div", { class: "form" }, h("label", { class: "field" }, h("span", {}, tt("br.bm.name")), name), addr ? h("label", { class: "field" }, h("span", {}, tt("br.bm.url")), addr) : null),
    [h("button", { class: "btn", onclick: () => d.close() }, tt("br.cancel")), h("button", { class: "btn primary", onclick: ok }, tt("br.bm.done"))],
  );
  setTimeout(() => (name.focus(), name.select()), 0);
}

export async function newFolder(parent: string) {
  const name = h("input", { class: "inp", value: tt("br.bm.newFolderName"), spellcheck: false }) as HTMLInputElement;
  const ok = () => {
    B.addFolder(name.value.trim() || tt("br.bm.newFolderName"), parent);
    d.close();
  };
  name.addEventListener("keydown", (e) => e.key === "Enter" && ok());
  const d = dialog(tt("br.bm.newFolder"), h("div", { class: "form" }, name), [h("button", { class: "btn", onclick: () => d.close() }, tt("br.cancel")), h("button", { class: "btn primary", onclick: ok }, tt("br.bm.done"))]);
  setTimeout(() => (name.focus(), name.select()), 0);
}

/** "Import bookmarks": from Chrome, Edge or Yandex Browser found on this computer, or from a file. */
export async function importDialog() {
  let sources: { name: string; path: string }[] = [];
  try {
    sources = await invoke("browser_bookmarks_sources");
  } catch {}
  const bring = async (path: string, name: string) => {
    d.close();
    try {
      const nodes = await invoke<B.BNode[]>("browser_bookmarks_import", { path });
      const n = B.bringIn(nodes, tt("br.bm.importedFrom", { name }));
      toast(n ? tt("br.bm.imported", { n }) : tt("br.bm.importedNone"));
    } catch (e) {
      toast(tt("br.bm.importFailed", { e: String(e) }), "error");
    }
  };
  const fromFile = async () => {
    const p = (await open({ multiple: false, filters: [{ name: tt("br.bm.files"), extensions: ["html", "htm", "json", "*"] }] })) as string | null;
    if (p) void bring(p, p.split(/[\\/]/).pop() ?? p);
  };
  const d = dialog(
    tt("br.bm.import"),
    h(
      "div",
      { class: "form" },
      sources.length ? h("p", {}, tt("br.bm.importFrom")) : h("p", {}, tt("br.bm.importNone")),
      ...sources.map((s) => h("button", { class: "btn brp-src", title: s.path, onclick: () => void bring(s.path, s.name) }, icon("globe", 15), s.name)),
      h("button", { class: "btn brp-src", onclick: () => void fromFile() }, icon("open", 15), tt("br.bm.importFile")),
    ),
    [h("button", { class: "btn", onclick: () => d.close() }, tt("br.cancel"))],
  );
}

export async function exportBookmarks() {
  const path = await save({ defaultPath: "bookmarks.html", filters: [{ name: "HTML", extensions: ["html"] }] });
  if (!path) return;
  try {
    await invoke("browser_bookmarks_export", { path, nodes: B.forExport(tt("br.bm.bar")) });
    toast(tt("br.bm.exported", { name: path.split(/[\\/]/).pop() ?? path }));
  } catch (e) {
    toast(String(e), "error");
  }
}

/** right click on a bookmark or folder, here or on the bar */
export function nodeMenu(n: B.BNode, x: number, y: number, ctx: PageCtx) {
  showMenu(x, y, [
    ...(n.url !== undefined
      ? [
          { label: tt("br.bm.open"), run: () => ctx.open(n.url!, "here") },
          { label: tt("br.bm.openNew"), run: () => ctx.open(n.url!, "new") },
          { sep: true },
        ]
      : [
          { label: tt("br.bm.openAll"), disabled: !B.all(n.children ?? []).length, run: () => B.all(n.children ?? []).slice(0, 30).forEach((b) => ctx.open(b.url!, "back")) },
          { label: tt("br.bm.newFolder"), run: () => void newFolder(n.id) },
          { sep: true },
        ]),
    { label: n.url !== undefined ? tt("br.bm.edit") : tt("br.bm.rename"), run: () => editNode(n) },
    { label: tt("br.bm.remove"), run: () => B.remove(n.id) },
  ]);
}

// ------------------------------------------------------------------ Bookmarks page

let openFolder = B.BAR;
/** the Bookmarks page on screen, redrawn when the bookmarks change */
let redrawBookmarks: (() => void) | null = null;
B.onBookmarks(() => redrawBookmarks?.());

function bookmarksPage(el: HTMLElement, ctx: PageCtx) {
  const search = h("input", { class: "brp-search", type: "search", placeholder: tt("br.bm.search"), spellcheck: false }) as HTMLInputElement;
  const tree = h("div", { class: "brp-tree" });
  const list = h("div", { class: "brp-list" });
  let dragId: string | null = null;

  const dropOn = (target: HTMLElement, folder: () => string, index: () => number) => {
    target.addEventListener("dragover", (e) => {
      if (!dragId) return;
      e.preventDefault();
      target.classList.add("drop");
    });
    target.addEventListener("dragleave", () => target.classList.remove("drop"));
    target.addEventListener("drop", (e) => {
      e.preventDefault();
      target.classList.remove("drop");
      if (dragId) B.move(dragId, folder(), index());
      dragId = null;
    });
  };
  const draggable = (row: HTMLElement, id: string) => {
    row.draggable = true;
    row.addEventListener("dragstart", (e) => {
      dragId = id;
      e.dataTransfer?.setData("text/plain", id);
    });
    row.addEventListener("dragend", () => (dragId = null));
  };

  function draw() {
    if (!B.find(openFolder)) openFolder = B.BAR;
    tree.replaceChildren(
      ...B.folders().map(({ node, depth }) => {
        const row = h(
          "div",
          {
            class: `brp-folder${node.id === openFolder && !search.value ? " on" : ""}`,
            style: `padding-left:${10 + depth * 16}px`,
            onclick: () => {
              openFolder = node.id;
              search.value = "";
              draw();
            },
            oncontextmenu: (e: MouseEvent) => (e.preventDefault(), nodeMenu(node, e.clientX, e.clientY, ctx)),
          },
          icon("folder", 15),
          h("span", {}, folderName(node)),
        );
        if (depth) draggable(row, node.id);
        dropOn(row, () => node.id, () => Number.MAX_SAFE_INTEGER);
        return row;
      }),
    );
    const q = search.value.trim().toLowerCase();
    const items = q ? B.all().filter((n) => `${n.title} ${n.url}`.toLowerCase().includes(q)) : (B.find(openFolder)?.node.children ?? []);
    if (!items.length) return void list.replaceChildren(h("div", { class: "brp-empty" }, q ? tt("br.h.none") : tt("br.bm.emptyFolder")));
    list.replaceChildren(
      ...items.map((n, i) => {
        const menu = iconButton("more", tt("br.menu"), (e) => nodeMenu(n, e.clientX, e.clientY, ctx));
        const row =
          n.url !== undefined
            ? linkRow(n.url, n.title, ctx, menu)
            : h(
                "div",
                {
                  class: "brp-row",
                  onclick: (e: MouseEvent) => {
                    if ((e.target as HTMLElement).closest("button")) return;
                    openFolder = n.id;
                    draw();
                  },
                },
                h("span", { class: "brp-letter folder" }, icon("folder", 14)),
                h("span", { class: "brp-title" }, folderName(n)),
                h("span", { class: "brp-host" }, tt("br.bm.count", { n: B.all(n.children ?? []).length })),
                menu,
              );
        row.addEventListener("contextmenu", (e) => (e.preventDefault(), nodeMenu(n, e.clientX, e.clientY, ctx)));
        if (!q) {
          draggable(row, n.id);
          dropOn(row, () => openFolder, () => i);
        }
        return row;
      }),
    );
  }
  search.addEventListener("input", draw);
  redrawBookmarks = () => {
    if (el.isConnected && el.querySelector(".brp-bm")) draw();
    else redrawBookmarks = null;
  };
  el.replaceChildren(
    h(
      "div",
      { class: "brp brp-bm" },
      h(
        "div",
        { class: "brp-head" },
        icon("star", 22),
        h("h1", {}, tt("br.page.bookmarks")),
        h("span", { class: "grow" }),
        h("button", { class: "btn", onclick: () => void newFolder(openFolder) }, icon("folderPlus", 15), tt("br.bm.newFolder")),
        h("button", { class: "btn", onclick: () => void importDialog() }, tt("br.bm.import")),
        h("button", { class: "btn", onclick: () => void exportBookmarks() }, tt("br.bm.export")),
      ),
      h("div", { class: "brp-tools" }, icon("search", 15), search),
      h("div", { class: "brp-split" }, tree, list),
    ),
  );
  draw();
}

// ------------------------------------------------------------------ Settings page

const PERM_KINDS = ["camera", "mic", "location", "notifications", "clipboard", "midi", "sensors", "downloads", "files", "autoplay", "fonts", "windows"];

// the blocker's part of the settings, drawn again whenever the blocker says something changed
let redrawAd: (() => void) | null = null;
A.onAdState(() => redrawAd?.());

/** The language model and the translator: where the model is, which one, what translates pages, the comics' names. */
function aiSection(check: (label: string, on: boolean, set: (v: boolean) => void, note?: string) => HTMLElement): HTMLElement {
  const p = AI.aiPrefs();
  const box = h("div", { class: "brp-ai" });
  const status = h("small", { class: "brp-ai-st" });
  const base = h("input", { class: "inp grow", value: p.base, placeholder: "http://127.0.0.1:8888/v1", spellcheck: false }) as HTMLInputElement;
  // a known server by its address, or "your own"
  const norm = (u: string) => u.trim().replace(/\/+$/, "").toLowerCase();
  const provider = h("select", { class: "sel" }) as HTMLSelectElement;
  const drawProvider = () => {
    const cur = norm(AI.aiPrefs().base);
    const known = AI.PROVIDERS.findIndex((x) => norm(x.base) === cur);
    provider.replaceChildren(
      ...AI.PROVIDERS.map((x, i) => h("option", { value: String(i), selected: i === known }, x.name)),
      h("option", { value: "", selected: known < 0 }, tt("br.set.ai.own")),
    );
  };
  drawProvider();
  provider.addEventListener("change", () => {
    const x = AI.PROVIDERS[Number(provider.value)];
    if (!provider.value || !x) return void base.focus();
    base.value = x.base;
    // another server: its own model names
    AI.setAiPrefs({ base: x.base, model: "", fast: "" });
    if (x.key && !key.value) key.focus();
    void load();
  });
  const key = h("input", { class: "inp grow", type: "password", value: p.key, placeholder: tt("br.set.ai.keyPh"), autocomplete: "off" }) as HTMLInputElement;
  const chatSel = h("select", { class: "sel grow" }) as HTMLSelectElement;
  const fastSel = h("select", { class: "sel grow" }) as HTMLSelectElement;
  const load = async () => {
    status.textContent = tt("br.set.ai.checking");
    status.className = "brp-ai-st";
    try {
      const list = await AI.models(true);
      const label = (m: AI.ModelInfo) => [AI.modelName(m), m.vision ? tt("br.set.ai.sees") : "", m.loaded ? tt("br.set.ai.loaded") : ""].filter(Boolean).join(" · ");
      const opts = (cur: string) => [h("option", { value: "" }, tt("br.ai.auto")), ...list.map((m) => h("option", { value: m.id }, label(m)))].map((o) => ((o as HTMLOptionElement).selected = (o as HTMLOptionElement).value === cur, o));
      chatSel.replaceChildren(...opts(AI.aiPrefs().model));
      fastSel.replaceChildren(...opts(AI.aiPrefs().fast));
      status.textContent = tt("br.set.ai.ok", { n: list.length });
      status.classList.add("ok");
    } catch (e) {
      chatSel.replaceChildren(h("option", { value: "" }, tt("br.ai.auto")));
      fastSel.replaceChildren(h("option", { value: "" }, tt("br.ai.auto")));
      status.textContent = tt("br.set.ai.bad", { e: String(e) });
      status.classList.add("bad");
    }
  };
  base.addEventListener("change", () => {
    AI.setAiPrefs({ base: base.value.trim() });
    drawProvider();
    void load();
  });
  key.addEventListener("change", () => {
    AI.setAiPrefs({ key: key.value.trim() });
    void load();
  });
  chatSel.addEventListener("change", () => AI.setAiPrefs({ model: chatSel.value }));
  fastSel.addEventListener("change", () => AI.setAiPrefs({ fast: fastSel.value }));
  const field = (label: string, ...kids: HTMLElement[]) => h("label", { class: "field" }, h("span", {}, label), h("div", { class: "form-row" }, ...kids));

  const lang = h("select", { class: "sel" }, ...AI.LANGS.map(([c, n]) => h("option", { value: c, selected: c === p.to }, n))) as HTMLSelectElement;
  lang.addEventListener("change", () => AI.setAiPrefs({ to: lang.value }));
  const msKey = h("input", { class: "inp grow", type: "password", value: p.msKey, placeholder: tt("br.set.ai.msKey"), autocomplete: "off" }) as HTMLInputElement;
  const msRegion = h("input", { class: "inp", value: p.msRegion, placeholder: tt("br.set.ai.msRegion"), spellcheck: false, style: "width: 140px" }) as HTMLInputElement;
  msKey.addEventListener("change", () => AI.setAiPrefs({ msKey: msKey.value.trim() }));
  msRegion.addEventListener("change", () => AI.setAiPrefs({ msRegion: msRegion.value.trim() }));
  const engine = (v: "llm" | "ms" | "google", label: string, note: string) =>
    h("label", { class: "brp-chk" }, h("input", { type: "radio", name: "br-tr-engine", checked: p.engine === v, onchange: () => AI.setAiPrefs({ engine: v }) }), h("span", {}, h("b", {}, label), h("small", {}, note)));

  // sites translated as soon as they open
  const auto = h("div", { class: "brp-perms" });
  const drawAuto = () => {
    const list = AI.aiPrefs().auto;
    auto.replaceChildren(
      ...(list.length
        ? list.map((host) => h("div", { class: "brp-perm" }, h("span", { class: "brp-title" }, host), iconButton("x", tt("br.set.forget"), () => (AI.setAiPrefs({ auto: AI.aiPrefs().auto.filter((x) => x !== host) }), drawAuto()))))
        : [h("div", { class: "brp-empty sm" }, tt("br.set.ai.autoNone"))]),
    );
  };
  drawAuto();

  // the comics' names, by site
  const names = h("div", { class: "brp-perms" });
  const drawNames = () => {
    let hosts: string[] = [];
    try {
      hosts = Object.keys(JSON.parse(localStorage.getItem("nv.browser.story") ?? "{}"));
    } catch {}
    names.replaceChildren(
      ...(hosts.length
        ? hosts.map((host) =>
            h(
              "div",
              { class: "brp-perm" },
              h("span", { class: "brp-title" }, host),
              h("span", { class: "brp-host" }, tt("br.set.ai.namesN", { n: Object.keys(storyOf(host).names).length })),
              h("button", { class: "btn sm", onclick: () => editNames(host, drawNames) }, tt("br.set.ai.namesEdit")),
              iconButton("x", tt("br.set.ai.namesForget"), () => (setStory(host, null), drawNames())),
            ),
          )
        : [h("div", { class: "brp-empty sm" }, tt("br.set.ai.namesNone"))]),
    );
  };
  drawNames();

  box.append(
    h("p", { class: "brp-note" }, tt("br.set.ai.d")),
    field(tt("br.set.ai.provider"), provider, base),
    status,
    field(tt("br.set.ai.key"), key),
    field(tt("br.set.ai.chat"), chatSel),
    field(tt("br.set.ai.fast"), fastSel),
    h("h3", {}, tt("br.set.ai.pages")),
    field(tt("br.tr.to"), lang),
    engine("google", tt("br.tr.engine.google"), tt("br.set.ai.googleD")),
    engine("llm", tt("br.tr.engine.llm"), tt("br.set.ai.llmD")),
    engine("ms", tt("br.tr.engine.ms"), tt("br.set.ai.msD")),
    h("div", { class: "form-row" }, msKey, msRegion),
    h("h3", {}, tt("br.set.ai.auto")),
    auto,
    h("h3", {}, tt("br.set.ai.names")),
    h("p", { class: "brp-note" }, tt("br.set.ai.namesD")),
    names,
  );
  void check;
  void load();
  return box;
}

/** The names the translator keeps for a site's comic, one `original = translation` a line. */
function editNames(host: string, after: () => void) {
  const s = storyOf(host);
  const area = h("textarea", { class: "inp", rows: 12, spellcheck: false, style: "width: 100%; font-family: var(--mono, monospace)" }, Object.entries(s.names).map(([a, b]) => `${a} = ${b}`).join("\n")) as HTMLTextAreaElement;
  const done = () => {
    const out: Record<string, string> = {};
    for (const line of area.value.split(/\r?\n/)) {
      const m = line.split("=");
      if (m.length >= 2 && m[0].trim() && m.slice(1).join("=").trim()) out[m[0].trim()] = m.slice(1).join("=").trim();
    }
    setStory(host, { names: out, lines: storyOf(host).lines });
    d.close();
    after();
  };
  const d = dialog(tt("br.set.ai.namesT", { host }), h("div", { class: "form" }, h("p", {}, tt("br.set.ai.namesHow")), area), [
    h("button", { class: "btn", onclick: () => d.close() }, tt("br.cancel")),
    h("button", { class: "btn primary", onclick: done }, tt("br.bm.done")),
  ]);
}

function adSection(check: (label: string, on: boolean, set: (v: boolean) => void, note?: string) => HTMLElement): HTMLElement {
  const box = h("div", { class: "brp-ad" });
  const fill = () => {
    const s = A.adState();
    const when = (ms: number | null) => (ms ? new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" }) : tt("br.ad.never"));
    const status = s.updating ? tt("br.ad.updating") : s.offline ? (s.ready ? tt("br.ad.offline") : tt("br.ad.offlineNone")) : !s.ready && s.on ? tt("br.ad.noLists") : "";
    box.replaceChildren(
      check(tt("br.ad.master"), s.on, (v) => void A.setAdblock(v), tt("br.ad.masterD")),
      h("h3", {}, tt("br.ad.lists")),
      ...s.lists.map((l) =>
        check(
          l.name,
          l.on,
          (v) => void A.setAdList(l.id, v),
          `${l.rules ? tt("br.ad.rules", { n: l.rules.toLocaleString() }) + " · " : ""}${tt("br.ad.updated", { when: when(l.updated) })}\n${tt("br.ad.source", { url: l.url, license: l.license })}`,
        ),
      ),
      h(
        "div",
        { class: "form-row" },
        h("button", { class: "btn", disabled: s.updating || !s.on, onclick: () => A.updateLists() }, tt("br.ad.update")),
        status ? h("span", { class: "brp-note" }, status) : null,
      ),
      h("h3", {}, tt("br.ad.allowed")),
      s.allow.length
        ? h(
            "div",
            { class: "brp-perms" },
            ...s.allow.map((site) => h("div", { class: "brp-perm" }, h("span", { class: "brp-title" }, site), iconButton("x", tt("br.ad.allowRemove"), () => void A.setSiteAllowed(site, false)))),
          )
        : h("div", { class: "brp-empty sm" }, tt("br.ad.allowNone")),
    );
  };
  fill();
  let shown = false;
  redrawAd = () => {
    // before the page puts the box in place it is drawn anyway; once taken off, it stops listening
    if (box.isConnected) shown = true;
    else if (shown) return void (redrawAd = null);
    fill();
  };
  void A.startAdblock();
  return box;
}

// the extensions' part of the settings, drawn again when the list changes
function extSection(ctx: PageCtx): HTMLElement {
  const box = h("div", { class: "brp-exts" });
  const fill = () => {
    const list = X.exts();
    box.replaceChildren(
      h(
        "div",
        { class: "form-row" },
        h("button", { class: "btn", onclick: () => void X.addFromFolder() }, tt("br.ext.fromDir")),
        h("button", { class: "btn", onclick: () => void X.addFromCrx() }, tt("br.ext.fromCrx")),
        h("button", { class: "btn", onclick: () => X.addFromStore() }, tt("br.ext.fromStore")),
      ),
      X.extsError()
        ? h("div", { class: "brp-empty sm" }, X.extsError())
        : !X.extsLoaded()
          ? h("div", { class: "brp-empty sm" }, tt("br.ext.loading"))
          : list.length
            ? h(
                "div",
                { class: "brp-perms" },
                ...list.map((e) => {
                  const on = h("input", { type: "checkbox", class: "chk", checked: e.enabled, title: tt("br.ext.onOff"), onchange: () => void X.setExtEnabled(e, on.checked) }) as HTMLInputElement;
                  return h(
                    "div",
                    { class: "brp-ext" },
                    e.icon ? h("img", { class: "brp-ext-ic", src: e.icon, alt: "" }) : h("span", { class: "brp-ext-ic" }),
                    h("span", { class: "brp-ext-t" }, h("b", {}, e.name), h("small", {}, [e.version && `v${e.version}`, e.mv === 2 && tt("br.ext.mv2"), e.description].filter(Boolean).join(" · "))),
                    e.options ? h("button", { class: "btn btn-sm", disabled: !e.enabled, onclick: () => ctx.open(X.extPage(e, e.options), "new") }, tt("br.ext.options")) : null,
                    on,
                    iconButton("trash", tt("br.ext.remove"), () => X.removeExt(e)),
                  );
                }),
              )
            : h("div", { class: "brp-empty sm" }, tt("br.ext.none")),
      h("div", { class: "brp-note" }, tt("br.ext.note")),
    );
  };
  fill();
  let shownOnce = false;
  const stop = X.onExts(() => {
    // once taken off the page, it stops listening
    if (!box.isConnected && shownOnce) return void stop();
    if (box.isConnected) shownOnce = true;
    fill();
  });
  void X.loadExts();
  return box;
}

function settingsPage(el: HTMLElement, ctx: PageCtx) {
  const p = B.prefs();
  const section = (title: string, ...rows: (HTMLElement | null)[]) => h("section", { class: "brp-sec" }, h("h2", {}, title), ...rows);
  const check = (label: string, on: boolean, set: (v: boolean) => void, note?: string) => {
    const b = h("input", { type: "checkbox", class: "chk", checked: on, onchange: () => set(b.checked) }) as HTMLInputElement;
    return h("label", { class: "brp-chk" }, b, h("span", {}, h("b", {}, label), note ? h("small", {}, note) : null));
  };
  const radio = <T extends string>(name: string, value: T, cur: T, label: string, set: (v: T) => void, extra?: HTMLElement) =>
    h("label", { class: "brp-chk" }, h("input", { type: "radio", name, checked: value === cur, onchange: () => set(value) }), h("span", {}, h("b", {}, label)), extra ?? null);

  // search engine: one of the list, or one's own address with %s
  const eng = B.engine();
  const known = B.ENGINES.some(([, u]) => u === eng);
  const custom = h("input", { class: "inp grow", value: known ? "" : eng, placeholder: "https://example.com/search?q=%s", spellcheck: false, hidden: known }) as HTMLInputElement;
  const engSel = h("select", { class: "sel" }, ...B.ENGINES.map(([n, u]) => h("option", { value: u }, n)), h("option", { value: "custom" }, tt("br.set.custom"))) as HTMLSelectElement;
  engSel.value = known ? eng : "custom";
  engSel.addEventListener("change", () => {
    custom.hidden = engSel.value !== "custom";
    if (engSel.value !== "custom") B.setEngine(engSel.value);
    else custom.focus();
  });
  custom.addEventListener("change", () => {
    const v = custom.value.trim();
    if (B.validEngine(v)) B.setEngine(v);
    else toast(tt("br.set.customBad"), "error");
  });

  const homeInp = h("input", { class: "inp grow", value: p.home, placeholder: "https://…", spellcheck: false, hidden: !p.home }) as HTMLInputElement;
  homeInp.addEventListener("change", () => {
    const v = homeInp.value.trim();
    if (!v || /^https?:\/\//i.test(v)) B.setPrefs({ home: v });
    else B.setPrefs({ home: (homeInp.value = `https://${v}`) });
  });
  const setHome = (k: "newtab" | "page") => {
    homeInp.hidden = k === "newtab";
    if (k === "newtab") B.setPrefs({ home: "" });
    else homeInp.focus();
  };

  const dirInp = h("input", { class: "inp grow", value: p.dlDir, placeholder: tt("br.set.dlDefault"), readonly: true }) as HTMLInputElement;
  const pickDir = async () => {
    const d = (await open({ directory: true, defaultPath: dirInp.value || undefined })) as string | null;
    if (d) B.setPrefs({ dlDir: (dirInp.value = d) });
  };

  const perms = h("div", { class: "brp-perms" });
  const loadPerms = async () => {
    let list: { origin: string; kind: string; allow: boolean }[] = [];
    try {
      list = await invoke("browser_permissions_list");
    } catch {}
    if (!list.length) return void perms.replaceChildren(h("div", { class: "brp-empty sm" }, tt("br.set.permsNone")));
    perms.replaceChildren(
      ...list.map((x) =>
        h(
          "div",
          { class: "brp-perm" },
          h("span", { class: "brp-title" }, hostOf(x.origin)),
          h("span", { class: "brp-host" }, `${tt(`br.permName.${PERM_KINDS.includes(x.kind) ? x.kind : "other"}`)}: ${x.allow ? tt("br.set.allowed") : tt("br.set.blocked")}`),
          iconButton("x", tt("br.set.forget"), () => void invoke("browser_permission_forget", { url: x.origin, kind: x.kind }).then(loadPerms)),
        ),
      ),
    );
  };

  el.replaceChildren(
    h(
      "div",
      { class: "brp brp-set" },
      h("div", { class: "brp-head" }, icon("settings", 22), h("h1", {}, tt("br.page.settings"))),
      section(tt("br.set.search"), h("div", { class: "form-row" }, engSel, custom), check(tt("br.set.suggest"), p.suggest, (v) => B.setPrefs({ suggest: v }), tt("br.set.suggestD"))),
      section(
        tt("br.set.home"),
        radio("br-home", "newtab", p.home ? "page" : "newtab", tt("br.set.homeNew"), setHome),
        radio("br-home", "page", p.home ? "page" : "newtab", tt("br.set.homePage"), setHome, homeInp),
      ),
      section(
        tt("br.set.startup"),
        ...(["restore", "newtab", "home"] as const).map((k) => radio("br-start", k, p.startup, tt(`br.set.start.${k}`), (v) => B.setPrefs({ startup: v }))),
      ),
      section(
        tt("br.dl.title"),
        h("div", { class: "form-row" }, dirInp, h("button", { class: "btn", onclick: () => void pickDir() }, tt("br.set.change")), h("button", { class: "btn", disabled: !p.dlDir, onclick: () => B.setPrefs({ dlDir: (dirInp.value = "") }) }, tt("br.set.reset"))),
        check(tt("br.set.dlAsk"), p.dlAsk, (v) => B.setPrefs({ dlAsk: v })),
      ),
      section(
        tt("br.set.fill"),
        check(tt("br.set.passwords"), p.passwords, (v) => B.setPrefs({ passwords: v }), tt("br.set.passwordsD")),
        check(tt("br.set.autofill"), p.autofill, (v) => B.setPrefs({ autofill: v })),
      ),
      section(tt("br.set.ai"), aiSection(check)),
      section(tt("br.ad.title"), adSection(check)),
      section(tt("br.ext.title"), extSection(ctx)),
      section(tt("br.set.perms"), perms),
      section(
        tt("br.set.privacy"),
        h("div", { class: "form-row" }, h("button", { class: "btn", onclick: () => clearData(ctx) }, tt("br.clear.open"))),
      ),
      section(
        tt("br.page.bookmarks"),
        check(tt("br.set.bar"), p.bar, (v) => {
          B.setPrefs({ bar: v });
          window.dispatchEvent(new Event("nv-browser-bar"));
        }),
        h("div", { class: "form-row" }, h("button", { class: "btn", onclick: () => void importDialog() }, tt("br.bm.import")), h("button", { class: "btn", onclick: () => void exportBookmarks() }, tt("br.bm.export"))),
      ),
      section(
        tt("br.set.tabs"),
        check(tt("br.set.sleep"), p.sleep, (v) => B.setPrefs({ sleep: v }), tt("br.set.sleepD")),
        check(tt("br.set.appLinks"), p.appLinks, (v) => B.setPrefs({ appLinks: v }), tt("br.set.appLinksD")),
        h("div", { class: "form-row" }, h("button", { class: "btn", onclick: () => ctx.importTabs() }, tt("br.tabsIn.open"))),
        h("p", { class: "brp-note" }, tt("br.set.profileD")),
      ),
    ),
  );
  void loadPerms();
}
