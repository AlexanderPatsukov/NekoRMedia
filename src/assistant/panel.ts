// The Assistant's tab: the talks on the left (new, rename, delete, search), the talk in the middle, its settings on
// the right. The talk itself (chat.ts) is shared with the Browser's side panel.
import { t } from "../i18n";
import { askName, dialog, h, icon, iconButton } from "../ui";
import { asst, asstReady, newChat, onAsst, openChat, removeChat, renameChat } from "./chat";
import { settingsColumn } from "./settings";
import { buildTalk } from "./view";

let root: HTMLElement | null = null;
let shown = false;
let side: HTMLElement;
let search: HTMLInputElement;
let titleEl: HTMLElement;
let setCol: HTMLElement;
let setBtn: HTMLButtonElement;
let talk: ReturnType<typeof buildTalk>;
const SET_KEY = "nv.assistant.settingsOpen";

export const assistantActive = () => shown;

/** the Assistant's greeting, with a few things to ask for a start */
function hello(): HTMLElement {
  return h(
    "div",
    { class: "as-hello" },
    icon("sparkles", 40),
    h("h2", {}, t("as.hello")),
    h("p", {}, t("as.helloD")),
    h("div", { class: "as-chips" }, ...(["as.try.tabs", "as.try.yt", "as.try.state", "as.try.player"] as const).map((k) => h("button", { class: "as-chip", onclick: () => talk.ask(t(k)) }, t(k)))),
  );
}

const day = (ms: number) => {
  const d = new Date(ms);
  const today = new Date();
  return d.toDateString() === today.toDateString() ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : d.toLocaleDateString([], { day: "numeric", month: "short" });
};
function drawList() {
  const q = search.value.trim().toLowerCase();
  const cur = asst.current();
  const list = asst.chats().filter((c) => !q || c.title.toLowerCase().includes(q) || c.text.toLowerCase().includes(q));
  side.replaceChildren(
    ...(list.length
      ? list.map((c) =>
          h(
            "div",
            { class: `as-chat${c.id === cur?.id ? " on" : ""}`, role: "button", tabindex: 0, onclick: () => void openChat(c.id), onkeydown: (e: KeyboardEvent) => e.key === "Enter" && void openChat(c.id) },
            h("span", { class: "as-chat-t" }, c.title || t("as.untitled")),
            h("small", {}, day(c.updated)),
            h(
              "span",
              { class: "as-chat-b" },
              iconButton("pencil", t("as.rename"), (e) => (e.stopPropagation(), void rename(c.id, c.title))),
              iconButton("trash", t("as.delete"), (e) => (e.stopPropagation(), remove(c.id, c.title))),
            ),
          ),
        )
      : [h("div", { class: "as-empty" }, q ? t("as.noFound") : t("as.noChats"))]),
  );
}
async function rename(id: string, title: string) {
  const name = await askName(t("as.rename"), title, t("dlg.ok"), t("dlg.cancel"));
  if (name?.trim()) await renameChat(id, name);
}
function remove(id: string, title: string) {
  const d = dialog(t("as.delete"), h("p", {}, t("as.deleteQ", { title: title || t("as.untitled") })), [
    h("button", { class: "btn", onclick: () => d.close() }, t("dlg.cancel")),
    h("button", { class: "btn primary", onclick: () => (d.close(), void removeChat(id)) }, t("as.delete")),
  ]);
}
function drawHead() {
  const c = asst.current();
  titleEl.textContent = c?.title || t("as.newChat");
}
function toggleSettings(v: boolean = setCol.hidden === true) {
  setCol.hidden = !v;
  setBtn.classList.toggle("on", v);
  try {
    localStorage.setItem(SET_KEY, v ? "1" : "");
  } catch {}
}

export function buildAssistant(): HTMLElement {
  side = h("div", { class: "as-chats" });
  search = h("input", { class: "inp as-search", type: "search", placeholder: t("as.search"), spellcheck: false, oninput: drawList }) as HTMLInputElement;
  titleEl = h("b", { class: "as-title" });
  setCol = h("aside", { class: "as-setcol mcp-own", "aria-label": t("as.settings") }, settingsColumn());
  setBtn = iconButton("settings", t("as.settings"), () => toggleSettings());
  talk = buildTalk({ origin: () => ({ from: "app" }), shown: () => shown, openSettings: () => toggleSettings(true), hello });
  root = h(
    "section",
    { class: "as mcp-own", hidden: true, "aria-label": t("ws.assistant") },
    h("aside", { class: "as-side" }, h("div", { class: "as-side-h" }, h("button", { class: "btn primary as-new", onclick: () => (newChat(), talk.focus()) }, icon("plus", 14), t("as.newChat")), search), side),
    h("main", { class: "as-main" }, h("header", { class: "as-head" }, icon("sparkles", 16), titleEl, setBtn), talk.el),
    setCol,
  );
  toggleSettings(localStorage.getItem(SET_KEY) !== "");
  onAsst((e) => {
    if (e === "chats" || e === "chat") {
      drawList();
      drawHead();
    }
  });
  // the Browser's "model settings" link lands here
  window.addEventListener("nv:assistantSettings", () => toggleSettings(true));
  void asstReady();
  return root;
}

export function showAssistant(v: boolean) {
  if (!root || shown === v) return;
  shown = v;
  root.hidden = !v;
  if (v) {
    drawList();
    drawHead();
    talk.focus();
  }
}
