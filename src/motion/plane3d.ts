// Draws one 3D layer: its flat picture laid on its plane in space and seen through the camera, lit by up to four
// lights (plus the ambient ones) with After Effects' material options, and darkened where other layers stand between
// it and a light that makes shadows. One pass over the whole frame: each pixel's ray from the camera meets the
// plane, so the picture is in true perspective.
import type { Cam, Light, Plane, V3 } from "./three";

const VS = `#version 300 es
layout(location = 0) in vec2 a_pos;
void main() { gl_Position = vec4(a_pos * 2.0 - 1.0, 0.0, 1.0); }`;

const FS = `#version 300 es
precision highp float;
uniform vec2 u_comp;        // composition px
uniform vec2 u_fb;          // target px
uniform vec3 u_camPos;
uniform mat3 u_camR;        // columns: right, down, forward
uniform float u_zoom;
uniform sampler2D u_tex;    // the flat picture: premultiplied, rows bottom-up
uniform vec3 u_O;
uniform vec3 u_U;
uniform vec3 u_V;
uniform int u_lit;
uniform vec3 u_ambient;
uniform int u_nl;
uniform int u_ltype[4];     // 0 parallel, 1 spot, 2 point
uniform vec3 u_lpos[4];
uniform vec3 u_ldir[4];
uniform vec3 u_lcol[4];
uniform vec2 u_lcone[4];    // cosines: outer, inner
uniform vec3 u_lfall[4];    // mode, radius, distance
uniform vec3 u_lshadow[4];  // makes shadows, darkness, diffusion px
uniform vec4 u_mat;         // ambient, diffuse, specular, shininess exponent
uniform float u_metal;
uniform int u_takeShadows;
uniform int u_nc;
uniform sampler2D u_ct0;
uniform sampler2D u_ct1;
uniform sampler2D u_ct2;
uniform sampler2D u_ct3;
uniform vec3 u_cO[4];
uniform vec3 u_cU[4];
uniform vec3 u_cV[4];
out vec4 o;

// where on a plane (fractions of its edges) a point on it lies
vec2 planeUV(vec3 p, vec3 O, vec3 U, vec3 V) {
  vec3 d = p - O;
  float uu = dot(U, U), uv = dot(U, V), vv = dot(V, V);
  float du = dot(d, U), dv = dot(d, V);
  float det = max(uu * vv - uv * uv, 1e-12);
  return vec2((du * vv - dv * uv) / det, (dv * uu - du * uv) / det);
}

float tap(int j, vec2 q) {
  if (q.x < 0.0 || q.x > 1.0 || q.y < 0.0 || q.y > 1.0) return 0.0;
  vec2 st = vec2(q.x, 1.0 - q.y);
  if (j == 0) return texture(u_ct0, st).a;
  if (j == 1) return texture(u_ct1, st).a;
  if (j == 2) return texture(u_ct2, st).a;
  return texture(u_ct3, st).a;
}

// how much of light i reaches p: each caster between them takes its opacity times the shadow's darkness
float lightThrough(int i, vec3 p) {
  vec3 toL;
  float far;
  if (u_ltype[i] == 0) {
    toL = -u_ldir[i];
    far = 1e9;
  } else {
    vec3 dl = u_lpos[i] - p;
    far = length(dl);
    toL = dl / max(far, 1e-6);
  }
  float through = 1.0;
  for (int j = 0; j < 4; j++) {
    if (j >= u_nc) break;
    vec3 n = cross(u_cU[j], u_cV[j]);
    float den = dot(toL, n);
    if (abs(den) < 1e-9) continue;
    float t = dot(u_cO[j] - p, n) / den;
    if (t <= 0.5 || t >= far) continue;
    vec2 q = planeUV(p + toL * t, u_cO[j], u_cU[j], u_cV[j]);
    float a = tap(j, q);
    float soft = u_lshadow[i].z;
    if (soft > 0.0) {
      vec2 r = vec2(soft / max(length(u_cU[j]), 1.0), soft / max(length(u_cV[j]), 1.0));
      a = (2.0 * a + tap(j, q + vec2(r.x, 0.0)) + tap(j, q - vec2(r.x, 0.0)) + tap(j, q + vec2(0.0, r.y)) + tap(j, q - vec2(0.0, r.y))) / 6.0;
    }
    through *= 1.0 - a * u_lshadow[i].y;
  }
  return through;
}

void main() {
  vec2 s = vec2(gl_FragCoord.x * u_comp.x / u_fb.x, u_comp.y - gl_FragCoord.y * u_comp.y / u_fb.y);
  vec3 r = u_camR * vec3(s.x - 0.5 * u_comp.x, s.y - 0.5 * u_comp.y, u_zoom);
  vec3 N = cross(u_U, u_V);
  float den = dot(r, N);
  float k = abs(den) < 1e-12 ? -1.0 : dot(u_O - u_camPos, N) / den;
  vec3 P = u_camPos + r * k;
  vec2 ab = planeUV(P, u_O, u_U, u_V);
  // smooth edges: a pixel's share of the picture, from how fast the plane's coordinates change across it
  vec2 fw = max(fwidth(ab), vec2(1e-6));
  vec2 e = min(ab, 1.0 - ab) / fw;
  float cov = clamp(min(e.x, e.y) + 0.5, 0.0, 1.0);
  if (k <= 0.0 || cov <= 0.0) discard;
  vec4 c = texture(u_tex, vec2(clamp(ab.x, 0.0, 1.0), 1.0 - clamp(ab.y, 0.0, 1.0))) * cov;
  if (u_lit == 1 && c.a > 0.0) {
    vec3 n = normalize(N);
    vec3 toCam = normalize(u_camPos - P);
    if (dot(n, toCam) < 0.0) n = -n;
    vec3 base = c.rgb / c.a;
    vec3 diff = u_ambient * u_mat.x;
    vec3 spec = vec3(0.0);
    for (int i = 0; i < 4; i++) {
      if (i >= u_nl) break;
      vec3 L;
      float att = 1.0;
      if (u_ltype[i] == 0) L = -u_ldir[i];
      else {
        vec3 dl = u_lpos[i] - P;
        float dist = length(dl);
        L = dl / max(dist, 1e-6);
        if (u_lfall[i].x > 1.5) att = min(1.0, (u_lfall[i].y * u_lfall[i].y) / max(dist * dist, 1e-6));
        else if (u_lfall[i].x > 0.5) att = 1.0 - clamp((dist - u_lfall[i].y) / max(u_lfall[i].z, 1e-3), 0.0, 1.0);
        if (u_ltype[i] == 1) att *= smoothstep(u_lcone[i].x, u_lcone[i].y, dot(-L, u_ldir[i]));
      }
      float nl = dot(n, L);
      if (nl <= 0.0 || att <= 0.0) continue;
      if (u_takeShadows == 1 && u_lshadow[i].x > 0.5) att *= lightThrough(i, P);
      diff += u_lcol[i] * (u_mat.y * nl * att);
      vec3 H = normalize(L + toCam);
      spec += u_lcol[i] * (u_mat.z * pow(max(dot(n, H), 0.0), u_mat.w) * att);
    }
    vec3 rgb = base * diff + spec * mix(vec3(1.0), base, u_metal);
    c = vec4(clamp(rgb, 0.0, 1.0) * c.a, c.a);
  }
  o = c;
}`;

export interface Caster {
  tex: WebGLTexture;
  pl: Plane;
}

export interface PlaneDraw {
  cam: Cam;
  /** the flat picture: premultiplied, rows bottom-up */
  tex: WebGLTexture;
  pl: Plane;
  /** lights change this layer */
  lit: boolean;
  ambient: V3;
  lights: Light[];
  mat: { ambient: number; diffuse: number; specular: number; shininess: number; metal: number };
  takeShadows: boolean;
  casters: Caster[];
}

/** The program for one GL context. */
export class PlaneRunner {
  private prog: WebGLProgram;
  private vao: WebGLVertexArrayObject;
  private loc = new Map<string, WebGLUniformLocation | null>();
  constructor(readonly gl: WebGL2RenderingContext) {
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(s) ?? "shader";
        console.error("3D layer shader:", log);
        throw new Error(log);
      }
      return s;
    };
    const p = gl.createProgram()!;
    gl.attachShader(p, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? "link");
    this.prog = p;
    this.vao = gl.createVertexArray()!;
    gl.bindVertexArray(this.vao);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
  }
  private u(n: string) {
    if (!this.loc.has(n)) this.loc.set(n, this.gl.getUniformLocation(this.prog, n));
    return this.loc.get(n)!;
  }

  /** Draws into the bound target (cleared, transparent), over its whole viewport. */
  draw(d: PlaneDraw) {
    const gl = this.gl;
    const vp = gl.getParameter(gl.VIEWPORT) as Int32Array;
    const blendOn = gl.isEnabled(gl.BLEND);
    gl.disable(gl.BLEND);
    gl.useProgram(this.prog);
    gl.bindVertexArray(this.vao);
    const { cam, pl } = d;
    gl.uniform2f(this.u("u_comp"), cam.W, cam.H);
    gl.uniform2f(this.u("u_fb"), vp[2], vp[3]);
    gl.uniform3f(this.u("u_camPos"), cam.pos[0], cam.pos[1], cam.pos[2]);
    gl.uniformMatrix3fv(this.u("u_camR"), false, [...cam.R[0], ...cam.R[1], ...cam.R[2]]);
    gl.uniform1f(this.u("u_zoom"), cam.zoom);
    gl.uniform3f(this.u("u_O"), pl.O[0], pl.O[1], pl.O[2]);
    gl.uniform3f(this.u("u_U"), pl.U[0], pl.U[1], pl.U[2]);
    gl.uniform3f(this.u("u_V"), pl.V[0], pl.V[1], pl.V[2]);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, d.tex);
    gl.uniform1i(this.u("u_tex"), 0);

    const ls = d.lights.slice(0, 4);
    gl.uniform1i(this.u("u_lit"), d.lit ? 1 : 0);
    gl.uniform3f(this.u("u_ambient"), d.ambient[0], d.ambient[1], d.ambient[2]);
    gl.uniform1i(this.u("u_nl"), ls.length);
    const pad = <T>(a: T[], n: number, z: T) => [...a, ...Array<T>(Math.max(0, n - a.length)).fill(z)];
    gl.uniform1iv(this.u("u_ltype"), pad(ls.map((l) => l.type), 4, 0));
    gl.uniform3fv(this.u("u_lpos"), pad(ls.flatMap((l) => l.pos), 12, 0));
    gl.uniform3fv(this.u("u_ldir"), pad(ls.flatMap((l) => l.dir), 12, 0));
    gl.uniform3fv(this.u("u_lcol"), pad(ls.flatMap((l) => l.col), 12, 0));
    gl.uniform2fv(this.u("u_lcone"), pad(ls.flatMap((l) => l.cone), 8, 0));
    gl.uniform3fv(this.u("u_lfall"), pad(ls.flatMap((l) => l.fall), 12, 0));
    gl.uniform3fv(this.u("u_lshadow"), pad(ls.flatMap((l) => [l.shadows ? 1 : 0, l.dark, l.diffusion]), 12, 0));
    gl.uniform4f(this.u("u_mat"), d.mat.ambient, d.mat.diffuse, d.mat.specular, d.mat.shininess);
    gl.uniform1f(this.u("u_metal"), d.mat.metal);

    const cs = d.casters.slice(0, 4);
    gl.uniform1i(this.u("u_takeShadows"), d.takeShadows && cs.length ? 1 : 0);
    gl.uniform1i(this.u("u_nc"), cs.length);
    for (let j = 0; j < 4; j++) {
      gl.activeTexture(gl.TEXTURE1 + j);
      gl.bindTexture(gl.TEXTURE_2D, cs[j]?.tex ?? d.tex);
      gl.uniform1i(this.u(`u_ct${j}`), 1 + j);
    }
    gl.uniform3fv(this.u("u_cO"), pad(cs.flatMap((x) => x.pl.O), 12, 0));
    gl.uniform3fv(this.u("u_cU"), pad(cs.flatMap((x) => x.pl.U), 12, 0));
    gl.uniform3fv(this.u("u_cV"), pad(cs.flatMap((x) => x.pl.V), 12, 0));

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindVertexArray(null);
    if (blendOn) gl.enable(gl.BLEND);
  }
}

/** The fragment shader's text, for the tests' checks. */
export const PLANE_FS = FS;
