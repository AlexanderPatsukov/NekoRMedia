// Effects, transitions and the per-frame render plan.
// Every formula here has a twin in src-tauri/src/fx.rs: the monitor (WebGL) and the export (Rust)
// must produce the same picture.
import { evalProp } from "./keyframes";
import type { Clip, Effect, Project, Prop, Transition } from "./model";
import { clipEnd, clipLocal, uid } from "./model";

// ------------------------------------------------------------ effect registry

export interface ParamDef {
  key: string;
  label: string;
  labelRu: string;
  def: number[];
  min?: number;
  max?: number;
  step: number;
  unit?: string;
  decimals?: number;
  kind?: "num" | "color" | "bool";
}

export interface FxDef {
  type: string;
  label: string;
  labelRu: string;
  icon: string;
  params: ParamDef[];
}

const P = (key: string, label: string, labelRu: string, def: number, min: number, max: number, step: number, unit = "", decimals = 0): ParamDef => ({
  key, label, labelRu, def: [def], min, max, step, unit, decimals, kind: "num",
});

export const FX: FxDef[] = [
  {
    type: "color", label: "Color correction", labelRu: "Цветокоррекция", icon: "contrast",
    params: [
      P("exposure", "Exposure", "Экспозиция", 0, -3, 3, 0.01, " EV", 2),
      P("contrast", "Contrast", "Контраст", 0, -100, 100, 0.5, "", 1),
      P("saturation", "Saturation", "Насыщенность", 100, 0, 300, 0.5, "%", 1),
      P("temperature", "Temperature", "Температура", 0, -100, 100, 0.5, "", 1),
      P("tint", "Tint", "Оттенок", 0, -100, 100, 0.5, "", 1),
      P("hue", "Hue", "Тон", 0, -180, 180, 0.5, "°", 1),
    ],
  },
  { type: "blur", label: "Gaussian blur", labelRu: "Размытие", icon: "droplet", params: [P("radius", "Blurriness", "Размытие", 20, 0, 300, 0.5, " px", 1)] },
  { type: "sharpen", label: "Sharpen", labelRu: "Резкость", icon: "aperture", params: [P("amount", "Amount", "Сила", 50, 0, 300, 1, "%", 0)] },
  {
    type: "chromakey", label: "Chroma key", labelRu: "Хромакей", icon: "pipette",
    params: [
      { key: "key", label: "Key color", labelRu: "Цвет ключа", def: [0, 255, 0], step: 1, kind: "color" },
      P("similarity", "Similarity", "Допуск", 40, 0, 100, 0.5, "%", 1),
      P("smoothness", "Smoothness", "Мягкость", 10, 0, 100, 0.5, "%", 1),
      P("spill", "Spill suppression", "Подавление засветки", 50, 0, 100, 0.5, "%", 1),
    ],
  },
  { type: "lut", label: "LUT (.cube)", labelRu: "LUT (.cube)", icon: "palette", params: [P("intensity", "Intensity", "Сила", 100, 0, 100, 0.5, "%", 1)] },
  {
    type: "vignette", label: "Vignette", labelRu: "Виньетка", icon: "circle",
    params: [P("amount", "Amount", "Сила", 50, 0, 100, 0.5, "%", 1), P("size", "Size", "Размер", 50, 0, 100, 0.5, "%", 1), P("softness", "Softness", "Мягкость", 60, 0, 100, 0.5, "%", 1)],
  },
  {
    type: "crop", label: "Crop", labelRu: "Обрезка", icon: "crop",
    params: [P("left", "Left", "Слева", 0, 0, 100, 0.1, "%", 1), P("right", "Right", "Справа", 0, 0, 100, 0.1, "%", 1), P("top", "Top", "Сверху", 0, 0, 100, 0.1, "%", 1), P("bottom", "Bottom", "Снизу", 0, 0, 100, 0.1, "%", 1)],
  },
  {
    type: "flip", label: "Flip", labelRu: "Отражение", icon: "flip",
    params: [
      { key: "h", label: "Horizontal", labelRu: "По горизонтали", def: [1], step: 1, kind: "bool" },
      { key: "v", label: "Vertical", labelRu: "По вертикали", def: [0], step: 1, kind: "bool" },
    ],
  },
  {
    type: "mask", label: "Mask", labelRu: "Маска", icon: "crop",
    params: [
      P("x", "Center X", "Центр X", 50, -50, 150, 0.1, "%", 1),
      P("y", "Center Y", "Центр Y", 50, -50, 150, 0.1, "%", 1),
      P("width", "Width", "Ширина", 60, 0, 300, 0.1, "%", 1),
      P("height", "Height", "Высота", 60, 0, 300, 0.1, "%", 1),
      P("feather", "Feather", "Растушёвка", 5, 0, 100, 0.1, "%", 1),
      { key: "ellipse", label: "Ellipse", labelRu: "Эллипс", def: [0], step: 1, kind: "bool" },
      { key: "invert", label: "Invert", labelRu: "Инвертировать", def: [0], step: 1, kind: "bool" },
    ],
  },
  {
    type: "frame", label: "Rounded frame", labelRu: "Скруглённая рамка", icon: "frame",
    params: [
      P("radius", "Corner radius", "Радиус углов", 60, 0, 2000, 1, " px", 0),
      P("border", "Border", "Обводка", 0, 0, 300, 0.5, " px", 1),
      { key: "color", label: "Border color", labelRu: "Цвет обводки", def: [255, 255, 255], step: 1, kind: "color" },
    ],
  },
  {
    type: "shake", label: "Camera shake", labelRu: "Тряска камеры", icon: "shake",
    params: [P("amount", "Amount", "Сила", 20, 0, 400, 0.5, " px", 1), P("rotation", "Rotation", "Поворот", 1, 0, 20, 0.05, "°", 2), P("speed", "Speed", "Скорость", 8, 0.1, 40, 0.1, " Hz", 1)],
  },
];

/**
 * Audio effects (audio clips). Static values (no keyframes). Twin: audio_fx_filters in src-tauri/src/export.rs;
 * the preview builds the same chain with WebAudio (audiofx.ts). Noise reduction plays a cached processed copy.
 */
export const AUDIO_FX: FxDef[] = [
  {
    type: "voice", label: "Voice enhance", labelRu: "Улучшение голоса", icon: "volume",
    params: [
      P("highpass", "Low cut", "Срез низов", 80, 0, 300, 1, " Hz", 0),
      P("presence", "Presence", "Разборчивость", 3, -6, 9, 0.1, " dB", 1),
      P("compress", "Compression", "Компрессия", 50, 0, 100, 1, "%", 0),
    ],
  },
  {
    type: "eq", label: "Equalizer", labelRu: "Эквалайзер", icon: "volume",
    params: [P("low", "Low", "Низы", 0, -15, 15, 0.1, " dB", 1), P("mid", "Mid", "Середина", 0, -15, 15, 0.1, " dB", 1), P("high", "High", "Верхи", 0, -15, 15, 0.1, " dB", 1)],
  },
  { type: "denoise", label: "Noise reduction", labelRu: "Шумоподавление", icon: "volume", params: [P("amount", "Reduction", "Подавление", 12, 1, 40, 1, " dB", 0)] },
];

export const fxDef = (type: string) => FX.find((f) => f.type === type) ?? AUDIO_FX.find((f) => f.type === type);
export const isAudioFx = (type: string) => AUDIO_FX.some((f) => f.type === type);

/** compress amount 0..100 -> threshold dB, ratio, makeup dB (twin of compressor_params in export.rs) */
export function compressorParams(amount: number): [number, number, number] {
  const a = Math.min(100, Math.max(0, amount)) / 100;
  return [-10 - 25 * a, 1 + 5 * a, 8 * a];
}

export function newEffect(type: string, values?: Record<string, number[]>): Effect {
  const d = fxDef(type)!;
  const params: Record<string, Prop> = {};
  for (const p of d.params) params[p.key] = { v: (values?.[p.key] ?? p.def).slice(), anim: false, keys: [] };
  return { id: uid("e"), type, on: true, params };
}

/** Colour looks shipped as presets of the Color correction effect. */
export const LOOKS: { id: string; label: string; labelRu: string; values: Record<string, number[]> }[] = [
  { id: "cinematic", label: "Cinematic", labelRu: "Кино", values: { contrast: [18], saturation: [85], temperature: [-12], tint: [4] } },
  { id: "warm", label: "Warm", labelRu: "Тёплый", values: { temperature: [35], saturation: [110] } },
  { id: "cool", label: "Cool", labelRu: "Холодный", values: { temperature: [-35], tint: [-5] } },
  { id: "vivid", label: "Vivid", labelRu: "Сочный", values: { contrast: [12], saturation: [150] } },
  { id: "bw", label: "Black & white", labelRu: "Ч/Б", values: { saturation: [0], contrast: [15] } },
  { id: "faded", label: "Faded", labelRu: "Выцветший", values: { contrast: [-30], saturation: [75], exposure: [0.15] } },
];

// ------------------------------------------------------------ transitions

export const TRANSITIONS: { kind: string; label: string; labelRu: string }[] = [
  { kind: "dissolve", label: "Cross dissolve", labelRu: "Растворение" },
  { kind: "dipBlack", label: "Dip to black", labelRu: "Через чёрный" },
  { kind: "dipWhite", label: "Dip to white", labelRu: "Через белый" },
  { kind: "wipeLeft", label: "Wipe left", labelRu: "Шторка влево" },
  { kind: "wipeRight", label: "Wipe right", labelRu: "Шторка вправо" },
  { kind: "wipeUp", label: "Wipe up", labelRu: "Шторка вверх" },
  { kind: "wipeDown", label: "Wipe down", labelRu: "Шторка вниз" },
  { kind: "pushLeft", label: "Push left", labelRu: "Толчок влево" },
  { kind: "pushRight", label: "Push right", labelRu: "Толчок вправо" },
  { kind: "slideLeft", label: "Slide in left", labelRu: "Наезд слева" },
  { kind: "slideRight", label: "Slide in right", labelRu: "Наезд справа" },
  { kind: "zoom", label: "Zoom", labelRu: "Зум" },
  { kind: "blur", label: "Blur dissolve", labelRu: "Размытие" },
];
export const DEFAULT_TRANSITION = 0.5;

/** How a transition changes one side ("out" = outgoing clip, "in" = incoming) at progress p (0..1). */
export interface TxLayer {
  draw: boolean;
  opacity: number;
  dx: number;
  dy: number;
  scale: number;
  blur: number;
  /** sequence-space reveal rectangle [x0, y0, x1, y1] or null */
  mask: [number, number, number, number] | null;
  dip: [number, number, number, number]; // rgb 0..1, amount
}

export function txLayer(kind: string, side: "out" | "in", p: number, W: number, H: number, paired: boolean): TxLayer {
  const L: TxLayer = { draw: true, opacity: 1, dx: 0, dy: 0, scale: 1, blur: 0, mask: null, dip: [0, 0, 0, 0] };
  const inn = side === "in";
  switch (kind) {
    case "dipBlack":
    case "dipWhite": {
      const c = kind === "dipBlack" ? 0 : 1;
      // first half: outgoing goes to the colour; second half: incoming comes out of it
      if (inn) {
        L.draw = !paired || p >= 0.5;
        L.dip = [c, c, c, paired ? Math.min(1, 2 - 2 * p) : 1 - p];
      } else {
        L.draw = !paired || p < 0.5;
        L.dip = [c, c, c, paired ? Math.min(1, 2 * p) : p];
      }
      break;
    }
    case "wipeLeft":
      if (inn) L.mask = [W * (1 - p), 0, W, H];
      else if (!paired) L.mask = [0, 0, W * (1 - p), H];
      break;
    case "wipeRight":
      if (inn) L.mask = [0, 0, W * p, H];
      else if (!paired) L.mask = [W * p, 0, W, H];
      break;
    case "wipeUp":
      if (inn) L.mask = [0, H * (1 - p), W, H];
      else if (!paired) L.mask = [0, 0, W, H * (1 - p)];
      break;
    case "wipeDown":
      if (inn) L.mask = [0, 0, W, H * p];
      else if (!paired) L.mask = [0, H * p, W, H];
      break;
    case "pushLeft":
      L.dx = inn ? W * (1 - p) : -W * p;
      break;
    case "pushRight":
      L.dx = inn ? -W * (1 - p) : W * p;
      break;
    case "slideLeft":
      if (inn) L.dx = W * (1 - p);
      else if (!paired) L.opacity = 1 - p;
      break;
    case "slideRight":
      if (inn) L.dx = -W * (1 - p);
      else if (!paired) L.opacity = 1 - p;
      break;
    case "zoom":
      if (inn) {
        L.scale = 1.6 - 0.6 * p;
        L.opacity = p;
      } else {
        L.scale = 1 + 0.6 * p;
        if (!paired) L.opacity = 1 - p;
      }
      break;
    case "blur":
      L.blur = Math.sin(p * Math.PI) * 60;
      if (inn) L.opacity = p;
      else if (!paired) L.opacity = 1 - p;
      break;
    default: // dissolve: outgoing stays solid under the incoming, which fades up
      if (inn) L.opacity = p;
      else if (!paired) L.opacity = 1 - p;
  }
  return L;
}

const NO_TX: TxLayer = { draw: true, opacity: 1, dx: 0, dy: 0, scale: 1, blur: 0, mask: null, dip: [0, 0, 0, 0] };

// ------------------------------------------------------------ deterministic noise (camera shake)

function hash(i: number, s: number): number {
  const x = Math.sin(i * 12.9898 + s * 78.233) * 43758.5453;
  return (x - Math.floor(x)) * 2 - 1;
}
export function noise(x: number, s: number): number {
  const i = Math.floor(x);
  const f = x - i;
  const u = f * f * (3 - 2 * f);
  return hash(i, s) + (hash(i + 1, s) - hash(i, s)) * u;
}

// ------------------------------------------------------------ resolved effect values

export interface ResolvedFx {
  type: string;
  v: Record<string, number[]>;
  data?: Record<string, string>;
}

export function resolveFx(c: Clip, t: number): ResolvedFx[] {
  if (!c.fx?.length) return [];
  const local = clipLocal(c, t);
  return c.fx.filter((e) => e.on).map((e) => {
    const v: Record<string, number[]> = {};
    for (const [k, p] of Object.entries(e.params)) v[k] = evalProp(p, local);
    return { type: e.type, v, data: e.data };
  });
}

/** Opacity multiplier from clip fade handles. */
export function fadeGain(c: Clip, t: number): number {
  let g = 1;
  if (c.fadeIn && c.fadeIn > 0) g *= Math.min(1, Math.max(0, (t - c.start) / c.fadeIn));
  if (c.fadeOut && c.fadeOut > 0) g *= Math.min(1, Math.max(0, (clipEnd(c) - t) / c.fadeOut));
  return g;
}

// ------------------------------------------------------------ render plan

export interface LayerDraw {
  clip: Clip;
  /** timeline time used for the clip's own properties (clamped into the clip) */
  t: number;
  /** source time for video (may sit outside the clip during a transition) */
  srcTime: number;
  tx: TxLayer;
  fx: ResolvedFx[];
}

interface Win {
  tr: Transition;
  a?: Clip;
  b?: Clip;
  start: number;
  end: number;
}

/** Transition windows on the timeline, resolved against the current clips. */
export function transitionWindows(p: Project): Win[] {
  const byId = new Map(p.clips.map((c) => [c.id, c]));
  const out: Win[] = [];
  for (const tr of p.transitions ?? []) {
    const a = tr.outClip ? byId.get(tr.outClip) : undefined;
    const b = tr.inClip ? byId.get(tr.inClip) : undefined;
    if (a && b && a.trackId === b.trackId && Math.abs(clipEnd(a) - b.start) < 1e-3) {
      const cut = b.start;
      out.push({ tr, a, b, start: cut - tr.dur / 2, end: cut + tr.dur / 2 });
    } else if (b) out.push({ tr, b, start: b.start, end: b.start + tr.dur });
    else if (a) out.push({ tr, a, start: clipEnd(a) - tr.dur, end: clipEnd(a) });
  }
  return out;
}

/** How far a clip must be kept alive outside its own range because of paired transitions. */
export function clipExtension(p: Project, c: Clip): { before: number; after: number } {
  let before = 0,
    after = 0;
  for (const w of transitionWindows(p)) {
    if (!w.a || !w.b) continue;
    if (w.a === c) after = Math.max(after, w.end - clipEnd(c));
    if (w.b === c) before = Math.max(before, c.start - w.start);
  }
  return { before, after };
}

export function shakeOffset(fx: ResolvedFx[], t: number): { dx: number; dy: number; rot: number } {
  let dx = 0,
    dy = 0,
    rot = 0;
  for (const f of fx) {
    if (f.type !== "shake") continue;
    const x = t * f.v.speed[0];
    dx += f.v.amount[0] * noise(x, 1);
    dy += f.v.amount[0] * noise(x, 2);
    rot += f.v.rotation[0] * noise(x, 3);
  }
  return { dx, dy, rot };
}

/** Visual layers at time t, bottom track first. `hidden` filters tracks. */
export function planFrame(p: Project, t: number): LayerDraw[] {
  const W = p.seq.width,
    H = p.seq.height;
  const wins = transitionWindows(p);
  const out: LayerDraw[] = [];
  const vtracks = p.tracks.filter((tr) => tr.kind === "video");
  for (let i = vtracks.length - 1; i >= 0; i--) {
    const tr = vtracks[i];
    if (tr.hidden) continue;
    const layers: LayerDraw[] = [];
    for (const c of p.clips) {
      if (c.trackId !== tr.id || c.kind === "audio") continue;
      const inside = t >= c.start && t < clipEnd(c);
      // find a transition window this clip takes part in at t
      let tx = NO_TX;
      let alive = inside;
      for (const w of wins) {
        if (t < w.start || t >= w.end) continue;
        const prog = (t - w.start) / Math.max(1e-6, w.end - w.start);
        const paired = !!(w.a && w.b);
        if (w.b === c) {
          tx = txLayer(w.tr.kind, "in", prog, W, H, paired);
          alive = true;
        } else if (w.a === c) {
          tx = txLayer(w.tr.kind, "out", prog, W, H, paired);
          alive = true;
        }
      }
      if (!alive || !tx.draw) continue;
      const tc = Math.min(clipEnd(c) - 1e-4, Math.max(c.start, t));
      layers.push({
        clip: c,
        t: tc,
        srcTime: Math.max(0, c.in + (t - c.start) * c.speed),
        tx: { ...tx, opacity: tx.opacity * fadeGain(c, t) },
        fx: resolveFx(c, tc),
      });
    }
    // outgoing (earlier) clip under the incoming one
    layers.sort((x, y) => x.clip.start - y.clip.start);
    out.push(...layers);
  }
  return out;
}
