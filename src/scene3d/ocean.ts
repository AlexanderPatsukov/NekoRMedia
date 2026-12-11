// The ocean modifier: open sea waves as a sum of many travelling (Gerstner) waves whose sizes follow a sea spectrum
// for the wind speed: Phillips (Tessendorf's, the classic CG ocean) or JONSWAP (a young, fetch-limited sea with a
// sharp peak). Each wave moves with deep water speed (ω² = g·k), so the sea animates by itself with time; "choppy"
// pulls the vertices sideways towards the crests, and where that squeezes the surface together (the Jacobian of the
// sideways motion drops) the crests break: foam, given per vertex. It makes its own grid ("generate") or moves the
// vertices of the mesh it is on ("displace"), along the object's Y axis.
import { vcount, type MeshData } from "./mesh";

export interface OceanMod {
  type: "ocean";
  geo: "generate" | "displace";
  /** the generated patch's side (m) and grid cells along it */
  size: number;
  res: number;
  spectrum: "phillips" | "jonswap";
  /** wind speed (m/s) and the direction it blows to (degrees around Y, 0 = +X) */
  wind: number;
  dir: number;
  /** 0 waves in every direction … 1 all of them along the wind */
  align: number;
  /** wave height multiplier, sideways squeeze towards the crests */
  scale: number;
  choppy: number;
  /** the smallest waves kept (m): finer than the grid only flickers */
  minWave: number;
  /** time: seconds added, and how fast it runs */
  time: number;
  speed: number;
  seed: number;
  /** foam on the breaking crests: 0 none … 1 a lot */
  foam: number;
  on: boolean;
}

export const defaultOcean = (): OceanMod => ({
  type: "ocean",
  geo: "generate",
  size: 50,
  res: 128,
  spectrum: "phillips",
  wind: 10,
  dir: 0,
  align: 0.6,
  scale: 1,
  choppy: 1,
  minWave: 0.5,
  time: 0,
  speed: 1,
  seed: 1,
  foam: 0.5,
  on: true,
});

const G = 9.81;

interface Wave {
  kx: number;
  kz: number;
  k: number;
  a: number;
  w: number;
  ph: number;
}

function rng(seed: number) {
  let s = (seed * 2654435761) >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

const waveCache = new Map<string, Wave[]>();

/** The waves of the sea: wavelengths spread over the spectrum, directions around the wind. */
export function oceanWaves(md: OceanMod): Wave[] {
  const key = JSON.stringify([md.spectrum, md.wind, md.dir, md.align, md.minWave, md.seed]);
  const hit = waveCache.get(key);
  if (hit) return hit;
  const rnd = rng(md.seed + 7);
  const V = Math.max(0.5, md.wind);
  const wdir = (md.dir * Math.PI) / 180;
  // the peak of the sea: Pierson–Moskowitz ωp = 0.855 g / V
  const wp = (0.855 * G) / V;
  // frequencies from well under the peak to the smallest wave kept
  const kMax = (2 * Math.PI) / Math.max(0.05, md.minWave);
  const wMax = Math.max(wp * 1.5, Math.sqrt(G * kMax));
  const wMin = wp * 0.5;
  const N = 160;
  const waves: Wave[] = [];
  const L = (V * V) / G;
  const spread = (1 - Math.max(0, Math.min(1, md.align))) * Math.PI * 0.75 + 0.15;
  for (let i = 0; i < N; i++) {
    // log-spaced bands, a random frequency inside each
    const t0 = i / N,
      t1 = (i + 1) / N;
    const w0 = wMin * Math.pow(wMax / wMin, t0),
      w1 = wMin * Math.pow(wMax / wMin, t1);
    const w = w0 + (w1 - w0) * rnd();
    const dw = w1 - w0;
    const k = (w * w) / G;
    // the direction: around the wind, wider for the short waves
    const g = (rnd() + rnd() + rnd() - 1.5) * 2;
    const th = wdir + g * spread * (0.6 + 0.4 * t0);
    const cosd = Math.cos(th - wdir);
    let S: number;
    if (md.spectrum === "jonswap") {
      const alpha = 0.0081;
      const gamma = 3.3;
      const sigma = w <= wp ? 0.07 : 0.09;
      const r = Math.exp(-((w - wp) ** 2) / (2 * sigma * sigma * wp * wp));
      S = ((alpha * G * G) / w ** 5) * Math.exp(-1.25 * (wp / w) ** 4) * gamma ** r;
    } else {
      // Phillips over k, brought to ω (dk = 2ω/g dω) and over the direction's share already taken by the spread
      const P = (Math.exp(-1 / (k * L) ** 2) / k ** 4) * Math.exp(-(k * k) * (L * 0.001) ** 2);
      S = P * k * ((2 * w) / G);
    }
    // waves running against the wind are weak
    const dirW = md.spectrum === "jonswap" ? 1 : Math.max(0.05, cosd * cosd) * (cosd < 0 ? 0.2 : 1);
    const a = Math.sqrt(2 * Math.max(0, S) * dw * dirW);
    if (!(a > 1e-6)) continue;
    waves.push({ kx: Math.cos(th) * k, kz: Math.sin(th) * k, k, a, w, ph: rnd() * Math.PI * 2 });
  }
  if (md.spectrum === "phillips" && waves.length) {
    // Phillips only gives the shape: its energy is set to a fully developed sea's (significant height 0.21·V²/g)
    const e = waves.reduce((s, x) => s + (x.a * x.a) / 2, 0);
    const hs = (0.21 * V * V) / G;
    const k = Math.sqrt((hs / 4) ** 2 / Math.max(1e-12, e));
    for (const x of waves) x.a *= k;
  }
  if (waveCache.size > 16) waveCache.clear();
  waveCache.set(key, waves);
  return waves;
}

/** A flat grid on XZ, centred (UVs over it). */
export function oceanGrid(size: number, res: number): MeshData {
  const n = Math.max(2, Math.min(512, Math.round(res)));
  const v: number[] = [];
  const f: number[][] = [];
  const uv: number[][] = [];
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) v.push((i / n - 0.5) * size, 0, (j / n - 0.5) * size);
  for (let j = 0; j < n; j++)
    for (let i = 0; i < n; i++) {
      const a = j * (n + 1) + i;
      f.push([a, a + n + 1, a + n + 2, a + 1]);
      uv.push([i / n, j / n, i / n, (j + 1) / n, (i + 1) / n, (j + 1) / n, (i + 1) / n, j / n]);
    }
  return { v, f, uv };
}

/** The sea at time t (s): the moved mesh, with its foam (0…1 per vertex). */
export function oceanMesh(m: MeshData, md: OceanMod, tSec: number): MeshData {
  const src = md.geo === "generate" ? oceanGrid(md.size, md.res) : m;
  const waves = oceanWaves(md);
  const n = vcount(src);
  const v = src.v.slice();
  const foam = new Array<number>(n).fill(0);
  const t = tSec * md.speed + md.time;
  const hs = md.scale,
    ch = md.choppy;
  for (let i = 0; i < n; i++) {
    const x0 = src.v[i * 3],
      z0 = src.v[i * 3 + 2];
    let dy = 0,
      dx = 0,
      dz = 0,
      jxx = 0,
      jzz = 0,
      jxz = 0;
    for (const wv of waves) {
      const th = wv.kx * x0 + wv.kz * z0 - wv.w * t + wv.ph;
      const c = Math.cos(th),
        s = Math.sin(th);
      const a = wv.a * hs;
      dy += a * c;
      const ik = 1 / wv.k;
      dx -= wv.kx * ik * a * s;
      dz -= wv.kz * ik * a * s;
      // derivatives of the sideways motion (for the squeeze)
      jxx += wv.kx * wv.kx * ik * a * c;
      jzz += wv.kz * wv.kz * ik * a * c;
      jxz += wv.kx * wv.kz * ik * a * c;
    }
    v[i * 3] = x0 + dx * ch;
    v[i * 3 + 1] = src.v[i * 3 + 1] + dy;
    v[i * 3 + 2] = z0 + dz * ch;
    const J = (1 - ch * jxx) * (1 - ch * jzz) - ch * ch * jxz * jxz;
    // foam where the surface folds: J falls under a threshold that the foam amount raises
    const th = 0.35 + md.foam * 0.6;
    foam[i] = md.foam > 0 ? Math.max(0, Math.min(1, (th - J) / 0.35)) : 0;
  }
  return { ...src, v, ...(md.foam > 0 ? { foam } : {}) };
}
