// Effect presets: ready settings of one effect (a colour look is the Color correction effect with some values), and
// the one-click animations, which belong to the effect or to the motion they animate. The user's own presets (saved
// from the panel) live in localStorage. Applying one is in effects.ts (applyPreset).
import { ANIMS } from "./anims";
import { LOOKS } from "./fx";
import { getLang } from "./i18n";

export interface Preset {
  id: string;
  /** the effect type it sets, or "motion" for an animation of the clip's position, scale, rotation or opacity */
  type: string;
  label: string;
  labelRu: string;
  /** effect values to set (the rest keep their current value, or the default on a new effect) */
  values?: Record<string, number[]>;
  /** an animation preset (ANIMS id) instead of values */
  anim?: string;
  /** saved by the user */
  user?: boolean;
}

const v = (o: Record<string, number | number[]>) => Object.fromEntries(Object.entries(o).map(([k, x]) => [k, Array.isArray(x) ? x : [x]]));
const p = (type: string, id: string, label: string, labelRu: string, values: Record<string, number | number[]>): Preset => ({
  id: `${type}.${id}`,
  type,
  label,
  labelRu,
  values: v(values),
});

const BUILTIN: Preset[] = [
  ...LOOKS.map((l) => ({ id: `color.${l.id}`, type: "color", label: l.label, labelRu: l.labelRu, values: l.values })),
  p("color", "night", "Day for night", "Ночь из дня", { exposure: -1, temperature: -40, saturation: 70, highlights: -30 }),
  p("color", "bright", "Bright day", "Солнечный день", { shadows: 20, highlights: -10, vibrance: 40, temperature: 10 }),
  p("vignette", "soft", "Soft", "Мягкая", { amount: 35, size: 55, softness: 80 }),
  p("vignette", "strong", "Strong", "Сильная", { amount: 80, size: 35, softness: 50 }),
  p("blur", "background", "Background", "Для фона", { radius: 40 }),
  p("glow", "soft", "Soft glow", "Мягкое", { amount: 50, radius: 40, threshold: 70 }),
  p("glow", "dreamy", "Dreamy", "Сказочное", { amount: 120, radius: 80, threshold: 40 }),
  p("glow", "neon", "Neon", "Неон", { amount: 200, radius: 12, threshold: 50 }),
  p("grain", "fine", "Fine film", "Мелкое", { amount: 15, size: 1 }),
  p("grain", "heavy", "Old film", "Старая плёнка", { amount: 45, size: 2.5 }),
  p("rgbsplit", "subtle", "Subtle", "Лёгкая", { amount: 3, angle: 0 }),
  p("rgbsplit", "glitch", "Glitch", "Глитч", { amount: 20, angle: 15 }),
  p("pixelate", "censor", "Censor", "Цензура", { size: 40 }),
  p("pixelate", "retro", "Retro game", "Ретро-игра", { size: 8 }),
  p("letterbox", "scope", "Widescreen 2.39:1", "Широкий экран 2.39:1", { ratio: 2.39 }),
  p("letterbox", "univisium", "2:1", "2:1", { ratio: 2 }),
  p("letterbox", "flat", "1.85:1", "1.85:1", { ratio: 1.85 }),
  p("frame", "card", "Card", "Карточка", { radius: 40, border: 0 }),
  p("frame", "photo", "Photo", "Фото", { radius: 12, border: 14, color: [255, 255, 255] }),
  p("shake", "handheld", "Handheld", "С рук", { amount: 6, rotation: 0.3, speed: 2 }),
  p("shake", "quake", "Earthquake", "Землетрясение", { amount: 40, rotation: 2, speed: 14 }),
  p("lumakey", "black", "Fire on black", "Огонь на чёрном", { threshold: 8, softness: 25, invert: 0 }),
  p("lumakey", "white", "Ink on white", "Рисунок на белом", { threshold: 75, softness: 20, invert: 1 }),
  // sound
  p("reverb", "room", "Room", "Комната", { size: 30, damping: 60, width: 100, mix: 20, predelay: 5 }),
  p("reverb", "hall", "Hall", "Зал", { size: 75, damping: 40, width: 100, mix: 30, predelay: 25 }),
  p("reverb", "cathedral", "Cathedral", "Собор", { size: 95, damping: 20, width: 100, mix: 40, predelay: 40 }),
  p("echo", "slapback", "Slapback", "Короткое", { time: 120, feedback: 10, mix: 30 }),
  p("echo", "canyon", "Canyon", "Каньон", { time: 450, feedback: 45, mix: 35 }),
  p("filter", "phone", "Telephone", "Телефон", { lowcut: 400, highcut: 3400 }),
  p("filter", "radio", "Radio", "Радио", { lowcut: 250, highcut: 5000 }),
  p("filter", "wall", "Behind a wall", "За стеной", { lowcut: 20, highcut: 500 }),
  p("compressor", "gentle", "Gentle", "Мягкий", { threshold: -18, ratio: 2.5, attack: 15, release: 200, makeup: 3 }),
  p("compressor", "podcast", "Podcast voice", "Голос для подкаста", { threshold: -24, ratio: 4, attack: 5, release: 120, makeup: 6 }),
  p("eq", "warm", "Warmer", "Теплее", { low: 4, mid: 0, high: -2 }),
  p("eq", "bright", "Brighter", "Ярче", { low: -2, mid: 0, high: 4 }),
  // animations: the masks' reveals belong to the Mask effect, the rest to the clip's motion
  ...ANIMS.map((a) => ({ id: `anim.${a.id}`, type: a.base ?? "motion", label: a.label, labelRu: a.labelRu, anim: a.id })),
];

const KEY = "nv.fxPresets";

function loadUser(): Preset[] {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) ?? "[]") as { id: string; type: string; name: string; values: Record<string, number[]> }[];
    return list.map((x) => ({ id: x.id, type: x.type, label: x.name, labelRu: x.name, values: x.values, user: true }));
  } catch {
    return [];
  }
}

function storeUser(list: Preset[]) {
  localStorage.setItem(KEY, JSON.stringify(list.map((x) => ({ id: x.id, type: x.type, name: x.label, values: x.values }))));
}

/** The presets of an effect type ("motion" for the clip's motion): built-in first, then the user's. */
export function presetsFor(type: string): Preset[] {
  return [...BUILTIN.filter((x) => x.type === type), ...loadUser().filter((x) => x.type === type)];
}

export function presetById(id: string): Preset | undefined {
  return BUILTIN.find((x) => x.id === id) ?? loadUser().find((x) => x.id === id);
}

export const presetLabel = (x: Preset) => (getLang() === "ru" ? x.labelRu : x.label);

/** Saves the user's own preset of an effect (replaces one of the same type and name). */
export function saveUserPreset(type: string, name: string, values: Record<string, number[]>): Preset {
  const list = loadUser().filter((x) => !(x.type === type && x.label === name));
  const x: Preset = { id: `user.${Date.now().toString(36)}`, type, label: name, labelRu: name, values, user: true };
  list.push(x);
  storeUser(list);
  return x;
}

export function deleteUserPreset(id: string) {
  storeUser(loadUser().filter((x) => x.id !== id));
}
