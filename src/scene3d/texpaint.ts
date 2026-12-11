// Texture painting on the model: the Paint tab's brush (its tip, dynamics, presets and colours) paints into one of
// the mesh's channels (colour, roughness, metalness or height) straight in the viewport, on the channel's picture or
// on one of its layers. A stroke's dabs are drawn on a screen-sized canvas exactly as Paint draws them; a pass over
// the mesh laid out by its UVs then carries that canvas onto the picture wherever the surface is in view (a depth
// picture of the mesh from the camera keeps the far side and hidden parts clean; faces turned away take less paint).
// The paint can also come from a picture laid over the view (a stencil) or from another part of the model (the clone
// brush). While the stroke goes on, the layer is shown put together with the layers under and over it (and height as
// the normal map it makes). At the end the picture is read back and its UV islands' edges spread a few pixels
// outwards (so no seams show).
import * as THREE from "three";
import { paintDabs, StrokeEngine, type BrushSettings } from "../paint/brush";
import { fillMat, setLiveMap, texture } from "./build";
import type { Obj3, TexChannel } from "./model";
import { isData, liveSlotOf, neutralise, slotOf, type PaintTarget } from "./texlayers";
import type { Viewport } from "./view";

const VERT = /* glsl */ `
uniform mat4 uView;
uniform mat4 uProj;
varying vec4 vClip;
varying vec2 vUv;
varying vec3 vN;
varying vec3 vW;
void main() {
  vUv = uv;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vW = wp.xyz;
  vN = normalize(mat3(modelMatrix) * normal);
  vClip = uProj * uView * wp;
  // laid out by the UVs (the picture's own pixels; UVs outside 0…1 fall off it)
  gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
}`;

const FRAG = /* glsl */ `
#include <packing>
uniform sampler2D uStroke;
uniform sampler2D uDepth;
uniform float uOpacity;
uniform float uNear;
uniform float uFar;
uniform float uOrtho;
uniform float uErase;
uniform float uCover;
uniform vec3 uCam;
uniform vec3 uCamDir;
// where the colour comes from: 0 the brush, 1 a stencil picture over the view, 2 the model itself (clone)
uniform float uSrcMode;
uniform sampler2D uSrc;
uniform vec2 uScreen;
uniform vec2 uStC;
uniform float uStW;
uniform float uStAng;
uniform float uStAsp;
uniform vec2 uOff;
uniform float uGrey;
varying vec4 vClip;
varying vec2 vUv;
varying vec3 vN;
varying vec3 vW;
float viewZ(float d) { return uOrtho > 0.5 ? orthographicDepthToViewZ(d, uNear, uFar) : perspectiveDepthToViewZ(d, uNear, uFar); }
void main() {
  if (uCover > 0.5) { gl_FragColor = vec4(1.0); return; }
  float a = 0.0;
  vec3 c = vec3(0.0);
  vec3 ndc = vClip.xyz / vClip.w;
  vec2 s = ndc.xy * 0.5 + 0.5;
  if (vClip.w > 0.0 && s.x >= 0.0 && s.x <= 1.0 && s.y >= 0.0 && s.y <= 1.0) {
    float zs = viewZ(unpackRGBAToDepth(texture2D(uDepth, s)));
    float zf = viewZ(ndc.z * 0.5 + 0.5);
    float tol = 0.003 + abs(zs) * 0.004;
    vec3 toCam = uOrtho > 0.5 ? uCamDir : normalize(uCam - vW);
    float facing = dot(normalize(vN), toCam);
    // seen from the camera: not behind the nearest surface there, and turned towards it
    if (zf >= zs - tol && facing > 0.0) {
      vec4 st = texture2D(uStroke, s);
      a = st.a * uOpacity * smoothstep(0.0, 0.3, facing);
      c = st.rgb;
      if (uSrcMode > 1.5) {
        c = texture2D(uSrc, s + uOff).rgb;
      } else if (uSrcMode > 0.5) {
        // the stencil: screen pixels (y down) into the picture, turned and sized
        vec2 p = vec2(s.x, 1.0 - s.y) * uScreen - uStC;
        float cs = cos(-uStAng), sn = sin(-uStAng);
        vec2 d = vec2(cs * p.x - sn * p.y, sn * p.x + cs * p.y);
        vec2 su = vec2(d.x / uStW + 0.5, 1.0 - (d.y / (uStW * uStAsp) + 0.5));
        if (su.x < 0.0 || su.y < 0.0 || su.x > 1.0 || su.y > 1.0) a = 0.0;
        else {
          vec4 sp = texture2D(uSrc, su);
          c = sp.rgb;
          a *= sp.a;
        }
      }
      if (uGrey > 0.5 && uSrcMode > 0.5) c = vec3(dot(c, vec3(0.2126, 0.7152, 0.0722)));
    }
  }
  // blended over the picture (premultiplied): a face that takes no paint changes nothing, so faces sharing the
  // same UVs (hidden ones too) cannot paint the picture back over
  gl_FragColor = uErase > 0.5 ? vec4(0.0, 0.0, 0.0, a) : vec4(c * a, a);
}`;

const QUAD_VERT = /* glsl */ `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;
/**
 * The picture as it was (premultiplied, under the stroke), or the finished one read back: alpha undone and, for
 * colour, encoded back to sRGB bytes.
 */
const COPY_FRAG = /* glsl */ `
uniform sampler2D uTex;
uniform float uEncode;
uniform float uPremul;
uniform float uUnpre;
varying vec2 vUv;
vec3 enc(vec3 c) { return mix(c * 12.92, 1.055 * pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), c)); }
void main() {
  vec4 t = texture2D(uTex, vUv);
  if (uPremul > 0.5) t.rgb *= t.a;
  if (uUnpre > 0.5 && t.a > 0.0) t.rgb /= t.a;
  gl_FragColor = uEncode > 0.5 ? vec4(enc(t.rgb), t.a) : t;
}`;
/** The layer being painted between the channel's layers under and over it (as it will look). */
const COMPOSE_FRAG = /* glsl */ `
uniform sampler2D uLayer;
uniform sampler2D uBelow;
uniform sampler2D uAbove;
uniform float uHasBelow;
uniform float uHasAbove;
uniform float uOpacity;
uniform float uLayerPre;
varying vec2 vUv;
void main() {
  vec4 l = texture2D(uLayer, vUv);
  if (uLayerPre < 0.5) l.rgb *= l.a;
  l *= uOpacity;
  vec4 b = uHasBelow > 0.5 ? texture2D(uBelow, vUv) : vec4(0.0);
  b.rgb *= b.a;
  vec4 c = l + b * (1.0 - l.a);
  if (uHasAbove > 0.5) {
    vec4 t = texture2D(uAbove, vUv);
    t.rgb *= t.a;
    c = t + c * (1.0 - t.a);
  }
  gl_FragColor = vec4(c.a > 0.0 ? c.rgb / c.a : c.rgb, max(c.a, uHasBelow));
}`;
/** Height (grey) to a tangent-space normal map, over a base normal map. */
const NORMAL_FRAG = /* glsl */ `
uniform sampler2D uH;
uniform sampler2D uBase;
uniform float uHasBase;
uniform vec2 uPx;
uniform float uK;
varying vec2 vUv;
void main() {
  float l = texture2D(uH, vUv - vec2(uPx.x, 0.0)).r, r = texture2D(uH, vUv + vec2(uPx.x, 0.0)).r;
  float d = texture2D(uH, vUv - vec2(0.0, uPx.y)).r, u = texture2D(uH, vUv + vec2(0.0, uPx.y)).r;
  vec3 n = vec3(-(r - l) * 0.5 * uK, -(u - d) * 0.5 * uK, 1.0);
  if (uHasBase > 0.5) {
    vec3 b = texture2D(uBase, vUv).rgb * 2.0 - 1.0;
    n = vec3(n.xy + b.xy, max(0.05, b.z));
  }
  gl_FragColor = vec4(normalize(n) * 0.5 + 0.5, 1.0);
}`;

/** Where the paint's colour comes from. */
export type PaintSource =
  | { kind: "brush" }
  /** a picture over the view: its middle at (x, y) in the view's pixels, `w` wide, turned by `angle` (radians) */
  | { kind: "stencil"; img: HTMLCanvasElement | HTMLImageElement; x: number; y: number; w: number; angle: number }
  /** the model as seen `dx`, `dy` view pixels away from the stroke */
  | { kind: "clone"; dx: number; dy: number };

export interface TexBrush {
  brush: BrushSettings;
  color: string;
  color2: string;
  source?: PaintSource;
}

/** A canvas texture of a picture (colour as sRGB, data as it is). */
function canvasTex(c: HTMLCanvasElement | HTMLImageElement, data: boolean): THREE.Texture {
  const t = new THREE.Texture(c);
  t.colorSpace = data ? THREE.NoColorSpace : THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.needsUpdate = true;
  return t;
}

const quadScene = (mat: THREE.ShaderMaterial) => {
  const s = new THREE.Scene();
  const q = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
  q.frustumCulled = false;
  s.add(q);
  return s;
};

/**
 * What the model shows while a stroke goes on: the painted picture between the layers under and over it, and for
 * height the normal map it makes. `layer` is the picture painted (premultiplied when it comes from a stroke pass).
 */
class LiveShow {
  readonly rt: THREE.WebGLRenderTarget;
  readonly nrt: THREE.WebGLRenderTarget | null;
  private texs: THREE.Texture[] = [];
  private comp: THREE.ShaderMaterial;
  private norm: THREE.ShaderMaterial | null = null;
  private cs: THREE.Scene;
  private ns: THREE.Scene | null = null;
  private cam = new THREE.OrthographicCamera();
  constructor(
    readonly tg: PaintTarget,
    w: number,
    h: number,
    tile: number,
    premul: boolean,
  ) {
    const data = isData(tg.ch);
    const mk = () => {
      const rt = new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
      rt.texture.colorSpace = data ? THREE.NoColorSpace : THREE.LinearSRGBColorSpace;
      rt.texture.wrapS = rt.texture.wrapT = THREE.RepeatWrapping;
      rt.texture.repeat.set(tile, tile);
      return rt;
    };
    this.rt = mk();
    const below = tg.below ? canvasTex(tg.below, data) : null,
      above = tg.above ? canvasTex(tg.above, data) : null;
    for (const t of [below, above]) if (t) this.texs.push(t);
    this.comp = new THREE.ShaderMaterial({
      vertexShader: QUAD_VERT,
      fragmentShader: COMPOSE_FRAG,
      blending: THREE.NoBlending,
      depthTest: false,
      depthWrite: false,
      uniforms: { uLayer: { value: null }, uBelow: { value: below }, uAbove: { value: above }, uHasBelow: { value: below ? 1 : 0 }, uHasAbove: { value: above ? 1 : 0 }, uOpacity: { value: tg.opacity }, uLayerPre: { value: premul ? 1 : 0 } },
    });
    this.cs = quadScene(this.comp);
    this.nrt = null;
    if (tg.ch === "height") {
      const base = tg.normalBase ? canvasTex(tg.normalBase, true) : null;
      if (base) this.texs.push(base);
      this.nrt = mk();
      this.norm = new THREE.ShaderMaterial({
        vertexShader: QUAD_VERT,
        fragmentShader: NORMAL_FRAG,
        blending: THREE.NoBlending,
        depthTest: false,
        depthWrite: false,
        uniforms: { uH: { value: this.rt.texture }, uBase: { value: base }, uHasBase: { value: base ? 1 : 0 }, uPx: { value: new THREE.Vector2(1 / w, 1 / h) }, uK: { value: tg.bump * 8 * (Math.max(w, h) / 1024) } },
      });
      this.ns = quadScene(this.norm);
    }
  }
  /** The texture the material shows (its slot: the channel's, the normal map for height). */
  get shown(): THREE.Texture {
    return (this.nrt ?? this.rt).texture;
  }
  update(r: THREE.WebGLRenderer, layer: THREE.Texture) {
    const prev = r.getRenderTarget();
    const auto = r.autoClear;
    r.autoClear = true;
    this.comp.uniforms.uLayer.value = layer;
    r.setRenderTarget(this.rt);
    r.render(this.cs, this.cam);
    if (this.ns && this.nrt) {
      r.setRenderTarget(this.nrt);
      r.render(this.ns, this.cam);
    }
    r.setRenderTarget(prev);
    r.autoClear = auto;
  }
  dispose() {
    this.rt.dispose();
    this.nrt?.dispose();
    this.comp.dispose();
    this.norm?.dispose();
    for (const t of this.texs) t.dispose();
  }
}

interface Stroke {
  o: Obj3;
  view: Viewport;
  tg: PaintTarget;
  w: number;
  h: number;
  baseTex: THREE.Texture;
  strokeCv: HTMLCanvasElement;
  strokeCtx: CanvasRenderingContext2D;
  strokeTex: THREE.CanvasTexture;
  depthRT: THREE.WebGLRenderTarget;
  outRT: THREE.WebGLRenderTarget;
  uvScene: THREE.Scene;
  uvMat: THREE.ShaderMaterial;
  quadScene: THREE.Scene;
  quadMat: THREE.ShaderMaterial;
  cam: THREE.Camera;
  eng: StrokeEngine;
  tb: TexBrush;
  live: LiveShow;
  srcTex: THREE.Texture | null;
  srcRT: THREE.WebGLRenderTarget | null;
  left: number;
  top: number;
  raf: number;
  air: number;
  any: boolean;
  /** a channel getting its first picture: its plain value before it was set to show the picture as painted */
  prev: { ch: TexChannel; color: string; rough: number; metal: number } | null;
}

let cur: Stroke | null = null;
export const texStroking = () => !!cur;

/** The picture to paint on: the material's colour map, or a new one filled with its colour (null: still loading). */
export function basePicture(o: Obj3, size: number): HTMLCanvasElement | null {
  const md = o.mat!;
  const cv = document.createElement("canvas");
  if (md.map) {
    const img = texture(md.map, false).image as (HTMLImageElement & ImageBitmap & HTMLCanvasElement) | undefined;
    const w = img?.naturalWidth || img?.width || 0,
      h = img?.naturalHeight || img?.height || 0;
    if (!w || !h) return null;
    cv.width = w;
    cv.height = h;
    cv.getContext("2d")!.drawImage(img!, 0, 0);
    return cv;
  }
  cv.width = cv.height = size;
  const g = cv.getContext("2d")!;
  g.fillStyle = md.color;
  g.fillRect(0, 0, size, size);
  return cv;
}

/** Whether a picture has to be made (the caller records the undo step first: the colour turns white). */
export const needsNewPicture = (o: Obj3) => !o.mat?.map;

/** The colour a brush paints a channel with: its colour for colour, its value (from the colour's lightness) as grey for the others. */
export const dabColor = (tb: TexBrush) => (tb.source && tb.source.kind !== "brush" ? "#ffffff" : tb.color);

/** Starts a stroke on `o` at the pointer. False when there is nothing to paint on (no mesh shown, picture loading). */
export function texStrokeBegin(view: Viewport, o: Obj3, x: number, y: number, pressure: number, tb: TexBrush, tg: PaintTarget): boolean {
  const it = view.build.items.get(o.id);
  const mesh = it?.mesh;
  if (!mesh || !o.mat || !mesh.geometry.attributes.uv || flat) return false;
  const md = o.mat;
  const data = isData(tg.ch);
  const base = tg.base;
  // a channel's first picture holds its value: the plain value turns neutral so the result looks the same
  const fresh = !tg.layer && !md[slotOf(tg.ch)];
  const prev = fresh ? { ch: tg.ch, color: md.color, rough: md.rough, metal: md.metal } : null;
  if (fresh) neutralise(md, tg.ch);
  const r = view.size;
  const W = Math.max(1, Math.round(r.w)),
    H = Math.max(1, Math.round(r.h));
  const renderer = view.renderer;
  const cam = view.camera;
  cam.updateMatrixWorld();
  mesh.updateMatrixWorld();

  // the mesh's depth as the camera sees it
  const depthRT = new THREE.WebGLRenderTarget(W, H, { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
  const dScene = new THREE.Scene();
  const dMesh = new THREE.Mesh(mesh.geometry, new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, side: THREE.DoubleSide }));
  // placed by hand: three only works the world matrix out of `matrix` when it updates it itself
  dMesh.matrixAutoUpdate = dMesh.matrixWorldAutoUpdate = false;
  dMesh.matrixWorld.copy(mesh.matrixWorld);
  dScene.add(dMesh);
  const prevTarget = renderer.getRenderTarget();
  const prevClear = renderer.getClearColor(new THREE.Color());
  const prevAlpha = renderer.getClearAlpha();
  const prevAuto = renderer.autoClear;
  renderer.autoClear = true;
  renderer.setClearColor(0xffffff, 1);
  renderer.setRenderTarget(depthRT);
  renderer.render(dScene, cam);
  (dMesh.material as THREE.Material).dispose();

  // the clone brush's source: the channel as the camera sees it now (unlit)
  const tile = md.tile ?? 1;
  let srcTex: THREE.Texture | null = null,
    srcRT: THREE.WebGLRenderTarget | null = null;
  const src = tb.source ?? { kind: "brush" };
  if (src.kind === "clone") {
    const whole = document.createElement("canvas");
    whole.width = base.width;
    whole.height = base.height;
    const g = whole.getContext("2d")!;
    if (tg.below) g.drawImage(tg.below, 0, 0);
    g.globalAlpha = tg.layer ? tg.opacity : 1;
    g.drawImage(base, 0, 0);
    g.globalAlpha = 1;
    if (tg.above) g.drawImage(tg.above, 0, 0);
    const wt = canvasTex(whole, data);
    wt.repeat.set(tile, tile);
    srcRT = new THREE.WebGLRenderTarget(W, H, { type: THREE.HalfFloatType });
    srcRT.texture.colorSpace = data ? THREE.NoColorSpace : THREE.LinearSRGBColorSpace;
    const sm = new THREE.Mesh(mesh.geometry, new THREE.MeshBasicMaterial({ map: wt, side: THREE.DoubleSide, toneMapped: false }));
    sm.matrixAutoUpdate = sm.matrixWorldAutoUpdate = false;
    sm.matrixWorld.copy(mesh.matrixWorld);
    const ss = new THREE.Scene();
    ss.add(sm);
    renderer.setClearColor(0x000000, 0);
    renderer.setRenderTarget(srcRT);
    renderer.render(ss, cam);
    (sm.material as THREE.Material).dispose();
    wt.dispose();
  } else if (src.kind === "stencil") srcTex = canvasTex(src.img, data);

  const baseTex = canvasTex(base, data);
  const strokeCv = document.createElement("canvas");
  strokeCv.width = W;
  strokeCv.height = H;
  const strokeCtx = strokeCv.getContext("2d")!;
  const strokeTex = new THREE.CanvasTexture(strokeCv);
  strokeTex.colorSpace = data ? THREE.NoColorSpace : THREE.SRGBColorSpace;
  const outRT = new THREE.WebGLRenderTarget(base.width, base.height, { type: THREE.HalfFloatType, depthBuffer: false, generateMipmaps: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
  outRT.texture.colorSpace = data ? THREE.NoColorSpace : THREE.LinearSRGBColorSpace;
  outRT.texture.wrapS = outRT.texture.wrapT = THREE.RepeatWrapping;
  outRT.texture.repeat.set(tile, tile);
  const isOrtho = (cam as THREE.OrthographicCamera).isOrthographicCamera;
  const erase = tb.brush.blend === "destination-out";
  const uvMat = new THREE.ShaderMaterial({
    vertexShader: VERT,
    fragmentShader: FRAG,
    side: THREE.DoubleSide,
    // premultiplied: paint is c·a + picture·(1 − a); the eraser takes all of it down by a
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: erase ? THREE.ZeroFactor : THREE.OneFactor,
    blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    depthTest: false,
    depthWrite: false,
    uniforms: {
      uView: { value: cam.matrixWorldInverse.clone() },
      uProj: { value: cam.projectionMatrix.clone() },
      uStroke: { value: strokeTex },
      uDepth: { value: depthRT.texture },
      uOpacity: { value: Math.max(0, Math.min(1, tb.brush.opacity / 100)) },
      uNear: { value: cam.near },
      uFar: { value: cam.far },
      uOrtho: { value: isOrtho ? 1 : 0 },
      uErase: { value: erase ? 1 : 0 },
      uCover: { value: 0 },
      uCam: { value: new THREE.Vector3().setFromMatrixPosition(cam.matrixWorld) },
      uCamDir: { value: new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 2).normalize() },
      uSrcMode: { value: src.kind === "clone" ? 2 : src.kind === "stencil" ? 1 : 0 },
      uSrc: { value: srcRT?.texture ?? srcTex },
      uScreen: { value: new THREE.Vector2(W, H) },
      uStC: { value: new THREE.Vector2(src.kind === "stencil" ? src.x : 0, src.kind === "stencil" ? src.y : 0) },
      uStW: { value: src.kind === "stencil" ? Math.max(1, src.w) : 1 },
      uStAng: { value: src.kind === "stencil" ? src.angle : 0 },
      uStAsp: { value: src.kind === "stencil" ? (src.img.height || 1) / (src.img.width || 1) : 1 },
      uOff: { value: new THREE.Vector2(src.kind === "clone" ? src.dx / W : 0, src.kind === "clone" ? -src.dy / H : 0) },
      uGrey: { value: data ? 1 : 0 },
    },
  });
  const uvScene = new THREE.Scene();
  const uvMesh = new THREE.Mesh(mesh.geometry, uvMat);
  uvMesh.matrixAutoUpdate = uvMesh.matrixWorldAutoUpdate = false;
  uvMesh.matrixWorld.copy(mesh.matrixWorld);
  uvMesh.frustumCulled = false;
  uvScene.add(uvMesh);
  const quadMat = new THREE.ShaderMaterial({ vertexShader: QUAD_VERT, fragmentShader: COPY_FRAG, blending: THREE.NoBlending, depthTest: false, depthWrite: false, uniforms: { uTex: { value: baseTex }, uEncode: { value: 0 }, uPremul: { value: 1 }, uUnpre: { value: 0 } } });
  renderer.setRenderTarget(prevTarget);
  renderer.setClearColor(prevClear, prevAlpha);
  renderer.autoClear = prevAuto;

  const live = new LiveShow(tg, base.width, base.height, tile, true);
  const eng = new StrokeEngine(tb.brush);
  cur = { o, view, tg, w: base.width, h: base.height, baseTex, strokeCv, strokeCtx, strokeTex, depthRT, outRT, uvScene, uvMat, quadScene: quadScene(quadMat), quadMat, cam: new THREE.OrthographicCamera(), eng, tb, live, srcTex, srcRT, left: r.left, top: r.top, raf: 0, air: 0, any: false, prev };
  setLiveMap(md, live.shown, liveSlotOf(tg.ch));
  // shown at once (the scene is not built again while the stroke goes on)
  apply(cur);
  showLive(cur);
  dabsAt(x, y, pressure);
  if (tb.brush.airbrush)
    cur.air = window.setInterval(() => {
      if (!cur) return;
      paintDabs(cur.strokeCtx, cur.tb.brush, cur.eng.again(), dabColor(cur.tb), false, cur.tb.color2);
      schedule();
    }, 40);
  return true;
}

/** The shown material takes the picture being painted (or its own maps back). */
function showLive(c: Stroke) {
  const it = c.view.build.items.get(c.o.id);
  if (it?.real && c.o.mat) fillMat(it.real, c.o.mat);
  c.view.draw();
}

function dabsAt(x: number, y: number, pressure: number) {
  const c = cur!;
  const dabs = c.eng.to([x - c.left, y - c.top], pressure);
  if (!dabs.length) return;
  paintDabs(c.strokeCtx, c.tb.brush, dabs, dabColor(c.tb), false, c.tb.color2);
  c.any = true;
  schedule();
}

function schedule() {
  const c = cur;
  if (!c || c.raf) return;
  c.raf = requestAnimationFrame(() => {
    c.raf = 0;
    if (cur !== c) return;
    apply(c);
    c.view.draw();
  });
}

/** The picture now: as it was, with the stroke carried onto it; and the model's view of it. */
function apply(c: Stroke) {
  const r = c.view.renderer;
  const prev = r.getRenderTarget();
  const auto = r.autoClear;
  c.strokeTex.needsUpdate = true;
  r.autoClear = false;
  r.setRenderTarget(c.outRT);
  c.quadMat.uniforms.uTex.value = c.baseTex;
  c.quadMat.uniforms.uEncode.value = 0;
  c.quadMat.uniforms.uPremul.value = 1;
  c.quadMat.uniforms.uUnpre.value = 0;
  r.render(c.quadScene, c.cam);
  r.render(c.uvScene, c.cam);
  r.setRenderTarget(prev);
  r.autoClear = auto;
  c.live.update(r, c.outRT.texture);
}

export function texStrokeMove(x: number, y: number, pressure: number) {
  if (cur) dabsAt(x, y, pressure);
}

/** Ends the stroke: the painted picture and what it was painted into (null when nothing was painted or it was cancelled). */
export function texStrokeEnd(cancel = false): { c: HTMLCanvasElement; tg: PaintTarget } | null {
  const c = cur;
  if (!c) return null;
  cur = null;
  if (c.raf) cancelAnimationFrame(c.raf);
  if (c.air) clearInterval(c.air);
  let out: HTMLCanvasElement | null = null;
  if (!cancel) {
    paintDabs(c.strokeCtx, c.tb.brush, c.eng.finish(), dabColor(c.tb), false, c.tb.color2);
    apply(c);
    if (c.any) out = finish(c);
  }
  const md = c.o.mat!;
  if (!out && c.prev) Object.assign(md, { color: c.prev.color, rough: c.prev.rough, metal: c.prev.metal });
  setLiveMap(md, null, liveSlotOf(c.tg.ch));
  // the shown material keeps the live picture until the finished one is in (the caller rebuilds the scene)
  c.depthRT.dispose();
  c.outRT.dispose();
  c.baseTex.dispose();
  c.strokeTex.dispose();
  c.srcTex?.dispose();
  c.srcRT?.dispose();
  c.uvMat.dispose();
  c.quadMat.dispose();
  // the live picture goes once the material shows the finished maps
  const it = c.view.build.items.get(c.o.id);
  requestAnimationFrame(() => requestAnimationFrame(() => c.live.dispose()));
  if (it?.real && !out) fillMat(it.real, md);
  c.view.draw();
  return out ? { c: out, tg: c.tg } : null;
}

/** Reads the painted picture back (as sRGB bytes for colour), spreads the islands' edges into the gaps. */
function finish(c: Stroke): HTMLCanvasElement {
  const r = c.view.renderer;
  const prev = r.getRenderTarget();
  const auto = r.autoClear;
  const enc = new THREE.WebGLRenderTarget(c.w, c.h, { depthBuffer: false });
  r.autoClear = true;
  r.setRenderTarget(enc);
  c.quadMat.uniforms.uTex.value = c.outRT.texture;
  c.quadMat.uniforms.uEncode.value = isData(c.tg.ch) ? 0 : 1;
  c.quadMat.uniforms.uPremul.value = 0;
  c.quadMat.uniforms.uUnpre.value = 1;
  r.render(c.quadScene, c.cam);
  const px = new Uint8Array(c.w * c.h * 4);
  r.readRenderTargetPixels(enc, 0, 0, c.w, c.h, px);
  // which pixels the mesh covers
  r.setClearColor(0x000000, 0);
  r.clear();
  const blend = c.uvMat.blending;
  c.uvMat.blending = THREE.NoBlending;
  c.uvMat.uniforms.uCover.value = 1;
  r.render(c.uvScene, c.cam);
  c.uvMat.uniforms.uCover.value = 0;
  c.uvMat.blending = blend;
  const cover = new Uint8Array(c.w * c.h * 4);
  r.readRenderTargetPixels(enc, 0, 0, c.w, c.h, cover);
  r.setRenderTarget(prev);
  r.autoClear = auto;
  enc.dispose();
  const W = c.w,
    H = c.h;
  const mask = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) mask[i] = cover[i * 4 + 3] > 0 ? 1 : 0;
  spreadEdges(px, mask, W, H, 3);
  return glToCanvas(px, W, H);
}

/** The gaps next to UV islands take their edges' colour (`rings` pixels out). `mask`: 1 where the islands are. */
export function spreadEdges(px: Uint8Array | Uint8ClampedArray, mask: Uint8Array, W: number, H: number, rings: number) {
  let m = mask;
  for (let ring = 0; ring < rings; ring++) {
    const next = m.slice();
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        if (m[i]) continue;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]]) {
          const xx = x + dx,
            yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
          const j = yy * W + xx;
          if (!m[j]) continue;
          px.copyWithin(i * 4, j * 4, j * 4 + 4);
          next[i] = 1;
          break;
        }
      }
    m = next;
  }
}

/** GL rows (bottom-up) into a picture (top-down). */
export function glToCanvas(px: Uint8Array, W: number, H: number): HTMLCanvasElement {
  const cv = document.createElement("canvas");
  cv.width = W;
  cv.height = H;
  const g = cv.getContext("2d")!;
  const img = g.createImageData(W, H);
  for (let y = 0; y < H; y++) img.data.set(px.subarray((H - 1 - y) * W * 4, (H - y) * W * 4), y * W * 4);
  g.putImageData(img, 0, 0);
  return cv;
}

// ------------------------------------------------------------ painting on the picture itself (the UV editor)

interface Flat {
  o: Obj3;
  view: Viewport;
  tg: PaintTarget;
  cv: HTMLCanvasElement;
  g: CanvasRenderingContext2D;
  tex: THREE.Texture;
  live: LiveShow;
  eng: StrokeEngine;
  brush: BrushSettings;
  tb: TexBrush;
  /** screen point to UV (v up) */
  at: (x: number, y: number) => [number, number];
  onDraw: () => void;
  raf: number;
  air: number;
  any: boolean;
  prev: Stroke["prev"];
  /** the clone brush: its offset on the picture (pixels) and the picture as it was */
  clone: { dx: number; dy: number; src: HTMLCanvasElement; mask: HTMLCanvasElement } | null;
}

let flat: Flat | null = null;
export const flatStroking = () => !!flat;
/** The picture while a stroke in the UV editor paints it. */
export const flatPicture = () => flat?.cv ?? null;

/**
 * Starts a stroke straight on the picture, as laid out in the UV editor: `at` turns a screen point into UV, and
 * `uvPerPx` is the UV size of a screen pixel there (the brush keeps its size on screen). The model shows the paint
 * as it goes; `onDraw` redraws the editor. The clone brush copies from `cloneUv` (UV) onwards.
 */
export function flatStrokeBegin(view: Viewport, o: Obj3, at: (x: number, y: number) => [number, number], x: number, y: number, pressure: number, tb: TexBrush, uvPerPx: number, onDraw: () => void, tg: PaintTarget, cloneUv?: [number, number] | null): boolean {
  if (!o.mat || cur || flat) return false;
  const md = o.mat;
  const fresh = !tg.layer && !md[slotOf(tg.ch)];
  const prev = fresh ? { ch: tg.ch, color: md.color, rough: md.rough, metal: md.metal } : null;
  if (fresh) neutralise(md, tg.ch);
  const cv = tg.base;
  const tex = canvasTex(cv, isData(tg.ch));
  const tile = md.tile ?? 1;
  const live = new LiveShow(tg, cv.width, cv.height, tile, false);
  const brush = { ...tb.brush, size: Math.max(0.5, tb.brush.size * uvPerPx * cv.width) };
  let clone: Flat["clone"] = null;
  if (cloneUv) {
    const [u, v] = at(x, y);
    const src = document.createElement("canvas");
    src.width = cv.width;
    src.height = cv.height;
    src.getContext("2d")!.drawImage(cv, 0, 0);
    const mask = document.createElement("canvas");
    mask.width = cv.width;
    mask.height = cv.height;
    clone = { dx: (cloneUv[0] - u) * cv.width, dy: -(cloneUv[1] - v) * cv.height, src, mask };
  }
  flat = { o, view, tg, cv, g: cv.getContext("2d")!, tex, live, eng: new StrokeEngine(brush), brush, tb, at, onDraw, raf: 0, air: 0, any: false, prev, clone };
  live.update(view.renderer, tex);
  setLiveMap(md, live.shown, liveSlotOf(tg.ch));
  const it = view.build.items.get(o.id);
  if (it?.real) fillMat(it.real, md);
  flatAt(x, y, pressure);
  if (tb.brush.airbrush)
    flat.air = window.setInterval(() => {
      if (!flat) return;
      flatDabs(flat, flat.eng.again());
      flatSchedule();
    }, 40);
  return true;
}

/** Dabs on the picture: the brush's colour, or (cloning) the picture from the offset under the dabs' shape. */
function flatDabs(f: Flat, dabs: ReturnType<StrokeEngine["to"]>) {
  if (!f.clone) return paintDabs(f.g, f.brush, dabs, f.tb.color, false, f.tb.color2);
  const m = f.clone.mask;
  const mg = m.getContext("2d")!;
  mg.globalCompositeOperation = "source-over";
  mg.clearRect(0, 0, m.width, m.height);
  paintDabs(mg, { ...f.brush, blend: "source-over" }, dabs, "#ffffff", false, "#ffffff");
  mg.globalCompositeOperation = "source-in";
  mg.drawImage(f.clone.src, f.clone.dx, f.clone.dy);
  f.g.globalCompositeOperation = f.brush.blend === "destination-out" ? "destination-out" : "source-over";
  f.g.drawImage(m, 0, 0);
  f.g.globalCompositeOperation = "source-over";
}

function flatAt(x: number, y: number, pressure: number) {
  const f = flat!;
  const [u, v] = f.at(x, y);
  const dabs = f.eng.to([u * f.cv.width, (1 - v) * f.cv.height], pressure);
  if (!dabs.length) return;
  flatDabs(f, dabs);
  f.any = true;
  flatSchedule();
}

function flatSchedule() {
  const f = flat;
  if (!f || f.raf) return;
  f.raf = requestAnimationFrame(() => {
    f.raf = 0;
    if (flat !== f) return;
    f.tex.needsUpdate = true;
    f.live.update(f.view.renderer, f.tex);
    f.view.draw();
    f.onDraw();
  });
}

export function flatStrokeMove(x: number, y: number, pressure: number) {
  if (flat) flatAt(x, y, pressure);
}

/** Ends a stroke on the picture: the painted picture and its target (null when nothing was painted or it was cancelled). */
export function flatStrokeEnd(cancel = false): { c: HTMLCanvasElement; tg: PaintTarget } | null {
  const f = flat;
  if (!f) return null;
  flat = null;
  if (f.raf) cancelAnimationFrame(f.raf);
  if (f.air) clearInterval(f.air);
  let ok = false;
  if (!cancel) {
    flatDabs(f, f.eng.finish());
    ok = f.any;
  }
  const md = f.o.mat!;
  if (!ok && f.prev) Object.assign(md, { color: f.prev.color, rough: f.prev.rough, metal: f.prev.metal });
  setLiveMap(md, null, liveSlotOf(f.tg.ch));
  const it = f.view.build.items.get(f.o.id);
  if (it?.real && !ok) fillMat(it.real, md);
  f.tex.dispose();
  requestAnimationFrame(() => requestAnimationFrame(() => f.live.dispose()));
  f.view.draw();
  return ok ? { c: f.cv, tg: f.tg } : null;
}

/** A channel's flat value as the brush colour for it (grey from the colour's lightness, for data channels). */
export function channelBrushColor(ch: TexChannel, color: string): string {
  if (ch === "color") return color;
  const n = parseInt(color.slice(1), 16);
  const r = (n >> 16) & 255,
    g = (n >> 8) & 255,
    b = n & 255;
  const v = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b);
  const hx = v.toString(16).padStart(2, "0");
  return `#${hx}${hx}${hx}`;
}
