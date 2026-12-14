// Adaptive sampling for the path tracer: the frame is cut into tiles, each tile gathers samples of its own and stops
// once its noise is low enough (an even sky after the first few, a soft shadow or a glossy reflection much later).
// It drives the path tracer's own renderer (three-gpu-pathtracer's PathTracingRenderer): the same shader and
// targets, a tile at a time, each tile blended by its own sample count. The noise of a tile is read from how much
// its picture still changes between two checks: the change between the means of n1 and n2 samples is about
// σ·√(1/n1 − 1/n2), which gives σ, and the error left after n2 samples is σ/√n2 (measured against the tile's
// brightness, as the eye sees noise).
import * as THREE from "three";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import type { WebGLPathTracer } from "three-gpu-pathtracer";

/** The parts of three-gpu-pathtracer's PathTracingRenderer driven here. */
interface PTR {
  _renderer: THREE.WebGLRenderer;
  _fsQuad: FullScreenQuad;
  _blendQuad: FullScreenQuad;
  _primaryTarget: THREE.WebGLRenderTarget;
  _blendTargets: [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget];
  _sobolTarget: THREE.WebGLRenderTarget;
  _task: Generator | null;
  alpha: boolean;
  samples: number;
  isCompiling: boolean;
  target: THREE.WebGLRenderTarget;
  material: THREE.ShaderMaterial & {
    opacity: number;
    blending: THREE.Blending;
    resolution: THREE.Vector2;
    sobolTexture: THREE.Texture;
    bounces: number;
    transmissiveBounces: number;
    seed: number;
    stratifiedTexture: { init: (a: number, b: number) => void; next: () => void };
  };
  update: () => void;
}

export interface Spent {
  cols: number;
  rows: number;
  /** samples per tile, rows from the top */
  counts: number[];
}

const COPY = new THREE.ShaderMaterial({
  uniforms: { map: { value: null } },
  vertexShader: "varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }",
  fragmentShader: "uniform sampler2D map; varying vec2 vUv; void main() { gl_FragColor = texture2D(map, vUv); }",
  blending: THREE.NoBlending,
  depthTest: false,
  depthWrite: false,
});

/** The tile grid for a picture: tiles of about 160 px, at most 12 × 8. */
export function tileGrid(w: number, h: number): { cols: number; rows: number; tw: number; th: number } {
  const cols = Math.max(1, Math.min(12, Math.ceil(w / 160))),
    rows = Math.max(1, Math.min(8, Math.ceil(h / 160)));
  return { cols, rows, tw: Math.ceil(w / cols), th: Math.ceil(h / rows) };
}

/**
 * The noise left in each tile from two pictures of it (linear RGBA rows from the bottom, as read from the target)
 * after n1 and n2 samples: the error after n2 against the tile's brightness.
 */
export function tileNoise(a: Float32Array, b: Float32Array, w: number, h: number, n1: number[], n2: number[], grid = tileGrid(w, h)): number[] {
  const { cols, rows, tw, th } = grid;
  const out: number[] = [];
  // a tile's noise is that of its noisiest block: over the whole tile a small lit object among calm sky was averaged
  // away, and the tile stopped while the object was still grainy
  const B = 16;
  for (let ty = 0; ty < rows; ty++)
    for (let tx = 0; tx < cols; tx++) {
      const t = ty * cols + tx;
      if (n1[t] >= n2[t]) {
        out.push(Infinity);
        continue;
      }
      const k = Math.sqrt(Math.max(1e-9, 1 / Math.max(1, n1[t]) - 1 / Math.max(1, n2[t])));
      const x0 = tx * tw,
        x1 = Math.min(w, (tx + 1) * tw),
        y0 = ty * th,
        y1 = Math.min(h, (ty + 1) * th);
      let worst = 0;
      for (let by = y0; by < y1; by += B)
        for (let bx = x0; bx < x1; bx += B) {
          let d = 0,
            lum = 0,
            n = 0;
          // (rows of the picture from the top: the target's rows run from the bottom)
          for (let y = by; y < Math.min(y1, by + B); y++)
            for (let x = bx; x < Math.min(x1, bx + B); x++) {
              const i = ((h - 1 - y) * w + x) * 4;
              const la = Math.min(4, 0.2126 * a[i] + 0.7152 * a[i + 1] + 0.0722 * a[i + 2]) * a[i + 3];
              const lb = Math.min(4, 0.2126 * b[i] + 0.7152 * b[i + 1] + 0.0722 * b[i + 2]) * b[i + 3];
              d += Math.abs(lb - la);
              lum += lb;
              n++;
            }
          // a sliver at the picture's edge is too few pixels to tell noise by
          if (n < (B * B) / 4 && (bx > x0 || by > y0)) continue;
          // the mean |difference| of two normals' means is σ·k·√(2/π)
          const sigma = ((d / n) * Math.sqrt(Math.PI / 2)) / k;
          const err = sigma / Math.sqrt(Math.max(1, n2[t]));
          worst = Math.max(worst, err / Math.sqrt(lum / n + 0.002));
        }
      out.push(worst);
    }
  return out;
}

function readFloat(gl: THREE.WebGLRenderer, rt: THREE.WebGLRenderTarget): Float32Array {
  const px = new Float32Array(rt.width * rt.height * 4);
  gl.readRenderTargetPixels(rt, 0, 0, rt.width, rt.height, px);
  return px;
}

/**
 * Path traces the scene set on `pt` (reset and set up) tile by tile until each tile's noise is under `threshold`
 * (each tile at least `min` samples, at most `max`). The picture is left in the path tracer's target and drawn to
 * its canvas. Returns the samples each tile took.
 */
export async function adaptiveTrace(
  pt: WebGLPathTracer,
  o: { min: number; max: number; threshold: number },
  cancel: () => boolean,
  progress: (f: number, text: string) => void,
): Promise<Spent> {
  const P = (pt as unknown as { _pathTracer: PTR })._pathTracer;
  // the reset and the size (and whether it blends by hand, for a see-through picture) go through a step of its own
  const paused = pt.pausePathTracing;
  pt.pausePathTracing = true;
  pt.renderSample();
  pt.pausePathTracing = paused;
  for (let i = 0; P.isCompiling && i < 2000; i++) await new Promise((r) => setTimeout(r, 10));
  const R = P._renderer;
  const w = P._primaryTarget.width,
    h = P._primaryTarget.height;
  const grid = tileGrid(w, h);
  const { cols, rows, tw, th } = grid;
  const T = cols * rows;
  const counts = new Array<number>(T).fill(0);
  const active = new Array<boolean>(T).fill(true);
  const max = Math.max(1, o.max),
    min = Math.max(1, Math.min(max, o.min));
  const copy = new FullScreenQuad(COPY);
  const scissor = (rt: THREE.WebGLRenderTarget, t: number) => {
    const tx = t % cols,
      ty = Math.floor(t / cols);
    const x = tx * tw,
      yTop = ty * th;
    const cw = Math.min(tw, w - x),
      ch = Math.min(th, h - yTop);
    rt.scissor.set(x, h - yTop - ch, cw, ch);
    rt.viewport.set(0, 0, w, h);
    R.setRenderTarget(rt);
    R.setScissorTest(true);
  };
  /** One sample over tile t. */
  const sample = (t: number) => {
    const m = P.material;
    const n = counts[t];
    const blend = P._blendQuad.material as THREE.ShaderMaterial & { opacity: number; target1: THREE.Texture | null; target2: THREE.Texture | null };
    if (P.alpha) {
      blend.opacity = 1 / (n + 1);
      m.blending = THREE.NoBlending;
      m.opacity = 1;
    } else {
      m.opacity = 1 / (n + 1);
      m.blending = THREE.NormalBlending;
    }
    m.resolution.set(w, h);
    m.sobolTexture = P._sobolTarget.texture;
    m.stratifiedTexture.init(20, m.bounces + m.transmissiveBounces + 5);
    m.stratifiedTexture.next();
    m.seed++;
    const auto = R.autoClear;
    R.autoClear = false;
    scissor(P._primaryTarget, t);
    P._fsQuad.render(R);
    if (P.alpha) {
      // blended by hand: the tile's running mean into the second target, then copied back into the first
      const [t1, t2] = P._blendTargets;
      blend.target1 = t1.texture;
      blend.target2 = P._primaryTarget.texture;
      scissor(t2, t);
      P._blendQuad.render(R);
      COPY.uniforms.map.value = t2.texture;
      scissor(t1, t);
      copy.render(R);
    }
    R.setScissorTest(false);
    R.setRenderTarget(null);
    R.autoClear = auto;
    counts[t]++;
  };
  // the task the path tracer runs on each update: a round over the tiles still gathering samples
  P._task = (function* () {
    for (;;) {
      let any = false;
      for (let t = 0; t < T; t++) {
        if (!active[t]) continue;
        sample(t);
        any = true;
        if (counts[t] >= max) active[t] = false;
        yield;
      }
      if (!any) yield;
    }
  })();
  let last = performance.now();
  let checkAt = min;
  let prev: Float32Array | null = null;
  let prevN = counts.slice();
  const want = T * max;
  try {
    while (active.some(Boolean)) {
      if (cancel()) throw new Error("cancelled");
      P.update();
      // a round done (every active tile as far as the others): look at the noise at the checks
      const lo = Math.min(...counts.filter((_, t) => active[t]));
      if (lo >= checkAt && active.some(Boolean)) {
        const now = readFloat(R, P.target);
        if (prev) {
          const noise = tileNoise(prev, now, w, h, prevN, counts, grid);
          noise.forEach((e, t) => {
            if (active[t] && counts[t] >= min && e < o.threshold) active[t] = false;
          });
        }
        prev = now;
        prevN = counts.slice();
        checkAt = Math.min(max, Math.max(lo + 2, Math.ceil(lo * 1.3)));
      }
      if (performance.now() - last > 120) {
        last = performance.now();
        const done = counts.reduce((a, n, t) => a + (active[t] ? n : max), 0);
        progress(done / want, `${Math.round(counts.reduce((a, b) => a + b, 0) / T)} / ${max}`);
        await new Promise((r) => setTimeout(r, 0));
      }
    }
  } finally {
    copy.dispose();
    P._task = null;
  }
  // its own count (the canvas shows the traced picture from there on), and the picture to the canvas
  P.samples = Math.max(...counts);
  pt.pausePathTracing = true;
  try {
    pt.renderSample();
  } finally {
    pt.pausePathTracing = paused;
  }
  return { cols, rows, counts };
}
