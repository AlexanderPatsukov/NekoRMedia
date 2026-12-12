// Draws a layer bent by the Puppet effect (puppet.ts): its picture on the mesh's triangles, each corner sampled where
// it was on the unbent layer and drawn where the pins moved it. The mesh is built from the layer's picture the first
// time the effect draws (and again when its triangles, expansion or the layer's size change), then kept in the
// effect's data so every frame and every export uses the same one.
import { bend, buildMesh, decodeMesh, encodeMesh, meshKey, pinKey, pinsOf, type Mesh, type PinNow } from "./puppet";

export interface MeshTex {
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

/** The picture is read this small (longer side, samples) to find its outline. */
const ALPHA_MAX = 256;

const QUAD_VS = `#version 300 es
layout(location = 0) in vec2 a_pos;
out vec2 v_uv;
void main() { v_uv = a_pos; gl_Position = vec4(a_pos * 2.0 - 1.0, 0.0, 1.0); }`;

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

/** A corner: where it was on the unbent layer and where it is now, both in layer px (y down). */
const MESH_VS = `#version 300 es
layout(location = 0) in vec2 a_rest;
layout(location = 1) in vec2 a_pos;
uniform vec2 u_size;
uniform int u_srcFlip;
out vec2 v_uv;
void main() {
  vec2 uv = vec2(a_rest.x / u_size.x, 1.0 - a_rest.y / u_size.y);
  if (u_srcFlip == 1) uv.y = 1.0 - uv.y;
  v_uv = uv;
  gl_Position = vec4(a_pos.x / u_size.x * 2.0 - 1.0, 1.0 - a_pos.y / u_size.y * 2.0, 0.0, 1.0);
}`;

const MESH_FS = `#version 300 es
precision highp float;
precision highp int;
in vec2 v_uv;
uniform sampler2D u_src;
uniform int u_srcPremul;
out vec4 o;
void main() {
  vec4 c = texture(u_src, v_uv);
  if (u_srcPremul == 0) c.rgb *= c.a;
  o = c;
}`;

/** The pins' values now, from the effect's values `v` and the pins kept in its data. */
export function pinsNow(v: Record<string, number[]>, data: Record<string, string> | undefined): PinNow[] {
  return pinsOf(data).map((p) => {
    const pos = v[pinKey.pos(p.id)] ?? p.rest;
    const at: [number, number] = [pos[0] ?? 0, pos[1] ?? 0];
    if (p.kind === "d") return { kind: "d", rest: p.rest, pos: at };
    if (p.kind === "s") return { kind: "s", rest: at, pos: at, amt: v[pinKey.amt(p.id)]?.[0] ?? 0.5 };
    return { kind: "o", rest: at, pos: at, front: v[pinKey.front(p.id)]?.[0] ?? 50, ext: v[pinKey.ext(p.id)]?.[0] ?? 40 };
  });
}

/** The effect's mesh when it is up to date for these settings, else null. */
export function meshOf(v: Record<string, number[]>, data: Record<string, string> | undefined, size: [number, number]): Mesh | null {
  if (!data?.mesh || data.meshKey !== meshKey(v.triangles?.[0] ?? 350, v.expansion?.[0] ?? 3, size)) return null;
  return decodeMesh(data.mesh);
}

export class PuppetGL {
  private copy: WebGLProgram;
  private prog: WebGLProgram;
  private quad: WebGLVertexArrayObject;
  private vao: WebGLVertexArrayObject;
  private vbuf: WebGLBuffer;
  private ibuf: WebGLBuffer;
  private locs = new Map<string, WebGLUniformLocation | null>();
  constructor(readonly gl: WebGL2RenderingContext) {
    this.copy = this.link(QUAD_VS, COPY_FS);
    this.prog = this.link(MESH_VS, MESH_FS);
    const corners = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, corners);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    this.quad = gl.createVertexArray()!;
    gl.bindVertexArray(this.quad);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.vao = gl.createVertexArray()!;
    gl.bindVertexArray(this.vao);
    this.vbuf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbuf);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
    this.ibuf = gl.createBuffer()!;
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibuf);
    gl.bindVertexArray(null);
  }

  private link(vsrc: string, fsrc: string): WebGLProgram {
    const gl = this.gl;
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? "puppet");
      return s;
    };
    const p = gl.createProgram()!;
    gl.attachShader(p, sh(gl.VERTEX_SHADER, vsrc));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fsrc));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? "puppet");
    return p;
  }

  private u(p: WebGLProgram, n: string) {
    const key = `${p === this.prog ? "m" : "c"}:${n}`;
    if (!this.locs.has(key)) this.locs.set(key, this.gl.getUniformLocation(p, n));
    return this.locs.get(key)!;
  }

  /** The picture's alpha, small, rows top first. */
  private alpha(take: (w: number, h: number) => Slot, src: MeshTex): { a: Uint8Array; w: number; h: number } {
    const gl = this.gl;
    const k = Math.min(1, ALPHA_MAX / Math.max(src.w, src.h));
    const w = Math.max(1, Math.round(src.w * k)),
      h = Math.max(1, Math.round(src.h * k));
    const s = take(w, h);
    gl.bindFramebuffer(gl.FRAMEBUFFER, s.fb);
    gl.viewport(0, 0, w, h);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.BLEND);
    gl.useProgram(this.copy);
    gl.bindVertexArray(this.quad);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, src.tex);
    gl.uniform1i(this.u(this.copy, "u_src"), 0);
    gl.uniform1i(this.u(this.copy, "u_srcFlip"), src.flip ? 1 : 0);
    gl.uniform1i(this.u(this.copy, "u_srcPremul"), src.premul ? 1 : 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    const raw = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, raw);
    const a = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) a[y * w + x] = raw[((h - 1 - y) * w + x) * 4 + 3];
    return { a, w, h };
  }

  /**
   * Bends `src`, the picture of a layer `size` px big. `data` is the effect's own (its pins; the mesh is stored there
   * the first time). Returns the new picture and how many render targets it took.
   */
  run(take: (w: number, h: number) => Slot, src: MeshTex, size: [number, number], v: Record<string, number[]>, data: Record<string, string> | undefined): { out: MeshTex; taken: number } {
    const gl = this.gl;
    let taken = 0;
    if (!data || !pinsOf(data).length) return { out: src, taken };
    let mesh = meshOf(v, data, size);
    if (!mesh) {
      const al = this.alpha((w, h) => (taken++, take(w, h)), src);
      mesh = buildMesh(al.a, al.w, al.h, size, v.triangles?.[0] ?? 350, v.expansion?.[0] ?? 3);
      data.mesh = encodeMesh(mesh);
      data.meshKey = meshKey(v.triangles?.[0] ?? 350, v.expansion?.[0] ?? 3, size);
    }
    const b = bend(mesh, pinsNow(v, data));
    if (!b) return { out: src, taken };
    const N = mesh.v.length / 2;
    const vb = new Float32Array(N * 4);
    for (let i = 0; i < N; i++) {
      vb[i * 4] = mesh.v[i * 2];
      vb[i * 4 + 1] = mesh.v[i * 2 + 1];
      vb[i * 4 + 2] = b.pos[i * 2];
      vb[i * 4 + 3] = b.pos[i * 2 + 1];
    }
    const nt = mesh.t.length / 3;
    const ib = N < 65536 ? new Uint16Array(nt * 3) : new Uint32Array(nt * 3);
    for (let k = 0; k < nt; k++) {
      const t = b.order[k];
      ib[k * 3] = mesh.t[t * 3];
      ib[k * 3 + 1] = mesh.t[t * 3 + 1];
      ib[k * 3 + 2] = mesh.t[t * 3 + 2];
    }
    const s = take(src.w, src.h);
    taken++;
    gl.bindFramebuffer(gl.FRAMEBUFFER, s.fb);
    gl.viewport(0, 0, src.w, src.h);
    gl.disable(gl.SCISSOR_TEST);
    const cc = gl.getParameter(gl.COLOR_CLEAR_VALUE) as Float32Array;
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.clearColor(cc[0], cc[1], cc[2], cc[3]);
    const bf = [gl.BLEND_SRC_RGB, gl.BLEND_DST_RGB, gl.BLEND_SRC_ALPHA, gl.BLEND_DST_ALPHA].map((q) => gl.getParameter(q) as number);
    gl.enable(gl.BLEND);
    // parts that cross: the one in front is drawn over the one behind
    gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const p = this.prog;
    gl.useProgram(p);
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbuf);
    gl.bufferData(gl.ARRAY_BUFFER, vb, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, ib, gl.DYNAMIC_DRAW);
    gl.uniform2f(this.u(p, "u_size"), size[0], size[1]);
    gl.uniform1i(this.u(p, "u_srcFlip"), src.flip ? 1 : 0);
    gl.uniform1i(this.u(p, "u_srcPremul"), src.premul ? 1 : 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, src.tex);
    gl.uniform1i(this.u(p, "u_src"), 0);
    gl.drawElements(gl.TRIANGLES, nt * 3, ib instanceof Uint16Array ? gl.UNSIGNED_SHORT : gl.UNSIGNED_INT, 0);
    gl.blendFuncSeparate(bf[0], bf[1], bf[2], bf[3]);
    gl.disable(gl.BLEND);
    gl.bindVertexArray(null);
    return { out: { tex: s.tex, w: src.w, h: src.h, flip: false, premul: true }, taken };
  }
}
