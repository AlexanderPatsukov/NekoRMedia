// The 3D tab's viewport: the WebGL view of the scene with a floor grid, outlines of the selection, the move / rotate
// / scale handles, the navigation ball in the corner, edit-mode vertices and edges, and (in the rendered view) path
// tracing that refines while nothing moves. It draws only when something changed.
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { TransformControls } from "three/addons/controls/TransformControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { RectAreaLightUniformsLib } from "three/addons/lights/RectAreaLightUniformsLib.js";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { OutlinePass } from "three/addons/postprocessing/OutlinePass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { WebGLPathTracer } from "three-gpu-pathtracer";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import { sharedDenoiser } from "./denoise";
import { sssForTracing } from "./sss";
import { Builder, instLodSig, lodLevel, type BuildOpts, type Shading } from "./build";
import { smokeOver } from "./volume";
import { fxOn, fxPasses, Probes, setFxCamera } from "./fastfx";
import type { Pass } from "three/addons/postprocessing/Pass.js";
import { setStraighten, straightenMap, type Lens } from "./lens";
import { edges, faceCenter, triangulate, type MeshData } from "./mesh";
import type { Scene3 } from "./model";

export type SelMode = "vert" | "edge" | "face";

export const TONE: Record<Scene3["render"]["tone"], THREE.ToneMapping> = {
  agx: THREE.AgXToneMapping,
  aces: THREE.ACESFilmicToneMapping,
  neutral: THREE.NeutralToneMapping,
  none: THREE.NoToneMapping,
};

const SEL = new THREE.Color(0xff9a1f);
const ACTIVE = new THREE.Color(0xffd27a);
const DARK = new THREE.Color(0x101010);
const SEAM = new THREE.Color(0xe5413a);

export class Viewport {
  readonly el: HTMLElement;
  readonly canvas: HTMLCanvasElement;
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  /** handles and the edit cage: drawn on top, never path traced */
  readonly ui = new THREE.Scene();
  readonly build: Builder;
  readonly persp = new THREE.PerspectiveCamera(45, 1, 0.05, 2000);
  readonly orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, -1000, 1000);
  camera: THREE.PerspectiveCamera | THREE.OrthographicCamera = this.persp;
  readonly controls: OrbitControls;
  readonly gizmo: TransformControls;
  readonly pivot = new THREE.Object3D();
  private composer: EffectComposer;
  private outline: OutlinePass;
  private renderPass: RenderPass;
  private studio: THREE.Texture;
  private grid = new THREE.Group();
  private navCv: HTMLCanvasElement;
  private frameCv: HTMLCanvasElement;
  private cage = new THREE.Group();
  /** motion paths and onion-skin ghosts (animtools.ts) */
  private animFx = new THREE.Group();
  private pt: WebGLPathTracer | null = null;
  /** the traced view through the AI denoiser: its run of samples (a new one each time they start over), how many, the picture */
  private dn: { run: number; at: number; tex: THREE.DataTexture; px: Float32Array } | null = null;
  private dnRun = 0;
  private dnLast = 0;
  private dnBusy = false;
  private dnQuad: FullScreenQuad | null = null;
  private ptDirty = true;
  private ptTimer = 0;
  private queued = false;
  private sceneData: Scene3 | null = null;
  shading: Shading = "solid";
  /** path tracing in the rendered view */
  pathTrace = true;
  xray = false;
  showGrid = true;
  /** looking through the scene camera */
  camView = false;
  /** while looking through the camera, moving the view moves the camera */
  lockCam = false;
  /** called when the view moved through the camera with the lock on */
  onCamMove: (() => void) | null = null;
  /** called after each draw (the editor's 2D overlays) */
  onDraw: (() => void) | null = null;
  /** the video plate behind the camera view (plate.ts) */
  plateFor: (() => { c: HTMLCanvasElement; key: string; opacity: number; lens: Lens | null } | null) | null = null;
  /** the plate is behind the path traced picture (it is traced see-through then) */
  private ptPlate = false;
  /** the fast render's extras in the Rendered view (fastfx.ts) */
  private fx: Pass[] = [];
  private fxKey = "";
  readonly probes = new Probes();
  private baking = false;
  private plate: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial> | null = null;
  private plateKey = "";
  selected: string[] = [];
  active: string | null = null;
  editing: string | null = null;

  constructor() {
    this.canvas = document.createElement("canvas");
    this.canvas.className = "s3-canvas";
    this.renderer = new THREE.WebGLRenderer({ canvas: this.canvas, antialias: true, preserveDrawingBuffer: false, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(2, devicePixelRatio || 1));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.AgXToneMapping;
    RectAreaLightUniformsLib.init();
    const pm = new THREE.PMREMGenerator(this.renderer);
    this.studio = pm.fromScene(new RoomEnvironment(), 0.04).texture;
    pm.dispose();
    this.build = new Builder(this.scene);

    this.persp.position.set(8, 6, 10);
    this.orthoCam.position.copy(this.persp.position);
    this.persp.layers.enableAll();
    this.orthoCam.layers.enableAll();
    this.controls = new OrbitControls(this.persp, this.canvas);
    this.controls.enableDamping = false;
    this.controls.zoomToCursor = true;
    this.controls.screenSpacePanning = true;
    this.controls.zoomSpeed = 1.2;
    this.setButtons(false);
    this.controls.addEventListener("change", () => {
      if (this.camera === this.orthoCam) this.fitOrtho();
      this.ptCamera();
      if (this.camView && this.lockCam) this.onCamMove?.();
      this.lodCheck();
      this.draw();
    });

    this.gizmo = new TransformControls(this.persp, this.canvas);
    this.gizmo.setSize(0.85);
    this.gizmo.addEventListener("dragging-changed", (e) => {
      this.controls.enabled = !(e as unknown as { value: boolean }).value;
    });
    this.gizmo.addEventListener("change", () => this.draw());
    this.ui.add(this.gizmo.getHelper(), this.pivot);
    // the edit cage is drawn with the scene (so the mesh hides its back), on the overlay layer
    this.scene.add(this.cage);
    this.scene.add(this.animFx);
    this.gizmo.getHelper().visible = false;

    this.makeGrid();
    this.scene.add(this.grid);

    this.composer = new EffectComposer(this.renderer, new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 }));
    this.renderPass = new RenderPass(this.scene, this.camera);
    this.outline = new OutlinePass(new THREE.Vector2(1, 1), this.scene, this.camera);
    this.outline.edgeStrength = 4;
    this.outline.edgeThickness = 1;
    this.outline.edgeGlow = 0;
    this.outline.visibleEdgeColor.copy(SEL);
    this.outline.hiddenEdgeColor.set(0x7a4a10);
    this.composer.addPass(this.renderPass);
    this.composer.addPass(this.outline);
    this.composer.addPass(new OutputPass());

    this.navCv = document.createElement("canvas");
    this.navCv.className = "s3-nav";
    this.frameCv = document.createElement("canvas");
    this.frameCv.className = "s3-frame";
    this.el = document.createElement("div");
    this.el.className = "s3-view";
    this.el.append(this.canvas, this.frameCv, this.navCv);
    new ResizeObserver(() => this.resize()).observe(this.el);
    this.navEvents();
  }

  /** Middle button orbits (Shift pans); with `alt`, the left button orbits too (laptops without a middle button). */
  setButtons(alt: boolean) {
    this.controls.mouseButtons = { LEFT: (alt ? THREE.MOUSE.ROTATE : -1) as THREE.MOUSE, MIDDLE: THREE.MOUSE.ROTATE, RIGHT: -1 as THREE.MOUSE };
  }

  private makeGrid() {
    const mk = (size: number, step: number, color: number, op: number) => {
      const p: number[] = [];
      for (let x = -size; x <= size + 1e-9; x += step) {
        if (Math.abs(x) < 1e-9) continue;
        p.push(x, 0, -size, x, 0, size, -size, 0, x, size, 0, x);
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.Float32BufferAttribute(p, 3));
      const l = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color, transparent: true, opacity: op, depthWrite: false }));
      l.layers.set(1);
      return l;
    };
    const axis = (a: [number, number, number], b: [number, number, number], color: number) => {
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.Float32BufferAttribute([...a, ...b], 3));
      const l = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.9, depthWrite: false }));
      l.layers.set(1);
      return l;
    };
    this.grid.add(mk(50, 1, 0x8a8a8a, 0.22), mk(50, 10, 0xa0a0a0, 0.35), axis([-50, 0, 0], [50, 0, 0], 0xd9534f), axis([0, 0, -50], [0, 0, 50], 0x4a7fd9));
  }

  private resize() {
    const r = this.el.getBoundingClientRect();
    const w = Math.max(1, Math.round(r.width)),
      h = Math.max(1, Math.round(r.height));
    this.renderer.setSize(w, h, false);
    this.composer.setSize(w, h);
    this.composer.setPixelRatio(this.renderer.getPixelRatio());
    this.outline.resolution.set(w, h);
    this.persp.aspect = w / h;
    this.persp.updateProjectionMatrix();
    this.fitOrtho();
    const dpr = devicePixelRatio || 1;
    this.navCv.width = this.navCv.height = Math.round(96 * dpr);
    this.frameCv.width = Math.round(w * dpr);
    this.frameCv.height = Math.round(h * dpr);
    this.ptDirty = true;
    this.draw();
  }

  get size() {
    const r = this.canvas.getBoundingClientRect();
    return { w: r.width, h: r.height, left: r.left, top: r.top };
  }

  /** Orthographic view: same framing as the perspective one at the orbit distance. */
  private fitOrtho() {
    const { w, h } = this.size;
    const dist = this.camera.position.distanceTo(this.controls.target);
    const hh = Math.tan((this.persp.fov * Math.PI) / 360) * dist;
    const a = w / Math.max(1, h);
    Object.assign(this.orthoCam, { left: -hh * a, right: hh * a, top: hh, bottom: -hh });
    this.orthoCam.updateProjectionMatrix();
  }

  setOrtho(on: boolean) {
    const from = this.camera;
    const to = on ? this.orthoCam : this.persp;
    if (from === to) return;
    to.position.copy(from.position);
    to.quaternion.copy(from.quaternion);
    this.camera = to;
    this.controls.object = to;
    this.gizmo.camera = to;
    this.fitOrtho();
    this.controls.update();
    this.ptDirty = true;
    this.draw();
  }
  get ortho() {
    return this.camera === this.orthoCam;
  }

  /** Looks along an axis at the orbit centre (front, right, top… and their opposites). */
  setView(dir: THREE.Vector3, ortho = true) {
    const t = this.controls.target;
    const dist = this.camera.position.distanceTo(t);
    this.camView = false;
    this.camera.position.copy(t).addScaledVector(dir.clone().normalize(), dist);
    this.camera.up.set(0, 1, 0);
    if (Math.abs(dir.y) > 0.99) this.camera.up.set(0, 0, dir.y > 0 ? -1 : 1);
    this.camera.lookAt(t);
    if (ortho) this.setOrtho(true);
    this.controls.update();
    this.camera.up.set(0, 1, 0);
    this.draw();
  }

  /** Centres the view on a box (frame selected / frame all). */
  frame(box: THREE.Box3) {
    if (box.isEmpty()) return;
    const c = box.getCenter(new THREE.Vector3());
    const r = Math.max(0.2, box.getSize(new THREE.Vector3()).length() / 2);
    const dir = this.camera.position.clone().sub(this.controls.target).normalize();
    const dist = r / Math.sin((this.persp.fov * Math.PI) / 360) * 1.15;
    this.controls.target.copy(c);
    this.camera.position.copy(c).addScaledVector(dir, dist);
    this.camView = false;
    this.controls.update();
    this.draw();
  }

  /** Puts the view where the scene camera is (camera view); with `lock`, moving the view moves the camera. */
  enterCamView(cam: THREE.Camera, target: THREE.Vector3) {
    this.setOrtho(false);
    cam.updateMatrixWorld();
    const p = new THREE.Vector3(),
      q = new THREE.Quaternion();
    cam.matrixWorld.decompose(p, q, new THREE.Vector3());
    this.persp.position.copy(p);
    this.persp.quaternion.copy(q);
    if (cam instanceof THREE.PerspectiveCamera) this.persp.fov = cam.fov;
    this.persp.updateProjectionMatrix();
    const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(q);
    const d = Math.max(1, target.clone().sub(p).dot(fwd));
    this.controls.target.copy(p).addScaledVector(fwd, d);
    this.camView = true;
    this.controls.update();
    // OrbitControls re-aims with "up" kept; put the exact turn back
    this.persp.quaternion.copy(q);
    this.draw();
  }

  leaveCamView() {
    if (!this.camView) return;
    this.camView = false;
    this.persp.fov = 45;
    this.persp.updateProjectionMatrix();
    this.draw();
  }

  // ------------------------------------------------------------ drawing

  /** Rebuilds what changed in the scene and draws. */
  sync(s: Scene3, opts: { editing: string | null; shading: Shading; weights?: BuildOpts["weights"]; bones?: BuildOpts["bones"]; checker?: boolean }) {
    this.sceneData = s;
    this.lastOpts = opts;
    this.lodSig = this.lodLevels(s);
    this.editing = opts.editing;
    this.shading = opts.shading;
    const aspect = s.render.w / s.render.h;
    this.build.sync(s, {
      render: false,
      shading: opts.shading,
      editing: opts.editing,
      aspect,
      weights: opts.weights,
      bones: opts.bones,
      checker: opts.checker,
      onLoad: () => ((this.ptDirty = true), this.draw()),
      eye: this.eye(),
      background: true,
      // a heavy mesh worked out in the background has come: drawn now
      onMesh: () => this.sceneData && this.lastOpts && this.sync(this.sceneData, this.lastOpts),
    });
    this.build.applyWorld(s, { transparent: false, shading: opts.shading, studio: this.studio, viewBg: new THREE.Color(0x393b3f), onLoad: () => ((this.ptDirty = true), this.draw()), volume: this.pathTrace });
    // looking through an animated camera: the view goes where the camera is at this frame
    if (this.camView && !this.lockCam) this.followCam();
    this.renderer.toneMapping = opts.shading === "rendered" ? TONE[s.render.tone] : THREE.AgXToneMapping;
    this.renderer.toneMappingExposure = opts.shading === "rendered" ? Math.pow(2, s.render.exposure) : 1;
    const fast = opts.shading === "rendered" && !this.pathTrace;
    this.setupFx(s, fast && fxOn(s.render.fx));
    // probes: photographed again when they moved (a moment later, so the picture is drawn first)
    const probes = fast && s.objs.some((o) => o.probe);
    if (probes && this.probes.stale(s) && !this.baking) {
      this.baking = true;
      setTimeout(() => {
        this.bakeProbes(s, false)
          .catch(() => {})
          .finally(() => {
            this.baking = false;
            this.probes.apply(s, this.build, true);
            this.draw();
          });
      }, 30);
    }
    this.probes.apply(s, this.build, probes);
    this.highlight();
    this.ptDirty = true;
    this.draw();
  }

  private lastOpts: Parameters<Viewport["sync"]>[1] | null = null;
  private lodSig = "";
  private eye(): [number, number, number] {
    const p = this.camera.position;
    return [p.x, p.y, p.z];
  }
  private lodLevels(s: Scene3) {
    const eye = this.eye();
    return s.objs.filter((o) => o.lod?.length).map((o) => lodLevel(s, o, eye)).join(",") + "|" + instLodSig(s, eye);
  }
  /** The view moved: meshes with levels of detail change level when the eye crosses a distance. */
  private lodCheck() {
    const s = this.sceneData;
    if (!s || !this.lastOpts || !s.objs.some((o) => o.lod?.length)) return;
    if (this.lodLevels(s) !== this.lodSig) this.sync(s, this.lastOpts);
  }

  /** Photographs every probe again (the button: after the scene changed around them). */
  async rebakeProbes() {
    if (!this.sceneData) return;
    await this.bakeProbes(this.sceneData, true);
    this.probes.apply(this.sceneData, this.build, this.shading === "rendered" && !this.pathTrace);
    this.draw();
  }

  /** The probes photographed without the grid and the edit cage (they are not in the render). */
  private async bakeProbes(s: Scene3, all: boolean) {
    const keep = [this.grid.visible, this.cage.visible, this.animFx.visible];
    this.grid.visible = this.cage.visible = this.animFx.visible = false;
    try {
      await this.probes.bake(this.renderer, this.scene, s, this.build, all);
    } finally {
      [this.grid.visible, this.cage.visible, this.animFx.visible] = keep;
    }
  }

  /** The composer's passes: the plain scene, or the scene with the fast render's extras, then the outline. */
  private setupFx(s: Scene3, on: boolean) {
    const shiny = on && s.render.fx?.ssr ? s.objs.filter((o) => o.mat && (o.mat.metal > 0.5 || o.mat.rough < 0.35)).map((o) => o.id).join(",") : "";
    const key = on ? JSON.stringify([s.render.fx, shiny, this.build.items.size]) : "";
    if (key === this.fxKey) return;
    this.fxKey = key;
    for (const p of this.fx) this.composer.removePass(p), p.dispose();
    this.fx = [];
    if (this.composer.passes.includes(this.renderPass)) this.composer.removePass(this.renderPass);
    const r = this.renderer.getPixelRatio();
    const { w, h } = this.size;
    const W = Math.max(1, Math.round(w * r)),
      H = Math.max(1, Math.round(h * r));
    const list = on ? fxPasses(this.renderer, this.scene, this.camera, s, this.build, W, H) : [this.renderPass];
    list.forEach((p, i) => this.composer.insertPass(p, i));
    if (on) this.fx = list;
  }

  private highlight() {
    const sel = new Set(this.selected);
    const objs: THREE.Object3D[] = [];
    // an empty showing a collection: its copies, drawn by themselves
    this.build.setPicked(sel);
    for (const id of sel) objs.push(...this.build.instanceOutlines(id));
    for (const it of this.build.items.values()) {
      const on = sel.has(it.id);
      if (it.mesh && on && it.id !== this.editing) objs.push(it.mesh);
      if (it.helper) (it.helper.material as THREE.LineBasicMaterial).color.copy(it.id === this.active && on ? ACTIVE : on ? SEL : DARK);
      // xray: see through the meshes
      for (const m of [it.real, it.solid]) {
        if (!m) continue;
        const want = this.xray && it.mesh ? 0.35 : 1;
        if (this.xray) {
          m.transparent = true;
          m.opacity = want;
          m.depthWrite = false;
        } else if (m.depthWrite === false) {
          m.depthWrite = true;
          m.transparent = false;
          m.opacity = 1;
        }
      }
    }
    this.outline.selectedObjects = objs;
  }

  setSelection(ids: string[], active: string | null) {
    this.selected = ids;
    this.active = active;
    this.highlight();
    this.draw();
  }

  /** Asks for a draw on the next frame. */
  draw() {
    if (this.queued) return;
    this.queued = true;
    requestAnimationFrame(() => {
      this.queued = false;
      this.paint();
    });
  }

  private paint() {
    if (!this.el.isConnected || this.el.offsetParent === null) return;
    const r = this.renderer;
    this.grid.visible = this.showGrid && !this.camView;
    this.placePlate();
    this.renderPass.camera = this.camera;
    this.outline.renderCamera = this.camera;
    setFxCamera(this.fx, this.camera);
    this.build.faceCamera(this.camera, this.renderer.domElement.height);
    const path = this.shading === "rendered" && this.pathTrace;
    if (path) {
      this.pathFrame();
      // the overlays (grid, light and camera outlines) over the traced picture
      // (a colour background would clear the traced picture: three.js clears for it even without autoClear)
      r.autoClear = false;
      const keep = this.camera.layers.mask;
      const bg = this.scene.background;
      const plateOn = !!this.plate?.visible;
      if (this.plate) this.plate.visible = false;
      this.scene.background = null;
      this.camera.layers.set(1);
      r.render(this.scene, this.camera);
      this.camera.layers.mask = keep;
      this.scene.background = bg;
      if (this.plate) this.plate.visible = plateOn;
      r.autoClear = true;
    } else {
      this.composer.render();
    }
    // handles and the edit cage on top
    r.autoClear = false;
    r.clearDepth();
    const tm = r.toneMapping;
    r.toneMapping = THREE.NoToneMapping;
    r.render(this.ui, this.camera);
    r.toneMapping = tm;
    r.autoClear = true;
    this.drawNav();
    this.drawFrame();
    this.onDraw?.();
    if (path && this.pt && this.pt.samples < (this.sceneData?.render.samples ?? 64)) this.draw();
  }

  private followCam() {
    const cam = this.build.camera(this.sceneData?.cam ?? null);
    if (!(cam instanceof THREE.PerspectiveCamera)) return;
    cam.updateMatrixWorld();
    const p = new THREE.Vector3(),
      q = new THREE.Quaternion();
    cam.matrixWorld.decompose(p, q, new THREE.Vector3());
    if (p.equals(this.persp.position) && q.equals(this.persp.quaternion) && cam.fov === this.persp.fov) return;
    const d = Math.max(0.5, this.controls.target.distanceTo(this.persp.position));
    this.persp.position.copy(p);
    this.persp.quaternion.copy(q);
    this.persp.fov = cam.fov;
    this.persp.updateProjectionMatrix();
    this.controls.target.copy(p).addScaledVector(new THREE.Vector3(0, 0, -1).applyQuaternion(q), d);
    this.ptCamera();
  }

  /** The plate on a card filling the camera frame, behind everything (straightened when the lens bent it). */
  private placePlate() {
    const pl = this.camView && this.camera === this.persp ? this.plateFor?.() : null;
    const f = pl ? this.frameRect() : null;
    if (!pl || !f) {
      if (this.plate) this.plate.visible = false;
      return;
    }
    if (!this.plate) {
      const mat = new THREE.MeshBasicMaterial({ depthTest: false, depthWrite: false, toneMapped: false, transparent: false, blending: THREE.CustomBlending, blendSrc: THREE.SrcAlphaFactor, blendDst: THREE.OneMinusSrcAlphaFactor });
      straightenMap(mat);
      this.plate = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat);
      this.plate.renderOrder = -1e9;
      this.plate.frustumCulled = false;
      this.plate.userData.plate = true;
      // the overlay layer: never picked, never path traced
      this.plate.layers.set(1);
      this.scene.add(this.plate);
    }
    const m = this.plate.material;
    if (this.plateKey !== pl.key || !m.map || m.map.image !== pl.c) {
      if (!m.map || m.map.image !== pl.c) {
        m.map?.dispose();
        m.map = new THREE.CanvasTexture(pl.c);
        m.map.colorSpace = THREE.SRGBColorSpace;
        m.needsUpdate = true;
      }
      m.map.needsUpdate = true;
      this.plateKey = pl.key;
    }
    m.opacity = pl.opacity;
    setStraighten(m, pl.lens, pl.c.width / Math.max(1, pl.c.height));
    const cam = this.persp;
    // just past the near plane, as large as the frame there
    const d = Math.min(cam.near * 4, cam.far / 2);
    const fullH = 2 * d * Math.tan((cam.fov * Math.PI) / 360);
    const hh = fullH * (f.h / this.size.h),
      w = hh * (f.w / f.h);
    this.plate.position.copy(cam.position).add(new THREE.Vector3(0, 0, -d).applyQuaternion(cam.quaternion));
    this.plate.quaternion.copy(cam.quaternion);
    this.plate.scale.set(w, hh, 1);
    this.plate.visible = true;
  }

  // ------------------------------------------------------------ path tracing in the view

  private pathFrame() {
    if (!this.pt) {
      this.pt = new WebGLPathTracer(this.renderer);
      this.pt.renderDelay = 0;
      this.pt.fadeDuration = 0;
      this.pt.minSamples = 1;
      this.pt.dynamicLowRes = true;
      this.pt.lowResScale = 0.25;
      this.pt.tiles.set(1, 1);
    }
    const pt = this.pt;
    pt.bounces = this.sceneData?.render.bounces ?? 5;
    // the plate behind: the world is traced see-through and the picture laid over the plate's card
    const plate = this.plate?.visible ? this.plate : null;
    if (!!plate !== this.ptPlate) (this.ptPlate = !!plate), (this.ptDirty = true);
    if (this.ptDirty) {
      this.ptDirty = false;
      this.grid.visible = false;
      const helpers: THREE.Object3D[] = [];
      this.scene.traverse((o) => {
        if ((o.layers.mask === 2 || o.userData.catcher || o.userData.volume) && o.visible) helpers.push(o);
      });
      helpers.forEach((o) => (o.visible = false));
      const bg = this.scene.background;
      if (plate) this.scene.background = null;
      const unsss = sssForTracing(this.scene);
      try {
        pt.setScene(this.scene, this.camera);
      } finally {
        unsss();
      }
      this.scene.background = bg;
      helpers.forEach((o) => (o.visible = true));
      this.grid.visible = this.showGrid && !this.camView;
    }
    const dn = this.dn?.run === this.dnRun ? this.dn : null;
    pt.renderToCanvasCallback = (_target, renderer, quad) => {
      const auto = renderer.autoClear;
      renderer.autoClear = false;
      if (plate) {
        renderer.setRenderTarget(null);
        renderer.setClearColor(0x000000, 1);
        renderer.clear();
        const keep = this.camera.layers.mask;
        this.camera.layers.set(1);
        renderer.render(plate, this.camera);
        this.camera.layers.mask = keep;
        quad.material.blending = THREE.NormalBlending;
      }
      if (dn) {
        // the denoised picture instead of the samples' (until they start over)
        const q = (this.dnQuad ??= new FullScreenQuad(hdrMaterial()));
        const m = q.material as THREE.ShaderMaterial;
        m.uniforms.map.value = dn.tex;
        m.blending = plate ? THREE.NormalBlending : THREE.NoBlending;
        q.render(renderer);
      } else quad.render(renderer);
      renderer.autoClear = auto;
      // smoke and fire are not traced: drawn over the picture
      smokeOver(renderer, this.scene, this.camera, this.build.smokeVolumes(), () => this.build.hideVolumes());
    };
    pt.renderSample();
    this.dnCheck(pt);
  }

  // ------------------------------------------------------------ the AI denoiser over the traced view

  /** The AI denoiser cleans the traced view: the render's denoiser is the AI one, asked for in the view too. */
  private dnWanted() {
    const r = this.sceneData?.render;
    return !!r && r.denoiser === "ai" && !!r.viewDenoise;
  }

  private dnDrop() {
    this.dn?.tex.dispose();
    this.dn = null;
  }

  /** After a sample: the picture denoised after the first few samples, and again once they are all in. */
  private dnCheck(pt: WebGLPathTracer) {
    if (pt.samples < this.dnLast) this.dnRun++;
    this.dnLast = pt.samples;
    if (this.dn && this.dn.run !== this.dnRun) this.dnDrop();
    if (!this.dnWanted()) return this.dnDrop();
    const target = Math.max(1, this.sceneData?.render.samples ?? 64);
    const want = !this.dn ? Math.min(8, target) : this.dn.at < target ? target : Infinity;
    if (this.dnBusy || pt.samples < want) return;
    void this.dnGo(pt, Math.floor(pt.samples));
  }

  private async dnGo(pt: WebGLPathTracer, at: number) {
    const run = this.dnRun;
    this.dnBusy = true;
    try {
      const ai = await sharedDenoiser();
      if (!ai || run !== this.dnRun) return;
      const tg = pt.target;
      const w = tg.width,
        h = tg.height;
      const hdr = readFloat(this.renderer, tg);
      const alb = this.auxPass("albedo", w, h),
        nrm = this.auxPass("normal", w, h);
      // rows from the top, as the network takes them
      const n = w * h;
      const color = new Float32Array(n * 3),
        albedo = new Float32Array(n * 3),
        normal = new Float32Array(n * 3);
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const k = (y * w + x) * 3,
            b = ((h - 1 - y) * w + x) * 4;
          const seen = alb[b + 3] > 0.5;
          for (let c = 0; c < 3; c++) {
            color[k + c] = hdr[b + c];
            albedo[k + c] = seen ? alb[b + c] : Math.min(1, hdr[b + c]);
            normal[k + c] = seen ? nrm[b + c] * 2 - 1 : 0;
          }
        }
      const out = await ai.run({ w, h, color, stride: 3, albedo, normal }, { cancel: () => run !== this.dnRun });
      if (run !== this.dnRun) return;
      const px = new Float32Array(n * 4);
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const k = (y * w + x) * 3,
            b = ((h - 1 - y) * w + x) * 4;
          px[b] = out[k];
          px[b + 1] = out[k + 1];
          px[b + 2] = out[k + 2];
          px[b + 3] = hdr[b + 3];
        }
      const tex = new THREE.DataTexture(px as Float32Array<ArrayBuffer>, w, h, THREE.RGBAFormat, THREE.FloatType);
      tex.needsUpdate = true;
      this.dnDrop();
      this.dn = { run, at, tex, px };
      this.draw();
    } catch {
      /* the samples' own picture stays */
    } finally {
      this.dnBusy = false;
      // (more samples may have come in meanwhile)
      if (this.pt && this.dnWanted()) this.draw();
    }
  }

  /** The surfaces' colour or normals (0…1) as the view sees them, linear floats, rows from the bottom; alpha: a surface. */
  private auxPass(kind: "albedo" | "normal", w: number, h: number): Float32Array {
    const r = this.renderer;
    const rt = new THREE.WebGLRenderTarget(w, h, { type: THREE.FloatType, depthBuffer: true });
    const back: [THREE.Mesh, THREE.Material | THREE.Material[]][] = [];
    const made: THREE.Material[] = [];
    const nm = kind === "normal" ? new THREE.MeshNormalMaterial() : null;
    if (nm) made.push(nm);
    this.scene.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      const src = (Array.isArray(m.material) ? m.material[0] : m.material) as THREE.MeshPhysicalMaterial;
      back.push([m, m.material]);
      if (nm) m.material = nm;
      else {
        const b = new THREE.MeshBasicMaterial({ color: src.color ?? 0xffffff, map: src.map ?? null, side: src.side, transparent: src.transparent, opacity: src.opacity ?? 1 });
        made.push(b);
        m.material = b;
      }
    });
    const bg = this.scene.background,
      fog = this.scene.fog,
      tone = r.toneMapping,
      grid = this.grid.visible,
      layers = this.camera.layers.mask;
    try {
      this.scene.background = null;
      this.scene.fog = null;
      this.grid.visible = false;
      r.toneMapping = THREE.NoToneMapping;
      // the scene only (not the overlays)
      this.camera.layers.set(0);
      r.setRenderTarget(rt);
      r.setClearColor(0x000000, 0);
      r.clear();
      r.render(this.scene, this.camera);
      return readFloat(r, rt);
    } finally {
      r.setRenderTarget(null);
      this.camera.layers.mask = layers;
      this.scene.background = bg;
      this.scene.fog = fog;
      this.grid.visible = grid;
      r.toneMapping = tone;
      for (const [m, mat] of back) m.material = mat;
      made.forEach((m) => m.dispose());
      rt.dispose();
    }
  }

  /** The traced view as the AI denoiser last left it (linear light, rows from the bottom), or null (for tests). */
  get denoised(): Float32Array | null {
    return this.dn?.run === this.dnRun ? this.dn.px : null;
  }
  /** after how many samples it was denoised (for tests) */
  get denoisedAt(): number {
    return this.dn?.run === this.dnRun ? this.dn.at : 0;
  }
  /** The samples' own picture (for tests). */
  traced(): Float32Array | null {
    return this.pt ? readFloat(this.renderer, this.pt.target) : null;
  }

  private ptCamera() {
    if (!this.pt || this.shading !== "rendered") return;
    clearTimeout(this.ptTimer);
    this.pt.setCamera(this.camera);
    this.pt.updateCamera();
    // the samples start over: the old view's denoised picture goes now (it was dropped only after the next sample, so
    // the first frame after a move still showed it, from the old angle)
    this.dnRun++;
    this.dnLast = 0;
    this.dnDrop();
  }

  get samples() {
    return this.shading === "rendered" && this.pathTrace && this.pt ? Math.floor(this.pt.samples) : 0;
  }

  /** Shows the motion paths and ghosts (on the overlay layer: never picked, never path traced). */
  setAnimOverlay(objs: THREE.Object3D[]) {
    for (const c of [...this.animFx.children]) {
      c.removeFromParent();
      const g = c as THREE.Mesh;
      g.geometry?.dispose();
      (g.material as THREE.Material)?.dispose();
    }
    for (const o of objs) {
      o.layers.set(1);
      o.raycast = () => {};
      this.animFx.add(o);
    }
    this.draw();
  }

  // ------------------------------------------------------------ edit-mode cage

  /** Draws the edited mesh's vertices, edges and selected faces (in the object's place). */
  setCage(id: string | null, m: MeshData | null, sel: Set<number>, mode: SelMode, matrix: THREE.Matrix4 | null) {
    for (const c of [...this.cage.children]) {
      c.removeFromParent();
      const g = c as THREE.Mesh;
      g.geometry?.dispose();
      (g.material as THREE.Material)?.dispose();
    }
    if (!id || !m || !matrix) return this.draw();
    this.cage.matrixAutoUpdate = false;
    this.cage.matrix.copy(matrix);
    this.cage.matrixWorldNeedsUpdate = true;
    // on the overlay layer: drawn with the scene's depth, never path traced, never picked
    const put = (o: THREE.Object3D) => {
      o.layers.set(1);
      this.cage.add(o);
    };
    const depth = !this.xray;
    // edges
    const es = edges(m);
    const ep = new Float32Array(es.length * 6),
      ec = new Float32Array(es.length * 6);
    const seams = new Set((m.seam ?? []).map(([a, b]) => (a < b ? `${a},${b}` : `${b},${a}`)));
    es.forEach(([a, b], i) => {
      ep.set([m.v[a * 3], m.v[a * 3 + 1], m.v[a * 3 + 2], m.v[b * 3], m.v[b * 3 + 1], m.v[b * 3 + 2]], i * 6);
      const on = sel.has(a) && sel.has(b);
      const c = on ? SEL : seams.has(a < b ? `${a},${b}` : `${b},${a}`) ? SEAM : DARK;
      ec.set([c.r, c.g, c.b, c.r, c.g, c.b], i * 6);
    });
    const eg = new THREE.BufferGeometry();
    eg.setAttribute("position", new THREE.BufferAttribute(ep, 3));
    eg.setAttribute("color", new THREE.BufferAttribute(ec, 3));
    put(new THREE.LineSegments(eg, new THREE.LineBasicMaterial({ vertexColors: true, depthTest: depth })));
    // selected faces
    const fs = m.f.map((f, i) => (f.every((v) => sel.has(v)) ? i : -1)).filter((i) => i >= 0);
    if (fs.length) {
      const sub: MeshData = { v: m.v, f: fs.map((i) => m.f[i]) };
      const tr = triangulate(sub, 0);
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.BufferAttribute(tr.pos, 3));
      put(new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: SEL, transparent: true, opacity: 0.28, depthTest: depth, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 })));
    }
    // vertices (or face dots in face mode)
    if (mode === "vert") {
      const n = m.v.length / 3;
      const vc = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) vc.set(sel.has(i) ? [SEL.r, SEL.g, SEL.b] : [0, 0, 0], i * 3);
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.BufferAttribute(new Float32Array(m.v), 3));
      g.setAttribute("color", new THREE.BufferAttribute(vc, 3));
      put(new THREE.Points(g, new THREE.PointsMaterial({ size: 6, sizeAttenuation: false, vertexColors: true, depthTest: depth })));
    } else if (mode === "face") {
      const p = new Float32Array(m.f.length * 3),
        c = new Float32Array(m.f.length * 3);
      m.f.forEach((f, i) => {
        p.set(faceCenter(m, f), i * 3);
        c.set(f.every((v) => sel.has(v)) ? [SEL.r, SEL.g, SEL.b] : [0.05, 0.05, 0.05], i * 3);
      });
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.BufferAttribute(p, 3));
      g.setAttribute("color", new THREE.BufferAttribute(c, 3));
      put(new THREE.Points(g, new THREE.PointsMaterial({ size: 5, sizeAttenuation: false, vertexColors: true, depthTest: depth })));
    }
    this.draw();
  }

  // ------------------------------------------------------------ picking

  private ray(cx: number, cy: number) {
    const { w, h, left, top } = this.size;
    const rc = new THREE.Raycaster();
    rc.layers.set(0);
    // lines (lattices, paths) are caught within a few pixels
    rc.params.Line = { threshold: Math.max(0.005, this.camera.position.distanceTo(this.controls.target) * 0.012) };
    rc.setFromCamera(new THREE.Vector2(((cx - left) / w) * 2 - 1, -((cy - top) / h) * 2 + 1), this.camera);
    return rc;
  }

  /** The object under a point of the screen (meshes, and the light / camera / empty markers). */
  pick(cx: number, cy: number): string | null {
    const rc = this.ray(cx, cy);
    const hits = rc.intersectObject(this.build.root, true);
    // an armature drawn in front: a click on a bone over the body takes the armature
    const front = hits.find((h) => h.object.userData.front && h.object.userData.bone && isShown(h.object.parent));
    if (front) return front.object.userData.id as string;
    for (const h of hits) {
      let o: THREE.Object3D | null = h.object;
      // the pick spheres of lights and cameras are hidden themselves: their object's visibility counts
      if (!isShown(o.visible ? o : o.parent)) continue;
      while (o && !o.userData.id) o = o.parent;
      if (o) return o.userData.id as string;
    }
    return null;
  }

  /** The bone of an armature under a point. */
  pickBone(cx: number, cy: number, arm: string): string | null {
    const it = this.build.items.get(arm);
    if (!it?.bones) return null;
    const rc = this.ray(cx, cy);
    const hit = rc.intersectObjects([...it.bones.values()].map((b) => b.proxy), false)[0];
    return (hit?.object.userData.bone as string) ?? null;
  }

  /** A mesh's surface under a point: the world hit point, its normal and distance (sculpting, weight paint). */
  pickSurface(cx: number, cy: number, id: string): { point: THREE.Vector3; normal: THREE.Vector3; dist: number } | null {
    const it = this.build.items.get(id);
    if (!it?.mesh) return null;
    const rc = this.ray(cx, cy);
    const mat = it.mesh.material as THREE.Material;
    const side = mat.side;
    mat.side = THREE.DoubleSide;
    const h = rc.intersectObject(it.mesh, false)[0];
    mat.side = side;
    if (!h) return null;
    const n = h.face ? h.face.normal.clone().transformDirection(it.mesh.matrixWorld) : new THREE.Vector3(0, 1, 0);
    return { point: h.point.clone(), normal: n, dist: h.distance };
  }

  /** The ray from the eye through a point of the screen. */
  rayAt(cx: number, cy: number): THREE.Ray {
    return this.ray(cx, cy).ray;
  }

  /** The nearest visible mesh surface under a point of the screen (any object). */
  pickAnySurface(cx: number, cy: number): { point: THREE.Vector3; dist: number; id: string } | null {
    const rc = this.ray(cx, cy);
    for (const h of rc.intersectObject(this.build.root, true)) {
      const m = h.object as THREE.Mesh;
      if (!m.isMesh || !isShown(m)) continue;
      let o: THREE.Object3D | null = m;
      while (o && !o.userData.id) o = o.parent;
      if (!o || this.build.items.get(o.userData.id)?.kind !== "mesh") continue;
      return { point: h.point.clone(), dist: h.distance, id: o.userData.id as string };
    }
    return null;
  }

  /** World size of one screen pixel at a world point. */
  pixelSize(p: THREE.Vector3): number {
    const { h } = this.size;
    if (this.camera instanceof THREE.OrthographicCamera) return (this.camera.top - this.camera.bottom) / this.camera.zoom / h;
    const d = p.distanceTo(this.camera.position);
    return (2 * d * Math.tan((this.camera.fov * Math.PI) / 360)) / h;
  }

  /** The polygon of the edited mesh under a point, with the hit distance. */
  pickFace(cx: number, cy: number, id: string): { face: number; dist: number } | null {
    const it = this.build.items.get(id);
    if (!it?.mesh) return null;
    const rc = this.ray(cx, cy);
    const h = rc.intersectObject(it.mesh, false)[0];
    if (!h || h.faceIndex == null) return null;
    const map = it.mesh.geometry.userData.face as Int32Array | undefined;
    return { face: map ? map[h.faceIndex] : h.faceIndex, dist: h.distance };
  }

  /** Screen position (CSS pixels, relative to the viewport) and depth of a world point; null behind the camera. */
  toScreen(p: THREE.Vector3): { x: number; y: number; z: number } | null {
    const { w, h } = this.size;
    const v = p.clone().project(this.camera);
    if (v.z > 1 || v.z < -1) return null;
    return { x: ((v.x + 1) / 2) * w, y: ((1 - v.y) / 2) * h, z: v.z };
  }

  /** True when the edited mesh hides a world point from the camera. */
  hidden(p: THREE.Vector3, id: string): boolean {
    if (this.xray) return false;
    const it = this.build.items.get(id);
    if (!it?.mesh) return false;
    const origin = this.camera instanceof THREE.OrthographicCamera ? p.clone().addScaledVector(this.camera.getWorldDirection(new THREE.Vector3()), -1000) : this.camera.position.clone();
    const dir = p.clone().sub(origin);
    const dist = dir.length();
    const rc = new THREE.Raycaster(origin, dir.normalize(), 0, dist * 0.999 - 1e-3);
    const mat = it.mesh.material as THREE.Material;
    const side = mat.side;
    mat.side = THREE.DoubleSide;
    const hit = rc.intersectObject(it.mesh, false).length > 0;
    mat.side = side;
    return hit;
  }

  /** A point on the plane through `at` facing the camera, under the screen point (for moving things with the mouse). */
  viewPlanePoint(cx: number, cy: number, at: THREE.Vector3): THREE.Vector3 | null {
    const rc = this.ray(cx, cy);
    const n = this.camera.getWorldDirection(new THREE.Vector3());
    const pl = new THREE.Plane().setFromNormalAndCoplanarPoint(n, at);
    return rc.ray.intersectPlane(pl, new THREE.Vector3());
  }

  /** The point on a world line (through `at` along `dir`) closest to the mouse ray. */
  axisPoint(cx: number, cy: number, at: THREE.Vector3, dir: THREE.Vector3): THREE.Vector3 {
    const r = this.ray(cx, cy).ray;
    const d = dir.clone().normalize();
    const w0 = at.clone().sub(r.origin);
    const a = d.dot(d),
      b = d.dot(r.direction),
      c = r.direction.dot(r.direction),
      dd = d.dot(w0),
      e = r.direction.dot(w0);
    const den = a * c - b * b;
    const s = Math.abs(den) < 1e-9 ? 0 : (b * e - c * dd) / den;
    return at.clone().addScaledVector(d, s);
  }

  /** A point on a world plane (through `at`, normal `n`) under the mouse. */
  planePoint(cx: number, cy: number, at: THREE.Vector3, n: THREE.Vector3): THREE.Vector3 | null {
    const pl = new THREE.Plane().setFromNormalAndCoplanarPoint(n.clone().normalize(), at);
    return this.ray(cx, cy).ray.intersectPlane(pl, new THREE.Vector3());
  }

  // ------------------------------------------------------------ the navigation ball and the camera frame

  private navAxes() {
    const q = this.camera.quaternion.clone().invert();
    const axes: { d: THREE.Vector3; label: string; color: string; neg: boolean }[] = [
      { d: new THREE.Vector3(1, 0, 0), label: "X", color: "#e0605a", neg: false },
      { d: new THREE.Vector3(0, 1, 0), label: "Y", color: "#7cc35b", neg: false },
      { d: new THREE.Vector3(0, 0, 1), label: "Z", color: "#5a8fe0", neg: false },
      { d: new THREE.Vector3(-1, 0, 0), label: "", color: "#e0605a", neg: true },
      { d: new THREE.Vector3(0, -1, 0), label: "", color: "#7cc35b", neg: true },
      { d: new THREE.Vector3(0, 0, -1), label: "", color: "#5a8fe0", neg: true },
    ];
    return axes.map((a) => ({ ...a, s: a.d.clone().applyQuaternion(q) }));
  }

  private drawNav() {
    const c = this.navCv;
    const g = c.getContext("2d")!;
    const S = c.width;
    const k = S / 96;
    g.clearRect(0, 0, S, S);
    const cx = S / 2,
      cy = S / 2,
      R = 34 * k;
    if (this.navHover) {
      g.fillStyle = "rgba(255,255,255,0.08)";
      g.beginPath();
      g.arc(cx, cy, 46 * k, 0, Math.PI * 2);
      g.fill();
    }
    const ax = this.navAxes().sort((a, b) => a.s.z - b.s.z);
    for (const a of ax) {
      const x = cx + a.s.x * R,
        y = cy - a.s.y * R;
      if (!a.neg) {
        g.strokeStyle = a.color;
        g.lineWidth = 2 * k;
        g.beginPath();
        g.moveTo(cx, cy);
        g.lineTo(x, y);
        g.stroke();
      }
      g.fillStyle = a.neg ? a.color + "66" : a.color;
      g.beginPath();
      g.arc(x, y, (a.neg ? 6 : 8) * k, 0, Math.PI * 2);
      g.fill();
      if (a.label) {
        g.fillStyle = "#111";
        g.font = `bold ${10 * k}px Inter, sans-serif`;
        g.textAlign = "center";
        g.textBaseline = "middle";
        g.fillText(a.label, x, y + 0.5 * k);
      }
    }
  }

  private navHover = false;
  private navEvents() {
    const c = this.navCv;
    let drag: { x: number; y: number; moved: boolean } | null = null;
    c.addEventListener("pointerenter", () => ((this.navHover = true), this.drawNav()));
    c.addEventListener("pointerleave", () => ((this.navHover = false), this.drawNav()));
    c.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      c.setPointerCapture(e.pointerId);
      drag = { x: e.clientX, y: e.clientY, moved: false };
    });
    c.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x,
        dy = e.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 3) return;
      drag.moved = true;
      drag.x = e.clientX;
      drag.y = e.clientY;
      this.orbitBy(dx * 0.01, dy * 0.01);
    });
    c.addEventListener("pointerup", (e) => {
      const d = drag;
      drag = null;
      if (!d || d.moved) return;
      const r = c.getBoundingClientRect();
      const x = ((e.clientX - r.left) / r.width) * 96,
        y = ((e.clientY - r.top) / r.height) * 96;
      const hit = this.navAxes()
        .filter((a) => Math.hypot(48 + a.s.x * 34 - x, 48 - a.s.y * 34 - y) < 10)
        .sort((a, b) => b.s.z - a.s.z)[0];
      if (hit) this.setView(hit.d.clone());
    });
  }

  /** Orbits the view around its centre by angles (radians). */
  orbitBy(yaw: number, pitch: number) {
    if (this.camView && !this.lockCam) this.leaveCamView();
    const t = this.controls.target;
    const off = this.camera.position.clone().sub(t);
    const sph = new THREE.Spherical().setFromVector3(off);
    sph.theta -= yaw;
    sph.phi = Math.min(Math.PI - 1e-3, Math.max(1e-3, sph.phi - pitch));
    this.camera.position.copy(t).add(new THREE.Vector3().setFromSpherical(sph));
    this.camera.lookAt(t);
    this.controls.update();
  }

  /** The render frame (passepartout) when looking through the camera. */
  frameRect(): { x: number; y: number; w: number; h: number } | null {
    if (!this.camView || !this.sceneData) return null;
    const { w, h } = this.size;
    const a = this.sceneData.render.w / this.sceneData.render.h;
    // the view's vertical field equals the camera's: the frame spans the full height, or the full width when wider
    let fw = h * a,
      fh = h;
    if (fw > w) {
      fw = w;
      fh = w / a;
    }
    return { x: (w - fw) / 2, y: (h - fh) / 2, w: fw, h: fh };
  }

  private drawFrame() {
    const c = this.frameCv;
    const g = c.getContext("2d")!;
    g.clearRect(0, 0, c.width, c.height);
    const f = this.frameRect();
    if (!f) return;
    const k = devicePixelRatio || 1;
    g.fillStyle = "rgba(0,0,0,0.55)";
    g.beginPath();
    g.rect(0, 0, c.width, c.height);
    g.rect(f.x * k, f.y * k, f.w * k, f.h * k);
    g.fill("evenodd");
    g.strokeStyle = "rgba(255,255,255,0.5)";
    g.lineWidth = 1;
    g.strokeRect(f.x * k + 0.5, f.y * k + 0.5, f.w * k - 1, f.h * k - 1);
  }

  dispose() {
    this.dnRun++;
    this.dnDrop();
    this.dnQuad?.dispose();
    // WebGLPathTracer.dispose() in 0.0.23 touches a field it no longer has; losing the context frees its GPU memory
    try {
      this.pt?.dispose();
    } catch {}
    this.renderer.dispose();
  }
}

/** A float target's pixels (RGBA, rows from the bottom). */
function readFloat(gl: THREE.WebGLRenderer, rt: THREE.WebGLRenderTarget): Float32Array {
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

/** Linear light on the screen, tone mapped as the path tracer's own picture is. */
function hdrMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    blending: THREE.NoBlending,
    transparent: false,
    depthTest: false,
    depthWrite: false,
    uniforms: { map: { value: null } },
    vertexShader: "varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
    fragmentShader: `uniform sampler2D map; varying vec2 vUv;
      void main() {
        gl_FragColor = texture2D(map, vUv);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
        #include <premultiplied_alpha_fragment>
      }`,
  });
}

/** Visible through its parents (hidden objects are not picked). */
function isShown(o: THREE.Object3D | null): boolean {
  for (let x = o; x; x = x.parent) if (!x.visible) return false;
  return true;
}
