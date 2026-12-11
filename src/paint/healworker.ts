// Content-aware healing (healcore.ts) in the background, so the window keeps answering and the job can be cancelled.
// In: a HealJob. Out: { progress } now and then, then { val } with the filled pixels.
import { healCore, type HealJob } from "./healcore";

self.onmessage = (e: MessageEvent<HealJob>) => {
  let last = 0;
  const val = healCore(e.data, (f) => {
    const now = performance.now();
    if (now - last < 80) return;
    last = now;
    postMessage({ progress: f });
  });
  // the bar ends full even when the job was quicker than one progress step
  postMessage({ progress: 1 });
  postMessage({ val }, { transfer: [val.buffer] });
};
