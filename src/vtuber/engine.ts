// The VTUBER engine: the camera's tracking → the solver → the avatar (3D or 2D) → one picture of a fixed size, its
// background transparent or a colour. The tab shows that picture; the Record tab takes it as a source (its pixels,
// straight alpha: a 3D avatar's through `readStart`/`readTake`, without waiting for the GPU; otherwise through
// `avatarFrame`). It keeps going while the Record tab uses it, even with the tab hidden.
import { AmbientLight, Box3, DirectionalLight, HemisphereLight, PerspectiveCamera, Scene, Vector3, WebGLRenderer, SRGBColorSpace } from "three";
import { Mic, mixMouth, type MouthSource } from "./mic";
import { PoseSender } from "./pose3d";
import { framingOf, loadAvatar3D, loadFbxAvatar, type Avatar3D } from "./model3d";
import { applyChoice, choiceOf, type DressChoice, type Pic } from "./fbxavatar";
import { pictureRefs, pictureUrl, textureLoad } from "../scene3d/texfind";
import { isTauri } from "../backend";
import { mannequinVrm } from "./mannequin";
import { PuppetRig, nekoPuppet, puppetView, puppetFromPngs, puppetFromPsd, type Puppet } from "./puppet";
import { Solver, type Calibration, type Emo, type RigState } from "./solve";
import { Tracker, type BodyModel } from "./tracker";
import type { DriveOpts } from "./humanoid";
import { EMOTES, type Away, type Emote } from "./acts";
import { TwitchChat, type ChatAct, type ChatState } from "./chat";
import { PerfGuard, type PerfStep } from "./perf";
import { builtinProp, disposeProp, fileProp, fixProp, normalizeProps, type BuiltinProp, type PropSpec } from "./props";

export type Framing = "head" | "bust" | "full";
export type Background = "transparent" | "color" | "green";

export interface VtSettings {
  camera: string;
  mic: string;
  mouth: MouthSource;
  mirror: boolean;
  smooth: number;
  linkEyes: boolean;
  emotions: boolean;
  hands: boolean;
  body: boolean;
  fingers: boolean;
  idle: boolean;
  enhance: "off" | "auto" | "strong";
  exposure: boolean;
  /** the face up close (a cut of the camera's full picture) */
  faceCrop: boolean;
  /** the body's tracking model: "full" is surer of elbows and wrists (a 9 MB download) */
  bodyModel: BodyModel;
  framing: Framing;
  zoom: number;
  panX: number;
  panY: number;
  orbit: number;
  width: number;
  height: number;
  background: Background;
  bgColor: string;
  overlay: boolean;
  /** 2D: how far the head turns */
  motion: number;
  hairPhysics: boolean;
  /** what was loaded last ("builtin:nekobot", "builtin:neko", or a file's path) */
  model: string;
  light: number;
  /** hand gestures set an expression */
  gestures: boolean;
  /** with the face gone a while: nothing, a calm face, asleep */
  away: Away;
  /** things worn or held */
  props: PropSpec[];
  /** the microphone's silence and full voice (RMS), from the lip-sync check */
  micFloor: number;
  micFull: number;
  /** the tracking made lighter by itself when the computer is busy */
  autoPerf: boolean;
  /** Twitch chat moves the avatar (commands, subscriptions, bits) */
  chatOn: boolean;
  chatChannel: string;
}

export const DEFAULT_VT: VtSettings = {
  camera: "",
  mic: "",
  mouth: "auto",
  mirror: true,
  smooth: 0.5,
  linkEyes: true,
  emotions: true,
  hands: true,
  body: true,
  fingers: true,
  idle: true,
  enhance: "auto",
  exposure: true,
  faceCrop: true,
  bodyModel: "lite",
  framing: "bust",
  zoom: 1,
  panX: 0,
  panY: 0,
  orbit: 0,
  width: 1280,
  height: 720,
  background: "transparent",
  bgColor: "#1d1b26",
  overlay: true,
  motion: 1,
  hairPhysics: true,
  model: "builtin:nekobot",
  light: 1,
  gestures: true,
  away: "calm",
  props: [],
  micFloor: 0.012,
  micFull: 0.18,
  autoPerf: true,
  chatOn: false,
  chatChannel: "",
};

const KEY = "nv.vtuber";
const CAL_KEY = "nv.vtuber.calib";

function loadCalibration(): Calibration | null {
  try {
    const c = JSON.parse(localStorage.getItem(CAL_KEY) ?? "null") as Calibration | null;
    return c && typeof c === "object" && c.ranges && typeof c.ranges === "object" ? c : null;
  } catch {
    return null;
  }
}

export function normalizeVt(o: Partial<VtSettings> | null | undefined): VtSettings {
  const s = { ...DEFAULT_VT, ...(o ?? {}) };
  const even = (v: number, d: number) => (Number.isFinite(v) ? Math.max(16, Math.min(4096, Math.round(v / 2) * 2)) : d);
  s.width = even(s.width, DEFAULT_VT.width);
  s.height = even(s.height, DEFAULT_VT.height);
  s.smooth = Math.max(0, Math.min(1, Number(s.smooth) || 0));
  s.zoom = Math.max(0.2, Math.min(5, Number(s.zoom) || 1));
  if (!["head", "bust", "full"].includes(s.framing)) s.framing = "bust";
  if (!["transparent", "color", "green"].includes(s.background)) s.background = "transparent";
  if (!["camera", "mic", "auto"].includes(s.mouth)) s.mouth = "auto";
  if (!["off", "auto", "strong"].includes(s.enhance)) s.enhance = "auto";
  if (!["lite", "full", "rtmw-m", "rtmw-x", "vitpose-s"].includes(s.bodyModel)) s.bodyModel = "lite";
  if (!["off", "calm", "sleep"].includes(s.away)) s.away = "calm";
  s.props = normalizeProps(s.props);
  const lv = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0.0005, Math.min(0.9, v)) : d);
  s.micFloor = lv(s.micFloor, DEFAULT_VT.micFloor);
  s.micFull = Math.max(s.micFloor * 2, lv(s.micFull, DEFAULT_VT.micFull));
  s.chatChannel = typeof s.chatChannel === "string" ? s.chatChannel.slice(0, 64) : "";
  return s;
}

export function loadVt(): VtSettings {
  try {
    return normalizeVt(JSON.parse(localStorage.getItem(KEY) ?? "{}"));
  } catch {
    return { ...DEFAULT_VT };
  }
}

/** 3D pictures read back for the Record tab at once (see `Engine.readStart`). */
const READS = 3;

export class Engine {
  s: VtSettings = loadVt();
  readonly solver = new Solver();
  readonly tracker = new Tracker();
  readonly mic = new Mic();
  /** the picture: fixed size, what the tab shows and the Record tab takes */
  readonly out: HTMLCanvasElement;
  private octx: CanvasRenderingContext2D;
  private renderer: WebGLRenderer | null = null;
  private scene = new Scene();
  private cam = new PerspectiveCamera(28, 16 / 9, 0.05, 50);
  private lights: { hemi: HemisphereLight; key: DirectionalLight; amb: AmbientLight };
  avatar: Avatar3D | null = null;
  /** the avatar's feet and top as it stands at rest (for the full-length view) */
  private extent: { foot: number; top: number } | null = null;
  puppet: PuppetRig | null = null;
  modelName = "";
  state: RigState;
  private raf = 0;
  private timer = 0;
  private last = performance.now();
  private users = new Set<string>();
  /** called after each picture (the panel's meters) */
  onDraw: () => void = () => {};
  /** called after each picture too, for the Record tab (it sends the avatar's frames from here) */
  onFrame: (() => void) | null = null;
  /** the Record tab takes a 3D avatar's pose (`pose`), drawing it itself: nothing is drawn here for it alone */
  posing = false;
  private poser = new PoseSender();
  /** pictures a second while the Record tab uses it (the run's rate, at most 60) */
  recordFps = 30;
  /** when the next picture is due for the Record tab alone (see `run`) */
  private nextDraw = 0;
  /** the 3D pictures being read back for the Record tab, oldest first: the GPU buffer each goes into, the fence that
   * says it is there; and the buffers free for the next ones */
  private reads: { pbo: WebGLBuffer; bytes: number; fence: WebGLSync; w: number; h: number }[] = [];
  private pbos: { pbo: WebGLBuffer; bytes: number }[] = [];
  private readBuf: Uint8Array<ArrayBuffer> | null = null;
  /** called when the held expression changes (the panel's buttons) */
  onEmotion: () => void = () => {};
  /** called with something to tell the streamer (a step made lighter, the chat's acts) */
  onNotice: (what: "perf" | "chat", detail: string) => void = () => {};
  /** the chat's state changed */
  onChat: (s: ChatState) => void = () => {};
  readonly chat = new TwitchChat(
    (a) => this.chatAct(a),
    (s) => this.onChat(s),
  );
  private perf = new PerfGuard();
  /** the time a picture takes to draw (ms, smoothed) */
  drawMs = 0;
  /** reads a thing's file by its path (the panel gives it: Tauri) */
  readFile: (path: string) => Promise<Uint8Array> = async () => {
    throw new Error("no files here");
  };
  /** the things worn, by their spec's id; files read once */
  private propObjs = new Map<string, import("three").Object3D>();
  private propBytes = new Map<string, Uint8Array>();
  private propsKey = "";
  private propsPlace = "";

  /** Plays an emote (a wave, a bow, a heart, a nod, a shake of the head). */
  play(e: Emote) {
    if (EMOTES.includes(e)) this.solver.play(e);
  }

  private chatAct(a: ChatAct) {
    if (a.emo) this.solver.flashEmo(a.emo, 5);
    if (a.emote) this.solver.play(a.emote);
    this.onNotice("chat", `${a.who}: ${a.what}`);
  }

  /** Holds an expression (a hotkey or a button): the same one again, or "neutral", lets it go back to the camera's. */
  emotion(e: Emo | "neutral") {
    this.solver.held = e === "neutral" || this.solver.held === e ? null : e;
    this.onEmotion();
  }

  constructor() {
    this.out = document.createElement("canvas");
    // on the GPU (not `willReadFrequently`): a 3D avatar's picture is copied into it there each time. Kept on the CPU it
    // was read back from the GPU at every picture, waiting for the GPU each time; while recording (the screen capture
    // and the encoder on the same GPU) that wait grew and the model went in jerks
    this.octx = this.out.getContext("2d")!;
    this.lights = { hemi: new HemisphereLight(0xffffff, 0x8a7fa0, 1.2), key: new DirectionalLight(0xffffff, 1.6), amb: new AmbientLight(0xffffff, 0.25) };
    this.lights.key.position.set(0.6, 1.6, 1.4);
    this.scene.add(this.lights.hemi, this.lights.key, this.lights.amb);
    this.state = this.solver.tick(0, 0);
    this.tracker.onFrame = (f) => this.solver.update(f, performance.now() / 1000);
    const cal = loadCalibration();
    if (cal) this.solver.applyCalibration(cal);
    this.apply();
  }

  /** A guided calibration's result: used now and kept for next time. */
  saveCalibration(c: Calibration) {
    this.solver.applyCalibration(c);
    try {
      localStorage.setItem(CAL_KEY, JSON.stringify(c));
    } catch {
      /* kept for this run only */
    }
  }

  /** Forgets the calibration: everything is learnt by itself again. */
  forgetCalibration() {
    localStorage.removeItem(CAL_KEY);
    this.solver.forgetCalibration();
  }

  get calibrated() {
    return !!localStorage.getItem(CAL_KEY);
  }

  save() {
    localStorage.setItem(KEY, JSON.stringify(this.s));
  }

  /** The settings into the parts. */
  apply() {
    const s = this.s;
    this.solver.setOpts({ mirror: s.mirror, smooth: s.smooth, linkEyes: s.linkEyes, emotions: s.emotions, idle: s.idle, gestures: s.gestures, away: s.away, fingers: s.fingers });
    this.mic.floor = s.micFloor;
    this.mic.full = s.micFull;
    if (s.chatOn && s.chatChannel) this.chat.connect(s.chatChannel);
    else if (this.chat.state !== "off") this.chat.close();
    void this.syncProps();
    this.tracker.opts = { hands: s.hands, body: s.body, enhance: s.enhance, exposure: s.exposure, crop: s.faceCrop, bodyModel: s.bodyModel };
    if (this.out.width !== s.width || this.out.height !== s.height) {
      this.out.width = s.width;
      this.out.height = s.height;
    }
    this.lights.hemi.intensity = 1.2 * s.light;
    this.lights.key.intensity = 1.6 * s.light;
  }

  private gl(): WebGLRenderer | null {
    if (this.renderer) return this.renderer;
    try {
      const r = new WebGLRenderer({ alpha: true, antialias: true, premultipliedAlpha: false });
      r.outputColorSpace = SRGBColorSpace;
      r.setClearColor(0x000000, 0);
      this.renderer = r;
    } catch {
      this.renderer = null;
    }
    return this.renderer;
  }

  // ---------------------------------------------------------------- models

  private clearModel() {
    if (this.avatar) {
      this.scene.remove(this.avatar.scene);
      this.avatar.dispose();
    }
    this.avatar = null;
    this.puppet = null;
  }

  async load3D(buf: ArrayBuffer, name: string, ref: string) {
    this.useAvatar(await loadAvatar3D(buf, name), ref);
  }

  /**
   * An FBX: the pictures it names and those in its folder (and the usual texture folders beside and above it) when
   * `path` is a file's, else `pics` (pictures chosen with it).
   */
  async loadFbx(buf: ArrayBuffer, name: string, path: string, ref: string, pics: Pic[] = []) {
    const all = [...pics];
    let tl: Awaited<ReturnType<typeof textureLoad>> | null = null;
    if (path && isTauri()) {
      tl = await textureLoad(path, pictureRefs(buf));
      for (const p of tl.pictures) {
        const url = await pictureUrl(p);
        if (url) all.push({ name: p.replace(/^.*[\\/]/, ""), url });
      }
    }
    try {
      const a = await loadFbxAvatar(buf, name, all, tl?.manager, tl?.settle);
      this.useAvatar(a, ref);
      // the pictures and colours chosen for this model before
      if (a.dress) {
        try {
          applyChoice(a.dress, JSON.parse(localStorage.getItem(this.dressKey()) ?? "{}") as DressChoice);
        } catch {
          /* none, or unreadable */
        }
      }
    } finally {
      tl?.dispose();
    }
  }

  /** Where the current model's dress choices are kept (by its file, or its name when it has none). */
  private dressKey() {
    return `nv.vt.dress:${this.s.model || this.modelName}`;
  }

  /** Keeps what was changed of the model's materials (its pictures, its colours) for the next time it is opened. */
  saveDress() {
    const d = this.avatar?.dress;
    if (!d) return;
    const c = choiceOf(d);
    if (Object.keys(c).length) localStorage.setItem(this.dressKey(), JSON.stringify(c));
    else localStorage.removeItem(this.dressKey());
  }

  private useAvatar(a: Avatar3D, ref: string) {
    this.clearModel();
    this.avatar = a;
    a.scene.updateMatrixWorld(true);
    const box = new Box3().setFromObject(a.scene);
    this.extent = box.isEmpty() ? null : { foot: box.min.y, top: box.max.y };
    this.scene.add(a.scene);
    this.modelName = a.name;
    this.s.model = ref;
    this.save();
    this.propsKey = "";
    for (const o of this.propObjs.values()) disposeProp(o);
    this.propObjs.clear();
    void this.syncProps();
  }

  // ---------------------------------------------------------------- things worn

  /** The model's head size (the top of its head above its head bone, metres): the things' unit. */
  private headSize(): number {
    const a = this.avatar;
    const head = a?.driver.headPos();
    const top = this.extent?.top;
    const fall = 0.12 * (a?.driver.scale() ?? 1);
    if (!head || top === undefined) return fall;
    const d = top - head.y;
    return d > 0.02 && d < 2 ? d : fall;
  }

  /** Puts the things of the settings on the model (again when they or the model changed). */
  async syncProps() {
    const a = this.avatar;
    const want = this.s.props.filter((p) => p.on);
    const key = JSON.stringify(want.map((p) => [p.id, p.src, p.color])) + (a ? a.name : "");
    const place = JSON.stringify(want);
    if (key === this.propsKey) {
      // the same things, moved (a slider): placed again, not built again
      if (place !== this.propsPlace && a) {
        this.propsPlace = place;
        this.placeProps(want);
      }
      return;
    }
    this.propsKey = key;
    this.propsPlace = place;
    for (const o of this.propObjs.values()) disposeProp(o);
    this.propObjs.clear();
    if (!a) return;
    // the files first (each once), then everything placed on the model at rest in one go
    const objs: [PropSpec, import("three").Object3D][] = [];
    for (const p of want) {
      try {
        if (p.src.startsWith("builtin:")) objs.push([p, builtinProp(p.src.slice(8) as BuiltinProp, p.color)]);
        else {
          let bytes = this.propBytes.get(p.src);
          if (!bytes) this.propBytes.set(p.src, (bytes = await this.readFile(p.src)));
          objs.push([p, await fileProp(bytes, p.src)]);
        }
      } catch (e) {
        this.onNotice("perf", `${p.src.replace(/^.*[\\/]/, "")}: ${String(e)}`);
      }
    }
    if (this.propsKey !== key || this.avatar !== a) {
      for (const [, o] of objs) disposeProp(o);
      return;
    }
    for (const [p, o] of objs) this.propObjs.set(p.id, o);
    this.placeProps(want);
  }

  /** The things put where their specs say, on the model at rest (it is posed again at the next picture). */
  private placeProps(specs: PropSpec[]) {
    const a = this.avatar;
    if (!a) return;
    a.restPose();
    const unit = this.headSize();
    for (const p of specs) {
      const o = this.propObjs.get(p.id);
      if (!o) continue;
      const bone = a.bone(p.bone) ?? a.bone("head");
      if (!bone) {
        disposeProp(o);
        this.propObjs.delete(p.id);
        continue;
      }
      o.removeFromParent();
      fixProp(o, p, bone, unit);
    }
  }

  /** A thing's file given now (a browser has no path to read it by later): kept for this run. */
  addPropBytes(src: string, bytes: Uint8Array) {
    this.propBytes.set(src, bytes);
  }

  loadPuppet(p: Puppet, ref: string) {
    this.clearModel();
    this.puppet = new PuppetRig(p);
    this.modelName = p.name;
    this.s.model = ref;
    this.save();
  }

  async loadBuiltin(which: "nekobot" | "neko") {
    if (which === "neko") this.loadPuppet(nekoPuppet(), "builtin:neko");
    else await this.load3D(await mannequinVrm(), "NekoBot", "builtin:nekobot");
  }

  /** A model file's bytes, by its name: .vrm/.glb/.gltf/.fbx (3D), .psd (2D); `pics`: pictures chosen with an FBX. */
  async loadFile(bytes: Uint8Array, fileName: string, ref: string, pics: Pic[] = []) {
    const ext = fileName.toLowerCase().split(".").pop() ?? "";
    const base = fileName.replace(/^.*[\\/]/, "").replace(/\.[^.]+$/, "");
    if (ext === "psd" || ext === "psb") this.loadPuppet(await puppetFromPsd(bytes, base), ref);
    else if (ext === "png") this.loadPuppet(await puppetFromPngs([{ name: base, bytes }], base), ref);
    else if (ext === "fbx") await this.loadFbx(bytes.slice().buffer as ArrayBuffer, base, /[\\/]/.test(fileName) ? fileName : "", ref, pics);
    else await this.load3D(bytes.slice().buffer as ArrayBuffer, base, ref);
  }

  async loadPngs(files: { name: string; bytes: Uint8Array }[], name: string) {
    this.loadPuppet(await puppetFromPngs(files, name), "");
  }

  // ---------------------------------------------------------------- running

  /** Someone wants pictures ("tab" while it is shown, "record" while recording uses it). */
  use(who: string, on: boolean) {
    if (on) this.users.add(who);
    else this.users.delete(who);
    if (this.users.size) this.run();
    else this.halt();
  }

  get running() {
    return !!(this.raf || this.timer);
  }

  private run() {
    if (this.running) return;
    this.last = performance.now();
    this.nextDraw = 0;
    const frame = () => {
      this.raf = this.timer = 0;
      if (!this.users.size) return;
      const tab = this.users.has("tab");
      const gap = 1000 / Math.max(1, Math.min(360, this.users.has("record") ? this.recordFps : 30));
      const now = performance.now();
      // the VTuber tab: every screen refresh. The Record tab alone: its own rate, kept on average (a 144 Hz screen's
      // refreshes do not divide 60 a second evenly). It used to be a 30-a-second timer, so the avatar was choppy.
      if (tab || now >= this.nextDraw - 1) {
        this.nextDraw = Math.max(this.nextDraw + gap, now);
        this.draw();
      }
      // a shown window draws on the screen's refreshes (steadier than a timer); a hidden one on a timer
      if (document.hidden) this.timer = window.setTimeout(frame, gap);
      else this.raf = requestAnimationFrame(frame);
    };
    frame();
  }

  private halt() {
    cancelAnimationFrame(this.raf);
    clearTimeout(this.timer);
    this.raf = this.timer = 0;
  }

  /** One picture. */
  draw() {
    const now = performance.now();
    const dt = Math.min(0.1, (now - this.last) / 1000);
    this.last = now;
    const t = now / 1000;
    const s = this.s;
    const st = this.solver.tick(dt, t);
    // the microphone's mouth with the camera's
    const m = mixMouth(st.mouth, this.mic.read(), s.mouth, this.tracker.active ? st.faceW : 0);
    st.mouth = { ...m };
    this.state = st;
    const W = this.out.width,
      H = this.out.height;
    const c = this.octx;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, W, H);
    if (s.background !== "transparent") {
      c.fillStyle = s.background === "green" ? "#00ff00" : s.bgColor;
      c.fillRect(0, 0, W, H);
    }
    if (this.avatar) {
      // drawn here only for the VTuber tab itself while the Record tab draws the avatar from its pose (no WebGL then)
      const own = !this.posing || this.users.has("tab");
      const r = own ? this.gl() : null;
      if (r || !own) {
        // the arms are always driven: untracked (or their tracking off) they hang relaxed at the sides, never in the
        // model's bind pose (a VRM's T-pose); the solver eases them there and back
        const o: DriveOpts = { neckShare: 0.35, arms: true, fingers: true, idle: s.idle, hair: s.hairPhysics };
        this.avatar.update(st, dt, t, o);
        this.frame3D(W, H);
        if (r) {
          if (r.domElement.width !== W || r.domElement.height !== H) r.setSize(W, H, false);
          r.render(this.scene, this.cam);
          c.drawImage(r.domElement, 0, 0);
        }
      }
    } else if (this.puppet) {
      const p = this.puppet.p;
      // the part of the picture to show: the head's middle across; the box's foot on the frame's foot when the
      // picture ends there (the zoom then grows it upward from that edge)
      const box = puppetView(p, s.framing);
      const k = Math.min(W / box.w, H / box.h) * s.zoom;
      c.save();
      if (box.bottom) {
        c.translate(W / 2 + s.panX * W * 0.5, H - s.panY * H * 0.5);
        c.scale(k, k);
        c.translate(-(box.x + box.w / 2), -(box.y + box.h));
      } else {
        c.translate(W / 2 + s.panX * W * 0.5, H / 2 - s.panY * H * 0.5);
        c.scale(k, k);
        c.translate(-(box.x + box.w / 2), -(box.y + box.h / 2));
      }
      c.imageSmoothingQuality = "high";
      this.puppet.draw(c, st, t, dt, { motion: s.motion, hairPhysics: s.hairPhysics, idle: s.idle });
      c.restore();
    }
    this.drawMs += (performance.now() - now - this.drawMs) * 0.1;
    this.guard(t);
    this.onDraw();
    this.onFrame?.();
  }

  /** A busy computer: the tracking one step lighter (said in the panel). */
  private guard(t: number) {
    const s = this.s;
    const tr = this.tracker;
    if (!s.autoPerf || !tr.active) return this.perf.reset();
    const step: PerfStep | null = this.perf.next(tr.fps, t, { body: s.body && s.bodyModel !== "lite", crop: s.faceCrop });
    if (!step) return;
    if (step === "body") s.bodyModel = "lite";
    else s.faceCrop = false;
    this.apply();
    this.save();
    this.onNotice("perf", step);
  }

  private frame3D(W: number, H: number) {
    const a = this.avatar!;
    const s = this.s;
    const { head, size } = framingOf(a);
    // (the hips-to-head line is over 0.3 of a person's height; MMD models measure it from the waist, much shorter)
    const x0 = this.extent;
    const scale = Math.max(size || 1, x0 && x0.top > x0.foot ? (x0.top - x0.foot) * 0.3 : 0);
    // the height of the view, metres for a 1.6 m person
    let span = (s.framing === "head" ? 0.42 : s.framing === "bust" ? 0.85 : 1.95) * scale;
    const target = head.clone();
    if (s.framing === "bust") target.y -= 0.22 * scale;
    if (s.framing === "full") {
      // from the feet to the top of the hair, as the model stands (legs are not the same share of every model)
      const x = this.extent;
      if (x && x.top > x.foot) {
        span = (x.top - x.foot) * 1.08;
        target.y = (x.top + x.foot) / 2;
      } else target.y = head.y * 0.52;
    }
    this.cam.aspect = W / H;
    this.cam.fov = 28;
    const dist = span / s.zoom / 2 / Math.tan((this.cam.fov * Math.PI) / 360);
    target.x -= s.panX * span * 0.5;
    target.y -= s.panY * span * 0.5;
    const yaw = s.orbit;
    this.cam.position.copy(target).add(new Vector3(Math.sin(yaw) * dist, 0.02 * scale, Math.cos(yaw) * dist));
    this.cam.near = Math.max(0.01, dist * 0.05);
    this.cam.far = dist * 20 + 10;
    this.cam.lookAt(target);
    this.cam.updateProjectionMatrix();
  }

  /** Whether the picture is a 3D one that `pose` can send. */
  get canPose() {
    return !!this.avatar;
  }

  /**
   * The messages that give the app the 3D avatar as it was just posed (call it from `onFrame`), for it to draw it
   * itself: its model's parts it has not had yet, then the pose. `fresh`: it has none of them (a new connection).
   */
  pose(fresh = false): ArrayBuffer[] {
    if (fresh) this.poser.reset();
    if (!this.avatar) return [];
    return this.poser.frame(this.scene, this.avatar.scene, this.cam, this.lights, this.out.width, this.out.height, this.backdrop());
  }

  /** The message that makes the app forget the 3D avatar (gone, or a 2D one now). */
  poseForget(): ArrayBuffer {
    return this.poser.forgetMessage();
  }

  /** Whether the picture is a 3D one that `readStart` can read back. */
  get canRead() {
    const r = this.renderer;
    return !!this.avatar && !!r && "fenceSync" in (r.getContext() as WebGL2RenderingContext);
  }

  /** Whether as many 3D pictures are being read back as can be (`readStart` would start none). */
  get readBusy() {
    return this.reads.length >= READS;
  }

  /**
   * Starts reading back the 3D picture just drawn (call it right after a picture, from `onFrame`), for the Record tab:
   * the GPU copies it into a buffer of its own while the next pictures are drawn, nothing waits for it. Up to `READS`
   * at once, so one can start at every picture even when the GPU, busy with the recording, takes a picture or two to
   * copy one (with one at a time, every other picture went: the avatar at half its rate, unevenly). Its rows come bottom
   * first, without the background (see `backdrop`). False: no 3D picture (take `avatarFrame` instead).
   */
  readStart(): boolean {
    const r = this.renderer;
    if (!this.avatar || !r) return false;
    if (this.readBusy) return true;
    const gl = r.getContext() as WebGL2RenderingContext;
    if (!("fenceSync" in gl)) return false;
    const W = r.domElement.width,
      H = r.domElement.height;
    const n = W * H * 4;
    const b = this.pbos.pop() ?? { pbo: gl.createBuffer()!, bytes: 0 };
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, b.pbo);
    if (b.bytes !== n) {
      gl.bufferData(gl.PIXEL_PACK_BUFFER, n, gl.STREAM_READ);
      b.bytes = n;
    }
    r.setRenderTarget(null);
    gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!fence) {
      this.pbos.push(b);
      return false;
    }
    gl.flush();
    this.reads.push({ ...b, fence, w: W, h: H });
    return true;
  }

  /**
   * The newest picture `readStart` read that the GPU has finished (null while none has, never waiting; older finished
   * ones are passed over): its RGBA in the first `w`×`h`×4 bytes of `buf`, with `spare` more bytes after them for the
   * caller (the same buffer each time).
   */
  readTake(spare: number): { w: number; h: number; buf: Uint8Array<ArrayBuffer> } | null {
    const r = this.renderer;
    if (!r || !this.reads.length) return null;
    const gl = r.getContext() as WebGL2RenderingContext;
    let done: (typeof this.reads)[number] | null = null;
    while (this.reads.length) {
      const x = this.reads[0];
      const st = gl.clientWaitSync(x.fence, 0, 0);
      if (st === gl.TIMEOUT_EXPIRED) break;
      this.reads.shift();
      gl.deleteSync(x.fence);
      if (done) this.pbos.push({ pbo: done.pbo, bytes: done.bytes });
      if (st === gl.WAIT_FAILED) this.pbos.push({ pbo: x.pbo, bytes: x.bytes });
      else done = x;
    }
    if (!done) return null;
    const n = done.w * done.h * 4;
    let out: { w: number; h: number; buf: Uint8Array<ArrayBuffer> } | null = null;
    if (n === done.bytes) {
      if (!this.readBuf || this.readBuf.length !== n + spare) this.readBuf = new Uint8Array(n + spare);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, done.pbo);
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, this.readBuf, 0, n);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      out = { w: done.w, h: done.h, buf: this.readBuf };
    }
    this.pbos.push({ pbo: done.pbo, bytes: done.bytes });
    return out;
  }

  /** The background a read-back 3D picture goes over (red, green, blue), or null: transparent. */
  backdrop(): [number, number, number] | null {
    const s = this.s;
    if (s.background === "transparent") return null;
    if (s.background === "green") return [0, 255, 0];
    const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(s.bgColor);
    return m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : [0, 0, 0];
  }

  /** The current picture's pixels (RGBA, straight alpha) for the Record tab. */
  avatarFrame(): { w: number; h: number; rgba: Uint8Array } {
    const W = this.out.width,
      H = this.out.height;
    const d = this.octx.getImageData(0, 0, W, H).data;
    return { w: W, h: H, rgba: new Uint8Array(d.buffer, d.byteOffset, d.byteLength) };
  }

  dispose() {
    this.halt();
    this.tracker.dispose();
    this.mic.stop();
    this.chat.close();
    for (const o of this.propObjs.values()) disposeProp(o);
    this.propObjs.clear();
    this.clearModel();
    if (this.renderer) {
      const gl = this.renderer.getContext() as WebGL2RenderingContext;
      for (const x of this.reads) {
        gl.deleteSync(x.fence);
        gl.deleteBuffer(x.pbo);
      }
      for (const b of this.pbos) gl.deleteBuffer(b.pbo);
    }
    this.reads = [];
    this.pbos = [];
    this.renderer?.dispose();
    this.renderer = null;
  }
}

let engine: Engine | null = null;
/** The one engine (made on first use). */
export function vtEngine(): Engine {
  return (engine ??= new Engine());
}
export const vtEngineIfAny = () => engine;
