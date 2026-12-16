// The Assistant's voice input, from the page's side: the speech engine and models (src-tauri/src/assistant/models.rs)
// and the listening itself (whisper.rs: the microphone, and whisper.cpp's server on this computer). What is heard goes
// to the Assistant like typed words (or waits in the widget's box for Enter); answers stay text, nothing is said aloud.
// While the program is open it can also listen for the person's own call ("эй, собака, включи трек"); a talk (the
// talk key or the widget's microphone) takes the microphone from it for a moment, and it comes back after.
import { invoke, log } from "../applog";
import { isTauri } from "../backend";
import { t, type I18nKey } from "../i18n";
import { toast } from "../ui";
import { send } from "./chat";
import { asstPrefs } from "./prefs";
import type { AswVoice, AswVoiceState } from "./wproto";
import { hush } from "./speech";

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
type Kind = "talk" | "wake";
interface VoiceEv {
  sid: number;
  state: "listen" | "speech" | "wake" | "sleep" | "think" | "final" | "idle" | "error";
  level: number;
  text: string;
}

let sid = 0;
let kind: Kind | null = null;
let starting = false;
/** endTalk came before the talk had started: done once it has */
let endWanted: boolean | null = null;
const now: AswVoice = { state: "off", level: 0, text: "", wake: false, can: false };
const subs = new Set<(e: "change" | "fill", text?: string) => void>();
/** The voice's changes (for the widget); "fill": heard words to put in the box (they do not go by themselves). */
export function onVoice(f: (e: "change" | "fill", text?: string) => void) {
  subs.add(f);
}
const tellAll = (e: "change" | "fill", text?: string) => subs.forEach((f) => f(e, text));
export const voiceNow = (): AswVoice => ({ ...now });
export const talking = () => kind === "talk";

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

/** the call came alone: the next phrase is the request */
let woke = false;

function onEv(e: VoiceEv) {
  if (e.sid !== sid) return;
  switch (e.state) {
    case "listen":
    case "speech":
      // waiting for the call shows only the ear, not a wave
      if (kind === "wake" && !woke) return;
      return set(e.state === "speech" ? "speech" : kind === "wake" ? "woke" : "listen", e.level);
    case "wake":
      hush();
      woke = true;
      return set("woke", 0, "");
    case "sleep":
      woke = false;
      return set("off", 0, "");
    case "think":
      return set("think", 0);
    case "final":
      deliver(e.text);
      // the call stays on: back to waiting for it
      if (kind === "wake") {
        woke = false;
        set("off", 0, "");
      }
      return;
    case "error":
      return say(e.text);
    case "idle":
      sid = 0;
      kind = null;
      woke = false;
      set("off", 0, "");
      void resumeWake();
      laterUnload();
      return;
  }
}

/** The engine keeps the model in memory a while for the next talk, then is stopped (a big one takes over a gigabyte). */
let unloadTimer = 0;
function laterUnload() {
  window.clearTimeout(unloadTimer);
  unloadTimer = window.setTimeout(() => {
    if (!kind && !starting) void invoke("assistant_voice_unload").catch(() => {});
  }, 5 * 60_000);
}

function deliver(text: string) {
  const s = text.trim();
  if (!s) return;
  log("info", "assistant", `voice: heard ${s.length} characters`);
  if (asstPrefs().voiceSend) void send(s, { origin: { from: "app" }, spoken: true });
  else tellAll("fill", s);
}

function say(code: string) {
  if (code === "nomodel") return toast(t("as.vo.e.nomodel"), "error");
  if (code === "noengine") return toast(t("as.vo.e.noengine"), "error");
  if (code === "nowake") return toast(t("as.vo.e.nowake"), "error");
  if (code.startsWith("mic")) return toast(t("as.vo.e.mic", { e: code.replace(/^mic:\s*/, "") }), "error");
  toast(t("as.vo.e.other", { e: code }), "error");
}

/** The words that wake the Assistant: the person's own, or the language's default. */
export const callWords = () => asstPrefs().voiceCall.trim() || t("as.vo.callDef");

async function begin(k: Kind, mode: "hold" | "pause" | "wake"): Promise<boolean> {
  if (!isTauri() || starting) return false;
  starting = true;
  endWanted = null;
  kind = k;
  window.clearTimeout(unloadTimer);
  let ok = false;
  try {
    await wire();
    const info = await voiceInfo();
    const model = modelToUse(info);
    now.can = info.built && !!model;
    if (!info.built || !model) {
      // the call waits quietly until there is a voice; a talk says what is missing
      if (k === "talk") say(info.built ? "nomodel" : "noengine");
      return false;
    }
    const p = asstPrefs();
    now.text = "";
    sid = await invoke<number>("assistant_voice_start", { opts: { model, lang: p.voiceLang === "auto" ? "" : p.voiceLang, mic: p.voiceMic || null, mode, wake: k === "wake" ? callWords() : "" } });
    ok = true;
    if (k === "talk") set("loading", 0, "");
    // the key was let go while it was starting
    if (endWanted !== null) void invoke("assistant_voice_stop", { send: endWanted }).catch(() => {});
    return true;
  } catch (e) {
    say(String(e));
    return false;
  } finally {
    starting = false;
    if (!ok) {
      kind = null;
      sid = 0;
    }
  }
}

/** Starts a talk: `hold` until endTalk (the key let go), `pause` until a pause. False when there is no voice. */
export async function startTalk(mode: "hold" | "pause"): Promise<boolean> {
  if (kind === "talk") return true;
  // the person speaks: the Assistant stops reading its answer
  hush();
  // the call's listening makes way (one microphone); it comes back when the talk is over
  if (kind === "wake") {
    // its last events (its "idle") are not this talk's
    sid = 0;
    kind = null;
    woke = false;
    await invoke("assistant_voice_stop", { send: false }).catch(() => {});
  }
  return begin("talk", mode);
}

/** Ends a talk: `send` turns what was said into text (and sends it), else it is dropped. */
export function endTalk(send = true) {
  if (kind !== "talk") return;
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

/** The call listened for or not, as the settings say (at the start, after a change, when a voice appears). */
export async function applyWake(): Promise<void> {
  if (!isTauri()) return;
  const on = asstPrefs().voiceWake;
  const can = await refreshVoice();
  now.wake = on && can;
  tellAll("change");
  if (!on && kind === "wake") await invoke("assistant_voice_stop", { send: false }).catch(() => {});
  if (on && can && !kind) await begin("wake", "wake");
}

async function resumeWake() {
  if (asstPrefs().voiceWake && !kind) {
    // a moment for the microphone to be let go
    await new Promise((r) => window.setTimeout(r, 300));
    if (!kind) await begin("wake", "wake");
  }
}

/** The call's listening again with the settings as they are now (other words, microphone, language or model). */
export function restartWake() {
  // its "idle" brings it back (resumeWake) with the new settings
  if (kind === "wake") void invoke("assistant_voice_stop", { send: false }).catch(() => {});
}

/** A download's failure as words, for the settings. */
export const voiceErr = (code: string) => (code === "checksum" ? t("as.vo.e.sum") : code);
export const modelName = (id: string) => t(`as.vo.m.${id}` as I18nKey);
