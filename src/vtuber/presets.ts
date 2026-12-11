// Presets: sets of the avatar's settings kept under a name (a model with its things, the framing, the background, the
// tracking's choices…) and put on with one click — "stream", "just chatting", "game in the corner". This computer's
// own parts (the camera, the microphone and its levels, the chat's channel) stay as they are.
import { normalizeVt, type VtSettings } from "./engine";

export const PRESETS_KEY = "nv.vtuber.presets";
/** what a preset never carries */
export const PRESET_SKIP = ["camera", "mic", "micFloor", "micFull", "chatOn", "chatChannel"] as const;
export const MAX_PRESETS = 12;

export type VtPreset = { name: string; s: Partial<VtSettings> };

/** The settings as a preset (without this computer's parts). */
export function presetOf(name: string, s: VtSettings): VtPreset {
  const o: Partial<VtSettings> = JSON.parse(JSON.stringify(s));
  for (const k of PRESET_SKIP) delete o[k];
  return { name: name.trim().slice(0, 40) || "?", s: o };
}

/** The settings with a preset put on (this computer's parts kept). */
export function withPreset(cur: VtSettings, p: VtPreset): VtSettings {
  const keep = Object.fromEntries(PRESET_SKIP.map((k) => [k, cur[k]]));
  return normalizeVt({ ...cur, ...p.s, ...keep });
}

/** Saved presets made whole (bad ones dropped, a name once). */
export function normalizePresets(v: unknown): VtPreset[] {
  if (!Array.isArray(v)) return [];
  const out: VtPreset[] = [];
  for (const o of v) {
    if (!o || typeof o !== "object") continue;
    const p = o as Partial<VtPreset>;
    if (typeof p.name !== "string" || !p.name.trim() || !p.s || typeof p.s !== "object") continue;
    if (out.some((x) => x.name === p.name)) continue;
    out.push({ name: p.name.trim().slice(0, 40), s: p.s });
    if (out.length >= MAX_PRESETS) break;
  }
  return out;
}

export function loadPresets(): VtPreset[] {
  try {
    return normalizePresets(JSON.parse(localStorage.getItem(PRESETS_KEY) ?? "[]"));
  } catch {
    return [];
  }
}

export function savePresets(list: VtPreset[]) {
  localStorage.setItem(PRESETS_KEY, JSON.stringify(list.slice(0, MAX_PRESETS)));
}

/** The list with `p` in it (one of the same name replaced in its place). */
export function putPreset(list: VtPreset[], p: VtPreset): VtPreset[] {
  const i = list.findIndex((x) => x.name === p.name);
  if (i >= 0) return list.map((x, j) => (j === i ? p : x));
  return [...list, p].slice(0, MAX_PRESETS);
}
