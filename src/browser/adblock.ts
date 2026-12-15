// The ad and tracker blocker as the address bar and the settings page see it. The rules, the lists and the
// exceptions live in Rust (src-tauri/src/browser/adblock.rs); this keeps the last state it sent.
import { listen } from "@tauri-apps/api/event";
import { invoke } from "../applog";

export interface AdList {
  id: string;
  name: string;
  url: string;
  license: string;
  on: boolean;
  /** when it was fetched, ms (null: never) */
  updated: number | null;
  rules: number;
}
export interface AdState {
  on: boolean;
  /** rules are loaded (none before the first fetch) */
  ready: boolean;
  updating: boolean;
  /** the last fetch reached none of the lists */
  offline: boolean;
  lists: AdList[];
  allow: string[];
}

let state: AdState = { on: true, ready: false, updating: false, offline: false, lists: [], allow: [] };
const subs = new Set<() => void>();
let started = false;

export const adState = () => state;
/** Calls `f` each time the state changes; returns the way to stop. */
export function onAdState(f: () => void): () => void {
  subs.add(f);
  return () => void subs.delete(f);
}
function set(s: AdState) {
  state = s;
  subs.forEach((f) => f());
}

/** Starts the blocker (the lists on disk at once, a fetch when one is due) and follows what it says. */
export async function startAdblock() {
  if (started) return;
  started = true;
  void listen<AdState>("browser://adblock", (e) => set(e.payload));
  try {
    set(await invoke<AdState>("browser_adblock_state"));
  } catch {}
}

/** The site an address is on, as exceptions are kept: the host without `www.` (empty for other than http and https). */
export function siteOf(url: string): string {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return u.hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
  } catch {
    return "";
  }
}
/** The person switched the blocker off for this address's site. */
export function allowedOn(url: string): boolean {
  const s = siteOf(url);
  return !!s && state.allow.some((a) => s === a || s.endsWith(`.${a}`));
}
/** The site the exception that covers this address is kept under (a parent of the address's own site, maybe). */
export function exceptionFor(url: string): string {
  const s = siteOf(url);
  return state.allow.find((a) => s === a || s.endsWith(`.${a}`)) ?? s;
}

const call = async (cmd: string, args?: Record<string, unknown>) => {
  try {
    set(await invoke<AdState>(cmd, args));
  } catch {}
};
export const setAdblock = (on: boolean) => call("browser_adblock_set", { on });
export const setAdList = (id: string, on: boolean) => call("browser_adblock_set", { list: id, listOn: on });
/** Leaves a site alone (`allow`) or lets the blocker work there again. */
export const setSiteAllowed = (site: string, allow: boolean) => call("browser_adblock_site", { site, allow });
export const updateLists = () => void invoke("browser_adblock_update").catch(() => {});
