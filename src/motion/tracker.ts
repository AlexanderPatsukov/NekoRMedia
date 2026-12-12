// The Graphics tab's motion tracking and rotoscoping, frame by frame (the arithmetic is in track.ts): analysing track
// points forward or back through a footage layer, applying a tracker to another layer (position, rotation and scale,
// or a corner pin) or to the footage itself as stabilisation, tracking a mask, and the Roto Brush and Select Subject.
//
// An analysis is one undo step. It reads frames through a player of its own, shows each frame as it goes, and stops
// when asked, at the layer's end, or when a feature is lost.
import { subjectMask } from "../bgremove";
import { t } from "../i18n";
import { toast } from "../ui";
import { putKey } from "./keys";
import { naturalOf, footageFrame, layerMatrix } from "./render";
import { apply, flatten, invert, layerLocal, newMask, propValue, xfAt, type Comp, type Layer, type Mask, type PathData, type Tracker } from "./model";
import { newMfx } from "./mfx";
import { begin, M, changed, commit, compById, setTime } from "./state";
import {
  fitMoved,
  goodFeatures,
  grayOf,
  matteMask,
  movePath,
  patchAt,
  resampleClosed,
  rotoPath,
  rotoSegment,
  smoothPath,
  outline,
  findPatch,
  type Gray,
  type MaskMethod,
  type Patch,
  type Pt,
  type RotoStroke,
} from "./track";

/** The analysis resolution: frames are read at most this wide. */
const ANALYSE_W = 1280;
/** A match this weak takes the feature again from the frame (After Effects: adapt if confidence below 80%). */
const ADAPT_BELOW = 0.8;
/** A match this weak stops the analysis (the feature is lost). */
const LOST_BELOW = 0.5;

export interface Job {
  /** what is running, for the panel */
  what: "track" | "mask" | "subject";
  layer: string;
  /** the tracker or mask */
  id: string;
  /** frames done */
  done: number;
  stop: boolean;
}

/** The analysis running now (one at a time). */
export let job: Job | null = null;
const listeners = new Set<() => void>();
export const onJob = (f: () => void) => listeners.add(f);
const tell = () => listeners.forEach((f) => f());

/** Stops the running analysis after the frame it is on. */
export function stopJob() {
  if (job) job.stop = true;
}

const pixels = (cv: HTMLCanvasElement) => cv.getContext("2d")!.getImageData(0, 0, cv.width, cv.height);

/** The layer's picture at composition time `t` as grey levels, and how many of them a layer pixel is. */
async function grayAt(c: Comp, l: Layer, t: number): Promise<{ g: Gray; k: number } | null> {
  const nat = naturalOf(c, l);
  const cv = await footageFrame(c, l, t, Math.min(ANALYSE_W, nat[0]));
  if (!cv || !cv.width) return null;
  return { g: grayOf(pixels(cv)), k: cv.width / nat[0] };
}

/** Composition times of the frames from `t0` on, one way, inside the layer. */
function* frameTimes(c: Comp, l: Layer, t0: number, dir: 1 | -1) {
  const f = 1 / c.fps;
  const first = Math.ceil(l.start * c.fps - 1e-6) / c.fps,
    last = Math.floor((l.start + l.dur) * c.fps - 1e-6) / c.fps;
  for (let i = 1; ; i++) {
    const t = Math.round((t0 + dir * i * f) * c.fps) / c.fps;
    if (t < first - 1e-9 || t > last + 1e-9) return;
    yield t;
  }
}

/** The layer, tracker or mask again by id (an undo during an analysis puts new objects in their place). */
const layerOf = (cid: string, lid: string) => compById(cid)?.layers.find((q) => q.id === lid);

async function run<T>(j: Job, body: () => Promise<T>): Promise<T | undefined> {
  if (job) return void toast(t("mo.trk.busy"));
  job = j;
  tell();
  changed("doc");
  const before = begin();
  try {
    return await body();
  } finally {
    job = null;
    commit(before);
    changed("doc");
    tell();
  }
}

const nextFrame = () => new Promise((r) => setTimeout(r, 0));
const snapT = (c: Comp, t: number) => Math.round(t * c.fps) / c.fps;

// ------------------------------------------------------------ track points

/**
 * Tracks a tracker's points from the current frame on, one way (`frames`: how many, or until the end), keying their
 * centres a frame at a time. Points start where they are at the current time.
 */
export async function analyse(c0: Comp, l0: Layer, tr0: Tracker, dir: 1 | -1, frames = Infinity) {
  const cid = c0.id,
    lid = l0.id,
    tid = tr0.id;
  const live = () => {
    const l = layerOf(cid, lid);
    const tr = l?.trackers?.find((x) => x.id === tid);
    return l && tr ? { c: compById(cid)!, l, tr } : null;
  };
  const j: Job = { what: "track", layer: lid, id: tid, done: 0, stop: false };
  await run(j, async () => {
    const t0 = snapT(c0, M.time);
    const start = await grayAt(c0, l0, t0);
    if (!start) return void toast(t("mo.trk.noFrames"));
    const { k } = start;
    const prev = start.g;
    // each point: where it is, the feature to look for, how fast it moved last
    const st = tr0.points.map((p) => {
      const at = propValue(p.center, layerLocal(l0, t0), p.center.v) as Pt;
      const feat = patchAt(prev, at[0] * k, at[1] * k, p.feature[0] * k, p.feature[1] * k);
      putKey(p.center, layerLocal(l0, t0), at, c0.fps);
      return { id: p.id, at: [at[0] * k, at[1] * k] as Pt, feat, vel: [0, 0] as Pt };
    });
    const flat = tr0.points.filter((_, i) => !st[i].feat.ok);
    if (flat.length) toast(t("mo.trk.flat", { name: flat.map((p) => p.name).join(", ") }));
    let n = 0;
    for (const time of frameTimes(c0, l0, t0, dir)) {
      if (j.stop || n++ >= frames) break;
      const now = live();
      if (!now) break;
      const fr = await grayAt(now.c, now.l, time);
      if (!fr) break;
      let lost: string | null = null;
      for (const s of st) {
        const p = now.tr.points.find((x) => x.id === s.id);
        if (!p) continue;
        const m = findPatch(fr.g, s.feat, s.at[0] + s.vel[0], s.at[1] + s.vel[1], (p.feature[0] + p.search[0]) * k - s.feat.rw, (p.feature[1] + p.search[1]) * k - s.feat.rh);
        if (!m || m.conf < LOST_BELOW) {
          lost = p.name;
          continue;
        }
        s.vel = [m.x - s.at[0], m.y - s.at[1]];
        s.at = [m.x, m.y];
        const key = putKey(p.center, layerLocal(now.l, time), [m.x / k, m.y / k], now.c.fps);
        (p.conf ??= {})[key.id] = Math.round(m.conf * 1000) / 1000;
        if (now.tr.adapt || m.conf < ADAPT_BELOW) s.feat = adopt(fr.g, s.feat, m.x, m.y);
      }
      j.done++;
      setTime(time);
      changed("doc");
      tell();
      if (lost) {
        toast(t("mo.trk.lost", { name: lost }));
        break;
      }
      await nextFrame();
    }
  });
}

/** The feature taken again around (x, y), unless the picture there is flat. */
function adopt(g: Gray, old: Patch, x: number, y: number): Patch {
  const p = patchAt(g, x, y, old.rw, old.rh);
  return p.ok ? p : old;
}

// ------------------------------------------------------------ apply

/** The composition times a tracker has keys at (its first point's). */
const trackedTimes = (l: Layer, tr: Tracker) => tr.points[0]?.center.keys.map((k) => l.start + k.t) ?? [];

/** A track point's attach point in composition pixels at time `t`. */
function attachAt(c: Comp, l: Layer, tr: Tracker, i: number, t: number): Pt {
  const p = tr.points[i];
  const v = propValue(p.center, layerLocal(l, t), p.center.v);
  return apply(layerMatrix(c, l, t), v[0] + p.attach[0], v[1] + p.attach[1]);
}

const angle = (a: Pt, b: Pt) => (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI;
const dist = (a: Pt, b: Pt) => Math.hypot(b[0] - a[0], b[1] - a[1]);

/**
 * Applies a tracker as After Effects does: the target's position (and with two points its rotation and scale) keyed to
 * follow the attach point; with four points a Corner Pin on the target; as a stabiliser, the tracked layer's anchor
 * point (and rotation and scale) keyed so the feature holds still. Values change relative to the current frame.
 */
export function applyTracker(c: Comp, l: Layer, tr: Tracker): boolean {
  const times = trackedTimes(l, tr);
  if (!times.length) return toast(t("mo.trk.noKeys")), false;
  const tRef = snapT(c, M.time);
  const two = tr.type === "rotscale" && tr.points.length >= 2;
  const ref0 = attachAt(c, l, tr, 0, tRef),
    ref1 = two ? attachAt(c, l, tr, 1, tRef) : ref0;
  if (tr.stabilize) {
    const x0 = xfAt(l, tRef, naturalOf(c, l), c);
    // the anchor follows the feature; the position holds the feature where it is seen at the current frame, so this
    // frame looks the same and the others line up with it
    const par = l.parent ? c.layers.find((q) => q.id === l.parent) : undefined;
    const pinv = (par && invert(layerMatrix(c, par, tRef))) || { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
    const held = apply(pinv, ...ref0);
    const pos = (l.props.position ??= { v: x0.position.slice(), anim: false, keys: [] });
    const at = [held[0], held[1], ...x0.position.slice(2)];
    if (pos.anim) putKey(pos, layerLocal(l, tRef), at, c.fps);
    else pos.v = at;
    for (const time of times) {
      const p = tr.points[0];
      const v = propValue(p.center, layerLocal(l, time), p.center.v);
      const a: Pt = [v[0] + p.attach[0], v[1] + p.attach[1]];
      putKey((l.props.anchor ??= { v: x0.anchor.slice(), anim: false, keys: [] }), layerLocal(l, time), [a[0], a[1], ...x0.anchor.slice(2)], c.fps);
      if (!two) continue;
      // the turn and scale against the reference frame, measured in the layer's own pixels
      const q = tr.points[1];
      const w = propValue(q.center, layerLocal(l, time), q.center.v);
      const b: Pt = [w[0] + q.attach[0], w[1] + q.attach[1]];
      const r0 = propValue(p.center, layerLocal(l, tRef), p.center.v),
        r1 = propValue(q.center, layerLocal(l, tRef), q.center.v);
      const A0: Pt = [r0[0] + p.attach[0], r0[1] + p.attach[1]],
        B0: Pt = [r1[0] + q.attach[0], r1[1] + q.attach[1]];
      if (!tr.noRot) putKey((l.props.rotation ??= { v: [x0.rotation], anim: false, keys: [] }), layerLocal(l, time), [x0.rotation - (angle(a, b) - angle(A0, B0))], c.fps);
      if (!tr.noScale) {
        const k = dist(a, b) > 1e-6 ? dist(A0, B0) / dist(a, b) : 1;
        putKey((l.props.scale ??= { v: x0.scale.slice(), anim: false, keys: [] }), layerLocal(l, time), x0.scale.map((s, i) => (i < 2 ? s * k : s)), c.fps);
      }
    }
    return true;
  }
  const tl = tr.target ? c.layers.find((q) => q.id === tr.target) : undefined;
  if (!tl || tl === l) return toast(t("mo.trk.noTarget")), false;
  const x0 = xfAt(tl, tRef, naturalOf(c, tl), c);
  if (tr.type === "perspective") {
    // a Corner Pin on the target, its corners on the four attach points
    let pin = tl.fx.find((e) => e.type === "m.pin");
    if (!pin) tl.fx.push((pin = newMfx("m.pin", naturalOf(c, tl))));
    const names = ["ul", "ur", "ll", "lr"];
    for (const time of times) {
      const inv = invert(layerMatrix(c, tl, time));
      if (!inv) continue;
      tr.points.slice(0, 4).forEach((_, i) => {
        const p = pin!.params[names[i]];
        if (p) putKey(p, layerLocal(tl, time), apply(inv, ...attachAt(c, l, tr, i, time)), c.fps);
      });
    }
    return true;
  }
  const parentInv = (time: number) => {
    const par = tl.parent ? c.layers.find((q) => q.id === tl.parent) : undefined;
    return (par && invert(layerMatrix(c, par, time))) || { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  };
  // work out every value first: the target's own keys must not change the parents' matrices half way
  const rows = times.map((time) => {
    const a = attachAt(c, l, tr, 0, time);
    const pos = apply(parentInv(time), a[0], a[1]);
    const out: { time: number; pos: number[]; rot?: number; scale?: number[] } = { time, pos: [pos[0], pos[1], ...x0.position.slice(2)] };
    if (two) {
      const b = attachAt(c, l, tr, 1, time);
      if (!tr.noRot) out.rot = x0.rotation + angle(a, b) - angle(ref0, ref1);
      if (!tr.noScale) {
        const k = dist(ref0, ref1) > 1e-6 ? dist(a, b) / dist(ref0, ref1) : 1;
        out.scale = x0.scale.map((s, i) => (i < 2 ? s * k : s));
      }
    }
    return out;
  });
  for (const r of rows) {
    const local = layerLocal(tl, r.time);
    putKey((tl.props.position ??= { v: x0.position.slice(), anim: false, keys: [] }), local, r.pos, c.fps);
    if (r.rot !== undefined) putKey((tl.props.rotation ??= { v: [x0.rotation], anim: false, keys: [] }), local, [r.rot], c.fps);
    if (r.scale) putKey((tl.props.scale ??= { v: x0.scale.slice(), anim: false, keys: [] }), local, r.scale, c.fps);
  }
  return true;
}

// ------------------------------------------------------------ mask tracking

const scalePath = (p: PathData, k: number) => p.map((v) => v * k);

/**
 * Tracks a mask from the current frame on, one way: points with detail inside it are followed to the next frame, and
 * the outline moves the way they moved (a shift; a shift, turn and scale; or a perspective change). A key a frame.
 */
export async function trackMask(c0: Comp, l0: Layer, mk0: Mask, dir: 1 | -1, method: MaskMethod, frames = Infinity) {
  const cid = c0.id,
    lid = l0.id,
    mid = mk0.id;
  const j: Job = { what: "mask", layer: lid, id: mid, done: 0, stop: false };
  await run(j, async () => {
    const t0 = snapT(c0, M.time);
    const start = await grayAt(c0, l0, t0);
    if (!start) return void toast(t("mo.trk.noFrames"));
    const k = start.k;
    let prev = start.g;
    let path = scalePath(propValue(mk0.path, layerLocal(l0, t0), mk0.path.v), k);
    putKey(mk0.path, layerLocal(l0, t0), scalePath(path, 1 / k), c0.fps);
    const minSide = Math.min(prev.w, prev.h);
    const r = Math.max(5, Math.round(minSide / 80));
    // how far the mask moved last frame: the search starts there
    let vel: Pt = [0, 0];
    for (const time of frameTimes(c0, l0, t0, dir)) {
      if (j.stop || j.done >= frames) break;
      const l = layerOf(cid, lid);
      const mk = l?.masks?.find((x) => x.id === mid);
      if (!l || !mk) break;
      const fr = await grayAt(compById(cid)!, l, time);
      if (!fr) break;
      const poly = flatten(path, true, 8);
      const span = Math.max(...poly.map((p) => p[0])) - Math.min(...poly.map((p) => p[0]));
      const feats = goodFeatures(prev, 40, Math.max(r * 2, span / 10), poly, 3);
      const need = method === "perspective" ? 4 : method === "similar" ? 2 : 1;
      const a: Pt[] = [],
        b: Pt[] = [];
      for (const f of feats) {
        const pt = patchAt(prev, f[0], f[1], r, r);
        if (!pt.ok) continue;
        const m = findPatch(fr.g, pt, f[0] + vel[0], f[1] + vel[1], r * 3, r * 3);
        if (m && m.conf > 0.7) a.push(f), b.push([m.x, m.y]);
      }
      if (a.length < need) {
        toast(t("mo.trk.maskLost"));
        break;
      }
      vel = [b.reduce((s, q, i) => s + q[0] - a[i][0], 0) / b.length, b.reduce((s, q, i) => s + q[1] - a[i][1], 0) / b.length];
      path = movePath(path, fitMoved(a, b, method));
      putKey(mk.path, layerLocal(l, time), scalePath(path, 1 / k), compById(cid)!.fps);
      prev = fr.g;
      j.done++;
      setTime(time);
      changed("doc");
      tell();
      await nextFrame();
    }
  });
}

// ------------------------------------------------------------ Roto Brush and Select Subject

/** The picture the Roto Brush reads: RGBA at most this wide. */
const ROTO_W = 960;

/**
 * The Roto Brush: the object the strokes mark out (layer pixels) on the footage at the current frame, as the outline
 * of the layer's roto mask (made when it has none, keyed at this frame when its outline is animated). Returns the mask.
 */
export async function rotoBrush(c: Comp, l: Layer, strokes: RotoStroke[], maskId: string | null): Promise<string | null> {
  const nat = naturalOf(c, l);
  const cv = await footageFrame(c, l, M.time, Math.min(ROTO_W, nat[0]));
  if (!cv) return toast(t("mo.trk.noFrames")), null;
  const k = cv.width / nat[0];
  const seg = rotoSegment(
    pixels(cv),
    strokes.map((s) => ({ ...s, r: s.r * k, pts: s.pts.map(([x, y]) => [x * k, y * k] as Pt) })),
  );
  const path = scalePath(rotoPath(seg, cv.width, cv.height, 5), 1 / k);
  if (!path.length) return toast(t("mo.roto.none")), maskId;
  return setRotoPath(c, l, path, maskId, t("mo.roto.mask"));
}

/** Puts an outline into a roto mask (a new one when `maskId` is not one of the layer's masks). */
function setRotoPath(c: Comp, l: Layer, path: PathData, maskId: string | null, name: string): string {
  let mk = l.masks?.find((x) => x.id === maskId);
  if (!mk) {
    mk = newMask(path, (l.masks?.length ?? 0) + 1);
    mk.name = `${name} ${(l.masks?.length ?? 0) + 1}`;
    (l.masks ??= []).push(mk);
  }
  if (mk.path.anim) putKey(mk.path, layerLocal(l, M.time), path, c.fps);
  else mk.path.v = path;
  M.part = { layer: l.id, kind: "mask", id: mk.id };
  return mk.id;
}

/** How many points an object's outline keeps from frame to frame, so the outlines blend between keys. */
const SUBJECT_POINTS = 64;

/**
 * Select Subject: the main subject of the frame found by the background-removal model, as a mask. With `dir`, it is
 * found again on every frame from here on, one way, a key a frame (the outlines keep their point count and start
 * point, so they blend).
 */
export async function selectSubject(c0: Comp, l0: Layer, dir?: 1 | -1) {
  const cid = c0.id,
    lid = l0.id;
  const j: Job = { what: "subject", layer: lid, id: "", done: 0, stop: false };
  await run(j, async () => {
    const t0 = snapT(c0, M.time);
    let maskId: string | null = null;
    let first: Pt | undefined;
    const one = async (time: number): Promise<boolean> => {
      const c = compById(cid),
        l = layerOf(cid, lid);
      if (!c || !l) return false;
      const nat = naturalOf(c, l);
      const cv = await footageFrame(c, l, time, Math.min(ROTO_W, nat[0]));
      if (!cv) return toast(t("mo.trk.noFrames")), false;
      const matte = await subjectMask(cv);
      if (!matte) return false;
      const k = cv.width / nat[0];
      const o = outline(matteMask(pixels(matte)), cv.width, cv.height);
      if (o.length < 3) return toast(t("mo.roto.none")), false;
      const pts = resampleClosed(o, SUBJECT_POINTS, first);
      first = pts[0];
      const path = scalePath(smoothPath(pts), 1 / k);
      let mk = l.masks?.find((x) => x.id === maskId);
      if (!mk) {
        mk = newMask(path, (l.masks?.length ?? 0) + 1);
        mk.name = `${t("mo.roto.subject")} ${(l.masks?.length ?? 0) + 1}`;
        (l.masks ??= []).push(mk);
        maskId = mk.id;
        j.id = mk.id;
      }
      if (dir) putKey(mk.path, layerLocal(l, time), path, c.fps);
      else if (mk.path.anim) putKey(mk.path, layerLocal(l, time), path, c.fps);
      else mk.path.v = path;
      M.part = { layer: l.id, kind: "mask", id: mk.id };
      return true;
    };
    if (!(await one(t0)) || !dir) return;
    for (const time of frameTimes(c0, l0, t0, dir)) {
      if (j.stop) break;
      setTime(time);
      if (!(await one(time))) break;
      j.done++;
      changed("doc");
      tell();
      await nextFrame();
    }
  });
}
