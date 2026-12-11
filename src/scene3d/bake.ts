// Node materials on meshes: the live shader (the graph runs inside the physical material) and the bake for the path
// tracer, which reads plain textures only (the graph is drawn over the mesh's UV layout into colour, roughness /
// metalness, normal and emission textures, with the edges of each UV island grown so no seams show).
import * as THREE from "three";
import type { MatData } from "./model";
import { setNodeSampler } from "./mods";
import { compileGraph, graphCode, NV_LIB, type Compiled, type NodeGraph } from "./nodes";
import { setHook, SHADE_BAKE_FN, shadeLiveFn, shadeUniforms, type BakeLights } from "./npr";

export interface NodeState {
  key: string;
  comp: Compiled;
  uniforms: Record<string, THREE.IUniform>;
}

let white: THREE.DataTexture | null = null;
const whiteTex = () => {
  if (!white) {
    white = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    white.needsUpdate = true;
  }
  return white;
};

/** Copies the graph's current values into the uniforms. */
function setValues(st: NodeState, g: NodeGraph, tex: (src: string, linear: boolean) => THREE.Texture) {
  const by = new Map(g.nodes.map((n) => [n.id, n]));
  for (const u of st.comp.uniforms) {
    const n = by.get(u.node);
    if (!n) continue;
    const v = u.get(n);
    if (u.kind === "tex") st.uniforms[u.name].value = v ? tex(String(v), !!u.linear) : whiteTex();
    else st.uniforms[u.name].value = Array.isArray(v) ? v.slice() : v;
  }
}

const VERT_DECL = "varying vec3 vNvPos;\nvarying vec3 vNvNrm;\n";
/** a bent mesh carries its rest shape, so the pattern stays on the surface instead of sliding through it */
const REST_DECL = "#ifdef NV_REST\nattribute vec3 nvRest;\nattribute vec3 nvRestN;\n#endif\n";
const REST_SET = "#ifdef NV_REST\nvNvPos = nvRest; vNvNrm = nvRestN;\n#else\nvNvPos = transformed; vNvNrm = objectNormal;\n#endif";

/**
 * Makes a physical material run the material's node graph (or stop running it). `box` is the mesh's bounds, for the
 * generated coordinates. Returns the graph's output node values the material keeps as plain settings.
 */
export function applyNodes(r: THREE.MeshPhysicalMaterial, md: MatData, box: THREE.Box3, tex: (src: string, linear: boolean) => THREE.Texture, rest = false, aov?: string) {
  const ud = r.userData as { nv?: NodeState };
  const comp = md.useNodes && md.nodes ? compileGraph(md.nodes, aov) : null;
  if (!comp) {
    if (ud.nv) {
      setHook(r, "nodes", null);
      delete r.defines?.USE_UV;
      delete r.defines?.NV_REST;
      ud.nv = undefined;
      r.needsUpdate = true;
    }
    return;
  }
  if (!ud.nv || ud.nv.key !== comp.key) {
    const uniforms: Record<string, THREE.IUniform> = { nvMin: { value: new THREE.Vector3() }, nvSize: { value: new THREE.Vector3(1, 1, 1) } };
    for (const u of comp.uniforms) uniforms[u.name] = { value: u.kind === "tex" ? whiteTex() : u.kind === "f" ? 0 : [0, 0, 0] };
    const st: NodeState = { key: comp.key, comp, uniforms };
    const hook = (sh: Parameters<NonNullable<THREE.Material["onBeforeCompile"]>>[0]) => {
      Object.assign(sh.uniforms, uniforms);
      sh.vertexShader = sh.vertexShader
        .replace("#include <common>", `#include <common>\n${VERT_DECL}${REST_DECL}`)
        .replace("#include <begin_vertex>", `#include <begin_vertex>\n${REST_SET}`);
      sh.fragmentShader = sh.fragmentShader
        .replace("#include <common>", `#include <common>\n${VERT_DECL}uniform vec3 nvMin;\nuniform vec3 nvSize;\n${NV_LIB}\n${comp.decl}`)
        .replace(
          "#include <normal_fragment_maps>",
          `#include <normal_fragment_maps>
vec3 nvP = vNvPos; vec3 nvN = normalize(vNvNrm); vec3 nvG = (vNvPos - nvMin) / max(nvSize, vec3(1e-6)); vec2 nvUV = vUv;
vec3 nvPos = -vViewPosition; vec3 nvNrm = normal;
${graphCode(comp)}
diffuseColor.rgb = max(nvColor, vec3(0.0)); diffuseColor.a *= clamp(nvAlpha, 0.0, 1.0);
roughnessFactor = clamp(nvRough, 0.03, 1.0); metalnessFactor = clamp(nvMetal, 0.0, 1.0);
normal = normalize(nvNormal);`,
        )
        .replace("#include <emissivemap_fragment>", "#include <emissivemap_fragment>\ntotalEmissiveRadiance = max(nvEmit, vec3(0.0));");
      // Shader → RGB: three.js's light loop, adding the light up
      if (comp.shade) sh.fragmentShader = sh.fragmentShader.replace("void main() {", `${shadeLiveFn()}\nvoid main() {`);
      // an AOV: the picture is that value alone (linear: turned to the output's colours like a plain colour is)
      if (aov !== undefined) sh.fragmentShader = sh.fragmentShader.replace("#include <tonemapping_fragment>", "gl_FragColor = vec4(max(nvAovC, vec3(0.0)), 1.0);\n#include <tonemapping_fragment>");
    };
    setHook(r, "nodes", hook, comp.key);
    r.defines = { ...(r.defines ?? {}), USE_UV: "" };
    r.needsUpdate = true;
    ud.nv = st;
  }
  const st = ud.nv!;
  if (!!r.defines?.NV_REST !== rest) {
    if (rest) r.defines!.NV_REST = "";
    else delete r.defines!.NV_REST;
    r.needsUpdate = true;
  }
  setValues(st, md.nodes!, tex);
  (st.uniforms.nvMin.value as THREE.Vector3).copy(box.min);
  box.getSize(st.uniforms.nvSize.value as THREE.Vector3);
  // the output node's plain settings
  const out = md.nodes!.nodes.find((n) => n.type === "output")!;
  const num = (k: string, d: number) => (typeof out.p[k] === "number" ? (out.p[k] as number) : d);
  r.transmission = num("transmission", 0);
  r.ior = num("ior", 1.45);
  r.thickness = r.transmission > 0 ? 0.5 : 0;
  r.clearcoat = num("clearcoat", 0);
  r.sheen = num("sheen", 0);
  const alphaLinked = md.nodes!.links.some((l) => l.b === out.id && l.in === "alpha");
  const t = alphaLinked || num("alpha", 1) < 1;
  if (r.transparent !== t) (r.transparent = t), (r.needsUpdate = true);
  r.color.set(0xffffff);
  r.emissive.set(0xffffff);
  r.emissiveIntensity = 1;
}

/**
 * A material drawing the material's AOV output of this name (null when its graph has none): the graph runs as in the
 * live shader, its value is the picture. `box` as for applyNodes.
 */
export function aovMaterial(md: MatData, name: string, box: THREE.Box3, tex: (src: string, linear: boolean) => THREE.Texture, rest: boolean): THREE.MeshPhysicalMaterial | null {
  if (!md.useNodes || !md.nodes || !compileGraph(md.nodes, name)) return null;
  const m = new THREE.MeshPhysicalMaterial({ side: THREE.DoubleSide });
  applyNodes(m, md, box, tex, rest, name);
  m.transparent = false;
  return m;
}

// ------------------------------------------------------------ baking for the path tracer

const BAKE_VERT = /* glsl */ `
varying vec3 vNvPos;
varying vec3 vNvNrm;
varying vec2 vUv;
#ifdef NV_REST
attribute vec3 nvRest;
attribute vec3 nvRestN;
#endif
void main() {
#ifdef NV_REST
  vNvPos = nvRest;
  vNvNrm = nvRestN;
#else
  vNvPos = position;
  vNvNrm = normal;
#endif
  vUv = uv;
  gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
}`;

function bakeFrag(comp: Compiled) {
  return /* glsl */ `
varying vec3 vNvPos;
varying vec3 vNvNrm;
varying vec2 vUv;
uniform vec3 nvMin;
uniform vec3 nvSize;
uniform int nvPass;
uniform float nvEmitScale;
${NV_LIB}
${comp.shade ? SHADE_BAKE_FN : ""}
${comp.decl}
void main() {
  vec3 nvP = vNvPos; vec3 nvN = normalize(vNvNrm); vec3 nvG = (vNvPos - nvMin) / max(nvSize, vec3(1e-6)); vec2 nvUV = vUv;
  vec3 nvPos = vNvPos; vec3 nvNrm = nvN;
  ${graphCode(comp)}
  if (nvPass == 0) gl_FragColor = vec4(max(nvColor, vec3(0.0)), clamp(nvAlpha, 0.0, 1.0));
  else if (nvPass == 1) gl_FragColor = vec4(1.0, clamp(nvRough, 0.03, 1.0), clamp(nvMetal, 0.0, 1.0), 1.0);
  else if (nvPass == 2) {
    mat3 F = nvFrame(nvNrm, nvPos, nvUV);
    vec3 T = normalize(F[0] - nvNrm * dot(nvNrm, F[0]));
    vec3 B = normalize(cross(nvNrm, T)) * sign(dot(cross(nvNrm, T), F[1]) + 1e-9);
    vec3 n = normalize(nvNormal);
    gl_FragColor = vec4(vec3(dot(n, T), dot(n, B), dot(n, nvNrm)) * 0.5 + 0.5, 1.0);
  } else if (nvPass == 3) gl_FragColor = vec4(clamp(max(nvEmit, vec3(0.0)) / nvEmitScale, 0.0, 1.0), 1.0);
  else gl_FragColor = vec4(1.0);
}`;
}

const DILATE_FRAG = /* glsl */ `
uniform sampler2D src;
uniform sampler2D cover;
uniform vec2 px;
varying vec2 vUv;
void main() {
  if (texture2D(cover, vUv).r > 0.5) { gl_FragColor = texture2D(src, vUv); return; }
  for (int r = 1; r <= 8; r++) {
    for (int k = 0; k < 8; k++) {
      float a = float(k) * 0.785398;
      vec2 o = vUv + vec2(cos(a), sin(a)) * px * float(r);
      if (texture2D(cover, o).r > 0.5) { gl_FragColor = texture2D(src, o); return; }
    }
  }
  gl_FragColor = texture2D(src, vUv);
}`;
const QUAD_VERT = "varying vec2 vUv;\nvoid main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }";

export interface Baked {
  key: string;
  mat: THREE.MeshPhysicalMaterial;
  targets: THREE.WebGLRenderTarget[];
}

/**
 * Bakes a mesh's node material into textures; the result is a plain material the path tracer can read. `lights`: the
 * scene's lights for a Shader → RGB node (unset: a soft light from above).
 */
export function bakeNodes(gl: THREE.WebGLRenderer, mesh: THREE.Mesh, live: THREE.MeshPhysicalMaterial, size: number, lights: BakeLights | null = null): Baked | null {
  const st = (live.userData as { nv?: NodeState }).nv;
  const geo = mesh.geometry;
  if (!st || !geo.attributes.uv) return null;
  const comp = st.comp;
  const out = new THREE.MeshPhysicalMaterial();
  out.copy(live);
  out.onBeforeCompile = () => {};
  out.customProgramCacheKey = () => "";
  out.defines = {};
  out.userData = {};
  const outNode = comp.drives;
  // emission brighter than 1 is stored scaled down (by the output's strength when it is a plain number)
  const es = comp.uniforms.filter((u) => u.name.endsWith("_emitStr")).pop();
  const emitScale = Math.max(1, es ? Number(st.uniforms[es.name]?.value) || 1 : 1);
  mesh.updateWorldMatrix(true, false);
  const uniforms: Record<string, THREE.IUniform> = { ...st.uniforms, nvPass: { value: 0 }, nvEmitScale: { value: emitScale }, ...(comp.shade ? shadeUniforms(lights, mesh.matrixWorld) : {}) };
  const bm = new THREE.ShaderMaterial({ vertexShader: BAKE_VERT, fragmentShader: bakeFrag(comp), uniforms, side: THREE.DoubleSide, depthTest: false, depthWrite: false, defines: geo.attributes.nvRest ? { NV_REST: "" } : {} });
  const scene = new THREE.Scene();
  const bake = new THREE.Mesh(geo, bm);
  bake.frustumCulled = false;
  scene.add(bake);
  const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, -1, 1);
  const prevTarget = gl.getRenderTarget();
  const prevClear = gl.getClearColor(new THREE.Color());
  const prevAlpha = gl.getClearAlpha();
  const prevAuto = gl.autoClear;
  const mk = (srgb: boolean) => {
    const rt = new THREE.WebGLRenderTarget(size, size, { type: THREE.UnsignedByteType, magFilter: THREE.LinearFilter, minFilter: THREE.LinearMipmapLinearFilter, generateMipmaps: true });
    rt.texture.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    rt.texture.wrapS = rt.texture.wrapT = THREE.RepeatWrapping;
    return rt;
  };
  gl.autoClear = true;
  gl.setClearColor(0x000000, 0);
  const draw = (pass: number, rt: THREE.WebGLRenderTarget) => {
    uniforms.nvPass.value = pass;
    gl.setRenderTarget(rt);
    gl.render(scene, cam);
  };
  const cover = mk(false);
  draw(4, cover);
  const quad = new THREE.Mesh(
    new THREE.PlaneGeometry(2, 2),
    new THREE.ShaderMaterial({ vertexShader: QUAD_VERT, fragmentShader: DILATE_FRAG, uniforms: { src: { value: null }, cover: { value: cover.texture }, px: { value: new THREE.Vector2(1 / size, 1 / size) } }, depthTest: false, depthWrite: false }),
  );
  const qs = new THREE.Scene();
  qs.add(quad);
  const targets: THREE.WebGLRenderTarget[] = [cover];
  const pass = (p: number, srgb: boolean) => {
    const raw = mk(srgb);
    draw(p, raw);
    const done = mk(srgb);
    (quad.material as THREE.ShaderMaterial).uniforms.src.value = raw.texture;
    gl.setRenderTarget(done);
    gl.render(qs, cam);
    raw.dispose();
    targets.push(done);
    return done.texture;
  };
  out.map = pass(0, true);
  out.color.set(0xffffff);
  const orm = pass(1, false);
  out.roughnessMap = orm;
  out.metalnessMap = orm;
  out.roughness = 1;
  out.metalness = 1;
  if (outNode.normal) {
    out.normalMap = pass(2, false);
    out.normalScale.set(1, 1);
  } else out.normalMap = null;
  out.emissiveMap = pass(3, true);
  out.emissive.set(0xffffff);
  out.emissiveIntensity = emitScale;
  out.needsUpdate = true;
  gl.setRenderTarget(prevTarget);
  gl.setClearColor(prevClear, prevAlpha);
  gl.autoClear = prevAuto;
  bm.dispose();
  quad.geometry.dispose();
  (quad.material as THREE.ShaderMaterial).dispose();
  return { key: "", mat: out, targets };
}

export function disposeBaked(b: Baked) {
  b.mat.dispose();
  for (const t of b.targets) t.dispose();
}

/** Per-vertex tangents for a triangle list without an index (normal maps in the path tracer need them). */
export function addTangents(g: THREE.BufferGeometry) {
  const p = g.attributes.position,
    n = g.attributes.normal,
    uv = g.attributes.uv;
  if (!p || !n || !uv || g.index) return;
  const tan = new Float32Array(p.count * 4);
  const a = new THREE.Vector3(),
    b = new THREE.Vector3(),
    c = new THREE.Vector3(),
    e1 = new THREE.Vector3(),
    e2 = new THREE.Vector3(),
    t = new THREE.Vector3(),
    bt = new THREE.Vector3(),
    nn = new THREE.Vector3();
  for (let i = 0; i + 2 < p.count; i += 3) {
    a.fromBufferAttribute(p, i);
    b.fromBufferAttribute(p, i + 1);
    c.fromBufferAttribute(p, i + 2);
    e1.subVectors(b, a);
    e2.subVectors(c, a);
    const du1 = uv.getX(i + 1) - uv.getX(i),
      dv1 = uv.getY(i + 1) - uv.getY(i),
      du2 = uv.getX(i + 2) - uv.getX(i),
      dv2 = uv.getY(i + 2) - uv.getY(i);
    const r = du1 * dv2 - du2 * dv1;
    const f = Math.abs(r) > 1e-12 ? 1 / r : 0;
    t.copy(e1).multiplyScalar(dv2).addScaledVector(e2, -dv1).multiplyScalar(f);
    bt.copy(e2).multiplyScalar(du1).addScaledVector(e1, -du2).multiplyScalar(f);
    for (let k = 0; k < 3; k++) {
      nn.fromBufferAttribute(n, i + k);
      const tt = t.clone().addScaledVector(nn, -nn.dot(t));
      if (tt.lengthSq() < 1e-20) tt.set(1, 0, 0);
      tt.normalize();
      const w = nn.clone().cross(tt).dot(bt) < 0 ? -1 : 1;
      tan.set([tt.x, tt.y, tt.z, w], (i + k) * 4);
    }
  }
  g.setAttribute("tangent", new THREE.BufferAttribute(tan, 4));
}

// ------------------------------------------------------------ the graph at the vertices (displace modifier)

const POINT_VERT = /* glsl */ `
attribute float nvIdx;
uniform vec2 nvGrid;
varying vec3 vNvPos;
varying vec3 vNvNrm;
varying vec2 vUv;
void main() {
  vNvPos = position;
  vNvNrm = normal;
  vUv = uv;
  float x = mod(nvIdx, nvGrid.x), y = floor(nvIdx / nvGrid.x);
  gl_Position = vec4((x + 0.5) / nvGrid.x * 2.0 - 1.0, (y + 0.5) / nvGrid.y * 2.0 - 1.0, 0.0, 1.0);
  gl_PointSize = 1.0;
}`;

function pointFrag(comp: Compiled) {
  return /* glsl */ `
varying vec3 vNvPos;
varying vec3 vNvNrm;
varying vec2 vUv;
uniform vec3 nvMin;
uniform vec3 nvSize;
${NV_LIB}
${comp.shade ? SHADE_BAKE_FN : ""}
${comp.decl}
void main() {
  vec3 nvP = vNvPos; vec3 nvN = normalize(vNvNrm); vec3 nvG = (vNvPos - nvMin) / max(nvSize, vec3(1e-6)); vec2 nvUV = vUv;
  vec3 nvPos = vNvPos; vec3 nvNrm = nvN;
  ${graphCode(comp)}
  gl_FragColor = vec4(dot(nvColor, vec3(0.2126, 0.7152, 0.0722)), 0.0, 0.0, 1.0);
}`;
}

let pointGl: THREE.WebGLRenderer | null = null;

/** Lets the displace modifier read the material's node graph (brightness of its colour at each vertex). */
export function initNodeDisplace(tex: (src: string, linear: boolean) => THREE.Texture) {
  setNodeSampler((o, pos, nrm, uv, box) => {
    const g = o.mat?.nodes;
    const comp = g ? compileGraph(g) : null;
    const n = pos.length / 3;
    if (!g || !comp || !n || typeof document === "undefined") return null;
    try {
      pointGl ??= new THREE.WebGLRenderer({ canvas: document.createElement("canvas"), antialias: false });
    } catch {
      return null;
    }
    const W = Math.min(n, 1024),
      H = Math.ceil(n / W);
    const uniforms: Record<string, THREE.IUniform> = { nvMin: { value: box.min.clone() }, nvSize: { value: box.getSize(new THREE.Vector3()) }, nvGrid: { value: new THREE.Vector2(W, H) }, ...(comp.shade ? shadeUniforms(null, null) : {}) };
    for (const u of comp.uniforms) uniforms[u.name] = { value: u.kind === "tex" ? whiteTex() : u.kind === "f" ? 0 : [0, 0, 0] };
    setValues({ key: comp.key, comp, uniforms }, g, tex);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geo.setAttribute("normal", new THREE.BufferAttribute(nrm, 3));
    geo.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
    geo.setAttribute("nvIdx", new THREE.BufferAttribute(Float32Array.from({ length: n }, (_, i) => i), 1));
    const mat = new THREE.ShaderMaterial({ vertexShader: POINT_VERT, fragmentShader: pointFrag(comp), uniforms, depthTest: false, depthWrite: false });
    const pts = new THREE.Points(geo, mat);
    pts.frustumCulled = false;
    const scene = new THREE.Scene();
    scene.add(pts);
    const rt = new THREE.WebGLRenderTarget(W, H, { type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false });
    const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, -1, 1);
    const px = new Float32Array(W * H * 4);
    let out: Float32Array | null = null;
    try {
      pointGl.setRenderTarget(rt);
      pointGl.setClearColor(0x000000, 0);
      pointGl.clear();
      pointGl.render(scene, cam);
      pointGl.readRenderTargetPixels(rt, 0, 0, W, H, px);
      out = new Float32Array(n);
      for (let i = 0; i < n; i++) out[i] = px[i * 4];
    } catch {
      out = null;
    }
    pointGl.setRenderTarget(null);
    rt.dispose();
    geo.dispose();
    mat.dispose();
    return out;
  });
}
