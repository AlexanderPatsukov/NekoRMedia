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
  /** the key held to talk ("" : none); until there is a voice it opens the widget ready to type */
  talkKey: string;
}
/** banks and payment sites the Assistant keeps its hands off; the person edits the list in the settings */
export const DEFAULT_BANKS = ["sberbank.ru", "online.sberbank.ru", "tinkoff.ru", "tbank.ru", "vtb.ru", "alfabank.ru", "gazprombank.ru", "raiffeisen.ru", "sovcombank.ru", "privatbank.ua", "privat24.ua", "monobank.ua", "oschadbank.ua", "pumb.ua", "kaspi.kz", "halykbank.kz", "paypal.com", "wise.com", "revolut.com", "qiwi.com", "yoomoney.ru", "payoneer.com", "stripe.com", "chase.com", "bankofamerica.com", "wellsfargo.com", "citi.com", "hsbc.com", "barclays.co.uk", "santander.com", "ing.com", "n26.com", "binance.com", "coinbase.com", "bybit.com", "kraken.com"];
const KEY = "nv.assistant";
const DEFAULTS: AsstPrefs = { mode: "ask", groups: { app: true, browser: true, computer: true }, chat: "", banks: DEFAULT_BANKS, shell: false, widget: true, hotkey: "Ctrl+Alt+Space", talkKey: "" };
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
    };
  } catch {
    return { ...DEFAULTS, groups: { ...DEFAULTS.groups } };
  }
}
export function setAsstPrefs(p: Partial<AsstPrefs>) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...asstPrefs(), ...p }));
  } catch {}
}
