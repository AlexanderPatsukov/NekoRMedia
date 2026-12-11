// Effects library: video effects, colour looks, animation presets, transitions, audio fades.
// Drag an item onto a clip (or onto a cut, for transitions) or double-click to apply to the selection.
import { ANIMS } from "./anims";
import { DEFAULT_TRANSITION, FX, LOOKS, TRANSITIONS } from "./fx";
import { applyEffect } from "./effects";
import { getLang, t } from "./i18n";
import type { Clip, Transition } from "./model";
import { clipEnd, uid } from "./model";
import { S, edit, emit, linkedOf, on, selectedClips, trackById } from "./store";
import { libraryDrop, libraryHover, libraryLeave, timelineRect } from "./timeline";
import { neighbor } from "./tools";
import { h, icon, toast, type IconName } from "./ui";

export type LibKind = "fx" | "look" | "anim" | "tx" | "fade";
export interface LibItem {
  kind: LibKind;
  id: string;
  label: string;
  icon: IconName;
}

const ru = () => getLang() === "ru";

function items(): { folder: string; list: LibItem[] }[] {
  return [
    { folder: t("lib.video"), list: FX.map((d) => ({ kind: "fx", id: d.type, label: ru() ? d.labelRu : d.label, icon: d.icon as IconName })) },
    { folder: t("lib.looks"), list: LOOKS.map((l) => ({ kind: "look", id: l.id, label: ru() ? l.labelRu : l.label, icon: "palette" })) },
    { folder: t("lib.anims"), list: ANIMS.map((a) => ({ kind: "anim", id: a.id, label: ru() ? a.labelRu : a.label, icon: "wand" })) },
    { folder: t("lib.transitions"), list: TRANSITIONS.map((x) => ({ kind: "tx", id: x.kind, label: ru() ? x.labelRu : x.label, icon: "transition" })) },
    {
      folder: t("lib.audio"),
      list: [
        { kind: "fade", id: "in", label: t("lib.fadeIn"), icon: "volume" },
        { kind: "fade", id: "out", label: t("lib.fadeOut"), icon: "volume" },
        { kind: "fade", id: "both", label: t("lib.fadeBoth"), icon: "volume" },
      ],
    },
  ];
}

let listEl: HTMLElement;
let query = "";
const collapsed = new Set<string>();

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
  for (const f of items()) {
    const list = f.list.filter((i) => !query || i.label.toLowerCase().includes(query));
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
      const el = h("div", { class: "lib-item", tabindex: 0, title: t("lib.itemHint") }, icon(it.icon, 14), h("span", {}, it.label));
      el.addEventListener("pointerdown", (e) => onItemDown(e, it));
      el.addEventListener("dblclick", () => applyToSelection(it));
      el.addEventListener("keydown", (e) => {
        if (e.key === "Enter") applyToSelection(it);
      });
      listEl.append(el);
    }
  }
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
  const visual = clips.filter((c) => c.kind !== "audio" && !trackById(c.trackId)?.locked);
  if (it.kind === "fx") visual.forEach((c) => applyEffect(c, it.id));
  else if (it.kind === "look") {
    const look = LOOKS.find((l) => l.id === it.id)!;
    visual.forEach((c) => applyEffect(c, "color", look.values));
  } else if (it.kind === "anim") {
    const a = ANIMS.find((x) => x.id === it.id)!;
    edit(() => visual.forEach((c) => a.apply(c)));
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
