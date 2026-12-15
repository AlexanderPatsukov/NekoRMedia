// The Record tab, laid out like OBS: the preview on top, the chosen source's bar under it, and docks below: scenes,
// sources, the audio mixer, scene transitions and the controls; a status bar at the bottom, the settings in their own
// window. Sources (displays, cameras and windows) are set up once and shown in any scene; scenes switch live with a cut or a
// fade, and everything in the scene can be moved, sized, shown or hidden while recording or streaming.
// The work is done by src-tauri/src/capture.rs (one ffmpeg run) and capaudio.rs (the sound); capconfig.ts turns the
// settings into a run, capscene.ts draws the HUD layers and handles the mouse; this is the panel and the glue.
import { open } from "@tauri-apps/plugin-dialog";
import { register as registerShortcut, unregister as unregisterShortcuts } from "@tauri-apps/plugin-global-shortcut";
import { api, isTauri, type CamMode, type CapAudioSrc, type CapDevices, type CapPoll, type CapWindow, type CaptureConfig } from "./backend";
import {
  fpsOf,
  SERVICES,
  buildConfig,
  canvasOf,
  comboLabel,
  comboOf,
  cornerRect,
  dbToGain,
  displayOf,
  even,
  EMO_KEYS,
  EMOTE_KEYS,
  hotkeyList,
  isHud,
  isVideo,
  layoutOf,
  newLayer,
  newScene,
  newSource,
  normalizeSettings,
  pickEncoder,
  presetsOf,
  previewOf,
  recordPath,
  NO_CROP,
  canCrop,
  cropOf,
  cropTo,
  runSourceIds,
  sceneOf,
  sceneRun,
  setHotkey,
  sourceOf,
  sourceUsed,
  structureOf,
  usable,
  windowRect,
  avatarSize,
  type CapSettings,
  type Corner,
  type DestId,
  type HotkeyAction,
  type Layer,
  type LayerKind,
  type RecQuality,
  type RunLayout,
  type Scene,
  type Source,
  type SourceKind,
} from "./capconfig";
import { CURSORS, Planes, boxOf, dragTo, drawHud, drawSelection, hitHandle, imageFailed, imageOf, layoutText, onImageLoaded, viewIn, type Drag, type View } from "./capscene";
import { status } from "./dialogs";
import { editFileOutside, editingOutside, revealOutside, savePicture, stopOutside } from "./extedit";
import { fontFamilies } from "./fonts";
import { t, type I18nKey } from "./i18n";
import { importPaths, placeMedia } from "./media";
import { paintEditFile } from "./paint/editor";
import { rec } from "./recstate";
import { S, commit, emit, snapshot } from "./store";
import { vtEngine, vtEngineIfAny } from "./vtuber/engine";
import { ensureVtuber } from "./vtuber/panel";
import { askName, dialog, h, icon, select, showMenu, toast, type IconName, type MenuItem } from "./ui";

// ------------------------------------------------------------ settings

function loadSettings(): CapSettings {
  try {
    return normalizeSettings(JSON.parse(localStorage.getItem("nv.capture") ?? "{}"));
  } catch {
    return normalizeSettings({});
  }
}
const cs = loadSettings();
function save() {
  remember();
  try {
    localStorage.setItem("nv.capture", JSON.stringify(cs));
  } catch {}
}

// ------------------------------------------------------------ undo (the scenes, their layers and the sources)

const histOf = () => JSON.stringify({ sources: cs.sources, scenes: cs.scenes, background: cs.background, transition: cs.transition });
/** the state as last saved, and the states before (and after, once undone) */
let histNow = histOf();
const past: string[] = [];
const future: string[] = [];
let histAt = 0;
/** Saves of one quick run of changes (a slider dragged, a value typed) are one step. */
const HIST_MERGE = 600;

/** Notes a change for undo (on every save). */
function remember() {
  const s = histOf();
  if (s === histNow) return;
  const now = performance.now();
  if (now - histAt > HIST_MERGE || !past.length) {
    past.push(histNow);
    if (past.length > 100) past.shift();
  }
  histAt = now;
  histNow = s;
  future.length = 0;
}

export const captureCanUndo = () => past.length > 0;
export const captureCanRedo = () => future.length > 0;

/** Ctrl+Z (Ctrl+Y with `redo`) in the Record tab: the scenes, layers and sources as they were. */
export function captureUndo(redo = false) {
  if (drag || frozen()) return;
  const from = redo ? future : past,
    to = redo ? past : future;
  const s = from.pop();
  if (s === undefined) return;
  const was = histNow;
  const apply = (j: string) => {
    const o = JSON.parse(j) as Pick<CapSettings, "sources" | "scenes" | "background" | "transition">;
    cs.sources = o.sources;
    cs.scenes = o.scenes;
    cs.background = o.background;
    cs.transition = o.transition;
    if (!cs.scenes.some((x) => x.id === cs.scene)) cs.scene = cs.scenes[0]?.id ?? cs.scene;
    histNow = j;
  };
  if (!liveCheck(() => apply(s), () => apply(was))) {
    from.push(s);
    return;
  }
  to.push(was);
  histAt = 0;
  if (selected && !selLayer()) selected = null;
  renderAll();
  renderProps();
  sceneChanged();
}

// ------------------------------------------------------------ state

let root: HTMLElement;
let preview: HTMLCanvasElement;
let badgeEl: HTMLElement;
let srcBarEl: HTMLElement;
let scenesEl: HTMLElement;
let sourcesEl: HTMLElement;
let mixerEl: HTMLElement;
let transEl: HTMLElement;
let ctlEl: HTMLElement;
let statusEl: HTMLElement;
let shown = false;
let devices: CapDevices | null = null;
/** the open windows (asked again whenever a list of them is about to show: windows come and go) */
let windows: CapWindow[] = [];
/** sources the running capture lost (a window closed or not open), by id */
let lostIds = new Set<string>();
let lastWindowLook = 0;
const camModes = new Map<string, CamMode[]>();
let keysSaved = new Set<string>();
let lastSeq = 0;
let timer = 0;
/** the preview's pictures are asked for once a screen refresh (see `frameStep`) */
let frameRaf = 0;
let fetchingFrame = false;
let busy = false;
let lastPoll: CapPoll | null = null;
const meters = new Map<string, HTMLElement>();
/** the run that is on: what it records and sends */
let live: { record: string | null; streams: DestId[] } | null = null;
/** the running capture (preview or live): what it was started with, what it can show, the HUD set on screen */
interface Run {
  cfg: CaptureConfig;
  layout: RunLayout;
  set: 0 | 1;
}
let run: Run | null = null;
/** a scene change being prepared here, and a moment after it is handed over (until the poll sees it) */
let switching = false;
let switchGrace = 0;
let wasSwitching = false;
let restartTimer = 0;
let topBadge: HTMLElement | null = null;
let selected: string | null = null;
/** when the run began (its first moments are not taken for a failure) */
let previewSince = 0;
let lastFrame: ImageBitmap | null = null;
/** the preview's pictures shown a second (counted over each second: when it began, how many since, the last count) */
let previewRate = { since: 0, n: 0, fps: 0 };
let drag: Drag | null = null;
let families: string[] = [];
let familiesAsked = false;
const thumbs = new Map<number, HTMLImageElement>();
/** the floating Properties window, when open */
let props: { close: () => void; body: HTMLElement; title: HTMLElement } | null = null;

const encoders = () => status?.encoders ?? [];
const planes = new Planes((k, png) => api.captureHud(k, png));

export function captureActive() {
  return shown;
}

const scene = () => sceneOf(cs);
const selLayer = () => scene().layers.find((l) => l.id === selected) ?? null;
/** the canvas: the live run's (it cannot change while it goes on), else the settings' */
const canvasNow = () => (live && run ? { w: run.cfg.width, h: run.cfg.height } : canvasOf(cs, devices));
const planesIn = (cfg: CaptureConfig) => (cfg.hud ? cfg.slots.length + 1 : 0);
/** the fast GPU path is running: nothing in the scene changes until it stops */
const frozen = () => !!live && lastPoll?.running === true && lastPoll.liveEdit === false;
const switchBusy = () => switching || !!lastPoll?.switching || performance.now() < switchGrace;

// ------------------------------------------------------------ names

function sourceLabel(src: Source | null): string {
  if (!src) return t("cap.noDevice");
  if (src.name) return src.name;
  const n = cs.sources.filter((x) => x.kind === src.kind).indexOf(src) + 1;
  if (src.kind === "window") return src.title || t("cap.src.window", { n });
  if (src.kind === "avatar") return t("cap.src.avatar", { n });
  return src.kind === "screen" ? t("cap.src.screen", { n }) : src.device || t("cap.src.camera", { n });
}

function layerLabel(l: Layer): string {
  if (l.name) return l.name;
  if (isVideo(l)) return sourceLabel(sourceOf(cs, l.src));
  if (l.kind === "image") return l.path ? (l.path.split(/[\\/]/).pop() ?? t("cap.l.image")) : t("cap.l.image");
  if (l.kind === "text") return (l.text ?? "").split("\n")[0].slice(0, 40) || t("cap.l.text");
  return t(`cap.l.${l.kind}` as I18nKey);
}

const sceneLabel = (sc: Scene) => sc.name || t("cap.sceneN", { n: cs.scenes.indexOf(sc) + 1 });

// ------------------------------------------------------------ running

/** Restarts the preview after a change to what it runs (not while recording or streaming). */
function schedulePreview() {
  save();
  if (!shown || live || !isTauri()) return;
  clearTimeout(restartTimer);
  restartTimer = window.setTimeout(() => void startPreview(), 250);
}

/** How the run shows the scene now (null without a run). */
function current() {
  return run ? sceneRun(scene(), run.layout, run.cfg.width, run.cfg.height) : null;
}

let placeQueued = false;
/** Sends where each source shows (once a frame at most). */
function pushPlace() {
  if (!run || !isTauri() || placeQueued) return;
  placeQueued = true;
  requestAnimationFrame(() => {
    placeQueued = false;
    const r = current();
    if (r && run) void api.capturePlace({ slots: r.slots, set: run.set }).catch(() => {});
    syncAvatar();
  });
}

/** Sends the HUD pictures that changed to the set on screen. */
function pushPlanes() {
  if (!run || !isTauri() || !run.cfg.hud) return;
  const r = current()!;
  planes.request(r.groups, scene().layers, run.cfg.width, run.cfg.height, run.set * planesIn(run.cfg));
}

/** Starts a run: the HUD pictures first, so it begins with them. */
async function startRun(cfg: CaptureConfig) {
  const layout = layoutOf(cfg, runSourceIds(cs, devices));
  const r = sceneRun(scene(), layout, cfg.width, cfg.height);
  planes.reset();
  if (cfg.hud) await planes.now(r.groups, scene().layers, cfg.width, cfg.height, 0).catch(() => {});
  await api.captureStart(cfg);
  run = { cfg, layout, set: 0 };
  syncAvatar();
  if (cfg.sources.some((x) => x.kind === "avatar")) pushAvatar();
  previewSince = performance.now();
  lostIds = new Set();
}

/** The frame rates a recording or stream can have (OBS's common ones and high-refresh screens'). */
const FPS_CHOICES = ["24", "25", "30", "48", "50", "60", "72", "90", "100", "120", "144", "165", "240"];

/** The avatar's frames a second in a run: the fastest avatar source's, the run's at most. */
function avatarRateOf(cfg: CaptureConfig): number {
  const a = cfg.sources.map((x) => (x.kind === "avatar" ? x.fps || 60 : 0)).filter((x) => x > 0);
  return Math.max(1, Math.min(cfg.fps, a.length ? Math.max(...a) : 60));
}

let avatarPushing = false;
/** ends `pushAvatar`'s sending (set while it sends) */
let avatarStop: (() => void) | null = null;

/** Whether the scene on screen (or `also`, the one a change is going to) shows the avatar. */
function avatarShown(also?: Scene): boolean {
  return [scene(), also].some((sc) => sc?.layers.some((l) => l.kind === "avatar" && l.visible));
}

/**
 * The avatar drawn for the run only while a scene on screen shows it: hidden (its eye off) or in no scene shown, the
 * VTuber tab draws nothing for it and nothing is sent (the run keeps its last picture, unseen). Its sending ends with
 * a run without it.
 */
function syncAvatar(also?: Scene) {
  if (!avatarPushing) return;
  if (!run || !run.cfg.sources.some((x) => x.kind === "avatar")) return void avatarStop?.();
  vtEngine().use("record", avatarShown(also));
}
/**
 * Sends the VTuber tab's picture while the run has the avatar: each one as soon as it is drawn, at the run's rate (at
 * most 60 a second, however often the screen refreshes; one at a time, never queued). They go through a local
 * WebSocket: through `invoke` each 3.6 MB picture crawled on Windows, so the recording got the avatar in jerks and the
 * tab itself drew it slowly while it was busy with them (`invoke` stays the way when the socket cannot be opened). A 3D
 * avatar is not sent as pictures: its model and poses go through a socket of their own and the app draws it on the
 * graphics card itself (the tab then draws it only while it is shown); without that socket its picture is read back
 * from the GPU without waiting for it (`readStart`/`readTake`).
 */
function pushAvatar() {
  if (avatarPushing || !isTauri()) return;
  avatarPushing = true;
  ensureVtuber();
  const e = vtEngine();
  let busy = false;
  let next = 0;
  let buf: Uint8Array<ArrayBuffer> | null = null;
  // the socket once it is open (null: through invoke), and the one being opened (closed when it stops)
  let ws: WebSocket | null = null;
  let sock: WebSocket | null = null;
  // the same for a 3D avatar's model and poses; whether the app has none of the model yet, and whether it draws it now
  let ws3: WebSocket | null = null;
  let sock3: WebSocket | null = null;
  let fresh = true;
  let posed = false;
  void api
    .captureAvatarSocket()
    .then(([port, key]) => {
      if (!avatarPushing || e.onFrame !== onFrame) return;
      const s = new WebSocket(`ws://127.0.0.1:${port}/avatar?t=${encodeURIComponent(key)}`);
      sock = s;
      s.onopen = () => {
        if (sock === s) ws = s;
      };
      s.onclose = s.onerror = () => {
        if (ws === s) ws = null;
      };
      const s3 = new WebSocket(`ws://127.0.0.1:${port}/avatar3d?t=${encodeURIComponent(key)}`);
      sock3 = s3;
      s3.onopen = () => {
        if (sock3 !== s3) return;
        ws3 = s3;
        fresh = true;
      };
      s3.onclose = s3.onerror = () => {
        if (ws3 !== s3) return;
        ws3 = null;
        posed = e.posing = false;
      };
    })
    .catch(() => {});
  /** sends a picture in `b`'s first w×h×4 bytes with what Rust needs after it: its size, whether its rows come bottom
   * first, and the background it goes over (none: transparent) */
  const send = (s: WebSocket, b: Uint8Array<ArrayBuffer>, w: number, h: number, flipped: boolean, bg: [number, number, number] | null) => {
    const n = w * h * 4;
    const dv = new DataView(b.buffer, b.byteOffset + n, 16);
    dv.setUint32(0, w, true);
    dv.setUint32(4, h, true);
    dv.setUint32(8, flipped ? 1 : 0, true);
    dv.setUint8(12, bg?.[0] ?? 0);
    dv.setUint8(13, bg?.[1] ?? 0);
    dv.setUint8(14, bg?.[2] ?? 0);
    dv.setUint8(15, bg ? 255 : 0);
    s.send(b.subarray(0, n + 16));
  };
  const stop = () => {
    avatarPushing = false;
    avatarStop = null;
    e.onFrame = null;
    e.use("record", false);
    if (ws) ws.send(new Uint8Array(16)); // a width of 0: forget it
    sock?.close();
    ws = sock = null;
    // (the app forgets the 3D model when its socket closes)
    sock3?.close();
    ws3 = sock3 = null;
    posed = e.posing = false;
    void api.captureAvatar(new Uint8Array(0), 0, 0).catch(() => {});
  };
  avatarStop = stop;
  const onFrame = () => {
    if (!run || !run.cfg.sources.some((x) => x.kind === "avatar")) return stop();
    // (the VTuber tab draws it for itself: nothing goes to the run while no scene on screen shows it)
    if (!avatarShown()) return;
    e.recordFps = avatarRateOf(run.cfg);
    // at the avatar's rate (the VTuber tab draws on each screen refresh, 144 a second on some: the rest would only be
    // sent to be dropped)
    const now = performance.now();
    const due = now >= next - 1;
    if (ws3 && e.canPose && lastPoll?.running && lastPoll.stats?.gpu) {
      // a 3D avatar: its pose, drawn by the app on the graphics card (a model still on its way first: the poses wait
      // for it); a canvas built on the processor has no one to draw it, so there the page draws it as before
      e.posing = true;
      if (!due || ws3.bufferedAmount > 1 << 20) return;
      next = Math.max(next + 1000 / e.recordFps, now);
      for (const m of e.pose(fresh)) ws3.send(m);
      fresh = false;
      posed = true;
      return;
    }
    if (posed && ws3) ws3.send(e.poseForget());
    posed = e.posing = false;
    if (ws && e.canRead) {
      // a 3D avatar: read back without waiting for the GPU, started at its rate even while the last picture is still
      // on its way to Rust (waiting for that as well let only every other picture through: 30 a second of 60)
      if (due && !e.readBusy && e.readStart()) next = Math.max(next + 1000 / e.recordFps, now);
      // the newest picture read back meanwhile, once the socket has sent the one before
      if (ws.bufferedAmount === 0) {
        const got = e.readTake(16);
        if (got) send(ws, got.buf, got.w, got.h, true, e.backdrop());
      }
      return;
    }
    if (!due || (ws ? ws.bufferedAmount > 0 : busy)) return;
    next = Math.max(next + 1000 / e.recordFps, now);
    const f = e.avatarFrame();
    if (ws) {
      const n = f.rgba.length;
      if (!buf || buf.length !== n + 16) buf = new Uint8Array(n + 16);
      buf.set(f.rgba);
      send(ws, buf, f.w, f.h, false, null);
      return;
    }
    busy = true;
    void api
      .captureAvatar(f.rgba, f.w, f.h)
      .catch(() => {})
      .finally(() => (busy = false));
  };
  e.onFrame = onFrame;
  if (run) e.recordFps = avatarRateOf(run.cfg);
  e.use("record", avatarShown());
}

async function startPreview() {
  if (!shown || live || !devices) return;
  const cfg = buildConfig(cs, devices, { record: null, streams: [] }, encoders());
  if (!cfg.slots.length && !cfg.hud) {
    await api.captureIdle().catch(() => {});
    run = null;
    dropFrame();
    await applyAudio();
    return;
  }
  try {
    await startRun(cfg);
  } catch (e) {
    run = null;
    toast(String(e), "error");
  }
  renderSources();
}

/** After a change to the scene: saved, redrawn, sent; the preview restarts when what it runs changed. */
function sceneChanged() {
  save();
  paint();
  if (!live && shown && devices && isTauri()) {
    const want = buildConfig(cs, devices, { record: null, streams: [] }, encoders());
    if (!run || structureOf(want) !== structureOf(run.cfg)) schedulePreview();
  }
  pushPlace();
  pushPlanes();
}

/** While live: makes a change, and takes it back when the run could not show it (it needs a restart). */
function liveCheck(change: () => void, undo: () => void): boolean {
  if (!live || !run) {
    change();
    return true;
  }
  const before = new Set(current()!.missing);
  change();
  if (current()!.missing.some((id) => !before.has(id))) {
    undo();
    toast(t("cap.needsRestart"));
    return false;
  }
  return true;
}

/** Shows another scene: its HUD pictures go to the set not on screen, then it changes over with the transition. */
async function switchScene(id: string) {
  if (id === cs.scene || switchBusy()) return;
  const sc = sceneOf(cs, id);
  if (frozen()) {
    toast(t("cap.fastFixed"));
    return;
  }
  if (!run || !isTauri()) {
    cs.scene = sc.id;
    selected = null;
    renderAll();
    sceneChanged();
    return;
  }
  switching = true;
  renderScenes();
  try {
    const r = sceneRun(sc, run.layout, run.cfg.width, run.cfg.height);
    const back = (run.set ^ 1) as 0 | 1;
    if (run.cfg.hud) await planes.now(r.groups, sc.layers, run.cfg.width, run.cfg.height, back * planesIn(run.cfg));
    // drawn through the change when either scene shows it
    syncAvatar(sc);
    await api.captureSwitch({ slots: r.slots, set: back }, cs.transition);
    switchGrace = performance.now() + 250;
    run.set = back;
    cs.scene = sc.id;
    selected = null;
    save();
    if (live && r.missing.length) toast(t("cap.needsRestart"));
  } catch (e) {
    toast(String(e), "error");
  } finally {
    switching = false;
    // (once the old scene has faded out)
    setTimeout(() => syncAvatar(), cs.transition.kind === "fade" ? cs.transition.ms : 0);
    renderAll();
    paint();
    if (!live) sceneChanged();
  }
}

function audioSrc(a: CapSettings["mic"]): CapAudioSrc | null {
  return a.on ? { id: a.id || null, gain: dbToGain(a.gain), muted: a.muted } : null;
}

async function applyAudio() {
  if (live || !isTauri()) return;
  try {
    await api.captureAudio(audioSrc(cs.mic), audioSrc(cs.system));
  } catch {}
}

async function loadDevices() {
  if (!isTauri()) return;
  busy = true;
  renderControls();
  try {
    devices = await api.captureDevices();
    keysSaved = new Set(await api.streamKeys());
    camModes.clear();
    thumbs.clear();
  } catch (e) {
    toast(String(e), "error");
  }
  busy = false;
  renderAll();
}

async function loadWindows() {
  if (!isTauri()) return;
  try {
    windows = await api.captureWindows();
  } catch {}
  lastWindowLook = performance.now();
}

/** "[chrome.exe] Title", as a window is listed to choose from. */
const windowLabel = (w: CapWindow) => `${w.exe ? `[${w.exe}] ` : ""}${w.title}${w.minimized ? ` (${t("cap.minimized")})` : ""}`;

/** The open window a source shows now: by its title, else (the title changed) one of its program's (as the backend finds it). */
const windowOf = (src: Source) =>
  windows.find((w) => w.title === src.title) ??
  (src.exe ? (windows.find((w) => !w.minimized && w.exe.toLowerCase() === src.exe.toLowerCase()) ?? (src.game || !src.gdi ? windows.find((w) => w.exe.toLowerCase() === src.exe.toLowerCase()) : undefined)) : undefined) ??
  null;

/** What the run says it lost (a window closed): warned about once each; while only previewing, a lost window that is
 * open again is picked up by a restart. */
async function checkLost(p: CapPoll) {
  if (!run) return;
  const now = (p.stats?.lost ?? []).map((i) => run!.layout.sources[i]).filter((id): id is string => !!id);
  const fresh = now.filter((id) => !lostIds.has(id));
  if (fresh.length) {
    for (const id of fresh) lostIds.add(id);
    if (live) {
      for (const id of fresh) {
        const src = sourceOf(cs, id);
        if (src) toast(t(src.kind === "window" ? "cap.windowLostToast" : "cap.deviceLostToast", { name: sourceLabel(src) }), "error");
      }
    }
    renderSources();
    renderProps();
  }
  if (!live && shown && lostIds.size && performance.now() - lastWindowLook > 2000) {
    await loadWindows();
    const back = [...lostIds].some((id) => {
      const src = sourceOf(cs, id);
      const w = src?.kind === "window" ? windowOf(src) : null;
      return !!w && !w.minimized;
    });
    if (back) schedulePreview();
  }
}

async function modesOf(device: string) {
  if (!device || camModes.has(device) || !isTauri()) return;
  camModes.set(device, []);
  try {
    camModes.set(device, await api.captureCameraModes(device));
  } catch {}
  renderProps();
}

/** Starts recording and/or streaming (in place of what runs now; a recording that runs is finished first). */
async function goLive(want: { record: boolean; streams: DestId[] }) {
  if (busy) return;
  if (!devices) await loadDevices();
  if (!devices) return;
  for (const id of want.streams) {
    if (!keysSaved.has(id)) {
      toast(t("cap.noKey", { name: SERVICES[id].name }), "error");
      openSettings("stream");
      return;
    }
  }
  const anything = scene().layers.some((l) => l.visible && (!isVideo(l) || usable(sourceOf(cs, l.src)!, devices))) || cs.mic.on || cs.system.on;
  if ((want.record || want.streams.length) && !anything) {
    toast(t("cap.nothing"), "error");
    return;
  }
  busy = true;
  renderControls();
  try {
    // a recording that goes on (a stream added or taken away) is split into parts that follow on the timeline
    const continuing = !!live?.record && want.record;
    if (live?.record) await finishRecording();
    if (!continuing) rec.onTimeline = false;
    const folder = cs.folder || status?.recordingsDir || "";
    const recordTo = want.record ? recordPath(folder, new Date(), cs.noSpaces) : null;
    const cfg = buildConfig(cs, devices, { record: recordTo, streams: want.streams }, encoders());
    if (!want.record && !want.streams.length) {
      live = null;
      rec.recording = rec.streaming = false;
      await applyAudio();
      await startPreview();
      return;
    }
    await applyAudioForLive();
    await startRun(cfg);
    live = { record: recordTo, streams: want.streams };
    rec.recording = !!recordTo;
    rec.streaming = want.streams.length > 0;
    if (recordTo && cs.toTimeline && !rec.onTimeline) {
      rec.onTimeline = true;
      rec.start = S.time;
    } else if (!recordTo) rec.onTimeline = false;
    rec.elapsed = 0;
    ensurePolling();
  } catch (e) {
    const m = String(e);
    toast(m.startsWith("nokey:") ? t("cap.noKey", { name: SERVICES[m.slice(6) as DestId]?.name ?? m.slice(6) }) : m, "error");
    live = null;
    run = null;
    rec.recording = rec.streaming = false;
  } finally {
    busy = false;
    renderAll();
    document.dispatchEvent(new CustomEvent("nv:recTick"));
  }
}

/** The sound devices must be open before a run with sound starts (they may be closed when the tab was not shown). */
async function applyAudioForLive() {
  if (!isTauri()) return;
  try {
    await api.captureAudio(audioSrc(cs.mic), audioSrc(cs.system));
  } catch {}
}

/** Stops the run; the recording is closed, made into MP4 and (if asked) put on the timeline. */
async function stopAll() {
  if (busy) return;
  busy = true;
  renderControls();
  try {
    if (live?.record) await finishRecording();
    else await api.captureStop(false);
  } finally {
    live = null;
    run = null;
    rec.recording = rec.streaming = false;
    rec.onTimeline = false;
    busy = false;
    renderAll();
    document.dispatchEvent(new CustomEvent("nv:recTick"));
    if (shown) {
      await applyAudio();
      await startPreview();
    } else await api.captureIdle().catch(() => {});
  }
}

async function finishRecording() {
  const r = await api.captureStop(cs.format === "mp4");
  if (r.error) toast(r.error, "error");
  if (!r.file) return;
  if (rec.onTimeline) {
    const before = snapshot();
    const items = await importPaths([r.file]);
    if (items.length) {
      const made = placeMedia(items[0], rec.start);
      S.selClips = new Set(made.map((c) => c.id));
      commit(before);
      emit("selection", "project");
      // a later part (recording restarted to add a stream) follows on
      rec.start += items[0].duration;
    }
    toast(t("cap.onTimeline", { name: r.file.split(/[\\/]/).pop() ?? r.file }));
  } else {
    toast(t("cap.saved", { path: r.file }), "info", { label: t("cap.showFile"), run: () => void api.reveal(r.file!) });
  }
}

// ------------------------------------------------------------ polling

function ensurePolling() {
  if (!frameRaf && isTauri()) frameRaf = requestAnimationFrame(frameStep);
  if (timer) return;
  timer = window.setInterval(() => void tick(), 66);
}

/**
 * The preview's latest picture, asked for at every screen refresh while the tab shows: each one is drawn as soon as it
 * comes. (Fetched with the 66 ms poll, one now and then came too late for its poll and was skipped by the next one,
 * the one before staying twice as long: the pictures come 15 times a second, unevenly.)
 */
function frameStep() {
  frameRaf = 0;
  if (!shown) return;
  frameRaf = requestAnimationFrame(frameStep);
  // (none comes while the graphics card draws the preview into the window)
  if (fetchingFrame || nativeView()) return;
  fetchingFrame = true;
  void fetchFrame()
    .catch(() => {})
    .finally(() => (fetchingFrame = false));
}

async function fetchFrame() {
  const buf = await api.captureFrame(lastSeq);
  if (buf.byteLength <= 8 || !shown) return;
  const head = new DataView(buf, 0, 8);
  lastSeq = head.getUint32(0, true) + head.getUint32(4, true) * 2 ** 32;
  const bmp = await createImageBitmap(new Blob([new Uint8Array(buf, 8)], { type: "image/jpeg" }));
  if (!shown) return bmp.close();
  lastFrame?.close();
  lastFrame = bmp;
  const now = performance.now();
  previewRate.n++;
  if (now - previewRate.since >= 1000) {
    previewRate = { since: now, n: 0, fps: now - previewRate.since < 2000 ? (previewRate.n * 1000) / (now - previewRate.since) : 0 };
  }
  paint();
}

let ticking = false;
let lastClock = 0;
async function tick() {
  if (ticking) return;
  if (!shown && !live) {
    clearInterval(timer);
    timer = 0;
    return;
  }
  ticking = true;
  try {
    // a clock in a text layer: its picture is sent again when the minute turns (unchanged ones are skipped)
    if (Date.now() - lastClock > 1000) {
      lastClock = Date.now();
      pushPlanes();
    }
    if (!isTauri()) return;
    const p = await api.capturePoll();
    lastPoll = p;
    // what changed during a scene change was overwritten by it: sent again
    if (wasSwitching && !p.switching) {
      pushPlace();
      pushPlanes();
      renderScenes();
    }
    wasSwitching = p.switching;
    await checkLost(p);
    if (live) {
      rec.elapsed = p.elapsed;
      if (rec.onTimeline) document.dispatchEvent(new CustomEvent("nv:recTick"));
      if (!p.running && !busy) {
        // ffmpeg stopped by itself: keep what was recorded and say why
        const why = p.stats?.messages.slice(-1)[0] ?? "";
        toast(t("cap.ended", { why }), "error");
        await stopAll();
      }
    } else if (run && !p.running && !switching && performance.now() > previewSince + 1500) {
      // the preview's ffmpeg stopped (it could not start, or a device went): no frozen picture, and say why
      run = null;
      dropFrame();
      const why = p.stats?.messages.slice(-1)[0] ?? "";
      toast(t("cap.previewEnded", { why }), "error");
    }
    // (the pictures themselves: `frameStep`) a new run numbers them from 1 again
    if (p.frameSeq < lastSeq) lastSeq = 0;
    updateLive(p);
    // the window's preview follows the panel (and starts or ends with the run): drawn again when that changed
    if (nativeView() !== (viewSent !== "" && viewSent !== "null")) paint();
    else syncView();
  } catch {
  } finally {
    ticking = false;
  }
}

function dropFrame() {
  lastFrame?.close();
  lastFrame = null;
  paint();
}

// ------------------------------------------------------------ the preview and the mouse

let view: View = { x: 0, y: 0, w: 1, h: 1 };

function thumbOf(index: number): HTMLImageElement | null {
  const s = devices?.screens.find((x) => x.index === index);
  if (!s?.thumb) return null;
  let img = thumbs.get(index);
  if (!img) {
    img = new Image();
    img.onload = () => paint();
    img.src = `data:image/jpeg;base64,${s.thumb}`;
    thumbs.set(index, img);
  }
  return img.complete && img.naturalWidth ? img : null;
}

/** Whether a layer can show at all (a video layer needs its device). */
const showable = (l: Layer) => !isVideo(l) || usable(sourceOf(cs, l.src) ?? newSource("camera"), devices);

/** The preview: the capture's picture, or (before it comes) the scene drawn here; the selection on top. */
function paint() {
  if (!preview) return;
  const r = preview.getBoundingClientRect();
  const dpr = devicePixelRatio || 1;
  const pw = Math.max(1, Math.round(r.width * dpr)),
    ph = Math.max(1, Math.round(r.height * dpr));
  if (preview.width !== pw || preview.height !== ph) {
    preview.width = pw;
    preview.height = ph;
  }
  const g = preview.getContext("2d")!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = "#0d0d0d";
  g.fillRect(0, 0, r.width, r.height);
  const cv = canvasNow();
  view = viewIn(r.width, r.height, cv.w, cv.h);
  const now = new Date();
  g.imageSmoothingQuality = "medium";
  const native = nativeView();
  if (native) {
    // the graphics card's picture shows through here (see `syncView`)
    g.clearRect(view.x, view.y, view.w, view.h);
  } else if (lastFrame) {
    g.drawImage(lastFrame, view.x, view.y, view.w, view.h);
  } else {
    // the scene as it will look: the background, the displays' snapshots, camera boxes, the HUD layers
    g.fillStyle = cs.background;
    g.fillRect(view.x, view.y, view.w, view.h);
    g.save();
    g.beginPath();
    g.rect(view.x, view.y, view.w, view.h);
    g.clip();
    for (const l of scene().layers) {
      if (!l.visible || !showable(l)) continue;
      const src = sourceOf(cs, l.src);
      if (l.kind === "screen" && src) {
        const b = boxOf(l, view, cv.w, cv.h);
        const d = displayOf(src, devices);
        const img = d ? thumbOf(d.index) : null;
        const [cl, ct, cr, cb] = cropOf(l);
        if (img) g.drawImage(img, cl * img.naturalWidth, ct * img.naturalHeight, Math.max(1, (1 - cl - cr) * img.naturalWidth), Math.max(1, (1 - ct - cb) * img.naturalHeight), b.x, b.y, b.w, b.h);
        else {
          g.fillStyle = "#26303a";
          g.fillRect(b.x, b.y, b.w, b.h);
        }
      } else if (l.kind === "avatar" && vtEngineIfAny()?.running) {
        // the VTuber tab's picture as it is now
        const b = boxOf(l, view, cv.w, cv.h);
        const o = vtEngineIfAny()!.out;
        const k = Math.min(b.w / o.width, b.h / o.height);
        g.drawImage(o, b.x + (b.w - o.width * k) / 2, b.y + (b.h - o.height * k) / 2, o.width * k, o.height * k);
      } else if (l.kind === "camera" || l.kind === "window" || l.kind === "avatar") {
        const b = boxOf(l, view, cv.w, cv.h);
        g.fillStyle = "#33383f";
        g.beginPath();
        if (l.circle) g.ellipse(b.x + b.w / 2, b.y + b.h / 2, b.w / 2, b.h / 2, 0, 0, Math.PI * 2);
        else g.rect(b.x, b.y, b.w, b.h);
        g.fill();
        g.fillStyle = "#9aa3ad";
        g.font = "600 12px Inter Variable, sans-serif";
        g.textAlign = "center";
        g.textBaseline = "middle";
        g.fillText(layerLabel(l), b.x + b.w / 2, b.y + b.h / 2, b.w - 8);
      } else {
        g.save();
        g.translate(view.x, view.y);
        g.scale(view.w / cv.w, view.h / cv.h);
        drawHud(g, l, cv.w, cv.h, now);
        g.restore();
      }
    }
    g.restore();
  }
  const sel = selLayer();
  if (sel && drag && isHud(sel) && (lastFrame || native)) {
    // the capture's picture lags a little behind a drag: show the layer where it is now
    g.save();
    g.globalAlpha = 0.85;
    g.translate(view.x, view.y);
    g.scale(view.w / cv.w, view.h / cv.h);
    drawHud(g, sel, cv.w, cv.h, now);
    g.restore();
  }
  if (sel?.kind === "text") {
    // its size follows the words
    const g2 = new OffscreenCanvas(1, 1).getContext("2d")!;
    layoutText(g2, sel, cv.w, cv.h, now);
  }
  if (sel && sel.visible) drawSelection(g, sel, view, cv.w, cv.h, drag?.guides ?? null);
  syncView();
}

function pointAt(e: MouseEvent) {
  const r = preview.getBoundingClientRect();
  const px = e.clientX - r.left,
    py = e.clientY - r.top;
  return { px, py, fx: (px - view.x) / view.w, fy: (py - view.y) / view.h };
}

/** The topmost visible layer under a point on the preview. */
function layerAt(px: number, py: number): Layer | null {
  const cv = canvasNow();
  const ls = scene().layers;
  for (let i = ls.length - 1; i >= 0; i--) {
    const l = ls[i];
    if (!l.visible || !showable(l)) continue;
    const b = boxOf(l, view, cv.w, cv.h);
    if (px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h) return l;
  }
  return null;
}

function select_(id: string | null) {
  if (id === selected) return;
  selected = id;
  renderSources();
  renderSrcBar();
  renderProps();
}

let warnedFrozen = false;
function onDown(e: PointerEvent) {
  if (e.button !== 0) return;
  const p = pointAt(e);
  const cv = canvasNow();
  let l = selLayer();
  let handle = l && l.visible ? hitHandle(l, view, cv.w, cv.h, p.px, p.py) : null;
  if (!handle) {
    l = layerAt(p.px, p.py);
    handle = l ? "move" : null;
    select_(l?.id ?? null);
  }
  paint();
  if (!l || !handle || l.locked) return;
  if (frozen()) {
    if (!warnedFrozen) toast(t("cap.fastFixed"));
    warnedFrozen = true;
    return;
  }
  drag = { id: l.id, handle, sx: p.fx, sy: p.fy, start: { x: l.x, y: l.y, w: l.w, h: l.h, size: l.size ?? 0.06, crop: [...cropOf(l)] }, guides: { x: [], y: [] } };
  preview.setPointerCapture(e.pointerId);
  e.preventDefault();
}

function onMove(e: PointerEvent) {
  const p = pointAt(e);
  const cv = canvasNow();
  if (!drag) {
    const l = selLayer();
    const hd = l && l.visible && !l.locked && !frozen() ? hitHandle(l, view, cv.w, cv.h, p.px, p.py) : null;
    preview.style.cursor = hd ? (e.altKey && hd !== "move" && l && canCrop(l) ? "crosshair" : CURSORS[hd]) : layerAt(p.px, p.py) ? "pointer" : "default";
    return;
  }
  const l = scene().layers.find((x) => x.id === drag!.id);
  if (!l) return;
  // corners keep the shape (a panel's are free); Shift does the other; Alt crops, as in OBS
  dragTo(l, drag, p.fx, p.fy, cv.w / cv.h, 8 / view.w, e.shiftKey !== (l.kind === "rect"), e.altKey);
  // a round camera stays square on the canvas
  if (l.kind === "camera" && l.circle) l.h = (l.w * cv.w) / cv.h;
  paint();
  if (isHud(l)) pushPlanes();
  else pushPlace();
}

function onUp() {
  if (!drag) return;
  drag = null;
  sceneChanged();
  renderProps();
}

/** Keys while the Record tab is shown: Delete removes the chosen layer, arrows nudge it (Shift: by 10). */
export function captureKey(e: KeyboardEvent) {
  const l = selLayer();
  if (!l) return;
  const cv = canvasNow();
  if (e.key === "Delete" || e.key === "Backspace") {
    e.preventDefault();
    removeLayer(l);
    return;
  }
  const step = e.shiftKey ? 10 : 1;
  const mv: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
  const d = mv[e.key];
  if (d && !l.locked && !frozen()) {
    e.preventDefault();
    l.x += d[0] / cv.w;
    l.y += d[1] / cv.h;
    sceneChanged();
    renderProps();
  } else if (e.key === "Escape") {
    select_(null);
    paint();
  }
}

// ------------------------------------------------------------ sources and layers

const KIND_ICON: Record<LayerKind, IconName> = { screen: "fit", camera: "videoCam", window: "rectH", avatar: "subject", image: "image", text: "type", rect: "square" };

/** Puts a new layer on top of the scene (while live, only when the run can show it). */
function addToScene(l: Layer): boolean {
  const ls = scene().layers;
  if (!liveCheck(() => ls.push(l), () => ls.splice(ls.indexOf(l), 1))) return false;
  selected = l.id;
  sceneChanged();
  refresh();
  return true;
}

async function addLayer(kind: "image" | "text" | "rect") {
  let l: Layer;
  if (kind === "image") {
    const p = (await open({ multiple: false, filters: [{ name: t("cap.pictures"), extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp", "svg"] }] })) as string | null;
    if (!p) return;
    l = newLayer("image", { path: p });
    await fitImage(l, false);
  } else l = newLayer(kind, kind === "text" ? { text: t("cap.newText") } : {});
  if (addToScene(l)) openProps();
}

/** A new display or camera source (the next one not used yet), shown in the scene. */
function addSource(kind: Exclude<SourceKind, "window" | "avatar">) {
  const used = new Set(cs.sources.map((x) => (kind === "screen" ? String(x.index) : x.device)));
  const src =
    kind === "screen"
      ? newSource("screen", { index: devices?.screens.find((d) => !used.has(String(d.index)))?.index ?? devices?.screens[0]?.index ?? 0 })
      : newSource("camera", { device: devices?.cameras.find((c) => !used.has(c)) ?? devices?.cameras[0] ?? "" });
  if (live) {
    // a new device needs a run of its own
    toast(t("cap.needsRestart"));
    return;
  }
  cs.sources.push(src);
  const l = newLayer(kind, { src: src.id, ...(kind === "screen" ? { x: 0, y: 0, w: 1, h: 1 } : {}) });
  if (addToScene(l)) openProps();
  else cs.sources.splice(cs.sources.indexOf(src), 1);
}

/** A new window source showing `w` at its own size (at most the canvas), in the middle of the scene; a game fills it. */
function addWindow(w: CapWindow, game = false) {
  if (live) {
    toast(t("cap.needsRestart"));
    return;
  }
  const src = newSource("window", { title: w.title, exe: w.exe, game });
  const cv = canvasNow();
  cs.sources.push(src);
  const l = newLayer("window", { src: src.id, ...(game ? { x: 0, y: 0, w: 1, h: 1 } : windowRect(w.width, w.height, cv.w, cv.h)) });
  if (addToScene(l)) openProps();
  else cs.sources.splice(cs.sources.indexOf(src), 1);
}

/** The VTuber avatar in the scene: its source (one is enough: it is the VTuber tab's picture), a layer at the
 *  bottom right as tall as 60% of the canvas, its picture's shape kept. */
function addAvatar(w = 1280, hh = 720) {
  let src = cs.sources.find((x) => x.kind === "avatar") ?? null;
  const fresh = !src;
  if (fresh && live) {
    toast(t("cap.needsRestart"));
    return;
  }
  if (!src) {
    src = newSource("avatar", { mode: `${w}x${hh}` });
    cs.sources.push(src);
  }
  const cv = canvasNow();
  const [aw, ah] = avatarSize(src);
  const lh = 0.6,
    lw = Math.min(1, (lh * cv.h * aw) / ah / cv.w);
  const l = newLayer("avatar", { src: src.id, x: 1 - lw - 0.02, y: 1 - lh, w: lw, h: lh });
  if (addToScene(l)) openProps();
  else if (fresh) cs.sources.splice(cs.sources.indexOf(src), 1);
  ensureVtuber();
}

document.addEventListener("nv:addAvatar", (e) => {
  const d = (e as CustomEvent<{ width: number; height: number }>).detail;
  addAvatar(d?.width, d?.height);
});

/** Another layer of a source there is (in this scene or another). */
function addExisting(src: Source) {
  const other = cs.scenes.flatMap((sc) => sc.layers).find((l) => l.src === src.id);
  const l = other ? { ...structuredClone(other), id: newLayer(src.kind).id, name: "" } : newLayer(src.kind, { src: src.id });
  addToScene(l);
}

/** Sizes a picture layer to its own size (at most half the canvas; the cropped part of it), centred unless `keepPlace`. */
async function fitImage(l: Layer, keepPlace: boolean) {
  const cv = canvasNow();
  const img = await new Promise<HTMLImageElement | null>((res) => {
    const tryNow = () => imageOf(l.path ?? "");
    const got = tryNow();
    if (got) return res(got);
    let n = 0;
    const iv = setInterval(() => {
      const g = tryNow();
      if (g || imageFailed(l.path ?? "") || ++n > 100) {
        clearInterval(iv);
        res(g);
      }
    }, 30);
  });
  if (!img) return;
  const [cl, ct, cr, cb] = cropOf(l);
  let w = ((1 - cl - cr) * img.naturalWidth) / cv.w,
    hh = ((1 - ct - cb) * img.naturalHeight) / cv.h;
  const k = Math.min(1, 0.5 / w, 0.5 / hh);
  w *= k;
  hh *= k;
  if (!keepPlace) {
    l.x = (1 - w) / 2;
    l.y = (1 - hh) / 2;
  }
  l.w = w;
  l.h = hh;
}

// ------------------------------------------------------------ a picture to the Paint tab or Photoshop and back

const layerById = (id: string) => cs.scenes.flatMap((sc) => sc.layers).find((x) => x.id === id) ?? null;
const outsideKey = (l: Layer) => `rec_${l.id}`;

/** An edited picture back into its layer: a new PNG; its place kept, its height following a new shape. */
async function imageBack(id: string, c: HTMLCanvasElement) {
  const l = layerById(id);
  if (!l || l.kind !== "image") return void toast(t("cap.layerGone"), "error");
  const path = await savePicture(c, layerLabel(l));
  if (!path) return;
  const was = l.path ? imageOf(l.path) : null;
  const k = c.width / c.height;
  if (!was || Math.abs(was.naturalWidth / was.naturalHeight - k) > 0.01) {
    // a new shape: the crop no longer fits it
    delete l.crop;
    const cv = canvasNow();
    l.h = (l.w * cv.w) / k / cv.h;
  }
  if (!l.name) l.name = layerLabel(l);
  l.path = path;
  sceneChanged();
  refresh();
  paint();
  toast(t("cap.imageUpdated", { name: layerLabel(l) }));
}

function editInPaint(l: Layer) {
  if (!l.path) return;
  const id = l.id;
  document.dispatchEvent(new CustomEvent("nv:showWs", { detail: "paint" }));
  void paintEditFile(l.path, layerLabel(l), outsideKey(l), "cap.backToRec", (c) => {
    void imageBack(id, c);
    document.dispatchEvent(new CustomEvent("nv:showWs", { detail: "capture" }));
  });
}

function editOutside(l: Layer) {
  if (!l.path) return;
  const id = l.id;
  void editFileOutside(l.path, layerLabel(l), outsideKey(l), async (c) => {
    if (!layerById(id)) return stopOutside(outsideKey(l));
    await imageBack(id, c);
  }).then(() => refresh());
}

/** The picture's edit commands (the layer menu and its Properties). */
function imageEditItems(l: Layer): MenuItem[] {
  const key = outsideKey(l);
  return [
    { label: t("cap.editInPaint"), disabled: !l.path, run: () => editInPaint(l) },
    { label: t("cap.editOutside"), disabled: !l.path, run: () => editOutside(l) },
    ...(editingOutside(key)
      ? [
          { label: t("ext.reveal"), run: () => revealOutside(key) },
          { label: t("ext.stop"), run: () => (stopOutside(key), refresh()) },
        ]
      : []),
  ];
}

/** Removes a layer; a source no scene shows any more goes with it. */
function removeLayer(l: Layer) {
  const ls = scene().layers;
  const i = ls.indexOf(l);
  if (i < 0) return;
  ls.splice(i, 1);
  if (l.src && !sourceUsed(cs, l.src)) cs.sources = cs.sources.filter((x) => x.id !== l.src);
  if (selected === l.id) selected = null;
  sceneChanged();
  refresh();
}

function duplicate(l: Layer) {
  const ls = scene().layers;
  const c: Layer = { ...structuredClone(l), id: newLayer(l.kind).id, x: l.x + 0.02, y: l.y + 0.02 };
  if (!liveCheck(() => ls.splice(ls.indexOf(l) + 1, 0, c), () => ls.splice(ls.indexOf(c), 1))) return;
  selected = c.id;
  sceneChanged();
  refresh();
}

/** Moves a layer up (towards the front) or down; while live, not where the run cannot show it. */
function moveLayer(l: Layer, up: boolean) {
  const ls = scene().layers;
  const i = ls.indexOf(l);
  const j = up ? i + 1 : i - 1;
  if (j < 0 || j >= ls.length) return;
  const swap = () => ([ls[i], ls[j]] = [ls[j], ls[i]]);
  if (!liveCheck(swap, swap)) return;
  sceneChanged();
  refresh();
}

async function renameLayer(l: Layer) {
  const n = await askName(t("cap.rename"), layerLabel(l), t("dlg.ok"), t("dlg.cancel"));
  if (n === null) return;
  l.name = n.trim();
  save();
  refresh();
  paint();
}

function toggleVisible(l: Layer) {
  if (frozen()) return void toast(t("cap.fastFixed"));
  l.visible = !l.visible;
  sceneChanged();
  refresh();
}

function layerMenu(l: Layer, x: number, y: number) {
  showMenu(x, y, [
    { label: t("cap.props"), run: () => openProps() },
    { label: t("cap.renameAct"), run: () => void renameLayer(l) },
    { label: t("cap.duplicate"), run: () => duplicate(l) },
    ...(l.kind === "image" ? [{ sep: true }, ...imageEditItems(l)] : []),
    { sep: true },
    { label: l.visible ? t("cap.hide") : t("cap.show"), run: () => toggleVisible(l) },
    { label: t("cap.lock"), checked: l.locked, run: () => ((l.locked = !l.locked), save(), refresh(), paint()) },
    { sep: true },
    { label: t("cap.remove"), run: () => removeLayer(l) },
  ]);
}

// ------------------------------------------------------------ scenes

async function addScene() {
  const n = await askName(t("cap.sceneName"), t("cap.sceneN", { n: cs.scenes.length + 1 }), t("dlg.ok"), t("dlg.cancel"));
  if (n === null) return;
  const sc = newScene(n.trim());
  cs.scenes.push(sc);
  save();
  renderScenes();
  await switchScene(sc.id);
}

function duplicateScene(sc: Scene) {
  const c = newScene(`${sceneLabel(sc)} 2`, sc.layers.map((l) => ({ ...structuredClone(l), id: newLayer(l.kind).id })));
  cs.scenes.splice(cs.scenes.indexOf(sc) + 1, 0, c);
  sceneChanged();
  renderScenes();
}

async function removeScene(sc: Scene) {
  if (cs.scenes.length < 2) return;
  const i = cs.scenes.indexOf(sc);
  if (sc.id === cs.scene) {
    await switchScene(cs.scenes[i === 0 ? 1 : i - 1].id);
    if (cs.scene === sc.id) return;
  }
  cs.scenes.splice(cs.scenes.indexOf(sc), 1);
  cs.sources = cs.sources.filter((x) => sourceUsed(cs, x.id));
  if (cs.hotkeys.scenes[sc.id]) {
    delete cs.hotkeys.scenes[sc.id];
    syncHotkeys();
  }
  sceneChanged();
  renderAll();
}

async function renameScene(sc: Scene) {
  const n = await askName(t("cap.sceneName"), sceneLabel(sc), t("dlg.ok"), t("dlg.cancel"));
  if (n === null) return;
  sc.name = n.trim();
  save();
  renderScenes();
}

function moveScene(sc: Scene, up: boolean) {
  const i = cs.scenes.indexOf(sc);
  const j = up ? i - 1 : i + 1;
  if (j < 0 || j >= cs.scenes.length) return;
  [cs.scenes[i], cs.scenes[j]] = [cs.scenes[j], cs.scenes[i]];
  save();
  renderScenes();
}

// ------------------------------------------------------------ small controls

function color(v: string, set: (v: string) => void, label: string) {
  return h("input", { type: "color", class: "cap-color", value: v, "aria-label": label, oninput: (e: Event) => set((e.target as HTMLInputElement).value) });
}

function row(label: string, ...ctl: (HTMLElement | null)[]) {
  return h("div", { class: "cap-row" }, h("span", { class: "cap-l" }, label), h("div", { class: "cap-c" }, ...ctl));
}

function check(label: string, v: boolean, set: (v: boolean) => void, disabled = false) {
  return h("label", { class: "cap-chk" }, h("input", { type: "checkbox", class: "chk", checked: v, disabled, onchange: (e: Event) => set((e.target as HTMLInputElement).checked) }), label);
}

function num(v: number, min: number, max: number, step: number, set: (v: number) => void, disabled = false) {
  return h("input", {
    class: "cap-num",
    type: "number",
    value: String(v),
    min: String(min),
    max: String(max),
    step: String(step),
    disabled,
    onchange: (e: Event) => {
      const x = parseFloat((e.target as HTMLInputElement).value);
      if (Number.isFinite(x)) set(Math.min(max, Math.max(min, x)));
    },
  });
}

let fpsLists = 0;

/** Frames a second, typed in (like OBS's), with the usual ones to pick from as well. */
function fpsIn(v: number, set: (v: number) => void, disabled = false) {
  const id = `cap-fps-${++fpsLists}`;
  return h(
    "span",
    { class: "cap-fps" },
    h("input", {
      class: "cap-num",
      type: "number",
      value: String(v),
      min: "1",
      max: "360",
      step: "1",
      list: id,
      disabled,
      onchange: (e: Event) => {
        const el = e.target as HTMLInputElement;
        const x = fpsOf(el.value, v);
        el.value = String(x);
        set(x);
      },
    }),
    h("datalist", { id }, ...FPS_CHOICES.map((c) => h("option", { value: c }))),
  );
}

function slider(v: number, min: number, max: number, step: number, set: (v: number) => void, fmt: (v: number) => string) {
  const out = h("span", { class: "cap-val" }, fmt(v));
  const inp = h("input", {
    type: "range",
    class: "cap-range",
    min: String(min),
    max: String(max),
    step: String(step),
    value: String(v),
    oninput: (e: Event) => {
      const x = parseFloat((e.target as HTMLInputElement).value);
      out.textContent = fmt(x);
      set(x);
    },
  });
  return h("div", { class: "cap-slider" }, inp, out);
}

function sec(title: string, ...body: (HTMLElement | null)[]) {
  return h("section", { class: "cap-sec" }, title ? h("div", { class: "cap-sh" }, h("span", {}, title)) : null, ...body);
}

const ibtn = (ic: IconName, title: string, run: (e: MouseEvent) => void, disabled = false, cls = "") =>
  h("button", { class: `ibtn ibtn-sm${cls}`, title, "aria-label": title, disabled, onclick: run }, icon(ic, 14));

// ------------------------------------------------------------ the Properties window

/** Opens (or brings up to date) the floating Properties window for the chosen layer. */
function openProps() {
  if (!selLayer()) return;
  if (selLayer()?.kind === "window") void loadWindows().then(() => renderProps());
  if (!props) {
    const body = h("div", { class: "cap-props" });
    const d = dialog(t("cap.props"), body, [h("button", { class: "btn", onclick: () => d.close() }, t("dlg.ok"))], () => (props = null), { float: true, remember: "cap-props", cls: "cap-props-dlg" });
    props = { close: d.close, body, title: d.el.querySelector("h2")! };
  }
  renderProps();
}

function renderProps() {
  if (!props) return;
  const l = selLayer();
  if (!l) {
    props.close();
    return;
  }
  // a text field being typed into keeps its place
  const f = document.activeElement;
  if ((f instanceof HTMLTextAreaElement || (f instanceof HTMLInputElement && f.type !== "checkbox" && f.type !== "range")) && props.body.contains(f)) return;
  props.title.textContent = `${t("cap.props")}: ${layerLabel(l)}`;
  const src = sourceOf(cs, l.src);
  const body = l.kind === "screen" ? screenProps(l, src!) : l.kind === "camera" ? cameraProps(l, src!) : l.kind === "window" ? windowProps(l, src!) : l.kind === "avatar" ? avatarProps(l, src!) : l.kind === "image" ? imageProps(l) : l.kind === "text" ? textProps(l) : rectProps(l);
  const missing = live && current()?.missing.includes(l.id);
  props.body.replaceChildren(
    ...(frozen() ? [h("div", { class: "cap-warn cap-pad" }, t("cap.fastFixed"))] : []),
    ...(missing ? [h("div", { class: "cap-warn cap-pad" }, t("cap.notInRun"))] : []),
    ...body,
  );
}

/** x, y, width, height in canvas pixels. */
function placeRow(l: Layer) {
  const cv = canvasNow();
  const dis = l.locked || frozen();
  const vals: [number, (v: number) => void][] = [
    [l.x * cv.w, (v) => (l.x = v / cv.w)],
    [l.y * cv.h, (v) => (l.y = v / cv.h)],
    [l.w * cv.w, (v) => (l.w = Math.max(2, v) / cv.w)],
    [l.h * cv.h, (v) => (l.h = Math.max(2, v) / cv.h)],
  ];
  const names = ["X", "Y", "W", "H"];
  return row(
    t("cap.placeL"),
    h(
      "div",
      { class: "cap-place", title: t("cap.place") },
      ...vals.map(([v, set], i) =>
        h(
          "label",
          {},
          h("span", {}, names[i]),
          num(Math.round(v), -16384, 16384, 1, (x) => {
            set(x);
            if (l.kind === "camera" && l.circle && i === 2) l.h = (l.w * cv.w) / cv.h;
            sceneChanged();
            renderProps();
          }, dis || (l.kind === "text" && i >= 2)),
        ),
      ),
    ),
  );
}

/** The crop, in % of the picture off each side (on the preview: Alt and an edge), and a button to take it off. */
function cropRow(l: Layer) {
  if (!canCrop(l)) return null;
  const dis = l.locked || frozen();
  const c = cropOf(l);
  const names = ["←", "↑", "→", "↓"];
  return row(
    t("cap.crop"),
    h(
      "div",
      { class: "cap-place", title: t("cap.cropHint") },
      ...c.map((v, i) =>
        h(
          "label",
          {},
          h("span", {}, names[i]),
          num(Math.round(v * 1000) / 10, 0, 98, 0.5, (x) => {
            const next = [...cropOf(l)] as typeof c;
            next[i] = x / 100;
            cropTo(l, next);
            sceneChanged();
            renderProps();
          }, dis),
        ),
      ),
    ),
    ibtn("reset", t("cap.cropReset"), () => (cropTo(l, [...NO_CROP]), sceneChanged(), renderProps()), dis || c.every((v) => v === 0)),
  );
}

function fitButtons(l: Layer) {
  const cv = canvasNow();
  const dis = l.locked || frozen();
  return row(
    "",
    h("button", { class: "btn btn-sm", disabled: dis, onclick: () => ((l.x = 0), (l.y = 0), (l.w = 1), (l.h = l.kind === "camera" && l.circle ? cv.w / cv.h : 1), sceneChanged(), renderProps()) }, t("cap.fill")),
    h("button", { class: "btn btn-sm", disabled: dis, onclick: () => ((l.x = (1 - l.w) / 2), (l.y = (1 - l.h) / 2), sceneChanged(), renderProps()) }, t("cap.center")),
  );
}

/** A change to a source's own settings (its device): a new run. */
function sourceChanged() {
  sceneChanged();
  refresh();
}

function screenProps(l: Layer, src: Source) {
  const screens = devices?.screens ?? [];
  const fixedSrc = !!live;
  return [
    sec(
      t("cap.source"),
      h(
        "div",
        { class: "cap-screens" },
        ...screens.map((x) =>
          h(
            "button",
            {
              class: `cap-scr${x.index === displayOf(src, devices)?.index ? " on" : ""}`,
              disabled: fixedSrc,
              onclick: () => {
                src.index = x.index;
                src.region = null;
                sourceChanged();
              },
            },
            x.thumb ? h("img", { src: `data:image/jpeg;base64,${x.thumb}`, alt: "" }) : h("span", { class: "cap-thumb-none" }),
            h("span", {}, `${t("cap.display", { n: x.index + 1 })} · ${x.width}×${x.height}`),
          ),
        ),
        !screens.length ? h("div", { class: "cap-hint" }, busy ? t("cap.looking") : t("cap.noScreens")) : null,
      ),
      check(t("cap.cursor"), src.cursor, (v) => ((src.cursor = v), sourceChanged()), fixedSrc),
      check(
        t("cap.region"),
        !!src.region,
        (v) => {
          const s = displayOf(src, devices);
          src.region = v ? [0, 0, even((s?.width ?? 1920) / 2), even((s?.height ?? 1080) / 2)] : null;
          sourceChanged();
        },
        fixedSrc,
      ),
      src.region
        ? row(
            t("cap.regionXY"),
            ...[0, 1, 2, 3].map((i) =>
              num(src.region![i], 0, 16384, i < 2 ? 1 : 2, (v) => {
                src.region![i] = i < 2 ? Math.round(v) : even(v);
                sourceChanged();
              }, fixedSrc),
            ),
          )
        : null,
      check(t("cap.gdi"), src.gdi, (v) => ((src.gdi = v), sourceChanged()), fixedSrc),
      h("div", { class: "cap-hint" }, fixedSrc ? t("cap.srcFixedLive") : t("cap.srcShared")),
    ),
    sec(t("cap.inScene"), placeRow(l), cropRow(l), fitButtons(l)),
  ];
}

function cameraProps(l: Layer, src: Source) {
  const cv = canvasNow();
  const fixedSrc = !!live;
  const dis = l.locked || frozen();
  void modesOf(src.device);
  const modes = camModes.get(src.device) ?? [];
  const corner = (c: Corner) => {
    Object.assign(l, cornerRect(c, l.w, cv.w / cv.h, !!l.circle));
    sceneChanged();
    renderProps();
  };
  const cams = devices?.cameras ?? [];
  return [
    sec(
      t("cap.source"),
      row(
        t("cap.device"),
        (() => {
          const s = select(
            (cams.includes(src.device) || !src.device ? cams : [src.device, ...cams]).map((c) => [c, c] as [string, string]),
            src.device,
            (v) => {
              src.device = v;
              src.mode = "";
              sourceChanged();
            },
          );
          s.disabled = fixedSrc;
          return s;
        })(),
      ),
      !cams.length ? h("div", { class: "cap-hint" }, t("cap.noCameras")) : src.device && !cams.includes(src.device) ? h("div", { class: "cap-err" }, t("cap.noDevice")) : null,
      row(
        t("cap.mode"),
        (() => {
          const s = select(
            [["", t("cap.default")], ...modes.map((m) => [`${m.width}x${m.height}@${m.fps}${m.mjpeg ? ":mjpeg" : ""}`, `${m.width}×${m.height}, ${m.fps} ${t("cap.fps")}${m.mjpeg ? " (MJPEG)" : ""}`] as [string, string])],
            src.mode,
            (v) => ((src.mode = v), sourceChanged()),
          );
          s.disabled = fixedSrc;
          return s;
        })(),
      ),
      h("div", { class: "cap-hint" }, fixedSrc ? t("cap.srcFixedLive") : t("cap.srcShared")),
    ),
    sec(
      t("cap.inScene"),
      row(
        t("cap.corner"),
        h(
          "div",
          { class: "cap-corners" },
          ...(["tl", "tr", "bl", "br"] as Corner[]).map((c) => h("button", { class: `cap-corner c-${c}`, title: t(`cap.c.${c}` as I18nKey), "aria-label": t(`cap.c.${c}` as I18nKey), disabled: dis, onclick: () => corner(c) }, h("i"))),
        ),
      ),
      check(
        t("cap.round"),
        !!l.circle,
        (v) => {
          l.circle = v;
          l.h = v ? (l.w * cv.w) / cv.h : (l.w * cv.w * 9) / 16 / cv.h;
          sceneChanged();
          renderProps();
        },
        dis,
      ),
      check(t("cap.mirror"), !!l.mirror, (v) => ((l.mirror = v), sceneChanged()), dis),
      placeRow(l),
      cropRow(l),
      fitButtons(l),
    ),
  ];
}

function avatarProps(l: Layer, src: Source) {
  const fixedSrc = !!live;
  const dis = l.locked || frozen();
  const sizes = ["1280x720", "1920x1080", "720x720", "1080x1080", "720x1280", "1080x1920", "640x360"];
  if (!sizes.includes(src.mode)) sizes.unshift(src.mode || "1280x720");
  const size = select(
    sizes.map((v) => [v, v.replace("x", "×")] as [string, string]),
    src.mode || "1280x720",
    (v) => {
      src.mode = v;
      // the VTuber tab draws at the size the run takes
      const [w, hh] = avatarSize(src);
      const e = vtEngine();
      e.s.width = w;
      e.s.height = hh;
      e.apply();
      e.save();
      sourceChanged();
    },
  );
  size.disabled = fixedSrc;
  const e = vtEngineIfAny();
  return [
    sec(
      t("cap.source"),
      row(t("cap.avatarSize"), size),
      row(
        t("cap.avatarFpsSet"),
        fpsIn(src.fps || 60, (v) => {
          src.fps = v;
          sourceChanged();
        }, fixedSrc),
      ),
      h("div", { class: "cap-hint" }, t("cap.avatarFpsNote")),
      h("div", { class: e?.tracker.active ? "cap-hint" : "cap-warn" }, e?.tracker.active ? t("cap.avatarLive", { name: e.modelName }) : t("cap.avatarNoCam")),
      row("", h("button", { class: "btn btn-sm", onclick: () => document.dispatchEvent(new CustomEvent("nv:showWs", { detail: "vtuber" })) }, icon("subject", 13), t("cap.avatarOpen"))),
      h("div", { class: "cap-hint" }, fixedSrc ? t("cap.srcFixedLive") : t("cap.avatarHint")),
    ),
    sec(
      t("cap.inScene"),
      placeRow(l),
      cropRow(l),
      row(
        "",
        h("button", { class: "btn btn-sm", disabled: dis, onclick: () => ((l.x = 0), (l.y = 0), (l.w = 1), (l.h = 1), sceneChanged(), renderProps()) }, t("cap.fill")),
        h("button", { class: "btn btn-sm", disabled: dis, onclick: () => ((l.x = (1 - l.w) / 2), (l.y = (1 - l.h) / 2), sceneChanged(), renderProps()) }, t("cap.center")),
      ),
    ),
  ];
}

function windowProps(l: Layer, src: Source) {
  const cv = canvasNow();
  const fixedSrc = !!live;
  const dis = l.locked || frozen();
  const cur = windowOf(src);
  const opts: [string, string][] = windows.map((w) => [w.title, windowLabel(w)]);
  if (!windows.some((w) => w.title === src.title)) opts.unshift([src.title, src.exe ? `[${src.exe}] ${src.title}` : src.title]);
  const pick = select(opts, src.title, (v) => {
    const w = windows.find((x) => x.title === v);
    if (!w) return;
    src.title = w.title;
    src.exe = w.exe;
    sourceChanged();
  });
  pick.disabled = fixedSrc;
  pick.title = src.title;
  const lost = lostIds.has(src.id);
  return [
    sec(
      t("cap.source"),
      row(
        t("cap.window"),
        pick,
        ibtn("reset", t("cap.refreshWindows"), () => {
          void loadWindows().then(() => {
            renderProps();
            // a window open again: the preview picks it up
            if (lost && !live) schedulePreview();
          });
        }),
      ),
      src.game && (!cur || cur.minimized)
        ? h("div", { class: "cap-hint" }, t(cur ? "cap.gameMin" : "cap.gameWait"))
        : !src.gdi && (!cur || cur.minimized)
        ? h("div", { class: "cap-hint" }, t(cur ? "cap.windowMinKeep" : "cap.windowWait"))
        : !cur
        ? h("div", { class: "cap-err" }, t("cap.windowGone"))
        : cur.minimized
          ? h("div", { class: "cap-warn" }, t("cap.windowMin"))
          : lost
            ? h("div", { class: "cap-warn" }, live ? t("cap.windowLostLive") : t("cap.windowLost"))
            : cur.title !== src.title
              ? h("div", { class: "cap-hint" }, t("cap.windowNow", { title: cur.title }))
              : null,
      check(t("cap.cursor"), src.cursor, (v) => ((src.cursor = v), sourceChanged()), fixedSrc),
      check(t("cap.game"), src.game, (v) => ((src.game = v), sourceChanged(), renderProps()), fixedSrc),
      h("div", { class: "cap-hint" }, fixedSrc ? t("cap.srcFixedLive") : src.game ? t("cap.gameHint") : t("cap.windowHint")),
      src.game ? null : check(t("cap.windowGdi"), src.gdi, (v) => ((src.gdi = v), sourceChanged(), renderProps()), fixedSrc),
      src.game || !src.gdi ? null : h("div", { class: "cap-hint" }, t("cap.windowGdiHint")),
    ),
    sec(
      t("cap.inScene"),
      placeRow(l),
      cropRow(l),
      row(
        "",
        h("button", { class: "btn btn-sm", disabled: dis || !cur || cur.minimized, onclick: () => (cur && Object.assign(l, windowRect(cur.width, cur.height, cv.w, cv.h)), sceneChanged(), renderProps()) }, t("cap.ownSize")),
        h("button", { class: "btn btn-sm", disabled: dis, onclick: () => ((l.x = 0), (l.y = 0), (l.w = 1), (l.h = 1), sceneChanged(), renderProps()) }, t("cap.fill")),
        h("button", { class: "btn btn-sm", disabled: dis, onclick: () => ((l.x = (1 - l.w) / 2), (l.y = (1 - l.h) / 2), sceneChanged(), renderProps()) }, t("cap.center")),
      ),
    ),
  ];
}

function hudCommon(l: Layer) {
  return row(
    t("cap.opacity"),
    slider(l.opacity, 0, 1, 0.01, (v) => ((l.opacity = v), sceneChanged()), (v) => `${Math.round(v * 100)}%`),
  );
}

function imageProps(l: Layer) {
  return [
    sec(
      "",
      row(
        t("cap.file"),
        h("span", { class: "cap-path", title: l.path ?? "" }, l.path || "—"),
        h(
          "button",
          {
            class: "btn btn-sm",
            onclick: async () => {
              const p = (await open({ multiple: false, filters: [{ name: t("cap.pictures"), extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp", "svg"] }] })) as string | null;
              if (!p) return;
              l.path = p;
              // another picture: the old one's crop goes
              delete l.crop;
              await fitImage(l, true);
              sceneChanged();
              refresh();
            },
          },
          t("cap.choose"),
        ),
      ),
      l.path && imageFailed(l.path) ? h("div", { class: "cap-err" }, t("cap.imageFailed")) : null,
      row(
        t("cap.editL"),
        h("button", { class: "btn btn-sm", disabled: !l.path, onclick: () => editInPaint(l) }, icon("paint", 13), t("cap.toPaint")),
        h("button", { class: "btn btn-sm", disabled: !l.path, onclick: () => editOutside(l) }, icon("upload", 13), t("cap.toOutside")),
      ),
      editingOutside(outsideKey(l))
        ? h(
            "div",
            { class: "cap-hint" },
            t("cap.outsideOn"),
            " ",
            h("button", { class: "cap-link", onclick: () => revealOutside(outsideKey(l)) }, t("ext.reveal")),
            " · ",
            h("button", { class: "cap-link", onclick: () => (stopOutside(outsideKey(l)), refresh()) }, t("ext.stop")),
          )
        : null,
      hudCommon(l),
      placeRow(l),
      cropRow(l),
      row(
        "",
        h("button", { class: "btn btn-sm", disabled: l.locked, onclick: async () => (await fitImage(l, true), sceneChanged(), renderProps()) }, t("cap.ownSize")),
        h("button", { class: "btn btn-sm", disabled: l.locked, onclick: () => ((l.x = 0), (l.y = 0), (l.w = 1), (l.h = 1), sceneChanged(), renderProps()) }, t("cap.fill")),
      ),
    ),
  ];
}

function textProps(l: Layer) {
  const area = h("textarea", {
    class: "cap-textarea",
    rows: 3,
    "aria-label": t("cap.l.text"),
    oninput: (e: Event) => {
      l.text = (e.target as HTMLTextAreaElement).value;
      sceneChanged();
      if (!l.name) {
        renderSources();
        renderSrcBar();
        if (props) props.title.textContent = `${t("cap.props")}: ${layerLabel(l)}`;
      }
    },
  });
  area.value = l.text ?? "";
  if (!familiesAsked) {
    familiesAsked = true;
    void fontFamilies().then((f) => {
      families = f;
      if (f.length) renderProps();
    });
  }
  const fontIn = h("input", {
    class: "cap-text",
    value: l.font ?? "",
    list: "cap-fonts",
    "aria-label": t("cap.font"),
    onchange: (e: Event) => ((l.font = (e.target as HTMLInputElement).value.trim() || "Inter Variable"), sceneChanged()),
  });
  return [
    sec(
      "",
      area,
      h("div", { class: "cap-hint" }, t("cap.tokens")),
      row(t("cap.font"), fontIn, h("datalist", { id: "cap-fonts" }, ...["Inter Variable", ...families].map((f) => h("option", { value: f })))),
      row(t("cap.textSize"), slider((l.size ?? 0.06) * 100, 1, 30, 0.5, (v) => ((l.size = v / 100), sceneChanged()), (v) => `${v.toFixed(1)}%`)),
      row(
        t("cap.color"),
        color(l.color ?? "#ffffff", (v) => ((l.color = v), sceneChanged()), t("cap.color")),
        h("button", { class: `ibtn ibtn-sm${l.bold ? " on" : ""}`, title: t("cap.bold"), "aria-label": t("cap.bold"), onclick: () => ((l.bold = !l.bold), sceneChanged(), renderProps()) }, icon("bold", 13)),
        h("button", { class: `ibtn ibtn-sm${l.italic ? " on" : ""}`, title: t("cap.italic"), "aria-label": t("cap.italic"), onclick: () => ((l.italic = !l.italic), sceneChanged(), renderProps()) }, icon("italic", 13)),
        select([["left", t("cap.a.left")], ["center", t("cap.a.center")], ["right", t("cap.a.right")]], l.align ?? "left", (v) => ((l.align = v as Layer["align"]), sceneChanged())),
      ),
      row(
        t("cap.outline"),
        slider((l.outline ?? 0) * 100, 0, 20, 1, (v) => ((l.outline = v / 100), sceneChanged()), (v) => `${v.toFixed(0)}%`),
        color(l.outlineColor ?? "#000000", (v) => ((l.outlineColor = v), sceneChanged()), t("cap.outline")),
      ),
      check(t("cap.shadow"), !!l.shadow, (v) => ((l.shadow = v), sceneChanged())),
      row(
        t("cap.box"),
        h("input", { type: "checkbox", class: "chk", "aria-label": t("cap.box"), checked: !!l.box, onchange: (e: Event) => ((l.box = (e.target as HTMLInputElement).checked ? "#000000b0" : null), sceneChanged(), renderProps()) }),
        l.box ? color(l.box.slice(0, 7), (v) => ((l.box = v + (l.box?.slice(7) || "b0")), sceneChanged()), t("cap.box")) : null,
      ),
      hudCommon(l),
      placeRow(l),
      cropRow(l),
    ),
  ];
}

function rectProps(l: Layer) {
  return [
    sec(
      "",
      row(t("cap.fillColor"), color(l.fill ?? "#000000", (v) => ((l.fill = v), sceneChanged()), t("cap.fillColor"))),
      hudCommon(l),
      row(t("cap.radius"), slider((l.radius ?? 0) * 100, 0, 20, 0.1, (v) => ((l.radius = v / 100), sceneChanged()), (v) => `${v.toFixed(1)}%`)),
      row(
        t("cap.stroke"),
        slider((l.stroke ?? 0) * 1000, 0, 20, 0.5, (v) => ((l.stroke = v / 1000), sceneChanged()), (v) => `${v.toFixed(1)}‰`),
        color(l.strokeColor ?? "#ffffff", (v) => ((l.strokeColor = v), sceneChanged()), t("cap.stroke")),
      ),
      placeRow(l),
      cropRow(l),
      fitButtons(l),
    ),
  ];
}

// ------------------------------------------------------------ the docks

function dock(title: string, body: HTMLElement, tools: (HTMLElement | null)[] | null) {
  return [h("div", { class: "cap-dh" }, title), body, tools ? h("div", { class: "cap-dt" }, ...tools) : null].filter(Boolean) as HTMLElement[];
}

function renderScenes() {
  if (!scenesEl) return;
  const cur = scene();
  const list = h(
    "div",
    { class: "cap-db cap-list", role: "listbox", "aria-label": t("cap.scenes") },
    ...cs.scenes.map((sc) =>
      h(
        "div",
        {
          class: `cap-item${sc.id === cur.id ? " on" : ""}`,
          role: "option",
          "aria-selected": sc.id === cur.id,
          tabindex: 0,
          onclick: () => void switchScene(sc.id),
          ondblclick: () => void renameScene(sc),
          onkeydown: (e: KeyboardEvent) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), void switchScene(sc.id)),
          oncontextmenu: (e: MouseEvent) => {
            e.preventDefault();
            showMenu(e.clientX, e.clientY, [
              { label: t("cap.renameAct"), run: () => void renameScene(sc) },
              { label: t("cap.duplicate"), run: () => duplicateScene(sc) },
              { sep: true },
              { label: t("cap.remove"), disabled: cs.scenes.length < 2, run: () => void removeScene(sc) },
            ]);
          },
        },
        h("span", { class: "cap-iname" }, sceneLabel(sc)),
      ),
    ),
  );
  const i = cs.scenes.indexOf(cur);
  scenesEl.replaceChildren(
    ...dock(t("cap.scenes"), list, [
      ibtn("plus", t("cap.addScene"), () => void addScene()),
      ibtn("trash", t("cap.removeScene"), () => void removeScene(cur), cs.scenes.length < 2),
      h("span", { class: "cap-sp" }),
      ibtn("arrowUp", t("cap.up"), () => moveScene(cur, true), i <= 0),
      ibtn("arrowDown", t("cap.down"), () => moveScene(cur, false), i >= cs.scenes.length - 1),
    ]),
  );
  scenesEl.classList.toggle("busy", switchBusy());
}

async function addMenu(x: number, y: number) {
  await loadWindows();
  const others = cs.sources;
  const used = new Set(cs.sources.filter((s) => s.kind === "window" && !s.game).map((s) => s.title));
  const games = new Set(cs.sources.filter((s) => s.kind === "window" && s.game).map((s) => s.title));
  const pick = (w: CapWindow, game: boolean) => ({ label: w.title.length > 60 ? `${w.title.slice(0, 59)}…` : w.title, hint: w.minimized ? `${w.exe} · ${t("cap.minimized")}` : w.exe, checked: (game ? games : used).has(w.title), run: () => addWindow(w, game) });
  const items: MenuItem[] = [
    { label: t("cap.add.screen"), run: () => addSource("screen"), disabled: !devices?.screens.length },
    { label: t("cap.add.camera"), run: () => addSource("camera"), disabled: !devices?.cameras.length },
    {
      label: t("cap.add.window"),
      disabled: !windows.length,
      sub: () => windows.map((w) => pick(w, false)),
    },
    { label: t("cap.add.game"), disabled: !windows.length, sub: () => windows.map((w) => pick(w, true)) },
    { label: t("cap.add.avatar"), run: () => addAvatar(vtEngine().s.width, vtEngine().s.height) },
    { label: t("cap.add.image"), run: () => void addLayer("image") },
    { label: t("cap.add.text"), run: () => void addLayer("text") },
    { label: t("cap.add.rect"), run: () => void addLayer("rect") },
  ];
  if (others.length) {
    items.push({ sep: true }, { label: t("cap.add.existing"), sub: () => others.map((s) => ({ label: sourceLabel(s), run: () => addExisting(s) })) });
  }
  showMenu(x, y, items);
}

function sourceRow(l: Layer, missing: Set<string>) {
  const gone = !showable(l);
  const lost = !gone && !!l.src && lostIds.has(l.src);
  const notRun = !gone && !lost && missing.has(l.id);
  return h(
    "div",
    {
      class: `cap-item${l.id === selected ? " on" : ""}${l.visible ? "" : " hid"}`,
      role: "option",
      "aria-selected": l.id === selected,
      tabindex: 0,
      onclick: () => {
        select_(l.id);
        paint();
      },
      ondblclick: () => openProps(),
      oncontextmenu: (e: MouseEvent) => {
        e.preventDefault();
        select_(l.id);
        paint();
        layerMenu(l, e.clientX, e.clientY);
      },
    },
    icon(KIND_ICON[l.kind], 13),
    h("span", { class: "cap-iname" }, layerLabel(l)),
    gone || lost || notRun
      ? h("span", { class: "cap-iwarn", title: gone ? t("cap.noDevice") : lost ? t(l.kind === "window" ? "cap.windowLost" : "cap.deviceLost") : t("cap.notInRun") }, icon("warn", 12))
      : null,
    h(
      "button",
      {
        class: `ibtn ibtn-sm${l.visible ? "" : " off"}`,
        title: t("cap.showHide"),
        "aria-label": t("cap.showHide"),
        "aria-pressed": l.visible,
        onclick: (e: MouseEvent) => (e.stopPropagation(), toggleVisible(l)),
      },
      icon(l.visible ? "eyeSm" : "eyeOff", 13),
    ),
    h(
      "button",
      {
        class: `ibtn ibtn-sm${l.locked ? " on" : ""}`,
        title: t("cap.lock"),
        "aria-label": t("cap.lock"),
        "aria-pressed": l.locked,
        onclick: (e: MouseEvent) => {
          e.stopPropagation();
          l.locked = !l.locked;
          save();
          paint();
          renderSources();
        },
      },
      icon(l.locked ? "lock" : "unlock", 13),
    ),
  );
}

function renderSources() {
  if (!sourcesEl) return;
  const ls = scene().layers;
  const missing = new Set(live ? (current()?.missing ?? []) : []);
  const l = selLayer();
  const list = h(
    "div",
    { class: "cap-db cap-list", role: "listbox", "aria-label": t("cap.sources") },
    ...[...ls].reverse().map((x) => sourceRow(x, missing)),
    !ls.length ? h("div", { class: "cap-hint cap-pad" }, t("cap.emptyScene")) : null,
  );
  const i = l ? ls.indexOf(l) : -1;
  sourcesEl.replaceChildren(
    ...dock(t("cap.sources"), list, [
      ibtn("plus", t("cap.add"), (e) => {
        const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
        void addMenu(r.left, r.top);
      }),
      ibtn("trash", t("cap.remove"), () => l && removeLayer(l), !l),
      ibtn("settings", t("cap.props"), () => openProps(), !l),
      h("span", { class: "cap-sp" }),
      ibtn("arrowUp", t("cap.up"), () => l && moveLayer(l, true), !l || i >= ls.length - 1),
      ibtn("arrowDown", t("cap.down"), () => l && moveLayer(l, false), !l || i <= 0),
      ibtn("reset", t("cap.refresh"), () => void loadDevices().then(sceneChanged), busy || !!live),
    ]),
  );
}

function renderSrcBar() {
  if (!srcBarEl) return;
  const l = selLayer();
  srcBarEl.replaceChildren(
    ...(l ? [icon(KIND_ICON[l.kind], 14)] : []),
    h("span", { class: `cap-sbname${l ? "" : " none"}` }, l ? layerLabel(l) : t("cap.noSource")),
    h("button", { class: "btn btn-sm", disabled: !l, onclick: () => openProps() }, icon("settings", 13), t("cap.props")),
    previewSlider(),
  );
}

/** The preview's sharpness: its size and JPEG quality (the recording itself is not touched). */
function previewSlider() {
  const cw = canvasNow().w;
  const label = (v: number) => `${previewOf(v, cw).width} px`;
  const val = h("span", { class: "cap-pvval" }, label(cs.preview));
  const fixed = !!live;
  return h(
    "label",
    { class: "cap-pv", title: fixed ? t("cap.previewLive") : t("cap.previewHint") },
    h("span", { class: "cap-pvl" }, t("cap.preview")),
    h("input", {
      type: "range",
      class: "cap-range",
      min: 1,
      max: 5,
      step: 1,
      value: cs.preview,
      disabled: fixed,
      "aria-label": t("cap.preview"),
      oninput: (e: Event) => (val.textContent = label(+(e.target as HTMLInputElement).value)),
      onchange: (e: Event) => {
        cs.preview = +(e.target as HTMLInputElement).value;
        save();
        sceneChanged();
      },
    }),
    val,
  );
}

const fmtDb = (v: number) => (v <= -30 ? "-inf dB" : `${v > 0 ? "+" : ""}${v.toFixed(1)} dB`);

function vmeter(id: string) {
  const el = h("div", { class: "cap-vm", "aria-hidden": "true" }, h("i"), h("i"));
  meters.set(id, el);
  return el;
}

function mixerStrip(which: "mic" | "system") {
  const a = cs[which];
  const list = which === "mic" ? (devices?.mics ?? []) : (devices?.speakers ?? []);
  const err = which === "mic" ? lastPoll?.levels?.micError : lastPoll?.levels?.systemError;
  const label = t(which === "mic" ? "cap.mic" : "cap.system");
  const dbText = h("span", { class: "cap-dbv" }, fmtDb(a.gain));
  const fader = h("input", {
    type: "range",
    class: "cap-fader",
    min: "-30",
    max: "20",
    step: "0.5",
    value: String(a.gain),
    "aria-label": `${label}: ${t("cap.volume")}`,
    disabled: !a.on,
    oninput: (e: Event) => {
      a.gain = parseFloat((e.target as HTMLInputElement).value);
      dbText.textContent = fmtDb(a.gain);
      save();
      void api.captureGain(which, dbToGain(a.gain), a.muted).catch(() => {});
    },
    ondblclick: () => {
      a.gain = 0;
      save();
      void api.captureGain(which, 1, a.muted).catch(() => {});
      renderMixer();
    },
  });
  const gear = (e: MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    showMenu(r.left, r.bottom + 2, [
      {
        label: t("cap.on"),
        checked: a.on,
        disabled: !!live,
        run: () => {
          a.on = !a.on;
          save();
          renderMixer();
          void applyAudio();
          if (!live) schedulePreview();
        },
      },
      { sep: true },
      ...[["", t("cap.default")] as [string, string], ...list.map((d) => [d.id, d.name + (d.isDefault ? " *" : "")] as [string, string])].map(([id, name]) => ({
        label: name,
        checked: a.id === id,
        disabled: !!live,
        run: () => {
          a.id = id;
          save();
          void applyAudio();
          renderMixer();
        },
      })),
    ]);
  };
  const devName = a.id ? (list.find((d) => d.id === a.id)?.name ?? a.id) : t("cap.default");
  return h(
    "div",
    { class: `cap-strip${a.on ? "" : " off"}` },
    h("div", { class: "cap-strip-n", title: `${label} · ${devName}` }, label),
    dbText,
    h("div", { class: "cap-strip-m" }, vmeter(which), fader),
    h(
      "div",
      { class: "cap-strip-b" },
      h(
        "button",
        {
          class: `ibtn ibtn-sm${a.muted ? " on bad" : ""}`,
          title: t("cap.mute"),
          "aria-label": `${label}: ${t("cap.mute")}`,
          "aria-pressed": a.muted,
          disabled: !a.on,
          onclick: () => {
            a.muted = !a.muted;
            save();
            void api.captureGain(which, dbToGain(a.gain), a.muted).catch(() => {});
            renderMixer();
          },
        },
        icon(a.muted ? "mute" : "volume", 14),
      ),
      ibtn("settings", `${label}: ${t("cap.device")}`, gear),
    ),
    err ? h("div", { class: "cap-err cap-strip-e", title: err }, icon("warn", 12)) : null,
  );
}

function renderMixer() {
  if (!mixerEl) return;
  meters.clear();
  const master = h("div", { class: "cap-strip cap-master" }, h("div", { class: "cap-strip-n" }, t("cap.mix")), h("span", { class: "cap-dbv" }, ""), h("div", { class: "cap-strip-m" }, vmeter("master")), h("div", { class: "cap-strip-b" }));
  mixerEl.replaceChildren(...dock(t("cap.mixer"), h("div", { class: "cap-db cap-mixer" }, mixerStrip("mic"), mixerStrip("system"), master), null));
  if (lastPoll) updateLive(lastPoll);
}

function renderTrans() {
  if (!transEl) return;
  const tr = cs.transition;
  transEl.replaceChildren(
    ...dock(
      t("cap.transitions"),
      h(
        "div",
        { class: "cap-db cap-pad cap-trans" },
        select([["fade", t("cap.tr.fade")], ["cut", t("cap.tr.cut")]], tr.kind, (v) => ((tr.kind = v as "cut" | "fade"), save(), renderTrans())),
        row(t("cap.duration"), num(tr.ms, 50, 5000, 50, (v) => ((tr.ms = Math.round(v)), save()), tr.kind === "cut"), h("span", { class: "cap-unit" }, t("cap.ms"))),
      ),
      null,
    ),
  );
}

/** Starts or stops the stream (to the services turned on), the recording going on as it was. */
function toggleStream() {
  const onStreams = (Object.keys(cs.dests) as DestId[]).filter((id) => cs.dests[id].on);
  const recOn = !!live?.record;
  if (live?.streams.length) void (recOn ? goLive({ record: true, streams: [] }) : stopAll());
  else if (!onStreams.length) {
    toast(t("cap.pickDest"));
    openSettings("stream");
  } else void goLive({ record: recOn, streams: onStreams });
}

/** Starts or stops the recording, the stream going on as it was. */
function toggleRecord() {
  if (live?.record) void (live.streams.length ? goLive({ record: false, streams: live.streams }) : stopAll());
  else void goLive({ record: true, streams: live?.streams ?? [] });
}

function renderControls() {
  if (!ctlEl) return;
  const onStreams = (Object.keys(cs.dests) as DestId[]).filter((id) => cs.dests[id].on);
  const recOn = !!live?.record;
  const strOn = !!live?.streams.length;
  ctlEl.replaceChildren(
    ...dock(
      t("cap.controls"),
      h(
        "div",
        { class: "cap-db cap-ctl" },
        h(
          "button",
          {
            class: `btn cap-go str${strOn ? " on" : ""}`,
            disabled: busy,
            title: onStreams.length ? onStreams.map((id) => SERVICES[id].name).join(" + ") : t("cap.pickDest"),
            onclick: toggleStream,
          },
          icon("send", 14),
          strOn ? t("cap.stopStream") : t("cap.startStream"),
        ),
        h(
          "button",
          {
            class: `btn cap-go rec${recOn ? " on" : ""}`,
            disabled: busy,
            onclick: toggleRecord,
          },
          h("i", { class: "cap-dotrec" }),
          recOn ? t("cap.stopRec") : t("cap.startRec"),
        ),
        h("span", { class: "cap-sp" }),
        h("button", { class: "btn cap-go", onclick: () => openSettings() }, icon("settings", 14), t("cap.settings")),
      ),
      null,
    ),
  );
}

// ------------------------------------------------------------ live state: meters, status bar, badges

const fmtTime = (s: number) => {
  const p = (n: number) => String(Math.floor(n)).padStart(2, "0");
  return `${p(s / 3600)}:${p((s / 60) % 60)}:${p(s % 60)}`;
};

function level(v: number) {
  const db = 20 * Math.log10(Math.max(v, 1e-6));
  return Math.max(0, Math.min(1, (db + 60) / 60));
}

function updateLive(p: CapPoll) {
  const lv = p.levels;
  for (const [k, el] of meters) {
    const v = k === "mic" ? lv?.mic : k === "system" ? lv?.system : lv?.master;
    el.style.setProperty("--l", String(level(v?.[0] ?? 0)));
    el.style.setProperty("--r", String(level(v?.[1] ?? 0)));
    el.classList.toggle("hot", !!v && Math.max(v[0], v[1]) > 0.89);
  }
  const st = p.stats;
  if (statusEl) {
    const left: (HTMLElement | null)[] = [];
    if (live && st) {
      for (const i of st.failedStreams ?? []) {
        const id = live.streams[i];
        if (id) left.push(h("span", { class: "bad" }, icon("warn", 12), t("cap.streamLost", { name: SERVICES[id].name })));
      }
      if (st.retrying.length) left.push(h("span", { class: "warn" }, t("cap.reconnecting")));
      for (const id of lostIds) {
        const src = sourceOf(cs, id);
        if (src) left.push(h("span", { class: "warn" }, icon("warn", 12), t("cap.lostShort", { name: sourceLabel(src) })));
      }
    }
    const cv = canvasNow();
    const right: HTMLElement[] = [
      h("span", { class: `cap-st${live?.streams.length ? " live" : ""}` }, h("i"), `LIVE: ${live?.streams.length ? fmtTime(p.elapsed) : "00:00:00"}`),
      h("span", { class: `cap-st${live?.record ? " rec" : ""}` }, h("i"), `REC: ${live?.record ? fmtTime(p.elapsed) : "00:00:00"}`),
    ];
    if (live && st) {
      right.push(
        h("span", {}, `${st.fps.toFixed(1)} / ${cs.fps} ${t("cap.fps")}`),
        h("span", { class: st.drops ? "bad" : "" }, t("cap.drops", { n: st.drops })),
        h("span", {}, `${(st.kbps / 1000).toFixed(1)} Mbit/s`),
        ...(live.record ? [h("span", {}, `${(st.size / 1048576).toFixed(0)} MB`)] : []),
      );
    } else right.push(h("span", {}, `${cv.w}×${cv.h} · ${cs.fps} ${t("cap.fps")}`));
    // how smooth the avatar and the preview really are (to tell which one is choppy)
    if (st && run?.cfg.sources.some((x) => x.kind === "avatar")) {
      right.push(h("span", { title: t("cap.avatarFpsTip") }, t("cap.avatarFps", { n: Math.round(st.avatarFps ?? 0) })));
    }
    // where the frame is built (the graphics card, or ffmpeg on the processor)
    if (st && run) right.push(h("span", { title: t("cap.composeTip") }, t(st.gpu ? "cap.composeGpu" : st.ownCanvas ? "cap.composeCpu" : "cap.composeFfmpeg")));
    if (run && lastFrame && performance.now() - previewRate.since < 2000) {
      right.push(h("span", { title: t("cap.previewFpsTip") }, t("cap.previewFps", { n: Math.round(previewRate.fps) })));
    }
    statusEl.replaceChildren(h("div", { class: "cap-stl" }, ...left), h("div", { class: "cap-str" }, ...right));
  }
  if (badgeEl) {
    badgeEl.hidden = !live;
    badgeEl.replaceChildren(
      ...(live?.record ? [h("span", { class: "cap-rec" }, h("i"), "REC")] : []),
      ...(live?.streams.length ? [h("span", { class: "cap-live" }, "LIVE")] : []),
      h("span", { class: "cap-time" }, fmtTime(p.elapsed)),
    );
  }
  if (scenesEl) scenesEl.classList.toggle("busy", switchBusy());
  updateTopBadge(p);
}

function updateTopBadge(p: CapPoll) {
  if (!topBadge) return;
  topBadge.hidden = !live;
  if (!live) return;
  topBadge.replaceChildren(h("i"), live.record ? "REC" : "LIVE", " ", fmtTime(p.elapsed));
  topBadge.classList.toggle("live", !live.record);
}

/** A small "● REC 00:01:23" in the top bar while recording or streaming; a click shows the Record tab. */
/** Whether hotkeys are set: they work while another program is in front, so the tab is made at launch for them. */
export const captureHasHotkeys = () => isTauri() && hotkeyList(cs).length > 0;

export function captureTopBadge(onClick: () => void): HTMLElement {
  topBadge = h("button", { class: "cap-topbadge", hidden: true, onclick: onClick, title: t("ws.capture") });
  return topBadge;
}

// ------------------------------------------------------------ the Settings window

type Page = "output" | "stream" | "video" | "audio" | "hotkeys" | "advanced";
const PAGES: [Page, I18nKey, IconName][] = [
  ["output", "cap.output", "upload"],
  ["stream", "cap.stream", "send"],
  ["video", "cap.video", "film"],
  ["audio", "cap.set.audio", "volume"],
  ["hotkeys", "cap.hk.page", "keyboard"],
  ["advanced", "cap.set.advanced", "wrench"],
];

/** The settings, like OBS's: a page per topic on the left; OK, Cancel and Apply. Stream keys are saved on Apply. */
function openSettings(start: Page = "output") {
  const draft = structuredClone(cs);
  /** typed keys to save, or "" to remove a saved one */
  const keys = new Map<DestId, string>();
  let page = start;
  // the hotkeys are let go while the window is open (so a combo can be pressed into a field) and set again when it closes
  pauseHotkeys(true);
  const nav = h("div", { class: "cap-set-nav", role: "tablist", "aria-orientation": "vertical" });
  const body = h("div", { class: "cap-set-page", role: "tabpanel" });
  const draw = () => {
    const sc = body.scrollTop;
    nav.replaceChildren(
      ...PAGES.map(([id, label, ic]) =>
        h("button", { class: `cap-set-tab${id === page ? " on" : ""}`, role: "tab", "aria-selected": id === page, onclick: () => ((page = id), draw()) }, icon(ic, 15), t(label)),
      ),
    );
    body.replaceChildren(...(live ? [h("div", { class: "cap-warn" }, t("cap.liveNote"))] : []), ...pageOf(page, draft, keys, draw));
    body.scrollTop = sc;
  };
  draw();
  const applyNow = async () => {
    const { sources: _s, scenes: _c, scene: _n, ...rest } = structuredClone(draft);
    Object.assign(cs, rest);
    save();
    for (const [id, k] of keys) {
      try {
        await api.streamKeySet(id, k);
        toast(k ? t("cap.keyStored") : t("cap.keyRemoved"));
      } catch (e) {
        toast(String(e), "error");
      }
    }
    if (keys.size && isTauri()) keysSaved = new Set(await api.streamKeys().catch(() => [...keysSaved]));
    keys.clear();
    await applyAudio();
    sceneChanged();
    renderAll();
    draw();
  };
  const d = dialog(t("cap.settings"), h("div", { class: "cap-set" }, nav, body), [
    h("button", { class: "btn primary", onclick: async () => (await applyNow(), d.close()) }, t("dlg.ok")),
    h("button", { class: "btn", onclick: () => d.close() }, t("dlg.cancel")),
    h("button", { class: "btn", onclick: () => void applyNow() }, t("dlg.apply")),
  ], () => pauseHotkeys(false), { cls: "dlg-wide cap-set-dlg" });
}

/** A field a combo is pressed into (Esc leaves it as it was), and a button that clears it. */
function hotkeyField(s: CapSettings, a: HotkeyAction, label: string, redraw: () => void) {
  const cur = a.kind === "scene" ? (s.hotkeys.scenes[a.id] ?? "") : a.kind === "emo" ? (s.hotkeys.emo[a.emo] ?? "") : a.kind === "emote" ? (s.hotkeys.emote[a.emote] ?? "") : s.hotkeys[a.kind];
  const text = cur ? comboLabel(cur) : "";
  const inp = h("input", {
    class: "cap-text cap-hk",
    "data-hk": a.kind === "scene" ? `scene:${a.id}` : a.kind === "emo" ? `emo:${a.emo}` : a.kind === "emote" ? `emote:${a.emote}` : a.kind,
    readonly: true,
    value: text,
    placeholder: t("cap.hk.none"),
    "aria-label": label,
    onfocus: () => (inp.placeholder = t("cap.hk.press")),
    onblur: () => ((inp.placeholder = t("cap.hk.none")), (inp.value = text)),
    onkeyup: () => {
      if (document.activeElement === inp) inp.value = text;
    },
    onkeydown: (e: KeyboardEvent) => {
      const bare = !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey;
      if (e.key === "Tab" && bare) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape" && bare) {
        inp.blur();
        return;
      }
      const c = comboOf(e);
      if (c === null) {
        // only modifiers held so far: show them
        inp.value = [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Win"].filter(Boolean).join("+") + "+…";
        return;
      }
      if (!c) {
        toast(t("cap.hk.bad"));
        return;
      }
      setHotkey(s.hotkeys, a, c);
      const box = inp.closest(".cap-set-page");
      redraw();
      // the page is drawn anew: the same field keeps the focus (so Esc leaves it rather than closing the window)
      (box?.querySelector(`[data-hk="${inp.dataset.hk}"]`) as HTMLInputElement | null)?.focus();
    },
  }) as HTMLInputElement;
  return row(label, inp, ibtn("x", t("cap.hk.clear"), () => (setHotkey(s.hotkeys, a, ""), redraw()), !cur));
}

// ------------------------------------------------------------ global hotkeys

let hkQueue: Promise<void> = Promise.resolve();
let hkPaused = false;
/** the combos set here (only these are let go: the Voice tab has its own) */
let hkOwn: string[] = [];

/** Lets the hotkeys go (while the settings are open) or sets them again. */
function pauseHotkeys(v: boolean) {
  hkPaused = v;
  syncHotkeys(!v);
}

/** Puts the hotkeys of the settings in place of those set before. They are heard while another program is in front;
 *  one that another program has taken already is reported (when `report`). Calls run one after another. */
function syncHotkeys(report = false) {
  if (!isTauri()) return;
  hkQueue = hkQueue.then(async () => {
    if (hkOwn.length) await unregisterShortcuts(hkOwn).catch(() => {});
    hkOwn = [];
    if (hkPaused) return;
    const failed: string[] = [];
    for (const [combo, a] of hotkeyList(cs)) {
      try {
        await registerShortcut(combo, (e) => {
          if (e.state === "Pressed") runHotkey(a);
        });
        hkOwn.push(combo);
      } catch {
        failed.push(comboLabel(combo));
      }
    }
    if (report && failed.length) toast(t("cap.hk.taken", { keys: failed.join(", ") }), "error");
  });
}

function runHotkey(a: HotkeyAction) {
  if (a.kind === "record") toggleRecord();
  else if (a.kind === "stream") toggleStream();
  else if (a.kind === "next") {
    const i = cs.scenes.findIndex((x) => x.id === cs.scene);
    const next = cs.scenes[(i + 1) % cs.scenes.length];
    if (next) void switchScene(next.id);
  } else if (a.kind === "emo") vtEngineIfAny()?.emotion(a.emo);
  else if (a.kind === "emote") vtEngineIfAny()?.play(a.emote);
  else if (cs.scenes.some((x) => x.id === a.id)) void switchScene(a.id);
}

function pageOf(page: Page, s: CapSettings, keys: Map<DestId, string>, redraw: () => void): HTMLElement[] {
  const encs = encoders().filter((e) => /_(nvenc|amf|qsv)$|^libx26[45]$/.test(e));
  if (page === "output") {
    const enc = pickEncoder(encoders(), s.encoder);
    const pr = presetsOf(enc);
    const folder = s.folder || status?.recordingsDir || "";
    const twitch = s.dests.twitch.on;
    return [
      sec(
        t("cap.stream"),
        row(t("cap.bitrate"), num(s.bitrate, 500, 51000, 500, (v) => ((s.bitrate = Math.round(v)), redraw())), h("span", { class: "cap-unit" }, t("cap.kbps"))),
        twitch && s.bitrate > SERVICES.twitch.maxKbps ? h("div", { class: "cap-warn" }, t("cap.twitchMax", { n: SERVICES.twitch.maxKbps })) : null,
        row(
          t("cap.encoder"),
          select([["auto", `${t("cap.auto")} (${pickEncoder(encoders(), "auto")})`], ...encs.map((e) => [e, e] as [string, string])], s.encoder, (v) => {
            s.encoder = v;
            if (!presetsOf(pickEncoder(encoders(), v)).list.some(([p]) => p === s.preset)) s.preset = "";
            redraw();
          }),
        ),
        row(t("cap.preset"), select([["", `${t("cap.default")} (${pr.def})`], ...pr.list], pr.list.some(([p]) => p === s.preset) ? s.preset : "", (v) => (s.preset = v))),
        row(
          t("cap.audioBitrate"),
          select([64, 96, 128, 160, 192, 224, 256, 320].map((n) => [String(n), String(n)] as [string, string]), String(s.audioBitrate), (v) => ((s.audioBitrate = parseInt(v, 10)), redraw())),
          h("span", { class: "cap-unit" }, t("cap.kbps")),
        ),
        twitch && s.audioBitrate > SERVICES.twitch.maxAudio ? h("div", { class: "cap-warn" }, t("cap.twitchAudio", { n: SERVICES.twitch.maxAudio })) : null,
      ),
      sec(
        t("cap.recording"),
        row(
          t("cap.recPath"),
          h("span", { class: "cap-path", title: folder }, folder || "—"),
          h(
            "button",
            {
              class: "btn btn-sm",
              onclick: async () => {
                const d = (await open({ directory: true, defaultPath: folder || undefined })) as string | null;
                if (d) {
                  s.folder = d;
                  redraw();
                }
              },
            },
            t("cap.browse"),
          ),
        ),
        check(t("cap.noSpaces"), s.noSpaces, (v) => (s.noSpaces = v)),
        row(
          t("cap.recQuality"),
          select(
            (["same", "best", "high", "medium", "small"] as RecQuality[]).map((q) => [q, t(`cap.q.${q}` as I18nKey)] as [string, string]),
            s.quality,
            (v) => ((s.quality = v as RecQuality), redraw()),
          ),
        ),
        s.quality === "same" ? h("div", { class: "cap-hint" }, t("cap.sameNote")) : null,
        row(t("cap.format"), select([["mp4", "MP4"], ["mkv", "MKV"]], s.format, (v) => (s.format = v as "mp4" | "mkv"))),
        check(t("cap.toTimeline"), s.toTimeline, (v) => (s.toTimeline = v)),
      ),
    ];
  }
  if (page === "stream") {
    return [
      ...(["twitch", "youtube", "custom"] as DestId[]).map((id) => destBlock(id, s, keys, redraw)),
      h("div", { class: "cap-hint" }, t("cap.streamNote")),
    ];
  }
  if (page === "video") {
    return [
      sec(
        "",
        row(
          t("cap.resolution"),
          select([["source", t("cap.asSource")], ["2160", "2160p"], ["1440", "1440p"], ["1080", "1080p"], ["720", "720p"]], s.canvas, (v) => (s.canvas = v)),
        ),
        row(t("cap.rate"), fpsIn(s.fps, (v) => (s.fps = v))),
        h("div", { class: "cap-hint" }, t("cap.rateNote")),
        row(t("cap.background"), color(s.background, (v) => (s.background = v), t("cap.background"))),
      ),
    ];
  }
  if (page === "audio") {
    const dev = (which: "mic" | "system") => {
      const a = s[which];
      const list = which === "mic" ? (devices?.mics ?? []) : (devices?.speakers ?? []);
      return sec(
        t(which === "mic" ? "cap.mic" : "cap.system"),
        check(t("cap.on"), a.on, (v) => ((a.on = v), redraw())),
        row(t("cap.device"), select([["", t("cap.default")], ...list.map((d) => [d.id, d.name + (d.isDefault ? " *" : "")] as [string, string])], a.id, (v) => (a.id = v))),
      );
    };
    return [dev("mic"), dev("system")];
  }
  if (page === "hotkeys") {
    return [
      sec(
        "",
        hotkeyField(s, { kind: "record" }, t("cap.hk.record"), redraw),
        hotkeyField(s, { kind: "stream" }, t("cap.hk.stream"), redraw),
        hotkeyField(s, { kind: "next" }, t("cap.hk.next"), redraw),
      ),
      sec(t("cap.scenes"), ...s.scenes.map((sc, i) => hotkeyField(s, { kind: "scene", id: sc.id }, t("cap.hk.scene", { name: sc.name || t("cap.sceneN", { n: i + 1 }) }), redraw))),
      sec(t("cap.hk.avatar"), ...EMO_KEYS.map((e) => hotkeyField(s, { kind: "emo", emo: e }, t(`vt.emo.${e}`), redraw)), h("div", { class: "cap-hint" }, t("cap.hk.avatarNote"))),
      sec(t("cap.hk.emotes"), ...EMOTE_KEYS.map((e) => hotkeyField(s, { kind: "emote", emote: e }, t(`vt.emote.${e}`), redraw))),
      h("div", { class: "cap-hint" }, t("cap.hk.note")),
    ];
  }
  return [
    sec(t("cap.gpuCompose"), check(t("cap.gpuCompose"), s.gpuCompose, (v) => (s.gpuCompose = v)), h("div", { class: "cap-hint" }, t("cap.gpuComposeNote"))),
    sec(t("cap.ownCapture"), check(t("cap.ownCapture"), s.ownCapture, (v) => (s.ownCapture = v)), h("div", { class: "cap-hint" }, t("cap.ownCaptureNote"))),
    sec(t("cap.smoothPreview"), check(t("cap.smoothPreview"), s.smoothPreview, (v) => (s.smoothPreview = v)), h("div", { class: "cap-hint" }, t("cap.smoothPreviewNote"))),
    sec(t("cap.fast"), check(t("cap.fast"), s.fast, (v) => (s.fast = v)), h("div", { class: "cap-hint" }, t("cap.fastNote"))),
  ];
}

function destBlock(id: DestId, s: CapSettings, keys: Map<DestId, string>, redraw: () => void) {
  const d = s.dests[id];
  const sv = SERVICES[id];
  const name = id === "custom" ? t("cap.customServer") : sv.name;
  const pending = keys.get(id);
  const keyIn = h("input", {
    class: "cap-key",
    type: "password",
    "aria-label": `${name}: ${t("cap.key")}`,
    placeholder: pending === "" ? t("cap.keyWillRemove") : keysSaved.has(id) ? t("cap.keySaved") : t("cap.keyHere"),
    autocomplete: "off",
    spellcheck: false,
    oninput: (e: Event) => {
      const v = (e.target as HTMLInputElement).value.trim();
      if (v) keys.set(id, v);
      else keys.delete(id);
    },
  });
  const serverIn = h("input", {
    class: "cap-text",
    "aria-label": `${name}: ${t("cap.server")}`,
    value: d.server,
    list: `cap-srv-${id}`,
    placeholder: "rtmp://…",
    onchange: (e: Event) => (d.server = (e.target as HTMLInputElement).value.trim()),
  });
  return h(
    "div",
    { class: `cap-dest${d.on ? "" : " off"}` },
    h(
      "div",
      { class: "cap-dest-h" },
      h("input", { type: "checkbox", class: "chk", "aria-label": name, checked: d.on, onchange: (e: Event) => ((d.on = (e.target as HTMLInputElement).checked), redraw()) }),
      h("b", {}, name),
      h("span", { class: `cap-dot${keysSaved.has(id) ? " ok" : ""}`, title: keysSaved.has(id) ? t("cap.keySaved") : t("cap.noKeyShort") }),
      sv.keyUrl ? h("button", { class: "cap-link", onclick: () => void api.openUrl(sv.keyUrl!).catch(() => {}) }, t("cap.whereKey")) : null,
    ),
    d.on
      ? h(
          "div",
          { class: "cap-dest-b" },
          row(t("cap.server"), serverIn, h("datalist", { id: `cap-srv-${id}` }, ...sv.servers.map(([v, l]) => h("option", { value: v }, l)))),
          row(
            t("cap.key"),
            keyIn,
            keysSaved.has(id) && pending !== "" ? h("button", { class: "btn btn-sm", onclick: () => (keys.set(id, ""), redraw()) }, t("cap.removeKey")) : null,
          ),
          h("div", { class: "cap-hint" }, t("cap.keyOnApply")),
        )
      : null,
  );
}

// ------------------------------------------------------------ building

/** The source list, its bar and the Properties window (after a change to the layers). */
function refresh() {
  renderSources();
  renderSrcBar();
  renderProps();
}

function renderAll() {
  if (!root) return;
  renderScenes();
  refresh();
  renderMixer();
  renderTrans();
  renderControls();
  if (lastPoll) updateLive(lastPoll);
  paint();
}

export function buildCapture(): HTMLElement {
  preview = h("canvas", { class: "cap-canvas", tabindex: 0, "aria-label": t("cap.previewLabel") });
  badgeEl = h("div", { class: "cap-badge", hidden: true });
  const viewEl = h("div", { class: "cap-view" }, preview, badgeEl);
  srcBarEl = h("div", { class: "cap-srcbar" });
  scenesEl = h("section", { class: "cap-dock cap-d-scenes", "aria-label": t("cap.scenes") });
  sourcesEl = h("section", { class: "cap-dock cap-d-sources", "aria-label": t("cap.sources") });
  mixerEl = h("section", { class: "cap-dock cap-d-mixer", "aria-label": t("cap.mixer") });
  transEl = h("section", { class: "cap-dock cap-d-trans", "aria-label": t("cap.transitions") });
  ctlEl = h("section", { class: "cap-dock cap-d-ctl", "aria-label": t("cap.controls") });
  statusEl = h("footer", { class: "cap-status" });
  const docks = h("div", { class: "cap-docks" }, scenesEl, sourcesEl, mixerEl, transEl, ctlEl);
  root = h("section", { class: "cap", hidden: true, "aria-label": t("ws.capture") }, viewEl, srcBarEl, docks, statusEl);
  preview.addEventListener("pointerdown", onDown);
  preview.addEventListener("pointermove", onMove);
  preview.addEventListener("pointerup", onUp);
  preview.addEventListener("pointercancel", onUp);
  preview.addEventListener("dblclick", (e) => {
    const p = pointAt(e);
    const l = layerAt(p.px, p.py);
    if (l) {
      select_(l.id);
      openProps();
    }
  });
  preview.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    const p = pointAt(e);
    const l = layerAt(p.px, p.py);
    select_(l?.id ?? null);
    paint();
    if (l) layerMenu(l, e.clientX, e.clientY);
    else void addMenu(e.clientX, e.clientY);
  });
  new ResizeObserver(() => paint()).observe(viewEl);
  onImageLoaded(() => {
    paint();
    pushPlanes();
  });
  renderAll();
  updateLive({ running: false, recording: false, streaming: false, elapsed: 0, frameSeq: 0, stats: null, levels: null, liveEdit: false, switching: false });
  // the timeline's record button
  document.addEventListener("nv:recToggle", () => {
    if (live?.record) void stopAll();
    else {
      const was = cs.toTimeline;
      cs.toTimeline = true;
      void goLive({ record: true, streams: live?.streams ?? [] }).finally(() => (cs.toTimeline = was));
    }
  });
  syncHotkeys(true);
  return root;
}

export function showCapture(v: boolean) {
  if (!root || shown === v) return;
  shown = v;
  root.hidden = !v;
  if (v) {
    ensurePolling();
    paint();
    if (!devices) void loadDevices().then(async () => (await applyAudio(), await startPreview()));
    else void (async () => (await applyAudio(), await startPreview()))();
  } else {
    props?.close();
    if (!live && isTauri()) {
      run = null;
      void api.captureIdle().catch(() => {});
      lastFrame?.close();
      lastFrame = null;
    }
  }
  syncView();
}

/** The graphics card draws the preview into the window under the page (as OBS does): no picture comes to the page. */
const nativeView = () => !!(run && shown && lastPoll?.running && lastPoll.stats?.native);

/** The window's preview where the page shows it (the picture's place, `view`), or nowhere; the page clear there. */
let viewSent = "";
function syncView() {
  let rect: [number, number, number, number] | null = null;
  if (nativeView() && preview) {
    const r = preview.getBoundingClientRect();
    const dpr = devicePixelRatio || 1;
    const x = Math.round((r.left + view.x) * dpr),
      y = Math.round((r.top + view.y) * dpr);
    const x2 = Math.round((r.left + view.x + view.w) * dpr),
      y2 = Math.round((r.top + view.y + view.h) * dpr);
    if (x2 > x && y2 > y) rect = [x, y, x2 - x, y2 - y];
  }
  // the page's own background has a hole there (the canvas leaves it clear too: see `paint`)
  const de = document.documentElement;
  de.classList.toggle("nv-hole", !!rect);
  if (rect) {
    const dpr = devicePixelRatio || 1;
    de.style.setProperty("--hole-l", `${rect[0] / dpr}px`);
    de.style.setProperty("--hole-t", `${rect[1] / dpr}px`);
    de.style.setProperty("--hole-r", `${(rect[0] + rect[2]) / dpr}px`);
    de.style.setProperty("--hole-b", `${(rect[1] + rect[3]) / dpr}px`);
  }
  const key = JSON.stringify(rect);
  if (key === viewSent || !isTauri()) return;
  viewSent = key;
  void api.captureView(rect).catch(() => {});
}
