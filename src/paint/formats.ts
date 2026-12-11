// More file formats for Paint: TIFF (layers, CMYK, Lab), PDF (import pages through pdf.js, export pages with
// JPEG or lossless pictures), and through ffmpeg HEIC / HEIF, AVIF, JPEG XL, OpenEXR, Radiance HDR, TGA, DDS,
// JPEG 2000 and more. High-dynamic-range pictures (EXR, HDR, PFM) open in the Camera Raw window, which tone-maps
// them. AVIF, JPEG XL and EXR are written by ffmpeg from a PNG (or float pixels) Paint leaves in its work folder.
import { save } from "@tauri-apps/plugin-dialog";
import { api, fileUrl } from "../backend";
import { t } from "../i18n";
import { dialog, h, select, toast } from "../ui";
import { PaintDoc, canvas, ctx2d } from "./doc";
import { canvasBytes, fitImage, workDir } from "./io";
import { decodePng16, isPng16 } from "./png16";
import { readPsd, writePsd } from "./psd";
import { psdOfTiff, readTiff, writeTiff } from "./tiff";
import { decodeLut, iccBytes, profileById, SRGB } from "./icc";
import { inkPlanes, pressById, proofTable } from "./cmyk";
import type { RawPic } from "./camraw";
import { writeSafely } from "./prefs";

export const TIFF_EXT = ["tif", "tiff"];
export const PDF_EXT = ["pdf"];
/** read by ffmpeg */
export const FF_EXT = ["heic", "heif", "avif", "jxl", "exr", "hdr", "pfm", "tga", "dds", "jp2", "j2k", "pcx", "sgi", "ppm", "pgm", "pbm", "qoi"];
export const OTHER_EXT = [...TIFF_EXT, ...PDF_EXT, ...FF_EXT];
export const isOther = (p: string) => new RegExp(`\\.(${OTHER_EXT.join("|")})$`, "i").test(p);

const baseName = (p: string) => p.split(/[\\/]/).pop()!.replace(/\.[^.]+$/, "");

export interface Opened {
  docs: PaintDoc[];
  /** a high-dynamic-range picture, for the Camera Raw window */
  hdr?: RawPic;
}

/** Opens a TIFF, PDF or ffmpeg-read file. PDFs ask which pages and at what resolution. */
export async function openOther(path: string): Promise<Opened> {
  const ext = path.split(".").pop()!.toLowerCase();
  const name = baseName(path);
  if (TIFF_EXT.includes(ext)) {
    const bytes = new Uint8Array(await (await fetch(fileUrl(path))).arrayBuffer());
    const img = await readTiff(bytes);
    if (img) {
      const psd = psdOfTiff(img);
      if (psd)
        try {
          const d = await readPsd(psd, name);
          if (img.profile) d.profile = img.profile.id;
          return { docs: [d] };
        } catch (e) {
          console.warn("TIFF layers", e);
        }
      const d = new PaintDoc(name, img.canvas.width, img.canvas.height, null, img.deep ? 16 : 8);
      d.layers[0] = { ...d.layers[0], name, canvas: img.canvas };
      if (img.profile) d.profile = img.profile.id;
      if (img.mode !== "rgb") d.mode = img.mode;
      d.dirty = false;
      return { docs: [d] };
    }
    // JPEG-compressed, BigTIFF and the like: ffmpeg
  }
  if (PDF_EXT.includes(ext)) return { docs: await openPdf(path, name) };
  const buf = await api.decodeImage(path);
  const b = new Uint8Array(buf);
  if (String.fromCharCode(...b.subarray(0, 4)) === "NVFL") return { docs: [], hdr: floatPic(buf) };
  // more than 8 bits a sample (ffmpeg sent a 16-bit PNG): a 16-bit document
  const c16 = isPng16(b) ? await decodePng16(b) : null;
  if (c16) {
    const d = new PaintDoc(name, c16.width, c16.height, null, 16);
    d.layers[0] = { ...d.layers[0], name, canvas: c16 };
    d.dirty = false;
    return { docs: [d] };
  }
  const url = URL.createObjectURL(new Blob([b]));
  try {
    const im = new Image();
    im.src = url;
    await im.decode();
    const c = fitImage(im, name);
    const d = new PaintDoc(name, c.width, c.height, null);
    d.layers[0] = { ...d.layers[0], name, canvas: c };
    d.dirty = false;
    return { docs: [d] };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** ffmpeg's float pixels (planar G, B, R[, A] or grey) as a linear picture with headroom above white. */
export function floatPic(buf: ArrayBuffer): RawPic {
  const b = new Uint8Array(buf);
  const len = new DataView(buf).getUint32(4, true);
  const info = JSON.parse(new TextDecoder().decode(b.subarray(8, 8 + len))) as { w: number; h: number; fmt: string };
  const n = info.w * info.h;
  const f = new Float32Array(buf, 8 + len, Math.floor((buf.byteLength - 8 - len) / 4));
  const grey = info.fmt.startsWith("gray");
  const get = (c: number, i: number) => (grey ? f[i] : f[[n * 2, 0, n][c] + i]); // R is the third plane
  // white at a level that keeps the brightest 0.1 % from clipping (at most 4 stops of headroom)
  const lum = new Float32Array(Math.min(n, 200000));
  const step = Math.max(1, Math.floor(n / lum.length));
  for (let k = 0, i = 0; k < lum.length && i < n; k++, i += step) lum[k] = Math.max(get(0, i), get(1, i), get(2, i)) || 0;
  lum.sort();
  const top = Math.max(1, lum[Math.floor(lum.length * 0.999)] || 1);
  const one = Math.max(1024, Math.min(16384, Math.floor(65535 / top)));
  const data = new Uint16Array(n * 3);
  for (let i = 0; i < n; i++)
    for (let c = 0; c < 3; c++) {
      const v = get(c, i);
      data[i * 3 + c] = Number.isFinite(v) ? Math.max(0, Math.min(65535, Math.round(v * one))) : 0;
    }
  return { w: info.w, h: info.h, one, data, info: { model: info.fmt.startsWith("gbrap") ? "HDR (alpha dropped)" : "HDR" } };
}

// ------------------------------------------------------------ PDF

/** File → Open of a PDF: which pages, at what resolution; each page a document. */
async function openPdf(path: string, name: string): Promise<PaintDoc[]> {
  const pdfjs = await import("pdfjs-dist");
  const worker = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default;
  pdfjs.GlobalWorkerOptions.workerSrc = worker;
  const data = new Uint8Array(await (await fetch(fileUrl(path))).arrayBuffer());
  const pdf = await pdfjs.getDocument({ data }).promise;
  const opts = await new Promise<{ pages: number[]; ppi: number; white: boolean } | null>((done) => {
    const pages = h("input", { class: "inp", value: pdf.numPages > 1 ? `1-${pdf.numPages}` : "1" }) as HTMLInputElement;
    const ppi = h("input", { class: "inp", type: "number", value: "150", min: "36", max: "1200" }) as HTMLInputElement;
    const white = h("input", { type: "checkbox", class: "chk" }) as HTMLInputElement;
    for (const el of [pages, ppi]) el.addEventListener("keydown", (e) => e.stopPropagation());
    let ok = false;
    const dl = dialog(
      t("pdf.import", { name }),
      h(
        "div",
        { class: "pt-filldlg" },
        h("p", { class: "pt-hint" }, t("pdf.pages", { n: pdf.numPages })),
        h("label", { class: "field" }, h("span", { class: "flabel" }, t("pdf.which")), pages),
        h("label", { class: "field" }, h("span", { class: "flabel" }, t("pdf.ppi")), ppi),
        h("label", { class: "pt-opt" }, white, h("span", {}, t("pdf.white"))),
      ),
      [
        h("button", { class: "btn", onclick: () => dl.close() }, t("dlg.cancel")),
        h(
          "button",
          {
            class: "btn primary",
            onclick: () => {
              ok = true;
              dl.close();
              done({ pages: pageList(pages.value, pdf.numPages), ppi: Math.max(36, Math.min(1200, Number(ppi.value) || 150)), white: white.checked });
            },
          },
          t("dlg.ok"),
        ),
      ],
      () => !ok && done(null),
    );
  });
  if (!opts) return [];
  const docs: PaintDoc[] = [];
  for (const no of opts.pages) {
    const page = await pdf.getPage(no);
    const vp = page.getViewport({ scale: opts.ppi / 72 });
    const c = canvas(Math.round(vp.width), Math.round(vp.height));
    const g = ctx2d(c);
    if (opts.white) {
      g.fillStyle = "#fff";
      g.fillRect(0, 0, c.width, c.height);
    }
    await page.render({ canvasContext: g, viewport: vp, background: opts.white ? "#ffffff" : "rgba(0,0,0,0)" }).promise;
    const nm = opts.pages.length > 1 ? `${name} — ${no}` : name;
    const d = new PaintDoc(nm, c.width, c.height, null);
    d.layers[0] = { ...d.layers[0], name: t("pdf.page", { n: no }), canvas: c };
    docs.push(d);
  }
  await pdf.destroy();
  return docs;
}
/** "1-3, 5" → [1, 2, 3, 5] (within 1…max). */
export function pageList(s: string, max: number): number[] {
  const out = new Set<number>();
  for (const part of s.split(/[,;\s]+/)) {
    const m = part.match(/^(\d+)(?:-(\d+))?$/);
    if (!m) continue;
    const a = Number(m[1]),
      b = m[2] ? Number(m[2]) : a;
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) if (i >= 1 && i <= max) out.add(i);
  }
  return out.size ? [...out].sort((x, y) => x - y) : [1];
}

/**
 * A PDF of pictures: one page per picture, sized from the resolution. Pictures are JPEG (DCTDecode) or
 * lossless (FlateDecode, with transparency as a soft mask), in the document's ICC profile; CMYK documents
 * give CMYK pictures.
 */
export async function pdfOf(pages: HTMLCanvasElement[], o: { jpeg: boolean; quality: number; ppi: number; profile: string; cmyk?: string }): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const offsets: number[] = [];
  const add = (b: Uint8Array | string) => {
    const u = typeof b === "string" ? enc.encode(b) : b;
    chunks.push(u);
    size += u.length;
  };
  const obj = (id: number, dict: string, stream?: Uint8Array) => {
    offsets[id] = size;
    if (stream) {
      add(`${id} 0 obj\n<< ${dict} /Length ${stream.length} >>\nstream\n`);
      add(stream);
      add("\nendstream\nendobj\n");
    } else add(`${id} 0 obj\n${dict}\nendobj\n`);
  };
  const deflate = async (b: Uint8Array) => new Uint8Array(await new Response(new Blob([b as BlobPart]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer());
  add("%PDF-1.6\n%\xE2\xE3\xCF\xD3\n");
  // 1 catalog, 2 pages, 3 ICC profile, then 4 objects a page: page, contents, image, soft mask
  const n = pages.length;
  const kids = pages.map((_, i) => `${4 + i * 4} 0 R`).join(" ");
  obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  obj(2, `<< /Type /Pages /Kids [${kids}] /Count ${n} >>`);
  const icc = await deflate(iccBytes(profileById(o.profile)));
  obj(3, "/N 3 /Alternate /DeviceRGB /Filter /FlateDecode", icc);
  for (let i = 0; i < n; i++) {
    const c = pages[i];
    const id = 4 + i * 4;
    const W = c.width,
      H = c.height;
    const pw = (W * 72) / o.ppi,
      ph = (H * 72) / o.ppi;
    const px = ctx2d(c).getImageData(0, 0, W, H).data;
    let alpha = false;
    for (let k = 3; k < px.length; k += 4)
      if (px[k] < 255) {
        alpha = true;
        break;
      }
    obj(id, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw.toFixed(2)} ${ph.toFixed(2)}] /Resources << /XObject << /Im0 ${id + 2} 0 R >> >> /Contents ${id + 1} 0 R >>`);
    obj(id + 1, "", enc.encode(`q ${pw.toFixed(2)} 0 0 ${ph.toFixed(2)} 0 0 cm /Im0 Do Q`));
    const cs = o.cmyk ? "/DeviceCMYK" : "[/ICCBased 3 0 R]";
    const smask = alpha && !o.jpeg ? ` /SMask ${id + 3} 0 R` : "";
    if (o.jpeg) {
      // JPEG has no transparency: white under it
      const flat = canvas(W, H);
      const g = ctx2d(flat);
      g.fillStyle = "#fff";
      g.fillRect(0, 0, W, H);
      g.drawImage(c, 0, 0);
      obj(id + 2, `/Type /XObject /Subtype /Image /Width ${W} /Height ${H} /ColorSpace ${o.cmyk ? "/DeviceRGB" : cs} /BitsPerComponent 8 /Filter /DCTDecode`, await canvasBytes(flat, "image/jpeg", o.quality));
    } else {
      let raw: Uint8Array;
      if (o.cmyk) {
        const planes = inkPlanes(px, proofTable(SRGB, pressById(o.cmyk), false));
        raw = new Uint8Array(W * H * 4);
        for (let k = 0; k < W * H; k++) for (let ch = 0; ch < 4; ch++) raw[k * 4 + ch] = planes[ch][k];
      } else {
        raw = new Uint8Array(W * H * 3);
        for (let k = 0; k < W * H; k++) {
          raw[k * 3] = px[k * 4];
          raw[k * 3 + 1] = px[k * 4 + 1];
          raw[k * 3 + 2] = px[k * 4 + 2];
        }
      }
      obj(id + 2, `/Type /XObject /Subtype /Image /Width ${W} /Height ${H} /ColorSpace ${cs} /BitsPerComponent 8 /Filter /FlateDecode${smask}`, await deflate(raw));
    }
    if (smask) {
      const a = new Uint8Array(W * H);
      for (let k = 0; k < W * H; k++) a[k] = px[k * 4 + 3];
      obj(id + 3, `/Type /XObject /Subtype /Image /Width ${W} /Height ${H} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode`, await deflate(a));
    } else obj(id + 3, "null");
  }
  const count = 4 + n * 4;
  const xref = size;
  add(`xref\n0 ${count}\n0000000000 65535 f \n`);
  for (let i = 1; i < count; i++) add(`${String(offsets[i] ?? 0).padStart(10, "0")} 00000 n \n`);
  add(`trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** The pages of a document: one per artboard, or the whole picture. */
function pagesOf(d: PaintDoc, boards: boolean): HTMLCanvasElement[] {
  const flat = d.flatten();
  const bs = boards ? d.layers.filter((l) => l.kind === "group" && l.board && !l.parent) : [];
  if (!bs.length) return [flat];
  return bs.map((l) => {
    const [x, y, w, h] = l.board!;
    const c = canvas(w, h);
    ctx2d(c).drawImage(flat, -x, -y);
    return c;
  });
}

// ------------------------------------------------------------ export

type Fmt = "tiff" | "pdf" | "avif" | "heic" | "jxl" | "exr";

/** File → Save a Copy As (more formats): TIFF, PDF, AVIF, HEIC, JPEG XL, OpenEXR. */
export function exportOther(d: PaintDoc) {
  const fmt = select(
    [
      ["tiff", "TIFF"],
      ["pdf", "PDF"],
      ["avif", "AVIF"],
      ["heic", "HEIC"],
      ["jxl", "JPEG XL"],
      ["exr", "OpenEXR (32-bit float)"],
    ],
    "tiff",
    () => sync(),
  );
  const layers = h("input", { type: "checkbox", class: "chk", checked: true }) as HTMLInputElement;
  const alpha = h("input", { type: "checkbox", class: "chk", checked: true }) as HTMLInputElement;
  const jpeg = h("input", { type: "checkbox", class: "chk", checked: true }) as HTMLInputElement;
  const boards = h("input", { type: "checkbox", class: "chk", checked: true }) as HTMLInputElement;
  const quality = h("input", { class: "inp", type: "number", value: "85", min: "1", max: "100" }) as HTMLInputElement;
  const ppi = h("input", { class: "inp", type: "number", value: "300", min: "36", max: "2400" }) as HTMLInputElement;
  for (const el of [quality, ppi]) el.addEventListener("keydown", (e) => e.stopPropagation());
  const row = (el: HTMLElement, label: string) => h("label", { class: "pt-opt" }, el, h("span", {}, label));
  const field = (el: HTMLElement, label: string) => h("label", { class: "field" }, h("span", { class: "flabel" }, label), el);
  const rows = {
    layers: row(layers, t("fmt.layers")),
    alpha: row(alpha, t("fmt.alpha")),
    jpeg: row(jpeg, t("fmt.jpeg")),
    boards: row(boards, t("fmt.boards")),
    quality: field(quality, t("fmt.quality")),
    ppi: field(ppi, t("fmt.ppi")),
  };
  const note = h("p", { class: "pt-hint" });
  const sync = () => {
    const f = fmt.value as Fmt;
    const show: Record<keyof typeof rows, boolean> = {
      layers: f === "tiff" && d.mode === "rgb" && d.depth === 8,
      alpha: (f === "tiff" && d.mode === "rgb") || f === "avif" || f === "jxl" || f === "exr",
      jpeg: f === "pdf",
      boards: f === "pdf" && d.layers.some((l) => l.board),
      quality: f === "avif" || f === "heic" || f === "jxl" || (f === "pdf" && jpeg.checked),
      ppi: f === "tiff" || f === "pdf",
    };
    for (const k of Object.keys(rows) as (keyof typeof rows)[]) rows[k].hidden = !show[k];
    note.textContent = f === "tiff" ? t(d.mode !== "rgb" ? "fmt.tiffMode" : d.depth === 16 ? "fmt.tiff16" : "fmt.tiffNote", { mode: d.mode.toUpperCase() }) : f === "exr" ? t("fmt.exrNote") : f === "avif" ? t("fmt.avifNote") : f === "heic" ? t("fmt.heicNote") : "";
  };
  jpeg.addEventListener("change", sync);
  sync();
  const dl = dialog(t("fmt.saveCopy"), h("div", { class: "pt-filldlg" }, field(fmt, t("an.format")), ...Object.values(rows), note), [
    h("button", { class: "btn", onclick: () => dl.close() }, t("dlg.cancel")),
    h(
      "button",
      {
        class: "btn primary",
        onclick: async () => {
          dl.close();
          const f = fmt.value as Fmt;
          const ext = f === "tiff" ? "tif" : f;
          const path = await save({ defaultPath: `${d.name}.${ext}`, filters: [{ name: f.toUpperCase(), extensions: f === "tiff" ? ["tif", "tiff"] : [ext] }] });
          if (!path) return;
          try {
            await writeOther(d, f, path, { layers: layers.checked, alpha: alpha.checked, jpeg: jpeg.checked, boards: boards.checked, quality: Number(quality.value) || 85, ppi: Number(ppi.value) || 300 });
            toast(t("pt.exported", { path }), "info", { label: t("exp.reveal"), run: () => api.reveal(path) });
          } catch (e) {
            toast(t("pt.saveFailed", { e: String(e) }), "error");
          }
        },
      },
      t("dlg.ok"),
    ),
  ]);
}

interface WriteOpts {
  layers: boolean;
  alpha: boolean;
  jpeg: boolean;
  boards: boolean;
  quality: number;
  ppi: number;
}

async function tempFile(ext: string, bytes: Uint8Array): Promise<string> {
  const dir = await workDir();
  if (!dir) throw new Error(t("pt.noBackend"));
  const p = `${dir}\\paint_tmp_${Date.now()}.${ext}`;
  await api.writeBinary(p, bytes);
  return p;
}

export async function writeOther(d: PaintDoc, f: Fmt, path: string, o: WriteOpts) {
  if (f === "tiff") {
    const psd = o.layers && d.mode === "rgb" ? await writePsd(d, false) : undefined;
    await writeSafely(path, await writeTiff(d, { psd, alpha: o.alpha, dpi: o.ppi }));
    return;
  }
  if (f === "pdf") {
    const pages = pagesOf(d, o.boards);
    await writeSafely(path, await pdfOf(pages, { jpeg: o.jpeg, quality: o.quality / 100, ppi: o.ppi, profile: d.profile, cmyk: d.mode === "cmyk" ? d.press : undefined }));
    return;
  }
  if (f === "exr") {
    // linear light in the document's primaries, as 32-bit float planes G, B, R, A
    const flat = d.flatten(o.alpha ? null : "#ffffff");
    const W = flat.width,
      H = flat.height,
      n = W * H;
    const px = ctx2d(flat).getImageData(0, 0, W, H).data;
    const lut = decodeLut(profileById(d.profile).trc);
    const fl = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) {
      fl[i] = lut[px[i * 4 + 1]];
      fl[n + i] = lut[px[i * 4 + 2]];
      fl[2 * n + i] = lut[px[i * 4]];
      fl[3 * n + i] = px[i * 4 + 3] / 255;
    }
    const src = await tempFile("raw", new Uint8Array(fl.buffer));
    try {
      await api.encodeImage(["-f", "rawvideo", "-pix_fmt", "gbrapf32le", "-s", `${W}x${H}`], src, ["-c:v", "exr", "-compression", "zip16", "-format", "half"], path);
    } finally {
      api.removeFile(src).catch(() => {});
    }
    return;
  }
  // AVIF, HEIC (no transparency: white under it) and JPEG XL from a PNG
  const flat = d.flatten(f === "heic" || !o.alpha ? "#ffffff" : null);
  const src = await tempFile("png", await canvasBytes(flat, "image/png"));
  const q = Math.max(1, Math.min(100, o.quality));
  try {
    const av1 = ["-c:v", "libaom-av1", "-still-picture", "1", "-crf", String(Math.round(63 - (q / 100) * 55)), "-cpu-used", "6"];
    // AVIF transparency is a second, grey picture the file marks as alpha
    if (f === "avif" && o.alpha)
      await api.encodeImage([], src, ["-filter_complex", "[0:v]format=yuva444p,split[m][a];[m]format=yuv444p[c];[a]alphaextract[al]", "-map", "[c]", "-map", "[al]", ...av1], path);
    else if (f === "avif") await api.encodeImage([], src, [...av1, "-pix_fmt", "yuv444p"], path);
    // HEIC: HEVC tiles in a HEIF grid, put together by the backend (ffmpeg cannot write HEIF)
    else if (f === "heic") await api.encodeHeic(src, flat.width, flat.height, Math.round(40 - (q / 100) * 30), path);
    else await api.encodeImage([], src, ["-c:v", "libjxl", "-distance", (q >= 100 ? 0 : Math.max(0.1, (100 - q) / 10)).toFixed(2)], path);
  } finally {
    api.removeFile(src).catch(() => {});
  }
}
