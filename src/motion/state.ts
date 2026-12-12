// The Graphics tab's state: which composition is open, what is selected, the current time, its own undo history
// (the compositions are kept out of the timeline's) and the "something changed" signal the panels listen to.
import type { Project } from "../model";
import { S, emit } from "../store";
import type { Comp, Layer } from "./model";

export type Tool = "select" | "hand" | "pen" | "rect" | "ellipse" | "star" | "polygon" | "text" | "anchor" | "roto" | "puppet" | "pstarch" | "poverlap";

export interface KeyRef {
  layer: string;
  /** "xf:position", "fx:<effect id>:<param>", "mask:<mask id>:path", "shape:<shape id>:<param>" */
  prop: string;
  key: string;
}

export const M = {
  compId: null as string | null,
  /** selected layers */
  sel: new Set<string>(),
  /** the active mask or shape of the selected layer: its outline is edited in the viewer */
  part: null as { layer: string; kind: "mask" | "shape"; id: string } | null,
  /** selected path vertices of that outline */
  vsel: new Set<number>(),
  selKeys: [] as KeyRef[],
  /** composition seconds */
  time: 0,
  playing: false,
  tool: "select" as Tool,
  /** the shape tools draw masks on the selected layer instead of shapes */
  maskMode: false,
  /** the timeline's twirled-open rows ("<layer>", "<layer>/xf", "<layer>/fx", …) */
  open: new Set<string>(),
  /** draw the outlines of layers (bounding boxes, nulls) */
  guides: true,
  /** loop the playback over the work area */
  loop: true,
  /** the timeline shows the graph editor instead of the key rows */
  graph: false,
  /** the graph shows values or speeds */
  graphMode: "value" as "value" | "speed",
  /** the properties in the graph editor ("<layer id>|<path>"; none picked: every animated one of the selected layers) */
  graphSel: new Set<string>(),
};

/** The project the compositions live in (the root one while a thumbnail is being edited). */
export const project = (): Project => (S.mode === "thumb" && S.root ? S.root : S.project);
export const comps = (): Comp[] => (project().comps ??= []);
export const compById = (id: string | null | undefined): Comp | undefined => (id ? comps().find((c) => c.id === id) : undefined);
export const comp = (): Comp | undefined => compById(M.compId);
export const layerById = (c: Comp | undefined, id: string | null | undefined): Layer | undefined => (c && id ? c.layers.find((l) => l.id === id) : undefined);
/** The selected layers of the open composition, top first. */
export const selLayers = (): Layer[] => comp()?.layers.filter((l) => M.sel.has(l.id)) ?? [];
export const primary = (): Layer | undefined => selLayers()[0];

// ------------------------------------------------------------ change signal

export type Part = "doc" | "sel" | "time" | "view" | "tool" | "play";
const listeners = new Map<Part, Set<() => void>>();
export function onChange(p: Part, f: () => void) {
  (listeners.get(p) ?? listeners.set(p, new Set()).get(p)!).add(f);
}
const queued = new Set<Part>();
let raf = 0;
/** Tells the panels to redraw (batched to the next frame). */
export function changed(...parts: Part[]) {
  for (const p of parts.length ? parts : (["doc"] as Part[])) queued.add(p);
  if (raf) return;
  raf = requestAnimationFrame(() => {
    raf = 0;
    const list = [...queued];
    queued.clear();
    // "doc" implies the selection and the picture
    if (list.includes("doc")) for (const p of ["sel", "view"] as Part[]) if (!list.includes(p)) list.push(p);
    for (const p of list) for (const f of [...(listeners.get(p) ?? [])]) f();
  });
}

// ------------------------------------------------------------ history

let undoStack: string[] = [];
let redoStack: string[] = [];
const LIMIT = 200;
const editHooks = new Set<() => void>();
/** Called after every recorded change (the live timeline clip listens). */
export const onEdit = (f: () => void) => editHooks.add(f);

export const snap = (): string => JSON.stringify(project().comps ?? []);

/** Records `before` as an undo step if the compositions changed since. */
export function commit(before: string) {
  if (before === snap()) return;
  undoStack.push(before);
  if (undoStack.length > LIMIT) undoStack.shift();
  redoStack = [];
  touched();
}

/** Runs a change as one undo step. */
let stopper: (() => void) | null = null;
/** How playback is stopped (the editor's play button). */
export const setStopper = (f: () => void) => (stopper = f);

/**
 * An edit begins: playback stops, as a preview does in After Effects (otherwise a drag with the stopwatch on would put
 * a key on every frame the playhead passes). Returns the undo snapshot to commit after it.
 */
export function begin(): string {
  if (M.playing) stopper?.();
  return snap();
}

export function edit(fn: () => void) {
  const before = begin();
  fn();
  commit(before);
  changed("doc");
}

/** The video project now has unsaved changes. */
function touched() {
  S.dirty = true;
  emit("status");
  for (const f of editHooks) f();
}

function restore(json: string) {
  project().comps = JSON.parse(json);
  if (!comp()) M.compId = comps()[0]?.id ?? null;
  const c = comp();
  for (const id of [...M.sel]) if (!layerById(c, id)) M.sel.delete(id);
  if (M.part && !layerById(c, M.part.layer)) M.part = null;
  M.selKeys = [];
  touched();
  changed("doc");
}

export function undo() {
  const prev = undoStack.pop();
  if (prev === undefined) return;
  redoStack.push(snap());
  restore(prev);
}
export function redo() {
  const next = redoStack.pop();
  if (next === undefined) return;
  undoStack.push(snap());
  restore(next);
}
/** Another project was opened: its compositions have a history of their own. */
export function resetHistory() {
  undoStack = [];
  redoStack = [];
}

export function selectLayer(id: string | null, add = false) {
  if (!add) M.sel.clear();
  if (id) {
    if (add && M.sel.has(id)) M.sel.delete(id);
    else M.sel.add(id);
  }
  if (M.part && !M.sel.has(M.part.layer)) M.part = null;
  M.vsel.clear();
  changed("sel", "view");
}

export function setTime(t: number) {
  const c = comp();
  const fps = c?.fps ?? 30;
  const max = c ? c.dur - 1 / fps : 0;
  M.time = Math.max(0, Math.min(max, Math.round(t * fps) / fps));
  changed("time", "view");
}
