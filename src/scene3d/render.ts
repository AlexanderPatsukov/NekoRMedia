// The 3D tab's final render: a separate WebGL context at the render size, the fast GPU render or path tracing, one
// frame or the animation (numbered PNGs, then a WebM through ffmpeg). On top: depth of field in the fast render too
// (path tracing focuses like a real lens), motion blur (the shutter open over part of a frame: the picture is the
// average of steps across it), fog (volumetric in path tracing, so light shafts show), denoising of the path traced
// picture, and extra passes saved beside it: depth, normals and ambient occlusion.
import * as THREE from "three";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { BokehPass } from "three/addons/postprocessing/BokehPass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import { GTAOPass } from "three/addons/postprocessing/GTAOPass.js";
import { FullScreenQuad, Pass } from "three/addons/postprocessing/Pass.js";
import { DenoiseMaterial, PhysicalCamera, WebGLPathTracer } from "three-gpu-pathtracer";
import { sssForTracing } from "./sss";
import { cryptoExr, type Ids } from "./crypto";
import type { ExrChannel } from "./exr";
import { api } from "../backend";
import { Builder, loading, texture } from "./build";
import { graphAovs } from "./nodes";
import { smokeOver, smokeProxies } from "./volume";
import { aovMaterial, bakeNodes, disposeBaked, type Baked, type NodeState } from "./bake";
import { applyFrame, byId, cloneScene, type Obj3, type Scene3 } from "./model";
import { activeLayers, layerFile, layerScene } from "./layers";
import { adaptiveTrace, type Spent } from "./adaptive";
import { sharedDenoiser, type Denoiser } from "./denoise";
import { TONE } from "./view";
import { hasBodies, physicsReady } from "./sim";
import { drawCover, plateFrame } from "./plate";
import { bendData, bendPicture, lensOf, overscan, widerFov } from "./lens";
import { composite, compNeeds, FAR, hasPlateNode, type CompInputs } from "./comp";
import { fxOn, fxPasses, Probes } from "./fastfx";
import { groupLights, holdoutOver, lightGroups, lightSets, lightsKey, linePicture, nprNeeds, sceneLights, toonOver, type BakeLights } from "./npr";
import { objWorld } from "./cons";
import { evalMesh } from "./cache";
import type { MeshData } from "./mesh";

export interface Job {
  cancel: boolean;
  /** 0…1 of the whole job, and a short text */
  progress?: (f: number, text: string) => void;
  /** each finished frame, for the preview */
  frame?: (c: HTMLCanvasElement, n: number) => void;
}

export type PassName = "depth" | "normal" | "ao" | "albedo" | "emission" | "mist";
export const PASS_NAMES: PassName[] = ["depth", "normal", "ao", "albedo", "emission", "mist"];

/** A rendered frame and the passes asked for. */
export interface Rendered {
  image: HTMLCanvasElement;
  /** by pass name (AOV passes: aov_<name>) */
  passes: Partial<Record<PassName | "motion" | `aov_${string}` | `lg_${string}`, HTMLCanvasElement>>;
  /** the frame as an EXR with its Cryptomatte layers (when the crypto pass is on) */
  exr?: Uint8Array;
  /** what the compositor worked on (when it is on) */
  inputs?: CompInputs;
  /** the render layers, by their file names */
  layers?: Record<string, Rendered>;
  /** adaptive sampling: the samples each tile took */
  spent?: Spent;
  /** the frame's linear light (rows from the bottom), when it was kept */
  hdr?: Float32Array | null;
  /** float layers for the EXR of everything (depth in metres, motion vectors, light groups' light) */
  floats?: ExrChannel[];
  /** the EXR of everything, once the render layers are in it too (when it waited for them) */
  exrWith?: (more: ExrChannel[]) => Uint8Array;
}

/** The scene's renderer and one for each render layer (each with its own copy of the scene, set up for it). */
class Layered {
  readonly main: Renderer;
  readonly sc: Scene3;
  readonly layers: { name: string; r: Renderer; sc: Scene3 }[];
  constructor(s: Scene3) {
    this.main = new Renderer(s);
    this.sc = cloneScene(s);
    this.layers = activeLayers(s).map((L) => {
      const sc = layerScene(cloneScene(s), L);
      return { name: layerFile(L), r: new Renderer(sc), sc };
    });
  }
  /** Frame `f`: the picture, and each layer's. */
  async frame(f: number, job: Job, base: number, share: number): Promise<Rendered> {
    const part = share / (1 + this.layers.length);
    // the EXR of everything waits for the layers (they go into it as layers of their own)
    const wait = !!this.sc.render.passes?.exr && this.layers.length > 0;
    const out = await this.main.frame(this.sc, f, job, base, part, wait);
    if (this.layers.length) out.layers = {};
    for (let i = 0; i < this.layers.length; i++) {
      const L = this.layers[i];
      out.layers![L.name] = await L.r.frame(L.sc, f, job, base + part * (i + 1), part);
    }
    if (wait && out.exrWith) out.exr = out.exrWith(Object.entries(out.layers ?? {}).flatMap(([name, L]) => layerChannels(name, L)));
    return out;
  }
  dispose() {
    this.main.dispose();
    this.layers.forEach((L) => L.r.dispose());
  }
}

/** The compositor's inputs from the last render (its panel shows the graph over them). */
let lastInputs: { inputs: CompInputs; key: number } | null = null;
let inputsKey = 0;
export const lastCompInputs = () => lastInputs;
const keepInputs = (i: CompInputs) => (lastInputs = { inputs: i, key: ++inputsKey });

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

/** The sub-frame times of a frame: the shutter centred on it (one time without motion blur). */
export function shutterTimes(s: Scene3, f: number): number[] {
  const r = s.render;
  const n = r.mblur ? Math.max(2, Math.min(64, Math.round(r.mbSteps ?? 8))) : 1;
  if (n === 1) return [f];
  const sh = Math.max(0, Math.min(1, r.shutter ?? 0.5));
  return Array.from({ length: n }, (_, i) => f - sh / 2 + (sh * (i + 0.5)) / n);
}

/** The lens's blur per metre away from the focus, as a share of the picture's height (for the fast render's DOF). */
export function apertureFor(fovDeg: number, fstop: number, focus: number): number {
  // a full-frame sensor: 24 mm high
  const f = 0.012 / Math.tan((fovDeg * Math.PI) / 360);
  const F = Math.max(focus, f * 1.01);
  return (f * f) / (Math.max(0.1, fstop) * (F - f) * F * 0.024);
}

class Renderer {
  readonly canvas = document.createElement("canvas");
  readonly gl: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly build = new Builder(this.scene);
  private pt: WebGLPathTracer | null = null;
  /** node materials baked into textures, by object */
  private baked = new Map<string, Baked>();
  private denoise: FullScreenQuad | null = null;
  private hdrQuad: FullScreenQuad | null = null;
  private probes = new Probes();
  /** how much wider than the frame the straight picture is rendered (the lens bends it back) */
  private wide = 1;
  /**
   * HDR: while on, each picture drawn also leaves its linear light before tone mapping (`stepHdr`, with the fast
   * render's screen effects and depth of field), the frame's steps and light sets are put together in it like the
   * picture, and what is laid over the picture afterwards (smoke, outlines, toon steps, holdouts, catcher shadows,
   * the plate) is folded into it: `frameHdr`, for the linear compositor and the EXR.
   */
  wantHdr = false;
  /** the HDR even without a linear compositor (the compositor's preview, the EXR) */
  forceHdr = false;
  private stepHdr: Float32Array | null = null;
  /** adaptive sampling: the samples each tile took in the last traced picture */
  spent: Spent | undefined;
  private frameHdr: Float32Array | null = null;
  /** the next traced picture is frame `f` of an animation: blended with the frames before it (temporal denoising) */
  private temporal: { sc: Scene3; f: number; k: number } | null = null;
  /** the frames before, blended so far: the noisy light (rows from the bottom), depth, normals, frames in each pixel */
  private hist: { f: number; w: number; h: number; hdr: Float32Array; depth: Float32Array; nrm: Uint8ClampedArray; n: Float32Array } | null = null;
  constructor(private s: Scene3) {
    const r = s.render;
    this.canvas.width = r.w;
    this.canvas.height = r.h;
    this.gl = new THREE.WebGLRenderer({ canvas: this.canvas, antialias: true, preserveDrawingBuffer: true, alpha: true, powerPreference: "high-performance" });
    this.gl.setPixelRatio(1);
    this.gl.setSize(r.w, r.h, false);
    this.gl.shadowMap.enabled = true;
    this.gl.shadowMap.type = THREE.PCFSoftShadowMap;
    this.gl.toneMapping = TONE[r.tone];
    this.gl.toneMappingExposure = Math.pow(2, r.exposure);
    this.gl.setClearColor(0x000000, 0);
  }

  /** Puts the scene (already set to its time) into the three.js scene and returns its camera. */
  private async place(s: Scene3): Promise<THREE.PerspectiveCamera | THREE.OrthographicCamera> {
    this.s = s;
    const r = s.render;
    this.build.sync(s, { render: true, shading: "rendered", aspect: r.w / r.h, instanced: r.engine !== "path" });
    // over the plate, or with shadow catchers in path tracing (their shadows go under the picture): see-through
    const see = r.transparent || !!s.plate?.inRender || (r.engine === "path" && this.catchers());
    this.build.applyWorld(s, { transparent: see, shading: "rendered", volume: r.engine === "path" });
    for (let i = 0; loading() && i < 600; i++) await new Promise((res) => setTimeout(res, 50));
    // the fast render's probes: photographed when they moved (the path tracer finds that light itself)
    const probes = r.engine === "raster" && s.objs.some((o) => o.probe);
    if (probes && this.probes.stale(s)) await this.probes.bake(this.gl, this.scene, s, this.build);
    this.probes.apply(s, this.build, probes);
    const cam = this.build.camera(s.cam);
    if (!cam) throw new Error("no camera");
    // a bent lens: the straight picture a little wider, bent into the frame afterwards
    const L = lensOf(s);
    this.wide = L && cam instanceof THREE.PerspectiveCamera ? overscan(L, r.w / r.h) : 1;
    if (this.wide > 1) {
      (cam as THREE.PerspectiveCamera).fov = widerFov((cam as THREE.PerspectiveCamera).fov, this.wide);
      cam.updateProjectionMatrix();
    }
    cam.updateMatrixWorld();
    // (the picture is rendered `wide` times the frame: a pixel of the frame is that much more of the view)
    this.build.faceCamera(cam, r.h * this.wide);
    return cam;
  }

  /** The camera as placed by the last frame. */
  cameraOf(s: Scene3) {
    return this.build.camera(s.cam)!;
  }

  /** The straight picture bent like the real lens bent the shot (as it is with a straight lens). */
  private bend(c: HTMLCanvasElement): HTMLCanvasElement {
    const L = lensOf(this.s);
    if (!L) return c;
    return bendPicture(c, L, this.wide, this.s.render.w, this.s.render.h);
  }

  /**
   * Renders frame `f` of `sc` (a copy of the scene: its tracks are applied to it here, also between frames for
   * motion blur) and returns the picture and the passes.
   */
  async frame(sc: Scene3, f: number, job: Job, base: number, share: number, waitExr = false): Promise<Rendered> {
    const r = sc.render;
    const times = shutterTimes(sc, f);
    const comp = sc.comp?.use && sc.comp.graph.nodes.length ? sc.comp.graph : null;
    const all = !!r.passes?.exr;
    this.wantHdr = !!(comp && sc.comp?.linear) || !!r.passes?.crypto || all || this.forceHdr;
    this.frameHdr = null;
    let hdr: Float32Array | null = null;
    let out = document.createElement("canvas");
    out.width = r.w;
    out.height = r.h;
    let g = out.getContext("2d")!;
    for (let i = 0; i < times.length; i++) {
      if (job.cancel) throw new Error("cancelled");
      applyFrame(sc, times[i]);
      sc.frame = Math.round(times[i]);
      const cam = await this.place(sc);
      const part = share / times.length;
      this.stepHdr = null;
      // temporal denoising: an animation's frames one after another (not with motion blur or light linking)
      const k = Math.max(0, Math.min(0.95, r.temporal ?? 0));
      this.temporal = k > 0 && times.length === 1 && r.engine === "path" && !lightSets(sc) ? { sc, f, k } : null;
      if (!this.temporal) this.hist = null;
      let pic: HTMLCanvasElement;
      try {
        pic = (await this.shot(sc, cam, job, base + part * i, part, Math.max(1, Math.round(r.samples / times.length)))) ?? this.canvas;
      } finally {
        this.temporal = null;
      }
      // the running average of the steps
      g.globalAlpha = 1 / (i + 1);
      g.globalCompositeOperation = i ? "source-over" : "copy";
      g.drawImage(pic, 0, 0);
      if (this.wantHdr && this.stepHdr) {
        const st: Float32Array = this.stepHdr;
        if (!hdr) hdr = st.slice();
        else for (let k = 0; k < hdr.length; k++) hdr[k] += (st[k] - hdr[k]) / (i + 1);
      }
    }
    g.globalAlpha = 1;
    g.globalCompositeOperation = "source-over";
    const fold = hdr ? new HdrFold(hdr, out) : null;
    // toon steps (path tracing), outlines and holdouts, on the straight picture (the lens bends them with it)
    const npr = nprNeeds(sc);
    if (npr.toon || npr.lines || npr.holdout) {
      if (times.length > 1) applyFrame(sc, f), (sc.frame = f);
      const cam = times.length > 1 ? await this.place(sc) : this.cameraOf(sc);
      const ids = this.idPass(cam);
      if (npr.toon) toonOver(out, this.pass("albedo", cam), ids, sc);
      if (npr.lines) g.drawImage(linePicture(this.gl, sc, this.floatDepth(cam), this.pass("normal", cam), ids), 0, 0);
      if (npr.holdout) holdoutOver(out, ids, sc);
      fold?.over(out);
    }
    if (lensOf(sc)) {
      out = this.bend(out);
      g = out.getContext("2d")!;
      if (fold) fold.bent((d) => bendData(d, 4, lensOf(sc)!, this.wide, r.w, r.h, false, 0), out);
    }
    // the video plate under it (unless the compositor lays it itself)
    if (sc.plate?.inRender && !(comp && hasPlateNode(comp))) {
      const plate = await plateFrame(sc, f);
      if (plate) {
        g.globalCompositeOperation = "destination-over";
        drawCover(g, plate, r.w, r.h);
        g.globalCompositeOperation = "source-over";
        fold?.over(out);
      }
    }
    this.frameHdr = fold?.hdr ?? null;
    // passes at the frame itself
    const passes: Rendered["passes"] = {};
    const want = PASS_NAMES.filter((p) => r.passes?.[p]);
    const aovs = aovNames(sc);
    const crypto = !!r.passes?.crypto;
    const groups = r.passes?.lightgroups ? lightGroups(sc) : [];
    const floats: ExrChannel[] = [];
    const frameHdr = this.frameHdr;
    let placed = false;
    let ids: Ids | undefined;
    if (want.length || aovs.length || crypto || r.passes?.motion || groups.length) {
      if (times.length > 1) applyFrame(sc, f), (sc.frame = f);
      const cam = await this.place(sc);
      placed = true;
      for (const p of want) passes[p] = this.bend(this.pass(p, cam));
      for (const a of aovs) passes[`aov_${a}`] = this.bend(await this.aovPass(sc, a, cam));
      if (crypto) ids = this.bentIds(sc, cam);
      if (all && r.passes?.depth) floats.push({ name: "depth.Z", data: this.flipBend(this.floatDepth(cam), 1, FAR) });
      if (r.passes?.motion) {
        const mv = this.motionPass(sc, f, cam);
        passes.motion = mv.picture;
        floats.push(...mv.channels);
      }
      // each light group's light alone (the groups' pictures add up to the lights in them)
      for (const g of groups) {
        const back = this.onlyLights(groupLights(sc, g), sc.world.group === g);
        try {
          this.stepHdr = null;
          const pic = (await this.shot(sc, cam, job, base + share, 0, Math.max(1, r.samples))) ?? this.canvas;
          passes[`lg_${g}`] = this.bend(copyCanvas(pic));
          if (all && this.stepHdr) {
            const d = this.flipBend(this.stepHdr, 4, 0);
            "RGBA".split("").forEach((c, ci) => floats.push({ name: `lg_${g}.${c}`, data: d.filter((_, i) => i % 4 === ci) }));
          }
        } finally {
          back();
        }
      }
    }
    this.frameHdr = frameHdr;
    const extra = () => [...aovChannels(passes), ...(all ? passChannels(passes, floats) : [])];
    const exrOf = (image: HTMLCanvasElement) => (ids || all ? cryptoExr(sc, ids ?? null, image, { extra: extra(), hdr: comp ? null : this.frameHdr }) : undefined);
    const keep = { hdr: comp ? null : this.frameHdr, floats };
    if (comp) {
      if (times.length > 1 && !placed) applyFrame(sc, f), (sc.frame = f);
      const cam = placed ? this.cameraOf(sc) : await this.place(sc);
      const inputs = await this.compInputs(sc, out, cam, compNeeds(comp), f, passes, job);
      keepInputs(inputs);
      const image = await composite(sc, comp, inputs);
      return { image, passes, inputs, ...this.exrParts(waitExr, exrOf, image, ids, sc, extra), spent: this.spent, ...keep };
    }
    return { image: out, passes, ...this.exrParts(waitExr, exrOf, out, ids, sc, extra), spent: this.spent, ...keep };
  }

  /** The frame's EXR now, or (waiting for the render layers) how to make it with them. */
  private exrParts(wait: boolean, exrOf: (image: HTMLCanvasElement) => Uint8Array | undefined, image: HTMLCanvasElement, ids: Ids | undefined, sc: Scene3, extra: () => ExrChannel[]): Pick<Rendered, "exr" | "exrWith"> {
    if (!wait) return { exr: exrOf(image) };
    const hdr = sc.comp?.use && sc.comp.graph.nodes.length ? null : this.frameHdr;
    return { exrWith: (more) => cryptoExr(sc, ids ?? null, image, { extra: [...extra(), ...more], hdr }) };
  }

  /** Floats read off the card (rows from the bottom), top row first and bent like the picture. */
  private flipBend(d: Float32Array, ch: number, fill: number): Float32Array {
    const { w, h } = this.s.render;
    const out = new Float32Array(w * h * ch);
    for (let y = 0; y < h; y++) out.set(d.subarray((h - 1 - y) * w * ch, (h - y) * w * ch), y * w * ch);
    const L = lensOf(this.s);
    return L ? bendData(out, ch, L, this.wide, w, h, ch === 1, fill) : out;
  }

  /**
   * Where each pixel's surface goes by the next frame and came from at the one before, in pixels (x right, y up, as
   * Nuke's forward and backward layers have it): the objects' moves and the camera's, and bent meshes (bones, cloth,
   * shape keys) point by point while their points stay the same. The picture shows the forward one (±32 px).
   */
  private motionPass(sc: Scene3, f: number, cam: THREE.PerspectiveCamera | THREE.OrthographicCamera): { channels: ExrChannel[]; picture: HTMLCanvasElement } {
    const { w, h } = sc.render;
    const d = this.flipBend(this.motionVectors(sc, f, cam), 4, 0);
    const names = ["forward.u", "forward.v", "backward.u", "backward.v"];
    const channels = names.map((name, ci) => ({ name, data: Float32Array.from({ length: w * h }, (_, i) => d[i * 4 + ci]) }));
    const pic = document.createElement("canvas");
    pic.width = w;
    pic.height = h;
    const g = pic.getContext("2d")!;
    const img = g.createImageData(w, h);
    for (let i = 0; i < w * h; i++) {
      img.data[i * 4] = Math.round(Math.max(0, Math.min(1, 0.5 + d[i * 4] / 64)) * 255);
      img.data[i * 4 + 1] = Math.round(Math.max(0, Math.min(1, 0.5 + d[i * 4 + 1] / 64)) * 255);
      img.data[i * 4 + 2] = 128;
      img.data[i * 4 + 3] = 255;
    }
    g.putImageData(img, 0, 0);
    return { channels, picture: pic };
  }

  /** The motion vectors as drawn (rows from the bottom; forward u, v, backward u, v in pixels, y up). */
  private motionVectors(sc: Scene3, f: number, cam: THREE.PerspectiveCamera | THREE.OrthographicCamera): Float32Array {
    const { w, h } = sc.render;
    const at = (df: number) => {
      const s2 = cloneScene(sc);
      applyFrame(s2, f + df);
      s2.frame = f + df;
      return s2;
    };
    const sp = at(-1),
      sn = at(1);
    cam.updateMatrixWorld();
    const co = byId(sc, sc.cam);
    const camOff = co ? objWorld(sc, co).invert().multiply(cam.matrixWorld) : null;
    const viewProj = (s2: Scene3) => {
      const c2 = co && byId(s2, co.id);
      const wm = c2 && camOff ? objWorld(s2, c2).multiply(camOff) : cam.matrixWorld.clone();
      return cam.projectionMatrix.clone().multiply(wm.invert());
    };
    const prevVP = viewProj(sp),
      nextVP = viewProj(sn);
    const made: THREE.ShaderMaterial[] = [];
    const bent: THREE.BufferGeometry[] = [];
    const moves = new Map<string, [THREE.Matrix4, THREE.Matrix4]>();
    const rt = new THREE.WebGLRenderTarget(w, h, { type: THREE.FloatType, depthBuffer: true });
    try {
      this.withMaterials(
        cam,
        (m) => {
          const mat = motionMaterial(prevVP, nextVP, w, h);
          made.push(mat);
          const id = this.ownerOf(m);
          const o = id ? byId(sc, id) : undefined;
          const op = o && byId(sp, o.id),
            on = o && byId(sn, o.id);
          if (o && op && on) {
            let mv = moves.get(o.id);
            if (!mv) {
              const inv = objWorld(sc, o).invert();
              moves.set(o.id, (mv = [objWorld(sp, op).multiply(inv), objWorld(sn, on).multiply(inv)]));
            }
            mat.uniforms.uPrevM.value = mv[0];
            mat.uniforms.uNextM.value = mv[1];
            // a bent mesh: its points then, where they still match the ones drawn
            if ((o.skin || o.cloth || o.shapes?.length || o.cache) && this.build.items.get(o.id)?.mesh === m && bentPoints(m.geometry, sc, o, sp, op, sn, on)) {
              bent.push(m.geometry);
              mat.uniforms.uBent.value = 1;
            }
          }
          return mat;
        },
        rt,
      );
      const px = new Float32Array(w * h * 4);
      this.gl.readRenderTargetPixels(rt, 0, 0, w, h, px);
      return px;
    } finally {
      rt.dispose();
      made.forEach((m) => m.dispose());
      for (const geo of bent) geo.deleteAttribute("nvPrev"), geo.deleteAttribute("nvNext");
    }
  }

  /** The ID pass, bent like the picture when the lens bends it. */
  private bentIds(s: Scene3, cam: THREE.PerspectiveCamera | THREE.OrthographicCamera): Ids {
    const ids = this.idPass(cam);
    const L = lensOf(s);
    const { w, h } = s.render;
    return L ? { ...ids, data: bendData(ids.data, 1, L, this.wide, w * ids.ss, h * ids.ss, true, 0) } : ids;
  }

  /**
   * An AOV pass: each mesh in its material's value for that name: its node graph's AOV output of that name (worked
   * out over the surface, like the material), else the material's own colour for it (black when it has none).
   */
  private async aovPass(s: Scene3, name: string, cam: THREE.PerspectiveCamera | THREE.OrthographicCamera): Promise<HTMLCanvasElement> {
    const made = new Map<string, THREE.Material>();
    const nodeMat = new Map<THREE.Mesh, THREE.Material>();
    // the graphs first (their pictures may still have to load)
    this.scene.traverseVisible((o) => {
      const m = o as THREE.Mesh;
      const id = m.isMesh ? this.ownerOf(m) : null;
      const md = id ? byId(s, id)?.mat : undefined;
      if (!md?.useNodes || !md.nodes) return;
      const key = `n|${id}`;
      let mat = made.get(key);
      if (!mat) {
        // the same coordinates as the surface's own graph (the mesh's bounds)
        const nv = (m.material as THREE.Material).userData?.nv as NodeState | undefined;
        const box = new THREE.Box3();
        if (nv) {
          const lo = nv.uniforms.nvMin.value as THREE.Vector3;
          box.set(lo.clone(), lo.clone().add(nv.uniforms.nvSize.value as THREE.Vector3));
        } else {
          m.geometry.computeBoundingBox();
          box.copy(m.geometry.boundingBox!);
        }
        const am = aovMaterial(md, name, box, (src, lin) => texture(src, lin), !!m.geometry.attributes.nvRest);
        if (!am) return;
        made.set(key, (mat = am));
      }
      nodeMat.set(m, mat);
    });
    for (let i = 0; loading() && i < 600; i++) await new Promise((res) => setTimeout(res, 50));
    this.withMaterials(cam, (m) => {
      const nm = nodeMat.get(m);
      if (nm) return nm;
      const id = this.ownerOf(m);
      const col = (id && byId(s, id)?.mat?.aov?.[name]) || "#000000";
      let mat = made.get(col);
      if (!mat) made.set(col, (mat = new THREE.MeshBasicMaterial({ color: col, side: THREE.DoubleSide })));
      return mat;
    });
    made.forEach((m) => m.dispose());
    return copyCanvas(this.canvas);
  }

  /** The scene object a drawn mesh belongs to. */
  private ownerOf(o: THREE.Object3D | null): string | null {
    for (let x = o; x; x = x.parent) if (typeof x.userData.id === "string" && this.build.items.has(x.userData.id)) return x.userData.id;
    return null;
  }

  /** What the compositor needs of this frame (only the passes its graph reads). */
  async compInputs(s: Scene3, image: HTMLCanvasElement, cam: THREE.PerspectiveCamera | THREE.OrthographicCamera, need: ReturnType<typeof compNeeds>, f: number, have: Rendered["passes"] = {}, job: Job = { cancel: false }): Promise<CompInputs> {
    const r = s.render;
    const c = byId(s, s.cam)?.cam;
    const inp: CompInputs = { w: r.w, h: r.h, frame: f, image, cam: c ? { fov: c.fov, fstop: c.fstop, focus: c.focus } : undefined };
    // a bent lens: the data passes bend like the picture did
    const L = lensOf(s);
    if (need.has("depth")) {
      const d = this.floatDepth(cam);
      inp.depth = L ? bendData(d, 1, L, this.wide, r.w, r.h, true, FAR) : d;
    }
    if (s.comp?.linear) {
      inp.linear = true;
      inp.tone = r.tone;
      inp.exposure = r.exposure;
      // the frame's own HDR (already bent), or else drawn again
      if (this.frameHdr) inp.hdr = this.frameHdr;
      else {
        const hdr = this.hdrPicture(s, cam);
        if (hdr) inp.hdr = L ? bendData(hdr, 4, L, this.wide, r.w, r.h, false, 0) : hdr;
      }
    }
    if (need.has("normal")) inp.normal = have.normal ?? this.bend(this.pass("normal", cam));
    if (need.has("ao")) inp.ao = have.ao ?? this.bend(this.pass("ao", cam));
    if (need.has("albedo")) inp.albedo = have.albedo ?? this.bend(this.pass("albedo", cam));
    if (need.has("emission")) inp.emission = have.emission ?? this.bend(this.pass("emission", cam));
    if (need.has("ids")) inp.ids = this.bentIds(s, cam);
    for (const k of need) {
      if (!k.startsWith("aov:")) continue;
      const name = k.slice(4);
      (inp.aovs ??= {})[name] = have[`aov_${name}`] ?? this.bend(await this.aovPass(s, name, cam));
    }
    // light groups: the picture again with only the group's lights on (and the world's light when it is in it)
    for (const k of need) {
      if (!k.startsWith("lg:")) continue;
      const name = k.slice(3);
      const back = this.onlyLights(groupLights(s, name), s.world.group === name);
      try {
        const pic = (await this.shot(s, cam, job, 0, 0, s.render.samples)) ?? this.canvas;
        (inp.groups ??= {})[name] = this.bend(copyCanvas(pic));
      } finally {
        back();
      }
    }
    if (need.has("plate") && s.plate) {
      const pl = await plateFrame(s, f);
      if (pl) {
        const cv = document.createElement("canvas");
        cv.width = r.w;
        cv.height = r.h;
        drawCover(cv.getContext("2d")!, pl, r.w, r.h);
        inp.plate = cv;
      }
    }
    return inp;
  }

  /**
   * The render before tone mapping, in linear light (RGBA floats, rows bottom first): the path tracer's own picture,
   * or the fast render drawn again into a float picture (without its screen effects). Null when there is none to have
   * (several pictures were put together: motion blur, light linking).
   */
  private hdrPicture(s: Scene3, cam: THREE.Camera): Float32Array | null {
    const { w, h } = s.render;
    if ((s.render.mblur && shutterTimes(s, s.frame).length > 1) || lightSets(s)) return null;
    const gl = this.gl;
    if (s.render.engine === "path") {
      const rt = this.pt?.target;
      if (!rt || rt.width !== w || rt.height !== h) return null;
      if (rt.texture.type === THREE.HalfFloatType) {
        const half = new Uint16Array(w * h * 4);
        gl.readRenderTargetPixels(rt, 0, 0, w, h, half);
        return Float32Array.from(half, (x) => THREE.DataUtils.fromHalfFloat(x));
      }
      const px = new Float32Array(w * h * 4);
      gl.readRenderTargetPixels(rt, 0, 0, w, h, px);
      return px;
    }
    const rt = new THREE.WebGLRenderTarget(w, h, { type: THREE.FloatType, samples: 4, depthBuffer: true });
    const shown = this.build.hideVolumes();
    try {
      gl.setRenderTarget(rt);
      gl.setClearColor(0x000000, 0);
      gl.clear();
      gl.render(this.scene, cam);
      gl.setRenderTarget(null);
      const px = new Float32Array(w * h * 4);
      gl.readRenderTargetPixels(rt, 0, 0, w, h, px);
      return px;
    } finally {
      shown();
      rt.dispose();
    }
  }

  /** Turns off (to nothing) every light but `keep`, and the world's light unless `world`; returns how to undo it. */
  private onlyLights(keep: Set<string>, world: boolean): () => void {
    const saved: [THREE.Light, number][] = [];
    for (const [id, it] of this.build.items) if (it.light && !keep.has(id)) saved.push([it.light, it.light.intensity]), (it.light.intensity = 0);
    const sc = this.scene;
    const env = sc.environmentIntensity,
      bg = sc.background;
    if (!world) (sc.environmentIntensity = 0), (sc.background = null);
    return () => {
      for (const [l, v] of saved) l.intensity = v;
      sc.environmentIntensity = env;
      sc.background = bg;
    };
  }

  /**
   * One picture, with light linking: when some lights reach only some objects, a picture per set of lights, each
   * kept on the objects that set reaches (the first, with the most lights, also on the background).
   */
  private async shot(s: Scene3, cam: THREE.PerspectiveCamera | THREE.OrthographicCamera, job: Job, base: number, share: number, samples: number): Promise<HTMLCanvasElement | null> {
    const sets = lightSets(s);
    if (!sets) return this.draw(s, cam, job, base, share, samples);
    const ids = this.idPass(cam);
    const { w, h } = s.render;
    const groupOf = ids.objs.map((id) => Math.max(0, sets.findIndex((x) => x.objs.has(id))));
    const acc = new Float32Array(w * h * 4);
    const accHdr = this.wantHdr ? new Float32Array(w * h * 4) : null;
    let hdrOk = !!accHdr;
    const W = w * ids.ss,
      n = ids.ss * ids.ss;
    for (let gi = 0; gi < sets.length; gi++) {
      const back = this.onlyLights(sets[gi].lights, true);
      let pic: HTMLCanvasElement;
      this.stepHdr = null;
      try {
        pic = copyCanvas((await this.draw(s, cam, job, base + (share * gi) / sets.length, share / sets.length, samples)) ?? this.canvas);
      } finally {
        back();
      }
      const sh: Float32Array | null = this.stepHdr;
      if (!sh) hdrOk = false;
      const px = pic.getContext("2d")!.getImageData(0, 0, w, h).data;
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          let k = 0;
          for (let j = 0; j < ids.ss; j++)
            for (let i = 0; i < ids.ss; i++) {
              const id = ids.data[(y * ids.ss + j) * W + x * ids.ss + i];
              if ((id ? groupOf[id - 1] : 0) === gi) k++;
            }
          if (!k) continue;
          const o = ((h - 1 - y) * w + x) * 4;
          for (let c = 0; c < 4; c++) acc[o + c] += (px[o + c] * k) / n;
          // the HDR rows go from the bottom, like the IDs
          if (accHdr && sh) for (let c = 0, q = (y * w + x) * 4; c < 4; c++) accHdr[q + c] += (sh[q + c] * k) / n;
        }
    }
    this.stepHdr = hdrOk ? accHdr : null;
    const out = document.createElement("canvas");
    out.width = w;
    out.height = h;
    const g = out.getContext("2d")!;
    const im = g.createImageData(w, h);
    for (let i = 0; i < acc.length; i++) im.data[i] = Math.round(acc[i]);
    g.putImageData(im, 0, 0);
    return out;
  }

  /** Draws the scene with other materials (null: the mesh is left out), into `rt` (or the canvas). */
  private withMaterials(cam: THREE.Camera, matFor: (m: THREE.Mesh) => THREE.Material | null, rt: THREE.WebGLRenderTarget | null = null) {
    const gl = this.gl,
      sc = this.scene;
    const swapped: [THREE.Mesh, THREE.Material | THREE.Material[]][] = [];
    const hidden: THREE.Object3D[] = [];
    sc.traverseVisible((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh && !m.userData.fog) {
        const nm = m.userData.catcher || m.userData.castOnly ? null : matFor(m);
        if (nm) swapped.push([m, m.material]), (m.material = nm);
        else hidden.push(m);
      } else if ((o as THREE.Points).isPoints || (o as THREE.Line).isLine || m.userData.fog) hidden.push(o);
    });
    hidden.forEach((o) => (o.visible = false));
    const bg = sc.background,
      fog = sc.fog,
      tone = gl.toneMapping;
    sc.background = null;
    sc.fog = null;
    gl.toneMapping = THREE.NoToneMapping;
    const shown = this.build.hideVolumes();
    try {
      gl.setRenderTarget(rt);
      gl.setClearColor(0x000000, 0);
      gl.clear();
      gl.render(sc, cam);
      gl.setRenderTarget(null);
    } finally {
      for (const [m, mat] of swapped) m.material = mat;
      hidden.forEach((o) => (o.visible = true));
      sc.background = bg;
      sc.fog = fog;
      gl.toneMapping = tone;
      shown();
    }
  }

  /** Depth in metres per pixel (bottom row first), FAR where nothing is. */
  private floatDepth(cam: THREE.Camera): Float32Array {
    const { w, h } = this.s.render;
    const rt = new THREE.WebGLRenderTarget(w, h, { type: THREE.FloatType, depthBuffer: true });
    const mat = depthMaterial(true);
    try {
      this.withMaterials(cam, () => mat, rt);
      const px = new Float32Array(w * h * 4);
      this.gl.readRenderTargetPixels(rt, 0, 0, w, h, px);
      const d = new Float32Array(w * h);
      for (let i = 0; i < w * h; i++) d[i] = px[i * 4 + 3] > 0.5 ? px[i * 4] : FAR;
      return d;
    } finally {
      rt.dispose();
      mat.dispose();
    }
  }

  /** Which object each pixel shows, at twice the size (so masks get soft edges). */
  private idPass(cam: THREE.Camera): NonNullable<CompInputs["ids"]> {
    const { w, h } = this.s.render;
    const ss = w * h > 2.2e6 ? 1 : 2;
    const W = w * ss,
      H = h * ss;
    const objs: string[] = [];
    const index = new Map<string, number>();
    const mats = new Map<number, THREE.ShaderMaterial>();
    const ownerOf = (o: THREE.Object3D | null) => this.ownerOf(o);
    const rt = new THREE.WebGLRenderTarget(W, H, { type: THREE.UnsignedByteType, depthBuffer: true, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    try {
      this.withMaterials(
        cam,
        (m) => {
          const id = ownerOf(m);
          if (!id) return null;
          let k = index.get(id);
          if (k === undefined) objs.push(id), index.set(id, (k = objs.length));
          let mat = mats.get(k);
          if (!mat) {
            mat = depthMaterial(false);
            (mat.uniforms.uId.value as THREE.Vector3).set((k & 255) / 255, ((k >> 8) & 255) / 255, 0);
            mats.set(k, mat);
          }
          return mat;
        },
        rt,
      );
      const px = new Uint8Array(W * H * 4);
      this.gl.readRenderTargetPixels(rt, 0, 0, W, H, px);
      const data = new Uint16Array(W * H);
      for (let i = 0; i < W * H; i++) data[i] = px[i * 4 + 3] > 127 ? px[i * 4] + (px[i * 4 + 1] << 8) : 0;
      return { data, ss, objs };
    } finally {
      rt.dispose();
      for (const m of mats.values()) m.dispose();
    }
  }

  /**
   * Smoke and fire over a path traced picture (in the canvas): the solid things' depth first (so what stands in
   * front of the smoke hides it), then the volumes mixed over.
   */
  smokeOver(cam: THREE.Camera) {
    smokeOver(this.gl, this.scene, cam, this.build.smokeVolumes(), () => this.build.hideVolumes());
  }

  /** Whether a shadow catcher is in the picture. */
  private catchers(): boolean {
    for (const it of this.build.items.values()) if (it.mesh?.userData.catcher && it.mesh.visible) return true;
    return false;
  }

  /**
   * The shadows on the shadow catchers alone (the fast renderer's, also under a path traced picture, which cannot
   * catch them): everything else only hides what is behind it.
   */
  shadowPass(cam: THREE.Camera): HTMLCanvasElement {
    const gl = this.gl,
      sc = this.scene;
    const none = new THREE.MeshBasicMaterial({ colorWrite: false });
    const swapped: [THREE.Mesh, THREE.Material | THREE.Material[]][] = [];
    const hidden: THREE.Object3D[] = [];
    sc.traverseVisible((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh && !m.userData.catcher && !m.userData.fog && !m.userData.castOnly) swapped.push([m, m.material]);
      else if (!m.isMesh && (o as THREE.Points).material) hidden.push(o);
    });
    for (const [m] of swapped) m.material = none;
    hidden.forEach((o) => (o.visible = false));
    const bg = sc.background,
      fog = sc.fog;
    sc.background = null;
    sc.fog = null;
    const shown = this.build.hideVolumes();
    try {
      gl.setRenderTarget(null);
      gl.setClearColor(0x000000, 0);
      gl.clear();
      gl.render(sc, cam);
    } finally {
      for (const [m, mat] of swapped) m.material = mat;
      hidden.forEach((o) => (o.visible = true));
      sc.background = bg;
      sc.fog = fog;
      shown();
      none.dispose();
    }
    const out = document.createElement("canvas");
    out.width = this.canvas.width;
    out.height = this.canvas.height;
    out.getContext("2d")!.drawImage(this.canvas, 0, 0);
    return out;
  }

  /** One picture of the scene as placed (in the WebGL canvas, or the returned one when it had to be put together). */
  private async draw(s: Scene3, camera: THREE.PerspectiveCamera | THREE.OrthographicCamera, job: Job, base: number, share: number, samples: number): Promise<HTMLCanvasElement | null> {
    const r = s.render;
    const c = byId(s, s.cam)?.cam;
    let cam: THREE.Camera = camera;
    if (r.engine === "raster") {
      const dof = !!r.dof && !!c && !c.ortho && c.fstop > 0 && camera instanceof THREE.PerspectiveCamera;
      const extras = fxOn(r.fx);
      if (dof || extras) {
        const comp = new EffectComposer(this.gl);
        comp.setPixelRatio(1);
        comp.setSize(r.w, r.h);
        const passes = extras ? fxPasses(this.gl, this.scene, camera, s, this.build, r.w, r.h) : [new RenderPass(this.scene, camera)];
        passes.forEach((p) => comp.addPass(p));
        const bokeh = dof ? new BokehPass(this.scene, camera, { focus: c!.focus, aperture: apertureFor(c!.fov, c!.fstop, c!.focus), maxblur: 0.03 }) : null;
        if (bokeh) comp.addPass(bokeh);
        // the linear light with the effects, before the output pass tone maps it
        const cap = this.wantHdr ? new CapturePass() : null;
        if (cap) comp.addPass(cap);
        comp.addPass(new OutputPass());
        // smoke goes over afterwards (with its shadows on what is under it)
        const back = this.build.hideSmoke();
        try {
          comp.render();
        } finally {
          back();
        }
        this.stepHdr = cap?.px ?? null;
        bokeh?.dispose();
        passes.forEach((p) => p.dispose());
        comp.dispose();
      } else {
        const back = this.build.hideSmoke();
        try {
          this.gl.render(this.scene, camera);
          if (this.wantHdr) this.stepHdr = this.floatPicture(camera);
        } finally {
          back();
        }
      }
      // the smoke over the solid picture: the shadows it casts on the surfaces, then the smoke itself
      const fold = this.stepHdr && this.build.smokeVolumes().length ? new HdrFold(this.stepHdr, this.canvas) : null;
      this.smokeOver(camera);
      fold?.over(this.canvas);
      return null;
    }
    // shadow catchers: their shadows from the fast renderer go under the traced picture
    const catchers: THREE.Object3D[] = [];
    for (const it of this.build.items.values()) if (it.mesh?.userData.catcher && it.mesh.visible) catchers.push(it.mesh);
    const shadows = catchers.length ? this.shadowPass(camera) : null;
    if (c && !c.ortho && c.fstop > 0 && camera instanceof THREE.PerspectiveCamera) {
      // depth of field: a physical camera in the same place
      const pc = new PhysicalCamera(camera.fov, camera.aspect, camera.near, camera.far);
      pc.fStop = c.fstop;
      pc.focusDistance = c.focus;
      pc.apertureBlades = 6;
      camera.matrixWorld.decompose(pc.position, pc.quaternion, pc.scale);
      pc.updateMatrixWorld();
      cam = pc;
    }
    if (!this.pt) {
      this.pt = new WebGLPathTracer(this.gl);
      this.pt.renderDelay = 0;
      this.pt.fadeDuration = 0;
      this.pt.minSamples = 1;
      this.pt.rasterizeScene = false;
      this.pt.tiles.set(2, 2);
    }
    this.bakeNodeMaterials(s);
    const pt = this.pt;
    pt.bounces = r.bounces;
    pt.transmissiveBounces = Math.max(4, r.bounces);
    catchers.forEach((o) => (o.visible = false));
    // smoke: traced as blocks of fog, or (by default) left out and drawn over the picture
    const traced = r.smokePT === "traced" ? this.build.smokeVolumes() : [];
    const smoke = this.build.hideSmoke();
    const unproxy = traced.length ? smokeProxies(this.scene, traced) : null;
    const unsss = sssForTracing(this.scene);
    try {
      pt.setScene(this.scene, cam);
    } finally {
      catchers.forEach((o) => (o.visible = true));
      smoke();
      unproxy?.();
      unsss();
    }
    pt.reset();
    if (r.adaptive) {
      // adaptive: each tile until its noise is low enough (at least the minimum, at most the samples)
      this.spent = await adaptiveTrace(
        pt,
        { min: Math.min(samples, Math.max(1, Math.round(r.minSamples ?? Math.max(8, samples / 16)))), max: samples, threshold: r.adaptive },
        () => job.cancel,
        (f, text) => job.progress?.(base + share * f, text),
      );
    } else {
      this.spent = undefined;
      let last = performance.now();
      while (pt.samples < samples) {
        if (job.cancel) throw new Error("cancelled");
        pt.renderSample();
        if (performance.now() - last > 120) {
          last = performance.now();
          job.progress?.(base + share * Math.min(1, pt.samples / samples), `${Math.floor(pt.samples)} / ${samples}`);
          await tick();
        }
      }
    }
    // an animation's frame: with the frames before it where they saw the same surfaces (more samples, the same noise)
    const T = this.temporal;
    this.temporal = null;
    const acc = T ? this.accumulate(T.sc, T.f, T.k, camera) : null;
    const accTex = acc ? new THREE.DataTexture(acc as Float32Array<ArrayBuffer>, pt.target.width, pt.target.height, THREE.RGBAFormat, THREE.FloatType) : null;
    if (accTex) accTex.needsUpdate = true;
    const src = accTex ?? pt.target.texture;
    // the AI denoiser (OIDN) when it is asked for and its weights are there; else the smoothing (some, if the AI was asked for)
    const ai = r.denoiser === "ai" ? await sharedDenoiser() : null;
    const aiHdr = ai ? await this.aiDenoised(ai, camera, job, base + share, acc) : null;
    const dn = aiHdr ? 0 : r.denoiser === "ai" ? 0.5 : (r.denoise ?? 0);
    if (aiHdr) {
      if (this.wantHdr) this.stepHdr = aiHdr;
      this.showHdr(aiHdr);
    } else if (this.wantHdr) this.stepHdr = dn > 0 ? this.denoisedHdr(dn, src) : (acc?.slice() ?? readTarget(this.gl, pt.target));
    if (acc && !aiHdr && !(dn > 0)) this.showHdr(acc);
    if (dn > 0) {
      // the noise smoothed away (edges kept), then tone mapped as the path tracer's own output would be
      const mat = (this.denoise ??= new FullScreenQuad(new DenoiseMaterial())).material as DenoiseMaterial;
      mat.uniforms.map.value = src;
      mat.uniforms.sigma.value = 1.5 + 4 * dn;
      mat.uniforms.kSigma.value = 1;
      mat.uniforms.threshold.value = 0.02 + 0.12 * dn;
      this.gl.setRenderTarget(null);
      this.gl.setClearColor(0x000000, 0);
      this.gl.clear();
      this.denoise.render(this.gl);
    }
    accTex?.dispose();
    if (!traced.length) {
      const fold = this.stepHdr && this.build.smokeVolumes().length ? new HdrFold(this.stepHdr, this.canvas) : null;
      this.smokeOver(camera);
      fold?.over(this.canvas);
    }
    if (!shadows) return null;
    const fold = this.stepHdr ? new HdrFold(this.stepHdr, this.canvas) : null;
    const out = document.createElement("canvas");
    out.width = this.canvas.width;
    out.height = this.canvas.height;
    const g = out.getContext("2d")!;
    // the background the traced picture would have had (it was made see-through for the shadows)
    if (!r.transparent && !s.plate?.inRender) {
      g.fillStyle = s.world.color;
      g.fillRect(0, 0, out.width, out.height);
    }
    g.drawImage(shadows, 0, 0);
    g.drawImage(this.canvas, 0, 0);
    fold?.over(out);
    return out;
  }

  /** The scene drawn into a float picture: linear light, before tone mapping (rows from the bottom). */
  private floatPicture(cam: THREE.Camera): Float32Array {
    const { w, h } = this.s.render;
    const rt = new THREE.WebGLRenderTarget(w, h, { type: THREE.FloatType, samples: 4, depthBuffer: true });
    try {
      this.gl.setRenderTarget(rt);
      this.gl.setClearColor(0x000000, 0);
      this.gl.clear();
      this.gl.render(this.scene, cam);
      this.gl.setRenderTarget(null);
      return readTarget(this.gl, rt);
    } finally {
      rt.dispose();
    }
  }

  /** The path traced picture with its noise smoothed, in linear light. */
  /**
   * The traced picture through the AI denoiser, with the albedo and normals of the surfaces seen (its linear light,
   * rows from the bottom; null when it cannot be done here).
   */
  private async aiDenoised(ai: Denoiser, camera: THREE.PerspectiveCamera | THREE.OrthographicCamera, job: Job, at: number, given?: Float32Array | null): Promise<Float32Array | null> {
    const pt = this.pt;
    if (!pt) return null;
    const w = pt.target.width,
      h = pt.target.height;
    if (w !== this.canvas.width || h !== this.canvas.height) return null;
    const hdr = given ? given.slice() : readTarget(this.gl, pt.target);
    const px = (c: HTMLCanvasElement) => c.getContext("2d")!.getImageData(0, 0, w, h).data;
    const alb = px(this.pass("albedo", camera)),
      nrm = px(this.pass("normal", camera));
    const n = w * h;
    const color = new Float32Array(n * 3),
      albedo = new Float32Array(n * 3),
      normal = new Float32Array(n * 3);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const k = y * w + x,
          hk = ((h - 1 - y) * w + x) * 4;
        for (let c = 0; c < 3; c++) color[k * 3 + c] = hdr[hk + c];
        if (alb[k * 4 + 3]) {
          for (let c = 0; c < 3; c++) (albedo[k * 3 + c] = LIN8[alb[k * 4 + c]]), (normal[k * 3 + c] = (nrm[k * 4 + c] / 255) * 2 - 1);
        } else for (let c = 0; c < 3; c++) albedo[k * 3 + c] = Math.min(1, hdr[hk + c]);
      }
    let out: Float32Array;
    try {
      out = await ai.run({ w, h, color, stride: 3, albedo, normal }, { cancel: () => job.cancel, step: (f) => job.progress?.(at, `AI ${Math.round(f * 100)}%`) });
    } catch (e) {
      if (job.cancel) throw e;
      return null;
    }
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const k = (y * w + x) * 3,
          hk = ((h - 1 - y) * w + x) * 4;
        hdr[hk] = out[k];
        hdr[hk + 1] = out[k + 1];
        hdr[hk + 2] = out[k + 2];
      }
    return hdr;
  }

  /**
   * Temporal denoising: the traced light of frame `f` blended with the frames before it, each pixel with what it saw
   * there (moved back along the motion vectors) where that was the same surface (its depth and facing alike); `k`:
   * the most the frames before may count for. Its noisy light (rows from the bottom), kept for the next frame.
   */
  private accumulate(sc: Scene3, f: number, k: number, cam: THREE.PerspectiveCamera | THREE.OrthographicCamera): Float32Array | null {
    const pt = this.pt;
    if (!pt) return null;
    const w = pt.target.width,
      h = pt.target.height;
    if (w !== sc.render.w || h !== sc.render.h) return (this.hist = null);
    const cur = readTarget(this.gl, pt.target);
    const depth = this.floatDepth(cam);
    const nrm = this.pass("normal", cam).getContext("2d")!.getImageData(0, 0, w, h).data;
    const n = new Float32Array(w * h).fill(1);
    const H = this.hist;
    if (H && H.f === f - 1 && H.w === w && H.h === h) {
      const mv = this.motionVectors(sc, f, cam);
      const nk = (x: number, y: number) => ((h - 1 - y) * w + x) * 4;
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const i = y * w + x;
          const d = depth[i];
          // where it was: the backward vector (pixels, y up as the rows are)
          const px = x + mv[i * 4 + 2],
            py = y + mv[i * 4 + 3];
          const x0 = Math.floor(px),
            y0 = Math.floor(py);
          const fx = px - x0,
            fy = py - y0;
          const nc = nk(x, y);
          let sw = 0,
            sn = 0,
            r = 0,
            g = 0,
            b = 0,
            a = 0;
          for (let t = 0; t < 4; t++) {
            const xx = x0 + (t & 1),
              yy = y0 + (t >> 1);
            if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
            const j = yy * w + xx;
            const wt = ((t & 1) ? fx : 1 - fx) * ((t >> 1) ? fy : 1 - fy);
            if (wt <= 1e-4) continue;
            // the same surface: as far off, facing the same way (or both the background)
            const dp = H.depth[j];
            if (d >= FAR || dp >= FAR) {
              if (!(d >= FAR && dp >= FAR)) continue;
            } else {
              if (Math.abs(dp - d) > 0.04 * d + 0.02) continue;
              const np = nk(xx, yy);
              let dot = 0;
              for (let c = 0; c < 3; c++) dot += (nrm[nc + c] / 127.5 - 1) * (H.nrm[np + c] / 127.5 - 1);
              if (dot < 0.8) continue;
            }
            sw += wt;
            sn += wt * H.n[j];
            r += wt * H.hdr[j * 4];
            g += wt * H.hdr[j * 4 + 1];
            b += wt * H.hdr[j * 4 + 2];
            a += wt * H.hdr[j * 4 + 3];
          }
          if (sw < 0.3) continue;
          const had = sn / sw;
          // as an average of the frames it has seen, the older counting less once there are enough
          const q = Math.min(k, had / (had + 1));
          const o = i * 4;
          cur[o] += (r / sw - cur[o]) * q;
          cur[o + 1] += (g / sw - cur[o + 1]) * q;
          cur[o + 2] += (b / sw - cur[o + 2]) * q;
          cur[o + 3] += (a / sw - cur[o + 3]) * q;
          n[i] = Math.min(64, had + 1);
        }
    }
    this.hist = { f, w, h, hdr: cur.slice(), depth, nrm, n };
    return cur;
  }

  /** Linear light (rows from the bottom) on the canvas, tone mapped as the path tracer's own picture is. */
  private showHdr(hdr: Float32Array) {
    const w = this.canvas.width,
      h = this.canvas.height;
    const tex = new THREE.DataTexture(hdr as Float32Array<ArrayBuffer>, w, h, THREE.RGBAFormat, THREE.FloatType);
    tex.needsUpdate = true;
    const q = (this.hdrQuad ??= new FullScreenQuad(
      new THREE.ShaderMaterial({
        blending: THREE.NoBlending,
        transparent: false,
        depthTest: false,
        depthWrite: false,
        uniforms: { map: { value: null }, opacity: { value: 1 } },
        vertexShader: "varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
        fragmentShader: `uniform sampler2D map; uniform float opacity; varying vec2 vUv;
          void main() {
            gl_FragColor = texture2D(map, vUv);
            #include <tonemapping_fragment>
            #include <colorspace_fragment>
            #include <premultiplied_alpha_fragment>
            gl_FragColor.a *= opacity;
          }`,
      }),
    ));
    (q.material as THREE.ShaderMaterial).uniforms.map.value = tex;
    this.gl.setRenderTarget(null);
    this.gl.setClearColor(0x000000, 0);
    this.gl.clear();
    q.render(this.gl);
    tex.dispose();
  }

  private denoisedHdr(dn: number, src?: THREE.Texture): Float32Array | null {
    const pt = this.pt;
    if (!pt) return null;
    const mat = (this.denoise ??= new FullScreenQuad(new DenoiseMaterial())).material as DenoiseMaterial;
    mat.uniforms.map.value = src ?? pt.target.texture;
    mat.uniforms.sigma.value = 1.5 + 4 * dn;
    mat.uniforms.kSigma.value = 1;
    mat.uniforms.threshold.value = 0.02 + 0.12 * dn;
    const rt = new THREE.WebGLRenderTarget(pt.target.width, pt.target.height, { type: THREE.FloatType });
    try {
      this.gl.setRenderTarget(rt);
      this.gl.setClearColor(0x000000, 0);
      this.gl.clear();
      this.denoise.render(this.gl);
      this.gl.setRenderTarget(null);
      return readTarget(this.gl, rt);
    } finally {
      rt.dispose();
    }
  }

  /** A pass: linear depth (near white), view-space normals, ambient occlusion, albedo, emission or mist, as a picture. */
  private pass(p: PassName, cam: THREE.PerspectiveCamera | THREE.OrthographicCamera): HTMLCanvasElement {
    const gl = this.gl;
    if (p === "albedo" || p === "emission" || p === "mist") {
      const made: THREE.Material[] = [];
      let mist: THREE.ShaderMaterial | null = null;
      if (p === "mist") {
        const [near, far] = this.depthRange(cam);
        const m = this.s.render.mist;
        mist = new THREE.ShaderMaterial({ ...depthShader, uniforms: { uNear: { value: m ? m.start : near }, uFar: { value: m ? m.end : far } }, fragmentShader: depthShader.fragmentShader.replace("1.0 - clamp", "clamp") });
      }
      this.withMaterials(cam, (m) => {
        if (mist) return mist;
        const src = (Array.isArray(m.material) ? m.material[0] : m.material) as THREE.MeshPhysicalMaterial;
        let nm: THREE.MeshBasicMaterial;
        if (p === "albedo") nm = new THREE.MeshBasicMaterial({ color: src.color ?? 0xffffff, map: src.map ?? null, side: src.side, transparent: src.transparent, opacity: src.opacity ?? 1, alphaTest: src.alphaTest ?? 0, alphaMap: src.alphaMap ?? null });
        else {
          const e = (src.emissive ?? new THREE.Color(0)).clone().multiplyScalar(src.emissiveIntensity ?? 1);
          nm = new THREE.MeshBasicMaterial({ color: e, map: src.emissiveMap ?? null, side: src.side });
        }
        made.push(nm);
        return nm;
      });
      made.forEach((m) => m.dispose());
      mist?.dispose();
      const out = document.createElement("canvas");
      out.width = this.canvas.width;
      out.height = this.canvas.height;
      const g = out.getContext("2d")!;
      // mist: white where nothing is (as far as it goes)
      if (p === "mist") (g.fillStyle = "#fff"), g.fillRect(0, 0, out.width, out.height);
      g.drawImage(this.canvas, 0, 0);
      return out;
    }
    const sc = this.scene;
    const bg = sc.background,
      fog = sc.fog,
      tone = gl.toneMapping;
    sc.background = null;
    sc.fog = null;
    gl.toneMapping = THREE.NoToneMapping;
    gl.setRenderTarget(null);
    gl.setClearColor(0x000000, 0);
    const hidden = this.build.hideVolumes();
    try {
      if (p === "ao") {
        const comp = new EffectComposer(gl);
        comp.setPixelRatio(1);
        comp.setSize(this.canvas.width, this.canvas.height);
        const ao = new GTAOPass(sc, cam, this.canvas.width, this.canvas.height);
        ao.output = GTAOPass.OUTPUT.Denoise;
        ao.updateGtaoMaterial({ radius: Math.max(0.05, this.sceneSize() * 0.06) });
        comp.addPass(ao);
        comp.render();
        ao.dispose();
        comp.dispose();
      } else {
        let mat: THREE.Material;
        if (p === "normal") mat = new THREE.MeshNormalMaterial();
        else {
          const [near, far] = this.depthRange(cam);
          mat = new THREE.ShaderMaterial({ ...depthShader, uniforms: { uNear: { value: near }, uFar: { value: far } } });
        }
        sc.overrideMaterial = mat;
        gl.clear();
        gl.render(sc, cam);
        sc.overrideMaterial = null;
        mat.dispose();
      }
    } finally {
      hidden();
      sc.background = bg;
      sc.fog = fog;
      gl.toneMapping = tone;
    }
    const out = document.createElement("canvas");
    out.width = this.canvas.width;
    out.height = this.canvas.height;
    out.getContext("2d")!.drawImage(this.canvas, 0, 0);
    return out;
  }

  /** The nearest and farthest the visible meshes reach from the camera. */
  private depthRange(cam: THREE.Camera): [number, number] {
    let near = Infinity,
      far = 0;
    const box = new THREE.Box3();
    const v = new THREE.Vector3();
    cam.updateMatrixWorld();
    this.scene.traverseVisible((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh || !m.geometry || (m.material as THREE.Material).visible === false) return;
      box.setFromObject(m);
      if (box.isEmpty()) return;
      for (let i = 0; i < 8; i++) {
        v.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).applyMatrix4(cam.matrixWorldInverse);
        const z = -v.z;
        if (z > 0) (near = Math.min(near, z)), (far = Math.max(far, z));
      }
    });
    if (!isFinite(near) || far <= near) return [0.1, 100];
    return [near, far];
  }

  private sceneSize(): number {
    const box = new THREE.Box3();
    this.scene.traverseVisible((o) => (o as THREE.Mesh).isMesh && box.expandByObject(o));
    return box.isEmpty() ? 1 : box.getSize(new THREE.Vector3()).length();
  }

  /** Swaps node materials for baked textures (baked again only when the graph or the mesh changed). */
  private bakeNodeMaterials(s: Scene3) {
    const size = s.render.nodeTex ?? 1024;
    // the scene's light, for Shader → RGB nodes (the world as an even light all round)
    let lights: BakeLights | null = null;
    const lightsNow = () => (lights ??= sceneLights(this.scene, new THREE.Color(s.world.color).multiplyScalar(s.world.strength * Math.PI)));
    for (const [id, it] of this.build.items) {
      const live = it.real;
      const st = (live?.userData as { nv?: NodeState } | undefined)?.nv;
      if (!it.mesh || !live || !st) continue;
      const o = byId(s, id);
      const key = `${st.key}|${JSON.stringify(o?.mat?.nodes)}|${it.geomKey}|${size}|${st.comp.shade ? lightsKey(lightsNow()) + it.mesh.matrixWorld.elements.join(",") : ""}`;
      let b = this.baked.get(id);
      if (!b || b.key !== key) {
        if (b) disposeBaked(b);
        const nb = bakeNodes(this.gl, it.mesh, live, size, st.comp.shade ? lightsNow() : null);
        if (!nb) continue;
        nb.key = key;
        this.baked.set(id, nb);
        b = nb;
      }
      it.mesh.material = b.mat;
    }
  }

  dispose() {
    for (const b of this.baked.values()) disposeBaked(b);
    this.probes.dispose(this.scene);
    this.denoise?.dispose();
    this.hdrQuad?.dispose();
    // WebGLPathTracer.dispose() in 0.0.23 touches a field it no longer has; losing the context frees its GPU memory
    try {
      this.pt?.dispose();
    } catch {}
    this.gl.dispose();
    this.gl.forceContextLoss();
  }
}

/** A render target's pixels as floats (half floats turned into floats). */
function readTarget(gl: THREE.WebGLRenderer, rt: THREE.WebGLRenderTarget): Float32Array {
  const w = rt.width,
    h = rt.height;
  if (rt.texture.type === THREE.HalfFloatType) {
    const half = new Uint16Array(w * h * 4);
    gl.readRenderTargetPixels(rt, 0, 0, w, h, half);
    return Float32Array.from(half, (x) => THREE.DataUtils.fromHalfFloat(x));
  }
  const px = new Float32Array(w * h * 4);
  gl.readRenderTargetPixels(rt, 0, 0, w, h, px);
  return px;
}

/** Keeps the linear light (HDR) the composer has just before its output pass. */
class CapturePass extends Pass {
  px: Float32Array | null = null;
  constructor() {
    super();
    this.needsSwap = false;
  }
  render(gl: THREE.WebGLRenderer, _write: THREE.WebGLRenderTarget, read: THREE.WebGLRenderTarget) {
    this.px = readTarget(gl, read);
  }
}

const LIN8 = Float32Array.from({ length: 256 }, (_, i) => {
  const v = i / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
});

/**
 * Carries what is drawn over a picture into its HDR (rows from the bottom): where a pixel changed, its light is scaled
 * by how much the shown colour changed (in linear light), or set to the new colour where there was none; the alpha
 * becomes the new one. Outlines go dark, smoke veils the highlights in proportion, holdouts cut out.
 */
export class HdrFold {
  private before: Uint8ClampedArray;
  constructor(
    public hdr: Float32Array,
    pic: HTMLCanvasElement,
  ) {
    this.before = pixelsOf(pic);
  }
  over(pic: HTMLCanvasElement) {
    const after = pixelsOf(pic);
    foldPixels(this.hdr, this.before, after, pic.width, pic.height);
    this.before = after;
  }
  /** The HDR bent like the picture was (and the picture it now goes with). */
  bent(fn: (d: Float32Array) => Float32Array, pic: HTMLCanvasElement) {
    this.hdr = fn(this.hdr);
    this.before = pixelsOf(pic);
  }
}

function pixelsOf(c: HTMLCanvasElement): Uint8ClampedArray {
  const g = c.getContext("2d");
  return (g ?? copyCanvas(c).getContext("2d")!).getImageData(0, 0, c.width, c.height).data;
}

export function foldPixels(hdr: Float32Array, before: ArrayLike<number>, after: ArrayLike<number>, w: number, h: number) {
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const c = (y * w + x) * 4;
      if (before[c] === after[c] && before[c + 1] === after[c + 1] && before[c + 2] === after[c + 2] && before[c + 3] === after[c + 3]) continue;
      const k = ((h - 1 - y) * w + x) * 4;
      const a0 = before[c + 3] / 255,
        a1 = after[c + 3] / 255;
      for (let i = 0; i < 3; i++) {
        const b = LIN8[before[c + i]] * a0,
          a = LIN8[after[c + i]] * a1;
        hdr[k + i] = b > 0.002 ? hdr[k + i] * (a / b) : a;
      }
      hdr[k + 3] = a1;
    }
}

function copyCanvas(c: HTMLCanvasElement): HTMLCanvasElement {
  const out = document.createElement("canvas");
  out.width = c.width;
  out.height = c.height;
  out.getContext("2d")!.drawImage(c, 0, 0);
  return out;
}

const DEPTH_VERT = `varying float vZ;
  #include <common>
  #include <skinning_pars_vertex>
  void main() {
    #include <begin_vertex>
    #include <skinning_vertex>
    vec4 mv = vec4(transformed, 1.0);
    #ifdef USE_INSTANCING
      mv = instanceMatrix * mv;
    #endif
    mv = modelViewMatrix * mv;
    vZ = -mv.z;
    gl_Position = projectionMatrix * mv;
  }`;
/** Depth as grey: near white, far black (between the nearest and farthest the meshes reach). */
const depthShader = {
  vertexShader: DEPTH_VERT,
  fragmentShader: `uniform float uNear; uniform float uFar; varying float vZ;
    void main() { float d = 1.0 - clamp((vZ - uNear) / max(1e-6, uFar - uNear), 0.0, 1.0); gl_FragColor = vec4(vec3(d), 1.0); }`,
};
/** Depth in metres (in red, for a float picture), or a flat colour (an object's index, for the ID pass). */
function depthMaterial(metres: boolean): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { uId: { value: new THREE.Vector3() } },
    vertexShader: DEPTH_VERT,
    fragmentShader: metres ? `varying float vZ; void main() { gl_FragColor = vec4(vZ, 0.0, 0.0, 1.0); }` : `uniform vec3 uId; varying float vZ; void main() { gl_FragColor = vec4(uId, 1.0); }`,
    toneMapped: false,
  });
}

/**
 * Renders the compositor's inputs at a small size (the longer side at most `maxW`), quickly: the panel's preview.
 * The picture is the compositor's input, not its result.
 */
export async function renderCompPreview(s: Scene3, maxW: number, job: Job): Promise<CompInputs> {
  if (hasBodies(s)) await physicsReady();
  const sc = cloneScene(s);
  const r = sc.render;
  const k = Math.min(1, maxW / Math.max(r.w, r.h));
  r.w = Math.max(16, Math.round(r.w * k));
  r.h = Math.max(16, Math.round(r.h * k));
  r.samples = Math.min(r.samples, 32);
  r.mblur = false;
  r.passes = {};
  // AOV passes only as the graph asks for them (compInputs draws those)
  r.aovs = [];
  const comp = sc.comp;
  sc.comp = undefined;
  const R = new Renderer(sc);
  R.forceHdr = !!comp?.linear;
  try {
    const out = await R.frame(sc, sc.frame, job, 0, 1);
    sc.comp = comp;
    if (!comp) return { w: r.w, h: r.h, frame: sc.frame, image: out.image };
    const inputs = await R.compInputs(sc, out.image, R.cameraOf(sc), compNeeds(comp.graph), sc.frame, {}, job);
    keepInputs(inputs);
    return inputs;
  } finally {
    R.dispose();
  }
}

/** Renders the current frame. */
export async function renderStill(s: Scene3, job: Job): Promise<Rendered> {
  if (hasBodies(s)) await physicsReady();
  const r = new Layered(s);
  try {
    job.progress?.(0, "");
    const out = await r.frame(s.frame, job, 0, 1);
    job.progress?.(1, "");
    return out;
  } finally {
    r.dispose();
  }
}

/** Frames f0…f1 one after another, as an animation renders them (each frame takes from the one before it). */
export async function renderFrames(s: Scene3, f0: number, f1: number, job: Job): Promise<Rendered[]> {
  if (hasBodies(s)) await physicsReady();
  const r = new Layered(s);
  const out: Rendered[] = [];
  try {
    for (let f = f0; f <= f1; f++) out.push(await r.frame(f, job, (f - f0) / (f1 - f0 + 1), 1 / (f1 - f0 + 1)));
    return out;
  } finally {
    r.dispose();
  }
}

async function pngBytes(c: HTMLCanvasElement): Promise<Uint8Array> {
  const b = await new Promise<Blob | null>((res) => c.toBlob(res, "image/png"));
  if (!b) throw new Error("PNG");
  return new Uint8Array(await b.arrayBuffer());
}

/** Writes a rendered frame's files: `<pre>f_<num>.png`, its passes as `<pre><pass>_<num>.png`, the EXR; then its layers with `L_<layer>_`. */
async function writeFrame(dir: string, pre: string, num: string, out: Rendered): Promise<string> {
  const p = `${dir}\\${pre}f_${num}.png`;
  for (const [name, c] of Object.entries(out.passes)) if (c) await api.writeBinary(`${dir}\\${pre}${name}_${num}.png`, await pngBytes(c));
  if (out.exr) await api.writeBinary(`${dir}\\${pre}f_${num}.exr`, out.exr);
  for (const [name, L] of Object.entries(out.layers ?? {})) await writeFrame(dir, `L_${name}_`, num, L);
  // the picture last: a frame whose picture is there is whole (a resumed render starts after it)
  await api.writeBinary(p, await pngBytes(out.image));
  return p;
}

/**
 * Renders frames start…end into `dir` as f_00001.png… (passes as depth_00001.png…, render layers as
 * L_<layer>_f_00001.png…) and joins them into `video` (WebM) when given. Returns the frame files.
 */
export async function renderAnimation(
  s: Scene3,
  dir: string,
  video: string | null,
  job: Job,
  /** resume: the frames whose picture is in the folder already are left as they are; `done`: frames finished so far */
  opt: { resume?: boolean; done?: (n: number) => void } = {},
): Promise<string[]> {
  if (hasBodies(s)) await physicsReady();
  const n = s.end - s.start + 1;
  const names = Array.from({ length: n }, (_, i) => `${dir}\f_${String(i + 1).padStart(5, "0")}.png`);
  const have = opt.resume ? await api.filesExist(names).catch(() => names.map(() => false)) : names.map(() => false);
  const files: string[] = [];
  let done = have.filter(Boolean).length;
  opt.done?.(done);
  const r = new Layered(s);
  try {
    for (let f = s.start, i = 0; f <= s.end; f++, i++) {
      if (job.cancel) throw new Error("cancelled");
      if (have[i]) {
        files.push(names[i]);
        continue;
      }
      job.progress?.(i / n, `${i + 1} / ${n}`);
      const out = await r.frame(f, job, i / n, 1 / n);
      job.frame?.(out.image, f);
      const num = String(i + 1).padStart(5, "0");
      files.push(await writeFrame(dir, "", num, out));
      opt.done?.(++done);
      await tick();
    }
  } finally {
    r.dispose();
  }
  if (video) {
    job.progress?.(1, "WebM…");
    await api.encodeSequence(`${dir}\\f_%05d.png`, s.fps, s.render.transparent, video);
  }
  return files;
}

export { pngBytes };

/** The AOV pass names the render makes: the render's list and the AOV outputs of the node materials, each once. */
export function aovNames(s: Scene3): string[] {
  const set = new Set((s.render.aovs ?? []).map((x) => x.trim()).filter(Boolean));
  for (const o of s.objs) if (o.mat?.useNodes && o.render) for (const k of graphAovs(o.mat.nodes)) set.add(k);
  return [...set];
}

/** Every AOV name the scene's materials have a value for (and the render's own list). */
export function sceneAovNames(s: Scene3): string[] {
  const set = new Set(aovNames(s));
  for (const o of s.objs) {
    for (const k of Object.keys(o.mat?.aov ?? {})) set.add(k);
    if (o.mat?.useNodes) for (const k of graphAovs(o.mat.nodes)) set.add(k);
  }
  return [...set];
}

/** The AOV passes as EXR channels (<name>.R/G/B, linear). */
/** The motion vectors' material: where the surface is drawn now, and where it was and will be (clip space). */
function motionMaterial(prevVP: THREE.Matrix4, nextVP: THREE.Matrix4, w: number, h: number): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uPrevVP: { value: prevVP },
      uNextVP: { value: nextVP },
      uPrevM: { value: new THREE.Matrix4() },
      uNextM: { value: new THREE.Matrix4() },
      uBent: { value: 0 },
      uSize: { value: new THREE.Vector2(w, h) },
    },
    vertexShader: `
      attribute vec3 nvPrev;
      attribute vec3 nvNext;
      uniform mat4 uPrevVP, uNextVP, uPrevM, uNextM;
      uniform float uBent;
      varying vec4 vC, vP, vN;
      void main() {
        vec4 lp = vec4(position, 1.0);
        #ifdef USE_INSTANCING
          lp = instanceMatrix * lp;
        #endif
        vec4 wp = modelMatrix * lp;
        gl_Position = projectionMatrix * viewMatrix * wp;
        vC = gl_Position;
        vP = uPrevVP * (uBent > 0.5 ? vec4(nvPrev, 1.0) : uPrevM * wp);
        vN = uNextVP * (uBent > 0.5 ? vec4(nvNext, 1.0) : uNextM * wp);
      }`,
    fragmentShader: `
      uniform vec2 uSize;
      varying vec4 vC, vP, vN;
      void main() {
        vec2 c = vC.xy / vC.w;
        vec2 half_ = uSize * 0.5;
        gl_FragColor = vec4((vN.xy / vN.w - c) * half_, (vP.xy / vP.w - c) * half_);
      }`,
    side: THREE.DoubleSide,
  });
}

/**
 * A bent mesh's points at the frames either side, in the world, as attributes of its drawn geometry (whose corners
 * follow its faces in order); false when the mesh then has other points or faces than now.
 */
function bentPoints(geo: THREE.BufferGeometry, sc: Scene3, o: Obj3, sp: Scene3, op: Obj3, sn: Scene3, on: Obj3): boolean {
  const m0 = evalMesh(sc, o),
    m1 = evalMesh(sp, op),
    m2 = evalMesh(sn, on);
  if (!m0 || !m1 || !m2 || m1.v.length !== m0.v.length || m2.v.length !== m0.v.length || m1.f.length !== m0.f.length || m2.f.length !== m0.f.length) return false;
  let corners = 0;
  for (let i = 0; i < m0.f.length; i++) {
    const f = m0.f[i];
    if (m1.f[i].length !== f.length || m2.f[i].length !== f.length || m1.f[i][0] !== f[0]) return false;
    corners += Math.max(0, f.length - 2) * 3;
  }
  if (corners !== geo.attributes.position.count) return false;
  const put = (m: MeshData, W: THREE.Matrix4) => {
    const e = W.elements;
    const out = new Float32Array(corners * 3);
    let t = 0;
    for (const f of m0.f)
      for (let k = 1; k + 1 < f.length; k++)
        for (const c of [0, k, k + 1]) {
          const vi = f[c] * 3;
          const x = m.v[vi],
            y = m.v[vi + 1],
            z = m.v[vi + 2];
          out[t++] = e[0] * x + e[4] * y + e[8] * z + e[12];
          out[t++] = e[1] * x + e[5] * y + e[9] * z + e[13];
          out[t++] = e[2] * x + e[6] * y + e[10] * z + e[14];
        }
    return out;
  };
  geo.setAttribute("nvPrev", new THREE.BufferAttribute(put(m1, objWorld(sp, op)), 3));
  geo.setAttribute("nvNext", new THREE.BufferAttribute(put(m2, objWorld(sn, on)), 3));
  return true;
}

const lin8 = (v: number) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));

/** A canvas's pixels as channels (rows from the top): linear colour, or the raw values (`raw`: 0…1, or `nrm`: -1…1). */
function canvasChannels(c: HTMLCanvasElement, names: string[], how: "lin" | "raw" | "nrm"): ExrChannel[] {
  const w = c.width,
    h = c.height;
  const px = c.getContext("2d")!.getImageData(0, 0, w, h).data;
  return names.map((name, ci) => {
    const d = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) {
      const v = px[i * 4 + ci] / 255;
      d[i] = how === "lin" ? lin8(v) : how === "nrm" ? (px[i * 4 + 3] ? v * 2 - 1 : 0) : v;
    }
    return { name, data: d };
  });
}

/**
 * The passes as layers of the EXR of everything: depth.Z (metres), normal.X/Y/Z, ao.Y, albedo and emission (linear
 * RGB), mist.Y, each light group's light (lg_<group>), the motion vectors (forward, backward).
 */
function passChannels(passes: Rendered["passes"], floats: ExrChannel[]): ExrChannel[] {
  const out: ExrChannel[] = [...floats];
  const has = (pre: string) => floats.some((c) => c.name.startsWith(pre));
  if (passes.depth && !has("depth.")) out.push(...canvasChannels(passes.depth, ["depth.Z"], "raw"));
  if (passes.normal) out.push(...canvasChannels(passes.normal, ["normal.X", "normal.Y", "normal.Z"], "nrm"));
  if (passes.ao) out.push(...canvasChannels(passes.ao, ["ao.Y"], "raw"));
  if (passes.albedo) out.push(...canvasChannels(passes.albedo, ["albedo.R", "albedo.G", "albedo.B"], "lin"));
  if (passes.emission) out.push(...canvasChannels(passes.emission, ["emission.R", "emission.G", "emission.B"], "lin"));
  if (passes.mist) out.push(...canvasChannels(passes.mist, ["mist.Y"], "raw"));
  for (const [k, c] of Object.entries(passes)) if (k.startsWith("lg_") && c && !has(`${k}.`)) out.push(...canvasChannels(c, ["R", "G", "B"].map((x) => `${k}.${x}`), "lin"));
  return out;
}

/** A render layer in the EXR of everything: its picture (<layer>.R/G/B/A), its passes under its name. */
function layerChannels(name: string, L: Rendered): ExrChannel[] {
  const out: ExrChannel[] = [];
  const w = L.image.width,
    h = L.image.height;
  if (L.hdr && L.hdr.length >= w * h * 4) {
    "RGBA".split("").forEach((c, ci) => {
      const d = new Float32Array(w * h);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) d[y * w + x] = L.hdr![((h - 1 - y) * w + x) * 4 + ci];
      out.push({ name: `${name}.${c}`, data: d });
    });
  } else {
    const [R, G, B, A] = canvasChannels(L.image, ["R", "G", "B", "A"], "lin");
    const a = canvasChannels(L.image, ["A"], "raw")[0].data;
    // (premultiplied, as EXR keeps it)
    for (let i = 0; i < w * h; i++) (R.data[i] *= a[i]), (G.data[i] *= a[i]), (B.data[i] *= a[i]), (A.data[i] = a[i]);
    out.push(...[R, G, B, A].map((c) => ({ name: `${name}.${c.name}`, data: c.data })));
  }
  for (const c of [...aovChannels(L.passes), ...passChannels(L.passes, L.floats ?? [])]) out.push({ name: `${name}.${c.name}`, data: c.data });
  return out;
}

function aovChannels(passes: Rendered["passes"]): ExrChannel[] {
  const out: ExrChannel[] = [];
  for (const [k, c] of Object.entries(passes)) {
    if (!k.startsWith("aov_") || !c) continue;
    const w = c.width,
      h = c.height;
    const px = c.getContext("2d")!.getImageData(0, 0, w, h).data;
    "RGB".split("").forEach((ch, ci) => {
      const d = new Float32Array(w * h);
      for (let i = 0; i < w * h; i++) {
        const v = px[i * 4 + ci] / 255;
        d[i] = v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
      }
      out.push({ name: `${k.slice(4)}.${ch}`, data: d });
    });
  }
  return out;
}
