// The tracking panel: the plate's frame with the followed points on it. Find points, follow them forward or back,
// solve the camera (it then moves through the scene as the real one did) and set the scene on the floor. Points are
// picked with a click (Shift adds), Ctrl+click places one by hand, dragging moves a picked point at this frame.
import { open } from "@tauri-apps/plugin-dialog";
import * as THREE from "three";
import { keyName } from "../keymap";
import { t, type I18nKey } from "../i18n";
import { naturalSize } from "../media";
import { S, edit as editVideo } from "../store";
import { askName, dialog, h, iconButton, showMenu, toast, type MenuItem } from "../ui";
import { setKey, trackOf, type Track } from "./anim";
import { objWorld } from "./cons";
import { applyFrame, byId, cameraObj, emptyObj, meshObj, newId, uniqueName, type CamTrack, type Obj3, type PlaneTrack, type TrackPoint } from "./model";
import { coverZoom, followQuad, rectPose, stabilise, type H3, type Quad, type Sim2 } from "./planar";
import { plateSource, plateTime, standOn } from "./plate";
import { changed, commit, E, setFrame, snap } from "./state";
import {
  autoOrient,
  corners,
  distortN,
  floorFrom,
  grayOf,
  lkTrack,
  moveCamera,
  placeCamera,
  placePoint,
  pyramid,
  solveCamera,
  undistortN,
  type Gray,
  type Pose,
  type Sim3,
  type TrackIn,
} from "./track";

/** The size frames are followed at (wider pictures are scaled down to it). */
const WORK_W = 1280;
const DEG = Math.PI / 180;

const sel = new Set<string>();
let view = { x: 0, y: 0, s: 0 };
let job: { cancel: boolean; text: string } | null = null;
/** the plane being worked on, and the corners clicked so far for a new one */
let planeOn: string | null = null;
let placing: [number, number][] | null = null;

export const trackBusy = () => !!job;
export function cancelTracking() {
  if (job) job.cancel = true;
}

const data = (): CamTrack => (E.s.track ??= { points: [], focal: 0, tripod: false });

/** The frame for following: brightness pyramid at the work size. */
async function grab(f: number): Promise<{ g: Gray[]; w: number; h: number } | null> {
  const src = plateSource(E.s.plate);
  if (!src) return null;
  const c = await src.frame(plateTime(E.s, f), WORK_W);
  const px = c.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, c.width, c.height).data;
  return { g: pyramid(grayOf(px, c.width, c.height), 4), w: c.width, h: c.height };
}

const inRange = (f: number) => f >= E.s.start && f <= E.s.end;

/** Finds new points at this frame, away from the ones already there. */
async function detect(n = 140) {
  if (!E.s.plate) return toast(t("m3.trk.noPlate"), "error");
  const fr = await grab(E.s.frame);
  if (!fr) return toast(t("m3.trk.noPlate"), "error");
  const b = snap();
  const d = data();
  const taken = d.points.flatMap((p) => (p.at[E.s.frame] ? [[p.at[E.s.frame][0] * fr.w, p.at[E.s.frame][1] * fr.h] as [number, number]] : []));
  const found = corners(fr.g[0], n, fr.w / 45, taken);
  for (const [x, y] of found) d.points.push({ id: newId(), at: { [E.s.frame]: [x / fr.w, y / fr.h] } });
  commit(b, t("m3.trk.detect"));
  toast(t("m3.trk.found", { n: found.length }));
  changed("scene");
}

/**
 * Follows the points (the picked ones, or all) from this frame to the end of the scene (or back to its start).
 * Following all, lost points are made up for with new ones so there are always enough.
 */
async function follow(dir: 1 | -1) {
  if (job) return;
  if (!E.s.plate) return toast(t("m3.trk.noPlate"), "error");
  const d = data();
  const f0 = E.s.frame;
  const only = sel.size ? new Set(sel) : null;
  let active = d.points.filter((p) => p.at[f0] && (!only || only.has(p.id)));
  if (!active.length && !only) {
    await detect();
    active = d.points.filter((p) => p.at[f0]);
  }
  if (!active.length) return toast(t("m3.trk.noPoints"), "error");
  const b = snap();
  const target = only ? 0 : Math.max(60, active.length);
  const me = (job = { cancel: false, text: "" });
  changed("head");
  let prev = await grab(f0);
  // the speed of each point (pixels per frame) guesses where it is next
  const vel = new Map<string, [number, number]>();
  try {
    for (let f = f0; inRange(f + dir) && prev && !me.cancel; f += dir) {
      const next = await grab(f + dir);
      if (!next) break;
      const pts = active.map((p) => [p.at[f][0] * prev!.w, p.at[f][1] * prev!.h] as [number, number]);
      const res = lkTrack(prev.g, next.g, pts, 7, 0.8, active.map((p) => vel.get(p.id) ?? null));
      const still: TrackPoint[] = [];
      res.forEach((q, i) => {
        const p = active[i];
        if (!q) return void vel.delete(p.id);
        p.at[f + dir] = [q[0] / next.w, q[1] / next.h];
        vel.set(p.id, [q[0] - pts[i][0], q[1] - pts[i][1]]);
        still.push(p);
      });
      active = still;
      // new points where the old ones were lost
      if (target && active.length < target * 0.7) {
        const taken = active.map((p) => [p.at[f + dir][0] * next.w, p.at[f + dir][1] * next.h] as [number, number]);
        for (const [x, y] of corners(next.g[0], target - active.length, next.w / 45, taken)) {
          const np: TrackPoint = { id: newId(), at: { [f + dir]: [x / next.w, y / next.h] } };
          d.points.push(np);
          active.push(np);
        }
      }
      prev = next;
      me.text = t("m3.trk.following", { f: f + dir, n: active.length });
      if ((f + dir) % 3 === 0 || !inRange(f + 2 * dir)) setFrame(f + dir);
      else changed("head");
      if (!active.length) break;
      await new Promise((r) => setTimeout(r, 0));
    }
  } finally {
    job = null;
    // points seen in one frame only are of no use
    d.points = d.points.filter((p) => Object.keys(p.at).length > 1 || p.manual);
    commit(b, t(dir > 0 ? "m3.trk.forward" : "m3.trk.back"));
    changed("scene", "head");
  }
}

/** The camera object the solve drives (made when there is none). */
function trackCamera(): Obj3 {
  const d = data();
  let o = byId(E.s, d.cam);
  if (!o?.cam) {
    o = cameraObj(t("m3.trk.camName"));
    E.s.objs.push(o);
    d.cam = o.id;
  }
  E.s.cam = o.id;
  return o;
}

/** Euler angles (degrees, XYZ) of a camera-to-world turn, close to `prev` (no jumps of 360°). */
function eulerOf(rot: number[], prev: number[] | null): number[] {
  const m = new THREE.Matrix4().set(rot[0], rot[1], rot[2], 0, rot[3], rot[4], rot[5], 0, rot[6], rot[7], rot[8], 0, 0, 0, 0, 1);
  const e = new THREE.Euler().setFromRotationMatrix(m, "XYZ");
  const v = [e.x / DEG, e.y / DEG, e.z / DEG];
  if (prev) for (let k = 0; k < 3; k++) v[k] += Math.round((prev[k] - v[k]) / 360) * 360;
  return v;
}
function rotOf(euler: number[]): number[] {
  const m = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(euler[0] * DEG, euler[1] * DEG, euler[2] * DEG, "XYZ"));
  const e = m.elements;
  return [e[0], e[4], e[8], e[1], e[5], e[9], e[2], e[6], e[10]];
}

/** Writes the camera's place for each frame as keys (linear, every frame). */
function writeCamera(o: Obj3, frames: Map<number, { pos: number[]; rot: number[] }>) {
  E.s.tracks = E.s.tracks.filter((tr) => !(tr.obj === o.id && (tr.prop === "pos" || tr.prop === "rot")));
  const pos: Track = { obj: o.id, prop: "pos", keys: [] },
    rot: Track = { obj: o.id, prop: "rot", keys: [] };
  E.s.tracks.push(pos, rot);
  let prev: number[] | null = null;
  for (const f of [...frames.keys()].sort((a, b) => a - b)) {
    const c = frames.get(f)!;
    const e = eulerOf(c.rot, prev);
    prev = e;
    setKey(pos, f, c.pos, "linear");
    setKey(rot, f, e, "linear");
  }
}

/** The solved camera's frames as they are in the scene (from its keys). */
function cameraFrames(o: Obj3): Map<number, { pos: number[]; rot: number[] }> {
  const out = new Map<number, { pos: number[]; rot: number[] }>();
  const pt = trackOf(E.s.tracks, o.id, "pos"),
    rt = trackOf(E.s.tracks, o.id, "rot");
  if (!pt || !rt) return out;
  const rk = new Map(rt.keys.map((k) => [k.f, k.v]));
  for (const k of pt.keys) {
    const r = rk.get(k.f);
    if (r) out.set(k.f, { pos: k.v.slice(), rot: rotOf(r) });
  }
  return out;
}

/** Moves the solved camera and points together (setting the floor, the origin or the scale). */
function reorient(T: Sim3, label: I18nKey) {
  const d = data();
  const o = byId(E.s, d.cam);
  if (!o) return;
  const b = snap();
  const frames = cameraFrames(o);
  const moved = new Map([...frames].map(([f, c]) => [f, moveCamera(c.pos, c.rot, T)]));
  writeCamera(o, moved);
  for (const p of d.points) if (p.p) p.p = placePoint(p.p, T) as [number, number, number];
  applyFrame(E.s, E.s.frame);
  commit(b, t(label));
  changed("scene", "panels", "timeline");
}

/** Solves the camera from the followed points and puts it in the scene. */
async function solve() {
  if (job) return;
  const d = data();
  const src = plateSource(E.s.plate);
  if (!src) return toast(t("m3.trk.noPlate"), "error");
  const [vw, vh] = src.size;
  if (!vw) return toast(t("m3.trk.noPlate"), "error");
  const k = Math.min(1, WORK_W / vw);
  const w = Math.round(vw * k),
    hh = Math.round(vh * k);
  const use = d.points.filter((p) => Object.keys(p.at).length >= 5);
  if (use.length < 8) return toast(t("m3.trk.tooFew"), "error");
  const tracks: TrackIn[] = use.map((p) => ({ at: new Map(Object.entries(p.at).map(([f, q]) => [+f, [q[0] * w, q[1] * hh] as [number, number]])) }));
  const me = (job = { cancel: false, text: t("m3.trk.solving") });
  changed("head");
  try {
    const sol = await solveCamera(
      tracks,
      w,
      hh,
      d.focal > 0 ? (d.focal / 36) * w : 0,
      d.tripod,
      async (_, text) => {
        me.text = `${t("m3.trk.solving")} ${text}`;
        changed("head");
        await new Promise((r) => setTimeout(r, 0));
      },
      { fitK1: !!d.lens },
    );
    if (me.cancel) return;
    if (!sol) return toast(t("m3.trk.failed"), "error");
    const b = snap();
    const T = autoOrient(sol, 1.6, d.tripod);
    const o = trackCamera();
    const frames = new Map([...sol.cams].map(([f, P]) => [f, placeCamera(P, T)]));
    writeCamera(o, frames);
    // the lens: the vertical field of view of the solved focal length
    o.cam!.fov = (2 * Math.atan(hh / 2 / sol.focal)) / DEG;
    o.cam!.near = 0.05;
    use.forEach((p, i) => {
      const X = sol.pts[i];
      p.p = X ? (placePoint(X, T) as [number, number, number]) : undefined;
      p.err = sol.errs[i] !== null ? (sol.errs[i]! * vw) / w : undefined;
    });
    for (const p of d.points) if (!use.includes(p)) (p.p = undefined), (p.err = undefined);
    d.err = (sol.err * vw) / w;
    d.fw = sol.focal / w;
    d.k1 = d.lens && Math.abs(sol.k1) > 1e-4 ? Math.round(sol.k1 * 1e4) / 1e4 : undefined;
    const frs = [...sol.cams.keys()];
    d.from = Math.min(...frs);
    d.to = Math.max(...frs);
    if (d.focal <= 0) d.focalFound = Math.round(((sol.focal / w) * 36) * 10) / 10;
    applyFrame(E.s, E.s.frame);
    commit(b, t("m3.trk.solve"));
    toast(t("m3.trk.solved", { err: d.err.toFixed(2), n: frs.length }));
    changed("scene", "panels", "timeline", "outliner");
  } finally {
    job = null;
    changed("head");
  }
}

const picked = () => data().points.filter((p) => sel.has(p.id) && p.p);

function floorCmd() {
  const ps = picked();
  if (ps.length < 3) return toast(t("m3.trk.pick3"), "error");
  const o = byId(E.s, data().cam);
  const cp = o ? cameraFrames(o).get(E.s.frame)?.pos ?? o.pos : [0, 2, 0];
  const T = floorFrom(ps.map((p) => p.p!), cp);
  if (T) reorient(T, "m3.trk.floor");
}
function originCmd() {
  const ps = picked();
  if (ps.length !== 1) return toast(t("m3.trk.pick1"), "error");
  const p = ps[0].p!;
  reorient({ s: 1, M: [1, 0, 0, 0, 1, 0, 0, 0, 1], o: [-p[0], -p[1], -p[2]] }, "m3.trk.origin");
}
/** Puts the selected objects on the picked points (their middle): standing where the shot has them. */
function standCmd() {
  const ps = picked();
  if (!ps.length) return toast(t("m3.trk.pick1"), "error");
  const ids = E.sel.filter((id) => id !== data().cam);
  if (!ids.length) return toast(t("m3.selectFirst"), "error");
  const p = [0, 1, 2].map((k) => ps.reduce((a, q) => a + q.p![k], 0) / ps.length) as [number, number, number];
  const b = snap();
  standOn(E.s, ids, p);
  commit(b, t("m3.trk.standOn"));
  changed("scene", "panels");
}
async function scaleCmd() {
  const ps = picked();
  if (ps.length !== 2) return toast(t("m3.trk.pick2"), "error");
  const [a, b] = [ps[0].p!, ps[1].p!];
  const now = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  const v = await askName(t("m3.trk.scaleAsk"), now.toFixed(3), t("dlg.ok"), t("dlg.cancel"));
  const want = v ? parseFloat(v.replace(",", ".")) : NaN;
  if (!(want > 0) || !(now > 0)) return;
  const s = want / now;
  reorient({ s, M: [1, 0, 0, 0, 1, 0, 0, 0, 1], o: [0, 0, 0] }, "m3.trk.scale");
}
function autoOrientCmd() {
  // the floor again from all the points (as right after the solve)
  const d = data();
  const pts = d.points.filter((p) => p.p);
  if (pts.length < 3) return;
  const o = byId(E.s, d.cam);
  const cp = o ? cameraFrames(o).get(d.from ?? E.s.start)?.pos ?? o.pos : [0, 2, 0];
  const T = floorFrom(pts.map((p) => p.p!), cp);
  if (T) reorient(T, "m3.trk.floor");
}

function deletePicked() {
  if (!sel.size) return;
  const b = snap();
  const d = data();
  d.points = d.points.filter((p) => !sel.has(p.id));
  sel.clear();
  commit(b, t("m3.trk.delete"));
  changed("scene");
}
/** Drops points followed for only a few frames, or that the solve could not fit (more than `maxErr` pixels off). */
function cleanUp(maxErr = 3) {
  const b = snap();
  const d = data();
  const before = d.points.length;
  d.points = d.points.filter((p) => p.manual || (Object.keys(p.at).length >= 8 && !(p.err !== undefined && p.err > maxErr)));
  sel.clear();
  commit(b, t("m3.trk.clean"));
  toast(t("m3.trk.cleaned", { n: before - d.points.length }));
  changed("scene");
}
function clearAll() {
  const b = snap();
  data().points = [];
  sel.clear();
  commit(b, t("m3.trk.clearAll"));
  changed("scene");
}

/** The menu of the scene setup after a solve. */
function setupMenu(): MenuItem[] {
  const solved = !!data().cam && data().points.some((p) => p.p);
  return [
    { label: t("m3.trk.floor"), disabled: !solved, run: floorCmd },
    { label: t("m3.trk.origin"), disabled: !solved, run: originCmd },
    { label: t("m3.trk.scale"), disabled: !solved, run: () => void scaleCmd() },
    { label: t("m3.trk.autoFloor"), disabled: !solved, run: autoOrientCmd },
    { label: t("m3.trk.standOn"), disabled: !solved, run: standCmd },
    { sep: true },
    { label: t("m3.trk.objTrack"), run: () => void objectTrack() },
    { label: t("m3.trk.stab"), run: stabiliseDialog },
    { sep: true },
    { label: t("m3.trk.clean"), run: () => cleanUp() },
    { label: t("m3.trk.clearAll"), run: clearAll },
  ];
}

// ------------------------------------------------------------ the camera through the shot, the lens

/** The plate's picture size (source pixels) and the follow size. */
function plateSize(): { vw: number; vh: number; w: number; hh: number } | null {
  const src = plateSource(E.s.plate);
  if (!src) return null;
  const [vw, vh] = src.size;
  if (!vw || !vh) return null;
  const k = Math.min(1, WORK_W / vw);
  return { vw, vh, w: Math.round(vw * k), hh: Math.round(vh * k) };
}

/** The scene camera's lens as a share of the picture's width (the solve's, the given focal length, or its view angle). */
function focalShare(aspect: number): number {
  const d = data();
  if (d.fw) return d.fw;
  if (d.focal > 0) return d.focal / 36;
  const c = byId(E.s, E.s.cam)?.cam;
  const fov = c && !c.ortho ? c.fov : 40;
  return 1 / (2 * aspect * Math.tan((fov * DEG) / 2));
}

/** The scene camera's place in the world at each frame (the tracked one's keys, or wherever it is). */
function cameraWorlds(frames: number[]): Map<number, THREE.Matrix4> | null {
  const cam = byId(E.s, E.s.cam);
  if (!cam?.cam) return null;
  const out = new Map<number, THREE.Matrix4>();
  for (const f of frames) {
    applyFrame(E.s, f);
    out.set(f, objWorld(E.s, cam));
  }
  applyFrame(E.s, E.s.frame);
  return out;
}

/** The solver's camera axes (x right, y down, z forward) as three.js's (x right, y up, looking down −z). */
const FLIP = new THREE.Matrix4().makeScale(1, -1, -1);
const poseMatrix = (R: number[], t: number[]) => new THREE.Matrix4().set(R[0], R[1], R[2], t[0], R[3], R[4], R[5], t[1], R[6], R[7], R[8], t[2], 0, 0, 0, 1);

/** Keys for an object's place in the world at each frame (linear, every frame). */
function writeWorld(o: Obj3, frames: Map<number, THREE.Matrix4>) {
  const out = new Map<number, { pos: number[]; rot: number[] }>();
  const p = new THREE.Vector3(),
    q = new THREE.Quaternion(),
    sc = new THREE.Vector3();
  for (const [f, m] of frames) {
    m.decompose(p, q, sc);
    const r = new THREE.Matrix4().makeRotationFromQuaternion(q).elements;
    out.set(f, { pos: [p.x, p.y, p.z], rot: [r[0], r[4], r[8], r[1], r[5], r[9], r[2], r[6], r[10]] });
  }
  writeCamera(o, out);
}

/**
 * A moving thing in the shot (a car, a box in a hand): the picked points on it solved as if it stood still and the
 * camera moved, then turned into its own motion through the scene camera. An empty follows it; models parented to
 * the empty ride along.
 */
async function objectTrack() {
  if (job) return;
  const d = data();
  const ps = d.points.filter((p) => sel.has(p.id) && Object.keys(p.at).length >= 5);
  if (ps.length < 8) return toast(t("m3.trk.pick8"), "error");
  const sz = plateSize();
  if (!sz) return toast(t("m3.trk.noPlate"), "error");
  const { w, hh } = sz;
  const tracks: TrackIn[] = ps.map((p) => ({ at: new Map(Object.entries(p.at).map(([f, q]) => [+f, [q[0] * w, q[1] * hh] as [number, number]])) }));
  const me = (job = { cancel: false, text: t("m3.trk.solving") });
  changed("head");
  try {
    const sol = await solveCamera(tracks, w, hh, focalShare(w / hh) * w, false, async (_, text) => {
      me.text = `${t("m3.trk.solving")} ${text}`;
      changed("head");
      await new Promise((r) => setTimeout(r, 0));
    }, { k1: d.k1 ?? 0 });
    if (me.cancel) return;
    if (!sol) return toast(t("m3.trk.objFailed"), "error");
    const frames = [...sol.cams.keys()].sort((a, b) => a - b);
    const worlds = cameraWorlds(frames);
    if (!worlds) return toast(t("m3.trk.noCam"), "error");
    // its size: three units away at the first frame (the shot alone cannot tell)
    const P0 = sol.cams.get(frames[0])!;
    const pts = sol.pts.filter((x): x is number[] => !!x);
    const depths = pts.map((X) => P0.R[6] * X[0] + P0.R[7] * X[1] + P0.R[8] * X[2] + P0.t[2]).sort((a, b) => a - b);
    const sc = 3 / Math.max(1e-6, depths[depths.length >> 1] ?? 1);
    // object space → world at each frame
    const W = new Map<number, THREE.Matrix4>();
    for (const f of frames) {
      const P = sol.cams.get(f)!;
      W.set(f, worlds.get(f)!.clone().multiply(FLIP).multiply(poseMatrix(P.R, P.t.map((v) => v * sc))));
    }
    // its middle, upright in the world at the first frame
    const c = pts.reduce((a, X) => [a[0] + X[0] * sc, a[1] + X[1] * sc, a[2] + X[2] * sc], [0, 0, 0]).map((v) => v / Math.max(1, pts.length));
    const A = W.get(frames[0])!;
    const mid = new THREE.Vector3(...c).applyMatrix4(A);
    const fix = A.clone().invert().multiply(new THREE.Matrix4().makeTranslation(mid.x, mid.y, mid.z));
    const b = snap();
    const o = emptyObj(uniqueName(E.s, t("m3.trk.objName")));
    E.s.objs.push(o);
    writeWorld(o, new Map(frames.map((f) => [f, W.get(f)!.clone().multiply(fix)])));
    applyFrame(E.s, E.s.frame);
    E.sel = [o.id];
    E.active = o.id;
    commit(b, t("m3.trk.objTrack"));
    toast(t("m3.trk.objDone", { err: ((sol.err * sz.vw) / w).toFixed(2) }));
    changed();
  } finally {
    job = null;
    changed("head");
  }
}

// ------------------------------------------------------------ planes

const planes = (): PlaneTrack[] => (data().planes ??= []);
const activePlane = (): PlaneTrack | undefined => planes().find((p) => p.id === planeOn);
const quadOf = (pl: PlaneTrack, f: number): Quad | null => {
  const a = pl.at[f];
  return a ? [[a[0], a[1]], [a[2], a[3]], [a[4], a[5]], [a[6], a[7]]] : null;
};
const flatQuad = (q: Quad) => q.flatMap((p) => [p[0], p[1]]);

/** Four clicked corners in order round the plane: top left first, then clockwise on screen. */
function orderCorners(pts: [number, number][]): Quad {
  const cx = pts.reduce((s, p) => s + p[0], 0) / 4,
    cy = pts.reduce((s, p) => s + p[1], 0) / 4;
  const round = pts.slice().sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
  let first = 0;
  round.forEach((p, i) => {
    if (p[0] + p[1] < round[first][0] + round[first][1]) first = i;
  });
  return [0, 1, 2, 3].map((k) => round[(first + k) % 4]) as Quad;
}

function newPlane() {
  if (!E.s.plate) return toast(t("m3.trk.noPlate"), "error");
  placing = [];
  toast(t("m3.trk.planeClick"));
  changed("head");
}

function addPlaneCorner(u: number, v: number) {
  if (!placing) return;
  placing.push([u, v]);
  if (placing.length < 4) return;
  const q = orderCorners(placing);
  placing = null;
  const b = snap();
  const pl: PlaneTrack = { id: newId(), name: `${t("m3.trk.plane")} ${planes().length + 1}`, at: { [E.s.frame]: flatQuad(q) } };
  planes().push(pl);
  planeOn = pl.id;
  commit(b, t("m3.trk.planeNew"));
  changed("scene", "head");
}

/** Follows the active plane from this frame to the end of the scene (or back to its start). */
async function followPlane(dir: 1 | -1) {
  if (job) return;
  const pl = activePlane();
  if (!pl) return toast(t("m3.trk.noPlane"), "error");
  const f0 = E.s.frame;
  if (!pl.at[f0]) return toast(t("m3.trk.planeHere"), "error");
  const b = snap();
  const me = (job = { cancel: false, text: "" });
  changed("head");
  let prev = await grab(f0);
  let guess: H3 | null = null;
  let lost = false;
  try {
    for (let f = f0; inRange(f + dir) && prev && !me.cancel; f += dir) {
      const next = await grab(f + dir);
      if (!next) break;
      const q = quadOf(pl, f)!.map(([u, v]) => [u * prev!.w, v * prev!.h]) as Quad;
      const r = followQuad(prev.g, next.g, q, guess);
      if (!r) {
        lost = true;
        break;
      }
      guess = r.H;
      pl.at[f + dir] = flatQuad(r.quad.map(([x, y]) => [x / next.w, y / next.h]) as Quad);
      prev = next;
      me.text = t("m3.trk.planeFollowing", { f: f + dir, n: r.n });
      if ((f + dir) % 3 === 0 || !inRange(f + 2 * dir)) setFrame(f + dir);
      else changed("head");
      await new Promise((res) => setTimeout(res, 0));
    }
  } finally {
    job = null;
    commit(b, t("m3.trk.planeFollow"));
    if (lost) toast(t("m3.trk.planeLost", { f: E.s.frame }), "error");
    changed("scene", "head");
  }
}

/** A quad of `w`×`h` facing +z (its picture the right way up). */
function quadMesh(w: number, hh: number) {
  return { v: [-w / 2, -hh / 2, 0, w / 2, -hh / 2, 0, w / 2, hh / 2, 0, -w / 2, hh / 2, 0], f: [[0, 1, 2, 3]], uv: [[0, 0, 1, 0, 1, 1, 0, 1]] };
}

/** Makes (or moves again) the 3D plane that sits on the active plane in every frame it was followed. */
function planeTo3d() {
  const pl = activePlane();
  if (!pl) return toast(t("m3.trk.noPlane"), "error");
  const sz = plateSize();
  if (!sz) return toast(t("m3.trk.noPlate"), "error");
  const asp = sz.vw / sz.vh;
  const fw = focalShare(asp);
  const k1 = data().k1 ?? 0;
  const straight = (q: Quad): Quad => q.map(([u, v]) => undistortN([(u - 0.5) / fw, (v - 0.5) / fw / asp], k1)) as Quad;
  const frames = Object.keys(pl.at).map(Number).sort((a, b) => a - b);
  if (!frames.length) return;
  const aspect = pl.aspect ?? rectPose(straight(quadOf(pl, frames[0])!))?.aspect;
  if (!aspect || !isFinite(aspect)) return toast(t("m3.trk.planeBad"), "error");
  const worlds = cameraWorlds(frames);
  if (!worlds) return toast(t("m3.trk.noCam"), "error");
  const out = new Map<number, THREE.Matrix4>();
  for (const f of frames) {
    const r = rectPose(straight(quadOf(pl, f)!), 1, aspect);
    if (!r) continue;
    // the plane's own axes (x right, y up, facing +z) into the solver's, the camera's, then the world's
    out.set(f, worlds.get(f)!.clone().multiply(FLIP).multiply(poseMatrix(r.R, r.t)).multiply(FLIP));
  }
  if (!out.size) return toast(t("m3.trk.planeBad"), "error");
  const b = snap();
  pl.aspect = aspect;
  let o = byId(E.s, pl.obj);
  if (!o?.mesh) {
    o = meshObj(uniqueName(E.s, pl.name), quadMesh(1, 1 / aspect));
    o.mat!.doubleSided = true;
    E.s.objs.push(o);
    pl.obj = o.id;
  } else {
    o.mesh = quadMesh(1, 1 / aspect);
  }
  o.rev = Date.now();
  writeWorld(o, out);
  applyFrame(E.s, E.s.frame);
  E.sel = [o.id];
  E.active = o.id;
  commit(b, t("m3.trk.plane3d"));
  changed();
}

/** A picture on the plane's 3D card, glowing like a screen. */
async function planePicture() {
  const pl = activePlane();
  if (!pl) return toast(t("m3.trk.noPlane"), "error");
  if (!byId(E.s, pl.obj)?.mesh) planeTo3d();
  const o = byId(E.s, pl.obj);
  if (!o?.mat) return;
  const p = await open({ multiple: false, filters: [{ name: t("m3.images"), extensions: ["png", "jpg", "jpeg", "webp", "bmp"] }] });
  if (typeof p !== "string") return;
  const b = snap();
  Object.assign(o.mat, { map: p, color: "#000000", emissive: "#ffffff", emit: 1, emitMap: true, rough: 0.35 });
  commit(b, t("m3.trk.planePic"));
  changed();
}

function deletePlane() {
  const pl = activePlane();
  if (!pl) return;
  const b = snap();
  data().planes = planes().filter((p) => p !== pl);
  planeOn = null;
  commit(b, t("m3.trk.planeDel"));
  changed("scene", "head");
}

function planeMenu(): MenuItem[] {
  const pl = activePlane();
  return [
    { label: t("m3.trk.planeNew"), run: newPlane },
    ...(planes().length ? [{ sep: true } as MenuItem] : []),
    ...planes().map((p) => ({ label: `${p.id === planeOn ? "● " : ""}${p.name}`, run: () => ((planeOn = p.id), changed("head")) })),
    { sep: true },
    { label: t("m3.trk.forward"), disabled: !pl, run: () => void followPlane(1) },
    { label: t("m3.trk.back"), disabled: !pl, run: () => void followPlane(-1) },
    { label: t("m3.trk.plane3d"), disabled: !pl, run: planeTo3d },
    { label: t("m3.trk.planePic"), disabled: !pl, run: () => void planePicture() },
    { label: t("m3.trk.planeDel"), disabled: !pl, run: deletePlane },
  ];
}

// ------------------------------------------------------------ stabilising the plate's clip

/** Steadies the plate's clip on the timeline from the followed points: its place, turn and size keyed per frame. */
function stabiliseDialog() {
  const pl = E.s.plate;
  const c = pl?.clipId ? S.project.clips.find((x) => x.id === pl.clipId) : undefined;
  if (!pl || !c) return toast(t("m3.trk.stabNoClip"), "error");
  const d = data();
  const sz = plateSize();
  if (!sz) return toast(t("m3.trk.noPlate"), "error");
  const smooth = h("input", { class: "inp sm", type: "number", min: 0, max: 200, step: 1, value: 15 }) as HTMLInputElement;
  const turn = h("input", { type: "checkbox", class: "chk", checked: true }) as HTMLInputElement;
  const size = h("input", { type: "checkbox", class: "chk" }) as HTMLInputElement;
  const zoom = h("input", { type: "checkbox", class: "chk", checked: true }) as HTMLInputElement;
  const body = h(
    "div",
    { class: "s3-tiform" },
    h("label", { class: "field" }, h("span", { class: "flabel" }, t("m3.trk.stabSmooth")), smooth),
    h("p", { class: "s3-hint" }, t("m3.trk.stabSmoothTip")),
    h("label", { class: "s3-trklbl" }, turn, t("m3.trk.stabTurn")),
    h("label", { class: "s3-trklbl" }, size, t("m3.trk.stabSize")),
    h("label", { class: "s3-trklbl" }, zoom, t("m3.trk.stabZoom")),
  );
  for (const i of [smooth]) i.addEventListener("keydown", (e) => e.stopPropagation());
  const dlg = dialog(t("m3.trk.stab"), body, [
    h("button", { class: "btn", disabled: !pl.stab, onclick: () => (unstabilise(), dlg.close()) }, t("m3.trk.stabOff")),
    h("button", { class: "btn", onclick: () => dlg.close() }, t("dlg.cancel")),
    h(
      "button",
      {
        class: "btn primary",
        onclick: () => {
          const n = applyStabilise({ smooth: Math.max(0, +smooth.value || 0), turn: turn.checked, size: size.checked }, zoom.checked, sz);
          if (n) dlg.close();
        },
      },
      t("m3.trk.stabApply"),
    ),
  ]);
  void d;
}

type ClipT = (typeof S.project.clips)[number];
const stabClip = (): ClipT | undefined => S.project.clips.find((x) => x.id === E.s.plate?.clipId);

/** The clip's own place before any stabilising (kept in the plate, so applying again starts from it). */
function clipBase(c: ClipT) {
  const pl = E.s.plate!;
  if (pl.stab?.clipId === c.id) return pl.stab;
  const seq = S.project.seq;
  const v = (n: "position" | "scale" | "scaleWidth" | "rotation", def: number[]) => {
    const p = c.props[n];
    return p ? (p.anim && p.keys.length ? p.keys[0].v : p.v) : def;
  };
  const scale = v("scale", [100])[0];
  return { clipId: c.id, pos: v("position", [seq.width / 2, seq.height / 2]).slice(), scale, scaleW: v("scaleWidth", [scale])[0], rot: v("rotation", [0])[0], anim: { position: !!c.props.position?.anim, scale: !!c.props.scale?.anim, scaleWidth: !!c.props.scaleWidth?.anim, rotation: !!c.props.rotation?.anim } };
}

function applyStabilise(opts: { smooth: number; turn: boolean; size: boolean }, autoZoom: boolean, sz: { vw: number; vh: number }): number {
  const c = stabClip();
  if (!c) return toast(t("m3.trk.stabNoClip"), "error"), 0;
  const d = data();
  const { vw, vh } = sz;
  const at = d.points.map((p) => new Map(Object.entries(p.at).map(([f, q]) => [+f, [q[0] * vw, q[1] * vh] as [number, number]])));
  const frames = [...new Set(d.points.flatMap((p) => Object.keys(p.at).map(Number)))].filter(inRange).sort((a, b) => a - b);
  if (frames.length < 2) return toast(t("m3.trk.noPoints"), "error"), 0;
  const fix = stabilise(at, frames, opts);
  const z = autoZoom ? coverZoom(fix.values(), vw, vh) : 1;
  const [mw, mh] = naturalSize(c);
  const kx = mw / vw,
    ky = mh / vh;
  const base = clipBase(c);
  const fps = S.project.seq.fps;
  const b3 = snap();
  E.s.plate!.stab = base;
  commit(b3, t("m3.trk.stab"));
  editVideo(() => {
    const keys = (n: "position" | "scale" | "scaleWidth" | "rotation") => {
      const p = (c.props[n] ??= { v: [], anim: true, keys: [] });
      p.anim = true;
      p.keys = [];
      return p;
    };
    const pos = keys("position"),
      sc = keys("scale"),
      rot = keys("rotation");
    const scw = c.uniformScale === false ? keys("scaleWidth") : null;
    const s0 = base.scale / 100,
      sw0 = base.scaleW / 100,
      r0 = (base.rot * Math.PI) / 180;
    const ax = c.props.anchor ? c.props.anchor.v[0] : mw / 2,
      ay = c.props.anchor ? c.props.anchor.v[1] : mh / 2;
    for (const f of frames) {
      const m0 = fix.get(f)!;
      // in the clip's own pixels, enlarged about the middle
      const m: Sim2 = { s: m0.s * z, a: m0.a, tx: 0, ty: 0 };
      const cx = mw / 2,
        cy = mh / 2;
      const tx = m0.tx * kx,
        ty = m0.ty * ky;
      // p → c + z·(B(p) − c): B(p) = s·R·p + t
      m.tx = cx + z * (tx - cx);
      m.ty = cy + z * (ty - cy);
      // screen = P0 + s0·R0·(m(p) − A) = P0 + s0·R0·(s·R·(p − A) + m(A) − A)
      const ca = Math.cos(m.a) * m.s,
        sa = Math.sin(m.a) * m.s;
      const mAx = ca * ax - sa * ay + m.tx - ax,
        mAy = sa * ax + ca * ay + m.ty - ay;
      const c0 = Math.cos(r0),
        sn0 = Math.sin(r0);
      const px = base.pos[0] + s0 * (c0 * mAx - sn0 * mAy),
        py = base.pos[1] + s0 * (sn0 * mAx + c0 * mAy);
      const local = plateTime(E.s, f) / (c.speed || 1);
      const tk = Math.round(local * fps * 1000) / (fps * 1000);
      const key = (v: number[]) => ({ id: newId(), t: tk, v, interp: "linear" as const });
      pos.keys.push(key([px, py]));
      sc.keys.push(key([base.scale * m.s]));
      scw?.keys.push(key([base.scaleW * m.s]));
      rot.keys.push(key([base.rot + (m.a * 180) / Math.PI]));
      void sw0;
    }
  });
  toast(t("m3.trk.stabDone", { n: frames.length, z: Math.round((z - 1) * 100) }));
  return frames.length;
}

/** Takes the stabilising off the plate's clip: its own place back. */
function unstabilise() {
  const c = stabClip();
  const st = E.s.plate?.stab;
  if (!c || !st || st.clipId !== c.id) return;
  editVideo(() => {
    const put = (n: "position" | "scale" | "scaleWidth" | "rotation", v: number[]) => {
      const p = (c.props[n] ??= { v: [], anim: false, keys: [] });
      p.v = v;
      p.anim = false;
      p.keys = [];
    };
    put("position", st.pos);
    put("scale", [st.scale]);
    if (c.props.scaleWidth) put("scaleWidth", [st.scaleW]);
    put("rotation", [st.rot]);
  });
  const b = snap();
  delete E.s.plate!.stab;
  commit(b, t("m3.trk.stabOff"));
  toast(t("m3.trk.stabOff"));
}

// ------------------------------------------------------------ the panel

export function buildTrackEditor(close: () => void): HTMLElement & { render: () => void } {
  const cv = h("canvas", { class: "s3-uvcv", tabIndex: 0 }) as HTMLCanvasElement;
  const status = h("span", { class: "s3-trkinfo" });
  const btn = (label: I18nKey, tip: I18nKey, f: () => void) => h("button", { class: "btn btn-sm", title: t(tip), onclick: f }, t(label));
  const stopBtn = h("button", { class: "btn btn-sm", onclick: cancelTracking }, t("m3.trk.stop"));
  const bar = h(
    "div",
    { class: "s3-uvbar" },
    h("span", { class: "s3-uvtitle" }, t("m3.trk.title")),
    btn("m3.trk.detect", "m3.trk.detectTip", () => void detect()),
    iconButton("stepBack", t("m3.trk.back"), () => void follow(-1), "s3-tlb"),
    iconButton("stepForward", t("m3.trk.forward"), () => void follow(1), "s3-tlb"),
    btn("m3.trk.solve", "m3.trk.solveTip", () => void solve()),
    h("button", { class: "btn btn-sm", title: t("m3.trk.planeTip"), onclick: (e: MouseEvent) => showMenu(e.clientX, e.clientY, planeMenu()) }, t("m3.trk.plane")),
    h("button", { class: "btn btn-sm", title: t("m3.trk.setupTip"), onclick: (e: MouseEvent) => showMenu(e.clientX, e.clientY, setupMenu()) }, t("m3.trk.setup")),
    h("span", { class: "s3-sp" }),
    iconButton("x", t("m3.trk.close"), close, "s3-tlb"),
  );
  const focalIn = h("input", { class: "inp sm s3-trknum", type: "number", min: 0, max: 2000, step: 1, title: t("m3.trk.focalTip") }) as HTMLInputElement;
  focalIn.addEventListener("change", () => {
    const b = snap();
    data().focal = Math.max(0, +focalIn.value || 0);
    commit(b, t("m3.trk.focal"));
  });
  focalIn.addEventListener("keydown", (e) => e.stopPropagation());
  const tripodIn = h("input", { type: "checkbox", class: "chk" }) as HTMLInputElement;
  tripodIn.addEventListener("change", () => {
    const b = snap();
    data().tripod = tripodIn.checked;
    commit(b, t("m3.trk.tripod"));
  });
  const lensIn = h("input", { type: "checkbox", class: "chk" }) as HTMLInputElement;
  lensIn.addEventListener("change", () => {
    const b = snap();
    data().lens = lensIn.checked;
    commit(b, t("m3.trk.lens"));
  });
  const bendIn = h("input", { type: "checkbox", class: "chk" }) as HTMLInputElement;
  bendIn.addEventListener("change", () => {
    const b = snap();
    data().lensRender = bendIn.checked;
    commit(b, t("m3.trk.lensBend"));
    changed("scene");
  });
  const k1Out = h("span", { class: "s3-trkinfo" });
  const bar2 = h(
    "div",
    { class: "s3-uvbar s3-trkbar" },
    h("label", { class: "s3-trklbl", title: t("m3.trk.focalTip") }, t("m3.trk.focal"), focalIn, "mm"),
    h("label", { class: "s3-trklbl", title: t("m3.trk.tripodTip") }, tripodIn, t("m3.trk.tripod")),
    h("label", { class: "s3-trklbl", title: t("m3.trk.lensTip") }, lensIn, t("m3.trk.lens")),
    k1Out,
    h("label", { class: "s3-trklbl", title: t("m3.trk.lensBendTip") }, bendIn, t("m3.trk.lensBend")),
    h("span", { class: "s3-sp" }),
    stopBtn,
    status,
  );
  const el = h("div", { class: "s3-uv s3-trk" }, bar, bar2, h("div", { class: "s3-uvwrap" }, cv)) as unknown as HTMLElement & { render: () => void };

  let pic: HTMLCanvasElement | null = null;
  let picKey = "";
  let picLoading = "";
  const disp = document.createElement("canvas");
  const loadPic = () => {
    const src = plateSource(E.s.plate);
    if (!src) return (pic = null);
    const key = `${src.url}|${E.s.frame}`;
    if (key === picKey || key === picLoading) return;
    picLoading = key;
    src
      .frame(plateTime(E.s, E.s.frame), 1600, disp)
      .then((c) => {
        pic = c;
        picKey = key;
        if (picLoading === key) picLoading = "";
        draw();
      })
      .catch(() => (picLoading = ""));
  };

  const fit = () => {
    const w = cv.clientWidth,
      hh = cv.clientHeight;
    const pw = pic?.width ?? 16,
      ph = pic?.height ?? 9;
    const s = Math.min((w - 16) / pw, (hh - 16) / ph);
    view = { x: (w - pw * s) / 2, y: (hh - ph * s) / 2, s };
    draw();
  };
  // picture 0…1 to canvas pixels and back
  const toPx = (u: number, v: number): [number, number] => [view.x + u * (pic?.width ?? 16) * view.s, view.y + v * (pic?.height ?? 9) * view.s];
  const toUv = (x: number, y: number): [number, number] => [(x - view.x) / ((pic?.width ?? 16) * view.s), (y - view.y) / ((pic?.height ?? 9) * view.s)];

  const errColor = (p: TrackPoint) => (p.err === undefined ? "#ffb02e" : p.err < 1 ? "#4ade80" : p.err < 3 ? "#facc15" : "#f87171");

  function draw() {
    const dpr = devicePixelRatio || 1;
    const w = cv.clientWidth,
      hh = cv.clientHeight;
    if (!w || !hh) return;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(hh * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(hh * dpr);
    }
    if (!view.s && pic) return fit();
    const g = cv.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = "#1e1f22";
    g.fillRect(0, 0, w, hh);
    if (!E.s.plate) {
      g.fillStyle = "rgba(255,255,255,0.7)";
      g.font = "12px Inter, sans-serif";
      g.textAlign = "center";
      wrapText(g, t("m3.trk.needPlate"), w / 2, hh / 2 - 10, w - 40);
      return;
    }
    if (pic) {
      const [x0, y0] = toPx(0, 0),
        [x1, y1] = toPx(1, 1);
      g.drawImage(pic, x0, y0, x1 - x0, y1 - y0);
    }
    const f = E.s.frame;
    const d = data();
    // trails over the last frames, then the markers
    for (const p of d.points) {
      const q = p.at[f];
      if (!q) continue;
      g.strokeStyle = "rgba(255,90,60,0.7)";
      g.lineWidth = 1;
      g.beginPath();
      let first = true;
      for (let k = f - 12; k <= f; k++) {
        const a = p.at[k];
        if (!a) {
          first = true;
          continue;
        }
        const [x, y] = toPx(a[0], a[1]);
        if (first) g.moveTo(x, y);
        else g.lineTo(x, y);
        first = false;
      }
      g.stroke();
    }
    for (const p of d.points) {
      const q = p.at[f];
      if (!q) continue;
      const [x, y] = toPx(q[0], q[1]);
      const on = sel.has(p.id);
      g.strokeStyle = on ? "#ff9a1f" : errColor(p);
      g.lineWidth = on ? 2 : 1.25;
      const r = on ? 6 : 4;
      g.strokeRect(x - r + 0.5, y - r + 0.5, r * 2, r * 2);
      if (p.manual) {
        g.beginPath();
        g.moveTo(x - r - 3, y);
        g.lineTo(x + r + 3, y);
        g.moveTo(x, y - r - 3);
        g.lineTo(x, y + r + 3);
        g.stroke();
      }
    }
    // planes: their corners at this frame (the active one with handles), and the corners of a new one so far
    for (const pl of planes()) {
      const q = quadOf(pl, f);
      if (!q) continue;
      const on = pl.id === planeOn;
      const px = q.map(([u, v]) => toPx(u, v));
      g.strokeStyle = on ? "#ff9a1f" : "rgba(90,200,255,0.85)";
      g.lineWidth = on ? 2 : 1.25;
      g.beginPath();
      px.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
      g.closePath();
      g.stroke();
      g.globalAlpha = 0.35;
      g.beginPath();
      g.moveTo(px[0][0], px[0][1]);
      g.lineTo(px[2][0], px[2][1]);
      g.moveTo(px[1][0], px[1][1]);
      g.lineTo(px[3][0], px[3][1]);
      g.stroke();
      g.globalAlpha = 1;
      if (on) {
        g.fillStyle = "#ff9a1f";
        for (const [x, y] of px) g.fillRect(x - 4, y - 4, 8, 8);
        const [mx, my] = mid(px);
        g.beginPath();
        g.arc(mx, my, 5, 0, Math.PI * 2);
        g.stroke();
      }
      g.fillStyle = on ? "#ff9a1f" : "rgba(90,200,255,0.9)";
      g.font = "11px Inter, sans-serif";
      g.textAlign = "left";
      g.fillText(pl.name, px[0][0] + 4, px[0][1] - 6);
    }
    if (placing) {
      g.strokeStyle = g.fillStyle = "#ff9a1f";
      g.lineWidth = 1.5;
      g.beginPath();
      placing.forEach(([u, v], i) => {
        const [x, y] = toPx(u, v);
        if (i) g.lineTo(x, y);
        else g.moveTo(x, y);
      });
      g.stroke();
      for (const [u, v] of placing) {
        const [x, y] = toPx(u, v);
        g.fillRect(x - 4, y - 4, 8, 8);
      }
    }
    // the solved points seen through the solved camera at this frame, as small dots
    const o = byId(E.s, d.cam);
    if (o?.cam && pic && d.points.some((p) => p.p)) {
      const cam = cameraFrames(o).get(f);
      if (cam) {
        const R = cam.rot,
          c = cam.pos;
        const ty = Math.tan((o.cam.fov * DEG) / 2),
          tx = ty * (pic.width / pic.height);
        g.fillStyle = "rgba(80,200,255,0.9)";
        for (const p of d.points) {
          if (!p.p) continue;
          const v = [p.p[0] - c[0], p.p[1] - c[1], p.p[2] - c[2]];
          // world to camera (three axes: x right, y up, looking down −z): Rᵀ·v
          const cx = R[0] * v[0] + R[3] * v[1] + R[6] * v[2],
            cy = R[1] * v[0] + R[4] * v[1] + R[7] * v[2],
            cz = R[2] * v[0] + R[5] * v[1] + R[8] * v[2];
          if (cz >= -1e-6) continue;
          // through the lens: its bend on the view (normalised by the focal length)
          const [qx, qy] = distortN([cx / -cz / ty, cy / -cz / ty], d.k1 ?? 0);
          const u = 0.5 + (qx * ty) / tx / 2,
            vv = 0.5 - qy / 2;
          const [x, y] = toPx(u, vv);
          g.fillRect(x - 1.5, y - 1.5, 3, 3);
        }
      }
    }
  }

  const nearest = (x: number, y: number): TrackPoint | null => {
    let best: TrackPoint | null = null,
      bd = 10;
    for (const p of data().points) {
      const q = p.at[E.s.frame];
      if (!q) continue;
      const [px, py] = toPx(q[0], q[1]);
      const dd = Math.hypot(px - x, py - y);
      if (dd < bd) (bd = dd), (best = p);
    }
    return best;
  };

  let drag: { p: TrackPoint; before: ReturnType<typeof snap>; moved: boolean } | null = null;
  let pan: { x: number; y: number; vx: number; vy: number } | null = null;
  // a plane's corner (0…3) or all of it (4) being dragged at this frame
  let qdrag: { pl: PlaneTrack; k: number; at: [number, number]; start: number[]; before: ReturnType<typeof snap>; moved: boolean } | null = null;
  cv.addEventListener("pointerdown", (e) => {
    cv.focus();
    const r = cv.getBoundingClientRect();
    const x = e.clientX - r.left,
      y = e.clientY - r.top;
    if (e.button === 1 || (e.button === 0 && e.altKey)) {
      pan = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y };
      cv.setPointerCapture(e.pointerId);
      return;
    }
    if (e.button === 2 && placing) {
      placing = null;
      draw();
      return;
    }
    if (e.button !== 0 || job || !E.s.plate) return;
    if (placing) {
      const [u, v] = toUv(x, y);
      addPlaneCorner(Math.min(1, Math.max(0, u)), Math.min(1, Math.max(0, v)));
      draw();
      return;
    }
    // a plane's handles: the active one's first, then any plane's corner makes it active
    const hit = planeHandle(x, y);
    if (hit) {
      planeOn = hit.pl.id;
      qdrag = { pl: hit.pl, k: hit.k, at: toUv(x, y), start: hit.pl.at[E.s.frame].slice(), before: snap(), moved: false };
      cv.setPointerCapture(e.pointerId);
      draw();
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      // a point placed by hand
      const [u, v] = toUv(x, y);
      if (u < 0 || v < 0 || u > 1 || v > 1) return;
      const b = snap();
      const p: TrackPoint = { id: newId(), at: { [E.s.frame]: [u, v] }, manual: true };
      data().points.push(p);
      sel.clear();
      sel.add(p.id);
      commit(b, t("m3.trk.add"));
      changed("scene");
      return;
    }
    const p = nearest(x, y);
    if (!e.shiftKey) sel.clear();
    if (p) {
      if (e.shiftKey && sel.has(p.id)) sel.delete(p.id);
      else sel.add(p.id);
      drag = { p, before: snap(), moved: false };
      cv.setPointerCapture(e.pointerId);
    }
    draw();
  });
  cv.addEventListener("pointermove", (e) => {
    if (pan) {
      view.x = pan.vx + e.clientX - pan.x;
      view.y = pan.vy + e.clientY - pan.y;
      return draw();
    }
    if (qdrag) {
      const r = cv.getBoundingClientRect();
      const [u, v] = toUv(e.clientX - r.left, e.clientY - r.top);
      const du = u - qdrag.at[0],
        dv = v - qdrag.at[1];
      const a = qdrag.start.slice();
      for (let k = 0; k < 4; k++)
        if (qdrag.k === 4 || qdrag.k === k) {
          a[k * 2] += du;
          a[k * 2 + 1] += dv;
        }
      qdrag.pl.at[E.s.frame] = a;
      qdrag.moved = true;
      return draw();
    }
    if (!drag) return;
    const r = cv.getBoundingClientRect();
    const [u, v] = toUv(e.clientX - r.left, e.clientY - r.top);
    drag.p.at[E.s.frame] = [Math.min(1, Math.max(0, u)), Math.min(1, Math.max(0, v))];
    drag.moved = true;
    draw();
  });
  cv.addEventListener("pointerup", () => {
    pan = null;
    if (qdrag?.moved) commit(qdrag.before, t("m3.trk.planeEdit"));
    qdrag = null;
    if (drag?.moved) commit(drag.before, t("m3.trk.move"));
    drag = null;
  });
  cv.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const r = cv.getBoundingClientRect();
      const x = e.clientX - r.left,
        y = e.clientY - r.top;
      const k = Math.exp(-e.deltaY * 0.0015);
      view.x = x - (x - view.x) * k;
      view.y = y - (y - view.y) * k;
      view.s *= k;
      draw();
    },
    { passive: false },
  );
  cv.addEventListener("pointerenter", () => (hover = true));
  cv.addEventListener("pointerleave", () => (hover = false));

  /** The plane handle under a canvas point: a corner (0…3) or the middle (4) of the active plane, or any plane's corner. */
  const planeHandle = (x: number, y: number): { pl: PlaneTrack; k: number } | null => {
    const f = E.s.frame;
    const act = activePlane();
    const list = act ? [act, ...planes().filter((p) => p !== act)] : planes();
    for (const pl of list) {
      const q = quadOf(pl, f);
      if (!q) continue;
      const px = q.map(([u, v]) => toPx(u, v));
      for (let k = 0; k < 4; k++) if (Math.hypot(px[k][0] - x, px[k][1] - y) < 9) return { pl, k };
      if (pl === act) {
        const [mx, my] = mid(px);
        if (Math.hypot(mx - x, my - y) < 9) return { pl, k: 4 };
      }
    }
    return null;
  };

  keyFn = (e: KeyboardEvent) => {
    const k = keyName(e);
    if (k === "escape" && placing) return (placing = null), draw(), true;
    if (k === "escape" && job) return cancelTracking(), true;
    if (e.ctrlKey || e.metaKey) {
      if (k === "t") return void follow(e.shiftKey ? -1 : 1), true;
      return false;
    }
    if (k === "delete" || k === "x") return deletePicked(), true;
    if (k === "home" || k === ".") return fit(), true;
    if (k === "a") {
      const all = data().points.filter((p) => p.at[E.s.frame]);
      const every = all.length && all.every((p) => sel.has(p.id));
      sel.clear();
      if (!every) all.forEach((p) => sel.add(p.id));
      draw();
      return true;
    }
    return false;
  };

  el.render = () => {
    const d = data();
    if (document.activeElement !== focalIn) focalIn.value = String(d.focal || "");
    focalIn.placeholder = d.focalFound ? `${t("m3.trk.auto")} ${d.focalFound}` : t("m3.trk.auto");
    tripodIn.checked = d.tripod;
    lensIn.checked = !!d.lens;
    bendIn.checked = d.lensRender !== false;
    bendIn.disabled = !d.k1;
    k1Out.textContent = d.k1 ? `k1 ${d.k1.toFixed(3)}` : "";
    stopBtn.style.display = job ? "" : "none";
    const n = d.points.filter((p) => p.at[E.s.frame]).length;
    status.textContent = job ? job.text : `${t("m3.trk.count", { n, all: d.points.length })}${d.err !== undefined ? ` · ${t("m3.trk.err", { e: d.err.toFixed(2) })}` : ""}`;
    for (const id of [...sel]) if (!d.points.some((p) => p.id === id)) sel.delete(id);
    loadPic();
    if (pic && !view.s) fit();
    draw();
  };
  new ResizeObserver(() => (view.s = 0, draw())).observe(cv);
  return el;
}

const mid = (px: [number, number][]): [number, number] => [(px[0][0] + px[1][0] + px[2][0] + px[3][0]) / 4, (px[0][1] + px[1][1] + px[2][1] + px[3][1]) / 4];

function wrapText(g: CanvasRenderingContext2D, s: string, x: number, y: number, max: number) {
  const words = s.split(" ");
  let line = "";
  for (const w of words) {
    const tryLine = line ? `${line} ${w}` : w;
    if (g.measureText(tryLine).width > max && line) {
      g.fillText(line, x, y);
      line = w;
      y += 16;
    } else line = tryLine;
  }
  if (line) g.fillText(line, x, y);
}

let hover = false;
let keyFn: ((e: KeyboardEvent) => boolean) | null = null;
/** Keys for the tracking panel while the mouse is over it (Esc stops following anywhere). */
export const trackKey = (e: KeyboardEvent) => (keyFn && (hover || (job && keyName(e) === "escape")) ? keyFn(e) : false);
