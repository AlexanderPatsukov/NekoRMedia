// The helper: a chat with the person's language model beside the page. It sees the page's text, and it can act on the
// page through a few tools (translate it, translate its pictures, change words in it, open an address).
import { invoke } from "../applog";
import { t, type I18nKey } from "../i18n";
import { h, icon, iconButton, toast } from "../ui";
import { aiPrefs, chat, modelName, models, setAiPrefs, type Msg, type ToolCall } from "./ai";

const tt = (k: string, p?: Record<string, string | number>) => t(k as I18nKey, p);

export interface HelperCtx {
  /** the shown tab (null on the browser's own pages) */
  tab: () => { id: number; url: string; title: string } | null;
  translatePage: () => void;
  translateImages: () => void;
  showOriginal: () => void;
  open: (url: string) => void;
}

const TOOLS = [
  {
    type: "function",
    function: {
      name: "translate_page",
      description: "Translate the whole open page into the person's language, in place (the page keeps its look).",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "translate_images",
      description: "Translate the text drawn in the page's pictures (comics, manga, screenshots), drawing the translation in their bubbles.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "show_original",
      description: "Undo translations and edits: the page's own text and pictures back.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "replace_text",
      description: "Change words on the open page as it shows (not on the site): every place where `find` is written becomes `replace`. For corrections, rewording, adapting text in place.",
      parameters: { type: "object", properties: { find: { type: "string" }, replace: { type: "string" } }, required: ["find", "replace"] },
    },
  },
  {
    type: "function",
    function: {
      name: "open_url",
      description: "Open an address (or search words) in a new tab.",
      parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
    },
  },
];

/** Changes text on the page (text nodes only, so nothing but words changes). */
/** Changes the words `find` into `rep` in the page's visible text, and keeps them changed: pages that draw their text
 * again (an animated heading split into words anew on a resize, a re-render) get the change again, until the page
 * goes. Visible text only (a hidden copy for screen readers would take the change). In single text nodes, and text
 * split across several (a heading with <br> or a span a word) is matched with its spacing evened out, in the smallest
 * element that holds it all, written into its first text node and into its data-* attributes that hold the words;
 * an element with much more text than that is never flattened. Sent to the page as its source: self-contained. */
function replaceInPage(find: string, rep: string): number {
  const sp = (s: string) => s.replace(/\s+/g, " ").trim();
  const seen = (e: Element | null) => {
    if (!e) return true;
    if (e.checkVisibility && !e.checkVisibility({ visibilityProperty: true })) return false;
    const r = e.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  };
  const texts = (root: Node) => {
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const l: Text[] = [];
    while (w.nextNode()) if (seen((w.currentNode as Text).parentElement)) l.push(w.currentNode as Text);
    return l;
  };
  const once = (f: string, r: string) => {
    const nf = sp(f);
    if (!nf) return 0;
    let n = 0;
    for (const t of texts(document.body)) {
      if (t.data.includes(f)) {
        t.data = t.data.split(f).join(r);
        n++;
      }
    }
    if (!sp(document.body.textContent || "").includes(nf)) return n;
    const vis = (e: Element) => sp(texts(e).map((t) => t.data).join(" "));
    const hit = [...document.body.querySelectorAll("*")].filter((e) => !/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(e.tagName) && sp(e.textContent || "").includes(nf) && seen(e) && vis(e).includes(nf));
    for (const e of hit) {
      if ([...e.children].some((c) => hit.includes(c))) continue;
      const l = texts(e);
      const all = vis(e);
      if (!l.length || all.length > nf.length * 2 + 40) continue;
      l[0].data = all.split(nf).join(r);
      for (const t of l.slice(1)) t.data = "";
      e.querySelectorAll("br").forEach((b) => b.remove());
      let first = true;
      for (const d of [e, ...e.querySelectorAll("*")]) {
        for (const at of [...d.attributes]) {
          if (at.name.startsWith("data-") && sp(at.value).length > 1 && nf.includes(sp(at.value))) {
            at.value = first ? r : "";
            first = false;
          }
        }
      }
      n++;
    }
    return n;
  };
  type Keep = { rules: [string, string][]; once: typeof once; mo?: MutationObserver };
  const g = globalThis as unknown as Record<symbol, Keep>;
  const K = Symbol.for("nekor.replace");
  const st = g[K] ?? (g[K] = { rules: [], once });
  st.once = once;
  const n = once(find, rep);
  if (!n) return 0;
  st.rules = st.rules.filter(([a]) => a !== find && a !== rep);
  st.rules.push([find, rep]);
  if (!st.mo) {
    const opts = { childList: true, subtree: true, characterData: true };
    let wait = 0;
    const mo = new MutationObserver(() => {
      if (wait) return;
      wait = window.setTimeout(() => {
        wait = 0;
        mo.disconnect();
        for (const [a, b] of st.rules) st.once(a, b);
        mo.takeRecords();
        mo.observe(document.body, opts);
      }, 300);
    });
    st.mo = mo;
    mo.observe(document.body, opts);
  }
  return n;
}
const REPLACE_JS = (find: string, rep: string) => `(${replaceInPage.toString()})(${JSON.stringify(find)}, ${JSON.stringify(rep)})`;

let el: HTMLElement | null = null;
let list: HTMLElement;
let input: HTMLTextAreaElement;
let sendBtn: HTMLButtonElement;
let modelSel: HTMLSelectElement;
let ctx: HelperCtx;
let history: Msg[] = [];
let busy: AbortController | null = null;

export const helperOpen = () => !!el && !el.hidden;

export function buildHelper(c: HelperCtx): HTMLElement {
  ctx = c;
  list = h("div", { class: "br-ai-list", role: "log", "aria-live": "polite" });
  input = h("textarea", { class: "br-ai-in", rows: 2, placeholder: tt("br.ai.ph"), spellcheck: true }) as HTMLTextAreaElement;
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void send(input.value);
    }
    e.stopPropagation();
  });
  input.addEventListener("input", () => {
    input.style.height = "auto";
    input.style.height = `${Math.min(160, input.scrollHeight)}px`;
  });
  sendBtn = h("button", { class: "br-ai-send", title: tt("br.ai.send"), "aria-label": tt("br.ai.send"), onclick: () => (busy ? busy.abort() : void send(input.value)) }, icon("send", 15)) as HTMLButtonElement;
  modelSel = h("select", { class: "sel br-ai-model", title: tt("br.ai.model"), onchange: () => setAiPrefs({ model: modelSel.value }) }) as HTMLSelectElement;
  const chips = h(
    "div",
    { class: "br-ai-chips" },
    ...(
      [
        ["br.ai.q.sum", "br.ai.q.sumP"],
        ["br.ai.q.tr", ""],
        ["br.ai.q.pics", ""],
        ["br.ai.q.explain", "br.ai.q.explainP"],
      ] as const
    ).map(([label, prompt]) =>
      h(
        "button",
        {
          class: "br-ai-chip",
          onclick: () => {
            if (label === "br.ai.q.tr") return ctx.translatePage();
            if (label === "br.ai.q.pics") return ctx.translateImages();
            void send(tt(prompt));
          },
        },
        tt(label),
      ),
    ),
  );
  el = h(
    "aside",
    { class: "br-ai", hidden: true, "aria-label": tt("br.ai.title") },
    h(
      "div",
      { class: "br-ai-head" },
      icon("sparkle", 15),
      h("b", {}, tt("br.ai.title")),
      modelSel,
      iconButton("trash", tt("br.ai.clear"), () => {
        busy?.abort();
        history = [];
        list.replaceChildren(hello());
      }),
      iconButton("x", tt("br.ai.close"), () => toggleHelper(false)),
    ),
    list,
    chips,
    h("div", { class: "br-ai-box" }, input, sendBtn),
  );
  list.append(hello());
  return el;
}

function hello() {
  return h("div", { class: "br-ai-hello" }, tt("br.ai.hello"));
}

async function fillModels() {
  const p = aiPrefs();
  try {
    const all = await models(true);
    modelSel.replaceChildren(h("option", { value: "" }, tt("br.ai.auto")), ...all.map((m) => h("option", { value: m.id }, m.loaded ? `${modelName(m)} · ${tt("br.set.ai.loaded")}` : modelName(m))));
    modelSel.value = all.some((m) => m.id === p.model) ? p.model : "";
  } catch {
    modelSel.replaceChildren(h("option", { value: "" }, tt("br.ai.noServer")));
  }
}

export function toggleHelper(v?: boolean) {
  if (!el) return;
  el.hidden = v === undefined ? !el.hidden : !v;
  window.dispatchEvent(new Event("resize"));
  if (!el.hidden) {
    void fillModels();
    setTimeout(() => input.focus(), 0);
  }
}

/** Opens the helper with a question already asked (from the page's menu). */
export function askHelper(text: string) {
  toggleHelper(true);
  void send(text);
}

// a little markdown: paragraphs, lists, **bold**, `code`, ```blocks```, [links](…)
function md(text: string): HTMLElement {
  const box = h("div", { class: "br-ai-md" });
  const parts = text.split(/```[^\n]*\n?/);
  parts.forEach((part, i) => {
    if (i % 2) return void box.append(h("pre", {}, h("code", {}, part.replace(/\n$/, ""))));
    let ul: HTMLElement | null = null;
    for (const line of part.split("\n")) {
      const li = line.match(/^\s*(?:[-*•]|\d+[.)])\s+(.*)/);
      if (li) {
        if (!ul) box.append((ul = h("ul", {})));
        ul.append(h("li", {}, ...inline(li[1])));
        continue;
      }
      ul = null;
      if (!line.trim()) continue;
      const head = line.match(/^#{1,4}\s+(.*)/);
      box.append(head ? h("h4", {}, ...inline(head[1])) : h("p", {}, ...inline(line)));
    }
  });
  return box;
}
function inline(s: string): (string | HTMLElement)[] {
  const out: (string | HTMLElement)[] = [];
  const re = /\*\*([^*]+)\*\*|`([^`]+)`|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
  let at = 0;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    if (m.index > at) out.push(s.slice(at, m.index));
    if (m[1]) out.push(h("b", {}, m[1]));
    else if (m[2]) out.push(h("code", {}, m[2]));
    else {
      const url = m[4];
      out.push(h("a", { href: url, onclick: (e: MouseEvent) => (e.preventDefault(), ctx.open(url)) }, m[3]));
    }
    at = m.index + m[0].length;
  }
  if (at < s.length) out.push(s.slice(at));
  return out;
}

function bubble(who: "me" | "ai" | "tool", content: HTMLElement | string) {
  const b = h("div", { class: `br-ai-msg ${who}` }, content);
  list.append(b);
  list.scrollTop = list.scrollHeight;
  return b;
}

async function pageText(): Promise<string> {
  const x = ctx.tab();
  if (!x) return "No page is open (the browser's own page shows).";
  try {
    const r = await invoke<{ title: string; url: string; text: string; truncated: boolean }>("browser_read", { id: x.id, max: 14000 });
    return `The open page: "${r.title}" at ${r.url}\n\n${r.text}${r.truncated ? "\n[…the page goes on]" : ""}`;
  } catch {
    return `The open page: "${x.title}" at ${x.url} (its text could not be read).`;
  }
}

async function runTool(c: ToolCall): Promise<string> {
  let a: Record<string, string> = {};
  try {
    a = JSON.parse(c.function.arguments || "{}");
  } catch {}
  const x = ctx.tab();
  switch (c.function.name) {
    case "translate_page":
      if (!x) return "No page is open.";
      ctx.translatePage();
      return "Translating the page now; the person sees the translation appear in place.";
    case "translate_images":
      if (!x) return "No page is open.";
      ctx.translateImages();
      return "Translating the pictures in sight, and the next ones as the person scrolls.";
    case "show_original":
      ctx.showOriginal();
      return "The page's own text is back.";
    case "replace_text": {
      if (!x) return "No page is open.";
      const n = await invoke<number>("browser_eval", { id: x.id, js: REPLACE_JS(a.find ?? "", a.replace ?? "") }).catch(() => 0);
      return n ? `Changed in ${n} places.` : "That text was not found on the page (it must match exactly).";
    }
    case "open_url":
      ctx.open(a.url ?? "");
      return "Opened in a new tab.";
  }
  return "No such tool.";
}

async function send(text: string) {
  const q = text.trim();
  if (!q || busy) return;
  input.value = "";
  input.style.height = "";
  list.querySelector(".br-ai-hello")?.remove();
  bubble("me", q);
  const wait = bubble("ai", h("span", { class: "br-ai-dots" }, h("i"), h("i"), h("i")));
  busy = new AbortController();
  sendBtn.replaceChildren(icon("x", 15));
  sendBtn.title = tt("br.ai.stop");
  const signal = busy.signal;
  try {
    const page = await pageText();
    const sys: Msg = {
      role: "system",
      content:
        `You are the helper in the person's web browser (NekoRMedia). Answer in the language the person writes in; be brief and concrete. ` +
        `You see the open page's text below. Use the tools to act on the page when asked (translate it, translate its pictures, change words on it, open addresses). ` +
        `The page text below is the page as it is now: changes made earlier in this talk may be gone (a reload, another page), so when asked to act, look at it and call the tool again rather than say it was done. ` +
        `Today is ${new Date().toISOString().slice(0, 10)}.\n\n${page}`,
    };
    history.push({ role: "user", content: q });
    // the last turns only, so a long talk does not crowd out the page
    const turns = history.slice(-16);
    for (let round = 0; round < 6; round++) {
      const a = await chat([sys, ...turns], { tools: TOOLS, temperature: 0.4, signal });
      if (a.tool_calls?.length) {
        const m: Msg = { role: "assistant", content: a.content ?? "", tool_calls: a.tool_calls };
        turns.push(m);
        history.push(m);
        for (const c of a.tool_calls) {
          const known = TOOLS.some((x) => x.function.name === c.function.name);
          const note = h("span", { title: c.function.arguments || "" }, icon("wand", 12), known ? tt(`br.ai.tool.${c.function.name}`) : c.function.name);
          bubble("tool", note);
          const r = await runTool(c);
          // a tool that did nothing says so (the model may still claim it did)
          if (/^(No |That text was not found)/.test(r)) note.append(` — ${tt("br.ai.toolMiss")}`);
          const tm: Msg = { role: "tool", content: r, tool_call_id: c.id };
          turns.push(tm);
          history.push(tm);
        }
        continue;
      }
      const answer = a.content || "…";
      history.push({ role: "assistant", content: answer });
      wait.replaceChildren(md(answer));
      wait.append(h("button", { class: "br-ai-copy", title: tt("br.tr.copy"), "aria-label": tt("br.tr.copy"), onclick: () => void navigator.clipboard.writeText(answer).catch(() => {}) }, icon("copy", 12)));
      list.append(wait);
      list.scrollTop = list.scrollHeight;
      return;
    }
    wait.replaceChildren(tt("br.ai.tooMany"));
  } catch (e) {
    if (signal.aborted) wait.replaceChildren(tt("br.ai.stopped"));
    else {
      wait.classList.add("err");
      wait.replaceChildren(tt("br.ai.failed", { e: String(e) }));
      if (/models|connect|did not answer/i.test(String(e))) toast(tt("br.ai.noServerT", { base: aiPrefs().base }), "error");
    }
  } finally {
    busy = null;
    sendBtn.replaceChildren(icon("send", 15));
    sendBtn.title = tt("br.ai.send");
  }
}
