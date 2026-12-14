// The Record tab's settings and the pure parts of turning them into a capture run (no DOM, no backend calls), kept
// apart from capture.ts so the tests can load them alone.
//
// Like OBS: sources (displays, cameras and windows, each set up once) and scenes. A scene is a stack of layers, bottom to top:
// the sources' pictures and HUD layers (pictures, text, panels). One run of ffmpeg serves every scene: its slots are
// the sources' pictures in an order every scene fits into, each placed, shown or hidden at once by a command; the HUD
// layers between them are drawn by the panel into transparent pictures, one under each slot and one on top, in two
// sets (the scene shown and the next one) — src-tauri/src/capture.rs.
import type { CapDevices, CapPlace, CapSlotPlace, CapSource, CaptureConfig } from "./backend";

export type Corner = "tl" | "tr" | "bl" | "br";
export type DestId = "twitch" | "youtube" | "custom";
export type Quality = "best" | "high" | "medium" | "small";
/** the recording's quality, or the stream's ("same") */
export type RecQuality = Quality | "same";
export type LayerKind = "screen" | "camera" | "window" | "avatar" | "image" | "text" | "rect";
export type SourceKind = "screen" | "camera" | "window" | "avatar";
export type Rect = [number, number, number, number];

export interface Layer {
  id: string;
  kind: LayerKind;
  name: string;
  visible: boolean;
  locked: boolean;
  /** screen, camera and window: the source shown */
  src?: string;
  /** place on the canvas, as parts of its width and height (a text layer's size follows its text) */
  x: number;
  y: number;
  w: number;
  h: number;
  /** HUD layers */
  opacity: number;
  /** screen, camera, window and image: the part of the picture cut off (left, top, right, bottom; parts of its size) */
  crop?: Crop;
  /** camera */
  circle?: boolean;
  mirror?: boolean;
  /** image */
  path?: string;
  /** text: `size` is the letters' height as a part of the canvas height; `outline` a part of that size */
  text?: string;
  font?: string;
  size?: number;
  color?: string;
  bold?: boolean;
  italic?: boolean;
  align?: "left" | "center" | "right";
  outline?: number;
  outlineColor?: string;
  shadow?: boolean;
  /** a panel behind the text (a colour), or none */
  box?: string | null;
  /** panel: `radius` and `stroke` are parts of the canvas height */
  fill?: string;
  radius?: number;
  stroke?: number;
  strokeColor?: string;
}

export type Crop = [number, number, number, number];
export const NO_CROP: Crop = [0, 0, 0, 0];
/** At least this much of the picture stays (a part of its width or height). */
const MIN_LEFT = 0.02;

/** Whether a layer's picture can be cropped (the sources and images; not text or panels). */
export const canCrop = (l: Layer) => isVideo(l) || l.kind === "image";
export const cropOf = (l: Layer): Crop => (canCrop(l) && l.crop ? l.crop : NO_CROP);

/** A crop made sane: each side 0 or more, at least `MIN_LEFT` of the picture left. */
export function cleanCrop(c: unknown): Crop {
  if (!Array.isArray(c) || c.length !== 4) return [...NO_CROP];
  let [l, t, r, b] = c.map((v) => (typeof v === "number" && isFinite(v) ? Math.max(0, Math.min(1 - MIN_LEFT, v)) : 0));
  if (l + r > 1 - MIN_LEFT) r = Math.max(0, 1 - MIN_LEFT - l);
  if (t + b > 1 - MIN_LEFT) b = Math.max(0, 1 - MIN_LEFT - t);
  return [l, t, r, b];
}

/**
 * Crops a layer to `c`, its box following so that the picture keeps its size and place on the canvas (as OBS does):
 * cutting off the left moves the box's left edge in.
 */
export function cropTo(l: Layer, c: Crop) {
  if (!canCrop(l)) return;
  const [l0, t0, r0, b0] = cropOf(l);
  const n = cleanCrop(c);
  // the whole picture's size on the canvas
  const W = l.w / Math.max(MIN_LEFT, 1 - l0 - r0),
    H = l.h / Math.max(MIN_LEFT, 1 - t0 - b0);
  l.x += (n[0] - l0) * W;
  l.y += (n[1] - t0) * H;
  l.w = (1 - n[0] - n[2]) * W;
  l.h = (1 - n[1] - n[3]) * H;
  if (n.every((v) => v === 0)) delete l.crop;
  else l.crop = n;
}

/** A display, a camera or a window, set up once and shown by layers in any scene. */
export interface Source {
  id: string;
  kind: SourceKind;
  /** "" for "Screen 1", "Camera 2", the window's title… */
  name: string;
  /** screen */
  index: number;
  /** screen and window */
  cursor: boolean;
  region: Rect | null;
  /** screen and window: grabbed by GDI (the old way) */
  gdi: boolean;
  /** camera: its name, and "1280x720@30[:mjpeg]" or "" for its own default; avatar: mode is its size, "1280x720" */
  device: string;
  mode: string;
  /** window: its title when chosen and its program ("chrome.exe", "" unknown: found again by it when the title changed) */
  title: string;
  exe: string;
  /** window: a game, grabbed as the part of its display it covers (Desktop Duplication: works fullscreen, and
   *  nothing goes into the game's process, which an anti-cheat would flag) */
  game: boolean;
  /** avatar: its frames a second (the run's at most) */
  fps: number;
}

export interface Scene {
  id: string;
  /** "" for "Scene 1"… */
  name: string;
  /** bottom to top */
  layers: Layer[];
}

export interface CapSettings {
  sources: Source[];
  scenes: Scene[];
  /** the scene shown */
  scene: string;
  transition: { kind: "cut" | "fade"; ms: number };
  /** the canvas where nothing covers it */
  background: string;
  mic: { on: boolean; id: string; gain: number; muted: boolean };
  system: { on: boolean; id: string; gain: number; muted: boolean };
  /** "source" (the first display's size) or an output height */
  canvas: string;
  fps: number;
  folder: string;
  /** "NekoRMedia_2026-12-05_09-04-07" instead of spaces */
  noSpaces: boolean;
  format: "mp4" | "mkv";
  quality: RecQuality;
  encoder: string;
  /** the encoder's preset, "" for a good default */
  preset: string;
  toTimeline: boolean;
  dests: Record<DestId, { on: boolean; server: string }>;
  bitrate: number;
  audioBitrate: number;
  /** one display alone to a graphics-card encoder, the frames never leaving the card (nothing changes while live) */
  fast: boolean;
  /** displays grabbed by the app's own capture (Rust Desktop Duplication) instead of ffmpeg's ddagrab */
  ownCapture: boolean;
  /** the canvas built on the graphics card where the scene allows it (windows, the avatar, HUD); off: by ffmpeg on the processor */
  gpuCompose: boolean;
  /** the preview at the canvas's frame rate (like OBS); off: 15 a second, lighter for a weak computer */
  smoothPreview: boolean;
  /** the preview's sharpness, 1 (light) … 5 (full size): see `previewOf` */
  preview: number;
  /** global hotkeys, heard while another program is in front */
  hotkeys: Hotkeys;
}

/** Key combos ("Ctrl+Shift+KeyR", "" for none) for the Record tab's actions, like OBS's hotkeys. */
export interface Hotkeys {
  /** start or stop the recording */
  record: string;
  /** start or stop the stream */
  stream: string;
  /** go to the next scene (after the last, the first) */
  next: string;
  /** scene id: its combo */
  scenes: Record<string, string>;
  /** the avatar's expressions held on a key (the VTuber tab's): expression: its combo */
  emo: Partial<Record<EmoKey, string>>;
  /** the avatar's emotes (a wave, a bow…): emote: its combo */
  emote: Partial<Record<EmoteKey, string>>;
}

/** The avatar's expressions a hotkey holds (pressed again, or "neutral", back to the camera's). */
export const EMO_KEYS = ["happy", "angry", "sad", "surprised", "relaxed", "neutral"] as const;
export type EmoKey = (typeof EMO_KEYS)[number];
/** The avatar's emotes a hotkey plays. */
export const EMOTE_KEYS = ["wave", "bow", "heart", "nod", "shake"] as const;
export type EmoteKey = (typeof EMOTE_KEYS)[number];

/** Ingest servers (the address can also be pasted from the service's dashboard). */
export const SERVICES: Record<DestId, { name: string; servers: [string, string][]; keyUrl: string | null; maxKbps: number; maxAudio: number }> = {
  twitch: { name: "Twitch", servers: [["rtmp://live.twitch.tv/app", "live.twitch.tv"]], keyUrl: "https://dashboard.twitch.tv/settings/stream", maxKbps: 6000, maxAudio: 160 },
  youtube: {
    name: "YouTube",
    servers: [
      ["rtmps://a.rtmps.youtube.com:443/live2", "RTMPS (encrypted)"],
      ["rtmp://a.rtmp.youtube.com/live2", "RTMP"],
    ],
    keyUrl: "https://studio.youtube.com/",
    maxKbps: 51000,
    maxAudio: 320,
  },
  custom: { name: "RTMP", servers: [], keyUrl: null, maxKbps: 100000, maxAudio: 320 },
};

// ------------------------------------------------------------ layers, sources, scenes

let idSeq = 0;
const newId = (p: string) => `${p}${Date.now().toString(36)}${(idSeq++).toString(36)}`;

export const isHud = (l: Layer) => l.kind === "image" || l.kind === "text" || l.kind === "rect";
export const isVideo = (l: Layer) => l.kind === "screen" || l.kind === "camera" || l.kind === "window" || l.kind === "avatar";

/** A new layer with its kind's defaults. */
export function newLayer(kind: LayerKind, over: Partial<Layer> = {}): Layer {
  const base: Layer = { id: newId("l"), kind, name: "", visible: true, locked: false, x: 0, y: 0, w: 1, h: 1, opacity: 1 };
  const more: Partial<Layer> =
    kind === "camera"
      ? { ...cornerRect("br", 0.22, 16 / 9, false), circle: false, mirror: false }
      : kind === "avatar"
        ? { x: 0.6, y: 0.4, w: 0.38, h: 0.6 }
        : kind === "image"
        ? { x: 0.35, y: 0.35, w: 0.3, h: 0.3, path: "" }
        : kind === "text"
          ? { x: 0.05, y: 0.06, w: 0.3, h: 0.08, text: "Text", font: "Inter Variable", size: 0.06, color: "#ffffff", bold: true, italic: false, align: "left", outline: 0, outlineColor: "#000000", shadow: true, box: null }
          : kind === "rect"
            ? { x: 0.05, y: 0.78, w: 0.4, h: 0.14, fill: "#000000", opacity: 0.6, radius: 0.012, stroke: 0, strokeColor: "#ffffff" }
            : {};
  return { ...base, ...more, ...over };
}

export function newSource(kind: SourceKind, over: Partial<Source> = {}): Source {
  return { id: newId("s"), kind, name: "", index: 0, cursor: true, region: null, gdi: false, device: "", mode: "", title: "", exe: "", game: false, fps: 60, ...over };
}

export function newScene(name = "", layers: Layer[] = []): Scene {
  return { id: newId("c"), name, layers };
}

/** A corner place (as parts of the canvas) `w` of its width wide, 16:9 or square, with a 3% margin. */
export function cornerRect(corner: Corner, w: number, aspect: number, square: boolean): { x: number; y: number; w: number; h: number } {
  // heights are parts of the canvas height: a 16:9 picture on a canvas of `aspect` is w * aspect * 9/16 high
  const h = square ? w * aspect : (w * aspect * 9) / 16;
  const mx = 0.03 / aspect,
    my = 0.03;
  return { x: corner.endsWith("l") ? mx : 1 - w - mx, y: corner.startsWith("t") ? my : 1 - h - my, w, h };
}

export const DEF: Omit<CapSettings, "sources" | "scenes" | "scene"> = {
  transition: { kind: "fade", ms: 300 },
  background: "#101010",
  mic: { on: true, id: "", gain: 0, muted: false },
  system: { on: true, id: "", gain: 0, muted: false },
  canvas: "source",
  fps: 60,
  folder: "",
  noSpaces: false,
  format: "mp4",
  quality: "high",
  encoder: "auto",
  preset: "",
  toTimeline: true,
  dests: { twitch: { on: false, server: SERVICES.twitch.servers[0][0] }, youtube: { on: false, server: SERVICES.youtube.servers[0][0] }, custom: { on: false, server: "" } },
  bitrate: 6000,
  audioBitrate: 160,
  fast: false,
  ownCapture: false,
  gpuCompose: true,
  smoothPreview: true,
  preview: 2,
  hotkeys: { record: "", stream: "", next: "", scenes: {}, emo: {}, emote: {} },
};

const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);
const str = (v: unknown, d: string) => (typeof v === "string" ? v : d);
const KINDS: LayerKind[] = ["screen", "camera", "window", "avatar", "image", "text", "rect"];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function cleanLayers(v: any, srcOf: (l: Layer) => string | undefined): Layer[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((l: Layer) => l && KINDS.includes(l.kind))
    .map((l: Layer) => {
      const d = newLayer(l.kind);
      const out: Layer = { ...d, ...l, id: typeof l.id === "string" && l.id ? l.id : d.id, x: num(l.x, d.x), y: num(l.y, d.y), w: num(l.w, d.w), h: num(l.h, d.h), opacity: num(l.opacity, d.opacity) };
      if (isVideo(out)) out.src = srcOf(out);
      else delete out.src;
      if (canCrop(out) && Array.isArray(l.crop) && cleanCrop(l.crop).some((v) => v > 0)) out.crop = cleanCrop(l.crop);
      else delete out.crop;
      return out;
    })
    .filter((l: Layer) => !isVideo(l) || !!l.src);
}

/** Saved settings (any older shape) made whole: known kinds only, every video layer showing a source there is. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function normalizeSettings(v: any): CapSettings {
  v = v && typeof v === "object" ? v : {};
  const base = structuredClone(DEF);
  const q = ["best", "high", "medium", "small", "same"].includes(v.quality) ? v.quality : base.quality;
  const s: CapSettings = {
    ...base,
    background: str(v.background, base.background),
    canvas: str(v.canvas, base.canvas),
    fps: fpsOf(v.fps, base.fps),
    folder: str(v.folder, base.folder),
    noSpaces: !!v.noSpaces,
    format: v.format === "mkv" ? "mkv" : "mp4",
    quality: q,
    encoder: str(v.encoder, base.encoder),
    preset: str(v.preset, base.preset),
    toTimeline: v.toTimeline ?? base.toTimeline,
    bitrate: num(v.bitrate, base.bitrate),
    audioBitrate: num(v.audioBitrate, base.audioBitrate),
    fast: !!v.fast,
    ownCapture: !!v.ownCapture,
    gpuCompose: v.gpuCompose ?? true,
    smoothPreview: v.smoothPreview ?? true,
    preview: Math.max(1, Math.min(5, Math.round(num(v.preview, base.preview)))),
    transition: { kind: v.transition?.kind === "cut" ? "cut" : "fade", ms: Math.max(50, Math.min(5000, num(v.transition?.ms, base.transition.ms))) },
    mic: { ...base.mic, ...v.mic },
    system: { ...base.system, ...v.system },
    dests: { twitch: { ...base.dests.twitch, ...v.dests?.twitch }, youtube: { ...base.dests.youtube, ...v.dests?.youtube }, custom: { ...base.dests.custom, ...v.dests?.custom } },
    sources: [],
    scenes: [],
    scene: "",
  };
  if (Array.isArray(v.scenes)) {
    s.sources = (Array.isArray(v.sources) ? v.sources : [])
      // a window source without a window chosen goes (its layers with it)
      .filter((x: Source) => x && (x.kind === "screen" || x.kind === "camera" || x.kind === "avatar" || (x.kind === "window" && typeof x.title === "string" && !!x.title)))
      .map((x: Source) => {
        const d = newSource(x.kind);
        return { ...d, ...x, id: typeof x.id === "string" && x.id ? x.id : d.id, index: num(x.index, 0), name: str(x.name, ""), device: str(x.device, ""), mode: str(x.mode, ""), title: str(x.title, ""), exe: str(x.exe, ""), game: x.kind === "window" && x.game === true, gdi: x.gdi === true, fps: fpsOf(x.fps, 60) };
      });
    const known = new Map(s.sources.map((x) => [x.id, x.kind]));
    for (const sc of v.scenes) {
      if (!sc || typeof sc !== "object") continue;
      const layers = cleanLayers(sc.layers, (l) => (l.src && known.get(l.src) === l.kind ? l.src : undefined));
      s.scenes.push({ id: typeof sc.id === "string" && sc.id ? sc.id : newScene().id, name: str(sc.name, ""), layers });
    }
  } else {
    // before scenes: one display and one camera, as switches or as layers
    const scr = newSource("screen", { index: num(v.screen?.index, 0), cursor: v.screen?.cursor ?? true, region: Array.isArray(v.screen?.region) ? v.screen.region : null, gdi: !!v.screen?.gdi });
    const camName = str(v.camera?.name, "");
    const cam = camName ? newSource("camera", { device: camName, mode: str(v.camera?.mode, "") }) : null;
    s.sources = cam ? [scr, cam] : [scr];
    const of = (l: Layer) => (l.kind === "screen" ? scr.id : cam?.id);
    let layers = cleanLayers(v.layers, of);
    if (!Array.isArray(v.layers)) {
      layers = [];
      if (v.screen?.on ?? true) layers.push(newLayer("screen", { src: scr.id }));
      if (cam) {
        const old = v.camera;
        const sq = !!old.circle;
        layers.push(newLayer("camera", { src: cam.id, visible: !!old.on, ...cornerRect(old.corner ?? "br", num(old.size, 0.22), 16 / 9, sq), circle: sq, mirror: !!old.mirror }));
      }
    }
    // one of each, as the older settings had them
    for (const k of ["screen", "camera"] as const) {
      const all = layers.filter((l) => l.kind === k);
      for (const extra of all.slice(1)) layers.splice(layers.indexOf(extra), 1);
    }
    s.scenes = [newScene("", layers)];
  }
  if (!s.scenes.length) {
    if (!s.sources.some((x) => x.kind === "screen")) s.sources.unshift(newSource("screen"));
    s.scenes.push(newScene("", [newLayer("screen", { src: s.sources.find((x) => x.kind === "screen")!.id })]));
  }
  s.scene = s.scenes.some((x) => x.id === v.scene) ? v.scene : s.scenes[0].id;
  s.hotkeys = cleanHotkeys(v.hotkeys, s.scenes);
  return s;
}

// ------------------------------------------------------------ hotkeys

/** The keys a global hotkey can use: KeyboardEvent.code names, as tauri-plugin-global-shortcut reads them. */
const KEYS = new Set([
  ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").map((c) => `Key${c}`),
  ..."0123456789".split("").map((c) => `Digit${c}`),
  ..."0123456789".split("").map((c) => `Numpad${c}`),
  ...Array.from({ length: 24 }, (_, i) => `F${i + 1}`),
  ..."Backquote Backslash BracketLeft BracketRight Comma Equal Minus Period Quote Semicolon Slash".split(" "),
  ..."Backspace Enter Space Tab Delete End Home Insert PageDown PageUp PrintScreen ScrollLock Pause".split(" "),
  ..."ArrowDown ArrowLeft ArrowRight ArrowUp NumpadAdd NumpadDecimal NumpadDivide NumpadEnter NumpadEqual NumpadMultiply NumpadSubtract".split(" "),
  ..."AudioVolumeDown AudioVolumeUp AudioVolumeMute MediaPlay MediaPause MediaPlayPause MediaStop MediaTrackNext MediaTrackPrevious".split(" "),
]);
const KEY_OF = new Map([...KEYS].map((k) => [k.toUpperCase(), k]));
const MODS = ["Ctrl", "Alt", "Shift", "Super"] as const;
type Mod = (typeof MODS)[number];
const MOD_OF: Record<string, Mod> = { CTRL: "Ctrl", CONTROL: "Ctrl", ALT: "Alt", OPTION: "Alt", SHIFT: "Shift", SUPER: "Super", META: "Super", WIN: "Super", CMD: "Super", COMMAND: "Super" };
/** keys that type nothing, so they may be used alone (a letter alone would be taken from every program) */
const bareOk = (k: string) => /^(F\d+|Pause|ScrollLock|PrintScreen|Insert|Home|End|PageUp|PageDown|Audio.*|Media.*)$/.test(k);

/** A combo in one spelling ("Ctrl+Alt+Shift+Super+Key"), or "" when a hotkey cannot be it. */
export function normCombo(v: unknown): string {
  if (typeof v !== "string" || !v.trim()) return "";
  const parts = v.split("+").map((p) => p.trim().toUpperCase());
  const last = parts.pop()!;
  const key = KEY_OF.get(last) ?? KEY_OF.get(/^[A-Z]$/.test(last) ? `KEY${last}` : /^\d$/.test(last) ? `DIGIT${last}` : "");
  if (!key) return "";
  const mods = new Set<Mod>();
  for (const p of parts) {
    const m = MOD_OF[p];
    if (!m) return "";
    mods.add(m);
  }
  if (!mods.size && !bareOk(key)) return "";
  return [...MODS.filter((m) => mods.has(m)), key].join("+");
}

/** The combo a key press makes: null while only modifiers are held, "" for one a hotkey cannot be. */
export function comboOf(e: { code: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }): string | null {
  if (/^(Control|Alt|Shift|Meta|OS)(Left|Right)?$/.test(e.code)) return null;
  const mods = [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Super"].filter(Boolean);
  return normCombo([...mods, e.code].join("+"));
}

/** A combo as the user reads it: "Ctrl+Shift+R". */
export function comboLabel(c: string): string {
  return c
    .split("+")
    .map((p) => p.replace(/^Key([A-Z])$/, "$1").replace(/^Digit(\d)$/, "$1").replace(/^Numpad/, "Num ").replace(/^Arrow/, "").replace(/^Super$/, "Win"))
    .join("+");
}

export type HotkeyAction = { kind: "record" } | { kind: "stream" } | { kind: "next" } | { kind: "scene"; id: string } | { kind: "emo"; emo: EmoKey } | { kind: "emote"; emote: EmoteKey };

/** Every combo that is set and what it does; when one combo is set twice, the first here wins. */
export function hotkeyList(s: Pick<CapSettings, "hotkeys" | "scenes">): [string, HotkeyAction][] {
  const out: [string, HotkeyAction][] = [];
  const seen = new Set<string>();
  const add = (c: string, a: HotkeyAction) => {
    if (c && !seen.has(c)) {
      seen.add(c);
      out.push([c, a]);
    }
  };
  add(s.hotkeys.record, { kind: "record" });
  add(s.hotkeys.stream, { kind: "stream" });
  add(s.hotkeys.next, { kind: "next" });
  for (const sc of s.scenes) add(s.hotkeys.scenes[sc.id] ?? "", { kind: "scene", id: sc.id });
  for (const e of EMO_KEYS) add(s.hotkeys.emo[e] ?? "", { kind: "emo", emo: e });
  for (const e of EMOTE_KEYS) add(s.hotkeys.emote?.[e] ?? "", { kind: "emote", emote: e });
  return out;
}

/** Sets an action's combo ("" clears it); another action that had the same combo loses it. */
export function setHotkey(hk: Hotkeys, a: HotkeyAction, combo: string) {
  combo = normCombo(combo);
  if (combo) {
    for (const k of ["record", "stream", "next"] as const) if (hk[k] === combo) hk[k] = "";
    for (const id of Object.keys(hk.scenes)) if (hk.scenes[id] === combo) delete hk.scenes[id];
    for (const e of EMO_KEYS) if (hk.emo[e] === combo) delete hk.emo[e];
    for (const e of EMOTE_KEYS) if (hk.emote[e] === combo) delete hk.emote[e];
  }
  if (a.kind === "scene") {
    if (combo) hk.scenes[a.id] = combo;
    else delete hk.scenes[a.id];
  } else if (a.kind === "emo") {
    if (combo) hk.emo[a.emo] = combo;
    else delete hk.emo[a.emo];
  } else if (a.kind === "emote") {
    if (combo) hk.emote[a.emote] = combo;
    else delete hk.emote[a.emote];
  } else hk[a.kind] = combo;
}

/** Saved hotkeys made whole: combos in one spelling, only scenes that are there, no combo twice. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function cleanHotkeys(v: any, scenes: Scene[]): Hotkeys {
  v = v && typeof v === "object" ? v : {};
  const sv = v.scenes && typeof v.scenes === "object" ? v.scenes : {};
  const ev = v.emo && typeof v.emo === "object" ? v.emo : {};
  const mv = v.emote && typeof v.emote === "object" ? v.emote : {};
  const raw: Hotkeys = { record: normCombo(v.record), stream: normCombo(v.stream), next: normCombo(v.next), scenes: {}, emo: {}, emote: {} };
  for (const sc of scenes) {
    const c = normCombo(sv[sc.id]);
    if (c) raw.scenes[sc.id] = c;
  }
  for (const e of EMO_KEYS) {
    const c = normCombo(ev[e]);
    if (c) raw.emo[e] = c;
  }
  for (const e of EMOTE_KEYS) {
    const c = normCombo(mv[e]);
    if (c) raw.emote[e] = c;
  }
  const out: Hotkeys = { record: "", stream: "", next: "", scenes: {}, emo: {}, emote: {} };
  for (const [c, a] of hotkeyList({ hotkeys: raw, scenes })) setHotkey(out, a, c);
  return out;
}

export const sceneOf = (s: CapSettings, id = s.scene) => s.scenes.find((x) => x.id === id) ?? s.scenes[0];
export const sourceOf = (s: CapSettings, id: string | undefined) => s.sources.find((x) => x.id === id) ?? null;
/** Whether any scene shows a source. */
export const sourceUsed = (s: CapSettings, id: string) => s.scenes.some((sc) => sc.layers.some((l) => l.src === id));

// ------------------------------------------------------------ pure helpers

export const even = (v: number) => Math.max(2, Math.round(v / 2) * 2);

/** The output size: the source's own, or a given height at the source's shape. */
export function canvasSize(choice: string, srcW: number, srcH: number): [number, number] {
  if (choice === "source" || !srcW || !srcH) return [even(srcW || 1920), even(srcH || 1080)];
  const hgt = parseInt(choice, 10);
  return [even((hgt * srcW) / srcH), even(hgt)];
}

/** The display a screen source shows (the first one when its own went away). */
export function displayOf(src: Source, devices: CapDevices | null) {
  return devices?.screens.find((x) => x.index === src.index) ?? devices?.screens[0] ?? null;
}

/** The canvas: its size from the first display source (or its part), 1080p without one. */
export function canvasOf(s: CapSettings, devices: CapDevices | null) {
  const first = s.sources.find((x) => x.kind === "screen" && displayOf(x, devices));
  const scr = first ? displayOf(first, devices) : null;
  const region = first?.region ?? null;
  const srcW = region ? region[2] : (scr?.width ?? 1920);
  const srcH = region ? region[3] : (scr?.height ?? 1080);
  const [w, h] = canvasSize(scr ? s.canvas : s.canvas === "source" ? "1080" : s.canvas, srcW, srcH);
  return { w, h };
}

/** A layer's place in canvas pixels: x, y, width, height (sizes even; a round camera square). */
export function rectPx(l: Layer, cw: number, ch: number): Rect {
  const w = even(l.w * cw);
  const h = l.kind === "camera" && l.circle ? w : even(l.h * ch);
  return [Math.round(l.x * cw), Math.round(l.y * ch), w, h];
}

/** A window's place (as parts of the canvas): its own size (`ww`×`wh` pixels), made smaller to fit the canvas, in the
 * middle; the whole canvas when its size is not known (minimized). */
export function windowRect(ww: number, wh: number, cw: number, ch: number): { x: number; y: number; w: number; h: number } {
  if (!(ww > 1 && wh > 1)) return { x: 0, y: 0, w: 1, h: 1 };
  const k = Math.min(1, cw / ww, ch / wh);
  const w = (ww * k) / cw,
    h = (wh * k) / ch;
  return { x: (1 - w) / 2, y: (1 - h) / 2, w, h };
}

/** The shortest list both `a` and `b` are in, in order (each item kept apart). */
function supersequence(a: number[], b: number[]): number[] {
  const n = a.length,
    m = b.length;
  const L = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out: number[] = [];
  let i = 0,
    j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push(a[i]);
      i++;
      j++;
    } else if (L[i + 1][j] >= L[i][j + 1]) out.push(a[i++]);
    else out.push(b[j++]);
  }
  return [...out, ...a.slice(i), ...b.slice(j)];
}

/** The run's slots: the sources' pictures (by index) bottom to top, in an order each scene's own fits into. */
export function slotsOf(seqs: number[][]): number[] {
  return seqs.reduce((acc, x) => supersequence(acc, x), [] as number[]);
}

/** What a run has to work with: its sources (ids, by index) and slots. */
export interface RunLayout {
  sources: string[];
  slots: number[];
  hud: boolean;
}

/**
 * How the run shows a scene: each slot's place, the HUD layers in each picture of a set (one under each slot, one on
 * top: a layer goes into the picture just above the source below it) and the layers the run cannot show (a source it
 * does not have, or out of its order: a restart shows them).
 */
export function sceneRun(scene: Scene, run: RunLayout, cw: number, ch: number): { slots: CapSlotPlace[]; groups: string[][]; missing: string[] } {
  const slots: CapSlotPlace[] = run.slots.map(() => ({ visible: false, rect: [0, 0, 2, 2], circle: false, mirror: false, crop: [...NO_CROP] }));
  const groups: string[][] = run.hud ? run.slots.map(() => [] as string[]).concat([[]]) : [];
  const missing: string[] = [];
  let last = -1;
  for (const l of scene.layers) {
    if (isVideo(l)) {
      const si = run.sources.indexOf(l.src ?? "");
      let k = last + 1;
      while (k < run.slots.length && run.slots[k] !== si) k++;
      if (si < 0 || k >= run.slots.length) {
        missing.push(l.id);
        continue;
      }
      slots[k] = { visible: l.visible, rect: rectPx(l, cw, ch), circle: l.kind === "camera" && !!l.circle, mirror: l.kind === "camera" && !!l.mirror, crop: [...cropOf(l)] };
      last = k;
    } else if (run.hud) groups[last + 1].push(l.id);
    else missing.push(l.id);
  }
  return { slots, groups, missing };
}

/** A text layer's words with {time} (hours:minutes) and {date} filled in. */
export function expandText(t: string, d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return t.replace(/\{time\}/g, `${p(d.getHours())}:${p(d.getMinutes())}`).replace(/\{date\}/g, d.toLocaleDateString());
}

const ENC_ORDER = ["h264_nvenc", "h264_amf", "h264_qsv", "libx264"];
/** The encoder to use: the chosen one if this machine has it, else the best H.264 one it has. */
export function pickEncoder(available: string[], choice: string): string {
  if (choice !== "auto" && available.includes(choice)) return choice;
  return ENC_ORDER.find((e) => available.includes(e)) ?? "libx264";
}

/** An encoder's presets (value, label), fastest first, and the one used when none is chosen. */
export function presetsOf(enc: string): { list: [string, string][]; def: string } {
  if (enc.endsWith("_nvenc"))
    return {
      list: [
        ["p1", "P1: Fastest (lowest quality)"],
        ["p2", "P2: Faster"],
        ["p3", "P3: Fast"],
        ["p4", "P4: Medium"],
        ["p5", "P5: Slow (good quality)"],
        ["p6", "P6: Slower"],
        ["p7", "P7: Slowest (best quality)"],
      ],
      def: "p5",
    };
  if (enc.endsWith("_amf"))
    return {
      list: [
        ["speed", "Speed"],
        ["balanced", "Balanced"],
        ["quality", "Quality"],
      ],
      def: "quality",
    };
  const x = ["ultrafast", "superfast", "veryfast", "faster", "fast", "medium", "slow", "slower", "veryslow"];
  if (enc.endsWith("_qsv")) return { list: x.slice(2).map((p) => [p, p]), def: "medium" };
  return { list: x.map((p) => [p, p]), def: "veryfast" };
}

/** The preview's width (never wider than the canvas) and JPEG quality (ffmpeg's -q:v, lower is better) for a level 1…5. */
export function previewOf(level: number, canvasW: number): { width: number; q: number } {
  const i = Math.max(1, Math.min(5, Math.round(level))) - 1;
  const w = [480, 640, 960, 1280, 1920][i];
  return { width: even(Math.min(w, canvasW)), q: [9, 7, 5, 3, 2][i] };
}

export const QUALITY: Record<Quality, number> = { best: 14, high: 18, medium: 23, small: 28 };

export const dbToGain = (db: number) => Math.pow(10, db / 20);

/** "NekoRMedia 2026-12-05 11-40-07.mkv" (or with "_" for spaces) in `folder`. */
export function recordPath(folder: string, d: Date, noSpaces = false): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const sp = noSpaces ? "_" : " ";
  const name = `NekoRMedia${sp}${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}${sp}${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}.mkv`;
  return `${folder.replace(/[\\/]+$/, "")}\\${name}`;
}

/** Frames a second as typed (1…360, whole; else `d`). */
export function fpsOf(v: unknown, d: number): number {
  const x = typeof v === "number" ? v : typeof v === "string" ? parseFloat(v) : NaN;
  return Number.isFinite(x) && x >= 1 ? Math.min(360, Math.round(x)) : d;
}

/** An avatar source's picture size (its `mode`, "1280x720"; 16…4096, even). */
export function avatarSize(src: Source): [number, number] {
  const m = /^(\d+)x(\d+)$/.exec(src.mode);
  const fix = (v: number, d: number) => (Number.isFinite(v) && v > 0 ? Math.max(16, Math.min(4096, Math.round(v / 2) * 2)) : d);
  return m ? [fix(+m[1], 1280), fix(+m[2], 720)] : [1280, 720];
}

/** Whether a source can go into a run on this machine. */
export function usable(src: Source, devices: CapDevices | null): boolean {
  if (src.kind === "screen") return !!displayOf(src, devices);
  // a window that is not open when the run starts: the run goes on without it and says so
  if (src.kind === "window") return !!src.title;
  // the VTuber tab's picture: always (transparent until the tab draws)
  if (src.kind === "avatar") return true;
  return !!src.device && (!devices || devices.cameras.includes(src.device));
}

function capSource(src: Source, devices: CapDevices | null): CapSource {
  if (src.kind === "screen") {
    const d = displayOf(src, devices)!;
    const r = src.region;
    return { kind: "screen", index: d.index, width: even(r ? r[2] : d.width), height: even(r ? r[3] : d.height), region: r, cursor: src.cursor, gdi: src.gdi };
  }
  if (src.kind === "window") return { kind: "window", title: src.title, exe: src.exe || null, cursor: src.cursor, game: src.game, gdi: src.gdi && !src.game };
  if (src.kind === "avatar") {
    const [w, hh] = avatarSize(src);
    return { kind: "avatar", width: w, height: hh, fps: src.fps };
  }
  const m = /^(\d+)x(\d+)@([\d.]+)(:mjpeg)?$/.exec(src.mode);
  return { kind: "camera", name: src.device, size: m ? `${m[1]}x${m[2]}` : null, fps: m ? parseFloat(m[3]) : null, mjpeg: !!m?.[4] };
}

/** The run as the backend takes it. `devices` gives the displays' sizes; `live` what to record and where to send. */
export function buildConfig(s: CapSettings, devices: CapDevices | null, live: { record: string | null; streams: DestId[] }, encoders: string[]): CaptureConfig {
  const cv = canvasOf(s, devices);
  // the sources some scene shows (in the settings' order)
  const srcs = s.sources.filter((x) => usable(x, devices) && sourceUsed(s, x.id));
  const ids = srcs.map((x) => x.id);
  const slots = slotsOf(s.scenes.map((sc) => sc.layers.filter((l) => isVideo(l) && ids.includes(l.src ?? "")).map((l) => ids.indexOf(l.src!))));
  const anyHud = s.scenes.some((sc) => sc.layers.some(isHud));
  const hud = anyHud || !s.fast || s.ownCapture;
  const pv = previewOf(s.preview, cv.w);
  // only previewing: the canvas is built at the preview's size (at full size it took about four times the processor,
  // only to be shrunk for the preview); a recording or a stream gets the full canvas. Places and HUD pictures follow
  // the run's size, the layers being in parts of the canvas.
  const onAir = !!live.record || live.streams.length > 0;
  const rw = onAir ? cv.w : pv.width,
    rh = onAir ? cv.h : Math.min(cv.h, even((cv.h * pv.width) / cv.w));
  const run = sceneRun(sceneOf(s), { sources: ids, slots, hud }, rw, rh);
  const place: CapPlace = { slots: run.slots, set: 0 };
  const recQ = s.quality === "same" ? null : QUALITY[s.quality];
  const both = !!live.record && live.streams.length > 0;
  return {
    sources: srcs.map((x) => capSource(x, devices)),
    slots,
    hud,
    place,
    audio: s.mic.on || s.system.on,
    width: rw,
    height: rh,
    fps: s.fps,
    record: live.record,
    streams: live.streams.map((id) => ({ id, server: s.dests[id].server })),
    encoder: pickEncoder(encoders, s.encoder),
    preset: s.preset,
    quality: recQ ?? QUALITY.high,
    recordQuality: both ? recQ : null,
    bitrate: s.bitrate,
    audioBitrate: s.audioBitrate,
    previewWidth: pv.width,
    previewQuality: pv.q,
    background: s.background,
    fast: s.fast,
    ownCapture: s.ownCapture,
    gpu: s.gpuCompose,
    previewFps: s.smoothPreview ? null : 15,
    nativeView: true,
  };
}

/** The run's layout (what a scene can be shown with) from its config and the settings' source ids. */
export function layoutOf(cfg: CaptureConfig, ids: string[]): RunLayout {
  return { sources: ids, slots: cfg.slots, hud: cfg.hud };
}

/** The source ids `buildConfig` puts in a run, by index. */
export function runSourceIds(s: CapSettings, devices: CapDevices | null): string[] {
  return s.sources.filter((x) => usable(x, devices) && sourceUsed(s, x.id)).map((x) => x.id);
}

/** What makes a run different enough to start again (everything but what shows: that changes while it goes on). */
export function structureOf(cfg: CaptureConfig): string {
  const { place: _place, ...rest } = cfg;
  return JSON.stringify(rest);
}
