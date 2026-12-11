// Where a 3D render goes: the render window (progress, the picture, cancel), then a file, the Paint tab (a new picture
// or a layer) or the video timeline (a still, or the animation as a WebM clip).
import { save } from "@tauri-apps/plugin-dialog";
import { api } from "../backend";
import { placeSequential } from "../clipboard";
import { t } from "../i18n";
import { addTrack, importPaths, placeMedia, trackFree } from "../media";
import { paintReceive } from "../paint/editor";
import { workDir } from "../paint/io";
import { S, commit as commitVideo, emit, exitThumb, snapshot as snapVideo } from "../store";
import { dialog, h, icon, timecode, toast } from "../ui";
import { E } from "./state";
import { pngBytes, renderAnimation, renderStill, type Job, type Rendered } from "./render";
import type { Scene3 } from "./model";

const safeName = (s: string) => s.replace(/[^\p{L}\p{N}_-]+/gu, "_").slice(0, 40) || "render";

/** Asks the app to show another tab (main.ts listens). */
export const showWorkspace = (id: string) => document.dispatchEvent(new CustomEvent("nv:showWs", { detail: id }));

async function placeInVideo(path: string, linkable: boolean): Promise<boolean> {
  if (S.mode === "thumb") exitThumb();
  const before = snapVideo();
  const items = await importPaths([path], true);
  const m = items[0];
  if (!m) return false;
  const linked = linkable && E.link ? S.project.clips.find((c) => c.id === E.link!.clipId) : undefined;
  if (linked) {
    linked.mediaId = m.id;
    S.selClips = new Set([linked.id]);
    commitVideo(before);
    emit("selection", "project", "media");
    toast(t("pt.updatedClip", { name: linked.name }));
    return true;
  }
  const made = placeSequential(items, S.time);
  S.selClips = new Set(made.map((c) => c.id));
  if (linkable && made[0]) E.link = { clipId: made[0].id };
  commitVideo(before);
  emit("selection", "project", "media");
  toast(t("pt.inserted", { tc: timecode(S.time, S.project.seq.fps) }));
  return true;
}

/** Writes a still to the app's work folder and puts it on the timeline. */
export async function stillToVideo(c: HTMLCanvasElement): Promise<boolean> {
  const dir = await workDir();
  if (!dir) return toast(t("pt.noBackend"), "error"), false;
  const path = `${dir}\\${safeName(E.s.name)}_3d_${Date.now()}.png`;
  await api.writeBinary(path, await pngBytes(c));
  return placeInVideo(path, true);
}

export function stillToPaint(c: HTMLCanvasElement, asLayer: boolean) {
  paintReceive(c, E.s.name || t("m3.render"), asLayer);
  showWorkspace("paint");
}

async function saveStill(c: HTMLCanvasElement) {
  const p = await save({ defaultPath: `${safeName(E.s.name)}.png`, filters: [{ name: "PNG", extensions: ["png"] }] });
  if (!p) return;
  await api.writeBinary(p, await pngBytes(c));
  toast(t("m3.saved", { path: p }));
}

/**
 * Saves the passes beside a chosen name: name_depth.png, name_normal.png, name_ao.png (and name.exr with the
 * mattes); each render layer as name_<layer>.png with its own passes (name_<layer>_depth.png…).
 */
async function savePasses(out: Rendered) {
  const p = await save({ defaultPath: `${safeName(E.s.name)}.png`, filters: [{ name: "PNG", extensions: ["png"] }] });
  if (!p) return;
  const stem = p.replace(/\.png$/i, "");
  const put = async (st: string, o: Rendered, image: boolean) => {
    if (image) await api.writeBinary(`${st}.png`, await pngBytes(o.image));
    for (const [name, c] of Object.entries(o.passes)) if (c) await api.writeBinary(`${st}_${name}.png`, await pngBytes(c));
    if (o.exr) await api.writeBinary(`${st}.exr`, o.exr);
  };
  await put(stem, out, false);
  for (const [name, L] of Object.entries(out.layers ?? {})) await put(`${stem}_${name}`, L, true);
  toast(t("m3.saved", { path: `${stem}_*.png${out.exr ? `, ${stem}.exr` : ""}` }));
}

/** The render window: runs the job, shows the picture as it comes, then offers where to send it. */
function renderWindow(title: string, run: (job: Job, show: (c: HTMLCanvasElement) => void, close: () => void) => Promise<HTMLElement[]>) {
  const bar = h("div", { class: "s3-rbar" }, h("i"));
  const info = h("span", { class: "s3-rinfo" }, t("m3.rendering"));
  const pic = h("div", { class: "s3-rpic" });
  const actions = h("div", { class: "s3-racts" });
  const job: Job = { cancel: false };
  const started = performance.now();
  job.progress = (f, text) => {
    (bar.firstElementChild as HTMLElement).style.width = `${Math.round(f * 100)}%`;
    const sec = (performance.now() - started) / 1000;
    info.textContent = `${t("m3.rendering")} ${text} · ${sec.toFixed(1)} s`;
  };
  const show = (c: HTMLCanvasElement) => {
    c.classList.add("s3-rimg");
    pic.replaceChildren(c);
  };
  const cancel = h("button", { class: "btn", onclick: () => ((job.cancel = true), d.close()) }, t("m3.cancel"));
  const d = dialog(title, h("div", { class: "s3-render" }, pic, bar, info, actions), [cancel], () => (job.cancel = true));
  d.el.classList.add("s3-rdlg");
  run(job, show, () => d.close())
    .then((btns) => {
      const sec = (performance.now() - started) / 1000;
      info.textContent = t("m3.renderDone", { s: sec.toFixed(1) });
      (bar.firstElementChild as HTMLElement).style.width = "100%";
      cancel.textContent = t("m3.close");
      actions.replaceChildren(...btns);
    })
    .catch((e) => {
      if (job.cancel) return;
      info.textContent = String(e?.message ?? e) === "no camera" ? t("m3.noCamera") : String(e?.message ?? e);
      info.classList.add("err");
    });
}

export function renderImage() {
  renderWindow(t("m3.renderImage"), async (job, show, close) => {
    const out = await renderStill(E.s, job);
    const c = out.image;
    show(c);
    const hasPasses = Object.keys(out.passes).length > 0 || !!out.exr || !!out.layers;
    return [
      h("button", { class: "btn primary", onclick: () => void stillToVideo(c).then((ok) => ok && close()) }, icon("send", 13), t("pt.insert")),
      h("button", { class: "btn", onclick: () => (stillToPaint(c, false), close()) }, icon("paint", 13), t("m3.toPaintNew")),
      h("button", { class: "btn", onclick: () => (stillToPaint(c, true), close()) }, icon("layers", 13), t("m3.toPaintLayer")),
      h("button", { class: "btn", onclick: () => void saveStill(c) }, icon("save", 13), t("m3.savePng")),
      hasPasses ? h("button", { class: "btn", onclick: () => void savePasses(out) }, icon("layers2", 13), t("m3.rn.savePasses")) : null,
    ].filter((x): x is HTMLButtonElement => !!x);
  });
}

export function renderAnim() {
  renderWindow(t("m3.renderAnim"), async (job, show, close) => {
    const dir = await workDir();
    if (!dir) throw new Error(t("pt.noBackend"));
    const stamp = Date.now();
    const folder = `${dir}\\${safeName(E.s.name)}_3d_${stamp}`;
    const video = `${dir}\\${safeName(E.s.name)}_3d_${stamp}.webm`;
    job.frame = (c) => show(c);
    await renderAnimation(E.s, folder, video, job);
    return [
      h("button", { class: "btn primary", onclick: () => void placeInVideo(video, true).then((ok) => ok && close()) }, icon("send", 13), t("pt.insert")),
      h("button", { class: "btn", onclick: () => void api.reveal(video) }, icon("open", 13), t("m3.showFile")),
    ];
  });
}

// ------------------------------------------------------------ the live clip (live.ts)

const animated = (s: Scene3) => s.end > s.start && (s.tracks.some((tr) => tr.keys.length > 1) || s.objs.some((o) => o.cache || o.cloth || o.body || o.fluid || o.parts?.length || o.nla?.length));

/** The live clip's render, into the work folder: the animation as a WebM, a still scene as a PNG. */
export async function liveRender(s: Scene3, job: Job): Promise<string> {
  const dir = await workDir();
  if (!dir) throw new Error(t("pt.noBackend"));
  const base = `${dir}\\${safeName(s.name)}_live_${Date.now()}`;
  if (animated(s)) {
    await renderAnimation(s, base, `${base}.webm`, job);
    return `${base}.webm`;
  }
  const { image } = await renderStill(s, job);
  await api.writeBinary(`${base}.png`, await pngBytes(image));
  return `${base}.png`;
}

/**
 * Puts the live render on the timeline: into the clip it went to before (its place, trims and effects kept; its
 * length follows the render's when it showed it to the end), or at the playhead as a new clip. The render it
 * replaces leaves the project when no other clip shows it.
 */
export async function livePlace(path: string, clipId: string | null): Promise<string | null> {
  if (S.mode === "thumb") exitThumb();
  const before = snapVideo();
  const m = (await importPaths([path], true))[0];
  if (!m) return clipId;
  const c = clipId ? S.project.clips.find((x) => x.id === clipId) : undefined;
  if (c) {
    const old = S.project.media.find((x) => x.id === c.mediaId);
    const sp = c.speed || 1;
    if (m.kind === "video" && m.duration > 0) {
      const toEnd = !old || old.kind !== "video" || c.in + c.dur * sp >= old.duration - 1e-3;
      if (toEnd || c.in + c.dur * sp > m.duration) c.dur = Math.max(1 / S.project.seq.fps, (m.duration - Math.min(c.in, m.duration)) / sp);
    }
    c.mediaId = m.id;
    if (old && old.id !== m.id && !S.project.clips.some((x) => x.mediaId === old.id)) S.project.media = S.project.media.filter((x) => x.id !== old.id);
    commitVideo(before);
    emit("project", "media");
    return c.id;
  }
  const made = placeSequential([m], S.time);
  commitVideo(before);
  emit("selection", "project", "media");
  toast(t("pt.inserted", { tc: timecode(S.time, S.project.seq.fps) }));
  return made.find((x) => x.kind !== "audio")?.id ?? made[0]?.id ?? null;
}

/** One click: renders the current frame and puts it on the timeline (or replaces the linked clip's picture). */
export function quickInsert() {
  const animated = E.s.tracks.some((tr) => tr.keys.length > 1) && E.s.end > E.s.start;
  if (animated) return renderAnim();
  renderImage();
}

// ------------------------------------------------------------ over the plate's clip

/** The video track right above `trackId` that is free over the span (a new one on top when none is). */
function trackAbove(trackId: string, start: number, end: number, skip: Set<string>) {
  const vids = S.project.tracks.filter((tr) => tr.kind === "video");
  // video tracks are listed top first: the ones above come before
  const i = vids.findIndex((tr) => tr.id === trackId);
  for (let k = i - 1; k >= 0; k--) {
    const tr = vids[k];
    if (!tr.locked && !skip.has(tr.id) && trackFree(tr, start, end)) return tr;
  }
  return addTrack("video");
}

/**
 * Renders the animation see-through (objects and their caught shadows) and puts it on the track above the plate's
 * clip, frame for frame with the video. Done again, it replaces the clips it made before. With the AO pass on, the
 * shading pass goes between them, multiplied.
 */
export function renderOverClip() {
  const p = E.s.plate;
  const clip = p?.clipId ? S.project.clips.find((c) => c.id === p.clipId) : undefined;
  if (!p || !clip) return toast(t("m3.pl.noClip"), "error");
  renderWindow(t("m3.pl.over"), async (job, show) => {
    const dir = await workDir();
    if (!dir) throw new Error(t("pt.noBackend"));
    const s = structuredClone(E.s);
    s.plate!.inRender = false;
    s.render.transparent = true;
    const stamp = Date.now();
    const folder = `${dir}\${safeName(E.s.name)}_over_${stamp}`;
    const video = `${dir}\${safeName(E.s.name)}_over_${stamp}.webm`;
    job.frame = (c) => show(c);
    await renderAnimation(s, folder, video, job);
    const ao = s.render.passes?.ao ? `${dir}\${safeName(E.s.name)}_ao_${stamp}.webm` : null;
    if (ao) await api.encodeSequence(`${folder}\ao_%05d.png`, s.fps, false, ao);
    // where the scene's first frame is on the timeline
    const at = clip.start + (p.start - clip.in) / (clip.speed || 1);
    const before = snapVideo();
    const place = async (path: string, oldId: string | undefined, below: string | null, blend?: string): Promise<string | undefined> => {
      const m = (await importPaths([path], true))[0];
      if (!m) return undefined;
      const old = oldId ? S.project.clips.find((c) => c.id === oldId) : undefined;
      if (old) {
        old.mediaId = m.id;
        old.start = at;
        old.dur = m.duration;
        return old.id;
      }
      const tr = trackAbove(below ?? clip.trackId, at, at + m.duration, new Set());
      const made = placeMedia(m, at, tr).find((c) => c.kind !== "audio");
      if (made && blend) made.blend = blend;
      return made?.id;
    };
    if (ao) p.overAo = await place(ao, p.overAo, null, "multiply");
    const aoClip = p.overAo ? S.project.clips.find((c) => c.id === p.overAo) : undefined;
    p.over = await place(video, p.over, aoClip?.trackId ?? null);
    S.selClips = new Set([p.over, p.overAo].filter((x): x is string => !!x));
    commitVideo(before);
    emit("selection", "project", "media");
    toast(t("m3.pl.inserted", { tc: timecode(at, S.project.seq.fps) }));
    return [h("button", { class: "btn", onclick: () => void api.reveal(video) }, icon("open", 13), t("m3.showFile"))];
  });
}
