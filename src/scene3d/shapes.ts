// Shape keys: other shapes of the same mesh (a smile, a blink) stored as offsets from its basis shape and mixed in by
// their values (animatable). Editing a key in edit or sculpt mode swaps it in: the mesh then holds basis + that key's
// offsets, the basis waits in `sk.__basis`, and leaving the mode turns the edit back into the key's offsets.
import { newId, type Obj3 } from "./model";
import { fitShapes, SK_BASIS, vcount, type MeshData } from "./mesh";

export const BASIS = SK_BASIS;
export { fitShapes };

/** The mesh with its shape keys mixed in (null when they change nothing, or while a key is being edited). */
export function mixShapes(o: Obj3, m: MeshData | undefined = o.mesh): MeshData | null {
  if (!m?.sk || !o.shapes?.length || m.sk[BASIS]) return null;
  const live = o.shapes.filter((k) => !k.mute && Math.abs(k.value) > 1e-6 && m.sk![k.id]);
  if (!live.length) return null;
  fitShapes(m);
  const v = m.v.slice();
  for (const k of live) {
    const d = m.sk[k.id];
    const w = k.value;
    for (let i = 0; i < v.length; i++) v[i] += d[i] * w;
  }
  return { ...m, v };
}

/** A key from the current mix (or the basis): its offsets are those of the mix. */
export function addShape(o: Obj3, name: string, fromMix: boolean): string {
  const m = o.mesh!;
  m.sk ??= {};
  o.shapes ??= [];
  const id = newId();
  const mix = fromMix ? mixShapes(o) : null;
  m.sk[id] = mix ? mix.v.map((x, i) => x - m.v[i]) : new Array(m.v.length).fill(0);
  o.shapes.push({ id, name, value: 0, min: 0, max: 1 });
  return id;
}

export function removeShape(o: Obj3, id: string) {
  if (o.shapeActive === id) endShapeEdit(o), (o.shapeActive = null);
  o.shapes = (o.shapes ?? []).filter((k) => k.id !== id);
  if (o.mesh?.sk) delete o.mesh.sk[id];
}

/** Puts the active key into the mesh for editing (edit and sculpt modes). */
export function beginShapeEdit(o: Obj3) {
  const m = o.mesh;
  const k = o.shapeActive;
  if (!m?.sk || !k || !m.sk[k] || m.sk[BASIS]) return;
  fitShapes(m);
  m.sk[BASIS] = m.v.slice();
  const d = m.sk[k];
  for (let i = 0; i < m.v.length; i++) m.v[i] += d[i];
}

/** Turns the edited mesh back into the key's offsets and brings the basis back. */
export function endShapeEdit(o: Obj3) {
  const m = o.mesh;
  if (!m?.sk?.[BASIS]) return;
  fitShapes(m);
  const b = m.sk[BASIS];
  const k = o.shapeActive;
  if (k && m.sk[k]) for (let i = 0; i < m.v.length; i++) m.sk[k][i] = m.v[i] - b[i];
  m.v = b.slice(0, m.v.length);
  delete m.sk[BASIS];
  void vcount;
}

/** The key being edited, when one is swapped in. */
export const editingShape = (o: Obj3 | undefined) => !!o?.mesh?.sk?.[BASIS];
