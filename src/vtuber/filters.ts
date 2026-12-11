// Smoothing for tracking values (no DOM, no three.js: the tests load it alone).
//
// The One Euro filter (Casiez et al. 2012): a low-pass filter whose cutoff rises with the speed of the signal, so a
// still face does not shake (low cutoff) and a fast turn does not lag (high cutoff). It is what keeps tracking calm in
// poor light, where the landmarks jitter by a few pixels from frame to frame.

const alphaOf = (cutoff: number, dt: number) => {
  const tau = 1 / (2 * Math.PI * cutoff);
  return 1 / (1 + tau / dt);
};

export class OneEuro {
  private x: number | null = null;
  private dx = 0;
  constructor(
    public minCutoff = 1.5,
    public beta = 0.6,
    public dCutoff = 1,
  ) {}
  reset(v: number | null = null) {
    this.x = v;
    this.dx = 0;
  }
  get value() {
    return this.x ?? 0;
  }
  /** The filtered value of `v`, `dt` seconds after the last one. */
  next(v: number, dt: number): number {
    if (!Number.isFinite(v)) return this.value;
    if (this.x === null || !(dt > 0)) {
      this.x = v;
      return v;
    }
    const d = (v - this.x) / dt;
    this.dx += alphaOf(this.dCutoff, dt) * (d - this.dx);
    const cutoff = this.minCutoff + this.beta * Math.abs(this.dx);
    this.x += alphaOf(cutoff, dt) * (v - this.x);
    return this.x;
  }
}

/** One Euro filters for a set of named values (blendshapes), created as they are first seen. */
export class OneEuroMap {
  private f = new Map<string, OneEuro>();
  constructor(
    public minCutoff = 1.5,
    public beta = 0.6,
  ) {}
  setParams(minCutoff: number, beta: number) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    for (const f of this.f.values()) {
      f.minCutoff = minCutoff;
      f.beta = beta;
    }
  }
  next(key: string, v: number, dt: number): number {
    let f = this.f.get(key);
    if (!f) this.f.set(key, (f = new OneEuro(this.minCutoff, this.beta)));
    return f.next(v, dt);
  }
  reset() {
    this.f.clear();
  }
}

/** The smoothing slider (0 quick … 1 calm) as One Euro parameters. */
export function euroParams(smooth: number): { minCutoff: number; beta: number } {
  const s = Math.max(0, Math.min(1, smooth));
  // 4 Hz (barely filtered) … 0.25 Hz (very calm); beta lets fast moves through either way
  return { minCutoff: 4 * Math.pow(1 / 16, s), beta: 0.9 - 0.6 * s };
}

/**
 * A value's own range learned as it goes (each person's face differs, and in the dark MediaPipe's values shrink: an
 * eye fully closed may read 0.5). `lo` drops at once to a smaller value and creeps up slowly; `hi` likewise the other
 * way. The output is the value within that range, 0…1, at least `minSpan` wide so noise is never blown up.
 */
export class AutoRange {
  lo: number;
  hi: number;
  constructor(
    lo: number,
    hi: number,
    public minSpan = 0.3,
    /** how fast lo and hi creep back (per second, as a part of the gap): about 10 s to forget an old extreme */
    public relax = 0.1,
  ) {
    this.lo = lo;
    this.hi = hi;
  }
  next(v: number, dt: number): number {
    if (!Number.isFinite(v)) return 0;
    const k = Math.min(1, this.relax * Math.max(0, dt));
    if (v < this.lo) this.lo = v;
    else this.lo += (v - this.lo) * k * 0.5;
    if (v > this.hi) this.hi = v;
    else this.hi += (v - this.hi) * k;
    const span = Math.max(this.minSpan, this.hi - this.lo);
    return Math.max(0, Math.min(1, (v - this.lo) / span));
  }
  /** Sets the range from a calibration: its span is the span, and it drifts only slowly after (`relax`). */
  set(lo: number, hi: number, relax = 0.02) {
    if (!(Number.isFinite(lo) && Number.isFinite(hi)) || hi <= lo) return;
    this.lo = lo;
    this.hi = hi;
    this.minSpan = Math.max(0.02, (hi - lo) * 0.9);
    this.relax = relax;
  }
}

/** Holds a value for a while after its source went away, then eases it to `rest` (tracking lost for a moment). */
export class Hold {
  private since = Infinity;
  constructor(
    public holdS = 0.35,
    public fadeS = 0.6,
  ) {}
  /** The weight of the last seen value: 1 while seen and for `holdS` after, then down to 0 over `fadeS`. */
  weight(seen: boolean, now: number): number {
    if (seen) {
      this.since = Infinity;
      return 1;
    }
    if (this.since === Infinity) this.since = now;
    const t = now - this.since - this.holdS;
    return t <= 0 ? 1 : Math.max(0, 1 - t / this.fadeS);
  }
}

export const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : Number.isFinite(v) ? v : 0);
export const lerp = (a: number, b: number, k: number) => a + (b - a) * k;
/** Frame-rate independent easing toward a target: the part of the gap to close after `dt` at `rate` per second. */
export const ease = (rate: number, dt: number) => 1 - Math.exp(-rate * Math.max(0, dt));
