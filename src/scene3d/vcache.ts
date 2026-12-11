// A vertex cache on a mesh object: its points for each frame (imported from a USD file), played back with the scene.
import type { MeshData } from "./mesh";

export interface VertexCache {
  /** the first frame */
  start: number;
  /** the points (three numbers per vertex) for each frame from `start` */
  pts: number[][];
}

/** The mesh with the cache's points at `frame` (between whole frames: between their points; outside: the ends). */
export function cacheAt(c: VertexCache, frame: number, m: MeshData): MeshData {
  if (!c.pts.length) return m;
  const x = Math.max(0, Math.min(c.pts.length - 1, frame - c.start));
  const i = Math.floor(x),
    k = x - i;
  const a = c.pts[i],
    b = c.pts[Math.min(c.pts.length - 1, i + 1)];
  if (a.length !== m.v.length) return m;
  const v = k > 1e-6 && b.length === a.length ? a.map((p, j) => p + (b[j] - p) * k) : a.slice();
  return { ...m, v };
}
