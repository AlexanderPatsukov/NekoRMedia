// A model's texture out to another editor and back: the Paint tab (the picture with the UV layout as a locked layer on
// top, "Back to 3D" returns it), an outside editor such as Photoshop (a .psd with the same two layers, opened in the app
// Windows has for it; each save there updates the model), and the UV layout alone as a PNG.
import { save } from "@tauri-apps/plugin-dialog";
import { api, fileUrl } from "../backend";
import { t } from "../i18n";
import { PaintDoc } from "../paint/doc";
import { paintEditTexture } from "../paint/editor";
import { canvasBytes, workDir } from "../paint/io";
import { toast, type MenuItem } from "../ui";
import type { MeshData } from "./mesh";
import { byId, type Obj3, type TexChannel } from "./model";
import { showWorkspace } from "./output";
import { changed, commit, E, snap } from "./state";
import { layersReady, paintTarget, takeStroke } from "./texlayers";
import { TX } from "./texui";
import { bakeMenu } from "./bakeui";

/** The UV layout as lines on a transparent picture (dark under light, so it shows on any texture). */
export function uvLayoutCanvas(m: MeshData, w: number, hh: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = hh;
  const g = c.getContext("2d")!;
  if (!m.uv) return c;
  g.beginPath();
  m.f.forEach((f, fi) => {
    const u = m.uv![fi];
    if (!u) return;
    f.forEach((_, k) => {
      const x = u[k * 2] * w,
        y = (1 - u[k * 2 + 1]) * hh;
      if (k) g.lineTo(x, y);
      else g.moveTo(x, y);
    });
    g.closePath();
  });
  const lw = Math.max(1, Math.max(w, hh) / 1024);
  g.lineJoin = "round";
  g.strokeStyle = "rgba(0,0,0,0.55)";
  g.lineWidth = lw * 3;
  g.stroke();
  g.strokeStyle = "#ffffff";
  g.lineWidth = lw;
  g.stroke();
  return c;
}

const safe = (s: string) => s.replace(/[^\p{L}\p{N}_-]+/gu, "_").slice(0, 40) || "texture";

/** Where a handed-out picture goes back to: the channel painted and its layer (none: the channel's map). */
interface Dest {
  ch: TexChannel;
  layer: string | null;
}

/**
 * The model's picture to hand out: the painted channel's active layer, or its map (a new one in its plain value when
 * it has none). Null while it is still loading.
 */
function picture(o: Obj3): { c: HTMLCanvasElement; dest: Dest } | null {
  const tg = o.mat ? paintTarget(o.mat, TX.ch) : null;
  if (!tg) {
    if (o.mat) layersReady(o.mat);
    toast(t("m3.tex.loading"), "error");
    return null;
  }
  return { c: tg.base, dest: { ch: TX.ch, layer: tg.layer?.id ?? null } };
}

/** Puts a picture back on the model where it came from (one undo step). */
export function applyTexture(objId: string, c: HTMLCanvasElement, label = t("m3.tex.updated"), dest: Dest = { ch: "color", layer: null }) {
  const o = byId(E.s, objId);
  if (!o?.mat) return toast(t("m3.tex.gone"), "error");
  const md = o.mat;
  const b = snap();
  if (dest.layer && md.layers?.some((l) => l.id === dest.layer)) md.layer = dest.layer;
  const tg = paintTarget(md, dest.ch);
  if (!tg) return toast(t("m3.tex.loading"), "error");
  takeStroke(md, tg, c);
  commit(b, label);
  changed("scene", "panels");
}

const texName = (o: Obj3) => `${o.name} · ${t("m3.tex.texture")}`;

/** Opens the texture in the Paint tab with the UV layout over it. */
export function editTextureInPaint(o: Obj3) {
  if (!o.mesh || !o.mat) return;
  const got = picture(o);
  if (!got) return;
  const tex = got.c;
  const id = o.id;
  // the tab first: the new picture is fitted to its size
  showWorkspace("paint");
  paintEditTexture(tex, uvLayoutCanvas(o.mesh, tex.width, tex.height), texName(o), (c) => {
    applyTexture(id, c, t("m3.tex.updated"), got.dest);
    showWorkspace("model3d");
  });
}

/** Saves the UV layout as a PNG (the texture's size). */
export async function exportUvLayout(o: Obj3) {
  if (!o.mesh?.uv) return toast(t("m3.uv.none"), "error");
  const tex = o.mat ? picture(o)?.c : null;
  const w = tex?.width ?? 2048,
    hh = tex?.height ?? 2048;
  const p = await save({ defaultPath: `${safe(o.name)}_uv.png`, filters: [{ name: "PNG", extensions: ["png"] }] });
  if (!p) return;
  await api.writeBinary(p, await canvasBytes(uvLayoutCanvas(o.mesh, w, hh), "image/png"));
  toast(t("m3.saved", { path: p }), "info", { label: t("exp.reveal"), run: () => void api.reveal(p) });
}

// ------------------------------------------------------------ an outside editor

let watch: { path: string; dir: string; obj: string; dest: Dest; stamp: number; timer: number; busy: boolean } | null = null;

export const watchedTexture = () => watch?.obj ?? null;

export function stopWatching() {
  if (!watch) return;
  clearInterval(watch.timer);
  watch = null;
  changed("panels");
}

/** The file's change time and size (0 when it is not there). */
async function stampOf(dir: string, path: string): Promise<number> {
  const f = (await api.listFiles(dir, ".psd")).find((x) => x.path.toLowerCase() === path.toLowerCase());
  return f ? f.modified * 1e3 + (f.size % 1000) : 0;
}

/** Reads the saved file back: its visible layers without the UV layout. */
async function reload(w: NonNullable<typeof watch>) {
  // not from the browser's cache: the same file has new contents
  const res = await fetch(fileUrl(w.path), { cache: "no-store" });
  if (!res.ok) throw new Error(`cannot read ${w.path}`);
  const { readPsd } = await import("../paint/psd");
  const d = await readPsd(new Uint8Array(await res.arrayBuffer()), "texture");
  const uvName = t("m3.tex.uvLayer").toLowerCase();
  for (const l of d.layers) if (l.name.trim().toLowerCase() === uvName || /^uv\b/i.test(l.name.trim())) l.visible = false;
  const flat = d.flatten();
  d.dispose();
  applyTexture(w.obj, flat, t("m3.tex.fromOutside"), w.dest);
  toast(t("m3.tex.reloaded"));
}

/**
 * Writes the texture and UV layout as a two-layer .psd beside the app's other work files, opens it in the app Windows
 * has for .psd (Photoshop, Krita, GIMP…), then checks the file every second: each save there updates the model.
 */
export async function editTextureOutside(o: Obj3) {
  if (!o.mesh || !o.mat) return;
  const dir = await workDir();
  if (!dir) return toast(t("pt.noBackend"), "error");
  const got = picture(o);
  if (!got) return;
  const tex = got.c;
  const d = new PaintDoc(texName(o), tex.width, tex.height, null);
  d.layers[0] = { ...d.layers[0], name: t("m3.tex.layer"), canvas: tex };
  d.layers.push({ ...d.makeLayer(t("m3.tex.uvLayer"), uvLayoutCanvas(o.mesh, tex.width, tex.height)), opacity: 0.7, lockAll: true });
  const path = `${dir}\\${safe(o.name)}_texture_${o.id}.psd`;
  try {
    const { writePsd } = await import("../paint/psd");
    await api.writeBinary(path, await writePsd(d));
  } catch (e) {
    return toast(String(e), "error");
  } finally {
    d.dispose();
  }
  stopWatching();
  const w = { path, dir, obj: o.id, dest: got.dest, stamp: await stampOf(dir, path), timer: 0, busy: false };
  watch = w;
  w.timer = window.setInterval(async () => {
    if (w.busy || watch !== w) return;
    if (!byId(E.s, w.obj)) return stopWatching();
    w.busy = true;
    try {
      const s = await stampOf(w.dir, w.path);
      if (s && s !== w.stamp) {
        // the editor may still be writing: wait until the file stops changing
        await new Promise((r) => setTimeout(r, 700));
        const again = await stampOf(w.dir, w.path);
        if (again === s) {
          w.stamp = s;
          await reload(w);
        }
      }
    } catch (e) {
      toast(String(e), "error");
    } finally {
      w.busy = false;
    }
  }, 1000);
  try {
    await api.openPath(path);
  } catch (e) {
    toast(String(e), "error");
  }
  toast(t("m3.tex.outside", { name: path.split("\\").pop()! }), "info", { label: t("m3.tex.stop"), run: stopWatching });
  changed("panels");
}

/** Shows where the outside editor's file is. */
export const revealOutside = () => watch && void api.reveal(watch.path);

/** Texture ▾ in the UV editor and the texture paint bar. */
export function textureMenu(o: Obj3): MenuItem[] {
  const watched = watchedTexture() === o.id;
  return [
    { label: t("m3.tex.toPaint"), run: () => editTextureInPaint(o) },
    { label: t("m3.tex.toOutside"), run: () => void editTextureOutside(o) },
    ...(watched
      ? [
          { label: t("m3.tex.reveal"), run: revealOutside },
          { label: t("m3.tex.stop"), run: stopWatching },
        ]
      : []),
    { sep: true },
    { label: t("m3.tex.exportUv"), disabled: !o.mesh?.uv, run: () => void exportUvLayout(o) },
    ...bakeMenu(o),
  ];
}
