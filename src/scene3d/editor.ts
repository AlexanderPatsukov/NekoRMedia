// The 3D tab: a modelling, animation and rendering workspace. Object mode moves whole objects; edit mode works on a
// mesh's vertices, edges and faces. G / R / S move, rotate and scale with the mouse (X / Y / Z lock an axis, a typed
// number gives the exact amount); the Move / Rotate / Scale tools show handles instead. Renders go to a file, to the
// Paint tab or onto the video timeline. Every key has a menu entry, and F3 finds any command by name.
// Sculpt mode shapes a mesh with brushes; armatures are built in their edit mode, posed in pose mode and bend the
// meshes bound to them (weights from Ctrl+P, touched up in weight paint). U unwraps UVs; the UV editor sits beside
// the view in edit mode.
import * as THREE from "three";
import { acceleratedRaycast, computeBoundsTree, disposeBoundsTree } from "three-mesh-bvh";
import { api } from "../backend";
import { keyName, numberChar } from "../keymap";
import { t, type I18nKey } from "../i18n";
import { workDir } from "../paint/io";
import { dialog, field, h, icon, iconButton, scrub, select, showMenu, toast, type IconName, type MenuItem } from "../ui";
import {
  bounds,
  clone,
  deleteEdges,
  deleteFaces,
  deleteVerts,
  edgeLoop,
  edges,
  extrudeEdges,
  extrudeFaces,
  faceCenter,
  faceNormal,
  facesOf,
  fill,
  flipFaces,
  insetFaces,
  linked,
  loopCut,
  edgeRing,
  mergeByDistance,
  mergeVerts,
  vcount,
  vget,
  vset,
  bevelEdges,
  catmullClark,
  groupKeys,
  VG,
  type MeshData,
  type V3,
} from "./mesh";
import {
  applySim,
  armatureObj,
  byId,
  defaultBody,
  defaultField,
  defaultParticles,
  type FieldType,
  cameraObj,
  childrenOf,
  emptyObj,
  finalMesh,
  isUnder,
  lightObj,
  lookAt,
  meshObj,
  newId,
  primitiveMesh,
  uniqueName,
  type LightType,
  type Modifier,
  type Obj3,
  type Primitive,
  type Scene3,
} from "./model";
import type { ImportedClip } from "./rigimport";
import { exportCache, exportModel, importModel, MODEL_EXT, pickModels, pickScene, readScene, readSimCache, writeScene, writeSimCache } from "./io";
import { openFolderTextures } from "./texfolder";
import { livePlace, liveRender, quickInsert, renderAnim, renderImage, showWorkspace } from "./output";
import { setVgPaint } from "./vgui";
import { beginMultires, endMultires, multiresSwapped } from "./multires";
import { defaultMeta, type MetaData } from "./meta";
import { buildOutliner, buildProps, selectObj, setApplyModifierFn, setParentFn, setPhysActions, setProbeActions, setRenderActions, showPropsTab } from "./panels";
import { activeObj, autoKeyAfter, canRedo, canUndo, changed, commit, E, freshScene, insertKeys, modeFits, nextRev, onChange, onEdit, redo, restoreSnap, selObjs, setFrame, setScene, snap, undo, undoTop, type Mode, type Tool } from "./state";
import { Live } from "./live";
import { checkQueue, queueAdd, queueWindow } from "./queueui";
import { autoWeights, boneName, canonJoint, deleteBones, jointPos, joints, newBone, poseMatrices, restPose, setJoint, setPoseFrom } from "./rig";
import { brush, lastStrokeTopo, SCULPT_TOOLS, strokeBegin, strokeEnd, strokeMove, stroking, WEIGHT_TOOLS, type SculptTool, type WeightTool } from "./sculpt";
import { quadRemeshObj, retopoSnap, voxelRemeshObj } from "./topoui";
import { buildUvEditor, markSeamCmd, setUvHooks, setUvPaint, showUvMenu, uvKey } from "./uvedit";
import { textureMenu } from "./texswap";
import { viewPlate, viewPlateKey } from "./plate";
import { buildTrackEditor, trackKey } from "./trackedit";
import { titleDialog } from "./titles";
import { defaultText, rebuildText } from "./text3d";
import { knifeApply, type KnifePt } from "./knife";
import { latticeMesh, onModPicture } from "./mods";
import { baseWorld, objWorld } from "./cons";
import { beginShapeEdit, editingShape, endShapeEdit } from "./shapes";
import { bridgeLoops, dissolveFaces, dissolveSelectedEdges, dissolveVerts, subdivideFaces } from "./meshops";
import { buildNodeEditor, nodesHover } from "./nodeedit";
import { buildCompEditor } from "./compedit";
import { gpBusy, gpObj, gpPointerDown, gpPointerMove, gpPointerUp } from "./gpdraw";
import { gpToolBar, newLineArt } from "./gpui";
import { newGP } from "./gpencil";
import { bakeBodies, clearBodyCache, hasBodies, onPhysicsReady } from "./sim";
import { clearParticleCaches, particlesAt } from "./particles";
import { clearHairCaches, hairAt } from "./hairdyn";
import { connectBodies, fractureCmd, ropeCmd } from "./physui";
import { startAhead, wake as wakeAhead } from "./ahead";
import { defaultViz, ghostObjects, motionPaths, onionGhosts, pathObjects, tweenPose, type Path, type Tween } from "./animtools";
import { clearClothCaches, clothAt } from "./cloth";
import { texStrokeMove, texStroking } from "./texpaint";
import { beginViewStroke, drawTexOverlay, endViewStroke, layersPanel, texBarParts, texPointerDown, texPointerMove, texPointerUp, TX } from "./texui";
import { lensOf } from "./lens";
import { instancesOf, isGen, realise } from "./geonodes";
import { clearFluidCaches, liquidAt, smokeAt } from "./fluid";
import { addInstance, collectionMenu, libraryDialog, newCollectionCmd } from "./assets";
import { paintBrush } from "../paint/editor";
import { smartProject, uvOverlap } from "./uv";
import { buildTimeline, jumpKey, keyMenu, play } from "./timeline";
import { Viewport, type SelMode } from "./view";
import type { BoneLook, Shading } from "./build";

// fast ray tests on big meshes (picking, hidden vertices)
THREE.BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
THREE.BufferGeometry.prototype.disposeBoundsTree = disposeBoundsTree;
THREE.Mesh.prototype.raycast = acceleratedRaycast;

const DEG = Math.PI / 180;
let root: HTMLElement;
let view: Viewport;
/** the live timeline clip (rendered again after each change) */
let live: Live;
/** the render queue looked at (once a session) */
let queueChecked = false;
let aheadStarted = false;
let ov: HTMLCanvasElement;
let infoEl: HTMLElement;
let hintEl: HTMLElement;
let headEl: HTMLElement;
let toolsEl: HTMLElement;
let toolHdr: HTMLElement;
/** the texture layers panel over the view */
let layersEl: HTMLElement;
let active = false;
let built = false;
const mouse = { x: 0, y: 0, in: false };

export const active3D = () => active;
export const dirty3D = () => built && E.dirty;

// ------------------------------------------------------------ world maths

function localMatrix(o: Obj3): THREE.Matrix4 {
  const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(o.rot[0] * DEG, o.rot[1] * DEG, o.rot[2] * DEG, "XYZ"));
  return new THREE.Matrix4().compose(new THREE.Vector3(...o.pos), q, new THREE.Vector3(...o.scl));
}

/** Where the object is in the world (with its parents' and its own constraints). */
const worldMatrix = (o: Obj3): THREE.Matrix4 => objWorld(E.s, o);

function setWorldMatrix(o: Obj3, w: THREE.Matrix4) {
  const p = byId(E.s, o.parent);
  const local = p ? worldMatrix(p).invert().multiply(w) : w.clone();
  const pos = new THREE.Vector3(),
    q = new THREE.Quaternion(),
    s = new THREE.Vector3();
  local.decompose(pos, q, s);
  const e = new THREE.Euler().setFromQuaternion(q, "XYZ");
  // keep the angle nearest to the old one (so rotations keep counting past 180°)
  const near = (a: number, old: number) => a + Math.round((old - a) / 360) * 360;
  o.pos = [pos.x, pos.y, pos.z];
  o.rot = [near(e.x / DEG, o.rot[0]), near(e.y / DEG, o.rot[1]), near(e.z / DEG, o.rot[2])];
  o.scl = [s.x, s.y, s.z];
}

const v3 = (p: V3) => new THREE.Vector3(p[0], p[1], p[2]);

/** Selected objects without a selected ancestor (those move; their children follow). */
function movingRoots(): Obj3[] {
  const sel = new Set(E.sel);
  return selObjs().filter((o) => {
    for (let p = byId(E.s, o.parent); p; p = byId(E.s, p.parent)) if (sel.has(p.id)) return false;
    return true;
  });
}

function editObj(): Obj3 | undefined {
  const o = activeObj();
  return E.mode === "edit" && o?.mesh && o.kind === "mesh" ? o : undefined;
}

/** The armature in edit mode (its bones' joints are worked on). */
function armEdit(): Obj3 | undefined {
  const o = activeObj();
  return E.mode === "edit" && o?.arm ? o : undefined;
}
/** The armature in pose mode. */
function poseObj(): Obj3 | undefined {
  const o = activeObj();
  return E.mode === "pose" && o?.arm ? o : undefined;
}
/** The mesh whose texture is being painted. */
function texObj(): Obj3 | undefined {
  const o = activeObj();
  return E.mode === "texture" && o?.mesh && o.mat ? o : undefined;
}
/** The mesh being sculpted or weight-painted. */
function paintObj(): Obj3 | undefined {
  const o = activeObj();
  return (E.mode === "sculpt" || E.mode === "weight") && o?.mesh ? o : undefined;
}

/** Selected joints of the edited armature, each once. */
function selJoints(o: Obj3): string[] {
  const a = o.arm!;
  return [...new Set([...E.bsel].map((k) => canonJoint(a, k)))].filter((k) => jointPos(a, k));
}
/** Bones of the edited armature with both ends selected. */
function selBonesEdit(o: Obj3) {
  const a = o.arm!;
  const js = new Set(selJoints(o));
  return a.bones.filter((b) => js.has(canonJoint(a, `${b.id}:h`)) && js.has(`${b.id}:t`));
}
/** Pose mode: selected bones without a selected bone above them (those move; the ones below follow). */
function poseRoots(o: Obj3): string[] {
  const a = o.arm!;
  const by = new Map(a.bones.map((b) => [b.id, b]));
  return a.bones
    .filter((b) => E.bsel.has(b.id))
    .filter((b) => {
      for (let p = b.parent; p; p = by.get(p)?.parent ?? null) if (E.bsel.has(p)) return false;
      return true;
    })
    .map((b) => b.id);
}
/** A pose bone's frame in world space. */
function poseWorld(o: Obj3, bid: string, pm = poseMatrices(o)): THREE.Matrix4 {
  return worldMatrix(o).multiply(pm.get(bid) ?? new THREE.Matrix4());
}

/** A world point in client (window) pixels, or null behind the camera. */
function clientOf(p: THREE.Vector3): { x: number; y: number } | null {
  const s = view.toScreen(p);
  if (!s) return null;
  const r = view.size;
  return { x: s.x + r.left, y: s.y + r.top };
}

function selCenter(): THREE.Vector3 | null {
  const ae = armEdit();
  if (ae) {
    const js = selJoints(ae);
    if (!js.length) return null;
    const w = worldMatrix(ae);
    const c = new THREE.Vector3();
    for (const k of js) c.add(v3(jointPos(ae.arm!, k)!).applyMatrix4(w));
    return c.multiplyScalar(1 / js.length);
  }
  const po = poseObj();
  if (po) {
    const ids = [...E.bsel].filter((id) => po.arm!.bones.some((b) => b.id === id));
    if (!ids.length) return null;
    const pm = poseMatrices(po);
    const c = new THREE.Vector3();
    for (const id of ids) c.add(new THREE.Vector3().setFromMatrixPosition(poseWorld(po, id, pm)));
    return c.multiplyScalar(1 / ids.length);
  }
  if (paintObj()) return null;
  const eo = editObj();
  if (eo) {
    if (!E.vsel.size) return null;
    const w = worldMatrix(eo);
    const c = new THREE.Vector3();
    for (const i of E.vsel) c.add(v3(vget(eo.mesh!, i)).applyMatrix4(w));
    return c.multiplyScalar(1 / E.vsel.size);
  }
  const objs = selObjs();
  if (!objs.length) return null;
  const c = new THREE.Vector3();
  for (const o of objs) c.add(new THREE.Vector3().setFromMatrixPosition(worldMatrix(o)));
  return c.multiplyScalar(1 / objs.length);
}

// ------------------------------------------------------------ transform: grab / rotate / scale with the mouse

type ModalKind = "grab" | "rotate" | "scale" | "inset" | "bevel" | "slide";
/** Something a transform moves: a point (bone joints) or a whole frame (pose bones). */
type MovePt = { p0: THREE.Vector3; set: (p: THREE.Vector3) => void };
type MoveMat = { w0: THREE.Matrix4; set: (w: THREE.Matrix4) => void };
interface Modal {
  kind: ModalKind;
  before: ReturnType<typeof snap>;
  x0: number;
  y0: number;
  center: THREE.Vector3;
  /** locked axis (world), or a custom one (an extrusion's normal) */
  axis: THREE.Vector3 | null;
  axisName: string;
  plane: boolean;
  typed: string;
  objs: { o: Obj3; w0: THREE.Matrix4 }[];
  verts: { i: number; p0: THREE.Vector3 }[];
  inv?: THREE.Matrix4;
  w?: THREE.Matrix4;
  mesh?: Obj3;
  angle: number;
  lastA: number;
  label: string;
  /** inset: each new inner corner slides from its outer corner to the face centre */
  inset?: { i: number; from: V3; to: V3 }[];
  /** bevel: the mesh before it and the bevelled vertices */
  bevel?: { m0: MeshData; sel: Set<number> };
  pts: MovePt[];
  mats: MoveMat[];
  /** pose mode: the armature (its moved bones get keys with auto-key) */
  poseArm?: Obj3;
  poseIds?: string[];
  value: string;
  /** proportional editing: the unselected vertices near the selection and their distance to it (world) */
  prop?: { i: number; p0: THREE.Vector3; d: number }[];
  /** how far the distances were measured (a larger radius measures again) */
  propReach?: number;
  /** snapping: points and edges (world) of what the selection can snap to, and the point it snapped to */
  snapPts?: Float32Array;
  snapEdges?: Float32Array;
  snapAt?: THREE.Vector3 | null;
  /** edge slide: each selected vertex with its neighbours off the selection (world) */
  slide?: { i: number; p0: THREE.Vector3; nb: THREE.Vector3[] }[];
  slideRef?: number;
}
let modal: Modal | null = null;

// ------------------------------------------------------------ proportional editing and snapping

const FALLOFF: Record<typeof E.prop.falloff, (t: number) => number> = {
  smooth: (t) => t * t * (3 - 2 * t),
  sphere: (t) => Math.sqrt(Math.max(0, 1 - (1 - t) * (1 - t))),
  root: (t) => Math.sqrt(t),
  linear: (t) => t,
  sharp: (t) => t * t,
  const: () => 1,
};
/** How strongly a vertex at distance `d` follows (1 at the selection, 0 at the radius). */
const propWeight = (d: number) => (d >= E.prop.radius ? 0 : FALLOFF[E.prop.falloff](1 - d / Math.max(1e-6, E.prop.radius)));

/** A share `w` of a transform about the point `c` (moved by w of the way, turned by w of the angle, scaled by w). */
function partialMatrix(D: THREE.Matrix4, c: THREE.Vector3, w: number): THREE.Matrix4 {
  if (w >= 1) return D;
  const Tc = new THREE.Matrix4().makeTranslation(c.x, c.y, c.z),
    Ti = new THREE.Matrix4().makeTranslation(-c.x, -c.y, -c.z);
  const M = Ti.clone().multiply(D).multiply(Tc);
  const t = new THREE.Vector3(),
    q = new THREE.Quaternion(),
    s = new THREE.Vector3();
  M.decompose(t, q, s);
  t.multiplyScalar(w);
  q.slerpQuaternions(new THREE.Quaternion(), q, w);
  s.set(1 + (s.x - 1) * w, 1 + (s.y - 1) * w, 1 + (s.z - 1) * w);
  return Tc.multiply(new THREE.Matrix4().compose(t, q, s)).multiply(Ti);
}

/** The unselected vertices within `reach` of the selection (straight, or along the edges when "connected"). */
function propVerts(o: Obj3, w: THREE.Matrix4, reach: number): { i: number; p0: THREE.Vector3; d: number }[] {
  const m = o.mesh!;
  const n = vcount(m);
  const P = (i: number) => v3(vget(m, i)).applyMatrix4(w);
  const out: { i: number; p0: THREE.Vector3; d: number }[] = [];
  if (E.prop.connected) {
    // shortest paths along the edges from every selected vertex
    const adj: number[][] = Array.from({ length: n }, () => []);
    for (const [a, b] of edges(m)) adj[a].push(b), adj[b].push(a);
    const dist = new Float64Array(n).fill(Infinity);
    const pts = Array.from({ length: n }, (_, i) => P(i));
    const heap: [number, number][] = [];
    const push = (d: number, v: number) => {
      heap.push([d, v]);
      let i = heap.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (heap[p][0] <= heap[i][0]) break;
        [heap[p], heap[i]] = [heap[i], heap[p]];
        i = p;
      }
    };
    const pop = () => {
      const top = heap[0];
      const last = heap.pop()!;
      if (heap.length) {
        heap[0] = last;
        let i = 0;
        for (;;) {
          const l = 2 * i + 1,
            r = l + 1;
          let s = i;
          if (l < heap.length && heap[l][0] < heap[s][0]) s = l;
          if (r < heap.length && heap[r][0] < heap[s][0]) s = r;
          if (s === i) break;
          [heap[s], heap[i]] = [heap[i], heap[s]];
          i = s;
        }
      }
      return top;
    };
    for (const i of E.vsel) (dist[i] = 0), push(0, i);
    while (heap.length) {
      const [d, v] = pop();
      if (d > dist[v] || d > reach) continue;
      for (const u of adj[v]) {
        const nd = d + pts[v].distanceTo(pts[u]);
        if (nd < dist[u]) (dist[u] = nd), push(nd, u);
      }
    }
    for (let i = 0; i < n; i++) if (!E.vsel.has(i) && dist[i] < reach) out.push({ i, p0: pts[i], d: dist[i] });
    return out;
  }
  // straight distance, through a grid of the selected vertices
  const cell = Math.max(reach, 1e-6);
  const grid = new Map<string, THREE.Vector3[]>();
  for (const i of E.vsel) {
    const p = P(i);
    const k = `${Math.floor(p.x / cell)},${Math.floor(p.y / cell)},${Math.floor(p.z / cell)}`;
    (grid.get(k) ?? grid.set(k, []).get(k)!).push(p);
  }
  for (let i = 0; i < n; i++) {
    if (E.vsel.has(i)) continue;
    const p = P(i);
    const cx = Math.floor(p.x / cell),
      cy = Math.floor(p.y / cell),
      cz = Math.floor(p.z / cell);
    let best = Infinity;
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++) for (const q of grid.get(`${cx + dx},${cy + dy},${cz + dz}`) ?? []) best = Math.min(best, p.distanceTo(q));
    if (best < reach) out.push({ i, p0: p, d: best });
  }
  return out;
}

/** What a move can snap to: the other objects' points and edges (and, in edit mode, the mesh's unselected ones). */
function snapCache(m: Modal) {
  const pts: number[] = [];
  const eds: number[] = [];
  const moving = new Set(m.objs.map((x) => x.o.id));
  for (const o of E.s.objs) {
    if (!o.visible || !o.mesh) continue;
    if ([...moving].some((id) => isUnder(E.s, o.id, id))) continue;
    const own = m.mesh?.id === o.id;
    const fm = own ? o.mesh : finalMesh(o, false, false, null, E.s);
    if (!fm) continue;
    const w = worldMatrix(o);
    const p = new THREE.Vector3();
    const n = vcount(fm);
    if (n > 200000) continue;
    const at = (i: number) => p.set(fm.v[i * 3], fm.v[i * 3 + 1], fm.v[i * 3 + 2]).applyMatrix4(w);
    for (let i = 0; i < n; i++) {
      if (own && E.vsel.has(i)) continue;
      at(i);
      pts.push(p.x, p.y, p.z);
    }
    for (const [a, b] of edges(fm)) {
      if (own && (E.vsel.has(a) || E.vsel.has(b))) continue;
      at(a);
      eds.push(p.x, p.y, p.z);
      at(b);
      eds.push(p.x, p.y, p.z);
    }
  }
  m.snapPts = Float32Array.from(pts);
  m.snapEdges = Float32Array.from(eds);
}

/** The point under the mouse the move snaps to (vertex, edge or face), or null. */
function snapTarget(m: Modal): THREE.Vector3 | null {
  const to = E.snap.to;
  const r = view.size;
  const mx = mouse.x - r.left,
    my = mouse.y - r.top;
  const v = new THREE.Vector3();
  if (to === "vert" && m.snapPts) {
    let best: THREE.Vector3 | null = null,
      bd = 18 * 18;
    for (let i = 0; i < m.snapPts.length; i += 3) {
      v.fromArray(m.snapPts, i);
      const s = view.toScreen(v);
      if (!s) continue;
      const d = (s.x - mx) ** 2 + (s.y - my) ** 2;
      if (d < bd) (bd = d), (best = v.clone());
    }
    return best;
  }
  if (to === "edge" && m.snapEdges) {
    let best: THREE.Vector3 | null = null,
      bd = 12 * 12;
    const b = new THREE.Vector3();
    for (let i = 0; i < m.snapEdges.length; i += 6) {
      v.fromArray(m.snapEdges, i);
      b.fromArray(m.snapEdges, i + 3);
      const s = view.toScreen(v),
        q = view.toScreen(b);
      if (!s || !q) continue;
      const ex = q.x - s.x,
        ey = q.y - s.y;
      const l2 = ex * ex + ey * ey;
      const tt = l2 > 1e-9 ? Math.max(0, Math.min(1, ((mx - s.x) * ex + (my - s.y) * ey) / l2)) : 0;
      const d = (s.x + ex * tt - mx) ** 2 + (s.y + ey * tt - my) ** 2;
      if (d < bd) (bd = d), (best = v.clone().lerp(b, tt));
    }
    return best;
  }
  if (to === "face") {
    const moving = new Set(m.objs.map((x) => x.o.id));
    let best: { point: THREE.Vector3; dist: number } | null = null;
    for (const o of E.s.objs) {
      if (!o.visible || !o.mesh || o.id === m.mesh?.id || [...moving].some((id) => isUnder(E.s, o.id, id))) continue;
      const h2 = view.pickSurface(mouse.x, mouse.y, o.id);
      if (h2 && (!best || h2.dist < best.dist)) best = h2;
    }
    return best?.point ?? null;
  }
  return null;
}

function startModal(kind: ModalKind, label: string, opts: { axis?: THREE.Vector3; axisName?: string; before?: ReturnType<typeof snap>; bevel?: Modal["bevel"] } = {}) {
  const center = selCenter();
  if (!center) return toast(t("m3.selectFirst"), "error");
  const eo = editObj();
  const m: Modal = {
    kind,
    before: opts.before ?? snap(),
    x0: mouse.x,
    y0: mouse.y,
    center,
    axis: opts.axis ?? null,
    axisName: opts.axisName ?? "",
    plane: false,
    typed: "",
    objs: [],
    verts: [],
    angle: 0,
    lastA: 0,
    label,
    value: "",
    pts: [],
    mats: [],
    bevel: opts.bevel,
  };
  const ae = armEdit(),
    po = poseObj();
  if (eo) {
    m.mesh = eo;
    m.w = worldMatrix(eo);
    m.inv = m.w.clone().invert();
    for (const i of E.vsel) m.verts.push({ i, p0: v3(vget(eo.mesh!, i)).applyMatrix4(m.w) });
  } else if (ae) m.pts = jointMovers(ae);
  else if (po) {
    m.mats = boneMovers(po);
    m.poseArm = po;
    m.poseIds = poseRoots(po);
  } else for (const o of movingRoots()) m.objs.push({ o, w0: baseWorld(E.s, o) });
  const sc = clientOf(center);
  if (sc) m.lastA = Math.atan2(mouse.y - sc.y, mouse.x - sc.x);
  if (eo && E.prop.on && (kind === "grab" || kind === "rotate" || kind === "scale")) {
    m.propReach = E.prop.radius * 2;
    m.prop = propVerts(eo, m.w!, m.propReach);
  }
  if (kind === "grab" && (E.snap.to === "vert" || E.snap.to === "edge")) snapCache(m);
  modal = m;
  view.gizmo.getHelper().visible = false;
  updateModal();
  hint();
}

function modalMatrix(m: Modal): THREE.Matrix4 {
  const c = m.center;
  const num = m.typed && m.typed !== "-" ? parseFloat(m.typed) : NaN;
  // Ctrl flips the snapping switch for this move
  const snapOn = E.snap.on !== keys.ctrl;
  const fine = keys.shift;
  const vp = view;
  if (m.kind === "grab") {
    let d = new THREE.Vector3();
    if (Number.isFinite(num)) d = (m.axis ?? new THREE.Vector3(1, 0, 0)).clone().normalize().multiplyScalar(num);
    else if (m.axis && !m.plane) d = vp.axisPoint(mouse.x, mouse.y, c, m.axis).sub(vp.axisPoint(m.x0, m.y0, c, m.axis));
    else if (m.axis && m.plane) {
      const a = vp.planePoint(mouse.x, mouse.y, c, m.axis),
        b = vp.planePoint(m.x0, m.y0, c, m.axis);
      if (a && b) d = a.sub(b);
    } else {
      const a = vp.viewPlanePoint(mouse.x, mouse.y, c),
        b = vp.viewPlanePoint(m.x0, m.y0, c);
      if (a && b) d = a.sub(b);
    }
    m.snapAt = null;
    if (snapOn && !Number.isFinite(num)) {
      const st = fine ? 0.1 : 1;
      const to = E.snap.to;
      if (to === "increment") d.set(Math.round(d.x / st) * st, Math.round(d.y / st) * st, Math.round(d.z / st) * st);
      else if (to === "grid") {
        // the selection's centre lands on the grid
        const p = c.clone().add(d);
        d.set(Math.round(p.x / st) * st - c.x, Math.round(p.y / st) * st - c.y, Math.round(p.z / st) * st - c.z);
        if (m.axis && !m.plane) d = m.axis.clone().normalize().multiplyScalar(d.dot(m.axis.clone().normalize()));
      } else {
        const hit = snapTarget(m);
        if (hit) {
          m.snapAt = hit;
          d = hit.clone().sub(c);
          if (m.axis) {
            const a = m.axis.clone().normalize();
            d = m.plane ? d.addScaledVector(a, -d.dot(a)) : a.multiplyScalar(d.dot(a));
          }
        }
      }
    }
    m.value = `${d.x.toFixed(3)}, ${d.y.toFixed(3)}, ${d.z.toFixed(3)} m${m.snapAt ? ` · ${t("m3.snapped")}` : ""}`;
    return new THREE.Matrix4().makeTranslation(d.x, d.y, d.z);
  }
  const sc = clientOf(c) ?? { x: m.x0, y: m.y0 };
  if (m.kind === "rotate") {
    const a = Math.atan2(mouse.y - sc.y, mouse.x - sc.x);
    let da = a - m.lastA;
    if (da > Math.PI) da -= Math.PI * 2;
    if (da < -Math.PI) da += Math.PI * 2;
    m.angle += da;
    m.lastA = a;
    const fwd = vp.camera.getWorldDirection(new THREE.Vector3());
    let axis = m.axis ? m.axis.clone().normalize() : fwd;
    let ang = Number.isFinite(num) ? num * DEG : m.angle;
    if (m.axis && !Number.isFinite(num) && axis.dot(fwd) < 0) ang = -ang;
    if (Number.isFinite(num) && !m.axis) axis = fwd;
    if (snapOn && !Number.isFinite(num)) {
      const st = (fine ? 1 : 5) * DEG;
      ang = Math.round(ang / st) * st;
    }
    m.value = `${(ang / DEG).toFixed(1)}°`;
    const r = new THREE.Matrix4().makeRotationAxis(axis, ang);
    return new THREE.Matrix4().makeTranslation(c.x, c.y, c.z).multiply(r).multiply(new THREE.Matrix4().makeTranslation(-c.x, -c.y, -c.z));
  }
  // scale
  const d0 = Math.max(4, Math.hypot(m.x0 - sc.x, m.y0 - sc.y));
  let f = Number.isFinite(num) ? num : Math.hypot(mouse.x - sc.x, mouse.y - sc.y) / d0;
  if (snapOn && !Number.isFinite(num)) f = Math.round(f / (fine ? 0.01 : 0.1)) * (fine ? 0.01 : 0.1);
  m.value = `× ${f.toFixed(3)}`;
  let s = new THREE.Vector3(f, f, f);
  if (m.axis) {
    const a = m.axis.clone().normalize();
    const big = (x: number) => (Math.abs(x) > 0.5 ? 1 : 0);
    const mask = new THREE.Vector3(big(a.x), big(a.y), big(a.z));
    s = m.plane ? new THREE.Vector3(mask.x ? 1 : f, mask.y ? 1 : f, mask.z ? 1 : f) : new THREE.Vector3(mask.x ? f : 1, mask.y ? f : 1, mask.z ? f : 1);
  }
  return new THREE.Matrix4().makeTranslation(c.x, c.y, c.z).multiply(new THREE.Matrix4().makeScale(s.x, s.y, s.z)).multiply(new THREE.Matrix4().makeTranslation(-c.x, -c.y, -c.z));
}

function updateModal() {
  const m = modal;
  if (!m) return;
  if (m.kind === "bevel") {
    const sc = clientOf(m.center) ?? { x: m.x0, y: m.y0 };
    const num = parseFloat(m.typed);
    const o = m.mesh!;
    const sv = new THREE.Vector3();
    worldMatrix(o).decompose(new THREE.Vector3(), new THREE.Quaternion(), sv);
    const scale = Math.max(1e-6, (Math.abs(sv.x) + Math.abs(sv.y) + Math.abs(sv.z)) / 3);
    const px = Math.hypot(mouse.x - sc.x, mouse.y - sc.y);
    let wd = Number.isFinite(num) ? num : (px * view.pixelSize(m.center) * 0.35) / scale;
    if (keys.ctrl && !Number.isFinite(num)) wd = Math.round(wd / (keys.shift ? 0.001 : 0.01)) * (keys.shift ? 0.001 : 0.01);
    const mesh = clone(m.bevel!.m0);
    E.vsel = bevelEdges(mesh, m.bevel!.sel, Math.max(0, wd));
    o.mesh = mesh;
    m.value = `${wd.toFixed(3)} m`;
    o.rev = nextRev();
    changed("scene");
    drawOverlay();
    hint();
    return;
  }
  if (m.kind === "inset") {
    const sc = clientOf(m.center) ?? { x: m.x0, y: m.y0 };
    const d0 = Math.max(4, Math.hypot(m.x0 - sc.x, m.y0 - sc.y));
    const num = parseFloat(m.typed);
    const tt = Number.isFinite(num) ? num : Math.min(0.98, Math.max(0, 1 - Math.hypot(mouse.x - sc.x, mouse.y - sc.y) / d0));
    m.value = tt.toFixed(3);
    for (const p of m.inset ?? []) vset(m.mesh!.mesh!, p.i, [p.from[0] + (p.to[0] - p.from[0]) * tt, p.from[1] + (p.to[1] - p.from[1]) * tt, p.from[2] + (p.to[2] - p.from[2]) * tt]);
    m.mesh!.rev = nextRev();
    changed("scene");
    drawOverlay();
    return;
  }
  if (m.kind === "slide") return updateSlide(m);
  const D = modalMatrix(m);
  if (m.mesh) {
    const mesh = m.mesh.mesh!;
    for (const { i, p0 } of m.verts) {
      const p = p0.clone().applyMatrix4(D).applyMatrix4(m.inv!);
      vset(mesh, i, [p.x, p.y, p.z]);
    }
    if (m.prop) {
      // a bigger radius than measured: measure further
      if (E.prop.radius > (m.propReach ?? 0)) {
        for (const q of m.prop) vset(mesh, q.i, (() => { const p = q.p0.clone().applyMatrix4(m.inv!); return [p.x, p.y, p.z] as V3; })());
        m.propReach = E.prop.radius * 2;
        const keep = new Map(m.prop.map((q) => [q.i, q.p0]));
        m.prop = propVerts(m.mesh, m.w!, m.propReach).map((q) => ({ ...q, p0: keep.get(q.i) ?? q.p0 }));
      }
      for (const q of m.prop) {
        const w = propWeight(q.d);
        const p = (w > 0 ? q.p0.clone().applyMatrix4(partialMatrix(D, m.center, w)) : q.p0.clone()).applyMatrix4(m.inv!);
        vset(mesh, q.i, [p.x, p.y, p.z]);
      }
    }
    m.mesh.rev = nextRev();
  } else for (const { o, w0 } of m.objs) setWorldMatrix(o, D.clone().multiply(w0));
  for (const { p0, set } of m.pts) set(p0.clone().applyMatrix4(D));
  for (const { w0, set } of m.mats) set(D.clone().multiply(w0));
  changed("scene", "panels");
  drawOverlay();
  hint();
}

/** Edge slide: every selected vertex moves the same share of the way along one of its edges off the selection. */
function updateSlide(m: Modal) {
  const o = m.mesh!;
  const sl = m.slide ?? [];
  const r = view.size;
  const ref = sl[m.slideRef ?? 0];
  const num = parseFloat(m.typed);
  let tt = 0;
  let dirW: THREE.Vector3 | null = null;
  if (ref && ref.nb.length) {
    const s0 = view.toScreen(ref.p0);
    const dx = mouse.x - m.x0,
      dy = mouse.y - m.y0;
    let best = -Infinity;
    for (const q of ref.nb) {
      const s1 = view.toScreen(q);
      if (!s0 || !s1) continue;
      const ex = s1.x - s0.x,
        ey = s1.y - s0.y;
      const l2 = ex * ex + ey * ey;
      if (l2 < 1e-6) continue;
      const along = (dx * ex + dy * ey) / Math.sqrt(l2);
      if (along > best) {
        best = along;
        tt = Math.max(0, Math.min(1, (dx * ex + dy * ey) / l2));
        dirW = q.clone().sub(ref.p0).normalize();
      }
    }
    void r;
  }
  if (Number.isFinite(num)) tt = Math.max(0, Math.min(1, Math.abs(num)));
  for (const v of sl) {
    let p = v.p0.clone();
    if (dirW && v.nb.length) {
      let bq = v.nb[0],
        bd = -Infinity;
      for (const q of v.nb) {
        const d = q.clone().sub(v.p0).normalize().dot(dirW);
        if (d > bd) (bd = d), (bq = q);
      }
      p = v.p0.clone().lerp(bq, tt);
    }
    p.applyMatrix4(m.inv!);
    vset(o.mesh!, v.i, [p.x, p.y, p.z]);
  }
  m.value = tt.toFixed(3);
  o.rev = nextRev();
  changed("scene");
  drawOverlay();
  hint();
}

/** Starts sliding the selected vertices along their edges (G twice in edit mode). */
function startSlide(before?: ReturnType<typeof snap>) {
  const o = editObj();
  if (!o || !E.vsel.size) return toast(t("m3.selectFirst"), "error");
  startModal("slide", t("m3.edgeSlide"), { before });
  const m = modal;
  if (!m) return;
  const mesh = o.mesh!;
  const nbr = new Map<number, number[]>();
  for (const [a, b] of edges(mesh)) {
    if (E.vsel.has(a) && !E.vsel.has(b)) (nbr.get(a) ?? nbr.set(a, []).get(a)!).push(b);
    if (E.vsel.has(b) && !E.vsel.has(a)) (nbr.get(b) ?? nbr.set(b, []).get(b)!).push(a);
  }
  const w = m.w!;
  m.slide = [...E.vsel].map((i) => ({ i, p0: v3(vget(mesh, i)).applyMatrix4(w), nb: (nbr.get(i) ?? []).map((j) => v3(vget(mesh, j)).applyMatrix4(w)) }));
  // the vertex nearest the mouse sets the direction and the share
  let bi = 0,
    bd = Infinity;
  m.slide.forEach((v, k) => {
    const s = clientOf(v.p0);
    if (!s || !v.nb.length) return;
    const d = (s.x - mouse.x) ** 2 + (s.y - mouse.y) ** 2;
    if (d < bd) (bd = d), (bi = k);
  });
  m.slideRef = bi;
  updateModal();
}

/** Movers for the selected joints of an armature in edit mode. */
function jointMovers(o: Obj3): MovePt[] {
  const w = worldMatrix(o),
    inv = w.clone().invert();
  return selJoints(o).map((k) => ({
    p0: v3(jointPos(o.arm!, k)!).applyMatrix4(w),
    set: (p: THREE.Vector3) => {
      const q = p.clone().applyMatrix4(inv);
      setJoint(o.arm!, k, [q.x, q.y, q.z]);
    },
  }));
}
/** Movers for the selected pose bones (the topmost selected ones). */
function boneMovers(o: Obj3): MoveMat[] {
  const pm = poseMatrices(o);
  const inv = worldMatrix(o).invert();
  return poseRoots(o).map((id) => ({ w0: poseWorld(o, id, pm), set: (w: THREE.Matrix4) => setPoseFrom(o, id, inv.clone().multiply(w)) }));
}
const poseProps = (ids: string[], k: ("pos" | "rot" | "scl")[]) => ids.flatMap((id) => k.map((x) => `pose.${id}.${x}`));

function endModal(ok: boolean) {
  const m = modal;
  if (!m) return;
  modal = null;
  if (!ok) {
    // back to how it was (the snapshot also undoes an extrusion that started this move)
    const keepSel = E.sel;
    E.s = JSON.parse(m.before.scene);
    for (const o of E.s.objs) o.rev = nextRev();
    E.sel = keepSel.filter((id) => byId(E.s, id));
    E.vsel = new Set(m.before.vsel);
    changed();
  } else {
    if (m.poseArm) autoKeyAfter(poseProps(m.poseIds ?? [], m.kind === "grab" ? ["pos"] : m.kind === "rotate" ? ["rot"] : ["scl"]), [m.poseArm]);
    else if (!m.mesh) autoKeyAfter(m.kind === "grab" ? ["pos"] : m.kind === "rotate" ? ["pos", "rot"] : ["pos", "scl"], m.objs.map((x) => x.o));
    // retopology: the moved vertices settle onto the target's surface
    if (m.mesh?.retopo) retopoSnap(m.mesh, m.verts.map((v) => v.i));
    commit(m.before, m.label);
  }
  drawOverlay();
  hint();
  updateGizmo();
}

function setAxis(k: "x" | "y" | "z", plane: boolean) {
  const m = modal;
  if (!m || m.kind === "inset" || m.kind === "bevel" || m.kind === "slide") return;
  const dir = k === "x" ? new THREE.Vector3(1, 0, 0) : k === "y" ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1);
  const name = (plane ? "⊥" : "") + k.toUpperCase();
  if (m.axisName === name) {
    m.axis = null;
    m.axisName = "";
    m.plane = false;
  } else {
    m.axis = dir;
    m.axisName = name;
    m.plane = plane;
  }
  updateModal();
}

// ------------------------------------------------------------ handles (Move / Rotate / Scale tools)

let gz: {
  before: ReturnType<typeof snap>;
  p0: THREE.Matrix4;
  objs: { o: Obj3; w0: THREE.Matrix4 }[];
  verts: { i: number; p0: THREE.Vector3 }[];
  inv?: THREE.Matrix4;
  mesh?: Obj3;
  pts: MovePt[];
  mats: MoveMat[];
  poseArm?: Obj3;
  poseIds?: string[];
  prop?: { i: number; p0: THREE.Vector3; d: number }[];
  c0?: THREE.Vector3;
} | null = null;

function updateGizmo() {
  const g = view.gizmo;
  const c = selCenter();
  const show = !!c && E.tool !== "select" && !modal;
  if (show && !gz) {
    view.pivot.position.copy(c!);
    view.pivot.rotation.set(0, 0, 0);
    view.pivot.scale.set(1, 1, 1);
    view.pivot.updateMatrixWorld();
    g.setMode(E.tool === "move" ? "translate" : E.tool === "rotate" ? "rotate" : "scale");
    // with snapping on, the handles move in steps
    g.setTranslationSnap(E.snap.on ? 1 : null);
    g.setRotationSnap(E.snap.on ? 5 * DEG : null);
    g.setScaleSnap(E.snap.on ? 0.1 : null);
    if (g.object !== view.pivot) g.attach(view.pivot);
  }
  if (!show) g.detach();
  g.getHelper().visible = show;
  view.draw();
}

function gizmoEvents() {
  const g = view.gizmo;
  g.addEventListener("mouseDown", () => {
    view.pivot.updateMatrixWorld();
    const eo = editObj();
    gz = { before: snap(), p0: view.pivot.matrixWorld.clone(), objs: [], verts: [], pts: [], mats: [] };
    const ae = armEdit(),
      po = poseObj();
    if (eo) {
      const w = worldMatrix(eo);
      gz.mesh = eo;
      gz.inv = w.clone().invert();
      for (const i of E.vsel) gz.verts.push({ i, p0: v3(vget(eo.mesh!, i)).applyMatrix4(w) });
      if (E.prop.on) {
        gz.prop = propVerts(eo, w, E.prop.radius);
        gz.c0 = new THREE.Vector3().setFromMatrixPosition(gz.p0);
      }
    } else if (ae) gz.pts = jointMovers(ae);
    else if (po) {
      gz.mats = boneMovers(po);
      gz.poseArm = po;
      gz.poseIds = poseRoots(po);
    } else for (const o of movingRoots()) gz.objs.push({ o, w0: baseWorld(E.s, o) });
  });
  g.addEventListener("objectChange", () => {
    if (!gz) return;
    view.pivot.updateMatrixWorld();
    const D = view.pivot.matrixWorld.clone().multiply(gz.p0.clone().invert());
    if (gz.mesh) {
      for (const { i, p0 } of gz.verts) {
        const p = p0.clone().applyMatrix4(D).applyMatrix4(gz.inv!);
        vset(gz.mesh.mesh!, i, [p.x, p.y, p.z]);
      }
      for (const q of gz.prop ?? []) {
        const w = propWeight(q.d);
        const p = (w > 0 ? q.p0.clone().applyMatrix4(partialMatrix(D, gz.c0!, w)) : q.p0.clone()).applyMatrix4(gz.inv!);
        vset(gz.mesh.mesh!, q.i, [p.x, p.y, p.z]);
      }
      gz.mesh.rev = nextRev();
    } else for (const { o, w0 } of gz.objs) setWorldMatrix(o, D.clone().multiply(w0));
    for (const { p0, set } of gz.pts) set(p0.clone().applyMatrix4(D));
    for (const { w0, set } of gz.mats) set(D.clone().multiply(w0));
    changed("scene", "panels");
  });
  g.addEventListener("mouseUp", () => {
    if (!gz) return;
    const z = gz;
    gz = null;
    if (z.poseArm) autoKeyAfter(poseProps(z.poseIds ?? [], ["pos", "rot", "scl"]), [z.poseArm]);
    else if (!z.mesh) autoKeyAfter(["pos", "rot", "scl"], z.objs.map((x) => x.o));
    if (z.mesh?.retopo) retopoSnap(z.mesh, z.verts.map((v) => v.i));
    commit(z.before, t(E.tool === "move" ? "m3.move" : E.tool === "rotate" ? "m3.rotate" : "m3.scale"));
    updateGizmo();
  });
}

// ------------------------------------------------------------ picking in edit mode

interface EditHit {
  kind: SelMode;
  verts: number[];
  edge?: [number, number];
  face?: number;
}

function screenVerts(o: Obj3) {
  const w = worldMatrix(o);
  const m = o.mesh!;
  const r = view.size;
  const out: ({ x: number; y: number; p: THREE.Vector3 } | null)[] = [];
  for (let i = 0; i < vcount(m); i++) {
    const p = v3(vget(m, i)).applyMatrix4(w);
    const s = view.toScreen(p);
    out.push(s ? { x: s.x + r.left, y: s.y + r.top, p } : null);
  }
  return out;
}

function editPick(cx: number, cy: number): EditHit | null {
  const o = editObj();
  if (!o) return null;
  const m = o.mesh!;
  if (E.selMode === "face") {
    const f = view.pickFace(cx, cy, o.id);
    if (f && f.face < m.f.length) return { kind: "face", verts: m.f[f.face], face: f.face };
    return null;
  }
  const sv = screenVerts(o);
  if (E.selMode === "vert") {
    let best = -1,
      bd = 14;
    sv.forEach((s, i) => {
      if (!s) return;
      const d = Math.hypot(s.x - cx, s.y - cy);
      if (d < bd && !view.hidden(s.p, o.id)) {
        bd = d;
        best = i;
      }
    });
    return best >= 0 ? { kind: "vert", verts: [best] } : null;
  }
  const e = nearestEdge(o, sv, cx, cy, 12);
  return e ? { kind: "edge", verts: e, edge: e } : null;
}

function nearestEdge(o: Obj3, sv: ReturnType<typeof screenVerts>, cx: number, cy: number, lim: number): [number, number] | null {
  let best: [number, number] | null = null,
    bd = lim;
  for (const [a, b] of edges(o.mesh!)) {
    const p = sv[a],
      q = sv[b];
    if (!p || !q) continue;
    const dx = q.x - p.x,
      dy = q.y - p.y;
    const l2 = dx * dx + dy * dy || 1;
    const tt = Math.max(0, Math.min(1, ((cx - p.x) * dx + (cy - p.y) * dy) / l2));
    const d = Math.hypot(p.x + dx * tt - cx, p.y + dy * tt - cy);
    if (d < bd) {
      const mid = p.p.clone().lerp(q.p, tt);
      if (view.hidden(mid, o.id)) continue;
      bd = d;
      best = [a, b];
    }
  }
  return best;
}

function editClick(cx: number, cy: number, add: boolean, loop: boolean) {
  const o = editObj()!;
  const hit = editPick(cx, cy);
  if (!hit) {
    if (!add) E.vsel = new Set();
    return changed("scene", "head");
  }
  let vs = hit.verts;
  if (loop && hit.edge) vs = [...edgeLoop(o.mesh!, hit.edge[0], hit.edge[1])];
  else if (loop && hit.kind === "vert") {
    // a loop through the nearest edge of that vertex
    const e = nearestEdge(o, screenVerts(o), cx, cy, 30);
    if (e) vs = [...edgeLoop(o.mesh!, e[0], e[1])];
  }
  const allIn = vs.every((v) => E.vsel.has(v));
  if (!add) E.vsel = new Set(vs);
  else if (allIn) {
    // keep the vertices other selected faces still use
    const keep = new Set<number>();
    if (E.selMode === "face")
      for (const fi of facesOf(o.mesh!, E.vsel)) if (fi !== hit.face) o.mesh!.f[fi].forEach((v) => keep.add(v));
    for (const v of vs) if (!keep.has(v)) E.vsel.delete(v);
  } else vs.forEach((v) => E.vsel.add(v));
  changed("scene", "head");
}

function boxSelect(r: { x0: number; y0: number; x1: number; y1: number }, add: boolean) {
  const inR = (x: number, y: number) => x >= r.x0 && x <= r.x1 && y >= r.y0 && y <= r.y1;
  const eo = editObj();
  if (eo) {
    const sv = screenVerts(eo);
    const next = add ? new Set(E.vsel) : new Set<number>();
    const m = eo.mesh!;
    if (E.selMode === "face") {
      const w = worldMatrix(eo);
      m.f.forEach((f) => {
        const c = v3(faceCenter(m, f)).applyMatrix4(w);
        const s = view.toScreen(c);
        const vr = view.size;
        if (s && inR(s.x + vr.left, s.y + vr.top) && !view.hidden(c, eo.id)) f.forEach((v) => next.add(v));
      });
    } else
      sv.forEach((s, i) => {
        if (s && inR(s.x, s.y) && !view.hidden(s.p, eo.id)) next.add(i);
      });
    E.vsel = next;
    return changed("scene", "head");
  }
  const hit: string[] = [];
  const vr = view.size;
  for (const o of E.s.objs) {
    if (!o.visible) continue;
    const w = worldMatrix(o);
    let pts: THREE.Vector3[];
    const fm = o.mesh ? finalMesh(o, false, false, null, E.s) : null;
    const b = fm ? bounds(fm) : null;
    if (b) {
      pts = [];
      for (let i = 0; i < 8; i++) pts.push(new THREE.Vector3(i & 1 ? b.max[0] : b.min[0], i & 2 ? b.max[1] : b.min[1], i & 4 ? b.max[2] : b.min[2]).applyMatrix4(w));
    } else pts = [new THREE.Vector3().setFromMatrixPosition(w)];
    const sp = pts.map((p) => view.toScreen(p)).filter((s): s is { x: number; y: number; z: number } => !!s);
    if (!sp.length) continue;
    const xs = sp.map((s) => s.x + vr.left),
      ys = sp.map((s) => s.y + vr.top);
    const bx0 = Math.min(...xs),
      bx1 = Math.max(...xs),
      by0 = Math.min(...ys),
      by1 = Math.max(...ys);
    if (bx1 >= r.x0 && bx0 <= r.x1 && by1 >= r.y0 && by0 <= r.y1) hit.push(o.id);
  }
  E.sel = add ? [...new Set([...E.sel, ...hit])] : hit;
  E.active = E.sel.includes(E.active ?? "") ? E.active : E.sel[E.sel.length - 1] ?? null;
  changed("sel", "outliner", "panels", "timeline", "head");
}

// ------------------------------------------------------------ the 2D overlay (box, guide line, loop-cut preview)

let box: { x0: number; y0: number; x1: number; y1: number } | null = null;
let cutPreview: [THREE.Vector3, THREE.Vector3][] | null = null;
let cutting = false;

function drawOverlay() {
  if (!ov) return;
  const dpr = devicePixelRatio || 1;
  const r = view.size;
  if (ov.width !== Math.round(r.w * dpr) || ov.height !== Math.round(r.h * dpr)) {
    ov.width = Math.round(r.w * dpr);
    ov.height = Math.round(r.h * dpr);
  }
  const g = ov.getContext("2d")!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, r.w, r.h);
  // the solved tracking points, where they are in the scene
  if (E.trackOpen && E.s.track?.points.length) {
    view.camera.updateMatrixWorld();
    g.fillStyle = "rgba(80,200,255,0.95)";
    const q = new THREE.Vector3();
    for (const p of E.s.track.points) {
      if (!p.p) continue;
      q.set(p.p[0], p.p[1], p.p[2]).project(view.camera);
      if (q.z > 1 || q.z < -1) continue;
      g.fillRect((q.x * 0.5 + 0.5) * r.w - 1.5, (0.5 - q.y * 0.5) * r.h - 1.5, 3, 3);
    }
  }
  if (box) {
    const x = Math.min(box.x0, box.x1) - r.left,
      y = Math.min(box.y0, box.y1) - r.top;
    g.fillStyle = "rgba(255,255,255,0.06)";
    g.strokeStyle = "rgba(255,255,255,0.8)";
    g.setLineDash([4, 3]);
    g.fillRect(x, y, Math.abs(box.x1 - box.x0), Math.abs(box.y1 - box.y0));
    g.strokeRect(x + 0.5, y + 0.5, Math.abs(box.x1 - box.x0), Math.abs(box.y1 - box.y0));
    g.setLineDash([]);
  }
  if (texObj()) drawTexOverlay(g);
  if (texObj() && mouse.in) {
    const rr = Math.max(1, paintBrush().brush.size / 2);
    g.strokeStyle = "rgba(255,255,255,0.9)";
    g.lineWidth = 1.5;
    g.beginPath();
    g.arc(mouse.x - r.left, mouse.y - r.top, rr, 0, Math.PI * 2);
    g.stroke();
    g.strokeStyle = "rgba(0,0,0,0.45)";
    g.lineWidth = 1;
    g.beginPath();
    g.arc(mouse.x - r.left, mouse.y - r.top, rr + 1.5, 0, Math.PI * 2);
    g.stroke();
  }
  if (paintObj() && (mouse.in || radiusDrag)) {
    // the brush: its size, and its strength as an inner ring
    const cx = (radiusDrag ? radiusDrag.x0 - brush.radius : mouse.x) - r.left,
      cy = (radiusDrag ? radiusDrag.y0 : mouse.y) - r.top;
    g.strokeStyle = E.mode === "weight" ? "rgba(255,255,255,0.85)" : "rgba(255,255,255,0.9)";
    g.lineWidth = 1.5;
    g.beginPath();
    g.arc(cx, cy, brush.radius, 0, Math.PI * 2);
    g.stroke();
    g.strokeStyle = "rgba(255,255,255,0.35)";
    g.lineWidth = 1;
    g.beginPath();
    g.arc(cx, cy, Math.max(2, brush.radius * brush.strength), 0, Math.PI * 2);
    g.stroke();
  }
  if (modal && (modal.kind === "rotate" || modal.kind === "scale" || modal.kind === "inset" || modal.kind === "bevel")) {
    const s = view.toScreen(modal.center);
    if (s) {
      g.strokeStyle = "rgba(255,255,255,0.7)";
      g.setLineDash([5, 4]);
      g.beginPath();
      g.moveTo(s.x, s.y);
      g.lineTo(mouse.x - r.left, mouse.y - r.top);
      g.stroke();
      g.setLineDash([]);
    }
  }
  if (modal?.axis) {
    // the locked axis through the centre
    const a = modal.axis.clone().normalize();
    const s = view.toScreen(modal.center);
    if (s) {
      const dir = view.toScreen(modal.center.clone().add(a));
      if (dir) {
        const dx = dir.x - s.x,
          dy = dir.y - s.y;
        const l = Math.hypot(dx, dy) || 1;
        g.strokeStyle = Math.abs(a.x) > 0.9 ? "#e0605a" : Math.abs(a.y) > 0.9 ? "#7cc35b" : Math.abs(a.z) > 0.9 ? "#5a8fe0" : "#ffb347";
        g.lineWidth = 1.5;
        g.beginPath();
        g.moveTo(s.x - (dx / l) * 4000, s.y - (dy / l) * 4000);
        g.lineTo(s.x + (dx / l) * 4000, s.y + (dy / l) * 4000);
        g.stroke();
        g.lineWidth = 1;
      }
    }
  }
  if (modal?.prop && E.prop.on) {
    // the proportional editing radius
    const s = view.toScreen(modal.center);
    if (s) {
      const rad = E.prop.radius / Math.max(1e-9, view.pixelSize(modal.center));
      g.strokeStyle = "rgba(255,255,255,0.55)";
      g.setLineDash([6, 4]);
      g.beginPath();
      g.arc(s.x, s.y, rad, 0, Math.PI * 2);
      g.stroke();
      g.setLineDash([]);
    }
  }
  if (modal?.snapAt) {
    const s = view.toScreen(modal.snapAt);
    if (s) {
      g.strokeStyle = "#ffb347";
      g.lineWidth = 2;
      g.beginPath();
      g.arc(s.x, s.y, 7, 0, Math.PI * 2);
      g.stroke();
      g.lineWidth = 1;
    }
  }
  if (cutPreview) {
    g.strokeStyle = "#ffd27a";
    g.lineWidth = 2;
    g.beginPath();
    for (const [a, b] of cutPreview) {
      const p = view.toScreen(a),
        q = view.toScreen(b);
      if (!p || !q) continue;
      g.moveTo(p.x, p.y);
      g.lineTo(q.x, q.y);
    }
    g.stroke();
    g.lineWidth = 1;
  }
  if (knife) drawKnife(g);
}

/** The loop cut's line across the quads next to the edge under the mouse. */
function updateCutPreview() {
  const o = editObj();
  cutPreview = null;
  if (!o || !cutting) return drawOverlay();
  const e = nearestEdge(o, screenVerts(o), mouse.x, mouse.y, 40);
  if (e) {
    const w = worldMatrix(o);
    const m = o.mesh!;
    const ring = edgeRing(m, e[0], e[1]).edges;
    const mids = ring.map(([a, b]) => v3(vget(m, a)).lerp(v3(vget(m, b)), 0.5).applyMatrix4(w));
    // join the middles of edges that share a quad (neighbours in the ring)
    const seg: [THREE.Vector3, THREE.Vector3][] = [];
    for (let i = 0; i + 1 < mids.length; i++) seg.push([mids[i], mids[i + 1]]);
    // a closed ring joins its ends too
    if (ring.length > 2) {
      const first = ring[0],
        last = ring[ring.length - 1];
      const shareQuad = m.f.some((f) => f.length === 4 && f.includes(first[0]) && f.includes(first[1]) && f.includes(last[0]) && f.includes(last[1]));
      if (shareQuad) seg.push([mids[mids.length - 1], mids[0]]);
    }
    cutPreview = seg;
  }
  drawOverlay();
}

// ------------------------------------------------------------ knife (K)

/** A knife click: where it landed on the mesh, and its world point. */
interface KnifePick {
  pt: KnifePt;
  w: THREE.Vector3;
}
let noMenuUntil = 0;
let knife: { picks: KnifePick[]; hover: KnifePick | null; through: boolean; path: KnifePt[] } | null = null;

function startKnife() {
  if (!editObj()) return;
  if (modal) endModal(true);
  cutting = false;
  cutPreview = null;
  knife = { picks: [], hover: null, through: false, path: [] };
  updateKnife();
  hint();
  renderTools();
}

function endKnife(apply: boolean) {
  const k = knife;
  knife = null;
  drawOverlay();
  hint();
  renderTools();
  const o = editObj();
  if (!apply || !k || !o || k.picks.length < 2) return;
  const path = knifePath(o, k.picks, k.through);
  editOp(t("m3.knife"), (m) => knifeApply(m, path));
}

/** The point of the edited mesh under the mouse: a vertex or edge near it, else the surface. */
function knifePick(o: Obj3, cx: number, cy: number, through: boolean): KnifePick | null {
  const sv = screenVerts(o);
  const w = worldMatrix(o);
  const inv = w.clone().invert();
  let bv = -1,
    bd = 10;
  sv.forEach((p, i) => {
    if (!p) return;
    const d = Math.hypot(p.x - cx, p.y - cy);
    if (d < bd && (through || !view.hidden(p.p, o.id))) (bd = d), (bv = i);
  });
  if (bv >= 0) return { pt: { kind: "vert", v: bv }, w: sv[bv]!.p.clone() };
  const e = nearestEdge(o, sv, cx, cy, 8);
  if (e) {
    const pa = sv[e[0]]!.p,
      pb = sv[e[1]]!.p;
    const dir = pb.clone().sub(pa);
    const x = view.axisPoint(cx, cy, pa, dir);
    const tt = Math.max(0.001, Math.min(0.999, x.clone().sub(pa).dot(dir) / Math.max(1e-12, dir.lengthSq())));
    const at = pa.clone().lerp(pb, tt);
    if (through || !view.hidden(at, o.id)) return { pt: { kind: "edge", a: e[0], b: e[1], t: tt }, w: at };
  }
  const hit = view.pickSurface(cx, cy, o.id);
  const f = view.pickFace(cx, cy, o.id);
  if (!hit || !f) return null;
  const lp = hit.point.clone().applyMatrix4(inv);
  return { pt: { kind: "face", f: f.face, p: [lp.x, lp.y, lp.z] }, w: hit.point.clone() };
}

/**
 * The cut along the clicked points: between each two, the edges the drawn line crosses on the screen (the visible
 * ones, or all of them when cutting through), in order along the line.
 */
function knifePath(o: Obj3, picks: KnifePick[], through: boolean): KnifePt[] {
  const m = o.mesh!;
  const sv = screenVerts(o);
  const es = edges(m);
  const cam = view.camera;
  const persp = !(cam instanceof THREE.OrthographicCamera);
  const look = cam.getWorldDirection(new THREE.Vector3());
  const r = view.size;
  const scr = (p: THREE.Vector3) => {
    const s = view.toScreen(p);
    return s ? { x: s.x + r.left, y: s.y + r.top } : null;
  };
  const out: KnifePt[] = [];
  for (let i = 0; i < picks.length; i++) {
    const A = picks[i];
    if (i === 0) out.push(A.pt);
    const B = picks[i + 1];
    if (!B) break;
    const n = persp ? A.w.clone().sub(cam.position).cross(B.w.clone().sub(cam.position)) : B.w.clone().sub(A.w).cross(look);
    const sa = scr(A.w),
      sb = scr(B.w);
    if (n.lengthSq() < 1e-18 || !sa || !sb) {
      out.push(B.pt);
      continue;
    }
    n.normalize();
    const dx = sb.x - sa.x,
      dy = sb.y - sa.y;
    const l2 = dx * dx + dy * dy || 1;
    const eps = 1.5 / Math.sqrt(l2);
    const hits: { u: number; pt: KnifePt }[] = [];
    for (const [a, b] of es) {
      const pa = sv[a]?.p,
        pb = sv[b]?.p;
      if (!pa || !pb) continue;
      const da = n.dot(pa.clone().sub(A.w)),
        db = n.dot(pb.clone().sub(A.w));
      if ((da > 0 && db > 0) || (da < 0 && db < 0) || da === db) continue;
      const tt = da / (da - db);
      const x = pa.clone().lerp(pb, tt);
      const s = scr(x);
      if (!s) continue;
      const u = ((s.x - sa.x) * dx + (s.y - sa.y) * dy) / l2;
      if (u <= eps || u >= 1 - eps) continue;
      if (!through && view.hidden(x, o.id)) continue;
      const pt: KnifePt = tt < 1e-4 ? { kind: "vert", v: a } : tt > 1 - 1e-4 ? { kind: "vert", v: b } : { kind: "edge", a, b, t: tt };
      hits.push({ u, pt });
    }
    hits.sort((p, q) => p.u - q.u);
    for (const h0 of hits) out.push(h0.pt);
    out.push(B.pt);
  }
  return out;
}

function knifePtWorld(o: Obj3, q: KnifePt, w: THREE.Matrix4): THREE.Vector3 {
  const m = o.mesh!;
  if (q.kind === "vert") return v3(vget(m, q.v)).applyMatrix4(w);
  if (q.kind === "edge") return v3(vget(m, q.a)).lerp(v3(vget(m, q.b)), q.t).applyMatrix4(w);
  return v3(q.p).applyMatrix4(w);
}

function updateKnife() {
  const o = editObj();
  if (!knife || !o) return drawOverlay();
  knife.hover = mouse.in ? knifePick(o, mouse.x, mouse.y, knife.through) : null;
  const picks = knife.hover ? [...knife.picks, knife.hover] : knife.picks;
  knife.path = picks.length > 1 ? knifePath(o, picks, knife.through) : [];
  drawOverlay();
}

function drawKnife(g: CanvasRenderingContext2D) {
  const o = editObj();
  if (!knife || !o) return;
  const w = worldMatrix(o);
  const sc = (p: THREE.Vector3) => view.toScreen(p);
  const picks = knife.hover ? [...knife.picks, knife.hover] : knife.picks;
  g.strokeStyle = "#7ad7ff";
  g.lineWidth = 1.5;
  g.setLineDash([6, 4]);
  g.beginPath();
  picks.forEach((p, i) => {
    const s = sc(p.w);
    if (!s) return;
    if (i === 0) g.moveTo(s.x, s.y);
    else g.lineTo(s.x, s.y);
  });
  g.stroke();
  g.setLineDash([]);
  // the points the cut will make
  g.fillStyle = "#ffd27a";
  for (const q of knife.path) {
    const s = sc(knifePtWorld(o, q, w));
    if (s) g.fillRect(s.x - 2.5, s.y - 2.5, 5, 5);
  }
  g.fillStyle = "#7ad7ff";
  for (const p of picks) {
    const s = sc(p.w);
    if (!s) continue;
    g.beginPath();
    g.arc(s.x, s.y, p.pt.kind === "face" ? 3 : 4.5, 0, Math.PI * 2);
    g.fill();
  }
  g.lineWidth = 1;
}

// ------------------------------------------------------------ commands

function addObject(o: Obj3) {
  const b = snap();
  o.name = uniqueName(E.s, o.name);
  const at = view.controls.target;
  o.pos = [round3(at.x), round3(at.y), round3(at.z)];
  E.s.objs.push(o);
  E.sel = [o.id];
  E.active = o.id;
  commit(b, t("m3.add"));
}

/** A light probe for the fast render: reflections of the scene around it, or its bounced light. */
function addProbe(kind: "reflect" | "irradiance") {
  const o = emptyObj(t(kind === "reflect" ? "m3.pr.reflect" : "m3.pr.irradiance"));
  o.probe = { kind, radius: kind === "reflect" ? 4 : 20, strength: kind === "reflect" ? 1 : 0.5 };
  addObject(o);
  changed();
}

/** A Grease Pencil object: blank (straight into drawing) or drawing the scene's outlines (Line Art). */
function addPencil(lineArt: boolean) {
  const o = emptyObj(t(lineArt ? "m3.gp.lineArtName" : "m3.gp.name"));
  o.gp = newGP();
  if (lineArt) o.gp.lineart = newLineArt();
  addObject(o);
  if (lineArt) o.pos = [0, 0, 0];
  else setMode("draw");
  changed();
}
const round3 = (x: number) => Math.round(x * 1000) / 1000;

const PRIM_NAMES: Record<Primitive, I18nKey> = {
  cube: "m3.obj.cube",
  plane: "m3.obj.plane",
  grid: "m3.obj.grid",
  uvsphere: "m3.obj.uvsphere",
  icosphere: "m3.obj.icosphere",
  cylinder: "m3.obj.cylinder",
  cone: "m3.obj.cone",
  torus: "m3.obj.torus",
};

function addPrimitive(p: Primitive) {
  const eo = editObj();
  const mesh = primitiveMesh(p);
  if (eo) {
    // in edit mode the shape joins the edited mesh, at the view centre
    const b = snap();
    const m = eo.mesh!;
    const inv = worldMatrix(eo).invert();
    const at = view.controls.target.clone().applyMatrix4(inv);
    const base = vcount(m);
    for (let i = 0; i < vcount(mesh); i++) {
      const q = vget(mesh, i);
      m.v.push(q[0] + at.x, q[1] + at.y, q[2] + at.z);
    }
    for (let fi = 0; fi < mesh.f.length; fi++) {
      m.f.push(mesh.f[fi].map((v) => v + base));
      if (m.uv) m.uv.push(mesh.uv?.[fi] ?? mesh.f[fi].flatMap(() => [0, 0]));
    }
    E.vsel = new Set(Array.from({ length: vcount(mesh) }, (_, i) => base + i));
    eo.rev = nextRev();
    return commit(b, t(PRIM_NAMES[p]));
  }
  const smooth = p === "uvsphere" || p === "icosphere" || p === "torus" ? 180 : p === "cylinder" || p === "cone" ? 40 : 0;
  addObject(meshObj(t(PRIM_NAMES[p]), mesh, smooth));
}

/** A metaball; it melts with the active one's family when a metaball is active. */
function addMetaball(shape: MetaData["shape"]) {
  const act = activeObj();
  const o = meshObj(act?.meta ? act.name.split(".")[0] : t("m3.obj.meta"), { v: [], f: [] }, 180);
  o.meta = defaultMeta(shape);
  if (act?.meta) {
    // a new member of the family takes its settings and material
    o.meta.res = act.meta.res;
    o.meta.thresh = act.meta.thresh;
  }
  if (act?.mat && act.meta) o.mat = structuredClone(act.mat);
  addObject(o);
}

/** A lattice; around the selected meshes when there are some (they get a lattice modifier on it). */
function addLattice() {
  const ms = E.mode === "object" ? selObjs().filter((o) => o.mesh && !o.lattice && !o.path) : [];
  const res: V3 = [3, 3, 3];
  const o = meshObj(t("m3.obj.lattice"), latticeMesh(res));
  o.lattice = { res, interp: "bspline" };
  o.render = false;
  if (!ms.length) return addObject(o);
  const box = new THREE.Box3();
  for (const x of ms) {
    const fm = finalMesh(x, false, false, null, E.s);
    const bb = fm ? bounds(fm) : null;
    if (!bb) continue;
    const w = worldMatrix(x);
    for (let i = 0; i < 8; i++) box.expandByPoint(new THREE.Vector3(i & 1 ? bb.max[0] : bb.min[0], i & 2 ? bb.max[1] : bb.min[1], i & 4 ? bb.max[2] : bb.min[2]).applyMatrix4(w));
  }
  const b = snap();
  o.name = uniqueName(E.s, o.name);
  const c = box.getCenter(new THREE.Vector3()),
    sz = box.getSize(new THREE.Vector3());
  o.pos = [round3(c.x), round3(c.y), round3(c.z)];
  // a little larger than the meshes, so the outer points do not sit on them
  o.scl = [round3(Math.max(0.05, sz.x * 0.52)), round3(Math.max(0.05, sz.y * 0.52)), round3(Math.max(0.05, sz.z * 0.52))];
  E.s.objs.push(o);
  for (const x of ms) {
    (x.mods ??= []).push({ type: "lattice", target: o.id, strength: 1, on: true });
    x.rev = nextRev();
  }
  E.sel = [o.id];
  E.active = o.id;
  commit(b, t("m3.obj.lattice"));
}

/** A path (a chain of points to shape in edit mode); the selected meshes follow it with a path modifier. */
function addPath() {
  const ms = E.mode === "object" ? selObjs().filter((o) => o.mesh && !o.lattice && !o.path) : [];
  const n = 5;
  const v: number[] = [];
  const e: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    v.push(-2 + i, 0, 0);
    if (i) e.push([i - 1, i]);
  }
  const o = meshObj(t("m3.obj.path"), { v, f: [], e });
  o.path = true;
  o.render = false;
  if (!ms.length) return addObject(o);
  const b = snap();
  o.name = uniqueName(E.s, o.name);
  const a = ms[0];
  const w = new THREE.Vector3().setFromMatrixPosition(worldMatrix(a));
  // the path starts where the mesh is, so the mesh does not jump
  o.pos = [round3(w.x + 2), round3(w.y), round3(w.z)];
  E.s.objs.push(o);
  for (const x of ms) {
    (x.mods ??= []).push({ type: "curve", target: o.id, axis: 0, offset: 0, on: true });
    x.rev = nextRev();
  }
  E.sel = [o.id];
  E.active = o.id;
  commit(b, t("m3.obj.path"));
}

const LIGHT_NAMES: Record<LightType, I18nKey> = { point: "m3.l.point", sun: "m3.l.sun", spot: "m3.l.spot", area: "m3.l.area" };
function addLight(type: LightType) {
  const o = lightObj(t(LIGHT_NAMES[type]), type);
  if (type === "sun") o.rot = [-55, 30, 0];
  if (type === "spot" || type === "area") o.rot = [-90, 0, 0];
  addObject(o);
  if (type !== "sun") o.pos[1] += 3;
}

// ------------------------------------------------------------ node editor

let nodesEl: (HTMLElement & { render: () => void; sync: () => void }) | null = null;

function toggleNodes() {
  E.nodesOpen = !E.nodesOpen;
  if (nodesEl) {
    nodesEl.hidden = !E.nodesOpen;
    if (E.nodesOpen) nodesEl.render();
  }
  changed("head");
}
export const openNodes = () => !E.nodesOpen && toggleNodes();

let compEl: (HTMLElement & { render: () => void; sync: () => void }) | null = null;
function toggleComp() {
  E.compOpen = !E.compOpen;
  if (compEl) {
    compEl.hidden = !E.compOpen;
    if (E.compOpen) compEl.render();
  }
  changed("head");
}

// ------------------------------------------------------------ physics and particles

const FIELD_NAMES: Record<FieldType, I18nKey> = { wind: "m3.fd.wind", force: "m3.fd.force", vortex: "m3.fd.vortex", turbulence: "m3.fd.turbulence", drag: "m3.fd.drag" };

function addField(ty: FieldType) {
  const o = emptyObj(t(FIELD_NAMES[ty]));
  o.field = defaultField(ty);
  addObject(o);
}

/** Makes the selected meshes rigid bodies (or stops them being ones). */
function setBodies(type: "active" | "passive" | null) {
  const ms = selObjs().filter((o) => o.mesh);
  if (!ms.length) return;
  const b = snap();
  for (const o of ms) {
    if (!type) {
      if (o.body?.type === "active" && o.body.rest) (o.pos = o.body.rest.pos.slice() as V3), (o.rot = o.body.rest.rot.slice() as V3);
      delete o.body;
    } else o.body = { ...defaultBody(type), shape: type === "passive" ? "mesh" : "hull", rest: { pos: o.pos.slice() as V3, rot: o.rot.slice() as V3 } };
  }
  commit(b, t(type === "active" ? "m3.ph.addActive" : type === "passive" ? "m3.ph.addPassive" : "m3.ph.removeBody"));
}

function addParticles(kind: "emit" | "hair") {
  const o = activeObj();
  if (!o?.mesh) return;
  const b = snap();
  const ps = defaultParticles(t(kind === "hair" ? "m3.pt.hair" : "m3.pt.particles"), kind);
  ps.start = E.s.start;
  ps.end = Math.min(E.s.end, E.s.start + 60);
  (o.parts ??= []).push(ps);
  showPropsTab("parts");
  commit(b, t("m3.pt.add"));
}

async function bakePhysics() {
  toast(t("m3.ph.baking"));
  await bakeBodies(E.s);
  for (const o of E.s.objs) for (const ps of o.parts ?? []) if (ps.on && ps.kind === "emit") particlesAt(E.s, o, ps, E.s.end);
  for (const o of E.s.objs) for (const ps of o.parts ?? []) if (ps.on && ps.kind === "hair" && ps.dyn?.on) hairAt(E.s, o, ps, E.s.end);
  for (const o of E.s.objs) if (o.cloth) clothAt(E.s, o, E.s.end);
  for (const o of E.s.objs)
    if (o.fluid?.role === "domain") {
      // frame by frame, letting the window breathe between
      for (let f = E.s.start; f <= E.s.end; f++) {
        if (o.fluid.type === "smoke") smokeAt(E.s, o, f);
        else liquidAt(E.s, o, f);
        if ((f - E.s.start) % 4 === 3) await new Promise((r) => setTimeout(r));
      }
    }
  applySim(E.s);
  changed("scene", "panels");
}

function clearPhysics() {
  clearBodyCache();
  clearParticleCaches();
  clearHairCaches();
  clearClothCaches();
  clearFluidCaches();
  applySim(E.s);
  changed("scene", "panels");
}

function physicsMenu(): MenuItem[] {
  const o = activeObj();
  const mesh = !!o?.mesh;
  return [
    { label: t("m3.ph.addActive"), disabled: !mesh, run: () => setBodies("active") },
    { label: t("m3.ph.addPassive"), disabled: !mesh, run: () => setBodies("passive") },
    { label: t("m3.ph.removeBody"), disabled: !selObjs().some((x) => x.body), run: () => setBodies(null) },
    {
      label: t("m3.jt.connect"),
      disabled: !selObjs().some((x) => x.body && x.mesh),
      run: () => {
        const b = snap();
        const made = connectBodies(E.s, selObjs());
        if (!made.length) return;
        E.sel = made.map((x) => x.id);
        E.active = made[made.length - 1].id;
        commit(b, t("m3.jt.connect"));
      },
    },
    { label: t("m3.rp.rope"), disabled: !selObjs().length, run: () => ropeCmd("rope", selObjs()) },
    { label: t("m3.rp.chain"), disabled: !selObjs().length, run: () => ropeCmd("chain", selObjs()) },
    { label: t("m3.fr.do"), disabled: !mesh, run: () => fractureCmd(o ?? undefined) },
    { sep: true },
    {
      label: t("m3.ph.collisionOn"),
      disabled: !mesh,
      checked: !!o?.collision,
      run: () => {
        const b = snap();
        if (o!.collision) delete o!.collision;
        else o!.collision = { bounce: 0.3, friction: 0.2, kill: false };
        commit(b, t("m3.ph.collision"));
      },
    },
    { label: t("m3.pt.addEmit"), disabled: !mesh, run: () => addParticles("emit") },
    { label: t("m3.pt.addHair"), disabled: !mesh, run: () => addParticles("hair") },
    { sep: true },
    { label: t("m3.ph.bake"), run: () => void bakePhysics() },
    { label: t("m3.ph.clearCache"), run: clearPhysics },
  ];
}

function addArmature() {
  const ae = armEdit();
  if (ae) return addBone();
  addObject(armatureObj(t("m3.obj.armature"), t("m3.obj.bone")));
}

async function addText() {
  const o = meshObj(t("m3.obj.text"), { v: [], f: [] }, 30);
  o.text = defaultText();
  addObject(o);
  await rebuildText(o);
}

function addCamera() {
  const o = cameraObj(t("m3.obj.camera"));
  addObject(o);
  // where the view is, looking where the view looks
  view.camera.updateMatrixWorld();
  setWorldMatrix(o, view.camera.matrixWorld.clone());
  if (!E.s.cam) E.s.cam = o.id;
  changed();
}

function deleteSelected() {
  if (editObj()) return deleteMenu();
  if (armEdit()) return deleteBonesCmd();
  if (poseObj() || paintObj()) return;
  const del = new Set(E.sel);
  if (!del.size) return;
  const b = snap();
  // children of a deleted object stay where they are, under its parent
  for (const o of E.s.objs)
    if (o.parent && del.has(o.parent) && !del.has(o.id)) {
      const w = worldMatrix(o);
      let p = byId(E.s, o.parent);
      while (p && del.has(p.id)) p = byId(E.s, p.parent);
      o.parent = p?.id ?? null;
      setWorldMatrix(o, w);
    }
  E.s.objs = E.s.objs.filter((o) => !del.has(o.id));
  E.s.tracks = E.s.tracks.filter((tr) => !del.has(tr.obj));
  if (E.s.cam && del.has(E.s.cam)) E.s.cam = E.s.objs.find((o) => o.kind === "camera")?.id ?? null;
  E.sel = [];
  E.active = null;
  commit(b, t("m3.delete"));
}

function duplicate() {
  const eo = editObj();
  if (eo) {
    const m = eo.mesh!;
    const fs = facesOf(m, E.vsel);
    if (!fs.length && !E.vsel.size) return;
    const b = snap();
    const map = new Map<number, number>();
    for (const v of E.vsel) {
      map.set(v, vcount(m));
      m.v.push(...vget(m, v));
    }
    for (const fi of fs) {
      m.f.push(m.f[fi].map((v) => map.get(v)!));
      if (m.uv) m.uv.push(m.uv[fi].slice());
    }
    E.vsel = new Set(map.values());
    eo.rev = nextRev();
    changed("scene");
    return startModal("grab", t("m3.duplicate"), { before: b });
  }
  const roots = movingRoots();
  if (!roots.length) return;
  const b = snap();
  const ids = new Map<string, string>();
  const made: Obj3[] = [];
  const copy = (o: Obj3, parent: string | null) => {
    const c: Obj3 = structuredClone(o);
    c.id = newId();
    c.name = uniqueName(E.s, o.name);
    c.parent = parent;
    c.rev = nextRev();
    ids.set(o.id, c.id);
    E.s.objs.push(c);
    made.push(c);
    for (const k of childrenOf(E.s, o.id)) if (!ids.has(k.id) && !made.includes(k)) copy(k, c.id);
  };
  for (const o of roots) copy(o, o.parent);
  for (const tr of [...E.s.tracks]) {
    const n = ids.get(tr.obj);
    if (n) E.s.tracks.push({ obj: n, prop: tr.prop, keys: structuredClone(tr.keys) });
  }
  E.sel = roots.map((o) => ids.get(o.id)!);
  E.active = ids.get(E.active ?? "") ?? E.sel[0];
  changed();
  startModal("grab", t("m3.duplicate"), { before: b });
}

function doParent(id: string, parent: string | null) {
  const o = byId(E.s, id);
  if (!o || (parent && isUnder(E.s, parent, id))) return;
  const b = snap();
  const w = worldMatrix(o);
  o.parent = parent;
  setWorldMatrix(o, w);
  commit(b, t("m3.parent"));
}

/** Ctrl+P: with an armature active and meshes selected, binding the meshes to its bones. */
function parentMenu() {
  if (armEdit()) return boneParentMenu();
  const a = activeObj();
  if (a?.arm && selObjs().some((o) => o.mesh && o.id !== a.id))
    return showMenu(mouse.x || innerWidth / 2, mouse.y || innerHeight / 2, [
      { label: t("m3.parentObject"), run: parentSelected },
      { label: t("m3.parentEmpty"), run: () => bindArmature(false) },
      { label: t("m3.parentAuto"), run: () => bindArmature(true) },
    ]);
  parentSelected();
}

function bindArmature(auto: boolean) {
  const a = activeObj();
  if (!a?.arm) return;
  const b = snap();
  for (const o of selObjs()) {
    if (!o.mesh || o.id === a.id) continue;
    if (o.parent !== a.id && !isUnder(E.s, a.id, o.id)) {
      const w = worldMatrix(o);
      o.parent = a.id;
      setWorldMatrix(o, w);
    }
    o.skin = a.id;
    o.mesh.w = auto ? autoWeights(E.s, o, a) : Object.fromEntries(a.arm.bones.filter((x) => x.deform).map((x) => [x.id, new Array(vcount(o.mesh!)).fill(0)]));
    o.rev = nextRev();
  }
  commit(b, t(auto ? "m3.parentAuto" : "m3.parentEmpty"));
}

/** Stops an armature bending the selected meshes (their weights stay). */
function unbindArmature() {
  const b = snap();
  for (const o of selObjs()) if (o.skin) (o.skin = undefined), (o.rev = nextRev());
  commit(b, t("m3.unbind"));
}

function parentSelected() {
  const a = activeObj();
  if (!a || E.sel.length < 2) return toast(t("m3.parentHint"), "error");
  const b = snap();
  for (const o of selObjs()) {
    if (o.id === a.id || isUnder(E.s, a.id, o.id)) continue;
    const w = worldMatrix(o);
    o.parent = a.id;
    setWorldMatrix(o, w);
  }
  commit(b, t("m3.parent"));
}

function clearParent() {
  const b = snap();
  for (const o of selObjs()) {
    if (!o.parent) continue;
    const w = worldMatrix(o);
    o.parent = null;
    setWorldMatrix(o, w);
  }
  commit(b, t("m3.clearParent"));
}

function joinMeshes() {
  const a = activeObj();
  const others = selObjs().filter((o) => o.mesh && o.id !== a?.id);
  if (!a?.mesh || !others.length) return toast(t("m3.joinHint"), "error");
  const b = snap();
  const inv = worldMatrix(a).invert();
  const m = a.mesh;
  for (const o of others) {
    const src = finalMesh(o, false, false, null, E.s)!;
    const tm = inv.clone().multiply(worldMatrix(o));
    const base = vcount(m);
    for (let i = 0; i < vcount(src); i++) {
      const p = v3(vget(src, i)).applyMatrix4(tm);
      m.v.push(p.x, p.y, p.z);
    }
    src.f.forEach((f, fi) => {
      m.f.push(f.map((v) => v + base));
      if (m.uv) m.uv.push(src.uv?.[fi] ?? f.flatMap(() => [0, 0]));
    });
  }
  const gone = new Set(others.map((o) => o.id));
  for (const o of E.s.objs) if (o.parent && gone.has(o.parent)) doParentRaw(o, a.id);
  E.s.objs = E.s.objs.filter((o) => !gone.has(o.id));
  E.s.tracks = E.s.tracks.filter((tr) => !gone.has(tr.obj));
  E.sel = [a.id];
  a.rev = nextRev();
  commit(b, t("m3.join"));
}
function doParentRaw(o: Obj3, parent: string) {
  const w = worldMatrix(o);
  o.parent = parent;
  setWorldMatrix(o, w);
}

/** Edit mode: the selected faces become an object of their own. */
function separate() {
  const eo = editObj();
  if (!eo) return;
  const m = eo.mesh!;
  const fs = new Set(facesOf(m, E.vsel));
  if (!fs.size) return toast(t("m3.selectFaces"), "error");
  const b = snap();
  const part: MeshData = { v: m.v.slice(), f: [...fs].map((i) => m.f[i].slice()), uv: m.uv ? [...fs].map((i) => m.uv![i].slice()) : undefined };
  removeUnusedAll(part);
  deleteFaces(m, fs, true);
  const n: Obj3 = { ...structuredClone(eo), id: newId(), name: uniqueName(E.s, eo.name), mesh: part, rev: nextRev() };
  n.parent = eo.parent;
  E.s.objs.push(n);
  E.vsel = new Set();
  eo.rev = nextRev();
  commit(b, t("m3.separate"));
}
function removeUnusedAll(m: MeshData) {
  const used = new Set<number>();
  m.f.forEach((f) => f.forEach((v) => used.add(v)));
  const map: number[] = [];
  const v: number[] = [];
  for (let i = 0; i < vcount(m); i++)
    if (used.has(i)) {
      map[i] = v.length / 3;
      v.push(...vget(m, i));
    }
  m.v = v;
  m.f = m.f.map((f) => f.map((i) => map[i]));
}

function applyTransform(what: "loc" | "rot" | "scl" | "all") {
  const b = snap();
  for (const o of selObjs()) {
    const kids = childrenOf(E.s, o.id).map((k) => ({ k, w: worldMatrix(k) }));
    const L = localMatrix(o);
    if (what === "loc" || what === "all") o.pos = [0, 0, 0];
    if (what === "rot" || what === "all") o.rot = [0, 0, 0];
    if (what === "scl" || what === "all") o.scl = [1, 1, 1];
    // the mesh takes what the object no longer does: v' = L'^-1 * L * v
    const M = localMatrix(o).invert().multiply(L);
    if (o.mesh) {
      for (let i = 0; i < vcount(o.mesh); i++) {
        const p = v3(vget(o.mesh, i)).applyMatrix4(M);
        vset(o.mesh, i, [p.x, p.y, p.z]);
      }
      if (M.determinant() < 0) flipFaces(o.mesh, new Set(o.mesh.f.map((_, i) => i)));
      o.rev = nextRev();
    }
    for (const { k, w } of kids) setWorldMatrix(k, w);
  }
  commit(b, t("m3.applyTransform"));
}

function originToGeometry() {
  const b = snap();
  for (const o of selObjs()) {
    if (!o.mesh) continue;
    const bb = bounds(o.mesh);
    if (!bb) continue;
    const c: V3 = [(bb.min[0] + bb.max[0]) / 2, (bb.min[1] + bb.max[1]) / 2, (bb.min[2] + bb.max[2]) / 2];
    const kids = childrenOf(E.s, o.id).map((k) => ({ k, w: worldMatrix(k) }));
    const w = worldMatrix(o);
    for (let i = 0; i < vcount(o.mesh); i++) {
      const p = vget(o.mesh, i);
      vset(o.mesh, i, [p[0] - c[0], p[1] - c[1], p[2] - c[2]]);
    }
    setWorldMatrix(o, w.multiply(new THREE.Matrix4().makeTranslation(c[0], c[1], c[2])));
    o.rev = nextRev();
    for (const { k, w: kw } of kids) setWorldMatrix(k, kw);
  }
  commit(b, t("m3.originToGeom"));
}

function shade(angle: number) {
  const b = snap();
  for (const o of selObjs()) if (o.mesh) o.smooth = angle;
  commit(b, t("m3.shading"));
}

function clearTransform(k: "pos" | "rot" | "scl") {
  const po = poseObj();
  if (po) {
    const b = snap();
    for (const id of E.bsel) {
      const p = ((po.pose ??= {})[id] ??= restPose());
      p[k] = k === "scl" ? [1, 1, 1] : [0, 0, 0];
    }
    autoKeyAfter(poseProps([...E.bsel], [k]), [po]);
    return commit(b, t("m3.clear"));
  }
  const b = snap();
  for (const o of selObjs()) o[k] = k === "scl" ? [1, 1, 1] : [0, 0, 0];
  autoKeyAfter([k]);
  commit(b, t("m3.clear"));
}

function hide(selected: boolean) {
  const b = snap();
  const sel = new Set(E.sel);
  for (const o of E.s.objs) if (sel.has(o.id) === selected) o.visible = false;
  if (selected) E.sel = [];
  commit(b, t("m3.hide"));
}
function unhide() {
  const b = snap();
  for (const o of E.s.objs) o.visible = true;
  commit(b, t("m3.unhide"));
}

function selectAll(mode: "all" | "none" | "invert") {
  const ae = armEdit() ?? poseObj();
  if (ae) {
    const all = E.mode === "edit" ? joints(ae.arm!) : ae.arm!.bones.map((b) => b.id);
    const cur = E.mode === "edit" ? new Set(selJoints(ae)) : E.bsel;
    E.bsel = new Set(mode === "all" ? all : mode === "none" ? [] : all.filter((k) => !cur.has(k)));
    return changed("scene", "panels", "head");
  }
  const eo = editObj();
  if (eo) {
    const n = vcount(eo.mesh!);
    if (mode === "all") E.vsel = new Set(Array.from({ length: n }, (_, i) => i));
    else if (mode === "none") E.vsel = new Set();
    else E.vsel = new Set(Array.from({ length: n }, (_, i) => i).filter((i) => !E.vsel.has(i)));
    return changed("scene", "head");
  }
  const vis = E.s.objs.filter((o) => o.visible).map((o) => o.id);
  E.sel = mode === "all" ? vis : mode === "none" ? [] : vis.filter((id) => !E.sel.includes(id));
  E.active = E.sel.includes(E.active ?? "") ? E.active : E.sel[0] ?? null;
  changed("sel", "outliner", "panels", "timeline", "head");
}

// ---- edit-mode operations

function editOp(label: string, f: (m: MeshData, o: Obj3) => Set<number> | void, grab?: "normal" | "free" | "inset") {
  const o = editObj();
  if (!o) return;
  const b = snap();
  const m = o.mesh!;
  const res = f(m, o);
  if (res) E.vsel = res;
  o.rev = nextRev();
  changed("scene", "head");
  if (grab === "normal" || grab === "free") {
    // after an extrusion: move along the faces' normal (or freely for edges and vertices)
    let axis: THREE.Vector3 | undefined;
    if (grab === "normal") {
      const fs = facesOf(m, E.vsel);
      const n = new THREE.Vector3();
      for (const fi of fs) n.add(v3(faceNormal(m, m.f[fi])));
      if (n.lengthSq() > 1e-9) axis = n.normalize().transformDirection(worldMatrix(o));
    }
    startModal("grab", label, { axis, axisName: axis ? t("m3.normal") : "", before: b });
    return;
  }
  if (grab === "inset") return;
  commit(b, label);
}

function extrude() {
  const o = editObj();
  if (!o || !E.vsel.size) return toast(t("m3.selectFirst"), "error");
  const fs = facesOf(o.mesh!, E.vsel);
  if (fs.length) editOp(t("m3.extrude"), (m) => extrudeFaces(m, new Set(fs)), "normal");
  else editOp(t("m3.extrude"), (m) => extrudeEdges(m, E.vsel), "free");
}

function inset() {
  const o = editObj();
  if (!o) return;
  const m = o.mesh!;
  const fs = facesOf(m, E.vsel);
  if (!fs.length) return toast(t("m3.selectFaces"), "error");
  const b = snap();
  // outer corners and centres before the inset, so the mouse can slide the inner ones between them
  const info = fs.map((fi) => ({ corners: m.f[fi].map((v) => vget(m, v)), c: faceCenter(m, m.f[fi]) }));
  const inner = insetFaces(m, new Set(fs), 0);
  const slides: { i: number; from: V3; to: V3 }[] = [];
  fs.forEach((fi, k) => m.f[fi].forEach((v, j) => slides.push({ i: v, from: info[k].corners[j], to: info[k].c })));
  E.vsel = inner;
  o.rev = nextRev();
  startModal("inset", t("m3.inset"), { before: b });
  if (modal) modal.inset = slides;
  updateModal();
}

function deleteMenu() {
  const o = editObj();
  if (!o) return;
  const r = { x: mouse.x || innerWidth / 2, y: mouse.y || innerHeight / 2 };
  showMenu(r.x, r.y, [
    { label: t("m3.delVerts"), run: () => editOp(t("m3.delete"), (m) => (deleteVerts(m, E.vsel), new Set<number>())) },
    { label: t("m3.delEdges"), run: () => editOp(t("m3.delete"), (m) => (deleteEdges(m, E.vsel), new Set<number>())) },
    { label: t("m3.delFaces"), run: () => editOp(t("m3.delete"), (m) => (deleteFaces(m, new Set(facesOf(m, E.vsel)), true), new Set<number>())) },
    { label: t("m3.delOnlyFaces"), run: () => editOp(t("m3.delete"), (m) => (deleteFaces(m, new Set(facesOf(m, E.vsel)), false), new Set<number>())) },
    { sep: true },
    { label: t("m3.dissolveVerts"), run: () => dissolveCmd("verts") },
    { label: t("m3.dissolveEdges"), run: () => dissolveCmd("edges") },
    { label: t("m3.dissolveFaces"), run: () => dissolveCmd("faces") },
  ]);
}

// ------------------------------------------------------------ snapping and proportional editing switches

function toggleSnap() {
  E.snap.on = !E.snap.on;
  toast(t(E.snap.on ? "m3.snapOn" : "m3.snapOff"));
  if (gz === null) updateGizmo();
  changed("head");
}
function toggleProp() {
  E.prop.on = !E.prop.on;
  toast(t(E.prop.on ? "m3.propOn" : "m3.propOff"));
  changed("head");
  drawOverlay();
}
const SNAP_NAMES: Record<typeof E.snap.to, I18nKey> = { increment: "m3.snap.increment", grid: "m3.snap.grid", vert: "m3.snap.vert", edge: "m3.snap.edge", face: "m3.snap.face" };
const FALLOFF_NAMES: Record<typeof E.prop.falloff, I18nKey> = { smooth: "m3.fo.smooth", sphere: "m3.fo.sphere", root: "m3.fo.root", linear: "m3.fo.linear", sharp: "m3.fo.sharp", const: "m3.fo.const" };
function snapMenu(): MenuItem[] {
  return [
    { label: t("m3.snapping"), shortcut: "Shift+Tab", checked: E.snap.on, run: toggleSnap },
    { sep: true },
    ...(Object.keys(SNAP_NAMES) as (typeof E.snap.to)[]).map((k) => ({ label: t(SNAP_NAMES[k]), checked: E.snap.to === k, run: () => ((E.snap.to = k), (E.snap.on = true), changed("head")) })),
    { sep: true },
    { label: t("m3.snapHint"), disabled: true },
  ];
}
function propMenu(): MenuItem[] {
  return [
    { label: t("m3.propEdit"), shortcut: "O", checked: E.prop.on, run: toggleProp },
    { label: t("m3.propConnected"), checked: E.prop.connected, run: () => ((E.prop.connected = !E.prop.connected), changed("head")) },
    { sep: true },
    ...(Object.keys(FALLOFF_NAMES) as (typeof E.prop.falloff)[]).map((k) => ({ label: t(FALLOFF_NAMES[k]), checked: E.prop.falloff === k, run: () => ((E.prop.falloff = k), (E.prop.on = true), changed("head")) })),
    { sep: true },
    { label: t("m3.propHint"), disabled: true },
  ];
}

// ------------------------------------------------------------ the last operation's settings (changed after the fact)

interface OpField {
  key: string;
  label: string;
  kind: "num" | "int" | "deg" | "axis" | "check";
  min?: number;
  max?: number;
}
let opEl: HTMLElement | null = null;
let opBefore: ReturnType<typeof snap> | null = null;

function closeOpPanel() {
  opEl?.remove();
  opEl = null;
  opBefore = null;
}

/**
 * Runs an edit operation and shows its settings in a small panel over the view: changing one redoes the operation
 * from the state before it with the new values (the undo history keeps one step). The panel goes with the next action.
 */
function runOp<P extends Record<string, number | boolean>>(label: string, params: P, fields: OpField[], run: (p: P) => boolean | void) {
  const o = editObj();
  if (!o) return;
  closeOpPanel();
  const before = snap();
  if (run(params) === false) return;
  o.rev = nextRev();
  commit(before, label);
  opBefore = before;
  const again = () => {
    if (!opBefore || undoTop() !== opBefore) return closeOpPanel();
    const keepPanel = opEl;
    restoreSnap(opBefore);
    opEl = keepPanel;
    const eo = editObj();
    if (!eo) return closeOpPanel();
    run(params);
    eo.rev = nextRev();
    E.dirty = true;
    changed("scene", "head");
  };
  const ctl = (f: OpField) => {
    const v = params[f.key];
    if (f.kind === "check") {
      const c = h("input", { type: "checkbox", class: "chk", checked: !!v }) as HTMLInputElement;
      c.addEventListener("change", () => ((params as Record<string, number | boolean>)[f.key] = c.checked, again()));
      return h("label", { class: "s3-chk" }, c, h("span", {}, f.label));
    }
    if (f.kind === "axis") {
      const s = h("select", { class: "sel s3-sel" }, ...["X", "Y", "Z", t("m3.viewAxis")].map((l, i) => h("option", { value: String(i) }, l))) as HTMLSelectElement;
      s.value = String(v);
      s.addEventListener("change", () => (((params as Record<string, number | boolean>)[f.key] = Number(s.value)), again()));
      return h("div", { class: "s3-prow" }, h("span", { class: "s3-plabel" }, f.label), h("div", { class: "s3-pctl" }, s));
    }
    const el = scrub({
      value: Number(v),
      step: f.kind === "deg" ? 1 : f.kind === "int" ? 0.05 : 0.01,
      decimals: f.kind === "num" ? 3 : 0,
      min: f.min,
      max: f.max,
      unit: f.kind === "deg" ? "°" : undefined,
      onInput: (x) => {
        (params as Record<string, number | boolean>)[f.key] = f.kind === "int" ? Math.round(x) : x;
        again();
      },
      onEnd: () => {},
    });
    return h("div", { class: "s3-prow" }, h("span", { class: "s3-plabel" }, f.label), h("div", { class: "s3-pctl" }, el));
  };
  opEl = h("div", { class: "s3-oppanel" }, h("div", { class: "s3-sech" }, label, iconButton("x", t("m3.close"), closeOpPanel, "s3-ib")), ...fields.map(ctl));
  opEl.addEventListener("pointerdown", (e) => e.stopPropagation());
  opEl.addEventListener("keydown", (e) => e.stopPropagation());
  view.el.append(opEl);
}

function subdivideCmd() {
  const o = editObj();
  if (!o) return;
  if (!facesOf(o.mesh!, E.vsel).length) return toast(t("m3.selectFaces"), "error");
  const faces0 = facesOf(o.mesh!, E.vsel);
  runOp(t("m3.subdivide"), { cuts: 1 }, [{ key: "cuts", label: t("m3.cuts"), kind: "int", min: 1, max: 20 }], (p) => {
    E.vsel = subdivideFaces(editObj()!.mesh!, new Set(faces0), p.cuts as number);
  });
}

function bridgeCmd() {
  const o = editObj();
  if (!o) return;
  if (E.vsel.size < 4) return toast(t("m3.bridgeHint"), "error");
  const b = snap();
  const r = bridgeLoops(o.mesh!, E.vsel);
  if (r === "count" || r === "loops") {
    restoreSnap(b);
    return toast(t(r === "count" ? "m3.bridgeCount" : "m3.bridgeHint"), "error");
  }
  E.vsel = r;
  o.rev = nextRev();
  commit(b, t("m3.bridge"));
}

function dissolveCmd(what: "verts" | "edges" | "faces") {
  editOp(t("m3.dissolve"), (m) => {
    const n = what === "verts" ? dissolveVerts(m, E.vsel) : what === "edges" ? dissolveSelectedEdges(m, E.vsel) : dissolveFaces(m, E.vsel);
    if (!n && what !== "verts") toast(t("m3.dissolveNone"), "error");
    return new Set<number>();
  });
}

/** Spin: the selection swept around an axis through the view's centre, in steps (faces sweep into a solid). */
function spinCmd() {
  const o = editObj();
  if (!o || !E.vsel.size) return toast(t("m3.selectFirst"), "error");
  const sel0 = new Set(E.vsel);
  const fwd = view.camera.getWorldDirection(new THREE.Vector3());
  const big = [Math.abs(fwd.x), Math.abs(fwd.y), Math.abs(fwd.z)];
  // the axis facing the view the most
  const axis0 = big.indexOf(Math.max(...big));
  const centre = view.controls.target.clone();
  runOp(
    t("m3.spin"),
    { angle: 360, steps: 12, axis: axis0, merge: true },
    [
      { key: "angle", label: t("m3.angle"), kind: "deg", min: -3600, max: 3600 },
      { key: "steps", label: t("m3.steps"), kind: "int", min: 1, max: 256 },
      { key: "axis", label: t("m3.axis"), kind: "axis" },
      { key: "merge", label: t("m3.spinMerge"), kind: "check" },
    ],
    (p) => {
      const eo = editObj()!;
      const m = eo.mesh!;
      const w = worldMatrix(eo),
        inv = w.clone().invert();
      const ax = (p.axis as number) === 3 ? fwd.clone() : new THREE.Vector3((p.axis as number) === 0 ? 1 : 0, (p.axis as number) === 1 ? 1 : 0, (p.axis as number) === 2 ? 1 : 0);
      const steps = Math.max(1, Math.round(p.steps as number));
      const full = Math.abs(Math.abs(p.angle as number) - 360) < 1e-6 && (p.merge as boolean);
      const da = ((p.angle as number) * DEG) / steps;
      const rot = new THREE.Matrix4().makeTranslation(centre.x, centre.y, centre.z).multiply(new THREE.Matrix4().makeRotationAxis(ax, da)).multiply(new THREE.Matrix4().makeTranslation(-centre.x, -centre.y, -centre.z));
      const first = new Set(sel0);
      let cur = new Set(sel0);
      const faceMode = facesOf(m, cur).length > 0;
      for (let s = 0; s < steps; s++) {
        const next = faceMode ? extrudeFaces(m, new Set(facesOf(m, cur))) : extrudeEdges(m, cur);
        for (const i of next) {
          const q = v3(vget(m, i)).applyMatrix4(w).applyMatrix4(rot).applyMatrix4(inv);
          vset(m, i, [q.x, q.y, q.z]);
        }
        cur = next;
      }
      // a full turn closes: the last ring joins the first
      if (full) mergeByDistance(m, 1e-4, new Set([...first, ...cur]));
      E.vsel = new Set([...cur].filter((i) => i < vcount(m)));
    },
  );
}

function mergeMenu() {
  showMenu(mouse.x || innerWidth / 2, mouse.y || innerHeight / 2, [
    { label: t("m3.mergeCenter"), run: () => editOp(t("m3.merge"), (m) => {
      const k = mergeVerts(m, E.vsel);
      return k >= 0 ? new Set([k]) : new Set<number>();
    }) },
    { label: t("m3.mergeDistance"), run: () => editOp(t("m3.merge"), (m) => {
      const n = mergeByDistance(m, 1e-3);
      toast(t("m3.mergedN", { n }));
      return new Set<number>();
    }) },
  ]);
}

function selectLinked(underMouse: boolean) {
  const o = editObj();
  if (!o) return;
  let seed = E.vsel;
  if (underMouse) {
    const h2 = editPick(mouse.x, mouse.y);
    if (!h2) return;
    seed = new Set(h2.verts);
    const l = linked(o.mesh!, seed);
    l.forEach((v) => E.vsel.add(v));
  } else E.vsel = linked(o.mesh!, seed);
  changed("scene", "head");
}

/** The mode Tab goes back to from edit mode. */
let lastMode: Mode = "object";

function setMode(m: Mode) {
  let o = activeObj();
  // posing from a bent mesh: its armature becomes the active object
  const rig = m === "pose" && o && !o.arm && o.skin ? byId(E.s, o.skin) : undefined;
  if (rig?.arm) {
    o = rig;
    E.active = rig.id;
  }
  if (m !== "object") {
    if (!modeFits(m, o)) return toast(t(m === "edit" ? "m3.editNeedsMesh" : m === "pose" ? "m3.poseNeedsArm" : m === "weight" ? "m3.weightNeedsSkin" : m === "texture" ? "m3.tp.needsMesh" : m === "draw" ? "m3.gp.needsPencil" : "m3.sculptNeedsMesh"), "error");
    E.sel = [o!.id];
  }
  if (modal) endModal(true);
  if (radiusDrag) endRadiusDrag(true);
  cutting = false;
  cutPreview = null;
  knife = null;
  if (m === "edit" && o?.text) {
    // a text object becomes an ordinary mesh once its vertices are edited
    const b = snap();
    delete o.text;
    commit(b, t("m3.textToMesh"));
    toast(t("m3.textToMesh"));
  }
  if (E.mode !== "edit") lastMode = E.mode;
  // a shape key being edited goes back into its offsets; the next mode may take the active key in
  const shapeMode = (x: Mode) => x === "edit" || x === "sculpt";
  if (shapeMode(E.mode) && E.mode !== m) for (const x of E.s.objs) if (editingShape(x)) (endShapeEdit(x), (x.rev = nextRev()));
  if (shapeMode(m) && o && E.mode !== m && o.shapeActive) (beginShapeEdit(o), (o.rev = nextRev()));
  // multires: the level being sculpted swaps in for the base mesh, and back out of sculpt mode
  if (m !== "sculpt") for (const x of E.s.objs) if (multiresSwapped(x)) (endMultires(x), (x.rev = nextRev()));
  if (m === "sculpt" && o && E.mode !== m && !o.shapeActive && beginMultires(o)) o.rev = nextRev();
  E.mode = m;
  if (m === "edit") E.vsel = new Set();
  if (m === "edit" || m === "pose") E.bsel = new Set();
  if (m === "weight" && o?.mesh) {
    // start with a bone that has weights (or the mesh's first vertex group)
    const arm = byId(E.s, o.skin);
    const groups = groupKeys(o.mesh);
    if (!E.bone || (!arm?.arm?.bones.some((b) => b.id === E.bone) && !groups.includes(E.bone)))
      E.bone = arm?.arm?.bones.find((b) => o.mesh?.w?.[b.id])?.id ?? arm?.arm?.bones[0]?.id ?? groups[0] ?? null;
  }
  if (m === "pose" && o?.arm && (!E.bone || !o.arm.bones.some((b) => b.id === E.bone))) E.bone = o.arm.bones[0]?.id ?? null;
  if (m === "texture" && o?.mesh) {
    // painting needs UVs where no two polygons share a spot (made at once when there is no picture yet) and the material shown
    const overlap = o.mesh.uv ? uvOverlap(o.mesh) : 1;
    if (overlap > 0.25 && !o.mat?.map) {
      const b = snap();
      smartProject(o.mesh);
      o.rev = nextRev();
      commit(b, t("m3.uv.smart"));
      toast(t(o.mesh.uv ? "m3.tp.reUv" : "m3.tp.autoUv"));
    } else if (overlap > 0.25) toast(t("m3.tp.overlapUv"), "error");
    if (E.shading === "solid" || E.shading === "wire") setShading("material");
  }
  view.gizmo.detach();
  changed();
  hint();
}

function setSelMode(m: SelMode) {
  E.selMode = m;
  changed("scene", "head");
  hint();
}

function setTool(tl: Tool) {
  E.tool = tl;
  updateGizmo();
  changed("head");
  hint();
}

function setShading(s: Shading) {
  E.shading = s;
  changed("scene", "head");
}

function frameSelected(all = false) {
  const box3 = new THREE.Box3();
  const eo = editObj();
  if (eo && !all && E.vsel.size) {
    const w = worldMatrix(eo);
    for (const i of E.vsel) box3.expandByPoint(v3(vget(eo.mesh!, i)).applyMatrix4(w));
  } else {
    const list = all || !E.sel.length ? E.s.objs : selObjs();
    for (const o of list) {
      const it = view.build.items.get(o.id);
      if (!it) continue;
      if (it.mesh) box3.expandByObject(it.mesh);
      else box3.expandByPoint(new THREE.Vector3().setFromMatrixPosition(it.group.matrixWorld));
    }
  }
  if (box3.isEmpty()) return;
  if (box3.getSize(new THREE.Vector3()).length() < 0.5) box3.expandByScalar(0.5);
  view.frame(box3);
}

function cameraView() {
  const cam = view.build.camera(E.s.cam);
  if (!cam) return toast(t("m3.noCamera"), "error");
  if (view.camView) return view.leaveCamView(), hint();
  view.enterCamView(cam, view.controls.target.clone());
  hint();
}

/** Moves the scene camera to the view. */
function cameraToView() {
  const c = byId(E.s, E.s.cam);
  if (!c) return toast(t("m3.noCamera"), "error");
  const b = snap();
  view.camera.updateMatrixWorld();
  setWorldMatrix(c, view.camera.matrixWorld.clone());
  autoKeyAfter(["pos", "rot"], [c]);
  commit(b, t("m3.camToView"));
  view.enterCamView(view.build.camera(E.s.cam) ?? view.camera, view.controls.target.clone());
}

/** With the camera lock on, the view's moves are written to the camera. */
function camFollowsView() {
  const c = byId(E.s, E.s.cam);
  if (!c) return;
  view.persp.updateMatrixWorld();
  setWorldMatrix(c, view.persp.matrixWorld.clone());
  autoKeyAfter(["pos", "rot"], [c]);
  E.dirty = true;
  changed("scene", "panels");
}

// ------------------------------------------------------------ files

/** A 3D title made in the title window, opened as the scene (after asking about unsaved changes). */
async function openTitle(s: Scene3) {
  if (E.dirty && !(await confirmLose())) return;
  setScene(s, null);
  E.dirty = true;
  view.leaveCamView();
  changed();
}

async function newSceneCmd() {
  if (E.dirty && !(await confirmLose())) return;
  setScene(freshScene(), null);
  view.leaveCamView();
}

function confirmLose(): Promise<boolean> {
  return new Promise((res) => {
    const d = dialog(t("m3.unsaved"), h("p", {}, t("m3.unsavedText")), [
      h("button", { class: "btn", onclick: () => (d.close(), res(false)) }, t("m3.cancel")),
      h("button", { class: "btn danger", onclick: () => (d.close(), res(true)) }, t("m3.discard")),
    ]);
  });
}

async function openSceneCmd(path?: string) {
  const p = path ?? (await pickScene());
  if (!p) return;
  if (E.dirty && !(await confirmLose())) return;
  try {
    setScene(await readScene(p), p);
    toast(t("m3.opened", { name: p.split(/[\\/]/).pop()! }));
    // the simulations as they were saved with it
    const s = E.s;
    void readSimCache(s, p)
      .then((n) => {
        if (!n || E.s !== s) return;
        applySim(E.s);
        changed("scene", "panels", "timeline");
      })
      .catch(() => {});
  } catch (e) {
    toast(String(e), "error");
  }
}

async function saveSceneCmd(as = false) {
  try {
    const p = await writeScene(E.s, as ? null : E.path);
    if (!p) return;
    E.path = p;
    E.s.name = p.split(/[\\/]/).pop()!.replace(/\.nv3d$/i, "");
    E.dirty = false;
    changed("head");
    toast(t("m3.saved", { path: p }));
    void writeSimCache(E.s, p).catch((e) => toast(t("m3.ph.diskFail", { e: String(e) }), "error"));
  } catch (e) {
    toast(String(e), "error");
  }
}

/** Which of a file's animations to bring in: one of them, all one after another, or none. */
function chooseClips(file: string, clips: ImportedClip[]): Promise<ImportedClip[]> {
  return new Promise((done) => {
    const opts: [string, string][] = clips.map((c, i) => [String(i), `${c.name} (${c.frames + 1} ${t("m3.framesShort")})`]);
    opts.push(["all", t("m3.clipsAll")], ["none", t("m3.clipsNone")]);
    let v = "0";
    const sel = select(opts, v, (x) => (v = x));
    let picked: ImportedClip[] | null = null;
    const d = dialog(
      t("m3.clipsTitle"),
      h("div", { class: "s3-dlgcol" }, h("div", { class: "s3-hint" }, t("m3.clipsNote", { file, n: clips.length })), field(t("m3.clip"), sel)),
      [
        h("button", { class: "btn", onclick: () => ((picked = []), d.close()) }, t("m3.clipsNone")),
        h("button", { class: "btn btn-primary", onclick: () => ((picked = v === "all" ? clips : v === "none" ? [] : [clips[Number(v)]]), d.close()) }, t("m3.import")),
      ],
      () => done(picked ?? []),
    );
  });
}

async function importCmd(paths?: string[]) {
  const ps = paths ?? (await pickModels());
  if (!ps.length) return;
  const b = snap();
  const added: string[] = [];
  let at = E.s.start;
  const bare: { file: string; ids: string[]; n: number }[] = [];
  for (const p of ps) {
    const file = p.split(/[\\/]/).pop()!;
    try {
      const { objs, clips, pictures, matched } = await importModel(p, E.s.fps);
      // pictures beside it that no material took: the dialog to put them on by hand
      const plain = objs.filter((o) => o.kind === "mesh" && o.mat && !o.mat.map);
      if (matched) toast(t("m3.tf.matched", { file, n: matched }));
      if (plain.length && pictures.length) bare.push({ file, ids: plain.map((o) => o.id), n: pictures.length });
      for (const o of objs) {
        o.name = uniqueName(E.s, o.name);
        o.rev = nextRev();
        E.s.objs.push(o);
      }
      added.push(objs[0].id);
      // animations: placed on the timeline from the scene start, one after another
      const use = clips.length > 1 ? await chooseClips(file, clips) : clips;
      for (const c of use) {
        for (const tr of c.tracks) E.s.tracks.push({ ...tr, keys: tr.keys.map((k) => ({ ...k, f: k.f + at })) });
        at += c.frames + 1;
      }
      if (use.length) E.s.end = Math.max(E.s.end, at - 1);
    } catch (e) {
      toast(`${file}: ${e}`, "error");
    }
  }
  if (!added.length) return;
  E.sel = added;
  E.active = added[added.length - 1];
  setFrame(E.s.frame);
  commit(b, t("m3.import"));
  setTimeout(() => frameSelected(), 50);
  for (const x of bare)
    toast(t("m3.tf.found", { file: x.file, n: x.n }), "info", {
      label: t("m3.tf.assign"),
      run: () => void openFolderTextures(x.ids.map((id) => byId(E.s, id)).filter((o): o is Obj3 => !!o)),
    });
}

async function exportCmd(selectedOnly: boolean) {
  try {
    const p = await exportModel(E.s, selectedOnly ? new Set(E.sel) : null);
    if (p) toast(t("m3.saved", { path: p }));
  } catch (e) {
    toast(String(e), "error");
  }
}

async function exportCacheCmd() {
  try {
    const p = await exportCache(E.s, E.sel.length ? new Set(E.sel) : null, (f) => hintEl && (hintEl.textContent = t("m3.vc.baking", { n: Math.round(f * 100) })));
    hint();
    if (p) toast(t("m3.saved", { path: p }));
  } catch (e) {
    hint();
    toast(String((e as Error)?.message ?? e), "error");
  }
}

async function autosavePath() {
  const d = await workDir();
  return d ? `${d}\\scene3d_autosave.nv3d` : null;
}
export async function autosave3D() {
  if (!built || !E.dirty) return true;
  const p = await autosavePath();
  if (!p) return false;
  try {
    await api.writeText(p, JSON.stringify({ ...E.s, _path: E.path }));
    return true;
  } catch {
    return false;
  }
}
async function restoreAutosave(): Promise<boolean> {
  const p = await autosavePath().catch(() => null);
  if (!p) return false;
  try {
    const [ok] = await api.filesExist([p]);
    if (!ok) return false;
    const s = (await readScene(p)) as Scene3 & { _path?: string | null };
    const path = s._path ?? null;
    delete s._path;
    setScene(s, path);
    E.dirty = true;
    toast(t("m3.restored"));
    return true;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------ armature edit mode

function armPickJoint(o: Obj3, cx: number, cy: number): string | null {
  const w = worldMatrix(o);
  let best: string | null = null,
    bd = 11;
  for (const k of joints(o.arm!)) {
    const s = clientOf(v3(jointPos(o.arm!, k)!).applyMatrix4(w));
    if (!s) continue;
    const d = Math.hypot(s.x - cx, s.y - cy);
    if (d < bd) (bd = d), (best = k);
  }
  return best;
}

function armClick(cx: number, cy: number, add: boolean) {
  const o = armEdit()!;
  const a = o.arm!;
  const j = armPickJoint(o, cx, cy);
  let ks: string[] = [];
  let bone: string | null = null;
  if (j) {
    ks = [j];
    bone = j.split(":")[0];
  } else {
    const b = view.pickBone(cx, cy, o.id);
    if (b) {
      ks = [canonJoint(a, `${b}:h`), `${b}:t`];
      bone = b;
    }
  }
  const cur = new Set(selJoints(o));
  if (!ks.length) {
    if (!add) E.bsel = new Set();
    return changed("scene", "panels", "head");
  }
  const allIn = ks.every((k) => cur.has(k));
  if (!add) E.bsel = new Set(ks);
  else if (allIn) {
    ks.forEach((k) => cur.delete(k));
    E.bsel = cur;
  } else {
    ks.forEach((k) => cur.add(k));
    E.bsel = cur;
  }
  if (bone) E.bone = bone;
  changed("scene", "panels", "head");
}

function poseClick(cx: number, cy: number, add: boolean) {
  const o = poseObj()!;
  const b = view.pickBone(cx, cy, o.id);
  if (!b) {
    if (!add) E.bsel = new Set();
  } else if (add) {
    if (E.bsel.has(b) && E.bone === b) E.bsel.delete(b);
    else {
      E.bsel.add(b);
      E.bone = b;
    }
  } else {
    E.bsel = new Set([b]);
    E.bone = b;
  }
  changed("scene", "panels", "head", "timeline");
}

/** Box selection of joints (armature edit) or bones (pose: by their middle). */
function armBox(r: { x0: number; y0: number; x1: number; y1: number }, add: boolean) {
  const o = (armEdit() ?? poseObj())!;
  const inR = (s: { x: number; y: number } | null) => !!s && s.x >= r.x0 && s.x <= r.x1 && s.y >= r.y0 && s.y <= r.y1;
  const w = worldMatrix(o);
  const next = new Set(add ? (E.mode === "edit" ? selJoints(o) : E.bsel) : []);
  if (E.mode === "edit") {
    for (const k of joints(o.arm!)) if (inR(clientOf(v3(jointPos(o.arm!, k)!).applyMatrix4(w)))) next.add(k);
  } else {
    const pm = poseMatrices(o);
    for (const b of o.arm!.bones) {
      const m = w.clone().multiply(pm.get(b.id)!);
      const L = Math.hypot(b.tail[0] - b.head[0], b.tail[1] - b.head[1], b.tail[2] - b.head[2]);
      if (inR(clientOf(new THREE.Vector3(0, L / 2, 0).applyMatrix4(m)))) next.add(b.id);
    }
  }
  E.bsel = next;
  changed("scene", "panels", "head");
}

/** E: new bones from the selected tails, then move their ends. */
function armExtrude() {
  const o = armEdit();
  if (!o) return;
  const a = o.arm!;
  const tails = selJoints(o).filter((k) => k.endsWith(":t"));
  if (!tails.length) return toast(t("m3.selectTail"), "error");
  const b = snap();
  const made: string[] = [];
  for (const k of tails) {
    const p = a.bones.find((x) => x.id === k.split(":")[0])!;
    const nb = newBone(a, boneName(a, p.name), p.tail, p.tail, p.id, true);
    made.push(`${nb.id}:t`);
    E.bone = nb.id;
  }
  E.bsel = new Set(made);
  changed("scene", "outliner", "panels");
  startModal("grab", t("m3.extrudeBone"), { before: b });
}

/** Shift+A in armature edit mode: a new bone standing at the view centre. */
function addBone() {
  const o = armEdit();
  if (!o) return;
  const b = snap();
  const at = view.controls.target.clone().applyMatrix4(worldMatrix(o).invert());
  const nb = newBone(o.arm!, boneName(o.arm!, t("m3.obj.bone")), [at.x, at.y, at.z], [at.x, at.y + 1, at.z], null, false);
  E.bsel = new Set([`${nb.id}:h`, `${nb.id}:t`]);
  E.bone = nb.id;
  commit(b, t("m3.addBone"));
}

function deleteBonesCmd() {
  const o = armEdit();
  if (!o) return;
  const del = new Set(selBonesEdit(o).map((b) => b.id));
  if (!del.size) return toast(t("m3.selectFirst"), "error");
  if (del.size >= o.arm!.bones.length) return toast(t("m3.lastBone"), "error");
  const b = snap();
  deleteBones(o, del);
  E.s.tracks = E.s.tracks.filter((tr) => tr.obj !== o.id || ![...del].some((id) => tr.prop.startsWith(`pose.${id}.`)));
  E.bsel = new Set();
  if (E.bone && del.has(E.bone)) E.bone = null;
  commit(b, t("m3.delete"));
}

/** Shift+D in armature edit mode: copies of the selected bones (kept in their chains), then move them. */
function duplicateBones() {
  const o = armEdit();
  if (!o) return;
  const a = o.arm!;
  const list = selBonesEdit(o);
  if (!list.length) return;
  const b = snap();
  const ids = new Map<string, string>();
  for (const x of list) {
    const nb = newBone(a, boneName(a, x.name), x.head, x.tail, null, false);
    nb.roll = x.roll;
    nb.deform = x.deform;
    ids.set(x.id, nb.id);
  }
  for (const x of list) {
    const nb = a.bones.find((q) => q.id === ids.get(x.id))!;
    nb.parent = x.parent ? (ids.get(x.parent) ?? x.parent) : null;
    nb.connect = !!x.parent && ids.has(x.parent) && x.connect;
  }
  E.bsel = new Set([...ids.values()].flatMap((id) => [canonJoint(a, `${id}:h`), `${id}:t`]));
  changed("scene");
  startModal("grab", t("m3.duplicate"), { before: b });
}

/** Ctrl+P in armature edit mode: the selected bones go under the active bone. */
function boneParentMenu() {
  const o = armEdit();
  if (!o || !E.bone) return toast(t("m3.parentHint"), "error");
  const a = o.arm!;
  const go = (connect: boolean) => () => {
    const b = snap();
    const par = a.bones.find((x) => x.id === E.bone)!;
    for (const x of selBonesEdit(o)) {
      if (x.id === par.id) continue;
      // no loops
      let p: string | null = par.id,
        loop = false;
      while (p) {
        if (p === x.id) loop = true;
        p = a.bones.find((q) => q.id === p)?.parent ?? null;
      }
      if (loop) continue;
      x.parent = par.id;
      x.connect = connect;
      if (connect) x.head = [...par.tail];
    }
    commit(b, t("m3.parent"));
  };
  showMenu(mouse.x || innerWidth / 2, mouse.y || innerHeight / 2, [
    { label: t("m3.boneConnected"), run: go(true) },
    { label: t("m3.boneKeepOffset"), run: go(false) },
  ]);
}

function clearBoneParent() {
  const o = armEdit();
  if (!o) return;
  const b = snap();
  for (const x of selBonesEdit(o)) (x.parent = null), (x.connect = false);
  commit(b, t("m3.clearParent"));
}

/** I in pose mode: keys for the selected bones. */
function poseKeyMenu(x: number, y: number) {
  const o = poseObj();
  if (!o || !E.bsel.size) return toast(t("m3.selectFirst"), "error");
  const ids = [...E.bsel];
  const k = (props: ("pos" | "rot" | "scl")[]) => () => insertKeys(poseProps(ids, props), [o]);
  showMenu(x, y, [
    { label: t("m3.location"), run: k(["pos"]) },
    { label: t("m3.rotation"), run: k(["rot"]) },
    { label: t("m3.scale"), run: k(["scl"]) },
    { label: t("m3.locRotScale"), run: k(["pos", "rot", "scl"]) },
  ]);
}

/** Push, relax or breakdown: the current pose against the keys either side (the selected bones, or objects). */
function tweenCmd(mode: Tween) {
  const k = mode === "breakdown" ? 0.5 : 0.25;
  const b = snap();
  const po = poseObj();
  let n = 0;
  if (po) {
    if (!E.bsel.size) return toast(t("m3.selectFirst"), "error");
    const props = poseProps([...E.bsel], ["pos", "rot", "scl"]);
    n = tweenPose(E.s, po, props, E.s.frame, mode, k).length;
    if (n) autoKeyAfter(props, [po]);
  } else
    for (const o of selObjs()) {
      const done = tweenPose(E.s, o, ["pos", "rot", "scl"], E.s.frame, mode, k);
      n += done.length;
      if (done.length) autoKeyAfter(done, [o]);
    }
  if (!n) return toast(t("m3.tw.none"));
  commit(b, t(`m3.tw.${mode}`));
}

function tweenItems(): MenuItem[] {
  return [
    { label: t("m3.tw.push"), shortcut: "Ctrl+E", run: () => tweenCmd("push") },
    { label: t("m3.tw.relax"), shortcut: "Alt+E", run: () => tweenCmd("relax") },
    { label: t("m3.tw.breakdown"), shortcut: "Shift+E", run: () => tweenCmd("breakdown") },
  ];
}

// ------------------------------------------------------------ motion paths and onion skin in the viewport

let animTimer = 0;
let pathCache: { key: string; paths: Path[] } | null = null;
let animShown = false;

/** Redraws the motion paths and ghosts a moment after things settle (the paths are worked out on a copy). */
function updateAnimOverlay() {
  clearTimeout(animTimer);
  const v = E.s.viz;
  if (!v || (!v.paths && !v.onion)) {
    if (animShown) view.setAnimOverlay([]), (animShown = false), (pathCache = null);
    return;
  }
  animTimer = window.setTimeout(() => {
    const po = poseObj();
    const targets: { o: Obj3; bone?: string }[] = po ? [...E.bsel].map((bone) => ({ o: po, bone })) : selObjs().map((o) => ({ o }));
    const objs: THREE.Object3D[] = [];
    if (v.paths && targets.length) {
      const from = E.s.start,
        to = Math.min(E.s.end, E.s.start + 2000);
      // (the values of keyed objects come from their keys: only those of the others count)
      const keyed = new Set(E.s.tracks.map((tr) => tr.obj));
      const key = JSON.stringify([targets.map((x) => [x.o.id, x.bone]), from, to, E.s.tracks, E.s.objs.map((o) => [o.id, o.parent, o.cons, o.bcons, o.nla, o.drivers, keyed.has(o.id) ? null : [o.pos, o.rot, o.scl, o.pose]])]);
      if (pathCache?.key !== key) pathCache = { key, paths: motionPaths(E.s, targets, from, to) };
      objs.push(...pathObjects(pathCache.paths, E.s.frame));
    }
    // ghosts: not while playing (each frame would work them all out again)
    if (v.onion && !E.playing && !po) {
      const ms = selObjs().filter((o) => o.mesh);
      objs.push(...ghostObjects(onionGhosts(E.s, ms, E.s.frame, v), v));
    }
    view.setAnimOverlay(objs);
    animShown = objs.length > 0;
  }, E.playing ? 0 : 60);
}

function clearPoseAll() {
  const o = poseObj();
  if (!o) return;
  const b = snap();
  o.pose = {};
  commit(b, t("m3.clearPose"));
}

// ------------------------------------------------------------ sculpt and weight paint

let strokeBefore: ReturnType<typeof snap> | null = null;
/** F / Shift+F: the brush size (or strength) follows the mouse until a click. */
let radiusDrag: { kind: "r" | "s"; x0: number; y0: number; v0: number } | null = null;

function startRadiusDrag(kind: "r" | "s") {
  radiusDrag = { kind, x0: mouse.x + (kind === "r" ? brush.radius : 0), y0: mouse.y, v0: kind === "r" ? brush.radius : brush.strength };
  hint();
  drawOverlay();
}
function updateRadiusDrag() {
  const d = radiusDrag;
  if (!d) return;
  if (d.kind === "r") brush.radius = Math.max(4, Math.min(600, Math.round(d.v0 + (mouse.x - d.x0 + d.v0) - d.v0)));
  else brush.strength = Math.max(0.01, Math.min(1, d.v0 + (mouse.x - d.x0) / 300));
  drawOverlay();
  changed("head");
}
function endRadiusDrag(ok: boolean) {
  const d = radiusDrag;
  radiusDrag = null;
  if (d && !ok) {
    if (d.kind === "r") brush.radius = d.v0;
    else brush.strength = d.v0;
  }
  changed("head");
  hint();
  drawOverlay();
}

function setSculptTool(tl: SculptTool) {
  brush.tool = tl;
  changed("head");
}
function setWeightTool(tl: WeightTool) {
  brush.wtool = tl;
  changed("head");
}

/** Sculpt: more detail to sculpt on (each polygon split in four, smoothed). */
function sculptSubdivide() {
  const o = paintObj();
  if (!o?.mesh) return;
  if (o.mesh.f.length > 400000) return toast(t("m3.tooDense"), "error");
  const b = snap();
  const m = catmullClark(o.mesh);
  o.mesh = m;
  if (!o.smooth) o.smooth = 180;
  o.rev = nextRev();
  commit(b, t("m3.subdivideMesh"));
}

// ------------------------------------------------------------ bevel

/** Ctrl+B: bevel the selected edges, the width following the mouse. */
function bevel() {
  const o = editObj();
  if (!o || E.vsel.size < 2) return toast(t("m3.selectEdges"), "error");
  const b = snap();
  startModal("bevel", t("m3.bevel"), { before: b, bevel: { m0: clone(o.mesh!), sel: new Set(E.vsel) } });
}

// ------------------------------------------------------------ menus

function armatureMenu(): MenuItem[] {
  const o = armEdit();
  const none = !o || !selBonesEdit(o).length;
  return [
    { label: t("m3.addBone"), shortcut: "Shift+A", disabled: !o, run: addBone },
    { label: t("m3.extrudeBone"), shortcut: "E", disabled: !o, run: armExtrude },
    { label: t("m3.duplicate"), shortcut: "Shift+D", disabled: none, run: duplicateBones },
    { sep: true },
    { label: t("m3.parent"), shortcut: "Ctrl+P", disabled: none, run: boneParentMenu },
    { label: t("m3.clearParent"), shortcut: "Alt+P", disabled: none, run: clearBoneParent },
    { sep: true },
    { label: t("m3.selectAll"), shortcut: "A", run: () => selectAll("all") },
    { label: t("m3.delete"), shortcut: "X", disabled: none, run: deleteBonesCmd },
  ];
}

function poseMenu(): MenuItem[] {
  const none = !E.bsel.size;
  return [
    { label: t("m3.rotate"), shortcut: "R", disabled: none, run: () => startModal("rotate", t("m3.rotate")) },
    { label: t("m3.move"), shortcut: "G", disabled: none, run: () => startModal("grab", t("m3.move")) },
    { label: t("m3.scale"), shortcut: "S", disabled: none, run: () => startModal("scale", t("m3.scale")) },
    {
      label: t("m3.clearTransform"),
      disabled: none,
      sub: () => [
        { label: t("m3.location"), shortcut: "Alt+G", run: () => clearTransform("pos") },
        { label: t("m3.rotation"), shortcut: "Alt+R", run: () => clearTransform("rot") },
        { label: t("m3.scale"), shortcut: "Alt+S", run: () => clearTransform("scl") },
      ],
    },
    { label: t("m3.clearPose"), run: clearPoseAll },
    { sep: true },
    ...tweenItems(),
    { sep: true },
    { label: t("m3.insertKey"), shortcut: "I", disabled: none, run: () => poseKeyMenu(mouse.x || innerWidth / 2, mouse.y || innerHeight / 2) },
    { label: t("m3.selectAll"), shortcut: "A", run: () => selectAll("all") },
  ];
}

const SCULPT_KEYS: Record<SculptTool, string> = { draw: "X", clay: "C", inflate: "I", smooth: "S", grab: "G", flatten: "T", pinch: "P", crease: "Shift+C" };
const SCULPT_ICON: Record<SculptTool, IconName> = { draw: "brush", clay: "clay", inflate: "inflate", smooth: "waves", grab: "grab", flatten: "flatten", pinch: "pinch", crease: "crease" };
const WEIGHT_ICON: Record<WeightTool, IconName> = { add: "plus", sub: "line", smooth: "waves", set: "droplet" };

function sculptMenu(): MenuItem[] {
  if (E.mode === "weight")
    return [
      ...WEIGHT_TOOLS.map((w, i) => ({ label: t(`m3.wt.${w}` as I18nKey), shortcut: String(i + 1), checked: brush.wtool === w, run: () => setWeightTool(w) })),
      { sep: true },
      { label: t("m3.brushSize"), shortcut: "F", run: () => startRadiusDrag("r") },
      { label: t("m3.brushStrength"), shortcut: "Shift+F", run: () => startRadiusDrag("s") },
      { label: t("m3.symX"), checked: brush.symX, run: () => ((brush.symX = !brush.symX), changed("head")) },
    ];
  return [
    ...SCULPT_TOOLS.map((b) => ({ label: t(`m3.br.${b}` as I18nKey), shortcut: SCULPT_KEYS[b], checked: brush.tool === b, run: () => setSculptTool(b) })),
    { sep: true },
    { label: t("m3.brushSize"), shortcut: "F", run: () => startRadiusDrag("r") },
    { label: t("m3.brushStrength"), shortcut: "Shift+F", run: () => startRadiusDrag("s") },
    { label: t("m3.symX"), checked: brush.symX, run: () => ((brush.symX = !brush.symX), changed("head")) },
    { sep: true },
    { label: t("m3.dyn.on"), shortcut: "Ctrl+D", checked: brush.dyntopo, run: () => ((brush.dyntopo = !brush.dyntopo), changed("head")) },
    { label: t("m3.subdivideMesh"), run: sculptSubdivide },
    { label: t("m3.rm.voxelRun"), shortcut: "Ctrl+R", run: () => paintObj() && voxelRemeshObj(paintObj()!) },
    { label: t("m3.rm.quadRun"), run: () => paintObj() && quadRemeshObj(paintObj()!) },
  ];
}

function fileMenu(): MenuItem[] {
  return [
    { label: t("m3.newScene"), shortcut: "Ctrl+N", run: () => void newSceneCmd() },
    { label: t("m3.openScene"), shortcut: "Ctrl+O", run: () => void openSceneCmd() },
    { sep: true },
    { label: t("m3.save"), shortcut: "Ctrl+S", run: () => void saveSceneCmd() },
    { label: t("m3.saveAs"), shortcut: "Ctrl+Shift+S", run: () => void saveSceneCmd(true) },
    { sep: true },
    { label: t("m3.importModel"), shortcut: "Ctrl+I", run: () => void importCmd() },
    { label: t("m3.exportModel"), run: () => void exportCmd(false) },
    { label: t("m3.exportSelected"), disabled: !E.sel.length, run: () => void exportCmd(true) },
    { label: t("m3.vc.export"), run: () => void exportCacheCmd() },
  ];
}

function editMenu(): MenuItem[] {
  return [
    { label: t("edit.undo"), shortcut: "Ctrl+Z", disabled: !canUndo(), run: doUndo },
    { label: t("edit.redo"), shortcut: "Ctrl+Shift+Z", disabled: !canRedo(), run: doRedo },
    { sep: true },
    { label: t("m3.duplicate"), shortcut: "Shift+D", run: duplicate },
    { label: t("m3.delete"), shortcut: "X", run: deleteSelected },
    { sep: true },
    { label: t("m3.selectAll"), shortcut: "A", run: () => selectAll("all") },
    { label: t("m3.selectNone"), shortcut: "Alt+A", run: () => selectAll("none") },
    { label: t("m3.selectInvert"), shortcut: "Ctrl+I", run: () => selectAll("invert") },
    { sep: true },
    { label: t("m3.search"), shortcut: "F3", run: commandSearch },
  ];
}

function addMenu(): MenuItem[] {
  const prim = (p: Primitive, sc?: string): MenuItem => ({ label: t(PRIM_NAMES[p]), shortcut: sc, run: () => addPrimitive(p) });
  return [
    { label: t("m3.mesh"), sub: () => [prim("cube"), prim("plane"), prim("grid"), prim("uvsphere"), prim("icosphere"), prim("cylinder"), prim("cone"), prim("torus")] },
    {
      label: t("m3.light"),
      disabled: !!editObj(),
      sub: () => (["point", "sun", "spot", "area"] as LightType[]).map((l) => ({ label: t(LIGHT_NAMES[l]), run: () => addLight(l) })),
    },
    { label: t("m3.obj.camera"), disabled: !!editObj(), run: addCamera },
    { label: t("m3.obj.empty"), disabled: !!editObj(), run: () => addObject(emptyObj(t("m3.obj.empty"))) },
    {
      label: t("m3.pr.title"),
      disabled: !!editObj(),
      sub: () => [
        { label: t("m3.pr.reflect"), run: () => addProbe("reflect") },
        { label: t("m3.pr.irradiance"), run: () => addProbe("irradiance") },
      ],
    },
    {
      label: t("m3.gp.title"),
      disabled: !!editObj(),
      sub: () => [
        { label: t("m3.gp.blank"), run: () => addPencil(false) },
        { label: t("m3.gp.lineArtName"), run: () => addPencil(true) },
      ],
    },
    { label: t("m3.obj.text"), disabled: !!editObj(), run: () => void addText() },
    { label: t("m3.ti.title"), disabled: !!editObj(), run: () => void titleDialog(openTitle) },
    { label: t("m3.obj.armature"), disabled: !!editObj(), run: addArmature },
    { label: t("m3.obj.lattice"), disabled: !!editObj(), run: addLattice },
    {
      label: t("m3.mb.title"),
      disabled: !!editObj(),
      sub: () => (["ball", "capsule", "box"] as MetaData["shape"][]).map((sh) => ({ label: t(`m3.mb.${sh}` as I18nKey), run: () => addMetaball(sh) })),
    },
    { label: t("m3.obj.path"), disabled: !!editObj(), run: addPath },
    { label: t("m3.fd.sec"), disabled: !!editObj(), sub: () => (Object.keys(FIELD_NAMES) as FieldType[]).map((ty) => ({ label: t(FIELD_NAMES[ty]), run: () => addField(ty) })) },
    {
      label: t("m3.co.instance"),
      disabled: !!editObj() || !E.s.colls?.length,
      sub: () => (E.s.colls ?? []).map((c) => ({ label: c.name, run: () => addInstance(c.id, [round3(view.controls.target.x), round3(view.controls.target.y), round3(view.controls.target.z)]) })),
    },
    { sep: true },
    { label: t("m3.as.title"), disabled: !!editObj(), run: () => void libraryDialog() },
    { label: t("m3.importModel"), run: () => void importCmd() },
  ];
}

function objectMenu(): MenuItem[] {
  const none = !E.sel.length;
  return [
    { label: t("m3.editMode"), shortcut: "Tab", disabled: !modeFits("edit", activeObj()), checked: E.mode === "edit", run: () => setMode(E.mode === "edit" ? "object" : "edit") },
    { label: t("m3.sculptMode"), shortcut: "Ctrl+Tab", disabled: !modeFits("sculpt", activeObj()), checked: E.mode === "sculpt", run: () => setMode(E.mode === "sculpt" ? "object" : "sculpt") },
    { label: t("m3.poseMode"), shortcut: "Ctrl+Tab", disabled: !modeFits("pose", activeObj()), checked: E.mode === "pose", run: () => setMode(E.mode === "pose" ? "object" : "pose") },
    { label: t("m3.weightMode"), disabled: !modeFits("weight", activeObj()), checked: E.mode === "weight", run: () => setMode(E.mode === "weight" ? "object" : "weight") },
    { label: t("m3.tp.mode"), disabled: !modeFits("texture", activeObj()), checked: E.mode === "texture", run: () => setMode(E.mode === "texture" ? "object" : "texture") },
    { sep: true },
    { label: t("m3.tab.physics"), sub: physicsMenu },
    { label: t("m3.co.menu"), disabled: !!editObj(), sub: collectionMenu },
    { sep: true },
    { label: t("m3.mat.open"), disabled: !activeObj()?.mat, run: () => (showPropsTab("mat"), changed("panels")) },
    { label: t("m3.tf.open"), disabled: !E.s.objs.some((o) => o.mat), run: () => void openFolderTextures() },
    { sep: true },
    { label: t("m3.move"), shortcut: "G", disabled: none, run: () => startModal("grab", t("m3.move")) },
    { label: t("m3.rotate"), shortcut: "R", disabled: none, run: () => startModal("rotate", t("m3.rotate")) },
    { label: t("m3.scale"), shortcut: "S", disabled: none, run: () => startModal("scale", t("m3.scale")) },
    {
      label: t("m3.clearTransform"),
      disabled: none,
      sub: () => [
        { label: t("m3.location"), shortcut: "Alt+G", run: () => clearTransform("pos") },
        { label: t("m3.rotation"), shortcut: "Alt+R", run: () => clearTransform("rot") },
        { label: t("m3.scale"), shortcut: "Alt+S", run: () => clearTransform("scl") },
      ],
    },
    {
      label: t("m3.applyTransform"),
      shortcut: "Ctrl+A",
      disabled: none,
      sub: () => [
        { label: t("m3.location"), run: () => applyTransform("loc") },
        { label: t("m3.rotation"), run: () => applyTransform("rot") },
        { label: t("m3.scale"), run: () => applyTransform("scl") },
        { label: t("m3.allTransforms"), run: () => applyTransform("all") },
      ],
    },
    { label: t("m3.originToGeom"), disabled: none, run: originToGeometry },
    { sep: true },
    { label: t("m3.shadeSmooth"), disabled: none, run: () => shade(180) },
    { label: t("m3.shadeAuto"), disabled: none, run: () => shade(30) },
    { label: t("m3.shadeFlat"), disabled: none, run: () => shade(0) },
    { sep: true },
    { label: t("m3.parent"), shortcut: "Ctrl+P", disabled: E.sel.length < 2, run: parentMenu },
    { label: t("m3.unbind"), disabled: !selObjs().some((o) => o.skin), run: unbindArmature },
    { label: t("m3.clearParent"), shortcut: "Alt+P", disabled: none, run: clearParent },
    { label: t("m3.join"), shortcut: "Ctrl+J", disabled: E.sel.length < 2, run: joinMeshes },
    { sep: true },
    { label: t("m3.insertKey"), shortcut: "I", disabled: none, run: () => keyMenu(mouse.x || innerWidth / 2, mouse.y || innerHeight / 2) },
    { label: t("m3.tw.sub"), disabled: none, sub: tweenItems },
    { sep: true },
    { label: t("m3.hide"), shortcut: "H", disabled: none, run: () => hide(true) },
    { label: t("m3.hideOthers"), shortcut: "Shift+H", run: () => hide(false) },
    { label: t("m3.unhide"), shortcut: "Alt+H", run: unhide },
    { sep: true },
    { label: t("m3.delete"), shortcut: "X", disabled: none, run: deleteSelected },
  ];
}

function meshMenu(): MenuItem[] {
  const o = editObj();
  const none = !E.vsel.size;
  return [
    { label: t("m3.sel.vert"), shortcut: "1", checked: E.selMode === "vert", run: () => setSelMode("vert") },
    { label: t("m3.sel.edge"), shortcut: "2", checked: E.selMode === "edge", run: () => setSelMode("edge") },
    { label: t("m3.sel.face"), shortcut: "3", checked: E.selMode === "face", run: () => setSelMode("face") },
    { sep: true },
    { label: t("m3.extrude"), shortcut: "E", disabled: !o || none, run: extrude },
    { label: t("m3.inset"), shortcut: "I", disabled: !o || none, run: inset },
    { label: t("m3.bevel"), shortcut: "Ctrl+B", disabled: !o || E.vsel.size < 2, run: bevel },
    { label: t("m3.loopCut"), shortcut: "Ctrl+R", disabled: !o, run: () => ((cutting = true), updateCutPreview(), hint()) },
    { label: t("m3.knife"), shortcut: "K", disabled: !o, run: startKnife },
    { label: t("m3.subdivide"), disabled: !o || none, run: subdivideCmd },
    { label: t("m3.bridge"), disabled: !o || E.vsel.size < 4, run: bridgeCmd },
    { label: t("m3.spin"), disabled: !o || none, run: spinCmd },
    { label: t("m3.edgeSlide"), shortcut: "G G", disabled: !o || none, run: () => startSlide() },
    { label: t("m3.dissolve"), disabled: !o || none, sub: () => [
      { label: t("m3.dissolveVerts"), run: () => dissolveCmd("verts") },
      { label: t("m3.dissolveEdges"), run: () => dissolveCmd("edges") },
      { label: t("m3.dissolveFaces"), run: () => dissolveCmd("faces") },
    ] },
    { label: t("m3.fill"), shortcut: "F", disabled: !o || E.vsel.size < 2, run: () => editOp(t("m3.fill"), (m) => (fill(m, E.vsel) ? undefined : (toast(t("m3.fillFail"), "error"), undefined))) },
    { label: t("m3.merge"), shortcut: "M", disabled: !o || none, run: mergeMenu },
    { label: t("m3.flipNormals"), disabled: !o || none, run: () => editOp(t("m3.flipNormals"), (m) => flipFaces(m, new Set(facesOf(m, E.vsel)))) },
    { label: t("m3.separate"), shortcut: "P", disabled: !o || none, run: separate },
    { sep: true },
    { label: t("m3.selectLinked"), shortcut: "Ctrl+L", disabled: !o || none, run: () => selectLinked(false) },
    { label: t("m3.selectLoopHint"), disabled: true },
    { sep: true },
    { label: t("m3.uv.unwrapMenu"), shortcut: "U", disabled: !o, run: () => showUvMenu(mouse.x || innerWidth / 2, mouse.y || innerHeight / 2) },
    { label: t("m3.uv.markSeam"), shortcut: "Ctrl+E", disabled: !o || E.vsel.size < 2, run: () => markSeamCmd(true) },
    { label: t("m3.uv.clearSeam"), disabled: !o || E.vsel.size < 2, run: () => markSeamCmd(false) },
    { label: t("m3.uv.editor"), checked: E.uvOpen, run: () => ((E.uvOpen = !E.uvOpen), changed("head", "scene")) },
    { sep: true },
    { label: t("m3.delete"), shortcut: "X", disabled: !o || none, run: deleteMenu },
  ];
}

function viewMenu(): MenuItem[] {
  const vw = (d: [number, number, number]) => () => view.setView(new THREE.Vector3(...d));
  return [
    { label: t("m3.frameSel"), shortcut: "Num .", run: () => frameSelected() },
    { label: t("m3.frameAll"), shortcut: "Home", run: () => frameSelected(true) },
    { sep: true },
    { label: t("m3.v.front"), shortcut: "Num 1", run: vw([0, 0, 1]) },
    { label: t("m3.v.back"), shortcut: "Ctrl+Num 1", run: vw([0, 0, -1]) },
    { label: t("m3.v.right"), shortcut: "Num 3", run: vw([1, 0, 0]) },
    { label: t("m3.v.left"), shortcut: "Ctrl+Num 3", run: vw([-1, 0, 0]) },
    { label: t("m3.v.top"), shortcut: "Num 7", run: vw([0, 1, 0]) },
    { label: t("m3.v.bottom"), shortcut: "Ctrl+Num 7", run: vw([0, -1, 0]) },
    { label: t("m3.v.persp"), shortcut: "Num 5", checked: view.ortho, run: () => view.setOrtho(!view.ortho) },
    { sep: true },
    { label: t("m3.camView"), shortcut: "Num 0", checked: view.camView, run: cameraView },
    { label: t("m3.camToView"), shortcut: "Ctrl+Alt+Num 0", run: cameraToView },
    { label: t("m3.lockCam"), checked: view.lockCam, run: () => ((view.lockCam = !view.lockCam), hint()) },
    { sep: true },
    { label: t("m3.xray"), shortcut: "Alt+Z", checked: view.xray, run: toggleXray },
    { label: t("m3.grid"), checked: view.showGrid, run: () => ((view.showGrid = !view.showGrid), view.draw()) },
    { label: t("m3.av.paths"), checked: !!E.s.viz?.paths, run: () => ((E.s.viz ??= defaultViz()).paths = !E.s.viz.paths, updateAnimOverlay(), changed("panels")) },
    { label: t("m3.av.onion"), checked: !!E.s.viz?.onion, run: () => ((E.s.viz ??= defaultViz()).onion = !E.s.viz.onion, updateAnimOverlay(), changed("panels")) },
    { label: t("m3.uv.checker"), checked: E.checker, run: () => ((E.checker = !E.checker), changed("scene", "head")) },
    { label: t("m3.altOrbit"), checked: altOrbit, run: () => ((altOrbit = !altOrbit), saveNav(), hint()) },
  ];
}
let altOrbit = (() => {
  try {
    return localStorage.getItem("nv.3d.altOrbit") === "1";
  } catch {
    return false;
  }
})();
const saveNav = () => {
  try {
    localStorage.setItem("nv.3d.altOrbit", altOrbit ? "1" : "0");
  } catch {}
};

function toggleXray() {
  view.xray = !view.xray;
  changed("scene", "head");
}

function renderMenu(): MenuItem[] {
  return [
    { label: t("m3.renderImage"), shortcut: "F12", run: renderImage },
    { label: t("m3.renderAnim"), shortcut: "Ctrl+F12", run: renderAnim },
    { sep: true },
    { label: t("m3.q.addAnim"), run: () => void queueAdd("anim") },
    { label: t("m3.q.addStill"), run: () => void queueAdd("still") },
    { label: t("m3.q.title") + "…", run: queueWindow },
    { sep: true },
    { label: t("pt.insert"), shortcut: "Ctrl+Enter", run: quickInsert },
    { label: t("m3.viewRendered"), shortcut: "Z", run: () => setShading("rendered") },
    { sep: true },
    ...liveMenu(),
  ];
}

/** The live clip: on and off, its engine, a render now. */
function liveMenu(): MenuItem[] {
  const on = !!E.s.live?.on;
  return [
    { label: t("m3.live.on"), checked: on, run: toggleLive },
    { label: t("m3.live.fast"), checked: E.s.live?.fast !== false, disabled: !on, run: () => setLive({ fast: E.s.live?.fast === false }) },
    { label: t("m3.live.now"), disabled: !on, run: () => void live.run() },
  ];
}

function setLive(patch: Partial<NonNullable<typeof E.s.live>>) {
  const b = snap();
  E.s.live = { on: false, clipId: E.link?.clipId ?? null, fast: true, ...E.s.live, ...patch };
  commit(b, t("m3.live.on"));
  changed("head");
}

/** Turns the live clip on (the clip this scene went to before, or a new one at the playhead) or off. */
function toggleLive() {
  setLive({ on: !E.s.live?.on });
  if (!E.s.live?.on) live.stop();
  else toast(t("m3.live.started"));
}

/** The live clip's state in the header (a click: its menu). */
function liveChip(): HTMLElement | null {
  if (!E.s.live?.on) return null;
  const st = live?.state ?? "idle";
  const label = st === "rendering" ? t("m3.live.rendering") : st === "waiting" ? t("m3.live.waiting") : t("m3.live.idle");
  return h("button", { class: `btn btn-sm s3-live ${st}`, title: t("m3.live.tip"), onclick: (e: MouseEvent) => showMenu(e.clientX, e.clientY, liveMenu()) }, h("i", { class: "s3-live-dot" }), h("span", { class: "lbl" }, label));
}

function contextMenu(x: number, y: number) {
  if (armEdit()) return showMenu(x, y, armatureMenu());
  if (poseObj()) return showMenu(x, y, poseMenu());
  if (paintObj()) return showMenu(x, y, sculptMenu());
  if (editObj()) {
    return showMenu(x, y, [
      { label: t("m3.extrude"), shortcut: "E", run: extrude },
      { label: t("m3.inset"), shortcut: "I", run: inset },
      { label: t("m3.bevel"), shortcut: "Ctrl+B", run: bevel },
      { label: t("m3.loopCut"), shortcut: "Ctrl+R", run: () => ((cutting = true), updateCutPreview(), hint()) },
      { label: t("m3.knife"), shortcut: "K", run: startKnife },
      { label: t("m3.fill"), shortcut: "F", run: () => editOp(t("m3.fill"), (m) => void fill(m, E.vsel)) },
      { label: t("m3.merge"), shortcut: "M", run: mergeMenu },
      { label: t("m3.duplicate"), shortcut: "Shift+D", run: duplicate },
      { label: t("m3.separate"), shortcut: "P", run: separate },
      { label: t("m3.uv.unwrapMenu"), shortcut: "U", run: () => showUvMenu(x, y) },
      { sep: true },
      { label: t("m3.selectLinked"), shortcut: "L", run: () => selectLinked(false) },
      { label: t("m3.selectAll"), shortcut: "A", run: () => selectAll("all") },
      { sep: true },
      { label: t("m3.delete"), shortcut: "X", run: deleteMenu },
      { label: t("m3.objectMode"), shortcut: "Tab", run: () => setMode("object") },
    ]);
  }
  const has = E.sel.length > 0;
  showMenu(x, y, [
    { label: t("m3.add"), sub: addMenu },
    ...(has
      ? [
          { sep: true },
          { label: t("m3.insertKey"), shortcut: "I", run: () => keyMenu(x, y) },
          { label: t("m3.duplicate"), shortcut: "Shift+D", run: duplicate },
          { label: t("m3.shadeSmooth"), run: () => shade(180) },
          { label: t("m3.shadeAuto"), run: () => shade(30) },
          { label: t("m3.shadeFlat"), run: () => shade(0) },
          { label: t("m3.originToGeom"), run: originToGeometry },
          { sep: true },
          { label: t("m3.mat.open"), disabled: !activeObj()?.mat, run: () => (showPropsTab("mat"), changed("panels")) },
          { label: t("m3.tf.open"), disabled: !E.s.objs.some((o) => o.mat), run: () => void openFolderTextures() },
          { sep: true },
          { label: t("m3.editMode"), shortcut: "Tab", disabled: !modeFits("edit", activeObj()), run: () => setMode("edit") },
          { sep: true },
          { label: t("m3.delete"), shortcut: "X", run: deleteSelected },
        ]
      : []),
    { sep: true },
    { label: t("m3.frameAll"), shortcut: "Home", run: () => frameSelected(true) },
  ] as MenuItem[]);
}

const MENUS: [I18nKey, () => MenuItem[], () => boolean][] = [
  ["menu.file", fileMenu, () => true],
  ["menu.edit", editMenu, () => true],
  ["m3.menu.add", addMenu, () => E.mode === "object" || !!editObj() || !!armEdit()],
  ["m3.menu.object", objectMenu, () => true],
  ["m3.menu.mesh", meshMenu, () => !!editObj()],
  ["m3.menu.armature", armatureMenu, () => !!armEdit()],
  ["m3.menu.pose", poseMenu, () => !!poseObj()],
  ["m3.menu.brush", sculptMenu, () => !!paintObj()],
  ["m3.menu.view", viewMenu, () => true],
  ["m3.menu.render", renderMenu, () => true],
];

/** F3: every menu command, found by typing part of its name. */
function commandSearch() {
  const all: { label: string; path: string; item: MenuItem }[] = [];
  const walk = (items: MenuItem[], path: string) => {
    for (const it of items) {
      if (it.sep || !it.label) continue;
      if (it.sub) walk(it.sub(), `${path} › ${it.label}`);
      else if (it.run && !it.disabled) all.push({ label: it.label, path, item: it });
    }
  };
  for (const [k, f, on] of MENUS) if (on()) walk(f(), t(k));
  const inp = h("input", { class: "inp s3-search", placeholder: t("m3.searchPh"), spellcheck: false }) as HTMLInputElement;
  const list = h("div", { class: "s3-slist" });
  let idx = 0;
  let shown: typeof all = [];
  const fill2 = () => {
    const q = inp.value.trim().toLowerCase();
    shown = all.filter((a) => !q || a.label.toLowerCase().includes(q) || a.path.toLowerCase().includes(q)).slice(0, 40);
    idx = Math.min(idx, Math.max(0, shown.length - 1));
    list.replaceChildren(
      ...shown.map((a, i) =>
        h("button", { class: `s3-sitem${i === idx ? " on" : ""}`, onclick: () => go(i) }, h("span", {}, a.label), h("span", { class: "s3-spath" }, a.path), a.item.shortcut ? h("kbd", {}, a.item.shortcut) : null),
      ),
    );
  };
  const go = (i: number) => {
    const a = shown[i];
    d.close();
    a?.item.run?.();
  };
  inp.addEventListener("input", () => ((idx = 0), fill2()));
  inp.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "ArrowDown") (idx = Math.min(shown.length - 1, idx + 1)), fill2(), e.preventDefault();
    if (e.key === "ArrowUp") (idx = Math.max(0, idx - 1)), fill2(), e.preventDefault();
    if (e.key === "Enter") go(idx);
  });
  const d = dialog(t("m3.search"), h("div", { class: "s3-sbox" }, inp, list), []);
  d.el.classList.add("s3-sdlg");
  fill2();
  inp.focus();
}

function menuBtn(key: I18nKey, items: () => MenuItem[]) {
  const b = h("button", { class: "pt-mtop" }, t(key));
  b.addEventListener("click", () => {
    const r = b.getBoundingClientRect();
    showMenu(r.left, r.bottom + 2, items());
  });
  return b;
}

// ------------------------------------------------------------ undo

function doUndo() {
  if (modal) return endModal(false);
  const l = undo();
  if (l !== null) toast(t("m3.undone", { what: l || t("edit.undo") }));
}
function doRedo() {
  const l = redo();
  if (l !== null) toast(t("m3.redone", { what: l || t("edit.redo") }));
}

/** Ctrl+0…5: the selected meshes' Subdivision Surface at that level (added when missing, removed at 0). */
function setSubsurf(level: number) {
  const ms = selObjs().filter((o) => o.kind === "mesh" && o.mesh);
  if (!ms.length) return;
  const b = snap();
  for (const o of ms) {
    const mods = (o.mods ??= []);
    const i = mods.findIndex((m) => m.type === "subsurf");
    if (!level) {
      if (i >= 0) mods.splice(i, 1);
    } else if (i >= 0) {
      const m = mods[i] as Extract<Modifier, { type: "subsurf" }>;
      m.levels = level;
      m.render = Math.max(m.render, level);
      m.on = true;
    } else mods.unshift({ type: "subsurf", levels: level, render: level, on: true });
    o.rev = nextRev();
  }
  commit(b, t("m3.mod.subsurf"));
  toast(level ? t("m3.subsurfLevel", { n: level }) : t("m3.subsurfOff"));
}

// ------------------------------------------------------------ keys

const keys = { ctrl: false, shift: false };

export function key3D(e: KeyboardEvent): boolean {
  // the node editor takes its own keys
  if (nodesHover() || (document.activeElement as HTMLElement | null)?.closest?.(".s3-nodes")) return false;
  keys.ctrl = e.ctrlKey;
  keys.shift = e.shiftKey;
  const k = keyName(e);
  const code = e.code;
  const ctrl = e.ctrlKey || e.metaKey;
  const run = (f: () => void) => {
    e.preventDefault();
    f();
    return true;
  };
  if (modal) {
    if (k === "escape") return run(() => endModal(false));
    if (k === "enter" || k === " ") return run(() => endModal(true));
    if (k === "x" || k === "y" || k === "z") return run(() => setAxis(k, e.shiftKey));
    const ch = numberChar(e);
    if (/^[0-9.]$/.test(ch) || (ch === "-" && !modal.typed)) return run(() => ((modal!.typed += ch), updateModal()));
    if (k === "backspace") return run(() => ((modal!.typed = modal!.typed.slice(0, -1)), updateModal()));
    if (k === "g" && modal.kind !== "grab" && !editObj()) return true;
    // G again while moving vertices: slide them along their edges instead
    if (k === "g" && modal.kind === "grab" && editObj()) {
      const b = modal.before;
      return run(() => {
        const mm = modal!;
        for (const { i, p0 } of mm.verts) {
          const p = p0.clone().applyMatrix4(mm.inv!);
          vset(mm.mesh!.mesh!, i, [p.x, p.y, p.z]);
        }
        for (const q of mm.prop ?? []) {
          const p = q.p0.clone().applyMatrix4(mm.inv!);
          vset(mm.mesh!.mesh!, q.i, [p.x, p.y, p.z]);
        }
        modal = null;
        startSlide(b);
      });
    }
    if (k === "o" && editObj() && modal.kind !== "slide") return run(() => {
      toggleProp();
      const mm = modal!;
      if (E.prop.on && !mm.prop && mm.mesh) {
        mm.propReach = E.prop.radius * 2;
        mm.prop = propVerts(mm.mesh, mm.w!, mm.propReach);
      }
      updateModal();
    });
    if ((k === "pageup" || k === "pagedown") && modal.prop) return run(() => {
      E.prop.radius = Math.max(1e-3, E.prop.radius * (k === "pageup" ? 1.15 : 1 / 1.15));
      updateModal();
    });
    return run(() => {});
  }
  if (cutting && k === "escape") return run(() => ((cutting = false), (cutPreview = null), drawOverlay(), hint()));
  if (knife) {
    if (k === "escape") return run(() => endKnife(false));
    if (k === "enter" || k === " ") return run(() => endKnife(true));
    if (k === "backspace") return run(() => (knife!.picks.pop(), updateKnife()));
    if (k === "z") return run(() => ((knife!.through = !knife!.through), updateKnife(), hint()));
    if (k === "k") return run(() => {});
    if (ctrl || e.altKey || code.startsWith("Numpad") || k === "home") return false;
    return run(() => {});
  }
  if (radiusDrag) {
    if (k === "escape") return run(() => endRadiusDrag(false));
    if (k === "enter" || k === " ") return run(() => endRadiusDrag(true));
    return run(() => {});
  }
  if (E.trackOpen && trackKey(e)) return run(() => {});
  if (E.uvOpen && (editObj() || texObj()) && uvKey(e)) return run(() => {});
  if (ctrl && k === "tab") {
    const o = activeObj();
    if (o?.arm) return run(() => setMode(E.mode === "pose" ? "object" : "pose"));
    if (o?.mesh) return run(() => setMode(E.mode === "sculpt" ? "object" : "sculpt"));
    return run(() => {});
  }
  if (ctrl && editObj()) {
    if (k === "b") return run(bevel);
    if (k === "e") return run(() => showMenu(mouse.x || innerWidth / 2, mouse.y || innerHeight / 2, [
      { label: t("m3.uv.markSeam"), run: () => markSeamCmd(true) },
      { label: t("m3.uv.clearSeam"), run: () => markSeamCmd(false) },
    ]));
  }
  if (ctrl && k === "p" && armEdit()) return run(boneParentMenu);
  if (ctrl && /^[0-5]$/.test(k) && !e.shiftKey && !e.altKey) return run(() => setSubsurf(+k));
  if (ctrl) {
    if (k === "z" && e.shiftKey) return run(doRedo);
    if (k === "z") return run(doUndo);
    if (k === "y") return run(doRedo);
    if (k === "s") return run(() => void saveSceneCmd(e.shiftKey));
    if (k === "o") return run(() => void openSceneCmd());
    if (k === "n") return run(() => void newSceneCmd());
    if (k === "enter") return run(quickInsert);
    if (k === "f12" || code === "F12") return run(renderAnim);
    if (k === "a") return run(() => {
      const r = { x: mouse.x || innerWidth / 2, y: mouse.y || innerHeight / 2 };
      showMenu(r.x, r.y, objectMenu().find((m) => m.label === t("m3.applyTransform"))!.sub!());
    });
    if (k === "p") return run(parentMenu);
    if (k === "j") return run(joinMeshes);
    if (k === "g" && !editObj()) return run(newCollectionCmd);
    if (k === "i") return run(() => (editObj() ? selectAll("invert") : void importCmd()));
    if (k === "l") return run(() => selectLinked(false));
    if (k === "r" && editObj()) return run(() => ((cutting = true), updateCutPreview(), hint()));
    if (code === "Numpad1") return run(() => view.setView(new THREE.Vector3(0, 0, -1)));
    if (code === "Numpad3") return run(() => view.setView(new THREE.Vector3(-1, 0, 0)));
    if (code === "Numpad7") return run(() => view.setView(new THREE.Vector3(0, -1, 0)));
    if (code === "Numpad0" && e.altKey) return run(cameraToView);
    return false;
  }
  if (e.altKey && armEdit() && k === "p") return run(clearBoneParent);
  if (e.altKey) {
    if (k === "a") return run(() => selectAll("none"));
    if (k === "g") return run(() => clearTransform("pos"));
    if (k === "r") return run(() => clearTransform("rot"));
    if (k === "s") return run(() => clearTransform("scl"));
    if (k === "p") return run(clearParent);
    if (k === "h") return run(unhide);
    if (k === "z") return run(toggleXray);
    return false;
  }
  if (code === "F12") return run(renderImage);
  if (code === "F3") return run(commandSearch);
  if (code.startsWith("Numpad")) {
    const n = code.slice(6);
    if (n === "1") return run(() => view.setView(new THREE.Vector3(0, 0, 1)));
    if (n === "3") return run(() => view.setView(new THREE.Vector3(1, 0, 0)));
    if (n === "7") return run(() => view.setView(new THREE.Vector3(0, 1, 0)));
    if (n === "5") return run(() => view.setOrtho(!view.ortho));
    if (n === "0") return run(cameraView);
    if (n === "Decimal") return run(() => frameSelected());
    if (n === "4") return run(() => view.orbitBy(-15 * DEG, 0));
    if (n === "6") return run(() => view.orbitBy(15 * DEG, 0));
    if (n === "8") return run(() => view.orbitBy(0, -15 * DEG));
    if (n === "2") return run(() => view.orbitBy(0, 15 * DEG));
  }
  if (k === "home") return run(() => frameSelected(true));
  if (k === "tab" && e.shiftKey) return run(toggleSnap);
  if (k === "o" && !e.shiftKey && E.mode === "edit" && editObj()) return run(toggleProp);
  if (k === "tab" && activeObj()?.gp) return run(() => setMode(E.mode === "draw" ? "object" : "draw"));
  if (k === "tab") return run(() => setMode(E.mode === "edit" ? (modeFits(lastMode, activeObj()) && lastMode !== "sculpt" && lastMode !== "weight" ? lastMode : "object") : "edit"));
  if (k === " ") return run(() => play());
  if (k === "arrowleft") return run(() => setFrame(e.shiftKey ? E.s.start : E.s.frame - 1));
  if (k === "arrowright") return run(() => setFrame(e.shiftKey ? E.s.end : E.s.frame + 1));
  if (k === "arrowup") return run(() => jumpKey(1));
  if (k === "arrowdown") return run(() => jumpKey(-1));
  if (texObj()) {
    // texture paint: [ and ] size the Paint brush, X swaps the colours, E toggles the eraser
    const pb = paintBrush();
    const bar = () => (pb.save(), drawOverlay(), changed("head"));
    if (k === "[") return run(() => ((pb.brush.size = Math.max(1, Math.round(pb.brush.size / 1.15))), bar()));
    if (k === "]") return run(() => ((pb.brush.size = Math.min(1000, Math.round(pb.brush.size * 1.15))), bar()));
    if (k === "x") return run(() => (pb.swap(), bar()));
    if (k === "e") return run(() => ((pb.brush.blend = pb.brush.blend === "destination-out" ? "source-over" : "destination-out"), bar()));
    if (k === "z") return run(shadingMenu);
    if (k === "h" || k === "a" || k === "delete" || k === "g" || k === "r" || k === "s") return run(() => {});
  }
  if (paintObj()) {
    // brushes: Blender-style letters; F sizes the brush, Shift+F its strength
    if (k === "f") return run(() => startRadiusDrag(e.shiftKey ? "s" : "r"));
    if (k === "[") return run(() => ((brush.radius = Math.max(4, Math.round(brush.radius / 1.15))), drawOverlay(), changed("head")));
    if (k === "]") return run(() => ((brush.radius = Math.min(600, Math.round(brush.radius * 1.15))), drawOverlay(), changed("head")));
    if (E.mode === "sculpt" && (e.ctrlKey || e.metaKey) && k === "d") return run(() => ((brush.dyntopo = !brush.dyntopo), changed("head")));
    if (E.mode === "sculpt" && (e.ctrlKey || e.metaKey) && k === "r") return run(() => voxelRemeshObj(paintObj()!));
    if (E.mode === "sculpt") {
      const pick: Record<string, SculptTool> = { x: "draw", c: e.shiftKey ? "crease" : "clay", i: "inflate", s: "smooth", g: "grab", t: "flatten", p: "pinch" };
      if (pick[k]) return run(() => setSculptTool(pick[k]));
    } else {
      const n = Number(k);
      if (n >= 1 && n <= WEIGHT_TOOLS.length) return run(() => setWeightTool(WEIGHT_TOOLS[n - 1]));
    }
    if (k === "tab" || k === " " || k.startsWith("arrow") || k === "home") return false;
    if (k === "z") return run(shadingMenu);
    if (k === "h" || k === "a" || k === "x" || k === "delete" || k === "g" || k === "r" || k === "s") return run(() => {});
  }
  if (armEdit()) {
    if (k === "e") return run(armExtrude);
    if (k === "a" && e.shiftKey) return run(addBone);
    if (k === "d" && e.shiftKey) return run(duplicateBones);
  }
  if (poseObj() && k === "i") return run(() => poseKeyMenu(mouse.x || innerWidth / 2, mouse.y || innerHeight / 2));
  if ((poseObj() || E.mode === "object") && k === "e" && (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey))
    return run(() => tweenCmd(e.shiftKey ? "breakdown" : e.altKey ? "relax" : "push"));
  if (E.mode === "edit" && editObj()) {
    if (k === "k") return run(startKnife);
    if (k === "u") return run(() => showUvMenu(mouse.x || innerWidth / 2, mouse.y || innerHeight / 2));
  }
  if (E.mode === "edit" && editObj()) {
    if (k === "1") return run(() => setSelMode("vert"));
    if (k === "2") return run(() => setSelMode("edge"));
    if (k === "3") return run(() => setSelMode("face"));
    if (k === "e") return run(extrude);
    if (k === "i") return run(inset);
    if (k === "f") return run(() => editOp(t("m3.fill"), (m) => void (fill(m, E.vsel) || toast(t("m3.fillFail"), "error"))));
    if (k === "m") return run(mergeMenu);
    if (k === "l") return run(() => selectLinked(true));
    if (k === "p") return run(separate);
  }
  if (k === "g") return run(() => startModal("grab", t("m3.move")));
  if (k === "r") return run(() => startModal("rotate", t("m3.rotate")));
  if (k === "s") return run(() => startModal("scale", t("m3.scale")));
  if (k === "a" && e.shiftKey) return run(() => showMenu(mouse.x || innerWidth / 2, mouse.y || innerHeight / 2, addMenu()));
  if (k === "d" && e.shiftKey) return run(duplicate);
  if (k === "h" && e.shiftKey) return run(() => hide(false));
  if (k === "a") return run(() => selectAll(E.mode === "edit" ? "all" : E.sel.length ? "none" : "all"));
  if (k === "x" || k === "delete") return run(deleteSelected);
  if (k === "i") return run(() => keyMenu(mouse.x || innerWidth / 2, mouse.y || innerHeight / 2));
  if (k === "h") return run(() => hide(true));
  if (k === "z") return run(shadingMenu);
  if (k === "q") return run(() => setTool("select"));
  if (k === "w") return run(() => setTool("move"));
  if (k === "t") return run(() => setTool("rotate"));
  return false;
}

function shadingMenu() {
  const opt = (s: Shading, key: I18nKey) => ({ label: t(key), checked: E.shading === s, run: () => setShading(s) });
  showMenu(mouse.x || innerWidth / 2, mouse.y || innerHeight / 2, [opt("wire", "m3.sh.wire"), opt("solid", "m3.sh.solid"), opt("material", "m3.sh.material"), opt("rendered", "m3.sh.rendered")]);
}

// ------------------------------------------------------------ status line

function hint() {
  if (!hintEl) return;
  let s: string;
  if (modal) {
    const what = modal.kind === "grab" ? t("m3.move") : modal.kind === "rotate" ? t("m3.rotate") : modal.kind === "scale" ? t("m3.scale") : t("m3.inset");
    const ax = modal.axisName ? ` · ${t("m3.axis")} ${modal.axisName}` : "";
    const typed = modal.typed ? ` · ${t("m3.typed")}: ${modal.typed}` : "";
    s = `${modal.kind === "bevel" ? t("m3.bevel") : what}: ${modal.value}${ax}${typed}   —   ${modal.kind === "inset" ? t("m3.hintInset") : modal.kind === "bevel" ? t("m3.hintBevel") : t("m3.hintModal")}`;
  } else if (cutting) s = t("m3.hintCut");
  else if (knife) s = `${t("m3.hintKnife")}${knife.through ? ` · ${t("m3.knifeThrough")}` : ""}`;
  else if (radiusDrag) s = t("m3.hintRadius");
  else if (E.mode === "sculpt") s = t("m3.hintSculpt");
  else if (E.mode === "weight") s = t("m3.hintWeight");
  else if (E.mode === "texture") s = t("m3.tp.hint");
  else if (E.mode === "pose") s = t("m3.hintPose");
  else if (armEdit()) s = t("m3.hintArmEdit");
  else if (E.mode === "edit") s = t("m3.hintEdit");
  else s = altOrbit ? t("m3.hintObjectAlt") : t("m3.hintObject");
  if (view?.camView) s = `${t("m3.camViewOn")}${view.lockCam ? ` (${t("m3.lockCam")})` : ""} · ${s}`;
  hintEl.textContent = s;
}

function info() {
  if (!infoEl) return;
  const o = activeObj();
  const parts = [view.camView ? t("m3.camView") : view.ortho ? t("m3.ortho") : t("m3.persp")];
  if (o) parts.push(o.name);
  if (E.mode === "edit" && o?.mesh) parts.push(t("m3.editStat", { s: E.vsel.size, v: vcount(o.mesh), f: o.mesh.f.length }));
  if (paintObj()) parts.push(t("m3.sculptStat", { v: vcount(o!.mesh!), f: o!.mesh!.f.length }));
  if ((E.mode === "pose" || E.mode === "edit" || E.mode === "weight") && E.bone) {
    const arm = o?.arm ? o : byId(E.s, o?.skin);
    const b = arm?.arm?.bones.find((x) => x.id === E.bone);
    if (b) parts.push(b.name);
    else if (E.bone.startsWith(VG)) parts.push(E.bone.slice(VG.length));
  }
  const n = view.samples;
  if (n) parts.push(t("m3.samplesN", { n }));
  infoEl.textContent = parts.join(" · ");
}

// ------------------------------------------------------------ building the tab

function toolButton(tl: Tool, ic: IconName, key: I18nKey, sc: string) {
  return h("button", { class: `ibtn pt-toolbtn${E.tool === tl ? " on" : ""}`, title: `${t(key)} (${sc})`, "aria-label": t(key), onclick: () => setTool(tl) }, icon(ic, 17));
}

function renderTools() {
  const eo = editObj();
  if (paintObj()) {
    const sculpt = E.mode === "sculpt";
    toolsEl.replaceChildren(
      ...(sculpt
        ? SCULPT_TOOLS.map((b) =>
            h("button", { class: `ibtn pt-toolbtn${brush.tool === b ? " on" : ""}`, title: `${t(`m3.br.${b}` as I18nKey)} (${SCULPT_KEYS[b]})`, "aria-label": t(`m3.br.${b}` as I18nKey), onclick: () => setSculptTool(b) }, icon(SCULPT_ICON[b], 17)),
          )
        : WEIGHT_TOOLS.map((w, i) =>
            h("button", { class: `ibtn pt-toolbtn${brush.wtool === w ? " on" : ""}`, title: `${t(`m3.wt.${w}` as I18nKey)} (${i + 1})`, "aria-label": t(`m3.wt.${w}` as I18nKey), onclick: () => setWeightTool(w) }, icon(WEIGHT_ICON[w], 17)),
          )),
      h("div", { class: "s3-tsep" }),
      iconButton("focus", `${t("m3.frameSel")} (Num .)`, () => frameSelected(), "pt-toolbtn"),
    );
    return;
  }
  const ae = armEdit();
  toolsEl.replaceChildren(
    toolButton("select", "boxSelect", "m3.toolSelect", "Q"),
    toolButton("move", "move3d", "m3.move", "W / G"),
    toolButton("rotate", "rotateView", "m3.rotate", "T / R"),
    toolButton("scale", "scale3d", "m3.scale", "S"),
    h("div", { class: "s3-tsep" }),
    ...(ae
      ? [
          iconButton("arrowUp", `${t("m3.extrudeBone")} (E)`, armExtrude, "pt-toolbtn"),
          iconButton("bone", `${t("m3.addBone")} (Shift+A)`, addBone, "pt-toolbtn"),
          h("div", { class: "s3-tsep" }),
        ]
      : poseObj()
        ? [iconButton("key", `${t("m3.insertKey")} (I)`, (e) => poseKeyMenu(e.clientX, e.clientY), "pt-toolbtn"), h("div", { class: "s3-tsep" })]
        : []),
    ...(ae || poseObj()
      ? []
      : eo
      ? [
          iconButton("arrowUp", `${t("m3.extrude")} (E)`, extrude, "pt-toolbtn"),
          iconButton("squareSm", `${t("m3.inset")} (I)`, inset, "pt-toolbtn"),
          iconButton("gem", `${t("m3.bevel")} (Ctrl+B)`, bevel, "pt-toolbtn"),
          iconButton("line", `${t("m3.loopCut")} (Ctrl+R)`, () => ((cutting = true), updateCutPreview(), hint()), `pt-toolbtn${cutting ? " on" : ""}`),
          iconButton("knife", `${t("m3.knife")} (K)`, () => (knife ? endKnife(true) : startKnife()), `pt-toolbtn${knife ? " on" : ""}`),
          h("div", { class: "s3-tsep" }),
        ]
      : [iconButton("plus", `${t("m3.add")} (Shift+A)`, (e) => showMenu(e.clientX, e.clientY, addMenu()), "pt-toolbtn"), h("div", { class: "s3-tsep" })]),
    iconButton("camera", `${t("m3.camView")} (Num 0)`, cameraView, `pt-toolbtn${view.camView ? " on" : ""}`),
    iconButton("focus", `${t("m3.frameSel")} (Num .)`, () => frameSelected(), "pt-toolbtn"),
  );
}

function renderHead() {
  const seg = <V extends string>(cur: V, opts: [V, IconName | null, string, string][], set: (v: V) => void, cls = "") =>
    h(
      "div",
      { class: `s3-seg ${cls}` },
      ...opts.map(([v, ic, label, tip]) =>
        h("button", { class: `s3-segb${v === cur ? " on" : ""}`, title: tip, "aria-pressed": v === cur, onclick: () => set(v) }, ic ? icon(ic, 14) : null, label),
      ),
    );
  const ao = activeObj();
  const modes: [Mode, IconName | null, string, string][] = [
    ["object", "box", t("m3.objectMode"), `${t("m3.objectMode")} (Tab)`],
    ao?.gp ? ["draw", "pencil", t("m3.gp.drawMode"), `${t("m3.gp.drawMode")} (Tab)`] : ["edit", "grid3", t("m3.editMode"), `${t("m3.editMode")} (Tab)`],
  ];
  if (ao?.kind === "mesh") modes.push(["sculpt", "brush", t("m3.sculptMode"), `${t("m3.sculptMode")} (Ctrl+Tab)`]);
  if (modeFits("weight", ao)) modes.push(["weight", "droplet", t("m3.weightMode"), t("m3.weightMode")]);
  if (ao?.kind === "mesh" && ao.mat) modes.push(["texture", "paint", t("m3.tp.mode"), t("m3.tp.mode")]);
  if (ao?.arm || (ao?.kind === "mesh" && ao.skin)) modes.push(["pose", "pose", t("m3.poseMode"), `${t("m3.poseMode")} (Ctrl+Tab)`]);
  // with more than two modes only the current one keeps its name (the others show an icon and a tooltip)
  const modeSeg = seg(E.mode, modes.length > 2 ? modes.map(([v, ic, label, tip]) => [v, ic, v === E.mode ? label : "", tip] as [Mode, IconName | null, string, string]) : modes, (v) => setMode(v));
  // the brush settings sit in a strip over the view
  const gpo = gpObj();
  toolHdr.hidden = !paintObj() && !texObj() && !gpo;
  view.el.classList.toggle("tool-on", !!paintObj() || !!texObj() || !!gpo);
  view.el.classList.toggle("gp-draw", !!gpo);
  toolHdr.replaceChildren(...(paintObj() ? [brushSettings()] : texObj() ? [texBrushBar()] : gpo ? [gpToolBar(gpo, () => changed("head"))] : []));
  const lp = layersPanel(texObj());
  layersEl.hidden = !lp;
  layersEl.replaceChildren(...(lp ? [lp] : []));
  const uvBtn = editObj() || texObj()
    ? h("button", { class: `s3-segb s3-xr${E.uvOpen ? " on" : ""}`, title: t("m3.uv.editor"), onclick: () => ((E.uvOpen = !E.uvOpen), changed("head", "scene")) }, icon("layoutGrid", 14), "UV")
    : null;
  const selSeg =
    E.mode === "edit" && editObj()
      ? seg(
          E.selMode,
          [
            ["vert", "circle", "", `${t("m3.sel.vert")} (1)`],
            ["edge", "line", "", `${t("m3.sel.edge")} (2)`],
            ["face", "squareSm", "", `${t("m3.sel.face")} (3)`],
          ] as [SelMode, IconName, string, string][],
          (v) => setSelMode(v),
          "icons",
        )
      : null;
  const shadeSeg = seg(
    E.shading,
    [
      ["wire", "globe", "", t("m3.sh.wire")],
      ["solid", "circle", "", t("m3.sh.solid")],
      ["material", "palette", "", t("m3.sh.material")],
      ["rendered", "sun", "", t("m3.sh.rendered")],
    ],
    (v) => setShading(v),
    "icons",
  );
  const xr = h("button", { class: `s3-segb s3-xr${view.xray ? " on" : ""}`, title: `${t("m3.xray")} (Alt+Z)`, onclick: toggleXray }, icon("layers2", 14));
  const name = `${E.s.name}${E.dirty ? " •" : ""}`;
  headEl.replaceChildren(
    h("div", { class: "pt-menus" }, ...MENUS.filter(([, , on]) => on()).map(([k, f]) => menuBtn(k, f))),
    iconButton("undo", t("edit.undo"), doUndo),
    iconButton("redo", t("edit.redo"), doRedo),
    h("span", { class: "s3-scene-name", title: E.path ?? "" }, name),
    modeSeg,
    ...(selSeg ? [selSeg] : []),
    ...(uvBtn ? [uvBtn] : []),
    h("button", { class: `s3-segb s3-xr${E.trackOpen ? " on" : ""}`, title: t("m3.trk.open"), onclick: () => ((E.trackOpen = !E.trackOpen), changed("head", "scene")) }, icon("crosshair", 14), h("span", { class: "lbl" }, t("m3.trk.title"))),
    h("button", { class: `s3-segb s3-xr${E.nodesOpen ? " on" : ""}`, title: t("m3.nd.editor"), onclick: toggleNodes }, icon("nodes", 14), h("span", { class: "lbl" }, t("m3.nd.short"))),
    h("button", { class: `s3-segb s3-xr${E.compOpen ? " on" : ""}`, title: t("m3.cp.editor"), onclick: toggleComp }, icon("sliders", 14), h("span", { class: "lbl" }, t("m3.cp.short"))),
    h(
      "div",
      { class: "s3-seg s3-split" },
      h("button", { class: `s3-segb${E.snap.on ? " on" : ""}`, title: `${t("m3.snapping")} (Shift+Tab) · ${t(SNAP_NAMES[E.snap.to])}`, onclick: toggleSnap }, icon("magnet", 14)),
      h("button", { class: "s3-segb s3-caretb", title: t("m3.snapTo"), onclick: (e: MouseEvent) => showMenu(e.clientX, e.clientY, snapMenu()) }, icon("chevronDown", 11)),
    ),
    ...(E.mode === "edit" && editObj()
      ? [
          h(
            "div",
            { class: "s3-seg s3-split" },
            h("button", { class: `s3-segb${E.prop.on ? " on" : ""}`, title: `${t("m3.propEdit")} (O) · ${t(FALLOFF_NAMES[E.prop.falloff])}`, onclick: toggleProp }, icon("target", 14)),
            h("button", { class: "s3-segb s3-caretb", title: t("m3.propFalloff"), onclick: (e: MouseEvent) => showMenu(e.clientX, e.clientY, propMenu()) }, icon("chevronDown", 11)),
          ),
        ]
      : []),
    h("span", { class: "s3-sp" }),
    xr,
    shadeSeg,
    h("button", { class: "btn btn-sm", title: `${t("m3.renderImage")} (F12)`, onclick: renderImage }, icon("camera", 13), h("span", { class: "lbl" }, t("m3.render"))),
    h("button", { class: "btn btn-sm", title: t("m3.toPaintTip"), onclick: () => renderImage() }, icon("paint", 13), h("span", { class: "lbl" }, t("m3.toPaint"))),
    ...[liveChip()].filter((x): x is HTMLElement => !!x),
    h("button", { class: "btn btn-sm primary", title: "Ctrl+Enter", onclick: quickInsert }, icon("send", 13), t("pt.insert")),
  );
  renderTools();
}

/** Texture painting: the Paint tab's brush (size, opacity, hardness, preset), its colours and the eraser. */
function texBrushBar(): HTMLElement {
  const pb = paintBrush();
  const b = pb.brush;
  const num = (label: string, value: number, opts: { step: number; decimals: number; min: number; max: number; unit?: string }, set: (v: number) => void) =>
    h("label", { class: "s3-bset" }, h("span", { class: "s3-bl" }, label), scrub({ value, ...opts, onInput: (v) => (set(v), drawOverlay()), onEnd: () => (pb.save(), changed("head")) }));
  const col = h("input", { type: "color", class: "s3-color", value: pb.color, title: t("m3.tp.color") }) as HTMLInputElement;
  col.addEventListener("input", () => pb.setColor(col.value));
  const col2 = h("input", { type: "color", class: "s3-color", value: pb.color2, title: t("m3.tp.color2") }) as HTMLInputElement;
  col2.addEventListener("input", () => {
    pb.swap();
    pb.setColor(col2.value);
    pb.swap();
  });
  const preset = h("select", { class: "sel s3-bonesel", title: t("m3.tp.preset") }, h("option", { value: "" }, t("m3.tp.preset")), ...pb.presets.map((p) => h("option", { value: p.id }, p.key ? t(p.key) : p.name ?? p.id))) as HTMLSelectElement;
  preset.addEventListener("change", () => {
    const p = pb.presets.find((x) => x.id === preset.value);
    if (p) Object.assign(b, p.b), pb.save();
    changed("head");
  });
  preset.addEventListener("keydown", (e) => e.stopPropagation());
  const erase = b.blend === "destination-out";
  const colours = TX.ch === "color" ? [col, h("button", { class: "s3-segb", title: `${t("m3.tp.swap")} (X)`, onclick: () => (pb.swap(), changed("head")) }, "⇄"), col2] : [];
  const row1 = h(
    "div",
    { class: "s3-brush" },
    ...colours,
    num(t("m3.brushSize"), b.size, { step: 1, decimals: 0, min: 1, max: 1000, unit: " px" }, (v) => (b.size = v)),
    num(t("m3.tp.opacity"), b.opacity, { step: 1, decimals: 0, min: 1, max: 100, unit: "%" }, (v) => (b.opacity = v)),
    num(t("m3.tp.hardness"), b.hardness, { step: 1, decimals: 0, min: 0, max: 100, unit: "%" }, (v) => (b.hardness = v)),
    num(t("m3.tp.flow"), b.flow, { step: 1, decimals: 0, min: 1, max: 100, unit: "%" }, (v) => (b.flow = v)),
    preset,
    h("button", { class: `s3-segb s3-xr${erase ? " on" : ""}`, title: t("m3.tp.erase"), onclick: () => ((b.blend = erase ? "source-over" : "destination-out"), pb.save(), changed("head")) }, icon("eraser", 13)),
    h("button", { class: "s3-segb s3-xr", title: t("m3.tex.menuTip"), onclick: (e: MouseEvent) => {
      const o = texObj();
      if (o) showMenu(e.clientX, e.clientY, textureMenu(o));
    } }, icon("paint", 13), h("span", { class: "lbl" }, t("m3.tex.menu"))),
  );
  const row2 = h("div", { class: "s3-brush" }, ...texBarParts(view, texObj(), drawOverlay));
  return h("div", { class: "s3-brushcol" }, row1, row2);
}

/** The brush's size, strength and mirror (and the weight and bone in weight paint), in the top bar. */
function brushSettings(): HTMLElement {
  const num = (label: string, value: number, opts: { step: number; decimals: number; min: number; max: number; unit?: string }, set: (v: number) => void) =>
    h(
      "label",
      { class: "s3-bset" },
      h("span", { class: "s3-bl" }, label),
      scrub({ value, ...opts, onInput: (v) => (set(v), drawOverlay()), onEnd: () => changed("head") }),
    );
  const sym = h("button", { class: `s3-segb s3-xr${brush.symX ? " on" : ""}`, title: t("m3.symX"), onclick: () => ((brush.symX = !brush.symX), changed("head")) }, "X ⇆");
  const parts: HTMLElement[] = [
    num(t("m3.brushSize"), brush.radius, { step: 1, decimals: 0, min: 4, max: 600, unit: " px" }, (v) => (brush.radius = v)),
    num(t("m3.brushStrength"), brush.strength, { step: 0.01, decimals: 2, min: 0.01, max: 1 }, (v) => (brush.strength = v)),
  ];
  if (E.mode === "weight") {
    parts.push(num(t("m3.weightValue"), brush.value, { step: 0.01, decimals: 2, min: 0, max: 1 }, (v) => (brush.value = v)));
    const o = paintObj();
    const arm = byId(E.s, o?.skin);
    const selEl = h("select", { class: "sel s3-bonesel", title: t("m3.activeBone") }) as HTMLSelectElement;
    for (const b of arm?.arm?.bones ?? []) selEl.append(h("option", { value: b.id, selected: b.id === E.bone }, b.name));
    for (const k of groupKeys(o?.mesh)) selEl.append(h("option", { value: k, selected: k === E.bone }, `▤ ${k.slice(VG.length)}`));
    selEl.addEventListener("change", () => ((E.bone = selEl.value), changed("scene", "panels", "head")));
    selEl.addEventListener("keydown", (e) => e.stopPropagation());
    parts.push(selEl);
  }
  if (E.mode === "sculpt") {
    parts.push(h("button", { class: `s3-segb${brush.dyntopo ? " on" : ""}`, title: t("m3.dyn.tip"), onclick: () => ((brush.dyntopo = !brush.dyntopo), changed("head")) }, t("m3.dyn.short")));
    if (brush.dyntopo) parts.push(num(t("m3.dyn.detail"), brush.detail, { step: 0.2, decimals: 0, min: 2, max: 100, unit: " px" }, (v) => (brush.detail = v)));
  }
  parts.push(sym);
  return h("div", { class: "s3-brush" }, ...parts);
}

/** A pen's pressure (a mouse presses fully). */
const penPressure = (e: PointerEvent) => (e.pointerType === "pen" ? Math.max(0.02, e.pressure || 0) : 1);

function onViewPointer() {
  const c = view.canvas;
  let down: { x: number; y: number; btn: number; add: boolean; alt: boolean } | null = null;
  c.addEventListener("pointermove", (e) => {
    mouse.x = e.clientX;
    mouse.y = e.clientY;
    keys.ctrl = e.ctrlKey;
    keys.shift = e.shiftKey;
    if (radiusDrag) return updateRadiusDrag();
    if (gpBusy()) return void gpPointerMove(e, view);
    if (texPointerMove(e, view)) return drawOverlay();
    if (texStroking()) {
      texStrokeMove(e.clientX, e.clientY, penPressure(e));
      drawOverlay();
      return;
    }
    if (texObj()) drawOverlay();
    if (stroking()) {
      strokeMove(view, e.clientX, e.clientY);
      view.draw();
      return;
    }
    if (paintObj()) drawOverlay();
    if (modal) return updateModal();
    if (cutting) return updateCutPreview();
    if (knife) return updateKnife();
    if (down && down.btn === 0 && !down.alt && !view.gizmo.dragging) {
      if (box || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4) {
        box = { x0: down.x, y0: down.y, x1: e.clientX, y1: e.clientY };
        drawOverlay();
      }
    }
  });
  c.addEventListener("pointerenter", () => (mouse.in = true));
  c.addEventListener("pointerleave", () => ((mouse.in = false), paintObj() && drawOverlay()));
  c.addEventListener("pointerdown", (e) => {
    mouse.x = e.clientX;
    mouse.y = e.clientY;
    c.focus({ preventScroll: true });
    if (modal) {
      e.preventDefault();
      e.stopImmediatePropagation();
      endModal(e.button === 0);
      return;
    }
    if (cutting && e.button === 0) {
      e.stopImmediatePropagation();
      const o = editObj();
      const edge = o ? nearestEdge(o, screenVerts(o), e.clientX, e.clientY, 40) : null;
      cutting = false;
      cutPreview = null;
      drawOverlay();
      if (o && edge) editOp(t("m3.loopCut"), (m) => loopCut(m, edge[0], edge[1]));
      hint();
      return;
    }
    if (knife && (e.button === 0 || e.button === 2)) {
      e.stopImmediatePropagation();
      if (e.button === 2) {
        noMenuUntil = performance.now() + 400;
        return endKnife(false);
      }
      const o = editObj();
      const p = o ? knifePick(o, e.clientX, e.clientY, knife.through) : null;
      const last = knife.picks[knife.picks.length - 1];
      const ls = last ? view.toScreen(last.w) : null;
      const r = view.size;
      if (p && !(ls && Math.hypot(ls.x + r.left - e.clientX, ls.y + r.top - e.clientY) < 3)) knife.picks.push(p);
      updateKnife();
      return;
    }
    if (cutting && e.button === 2) {
      cutting = false;
      cutPreview = null;
      drawOverlay();
      hint();
      return;
    }
    if (radiusDrag) {
      e.stopImmediatePropagation();
      return endRadiusDrag(e.button === 0);
    }
    if (e.button === 0 && view.gizmo.axis !== null && view.gizmo.getHelper().visible) return;
    if (gpObj() && !(e.altKey && altOrbit) && gpPointerDown(e, view)) {
      c.setPointerCapture(e.pointerId);
      e.stopImmediatePropagation();
      return;
    }
    const tob = texObj();
    if (tob && texPointerDown(e, view)) {
      if (e.button === 2) noMenuUntil = performance.now() + 100000;
      c.setPointerCapture(e.pointerId);
      e.stopImmediatePropagation();
      drawOverlay();
      return;
    }
    if (tob && e.button === 0 && !(e.altKey && altOrbit)) {
      const before = snap();
      if (beginViewStroke(view, tob, e.clientX, e.clientY, penPressure(e))) {
        strokeBefore = before;
        c.setPointerCapture(e.pointerId);
        e.stopImmediatePropagation();
      }
      return;
    }
    const po = paintObj();
    if (po && e.button === 0 && !(e.altKey && altOrbit)) {
      const before = snap();
      const kind = E.mode === "sculpt" ? "sculpt" : "weight";
      if (kind === "weight" && !E.bone) return toast(t("m3.pickBone"), "error");
      if (strokeBegin(view, po, e.clientX, e.clientY, { ctrl: e.ctrlKey, shift: e.shiftKey }, kind, E.bone)) {
        strokeBefore = before;
        c.setPointerCapture(e.pointerId);
        e.stopImmediatePropagation();
        view.draw();
      }
      return;
    }
    if (e.button === 0) {
      down = { x: e.clientX, y: e.clientY, btn: 0, add: e.shiftKey || e.ctrlKey, alt: e.altKey && altOrbit };
      c.setPointerCapture(e.pointerId);
    }
  });
  c.addEventListener("pointerup", (e) => {
    if (gpBusy()) return void gpPointerUp(view);
    if (texPointerUp()) {
      noMenuUntil = performance.now() + 300;
      return drawOverlay();
    }
    if (texStroking()) {
      const o = texObj();
      if (endViewStroke(o) && strokeBefore) commit(strokeBefore, t("m3.tp.stroke"));
      strokeBefore = null;
      changed("scene", "panels");
      return;
    }
    if (stroking()) {
      const o = paintObj();
      if (strokeEnd() && o && strokeBefore) {
        // weights change how the posed mesh bends: rebuild it once per stroke
        if (E.mode === "weight" || lastStrokeTopo()) o.rev = nextRev();
        commit(strokeBefore, t(E.mode === "sculpt" ? (`m3.br.${brush.tool}` as I18nKey) : "m3.weightMode"));
      }
      strokeBefore = null;
      return;
    }
    const d = down;
    down = null;
    if (!d || e.button !== 0) return;
    if (box) {
      const b = { x0: Math.min(box.x0, box.x1), y0: Math.min(box.y0, box.y1), x1: Math.max(box.x0, box.x1), y1: Math.max(box.y0, box.y1) };
      box = null;
      drawOverlay();
      if (armEdit() || poseObj()) return armBox(b, d.add);
      return boxSelect(b, d.add);
    }
    if (d.alt || view.gizmo.dragging) return;
    if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 4) return;
    if (armEdit()) return armClick(e.clientX, e.clientY, d.add);
    if (poseObj()) return poseClick(e.clientX, e.clientY, d.add);
    if (editObj()) return editClick(e.clientX, e.clientY, d.add, e.altKey);
    const id = view.pick(e.clientX, e.clientY);
    // a click on another mesh while editing would be in object mode only
    selectObj(id, d.add);
  });
  c.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    if (modal) return endModal(false);
    if (knife || performance.now() < noMenuUntil) return;
    contextMenu(e.clientX, e.clientY);
  });
  c.addEventListener("dblclick", (e) => {
    if (knife) return endKnife(true);
    if (E.mode === "object") {
      const id = view.pick(e.clientX, e.clientY);
      if (id && modeFits("edit", byId(E.s, id))) {
        selectObj(id, false);
        setMode("edit");
      }
    }
  });
  // Alt + left button orbits when that option is on; keep OrbitControls in step with the Alt key
  window.addEventListener("keydown", (e) => e.key === "Alt" && altOrbit && view.setButtons(true));
  window.addEventListener("keyup", (e) => e.key === "Alt" && view.setButtons(false));
  // the view's own buttons stop working while the mouse drives a transform
  c.addEventListener("wheel", (e) => modal && e.stopImmediatePropagation(), { capture: true });
}

/** Model files dropped on the window while the 3D tab is open are imported; scenes are opened. */
export function drop3D(paths: string[]) {
  const scene = paths.find((p) => /\.nv3d$/i.test(p));
  if (scene) return void openSceneCmd(scene);
  const models = paths.filter((p) => MODEL_EXT.includes(p.split(".").pop()!.toLowerCase()));
  if (models.length) void importCmd(models);
  else toast(t("m3.dropHint"), "error");
}

/** Takes over the tab's section (made by shell.ts, which loads this module on first use). */
export function mount(el: HTMLElement) {
  root = el;
}

/** How the armature being worked on shows its bones (edit: joints; pose and weight paint: posed bones). */
function boneLook(): BoneLook | null {
  const o = activeObj();
  if (!o) return null;
  if (E.mode === "edit" && o.arm) return { arm: o.id, mode: "edit", sel: new Set(selJoints(o)), active: E.bone };
  if (E.mode === "pose" && o.arm) return { arm: o.id, mode: "pose", sel: E.bsel, active: E.bone };
  if (E.mode === "weight" && o.skin) return { arm: o.skin, mode: "pose", sel: new Set(E.bone ? [E.bone] : []), active: E.bone };
  return null;
}

function realBuild() {
  built = true;
  setScene(freshScene(), null);
  live = new Live({ render: liveRender, place: livePlace }, () => E.s);
  if (!queueChecked) (queueChecked = true), void checkQueue();
  if (!aheadStarted) {
    // simulations worked out ahead while idle; the timeline's cache bar shows them fill
    aheadStarted = true;
    startAhead(() => (built ? E.s : null), () => E.playing, () => changed("timeline"));
    onChange("scene", wakeAhead);
  }
  live.onState = () => changed("head");
  live.onError = (e) => toast(String((e as Error)?.message ?? e), "error");
  onEdit(() => live.changed());
  view = new Viewport();
  E.view = view;
  view.onDraw = () => {
    drawOverlay();
    info();
  };
  view.onCamMove = camFollowsView;
  view.plateFor = () => {
    const p = E.s.plate;
    if (!p?.show) return null;
    const c = viewPlate(E.s, () => view.draw());
    return c ? { c, key: viewPlateKey(), opacity: p.opacity, lens: lensOf(E.s) } : null;
  };
  ov = h("canvas", { class: "s3-ov" }) as HTMLCanvasElement;
  infoEl = h("div", { class: "s3-info" });
  toolHdr = h("div", { class: "s3-toolhdr", hidden: true });
  layersEl = h("div", { class: "s3-lyrwrap", hidden: true });
  view.el.append(ov, infoEl, toolHdr, layersEl);
  view.canvas.tabIndex = 0;
  headEl = h("div", { class: "pt-head s3-head" });
  toolsEl = h("div", { class: "pt-tools s3-tools" });
  hintEl = h("div", { class: "s3-hintbar" });
  const outliner = buildOutliner() as HTMLElement & { render: () => void };
  const props = buildProps();
  const timeline = buildTimeline();
  const side = h("div", { class: "s3-side" }, h("div", { class: "s3-sideh" }, icon("layers", 13), t("m3.outliner")), outliner, props);
  const uvEl = buildUvEditor();
  const trackEl = buildTrackEditor(() => ((E.trackOpen = false), changed("head", "scene")));
  setUvPaint(() => {
    if (!texObj()) return null;
    const pb = paintBrush();
    return { tb: { brush: pb.brush, color: pb.color, color2: pb.color2 }, view };
  });
  setUvHooks(() => editObj() ?? texObj(), (o) => {
    const w = worldMatrix(o);
    view.camera.updateMatrixWorld();
    return (p: V3) => {
      const q = v3(p).applyMatrix4(w).project(view.camera);
      return [q.x * (view.size.w / Math.max(1, view.size.h)), q.y];
    };
  });
  nodesEl = buildNodeEditor(toggleNodes);
  nodesEl.hidden = !E.nodesOpen;
  compEl = buildCompEditor(toggleComp);
  compEl.hidden = !E.compOpen;
  const center = h("div", { class: "s3-center" }, view.el, nodesEl, compEl);
  const body = h("div", { class: "s3-body" }, toolsEl, center, uvEl, trackEl, side);
  root.append(headEl, body, timeline, hintEl);
  gizmoEvents();
  onViewPointer();
  // the wheel sizes the proportional editing radius while moving
  view.el.addEventListener(
    "wheel",
    (e) => {
      if (!modal?.prop) return;
      e.preventDefault();
      e.stopPropagation();
      E.prop.radius = Math.max(1e-3, E.prop.radius * (e.deltaY < 0 ? 1.12 : 1 / 1.12));
      updateModal();
    },
    { capture: true, passive: false },
  );
  // an operation's settings panel lasts until something else is done
  onChange("scene", () => {
    if (opEl && opBefore && undoTop() !== opBefore) closeOpPanel();
  });
  setParentFn(doParent);
  // a displacement picture finished loading: the meshes that use it are built again
  onModPicture(() => changed("scene"));
  setApplyModifierFn((o, i) => {
    const b = snap();
    const mods = o.mods ?? [];
    const gm = mods[i];
    if (gm && isGen(gm)) {
      // the copies become objects of their own (beside the host), the generator goes
      const only: Scene3 = { ...E.s, objs: E.s.objs.map((x) => (x.id === o.id ? { ...x, mods: [{ ...gm, on: true }] } : x)) };
      const host = only.objs.find((x) => x.id === o.id)!;
      const n = instancesOf(only, host, true).reduce((a, g) => a + g.n, 0);
      const MAX = 5000;
      if (n > MAX) return void toast(t("m3.gn.tooMany", { n, max: MAX }), "error");
      const W = worldMatrix(o);
      const made: string[] = [];
      realise(only, host, (src, m) => {
        const c: Obj3 = structuredClone(src);
        c.id = newId();
        c.name = uniqueName(E.s, src.name);
        c.parent = null;
        c.visible = true;
        c.render = true;
        c.mods = (c.mods ?? []).filter((x) => !isGen(x));
        c.rev = nextRev();
        setWorldMatrix(c, W.clone().multiply(m));
        E.s.objs.push(c);
        made.push(c.id);
      });
      mods.splice(i, 1);
      o.rev = nextRev();
      if (made.length) E.sel = made;
      commit(b, t("m3.apply"));
      toast(t("m3.gn.applied", { n: made.length }));
      return;
    }
    const keep = mods.slice(i + 1);
    o.mods = mods.slice(0, i + 1);
    o.mesh = clone(finalMesh(o, false, false, null, E.s)!);
    o.mods = keep;
    o.rev = nextRev();
    commit(b, t("m3.apply"));
  });
  setRenderActions({ image: renderImage, anim: renderAnim });
  setPhysActions({ bake: bakePhysics, clear: clearPhysics, nodes: openNodes });
  setVgPaint(() => setMode("weight"));
  setProbeActions({ rebake: () => void view.rebakeProbes() });
  // the physics engine loads on first use: put the bodies in place once it is there
  onPhysicsReady(() => {
    applySim(E.s);
    changed("scene", "panels");
  });
  document.addEventListener("nv:3dMenu", (e) => {
    const d = (e as CustomEvent<{ x: number; y: number }>).detail;
    contextMenu(d.x, d.y);
  });

  onChange("scene", () => {
    // simulated bodies follow any change of their settings (not while one is being moved by hand)
    if (hasBodies(E.s) && !modal && !view.gizmo.dragging) applySim(E.s);
    const ao = activeObj();
    view.sync(E.s, {
      editing: (E.mode === "edit" || E.mode === "sculpt") && ao?.mesh ? E.active : null,
      shading: E.shading,
      weights: E.mode === "weight" && ao?.mesh ? { id: ao.id, bone: E.bone } : null,
      bones: boneLook(),
      checker: E.checker,
    });
    view.setSelection(E.mode === "sculpt" || E.mode === "weight" || E.mode === "texture" ? [] : E.sel, E.active);
    const eo = editObj();
    const ae = armEdit();
    if (ae) {
      // the joints as points of a cage (edges along the bones)
      const a = ae.arm!;
      const ks = joints(a);
      const at = new Map(ks.map((k, i) => [k, i]));
      const cm: MeshData = { v: ks.flatMap((k) => jointPos(a, k)!), f: [], e: a.bones.map((b) => [at.get(canonJoint(a, `${b.id}:h`))!, at.get(`${b.id}:t`)!] as [number, number]) };
      const js = new Set(selJoints(ae));
      view.setCage(ae.id, cm, new Set(ks.flatMap((k, i) => (js.has(k) ? [i] : []))), "vert", worldMatrix(ae));
    } else view.setCage(eo?.id ?? null, eo?.mesh ?? null, E.vsel, E.selMode, eo ? worldMatrix(eo) : null);
    // the tracking panel takes the UV editor's place
    const trkOn = E.trackOpen;
    const uvOn = !trkOn && E.uvOpen && !!(eo || texObj());
    body.classList.toggle("uv", uvOn || trkOn);
    uvEl.hidden = !uvOn;
    trackEl.hidden = !trkOn;
    if (!uvEl.hidden) uvEl.render();
    if (trkOn) trackEl.render();
    if (!gz && !modal) updateGizmo();
    info();
    if (!modal) updateAnimOverlay();
  });
  onChange("sel", () => {
    view.setSelection(E.mode === "sculpt" || E.mode === "weight" || E.mode === "texture" ? [] : E.sel, E.active);
    updateGizmo();
    info();
    updateAnimOverlay();
  });
  onChange("outliner", () => outliner.render());
  onChange("panels", () => {
    if (!E.playing) props.render();
    nodesEl?.sync();
    compEl?.sync();
  });
  onChange("timeline", () => timeline.render());
  onChange("head", () => {
    renderHead();
    hint();
    if (E.trackOpen) trackEl.render();
  });
  changed();
  hint();
  // main.ts saves it every minute and when the window closes
  void restoreAutosave();
}

export function show3D(on: boolean) {
  active = on;
  root.hidden = !on;
  if (on && !built) realBuild();
  if (!on && E.playing) play(false);
  if (on) {
    changed();
    view.draw();
  }
}

// keep a reference for debugging in development builds
if (import.meta.env.DEV)
  (window as unknown as Record<string, unknown>).__3d = { E, startModal, setMode, addPrimitive, extrude, inset, key3D, frameSelected, addArmature, addText, bindArmature, bevel, brush, startKnife, endKnife, setBodies, addParticles, addField, toggleNodes, bakePhysics, setFrame, changed, addPencil, importCmd, openFolderTextures, get view() { return view; } };
