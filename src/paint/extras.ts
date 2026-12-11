// Layer features the editor reaches through menus: fill layers (Layer → New Fill Layer), vector masks, layer comps
// (Window → Layer Comps), and importing Photoshop presets (.abr, .asl, .pat, .grd).
import { open } from "@tauri-apps/plugin-dialog";
import { t } from "../i18n";
import { dialog, h, iconButton, select, toast, type MenuItem } from "../ui";
import { fileUrl } from "../backend";
import { uid } from "../model";
import { renderFill, type FillContent, type FillStyle, type Layer, type LayerComp, type PaintDoc } from "./doc";
import { fxPatterns } from "./layerfx";
import { grad2, gradEditor, addUserGrads } from "./gradient";
import { addUserStyles } from "./styledlg";
import { readAsl, readGrd, readPat } from "./presets";
import { cloneSubs, type SubPath } from "./paths";
import { dragByHeader } from "./styledlg";

export interface Host {
  doc: () => PaintDoc | null;
  changed: () => void;
  /** the selected path (or the work path) */
  path: () => SubPath[] | null;
  colors: () => [string, string];
  /** adds a pattern to the library (and fxPatterns) */
  addPattern: (id: string, name: string, c: HTMLCanvasElement) => void;
  /** .abr brushes, through the brush panel's importer */
  importAbr: (bytes: Uint8Array, name: string) => number;
  /** the selection as a grey mask (null without one) */
  selMask: () => HTMLCanvasElement | null;
}

// ------------------------------------------------------------ fill layers

const FILL_STYLES: [FillStyle, string][] = [["linear", "pt.grad.linear"], ["radial", "pt.grad.radial"], ["angle", "pt.grad.angle"], ["reflected", "pt.grad.reflected"], ["diamond", "pt.grad.diamond"]];

export function fillLayerMenu(host: Host): MenuItem[] {
  const d = host.doc();
  return [
    { label: t("pt.fill.solid"), disabled: !d, run: () => newFillLayer(host, "color") },
    { label: t("pt.fill.gradient"), disabled: !d, run: () => newFillLayer(host, "gradient") },
    { label: t("pt.fill.patternLayer"), disabled: !d || !fxPatterns.size, run: () => newFillLayer(host, "pattern") },
  ];
}

function newFillLayer(host: Host, type: FillContent["type"]) {
  const d = host.doc();
  if (!d) return;
  const [c1, c2] = host.colors();
  const fc: FillContent =
    type === "color" ? { type, color: c1 } : type === "gradient" ? { type, grad: grad2(c1, c2), style: "linear", angle: 90, scale: 100, reverse: false } : { type, pattern: [...fxPatterns.keys()][0], scale: 100 };
  const name = t(type === "color" ? "pt.fill.solidName" : type === "gradient" ? "pt.fill.gradientName" : "pt.fill.patternName");
  const l: Layer = { ...d.makeLayer(name, renderFill(fc, d.w, d.h)), kind: "fill", fillc: fc };
  const m = host.selMask();
  if (m) l.mask = m;
  d.addLayer(l);
  host.changed();
  editFillLayer(host, l.id, true);
}

/** The settings of a fill layer (live). */
export function editFillLayer(host: Host, id: string, isNew = false) {
  const d = host.doc();
  const l0 = d?.layer(id);
  if (!d || !l0?.fillc) return;
  const orig = l0.fillc;
  const fc: FillContent = JSON.parse(JSON.stringify(orig));
  let raf = 0;
  const apply = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      d.setProps(id, { fillc: fc, canvas: renderFill(fc, d.w, d.h) }, false);
      host.changed();
    });
  };
  const body = h("div", { class: "pt-filldlg" });
  const num = (label: string, v: number, min: number, max: number, set: (v: number) => void) => {
    const i = h("input", { type: "number", class: "inp sm", min, max, value: v }) as HTMLInputElement;
    i.addEventListener("input", () => {
      set(Math.min(max, Math.max(min, +i.value || 0)));
      apply();
    });
    i.addEventListener("keydown", (e) => e.stopPropagation());
    return h("label", { class: "field" }, h("span", { class: "flabel" }, label), i);
  };
  if (fc.type === "color") {
    const f = fc;
    const c = h("input", { type: "color", value: f.color }) as HTMLInputElement;
    c.addEventListener("input", () => {
      f.color = c.value;
      apply();
    });
    body.append(h("label", { class: "field" }, h("span", { class: "flabel" }, t("ls.color")), c));
  } else if (fc.type === "gradient") {
    const f = fc;
    body.append(
      gradEditor(f.grad, (g) => {
        f.grad = g;
        apply();
      }),
      h("label", { class: "field" }, h("span", { class: "flabel" }, t("pt.grad.style")), select(FILL_STYLES.map(([v, k]) => [v, t(k as never)]), f.style, (v) => ((f.style = v as FillStyle), apply()))),
      num(t("ls.angle"), f.angle, -180, 180, (v) => (f.angle = v)),
      num(t("ls.scale"), f.scale, 10, 1000, (v) => (f.scale = v)),
    );
    const rev = h("input", { type: "checkbox", class: "chk", checked: f.reverse }) as HTMLInputElement;
    rev.addEventListener("change", () => ((f.reverse = rev.checked), apply()));
    body.append(h("label", { class: "pt-opt" }, rev, h("span", {}, t("ls.reverse"))));
  } else {
    const f = fc;
    const grid = h("div", { class: "pt-patgrid" });
    for (const [pid, c] of fxPatterns) {
      const b = h("button", { class: `pt-patbtn${pid === f.pattern ? " on" : ""}`, title: pid }) as HTMLButtonElement;
      b.style.backgroundImage = `url(${c.toDataURL()})`;
      b.onclick = () => {
        f.pattern = pid;
        grid.querySelectorAll(".pt-patbtn").forEach((x) => x.classList.toggle("on", x === b));
        apply();
      };
      grid.append(b);
    }
    body.append(grid, num(t("ls.scale"), f.scale, 1, 1000, (v) => (f.scale = v)));
  }
  let ok = false;
  const dl = dialog(t("pt.fill.edit"), body, [
    h("button", { class: "btn", onclick: () => dl.close() }, t("dlg.cancel")),
    h(
      "button",
      {
        class: "btn primary",
        onclick: () => {
          ok = true;
          cancelAnimationFrame(raf);
          // one undo step: back to the start, then the result
          d.setProps(id, { fillc: orig, canvas: renderFill(orig, d.w, d.h) }, false);
          d.setProps(id, { fillc: fc, canvas: renderFill(fc, d.w, d.h) }, true, t("pt.fill.edit"));
          dl.close();
        },
      },
      t("dlg.ok"),
    ),
  ], () => {
    cancelAnimationFrame(raf);
    if (!ok) {
      if (isNew) d.removeLayer(id, false);
      else d.setProps(id, { fillc: orig, canvas: renderFill(orig, d.w, d.h) }, false);
    }
    host.changed();
  });
  dragByHeader(dl.el);
}

// ------------------------------------------------------------ vector masks

export function vectorMaskMenu(host: Host): MenuItem[] {
  const d = host.doc();
  const l = d?.layer();
  const has = !!l?.vmask;
  const set = (patch: Partial<Layer>, label: string) => {
    d!.setProps(l!.id, patch, true, label);
    host.changed();
  };
  return [
    { label: t("pt.vmask.revealAll"), disabled: !l || has, run: () => set({ vmask: { subs: [], invert: false } }, t("pt.vmask.add")) },
    { label: t("pt.vmask.hideAll"), disabled: !l || has, run: () => set({ vmask: { subs: [], invert: true } }, t("pt.vmask.add")) },
    { label: t("pt.vmask.fromPath"), disabled: !l || !host.path()?.length, run: () => set({ vmask: { subs: cloneSubs(host.path()!) } }, t("pt.vmask.add")) },
    { sep: true },
    { label: t(l?.vmask?.off ? "pt.mask.enable" : "pt.mask.disable"), disabled: !has, run: () => set({ vmask: { ...l!.vmask!, off: !l!.vmask!.off } }, t("pt.vmask.toggle")) },
    { label: t("pt.vmask.invert"), disabled: !has, run: () => set({ vmask: { ...l!.vmask!, invert: !l!.vmask!.invert } }, t("pt.vmask.invert")) },
    { label: t("pt.vmask.toPath"), disabled: !has || !l!.vmask!.subs.length, run: () => {
      d!.paths = [...d!.paths, { id: uid("path"), name: `${l!.name} ${t("pt.vmask.name")}`, subs: cloneSubs(l!.vmask!.subs) }];
      host.changed();
    } },
    { label: t("pt.mask.delete"), disabled: !has, run: () => set({ vmask: undefined }, t("pt.vmask.delete")) },
  ];
}

// ------------------------------------------------------------ layer comps

let compsEl: HTMLElement | null = null;
export const compsOpen = () => !!compsEl;
export function toggleLayerComps(host: Host) {
  if (compsEl) {
    compsEl.remove();
    compsEl = null;
    return;
  }
  const el = h("div", { class: "pt-float pt-comps" });
  compsEl = el;
  const render = () => {
    const d = host.doc();
    el.replaceChildren(
      h("header", { class: "pt-panel-h" }, t("pt.comps"), h("span", { style: "flex:1" }), iconButton("x", t("dlg.close"), () => toggleLayerComps(host))),
    );
    if (!d) {
      el.append(h("p", { class: "pt-hint" }, t("pt.noDoc")));
      return;
    }
    const list = h("div", { class: "pt-complist" });
    for (const c of d.comps) {
      const row = h(
        "div",
        { class: "pt-comprow" },
        h("button", { class: "btn btn-sm", title: t("pt.comps.apply"), onclick: () => (d.applyComp(c.id), host.changed(), render()) }, "▶"),
        h("span", { class: "pt-compname", ondblclick: () => rename(c) }, c.name),
        h("span", { class: "pt-hint" }, [c.vis ? "V" : "", c.pos ? "P" : "", c.app ? "A" : ""].join("")),
        iconButton("rotateCw", t("pt.comps.update"), () => {
          const n = d.compOf(c.name, c.vis, c.pos, c.app, c.id);
          d.comps = d.comps.map((x) => (x.id === c.id ? n : x));
          d.touch();
          toast(t("pt.comps.updated", { name: c.name }));
        }),
        iconButton("trash", t("pt.comps.delete"), () => {
          d.comps = d.comps.filter((x) => x.id !== c.id);
          d.touch();
          render();
        }),
      );
      list.append(row);
    }
    const rename = (c: LayerComp) => {
      const n = prompt(t("pt.comps.name"), c.name);
      if (n) {
        c.name = n;
        d.touch();
        render();
      }
    };
    el.append(
      list,
      h("div", { class: "pt-pop-btns" }, h("button", { class: "btn btn-sm", onclick: () => newComp(host, render) }, t("pt.comps.new"))),
    );
  };
  render();
  document.body.append(el);
  (el as HTMLElement & { refresh?: () => void }).refresh = render;
}
/** Redraws the comps panel (the document changed). */
export function refreshLayerComps() {
  (compsEl as (HTMLElement & { refresh?: () => void }) | null)?.refresh?.();
}
function newComp(host: Host, done: () => void) {
  const d = host.doc();
  if (!d) return;
  const name = h("input", { class: "inp", value: t("pt.comps.n", { n: d.comps.length + 1 }) }) as HTMLInputElement;
  name.addEventListener("keydown", (e) => e.stopPropagation());
  const chk = (label: string, on: boolean) => {
    const c = h("input", { type: "checkbox", class: "chk", checked: on }) as HTMLInputElement;
    return [c, h("label", { class: "pt-opt" }, c, h("span", {}, label))] as const;
  };
  const [vis, visL] = chk(t("pt.comps.vis"), true);
  const [pos, posL] = chk(t("pt.comps.pos"), true);
  const [app, appL] = chk(t("pt.comps.app"), true);
  const dl = dialog(t("pt.comps.new"), h("div", { class: "pt-filldlg" }, h("label", { class: "field" }, h("span", { class: "flabel" }, t("pt.comps.name")), name), visL, posL, appL), [
    h("button", { class: "btn", onclick: () => dl.close() }, t("dlg.cancel")),
    h(
      "button",
      {
        class: "btn primary",
        onclick: () => {
          d.comps = [...d.comps, d.compOf(name.value || "Comp", vis.checked, pos.checked, app.checked)];
          d.touch();
          dl.close();
          done();
        },
      },
      t("dlg.ok"),
    ),
  ]);
  setTimeout(() => name.select());
}

// ------------------------------------------------------------ presets

/** Edit → Presets → Import: brushes, layer styles, patterns and gradients from Photoshop's preset files. */
export async function importPresets(host: Host) {
  const r = await open({ multiple: true, filters: [{ name: t("pt.presets"), extensions: ["abr", "asl", "pat", "grd"] }] });
  const files = !r ? [] : Array.isArray(r) ? r : [r];
  const got = { brushes: 0, styles: 0, patterns: 0, gradients: 0 };
  for (const f of files) {
    try {
      const bytes = new Uint8Array(await (await fetch(fileUrl(f))).arrayBuffer());
      const base = f.split(/[\\/]/).pop()!.replace(/\.[^.]+$/, "");
      const ext = f.split(".").pop()!.toLowerCase();
      if (ext === "abr") got.brushes += host.importAbr(bytes, base);
      else if (ext === "pat")
        for (const p of readPat(bytes, base)) {
          host.addPattern(p.id, p.name, p.canvas);
          got.patterns++;
        }
      else if (ext === "asl") {
        const a = readAsl(bytes);
        for (const p of a.patterns) host.addPattern(p.id, p.name, p.canvas);
        got.patterns += a.patterns.length;
        got.styles += addUserStyles(a.styles);
      } else if (ext === "grd") got.gradients += addUserGrads(readGrd(bytes));
    } catch (e) {
      toast(`${f}: ${String(e)}`, "error");
    }
  }
  if (files.length) toast(t("pt.presetsImported", got), "info");
}
