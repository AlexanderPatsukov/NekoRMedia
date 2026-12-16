// The Assistant's widget, from the main window's side: its own small window (no frame, always on top, see-through
// around a round face) that shows what the Assistant is doing and takes requests while another program is in front.
// The talk itself stays here (chat.ts): the widget is sent the state and sends back what was typed or pressed.
// Two system-wide keys: one opens or hides it, the other talks (voice.ts: held while speaking, or pressed once; with
// no voice it opens the widget with the box ready to type in). The page itself is src/assistant-widget/main.ts.
import { register as registerShortcut, unregister as unregisterShortcut } from "@tauri-apps/plugin-global-shortcut";
import { log } from "../applog";
import { isTauri } from "../backend";
import { comboLabel, normCombo } from "../capconfig";
import { t, type I18nKey } from "../i18n";
import { toast } from "../ui";
import { addViewer, asst, asstReady, newChat, onAsst, send, stop } from "./chat";
import { asstPrefs } from "./prefs";
import { applyWake, endTalk, onVoice, startTalk, talking, voiceNow } from "./voice";
import type { Entry } from "./store";
import { ASW_CMD, ASW_DO, ASW_FACE, ASW_LABEL, ASW_STATE, loadAswPos, type AswAct, type AswCmd, type AswDo, type AswMsg, type AswPhase, type AswState } from "./wproto";

/** The main window's WebView2 arguments (tauri.conf.json): windows sharing a profile must start with the same ones. */
const BROWSER_ARGS = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows";

/** The kind of a tool, from its name: what the face shows while it runs. */
export function actOf(name: string): AswAct {
  if (/^(page_|translate_|show_original)/.test(name)) return /screenshot/.test(name) ? "look" : "page";
  if (/^browser_/.test(name)) return /screenshot/.test(name) ? "look" : "browser";
  if (/^(fs_|files_list$|open$)/.test(name)) return "files";
  if (/^window/.test(name)) return "windows";
  if (/^(ui_type|ui_key|page_key)$/.test(name)) return "keys";
  if (/^(ui_|mouse_|scroll$)/.test(name)) return "click";
  if (/^(screen_shot|screenshot)$/.test(name)) return "look";
  if (name === "shell_run") return "shell";
  if (/^(clipboard_|process|system_info|volume_set|notify)/.test(name)) return "pc";
  if (/^music_/.test(name)) return "music";
  return "app";
}

const cut = (s: string, n = 4000) => (s.length > n ? `${s.slice(0, n)}…` : s);

function msgOf(e: Entry, last: boolean, busy: boolean): AswMsg | null {
  if (e.role === "user") return e.text && !e.nudge ? { k: "me", text: cut(e.text) } : null;
  if (e.role === "tool") {
    const run = !e.result && busy;
    return { k: "tool", text: e.line || t(`as.wg.act.${actOf(e.name)}` as I18nKey), ok: e.ok, run };
  }
  if (e.error === "notools") return { k: "err", text: t("as.err.notools") };
  if (e.error === "steps") return { k: "err", text: t("as.err.steps") };
  if (e.error === "autosteps") return { k: "err", text: t("as.err.autosteps") };
  if (e.error) return { k: "err", text: t("as.err.failed") };
  if (e.stopped) return { k: "note", text: e.text ? `${cut(e.text)}\n${t("as.stopped")}` : t("as.stopped") };
  if (e.text) return { k: "ai", text: cut(e.text) };
  return last && busy ? { k: "ai", text: "" } : null;
}

// ------------------------------------------------------------------ the state
let isOpen = false;
let expanded = false;
let ended: { at: number; err: boolean } | null = null;
let wasBusy = false;
/** the person saw how the last request ended (opened the widget): the red goes */
let seen = true;

function stateNow(): AswState {
  const c = asst.current();
  const busy = asst.busy();
  const all = c?.messages ?? [];
  // the last 12 entries, without the empty turns between steps
  const msgs: AswMsg[] = [];
  const from = Math.max(0, all.length - 12);
  for (let i = from; i < all.length; i++) {
    const m = msgOf(all[i], i === all.length - 1, busy);
    if (m) msgs.push(m);
  }
  const ask = asst.asking();
  const lastTool = [...all].reverse().find((e) => e.role === "tool");
  const running = busy && lastTool?.role === "tool" && !lastTool.result && all[all.length - 1] === lastTool;
  let phase: AswPhase = "idle";
  if (ask) phase = "ask";
  else if (running) phase = "act";
  else if (busy) phase = "think";
  else if (ended?.err && !seen) phase = "error";
  else if (ended && Date.now() - ended.at < 1600) phase = "done";
  const p = asstPrefs();
  return {
    phase,
    act: running && lastTool?.role === "tool" ? actOf(lastTool.name) : "",
    msgs,
    asking: ask?.what ?? "",
    busy,
    title: c?.title ?? "",
    keys: { toggle: p.hotkey ? comboLabel(p.hotkey) : "", talk: p.talkKey ? comboLabel(p.talkKey) : "" },
    voice: voiceNow(),
  };
}

let pushTimer = 0;
let pushedAt = 0;
/** Sends the state to the widget, at most about 15 times a second (an answer streams in a word at a time). */
function push(now = false) {
  if (!isOpen || !isTauri()) return;
  const wait = now ? 0 : Math.max(0, 66 - (performance.now() - pushedAt));
  if (pushTimer && !now) return;
  window.clearTimeout(pushTimer);
  pushTimer = window.setTimeout(async () => {
    pushTimer = 0;
    pushedAt = performance.now();
    const { emitTo } = await import("@tauri-apps/api/event");
    await emitTo(ASW_LABEL, ASW_STATE, stateNow()).catch(() => {});
  }, wait);
}

async function tell(d: AswDo) {
  const { emitTo } = await import("@tauri-apps/api/event");
  await emitTo(ASW_LABEL, ASW_DO, d).catch(() => {});
}

// ------------------------------------------------------------------ the window
/** a request (a hotkey) that came while the window was being made: done once it says it is ready */
let onReady: AswDo | null = null;
let opening: Promise<void> | null = null;

async function onCmd(c: AswCmd) {
  switch (c.cmd) {
    case "ready":
      isOpen = true;
      await asstReady();
      push(true);
      if (onReady) void tell(onReady);
      onReady = null;
      break;
    case "send":
      seen = true;
      void send(c.text, { origin: { from: "app" } });
      break;
    case "stop":
      stop();
      break;
    case "mic":
      // the widget's microphone (and Enter while listening): starts a talk until a pause, or ends the one going
      if (talking()) endTalk(true);
      else void startTalk("pause");
      break;
    case "answer":
      asst.asking()?.answer(c.yes);
      break;
    case "new":
      newChat();
      break;
    case "seen":
      seen = true;
      push();
      break;
    case "expanded":
      expanded = c.on;
      if (c.on) {
        seen = true;
        push();
      }
      break;
    case "open":
      await focusMain();
      break;
    case "closed":
      isOpen = false;
      expanded = false;
      break;
  }
}

/** The main window in front, on the Assistant's tab. */
async function focusMain() {
  window.dispatchEvent(new CustomEvent("nv-workspace", { detail: "assistant" }));
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const w = getCurrentWindow();
  await w.unminimize().catch(() => {});
  await w.show().catch(() => {});
  await w.setFocus().catch(() => {});
}

/** Where the face opens (the window options' logical pixels): where it was left when that is still on a screen,
 *  else the bottom right corner of the main screen. */
async function placeFor(): Promise<{ x: number; y: number; width: number; height: number }> {
  const { availableMonitors, primaryMonitor } = await import("@tauri-apps/api/window");
  type Mon = Awaited<ReturnType<typeof primaryMonitor>>;
  const area = (m: Mon) => {
    if (!m) return null;
    const wa = m.workArea ?? { position: m.position, size: m.size };
    return { x: wa.position.x, y: wa.position.y, w: wa.size.width, h: wa.size.height, k: m.scaleFactor || 1 };
  };
  const p = loadAswPos();
  if (p) {
    const mons = (await availableMonitors().catch(() => [])).map(area);
    const on = mons.find((a) => a && p.x >= a.x - 4 && p.x < a.x + a.w - 8 && p.y >= a.y - 4 && p.y < a.y + a.h - 8);
    if (on) return { x: p.x / on.k, y: p.y / on.k, width: ASW_FACE, height: ASW_FACE };
  }
  const a = area(await primaryMonitor().catch(() => null));
  if (!a) return { x: 40, y: 40, width: ASW_FACE, height: ASW_FACE };
  const m = 16;
  return { x: (a.x + a.w) / a.k - ASW_FACE - m, y: (a.y + a.h) / a.k - ASW_FACE - m, width: ASW_FACE, height: ASW_FACE };
}

let wired = false;
/** Opens the widget (folded to its face unless `then` asks otherwise); does nothing when it is open. */
export async function openAssistantWidget(then: AswDo | null = null): Promise<void> {
  if (!isTauri()) return;
  if (opening) {
    if (then) onReady = then;
    return opening;
  }
  opening = (async () => {
    const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
    if (!wired) {
      wired = true;
      const { listen } = await import("@tauri-apps/api/event");
      await listen(ASW_CMD, (e: { payload: AswCmd }) => void onCmd(e.payload));
    }
    const old = await WebviewWindow.getByLabel(ASW_LABEL);
    if (old) {
      isOpen = true;
      if (then) await tell(then);
      return;
    }
    onReady = then;
    // it appears folded where it was left, and never takes the keyboard from the program in front
    const place = await placeFor().catch(() => ({ x: 40, y: 40, width: ASW_FACE, height: ASW_FACE }));
    const w = new WebviewWindow(ASW_LABEL, {
      url: "assistant-widget.html",
      title: t("ws.assistant"),
      ...place,
      transparent: true,
      shadow: false,
      alwaysOnTop: true,
      decorations: false,
      resizable: false,
      maximizable: false,
      minimizable: false,
      skipTaskbar: true,
      focus: false,
      ...({ additionalBrowserArgs: BROWSER_ARGS } as object),
    });
    await new Promise<void>((res, rej) => {
      void w.once("tauri://created", () => res());
      void w.once("tauri://error", (e) => rej(new Error(String(e.payload))));
    });
    void w.once("tauri://destroyed", () => {
      isOpen = false;
      expanded = false;
    });
  })();
  try {
    await opening;
  } catch (e) {
    log("warn", "assistant", `the widget did not open: ${e}`);
  } finally {
    opening = null;
  }
}

export async function closeAssistantWidget(): Promise<void> {
  if (!isTauri()) return;
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const w = await WebviewWindow.getByLabel(ASW_LABEL);
  isOpen = false;
  expanded = false;
  await w?.close().catch(() => {});
}

export const assistantWidgetOpen = () => isOpen;

// ------------------------------------------------------------------ the keys
const keysSet = { toggle: "", talk: "" };
/** The two system-wide keys from the settings (again after a change); `report`: a key taken by another program says so. */
export async function applyAssistantKeys(report = false): Promise<void> {
  if (!isTauri()) return;
  const p = asstPrefs();
  const want = { toggle: normCombo(p.hotkey), talk: normCombo(p.talkKey) };
  for (const k of ["toggle", "talk"] as const) {
    if (keysSet[k] && keysSet[k] !== want[k]) {
      await unregisterShortcut(keysSet[k]).catch(() => {});
      keysSet[k] = "";
    }
  }
  for (const k of ["toggle", "talk"] as const) {
    const combo = want[k];
    if (!combo || keysSet[k] === combo) continue;
    // one combo for both: the first one has it
    if (k === "talk" && combo === keysSet.toggle) continue;
    try {
      await registerShortcut(combo, (e) => {
        if (k === "toggle") {
          if (e.state === "Pressed") void toggleWidget();
        } else if (e.state === "Pressed") void talkDown();
        else talkUp();
      });
      keysSet[k] = combo;
    } catch (e) {
      log("warn", "assistant", `hotkey ${combo}: ${String(e)}`);
      if (report) toast(t("as.wg.keyTaken", { keys: comboLabel(combo) }), "error");
    }
  }
  push();
}

/** The talk key pressed: a talk starts (pressed again in "press and speak", it ends); with no voice the widget
 *  opens ready to type. A held key may repeat: a press soon after the last one while it is down does not count
 *  (and a release that never came does not lock the key). */
let keyDown = false;
let lastDown = 0;
async function talkDown() {
  const repeat = keyDown && performance.now() - lastDown < 600;
  lastDown = performance.now();
  if (repeat) return;
  keyDown = true;
  const mode = asstPrefs().voiceMode;
  if (mode === "pause" && talking()) return endTalk(true);
  if (!(await startTalk(mode))) void openAssistantWidget({ do: "type" });
}
function talkUp() {
  keyDown = false;
  if (asstPrefs().voiceMode === "hold") endTalk(true);
}

/** The open-or-hide key: opens the widget unfolded; folds it when it is unfolded. */
async function toggleWidget() {
  if (!isOpen) return openAssistantWidget({ do: "show" });
  await tell({ do: "toggle" });
}

/** Called once at the start: the keys, the face when it is switched on, and the talk's changes sent to the widget. */
export async function startAssistantWidget(): Promise<void> {
  if (!isTauri()) return;
  onAsst((e) => {
    if (e === "busy") {
      const b = asst.busy();
      if (wasBusy && !b) {
        const last = asst.current()?.messages.at(-1);
        const err = !!(last?.role === "assistant" && last.error);
        ended = { at: Date.now(), err };
        // unseen while folded: the face stays red until the person looks
        seen = !err || expanded;
        window.setTimeout(() => push(), 1700);
      }
      if (b) ended = null;
      wasBusy = b;
    }
    push(e === "ask" || e === "busy");
  });
  // a question goes into the widget while it is open (it unfolds for it), not into a dialog of the main window
  addViewer(() => isOpen);
  // the voice: its wave and words in the widget (which appears for them), words to finish in the box
  onVoice((e, text) => {
    if (e === "fill" && text) return void openAssistantWidget({ do: "fill", text });
    const v = voiceNow();
    if (v.state !== "off" && !isOpen) void openAssistantWidget();
    push(v.state === "think");
  });
  await applyAssistantKeys(false);
  if (asstPrefs().widget) await openAssistantWidget();
  // the call is listened for from the start, while the program is open
  await applyWake();
}
