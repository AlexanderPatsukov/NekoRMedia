// Gradients with any number of colour and opacity stops (Photoshop's Gradient Editor), shared by the gradient tool,
// gradient overlays and the gradient map.
import { t } from "../i18n";
import { h } from "../ui";
import { openColorPicker } from "../colorpicker";
import { rgbOf } from "./brush";

export interface ColorStop {
  /** 0..1 */
  p: number;
  c: string;
}
export interface AlphaStop {
  p: number;
  /** 0..1 */
  a: number;
}
export interface Grad {
  stops: ColorStop[];
  alpha: AlphaStop[];
}

export const grad2 = (a: string, b: string, transparentEnd = false): Grad => ({
  stops: [
    { p: 0, c: a },
    { p: 1, c: transparentEnd ? a : b },
  ],
  alpha: [
    { p: 0, a: 1 },
    { p: 1, a: transparentEnd ? 0 : 1 },
  ],
});

export const GRAD_PRESETS: Grad[] = [
  grad2("#000000", "#ffffff"),
  grad2("#ffffff", "#000000"),
  { stops: [{ p: 0, c: "#ff0000" }, { p: 0.17, c: "#ffff00" }, { p: 0.33, c: "#00ff00" }, { p: 0.5, c: "#00ffff" }, { p: 0.67, c: "#0000ff" }, { p: 0.83, c: "#ff00ff" }, { p: 1, c: "#ff0000" }], alpha: [{ p: 0, a: 1 }, { p: 1, a: 1 }] },
  { stops: [{ p: 0, c: "#290a59" }, { p: 1, c: "#ff7c00" }], alpha: [{ p: 0, a: 1 }, { p: 1, a: 1 }] },
  { stops: [{ p: 0, c: "#0a1f5c" }, { p: 0.5, c: "#d9a440" }, { p: 1, c: "#fff6d9" }], alpha: [{ p: 0, a: 1 }, { p: 1, a: 1 }] },
  { stops: [{ p: 0, c: "#ff2d55" }, { p: 1, c: "#5e5ce6" }], alpha: [{ p: 0, a: 1 }, { p: 1, a: 1 }] },
  { stops: [{ p: 0, c: "#8a6e2f" }, { p: 0.3, c: "#f3e2a0" }, { p: 0.55, c: "#a07c32" }, { p: 0.8, c: "#f7eab8" }, { p: 1, c: "#7a5c22" }], alpha: [{ p: 0, a: 1 }, { p: 1, a: 1 }] },
  { stops: [{ p: 0, c: "#c0c0c0" }, { p: 0.5, c: "#ffffff" }, { p: 1, c: "#808080" }], alpha: [{ p: 0, a: 1 }, { p: 1, a: 1 }] },
];

const lerp = (a: number, b: number, k: number) => a + (b - a) * k;
function sortG(g: Grad): Grad {
  return { stops: [...g.stops].sort((a, b) => a.p - b.p), alpha: [...g.alpha].sort((a, b) => a.p - b.p) };
}
function colorAt(stops: ColorStop[], p: number): [number, number, number] {
  if (!stops.length) return [0, 0, 0];
  if (p <= stops[0].p) return rgbOf(stops[0].c);
  for (let i = 1; i < stops.length; i++) {
    if (p <= stops[i].p) {
      const a = stops[i - 1],
        b = stops[i];
      const k = b.p > a.p ? (p - a.p) / (b.p - a.p) : 0;
      const ca = rgbOf(a.c),
        cb = rgbOf(b.c);
      return [lerp(ca[0], cb[0], k), lerp(ca[1], cb[1], k), lerp(ca[2], cb[2], k)];
    }
  }
  return rgbOf(stops[stops.length - 1].c);
}
function alphaAt(stops: AlphaStop[], p: number): number {
  if (!stops.length) return 1;
  if (p <= stops[0].p) return stops[0].a;
  for (let i = 1; i < stops.length; i++) {
    if (p <= stops[i].p) {
      const a = stops[i - 1],
        b = stops[i];
      return lerp(a.a, b.a, b.p > a.p ? (p - a.p) / (b.p - a.p) : 0);
    }
  }
  return stops[stops.length - 1].a;
}

/** 256 RGBA entries (0..255) along the gradient. */
/** Gradients imported from .grd files, kept between sessions. */
export const userGrads: { name: string; grad: Grad }[] = (() => {
  try {
    return JSON.parse(localStorage.getItem("nv.paint.gradients") ?? "[]");
  } catch {
    return [];
  }
})();
export function addUserGrads(list: { name: string; grad: Grad }[]): number {
  userGrads.push(...list);
  try {
    localStorage.setItem("nv.paint.gradients", JSON.stringify(userGrads));
  } catch {}
  return list.length;
}

export function gradLut(g0: Grad, reverse = false): Uint8ClampedArray {
  const g = sortG(g0);
  const out = new Uint8ClampedArray(256 * 4);
  for (let i = 0; i < 256; i++) {
    const p = reverse ? 1 - i / 255 : i / 255;
    const c = colorAt(g.stops, p);
    out[i * 4] = c[0];
    out[i * 4 + 1] = c[1];
    out[i * 4 + 2] = c[2];
    out[i * 4 + 3] = alphaAt(g.alpha, p) * 255;
  }
  return out;
}

/** Adds the gradient's stops to a canvas gradient (every colour and opacity stop becomes a stop). */
export function addStops(cg: CanvasGradient, g0: Grad, reverse = false) {
  const g = sortG(g0);
  const ps = [...new Set([0, 1, ...g.stops.map((s) => s.p), ...g.alpha.map((s) => s.p)])].sort((a, b) => a - b);
  // a few extra points between stops keep the colour and opacity ramps independent
  const all: number[] = [];
  for (let i = 0; i < ps.length; i++) {
    all.push(ps[i]);
    if (i < ps.length - 1) for (let k = 1; k < 4; k++) all.push(ps[i] + ((ps[i + 1] - ps[i]) * k) / 4);
  }
  for (const p of all) {
    const c = colorAt(g.stops, p);
    const a = alphaAt(g.alpha, p);
    cg.addColorStop(reverse ? 1 - p : p, `rgba(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])},${a})`);
  }
}

export function gradCss(g: Grad): string {
  const lut = gradLut(g);
  const parts: string[] = [];
  for (let i = 0; i <= 16; i++) {
    const k = Math.round((i / 16) * 255) * 4;
    parts.push(`rgba(${lut[k]},${lut[k + 1]},${lut[k + 2]},${lut[k + 3] / 255}) ${(i / 16) * 100}%`);
  }
  return `linear-gradient(90deg, ${parts.join(", ")}), repeating-conic-gradient(#bbb 0 25%, #eee 0 50%) 0 0 / 10px 10px`;
}

// ------------------------------------------------------------ the editor (a strip with draggable stops)

/**
 * A gradient editor: presets, the ramp, opacity stops above it and colour stops below. Click under the ramp adds a
 * colour stop, above it an opacity stop; drag moves, drag away removes; double-click a colour stop picks its colour.
 */
export function gradEditor(g0: Grad, onInput: (g: Grad) => void): HTMLElement {
  let g: Grad = JSON.parse(JSON.stringify(g0));
  let sel: { kind: "c" | "a"; i: number } | null = { kind: "c", i: 0 };
  const ramp = h("div", { class: "pt-gramp" });
  const top = h("div", { class: "pt-gstops top" });
  const bot = h("div", { class: "pt-gstops" });
  const posIn = h("input", { class: "inp sm", type: "number", min: 0, max: 100, step: 1 }) as HTMLInputElement;
  const opIn = h("input", { class: "inp sm", type: "number", min: 0, max: 100, step: 1 }) as HTMLInputElement;
  const colBtn = h("button", { class: "pt-tswatch", title: t("ls.color") });
  const presets = h(
    "div",
    { class: "pt-gpresets" },
    ...[...GRAD_PRESETS.map((grad) => ({ name: "", grad })), ...userGrads].map(({ name, grad: p }) =>
      h("button", {
        class: "pt-gpreset",
        title: name,
        style: `background:${gradCss(p)}`,
        onclick: () => {
          g = JSON.parse(JSON.stringify(p));
          sel = { kind: "c", i: 0 };
          redraw(true);
        },
      }),
    ),
  );
  const strip = h("div", { class: "pt-gstrip" }, top, ramp, bot);
  const emit = () => onInput(JSON.parse(JSON.stringify(g)));
  function stopEl(kind: "c" | "a", i: number) {
    const s = kind === "c" ? g.stops[i] : g.alpha[i];
    const el = h("div", {
      class: `pt-gstop ${kind}${sel?.kind === kind && sel.i === i ? " on" : ""}`,
      style: `left:${s.p * 100}%;${kind === "c" ? `--c:${(s as ColorStop).c}` : `--c:rgba(0,0,0,${(s as AlphaStop).a})`}`,
    });
    el.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      e.preventDefault();
      sel = { kind, i };
      redraw(false);
      const r = strip.getBoundingClientRect();
      const list = (kind === "c" ? g.stops : g.alpha) as (ColorStop | AlphaStop)[];
      const item = list[i];
      let removed = false;
      const move = (ev: PointerEvent) => {
        item.p = Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width));
        const away = Math.abs(ev.clientY - (r.top + r.height / 2)) > 60 && list.length > 2;
        if (away !== removed) {
          removed = away;
          el.style.opacity = away ? "0.3" : "1";
        }
        el.style.left = `${item.p * 100}%`;
        posIn.value = String(Math.round(item.p * 100));
        ramp.style.background = gradCss(g);
        emit();
      };
      const up = () => {
        removeEventListener("pointermove", move);
        removeEventListener("pointerup", up);
        if (removed) {
          list.splice(list.indexOf(item), 1);
          sel = null;
        } else sel = { kind, i: list.indexOf(item) };
        redraw(true);
      };
      addEventListener("pointermove", move);
      addEventListener("pointerup", up);
    });
    if (kind === "c") el.addEventListener("dblclick", () => pickColor());
    return el;
  }
  function pickColor() {
    if (sel?.kind !== "c") return;
    const s = g.stops[sel.i];
    openColorPicker({
      value: s.c,
      title: t("ls.color"),
      anchor: colBtn,
      onInput: (c) => {
        s.c = c;
        redraw(true);
      },
      onDone: (c) => {
        s.c = c;
        redraw(true);
      },
      onCancel: () => {},
    });
  }
  function add(kind: "c" | "a", e: MouseEvent) {
    const r = strip.getBoundingClientRect();
    const p = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    const lut = gradLut(g);
    const k = Math.round(p * 255) * 4;
    if (kind === "c") {
      g.stops.push({ p, c: `#${[lut[k], lut[k + 1], lut[k + 2]].map((v) => v.toString(16).padStart(2, "0")).join("")}` });
      sel = { kind, i: g.stops.length - 1 };
    } else {
      g.alpha.push({ p, a: lut[k + 3] / 255 });
      sel = { kind, i: g.alpha.length - 1 };
    }
    redraw(true);
  }
  top.addEventListener("pointerdown", (e) => add("a", e));
  bot.addEventListener("pointerdown", (e) => add("c", e));
  colBtn.addEventListener("click", pickColor);
  posIn.addEventListener("input", () => {
    if (!sel) return;
    const s = sel.kind === "c" ? g.stops[sel.i] : g.alpha[sel.i];
    s.p = Math.min(1, Math.max(0, +posIn.value / 100));
    redraw(true);
  });
  opIn.addEventListener("input", () => {
    if (sel?.kind !== "a") return;
    g.alpha[sel.i].a = Math.min(1, Math.max(0, +opIn.value / 100));
    redraw(true);
  });
  function redraw(changed: boolean) {
    ramp.style.background = gradCss(g);
    top.replaceChildren(...g.alpha.map((_, i) => stopEl("a", i)));
    bot.replaceChildren(...g.stops.map((_, i) => stopEl("c", i)));
    const s = sel ? (sel.kind === "c" ? g.stops[sel.i] : g.alpha[sel.i]) : null;
    posIn.disabled = !s;
    posIn.value = s ? String(Math.round(s.p * 100)) : "";
    opIn.disabled = sel?.kind !== "a";
    opIn.value = sel?.kind === "a" ? String(Math.round(g.alpha[sel.i].a * 100)) : "";
    colBtn.style.background = sel?.kind === "c" ? g.stops[sel.i].c : "transparent";
    (colBtn as HTMLButtonElement).disabled = sel?.kind !== "c";
    if (changed) emit();
  }
  redraw(false);
  return h(
    "div",
    { class: "pt-gedit" },
    presets,
    strip,
    h(
      "div",
      { class: "pt-grow" },
      h("label", { class: "pt-opt" }, h("span", {}, t("ls.opacity")), opIn, h("span", { class: "pt-hint" }, "%")),
      h("label", { class: "pt-opt" }, h("span", {}, t("ls.color")), colBtn),
      h("label", { class: "pt-opt" }, h("span", {}, t("ls.position")), posIn, h("span", { class: "pt-hint" }, "%")),
    ),
    h("p", { class: "pt-hint" }, t("gr.hint")),
  );
}
