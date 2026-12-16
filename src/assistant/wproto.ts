// What the Assistant's widget window and the main window say to each other (src/assistant/widget.ts and
// src/assistant-widget/main.ts), kept apart so the widget's page does not load the Assistant itself.

export const ASW_LABEL = "assistant-widget";
export const ASW_STATE = "nv-asw-state";
export const ASW_CMD = "nv-asw-cmd";
/** what the main window asks of the widget (a hotkey) */
export const ASW_DO = "nv-asw-do";

/** what the face shows: waiting, thinking, doing something, just done, failed, waiting for a yes */
export type AswPhase = "idle" | "think" | "act" | "done" | "error" | "ask";
/** the kind of thing being done, for its icon and words */
export type AswAct = "browser" | "page" | "files" | "windows" | "click" | "keys" | "look" | "shell" | "pc" | "music" | "app";
export interface AswMsg {
  /** the person, the Assistant, a step it took, a failure, a note (stopped) */
  k: "me" | "ai" | "tool" | "err" | "note";
  text: string;
  /** a step: it went well / it is still running */
  ok?: boolean;
  run?: boolean;
}
export interface AswState {
  phase: AswPhase;
  act: AswAct | "";
  /** the talk's last entries, the answer as it streams in */
  msgs: AswMsg[];
  /** the question waiting for a yes ("" when none) */
  asking: string;
  busy: boolean;
  /** the talk's title */
  title: string;
  /** the two keys as the person reads them ("" when not set) */
  keys: { toggle: string; talk: string };
  voice: AswVoice;
}
/** the voice: off, starting, listening (quiet / speech), making out the words, woken by the person's call */
export type AswVoiceState = "off" | "loading" | "listen" | "speech" | "think" | "woke";
export interface AswVoice {
  state: AswVoiceState;
  /** 0..1, the wave */
  level: number;
  /** the words heard */
  text: string;
  /** the person's call is listened for (an ear shows on the face) */
  wake: boolean;
  /** there is a voice to talk with (an engine and a model downloaded) */
  can: boolean;
}
export type AswCmd =
  | { cmd: "ready" | "stop" | "open" | "new" | "closed" | "seen" | "mic" }
  | { cmd: "send"; text: string }
  | { cmd: "answer"; yes: boolean }
  | { cmd: "expanded"; on: boolean };
export type AswDo = { do: "toggle" | "type" | "show" } | { do: "fill"; text: string };

/** the folded face's size (logical pixels), and where it was left (screen pixels: its top left as a face alone) */
export const ASW_FACE = 64;
export const ASW_POS_KEY = "nv.asw.pos";
export function loadAswPos(): { x: number; y: number } | null {
  try {
    const p = JSON.parse(localStorage.getItem(ASW_POS_KEY) ?? "null");
    return p && Number.isFinite(p.x) && Number.isFinite(p.y) ? p : null;
  } catch {
    return null;
  }
}
