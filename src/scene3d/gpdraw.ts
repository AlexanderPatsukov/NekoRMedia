// Drawing with Grease Pencil (the Draw mode of a pencil object): the pen or mouse lays a stroke on a plane facing the
// view through the object's origin, or onto the surfaces of meshes under it; the eraser takes away what it passes
// over (in screen pixels). Strokes go into the active layer's drawing at the current frame (made when there is
// none: that is how frame-by-frame animation is drawn).
import * as THREE from "three";
import { t } from "../i18n";
import { toast } from "../ui";
import { objWorld } from "./cons";
import { drawFrame, eraseAt, frameAt, smoothStroke, thinStroke, type GPStroke } from "./gpencil";
import type { Obj3 } from "./model";
import { activeObj, changed, commit, E, nextRev, snap } from "./state";
import type { Viewport } from "./view";

export const GPT = {
  tool: "draw" as "draw" | "erase",
  /** where strokes go: the plane through the object's origin facing the view, or the surfaces under the pen */
  place: "origin" as "origin" | "surface",
  /** line width of new strokes (world units) */
  width: 0.03,
  /** the eraser's radius, screen pixels */
  radius: 20,
  /** how much a stroke is smoothed when it is finished */
  smooth: 2,
};

export const gpObj = (): Obj3 | null => {
  const o = activeObj();
  return E.mode === "draw" && o?.gp ? o : null;
};

let cur: { o: Obj3; st: GPStroke; before: ReturnType<typeof snap>; inv: THREE.Matrix4; plane: THREE.Plane; last: { x: number; y: number } | null } | null = null;
let erasing: { o: Obj3; before: ReturnType<typeof snap>; any: boolean } | null = null;

export const gpBusy = () => !!cur || !!erasing;

const pressureOf = (e: PointerEvent) => (e.pointerType === "pen" ? Math.max(0.02, e.pressure || 0) : 1);

/** The world point under the pointer: on a surface (surface placement), else on the drawing plane. */
function pointAt(view: Viewport, cx: number, cy: number, plane: THREE.Plane): THREE.Vector3 | null {
  if (GPT.place === "surface") {
    const hit = view.pickAnySurface(cx, cy);
    // a hair off the surface towards the eye, so the band is not cut by it
    if (hit) return hit.point.addScaledVector(view.rayAt(cx, cy).direction, -Math.max(1e-4, hit.dist * 0.004));
  }
  return view.rayAt(cx, cy).intersectPlane(plane, new THREE.Vector3());
}

function layerOf(o: Obj3) {
  const gp = o.gp!;
  return gp.layers.find((l) => l.id === gp.active) ?? gp.layers[0];
}

export function gpPointerDown(e: PointerEvent, view: Viewport): boolean {
  const o = gpObj();
  if (!o || e.button !== 0) return false;
  const l = layerOf(o);
  if (!l) return false;
  if (l.lock) {
    toast(t("m3.gp.locked"), "error");
    return true;
  }
  const W = objWorld(E.s, o);
  if (GPT.tool === "erase") {
    erasing = { o, before: snap(), any: false };
    gpPointerMove(e, view);
    return true;
  }
  const origin = new THREE.Vector3().setFromMatrixPosition(W);
  const dir = view.rayAt(e.clientX, e.clientY).direction;
  const camDir = new THREE.Vector3();
  view.camera.getWorldDirection(camDir);
  const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(camDir.lengthSq() ? camDir : dir, origin);
  const before = snap();
  const st: GPStroke = { p: [], mat: o.gp!.mat, w: GPT.width };
  drawFrame(l, E.s.frame).strokes.push(st);
  cur = { o, st, before, inv: W.clone().invert(), plane, last: null };
  gpPointerMove(e, view);
  return true;
}

export function gpPointerMove(e: PointerEvent, view: Viewport): boolean {
  if (erasing) {
    const o = erasing.o;
    const l = layerOf(o);
    const fr = l && frameAt(l, E.s.frame);
    if (!fr) return true;
    const W = objWorld(E.s, o);
    const r = view.size;
    const w = new THREE.Vector3();
    const hit = eraseAt(fr, new THREE.Vector3(), GPT.radius, (p) => {
      const s = view.toScreen(w.copy(p).applyMatrix4(W));
      return s ? Math.hypot(s.x + r.left - e.clientX, s.y + r.top - e.clientY) : Infinity;
    });
    if (hit) {
      erasing.any = true;
      o.rev = nextRev();
      changed("scene");
    }
    return true;
  }
  if (!cur) return false;
  // a point every couple of pixels
  if (cur.last && Math.hypot(e.clientX - cur.last.x, e.clientY - cur.last.y) < 2) return true;
  const p = pointAt(view, e.clientX, e.clientY, cur.plane);
  if (!p) return true;
  cur.last = { x: e.clientX, y: e.clientY };
  p.applyMatrix4(cur.inv);
  cur.st.p.push(p.x, p.y, p.z, pressureOf(e));
  cur.o.rev = nextRev();
  changed("scene");
  return true;
}

export function gpPointerUp(view: Viewport): boolean {
  if (erasing) {
    const { before, any } = erasing;
    erasing = null;
    if (any) commit(before, t("m3.gp.erase"));
    return true;
  }
  if (!cur) return false;
  const { o, st, before } = cur;
  cur = null;
  const l = layerOf(o);
  const fr = l && frameAt(l, E.s.frame);
  if (st.p.length < 4) {
    if (fr) fr.strokes = fr.strokes.filter((x) => x !== st);
    changed("scene");
    return true;
  }
  // fewer points where they crowd, a little smoothing
  const W = objWorld(E.s, o);
  const first = new THREE.Vector3(st.p[0], st.p[1], st.p[2]).applyMatrix4(W);
  const px = view.pixelSize(first) / Math.max(1e-6, new THREE.Vector3().setFromMatrixScale(W).x);
  st.p = smoothStroke(thinStroke(st.p, px * 1.5), GPT.smooth);
  // ends that meet (closer than a dozen pixels) close the stroke: it can be filled
  const n = st.p.length / 4;
  if (n > 3) {
    const a = view.toScreen(new THREE.Vector3(st.p[0], st.p[1], st.p[2]).applyMatrix4(W)),
      b = view.toScreen(new THREE.Vector3(st.p[(n - 1) * 4], st.p[(n - 1) * 4 + 1], st.p[(n - 1) * 4 + 2]).applyMatrix4(W));
    if (a && b && Math.hypot(a.x - b.x, a.y - b.y) < 12) st.cyclic = true;
  }
  o.rev = nextRev();
  commit(before, t("m3.gp.stroke"));
  return true;
}
