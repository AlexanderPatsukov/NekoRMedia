// The Graphics tab's right panel: the selected layer's settings (a solid's colour and size, a text's words and look,
// footage and nested compositions' timing, a shape layer's shapes, the masks) and its Effect Controls; with nothing
// selected, the composition's own settings.
import { FX, fxDef, newEffect } from "../fx";
import { fontFamilies } from "../fonts";
import { getLang, t, type I18nKey as Key } from "../i18n";
import { h, icon, iconButton, showMenu, type MenuItem } from "../ui";
import { defLabel, isBusy, keyControls, valueEditor } from "./controls";
import { newMask, newShape, rectPath, type Comp, type Layer, type ShapeType } from "./model";
import { layerBox } from "./viewer";
import { M, changed, comp, compById, edit, onChange, primary } from "./state";

let root: HTMLElement;
let refreshers: (() => void)[] = [];
let families: string[] = [];
let asked = false;
let pending = false;

export function buildProps(): HTMLElement {
  root = h("div", { class: "mo-props" });
  const rebuildOr = () => (isBusy() ? ((pending = true), refreshers.forEach((f) => f())) : render());
  onChange("doc", rebuildOr);
  onChange("sel", rebuildOr);
  onChange("time", () => refreshers.forEach((f) => f()));
  setInterval(() => pending && !isBusy() && render(), 300);
  return root;
}

const sec = (title: string, ...body: (HTMLElement | null)[]) => h("section", { class: "mo-sec" }, h("h4", {}, title), ...body.filter((x): x is HTMLElement => !!x));
const line = (label: string, ...ctl: HTMLElement[]) => h("div", { class: "mo-line" }, h("span", { class: "mo-lbl" }, label), ...ctl);

function num(value: number, step: number, min: number, max: number, set: (v: number) => void, w = 70) {
  const i = h("input", { type: "number", class: "mo-num-in", value: String(+value.toFixed(3)), step: String(step), min: String(min), max: String(max), style: `width:${w}px` }) as HTMLInputElement;
  i.addEventListener("change", () => {
    const v = parseFloat(i.value);
    if (Number.isFinite(v)) set(Math.min(max, Math.max(min, v)));
  });
  i.addEventListener("keydown", (e) => e.stopPropagation());
  return i;
}

function render() {
  pending = false;
  refreshers = [];
  const c = comp();
  root.replaceChildren();
  if (!c) return;
  const l = primary();
  if (!l) return root.append(compSettings(c));
  root.append(h("div", { class: "mo-ptitle" }, icon("layers", 13), h("span", {}, l.name)));
  const kind = kindSettings(c, l);
  if (kind) root.append(kind);
  root.append(masksSection(c, l), effectsSection(c, l));
}

function compSettings(c: Comp): HTMLElement {
  const name = h("input", { class: "mo-text", value: c.name, onchange: (e: Event) => edit(() => (c.name = (e.target as HTMLInputElement).value.trim() || c.name)) });
  name.addEventListener("keydown", (e) => e.stopPropagation());
  const bg = h("input", { type: "color", value: c.bg, onchange: (e: Event) => edit(() => (c.bg = (e.target as HTMLInputElement).value)) });
  const tr = h("input", { type: "checkbox", checked: !!c.transparent, onchange: () => edit(() => (c.transparent = !c.transparent || undefined)) });
  // motion blur: the shutter as in After Effects' composition settings (180° open, -90° phase, 16 samples)
  const mb = { on: false, angle: 180, phase: -90, samples: 16, ...c.mb };
  const setMb = (part: Partial<typeof mb>) => edit(() => (c.mb = { ...mb, ...part }));
  const mbOn = h("input", { type: "checkbox", checked: mb.on, onchange: () => setMb({ on: !mb.on }) });
  return sec(
    t("mo.compSettings"),
    line(t("mo.name"), name),
    line(t("mo.size"), num(c.width, 1, 16, 8192, (v) => edit(() => (c.width = Math.round(v)))), h("span", {}, "×"), num(c.height, 1, 16, 8192, (v) => edit(() => (c.height = Math.round(v))))),
    line(t("mo.fps"), num(c.fps, 1, 1, 120, (v) => edit(() => (c.fps = v)))),
    line(t("mo.duration"), num(c.dur, 0.1, 0.1, 3600, (v) => edit(() => (c.dur = v))), h("span", { class: "mo-dim" }, t("mo.seconds"))),
    line(t("mo.background"), bg),
    line(t("mo.transparent"), tr),
    line(t("mo.motionBlur"), mbOn),
    line(t("mo.shutterAngle"), num(mb.angle, 15, 0, 720, (v) => setMb({ angle: v })), h("span", { class: "mo-dim" }, "°")),
    line(t("mo.shutterPhase"), num(mb.phase, 15, -360, 360, (v) => setMb({ phase: v })), h("span", { class: "mo-dim" }, "°")),
    line(t("mo.blurSamples"), num(mb.samples, 1, 2, 64, (v) => setMb({ samples: Math.round(v) }))),
    h("p", { class: "mo-hint" }, t("mo.compHint")),
  );
}

function kindSettings(c: Comp, l: Layer): HTMLElement | null {
  switch (l.kind) {
    case "solid": {
      const col = h("input", { type: "color", value: l.color ?? "#ffffff", onchange: (e: Event) => edit(() => (l.color = (e.target as HTMLInputElement).value)) });
      const sz = l.size ?? [c.width, c.height];
      return sec(
        t("mo.solid"),
        line(t("mo.color"), col),
        line(t("mo.size"), num(sz[0], 1, 1, 16384, (v) => edit(() => (l.size = [Math.round(v), (l.size ?? sz)[1]]))), h("span", {}, "×"), num(sz[1], 1, 1, 16384, (v) => edit(() => (l.size = [(l.size ?? sz)[0], Math.round(v)])))),
      );
    }
    case "text":
      return textSettings(l);
    case "footage":
    case "comp": {
      const sub = l.kind === "comp" ? compById(l.compId) : undefined;
      return sec(
        l.kind === "comp" ? t("mo.precomp") : t("mo.footage"),
        sub ? line(t("mo.name"), h("button", { class: "btn sm", onclick: () => ((M.compId = sub.id), M.sel.clear(), changed("doc")) }, icon("layers", 12), sub.name)) : null,
        line(t("mo.srcIn"), num(l.in, 0.04, 0, 36000, (v) => edit(() => (l.in = v))), h("span", { class: "mo-dim" }, t("mo.seconds"))),
        line(t("mo.speed"), num((l.speed || 1) * 100, 1, 1, 10000, (v) => edit(() => (l.speed = v / 100))), h("span", { class: "mo-dim" }, "%")),
      );
    }
    case "shape":
      return shapesSection(c, l);
    case "adjust":
      return sec(t("mo.adjust"), h("p", { class: "mo-hint" }, t("mo.adjustHint")));
    case "null":
      return sec(t("mo.null"), h("p", { class: "mo-hint" }, t("mo.nullHint")));
  }
}

function textSettings(l: Layer): HTMLElement {
  const s = l.text!;
  const area = h("textarea", { class: "mo-area", rows: 3 }, s.content) as HTMLTextAreaElement;
  area.addEventListener("keydown", (e) => e.stopPropagation());
  area.addEventListener("change", () => edit(() => (s.content = area.value)));
  if (!asked) {
    asked = true;
    void fontFamilies().then((f) => ((families = f), render()));
  }
  const list = h("datalist", { id: "mo-fonts" }, ...families.map((f) => h("option", { value: f })));
  const font = h("input", { class: "mo-text", value: s.font, list: "mo-fonts", onchange: (e: Event) => edit(() => (s.font = (e.target as HTMLInputElement).value.trim() || "Inter Variable")) });
  font.addEventListener("keydown", (e) => e.stopPropagation());
  const color = (get: () => string, set: (v: string) => void) => h("input", { type: "color", value: get(), onchange: (e: Event) => edit(() => set((e.target as HTMLInputElement).value)) });
  const align = h("select", { class: "sel", onchange: (e: Event) => edit(() => (s.align = (e.target as HTMLSelectElement).value as typeof s.align)) }, ...(["left", "center", "right"] as const).map((a) => h("option", { value: a }, t(`mo.align.${a}` as Key))));
  align.value = s.align;
  return sec(
    t("mo.text"),
    area,
    list,
    line(t("mo.font"), font),
    line(t("mo.fontSize"), num(s.size, 1, 1, 2000, (v) => edit(() => (s.size = v)))),
    line(t("mo.weight"), num(s.weight, 100, 100, 900, (v) => edit(() => (s.weight = Math.round(v / 100) * 100)))),
    line(t("mo.italic"), h("input", { type: "checkbox", checked: s.italic, onchange: () => edit(() => (s.italic = !s.italic)) })),
    line(t("mo.color"), color(() => s.color, (v) => (s.color = v))),
    line(t("mo.align"), align),
    line(t("mo.lineHeight"), num(s.lineHeight, 0.05, 0.5, 4, (v) => edit(() => (s.lineHeight = v)))),
    line(t("mo.stroke"), color(() => s.strokeColor, (v) => (s.strokeColor = v)), num(s.strokeWidth, 0.5, 0, 200, (v) => edit(() => (s.strokeWidth = v)), 56)),
    line(t("mo.shadow"), h("input", { type: "checkbox", checked: s.shadow, onchange: () => edit(() => (s.shadow = !s.shadow)) })),
    line(t("mo.glow"), num(s.glow ?? 0, 1, 0, 200, (v) => edit(() => (s.glow = v || undefined)), 56), color(() => s.glowColor ?? "#ffffff", (v) => (s.glowColor = v))),
  );
}

const SHAPE_KINDS: ShapeType[] = ["rect", "ellipse", "star", "polygon"];

function shapesSection(c: Comp, l: Layer): HTMLElement {
  const add = h("button", {
    class: "btn sm",
    onclick: (e: MouseEvent) =>
      showMenu(
        e.clientX,
        e.clientY,
        SHAPE_KINDS.map((k) => ({
          label: t(`mo.shape.${k}` as Key),
          run: () =>
            edit(() => {
              const b = layerBox(c, l, M.time);
              const at: [number, number] = b[2] > b[0] ? [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2] : [c.width / 2, c.height / 2];
              const s = newShape(k, at, (l.shapes?.length ?? 0) + 1);
              (l.shapes ??= []).unshift(s);
              M.part = { layer: l.id, kind: "shape", id: s.id };
            }),
        })),
      ),
  }, icon("plus", 12), t("mo.addShape"));
  const rows = (l.shapes ?? []).map((s, i) => {
    const r = h(
      "div",
      { class: `mo-item${M.part?.id === s.id ? " on" : ""}` },
      h("input", { type: "checkbox", checked: s.on, title: t("mo.visible"), onchange: () => edit(() => (s.on = !s.on)) }),
      h("span", { class: "mo-iname", onclick: () => ((M.part = { layer: l.id, kind: "shape", id: s.id }), changed("sel", "view")) }, s.name),
      h("label", { class: "mo-check" }, h("input", { type: "checkbox", checked: s.fill, onchange: () => edit(() => (s.fill = !s.fill)) }), t("mo.fill")),
      h("label", { class: "mo-check" }, h("input", { type: "checkbox", checked: s.stroke, onchange: () => edit(() => (s.stroke = !s.stroke)) }), t("mo.strokeOn")),
      s.type === "path" ? h("label", { class: "mo-check" }, h("input", { type: "checkbox", checked: !!s.closed, onchange: () => edit(() => (s.closed = !s.closed)) }), t("mo.closed")) : null,
      iconButton("arrowUp", t("mo.up"), () => edit(() => i > 0 && l.shapes!.splice(i - 1, 0, ...l.shapes!.splice(i, 1)))),
      iconButton("trash", t("mo.delete"), () =>
        edit(() => {
          l.shapes = l.shapes!.filter((x) => x !== s);
          if (M.part?.id === s.id) M.part = null;
        }),
      ),
    );
    return r;
  });
  return sec(t("mo.contents"), h("div", { class: "mo-items" }, ...rows), add, h("p", { class: "mo-hint" }, t("mo.shapeHint")));
}

function masksSection(c: Comp, l: Layer): HTMLElement {
  const add = h("button", {
    class: "btn sm",
    onclick: () =>
      edit(() => {
        const b = layerBox(c, l, M.time);
        const w = b[2] - b[0] || c.width,
          hh = b[3] - b[1] || c.height;
        const mk = newMask(rectPath(b[0] + w / 2, b[1] + hh / 2, w * 0.8, hh * 0.8), (l.masks?.length ?? 0) + 1);
        (l.masks ??= []).push(mk);
        M.part = { layer: l.id, kind: "mask", id: mk.id };
      }),
  }, icon("plus", 12), t("mo.addMask"));
  const rows = (l.masks ?? []).map((mk) =>
    h(
      "div",
      { class: `mo-item${M.part?.id === mk.id ? " on" : ""}` },
      h("span", { class: "mo-chip", style: `background:${mk.color}` }),
      h("span", { class: "mo-iname", onclick: () => ((M.part = { layer: l.id, kind: "mask", id: mk.id }), changed("sel", "view")) }, mk.name),
      iconButton("trash", t("mo.delete"), () =>
        edit(() => {
          l.masks = l.masks!.filter((x) => x !== mk);
          if (M.part?.id === mk.id) M.part = null;
        }),
      ),
    ),
  );
  return sec(t("mo.masks"), h("div", { class: "mo-items" }, ...rows), add, h("p", { class: "mo-hint" }, t("mo.maskHint")));
}

function effectsSection(c: Comp, l: Layer): HTMLElement {
  const add = h("button", { class: "btn sm", onclick: (e: MouseEvent) => showMenu(e.clientX, e.clientY, fxMenu(l)) }, icon("fx", 12), t("mo.addEffect"));
  const blocks = l.fx.map((e, i) => {
    const d = fxDef(e.type);
    const head = h(
      "div",
      { class: "mo-fxhead" },
      h("input", { type: "checkbox", checked: e.on, onchange: () => edit(() => (e.on = !e.on)) }),
      h("span", { class: "mo-iname" }, d ? (getLang() === "ru" ? d.labelRu : d.label) : e.type),
      iconButton("arrowUp", t("mo.up"), () => edit(() => i > 0 && l.fx.splice(i - 1, 0, ...l.fx.splice(i, 1)))),
      iconButton("arrowDown", t("mo.down"), () => edit(() => i < l.fx.length - 1 && l.fx.splice(i + 1, 0, ...l.fx.splice(i, 1)))),
      iconButton("trash", t("mo.delete"), () => edit(() => (l.fx = l.fx.filter((x) => x !== e)))),
    );
    const params = (d?.params ?? []).map((p) => {
      const path = `fx:${e.id}:${p.key}`;
      const k = keyControls(c, l, path);
      const v = valueEditor(c, l, path);
      refreshers.push(k.refresh, v.refresh);
      return h("div", { class: "mo-line" }, k.el, h("span", { class: "mo-lbl" }, defLabel(p)), v.el);
    });
    return h("div", { class: "mo-fx" }, head, ...params);
  });
  return sec(t("mo.effects"), ...blocks, add);
}

/** The video editor's picture effects, by name (sound effects do nothing on a picture). */
function fxMenu(l: Layer): MenuItem[] {
  const ru = getLang() === "ru";
  return FX.slice()
    .sort((a, b) => (ru ? a.labelRu : a.label).localeCompare(ru ? b.labelRu : b.label))
    .map((d) => ({
      label: ru ? d.labelRu : d.label,
      run: () =>
        edit(() => {
          const e = newEffect(d.type);
          l.fx.push(e);
          M.open.add(l.id);
          M.open.add(`${l.id}/fx`);
          M.open.add(`${l.id}/fx/${e.id}`);
        }),
    }));
}
