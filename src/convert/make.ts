// The Converter's work done in the page: pictures through Paint's decoders and encoders (PSD, TIFF, HEIC, AVIF,
// camera raw, ICO, BMP) and documents through the office programs' readers and their printouts (PDF, HTML, text,
// CSV, XLSX, slide pictures). Video and sound go to ffmpeg in src-tauri/src/convert.rs instead.
import { api, fileUrl } from "../backend";
import { invoke } from "../applog";
import { getLang, t } from "../i18n";
import { canvasAt, fitSize, PaintDoc } from "../paint/doc";
import { canvasBytes, loadImage, openPsdFile } from "../paint/io";
import { openOther, writeOther } from "../paint/formats";
import { CR_RAW_DEFAULT, decodeRaw, developCanvas } from "../paint/camraw";
import { isCfb } from "../office/cfb";
import { extOf, RAW_EXT, safeName, stemOf, type Kind, type Quality } from "./formats";

/** what a job in the page is told: whether it was called off, and how far it got (0..1) */
export interface Work {
  cancelled(): boolean;
  progress(p: number): void;
}
/** a job called off between two steps */
export class Cancelled extends Error {
  constructor() {
    super("cancelled");
  }
}
const check = (w: Work) => {
  if (w.cancelled()) throw new Cancelled();
};

/** the next free name next to `path` (`name (2).ext`), held by an empty file until written */
export const reserve = (path: string) => invoke<string>("convert_free_path", { path });
const tempDir = () => invoke<string>("convert_temp_dir");
const dropTemp = (dir: string) => invoke<void>("convert_drop_temp", { dir }).catch(() => {});
const readBytes = async (path: string) => {
  const r = await fetch(fileUrl(path));
  if (!r.ok) throw new Error(`cannot read ${path}`);
  return new Uint8Array(await r.arrayBuffer());
};

// ------------------------------------------------------------------ pictures
function plainCanvas(w: number, h: number) {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}
/** a picture on an 8-bit canvas, scaled down only when larger than a canvas can hold */
function onCanvas(src: CanvasImageSource, w: number, h: number) {
  const [cw, ch] = fitSize(w, h);
  const c = plainCanvas(cw, ch);
  const g = c.getContext("2d")!;
  g.imageSmoothingQuality = "high";
  g.drawImage(src, 0, 0, cw, ch);
  return c;
}

/** Any picture the app reads, as pixels: browser formats directly, the rest through Paint's readers. */
export async function decodePicture(path: string): Promise<HTMLCanvasElement> {
  const e = extOf(path);
  if (RAW_EXT.includes(e)) return canvasAt(developCanvas(await decodeRaw(path), CR_RAW_DEFAULT, true), false);
  if (e === "psd" || e === "psb") return canvasAt((await openPsdFile(path)).flatten(null), false);
  const other = async () => {
    const r = await openOther(path);
    if (!r.docs.length) throw new Error("this picture holds no pixels the app can show");
    return canvasAt(r.docs[0].flatten(null), false);
  };
  if (e === "tif" || e === "tiff" || e === "heic" || e === "heif") return other();
  try {
    const img = await loadImage(path);
    return onCanvas(img, img.naturalWidth, img.naturalHeight);
  } catch (err) {
    // an AVIF or ICO the browser cannot read: ffmpeg
    if (e === "avif" || e === "ico") return other();
    throw err;
  }
}

/** the picture over white (JPEG, BMP and HEIC have no transparency) */
function onWhite(c: HTMLCanvasElement) {
  const o = plainCanvas(c.width, c.height);
  const g = o.getContext("2d")!;
  g.fillStyle = "#ffffff";
  g.fillRect(0, 0, o.width, o.height);
  g.drawImage(c, 0, 0);
  return o;
}
/** a temporary PNG of a canvas, for ffmpeg; removed with its folder */
async function withPng<T>(c: HTMLCanvasElement, run: (png: string) => Promise<T>): Promise<T> {
  const dir = await tempDir();
  try {
    const png = `${dir}${dir.includes("\\") ? "\\" : "/"}in.png`;
    await api.writeBinary(png, await canvasBytes(c, "image/png"));
    return await run(png);
  } finally {
    void dropTemp(dir);
  }
}
const Q_WEB: Record<Quality, number> = { fast: 0.8, balance: 0.9, quality: 0.95 };
const Q_PAINT: Record<Quality, number> = { fast: 60, balance: 75, quality: 90 };

/** Writes a picture as `fmt` to `out` (a name already reserved). */
export async function encodePicture(c: HTMLCanvasElement, fmt: string, out: string, q: Quality, w: Work) {
  check(w);
  switch (fmt) {
    case "png":
      return api.writeBinary(out, await canvasBytes(c, "image/png"));
    case "jpg":
      return api.writeBinary(out, await canvasBytes(onWhite(c), "image/jpeg", Q_WEB[q]));
    case "webp":
      return api.writeBinary(out, await canvasBytes(c, "image/webp", Q_WEB[q]));
    case "bmp":
      return withPng(onWhite(c), (png) => api.encodeImage([], png, ["-c:v", "bmp", "-pix_fmt", "bgr24"], out));
    case "ico": {
      // an icon is 256 pixels at most on a side
      const k = Math.min(1, 256 / Math.max(c.width, c.height));
      const small = k < 1 ? onCanvas(c, Math.max(1, Math.round(c.width * k)), Math.max(1, Math.round(c.height * k))) : c;
      return withPng(small, (png) => api.encodeImage([], png, ["-c:v", "png", "-f", "ico"], out));
    }
    case "avif":
    case "heic":
    case "tiff": {
      const d = new PaintDoc(stemOf(out), c.width, c.height, null, 8);
      d.layers[0] = { ...d.layers[0], canvas: c };
      return writeOther(d, fmt, out, { layers: false, alpha: true, jpeg: false, boards: false, quality: Q_PAINT[q], ppi: 72 });
    }
  }
  throw new Error(`cannot write ${fmt}`);
}

/** A picture to another picture format. */
export async function convertPicture(src: string, fmt: string, out: string, q: Quality, w: Work) {
  w.progress(-1);
  const c = await decodePicture(src);
  w.progress(0.5);
  await encodePicture(c, fmt, out, q, w);
  w.progress(1);
}

// ------------------------------------------------------------------ animated WebP (ffmpeg cannot read its frames)
/**
 * The frames of an animated WebP as numbered PNGs in a temporary folder, for ffmpeg as a picture sequence.
 * The frame rate is the average of the file's frame durations.
 */
export async function webpFrames(path: string, w: Work, onlyFirst = false): Promise<{ dir: string; pattern: string; fps: number; frames: number; width: number }> {
  const D = (globalThis as any).ImageDecoder;
  if (!D) throw new Error("this window cannot read animated WebP");
  const dec = new D({ data: await readBytes(path), type: "image/webp" });
  await dec.tracks.ready;
  const n: number = onlyFirst ? 1 : dec.tracks.selectedTrack.frameCount;
  const dir = await tempDir();
  const sep = dir.includes("\\") ? "\\" : "/";
  let total = 0;
  let width = 0;
  try {
    for (let i = 0; i < n; i++) {
      check(w);
      const { image } = await dec.decode({ frameIndex: i });
      total += (image.duration ?? 100000) / 1e6;
      width = image.displayWidth;
      const c = plainCanvas(image.displayWidth, image.displayHeight);
      c.getContext("2d")!.drawImage(image, 0, 0);
      image.close();
      await api.writeBinary(`${dir}${sep}f_${String(i + 1).padStart(5, "0")}.png`, await canvasBytes(c, "image/png"));
      w.progress(((i + 1) / n) * 0.3);
    }
  } catch (e) {
    void dropTemp(dir);
    throw e;
  } finally {
    dec.close();
  }
  return { dir, pattern: `${dir}${sep}f_%05d.png`, fps: n > 1 && total > 0 ? Math.min(60, Math.max(1, n / total)) : 10, frames: n, width };
}

// ------------------------------------------------------------------ documents
const office = {
  docs: () => import("../office/docs"),
  sheets: () => import("../office/sheets"),
  slides: () => import("../office/slides"),
  files: () => import("../office/files"),
};
/** a CSV from an old program may be in Windows-1251 */
function decodeText(b: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(b).replace(/^﻿/, "");
  } catch {
    return new TextDecoder("windows-1251").decode(b);
  }
}
/** text as Notepad and Excel read it: UTF-8 with a byte order mark, Windows line ends */
const textBytes = (s: string) => new TextEncoder().encode("﻿" + s.replace(/\r?\n/g, "\r\n"));

/** The text of a page of HTML, with a line break after each paragraph, item and table row. */
function htmlText(html: string): string {
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;left:-100000px;top:0;width:800px;white-space:normal";
  host.innerHTML = html;
  host.querySelectorAll("style,script").forEach((x) => x.remove());
  document.body.append(host);
  try {
    return host.innerText.replace(/\n{3,}/g, "\n\n").trim() + "\n";
  } finally {
    host.remove();
  }
}

/** what a document becomes: `outs(ext, part?)` gives the reserved name for each file written */
export interface DocOut {
  /** the name for one file (or for one of several, `part` naming it: a sheet, a slide) */
  name(ext: string, part?: string): Promise<string>;
}

async function readWord(path: string) {
  const bytes = await readBytes(path);
  if (isCfb(bytes)) return (await import("../office/doc")).readDoc(bytes);
  if (extOf(path) === "doc") throw new Error("not a Word 97–2003 document (it may be RTF or HTML renamed to .doc)");
  return (await import("../office/docx")).readDocx(bytes);
}
async function readBook(path: string, kind: Kind) {
  const bytes = await readBytes(path);
  if (kind === "csv") return (await import("../office/xlsx")).readCsv(decodeText(bytes), stemOf(path));
  if (isCfb(bytes)) return (await import("../office/xls")).readXls(bytes);
  return (await import("../office/xlsx")).readXlsx(bytes);
}

/** A document, workbook, CSV or presentation to `fmt`; the paths written. */
export async function convertDocument(src: string, kind: Kind, fmt: string, out: DocOut, w: Work): Promise<string[]> {
  w.progress(-1);
  const title = stemOf(src);
  const { savePdf } = await office.files();
  if (kind === "doc") {
    const d = await readWord(src);
    check(w);
    const html = (await office.docs()).docPrintout(d, title);
    const p = await out.name(fmt);
    if (fmt === "pdf") await savePdf(html, `${title}.pdf`, d.page.w, d.page.h, p);
    else if (fmt === "html") await api.writeBinary(p, new TextEncoder().encode(html));
    else await api.writeBinary(p, textBytes(htmlText(d.html)));
    return [p];
  }
  if (kind === "book" || kind === "csv") {
    const b = await readBook(src, kind);
    check(w);
    if (fmt === "xlsx") {
      const p = await out.name("xlsx");
      await api.writeBinary(p, await (await import("../office/xlsx")).writeXlsx(b));
      return [p];
    }
    if (fmt === "csv") {
      const { writeCsv } = await import("../office/xlsx");
      const ru = getLang() !== "en";
      const used = b.sheets.map((s, si) => ({ s, si })).filter(({ si }) => b.extent(si).rows > 0);
      if (!used.length) throw new Error("the workbook is empty");
      const done: string[] = [];
      for (const { s, si } of used) {
        check(w);
        const p = await out.name("csv", used.length > 1 ? safeName(s.name) : undefined);
        done.push(p);
        await api.writeBinary(p, textBytes(writeCsv(b, si, ru ? ";" : ",", ru ? "," : ".")));
        w.progress(done.length / used.length);
      }
      return done;
    }
    const pr = (await office.sheets()).bookPrintout(b, title);
    if (!pr) throw new Error("the workbook is empty");
    const p = await out.name("pdf");
    await savePdf(pr.html, `${title}.pdf`, pr.landscape ? 841.9 : 595.3, pr.landscape ? 595.3 : 841.9, p);
    return [p];
  }
  // a presentation
  const deck = await (await import("../office/pptx")).readPptx(await readBytes(src));
  check(w);
  const pages = (await office.slides()).deckPages(deck, title);
  if (!pages.slides.length) throw new Error("the presentation has no slides to show");
  if (fmt === "pdf") {
    const p = await out.name("pdf");
    await savePdf(pages.html, `${title}.pdf`, pages.w, pages.h, p);
    return [p];
  }
  // pictures: the slides printed to a PDF, each page drawn by pdf.js at 1920 pixels across
  const dir = await tempDir();
  const done: string[] = [];
  try {
    const pdfPath = `${dir}${dir.includes("\\") ? "\\" : "/"}slides.pdf`;
    await savePdf(pages.html, "slides.pdf", pages.w, pages.h, pdfPath);
    check(w);
    const pdfjs = await import("pdfjs-dist");
    pdfjs.GlobalWorkerOptions.workerSrc = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default;
    const pdf = await pdfjs.getDocument({ data: await readBytes(pdfPath) }).promise;
    try {
      const n = pdf.numPages;
      for (let i = 1; i <= n; i++) {
        check(w);
        const page = await pdf.getPage(i);
        const vp = page.getViewport({ scale: 1920 / page.getViewport({ scale: 1 }).width });
        const c = plainCanvas(vp.width, vp.height);
        await page.render({ canvasContext: c.getContext("2d")!, viewport: vp, background: "#ffffff" }).promise;
        const p = await out.name("png", n > 1 ? t("cv.slide", { n: i }) : undefined);
        done.push(p);
        await api.writeBinary(p, await canvasBytes(c, "image/png"));
        w.progress(i / n);
      }
    } finally {
      await pdf.destroy();
    }
  } finally {
    void dropTemp(dir);
  }
  return done;
}
