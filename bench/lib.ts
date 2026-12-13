// Shared pieces of the speed measurements (`npm run bench`, see scripts/bench.mjs): talking to the script that
// started the app, timing frames, counting pixel readbacks, and the report's tables.

/** POSTs to the bench server (scripts/bench.mjs serves the app's dev server with these routes). */
export async function post(route: string, body: unknown): Promise<void> {
  await fetch(`/__bench/${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => {});
}
/** One line in the terminal that runs the bench (and the step the report names if the app dies right after). */
export function log(line: string) {
  console.info(`[bench] ${line}`);
  void post("log", { line });
}
export async function config(): Promise<BenchConfig> {
  return (await fetch("/__bench/config")).json();
}
export interface Clip {
  name: string;
  path: string;
  codec: string;
  width: number;
  height: number;
  fps: number;
  bits: number;
  /** frames numbered in the picture (see scripts/bench.mjs): 3 grey blocks at the top left, 4 bits each */
  marked: boolean;
}
export interface BenchConfig {
  parts: string[];
  clips: Clip[];
  /** encoders the bundled ffmpeg lacked, so their clips are missing */
  missing: string[];
}
/** Working set of the app and its WebView2 processes (bytes), from the bench script; null where it cannot tell. */
export async function memory(): Promise<{ ws: number; priv: number; n: number } | null> {
  try {
    return await (await fetch("/__bench/mem")).json();
  } catch {
    return null;
  }
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export const frame = () => new Promise<number>((r) => requestAnimationFrame(r));
export async function frames(n: number) {
  for (let i = 0; i < n; i++) await frame();
}
/** Waits until `ok()` holds (checked each frame) or `ms` passes; the time it took, or null on timeout. */
export async function until(ok: () => boolean, ms: number): Promise<number | null> {
  const t0 = performance.now();
  while (performance.now() - t0 < ms) {
    if (ok()) return performance.now() - t0;
    await frame();
  }
  return null;
}
/** Main-thread time spent in this frame so far (since the frame's animation callbacks started). */
export function inFrame(): number {
  const t = document.timeline.currentTime;
  return typeof t === "number" ? performance.now() - t : 0;
}

export interface Stats {
  n: number;
  p50: number;
  p95: number;
  max: number;
  mean: number;
}
export function stats(v: number[]): Stats {
  if (!v.length) return { n: 0, p50: NaN, p95: NaN, max: NaN, mean: NaN };
  const s = [...v].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))];
  return { n: v.length, p50: q(0.5), p95: q(0.95), max: s[s.length - 1], mean: v.reduce((a, b) => a + b, 0) / v.length };
}
/** The display's refresh interval (ms), from the gaps between idle frames. */
export async function refreshInterval(): Promise<number> {
  const gaps: number[] = [];
  let last = await frame();
  for (let i = 0; i < 40; i++) {
    const t = await frame();
    gaps.push(t - last);
    last = t;
  }
  return stats(gaps).p50;
}

// ------------------------------------------------------------ pixel readbacks

/** Pixels the code read back from the graphics card (or wrote to it from memory), counted while `on`. */
export const reads = { on: false, get: 0, getBytes: 0, put: 0, putBytes: 0, gl: 0, glBytes: 0 };
export function resetReads() {
  Object.assign(reads, { get: 0, getBytes: 0, put: 0, putBytes: 0, gl: 0, glBytes: 0 });
}
export function readsNow() {
  return { get: reads.get, getMB: reads.getBytes / 1e6, put: reads.put, putMB: reads.putBytes / 1e6, gl: reads.gl, glMB: reads.glBytes / 1e6 };
}
let hooked = false;
/** Wraps getImageData, putImageData and readPixels to count calls and bytes (workers are not counted). */
export function hookReads() {
  if (hooked) return;
  hooked = true;
  for (const P of [CanvasRenderingContext2D.prototype, OffscreenCanvasRenderingContext2D.prototype] as any[]) {
    const get = P.getImageData,
      put = P.putImageData;
    P.getImageData = function (this: unknown, ...a: any[]) {
      if (reads.on) {
        reads.get++;
        reads.getBytes += Math.abs((a[2] ?? 0) * (a[3] ?? 0)) * 4;
      }
      return get.apply(this, a);
    };
    P.putImageData = function (this: unknown, ...a: any[]) {
      if (reads.on) {
        reads.put++;
        const img = a[0] as ImageData;
        reads.putBytes += a.length >= 7 ? Math.abs(a[5] * a[6]) * 4 : img.width * img.height * 4;
      }
      return put.apply(this, a);
    };
  }
  for (const P of [WebGLRenderingContext.prototype, WebGL2RenderingContext.prototype] as any[]) {
    const rp = P.readPixels;
    P.readPixels = function (this: unknown, ...a: any[]) {
      if (reads.on) {
        reads.gl++;
        reads.glBytes += Math.abs(a[2] * a[3]) * 4;
      }
      return rp.apply(this, a);
    };
  }
}

// ------------------------------------------------------------ report

export const ms = (v: number) => (Number.isFinite(v) ? (v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)) : "–");
export const mb = (v: number) => (Number.isFinite(v) ? v.toFixed(v >= 100 ? 0 : 1) : "–");
export function table(head: string[], rows: (string | number)[][]): string {
  const line = (r: (string | number)[]) => `| ${r.map((c) => String(c).replace(/\|/g, "/")).join(" | ")} |`;
  return [line(head), line(head.map(() => "---")), ...rows.map(line)].join("\n");
}
export const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 200);
