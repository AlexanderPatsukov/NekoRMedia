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
  kind?: "num" | "color" | "bool" | "choice";
  /** a choice's options (English, Russian); its value is the option's index */
  options?: [string, string][];
}

export interface FxDef {
  type: string;
  label: string;
  labelRu: string;
  icon: string;
  params: ParamDef[];
  /** audio effects: the add menu's submenu (repair, tone, dynamics, space) */
  group?: "repair" | "tone" | "dynamics" | "space";
  /** a line under the effect's name in the panel */
  hint?: string;
  hintRu?: string;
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
      P("shadows", "Shadows", "Тени", 0, -100, 100, 0.5, "", 1),
      P("highlights", "Highlights", "Света", 0, -100, 100, 0.5, "", 1),
      P("vibrance", "Vibrance", "Красочность", 0, -100, 100, 0.5, "", 1),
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
    type: "pixelate", label: "Pixelate", labelRu: "Мозаика", icon: "grid",
    hint: "Big square pixels. With an adjustment layer and a mask it hides a face or a number plate.",
    hintRu: "Крупные квадратные пиксели. С корректирующим слоем и маской прячет лицо или номер.",
    params: [P("size", "Block size", "Размер блока", 24, 1, 400, 0.5, " px", 1)],
  },
  {
    type: "glow", label: "Glow", labelRu: "Свечение", icon: "sun",
    hint: "Bright parts shine and bleed light around them.",
    hintRu: "Яркие места светятся и подсвечивают всё вокруг.",
    params: [
      P("amount", "Intensity", "Сила", 80, 0, 300, 0.5, "%", 1),
      P("radius", "Radius", "Радиус", 30, 0, 300, 0.5, " px", 1),
      P("threshold", "Threshold", "Порог яркости", 60, 0, 100, 0.5, "%", 1),
    ],
  },
  {
    type: "grain", label: "Film grain", labelRu: "Зерно плёнки", icon: "sparkle",
    params: [P("amount", "Amount", "Сила", 25, 0, 100, 0.5, "%", 1), P("size", "Size", "Размер", 1.5, 0.5, 10, 0.1, " px", 1)],
  },
  {
    type: "rgbsplit", label: "Chromatic aberration", labelRu: "Хроматическая аберрация", icon: "layers",
    hint: "Red and blue drift apart, like a cheap lens or a glitch.",
    hintRu: "Красный и синий расходятся в стороны, как у дешёвого объектива или при глитче.",
    params: [P("amount", "Offset", "Сдвиг", 8, 0, 200, 0.1, " px", 1), P("angle", "Angle", "Угол", 0, -180, 180, 0.5, "°", 1)],
  },
  {
    type: "lumakey", label: "Luma key", labelRu: "Яркостный ключ", icon: "eclipse",
    hint: "Makes dark parts transparent: fire, sparks or smoke shot on black.",
    hintRu: "Делает тёмное прозрачным: огонь, искры или дым, снятые на чёрном.",
    params: [
      P("threshold", "Threshold", "Порог", 15, 0, 100, 0.5, "%", 1),
      P("softness", "Softness", "Мягкость", 15, 0, 100, 0.5, "%", 1),
      { key: "invert", label: "Key out bright", labelRu: "Убирать светлое", def: [0], step: 1, kind: "bool" },
    ],
  },
  {
    type: "letterbox", label: "Cinema bars", labelRu: "Кинополосы", icon: "film",
    params: [
      P("ratio", "Aspect ratio", "Соотношение сторон", 2.39, 1, 4, 0.01, ":1", 2),
      { key: "color", label: "Color", labelRu: "Цвет", def: [0, 0, 0], step: 1, kind: "color" },
    ],
  },
  {
    type: "shake", label: "Camera shake", labelRu: "Тряска камеры", icon: "shake",
    params: [P("amount", "Amount", "Сила", 20, 0, 400, 0.5, " px", 1), P("rotation", "Rotation", "Поворот", 1, 0, 20, 0.05, "°", 2), P("speed", "Speed", "Скорость", 8, 0.1, 40, 0.1, " Hz", 1)],
  },
];

/**
 * Audio effects (audio clips). Static values (no keyframes). Three kinds, by where they run:
 * - repair (declip, declick, denoise, deess): ffmpeg once over the whole source into a cached copy the clip then plays
 *   and exports from (repair_filters in src-tauri/src/export.rs, audiofx.ts's processedSource);
 * - filters (voice, hum, filter, compressor, eq): Web Audio nodes in the preview, twins of the exporter's ffmpeg
 *   filters (audio_fx_filters in export.rs);
 * - the rest (gate … limiter): the same code in an AudioWorklet and in the exporter (audiodsp.ts / audiodsp.rs).
 * Each kind runs in a fixed order whatever the order in the clip's list.
 */
export const AUDIO_FX: FxDef[] = [
  {
    type: "denoise", label: "Noise reduction", labelRu: "Шумоподавление", icon: "volume", group: "repair",
    hint: "Hiss, hum of fans and room noise", hintRu: "Шипение, шум вентиляторов и комнаты",
    params: [P("amount", "Reduction", "Подавление", 12, 1, 40, 1, " dB", 0)],
  },
  {
    type: "declick", label: "Click removal", labelRu: "Удаление щелчков", icon: "volume", group: "repair",
    hint: "Clicks, pops and mouth noises", hintRu: "Щелчки, треск и причмокивания",
    params: [P("strength", "Strength", "Сила", 50, 0, 100, 1, "%", 0)],
  },
  {
    type: "declip", label: "Declip", labelRu: "Удаление перегруза", icon: "volume", group: "repair",
    hint: "Restores peaks cut off by a too loud recording", hintRu: "Восстанавливает пики, срезанные слишком громкой записью",
    params: [P("strength", "Strength", "Сила", 50, 0, 100, 1, "%", 0)],
  },
  {
    type: "deess", label: "De-esser", labelRu: "Де-эссер", icon: "volume", group: "repair",
    hint: "Softens harsh S and SH sounds", hintRu: "Смягчает резкие «с» и «ш»",
    params: [P("strength", "Strength", "Сила", 50, 0, 100, 1, "%", 0)],
  },
  {
    type: "hum", label: "Hum removal", labelRu: "Удаление гула", icon: "volume", group: "repair",
    hint: "Mains hum: 50 Hz in Europe, 60 Hz in America", hintRu: "Гул сети: 50 Гц в Европе, 60 Гц в Америке",
    params: [P("freq", "Frequency", "Частота", 50, 50, 60, 10, " Hz", 0), P("harmonics", "Harmonics", "Гармоники", 4, 1, 8, 1, "", 0), P("q", "Narrowness", "Узость", 30, 5, 100, 1, "", 0)],
  },
  {
    type: "voice", label: "Voice enhance", labelRu: "Улучшение голоса", icon: "volume", group: "tone",
    params: [
      P("highpass", "Low cut", "Срез низов", 80, 0, 300, 1, " Hz", 0),
      P("presence", "Presence", "Разборчивость", 3, -6, 9, 0.1, " dB", 1),
      P("compress", "Compression", "Компрессия", 50, 0, 100, 1, "%", 0),
    ],
  },
  {
    type: "eq", label: "Equalizer", labelRu: "Эквалайзер", icon: "volume", group: "tone",
    params: [P("low", "Low", "Низы", 0, -15, 15, 0.1, " dB", 1), P("mid", "Mid", "Середина", 0, -15, 15, 0.1, " dB", 1), P("high", "High", "Верхи", 0, -15, 15, 0.1, " dB", 1)],
  },
  {
    type: "filter", label: "Low and high cut", labelRu: "Срез низов и верхов", icon: "volume", group: "tone",
    hint: "Cut both for a phone or radio sound", hintRu: "Срежь оба, и звук станет как из телефона или рации",
    params: [P("lowcut", "Low cut", "Срез низов", 20, 20, 2000, 1, " Hz", 0), P("highcut", "High cut", "Срез верхов", 20000, 500, 20000, 10, " Hz", 0)],
  },
  {
    type: "distortion", label: "Distortion", labelRu: "Перегруз", icon: "volume", group: "tone",
    params: [P("drive", "Drive", "Сила", 40, 0, 100, 1, "%", 0), P("mix", "Mix", "Смесь", 100, 0, 100, 1, "%", 0)],
  },
  {
    type: "compressor", label: "Compressor", labelRu: "Компрессор", icon: "volume", group: "dynamics",
    hint: "Evens out loud and quiet parts", hintRu: "Выравнивает громкие и тихие места",
    params: [
      P("threshold", "Threshold", "Порог", -20, -60, 0, 0.5, " dB", 1),
      P("ratio", "Ratio", "Степень", 4, 1, 20, 0.1, ":1", 1),
      P("attack", "Attack", "Атака", 10, 0.1, 200, 0.1, " ms", 1),
      P("release", "Release", "Восстановление", 150, 10, 1000, 1, " ms", 0),
      P("makeup", "Makeup gain", "Усиление", 0, 0, 24, 0.1, " dB", 1),
    ],
  },
  {
    type: "gate", label: "Noise gate", labelRu: "Гейт", icon: "volume", group: "dynamics",
    hint: "Mutes the pauses between words", hintRu: "Глушит паузы между словами",
    params: [
      P("threshold", "Threshold", "Порог", -45, -80, 0, 0.5, " dB", 1),
      P("range", "Reduction", "Приглушение", -40, -80, 0, 0.5, " dB", 1),
      P("attack", "Attack", "Атака", 5, 0.1, 100, 0.1, " ms", 1),
      P("release", "Release", "Восстановление", 150, 10, 1000, 1, " ms", 0),
    ],
  },
  {
    type: "limiter", label: "Limiter", labelRu: "Лимитер", icon: "volume", group: "dynamics",
    hint: "Never louder than the ceiling, after every other effect", hintRu: "Не громче потолка, после всех остальных эффектов",
    params: [P("ceiling", "Ceiling", "Потолок", -1, -20, 0, 0.1, " dB", 1), P("release", "Release", "Восстановление", 80, 10, 1000, 1, " ms", 0)],
  },
  {
    type: "reverb", label: "Reverb", labelRu: "Реверберация", icon: "volume", group: "space",
    params: [
      P("size", "Room size", "Размер комнаты", 50, 0, 100, 1, "%", 0),
      P("damping", "Damping", "Глушение", 50, 0, 100, 1, "%", 0),
      P("predelay", "Pre-delay", "Предзадержка", 10, 0, 200, 1, " ms", 0),
      P("width", "Width", "Ширина", 100, 0, 100, 1, "%", 0),
      P("mix", "Mix", "Смесь", 30, 0, 100, 1, "%", 0),
    ],
  },
  {
    type: "echo", label: "Echo", labelRu: "Эхо", icon: "volume", group: "space",
    params: [P("time", "Delay", "Задержка", 350, 10, 2000, 1, " ms", 0), P("feedback", "Repeats", "Повторы", 35, 0, 95, 1, "%", 0), P("mix", "Mix", "Смесь", 35, 0, 100, 1, "%", 0)],
  },
  {
    type: "chorus", label: "Chorus", labelRu: "Хорус", icon: "volume", group: "space",
    params: [P("rate", "Rate", "Скорость", 0.8, 0.01, 10, 0.01, " Hz", 2), P("depth", "Depth", "Глубина", 6, 0, 30, 0.1, " ms", 1), P("mix", "Mix", "Смесь", 50, 0, 100, 1, "%", 0)],
  },
  {
    type: "flanger", label: "Flanger", labelRu: "Флэнжер", icon: "volume", group: "space",
    params: [
      P("rate", "Rate", "Скорость", 0.25, 0.01, 10, 0.01, " Hz", 2),
      P("depth", "Depth", "Глубина", 3, 0, 10, 0.1, " ms", 1),
      P("feedback", "Feedback", "Обратная связь", 50, -95, 95, 1, "%", 0),
      P("mix", "Mix", "Смесь", 50, 0, 100, 1, "%", 0),
    ],
  },
  {
    type: "phaser", label: "Phaser", labelRu: "Фейзер", icon: "volume", group: "space",
    params: [
      P("rate", "Rate", "Скорость", 0.5, 0.01, 10, 0.01, " Hz", 2),
      P("depth", "Depth", "Глубина", 70, 0, 100, 1, "%", 0),
      P("feedback", "Feedback", "Обратная связь", 40, -95, 95, 1, "%", 0),
      P("mix", "Mix", "Смесь", 50, 0, 100, 1, "%", 0),
    ],
  },
  {
    type: "width", label: "Stereo width", labelRu: "Ширина стерео", icon: "volume", group: "space",
    hint: "0% is mono, above 100% wider", hintRu: "0% — моно, больше 100% — шире",
    params: [P("width", "Width", "Ширина", 150, 0, 300, 1, "%", 0)],
  },
];

/** audio effects that run once over the source into a cached copy */
export const REPAIR_FX = ["declip", "declick", "denoise", "deess"];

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
  /** the effect's id (Graphics: its values at other moments, for particles) */
  id?: string;
}

/** how long an effect with a range takes to come in and go out (s), so sound does not click (RANGE_RAMP in model.rs) */
export const RANGE_RAMP = 0.01;
/** how often film grain changes (per second; GRAIN_RATE in fx.rs) */
const GRAIN_RATE = 24;

/** On at clip-local time `local`: an effect with a range works only inside it (Effect::active in model.rs). */
export function fxActive(e: Effect, local: number): boolean {
  return e.on && (!e.range || (local >= e.range[0] && local < e.range[1]));
}

/** 0..1: how much of a sound effect is heard at `local`, with a short ramp at its range's edges (Effect::mix). */
export function fxMix(e: Effect, local: number): number {
  if (!e.range) return 1;
  const c = (v: number) => Math.min(1, Math.max(0, v));
  return c((local - e.range[0]) / RANGE_RAMP + 0.5) * c((e.range[1] - local) / RANGE_RAMP + 0.5);
}

/** The clip's effects on at timeline time `t`, with their values (twin of resolve in fx.rs). */
export function resolveFx(c: Clip, t: number): ResolvedFx[] {
  if (!c.fx?.length) return [];
  const local = clipLocal(c, t);
  return c.fx
    .filter((e) => fxActive(e, local))
    .map((e) => {
      const v: Record<string, number[]> = {};
      for (const [k, p] of Object.entries(e.params)) v[k] = evalProp(p, local);
      if (e.type === "grain") v.seed = [Math.floor(local * GRAIN_RATE)];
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
