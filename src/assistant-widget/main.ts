// The Assistant's widget window (assistant-widget.html; the main window's side is src/assistant/widget.ts).
// Folded it is a round face at the screen's edge that shows what the Assistant does: it breathes while it waits,
// shimmers while it thinks, shows what it works with while it acts, flashes when done, turns red on a failure.
// While it works, the face grows into a capsule with a few words. Unfolded (a click, or the hotkey) it is a small
// talk: the last messages, the answer as it comes, a box to type in, Stop, and the "Allow?" question with its buttons.
// The window is see-through around the face; it is dragged by the face (or the panel's head), sticks to the screen's
// edges, and opens where it was left. Only transform and opacity move, and nothing moves with "reduce motion" on.
// While the voice listens, the face shows a microphone and the capsule a wave with the words heard so far; an ear on
// the face says the wake word is being listened for.
import "@fontsource-variable/inter";
import "./widget.css";
import { emitTo, listen } from "@tauri-apps/api/event";
import { currentMonitor, getCurrentWindow, PhysicalPosition, PhysicalSize, primaryMonitor } from "@tauri-apps/api/window";
import { asstPrefs } from "../assistant/prefs";
import { ASW_CMD, ASW_DO, ASW_FACE as FACE, ASW_POS_KEY, ASW_STATE, type AswAct, type AswCmd, type AswDo, type AswMsg, type AswState, type AswVoice } from "../assistant/wproto";
import { t, type I18nKey } from "../i18n";
import { h, icon, type IconName } from "../ui";

const tt = (k: string, p?: Record<string, string | number>) => t(k as I18nKey, p);
const win = getCurrentWindow();
const send = (c: AswCmd) => void emitTo("main", ASW_CMD, c).catch(() => {});

// ------------------------------------------------------------------ sizes and places (logical pixels)
const CAPSULE = 248;
const PANEL = { w: 360, h: 520 };
/** how near an edge (logical pixels) the face is pulled onto it, and how far from it it then sits */
const SNAP = 28;
const GAP = 8;

interface Area {
  x: number;
  y: number;
  w: number;
  h: number;
  k: number;
}
type Mon = Awaited<ReturnType<typeof primaryMonitor>>;
const areaOf = (m: Mon): Area | null => {
  if (!m) return null;
  const wa = m.workArea ?? { position: m.position, size: m.size };
  return { x: wa.position.x, y: wa.position.y, w: wa.size.width, h: wa.size.height, k: m.scaleFactor || 1 };
};
async function areaHere(): Promise<Area | null> {
  return areaOf(await currentMonitor().catch(() => null)) ?? areaOf(await primaryMonitor().catch(() => null));
}
const savePos = (x: number, y: number) => localStorage.setItem(ASW_POS_KEY, JSON.stringify({ x, y }));

/** which corner stays put when the window grows: the one nearest the screen's edges (so it grows inward) */
let anchor = { right: true, bottom: true };
/** set while the page itself moves or sizes the window (its moves are not the person's drags) */
let moving = 0;
let unfolded = false;
let capsule = false;

/** Sizes the window, keeping the anchored corner where it is and the whole window on its screen. */
async function resize(wl: number, hl: number) {
  moving++;
  try {
    const [pos, size, a] = await Promise.all([win.outerPosition(), win.outerSize(), areaHere()]);
    const k = a?.k ?? (await win.scaleFactor());
    const w = Math.round(wl * k);
    const hh = Math.round(hl * k);
    let x = anchor.right ? pos.x + size.width - w : pos.x;
    let y = anchor.bottom ? pos.y + size.height - hh : pos.y;
    if (a) {
      x = Math.min(Math.max(x, a.x), a.x + a.w - w);
      y = Math.min(Math.max(y, a.y), a.y + a.h - hh);
    }
    await win.setSize(new PhysicalSize(w, hh));
    await win.setPosition(new PhysicalPosition(x, y));
  } catch {
    /* left as it is */
  } finally {
    window.setTimeout(() => moving--, 250);
  }
}

/** The corner to keep, from where the face is on its screen. */
async function takeAnchor() {
  try {
    const [pos, size, a] = await Promise.all([win.outerPosition(), win.outerSize(), areaHere()]);
    if (!a) return;
    anchor = { right: pos.x + size.width / 2 > a.x + a.w / 2, bottom: pos.y + size.height / 2 > a.y + a.h / 2 };
    root.classList.toggle("left", !anchor.right);
  } catch {
    /* the old one */
  }
}

/** The folded face pulled onto a near edge of its screen, and kept there. */
async function snap() {
  if (unfolded) return;
  try {
    const [pos, size, a] = await Promise.all([win.outerPosition(), win.outerSize(), areaHere()]);
    if (!a) return;
    const near = SNAP * a.k;
    const gap = GAP * a.k;
    let { x, y } = pos;
    if (x - a.x < near) x = a.x + gap;
    else if (a.x + a.w - (x + size.width) < near) x = a.x + a.w - size.width - gap;
    if (y - a.y < near) y = a.y + gap;
    else if (a.y + a.h - (y + size.height) < near) y = a.y + a.h - size.height - gap;
    x = Math.min(Math.max(x, a.x), a.x + a.w - size.width);
    y = Math.min(Math.max(y, a.y), a.y + a.h - size.height);
    if (x !== pos.x || y !== pos.y) {
      moving++;
      await win.setPosition(new PhysicalPosition(x, y)).catch(() => {});
      window.setTimeout(() => moving--, 250);
    }
    // kept by its anchored corner as the face alone, so a capsule's width does not move it next time
    const faceW = Math.round(FACE * a.k);
    savePos(anchor.right ? x + size.width - faceW : x, y);
    await takeAnchor();
  } catch {
    /* not kept */
  }
}

let dragTimer = 0;
void win.onMoved(() => {
  if (moving) return;
  window.clearTimeout(dragTimer);
  dragTimer = window.setTimeout(() => void snap(), 300);
});

// ------------------------------------------------------------------ the face
const ACT_ICON: Record<AswAct, IconName> = { browser: "globe", page: "globe", files: "folder", windows: "layout", click: "pointer", keys: "keyboard", look: "eye", shell: "command", pc: "wrench", music: "headphones", app: "wand" };

const core = h("span", { class: "asw-core" });
const ear = h("span", { class: "asw-ear", title: tt("as.wg.wake") }, icon("ear", 10));
const face = h("button", { class: "asw-face", type: "button", "aria-label": tt("ws.assistant") }, h("span", { class: "asw-glow" }), h("span", { class: "asw-ring" }), h("span", { class: "asw-flash" }), core, ear) as HTMLButtonElement;
/** the voice's wave: a few bars that follow the level */
const wave = () => h("span", { class: "asw-wave", "aria-hidden": "true" }, h("i"), h("i"), h("i"), h("i"), h("i"));
const capText = h("span", { class: "asw-cap-t" });
const folded = h("div", { class: "asw-folded" }, face, wave(), capText);

// a press that does not move unfolds; a press that moves drags the window (the face, or the capsule around it)
let down: { x: number; y: number } | null = null;
let dragged = false;
folded.addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  down = { x: e.screenX, y: e.screenY };
  dragged = false;
});
folded.addEventListener("pointermove", (e) => {
  if (!down || dragged || !(e.buttons & 1)) return;
  if (Math.hypot(e.screenX - down.x, e.screenY - down.y) > 4) {
    dragged = true;
    down = null;
    void win.startDragging().catch(() => {});
  }
});
folded.addEventListener("pointerup", () => {
  if (down && !dragged) void unfold(true);
  down = null;
});
face.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    void unfold(true);
  }
});

// ------------------------------------------------------------------ the panel
const dot = h("span", { class: "asw-dot" });
const title = h("b", { class: "asw-title", "data-tauri-drag-region": "" });
const ibtn = (name: IconName, label: string, run: () => void) => h("button", { class: "asw-ib", type: "button", title: label, "aria-label": label, onclick: run }, icon(name, 14));
const head = h(
  "header",
  { class: "asw-head", "data-tauri-drag-region": "" },
  dot,
  title,
  ibtn("plus", tt("as.newChat"), () => send({ cmd: "new" })),
  ibtn("external", tt("as.wg.open"), () => send({ cmd: "open" })),
  ibtn("chevronDown", tt("as.wg.fold"), () => void fold()),
  ibtn("x", tt("as.wg.hide"), () => void win.close()),
);
const list = h("div", { class: "asw-list", role: "log", "aria-live": "polite" });
const askText = h("p", { class: "asw-ask-what" });
const askBox = h(
  "div",
  { class: "asw-ask", hidden: true, role: "alertdialog", "aria-label": tt("as.wg.allowQ") },
  h("b", {}, tt("as.wg.allowQ")),
  askText,
  h("div", { class: "asw-ask-b" }, h("button", { class: "asw-btn", type: "button", onclick: () => send({ cmd: "answer", yes: false }) }, tt("mcp.deny")), h("button", { class: "asw-btn primary", type: "button", onclick: () => send({ cmd: "answer", yes: true }) }, tt("mcp.allow"))),
);
const input = h("textarea", { class: "asw-in", rows: 1, placeholder: tt("as.wg.ph"), spellcheck: true }) as HTMLTextAreaElement;
const goBtn = h("button", { class: "asw-go", type: "button" }) as HTMLButtonElement;
const micBtn = h("button", { class: "asw-mic", type: "button", hidden: true, onclick: () => send({ cmd: "mic" }) }) as HTMLButtonElement;
const voiceText = h("span", { class: "asw-voice-t", "aria-live": "polite" });
const voiceBar = h("div", { class: "asw-voice", hidden: true }, wave(), voiceText);
const hint = h("small", { class: "asw-hint" });
const panel = h("div", { class: "asw-panel" }, head, list, askBox, voiceBar, h("div", { class: "asw-foot" }, input, micBtn, goBtn), hint);

function grow() {
  input.style.height = "auto";
  input.style.height = `${Math.min(120, input.scrollHeight)}px`;
}
/** the voice is listening (or making out the last words) */
const hearing = (v: AswVoice | undefined) => !!v && v.state !== "off";
function go() {
  // Enter while speaking: what was said goes now
  if (hearing(st?.voice) && st?.voice.state !== "loading") return send({ cmd: "mic" });
  if (st?.busy) return send({ cmd: "stop" });
  const text = input.value.trim();
  if (!text) return;
  send({ cmd: "send", text });
  input.value = "";
  grow();
}
input.addEventListener("input", grow);
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    go();
  }
});
goBtn.addEventListener("click", go);
panel.addEventListener("keydown", (e) => {
  if (e.key === "Escape") void fold();
});

const root = h("div", { class: "asw" }, folded, panel);
document.getElementById("asw")!.append(root);

// ------------------------------------------------------------------ folding
let chain = Promise.resolve();
const later = (ms: number) => new Promise((r) => window.setTimeout(r, ms));
const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Opens the panel; `focus`: the keyboard comes here (a click or a hotkey, not a question popping up). */
function unfold(focus: boolean) {
  chain = chain.then(async () => {
    if (!unfolded) {
      if (!capsule) await takeAnchor();
      unfolded = true;
      root.classList.add("open");
      root.classList.remove("cap");
      await resize(PANEL.w, PANEL.h);
      root.classList.add("shown");
      send({ cmd: "expanded", on: true });
      list.scrollTop = list.scrollHeight;
    }
    if (focus) {
      await win.setFocus().catch(() => {});
      input.focus();
    }
  });
  return chain;
}
function fold() {
  chain = chain.then(async () => {
    if (!unfolded) return;
    root.classList.remove("shown");
    if (!calm()) await later(160);
    unfolded = false;
    root.classList.remove("open");
    await resize(capsule ? CAPSULE : FACE, FACE);
    root.classList.toggle("cap", capsule);
    send({ cmd: "expanded", on: false });
    await snap();
  });
  return chain;
}
/** The folded face grows into a capsule while the Assistant works, and back. */
function setCapsule(on: boolean) {
  if (on === capsule) return;
  capsule = on;
  if (unfolded) return;
  chain = chain.then(async () => {
    if (unfolded) return;
    if (on) {
      await resize(CAPSULE, FACE);
      root.classList.add("cap");
    } else {
      root.classList.remove("cap");
      if (!calm()) await later(140);
      await resize(FACE, FACE);
    }
  });
}

// ------------------------------------------------------------------ drawing the state
let st: AswState | null = null;
let lastPhase = "";

function voiceLine(v: AswVoice): string {
  if (v.state === "loading") return tt("as.wg.loading");
  if (v.state === "think") return v.text || tt("as.wg.hearing");
  if (v.state === "woke") return v.text || tt("as.wg.woke");
  return v.text || tt("as.wg.listen");
}

function phaseLine(s: AswState): string {
  if (hearing(s.voice)) return voiceLine(s.voice);
  if (s.phase === "ask") return tt("as.wg.asks");
  if (s.phase === "act" && s.act) return tt(`as.wg.act.${s.act}`);
  if (s.phase === "think") return tt("as.thinking");
  if (s.phase === "error") return tt("as.wg.failed");
  if (s.phase === "done") return tt("as.wg.done");
  return tt("as.wg.idle");
}

function drawMsgs(msgs: AswMsg[]) {
  const nearEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
  if (!msgs.length) {
    list.replaceChildren(h("div", { class: "asw-empty" }, icon("sparkles", 22), h("p", {}, tt("as.wg.empty"))));
    return;
  }
  if (list.querySelector(".asw-empty")) list.replaceChildren();
  // drawn in place: the answer streaming in changes only its last message's words
  msgs.forEach((m, i) => {
    let el = list.children[i] as HTMLElement | undefined;
    const cls = `asw-m ${m.k}${m.run ? " run" : ""}${m.k === "tool" && m.ok === false ? " bad" : ""}`;
    if (!el) {
      el = h("div", {});
      list.append(el);
    }
    if (el.className !== cls) el.className = cls;
    const text = m.k === "ai" && !m.text ? "" : m.text;
    if (el.dataset.t !== text) {
      el.dataset.t = text;
      if (m.k === "tool") el.replaceChildren(m.run ? h("span", { class: "asw-spin" }) : icon(m.ok === false ? "warn" : "check", 12), h("span", {}, text));
      else if (m.k === "ai" && !text) el.replaceChildren(h("span", { class: "asw-dots" }, h("i"), h("i"), h("i")));
      else el.textContent = text;
    }
  });
  while (list.children.length > msgs.length) list.lastElementChild!.remove();
  if (nearEnd) list.scrollTop = list.scrollHeight;
}

function render() {
  const s = st;
  if (!s) return;
  root.dataset.phase = s.phase;
  const v = s.voice;
  const listening = hearing(v);
  root.dataset.voice = v.state;
  root.classList.toggle("hearing", listening);
  root.classList.toggle("wake", v.wake);
  // the level drives the wave (a style variable: only transforms move)
  root.style.setProperty("--lv", String(Math.max(0, Math.min(1, v.level))));
  const line = phaseLine(s);
  const ic: IconName = listening ? "mic" : s.phase === "act" && s.act ? ACT_ICON[s.act] : s.phase === "error" ? "warn" : s.phase === "ask" ? "shield" : "sparkles";
  if (core.dataset.ic !== ic) {
    core.dataset.ic = ic;
    core.replaceChildren(icon(ic, 22));
  }
  capText.textContent = line;
  const keyHint = s.keys.toggle ? tt("as.wg.keyHint", { keys: s.keys.toggle }) : "";
  face.title = [line, keyHint].filter(Boolean).join("\n");
  dot.title = line;
  title.textContent = s.title || tt("ws.assistant");
  drawMsgs(s.msgs);
  askBox.hidden = !s.asking;
  askText.textContent = s.asking;
  goBtn.replaceChildren(icon(s.busy ? "square" : "send", 15));
  goBtn.title = s.busy ? tt("as.stop") : tt("as.send");
  goBtn.setAttribute("aria-label", goBtn.title);
  goBtn.classList.toggle("stop", s.busy);
  hint.textContent = keyHint;
  voiceBar.hidden = !listening;
  voiceText.textContent = listening ? voiceLine(v) : "";
  micBtn.hidden = !v.can;
  micBtn.replaceChildren(icon(listening ? "audioLines" : "mic", 15));
  micBtn.classList.toggle("on", listening);
  micBtn.title = listening ? tt("as.wg.micStop") : tt("as.wg.mic");
  micBtn.setAttribute("aria-label", micBtn.title);
  micBtn.setAttribute("aria-pressed", String(listening));
  // a question unfolds it (the keyboard stays with the program in front)
  if (s.phase === "ask" && lastPhase !== "ask") void unfold(false);
  // "done" plays its flash once
  if (s.phase === "done" && lastPhase !== "done") {
    root.classList.remove("flash");
    void root.offsetWidth;
    root.classList.add("flash");
  }
  setCapsule(s.busy || s.phase === "ask" || listening);
  lastPhase = s.phase;
}

void listen<AswState>(ASW_STATE, (e) => {
  st = e.payload;
  render();
});
void listen<AswDo>(ASW_DO, (e) => {
  const d = e.payload.do;
  if (e.payload.do === "fill") {
    // heard words that wait for Enter
    input.value = e.payload.text;
    grow();
    void unfold(true);
    return;
  }
  if (d === "show" || d === "type") void unfold(true);
  else if (d === "toggle") {
    // folded or out of sight: unfold; unfolded: fold (or go away when the face is not wanted between uses)
    if (!unfolded) void unfold(true);
    else if (asstPrefs().widget) void fold();
    else void win.close();
  }
});

window.addEventListener("beforeunload", () => send({ cmd: "closed" }));

void (async () => {
  await takeAnchor();
  send({ cmd: "ready" });
})();
