import { api } from "./backend";
// WebGL2 compositor for the program monitor. Effect maths mirrors src-tauri/src/fx.rs.
// Fixed order per layer: blur -> flip -> pixelate -> chromatic aberration -> sharpen -> chroma key -> luma key -> colour
// -> LUT -> glow -> vignette -> grain -> cinema bars -> rounded frame -> crop -> mask
// -> transition dip/mask -> opacity.
import type { ResolvedFx, TxLayer } from "./fx";

const VS = `#version 300 es
in vec2 a_pos;
uniform vec2 u_size;
uniform mat3 u_m;
uniform vec3 u_view;     // scale, offset x, offset y (css px)
uniform vec2 u_canvas;   // css px
out vec2 v_uv;
out vec2 v_seq;
void main() {
  vec2 p = a_pos * u_size;
  vec3 q = u_m * vec3(p, 1.0);
  v_uv = a_pos;
  v_seq = q.xy;
  vec2 css = u_view.yz + q.xy * u_view.x;
  vec2 c = css / u_canvas * 2.0 - 1.0;
  gl_Position = vec4(c.x, -c.y, 0.0, 1.0);
}`;

const FS = `#version 300 es
precision highp float;
precision highp sampler3D;
in vec2 v_uv;
in vec2 v_seq;
uniform sampler2D u_tex;
uniform int u_premul;  // the texture holds premultiplied colour (an offscreen nested-sequence frame)
uniform int u_solid;
uniform vec3 u_solidColor;
uniform vec2 u_texel;
uniform vec2 u_size;
uniform float u_opacity;
uniform vec2 u_flip;
uniform vec4 u_crop;
uniform float u_sharpen;
uniform int u_chroma;
uniform vec3 u_key;
uniform vec3 u_chromaP;
uniform int u_color;
uniform vec3 u_col1;   // exposure, contrast, saturation
uniform vec3 u_col2;   // temperature, tint, hue
uniform int u_vig;
uniform vec3 u_vigP;
uniform int u_frame;
uniform vec2 u_frameP; // radius, border
uniform vec3 u_frameColor;
uniform int u_mask;
uniform vec4 u_maskR;
uniform int u_lutOn;
uniform sampler3D u_lut;
uniform vec2 u_lutP;     // size N, mix
uniform int u_blend;
uniform sampler2D u_bd;  // backdrop: the frame composited so far (bottom-up, framebuffer pixels)
uniform vec4 u_bdRect;   // backdrop rect in framebuffer pixels: x, y, w, h
uniform int u_shp;
uniform vec4 u_shpP;   // centre x, y, width, height (0..1 of the layer)
uniform vec3 u_shpF;   // feather (0..1), ellipse, invert
uniform vec4 u_dip;
uniform float u_pix;     // pixelate block, natural px (0 = off)
uniform vec2 u_split;    // chromatic aberration offset, uv (0 = off)
uniform int u_lkOn;
uniform vec3 u_lk;       // luma key: threshold, softness, invert
uniform vec3 u_col3;     // shadows, highlights, vibrance
uniform int u_glowOn;
uniform sampler2D u_glow; // the blurred bright parts (premultiplied)
uniform float u_glowAmt;
uniform int u_grainOn;
uniform vec3 u_grain;    // amount, cell size (natural px), seed
uniform int u_barsOn;
uniform vec4 u_bars;     // ratio, colour
out vec4 o;

// film grain noise -1..1 (integer maths, the same numbers as grain_hash in fx.rs)
float grainHash(int x, int y, int s) {
  uint h = uint(x) * 73856093u ^ uint(y) * 19349663u ^ uint(s) * 83492791u;
  h = (h ^ (h >> 13u)) * 1274126177u;
  h ^= h >> 16u;
  return float(h & 65535u) / 32767.5 - 1.0;
}

float bl(int m, float cb, float cs) {
  if (m == 1) return cb * cs;
  if (m == 2) return 1.0 - (1.0 - cb) * (1.0 - cs);
  if (m == 3) return cb < 0.5 ? 2.0 * cb * cs : 1.0 - 2.0 * (1.0 - cb) * (1.0 - cs);
  if (m == 4) return (1.0 - 2.0 * cs) * cb * cb + 2.0 * cs * cb;
  if (m == 5) return min(cb + cs, 1.0);
  if (m == 6) return min(cb, cs);
  if (m == 7) return max(cb, cs);
  if (m == 8) return cs >= 1.0 ? 1.0 : min(1.0, cb / (1.0 - cs));
  if (m == 9) return cs <= 0.0 ? (cb >= 1.0 ? 1.0 : 0.0) : 1.0 - min(1.0, (1.0 - cb) / cs);
  if (m == 10) return cs < 0.5 ? 2.0 * cb * cs : 1.0 - 2.0 * (1.0 - cb) * (1.0 - cs);
  if (m == 11) return max(cb + cs - 1.0, 0.0);
  if (m == 12) return clamp(cb + 2.0 * cs - 1.0, 0.0, 1.0);
  if (m == 13) return abs(cb - cs);
  if (m == 14) return cb + cs - 2.0 * cb * cs;
  if (m == 15) return max(cb - cs, 0.0);
  if (m == 16) return cs <= 0.0 ? 1.0 : min(1.0, cb / cs);
  return cs;
}

float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

vec4 tap(vec2 uv) { return texture(u_tex, uv); }

void main() {
  vec2 uv = v_uv;
  if (u_flip.x > 0.5) uv.x = 1.0 - uv.x;
  if (u_flip.y > 0.5) uv.y = 1.0 - uv.y;
  if (u_pix > 1.0) {
    vec2 b = u_pix / u_size;
    uv = (floor(uv / b) + 0.5) * b;
  }
  vec4 s = u_solid == 1 ? vec4(u_solidColor, 1.0) : tap(uv);
  if (u_premul == 1) s.rgb = s.a > 0.0 ? s.rgb / s.a : vec3(0.0);
  vec3 c = s.rgb;
  float a = s.a;
  if (u_split != vec2(0.0) && u_solid == 0) {
    vec4 r = tap(uv + u_split), b = tap(uv - u_split);
    if (u_premul == 1) {
      r.rgb = r.a > 0.0 ? r.rgb / r.a : vec3(0.0);
      b.rgb = b.a > 0.0 ? b.rgb / b.a : vec3(0.0);
    }
    c.r = r.r;
    c.b = b.b;
    a = max(a, max(r.a, b.a));
  }
  if (u_sharpen > 0.0 && u_solid == 0) {
    vec3 n = tap(uv + vec2(u_texel.x, 0.0)).rgb + tap(uv - vec2(u_texel.x, 0.0)).rgb
           + tap(uv + vec2(0.0, u_texel.y)).rgb + tap(uv - vec2(0.0, u_texel.y)).rgb;
    c = c + u_sharpen * (4.0 * c - n);
  }
  if (u_chroma == 1) {
    float cb = -0.168736 * c.r - 0.331264 * c.g + 0.5 * c.b;
    float cr = 0.5 * c.r - 0.418688 * c.g - 0.081312 * c.b;
    float kb = -0.168736 * u_key.r - 0.331264 * u_key.g + 0.5 * u_key.b;
    float kr = 0.5 * u_key.r - 0.418688 * u_key.g - 0.081312 * u_key.b;
    float d = distance(vec2(cb, cr), vec2(kb, kr)) * 2.0;
    float s1 = u_chromaP.x * 0.6;
    float s2 = s1 + u_chromaP.y * 0.4 + 0.0001;
    a *= smoothstep(s1, s2, d);
    float f = (1.0 - smoothstep(s1, s2 + 0.25, d)) * u_chromaP.z;
    c = mix(c, vec3(luma(c)), f);
  }
  if (u_lkOn == 1) {
    float m = smoothstep(u_lk.x, u_lk.x + u_lk.y + 0.0001, luma(c));
    a *= u_lk.z > 0.5 ? 1.0 - m : m;
  }
  if (u_color == 1) {
    c *= exp2(u_col1.x);
    c = (c - 0.5) * (1.0 + u_col1.y / 100.0) + 0.5;
    float lc = clamp(luma(c), 0.0, 1.0);
    c += u_col3.x * 0.004 * (1.0 - lc) * (1.0 - lc) + u_col3.y * 0.004 * lc * lc;
    c.r *= 1.0 + u_col2.x * 0.002;
    c.b *= 1.0 - u_col2.x * 0.002;
    c.g *= 1.0 - u_col2.y * 0.002;
    float h = radians(u_col2.z);
    float co = cos(h), si = sin(h);
    mat3 m = mat3(
      0.213 + 0.787 * co - 0.213 * si, 0.213 - 0.213 * co + 0.143 * si, 0.213 - 0.213 * co - 0.787 * si,
      0.715 - 0.715 * co - 0.715 * si, 0.715 + 0.285 * co + 0.140 * si, 0.715 - 0.715 * co + 0.715 * si,
      0.072 - 0.072 * co + 0.928 * si, 0.072 - 0.072 * co - 0.283 * si, 0.072 + 0.928 * co + 0.072 * si);
    c = m * c;
    float l = luma(c);
    c = l + (c - l) * (u_col1.z / 100.0);
    // vibrance: saturates the dull colours more than the vivid ones
    float spread = clamp(max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b)), 0.0, 1.0);
    l = luma(c);
    c = l + (c - l) * (1.0 + u_col3.z / 100.0 * (1.0 - spread));
    c = clamp(c, 0.0, 1.0);
  }
  if (u_lutOn == 1) {
    vec3 cc = clamp(c, 0.0, 1.0);
    vec3 g = texture(u_lut, cc * (u_lutP.x - 1.0) / u_lutP.x + 0.5 / u_lutP.x).rgb;
    c = cc + (g - cc) * u_lutP.y;
  }
  if (u_glowOn == 1) c += texture(u_glow, uv).rgb * u_glowAmt;
  if (u_vig == 1) {
    float d = length(v_uv - 0.5) * 1.41421356;
    float inner = u_vigP.y;
    float outer = max(inner + u_vigP.z * (1.0 - inner), inner + 0.001);
    c *= 1.0 - u_vigP.x * smoothstep(inner, outer, d);
  }
  if (u_grainOn == 1) {
    vec2 g = floor(v_uv * u_size / u_grain.y);
    c += grainHash(int(g.x), int(g.y), int(u_grain.z)) * u_grain.x * 0.25;
  }
  if (u_barsOn == 1) {
    float band = u_size.x / u_bars.x / u_size.y;
    if (band < 1.0 && abs(v_uv.y - 0.5) > band * 0.5) {
      c = u_bars.yzw;
      a = 1.0;
    }
  }
  if (u_frame == 1) {
    vec2 p = v_uv * u_size;
    float r = min(u_frameP.x, min(u_size.x, u_size.y) * 0.5);
    vec2 q = abs(p - u_size * 0.5) - (u_size * 0.5 - vec2(r));
    float sd = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
    if (u_frameP.y > 0.0) {
      float inner = clamp(0.5 - (sd + u_frameP.y), 0.0, 1.0);
      c = mix(u_frameColor, c, inner);
      a = mix(1.0, a, inner);
    }
    a *= clamp(0.5 - sd, 0.0, 1.0);
  }
  if (v_uv.x < u_crop.x || v_uv.y < u_crop.y || v_uv.x > 1.0 - u_crop.z || v_uv.y > 1.0 - u_crop.w) a = 0.0;
  if (u_shp == 1) {
    vec2 p = (v_uv - u_shpP.xy) / max(u_shpP.zw * 0.5, vec2(0.0005));
    float d = u_shpF.y > 0.5 ? length(p) - 1.0 : max(abs(p.x) - 1.0, abs(p.y) - 1.0);
    float m = clamp(0.5 - d / (2.0 * max(u_shpF.x, 0.0005)), 0.0, 1.0);
    if (u_shpF.z > 0.5) m = 1.0 - m;
    a *= m;
  }
  if (u_mask == 1 && (v_seq.x < u_maskR.x || v_seq.y < u_maskR.y || v_seq.x >= u_maskR.z || v_seq.y >= u_maskR.w)) a = 0.0;
  c = mix(c, u_dip.rgb, u_dip.a);
  if (u_blend > 0) {
    vec3 cb = texture(u_bd, (gl_FragCoord.xy - u_bdRect.xy) / u_bdRect.zw).rgb;
    c = clamp(c, 0.0, 1.0);
    c = vec3(bl(u_blend, cb.r, c.r), bl(u_blend, cb.g, c.g), bl(u_blend, cb.b, c.b));
  }
  a *= u_opacity;
  o = vec4(c * a, a);
}`;

const BLUR_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_tex;
uniform vec2 u_dir;    // texel step along the blur axis
uniform float u_sigma; // in texels of the target
uniform float u_thr;   // >= 0: keep only what is brighter than this (glow), premultiplied, alpha 0
uniform int u_srcPremul;
out vec4 o;
vec4 px(vec2 uv) {
  vec4 s = texture(u_tex, uv);
  if (u_thr < 0.0) return s;
  vec3 c = u_srcPremul == 1 ? (s.a > 0.0 ? s.rgb / s.a : vec3(0.0)) : s.rgb;
  float k = max(dot(c, vec3(0.2126, 0.7152, 0.0722)) - u_thr, 0.0) / max(1.0 - u_thr, 0.001) * s.a;
  return vec4(c * k, 0.0);
}
void main() {
  if (u_sigma < 0.01) { o = px(v_uv); return; }
  int n = int(min(ceil(u_sigma * 3.0), 48.0));
  float stride = max(1.0, u_sigma * 3.0 / 48.0);
  vec4 acc = vec4(0.0);
  float wsum = 0.0;
  for (int i = -48; i <= 48; i++) {
    if (i < -n || i > n) continue;
    float x = float(i) * stride;
    float w = exp(-x * x / (2.0 * u_sigma * u_sigma));
    acc += px(v_uv + u_dir * x) * w;
    wsum += w;
  }
  o = acc / wsum;
}`;

const BLIT_VS = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() { v_uv = a_pos; gl_Position = vec4(a_pos * 2.0 - 1.0, 0.0, 1.0); }`;

/**
 * A frame of the app's own decoder (vdec.rs): NV12, a plane of luma then one of interleaved Cb Cr at half size, limited
 * range. `matrix`: 0 BT.601, 1 BT.709, 2 BT.2020. Turned into RGB on the card: RGBA crossing from Rust was 2.7 times
 * the bytes, converted on the processor.
 */
export interface YuvFrame {
  yuv: true;
  w: number;
  h: number;
  y: Uint8Array;
  uv: Uint8Array;
  matrix: number;
}
export type Src = TexImageSource | YuvFrame;
/** Kr, Kb of each matrix code */
const YUV_K: [number, number][] = [
  [0.299, 0.114],
  [0.2126, 0.0722],
  [0.2627, 0.0593],
];
const YUV_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D y_luma;
uniform sampler2D y_chroma;
uniform vec2 y_k;
out vec4 o;
void main() {
  float y = (texture(y_luma, v_uv).r * 255.0 - 16.0) / 219.0;
  vec2 c = (texture(y_chroma, v_uv).rg * 255.0 - 128.0) / 224.0;
  float r = y + 2.0 * (1.0 - y_k.x) * c.y;
  float b = y + 2.0 * (1.0 - y_k.y) * c.x;
  float g = (y - y_k.x * r - y_k.y * b) / (1.0 - y_k.x - y_k.y);
  o = vec4(clamp(vec3(r, g, b), 0.0, 1.0), 1.0);
}`;
/** A texture already on the GPU (the frame snapshot under an adjustment layer, a nested frame); rows are bottom-up. */
export interface GLTex {
  glTex: WebGLTexture;
  w: number;
  h: number;
  /** where the texture sits in the framebuffer: x, y (bottom-left origin), w, h */
  rect: [number, number, number, number];
  /** a copy of the frame being drawn (it is its own backdrop for blend modes) */
  frame?: boolean;
  /** colours are premultiplied by alpha (offscreen targets are transparent) */
  premul?: boolean;
}

export const BLEND_MODES = [
  "normal", "multiply", "screen", "overlay", "softLight", "add", "darken", "lighten",
  "colorDodge", "colorBurn", "hardLight", "linearBurn", "linearLight", "difference", "exclusion", "subtract", "divide",
] as const;
export type BlendMode = (typeof BLEND_MODES)[number];

function compile(gl: WebGL2RenderingContext, vs: string, fs: string): WebGLProgram {
  const mk = (type: number, src: string) => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? "shader");
    return s;
  };
  const p = gl.createProgram()!;
  gl.attachShader(p, mk(gl.VERTEX_SHADER, vs));
  gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs));
  gl.bindAttribLocation(p, 0, "a_pos");
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? "link");
  return p;
}

export interface View {
  s: number;
  ox: number;
  oy: number;
  cw: number;
  ch: number;
  dpr: number;
}

/** Layer natural pixels -> sequence pixels: x' = a*x + c*y + e, y' = b*x + d*y + f. */
export interface Mat {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

interface Fbo {
  fb: WebGLFramebuffer;
  tex: WebGLTexture;
  w: number;
  h: number;
}

export class GLRenderer {
  gl: WebGL2RenderingContext;
  private prog: WebGLProgram;
  private blur: WebGLProgram;
  private yuv: WebGLProgram;
  /** own-decoder frames: their planes and the RGBA texture they are turned into, by clip (texKey) */
  private yuvCache = new WeakMap<object, { y: WebGLTexture; uv: WebGLTexture; fb: WebGLFramebuffer; tex: WebGLTexture; w: number; h: number; stamp: number }>();
  private quad: WebGLVertexArrayObject;
  private loc = new Map<string, WebGLUniformLocation | null>();
  private texCache = new WeakMap<object, { tex: WebGLTexture; w: number; h: number; stamp: number }>();
  private fbos: Fbo[] = [];
  private snap: { tex: WebGLTexture; w: number; h: number } | null = null;
  private snapA: { tex: WebGLTexture; w: number; h: number } | null = null;
  /** framebuffer being drawn into: null = the canvas, else an offscreen nested-sequence target */
  private target: WebGLFramebuffer | null = null;
  private targets: { fbo: Fbo; prev: WebGLFramebuffer | null; view: View }[] = [];
  private nestFbos: Fbo[] = [];
  private luts = new Map<string, { tex: WebGLTexture; n: number } | "loading" | "error">();
  /** called when an asynchronously loaded resource (a LUT) becomes ready */
  onReady: () => void = () => {};

  /** 3D texture of a .cube file, or null while it loads (or when it cannot be read). */
  private lutFor(path: string): { tex: WebGLTexture; n: number } | null {
    const hit = this.luts.get(path);
    if (hit === "loading" || hit === "error") return null;
    if (hit) return hit;
    this.luts.set(path, "loading");
    loadCube(path)
      .then(({ n, data }) => {
        const gl = this.gl;
        const tex = gl.createTexture()!;
        gl.bindTexture(gl.TEXTURE_3D, tex);
        gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        for (const w of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, w, gl.CLAMP_TO_EDGE);
        gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA16F, n, n, n, 0, gl.RGBA, gl.FLOAT, data);
        this.luts.set(path, { tex, n });
        this.onReady();
      })
      .catch(() => this.luts.set(path, "error"));
    return null;
  }

  /** Copies the frame area as composited so far into a texture (source of an adjustment layer). */
  snapshot(seqW: number, seqH: number): GLTex {
    const gl = this.gl;
    const v = this.view;
    const x0 = Math.round(v.ox * v.dpr),
      y0 = Math.round(v.oy * v.dpr);
    const x1 = Math.round((v.ox + seqW * v.s) * v.dpr),
      y1 = Math.round((v.oy + seqH * v.s) * v.dpr);
    const H = Math.round(v.ch * v.dpr);
    // clamp to the canvas: when zoomed in, the parts of the frame off screen are not drawn anyway
    const cx0 = Math.max(0, x0),
      cy0 = Math.max(0, H - y1);
    const w = Math.max(1, x1 - x0),
      h = Math.max(1, y1 - y0);
    // RGB from the canvas: it has no alpha channel, and a copy may only drop components, not add them.
    // Offscreen targets are transparent, so their copy keeps alpha (premultiplied).
    const offscreen = this.target !== null;
    let snap = offscreen ? this.snapA : this.snap;
    if (!snap) {
      const tex = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      snap = { tex, w: 0, h: 0 };
      if (offscreen) this.snapA = snap;
      else this.snap = snap;
    }
    gl.bindTexture(gl.TEXTURE_2D, snap.tex);
    if (snap.w !== w || snap.h !== h) {
      const fmt = offscreen ? gl.RGBA : gl.RGB;
      gl.texImage2D(gl.TEXTURE_2D, 0, fmt, w, h, 0, fmt, gl.UNSIGNED_BYTE, null);
      snap.w = w;
      snap.h = h;
    }
    const cw = Math.min(w - (cx0 - x0), Math.round(v.cw * v.dpr) - cx0);
    const ch = Math.min(h - (cy0 - (H - y1)), H - cy0);
    if (cw > 0 && ch > 0) gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, cx0 - x0, cy0 - (H - y1), cx0, cy0, cw, ch);
    return { glTex: snap.tex, w, h, rect: [x0, H - y1, w, h], frame: true, premul: offscreen };
  }
  private view: View = { s: 1, ox: 0, oy: 0, cw: 1, ch: 1, dpr: 1 };
  private stamp = 0;

  constructor(canvas: HTMLCanvasElement) {
    const gl = canvas.getContext("webgl2", { alpha: false, premultipliedAlpha: true, antialias: true, preserveDrawingBuffer: true });
    if (!gl) throw new Error("WebGL2 is not available");
    this.gl = gl;
    this.prog = compile(gl, VS, FS);
    this.blur = compile(gl, BLIT_VS, BLUR_FS);
    this.yuv = compile(gl, BLIT_VS, YUV_FS);
    this.quad = gl.createVertexArray()!;
    gl.bindVertexArray(this.quad);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  }

  private u(prog: WebGLProgram, name: string) {
    const k = (prog === this.prog ? "m:" : prog === this.blur ? "b:" : "y:") + name;
    if (!this.loc.has(k)) this.loc.set(k, this.gl.getUniformLocation(prog, name));
    return this.loc.get(k)!;
  }

  begin(v: View, seqW: number, seqH: number, bg: string, surround: string) {
    const gl = this.gl;
    this.view = v;
    this.stamp++;
    this.target = null;
    this.targets = [];
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, Math.round(v.cw * v.dpr), Math.round(v.ch * v.dpr));
    gl.disable(gl.SCISSOR_TEST);
    const [r, g, b] = hex(surround);
    gl.clearColor(r, g, b, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    // frame area
    const x0 = Math.round(v.ox * v.dpr),
      y0 = Math.round(v.oy * v.dpr);
    const x1 = Math.round((v.ox + seqW * v.s) * v.dpr),
      y1 = Math.round((v.oy + seqH * v.s) * v.dpr);
    const H = Math.round(v.ch * v.dpr);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(x0, H - y1, Math.max(0, x1 - x0), Math.max(0, y1 - y0));
    const [br, bgc, bb] = hex(bg);
    gl.clearColor(br, bgc, bb, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }

  /**
   * The texture of a picture source. `texKey`: what the texture belongs to when the source object changes with
   * every frame (the own decoder hands a new ImageData each time): the texture is then kept and refilled in place.
   * Keyed by the ImageData itself, three 1080p layers made three new 8 MB textures every frame, and 87% of frames
   * came late.
   */
  private texFor(src: Src, dynamic: boolean, texKey?: object): { tex: WebGLTexture; w: number; h: number } {
    if ("yuv" in src) return this.yuvTex(src, dynamic, texKey ?? src);
    const gl = this.gl;
    const key = texKey ?? (src as unknown as object);
    let e = this.texCache.get(key);
    const w = (src as HTMLVideoElement).videoWidth || (src as HTMLImageElement).naturalWidth || (src as HTMLCanvasElement).width;
    const h = (src as HTMLVideoElement).videoHeight || (src as HTMLImageElement).naturalHeight || (src as HTMLCanvasElement).height;
    if (!e) {
      const tex = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      e = { tex, w: 0, h: 0, stamp: -1 };
      this.texCache.set(key, e);
    }
    if (e.stamp < 0 || (dynamic && e.stamp !== this.stamp)) {
      gl.bindTexture(gl.TEXTURE_2D, e.tex);
      // the same size as last time: filled in place, no new storage
      if (texKey && src instanceof ImageData && e.w === w && e.h === h) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, src);
      else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
      e.w = w;
      e.h = h;
      e.stamp = this.stamp;
    }
    return e;
  }

  /** An own-decoder frame as an RGBA texture: its planes uploaded (a third of RGBA's bytes) and turned into RGB here. */
  private yuvTex(src: YuvFrame, dynamic: boolean, key: object): { tex: WebGLTexture; w: number; h: number } {
    const gl = this.gl;
    const { w, h } = src;
    let e = this.yuvCache.get(key);
    if (!e) {
      const mk = () => {
        const t = gl.createTexture()!;
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        return t;
      };
      e = { y: mk(), uv: mk(), tex: mk(), fb: gl.createFramebuffer()!, w: 0, h: 0, stamp: -1 };
      this.yuvCache.set(key, e);
    }
    if (e.stamp >= 0 && !(dynamic && e.stamp !== this.stamp)) return e;
    if (e.w !== w || e.h !== h) {
      gl.bindTexture(gl.TEXTURE_2D, e.y);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, w, h, 0, gl.RED, gl.UNSIGNED_BYTE, null);
      gl.bindTexture(gl.TEXTURE_2D, e.uv);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG8, w / 2, h / 2, 0, gl.RG, gl.UNSIGNED_BYTE, null);
      gl.bindTexture(gl.TEXTURE_2D, e.tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, e.fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, e.tex, 0);
      e.w = w;
      e.h = h;
    }
    // rows of any width (a plane's rows are not padded to 4 bytes)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, e.uv);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w / 2, h / 2, gl.RG, gl.UNSIGNED_BYTE, src.uv);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, e.y);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RED, gl.UNSIGNED_BYTE, src.y);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    // the texture's first row is the picture's top, as an uploaded picture's
    gl.disable(gl.BLEND);
    gl.disable(gl.SCISSOR_TEST);
    gl.useProgram(this.yuv);
    gl.bindVertexArray(this.quad);
    gl.bindFramebuffer(gl.FRAMEBUFFER, e.fb);
    gl.viewport(0, 0, w, h);
    gl.uniform1i(this.u(this.yuv, "y_luma"), 0);
    gl.uniform1i(this.u(this.yuv, "y_chroma"), 1);
    const [kr, kb] = YUV_K[src.matrix] ?? YUV_K[1];
    gl.uniform2f(this.u(this.yuv, "y_k"), kr, kb);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.target);
    e.stamp = this.stamp;
    return e;
  }

  private fbo(i: number, w: number, h: number): Fbo {
    const gl = this.gl;
    let f = this.fbos[i];
    if (!f) {
      const tex = gl.createTexture()!;
      const fb = gl.createFramebuffer()!;
      f = { fb, tex, w: 0, h: 0 };
      this.fbos[i] = f;
    }
    if (f.w !== w || f.h !== h) {
      gl.bindTexture(gl.TEXTURE_2D, f.tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.bindFramebuffer(gl.FRAMEBUFFER, f.fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, f.tex, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      f.w = w;
      f.h = h;
    }
    return f;
  }

  /**
   * Separable gaussian; sigma in source texels. Large blurs run on a downscaled copy. With `thr` >= 0 it blurs only
   * what is brighter than that (the glow), into the FBO pair starting at `slot`.
   */
  private blurTex(tex: WebGLTexture, w: number, h: number, sigma: number, thr = -1, slot = 0, premul = false): { tex: WebGLTexture; w: number; h: number } {
    const gl = this.gl;
    const ds = Math.max(1, sigma / 10);
    const bw = Math.max(1, Math.round(w / ds)),
      bh = Math.max(1, Math.round(h / ds));
    const s = sigma / ds;
    const A = this.fbo(slot, bw, bh),
      B = this.fbo(slot + 1, bw, bh);
    gl.disable(gl.BLEND);
    gl.disable(gl.SCISSOR_TEST);
    gl.useProgram(this.blur);
    gl.bindVertexArray(this.quad);
    gl.viewport(0, 0, bw, bh);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(this.u(this.blur, "u_tex"), 0);
    gl.uniform1f(this.u(this.blur, "u_sigma"), s);
    gl.uniform1f(this.u(this.blur, "u_thr"), thr);
    gl.uniform1i(this.u(this.blur, "u_srcPremul"), premul ? 1 : 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, A.fb);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform2f(this.u(this.blur, "u_dir"), 1 / bw, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, B.fb);
    gl.bindTexture(gl.TEXTURE_2D, A.tex);
    gl.uniform1f(this.u(this.blur, "u_thr"), -1);
    gl.uniform2f(this.u(this.blur, "u_dir"), 0, 1 / bh);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.target);
    return { tex: B.tex, w: bw, h: bh };
  }

  /**
   * Starts drawing a nested sequence into a transparent, frame-sized offscreen texture (one per nesting level).
   * Layers drawn until endOffscreen() land there with the same maths as on the canvas; the resolution follows the
   * monitor's zoom but never exceeds one texel per frame pixel. Twin: the nested FrameRenderer in export.rs.
   * `scale` (Graphics' 3D layers): texels a frame pixel, in place of that.
   */
  beginOffscreen(seqW: number, seqH: number, scale?: number) {
    const gl = this.gl;
    const v = this.view;
    const max = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    const k = Math.min(scale ?? Math.min(v.s * v.dpr, 1), max / seqW, max / seqH);
    const w = Math.max(1, Math.round(seqW * k)),
      h = Math.max(1, Math.round(seqH * k));
    const depth = this.targets.length;
    let f = this.nestFbos[depth];
    if (!f) {
      f = { fb: gl.createFramebuffer()!, tex: gl.createTexture()!, w: 0, h: 0 };
      this.nestFbos[depth] = f;
    }
    if (f.w !== w || f.h !== h) {
      gl.bindTexture(gl.TEXTURE_2D, f.tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.bindFramebuffer(gl.FRAMEBUFFER, f.fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, f.tex, 0);
      f.w = w;
      f.h = h;
    }
    this.targets.push({ fbo: f, prev: this.target, view: this.view });
    this.target = f.fb;
    this.view = { s: w / seqW, ox: 0, oy: 0, cw: w, ch: h, dpr: 1 };
    gl.bindFramebuffer(gl.FRAMEBUFFER, f.fb);
    gl.viewport(0, 0, w, h);
    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  /** Finishes the innermost offscreen target and returns its texture (premultiplied, bottom-up). */
  endOffscreen(): GLTex {
    const gl = this.gl;
    const top = this.targets.pop()!;
    this.target = top.prev;
    this.view = top.view;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.target);
    gl.viewport(0, 0, Math.round(this.view.cw * this.view.dpr), Math.round(this.view.ch * this.view.dpr));
    const { tex, w, h } = top.fbo;
    return { glTex: tex, w, h, rect: [0, 0, w, h], premul: true };
  }

  /**
   * Draws one layer. `natural` is the layer size in its own pixels; `srcScale` is texture pixels per natural pixel.
   * The blit through the blur FBOs flips the texture vertically, which the shader's v_uv already accounts for.
   */
  drawLayer(
    src: Src | GLTex | null,
    solid: string | null,
    natural: [number, number],
    m: Mat,
    opacity: number,
    fx: ResolvedFx[],
    tx: TxLayer,
    dynamic: boolean,
    seq: [number, number],
    blend: BlendMode = "normal",
    texKey?: object,
  ) {
    const gl = this.gl;
    const v = this.view;
    const blendIdx = Math.max(0, BLEND_MODES.indexOf(blend));
    // modes other than normal read the frame below the layer
    const backdrop = blendIdx > 0 ? (src && "glTex" in src && src.frame ? src : this.snapshot(seq[0], seq[1])) : null;
    let tex: WebGLTexture | null = null;
    let texW = natural[0],
      texH = natural[1];
    let bottomUp = false;
    if (src && "glTex" in src) {
      tex = src.glTex;
      texW = src.w;
      texH = src.h;
      bottomUp = true;
    } else if (src) {
      const t = this.texFor(src, dynamic, texKey);
      tex = t.tex;
      texW = t.w || natural[0];
      texH = t.h || natural[1];
    }
    const get = (type: string) => fx.find((f) => f.type === type);
    // glow: the bright parts of the unblurred picture, blurred (FBO pair 2-3; the layer blur uses 0-1)
    const glowFx = get("glow");
    let glow: WebGLTexture | null = null;
    if (tex && glowFx && glowFx.v.amount[0] > 0.05) {
      const thr = Math.min(1, Math.max(0, glowFx.v.threshold[0] / 100));
      glow = this.blurTex(tex, texW, texH, (glowFx.v.radius[0] * texW) / natural[0], thr, 2, !!(src && "glTex" in src && src.premul)).tex;
    }
    const blurFx = get("blur");
    const blurNat = (blurFx ? blurFx.v.radius[0] : 0) + tx.blur;
    if (tex && blurNat > 0.05) {
      // radius is a standard deviation in natural pixels
      const b = this.blurTex(tex, texW, texH, (blurNat * texW) / natural[0]);
      tex = b.tex;
      texW = b.w;
      texH = b.h;
    }
    gl.useProgram(this.prog);
    gl.bindVertexArray(this.quad);
    gl.viewport(0, 0, Math.round(v.cw * v.dpr), Math.round(v.ch * v.dpr));
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    // keep the frame clip
    const x0 = Math.round(v.ox * v.dpr),
      y0 = Math.round(v.oy * v.dpr);
    const x1 = Math.round((v.ox + seq[0] * v.s) * v.dpr),
      y1 = Math.round((v.oy + seq[1] * v.s) * v.dpr);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(x0, Math.round(v.ch * v.dpr) - y1, Math.max(0, x1 - x0), Math.max(0, y1 - y0));
    const U = (n: string) => this.u(this.prog, n);
    gl.uniform2f(U("u_size"), natural[0], natural[1]);
    gl.uniformMatrix3fv(U("u_m"), false, [m.a, m.b, 0, m.c, m.d, 0, m.e, m.f, 1]);
    gl.uniform3f(U("u_view"), v.s, v.ox, v.oy);
    gl.uniform2f(U("u_canvas"), v.cw, v.ch);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(U("u_tex"), 0);
    gl.uniform1i(U("u_solid"), solid ? 1 : 0);
    gl.uniform1i(U("u_premul"), src && "glTex" in src && src.premul ? 1 : 0);
    const sc = hex(solid ?? "#000000");
    gl.uniform3f(U("u_solidColor"), sc[0], sc[1], sc[2]);
    gl.uniform2f(U("u_texel"), 1 / texW, 1 / texH);
    gl.uniform1f(U("u_opacity"), opacity);
    const flip = get("flip");
    const fv = flip?.v.v[0] ?? 0;
    gl.uniform2f(U("u_flip"), flip?.v.h[0] ?? 0, bottomUp ? 1 - fv : fv);
    const crop = get("crop");
    gl.uniform4f(U("u_crop"), (crop?.v.left[0] ?? 0) / 100, (crop?.v.top[0] ?? 0) / 100, (crop?.v.right[0] ?? 0) / 100, (crop?.v.bottom[0] ?? 0) / 100);
    const sh = get("sharpen");
    gl.uniform1f(U("u_sharpen"), sh ? sh.v.amount[0] / 100 : 0);
    const ck = get("chromakey");
    gl.uniform1i(U("u_chroma"), ck ? 1 : 0);
    if (ck) {
      gl.uniform3f(U("u_key"), ck.v.key[0] / 255, ck.v.key[1] / 255, ck.v.key[2] / 255);
      gl.uniform3f(U("u_chromaP"), ck.v.similarity[0] / 100, ck.v.smoothness[0] / 100, ck.v.spill[0] / 100);
    }
    const col = get("color");
    gl.uniform1i(U("u_color"), col ? 1 : 0);
    if (col) {
      gl.uniform3f(U("u_col1"), col.v.exposure[0], col.v.contrast[0], col.v.saturation[0]);
      gl.uniform3f(U("u_col2"), col.v.temperature[0], col.v.tint[0], col.v.hue[0]);
    }
    const vig = get("vignette");
    gl.uniform1i(U("u_vig"), vig ? 1 : 0);
    if (vig) gl.uniform3f(U("u_vigP"), vig.v.amount[0] / 100, vig.v.size[0] / 100, vig.v.softness[0] / 100);
    const fr = get("frame");
    gl.uniform1i(U("u_frame"), fr ? 1 : 0);
    if (fr) {
      gl.uniform2f(U("u_frameP"), fr.v.radius[0], fr.v.border[0]);
      gl.uniform3f(U("u_frameColor"), fr.v.color[0] / 255, fr.v.color[1] / 255, fr.v.color[2] / 255);
    }
    const shp = get("mask");
    gl.uniform1i(U("u_shp"), shp ? 1 : 0);
    if (shp) {
      gl.uniform4f(U("u_shpP"), shp.v.x[0] / 100, shp.v.y[0] / 100, shp.v.width[0] / 100, shp.v.height[0] / 100);
      gl.uniform3f(U("u_shpF"), shp.v.feather[0] / 100, shp.v.ellipse[0], shp.v.invert[0]);
    }
    gl.uniform1i(U("u_mask"), tx.mask ? 1 : 0);
    if (tx.mask) gl.uniform4f(U("u_maskR"), ...tx.mask);
    gl.uniform4f(U("u_dip"), ...tx.dip);
    const pix = get("pixelate");
    gl.uniform1f(U("u_pix"), pix ? pix.v.size[0] : 0);
    const split = get("rgbsplit");
    const sa = split ? (split.v.angle[0] * Math.PI) / 180 : 0;
    const sd = split ? split.v.amount[0] : 0;
    gl.uniform2f(U("u_split"), (sd * Math.cos(sa)) / natural[0], (sd * Math.sin(sa)) / natural[1]);
    const lk = get("lumakey");
    gl.uniform1i(U("u_lkOn"), lk ? 1 : 0);
    if (lk) gl.uniform3f(U("u_lk"), lk.v.threshold[0] / 100, lk.v.softness[0] / 100, lk.v.invert[0]);
    gl.uniform3f(U("u_col3"), col?.v.shadows?.[0] ?? 0, col?.v.highlights?.[0] ?? 0, col?.v.vibrance?.[0] ?? 0);
    gl.uniform1i(U("u_glowOn"), glow ? 1 : 0);
    gl.uniform1i(U("u_glow"), 3);
    if (glow) {
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, glow);
      gl.uniform1f(U("u_glowAmt"), glowFx!.v.amount[0] / 100);
      gl.activeTexture(gl.TEXTURE0);
    }
    const grain = get("grain");
    gl.uniform1i(U("u_grainOn"), grain ? 1 : 0);
    if (grain) gl.uniform3f(U("u_grain"), grain.v.amount[0] / 100, Math.max(0.5, grain.v.size[0]), grain.v.seed?.[0] ?? 0);
    const bars = get("letterbox");
    gl.uniform1i(U("u_barsOn"), bars ? 1 : 0);
    if (bars) gl.uniform4f(U("u_bars"), Math.max(0.1, bars.v.ratio[0]), bars.v.color[0] / 255, bars.v.color[1] / 255, bars.v.color[2] / 255);
    const lutFx = get("lut");
    const lut = lutFx?.data?.path ? this.lutFor(lutFx.data.path) : null;
    gl.uniform1i(U("u_lutOn"), lut ? 1 : 0);
    // the 3D sampler must never share a unit with the 2D ones (INVALID_OPERATION on draw), even when unused
    gl.uniform1i(U("u_lut"), 2);
    if (lut) {
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_3D, lut.tex);
      gl.uniform2f(U("u_lutP"), lut.n, Math.min(1, Math.max(0, lutFx!.v.intensity[0] / 100)));
      gl.activeTexture(gl.TEXTURE0);
    }
    gl.uniform1i(U("u_blend"), blendIdx);
    if (backdrop) {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, backdrop.glTex);
      gl.uniform1i(U("u_bd"), 1);
      gl.uniform4f(U("u_bdRect"), ...backdrop.rect);
      gl.activeTexture(gl.TEXTURE0);
    }
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /** RGBA of one screen pixel (css px), for the chroma-key eyedropper. */
  pick(x: number, y: number): [number, number, number] {
    const gl = this.gl;
    const v = this.view;
    const px = new Uint8Array(4);
    gl.readPixels(Math.round(x * v.dpr), Math.round((v.ch - y) * v.dpr), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return [px[0], px[1], px[2]];
  }
}

/** Parses a .cube 3D LUT into RGBA float texels (r fastest), matching src-tauri/src/lut.rs. */
async function loadCube(path: string): Promise<{ n: number; data: Float32Array }> {
  const text = await api.readText(path);
  let n = 0;
  const lo = [0, 0, 0],
    hi = [1, 1, 1];
  const vals: number[] = [];
  for (const line of text.split(/\r?\n/)) {
    const l = line.trim();
    if (!l || l.startsWith("#")) continue;
    const parts = l.split(/\s+/);
    if (parts[0] === "LUT_3D_SIZE") n = parseInt(parts[1]);
    else if (parts[0] === "DOMAIN_MIN") parts.slice(1, 4).forEach((v, i) => (lo[i] = parseFloat(v)));
    else if (parts[0] === "DOMAIN_MAX") parts.slice(1, 4).forEach((v, i) => (hi[i] = parseFloat(v)));
    else if (/^[-+.\d]/.test(parts[0]) && parts.length >= 3) for (let i = 0; i < 3; i++) vals.push((parseFloat(parts[i]) - lo[i]) / (hi[i] - lo[i]));
  }
  if (n < 2 || vals.length !== n * n * n * 3) throw new Error("not a 3D .cube LUT");
  const data = new Float32Array(n * n * n * 4);
  for (let i = 0; i < n * n * n; i++) {
    data[i * 4] = vals[i * 3];
    data[i * 4 + 1] = vals[i * 3 + 1];
    data[i * 4 + 2] = vals[i * 3 + 2];
    data[i * 4 + 3] = 1;
  }
  return { n, data };
}

function hex(c: string): [number, number, number] {
  const n = parseInt(c.replace("#", "").slice(0, 6), 16) || 0;
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
