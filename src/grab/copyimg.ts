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

/** Downloads the picture to the cache (grab_fetch, as a download does) and reads it back. */
async function viaDownloader(x: Hit): Promise<Blob> {
  const id = `copy-${Date.now().toString(36)}-${n++}`;
  const path = `${status!.cacheDir}\\${id}.${extOf(x.url) || "img"}`;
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
  const parts: ArrayBuffer[] = [];
  const CHUNK = 32 << 20;
  for (let off = 0; ; off += CHUNK) {
    const b = await api.grabRead(path, off, CHUNK);
    parts.push(b);
    if (b.byteLength < CHUNK) break;
  }
  return new Blob(parts);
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
