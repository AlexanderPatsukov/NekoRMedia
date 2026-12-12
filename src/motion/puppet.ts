// Puppet: bends a layer's picture by pins, in the manner of After Effects' Puppet tool. The layer's opaque area is
// covered by a mesh of triangles; dragging a pin moves the mesh around it as rigidly as it can (Igarashi, Moscovich
// and Hughes, "As-Rigid-As-Possible Shape Manipulation", 2005: a similarity step, then a step that keeps each
// triangle's size). Starch pins stiffen the mesh around them, overlap pins say which part is drawn in front where
// parts cross. Nothing is kept between frames: each frame solves again from the pins' values, with the solver's
// factorisation kept while the pins' places on the mesh stay the same.
// No DOM here, so it is tested in Node.

/** A deform pin (moved by its position), a starch pin (stiffens its area) or an overlap pin (puts its area in front). */
export type PinKind = "d" | "s" | "o";
export const PIN_KINDS: PinKind[] = ["d", "s", "o"];

/** What the effect keeps of a pin besides its keyable values: its kind, name and place on the unbent layer. */
export interface PinInfo {
  id: string;
  kind: PinKind;
  name: string;
  /** deform pins: where the pin sits on the unbent layer (layer px); its position value is where that point goes */
  rest: [number, number];
}

/** The keyable values of pin `id`: position (all kinds), starch amount, overlap's in-front value and extent. */
export const pinKey = {
  pos: (id: string) => `pin_${id}`,
  amt: (id: string) => `amt_${id}`,
  front: (id: string) => `front_${id}`,
  ext: (id: string) => `ext_${id}`,
};
/** The pin a value key belongs to and which of its values it is, or null for the effect's own settings. */
export function pinOfKey(key: string): { id: string; what: "pos" | "amt" | "front" | "ext" } | null {
  const m = /^(pin|amt|front|ext)_(.+)$/.exec(key);
  if (!m) return null;
  return { id: m[2], what: m[1] === "pin" ? "pos" : (m[1] as "amt" | "front" | "ext") };
}

/** The pins kept in an effect's data (bad data: none). */
export function pinsOf(data: Record<string, string> | undefined): PinInfo[] {
  if (!data?.pins) return [];
  try {
    const raw = JSON.parse(data.pins) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((p): p is PinInfo => !!p && typeof p.id === "string" && PIN_KINDS.includes(p.kind) && Array.isArray(p.rest) && p.rest.length === 2)
      .map((p) => ({ id: p.id, kind: p.kind, name: typeof p.name === "string" ? p.name : p.id, rest: [+p.rest[0] || 0, +p.rest[1] || 0] }));
  } catch {
    return [];
  }
}
export const writePins = (data: Record<string, string>, pins: PinInfo[]) => (data.pins = JSON.stringify(pins.map((p) => ({ id: p.id, kind: p.kind, name: p.name, rest: [round2(p.rest[0]), round2(p.rest[1])] }))));
const round2 = (x: number) => Math.round(x * 100) / 100;

// ------------------------------------------------------------ mesh

/**
 * A mesh over the layer: a grid of `cols`×`rows` cells over its `w`×`h` pixels, the cells that cover its picture each
 * split in two triangles. Kept as the grid and a bit a cell, so the same mesh comes back from the effect's data.
 */
export interface Mesh {
  w: number;
  h: number;
  cols: number;
  rows: number;
  cells: Uint8Array;
  /** rest places of the vertices, x y pairs (layer px), ordered so neighbours are near in the list */
  v: Float64Array;
  /** three vertex indices a triangle */
  t: Int32Array;
  /** the separate piece each vertex belongs to */
  piece: Int32Array;
  pieces: number;
  /** the vertex at each grid corner, -1 where no cell uses it */
  at: Int32Array;
}

/** The mesh's grid cells as a string for the effect's data: "w h cols rows bits(base64)". */
export function encodeMesh(m: Mesh): string {
  const bytes = new Uint8Array(Math.ceil(m.cells.length / 8));
  m.cells.forEach((b, i) => b && (bytes[i >> 3] |= 1 << (i & 7)));
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return `${round2(m.w)} ${round2(m.h)} ${m.cols} ${m.rows} ${btoa(s)}`;
}

const decoded = new Map<string, Mesh>();
/** A mesh from the effect's data (cached by its string), or null. */
export function decodeMesh(s: string | undefined): Mesh | null {
  if (!s) return null;
  const hit = decoded.get(s);
  if (hit) return hit;
  const [w, h, cols, rows, bits] = s.split(" ");
  const W = +w,
    H = +h,
    C = Math.round(+cols),
    R = Math.round(+rows);
  if (!(W > 0 && H > 0 && C > 0 && R > 0 && C * R <= 1e6) || bits === undefined) return null;
  let raw: string;
  try {
    raw = atob(bits);
  } catch {
    return null;
  }
  const cells = new Uint8Array(C * R);
  for (let i = 0; i < cells.length; i++) cells[i] = (raw.charCodeAt(i >> 3) >> (i & 7)) & 1;
  const m = gridMesh(W, H, C, R, cells);
  if (decoded.size > 32) decoded.delete(decoded.keys().next().value!);
  decoded.set(s, m);
  return m;
}

/** The triangles and vertices of a grid's cells. */
export function gridMesh(w: number, h: number, cols: number, rows: number, cells: Uint8Array): Mesh {
  const cw = w / cols,
    ch = h / rows;
  const at = new Int32Array((cols + 1) * (rows + 1)).fill(-1);
  const used = (i: number, j: number) => {
    for (const [ci, cj] of [[i - 1, j - 1], [i, j - 1], [i - 1, j], [i, j]]) if (ci >= 0 && cj >= 0 && ci < cols && cj < rows && cells[cj * cols + ci]) return true;
    return false;
  };
  // numbered along the grid's shorter side first, so the solver's matrix stays narrow
  const xs: number[] = [];
  let n = 0;
  if (cols <= rows)
    for (let j = 0; j <= rows; j++)
      for (let i = 0; i <= cols; i++) {
        if (!used(i, j)) continue;
        at[j * (cols + 1) + i] = n++;
        xs.push(i * cw, j * ch);
      }
  else
    for (let i = 0; i <= cols; i++)
      for (let j = 0; j <= rows; j++) {
        if (!used(i, j)) continue;
        at[j * (cols + 1) + i] = n++;
        xs.push(i * cw, j * ch);
      }
  const tri: number[] = [];
  const V = (i: number, j: number) => at[j * (cols + 1) + i];
  for (let j = 0; j < rows; j++)
    for (let i = 0; i < cols; i++) {
      if (!cells[j * cols + i]) continue;
      const a = V(i, j),
        b = V(i + 1, j),
        c = V(i, j + 1),
        d = V(i + 1, j + 1);
      // the diagonals alternate, so the mesh bends alike in every direction
      if ((i + j) & 1) tri.push(a, b, c, b, d, c);
      else tri.push(a, b, d, a, d, c);
    }
  // separate pieces: vertices joined through triangles
  const parent = Int32Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) x = parent[x] = parent[parent[x]];
    return x;
  };
  for (let k = 0; k < tri.length; k += 3) {
    const r = find(tri[k]);
    parent[find(tri[k + 1])] = r;
    parent[find(tri[k + 2])] = r;
  }
  const piece = new Int32Array(n);
  const ids = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    if (!ids.has(r)) ids.set(r, ids.size);
    piece[i] = ids.get(r)!;
  }
  return { w, h, cols, rows, cells, v: Float64Array.from(xs), t: Int32Array.from(tri), piece, pieces: ids.size, at };
}

/**
 * A mesh over a layer's opaque pixels. `alpha`: one byte a sample, `aw`×`ah` samples over the layer's `size`, rows top
 * first. About `triangles` triangles; `expansion` layer px of room around the picture's edge.
 */
export function buildMesh(alpha: Uint8Array, aw: number, ah: number, size: [number, number], triangles: number, expansion: number): Mesh {
  const [W, H] = size;
  const sx = W / aw,
    sy = H / ah;
  // the picture grown by the expansion (chamfer distance in samples)
  const INF = 1e9;
  const d = new Float32Array(aw * ah);
  for (let i = 0; i < d.length; i++) d[i] = alpha[i] > 8 ? 0 : INF;
  const D1 = 1,
    D2 = Math.SQRT2;
  for (let y = 0; y < ah; y++)
    for (let x = 0; x < aw; x++) {
      const i = y * aw + x;
      let v = d[i];
      if (x > 0) v = Math.min(v, d[i - 1] + D1);
      if (y > 0) {
        v = Math.min(v, d[i - aw] + D1);
        if (x > 0) v = Math.min(v, d[i - aw - 1] + D2);
        if (x < aw - 1) v = Math.min(v, d[i - aw + 1] + D2);
      }
      d[i] = v;
    }
  for (let y = ah - 1; y >= 0; y--)
    for (let x = aw - 1; x >= 0; x--) {
      const i = y * aw + x;
      let v = d[i];
      if (x < aw - 1) v = Math.min(v, d[i + 1] + D1);
      if (y < ah - 1) {
        v = Math.min(v, d[i + aw] + D1);
        if (x < aw - 1) v = Math.min(v, d[i + aw + 1] + D2);
        if (x > 0) v = Math.min(v, d[i + aw - 1] + D2);
      }
      d[i] = v;
    }
  const r = Math.max(0, expansion) / Math.max(1e-6, Math.min(sx, sy));
  const inside = new Uint8Array(aw * ah);
  let count = 0;
  for (let i = 0; i < d.length; i++) if (d[i] <= r + 1e-6) (inside[i] = 1), count++;
  if (!count) return gridMesh(W, H, 1, 1, new Uint8Array(1));
  // cells about the size that makes the asked number of triangles over the covered area
  const area = count * sx * sy;
  const tris = Math.max(8, Math.min(MAX_TRIANGLES, triangles));
  const s = Math.sqrt((2 * area) / tris);
  let cols = Math.max(1, Math.min(400, Math.round(W / s))),
    rows = Math.max(1, Math.min(400, Math.round(H / s)));
  const cellsFor = (C: number, R: number) => {
    const cells = new Uint8Array(C * R);
    const cw = W / C,
      ch = H / R;
    for (let j = 0; j < R; j++) {
      const y0 = Math.max(0, Math.floor((j * ch) / sy)),
        y1 = Math.min(ah - 1, Math.max(y0, Math.ceil(((j + 1) * ch) / sy) - 1));
      for (let i = 0; i < C; i++) {
        const x0 = Math.max(0, Math.floor((i * cw) / sx)),
          x1 = Math.min(aw - 1, Math.max(x0, Math.ceil(((i + 1) * cw) / sx) - 1));
        let on = 0;
        for (let y = y0; y <= y1 && !on; y++) for (let x = x0; x <= x1; x++) if (inside[y * aw + x]) ((on = 1), (x = x1));
        cells[j * C + i] = on;
      }
    }
    return cells;
  };
  let cells = cellsFor(cols, rows);
  // the cells along the edge add triangles: make the grid coarser until the count fits
  for (let guard = 0; guard < 12; guard++) {
    let k = 0;
    for (const c of cells) k += c;
    if (k * 2 <= tris * 1.25 || (cols <= 1 && rows <= 1)) break;
    const f = Math.sqrt((k * 2) / tris);
    cols = Math.max(1, Math.round(cols / f));
    rows = Math.max(1, Math.round(rows / f));
    cells = cellsFor(cols, rows);
  }
  return gridMesh(W, H, cols, rows, cells);
}
export const MAX_TRIANGLES = 4000;

/** The triangle of the unbent mesh under layer point (x, y) and the point's weights on its corners, or null. */
export function restSpot(m: Mesh, x: number, y: number): { t: number; b: [number, number, number] } | null {
  const cw = m.w / m.cols,
    ch = m.h / m.rows;
  const i = Math.floor(x / cw),
    j = Math.floor(y / ch);
  const cand: number[] = [];
  // the point's own cell, and those next to it for a point on a cell's edge
  for (let dj = -1; dj <= 1; dj++)
    for (let di = -1; di <= 1; di++) {
      const ci = i + di,
        cj = j + dj;
      if (ci < 0 || cj < 0 || ci >= m.cols || cj >= m.rows || !m.cells[cj * m.cols + ci]) continue;
      cand.push(cj * m.cols + ci);
    }
  if (!cand.length) return null;
  // triangle k of the mesh comes from the k/2-th set cell (row by row)
  const first = cellTriangles(m);
  let best: { t: number; b: [number, number, number] } | null = null;
  let bestOut = Infinity;
  for (const cell of cand)
    for (let q = 0; q < 2; q++) {
      const t = first[cell] + q;
      const b = bary(m.v, m.t, t, x, y);
      const out = Math.max(0, -b[0], -b[1], -b[2]);
      if (out < bestOut) ((bestOut = out), (best = { t, b }));
    }
  return bestOut < 1e-6 ? best : null;
}

const triIndex = new WeakMap<Mesh, Int32Array>();
/** The first triangle of each set cell. */
function cellTriangles(m: Mesh): Int32Array {
  let r = triIndex.get(m);
  if (r) return r;
  r = new Int32Array(m.cells.length).fill(-1);
  let k = 0;
  for (let c = 0; c < m.cells.length; c++) if (m.cells[c]) ((r[c] = k), (k += 2));
  triIndex.set(m, r);
  return r;
}

/** The weights of point (x, y) on triangle t's corners (positions `v`). */
export function bary(v: ArrayLike<number>, tri: ArrayLike<number>, t: number, x: number, y: number): [number, number, number] {
  const a = tri[t * 3],
    b = tri[t * 3 + 1],
    c = tri[t * 3 + 2];
  const ax = v[a * 2],
    ay = v[a * 2 + 1],
    bx = v[b * 2],
    by = v[b * 2 + 1],
    cx = v[c * 2],
    cy = v[c * 2 + 1];
  const det = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
  if (Math.abs(det) < 1e-12) return [1, 0, 0];
  const l1 = ((x - ax) * (cy - ay) - (cx - ax) * (y - ay)) / det;
  const l2 = ((bx - ax) * (y - ay) - (x - ax) * (by - ay)) / det;
  return [1 - l1 - l2, l1, l2];
}

/** The triangle of the bent mesh (positions `pos`) under (x, y), the frontmost where parts cross, or null. */
export function bentSpot(m: Mesh, pos: ArrayLike<number>, order: ArrayLike<number> | null, x: number, y: number): { t: number; b: [number, number, number] } | null {
  const n = m.t.length / 3;
  for (let k = n - 1; k >= 0; k--) {
    const t = order ? order[k] : k;
    const b = bary(pos, m.t, t, x, y);
    if (b[0] >= -1e-6 && b[1] >= -1e-6 && b[2] >= -1e-6) return { t, b };
  }
  return null;
}

// ------------------------------------------------------------ solving

/** A pin's values at one moment. */
export interface PinNow {
  kind: PinKind;
  /** deform pins: where on the unbent layer; others: their position (on the unbent layer too) */
  rest: [number, number];
  /** deform pins: where that point goes */
  pos: [number, number];
  /** starch: how stiff (0..) */
  amt?: number;
  /** overlap: how far in front (-100..100) and how far around the pin (layer px) */
  front?: number;
  ext?: number;
}

export interface Bent {
  /** the vertices' bent places, x y pairs (layer px) */
  pos: Float64Array;
  /** the triangles in drawing order (back first) */
  order: Int32Array;
}

/** A symmetric band matrix (lower half kept), factorised in place as L·Lᵀ. */
class Band {
  readonly a: Float64Array;
  constructor(
    readonly n: number,
    readonly b: number,
  ) {
    this.a = new Float64Array(n * (b + 1));
  }
  add(i: number, j: number, v: number) {
    if (i < j) [i, j] = [j, i];
    this.a[i * (this.b + 1) + (j - i + this.b)] += v;
  }
  /** L·Lᵀ in place; false when not positive definite. */
  factor(): boolean {
    const { n, b, a } = this;
    const w = b + 1;
    for (let j = 0; j < n; j++) {
      const k0 = Math.max(0, j - b);
      let s = a[j * w + b];
      for (let k = k0; k < j; k++) {
        const l = a[j * w + (k - j + b)];
        s -= l * l;
      }
      if (!(s > 1e-300)) return false;
      const d = Math.sqrt(s);
      a[j * w + b] = d;
      const iMax = Math.min(n - 1, j + b);
      for (let i = j + 1; i <= iMax; i++) {
        let t = a[i * w + (j - i + b)];
        const kk = Math.max(k0, i - b);
        for (let k = kk; k < j; k++) t -= a[i * w + (k - i + b)] * a[j * w + (k - j + b)];
        a[i * w + (j - i + b)] = t / d;
      }
    }
    return true;
  }
  /** Solves (L·Lᵀ) x = r in place. */
  solve(r: Float64Array) {
    const { n, b, a } = this;
    const w = b + 1;
    for (let i = 0; i < n; i++) {
      let s = r[i];
      for (let k = Math.max(0, i - b); k < i; k++) s -= a[i * w + (k - i + b)] * r[k];
      r[i] = s / a[i * w + b];
    }
    for (let i = n - 1; i >= 0; i--) {
      let s = r[i];
      for (let k = i + 1; k <= Math.min(n - 1, i + b); k++) s -= a[k * w + (i - k + b)] * r[k];
      r[i] = s / a[i * w + b];
    }
  }
}

/** How strongly a pin holds its point (against the mesh's rigidity, which counts about 1 a triangle edge). */
const PIN_W = 1e4;
/** Keeps parts with no pins where they are and the matrices invertible. */
const EPS = 1e-6;

interface Solver {
  g: Band;
  h: Band;
  /** deform pins on the mesh: triangle and weights */
  spots: { t: number; b: [number, number, number] }[];
  /** per triangle: local coordinates of each corner on the opposite edge (x, y), 3 pairs */
  loc: Float64Array;
  w: Float64Array;
  /** per piece: how many deform pins */
  pinsIn: Int32Array;
}

const solvers = new WeakMap<Mesh, Map<string, Solver>>();

/** The weight of each triangle: 1, more near starch pins. */
function weights(m: Mesh, starch: PinNow[]): Float64Array {
  const n = m.t.length / 3;
  const w = new Float64Array(n).fill(1);
  if (!starch.length) return w;
  const R = 1.5 * Math.max(m.w / m.cols, m.h / m.rows);
  for (let t = 0; t < n; t++) {
    const [cx, cy] = centroid(m.v, m.t, t);
    for (const s of starch) {
      const amt = Math.max(0, s.amt ?? 0.5);
      if (!amt) continue;
      const d = Math.hypot(cx - s.rest[0], cy - s.rest[1]) / R;
      w[t] += 40 * amt * Math.exp(-d * d);
    }
  }
  return w;
}

const centroid = (v: ArrayLike<number>, tri: ArrayLike<number>, t: number): [number, number] => {
  const a = tri[t * 3],
    b = tri[t * 3 + 1],
    c = tri[t * 3 + 2];
  return [(v[a * 2] + v[b * 2] + v[c * 2]) / 3, (v[a * 2 + 1] + v[b * 2 + 1] + v[c * 2 + 1]) / 3];
};

function solverFor(m: Mesh, deform: PinNow[], starch: PinNow[]): Solver | null {
  const key = deform.map((p) => `${p.rest[0].toFixed(3)},${p.rest[1].toFixed(3)}`).join(";") + "|" + starch.map((p) => `${p.rest[0].toFixed(3)},${p.rest[1].toFixed(3)},${(p.amt ?? 0.5).toFixed(4)}`).join(";");
  let byKey = solvers.get(m);
  if (!byKey) solvers.set(m, (byKey = new Map()));
  const hit = byKey.get(key);
  if (hit) return hit;
  const N = m.v.length / 2;
  const nt = m.t.length / 3;
  const spots = deform.map((p) => restSpot(m, p.rest[0], p.rest[1]));
  const w = weights(m, starch);
  // the band: farthest apart two vertices of a triangle are in the numbering
  let bw = 0;
  for (let t = 0; t < nt; t++) {
    const a = m.t[t * 3],
      b = m.t[t * 3 + 1],
      c = m.t[t * 3 + 2];
    bw = Math.max(bw, Math.abs(a - b), Math.abs(b - c), Math.abs(a - c));
  }
  const g = new Band(2 * N, 2 * bw + 1);
  const h = new Band(N, bw);
  const loc = new Float64Array(nt * 6);
  const v = m.v;
  for (let t = 0; t < nt; t++) {
    const vs = [m.t[t * 3], m.t[t * 3 + 1], m.t[t * 3 + 2]];
    const wt = w[t];
    for (let r = 0; r < 3; r++) {
      const a = vs[r],
        b = vs[(r + 1) % 3],
        c = vs[(r + 2) % 3];
      const ex = v[b * 2] - v[a * 2],
        ey = v[b * 2 + 1] - v[a * 2 + 1];
      const dx = v[c * 2] - v[a * 2],
        dy = v[c * 2 + 1] - v[a * 2 + 1];
      const e2 = ex * ex + ey * ey || 1;
      // c = a + x·(b−a) + y·rot90(b−a), rot90(u) = (−u.y, u.x)
      const x = (dx * ex + dy * ey) / e2;
      const y = (dx * -ey + dy * ex) / e2;
      loc[t * 6 + r * 2] = x;
      loc[t * 6 + r * 2 + 1] = y;
      // residual x: c.x − a.x − x(b.x − a.x) + y(b.y − a.y); residual y: c.y − a.y − x(b.y − a.y) − y(b.x − a.x)
      const rx: [number, number][] = [
        [2 * c, 1],
        [2 * a, x - 1],
        [2 * b, -x],
        [2 * a + 1, -y],
        [2 * b + 1, y],
      ];
      const ry: [number, number][] = [
        [2 * c + 1, 1],
        [2 * a + 1, x - 1],
        [2 * b + 1, -x],
        [2 * a, y],
        [2 * b, -y],
      ];
      for (const row of [rx, ry]) for (const [i, vi] of row) for (const [j, vj] of row) if (i >= j) g.add(i, j, wt * vi * vj);
    }
    for (let r = 0; r < 3; r++) {
      const i = vs[r],
        j = vs[(r + 1) % 3];
      h.add(i, i, wt);
      h.add(j, j, wt);
      h.add(i, j, -wt);
    }
  }
  spots.forEach((s) => {
    if (!s) return;
    const vs = [m.t[s.t * 3], m.t[s.t * 3 + 1], m.t[s.t * 3 + 2]];
    for (let p = 0; p < 3; p++)
      for (let q = 0; q <= p; q++) {
        // the lower half of W·b·bᵀ (an entry off the diagonal stands for both of its places)
        const val = PIN_W * s.b[p] * s.b[q];
        g.add(2 * vs[p], 2 * vs[q], val);
        g.add(2 * vs[p] + 1, 2 * vs[q] + 1, val);
        h.add(vs[p], vs[q], val);
      }
  });
  for (let i = 0; i < 2 * N; i++) g.add(i, i, EPS);
  for (let i = 0; i < N; i++) h.add(i, i, EPS);
  if (!g.factor() || !h.factor()) return null;
  const pinsIn = new Int32Array(m.pieces);
  spots.forEach((s) => s && pinsIn[m.piece[m.t[s.t * 3]]]++);
  const sv: Solver = { g, h, spots: spots.filter((s): s is NonNullable<typeof s> => !!s), loc, w, pinsIn };
  if (byKey.size > 6) byKey.delete(byKey.keys().next().value!);
  byKey.set(key, sv);
  return sv;
}

/** The mesh bent by the pins (null: nothing bends it, the layer is drawn as it is). */
export function bend(m: Mesh, pins: PinNow[]): Bent | null {
  const deformAll = pins.filter((p) => p.kind === "d");
  const starch = pins.filter((p) => p.kind === "s");
  const N = m.v.length / 2;
  const nt = m.t.length / 3;
  if (!N || !nt) return null;
  // pins off the mesh do nothing
  const deform = deformAll.filter((p) => restSpot(m, p.rest[0], p.rest[1]));
  const overlap = pins.filter((p) => p.kind === "o");
  if (!deform.length && !overlap.length) return null;
  const pos = Float64Array.from(m.v);
  if (deform.length) {
    const sv = solverFor(m, deform, starch);
    if (!sv) return null;
    const targets = deform.map((p) => p.pos);
    // step 1: the best shape made of similar triangles
    const r1 = new Float64Array(2 * N);
    for (let i = 0; i < 2 * N; i++) r1[i] = EPS * m.v[i];
    sv.spots.forEach((s, k) => {
      const vs = [m.t[s.t * 3], m.t[s.t * 3 + 1], m.t[s.t * 3 + 2]];
      for (let p = 0; p < 3; p++) {
        r1[2 * vs[p]] += PIN_W * s.b[p] * targets[k][0];
        r1[2 * vs[p] + 1] += PIN_W * s.b[p] * targets[k][1];
      }
    });
    sv.g.solve(r1);
    // step 2: each triangle turned like step 1's but kept its size, joined up again
    const rx = new Float64Array(N),
      ry = new Float64Array(N);
    for (let i = 0; i < N; i++) ((rx[i] = EPS * m.v[2 * i]), (ry[i] = EPS * m.v[2 * i + 1]));
    for (let t = 0; t < nt; t++) {
      const vs = [m.t[t * 3], m.t[t * 3 + 1], m.t[t * 3 + 2]];
      const [cx0, cy0] = centroid(m.v, m.t, t);
      const [cx1, cy1] = centroid(r1, m.t, t);
      let sdot = 0,
        scross = 0;
      for (const q of vs) {
        const px = m.v[2 * q] - cx0,
          py = m.v[2 * q + 1] - cy0;
        const qx = r1[2 * q] - cx1,
          qy = r1[2 * q + 1] - cy1;
        sdot += px * qx + py * qy;
        scross += px * qy - py * qx;
      }
      const len = Math.hypot(sdot, scross) || 1;
      const co = sdot / len,
        si = scross / len;
      const wt = sv.w[t];
      for (let r = 0; r < 3; r++) {
        const i = vs[r],
          j = vs[(r + 1) % 3];
        const ex = m.v[2 * j] - m.v[2 * i],
          ey = m.v[2 * j + 1] - m.v[2 * i + 1];
        const tx = co * ex - si * ey,
          ty = si * ex + co * ey;
        rx[j] += wt * tx;
        rx[i] -= wt * tx;
        ry[j] += wt * ty;
        ry[i] -= wt * ty;
      }
    }
    sv.spots.forEach((s, k) => {
      const vs = [m.t[s.t * 3], m.t[s.t * 3 + 1], m.t[s.t * 3 + 2]];
      for (let p = 0; p < 3; p++) {
        rx[vs[p]] += PIN_W * s.b[p] * targets[k][0];
        ry[vs[p]] += PIN_W * s.b[p] * targets[k][1];
      }
    });
    sv.h.solve(rx);
    sv.h.solve(ry);
    for (let i = 0; i < N; i++) ((pos[2 * i] = rx[i]), (pos[2 * i + 1] = ry[i]));
    // a piece with one pin only moves with it; one with none stays put
    const shift = new Float64Array(m.pieces * 2);
    sv.spots.forEach((s, k) => {
      const pc = m.piece[m.t[s.t * 3]];
      if (sv.pinsIn[pc] !== 1) return;
      const vs = [m.t[s.t * 3], m.t[s.t * 3 + 1], m.t[s.t * 3 + 2]];
      let ox = 0,
        oy = 0;
      for (let p = 0; p < 3; p++) ((ox += s.b[p] * m.v[2 * vs[p]]), (oy += s.b[p] * m.v[2 * vs[p] + 1]));
      shift[pc * 2] = targets[k][0] - ox;
      shift[pc * 2 + 1] = targets[k][1] - oy;
    });
    for (let i = 0; i < N; i++) {
      const pc = m.piece[i];
      if (sv.pinsIn[pc] >= 2) continue;
      pos[2 * i] = m.v[2 * i] + shift[pc * 2];
      pos[2 * i + 1] = m.v[2 * i + 1] + shift[pc * 2 + 1];
    }
  }
  return { pos, order: drawOrder(m, overlap) };
}

/** The triangles back to front: each takes the in-front value of the nearest overlap pin that reaches it (else 0). */
export function drawOrder(m: Mesh, overlap: PinNow[]): Int32Array {
  const nt = m.t.length / 3;
  const order = Int32Array.from({ length: nt }, (_, i) => i);
  if (!overlap.length) return order;
  const depth = new Float64Array(nt);
  for (let t = 0; t < nt; t++) {
    const [cx, cy] = centroid(m.v, m.t, t);
    let best = Infinity;
    for (const p of overlap) {
      const d = Math.hypot(cx - p.rest[0], cy - p.rest[1]);
      if (d <= Math.max(0, p.ext ?? 0) && d < best) ((best = d), (depth[t] = p.front ?? 0));
    }
  }
  return order.sort((a, b) => depth[a] - depth[b] || a - b);
}

/** Where a point of the unbent layer goes (or null, off the mesh). */
export function bentPoint(m: Mesh, b: Bent, x: number, y: number): [number, number] | null {
  const s = restSpot(m, x, y);
  if (!s) return null;
  const a = m.t[s.t * 3],
    bb = m.t[s.t * 3 + 1],
    c = m.t[s.t * 3 + 2];
  return [s.b[0] * b.pos[a * 2] + s.b[1] * b.pos[bb * 2] + s.b[2] * b.pos[c * 2], s.b[0] * b.pos[a * 2 + 1] + s.b[1] * b.pos[bb * 2 + 1] + s.b[2] * b.pos[c * 2 + 1]];
}

/** Where a point of the bent layer came from on the unbent one (or null, off the mesh). */
export function restPoint(m: Mesh, b: Bent | null, x: number, y: number): [number, number] | null {
  if (!b) return restSpot(m, x, y) ? [x, y] : null;
  const s = bentSpot(m, b.pos, b.order, x, y);
  if (!s) return null;
  const a = m.t[s.t * 3],
    bb = m.t[s.t * 3 + 1],
    c = m.t[s.t * 3 + 2];
  return [s.b[0] * m.v[a * 2] + s.b[1] * m.v[bb * 2] + s.b[2] * m.v[c * 2], s.b[0] * m.v[a * 2 + 1] + s.b[1] * m.v[bb * 2 + 1] + s.b[2] * m.v[c * 2 + 1]];
}

/** The key under which a mesh is built: it is built again when any of these change. */
export const meshKey = (triangles: number, expansion: number, size: [number, number]) => `${Math.round(triangles)}|${round2(expansion)}|${round2(size[0])}x${round2(size[1])}`;
