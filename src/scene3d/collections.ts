// Collections: named groups of objects (an object can be in several, a collection can sit in another). They show
// and hide together, generators can copy their objects, and an empty can show a live copy of one (an instance:
// edit the collection and every copy follows). Copies of one object share their geometry on the graphics card.
import { setCollectionMembers } from "./geonodes";
import { newId, type Collection, type Obj3, type Scene3 } from "./model";

/** The collections inside `id` (all levels down). */
export function collTree(s: Scene3, id: string): Set<string> {
  const out = new Set<string>([id]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const c of s.colls ?? []) if (c.parent && out.has(c.parent) && !out.has(c.id)) out.add(c.id), (grew = true);
  }
  return out;
}

/** The objects of a collection and of the collections inside it. */
export function collMembers(s: Scene3, id: string): Obj3[] {
  const tree = collTree(s, id);
  return s.objs.filter((o) => o.colls?.some((c) => tree.has(c)));
}

/** Whether an object is shown (in the viewport, or in the render) as far as its collections go. */
export function collShown(s: Scene3, o: Obj3, render: boolean): boolean {
  if (!o.colls?.length || !s.colls?.length) return true;
  for (const id of o.colls) {
    // a collection is hidden when it or any collection above it is
    for (let c = s.colls.find((x) => x.id === id); c; c = c.parent ? s.colls.find((x) => x.id === c!.parent) : undefined) if (!(render ? c.render : c.show)) return false;
  }
  return true;
}

/** A name not used by another collection yet. */
export function collName(s: Scene3, base: string): string {
  const used = new Set((s.colls ?? []).map((c) => c.name));
  if (!used.has(base)) return base;
  for (let i = 1; ; i++) {
    const n = `${base}.${String(i).padStart(3, "0")}`;
    if (!used.has(n)) return n;
  }
}

/** Makes a collection holding `objs`. */
export function newCollection(s: Scene3, name: string, objs: Obj3[] = [], parent: string | null = null): Collection {
  const c: Collection = { id: newId(), name: collName(s, name), parent, show: true, render: true };
  (s.colls ??= []).push(c);
  for (const o of objs) addTo(o, c.id);
  return c;
}

export function addTo(o: Obj3, id: string) {
  if (!(o.colls ??= []).includes(id)) o.colls.push(id);
}
export function removeFrom(o: Obj3, id: string) {
  o.colls = (o.colls ?? []).filter((c) => c !== id);
  if (!o.colls.length) delete o.colls;
}

/** Removes a collection (its objects stay; collections inside it move up to its parent). */
export function deleteCollection(s: Scene3, id: string) {
  const c = s.colls?.find((x) => x.id === id);
  if (!c) return;
  for (const o of s.objs) if (o.colls?.includes(id)) removeFrom(o, id);
  for (const x of s.colls!) if (x.parent === id) x.parent = c.parent ?? null;
  s.colls = s.colls!.filter((x) => x !== c);
  // instances of it have nothing to show any more
  for (const o of s.objs) if (o.instOf === id) delete o.instOf;
}

/** The meshes an instance of a collection shows (not other instances, so a collection cannot hold itself). */
export function instanceMembers(s: Scene3, id: string): Obj3[] {
  return collMembers(s, id).filter((o) => o.kind === "mesh" && !!o.mesh && !o.instOf);
}

// generators copy a collection's meshes
setCollectionMembers((s, id) => instanceMembers(s, id));
