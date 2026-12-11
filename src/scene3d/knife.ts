// The knife: cuts the mesh along a path of points. The path is worked out on the screen (editor.ts: where the drawn
// line crosses visible edges); here it is applied to the mesh: edges are split, points inside polygons become new
// vertices, and each polygon the path runs through is cut in two along it.
import { ekey, faceNormal, removeUnused, splitEdge, vcount, vget, vec, type MeshData, type V3 } from "./mesh";

/** A point of a knife path: an existing vertex, a point on an edge (t from a to b), or a point inside a polygon. */
export type KnifePt = { kind: "vert"; v: number } | { kind: "edge"; a: number; b: number; t: number } | { kind: "face"; f: number; p: V3 };

/** Is point `p` inside polygon `f` (both seen along the polygon's normal)? */
function insideFace(m: MeshData, f: number[], p: V3): boolean {
  const n = faceNormal(m, f);
  // a 2D frame on the polygon's plane
  const ax = Math.abs(n[0]) < 0.9 ? ([1, 0, 0] as V3) : ([0, 1, 0] as V3);
  const u = vec.norm(vec.cross(n, ax));
  const w = vec.cross(n, u);
  const pr = (q: V3) => [vec.dot(q, u), vec.dot(q, w)];
  const [px, py] = pr(p);
  const poly = f.map((i) => pr(vget(m, i)));
  let r = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [ax2, ay] = poly[i],
      [bx, by] = poly[j];
    if (ay > py !== by > py && px < ((bx - ax2) * (py - ay)) / (by - ay) + ax2) r = !r;
  }
  return r;
}

/** Cuts polygon `fi` from corner `a` to corner `b` through the new vertices `mid` (in order from a to b). */
function splitFacePath(m: MeshData, fi: number, a: number, b: number, mid: number[]) {
  const f = m.f[fi];
  const i = f.indexOf(a),
    j = f.indexOf(b);
  const cyc = (from: number, to: number) => {
    const out: number[] = [];
    for (let k = from; ; k = (k + 1) % f.length) {
      out.push(k);
      if (k === to) break;
    }
    return out;
  };
  const i1 = cyc(i, j),
    i2 = cyc(j, i);
  const p1 = [...i1.map((k) => f[k]), ...[...mid].reverse()];
  const p2 = [...i2.map((k) => f[k]), ...mid];
  if (m.uv) {
    const uv = m.uv[fi];
    // the new vertices' UVs: blended from the corners by closeness
    const muv = mid.map((v) => {
      const p = vget(m, v);
      let su = 0,
        sv = 0,
        sw = 0;
      f.forEach((c, k) => {
        const w = 1 / Math.max(1e-9, vec.len(vec.sub(vget(m, c), p)) ** 2);
        su += uv[k * 2] * w;
        sv += uv[k * 2 + 1] * w;
        sw += w;
      });
      return [su / sw, sv / sw];
    });
    const pick = (idx: number[], extra: number[][]) => [...idx.flatMap((k) => [uv[k * 2], uv[k * 2 + 1]]), ...extra.flat()];
    m.uv[fi] = pick(i1, [...muv].reverse());
    m.uv.push(pick(i2, muv));
  }
  m.f[fi] = p1;
  m.f.push(p2);
}

/**
 * Applies a knife path (in order) to the mesh. Returns the vertices along the cut. Points inside polygons that the
 * path does not carry across to an edge (a cut ending in the middle of a polygon) are dropped.
 */
export function knifeApply(m: MeshData, path: KnifePt[]): Set<number> {
  const firstNew = vcount(m);
  // the splits made so far on each original edge, by position along it (from its lower vertex)
  const splits = new Map<number, { t: number; v: number }[]>();
  const ids: { v: number; inner: boolean; p: V3 }[] = [];
  for (const q of path) {
    let v: number;
    let inner = false;
    if (q.kind === "vert") v = q.v;
    else if (q.kind === "edge") {
      const lo = Math.min(q.a, q.b),
        hi = Math.max(q.a, q.b);
      const t = q.a === lo ? q.t : 1 - q.t;
      const k = ekey(lo, hi);
      const list = splits.get(k) ?? [
        { t: 0, v: lo },
        { t: 1, v: hi },
      ];
      splits.set(k, list);
      const same = list.find((s) => Math.abs(s.t - t) < 1e-5);
      if (same) v = same.v;
      else {
        let i = 0;
        while (i + 1 < list.length && list[i + 1].t < t) i++;
        const x = list[i],
          y = list[i + 1];
        v = splitEdge(m, x.v, y.v, (t - x.t) / (y.t - x.t));
        list.splice(i + 1, 0, { t, v });
      }
    } else {
      v = vcount(m);
      m.v.push(...q.p);
      inner = true;
    }
    if (ids.length && ids[ids.length - 1].v === v) continue;
    ids.push({ v, inner, p: vget(m, v) });
  }
  const cut = new Set<number>();
  let i = 0;
  while (i < ids.length && ids[i].inner) i++;
  while (i < ids.length - 1) {
    const a = ids[i];
    let j = i + 1;
    const run: number[] = [];
    while (j < ids.length && ids[j].inner) run.push(ids[j++].v);
    if (j >= ids.length) break;
    const b = ids[j];
    // the polygon both ends sit on, which the path runs through
    const probe: V3 = run.length ? vget(m, run[Math.floor(run.length / 2)]) : vec.lerp(a.p, b.p, 0.5);
    let best = -1;
    for (let fi = 0; fi < m.f.length; fi++) {
      const f = m.f[fi];
      const ia = f.indexOf(a.v),
        ib = f.indexOf(b.v);
      if (ia < 0 || ib < 0) continue;
      const adjacent = Math.abs(ia - ib) === 1 || Math.abs(ia - ib) === f.length - 1;
      if (adjacent && !run.length) {
        best = -2; // already joined by an edge
        break;
      }
      if (insideFace(m, f, probe)) {
        best = fi;
        break;
      }
      if (best === -1) best = fi;
    }
    if (best >= 0) {
      splitFacePath(m, best, a.v, b.v, run);
      cut.add(a.v).add(b.v);
      for (const r of run) cut.add(r);
    } else if (best === -2) cut.add(a.v).add(b.v);
    i = j;
  }
  // new points the cut did not use
  const unused = new Set<number>();
  for (let v = firstNew; v < vcount(m); v++) unused.add(v);
  const map = removeUnused(m, unused);
  const out = new Set<number>();
  for (const v of cut) if (map[v] >= 0) out.add(map[v]);
  return out;
}
