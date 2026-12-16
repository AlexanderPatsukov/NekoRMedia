// The Assistant's voice input, from the page's side: the speech engine and models (src-tauri/src/assistant/models.rs)
// and the listening itself (whisper.rs: the microphone, and whisper.cpp's server on this computer). What is heard goes
// to the Assistant like typed words (or waits in the widget's box for Enter); answers stay text, nothing is said aloud.
import { invoke, log } from "../applog";
import { isTauri } from "../backend";
import { t, type I18nKey } from "../i18n";
import { toast } from "../ui";
import { send } from "./chat";
import { asstPrefs } from "./prefs";
import type { AswVoice, AswVoiceState } from "./wproto";

export type ModelPhase = "none" | "getting" | "paused" | "checking" | "ready" | "error";
export interface ModelState {
  id: string;
  size: number;
  got: number;
  state: ModelPhase;
  error?: string;
}
export interface VoiceInfo {
  /** a speech engine is downloaded */
  built: boolean;
  /** there is an NVIDIA card */
  gpu: boolean;
  /** where the engine and the models are kept */
  dir: string;
  models: ModelState[];
  /** the engines this computer can use */
  engines: ModelState[];
}

export const voiceInfo = () => invoke<VoiceInfo>("assistant_voice_models");
export const fetchModel = (id: string) => invoke<void>("assistant_voice_model_fetch", { id });
export const pauseModel = (id: string) => invoke<void>("assistant_voice_model_pause", { id });
export const cancelModel = (id: string) => invoke<void>("assistant_voice_model_cancel", { id });
export const removeModel = (id: string) => invoke<void>("assistant_voice_model_remove", { id });

/** The model to offer first: the big one on a graphics card, else the small one (quick enough on a processor). */
export const suggestedModel = (gpu: boolean) => (gpu ? "large-v3-turbo" : "small");

/** The model a talk uses: the chosen one when it is downloaded, else the best downloaded one ("" : none). */
export function modelToUse(info: VoiceInfo): string {
  const ready = info.models.filter((m) => m.state === "ready").map((m) => m.id);
  const want = asstPrefs().voiceModel;
  if (want && ready.includes(want)) return want;
  // the list goes from the smallest up: the last downloaded is the best
  return ready.at(-1) ?? "";
}

export function sizeText(bytes: number): string {
  return bytes >= 1e9 ? t("as.vo.gb", { n: (bytes / 1e9).toFixed(1) }) : t("as.vo.mb", { n: Math.round(bytes / 1e6) });
}

// ------------------------------------------------------------------ listening
interface VoiceEv {
  sid: number;
  state: "listen" | "speech" | "think" | "final" | "idle" | "error";
  level: number;
  text: string;
}

let sid = 0;
let on = false;
let starting = false;
/** endTalk came before the talk had started: done once it has */
let endWanted: boolean | null = null;
const now: AswVoice = { state: "off", level: 0, text: "", can: false };
const subs = new Set<(e: "change" | "fill", text?: string) => void>();
/** The voice's changes (for the widget); "fill": heard words to put in the box (they do not go by themselves). */
export function onVoice(f: (e: "change" | "fill", text?: string) => void) {
  subs.add(f);
}
const tellAll = (e: "change" | "fill", text?: string) => subs.forEach((f) => f(e, text));
export const voiceNow = (): AswVoice => ({ ...now });
export const talking = () => on;

function set(state: AswVoiceState, level = 0, text = now.text) {
  now.state = state;
  now.level = level;
  now.text = text;
  tellAll("change");
}

let wired = false;
async function wire() {
  if (wired) return;
  wired = true;
  const { listen } = await import("@tauri-apps/api/event");
  await listen("asst-voice", (e: { payload: VoiceEv }) => onEv(e.payload));
}

function onEv(e: VoiceEv) {
  if (e.sid !== sid) return;
  switch (e.state) {
    case "listen":
    case "speech":
      return set(e.state, e.level);
    case "think":
      return set("think", 0);
    case "final":
      return deliver(e.text);
    case "error":
      return say(e.text);
    case "idle":
      sid = 0;
      on = false;
      set("off", 0, "");
      laterUnload();
      return;
  }
}

/** The engine keeps the model in memory a while for the next talk, then is stopped (a big one takes over a gigabyte). */
let unloadTimer = 0;
function laterUnload() {
  window.clearTimeout(unloadTimer);
  unloadTimer = window.setTimeout(() => {
    if (!on && !starting) void invoke("assistant_voice_unload").catch(() => {});
  }, 5 * 60_000);
}

function deliver(text: string) {
  const s = text.trim();
  if (!s) return;
  log("info", "assistant", `voice: heard ${s.length} characters`);
  if (asstPrefs().voiceSend) void send(s, { origin: { from: "app" } });
  else tellAll("fill", s);
}

function say(code: string) {
  if (code === "nomodel") return toast(t("as.vo.e.nomodel"), "error");
  if (code === "noengine") return toast(t("as.vo.e.noengine"), "error");
  if (code.startsWith("mic")) return toast(t("as.vo.e.mic", { e: code.replace(/^mic:\s*/, "") }), "error");
  toast(t("as.vo.e.other", { e: code }), "error");
}

/** Starts a talk: `hold` until endTalk (the key let go), `pause` until a pause. False when there is no voice. */
export async function startTalk(mode: "hold" | "pause"): Promise<boolean> {
  if (on) return true;
  if (!isTauri() || starting) return false;
  starting = true;
  endWanted = null;
  on = true;
  window.clearTimeout(unloadTimer);
  let ok = false;
  try {
    await wire();
    const info = await voiceInfo();
    const model = modelToUse(info);
    now.can = info.built && !!model;
    if (!info.built || !model) {
      say(info.built ? "nomodel" : "noengine");
      return false;
    }
    const p = asstPrefs();
    now.text = "";
    sid = await invoke<number>("assistant_voice_start", { opts: { model, lang: p.voiceLang === "auto" ? "" : p.voiceLang, mic: p.voiceMic || null, mode } });
    ok = true;
    set("loading", 0, "");
    // the key was let go while it was starting
    if (endWanted !== null) void invoke("assistant_voice_stop", { send: endWanted }).catch(() => {});
    return true;
  } catch (e) {
    say(String(e));
    return false;
  } finally {
    starting = false;
    if (!ok) {
      on = false;
      sid = 0;
    }
  }
}

/** Ends a talk: `send` turns what was said into text (and sends it), else it is dropped. */
export function endTalk(send = true) {
  if (!on) return;
  if (starting) {
    endWanted = send;
    return;
  }
  void invoke("assistant_voice_stop", { send }).catch(() => {});
}

/** Whether a talk can start (an engine and a model downloaded), checked again now (the widget's microphone shows). */
export async function refreshVoice(): Promise<boolean> {
  if (!isTauri()) return false;
  const info = await voiceInfo().catch(() => null);
  now.can = !!info && info.built && !!modelToUse(info);
  tellAll("change");
  return now.can;
}

/** A download's failure as words, for the settings. */
export const voiceErr = (code: string) => (code === "checksum" ? t("as.vo.e.sum") : code);
export const modelName = (id: string) => t(`as.vo.m.${id}` as I18nKey);
