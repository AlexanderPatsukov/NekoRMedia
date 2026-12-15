// The Voice tab's calls into Rust (voice.rs): the engine's install and state, the library of voices, and re-voicing a
// file. The list of voices is kept here so that the tab and the MCP tools see the same one.
import { invoke, log } from "../applog";
import { onEvent } from "../backend";
import { t, type I18nKey } from "../i18n";

export interface Health {
  ok?: boolean;
  torch?: string;
  cuda?: boolean;
  device?: string;
  gpu?: string;
  vram?: number;
  arch?: string;
  error?: string;
}

export interface Info {
  root: string;
  fallback: boolean;
  custom: boolean;
  installed: boolean;
  installing: boolean;
  running: boolean;
  engineBytes: number;
  voicesBytes: number;
  needBytes: number;
  gpu: string;
  driver: string;
  health: Health | null;
}

export interface Voice {
  id: string;
  dir: string;
  name: string;
  /** rvc, instant, trained */
  kind: string;
  pitch: number;
  model: string;
  index: boolean;
  sample?: string | null;
  cover?: string | null;
  size: number;
}

export interface InstallProgress {
  step: "uv" | "python" | "code" | "models" | "packages" | "check";
  p: number;
  detail: string;
}
export interface InstallEnd {
  ok: boolean;
  code: string;
  error: string;
  health: Health | null;
}

export interface FileJob {
  input: string;
  voice: string;
  pitch: number;
  indexRate: number;
  protect: number;
  separate: boolean;
  folder: string;
  tag: string;
}
export interface FileEnd {
  id: string;
  ok: boolean;
  cancelled: boolean;
  code: string;
  error: string;
  output: string;
  size: number;
}

export const info = () => invoke<Info>("voice_info");
export const install = (gpu?: boolean) => invoke<void>("voice_install", { gpu: gpu ?? null });
export const installCancel = () => invoke<void>("voice_install_cancel");
export const removeEngine = () => invoke<void>("voice_remove_engine");
export const setRoot = (to: string) => invoke<string>("voice_set_root", { to });
export const addCancel = () => invoke<void>("voice_add_cancel");
export const sample = (id: string, text: string) => invoke<string>("voice_sample", { id, text });
export const fileCancel = (id: string) => invoke<void>("voice_file_cancel", { id });

// ------------------------------------------------------------ instant clones (Seed-VC, a separate GPL-3.0 download)
export interface SeedInfo {
  installed: boolean;
  installing: boolean;
  running: boolean;
  bytes: number;
  needBytes: number;
  source: string;
  license: string;
  commit: string;
}
export interface Clip {
  path: string;
  /** seconds; 0 and 0 take the whole recording */
  start: number;
  end: number;
}
export interface ClonePlan {
  name: string;
  clips: Clip[];
  separate: boolean;
}
/** The least speech a clone is made from, and the most that is kept (as in voice_seed.rs) */
export const CLONE_MIN = 5;
export const CLONE_MAX = 30;
export const seedInfo = () => invoke<SeedInfo>("voice_seed_info");
export const seedInstall = () => invoke<void>("voice_seed_install");
export const seedRemove = () => invoke<void>("voice_seed_remove");
export const cloneCancel = () => invoke<void>("voice_clone_cancel");
export async function clone(plan: ClonePlan): Promise<Voice> {
  const v = await invoke<Voice>("voice_clone", { plan });
  await refresh();
  return v;
}

// ------------------------------------------------------------ training a voice (RVC v2 on Applio's scripts)
export interface TrainPlan {
  name: string;
  clips: Clip[];
  separate: boolean;
  /** passes over the speech: 100 quick, 200 usual, 400 best */
  epochs: number;
  /** keep voice\train\<id>\ after a good training */
  keep: boolean;
}
export interface TrainState {
  running: boolean;
  name: string;
  /** cut, separate, base, slice, features, train, save, index, done */
  stage: string;
  p: number;
  epoch: number;
  epochs: number;
  eta: number | null;
  stopping: boolean;
  detail: string;
}
export interface TrainEnd {
  ok: boolean;
  code: string;
  error: string;
  voice: Voice | null;
  early: boolean;
  epoch: number;
}
/** Seconds of recording training asks for (the speech in it, pauses cut, has to be a minute at least) */
export const TRAIN_MIN = 90;
/** Under this much recording the model comes out rougher: the page says so */
export const TRAIN_GOOD = 600;
export const trainStart = (plan: TrainPlan) => invoke<void>("voice_train_start", { plan });
export const trainStop = () => invoke<void>("voice_train_stop");
export const trainState = () => invoke<TrainState | null>("voice_train_state");

// ------------------------------------------------------------ the library
let voices: Voice[] = [];
let loaded = false;
const watchers = new Set<() => void>();
export const onVoices = (fn: () => void) => (watchers.add(fn), () => watchers.delete(fn));
export const list = () => voices;
export const byId = (id: string) => voices.find((v) => v.id === id);

export async function refresh(): Promise<Voice[]> {
  voices = await invoke<Voice[]>("voice_list").catch(() => []);
  loaded = true;
  watchers.forEach((f) => f());
  return voices;
}
export const ensure = async () => (loaded ? voices : refresh());

export async function addFiles(paths: string[], name?: string): Promise<Voice> {
  const v = await invoke<Voice>("voice_add_files", { paths, name: name ?? null });
  await refresh();
  return v;
}
export async function addUrl(url: string, name?: string): Promise<Voice> {
  const v = await invoke<Voice>("voice_add_url", { url, name: name ?? null });
  await refresh();
  return v;
}
export async function update(id: string, change: { name?: string; pitch?: number; cover?: string }): Promise<Voice> {
  const v = await invoke<Voice>("voice_update", { id, change });
  await refresh();
  return v;
}
export async function remove(id: string) {
  await invoke<void>("voice_delete", { id });
  await refresh();
}

/** The model files a voice can be made of (the rest of what is dropped on the tab is something to re-voice) */
export const MODEL_EXT = ["pth", "index", "onnx", "zip"];
export const extOf = (p: string) => (/\.([^.\\/]+)$/.exec(p)?.[1] ?? "").toLowerCase();

// ------------------------------------------------------------ errors
/** Rust's errors start with a code ("badLink", "offline: …"); the person reads a sentence, the log keeps the rest. */
export function errMsg(e: unknown, from = "voice"): string {
  const s = typeof e === "string" ? e : e instanceof Error ? e.message : String(e);
  const code = /^([a-zA-Z]+)(?::|$)/.exec(s)?.[1] ?? "";
  const known = ["noModel", "badLink", "badArchive", "offline", "disk", "hash", "noEngine", "noVoice", "noAudio", "engineDied", "badPicture", "notEmpty", "busy", "noSpeech", "download", "cancelled", "liveOn", "noSeed", "tooShort", "tooEarly", "training"];
  if (code !== "cancelled") log("warn", from, s);
  return known.includes(code) ? t(`vc.err.${code}` as I18nKey) : t("vc.err.failed");
}

// ------------------------------------------------------------ re-voicing files
type FileWatch = { stage?: (s: string) => void; end: (e: FileEnd) => void };
const fileWatch = new Map<string, FileWatch>();
let listening = false;
async function listen() {
  if (listening) return;
  listening = true;
  await onEvent<{ id: string; stage: string }>("voice-file-progress", (e) => fileWatch.get(e.id)?.stage?.(e.stage));
  await onEvent<FileEnd>("voice-file-end", (e) => {
    const w = fileWatch.get(e.id);
    fileWatch.delete(e.id);
    w?.end(e);
  });
}

let seq = 0;
/** Starts one file; resolves with the reserved output path; `w.end` is called once when it is over. */
export async function fileStart(job: FileJob, w: FileWatch): Promise<{ id: string; output: string }> {
  await listen();
  const id = `vf${Date.now().toString(36)}${seq++}`;
  fileWatch.set(id, w);
  try {
    const output = await invoke<string>("voice_file_start", { id, job });
    return { id, output };
  } catch (e) {
    fileWatch.delete(id);
    throw e;
  }
}

/** For the MCP tool: re-voices a file and waits for the end (or `wait` seconds). */
export function fileRun(job: FileJob, wait: number): Promise<FileEnd | { id: string; output: string; stillRunning: true }> {
  return new Promise((done, fail) => {
    let started: { id: string; output: string } | null = null;
    let timer = 0;
    fileStart(job, {
      end: (e) => {
        clearTimeout(timer);
        done(e);
      },
    })
      .then((s) => {
        started = s;
        timer = window.setTimeout(() => done({ ...started!, stillRunning: true }), wait * 1000);
      })
      .catch(fail);
  });
}
