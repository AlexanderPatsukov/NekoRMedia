import { open as openDialog } from "@tauri-apps/plugin-dialog";
// Effect Controls: Premiere-style property list with stopwatches, scrubbable values and a keyframe lane.
// Rows work on "prop refs", so transform properties and effect parameters share one code path.
import { BLEND_MODES } from "./gl";
import { AUDIO_FX, FX, REPAIR_FX, TRANSITIONS, fxDef, isAudioFx, newEffect, type ParamDef } from "./fx";
import { dspUnavailable, repairState } from "./audiofx";
import { DSP_TYPES } from "./audiodsp";
import { getLang, t, type I18nKey } from "./i18n";
import { PROP_DEFS, addOrRemoveOn, ensureProp, evalProp, setOn, sortKeys, toggleOn } from "./keyframes";
import type { Clip, Effect, Interp, Keyframe, Prop, PropName, TextStyle } from "./model";
import { clipEnd, clipLocal, localToTimeline } from "./model";
import { fitScale } from "./media";
import { pickColor } from "./monitor";
import { pause } from "./player";
import { S, commit, edit, emit, on, primaryClip, setTime, snapshot } from "./store";
import { natural } from "./transform";
import { ANIMS } from "./anims";
import { deleteUserPreset, presetLabel, presetsFor, saveUserPreset, type Preset } from "./presets";
import { dialog, field, h, icon, iconButton, scrub, select, showMenu, timecode, toast, type MenuItem } from "./ui";

let host: HTMLElement;
let list: HTMLElement;
let lane: HTMLCanvasElement;
let grid: HTMLElement;
let signature = "";
let updaters: (() => void)[] = [];

interface PropRef {
  id: string;
  get(): Prop | undefined;
  ensure(): Prop;
  defaults(): number[];
}
const rowEls = new Map<string, { row: HTMLElement; ref: PropRef }>();
/** the rows that show an effect's range (the lane draws it there, and it can be dragged) */
const rangeRows = new Map<HTMLElement, Effect>();

export function buildEffects(el: HTMLElement) {
  host = el;
  list = h("div", { class: "fx-list" });
  lane = h("canvas", { class: "fx-lane" });
  grid = h("div", { class: "fx-grid" }, list, h("div", { class: "fx-lane-col" }, lane));
  host.append(grid);
  lane.addEventListener("pointerdown", onLaneDown);
  lane.addEventListener("contextmenu", onLaneContext);
  new ResizeObserver(() => drawLane()).observe(grid);
  const refresh = () => render();
  on("selection", refresh);
  on("project", refresh);
  on("lang", () => {
    signature = "";
    render();
  });
  on("time", () => {
    for (const u of updaters) u();
    drawLane();
  });
  render();
}

const fxLabel = (type: string) => {
  const d = fxDef(type);
  return d ? (getLang() === "ru" ? d.labelRu : d.label) : type;
};
const paramLabel = (p: ParamDef) => (getLang() === "ru" ? p.labelRu : p.label);

function sig(c: Clip | undefined): string {
  if (S.selTx) {
    const tr = S.project.transitions?.find((x) => x.id === S.selTx);
    if (tr) return `tx/${tr.id}/${tr.kind}`;
  }
  if (!c) return "none";
  const animSig = (props: Record<string, Prop | undefined>) =>
    Object.entries(props)
      .map(([k, p]) => `${k}:${p?.anim ? p.keys.map((x) => x.id).join(",") : "-"}`)
      .join("|");
  const fx = (c.fx ?? []).map((e) => `${e.id}:${e.on}:${e.range ? "r" : ""}:${animSig(e.params)}`).join(";");
  return `${c.id}/${c.kind}/${c.uniformScale}/${animSig(c.props)}/${c.text ? "t" : ""}/${fx}`;
}

function render() {
  const c = primaryClip();
  const s = sig(c);
  if (s === signature) {
    for (const u of updaters) u();
    drawLane();
    return;
  }
  signature = s;
  updaters = [];
  rowEls.clear();
  rangeRows.clear();
  list.replaceChildren();
  if (s.startsWith("tx/")) {
    transitionSection();
    drawLane();
    return;
  }
  if (!c) {
    list.append(h("p", { class: "fx-none" }, t("fx.none")));
    drawLane();
    return;
  }
  list.append(
    h(
      "div",
      { class: "fx-clip" },
      h("span", { class: `swatch sw-${c.kind}` }),
      h("span", { class: "fx-clip-name" }, c.name),
      addEffectButton(c),
    ),
  );
  if (c.kind !== "audio") {
    section(t("fx.motion"), () => resetMotion(c), [presetButton(c, "motion")]);
    transformRow(c, "position", "prop.position");
    transformRow(c, "scale", "prop.scale");
    if (c.uniformScale === false) transformRow(c, "scaleWidth", "prop.scaleWidth");
    checkRow(t("prop.uniform"), c.uniformScale !== false, (v) =>
      edit(() => {
        c.uniformScale = v;
        if (v) delete c.props.scaleWidth;
        else {
          const sc = evalProp(ensureProp(c, "scale", [100]), clipLocal(c, S.time))[0];
          c.props.scaleWidth = { v: [sc], anim: false, keys: [] };
        }
      }),
    );
    transformRow(c, "rotation", "prop.rotation");
    transformRow(c, "anchor", "prop.anchor");
    section(t("fx.opacity"), () => edit(() => (c.props.opacity = { v: [100], anim: false, keys: [] })));
    transformRow(c, "opacity", "prop.opacity");
    plainRow(
      t("prop.blend"),
      select(
        BLEND_MODES.map((m) => [m, t(`blend.${m}` as I18nKey)]),
        c.blend ?? "normal",
        (v) => edit(() => (v === "normal" ? delete c.blend : (c.blend = v))),
      ),
    );
  } else {
    section(t("fx.audio"), () => edit(() => (c.props.volume = { v: [0], anim: false, keys: [] })));
    transformRow(c, "volume", "prop.volume");
  }
  section(t("fx.fades"), () => edit(() => ((c.fadeIn = 0), (c.fadeOut = 0))));
  plainRow(t("prop.fadeIn"), scrubFor(() => c.fadeIn ?? 0, (v) => (c.fadeIn = v), { step: 0.02, decimals: 2, min: 0, max: Math.max(0.1, c.dur), unit: " s" }));
  plainRow(t("prop.fadeOut"), scrubFor(() => c.fadeOut ?? 0, (v) => (c.fadeOut = v), { step: 0.02, decimals: 2, min: 0, max: Math.max(0.1, c.dur), unit: " s" }));
  if (c.kind === "video" || c.kind === "audio" || c.kind === "nest") {
    section(t("fx.time"), () => edit(() => setSpeed(c, 1)));
    plainRow(t("prop.speed"), scrubFor(() => c.speed * 100, (v) => setSpeed(c, v / 100), { step: 1, decimals: 0, min: 5, max: 1600, unit: "%" }));
  }
  if (c.kind === "text" && c.text) textSection(c, c.text);
  if (c.kind === "solid") {
    section(t("fx.solid"));
    plainRow(t("prop.color"), colorInput(c.color ?? "#ffffff", (v) => (c.color = v)));
  }
  for (const e of c.fx ?? []) effectSection(c, e);
  drawLane();
}

function addEffectButton(c: Clip): HTMLElement {
  const b = h("button", { class: "fx-add", title: t("fx.addEffect") }, icon("plus", 13), t("fx.addEffect"));
  b.addEventListener("click", () => {
    const r = b.getBoundingClientRect();
    const item = (d: (typeof FX)[number]) => ({
      label: getLang() === "ru" ? d.labelRu : d.label,
      checked: !!c.fx?.some((e) => e.type === d.type),
      run: () => applyEffect(c, d.type),
    });
    // audio effects come in groups: repair, tone, dynamics, space
    const groups = ["repair", "tone", "dynamics", "space"] as const;
    showMenu(
      r.left,
      r.bottom + 2,
      c.kind === "audio"
        ? groups.map((g) => ({ label: t(`fx.group.${g}` as I18nKey), sub: () => AUDIO_FX.filter((d) => d.group === g).map(item) }))
        : FX.map(item),
    );
  });
  return b;
}

/** One effect per type per clip (the shader and the exporter apply each type once, in a fixed order). */
export function applyEffect(c: Clip, type: string, values?: Record<string, number[]>) {
  if ((c.kind === "audio") !== isAudioFx(type)) return;
  edit(() => {
    c.fx ??= [];
    const existing = c.fx.find((e) => e.type === type);
    if (existing && values) {
      for (const [k, v] of Object.entries(values)) existing.params[k] = { v: v.slice(), anim: false, keys: [] };
      existing.on = true;
    } else if (!existing) c.fx.push(newEffect(type, values));
  });
  emit("selection");
}

/** Applies a preset to a clip: its values on the effect (added when missing), or its animation. */
export function applyPreset(c: Clip, p: Preset) {
  if (p.anim) {
    const a = ANIMS.find((x) => x.id === p.anim);
    if (!a || c.kind === "audio") return;
    edit(() => a.apply(c));
    emit("selection");
  } else if (p.values) applyEffect(c, p.type, p.values);
}

/** The current values of an effect's parameters (at the playhead), as a preset would store them. */
function valuesNow(c: Clip, e: Effect): Record<string, number[]> {
  const local = clipLocal(c, S.time);
  return Object.fromEntries(Object.entries(e.params).map(([k, p]) => [k, evalProp(p, local).slice()]));
}

/** The presets menu of an effect (or of the clip's motion): built-in, the user's own, save and delete. */
function presetButton(c: Clip, type: string, e?: Effect): HTMLElement {
  const b = iconButton("star", t("fx.presets"), () => {
    const r = b.getBoundingClientRect();
    const list = presetsFor(type);
    const items: MenuItem[] = list.map((p) => ({ label: presetLabel(p), hint: p.user ? t("fx.preset.mine") : undefined, run: () => applyPreset(c, p) }));
    if (!items.length) items.push({ label: t("fx.preset.none"), disabled: true });
    if (e) {
      items.push({ sep: true }, { label: t("fx.preset.save"), run: () => savePresetDialog(type, valuesNow(c, e)) });
      const mine = list.filter((p) => p.user);
      if (mine.length) items.push({ label: t("fx.preset.delete"), sub: () => mine.map((p) => ({ label: presetLabel(p), run: () => (deleteUserPreset(p.id), toast(t("fx.preset.deleted"))) })) });
    }
    showMenu(r.left, r.bottom + 2, items);
  });
  return b;
}

function savePresetDialog(type: string, values: Record<string, number[]>) {
  const name = h("input", { class: "inp", type: "text", placeholder: t("fx.preset.name") }) as HTMLInputElement;
  const save = () => {
    const n = name.value.trim();
    if (!n) return;
    saveUserPreset(type, n, values);
    toast(t("fx.preset.saved"));
    d.close();
  };
  name.addEventListener("keydown", (ev) => {
    ev.stopPropagation();
    if (ev.key === "Enter") save();
  });
  const ok = h("button", { class: "btn btn-primary", onclick: save }, t("dlg.ok"));
  const d = dialog(t("fx.preset.save"), field(t("fx.preset.name"), name), [h("button", { class: "btn", onclick: () => d.close() }, t("dlg.cancel")), ok]);
  setTimeout(() => name.focus(), 0);
}

// ------------------------------------------------------------ part of the clip

/** A first range for an effect: the sequence's In/Out on this clip, else 2 s from the playhead, else its middle. */
function defaultRange(c: Clip): [number, number] {
  const end = clipEnd(c);
  const io = S.project.inPoint,
    oo = S.project.outPoint;
  if (io != null && oo != null && oo > io && io < end && oo > c.start) return [clipLocal(c, Math.max(io, c.start)), clipLocal(c, Math.min(oo, end))];
  if (S.time >= c.start && S.time < end) {
    const a = Math.min(S.time, end - Math.min(2, c.dur));
    return [clipLocal(c, a), clipLocal(c, Math.min(end, a + 2))];
  }
  return [clipLocal(c, c.start + c.dur / 3), clipLocal(c, c.start + (c.dur * 2) / 3)];
}

/** The row with an effect's range: start and end (seconds from the clip's start) and buttons to set them. */
function rangeRow(c: Clip, e: Effect) {
  const fps = S.project.seq.fps;
  const head = () => clipLocal(c, c.start);
  const minLen = 1 / fps;
  const set = (i: 0 | 1, local: number) => {
    if (!e.range) return;
    if (i === 0) e.range[0] = Math.max(head(), Math.min(local, e.range[1] - minLen));
    else e.range[1] = Math.min(head() + c.dur, Math.max(local, e.range[0] + minLen));
  };
  const o = { step: 0.01, decimals: 2, min: 0, max: c.dur, unit: " s" };
  const from = scrubFor(() => (e.range?.[0] ?? 0) - head(), (v) => set(0, head() + v), o);
  const to = scrubFor(() => (e.range?.[1] ?? 0) - head(), (v) => set(1, head() + v), o);
  const atHead = (i: 0 | 1) => edit(() => set(i, clipLocal(c, Math.min(clipEnd(c), Math.max(c.start, S.time)))));
  const row = h(
    "div",
    { class: "fx-row fx-range" },
    h("span", { class: "stopwatch-sp" }),
    h("span", { class: "fx-name", title: t("fx.range.hint") }, t("fx.range")),
    h("div", { class: "fx-vals" }, from, h("span", { class: "fx-range-dash" }, "–"), to),
    h("div", { class: "kf-nav" }, iconButton("toStart", t("fx.range.start"), () => atHead(0), "ibtn-xs"), iconButton("toEnd", t("fx.range.end"), () => atHead(1), "ibtn-xs")),
  );
  rangeRows.set(row, e);
  list.append(row);
}

/** Speed change keeps the clip's source range, like Premiere's Speed/Duration. */
function setSpeed(c: Clip, speed: number) {
  const src = c.dur * c.speed;
  for (const p of S.project.clips.filter((x) => x.id === c.id || (c.link && x.link === c.link))) {
    p.speed = speed;
    p.dur = src / speed;
  }
}

function resetMotion(c: Clip) {
  edit(() => {
    const [w, h2] = natural(c);
    c.props.position = { v: [S.project.seq.width / 2, S.project.seq.height / 2], anim: false, keys: [] };
    c.props.scale = { v: [c.kind === "video" || c.kind === "image" ? fitScale(w, h2) : 100], anim: false, keys: [] };
    c.props.rotation = { v: [0], anim: false, keys: [] };
    delete c.props.anchor;
    delete c.props.scaleWidth;
    c.uniformScale = true;
  });
}

function section(title: string, onReset?: () => void, extra?: HTMLElement[]) {
  list.append(
    h(
      "div",
      { class: "fx-sec" },
      h("span", { class: "fx-sec-t" }, title),
      h("span", { class: "fx-sec-tools" }, ...(extra ?? []), onReset ? iconButton("reset", t("fx.reset"), onReset, "ibtn-sm") : null),
    ),
  );
}

function transformDefaults(c: Clip, name: PropName): number[] {
  const [w, h2] = natural(c);
  switch (name) {
    case "position":
      return [S.project.seq.width / 2, S.project.seq.height / 2];
    case "anchor":
      return [w / 2, h2 / 2];
    case "scale":
      return [100];
    case "scaleWidth":
      return [c.props.scale?.v[0] ?? 100];
    case "rotation":
      return [0];
    case "opacity":
      return [100];
    case "volume":
      return [0];
  }
}

function transformRow(c: Clip, name: PropName, label: I18nKey) {
  const ref: PropRef = {
    id: name,
    get: () => c.props[name],
    ensure: () => ensureProp(c, name, transformDefaults(c, name)),
    defaults: () => transformDefaults(c, name),
  };
  const d = PROP_DEFS[name];
  propRow(c, ref, t(label), { dims: d.dims, step: d.step, decimals: d.decimals, min: d.min, max: d.max, unit: d.unit });
}

function currentValue(c: Clip, ref: PropRef): number[] {
  const p = ref.get();
  if (!p) return ref.defaults();
  return evalProp(p, clipLocal(c, S.time));
}

interface NumDef {
  dims: number;
  step: number;
  decimals: number;
  min?: number;
  max?: number;
  unit?: string;
}

function propRow(c: Clip, ref: PropRef, label: string, def: NumDef) {
  const p = ref.get();
  const anim = !!p?.anim;
  const fps = S.project.seq.fps;
  const sw = h(
    "button",
    {
      class: `stopwatch${anim ? " on" : ""}`,
      title: t("kf.toggle"),
      "aria-pressed": anim,
      onclick: () => edit(() => toggleOn(ref.ensure(), c, S.time, fps)),
    },
    icon("clock", 13),
  );
  let before = "";
  const values = h("div", { class: "fx-vals" });
  const scrubs = Array.from({ length: def.dims }, (_, i) =>
    scrub({
      value: currentValue(c, ref)[i],
      step: def.step,
      decimals: def.decimals,
      min: def.min,
      max: def.max,
      unit: def.unit,
      onStart: () => {
        before = snapshot();
        if (S.playing) pause();
      },
      onInput: (v) => {
        const cur = currentValue(c, ref).slice();
        cur[i] = v;
        setOn(ref.ensure(), c, cur, S.time, fps);
        emit("project");
      },
      onEnd: () => commit(before),
    }),
  );
  values.append(...scrubs);
  const addBtn = h(
    "button",
    { class: "kf-add", title: t("kf.add"), onclick: () => edit(() => addOrRemoveOn(ref.ensure(), c, S.time, fps)) },
    icon("diamond", 11),
  );
  const nav = (dir: -1 | 1) => {
    const pp = ref.get();
    if (!pp?.anim) return;
    const now = clipLocal(c, S.time);
    const cand = dir < 0 ? [...pp.keys].reverse().find((k) => k.t < now - 1e-6) : pp.keys.find((k) => k.t > now + 1e-6);
    if (cand) {
      if (S.playing) pause();
      setTime(localToTimeline(c, cand.t));
    }
  };
  const navEl = anim
    ? h("div", { class: "kf-nav" }, iconButton("left", t("kf.prev"), () => nav(-1), "ibtn-xs"), addBtn, iconButton("right", t("kf.next"), () => nav(1), "ibtn-xs"))
    : h("div", { class: "kf-nav" });
  const row = h("div", { class: "fx-row" }, sw, h("span", { class: "fx-name", title: label }, label), values, navEl);
  updaters.push(() => {
    const v = currentValue(c, ref);
    scrubs.forEach((s, i) => s.set(v[i]));
    const pp = ref.get();
    const k = anim && pp ? pp.keys.find((x) => Math.abs(x.t - clipLocal(c, S.time)) < 0.5 / fps) : null;
    addBtn.classList.toggle("on", !!k);
    row.classList.toggle("dim", !(S.time >= c.start && S.time < clipEnd(c)));
  });
  rowEls.set(ref.id, { row, ref });
  list.append(row);
}

function effectSection(c: Clip, e: Effect) {
  const d = fxDef(e.type);
  if (!d) return;
  const eye = iconButton(e.on ? "eye" : "eyeOff", t("fx.toggle"), () => edit(() => (e.on = !e.on)), e.on ? "" : "off");
  const del = iconButton("trash", t("fx.remove"), () => edit(() => (c.fx = (c.fx ?? []).filter((x) => x !== e))));
  const part = iconButton("trim", e.range ? t("fx.range.off") : t("fx.range.on"), () => edit(() => (e.range ? delete e.range : (e.range = defaultRange(c)))), e.range ? "on" : "");
  const extra = [presetButton(c, e.type, e), part, eye, del];
  if (e.type === "chromakey") {
    extra.unshift(
      iconButton("pipette", t("fx.pipette"), () => {
        document.body.classList.add("picking");
        const onPick = (ev: PointerEvent) => {
          document.body.classList.remove("picking");
          window.removeEventListener("pointerdown", onPick, true);
          const target = ev.target as HTMLElement;
          if (!target.closest(".mon-wrap")) return;
          ev.stopPropagation();
          ev.preventDefault();
          const rgb = pickColor(ev.clientX, ev.clientY);
          if (rgb) edit(() => (e.params.key = { v: rgb, anim: false, keys: [] }));
        };
        window.addEventListener("pointerdown", onPick, true);
      }),
    );
  }
  section(fxLabel(e.type), () => edit(() => Object.assign(e, { params: newEffect(e.type).params })), extra);
  const hint = getLang() === "ru" ? d.hintRu : d.hint;
  if (hint) list.append(h("div", { class: "fx-hint" }, hint));
  if (e.range) rangeRow(c, e);
  if (REPAIR_FX.includes(e.type)) {
    // the copy with the repair effects is made in the background; the clip plays the original until then
    const note = h("div", { class: "fx-hint" });
    const show = () => {
      const st = e.on ? repairState(c) : "none";
      note.textContent = st === "pending" ? t("fx.repair.pending") : st === "error" ? t("fx.repair.error") : st === "ready" ? t("fx.repair.ready") : "";
      note.classList.toggle("err", st === "error");
      note.hidden = st === "none";
    };
    show();
    const timer = window.setInterval(() => (note.isConnected ? show() : clearInterval(timer)), 500);
    list.append(note);
  } else if (DSP_TYPES.includes(e.type) && dspUnavailable()) {
    list.append(h("div", { class: "fx-hint err" }, t("fx.dspUnavailable")));
  }
  if (e.type === "lut") {
    const name = e.data?.path ? e.data.path.split(/[\/]/).pop()! : t("lut.none");
    const pick = h("button", { class: "btn btn-sm", title: e.data?.path ?? "" }, icon("palette", 13), h("span", {}, name));
    pick.addEventListener("click", async () => {
      const f = (await openDialog({ filters: [{ name: "LUT", extensions: ["cube"] }] })) as string | null;
      if (f) edit(() => (e.data = { ...(e.data ?? {}), path: f }));
    });
    plainRow(t("lut.file"), pick);
  }
  for (const pd of d.params) {
    const ref: PropRef = {
      id: `fx:${e.id}:${pd.key}`,
      get: () => e.params[pd.key],
      ensure: () => (e.params[pd.key] ??= { v: pd.def.slice(), anim: false, keys: [] }),
      defaults: () => pd.def,
    };
    if (isAudioFx(e.type)) {
      // audio effects are static: a plain scrub, no stopwatch
      plainRow(
        paramLabel(pd),
        scrubFor(
          () => e.params[pd.key]?.v[0] ?? pd.def[0],
          (v) => (e.params[pd.key] = { v: [v], anim: false, keys: [] }),
          { step: pd.step, decimals: pd.decimals ?? 0, min: pd.min, max: pd.max, unit: pd.unit },
        ),
      );
    } else if (pd.kind === "color") {
      const toHex = (v: number[]) => "#" + v.slice(0, 3).map((x) => Math.round(x).toString(16).padStart(2, "0")).join("");
      const inp = colorInput(toHex(currentValue(c, ref)), (hex) => {
        const n = parseInt(hex.slice(1), 16);
        setOn(ref.ensure(), c, [(n >> 16) & 255, (n >> 8) & 255, n & 255], S.time, S.project.seq.fps);
      });
      updaters.push(() => {
        if (document.activeElement !== inp) inp.value = toHex(currentValue(c, ref));
      });
      plainRow(paramLabel(pd), inp);
    } else if (pd.kind === "bool") {
      checkRow(paramLabel(pd), currentValue(c, ref)[0] > 0.5, (v) => edit(() => setOn(ref.ensure(), c, [v ? 1 : 0], S.time, S.project.seq.fps)));
    } else {
      propRow(c, ref, paramLabel(pd), { dims: 1, step: pd.step, decimals: pd.decimals ?? 0, min: pd.min, max: pd.max, unit: pd.unit });
    }
  }
}

function transitionSection() {
  const tr = S.project.transitions?.find((x) => x.id === S.selTx);
  if (!tr) return;
  list.append(h("div", { class: "fx-clip" }, icon("transition", 13), h("span", { class: "fx-clip-name" }, t("tx.title"))));
  section(t("tx.title"));
  plainRow(
    t("tx.kind"),
    select(TRANSITIONS.map((x) => [x.kind, getLang() === "ru" ? x.labelRu : x.label]), tr.kind, (v) => edit(() => (tr.kind = v))),
  );
  plainRow(t("tx.duration"), scrubFor(() => tr.dur, (v) => (tr.dur = v), { step: 0.02, decimals: 2, min: 0.05, max: 10, unit: " s" }));
  const del = h("button", { class: "btn btn-sm", onclick: () => deleteSelectedTransition() }, icon("trash", 13), t("tx.delete"));
  list.append(h("div", { class: "fx-row fx-actions" }, del));
}

export function deleteSelectedTransition(): boolean {
  if (!S.selTx) return false;
  const id = S.selTx;
  edit(() => (S.project.transitions = (S.project.transitions ?? []).filter((x) => x.id !== id)));
  S.selTx = null;
  emit("selection");
  return true;
}

function plainRow(label: string, control: HTMLElement) {
  list.append(h("div", { class: "fx-row" }, h("span", { class: "stopwatch-sp" }), h("span", { class: "fx-name", title: label }, label), h("div", { class: "fx-vals" }, control), h("div", { class: "kf-nav" })));
}

function checkRow(label: string, value: boolean, onChange: (v: boolean) => void) {
  const cb = h("input", { type: "checkbox", class: "chk", checked: value, onchange: () => onChange(cb.checked) }) as HTMLInputElement;
  list.append(h("label", { class: "fx-row fx-check" }, h("span", { class: "stopwatch-sp" }), cb, h("span", { class: "fx-name" }, label)));
}

function scrubFor(get: () => number, set: (v: number) => void, o: { step: number; decimals: number; min?: number; max?: number; unit?: string }) {
  let before = "";
  const s = scrub({
    value: get(),
    ...o,
    onStart: () => (before = snapshot()),
    onInput: (v) => {
      set(v);
      emit("project");
    },
    onEnd: () => commit(before),
  });
  updaters.push(() => s.set(get()));
  return s;
}

function colorInput(value: string, set: (v: string) => void): HTMLInputElement {
  let before = "";
  const inp = h("input", { type: "color", class: "color", value }) as HTMLInputElement;
  inp.addEventListener("focus", () => (before = snapshot()));
  inp.addEventListener("input", () => {
    set(inp.value);
    emit("project");
  });
  inp.addEventListener("change", () => commit(before));
  return inp;
}

function textSection(c: Clip, s: TextStyle) {
  section(t("fx.text"));
  let before = "";
  const ta = h("textarea", { class: "fx-textarea", rows: 3, spellcheck: false }, s.content) as HTMLTextAreaElement;
  ta.addEventListener("focus", () => (before = snapshot()));
  ta.addEventListener("input", () => {
    s.content = ta.value;
    c.name = ta.value.split("\n")[0].slice(0, 40) || "Text";
    emit("project");
  });
  ta.addEventListener("blur", () => commit(before));
  ta.addEventListener("keydown", (e) => e.stopPropagation());
  list.append(h("div", { class: "fx-text" }, ta));
  const fonts = ["Inter Variable", "Segoe UI", "Arial", "Impact", "Georgia", "Consolas", "Comic Sans MS", "Bahnschrift", "Times New Roman", "Trebuchet MS"];
  plainRow(t("text.font"), select(fonts.map((f) => [f, f]), s.font, (v) => edit(() => (s.font = v))));
  plainRow(t("text.size"), scrubFor(() => s.size, (v) => (s.size = v), { step: 1, decimals: 0, min: 4, max: 2000, unit: " px" }));
  plainRow(t("text.weight"), select([["400", "Regular"], ["600", "Semibold"], ["700", "Bold"], ["800", "Extra bold"], ["900", "Black"]], String(s.weight), (v) => edit(() => (s.weight = parseInt(v)))));
  plainRow(t("text.fill"), colorInput(s.color, (v) => (s.color = v)));
  const stroke = h("div", { class: "fx-pair" }, colorInput(s.strokeColor, (v) => (s.strokeColor = v)), scrubFor(() => s.strokeWidth, (v) => (s.strokeWidth = v), { step: 0.5, decimals: 1, min: 0, max: 200, unit: " px" }));
  plainRow(t("text.stroke"), stroke);
  const bg = h("div", { class: "fx-pair" }, colorInput(s.bgColor, (v) => (s.bgColor = v)), scrubFor(() => s.bgOpacity, (v) => (s.bgOpacity = v), { step: 1, decimals: 0, min: 0, max: 100, unit: "%" }));
  plainRow(t("text.background"), bg);
  const al = (a: TextStyle["align"], ic: "alignLeft" | "alignCenter" | "alignRight") => iconButton(ic, a, () => edit(() => (s.align = a)), s.align === a ? "on" : "");
  plainRow(t("text.align"), h("div", { class: "fx-pair" }, al("left", "alignLeft"), al("center", "alignCenter"), al("right", "alignRight")));
  checkRow(t("text.shadow"), s.shadow, (v) => {
    edit(() => (s.shadow = v));
    emit("selection");
  });
  if (s.shadow) {
    const sh = h(
      "div",
      { class: "fx-pair" },
      colorInput(s.shadowColor ?? "#000000", (v) => (s.shadowColor = v)),
      scrubFor(() => s.shadowBlur ?? 12, (v) => (s.shadowBlur = v), { step: 1, decimals: 0, min: 0, max: 100, unit: "%" }),
      scrubFor(() => s.shadowDist ?? 4, (v) => (s.shadowDist = v), { step: 0.5, decimals: 1, min: 0, max: 50, unit: "%" }),
    );
    plainRow(t("text.shadowLook"), sh);
  }
  // looks that read at thumbnail size
  section(t("text.fx"));
  plainRow(
    t("text.preset"),
    select(
      [["", "—"], ...TEXT_LOOKS.map((l) => [l.id, t(`look.${l.id}` as I18nKey)] as [string, string])],
      "",
      (v) => {
        const look = TEXT_LOOKS.find((l) => l.id === v);
        if (!look) return;
        edit(() => Object.assign(s, NO_FX, look.style));
        emit("selection");
      },
    ),
  );
  const gradOn = h("input", { type: "checkbox", class: "chk", checked: !!s.color2 }) as HTMLInputElement;
  gradOn.addEventListener("change", () => edit(() => (s.color2 = gradOn.checked ? s.color2 || "#ffb000" : "")));
  plainRow(t("text.gradient"), h("div", { class: "fx-pair" }, gradOn, colorInput(s.color2 || "#ffb000", (v) => (s.color2 = v))));
  plainRow(t("text.stroke2"), h("div", { class: "fx-pair" }, colorInput(s.stroke2Color ?? "#000000", (v) => (s.stroke2Color = v)), scrubFor(() => s.stroke2Width ?? 0, (v) => (s.stroke2Width = v), { step: 0.5, decimals: 1, min: 0, max: 200, unit: " px" })));
  plainRow(t("text.glow"), h("div", { class: "fx-pair" }, colorInput(s.glowColor ?? "#ffd400", (v) => (s.glowColor = v)), scrubFor(() => s.glow ?? 0, (v) => (s.glow = v), { step: 1, decimals: 0, min: 0, max: 300, unit: " px" })));
}

const NO_FX: Partial<TextStyle> = { color2: "", stroke2Width: 0, glow: 0, shadow: false, shadowBlur: 12, shadowDist: 4, shadowColor: "#000000", bgOpacity: 0 };
/** One-click text looks; the size-relative values scale with the font. */
const TEXT_LOOKS: { id: string; style: Partial<TextStyle> }[] = [
  { id: "punch", style: { color: "#ffffff", weight: 900, strokeColor: "#000000", strokeWidth: 10, shadow: true, shadowBlur: 0, shadowDist: 7, shadowColor: "#000000" } },
  { id: "double", style: { color: "#ffe600", weight: 900, strokeColor: "#000000", strokeWidth: 8, stroke2Color: "#ffffff", stroke2Width: 8 } },
  { id: "gold", style: { color: "#fff6b0", color2: "#e08a00", weight: 900, strokeColor: "#3a1d00", strokeWidth: 6, shadow: true, shadowBlur: 10, shadowDist: 5 } },
  { id: "neon", style: { color: "#ffffff", weight: 800, strokeColor: "#ff2bd6", strokeWidth: 3, glow: 40, glowColor: "#ff2bd6" } },
  { id: "fire", style: { color: "#ffef5a", color2: "#ff3b00", weight: 900, strokeColor: "#000000", strokeWidth: 6, glow: 30, glowColor: "#ff5a00" } },
  { id: "ice", style: { color: "#ffffff", color2: "#5ac8ff", weight: 900, strokeColor: "#002a4a", strokeWidth: 6, glow: 24, glowColor: "#5ac8ff" } },
  { id: "label", style: { color: "#ffffff", weight: 800, strokeWidth: 0, bgColor: "#e5202e", bgOpacity: 100, bgPad: 24 } },
];

// ------------------------------------------------------------ keyframe lane

const LANE_PAD = 8;

/** Same format as the timeline ruler: HH:MM:SS for whole-second steps, full timecode below a second. */
function shortTc(sec: number, step: number): string {
  if (step < 1) return timecode(sec, S.project.seq.fps);
  const s = Math.round(sec);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
}

function laneGeom(c: Clip) {
  const w = lane.clientWidth;
  return {
    w,
    x: (time: number) => LANE_PAD + ((time - c.start) / Math.max(1e-6, c.dur)) * (w - LANE_PAD * 2),
    time: (x: number) => c.start + ((x - LANE_PAD) / Math.max(1, w - LANE_PAD * 2)) * c.dur,
  };
}

function rowCenter(id: string): number | null {
  const r = rowEls.get(id);
  if (!r) return null;
  return r.row.offsetTop + r.row.offsetHeight / 2;
}

function drawShape(ctx: CanvasRenderingContext2D, x: number, y: number, k: Keyframe, sel: boolean) {
  const r = 5;
  ctx.fillStyle = sel ? "#2d8ceb" : "#d4d4d4";
  ctx.strokeStyle = sel ? "#bfe0ff" : "#111";
  ctx.lineWidth = 1;
  ctx.beginPath();
  const inEase = k.interp === "ease" || k.interp === "easeIn";
  const outEase = k.interp === "ease" || k.interp === "easeOut";
  if (k.interp === "hold") {
    ctx.rect(x - r + 1, y - r + 1, r * 2 - 2, r * 2 - 2);
  } else {
    ctx.moveTo(x, y - r);
    if (inEase) {
      ctx.lineTo(x - r, y - r);
      ctx.lineTo(x - 2, y);
      ctx.lineTo(x - r, y + r);
    } else {
      ctx.lineTo(x - r, y);
    }
    ctx.lineTo(x, y + r);
    if (outEase) {
      ctx.lineTo(x + r, y + r);
      ctx.lineTo(x + 2, y);
      ctx.lineTo(x + r, y - r);
    } else {
      ctx.lineTo(x + r, y);
    }
    ctx.closePath();
  }
  ctx.fill();
  ctx.stroke();
}

function drawLane() {
  if (!lane) return;
  const dpr = devicePixelRatio || 1;
  const w = lane.parentElement!.clientWidth;
  const hgt = Math.max(list.scrollHeight, grid.clientHeight);
  if (lane.width !== Math.round(w * dpr) || lane.height !== Math.round(hgt * dpr)) {
    lane.width = Math.round(w * dpr);
    lane.height = Math.round(hgt * dpr);
    lane.style.width = `${w}px`;
    lane.style.height = `${hgt}px`;
  }
  const ctx = lane.getContext("2d")!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = "#161616";
  ctx.fillRect(0, 0, w, hgt);
  const c = primaryClip();
  if (!c || S.selTx) return;
  const g = laneGeom(c);
  ctx.fillStyle = "#262626";
  ctx.fillRect(LANE_PAD, 0, w - LANE_PAD * 2, hgt);
  ctx.fillStyle = "#3c3c3c";
  ctx.fillRect(LANE_PAD, 0, 1, hgt);
  ctx.fillRect(w - LANE_PAD - 1, 0, 1, hgt);
  const band = (list.querySelector(".fx-clip") as HTMLElement | null)?.offsetHeight ?? 30;
  ctx.fillStyle = "#202020";
  ctx.fillRect(0, 0, w, band);
  ctx.fillStyle = "#333";
  ctx.fillRect(0, band - 1, w, 1);
  const steps = [1 / S.project.seq.fps, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 120, 300];
  const pxPerSec = (w - LANE_PAD * 2) / Math.max(1e-6, c.dur);
  const major = steps.find((s) => s * pxPerSec >= 64) ?? 600;
  ctx.font = '10px "Inter Variable", sans-serif';
  ctx.textBaseline = "top";
  for (let tt = 0; tt <= c.dur + 1e-6; tt += major) {
    const x = Math.round(g.x(c.start + tt)) + 0.5;
    ctx.fillStyle = "#6a6a6a";
    ctx.fillRect(x - 0.5, band - 7, 1, 6);
    ctx.fillStyle = "#8c8c8c";
    const label = shortTc(c.in / (c.speed || 1) + tt, major);
    if (x + 3 + ctx.measureText(label).width <= w - LANE_PAD) ctx.fillText(label, x + 3, 4);
  }
  // fade ramps across the top of the lane
  for (const [id, { row, ref }] of rowEls) {
    const y = row.offsetTop + row.offsetHeight - 0.5;
    ctx.fillStyle = "#2c2c2c";
    ctx.fillRect(0, y, w, 1);
    const p = ref.get();
    if (!p?.anim || !p.keys.length) continue;
    const cy = rowCenter(id)!;
    ctx.strokeStyle = "#3a3a3a";
    ctx.beginPath();
    ctx.moveTo(g.x(localToTimeline(c, p.keys[0].t)), cy);
    ctx.lineTo(g.x(localToTimeline(c, p.keys[p.keys.length - 1].t)), cy);
    ctx.stroke();
    for (const k of p.keys) drawShape(ctx, g.x(localToTimeline(c, k.t)), cy, k, S.selKeys.some((s) => s.keyId === k.id));
  }
  // effects on a part of the clip: the part on the range row, the rest of its rows shaded
  for (const [row, e] of rangeRows) {
    if (!e.range || !row.isConnected) continue;
    const x0 = g.x(localToTimeline(c, e.range[0])),
      x1 = g.x(localToTimeline(c, e.range[1]));
    ctx.fillStyle = "rgba(0, 0, 0, 0.35)";
    for (const [id, r] of rowEls) {
      if (!id.startsWith(`fx:${e.id}:`)) continue;
      ctx.fillRect(LANE_PAD, r.row.offsetTop, Math.max(0, x0 - LANE_PAD), r.row.offsetHeight);
      ctx.fillRect(x1, r.row.offsetTop, Math.max(0, w - LANE_PAD - x1), r.row.offsetHeight);
    }
    const cy = row.offsetTop + row.offsetHeight / 2;
    ctx.fillStyle = "rgba(45, 140, 235, 0.35)";
    ctx.fillRect(x0, cy - 6, Math.max(1, x1 - x0), 12);
    ctx.fillStyle = "#2d8ceb";
    ctx.fillRect(x0 - 1, cy - 8, 3, 16);
    ctx.fillRect(x1 - 2, cy - 8, 3, 16);
  }
  const px = Math.round(g.x(S.time)) + 0.5;
  if (px >= 0 && px <= w) {
    ctx.strokeStyle = "#2d8ceb";
    ctx.beginPath();
    ctx.moveTo(px, band - 8);
    ctx.lineTo(px, hgt);
    ctx.stroke();
    ctx.fillStyle = "#2d8ceb";
    ctx.beginPath();
    ctx.moveTo(px - 5, band - 16);
    ctx.lineTo(px + 5, band - 16);
    ctx.lineTo(px + 5, band - 11);
    ctx.lineTo(px, band - 6);
    ctx.lineTo(px - 5, band - 11);
    ctx.closePath();
    ctx.fill();
  }
}

/** Drags an effect's range on its lane row: an edge, or the whole part. False when the press is not on one. */
function rangeDrag(ev: PointerEvent, c: Clip, x: number, y: number): boolean {
  const g = laneGeom(c);
  for (const [row, e] of rangeRows) {
    const range = e.range;
    if (!range || y < row.offsetTop || y > row.offsetTop + row.offsetHeight) continue;
    const x0 = g.x(localToTimeline(c, range[0])),
      x1 = g.x(localToTimeline(c, range[1]));
    const mode = Math.abs(x - x0) <= 6 ? 0 : Math.abs(x - x1) <= 6 ? 1 : x > x0 && x < x1 ? 2 : -1;
    if (mode < 0) return false;
    lane.setPointerCapture(ev.pointerId);
    const before = snapshot();
    const fps = S.project.seq.fps;
    const head = clipLocal(c, c.start),
      tail = head + c.dur;
    const [a0, b0] = range;
    const r = lane.getBoundingClientRect();
    const move = (m: PointerEvent) => {
      let d = ((m.clientX - r.left - x) / Math.max(1, g.w - LANE_PAD * 2)) * c.dur;
      // snaps to the playhead
      const ph = clipLocal(c, S.time);
      const edge = mode === 1 ? b0 : a0;
      if (Math.abs((edge + d - ph) * ((g.w - LANE_PAD * 2) / c.dur)) < 6) d = ph - edge;
      const q = (v: number) => Math.round(v * fps) / fps;
      if (mode === 0) range[0] = Math.max(head, Math.min(q(a0 + d), range[1] - 1 / fps));
      else if (mode === 1) range[1] = Math.min(tail, Math.max(q(b0 + d), range[0] + 1 / fps));
      else {
        d = Math.max(head - a0, Math.min(tail - b0, d));
        range[0] = q(a0 + d);
        range[1] = q(b0 + d);
      }
      emit("project");
    };
    const up = () => {
      lane.removeEventListener("pointermove", move);
      lane.removeEventListener("pointerup", up);
      commit(before);
    };
    lane.addEventListener("pointermove", move);
    lane.addEventListener("pointerup", up);
    return true;
  }
  return false;
}

/** Prop of a clip by row id ("position" or "fx:<effectId>:<param>"). */
function propById(c: Clip, id: string): Prop | undefined {
  if (id.startsWith("fx:")) {
    const [, eid, key] = id.split(":");
    return c.fx?.find((e) => e.id === eid)?.params[key];
  }
  return c.props[id as PropName];
}

function keyAtPoint(c: Clip, x: number, y: number): { id: string; key: Keyframe } | null {
  const g = laneGeom(c);
  for (const [id, { ref }] of rowEls) {
    const p = ref.get();
    if (!p?.anim) continue;
    const cy = rowCenter(id)!;
    if (Math.abs(y - cy) > 9) continue;
    for (const k of p.keys) if (Math.abs(g.x(localToTimeline(c, k.t)) - x) <= 7) return { id, key: k };
  }
  return null;
}

function onLaneDown(e: PointerEvent) {
  const c = primaryClip();
  if (!c || e.button !== 0 || S.selTx) return;
  const r = lane.getBoundingClientRect();
  const x = e.clientX - r.left,
    y = e.clientY - r.top;
  const g = laneGeom(c);
  if (rangeDrag(e, c, x, y)) return;
  const hit = keyAtPoint(c, x, y);
  lane.setPointerCapture(e.pointerId);
  if (!hit) {
    S.selKeys = [];
    if (S.playing) pause();
    const scrubTo = (cx: number) => setTime(Math.min(clipEnd(c) - 1 / S.project.seq.fps, Math.max(c.start, g.time(cx))));
    scrubTo(x);
    const move = (ev: PointerEvent) => scrubTo(ev.clientX - r.left);
    const up = () => {
      lane.removeEventListener("pointermove", move);
      lane.removeEventListener("pointerup", up);
    };
    lane.addEventListener("pointermove", move);
    lane.addEventListener("pointerup", up);
    emit("selection");
    return;
  }
  const already = S.selKeys.some((s) => s.keyId === hit.key.id);
  if (e.shiftKey || e.ctrlKey) {
    if (already) S.selKeys = S.selKeys.filter((s) => s.keyId !== hit.key.id);
    else S.selKeys.push({ clipId: c.id, prop: hit.id, keyId: hit.key.id });
  } else if (!already) S.selKeys = [{ clipId: c.id, prop: hit.id, keyId: hit.key.id }];
  drawLane();
  emit("view");
  const before = snapshot();
  const fps = S.project.seq.fps;
  const sel = selectedKeyObjects(c);
  const orig = new Map(sel.map((s) => [s.key.id, s.key.t]));
  const x0 = x;
  let moved = false;
  const move = (ev: PointerEvent) => {
    const dx = ev.clientX - r.left - x0;
    if (!moved && Math.abs(dx) < 3) return;
    moved = true;
    let dt = (dx / Math.max(1, g.w - LANE_PAD * 2)) * c.dur;
    const grabbedT = orig.get(hit.key.id)! + dt;
    const ph = clipLocal(c, S.time);
    if (Math.abs((grabbedT - ph) * (g.w / c.dur)) < 6) dt = ph - orig.get(hit.key.id)!;
    for (const s of sel) s.key.t = Math.round((orig.get(s.key.id)! + dt) * fps) / fps;
    drawLane();
  };
  const up = () => {
    lane.removeEventListener("pointermove", move);
    lane.removeEventListener("pointerup", up);
    if (moved) {
      for (const s of sel) {
        const p = propById(c, s.id)!;
        p.keys = p.keys.filter((k) => k === s.key || Math.abs(k.t - s.key.t) > 0.5 / fps || sel.some((o) => o.key === k));
        sortKeys(p);
      }
      commit(before);
    }
  };
  lane.addEventListener("pointermove", move);
  lane.addEventListener("pointerup", up);
}

function selectedKeyObjects(c: Clip): { id: string; key: Keyframe }[] {
  const out: { id: string; key: Keyframe }[] = [];
  for (const s of S.selKeys) {
    if (s.clipId !== c.id) continue;
    const k = propById(c, s.prop)?.keys.find((x) => x.id === s.keyId);
    if (k) out.push({ id: s.prop, key: k });
  }
  return out;
}

export function setSelectedInterp(interp: Interp) {
  const c = primaryClip();
  if (!c) return;
  edit(() => {
    for (const s of selectedKeyObjects(c)) s.key.interp = interp;
  });
}

export function deleteSelectedKeys(): boolean {
  const c = primaryClip();
  if (!c || !S.selKeys.length) return false;
  edit(() => {
    for (const s of selectedKeyObjects(c)) {
      const p = propById(c, s.id)!;
      p.keys = p.keys.filter((k) => k !== s.key);
      if (p.keys.length === 0) {
        p.anim = false;
        p.v = s.key.v.slice();
      }
    }
    S.selKeys = [];
  });
  return true;
}

function onLaneContext(e: MouseEvent) {
  e.preventDefault();
  const c = primaryClip();
  if (!c) return;
  const r = lane.getBoundingClientRect();
  const hit = keyAtPoint(c, e.clientX - r.left, e.clientY - r.top);
  if (!hit) return;
  if (!S.selKeys.some((s) => s.keyId === hit.key.id)) S.selKeys = [{ clipId: c.id, prop: hit.id, keyId: hit.key.id }];
  drawLane();
  const cur = hit.key.interp;
  showMenu(e.clientX, e.clientY, [
    { label: t("kf.linear"), checked: cur === "linear", run: () => setSelectedInterp("linear") },
    { label: t("kf.ease"), shortcut: "F9", checked: cur === "ease", run: () => setSelectedInterp("ease") },
    { label: t("kf.easeIn"), shortcut: "Shift+F9", checked: cur === "easeIn", run: () => setSelectedInterp("easeIn") },
    { label: t("kf.easeOut"), shortcut: "Ctrl+Shift+F9", checked: cur === "easeOut", run: () => setSelectedInterp("easeOut") },
    { label: t("kf.hold"), checked: cur === "hold", run: () => setSelectedInterp("hold") },
    { sep: true },
    { label: t("kf.delete"), shortcut: "Del", run: () => deleteSelectedKeys() },
  ]);
}

export { field };
