// The Converter's list and queue: files are read (what they are, how long, how large), given a target, and converted
// in lanes: video and sound one at a time (ffmpeg uses every core), pictures two at a time, documents one at a time.
// Cancelling stops the job and deletes what it had written. The tab (panel.ts) and the MCP tools both use this.
import { api, fileUrl, isTauri, onEvent } from "../backend";
import { errText, invoke, log } from "../applog";
import { t, type I18nKey } from "../i18n";
import * as F from "./formats";
import { Cancelled, convertDocument, convertPicture, reserve, webpFrames, type Work } from "./make";

export type State = "reading" | "ready" | "waiting" | "running" | "done" | "failed" | "cancelled";
/** a GIF's part and look */
export interface GifOpts {
  start: number;
  end: number;
  fps: number;
  width: number;
}
export interface Row {
  id: string;
  path: string;
  name: string;
  size: number;
  /** null until read, and when it could not be read */
  facts: F.Facts | null;
  dur: number;
  w: number;
  h: number;
  fps: number;
  /** an animated WebP: its frames are taken out before ffmpeg sees them */
  animWebp: boolean;
  /** the format to make */
  target: string;
  /** "compress": an MP4 of this many megabytes */
  compressMb?: number;
  /** for a GIF (and an animated WebP) made from a video or an animation */
  gif?: GifOpts;
  state: State;
  /** 0..1, or -1 while the length is not known */
  progress: number;
  /** why it failed, in the person's language */
  error: string;
  /** the files written */
  outputs: string[];
  outSize: number;
  /** a folder for this row's files, in place of the settings' (the MCP tools) */
  dir?: string;
  /** "already": smaller than asked, left alone; "bigGif": a GIF over 20 MB */
  note: "" | "already" | "bigGif";
}

// ------------------------------------------------------------------ settings
export interface Settings {
  /** next to the source, or into `dir` */
  where: "next" | "dir";
  dir: string;
  quality: F.Quality;
  /** the graphics card's H.264 encoder when there is one */
  gpu: boolean;
  /** the size of "Compress to N MB" */
  mb: number;
  gifFps: number;
  gifWidth: number;
}
const KEY = "nv.convert";
const DEF: Settings = { where: "next", dir: "", quality: "balance", gpu: true, mb: 50, gifFps: 15, gifWidth: 480 };
export const settings: Settings = (() => {
  try {
    return { ...DEF, ...JSON.parse(localStorage.getItem(KEY) ?? "{}") };
  } catch {
    return { ...DEF };
  }
})();
export function saveSettings(p: Partial<Settings>) {
  Object.assign(settings, p);
  try {
    localStorage.setItem(KEY, JSON.stringify(settings));
  } catch {}
  changed();
}

// ------------------------------------------------------------------ the list
const list: Row[] = [];
const subs = new Set<() => void>();
let queued = false;
/** the tab redraws once a frame at most, however many rows moved */
function changed() {
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => {
    queued = false;
    for (const f of subs) f();
  });
}
export function onChange(f: () => void) {
  subs.add(f);
  return () => subs.delete(f);
}
export const rows = (): readonly Row[] => list;
export const rowById = (id: string) => list.find((r) => r.id === id);
export const busy = () => list.some((r) => r.state === "running" || r.state === "waiting");
let seq = 0;

const expand = async (paths: string[]) =>
  isTauri() ? await invoke<{ path: string; name: string; size: number }[]>("convert_expand", { paths }) : paths.map((p) => ({ path: p, name: p.split(/[\\/]/).pop()!, size: 0 }));
const newRow = (it: { path: string; name: string; size: number }): Row => ({ id: `cv${Date.now().toString(36)}${seq++}`, path: it.path, name: it.name, size: it.size, facts: null, dur: 0, w: 0, h: 0, fps: 0, animWebp: false, target: "", state: "reading", progress: 0, error: "", outputs: [], outSize: 0, note: "" });

/** Adds files and folders (all supported files inside); each is read in the background. The new rows. */
export async function addPaths(paths: string[]): Promise<Row[]> {
  const items = await expand(paths);
  const have = new Set(list.filter((r) => r.state !== "done" && r.state !== "failed" && r.state !== "cancelled").map((r) => r.path.toLowerCase()));
  const added: Row[] = [];
  for (const it of items) {
    if (!F.kindByExt(it.path) || have.has(it.path.toLowerCase())) continue;
    have.add(it.path.toLowerCase());
    const r = newRow(it);
    list.push(r);
    added.push(r);
  }
  changed();
  await Promise.all(added.map((r) => read(r)));
  return added;
}
/** Files read as the list would read them, without adding them (the MCP tools' look before converting). */
export async function inspect(paths: string[]): Promise<Row[]> {
  const items = (await expand(paths)).filter((it) => F.kindByExt(it.path)).slice(0, 500);
  const out = items.map(newRow);
  await Promise.all(out.map((r) => read(r, true)));
  return out;
}
/** what a file is: probed by ffmpeg for video, sound and animation; pictures and documents by their names */
async function read(r: Row, quiet = false) {
  const kind = F.kindByExt(r.path)!;
  const e = F.extOf(r.path);
  try {
    if (kind === "video" || kind === "audio" || kind === "anim") {
      const i = await api.probe(r.path);
      Object.assign(r, { dur: i.duration, w: i.width, h: i.height, fps: i.fps, size: i.size || r.size });
      if (kind === "audio" && !i.hasAudio) throw new Error("no sound");
      if (kind === "video" && !i.hasVideo && !i.hasAudio) throw new Error("no streams");
      r.facts = kind === "video" && !i.hasVideo ? { kind: "audio" } : { kind, video: i.hasVideo, audio: i.hasAudio };
    } else if (kind === "image" && e === "webp") {
      const head = new Uint8Array(await (await fetch(fileUrl(r.path), { headers: { Range: "bytes=0-31" } })).arrayBuffer()).subarray(0, 32);
      r.animWebp = F.isAnimWebp(head);
      r.facts = r.animWebp ? { kind: "anim", video: true, audio: false } : { kind };
    } else r.facts = { kind };
    if (r.facts.kind === "image" && !F.RAW_EXT.includes(e) && e !== "psd" && e !== "psb") {
      const i = await api.probe(r.path).catch(() => null);
      if (i) Object.assign(r, { w: i.width, h: i.height });
    }
    r.target = F.defaultTarget(r.path, r.facts);
    r.state = "ready";
  } catch (err) {
    if (quiet) Object.assign(r, { state: "failed", error: t("cv.err.read") });
    else fail(r, t("cv.err.read"), `read ${r.path}: ${errText(err)}`);
  }
  if (!quiet) changed();
}
function fail(r: Row, msg: string, detail: string) {
  r.state = "failed";
  r.error = msg;
  log("error", "convert", detail);
}

export const targets = (r: Row) => (r.facts ? F.targetsFor(r.path, r.facts) : []);
export const canCompress = (r: Row) => !!r.facts && F.actionFits("compress", r.path, r.facts);
/** Sets what a row becomes: a format, or "compress" to `mb`; a finished row can be done again. */
export function setTarget(r: Row, target: string, mb?: number) {
  if (r.state === "running" || r.state === "waiting" || !r.facts) return;
  if (target === "compress") {
    if (!F.actionFits("compress", r.path, r.facts)) return;
    r.compressMb = mb ?? r.compressMb ?? settings.mb;
    r.target = "mp4";
  } else {
    if (!targets(r).includes(target)) return;
    r.target = target;
    r.compressMb = undefined;
    // a GIF of a whole video would be enormous: the first ten seconds until a part is chosen
    if ((target === "gif" || target === "webp") && r.facts.kind === "video" && !r.gif) r.gif = gifDefaults(r);
  }
  if (r.target !== "gif" && !(r.facts.kind !== "image" && r.target === "webp")) r.gif = undefined;
  reset(r);
  changed();
}
/** a GIF's first look: ten seconds of a video, the whole of an animation at its own size and rate */
export function gifDefaults(r: Row): GifOpts {
  if (r.facts?.kind === "anim") return { start: 0, end: 0, fps: r.fps > 0 ? Math.min(30, r.fps) : settings.gifFps, width: r.w ? Math.min(960, r.w) : settings.gifWidth };
  return { start: 0, end: r.dur > 0 ? Math.min(r.dur, 10) : 10, fps: settings.gifFps, width: Math.min(settings.gifWidth, r.w || settings.gifWidth) };
}
export function setGif(r: Row, g: GifOpts, fmt: "gif" | "webp" = "gif") {
  if (r.state === "running" || r.state === "waiting" || !r.facts || !targets(r).includes(fmt)) return;
  r.target = fmt;
  r.compressMb = undefined;
  r.gif = g;
  reset(r);
  changed();
}
function reset(r: Row) {
  if (r.state === "done" || r.state === "failed" || r.state === "cancelled") {
    r.state = "ready";
    r.error = "";
    r.note = "";
    r.progress = 0;
    r.outputs = [];
    r.outSize = 0;
  }
}

/** A quick action on the given rows (all when none): the ones it fits get it; the number skipped. */
export function applyAction(a: F.Action, ids?: string[], mb?: number): { done: string[]; skipped: number } {
  const done: string[] = [];
  let skipped = 0;
  for (const r of list) {
    if ((ids && !ids.includes(r.id)) || !r.facts || r.state === "running" || r.state === "waiting") continue;
    if (!F.actionFits(a, r.path, r.facts)) {
      skipped++;
      continue;
    }
    if (a === "compress") setTarget(r, "compress", mb);
    else if (a === "gif") setGif(r, gifDefaults(r));
    else setTarget(r, a);
    done.push(r.id);
  }
  return { done, skipped };
}

export function remove(id: string) {
  const i = list.findIndex((r) => r.id === id);
  if (i < 0) return;
  if (list[i].state === "running" || list[i].state === "waiting") cancel(id);
  list.splice(i, 1);
  changed();
}
export function clearFinished() {
  for (let i = list.length - 1; i >= 0; i--) if (list[i].state === "done" || list[i].state === "failed" || list[i].state === "cancelled") list.splice(i, 1);
  changed();
}

// ------------------------------------------------------------------ running
type Lane = "media" | "image" | "office";
const LIMIT: Record<Lane, number> = { media: 1, image: 2, office: 1 };
const laneOf = (r: Row): Lane => {
  const e = F.engineFor(r.facts!.kind, r.target);
  return e === "ffmpeg" ? "media" : e;
};
/** the rows in progress, with what stops each */
const live = new Map<string, { cancelled: boolean }>();
/** ffmpeg jobs waiting for their end */
const ends = new Map<string, (e: End) => void>();
interface End {
  id: string;
  ok: boolean;
  cancelled: boolean;
  code: string;
  error: string;
  output: string;
  size: number;
  note: string;
}
if (isTauri()) {
  void onEvent<{ id: string; p: number }>("convert-progress", (e) => {
    const r = rowById(e.id);
    if (!r || r.state !== "running") return;
    r.progress = e.p < 0 ? -1 : r.animWebp ? 0.3 + 0.7 * e.p : e.p;
    changed();
  });
  void onEvent<End>("convert-end", (e) => {
    const f = ends.get(e.id);
    ends.delete(e.id);
    f?.(e);
  });
}

/** Starts the ready rows (or the given ones); they run in their lanes. */
export function start(ids?: string[]) {
  // by name, a finished one runs again; "start all" takes the ready ones
  for (const r of list) if ((ids ? ids.includes(r.id) && r.state !== "running" && r.state !== "waiting" && r.state !== "reading" : r.state === "ready") && r.facts && r.target) {
    reset(r);
    r.state = "waiting";
  }
  pump();
  changed();
}
function pump() {
  const running: Record<Lane, number> = { media: 0, image: 0, office: 0 };
  for (const r of list) if (r.state === "running") running[laneOf(r)]++;
  for (const r of list) {
    if (r.state !== "waiting") continue;
    const lane = laneOf(r);
    if (running[lane] >= LIMIT[lane]) continue;
    running[lane]++;
    void run(r);
  }
}
export function cancel(id: string) {
  const r = rowById(id);
  if (!r) return;
  if (r.state === "waiting") {
    r.state = "cancelled";
    changed();
    return;
  }
  const l = live.get(id);
  if (l) l.cancelled = true;
  if (r.state === "running" && isTauri()) void invoke("convert_cancel", { id }).catch(() => {});
}
export function cancelAll() {
  for (const r of list) if (r.state === "waiting" || r.state === "running") cancel(r.id);
}

/** the folder to write to, when not next to the source */
const outDir = (r: Row) => r.dir || (settings.where === "dir" && settings.dir ? settings.dir : undefined);
const tagOf = (r: Row) => (r.compressMb ? t("cv.tag.compressed") : undefined);

async function run(r: Row) {
  r.state = "running";
  r.progress = -1;
  changed();
  const flag = { cancelled: false };
  live.set(r.id, flag);
  const work: Work = {
    cancelled: () => flag.cancelled,
    progress: (p) => {
      r.progress = p;
      changed();
    },
  };
  const kind = r.facts!.kind;
  const engine = F.engineFor(kind, r.target);
  try {
    if (engine === "ffmpeg") await runFfmpeg(r, work);
    else {
      const written: string[] = [];
      const name = async (ext: string, part?: string) => {
        const p = await reserve(F.outPath(r.path, ext, { dir: outDir(r), part }));
        written.push(p);
        r.outputs = [...written];
        return p;
      };
      try {
        if (engine === "image") await convertPicture(r.path, r.target, await name(r.target), settings.quality, work);
        else await convertDocument(r.path, kind, r.target, { name }, work);
        if (flag.cancelled) throw new Cancelled();
        const sizes = await Promise.all(written.map((p) => statSize(p)));
        if (sizes.some((s) => s === 0)) throw new Error("nothing was written");
        r.outSize = sizes.reduce((a, b) => a + b, 0);
        r.state = "done";
      } catch (e) {
        // what was started is deleted: a half-written file is worse than none
        for (const p of written) void api.removeFile(p).catch(() => {});
        r.outputs = [];
        throw e;
      }
    }
  } catch (e) {
    if (e instanceof Cancelled || flag.cancelled) r.state = "cancelled";
    else fail(r, writeError(e) ? t("cv.err.write") : t("cv.err.other", { e: shortErr(e) }), `${r.path} → ${r.target}: ${errText(e)}`);
  } finally {
    live.delete(r.id);
    r.progress = r.state === "done" ? 1 : 0;
    changed();
    pump();
    doneWaiters();
  }
}
const writeError = (e: unknown) => /denied|permission|folder|directory|os error (3|5)\b|отказано/i.test(errText(e));
const shortErr = (e: unknown) => errText(e).split("\n")[0].slice(0, 160);
async function statSize(p: string): Promise<number> {
  const [it] = await invoke<{ size: number }[]>("convert_expand", { paths: [p] }).catch(() => []);
  return it?.size ?? 0;
}

async function runFfmpeg(r: Row, work: Work) {
  let input = r.path;
  let seqFps: number | undefined;
  let temp: string | undefined;
  if (r.animWebp) {
    const fr = await webpFrames(r.path, work, r.target === "png" || r.target === "jpg");
    Object.assign(r, { fps: r.fps || fr.fps, w: r.w || fr.width });
    input = fr.pattern;
    seqFps = fr.fps;
    temp = fr.dir;
  }
  const g = r.target === "gif" || r.target === "webp" ? r.gif : undefined;
  // a GIF or WebP made from an animation keeps its own width (up to the usual 480 unless chosen) and rate
  const width = g?.width ?? (r.facts!.kind === "anim" ? Math.min(r.w || settings.gifWidth, 960) : settings.gifWidth);
  const fps = g?.fps ?? (r.facts!.kind === "anim" ? Math.min(r.fps || settings.gifFps, 30) : settings.gifFps);
  const job = {
    input,
    seqFps,
    temp,
    output: F.outPath(r.path, r.target, { dir: outDir(r), tag: tagOf(r) }),
    format: r.target,
    action: r.compressMb ? "compress" : "",
    targetMb: r.compressMb,
    start: g && g.start > 0 ? g.start : undefined,
    end: g && g.end > g.start ? g.end : undefined,
    fps,
    width,
    quality: settings.quality,
    gpu: settings.gpu,
  };
  const ended = new Promise<End>((res) => ends.set(r.id, res));
  try {
    r.outputs = [await invoke<string>("convert_start", { id: r.id, job })];
  } catch (e) {
    ends.delete(r.id);
    if (temp) void invoke("convert_drop_temp", { dir: temp }).catch(() => {});
    throw e;
  }
  // called off while the frames were being taken out: ffmpeg had not started yet
  if (work.cancelled()) void invoke("convert_cancel", { id: r.id }).catch(() => {});
  const e = await ended;
  if (e.cancelled) throw new Cancelled();
  if (!e.ok) {
    r.outputs = [];
    const key = `cv.err.${e.code || "failed"}` as I18nKey;
    r.state = "failed";
    r.error = t(key, { mb: String(r.compressMb ?? ""), fmt: r.target.toUpperCase() });
    if (r.error === key) r.error = t("cv.err.failed");
    return;
  }
  if (e.note === "already") {
    r.outputs = [];
    r.note = "already";
    r.state = "done";
    return;
  }
  r.outputs = [e.output];
  r.outSize = e.size;
  if (r.target === "gif" && e.size > 20 * 1024 * 1024) r.note = "bigGif";
  r.state = "done";
}

// ------------------------------------------------------------------ waiting for rows (the MCP tools)
const waiters: { ids: string[]; done: () => void }[] = [];
function doneWaiters() {
  for (let i = waiters.length - 1; i >= 0; i--) {
    const w = waiters[i];
    if (w.ids.every((id) => {
      const s = rowById(id)?.state;
      return s === undefined || s === "done" || s === "failed" || s === "cancelled";
    })) {
      waiters.splice(i, 1);
      w.done();
    }
  }
}
/** Resolves once none of the rows is waiting or running. */
export function whenFinished(ids: string[]): Promise<void> {
  return new Promise((done) => {
    waiters.push({ ids, done });
    doneWaiters();
  });
}

// ------------------------------------------------------------------ for a neural network (src/mcp)
/** a row as the MCP tools report it */
export function report(r: Row) {
  return {
    path: r.path,
    kind: r.facts?.kind ?? null,
    state: r.state,
    to: r.compressMb ? `mp4 under ${r.compressMb} MB` : r.target || undefined,
    progress: r.state === "running" && r.progress >= 0 ? Math.round(r.progress * 100) / 100 : undefined,
    outputs: r.outputs.length ? r.outputs : undefined,
    sizeBytes: r.state === "done" && r.outSize ? r.outSize : undefined,
    note: r.note === "already" ? `already under ${r.compressMb} MB: nothing written` : r.note === "bigGif" ? "the GIF is over 20 MB" : undefined,
    error: r.state === "failed" ? r.error : undefined,
  };
}
/** the newest row of each of these files (by path) */
export async function rowsFor(paths: string[]): Promise<Row[]> {
  const want = (await expand(paths)).map((i) => i.path.toLowerCase());
  const out: Row[] = [];
  for (const p of want) {
    const r = [...list].reverse().find((x) => x.path.toLowerCase() === p);
    if (r && !out.includes(r)) out.push(r);
  }
  return out;
}
export interface RunSpec {
  format?: string;
  action?: "compress" | "audio" | "gif";
  mb?: number;
  start?: number;
  end?: number;
  fps?: number;
  width?: number;
  dir?: string;
  /** seconds to wait for the result (the rest goes on in the app) */
  wait?: number;
}
/** Puts files in the list with one target for all, starts them and waits (up to `wait` seconds) for the results. */
export async function runPaths(paths: string[], o: RunSpec) {
  await addPaths(paths);
  const all = await rowsFor(paths);
  const problems: string[] = [];
  const go: Row[] = [];
  for (const r of all) {
    if (r.state === "running" || r.state === "waiting") {
      problems.push(`${r.path}: already converting`);
      continue;
    }
    if (!r.facts) {
      problems.push(`${r.path}: ${r.error || "cannot read it"}`);
      continue;
    }
    r.dir = o.dir;
    const can = targets(r);
    const say = (why: string) => problems.push(`${r.path}: ${why} (it can become: ${can.join(", ") || "nothing"}${canCompress(r) ? "; or action compress" : ""})`);
    if (o.action === "compress") {
      if (!F.actionFits("compress", r.path, r.facts)) {
        say("only a video can be compressed to a size");
        continue;
      }
      if (!(o.mb && o.mb >= 1)) throw new Error("mb (the size in megabytes, 1 or more) is needed for compress");
      setTarget(r, "compress", o.mb);
    } else if (o.action === "gif" || ((o.format === "gif" || o.format === "webp") && (o.start !== undefined || o.end !== undefined) && r.facts.kind !== "image")) {
      const fmt = o.format === "webp" ? "webp" : "gif";
      if (!can.includes(fmt)) {
        say(`it cannot become ${fmt}`);
        continue;
      }
      const start = Math.max(0, o.start ?? 0);
      const end = o.end !== undefined && o.end > start ? o.end : r.dur > 0 ? Math.min(r.dur, start + 10) : start + 10;
      setGif(r, { start, end, fps: Math.min(30, Math.max(1, o.fps ?? settings.gifFps)), width: Math.min(1920, Math.max(16, Math.round(o.width ?? Math.min(settings.gifWidth, r.w || settings.gifWidth)))) }, fmt);
    } else {
      const fmt = (o.format ?? (o.action === "audio" ? "mp3" : "")).toLowerCase().replace(/^\./, "").replace(/^jpeg$/, "jpg").replace(/^tif$/, "tiff");
      if (!fmt) throw new Error("give a format, or an action (compress, audio, gif)");
      if (!can.includes(fmt)) {
        say(`it cannot become ${fmt}`);
        continue;
      }
      setTarget(r, fmt);
    }
    go.push(r);
  }
  const ids = go.map((r) => r.id);
  start(ids);
  const wait = Math.min(600, Math.max(0, o.wait ?? 240));
  await Promise.race([whenFinished(ids), new Promise((res) => setTimeout(res, wait * 1000))]);
  const unfinished = go.some((r) => r.state === "running" || r.state === "waiting");
  return {
    results: go.map(report),
    problems: problems.length ? problems : undefined,
    stillRunning: unfinished ? "some files are still converting in the app: call convert_formats with the same paths later to see how they ended" : undefined,
  };
}
