// The browser's language model: one the person runs (Unsloth Studio, Basalt, llama.cpp, LM Studio, Ollama…) or pays for, behind an
// OpenAI-style API. The translator (pages and pictures) and the helper talk to it through src-tauri/src/llm.rs (the
// app page cannot call a local server itself). Also the Microsoft Translator key, for pages without a model.
import { listen } from "@tauri-apps/api/event";
import { invoke } from "../applog";
import { isTauri } from "../backend";
import { modelPrefs, setModelPrefs } from "../assistant/prefs";

export interface AiPrefs {
  /** the API's address, up to `/v1` */
  base: string;
  /** an API key, when the server wants one */
  key: string;
  /** the model the helper talks with ("" : the first the server lists) */
  model: string;
  /** the model for translating ("" : one with `:none` in its name if the server has one, so it does not think long) */
  fast: string;
  /** what pages are translated with */
  engine: "llm" | "ms" | "google";
  /** the Microsoft Translator key and its region (Azure, a free tier of 2 million characters a month) */
  msKey: string;
  msRegion: string;
  /** the language pages and pictures are translated to */
  to: string;
  /** sites whose pages are translated as soon as they open */
  auto: string[];
  /** sites whose pictures (comics, manga) are translated as soon as a page opens, and on as it scrolls */
  autoPics: string[];
}
const KEY = "nv.browser.ai";
const DEFAULTS: AiPrefs = { base: "http://127.0.0.1:8888/v1", key: "", model: "", fast: "", engine: "google", msKey: "", msRegion: "", to: "ru", auto: [], autoPics: [] };

/** the translator's settings here, the model's from the Assistant's settings (one model for both) */
export function aiPrefs(): AiPrefs {
  let own: Partial<AiPrefs> = {};
  try {
    own = JSON.parse(localStorage.getItem(KEY) ?? "{}");
  } catch {}
  return { ...DEFAULTS, ...own, ...modelPrefs() };
}
export function setAiPrefs(p: Partial<AiPrefs>) {
  const { base, key, model, fast, ...rest } = p;
  const m = Object.fromEntries(Object.entries({ base, key, model, fast }).filter(([, v]) => v !== undefined));
  if (Object.keys(m).length) setModelPrefs(m);
  try {
    const own = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    localStorage.setItem(KEY, JSON.stringify({ ...own, ...rest }));
  } catch {}
  if ("base" in p || "key" in p) listed = null;
}

export const LANGS: [string, string][] = [
  ["ru", "Русский"],
  ["en", "English"],
  ["uk", "Українська"],
  ["de", "Deutsch"],
  ["fr", "Français"],
  ["es", "Español"],
  ["ja", "日本語"],
  ["ko", "한국어"],
  ["zh-Hans", "中文"],
];
export const langName = (code: string) => LANGS.find((l) => l[0] === code)?.[1] ?? code;
/** the language's name in English, for the model's instructions */
export const LANG_EN: Record<string, string> = { ru: "Russian", en: "English", uk: "Ukrainian", de: "German", fr: "French", es: "Spanish", ja: "Japanese", ko: "Korean", "zh-Hans": "Simplified Chinese" };

export interface ModelInfo {
  id: string;
  vision: boolean | null;
  /** in the server's memory now (null: the server does not say) */
  loaded: boolean | null;
  /** what to show when not the id (a model of a server Unsloth Studio passes calls to: "Basalt: Qwen") */
  name?: string;
}
/** what to show for a model */
export const modelName = (m: ModelInfo) => m.name ?? m.id;

/** OpenAI-style servers people run or pay for, by their usual address (the first is the default). */
export const PROVIDERS: { name: string; base: string; key?: boolean }[] = [
  { name: "Unsloth Studio", base: "http://127.0.0.1:8888/v1", key: true },
  { name: "Basalt", base: "http://127.0.0.1:8081/v1" },
  { name: "LM Studio", base: "http://127.0.0.1:1234/v1" },
  { name: "Ollama", base: "http://127.0.0.1:11434/v1" },
  { name: "llama.cpp", base: "http://127.0.0.1:8080/v1" },
  { name: "OpenRouter", base: "https://openrouter.ai/api/v1", key: true },
  { name: "OpenAI", base: "https://api.openai.com/v1", key: true },
];
let listed: Promise<ModelInfo[]> | null = null;
/** the server's models (asked once; again after the address changes or a failure) */
export function models(again = false): Promise<ModelInfo[]> {
  if (!isTauri()) return Promise.resolve([]);
  if (!listed || again) {
    const p = aiPrefs();
    listed = invoke<ModelInfo[]>("llm_models", { base: p.base, key: p.key });
    listed.catch(() => (listed = null));
  }
  return listed;
}
/** the model to use: the chosen one, else one the server lists (for translating, one that does not think) */
export async function modelFor(kind: "chat" | "fast"): Promise<string> {
  const p = aiPrefs();
  if (kind === "fast" && p.fast) return p.fast;
  if (p.model) {
    // translating and reading pictures with the helper's model: its variant that does not think (`model:none`), when
    // the server has one (a thinking one spends its answer on thoughts and the pictures come back empty)
    if (kind === "fast" && /:(low|medium|high|xhigh|max|think\w*)$/i.test(p.model)) {
      const none = p.model.replace(/:[^:]+$/, ":none");
      if ((await models().catch(() => [] as ModelInfo[])).some((m) => m.id === none)) return none;
    }
    return p.model;
  }
  const list = await models();
  if (!list.length) throw new Error("no models");
  // the ones in memory first (Unsloth Studio lists every model it has on disk), then the ones that may see
  const inMemory = list.filter((m) => m.loaded === true);
  const near = inMemory.length ? inMemory : list;
  const seeing = near.filter((m) => m.vision !== false);
  const pool = seeing.length ? seeing : near;
  if (kind === "fast") return (pool.find((m) => /:none$/i.test(m.id)) ?? pool.find((m) => !m.id.includes(":")) ?? pool[0]).id;
  return (pool.find((m) => !m.id.includes(":")) ?? pool[0]).id;
}

export type Msg =
  | { role: "system" | "user"; content: string | Part[] }
  | { role: "assistant"; content: string; tool_calls?: ToolCall[] }
  | { role: "tool"; content: string; tool_call_id: string };
export type Part = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };
export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}
export interface Answer {
  content: string;
  tool_calls: ToolCall[] | null;
}

let seq = 1;
/** One call to its end. `signal` stops it. */
export async function chat(messages: Msg[], o: { fast?: boolean; tools?: unknown[]; temperature?: number; max?: number; signal?: AbortSignal; json?: boolean } = {}): Promise<Answer> {
  const p = aiPrefs();
  const model = await modelFor(o.fast ? "fast" : "chat");
  const rid = seq++;
  const body: Record<string, unknown> = { model, messages, temperature: o.temperature ?? 0.3, max_tokens: o.max ?? 4096 };
  if (o.tools?.length) body.tools = o.tools;
  const stop = () => void invoke("llm_cancel", { rid }).catch(() => {});
  o.signal?.addEventListener("abort", stop);
  try {
    return await invoke<Answer>("llm_chat", { rid, base: p.base, key: p.key, body });
  } finally {
    o.signal?.removeEventListener("abort", stop);
  }
}

/** One call whose answer comes in pieces: `onText` gets the text so far (and the reasoning so far). */
export async function stream(messages: Msg[], onText: (text: string, think: string) => void, o: { temperature?: number; signal?: AbortSignal } = {}): Promise<string> {
  const p = aiPrefs();
  const model = await modelFor("chat");
  const rid = seq++;
  let text = "";
  let think = "";
  let done!: (v: string) => void;
  let fail!: (e: Error) => void;
  const end = new Promise<string>((res, rej) => ((done = res), (fail = rej)));
  const un1 = await listen<{ id: number; text: string; think: string }>("llm://delta", (e) => {
    if (e.payload.id !== rid) return;
    text += e.payload.text;
    think += e.payload.think;
    onText(text, think);
  });
  const un2 = await listen<{ id: number; error: string | null; cancelled: boolean }>("llm://done", (e) => {
    if (e.payload.id !== rid) return;
    if (e.payload.error && !e.payload.cancelled) fail(new Error(e.payload.error));
    else done(text);
  });
  const stop = () => void invoke("llm_cancel", { rid }).catch(() => {});
  o.signal?.addEventListener("abort", stop);
  try {
    await invoke("llm_stream", { rid, base: p.base, key: p.key, body: { model, messages, temperature: o.temperature ?? 0.5, max_tokens: 8192 } });
    return stripThink(await end);
  } finally {
    o.signal?.removeEventListener("abort", stop);
    un1();
    un2();
  }
}

/** What a streamed call with tools ends with: the text, the model's reasoning and the tools it calls. */
export interface Turn {
  content: string;
  think: string;
  tool_calls: ToolCall[];
}
/** One call with tools whose answer comes in pieces (the Assistant): `onText` gets the text and reasoning so far; the
 * tools it calls come at the end. `signal` stops it. */
/** what a server refused (parallel_tool_calls, cache_prompt): asked without it from then on */
const refused = new Set<string>();
/** a server on this computer or the home network (llama.cpp and the like), not a cloud API that refuses fields it does
 *  not know */
const localServer = (base: string) => /^https?:\/\/(localhost|127\.|\[::1\]|0\.0\.0\.0|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(base.trim());
/** One turn with tools: several calls in one answer are asked for (llama.cpp gives only one without it), and a local
 *  server is asked to keep what it read of the start (llama.cpp's cache_prompt; newer ones do it anyway). */
/** `onCall` (Skydive): each tool call as soon as it is whole, while the model writes on (the last comes with the end) */
type TurnOpts = { signal?: AbortSignal; temperature?: number; model?: string; onCall?: (index: number, call: ToolCall) => void };
export async function streamTurn(messages: unknown[], tools: unknown[], onText: (text: string, think: string) => void, o: TurnOpts = {}): Promise<Turn> {
  for (;;) {
    const extra: Record<string, unknown> = {};
    if (tools.length && !refused.has("parallel_tool_calls")) extra.parallel_tool_calls = true;
    if (localServer(aiPrefs().base) && !refused.has("cache_prompt")) extra.cache_prompt = true;
    try {
      return await turnOnce(messages, tools, onText, o, extra);
    } catch (e) {
      const k = Object.keys(extra).find((x) => String(e).includes(x) || (x === "parallel_tool_calls" && /parallel/i.test(String(e))));
      if (!k || o.signal?.aborted) throw e;
      refused.add(k);
    }
  }
}
async function turnOnce(messages: unknown[], tools: unknown[], onText: (text: string, think: string) => void, o: TurnOpts, extra: Record<string, unknown>): Promise<Turn> {
  const p = aiPrefs();
  const model = o.model ?? (await modelFor("chat"));
  const rid = seq++;
  let text = "";
  let think = "";
  let done!: (v: Turn) => void;
  let fail!: (e: Error) => void;
  const end = new Promise<Turn>((res, rej) => ((done = res), (fail = rej)));
  const un1 = await listen<{ id: number; text: string; think: string }>("llm://delta", (e) => {
    if (e.payload.id !== rid) return;
    text += e.payload.text;
    think += e.payload.think;
    onText(text, think);
  });
  const un3 = o.onCall
    ? await listen<{ id: number; index: number; call: ToolCall }>("llm://call", (e) => {
        if (e.payload.id === rid) o.onCall?.(e.payload.index, e.payload.call);
      })
    : () => {};
  const un2 = await listen<{ id: number; error: string | null; cancelled: boolean; tool_calls?: ToolCall[]; content?: string | null }>("llm://done", (e) => {
    if (e.payload.id !== rid) return;
    if (e.payload.cancelled) fail(new DOMException("stopped", "AbortError"));
    else if (e.payload.error) fail(new Error(e.payload.error));
    else done({ content: typeof e.payload.content === "string" ? e.payload.content : text, think, tool_calls: e.payload.tool_calls ?? [] });
  });
  const stop = () => void invoke("llm_cancel", { rid }).catch(() => {});
  if (o.signal?.aborted) throw new DOMException("stopped", "AbortError");
  o.signal?.addEventListener("abort", stop);
  try {
    const body: Record<string, unknown> = { model, messages, temperature: o.temperature ?? 0.4, max_tokens: 8192 };
    if (tools.length) body.tools = tools;
    Object.assign(body, extra);
    await invoke("llm_stream", { rid, base: p.base, key: p.key, body });
    return await end;
  } finally {
    o.signal?.removeEventListener("abort", stop);
    un1();
    un2();
    un3();
  }
}

/** The reasoning a model writes into its text (`<think>…</think>`, or up to `</think>` when the server cut the opening
 * tag) apart from the answer; while it is still thinking (no closing tag yet) all of it is reasoning. */
export function splitThink(s: string): { think: string; text: string } {
  const a = s.indexOf("<think>");
  const b = s.indexOf("</think>");
  if (b < 0) return a >= 0 ? { think: s.slice(a + 7), text: s.slice(0, a) } : { think: "", text: s };
  const from = a >= 0 && a < b ? a + 7 : 0;
  return { think: s.slice(from, b), text: (a >= 0 && a < b ? s.slice(0, a) : "") + s.slice(b + 8) };
}

export function stripThink(s: string): string {
  const b = s.indexOf("</think>");
  if (b < 0) return s.trim();
  const a = s.indexOf("<think>");
  return (a >= 0 && a < b ? s.slice(0, a) + s.slice(b + 8) : s.slice(b + 8)).trim();
}

/** The JSON in a model's answer: without a ``` fence and text around it; a list cut short loses its last item. */
export function parseJson<T = unknown>(text: string): T | null {
  let s = stripThink(text).replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
  const start = s.search(/[[{]/);
  if (start < 0) return null;
  s = s.slice(start);
  try {
    return JSON.parse(s) as T;
  } catch {}
  // the end of the outermost value
  const close = s[0] === "[" ? "]" : "}";
  const end = s.lastIndexOf(close);
  if (end > 0) {
    try {
      return JSON.parse(s.slice(0, end + 1)) as T;
    } catch {}
  }
  // cut short: up to the last whole item
  for (let i = s.length - 1; i > 0; i--) {
    if (s[i] !== "}") continue;
    for (const tail of ["]", "]}", "}"]) {
      try {
        return JSON.parse(s.slice(0, i + 1) + tail) as T;
      } catch {}
    }
  }
  return null;
}

/** Google's free translator: texts (HTML kept, or plain) to `to`. */
export function translateGoogle(texts: string[], to: string, html = true): Promise<string[]> {
  return invoke<string[]>("translate_google", { texts, to, html });
}

/** Microsoft Translator with the person's key: texts (HTML kept) to `to`. */
export function translateMs(texts: string[], to: string): Promise<string[]> {
  const p = aiPrefs();
  return invoke<string[]>("translate_ms", { key: p.msKey, region: p.msRegion, texts, to, html: true });
}
