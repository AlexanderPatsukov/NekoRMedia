// The simulations' caches carried over to another copy of the scene: from the worker that works them out ahead
// (ahead.ts, simworker.ts) and to a file next to the scene, so they need not be worked out again after a restart.
// Each one goes with its key (what it was worked out from): it is taken only by a scene with the same key, and only
// when it carries on from the frames there already.
import { zlibSync, unzlibSync } from "three/examples/jsm/libs/fflate.module.js";
import { adoptCloth, clothSnap, type Adopted, type ClothSnap } from "./cloth";
import { adoptFluid, fluidSnap, type FluidSnap } from "./fluid";
import { byId, type Scene3 } from "./model";
import { adoptBodies, bodiesSnap, hasBodies, type BodySnap } from "./sim";

export type Snap = BodySnap | ClothSnap | FluidSnap;

/** The simulation a snap is of ("bodies", "c<id>", "f<id>"). */
export const snapId = (p: Snap) => (p.kind === "bodies" ? "bodies" : p.kind === "cloth" ? `c${p.id}` : `f${p.id}`);
/** Frame index after a snap's last. */
export const snapEnd = (p: Snap) => p.from + (p.kind === "fluid" ? p.vol.length + p.surf.length : p.frames.length);

/** What each simulation of the scene has so far; `sent` (frames by simulation) leaves off what went before. */
export function takeSnaps(s: Scene3, sent?: Map<string, number>): Snap[] {
  const out: Snap[] = [];
  const from = (id: string) => sent?.get(id) ?? 0;
  if (hasBodies(s)) {
    const b = bodiesSnap(s, from("bodies"));
    if (b) out.push(b);
  }
  for (const o of s.objs) {
    if (o.cloth && o.mesh) {
      const c = clothSnap(s, o, from(`c${o.id}`));
      if (c) out.push(c);
    }
    if (o.fluid?.role === "domain" && o.mesh) {
      const f = fluidSnap(s, o, from(`f${o.id}`));
      if (f) out.push(f);
    }
  }
  return out;
}

/** Takes over what fits (the bodies first: what is coupled to them goes after); the simulations with a gap before. */
export function adoptSnaps(s: Scene3, snaps: Snap[]): { took: number; gaps: string[] } {
  let took = 0;
  const gaps: string[] = [];
  const order = [...snaps].sort((a, b) => (a.kind === "bodies" ? 0 : 1) - (b.kind === "bodies" ? 0 : 1));
  for (const p of order) {
    let r: Adopted;
    if (p.kind === "bodies") r = adoptBodies(s, p);
    else {
      const o = byId(s, p.id);
      if (!o) continue;
      r = p.kind === "cloth" ? adoptCloth(s, o, p) : adoptFluid(s, o, p);
    }
    if (r === "took") took++;
    else if (r === "gap") gaps.push(snapId(p));
  }
  return { took, gaps };
}

// ------------------------------------------------------------ in a file

const MAGIC = "NVSIM";
/** Changes when the simulations change how they work (older files are then left alone). */
const VERSION = 1;

const KINDS = { Float32Array, Float64Array, Uint8Array, Int16Array, Int32Array, Uint32Array } as const;
type KindName = keyof typeof KINDS;

/** The snaps as bytes: a JSON head with the arrays put after it, all deflated. */
export function packSnaps(snaps: Snap[]): Uint8Array {
  const bufs: Uint8Array[] = [];
  let at = 0;
  const head = JSON.stringify({ v: VERSION, snaps }, (_k, x) => {
    if (!ArrayBuffer.isView(x)) return x;
    const a = x as Float32Array;
    const t = a.constructor.name as KindName;
    // (each array starts on a multiple of 8 bytes, so it can be read in place)
    const pad = (8 - (at % 8)) % 8;
    if (pad) bufs.push(new Uint8Array(pad)), (at += pad);
    const b = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    bufs.push(b);
    const r = { $t: t, o: at, n: a.length };
    at += b.byteLength;
    return r;
  });
  const hb = new TextEncoder().encode(head);
  const top = 5 + 4 + 4 + hb.length;
  const pad = (8 - (top % 8)) % 8;
  const out = new Uint8Array(top + pad + at);
  out.set(new TextEncoder().encode(MAGIC), 0);
  const dv = new DataView(out.buffer);
  dv.setUint32(5, VERSION, true);
  dv.setUint32(9, hb.length, true);
  out.set(hb, 13);
  let p = top + pad;
  for (const b of bufs) out.set(b, p), (p += b.byteLength);
  return zlibSync(out, { level: 1 });
}

/** The snaps from bytes packSnaps made (none from another version or a broken file). */
export function unpackSnaps(z: Uint8Array): Snap[] {
  let b: Uint8Array;
  try {
    b = unzlibSync(z);
  } catch {
    return [];
  }
  if (b.length < 13 || new TextDecoder().decode(b.subarray(0, 5)) !== MAGIC) return [];
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (dv.getUint32(5, true) !== VERSION) return [];
  const n = dv.getUint32(9, true);
  const top = 13 + n;
  const base = top + ((8 - (top % 8)) % 8);
  // (a copy whose start is on a multiple of 8, so the arrays can sit over it)
  const body = b.slice(base);
  const head = JSON.parse(new TextDecoder().decode(b.subarray(13, top)), (_k, x) => {
    if (!x || typeof x !== "object" || typeof x.$t !== "string") return x;
    const C = KINDS[x.$t as KindName];
    return C ? new C(body.buffer, x.o, x.n) : x;
  }) as { v: number; snaps: Snap[] };
  return head.snaps ?? [];
}
