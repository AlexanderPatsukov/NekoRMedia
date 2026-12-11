// Scripting and plug-ins: JavaScript run against Paint through the `nv` object (documents, layers, pixels with
// undo, any menu command), from File → Scripts (a file, or the console), and plug-ins: scripts loaded at start
// that add filters (Filter → Plug-ins) and commands (File → Scripts).
//
//   nv.doc / nv.docs / nv.newDocument(w, h, name)
//   nv.layer()                      the active layer
//   nv.pixels(layer?)               its pixels (ImageData)
//   nv.putPixels(img, layer?, label?)   back into the layer, one undo step
//   nv.addLayer(name, canvasOrImageData)
//   nv.menu("Filter", "Blur", "Gaussian Blur…")   any menu command, by its labels
//   nv.commands()                   every menu command's labels
//   nv.canvas(w, h) / nv.toast(text) / nv.log(...values) / nv.sleep(ms)
//   nv.filter(name, (img, doc) => void | ImageData)    a filter in Filter → Plug-ins
//   nv.command(name, () => …)       a command in File → Scripts
import { open } from "@tauri-apps/plugin-dialog";
import { fileUrl } from "../backend";
import { t } from "../i18n";
import { dialog, h, toast, type MenuItem } from "../ui";
import { PaintDoc, canvas, ctx2d, type Layer } from "./doc";

export interface ScriptHost {
  doc: () => PaintDoc | null;
  docs: () => PaintDoc[];
  addDoc: (d: PaintDoc) => void;
  changed: () => void;
  /** runs the menu item at that label path; false when there is none (or it is greyed out) */
  menu: (path: string[]) => boolean;
  commands: () => string[][];
  /** the layer's pixels replaced, as one undo step */
  commit: (d: PaintDoc, layerId: string, c: HTMLCanvasElement, label: string) => void;
}

interface Registered {
  name: string;
  plugin: string;
  run: () => unknown;
}
const filters: Registered[] = [];
const scripts: Registered[] = [];

function api(host: ScriptHost, plugin: string, log: (s: string) => void) {
  const layerOf = (l?: Layer | string) => {
    const d = host.doc();
    if (!d) throw new Error(t("pt.noDoc"));
    const id = typeof l === "string" ? l : l?.id ?? d.active;
    const ly = d.layer(id ?? undefined);
    if (!ly) throw new Error("no such layer");
    return { d, ly };
  };
  const nv = {
    get doc() {
      return host.doc();
    },
    get docs() {
      return host.docs();
    },
    newDocument(w: number, hh: number, name = "Untitled") {
      const d = new PaintDoc(name, Math.round(w), Math.round(hh), "#ffffff");
      host.addDoc(d);
      return d;
    },
    layer: () => host.doc()?.layer() ?? null,
    pixels(l?: Layer | string) {
      const { ly } = layerOf(l);
      return ctx2d(ly.canvas).getImageData(0, 0, ly.canvas.width, ly.canvas.height);
    },
    putPixels(img: ImageData, l?: Layer | string, label = t("sc.script")) {
      const { d, ly } = layerOf(l);
      const c = canvas(ly.canvas.width, ly.canvas.height);
      ctx2d(c).putImageData(img, 0, 0);
      host.commit(d, ly.id, c, label);
    },
    addLayer(name: string, src: HTMLCanvasElement | ImageData) {
      const d = host.doc();
      if (!d) throw new Error(t("pt.noDoc"));
      const c = canvas(d.w, d.h);
      if (src instanceof ImageData) ctx2d(c).putImageData(src, 0, 0);
      else ctx2d(c).drawImage(src, 0, 0);
      d.push(name);
      const l = d.makeLayer(name, c);
      d.addLayer(l, false);
      d.touch();
      host.changed();
      return l;
    },
    menu(...path: string[]) {
      if (!host.menu(path)) throw new Error(`menu command not found: ${path.join(" › ")}`);
    },
    commands: () => host.commands(),
    canvas: (w: number, hh: number) => canvas(w, hh),
    toast: (s: string) => toast(String(s)),
    log: (...v: unknown[]) => log(v.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")),
    sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)),
    changed: () => host.changed(),
    filter(name: string, fn: (img: ImageData, d: PaintDoc) => void | ImageData) {
      const run = () => {
        const { d, ly } = layerOf();
        const img = ctx2d(ly.canvas).getImageData(0, 0, ly.canvas.width, ly.canvas.height);
        const r = fn(img, d) ?? img;
        nv.putPixels(r, ly, name);
      };
      const i = filters.findIndex((f) => f.name === name);
      if (i >= 0) filters.splice(i, 1);
      filters.push({ name, plugin, run });
    },
    command(name: string, fn: () => unknown) {
      const i = scripts.findIndex((f) => f.name === name);
      if (i >= 0) scripts.splice(i, 1);
      scripts.push({ name, plugin, run: fn });
    },
  };
  return nv;
}

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...args: string[]) => (...a: unknown[]) => Promise<unknown>;

/** Runs script text; what it logs goes to `log`. Errors are reported, not thrown. */
export async function runScript(host: ScriptHost, code: string, name: string, log: (s: string) => void = (s) => console.log(`[${name}]`, s)): Promise<boolean> {
  try {
    const fn = new AsyncFunction("nv", `"use strict";\n${code}`);
    const r = await fn(api(host, name, log));
    if (r !== undefined) log(String(typeof r === "object" ? JSON.stringify(r) : r));
    host.changed();
    return true;
  } catch (e) {
    log(`✖ ${e instanceof Error ? e.message : String(e)}`);
    toast(t("sc.failed", { name, e: e instanceof Error ? e.message : String(e) }), "error");
    return false;
  }
}

async function readFile(path: string) {
  return (await fetch(fileUrl(path))).text();
}

// ------------------------------------------------------------ plug-ins

const PLUGINS_KEY = "nv.paint.plugins";
const pluginPaths = (): string[] => {
  try {
    return JSON.parse(localStorage.getItem(PLUGINS_KEY) ?? "[]");
  } catch {
    return [];
  }
};
const setPluginPaths = (p: string[]) => {
  try {
    localStorage.setItem(PLUGINS_KEY, JSON.stringify(p));
  } catch {}
};

/** Loads every plug-in (at start, and after the list changes). */
export async function loadPlugins(host: ScriptHost) {
  filters.length = 0;
  scripts.length = 0;
  for (const p of pluginPaths()) {
    try {
      await runScript(host, await readFile(p), p.split(/[\\/]/).pop()!);
    } catch (e) {
      console.warn("plug-in", p, e);
    }
  }
}

function pluginsDialog(host: ScriptHost) {
  const list = h("div", { class: "pt-complist" });
  const render = () => {
    list.replaceChildren(
      ...pluginPaths().map((p) =>
        h(
          "div",
          { class: "pt-comprow" },
          h("span", { class: "pt-compname", title: p }, p.split(/[\\/]/).pop()!),
          h("span", { class: "pt-hint" }, String(filters.filter((f) => f.plugin === p.split(/[\\/]/).pop()).length + scripts.filter((f) => f.plugin === p.split(/[\\/]/).pop()).length)),
          h("button", { class: "btn btn-sm", onclick: () => (setPluginPaths(pluginPaths().filter((x) => x !== p)), loadPlugins(host).then(render)) }, "×"),
        ),
      ),
    );
    if (!pluginPaths().length) list.append(h("p", { class: "pt-hint" }, t("sc.noPlugins")));
  };
  render();
  const dl = dialog(t("sc.plugins"), h("div", { class: "pt-filldlg" }, h("p", { class: "pt-hint" }, t("sc.pluginsHint")), list), [
    h(
      "button",
      {
        class: "btn",
        onclick: async () => {
          const r = await open({ multiple: true, filters: [{ name: "JavaScript", extensions: ["js"] }] });
          const add = !r ? [] : Array.isArray(r) ? r : [r];
          setPluginPaths([...new Set([...pluginPaths(), ...add])]);
          await loadPlugins(host);
          render();
        },
      },
      t("sc.add"),
    ),
    h("button", { class: "btn", onclick: () => loadPlugins(host).then(render) }, t("sc.reload")),
    h("button", { class: "btn primary", onclick: () => dl.close() }, t("dlg.close")),
  ]);
}

// ------------------------------------------------------------ console

let consoleText = `// nv.doc, nv.layer(), nv.pixels(), nv.putPixels(img), nv.menu(...labels), nv.log(...)
const img = nv.pixels();
for (let i = 0; i < img.data.length; i += 4) img.data[i] = 255 - img.data[i];
nv.putPixels(img);
nv.log("done", img.width, img.height);`;

function consoleDialog(host: ScriptHost) {
  const ta = h("textarea", { class: "inp pt-script", spellcheck: false }) as HTMLTextAreaElement;
  ta.value = consoleText;
  ta.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) run();
  });
  const out = h("pre", { class: "pt-script-out" });
  const log = (s: string) => {
    out.textContent += s + "\n";
    out.scrollTop = out.scrollHeight;
  };
  const run = async () => {
    consoleText = ta.value;
    await runScript(host, ta.value, t("sc.console"), log);
  };
  dialog(t("sc.console"), h("div", { class: "pt-filldlg pt-scriptdlg" }, ta, out, h("p", { class: "pt-hint" }, t("sc.consoleHint"))), [
    h("button", { class: "btn", onclick: () => (out.textContent = "") }, t("sc.clear")),
    h("button", { class: "btn primary", onclick: run }, t("sc.run")),
  ]);
  setTimeout(() => ta.focus());
}

// ------------------------------------------------------------ menus

/** File → Scripts. */
export function scriptsMenu(host: ScriptHost): MenuItem[] {
  return [
    {
      label: t("sc.runFile") + "…",
      run: async () => {
        const r = await open({ filters: [{ name: "JavaScript", extensions: ["js"] }] });
        if (!r || Array.isArray(r)) return;
        await runScript(host, await readFile(r), r.split(/[\\/]/).pop()!);
      },
    },
    { label: t("sc.console") + "…", run: () => consoleDialog(host) },
    { label: t("sc.plugins") + "…", run: () => pluginsDialog(host) },
    ...(scripts.length ? [{ sep: true } as MenuItem] : []),
    ...scripts.map((s) => ({ label: s.name, run: () => void Promise.resolve(s.run()).then(host.changed, (e) => toast(String(e), "error")) })),
  ];
}
/** Filter → Plug-ins. */
export function pluginFilterMenu(): MenuItem[] {
  if (!filters.length) return [{ label: t("sc.noFilters"), disabled: true }];
  return filters.map((f) => ({
    label: f.name,
    run: () => {
      try {
        f.run();
      } catch (e) {
        toast(String(e instanceof Error ? e.message : e), "error");
      }
    },
  }));
}
