// Material nodes: a graph of texture, colour, vector and maths nodes feeding a material output (the principled
// surface: colour, metalness, roughness, normal, emission, alpha). The graph is compiled to GLSL. In the viewport
// and the fast render it runs live inside the physical material's shader (every number is a uniform, so dragging
// a value does not rebuild the shader); for path tracing it is baked into textures over the mesh's UVs (bake.ts).
import type { I18nKey } from "../i18n";
import { newId, type MatData } from "./model";

export type SockT = "float" | "color" | "vec";

export interface GNode {
  id: string;
  type: string;
  x: number;
  y: number;
  /** values of unlinked inputs and the node's settings */
  p: Record<string, number | string | number[] | RampStop[] | CurvePts>;
}
export interface GLink {
  a: string;
  out: string;
  b: string;
  in: string;
}
export interface NodeGraph {
  nodes: GNode[];
  links: GLink[];
}
export interface RampStop {
  t: number;
  c: number[];
}

export interface SockDef {
  id: string;
  label: I18nKey;
  t: SockT;
  def: number | number[];
  min?: number;
  max?: number;
  /** an unlinked vector input that means a coordinate (shown without a value) */
  coord?: "uv" | "gen" | "obj";
  /** shown without a value when unlinked (a normal input) */
  hidden?: boolean;
}
export interface ParamDef {
  id: string;
  label: I18nKey;
  /** pick: a choice whose options are made when shown (objects, collections); curve: RGB curves; file: a file path */
  kind: "enum" | "image" | "ramp" | "check" | "color" | "float" | "pick" | "curve" | "file" | "text";
  opts?: [string, I18nKey][];
  pick?: (n: GNode) => [string, string][];
  /** shown only while another setting has one of these values */
  when?: [string, string[]];
  ext?: string[];
  min?: number;
  max?: number;
  def: number | string | number[] | RampStop[] | CurvePts;
}
/** RGB curves: points (x, y in 0…1) of the combined curve and of each channel */
export interface CurvePts {
  c: number[][];
  r: number[][];
  g: number[][];
  b: number[][];
}
export interface NodeDef {
  type: string;
  cat: "input" | "texture" | "color" | "vector" | "convert" | "output";
  label: I18nKey;
  ins: SockDef[];
  outs: { id: string; label: I18nKey; t: SockT }[];
  params?: ParamDef[];
  /** GLSL: `i.x` is input x, `o.x` declares output x, `p.x` a setting (enum value or ramp) */
  glsl: (i: Record<string, string>, o: Record<string, string>, p: GNode["p"], u: (name: string) => string) => string;
  width?: number;
}

const F = (id: string, label: I18nKey, def: number, min?: number, max?: number): SockDef => ({ id, label, t: "float", def, min, max });
const C = (id: string, label: I18nKey, def: number[]): SockDef => ({ id, label, t: "color", def });
const V = (id: string, label: I18nKey, def: number[] = [0, 0, 0], coord?: SockDef["coord"]): SockDef => ({ id, label, t: "vec", def, coord });

export const MIX_MODES: [string, I18nKey][] = [
  ["mix", "m3.nd.mix"],
  ["add", "m3.nd.add"],
  ["multiply", "m3.nd.multiply"],
  ["subtract", "m3.nd.subtract"],
  ["screen", "m3.nd.screen"],
  ["overlay", "m3.nd.overlay"],
  ["darken", "m3.nd.darken"],
  ["lighten", "m3.nd.lighten"],
  ["difference", "m3.nd.difference"],
  ["divide", "m3.nd.divide"],
];
export const MATH_OPS: [string, I18nKey][] = [
  ["add", "m3.nd.add"],
  ["sub", "m3.nd.subtract"],
  ["mul", "m3.nd.multiply"],
  ["div", "m3.nd.divide"],
  ["pow", "m3.nd.power"],
  ["min", "m3.nd.minimum"],
  ["max", "m3.nd.maximum"],
  ["lt", "m3.nd.lessThan"],
  ["gt", "m3.nd.greaterThan"],
  ["abs", "m3.nd.absolute"],
  ["sqrt", "m3.nd.sqrt"],
  ["sin", "m3.nd.sine"],
  ["cos", "m3.nd.cosine"],
  ["floor", "m3.nd.floor"],
  ["fract", "m3.nd.fraction"],
  ["mod", "m3.nd.modulo"],
  ["snap", "m3.nd.snap"],
  ["smooth", "m3.nd.smoothstep"],
];
const VMATH_OPS: [string, I18nKey][] = [
  ["add", "m3.nd.add"],
  ["sub", "m3.nd.subtract"],
  ["mul", "m3.nd.multiply"],
  ["scale", "m3.nd.scaleOp"],
  ["cross", "m3.nd.cross"],
  ["dot", "m3.nd.dot"],
  ["norm", "m3.nd.normalize"],
  ["len", "m3.nd.length"],
  ["dist", "m3.nd.distance"],
];

export const mathExpr = (op: string, a: string, b: string) =>
  ({
    add: `${a} + ${b}`,
    sub: `${a} - ${b}`,
    mul: `${a} * ${b}`,
    div: `(abs(${b}) > 1e-8 ? ${a} / ${b} : 0.0)`,
    pow: `pow(abs(${a}), ${b})`,
    min: `min(${a}, ${b})`,
    max: `max(${a}, ${b})`,
    lt: `(${a} < ${b} ? 1.0 : 0.0)`,
    gt: `(${a} > ${b} ? 1.0 : 0.0)`,
    abs: `abs(${a})`,
    sqrt: `sqrt(max(${a}, 0.0))`,
    sin: `sin(${a})`,
    cos: `cos(${a})`,
    floor: `floor(${a})`,
    fract: `fract(${a})`,
    mod: `(abs(${b}) > 1e-8 ? mod(${a}, ${b}) : 0.0)`,
    snap: `(abs(${b}) > 1e-8 ? floor(${a} / ${b}) * ${b} : ${a})`,
    smooth: `smoothstep(0.0, 1.0, (${a} - 0.0) / max(${b}, 1e-6))`,
  })[op] ?? a;

export const mixExpr = (m: string, a: string, b: string) =>
  ({
    mix: b,
    add: `${a} + ${b}`,
    multiply: `${a} * ${b}`,
    subtract: `${a} - ${b}`,
    screen: `1.0 - (1.0 - ${a}) * (1.0 - ${b})`,
    overlay: `mix(2.0 * ${a} * ${b}, 1.0 - 2.0 * (1.0 - ${a}) * (1.0 - ${b}), step(0.5, ${a}))`,
    darken: `min(${a}, ${b})`,
    lighten: `max(${a}, ${b})`,
    difference: `abs(${a} - ${b})`,
    divide: `${a} / max(${b}, vec3(1e-5))`,
  })[m] ?? b;

export const NODES: NodeDef[] = [
  // ---- output
  {
    type: "output",
    cat: "output",
    label: "m3.nd.output",
    width: 200,
    ins: [
      C("color", "m3.nd.baseColor", [0.8, 0.8, 0.8]),
      F("metal", "m3.metallic", 0, 0, 1),
      F("rough", "m3.roughness", 0.5, 0, 1),
      { id: "normal", label: "m3.nd.normal", t: "vec", def: [0, 0, 0], hidden: true },
      C("emit", "m3.nd.emission", [1, 1, 1]),
      F("emitStr", "m3.nd.emissionStrength", 0, 0, 1000),
      F("alpha", "m3.opacity", 1, 0, 1),
    ],
    outs: [],
    params: [
      { id: "transmission", label: "m3.transmission", kind: "float", def: 0 },
      { id: "ior", label: "m3.ior", kind: "float", def: 1.45 },
      { id: "clearcoat", label: "m3.clearcoat", kind: "float", def: 0 },
      { id: "sheen", label: "m3.sheen", kind: "float", def: 0 },
    ],
    glsl: (i) => `nvColor = ${i.color}; nvMetal = ${i.metal}; nvRough = ${i.rough}; nvNormal = ${i.normal}; nvEmit = ${i.emit} * ${i.emitStr}; nvAlpha = ${i.alpha};`,
  },
  {
    // an AOV pass of the render under its name: the colour plus the value (whichever is joined; both 0 unset)
    type: "aov",
    cat: "output",
    label: "m3.nd.aov",
    ins: [C("c", "m3.color", [0, 0, 0]), F("v", "m3.nd.value", 0)],
    outs: [],
    params: [{ id: "name", label: "m3.nd.aovName", kind: "text", def: "aov" }],
    glsl: (i) => `nvAovC = ${i.c} + vec3(${i.v});`,
  },
  // ---- input
  {
    type: "coord",
    cat: "input",
    label: "m3.nd.coord",
    ins: [],
    outs: [
      { id: "gen", label: "m3.nd.generated", t: "vec" },
      { id: "uv", label: "m3.nd.uv", t: "vec" },
      { id: "obj", label: "m3.nd.object", t: "vec" },
      { id: "nrm", label: "m3.nd.normal", t: "vec" },
    ],
    glsl: (_i, o) => `vec3 ${o.gen} = nvG; vec3 ${o.uv} = vec3(nvUV, 0.0); vec3 ${o.obj} = nvP; vec3 ${o.nrm} = nvN;`,
  },
  { type: "value", cat: "input", label: "m3.nd.value", ins: [F("v", "m3.nd.value", 0.5)], outs: [{ id: "v", label: "m3.nd.value", t: "float" }], glsl: (i, o) => `float ${o.v} = ${i.v};` },
  { type: "rgb", cat: "input", label: "m3.nd.rgb", ins: [C("c", "m3.color", [0.8, 0.8, 0.8])], outs: [{ id: "c", label: "m3.color", t: "color" }], glsl: (i, o) => `vec3 ${o.c} = ${i.c};` },
  {
    type: "image",
    cat: "input",
    label: "m3.nd.image",
    width: 190,
    ins: [V("vec", "m3.nd.vector", [0, 0, 0], "uv")],
    outs: [
      { id: "c", label: "m3.color", t: "color" },
      { id: "a", label: "m3.nd.alpha", t: "float" },
    ],
    params: [
      { id: "src", label: "m3.nd.picture", kind: "image", def: "" },
      { id: "space", label: "m3.nd.colorSpace", kind: "enum", opts: [["srgb", "m3.nd.srgb"], ["data", "m3.nd.nonColor"]], def: "srgb" },
      { id: "ext", label: "m3.nd.extension", kind: "enum", opts: [["repeat", "m3.nd.repeat"], ["clip", "m3.nd.clip"]], def: "repeat" },
    ],
    glsl: (i, o, p, u) => {
      const uv = `${i.vec}.xy`;
      const clip = p.ext === "clip" ? ` * (all(greaterThanEqual(${uv}, vec2(0.0))) && all(lessThanEqual(${uv}, vec2(1.0))) ? 1.0 : 0.0)` : "";
      return `vec4 ${o.c}_t = texture2D(${u("tex")}, ${p.ext === "clip" ? uv : `fract(${uv})`})${clip}; vec3 ${o.c} = ${p.space === "srgb" ? `nvToLinear(${o.c}_t.rgb)` : `${o.c}_t.rgb`}; float ${o.a} = ${o.c}_t.a;`;
    },
  },
  // ---- textures
  {
    type: "noise",
    cat: "texture",
    label: "m3.nd.noise",
    ins: [V("vec", "m3.nd.vector", [0, 0, 0], "gen"), F("scale", "m3.scale", 5, 0, 1000), F("detail", "m3.nd.detail", 2, 0, 15), F("rough", "m3.roughness", 0.5, 0, 1), F("dist", "m3.nd.distortion", 0, 0, 100)],
    outs: [
      { id: "fac", label: "m3.nd.fac", t: "float" },
      { id: "c", label: "m3.color", t: "color" },
    ],
    glsl: (i, o) =>
      `vec3 ${o.fac}_p = ${i.vec} * ${i.scale}; ${o.fac}_p += ${i.dist} * vec3(nvNoise(${o.fac}_p + 17.1), nvNoise(${o.fac}_p - 5.3), nvNoise(${o.fac}_p + 3.7)); float ${o.fac} = nvFbm(${o.fac}_p, ${i.detail}, ${i.rough}); vec3 ${o.c} = vec3(${o.fac}, nvFbm(${o.fac}_p + vec3(31.4, 9.2, 4.7), ${i.detail}, ${i.rough}), nvFbm(${o.fac}_p + vec3(-12.8, 51.3, 7.9), ${i.detail}, ${i.rough}));`,
  },
  {
    type: "voronoi",
    cat: "texture",
    label: "m3.nd.voronoi",
    ins: [V("vec", "m3.nd.vector", [0, 0, 0], "gen"), F("scale", "m3.scale", 5, 0, 1000), F("rnd", "m3.nd.randomness", 1, 0, 1)],
    outs: [
      { id: "d", label: "m3.nd.distanceOut", t: "float" },
      { id: "c", label: "m3.color", t: "color" },
    ],
    params: [{ id: "feat", label: "m3.nd.feature", kind: "enum", opts: [["f1", "m3.nd.f1"], ["edge", "m3.nd.edge"]], def: "f1" }],
    glsl: (i, o, p) => `vec4 ${o.d}_v = nvVoronoi(${i.vec} * ${i.scale}, ${i.rnd}); float ${o.d} = ${p.feat === "edge" ? `${o.d}_v.y` : `${o.d}_v.x`}; vec3 ${o.c} = nvHash3(vec3(${o.d}_v.z)) ;`,
  },
  {
    type: "checker",
    cat: "texture",
    label: "m3.nd.checker",
    ins: [V("vec", "m3.nd.vector", [0, 0, 0], "gen"), C("c1", "m3.nd.color1", [0.8, 0.8, 0.8]), C("c2", "m3.nd.color2", [0.2, 0.2, 0.2]), F("scale", "m3.scale", 5, 0, 1000)],
    outs: [
      { id: "c", label: "m3.color", t: "color" },
      { id: "fac", label: "m3.nd.fac", t: "float" },
    ],
    glsl: (i, o) => `vec3 ${o.c}_q = floor(${i.vec} * ${i.scale} + 1e-4); float ${o.fac} = mod(${o.c}_q.x + ${o.c}_q.y + ${o.c}_q.z, 2.0); vec3 ${o.c} = mix(${i.c2}, ${i.c1}, ${o.fac});`,
  },
  {
    type: "gradient",
    cat: "texture",
    label: "m3.nd.gradient",
    ins: [V("vec", "m3.nd.vector", [0, 0, 0], "gen")],
    outs: [
      { id: "fac", label: "m3.nd.fac", t: "float" },
      { id: "c", label: "m3.color", t: "color" },
    ],
    params: [
      {
        id: "kind",
        label: "m3.type",
        kind: "enum",
        opts: [
          ["linear", "m3.nd.linear"],
          ["quad", "m3.nd.quadratic"],
          ["radial", "m3.nd.radial"],
          ["sphere", "m3.nd.spherical"],
        ],
        def: "linear",
      },
    ],
    glsl: (i, o, p) => {
      const v = i.vec;
      const e =
        p.kind === "quad" ? `pow(clamp(${v}.x, 0.0, 1.0), 2.0)` : p.kind === "radial" ? `atan(${v}.y - 0.5, ${v}.x - 0.5) / 6.2831853 + 0.5` : p.kind === "sphere" ? `max(0.0, 1.0 - length(${v} - 0.5) * 2.0)` : `clamp(${v}.x, 0.0, 1.0)`;
      return `float ${o.fac} = ${e}; vec3 ${o.c} = vec3(${o.fac});`;
    },
  },
  {
    type: "wave",
    cat: "texture",
    label: "m3.nd.wave",
    ins: [V("vec", "m3.nd.vector", [0, 0, 0], "gen"), F("scale", "m3.scale", 5, 0, 1000), F("dist", "m3.nd.distortion", 0, 0, 100), F("detail", "m3.nd.detail", 2, 0, 15)],
    outs: [
      { id: "fac", label: "m3.nd.fac", t: "float" },
      { id: "c", label: "m3.color", t: "color" },
    ],
    params: [{ id: "kind", label: "m3.type", kind: "enum", opts: [["bands", "m3.nd.bands"], ["rings", "m3.nd.rings"]], def: "bands" }],
    glsl: (i, o, p) => {
      const q = `${o.fac}_p`;
      return `vec3 ${q} = ${i.vec} * ${i.scale}; float ${o.fac}_n = ${p.kind === "rings" ? `length(${q}) * 6.2831853` : `(${q}.x + ${q}.y + ${q}.z) * 3.14159265`}; ${o.fac}_n += ${i.dist} * (nvFbm(${q}, ${i.detail}, 0.5) * 2.0 - 1.0); float ${o.fac} = 0.5 + 0.5 * sin(${o.fac}_n); vec3 ${o.c} = vec3(${o.fac});`;
    },
  },
  // ---- colour
  {
    type: "mix",
    cat: "color",
    label: "m3.nd.mixRgb",
    ins: [F("fac", "m3.nd.fac", 0.5, 0, 1), C("a", "m3.nd.colorA", [0.5, 0.5, 0.5]), C("b", "m3.nd.colorB", [0.5, 0.5, 0.5])],
    outs: [{ id: "c", label: "m3.color", t: "color" }],
    params: [
      { id: "mode", label: "m3.nd.blendMode", kind: "enum", opts: MIX_MODES, def: "mix" },
      { id: "clamp", label: "m3.nd.clamp", kind: "check", def: 0 },
    ],
    glsl: (i, o, p) => {
      const r = `mix(${i.a}, ${mixExpr(String(p.mode), i.a, i.b)}, clamp(${i.fac}, 0.0, 1.0))`;
      return `vec3 ${o.c} = ${p.clamp ? `clamp(${r}, 0.0, 1.0)` : r};`;
    },
  },
  {
    type: "ramp",
    cat: "color",
    label: "m3.nd.colorRamp",
    width: 200,
    ins: [F("fac", "m3.nd.fac", 0.5, 0, 1)],
    outs: [
      { id: "c", label: "m3.color", t: "color" },
      { id: "a", label: "m3.nd.alpha", t: "float" },
    ],
    params: [
      {
        id: "stops",
        label: "m3.nd.stops",
        kind: "ramp",
        def: [
          { t: 0, c: [0, 0, 0, 1] },
          { t: 1, c: [1, 1, 1, 1] },
        ],
      },
      { id: "interp", label: "m3.nd.interp", kind: "enum", opts: [["linear", "m3.nd.linear"], ["const", "m3.nd.constant"], ["ease", "m3.nd.ease"]], def: "linear" },
    ],
    glsl: (i, o, p, u) => {
      const stops = ((p.stops as RampStop[]) ?? []).slice().sort((a, b) => a.t - b.t);
      const n = Math.max(1, stops.length);
      const lines = [`float ${o.c}_f = clamp(${i.fac}, 0.0, 1.0); vec4 ${o.c}_r = ${u("c0")};`];
      for (let k = 1; k < n; k++) {
        const t0 = u(`t${k - 1}`),
          t1 = u(`t${k}`);
        const w =
          p.interp === "const" ? `step(${t1}, ${o.c}_f)` : p.interp === "ease" ? `smoothstep(${t0}, ${t1}, ${o.c}_f)` : `clamp((${o.c}_f - ${t0}) / max(${t1} - ${t0}, 1e-6), 0.0, 1.0)`;
        lines.push(`${o.c}_r = mix(${o.c}_r, ${u(`c${k}`)}, ${w});`);
      }
      lines.push(`vec3 ${o.c} = ${o.c}_r.rgb; float ${o.a} = ${o.c}_r.a;`);
      return lines.join(" ");
    },
  },
  {
    type: "hsv",
    cat: "color",
    label: "m3.nd.hsv",
    ins: [F("h", "m3.nd.hue", 0.5, 0, 1), F("s", "m3.nd.saturation", 1, 0, 2), F("v", "m3.nd.valueHsv", 1, 0, 2), F("fac", "m3.nd.fac", 1, 0, 1), C("c", "m3.color", [0.8, 0.8, 0.8])],
    outs: [{ id: "c", label: "m3.color", t: "color" }],
    glsl: (i, o) => `vec3 ${o.c}_h = nvRgb2Hsv(${i.c}); ${o.c}_h.x = fract(${o.c}_h.x + ${i.h} - 0.5); ${o.c}_h.y = clamp(${o.c}_h.y * ${i.s}, 0.0, 1.0); ${o.c}_h.z *= ${i.v}; vec3 ${o.c} = mix(${i.c}, nvHsv2Rgb(${o.c}_h), ${i.fac});`,
  },
  {
    type: "invert",
    cat: "color",
    label: "m3.nd.invert",
    ins: [F("fac", "m3.nd.fac", 1, 0, 1), C("c", "m3.color", [0, 0, 0])],
    outs: [{ id: "c", label: "m3.color", t: "color" }],
    glsl: (i, o) => `vec3 ${o.c} = mix(${i.c}, 1.0 - ${i.c}, ${i.fac});`,
  },
  {
    type: "bc",
    cat: "color",
    label: "m3.nd.brightContrast",
    ins: [C("c", "m3.color", [0.8, 0.8, 0.8]), F("b", "m3.nd.bright", 0, -100, 100), F("k", "m3.nd.contrast", 0, -100, 100)],
    outs: [{ id: "c", label: "m3.color", t: "color" }],
    glsl: (i, o) => `vec3 ${o.c} = max((1.0 + ${i.k}) * ${i.c} + (${i.b} - ${i.k} * 0.5), vec3(0.0));`,
  },
  {
    type: "gamma",
    cat: "color",
    label: "m3.nd.gamma",
    ins: [C("c", "m3.color", [0.8, 0.8, 0.8]), F("g", "m3.nd.gamma", 1, 0.001, 10)],
    outs: [{ id: "c", label: "m3.color", t: "color" }],
    glsl: (i, o) => `vec3 ${o.c} = pow(max(${i.c}, vec3(0.0)), vec3(${i.g}));`,
  },
  // ---- vector
  {
    type: "mapping",
    cat: "vector",
    label: "m3.nd.mapping",
    width: 190,
    ins: [V("vec", "m3.nd.vector", [0, 0, 0], "gen"), V("loc", "m3.location"), V("rot", "m3.rotation"), V("scl", "m3.scale", [1, 1, 1])],
    outs: [{ id: "v", label: "m3.nd.vector", t: "vec" }],
    glsl: (i, o) => `vec3 ${o.v} = nvRotate(${i.vec} * ${i.scl}, ${i.rot}) + ${i.loc};`,
  },
  {
    type: "bump",
    cat: "vector",
    label: "m3.nd.bump",
    ins: [F("str", "m3.strength", 1, 0, 1), F("dist", "m3.nd.distance", 0.1, 0, 1000), F("h", "m3.nd.height", 0), { id: "n", label: "m3.nd.normal", t: "vec", def: [0, 0, 0], hidden: true }],
    outs: [{ id: "n", label: "m3.nd.normal", t: "vec" }],
    glsl: (i, o) => `vec3 ${o.n} = nvBump(${i.h} * ${i.dist}, ${i.str}, nvIsSet(${i.n}) ? ${i.n} : nvNrm, nvPos);`,
  },
  {
    type: "normalmap",
    cat: "vector",
    label: "m3.nd.normalMap",
    ins: [F("str", "m3.strength", 1, 0, 10), C("c", "m3.color", [0.5, 0.5, 1])],
    outs: [{ id: "n", label: "m3.nd.normal", t: "vec" }],
    glsl: (i, o) => `vec3 ${o.n} = nvNormalMap(${i.c}, ${i.str}, nvNrm, nvPos, nvUV);`,
  },
  {
    type: "vmath",
    cat: "vector",
    label: "m3.nd.vectorMath",
    ins: [V("a", "m3.nd.vectorA"), V("b", "m3.nd.vectorB"), F("s", "m3.scale", 1)],
    outs: [
      { id: "v", label: "m3.nd.vector", t: "vec" },
      { id: "f", label: "m3.nd.value", t: "float" },
    ],
    params: [{ id: "op", label: "m3.nd.operation", kind: "enum", opts: VMATH_OPS, def: "add" }],
    glsl: (i, o, p) => {
      const a = i.a,
        b = i.b;
      const v =
        { add: `${a} + ${b}`, sub: `${a} - ${b}`, mul: `${a} * ${b}`, scale: `${a} * ${i.s}`, cross: `cross(${a}, ${b})`, norm: `normalize(${a} + vec3(1e-12))` }[String(p.op)] ?? a;
      const f = { dot: `dot(${a}, ${b})`, len: `length(${a})`, dist: `distance(${a}, ${b})` }[String(p.op)] ?? `length(${v})`;
      return `vec3 ${o.v} = ${v}; float ${o.f} = ${f};`;
    },
  },
  // ---- converters
  {
    type: "math",
    cat: "convert",
    label: "m3.nd.math",
    ins: [F("a", "m3.nd.valueA", 0.5), F("b", "m3.nd.valueB", 0.5)],
    outs: [{ id: "v", label: "m3.nd.value", t: "float" }],
    params: [
      { id: "op", label: "m3.nd.operation", kind: "enum", opts: MATH_OPS, def: "add" },
      { id: "clamp", label: "m3.nd.clamp", kind: "check", def: 0 },
    ],
    glsl: (i, o, p) => `float ${o.v} = ${p.clamp ? `clamp(${mathExpr(String(p.op), i.a, i.b)}, 0.0, 1.0)` : mathExpr(String(p.op), i.a, i.b)};`,
  },
  {
    type: "maprange",
    cat: "convert",
    label: "m3.nd.mapRange",
    ins: [F("v", "m3.nd.value", 0.5), F("a0", "m3.nd.fromMin", 0), F("a1", "m3.nd.fromMax", 1), F("b0", "m3.nd.toMin", 0), F("b1", "m3.nd.toMax", 1)],
    outs: [{ id: "v", label: "m3.nd.value", t: "float" }],
    params: [{ id: "clamp", label: "m3.nd.clamp", kind: "check", def: 1 }],
    glsl: (i, o, p) => {
      const r = `${i.b0} + (${i.v} - ${i.a0}) / max(abs(${i.a1} - ${i.a0}), 1e-8) * sign(${i.a1} - ${i.a0} + 1e-12) * (${i.b1} - ${i.b0})`;
      return `float ${o.v} = ${p.clamp ? `clamp(${r}, min(${i.b0}, ${i.b1}), max(${i.b0}, ${i.b1}))` : r};`;
    },
  },
  {
    type: "sepxyz",
    cat: "convert",
    label: "m3.nd.separate",
    ins: [V("v", "m3.nd.vector")],
    outs: [
      { id: "x", label: "m3.nd.x", t: "float" },
      { id: "y", label: "m3.nd.y", t: "float" },
      { id: "z", label: "m3.nd.z", t: "float" },
    ],
    glsl: (i, o) => `float ${o.x} = ${i.v}.x; float ${o.y} = ${i.v}.y; float ${o.z} = ${i.v}.z;`,
  },
  {
    type: "combxyz",
    cat: "convert",
    label: "m3.nd.combine",
    ins: [F("x", "m3.nd.x", 0), F("y", "m3.nd.y", 0), F("z", "m3.nd.z", 0)],
    outs: [{ id: "v", label: "m3.nd.vector", t: "vec" }],
    glsl: (i, o) => `vec3 ${o.v} = vec3(${i.x}, ${i.y}, ${i.z});`,
  },
  {
    type: "bw",
    cat: "convert",
    label: "m3.nd.rgbToBw",
    ins: [C("c", "m3.color", [0.5, 0.5, 0.5])],
    outs: [{ id: "v", label: "m3.nd.value", t: "float" }],
    glsl: (i, o) => `float ${o.v} = nvLum(${i.c});`,
  },
  {
    // the light on the surface as a value (cel shading: through a constant colour ramp into the emission)
    type: "shaderRGB",
    cat: "convert",
    label: "m3.nd.shaderRgb",
    width: 170,
    ins: [C("c", "m3.nd.baseColor", [0.8, 0.8, 0.8]), { id: "n", label: "m3.nd.normal", t: "vec", def: [0, 0, 0], hidden: true }],
    outs: [
      { id: "c", label: "m3.color", t: "color" },
      { id: "l", label: "m3.nd.light", t: "float" },
    ],
    glsl: (i, o) => `vec3 ${o.l}_e = nvShadeLight(nvIsSet(${i.n}) ? normalize(${i.n}) : nvNrm) * 0.3183099; vec3 ${o.c} = ${i.c} * ${o.l}_e; float ${o.l} = nvLum(${o.l}_e);`,
  },
  {
    type: "clamp",
    cat: "convert",
    label: "m3.nd.clamp",
    ins: [F("v", "m3.nd.value", 1), F("lo", "m3.nd.min", 0), F("hi", "m3.nd.max", 1)],
    outs: [{ id: "v", label: "m3.nd.value", t: "float" }],
    glsl: (i, o) => `float ${o.v} = clamp(${i.v}, ${i.lo}, ${i.hi});`,
  },
];

/** A curve through points (x and y 0…1, x rising): smooth (monotone cubic), flat past the ends. */
export function curveAt(pts: number[][], x: number): number {
  const p = pts.slice().sort((a, b) => a[0] - b[0]);
  if (!p.length) return x;
  if (x <= p[0][0]) return p[0][1];
  if (x >= p[p.length - 1][0]) return p[p.length - 1][1];
  let i = 0;
  while (i < p.length - 2 && x > p[i + 1][0]) i++;
  const n = p.length;
  const d = (k: number) => (p[k + 1][1] - p[k][1]) / Math.max(1e-6, p[k + 1][0] - p[k][0]);
  // tangents (Fritsch-Carlson: no overshoot)
  const tan = (k: number) => {
    if (k === 0) return d(0);
    if (k === n - 1) return d(n - 2);
    const a = d(k - 1),
      b = d(k);
    return a * b <= 0 ? 0 : (2 * a * b) / (a + b);
  };
  const x0 = p[i][0],
    x1 = p[i + 1][0],
    hgt = x1 - x0,
    s = (x - x0) / Math.max(1e-6, hgt);
  const h00 = 2 * s ** 3 - 3 * s ** 2 + 1,
    h10 = s ** 3 - 2 * s ** 2 + s,
    h01 = -2 * s ** 3 + 3 * s ** 2,
    h11 = s ** 3 - s ** 2;
  return h00 * p[i][1] + h10 * hgt * tan(i) + h01 * p[i + 1][1] + h11 * hgt * tan(i + 1);
}

export const NODE_DEF = new Map(NODES.map((d) => [d.type, d]));

// ------------------------------------------------------------ making graphs

export function newNode(type: string, x: number, y: number): GNode {
  const d = NODE_DEF.get(type)!;
  const p: GNode["p"] = {};
  for (const s of d.ins) p[s.id] = Array.isArray(s.def) ? s.def.slice() : s.def;
  for (const q of d.params ?? []) p[q.id] = Array.isArray(q.def) ? structuredClone(q.def) : q.def;
  return { id: newId(), type, x, y, p };
}

const srgbToLin = (c: number) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
export const hexToLin = (s: string) => {
  const n = parseInt(s.replace("#", "").padEnd(6, "0").slice(0, 6), 16);
  return [srgbToLin(((n >> 16) & 255) / 255), srgbToLin(((n >> 8) & 255) / 255), srgbToLin((n & 255) / 255)];
};
const linToSrgb = (c: number) => (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);
export const linToHex = (v: number[]) => "#" + v.slice(0, 3).map((x) => Math.round(Math.max(0, Math.min(1, linToSrgb(x))) * 255).toString(16).padStart(2, "0")).join("");

/** A starting graph: the material's own values on an output node (with its picture, if any, on an image node). */
export function graphFromMat(md: MatData): NodeGraph {
  const out = newNode("output", 360, 40);
  out.p.color = hexToLin(md.color);
  out.p.metal = md.metal;
  out.p.rough = md.rough;
  out.p.emit = hexToLin(md.emissive);
  out.p.emitStr = md.emit;
  out.p.alpha = md.opacity;
  out.p.transmission = md.transmission;
  out.p.ior = md.ior;
  out.p.clearcoat = md.clearcoat;
  out.p.sheen = md.sheen;
  const g: NodeGraph = { nodes: [out], links: [] };
  if (md.map) {
    const img = newNode("image", 60, 40);
    img.p.src = md.map;
    g.nodes.push(img);
    g.links.push({ a: img.id, out: "c", b: out.id, in: "color" });
  }
  return g;
}

// ------------------------------------------------------------ compiling

export interface Compiled {
  /** changes only when the shader's code must change */
  key: string;
  decl: string;
  body: string;
  /** uniform name → how to read its value from the graph */
  uniforms: { name: string; node: string; get: (n: GNode) => number | number[] | string; kind: "f" | "v3" | "v4" | "tex"; linear?: boolean }[];
  /** which outputs the graph drives (the material's own values are used for the rest) */
  drives: { color: boolean; metal: boolean; rough: boolean; normal: boolean; emit: boolean; alpha: boolean };
  /** a Shader → RGB node reads the light (the shader needs the light loop, the bake the scene's lights) */
  shade: boolean;
}

const conv = (expr: string, from: SockT, to: SockT) => {
  if (from === to) return expr;
  if (from === "float") return `vec3(${expr})`;
  if (to === "float") return from === "color" ? `nvLum(${expr})` : `((${expr}).x + (${expr}).y + (${expr}).z) / 3.0`;
  return expr; // colour ↔ vector
};
const glType = (t: SockT) => (t === "float" ? "float" : "vec3");

/** The names of the graph's AOV outputs. */
export const graphAovs = (g: NodeGraph | undefined) => [...new Set((g?.nodes ?? []).filter((n) => n.type === "aov").map((n) => String(n.p.name ?? "").trim()).filter(Boolean))];

/**
 * Compiles the graph (null when it has no output node). With `aov`: also the AOV output of that name (into `nvAovC`;
 * null when there is none), after the surface, so the surface's nodes keep their numbers (and their uniforms' names).
 */
export function compileGraph(g: NodeGraph, aov?: string): Compiled | null {
  const out = g.nodes.find((n) => n.type === "output");
  const aovNode = aov === undefined ? undefined : g.nodes.find((n) => n.type === "aov" && String(n.p.name ?? "").trim() === aov);
  if (aov !== undefined && !aovNode) return null;
  if (!out && !aovNode) return null;
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const linkTo = new Map(g.links.map((l) => [`${l.b}:${l.in}`, l]));
  const order: GNode[] = [];
  const state = new Map<string, number>();
  const visit = (n: GNode) => {
    const st = state.get(n.id);
    if (st === 2) return;
    if (st === 1) return; // a loop: that link is ignored
    state.set(n.id, 1);
    const d = NODE_DEF.get(n.type);
    for (const s of d?.ins ?? []) {
      const l = linkTo.get(`${n.id}:${s.id}`);
      const src = l && byId.get(l.a);
      if (src && state.get(src.id) !== 1) visit(src);
    }
    state.set(n.id, 2);
    order.push(n);
  };
  if (out) visit(out);
  if (aovNode) visit(aovNode);
  const idx = new Map(order.map((n, i) => [n.id, i]));
  const uniforms: Compiled["uniforms"] = [];
  const decl: string[] = [];
  const body: string[] = [];
  const keyParts: string[] = [];
  for (const n of order) {
    const d = NODE_DEF.get(n.type);
    if (!d) continue;
    const k = idx.get(n.id)!;
    const ins: Record<string, string> = {};
    const linked: string[] = [];
    for (const s of d.ins) {
      const l = linkTo.get(`${n.id}:${s.id}`);
      const src = l && byId.get(l.a);
      const sd = src && NODE_DEF.get(src.type);
      const so = sd?.outs.find((x) => x.id === l!.out);
      if (src && so && idx.has(src.id) && idx.get(src.id)! < k) {
        ins[s.id] = conv(`n${idx.get(src.id)}_${so.id}`, so.t, s.t);
        linked.push(`${s.id}<${idx.get(src.id)}.${so.id}`);
      } else if (s.coord) ins[s.id] = s.coord === "uv" ? "vec3(nvUV, 0.0)" : s.coord === "obj" ? "nvP" : "nvG";
      else if (s.hidden) ins[s.id] = "vec3(0.0)";
      else {
        const name = `u${k}_${s.id}`;
        uniforms.push({ name, node: n.id, kind: s.t === "float" ? "f" : "v3", get: (x) => x.p[s.id] as number | number[] });
        decl.push(`uniform ${glType(s.t)} ${name};`);
        ins[s.id] = name;
      }
    }
    const outs: Record<string, string> = {};
    for (const o of d.outs) outs[o.id] = `n${k}_${o.id}`;
    const u = (name: string) => `u${k}_${name}`;
    // settings that change the code are part of the key; ramps and pictures become uniforms
    const pk: string[] = [];
    for (const q of d.params ?? []) {
      if (q.kind === "enum" || q.kind === "check") pk.push(`${q.id}=${n.p[q.id]}`);
      if (q.kind === "ramp") {
        const stops = ((n.p[q.id] as RampStop[]) ?? []).slice().sort((a, b) => a.t - b.t);
        pk.push(`${q.id}#${stops.length}`);
        stops.forEach((_, j) => {
          decl.push(`uniform vec4 ${u(`c${j}`)};`, `uniform float ${u(`t${j}`)};`);
          uniforms.push({ name: u(`c${j}`), node: n.id, kind: "v4", get: (x) => ((x.p[q.id] as RampStop[]).slice().sort((a, b) => a.t - b.t)[j]?.c ?? [0, 0, 0, 1]) });
          uniforms.push({ name: u(`t${j}`), node: n.id, kind: "f", get: (x) => ((x.p[q.id] as RampStop[]).slice().sort((a, b) => a.t - b.t)[j]?.t ?? 0) });
        });
      }
      if (q.kind === "image") {
        decl.push(`uniform sampler2D ${u("tex")};`);
        uniforms.push({ name: u("tex"), node: n.id, kind: "tex", get: (x) => String(x.p[q.id] ?? ""), linear: n.p.space === "data" });
      }
    }
    keyParts.push(`${k}:${n.type}[${linked.join(",")}](${pk.join(",")})`);
    body.push(d.glsl(ins, outs, n.p, u));
  }
  const drv = (id: string) => !!out && linkTo.has(`${out.id}:${id}`);
  const drives = { color: true, metal: true, rough: true, normal: drv("normal"), emit: true, alpha: true };
  const shade = order.some((n) => n.type === "shaderRGB");
  const key = `nv|${keyParts.join("|")}|${Object.values(drives).map(Number).join("")}${shade ? "|shade" : ""}${aovNode ? "|aov" : ""}`;
  return { key, decl: decl.join("\n"), body: body.join("\n"), uniforms, drives, shade };
}

// ------------------------------------------------------------ the GLSL library

export const NV_LIB = /* glsl */ `
vec3 nvToLinear(vec3 c) { return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c)); }
float nvLum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
bool nvIsSet(vec3 v) { return dot(v, v) > 1e-12; }
vec3 nvHash3(vec3 p) {
  p = vec3(dot(p, vec3(127.1, 311.7, 74.7)), dot(p, vec3(269.5, 183.3, 246.1)), dot(p, vec3(113.5, 271.9, 124.6)));
  return fract(sin(p) * 43758.5453123);
}
float nvNoise(vec3 p) {
  vec3 i = floor(p), f = fract(p);
  vec3 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float n = 0.0;
  float r[8];
  for (int k = 0; k < 8; k++) {
    vec3 o = vec3(float(k & 1), float((k >> 1) & 1), float((k >> 2) & 1));
    vec3 g = nvHash3(i + o) * 2.0 - 1.0;
    r[k] = dot(normalize(g + 1e-6), f - o);
  }
  float x0 = mix(r[0], r[1], u.x), x1 = mix(r[2], r[3], u.x), x2 = mix(r[4], r[5], u.x), x3 = mix(r[6], r[7], u.x);
  return mix(mix(x0, x1, u.y), mix(x2, x3, u.y), u.z) * 1.6;
}
float nvFbm(vec3 p, float detail, float rough) {
  float sum = 0.0, amp = 1.0, norm = 0.0;
  float oct = clamp(detail, 0.0, 15.0);
  for (int k = 0; k < 16; k++) {
    if (float(k) > oct) break;
    float w = min(1.0, oct - float(k) + 1.0);
    sum += nvNoise(p) * amp * w;
    norm += amp * w;
    amp *= clamp(rough, 0.0, 1.0);
    p *= 2.0;
  }
  return clamp(0.5 + 0.5 * sum / max(norm, 1e-6), 0.0, 1.0);
}
vec4 nvVoronoi(vec3 p, float rnd) {
  vec3 i = floor(p), f = fract(p);
  float d1 = 1e9, d2 = 1e9;
  vec3 best = vec3(0.0);
  for (int z = -1; z <= 1; z++) for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec3 o = vec3(float(x), float(y), float(z));
    vec3 c = o + nvHash3(i + o) * clamp(rnd, 0.0, 1.0);
    float d = length(c - f);
    if (d < d1) { d2 = d1; d1 = d; best = i + o; } else if (d < d2) d2 = d;
  }
  return vec4(d1, d2 - d1, dot(best, vec3(1.0, 57.0, 113.0)), 0.0);
}
vec3 nvRgb2Hsv(vec3 c) {
  vec4 K = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
  vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g));
  vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));
  float d = q.x - min(q.w, q.y);
  return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + 1e-10)), d / (q.x + 1e-10), q.x);
}
vec3 nvHsv2Rgb(vec3 c) {
  vec3 p = abs(fract(c.xxx + vec3(1.0, 2.0 / 3.0, 1.0 / 3.0)) * 6.0 - 3.0);
  return c.z * mix(vec3(1.0), clamp(p - 1.0, 0.0, 1.0), c.y);
}
vec3 nvRotate(vec3 v, vec3 r) {
  vec3 a = radians(r);
  float cx = cos(a.x), sx = sin(a.x), cy = cos(a.y), sy = sin(a.y), cz = cos(a.z), sz = sin(a.z);
  v = vec3(v.x, cx * v.y - sx * v.z, sx * v.y + cx * v.z);
  v = vec3(cy * v.x + sy * v.z, v.y, -sy * v.x + cy * v.z);
  return vec3(cz * v.x - sz * v.y, sz * v.x + cz * v.y, v.z);
}
// bump from a height that varies over the surface (screen-space derivatives; in the bake they run over the UVs)
vec3 nvBump(float h, float strength, vec3 N, vec3 pos) {
  vec3 dpdx = dFdx(pos), dpdy = dFdy(pos);
  float dhdx = dFdx(h), dhdy = dFdy(h);
  vec3 r1 = cross(dpdy, N), r2 = cross(N, dpdx);
  float det = dot(dpdx, r1);
  vec3 grad = sign(det) * (dhdx * r1 + dhdy * r2);
  return normalize(mix(N, normalize(abs(det) * N - grad), clamp(strength, 0.0, 1.0)));
}
mat3 nvFrame(vec3 N, vec3 p, vec2 uv) {
  vec3 dp1 = dFdx(p), dp2 = dFdy(p);
  vec2 duv1 = dFdx(uv), duv2 = dFdy(uv);
  vec3 dp2perp = cross(dp2, N), dp1perp = cross(N, dp1);
  vec3 T = dp2perp * duv1.x + dp1perp * duv2.x;
  vec3 B = dp2perp * duv1.y + dp1perp * duv2.y;
  float inv = inversesqrt(max(max(dot(T, T), dot(B, B)), 1e-20));
  return mat3(T * inv, B * inv, N);
}
vec3 nvNormalMap(vec3 c, float strength, vec3 N, vec3 p, vec2 uv) {
  vec3 t = c * 2.0 - 1.0;
  t.xy *= strength;
  return normalize(nvFrame(N, p, uv) * t);
}
`;

/** The code that evaluates the graph (inside main: nvP, nvN, nvG, nvUV, nvPos and nvNrm must be set). */
export function graphCode(c: Compiled): string {
  return `vec3 nvColor = vec3(0.8); float nvMetal = 0.0; float nvRough = 0.5; vec3 nvNormal = vec3(0.0); vec3 nvEmit = vec3(0.0); float nvAlpha = 1.0; vec3 nvAovC = vec3(0.0);
{
${c.body}
}
if (!nvIsSet(nvNormal)) nvNormal = nvNrm;`;
}
