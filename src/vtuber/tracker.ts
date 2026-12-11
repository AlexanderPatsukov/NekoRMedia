// The camera and MediaPipe: what the webcam sees, each frame, as a TrackFrame (face blendshapes and pose, both hands,
// the upper body). Runs in the WebView (WebAssembly, the GPU where it can), all on this PC. The three model files
// (~17 MB) are downloaded once, only after the user agrees, into the app's data folder.
import type { FaceLandmarker, HandLandmarker, PoseLandmarker } from "@mediapipe/tasks-vision";
import wasmLoaderPath from "@mediapipe/tasks-vision/vision_wasm_internal.js?url";
import wasmBinaryPath from "@mediapipe/tasks-vision/vision_wasm_internal.wasm?url";
// the hands worker is a module worker: it takes the ES-module build of the same WebAssembly
import wasmModuleLoader from "@mediapipe/tasks-vision/vision_wasm_module_internal.js?url";
import wasmModuleBinary from "@mediapipe/tasks-vision/vision_wasm_module_internal.wasm?url";
import { api, fileUrl, isTauri, onEvent } from "../backend";
import { status } from "../dialogs";
import { t } from "../i18n";
import { dialog, h, icon } from "../ui";
import { faceBox, headPos, nextCrop, uncrop, withPos, type Box, type Crop } from "./crop";
import { Enhancer, brightenTrack, type Enhance } from "./preproc";
import { handsOf, lms, poseOf, type FromWorker, type ToWorker } from "./mpres";
import type { FaceRaw, HandRaw, Lm, PoseRaw, TrackFrame } from "./solve";
import { handBox } from "./solve";
import { bodyFromFace, fromCut, nextCut, wholeModel, wholeToPose, type Cut, type WholeModel } from "./wholebody";
import type { FromBody, ToBody } from "./bodyworker";

const BASE = "https://storage.googleapis.com/mediapipe-models/";
export interface ModelFile {
  key: string;
  file: string;
  url: string;
  size: number;
  /** where it comes from, for the download dialog (MediaPipe's storage if not given) */
  host?: string;
}
export const MODELS: readonly ModelFile[] = [
  { key: "face", file: "face_landmarker.task", url: `${BASE}face_landmarker/face_landmarker/float16/1/face_landmarker.task`, size: 3758596 },
  { key: "hand", file: "hand_landmarker.task", url: `${BASE}hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task`, size: 7819105 },
  { key: "pose", file: "pose_landmarker_lite.task", url: `${BASE}pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task`, size: 5777746 },
];
export const MODELS_SIZE = MODELS.reduce((s, m) => s + m.size, 0);
/** The body's bigger model (asked for in the panel): elbows and wrists held better, at the frame's edge too. */
export const POSE_FULL: ModelFile = {
  key: "poseFull",
  file: "pose_landmarker_full.task",
  url: `${BASE}pose_landmarker/pose_landmarker_full/float16/1/pose_landmarker_full.task`,
  size: 9398198,
};

const modelsDir = () => (status?.dataDir ? `${status.dataDir}\\models` : null);
const modelPath = (file: string) => {
  const d = modelsDir();
  return d ? `${d}\\${file}` : null;
};

/** In the browser preview (no app around) the files come straight from their address, once agreed to. */
const browserAgreed = new Set<string>();

/** Whether these model files are in place (downloaded, or agreed to in the browser preview). */
export async function haveModels(list: readonly ModelFile[]): Promise<boolean> {
  if (!isTauri()) return list.every((m) => browserAgreed.has(m.key));
  const paths = list.map((m) => modelPath(m.file));
  if (paths.some((p) => !p)) return false;
  const ok = await api.filesExist(paths as string[]).catch(() => []);
  return ok.length === list.length && ok.every(Boolean);
}

export function modelsReady(): Promise<boolean> {
  return haveModels(MODELS);
}

/** Asks before the one-time download; resolves true once every model of `list` is in place. */
export function modelsDialog(list: readonly ModelFile[] = MODELS, text = t("vt.modelText")): Promise<boolean> {
  const total = list.reduce((s, m) => s + m.size, 0);
  return new Promise((resolve) => {
    let busy = false;
    let done = false;
    const bar = h("div", { class: "pbar-fill" });
    const line = h("div", { class: "q-msg" }, "");
    const prog = h("div", { class: "cut-dl", hidden: true }, h("div", { class: "pbar" }, bar), line);
    const mb = (b: number) => (b / 1048576).toFixed(1);
    const go = h("button", { class: "btn primary" }, icon("download", 14), t("vt.download", { mb: mb(total) })) as HTMLButtonElement;
    const cancel = h("button", { class: "btn" }, t("dlg.cancel"));
    let unlisten: (() => void) | null = null;
    const d = dialog(
      t("vt.modelTitle"),
      h(
        "div",
        { class: "form" },
        h("p", { style: "margin:0" }, text),
        h("p", { class: "keys-note", style: "margin:0" }, t("vt.modelSource"), " ", h("code", {}, list[0]?.host ?? "storage.googleapis.com/mediapipe-models")),
        prog,
      ),
      [cancel, go],
      () => {
        unlisten?.();
        if (busy) api.downloadCancel();
        resolve(done);
      },
    );
    cancel.addEventListener("click", () => d.close());
    go.addEventListener("click", async () => {
      if (!isTauri()) {
        for (const m of list) browserAgreed.add(m.key);
        done = true;
        d.close();
        return;
      }
      busy = true;
      go.disabled = true;
      prog.hidden = false;
      let before = 0;
      unlisten = await onEvent<{ received: number; total: number }>("download-progress", (e) => {
        const got = before + e.received;
        bar.style.width = `${((got / total) * 100).toFixed(1)}%`;
        line.textContent = `${mb(got)} / ${mb(total)} MB`;
      });
      try {
        for (const m of list) {
          const p = modelPath(m.file)!;
          const [has] = await api.filesExist([p]).catch(() => [false]);
          if (!has) await api.downloadFile(m.url, p, m.size);
          before += m.size;
        }
        busy = false;
        done = true;
        d.close();
      } catch (e) {
        busy = false;
        go.disabled = false;
        line.textContent = String(e);
      }
    });
  });
}

async function modelBytes(m: ModelFile): Promise<Uint8Array> {
  const src = isTauri() ? fileUrl(modelPath(m.file)!) : m.url;
  const res = await fetch(src);
  if (!res.ok) throw new Error(`${m.file}: ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

export type BodyModel = "lite" | "full" | WholeModel["key"];

export interface TrackerOpts {
  hands: boolean;
  body: boolean;
  enhance: Enhance;
  /** ask the webcam for brighter exposure */
  exposure: boolean;
  /** look at the face up close (a cut of the full picture around it) */
  crop: boolean;
  /** the body's model: "full" is bigger and surer of elbows and wrists; the others are whole-body keypoint models
   * (RTMW, ViTPose: see wholebody.ts) run apart from MediaPipe (each used once downloaded) */
  bodyModel: BodyModel;
}

/** The face's cut is scaled to this square for MediaPipe. */
const CROP_OUT = 448;

type FaceResult = ReturnType<FaceLandmarker["detectForVideo"]>;

/** MediaPipe's face result as ours; `map` takes its points to the whole picture's places. */
function faceOf(fr: FaceResult, map: (p: Lm[]) => Lm[], vw: number, vh: number): FaceRaw | null {
  if (!fr.faceLandmarks?.length) return null;
  const blend: Record<string, number> = {};
  for (const c of fr.faceBlendshapes?.[0]?.categories ?? []) blend[c.categoryName] = c.score;
  const points = map(lms(fr.faceLandmarks[0]));
  const m = fr.facialTransformationMatrixes?.[0]?.data;
  // the turn is MediaPipe's; the place comes from the points, the same whichever picture the face was found in
  return { blend, matrix: withPos(m ? Array.from(m) : null, headPos(points, vw, vh)), points, aspect: vw / vh };
}

export interface CameraInfo {
  deviceId: string;
  label: string;
}

export async function listDevices(kind: "videoinput" | "audioinput"): Promise<CameraInfo[]> {
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.kind === kind).map((d, i) => ({ deviceId: d.deviceId, label: d.label || `${kind === "videoinput" ? "Camera" : "Mic"} ${i + 1}` }));
  } catch {
    return [];
  }
}

/** The camera and the trackers. `onFrame` gets each result; nothing runs until `start`. */
export class Tracker {
  opts: TrackerOpts = { hands: true, body: true, enhance: "auto", exposure: true, crop: true, bodyModel: "lite" };
  readonly video: HTMLVideoElement;
  readonly enhancer = new Enhancer();
  private stream: MediaStream | null = null;
  private face: FaceLandmarker | null = null;
  /** a second face tracker for the cut (each keeps its own frame-to-frame tracking) */
  private faceCrop: FaceLandmarker | null = null;
  /** where the face's cut is (camera pixels), null: the whole picture */
  crop: Crop | null = null;
  private hand: HandLandmarker | null = null;
  private pose: PoseLandmarker | null = null;
  /** the hands and body in a worker (null: on this thread, as a fallback) */
  private worker: Worker | null = null;
  private workerBusy = false;
  private workerHands: HandRaw[] = [];
  private workerAt = 0;
  private bytes: { hand: Uint8Array; pose: Uint8Array } | null = null;
  /** where the hands and body run ("worker" or "main"), for the panel */
  handsOn = "";
  /** the body's model in use ("lite", "full" or a whole-body model's key), once loaded */
  poseModel = "";
  /** the whole-body model's worker (null: MediaPipe's body, in the hands worker) */
  private body: Worker | null = null;
  private bodyBusy = false;
  private bodyAt = 0;
  private bodyModelOn: WholeModel | null = null;
  /** where the whole-body model looks (camera pixels), and what it saw last (133 × x, y 0…1, score) */
  private bodyCut: Cut | null = null;
  private bodyPts: Float32Array | null = null;
  /** the whole-body model's place ("WebGPU" or "CPU") and its time a picture (ms), for the panel */
  bodyOn = "";
  bodyMs = 0;
  private loading: Promise<void> | null = null;
  private running = false;
  private n = 0;
  private lastTs = 0;
  private lastPose: PoseRaw | null = null;
  /** frames tracked per second, and the time a frame takes (ms) */
  fps = 0;
  ms = 0;
  delegate = "";
  /** the last raw result (for the overlay) */
  last: TrackFrame | null = null;
  onFrame: (f: TrackFrame) => void = () => {};
  onError: (e: unknown) => void = () => {};

  constructor() {
    this.video = document.createElement("video");
    this.video.muted = true;
    this.video.playsInline = true;
  }

  get active() {
    return this.running;
  }

  /** Loads the models (they must be on disk, see modelsReady/modelsDialog). */
  load(): Promise<void> {
    if (this.loading) return this.loading;
    this.loading = (async () => {
      const vision = await import("@mediapipe/tasks-vision");
      const fileset = { wasmLoaderPath, wasmBinaryPath };
      const full = this.opts.bodyModel === "full" && (await haveModels([POSE_FULL]));
      const wm = wholeModel(this.opts.bodyModel);
      const whole = wm && (await haveModels([wm])) ? wm : null;
      const [fb, hb, pb] = await Promise.all([MODELS[0], MODELS[1], full ? POSE_FULL : MODELS[2]].map(modelBytes));
      this.bytes = { hand: hb, pose: pb };
      this.poseModel = full ? "full" : "lite";
      // a whole-body model in its own worker; MediaPipe's body stays loaded, for when that fails
      if (whole) {
        try {
          const wasm = (await import("onnxruntime-web/ort-wasm-simd-threaded.jsep.wasm?url")).default;
          await this.startBody(whole, await modelBytes(whole), wasm);
          this.poseModel = whole.key;
        } catch (e) {
          this.onError(e);
        }
      }
      // the GPU when the WebView has WebGL2 for it; else the CPU (slower, the same results)
      const make = async <T>(f: (d: "GPU" | "CPU") => Promise<T>): Promise<T> => {
        try {
          const r = await f("GPU");
          this.delegate ||= "GPU";
          return r;
        } catch {
          this.delegate = "CPU";
          return f("CPU");
        }
      };
      // low thresholds: in the dark MediaPipe is less sure of what it does see, and the solver smooths the rest
      const faceOpts = (delegate: "GPU" | "CPU") =>
        vision.FaceLandmarker.createFromOptions(fileset, {
          baseOptions: { modelAssetBuffer: fb, delegate },
          runningMode: "VIDEO",
          numFaces: 1,
          outputFaceBlendshapes: true,
          outputFacialTransformationMatrixes: true,
          minFaceDetectionConfidence: 0.3,
          minFacePresenceConfidence: 0.3,
          minTrackingConfidence: 0.3,
        });
      this.face = await make(faceOpts);
      this.faceCrop = await make(faceOpts);
      if (!(await this.startWorker())) await this.handsHere(vision, make);
    })();
    this.loading.catch(() => (this.loading = null));
    return this.loading;
  }

  /** Loads the models again (another body model chosen); the camera goes on if it was on. */
  async reload(deviceId: string) {
    const was = this.running;
    this.dispose();
    if (was) await this.start(deviceId);
  }

  /** Opens the camera (`deviceId` "" for the default) and starts tracking. */
  async start(deviceId: string) {
    this.stop();
    await this.load();
    this.stream = await navigator.mediaDevices.getUserMedia({
      video: { deviceId: deviceId ? { exact: deviceId } : undefined, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
      audio: false,
    });
    const track = this.stream.getVideoTracks()[0];
    if (this.opts.exposure && track) void brightenTrack(track, true);
    this.video.srcObject = this.stream;
    await this.video.play();
    this.running = true;
    this.loop();
  }

  stop() {
    this.running = false;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.video.srcObject = null;
    this.last = null;
    this.lastPose = null;
    this.crop = null;
    this.bodyCut = null;
    this.bodyPts = null;
  }

  dispose() {
    this.stop();
    this.worker?.terminate();
    this.worker = null;
    this.workerBusy = false;
    this.face?.close();
    this.faceCrop?.close();
    this.faceCrop = null;
    this.hand?.close();
    this.pose?.close();
    this.face = this.hand = this.pose = null;
    this.body?.terminate();
    this.body = null;
    this.bodyBusy = false;
    this.bodyModelOn = null;
    this.bodyOn = "";
    this.loading = null;
    this.poseModel = "";
  }

  /** The hands and body trackers on this thread (when the worker could not start, or failed). */
  private async handsHere(
    vision: typeof import("@mediapipe/tasks-vision"),
    make: <T>(f: (d: "GPU" | "CPU") => Promise<T>) => Promise<T>,
  ) {
    const fileset = { wasmLoaderPath, wasmBinaryPath };
    const hb = this.bytes!.hand,
      pb = this.bytes!.pose;
    this.hand = await make((delegate) =>
      vision.HandLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetBuffer: hb, delegate },
        runningMode: "VIDEO",
        numHands: 2,
        minHandDetectionConfidence: 0.35,
        minHandPresenceConfidence: 0.35,
        minTrackingConfidence: 0.3,
      }),
    );
    this.pose = await make((delegate) =>
      vision.PoseLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetBuffer: pb, delegate },
        runningMode: "VIDEO",
        numPoses: 1,
        minPoseDetectionConfidence: 0.3,
        minPosePresenceConfidence: 0.3,
        minTrackingConfidence: 0.3,
      }),
    );
    this.handsOn = "main";
  }

  /** Starts the hands worker; false if it cannot (then they run here). */
  private startWorker(): Promise<boolean> {
    if (typeof Worker === "undefined" || typeof createImageBitmap === "undefined" || !this.bytes) return Promise.resolve(false);
    return new Promise((resolve) => {
      let w: Worker;
      try {
        w = new Worker(new URL("./handsworker.ts", import.meta.url), { type: "module" });
      } catch {
        resolve(false);
        return;
      }
      let settled = false;
      const fail = () => {
        if (settled) return;
        settled = true;
        w.terminate();
        resolve(false);
      };
      const timer = setTimeout(fail, 30000);
      w.onerror = () => {
        clearTimeout(timer);
        if (!settled) fail();
        else this.workerFailed();
      };
      w.onmessage = (ev: MessageEvent<FromWorker>) => {
        const m = ev.data;
        if (m.type === "ready") {
          clearTimeout(timer);
          settled = true;
          this.worker = w;
          this.handsOn = "worker";
          resolve(true);
        } else if (m.type === "error") {
          clearTimeout(timer);
          if (!settled) fail();
          else this.workerFailed();
        } else if (m.type === "result") {
          this.workerBusy = false;
          this.workerHands = m.hands;
          this.workerAt = performance.now();
          // (the whole-body model's, when it is on, is not the hands worker's to clear)
          if (m.pose !== undefined && !this.body) this.lastPose = m.pose;
          this.workerMs += (m.ms - this.workerMs) * 0.1;
        }
      };
      // copies: the bytes stay here for the fallback
      const abs = (u: string) => new URL(u, location.href).href;
      const hand = this.bytes!.hand.slice().buffer,
        pose = this.bytes!.pose.slice().buffer;
      const msg: ToWorker = { type: "init", hand, pose, loader: abs(wasmModuleLoader), binary: abs(wasmModuleBinary) };
      w.postMessage(msg, [hand, pose]);
    });
  }

  /** Starts the whole-body model's worker; throws if it cannot (then MediaPipe's body is used). */
  private startBody(m: WholeModel, bytes: Uint8Array, wasm: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const w = new Worker(new URL("./bodyworker.ts", import.meta.url), { type: "module" });
      let settled = false;
      const fail = (why: string) => {
        if (!settled) {
          settled = true;
          w.terminate();
          reject(new Error(`${m.key}: ${why}`));
        } else this.bodyFailed(why);
      };
      // a big model takes a while on the CPU
      const timer = setTimeout(() => fail("timed out"), 120000);
      w.onerror = (e) => {
        clearTimeout(timer);
        fail(e.message || "worker error");
      };
      w.onmessage = (ev: MessageEvent<FromBody>) => {
        const r = ev.data;
        if (r.type === "ready") {
          clearTimeout(timer);
          settled = true;
          this.body = w;
          this.bodyModelOn = m;
          this.bodyOn = r.delegate;
          resolve();
        } else if (r.type === "error") {
          clearTimeout(timer);
          fail(r.message);
        } else if (r.type === "result") {
          this.bodyBusy = false;
          this.bodyAt = performance.now();
          this.bodyMs += (r.ms - this.bodyMs) * 0.1;
          const cut = this.sentCut;
          const vw = this.video.videoWidth || 1280,
            vh = this.video.videoHeight || 720;
          if (!cut || !this.opts.body) return;
          this.bodyPts = fromCut(r.points, cut, m, vw, vh);
          this.lastPose = wholeToPose(this.bodyPts, vw / vh);
        }
      };
      const model = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      const msg: ToBody = { type: "init", model, kind: m.kind, w: m.w, h: m.h, wasm: new URL(wasm, location.href).href };
      w.postMessage(msg, [model]);
    });
  }

  /** the cut the picture in the body worker was made from */
  private sentCut: Cut | null = null;

  /** The whole-body model broke mid-way: MediaPipe's body takes over (in the hands worker, or here). */
  private bodyFailed(why: string) {
    this.body?.terminate();
    this.body = null;
    this.bodyBusy = false;
    this.bodyModelOn = null;
    this.bodyOn = "";
    this.poseModel = this.opts.bodyModel === "full" ? "full" : "lite";
    this.onError(new Error(why));
  }

  /** Hands the whole-body model the cut it should look at (its size), if it is free. */
  private toBody(img: HTMLCanvasElement, ts: number, face: FaceRaw | null, hands: HandRaw[], vw: number, vh: number) {
    const w = this.body,
      m = this.bodyModelOn;
    if (!w || !m || this.bodyBusy) return;
    const boxes: [number, number, number, number][] = hands.map((hd) => handBox(hd) as [number, number, number, number]);
    const fb = bodyFromFace(face?.points, vw / vh);
    if (fb) boxes.push(fb);
    // nothing to go by: the whole picture, until it finds someone
    const last0 = performance.now() - this.bodyAt < 500 ? this.bodyPts : null;
    if (!boxes.length && !last0) boxes.push([0, 0, 1, 1]);
    // what it saw last, while it is recent
    const last = performance.now() - this.bodyAt < 500 ? this.bodyPts : null;
    const cut = nextCut(this.bodyCut, last, boxes, vw, vh, m.w / m.h);
    this.bodyCut = cut;
    if (!cut) return;
    this.bodyBusy = true;
    // the picture is the enhancer's (its size may differ from the camera's)
    const sx = img.width / vw,
      sy = img.height / vh;
    createImageBitmap(img, Math.round(cut.x * sx), Math.round(cut.y * sy), Math.max(1, Math.round(cut.w * sx)), Math.max(1, Math.round(cut.h * sy)), {
      resizeWidth: m.w,
      resizeHeight: m.h,
      resizeQuality: "medium",
    }).then(
      (bitmap) => {
        if (this.body !== w) {
          bitmap.close();
          return;
        }
        this.sentCut = cut;
        const msg: ToBody = { type: "frame", bitmap, ts };
        w.postMessage(msg, [bitmap]);
      },
      () => (this.bodyBusy = false),
    );
  }

  /** time the worker takes for a picture (ms) */
  workerMs = 0;

  /** The worker broke mid-way: the hands and body move to this thread. */
  private workerFailed() {
    this.worker?.terminate();
    this.worker = null;
    this.workerBusy = false;
    this.workerHands = [];
    this.handsOn = "";
    void (async () => {
      try {
        const vision = await import("@mediapipe/tasks-vision");
        await this.handsHere(vision, async (f) => {
          try {
            return await f("GPU");
          } catch {
            return f("CPU");
          }
        });
      } catch (e) {
        this.onError(e);
      }
    })();
  }

  /** Hands the picture to the worker if it is free (the result comes with a later frame). */
  private toWorker(img: HTMLCanvasElement, ts: number) {
    const w = this.worker;
    if (!w || this.workerBusy || (!this.opts.hands && !(this.opts.body && !this.body))) return;
    this.workerBusy = true;
    const hands = this.opts.hands,
      body = this.opts.body && !this.body;
    createImageBitmap(img).then(
      (bitmap) => {
        if (this.worker !== w) {
          bitmap.close();
          return;
        }
        const msg: ToWorker = { type: "frame", bitmap, ts, hands, body };
        w.postMessage(msg, [bitmap]);
      },
      () => (this.workerBusy = false),
    );
  }

  private loop() {
    if (!this.running) return;
    const v = this.video as HTMLVideoElement & { requestVideoFrameCallback?: (cb: () => void) => number };
    const next = () => {
      if (!this.running) return;
      try {
        this.step();
      } catch (e) {
        this.onError(e);
      }
      this.loop();
    };
    // each new camera frame once; a timer where the WebView lacks it
    if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(next);
    else setTimeout(next, 1000 / 30);
  }

  private step() {
    if (!this.face || this.video.readyState < 2) return;
    const t0 = performance.now();
    // the trackers want a timestamp that always grows
    const ts = Math.max(this.lastTs + 1, Math.round(t0));
    this.lastTs = ts;
    this.enhancer.mode = this.opts.enhance;
    const vw = this.video.videoWidth,
      vh = this.video.videoHeight;
    const img = this.enhancer.process(this.video);
    // the face up close where it was last; the whole picture when there is no cut yet or the face left it
    let face: FaceRaw | null = null;
    const c = this.opts.crop ? this.crop : null;
    if (c && this.faceCrop) {
      const cut = this.enhancer.crop(this.video, c.sx, c.sy, c.size, CROP_OUT);
      face = faceOf(this.faceCrop.detectForVideo(cut, ts), (p) => uncrop(p, c, vw, vh), vw, vh);
    }
    if (!face) face = faceOf(this.face.detectForVideo(img, ts), (p) => p, vw, vh);
    const box = face ? faceBox(face.points) : null;
    const had = this.crop;
    this.crop = box && this.opts.crop ? nextCrop(this.crop, box, vw, vh) : null;
    if (this.crop && !had) this.enhancer.resetFace();
    let hands: HandRaw[] = [];
    if (this.worker) {
      // the worker's latest (a frame or so behind; dropped once old, as when it stalls)
      this.toWorker(img, ts);
      if (this.opts.hands && t0 - this.workerAt < 250) hands = this.workerHands;
      if (t0 - this.workerAt > 500) this.lastPose = null;
    } else {
      if (this.opts.hands && this.hand) hands = handsOf(this.hand.detectForVideo(img, ts));
      // the body every other frame (the arms move slower than the fingers; it saves time)
      if (this.opts.body && !this.body && this.pose && this.n % 2 === 0) this.lastPose = poseOf(this.pose.detectForVideo(img, ts));
    }
    if (this.body && this.opts.body) {
      this.toBody(img, ts, face, hands, vw, vh);
      if (t0 - this.bodyAt > 500) this.lastPose = null;
    }
    if (!this.opts.body) this.lastPose = null;
    this.n++;
    const f: TrackFrame = { t: t0 / 1000, face, hands, pose: this.lastPose };
    this.last = f;
    const dt = performance.now() - t0;
    this.ms += (dt - this.ms) * 0.1;
    this.fps += (1000 / Math.max(1, t0 - (this.prevT || t0 - 33)) - this.fps) * 0.1;
    this.prevT = t0;
    this.onFrame(f);
  }
  private prevT = 0;
}

/** Draws what the trackers see over the camera picture (face points, hand bones, the arms). */
/** `bodyOk` false: the body's points were not believed (drawn grey and dashed: a guess made of a hand, say). */
export function drawOverlay(ctx: CanvasRenderingContext2D, f: TrackFrame | null, w: number, hgt: number, mirror: boolean, cut?: Box | null, bodyOk = true) {
  if (!f) return;
  const X = (x: number) => (mirror ? 1 - x : x) * w,
    Y = (y: number) => y * hgt;
  ctx.save();
  if (cut) {
    // the face's close-up
    ctx.strokeStyle = "rgba(255,255,255,0.35)";
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.strokeRect(Math.min(X(cut.x), X(cut.x + cut.w)), Y(cut.y), cut.w * w, cut.h * hgt);
    ctx.setLineDash([]);
  }
  ctx.lineWidth = 2;
  if (f.face) {
    ctx.fillStyle = "rgba(120,220,255,0.8)";
    for (let i = 0; i < f.face.points.length; i += 3) {
      const p = f.face.points[i];
      ctx.fillRect(X(p.x) - 1, Y(p.y) - 1, 2, 2);
    }
  }
  const BONES = [0, 1, 1, 2, 2, 3, 3, 4, 0, 5, 5, 6, 6, 7, 7, 8, 5, 9, 9, 10, 10, 11, 11, 12, 9, 13, 13, 14, 14, 15, 15, 16, 13, 17, 17, 18, 18, 19, 19, 20, 0, 17];
  for (const hd of f.hands) {
    ctx.strokeStyle = hd.label === "Left" ? "rgba(255,170,80,0.9)" : "rgba(160,255,120,0.9)";
    ctx.beginPath();
    for (let i = 0; i < BONES.length; i += 2) {
      const a = hd.image[BONES[i]],
        b = hd.image[BONES[i + 1]];
      if (!a || !b) continue;
      ctx.moveTo(X(a.x), Y(a.y));
      ctx.lineTo(X(b.x), Y(b.y));
    }
    ctx.stroke();
  }
  if (f.pose) {
    ctx.strokeStyle = bodyOk ? "rgba(255,120,200,0.85)" : "rgba(200,200,200,0.45)";
    ctx.setLineDash(bodyOk ? [] : [5, 5]);
    ctx.beginPath();
    for (const [a, b] of [
      [11, 12],
      [11, 13],
      [13, 15],
      [12, 14],
      [14, 16],
      [11, 23],
      [12, 24],
    ]) {
      const p = f.pose.image[a],
        q = f.pose.image[b];
      if (!p || !q || (p.visibility ?? 1) < 0.4 || (q.visibility ?? 1) < 0.4) continue;
      ctx.moveTo(X(p.x), Y(p.y));
      ctx.lineTo(X(q.x), Y(q.y));
    }
    ctx.stroke();
  }
  ctx.restore();
}
