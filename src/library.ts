// Effects library: video effects, the clip's motion, audio effects and fades, transitions. An effect's presets (colour
// looks, reveals, animations, saved settings) sit under it. Drag an item onto a clip (or onto a cut, for transitions)
// or double-click to apply to the selection.
import { AUDIO_FX, DEFAULT_TRANSITION, FX, TRANSITIONS, type FxDef } from "./fx";
import { applyEffect, applyPreset } from "./effects";
import { presetById, presetLabel, presetsFor } from "./presets";
import { getLang, t } from "./i18n";
import type { Clip, Transition } from "./model";
import { clipEnd, uid } from "./model";
import { S, edit, emit, linkedOf, on, selectedClips, trackById } from "./store";
import { libraryDrop, libraryHover, libraryLeave, timelineRect } from "./timeline";
import { neighbor } from "./tools";
import { h, icon, toast, type IconName } from "./ui";

/** fx: an effect; preset: one of its presets; motion: the clip's motion (holds its animation presets); tx; fade */
export type LibKind = "fx" | "preset" | "motion" | "tx" | "fade";
export interface LibItem {
  kind: LibKind;
  id: string;
  label: string;
  icon: IconName;
  /** works on audio clips (a video clip's linked audio when dropped on it) */
  audio?: boolean;
  /** presets under it */
  children?: LibItem[];
}

const ru = () => getLang() === "ru";

/** an effect with its presets under it */
function fxItem(d: FxDef, audio: boolean): LibItem {
  const children = presetsFor(d.type).map<LibItem>((p) => ({ kind: "preset", id: p.id, label: presetLabel(p), icon: p.anim ? "wand" : p.user ? "star" : "palette", audio }));
  return { kind: "fx", id: d.type, label: ru() ? d.labelRu : d.label, icon: d.icon as IconName, audio, children };
}

function items(): { folder: string; list: LibItem[] }[] {
  const motion = presetsFor("motion").map<LibItem>((p) => ({ kind: "preset", id: p.id, label: presetLabel(p), icon: "wand" }));
  return [
    { folder: t("lib.video"), list: [{ kind: "motion", id: "motion", label: t("lib.motion"), icon: "move", children: motion }, ...FX.map((d) => fxItem(d, false))] },
    { folder: t("lib.transitions"), list: TRANSITIONS.map((x) => ({ kind: "tx", id: x.kind, label: ru() ? x.labelRu : x.label, icon: "transition" })) },
    {
      folder: t("lib.audio"),
      list: [
        { kind: "fade", id: "in", label: t("lib.fadeIn"), icon: "volume" },
        { kind: "fade", id: "out", label: t("lib.fadeOut"), icon: "volume" },
        { kind: "fade", id: "both", label: t("lib.fadeBoth"), icon: "volume" },
        ...AUDIO_FX.map((d) => fxItem(d, true)),
      ],
    },
  ];
}

let listEl: HTMLElement;
let query = "";
const collapsed = new Set<string>();
/** items whose presets are shown */
const expanded = new Set<string>();

export function buildLibrary(host: HTMLElement) {
  const search = h("input", { class: "bin-search", type: "search", placeholder: t("bin.search"), "aria-label": t("bin.search") }) as HTMLInputElement;
  search.addEventListener("input", () => {
    query = search.value.toLowerCase();
    render();
  });
  search.addEventListener("keydown", (e) => e.stopPropagation());
  listEl = h("div", { class: "lib-list" });
  host.append(h("div", { class: "bin-tools" }, h("div", { class: "bin-search-wrap" }, icon("search", 13), search)), listEl, h("div", { class: "bin-foot" }, t("lib.hint")));
  on("lang", () => {
    search.placeholder = t("bin.search");
    render();
  });
  render();
}

function render() {
  listEl.replaceChildren();
  const hit = (i: LibItem) => i.label.toLowerCase().includes(query);
  for (const f of items()) {
    const list = f.list.filter((i) => !query || hit(i) || i.children?.some(hit));
    if (!list.length) continue;
    const open = query !== "" || !collapsed.has(f.folder);
    const head = h(
      "button",
      { class: "lib-folder", "aria-expanded": open, onclick: () => (collapsed.has(f.folder) ? collapsed.delete(f.folder) : collapsed.add(f.folder), render()) },
      icon(open ? "chevronDown" : "chevronRight", 13),
      h("span", {}, f.folder),
      h("span", { class: "lib-count" }, String(list.length)),
    );
    listEl.append(head);
    if (!open) continue;
    for (const it of list) {
      const key = `${it.kind}:${it.id}`;
      // a search that matches a preset shows it under its effect
      const subs = it.children?.filter((c) => !query || hit(c) || hit(it)) ?? [];
      const showSubs = subs.length > 0 && (expanded.has(key) || (query !== "" && it.children!.some(hit)));
      const toggle = () => (expanded.has(key) ? expanded.delete(key) : expanded.add(key), render());
      const chev = it.children?.length
        ? h("span", { class: "lib-chev", title: t("fx.presets"), onpointerdown: (e: PointerEvent) => e.stopPropagation(), onclick: toggle }, icon(showSubs ? "chevronDown" : "chevronRight", 12))
        : null;
      listEl.append(itemEl(it, chev, it.kind === "motion" ? toggle : undefined));
      if (showSubs) for (const c of subs) listEl.append(itemEl(c, null, undefined, true));
    }
  }
}

function itemEl(it: LibItem, chev: HTMLElement | null, open?: () => void, sub = false): HTMLElement {
  const el = h("div", { class: `lib-item${sub ? " lib-sub" : ""}`, tabindex: 0, title: open ? "" : t("lib.itemHint") }, chev, icon(it.icon, 14), h("span", {}, it.label));
  // the motion folder applies nothing itself: it opens
  if (!open) el.addEventListener("pointerdown", (e) => onItemDown(e, it));
  el.addEventListener("dblclick", () => (open ? open() : applyToSelection(it)));
  el.addEventListener("keydown", (e) => {
    if (e.key === "Enter") open ? open() : applyToSelection(it);
  });
  return el;
}

function onItemDown(e: PointerEvent, it: LibItem) {
  if (e.button !== 0) return;
  const sx = e.clientX,
    sy = e.clientY;
  let chip: HTMLElement | null = null;
  const inside = (ev: PointerEvent) => {
    const r = timelineRect();
    return ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom;
  };
  const move = (ev: PointerEvent) => {
    if (!chip && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 5) return;
    if (!chip) {
      chip = h("div", { class: "drag-chip" }, icon(it.icon, 14), h("span", {}, it.label));
      document.body.append(chip);
      document.body.classList.add("dragging");
    }
    chip.style.transform = `translate(${ev.clientX + 12}px, ${ev.clientY + 8}px)`;
    if (inside(ev)) libraryHover(ev.clientX, ev.clientY, it);
    else libraryLeave();
  };
  const up = (ev: PointerEvent) => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    document.body.classList.remove("dragging");
    if (chip) {
      chip.remove();
      if (inside(ev)) libraryDrop(ev.clientX, ev.clientY, it);
      else libraryLeave();
    }
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

// ------------------------------------------------------------ applying

/** Applies a non-transition item to clips. */
export function applyToClips(it: LibItem, clips: Clip[]) {
  const unlocked = (c: Clip) => !trackById(c.trackId)?.locked;
  // an audio effect dropped on a video clip goes on its linked audio
  const targets = it.audio
    ? [...new Set(clips.flatMap((c) => (c.kind === "audio" ? [c] : linkedOf(c).filter((x) => x.kind === "audio"))))].filter(unlocked)
    : clips.filter((c) => c.kind !== "audio" && unlocked(c));
  if (it.kind === "fx") targets.forEach((c) => applyEffect(c, it.id));
  else if (it.kind === "preset") {
    const p = presetById(it.id);
    if (p) targets.forEach((c) => applyPreset(c, p));
  } else if (it.kind === "fade") {
    edit(() => {
      for (const c of clips) {
        const d = Math.min(0.5, c.dur / 3);
        if (it.id === "in" || it.id === "both") c.fadeIn = d;
        if (it.id === "out" || it.id === "both") c.fadeOut = d;
      }
    });
  }
  emit("selection");
}

/** Adds (or replaces) a transition at a cut. With only `b` it is a fade-in style transition at b's head. */
export function addTransition(kind: string, a?: Clip, b?: Clip) {
  if (!a && !b) return;
  const shortest = Math.min(a?.dur ?? Infinity, b?.dur ?? Infinity);
  const dur = Math.max(1 / S.project.seq.fps, Math.min(DEFAULT_TRANSITION, shortest / 2));
  edit(() => {
    S.project.transitions ??= [];
    S.project.transitions = S.project.transitions.filter((x) => !((a && x.outClip === a.id) || (b && x.inClip === b.id)));
    const tr: Transition = { id: uid("x"), kind, dur, outClip: a?.id, inClip: b?.id };
    S.project.transitions.push(tr);
    S.selTx = tr.id;
    // matching audio crossfade on linked audio
    const audioOf = (c?: Clip) => (c ? linkedOf(c).find((x) => x.kind === "audio") : undefined);
    const aa = audioOf(a),
      ba = audioOf(b);
    if (aa) aa.fadeOut = Math.max(aa.fadeOut ?? 0, dur / 2);
    if (ba) ba.fadeIn = Math.max(ba.fadeIn ?? 0, dur / 2);
  });
  emit("selection");
}

/** The cut on a clip's track nearest to `time`: returns outgoing/incoming clips (either may be missing). */
export function cutNear(c: Clip, time: number): { a?: Clip; b?: Clip } {
  const nearHead = Math.abs(time - c.start) <= Math.abs(time - clipEnd(c));
  return nearHead ? { a: neighbor(c, "left"), b: c } : { a: c, b: neighbor(c, "right") };
}

function applyToSelection(it: LibItem) {
  const sel = selectedClips();
  if (!sel.length) {
    toast(t("lib.selectFirst"));
    return;
  }
  if (it.kind === "tx") {
    const c = sel.find((x) => x.kind !== "audio") ?? sel[0];
    const cut = cutNear(c, S.time);
    addTransition(it.id, cut.a, cut.b);
  } else applyToClips(it, sel);
}

/** Ctrl+T / Ctrl+D: default transition at the edit nearest the playhead on each unlocked video track. */
export function addTransitionAtPlayhead() {
  const sel = selectedClips().filter((c) => c.kind !== "audio");
  if (sel.length) {
    for (const c of sel) {
      const cut = cutNear(c, S.time);
      addTransition("dissolve", cut.a, cut.b);
    }
    return;
  }
  let best: { a?: Clip; b?: Clip; d: number } | null = null;
  for (const c of S.project.clips) {
    if (c.kind === "audio" || trackById(c.trackId)?.locked) continue;
    const d = Math.abs(c.start - S.time);
    if (d < 2 && (!best || d < best.d)) best = { a: neighbor(c, "left"), b: c, d };
  }
  if (best) addTransition("dissolve", best.a, best.b);
  else toast(t("lib.noCut"));
}
