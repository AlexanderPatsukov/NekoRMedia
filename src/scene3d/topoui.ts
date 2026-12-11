// Remeshing and retopology in the mesh tab (and the sculpt menu): voxel and quad remesh of the mesh itself,
// dynamic topology's detail, and a retopology target that edited vertices settle onto.
import { t } from "../i18n";
import { h, toast } from "../ui";
import { bounds } from "./mesh";
import { finalMesh, meshObj, type Obj3 } from "./model";
import { remesh, snapOnto } from "./mods";
import { multiresSwapped } from "./multires";
import { P } from "./panels";
import { brush } from "./sculpt";
import { changed, commit, E, nextRev, snap } from "./state";
import { quadRemesh } from "./topo";

/** The remesh settings (kept while the app runs); a voxel of 0 is sized from the object (60 across it). */
export const topoSet = { voxel: 0, quads: 2000 };

const autoVoxel = (o: Obj3) => {
  const b = o.mesh ? bounds(o.mesh) : null;
  if (!b) return 0.05;
  return Math.max(0.002, Math.max(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]) / 60);
};

function replaceMesh(o: Obj3, label: string, make: () => Obj3["mesh"]) {
  if (!o.mesh?.f.length) return;
  if (multiresSwapped(o)) return toast(t("m3.mr.busy"), "error");
  const b = snap();
  const m = make();
  if (!m?.f.length) return toast(t("m3.rm.failed"), "error");
  o.mesh = m;
  o.smooth ??= 180;
  o.rev = nextRev();
  commit(b, label);
}

/** Rebuilds the mesh as an even grid of quads (voxels). */
export const voxelRemeshObj = (o: Obj3) => replaceMesh(o, t("m3.rm.voxelRun"), () => remesh(o.mesh!, topoSet.voxel || autoVoxel(o), 2));
/** Rebuilds the mesh as about `topoSet.quads` even quads. */
export const quadRemeshObj = (o: Obj3) => replaceMesh(o, t("m3.rm.quadRun"), () => quadRemesh(o.mesh!, topoSet.quads, 2));

/** Retopology: these vertices of `o` onto its target's surface. */
export function retopoSnap(o: Obj3, verts: number[]) {
  if (!o.retopo || !verts.length) return;
  snapOnto(E.s, o, o.retopo.target, verts, o.retopo.offset, (x) => finalMesh(x, false, false, null, E.s));
  o.rev = nextRev();
}

export function topoSections(o: Obj3): HTMLElement[] {
  const { row, num, check, choice, section } = P;
  const act = (label: string, f: () => void) => h("button", { class: "btn btn-sm", onclick: f }, label);
  const remeshSec = section(
    t("m3.rm.sec"),
    row(t("m3.mod.voxel"), num(topoSet.voxel || autoVoxel(o), (v) => (topoSet.voxel = Math.max(0.002, v)), { step: 0.002, dec: 3, min: 0.002, unit: " m" })),
    row(t("m3.rm.faces"), num(topoSet.quads, (v) => (topoSet.quads = Math.max(8, Math.min(200000, Math.round(v)))), { step: 5, dec: 0, min: 8, max: 200000 })),
    h("div", { class: "s3-presets" }, act(t("m3.rm.voxelRun"), () => voxelRemeshObj(o)), act(t("m3.rm.quadRun"), () => quadRemeshObj(o))),
    row("", check(brush.dyntopo, (v) => ((brush.dyntopo = v), changed("head")), t("m3.dyn.on"))),
    brush.dyntopo ? row(t("m3.dyn.detail"), num(brush.detail, (v) => ((brush.detail = Math.max(2, Math.min(100, v))), changed("head")), { step: 0.2, dec: 0, min: 2, max: 100, unit: " px" })) : null,
    h("div", { class: "s3-hint" }, t("m3.rm.hint")),
  );
  const others: [string, string][] = E.s.objs.filter((x) => x.kind === "mesh" && x.id !== o.id && x.mesh).map((x) => [x.id, x.name]);
  const rt = o.retopo;
  const retopoSec = section(
    t("m3.rt.sec"),
    row(t("m3.rt.target"), choice(rt?.target ?? "", [["", t("m3.none")], ...others], (v) => (o.retopo = v ? { offset: 0.002, ...o.retopo, target: v } : undefined))),
    rt ? row(t("m3.offset"), num(rt.offset, (v) => (rt.offset = v), { step: 0.0005, dec: 4, unit: " m" })) : null,
    h(
      "div",
      { class: "s3-presets" },
      rt
        ? act(t("m3.rt.snapAll"), () => {
            const b = snap();
            retopoSnap(o, Array.from({ length: (o.mesh?.v.length ?? 0) / 3 }, (_, i) => i));
            commit(b, t("m3.rt.snapAll"));
          })
        : null,
      act(t("m3.rt.newCage"), () => {
        // a coarse quad cage over this object, to refine in edit mode (its vertices settle onto this object)
        if (!o.mesh?.f.length) return;
        const b = snap();
        const cage = meshObj(`${o.name}.retopo`, quadRemesh(o.mesh, Math.max(24, Math.min(4000, Math.round(topoSet.quads / 4))), 3));
        cage.pos = [...o.pos];
        cage.rot = [...o.rot];
        cage.scl = [...o.scl];
        cage.parent = o.parent;
        cage.wire = true;
        cage.retopo = { target: o.id, offset: 0.002 };
        cage.mat = o.mat ? { ...o.mat, nodes: undefined, useNodes: false } : cage.mat;
        E.s.objs.push(cage);
        E.sel = [cage.id];
        E.active = cage.id;
        commit(b, t("m3.rt.newCage"));
      }),
    ),
    h("div", { class: "s3-hint" }, t(rt ? "m3.rt.hint" : "m3.rt.none")),
  );
  return [remeshSec, retopoSec];
}
