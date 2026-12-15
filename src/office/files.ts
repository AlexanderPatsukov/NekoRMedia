// Opening, saving and printing for the office programs: the system dialogs in the app, a file picker and a
// download in a plain browser.
import { open, save } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { api, fileUrl, isTauri } from "../backend";
import { dialog, h } from "../ui";
import { tt } from "./l10n";

export interface Opened {
  name: string;
  path: string | null;
  bytes: Uint8Array;
}

export async function readPath(path: string): Promise<Opened> {
  const res = await fetch(fileUrl(path));
  if (!res.ok) throw new Error(res.statusText);
  return { name: path.split(/[\\/]/).pop() ?? path, path, bytes: new Uint8Array(await res.arrayBuffer()) };
}

export async function pickFile(filterName: string, exts: string[]): Promise<Opened | null> {
  if (isTauri()) {
    const p = await open({ multiple: false, filters: [{ name: filterName, extensions: exts }] });
    if (!p || Array.isArray(p)) return null;
    return readPath(p);
  }
  return new Promise((resolve) => {
    const inp = h("input", { type: "file", accept: exts.map((e) => "." + e).join(",") }) as HTMLInputElement;
    inp.onchange = async () => {
      const f = inp.files?.[0];
      resolve(f ? { name: f.name, path: null, bytes: new Uint8Array(await f.arrayBuffer()) } : null);
    };
    inp.click();
  });
}

/** where it went (the app), or "" for a browser download; null when the user cancelled */
export async function saveBytes(bytes: Uint8Array, name: string, filters: { name: string; ext: string }[], path?: string | null): Promise<string | null> {
  if (isTauri()) {
    const p = path ?? (await save({ defaultPath: name, filters: filters.map((f) => ({ name: f.name, extensions: [f.ext] })) }));
    if (!p) return null;
    await api.writeBinary(p, bytes);
    return p;
  }
  const url = URL.createObjectURL(new Blob([bytes as BlobPart]));
  const a = h("a", { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return "";
}

export const extOf = (name: string) => (/\.([^.\\/]+)$/.exec(name)?.[1] ?? "").toLowerCase();
export const baseName = (name: string) => name.replace(/\.[^.\\/]+$/, "");

/** The printout saved as a PDF file (the app: WebView2 prints it; a browser: its print dialog, where "Save as PDF"
 *  is one of the printers). `w`, `h`: the paper in points. Where it went, "" for the browser, null if cancelled. */
export async function savePdf(html: string, name: string, w: number, h: number, path?: string): Promise<string | null> {
  if (!isTauri()) {
    printHtml(html);
    return "";
  }
  const p = path ?? (await save({ defaultPath: name, filters: [{ name: "PDF", extensions: ["pdf"] }] }));
  if (!p) return null;
  await invoke("save_pdf", { html, path: p, width: w / 72, height: h / 72 });
  return p;
}

/** A page printed (or saved as PDF from the print dialog): the HTML in a frame of its own. */
export function printHtml(html: string) {
  const frame = h("iframe", { style: "position:fixed;right:0;bottom:0;width:0;height:0;border:0" }) as HTMLIFrameElement;
  document.body.append(frame);
  const d = frame.contentDocument!;
  d.open();
  d.write(html);
  d.close();
  const go = () => {
    frame.contentWindow!.focus();
    frame.contentWindow!.print();
    setTimeout(() => frame.remove(), 1000);
  };
  // pictures and fonts first
  const imgs = [...d.images].filter((i) => !i.complete);
  if (!imgs.length) setTimeout(go, 50);
  else {
    let n = imgs.length;
    for (const i of imgs) i.onload = i.onerror = () => --n === 0 && go();
  }
}

/** "Save changes to …?": save, don't save, or stay */
export function askSave(name: string): Promise<"save" | "discard" | "cancel"> {
  return new Promise((resolve) => {
    let done = false;
    const fin = (v: "save" | "discard" | "cancel") => {
      if (done) return;
      done = true;
      d.close();
      resolve(v);
    };
    const d = dialog(tt("of.unsavedTitle"), h("div", { class: "form" }, h("p", {}, tt("of.unsaved", { name }))), [
      h("button", { class: "btn", onclick: () => fin("cancel") }, tt("of.cancel")),
      h("button", { class: "btn", onclick: () => fin("discard") }, tt("of.dontSave")),
      h("button", { class: "btn primary", onclick: () => fin("save") }, tt("of.save")),
    ], () => fin("cancel"));
  });
}
