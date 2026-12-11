// A mesh's modifier stack worked out off the page (modbg.ts). In: { job, s, id, base }. Out: { job, m } or { job, err }.
import type { MeshData } from "./mesh";
import { finalMesh, type Scene3 } from "./model";

self.onmessage = (e: MessageEvent<{ job: number; s: Scene3; id: string; base: MeshData | null }>) => {
  const { job, s, id, base } = e.data;
  try {
    const o = s.objs.find((x) => x.id === id);
    const m = o ? finalMesh(o, false, false, base, s) : null;
    postMessage({ job, m });
  } catch (err) {
    postMessage({ job, err: String((err as Error)?.message ?? err) });
  }
};
