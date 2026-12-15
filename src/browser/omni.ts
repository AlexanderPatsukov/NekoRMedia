// What the address bar offers while typing: the search or address itself, open tabs, bookmarks, pages from the
// history, and the search engine's own suggestions when the settings allow them. It is drawn over the page, so the page
// is covered (cover.ts) while it is open.
import { invoke } from "../applog";
import { t, type I18nKey } from "../i18n";
import { h, icon, type IconName } from "../ui";
import { coverBrowser, uncoverBrowser } from "./cover";
import * as B from "./store";

const tt = (k: string, p?: Record<string, string | number>) => t(k as I18nKey, p);

export interface OmniCtx {
  input: HTMLInputElement;
  /** the box the list hangs under */
  anchor: HTMLElement;
  /** what the list is placed in */
  host: HTMLElement;
  tabs: () => { id: number; url: string; title: string; private: boolean }[];
  current: () => { id: number; private: boolean } | null;
  /** what was typed: an address or a search */
  go: (text: string, inNew: boolean) => void;
  open: (url: string, inNew: boolean) => void;
  switchTo: (id: number) => void;
}

interface Item {
  kind: "go" | "search" | "tab" | "bookmark" | "history" | "suggest";
  text: string;
  sub: string;
  run: (inNew: boolean) => void;
  url?: string;
}

/** looks like an address rather than words (the Rust side decides for real) */
export const looksLikeUrl = (s: string) => /^[a-z][\w+.-]*:\/\//i.test(s) || (!/\s/.test(s) && /^[^\s/]+\.[a-z]{2,}(:\d+)?(\/|$)/i.test(s)) || /^localhost(:\d+)?(\/|$)/i.test(s);

export function attachOmni(ctx: OmniCtx) {
  let el: HTMLElement | null = null;
  let items: Item[] = [];
  let sel = 0;
  let gen = 0;
  let suggestTimer = 0;
  let engineWords: string[] = [];

  const close = () => {
    if (!el) return;
    el.remove();
    el = null;
    items = [];
    clearTimeout(suggestTimer);
    gen++;
    uncoverBrowser();
  };

  const ICON: Record<Item["kind"], IconName> = { go: "globe", search: "search", tab: "layers", bookmark: "star", history: "history", suggest: "search" };
  function draw() {
    if (!items.length) return close();
    if (!el) {
      el = h("div", { class: "br-omni", role: "listbox" });
      ctx.host.append(el);
      coverBrowser();
    }
    const a = ctx.anchor.getBoundingClientRect();
    const r = ctx.host.getBoundingClientRect();
    el.style.left = `${a.left - r.left}px`;
    el.style.top = `${a.bottom - r.top + 2}px`;
    el.style.width = `${a.width}px`;
    el.replaceChildren(
      ...items.map((it, i) =>
        h(
          "div",
          {
            class: `br-omni-row k-${it.kind}${i === sel ? " on" : ""}`,
            role: "option",
            "aria-selected": i === sel,
            onpointerdown: (e: PointerEvent) => e.preventDefault(),
            onclick: (e: MouseEvent) => pick(i, e.shiftKey || e.ctrlKey),
            onauxclick: (e: MouseEvent) => e.button === 1 && pick(i, true),
            onpointermove: () => {
              if (sel !== i) {
                sel = i;
                draw();
              }
            },
          },
          icon(ICON[it.kind], 14),
          h("span", { class: "br-omni-t" }, it.text),
          it.sub ? h("span", { class: "br-omni-s" }, it.sub) : null,
        ),
      ),
    );
  }
  function pick(i: number, inNew: boolean) {
    const it = items[i];
    close();
    ctx.input.blur();
    it?.run(inNew);
  }

  async function update() {
    const q = ctx.input.value.trim();
    const my = ++gen;
    if (!q) return close();
    const ql = q.toLowerCase();
    const cur = ctx.current();
    const first: Item = looksLikeUrl(q)
      ? { kind: "go", text: q, sub: tt("br.omni.go"), run: (n) => ctx.go(q, n) }
      : { kind: "search", text: q, sub: tt("br.omni.search", { engine: engineName() }), run: (n) => ctx.go(q, n) };
    const seen = new Set<string>();
    const out: Item[] = [first];
    const has = (u: string) => {
      if (seen.has(u)) return true;
      seen.add(u);
      return false;
    };
    const match = (title: string, url: string) => title.toLowerCase().includes(ql) || url.toLowerCase().replace(/^https?:\/\/(www\.)?/, "").includes(ql);
    for (const x of ctx.tabs()) {
      if (out.length >= 4) break;
      if (x.id === cur?.id || !x.url || x.private !== !!cur?.private || !match(x.title, x.url) || has(x.url)) continue;
      out.push({ kind: "tab", text: x.title || x.url, sub: tt("br.omni.tab"), url: x.url, run: () => ctx.switchTo(x.id) });
    }
    for (const b of B.all()) {
      if (out.length >= 8) break;
      if (!b.url || !match(b.title, b.url) || has(b.url)) continue;
      out.push({ kind: "bookmark", text: b.title || b.url, sub: b.url, url: b.url, run: (n) => ctx.open(b.url!, n) });
    }
    let hist: { url: string; title: string }[] = [];
    try {
      hist = await invoke("browser_history_suggest", { typed: q, limit: 8 });
    } catch {}
    if (my !== gen) return;
    for (const v of hist) {
      if (out.length >= 10) break;
      if (has(v.url)) continue;
      out.push({ kind: "history", text: v.title || v.url, sub: v.url, url: v.url, run: (n) => ctx.open(v.url, n) });
    }
    for (const w of engineWords) {
      if (out.length >= 12 || w.toLowerCase() === ql) continue;
      out.push({ kind: "suggest", text: w, sub: "", run: (n) => ctx.go(w, n) });
    }
    items = out;
    sel = Math.min(sel, items.length - 1);
    draw();
    // the engine's suggestions: only when allowed, never in a private tab, after a pause in typing
    clearTimeout(suggestTimer);
    const url = B.prefs().suggest && !cur?.private && !looksLikeUrl(q) ? B.suggestUrl(q) : null;
    if (!url) {
      engineWords = [];
      return;
    }
    suggestTimer = window.setTimeout(async () => {
      try {
        const raw = await invoke<string>("grab_get", { url, referer: "" });
        const v = JSON.parse(raw);
        const words: string[] = Array.isArray(v?.[1]) ? v[1].filter((x: unknown) => typeof x === "string").slice(0, 5) : [];
        if (my !== gen || ctx.input.value.trim() !== q) return;
        engineWords = words;
        void update();
      } catch {}
    }, 250);
  }

  ctx.input.addEventListener("input", () => {
    sel = 0;
    engineWords = [];
    void update();
  });
  // before the bar's own keys (capture), so Enter takes the picked line
  ctx.input.addEventListener(
    "keydown",
    (e) => {
      if (!el) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        sel = (sel + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        draw();
      } else if (e.key === "Enter") {
        e.preventDefault();
        e.stopImmediatePropagation();
        pick(sel, e.altKey || e.shiftKey);
      } else if (e.key === "Escape") {
        e.stopImmediatePropagation();
        close();
      }
    },
    true,
  );
  ctx.input.addEventListener("blur", close);
  window.addEventListener("resize", close);
  return { close };
}

function engineName() {
  const e = B.engine();
  return B.ENGINES.find(([, u]) => u === e)?.[0] ?? (() => {
    try {
      return new URL(e.replace("%s", "x")).host;
    } catch {
      return "";
    }
  })();
}
