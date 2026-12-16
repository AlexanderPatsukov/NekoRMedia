// Chromium extensions in the Browser tab: the list, installing, on/off, removing (src-tauri/src/browser/extensions.rs
// and win.rs do the work). WebView2 has no extension toolbar or popup window, so an extension's popup and settings
// pages open as tabs.
import { open } from "@tauri-apps/plugin-dialog";
import { invoke } from "../applog";
import { getLang, t, type I18nKey } from "../i18n";
import { dialog, h, toast } from "../ui";

const tt = (k: string, p?: Record<string, string | number>) => t(k as I18nKey, p);

export interface Ext {
  id: string;
  name: string;
  version: string;
  description: string;
  enabled: boolean;
  /** a data: address, or "" */
  icon: string;
  /** pages inside the extension, or "" */
  popup: string;
  options: string;
  /** manifest version (2 or 3) */
  mv: number;
}

let list: Ext[] = [];
let loaded = false;
let error = "";
const watchers = new Set<() => void>();
const changed = () => watchers.forEach((f) => f());

export const exts = () => list;
export const extsLoaded = () => loaded;
export const extsError = () => error;
export function onExts(f: () => void) {
  watchers.add(f);
  return () => watchers.delete(f);
}
/** an extension's page as an address */
export const extPage = (e: Ext, page: string) => `chrome-extension://${e.id}/${page}`;

export async function loadExts() {
  try {
    list = await invoke<Ext[]>("browser_ext_list", { lang: getLang() });
    error = "";
  } catch (e) {
    error = String(e);
  }
  loaded = true;
  changed();
}

async function install(kind: "dir" | "crx" | "store", value: string) {
  try {
    const e = await invoke<Ext>("browser_ext_install", { kind, value, lang: getLang() });
    toast(tt("br.ext.added", { name: e.name }), "info");
  } catch (e) {
    toast(tt("br.ext.addFailed", { e: String(e) }), "error");
  }
  await loadExts();
}

export async function addFromFolder() {
  const dir = await open({ directory: true, title: tt("br.ext.pickDir") });
  if (typeof dir === "string") await install("dir", dir);
}
export async function addFromCrx() {
  const file = await open({ filters: [{ name: "Chrome extension", extensions: ["crx", "zip"] }], title: tt("br.ext.pickCrx") });
  if (typeof file === "string") await install("crx", file);
}
export function addFromStore() {
  const inp = h("input", { class: "inp grow", placeholder: "https://chromewebstore.google.com/detail/…", spellcheck: false }) as HTMLInputElement;
  const go = () => {
    const v = inp.value.trim();
    if (!v) return;
    d.close();
    void install("store", v);
  };
  inp.addEventListener("keydown", (e) => {
    if (e.key === "Enter") go();
  });
  const d = dialog(tt("br.ext.fromStore"), h("div", { class: "brp-extdlg" }, h("p", {}, tt("br.ext.storeHint")), inp), [
    h("button", { class: "btn", onclick: () => d.close() }, tt("br.cancel")),
    h("button", { class: "btn primary", onclick: go }, tt("br.ext.install")),
  ]);
  requestAnimationFrame(() => inp.focus());
}

export async function setExtEnabled(e: Ext, on: boolean) {
  try {
    await invoke("browser_ext_enable", { id: e.id, on });
  } catch (err) {
    toast(String(err), "error");
  }
  await loadExts();
}

export function removeExt(e: Ext) {
  const d = dialog(tt("br.ext.removeQ"), h("p", {}, tt("br.ext.removeD", { name: e.name })), [
    h("button", { class: "btn", onclick: () => d.close() }, tt("br.cancel")),
    h(
      "button",
      {
        class: "btn primary",
        onclick: async () => {
          d.close();
          try {
            await invoke("browser_ext_remove", { id: e.id });
          } catch (err) {
            toast(String(err), "error");
          }
          await loadExts();
        },
      },
      tt("br.ext.remove"),
    ),
  ]);
}
