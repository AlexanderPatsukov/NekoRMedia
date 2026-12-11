// Printing conditions for soft proofs and CMYK mode, without licensed profiles: each press is a model of
// its inks on its paper (the colours of the solids and overprints, measured values in the manner of
// ISO 12647-2 characterisations), dot gain, and the ink limit. CMYK → colour is a Yule-Nielsen modified
// Neugebauer model; colour → CMYK solves that model for C, M and Y after a grey-component black.
// Conversions go through 3D tables built once per working space and press.
import { D50_WHITE, applyMat, decodeLut, encode, inv, labToXyz, SRGB, xyzToLab, type Profile } from "./icc";

type Lab = [number, number, number];
export interface Press {
  id: string;
  name: string;
  paper: Lab;
  /** C, M, Y, MY (red), CY (green), CM (blue), CMY, K */
  inks: [Lab, Lab, Lab, Lab, Lab, Lab, Lab, Lab];
  /** dot gain at 50 % */
  gain: number;
  /** total ink limit, 0…4 */
  tac: number;
}
export const PRESSES: Press[] = [
  {
    id: "coated",
    name: "Coated (FOGRA39-like)",
    paper: [95, 0, -2],
    inks: [[55, -37, -50], [48, 74, -3], [89, -5, 93], [47, 68, 48], [50, -65, 27], [24, 22, -46], [23, 0, 0], [16, 0, 0]],
    gain: 0.14,
    tac: 3.3,
  },
  {
    id: "uncoated",
    name: "Uncoated (FOGRA29-like)",
    paper: [95, 0, -2],
    inks: [[60, -26, -44], [56, 61, -1], [89, -4, 78], [54, 55, 26], [55, -42, 13], [38, 12, -30], [33, 1, 0], [31, 1, 1]],
    gain: 0.18,
    tac: 3.0,
  },
  {
    id: "news",
    name: "Newsprint",
    paper: [85, 0, 4],
    inks: [[57, -23, -27], [55, 44, 1], [80, -2, 57], [52, 40, 21], [52, -28, 11], [42, 8, -19], [40, 1, 3], [38, 1, 3]],
    gain: 0.26,
    tac: 2.4,
  },
];
export const pressById = (id: string | undefined) => PRESSES.find((p) => p.id === id) ?? PRESSES[0];

const N_YN = 2; // Yule-Nielsen n

interface Model {
  press: Press;
  /** the 16 Neugebauer primaries (CMY corners without and with K), as XYZ^(1/n), paper = D50 white */
  P: Float64Array;
  /** XYZ of the paper itself (absolute), to simulate it */
  paperXYZ: [number, number, number];
  black: [number, number, number];
}
const models = new Map<string, Model>();
function model(press: Press): Model {
  let m = models.get(press.id);
  if (m) return m;
  const pw = labToXyz(...press.paper);
  const rel = (lab: Lab) => {
    const x = labToXyz(...lab);
    // relative to the paper: the paper is white
    return [(x[0] / pw[0]) * D50_WHITE[0], x[1] / pw[1], (x[2] / pw[2]) * D50_WHITE[2]];
  };
  const [C, M, Y, MY, CY, CM, CMY, K] = press.inks.map(rel);
  const W = [...D50_WHITE];
  // corners in the order of bits c=1, m=2, y=4
  const cmy = [W, C, M, CM, Y, CY, MY, CMY];
  const kr = [K[0] / D50_WHITE[0], K[1], K[2] / D50_WHITE[2]];
  const P = new Float64Array(16 * 3);
  for (let i = 0; i < 8; i++)
    for (let c = 0; c < 3; c++) {
      P[i * 3 + c] = Math.pow(Math.max(0, cmy[i][c]), 1 / N_YN);
      // with black: the corner darkened by the black ink's share (and never above black alone)
      P[(8 + i) * 3 + c] = Math.pow(Math.max(0, Math.min(K[c], cmy[i][c] * kr[c] * 0.92)), 1 / N_YN);
    }
  m = { press, P, paperXYZ: pw, black: [0, 0, 0] };
  models.set(press.id, m);
  // the darkest the press prints (for black point compensation)
  const rich = richBlack(press);
  m.black = forward(m, rich[0], rich[1], rich[2], rich[3]);
  return m;
}
function richBlack(p: Press): [number, number, number, number] {
  const cmy = Math.max(0, Math.min(1, (p.tac - 1) / 3));
  return [cmy, cmy * 0.9, cmy * 0.9, 1];
}
const gainOf = (g: number, a: number) => Math.min(1, a + g * 4 * a * (1 - a));

/** CMYK (0…1) → XYZ (D50, paper = white). */
export function forward(m: Model, c: number, mg: number, y: number, k: number): [number, number, number] {
  const g = m.press.gain;
  c = gainOf(g, c);
  mg = gainOf(g, mg);
  y = gainOf(g, y);
  k = gainOf(g, k);
  const P = m.P;
  let X = 0,
    Y = 0,
    Z = 0;
  for (let i = 0; i < 8; i++) {
    const w = (i & 1 ? c : 1 - c) * (i & 2 ? mg : 1 - mg) * (i & 4 ? y : 1 - y);
    if (!w) continue;
    const a = w * (1 - k),
      b = w * k;
    X += a * P[i * 3] + b * P[(8 + i) * 3];
    Y += a * P[i * 3 + 1] + b * P[(8 + i) * 3 + 1];
    Z += a * P[i * 3 + 2] + b * P[(8 + i) * 3 + 2];
  }
  return [X * X, Y * Y, Z * Z];
}

/** Black from the grey component of a colour (medium GCR). */
function gcr(lab: Lab): number {
  const L = lab[0] / 100;
  const chroma = Math.hypot(lab[1], lab[2]);
  const dark = Math.max(0, 1 - L);
  const neutral = Math.max(0, 1 - chroma / 60);
  const k = Math.pow(Math.max(0, (dark - 0.25) / 0.75), 1.2) * (0.15 + 0.85 * neutral);
  return Math.min(1, k * 1.05);
}

const de = (a: Lab, b: Lab) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/**
 * The CMYK for a Lab colour (relative to the paper). A colour the press cannot print keeps its hue and moves
 * towards mid grey (lightness and chroma together) until it can: the printable colour nearest along that line.
 */
export function separate(m: Model, target: Lab, start?: [number, number, number, number]): { cmyk: [number, number, number, number]; lab: Lab; out: boolean } {
  // black follows the colour asked for (a saturated colour keeps little black while it is pulled in)
  const k0 = gcr(target);
  const first = solve(m, target, start, k0);
  if (de(first.lab, target) < 1.5) return { ...first, out: false };
  // along lines towards three greys: the printable end nearest the colour asked for (lightness counts half)
  const near = (l: Lab) => Math.hypot((l[0] - target[0]) * 0.5, l[1] - target[1], l[2] - target[2]);
  let best = first,
    bestD = Infinity;
  const floor = xyzToLab(...m.black)[0] + 8;
  for (const anchor of [35, 50, 65].map((v) => Math.max(floor, v))) {
    const at = (k: number): Lab => [anchor + (target[0] - anchor) * k, target[1] * k, target[2] * k];
    let lo = 0,
      hi = 1,
      got = solve(m, at(0), start, k0);
    for (let it = 0; it < 6; it++) {
      const k = (lo + hi) / 2;
      const t = at(k);
      const r = solve(m, t, got.cmyk, k0);
      if (de(r.lab, t) < 1.5) {
        lo = k;
        got = r;
      } else hi = k;
    }
    const d = near(got.lab);
    if (d < bestD) {
      bestD = d;
      best = got;
    }
  }
  return { ...best, out: de(first.lab, target) > 4 };
}

/** The CMYK that prints closest to a Lab colour (relative to the paper), with the ink limit kept. */
export function solve(m: Model, target: Lab, start?: [number, number, number, number], black?: number): { cmyk: [number, number, number, number]; lab: Lab } {
  const r = solveFrom(m, target, start, black);
  if (!start || de(r.lab, target) < 1.5) return r;
  // a neighbour's answer can lead astray: from a neutral start too, and the better of the two
  const r2 = solveFrom(m, target, undefined, black);
  return de(r2.lab, target) < de(r.lab, target) ? r2 : r;
}
function solveFrom(m: Model, target: Lab, start?: [number, number, number, number], black?: number): { cmyk: [number, number, number, number]; lab: Lab } {
  const k = black ?? gcr(target);
  let x: [number, number, number] = start ? [start[0], start[1], start[2]] : [0.3, 0.3, 0.3];
  const limit = m.press.tac - k;
  const fit = (v: [number, number, number]): [number, number, number] => {
    const c = v.map((a) => Math.min(1, Math.max(0, a))) as [number, number, number];
    const sum = c[0] + c[1] + c[2];
    if (sum > limit) {
      const s = Math.max(0, limit) / sum;
      c[0] *= s;
      c[1] *= s;
      c[2] *= s;
    }
    return c;
  };
  const labOf = (v: [number, number, number]) => xyzToLab(...forward(m, v[0], v[1], v[2], k));
  x = fit(x);
  let cur = labOf(x);
  for (let it = 0; it < 12; it++) {
    const e: Lab = [target[0] - cur[0], target[1] - cur[1], target[2] - cur[2]];
    if (Math.hypot(...e) < 0.3) break;
    // the Jacobian by small steps
    const J: number[] = [];
    for (let j = 0; j < 3; j++) {
      const h = x[j] > 0.98 ? -0.01 : 0.01;
      const v: [number, number, number] = [...x];
      v[j] += h;
      const l = labOf(v);
      J.push((l[0] - cur[0]) / h, (l[1] - cur[1]) / h, (l[2] - cur[2]) / h);
    }
    // J is column-major here: column j = d(Lab)/d(ink j)
    const A = [J[0], J[3], J[6], J[1], J[4], J[7], J[2], J[5], J[8]] as Parameters<typeof inv>[0];
    let d: number[];
    try {
      const Ai = inv(A);
      d = applyMat(Ai, e[0], e[1], e[2]);
    } catch {
      break;
    }
    if (d.some((v) => !Number.isFinite(v))) break;
    // a damped step: keep the best of a few lengths
    let best = cur,
      bx = x;
    for (const s of [1, 0.5, 0.25]) {
      const nx = fit([x[0] + d[0] * s, x[1] + d[1] * s, x[2] + d[2] * s]);
      const nl = labOf(nx);
      if (de(nl, target) < de(best, target)) {
        best = nl;
        bx = nx;
        break;
      }
    }
    if (bx === x) break;
    x = bx;
    cur = best;
  }
  return { cmyk: [x[0], x[1], x[2], k], lab: cur };
}

// ------------------------------------------------------------ tables

export interface ProofTable {
  n: number;
  /** per grid node: CMYK (4), proofed colour for an sRGB display (3), out of gamut (1) */
  cmyk: Float32Array;
  proof: Float32Array;
  out: Float32Array;
}
const tables = new Map<string, ProofTable>();
const GRID = 17;

/** XYZ (D50) → sRGB 0…1 */
function toDisplay(X: number, Y: number, Z: number): [number, number, number] {
  const M = inv(SRGB.toXYZ);
  const [r, g, b] = applyMat(M, X, Y, Z);
  return [encode(SRGB.trc, r), encode(SRGB.trc, g), encode(SRGB.trc, b)];
}

/** The table from a working space to a press: the ink amounts, the printed look, the gamut. */
export function proofTable(src: Profile, press: Press, paper: boolean): ProofTable {
  const key = `${src.id}|${press.id}|${paper}`;
  let t = tables.get(key);
  if (t) return t;
  const m = model(press);
  const n = GRID;
  const cmyk = new Float32Array(n * n * n * 4);
  const proof = new Float32Array(n * n * n * 3);
  const out = new Float32Array(n * n * n);
  const dl = (v: number) => {
    const l = decodeLut(src.trc);
    const f = v * 255;
    const i = Math.min(254, f | 0);
    return l[i] + (l[i + 1] - l[i]) * (f - i);
  };
  const bk = m.black;
  let prev: [number, number, number, number] | undefined;
  for (let bi = 0; bi < n; bi++)
    for (let gi = 0; gi < n; gi++) {
      prev = undefined;
      for (let ri = 0; ri < n; ri++) {
        const node = (bi * n + gi) * n + ri;
        const [X, Y, Z] = applyMat(src.toXYZ, dl(ri / (n - 1)), dl(gi / (n - 1)), dl(bi / (n - 1)));
        // black point compensation: the source's black lands on the press's darkest
        const Xc = bk[0] + X * (1 - bk[0] / D50_WHITE[0]),
          Yc = bk[1] + Y * (1 - bk[1]),
          Zc = bk[2] + Z * (1 - bk[2] / D50_WHITE[2]);
        const target = xyzToLab(Xc, Yc, Zc);
        const r = separate(m, target, prev);
        prev = r.cmyk;
        cmyk.set(r.cmyk, node * 4);
        out[node] = r.out ? 1 : 0;
        let [px, py, pz] = forward(m, ...r.cmyk);
        if (paper) {
          // simulate the paper: absolute colour (its white and its black)
          px *= m.paperXYZ[0] / D50_WHITE[0];
          py *= m.paperXYZ[1];
          pz *= m.paperXYZ[2] / D50_WHITE[2];
        }
        proof.set(toDisplay(px, py, pz), node * 3);
      }
    }
  t = { n, cmyk, proof, out };
  tables.set(key, t);
  return t;
}

/** Trilinear lookup of `k` values per node at an RGB colour (0…255). */
export function lookup(tab: Float32Array, k: number, n: number, r: number, g: number, b: number, o: number[] | Float32Array) {
  const s = (n - 1) / 255;
  const fr = r * s,
    fg = g * s,
    fb = b * s;
  const r0 = Math.min(n - 2, fr | 0),
    g0 = Math.min(n - 2, fg | 0),
    b0 = Math.min(n - 2, fb | 0);
  const ar = fr - r0,
    ag = fg - g0,
    ab = fb - b0;
  for (let c = 0; c < k; c++) o[c] = 0;
  for (let i = 0; i < 8; i++) {
    const w = (i & 1 ? ar : 1 - ar) * (i & 2 ? ag : 1 - ag) * (i & 4 ? ab : 1 - ab);
    if (!w) continue;
    const node = ((b0 + (i & 4 ? 1 : 0)) * n + g0 + (i & 2 ? 1 : 0)) * n + r0 + (i & 1 ? 1 : 0);
    for (let c = 0; c < k; c++) o[c] += tab[node * k + c] * w;
  }
}
const flag = [0];
/** Whether a colour is outside what the press prints (the nodes' flags, interpolated). */
export function outOfGamut(t: ProofTable, r: number, g: number, b: number): boolean {
  lookup(t.out, 1, t.n, r, g, b, flag);
  return flag[0] > 0.5;
}

/** Pixels through the press: what they would look like printed, and grey where the press cannot reach them. */
export function proofPixels(px: Uint8ClampedArray, t: ProofTable, warn: boolean) {
  const o = new Float32Array(3);
  for (let i = 0; i < px.length; i += 4) {
    const r = px[i],
      g = px[i + 1],
      b = px[i + 2];
    if (warn && outOfGamut(t, r, g, b)) {
      px[i] = px[i + 1] = px[i + 2] = 128;
      continue;
    }
    lookup(t.proof, 3, t.n, r, g, b, o);
    px[i] = o[0] * 255 + 0.5;
    px[i + 1] = o[1] * 255 + 0.5;
    px[i + 2] = o[2] * 255 + 0.5;
  }
}

/** The four ink planes of RGBA pixels (0 = no ink, 255 = solid), for the channels of a CMYK document. */
export function inkPlanes(px: Uint8ClampedArray, t: ProofTable): Uint8ClampedArray[] {
  const n = px.length / 4;
  const planes = [0, 1, 2, 3].map(() => new Uint8ClampedArray(n));
  const o = new Float32Array(4);
  for (let i = 0; i < n; i++) {
    lookup(t.cmyk, 4, t.n, px[i * 4], px[i * 4 + 1], px[i * 4 + 2], o);
    for (let c = 0; c < 4; c++) planes[c][i] = o[c] * 255 + 0.5;
  }
  return planes;
}
/** CMYK percentages of one colour. */
export function cmykOf(t: ProofTable, r: number, g: number, b: number): [number, number, number, number] {
  const o = new Float32Array(4);
  lookup(t.cmyk, 4, t.n, r, g, b, o);
  return [o[0], o[1], o[2], o[3]].map((v) => Math.round(v * 100)) as [number, number, number, number];
}

/** What inks (percentages) look like printed, for an sRGB display (0…255; the paper as white). */
export function printedRgb(press: Press, c: number, m: number, y: number, k: number): [number, number, number] {
  const [X, Y, Z] = forward(model(press), c / 100, m / 100, y / 100, k / 100);
  return toDisplay(X, Y, Z).map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255)) as [number, number, number];
}
