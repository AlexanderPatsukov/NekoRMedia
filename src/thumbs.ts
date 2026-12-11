// YouTube thumbnail editor. Each thumbnail is a one-frame document (project.thumbs[i]) edited with the same
// monitor, gizmo and Effect Controls; layers are clips on their own tracks (top track = top layer).
import { open, save } from "@tauri-apps/plugin-dialog";
import { api } from "./backend";
import { newEffect } from "./fx";
import { exportProject, rasterize, status } from "./dialogs";
import { getLang, t } from "./i18n";
import type { Clip, Project } from "./model";
import { defaultText, newTrack, uid } from "./model";
import { importPaths, placeMedia } from "./media";
import { S, commit, edit, editTimeOf, emit, enterThumb, on, rootProject, selectClip, snapshot } from "./store";
import { thumbPreviewDialog } from "./thumbprev";
import { canCutOut, cutOutDialog } from "./bgremove";
import { addThumbLayout, loadTemplates, templateStore } from "./templates";
import { askName, h, icon, iconButton, select, timecode, toast } from "./ui";

export const THUMB_SIZES: [number, number, string][] = [
  [1280, 720, "1280×720 (YouTube)"],
  [1920, 1080, "1920×1080"],
  [1080, 1920, "1080×1920 (Shorts)"],
];

export function newThumbDoc(w = 1280, h = 720): Project {
  return {
    version: 1,
    name: "Thumbnail",
    seq: { width: w, height: h, fps: 30, background: "#101010" },
    media: [],
    tracks: [newTrack("video", "L1")],
    clips: [],
    inPoint: null,
    outPoint: null,
    transitions: [],
  };
}

/** Opens the Thumbnail workspace, creating the first thumbnail when the project has none. */
export function openThumbnails(index = 0) {
  const root = rootProject();
  root.thumbs ??= [];
  if (!root.thumbs.length) root.thumbs.push(newThumbDoc());
  enterThumb(Math.min(index, root.thumbs.length - 1));
}

// ------------------------------------------------------------ layers

/** A new top layer track in the open thumbnail. */
function topTrack() {
  const n = S.project.tracks.length + 1;
  const tr = newTrack("video", `L${n}`);
  S.project.tracks.unshift(tr);
  return tr;
}

function coverScale(w: number, h2: number) {
  const { width, height } = S.project.seq;
  return Math.round(Math.max(width / w, height / h2) * 10000) / 100;
}

function addText() {
  const before = snapshot();
  const tr = topTrack();
  const { width: W, height: H } = S.project.seq;
  const c: Clip = {
    id: uid("c"),
    trackId: tr.id,
    kind: "text",
    name: "Text",
    start: 0,
    in: 0,
    dur: 1,
    speed: 1,
    uniformScale: true,
    text: { ...defaultText(getLang() === "ru" ? "ТЕКСТ" : "TEXT"), size: 150, weight: 900, color: "#ffe14d", strokeWidth: 10, strokeColor: "#000000" },
    props: { position: { v: [W / 2, H / 2], anim: false, keys: [] }, scale: { v: [100], anim: false, keys: [] } },
  };
  S.project.clips.push(c);
  commit(before);
  selectClip(c);
  emit("project");
  setTimeout(() => document.querySelector<HTMLTextAreaElement>(".fx-text textarea")?.select(), 50);
}

function addShape(kind: "rect" | "circle") {
  const before = snapshot();
  const tr = topTrack();
  const { width: W, height: H } = S.project.seq;
  const size = Math.round(Math.min(W, H) * 0.45);
  const c: Clip = {
    id: uid("c"),
    trackId: tr.id,
    kind: "solid",
    name: kind === "rect" ? "Rectangle" : "Circle",
    start: 0,
    in: 0,
    dur: 1,
    speed: 1,
    color: kind === "rect" ? "#e53935" : "#ffffff",
    size: kind === "rect" ? [Math.round(W * 0.5), Math.round(H * 0.18)] : [size, size],
    uniformScale: true,
    props: { position: { v: [W / 2, H / 2], anim: false, keys: [] }, scale: { v: [100], anim: false, keys: [] } },
    fx: kind === "circle" ? [newEffect("frame", { radius: [size / 2], border: [0], color: [255, 255, 255] })] : [],
  };
  S.project.clips.push(c);
  commit(before);
  selectClip(c);
  emit("project");
}

async function addImage(paths?: string[]) {
  const files = paths ?? ((await open({ multiple: true, filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "webp", "bmp", "gif"] }] })) as string[] | null);
  if (!files?.length) return;
  const items = await importPaths(files);
  const before = snapshot();
  let last: Clip | null = null;
  for (const m of items) {
    const made = placeMedia(m, 0, topTrack());
    for (const c of made) c.dur = 1;
    last = made[0] ?? last;
  }
  commit(before);
  if (last) selectClip(last);
  emit("project");
}

/** Renders the timeline frame at its playhead (exactly as exported) and adds it as the bottom layer. */
async function grabFrame() {
  if (!status?.grabsDir) return;
  const main = rootProject();
  const time = editTimeOf();
  const out = `${status.grabsDir}\\frame_${Date.now()}.png`;
  try {
    await api.renderStill({ project: exportProject(main), time, output: out, rasters: rasterize(main) });
  } catch (e) {
    toast(String(e), "error");
    return;
  }
  const [m] = await importPaths([out], true);
  if (!m) return;
  const before = snapshot();
  const tr = newTrack("video", `L${S.project.tracks.length + 1}`);
  S.project.tracks.push(tr);
  const [c] = placeMedia(m, 0, tr);
  c.dur = 1;
  c.name = `Frame ${timecode(time, main.seq.fps)}`;
  c.props.scale = { v: [coverScale(m.width, m.height)], anim: false, keys: [] };
  commit(before);
  selectClip(c);
  emit("project");
  toast(t("thumb.grabbed", { tc: timecode(time, main.seq.fps) }));
}

function moveLayer(c: Clip, dir: -1 | 1) {
  const tracks = S.project.tracks;
  const i = tracks.findIndex((x) => x.id === c.trackId);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= tracks.length) return;
  edit(() => ([tracks[i], tracks[j]] = [tracks[j], tracks[i]]));
}

function deleteLayer(c: Clip) {
  edit(() => {
    S.project.clips = S.project.clips.filter((x) => x.id !== c.id);
    if (!S.project.clips.some((x) => x.trackId === c.trackId) && S.project.tracks.length > 1)
      S.project.tracks = S.project.tracks.filter((x) => x.id !== c.trackId);
  });
  S.selClips.delete(c.id);
  emit("selection");
}

async function exportThumb() {
  const doc = S.project;
  const f = await save({ defaultPath: `${rootProject().name || "thumbnail"}_thumb.jpg`, filters: [{ name: "Image", extensions: ["jpg", "png"] }] });
  if (!f) return;
  try {
    const path = await api.renderStill({ project: exportProject(doc), time: 0, output: f, rasters: rasterize(doc) });
    toast(t("thumb.exported", { path }), "info", { label: t("exp.reveal"), run: () => api.reveal(path) });
  } catch (e) {
    toast(String(e), "error");
  }
}

export { exportThumb };

/** A/B: copies the open thumbnail as a new variant and opens it. */
function duplicateVariant() {
  const root = rootProject();
  root.thumbs ??= [];
  root.thumbs.push(JSON.parse(JSON.stringify(S.project)));
  openThumbnails(root.thumbs.length - 1);
}

/** Every variant into one folder: name_A.jpg, name_B.jpg, … */
async function exportAll() {
  const root = rootProject();
  const dir = await open({ directory: true });
  if (!dir || Array.isArray(dir)) return;
  const base = (root.name || "thumbnail").replace(/[\\/:*?"<>|]+/g, "_");
  try {
    const docs = (root.thumbs ?? []).map((d, i) => (i === S.thumbIdx ? S.project : d));
    for (let i = 0; i < docs.length; i++) {
      const out = `${dir}\\${base}_${"ABCDEFGHIJKLMNOPQRSTUVWXYZ"[i] ?? i + 1}.jpg`;
      await api.renderStill({ project: exportProject(docs[i]), time: 0, output: out, rasters: rasterize(docs[i]) });
    }
    toast(t("thumb.exportedAll", { n: docs.length, path: dir }), "info", { label: t("exp.reveal"), run: () => api.reveal(dir) });
  } catch (e) {
    toast(String(e), "error");
  }
}

// ------------------------------------------------------------ built-in layouts

interface Layout {
  id: string;
  label: string;
  labelRu: string;
  apply(): void;
}

function txt(content: string, x: number, y: number, style: Partial<NonNullable<Clip["text"]>>): Clip {
  const tr = topTrack();
  return {
    id: uid("c"),
    trackId: tr.id,
    kind: "text",
    name: content.split("\n")[0],
    start: 0,
    in: 0,
    dur: 1,
    speed: 1,
    uniformScale: true,
    text: { ...defaultText(content), shadow: false, ...style },
    props: { position: { v: [x, y], anim: false, keys: [] }, scale: { v: [100], anim: false, keys: [] } },
  };
}

function box(color: string, x: number, y: number, w: number, h2: number, opacity = 100): Clip {
  const tr = topTrack();
  return {
    id: uid("c"),
    trackId: tr.id,
    kind: "solid",
    name: "Box",
    start: 0,
    in: 0,
    dur: 1,
    speed: 1,
    color,
    size: [Math.round(w), Math.round(h2)],
    uniformScale: true,
    props: { position: { v: [x, y], anim: false, keys: [] }, scale: { v: [100], anim: false, keys: [] }, opacity: { v: [opacity], anim: false, keys: [] } },
  };
}

/** Keeps photo layers (images/video), replaces text and shapes with the layout's. Returns the photo layers. */
function clearDesign(): Clip[] {
  const keep = S.project.clips.filter((c) => c.kind === "image" || c.kind === "video");
  S.project.clips = keep;
  S.project.tracks = S.project.tracks.filter((tr) => keep.some((c) => c.trackId === tr.id));
  if (!S.project.tracks.length) S.project.tracks.push(newTrack("video", "L1"));
  return keep;
}

const ru = () => getLang() === "ru";

const LAYOUTS: Layout[] = [
  {
    id: "bigTitle",
    label: "Big title, bottom",
    labelRu: "Крупный заголовок снизу",
    apply() {
      const { width: W, height: H } = S.project.seq;
      clearDesign();
      const added = [
        box("#000000", W / 2, H * 0.78, W, H * 0.44, 65),
        txt(ru() ? "ЗАГОЛОВОК\nВ ДВЕ СТРОКИ" : "BIG TITLE\nTWO LINES", W * 0.5, H * 0.76, { size: 120, weight: 900, color: "#ffe14d", strokeWidth: 8, strokeColor: "#000000", lineHeight: 1.0 }),
      ];
      added.reverse().forEach((c) => S.project.clips.push(c));
    },
  },
  {
    id: "split",
    label: "Split: colour block + photo",
    labelRu: "Сплит: цветной блок + фото",
    apply() {
      const { width: W, height: H } = S.project.seq;
      const photos = clearDesign();
      for (const p of photos) p.props.position = { v: [W * 0.72, H / 2], anim: false, keys: [] };
      const added = [
        box("#e53935", W * 0.25, H / 2, W * 0.5, H),
        txt(ru() ? "КАК\nЭТО\nСДЕЛАТЬ" : "HOW\nTO DO\nTHIS", W * 0.25, H * 0.5, { size: 120, weight: 900, color: "#ffffff", lineHeight: 0.95 }),
      ];
      added.reverse().forEach((c) => S.project.clips.push(c));
    },
  },
  {
    id: "banner",
    label: "Top banner + badge",
    labelRu: "Баннер сверху + бейдж",
    apply() {
      const { width: W, height: H } = S.project.seq;
      clearDesign();
      const added = [
        box("#111111", W / 2, H * 0.12, W, H * 0.24, 85),
        txt(ru() ? "НАЗВАНИЕ ВИДЕО" : "VIDEO TITLE", W / 2, H * 0.12, { size: 96, weight: 900, color: "#ffffff" }),
        txt(ru() ? "НОВОЕ" : "NEW", W * 0.1, H * 0.34, { size: 56, weight: 900, color: "#ffffff", bgColor: "#e53935", bgOpacity: 100, bgPad: 18 }),
      ];
      added.reverse().forEach((c) => S.project.clips.push(c));
    },
  },
  {
    id: "face",
    label: "Round face + text",
    labelRu: "Лицо в круге + текст",
    apply() {
      const { width: W, height: H } = S.project.seq;
      const photos = clearDesign();
      const d = Math.min(W, H) * 0.8;
      for (const p of photos) {
        // the photo itself becomes the circle: rounded frame with a white ring
        p.fx = (p.fx ?? []).filter((e) => e.type !== "frame");
        p.fx.push(newEffect("frame", { radius: [10000], border: [Math.round(d * 0.04 * (100 / (p.props.scale?.v[0] ?? 100)))], color: [255, 255, 255] }));
        p.props.position = { v: [W * 0.72, H / 2], anim: false, keys: [] };
      }
      const added = [txt(ru() ? "ВАУ!" : "WOW!", W * 0.28, H / 2, { size: 220, weight: 900, color: "#ffe14d", strokeWidth: 12, strokeColor: "#000000" })];
      added.forEach((c) => S.project.clips.push(c));
    },
  },
  {
    id: "versus",
    label: "Versus",
    labelRu: "Сравнение (VS)",
    apply() {
      const { width: W, height: H } = S.project.seq;
      clearDesign();
      const added = [
        box("#1e88e5", W * 0.25, H / 2, W * 0.5, H, 55),
        box("#e53935", W * 0.75, H / 2, W * 0.5, H, 55),
        txt("VS", W / 2, H / 2, { size: 200, weight: 900, color: "#ffffff", strokeWidth: 12, strokeColor: "#000000" }),
      ];
      added.reverse().forEach((c) => S.project.clips.push(c));
    },
  },
];

function applyLayout(l: Layout) {
  edit(() => l.apply());
  S.selClips.clear();
  emit("selection", "project");
}

function applyUserLayout(doc: Project) {
  edit(() => {
    const photos = clearDesign();
    const copy: Project = JSON.parse(JSON.stringify(doc));
    // layout layers go on top of the user's photos
    for (const c of copy.clips.filter((x) => x.kind === "text" || x.kind === "solid")) {
      const tr = topTrack();
      c.id = uid("c");
      c.trackId = tr.id;
      S.project.clips.push(c);
    }
    void photos;
  });
  emit("selection", "project");
}

// ------------------------------------------------------------ panel

let host: HTMLElement;
let layersEl: HTMLElement;
let headEl: HTMLElement;
let layoutsEl: HTMLElement;

let wired = false;
export function buildThumbPanel(el: HTMLElement) {
  host = el;
  if (!wired) {
    wired = true;
    on("project", renderLayers);
    on("selection", renderLayers);
    on("mode", render);
    on("lang", () => {
      host.replaceChildren();
      buildThumbPanel(host);
    });
  }
  headEl = h("div", { class: "thn-head" });
  const tools = h(
    "div",
    { class: "thn-tools" },
    h("button", { class: "btn btn-sm", onclick: () => grabFrame() }, icon("camera", 14), t("thumb.grab")),
    h("button", { class: "btn btn-sm", onclick: () => addImage() }, icon("imagePlus", 14), t("thumb.addImage")),
    h("button", { class: "btn btn-sm", onclick: () => addText() }, icon("type", 14), t("thumb.addText")),
    h("button", { class: "btn btn-sm", onclick: () => addShape("rect") }, icon("square", 14), t("thumb.rect")),
    h("button", { class: "btn btn-sm", onclick: () => addShape("circle") }, icon("circle", 14), t("thumb.circle")),
    h("button", { class: "btn btn-sm", onclick: () => cutOutDialog(), title: t("cut.hint") }, icon("wand", 14), t("cut.button")),
  );
  layersEl = h("div", { class: "thn-layers" });
  layoutsEl = h("div", { class: "thn-layouts" });
  host.append(headEl, tools, h("div", { class: "thn-cols" }, h("div", { class: "thn-col" }, h("div", { class: "lib-folder static" }, icon("layers", 13), h("span", {}, t("thumb.layers"))), layersEl), h("div", { class: "thn-col" }, h("div", { class: "lib-folder static" }, icon("template", 13), h("span", {}, t("tpl.thumbs"))), layoutsEl)));
  render();
}

function render() {
  if (S.mode !== "thumb") return;
  renderHead();
  renderLayers();
  renderLayouts();
}

function renderHead() {
  const root = rootProject();
  const list = root.thumbs ?? [];
  const sel = select(
    [...list.map((_, i) => [String(i), `${t("thumb.list")} ${i + 1}`] as [string, string]), ["new", `+ ${t("thumb.new")}`]],
    String(S.thumbIdx),
    (v) => {
      if (v === "new") {
        root.thumbs!.push(newThumbDoc(S.project.seq.width, S.project.seq.height));
        openThumbnails(root.thumbs!.length - 1);
      } else openThumbnails(parseInt(v));
    },
  );
  const size = select(
    THUMB_SIZES.map(([w, hh, label]) => [`${w}x${hh}`, label]),
    `${S.project.seq.width}x${S.project.seq.height}`,
    (v) => {
      const [w, hh] = v.split("x").map(Number);
      edit(() => (S.project.seq = { ...S.project.seq, width: w, height: hh }));
      emit("view");
    },
  );
  headEl.replaceChildren(
    sel,
    size,
    h("span", { class: "grow" }),
    h("button", { class: "btn btn-sm", onclick: () => duplicateVariant(), title: t("thumb.variant") }, icon("copy", 14), t("thumb.variant")),
    h("button", { class: "btn btn-sm", onclick: () => thumbPreviewDialog() }, icon("eye", 14), t("thumb.preview")),
    h("button", { class: "btn btn-sm", onclick: () => saveLayout() }, icon("saveTemplate", 14), t("thumb.saveTpl")),
    ...((list.length > 1 ? [h("button", { class: "btn btn-sm", onclick: () => exportAll() }, icon("download", 14), t("thumb.exportAll"))] : []) as HTMLElement[]),
    h("button", { class: "btn btn-sm primary", onclick: () => exportThumb() }, icon("download", 14), t("thumb.export")),
  );
}

async function saveLayout() {
  const name = await askName(t("thumb.saveTpl"), `${t("thumb.layout")} ${templateStore().thumbs.length + 1}`, t("dlg.ok"), t("dlg.cancel"));
  if (!name) return;
  await addThumbLayout(name, S.project);
  renderLayouts();
}

function renderLayers() {
  if (S.mode !== "thumb" || !layersEl) return;
  layersEl.replaceChildren();
  if (!S.project.clips.length) {
    layersEl.append(h("p", { class: "tpl-empty" }, t("thumb.empty")));
    return;
  }
  for (const tr of S.project.tracks) {
    for (const c of S.project.clips.filter((x) => x.trackId === tr.id)) {
      const kindIcon = c.kind === "text" ? "type" : c.kind === "solid" ? "square" : "image";
      const row = h(
        "div",
        { class: `thn-layer${S.selClips.has(c.id) ? " on" : ""}`, tabindex: 0 },
        iconButton(tr.hidden ? "eyeOff" : "eye", t("tl.hide"), (e) => {
          e.stopPropagation();
          edit(() => (tr.hidden = !tr.hidden));
        }, tr.hidden ? "off ibtn-sm" : "ibtn-sm"),
        icon(kindIcon, 14),
        h("span", { class: "grow thn-layer-name" }, c.kind === "text" ? c.text?.content.split("\n")[0] ?? c.name : c.name),
        canCutOut(c)
          ? iconButton("wand", t("cut.title"), (e) => {
              e.stopPropagation();
              cutOutDialog(c);
            }, "ibtn-sm")
          : null,
        iconButton("up", "Up", (e) => {
          e.stopPropagation();
          moveLayer(c, -1);
        }, "ibtn-sm"),
        iconButton("down", "Down", (e) => {
          e.stopPropagation();
          moveLayer(c, 1);
        }, "ibtn-sm"),
        iconButton("trash", t("edit.delete"), (e) => {
          e.stopPropagation();
          deleteLayer(c);
        }, "ibtn-sm"),
      );
      row.addEventListener("click", () => selectClip(c));
      layersEl.append(row);
    }
  }
}

async function renderLayouts() {
  if (!layoutsEl) return;
  await loadTemplates();
  layoutsEl.replaceChildren();
  for (const l of LAYOUTS) {
    const el = h("button", { class: "thn-layout", onclick: () => applyLayout(l) }, icon("template", 14), h("span", {}, ru() ? l.labelRu : l.label));
    layoutsEl.append(el);
  }
  for (const u of templateStore().thumbs) {
    const el = h("button", { class: "thn-layout mine", onclick: () => applyUserLayout(u.doc) }, icon("saveTemplate", 14), h("span", {}, u.name));
    layoutsEl.append(el);
  }
}

/** Ctrl+Shift+E: grab the current frame straight into a thumbnail. */
export async function grabToThumbnail() {
  if (S.mode !== "thumb") openThumbnails(rootProject().thumbs?.length ? S.thumbIdx : 0);
  await grabFrame();
}

export { addImage as addThumbImage };
