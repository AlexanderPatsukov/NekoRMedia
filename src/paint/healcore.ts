// Content-aware healing on plain arrays (no canvases, no page), so the same code runs on the page and in the
// background worker (healworker.ts); retouch.ts reads the pixels and blends the result back.
//
// The hole is rebuilt from small patches of the picture around it, the way Photoshop's content-aware fill works: on an
// image pyramid, coarse to fine, every patch that touches the hole finds its most similar patch in the sampling area
// (PatchMatch), and each hole pixel becomes the weighted vote of the patches over it. With the fill's adaptation
// settings a patch may also be turned, scaled, mirrored or shifted in colour to fit its new place.

export interface HealAdapt {
  /** how far a patch's colour may shift to fit, 0..255 per channel; 0 copies it as it is */
  color: number;
  /** largest turn of a patch, degrees: 0 none, 180 any */
  rotate: number;
  /** patches may be 0.8–1.25 times their size */
  scale: boolean;
  /** patches may be mirrored */
  mirror: boolean;
}
export const NO_ADAPT: HealAdapt = { color: 0, rotate: 0, scale: false, mirror: false };

export interface HealJob {
  w: number;
  h: number;
  /** RGBA, 0..255; the hole's pixels are replaced */
  val: Float32Array;
  /** 1 = to be filled */
  hole: Uint8Array;
  /** 1 = patches may come from here; null: anywhere outside the hole */
  allow: Uint8Array | null;
  /** the hole's bounding size */
  bw: number;
  bh: number;
  adapt: HealAdapt;
}

interface Level {
  w: number;
  h: number;
  val: Float32Array;
  hole: Uint8Array;
  allow: Uint8Array | null;
}
/** Nearest-neighbour field of a level: for each patch centre near the hole (`tIdx`, -1 elsewhere), its source. */
interface Nnf {
  tIdx: Int32Array;
  /** source centre */
  nnf: Int32Array;
  /** source transform (index into the transform list) */
  ntf: Uint16Array;
}

const PR = 3; // patch radius (7×7 patches)
const SPAN = 2 * PR + 1;
const NP = SPAN * SPAN;
/** random-search radius below the coarsest level */
const REACH = 24;
/** how strongly the vote favours the closest patches (smaller: more) */
const VOTE_SHARP = 0.15;

/** A patch transform: for each patch pixel (row by row), where it is taken from relative to the source centre. */
interface Tf {
  ox: Int8Array;
  oy: Int8Array;
  /** where one step right and one step down go */
  ux: number;
  uy: number;
  vx: number;
  vy: number;
}

/** The transforms the adaptation settings allow; the first is always "as it is". */
function transforms(a: HealAdapt): Tf[] {
  const angles = [0];
  if (a.rotate > 0) {
    const step = a.rotate <= 20 ? 5 : a.rotate <= 45 ? 10 : 15;
    for (let g = step; g <= Math.min(180, a.rotate) + 1e-9; g += step) {
      angles.push(g);
      if (g < 180) angles.push(-g);
    }
  }
  const scales = a.scale ? [1, 0.8, 0.9, 1.12, 1.25] : [1];
  const flips = a.mirror ? [1, -1] : [1];
  const out: Tf[] = [];
  for (const f of flips)
    for (const s of scales)
      for (const g of angles) {
        const c = Math.cos((g * Math.PI) / 180) * s,
          sn = Math.sin((g * Math.PI) / 180) * s;
        const map = (dx: number, dy: number): [number, number] => [Math.round(c * dx * f - sn * dy), Math.round(sn * dx * f + c * dy)];
        const ox = new Int8Array(NP),
          oy = new Int8Array(NP);
        for (let dy = -PR, k = 0; dy <= PR; dy++)
          for (let dx = -PR; dx <= PR; dx++, k++) [ox[k], oy[k]] = map(dx, dy);
        const [ux, uy] = map(1, 0),
          [vx, vy] = map(0, 1);
        out.push({ ox, oy, ux, uy, vx, vy });
      }
  return out;
}

/** Fills `job.hole` in `job.val` (and returns it). `progress` gets 0..1 now and then. */
export function healCore(job: HealJob, progress?: (f: number) => void): Float32Array {
  const L0: Level = { w: job.w, h: job.h, val: job.val, hole: job.hole, allow: job.allow };
  // pyramid, down to where the hole is a few pixels across
  const levels: Level[] = [L0];
  for (let k = 1; ; k++) {
    const p = levels[levels.length - 1];
    if (Math.max(job.bw, job.bh) / 2 ** (k - 1) <= 14 || p.w < 48 || p.h < 48) break;
    levels.push(down(p));
  }
  const top = levels.length - 1;
  const iters = (k: number) => (k === 0 ? 3 : k === top ? 6 : 4);
  // work per level, for the progress: hole pixels × rounds
  const work = levels.map((L, k) => {
    let n = 0;
    for (let i = 0; i < L.w * L.h; i++) n += L.hole[i];
    return n * iters(k);
  });
  const total = work.reduce((a, b) => a + b, 0) || 1;
  let done = 0;
  const tfs = transforms(job.adapt);
  let prev: { nnf: Nnf; from: Level } | null = null;
  for (let k = top; k >= 0; k--) {
    const L = levels[k];
    if (k === top) fillOnion(L);
    else up(levels[k + 1], L);
    const tick = () => {
      done += work[k] / iters(k);
      progress?.(Math.min(1, done / total));
    };
    const r = synth(L, prev, iters(k), tfs, job.adapt.color, tick);
    // a level with nothing to copy keeps its first guess; the next one starts afresh
    prev = r ? { nnf: r, from: L } : null;
    if (!r) done += work[k];
  }
  progress?.(1);
  return L0.val;
}

function down(p: Level): Level {
  const w = Math.ceil(p.w / 2),
    h = Math.ceil(p.h / 2);
  const val = new Float32Array(w * h * 4);
  const hole = new Uint8Array(w * h);
  const allow = p.allow ? new Uint8Array(w * h) : null;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      let n = 0;
      for (let dy = 0; dy < 2; dy++)
        for (let dx = 0; dx < 2; dx++) {
          const sx = x * 2 + dx,
            sy = y * 2 + dy;
          if (sx >= p.w || sy >= p.h) continue;
          const j = sy * p.w + sx;
          // a coarse pixel may be sampled when any of its four is
          if (allow && p.allow![j]) allow[i] = 1;
          if (p.hole[j]) {
            hole[i] = 1;
            continue;
          }
          for (let ch = 0; ch < 4; ch++) val[i * 4 + ch] += p.val[j * 4 + ch];
          n++;
        }
      if (n) for (let ch = 0; ch < 4; ch++) val[i * 4 + ch] /= n;
    }
  return { w, h, val, hole, allow };
}

/** First guess at the coarsest level: the hole filled from its edge inwards with the average of filled neighbours. */
function fillOnion(L: Level) {
  const { w, h, val, hole } = L;
  const done = new Uint8Array(w * h);
  let left: number[] = [];
  for (let i = 0; i < w * h; i++) hole[i] ? left.push(i) : (done[i] = 1);
  while (left.length) {
    const next: number[] = [];
    const ready: [number, number[]][] = [];
    for (const i of left) {
      const x = i % w,
        y = (i / w) | 0;
      const ns = [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1].filter((n) => n >= 0 && done[n]);
      if (ns.length) ready.push([i, ns]);
      else next.push(i);
    }
    if (!ready.length) break;
    for (const [i, ns] of ready) {
      for (let ch = 0; ch < 4; ch++) {
        let s = 0;
        for (const n of ns) s += val[n * 4 + ch];
        val[i * 4 + ch] = s / ns.length;
      }
    }
    for (const [i] of ready) done[i] = 1;
    left = next;
  }
}

/** A coarse level's result as the first guess for the hole of the next finer level. */
function up(c: Level, f: Level) {
  for (let y = 0; y < f.h; y++)
    for (let x = 0; x < f.w; x++) {
      const i = y * f.w + x;
      if (!f.hole[i]) continue;
      const j = Math.min(c.h - 1, y >> 1) * c.w + Math.min(c.w - 1, x >> 1);
      for (let ch = 0; ch < 4; ch++) f.val[i * 4 + ch] = c.val[j * 4 + ch];
    }
}

/** Box sums of a 0/1 mask, for "does this box touch it?". */
function boxSums(m: Uint8Array, w: number, h: number) {
  const s = new Int32Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += m[y * w + x];
      s[(y + 1) * (w + 1) + x + 1] = s[y * (w + 1) + x + 1] + row;
    }
  }
  return (x0: number, y0: number, x1: number, y1: number) => {
    x0 = Math.max(0, x0);
    y0 = Math.max(0, y0);
    x1 = Math.min(w, x1);
    y1 = Math.min(h, y1);
    return s[y1 * (w + 1) + x1] - s[y0 * (w + 1) + x1] - s[y1 * (w + 1) + x0] + s[y0 * (w + 1) + x0];
  };
}

/** Expectation-maximisation at one level: PatchMatch the hole's patches, then vote. Null if nothing can be copied. */
function synth(L: Level, init: { nnf: Nnf; from: Level } | null, iters: number, tfs: Tf[], colorLimit: number, tick: () => void): Nnf | null {
  const { w, h, val, hole, allow } = L;
  const r = PR;
  const NT = tfs.length;
  // how far a transformed patch reaches from its centre
  let E = r;
  for (const tf of tfs) for (let k = 0; k < NP; k++) E = Math.max(E, Math.abs(tf.ox[k]), Math.abs(tf.oy[k]));
  // source centres: the whole (turned) patch inside the level, in the sampling area and clear of the hole
  const banned = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) banned[i] = hole[i] || (allow && !allow[i]) ? 1 : 0;
  const bannedIn = boxSums(banned, w, h);
  const valid = new Uint8Array(w * h);
  const srcList: number[] = [];
  for (let y = E; y < h - E; y++)
    for (let x = E; x < w - E; x++)
      if (!bannedIn(x - E, y - E, x + E + 1, y + E + 1)) {
        valid[y * w + x] = 1;
        srcList.push(y * w + x);
      }
  if (!srcList.length) {
    for (let i = 0; i < iters; i++) tick();
    return null;
  }
  // target centres: patches that touch the hole
  const holeIn = boxSums(hole, w, h);
  const tIdx = new Int32Array(w * h).fill(-1);
  const targets: number[] = [];
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      if (holeIn(x - r, y - r, x + r + 1, y + r + 1)) {
        tIdx[y * w + x] = targets.length;
        targets.push(y * w + x);
      }
  const T = targets.length;
  const nnf = new Int32Array(T);
  const ntf = new Uint16Array(T);
  const nd = new Float32Array(T);
  // each match's colour shift (with colour adaptation)
  const mus = colorLimit > 0 ? new Float32Array(T * 3) : null;
  let seed = 1234567;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const randomSrc = () => srcList[(rnd() * srcList.length) | 0];

  // patch pixel offsets: in the target (row by row) and, per transform, in the source
  const kx = new Int8Array(NP),
    ky = new Int8Array(NP),
    coff = new Int32Array(NP);
  for (let dy = -r, k = 0; dy <= r; dy++)
    for (let dx = -r; dx <= r; dx++, k++) {
      kx[k] = dx;
      ky[k] = dy;
      coff[k] = dy * w + dx;
    }
  const soff = tfs.map((tf) => Int32Array.from({ length: NP }, (_, k) => tf.oy[k] * w + tf.ox[k]));

  let m0 = 0,
    m1 = 0,
    m2 = 0;
  /**
   * Sum of squared differences of the patch at `c` and the source patch at `s` through transform `tf`. Without
   * colour adaptation it stops early once above `best`; with it, the best colour shift is left in m0..m2.
   */
  const dist = (c: number, s: number, tf: number, best: number) => {
    const cx = c % w,
      cy = (c / w) | 0;
    const inside = cx >= r && cy >= r && cx < w - r && cy < h - r;
    const so = soff[tf];
    if (!mus) {
      let d = 0;
      for (let k = 0; k < NP; k++) {
        if (!inside) {
          const tx = cx + kx[k],
            ty = cy + ky[k];
          if (tx < 0 || ty < 0 || tx >= w || ty >= h) continue;
        }
        const a = (c + coff[k]) * 4,
          b = (s + so[k]) * 4;
        const e0 = val[a] - val[b],
          e1 = val[a + 1] - val[b + 1],
          e2 = val[a + 2] - val[b + 2],
          e3 = val[a + 3] - val[b + 3];
        d += e0 * e0 + e1 * e1 + e2 * e2 + e3 * e3;
        if (kx[k] === r && d > best) return d;
      }
      return d;
    }
    // the shift is measured on the patch's known pixels only: inside the hole the current guess is still a blur,
    // and fitting to it would pull every copy towards grey
    let n = 0,
      s0 = 0,
      s1 = 0,
      s2 = 0,
      q = 0,
      nk = 0,
      k0 = 0,
      k1 = 0,
      k2 = 0;
    for (let k = 0; k < NP; k++) {
      if (!inside) {
        const tx = cx + kx[k],
          ty = cy + ky[k];
        if (tx < 0 || ty < 0 || tx >= w || ty >= h) continue;
      }
      const ti = c + coff[k];
      const a = ti * 4,
        b = (s + so[k]) * 4;
      const e0 = val[a] - val[b],
        e1 = val[a + 1] - val[b + 1],
        e2 = val[a + 2] - val[b + 2],
        e3 = val[a + 3] - val[b + 3];
      s0 += e0;
      s1 += e1;
      s2 += e2;
      q += e0 * e0 + e1 * e1 + e2 * e2 + e3 * e3;
      n++;
      if (!hole[ti]) {
        k0 += e0;
        k1 += e1;
        k2 += e2;
        nk++;
      }
    }
    if (!n) return 0;
    const lim = colorLimit;
    // a patch with nothing known (deep in the hole) is copied as it is
    m0 = nk ? Math.max(-lim, Math.min(lim, k0 / nk)) : 0;
    m1 = nk ? Math.max(-lim, Math.min(lim, k1 / nk)) : 0;
    m2 = nk ? Math.max(-lim, Math.min(lim, k2 / nk)) : 0;
    // Σ(e − μ)² = Σe² − 2μΣe + nμ²
    return q - 2 * (m0 * s0 + m1 * s1 + m2 * s2) + n * (m0 * m0 + m1 * m1 + m2 * m2);
  };
  const keepMu = (t: number) => {
    if (!mus) return;
    mus[t * 3] = m0;
    mus[t * 3 + 1] = m1;
    mus[t * 3 + 2] = m2;
  };
  /** Takes source `s` through transform `tf` for target `t` (centre `c`) if its patch is closer. */
  const tryS = (t: number, c: number, s: number, tf: number) => {
    if (s < 0 || s >= w * h || !valid[s] || (s === nnf[t] && tf === ntf[t])) return;
    const d = dist(c, s, tf, nd[t]);
    if (d < nd[t]) {
      nd[t] = d;
      nnf[t] = s;
      ntf[t] = tf;
      keepMu(t);
    }
  };

  // first guess: the coarser level's matches, scaled up
  for (let t = 0; t < T; t++) {
    const c = targets[t];
    let s = -1,
      tf = 0;
    if (init) {
      const cx = c % w,
        cy = (c / w) | 0;
      const C = init.from;
      const ct = init.nnf.tIdx[Math.min(C.h - 1, cy >> 1) * C.w + Math.min(C.w - 1, cx >> 1)];
      if (ct >= 0) {
        const cs = init.nnf.nnf[ct];
        const sx = (cs % C.w) * 2 + (cx & 1),
          sy = ((cs / C.w) | 0) * 2 + (cy & 1);
        if (sx < w && sy < h && valid[sy * w + sx]) {
          s = sy * w + sx;
          tf = init.nnf.ntf[ct];
        }
      }
    }
    nnf[t] = s >= 0 ? s : randomSrc();
    ntf[t] = s >= 0 ? tf : 0;
  }
  const reach = init ? Math.min(Math.max(w, h), REACH) : Math.max(w, h);

  const acc = new Float32Array(w * h * 4);
  const wsum = new Float32Array(w * h);
  for (let it = 0; it < iters; it++) {
    for (let t = 0; t < T; t++) {
      nd[t] = dist(targets[t], nnf[t], ntf[t], Infinity);
      keepMu(t);
    }
    // PatchMatch: propagation from neighbours, then random search; one scan per round below the coarsest level
    // (the matches start good there), turning direction each round
    for (let pass = 0; pass < (init ? 1 : 2); pass++) {
      const fwd = (it + pass) % 2 === 0;
      const step = fwd ? 1 : -1;
      for (let k = 0; k < T; k++) {
        const t = fwd ? k : T - 1 - k;
        const c = targets[t];
        const cx = c % w,
          cy = (c / w) | 0;
        // the neighbour's match, moved one step the way that match is turned
        const nx = cx - step;
        if (nx >= 0 && nx < w) {
          const n = tIdx[cy * w + nx];
          if (n >= 0) {
            const f = tfs[ntf[n]];
            const sx = (nnf[n] % w) + step * f.ux,
              sy = ((nnf[n] / w) | 0) + step * f.uy;
            if (sx >= 0 && sy >= 0 && sx < w && sy < h) tryS(t, c, sy * w + sx, ntf[n]);
          }
        }
        const ny = cy - step;
        if (ny >= 0 && ny < h) {
          const n = tIdx[ny * w + cx];
          if (n >= 0) {
            const f = tfs[ntf[n]];
            const sx = (nnf[n] % w) + step * f.vx,
              sy = ((nnf[n] / w) | 0) + step * f.vy;
            if (sx >= 0 && sy >= 0 && sx < w && sy < h) tryS(t, c, sy * w + sx, ntf[n]);
          }
        }
        // random search around the current match (and, with adaptation, other turns of it)
        let R = reach;
        const sx0 = nnf[t] % w,
          sy0 = (nnf[t] / w) | 0;
        if (NT > 1) tryS(t, c, nnf[t], (rnd() * NT) | 0);
        while (R >= 1) {
          const sx = Math.min(w - E - 1, Math.max(E, Math.round(sx0 + (rnd() * 2 - 1) * R))),
            sy = Math.min(h - E - 1, Math.max(E, Math.round(sy0 + (rnd() * 2 - 1) * R)));
          tryS(t, c, sy * w + sx, NT > 1 && rnd() < 0.5 ? (rnd() * NT) | 0 : ntf[t]);
          R = Math.floor(R / 2);
        }
      }
    }
    // vote: each hole pixel is the weighted average of what the patches over it bring
    const sorted = Float32Array.from(nd).sort();
    // sharp weights: the closest patches decide; a softer average washes big holes out to a blur
    const sig2 = Math.max(1, sorted[Math.floor(T * 0.5)] / NP) * (it === iters - 1 ? 0.5 : 1) * VOTE_SHARP;
    acc.fill(0);
    wsum.fill(0);
    for (let t = 0; t < T; t++) {
      const c = targets[t],
        s = nnf[t];
      const so = soff[ntf[t]];
      const cx = c % w,
        cy = (c / w) | 0;
      const wt = Math.exp(-nd[t] / NP / (2 * sig2)) + 1e-6;
      const u0 = mus ? mus[t * 3] : 0,
        u1 = mus ? mus[t * 3 + 1] : 0,
        u2 = mus ? mus[t * 3 + 2] : 0;
      for (let k = 0; k < NP; k++) {
        const tx = cx + kx[k],
          ty = cy + ky[k];
        if (tx < 0 || ty < 0 || tx >= w || ty >= h) continue;
        const q = ty * w + tx;
        if (!hole[q]) continue;
        const b = (s + so[k]) * 4;
        acc[q * 4] += (val[b] + u0) * wt;
        acc[q * 4 + 1] += (val[b + 1] + u1) * wt;
        acc[q * 4 + 2] += (val[b + 2] + u2) * wt;
        acc[q * 4 + 3] += val[b + 3] * wt;
        wsum[q] += wt;
      }
    }
    for (let q = 0; q < w * h; q++) {
      if (!hole[q] || !wsum[q]) continue;
      for (let ch = 0; ch < 4; ch++) val[q * 4 + ch] = Math.max(0, Math.min(255, acc[q * 4 + ch] / wsum[q]));
    }
    tick();
  }
  return { tIdx, nnf, ntf };
}
