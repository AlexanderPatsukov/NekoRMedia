// Where a composition goes: rendered frame by frame at full size (exact footage frames, vector layers drawn at their
// own resolution) into a WebM clip (see-through when the composition is), then onto the video timeline. The clip
// remembers its composition: rendering again replaces its picture and keeps its place, trims and effects. With
// "live" on, that happens by itself a moment after each change.
import { api, isTauri } from "../backend";
import { placeSequential } from "../clipboard";
import { GLRenderer } from "../gl";
import { t } from "../i18n";
import { importPaths } from "../media";
import { workDir } from "../paint/io";
import { S, commit as commitVideo, emit, exitThumb, snapshot as snapVideo } from "../store";
import { dialog, h, timecode, toast } from "../ui";
import type { Comp } from "./model";
import { beginFrame, drawComp, prepare } from "./render";
import { changed, compById, onEdit } from "./state";

const safeName = (s: string) => s.replace(/[^\p{L}\p{N}_-]+/gu, "_").slice(0, 40) || "comp";

export interface Job {
  cancel: boolean;
  done: number;
  total: number;
}

let renderer: { canvas: HTMLCanvasElement; g: GLRenderer } | null = null;
function rendererFor(w: number, hh: number) {
  if (!renderer) {
    const canvas = h("canvas", { width: w, height: hh });
    renderer = { canvas, g: new GLRenderer(canvas) };
  }
  if (renderer.canvas.width !== w || renderer.canvas.height !== hh) {
    renderer.canvas.width = w;
    renderer.canvas.height = hh;
  }
  return renderer.g;
}

/** One frame of a composition at its full size, as a picture with straight (not premultiplied) alpha. */
export async function renderFrame(c: Comp, time: number): Promise<HTMLCanvasElement> {
  const W = c.width,
    H = c.height;
  await prepare(c, time, 0);
  const g = rendererFor(W, H);
  g.begin({ s: 1, ox: 0, oy: 0, cw: W, ch: H, dpr: 1 }, W, H, "#000000", "#000000");
  g.beginOffscreen(W, H);
  beginFrame(g);
  drawComp(g, c, time, { ratio: 1, maxW: 0, bg: !c.transparent });
  const gl = g.gl;
  const px = new Uint8Array(W * H * 4);
  gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px);
  g.endOffscreen();
  const out = h("canvas", { width: W, height: H });
  const ctx = out.getContext("2d")!;
  const img = ctx.createImageData(W, H);
  const d = img.data;
  // bottom-up rows, premultiplied -> top-down, straight
  for (let y = 0; y < H; y++) {
    const src = (H - 1 - y) * W * 4,
      dst = y * W * 4;
    for (let x = 0; x < W * 4; x += 4) {
      const a = px[src + x + 3];
      const k = a > 0 ? 255 / a : 0;
      d[dst + x] = Math.min(255, px[src + x] * k);
      d[dst + x + 1] = Math.min(255, px[src + x + 1] * k);
      d[dst + x + 2] = Math.min(255, px[src + x + 2] * k);
      d[dst + x + 3] = a;
    }
  }
  ctx.putImageData(img, 0, 0);
  return out;
}

async function pngBytes(c: HTMLCanvasElement): Promise<Uint8Array> {
  const b = await new Promise<Blob | null>((res) => c.toBlob(res, "image/png"));
  if (!b) throw new Error("PNG");
  return new Uint8Array(await b.arrayBuffer());
}

/** Renders the whole composition to a WebM file in the app's work folder; returns its path. */
export async function renderComp(c: Comp, job: Job, frame?: (pic: HTMLCanvasElement) => void): Promise<string> {
  if (!isTauri()) throw new Error(t("pt.noBackend"));
  const dir = await workDir();
  if (!dir) throw new Error(t("pt.noBackend"));
  const stamp = Date.now();
  const folder = `${dir}\\${safeName(c.name)}_comp_${stamp}`;
  const n = Math.max(1, Math.round(c.dur * c.fps));
  job.total = n;
  const files: string[] = [];
  try {
    for (let i = 0; i < n; i++) {
      if (job.cancel) throw new Error("cancelled");
      const pic = await renderFrame(c, i / c.fps);
      const p = `${folder}\\f_${String(i + 1).padStart(5, "0")}.png`;
      await api.writeBinary(p, await pngBytes(pic));
      files.push(p);
      job.done = i + 1;
      frame?.(pic);
    }
    const video = `${dir}\\${safeName(c.name)}_${stamp}.webm`;
    await api.encodeSequence(`${folder}\\f_%05d.png`, c.fps, !!c.transparent, video);
    return video;
  } finally {
    // the frames are not needed once the clip is made
    for (const f of files) await api.removeFile(f).catch(() => {});
  }
}

/**
 * Puts a render on the timeline: into the composition's clip while it is there (its place, trims and effects
 * kept; its length follows the render when it showed it to the end), else at the playhead. Returns the clip's id.
 * The render it replaces leaves the project when no other clip shows it.
 */
export async function placeComp(c: Comp, path: string): Promise<string | null> {
  if (S.mode === "thumb") exitThumb();
  const before = snapVideo();
  const m = (await importPaths([path], true))[0];
  if (!m) return null;
  const clipId = c.live?.clipId ?? null;
  const clip = clipId ? S.project.clips.find((x) => x.id === clipId) : undefined;
  if (clip) {
    const old = S.project.media.find((x) => x.id === clip.mediaId);
    const sp = clip.speed || 1;
    if (m.kind === "video" && m.duration > 0) {
      const toEnd = !old || old.kind !== "video" || clip.in + clip.dur * sp >= old.duration - 1e-3;
      if (toEnd || clip.in + clip.dur * sp > m.duration) clip.dur = Math.max(1 / S.project.seq.fps, (m.duration - Math.min(clip.in, m.duration)) / sp);
    }
    clip.mediaId = m.id;
    clip.compId = c.id;
    if (old && old.id !== m.id && !S.project.clips.some((x) => x.mediaId === old.id)) S.project.media = S.project.media.filter((x) => x.id !== old.id);
    commitVideo(before);
    emit("project", "media");
    return clip.id;
  }
  const made = placeSequential([m], S.time);
  const vis = made.find((x) => x.kind !== "audio") ?? made[0];
  if (vis) vis.compId = c.id;
  S.selClips = new Set(made.map((x) => x.id));
  commitVideo(before);
  emit("selection", "project", "media");
  toast(t("mo.inserted", { tc: timecode(S.time, S.project.seq.fps) }));
  return vis?.id ?? null;
}

/** Renders with a progress window, then puts the clip on the timeline. */
export function renderToVideo(c: Comp) {
  const job: Job = { cancel: false, done: 0, total: 1 };
  const bar = h("progress", { max: 1, value: 0, class: "mo-prog" }) as HTMLProgressElement;
  const label = h("div", { class: "mo-dim" }, t("mo.rendering"));
  const preview = h("canvas", { class: "mo-rprev", width: 320, height: Math.round((320 * c.height) / c.width) });
  const cancel = h("button", { class: "btn", onclick: () => (job.cancel = true) }, t("dlg.cancel"));
  const d = dialog(t("mo.renderTitle", { name: c.name }), h("div", { class: "mo-render" }, preview, bar, label), [cancel]);
  const pg = preview.getContext("2d")!;
  void renderComp(c, job, (pic) => {
    bar.max = job.total;
    bar.value = job.done;
    label.textContent = `${job.done} / ${job.total}`;
    pg.clearRect(0, 0, preview.width, preview.height);
    pg.drawImage(pic, 0, 0, preview.width, preview.height);
  })
    .then(async (path) => {
      d.close();
      const id = await placeComp(c, path);
      c.live = { on: c.live?.on ?? false, clipId: id };
      changed("doc");
    })
    .catch((e) => {
      d.close();
      if (!job.cancel) toast(String(e instanceof Error ? e.message : e), "error");
    });
}

// ------------------------------------------------------------ live clip

export type LiveState = "off" | "waiting" | "rendering" | "idle";
const lives = new Map<string, { timer: ReturnType<typeof setTimeout> | null; job: Job | null; state: LiveState }>();
let onState: (id: string, s: LiveState) => void = () => {};
export const onLiveState = (f: typeof onState) => (onState = f);
export const liveState = (id: string): LiveState => lives.get(id)?.state ?? "off";

function setState(id: string, s: LiveState) {
  const l = lives.get(id)!;
  if (l.state === s) return;
  l.state = s;
  onState(id, s);
}

/** After an edit: every live composition renders again a moment later (one being rendered starts over). */
function edited() {
  for (const c of S.project.comps ?? []) {
    if (!c.live?.on) continue;
    let l = lives.get(c.id);
    if (!l) lives.set(c.id, (l = { timer: null, job: null, state: "off" }));
    if (l.timer) clearTimeout(l.timer);
    if (l.job) l.job.cancel = true;
    setState(c.id, "waiting");
    const id = c.id;
    l.timer = setTimeout(() => void runLive(id), 1500);
  }
}
onEdit(edited);

async function runLive(id: string) {
  const l = lives.get(id)!;
  l.timer = null;
  const c = compById(id);
  if (!c?.live?.on) return setState(id, "off");
  const job: Job = { cancel: false, done: 0, total: 1 };
  l.job = job;
  setState(id, "rendering");
  try {
    // a copy: edits during the render go to the next one
    const path = await renderComp(structuredClone(c), job);
    if (job.cancel) return;
    const clip = await placeComp(c, path);
    if (c.live) c.live.clipId = clip;
    setState(id, "idle");
  } catch (e) {
    if (job.cancel) return;
    setState(id, "idle");
    toast(String(e instanceof Error ? e.message : e), "error");
  } finally {
    if (l.job === job) l.job = null;
  }
}

/** Turns a composition's live clip on or off (on: renders now when it has no clip yet). */
export function setLive(c: Comp, on: boolean) {
  c.live = { on, clipId: c.live?.clipId ?? null };
  if (on) {
    if (!lives.has(c.id)) lives.set(c.id, { timer: null, job: null, state: "idle" });
    void runLive(c.id);
  } else {
    const l = lives.get(c.id);
    if (l?.timer) clearTimeout(l.timer);
    if (l?.job) l.job.cancel = true;
    if (l) setState(c.id, "off");
  }
  changed("doc");
}
