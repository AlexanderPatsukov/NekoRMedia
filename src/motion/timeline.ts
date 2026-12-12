// The Graphics tab's Timeline panel, laid out as in After Effects: on the left the layers (label, switches, name,
// blend mode, track matte, parent) with their properties twirled open under them (stopwatch, key diamond, value);
// on the right the time ruler, each layer's bar (moved and trimmed by dragging) and each property's keys (selected,
// dragged, eased from the right-click menu).
import { BLEND_MODES } from "../gl";
import { anyFxDef as fxDef } from "./mfx";
import { getLang, t, type I18nKey as Key } from "../i18n";
import type { Interp, Prop } from "../model";
import { h, icon, showMenu, timecode, type MenuItem } from "../ui";
import { currentValue, defLabel, defOf, isBusy, keyControls, toggleExpr, valueEditor, type ValueEl } from "./controls";
import { particleShown } from "./particles";
import { exprError, syntaxError } from "./expr";
import { buildGraph, drawGraph, graphPick, graphPicked, showGraph } from "./graph";
import { animated, ensure, moveKeys, propOf, removeKeys, setInterp, setValue } from "./keys";
import { IDENT, LABELS, decompose, invert, isSpace, isSpatial, layerEnd, mul, set3D, wouldLoop, x3Keys, xfAt, xfOrder, type Comp, type Layer, type TrackMatte } from "./model";
import { layerMatrix, naturalOf } from "./render";
import { eulerOf, inv4, mul4, parent4, pt, world4 } from "./three";
import { begin, M, changed, comp, commit, edit, layerById, onChange, selectLayer, setTime } from "./state";

const NAME_W = 470;
const ROW_H = 22;
let root: HTMLElement;
let scroller: HTMLElement;
let ruler: HTMLCanvasElement;
let headEl: HTMLElement;
let playhead: HTMLElement;
/** pixels a second of the bars area (0: fit the composition) */
let pxs = 0;
let refreshers: (() => void)[] = [];
let pending = false;
let graphBtn: HTMLElement;
let mbBtn: HTMLElement;
let graphEl: HTMLElement;

/** The graph editor in place of the layer bars (Shift+F3). */
export function toggleGraph(v = !M.graph) {
  M.graph = v;
  graphBtn.classList.toggle("on", v);
  showGraph(v);
}

/** The composition's motion blur switch (the layers' own switches pick which layers blur). */
function toggleCompBlur() {
  const c = comp();
  if (!c) return;
  edit(() => (c.mb = { angle: 180, phase: -90, samples: 16, ...c.mb, on: !c.mb?.on }));
}

export function buildTimeline(): HTMLElement {
  ruler = h("canvas", { class: "mo-ruler" });
  graphBtn = h("button", { class: "mo-sw", title: `${t("mo.graphEditor")} (Shift+F3)`, onclick: () => toggleGraph() }, icon("spline", 13));
  mbBtn = h("button", { class: "mo-sw", title: t("mo.compBlur"), onclick: toggleCompBlur }, icon("liquify", 13));
  headEl = h("div", { class: "mo-tl-head" }, h("div", { class: "mo-tl-corner", style: `width:${NAME_W}px` }, mbBtn, graphBtn), h("div", { class: "mo-tl-rulerwrap" }, ruler));
  playhead = h("div", { class: "mo-playhead" });
  scroller = h("div", { class: "mo-tl-rows" });
  graphEl = buildGraph({
    xOf: (time) => xOf(time) - scroller.scrollLeft,
    tOf: (x) => (x + scroller.scrollLeft) / scale(),
    spp: () => 1 / scale(),
    zoomAt: (x, f) => {
      const at = (x + scroller.scrollLeft) / scale();
      pxs = Math.max(4, Math.min(2000, scale() * f));
      rebuild();
      scroller.scrollLeft = Math.max(0, at * scale() - x);
    },
    scrollBy: (dx) => (scroller.scrollLeft += dx),
  });
  graphEl.style.left = `${NAME_W}px`;
  root = h("div", { class: "mo-tl" }, headEl, h("div", { class: "mo-tl-body" }, scroller, graphEl, playhead));
  ruler.addEventListener("pointerdown", rulerDown);
  scroller.addEventListener("wheel", (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    pxs = Math.max(4, Math.min(2000, scale() * Math.pow(1.0015, -e.deltaY)));
    rebuild();
  }, { passive: false });
  scroller.addEventListener("scroll", () => (drawRuler(), drawGraph()));
  new ResizeObserver(() => rebuild()).observe(root);
  onChange("doc", rebuild);
  onChange("sel", rebuild);
  onChange("time", onTime);
  return root;
}

export const fitTimeline = () => ((pxs = 0), rebuild());

const barsW = () => Math.max(100, scroller.clientWidth - NAME_W - 12);
function scale(): number {
  const c = comp();
  if (!c) return 100;
  return pxs || barsW() / Math.max(0.1, c.dur);
}
const xOf = (time: number) => time * scale();

function onTime() {
  if (isBusy() || M.playing) return placePlayhead();
  for (const f of refreshers) f();
  placePlayhead();
}

function placePlayhead() {
  const c = comp();
  playhead.hidden = !c;
  if (!c) return;
  playhead.style.left = `${NAME_W + xOf(M.time) - scroller.scrollLeft}px`;
  drawRuler();
}

function rebuild() {
  if (isBusy()) {
    // a value is being dragged: its control must stay; values only
    for (const f of refreshers) f();
    pending = true;
    return;
  }
  pending = false;
  const c = comp();
  mbBtn.classList.toggle("on", !!c?.mb?.on);
  refreshers = [];
  const top = scroller.scrollTop;
  scroller.replaceChildren();
  if (!c) {
    scroller.append(h("div", { class: "mo-empty" }, t("mo.noComp")));
    return drawRuler();
  }
  // a layer may run past the composition's end, and its bar has to stay in reach to be trimmed back
  const end = c.layers.reduce((m, l) => Math.max(m, layerEnd(l)), c.dur);
  const W = Math.max(barsW(), xOf(end) + 80);
  scroller.style.setProperty("--bars-w", `${W}px`);
  c.layers.forEach((l, i) => layerRows(c, l, i));
  if (!c.layers.length) scroller.append(h("div", { class: "mo-empty" }, t("mo.noLayers")));
  scroller.scrollTop = top;
  placePlayhead();
  drawGraph();
}
// after a drag, the rows wait for the next change; this catches the last one
setInterval(() => pending && !isBusy() && rebuild(), 300);

// ------------------------------------------------------------ rows

function row(cls: string, left: (HTMLElement | SVGElement)[], right: HTMLElement | null, depth = 0): HTMLElement {
  const r = h("div", { class: `mo-row ${cls}` }, h("div", { class: "mo-row-l", style: `width:${NAME_W}px;padding-left:${4 + depth * 14}px` }, ...left), h("div", { class: "mo-row-r" }, right ?? ""));
  scroller.append(r);
  return r;
}

const twirl = (key: string) => {
  const open = M.open.has(key);
  return h(
    "button",
    {
      class: "mo-twirl",
      onclick: (e: MouseEvent) => {
        e.stopPropagation();
        if (open) M.open.delete(key);
        else M.open.add(key);
        rebuild();
      },
    },
    icon(open ? "chevronDown" : "chevronRight", 12),
  );
};

const KIND_ICON = { footage: "film", solid: "square", text: "type", shape: "shapes", null: "target", adjust: "sliders", comp: "layers", camera: "videoCam", light: "bulb" } as const;

function switchBtn(on: boolean, name: Parameters<typeof icon>[0], title: string, run: () => void) {
  return h("button", { class: `mo-sw${on ? " on" : ""}`, title, onclick: (e: MouseEvent) => (e.stopPropagation(), run()) }, icon(name, 12));
}

function layerRows(c: Comp, l: Layer, i: number) {
  const sel = M.sel.has(l.id);
  const name = h("span", { class: "mo-lname", title: l.name }, l.name);
  name.addEventListener("dblclick", () => rename(l, name));
  const blend = h(
    "select",
    { class: "mo-mini", title: t("mo.blend"), onclick: (e: Event) => e.stopPropagation(), onchange: () => edit(() => (l.blend = blend.value === "normal" ? undefined : blend.value)) },
    ...BLEND_MODES.map((b) => h("option", { value: b }, t(`blend.${b}` as Key))),
  );
  blend.value = l.blend ?? "normal";
  const matte = h(
    "select",
    { class: "mo-mini", title: t("mo.matte"), disabled: i === 0, onclick: (e: Event) => e.stopPropagation(), onchange: () => edit(() => (l.matte = (matte.value || undefined) as TrackMatte | undefined)) },
    h("option", { value: "" }, t("mo.matteNone")),
    ...(["alpha", "alphaInv", "luma", "lumaInv"] as const).map((m) => h("option", { value: m }, t(`mo.matte.${m}` as Key))),
  );
  matte.value = l.matte ?? "";
  const parent = h(
    "select",
    { class: "mo-mini", title: t("mo.parent"), onclick: (e: Event) => e.stopPropagation(), onchange: () => edit(() => setParent(c, l, parent.value || undefined)) },
    h("option", { value: "" }, t("mo.parentNone")),
    ...c.layers.filter((q) => q.id !== l.id && !wouldLoop(c, l, q.id)).map((q) => h("option", { value: q.id }, `${c.layers.indexOf(q) + 1}. ${q.name}`)),
  );
  parent.value = l.parent ?? "";
  const label = h("button", {
    class: "mo-label",
    style: `background:${l.label ?? LABELS[7]}`,
    title: t("mo.labelColor"),
    onclick: (e: MouseEvent) => {
      e.stopPropagation();
      showMenu(e.clientX, e.clientY, [{ swatches: LABELS.map((col) => ({ color: col, on: l.label === col, run: () => edit(() => (l.label = col)) })) }]);
    },
  });
  const left = [
    label,
    h("span", { class: "mo-num" }, String(i + 1)),
    switchBtn(!l.hidden, l.hidden ? "eyeOff" : "eye", t("mo.visible"), () => edit(() => (l.hidden = !l.hidden || undefined))),
    switchBtn(!!l.solo, "target", t("mo.solo"), () => edit(() => (l.solo = !l.solo || undefined))),
    switchBtn(!!l.locked, l.locked ? "lock" : "unlock", t("mo.lock"), () => edit(() => (l.locked = !l.locked || undefined))),
    switchBtn(!!l.mb, "liquify", t("mo.layerBlur"), () => edit(() => (l.mb = !l.mb || undefined))),
    l.kind === "camera" || l.kind === "light" || l.kind === "adjust" ? h("span", { class: "mo-sw-gap" }) : switchBtn(!!l.threeD, "box", t("mo.layer3d"), () => edit(() => set3D(l, !l.threeD))),
    twirl(l.id),
    icon(KIND_ICON[l.kind], 12),
    name,
    blend,
    matte,
    parent,
  ];
  const bar = layerBar(c, l);
  const r = row(`mo-layer${sel ? " sel" : ""}${l.hidden ? " off" : ""}`, left, bar);
  r.addEventListener("pointerdown", (e) => {
    if ((e.target as HTMLElement).closest("select,button,.mo-bar,input")) return;
    if (e.shiftKey && M.sel.size) {
      // a range from the last selected one
      const ids = c.layers.map((q) => q.id);
      const last = ids.findIndex((id) => M.sel.has(id));
      const [a, b] = [Math.min(last, i), Math.max(last, i)];
      M.sel = new Set(ids.slice(a, b + 1));
      changed("sel", "view");
    } else selectLayer(l.id, e.ctrlKey || e.metaKey);
  });
  r.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    if (!M.sel.has(l.id)) selectLayer(l.id);
    document.dispatchEvent(new CustomEvent("mo:layerMenu", { detail: { x: e.clientX, y: e.clientY } }));
  });
  layerDrag(r, c, l);
  if (!M.open.has(l.id)) return;

  // Time remapping, above the transform as in After Effects
  if (l.remap) propRow(c, l, "remap", 1);
  // Transform
  const xfKey = `${l.id}/xf`;
  const order = xfOrder(l);
  if (order.length) {
    row("mo-group", [twirl(xfKey), h("span", {}, t("mo.transform"))], null, 1);
    if (M.open.has(xfKey)) for (const n of order) propRow(c, l, `xf:${n}`, 2);
  }
  // a camera's lens, a light's look, a 3D layer's material
  const x3 = x3Keys(l);
  if (x3.length) {
    const key = `${l.id}/x3`;
    row("mo-group", [twirl(key), h("span", {}, t(l.kind === "camera" ? "mo.cameraOptions" : l.kind === "light" ? "mo.lightOptions" : "mo.material"))], null, 1);
    if (M.open.has(key)) for (const k of x3) propRow(c, l, `x3:${k}`, 2);
  }
  // Text: its animators and the path it follows
  if (l.kind === "text" && (l.textAnims?.length || l.textPath)) {
    const key = `${l.id}/text`;
    row("mo-group", [twirl(key), h("span", {}, t("mo.text"))], null, 1);
    if (M.open.has(key)) {
      if (l.textPath) {
        const tk = `${l.id}/tp`;
        row("mo-group", [twirl(tk), h("span", {}, t("mo.textPath"))], null, 2);
        if (M.open.has(tk)) propRow(c, l, "tp:first", 3);
      }
      for (const a of l.textAnims ?? []) {
        const ak = `${l.id}/ta/${a.id}`;
        const on = h("input", { type: "checkbox", checked: a.on, title: t("mo.visible"), onchange: () => edit(() => (a.on = !a.on)) });
        row("mo-group", [twirl(ak), on, h("span", {}, a.name)], null, 2);
        if (M.open.has(ak)) for (const k of Object.keys(a.props)) propRow(c, l, `ta:${a.id}:${k}`, 3);
      }
    }
  }
  // Contents of a shape layer
  if (l.kind === "shape" && l.shapes?.length) {
    const key = `${l.id}/shapes`;
    row("mo-group", [twirl(key), h("span", {}, t("mo.contents"))], null, 1);
    if (M.open.has(key))
      for (const s of l.shapes) {
        const sk = `${l.id}/sh/${s.id}`;
        const on = h("input", { type: "checkbox", checked: s.on, title: t("mo.visible"), onchange: () => edit(() => (s.on = !s.on)) });
        const rr = row(`mo-group${M.part?.id === s.id ? " part" : ""}`, [twirl(sk), on, h("span", {}, s.name)], null, 2);
        rr.addEventListener("click", () => ((M.part = { layer: l.id, kind: "shape", id: s.id }), (M.sel = new Set([l.id])), changed("sel", "view")));
        if (M.open.has(sk)) for (const k of Object.keys(s.params)) propRow(c, l, `shape:${s.id}:${k}`, 3);
      }
  }
  // Masks
  if (l.masks?.length) {
    const key = `${l.id}/masks`;
    row("mo-group", [twirl(key), h("span", {}, t("mo.masks"))], null, 1);
    if (M.open.has(key))
      for (const mk of l.masks) {
        const mkk = `${l.id}/mk/${mk.id}`;
        const mode = h(
          "select",
          { class: "mo-mini", onclick: (e: Event) => e.stopPropagation(), onchange: () => edit(() => (mk.mode = mode.value as typeof mk.mode)) },
          ...(["add", "subtract", "intersect", "difference", "none"] as const).map((m) => h("option", { value: m }, t(`mo.mask.${m}` as Key))),
        );
        mode.value = mk.mode;
        const inv = h("label", { class: "mo-check", onclick: (e: Event) => e.stopPropagation() }, h("input", { type: "checkbox", checked: mk.inverted, onchange: () => edit(() => (mk.inverted = !mk.inverted)) }), t("mo.inverted"));
        const rr = row(`mo-group${M.part?.id === mk.id ? " part" : ""}`, [twirl(mkk), h("span", { class: "mo-chip", style: `background:${mk.color}` }), h("span", {}, mk.name), mode, inv], null, 2);
        rr.addEventListener("click", () => ((M.part = { layer: l.id, kind: "mask", id: mk.id }), (M.sel = new Set([l.id])), changed("sel", "view")));
        if (M.open.has(mkk)) for (const k of ["path", "feather", "opacity", "expansion"]) propRow(c, l, `mask:${mk.id}:${k}`, 3);
      }
  }
  // Effects
  if (l.fx.length) {
    const key = `${l.id}/fx`;
    row("mo-group", [twirl(key), h("span", {}, t("mo.effects"))], null, 1);
    if (M.open.has(key))
      for (const e of l.fx) {
        const d = fxDef(e.type);
        const ek = `${l.id}/fx/${e.id}`;
        const on = h("input", { type: "checkbox", checked: e.on, onchange: () => edit(() => (e.on = !e.on)) });
        row("mo-group", [twirl(ek), on, h("span", {}, d ? (getLang() === "ru" ? d.labelRu : d.label) : e.type)], null, 2);
        const shown = e.type === "m.particles" ? (key: string) => particleShown(key, (q) => currentValue(c, l, `fx:${e.id}:${q}`)[0] ?? 0) : () => true;
        if (M.open.has(ek)) for (const k of Object.keys(e.params)) if (shown(k)) propRow(c, l, `fx:${e.id}:${k}`, 3);
      }
  }
}

/** Picks a parent; the layer stays where it is: its transform is taken into the new parent's space (now). */
function setParent(c: Comp, l: Layer, id: string | undefined) {
  if (isSpace(l)) return setParent3D(c, l, id);
  const world = layerMatrix(c, l, M.time);
  const par = id ? layerById(c, id) : undefined;
  const pinv = par ? invert(layerMatrix(c, par, M.time)) : IDENT;
  l.parent = par ? id : undefined;
  if (!pinv) return;
  const x = xfAt(l, M.time, naturalOf(c, l), c);
  const d = decompose(mul(pinv, world), x.anchor);
  for (const [name, v] of [["position", d.position], ["scale", d.scale], ["rotation", [d.rotation]]] as [string, number[]][]) {
    const pr = ensure(l, `xf:${name}`, v);
    if (pr) setValue(c, l, pr, v, M.time);
  }
}

/** setParent for a layer in 3D space: its place, size and turn are worked out in the new parent's space. */
function setParent3D(c: Comp, l: Layer, id: string | undefined) {
  const nf = (q: Layer) => naturalOf(c, q);
  const world = world4(c, l, M.time, nf);
  const keepPoi = l.kind === "camera" || l.kind === "light";
  const poiWorld = keepPoi ? pt(parent4(c, l, M.time, nf), ...(xfAt(l, M.time, nf(l), c).poi as [number, number, number])) : null;
  l.parent = id && layerById(c, id) ? id : undefined;
  const pinv = inv4(parent4(c, l, M.time, nf));
  if (!pinv) return;
  const local = mul4(pinv, world);
  const x = xfAt(l, M.time, nf(l), c);
  const set = (name: string, v: number[]) => {
    const pr = ensure(l, `xf:${name}`, v);
    if (pr) setValue(c, l, pr, v, M.time);
  };
  if (l.kind === "light") return set("position", pt(local, 0, 0, 0)), poiWorld && set("poi", pt(pinv, ...poiWorld));
  const col = (i: number) => [local[i * 4], local[i * 4 + 1], local[i * 4 + 2]];
  const sizes = [0, 1, 2].map((i) => Math.hypot(...col(i)) || 1);
  const turnM = [...col(0).map((v) => v / sizes[0]), 0, ...col(1).map((v) => v / sizes[1]), 0, ...col(2).map((v) => v / sizes[2]), 0, 0, 0, 0, 1];
  set("position", l.kind === "camera" ? pt(local, 0, 0, 0) : pt(local, x.anchor[0], x.anchor[1], x.anchor[2] ?? 0));
  if (l.kind === "camera") {
    // the camera keeps looking where it did: its point of interest moves into the new space too
    if (poiWorld) set("poi", pt(pinv, ...poiWorld));
    if (l.oneNode) set("orientation", eulerOf(turnM));
    return;
  }
  set("scale", sizes.map((v) => v * 100));
  set("orientation", eulerOf(turnM));
  for (const n of ["rotX", "rotY", "rotation"]) set(n, [0]);
}

function rename(l: Layer, el: HTMLElement) {
  const inp = h("input", { class: "mo-rename", value: l.name }) as HTMLInputElement;
  el.replaceWith(inp);
  inp.focus();
  inp.select();
  let done = false;
  const finish = (ok: boolean) => {
    if (done) return;
    done = true;
    const v = inp.value.trim();
    if (ok && v && v !== l.name) edit(() => (l.name = v));
    else rebuild();
  };
  inp.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") finish(true);
    if (e.key === "Escape") finish(false);
  });
  inp.addEventListener("blur", () => finish(true));
}

/** Rows can be dragged up and down to change the stacking order. */
function layerDrag(r: HTMLElement, c: Comp, l: Layer) {
  const grip = r.querySelector(".mo-lname") as HTMLElement;
  grip.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const y0 = e.clientY;
    let moved = false;
    const mv = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientY - y0) < 6) return;
      moved = true;
      r.classList.add("dragging");
    };
    const up = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      r.classList.remove("dragging");
      if (!moved) return;
      // the layer row under the pointer
      const rows = [...scroller.querySelectorAll<HTMLElement>(".mo-layer")];
      let to = rows.findIndex((x) => ev.clientY < x.getBoundingClientRect().top + x.offsetHeight / 2);
      if (to < 0) to = rows.length;
      const ids = M.sel.has(l.id) ? c.layers.filter((q) => M.sel.has(q.id)).map((q) => q.id) : [l.id];
      edit(() => {
        const before = c.layers.slice(0, to).filter((q) => !ids.includes(q.id)).length;
        const moving = c.layers.filter((q) => ids.includes(q.id));
        const rest = c.layers.filter((q) => !ids.includes(q.id));
        rest.splice(before, 0, ...moving);
        c.layers = rest;
      });
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
  });
}

function propRow(c: Comp, l: Layer, path: string, depth: number) {
  const info = defOf(c, l, path);
  if (!info) return;
  const keys: ValueEl = keyControls(c, l, path);
  const val = valueEditor(c, l, path);
  refreshers.push(keys.refresh, val.refresh);
  const lane = h("div", { class: "mo-lane" });
  const p = propOf(l, path);
  if (p?.anim) for (const k of p.keys) lane.append(keyDot(c, l, path, p, k.id, k.t, k.interp));
  const name = h("span", { class: `mo-pname${graphPicked(l, path) ? " gsel" : ""}`, title: t("mo.pickGraph") }, defLabel(info.def));
  // a click puts the property in the graph editor (Ctrl or Shift: beside the ones there)
  name.addEventListener("click", (e) => (e.stopPropagation(), graphPick(l, path, e.ctrlKey || e.metaKey || e.shiftKey)));
  const r = row("mo-prop", [keys.el, name, val.el], lane, depth);
  r.addEventListener("contextmenu", (e) => {
    if ((e.target as HTMLElement).closest(".mo-kdot")) return;
    e.preventDefault();
    showMenu(e.clientX, e.clientY, propMenu(c, l, path, info.value));
  });
  if (p?.expr !== undefined) exprRow(l, path, p, depth + 1);
}

/** Expression snippets offered from a property's menu (After Effects' expression language menu, the common ones). */
const SNIPPETS: [Key, string][] = [
  ["mo.snipWiggle", "wiggle(2, 30)"],
  ["mo.snipLoop", 'loopOut("cycle")'],
  ["mo.snipPingpong", 'loopOut("pingpong")'],
  ["mo.snipTime", "value + time * 90"],
  ["mo.snipLinear", "linear(time, 0, 1, value, value * 2)"],
  ["mo.snipParent", 'thisComp.layer(1).transform.position'],
];

function propMenu(c: Comp, l: Layer, path: string, def: number[]): MenuItem[] {
  const p = propOf(l, path);
  const setExpr = (src: string) =>
    edit(() => {
      const q = ensure(l, path, def);
      if (q) ((q.expr = src), (q.exprOn = true));
    });
  return [
    { label: t("mo.showInGraph"), run: () => (graphPick(l, path, false), toggleGraph(true)) },
    { sep: true },
    p?.expr !== undefined
      ? { label: t("mo.removeExpr"), shortcut: "Alt+⏱", run: () => edit(() => p && toggleExpr(p)) }
      : { label: t("mo.addExpr"), shortcut: "Alt+⏱", run: () => setExpr("value") },
    { label: t("mo.exprSnippets"), sub: () => SNIPPETS.map(([k, src]) => ({ label: `${t(k)}  ·  ${src}`, run: () => setExpr(src) })) },
  ];
  void c;
}

/** The expression under a property: its on/off switch, its text (Ctrl+Enter or leaving the box applies it, Esc
 * drops the edit) and the error that stops it, if any (the keyed value is used meanwhile). */
function exprRow(l: Layer, path: string, p: Prop, depth: number) {
  const err = h("span", { class: "mo-expr-err" });
  const ta = h("textarea", { class: "mo-expr-text", spellcheck: false, rows: 1 }) as HTMLTextAreaElement;
  ta.value = p.expr ?? "";
  const fit = () => (ta.rows = Math.min(8, Math.max(1, ta.value.split("\n").length)));
  fit();
  const showErr = () => {
    const e = syntaxError(ta.value) ?? (p.exprOn !== false ? exprError(p) : undefined);
    err.textContent = e ? `⚠ ${e}` : "";
    err.title = e ?? "";
  };
  showErr();
  refreshers.push(showErr);
  let done = false;
  const apply = () => {
    if (done || ta.value === p.expr) return;
    done = true;
    const v = ta.value;
    edit(() => {
      p.expr = v;
      p.exprOn = true;
    });
  };
  ta.addEventListener("input", fit);
  ta.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) (e.preventDefault(), apply());
    if (e.key === "Escape") ((ta.value = p.expr ?? ""), fit(), ta.blur());
  });
  ta.addEventListener("blur", apply);
  const sw = h(
    "button",
    { class: `mo-sw mo-expr-on${p.exprOn !== false ? " on" : ""}`, title: t("mo.exprOn"), onclick: (e: MouseEvent) => (e.stopPropagation(), edit(() => (p.exprOn = p.exprOn === false))) },
    "=",
  );
  const r = row("mo-expr", [sw, h("span", { class: "mo-pname" }, t("mo.expression")), err], h("div", { class: "mo-expr-box" }, ta), depth);
  r.dataset.path = path;
  void l;
}

// ------------------------------------------------------------ bars and keys

function layerBar(c: Comp, l: Layer): HTMLElement {
  const x0 = xOf(l.start),
    x1 = xOf(layerEnd(l));
  const bar = h("div", { class: "mo-bar", style: `left:${x0}px;width:${Math.max(2, x1 - x0)}px;--lc:${l.label ?? LABELS[7]}` }, h("div", { class: "mo-trim l" }), h("div", { class: "mo-trim r" }));
  const lane = h("div", { class: "mo-lane" }, bar);
  // keys of every property, as a summary on the collapsed layer
  if (!M.open.has(l.id)) for (const { p } of animated(l)) for (const k of p.keys) lane.append(h("div", { class: "mo-kdot sum", style: `left:${xOf(l.start + k.t)}px` }));
  bar.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || l.locked) return;
    e.stopPropagation();
    if (!M.sel.has(l.id)) selectLayer(l.id, e.shiftKey);
    const edge = (e.target as HTMLElement).classList.contains("l") ? "l" : (e.target as HTMLElement).classList.contains("r") ? "r" : "m";
    const before = begin();
    const sx = e.clientX;
    const s0 = { start: l.start, dur: l.dur, in: l.in };
    const keys0 = animated(l).flatMap(({ p }) => p.keys.map((k) => [k, k.t] as const));
    const group = edge === "m" ? c.layers.filter((q) => M.sel.has(q.id) && !q.locked).map((q) => ({ q, start: q.start })) : [];
    const fr = 1 / c.fps;
    const snapT = (x: number) => Math.round(x / fr) * fr;
    // the rows are rebuilt as the layer moves, so the drag follows the window, not the bar that started it
    const mv = (ev: PointerEvent) => {
      const dt = snapT((ev.clientX - sx) / scale());
      if (edge === "m") for (const g of group) g.q.start = g.start + dt;
      else if (edge === "l") {
        // the layer's beginning: footage and compositions start later in their source; keys stay where they are
        const d = Math.min(dt, s0.dur - fr);
        l.start = s0.start + d;
        l.dur = s0.dur - d;
        l.in = Math.max(0, s0.in + d * (l.speed || 1));
        for (const [k, t0] of keys0) k.t = t0 - d;
      } else l.dur = Math.max(fr, s0.dur + dt);
      changed("doc");
    };
    const up = () => {
      removeEventListener("pointermove", mv);
      removeEventListener("pointerup", up);
      removeEventListener("pointercancel", up);
      commit(before);
      changed("doc");
    };
    addEventListener("pointermove", mv);
    addEventListener("pointerup", up);
    addEventListener("pointercancel", up);
  });
  return lane;
}

const INTERP_SHAPE: Record<Interp, string> = { linear: "lin", ease: "ease", easeIn: "ein", easeOut: "eout", hold: "hold" };

function keyDot(c: Comp, l: Layer, path: string, p: Prop, id: string, kt: number, interp: Interp): HTMLElement {
  const on = M.selKeys.some((k) => k.key === id);
  const d = h("div", { class: `mo-kdot ${INTERP_SHAPE[interp]}${on ? " on" : ""}`, style: `left:${xOf(l.start + kt)}px`, title: timecode(l.start + kt, c.fps) });
  d.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    if (e.shiftKey) {
      M.selKeys = on ? M.selKeys.filter((k) => k.key !== id) : [...M.selKeys, { layer: l.id, prop: path, key: id }];
    } else if (!on) M.selKeys = [{ layer: l.id, prop: path, key: id }];
    const before = begin();
    const sx = e.clientX;
    let last = 0;
    // as with the layer bar: the dot is replaced on every move, the window keeps the drag
    const mv = (ev: PointerEvent) => {
      const dt = Math.round(((ev.clientX - sx) / scale()) * c.fps) / c.fps;
      if (dt === last) return;
      const step = dt - last;
      last = dt;
      for (const ref of M.selKeys) {
        const q = layerById(c, ref.layer);
        const pr = q ? propOf(q, ref.prop) : undefined;
        if (pr) moveKeys(pr, new Set([ref.key]), step, c.fps);
      }
      changed("doc");
    };
    const up = () => {
      removeEventListener("pointermove", mv);
      removeEventListener("pointerup", up);
      removeEventListener("pointercancel", up);
      if (last === 0) {
        // a click goes to the key
        setTime(l.start + kt);
        changed("doc");
      } else commit(before);
    };
    addEventListener("pointermove", mv);
    addEventListener("pointerup", up);
    addEventListener("pointercancel", up);
  });
  d.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!M.selKeys.some((k) => k.key === id)) M.selKeys = [{ layer: l.id, prop: path, key: id }];
    showMenu(e.clientX, e.clientY, keyMenu());
  });
  void p;
  return d;
}

export function keyMenu(): MenuItem[] {
  const set = (i: Interp) => () => interpSelected(i);
  return [
    { label: t("mo.easyEase"), shortcut: "F9", run: set("ease") },
    { label: t("mo.easeIn"), run: set("easeIn") },
    { label: t("mo.easeOut"), run: set("easeOut") },
    { label: t("mo.linear"), run: set("linear") },
    { label: t("mo.hold"), run: set("hold") },
    ...(M.selKeys.some((k) => isSpatial(k.prop))
      ? [
          { sep: true } as MenuItem,
          { label: t("mo.pathSmooth"), run: () => pathSelected(false) },
          { label: t("mo.pathCorner"), run: () => pathSelected(true) },
        ]
      : []),
    { sep: true },
    { label: t("mo.deleteKeys"), shortcut: "Del", run: deleteSelectedKeys },
  ];
}

function eachSelected(f: (p: Prop, ids: Set<string>) => void) {
  const c = comp();
  const by = new Map<Prop, Set<string>>();
  for (const ref of M.selKeys) {
    const p = propOf(layerById(c, ref.layer) ?? ({ props: {}, fx: [] } as unknown as Layer), ref.prop);
    if (p) (by.get(p) ?? by.set(p, new Set()).get(p)!).add(ref.key);
  }
  for (const [p, ids] of by) f(p, ids);
}

/** The motion path through the picked position keys: smooth (auto tangents) or a corner (straight lines). */
function pathSelected(corner: boolean) {
  edit(() => {
    const c = comp();
    for (const ref of M.selKeys) {
      if (!isSpatial(ref.prop)) continue;
      const l = layerById(c, ref.layer);
      const k = l ? propOf(l, ref.prop)?.keys.find((q) => q.id === ref.key) : undefined;
      if (!k) continue;
      if (corner) ((k.si = k.v.map(() => 0)), (k.so = k.v.map(() => 0)));
      else (delete k.si, delete k.so);
    }
  });
}

export function interpSelected(i: Interp) {
  if (!M.selKeys.length) return false;
  edit(() => eachSelected((p, ids) => setInterp(p, ids, i)));
  return true;
}

export function deleteSelectedKeys(): boolean {
  if (!M.selKeys.length) return false;
  edit(() => {
    eachSelected((p, ids) => removeKeys(p, ids));
    M.selKeys = [];
  });
  return true;
}

// ------------------------------------------------------------ ruler

function drawRuler() {
  const c = comp();
  const dpr = devicePixelRatio || 1;
  const w = Math.max(1, headEl.clientWidth - NAME_W),
    hh = 24;
  if (ruler.width !== Math.round(w * dpr)) {
    ruler.width = Math.round(w * dpr);
    ruler.height = Math.round(hh * dpr);
    ruler.style.width = `${w}px`;
    ruler.style.height = `${hh}px`;
  }
  const g = ruler.getContext("2d")!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, hh);
  if (!c) return;
  const sc = scale();
  const off = scroller.scrollLeft;
  // a tick every so many frames or seconds, labels far enough apart
  const steps = [1 / c.fps, 2 / c.fps, 5 / c.fps, 10 / c.fps, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
  const step = steps.find((s) => s * sc >= 70) ?? 600;
  g.fillStyle = "#8a8a8a";
  g.strokeStyle = "#555";
  g.font = "10px system-ui, sans-serif";
  g.beginPath();
  for (let s = Math.floor(off / sc / step) * step; s <= c.dur + 1e-9; s += step) {
    const x = s * sc - off;
    if (x > w) break;
    g.moveTo(x + 0.5, hh - 8);
    g.lineTo(x + 0.5, hh);
    g.fillText(timecode(s, c.fps), x + 3, 11);
  }
  g.stroke();
  // the end of the composition
  const xe = c.dur * sc - off;
  g.fillStyle = "rgba(0,0,0,0.35)";
  g.fillRect(xe, 0, Math.max(0, w - xe), hh);
  const xp = xOf(M.time) - off;
  g.fillStyle = "#4ea0f0";
  g.beginPath();
  g.moveTo(xp - 5, hh - 10);
  g.lineTo(xp + 5, hh - 10);
  g.lineTo(xp, hh - 3);
  g.fill();
}

function rulerDown(e: PointerEvent) {
  const c = comp();
  if (!c) return;
  const at = (ev: PointerEvent) => {
    const r = ruler.getBoundingClientRect();
    setTime((ev.clientX - r.left + scroller.scrollLeft) / scale());
  };
  at(e);
  ruler.setPointerCapture(e.pointerId);
  const mv = (ev: PointerEvent) => at(ev);
  const up = () => {
    ruler.removeEventListener("pointermove", mv);
    ruler.removeEventListener("pointerup", up);
    changed("doc");
  };
  ruler.addEventListener("pointermove", mv);
  ruler.addEventListener("pointerup", up);
}

