// Draws the particles of particles.ts on the GPU: one small quad a particle (instanced), shaped in the fragment
// shader (a soft dot, a glow, a spark stretched along its path, a puff of smoke, a composition's picture...).
import { PF, simulate, type PixelMap, type PSource } from "./particles";

/** What the renderer adds to a particle effect for drawing it. */
export interface SimIn {
  src: PSource;
  /** the open shutter in seconds when the layer has motion blur (particles streak along their paths), else 0 */
  shutter: number;
  /** a composition's picture for the Composition particle type */
  sprite?: SimTex | null;
}

export interface SimTex {
  tex: WebGLTexture;
  w: number;
  h: number;
  /** rows top first (an uploaded canvas) */
  flip: boolean;
  premul: boolean;
}

interface Slot {
  fb: WebGLFramebuffer;
  tex: WebGLTexture;
  w: number;
  h: number;
}

const QUAD_VS = `#version 300 es
layout(location = 0) in vec2 a_pos;
out vec2 v_uv;
void main() { v_uv = a_pos; gl_Position = vec4(a_pos * 2.0 - 1.0, 0.0, 1.0); }`;

/** A picture copied as it is (premultiplied), rows bottom-up. */
const COPY_FS = `#version 300 es
precision highp float;
precision highp int;
in vec2 v_uv;
uniform sampler2D u_src;
uniform int u_srcFlip;
uniform int u_srcPremul;
out vec4 o;
void main() {
  vec4 c = texture(u_src, u_srcFlip == 1 ? vec2(v_uv.x, 1.0 - v_uv.y) : v_uv);
  if (u_srcPremul == 0) c.rgb *= c.a;
  o = c;
}`;

const P_VS = `#version 300 es
layout(location = 0) in vec2 a_corner;
layout(location = 1) in vec4 a_pst;
layout(location = 2) in vec4 a_col;
layout(location = 3) in vec4 a_vel;
uniform vec2 u_tsize;
uniform float u_scale;
uniform float u_stretch;
uniform float u_shutter;
uniform int u_type;
uniform float u_aspect;
out vec2 v_q;
out vec4 v_col;
out float v_ext;
out float v_seed;
void main() {
  float s = max(a_pst.z, 0.0);
  float fade = 1.0;
  // a particle under two pixels across is drawn two pixels across and fainter (it would flicker in and out)
  float spx = s * u_scale;
  if (spx < 2.0) {
    fade = (spx * spx) / 4.0;
    s = 2.0 / u_scale;
  }
  float sp = length(a_vel.xy);
  float L = s + (u_stretch * 0.05 + u_shutter) * sp;
  bool streak = L > s * 1.02 && sp > 1e-3;
  float ang = streak ? atan(a_vel.y, a_vel.x) : a_pst.w;
  vec2 q = a_corner * 2.0 - 1.0;
  vec2 loc = vec2(q.x * (streak ? L : s) * 0.5, q.y * s * 0.5 * (u_type == 9 ? u_aspect : 1.0));
  float c = cos(ang), sn = sin(ang);
  vec2 p = a_pst.xy + vec2(loc.x * c - loc.y * sn, loc.x * sn + loc.y * c);
  vec2 px = p * u_scale;
  gl_Position = vec4(px.x / u_tsize.x * 2.0 - 1.0, 1.0 - px.y / u_tsize.y * 2.0, 0.0, 1.0);
  v_q = q;
  v_ext = streak ? L / s : 1.0;
  v_col = vec4(a_col.rgb, a_col.a * fade);
  v_seed = a_vel.z;
}`;

const P_FS = `#version 300 es
precision highp float;
precision highp int;
in vec2 v_q;
in vec4 v_col;
in float v_ext;
in float v_seed;
uniform int u_type;
uniform float u_feather;
uniform float u_mix;
uniform sampler2D u_sprite;
uniform int u_spriteFlip;
uniform int u_spritePremul;
uniform int u_hasSprite;
out vec4 o;
float h21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float vn(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h21(i), h21(i + vec2(1, 0)), f.x), mix(h21(i + vec2(0, 1)), h21(i + vec2(1, 1)), f.x), f.y);
}
void main() {
  // the quad's length past its round ends when it streaks: distances are to a capsule
  float xq = v_q.x * v_ext;
  vec2 cq = vec2(max(abs(xq) - (v_ext - 1.0), 0.0), v_q.y);
  float r = length(cq);
  float fe = max(u_feather / 100.0, 0.02);
  float a = 0.0, hot = 0.0;
  vec3 col = v_col.rgb;
  if (u_type == 9 && u_hasSprite == 1) {
    vec2 uv = v_q * 0.5 + 0.5;
    vec4 t = texture(u_sprite, u_spriteFlip == 1 ? uv : vec2(uv.x, 1.0 - uv.y));
    if (u_spritePremul == 0) t.rgb *= t.a;
    o = t * v_col.a * u_mix;
    return;
  }
  if (u_type == 1) {
    float core = exp(-r * r * 40.0);
    a = clamp(exp(-r * r * (3.0 + 6.0 * (1.0 - fe))) * 0.85 + core * 0.5, 0.0, 1.0) * (1.0 - smoothstep(0.85, 1.0, r));
    hot = core * 0.5;
  } else if (u_type == 2) a = 1.0 - smoothstep(1.0 - max(fe * 0.3, 0.06), 1.0, r);
  else if (u_type == 3) a = 1.0 - smoothstep(1.0 - max(fe * 0.3, 0.04), 1.0, max(abs(v_q.x), abs(v_q.y)));
  else if (u_type == 4) {
    float th = atan(cq.y, xq);
    float rr = mix(0.42, 1.0, pow(abs(cos(th * 2.5)), 6.0));
    a = 1.0 - smoothstep(rr - 0.06 - fe * 0.2, rr, r);
  } else if (u_type == 5) {
    hot = pow(clamp(1.0 - r * 1.8, 0.0, 1.0), 2.0);
    a = clamp(pow(clamp(1.0 - r, 0.0, 1.0), 1.5) + hot, 0.0, 1.0);
  } else if (u_type == 6) {
    float n = vn(v_q * 2.2 + v_seed * 37.0) * 0.6 + vn(v_q * 4.7 - v_seed * 11.0) * 0.4;
    a = (1.0 - smoothstep(0.15, 1.0, r)) * smoothstep(0.25, 0.8, n + 0.35 * (1.0 - r));
  } else if (u_type == 7) {
    float d = (r - 0.78) / (0.08 + fe * 0.15);
    a = exp(-d * d) * (1.0 - smoothstep(0.95, 1.0, r));
  } else if (u_type == 8) {
    float dr = (r - 0.88) / 0.07;
    float rim = exp(-dr * dr);
    vec2 d = v_q - vec2(-0.38, -0.38);
    float hl = exp(-dot(d, d) * 30.0) * 0.9;
    a = clamp(rim * 0.8 + 0.12 * (1.0 - smoothstep(0.8, 1.0, r)) + hl, 0.0, 1.0) * (1.0 - smoothstep(0.97, 1.0, r));
    hot = hl;
  } else a = 1.0 - smoothstep(1.0 - fe, 1.0, r);
  col = mix(col, vec3(1.0), clamp(hot, 0.0, 1.0) * 0.7);
  o = vec4(col * a, a) * v_col.a * u_mix;
}`;

/** The most pixels across of the layer picture read back for the layer emitter. */
const PIX_MAX = 200;

/** Particle drawing for one GL context. */
export class ParticleGL {
  private copy: WebGLProgram;
  private prog: WebGLProgram;
  private quad: WebGLVertexArrayObject;
  private pvao: WebGLVertexArrayObject;
  private inst: WebGLBuffer;
  private locs = new Map<string, WebGLUniformLocation | null>();
  constructor(readonly gl: WebGL2RenderingContext) {
    this.copy = this.link(QUAD_VS, COPY_FS);
    this.prog = this.link(P_VS, P_FS);
    const corners = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, corners);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    this.quad = gl.createVertexArray()!;
    gl.bindVertexArray(this.quad);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.pvao = gl.createVertexArray()!;
    gl.bindVertexArray(this.pvao);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.inst = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.inst);
    for (let k = 0; k < 3; k++) {
      gl.enableVertexAttribArray(1 + k);
      gl.vertexAttribPointer(1 + k, 4, gl.FLOAT, false, PF * 4, k * 16);
      gl.vertexAttribDivisor(1 + k, 1);
    }
    gl.bindVertexArray(null);
  }

  private link(vsrc: string, fsrc: string): WebGLProgram {
    const gl = this.gl;
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? "particles");
      return s;
    };
    const p = gl.createProgram()!;
    gl.attachShader(p, sh(gl.VERTEX_SHADER, vsrc));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fsrc));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? "particles");
    return p;
  }

  private u(p: WebGLProgram, n: string) {
    const key = `${p === this.prog ? "p" : "c"}:${n}`;
    if (!this.locs.has(key)) this.locs.set(key, this.gl.getUniformLocation(p, n));
    return this.locs.get(key)!;
  }

  /** Copies `src` into the bound target (its whole viewport). */
  private copyIn(src: SimTex) {
    const gl = this.gl;
    gl.useProgram(this.copy);
    gl.bindVertexArray(this.quad);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, src.tex);
    gl.uniform1i(this.u(this.copy, "u_src"), 0);
    gl.uniform1i(this.u(this.copy, "u_srcFlip"), src.flip ? 1 : 0);
    gl.uniform1i(this.u(this.copy, "u_srcPremul"), src.premul ? 1 : 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /** The layer picture, small, read back for the layer emitter (rows top first). */
  private pixels(take: (w: number, h: number) => Slot, src: SimTex, size: [number, number]): PixelMap {
    const gl = this.gl;
    const k = Math.min(1, PIX_MAX / Math.max(src.w, src.h));
    const w = Math.max(1, Math.round(src.w * k)),
      h = Math.max(1, Math.round(src.h * k));
    const s = take(w, h);
    gl.bindFramebuffer(gl.FRAMEBUFFER, s.fb);
    gl.viewport(0, 0, w, h);
    gl.disable(gl.BLEND);
    this.copyIn(src);
    const raw = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, raw);
    const data = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) data.set(raw.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
    return { w, h, data, sx: size[0] / w, sy: size[1] / h };
  }

  /**
   * Draws the particle effect `v` (values at layer time `time`) over or in place of `src`, a picture of a layer
   * `size` px big. Returns the new picture and how many targets it took.
   */
  run(take: (w: number, h: number) => Slot, src: SimTex, size: [number, number], v: Record<string, number[]>, sim: SimIn, time: number): { out: SimTex; taken: number } {
    const gl = this.gl;
    let taken = 0;
    const one = (k: string, d = 0) => v[k]?.[0] ?? d;
    const pix =
      Math.round(one("emitter")) === 5
        ? this.pixels((w, h) => {
            taken++;
            return take(w, h);
          }, src, size)
        : null;
    const sm = simulate(sim.src, time, { size, pixels: pix });
    const s = take(src.w, src.h);
    taken++;
    gl.bindFramebuffer(gl.FRAMEBUFFER, s.fb);
    gl.viewport(0, 0, src.w, src.h);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.BLEND);
    const cc = gl.getParameter(gl.COLOR_CLEAR_VALUE) as Float32Array;
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.clearColor(cc[0], cc[1], cc[2], cc[3]);
    const pic = Math.round(one("layerPic"));
    if (pic === 1 || (pic === 2 && Math.round(one("mode")) === 1 && time < one("burstAt"))) this.copyIn(src);
    if (sm.n) {
      const bf = [gl.BLEND_SRC_RGB, gl.BLEND_DST_RGB, gl.BLEND_SRC_ALPHA, gl.BLEND_DST_ALPHA].map((q) => gl.getParameter(q) as number);
      const type = Math.round(one("ptype", 1));
      gl.enable(gl.BLEND);
      if (Math.round(one("blend", 1)) === 1) gl.blendFunc(gl.ONE, gl.ONE);
      else gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      const p = this.prog;
      gl.useProgram(p);
      gl.bindVertexArray(this.pvao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.inst);
      gl.bufferData(gl.ARRAY_BUFFER, sm.data.subarray(0, sm.n * PF), gl.DYNAMIC_DRAW);
      gl.uniform2f(this.u(p, "u_tsize"), src.w, src.h);
      gl.uniform1f(this.u(p, "u_scale"), src.w / Math.max(1, size[0]));
      gl.uniform1f(this.u(p, "u_stretch"), Math.max(0, one("stretch")) + (type === 5 ? 0.3 : 0));
      gl.uniform1f(this.u(p, "u_shutter"), sim.shutter);
      gl.uniform1i(this.u(p, "u_type"), type);
      gl.uniform1f(this.u(p, "u_feather"), one("feather", 50));
      gl.uniform1f(this.u(p, "u_mix"), Math.max(0, Math.min(100, one("mix", 100))) / 100);
      const sp = type === 9 ? sim.sprite : null;
      gl.uniform1f(this.u(p, "u_aspect"), sp ? sp.h / Math.max(1, sp.w) : 1);
      gl.uniform1i(this.u(p, "u_hasSprite"), sp ? 1 : 0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, sp ? sp.tex : src.tex);
      gl.uniform1i(this.u(p, "u_sprite"), 0);
      gl.uniform1i(this.u(p, "u_spriteFlip"), sp?.flip ? 1 : 0);
      gl.uniform1i(this.u(p, "u_spritePremul"), sp && !sp.premul ? 0 : 1);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, sm.n);
      gl.blendFuncSeparate(bf[0], bf[1], bf[2], bf[3]);
      gl.disable(gl.BLEND);
    }
    gl.bindVertexArray(null);
    return { out: { tex: s.tex, w: src.w, h: src.h, flip: false, premul: true }, taken };
  }
}
