// The Assistant beside the page: the same Assistant as in its own tab (the same model, tools and talk), with the
// shown tab put into what it knows. "Open in the Assistant" carries the talk over to its tab.
import { t, type I18nKey } from "../i18n";
import { h, icon, iconButton } from "../ui";
import { newChat } from "../assistant/chat";
import { buildTalk, type TalkView } from "../assistant/view";
import { aiPrefs, modelName, models, setAiPrefs } from "./ai";

const tt = (k: string, p?: Record<string, string | number>) => t(k as I18nKey, p);

export interface HelperCtx {
  /** the shown tab (null on the browser's own pages) */
  tab: () => { id: number; url: string; title: string; private: boolean } | null;
  translatePage: () => void;
  translateImages: () => void;
}

let el: HTMLElement | null = null;
let talk: TalkView;
let modelSel: HTMLSelectElement;
let ctx: HelperCtx;

export const helperOpen = () => !!el && !el.hidden;

function hello() {
  return h(
    "div",
    { class: "as-hello small" },
    h("p", {}, tt("br.ai.hello")),
    h(
      "div",
      { class: "as-chips" },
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
            class: "as-chip",
            onclick: () => {
              if (label === "br.ai.q.tr") return ctx.translatePage();
              if (label === "br.ai.q.pics") return ctx.translateImages();
              talk.ask(tt(prompt));
            },
          },
          tt(label),
        ),
      ),
    ),
  );
}

export function buildHelper(c: HelperCtx): HTMLElement {
  ctx = c;
  modelSel = h("select", { class: "sel br-ai-model", title: tt("br.ai.model"), onchange: () => setAiPrefs({ model: modelSel.value }) }) as HTMLSelectElement;
  talk = buildTalk({ origin: () => ({ from: "browser", tab: ctx.tab() }), shown: helperOpen, openSettings, hello, compact: true });
  el = h(
    "aside",
    { class: "br-ai mcp-own", hidden: true, "aria-label": tt("br.ai.title") },
    h(
      "div",
      { class: "br-ai-head" },
      icon("sparkles", 15),
      h("b", {}, tt("ws.assistant")),
      modelSel,
      iconButton("plus", tt("as.newChat"), () => (newChat(), talk.focus())),
      iconButton("panelRight", tt("as.openTab"), () => window.dispatchEvent(new CustomEvent("nv-workspace", { detail: "assistant" }))),
      iconButton("x", tt("br.ai.close"), () => toggleHelper(false)),
    ),
    talk.el,
  );
  return el;
}

function openSettings() {
  window.dispatchEvent(new CustomEvent("nv-workspace", { detail: "assistant" }));
  window.dispatchEvent(new Event("nv:assistantSettings"));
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
    talk.focus();
  }
}

/** Opens the Assistant beside the page with a question already asked (from the page's menu). */
export function askHelper(text: string) {
  toggleHelper(true);
  talk.ask(text);
}
