// Paint files and the bridge to the video editor: open / save layered .nvpaint documents, export PNG / JPEG /
// WebP, load images and screenshots from the clipboard, and put the picture on the timeline.
import { open, save } from "@tauri-apps/plugin-dialog";
import { api, fileUrl } from "../backend";
import { loadStatus, rasterize, exportProject, status } from "../dialogs";
import { t } from "../i18n";
import { placeSequential } from "../clipboard";
import { importPaths } from "../media";
import { S, commit, emit, exitThumb, snapshot } from "../store";
import { timecode, toast } from "../ui";
import { PaintDoc, canvas, ctx2d, fitSize, isDeep, liveText, liveVec, renderFill, type AnimFrame, type Blend, type BlendIf, type Channel, type FillContent, type Layer, type LayerComp, type Smart, type TextPreset, type VMask } from "./doc";

import type { Adj } from "./adjust";
import type { PathData, VecShape } from "./paths";
import { fullFx, type LayerFx } from "./layerfx";
import type { TextData } from "./text";
import { embedJpeg, embedPng, profileById } from "./icc";
import { writeSafely } from "./prefs";
import { decodePng16, encodePng16, isPng16 } from "./png16";

export const IMAGE_EXT = ["png", "jpg", "jpeg", "webp", "bmp", "gif"];

export function loadImage(path: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`cannot read ${path}`));
    img.src = fileUrl(path);
  });
}
function loadDataUrl(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("bad image data"));
    img.src = url;
  });
}

export function imageCanvas(img: CanvasImageSource & { width: number; height: number }): HTMLCanvasElement {
  const c = canvas(img.width, img.height);
  ctx2d(c).drawImage(img, 0, 0);
  return c;
}

const baseName = (p: string) => p.split(/[\\/]/).pop()!.replace(/\.[^.]+$/, "");

/**
 * A decoded image on a canvas; one larger than a canvas can hold is scaled down to the largest size that fits (with
 * a message), rather than coming out blank.
 */
export function fitImage(img: HTMLImageElement, name: string): HTMLCanvasElement {
  const W = img.naturalWidth,
    H = img.naturalHeight;
  const [w, h] = fitSize(W, H);
  const c = canvas(w, h);
  const g = ctx2d(c);
  if (w !== W || h !== H) {
    g.imageSmoothingQuality = "high";
    toast(t("big.downsized", { name, w: W, h: H, nw: w, nh: h }), "info");
  }
  g.drawImage(img, 0, 0, w, h);
  return c;
}

/** A new document holding one image (opened file, pasted screenshot, video frame). */
export async function docFromFile(path: string, name = baseName(path)): Promise<PaintDoc> {
  if (/\.png$/i.test(path)) {
    // a 16-bit PNG opens as a 16-bit document (the browser's decoder would keep only the high bytes)
    const bytes = new Uint8Array(await (await fetch(fileUrl(path))).arrayBuffer());
    const c = isPng16(bytes) ? await decodePng16(bytes) : null;
    if (c) {
      const d = new PaintDoc(name, c.width, c.height, null, 16);
      d.layers[0] = { ...d.layers[0], name, canvas: c };
      d.dirty = false;
      return d;
    }
  }
  const img = await loadImage(path);
  const c = fitImage(img, name);
  const d = new PaintDoc(name, c.width, c.height, null);
  d.layers[0] = { ...d.layers[0], name, canvas: c };
  d.dirty = false;
  return d;
}

export async function pickImages(multiple: boolean): Promise<string[]> {
  const r = await open({ multiple, filters: [{ name: t("pt.images"), extensions: IMAGE_EXT }] });
  if (!r) return [];
  return Array.isArray(r) ? r : [r];
}

// ------------------------------------------------------------ .nvpaint

interface PaintFile {
  format: "nekovideo-paint";
  version: 1;
  name: string;
  /** autosave copies: the file the picture belongs to and the timeline clip it was opened from */
  origPath?: string | null;
  link?: { clipId: string } | null;
  width: number;
  height: number;
  layers: {
    id?: string;
    name: string;
    visible: boolean;
    opacity: number;
    blend: Blend;
    lockAlpha?: boolean;
    lockAll?: boolean;
    lockPos?: boolean;
    png: string;
    fx?: LayerFx;
    text?: TextData;
    vec?: VecShape;
    kind?: "group" | "adjust" | "fill";
    fillc?: FillContent;
    blendIf?: BlendIf;
    knockout?: "shallow" | "deep";
    vmask?: VMask;
    parent?: string;
    collapsed?: boolean;
    pass?: boolean;
    board?: [number, number, number, number];
    adj?: Adj;
    mask?: string;
    maskOff?: boolean;
    clip?: boolean;
    smart?: { png: string; geo: Smart["geo"]; filters: Smart["filters"] };
  }[];
  channels?: { id: string; name: string; png: string }[];
  paths?: PathData[];
  guides?: { v: number[]; h: number[] };
  comps?: LayerComp[];
  frames?: AnimFrame[];
  frame?: number;
  loops?: number;
  profile?: string;
  textStyles?: TextPreset[];
  mode?: "rgb" | "cmyk" | "lab";
  press?: string;
  /** 16: the pictures are 16-bit PNGs */
  depth?: 8 | 16;
}

/** A canvas as a PNG data URL: 16-bit for a 16-bit canvas. */
async function pngUrl(c: HTMLCanvasElement): Promise<string> {
  if (!isDeep(c)) return c.toDataURL("image/png");
  const blob = new Blob([(await encodePng16(c)) as BlobPart], { type: "image/png" });
  return new Promise((ok, fail) => {
    const r = new FileReader();
    r.onload = () => ok(String(r.result));
    r.onerror = () => fail(r.error);
    r.readAsDataURL(blob);
  });
}

export async function serialize(doc: PaintDoc, extra: Partial<PaintFile> = {}): Promise<string> {
  // the pictures first (16-bit ones are encoded asynchronously)
  const urls = new Map<HTMLCanvasElement, string>();
  const want = (c?: HTMLCanvasElement) => c && urls.set(c, "");
  for (const l of doc.layers) {
    if (!l.kind) want(l.canvas);
    want(l.mask);
    want(l.smart?.src);
  }
  for (const c of doc.channels) want(c.canvas);
  for (const c of urls.keys()) urls.set(c, await pngUrl(c));
  const png = (c: HTMLCanvasElement) => urls.get(c)!;
  const file: PaintFile = {
    format: "nekovideo-paint",
    version: 1,
    name: doc.name,
    width: doc.w,
    height: doc.h,
    layers: doc.layers.map((l) => ({
      id: l.id,
      name: l.name,
      visible: l.visible,
      opacity: l.opacity,
      blend: l.blend,
      lockAlpha: !!l.lockAlpha,
      lockAll: l.lockAll,
      lockPos: l.lockPos,
      png: l.kind ? "" : png(l.canvas),
      fx: l.fx,
      text: liveText(l) ?? undefined,
      vec: liveVec(l) ?? undefined,
      kind: l.kind,
      fillc: l.fillc,
      blendIf: l.blendIf,
      knockout: l.knockout,
      vmask: l.vmask,
      parent: l.parent,
      collapsed: l.collapsed,
      pass: l.pass,
      board: l.board,
      adj: l.adj,
      mask: l.mask && png(l.mask),
      maskOff: l.maskOff,
      clip: l.clip,
      smart: l.smart ? { png: png(l.smart.src), geo: l.smart.geo, filters: l.smart.filters } : undefined,
    })),
    channels: doc.channels.map((c) => ({ id: c.id, name: c.name, png: png(c.canvas) })),
    paths: doc.paths,
    guides: doc.guides,
    comps: doc.comps,
    frames: doc.frames.length ? doc.frames : undefined,
    frame: doc.frame,
    loops: doc.loops,
    profile: doc.profile,
    textStyles: doc.textStyles,
    mode: doc.mode,
    press: doc.press,
    depth: doc.depth,
    ...extra,
  };
  return JSON.stringify(file);
}

export async function saveDoc(doc: PaintDoc, as = false): Promise<boolean> {
  let path = doc.path;
  if (!path || as) {
    const dir = (status ?? (await loadStatus()))?.projectsDir;
    const f = await save({ defaultPath: dir ? `${dir}\\${doc.name}.nvpaint` : `${doc.name}.nvpaint`, filters: [{ name: "NekoRMedia Paint", extensions: ["nvpaint"] }] });
    if (!f) return false;
    path = f;
  }
  try {
    await writeSafely(path, new TextEncoder().encode(await serialize(doc)));
    void dropAutosave(doc);
  } catch (e) {
    toast(t("pt.saveFailed", { e: String(e) }), "error");
    return false;
  }
  doc.path = path;
  doc.name = baseName(path);
  doc.dirty = false;
  toast(t("pt.saved", { path }));
  return true;
}

export async function openDocFile(path: string, parsed?: PaintFile): Promise<PaintDoc> {
  const f = parsed ?? (JSON.parse(await api.readText(path)) as PaintFile);
  if (f.format !== "nekovideo-paint") throw new Error(t("pt.notPaint"));
  const deep = f.depth === 16;
  const d = new PaintDoc(f.name || baseName(path), f.width, f.height, null, deep ? 16 : 8);
  const layers: Layer[] = [];
  const img = async (url: string, w = f.width, h = f.height) => {
    if (deep && url) {
      const b = new Uint8Array(await (await fetch(url)).arrayBuffer());
      const c16 = await decodePng16(b);
      if (c16) return c16;
    }
    const c = canvas(w, h, deep);
    if (url) {
      const im = await loadDataUrl(url);
      if (w !== im.width || h !== im.height) {
        c.width = im.width;
        c.height = im.height;
      }
      ctx2d(c).drawImage(im, 0, 0);
    }
    return c;
  };
  for (const l of f.layers) {
    const c = l.kind === "fill" && l.fillc ? renderFill(l.fillc, f.width, f.height) : await img(l.png);
    const base = d.makeLayer(l.name, c);
    layers.push({
      ...base,
      id: l.id ?? base.id,
      visible: l.visible,
      opacity: l.opacity,
      blend: l.blend,
      lockAlpha: !!l.lockAlpha,
      lockAll: l.lockAll,
      lockPos: l.lockPos,
      fx: l.fx ? fullFx(l.fx) : undefined,
      text: l.text,
      textFor: l.text ? c : undefined,
      vec: l.vec,
      vecFor: l.vec ? c : undefined,
      kind: l.kind,
      fillc: l.fillc,
      blendIf: l.blendIf,
      knockout: l.knockout,
      vmask: l.vmask,
      parent: l.parent,
      collapsed: l.collapsed,
      pass: l.pass,
      board: l.board,
      adj: l.adj,
      mask: l.mask ? await img(l.mask) : undefined,
      maskOff: l.maskOff,
      clip: l.clip,
      smart: l.smart ? { src: await img(l.smart.png, 1, 1), geo: l.smart.geo, filters: l.smart.filters } : undefined,
    });
  }
  const chans: Channel[] = [];
  for (const c of f.channels ?? []) chans.push({ id: c.id, name: c.name, canvas: await img(c.png) });
  d.channels = chans;
  d.paths = f.paths ?? [];
  d.guides = f.guides ?? { v: [], h: [] };
  d.comps = f.comps ?? [];
  d.frames = f.frames ?? [];
  d.frame = Math.min(f.frame ?? 0, Math.max(0, d.frames.length - 1));
  d.loops = f.loops ?? 0;
  d.profile = f.profile ?? "srgb";
  d.textStyles = f.textStyles ?? [];
  d.mode = f.mode ?? "rgb";
  d.press = f.press ?? "coated";
  if (layers.length) {
    d.layers = layers;
    d.active = layers[layers.length - 1].id;
  }
  d.path = path;
  d.dirty = false;
  return d;
}

// ------------------------------------------------------------ autosave (Projects\Autosave\Paint)

function autosaveDir(): string | null {
  return status?.projectsDir ? `${status.projectsDir}\\Autosave\\Paint` : null;
}

/** Writes the pictures changed since their last autosave; true when all went well. */
export async function autosaveDocs(docs: PaintDoc[]): Promise<boolean> {
  const dir = autosaveDir();
  if (!dir) return true;
  let ok = true;
  for (const d of docs) {
    if (!d.dirty || d.autoRev === d.rev) continue;
    const rev = d.rev;
    try {
      const text = await serialize(d, { origPath: d.path, link: d.link });
      const path = `${dir}\\${d.id}.nvpaint`;
      await api.writeText(path, text);
      if ((await api.readText(path)).length !== text.length) throw new Error("read-back mismatch");
      d.autoRev = rev;
    } catch (e) {
      ok = false;
      console.warn("paint autosave", e);
    }
  }
  return ok;
}

/** Removes a picture's autosave copy (it was saved or closed). */
export async function dropAutosave(d: PaintDoc) {
  const dir = autosaveDir();
  if (dir) await api.removeFile(`${dir}\\${d.id}.nvpaint`).catch(() => {});
}

/** Pictures left unsaved when the app last closed. */
export async function restoreDocs(): Promise<PaintDoc[]> {
  const st = status ?? (await loadStatus());
  const dir = st ? autosaveDir() : null;
  if (!dir) return [];
  const out: PaintDoc[] = [];
  for (const f of await api.listFiles(dir, ".nvpaint").catch(() => [])) {
    try {
      const raw = JSON.parse(await api.readText(f.path)) as PaintFile;
      const d = await openDocFile(f.path, raw);
      d.id = f.name.replace(/\.nvpaint$/i, "");
      d.path = raw.origPath ?? null;
      d.link = raw.link ?? null;
      d.dirty = true;
      d.autoRev = d.rev;
      out.push(d);
    } catch {}
  }
  return out;
}

// ------------------------------------------------------------ export

export function canvasBytes(c: HTMLCanvasElement, type: string, quality = 0.92): Promise<Uint8Array> {
  return new Promise((resolve, reject) =>
    c.toBlob(async (b) => (b ? resolve(new Uint8Array(await b.arrayBuffer())) : reject(new Error("encode failed"))), type, quality),
  );
}

/** Encoded pixels with the colour profile embedded (PNG and JPEG). */
export async function taggedBytes(c: HTMLCanvasElement, type: string, quality: number, profile: string): Promise<Uint8Array> {
  const b = await canvasBytes(c, type, quality);
  const p = profileById(profile);
  if (type === "image/png") return embedPng(b, p);
  if (type === "image/jpeg") return embedJpeg(b, p);
  return b;
}

export async function exportImage(doc: PaintDoc) {
  const f = await save({
    defaultPath: `${doc.name}.png`,
    filters: [
      { name: "PNG", extensions: ["png"] },
      { name: "JPEG", extensions: ["jpg", "jpeg"] },
      { name: "WebP", extensions: ["webp"] },
    ],
  });
  if (!f) return;
  const ext = f.split(".").pop()!.toLowerCase();
  const type = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "webp" ? "image/webp" : "image/png";
  // JPEG has no alpha: white under transparent pixels
  const flat = doc.flatten(type === "image/jpeg" ? "#ffffff" : null);
  try {
    // a 16-bit document goes out as a 16-bit PNG
    const bytes = type === "image/png" && doc.depth === 16 ? await embedPng(await encodePng16(flat), profileById(doc.profile)) : await taggedBytes(flat, type, 0.95, doc.profile);
    await writeSafely(f, bytes);
    toast(t("pt.exported", { path: f }), "info", { label: t("exp.reveal"), run: () => api.reveal(f) });
  } catch (e) {
    toast(t("pt.saveFailed", { e: String(e) }), "error");
  }
}

// ------------------------------------------------------------ video bridge

export async function workDir(): Promise<string | null> {
  const st = status ?? (await loadStatus());
  return st?.pastedDir ?? null;
}

/** Writes the flattened picture to a new PNG in the app's pasted folder (a new name each time: media is keyed by path). */
async function writePng(doc: PaintDoc): Promise<string | null> {
  const dir = await workDir();
  if (!dir) {
    toast(t("pt.noBackend"), "error");
    return null;
  }
  const safe = doc.name.replace(/[^\p{L}\p{N}_-]+/gu, "_").slice(0, 40) || "paint";
  const path = `${dir}\\${safe}_${Date.now()}.png`;
  await api.writeBinary(path, await canvasBytes(doc.flatten(), "image/png"));
  return path;
}

/**
 * Puts the picture on the timeline at the playhead. A document opened from an image clip replaces that clip's
 * picture instead (same place, transform and effects).
 */
export async function insertIntoVideo(doc: PaintDoc): Promise<boolean> {
  if (S.mode === "thumb") exitThumb();
  const path = await writePng(doc);
  if (!path) return false;
  const before = snapshot();
  const items = await importPaths([path], true);
  const m = items[0];
  if (!m) return false;
  const linked = doc.link ? S.project.clips.find((c) => c.id === doc.link!.clipId && c.kind === "image") : undefined;
  if (linked) {
    linked.mediaId = m.id;
    S.selClips = new Set([linked.id]);
    commit(before);
    emit("selection", "project", "media");
    toast(t("pt.updatedClip", { name: linked.name }));
    return true;
  }
  const made = placeSequential(items, S.time);
  S.selClips = new Set(made.map((c) => c.id));
  commit(before);
  emit("selection", "project", "media");
  toast(t("pt.inserted", { tc: timecode(S.time, S.project.seq.fps) }));
  return true;
}

/** The video's frame at the playhead as an image file (rendered like the export). */
export async function videoFrame(): Promise<string | null> {
  const dir = await workDir();
  if (!dir) {
    toast(t("pt.noBackend"), "error");
    return null;
  }
  const out = `${dir}\\frame_${Date.now()}.png`;
  try {
    await api.renderStill({ project: exportProject(S.project), time: S.time, output: out, rasters: rasterize(S.project) });
    return out;
  } catch (e) {
    toast(String(e), "error");
    return null;
  }
}

// ------------------------------------------------------------ clipboard

/** Paint's own clipboard: the copied pixels and where they were; `seq` is the system clipboard's number after the copy. */
let internal: { canvas: HTMLCanvasElement; x: number; y: number; seq: number } | null = null;

export async function copyPixels(c: HTMLCanvasElement, x: number, y: number) {
  internal = { canvas: c, x, y, seq: -1 };
  try {
    const data = ctx2d(c).getImageData(0, 0, c.width, c.height).data;
    internal.seq = await api.clipboardWriteImage(new Uint8Array(data.buffer), c.width, c.height);
  } catch {
    // no backend (browser preview): the internal clipboard still works
  }
}

/** What a paste gives: Paint's own pixels (when they are still on the clipboard) or images from the system clipboard. */
export async function readClipboard(): Promise<{ canvas: HTMLCanvasElement; x: number | null; y: number | null }[]> {
  let seq = -2;
  try {
    seq = await api.clipboardSeq();
  } catch {}
  if (internal && (internal.seq === seq || internal.seq === -1)) return [{ canvas: internal.canvas, x: internal.x, y: internal.y }];
  let content;
  try {
    content = await api.clipboardRead();
  } catch (e) {
    toast(String(e), "error");
    return [];
  }
  const out = [];
  if (content.kind === "files" || content.kind === "image") {
    for (const p of content.paths) {
      if (!IMAGE_EXT.includes(p.split(".").pop()!.toLowerCase())) continue;
      try {
        out.push({ canvas: imageCanvas(await loadImage(p)), x: null, y: null });
      } catch {}
    }
  }
  if (!out.length) toast(t("pt.clipboardNoImage"));
  return out;
}

// ------------------------------------------------------------ Photoshop files

/** Opens a .psd or .psb as a document. */
export async function openPsdFile(path: string): Promise<PaintDoc> {
  const { readPsd } = await import("./psd");
  const res = await fetch(fileUrl(path));
  if (!res.ok) throw new Error(`cannot read ${path}`);
  const d = await readPsd(new Uint8Array(await res.arrayBuffer()), baseName(path));
  d.dirty = false;
  return d;
}
/** File → Save as Photoshop (.psd). */
export async function savePsd(doc: PaintDoc): Promise<boolean> {
  const big = doc.w > 30000 || doc.h > 30000;
  const f = await save({ defaultPath: `${doc.name}.${big ? "psb" : "psd"}`, filters: [{ name: "Photoshop", extensions: ["psd"] }, { name: "Photoshop Large Document", extensions: ["psb"] }] });
  if (!f) return false;
  try {
    const { writePsd } = await import("./psd");
    await writeSafely(f, await writePsd(doc, big || /\.psb$/i.test(f)));
    toast(t("pt.exported", { path: f }), "info", { label: t("exp.reveal"), run: () => api.reveal(f) });
    return true;
  } catch (e) {
    toast(t("pt.saveFailed", { e: String(e) }), "error");
    return false;
  }
}
