// MediaPipe's hand and body results as ours. No DOM here: the main thread and the hands worker both use it.
import type { HandRaw, Lm, PoseRaw } from "./solve";

export const lms = (a: { x: number; y: number; z: number; visibility?: number }[] | undefined): Lm[] =>
  (a ?? []).map((p) => ({ x: p.x, y: p.y, z: p.z, visibility: p.visibility }));

interface HandResult {
  landmarks?: { x: number; y: number; z: number }[][];
  worldLandmarks?: { x: number; y: number; z: number }[][];
  handedness?: { categoryName: string; score: number }[][];
}

interface PoseResult {
  landmarks?: { x: number; y: number; z: number; visibility?: number }[][];
  worldLandmarks?: { x: number; y: number; z: number; visibility?: number }[][];
}

export function handsOf(hr: HandResult): HandRaw[] {
  const out: HandRaw[] = [];
  for (let i = 0; i < (hr.landmarks?.length ?? 0); i++) {
    const c = hr.handedness?.[i]?.[0];
    // MediaPipe names hands as if the picture were mirrored (a selfie); ours is not, so its "Left" is their right
    const label = c?.categoryName === "Left" ? "Right" : "Left";
    out.push({ label, score: c?.score ?? 0.5, world: lms(hr.worldLandmarks?.[i]), image: lms(hr.landmarks![i]) });
  }
  return out;
}

export function poseOf(pr: PoseResult): PoseRaw | null {
  return pr.landmarks?.length ? { world: lms(pr.worldLandmarks?.[0]), image: lms(pr.landmarks[0]) } : null;
}

/** Messages to the hands worker and back. */
export type ToWorker =
  | { type: "init"; hand: ArrayBuffer; pose: ArrayBuffer; loader: string; binary: string }
  | { type: "frame"; bitmap: ImageBitmap; ts: number; hands: boolean; body: boolean };

export type FromWorker =
  | { type: "ready"; delegate: string }
  | { type: "error"; message: string }
  /** pose undefined: not looked for this frame (keep the last) */
  | { type: "result"; ts: number; hands: HandRaw[]; pose?: PoseRaw | null; ms: number };
