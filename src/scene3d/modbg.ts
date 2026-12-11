// Heavy modifier stacks worked out in a background worker: while it works, the viewport keeps showing the mesh as it
// last was and draws the new one when it comes, so the window keeps answering while a slider is dragged. A stack
// counts as heavy once working it out here took longer than HEAVY_MS. The render, and stacks that need pictures or
// the GPU (displacement by a picture or by nodes) or other objects' surfaces (metaballs), stay on the page.
import type { MeshData } from "./mesh";
import type { Obj3, Scene3 } from "./model";

export const HEAVY_MS = 40;

const took = new Map<string, number>();
/** How long the object's stack took on the page (ms). */
export const noteTime = (id: string, ms: number) => void took.set(id, ms);
export const isHeavy = (id: string) => (took.get(id) ?? 0) > HEAVY_MS;

interface Ask {
  key: string;
  s: Scene3;
  id: string;
  base: MeshData | null;
}
interface Slot {
  /** the job in the worker, and what it was for */
  job: number | null;
  doing: string;
  /** the latest asked for while it worked (asked for next) */
  next: Ask | null;
  done: { key: string; m: MeshData } | null;
  /** a key the worker could not do: worked out on the page */
  failed: string;
  notify?: () => void;
}

let wk: Worker | null = null;
let broken = false;
let seq = 0;
const slots = new Map<string, Slot>();
const byJob = new Map<number, string>();

function worker(): Worker | null {
  if (wk || broken) return wk;
  try {
    wk = new Worker(new URL("./modworker.ts", import.meta.url), { type: "module" });
  } catch {
    broken = true;
    return null;
  }
  wk.onmessage = (e: MessageEvent<{ job: number; m?: MeshData | null; err?: string }>) => {
    const id = byJob.get(e.data.job);
    byJob.delete(e.data.job);
    const sl = id ? slots.get(id) : undefined;
    if (!sl || sl.job !== e.data.job) return;
    sl.job = null;
    if (e.data.m) sl.done = { key: sl.doing, m: e.data.m };
    else sl.failed = sl.doing;
    if (sl.next) {
      const a = sl.next;
      sl.next = null;
      post(sl, a);
    }
    sl.notify?.();
  };
  wk.onerror = () => {
    // no worker after all: everything on the page
    broken = true;
    wk?.terminate();
    wk = null;
    for (const sl of slots.values()) (sl.job = null), sl.notify?.();
  };
  return wk;
}

function post(sl: Slot, a: Ask) {
  const w = worker();
  if (!w) return;
  const job = ++seq;
  try {
    w.postMessage({ job, s: a.s, id: a.id, base: a.base });
  } catch {
    // (something in the scene would not copy over)
    sl.failed = a.key;
    return;
  }
  sl.job = job;
  sl.doing = a.key;
  byJob.set(job, a.id);
}

/** The object and the objects its modifiers read (and theirs). */
export const reach = (s: Scene3, o: Obj3): Obj3[] => {
  const out = new Map<string, Obj3>([[o.id, o]]);
  const visit = (x: Obj3) => {
    for (const md of x.mods ?? []) {
      if (!md.on || !("target" in md) || !md.target) continue;
      const t = s.objs.find((y) => y.id === md.target);
      if (t && !out.has(t.id)) out.set(t.id, t), visit(t);
    }
  };
  visit(o);
  return [...out.values()];
};

/** Can the stack be worked out off the page? */
export function bgSafe(s: Scene3, o: Obj3): boolean {
  return reach(s, o).every((x) => !x.meta && !x.cache && !(x.mods ?? []).some((md) => md.on && md.type === "displace" && (md.tex === "image" || md.tex === "nodes")));
}

/** The scene for the worker: the meshes only of the object and what its modifiers reach (the rest are the heavy part). */
function slim(s: Scene3, o: Obj3): Scene3 {
  const need = new Set(reach(s, o).map((x) => x.id));
  return { ...s, objs: s.objs.map((x) => (need.has(x.id) ? x : { ...x, mesh: x.mesh ? { v: [], f: [] } : undefined, gp: undefined, cache: undefined })) };
}

/**
 * The stack's mesh for this key from the worker: the mesh once it has it; null while it works (keep what is shown;
 * `notify` is called when it comes); undefined when it is to be worked out here (no worker, or it failed).
 */
export function bgMods(key: string, s: Scene3, o: Obj3, base: MeshData | null, notify?: () => void): MeshData | null | undefined {
  if (!worker()) return undefined;
  let sl = slots.get(o.id);
  if (!sl) slots.set(o.id, (sl = { job: null, doing: "", next: null, done: null, failed: "" }));
  sl.notify = notify;
  if (sl.done?.key === key) return sl.done.m;
  if (sl.failed === key) return undefined;
  const a: Ask = { key, s: slim(s, o), id: o.id, base };
  if (sl.job !== null) {
    if (sl.doing !== key) sl.next = a;
  } else post(sl, a);
  return sl.job !== null || sl.next ? null : undefined;
}

/** True while the worker has stacks to do (for tests and the status). */
export const bgBusy = () => [...slots.values()].some((sl) => sl.job !== null);

export function clearBg() {
  slots.clear();
  took.clear();
}
