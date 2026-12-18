// The Assistant's talks on disk: one JSON file each in `assistant\chats\` beside the program (src-tauri/src/assistant).
// Outside the desktop app (the page alone in a browser while building it) they live in localStorage.
import { invoke } from "../applog";
import { isTauri } from "../backend";
import type { ToolCall } from "../browser/ai";
import type { Shown } from "./tools";

/** One entry of a talk, as the person sees it and as it goes to the model. */
export type Entry =
  | {
      role: "user";
      text: string;
      images?: string[];
      at: number;
      old?: boolean;
      tab?: { url: string; title: string };
      /** asked with /auto: worked on until done */
      auto?: boolean;
      /** not the person's: the Assistant's own push to go on with an /auto request it stopped half way */
      nudge?: boolean;
    }
  | {
      role: "assistant";
      text: string;
      think?: string;
      calls?: ToolCall[];
      at: number;
      old?: boolean;
      error?: string;
      stopped?: boolean;
      /** only for the person (the talk was squeezed): never sent to the model */
      note?: boolean;
    }
  | { role: "tool"; id: string; name: string; args: string; result: string; line: string; ok: boolean; at: number; old?: boolean; image?: string; shown?: Shown };
export interface Chat {
  id: string;
  title: string;
  created: number;
  updated: number;
  messages: Entry[];
  /** what the entries marked old said, squeezed by the quick model (they stay in sight, the model gets this) */
  summary?: string;
  /** the title is no longer the first message's words: the quick model named the talk, or the person did */
  named?: boolean;
  /** Skydive: the model points on the 0–1000 grid in this talk (kept while its name cannot be had) */
  grid?: boolean;
}
export interface ChatInfo {
  id: string;
  title: string;
  updated: number;
  text: string;
}

const LS = "nv.assistant.chats";
const local = (): Record<string, Chat> => {
  try {
    return JSON.parse(localStorage.getItem(LS) ?? "{}");
  } catch {
    return {};
  }
};

export const newId = () => `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

export async function listChats(): Promise<ChatInfo[]> {
  if (isTauri()) return invoke<ChatInfo[]>("assistant_chats");
  return Object.values(local())
    .map((c) => ({ id: c.id, title: c.title, updated: c.updated, text: c.messages.filter((m) => m.role === "user").map((m) => m.text).join("\n") }))
    .sort((a, b) => b.updated - a.updated);
}
export async function loadChat(id: string): Promise<Chat | null> {
  try {
    const c = isTauri() ? await invoke<Chat>("assistant_chat_load", { id }) : local()[id];
    return c && Array.isArray(c.messages) ? c : null;
  } catch {
    return null;
  }
}
/** pictures the tools made stay in memory only (a window's picture in every saved talk would be heavy) */
const forDisk = (c: Chat): Chat => ({ ...c, messages: c.messages.map((m) => (m.role === "tool" && m.image ? { ...m, image: undefined } : m)) });
export async function saveChat(c: Chat) {
  if (isTauri()) return invoke("assistant_chat_save", { id: c.id, chat: forDisk(c) });
  const all = local();
  all[c.id] = forDisk(c);
  try {
    localStorage.setItem(LS, JSON.stringify(all));
  } catch {}
}
export async function deleteChat(id: string) {
  if (isTauri()) return invoke("assistant_chat_delete", { id });
  const all = local();
  delete all[id];
  localStorage.setItem(LS, JSON.stringify(all));
}

/** a tool's picture as an address: a data URL as it is, bare base64 as a PNG */
export const picUrl = (p: string) => (p.startsWith("data:") ? p : `data:image/png;base64,${p}`);
