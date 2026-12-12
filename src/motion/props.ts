// The Graphics tab's right panel: the selected layer's settings (a solid's colour and size, a text's words and look,
// footage and nested compositions' timing, a shape layer's shapes, the masks) and its Effect Controls; with nothing
// selected, the composition's own settings.
import { FX, newEffect } from "../fx";
import { MFX, anyFxDef as fxDef, fxParamDef, mfxDef, newMfx, particlePreset } from "./mfx";
import { PRESETS, particleShown } from "./particles";
import { pinKey, pinsOf, writePins } from "./puppet";
import { fontFamilies } from "../fonts";
import { getLang, t, type I18nKey as Key } from "../i18n";
import { h, icon, iconButton, showMenu, type MenuItem } from "../ui";
import { currentValue, defLabel, isBusy, keyControls, valueEditor } from "./controls";
import { uid, type Effect, type Interp, type Prop } from "../model";
import {
  DASH_PARAMS,
  GRAD_PARAMS,
  LIGHT_TYPES,
  SHAPE_OPS,
  X3_DEFS,
  set3D,
  x3Keys,
  type Falloff,
  type LightType,
  TA_PROPS,
  TA_RANGE as TA_RANGE_DEFS,
  TP_FIRST,
  isShapeOp,
  layerLocal,
  newMask,
  newShape,
  newTextAnimator,
  prop,
  rectPath,
  type Comp,
  type Layer,
  type NumDef,
  type SelShape,
  type ShapeItem,
  type ShapeType,
  type TextAnimator,
  type TextBasis,
} from "./model";
import { naturalOf } from "./render";
import { rotoRows, trackerSection } from "./trackui";
import { layerBox } from "./viewer";
import { M, changed, comp, compById, edit, onChange, primary, project } from "./state";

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
  if (l.kind === "camera" || l.kind === "light") return;
  if (l.kind !== "adjust") root.append(section3D(c, l));
  if (l.kind === "text" && l.text) root.append(textAnimSection(c, l), textPathSection(c, l));
  if (l.kind === "footage") root.append(trackerSection(c, l));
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
    case "camera":
      return cameraSettings(c, l);
    case "light":
      return lightSettings(c, l);
  }
}

/** Keyable camera, light or material values: a line each with its stopwatch. */
function x3Lines(c: Comp, l: Layer): HTMLElement[] {
  return x3Keys(l).map((key) => {
    const path = `x3:${key}`;
    const d = X3_DEFS.find((x) => x.key === key)!;
    const k = keyControls(c, l, path);
    const v = valueEditor(c, l, path);
    refreshers.push(k.refresh, v.refresh);
    return h("div", { class: "mo-line" }, k.el, h("span", { class: "mo-lbl" }, defLabel(d)), v.el);
  });
}

const check = (label: string, on: boolean, flip: () => void) =>
  h("label", { class: "mo-check" }, h("input", { type: "checkbox", checked: on, onchange: () => edit(flip) }), label);

function cameraSettings(c: Comp, l: Layer): HTMLElement {
  return sec(
    t("mo.camera"),
    h("div", { class: "mo-line mo-wrap" }, check(t("mo.camPoi"), !l.oneNode, () => (l.oneNode = !l.oneNode || undefined)), check(t("mo.camDof"), !!l.dof, () => (l.dof = !l.dof || undefined))),
    ...x3Lines(c, l),
    h("p", { class: "mo-hint" }, t("mo.cameraHint")),
  );
}

function lightSettings(c: Comp, l: Layer): HTMLElement {
  const o = (l.light ??= { type: "point", falloff: "none", shadows: false });
  const type = h("select", { class: "sel", onchange: () => edit(() => (o.type = type.value as LightType)) }, ...LIGHT_TYPES.map((x) => h("option", { value: x }, t(`mo.light.${x}` as Key))));
  type.value = o.type;
  const fall = h("select", { class: "sel", onchange: () => edit(() => (o.falloff = fall.value as Falloff)) }, ...(["none", "smooth", "inverse"] as const).map((x) => h("option", { value: x }, t(`mo.falloff.${x}` as Key))));
  fall.value = o.falloff;
  return sec(
    t("mo.lightSec"),
    line(t("mo.lightType"), type),
    o.type === "point" || o.type === "spot" ? line(t("mo.falloff"), fall) : null,
    o.type !== "ambient" ? h("div", { class: "mo-line" }, check(t("mo.castsShadowsLight"), o.shadows, () => (o.shadows = !o.shadows))) : null,
    ...x3Lines(c, l),
    h("p", { class: "mo-hint" }, t(o.type === "ambient" ? "mo.ambientHint" : "mo.lightHint")),
  );
}

/** The 3D switch and, when it is on, how the layer takes the lights (After Effects' Material Options). */
function section3D(c: Comp, l: Layer): HTMLElement {
  const on = check(t("mo.layer3d"), !!l.threeD, () => set3D(l, !l.threeD));
  if (!l.threeD || l.kind === "null") return sec(t("mo.space3d"), h("div", { class: "mo-line" }, on), h("p", { class: "mo-hint" }, t("mo.space3dHint")));
  const casts = h(
    "select",
    { class: "sel", onchange: () => edit(() => (l.casts = (casts.value || undefined) as Layer["casts"])) },
    h("option", { value: "" }, t("mo.off")),
    h("option", { value: "on" }, t("mo.on")),
    h("option", { value: "only" }, t("mo.only")),
  );
  casts.value = l.casts ?? "";
  return sec(
    t("mo.space3d"),
    h("div", { class: "mo-line" }, on),
    line(t("mo.castsShadows"), casts),
    h("div", { class: "mo-line mo-wrap" }, check(t("mo.takesShadows"), !l.noShadows, () => (l.noShadows = !l.noShadows || undefined)), check(t("mo.takesLights"), !l.noLights, () => (l.noLights = !l.noLights || undefined))),
    ...x3Lines(c, l),
  );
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

/** Adds the lazily made params (gradient, dashes) a shape needs, or takes them away. */
function setParams(s: ShapeItem, defs: NumDef[], on: boolean) {
  for (const d of defs) {
    if (on) s.params[d.key] ??= prop(d.def);
    else delete s.params[d.key];
  }
}

function shapesSection(c: Comp, l: Layer): HTMLElement {
  const make = (k: ShapeType) => () =>
    edit(() => {
      const b = layerBox(c, l, M.time);
      const at: [number, number] = b[2] > b[0] ? [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2] : [c.width / 2, c.height / 2];
      const s = newShape(k, at, (l.shapes?.length ?? 0) + 1);
      // a shape goes on top; an operator at the bottom, where it changes every shape above it
      if (isShapeOp(k)) (l.shapes ??= []).push(s);
      else (l.shapes ??= []).unshift(s);
      M.part = isShapeOp(k) ? null : { layer: l.id, kind: "shape", id: s.id };
      M.open.add(l.id);
      M.open.add(`${l.id}/shapes`);
      M.open.add(`${l.id}/sh/${s.id}`);
    });
  const add = h(
    "button",
    {
      class: "btn sm",
      onclick: (e: MouseEvent) =>
        showMenu(e.clientX, e.clientY, [
          ...SHAPE_KINDS.map((k) => ({ label: t(`mo.shape.${k}` as Key), run: make(k) })),
          { sep: true },
          ...SHAPE_OPS.map((k) => ({ label: t(`mo.shape.${k}` as Key), run: make(k) })),
        ]),
    },
    icon("plus", 12),
    t("mo.addShape"),
  );
  const n = l.shapes?.length ?? 0;
  const rows = (l.shapes ?? []).map((s, i) => {
    const op = isShapeOp(s.type);
    const check = (label: string, on: boolean, flip: () => void) => h("label", { class: "mo-check" }, h("input", { type: "checkbox", checked: on, onchange: () => edit(flip) }), label);
    const opts: (HTMLElement | null)[] = [];
    if (!op) {
      const fill = h(
        "select",
        {
          class: "mo-mini",
          title: t("mo.fill"),
          onchange: (e: Event) =>
            edit(() => {
              const v = (e.target as HTMLSelectElement).value;
              s.fill = v !== "none";
              s.grad = v === "linear" || v === "radial" ? v : undefined;
              setParams(s, GRAD_PARAMS, !!s.grad);
            }),
        },
        ...(["none", "solid", "linear", "radial"] as const).map((k) => h("option", { value: k }, t(`mo.fill.${k}` as Key))),
      ) as HTMLSelectElement;
      fill.value = !s.fill ? "none" : (s.grad ?? "solid");
      opts.push(
        fill,
        check(t("mo.strokeOn"), s.stroke, () => (s.stroke = !s.stroke)),
        s.stroke ? check(t("mo.dashed"), !!s.dashed, () => ((s.dashed = !s.dashed || undefined), setParams(s, DASH_PARAMS, !!s.dashed))) : null,
        s.type === "path" ? check(t("mo.closed"), !!s.closed, () => (s.closed = !s.closed)) : null,
      );
    } else if (s.type === "repeater") {
      const comp = h("select", { class: "mo-mini", title: t("mo.composite"), onchange: (e: Event) => edit(() => (s.composite = (e.target as HTMLSelectElement).value as "above" | "below")) }, h("option", { value: "below" }, t("mo.below")), h("option", { value: "above" }, t("mo.above"))) as HTMLSelectElement;
      comp.value = s.composite ?? "below";
      opts.push(comp);
    } else if (s.type === "zigzag") opts.push(check(t("mo.smooth"), !!s.smooth, () => (s.smooth = !s.smooth || undefined)));
    return h(
      "div",
      { class: `mo-item${M.part?.id === s.id ? " on" : ""}${op ? " op" : ""}` },
      h("input", { type: "checkbox", checked: s.on, title: t("mo.visible"), onchange: () => edit(() => (s.on = !s.on)) }),
      h("span", { class: "mo-iname", onclick: () => (op ? ((M.open.add(l.id), M.open.add(`${l.id}/shapes`), M.open.add(`${l.id}/sh/${s.id}`)), changed("doc")) : ((M.part = { layer: l.id, kind: "shape", id: s.id }), changed("sel", "view"))) }, s.name),
      ...opts,
      iconButton("arrowUp", t("mo.up"), () => edit(() => i > 0 && l.shapes!.splice(i - 1, 0, ...l.shapes!.splice(i, 1)))),
      iconButton("arrowDown", t("mo.down"), () => edit(() => i < n - 1 && l.shapes!.splice(i + 1, 0, ...l.shapes!.splice(i, 1)))),
      iconButton("trash", t("mo.delete"), () =>
        edit(() => {
          l.shapes = l.shapes!.filter((x) => x !== s);
          if (M.part?.id === s.id) M.part = null;
        }),
      ),
    );
  });
  return sec(t("mo.contents"), h("div", { class: "mo-items" }, ...rows), add, h("p", { class: "mo-hint" }, t("mo.shapeHint")), h("p", { class: "mo-hint" }, t("mo.opsHint")));
}

// ------------------------------------------------------------ text animators and text on a path

const BASES: TextBasis[] = ["chars", "charsNoSpace", "words", "lines"];
const SEL_SHAPES: SelShape[] = ["square", "rampUp", "rampDown", "triangle", "round", "smooth"];

/** Keys at layer seconds `t0` and `t0 + dur` going from `a` to `b` (eased). */
function keyed(a: number[], b: number[], t0: number, dur: number, interp: Interp = "ease"): Prop {
  const id = () => uid("k");
  return { v: a.slice(), anim: true, keys: [{ id: id(), t: t0, v: a.slice(), interp }, { id: id(), t: t0 + dur, v: b.slice(), interp }] };
}

/** Ready-made animators, animated from the current time. */
function textPresets(c: Comp, l: Layer): MenuItem[] {
  const t0 = Math.max(0, Math.round(layerLocal(l, M.time) * c.fps) / c.fps);
  const size = l.text?.size ?? 100;
  const add = (label: string, make: (a: TextAnimator) => void) => ({
    label,
    run: () =>
      edit(() => {
        const a = newTextAnimator((l.textAnims?.length ?? 0) + 1);
        a.name = label;
        make(a);
        (l.textAnims ??= []).push(a);
        M.open.add(l.id);
        M.open.add(`${l.id}/text`);
        M.open.add(`${l.id}/ta/${a.id}`);
      }),
  });
  return [
    add(t("mo.ta.fadeIn"), (a) => {
      // letters after the range are hidden; moving it right reveals them one by one
      a.props.opacity = prop([0]);
      a.shape = "rampUp";
      a.props.end = prop([10]);
      a.props.offset = keyed([-10], [100], t0, 1, "linear");
    }),
    add(t("mo.ta.typewriter"), (a) => {
      a.props.opacity = prop([0]);
      a.step = true;
      a.props.start = keyed([0], [100], t0, 1.5, "linear");
    }),
    add(t("mo.ta.flyUp"), (a) => {
      a.props.position = prop([0, size]);
      a.props.opacity = prop([0]);
      a.shape = "rampUp";
      a.props.end = prop([30]);
      a.props.offset = keyed([-30], [100], t0, 1.2);
    }),
    add(t("mo.ta.wave"), (a) => {
      a.props.position = prop([0, -size * 0.4]);
      a.shape = "smooth";
      a.props.end = prop([25]);
      a.props.offset = keyed([-25], [100], t0, 2, "linear");
      a.props.offset.expr = 'loopOut("cycle")';
      a.props.offset.exprOn = true;
    }),
    add(t("mo.ta.empty"), () => {}),
  ];
}

function textAnimSection(c: Comp, l: Layer): HTMLElement {
  const anims = l.textAnims ?? [];
  const blocks = anims.map((a, i) => {
    const sel = <T extends string>(title: string, list: T[], key: (v: T) => Key, cur: T, set: (v: T) => void) => {
      const el = h("select", { class: "mo-mini", title, onchange: (e: Event) => edit(() => set((e.target as HTMLSelectElement).value as T)) }, ...list.map((v) => h("option", { value: v }, t(key(v))))) as HTMLSelectElement;
      el.value = cur;
      return el;
    };
    const name = h("input", { class: "mo-text mo-iname", value: a.name, onchange: (e: Event) => edit(() => (a.name = (e.target as HTMLInputElement).value.trim() || a.name)) });
    name.addEventListener("keydown", (e) => e.stopPropagation());
    const head = h(
      "div",
      { class: "mo-fxhead" },
      h("input", { type: "checkbox", checked: a.on, onchange: () => edit(() => (a.on = !a.on)) }),
      name,
      iconButton("arrowUp", t("mo.up"), () => edit(() => i > 0 && anims.splice(i - 1, 0, ...anims.splice(i, 1)))),
      iconButton("arrowDown", t("mo.down"), () => edit(() => i < anims.length - 1 && anims.splice(i + 1, 0, ...anims.splice(i, 1)))),
      iconButton("trash", t("mo.delete"), () => edit(() => (l.textAnims = anims.filter((x) => x !== a)))),
    );
    const check = (label: string, on: boolean, flip: () => void) => h("label", { class: "mo-check" }, h("input", { type: "checkbox", checked: on, onchange: () => edit(flip) }), label);
    const opts = h(
      "div",
      { class: "mo-line mo-wrap" },
      sel(t("mo.basis"), BASES, (v) => `mo.basis.${v}` as Key, a.basis, (v) => (a.basis = v)),
      sel(t("mo.selShape"), SEL_SHAPES, (v) => `mo.sel.${v}` as Key, a.shape, (v) => (a.shape = v)),
      check(t("mo.random"), !!a.random, () => ((a.random = !a.random || undefined), (a.seed ??= 1 + Math.floor(Math.random() * 9999)))),
      a.shape === "square" ? check(t("mo.wholeUnits"), !!a.step, () => (a.step = !a.step || undefined)) : h("span"),
    );
    const missing = TA_PROPS.filter((d) => !a.props[d.key]);
    const addProp = h(
      "button",
      {
        class: "btn sm",
        disabled: !missing.length,
        onclick: (e: MouseEvent) =>
          showMenu(
            e.clientX,
            e.clientY,
            missing.map((d) => ({ label: defLabel(d), run: () => edit(() => (a.props[d.key] = prop(d.def))) })),
          ),
      },
      icon("plus", 12),
      t("mo.addProp"),
    );
    const params = Object.keys(a.props).map((key) => {
      const path = `ta:${a.id}:${key}`;
      const k = keyControls(c, l, path);
      const v = valueEditor(c, l, path);
      refreshers.push(k.refresh, v.refresh);
      const removable = TA_PROPS.some((d) => d.key === key);
      return h(
        "div",
        { class: "mo-line" },
        k.el,
        h("span", { class: "mo-lbl" }, defLabelOf(key)),
        v.el,
        removable ? iconButton("x", t("mo.delete"), () => edit(() => delete a.props[key])) : h("span"),
      );
    });
    return h("div", { class: "mo-fx" }, head, opts, ...params, addProp);
  });
  const add = h("button", { class: "btn sm", onclick: (e: MouseEvent) => showMenu(e.clientX, e.clientY, textPresets(c, l)) }, icon("plus", 12), t("mo.addAnimator"));
  return sec(t("mo.textAnims"), ...blocks, add, anims.length ? null : h("p", { class: "mo-hint" }, t("mo.textAnimHint")));
}

/** Label of an animator's range or property. */
function defLabelOf(key: string): string {
  const d = [...TA_RANGE_DEFS, ...TA_PROPS].find((x) => x.key === key);
  return d ? defLabel(d) : key;
}

function textPathSection(c: Comp, l: Layer): HTMLElement {
  const masks = l.masks ?? [];
  const tp = l.textPath;
  const pick = h(
    "select",
    {
      class: "sel",
      onchange: (e: Event) =>
        edit(() => {
          const id = (e.target as HTMLSelectElement).value;
          if (!id) return void (l.textPath = undefined);
          l.textPath = { mask: id, reverse: tp?.reverse, perpendicular: tp?.perpendicular ?? true, first: tp?.first ?? prop(TP_FIRST.def) };
          // the outline only guides the letters: it no longer cuts the layer
          const m = masks.find((x) => x.id === id);
          if (m) m.mode = "none";
          M.open.add(l.id);
          M.open.add(`${l.id}/text`);
          M.open.add(`${l.id}/tp`);
        }),
    },
    h("option", { value: "" }, t("mo.pathNone")),
    ...masks.map((m) => h("option", { value: m.id }, m.name)),
  ) as HTMLSelectElement;
  pick.value = tp && masks.some((m) => m.id === tp.mask) ? tp.mask : "";
  const body: (HTMLElement | null)[] = [line(t("mo.pathMask"), pick)];
  if (tp && pick.value) {
    const check = (label: string, on: boolean, flip: () => void) => h("label", { class: "mo-check" }, h("input", { type: "checkbox", checked: on, onchange: () => edit(flip) }), label);
    const k = keyControls(c, l, "tp:first");
    const v = valueEditor(c, l, "tp:first");
    refreshers.push(k.refresh, v.refresh);
    body.push(
      h("div", { class: "mo-line mo-wrap" }, check(t("mo.reversePath"), !!tp.reverse, () => (tp.reverse = !tp.reverse || undefined)), check(t("mo.perpendicular"), tp.perpendicular, () => (tp.perpendicular = !tp.perpendicular))),
      h("div", { class: "mo-line" }, k.el, h("span", { class: "mo-lbl" }, defLabel(TP_FIRST)), v.el),
    );
  } else body.push(h("p", { class: "mo-hint" }, t("mo.textPathHint")));
  return sec(t("mo.textPath"), ...body);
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
  return sec(t("mo.masks"), h("div", { class: "mo-items" }, ...rows), add, h("p", { class: "mo-hint" }, t("mo.maskHint")), ...rotoRows(c, l));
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
    const md = mfxDef(e.type);
    const ru = getLang() === "ru";
    const shown = e.type === "m.particles" ? (key: string) => particleShown(key, (q) => currentValue(c, l, `fx:${e.id}:${q}`)[0] ?? 0) : () => true;
    const params = (d?.params ?? []).flatMap((p) => {
      const mp = md?.params.find((x) => x.key === p.key);
      const heading = mp?.group ? h("div", { class: "mo-fxgroup" }, ru ? mp.groupRu : mp.group) : null;
      if (!shown(p.key)) return heading ? [heading] : [];
      const path = `fx:${e.id}:${p.key}`;
      const k = keyControls(c, l, path);
      const v = valueEditor(c, l, path);
      refreshers.push(k.refresh, v.refresh);
      const row = h("div", { class: "mo-line" }, k.el, h("span", { class: "mo-lbl" }, defLabel(p)), v.el);
      const extra = p.key === "ptype" && Math.round(currentValue(c, l, path)[0] ?? 1) === 9 ? spriteRow(c, e) : null;
      return [heading, row, extra].filter((x): x is HTMLElement => !!x);
    });
    const hasPoints = !!md?.params.some((p) => p.point);
    const hint = e.type === "m.particles" ? t("mo.particles.hint") : e.type === "m.puppet" ? t("mo.puppet.hint") : hasPoints ? t("mo.fxPointsHint") : "";
    const extra = e.type === "m.puppet" ? puppetRows(c, l, e) : [];
    return h("div", { class: "mo-fx" }, head, ...params, ...extra, hint ? h("p", { class: "mo-hint" }, hint) : null);
  });
  return sec(t("mo.effects"), ...blocks, add);
}

/** A Puppet's mesh switches and its pins, each with its values (named after the pin). */
function puppetRows(c: Comp, l: Layer, e: Effect): HTMLElement[] {
  const show = h("label", { class: "mo-line" }, h("span", { class: "mo-keys" }), h("input", {
    type: "checkbox",
    checked: e.data?.showMesh === "1",
    onchange: () =>
      edit(() => {
        const d = (e.data ??= {});
        if (d.showMesh === "1") delete d.showMesh;
        else d.showMesh = "1";
      }),
  }), h("span", { class: "mo-lbl" }, t("mo.puppet.showMesh")));
  const rebuild = h("button", {
    class: "btn sm",
    title: t("mo.puppet.rebuildHint"),
    onclick: () =>
      edit(() => {
        if (!e.data) return;
        delete e.data.mesh;
        delete e.data.meshKey;
      }),
  }, icon("refresh", 12), t("mo.puppet.rebuild"));
  const out: HTMLElement[] = [show, h("div", { class: "mo-line" }, h("span", { class: "mo-keys" }), rebuild), h("div", { class: "mo-fxgroup" }, t("mo.puppet.pins"))];
  const pins = pinsOf(e.data);
  if (!pins.length) out.push(h("p", { class: "mo-hint" }, t("mo.puppet.noPins")));
  const color: Record<string, string> = { d: "#f2c94c", s: "#e5534b", o: "#4ea0f0" };
  for (const pin of pins) {
    out.push(
      h(
        "div",
        { class: "mo-item" },
        h("span", { class: "mo-chip", style: `background:${color[pin.kind]}` }),
        h("span", { class: "mo-iname" }, pin.name),
        iconButton("trash", t("mo.delete"), () =>
          edit(() => {
            writePins((e.data ??= {}), pinsOf(e.data).filter((p) => p.id !== pin.id));
            for (const key of [pinKey.pos(pin.id), pinKey.amt(pin.id), pinKey.front(pin.id), pinKey.ext(pin.id)]) delete e.params[key];
          }),
        ),
      ),
    );
    const keys = [pinKey.pos(pin.id), ...(pin.kind === "s" ? [pinKey.amt(pin.id)] : pin.kind === "o" ? [pinKey.front(pin.id), pinKey.ext(pin.id)] : [])];
    for (const key of keys) {
      if (!e.params[key]) continue;
      const path = `fx:${e.id}:${key}`;
      const def = fxParamDef(e, key);
      if (!def) continue;
      const k = keyControls(c, l, path);
      const v = valueEditor(c, l, path);
      refreshers.push(k.refresh, v.refresh);
      const label = defLabel(def).slice(pin.name.length + 2);
      out.push(h("div", { class: "mo-line" }, k.el, h("span", { class: "mo-lbl" }, label), v.el));
    }
  }
  return out;
}

/** Which composition a Composition particle shows (not this one: it would draw itself). */
function spriteRow(c: Comp, e: Effect): HTMLElement {
  const others = (project().comps ?? []).filter((x) => x.id !== c.id);
  const pick = h(
    "select",
    {
      class: "sel",
      onchange: (ev: Event) =>
        edit(() => {
          const id = (ev.target as HTMLSelectElement).value;
          if (id) (e.data ??= {}).comp = id;
          else if (e.data) delete e.data.comp;
        }),
    },
    h("option", { value: "" }, t("mo.particles.noComp")),
    ...others.map((x) => h("option", { value: x.id }, x.name)),
  ) as HTMLSelectElement;
  pick.value = e.data?.comp && others.some((x) => x.id === e.data!.comp) ? e.data.comp : "";
  return h("div", { class: "mo-line" }, h("span", { class: "mo-keys" }), h("span", { class: "mo-lbl" }, t("mo.particles.comp")), pick);
}

/** Graphics' own generators and distortions in two submenus, then the video editor's picture effects, by name. */
function fxMenu(l: Layer): MenuItem[] {
  const ru = getLang() === "ru";
  const name = (d: { label: string; labelRu: string }) => (ru ? d.labelRu : d.label);
  const byName = <T extends { label: string; labelRu: string }>(list: T[]) => list.slice().sort((a, b) => name(a).localeCompare(name(b)));
  const added = (e: Effect) => {
    l.fx.push(e);
    M.open.add(l.id);
    M.open.add(`${l.id}/fx`);
    M.open.add(`${l.id}/fx/${e.id}`);
  };
  const c = comp();
  const own = (grp: "generate" | "distort") =>
    byName(MFX.filter((d) => d.grp === grp)).map((d) => ({ label: name(d), run: () => edit(() => added(newMfx(d.type, c ? naturalOf(c, l) : [1920, 1080]))) }));
  const ru2 = getLang() === "ru";
  return [
    { label: t("mo.fxGenerate"), sub: () => own("generate") },
    { label: t("mo.fxDistort"), sub: () => own("distort") },
    { label: t("mo.fxSimulate"), sub: () => PRESETS.map((pr) => ({ label: ru2 ? pr.labelRu : pr.label, run: () => edit(() => added(particlePreset(pr.id, c ? naturalOf(c, l) : [1920, 1080]))) })) },
    { sep: true },
    ...byName(FX).map((d) => ({ label: name(d), run: () => edit(() => added(newEffect(d.type))) })),
  ];
}
