// Graphics-only effects (generators and distortions, as in After Effects' Generate and Distort menus). They sit in a
// layer's effect list next to the video editor's effects and use the same keys and expressions, but run as their own
// GPU passes on the layer's picture before the editor's effects. The editor and its export never see them.
import { fxDef, type FxDef, type ParamDef } from "../fx";
import type { Effect, Prop } from "../model";
import { uid } from "../model";
import { PRESETS } from "./particles";
import { ParticleGL, type SimIn } from "./particlesgl";
import { MAX_TRIANGLES, pinOfKey, pinsOf } from "./puppet";
import { PuppetGL } from "./puppetgl";

export interface MfxParam extends ParamDef {
  /** a place on the layer: the default is a fraction of the layer's size */
  point?: boolean;
  /** a size on the layer: the default is a fraction of the layer's size (no handle in the viewer) */
  scaled?: boolean;
  /** a heading in the effect's panel above this setting */
  group?: string;
  groupRu?: string;
}

export interface MfxDef extends FxDef {
  params: MfxParam[];
  /** gen: a generator; warp: a distortion; sim: particles (drawn by particlesgl.ts, not a shader of its own); mesh:
   * the Puppet (a mesh bent by pins, puppetgl.ts) */
  kind: "gen" | "warp" | "sim" | "mesh";
  /** generators: drawn over the picture (over) or added to it (add) */
  mode?: "over" | "add";
  /** distortions: what lies past the layer's edge (clear, clamp, repeat, mirror) */
  edge?: 0 | 1 | 2 | 3;
  /** GLSL: `vec4 gen(vec2 p)` (premultiplied colour at layer pixel p) or `vec2 warp(vec2 p)` (where p comes from) */
  glsl: string;
  /** extra uniforms worked out from the values (corner pin's matrix) */
  prep?: (v: Record<string, number[]>, size: [number, number]) => Record<string, number[]>;
}

type Grp = "generate" | "distort" | "simulate";
const P = (key: string, label: string, labelRu: string, def: number[], step: number, min?: number, max?: number, unit = "", decimals = 0): MfxParam => ({ key, label, labelRu, def, step, min, max, unit, decimals, kind: "num" });
const PT = (key: string, label: string, labelRu: string, def: [number, number]): MfxParam => ({ key, label, labelRu, def, step: 1, decimals: 1, kind: "num", point: true });
const COL = (key: string, label: string, labelRu: string, def: [number, number, number]): MfxParam => ({ key, label, labelRu, def, step: 1, min: 0, max: 255, kind: "color" });
const B = (key: string, label: string, labelRu: string, def: number): MfxParam => ({ key, label, labelRu, def: [def], step: 1, min: 0, max: 1, kind: "bool" });
const CH = (key: string, label: string, labelRu: string, def: number, options: [string, string][]): MfxParam => ({ key, label, labelRu, def: [def], step: 1, min: 0, max: options.length - 1, kind: "choice", options });
const SC = (key: string, label: string, labelRu: string, def: [number, number]): MfxParam => ({ key, label, labelRu, def, step: 1, min: 0, decimals: 1, unit: " px", kind: "num", scaled: true });
/** Starts a group of settings in the panel. */
const G = (label: string, labelRu: string, p: MfxParam): MfxParam => ({ ...p, group: label, groupRu: labelRu });
const EVO = P("evolution", "Evolution", "Эволюция", [0], 1, undefined, undefined, "°", 1);

/** Every generator ends with these: where it draws and how strongly. */
const genTail = (onAlpha = 0) => [B("onAlpha", "Only on the layer's pixels", "Только по пикселям слоя", onAlpha), P("mix", "Opacity", "Непрозрачность", [100], 0.5, 0, 100, "%", 1)];

const def = (type: string, label: string, labelRu: string, icon: string, grp: Grp, d: Partial<MfxDef> & Pick<MfxDef, "kind" | "glsl" | "params">): MfxDef & { grp: Grp } =>
  ({ type: `m.${type}`, label, labelRu, icon, grp, ...d }) as MfxDef & { grp: Grp };

export const MFX: (MfxDef & { grp: Grp })[] = [
  // ------------------------------------------------------------ generate
  def("fractal", "Fractal noise", "Фрактальный шум", "sparkle", "generate", {
    kind: "gen",
    params: [
      B("turbulent", "Turbulent", "Турбулентный", 0),
      P("contrast", "Contrast", "Контраст", [100], 0.5, 0, 1000, "", 1),
      P("brightness", "Brightness", "Яркость", [0], 0.5, -200, 200, "", 1),
      P("scale", "Scale", "Масштаб", [200], 1, 2, 10000, " px", 1),
      P("complexity", "Complexity", "Сложность", [6], 0.1, 1, 10, "", 1),
      EVO,
      PT("offset", "Offset", "Сдвиг", [0.5, 0.5]),
      COL("color1", "Dark color", "Тёмный цвет", [0, 0, 0]),
      COL("color2", "Light color", "Светлый цвет", [255, 255, 255]),
      ...genTail(),
    ],
    glsl: `vec4 gen(vec2 p) {
  float n = fbm(vec3((p - u_offset) / u_scale, u_evolution / 360.0), u_complexity, u_turbulent > 0.5);
  n = (n - 0.5) * u_contrast / 100.0 + 0.5 + u_brightness / 100.0;
  return vec4(mix(u_color1, u_color2, clamp(n, 0.0, 1.0)), 1.0);
}`,
  }),
  def("cells", "Cell pattern", "Ячейки", "grid", "generate", {
    kind: "gen",
    params: [
      P("scale", "Size", "Размер", [80], 1, 4, 5000, " px", 1),
      EVO,
      P("contrast", "Contrast", "Контраст", [100], 0.5, 0, 1000, "", 1),
      B("invert", "Invert", "Инвертировать", 0),
      COL("color1", "Dark color", "Тёмный цвет", [0, 0, 0]),
      COL("color2", "Light color", "Светлый цвет", [255, 255, 255]),
      ...genTail(),
    ],
    glsl: `vec4 gen(vec2 p) {
  vec2 q = p / u_scale;
  vec2 i = floor(q);
  float d = 9.0;
  float e = u_evolution / 360.0 * 6.2831853;
  for (int y = -1; y <= 1; y++)
    for (int x = -1; x <= 1; x++) {
      vec2 c = i + vec2(float(x), float(y));
      float a = h31(vec3(c, 1.0)) * 6.2831853, b = h31(vec3(c, 2.0)) * 6.2831853;
      vec2 pt = c + 0.5 + 0.38 * vec2(sin(e + a), cos(e * 0.8 + b));
      d = min(d, length(q - pt));
    }
  float n = clamp((d - 0.35) * u_contrast / 100.0 + 0.35, 0.0, 1.0);
  if (u_invert > 0.5) n = 1.0 - n;
  return vec4(mix(u_color1, u_color2, n), 1.0);
}`,
  }),
  def("ramp", "Gradient ramp", "Градиент", "palette", "generate", {
    kind: "gen",
    params: [
      PT("start", "Start of ramp", "Начало", [0.5, 0]),
      COL("color1", "Start color", "Цвет начала", [0, 0, 0]),
      PT("end", "End of ramp", "Конец", [0.5, 1]),
      COL("color2", "End color", "Цвет конца", [255, 255, 255]),
      B("radial", "Radial", "Радиальный", 0),
      ...genTail(),
    ],
    glsl: `vec4 gen(vec2 p) {
  vec2 d = u_end - u_start;
  float t = u_radial > 0.5 ? length(p - u_start) / max(1e-3, length(d)) : dot(p - u_start, d) / max(1e-3, dot(d, d));
  return vec4(mix(u_color1, u_color2, clamp(t, 0.0, 1.0)), 1.0);
}`,
  }),
  def("four", "4-color gradient", "Градиент из 4 цветов", "palette", "generate", {
    kind: "gen",
    params: [
      PT("p1", "Point 1", "Точка 1", [0.1, 0.1]),
      COL("c1", "Color 1", "Цвет 1", [255, 255, 0]),
      PT("p2", "Point 2", "Точка 2", [0.9, 0.1]),
      COL("c2", "Color 2", "Цвет 2", [0, 255, 0]),
      PT("p3", "Point 3", "Точка 3", [0.1, 0.9]),
      COL("c3", "Color 3", "Цвет 3", [255, 0, 255]),
      PT("p4", "Point 4", "Точка 4", [0.9, 0.9]),
      COL("c4", "Color 4", "Цвет 4", [0, 0, 255]),
      P("blend", "Blend", "Смешивание", [100], 0.5, 1, 100, "%", 1),
      ...genTail(),
    ],
    glsl: `vec4 gen(vec2 p) {
  float pw = mix(8.0, 1.2, u_blend / 100.0);
  vec4 w = vec4(pow(length(p - u_p1) + 1.0, -pw), pow(length(p - u_p2) + 1.0, -pw), pow(length(p - u_p3) + 1.0, -pw), pow(length(p - u_p4) + 1.0, -pw));
  vec3 c = (u_c1 * w.x + u_c2 * w.y + u_c3 * w.z + u_c4 * w.w) / (w.x + w.y + w.z + w.w);
  return vec4(c, 1.0);
}`,
  }),
  def("checker", "Checkerboard", "Шахматная доска", "grid", "generate", {
    kind: "gen",
    params: [
      PT("anchor", "Anchor", "Опорная точка", [0.5, 0.5]),
      P("cell", "Size", "Размер", [100, 100], 1, 1, 10000, " px", 1),
      COL("color1", "Color 1", "Цвет 1", [255, 255, 255]),
      COL("color2", "Color 2", "Цвет 2", [0, 0, 0]),
      ...genTail(),
    ],
    glsl: `vec4 gen(vec2 p) {
  vec2 c = floor((p - u_anchor) / max(vec2(1.0), u_cell));
  return vec4(mod(c.x + c.y, 2.0) < 0.5 ? u_color1 : u_color2, 1.0);
}`,
  }),
  def("grid", "Grid", "Сетка", "grid", "generate", {
    kind: "gen",
    params: [
      PT("anchor", "Anchor", "Опорная точка", [0.5, 0.5]),
      P("cell", "Size", "Размер ячейки", [100, 100], 1, 2, 10000, " px", 1),
      P("border", "Border", "Толщина линий", [3], 0.1, 0, 1000, " px", 1),
      COL("color", "Color", "Цвет", [255, 255, 255]),
      ...genTail(),
    ],
    glsl: `vec4 gen(vec2 p) {
  vec2 s = max(vec2(2.0), u_cell);
  vec2 q = mod(p - u_anchor + u_border * 0.5, s);
  float a = (q.x < u_border || q.y < u_border) ? 1.0 : 0.0;
  return vec4(u_color * a, a);
}`,
  }),
  def("flare", "Lens flare", "Блик объектива", "sun", "generate", {
    kind: "gen",
    mode: "add",
    params: [PT("center", "Flare center", "Центр блика", [0.3, 0.3]), P("brightness", "Brightness", "Яркость", [100], 0.5, 0, 300, "%", 1), COL("color", "Color", "Цвет", [255, 226, 190]), ...genTail()],
    glsl: `vec4 gen(vec2 p) {
  float b = u_brightness / 100.0;
  float s = length(u_size) * 0.5;
  vec2 d = p - u_center;
  float r = length(d) / s;
  float core = exp(-r * 18.0) * 1.6 + exp(-r * 4.0) * 0.35;
  float ring = exp(-pow((r - 0.22) * 40.0, 2.0)) * 0.12;
  float streak = exp(-abs(d.y) / (s * 0.006)) * exp(-abs(d.x) / (s * 0.5)) * 0.6;
  vec3 c = u_color * (core + ring + streak);
  // ghosts along the line through the middle of the layer
  vec2 mid = u_size * 0.5;
  const float K[5] = float[5](0.45, 0.8, 1.25, 1.6, 2.1);
  const float RR[5] = float[5](0.03, 0.06, 0.02, 0.09, 0.05);
  const vec3 TINT[5] = vec3[5](vec3(0.5, 0.8, 1.0), vec3(1.0, 0.6, 0.3), vec3(0.6, 1.0, 0.6), vec3(0.4, 0.5, 1.0), vec3(1.0, 0.8, 0.5));
  for (int i = 0; i < 5; i++) {
    vec2 g = u_center + (mid - u_center) * K[i];
    float q = length(p - g) / s;
    c += TINT[i] * (1.0 - smoothstep(RR[i] * 0.7, RR[i], q)) * 0.18;
  }
  c *= b;
  return vec4(c, max(c.r, max(c.g, c.b)));
}`,
  }),
  def("beam", "Beam", "Луч", "zap", "generate", {
    kind: "gen",
    mode: "add",
    params: [
      PT("start", "Start point", "Начало", [0.2, 0.5]),
      PT("end", "End point", "Конец", [0.8, 0.5]),
      P("length", "Length", "Длина", [100], 0.5, 0, 100, "%", 1),
      P("thickness", "Thickness", "Толщина", [8], 0.1, 0, 500, " px", 1),
      P("softness", "Glow", "Свечение", [24], 0.5, 0, 1000, " px", 1),
      COL("color", "Color", "Цвет", [120, 190, 255]),
      ...genTail(),
    ],
    glsl: `vec4 gen(vec2 p) {
  vec2 a = u_start, b = u_start + (u_end - u_start) * (u_length / 100.0);
  vec2 ab = b - a;
  float t = clamp(dot(p - a, ab) / max(1e-3, dot(ab, ab)), 0.0, 1.0);
  float d = length(p - a - ab * t);
  float h = u_thickness * 0.5;
  float core = clamp(h + 0.75 - d, 0.0, 1.0);
  float glow = u_softness > 0.0 ? exp(-max(d - h, 0.0) / u_softness) * 0.8 : 0.0;
  if (dot(ab, ab) < 1e-3) { core = 0.0; glow = 0.0; }
  vec3 c = mix(u_color * glow, vec3(1.0), core);
  return vec4(c, max(core, glow));
}`,
  }),
  def("fill", "Fill", "Заливка", "droplet", "generate", {
    kind: "gen",
    params: [COL("color", "Color", "Цвет", [255, 64, 64]), ...genTail(1)],
    glsl: `vec4 gen(vec2 p) { return vec4(u_color, 1.0); }`,
  }),

  // ------------------------------------------------------------ distort
  def("wave", "Wave warp", "Волна", "waves", "distort", {
    kind: "warp",
    params: [
      P("height", "Wave height", "Высота волны", [20], 0.5, -2000, 2000, " px", 1),
      P("width", "Wave width", "Длина волны", [160], 1, 2, 10000, " px", 1),
      P("direction", "Direction", "Направление", [90], 0.5, undefined, undefined, "°", 1),
      P("speed", "Wave speed", "Скорость", [1], 0.05, -50, 50, " /s", 2),
      P("phase", "Phase", "Фаза", [0], 1, undefined, undefined, "°", 1),
    ],
    glsl: `vec2 warp(vec2 p) {
  float a = radians(u_direction);
  vec2 dir = vec2(sin(a), -cos(a));
  vec2 perp = vec2(-dir.y, dir.x);
  float ph = dot(p, dir) / u_width - u_phase / 360.0 - u_speed * u_time;
  return p + perp * u_height * sin(ph * 6.2831853);
}`,
  }),
  def("turbulent", "Turbulent displace", "Турбулентное смещение", "waves", "distort", {
    kind: "warp",
    edge: 1,
    params: [
      P("amount", "Amount", "Сила", [50], 0.5, -2000, 2000, " px", 1),
      P("grain", "Size", "Размер", [100], 1, 2, 10000, " px", 1),
      P("complexity", "Complexity", "Сложность", [2], 0.1, 1, 10, "", 1),
      EVO,
      P("offset", "Offset", "Сдвиг", [0, 0], 1, undefined, undefined, " px", 1),
    ],
    glsl: `vec2 warp(vec2 p) {
  vec3 q = vec3((p + u_offset) / u_grain, u_evolution / 360.0);
  vec2 n = vec2(fbm(q, u_complexity, false), fbm(q + vec3(5.2, 1.3, 0.0), u_complexity, false)) - 0.5;
  return p + n * 2.0 * u_amount;
}`,
  }),
  def("twirl", "Twirl", "Закрутка", "rotate", "distort", {
    kind: "warp",
    params: [P("angle", "Angle", "Угол", [90], 0.5, undefined, undefined, "°", 1), P("radius", "Radius", "Радиус", [300], 1, 1, 20000, " px", 1), PT("center", "Center", "Центр", [0.5, 0.5])],
    glsl: `vec2 warp(vec2 p) {
  vec2 d = p - u_center;
  float r = length(d);
  if (r >= u_radius) return p;
  float t = 1.0 - r / u_radius;
  float a = -radians(u_angle) * t * t;
  return u_center + mat2(cos(a), sin(a), -sin(a), cos(a)) * d;
}`,
  }),
  def("bulge", "Bulge", "Выпуклость", "circle", "distort", {
    kind: "warp",
    params: [PT("center", "Center", "Центр", [0.5, 0.5]), P("radius", "Radius", "Радиус", [300], 1, 1, 20000, " px", 1), P("height", "Height", "Высота", [1], 0.01, -4, 4, "", 2)],
    glsl: `vec2 warp(vec2 p) {
  vec2 d = p - u_center;
  float t = length(d) / u_radius;
  if (t >= 1.0) return p;
  float f = 1.0 - u_height * 0.5 * (1.0 - t * t) * (1.0 - t * t);
  return u_center + d * max(0.05, f);
}`,
  }),
  def("ripple", "Ripple", "Рябь", "waves", "distort", {
    kind: "warp",
    edge: 1,
    params: [
      PT("center", "Center", "Центр", [0.5, 0.5]),
      P("radius", "Radius", "Радиус", [600], 1, 1, 20000, " px", 1),
      P("wavelength", "Wavelength", "Длина волны", [60], 0.5, 2, 5000, " px", 1),
      P("amplitude", "Amplitude", "Амплитуда", [10], 0.5, -500, 500, " px", 1),
      P("speed", "Speed", "Скорость", [1], 0.05, -50, 50, " /s", 2),
      P("phase", "Phase", "Фаза", [0], 1, undefined, undefined, "°", 1),
    ],
    glsl: `vec2 warp(vec2 p) {
  vec2 d = p - u_center;
  float r = length(d);
  if (r < 1e-3 || r >= u_radius) return p;
  float fade = 1.0 - r / u_radius;
  float ph = r / u_wavelength - u_phase / 360.0 - u_speed * u_time;
  return p + d / r * u_amplitude * sin(ph * 6.2831853) * fade;
}`,
  }),
  def("polar", "Polar coordinates", "Полярные координаты", "circle", "distort", {
    kind: "warp",
    params: [P("amount", "Interpolation", "Интерполяция", [100], 0.5, 0, 100, "%", 1), B("toPolar", "Rect to polar", "Прямоугольные в полярные", 1)],
    glsl: `vec2 warp(vec2 p) {
  vec2 c = u_size * 0.5;
  float rmax = min(c.x, c.y);
  vec2 q;
  if (u_toPolar > 0.5) {
    vec2 d = p - c;
    float a = atan(d.x, -d.y);
    q = vec2(fract(a / 6.2831853 + 1.0) * u_size.x, length(d) / rmax * u_size.y);
  } else {
    float a = p.x / u_size.x * 6.2831853;
    float r = p.y / u_size.y * rmax;
    q = c + r * vec2(sin(a), -cos(a));
  }
  return mix(p, q, u_amount / 100.0);
}`,
  }),
  def("mirror", "Mirror", "Зеркало", "flip", "distort", {
    kind: "warp",
    params: [PT("center", "Reflection center", "Центр отражения", [0.5, 0.5]), P("angle", "Reflection angle", "Угол отражения", [0], 0.5, undefined, undefined, "°", 1)],
    glsl: `vec2 warp(vec2 p) {
  float a = radians(u_angle);
  vec2 n = vec2(cos(a), sin(a));
  float d = dot(p - u_center, n);
  return d > 0.0 ? p - 2.0 * d * n : p;
}`,
  }),
  def("offset", "Offset", "Сдвиг с повтором", "move", "distort", {
    kind: "warp",
    edge: 2,
    params: [P("shift", "Shift", "Сдвиг", [0, 0], 1, undefined, undefined, " px", 1)],
    glsl: `vec2 warp(vec2 p) { return p - u_shift; }`,
  }),
  def("lens", "Lens distortion", "Дисторсия объектива", "aperture", "distort", {
    kind: "warp",
    params: [P("curvature", "Curvature", "Кривизна", [-30], 0.5, -100, 100, "", 1), PT("center", "Center", "Центр", [0.5, 0.5])],
    glsl: `vec2 warp(vec2 p) {
  vec2 d = p - u_center;
  float rn = length(d) / (length(u_size) * 0.5);
  return u_center + d * (1.0 + u_curvature / 100.0 * rn * rn);
}`,
  }),
  def("tile", "Motion tile", "Мозаика из копий", "grid", "distort", {
    kind: "warp",
    edge: 2,
    params: [PT("center", "Tile center", "Центр плитки", [0.5, 0.5]), P("tile", "Tile size", "Размер плитки", [50, 50], 0.5, 1, 1000, "%", 1), B("mirror", "Mirror edges", "Зеркальные края", 0)],
    glsl: `vec2 warp(vec2 p) { return u_size * 0.5 + (p - u_center) / (max(vec2(1.0), u_tile) / 100.0); }`,
  }),
  def("pin", "Corner pin", "Угловые точки", "crop", "distort", {
    kind: "warp",
    params: [PT("ul", "Upper left", "Левый верхний", [0, 0]), PT("ur", "Upper right", "Правый верхний", [1, 0]), PT("ll", "Lower left", "Левый нижний", [0, 1]), PT("lr", "Lower right", "Правый нижний", [1, 1])],
    prep: (v, size) => ({ hinv: cornerPinInverse(v.ul, v.ur, v.ll, v.lr, size) }),
    glsl: `vec2 warp(vec2 p) {
  vec3 q = u_hinv * vec3(p, 1.0);
  if (q.z <= 1e-6) return vec2(-1e6);
  return q.xy / q.z;
}`,
  }),
  // ------------------------------------------------------------ simulate
  def("puppet", "Puppet", "Марионетка", "bone", "distort", {
    kind: "mesh",
    params: [
      P("triangles", "Triangles", "Треугольники", [350], 10, 20, MAX_TRIANGLES),
      P("expansion", "Expansion", "Расширение", [3], 0.5, 0, 200, " px", 1),
    ],
    glsl: "",
  }),
  def("particles", "Particles", "Частицы", "sparkle", "simulate", {
    kind: "sim",
    glsl: "",
    params: [
      G("Emitter", "Излучатель", CH("emitter", "Emitter", "Излучатель", 0, [["Point", "Точка"], ["Line", "Линия"], ["Box", "Прямоугольник"], ["Disc", "Круг"], ["Ring", "Кольцо"], ["Layer pixels", "Пиксели слоя"]])),
      PT("position", "Position", "Положение", [0.5, 0.75]),
      SC("esize", "Emitter size", "Размер излучателя", [0.2, 0.2]),
      P("erot", "Emitter rotation", "Поворот излучателя", [0], 0.5, undefined, undefined, "°", 1),
      CH("mode", "Emission", "Выпуск", 0, [["Stream", "Поток"], ["Burst", "Вспышка"]]),
      P("rate", "Particles a second", "Частиц в секунду", [120], 1, 0, 20000, "", 1),
      P("burst", "Particles a burst", "Частиц за вспышку", [400], 1, 0, 20000),
      P("burstAt", "Burst at", "Вспышка в", [0], 0.01, undefined, undefined, " s", 2),
      P("burstEvery", "Burst again every", "Повторять вспышку каждые", [0], 0.01, 0, 1000, " s", 2),
      P("prerun", "Pre-run", "Предзапуск", [0], 0.1, 0, 60, " s", 1),
      P("life", "Life", "Жизнь", [2], 0.01, 0.01, 120, " s", 2),
      P("lifeRand", "Life random", "Разброс жизни", [30], 0.5, 0, 100, "%", 1),
      CH("dirMode", "Direction", "Направление", 0, [["Directional", "Направленно"], ["All ways", "Во все стороны"], ["Both ways", "В обе стороны"], ["Outwards", "Наружу"]]),
      P("direction", "Angle", "Угол", [0], 0.5, undefined, undefined, "°", 1),
      P("spread", "Spread", "Разброс угла", [40], 0.5, 0, 360, "°", 1),
      P("speed", "Speed", "Скорость", [400], 1, -20000, 20000, " px/s", 1),
      P("speedRand", "Speed random", "Разброс скорости", [40], 0.5, 0, 100, "%", 1),
      P("inherit", "Emitter speed", "Скорость от излучателя", [0], 1, -500, 500, "%", 1),
      P("seed", "Random seed", "Случайное зерно", [1], 1, 0, 100000),
      G("Physics", "Физика", P("gravity", "Gravity", "Гравитация", [500], 1, -20000, 20000, " px/s²", 1)),
      { ...P("wind", "Wind", "Ветер", [0, 0], 1, -20000, 20000, " px/s²", 1) },
      P("drag", "Air resistance", "Сопротивление воздуха", [0.3], 0.01, 0, 50, "", 2),
      P("turb", "Turbulence", "Турбулентность", [0], 1, 0, 20000, " px/s", 1),
      P("turbScale", "Turbulence size", "Размер вихрей", [250], 1, 4, 20000, " px", 1),
      P("turbSpeed", "Turbulence change", "Изменение вихрей", [1], 0.01, -100, 100, "", 2),
      P("attract", "Attractor force", "Сила притяжения", [0], 1, -100000, 100000, " px/s²", 1),
      PT("attractAt", "Attractor", "Точка притяжения", [0.5, 0.35]),
      P("attractR", "Attractor radius", "Радиус притяжения", [200], 1, 1, 20000, " px", 1),
      B("floorOn", "Floor", "Пол", 0),
      PT("floor", "Floor height", "Высота пола", [0.5, 0.95]),
      P("bounce", "Bounce", "Отскок", [40], 0.5, 0, 100, "%", 1),
      G("Particle", "Частица", CH("ptype", "Type", "Вид", 1, [["Soft dot", "Мягкая точка"], ["Glow", "Свечение"], ["Circle", "Круг"], ["Square", "Квадрат"], ["Star", "Звезда"], ["Spark", "Искра"], ["Smoke", "Дым"], ["Ring", "Кольцо"], ["Bubble", "Пузырь"], ["Composition", "Композиция"]])),
      P("size", "Size", "Размер", [14], 0.1, 0, 5000, " px", 1),
      P("sizeRand", "Size random", "Разброс размера", [50], 0.5, 0, 100, "%", 1),
      CH("sizeLife", "Size over life", "Размер за жизнь", 2, [["Steady", "Постоянный"], ["Grows", "Растёт"], ["Shrinks", "Уменьшается"], ["Grows, then shrinks", "Растёт, потом уменьшается"]]),
      P("stretch", "Stretch with speed", "Растяжение по скорости", [0], 0.05, 0, 100, "", 2),
      P("feather", "Softness", "Мягкость", [50], 0.5, 0, 100, "%", 1),
      P("rot", "Rotation", "Поворот", [0], 0.5, undefined, undefined, "°", 1),
      P("rotRand", "Rotation random", "Разброс поворота", [0], 0.5, 0, 360, "°", 1),
      P("spin", "Spin", "Вращение", [0], 1, -10000, 10000, "°/s", 1),
      P("spinRand", "Spin random", "Разброс вращения", [0], 1, 0, 10000, "°/s", 1),
      P("opacity", "Opacity", "Непрозрачность", [100], 0.5, 0, 100, "%", 1),
      P("opRand", "Opacity random", "Разброс непрозрачности", [0], 0.5, 0, 100, "%", 1),
      CH("opLife", "Opacity over life", "Непрозрачность за жизнь", 1, [["Steady", "Постоянная"], ["Fades out", "Гаснет"], ["Fades in and out", "Появляется и гаснет"], ["Flickers", "Мерцает"]]),
      COL("color1", "Color at birth", "Цвет при рождении", [255, 210, 120]),
      COL("color2", "Color at death", "Цвет в конце", [255, 80, 30]),
      P("colorRand", "Hue random", "Разброс оттенка", [0], 0.5, 0, 100, "%", 1),
      B("fromPixels", "Color from layer pixels", "Цвет из пикселей слоя", 0),
      G("Rendering", "Вывод", CH("blend", "Blend", "Наложение", 1, [["Normal", "Обычное"], ["Add (glow)", "Сложение (свечение)"]])),
      CH("layerPic", "Layer picture", "Картинка слоя", 0, [["Hidden", "Скрыта"], ["Under particles", "Под частицами"], ["Until the burst", "До вспышки"]]),
      P("mix", "Opacity", "Непрозрачность эффекта", [100], 0.5, 0, 100, "%", 1),
    ],
  }),
];

export const mfxDef = (type: string) => MFX.find((d) => d.type === type);
export const isMfx = (type: string) => type.startsWith("m.");
/** An effect's definition, of either kind. */
export const anyFxDef = (type: string): FxDef | undefined => mfxDef(type) ?? fxDef(type);

/** A new Graphics effect; its points start at their place on a layer `size` big. */
export function newMfx(type: string, size: [number, number]): Effect {
  const d = mfxDef(type)!;
  const params: Record<string, Prop> = {};
  for (const p of d.params) {
    const v = p.point || p.scaled ? [p.def[0] * size[0], p.def[1] * size[1]] : p.def.slice();
    params[p.key] = { v, anim: false, keys: [] };
  }
  const e: Effect = { id: uid("e"), type, on: true, params };
  // the Puppet keeps its pins and mesh in its data
  if (d.kind === "mesh") e.data = {};
  return e;
}

/**
 * The definition of an effect's value `key`: the effect's own settings, or one of a Puppet's pins (named after the
 * pin), which come and go with the pins.
 */
export function fxParamDef(e: Effect, key: string): ParamDef | undefined {
  const d = anyFxDef(e.type);
  const own = d?.params.find((p) => p.key === key);
  if (own || e.type !== "m.puppet") return own;
  const pk = pinOfKey(key);
  const pin = pk && pinsOf(e.data).find((p) => p.id === pk.id);
  if (!pk || !pin) return undefined;
  const of = (en: string, ru: string) => ({ label: `${pin.name}: ${en}`, labelRu: `${pin.name}: ${ru}` });
  switch (pk.what) {
    case "pos":
      return { key, ...of("Position", "Положение"), def: pin.rest.slice(), step: 1, decimals: 1, kind: "num" };
    case "amt":
      return { key, ...of("Amount", "Жёсткость"), def: [0.5], step: 0.01, min: 0, max: 10, decimals: 2, kind: "num" };
    case "front":
      return { key, ...of("In front", "Спереди"), def: [50], step: 1, min: -100, max: 100, decimals: 0, kind: "num" };
    case "ext":
      return { key, ...of("Extent", "Охват"), def: [40], step: 1, min: 0, max: 5000, unit: " px", decimals: 0, kind: "num" };
  }
}

/** A particle effect with a ready-made look: positions and sizes in the preset are fractions of the layer. */
export function particlePreset(id: string, size: [number, number]): Effect {
  const e = newMfx("m.particles", size);
  const pr = PRESETS.find((x) => x.id === id);
  const d = mfxDef("m.particles")!;
  for (const [key, v] of Object.entries(pr?.v ?? {})) {
    const p = d.params.find((x) => x.key === key);
    if (!p) continue;
    e.params[key].v = p.point || p.scaled ? [v[0] * size[0], v[1] * size[1]] : v.slice();
  }
  return e;
}

// ------------------------------------------------------------ corner pin

/** The 3×3 matrix (row-major) taking the unit square's corners (0,0) (1,0) (1,1) (0,1) to p0 p1 p2 p3. */
function squareTo(p0: number[], p1: number[], p2: number[], p3: number[]): number[] {
  const [x0, y0] = p0,
    [x1, y1] = p1,
    [x2, y2] = p2,
    [x3, y3] = p3;
  const sx = x0 - x1 + x2 - x3,
    sy = y0 - y1 + y2 - y3;
  if (Math.abs(sx) < 1e-9 && Math.abs(sy) < 1e-9) return [x1 - x0, x2 - x1, x0, y1 - y0, y2 - y1, y0, 0, 0, 1];
  const dx1 = x1 - x2,
    dx2 = x3 - x2,
    dy1 = y1 - y2,
    dy2 = y3 - y2;
  const den = dx1 * dy2 - dx2 * dy1 || 1e-12;
  const g = (sx * dy2 - dx2 * sy) / den,
    h = (dx1 * sy - sx * dy1) / den;
  return [x1 - x0 + g * x1, x3 - x0 + h * x3, x0, y1 - y0 + g * y1, y3 - y0 + h * y3, y0, g, h, 1];
}

function inv3(m: number[]): number[] | null {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h,
    B = -(d * i - f * g),
    C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-12) return null;
  const k = 1 / det;
  return [A * k, -(b * i - c * h) * k, (b * f - c * e) * k, B * k, (a * i - c * g) * k, -(a * f - c * d) * k, C * k, -(a * h - b * g) * k, (a * e - b * d) * k];
}

const mul3 = (p: number[], q: number[]) => [0, 1, 2].flatMap((r) => [0, 1, 2].map((c) => p[r * 3] * q[c] + p[r * 3 + 1] * q[3 + c] + p[r * 3 + 2] * q[6 + c]));

/**
 * Corner pin: the matrix (column-major, for GLSL) taking a point of the result back to the layer's own picture.
 * The picture's corners go to ul, ur, lr, ll.
 */
export function cornerPinInverse(ul: number[], ur: number[], ll: number[], lr: number[], size: [number, number]): number[] {
  const fwd = squareTo(ul, ur, lr, ll);
  // pixels -> unit square first
  const toUnit = [1 / size[0], 0, 0, 0, 1 / size[1], 0, 0, 0, 1];
  const inv = inv3(mul3(fwd, toUnit));
  const m = inv ?? [1, 0, 0, 0, 1, 0, 0, 0, 1];
  return [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
}

/** Where corner pin puts a picture point (for tests): row-major forward map. */
export function cornerPinForward(ul: number[], ur: number[], ll: number[], lr: number[], size: [number, number], x: number, y: number): [number, number] {
  const f = squareTo(ul, ur, lr, ll);
  const u = x / size[0],
    v = y / size[1];
  const w = f[6] * u + f[7] * v + f[8];
  return [(f[0] * u + f[1] * v + f[2]) / w, (f[3] * u + f[4] * v + f[5]) / w];
}

// ------------------------------------------------------------ GPU passes

const VS = `#version 300 es
layout(location = 0) in vec2 a_pos;
out vec2 v_uv;
void main() { v_uv = a_pos; gl_Position = vec4(a_pos * 2.0 - 1.0, 0.0, 1.0); }`;

const HEAD = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_src;
uniform int u_srcFlip;
uniform int u_srcPremul;
uniform int u_edge;
uniform vec2 u_size;
uniform float u_time;
out vec4 o;
vec4 tap(vec2 t) {
  vec4 c = texture(u_src, u_srcFlip == 1 ? t : vec2(t.x, 1.0 - t.y));
  if (u_srcPremul == 0) c.rgb *= c.a;
  return c;
}
vec4 srcAt(vec2 q) {
  vec2 t = q / u_size;
  if (u_edge == 0) { if (t.x < 0.0 || t.y < 0.0 || t.x > 1.0 || t.y > 1.0) return vec4(0.0); }
  else if (u_edge == 2) t = fract(t);
  else if (u_edge == 3) t = 1.0 - abs(1.0 - mod(t, 2.0));
  return tap(clamp(t, 0.0, 1.0));
}
float h31(vec3 p) { p = fract(p * 0.1031); p += dot(p, p.zyx + 31.32); return fract((p.x + p.y) * p.z); }
float vnoise(vec3 p) {
  vec3 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = mix(mix(h31(i), h31(i + vec3(1, 0, 0)), f.x), mix(h31(i + vec3(0, 1, 0)), h31(i + vec3(1, 1, 0)), f.x), f.y);
  float b = mix(mix(h31(i + vec3(0, 0, 1)), h31(i + vec3(1, 0, 1)), f.x), mix(h31(i + vec3(0, 1, 1)), h31(i + vec3(1, 1, 1)), f.x), f.y);
  return mix(a, b, f.z);
}
// octaves of value noise; a fractional complexity fades the last octave in
float fbm(vec3 p, float oct, bool turb) {
  float s = 0.0, a = 0.5, n = 0.0;
  for (int k = 0; k < 10; k++) {
    float w = clamp(oct - float(k), 0.0, 1.0);
    if (w <= 0.0) break;
    float v = vnoise(p);
    if (turb) v = abs(v * 2.0 - 1.0);
    s += v * a * w;
    n += a * w;
    p = p * 2.0 + vec3(17.1, 9.3, 0.0);
    a *= 0.5;
  }
  return n > 0.0 ? s / n : 0.5;
}
`;

function glslType(p: MfxParam): string {
  if (p.kind === "color") return "vec3";
  return ["float", "float", "vec2", "vec3", "vec4"][p.def.length] ?? "float";
}

/** The fragment shader of one effect: its uniforms, its function, and how the result meets the picture. */
export function fragmentFor(d: MfxDef): string {
  const decl = d.params.map((p) => `uniform ${glslType(p)} u_${p.key};`).join("\n");
  const extra = d.type === "m.pin" ? "uniform mat3 u_hinv;" : "";
  const main =
    d.kind === "warp"
      ? `void main() {
  vec2 p = vec2(v_uv.x, 1.0 - v_uv.y) * u_size;
  o = srcAt(warp(p));
}`
      : `void main() {
  vec2 p = vec2(v_uv.x, 1.0 - v_uv.y) * u_size;
  vec4 base = srcAt(p);
  vec4 g = gen(p);
  if (u_onAlpha > 0.5) g *= base.a;
  g *= u_mix / 100.0;
  ${d.mode === "add" ? "o = vec4(base.rgb + g.rgb * (1.0 - base.rgb), max(base.a, g.a));" : "o = g + base * (1.0 - g.a);"}
}`;
  return `${HEAD}${decl}\n${extra}\n${d.glsl}\n${main}`;
}

export interface PassTex {
  tex: WebGLTexture;
  w: number;
  h: number;
  /** rows top first (an uploaded canvas) */
  flip: boolean;
  premul: boolean;
}

/** Render targets the passes draw into (the renderer's stack: taken here, given back by the caller). */
export interface Targets {
  takeSlot(w: number, h: number, float: boolean): { fb: WebGLFramebuffer; tex: WebGLTexture; w: number; h: number };
}

/** Runs Graphics effects on GPU textures. One per GL context. */
export class MfxRunner {
  private progs = new Map<string, WebGLProgram | null>();
  private locs = new Map<WebGLProgram, Map<string, WebGLUniformLocation | null>>();
  private vao: WebGLVertexArrayObject;
  constructor(readonly gl: WebGL2RenderingContext) {
    this.vao = gl.createVertexArray()!;
    gl.bindVertexArray(this.vao);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
  }

  private program(d: MfxDef): WebGLProgram | null {
    if (this.progs.has(d.type)) return this.progs.get(d.type)!;
    const gl = this.gl;
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        console.error(d.type, gl.getShaderInfoLog(s));
        return null;
      }
      return s;
    };
    const vs = sh(gl.VERTEX_SHADER, VS),
      fs = sh(gl.FRAGMENT_SHADER, fragmentFor(d));
    let p: WebGLProgram | null = null;
    if (vs && fs) {
      p = gl.createProgram()!;
      gl.attachShader(p, vs);
      gl.attachShader(p, fs);
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
        console.error(d.type, gl.getProgramInfoLog(p));
        p = null;
      }
    }
    this.progs.set(d.type, p);
    return p;
  }

  private u(p: WebGLProgram, n: string) {
    let m = this.locs.get(p);
    if (!m) this.locs.set(p, (m = new Map()));
    if (!m.has(n)) m.set(n, this.gl.getUniformLocation(p, n));
    return m.get(n)!;
  }

  /**
   * Applies the effects in order to `src`, a picture of a layer `size` pixels big. Returns the result (premultiplied,
   * rows bottom-up) and how many targets it took from `targets` (the caller gives them back after drawing).
   */
  private parts: ParticleGL | null = null;
  private partsBroken = false;
  private puppet: PuppetGL | null = null;
  private puppetBroken = false;

  run(targets: Targets, src: PassTex, size: [number, number], fx: { type: string; v: Record<string, number[]>; data?: Record<string, string>; sim?: SimIn }[], time: number): { out: PassTex; taken: number } {
    const gl = this.gl;
    let cur = src;
    let taken = 0;
    const prevFb = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    const vp = gl.getParameter(gl.VIEWPORT) as Int32Array;
    const scissor = gl.isEnabled(gl.SCISSOR_TEST);
    const blend = gl.isEnabled(gl.BLEND);
    for (const f of fx) {
      const d = mfxDef(f.type);
      if (d?.kind === "sim") {
        if (!f.sim || this.partsBroken) continue;
        try {
          this.parts ??= new ParticleGL(gl);
        } catch (err) {
          console.error("particles", err);
          this.partsBroken = true;
          continue;
        }
        const r = this.parts.run((w, h) => targets.takeSlot(w, h, false), cur, size, f.v, f.sim, time);
        taken += r.taken;
        cur = r.out;
        continue;
      }
      if (d?.kind === "mesh") {
        if (this.puppetBroken) continue;
        try {
          this.puppet ??= new PuppetGL(gl);
        } catch (err) {
          console.error("puppet", err);
          this.puppetBroken = true;
          continue;
        }
        const r = this.puppet.run((w, h) => targets.takeSlot(w, h, false), cur, size, f.v, f.data);
        taken += r.taken;
        cur = r.out;
        continue;
      }
      const prog = d && this.program(d);
      if (!d || !prog) continue;
      const s = targets.takeSlot(cur.w, cur.h, false);
      taken++;
      gl.bindFramebuffer(gl.FRAMEBUFFER, s.fb);
      gl.viewport(0, 0, cur.w, cur.h);
      gl.disable(gl.SCISSOR_TEST);
      gl.disable(gl.BLEND);
      gl.useProgram(prog);
      gl.bindVertexArray(this.vao);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, cur.tex);
      gl.uniform1i(this.u(prog, "u_src"), 0);
      gl.uniform1i(this.u(prog, "u_srcFlip"), cur.flip ? 1 : 0);
      gl.uniform1i(this.u(prog, "u_srcPremul"), cur.premul ? 1 : 0);
      const edge = d.type === "m.tile" && (f.v.mirror?.[0] ?? 0) > 0.5 ? 3 : (d.edge ?? 0);
      gl.uniform1i(this.u(prog, "u_edge"), edge);
      gl.uniform2f(this.u(prog, "u_size"), size[0], size[1]);
      gl.uniform1f(this.u(prog, "u_time"), time);
      for (const p of d.params) {
        const v = f.v[p.key] ?? p.def;
        const loc = this.u(prog, `u_${p.key}`);
        if (p.kind === "color") gl.uniform3f(loc, v[0] / 255, v[1] / 255, v[2] / 255);
        else if (v.length >= 3) gl.uniform3f(loc, v[0], v[1], v[2]);
        else if (v.length === 2) gl.uniform2f(loc, v[0], v[1]);
        else gl.uniform1f(loc, v[0] ?? 0);
      }
      const extra = d.prep?.(f.v, size);
      if (extra?.hinv) gl.uniformMatrix3fv(this.u(prog, "u_hinv"), false, extra.hinv);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      cur = { tex: s.tex, w: cur.w, h: cur.h, flip: false, premul: true };
    }
    gl.bindVertexArray(null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, prevFb);
    gl.viewport(vp[0], vp[1], vp[2], vp[3]);
    if (scissor) gl.enable(gl.SCISSOR_TEST);
    if (blend) gl.enable(gl.BLEND);
    return { out: cur, taken };
  }
}
