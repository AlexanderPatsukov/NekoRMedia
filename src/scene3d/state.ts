// The 3D tab's shared state: the scene, what is selected, the mode, the undo history and the "something changed"
// signal the panels listen to. The editor, the panels and the timeline all work through this module.
import { t } from "../i18n";
import { keyFrames, setKey, trackOf } from "./anim";
import type { Shading } from "./build";
import { applyFrame, byId, newScene, propDef, type Obj3, type Scene3 } from "./model";
import { groupKeys } from "./mesh";
import type { SelMode, Viewport } from "./view";

export type Mode = "object" | "edit" | "sculpt" | "pose" | "weight" | "texture" | "draw";
export type Tool = "select" | "move" | "rotate" | "scale";

export const E = {
  s: null as unknown as Scene3,
  /** the .nv3d file, once saved */
  path: null as string | null,
  dirty: false,
  /** a timeline clip this scene was inserted as (Insert into video then replaces its picture) */
  link: null as { clipId: string } | null,
  sel: [] as string[],
  active: null as string | null,
  mode: "object" as Mode,
  selMode: "vert" as SelMode,
  /** edit mode: selected vertices of the active mesh */
  vsel: new Set<number>(),
  /** armature edit mode: selected joints ("<bone>:h" / "<bone>:t"); pose mode: selected bones */
  bsel: new Set<string>(),
  /** the active bone (pose and weight modes, the bone panel) */
  bone: null as string | null,
  /** show the UV editor beside the view */
  uvOpen: false,
  /** the camera tracking panel beside the view */
  trackOpen: false,
  /** the node editor under the view */
  nodesOpen: false,
  compOpen: false,
  /** a UV test grid on the meshes */
  checker: false,
  shading: "solid" as Shading,
  tool: "select" as Tool,
  autoKey: false,
  /** snapping while moving: on (Ctrl flips it for one move), and what to: steps, grid, vertices, edges, faces */
  snap: { on: false, to: "increment" as "increment" | "grid" | "vert" | "edge" | "face" },
  /** proportional editing (edit mode): unselected vertices nearby follow, fading out over `radius` */
  prop: { on: false, radius: 1, falloff: "smooth" as "smooth" | "sphere" | "root" | "linear" | "sharp" | "const", connected: false },
  playing: false,
  view: null as unknown as Viewport,
};

export type Part = "scene" | "sel" | "panels" | "outliner" | "timeline" | "head";
const listeners = new Map<Part, Set<() => void>>();
export function onChange(p: Part, f: () => void) {
  (listeners.get(p) ?? listeners.set(p, new Set()).get(p)!).add(f);
}
export function offChange(p: Part, f: () => void) {
  listeners.get(p)?.delete(f);
}
let queued = new Set<Part>();
let timer = 0;
/** Tells the parts to redraw (batched to the next frame). */
export function changed(...parts: Part[]) {
  const all: Part[] = parts.length ? parts : ["scene", "sel", "panels", "outliner", "timeline", "head"];
  all.forEach((p) => queued.add(p));
  if (timer) return;
  timer = requestAnimationFrame(() => {
    timer = 0;
    const q = queued;
    queued = new Set();
    for (const p of ["scene", "sel", "outliner", "panels", "timeline", "head"] as Part[]) if (q.has(p)) listeners.get(p)?.forEach((f) => f());
  });
}

export const activeObj = (): Obj3 | undefined => byId(E.s, E.active);
export const selObjs = (): Obj3[] => E.sel.map((id) => byId(E.s, id)).filter((o): o is Obj3 => !!o);

// ------------------------------------------------------------ undo

interface Snap {
  scene: string;
  sel: string[];
  active: string | null;
  mode: Mode;
  vsel: number[];
  bsel: string[];
  bone: string | null;
  label: string;
}
const undoStack: Snap[] = [];
const redoStack: Snap[] = [];
const LIMIT = 60;
let rev = 1;
export const nextRev = () => ++rev;

export function snap(label = ""): Snap {
  return { scene: JSON.stringify(E.s), sel: E.sel.slice(), active: E.active, mode: E.mode, vsel: [...E.vsel], bsel: [...E.bsel], bone: E.bone, label };
}

const editHooks = new Set<() => void>();
/** Calls `f` after every change kept in the history, and after each undo and redo (the live clip listens). */
export const onEdit = (f: () => void) => editHooks.add(f);
const edited = () => editHooks.forEach((f) => f());

/** Records the state from before an action (`before`) so Ctrl+Z brings it back. */
export function commit(before: Snap, label?: string) {
  if (label) before.label = label;
  undoStack.push(before);
  if (undoStack.length > LIMIT) undoStack.shift();
  redoStack.length = 0;
  E.dirty = true;
  changed();
  edited();
}

function restore(sn: Snap) {
  E.s = JSON.parse(sn.scene);
  // every mesh is rebuilt: the viewport keys its geometry by revision
  for (const o of E.s.objs) o.rev = nextRev();
  E.sel = sn.sel.filter((id) => byId(E.s, id));
  E.active = sn.active && byId(E.s, sn.active) ? sn.active : null;
  E.mode = modeFits(sn.mode, activeObj()) ? sn.mode : "object";
  E.vsel = new Set(sn.vsel);
  E.bsel = new Set(sn.bsel ?? []);
  E.bone = sn.bone ?? null;
  E.dirty = true;
  changed();
  edited();
}

/** Whether an object can be in a mode (edit: meshes and armatures; sculpt and texture paint: meshes; pose: armatures; weight: bent meshes). */
export function modeFits(m: Mode, o: Obj3 | undefined): boolean {
  if (m === "object") return true;
  if (!o) return false;
  // a metaball's surface is made from its fields, not edited
  if (m === "edit") return (!!o.mesh && !o.meta) || !!o.arm;
  if (m === "sculpt") return !!o.mesh && o.kind === "mesh" && !o.meta;
  // a bent mesh goes into the pose mode of its armature
  if (m === "pose") return !!o.arm || (o.kind === "mesh" && !!o.skin && !!byId(E.s, o.skin)?.arm);
  if (m === "texture") return o.kind === "mesh" && !!o.mesh && !!o.mat && !o.meta;
  if (m === "draw") return !!o.gp;
  // weight paint: bone weights of a bent mesh, or the mesh's own vertex groups
  return o.kind === "mesh" && !!o.mesh && (!!o.skin || groupKeys(o.mesh).length > 0);
}

export function undo(): string | null {
  const sn = undoStack.pop();
  if (!sn) return null;
  redoStack.push(snap(sn.label));
  restore(sn);
  return sn.label;
}
export function redo(): string | null {
  const sn = redoStack.pop();
  if (!sn) return null;
  undoStack.push(snap(sn.label));
  restore(sn);
  return sn.label;
}
/** The newest undo step (an operation's panel stays while it is still the last thing done). */
export const undoTop = (): Snap | undefined => undoStack[undoStack.length - 1];
/** Goes back to a recorded state without touching the history (an operation redone with new settings). */
export const restoreSnap = (sn: Snap) => restore(sn);
export const canUndo = () => undoStack.length > 0;
export const canRedo = () => redoStack.length > 0;
export function clearHistory() {
  undoStack.length = 0;
  redoStack.length = 0;
}

// ------------------------------------------------------------ scene

export function freshScene(): Scene3 {
  return newScene(t("m3.untitled"), { cube: t("m3.obj.cube"), light: t("m3.obj.light"), camera: t("m3.obj.camera") });
}

export function setScene(s: Scene3, path: string | null) {
  E.s = s;
  E.path = path;
  E.dirty = false;
  E.link = null;
  E.sel = [];
  E.active = null;
  E.mode = "object";
  E.vsel = new Set();
  E.bsel = new Set();
  E.bone = null;
  for (const o of s.objs) o.rev = nextRev();
  clearHistory();
  applyFrame(E.s, E.s.frame);
  changed();
}

// ------------------------------------------------------------ frames and keys

export function setFrame(f: number) {
  E.s.frame = Math.round(f);
  applyFrame(E.s, E.s.frame);
  changed("scene", "panels", "timeline");
}

/** Keys the given properties of the selected objects at the current frame. */
export function insertKeys(props: string[], objs = selObjs()) {
  if (!objs.length) return false;
  const before = snap();
  let any = false;
  for (const o of objs)
    for (const p of props) {
      const v = propDef(p)?.get(o);
      if (!v) continue;
      let tr = trackOf(E.s.tracks, o.id, p);
      if (!tr) {
        tr = { obj: o.id, prop: p, keys: [] };
        E.s.tracks.push(tr);
      }
      setKey(tr, E.s.frame, v);
      any = true;
    }
  if (any) commit(before, t("m3.insertKey"));
  return any;
}

/** With auto-key on: keys the properties just changed (when they already have a track, or always with auto-key). */
export function autoKeyAfter(props: string[], objs = selObjs()) {
  if (!E.autoKey) return;
  for (const o of objs)
    for (const p of props) {
      const v = propDef(p)?.get(o);
      if (!v) continue;
      let tr = trackOf(E.s.tracks, o.id, p);
      if (!tr) {
        tr = { obj: o.id, prop: p, keys: [] };
        E.s.tracks.push(tr);
      }
      setKey(tr, E.s.frame, v);
    }
}

export const hasKeyAt = (o: Obj3, p: string, f: number) => !!trackOf(E.s.tracks, o.id, p)?.keys.some((k) => Math.abs(k.f - f) < 1e-6);
export const hasTrack = (o: Obj3, p: string) => !!trackOf(E.s.tracks, o.id, p)?.keys.length;
export const objKeyFrames = (id?: string) => keyFrames(E.s.tracks, id);
