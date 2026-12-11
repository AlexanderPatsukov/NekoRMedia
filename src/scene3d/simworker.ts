// The simulations worked out ahead off the page (ahead.ts). In: { scene } (the scene as it is now, or null to stop),
// { resend: ids } (the page missed some frames). Out: { snaps } as frames come, { idle } when all are at the end,
// { err } when a simulation fails here (the page then does it itself).
import { stepAhead, unstick } from "./ahead";
import type { Scene3 } from "./model";
import { hasBodies, physicsReady } from "./sim";
import { snapEnd, snapId, takeSnaps, type Snap } from "./simsnap";

/** How long a go may take before what it made is sent (ms). */
const SLICE_MS = 120;

let s: Scene3 | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
/** frames already sent, by simulation */
const sent = new Map<string, number>();

function schedule() {
  if (timer === null) timer = setTimeout(tick, 0);
}

function send(snaps: Snap[]) {
  if (!snaps.length) return;
  for (const p of snaps) sent.set(snapId(p), snapEnd(p));
  postMessage({ snaps });
}

async function tick() {
  timer = null;
  const sc = s;
  if (!sc) return;
  if (hasBodies(sc)) await physicsReady();
  if (s !== sc) return schedule();
  const t0 = performance.now();
  let any = false;
  try {
    while (performance.now() - t0 < SLICE_MS && stepAhead(sc)) any = true;
    if (any) send(takeSnaps(sc, sent));
  } catch (e) {
    s = null;
    postMessage({ err: String((e as Error)?.message ?? e) });
    return;
  }
  if (any) schedule();
  else postMessage({ idle: true });
}

self.onmessage = (e: MessageEvent<{ scene?: Scene3 | null; resend?: string[] }>) => {
  const d = e.data;
  if (d.scene !== undefined) {
    s = d.scene;
    // (the keys may have changed: all of it again)
    sent.clear();
    unstick();
    if (s) {
      // what is there already, then on from it
      try {
        send(takeSnaps(s, sent));
      } catch {
        /* worked out again as it goes */
      }
      schedule();
    }
  }
  if (d.resend && s) {
    for (const id of d.resend) sent.delete(id);
    send(takeSnaps(s, sent));
  }
};
