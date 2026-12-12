// Value controls shared by the Graphics tab's timeline and panel: a property's stopwatch, its key diamond and its
// value (scrubbable numbers, a colour, a switch). Each control reads the value at the current time and writes it the
// After Effects way: with the stopwatch on, into a key at the current time.
import type { ParamDef } from "../fx";
import { anyFxDef as fxDef } from "./mfx";
import { getLang, t } from "../i18n";
import type { Prop } from "../model";
import { h, icon, scrub } from "../ui";
import { addOrRemoveKey, ensure, keyAt, propOf, setValue, toggleAnim } from "./keys";
import { DASH_PARAMS, GRAD_PARAMS, PAINT_PARAMS, SHAPE_PARAMS, TA_PROPS, TA_RANGE, TP_FIRST, X3_DEFS, XF_DEFS, defaultZoom, evalAt, hasExpr, layerLocal, propValue, xfDefault, type Comp, type Layer, type NumDef, type XfName } from "./model";
import { naturalOf } from "./render";
import { M, changed, commit, edit, snap } from "./state";

/** A drag on a value is under way: the panels update their values in place instead of being built again. */
let busy = 0;
export const isBusy = () => busy > 0;

export type Def = NumDef | ParamDef;
export const defLabel = (d: Def) => (getLang() === "ru" ? d.labelRu : d.label);

/** What a property path is: its definition (range, step, unit) and its default value. */
export function defOf(c: Comp, l: Layer, path: string): { def: Def; value: number[] } | null {
  const [kind, id, key] = path.split(":");
  if (kind === "xf") {
    const d = XF_DEFS[id as XfName];
    return { def: d, value: xfDefault(l, id as XfName, naturalOf(c, l), c) };
  }
  if (kind === "fx") {
    const e = l.fx.find((x) => x.id === id);
    const d = e ? fxDef(e.type)?.params.find((p) => p.key === key) : undefined;
    return d ? { def: d, value: d.def } : null;
  }
  if (kind === "mask") {
    const MASK: Record<string, NumDef> = {
      path: { key: "path", label: "Mask path", labelRu: "Контур маски", def: [], step: 1, kind: "path" },
      feather: { key: "feather", label: "Mask feather", labelRu: "Растушёвка", def: [0], step: 0.5, min: 0, max: 2000, unit: " px", decimals: 1 },
      opacity: { key: "opacity", label: "Mask opacity", labelRu: "Непрозрачность маски", def: [100], step: 0.5, min: 0, max: 100, unit: "%", decimals: 1 },
      expansion: { key: "expansion", label: "Mask expansion", labelRu: "Расширение маски", def: [0], step: 0.5, min: -2000, max: 2000, unit: " px", decimals: 1 },
    };
    return MASK[key] ? { def: MASK[key], value: MASK[key].def } : null;
  }
  if (kind === "shape") {
    const s = l.shapes?.find((x) => x.id === id);
    const d = s ? [...SHAPE_PARAMS[s.type], ...PAINT_PARAMS, ...GRAD_PARAMS, ...DASH_PARAMS].find((p) => p.key === key) : undefined;
    return d ? { def: d, value: d.def } : null;
  }
  if (kind === "ta") {
    const a = l.textAnims?.find((x) => x.id === id);
    const d = a ? [...TA_RANGE, ...TA_PROPS].find((p) => p.key === key) : undefined;
    return d ? { def: d, value: d.def } : null;
  }
  if (kind === "tp") return l.textPath ? { def: TP_FIRST, value: TP_FIRST.def } : null;
  if (kind === "x3") {
    const d = X3_DEFS.find((p) => p.key === id);
    if (!d) return null;
    // a camera's lens starts at the default camera's (the composition seen as it is at depth 0)
    return { def: d, value: id === "zoom" || id === "focus" ? [defaultZoom(c)] : d.def };
  }
  if (kind === "remap") {
    const d: NumDef = { key: "remap", label: "Time Remap", labelRu: "Перераспределение времени", def: [l.in], step: 1 / c.fps, min: 0, unit: " s", decimals: 3 };
    return { def: d, value: [l.in] };
  }
  return null;
}

/** The value of a property at the current time, its expression's result when it has one. */
export function currentValue(c: Comp, l: Layer, path: string): number[] {
  const p = propOf(l, path);
  if (p) return propValue(p, layerLocal(l, M.time), p.v, c, l, path);
  return defOf(c, l, path)?.value ?? [0];
}

/** The keyed value at the current time (what an edit changes, under an expression too). */
export function keyedNow(c: Comp, l: Layer, path: string): number[] {
  const p = propOf(l, path);
  if (p) return evalAt(p, layerLocal(l, M.time), p.v, path);
  return defOf(c, l, path)?.value ?? [0];
}

/** Writes a value at the current time (one step of a drag: the caller records the undo step). */
export function writeValue(c: Comp, l: Layer, path: string, v: number[]) {
  const p = ensure(l, path, keyedNow(c, l, path));
  if (p) setValue(c, l, p, v, M.time);
}

const toHex = (v: number[]) => "#" + v.slice(0, 3).map((x) => Math.round(Math.max(0, Math.min(255, x))).toString(16).padStart(2, "0")).join("");
const fromHex = (s: string) => [1, 3, 5].map((i) => parseInt(s.slice(i, i + 2), 16) || 0);

export interface ValueEl {
  el: HTMLElement;
  refresh: () => void;
}

/** The value editor of a property: one scrubbable number a dimension, a colour, or a switch. */
export function valueEditor(c: Comp, l: Layer, path: string): ValueEl {
  const info = defOf(c, l, path);
  if (!info) return { el: h("span"), refresh: () => {} };
  const d = info.def;
  const kind = d.kind ?? "num";
  if (kind === "path") return { el: h("span", { class: "mo-dim" }, t("mo.pathValue")), refresh: () => {} };
  if (kind === "color") {
    const inp = h("input", { type: "color", class: "mo-color" }) as HTMLInputElement;
    let before = "";
    inp.addEventListener("focus", () => (before = snap()));
    inp.addEventListener("input", () => {
      if (!before) before = snap();
      busy++;
      writeValue(c, l, path, fromHex(inp.value));
      busy--;
      changed("doc");
    });
    inp.addEventListener("change", () => {
      if (before) commit(before);
      before = "";
      changed("doc");
    });
    const refresh = () => (inp.value = toHex(currentValue(c, l, path)));
    refresh();
    return { el: inp, refresh };
  }
  if (kind === "choice") {
    const ru = getLang() === "ru";
    const sel = h("select", { class: "sel mo-choice" }, ...((d as ParamDef).options ?? []).map((o, i) => h("option", { value: String(i) }, ru ? o[1] : o[0]))) as HTMLSelectElement;
    sel.addEventListener("change", () => edit(() => writeValue(c, l, path, [Number(sel.value)])));
    const refresh = () => (sel.value = String(Math.round(currentValue(c, l, path)[0] ?? 0)));
    refresh();
    return { el: sel, refresh };
  }
  if (kind === "bool") {
    const cb = h("input", { type: "checkbox" }) as HTMLInputElement;
    cb.addEventListener("change", () => edit(() => writeValue(c, l, path, [cb.checked ? 1 : 0])));
    const refresh = () => (cb.checked = (currentValue(c, l, path)[0] ?? 0) > 0.5);
    refresh();
    return { el: cb, refresh };
  }
  const cur = currentValue(c, l, path);
  const dims = Math.max(1, cur.length);
  let before = "";
  const scrubs = Array.from({ length: dims }, (_, i) =>
    scrub({
      value: cur[i] ?? 0,
      step: d.step,
      decimals: d.decimals ?? 0,
      min: d.min,
      max: d.max,
      unit: d.unit,
      onStart: () => {
        before = snap();
        busy++;
      },
      onInput: (v) => {
        const val = keyedNow(c, l, path).slice();
        // scale keeps its proportions with Shift-free dragging of the first number when both are equal
        val[i] = v;
        writeValue(c, l, path, val);
        changed("doc");
      },
      onEnd: () => {
        busy = Math.max(0, busy - 1);
        commit(before);
        changed("doc");
      },
    }),
  );
  const box = h("span", { class: "mo-vals" }, ...scrubs);
  const refresh = () => {
    const v = currentValue(c, l, path);
    scrubs.forEach((s, i) => s.set(v[i] ?? 0));
    // a value an expression works out is shown in its colour, as in After Effects
    box.classList.toggle("expr", hasExpr(propOf(l, path)));
  };
  refresh();
  return { el: box, refresh };
}

/** The stopwatch (animate this property) and, while it is on, the diamond that adds or removes a key here. */
export function keyControls(c: Comp, l: Layer, path: string): ValueEl {
  const watch = h("button", { class: "mo-watch", title: t("mo.stopwatch") }, icon("clock", 12));
  const diamond = h("button", { class: "mo-kbtn", title: t("mo.keyHere") }, icon("diamond", 11));
  watch.addEventListener("click", (e) =>
    edit(() => {
      const p = ensure(l, path, keyedNow(c, l, path));
      if (!p) return;
      // Alt+click: add or remove an expression, as in After Effects
      if (e.altKey) toggleExpr(p);
      else toggleAnim(c, l, p, M.time, path);
    }),
  );
  diamond.addEventListener("click", () =>
    edit(() => {
      const p = ensure(l, path, keyedNow(c, l, path));
      if (p) addOrRemoveKey(c, l, p, M.time, path);
    }),
  );
  const refresh = () => {
    const p = propOf(l, path);
    watch.classList.toggle("on", !!p?.anim);
    diamond.hidden = !p?.anim;
    diamond.classList.toggle("on", !!(p?.anim && keyAt(p, layerLocal(l, M.time), c.fps)));
  };
  refresh();
  return { el: h("span", { class: "mo-keys" }, watch, diamond), refresh };
}

/** Adds an expression (that keeps the value as it is) or takes it away. */
export function toggleExpr(p: Prop) {
  if (p.expr !== undefined) {
    delete p.expr;
    delete p.exprOn;
  } else {
    p.expr = "value";
    p.exprOn = true;
  }
}
