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

/** groups of tools the person can switch off (more come with the computer's tools) */
export type ToolGroup = "app" | "browser";
export interface AsstPrefs {
  /** like MCP's: only look, ask first, or free */
  mode: Mode;
  groups: Record<ToolGroup, boolean>;
  /** the talk shown last */
  chat: string;
}
const KEY = "nv.assistant";
const DEFAULTS: AsstPrefs = { mode: "ask", groups: { app: true, browser: true }, chat: "" };
export function asstPrefs(): AsstPrefs {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<AsstPrefs>;
    return {
      mode: v.mode === "read" || v.mode === "free" ? v.mode : "ask",
      groups: { ...DEFAULTS.groups, ...(v.groups ?? {}) },
      chat: typeof v.chat === "string" ? v.chat : "",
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
