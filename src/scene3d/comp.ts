// The compositor: a node graph run over the finished render (on the graphics card, a picture per node). Its inputs are
// the render and its passes (depth in metres, normals, albedo, ambient occlusion, emission, object masks), the video
// plate and pictures; nodes grade colour (lift/gamma/gain, curves, LUTs, hue), add glare and bloom, blur by depth like
// a lens, key a green screen, lay pictures over each other and add a vignette, colour fringes and film grain. The
// Composite node is the final picture (it goes to files and the timeline); the Viewer node is what the panel shows.
// Colours are display colours (as the render looks), unless the compositor is set to linear light: then the render
// comes in before its tone mapping (light brighter than white kept), the pictures are decoded to linear, and the tone
// mapping and display encoding are done once, on the result.
import * as THREE from "three";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import { api } from "../backend";
import type { I18nKey } from "../i18n";
import { srcUrl } from "./build";
import { collMembers } from "./collections";
import { matteMembers } from "./crypto";
import { newId, type Scene3 } from "./model";
import { curveAt, MATH_OPS, mathExpr, MIX_MODES, mixExpr, type CurvePts, type GNode, type NodeGraph, type ParamDef, type RampStop, type SockDef, type SockT } from "./nodes";

/** What the compositor works on: the render of one frame and its passes (rows bottom first, as the GPU has them). */
export interface CompInputs {
  w: number;
  h: number;
  frame: number;
  image: HTMLCanvasElement;
  /** metres from the camera along its view; FAR where nothing is */
  depth?: Float32Array;
  normal?: HTMLCanvasElement;
  albedo?: HTMLCanvasElement;
  ao?: HTMLCanvasElement;
  emission?: HTMLCanvasElement;
  /** object index + 1 per pixel (0: nothing), at `ss` times the size (for soft mask edges) */
  ids?: { data: Uint16Array; ss: number; objs: string[] };
  /** the video plate at this frame, at the render size */
  plate?: HTMLCanvasElement | null;
  cam?: { fov: number; fstop: number; focus: number };
  /** the picture with only a light group's lights on, by group */
  groups?: Record<string, HTMLCanvasElement>;
  /** AOV passes by name */
  aovs?: Record<string, HTMLCanvasElement>;
  /** linear light: the pictures are decoded; `hdr` is the render before tone mapping (RGBA, rows bottom first) */
  linear?: boolean;
  hdr?: Float32Array;
  tone?: "agx" | "aces" | "neutral" | "none";
  exposure?: number;
}
export const FAR = 1e5;
/** What the compositor needs rendered besides the picture ("lg:<name>": a light group). */
export type CompNeed = "depth" | "normal" | "albedo" | "ao" | "emission" | "ids" | "plate" | `lg:${string}` | `aov:${string}`;

interface Val {
  tex: THREE.Texture | null;
  /** the value where there is no picture (vec4) */
  v: number[];
}
const K = (v: number[]): Val => ({ tex: null, v });

export interface CompDef {
  type: string;
  cat: "input" | "color" | "filter" | "matte" | "convert" | "output";
  label: I18nKey;
  ins: SockDef[];
  outs: { id: string; label: I18nKey; t: SockT }[];
  params?: ParamDef[];
  width?: number;
  run(c: Ctx, i: Record<string, Val>, p: GNode["p"], n: GNode): Record<string, Val>;
}

// ------------------------------------------------------------ running shaders

const VERT = /* glsl */ `varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;
const HEAD = /* glsl */ `precision highp float;
precision highp sampler3D;
varying vec2 vUv;
uniform vec2 uRes;
float lum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
vec3 rgb2hsv(vec3 c) {
  vec4 K = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
  vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g));
  vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));
  float d = q.x - min(q.w, q.y);
  return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + 1e-10)), d / (q.x + 1e-10), q.x);
}
vec3 hsv2rgb(vec3 c) {
  vec3 p = abs(fract(c.xxx + vec3(1.0, 2.0 / 3.0, 1.0 / 3.0)) * 6.0 - 3.0);
  return c.z * mix(vec3(1.0), clamp(p - 1.0, 0.0, 1.0), c.y);
}
float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
`;

let dummy: THREE.DataTexture | null = null;
const blank = () => {
  if (!dummy) {
    dummy = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
    dummy.needsUpdate = true;
  }
  return dummy;
};

const glslType = (v: unknown) =>
  typeof v === "number" || typeof v === "boolean"
    ? "float"
    : v instanceof THREE.Data3DTexture
      ? "sampler3D"
      : v instanceof THREE.Texture
        ? "sampler2D"
        : v instanceof THREE.Vector2
          ? "vec2"
          : Array.isArray(v)
            ? ["", "float", "vec2", "vec3", "vec4"][v.length] || `float[${v.length}]`
            : "float";

/** A run of the graph: the pictures it made (freed when it is done) and the shaders (kept). */
export class Ctx {
  private quad = new FullScreenQuad();
  private rts: THREE.WebGLRenderTarget[] = [];
  private owned: THREE.Texture[] = [];
  /** pictures and LUTs read before the run */
  files = new Map<string, HTMLImageElement | THREE.Data3DTexture | null>();
  constructor(
    readonly gl: THREE.WebGLRenderer,
    readonly w: number,
    readonly h: number,
    readonly inp: CompInputs,
    readonly s: Scene3,
  ) {}

  private static mats = new Map<string, THREE.ShaderMaterial>();

  target(w = this.w, h = this.h): THREE.WebGLRenderTarget {
    const rt = new THREE.WebGLRenderTarget(Math.max(1, Math.round(w)), Math.max(1, Math.round(h)), { type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false });
    this.rts.push(rt);
    return rt;
  }
  own<T extends THREE.Texture>(t: T): T {
    this.owned.push(t);
    return t;
  }
  /** A picture as a texture (`color`: a colour picture, decoded to linear light when the compositor is linear). */
  canvasTex(c: HTMLCanvasElement, color = false): THREE.Texture {
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = color && this.inp.linear ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.generateMipmaps = false;
    t.minFilter = THREE.LinearFilter;
    return this.own(t);
  }
  dataTex(d: Float32Array<ArrayBuffer> | Uint8Array<ArrayBuffer>, w: number, h: number): THREE.DataTexture {
    const t = new THREE.DataTexture(d, w, h, THREE.RGBAFormat, d instanceof Float32Array ? THREE.FloatType : THREE.UnsignedByteType);
    // float pictures are not filtered on every card
    t.minFilter = t.magFilter = d instanceof Float32Array ? THREE.NearestFilter : THREE.LinearFilter;
    t.needsUpdate = true;
    return this.own(t);
  }

  /**
   * Runs a program over a picture of `size` (the render's by default): each input X is read with `X_(uv)` (its
   * picture, or its value where it has none), `uni` are more uniforms (declared from their values), `o` is the result.
   */
  run(body: string, ins: Record<string, Val>, uni: Record<string, unknown> = {}, size?: [number, number], decl = ""): Val {
    const names = Object.keys(ins);
    const unames = Object.keys(uni);
    const key = `${names.join(",")}|${unames.map((u) => u + ":" + glslType(uni[u])).join(",")}|${decl}|${body}`;
    let mat = Ctx.mats.get(key);
    if (!mat) {
      const frag =
        HEAD +
        names.map((x) => `uniform sampler2D t_${x}; uniform float h_${x}; uniform vec4 k_${x};\nvec4 ${x}_(vec2 uv) { return h_${x} > 0.5 ? texture2D(t_${x}, uv) : k_${x}; }\n`).join("") +
        unames.map((u) => `uniform ${glslType(uni[u])} ${u};\n`).join("") +
        decl +
        `\nvoid main() { vec2 uv = vUv; vec4 o = vec4(0.0, 0.0, 0.0, 1.0);\n${body}\n gl_FragColor = o; }`;
      const uniforms: Record<string, THREE.IUniform> = { uRes: { value: new THREE.Vector2() } };
      for (const x of names) (uniforms[`t_${x}`] = { value: null }), (uniforms[`h_${x}`] = { value: 0 }), (uniforms[`k_${x}`] = { value: new THREE.Vector4() });
      for (const u of unames) uniforms[u] = { value: null };
      mat = new THREE.ShaderMaterial({ vertexShader: VERT, fragmentShader: frag, uniforms, depthTest: false, depthWrite: false, toneMapped: false });
      Ctx.mats.set(key, mat);
    }
    const [w, h] = size ?? [this.w, this.h];
    const rt = this.target(w, h);
    const U = mat.uniforms;
    (U.uRes.value as THREE.Vector2).set(rt.width, rt.height);
    for (const x of names) {
      const v = ins[x];
      U[`t_${x}`].value = v.tex ?? blank();
      U[`h_${x}`].value = v.tex ? 1 : 0;
      (U[`k_${x}`].value as THREE.Vector4).fromArray(v.v);
    }
    for (const u of unames) U[u].value = typeof uni[u] === "boolean" ? (uni[u] ? 1 : 0) : uni[u];
    this.quad.material = mat;
    this.gl.setRenderTarget(rt);
    this.quad.render(this.gl);
    this.gl.setRenderTarget(null);
    return { tex: rt.texture, v: [0, 0, 0, 1] };
  }

  /** Gaussian blur, `rx`/`ry` pixels (3 sigma): made smaller first for big radii, then blurred, then made full size. */
  blur(src: Val, rx: number, ry = rx): Val {
    if (!src.tex || (rx < 0.5 && ry < 0.5)) return src;
    const r = Math.max(rx, ry);
    let k = 1;
    let cur = src;
    // halving: each step averages 2×2
    while (r / k > 12 && k < 32) {
      k *= 2;
      cur = this.run(`o = S_(uv);`, { S: cur }, {}, [this.w / k, this.h / k]);
    }
    const size: [number, number] = [this.w / k, this.h / k];
    const pass = (v: Val, dx: number, dy: number, rad: number) => {
      if (rad < 0.5) return v;
      const n = Math.min(24, Math.ceil(rad));
      return this.run(
        `float sg = max(0.3, uR / 3.0); vec4 acc = vec4(0.0); float ws = 0.0;
         for (int i = -24; i <= 24; i++) { if (abs(float(i)) > uN) continue; float x = float(i) * uR / uN; float w = exp(-x * x / (2.0 * sg * sg));
           acc += S_(uv + uD * x / uRes) * w; ws += w; }
         o = acc / ws;`,
        { S: v },
        { uD: new THREE.Vector2(dx, dy), uR: rad, uN: n },
        size,
      );
    };
    cur = pass(cur, 1, 0, rx / k);
    cur = pass(cur, 0, 1, ry / k);
    if (k > 1) cur = this.run(`o = S_(uv);`, { S: cur });
    return cur;
  }

  /** The picture as a canvas (top row first, as pictures are). */
  read(v: Val): HTMLCanvasElement {
    const rt = new THREE.WebGLRenderTarget(this.w, this.h, { type: THREE.UnsignedByteType, depthBuffer: false });
    this.rts.push(rt);
    const I = this.inp;
    // linear light: the render's tone mapping (when it came in before it) and the display encoding, here at the end
    const tone = I.linear && I.hdr ? ({ agx: "AgXToneMapping", aces: "ACESFilmicToneMapping", neutral: "NeutralToneMapping", none: "" } as Record<string, string>)[I.tone ?? "agx"] ?? "" : "";
    const expo = I.linear && I.hdr ? Math.pow(2, I.exposure ?? 0) : 1;
    const decl = I.linear
      ? `${tone ? THREE.ShaderChunk.tonemapping_pars_fragment.replace("uniform float toneMappingExposure;", "const float toneMappingExposure = 1.0;") : ""}
vec3 toDisplay(vec3 c) { c = max(c, vec3(0.0)); return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c)); }`
      : "";
    const body = I.linear ? `vec4 s = S_(uv); vec3 c = s.rgb * ${expo.toFixed(6)}; ${tone ? `c = ${tone}(c);` : ""} o = vec4(clamp(toDisplay(c), 0.0, 1.0), clamp(s.a, 0.0, 1.0));` : `o = clamp(S_(uv), 0.0, 1.0);`;
    const mat = this.run(body, { S: v }, {}, undefined, decl);
    // run() drew into a half float picture: copy it into the 8-bit one (as it is, see-through parts too)
    const copy = new THREE.ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: `uniform sampler2D t; varying vec2 vUv; void main() { gl_FragColor = texture2D(t, vUv); }`,
      uniforms: { t: { value: mat.tex } },
      depthTest: false,
      depthWrite: false,
    });
    this.quad.material = copy;
    this.gl.setRenderTarget(rt);
    this.quad.render(this.gl);
    this.gl.setRenderTarget(null);
    copy.dispose();
    const px = new Uint8Array(this.w * this.h * 4);
    this.gl.readRenderTargetPixels(rt, 0, 0, this.w, this.h, px);
    const c = document.createElement("canvas");
    c.width = this.w;
    c.height = this.h;
    const img = new ImageData(this.w, this.h);
    const row = this.w * 4;
    for (let y = 0; y < this.h; y++) img.data.set(px.subarray((this.h - 1 - y) * row, (this.h - y) * row), y * row);
    c.getContext("2d")!.putImageData(img, 0, 0);
    return c;
  }

  dispose() {
    for (const r of this.rts) r.dispose();
    for (const t of this.owned) t.dispose();
    this.quad.dispose();
  }
}

// ------------------------------------------------------------ node types

const F = (id: string, label: I18nKey, def: number, min?: number, max?: number): SockDef => ({ id, label, t: "float", def, min, max });
const C = (id: string, label: I18nKey, def: number[]): SockDef => ({ id, label, t: "color", def });
const IMG = (id = "img", label: I18nKey = "m3.cp.image"): SockDef => ({ id, label, t: "color", def: [0, 0, 0, 1] });
const out = (id: string, label: I18nKey, t: SockT = "color") => ({ id, label, t });

/** A float as a picture: the value in red, green and blue (so a float read back is the same in every channel). */
const asFloat = (c: Ctx, v: Val, expr: string) => c.run(`float x = ${expr}; o = vec4(x, x, x, 1.0);`, { A: v });

const lutCache = new Map<string, Promise<THREE.Data3DTexture | null>>();
/** Reads a .cube 3D LUT. */
export function parseCube(text: string): { n: number; data: Float32Array } | null {
  let n = 0;
  const vals: number[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const l = raw.trim();
    if (!l || l.startsWith("#")) continue;
    const parts = l.split(/\s+/);
    const k = parts[0].toUpperCase();
    if (k === "LUT_3D_SIZE") n = parseInt(parts[1]);
    else if (/^[-+.\d]/.test(parts[0]) && parts.length >= 3) vals.push(+parts[0], +parts[1], +parts[2]);
  }
  if (n < 2 || vals.length < n * n * n * 3) return null;
  const data = new Float32Array(n * n * n * 4);
  for (let i = 0; i < n * n * n; i++) {
    data[i * 4] = vals[i * 3];
    data[i * 4 + 1] = vals[i * 3 + 1];
    data[i * 4 + 2] = vals[i * 3 + 2];
    data[i * 4 + 3] = 1;
  }
  return { n, data };
}
async function loadLut(path: string): Promise<THREE.Data3DTexture | null> {
  let p = lutCache.get(path);
  if (!p) {
    p = (async () => {
      try {
        const text = await api.readText(path);
        const c = parseCube(text);
        if (!c) return null;
        const half = new Uint16Array(c.data.length);
        for (let i = 0; i < c.data.length; i++) half[i] = THREE.DataUtils.toHalfFloat(c.data[i]);
        const t = new THREE.Data3DTexture(half, c.n, c.n, c.n);
        t.type = THREE.HalfFloatType;
        t.format = THREE.RGBAFormat;
        t.minFilter = t.magFilter = THREE.LinearFilter;
        t.wrapR = t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
        t.unpackAlignment = 1;
        t.needsUpdate = true;
        return t;
      } catch {
        return null;
      }
    })();
    lutCache.set(path, p);
  }
  return p;
}
const imgCache = new Map<string, Promise<HTMLImageElement | null>>();
function loadImage(src: string): Promise<HTMLImageElement | null> {
  let p = imgCache.get(src);
  if (!p) {
    p = new Promise((res) => {
      const im = new Image();
      im.crossOrigin = "anonymous";
      im.onload = () => res(im);
      im.onerror = () => res(null);
      im.src = srcUrl(src);
    });
    imgCache.set(src, p);
  }
  return p;
}

/** 256 steps of a ramp or curves as a strip picture. */
function strip(c: Ctx, f: (x: number) => number[]): THREE.DataTexture {
  const d = new Float32Array(256 * 4);
  for (let i = 0; i < 256; i++) d.set(f(i / 255), i * 4);
  return c.dataTex(d, 256, 1);
}
const rampAt = (stops: RampStop[], x: number, constant: boolean) => {
  const s = stops.slice().sort((a, b) => a.t - b.t);
  if (!s.length) return [x, x, x, 1];
  if (x <= s[0].t) return [...s[0].c.slice(0, 3), s[0].c[3] ?? 1];
  for (let i = 0; i < s.length - 1; i++)
    if (x <= s[i + 1].t) {
      if (constant) return [...s[i].c.slice(0, 3), s[i].c[3] ?? 1];
      const k = (x - s[i].t) / Math.max(1e-6, s[i + 1].t - s[i].t);
      return [0, 1, 2, 3].map((j) => (s[i].c[j] ?? 1) * (1 - k) + (s[i + 1].c[j] ?? 1) * k);
    }
  const l = s[s.length - 1];
  return [...l.c.slice(0, 3), l.c[3] ?? 1];
};

/** A mask of the pixels showing the objects `ids`: the share of each pixel's sub-samples on them. */
export function idMask(inp: CompInputs, ids: Set<string>): Uint8Array<ArrayBuffer> {
  const { w, h } = inp;
  const out = new Uint8Array(w * h * 4);
  const I = inp.ids;
  if (!I) return out;
  const want = new Uint8Array(I.objs.length + 1);
  I.objs.forEach((o, i) => ids.has(o) && (want[i + 1] = 1));
  const ss = I.ss,
    W = w * ss;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let n = 0;
      for (let j = 0; j < ss; j++) for (let i = 0; i < ss; i++) n += want[I.data[(y * ss + j) * W + x * ss + i]];
      const v = Math.round((255 * n) / (ss * ss));
      const k = (y * w + x) * 4;
      out[k] = out[k + 1] = out[k + 2] = v;
      out[k + 3] = 255;
    }
  return out;
}

/** The object under a point of the picture (x, y 0…1 from the top left). */
export function idAt(inp: CompInputs, x: number, y: number): string | null {
  const I = inp.ids;
  if (!I) return null;
  const W = inp.w * I.ss,
    H = inp.h * I.ss;
  const px = Math.max(0, Math.min(W - 1, Math.floor(x * W))),
    py = Math.max(0, Math.min(H - 1, Math.floor((1 - y) * H)));
  const v = I.data[py * W + px];
  return v ? I.objs[v - 1] ?? null : null;
}

const MIX_GLSL = (m: string) => mixExpr(m, "a.rgb", "b.rgb");

export const COMP_NODES: CompDef[] = [
  // ---- output
  { type: "composite", cat: "output", label: "m3.cp.composite", ins: [IMG()], outs: [], run: () => ({}) },
  { type: "viewer", cat: "output", label: "m3.cp.viewer", ins: [IMG()], outs: [], run: () => ({}) },
  // ---- input
  {
    type: "render",
    cat: "input",
    label: "m3.cp.render",
    width: 170,
    ins: [],
    outs: [out("img", "m3.cp.image"), out("alpha", "m3.nd.alpha", "float"), out("depth", "m3.cp.depth", "float"), out("mist", "m3.cp.mist", "float"), out("normal", "m3.nd.normal", "vec"), out("albedo", "m3.cp.albedo"), out("ao", "m3.cp.ao", "float"), out("emit", "m3.nd.emission")],
    params: [
      { id: "mistStart", label: "m3.cp.mistStart", kind: "float", def: 2, min: 0, max: 1000 },
      { id: "mistEnd", label: "m3.cp.mistEnd", kind: "float", def: 30, min: 0, max: 1000 },
    ],
    run: (c, _i, p) => {
      const I = c.inp;
      const img: Val = { tex: I.hdr ? c.dataTex(I.hdr as Float32Array<ArrayBuffer>, I.w, I.h) : c.canvasTex(I.image, true), v: [0, 0, 0, 0] };
      const pass = (cv?: HTMLCanvasElement, def = [0, 0, 0, 1], color = false): Val => (cv ? { tex: c.canvasTex(cv, color), v: def } : K(def));
      let depth: Val = K([FAR, FAR, FAR, 1]);
      if (I.depth) {
        const d = new Float32Array(I.w * I.h * 4);
        for (let k = 0; k < I.w * I.h; k++) d[k * 4] = d[k * 4 + 1] = d[k * 4 + 2] = I.depth[k];
        for (let k = 3; k < d.length; k += 4) d[k] = 1;
        depth = { tex: c.dataTex(d, I.w, I.h), v: [FAR, FAR, FAR, 1] };
      }
      const s0 = Number(p.mistStart ?? 2),
        s1 = Number(p.mistEnd ?? 30);
      return {
        img,
        alpha: asFloat(c, img, "A_(uv).a"),
        depth,
        mist: c.run(`float x = clamp((D_(uv).r - uS) / max(1e-4, uE - uS), 0.0, 1.0); o = vec4(x, x, x, 1.0);`, { D: depth }, { uS: s0, uE: s1 }),
        normal: pass(I.normal, [0.5, 0.5, 1, 1]),
        albedo: pass(I.albedo, undefined, true),
        ao: pass(I.ao, [1, 1, 1, 1]),
        emit: pass(I.emission, undefined, true),
      };
    },
  },
  {
    type: "idmask",
    cat: "input",
    label: "m3.cp.idMask",
    width: 180,
    ins: [],
    outs: [out("mask", "m3.cp.mask", "float")],
    params: [
      { id: "mode", label: "m3.cp.maskBy", kind: "enum", opts: [["object", "m3.cp.byObject"], ["material", "m3.cp.byMaterial"], ["asset", "m3.cp.byAsset"], ["coll", "m3.cp.byColl"]], def: "object" },
      // one or more (comma separated: objects, or collections)
      { id: "target", label: "m3.cp.target", kind: "pick", def: "" },
    ],
    run: (c, _i, p) => {
      const tgts = String(p.target ?? "").split(",").filter(Boolean);
      if (!tgts.length || !c.inp.ids) return { mask: K([0, 0, 0, 1]) };
      const ids = p.mode === "coll" ? new Set(tgts.flatMap((t) => collMembers(c.s, t).map((o) => o.id))) : matteMembers(c.s, tgts, p.mode === "material" ? "material" : p.mode === "asset" ? "asset" : "object");
      return { mask: { tex: c.dataTex(idMask(c.inp, ids), c.w, c.h), v: [0, 0, 0, 1] } };
    },
  },
  {
    // an AOV pass: the materials' own values under a name
    type: "aov",
    cat: "input",
    label: "m3.cp.aov",
    width: 170,
    ins: [],
    outs: [out("img", "m3.cp.color"), out("val", "m3.cp.value", "float")],
    params: [{ id: "name", label: "m3.cp.aovName", kind: "pick", def: "" }],
    run: (c, _i, p) => {
      const cv = c.inp.aovs?.[String(p.name ?? "")];
      if (!cv) return { img: K([0, 0, 0, 1]), val: K([0, 0, 0, 1]) };
      const img: Val = { tex: c.canvasTex(cv, true), v: [0, 0, 0, 1] };
      return { img, val: asFloat(c, img, "A_(uv).r") };
    },
  },
  {
    // one light group's light alone (the groups added together give the whole picture)
    type: "lightgroup",
    cat: "input",
    label: "m3.cp.lightGroup",
    width: 180,
    ins: [],
    outs: [out("img", "m3.cp.image"), out("alpha", "m3.nd.alpha", "float")],
    params: [{ id: "group", label: "m3.cp.group", kind: "pick", def: "" }],
    run: (c, _i, p) => {
      const cv = c.inp.groups?.[String(p.group ?? "")];
      if (!cv) return { img: K([0, 0, 0, 0]), alpha: K([0, 0, 0, 1]) };
      const img: Val = { tex: c.canvasTex(cv, true), v: [0, 0, 0, 0] };
      return { img, alpha: asFloat(c, img, "A_(uv).a") };
    },
  },
  {
    type: "image",
    cat: "input",
    label: "m3.cp.picture",
    width: 190,
    ins: [],
    outs: [out("img", "m3.cp.image"), out("alpha", "m3.nd.alpha", "float")],
    params: [{ id: "src", label: "m3.nd.picture", kind: "image", def: "" }],
    run: (c, _i, p) => {
      const im = c.files.get(String(p.src ?? ""));
      if (!(im instanceof HTMLImageElement)) return { img: K([0, 0, 0, 0]), alpha: K([0, 0, 0, 1]) };
      const cv = document.createElement("canvas");
      cv.width = c.w;
      cv.height = c.h;
      // fills the frame (cut at the sides it is wider than)
      const g = cv.getContext("2d")!;
      const k = Math.max(c.w / im.width, c.h / im.height);
      g.drawImage(im, (c.w - im.width * k) / 2, (c.h - im.height * k) / 2, im.width * k, im.height * k);
      const img: Val = { tex: c.canvasTex(cv, true), v: [0, 0, 0, 0] };
      return { img, alpha: asFloat(c, img, "A_(uv).a") };
    },
  },
  {
    type: "plate",
    cat: "input",
    label: "m3.cp.plate",
    ins: [],
    outs: [out("img", "m3.cp.image")],
    run: (c) => ({ img: c.inp.plate ? { tex: c.canvasTex(c.inp.plate, true), v: [0, 0, 0, 1] } : K([0, 0, 0, 1]) }),
  },
  { type: "rgb", cat: "input", label: "m3.nd.rgb", ins: [], outs: [out("c", "m3.color")], params: [{ id: "c", label: "m3.color", kind: "color", def: [0.5, 0.5, 0.5, 1] }], run: (_c, _i, p) => ({ c: K([...((p.c as number[]) ?? [0.5, 0.5, 0.5]).slice(0, 3), 1]) }) },
  { type: "value", cat: "input", label: "m3.nd.value", ins: [], outs: [out("v", "m3.nd.value", "float")], params: [{ id: "v", label: "m3.nd.value", kind: "float", def: 0.5, min: -1000, max: 1000 }], run: (_c, _i, p) => ({ v: K([Number(p.v), Number(p.v), Number(p.v), 1]) }) },
  // ---- colour
  {
    type: "mix",
    cat: "color",
    label: "m3.nd.mixRgb",
    ins: [F("fac", "m3.nd.fac", 1, 0, 1), C("a", "m3.cp.image", [0, 0, 0, 1]), C("b", "m3.cp.image", [1, 1, 1, 1])],
    outs: [out("img", "m3.cp.image")],
    params: [
      { id: "mode", label: "m3.nd.blendMode", kind: "enum", opts: MIX_MODES, def: "mix" },
      { id: "clamp", label: "m3.nd.clamp", kind: "check", def: 0 },
    ],
    run: (c, i, p) => {
      const m = String(p.mode ?? "mix");
      return {
        img: c.run(
          `vec4 a = A_(uv); vec4 b = B_(uv); float f = clamp(lum(Fac_(uv).rgb), 0.0, 1.0) * ${m === "mix" ? "1.0" : "b.a"};
           vec3 r = mix(a.rgb, ${MIX_GLSL(m)}, f); ${p.clamp ? "r = clamp(r, 0.0, 1.0);" : ""}
           o = vec4(r, ${m === "mix" ? "mix(a.a, b.a, f)" : "a.a"});`,
          { Fac: i.fac, A: i.a, B: i.b },
        ),
      };
    },
  },
  {
    type: "alphaover",
    cat: "color",
    label: "m3.cp.alphaOver",
    ins: [F("fac", "m3.nd.fac", 1, 0, 1), C("back", "m3.cp.back", [0, 0, 0, 1]), C("fore", "m3.cp.fore", [1, 1, 1, 1])],
    outs: [out("img", "m3.cp.image")],
    run: (c, i) => ({
      img: c.run(
        `vec4 b = B_(uv); vec4 f = F_(uv); float fa = clamp(f.a * lum(Fac_(uv).rgb), 0.0, 1.0);
         float a = fa + b.a * (1.0 - fa);
         o = vec4(a > 1e-5 ? (f.rgb * fa + b.rgb * b.a * (1.0 - fa)) / a : b.rgb, a);`,
        { Fac: i.fac, B: i.back, F: i.fore },
      ),
    }),
  },
  {
    type: "brightcontrast",
    cat: "color",
    label: "m3.nd.brightContrast",
    ins: [IMG(), F("bright", "m3.nd.bright", 0, -1, 1), F("contrast", "m3.nd.contrast", 0, -1, 1)],
    outs: [out("img", "m3.cp.image")],
    run: (c, i) => ({ img: c.run(`vec4 a = A_(uv); float b = lum(Br_(uv).rgb), k = lum(Co_(uv).rgb); o = vec4((a.rgb - 0.5) * max(0.0, 1.0 + k) + 0.5 + b, a.a);`, { A: i.img, Br: i.bright, Co: i.contrast }) }),
  },
  {
    type: "lgg",
    cat: "color",
    label: "m3.cp.lgg",
    width: 170,
    ins: [F("fac", "m3.nd.fac", 1, 0, 1), IMG(), C("lift", "m3.cp.lift", [0, 0, 0, 1]), C("gamma", "m3.nd.gamma", [1, 1, 1, 1]), C("gain", "m3.cp.gain", [1, 1, 1, 1])],
    outs: [out("img", "m3.cp.image")],
    run: (c, i) => ({
      img: c.run(
        `vec4 a = A_(uv); vec3 l = L_(uv).rgb, g = G_(uv).rgb, k = K_(uv).rgb;
         vec3 r = pow(max(k * (a.rgb * (1.0 - l) + l), 0.0), 1.0 / max(g, vec3(0.01)));
         o = vec4(mix(a.rgb, r, clamp(lum(Fac_(uv).rgb), 0.0, 1.0)), a.a);`,
        { Fac: i.fac, A: i.img, L: i.lift, G: i.gamma, K: i.gain },
      ),
    }),
  },
  {
    type: "huesat",
    cat: "color",
    label: "m3.nd.hsv",
    ins: [F("fac", "m3.nd.fac", 1, 0, 1), IMG(), F("hue", "m3.nd.hue", 0.5, 0, 1), F("sat", "m3.nd.saturation", 1, 0, 2), F("val", "m3.nd.value", 1, 0, 2)],
    outs: [out("img", "m3.cp.image")],
    run: (c, i) => ({
      img: c.run(
        `vec4 a = A_(uv); vec3 hsv = rgb2hsv(max(a.rgb, 0.0));
         hsv.x = fract(hsv.x + lum(H_(uv).rgb) - 0.5); hsv.y = clamp(hsv.y * lum(S_(uv).rgb), 0.0, 1.0); hsv.z *= lum(V_(uv).rgb);
         o = vec4(mix(a.rgb, hsv2rgb(hsv), clamp(lum(Fac_(uv).rgb), 0.0, 1.0)), a.a);`,
        { Fac: i.fac, A: i.img, H: i.hue, S: i.sat, V: i.val },
      ),
    }),
  },
  {
    type: "curves",
    cat: "color",
    label: "m3.cp.curves",
    width: 200,
    ins: [F("fac", "m3.nd.fac", 1, 0, 1), IMG()],
    outs: [out("img", "m3.cp.image")],
    params: [{ id: "curve", label: "m3.cp.curves", kind: "curve", def: { c: [[0, 0], [1, 1]], r: [[0, 0], [1, 1]], g: [[0, 0], [1, 1]], b: [[0, 0], [1, 1]] } }],
    run: (c, i, p) => {
      const cp = p.curve as unknown as CurvePts;
      const lut = strip(c, (x) => [curveAt(cp.c, curveAt(cp.r, x)), curveAt(cp.c, curveAt(cp.g, x)), curveAt(cp.c, curveAt(cp.b, x)), 1]);
      return {
        img: c.run(
          `vec4 a = A_(uv); vec3 q = clamp(a.rgb, 0.0, 1.0) * (255.0 / 256.0) + 0.5 / 256.0;
           vec3 r = vec3(texture2D(uLut, vec2(q.r, 0.5)).r, texture2D(uLut, vec2(q.g, 0.5)).g, texture2D(uLut, vec2(q.b, 0.5)).b);
           o = vec4(mix(a.rgb, r, clamp(lum(Fac_(uv).rgb), 0.0, 1.0)), a.a);`,
          { Fac: i.fac, A: i.img },
          { uLut: lut },
        ),
      };
    },
  },
  {
    type: "lut",
    cat: "color",
    label: "m3.cp.lut",
    width: 190,
    ins: [F("fac", "m3.nd.fac", 1, 0, 1), IMG()],
    outs: [out("img", "m3.cp.image")],
    params: [{ id: "file", label: "m3.cp.lutFile", kind: "file", ext: ["cube"], def: "" }],
    run: (c, i, p) => {
      const t = c.files.get(String(p.file ?? ""));
      if (!(t instanceof THREE.Data3DTexture)) return { img: i.img };
      const n = t.image.width;
      return {
        img: c.run(
          `vec4 a = A_(uv); vec3 q = clamp(a.rgb, 0.0, 1.0) * ((uN - 1.0) / uN) + 0.5 / uN;
           o = vec4(mix(a.rgb, texture(uLut, q).rgb, clamp(lum(Fac_(uv).rgb), 0.0, 1.0)), a.a);`,
          { Fac: i.fac, A: i.img },
          { uLut: t, uN: n },
        ),
      };
    },
  },
  {
    type: "exposure",
    cat: "color",
    label: "m3.exposure",
    ins: [IMG(), F("ev", "m3.cp.stops", 0, -10, 10)],
    outs: [out("img", "m3.cp.image")],
    run: (c, i) => ({ img: c.run(`vec4 a = A_(uv); o = vec4(a.rgb * exp2(lum(E_(uv).rgb)), a.a);`, { A: i.img, E: i.ev }) }),
  },
  {
    type: "invert",
    cat: "color",
    label: "m3.nd.invert",
    ins: [F("fac", "m3.nd.fac", 1, 0, 1), IMG()],
    outs: [out("img", "m3.cp.image")],
    run: (c, i) => ({ img: c.run(`vec4 a = A_(uv); o = vec4(mix(a.rgb, 1.0 - a.rgb, clamp(lum(Fac_(uv).rgb), 0.0, 1.0)), a.a);`, { Fac: i.fac, A: i.img }) }),
  },
  // ---- filter
  {
    type: "blur",
    cat: "filter",
    label: "m3.cp.blur",
    ins: [IMG(), F("size", "m3.cp.sizePx", 8, 0, 500)],
    outs: [out("img", "m3.cp.image")],
    run: (c, i) => {
      const r = Math.max(0, i.size.v[0]);
      return { img: c.blur(i.img.tex ? i.img : c.run(`o = A_(uv);`, { A: i.img }), r) };
    },
  },
  {
    type: "glare",
    cat: "filter",
    label: "m3.cp.glare",
    width: 170,
    ins: [IMG(), F("thr", "m3.cp.threshold", 0.8, 0, 1), F("amount", "m3.cp.intensity", 1, 0, 10), F("size", "m3.cp.size", 0.5, 0, 1)],
    outs: [out("img", "m3.cp.image"), out("glare", "m3.cp.glareOnly")],
    params: [
      { id: "mode", label: "m3.cp.glareType", kind: "enum", opts: [["bloom", "m3.cp.bloom"], ["streaks", "m3.cp.streaks"], ["fog", "m3.cp.fogGlow"]], def: "bloom" },
      { id: "count", label: "m3.cp.streakCount", kind: "enum", opts: [["2", "m3.cp.n2"], ["4", "m3.cp.n4"], ["6", "m3.cp.n6"], ["8", "m3.cp.n8"]], def: "4", when: ["mode", ["streaks"]] },
      { id: "angle", label: "m3.cp.angle", kind: "float", def: 15, min: 0, max: 180, when: ["mode", ["streaks"]] },
    ],
    run: (c, i, p) => {
      const thr = i.thr.v[0],
        amount = i.amount.v[0],
        size = Math.max(0.01, i.size.v[0]);
      // what is brighter than the threshold (a soft knee)
      const bright = c.run(`vec4 a = A_(uv); float l = max(a.r, max(a.g, a.b)); float k = max(0.0, l - uT); k = k * k / (k + 0.1 * (1.0 - uT) + 1e-4); o = vec4(a.rgb * (k / max(l, 1e-4)) * a.a, 1.0);`, { A: i.img }, { uT: thr });
      const H = c.h;
      let glare: Val;
      const mode = String(p.mode ?? "bloom");
      if (mode === "streaks") {
        const n = Math.max(2, Number(p.count ?? 4));
        const len = H * 0.25 * size;
        let acc: Val | null = null;
        // at half size: long streaks are cheap there
        const small = c.run(`o = A_(uv);`, { A: bright }, {}, [c.w / 2, c.h / 2]);
        for (let k = 0; k < n; k++) {
          const a = ((Number(p.angle ?? 15) + (k * 360) / n) * Math.PI) / 180;
          const st = c.run(
            `vec4 acc = vec4(0.0); float ws = 0.0;
             for (int i = 0; i < 48; i++) { float t = float(i) / 47.0; float w = pow(1.0 - t, 2.5); acc += A_(uv + uD * t * uL / uRes) * w; ws += w; }
             o = acc / ws * 3.0;`,
            { A: small },
            { uD: new THREE.Vector2(Math.cos(a), Math.sin(a)), uL: len / 2 },
            [c.w / 2, c.h / 2],
          );
          acc = acc ? c.run(`o = A_(uv) + B_(uv);`, { A: acc, B: st }, {}, [c.w / 2, c.h / 2]) : st;
        }
        glare = c.run(`o = vec4(A_(uv).rgb / uN, 1.0);`, { A: acc! }, { uN: n / 2 });
      } else if (mode === "fog") {
        glare = c.blur(bright, H * 0.15 * size);
      } else {
        const b1 = c.blur(bright, H * 0.012 * size),
          b2 = c.blur(bright, H * 0.045 * size),
          b3 = c.blur(bright, H * 0.14 * size);
        glare = c.run(`o = vec4(A_(uv).rgb * 0.5 + B_(uv).rgb * 0.3 + C_(uv).rgb * 0.25, 1.0);`, { A: b1, B: b2, C: b3 });
      }
      const g2 = c.run(`o = vec4(G_(uv).rgb * uK, 1.0);`, { G: glare }, { uK: amount });
      return { img: c.run(`vec4 a = A_(uv); vec3 g = G_(uv).rgb; float ga = clamp(lum(g), 0.0, 1.0); o = vec4(a.rgb * a.a + g, max(a.a, ga)); o.rgb /= max(o.a, 1e-4);`, { A: i.img, G: g2 }), glare: g2 };
    },
  },
  {
    type: "defocus",
    cat: "filter",
    label: "m3.cp.defocus",
    width: 180,
    ins: [IMG(), F("depth", "m3.cp.depth", FAR, 0, FAR)],
    outs: [out("img", "m3.cp.image")],
    params: [
      { id: "useCam", label: "m3.cp.useCam", kind: "check", def: 1 },
      { id: "fstop", label: "m3.fstop", kind: "float", def: 2.8, min: 0.5, max: 64, when: ["useCam", ["0"]] },
      { id: "focus", label: "m3.focus", kind: "float", def: 5, min: 0.01, max: 1000, when: ["useCam", ["0"]] },
      { id: "maxBlur", label: "m3.cp.maxBlur", kind: "float", def: 40, min: 1, max: 200 },
    ],
    run: (c, i, p) => {
      const cam = p.useCam && c.inp.cam ? c.inp.cam : { fov: 40, fstop: Number(p.fstop ?? 2.8), focus: Number(p.focus ?? 5) };
      const fstop = Math.max(0.3, cam.fstop || 2.8);
      // the lens: focal length for a 24 mm high frame; blur radius in pixels per (1 - F/d)
      const f = 0.012 / Math.tan((cam.fov * Math.PI) / 360);
      const F0 = Math.max(cam.focus, f * 1.01);
      const kk = ((f * f) / (fstop * (F0 - f)) / 0.024) * 0.5 * c.h;
      const maxR = Math.max(1, Number(p.maxBlur ?? 40));
      const img = i.img.tex ? i.img : c.run(`o = A_(uv);`, { A: i.img });
      return {
        img: c.run(
          `float cd = lum(D_(uv).rgb); float cc = min(uM, uK * abs(cd - uF) / max(cd, 1e-3));
               vec4 acc = A_(uv) * 0.001; float ws = 0.001;
               float ga = 2.39996323;
               for (int i = 0; i < 96; i++) {
                 float r = sqrt((float(i) + 0.5) / 96.0) * uM; float th = float(i) * ga;
                 vec2 off = vec2(cos(th), sin(th)) * r;
                 vec2 q = uv + off / uRes;
                 float sd = lum(D_(q).rgb); float sc = min(uM, uK * abs(sd - uF) / max(sd, 1e-3));
                 // a sample counts when its own blur reaches here; what is behind cannot spread over a sharp front
                 float w = clamp(sc - r + 1.0, 0.0, 1.0);
                 if (sd > cd) w *= clamp(cc - r + 1.0, 0.0, 1.0);
                 acc += A_(q) * w; ws += w;
               }
               o = acc / ws;`,
          { A: img, D: i.depth },
          { uK: kk, uF: F0, uM: maxR },
        ),
      };
    },
  },
  {
    type: "vignette",
    cat: "filter",
    label: "m3.cp.vignette",
    ins: [IMG(), F("amount", "m3.cp.amount", 0.5, 0, 1), F("radius", "m3.cp.radius", 0.6, 0, 2), F("soft", "m3.cp.softness", 0.5, 0.01, 2)],
    outs: [out("img", "m3.cp.image")],
    run: (c, i) => ({
      img: c.run(
        `vec4 a = A_(uv); vec2 d = (uv - 0.5) * vec2(uRes.x / uRes.y, 1.0) * 2.0 / sqrt(1.0 + (uRes.x / uRes.y) * (uRes.x / uRes.y)) * 1.4142;
         float r = lum(R_(uv).rgb), s = lum(S_(uv).rgb), k = lum(K_(uv).rgb);
         float v = 1.0 - k * smoothstep(r, r + s, length(d));
         o = vec4(a.rgb * v, a.a);`,
        { A: i.img, R: i.radius, S: i.soft, K: i.amount },
      ),
    }),
  },
  {
    type: "chroma",
    cat: "filter",
    label: "m3.cp.chromatic",
    ins: [IMG(), F("amount", "m3.cp.amountPx", 3, 0, 50)],
    outs: [out("img", "m3.cp.image")],
    run: (c, i) => {
      const img = i.img.tex ? i.img : c.run(`o = A_(uv);`, { A: i.img });
      return {
        img: c.run(
          `vec2 d = uv - 0.5; float k = lum(K_(uv).rgb) / (0.5 * uRes.y) ;
           vec4 a = A_(uv); float r = A_(0.5 + d * (1.0 + k)).r; float b = A_(0.5 + d * (1.0 - k)).b;
           o = vec4(r, a.g, b, a.a);`,
          { A: img, K: i.amount },
        ),
      };
    },
  },
  {
    type: "grain",
    cat: "filter",
    label: "m3.cp.grain",
    ins: [IMG(), F("amount", "m3.cp.amount", 0.15, 0, 1), F("size", "m3.cp.sizePx", 1.5, 0.5, 8)],
    outs: [out("img", "m3.cp.image")],
    run: (c, i) => ({
      img: c.run(
        `vec4 a = A_(uv); float s = max(0.5, lum(S_(uv).rgb)); vec2 cell = floor(uv * uRes / s);
         float n = hash(cell + uSeed) + hash(cell * 1.7 + uSeed * 2.3) - 1.0;
         float l = lum(a.rgb); float k = lum(K_(uv).rgb) * (0.4 + 0.6 * (1.0 - abs(l - 0.5) * 2.0));
         o = vec4(a.rgb + n * k * 0.5, a.a);`,
        { A: i.img, K: i.amount, S: i.size },
        { uSeed: (c.inp.frame * 17.123) % 1000 },
      ),
    }),
  },
  // ---- matte
  {
    type: "keying",
    cat: "matte",
    label: "m3.cp.keying",
    width: 170,
    ins: [IMG(), C("key", "m3.cp.keyColor", [0.1, 0.8, 0.2, 1])],
    outs: [out("img", "m3.cp.image"), out("matte", "m3.cp.matte", "float")],
    params: [
      { id: "tol", label: "m3.cp.tolerance", kind: "float", def: 0.15, min: 0, max: 1 },
      { id: "soft", label: "m3.cp.softness", kind: "float", def: 0.1, min: 0, max: 1 },
      { id: "spill", label: "m3.cp.despill", kind: "float", def: 1, min: 0, max: 1 },
    ],
    run: (c, i, p) => {
      const key = c.run(
        `vec4 a = A_(uv); vec3 k = Kc_(uv).rgb;
         // distance in colour, not brightness (YCbCr's chroma)
         vec2 ca = vec2(-0.1687 * a.r - 0.3313 * a.g + 0.5 * a.b, 0.5 * a.r - 0.4187 * a.g - 0.0813 * a.b);
         vec2 ck = vec2(-0.1687 * k.r - 0.3313 * k.g + 0.5 * k.b, 0.5 * k.r - 0.4187 * k.g - 0.0813 * k.b);
         float m = smoothstep(uT, uT + uS + 1e-4, distance(ca, ck) * 2.0);
         // the key colour bleeding onto the subject taken off its strongest channel
         vec3 c = a.rgb;
         if (k.g >= k.r && k.g >= k.b) c.g = mix(c.g, min(c.g, max(c.r, c.b)), uP);
         else if (k.b >= k.r) c.b = mix(c.b, min(c.b, max(c.r, c.g)), uP);
         else c.r = mix(c.r, min(c.r, max(c.g, c.b)), uP);
         o = vec4(c, a.a * m);`,
        { A: i.img, Kc: i.key },
        { uT: Number(p.tol ?? 0.15), uS: Number(p.soft ?? 0.1), uP: Number(p.spill ?? 1) },
      );
      return { img: key, matte: asFloat(c, key, "A_(uv).a") };
    },
  },
  {
    type: "setalpha",
    cat: "matte",
    label: "m3.cp.setAlpha",
    ins: [IMG(), F("alpha", "m3.nd.alpha", 1, 0, 1)],
    outs: [out("img", "m3.cp.image")],
    run: (c, i) => ({ img: c.run(`o = vec4(A_(uv).rgb, clamp(lum(M_(uv).rgb), 0.0, 1.0));`, { A: i.img, M: i.alpha }) }),
  },
  // ---- convert
  {
    type: "math",
    cat: "convert",
    label: "m3.nd.math",
    ins: [F("a", "m3.nd.valueA", 0.5, -1000, 1000), F("b", "m3.nd.valueB", 0.5, -1000, 1000)],
    outs: [out("v", "m3.nd.value", "float")],
    params: [
      { id: "op", label: "m3.nd.operation", kind: "enum", opts: MATH_OPS, def: "add" },
      { id: "clamp", label: "m3.nd.clamp", kind: "check", def: 0 },
    ],
    run: (c, i, p) => ({ v: c.run(`float a = lum(A_(uv).rgb), b = lum(B_(uv).rgb); float x = ${mathExpr(String(p.op ?? "add"), "a", "b")}; ${p.clamp ? "x = clamp(x, 0.0, 1.0);" : ""} o = vec4(x, x, x, 1.0);`, { A: i.a, B: i.b }) }),
  },
  {
    type: "maprange",
    cat: "convert",
    label: "m3.nd.mapRange",
    ins: [F("v", "m3.nd.value", 0.5, -FAR, FAR), F("fromMin", "m3.nd.fromMin", 0, -1000, 1000), F("fromMax", "m3.nd.fromMax", 1, -1000, 1000), F("toMin", "m3.nd.toMin", 0, -1000, 1000), F("toMax", "m3.nd.toMax", 1, -1000, 1000)],
    outs: [out("v", "m3.nd.value", "float")],
    params: [{ id: "clamp", label: "m3.nd.clamp", kind: "check", def: 1 }],
    run: (c, i, p) => ({
      v: c.run(
        `float v = lum(V_(uv).rgb), a = lum(A_(uv).rgb), b = lum(B_(uv).rgb), x0 = lum(C_(uv).rgb), x1 = lum(D_(uv).rgb);
         float t = (v - a) / (abs(b - a) > 1e-8 ? b - a : 1e-8); ${p.clamp ? "t = clamp(t, 0.0, 1.0);" : ""} float x = mix(x0, x1, t); o = vec4(x, x, x, 1.0);`,
        { V: i.v, A: i.fromMin, B: i.fromMax, C: i.toMin, D: i.toMax },
      ),
    }),
  },
  {
    type: "ramp",
    cat: "convert",
    label: "m3.nd.colorRamp",
    width: 190,
    ins: [F("fac", "m3.nd.fac", 0.5, 0, 1)],
    outs: [out("c", "m3.color"), out("alpha", "m3.nd.alpha", "float")],
    params: [
      { id: "interp", label: "m3.nd.interp", kind: "enum", opts: [["linear", "m3.nd.linear"], ["constant", "m3.nd.constant"]], def: "linear" },
      { id: "stops", label: "m3.nd.stops", kind: "ramp", def: [{ t: 0, c: [0, 0, 0, 1] }, { t: 1, c: [1, 1, 1, 1] }] },
    ],
    run: (c, i, p) => {
      const lut = strip(c, (x) => rampAt(p.stops as RampStop[], x, p.interp === "constant"));
      const col = c.run(`float x = clamp(lum(A_(uv).rgb), 0.0, 1.0) * (255.0 / 256.0) + 0.5 / 256.0; o = texture2D(uLut, vec2(x, 0.5));`, { A: i.fac }, { uLut: lut });
      return { c: c.run(`o = vec4(A_(uv).rgb, 1.0);`, { A: col }), alpha: asFloat(c, col, "A_(uv).a") };
    },
  },
  { type: "rgbtobw", cat: "convert", label: "m3.nd.rgbToBw", ins: [C("c", "m3.color", [0.5, 0.5, 0.5, 1])], outs: [out("v", "m3.nd.value", "float")], run: (c, i) => ({ v: asFloat(c, i.c, "lum(A_(uv).rgb)") }) },
];
export const COMP_DEF = new Map(COMP_NODES.map((d) => [d.type, d]));
export const COMP_CATS: [string, I18nKey][] = [
  ["input", "m3.nd.catInput"],
  ["color", "m3.nd.catColor"],
  ["filter", "m3.cp.catFilter"],
  ["matte", "m3.cp.catMatte"],
  ["convert", "m3.nd.catConvert"],
  ["output", "m3.cp.catOutput"],
];

export function newCompNode(type: string, x: number, y: number): GNode {
  const d = COMP_DEF.get(type)!;
  const p: GNode["p"] = {};
  for (const s of d.ins) p[s.id] = Array.isArray(s.def) ? s.def.slice() : s.def;
  for (const q of d.params ?? []) p[q.id] = typeof q.def === "object" ? structuredClone(q.def) : q.def;
  return { id: newId(), type, x, y, p };
}

/** A new compositor graph: the render straight to the result and the viewer. */
export function defaultComp(): NodeGraph {
  const r = newCompNode("render", 40, 40);
  const c = newCompNode("composite", 420, 40);
  const v = newCompNode("viewer", 420, 180);
  return {
    nodes: [r, c, v],
    links: [
      { a: r.id, out: "img", b: c.id, in: "img" },
      { a: r.id, out: "img", b: v.id, in: "img" },
    ],
  };
}

/** The passes a graph reads (so only those are rendered). */
export function compNeeds(g: NodeGraph): Set<CompNeed> {
  const need = new Set<CompNeed>();
  const used = new Map<string, Set<string>>();
  for (const l of g.links) (used.get(l.a) ?? used.set(l.a, new Set()).get(l.a)!).add(l.out);
  for (const n of g.nodes) {
    const u = used.get(n.id);
    if (n.type === "idmask" && u) need.add("ids");
    if (n.type === "plate" && u) need.add("plate");
    if (n.type === "lightgroup" && u && n.p.group) need.add(`lg:${String(n.p.group)}`);
    if (n.type === "aov" && u && n.p.name) need.add(`aov:${String(n.p.name)}`);
    if (n.type !== "render" || !u) continue;
    if (u.has("depth") || u.has("mist")) need.add("depth");
    if (u.has("normal")) need.add("normal");
    if (u.has("albedo")) need.add("albedo");
    if (u.has("ao")) need.add("ao");
    if (u.has("emit")) need.add("emission");
  }
  return need;
}

export const hasPlateNode = (g: NodeGraph) => g.nodes.some((n) => n.type === "plate");

let compGL: THREE.WebGLRenderer | null = null;
function gpu(): THREE.WebGLRenderer {
  if (!compGL) {
    compGL = new THREE.WebGLRenderer({ canvas: document.createElement("canvas"), antialias: false, alpha: true, preserveDrawingBuffer: false });
    compGL.setPixelRatio(1);
    compGL.toneMapping = THREE.NoToneMapping;
    compGL.outputColorSpace = THREE.LinearSRGBColorSpace;
    compGL.autoClear = false;
  }
  return compGL;
}

/**
 * Runs the graph over `inp`: the picture reaching the Composite node (`at: "viewer"`: the Viewer node, or the Composite
 * one when there is no viewer). The render as it was when nothing reaches it.
 */
export async function composite(s: Scene3, g: NodeGraph, inp: CompInputs, at: "composite" | "viewer" = "composite"): Promise<HTMLCanvasElement> {
  const target = (at === "viewer" ? g.nodes.find((n) => n.type === "viewer" && g.links.some((l) => l.b === n.id)) : undefined) ?? g.nodes.find((n) => n.type === "composite");
  const link = target && g.links.find((l) => l.b === target.id && l.in === "img");
  if (!target || !link) return inp.image;
  const c = new Ctx(gpu(), inp.w, inp.h, inp, s);
  // pictures and LUTs first
  for (const n of g.nodes) {
    if (n.type === "image" && n.p.src) c.files.set(String(n.p.src), await loadImage(String(n.p.src)));
    if (n.type === "lut" && n.p.file) c.files.set(String(n.p.file), await loadLut(String(n.p.file)));
  }
  const done = new Map<string, Record<string, Val>>();
  const busy = new Set<string>();
  const valOf = (p: unknown, t: SockT): number[] => {
    if (typeof p === "number") return [p, p, p, 1];
    if (Array.isArray(p)) return [Number(p[0] ?? 0), Number(p[1] ?? 0), Number(p[2] ?? 0), t === "color" ? Number(p[3] ?? 1) : 1];
    return [0, 0, 0, 1];
  };
  const run = (id: string): Record<string, Val> | null => {
    const hit = done.get(id);
    if (hit) return hit;
    if (busy.has(id)) return null;
    const n = g.nodes.find((x) => x.id === id);
    const d = n && COMP_DEF.get(n.type);
    if (!n || !d) return null;
    busy.add(id);
    const ins: Record<string, Val> = {};
    for (const sd of d.ins) {
      const l = g.links.find((x) => x.b === id && x.in === sd.id);
      const v = l ? run(l.a)?.[l.out] : undefined;
      ins[sd.id] = v ?? K(valOf(n.p[sd.id] ?? sd.def, sd.t));
    }
    const res = d.run(c, ins, n.p, n);
    busy.delete(id);
    done.set(id, res);
    return res;
  };
  try {
    const v = run(link.a)?.[link.out];
    if (!v) return inp.image;
    return c.read(v.tex ? v : c.run(`o = A_(uv);`, { A: v }));
  } finally {
    c.dispose();
  }
}
