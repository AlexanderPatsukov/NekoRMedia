// Render layers: the same frame rendered again with only some of the scene in it (a foreground, a background, the
// shadows alone), each its own see-through picture with its own passes, for putting together in the video editor
// or another compositor. A layer is a copy of the scene set up for it: what is not in its collections is left out,
// cut out of the picture (a holdout: it still hides what is behind it) or kept only for the shadows that fall on it;
// a shadow layer draws nothing of its objects but the shadows they cast on the rest.
import { collTree } from "./collections";
import { byId, defaultMat, newId, type Obj3, type RenderLayer, type Scene3 } from "./model";

/** A new layer (all of the scene, nothing else left out). */
export function newLayer(s: Scene3, name: string): RenderLayer {
  const L: RenderLayer = { id: newId(), name, on: true, colls: [], others: "hide" };
  (s.render.layers ??= []).push(L);
  return L;
}

/** The layers that render (switched on, each name once: the files are named after them). */
export function activeLayers(s: Scene3): RenderLayer[] {
  const seen = new Set<string>();
  return (s.render.layers ?? []).filter((L) => L.on && !seen.has(layerFile(L)) && seen.add(layerFile(L)));
}

/** The layer's name as it goes into file names. */
export const layerFile = (L: RenderLayer) => L.name.trim().replace(/[^\p{L}\p{N}_-]+/gu, "_") || "layer";

/** Whether an object is in the layer: in one of its collections (or under an object that is); every object without collections. */
export function inLayer(s: Scene3, L: RenderLayer, o: Obj3): boolean {
  if (!L.colls.length) return true;
  const tree = new Set<string>();
  for (const c of L.colls) for (const id of collTree(s, c)) tree.add(id);
  for (let x: Obj3 | undefined = o; x; x = byId(s, x.parent)) if (x.colls?.some((c) => tree.has(c))) return true;
  return false;
}

/**
 * Sets up a copy of the scene (changed in place) to render the layer: see-through, without the compositor and the
 * video plate, with the layer's passes. Lights, cameras and empties stay as they are (they light every layer).
 */
export function layerScene(sc: Scene3, L: RenderLayer): Scene3 {
  const r = sc.render;
  r.transparent = true;
  r.passes = { ...(L.passes ?? r.passes ?? {}) };
  r.layers = undefined;
  sc.comp = undefined;
  if (sc.plate) sc.plate = { ...sc.plate, inRender: false };
  // a shadow layer: the fast render (the path tracer cannot draw shadows of what it does not see)
  if (L.shadows) r.engine = "raster";
  for (const o of sc.objs) {
    if (o.kind !== "mesh") continue;
    const mine = inLayer(sc, L, o);
    if (L.shadows) {
      // its own: seen only by their shadows; the rest: only catching them (casting none of their own)
      if (mine) o.castOnly = true;
      else (o.catcher = true), (o.noCast = true);
      continue;
    }
    if (mine) continue;
    if (L.others === "hide") o.render = false;
    else if (L.others === "holdout") o.mat = { ...(o.mat ?? defaultMat()), holdout: true };
    else o.catcher = true;
  }
  return sc;
}
