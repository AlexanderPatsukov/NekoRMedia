// The Assistant's settings: the language model (one for the Assistant and the Browser, which translates with it) and
// what the Assistant may do. The model's address, key and models were the Browser's settings before: picked up from
// there the first time.
import type { Mode } from "../mcp/tools";

export interface ModelPrefs {
  /** the API's address, up to `/v1` */
  base: string;
  /** an API key, when the server wants one */
  key: string;
  /** the model the Assistant talks with ("" : the first the server lists) */
  model: string;
  /** the quick model: translating, and squeezing a long talk into a summary ("" : one that does not think) */
  fast: string;
}
const MODEL_KEY = "nv.assistant.model";
/** where the Browser kept them */
const OLD_KEY = "nv.browser.ai";
const MODEL_DEFAULTS: ModelPrefs = { base: "http://127.0.0.1:8888/v1", key: "", model: "", fast: "" };

const pick = (v: Record<string, unknown>): Partial<ModelPrefs> => {
  const out: Partial<ModelPrefs> = {};
  for (const k of ["base", "key", "model", "fast"] as const) if (typeof v[k] === "string") out[k] = v[k] as string;
  return out;
};
let cache: ModelPrefs | null = null;
export function modelPrefs(): ModelPrefs {
  if (cache) return cache;
  try {
    const own = localStorage.getItem(MODEL_KEY);
    if (own) return (cache = { ...MODEL_DEFAULTS, ...pick(JSON.parse(own)) });
    // the first time: the Browser's
    const old = pick(JSON.parse(localStorage.getItem(OLD_KEY) ?? "{}"));
    cache = { ...MODEL_DEFAULTS, ...old };
    localStorage.setItem(MODEL_KEY, JSON.stringify(cache));
    return cache;
  } catch {
    return (cache = { ...MODEL_DEFAULTS });
  }
}
export function setModelPrefs(p: Partial<ModelPrefs>) {
  cache = { ...modelPrefs(), ...pick(p as Record<string, unknown>) };
  try {
    localStorage.setItem(MODEL_KEY, JSON.stringify(cache));
  } catch {}
}

/** groups of tools the person can switch off */
export type ToolGroup = "app" | "browser" | "computer";
export interface AsstPrefs {
  /** like MCP's: only look, ask first, or free */
  mode: Mode;
  groups: Record<ToolGroup, boolean>;
  /** the talk shown last */
  chat: string;
  /** sites the Assistant only reads, never presses or types on (banks, payments), as host names */
  banks: string[];
  /** PowerShell may be offered (off until the person switches it on; each command is still asked about) */
  shell: boolean;
  /** the round face over other programs (src/assistant-widget), from the start */
  widget: boolean;
  /** the system-wide key that opens or hides the widget ("" : none), as normCombo spells it */
  hotkey: string;
  /** the talk key ("" : none): speaks to the Assistant (opens the widget ready to type when there is no voice) */
  talkKey: string;
  /** the voice: the speech model ("" : the best one downloaded), its language ("auto" or a code), the microphone
   *  ("" : the system's), what the talk key does, whether the words go by themselves, and the call that wakes the
   *  Assistant by voice (on or off, and its words: "" is the language's own) */
  voiceModel: string;
  voiceLang: string;
  voiceMic: string;
  voiceMode: VoiceMode;
  voiceSend: boolean;
  voiceWake: boolean;
  voiceCall: string;
  /** answers read aloud: never, those to a spoken request, or all; the voice ("" : one for the answer's language)
   *  and how fast */
  speak: SpeakMode;
  speakVoice: string;
  speakRate: number;
  /** in Free mode, sending (a message, a post, a comment) goes without asking too; off unless the person turns it on */
  sendFree: boolean;
  /** Free mode only: PowerShell commands run without asking (not ones that delete, stop or turn off) */
  shellFree: boolean;
  /** the talk is squeezed into notes once it is about this many tokens (instructions and tools in); 0: only /compact
   *  and when the model says it does not fit */
  compactAt: number;
  /** Skydive mode: short requests done at once without the model, steps run while the model is still writing,
   *  buttons pressed in the background, Esc twice stops, and it waits while the person uses the mouse */
  skydive: boolean;
  /** Skydive: how the model gives points on a picture ("auto": 0–1000 for Qwen3 models, else pixels) */
  grid: GridMode;
  /** Skydive: the Assistant's own pointer over the screen, with a few words of what it does, and rings where it
   *  presses (off: the purple frame as before) */
  skyCursor: boolean;
  /** Skydive: the Assistant may put notes on the screen (screen_note) */
  skyNotes: boolean;
}
export type GridMode = "auto" | "pixels" | "1000";
/** Qwen3 (and 3.5, 3.6…) vision models point on a 0–1000 grid of the picture */
export const gridFor = (mode: GridMode, model: string) => mode === "1000" || (mode === "auto" && /qwen[\s_.-]*3/i.test(model));
/** hold the key while speaking, or press it once and a pause ends the phrase */
export type VoiceMode = "hold" | "pause";
export type SpeakMode = "off" | "voice" | "always";
/** banks and payment sites the Assistant keeps its hands off; the person edits the list in the settings */
export const DEFAULT_BANKS = ["sberbank.ru", "online.sberbank.ru", "tinkoff.ru", "tbank.ru", "vtb.ru", "alfabank.ru", "gazprombank.ru", "raiffeisen.ru", "sovcombank.ru", "privatbank.ua", "privat24.ua", "monobank.ua", "oschadbank.ua", "pumb.ua", "kaspi.kz", "halykbank.kz", "paypal.com", "wise.com", "revolut.com", "qiwi.com", "yoomoney.ru", "payoneer.com", "stripe.com", "chase.com", "bankofamerica.com", "wellsfargo.com", "citi.com", "hsbc.com", "barclays.co.uk", "santander.com", "ing.com", "n26.com", "binance.com", "coinbase.com", "bybit.com", "kraken.com"];
const KEY = "nv.assistant";
const DEFAULTS: AsstPrefs = { mode: "ask", groups: { app: true, browser: true, computer: true }, chat: "", banks: DEFAULT_BANKS, shell: false, widget: true, hotkey: "Ctrl+Alt+Space", talkKey: "", voiceModel: "", voiceLang: "auto", voiceMic: "", voiceMode: "hold", voiceSend: true, voiceWake: false, voiceCall: "", speak: "voice", speakVoice: "", speakRate: 1, sendFree: false, shellFree: false, compactAt: 32000, skydive: false, grid: "auto", skyCursor: true, skyNotes: true };
export function asstPrefs(): AsstPrefs {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<AsstPrefs>;
    return {
      mode: v.mode === "read" || v.mode === "free" ? v.mode : "ask",
      groups: { ...DEFAULTS.groups, ...(v.groups ?? {}) },
      chat: typeof v.chat === "string" ? v.chat : "",
      banks: Array.isArray(v.banks) ? v.banks.filter((x): x is string => typeof x === "string") : DEFAULT_BANKS,
      shell: v.shell === true,
      widget: v.widget !== false,
      hotkey: typeof v.hotkey === "string" ? v.hotkey : DEFAULTS.hotkey,
      talkKey: typeof v.talkKey === "string" ? v.talkKey : "",
      voiceModel: typeof v.voiceModel === "string" ? v.voiceModel : "",
      voiceLang: typeof v.voiceLang === "string" && v.voiceLang ? v.voiceLang : "auto",
      voiceMic: typeof v.voiceMic === "string" ? v.voiceMic : "",
      voiceMode: v.voiceMode === "pause" ? "pause" : "hold",
      voiceSend: v.voiceSend !== false,
      voiceWake: v.voiceWake === true,
      voiceCall: typeof v.voiceCall === "string" ? v.voiceCall.slice(0, 60) : "",
      speak: v.speak === "off" || v.speak === "always" ? v.speak : "voice",
      speakVoice: typeof v.speakVoice === "string" ? v.speakVoice : "",
      speakRate: typeof v.speakRate === "number" && v.speakRate >= 0.5 && v.speakRate <= 2 ? v.speakRate : 1,
      sendFree: v.sendFree === true,
      shellFree: v.shellFree === true,
      skydive: v.skydive === true,
      grid: v.grid === "pixels" || v.grid === "1000" ? v.grid : "auto",
      skyCursor: v.skyCursor !== false,
      skyNotes: v.skyNotes !== false,
      compactAt: typeof v.compactAt === "number" && (v.compactAt === 0 || (v.compactAt >= 2000 && v.compactAt <= 2_000_000)) ? Math.round(v.compactAt) : DEFAULTS.compactAt,
    };
  } catch {
    return { ...DEFAULTS, groups: { ...DEFAULTS.groups } };
  }
}
/** Does a step the rules always ask about go without asking? Only sending and plain PowerShell commands (not ones that
 *  delete or stop something), only in Free mode, only when the person turned that on. */
export const sendsFreely = (why: string, mode: string) => mode === "free" && ((why === "send" && asstPrefs().sendFree) || (why === "shell" && asstPrefs().shellFree));
export function setAsstPrefs(p: Partial<AsstPrefs>) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...asstPrefs(), ...p }));
  } catch {}
}
