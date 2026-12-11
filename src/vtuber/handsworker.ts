// The hands and the body, tracked off the main thread: the face (what matters most) gets the main thread to itself,
// and the hands' ~10–20 ms no longer hold back the camera's next frame. The main thread sends a picture when this
// is free (never a queue), and takes what comes back with its next frame.
import { HandLandmarker, PoseLandmarker } from "@mediapipe/tasks-vision";
import { handsOf, poseOf, type FromWorker, type ToWorker } from "./mpres";

let hand: HandLandmarker | null = null;
let pose: PoseLandmarker | null = null;
let n = 0;

const post = (m: FromWorker) => (self as unknown as Worker).postMessage(m);

async function init(m: Extract<ToWorker, { type: "init" }>) {
  const fileset = { wasmLoaderPath: m.loader, wasmBinaryPath: m.binary };
  // MediaPipe clears its global factory after each task it makes, and a module imported again is not run again:
  // the factory is put back before each one (in a page a classic script is simply loaded again)
  const loader = (await import(/* @vite-ignore */ m.loader)) as { default: unknown };
  const g = self as unknown as { ModuleFactory?: unknown };
  let delegate = "GPU";
  const make = async <T>(f: (d: "GPU" | "CPU") => Promise<T>): Promise<T> => {
    g.ModuleFactory ??= loader.default;
    try {
      return await f(delegate as "GPU" | "CPU");
    } catch {
      delegate = "CPU";
      g.ModuleFactory ??= loader.default;
      return f("CPU");
    }
  };
  hand = await make((d) =>
    HandLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetBuffer: new Uint8Array(m.hand), delegate: d },
      runningMode: "VIDEO",
      numHands: 2,
      minHandDetectionConfidence: 0.35,
      minHandPresenceConfidence: 0.35,
      minTrackingConfidence: 0.3,
    }),
  );
  pose = await make((d) =>
    PoseLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetBuffer: new Uint8Array(m.pose), delegate: d },
      runningMode: "VIDEO",
      numPoses: 1,
      minPoseDetectionConfidence: 0.3,
      minPosePresenceConfidence: 0.3,
      minTrackingConfidence: 0.3,
    }),
  );
  post({ type: "ready", delegate });
}

function frame(m: Extract<ToWorker, { type: "frame" }>) {
  const t0 = performance.now();
  try {
    const hands = m.hands && hand ? handsOf(hand.detectForVideo(m.bitmap, m.ts)) : [];
    // the body every other picture while the hands are on (the arms move slower than the fingers)
    let p: ReturnType<typeof poseOf> | undefined;
    if (m.body && pose && (!m.hands || n % 2 === 0)) p = poseOf(pose.detectForVideo(m.bitmap, m.ts));
    else if (!m.body) p = null;
    n++;
    post({ type: "result", ts: m.ts, hands, pose: p, ms: performance.now() - t0 });
  } catch (e) {
    post({ type: "error", message: String(e) });
  } finally {
    m.bitmap.close();
  }
}

self.onmessage = (ev: MessageEvent<ToWorker>) => {
  const m = ev.data;
  if (m.type === "init") init(m).catch((e) => post({ type: "error", message: String(e) }));
  else if (m.type === "frame") frame(m);
};
