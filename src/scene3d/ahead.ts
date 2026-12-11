// Simulations worked out ahead in the background: the rigid bodies, cloth and soft bodies, smoke and liquids are
// stepped on a frame at a time up to the scene's last frame, so that playing them back finds the frames ready. What
// runs furthest behind goes first. It runs in a worker (simworker.ts) that sends the frames over as they come; where
// a mesh's stack needs what only the page has (displacement by a picture or by nodes) the page makes that mesh once
// and sends it made; where such a mesh changes over time, or there is no worker, it runs here instead while the
// editor is idle (not playing, nothing held down), a few milliseconds at a go.
import { clothAt, clothKey, clothReady } from "./cloth";
import { fluidKey, fluidReady, liquidAt, smokeAt } from "./fluid";
import type { MeshData } from "./mesh";
import { finalMesh, modsKey, type Obj3, type Scene3 } from "./model";
import { reach } from "./modbg";
import { modDeps } from "./mods";
import { bodiesReady, bodiesUpTo, bodyKey, hasBodies, physicsLoaded } from "./sim";
import { adoptSnaps, type Snap } from "./simsnap";

/** How long one go here may take (ms); a single heavy frame may run over. */
const SLICE_MS = 10;

let on = true;
try {
  on = localStorage.getItem("nv.simAhead") !== "0";
} catch {
  /* no storage (or in the worker): on */
}
export const aheadOn = () => on;
export function setAheadOn(v: boolean) {
  on = v;
  try {
    localStorage.setItem("nv.simAhead", v ? "1" : "0");
  } catch {
    /* kept for this run only */
  }
  if (v) wake();
  else postScene(null);
}

/** Simulations that did not get further when stepped (left alone until something changes). */
const stuck = new Set<string>();
export const unstick = () => stuck.clear();

/** Steps the simulation that is furthest behind on by one frame; false when every one is at the scene's end. */
export function stepAhead(s: Scene3): boolean {
  // (no further than the simulations keep)
  const end = Math.min(s.end, s.start + 1990);
  const todo: { at: number; id: string; step: () => void; now: () => number }[] = [];
  const add = (id: string, now: () => number, step: (f: number) => void) => {
    if (stuck.has(id)) return;
    const at = s.start + now() - 1;
    if (at < end) todo.push({ at, id, now, step: () => step(at + 1) });
  };
  if (hasBodies(s) && physicsLoaded()) add("bodies", () => bodiesReady(s), (f) => bodiesUpTo(s, f));
  for (const o of s.objs) {
    // (coupled cloth goes along with the bodies)
    if (o.cloth && o.mesh && !(o.cloth.couple && hasBodies(s) && physicsLoaded())) add(`c${o.id}`, () => clothReady(s, o), (f) => clothAt(s, o, f));
    if (o.fluid?.role === "domain" && o.mesh) {
      const smoke = o.fluid.type === "smoke";
      add(`f${o.id}`, () => fluidReady(s, o), (f) => (smoke ? smokeAt(s, o, f) : liquidAt(s, o, f)));
    }
  }
  if (!todo.length) return false;
  todo.sort((a, b) => a.at - b.at);
  const t = todo[0];
  t.step();
  if (s.start + t.now() - 1 <= t.at) stuck.add(t.id);
  return true;
}

// ------------------------------------------------------------ in the worker

let wk: Worker | null = null;
let wkBroken = false;
/** what the worker was last given (the simulations' keys and the last frame) */
let given = "";
/** the worker says it is done with what it was given */
let wkIdle = false;

const inSim = (o: Obj3) => !!(o.cloth || o.fluid || o.body || o.collision || o.field || o.joint || o.rag?.on);

/** A stack only the page can work out: displacement by a picture (its pixels) or by the material's nodes (the GPU). */
const pageOnly = (o: Obj3) => !!o.mesh && (o.mods ?? []).some((md) => md.on && md.type === "displace" && (md.tex === "image" || md.tex === "nodes"));

/** The objects the simulations read the meshes of: the simulated ones and what their modifiers read. */
function simObjs(s: Scene3): Obj3[] {
  const need = new Map<string, Obj3>();
  for (const o of s.objs) if (inSim(o)) for (const x of reach(s, o)) need.set(x.id, x);
  return [...need.values()];
}

/** True when nothing changes the object's mesh over time (its stack, what that reads, the keys on them). */
function stillMesh(s: Scene3, o: Obj3): boolean {
  const objs = reach(s, o);
  if (objs.some((x) => x.skin || x.cache || x.meta || x.nla?.length || x.drivers?.length || (x.mods ?? []).some((md) => md.on && (md.type === "ocean" || md.type === "wave")))) return false;
  const ids = new Set(objs.map((x) => x.id));
  // (its own place may move: the mesh is in its own space)
  return !s.tracks.some((t) => ids.has(t.obj) && t.keys.length > 1 && !(t.obj === o.id && /^(pos|rot|scl)$/.test(t.prop)));
}

/** The meshes made here for the worker, by object: what they were made from, and the mesh. */
const made = new Map<string, { key: string; m: MeshData | null }>();
const madeKey = (s: Scene3, o: Obj3) => `${o.rev}|${modsKey(o.mods)}|${modDeps(s, o)}|${JSON.stringify(o.mat?.nodes ?? null)}`;
function madeMesh(s: Scene3, o: Obj3): MeshData | null {
  const key = madeKey(s, o);
  let e = made.get(o.id);
  if (e?.key !== key) made.set(o.id, (e = { key, m: finalMesh(o, false, false, null, s) }));
  return e.m;
}

/** Can the scene's simulations be worked out in the worker? Not when a mesh only the page can make changes over time. */
function workerSafe(s: Scene3): boolean {
  return simObjs(s).every((x) => !pageOnly(x) || stillMesh(s, x));
}

/** What the simulations depend on (the worker gets the scene again when it changes). */
function simSig(s: Scene3): string {
  const keys: unknown[] = [s.end, hasBodies(s) ? bodyKey(s) : ""];
  for (const o of s.objs) {
    if (o.cloth && o.mesh) keys.push(clothKey(s, o));
    if (o.fluid?.role === "domain" && o.mesh) keys.push(fluidKey(s, o));
  }
  // (a picture that has come since)
  for (const x of simObjs(s)) if (pageOnly(x)) keys.push(madeKey(s, x));
  return JSON.stringify(keys);
}

/** The scene for the worker: meshes only where a simulation needs them, no pictures or compositing. */
function slim(s: Scene3): Scene3 {
  const need = new Map(simObjs(s).map((x) => [x.id, x]));
  return {
    ...s,
    comp: undefined,
    plate: undefined,
    track: undefined,
    objs: s.objs.map((x) =>
      need.has(x.id)
        ? { ...x, mat: undefined, made: pageOnly(x) ? madeMesh(s, x) ?? undefined : undefined }
        : { ...x, mat: undefined, mesh: x.mesh ? { v: [], f: [] } : undefined, gp: undefined, cache: undefined },
    ),
  };
}

/** The scene as the worker would get it, or null when it is worked out here (for tests). */
export const workerScene = (s: Scene3): Scene3 | null => (workerSafe(s) ? slim(s) : null);

function worker(): Worker | null {
  if (wk || wkBroken || typeof Worker === "undefined") return wk;
  try {
    wk = new Worker(new URL("./simworker.ts", import.meta.url), { type: "module" });
  } catch {
    wkBroken = true;
    return null;
  }
  wk.onmessage = (e: MessageEvent<{ snaps?: Snap[]; idle?: boolean; err?: string }>) => {
    const d = e.data;
    if (d.snaps) {
      const s = source?.();
      if (!s) return;
      const r = adoptSnaps(s, d.snaps);
      if (r.gaps.length) wk?.postMessage({ resend: r.gaps });
      if (r.took) stepped?.();
    }
    if (d.idle) wkIdle = true;
    if (d.err) fallBack();
  };
  wk.onerror = (e) => {
    e.preventDefault?.();
    fallBack();
  };
  return wk;
}

/** No worker after all: here, on the page. */
function fallBack() {
  wkBroken = true;
  wk?.terminate();
  wk = null;
  given = "";
  wake();
}

function postScene(s: Scene3 | null) {
  const w = wk;
  if (!w) return;
  if (!s) {
    if (given) w.postMessage({ scene: null });
    given = "";
    return;
  }
  const sig = simSig(s);
  if (sig === given) return;
  try {
    w.postMessage({ scene: slim(s) });
    given = sig;
    wkIdle = false;
  } catch {
    // (something in the scene would not copy over: here)
    given = "";
    fallBack();
  }
}

/** True while the worker has simulations to work out (for tests). */
export const aheadBusy = () => !!wk && !!given && !wkIdle;

// ------------------------------------------------------------ the loop

let timer: ReturnType<typeof setTimeout> | null = null;
let source: (() => Scene3 | null) | null = null;
let isBusy: () => boolean = () => false;
let stepped: (() => void) | undefined;
let held = 0;

function schedule(ms: number) {
  if (timer === null) timer = setTimeout(tick, ms);
}

function tick() {
  timer = null;
  const s = on ? source?.() : null;
  if (!s) return postScene(null);
  if (workerSafe(s) && worker()) return postScene(s);
  postScene(null);
  if (held || isBusy()) return schedule(300);
  const t0 = performance.now();
  let any = false;
  try {
    while (performance.now() - t0 < SLICE_MS && stepAhead(s)) any = true;
  } catch {
    // a simulation that fails here fails where it is shown too; not again and again in the background
    return schedule(2000);
  }
  if (any) {
    stepped?.();
    schedule(0);
  } else schedule(700);
}

/** Something changed (a new scene, a setting): looks again soon. */
export function wake() {
  stuck.clear();
  if (timer !== null) clearTimeout(timer), (timer = null);
  schedule(50);
}

/** Stops working ahead (the worker too). */
export function stopAhead() {
  source = null;
  if (timer !== null) clearTimeout(timer), (timer = null);
  postScene(null);
}

/** Starts working ahead: on the scene `src` gives, while `busy` is false; `onStep` after each go (the cache bars). */
export function startAhead(src: () => Scene3 | null, busy: () => boolean, onStep?: () => void) {
  source = src;
  isBusy = busy;
  stepped = onStep;
  if (typeof window !== "undefined") {
    window.addEventListener("pointerdown", () => held++, true);
    const up = () => {
      held = Math.max(0, held - 1);
      wake();
    };
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
    window.addEventListener("blur", () => (held = 0));
  }
  wake();
}
