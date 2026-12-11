// Non-photorealistic rendering. In the fast renderer's materials: cel (toon) shading, where each light falls in flat
// steps, and the Shader → RGB node's light (the lit colour as a value the graph can work on further; for the path
// tracer it is baked from the scene's lights). Over the final render: toon steps on a path traced picture (its light
// read as picture ÷ albedo), outlines from depth, normals and object ids, and holdouts. Light linking (which objects a
// light reaches) and light groups (a picture of one group's light alone, for the compositor) are worked out here too.
import * as THREE from "three";
import type { LineSet, MatData, Obj3, Scene3 } from "./model";
import { collMembers } from "./collections";

type ShaderArg = Parameters<NonNullable<THREE.Material["onBeforeCompile"]>>[0];
interface Hook {
  fn: (sh: ShaderArg) => void;
  key: string;
}
const HOOKS = ["nodes", "toon", "sss"] as const;

/** Sets (or with null takes off) one of the changes made to a material's shader; they run in a fixed order. */
export function setHook(r: THREE.Material, name: (typeof HOOKS)[number], fn: Hook["fn"] | null, key = "") {
  const ud = r.userData as { hooks?: Partial<Record<string, Hook>> };
  const hooks = (ud.hooks ??= {});
  if (!fn && !hooks[name]) return;
  if (fn) hooks[name] = { fn, key };
  else delete hooks[name];
  const list = HOOKS.map((n) => hooks[n]).filter((x): x is Hook => !!x);
  const k = list.map((x) => x.key).join("|");
  r.onBeforeCompile = list.length ? (sh) => list.forEach((x) => x.fn(sh)) : () => {};
  r.customProgramCacheKey = () => k;
  r.needsUpdate = true;
}

// ------------------------------------------------------------ toon shading (fast renderer)

export const defaultToon = (): NonNullable<MatData["toon"]> => ({ on: true, bands: 2, soft: 0.1, shade: 0.25 });

const TOON_DECL = /* glsl */ `
uniform float nvTB;
uniform float nvTS;
uniform float nvTD;
float nvToonShadow = 1.0;
float nvToonRamp(float x) {
  float b = max(floor(nvTB + 0.5), 2.0);
  float w = max(nvTS, 0.002) * 0.5 / b;
  float q = 0.0;
  for (int j = 1; j < 16; j++) {
    if (float(j) >= b) break;
    float e = float(j) / b;
    q += smoothstep(e - w, e + w, x);
  }
  return q / (b - 1.0);
}
// x: half-Lambert (0 facing away, 0.5 side-on, 1 facing the light)
float nvToonLight(float x) {
  float w = max(nvTS, 0.002) * 0.5;
  return mix(nvTD, 1.0, nvToonRamp(x) * smoothstep(0.5 - w, 0.5 + w, nvToonShadow));
}
`;
const RE_CALL = "RE_Direct( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );";

function toonChunks() {
  const pars = THREE.ShaderChunk.lights_physical_pars_fragment.replace("vec3 irradiance = dotNL * directLight.color;", "vec3 irradiance = nvToonLight( dot( geometryNormal, directLight.direction ) * 0.5 + 0.5 ) * directLight.color;");
  const begin = THREE.ShaderChunk.lights_fragment_begin.split("directLight.color *= ( directLight.visible && receiveShadow ) ?").join("nvToonShadow = ( directLight.visible && receiveShadow ) ?").split(RE_CALL).join(`${RE_CALL}\n\t\tnvToonShadow = 1.0;`);
  return { pars, begin };
}

/** Cel shading on a material of the fast renderer (or off), from the material's toon settings. */
export function applyToon(r: THREE.MeshPhysicalMaterial, md: MatData) {
  const ud = r.userData as { toonU?: Record<string, THREE.IUniform> };
  const on = !!md.toon?.on;
  if (!on) {
    if (ud.toonU) setHook(r, "toon", null), delete ud.toonU;
    return;
  }
  if (!ud.toonU) {
    const U: Record<string, THREE.IUniform> = { nvTB: { value: 2 }, nvTS: { value: 0.1 }, nvTD: { value: 0.25 } };
    ud.toonU = U;
    setHook(
      r,
      "toon",
      (sh) => {
        const c = toonChunks();
        Object.assign(sh.uniforms, U);
        sh.fragmentShader = sh.fragmentShader
          .replace("#include <common>", `#include <common>\n${TOON_DECL}`)
          .replace("#include <lights_physical_pars_fragment>", c.pars)
          .replace("#include <lights_fragment_begin>", c.begin);
      },
      "toon",
    );
  }
  const t = md.toon!;
  ud.toonU.nvTB.value = Math.max(2, Math.min(15, Math.round(t.bands)));
  ud.toonU.nvTS.value = Math.max(0, Math.min(1, t.soft));
  ud.toonU.nvTD.value = Math.max(0, Math.min(1, t.shade));
}

/** The toon ramp on a light level (JavaScript; the path traced picture's toon steps). */
export function toonLevel(t: NonNullable<MatData["toon"]>, x: number): number {
  const b = Math.max(2, Math.min(15, Math.round(t.bands)));
  const w = (Math.max(0.002, t.soft) * 0.5) / b;
  let q = 0;
  for (let j = 1; j < b; j++) {
    const e = j / b;
    const u = Math.max(0, Math.min(1, (x - (e - w)) / (2 * w)));
    q += u * u * (3 - 2 * u);
  }
  return t.shade + (1 - t.shade) * (q / (b - 1));
}

// ------------------------------------------------------------ Shader → RGB

/**
 * The light falling on the surface (irradiance: direct lights with their shadows, ambient, the environment), in the
 * fast renderer's material: three.js's own light loop with the light added up instead of shaded.
 */
export function shadeLiveFn(): string {
  const area = "#if NUM_RECT_AREA_LIGHTS > 0\n#define RE_Direct_RectArea RE_Direct_RectArea_Physical\n#endif";
  return /* glsl */ `
vec3 nvShadeE;
void nvShadeRE( const in IncidentLight directLight, const in vec3 geometryPosition, const in vec3 geometryNormal, const in vec3 geometryViewDir, const in vec3 geometryClearcoatNormal, const in PhysicalMaterial material, inout ReflectedLight reflectedLight ) {
  nvShadeE += saturate( dot( geometryNormal, directLight.direction ) ) * directLight.color;
}
#undef RE_Direct
#define RE_Direct nvShadeRE
#undef RE_Direct_RectArea
#undef RE_IndirectSpecular
vec3 nvShadeLight( vec3 normal ) {
  nvShadeE = vec3( 0.0 );
  vec3 clearcoatNormal = normal;
  PhysicalMaterial material;
  ReflectedLight reflectedLight = ReflectedLight( vec3( 0.0 ), vec3( 0.0 ), vec3( 0.0 ), vec3( 0.0 ) );
  ${THREE.ShaderChunk.lights_fragment_begin}
  #if defined( RE_IndirectDiffuse )
  nvShadeE += irradiance;
  #endif
  #if defined( USE_ENVMAP ) && defined( STANDARD ) && defined( ENVMAP_TYPE_CUBE_UV )
  nvShadeE += getIBLIrradiance( normal );
  #endif
  return nvShadeE;
}
#undef RE_Direct
#define RE_Direct RE_Direct_Physical
${area}
#define RE_IndirectSpecular RE_IndirectSpecular_Physical
`;
}

export const MAX_BAKE_LIGHTS = 8;
/** The same light, baked for the path tracer: up to 8 lights given as uniforms (in world space), no shadows. */
export const SHADE_BAKE_FN = /* glsl */ `
uniform vec4 nvLP[${MAX_BAKE_LIGHTS}];
uniform vec4 nvLC[${MAX_BAKE_LIGHTS}];
uniform vec4 nvLD[${MAX_BAKE_LIGHTS}];
uniform int nvLN;
uniform vec3 nvLA;
uniform mat4 nvLM;
uniform mat3 nvLNM;
vec3 nvShadeLight(vec3 n) {
  vec3 N = normalize(nvLNM * n);
  vec3 P = (nvLM * vec4(vNvPos, 1.0)).xyz;
  vec3 E = nvLA;
  for (int i = 0; i < ${MAX_BAKE_LIGHTS}; i++) {
    if (i >= nvLN) break;
    vec3 L = nvLP[i].xyz;
    float att = 1.0;
    if (nvLP[i].w > 0.5) {
      vec3 d = nvLP[i].xyz - P;
      float r = length(d);
      L = d / max(r, 1e-6);
      att = 1.0 / max(r * r, 0.01);
      if (nvLC[i].w > -1.5) att *= smoothstep(nvLC[i].w, nvLD[i].w, dot(L, nvLD[i].xyz));
    }
    E += max(dot(N, L), 0.0) * att * nvLC[i].rgb;
  }
  return E;
}
`;

/** The lights of a three.js scene for the baked Shader → RGB, and the mesh's own frame. */
export interface BakeLights {
  pos: THREE.Vector4[];
  col: THREE.Vector4[];
  dir: THREE.Vector4[];
  ambient: THREE.Vector3;
}

export function sceneLights(sc: THREE.Scene, ambient: THREE.Color): BakeLights {
  const L: BakeLights = { pos: [], col: [], dir: [], ambient: new THREE.Vector3(ambient.r, ambient.g, ambient.b) };
  const p = new THREE.Vector3(),
    q = new THREE.Vector3();
  sc.traverseVisible((o) => {
    const l = o as THREE.Light;
    if (!l.isLight || L.pos.length >= MAX_BAKE_LIGHTS || l.intensity <= 0) return;
    const c = l.color.clone().multiplyScalar(l.intensity);
    l.getWorldPosition(p);
    if ((l as THREE.AmbientLight).isAmbientLight) return void L.ambient.add(new THREE.Vector3(c.r, c.g, c.b));
    if ((l as THREE.HemisphereLight).isHemisphereLight) return void L.ambient.add(new THREE.Vector3(c.r, c.g, c.b));
    if ((l as THREE.DirectionalLight).isDirectionalLight) {
      (l as THREE.DirectionalLight).target.getWorldPosition(q);
      const d = p.clone().sub(q).normalize();
      L.pos.push(new THREE.Vector4(d.x, d.y, d.z, 0));
      L.col.push(new THREE.Vector4(c.r, c.g, c.b, -2));
      L.dir.push(new THREE.Vector4());
      return;
    }
    if ((l as THREE.SpotLight).isSpotLight) {
      const s = l as THREE.SpotLight;
      s.target.getWorldPosition(q);
      const d = p.clone().sub(q).normalize();
      L.pos.push(new THREE.Vector4(p.x, p.y, p.z, 1));
      L.col.push(new THREE.Vector4(c.r, c.g, c.b, Math.cos(s.angle)));
      L.dir.push(new THREE.Vector4(d.x, d.y, d.z, Math.cos(s.angle * (1 - s.penumbra))));
      return;
    }
    // point lights; an area light counts as a point of its whole output
    const k = (l as THREE.RectAreaLight).isRectAreaLight ? (l as THREE.RectAreaLight).width * (l as THREE.RectAreaLight).height : 1;
    L.pos.push(new THREE.Vector4(p.x, p.y, p.z, 1));
    L.col.push(new THREE.Vector4(c.r * k, c.g * k, c.b * k, -2));
    L.dir.push(new THREE.Vector4());
  });
  return L;
}

/** The bake's light uniforms (no lights given: a soft light from above, for the displace modifier and previews). */
export function shadeUniforms(L: BakeLights | null, world: THREE.Matrix4 | null): Record<string, THREE.IUniform> {
  const pad = (a: THREE.Vector4[]) => Array.from({ length: MAX_BAKE_LIGHTS }, (_, i) => a[i] ?? new THREE.Vector4());
  const m = world ?? new THREE.Matrix4();
  const nm = new THREE.Matrix3().getNormalMatrix(m);
  if (!L) L = { pos: [new THREE.Vector4(0.3, 1, 0.5, 0).normalize()], col: [new THREE.Vector4(Math.PI, Math.PI, Math.PI, -2)], dir: [new THREE.Vector4()], ambient: new THREE.Vector3(0.6, 0.6, 0.6) };
  return {
    nvLP: { value: pad(L.pos) },
    nvLC: { value: pad(L.col) },
    nvLD: { value: pad(L.dir) },
    nvLN: { value: L.pos.length },
    nvLA: { value: L.ambient.clone() },
    nvLM: { value: m.clone() },
    nvLNM: { value: nm },
  };
}

/** A key that changes when the baked light would. */
export const lightsKey = (L: BakeLights) => JSON.stringify([L.pos, L.col, L.dir, L.ambient].map((a) => (Array.isArray(a) ? a.map((v) => v.toArray().map((x) => +x.toFixed(4))) : a.toArray().map((x) => +x.toFixed(4)))));

// ------------------------------------------------------------ light linking and light groups

/** Objects named by a light's link (ids, and the members of "coll:<id>"). */
function linkTargets(s: Scene3, ids: string[]): Set<string> {
  const out = new Set<string>();
  for (const id of ids) {
    if (id.startsWith("coll:")) for (const o of collMembers(s, id.slice(5))) out.add(o.id);
    else out.add(id);
  }
  return out;
}

const lightsOf = (s: Scene3) => s.objs.filter((o) => o.kind === "light" && o.light);

/**
 * The scene's objects split by the lights that reach them, when some light is linked to only some objects: each
 * set of lights with the objects it lights. The first set is the one with all lights (or the most), which also takes
 * the background. Null: every light lights everything.
 */
export function lightSets(s: Scene3): { lights: Set<string>; objs: Set<string> }[] | null {
  const lights = lightsOf(s);
  if (!lights.some((l) => l.light!.link?.ids.length)) return null;
  const targets = new Map(lights.map((l) => [l.id, l.light!.link?.ids.length ? linkTargets(s, l.light!.link.ids) : null]));
  const sets = new Map<string, { lights: Set<string>; objs: Set<string> }>();
  for (const o of s.objs) {
    if (o.kind !== "mesh") continue;
    const reach = lights.filter((l) => {
      const t = targets.get(l.id);
      if (!t) return true;
      return l.light!.link!.mode === "only" ? t.has(o.id) : !t.has(o.id);
    });
    const key = reach.map((l) => l.id).join(",");
    let e = sets.get(key);
    if (!e) sets.set(key, (e = { lights: new Set(reach.map((l) => l.id)), objs: new Set() }));
    e.objs.add(o.id);
  }
  const list = [...sets.values()].sort((a, b) => b.lights.size - a.lights.size);
  return list.length > 1 || (list[0] && list[0].lights.size < lights.length) ? list : null;
}

/** The light groups in use (lights' and the world's). */
export function lightGroups(s: Scene3): string[] {
  const g = new Set<string>();
  for (const l of lightsOf(s)) if (l.light!.group) g.add(l.light!.group);
  if (s.world.group) g.add(s.world.group);
  return [...g].sort();
}

export const groupLights = (s: Scene3, g: string) => new Set(lightsOf(s).filter((l) => l.light!.group === g).map((l) => l.id));

// ------------------------------------------------------------ over the final picture

export type Ids = { data: Uint16Array; ss: number; objs: string[] };

const lin = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  lin[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
const toSrgb = (x: number) => {
  const c = Math.max(0, Math.min(1, x));
  return Math.round((c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055) * 255);
};

/** Per output pixel, the share of its sub-samples on each object index for which `pick` gives a value. */
function coverage<T>(ids: Ids, w: number, h: number, pick: (idx: number) => T | null, f: (px: number, v: T, share: number) => void) {
  const { data, ss } = ids;
  const W = w * ss;
  const per = new Map<number, T | null>();
  const get = (k: number) => {
    let v = per.get(k);
    if (v === undefined) per.set(k, (v = k ? pick(k - 1) : null));
    return v;
  };
  const n = ss * ss;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      // ids are bottom row first, pictures top row first
      const px = (h - 1 - y) * w + x;
      for (let j = 0; j < ss; j++)
        for (let i = 0; i < ss; i++) {
          const v = get(data[(y * ss + j) * W + x * ss + i]);
          if (v !== null) f(px, v, 1 / n);
        }
    }
}

/** Toon steps over a path traced picture: each toon material's light (picture ÷ albedo) through its ramp. */
export function toonOver(img: HTMLCanvasElement, albedo: HTMLCanvasElement, ids: Ids, s: Scene3) {
  const w = img.width,
    h = img.height;
  const g = img.getContext("2d")!;
  const im = g.getImageData(0, 0, w, h);
  const al = albedo.getContext("2d")!.getImageData(0, 0, w, h).data;
  const src = im.data.slice();
  const d = im.data;
  const mats = ids.objs.map((id) => s.objs.find((o) => o.id === id)?.mat?.toon);
  const touched = new Float32Array(w * h);
  const acc = new Float32Array(w * h * 3);
  coverage(
    ids,
    w,
    h,
    (k) => (mats[k]?.on ? mats[k]! : null),
    (px, t, share) => {
      const o = px * 4;
      const ir = lin[src[o]],
        ig = lin[src[o + 1]],
        ib = lin[src[o + 2]];
      const ar = lin[al[o]],
        ag = lin[al[o + 1]],
        ab = lin[al[o + 2]];
      const la = 0.2126 * ar + 0.7152 * ag + 0.0722 * ab;
      const li = 0.2126 * ir + 0.7152 * ig + 0.0722 * ib;
      // the light on it, and its colour (the albedo where it is dark)
      const k = li / Math.max(la, 1e-3);
      const lv = toonLevel(t, Math.min(1, k));
      const tr = k > 1e-3 ? ir / k : ar,
        tg = k > 1e-3 ? ig / k : ag,
        tb = k > 1e-3 ? ib / k : ab;
      acc[px * 3] += tr * lv * share;
      acc[px * 3 + 1] += tg * lv * share;
      acc[px * 3 + 2] += tb * lv * share;
      touched[px] += share;
    },
  );
  for (let px = 0; px < w * h; px++) {
    const f = touched[px];
    if (!f) continue;
    const o = px * 4;
    for (let c = 0; c < 3; c++) d[o + c] = toSrgb(acc[px * 3 + c] + lin[src[o + c]] * (1 - f));
  }
  g.putImageData(im, 0, 0);
}

/** Makes the holdouts' pixels see-through. */
export function holdoutOver(img: HTMLCanvasElement, ids: Ids, s: Scene3) {
  const w = img.width,
    h = img.height;
  const hold = ids.objs.map((id) => !!s.objs.find((o) => o.id === id)?.mat?.holdout);
  if (!hold.some(Boolean)) return;
  const g = img.getContext("2d")!;
  const im = g.getImageData(0, 0, w, h);
  const cut = new Float32Array(w * h);
  coverage(ids, w, h, (k) => (hold[k] ? true : null), (px, _v, share) => (cut[px] += share));
  for (let px = 0; px < w * h; px++) if (cut[px]) im.data[px * 4 + 3] = Math.round(im.data[px * 4 + 3] * (1 - Math.min(1, cut[px])));
  g.putImageData(im, 0, 0);
}

/** Whether the render needs work over its picture: toon steps (path tracing), lines, holdouts. */
export function nprNeeds(s: Scene3) {
  const mats = s.objs.filter((o) => o.kind === "mesh" && o.mat).map((o) => o.mat!);
  return {
    toon: s.render.engine === "path" && mats.some((m) => m.toon?.on),
    lines: !!s.render.lines?.on && s.render.lines.width > 0,
    holdout: mats.some((m) => m.holdout),
  };
}

export const defaultLines = (): LineSet => ({ on: true, width: 1.5, color: "#111111", crease: 60, depth: 0.05, by: "all" });

/** Which objects get lines, and their colour (sRGB 0…1). */
function lineLook(s: Scene3, L: LineSet, o: Obj3 | undefined): number[] | null {
  if (!o || o.kind !== "mesh") return null;
  const inColl = L.by === "coll" && L.coll ? collMembers(s, L.coll).some((x) => x.id === o.id) : false;
  const on = L.by === "all" || (L.by === "material" && !!o.mat?.line) || inColl;
  if (!on) return null;
  const c = new THREE.Color(L.by === "material" && o.mat?.lineColor ? o.mat.lineColor : L.color).getRGB({ r: 0, g: 0, b: 0 }, THREE.SRGBColorSpace);
  return [c.r, c.g, c.b];
}

const LINE_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D uDepth;
uniform sampler2D uNrm;
uniform sampler2D uIds;
uniform sampler2D uLook;
uniform vec2 uPx;
uniform vec2 uIdPx;
uniform float uN;
uniform float uW;
uniform float uDepthT;
uniform float uCrease;
varying vec2 vUv;
float idAt(vec2 uv) { return texture2D(uIds, uv).r; }
vec4 lookOf(float id) { return texture2D(uLook, vec2((id + 0.5) / uN, 0.5)); }
vec3 nrmAt(vec2 uv) { return normalize(texture2D(uNrm, uv).rgb * 2.0 - 1.0); }
void main() {
  float id = idAt(vUv);
  vec4 look = lookOf(id);
  if (id < 0.5 || look.a < 0.5) { gl_FragColor = vec4(0.0); return; }
  float d = texture2D(uDepth, vUv).r;
  vec3 n = nrmAt(vUv);
  // the whole width lies on the nearer side (creases: half on each side)
  float R = uW;
  float a = 0.0;
  for (int y = -12; y <= 12; y++) for (int x = -12; x <= 12; x++) {
    vec2 o = vec2(float(x), float(y));
    float r = length(o);
    if (r > R + 0.5 || r < 0.5) continue;
    vec2 q = vUv + o * uPx;
    float qid = idAt(q);
    float qd = texture2D(uDepth, q).r;
    // the edge is drawn on the nearer side: another object (or nothing) behind, or this one folding away behind
    bool edge = (qid != id && qd > d * (1.0 - 1e-3)) || qd > d * (1.0 + uDepthT);
    float cov = clamp(R + 0.5 - r, 0.0, 1.0);
    if (!edge && qid == id && r <= R * 0.5 + 0.5 && abs(qd - d) < d * uDepthT) {
      // a crease: the surface turns sharply (half the width on each side of it)
      if (dot(n, nrmAt(q)) < uCrease) { edge = true; cov = clamp(R * 0.5 + 0.5 - r, 0.0, 1.0); }
    }
    if (edge) a = max(a, cov);
  }
  gl_FragColor = vec4(look.rgb * a, a);
}`;

/**
 * The outlines as a picture (premultiplied, over the render): from the depth in metres (bottom row first, FAR where
 * nothing is), the view-space normals picture and the ids, all at the render's size.
 */
export function linePicture(gl: THREE.WebGLRenderer, s: Scene3, depth: Float32Array, normal: HTMLCanvasElement, ids: Ids): HTMLCanvasElement {
  const L = s.render.lines!;
  const w = s.render.w,
    h = s.render.h;
  const W = w * ids.ss,
    H = h * ids.ss;
  const idf = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) idf[i] = ids.data[i];
  const looks = new Float32Array((ids.objs.length + 1) * 4);
  ids.objs.forEach((id, k) => {
    const c = lineLook(s, L, s.objs.find((o) => o.id === id));
    if (c) looks.set([c[0], c[1], c[2], 1], (k + 1) * 4);
  });
  const tDepth = new THREE.DataTexture(depth as Float32Array<ArrayBuffer>, w, h, THREE.RedFormat, THREE.FloatType);
  const tIds = new THREE.DataTexture(idf, W, H, THREE.RedFormat, THREE.FloatType);
  const tLook = new THREE.DataTexture(looks, ids.objs.length + 1, 1, THREE.RGBAFormat, THREE.FloatType);
  for (const t of [tDepth, tIds, tLook]) (t.magFilter = t.minFilter = THREE.NearestFilter), (t.needsUpdate = true);
  const tN = new THREE.CanvasTexture(normal);
  tN.magFilter = tN.minFilter = THREE.NearestFilter;
  tN.colorSpace = THREE.NoColorSpace;
  const mat = new THREE.ShaderMaterial({
    vertexShader: "varying vec2 vUv;\nvoid main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }",
    fragmentShader: LINE_FRAG,
    uniforms: {
      uDepth: { value: tDepth },
      uNrm: { value: tN },
      uIds: { value: tIds },
      uLook: { value: tLook },
      uPx: { value: new THREE.Vector2(1 / w, 1 / h) },
      uIdPx: { value: new THREE.Vector2(1 / W, 1 / H) },
      uN: { value: ids.objs.length + 1 },
      uW: { value: Math.max(0.5, Math.min(12, L.width)) },
      uDepthT: { value: Math.max(0.001, L.depth) },
      uCrease: { value: Math.cos((Math.max(1, Math.min(179, L.crease)) * Math.PI) / 180) },
    },
    depthTest: false,
    depthWrite: false,
    blending: THREE.NoBlending,
    toneMapped: false,
  });
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
  quad.frustumCulled = false;
  const sc = new THREE.Scene();
  sc.add(quad);
  const tone = gl.toneMapping;
  try {
    gl.toneMapping = THREE.NoToneMapping;
    gl.setRenderTarget(null);
    gl.setClearColor(0x000000, 0);
    gl.clear();
    gl.render(sc, new THREE.OrthographicCamera(-1, 1, 1, -1, -1, 1));
  } finally {
    gl.toneMapping = tone;
    mat.dispose();
    quad.geometry.dispose();
    for (const t of [tDepth, tIds, tLook, tN]) t.dispose();
  }
  const out = document.createElement("canvas");
  out.width = w;
  out.height = h;
  out.getContext("2d")!.drawImage(gl.domElement, 0, 0);
  return out;
}
