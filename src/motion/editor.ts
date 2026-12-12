// The Graphics tab: compositions of layers, animated with keyframes, as in After Effects. The bar on top (the
// composition, the tools, new layers, playback, sending to the video), the viewer, the panel on the right (the
// selected layer's settings and effects) and the layer timeline under them.
import { getLang, t, type I18nKey as Key } from "../i18n";
import { S } from "../store";
import { askName, dialog, field, h, icon, iconButton, select, showMenu, timecode, toast, type MenuItem } from "../ui";
import { buildTimeline, deleteSelectedKeys, interpSelected, toggleGraph } from "./timeline";
import { animated, ensure, nextKeyTime, pasteKeys, propOf, type KeyClip } from "./keys";
import {
  LABELS,
  adjustLayer,
  compLayer,
  footageLayer,
  newComp,
  nullLayer,
  cameraLayer,
  lightLayer,
  LIGHT_TYPES,
  prop,
  shapeLayer,
  sourceTime,
  solidLayer,
  textLayer,
  type Comp,
  type Layer,
} from "./model";
import { buildProps } from "./props";
import { particlePreset } from "./mfx";
import { PRESETS } from "./particles";
import { liveState, onLiveState, renderToVideo, setLive } from "./output";
import { M, changed, comp, compById, comps, edit, onChange, primary, project, redo, resetHistory, selLayers, setStopper, setTime, undo, type Tool } from "./state";
import { buildViewer, deletePin, deleteVertices, endPen, nudge, requestDraw, setSpace, setZoom } from "./viewer";
import { uid } from "../model";

let root: HTMLElement;
let head: HTMLElement;
let shown = false;
let lastProject: unknown = null;

export function mount(el: HTMLElement) {
  root = el;
  head = h("div", { class: "mo-headbar" });
  const viewer = buildViewer();
  const props = buildProps();
  const tl = buildTimeline();
  const split = h("div", { class: "mo-split" });
  const mid = h("div", { class: "mo-mid" }, viewer, props);
  root.append(head, mid, split, tl);
  // the line between the viewer and the timeline moves
  let tlH = Number(localStorage.getItem("nv.moTl")) || 300;
  const applyH = () => (tl.style.height = `${tlH}px`);
  applyH();
  split.addEventListener("pointerdown", (e) => {
    const y0 = e.clientY,
      h0 = tlH;
    split.setPointerCapture(e.pointerId);
    const mv = (ev: PointerEvent) => {
      tlH = Math.max(120, Math.min(innerHeight - 260, h0 - (ev.clientY - y0)));
      applyH();
    };
    const up = () => {
      split.removeEventListener("pointermove", mv);
      split.removeEventListener("pointerup", up);
      localStorage.setItem("nv.moTl", String(tlH));
    };
    split.addEventListener("pointermove", mv);
    split.addEventListener("pointerup", up);
  });
  onChange("doc", buildHead);
  onChange("tool", buildHead);
  onChange("play", buildHead);
  onChange("time", updateTc);
  onLiveState(() => buildHead());
  document.addEventListener("mo:layerMenu", (e) => {
    const { x, y } = (e as CustomEvent<{ x: number; y: number }>).detail;
    showMenu(x, y, layerMenu());
  });
}

export function showMotion(v: boolean) {
  shown = v;
  if (!v) return stop();
  // another video project was opened: its compositions, its history
  if (lastProject !== project()) {
    lastProject = project();
    resetHistory();
    M.sel.clear();
    M.part = null;
    M.selKeys = [];
    M.compId = comps()[0]?.id ?? null;
    M.time = 0;
  }
  if (!comp()) M.compId = comps()[0]?.id ?? null;
  changed("doc", "time", "tool");
  requestDraw();
}

export const dirtyMotion = () => false;

// ------------------------------------------------------------ head bar

let tcEl: HTMLElement | null = null;
function updateTc() {
  const c = comp();
  if (tcEl) tcEl.textContent = c ? timecode(M.time, c.fps) : "";
}

const TOOLS: [Tool, Parameters<typeof icon>[0], Key, string][] = [
  ["select", "pointer", "mo.tool.select", "V"],
  ["hand", "hand", "mo.tool.hand", "H"],
  ["anchor", "crosshair", "mo.tool.anchor", "Y"],
  ["rect", "square", "mo.tool.rect", "Q"],
  ["ellipse", "circle", "mo.tool.ellipse", "Q"],
  ["star", "star", "mo.tool.star", "Q"],
  ["polygon", "hexagon", "mo.tool.polygon", "Q"],
  ["pen", "distort", "mo.tool.pen", "G"],
  ["text", "type", "mo.tool.text", "Ctrl+T"],
  ["roto", "brush", "mo.tool.roto", "Alt+W"],
  ["puppet", "bone", "mo.tool.puppet", "Ctrl+P"],
  ["pstarch", "squircle", "mo.tool.pstarch", "Ctrl+P"],
  ["poverlap", "layers", "mo.tool.poverlap", "Ctrl+P"],
];

export function setTool(tl: Tool) {
  if (M.tool === "pen" && tl !== "pen") endPen();
  M.tool = tl;
  changed("tool", "view");
}

function buildHead() {
  if (!head) return;
  const c = comp();
  const compSel = select(
    comps().map((x) => [x.id, x.name]),
    c?.id ?? "",
    (v) => {
      M.compId = v;
      M.sel.clear();
      M.part = null;
      M.selKeys = [];
      setTime(Math.min(M.time, (compById(v)?.dur ?? 1) - 0.001));
      changed("doc");
    },
  );
  compSel.classList.add("mo-compsel");
  compSel.disabled = !comps().length;
  const tools = TOOLS.map(([id, ic, key, sc]) =>
    h("button", { class: `ibtn mo-tool${M.tool === id ? " on" : ""}`, title: `${t(key)} (${sc})`, "aria-pressed": M.tool === id, onclick: () => setTool(id) }, icon(ic, 15)),
  );
  const maskBtn = h(
    "button",
    { class: `btn sm mo-maskmode${M.maskMode ? " on" : ""}`, title: t("mo.maskModeHint"), onclick: () => ((M.maskMode = !M.maskMode), changed("tool")) },
    icon("mask", 13),
    t("mo.maskMode"),
  );
  const live = c ? liveState(c.id) : "off";
  const liveBtn = h(
    "button",
    {
      class: `btn sm mo-live${c?.live?.on ? " on" : ""}`,
      title: t("mo.liveHint"),
      disabled: !c,
      onclick: () => c && setLive(c, !c.live?.on),
    },
    icon("refresh", 13),
    c?.live?.on ? t(live === "rendering" ? "mo.liveRendering" : live === "waiting" ? "mo.liveWaiting" : "mo.liveOn") : t("mo.liveOff"),
  );
  tcEl = h("span", { class: "mo-tc" });
  head.replaceChildren(
    h("div", { class: "mo-hgroup" }, icon("layers", 14), compSel, iconButton("plus", t("mo.newComp"), () => void newCompDialog()), iconButton("settings", t("mo.compSettings"), () => ((M.sel.clear(), M.part = null), changed("sel"))), iconButton("copy", t("mo.dupComp"), dupComp), iconButton("trash", t("mo.deleteComp"), delComp)),
    h("div", { class: "mo-hgroup" }, ...tools, maskBtn),
    h("div", { class: "mo-hgroup" }, h("button", { class: "btn sm", disabled: !c, onclick: (e: MouseEvent) => showMenu(e.clientX, e.clientY, addMenu()) }, icon("plus", 13), t("mo.addLayer"))),
    h(
      "div",
      { class: "mo-hgroup" },
      iconButton("toStart", t("mo.toStart"), () => setTime(0)),
      iconButton(M.playing ? "pause" : "play", t("mo.play"), togglePlay),
      tcEl,
      h("button", { class: `ibtn${M.loop ? " on" : ""}`, title: t("mo.loop"), onclick: () => ((M.loop = !M.loop), changed("play")) }, icon("repeat", 14)),
    ),
    h(
      "div",
      { class: "mo-hgroup" },
      select(
        [
          ["fit", t("mo.fit")],
          ["0.25", "25%"],
          ["0.5", "50%"],
          ["1", "100%"],
          ["2", "200%"],
        ],
        "fit",
        (v) => setZoom(v === "fit" ? "fit" : Number(v)),
      ),
      h("button", { class: `ibtn${M.guides ? " on" : ""}`, title: t("mo.guides"), onclick: () => ((M.guides = !M.guides), changed("view", "play")) }, icon("boxSelect", 14)),
    ),
    h("div", { class: "mo-spacer" }),
    h("div", { class: "mo-hgroup" }, liveBtn, h("button", { class: "btn sm primary", disabled: !c, title: t("mo.toVideoHint"), onclick: () => c && renderToVideo(c) }, icon("film", 13), t("mo.toVideo"))),
  );
  updateTc();
}

// ------------------------------------------------------------ compositions

async function newCompDialog(base?: Comp) {
  const seq = S.project.seq;
  const name = h("input", { class: "mo-text", value: `${t("mo.comp")} ${comps().length + 1}` }) as HTMLInputElement;
  const w = h("input", { type: "number", class: "mo-num-in", value: String(base?.width ?? seq.width), min: "16", max: "8192" }) as HTMLInputElement;
  const hh = h("input", { type: "number", class: "mo-num-in", value: String(base?.height ?? seq.height), min: "16", max: "8192" }) as HTMLInputElement;
  const fps = h("input", { type: "number", class: "mo-num-in", value: String(base?.fps ?? seq.fps), min: "1", max: "120" }) as HTMLInputElement;
  const dur = h("input", { type: "number", class: "mo-num-in", value: String(base?.dur ?? 10), min: "0.1", step: "0.5" }) as HTMLInputElement;
  const preset = select(
    [
      ["", t("mo.presetSeq")],
      ["1920x1080", "1920 × 1080"],
      ["3840x2160", "3840 × 2160"],
      ["1080x1920", "1080 × 1920"],
      ["1080x1080", "1080 × 1080"],
      ["1280x720", "1280 × 720"],
    ],
    "",
    (v) => {
      const [a, b] = v ? v.split("x") : [String(seq.width), String(seq.height)];
      w.value = a;
      hh.value = b;
    },
  );
  const body = h("div", { class: "mo-dlg" }, field(t("mo.name"), name), field(t("mo.preset"), preset), field(t("mo.size"), h("span", { class: "mo-line" }, w, "×", hh)), field(t("mo.fps"), fps), field(t("mo.duration"), dur));
  const ok = h("button", { class: "btn primary" }, t("dlg.ok"));
  const d = dialog(t("mo.newComp"), body, [h("button", { class: "btn", onclick: () => d.close() }, t("dlg.cancel")), ok]);
  name.select();
  const make = () => {
    const c = newComp(name.value.trim() || t("mo.comp"), clampI(w.value, 16, 8192, seq.width), clampI(hh.value, 16, 8192, seq.height), clampN(fps.value, 1, 120, seq.fps), clampN(dur.value, 0.1, 3600, 10));
    d.close();
    edit(() => {
      comps().push(c);
      M.compId = c.id;
      M.sel.clear();
      M.part = null;
    });
    M.time = 0;
    changed("time");
  };
  ok.addEventListener("click", make);
  body.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") make();
  });
}
const clampN = (s: string, lo: number, hi: number, def: number) => {
  const v = parseFloat(s);
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : def;
};
const clampI = (s: string, lo: number, hi: number, def: number) => Math.round(clampN(s, lo, hi, def));

function dupComp() {
  const c = comp();
  if (!c) return;
  edit(() => {
    const d = structuredClone(c);
    d.id = uid("cp");
    d.name = `${c.name} 2`;
    d.live = undefined;
    for (const l of d.layers) l.id = remap(d, l.id);
    comps().push(d);
    M.compId = d.id;
    M.sel.clear();
  });
}
/** New ids for a copied composition's layers (parents follow). */
function remap(d: Comp, old: string): string {
  const id = uid("ly");
  for (const l of d.layers) if (l.parent === old) l.parent = id;
  return id;
}

function delComp() {
  const c = comp();
  if (!c) return;
  const usedBy = comps().filter((x) => x.layers.some((l) => l.kind === "comp" && l.compId === c.id));
  edit(() => {
    project().comps = comps().filter((x) => x !== c);
    // layers that showed it go too
    for (const x of usedBy) x.layers = x.layers.filter((l) => !(l.kind === "comp" && l.compId === c.id));
    M.compId = comps()[0]?.id ?? null;
    M.sel.clear();
    M.part = null;
  });
  toast(t("mo.compDeleted", { name: c.name }));
}

// ------------------------------------------------------------ layers

/** Puts new layers above the selected one (or on top), selected. */
function addLayer(l: Layer) {
  const c = comp();
  if (!c) return;
  edit(() => {
    const at = c.layers.findIndex((q) => M.sel.has(q.id));
    c.layers.splice(Math.max(0, at), 0, l);
    l.label ??= LABELS[(c.layers.length * 5) % LABELS.length];
    M.sel = new Set([l.id]);
    M.part = null;
  });
}

function addMenu(): MenuItem[] {
  const c = comp();
  if (!c) return [];
  const media = S.project.media.filter((m) => m.kind === "video" || m.kind === "image");
  const others = comps().filter((x) => x.id !== c.id && !contains(x, c.id));
  return [
    { label: t("mo.add.solid"), shortcut: "Ctrl+Y", run: () => addLayer(solidLayer(c, 0, randomColor(), `${t("mo.solid")} ${count(c, "solid")}`)) },
    {
      label: t("mo.add.particles"),
      sub: () =>
        // "layer into particles" needs a picture of its own: it is an effect for an existing layer
        PRESETS.filter((pr) => pr.id !== "shatter").map((pr) => ({
          label: getLang() === "ru" ? pr.labelRu : pr.label,
          run: () => {
            // a layer the size of the composition, its own picture hidden: only the particles show
            const l = solidLayer(c, 0, "#000000", getLang() === "ru" ? pr.labelRu : pr.label);
            l.fx.push(particlePreset(pr.id, [c.width, c.height]));
            addLayer(l);
            M.open.add(l.id);
            M.open.add(`${l.id}/fx`);
          },
        })),
    },
    { label: t("mo.add.text"), run: () => void addText(c) },
    { label: t("mo.add.shape"), run: () => addLayer(shapeLayer(c, 0, `${t("mo.shapeLayer")} ${count(c, "shape")}`)) },
    { label: t("mo.add.null"), run: () => addLayer(nullLayer(c, 0, `${t("mo.null")} ${count(c, "null")}`)) },
    { label: t("mo.add.adjust"), run: () => addLayer(adjustLayer(c, 0, `${t("mo.adjust")} ${count(c, "adjust")}`)) },
    { label: t("mo.add.camera"), run: () => addLayer(cameraLayer(c, 0, `${t("mo.camera")} ${count(c, "camera")}`)) },
    {
      label: t("mo.add.light"),
      sub: () => LIGHT_TYPES.map((x) => ({ label: t(`mo.light.${x}`), run: () => addLayer(lightLayer(c, 0, x, `${t("mo.light")} ${count(c, "light")}`)) })),
    },
    { sep: true },
    {
      label: t("mo.add.footage"),
      disabled: !media.length,
      sub: () =>
        media.map((m) => ({
          label: m.name,
          hint: m.kind === "image" ? t("mo.still") : timecode(m.duration, m.fps || 30),
          run: () => addLayer(fitFootage(c, footageLayer(c, M.time, m.id, m.name, m.kind === "image" ? null : m.duration), m.width, m.height)),
        })),
    },
    {
      label: t("mo.add.comp"),
      disabled: !others.length,
      sub: () => others.map((x) => ({ label: x.name, run: () => addLayer(compLayer(c, M.time, x)) })),
    },
  ];
}

/** Whether composition `a` shows `id` somewhere inside it (putting `a` into `id` would loop). */
function contains(a: Comp, id: string, depth = 0): boolean {
  if (a.id === id) return true;
  if (depth > 8) return true;
  return a.layers.some((l) => l.kind === "comp" && l.compId && (l.compId === id || contains(compById(l.compId) ?? newComp(""), id, depth + 1)));
}

const count = (c: Comp, k: Layer["kind"]) => c.layers.filter((l) => l.kind === k).length + 1;
const randomColor = () => ["#2d8ceb", "#e8553f", "#f2b632", "#38b67a", "#8b5cf6", "#ec4899", "#ffffff", "#111111"][Math.floor(Math.random() * 8)];

/** Footage larger than the composition starts scaled down to fit it. */
function fitFootage(c: Comp, l: Layer, w: number, hh: number): Layer {
  if (w > 0 && hh > 0 && (w > c.width || hh > c.height)) {
    const k = Math.min(c.width / w, c.height / hh) * 100;
    l.props.scale = { v: [k, k], anim: false, keys: [] };
  }
  return l;
}

async function addText(c: Comp) {
  const s = await askName(t("mo.newText"), t("mo.textDefault"), t("dlg.ok"), t("dlg.cancel"));
  if (!s) return;
  const l = textLayer(c, 0, s);
  addLayer(l);
}

function layerMenu(): MenuItem[] {
  const c = comp();
  const sel = selLayers();
  if (!c || !sel.length) return [];
  return [
    { label: t("mo.duplicate"), shortcut: "Ctrl+D", run: duplicateLayers },
    { label: t("mo.precompose"), shortcut: "Ctrl+Shift+C", run: () => void precompose() },
    { sep: true },
    { label: t("mo.bringFront"), run: () => restack("front") },
    { label: t("mo.forward"), run: () => restack("up") },
    { label: t("mo.backward"), run: () => restack("down") },
    { label: t("mo.sendBack"), run: () => restack("back") },
    { sep: true },
    { label: t("mo.resetXf"), run: () => edit(() => sel.forEach((l) => (l.props = {}))) },
    { label: t("mo.splitLayer"), shortcut: "Ctrl+Shift+D", run: splitLayers },
    { label: t("mo.trimIn"), shortcut: "Alt+[", run: () => trimTo("in") },
    { label: t("mo.trimOut"), shortcut: "Alt+]", run: () => trimTo("out") },
    { label: t("mo.time"), sub: timeMenu },
    { sep: true },
    { label: t("mo.delete"), shortcut: "Del", run: deleteLayers },
  ];
}

// ------------------------------------------------------------ time

/** Layers that play a source in time: footage and nested compositions. */
const timeLayers = () => selLayers().filter((l) => l.kind === "footage" || l.kind === "comp");

function timeMenu(): MenuItem[] {
  const tl = timeLayers();
  const remapOn = tl.length > 0 && tl.every((l) => l.remap);
  return [
    { label: t(remapOn ? "mo.remapOff" : "mo.remapOn"), shortcut: "Ctrl+Alt+T", disabled: !tl.length, run: toggleRemap },
    { label: t("mo.freezeFrame"), disabled: !tl.length, run: freezeFrame },
    { label: t("mo.reverseLayer"), shortcut: "Ctrl+Alt+R", disabled: !tl.length, run: reverseLayers },
    { label: t("mo.timeStretch"), run: () => void stretchDialog() },
  ];
}

const frameSnap = (c: Comp, x: number) => Math.round(x * c.fps) / c.fps;

/** Time remapping on: a key at the layer's start and its end with the source seconds shown there (the layer plays
 * as before until the keys change); off: the source plays from its in point at its speed again. */
function toggleRemap() {
  const c = comp();
  const ls = timeLayers();
  if (!c || !ls.length) return;
  const on = ls.some((l) => !l.remap);
  edit(() => {
    for (const l of ls) {
      if (!on) {
        delete l.remap;
        continue;
      }
      if (l.remap) continue;
      const r = prop([l.in]);
      r.anim = true;
      r.keys = [
        { id: uid("k"), t: 0, v: [l.in], interp: "linear" },
        { id: uid("k"), t: frameSnap(c, l.dur), v: [l.in + l.dur * (l.speed || 1)], interp: "linear" },
      ];
      l.remap = r;
      M.open.add(l.id);
    }
  });
}

/** Freeze frame: the frame under the playhead for the whole layer (a single held time remap key). */
function freezeFrame() {
  const c = comp();
  const ls = timeLayers();
  if (!c || !ls.length) return;
  edit(() => {
    for (const l of ls) {
      const src = sourceTime(l, M.time, c);
      const r = prop([src]);
      r.anim = true;
      r.keys = [{ id: uid("k"), t: frameSnap(c, Math.max(0, Math.min(l.dur, M.time - l.start))), v: [src], interp: "hold" }];
      l.remap = r;
      M.open.add(l.id);
    }
  });
}

/** Plays the layers backwards (their time remapping turned around). */
function reverseLayers() {
  const c = comp();
  const ls = timeLayers();
  if (!c || !ls.length) return;
  edit(() => {
    for (const l of ls) {
      if (!l.remap) {
        const a = l.in,
          b = l.in + l.dur * (l.speed || 1);
        const r = prop([b]);
        r.anim = true;
        r.keys = [
          { id: uid("k"), t: 0, v: [b], interp: "linear" },
          { id: uid("k"), t: frameSnap(c, l.dur), v: [a], interp: "linear" },
        ];
        l.remap = r;
        continue;
      }
      const ks = l.remap.keys;
      // the values run the other way through the same key times
      const vals = ks.map((k) => k.v).reverse();
      ks.forEach((k, i) => {
        k.v = vals[i];
        delete k.ei;
        delete k.eo;
      });
    }
  });
}

/** Time stretch: the layer longer or shorter by a percentage, its source and keys with it. */
async function stretchDialog() {
  const c = comp();
  const ls = selLayers();
  if (!c || !ls.length) return;
  const pct = h("input", { type: "number", class: "mo-num-in", value: "100", min: "1", max: "10000", step: "5" }) as HTMLInputElement;
  const body = h("div", { class: "mo-dlg" }, field(t("mo.stretchFactor"), h("span", { class: "mo-line" }, pct, "%")));
  const ok = h("button", { class: "btn primary" }, t("dlg.ok"));
  const d = dialog(t("mo.timeStretch"), body, [h("button", { class: "btn", onclick: () => d.close() }, t("dlg.cancel")), ok]);
  pct.select();
  const go = () => {
    const f = clampN(pct.value, 1, 10000, 100) / 100;
    d.close();
    if (f === 1) return;
    edit(() => {
      for (const l of ls) {
        l.dur = Math.max(1 / c.fps, l.dur * f);
        l.speed = (l.speed || 1) / f;
        for (const { p } of animated(l)) for (const k of p.keys) k.t = frameSnap(c, k.t * f);
      }
    });
  };
  ok.addEventListener("click", go);
  body.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") go();
  });
}

// ------------------------------------------------------------ copy and paste of keys

let keyClip: { layer: string; clips: KeyClip[] } | null = null;

/** Copies the picked keys, by property, with their times from the first one. */
function copyKeys(): boolean {
  const c = comp();
  if (!c || !M.selKeys.length) return false;
  const by = new Map<string, KeyClip>();
  let first = Infinity;
  for (const ref of M.selKeys) {
    const l = c.layers.find((q) => q.id === ref.layer);
    const k = l ? propOf(l, ref.prop)?.keys.find((q) => q.id === ref.key) : undefined;
    if (!l || !k) continue;
    first = Math.min(first, l.start + k.t);
    const clip = by.get(ref.prop) ?? by.set(ref.prop, { path: ref.prop, keys: [] }).get(ref.prop)!;
    clip.keys.push({ ...structuredClone(k), t: l.start + k.t });
  }
  if (!by.size) return false;
  for (const clip of by.values()) for (const k of clip.keys) k.t -= first;
  keyClip = { layer: M.selKeys[0].layer, clips: [...by.values()] };
  toast(t("mo.keysCopied"));
  return true;
}

/** Pastes copied keys at the playhead into the selected layer (the same properties). */
function pasteKeysHere(): boolean {
  const c = comp();
  const l = primary();
  if (!c || !l || !keyClip) return false;
  edit(() => {
    const ids: { layer: string; prop: string; key: string }[] = [];
    for (const clip of keyClip!.clips) {
      const p = clip.path.startsWith("xf:") ? ensure(l, clip.path, clip.keys[0].v) : propOf(l, clip.path);
      if (!p) continue;
      for (const id of pasteKeys(c, p, clip.keys, M.time - l.start)) ids.push({ layer: l.id, prop: clip.path, key: id });
    }
    M.selKeys = ids;
    M.open.add(l.id);
    M.open.add(`${l.id}/xf`);
  });
  return true;
}

function duplicateLayers() {
  const c = comp();
  if (!c) return;
  edit(() => {
    const made: string[] = [];
    for (const l of c.layers.filter((q) => M.sel.has(q.id))) {
      const d = structuredClone(l);
      d.id = uid("ly");
      d.name = `${l.name} 2`;
      c.layers.splice(c.layers.indexOf(l), 0, d);
      made.push(d.id);
    }
    M.sel = new Set(made);
  });
}

function deleteLayers() {
  const c = comp();
  if (!c || !M.sel.size) return;
  edit(() => {
    const gone = new Set(M.sel);
    c.layers = c.layers.filter((l) => !gone.has(l.id));
    // children of a deleted layer stay where they are, without a parent
    for (const l of c.layers) if (l.parent && gone.has(l.parent)) l.parent = undefined;
    M.sel.clear();
    M.part = null;
  });
}

function restack(to: "front" | "up" | "down" | "back") {
  const c = comp();
  if (!c) return;
  edit(() => {
    const sel = c.layers.filter((l) => M.sel.has(l.id));
    const rest = c.layers.filter((l) => !M.sel.has(l.id));
    if (to === "front") c.layers = [...sel, ...rest];
    else if (to === "back") c.layers = [...rest, ...sel];
    else {
      const ls = c.layers.slice();
      const order = to === "up" ? ls.map((_, i) => i) : ls.map((_, i) => ls.length - 1 - i);
      for (const i of order) {
        const j = to === "up" ? i - 1 : i + 1;
        if (j < 0 || j >= ls.length || !M.sel.has(ls[i].id) || M.sel.has(ls[j].id)) continue;
        [ls[i], ls[j]] = [ls[j], ls[i]];
      }
      c.layers = ls;
    }
  });
}

/** Splits the selected layers at the current time into two (the second one above, keys kept on both). */
function splitLayers() {
  const c = comp();
  if (!c) return;
  edit(() => {
    for (const l of c.layers.filter((q) => M.sel.has(q.id))) {
      if (M.time <= l.start || M.time >= l.start + l.dur) continue;
      const d = structuredClone(l);
      d.id = uid("ly");
      const cut = M.time - l.start;
      l.dur = cut;
      d.start = M.time;
      d.dur -= cut;
      d.in += cut * (d.speed || 1);
      // keys are in layer seconds: the second part's are counted from its own start
      for (const p of [...Object.values(d.props), ...d.fx.flatMap((e) => Object.values(e.params)), ...(d.masks ?? []).flatMap((m) => [m.path, m.feather, m.opacity, m.expansion]), ...(d.shapes ?? []).flatMap((s) => Object.values(s.params)), ...(d.textAnims ?? []).flatMap((a) => Object.values(a.props)), d.textPath?.first]) if (p) for (const k of p.keys) k.t -= cut;
      c.layers.splice(c.layers.indexOf(l), 0, d);
    }
  });
}

function trimTo(side: "in" | "out") {
  const c = comp();
  if (!c) return;
  edit(() => {
    for (const l of c.layers.filter((q) => M.sel.has(q.id))) {
      if (side === "out") l.dur = Math.max(1 / c.fps, M.time - l.start);
      else if (M.time < l.start + l.dur) {
        const d = M.time - l.start;
        l.start = M.time;
        l.dur -= d;
        l.in = Math.max(0, l.in + d * (l.speed || 1));
        for (const p of [l.remap, ...Object.values(l.props), ...l.fx.flatMap((e) => Object.values(e.params)), ...(l.masks ?? []).flatMap((m) => [m.path, m.feather, m.opacity, m.expansion]), ...(l.shapes ?? []).flatMap((s) => Object.values(s.params)), ...(l.textAnims ?? []).flatMap((a) => Object.values(a.props)), l.textPath?.first]) if (p) for (const k of p.keys) k.t -= d;
      }
    }
  });
}

/** Moves the selected layers into a new composition of the same size, shown here as one layer. */
async function precompose() {
  const c = comp();
  if (!c || !M.sel.size) return;
  const name = await askName(t("mo.precompose"), `${primary()?.name ?? t("mo.comp")} ${t("mo.comp")}`, t("dlg.ok"), t("dlg.cancel"));
  if (!name) return;
  edit(() => {
    const sel = c.layers.filter((l) => M.sel.has(l.id));
    const sub = newComp(name, c.width, c.height, c.fps, c.dur);
    sub.bg = c.bg;
    sub.layers = sel;
    // parents outside the new composition are let go
    for (const l of sel) if (l.parent && !M.sel.has(l.parent)) l.parent = undefined;
    for (const l of c.layers) if (l.parent && M.sel.has(l.parent)) l.parent = undefined;
    const at = c.layers.indexOf(sel[0]);
    c.layers = c.layers.filter((l) => !M.sel.has(l.id));
    const layer = compLayer(c, 0, sub);
    layer.dur = c.dur;
    c.layers.splice(at, 0, layer);
    comps().push(sub);
    M.sel = new Set([layer.id]);
    M.part = null;
  });
}

// ------------------------------------------------------------ playback

let playRaf = 0;
function togglePlay() {
  if (M.playing) return stop();
  const c = comp();
  if (!c) return;
  M.playing = true;
  changed("play");
  let last = performance.now();
  const tick = (now: number) => {
    if (!M.playing) return;
    const cc = comp();
    if (!cc) return stop();
    let tt = M.time + (now - last) / 1000;
    last = now;
    if (tt >= cc.dur) {
      if (!M.loop) {
        setTime(cc.dur);
        return stop();
      }
      tt = 0;
    }
    setTime(tt);
    playRaf = requestAnimationFrame(tick);
  };
  playRaf = requestAnimationFrame(tick);
}
setStopper(stop);
function stop() {
  if (!M.playing) return;
  M.playing = false;
  cancelAnimationFrame(playRaf);
  changed("play", "doc");
}

// ------------------------------------------------------------ keys

const SHAPE_CYCLE: Tool[] = ["rect", "ellipse", "star", "polygon"];

export function keyMotion(e: KeyboardEvent): boolean {
  const ctrl = e.ctrlKey || e.metaKey;
  const c = comp();
  const k = e.key.toLowerCase();
  const done = () => (e.preventDefault(), true);
  if (ctrl && k === "z") return done(), e.shiftKey ? redo() : undo(), true;
  if (ctrl && k === "y" && !e.shiftKey && c) return done(), addLayer(solidLayer(c, 0, randomColor(), `${t("mo.solid")} ${count(c, "solid")}`)), true;
  if (ctrl && k === "d" && e.shiftKey) return done(), splitLayers(), true;
  if (ctrl && k === "d") return done(), duplicateLayers(), true;
  if (ctrl && k === "c" && e.shiftKey) return done(), void precompose(), true;
  if (ctrl && k === "c" && !e.altKey) return copyKeys() ? done() : false;
  if (ctrl && k === "v" && !e.altKey) return pasteKeysHere() ? done() : false;
  if (ctrl && e.altKey && k === "t") return done(), toggleRemap(), true;
  if (ctrl && e.altKey && k === "r") return done(), reverseLayers(), true;
  if (ctrl && k === "t") return done(), setTool("text"), true;
  // the puppet tools in turn: deform pins, starch, overlap
  if (ctrl && k === "p" && !e.shiftKey && !e.altKey) return done(), setTool(M.tool === "puppet" ? "pstarch" : M.tool === "pstarch" ? "poverlap" : "puppet"), true;
  if (ctrl && k === "a" && c) return done(), (M.sel = new Set(c.layers.map((l) => l.id))), changed("sel", "view"), true;
  if (ctrl && k === "n" && e.altKey) return done(), void newCompDialog(), true;
  if (ctrl) return false;
  if (e.altKey && (e.key === "[" || e.key === "]")) return done(), trimTo(e.key === "[" ? "in" : "out"), true;
  if (e.altKey && !ctrl && k === "w") return done(), setTool("roto"), true;
  if (e.altKey) return false;
  switch (e.key) {
    case " ":
      if (e.repeat) return done();
      // Space held over the viewer pans while it is down (a short press plays)
      setSpace(true);
      spaceAt = performance.now();
      return done();
    case "Delete":
    case "Backspace":
      if (deleteVertices() || deletePin() || deleteSelectedKeys()) return done();
      deleteLayers();
      return done();
    case "Escape":
      if (M.tool === "pen") endPen();
      else if (M.part) ((M.part = null), M.vsel.clear(), changed("sel", "view"));
      else if (M.selKeys.length) ((M.selKeys = []), changed("doc"));
      else M.sel.size && (M.sel.clear(), changed("sel", "view"));
      return done();
    case "Enter":
      if (M.tool === "pen") return endPen(), done();
      return false;
    case "F3":
      if (!e.shiftKey) return false;
      toggleGraph();
      return done();
    case "F9":
      interpSelected(e.shiftKey ? "easeIn" : "ease");
      return done();
    case "Home":
      setTime(0);
      return done();
    case "End":
      if (c) setTime(c.dur);
      return done();
    case "PageDown":
      if (c) setTime(M.time + (e.shiftKey ? 10 : 1) / c.fps);
      return done();
    case "PageUp":
      if (c) setTime(M.time - (e.shiftKey ? 10 : 1) / c.fps);
      return done();
    case "ArrowLeft":
    case "ArrowRight":
    case "ArrowUp":
    case "ArrowDown": {
      const s = e.shiftKey ? 10 : 1;
      const [dx, dy] = e.key === "ArrowLeft" ? [-s, 0] : e.key === "ArrowRight" ? [s, 0] : e.key === "ArrowUp" ? [0, -s] : [0, s];
      if (M.sel.size) nudge(dx, dy);
      else if (c && dy === 0) setTime(M.time + dx / c.fps);
      return done();
    }
  }
  switch (k) {
    case "v":
      return setTool("select"), done();
    case "h":
      return setTool("hand"), done();
    case "y":
      return setTool("anchor"), done();
    case "g":
      return setTool("pen"), done();
    case "q": {
      const i = SHAPE_CYCLE.indexOf(M.tool);
      setTool(SHAPE_CYCLE[(i + 1) % SHAPE_CYCLE.length]);
      return done();
    }
    case "j":
    case "k": {
      // previous / next key of the selected layers (all layers when none is)
      const dir = k === "k" ? 1 : -1;
      const ls = selLayers().length ? selLayers() : (c?.layers ?? []);
      const ts = ls.map((l) => nextKeyTime(l, M.time, dir)).filter((x): x is number => x !== null);
      if (ts.length) setTime(dir > 0 ? Math.min(...ts) : Math.max(...ts));
      return done();
    }
    case "p":
    case "s":
    case "r":
    case "a":
    case "t":
    case "u":
      // show the transform (or, with U, everything animated) of the selected layers
      for (const l of selLayers()) {
        M.open.add(l.id);
        M.open.add(`${l.id}/xf`);
        if (k === "u") for (const g of ["masks", "fx", "shapes", "text"]) M.open.add(`${l.id}/${g}`);
      }
      changed("doc");
      return done();
    case "e":
      // the properties with an expression (EE in After Effects)
      for (const l of selLayers()) {
        M.open.add(l.id);
        for (const { path } of withExpr(l)) {
          const [kind, id] = path.split(":");
          if (kind === "xf") M.open.add(`${l.id}/xf`);
          if (kind === "fx") (M.open.add(`${l.id}/fx`), M.open.add(`${l.id}/fx/${id}`));
          if (kind === "mask") (M.open.add(`${l.id}/masks`), M.open.add(`${l.id}/mk/${id}`));
          if (kind === "shape") (M.open.add(`${l.id}/shapes`), M.open.add(`${l.id}/sh/${id}`));
          if (kind === "ta") (M.open.add(`${l.id}/text`), M.open.add(`${l.id}/ta/${id}`));
          if (kind === "tp") (M.open.add(`${l.id}/text`), M.open.add(`${l.id}/tp`));
        }
      }
      changed("doc");
      return done();
    case "m":
      if (primary()) {
        M.open.add(primary()!.id);
        M.open.add(`${primary()!.id}/masks`);
        changed("doc");
      }
      return done();
  }
  return false;
}

let spaceAt = 0;
/** Space released: a short press plays or stops; a long one was a pan. */
export function keyUpMotion(e: KeyboardEvent) {
  if (e.key !== " ") return;
  setSpace(false);
  if (performance.now() - spaceAt < 250) togglePlay();
}


/** Every property of a layer with an expression. */
function withExpr(l: Layer): { path: string }[] {
  const out: { path: string }[] = [];
  const add = (path: string, p: { expr?: string } | undefined) => p?.expr !== undefined && out.push({ path });
  for (const [k, p] of Object.entries(l.props)) add(`xf:${k}`, p);
  for (const e of l.fx) for (const [k, p] of Object.entries(e.params)) add(`fx:${e.id}:${k}`, p);
  for (const m of l.masks ?? []) for (const k of ["feather", "opacity", "expansion"]) add(`mask:${m.id}:${k}`, (m as unknown as Record<string, { expr?: string }>)[k]);
  for (const s of l.shapes ?? []) for (const [k, p] of Object.entries(s.params)) add(`shape:${s.id}:${k}`, p);
  for (const a of l.textAnims ?? []) for (const [k, p] of Object.entries(a.props)) add(`ta:${a.id}:${k}`, p);
  add("tp:first", l.textPath?.first);
  add("remap", l.remap);
  return out;
}
