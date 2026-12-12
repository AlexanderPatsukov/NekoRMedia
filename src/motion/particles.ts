// Particles: the simulation behind the Graphics tab's particle effect, in the manner of After Effects' Particular and
// CC Particle World. It keeps no state between frames: every particle is worked out again from the moment it was born
// (its index picks its random numbers), so any frame can be drawn on its own, in any order, the same every time.
// The physics is fixed steps from birth to now, so a frame's particles are the previous frame's moved on.

/** Where the settings come from: a value at a layer-local moment, and whether it changes over time at all. */
export interface PSource {
  v(key: string, t: number): number[];
  varies(key: string): boolean;
}

/** The layer's picture, small, for the layer emitter: RGBA rows top first (premultiplied), `sx`×`sy` layer px a pixel. */
export interface PixelMap {
  w: number;
  h: number;
  data: Uint8Array | Uint8ClampedArray;
  sx: number;
  sy: number;
}

export interface SimOpts {
  /** the layer's size (px) */
  size: [number, number];
  pixels?: PixelMap | null;
  /** most particles alive at once (the newest are kept) */
  max?: number;
}

/** Floats a particle: x y size rotation(rad) r g b(0..1) alpha vx vy seed(0..1). */
export const PF = 12;
export const MAX_PARTICLES = 20000;

export interface Sim {
  n: number;
  data: Float32Array;
}

export const EMITTERS = ["point", "line", "box", "disc", "ring", "pixels"] as const;
export const DIR_MODES = ["directional", "all", "both", "outward"] as const;
export const PTYPES = ["soft", "glow", "circle", "square", "star", "spark", "smoke", "ring", "bubble", "comp"] as const;
export const SIZE_LIFE = ["const", "grow", "shrink", "growShrink"] as const;
export const OP_LIFE = ["const", "fadeOut", "fadeInOut", "flicker"] as const;

// ------------------------------------------------------------ random numbers and noise

/** A random number in [0, 1) for particle `i`'s `k`-th property. */
export function rnd(i: number, k: number, seed: number): number {
  let h = Math.imul((i | 0) ^ 0x2c1b3c6d, 0x9e3779b1) ^ Math.imul((k + 1) | 0, 0x85ebca6b) ^ Math.imul((seed | 0) + 0x7f4a7c15, 0xc2b2ae35);
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d);
  h ^= h >>> 15;
  h = Math.imul(h, 0x846ca68b);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function lat(x: number, y: number, z: number): number {
  let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(z, 1440662683)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** Value noise in 3D with its x and y slopes: [value, d/dx, d/dy]. */
export function noiseD(x: number, y: number, z: number, out: number[]): number[] {
  const xi = Math.floor(x),
    yi = Math.floor(y),
    zi = Math.floor(z);
  const fx = x - xi,
    fy = y - yi,
    fz = z - zi;
  const ux = fx * fx * (3 - 2 * fx),
    uy = fy * fy * (3 - 2 * fy),
    uz = fz * fz * (3 - 2 * fz);
  const dux = 6 * fx * (1 - fx),
    duy = 6 * fy * (1 - fy);
  // the two z layers, then blended
  const a0 = lat(xi, yi, zi) * (1 - uz) + lat(xi, yi, zi + 1) * uz;
  const b0 = lat(xi + 1, yi, zi) * (1 - uz) + lat(xi + 1, yi, zi + 1) * uz;
  const c0 = lat(xi, yi + 1, zi) * (1 - uz) + lat(xi, yi + 1, zi + 1) * uz;
  const d0 = lat(xi + 1, yi + 1, zi) * (1 - uz) + lat(xi + 1, yi + 1, zi + 1) * uz;
  const k1 = b0 - a0,
    k2 = c0 - a0,
    k3 = a0 - b0 - c0 + d0;
  out[0] = a0 + k1 * ux + k2 * uy + k3 * ux * uy;
  out[1] = (k1 + k3 * uy) * dux;
  out[2] = (k2 + k3 * ux) * duy;
  return out;
}

const nd = [0, 0, 0];
/**
 * Turbulence: a swirling flow without sources or sinks (the curl of two octaves of noise), px/s at `amount`.
 * Writes [vx, vy] into `out`.
 */
export function flow(x: number, y: number, time: number, amount: number, scale: number, out: number[]): number[] {
  const s = Math.max(1, scale);
  const u = x / s,
    v = y / s;
  noiseD(u, v, time, nd);
  let dx = nd[1],
    dy = nd[2];
  noiseD(u * 2 + 13.1, v * 2 + 7.7, time * 1.7 + 3.3, nd);
  dx += nd[1];
  dy += nd[2];
  // curl of a scalar field: (dψ/dy, −dψ/dx); the slopes are per noise unit, about 1.5 at most
  out[0] = (dy * amount) / 1.5;
  out[1] = (-dx * amount) / 1.5;
  return out;
}

// ------------------------------------------------------------ births

interface Birth {
  i: number;
  tb: number;
  /** a burst's particles share their moment and emitter place */
  burst: boolean;
}

const one = (s: PSource, key: string, t: number) => s.v(key, t)[0] ?? 0;
const choice = (s: PSource, key: string, t: number) => Math.round(one(s, key, t));

/** The moments particles were born at, oldest first, of those that may still be alive at `t` (at most `max`). */
export function births(s: PSource, t: number, span: number, max: number): Birth[] {
  const out: Birth[] = [];
  if (choice(s, "mode", t) === 1) {
    const b0 = one(s, "burstAt", t),
      every = one(s, "burstEvery", t);
    if (t < b0) return out;
    const jmax = every > 1e-3 ? Math.floor((t - b0) / every + 1e-9) : 0;
    const jmin = every > 1e-3 ? Math.max(0, Math.ceil((t - span - b0) / every - 1e-9)) : 0;
    if (every <= 1e-3 && t - b0 > span) return out;
    for (let j = jmax; j >= jmin && out.length < max; j--) {
      const tb = b0 + j * every;
      const n = Math.max(0, Math.min(MAX_PARTICLES, Math.round(one(s, "burst", tb))));
      for (let k = n - 1; k >= 0 && out.length < max; k--) out.push({ i: j * 65536 + k, tb, burst: true });
    }
    return out.reverse();
  }
  const start = -Math.max(0, one(s, "prerun", t));
  if (t < start) return out;
  if (!s.varies("rate")) {
    const r = one(s, "rate", t);
    if (r <= 0) return out;
    const imax = Math.floor((t - start) * r + 1e-9);
    const imin = Math.max(0, Math.ceil((t - span - start) * r - 1e-9), imax - max + 1);
    for (let i = imin; i <= imax; i++) out.push({ i, tb: start + i / r, burst: false });
    return out;
  }
  // a keyed rate: the number born so far, summed in small steps
  const len = t - start;
  const h = Math.max(1 / 240, len / 6000);
  const n = Math.max(1, Math.ceil(len / h));
  const cum = new Float64Array(n + 1);
  let prev = Math.max(0, one(s, "rate", start));
  for (let j = 1; j <= n; j++) {
    const tj = Math.min(t, start + j * h);
    const r = Math.max(0, one(s, "rate", tj));
    cum[j] = cum[j - 1] + ((prev + r) / 2) * (tj - (start + (j - 1) * h));
    prev = r;
  }
  const at = (e: number): number => {
    // the moment the count reaches e
    let lo = 0,
      hi = n;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] < e) lo = mid;
      else hi = mid;
    }
    const d = cum[hi] - cum[lo];
    return start + (lo + (d > 1e-12 ? (e - cum[lo]) / d : 0)) * h;
  };
  const total = cum[n];
  const imax = Math.floor(total - 1e-9);
  if (imax < 0) return out;
  // births before the oldest living moment are skipped
  const from = t - span;
  let imin = 0;
  if (from > start) {
    const j = Math.min(n, Math.max(0, Math.floor((from - start) / h)));
    imin = Math.floor(cum[j]);
  }
  imin = Math.max(imin, imax - max + 1);
  for (let i = imin; i <= imax; i++) out.push({ i, tb: Math.min(t, at(i + 1e-6)), burst: false });
  return out;
}

// ------------------------------------------------------------ the simulation

const DEG = Math.PI / 180;

/** Rotates a colour's hue by `a` radians (around the grey axis). */
export function hueRotate(r: number, g: number, b: number, a: number): [number, number, number] {
  const c = Math.cos(a),
    s = Math.sin(a),
    k = (1 - c) / 3,
    q = Math.sqrt(1 / 3) * s;
  const m0 = c + k,
    m1 = k - q,
    m2 = k + q;
  const cl = (x: number) => Math.max(0, Math.min(1, x));
  return [cl(r * m0 + g * m1 + b * m2), cl(r * m2 + g * m0 + b * m1), cl(r * m1 + g * m2 + b * m0)];
}

export function sizeOverLife(mode: number, f: number): number {
  switch (mode) {
    case 1:
      return Math.sqrt(f);
    case 2:
      return 1 - f;
    case 3:
      return Math.sin(Math.PI * f);
    default:
      return 1;
  }
}

export function opacityOverLife(mode: number, f: number, i: number, t: number, seed: number): number {
  switch (mode) {
    case 1:
      return 1 - f;
    case 2:
      return Math.max(0, Math.min(1, f / 0.15, (1 - f) / 0.35));
    case 3:
      return (0.35 + 0.65 * rnd(i, 1000 + Math.floor(t * 24), seed)) * (1 - f);
    default:
      return 1;
  }
}

/** Opaque pixels of the layer picture, as indices, for the layer emitter. */
function opaque(m: PixelMap): Int32Array {
  const list: number[] = [];
  for (let i = 0, n = m.w * m.h; i < n; i++) if (m.data[i * 4 + 3] > 127) list.push(i);
  return Int32Array.from(list);
}

/** The particles alive at layer time `t`: PF floats each, oldest first. */
export function simulate(src: PSource, t: number, o: SimOpts): Sim {
  // settings that do not change over time are read once
  const fixed = new Map<string, number[]>();
  const s: PSource = {
    varies: (k) => src.varies(k),
    v: (k, at) => {
      if (src.varies(k)) return src.v(k, at);
      let v = fixed.get(k);
      if (!v) fixed.set(k, (v = src.v(k, at)));
      return v;
    },
  };
  const max = Math.max(1, Math.min(MAX_PARTICLES, o.max ?? MAX_PARTICLES));
  const seed = Math.round(one(s, "seed", t));
  const life = Math.max(0.01, one(s, "life", t));
  const lifeRand = Math.max(0, Math.min(100, one(s, "lifeRand", t))) / 100;
  // the oldest particle that may still be alive (a keyed life could be longer earlier on)
  const span = Math.max(life, s.varies("life") ? Math.max(one(s, "life", t - life), one(s, "life", t - 2 * life)) : 0);
  const list = births(s, t, span, max);
  const out = new Float32Array(list.length * PF);
  if (!list.length) return { n: 0, data: out };

  const emitter = choice(s, "emitter", t);
  const pix = emitter === 5 && o.pixels ? o.pixels : null;
  const spots = pix ? opaque(pix) : null;
  if (emitter === 5 && !spots?.length) return { n: 0, data: out };

  // physics: today's values for the whole path
  const grav = one(s, "gravity", t);
  const wind = s.v("wind", t);
  const ax = wind[0] ?? 0,
    ay = grav + (wind[1] ?? 0);
  const drag = Math.max(0, one(s, "drag", t));
  const turb = one(s, "turb", t);
  const turbScale = Math.max(1, one(s, "turbScale", t));
  const turbSpeed = one(s, "turbSpeed", t);
  const force = one(s, "attract", t);
  const attractAt = s.v("attractAt", t);
  const attractR = Math.max(1, one(s, "attractR", t));
  const floorOn = one(s, "floorOn", t) > 0.5;
  const floorY = s.v("floor", t)[1] ?? o.size[1];
  const bounce = Math.max(0, Math.min(100, one(s, "bounce", t))) / 100;
  const stepped = Math.abs(turb) > 1e-6 || Math.abs(force) > 1e-6 || floorOn;
  // a fixed step from birth, longer when there is a lot to work out (each particle's path is the same every frame)
  const est = (list.length * span) / 2;
  const H = Math.max(1 / 30, est / 150000);

  // look: today's values
  const opacity = one(s, "opacity", t) / 100;
  const opRand = Math.max(0, Math.min(100, one(s, "opRand", t))) / 100;
  const opLife = choice(s, "opLife", t);
  const sizeLife = choice(s, "sizeLife", t);
  const c1 = s.v("color1", t),
    c2 = s.v("color2", t);
  const colorRand = one(s, "colorRand", t) / 100;
  const fromPixels = pix && one(s, "fromPixels", t) > 0.5;
  const dirMode = choice(s, "dirMode", t);

  // a burst's settings are read once for all its particles
  let lastTb = NaN;
  let pos: number[] = [0, 0],
    es: number[] = [0, 0],
    erot = 0,
    dir = 0,
    spread = 0,
    speed = 0,
    speedRand = 0,
    lifeB = life,
    lifeRandB = lifeRand,
    size = 1,
    sizeRand = 0,
    rot = 0,
    rotRand = 0,
    spin = 0,
    spinRand = 0,
    inherit = 0,
    evx = 0,
    evy = 0;
  const fv = [0, 0];
  let n = 0;
  for (const b of list) {
    const { i, tb } = b;
    if (tb !== lastTb) {
      lastTb = tb;
      pos = s.v("position", tb);
      es = s.v("esize", tb);
      erot = one(s, "erot", tb) * DEG;
      dir = one(s, "direction", tb);
      spread = one(s, "spread", tb);
      speed = one(s, "speed", tb);
      speedRand = Math.max(0, Math.min(100, one(s, "speedRand", tb))) / 100;
      lifeB = s.varies("life") ? Math.max(0.01, one(s, "life", tb)) : life;
      lifeRandB = lifeRand;
      size = one(s, "size", tb);
      sizeRand = Math.max(0, Math.min(100, one(s, "sizeRand", tb))) / 100;
      rot = one(s, "rot", tb);
      rotRand = one(s, "rotRand", tb);
      spin = one(s, "spin", tb);
      spinRand = one(s, "spinRand", tb);
      inherit = one(s, "inherit", tb) / 100;
      evx = evy = 0;
      if (inherit && s.varies("position")) {
        const p0 = s.v("position", tb - 1 / 60);
        evx = (pos[0] - p0[0]) * 60 * inherit;
        evy = (pos[1] - p0[1]) * 60 * inherit;
      }
    }
    const age = t - tb;
    const lifeI = Math.max(0.01, lifeB * (1 - lifeRandB * rnd(i, 0, seed)));
    if (age >= lifeI || age < 0) continue;
    const f = age / lifeI;

    // where it starts
    let ox = 0,
      oy = 0,
      pr = -1,
      pg = 0,
      pb = 0;
    const u = rnd(i, 1, seed),
      w = rnd(i, 2, seed);
    switch (emitter) {
      case 1:
        ox = (u - 0.5) * (es[0] ?? 0);
        break;
      case 2:
        ox = (u - 0.5) * (es[0] ?? 0);
        oy = (w - 0.5) * (es[1] ?? 0);
        break;
      case 3:
      case 4: {
        const r = emitter === 3 ? Math.sqrt(u) : 1;
        const a = w * Math.PI * 2;
        ox = (Math.cos(a) * r * (es[0] ?? 0)) / 2;
        oy = (Math.sin(a) * r * (es[1] ?? 0)) / 2;
        break;
      }
    }
    let x: number, y: number;
    if (pix && spots) {
      const k = spots[Math.min(spots.length - 1, Math.floor(u * spots.length))];
      const mx = k % pix.w,
        my = (k - mx) / pix.w;
      x = (mx + w) * pix.sx;
      y = (my + rnd(i, 12, seed)) * pix.sy;
      const al = pix.data[k * 4 + 3] / 255;
      pr = pix.data[k * 4] / 255 / al;
      pg = pix.data[k * 4 + 1] / 255 / al;
      pb = pix.data[k * 4 + 2] / 255 / al;
      ox = x - o.size[0] / 2;
      oy = y - o.size[1] / 2;
    } else {
      const ce = Math.cos(erot),
        se = Math.sin(erot);
      const rx = ox * ce - oy * se,
        ry = ox * se + oy * ce;
      ox = rx;
      oy = ry;
      x = (pos[0] ?? 0) + ox;
      y = (pos[1] ?? 0) + oy;
    }

    // which way it goes (0° up, clockwise)
    const r3 = rnd(i, 3, seed);
    let a: number;
    switch (dirMode) {
      case 1:
        a = r3 * 360;
        break;
      case 2:
        a = dir + (rnd(i, 4, seed) < 0.5 ? 0 : 180) + (r3 - 0.5) * spread;
        break;
      case 3:
        a = Math.hypot(ox, oy) > 1e-6 ? Math.atan2(ox, -oy) / DEG + (r3 - 0.5) * spread : r3 * 360;
        break;
      default:
        a = dir + (r3 - 0.5) * spread;
    }
    const sp = speed * (1 - speedRand * rnd(i, 5, seed));
    let vx = Math.sin(a * DEG) * sp + evx,
      vy = -Math.cos(a * DEG) * sp + evy;

    // its path from birth to now
    if (!stepped) [x, y, vx, vy] = drift(x, y, vx, vy, ax, ay, drag, age);
    else {
      let done = 0;
      while (done < age - 1e-9) {
        const dt = Math.min(H, age - done);
        let bx = ax,
          by = ay;
        if (force) {
          const dx = (attractAt[0] ?? 0) - x,
            dy = (attractAt[1] ?? 0) - y;
          const d = Math.hypot(dx, dy) || 1;
          const k = (force * attractR * attractR) / (d * d + attractR * attractR) / d;
          bx += dx * k;
          by += dy * k;
        }
        [x, y, vx, vy] = drift(x, y, vx, vy, bx, by, drag, dt);
        if (turb) {
          flow(x, y, (tb + done) * turbSpeed, turb, turbScale, fv);
          x += fv[0] * dt;
          y += fv[1] * dt;
        }
        if (floorOn && y > floorY) {
          y = floorY - (y - floorY) * bounce;
          if (vy > 0) vy = -vy * bounce;
          vx *= 0.97;
        }
        done += dt;
      }
    }
    let ux = vx,
      uy = vy;
    if (turb) {
      flow(x, y, t * turbSpeed, turb, turbScale, fv);
      ux += fv[0];
      uy += fv[1];
    }

    // how it looks
    const sz = size * (1 - sizeRand * rnd(i, 6, seed)) * sizeOverLife(sizeLife, f);
    const al = opacity * (1 - opRand * rnd(i, 9, seed)) * opacityOverLife(opLife, f, i, t, seed);
    if (sz <= 0.05 || al <= 0.002) continue;
    const rt = (rot + (rnd(i, 7, seed) - 0.5) * rotRand + (spin + (rnd(i, 8, seed) - 0.5) * spinRand) * age) * DEG;
    let cr: number, cg: number, cb: number;
    if (fromPixels && pr >= 0) {
      cr = pr;
      cg = pg;
      cb = pb;
    } else {
      cr = ((c1[0] ?? 255) + ((c2[0] ?? 255) - (c1[0] ?? 255)) * f) / 255;
      cg = ((c1[1] ?? 255) + ((c2[1] ?? 255) - (c1[1] ?? 255)) * f) / 255;
      cb = ((c1[2] ?? 255) + ((c2[2] ?? 255) - (c1[2] ?? 255)) * f) / 255;
    }
    if (colorRand) [cr, cg, cb] = hueRotate(cr, cg, cb, (rnd(i, 10, seed) - 0.5) * colorRand * Math.PI * 2);
    const q = n * PF;
    out[q] = x;
    out[q + 1] = y;
    out[q + 2] = sz;
    out[q + 3] = rt;
    out[q + 4] = cr;
    out[q + 5] = cg;
    out[q + 6] = cb;
    out[q + 7] = Math.min(1, al);
    out[q + 8] = ux;
    out[q + 9] = uy;
    out[q + 10] = rnd(i, 11, seed);
    out[q + 11] = f;
    n++;
  }
  return { n, data: out };
}

/**
 * Moves a particle `dt` seconds under a steady pull (ax, ay) with air resistance `drag` (exactly, not in steps):
 * v' = a − drag·v. Returns [x, y, vx, vy].
 */
export function drift(x: number, y: number, vx: number, vy: number, ax: number, ay: number, drag: number, dt: number): [number, number, number, number] {
  if (drag < 1e-6) return [x + vx * dt + 0.5 * ax * dt * dt, y + vy * dt + 0.5 * ay * dt * dt, vx + ax * dt, vy + ay * dt];
  const e = Math.exp(-drag * dt);
  const tx = ax / drag,
    ty = ay / drag;
  return [x + ((vx - tx) * (1 - e)) / drag + tx * dt, y + ((vy - ty) * (1 - e)) / drag + ty * dt, tx + (vx - tx) * e, ty + (vy - ty) * e];
}

// ------------------------------------------------------------ presets

/** Ready-made settings (on top of the defaults): positions and sizes are fractions of the layer. */
export interface PPreset {
  id: string;
  label: string;
  labelRu: string;
  v: Record<string, number[]>;
}

export const PRESETS: PPreset[] = [
  { id: "basic", label: "Particles", labelRu: "Частицы", v: {} },
  {
    id: "sparks",
    label: "Sparks",
    labelRu: "Искры",
    v: { position: [0.5, 0.8], dirMode: [0], direction: [0], spread: [60], speed: [700], speedRand: [50], gravity: [1100], drag: [0.4], rate: [220], life: [1.3], lifeRand: [50], ptype: [5], size: [5], sizeRand: [50], stretch: [3], opLife: [1], color1: [255, 236, 170], color2: [255, 90, 20], blend: [1] },
  },
  {
    id: "fire",
    label: "Fire",
    labelRu: "Огонь",
    v: { emitter: [1], position: [0.5, 0.85], esize: [0.12, 0], direction: [0], spread: [20], speed: [160], speedRand: [40], gravity: [-220], drag: [0.6], turb: [140], turbScale: [120], turbSpeed: [1.5], rate: [260], life: [1.1], lifeRand: [40], ptype: [1], size: [46], sizeRand: [40], sizeLife: [2], opLife: [1], opacity: [70], color1: [255, 214, 110], color2: [210, 40, 10], blend: [1] },
  },
  {
    id: "smoke",
    label: "Smoke",
    labelRu: "Дым",
    v: { position: [0.5, 0.85], direction: [0], spread: [25], speed: [110], speedRand: [50], gravity: [-40], drag: [0.8], turb: [70], turbScale: [220], turbSpeed: [0.6], rate: [24], life: [4.5], lifeRand: [30], ptype: [6], size: [110], sizeRand: [40], sizeLife: [1], opLife: [2], opacity: [35], rotRand: [360], spinRand: [40], color1: [150, 150, 155], color2: [90, 90, 95], blend: [0] },
  },
  {
    id: "snow",
    label: "Snow",
    labelRu: "Снег",
    v: { emitter: [1], position: [0.5, -0.03], esize: [1.2, 0], direction: [180], spread: [20], speed: [70], speedRand: [40], gravity: [25], drag: [0.5], turb: [45], turbScale: [260], turbSpeed: [0.4], rate: [70], life: [9], lifeRand: [20], prerun: [9], ptype: [0], size: [7], sizeRand: [60], feather: [70], opLife: [2], color1: [255, 255, 255], color2: [230, 240, 255], blend: [0] },
  },
  {
    id: "fireworks",
    label: "Fireworks",
    labelRu: "Фейерверк",
    v: { mode: [1], position: [0.5, 0.35], burst: [350], burstAt: [0.2], burstEvery: [1.6], dirMode: [1], speed: [460], speedRand: [35], gravity: [260], drag: [1.3], life: [2.2], lifeRand: [35], ptype: [5], size: [4], stretch: [1.5], opLife: [3], color1: [255, 214, 120], color2: [255, 60, 170], colorRand: [60], blend: [1] },
  },
  {
    id: "bubbles",
    label: "Bubbles",
    labelRu: "Пузыри",
    v: { emitter: [1], position: [0.5, 1.03], esize: [0.8, 0], direction: [0], spread: [10], speed: [90], speedRand: [50], gravity: [-30], drag: [0.4], turb: [35], turbScale: [180], rate: [10], life: [7], prerun: [7], ptype: [8], size: [30], sizeRand: [65], opLife: [2], color1: [210, 235, 255], color2: [210, 235, 255], blend: [0] },
  },
  {
    id: "dust",
    label: "Magic dust",
    labelRu: "Волшебная пыль",
    v: { emitter: [2], position: [0.5, 0.5], esize: [1, 1], dirMode: [1], speed: [20], speedRand: [80], gravity: [0], drag: [0.2], turb: [80], turbScale: [200], turbSpeed: [0.5], rate: [90], life: [4], lifeRand: [50], prerun: [4], ptype: [1], size: [9], sizeRand: [70], opLife: [3], color1: [120, 230, 255], color2: [200, 110, 255], colorRand: [20], blend: [1] },
  },
  {
    id: "shatter",
    label: "Layer into particles",
    labelRu: "Слой на частицы",
    v: { emitter: [5], mode: [1], burst: [6000], burstAt: [1], dirMode: [1], speed: [160], speedRand: [80], gravity: [260], drag: [0.6], turb: [60], turbScale: [150], life: [3], lifeRand: [50], ptype: [3], size: [4], sizeRand: [30], opLife: [1], fromPixels: [1], layerPic: [2], blend: [0], rotRand: [360], spinRand: [400] },
  },
];

/** Whether a setting of the particle effect matters with the others as they are (the panel hides the rest). */
export function particleShown(key: string, val: (k: string) => number): boolean {
  const em = Math.round(val("emitter"));
  const burst = Math.round(val("mode")) === 1;
  const dm = Math.round(val("dirMode"));
  switch (key) {
    case "position":
    case "erot":
      return em !== 5;
    case "esize":
      return em >= 1 && em <= 4;
    case "rate":
    case "prerun":
      return !burst;
    case "burst":
    case "burstAt":
    case "burstEvery":
      return burst;
    case "direction":
      return dm === 0 || dm === 2;
    case "spread":
      return dm !== 1;
    case "inherit":
      return em !== 5;
    case "turbScale":
    case "turbSpeed":
      return val("turb") !== 0;
    case "attractAt":
    case "attractR":
      return val("attract") !== 0;
    case "floor":
    case "bounce":
      return val("floorOn") > 0.5;
    case "fromPixels":
      return em === 5;
    case "feather":
      return [0, 1, 2, 3, 4, 7].includes(Math.round(val("ptype")));
  }
  return true;
}
