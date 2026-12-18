// A talk with the Assistant as the person sees it: the messages (Markdown, code with a Copy button, pictures, the
// tools' lines that open to show what was called and what came back, the model's reasoning folded under "Thought…"),
// a question waiting for the person's yes, and the box to write in. The Assistant's tab and the Browser's side panel
// each make one; both show the same talk.
import { invoke } from "../applog";
import { api } from "../backend";
import { aiPrefs } from "../browser/ai";
import { t, type I18nKey } from "../i18n";
import { h, icon, iconButton, toast } from "../ui";
import { addViewer, asst, asstReady, onAsst, revOf, send, stop, type Origin } from "./chat";
import { picUrl, type Entry } from "./store";
import type { Shown } from "./tools";

const tt = (k: string, p?: Record<string, string | number>) => t(k as I18nKey, p);

// ------------------------------------------------------------------ Markdown (what models write)
const copyText = (s: string) => void navigator.clipboard.writeText(s).then(() => toast(t("as.copied")), () => {});
export function md(text: string): HTMLElement {
  const box = h("div", { class: "as-md" });
  const parts = text.split(/^```[^\n]*\n?/m);
  parts.forEach((part, i) => {
    if (i % 2) {
      const code = part.replace(/\n$/, "");
      return void box.append(h("div", { class: "as-code" }, h("pre", {}, h("code", {}, code)), iconButton("copy", t("as.copy"), () => copyText(code), "as-code-copy")));
    }
    let list: HTMLElement | null = null;
    let quote: HTMLElement | null = null;
    for (const line of part.split("\n")) {
      const li = line.match(/^\s*([-*•]|\d+[.)])\s+(.*)/);
      if (li) {
        const ordered = /\d/.test(li[1]);
        if (!list || (list.tagName === "OL") !== ordered) box.append((list = h(ordered ? "ol" : "ul", {})));
        list.append(h("li", {}, ...inline(li[2])));
        quote = null;
        continue;
      }
      list = null;
      const q = line.match(/^>\s?(.*)/);
      if (q) {
        if (!quote) box.append((quote = h("blockquote", {})));
        quote.append(h("p", {}, ...inline(q[1])));
        continue;
      }
      quote = null;
      if (!line.trim()) continue;
      if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
        box.append(h("hr", {}));
        continue;
      }
      const head = line.match(/^(#{1,4})\s+(.*)/);
      box.append(head ? h(head[1].length < 3 ? "h3" : "h4", {}, ...inline(head[2])) : h("p", {}, ...inline(line)));
    }
  });
  return box;
}
function inline(s: string): (string | HTMLElement)[] {
  const out: (string | HTMLElement)[] = [];
  const re = /\*\*([^*]+)\*\*|`([^`]+)`|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)|(?<![\w*])\*([^*\s][^*]*)\*(?!\w)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;
  let at = 0;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    if (m.index > at) out.push(s.slice(at, m.index));
    if (m[1]) out.push(h("b", {}, m[1]));
    else if (m[2]) out.push(h("code", {}, m[2]));
    else if (m[5]) out.push(h("i", {}, m[5]));
    else {
      const url = m[4] ?? m[6];
      out.push(h("a", { href: url, title: url, onclick: (e: MouseEvent) => (e.preventDefault(), void api.openUrl(url)) }, m[3] ?? url));
    }
    at = m.index + m[0].length;
  }
  if (at < s.length) out.push(s.slice(at));
  return out;
}

// ------------------------------------------------------------------ one entry
const pretty = (s: string) => {
  try {
    return JSON.stringify(JSON.parse(s), null, 1);
  } catch {
    return s;
  }
};
function entryEl(e: Entry, last: boolean, openSettings: () => void): HTMLElement | null {
  if (e.role === "user") {
    if (e.nudge) return h("div", { class: "as-nudge" }, t("as.nudge"));
  }
  if (e.role === "assistant" && e.note) return h("div", { class: "as-nudge" }, e.text);
  if (e.role === "user") {
    return h(
      "div",
      { class: "as-msg me" },
      e.text ? h("div", { class: "as-text" }, e.text) : null,
      e.images?.length ? h("div", { class: "as-pics" }, ...e.images.map((src) => h("img", { src, alt: "" }))) : null,
      e.tab ? h("div", { class: "as-from", title: e.tab.url }, icon("globe", 11), e.tab.title || e.tab.url) : null,
      e.auto ? h("div", { class: "as-from" }, t("as.autoChip")) : null,
    );
  }
  if (e.role === "tool") {
    const running = !e.result && asst.busy();
    const step = h(
      "details",
      { class: `as-tool${e.ok ? "" : " bad"}${running ? " run" : ""}` },
      h("summary", {}, running ? h("span", { class: "as-spin" }) : icon(e.ok ? "wand" : "warn", 12), h("span", {}, e.line || e.name)),
      h("div", { class: "as-tool-body" }, h("div", { class: "as-tool-k" }, e.name), h("pre", {}, pretty(e.args || "{}")), e.result ? h("pre", {}, e.result.length > 4000 ? `${e.result.slice(0, 4000)}…` : e.result) : null, e.image ? h("img", { src: picUrl(e.image), alt: "" }) : null),
    );
    // a picture the Assistant showed the person: in sight, not folded with the step
    return e.shown ? h("div", { class: "as-showstep" }, step, shownEl(e.shown)) : step;
  }
  const working = last && asst.busy() && !e.text && !e.error;
  const kids: (HTMLElement | null)[] = [];
  if (e.think) kids.push(h("details", { class: "as-think" }, h("summary", {}, working && !e.text ? t("as.thinking") : t("as.thought")), h("div", {}, e.think)));
  if (e.text) kids.push(md(e.text));
  else if (working && !e.think) kids.push(h("span", { class: "as-dots" }, h("i"), h("i"), h("i")));
  if (e.error === "notools") kids.push(h("div", { class: "as-err" }, h("p", {}, t("as.err.notools")), h("button", { class: "btn btn-sm", onclick: openSettings }, t("as.err.pick"))));
  else if (e.error === "autosteps") kids.push(h("div", { class: "as-err" }, t("as.err.autosteps")));
  else if (e.error === "steps") kids.push(h("div", { class: "as-err" }, h("p", {}, t("as.err.steps")), last ? h("button", { class: "btn btn-sm", onclick: () => void send(t("as.goOn")) }, t("as.goOnBtn")) : null));
  else if (e.error) {
    const server = /models|connect|did not answer|could not resolve|refused/i.test(e.error);
    kids.push(h("div", { class: "as-err" }, h("p", {}, server ? t("as.err.server", { base: aiPrefs().base }) : t("as.err.failed")), h("small", {}, e.error), server ? h("button", { class: "btn btn-sm", onclick: openSettings }, t("as.err.pick")) : null));
  }
  if (e.stopped) kids.push(h("div", { class: "as-stopped" }, t("as.stopped")));
  if (!kids.length) return null;
  const text = e.text;
  return h("div", { class: "as-msg ai" }, ...kids, text && !(last && asst.busy()) ? iconButton("copy", t("as.copy"), () => copyText(text), "as-copy") : null);
}

/** A picture the Assistant showed: in the talk at a readable size, full size on a click. */
function shownEl(s: Shown): HTMLElement {
  const img = h("img", { src: s.src, alt: s.caption ?? "", loading: "lazy" });
  return h(
    "figure",
    { class: "as-shown", tabindex: 0, role: "button", title: s.path ?? s.caption ?? "", onclick: () => viewPicture(s), onkeydown: (e: KeyboardEvent) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), viewPicture(s)) },
    img,
    s.caption ? h("figcaption", {}, s.caption) : null,
  );
}

/** The picture over the whole window; a click on the dark or Esc closes it. */
function viewPicture(s: Shown) {
  const back = document.activeElement as HTMLElement | null;
  const close = () => {
    box.remove();
    document.removeEventListener("keydown", onKey, true);
    back?.focus?.();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    close();
  };
  const bar = h(
    "div",
    { class: "as-viewer-bar" },
    s.caption ? h("span", {}, s.caption) : h("span"),
    s.path ? h("button", { class: "btn btn-sm", onclick: () => void invoke("assistant_open", { target: s.path }).catch((e) => toast(String(e))) }, t("as.shown.open")) : null,
    iconButton("x", t("as.shown.close"), close),
  );
  const box = h("div", { class: "as-viewer", role: "dialog", "aria-modal": "true", "aria-label": s.caption ?? "", onclick: (e: MouseEvent) => e.target === box && close() }, h("img", { src: s.src, alt: s.caption ?? "" }), bar);
  document.body.append(box);
  document.addEventListener("keydown", onKey, true);
  (bar.querySelector("button:last-child") as HTMLElement | null)?.focus();
}

// ------------------------------------------------------------------ the whole talk and its box
export interface TalkView {
  el: HTMLElement;
  focus(): void;
  /** puts words in the box (a chip, the page's menu) and sends them */
  ask(text: string): void;
}
export function buildTalk(o: { origin: () => Origin; shown: () => boolean; openSettings: () => void; hello: () => HTMLElement; compact?: boolean }): TalkView {
  const list = h("div", { class: "as-list", role: "log", "aria-live": "polite" });
  const input = h("textarea", { class: "as-in", rows: 1, placeholder: t("as.ph"), spellcheck: true }) as HTMLTextAreaElement;
  const pics: string[] = [];
  const picsEl = h("div", { class: "as-attach", hidden: true });
  const file = h("input", { type: "file", multiple: true, hidden: true, accept: "image/*,.txt,.md,.json,.csv,.log,.xml,.html,.css,.js,.ts,.py,.rs,.yaml,.yml,.ini,.srt" }) as HTMLInputElement;
  const sendBtn = h("button", { class: "as-send", type: "button" }) as HTMLButtonElement;
  const shownEls = new Map<Entry, { el: HTMLElement | null; rev: number; last: boolean }>();
  let shownChat = "";
  let askEl: HTMLElement | null = null;

  const fit = () => {
    input.style.height = "auto";
    input.style.height = `${Math.min(o.compact ? 160 : 220, input.scrollHeight)}px`;
  };
  const drawPics = () => {
    picsEl.hidden = !pics.length;
    picsEl.replaceChildren(...pics.map((src, i) => h("span", { class: "as-attach-pic" }, h("img", { src, alt: "" }), iconButton("x", t("as.unattach"), () => (pics.splice(i, 1), drawPics())))));
  };
  const drawButton = () => {
    const b = asst.busy();
    sendBtn.replaceChildren(icon(b ? "square" : "send", 15));
    sendBtn.title = b ? t("as.stop") : t("as.send");
    sendBtn.setAttribute("aria-label", sendBtn.title);
    sendBtn.classList.toggle("stop", b);
  };
  const go = () => {
    // /clear works while it is busy too (it stops it)
    if (asst.busy() && !/^\s*\/clear\s*$/i.test(input.value)) return;
    const text = input.value;
    if (!text.trim() && !pics.length) return;
    const images = pics.splice(0);
    input.value = "";
    fit();
    drawPics();
    void send(text, { images, origin: o.origin() });
  };
  sendBtn.addEventListener("click", () => (asst.busy() ? stop() : go()));
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      go();
    }
    // the Browser's keys and the editor's shortcuts stay out of the box
    e.stopPropagation();
  });
  input.addEventListener("input", fit);
  input.addEventListener("paste", (e) => {
    const items = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith("image/"));
    if (items.length) {
      e.preventDefault();
      void attach(items);
    }
  });
  file.addEventListener("change", () => {
    void attach([...(file.files ?? [])]);
    file.value = "";
  });
  /** pictures go along as pictures (made smaller), text files into the box */
  async function attach(files: File[]) {
    for (const f of files.slice(0, 8)) {
      if (f.type.startsWith("image/")) pics.push(await shrink(f));
      else if (f.size <= 200_000) input.value += `${input.value ? "\n\n" : ""}${f.name}:\n\`\`\`\n${(await f.text()).replace(/```/g, "ˋˋˋ")}\n\`\`\`\n`;
      else toast(t("as.tooBig", { name: f.name }), "error");
    }
    drawPics();
    fit();
    input.focus();
  }

  const scrolledDown = () => list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  function draw(full = false) {
    const c = asst.current();
    const down = scrolledDown();
    if (!c || full || c.id !== shownChat) {
      shownEls.clear();
      list.replaceChildren();
      shownChat = c?.id ?? "";
    }
    const msgs = c?.messages ?? [];
    if (!msgs.length) {
      if (!list.querySelector(".as-hello")) list.replaceChildren(o.hello());
    } else list.querySelector(".as-hello")?.remove();
    let prev: HTMLElement | null = null;
    msgs.forEach((m, i) => {
      const last = i === msgs.length - 1 || (m.role === "assistant" && msgs.slice(i + 1).every((x) => x.role === "tool"));
      const had = shownEls.get(m);
      let el = had?.el ?? null;
      if (!had || had.rev !== revOf(m) || had.last !== last || (m.role === "tool" && !m.result)) {
        const fresh = entryEl(m, last, o.openSettings);
        if (el && fresh) el.replaceWith(fresh);
        else if (el) el.remove();
        else if (fresh) (prev ? prev.after(fresh) : list.prepend(fresh));
        el = fresh;
        shownEls.set(m, { el, rev: revOf(m), last });
      }
      if (el) prev = el;
    });
    // the question waiting for the person's yes, at the end of the talk
    const q = asst.asking();
    askEl?.remove();
    askEl = null;
    if (q && o.shown()) {
      askEl = h(
        "div",
        { class: "as-ask mcp-ask mcp-own", role: "alertdialog", "aria-label": t("mcp.ask") },
        h("b", {}, icon("warn", 13), t("mcp.ask")),
        h("p", {}, q.what),
        h("div", { class: "as-ask-btns" }, h("button", { class: "btn", onclick: () => q.answer(false) }, t("mcp.deny")), h("button", { class: "btn primary", onclick: () => q.answer(true) }, t("mcp.allow"))),
      );
      list.append(askEl);
    }
    if (down || askEl) list.scrollTop = list.scrollHeight;
    drawButton();
  }
  onAsst((e) => {
    if (e === "chats") return;
    draw(e === "chat");
  });
  addViewer(o.shown);
  void asstReady().then(() => draw(true));

  const el = h(
    "div",
    { class: `as-talk${o.compact ? " compact" : ""}` },
    list,
    h(
      "div",
      { class: "as-box" },
      picsEl,
      h("div", { class: "as-row" }, iconButton("paperclip", t("as.attach"), () => file.click(), "as-clip"), input, sendBtn),
      file,
    ),
  );
  drawButton();
  return {
    el,
    focus: () => setTimeout(() => input.focus(), 0),
    ask(text: string) {
      if (asst.busy()) return;
      input.value = text;
      go();
    },
  };
}

/** a picture made no bigger than the model needs (1600 px), as a data URL */
function shrink(f: File): Promise<string> {
  return new Promise((done, fail) => {
    const url = URL.createObjectURL(f);
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(img.naturalWidth * k));
      c.height = Math.max(1, Math.round(img.naturalHeight * k));
      c.getContext("2d")!.drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      done(f.type === "image/png" && k === 1 && f.size < 1_500_000 ? c.toDataURL("image/png") : c.toDataURL("image/jpeg", 0.88));
    };
    img.onerror = () => (URL.revokeObjectURL(url), fail(new Error(f.name)));
    img.src = url;
  });
}
