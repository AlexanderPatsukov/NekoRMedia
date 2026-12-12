// Application state, change events and undo history.
import type { Clip, MediaItem, Project, Track } from "./model";
import { MAX_NEST_DEPTH, clipEnd, nestedProject, newProject } from "./model";

export type Tool = "select" | "trim" | "blade" | "ripple" | "roll" | "slip" | "slide" | "rate";
export type Ev = "project" | "time" | "selection" | "play" | "media" | "tool" | "view" | "lang" | "status" | "mode";

export interface KeySel {
  clipId: string;
  prop: string;
  keyId: string;
}

export const S = {
  project: newProject() as Project,
  time: 0,
  playing: false,
  playRate: 1,
  selClips: new Set<string>(),
  selKeys: [] as KeySel[],
  tool: "select" as Tool,
  snap: true,
  linkedSelection: true,
  path: null as string | null,
  dirty: false,
  /** project panel item highlighted */
  selMedia: new Set<string>(),
  /** selected transition id (Effect Controls shows it) */
  selTx: null as string | null,
  /** "edit": the timeline; "thumb": a thumbnail document from project.thumbs is being edited */
  mode: "edit" as "edit" | "thumb",
  /** the saved project (S.project points at a thumbnail document while mode is "thumb") */
  root: null as Project | null,
  thumbIdx: 0,
};

type Fn = () => void;
const listeners = new Map<Ev, Set<Fn>>();
export function on(ev: Ev, fn: Fn) {
  if (!listeners.has(ev)) listeners.set(ev, new Set());
  listeners.get(ev)!.add(fn);
}
const pending = new Set<Ev>();
let scheduled = false;
/** Coalesced: listeners run once per animation frame per event. */
export function emit(...evs: Ev[]) {
  for (const e of evs) pending.add(e);
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    const list = [...pending];
    pending.clear();
    // copy: a listener may register new listeners (a panel rebuilding itself) without re-running them now
    for (const e of list) [...(listeners.get(e) ?? [])].forEach((f) => f());
  });
}
/** Immediate dispatch (used by the playback loop). */
export function emitNow(ev: Ev) {
  [...(listeners.get(ev) ?? [])].forEach((f) => f());
}

// ------------------------------------------------------------ history

let undoStack: string[] = [];
let redoStack: string[] = [];
// each document keeps its own history
const histories = new Map<string, { undo: string[]; redo: string[] }>();
const LIMIT = 300;

/** The project as an undo step. The Graphics tab's compositions are left out: they keep a history of their own. */
export function snapshot(): string {
  return JSON.stringify(S.project, (k, v) => (k === "comps" ? undefined : v));
}

/** Records `before` as an undo step if the project changed since. */
export function commit(before: string) {
  if (before === snapshot()) return;
  undoStack.push(before);
  if (undoStack.length > LIMIT) undoStack.shift();
  redoStack.length = 0;
  S.dirty = true;
  emit("project", "status");
}

/** Runs a mutation as one undoable step. */
export function edit(fn: () => void) {
  const before = snapshot();
  fn();
  commit(before);
  emit("project");
}

function restore(json: string) {
  const comps = S.project.comps;
  S.project = JSON.parse(json);
  if (comps) S.project.comps = comps;
  if (S.mode === "thumb" && S.root?.thumbs) S.root.thumbs[S.thumbIdx] = S.project;
  const ids = new Set(S.project.clips.map((c) => c.id));
  for (const id of [...S.selClips]) if (!ids.has(id)) S.selClips.delete(id);
  S.selKeys = S.selKeys.filter((k) => ids.has(k.clipId));
  S.dirty = true;
  emit("project", "selection", "media", "status", "view");
}

export function undo() {
  const prev = undoStack.pop();
  if (!prev) return;
  redoStack.push(snapshot());
  restore(prev);
}
export function redo() {
  const next = redoStack.pop();
  if (!next) return;
  undoStack.push(snapshot());
  restore(next);
}
export function resetHistory() {
  undoStack = [];
  redoStack = [];
  histories.clear();
  nestStack.length = 0;
}
export const canUndo = () => undoStack.length > 0;
export const canRedo = () => redoStack.length > 0;

// ------------------------------------------------------------ lookups

export const clipById = (id: string): Clip | undefined => S.project.clips.find((c) => c.id === id);
export const trackById = (id: string): Track | undefined => S.project.tracks.find((t) => t.id === id);
export const mediaById = (id: string | undefined): MediaItem | undefined =>
  id ? S.project.media.find((m) => m.id === id) : undefined;

export function selectedClips(): Clip[] {
  return S.project.clips.filter((c) => S.selClips.has(c.id));
}

/** The one visual clip the monitor gizmo and Effect Controls work on. */
export function primaryClip(): Clip | undefined {
  const sel = selectedClips();
  if (sel.length === 0) return undefined;
  return sel.find((c) => c.kind !== "audio") ?? sel[0];
}

export function linkedOf(c: Clip): Clip[] {
  if (!c.link) return [c];
  return S.project.clips.filter((x) => x.link === c.link);
}

export function selectClip(c: Clip | null, additive = false) {
  if (!additive) S.selClips.clear();
  if (c) {
    const group = S.linkedSelection ? linkedOf(c) : [c];
    const already = S.selClips.has(c.id);
    for (const g of group) {
      if (additive && already) S.selClips.delete(g.id);
      else S.selClips.add(g.id);
    }
  }
  S.selKeys = [];
  emit("selection");
}

export function setTime(t: number) {
  const fps = S.project.seq.fps;
  const nt = Math.max(0, Math.round(t * fps) / fps);
  if (nt === S.time) return;
  S.time = nt;
  emit("time");
}

/** The project that gets saved (the main project, also while a thumbnail or a nested sequence is open). */
export function rootProject(): Project {
  if (S.mode === "thumb" && S.root) return S.root;
  if (nestStack.length) {
    flushNests();
    return nestStack[0].parent;
  }
  return S.project;
}

// ------------------------------------------------------------ nested sequences

/**
 * While a nest is open, S.project is a view of its sub-sequence (own tracks, clips, transitions; the parent's
 * frame, media and sequence list). Each level remembers the document it was opened from and that document's
 * history; closing writes the view back into the parent's `sequences` entry and records one undo step there.
 */
interface NestFrame {
  parent: Project;
  seqId: string;
  clipId: string;
  name: string;
  /** the parent's playhead */
  time: number;
  /** the parent as it was when the nest was opened */
  before: string;
  undo: string[];
  redo: string[];
}
const nestStack: NestFrame[] = [];

function writeBack(parent: Project, view: Project, seqId: string) {
  parent.media = view.media;
  parent.sequences = (view.sequences ?? []).map((s) =>
    s.id === seqId ? { ...s, seq: view.seq, tracks: view.tracks, clips: view.clips, transitions: view.transitions ?? [], markers: view.markers ?? [] } : s,
  );
}

/** Copies the open nest back into its parent, level by level up to the root. */
function flushNests() {
  let child = S.project;
  for (let i = nestStack.length - 1; i >= 0; i--) {
    writeBack(nestStack[i].parent, child, nestStack[i].seqId);
    child = nestStack[i].parent;
  }
}

/** Id of the open nested timeline, or null on the main one. */
export const openSeqId = (): string | null => (nestStack.length ? nestStack[nestStack.length - 1].seqId : null);

/** Clip lists of every timeline except the open one (its parents and the stored list), for refitting nest clips. */
export function otherClipLists(): Clip[][] {
  const lists = nestStack.map((f) => f.parent.clips);
  const open = new Set(nestStack.map((f) => f.seqId));
  for (const s of S.project.sequences ?? []) if (!open.has(s.id)) lists.push(s.clips);
  return lists;
}

/** Names from the main sequence down to the open nest (the breadcrumb). */
export function nestTrail(): string[] {
  if (!nestStack.length) return [];
  return [nestStack[0].parent.name, ...nestStack.map((f) => f.name)];
}
export const nestDepth = () => nestStack.length;
/** Ids of the open timelines, outermost first. */
export const openSeqIds = () => nestStack.map((f) => f.seqId);

/** Renames timeline `seqId` everywhere it is shown (the list entry and an open level's breadcrumb). */
export function renameTimeline(seqId: string, name: string) {
  edit(() => {
    const s = S.project.sequences?.find((x) => x.id === seqId);
    if (s) s.name = name;
    if (openSeqId() === seqId) S.project.name = name;
  });
  for (const f of nestStack) if (f.seqId === seqId) f.name = name;
  emit("project");
}

/** Opens nest clip `c` of the current sequence for editing, with the playhead on the same frame. */
export function enterNest(c: Clip) {
  if (c.kind !== "nest" || !c.seqId) return;
  const inside = S.time >= c.start && S.time < clipEnd(c) ? c.in + (S.time - c.start) * c.speed : c.in;
  pushTimeline(c.seqId, c.id, inside);
}

/** Playhead of each timeline when it was last left (seconds of that timeline). */
const lastTimes = new Map<string, number>();

/** Switches to timeline `seqId` (null: the main one), like picking it in DaVinci's timeline list. */
export function openTimeline(seqId: string | null) {
  if (S.mode !== "edit") return;
  if (seqId === openSeqId()) return;
  exitNest(0);
  if (seqId) pushTimeline(seqId, "", lastTimes.get(seqId) ?? 0);
}

function pushTimeline(seqId: string, clipId: string, time: number) {
  if (S.mode !== "edit" || nestStack.length >= MAX_NEST_DEPTH - 1) return;
  if (nestStack.some((f) => f.seqId === seqId)) return;
  const seq = S.project.sequences?.find((s) => s.id === seqId);
  if (!seq) return;
  const sub = nestedProject(S.project, { seqId } as Clip)!;
  nestStack.push({ parent: S.project, seqId, clipId, name: seq.name, time: S.time, before: snapshot(), undo: undoStack, redo: redoStack });
  undoStack = [];
  redoStack = [];
  S.project = { ...sub, name: seq.name, thumbs: [] };
  const fps = S.project.seq.fps;
  S.time = Math.max(0, Math.round(time * fps) / fps);
  S.selClips.clear();
  S.selKeys = [];
  S.selTx = null;
  emit("mode", "project", "selection", "time", "media", "view", "status");
}

/** Closes nests until `depth` levels stay open (0 = back to the main sequence). */
export function exitNest(depth = nestStack.length - 1) {
  let last: NestFrame | null = null;
  while (nestStack.length > Math.max(0, depth)) {
    const f = nestStack.pop()!;
    lastTimes.set(f.seqId, S.time);
    writeBack(f.parent, S.project, f.seqId);
    S.project = f.parent;
    undoStack = f.undo;
    redoStack = f.redo;
    S.time = f.time;
    if (f.before !== snapshot()) {
      undoStack.push(f.before);
      if (undoStack.length > LIMIT) undoStack.shift();
      redoStack.length = 0;
      S.dirty = true;
    }
    last = f;
  }
  if (!last) return;
  S.selClips = new Set(S.project.clips.some((c) => c.id === last!.clipId) ? [last.clipId] : []);
  S.selKeys = [];
  S.selTx = null;
  emit("mode", "project", "selection", "time", "media", "view", "status");
}

function swapHistory(fromKey: string, toKey: string) {
  histories.set(fromKey, { undo: undoStack, redo: redoStack });
  const next = histories.get(toKey) ?? { undo: [], redo: [] };
  undoStack = next.undo;
  redoStack = next.redo;
}

let editTime = 0;
/** Opens thumbnail `i` of the project for editing in the monitor. */
export function enterThumb(i: number) {
  exitNest(0);
  const root = rootProject();
  if (!root.thumbs?.[i]) return;
  if (S.mode === "edit") {
    editTime = S.time;
    swapHistory("edit", `thumb${i}`);
  } else swapHistory(`thumb${S.thumbIdx}`, `thumb${i}`);
  S.root = root;
  S.mode = "thumb";
  S.thumbIdx = i;
  S.project = root.thumbs[i];
  S.time = 0;
  S.selClips.clear();
  S.selKeys = [];
  S.selTx = null;
  emit("mode", "project", "selection", "time", "media", "view", "status");
}

export function exitThumb() {
  if (S.mode !== "thumb" || !S.root) return;
  swapHistory(`thumb${S.thumbIdx}`, "edit");
  S.project = S.root;
  S.root = null;
  S.mode = "edit";
  S.time = editTime;
  S.selClips.clear();
  S.selKeys = [];
  emit("mode", "project", "selection", "time", "media", "view", "status");
}

/** Playhead of the timeline while a thumbnail is open (for "frame from video"). */
export const editTimeOf = () => (S.mode === "thumb" ? editTime : S.time);
