// Vertex groups in the mesh data tab: named weights on a mesh's vertices that are not bones (cloth and soft bodies
// are pinned by one). They are set from the selection in edit mode, or painted in weight paint mode.
import { t } from "../i18n";
import { h, icon, iconButton } from "../ui";
import { groupKeys, vcount, VG } from "./mesh";
import type { Obj3 } from "./model";
import { P } from "./panels";
import { changed, commit, E, nextRev, snap } from "./state";

/** Weight paint mode, from the editor (set there). */
let paintMode: () => void = () => {};
export const setVgPaint = (f: () => void) => (paintMode = f);

let assignWeight = 1;

export function vgroupsSection(o: Obj3): HTMLElement {
  const m = o.mesh!;
  const keys = groupKeys(m);
  const n = vcount(m);
  const editing = E.mode === "edit" && E.active === o.id;
  const run = (f: () => void, label?: string) => {
    const b = snap();
    f();
    o.rev = nextRev();
    commit(b, label);
  };
  const active = keys.includes(E.bone ?? "") ? E.bone! : null;
  const add = () =>
    run(() => {
      let i = keys.length + 1;
      while (m.w?.[`${VG}${t("m3.vg.groupN", { n: i })}`]) i++;
      const k = `${VG}${t("m3.vg.groupN", { n: i })}`;
      (m.w ??= {})[k] = new Array(n).fill(0);
      // a new group in edit mode takes the selected vertices at once
      if (editing) for (const v of E.vsel) m.w[k][v] = assignWeight;
      E.bone = k;
    }, t("m3.vg.add"));
  const rename = (k: string, name: string) => {
    const nk = `${VG}${name.trim()}`;
    if (!name.trim() || nk === k || m.w?.[nk]) return;
    run(() => {
      m.w![nk] = m.w![k];
      delete m.w![k];
      if (o.cloth?.pinGroup === k) o.cloth.pinGroup = nk;
      E.bone = nk;
    });
  };
  const list = keys.map((k) =>
    h(
      "div",
      { class: `s3-skrow${active === k ? " on" : ""}` },
      h(
        "button",
        { class: "s3-skname", title: k.slice(VG.length), onclick: () => ((E.bone = k), changed("scene", "panels", "head")) },
        icon("grid3", 11),
        h("span", {}, k.slice(VG.length)),
      ),
      h("span", { class: "s3-stat" }, String(m.w![k].filter((x) => x > 0).length)),
      iconButton("x", t("m3.remove"), () =>
        run(() => {
          delete m.w![k];
          if (o.cloth?.pinGroup === k) delete o.cloth.pinGroup;
          if (!Object.keys(m.w!).length) delete m.w;
          if (E.bone === k) E.bone = null;
        }),
      "s3-ib"),
    ),
  );
  const editRows = editing && active
    ? [
        P.row(t("m3.weightValue"), P.num(assignWeight, (v) => (assignWeight = Math.max(0, Math.min(1, v))), { step: 0.005, dec: 2, min: 0, max: 1 })),
        h(
          "div",
          { class: "s3-presets" },
          h("button", { class: "btn btn-sm", onclick: () => run(() => E.vsel.forEach((v) => (m.w![active][v] = assignWeight)), t("m3.vg.assign")) }, t("m3.vg.assign")),
          h("button", { class: "btn btn-sm", onclick: () => run(() => E.vsel.forEach((v) => (m.w![active][v] = 0)), t("m3.vg.unassign")) }, t("m3.vg.unassign")),
          h("button", {
            class: "btn btn-sm",
            onclick: () => {
              const w = m.w![active];
              E.vsel = new Set([...E.vsel, ...w.map((x, i) => (x > 0 ? i : -1)).filter((i) => i >= 0)]);
              changed("scene", "panels", "head");
            },
          }, t("m3.vg.select")),
        ),
      ]
    : [];
  return P.section(
    t("m3.vg.sec"),
    keys.length ? h("div", { class: "s3-sklist" }, ...list) : null,
    active ? P.row(t("m3.name"), P.textIn(active.slice(VG.length), (v) => rename(active, v))) : null,
    ...editRows,
    h(
      "div",
      { class: "s3-presets" },
      h("button", { class: "btn btn-sm", onclick: add }, icon("plus", 12), t("m3.vg.add")),
      keys.length && E.mode !== "weight" ? h("button", { class: "btn btn-sm", onclick: () => paintMode() }, icon("droplet", 12), t("m3.vg.paint")) : null,
    ),
    h("div", { class: "s3-hint" }, t(keys.length ? (editing ? "m3.vg.hintEdit" : "m3.vg.hint") : "m3.vg.none")),
  );
}
