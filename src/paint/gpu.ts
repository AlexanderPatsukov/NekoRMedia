// GPU compositing and filters (WebGL2).
// The layer stack is composited on the graphics card in 16-bit float buffers (RGBA16F, premultiplied), with every
// Photoshop blend mode written out as a formula, adjustment layers as shaders (most through a 3D colour table), masks,
// clipping groups and isolated groups. The result is dithered to 8 bits only at the very end, so stacked corrections
// do not band. Layer styles are still built on the CPU (cached) and their parts are blended here.
// When WebGL2 is missing, the context is lost, or the picture is larger than the card allows, everything falls back
// to the canvas 2D path in doc.ts.
import type { Layer, Override, PaintDoc, Rect } from "./doc";
import { blendIfFlat, blendIfOn, canvas, ctx2d, deepMode, isDeep, layerMask, maskedPixels, writePx } from "./doc";
const BIF_NONE = new Array(32).fill(0);

import { adjPixels, applyAdj, fullAdj, HI, tableOf, toneFns, type Adj, type ToneFn } from "./adjust";
import { hasFx, partsOf } from "./layerfx";

/** Photoshop's blend modes the canvas 2D API does not have (the GPU path draws them exactly). */
export type ExtraBlend =
  | "linear-burn" | "linear-dodge" | "vivid-light" | "linear-light" | "pin-light" | "hard-mix"
  | "subtract" | "divide" | "darker-color" | "lighter-color" | "dissolve";

const MODES: Record<string, number> = {
  "source-over": 0, multiply: 1, screen: 2, overlay: 3, darken: 4, lighten: 5, "color-dodge": 6, "color-burn": 7,
  "hard-light": 8, "soft-light": 9, difference: 10, exclusion: 11, hue: 12, saturation: 13, color: 14, luminosity: 15,
  "linear-burn": 16, "linear-dodge": 17, "vivid-light": 18, "linear-light": 19, "pin-light": 20, "hard-mix": 21,
  subtract: 22, divide: 23, "darker-color": 24, "lighter-color": 25, dissolve: 26,
};
/** The nearest canvas 2D mode (the CPU fallback, and canvases outside the layer stack). */
const CSS_NEAR: Record<ExtraBlend, GlobalCompositeOperation> = {
  "linear-burn": "color-burn", "linear-dodge": "color-dodge", "vivid-light": "hard-light", "linear-light": "hard-light",
  "pin-light": "hard-light", "hard-mix": "hard-light", subtract: "difference", divide: "color-dodge",
  "darker-color": "darken", "lighter-color": "lighten", dissolve: "source-over",
};
export const cssBlend = (b: string): GlobalCompositeOperation => (CSS_NEAR as Record<string, GlobalCompositeOperation>)[b] ?? (b as GlobalCompositeOperation);

/** The user's switch (View → Use graphics processor) and what the card offered. */
export const gpuState = { enabled: true, ok: false, float: false, maxSize: 0, error: "" };

// ------------------------------------------------------------ the context

let glc: HTMLCanvasElement | null = null;
let gl: WebGL2RenderingContext | null = null;
let lost = false;
let vao: WebGLVertexArrayObject | null = null;
let dummy: WebGLTexture | null = null;
let dummy3: WebGLTexture | null = null;
const progs = new Map<string, { p: WebGLProgram; u: Map<string, WebGLUniformLocation | null> }>();

function init(): WebGL2RenderingContext | null {
  if (lost) return null;
  if (gl) return gl;
  try {
    glc = document.createElement("canvas");
    glc.width = glc.height = 1;
    const g = glc.getContext("webgl2", { premultipliedAlpha: true, alpha: true, preserveDrawingBuffer: true, antialias: false, depth: false, stencil: false });
    if (!g) {
      gpuState.error = "no webgl2";
      return null;
    }
    glc.addEventListener("webglcontextlost", (e) => {
      e.preventDefault();
      lost = true;
      gpuState.ok = false;
      resetCaches();
    });
    glc.addEventListener("webglcontextrestored", () => {
      lost = false;
      gl = null;
      progs.clear();
    });
    gl = g;
    gpuState.float = !!g.getExtension("EXT_color_buffer_float") || !!g.getExtension("EXT_color_buffer_half_float");
    gpuState.maxSize = Math.min(g.getParameter(g.MAX_TEXTURE_SIZE) as number, ...(g.getParameter(g.MAX_VIEWPORT_DIMS) as Int32Array));
    vao = g.createVertexArray();
    dummy = g.createTexture();
    g.bindTexture(g.TEXTURE_2D, dummy);
    g.texImage2D(g.TEXTURE_2D, 0, g.RGBA8, 1, 1, 0, g.RGBA, g.UNSIGNED_BYTE, new Uint8Array(4));
    dummy3 = g.createTexture();
    g.bindTexture(g.TEXTURE_3D, dummy3);
    g.texImage3D(g.TEXTURE_3D, 0, g.RGBA8, 1, 1, 1, 0, g.RGBA, g.UNSIGNED_BYTE, new Uint8Array(4));
    gpuState.ok = true;
    return g;
  } catch (e) {
    gpuState.error = String(e);
    gl = null;
    return null;
  }
}

const VS = `#version 300 es
void main() {
  // one triangle covering the viewport
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const COMMON = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler3D;
out vec4 o;
float hash(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
float lumW(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }
`;

function prog(key: string, fs: string) {
  const g = gl!;
  let hit = progs.get(key);
  if (hit) return hit;
  const sh = (type: number, src: string) => {
    const s = g.createShader(type)!;
    g.shaderSource(s, src);
    g.compileShader(s);
    if (!g.getShaderParameter(s, g.COMPILE_STATUS)) throw new Error(`shader ${key}: ${g.getShaderInfoLog(s)}`);
    return s;
  };
  const p = g.createProgram()!;
  g.attachShader(p, sh(g.VERTEX_SHADER, VS));
  g.attachShader(p, sh(g.FRAGMENT_SHADER, COMMON + fs));
  g.linkProgram(p);
  if (!g.getProgramParameter(p, g.LINK_STATUS)) throw new Error(`program ${key}: ${g.getProgramInfoLog(p)}`);
  hit = { p, u: new Map() };
  progs.set(key, hit);
  return hit;
}
type Uni = number | number[] | Int32Array;
/** Runs a program into `fb` (null = the canvas) over w×h; samplers are bound in the order given. */
function run(pr: ReturnType<typeof prog>, fb: WebGLFramebuffer | null, w: number, h: number, tex: [string, WebGLTexture | null, (3 | 2)?][], uni: Record<string, Uni>, ints: string[] = []) {
  const g = gl!;
  g.bindFramebuffer(g.FRAMEBUFFER, fb);
  g.viewport(0, 0, w, h);
  g.useProgram(pr.p);
  const loc = (n: string) => {
    if (!pr.u.has(n)) pr.u.set(n, g.getUniformLocation(pr.p, n));
    return pr.u.get(n)!;
  };
  tex.forEach(([n, t, dim], i) => {
    g.activeTexture(g.TEXTURE0 + i);
    if (dim === 3) g.bindTexture(g.TEXTURE_3D, t ?? dummy3);
    else g.bindTexture(g.TEXTURE_2D, t ?? dummy);
    g.uniform1i(loc(n), i);
  });
  for (const [n, v] of Object.entries(uni)) {
    const l = loc(n);
    if (!l) continue;
    const isInt = ints.includes(n);
    if (typeof v === "number") {
      if (isInt) g.uniform1i(l, v);
      else g.uniform1f(l, v);
    } else if (isInt) {
      const a = Int32Array.from(v);
      if (a.length === 2) g.uniform2iv(l, a);
      else if (a.length === 4) g.uniform4iv(l, a);
    } else {
      const a = Float32Array.from(v);
      if (a.length === 2) g.uniform2fv(l, a);
      else if (a.length === 3) g.uniform3fv(l, a);
      else if (a.length === 4) g.uniform4fv(l, a);
      else g.uniform1fv(l, a);
    }
  }
  g.bindVertexArray(vao);
  g.drawArrays(g.TRIANGLES, 0, 3);
}

// ------------------------------------------------------------ render targets

interface Tgt {
  tex: WebGLTexture;
  fb: WebGLFramebuffer;
  w: number;
  h: number;
  f16: boolean;
}
const pool: Tgt[] = [];
function target(w: number, h: number, f16: boolean, clear = true): Tgt {
  const g = gl!;
  let t = pool.findIndex((x) => x.w === w && x.h === h && x.f16 === f16);
  let out: Tgt;
  if (t >= 0) out = pool.splice(t, 1)[0];
  else {
    const tex = g.createTexture()!;
    g.bindTexture(g.TEXTURE_2D, tex);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.LINEAR);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
    if (f16) g.texImage2D(g.TEXTURE_2D, 0, g.RGBA16F, w, h, 0, g.RGBA, g.HALF_FLOAT, null);
    else g.texImage2D(g.TEXTURE_2D, 0, g.RGBA8, w, h, 0, g.RGBA, g.UNSIGNED_BYTE, null);
    const fb = g.createFramebuffer()!;
    g.bindFramebuffer(g.FRAMEBUFFER, fb);
    g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, tex, 0);
    if (g.checkFramebufferStatus(g.FRAMEBUFFER) !== g.FRAMEBUFFER_COMPLETE) throw new Error("framebuffer incomplete");
    out = { tex, fb, w, h, f16 };
  }
  if (clear) {
    g.bindFramebuffer(g.FRAMEBUFFER, out.fb);
    g.viewport(0, 0, w, h);
    g.clearColor(0, 0, 0, 0);
    g.clear(g.COLOR_BUFFER_BIT);
  }
  return out;
}
function release(t: Tgt) {
  pool.push(t);
  // keep a few spare buffers, not every size ever used
  while (pool.length > 8) {
    const x = pool.shift()!;
    gl!.deleteTexture(x.tex);
    gl!.deleteFramebuffer(x.fb);
  }
}

// ------------------------------------------------------------ canvases as textures

interface TexEntry {
  tex: WebGLTexture;
  w: number;
  h: number;
  stamp: number;
  /** bytes a pixel: 8 for a 16-bit canvas (a half-float texture) */
  bpp: number;
  /** last sent while the canvas was live (being painted): sent whole again before it is used as a settled canvas */
  live?: boolean;
}
const texCache = new Map<HTMLCanvasElement, TexEntry>();
let frame = 0;
const TEX_BUDGET = 1.2e9;

function resetCaches() {
  viewT = null;
  texCache.clear();
  lutCache.clear();
  pool.length = 0;
}
/**
 * A canvas as a premultiplied texture. Layer canvases are copy-on-write (a change makes a new canvas), so a cached
 * texture stays right; `live` canvases (a stroke in progress, a preview) are sent again every time: all of them, or
 * with `dirty` only the part that changed (null: nothing did).
 */
function texOf(c: HTMLCanvasElement, live = false, dirty?: Rect | null): TexEntry {
  const g = gl!;
  let e = texCache.get(c);
  const same = !!e && e.w === c.width && e.h === c.height;
  if (e && same && !live && !e.live) {
    e.stamp = frame;
    return e;
  }
  if (e && same && live && e.live && dirty !== undefined) {
    e.stamp = frame;
    if (dirty) sendPart(e, c, dirty);
    return e;
  }
  if (!e) {
    const tex = g.createTexture()!;
    g.bindTexture(g.TEXTURE_2D, tex);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.LINEAR);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
    e = { tex, w: 0, h: 0, stamp: frame, bpp: 4 };
    texCache.set(c, e);
  }
  g.bindTexture(g.TEXTURE_2D, e.tex);
  unpackOpts();
  // a 16-bit canvas goes up as half floats, so its precision reaches the compositor
  const deep = isDeep(c) && gpuState.float;
  if (deep) g.texImage2D(g.TEXTURE_2D, 0, g.RGBA16F, g.RGBA, g.HALF_FLOAT, c);
  else g.texImage2D(g.TEXTURE_2D, 0, g.RGBA8, g.RGBA, g.UNSIGNED_BYTE, c);
  e.bpp = deep ? 8 : 4;
  e.w = c.width;
  e.h = c.height;
  e.stamp = frame;
  e.live = live;
  return e;
}
function unpackOpts() {
  const g = gl!;
  g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, false);
  g.pixelStorei(g.UNPACK_COLORSPACE_CONVERSION_WEBGL, g.NONE);
}
/** Canvases the changed part of a live canvas is copied into before it goes up (8-bit and 16-bit). */
const partBuf: (HTMLCanvasElement | null)[] = [null, null];
/** Sends one rectangle of `c` into its texture (copied out first: handing the browser the whole canvas would copy all of it). */
function sendPart(e: TexEntry, c: HTMLCanvasElement, r: Rect) {
  const x = Math.max(0, Math.floor(r[0])),
    y = Math.max(0, Math.floor(r[1]));
  const w = Math.min(e.w, Math.ceil(r[0] + r[2])) - x,
    h = Math.min(e.h, Math.ceil(r[1] + r[3])) - y;
  if (w <= 0 || h <= 0) return;
  const deep = e.bpp === 8;
  let b = partBuf[deep ? 1 : 0];
  if (!b || b.width < w || b.height < h) {
    const old = b;
    // kept in memory, not on the card: copying a part of a big canvas into a card canvas can make the browser send
    // all of the big one over
    b = partBuf[deep ? 1 : 0] = document.createElement("canvas");
    b.width = Math.max(w, old?.width ?? 0);
    b.height = Math.max(h, old?.height ?? 0);
    b.getContext("2d", { willReadFrequently: true, ...(deep ? { colorType: "float16" } : {}) } as CanvasRenderingContext2DSettings);
  }
  const bx = ctx2d(b);
  bx.globalCompositeOperation = "copy";
  bx.drawImage(c, x, y, w, h, 0, 0, w, h);
  bx.globalCompositeOperation = "source-over";
  const g = gl!;
  g.bindTexture(g.TEXTURE_2D, e.tex);
  unpackOpts();
  // only the top-left w×h of the buffer is wanted: a WebGL 2 upload can take a part of a canvas
  g.pixelStorei(g.UNPACK_ROW_LENGTH, 0);
  g.pixelStorei(g.UNPACK_SKIP_PIXELS, 0);
  g.pixelStorei(g.UNPACK_SKIP_ROWS, 0);
  if (deep) g.texSubImage2D(g.TEXTURE_2D, 0, x, y, w, h, g.RGBA, g.HALF_FLOAT, b);
  else g.texSubImage2D(g.TEXTURE_2D, 0, x, y, w, h, g.RGBA, g.UNSIGNED_BYTE, b);
}
/** Drops textures of canvases not drawn for a while, and the oldest ones while over budget. */
function trimTextures() {
  const g = gl!;
  let bytes = 0;
  for (const e of texCache.values()) bytes += e.w * e.h * e.bpp;
  const entries = [...texCache].sort((a, b) => a[1].stamp - b[1].stamp);
  for (const [c, e] of entries) {
    if (frame - e.stamp < 240 && bytes <= TEX_BUDGET) break;
    if (e.stamp === frame) break;
    g.deleteTexture(e.tex);
    texCache.delete(c);
    bytes -= e.w * e.h * 4;
  }
}

// ------------------------------------------------------------ blending

const BLEND_FS = `
uniform sampler2D uDst, uSrc, uMask, uClip, uBack;
uniform ivec4 uRect;
uniform float uOpacity;
uniform int uMode, uHasMask, uHasClip, uHasBack, uBifOn;
uniform vec4 uBoard;
uniform float uBif[32];
float rangeW(float v, int i) {
  float b0 = uBif[i], b1 = uBif[i + 1], w0 = uBif[i + 2], w1 = uBif[i + 3];
  if (v < b0 || v > w1) return 0.0;
  if (v < b1) return (v - b0) / max(b1 - b0, 1e-6);
  if (v > w0) return (w1 - v) / max(w1 - w0, 1e-6);
  return 1.0;
}
float lum(vec3 c) { return dot(c, vec3(0.3, 0.59, 0.11)); }
vec3 clipColor(vec3 c) {
  float l = lum(c), n = min(min(c.r, c.g), c.b), x = max(max(c.r, c.g), c.b);
  if (n < 0.0) c = l + (c - l) * l / max(l - n, 1e-6);
  if (x > 1.0) c = l + (c - l) * (1.0 - l) / max(x - l, 1e-6);
  return c;
}
vec3 setLum(vec3 c, float l) { return clipColor(c + (l - lum(c))); }
float satOf(vec3 c) { return max(max(c.r, c.g), c.b) - min(min(c.r, c.g), c.b); }
vec3 setSat(vec3 c, float s) {
  float mx = max(max(c.r, c.g), c.b), mn = min(min(c.r, c.g), c.b);
  return mx > mn ? (c - mn) * s / (mx - mn) : vec3(0.0);
}
float dodge(float b, float s) { return b <= 0.0 ? 0.0 : s >= 1.0 ? 1.0 : min(1.0, b / (1.0 - s)); }
float burn(float b, float s) { return b >= 1.0 ? 1.0 : s <= 0.0 ? 0.0 : 1.0 - min(1.0, (1.0 - b) / s); }
float screen1(float b, float s) { return b + s - b * s; }
float hardL(float b, float s) { return s <= 0.5 ? b * 2.0 * s : screen1(b, 2.0 * s - 1.0); }
float softL(float b, float s) {
  if (s <= 0.5) return b - (1.0 - 2.0 * s) * b * (1.0 - b);
  float d = b <= 0.25 ? ((16.0 * b - 12.0) * b + 4.0) * b : sqrt(b);
  return b + (2.0 * s - 1.0) * (d - b);
}
float vivid(float b, float s) { return s <= 0.5 ? burn(b, 2.0 * s) : dodge(b, 2.0 * s - 1.0); }
float sep(int m, float b, float s) {
  if (m == 1) return b * s;
  if (m == 2) return screen1(b, s);
  if (m == 3) return hardL(s, b);
  if (m == 4) return min(b, s);
  if (m == 5) return max(b, s);
  if (m == 6) return dodge(b, s);
  if (m == 7) return burn(b, s);
  if (m == 8) return hardL(b, s);
  if (m == 9) return softL(b, s);
  if (m == 10) return abs(b - s);
  if (m == 11) return b + s - 2.0 * b * s;
  if (m == 16) return max(0.0, b + s - 1.0);
  if (m == 17) return min(1.0, b + s);
  if (m == 18) return vivid(b, s);
  if (m == 19) return clamp(b + 2.0 * s - 1.0, 0.0, 1.0);
  if (m == 20) return s <= 0.5 ? min(b, 2.0 * s) : max(b, 2.0 * s - 1.0);
  if (m == 21) return vivid(b, s) < 0.5 ? 0.0 : 1.0;
  if (m == 22) return max(0.0, b - s);
  if (m == 23) return s <= 0.0 ? (b > 0.0 ? 1.0 : 0.0) : min(1.0, b / s);
  return s;
}
vec3 blendf(int m, vec3 b, vec3 s) {
  if (m == 12) return setLum(setSat(s, satOf(b)), lum(b));
  if (m == 13) return setLum(setSat(b, satOf(s)), lum(b));
  if (m == 14) return setLum(s, lum(b));
  if (m == 15) return setLum(b, lum(s));
  if (m == 24) return lum(s) < lum(b) ? s : b;
  if (m == 25) return lum(s) > lum(b) ? s : b;
  if (m == 0 || m == 26) return s;
  return vec3(sep(m, b.r, s.r), sep(m, b.g, s.g), sep(m, b.b, s.b));
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 d = texelFetch(uDst, p, 0);
  ivec2 q = p - uRect.xy;
  vec4 s = vec4(0.0);
  if (q.x >= 0 && q.y >= 0 && q.x < uRect.z && q.y < uRect.w) s = texelFetch(uSrc, q, 0);
  float k = uOpacity;
  if (uHasMask == 1) k *= lumW(texelFetch(uMask, p, 0).rgb);
  if (uHasClip == 1) k *= texelFetch(uClip, p, 0).a;
  if (uBoard.z >= 0.0) {
    vec2 f = gl_FragCoord.xy;
    if (f.x < uBoard.x || f.y < uBoard.y || f.x > uBoard.x + uBoard.z || f.y > uBoard.y + uBoard.w) k = 0.0;
  }
  if (uBifOn == 1 && s.a > 0.0) {
    // Blend If: this layer's values and those under it (8-bit steps, as Photoshop's sliders)
    vec3 c1 = floor(s.rgb / s.a * 255.0 + 0.5) / 255.0;
    vec3 c2 = d.a > 0.0 ? floor(d.rgb / d.a * 255.0 + 0.5) / 255.0 : vec3(0.0);
    k *= rangeW(lumW(c1), 0) * rangeW(c1.r, 4) * rangeW(c1.g, 8) * rangeW(c1.b, 12);
    k *= rangeW(lumW(c2), 16) * rangeW(c2.r, 20) * rangeW(c2.g, 24) * rangeW(c2.b, 28);
  }
  float sa = s.a * k;
  if (uMode == 27) {
    // knockout: the shape shows the backdrop (or nothing)
    vec4 K = uHasBack == 1 ? texelFetch(uBack, p, 0) : vec4(0.0);
    o = d * (1.0 - sa) + K * sa;
    return;
  }
  if (uMode == 26) sa = hash(gl_FragCoord.xy) < sa ? 1.0 : 0.0;
  if (sa <= 0.0) { o = d; return; }
  vec3 cs = s.rgb / max(s.a, 1e-6);
  float ab = d.a;
  vec3 cb = ab > 0.0 ? d.rgb / ab : vec3(0.0);
  vec3 B = clamp(blendf(uMode, cb, cs), 0.0, 1.0);
  vec3 co = sa * (1.0 - ab) * cs + sa * ab * B + (1.0 - sa) * d.rgb;
  o = vec4(co, sa + ab * (1.0 - sa));
}`;

/** The picture so far (ping-pong: every blend renders into a fresh buffer). */
interface Acc {
  t: Tgt;
}
interface Src {
  tex: WebGLTexture;
  x: number;
  y: number;
  w: number;
  h: number;
}
const srcOfCanvas = (c: HTMLCanvasElement, x = 0, y = 0, live = false, dirty?: Rect | null): Src => {
  const e = texOf(c, live, dirty);
  return { tex: e.tex, x, y, w: e.w, h: e.h };
};
const srcOfTgt = (t: Tgt): Src => ({ tex: t.tex, x: 0, y: 0, w: t.w, h: t.h });

function blendOnto(acc: Acc, s: Src, opacity: number, mode: string, mask: WebGLTexture | null = null, clip: Tgt | null = null, board: [number, number, number, number] | null = null, bif: number[] | null = null, back: WebGLTexture | null = null) {
  if (opacity <= 0) return;
  const out = target(acc.t.w, acc.t.h, acc.t.f16, false);
  run(
    prog("blend", BLEND_FS),
    out.fb,
    out.w,
    out.h,
    [["uDst", acc.t.tex], ["uSrc", s.tex], ["uMask", mask], ["uClip", clip?.tex ?? null], ["uBack", back]],
    {
      uRect: [s.x, s.y, s.w, s.h],
      uOpacity: opacity,
      uMode: mode === "knockout" ? 27 : (MODES[mode] ?? 0),
      uHasMask: mask ? 1 : 0,
      uHasClip: clip ? 1 : 0,
      uHasBack: back ? 1 : 0,
      uBifOn: bif ? 1 : 0,
      uBif: bif ?? BIF_NONE,
      // the board is in canvas rows; buffers keep canvas row 0 at fragment row 0
      uBoard: board ? [board[0], board[1], board[2], board[3]] : [0, 0, -1, 0],
    },
    ["uRect", "uMode", "uHasMask", "uHasClip", "uHasBack", "uBifOn"],
  );
  release(acc.t);
  acc.t = out;
}

// ------------------------------------------------------------ adjustment layers

const ADJ_FS = `
uniform sampler2D uDst, uMask;
uniform sampler3D uLut;
uniform int uKind, uHasMask;
uniform float uOpacity, uP, uN;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 d = texelFetch(uDst, p, 0);
  if (d.a <= 0.0) { o = d; return; }
  vec3 c = clamp(d.rgb / d.a, 0.0, 1.0);
  vec3 a;
  if (uKind == 1) a = 1.0 - c;
  else if (uKind == 2) a = floor(c * (uP - 1.0) + 0.5) / (uP - 1.0);
  else if (uKind == 3) a = vec3(lumW(c) * 255.0 >= uP ? 1.0 : 0.0);
  else a = texture(uLut, c * ((uN - 1.0) / uN) + 0.5 / uN).rgb;
  float k = uOpacity;
  if (uHasMask == 1) k *= lumW(texelFetch(uMask, p, 0).rgb);
  o = vec4(mix(c, a, k) * d.a, d.a);
}`;

const LUT_N = 33;
const lutCache = new Map<string, WebGLTexture>();
/** A correction as a 3D colour table (every adjustment is a per-pixel colour mapping). */
function lutOf(a: Adj, N = LUT_N): WebGLTexture {
  const key = `${N}|${JSON.stringify(a)}`;
  const hit = lutCache.get(key);
  if (hit) return hit;
  // the table is worked out and kept in floats (half floats on the card), so its entries are not rounded to 8 bits
  const fl = gpuState.float;
  const px = fl ? new Float32Array(N * N * N * 4) : new Uint8ClampedArray(N * N * N * 4);
  let i = 0;
  for (let b = 0; b < N; b++)
    for (let gg = 0; gg < N; gg++)
      for (let r = 0; r < N; r++) {
        px[i++] = (r / (N - 1)) * 255;
        px[i++] = (gg / (N - 1)) * 255;
        px[i++] = (b / (N - 1)) * 255;
        px[i++] = 255;
      }
  adjPixels(px, a);
  const g = gl!;
  const tex = g.createTexture()!;
  g.bindTexture(g.TEXTURE_3D, tex);
  g.texParameteri(g.TEXTURE_3D, g.TEXTURE_MIN_FILTER, g.LINEAR);
  g.texParameteri(g.TEXTURE_3D, g.TEXTURE_MAG_FILTER, g.LINEAR);
  for (const wrap of [g.TEXTURE_WRAP_S, g.TEXTURE_WRAP_T, g.TEXTURE_WRAP_R]) g.texParameteri(g.TEXTURE_3D, wrap, g.CLAMP_TO_EDGE);
  g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  if (px instanceof Float32Array) {
    for (let k = 0; k < px.length; k++) px[k] = Math.min(1, Math.max(0, px[k] / 255));
    g.texImage3D(g.TEXTURE_3D, 0, g.RGBA16F, N, N, N, 0, g.RGBA, g.FLOAT, px);
  } else g.texImage3D(g.TEXTURE_3D, 0, g.RGBA8, N, N, N, 0, g.RGBA, g.UNSIGNED_BYTE, new Uint8Array(px.buffer));
  lutCache.set(key, tex);
  if (lutCache.size > 48) {
    const [k0, t0] = lutCache.entries().next().value!;
    g.deleteTexture(t0);
    lutCache.delete(k0);
  }
  return tex;
}

function adjustOnto(acc: Acc, a0: Adj, opacity: number, mask: WebGLTexture | null) {
  if (opacity <= 0) return;
  const a = fullAdj(a0);
  const kind = a.kind === "invert" ? 1 : a.kind === "posterize" ? 2 : a.kind === "threshold" ? 3 : 0;
  const out = target(acc.t.w, acc.t.h, acc.t.f16, false);
  run(
    prog("adj", ADJ_FS),
    out.fb,
    out.w,
    out.h,
    [["uDst", acc.t.tex], ["uMask", mask], ["uLut", kind === 0 ? lutOf(a) : null, 3]],
    { uKind: kind, uHasMask: mask ? 1 : 0, uOpacity: opacity, uP: kind === 2 ? Math.max(2, Math.round(a.v[0])) : (a.v[0] ?? 128), uN: LUT_N },
    ["uKind", "uHasMask"],
  );
  release(acc.t);
  acc.t = out;
}

// ------------------------------------------------------------ the layer tree

interface Ctx {
  doc: PaintDoc;
  ov: Override | undefined;
  w: number;
  h: number;
  f16: boolean;
}
const isLive = (ctx: Ctx, c: HTMLCanvasElement) => !!ctx.ov && (ctx.ov.canvas === c || (!!ctx.ov.many && [...ctx.ov.many.values()].includes(c)));
/** The live canvas from the screen's preview, sent only where it changed. */
const liveSrc = (ctx: Ctx, c: HTMLCanvasElement) => srcOfCanvas(c, 0, 0, isLive(ctx, c), ctx.ov?.canvas === c ? ctx.ov.dirty : undefined);

function composeItems(ctx: Ctx, acc: Acc, items: Layer[]) {
  for (let i = 0; i < items.length; i++) {
    const base = items[i];
    let j = i + 1;
    while (j < items.length && items[j].clip) j++;
    const clipped = items.slice(i + 1, j).filter((x) => x.visible);
    const orphan = base.clip;
    i = j - 1;
    if (!base.visible) continue;
    if (!clipped.length || base.kind === "adjust" || orphan) {
      drawItem(ctx, acc, base);
      if (orphan || base.kind === "adjust") for (const c of clipped) drawItem(ctx, acc, c);
      continue;
    }
    // a clipping group: the base alone, then each clipped layer cut to the base's pixels
    const T: Acc = { t: target(ctx.w, ctx.h, ctx.f16) };
    drawItem(ctx, T, { ...base, opacity: 1, blend: "source-over" });
    for (const c of clipped) {
      if (c.kind === "adjust") {
        drawItem(ctx, T, c);
        continue;
      }
      const U: Acc = { t: target(ctx.w, ctx.h, ctx.f16) };
      drawItem(ctx, U, { ...c, opacity: 1, blend: "source-over" });
      blendOnto(T, srcOfTgt(U.t), c.opacity, c.blend, null, T.t);
      release(U.t);
    }
    blendOnto(acc, srcOfTgt(T.t), base.opacity, base.blend);
    release(T.t);
  }
}

function maskTex(ctx: Ctx, l: Layer): WebGLTexture | null {
  const ov = ctx.ov;
  const live = ov?.id === l.id && ov.mask;
  const m = layerMask(l, ctx.w, ctx.h, live ? ov.canvas : l.maskOff ? undefined : l.mask);
  if (!m) return null;
  return texOf(m, !!live && m === ov.canvas, live && m === ov.canvas ? ov.dirty : undefined).tex;
}

function drawItem(ctx: Ctx, acc: Acc, l: Layer) {
  const ov = ctx.ov;
  const mask = maskTex(ctx, l);
  if (l.kind === "adjust") {
    if (l.adj) adjustOnto(acc, l.adj, l.opacity, mask);
    return;
  }
  if (l.kind === "group") {
    const kids = ctx.doc.kids(l.id);
    const plain = l.pass && l.opacity >= 1 && !mask && !l.fx && !l.board;
    if (plain) {
      composeItems(ctx, acc, kids);
      return;
    }
    const T: Acc = { t: target(ctx.w, ctx.h, ctx.f16) };
    composeItems(ctx, T, kids);
    if (l.fx && hasFx(l.fx)) {
      // a styled group: its pixels go back to the CPU for the style
      const cut: Acc = { t: target(ctx.w, ctx.h, ctx.f16) };
      blendOnto(cut, srcOfTgt(T.t), 1, "source-over", mask, null, l.board ?? null);
      const c = readBack(cut.t);
      release(cut.t);
      release(T.t);
      drawStyled(ctx, acc, l, c);
      return;
    }
    blendOnto(acc, srcOfTgt(T.t), l.opacity, l.pass ? "source-over" : l.blend, mask, null, l.board ?? null);
    release(T.t);
    return;
  }
  const c = ov?.many?.get(l.id) ?? (ov?.id === l.id && !ov.mask ? ov.canvas : l.canvas);
  const bifR = blendIfOn(l.blendIf);
  const bif = bifR ? blendIfFlat(bifR) : null;
  if (l.knockout) {
    const back = ctx.doc.knockBack(l);
    blendOnto(acc, liveSrc(ctx, c), l.opacity, "knockout", mask, null, null, null, back ? texOf(back).tex : null);
  }
  if (l.fx && hasFx(l.fx)) {
    const mk = layerMask(l, ctx.w, ctx.h, ov?.id === l.id && ov.mask ? ov.canvas : l.maskOff ? undefined : l.mask);
    drawStyled(ctx, acc, l, mk ? maskedPixels(c, mk) : c, bif);
    return;
  }
  blendOnto(acc, liveSrc(ctx, c), l.opacity, l.blend, mask, null, null, bif);
}

function drawStyled(ctx: Ctx, acc: Acc, l: Layer, c: HTMLCanvasElement, bif: number[] | null = null) {
  const parts = partsOf(c, l.fx!);
  if (!parts) return;
  // the parts are worked out again in place around a stroke: only what changed goes to the card again
  const changed = parts.changed;
  parts.changed = null;
  const put = (pc: HTMLCanvasElement, alpha: number, blend: string, b: number[] | null = null) => blendOnto(acc, srcOfCanvas(pc, parts.x, parts.y, true, changed), l.opacity * alpha, blend, null, null, null, b);
  for (const p of parts.under) put(p.c, p.alpha, p.blend);
  // Blend If works on the layer and its inner effects; shadows and outer glows are left as they are
  put(parts.body, 1, l.blend, bif);
  for (const p of parts.over) put(p.c, p.alpha, p.blend, bif);
}

// ------------------------------------------------------------ output


const PRESENT_FS = `
uniform sampler2D uSrc;
uniform int uH, uDither;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 c = texelFetch(uSrc, ivec2(p.x, uH - 1 - p.y), 0);
  if (uDither == 1 && c.a > 0.0) {
    // half a step of noise before the 8-bit output, so smooth gradients do not band
    float n = (hash(gl_FragCoord.xy + 17.0) - 0.5) / 255.0;
    c.rgb = clamp(c.rgb + n * c.a, 0.0, c.a);
  }
  o = c;
}`;

/** Draws a buffer onto the GL canvas (flipped upright); the canvas then works as a drawImage source. */
function present(t: Tgt, dither: boolean) {
  const c = glc!;
  if (c.width !== t.w || c.height !== t.h) {
    c.width = t.w;
    c.height = t.h;
  }
  run(prog("present", PRESENT_FS), null, t.w, t.h, [["uSrc", t.tex]], { uH: t.h, uDither: dither ? 1 : 0 }, ["uH", "uDither"]);
}
/** A float buffer read back into a 16-bit canvas (rows are stored top first; the buffer is premultiplied). */
function readDeep(t: Tgt): HTMLCanvasElement {
  const g = gl!;
  const n = t.w * t.h * 4;
  const f = new Float32Array(n);
  g.bindFramebuffer(g.FRAMEBUFFER, t.fb);
  if (t.f16) g.readPixels(0, 0, t.w, t.h, g.RGBA, g.FLOAT, f);
  else {
    const b = new Uint8Array(n);
    g.readPixels(0, 0, t.w, t.h, g.RGBA, g.UNSIGNED_BYTE, b);
    for (let i = 0; i < n; i++) f[i] = b[i] / 255;
  }
  for (let i = 0; i < n; i += 4) {
    const a = f[i + 3];
    const k = a > 0 ? 255 / a : 0;
    f[i] *= k;
    f[i + 1] *= k;
    f[i + 2] *= k;
    f[i + 3] = a * 255;
  }
  const out = canvas(t.w, t.h, true);
  writePx(out, f, t.w, t.h);
  return out;
}
function readBack(t: Tgt): HTMLCanvasElement {
  // filter results stay 16-bit while a 16-bit document is the active one
  if (deepMode()) return readDeep(t);
  present(t, false);
  const out = canvas(t.w, t.h);
  ctx2d(out).drawImage(glc!, 0, 0);
  return out;
}

/** For each column (`uAxis` 0) or row (1): whether any pixel in it is not transparent, as an 8-bit read would see it. */
const EDGES_FS = `
uniform sampler2D uSrc;
uniform ivec2 uSize;
uniform int uAxis;
void main() {
  int i = int(gl_FragCoord.x);
  float m = 0.0;
  if (uAxis == 0)
    for (int y = 0; y < uSize.y; y++) m = max(m, texelFetch(uSrc, ivec2(i, y), 0).a);
  else
    for (int x = 0; x < uSize.x; x++) m = max(m, texelFetch(uSrc, ivec2(x, i), 0).a);
  o = vec4(m * 255.0 >= 0.5 ? 1.0 : 0.0);
}`;
/**
 * The box around a canvas's pixels that are not fully transparent, worked out on the graphics card: only one byte a
 * column and a row comes back, never the pixels (reading a part of a 16-bit canvas back is slow). null: nothing
 * there; undefined: no graphics card.
 */
export function gpuMaskBounds(c: HTMLCanvasElement): Rect | null | undefined {
  const { width: w, height: h } = c;
  if (!gpuUsable(w, h)) return undefined;
  try {
    const g = gl!;
    const had = texCache.has(c);
    const tex = texOf(c).tex;
    const line = (axis: number, n: number) => {
      const t = target(n, 1, false, false);
      run(prog("edges", EDGES_FS), t.fb, n, 1, [["uSrc", tex]], { uSize: [w, h], uAxis: axis }, ["uSize", "uAxis"]);
      const px = new Uint8Array(n * 4);
      g.readPixels(0, 0, n, 1, g.RGBA, g.UNSIGNED_BYTE, px);
      release(t);
      return px;
    };
    const cols = line(0, w),
      rows = line(1, h);
    if (!had) dropTex(c);
    const first = (px: Uint8Array, n: number) => {
      for (let i = 0; i < n; i++) if (px[i * 4 + 3] > 127) return i;
      return -1;
    };
    const last = (px: Uint8Array, n: number) => {
      for (let i = n - 1; i >= 0; i--) if (px[i * 4 + 3] > 127) return i;
      return -1;
    };
    const x0 = first(cols, w),
      y0 = first(rows, h);
    if (x0 < 0 || y0 < 0) return null;
    return [x0, y0, last(cols, w) - x0 + 1, last(rows, h) - y0 + 1];
  } catch (e) {
    console.warn("GPU bounds failed", e);
    return undefined;
  }
}
/** Forgets a one-off canvas's texture. */
function dropTex(c: HTMLCanvasElement) {
  const e = texCache.get(c);
  if (!e) return;
  gl!.deleteTexture(e.tex);
  texCache.delete(c);
}

/**
 * Magic wand / fill: which pixels are within `uTol` (each channel, 0..255, as getImageData reads it) of the seed
 * pixel. `uBits` 1: 32 pixels a texel, one bit each (the CPU then follows the connected ones); 0: a mask (black, opaque
 * where near).
 */
const NEAR_FS = `
uniform sampler2D uSrc;
uniform ivec2 uSize, uSeed;
uniform float uTol;
uniform int uBits;
vec4 eight(vec4 c) {
  vec3 s = c.a > 0.0 ? clamp(c.rgb / c.a, 0.0, 1.0) : vec3(0.0);
  return floor(vec4(s, c.a) * 255.0 + 0.5);
}
bool near(vec4 a, vec4 b) { return all(lessThanEqual(abs(a - b), vec4(uTol))); }
void main() {
  vec4 seed = eight(texelFetch(uSrc, uSeed, 0));
  ivec2 p = ivec2(gl_FragCoord.xy);
  if (uBits == 0) {
    o = near(eight(texelFetch(uSrc, p, 0)), seed) ? vec4(0.0, 0.0, 0.0, 1.0) : vec4(0.0);
    return;
  }
  vec4 v = vec4(0.0);
  for (int c = 0; c < 4; c++) {
    int b = 0;
    for (int k = 0; k < 8; k++) {
      int x = p.x * 32 + c * 8 + k;
      if (x < uSize.x && near(eight(texelFetch(uSrc, ivec2(x, p.y), 0)), seed)) b |= 1 << k;
    }
    v[c] = float(b) / 255.0;
  }
  o = v;
}`;
/** A target drawn onto a new canvas (the document's depth), through the GL canvas. */
function toCanvas(t: Tgt): HTMLCanvasElement {
  present(t, false);
  const out = canvas(t.w, t.h);
  const x = ctx2d(out);
  x.globalCompositeOperation = "copy";
  x.drawImage(glc!, 0, 0);
  x.globalCompositeOperation = "source-over";
  return out;
}
/**
 * The pixels of `src` near the colour at (x, y). With `bits` the answer is one bit a pixel (row `y` starts at byte
 * `y * rowBytes`, pixel `x` is bit `x & 7` of byte `x >> 3`), for the CPU to follow the connected ones; without, the
 * finished mask canvas. null without a graphics card.
 */
export function gpuNear(src: HTMLCanvasElement, x: number, y: number, tol: number, bits: true): { bits: Uint8Array; rowBytes: number } | null;
export function gpuNear(src: HTMLCanvasElement, x: number, y: number, tol: number, bits: false): HTMLCanvasElement | null;
export function gpuNear(src: HTMLCanvasElement, x: number, y: number, tol: number, bits: boolean): { bits: Uint8Array; rowBytes: number } | HTMLCanvasElement | null {
  const { width: w, height: h } = src;
  if (!gpuUsable(w, h)) return null;
  try {
    const had = texCache.has(src);
    const out = nearOn(texOf(src).tex, w, h, x, y, tol, bits);
    if (!had) dropTex(src);
    return out;
  } catch (e) {
    console.warn("GPU magic wand failed", e);
    return null;
  }
}
/** `gpuNear` over a texture (premultiplied, rows as the canvas's). */
function nearOn(tex: WebGLTexture, w: number, h: number, x: number, y: number, tol: number, bits: boolean): { bits: Uint8Array; rowBytes: number } | HTMLCanvasElement {
  const g = gl!;
  const tw = bits ? Math.ceil(w / 32) : w;
  const t = target(tw, h, false, false);
  try {
    run(prog("near", NEAR_FS), t.fb, tw, h, [["uSrc", tex]], { uSize: [w, h], uSeed: [x, y], uTol: tol, uBits: bits ? 1 : 0 }, ["uSize", "uSeed", "uBits"]);
    if (!bits) return toCanvas(t);
    const px = new Uint8Array(tw * h * 4);
    g.readPixels(0, 0, tw, h, g.RGBA, g.UNSIGNED_BYTE, px);
    return { bits: px, rowBytes: tw * 4 };
  } finally {
    release(t);
  }
}
/**
 * `gpuNear` over the whole picture, composited on the card and compared there. For a 16-bit document: flattening
 * read the picture back in floats and sent it to the card again (0.54 s for "Grow" at 4000²). Null when the card
 * cannot.
 */
export function gpuNearComposed(doc: PaintDoc, x: number, y: number, tol: number, bits: true): { bits: Uint8Array; rowBytes: number } | null;
export function gpuNearComposed(doc: PaintDoc, x: number, y: number, tol: number, bits: false): HTMLCanvasElement | null;
export function gpuNearComposed(doc: PaintDoc, x: number, y: number, tol: number, bits: boolean): { bits: Uint8Array; rowBytes: number } | HTMLCanvasElement | null {
  const w = doc.w,
    h = doc.h;
  if (!gpuUsable(w, h)) return null;
  let acc: Acc | null = null;
  try {
    frame++;
    const f16 = gpuState.float && w * h * 8 * 6 < 2.5e9;
    acc = { t: target(w, h, f16) };
    composeItems({ doc, ov: undefined, w, h, f16 }, acc, doc.kids(undefined));
    return nearOn(acc.t.tex, w, h, x, y, tol, bits);
  } catch (e) {
    console.warn("GPU magic wand on the picture failed", e);
    return null;
  } finally {
    if (acc) release(acc.t);
    trimTextures();
  }
}

const MASK_FS = `
uniform sampler2D uM;
void main() { o = texelFetch(uM, ivec2(gl_FragCoord.xy), 0).r > 0.0 ? vec4(0.0, 0.0, 0.0, 1.0) : vec4(0.0); }`;
/** A mask canvas (black, opaque where `m` is not 0; one byte a pixel, rows top first) made on the graphics card; null without one. */
export function gpuMaskOf(m: Uint8Array, w: number, h: number): HTMLCanvasElement | null {
  if (!gpuUsable(w, h)) return null;
  const g = gl!;
  let tex: WebGLTexture | null = null;
  try {
    tex = g.createTexture()!;
    g.bindTexture(g.TEXTURE_2D, tex);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.NEAREST);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.NEAREST);
    g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, false);
    g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    g.pixelStorei(g.UNPACK_ALIGNMENT, 1);
    g.texImage2D(g.TEXTURE_2D, 0, g.R8, w, h, 0, g.RED, g.UNSIGNED_BYTE, m);
    g.pixelStorei(g.UNPACK_ALIGNMENT, 4);
    const t = target(w, h, false, false);
    try {
      run(prog("maskOf", MASK_FS), t.fb, w, h, [["uM", tex]], {});
      return toCanvas(t);
    } finally {
      release(t);
    }
  } catch (e) {
    console.warn("GPU mask failed", e);
    g.pixelStorei(g.UNPACK_ALIGNMENT, 4);
    return null;
  } finally {
    if (tex) g.deleteTexture(tex);
  }
}

/** Whether the GPU path can take a picture of this size. */
export function gpuUsable(w: number, h: number): boolean {
  if (!gpuState.enabled) return false;
  const g = init();
  return !!g && w <= gpuState.maxSize && h <= gpuState.maxSize;
}

/**
 * Composites `items` (siblings, bottom first; groups pull in their children from the document) and returns the GL
 * canvas holding the result, or null when the GPU cannot do it (the caller then uses the CPU path).
 */
export function gpuCompose(doc: PaintDoc, items: Layer[], ov?: Override, deep = false, region?: Rect): HTMLCanvasElement | null {
  const w = doc.w,
    h = doc.h;
  if (!gpuUsable(w, h)) return null;
  const g = gl!;
  // with `region` only that rectangle of the result is worked out (the rest of the returned canvas is left as it
  // was); layer styles are made on the CPU from whole buffers, so with any of them everything is
  const r = region && !deep && !doc.layers.some((l) => l.visible && l.fx && hasFx(l.fx)) ? clampRect(region, w, h) : null;
  if (region && r && (r[2] <= 0 || r[3] <= 0)) return glc;
  try {
    frame++;
    // 16-bit float buffers unless they would take too much video memory (8 bytes a pixel, a few buffers alive)
    const f16 = gpuState.float && w * h * 8 * 6 < 2.5e9;
    const ctx: Ctx = { doc, ov, w, h, f16 };
    // buffers keep canvas row 0 at fragment row 0; the GL canvas is upright
    if (r) {
      g.enable(g.SCISSOR_TEST);
      g.scissor(r[0], r[1], r[2], r[3]);
    }
    const acc: Acc = { t: target(w, h, f16) };
    composeItems(ctx, acc, items);
    // a 16-bit result is read back in floats (slower: flattening, export); the screen takes the dithered 8 bits
    let out: HTMLCanvasElement = glc!;
    if (deep) out = readDeep(acc.t);
    else {
      if (r) g.scissor(r[0], h - r[1] - r[3], r[2], r[3]);
      present(acc.t, f16);
    }
    release(acc.t);
    trimTextures();
    return out;
  } catch (e) {
    console.warn("GPU compositing failed, using the CPU", e);
    gpuState.error = String(e);
    gpuState.enabled = false;
    return null;
  } finally {
    if (r) g.disable(g.SCISSOR_TEST);
  }
}
/**
 * One rectangle of what `gpuCompose` just put on the GL canvas, as ImageData (`r` within the picture, whole pixels).
 * Reading only the part is far quicker than drawing the GL canvas into a canvas kept in memory, which reads it all.
 */
export function gpuReadPart(r: Rect): ImageData | null {
  if (!gl || !glc || lost) return null;
  return readRect(null, glc.height, r);
}
/** A rectangle of an upright buffer (`fb`, null: the GL canvas, `H` rows high), unpremultiplied, rows top first. */
function readRect(fb: WebGLFramebuffer | null, H: number, r: Rect): ImageData | null {
  const g = gl!;
  const [x, y, w, h] = r;
  if (w <= 0 || h <= 0) return null;
  const raw = new Uint8Array(w * h * 4);
  // the buffer is upright, its rows counted from the bottom
  g.bindFramebuffer(g.FRAMEBUFFER, fb);
  g.readPixels(x, H - y - h, w, h, g.RGBA, g.UNSIGNED_BYTE, raw);
  const out = new ImageData(w, h);
  const o = out.data,
    row = w * 4;
  for (let j = 0; j < h; j++) {
    const s0 = (h - 1 - j) * row,
      d0 = j * row;
    for (let i = 0; i < row; i += 4) {
      const a = raw[s0 + i + 3];
      // stored premultiplied; ImageData is not
      const k = a ? 255 / a : 0;
      o[d0 + i] = raw[s0 + i] * k + 0.5;
      o[d0 + i + 1] = raw[s0 + i + 1] * k + 0.5;
      o[d0 + i + 2] = raw[s0 + i + 2] * k + 0.5;
      o[d0 + i + 3] = a;
    }
  }
  return out;
}
// ------------------------------------------------------------ the screen's picture

/**
 * The picture as the stage shows it (8-bit, dithered, premultiplied, rows upright like the GL canvas), kept on the
 * card between frames: a stroke redoes only its rectangle, and the stage is drawn from it without reading it back.
 */
let viewT: Tgt | null = null;
function dropView() {
  if (viewT && gl) {
    gl.deleteTexture(viewT.tex);
    gl.deleteFramebuffer(viewT.fb);
  }
  viewT = null;
}
/** Whether the card holds a picture of this size for the stage (false: compose it in full first). */
export const gpuViewReady = (w: number, h: number) => !!viewT && !lost && viewT.w === w && viewT.h === h;
/**
 * Composites the document for the stage into the picture kept on the card (with `region` only that rectangle;
 * the rest stays as it was). False when the GPU cannot: the caller composes on the CPU.
 */
export function gpuComposeView(doc: PaintDoc, items: Layer[], ov?: Override, region?: Rect): boolean {
  const w = doc.w,
    h = doc.h;
  if (!gpuUsable(w, h)) return false;
  const g = gl!;
  if (!gpuViewReady(w, h)) {
    dropView();
    viewT = target(w, h, false);
    region = undefined;
  }
  // layer styles are made on the CPU from whole buffers, so with any of them everything is redone
  const r = region && !doc.layers.some((l) => l.visible && l.fx && hasFx(l.fx)) ? clampRect(region, w, h) : null;
  if (region && r && (r[2] <= 0 || r[3] <= 0)) return true;
  try {
    frame++;
    const f16 = gpuState.float && w * h * 8 * 6 < 2.5e9;
    const ctx: Ctx = { doc, ov, w, h, f16 };
    if (r) {
      g.enable(g.SCISSOR_TEST);
      g.scissor(r[0], r[1], r[2], r[3]);
    }
    const acc: Acc = { t: target(w, h, f16) };
    composeItems(ctx, acc, items);
    if (r) g.scissor(r[0], h - r[1] - r[3], r[2], r[3]);
    run(prog("present", PRESENT_FS), viewT!.fb, w, h, [["uSrc", acc.t.tex]], { uH: h, uDither: f16 ? 1 : 0 }, ["uH", "uDither"]);
    release(acc.t);
    trimTextures();
    return true;
  } catch (e) {
    console.warn("GPU compositing failed, using the CPU", e);
    gpuState.error = String(e);
    gpuState.enabled = false;
    dropView();
    return false;
  } finally {
    if (r) g.disable(g.SCISSOR_TEST);
  }
}

const STAGE_FS = `
uniform sampler2D uSrc;
uniform vec2 uDoc, uOrg;
uniform float uK, uRot, uOutH;
uniform int uNearest;
vec2 toDoc(vec2 s) {
  vec2 d = s - uOrg;
  float c = cos(uRot), n = sin(uRot);
  return vec2(c * d.x + n * d.y, -n * d.x + c * d.y) / uK;
}
vec4 at(vec2 d) {
  if (d.x < 0.0 || d.y < 0.0 || d.x >= uDoc.x || d.y >= uDoc.y) return vec4(0.0);
  return texture(uSrc, vec2(d.x / uDoc.x, 1.0 - d.y / uDoc.y));
}
void main() {
  // device pixels, counted from the top left
  vec2 s = vec2(gl_FragCoord.x, uOutH - gl_FragCoord.y);
  if (uNearest == 1) {
    vec2 d = floor(toDoc(s));
    o = d.x < 0.0 || d.y < 0.0 || d.x >= uDoc.x || d.y >= uDoc.y ? vec4(0.0) : texelFetch(uSrc, ivec2(d.x, uDoc.y - 1.0 - d.y), 0);
    return;
  }
  // zoomed out: several filtered taps over the screen pixel, so detail does not shimmer
  int n = int(clamp(ceil(0.5 / uK), 1.0, 8.0));
  vec4 sum = vec4(0.0);
  for (int j = 0; j < n; j++)
    for (int i = 0; i < n; i++) sum += at(toDoc(s + (vec2(i, j) + 0.5) / float(n) - 0.5));
  o = sum / float(n * n);
}`;
/**
 * Draws the picture kept on the card onto the GL canvas at screen size: `ox`, `oy` where the picture's corner lands
 * and `k` screen pixels a picture pixel, all in device pixels, turned by `rot`. Returns the GL canvas (a drawImage
 * source until the next GPU call), or null when there is no picture on the card.
 */
export function gpuStage(cw: number, ch: number, ox: number, oy: number, k: number, rot: number, nearest: boolean): HTMLCanvasElement | null {
  if (!viewT || lost || !gl || cw <= 0 || ch <= 0) return null;
  try {
    const c = glc!;
    if (c.width !== cw || c.height !== ch) {
      c.width = cw;
      c.height = ch;
    }
    run(prog("stage", STAGE_FS), null, cw, ch, [["uSrc", viewT.tex]], { uDoc: [viewT.w, viewT.h], uOrg: [ox, oy], uK: k, uRot: rot, uOutH: ch, uNearest: nearest ? 1 : 0 }, ["uNearest"]);
    return c;
  } catch (e) {
    console.warn("GPU stage failed", e);
    return null;
  }
}
/** One rectangle of the picture kept on the card, as ImageData (`r` within the picture, whole pixels). */
export function gpuReadView(r: Rect): ImageData | null {
  if (!viewT || lost || !gl) return null;
  return readRect(viewT.fb, viewT.h, r);
}

/** framebuffer for reading a layer's texture back */
let readFb: WebGLFramebuffer | null = null;
/**
 * A few pixels of a layer, from its copy on the card (the one the compositor keeps): RGBA, not premultiplied, 0..255
 * (with fractions from a 16-bit layer). The first getImageData on a 16-bit canvas took 0.66 s on a 4000² layer,
 * however few pixels it asked for. Null when the card cannot.
 */
export function gpuReadLayer(c: HTMLCanvasElement, r: Rect): Float32Array | null {
  const [x, y, w, h] = clampRect(r, c.width, c.height);
  if (w <= 0 || h <= 0 || !gl || lost || !gpuUsable(c.width, c.height)) return null;
  const g = gl;
  try {
    const e = texOf(c);
    const deep = e.bpp === 8;
    readFb ??= g.createFramebuffer();
    g.bindFramebuffer(g.FRAMEBUFFER, readFb);
    g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, e.tex, 0);
    if (g.checkFramebufferStatus(g.FRAMEBUFFER) !== g.FRAMEBUFFER_COMPLETE) return null;
    // the texture's rows run as the canvas's (sent without flipping): row y is canvas row y
    const out = new Float32Array(w * h * 4);
    if (deep) g.readPixels(x, y, w, h, g.RGBA, g.FLOAT, out);
    else {
      const raw = new Uint8Array(w * h * 4);
      g.readPixels(x, y, w, h, g.RGBA, g.UNSIGNED_BYTE, raw);
      for (let i = 0; i < raw.length; i++) out[i] = raw[i] / 255;
    }
    // stored premultiplied, 0..1
    for (let i = 0; i < out.length; i += 4) {
      const a = out[i + 3];
      const k = a > 0 ? 255 / a : 0;
      out[i] *= k;
      out[i + 1] *= k;
      out[i + 2] *= k;
      out[i + 3] = a * 255;
    }
    return out;
  } catch (err) {
    console.warn("reading a layer from the card failed", err);
    return null;
  } finally {
    g.bindFramebuffer(g.FRAMEBUFFER, null);
  }
}

/** A rectangle cut to the picture, on whole pixels. */
function clampRect(r: Rect, w: number, h: number): Rect {
  const x = Math.max(0, Math.floor(r[0])),
    y = Math.max(0, Math.floor(r[1]));
  return [x, y, Math.min(w, Math.ceil(r[0] + r[2])) - x, Math.min(h, Math.ceil(r[1] + r[3])) - y];
}

// ------------------------------------------------------------ filters

/** Shared header of filter shaders: the source, its size, pixel coordinates top-down. */
const FLT_HEAD = `
uniform sampler2D uSrc;
uniform vec2 uSize;
uniform int uFlip;
uniform float uV[8];
vec2 px() { return vec2(gl_FragCoord.x, uFlip == 1 ? uSize.y - gl_FragCoord.y : gl_FragCoord.y); }
vec4 at(vec2 p) { return texture(uSrc, p / uSize); }
vec4 atClamp(vec2 p) { return texture(uSrc, clamp(p, vec2(0.5), uSize - 0.5) / uSize); }
vec4 atOrNone(vec2 p) {
  if (p.x < 0.0 || p.y < 0.0 || p.x > uSize.x || p.y > uSize.y) return vec4(0.0);
  return texture(uSrc, p / uSize);
}
vec4 unp(vec4 c) { return c.a > 0.0 ? vec4(c.rgb / c.a, c.a) : vec4(0.0); }
vec4 pre(vec4 c) { return vec4(clamp(c.rgb, 0.0, 1.0) * c.a, c.a); }
`;

/** Inverse mappings (distortions): the output pixel takes the source at `src(p)`. */
const REMAP: Partial<Record<string, string>> = {
  spherize: `
  vec2 c = uSize / 2.0; vec2 d = p - c; float r = length(d); float rad = min(c.x, c.y); float amt = uV[0];
  if (r >= rad || r == 0.0) return p;
  float n = r / rad;
  float sr = amt >= 0.0 ? asin(n) / 1.5707963 * rad : sin(n * 1.5707963) * rad;
  return c + d * ((r + (sr - r) * abs(amt)) / r);`,
  twirl: `
  vec2 c = uSize / 2.0; vec2 d = p - c; float r = length(d); float rad = min(c.x, c.y);
  if (r >= rad) return p;
  float a = atan(d.y, d.x) + uV[0] * pow(1.0 - r / rad, 2.0);
  return c + vec2(cos(a), sin(a)) * r;`,
  pinch: `
  vec2 c = uSize / 2.0; vec2 d = p - c; float r = length(d); float rad = min(c.x, c.y);
  if (r >= rad || r == 0.0) return p;
  return c + d * pow(sin(1.5707963 * (r / rad)), -uV[0] * 0.9);`,
  wave: `return p + uV[1] * vec2(sin(6.2831853 * p.y / uV[0]), sin(6.2831853 * p.x / uV[0]));`,
  ripple: `return p + uV[0] * vec2(sin(6.2831853 * p.y / uV[1]), cos(6.2831853 * p.x / uV[1]));`,
  polar0: `
  vec2 c = uSize / 2.0; vec2 d = p - c; float rad = min(c.x, c.y);
  float a = (atan(d.x, -d.y) + 3.1415927) / 6.2831853; float r = length(d) / rad;
  if (r > 1.0) return vec2(-1.0);
  return vec2(a * uSize.x, r * uSize.y);`,
  polar1: `
  vec2 c = uSize / 2.0; float rad = min(c.x, c.y);
  float a = p.x / uSize.x * 6.2831853 - 3.1415927; float r = p.y / uSize.y * rad;
  return c + vec2(sin(a) * r, -cos(a) * r);`,
};
const remapFs = (body: string) => `${FLT_HEAD}
vec2 srcOf(vec2 p) {${body}
}
void main() { o = atOrNone(srcOf(px())); }`;

/** Single-pass filters on the colour (straight alpha in `c`). */
const POINT: Partial<Record<string, string>> = {
  solarize: `c.rgb = mix(c.rgb, 1.0 - c.rgb, step(0.5, c.rgb + 0.002));`,
  addNoise: `
  float m = (hash(p * 1.37 + uV[2]) - 0.5) * uV[0];
  vec3 cn = vec3(hash(p + 3.1 + uV[2]), hash(p + 7.7 + uV[2]), hash(p + 11.3 + uV[2])) - 0.5;
  c.rgb += m * (1.0 - uV[1]) + cn * uV[0] * uV[1];`,
  clouds: `
  float n = 0.0, amp = 0.5, f = 1.0 / uV[0];
  for (int k = 0; k < 6; k++) {
    vec2 q = p * f + float(k) * 17.0 + uV[1] * 3.0;
    vec2 i = floor(q), t = fract(q); t = t * t * (3.0 - 2.0 * t);
    float a = hash(i), b = hash(i + vec2(1, 0)), cc = hash(i + vec2(0, 1)), dd = hash(i + vec2(1, 1));
    n += (a + (b - a) * t.x + (cc - a) * t.y + (a - b - cc + dd) * t.x * t.y) * amp;
    amp *= 0.5; f *= 2.0;
  }
  c = vec4(mix(vec3(uV[2], uV[3], uV[4]), vec3(uV[5], uV[6], uV[7]), n), 1.0);`,
  emboss: `
  vec2 dd = vec2(uV[0], uV[1]);
  float l1 = lumW(unp(atClamp(p + dd)).rgb), l2 = lumW(unp(atClamp(p - dd)).rgb);
  c.rgb = vec3(0.5 + (l1 - l2) * uV[2]);`,
  findEdges: `
  vec3 gx = unp(atClamp(p + vec2(1, -1))).rgb + 2.0 * unp(atClamp(p + vec2(1, 0))).rgb + unp(atClamp(p + vec2(1, 1))).rgb
          - unp(atClamp(p + vec2(-1, -1))).rgb - 2.0 * unp(atClamp(p + vec2(-1, 0))).rgb - unp(atClamp(p + vec2(-1, 1))).rgb;
  vec3 gy = unp(atClamp(p + vec2(-1, 1))).rgb + 2.0 * unp(atClamp(p + vec2(0, 1))).rgb + unp(atClamp(p + vec2(1, 1))).rgb
          - unp(atClamp(p + vec2(-1, -1))).rgb - 2.0 * unp(atClamp(p + vec2(0, -1))).rgb - unp(atClamp(p + vec2(1, -1))).rgb;
  c.rgb = 1.0 - min(vec3(1.0), sqrt(gx * gx + gy * gy) * 0.5);`,
  lensCorrection: `
  vec2 ctr = uSize / 2.0; float R = length(ctr);
  vec2 n = (p - ctr) / R; float r2 = dot(n, n); float f = 1.0 + uV[0] * r2;
  vec3 col;
  for (int k = 0; k < 3; k++) {
    float fc = f * (1.0 + float(k - 1) * uV[2] * r2 * 40.0);
    col[k] = unp(atClamp(ctr + n * fc * R))[k];
  }
  vec4 base = atClamp(ctr + n * f * R);
  c = vec4(col * (1.0 + uV[1] * r2 * 1.6), base.a);`,
};
const pointFs = (body: string) => `${FLT_HEAD}
void main() {
  vec2 p = px();
  vec4 c = unp(at(p));
  ${body}
  o = pre(c);
}`;

/** Many-tap averages along a line, an arc or a ray (premultiplied, so transparent pixels weigh nothing). */
const TAPS_FS = `${FLT_HEAD}
uniform int uKind, uN;
void main() {
  vec2 p = px();
  vec4 s = vec4(0.0);
  for (int k = 0; k < 256; k++) {
    if (k >= uN) break;
    float t = uN > 1 ? float(k) / float(uN - 1) : 0.5;
    vec2 q;
    if (uKind == 0) q = p + vec2(cos(uV[0]), -sin(uV[0])) * (t - 0.5) * uV[1];
    else if (uKind == 1) {
      vec2 c = vec2(uV[1], uV[2]); float a = (t - 0.5) * uV[0]; vec2 d = p - c;
      q = c + vec2(cos(a) * d.x + sin(a) * d.y, -sin(a) * d.x + cos(a) * d.y);
    } else if (uKind == 2) {
      vec2 c = vec2(uV[1], uV[2]); q = c + (p - c) / (1.0 + t * uV[0]);
    } else {
      // a disc (Vogel's spiral): the lens blur's bokeh
      float a = float(k) * 2.3999632;
      q = p + vec2(cos(a), sin(a)) * sqrt((float(k) + 0.5) / float(uN)) * uV[0];
    }
    s += atOrNone(q);
  }
  o = s / float(uN);
}`;

/** One direction of a separable pass: 0 = box, 1 = min, 2 = max, 3 = edge-keeping (surface) blur. */
const SEP_FS = `${FLT_HEAD}
uniform int uKind, uR;
uniform vec2 uDir;
void main() {
  vec2 p = px();
  vec4 c0 = at(p);
  vec4 u0 = unp(c0);
  vec4 acc = vec4(0.0); float wsum = 0.0;
  vec3 mn = vec3(1e9), mx = vec3(-1e9);
  for (int k = -128; k <= 128; k++) {
    if (k < -uR || k > uR) continue;
    vec2 q = p + uDir * float(k);
    if (q.x < 0.0 || q.y < 0.0 || q.x > uSize.x || q.y > uSize.y) continue;
    vec4 c = at(q);
    if (uKind == 0) { acc += c; wsum += 1.0; }
    else if (uKind == 4) acc += c * exp(-float(k * k) / (2.0 * uV[0] * uV[0]));
    else if (uKind == 3) {
      vec4 u = unp(c);
      float d = dot(abs(u.rgb - u0.rgb), vec3(255.0));
      float wt = max(0.0, 1.0 - d / (uV[0] * 2.5));
      acc += vec4(u.rgb * wt, 0.0); wsum += wt;
    } else { vec3 u = unp(c).rgb; mn = min(mn, u); mx = max(mx, u); }
  }
  if (uKind == 0) o = acc / max(wsum, 1.0);
  // gaussian as the canvas's blur(): nothing beyond the edges, the weights over the whole kernel
  else if (uKind == 4) o = acc / uV[1];
  else if (uKind == 3) o = pre(vec4(acc.rgb / max(wsum, 1e-6), u0.a));
  else o = pre(vec4(uKind == 1 ? mn : mx, u0.a));
}`;

/** Unsharp mask, high pass and friends: the picture against a blurred copy. */
const DETAIL_FS = `${FLT_HEAD}
uniform sampler2D uBlur;
uniform int uKind;
void main() {
  vec2 p = px();
  vec4 c = unp(at(p));
  vec4 b = unp(texture(uBlur, p / uSize));
  vec3 d = (c.rgb - (b.a > 0.0 ? b.rgb : c.rgb)) * 255.0;
  if (uKind == 0) c.rgb += mix(vec3(0.0), d * uV[0], step(uV[1], abs(d))) / 255.0;
  else c.rgb = 0.5 + d / 255.0;
  o = pre(c);
}`;

/** As DETAIL_FS with the roles turned round: the chain holds the blurred copy, `uOrig` the picture. */
const DETAIL_ON_BLUR_FS = `${FLT_HEAD}
uniform sampler2D uOrig;
uniform int uKind;
void main() {
  vec2 p = px();
  vec4 c = unp(texture(uOrig, p / uSize));
  vec4 b = unp(at(p));
  vec3 d = (c.rgb - (b.a > 0.0 ? b.rgb : c.rgb)) * 255.0;
  if (uKind == 0) c.rgb += mix(vec3(0.0), d * uV[0], step(uV[1], abs(d))) / 255.0;
  else c.rgb = 0.5 + d / 255.0;
  o = pre(c);
}`;

const GAMMA_FS = `${FLT_HEAD}
void main() { vec4 c = unp(at(px())); c.rgb = pow(c.rgb, vec3(uV[0])); o = pre(c); }`;

/**
 * Median per channel over a (2r+1)² window with edges clamped, as the CPU's: for each channel the smallest bin with
 * more than half the window at or below it, found by halving the range (8 steps; 12 with 16-bit bins of 1/16).
 * `uThr` ≥ 0: dust & scratches, only pixels that far from the median change.
 */
const MEDIAN_FS = `${FLT_HEAD}
uniform int uR, uQ;
uniform float uThr;
vec3 val(ivec2 q) {
  vec4 c = texelFetch(uSrc, clamp(q, ivec2(0), ivec2(uSize) - 1), 0);
  return c.a > 0.0 ? c.rgb / c.a : vec3(0.0);
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  int side = 2 * uR + 1;
  float hn = float((side * side) >> 1);
  float q = float(uQ);
  vec3 lo = vec3(0.0), hi = vec3(255.0 * q);
  int steps = uQ > 1 ? 12 : 8;
  for (int k = 0; k < steps; k++) {
    vec3 mid = floor((lo + hi) * 0.5);
    vec3 cnt = vec3(0.0);
    for (int dy = -uR; dy <= uR; dy++)
      for (int dx = -uR; dx <= uR; dx++) cnt += step(floor(clamp(val(p + ivec2(dx, dy)) * 255.0, 0.0, 255.0) * q + 0.5), mid);
    vec3 up = vec3(greaterThan(cnt, vec3(hn)));
    hi = mix(hi, mid, up);
    lo = mix(mid + 1.0, lo, up);
  }
  vec3 m = lo / q;
  vec4 s = texelFetch(uSrc, p, 0);
  vec3 sv = s.a > 0.0 ? s.rgb / s.a * 255.0 : vec3(0.0);
  vec3 r = uThr < 0.0 ? m : mix(sv, m, vec3(greaterThan(abs(sv - m), vec3(uThr))));
  o = vec4(clamp(r / 255.0, 0.0, 1.0) * s.a, s.a);
}`;
/** Some of the original back over a smoothed picture (reduce noise's detail). */
const MIXBACK_FS = `${FLT_HEAD}
uniform sampler2D uOrig;
void main() {
  vec4 a = unp(at(px()));
  vec4 b = unp(texture(uOrig, px() / uSize));
  o = pre(vec4(a.rgb + (b.rgb - a.rgb) * uV[0], a.a));
}`;

/** A canvas through a filter shader chain; returns a new 2D canvas. */
class FChain {
  w: number;
  h: number;
  cur: Src;
  own: Tgt | null = null;
  constructor(private src: HTMLCanvasElement) {
    this.w = src.width;
    this.h = src.height;
    this.cur = srcOfCanvas(src, 0, 0, true);
  }
  pass(fsKey: string, fs: string, uni: Record<string, Uni>, ints: string[] = [], extra: [string, WebGLTexture | null, (3 | 2)?][] = []) {
    const out = target(this.w, this.h, gpuState.float, false);
    const v = (uni.uV as number[] | undefined) ?? [];
    run(prog(fsKey, fs), out.fb, this.w, this.h, [["uSrc", this.cur.tex], ...extra], { ...uni, uV: [...v, 0, 0, 0, 0, 0, 0, 0, 0].slice(0, 8), uSize: [this.w, this.h], uFlip: 0 }, ["uFlip", ...ints]);
    if (this.own) release(this.own);
    this.own = out;
    this.cur = srcOfTgt(out);
    return this;
  }
  /**
   * Like `pass`, drawn in strips of `rows` rows with a flush after each, so a heavy shader on a big picture never
   * keeps the card busy long enough for Windows to reset it.
   */
  strips(fsKey: string, fs: string, uni: Record<string, Uni>, ints: string[], rows: number) {
    const g = gl!;
    const out = target(this.w, this.h, gpuState.float, false);
    const v = (uni.uV as number[] | undefined) ?? [];
    const pr = prog(fsKey, fs);
    g.enable(g.SCISSOR_TEST);
    try {
      for (let y = 0; y < this.h; y += rows) {
        g.scissor(0, y, this.w, Math.min(rows, this.h - y));
        run(pr, out.fb, this.w, this.h, [["uSrc", this.cur.tex]], { ...uni, uV: [...v, 0, 0, 0, 0, 0, 0, 0, 0].slice(0, 8), uSize: [this.w, this.h], uFlip: 0 }, ["uFlip", ...ints]);
        g.flush();
      }
    } finally {
      g.disable(g.SCISSOR_TEST);
    }
    if (this.own) release(this.own);
    this.own = out;
    this.cur = srcOfTgt(out);
    return this;
  }
  /** The current result, kept past the next pass (`release` it when done); null while it is still the source. */
  keep(): Tgt | null {
    const t = this.own;
    this.own = null;
    return t;
  }
  /**
   * A gaussian blur like the canvas's `blur(sigma px)` (transparent beyond the edges) in two passes, or false when
   * the kernel is too wide for one pass (3 sigma over 128 pixels).
   */
  gauss(sigma: number): boolean {
    const r = Math.ceil(sigma * 3);
    if (r > 128) return false;
    if (sigma <= 0) return true;
    let sum = 0;
    for (let k = -r; k <= r; k++) sum += Math.exp(-(k * k) / (2 * sigma * sigma));
    for (const dir of [[1, 0], [0, 1]]) this.pass("sep", SEP_FS, { uKind: 4, uR: r, uDir: dir, uV: [sigma, sum] }, ["uKind", "uR"]);
    return true;
  }
  /** Lets go of the source's texture (filters run on big one-off canvases). */
  drop() {
    if (this.own) release(this.own);
    this.own = null;
    const e = texCache.get(this.src);
    if (e) {
      gl!.deleteTexture(e.tex);
      texCache.delete(this.src);
    }
  }
  done(): HTMLCanvasElement {
    const t = this.own!;
    const out = readBack(t);
    release(t);
    this.own = null;
    this.drop();
    return out;
  }
}

// ------------------------------------------------------------ corrections applied to a canvas

/** Per-channel tone tables (rows red, green, blue; `uTabN` entries over 0..1, looked up between entries as the CPU does). */
const TONE_FS = `${FLT_HEAD}
uniform highp sampler2D uTab;
uniform int uTabN;
float tone(float v, int ch) {
  float p = clamp(v, 0.0, 1.0) * float(uTabN - 1);
  int j = min(uTabN - 2, int(p));
  return mix(texelFetch(uTab, ivec2(j, ch), 0).r, texelFetch(uTab, ivec2(j + 1, ch), 0).r, p - float(j));
}
void main() {
  vec4 c = unp(at(px()));
  if (c.a <= 0.0) { o = vec4(0.0); return; }
  o = pre(vec4(tone(c.r, 0), tone(c.g, 1), tone(c.b, 2), c.a));
}`;
/**
 * Any other correction through a fine 3D colour table; threshold, vibrance and hue/saturation worked out per pixel
 * with the CPU's formulas (a table bends their hue edges by several levels).
 */
const CLUT_FS = `${FLT_HEAD}
uniform highp sampler3D uLut;
uniform int uKind;
uniform float uN;
vec3 rgb2hsl(vec3 c) {
  float mx = max(c.r, max(c.g, c.b)), mn = min(c.r, min(c.g, c.b));
  float l = (mx + mn) * 0.5;
  if (mx == mn) return vec3(0.0, 0.0, l);
  float d = mx - mn;
  float s = l > 0.5 ? d / (2.0 - mx - mn) : d / (mx + mn);
  float h = mx == c.r ? (c.g - c.b) / d + (c.g < c.b ? 6.0 : 0.0) : mx == c.g ? (c.b - c.r) / d + 2.0 : (c.r - c.g) / d + 4.0;
  return vec3(h * 60.0, s, l);
}
float hue2(float p, float q, float t) {
  if (t < 0.0) t += 1.0;
  if (t > 1.0) t -= 1.0;
  if (t < 1.0 / 6.0) return p + (q - p) * 6.0 * t;
  if (t < 0.5) return q;
  if (t < 2.0 / 3.0) return p + (q - p) * (2.0 / 3.0 - t) * 6.0;
  return p;
}
vec3 hsl2rgb(float h, float s, float l) {
  if (s <= 0.0) return vec3(l);
  float q = l < 0.5 ? l * (1.0 + s) : l + s - l * s;
  float p = 2.0 * l - q;
  float k = mod(mod(h, 360.0) + 360.0, 360.0) / 360.0;
  return vec3(hue2(p, q, k + 1.0 / 3.0), hue2(p, q, k), hue2(p, q, k - 1.0 / 3.0));
}
void main() {
  vec4 c = unp(at(px()));
  if (c.a <= 0.0) { o = vec4(0.0); return; }
  vec3 a;
  if (uKind == 1) a = vec3(lumW(c.rgb) * 255.0 >= uV[0] ? 1.0 : 0.0);
  else if (uKind == 2) {
    float mx = max(c.r, max(c.g, c.b)), mn = min(c.r, min(c.g, c.b));
    float s0 = mx > 0.0 ? (mx - mn) / mx : 0.0;
    float skin = c.r > c.g && c.g > c.b ? 0.5 : 1.0;
    float k = 1.0 + uV[1] + uV[0] * (1.0 - s0) * skin * (uV[0] > 0.0 ? 1.5 : 1.0);
    float L = lumW(c.rgb);
    a = L + (c.rgb - L) * k;
  } else if (uKind == 3) {
    vec3 x = rgb2hsl(c.rgb);
    float hh = x.x, s = x.y, l = x.z, ds = uV[1], dl = uV[2];
    if (uV[3] != 0.0) {
      hh = mod(mod(uV[0], 360.0) + 360.0, 360.0);
      s = clamp((ds + 1.0) * 0.25, 0.0, 1.0);
    } else {
      hh += uV[0];
      s = clamp(ds >= 0.0 ? s + (1.0 - s) * ds * s * 1.5 + s * ds * 0.5 : s * (1.0 + ds), 0.0, 1.0);
    }
    l = dl >= 0.0 ? l + (1.0 - l) * dl : l * (1.0 + dl);
    a = hsl2rgb(hh, s, l);
  } else a = texture(uLut, c.rgb * ((uN - 1.0) / uN) + 0.5 / uN).rgb;
  o = pre(vec4(a, c.a));
}`;
/** Entries a side of the colour table for corrections applied to pixels (finer than the adjustment layers' preview). */
const CLUT_N = 65;
function toneTex(f: [ToneFn, ToneFn, ToneFn], n: number): WebGLTexture {
  const g = gl!;
  const data = new Float32Array(n * 3);
  f.forEach((fn, c) => {
    const t = tableOf(fn, n);
    for (let i = 0; i < n; i++) data[c * n + i] = t[i] / 255;
  });
  const tex = g.createTexture()!;
  g.bindTexture(g.TEXTURE_2D, tex);
  g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.NEAREST);
  g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.NEAREST);
  g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, false);
  g.pixelStorei(g.UNPACK_ROW_LENGTH, 0);
  g.pixelStorei(g.UNPACK_SKIP_PIXELS, 0);
  g.pixelStorei(g.UNPACK_SKIP_ROWS, 0);
  g.texImage2D(g.TEXTURE_2D, 0, g.R32F, n, 3, 0, g.RED, g.FLOAT, data);
  return tex;
}
/**
 * A correction applied to a canvas on the graphics card (a new canvas), or null without one. Tone corrections use
 * the same tables as the CPU, threshold, vibrance and hue/saturation the same formulas; the rest go through a
 * 65-entry 3D colour table (within a level or so of the CPU).
 */
export function gpuAdj(src: HTMLCanvasElement, a0: Adj): HTMLCanvasElement | null {
  const { width: w, height: h } = src;
  if (!w || !h || !gpuUsable(w, h)) return null;
  const a = fullAdj(a0);
  let tab: WebGLTexture | null = null;
  try {
    const ch = new FChain(src);
    const tf = toneFns(a);
    if (tf) {
      // 16-bit pixels are looked up in finer tables, between entries
      const n = isDeep(src) ? HI : 256;
      tab = toneTex(tf, n);
      ch.pass("tone", TONE_FS, { uTabN: n }, ["uTabN"], [["uTab", tab]]);
    } else {
      const v = a.v;
      const [kind, uV] =
        a.kind === "threshold" ? [1, [v[0] ?? 128]] : a.kind === "vibrance" ? [2, [v[0] / 100, v[1] / 100]] : a.kind === "hsl" ? [3, [v[0], v[1] / 100, v[2] / 100, v[3] ? 1 : 0]] : [0, []];
      ch.pass("clut", CLUT_FS, { uKind: kind, uN: CLUT_N, uV }, ["uKind"], [["uLut", kind ? null : lutOf(a, CLUT_N), 3]]);
    }
    return ch.done();
  } catch (e) {
    console.warn("GPU correction failed, using the CPU", e);
    return null;
  } finally {
    if (tab) gl?.deleteTexture(tab);
  }
}
/** A correction applied to a canvas (a new canvas): on the graphics card where it can, else on the CPU. */
export function runAdj(src: HTMLCanvasElement, a: Adj): HTMLCanvasElement {
  return gpuAdj(src, a) ?? applyAdj(src, a);
}

/** Unsharp mask (`kind` 0) or high pass (1) of the chain's picture against its gaussian blur, all on the card. */
function detailOnCard(ch: FChain, sigma: number, kind: number, amount: number, thr: number): HTMLCanvasElement {
  const kept = ch.keep();
  const orig = kept ? kept.tex : ch.cur.tex;
  ch.gauss(sigma);
  ch.pass("detailb", DETAIL_ON_BLUR_FS, { uKind: kind, uV: [amount, thr] }, ["uKind"], [["uOrig", orig]]);
  if (kept) release(kept);
  return ch.done();
}

/**
 * The GPU version of a filter, or null when it has none (or the GPU is off); `v` are the filter's raw parameters.
 * Mosaic, offset, gaussian blur (the 2D canvas blur is on the GPU already) stay as they are.
 */
export function gpuFilter(kind: string, src: HTMLCanvasElement, v: number[], choice: number, colors: [number, number, number][]): HTMLCanvasElement | null {
  const { width: w, height: h } = src;
  if (!gpuUsable(w, h)) return null;
  try {
    const ch = new FChain(src);
    switch (kind) {
      case "spherize":
        return ch.pass("r.sph", remapFs(REMAP.spherize!), { uV: [v[0] / 100] }).done();
      case "twirl":
        return ch.pass("r.tw", remapFs(REMAP.twirl!), { uV: [(v[0] * Math.PI) / 180] }).done();
      case "pinch":
        return ch.pass("r.pin", remapFs(REMAP.pinch!), { uV: [v[0] / 100] }).done();
      case "wave":
        return ch.pass("r.wave", remapFs(REMAP.wave!), { uV: [v[0], v[1]] }).done();
      case "ripple":
        return ch.pass("r.rip", remapFs(REMAP.ripple!), { uV: [v[0] / 30, [8, 16, 32][Math.round(v[1]) - 1] ?? 16] }).done();
      case "polar":
        return ch.pass(`r.pol${choice ? 1 : 0}`, remapFs(choice ? REMAP.polar1! : REMAP.polar0!), {}).done();
      case "solarize":
        return ch.pass("p.sol", pointFs(POINT.solarize!), {}).done();
      case "addNoise":
        return ch.pass("p.noise", pointFs(POINT.addNoise!), { uV: [v[0] / 100, v[1] / 100, Math.random() * 1000] }).done();
      case "clouds": {
        const [a, b] = colors;
        return ch.pass("p.clouds", pointFs(POINT.clouds!), { uV: [(v[0] / 100) * Math.max(w, h) * 0.25, v[1], a[0] / 255, a[1] / 255, a[2] / 255, b[0] / 255, b[1] / 255, b[2] / 255] }).done();
      }
      case "emboss": {
        const an = (v[0] * Math.PI) / 180;
        return ch.pass("p.emb", pointFs(POINT.emboss!), { uV: [Math.round(Math.cos(an) * v[1]), Math.round(-Math.sin(an) * v[1]), v[2] / 100] }).done();
      }
      case "findEdges":
        return ch.pass("p.edges", pointFs(POINT.findEdges!), {}).done();
      case "lensCorrection":
        return ch.pass("p.lens", pointFs(POINT.lensCorrection!), { uV: [-v[0] / 300, v[1] / 100, v[2] / 3000] }).done();
      case "motionBlur":
        return ch.pass("taps", TAPS_FS, { uKind: 0, uN: Math.min(256, Math.max(4, Math.round(v[1]))), uV: [(v[0] * Math.PI) / 180, v[1]] }, ["uKind", "uN"]).done();
      case "radialBlur": {
        const px = (v[1] / 100) * w,
          py = (v[2] / 100) * h;
        if (choice === 1) return ch.pass("taps", TAPS_FS, { uKind: 2, uN: 96, uV: [v[0] / 200, px, py] }, ["uKind", "uN"]).done();
        return ch.pass("taps", TAPS_FS, { uKind: 1, uN: Math.min(256, 32 + Math.round(v[0] * 2)), uV: [(v[0] * Math.PI) / 180, px, py] }, ["uKind", "uN"]).done();
      }
      case "boxBlur": {
        const r = Math.min(128, Math.round(v[0]));
        return ch.pass("sep", SEP_FS, { uKind: 0, uR: r, uDir: [1, 0] }, ["uKind", "uR"]).pass("sep", SEP_FS, { uKind: 0, uR: r, uDir: [0, 1] }, ["uKind", "uR"]).done();
      }
      case "minimum":
      case "maximum": {
        const r = Math.min(128, Math.round(v[0]));
        const k = kind === "minimum" ? 1 : 2;
        return ch.pass("sep", SEP_FS, { uKind: k, uR: r, uDir: [1, 0] }, ["uKind", "uR"]).pass("sep", SEP_FS, { uKind: k, uR: r, uDir: [0, 1] }, ["uKind", "uR"]).done();
      }
      case "surfaceBlur": {
        const r = Math.min(128, Math.round(v[0]));
        return ch.pass("sep", SEP_FS, { uKind: 3, uR: r, uDir: [1, 0], uV: [v[1]] }, ["uKind", "uR"]).pass("sep", SEP_FS, { uKind: 3, uR: r, uDir: [0, 1], uV: [v[1]] }, ["uKind", "uR"]).done();
      }
      case "unsharp":
      case "sharpenMore":
      case "highPass": {
        const radius = kind === "unsharp" ? v[1] / 10 : kind === "sharpenMore" ? 1 : v[0] / 10;
        const amount = kind === "unsharp" ? v[0] / 100 : kind === "sharpenMore" ? (v[0] * 1.5) / 100 : 0;
        const thr = kind === "unsharp" ? v[2] : 0;
        // the blur on the card too: through a 2D canvas the picture went to the CPU and back (285 ms at 8000²)
        if (Math.ceil(radius * 3) <= 128) return detailOnCard(ch, radius, kind === "highPass" ? 1 : 0, amount, thr);
        const bl = canvas(w, h);
        const bg = ctx2d(bl);
        bg.filter = `blur(${radius}px)`;
        bg.drawImage(src, 0, 0);
        const bt = texOf(bl, true);
        const out = ch.pass("detail", DETAIL_FS, { uKind: kind === "highPass" ? 1 : 0, uV: [amount, thr] }, ["uKind"], [["uBlur", bt.tex]]).done();
        gl!.deleteTexture(bt.tex);
        texCache.delete(bl);
        return out;
      }
      case "median":
      case "dust": {
        const r = Math.max(1, Math.min(20, Math.round(v[0])));
        const q = isDeep(src) && gpuState.float ? 16 : 1;
        const perPx = (2 * r + 1) ** 2 * (q > 1 ? 12 : 8);
        // about 3e9 lookups a strip: well under a second even on a small card
        const rows = Math.max(1, Math.floor(3e9 / (w * perPx)));
        return ch.strips("median", MEDIAN_FS, { uR: r, uQ: q, uThr: kind === "dust" ? v[1] : -1 }, ["uR", "uQ"], rows).done();
      }
      case "reduceNoise": {
        // as the CPU: a surface blur, then some of the detail back
        const r = Math.min(128, Math.round(1 + v[0] / 3)),
          thr = 6 + v[0] * 3;
        const orig = ch.cur.tex;
        ch.pass("sep", SEP_FS, { uKind: 3, uR: r, uDir: [1, 0], uV: [thr] }, ["uKind", "uR"]).pass("sep", SEP_FS, { uKind: 3, uR: r, uDir: [0, 1], uV: [thr] }, ["uKind", "uR"]);
        if (v[1] > 0) ch.pass("mixback", MIXBACK_FS, { uV: [(v[1] / 100) * 0.45] }, [], [["uOrig", orig]]);
        return ch.done();
      }
      case "smartSharpen": {
        // as the CPU: a light surface blur against noise, then unsharp masking with a threshold of 2; one chain, one
        // read back
        if (Math.ceil((v[1] / 10) * 3) <= 128) {
          if (v[2] > 0) {
            const thr = 4 + v[2] * 0.3;
            ch.pass("sep", SEP_FS, { uKind: 3, uR: 2, uDir: [1, 0], uV: [thr] }, ["uKind", "uR"]).pass("sep", SEP_FS, { uKind: 3, uR: 2, uDir: [0, 1], uV: [thr] }, ["uKind", "uR"]);
          }
          return detailOnCard(ch, v[1] / 10, 0, v[0] / 100, 2);
        }
        ch.drop();
        const base = v[2] > 0 ? gpuFilter("surfaceBlur", src, [2, 4 + v[2] * 0.3], 0, colors) : src;
        if (!base) return null;
        return gpuFilter("unsharp", base, [v[0], v[1], 2], 0, colors);
      }
      case "lensBlur": {
        // bright parts bloom: blur in a brighter space, then back
        const gamma = 1 + (v[1] / 100) * 2.5;
        ch.pass("gamma", GAMMA_FS, { uV: [gamma] });
        ch.pass("taps", TAPS_FS, { uKind: 3, uN: 192, uV: [v[0]] }, ["uKind", "uN"]);
        return ch.pass("gamma", GAMMA_FS, { uV: [1 / gamma] }).done();
      }
    }
    ch.drop();
    return null;
  } catch (e) {
    console.warn("GPU filter failed, using the CPU", e);
    return null;
  }
}

// ------------------------------------------------------------ Liquify

/** Shared by the Liquify shaders: the displacement field (RG32F, where each pixel takes its colour from) read as the CPU does. */
const LQ_HEAD = `
uniform sampler2D uF;
uniform vec2 uWH;
vec2 fAt(ivec2 p) { return texelFetch(uF, p, 0).xy; }
// the field between pixels, its corners clamped like the CPU's sampleD
vec2 fLerp(vec2 q) {
  vec2 a = clamp(floor(q), vec2(0.0), uWH - 2.0);
  vec2 f = clamp(q - a, 0.0, 1.0);
  ivec2 i = ivec2(a);
  return mix(mix(fAt(i), fAt(i + ivec2(1, 0)), f.x), mix(fAt(i + ivec2(0, 1)), fAt(i + ivec2(1, 1)), f.x), f.y);
}
`;
/** One brush dab: the new field over the dab's rectangle, drawn into a scratch buffer (rows are picture rows). */
const LQ_DAB_FS = `${LQ_HEAD}
uniform sampler2D uFz;
uniform ivec2 uOrg;
uniform vec2 uC, uMv;
uniform float uR, uPr, uRt, uAmt;
uniform int uKind;
void main() {
  ivec2 p = uOrg + ivec2(gl_FragCoord.xy);
  vec2 xy = vec2(p);
  vec2 cur = fAt(p);
  o = vec4(cur, 0.0, 1.0);
  float d = length(xy - uC) / uR;
  if (d >= 1.0) return;
  float w = (1.0 - d * d) * (1.0 - d * d) * uPr * (1.0 - texelFetch(uFz, p, 0).r);
  if (w <= 0.0) return;
  vec2 e = vec2(0.0);
  vec2 q = xy - uC;
  if (uKind == 0) e = -uMv * w;
  else if (uKind == 1) e = vec2(uMv.y, -uMv.x) * w;
  else if (uKind == 2) {
    float a = uAmt * w;
    e = vec2(cos(a) * q.x - sin(a) * q.y, sin(a) * q.x + cos(a) * q.y) - q;
  } else if (uKind == 3) e = q * (uAmt * w);
  else if (uKind == 4) {
    o.xy = cur * (1.0 - w * uRt * 0.5);
    return;
  } else if (uKind == 5) {
    vec2 avg = (fLerp(xy - vec2(3.0, 0.0)) + fLerp(xy + vec2(3.0, 0.0)) + fLerp(xy - vec2(0.0, 3.0)) + fLerp(xy + vec2(0.0, 3.0))) / 4.0;
    o.xy = cur + (avg - cur) * w * uRt;
    return;
  }
  // compose: the field where this pixel now samples from, plus the step
  o.xy = fLerp(xy + e) + e;
}`;
/** Freeze / thaw: the frozen amount over the dab's rectangle. */
const LQ_FREEZE_FS = `
uniform sampler2D uFz;
uniform ivec2 uOrg;
uniform vec2 uC;
uniform float uR, uPr, uSign;
void main() {
  ivec2 p = uOrg + ivec2(gl_FragCoord.xy);
  float f = texelFetch(uFz, p, 0).r;
  float d = length(vec2(p) - uC) / uR;
  o = vec4(d >= 1.0 ? f : clamp(f + uSign * (1.0 - d * d) * uPr, 0.0, 1.0), 0.0, 0.0, 1.0);
}`;
/** Reconstruct all: the field goes back to nothing where nothing is frozen (frozen pixels are left alone). */
const LQ_CLEAR_FS = `
uniform sampler2D uFz;
void main() {
  if (texelFetch(uFz, ivec2(gl_FragCoord.xy), 0).r > 0.0) discard;
  o = vec4(0.0);
}`;
/** The picture moved by the field, as the CPU's sampleInto: four source pixels weighted by their alpha (premultiplied). */
const LQ_SAMPLE = `
uniform sampler2D uSrc;
vec4 srcAt(vec2 s) {
  vec2 a = floor(s);
  vec2 f = s - a;
  vec4 sum = vec4(0.0);
  for (int n = 0; n < 4; n++) {
    ivec2 i = ivec2(clamp(a + vec2(n & 1, n >> 1), vec2(0.0), uWH - 1.0));
    float wt = ((n & 1) == 1 ? f.x : 1.0 - f.x) * ((n >> 1) == 1 ? f.y : 1.0 - f.y);
    sum += texelFetch(uSrc, i, 0) * wt;
  }
  return sum;
}
`;
/** The finished picture at full size (rows are picture rows). */
const LQ_OUT_FS = `${LQ_HEAD}${LQ_SAMPLE}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  o = srcAt(vec2(p) + fAt(p));
}`;
/** The dialog's view: the moved picture at screen size (several taps a screen pixel when zoomed out) and the frozen mask in red. */
const LQ_VIEW_FS = `${LQ_HEAD}${LQ_SAMPLE}
uniform sampler2D uFz;
uniform float uK, uOutH;
uniform int uMask;
void main() {
  // screen pixels from the top left, then picture pixels (pixel i sits at i, as on the CPU)
  vec2 s = vec2(gl_FragCoord.x, uOutH - gl_FragCoord.y);
  int n = int(clamp(ceil(0.5 / uK), 1.0, 8.0));
  vec4 sum = vec4(0.0);
  for (int j = 0; j < n; j++)
    for (int i = 0; i < n; i++) {
      vec2 q = clamp((s - 0.5 + (vec2(i, j) + 0.5) / float(n)) / uK - 0.5, vec2(0.0), uWH - 1.0);
      vec4 c = srcAt(q + fLerp(q));
      if (uMask == 1) {
        float m = texture(uFz, (q + 0.5) / uWH).r * 120.0 / 255.0;
        c = c * (1.0 - m) + vec4(1.0, 40.0 / 255.0, 40.0 / 255.0, 1.0) * m;
      }
      sum += c;
    }
  o = sum / float(n * n);
}`;

/** Liquify's state kept on the graphics card: the source, the displacement field and the frozen mask. */
export interface LqGpu {
  /** One dab of a field tool (0 warp, 1 push left, 2 twirl, 3 pucker / bloat, 4 reconstruct, 5 smooth); `amt` is the twirl angle or the pucker scale. */
  dab(kind: number, cx: number, cy: number, r: number, pr: number, rt: number, amt: number, mv: [number, number]): boolean;
  /** Freeze (+1) or thaw (−1) under a dab. */
  freeze(sign: number, cx: number, cy: number, r: number, pr: number): boolean;
  /** Restore all (`reconstruct` keeps frozen parts). */
  reset(reconstruct: boolean): boolean;
  thawAll(): boolean;
  /** The view at `cw`×`ch` device pixels covering the whole picture; the GL canvas until the next GPU call, or null. */
  view(cw: number, ch: number, mask: boolean): HTMLCanvasElement | null;
  /** The finished picture (16-bit when the source is), or null. */
  result(): HTMLCanvasElement | null;
  free(): void;
}

/** Sets up Liquify on the card for `src`, or null when the card cannot (float buffers missing, too big, out of memory). */
export function gpuLiquify(src: HTMLCanvasElement): LqGpu | null {
  const W = src.width,
    H = src.height;
  if (W < 2 || H < 2 || !gpuUsable(W, H)) return null;
  const g = gl!;
  // float32 targets for the field
  if (!g.getExtension("EXT_color_buffer_float")) return null;
  const made: { t: WebGLTexture[]; f: WebGLFramebuffer[] } = { t: [], f: [] };
  const free = () => {
    if (lost || gl !== g) return;
    for (const t of made.t) g.deleteTexture(t);
    for (const f of made.f) g.deleteFramebuffer(f);
    made.t.length = made.f.length = 0;
  };
  const tex = (fmt: number, w: number, h: number, linear: boolean) => {
    const t = g.createTexture()!;
    made.t.push(t);
    g.bindTexture(g.TEXTURE_2D, t);
    const f = linear ? g.LINEAR : g.NEAREST;
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, f);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, f);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
    if (fmt === g.RG32F) g.texImage2D(g.TEXTURE_2D, 0, g.RG32F, w, h, 0, g.RG, g.FLOAT, null);
    else g.texImage2D(g.TEXTURE_2D, 0, g.R16F, w, h, 0, g.RED, g.HALF_FLOAT, null);
    return t;
  };
  const fbOf = (t: WebGLTexture) => {
    const f = g.createFramebuffer()!;
    made.f.push(f);
    g.bindFramebuffer(g.FRAMEBUFFER, f);
    g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, t, 0);
    if (g.checkFramebufferStatus(g.FRAMEBUFFER) !== g.FRAMEBUFFER_COMPLETE) throw new Error("framebuffer incomplete");
    return f;
  };
  try {
    g.getError();
    // the source: its own texture, so trimming the editor's textures meanwhile cannot take it away
    const sTex = g.createTexture()!;
    made.t.push(sTex);
    g.bindTexture(g.TEXTURE_2D, sTex);
    for (const [p, v] of [[g.TEXTURE_MIN_FILTER, g.NEAREST], [g.TEXTURE_MAG_FILTER, g.NEAREST], [g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE], [g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE]]) g.texParameteri(g.TEXTURE_2D, p, v);
    unpackOpts();
    const deep = isDeep(src);
    if (deep) g.texImage2D(g.TEXTURE_2D, 0, g.RGBA16F, g.RGBA, g.HALF_FLOAT, src);
    else g.texImage2D(g.TEXTURE_2D, 0, g.RGBA8, g.RGBA, g.UNSIGNED_BYTE, src);
    // new textures start at zero: no displacement, nothing frozen
    const fTex = tex(g.RG32F, W, H, false);
    const fFb = fbOf(fTex);
    const zTex = tex(g.R16F, W, H, true);
    const zFb = fbOf(zTex);
    if (g.getError() !== g.NO_ERROR) throw new Error("out of memory for Liquify");
    // scratch buffers for one dab, grown to the biggest brush used
    const scr: Record<"f" | "z", { t: WebGLTexture; fb: WebGLFramebuffer; w: number; h: number } | null> = { f: null, z: null };
    const scratch = (k: "f" | "z", w: number, h: number) => {
      const s = scr[k];
      if (s && s.w >= w && s.h >= h) return s;
      if (s) {
        g.deleteTexture(s.t);
        g.deleteFramebuffer(s.fb);
        made.t.splice(made.t.indexOf(s.t), 1);
        made.f.splice(made.f.indexOf(s.fb), 1);
      }
      const nw = Math.max(w, s?.w ?? 0),
        nh = Math.max(h, s?.h ?? 0);
      const t = tex(k === "f" ? g.RG32F : g.R16F, nw, nh, false);
      return (scr[k] = { t, fb: fbOf(t), w: nw, h: nh });
    };
    /** The dab's rectangle as the CPU takes it, or null when it misses the picture. */
    const rectOf = (cx: number, cy: number, r: number): [number, number, number, number] | null => {
      const x0 = Math.max(0, Math.floor(cx - r)),
        y0 = Math.max(0, Math.floor(cy - r));
      const x1 = Math.min(W, Math.ceil(cx + r)),
        y1 = Math.min(H, Math.ceil(cy + r));
      return x1 > x0 && y1 > y0 ? [x0, y0, x1 - x0, y1 - y0] : null;
    };
    /** Copies the scratch buffer's corner back over the rectangle. */
    const back = (s: { fb: WebGLFramebuffer }, dst: WebGLFramebuffer, [x, y, w, h]: [number, number, number, number]) => {
      g.bindFramebuffer(g.READ_FRAMEBUFFER, s.fb);
      g.bindFramebuffer(g.DRAW_FRAMEBUFFER, dst);
      g.blitFramebuffer(0, 0, w, h, x, y, x + w, y + h, g.COLOR_BUFFER_BIT, g.NEAREST);
      g.bindFramebuffer(g.FRAMEBUFFER, null);
    };
    const guard = (f: () => void) => {
      if (lost || gl !== g) return false;
      try {
        f();
        return true;
      } catch (e) {
        console.warn("GPU Liquify failed", e);
        return false;
      }
    };
    return {
      dab: (kind, cx, cy, r, pr, rt, amt, mv) =>
        guard(() => {
          const rc = rectOf(cx, cy, r);
          if (!rc) return;
          const s = scratch("f", rc[2], rc[3]);
          run(prog("lq.dab", LQ_DAB_FS), s.fb, rc[2], rc[3], [["uF", fTex], ["uFz", zTex]], { uWH: [W, H], uOrg: [rc[0], rc[1]], uC: [cx, cy], uMv: mv, uR: r, uPr: pr, uRt: rt, uAmt: amt, uKind: kind }, ["uOrg", "uKind"]);
          back(s, fFb, rc);
        }),
      freeze: (sign, cx, cy, r, pr) =>
        guard(() => {
          const rc = rectOf(cx, cy, r);
          if (!rc) return;
          const s = scratch("z", rc[2], rc[3]);
          run(prog("lq.frz", LQ_FREEZE_FS), s.fb, rc[2], rc[3], [["uFz", zTex]], { uOrg: [rc[0], rc[1]], uC: [cx, cy], uR: r, uPr: pr, uSign: sign }, ["uOrg"]);
          back(s, zFb, rc);
        }),
      reset: (reconstruct) =>
        guard(() => {
          if (reconstruct) run(prog("lq.clr", LQ_CLEAR_FS), fFb, W, H, [["uFz", zTex]], {});
          else {
            g.bindFramebuffer(g.FRAMEBUFFER, fFb);
            g.viewport(0, 0, W, H);
            g.clearColor(0, 0, 0, 0);
            g.clear(g.COLOR_BUFFER_BIT);
          }
        }),
      thawAll: () =>
        guard(() => {
          g.bindFramebuffer(g.FRAMEBUFFER, zFb);
          g.viewport(0, 0, W, H);
          g.clearColor(0, 0, 0, 0);
          g.clear(g.COLOR_BUFFER_BIT);
        }),
      view: (cw, ch, mask) => {
        let out: HTMLCanvasElement | null = null;
        guard(() => {
          if (cw <= 0 || ch <= 0) return;
          const c = glc!;
          if (c.width !== cw || c.height !== ch) {
            c.width = cw;
            c.height = ch;
          }
          run(prog("lq.view", LQ_VIEW_FS), null, cw, ch, [["uF", fTex], ["uSrc", sTex], ["uFz", zTex]], { uWH: [W, H], uK: Math.min(cw / W, ch / H), uOutH: ch, uMask: mask ? 1 : 0 }, ["uMask"]);
          out = c;
        });
        return out;
      },
      result: () => {
        let out: HTMLCanvasElement | null = null;
        guard(() => {
          const t = target(W, H, gpuState.float, false);
          try {
            run(prog("lq.out", LQ_OUT_FS), t.fb, W, H, [["uF", fTex], ["uSrc", sTex]], { uWH: [W, H] });
            if (deep && t.f16) out = readDeep(t);
            else {
              present(t, false);
              out = canvas(W, H, false);
              ctx2d(out).drawImage(glc!, 0, 0);
            }
          } finally {
            release(t);
          }
        });
        return out;
      },
      free,
    };
  } catch (e) {
    console.warn("GPU Liquify unavailable, using the CPU", e);
    free();
    return null;
  }
}
