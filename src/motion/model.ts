// The Graphics tab's documents: compositions made of layers, as in After Effects. A composition lives in the video
// project (Project.comps) and goes onto the timeline as a rendered clip that follows it. Everything here is plain data
// and arithmetic (no DOM): layer timing, transforms with parenting, masks and shapes as bezier paths.
//
// Coordinates: a layer's own pixels ("natural" space, origin top-left); the composition's pixels; a layer's matrix
// takes the first to the second. Layers are listed top first, like the Timeline panel shows them.
import { keyedValue } from "./curves";
import type { Effect, Prop, TextStyle } from "../model";
import { defaultText, uid } from "../model";

export type LayerKind = "footage" | "solid" | "text" | "shape" | "null" | "adjust" | "comp" | "camera" | "light";
export type TrackMatte = "alpha" | "alphaInv" | "luma" | "lumaInv";
export type MaskMode = "add" | "subtract" | "intersect" | "difference" | "none";
export type ShapeType = "rect" | "ellipse" | "star" | "polygon" | "path" | ShapeOp;
/** Operators in a shape layer's contents (After Effects' Repeater, Offset Paths, Pucker & Bloat, Twist, Zig Zag,
 * Wiggle Paths, Round Corners): each one changes every shape listed above it. */
export type ShapeOp = "repeater" | "offset" | "pucker" | "twist" | "zigzag" | "roughen" | "round";
export const SHAPE_OPS: ShapeOp[] = ["repeater", "offset", "pucker", "twist", "zigzag", "roughen", "round"];
export const isShapeOp = (t: ShapeType): t is ShapeOp => (SHAPE_OPS as string[]).includes(t);
/** 3D layers add orientation and X/Y rotation (rotation is then Z); cameras and lights look at a point of interest. */
export type XfName = "anchor" | "position" | "scale" | "orientation" | "rotX" | "rotY" | "rotation" | "opacity" | "poi";
export type LightType = "parallel" | "spot" | "point" | "ambient";
export const LIGHT_TYPES: LightType[] = ["parallel", "spot", "point", "ambient"];
/** How a light fades with distance: not at all, linearly past its radius, or by the inverse square past it. */
export type Falloff = "none" | "smooth" | "inverse";
export interface LightOpts {
  type: LightType;
  falloff: Falloff;
  /** layers that cast shadows throw them where this light falls */
  shadows: boolean;
}

/**
 * A bezier path as one flat list (so it keyframes like any other value): six numbers a vertex, x, y, then the in and
 * out handles relative to the vertex. Two paths with the same number of vertices blend point by point.
 */
export type PathData = number[];

export interface Mask {
  id: string;
  name: string;
  mode: MaskMode;
  inverted: boolean;
  /** the outline in the layer's own pixels (PathData) */
  path: Prop;
  /** softness of the edge, px */
  feather: Prop;
  /** % */
  opacity: Prop;
  /** px: grows (or with a negative value shrinks) the outline */
  expansion: Prop;
  /** the outline's colour in the viewer */
  color: string;
}

/** What a tracker follows: one point (position), two (and so turn and scale), or four (a perspective corner pin). */
export type TrackType = "position" | "rotscale" | "perspective";
export const TRACK_TYPES: TrackType[] = ["position", "rotscale", "perspective"];

/** A track point, as After Effects shows it: a feature box, a search box around it and an attach point. */
export interface TrackPoint {
  id: string;
  name: string;
  /** half the feature box's width and height, layer px */
  feature: [number, number];
  /** how far beyond the feature box to look for it in the next frame, layer px */
  search: [number, number];
  /** where the target goes, from the feature's centre, layer px */
  attach: [number, number];
  /** the feature's centre in the layer's own pixels; a key each tracked frame */
  center: Prop;
  /** how alike each tracked frame was to the feature (0..1), by key id */
  conf?: Record<string, number>;
}

/** A motion tracker on a footage layer (After Effects' Tracker panel): its points and what Apply moves. */
export interface Tracker {
  id: string;
  name: string;
  type: TrackType;
  points: TrackPoint[];
  /** the layer Apply moves or corner-pins (absent: none chosen yet) */
  target?: string;
  /** Apply holds the tracked layer still instead of moving another one */
  stabilize?: boolean;
  /** two points: whether Apply sets rotation and scale too (absent: it does) */
  noRot?: boolean;
  noScale?: boolean;
  /** the feature is taken again on every frame, following slow changes (otherwise only when the match is weak) */
  adapt?: boolean;
}

export interface ShapeItem {
  id: string;
  name: string;
  type: ShapeType;
  on: boolean;
  /** path shapes: the outline is closed */
  closed?: boolean;
  fill: boolean;
  stroke: boolean;
  join?: CanvasLineJoin;
  cap?: CanvasLineCap;
  /** the fill: one colour (absent), or a gradient from fillColor to fillColor2 between gradStart and gradEnd */
  grad?: "linear" | "radial";
  /** the stroke is dashed (dash, gap, dashOffset params) */
  dashed?: boolean;
  /** repeater: copies stack below the original (After Effects' default) or above it */
  composite?: "above" | "below";
  /** zig zag: sharp corners or smooth waves */
  smooth?: boolean;
  /** size, position, roundness, points, inner/outer radius, rotation, path; fillColor, fillOpacity, strokeColor,
   * strokeWidth, strokeOpacity (see SHAPE_PARAMS) */
  params: Record<string, Prop>;
}

export interface Layer {
  id: string;
  name: string;
  kind: LayerKind;
  /** composition seconds where the layer begins */
  start: number;
  /** seconds the layer lasts */
  dur: number;
  /** footage and nested compositions: source seconds at the layer's first frame */
  in: number;
  /** footage and nested compositions: playback speed */
  speed: number;
  props: Partial<Record<XfName, Prop>>;
  /** effects, applied top to bottom (the video editor's set) */
  fx: Effect[];
  masks?: Mask[];
  shapes?: ShapeItem[];
  text?: TextStyle;
  /** text layers: animators that move, scale, turn, fade or colour a range of the letters, words or lines */
  textAnims?: TextAnimator[];
  /** text layers: the letters set along one of the layer's masks */
  textPath?: TextPath;
  /** solids */
  color?: string;
  /** solids: size in pixels (absent: the composition's) */
  size?: [number, number];
  /** footage: an item of the video project's media */
  mediaId?: string;
  /** nested compositions */
  compId?: string;
  /** footage and nested compositions: time remapping, the source second to show at each layer second (keyable);
   * when present it replaces `in` and `speed` */
  remap?: Prop;
  /** motion blur (drawn blurred when the composition's motion blur is on too) */
  mb?: boolean;
  /** a layer this one follows (moves, turns and scales with it) */
  parent?: string;
  /** uses the layer right above it as a track matte (that layer is then not drawn itself) */
  matte?: TrackMatte;
  blend?: string;
  hidden?: boolean;
  solo?: boolean;
  locked?: boolean;
  /** the label colour in the Timeline */
  label?: string;
  /** a 3D layer: placed in depth, turned on three axes, seen through the camera and lit by the lights */
  threeD?: boolean;
  /** 3D layers: throws shadows from the lights that make them (or only them, the layer itself unseen) */
  casts?: "on" | "only";
  /** 3D layers: shadows of other layers fall on it (absent: they do) */
  noShadows?: boolean;
  /** 3D layers: the lights do not change it (absent: they do) */
  noLights?: boolean;
  /** lights */
  light?: LightOpts;
  /** cameras: turned by their orientation alone, without a point of interest */
  oneNode?: boolean;
  /** cameras: layers away from the focus distance are blurred */
  dof?: boolean;
  /** keyable values of cameras (CAM_DEFS), lights (LIGHT_DEFS) and 3D layers' materials (MAT_DEFS) */
  x3?: Record<string, Prop>;
  /** footage: motion trackers and stabilisers */
  trackers?: Tracker[];
}

/** What a text animator's range counts in. */
export type TextBasis = "chars" | "charsNoSpace" | "words" | "lines";
/** How the range selects: fully inside it (square), rising or falling across it, or peaking in its middle. */
export type SelShape = "square" | "rampUp" | "rampDown" | "triangle" | "round" | "smooth";

export interface TextAnimator {
  id: string;
  name: string;
  on: boolean;
  basis: TextBasis;
  shape: SelShape;
  /** units in a random order (fixed by `seed`) */
  random?: boolean;
  seed?: number;
  /** a square range takes whole units only (typewriter) */
  step?: boolean;
  /** the range (start, end, offset, amount: TA_RANGE) and the animated properties it uses (TA_PROPS) */
  props: Record<string, Prop>;
}

export interface TextPath {
  /** the mask whose outline the letters follow */
  mask: string;
  reverse?: boolean;
  /** letters turn with the path */
  perpendicular: boolean;
  /** px along the path where the text begins */
  first: Prop;
}

export interface Comp {
  id: string;
  name: string;
  width: number;
  height: number;
  fps: number;
  /** seconds */
  dur: number;
  bg: string;
  /** rendered for the timeline without the background colour (see-through) */
  transparent?: boolean;
  /** top first */
  layers: Layer[];
  /** motion blur for the layers that have it: shutter angle and phase in degrees, samples a frame */
  mb?: { on: boolean; angle: number; phase: number; samples: number };
  /** the timeline clip that shows this composition; `on`: rendered again by itself after changes */
  live?: { on: boolean; clipId: string | null };
}

/** How deep compositions may nest (also stops a composition that contains itself). */
export const MAX_DEPTH = 8;

export const LABELS = ["#b53838", "#e4d84c", "#a9cbc7", "#e5bcc9", "#a9a9ca", "#e7c19e", "#b3c7b3", "#677de0", "#4aa44c", "#8e2c9a", "#e8920d", "#7f452a"];

export const prop = (v: number[]): Prop => ({ v: v.slice(), anim: false, keys: [] });

// ------------------------------------------------------------ documents

export function newComp(name: string, w = 1920, h = 1080, fps = 30, dur = 10): Comp {
  return { id: uid("cp"), name, width: w, height: h, fps, dur, bg: "#000000", layers: [] };
}

function baseLayer(kind: LayerKind, name: string, c: Comp, at: number): Layer {
  return { id: uid("ly"), name, kind, start: Math.max(0, at), dur: Math.max(1 / c.fps, c.dur - Math.max(0, at)), in: 0, speed: 1, props: {}, fx: [] };
}

export function solidLayer(c: Comp, at: number, color = "#2d8ceb", name = "Solid"): Layer {
  return { ...baseLayer("solid", name, c, at), color };
}
export function nullLayer(c: Comp, at: number, name = "Null"): Layer {
  return baseLayer("null", name, c, at);
}
export function adjustLayer(c: Comp, at: number, name = "Adjustment"): Layer {
  return baseLayer("adjust", name, c, at);
}
export function textLayer(c: Comp, at: number, content: string): Layer {
  const text = defaultText(content);
  text.size = Math.round(c.height / 9);
  return { ...baseLayer("text", content.split("\n")[0].slice(0, 30) || "Text", c, at), text };
}
export function shapeLayer(c: Comp, at: number, name = "Shape"): Layer {
  return { ...baseLayer("shape", name, c, at), shapes: [] };
}
export function footageLayer(c: Comp, at: number, mediaId: string, name: string, dur: number | null): Layer {
  const l = { ...baseLayer("footage", name, c, at), mediaId };
  if (dur !== null && dur > 0) l.dur = dur;
  return l;
}
export function compLayer(c: Comp, at: number, sub: Comp): Layer {
  return { ...baseLayer("comp", sub.name, c, at), compId: sub.id, dur: sub.dur };
}

/** The zoom of After Effects' default camera (a 50 mm lens): the composition seen as it is at depth 0. */
export const defaultZoom = (c: Comp) => Math.round((c.width / 2 / Math.tan((39.5978 / 2) * (Math.PI / 180))) * 10) / 10;

export function cameraLayer(c: Comp, at: number, name = "Camera"): Layer {
  const z = defaultZoom(c);
  return { ...baseLayer("camera", name, c, at), x3: { zoom: prop([z]), focus: prop([z]) } };
}
export function lightLayer(c: Comp, at: number, type: LightType, name = "Light"): Layer {
  return { ...baseLayer("light", name, c, at), light: { type, falloff: "none", shadows: false } };
}

/** Cameras and lights live in 3D space; other layers when their 3D switch is on. */
export const isSpace = (l: Layer) => !!l.threeD || l.kind === "camera" || l.kind === "light";
/** A layer drawn as a plane in 3D space (null and adjustment layers stay flat). */
export const is3D = (l: Layer) => !!l.threeD && l.kind !== "null" && l.kind !== "adjust" && l.kind !== "camera" && l.kind !== "light";

/**
 * Turns a layer's 3D switch: its anchor, position and scale (and their keys) gain or lose their third value, and
 * the 3D-only rotations go.
 */
export function set3D(l: Layer, on: boolean) {
  l.threeD = on || undefined;
  const fix = (v: number[], z: number) => (on ? (v.length >= 3 ? v : [v[0] ?? 0, v[1] ?? v[0] ?? 0, z]) : v.slice(0, 2));
  for (const [name, z] of [["anchor", 0], ["position", 0], ["scale", 100]] as const) {
    const p = l.props[name];
    if (!p) continue;
    p.v = fix(p.v, name === "scale" ? (p.v[0] ?? 100) : z);
    for (const k of p.keys) k.v = fix(k.v, name === "scale" ? (k.v[0] ?? 100) : z);
  }
  if (!on) {
    delete l.props.orientation;
    delete l.props.rotX;
    delete l.props.rotY;
    delete l.casts;
    delete l.noShadows;
    delete l.noLights;
  }
}

/**
 * A new tracker centred on `at` (layer pixels), its boxes sized for a layer `nat` big: one point, two side by side,
 * or four at the corners of a rectangle.
 */
export function newTracker(type: TrackType, at: [number, number], nat: [number, number], n: number, stabilize = false): Tracker {
  const f = Math.max(8, Math.round(Math.min(nat[0], nat[1]) / 40));
  const dx = Math.round(nat[0] / 8),
    dy = Math.round(nat[1] / 8);
  const spots: [number, number][] =
    type === "position"
      ? [at]
      : type === "rotscale"
        ? [
            [at[0] - dx, at[1]],
            [at[0] + dx, at[1]],
          ]
        : [
            [at[0] - dx, at[1] - dy],
            [at[0] + dx, at[1] - dy],
            [at[0] - dx, at[1] + dy],
            [at[0] + dx, at[1] + dy],
          ];
  return {
    id: uid("tk"),
    name: `${stabilize ? "Stabilizer" : "Tracker"} ${n}`,
    type,
    stabilize: stabilize || undefined,
    points: spots.map((p, i) => ({ id: uid("tp"), name: `Track Point ${i + 1}`, feature: [f, f], search: [f * 2, f * 2], attach: [0, 0], center: prop(p) })),
  };
}

export function newMask(path: PathData, n: number): Mask {
  return {
    id: uid("mk"),
    name: `Mask ${n}`,
    mode: "add",
    inverted: false,
    path: prop(path),
    feather: prop([0]),
    opacity: prop([100]),
    expansion: prop([0]),
    color: ["#e4d84c", "#4ea0f0", "#e5534b", "#5fbf7f", "#c97a9a"][(n - 1) % 5],
  };
}

/** A new shape with a fill (and for a path, a stroke), centred on `at` (layer pixels). */
export function newShape(type: ShapeType, at: [number, number], n: number, extra: Record<string, number[]> = {}): ShapeItem {
  const params: Record<string, Prop> = {};
  for (const d of SHAPE_PARAMS[type]) params[d.key] = prop(extra[d.key] ?? d.def);
  for (const d of PAINT_PARAMS) params[d.key] = prop(extra[d.key] ?? d.def);
  // a repeater's position is the step between copies, not a place; a twist turns around the shapes' middle
  if (params.position && !isShapeOp(type)) params.position = prop(extra.position ?? at);
  if (type === "twist") params.center = prop(extra.center ?? at);
  const names: Record<ShapeType, string> = {
    rect: "Rectangle",
    ellipse: "Ellipse",
    star: "Star",
    polygon: "Polygon",
    path: "Path",
    repeater: "Repeater",
    offset: "Offset Paths",
    pucker: "Pucker & Bloat",
    twist: "Twist",
    zigzag: "Zig Zag",
    roughen: "Wiggle Paths",
    round: "Round Corners",
  };
  if (isShapeOp(type)) {
    // operators have no paint of their own
    for (const d of PAINT_PARAMS) delete params[d.key];
    return { id: uid("sh"), name: `${names[type]} ${n}`, type, on: true, fill: false, stroke: false, composite: type === "repeater" ? "below" : undefined, params };
  }
  return { id: uid("sh"), name: `${names[type]} ${n}`, type, on: true, fill: type !== "path", stroke: type === "path", closed: type === "path" ? false : undefined, join: "round", cap: "round", params };
}

export interface NumDef {
  key: string;
  label: string;
  labelRu: string;
  def: number[];
  min?: number;
  max?: number;
  step: number;
  unit?: string;
  decimals?: number;
  kind?: "num" | "color" | "path";
}
const N = (key: string, label: string, labelRu: string, def: number[], step: number, min?: number, max?: number, unit = "", decimals = 0, kind: NumDef["kind"] = "num"): NumDef => ({ key, label, labelRu, def, step, min, max, unit, decimals, kind });

export const SHAPE_PARAMS: Record<ShapeType, NumDef[]> = {
  rect: [N("size", "Size", "Размер", [400, 300], 1, 0), N("position", "Position", "Положение", [0, 0], 1), N("roundness", "Roundness", "Скругление", [0], 0.5, 0, undefined, " px", 1)],
  ellipse: [N("size", "Size", "Размер", [300, 300], 1, 0), N("position", "Position", "Положение", [0, 0], 1)],
  star: [
    N("position", "Position", "Положение", [0, 0], 1),
    N("points", "Points", "Лучей", [5], 0.1, 3, 100, "", 1),
    N("outer", "Outer radius", "Внешний радиус", [200], 1, 0, undefined, " px", 1),
    N("inner", "Inner radius", "Внутренний радиус", [90], 1, 0, undefined, " px", 1),
    N("rotation", "Rotation", "Поворот", [0], 0.5, undefined, undefined, "°", 1),
  ],
  polygon: [
    N("position", "Position", "Положение", [0, 0], 1),
    N("points", "Sides", "Сторон", [6], 0.1, 3, 100, "", 1),
    N("outer", "Radius", "Радиус", [200], 1, 0, undefined, " px", 1),
    N("rotation", "Rotation", "Поворот", [0], 0.5, undefined, undefined, "°", 1),
  ],
  path: [N("path", "Path", "Контур", [], 1, undefined, undefined, "", 0, "path")],
  repeater: [
    N("copies", "Copies", "Копий", [3], 0.1, 0, 500, "", 1),
    N("offset", "Offset", "Сдвиг копий", [0], 0.1, -500, 500, "", 1),
    N("anchor", "Anchor point", "Опорная точка", [0, 0], 1),
    N("position", "Position", "Положение", [100, 0], 1),
    N("scale", "Scale", "Масштаб", [100, 100], 0.5, undefined, undefined, "%", 1),
    N("rotation", "Rotation", "Поворот", [0], 0.5, undefined, undefined, "°", 1),
    N("startOpacity", "Start opacity", "Непрозрачность первой", [100], 0.5, 0, 100, "%", 1),
    N("endOpacity", "End opacity", "Непрозрачность последней", [100], 0.5, 0, 100, "%", 1),
  ],
  offset: [N("amount", "Amount", "Величина", [10], 0.5, -1000, 1000, " px", 1), N("miter", "Miter limit", "Предел острого угла", [4], 0.1, 1, 100, "", 1)],
  pucker: [N("amount", "Amount", "Величина", [0], 0.5, -300, 300, "%", 1)],
  twist: [N("angle", "Angle", "Угол", [0], 0.5, undefined, undefined, "°", 1), N("center", "Center", "Центр", [0, 0], 1)],
  zigzag: [N("size", "Size", "Размер", [10], 0.5, -1000, 1000, " px", 1), N("ridges", "Ridges per segment", "Зубцов на сегмент", [5], 1, 0, 500, "", 0)],
  roughen: [
    N("size", "Size", "Размер", [10], 0.5, 0, 1000, " px", 1),
    N("detail", "Detail", "Детали", [10], 0.5, 0, 200, "", 1),
    N("speed", "Wiggles/second", "Колебаний в секунду", [2], 0.1, 0, 100, "", 1),
    N("seed", "Random seed", "Случайное число", [0], 1, 0, 100000, "", 0),
  ],
  round: [N("radius", "Radius", "Радиус", [20], 0.5, 0, 10000, " px", 1)],
};

/** Gradient fills, added to a shape when its fill becomes a gradient (points relative to the shape's centre). */
export const GRAD_PARAMS: NumDef[] = [
  N("fillColor2", "Gradient end color", "Второй цвет градиента", [255, 255, 255], 1, 0, 255, "", 0, "color"),
  N("gradStart", "Gradient start", "Начало градиента", [-100, 0], 1),
  N("gradEnd", "Gradient end", "Конец градиента", [100, 0], 1),
];
/** Dashed strokes, added when a shape's stroke becomes dashed. */
export const DASH_PARAMS: NumDef[] = [
  N("dash", "Dash", "Штрих", [20], 0.5, 0, 10000, " px", 1),
  N("gap", "Gap", "Промежуток", [12], 0.5, 0, 10000, " px", 1),
  N("dashOffset", "Dash offset", "Сдвиг штрихов", [0], 0.5, undefined, undefined, " px", 1),
];

/** A text animator's range: percent of the units (letters, words or lines), moved by offset; amount scales it. */
export const TA_RANGE: NumDef[] = [
  N("start", "Start", "Начало", [0], 0.5, 0, 100, "%", 1),
  N("end", "End", "Конец", [100], 0.5, 0, 100, "%", 1),
  N("offset", "Offset", "Сдвиг", [0], 0.5, -100, 100, "%", 1),
  N("amount", "Amount", "Сила", [100], 0.5, -100, 100, "%", 1),
];
/** What a text animator can change, each one added on its own (values at full selection). */
export const TA_PROPS: NumDef[] = [
  N("position", "Position", "Положение", [0, 0], 1, undefined, undefined, "", 1),
  N("scale", "Scale", "Масштаб", [100, 100], 0.5, undefined, undefined, "%", 1),
  N("rotation", "Rotation", "Поворот", [0], 0.5, undefined, undefined, "°", 1),
  N("skew", "Skew", "Наклон", [0], 0.5, -85, 85, "°", 1),
  N("opacity", "Opacity", "Непрозрачность", [100], 0.5, 0, 100, "%", 1),
  N("fillColor", "Fill color", "Цвет заливки", [255, 255, 255], 1, 0, 255, "", 0, "color"),
  N("tracking", "Tracking", "Трекинг", [0], 0.5, -1000, 1000, " px", 1),
  N("blur", "Blur", "Размытие", [0], 0.5, 0, 500, " px", 1),
];
export const TP_FIRST: NumDef = N("first", "First margin", "Отступ от начала", [0], 1, undefined, undefined, " px", 1);

/** A new text animator with its range and the given properties at their defaults. */
export function newTextAnimator(n: number, use: string[] = []): TextAnimator {
  const props: Record<string, Prop> = {};
  for (const d of TA_RANGE) props[d.key] = prop(d.def);
  for (const d of TA_PROPS) if (use.includes(d.key)) props[d.key] = prop(d.def);
  return { id: uid("ta"), name: `Animator ${n}`, on: true, basis: "chars", shape: "square", props };
}

export const PAINT_PARAMS: NumDef[] = [
  N("fillColor", "Fill color", "Цвет заливки", [45, 140, 235], 1, 0, 255, "", 0, "color"),
  N("fillOpacity", "Fill opacity", "Непрозрачность заливки", [100], 0.5, 0, 100, "%", 1),
  N("strokeColor", "Stroke color", "Цвет обводки", [255, 255, 255], 1, 0, 255, "", 0, "color"),
  N("strokeWidth", "Stroke width", "Толщина обводки", [8], 0.5, 0, 1000, " px", 1),
  N("strokeOpacity", "Stroke opacity", "Непрозрачность обводки", [100], 0.5, 0, 100, "%", 1),
  // trims the outline to a part of its length, for lines that draw themselves (AE's Trim Paths)
  N("trimStart", "Trim start", "Обрезка: начало", [0], 0.5, 0, 100, "%", 1),
  N("trimEnd", "Trim end", "Обрезка: конец", [100], 0.5, 0, 100, "%", 1),
];

export const XF_DEFS: Record<XfName, NumDef> = {
  anchor: N("anchor", "Anchor point", "Опорная точка", [0, 0], 1, undefined, undefined, "", 1),
  position: N("position", "Position", "Положение", [0, 0], 1, undefined, undefined, "", 1),
  scale: N("scale", "Scale", "Масштаб", [100, 100], 0.5, undefined, undefined, "%", 1),
  orientation: N("orientation", "Orientation", "Ориентация", [0, 0, 0], 0.5, undefined, undefined, "°", 1),
  rotX: N("rotX", "X Rotation", "Поворот X", [0], 0.5, undefined, undefined, "°", 1),
  rotY: N("rotY", "Y Rotation", "Поворот Y", [0], 0.5, undefined, undefined, "°", 1),
  rotation: N("rotation", "Rotation", "Поворот", [0], 0.5, undefined, undefined, "°", 1),
  opacity: N("opacity", "Opacity", "Непрозрачность", [100], 0.5, 0, 100, "%", 1),
  poi: N("poi", "Point of Interest", "Точка интереса", [0, 0, 0], 1, undefined, undefined, "", 1),
};
export const XF_ORDER: XfName[] = ["anchor", "position", "scale", "rotation", "opacity"];
const XF_ORDER3: XfName[] = ["anchor", "position", "scale", "orientation", "rotX", "rotY", "rotation", "opacity"];

/** The transform properties a layer shows, in After Effects' order. */
export function xfOrder(l: Layer): XfName[] {
  if (l.kind === "camera") return [...(l.oneNode ? [] : (["poi"] as XfName[])), "position", "orientation", "rotX", "rotY", "rotation"];
  if (l.kind === "light") {
    const type = l.light?.type ?? "point";
    if (type === "ambient") return [];
    return type === "point" ? ["position"] : ["poi", "position"];
  }
  return l.threeD ? XF_ORDER3 : XF_ORDER;
}

/** Cameras: their lens (zoom: how far the picture plane is, px) and depth of field. */
export const CAM_DEFS: NumDef[] = [
  N("zoom", "Zoom", "Зум", [2666.7], 1, 1, 100000, " px", 1),
  N("focus", "Focus Distance", "Дистанция фокуса", [2666.7], 1, 1, 100000, " px", 1),
  N("aperture", "Aperture", "Диафрагма", [25.3], 0.5, 0, 10000, " px", 1),
  N("blurLevel", "Blur Level", "Сила размытия", [100], 0.5, 0, 1000, "%", 1),
];
/** Lights: how strong, what colour, the spot's cone, the falloff and the shadows. */
export const LIGHT_DEFS: NumDef[] = [
  N("intensity", "Intensity", "Интенсивность", [100], 0.5, -1000, 1000, "%", 1),
  N("color", "Color", "Цвет", [255, 255, 255], 1, 0, 255, "", 0, "color"),
  N("cone", "Cone Angle", "Угол конуса", [90], 0.5, 0, 180, "°", 1),
  N("coneFeather", "Cone Feather", "Растушёвка конуса", [50], 0.5, 0, 100, "%", 1),
  N("radius", "Radius", "Радиус", [500], 1, 0, 100000, " px", 1),
  N("falloffDist", "Falloff Distance", "Дистанция затухания", [500], 1, 0, 100000, " px", 1),
  N("shadowDark", "Shadow Darkness", "Темнота тени", [100], 0.5, 0, 100, "%", 1),
  N("shadowDiff", "Shadow Diffusion", "Размытие тени", [0], 0.5, 0, 1000, " px", 1),
];
/** 3D layers: how they take the light (After Effects' Material Options). */
export const MAT_DEFS: NumDef[] = [
  N("ambient", "Ambient", "Окружающий", [100], 0.5, 0, 100, "%", 1),
  N("diffuse", "Diffuse", "Рассеянный", [50], 0.5, 0, 100, "%", 1),
  N("specular", "Specular Intensity", "Сила блика", [50], 0.5, 0, 100, "%", 1),
  N("shininess", "Specular Shininess", "Резкость блика", [5], 0.5, 0, 100, "%", 1),
  N("metal", "Metal", "Металл", [100], 0.5, 0, 100, "%", 1),
];
export const X3_DEFS: NumDef[] = [...CAM_DEFS, ...LIGHT_DEFS, ...MAT_DEFS];

/** The keyable camera, light or material values a layer shows. */
export function x3Keys(l: Layer): string[] {
  if (l.kind === "camera") return l.dof ? ["zoom", "focus", "aperture", "blurLevel"] : ["zoom"];
  if (l.kind === "light") {
    const o = l.light ?? { type: "point", falloff: "none", shadows: false };
    const out = ["intensity", "color"];
    if (o.type === "spot") out.push("cone", "coneFeather");
    if ((o.type === "spot" || o.type === "point") && o.falloff !== "none") out.push("radius", "falloffDist");
    if (o.shadows && o.type !== "ambient") out.push("shadowDark", "shadowDiff");
    return out;
  }
  return is3D(l) ? MAT_DEFS.map((d) => d.key) : [];
}

// ------------------------------------------------------------ time

/** Layer seconds at composition time `t` (keyframes are kept in these, so they move with the layer). */
export const layerLocal = (l: Layer, t: number) => t - l.start;
/** Source seconds of footage or a nested composition at composition time `t` (time remapping when it is on). */
export const sourceTime = (l: Layer, t: number, c?: Comp) =>
  l.remap ? propValue(l.remap, t - l.start, [l.in], c, l, "remap")[0] : l.in + (t - l.start) * (l.speed || 1);
export const layerEnd = (l: Layer) => l.start + l.dur;
export const layerOn = (l: Layer, t: number) => t >= l.start - 1e-9 && t < layerEnd(l) - 1e-9;

// ------------------------------------------------------------ values

/** Where a property is evaluated: its layer, composition and path (see keys.ts), for expressions. */
export interface EvalCtx {
  c: Comp;
  l: Layer;
  path: string;
}
type ExprHook = (p: Prop, local: number, keyed: number[], ctx: EvalCtx) => number[];
let exprHook: ExprHook | null = null;
/** expr.ts plugs its evaluator in here (model.ts stays free of it). */
export const setExprHook = (f: ExprHook) => (exprHook = f);
/** Properties that move along a motion path between their keys. */
export const isSpatial = (path: string) => path === "xf:position" || path === "xf:anchor";
/** A property has an expression that is on. */
export const hasExpr = (p: Prop | undefined) => !!(p?.expr && p.exprOn !== false);

/**
 * The value of a layer's property at layer seconds `local`: its keys (along the motion path for a position), then
 * its expression. `def` when the property was never set. Without `c` and `l` an expression is not run.
 */
export function propValue(p: Prop | undefined, local: number, def: number[], c?: Comp, l?: Layer, path = ""): number[] {
  if (!p) return def;
  const keyed = keyedValue(p, local, isSpatial(path));
  if (exprHook && c && l && hasExpr(p)) return exprHook(p, local, keyed, { c, l, path });
  return keyed;
}
/** The keyed value alone (no expression): what keys are set from. */
export const evalAt = (p: Prop | undefined, local: number, def: number[], path = ""): number[] => (p ? keyedValue(p, local, isSpatial(path)) : def);

// ------------------------------------------------------------ transforms

/** natural px -> composition px: x' = a x + c y + e, y' = b x + d y + f (the same shape as Mat in gl.ts) */
export interface M2 {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}
export const IDENT: M2 = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

/** p ∘ q: q first, then p */
export function mul(p: M2, q: M2): M2 {
  return {
    a: p.a * q.a + p.c * q.b,
    b: p.b * q.a + p.d * q.b,
    c: p.a * q.c + p.c * q.d,
    d: p.b * q.c + p.d * q.d,
    e: p.a * q.e + p.c * q.f + p.e,
    f: p.b * q.e + p.d * q.f + p.f,
  };
}
export function invert(m: M2): M2 | null {
  const det = m.a * m.d - m.b * m.c;
  if (Math.abs(det) < 1e-12) return null;
  const a = m.d / det,
    b = -m.b / det,
    c = -m.c / det,
    d = m.a / det;
  return { a, b, c, d, e: -(a * m.e + c * m.f), f: -(b * m.e + d * m.f) };
}
export const apply = (m: M2, x: number, y: number): [number, number] => [m.a * x + m.c * y + m.e, m.b * x + m.d * y + m.f];

/** The values a layer's transform has at composition time `t`, with its defaults filled in. */
export function xfAt(l: Layer, t: number, nat: [number, number], c: Comp) {
  const k = layerLocal(l, t);
  // a value shorter than its default (a 2D one on a layer just made 3D) takes the rest from the default
  const get = (name: XfName) => {
    const def = xfDefault(l, name, nat, c);
    const v = propValue(l.props[name], k, def, c, l, `xf:${name}`);
    return v.length >= def.length ? v : [...v, ...def.slice(v.length)];
  };
  const anchor = get("anchor");
  const position = get("position");
  const scale = get("scale");
  const rotation = get("rotation")[0] ?? 0;
  const opacity = get("opacity")[0] ?? 100;
  const out = { anchor, position, scale, rotation, opacity: Math.min(1, Math.max(0, opacity / 100)), orientation: [0, 0, 0], rotX: 0, rotY: 0, poi: [0, 0, 0] };
  if (isSpace(l)) {
    out.orientation = get("orientation");
    out.rotX = get("rotX")[0] ?? 0;
    out.rotY = get("rotY")[0] ?? 0;
    out.poi = get("poi");
  }
  return out;
}

/** The default value of a transform property (what a layer shows before it has one). */
export function xfDefault(l: Layer, name: XfName, nat: [number, number], c: Comp): number[] {
  const d3 = isSpace(l);
  if (name === "anchor") return d3 ? [nat[0] / 2, nat[1] / 2, 0] : [nat[0] / 2, nat[1] / 2];
  if (name === "position") {
    if (l.parent) return d3 ? [0, 0, 0] : [0, 0];
    if (l.kind === "camera") return [c.width / 2, c.height / 2, -defaultZoom(c)];
    if (l.kind === "light") return [c.width * 0.35, c.height * 0.3, -c.width * 0.35];
    return d3 ? [c.width / 2, c.height / 2, 0] : [c.width / 2, c.height / 2];
  }
  if (name === "scale") return d3 ? [100, 100, 100] : [100, 100];
  if (name === "poi") return l.parent ? [0, 0, 0] : [c.width / 2, c.height / 2, 0];
  return XF_DEFS[name].def.slice();
}

/** position ∘ rotation ∘ scale ∘ (−anchor) */
export function localMatrix(anchor: number[], position: number[], scale: number[], rotation: number): M2 {
  const r = (rotation * Math.PI) / 180;
  const co = Math.cos(r),
    si = Math.sin(r);
  const sx = scale[0] / 100,
    sy = (scale[1] ?? scale[0]) / 100;
  const a = co * sx,
    b = si * sx,
    c = -si * sy,
    d = co * sy;
  return { a, b, c, d, e: position[0] - (a * anchor[0] + c * anchor[1]), f: position[1] - (b * anchor[0] + d * anchor[1]) };
}

/** Breaks a matrix back into position, scale and rotation around `anchor` (no shear). */
export function decompose(m: M2, anchor: number[]): { position: number[]; scale: number[]; rotation: number } {
  const sx = Math.hypot(m.a, m.b);
  const rot = Math.atan2(m.b, m.a);
  const det = m.a * m.d - m.b * m.c;
  const sy = sx > 1e-12 ? det / sx : Math.hypot(m.c, m.d);
  const [px, py] = apply(m, anchor[0], anchor[1]);
  return { position: [px, py], scale: [sx * 100, sy * 100], rotation: (rot * 180) / Math.PI };
}

/**
 * A layer's matrix to composition pixels at time `t`, through its parents. `natOf` gives a layer's natural size.
 * Opacity is not inherited (as in After Effects).
 */
export function worldMatrix(c: Comp, l: Layer, t: number, natOf: (l: Layer) => [number, number], seen: string[] = []): M2 {
  const x = xfAt(l, t, natOf(l), c);
  let m = localMatrix(x.anchor, x.position, x.scale, x.rotation);
  const p = l.parent && !seen.includes(l.id) ? c.layers.find((q) => q.id === l.parent) : undefined;
  if (p) m = mul(worldMatrix(c, p, t, natOf, [...seen, l.id]), m);
  return m;
}

/** Whether `l` (or a layer it follows) is `id`: picking it as a parent would make a loop. */
export function wouldLoop(c: Comp, l: Layer, id: string): boolean {
  let cur: Layer | undefined = c.layers.find((q) => q.id === id);
  for (let i = 0; cur && i < 64; i++) {
    if (cur.id === l.id) return true;
    cur = cur.parent ? c.layers.find((q) => q.id === cur!.parent) : undefined;
  }
  return false;
}

// ------------------------------------------------------------ paths

export const vtxCount = (p: PathData) => Math.floor(p.length / 6);

/** A closed rectangle path centred on (cx, cy). */
export function rectPath(cx: number, cy: number, w: number, h: number): PathData {
  const x0 = cx - w / 2,
    y0 = cy - h / 2,
    x1 = cx + w / 2,
    y1 = cy + h / 2;
  return [x0, y0, 0, 0, 0, 0, x1, y0, 0, 0, 0, 0, x1, y1, 0, 0, 0, 0, x0, y1, 0, 0, 0, 0];
}

const KAPPA = 0.5522847498;
/** A closed ellipse path (four vertices with handles) centred on (cx, cy). */
export function ellipsePath(cx: number, cy: number, w: number, h: number): PathData {
  const rx = w / 2,
    ry = h / 2,
    kx = rx * KAPPA,
    ky = ry * KAPPA;
  return [cx, cy - ry, -kx, 0, kx, 0, cx + rx, cy, 0, -ky, 0, ky, cx, cy + ry, kx, 0, -kx, 0, cx - rx, cy, 0, ky, 0, -ky];
}

/** A star (or with `inner` < 0 a regular polygon) as straight segments. */
export function starPath(cx: number, cy: number, points: number, outer: number, inner: number, rotation: number): PathData {
  const n = Math.max(3, Math.round(points));
  const poly = inner < 0;
  const out: number[] = [];
  const steps = poly ? n : n * 2;
  for (let i = 0; i < steps; i++) {
    const r = poly || i % 2 === 0 ? outer : inner;
    const a = ((rotation - 90) * Math.PI) / 180 + (i * 2 * Math.PI) / steps;
    out.push(cx + r * Math.cos(a), cy + r * Math.sin(a), 0, 0, 0, 0);
  }
  return out;
}

/** Traces a path into a 2D context (moveTo / bezierCurveTo), scaled by `k`. */
export function tracePath(g: CanvasRenderingContext2D | Path2D, p: PathData, closed: boolean, k = 1) {
  const n = vtxCount(p);
  if (n === 0) return;
  g.moveTo(p[0] * k, p[1] * k);
  const seg = (i: number, j: number) => {
    const a = i * 6,
      b = j * 6;
    g.bezierCurveTo((p[a] + p[a + 4]) * k, (p[a + 1] + p[a + 5]) * k, (p[b] + p[b + 2]) * k, (p[b + 1] + p[b + 3]) * k, p[b] * k, p[b + 1] * k);
  };
  for (let i = 0; i + 1 < n; i++) seg(i, i + 1);
  if (closed && n > 1) {
    seg(n - 1, 0);
    g.closePath();
  }
}

/** Points along a path (each bezier cut into `per` pieces), for hit tests and trimming. */
export function flatten(p: PathData, closed: boolean, per = 16): [number, number][] {
  const n = vtxCount(p);
  const out: [number, number][] = [];
  if (n === 0) return out;
  out.push([p[0], p[1]]);
  const seg = (i: number, j: number) => {
    const a = i * 6,
      b = j * 6;
    const x0 = p[a],
      y0 = p[a + 1],
      x1 = p[a] + p[a + 4],
      y1 = p[a + 1] + p[a + 5],
      x2 = p[b] + p[b + 2],
      y2 = p[b + 1] + p[b + 3],
      x3 = p[b],
      y3 = p[b + 1];
    for (let s = 1; s <= per; s++) {
      const u = s / per,
        v = 1 - u;
      out.push([v * v * v * x0 + 3 * v * v * u * x1 + 3 * v * u * u * x2 + u * u * u * x3, v * v * v * y0 + 3 * v * v * u * y1 + 3 * v * u * u * y2 + u * u * u * y3]);
    }
  };
  for (let i = 0; i + 1 < n; i++) seg(i, i + 1);
  if (closed && n > 1) seg(n - 1, 0);
  return out;
}

/** The part of a polyline from `a` to `b` (0..1 of its length). */
export function trimPolyline(pts: [number, number][], a: number, b: number): [number, number][] {
  if (pts.length < 2) return pts;
  const lo = Math.min(a, b),
    hi = Math.max(a, b);
  const lens = [0];
  for (let i = 1; i < pts.length; i++) lens.push(lens[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  const total = lens[lens.length - 1];
  if (total <= 0) return [];
  const at = (d: number): [number, number] => {
    let i = 1;
    while (i < lens.length - 1 && lens[i] < d) i++;
    const u = (d - lens[i - 1]) / Math.max(1e-9, lens[i] - lens[i - 1]);
    return [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * u, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * u];
  };
  const d0 = lo * total,
    d1 = hi * total;
  const out: [number, number][] = [at(d0)];
  for (let i = 1; i < pts.length - 1; i++) if (lens[i] > d0 && lens[i] < d1) out.push(pts[i]);
  out.push(at(d1));
  return out;
}

/** The outline of a shape item from its values at one moment (layer pixels). */
export function shapePath(s: ShapeItem, v: Record<string, number[]>): { path: PathData; closed: boolean } {
  const pos = v.position ?? [0, 0];
  switch (s.type) {
    case "rect":
      return { path: rectPath(pos[0], pos[1], v.size[0], v.size[1]), closed: true };
    case "ellipse":
      return { path: ellipsePath(pos[0], pos[1], v.size[0], v.size[1]), closed: true };
    case "star":
      return { path: starPath(pos[0], pos[1], v.points[0], v.outer[0], Math.max(0, v.inner[0]), v.rotation[0]), closed: true };
    case "polygon":
      return { path: starPath(pos[0], pos[1], v.points[0], v.outer[0], -1, v.rotation[0]), closed: true };
    case "path":
      return { path: v.path ?? [], closed: !!s.closed };
    default:
      // operators draw nothing themselves
      return { path: [], closed: false };
  }
}

/** A shape item's values at layer seconds `k` (with `c` and `l`, expressions run too). */
export function shapeValues(s: ShapeItem, k: number, c?: Comp, l?: Layer): Record<string, number[]> {
  const v: Record<string, number[]> = {};
  for (const [key, p] of Object.entries(s.params)) v[key] = propValue(p, k, p.v, c, l, `shape:${s.id}:${key}`);
  return v;
}

/** The bounding box of a path (vertices and handles). */
export function pathBounds(p: PathData): [number, number, number, number] | null {
  const n = vtxCount(p);
  if (!n) return null;
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (const [x, y] of flatten(p, true, 8)) {
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
  }
  return [x0, y0, x1, y1];
}

/** Moves every vertex of a path (handles are relative and stay). */
export function movePath(p: PathData, dx: number, dy: number): PathData {
  const out = p.slice();
  for (let i = 0; i + 5 < out.length; i += 6) {
    out[i] += dx;
    out[i + 1] += dy;
  }
  return out;
}

/** Distance from a point to a polyline. */
export function distToPolyline(pts: [number, number][], x: number, y: number): number {
  let best = Infinity;
  for (let i = 1; i < pts.length; i++) {
    const [ax, ay] = pts[i - 1],
      [bx, by] = pts[i];
    const dx = bx - ax,
      dy = by - ay;
    const u = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / Math.max(1e-9, dx * dx + dy * dy)));
    best = Math.min(best, Math.hypot(ax + dx * u - x, ay + dy * u - y));
  }
  return best;
}

/** Whether a point is inside a closed polygon (even–odd). */
export function insidePolygon(pts: [number, number][], x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i],
      [xj, yj] = pts[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
