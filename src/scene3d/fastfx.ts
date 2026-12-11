// The fast render's extras, close to what the path tracer shows but at viewport speed: reflections in screen space
// (shiny and metal surfaces mirror what is on screen), ambient occlusion in the picture, contact shadows (the small
// shadows where things touch, which shadow maps miss), light shafts from the main light through the fog, and probes:
// a reflection probe photographs the scene around it for the shiny things near it, an irradiance probe the light
// bouncing around (added everywhere). Used by the viewport's Rendered view and by the fast final render.
import * as THREE from "three";
import { Pass, FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import { GTAOPass } from "three/addons/postprocessing/GTAOPass.js";
import { SSRPass } from "three/addons/postprocessing/SSRPass.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { LightProbeGenerator } from "three/addons/lights/LightProbeGenerator.js";
import type { Builder } from "./build";
import { objWorld } from "./cons";
import type { Obj3, Scene3 } from "./model";

export interface FastFx {
  ssr: boolean;
  ssrAmount: number;
  ao: boolean;
  aoAmount: number;
  contact: boolean;
  /** how far contact shadows reach, metres */
  contactDist: number;
  shafts: boolean;
  shaftAmount: number;
}
export const defaultFx = (): FastFx => ({ ssr: false, ssrAmount: 0.6, ao: false, aoAmount: 1, contact: false, contactDist: 0.25, shafts: false, shaftAmount: 0.6 });
export const fxOn = (f: FastFx | undefined) => !!f && (f.ssr || f.ao || f.contact || f.shafts);

/** A probe (on an empty): what it gathers, how far its pictures reach and how strongly. */
export interface ProbeData {
  kind: "reflect" | "irradiance";
  radius: number;
  strength: number;
}

const sceneSize = (sc: THREE.Object3D) => {
  const box = new THREE.Box3();
  sc.traverseVisible((o) => (o as THREE.Mesh).isMesh && !o.userData.fog && box.expandByObject(o));
  return box.isEmpty() ? 4 : box.getSize(new THREE.Vector3()).length();
};

/** The main light the screen effects use: the strongest sun, else the strongest spot or point light. */
export function mainLight(sc: THREE.Object3D): THREE.Light | null {
  let best: THREE.Light | null = null,
    score = -1;
  sc.traverseVisible((o) => {
    const l = o as THREE.Light;
    if (!l.isLight || l.userData.fire || (l as THREE.LightProbe).isLightProbe || (l as THREE.AmbientLight).isAmbientLight || (l as THREE.HemisphereLight).isHemisphereLight) return;
    const s = l.intensity * ((l as THREE.DirectionalLight).isDirectionalLight ? 1000 : 1);
    if (s > score) (score = s), (best = l);
  });
  return best;
}

const SCREEN_FRAG = /* glsl */ `
uniform sampler2D tDiffuse;
uniform sampler2D tDepth;
uniform mat4 uProj;
uniform mat4 uInvProj;
uniform vec2 uRes;
uniform float uContact;
uniform float uDist;
uniform float uShafts;
uniform vec3 uLightView;
uniform float uSun;
uniform vec2 uLightUv;
uniform float uLightOn;
uniform vec3 uLightColor;
varying vec2 vUv;

vec3 viewPos(vec2 uv) {
  float d = texture2D(tDepth, uv).x;
  vec4 c = uInvProj * vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
  return c.xyz / c.w;
}
float rnd(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }

void main() {
  vec4 col = texture2D(tDiffuse, vUv);
  float d0 = texture2D(tDepth, vUv).x;
  if (uContact > 0.0 && d0 < 0.99999) {
    vec3 p = viewPos(vUv);
    vec3 L = uSun > 0.5 ? normalize(uLightView) : normalize(uLightView - p);
    float occ = 0.0;
    float j = rnd(vUv * uRes);
    float thick = uDist * 0.5;
    for (int i = 1; i <= 16; i++) {
      float t = (float(i) - j) / 16.0;
      vec3 q = p + L * uDist * t + L * 0.002 * -p.z;
      vec4 c = uProj * vec4(q, 1.0);
      vec2 uv = c.xy / c.w * 0.5 + 0.5;
      if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) break;
      float sz = viewPos(uv).z;
      float dz = sz - q.z;
      if (dz > 0.0005 * -q.z && dz < thick) { occ = 1.0 - t; break; }
    }
    col.rgb *= 1.0 - uContact * occ;
  }
  if (uShafts > 0.0 && uLightOn > 0.5) {
    // the open sky (nothing in front) blurred towards the light: what light passes between things
    vec2 dv = (uLightUv - vUv) / 48.0;
    vec2 uv = vUv;
    float acc = 0.0, w = 1.0;
    for (int i = 0; i < 48; i++) {
      uv += dv;
      float sky = texture2D(tDepth, clamp(uv, 0.0, 1.0)).x > 0.99999 ? 1.0 : 0.0;
      acc += sky * w;
      w *= 0.965;
    }
    float fall = clamp(1.0 - length((uLightUv - vUv) * vec2(uRes.x / uRes.y, 1.0)) * 0.8, 0.0, 1.0);
    col.rgb += uLightColor * acc / 48.0 * uShafts * (0.35 + fall);
  }
  gl_FragColor = col;
}`;

/** Contact shadows and light shafts: one pass over the picture, with the scene's depth drawn first. */
export class ScreenFxPass extends Pass {
  private depth: THREE.WebGLRenderTarget;
  private quad: FullScreenQuad;
  private mat: THREE.ShaderMaterial;
  private depthMat = new THREE.MeshDepthMaterial();
  contact = 0.6;
  dist = 0.25;
  shafts = 0;
  constructor(
    private scene: THREE.Scene,
    public camera: THREE.Camera,
    w: number,
    h: number,
  ) {
    super();
    this.depth = new THREE.WebGLRenderTarget(w, h, { depthTexture: new THREE.DepthTexture(w, h, THREE.UnsignedIntType), depthBuffer: true });
    this.mat = new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: null },
        tDepth: { value: this.depth.depthTexture },
        uProj: { value: new THREE.Matrix4() },
        uInvProj: { value: new THREE.Matrix4() },
        uRes: { value: new THREE.Vector2(w, h) },
        uContact: { value: 0 },
        uDist: { value: 0.25 },
        uShafts: { value: 0 },
        uLightView: { value: new THREE.Vector3() },
        uSun: { value: 1 },
        uLightUv: { value: new THREE.Vector2() },
        uLightOn: { value: 0 },
        uLightColor: { value: new THREE.Color(1, 1, 1) },
      },
      vertexShader: `varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: SCREEN_FRAG,
      depthTest: false,
      depthWrite: false,
    });
    this.quad = new FullScreenQuad(this.mat);
  }
  setSize(w: number, h: number) {
    this.depth.setSize(w, h);
    (this.mat.uniforms.uRes.value as THREE.Vector2).set(w, h);
  }
  render(renderer: THREE.WebGLRenderer, writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget) {
    const sc = this.scene,
      cam = this.camera as THREE.PerspectiveCamera;
    // the depth of the solid things (no background, no fog cards)
    const bg = sc.background,
      over = sc.overrideMaterial;
    const hidden: THREE.Object3D[] = [];
    sc.traverseVisible((o) => {
      if (o.userData.fog || (o as THREE.Points).isPoints || (o as THREE.Line).isLine || o.layers.mask === 2) hidden.push(o);
    });
    hidden.forEach((o) => (o.visible = false));
    sc.background = null;
    sc.overrideMaterial = this.depthMat;
    renderer.setRenderTarget(this.depth);
    renderer.clear();
    renderer.render(sc, cam);
    sc.overrideMaterial = over;
    sc.background = bg;
    hidden.forEach((o) => (o.visible = true));
    const U = this.mat.uniforms;
    U.tDiffuse.value = readBuffer.texture;
    (U.uProj.value as THREE.Matrix4).copy(cam.projectionMatrix);
    (U.uInvProj.value as THREE.Matrix4).copy(cam.projectionMatrixInverse);
    U.uContact.value = this.contact;
    U.uDist.value = this.dist;
    U.uShafts.value = this.shafts;
    const l = mainLight(sc);
    U.uLightOn.value = 0;
    if (l) {
      l.updateMatrixWorld();
      const pos = new THREE.Vector3().setFromMatrixPosition(l.matrixWorld);
      const sun = !!(l as THREE.DirectionalLight).isDirectionalLight;
      U.uSun.value = sun ? 1 : 0;
      if (sun) {
        const tgt = (l as THREE.DirectionalLight).target;
        tgt.updateMatrixWorld();
        const dir = pos.clone().sub(new THREE.Vector3().setFromMatrixPosition(tgt.matrixWorld)).normalize();
        (U.uLightView.value as THREE.Vector3).copy(dir).transformDirection(cam.matrixWorldInverse);
        // the sun's place on screen: far away in its direction
        const far = cam.position.clone().addScaledVector(dir, 1e4);
        const s = far.project(cam);
        U.uLightOn.value = s.z < 1 && Math.abs(s.x) < 1.6 && Math.abs(s.y) < 1.6 ? 1 : 0;
        (U.uLightUv.value as THREE.Vector2).set(s.x * 0.5 + 0.5, s.y * 0.5 + 0.5);
      } else {
        (U.uLightView.value as THREE.Vector3).copy(pos).applyMatrix4(cam.matrixWorldInverse);
        const s = pos.clone().project(cam);
        U.uLightOn.value = s.z < 1 && s.z > -1 && Math.abs(s.x) < 1.6 && Math.abs(s.y) < 1.6 ? 1 : 0;
        (U.uLightUv.value as THREE.Vector2).set(s.x * 0.5 + 0.5, s.y * 0.5 + 0.5);
      }
      (U.uLightColor.value as THREE.Color).copy(l.color);
    }
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    this.quad.render(renderer);
  }
  dispose() {
    this.depth.dispose();
    this.depthMat.dispose();
    this.mat.dispose();
    this.quad.dispose();
  }
}

/** The passes for the fast render with extras: the scene (with reflections when asked), AO, then contact shadows and shafts. */
export function fxPasses(gl: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera, s: Scene3, build: Builder, w: number, h: number): Pass[] {
  const fx = s.render.fx ?? defaultFx();
  const out: Pass[] = [];
  const size = sceneSize(build.root);
  if (fx.ssr) {
    // what mirrors: smooth or metal surfaces
    const selects: THREE.Mesh[] = [];
    for (const it of build.items.values()) {
      const o = s.objs.find((x) => x.id === it.id);
      if (it.mesh && o?.mat && (o.mat.metal > 0.5 || o.mat.rough < 0.35)) selects.push(it.mesh);
    }
    const ssr = new SSRPass({ renderer: gl, scene, camera, width: w, height: h, selects, groundReflector: null });
    ssr.opacity = fx.ssrAmount;
    ssr.maxDistance = size * 0.6;
    ssr.thickness = size * 0.004;
    (ssr as unknown as { infiniteThick: boolean }).infiniteThick = false;
    (ssr as unknown as { fresnel: boolean }).fresnel = true;
    (ssr as unknown as { distanceAttenuation: boolean }).distanceAttenuation = true;
    out.push(ssr);
  } else out.push(new RenderPass(scene, camera));
  if (fx.ao) {
    const ao = new GTAOPass(scene, camera, w, h);
    ao.output = GTAOPass.OUTPUT.Default;
    ao.blendIntensity = fx.aoAmount;
    ao.updateGtaoMaterial({ radius: Math.max(0.05, size * 0.05) });
    out.push(ao);
  }
  if (fx.contact || fx.shafts) {
    const p = new ScreenFxPass(scene, camera, w, h);
    p.contact = fx.contact ? 0.75 : 0;
    p.dist = Math.max(0.01, fx.contactDist);
    p.shafts = fx.shafts ? fx.shaftAmount : 0;
    out.push(p);
  }
  return out;
}

/** Points the passes at another camera (the viewport switches between its perspective and orthographic ones). */
export function setFxCamera(passes: Pass[], cam: THREE.Camera) {
  for (const p of passes) {
    const q = p as unknown as { camera?: THREE.Camera; gtaoMaterial?: THREE.ShaderMaterial };
    if ("camera" in q) q.camera = cam;
  }
}

// ------------------------------------------------------------ probes

interface Baked {
  key: string;
  rt: THREE.WebGLCubeRenderTarget;
  env?: THREE.Texture;
  light?: THREE.LightProbe;
}

/** The probes of a scene: baked when asked (or when they moved), laid on the meshes near them. */
export class Probes {
  private baked = new Map<string, Baked>();
  private pm: THREE.PMREMGenerator | null = null;

  private keyOf(s: Scene3, o: Obj3) {
    return JSON.stringify([objWorld(s, o).elements.map((x) => +x.toFixed(4)), o.probe]);
  }

  /** Whether some probe has no picture yet or moved since. */
  stale(s: Scene3): boolean {
    for (const o of s.objs) if (o.probe && this.baked.get(o.id)?.key !== this.keyOf(s, o)) return true;
    return false;
  }

  /** Photographs the scene from each probe (all of them with `all`, else the stale ones). */
  async bake(gl: THREE.WebGLRenderer, scene: THREE.Scene, s: Scene3, build: Builder, all = false) {
    const live = new Set<string>();
    for (const o of s.objs) {
      if (!o.probe) continue;
      live.add(o.id);
      const key = this.keyOf(s, o);
      const old = this.baked.get(o.id);
      if (old && old.key === key && !all) continue;
      if (old) this.drop(old, scene);
      const rt = new THREE.WebGLCubeRenderTarget(o.probe.kind === "reflect" ? 256 : 64, { type: THREE.HalfFloatType, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter });
      const cc = new THREE.CubeCamera(0.05, 1e4, rt);
      cc.position.setFromMatrixPosition(objWorld(s, o));
      // the probe does not see the things it lights up close by itself: its own markers stay hidden
      const own = build.items.get(o.id)?.group;
      const vis = own?.visible;
      if (own) own.visible = false;
      cc.update(gl, scene);
      if (own) own.visible = vis!;
      const b: Baked = { key, rt };
      if (o.probe.kind === "reflect") {
        this.pm ??= new THREE.PMREMGenerator(gl);
        b.env = this.pm.fromCubemap(rt.texture).texture;
      } else {
        b.light = await LightProbeGenerator.fromCubeRenderTarget(gl, rt);
        b.light.intensity = o.probe.strength;
        b.light.userData.probe = o.id;
        scene.add(b.light);
      }
      this.baked.set(o.id, b);
    }
    for (const [id, b] of this.baked) if (!live.has(id)) this.drop(b, scene), this.baked.delete(id);
  }

  /** The nearest reflection probe reaching each mesh becomes its surroundings; the others keep the world's. */
  apply(s: Scene3, build: Builder, on: boolean) {
    const ref = on ? s.objs.filter((o) => o.probe?.kind === "reflect" && this.baked.get(o.id)?.env) : [];
    const at = ref.map((o) => new THREE.Vector3().setFromMatrixPosition(objWorld(s, o)));
    const c = new THREE.Vector3();
    for (const it of build.items.values()) {
      const m = it.real;
      if (!it.mesh || !m) continue;
      let best: THREE.Texture | null = null,
        bd = Infinity,
        bs = 1;
      if (ref.length) {
        it.mesh.geometry.computeBoundingSphere();
        c.copy(it.mesh.geometry.boundingSphere?.center ?? c.set(0, 0, 0)).applyMatrix4(it.mesh.matrixWorld);
        ref.forEach((o, i) => {
          const d = c.distanceTo(at[i]);
          if (d < o.probe!.radius && d < bd) (bd = d), (best = this.baked.get(o.id)!.env!), (bs = o.probe!.strength);
        });
      }
      if (m.envMap !== best) {
        m.envMap = best;
        m.needsUpdate = true;
      }
      m.envMapIntensity = best ? bs : 1;
    }
    for (const b of this.baked.values()) if (b.light) b.light.visible = on;
  }

  private drop(b: Baked, scene: THREE.Scene) {
    b.rt.dispose();
    b.env?.dispose();
    if (b.light) scene.remove(b.light), b.light.dispose();
  }

  dispose(scene: THREE.Scene) {
    for (const b of this.baked.values()) this.drop(b, scene);
    this.baked.clear();
    this.pm?.dispose();
  }
}
