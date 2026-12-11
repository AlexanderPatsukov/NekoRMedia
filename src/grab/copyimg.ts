// A picture from the Downloader's results onto the system clipboard, as pixels, so any program pastes it
// (Paint here, a chat, an image editor). The picture comes straight from the site when the site allows a page to
// read it; else the app downloads it to its cache through the same downloader as "Download" (with the site's
// referer) and reads it from there. A GIF goes as its first frame: the clipboard holds no animation.
import { api, isTauri, onEvent } from "../backend";
import { status } from "../dialogs";
import { extOf, type Hit } from "./parse";

/** Whether a result can be copied as a picture (images and GIFs; not video, sound or pages). */
export const canCopyPicture = (x: Hit) => !x.viaYtdlp && (x.kind === "image" || x.kind === "gif") && !!x.url;

/** The picture's file, as the site serves it. */
async function bytesOf(x: Hit, referrerPolicy: ReferrerPolicy): Promise<Blob> {
  try {
    const r = await fetch(x.url, { mode: "cors", credentials: "omit", referrerPolicy });
    if (r.ok) return await r.blob();
  } catch {
    /* the site does not let a page read it: through the downloader below */
  }
  if (!isTauri() || !status?.cacheDir) throw new Error("the site does not allow reading the picture");
  return viaDownloader(x);
}

let n = 0;

/** Downloads the file to the cache (grab_fetch, as a download does), at `name` there; its path. */
async function toCache(x: Hit, name: string): Promise<string> {
  const id = `copy-${Date.now().toString(36)}-${n++}`;
  const path = `${status!.cacheDir}\\${name}`;
  let stop: (() => void) | null = null;
  const ended = new Promise<{ ok: boolean; error: string }>((resolve) => {
    void onEvent<{ id: string; ok: boolean; error: string }>("grab-end", (e) => {
      if (e.id === id) resolve(e);
    }).then((un) => (stop = un));
  });
  try {
    await api.grabFetch(id, x.url, path, x.referer ?? "", true);
    const e = await ended;
    if (!e.ok) throw new Error(e.error || "download failed");
  } finally {
    // the listener may come after the end on a very fast download: dropped a moment later then
    window.setTimeout(() => stop?.(), 0);
  }
  return path;
}

/** Downloads the picture to the cache and reads it back. */
async function viaDownloader(x: Hit): Promise<Blob> {
  const path = await toCache(x, `copy-${Date.now().toString(36)}-${n++}.${extOf(x.url) || "img"}`);
  const parts: ArrayBuffer[] = [];
  const CHUNK = 32 << 20;
  for (let off = 0; ; off += CHUNK) {
    const b = await api.grabRead(path, off, CHUNK);
    parts.push(b);
    if (b.byteLength < CHUNK) break;
  }
  return new Blob(parts);
}

/** Whether a result can be copied as a file (a picture, a GIF, a video or a sound file the site serves as is; not a
 *  page that yt-dlp downloads, which may take minutes). */
export const canCopyFile = (x: Hit) => isTauri() && !x.viaYtdlp && !x.entries && !!x.url && /^https?:/i.test(x.url);

/** Whether a result is a video (or a sound) page that yt-dlp downloads, one item and not a playlist: copied as a file
 *  once it is downloaded to the cache. */
export const canCopyVideo = (x: Hit) => isTauri() && !!x.viaYtdlp && !x.entries && x.id !== "yt:list" && !!x.url;

/** A file in the cache for a copy (its folder, made by the download). */
export const copyDir = () => (status?.cacheDir ? `${status.cacheDir}\\clip-${Date.now().toString(36)}-${n++}` : "");

/** A file name for the clipboard: the result's own name, else its title, with the file's extension. */
export function clipName(x: Hit): string {
  const ext = x.ext || extOf(x.url) || (x.kind === "image" ? "jpg" : x.kind === "gif" ? "gif" : x.kind === "video" ? "mp4" : x.kind === "audio" ? "mp3" : "bin");
  const base = (x.name ? x.name.replace(/\.[a-z0-9]{1,5}$/i, "") : x.title)
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, " ")
    .replace(/\s+/g, " ")
    .slice(0, 80)
    .trim()
    .replace(/[. ]+$/, "");
  return `${base || "file"}.${ext}`;
}

/** The file onto the system clipboard, to paste as a file (into a chat, Explorer, an editor): downloaded to the cache
 *  first, under its own name. */
export async function copyFile(x: Hit): Promise<void> {
  if (!status?.cacheDir) throw new Error("no cache folder");
  const path = await toCache(x, clipName(x));
  await api.clipboardWriteFiles([path]);
}

/** The picture onto the system clipboard. */
export async function copyPicture(x: Hit, referrerPolicy: ReferrerPolicy): Promise<void> {
  const blob = await bytesOf(x, referrerPolicy);
  const bmp = await createImageBitmap(blob);
  try {
    const c = document.createElement("canvas");
    c.width = bmp.width;
    c.height = bmp.height;
    const g = c.getContext("2d", { willReadFrequently: true })!;
    g.drawImage(bmp, 0, 0);
    if (isTauri()) {
      const data = g.getImageData(0, 0, c.width, c.height).data;
      await api.clipboardWriteImage(new Uint8Array(data.buffer), c.width, c.height);
    } else {
      const png = await new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("no PNG"))), "image/png"));
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
    }
  } finally {
    bmp.close();
  }
}
