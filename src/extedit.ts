// A picture out to the editor Windows has for .psd (Photoshop, Krita, GIMP…) and back: it is written as a .psd beside
// the app's other work files and opened there, then the file is checked every second and each save there is read back.
// Also pictures written back from the Paint tab land beside them (`savePicture`).
import { api, fileUrl } from "./backend";
import { t } from "./i18n";
import { PaintDoc } from "./paint/doc";
import { canvasBytes, imageCanvas, loadImage, workDir } from "./paint/io";
import { toast } from "./ui";

interface Watch {
  path: string;
  dir: string;
  stamp: number;
  timer: number;
  busy: boolean;
  onSave: (c: HTMLCanvasElement) => void | Promise<void>;
}

const watches = new Map<string, Watch>();

const safe = (s: string) => s.replace(/\.[a-z0-9]+$/i, "").replace(/[^\p{L}\p{N}_-]+/gu, "_").slice(0, 40) || "picture";

/** Whether a picture (by its key) is being followed in an outside editor. */
export const editingOutside = (key: string) => watches.has(key);

/** Stops following a picture (the outside editor's file stays). */
export function stopOutside(key: string) {
  const w = watches.get(key);
  if (!w) return;
  clearInterval(w.timer);
  watches.delete(key);
}

/** Shows the outside editor's file in Explorer. */
export function revealOutside(key: string) {
  const w = watches.get(key);
  if (w) void api.reveal(w.path);
}

/** The file's change time and size (0 when it is not there). */
async function stampOf(dir: string, path: string): Promise<number> {
  const f = (await api.listFiles(dir, ".psd")).find((x) => x.path.toLowerCase() === path.toLowerCase());
  return f ? f.modified * 1e3 + (f.size % 1000) : 0;
}

/** Reads the saved .psd back, its visible layers flattened. */
async function readBack(path: string): Promise<HTMLCanvasElement> {
  // not from the browser's cache: the same file has new contents
  const res = await fetch(fileUrl(path), { cache: "no-store" });
  if (!res.ok) throw new Error(`cannot read ${path}`);
  const { readPsd } = await import("./paint/psd");
  const d = await readPsd(new Uint8Array(await res.arrayBuffer()), "picture");
  const flat = d.flatten();
  d.dispose();
  return flat;
}

/**
 * Opens a picture file in the outside editor. `key` names what it belongs to (one file and one watch per key: asking
 * again just opens it again); `onSave` gets the picture after each save there.
 */
export async function editFileOutside(src: string, name: string, key: string, onSave: Watch["onSave"]) {
  const dir = await workDir();
  if (!dir) return toast(t("pt.noBackend"), "error");
  const path = `${dir}\\${safe(name)}_${safe(key)}.psd`;
  const had = watches.get(key);
  if (had) had.onSave = onSave;
  else {
    let c: HTMLCanvasElement;
    try {
      c = imageCanvas(await loadImage(src));
    } catch (e) {
      return toast(String(e), "error");
    }
    const d = new PaintDoc(name, c.width, c.height, null);
    d.layers[0] = { ...d.layers[0], name, canvas: c };
    try {
      const { writePsd } = await import("./paint/psd");
      await api.writeBinary(path, await writePsd(d));
    } catch (e) {
      return toast(String(e), "error");
    } finally {
      d.dispose();
    }
    const w: Watch = { path, dir, stamp: await stampOf(dir, path), timer: 0, busy: false, onSave };
    watches.set(key, w);
    w.timer = window.setInterval(async () => {
      if (w.busy || watches.get(key) !== w) return;
      w.busy = true;
      try {
        const s = await stampOf(w.dir, w.path);
        if (s && s !== w.stamp) {
          // the editor may still be writing: wait until the file stops changing
          await new Promise((r) => setTimeout(r, 700));
          const again = await stampOf(w.dir, w.path);
          if (again === s) {
            w.stamp = s;
            await w.onSave(await readBack(w.path));
          }
        }
      } catch (e) {
        toast(String(e), "error");
      } finally {
        w.busy = false;
      }
    }, 1000);
  }
  try {
    await api.openPath(path);
  } catch (e) {
    toast(String(e), "error");
  }
  toast(t("ext.opened", { name: path.split("\\").pop()! }), "info", { label: t("ext.stop"), run: () => stopOutside(key) });
}

/** Writes a picture to a new PNG in the app's work folder (a new name each time: pictures are cached by path). */
export async function savePicture(c: HTMLCanvasElement, name: string): Promise<string | null> {
  const dir = await workDir();
  if (!dir) {
    toast(t("pt.noBackend"), "error");
    return null;
  }
  const path = `${dir}\\${safe(name)}_${Date.now()}.png`;
  try {
    await api.writeBinary(path, await canvasBytes(c, "image/png"));
    return path;
  } catch (e) {
    toast(String(e), "error");
    return null;
  }
}
