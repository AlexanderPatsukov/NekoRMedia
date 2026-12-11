// The bake commands of the Texture menu: ambient occlusion, normals from a detailed model, a node material into
// pictures, and the PBR set out to a folder.
import * as THREE from "three";
import { t } from "../i18n";
import { dialog, h, toast, type MenuItem } from "../ui";
import { primeTexture } from "./build";
import { triangulate } from "./mesh";
import type { MatData, Obj3 } from "./model";
import { exportPbrDialog } from "./pbr";
import { changed, commit, E, selObjs, snap } from "./state";
import { bakeAO, bakeMaterial, bakeNormals, type BakeJob } from "./texbake";
import { addLayer, layersReady, primePic, rebuild, rebuildNormal } from "./texlayers";

/** A small window with a bar while a bake runs (Cancel stops it). */
function progress(title: string): { job: BakeJob; close: () => void } {
  const bar = h("div", { class: "s3-bakebar" });
  const job: BakeJob = { cancel: false, progress: (f) => (bar.style.width = `${Math.round(f * 100)}%`) };
  const d = dialog(title, h("div", { class: "s3-bakeprog" }, bar), [h("button", { class: "btn", onclick: () => ((job.cancel = true), d.close()) }, t("dlg.cancel"))]);
  return { job, close: () => d.close() };
}

const urlOf = (c: HTMLCanvasElement, linear: boolean) => {
  const u = c.toDataURL("image/png");
  primeTexture(u, c, linear);
  primePic(u, c);
  return u;
};

const sizes = (v: number) => h("select", { class: "sel" }, ...[512, 1024, 2048, 4096].map((s) => h("option", { value: s, selected: s === v }, `${s} × ${s}`))) as HTMLSelectElement;

/** The viewport's mesh of an object (as shown, with its modifiers). */
const shownMesh = (o: Obj3) => E.view?.build.items.get(o.id)?.mesh ?? null;

/** Ambient occlusion of the active mesh among everything shown: saved with the material, and as a multiply layer on its colour. */
function aoDialog(o: Obj3) {
  const size = sizes(1024);
  const rays = h("select", { class: "sel" }, ...[64, 128, 256, 512].map((n) => h("option", { value: n, selected: n === 256 }, String(n)))) as HTMLSelectElement;
  const layer = h("input", { type: "checkbox", class: "chk", checked: true }) as HTMLInputElement;
  const body = h(
    "div",
    { class: "s3-tiform" },
    h("label", { class: "field" }, h("span", { class: "flabel" }, t("m3.bk.size")), size),
    h("label", { class: "field" }, h("span", { class: "flabel" }, t("m3.bk.rays")), rays),
    h("label", { class: "s3-trklbl" }, layer, t("m3.bk.aoLayer")),
    h("p", { class: "s3-hint" }, t("m3.bk.aoNote")),
  );
  const d = dialog(t("m3.bk.ao"), body, [
    h("button", { class: "btn", onclick: () => d.close() }, t("dlg.cancel")),
    h("button", { class: "btn primary", onclick: () => (d.close(), void runAO(o, +size.value, +rays.value, layer.checked)) }, t("m3.bk.bake")),
  ]);
}

async function runAO(o: Obj3, size: number, rays: number, asLayer: boolean) {
  const v = E.view;
  const target = shownMesh(o);
  if (!v || !target || !o.mat) return;
  const blockers: THREE.Mesh[] = [];
  for (const it of v.build.items.values()) if (it.mesh && it.mesh.visible && it.kind === "mesh") blockers.push(it.mesh);
  const p = progress(t("m3.bk.ao"));
  try {
    const c = await bakeAO(v.renderer, target, blockers, size, rays, p.job);
    if (!c || p.job.cancel) return;
    const md = o.mat;
    const b = snap();
    md.aoPic = urlOf(c, false);
    if (asLayer && layersReady(md)) {
      const l = addLayer(md, "color");
      if (l) {
        l.name = t("m3.bk.aoName");
        l.src = md.aoPic;
        l.blend = "multiply";
        rebuild(md, "color");
      }
    }
    commit(b, t("m3.bk.ao"));
    changed("scene", "panels");
    toast(t("m3.bk.done"));
  } catch (e) {
    toast(String(e), "error");
  } finally {
    p.close();
  }
}

/** Normals of the other selected meshes (or of its own modifiers) onto the active mesh's UVs. */
export function normalDialog(o: Obj3) {
  const others = selObjs().filter((x) => x.id !== o.id && x.kind === "mesh");
  const size = sizes(2048);
  const reach = h("input", { class: "inp sm", type: "number", min: 0, step: 0.01, value: 0, title: t("m3.bk.reachTip") }) as HTMLInputElement;
  reach.addEventListener("keydown", (e) => e.stopPropagation());
  const own = !others.length;
  const body = h(
    "div",
    { class: "s3-tiform" },
    h("p", { class: "s3-hint" }, own ? t("m3.bk.nOwn") : t("m3.bk.nFrom", { names: others.map((x) => x.name).join(", ") })),
    h("label", { class: "field" }, h("span", { class: "flabel" }, t("m3.bk.size")), size),
    h("label", { class: "field", title: t("m3.bk.reachTip") }, h("span", { class: "flabel" }, t("m3.bk.reach")), reach),
  );
  const d = dialog(t("m3.bk.normals"), body, [
    h("button", { class: "btn", onclick: () => d.close() }, t("dlg.cancel")),
    h("button", { class: "btn primary", onclick: () => (d.close(), void runNormals(o, others, +size.value, Math.max(0, +reach.value || 0))) }, t("m3.bk.bake")),
  ]);
}

async function runNormals(o: Obj3, others: Obj3[], size: number, reach: number) {
  const v = E.view;
  if (!v || !o.mesh || !o.mat) return;
  if (!o.mesh.uv) return toast(t("m3.uv.none"), "error");
  let low: THREE.Mesh;
  let high: THREE.Mesh[] = [];
  const shown = shownMesh(o);
  if (!shown) return;
  if (others.length) {
    low = shown;
    high = others.map(shownMesh).filter((m): m is THREE.Mesh => !!m);
  } else {
    // its own modifiers (a subdivided, displaced, sculpted-on-top version) onto its plain mesh
    if (!o.mods?.some((m) => m.on !== false)) return toast(t("m3.bk.nNeedHigh"), "error");
    const tr = triangulate(o.mesh, o.smooth ?? 0);
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(tr.pos, 3));
    g.setAttribute("normal", new THREE.BufferAttribute(tr.nrm, 3));
    g.setAttribute("uv", new THREE.BufferAttribute(tr.uv, 2));
    low = new THREE.Mesh(g);
    shown.updateMatrixWorld();
    low.matrixAutoUpdate = false;
    low.matrix.copy(shown.matrixWorld);
    low.matrixWorld.copy(shown.matrixWorld);
    high = [shown];
  }
  if (!high.length) return;
  const p = progress(t("m3.bk.normals"));
  try {
    const c = await bakeNormals(low, high, size, p.job, reach);
    if (!c || p.job.cancel) return;
    const md = o.mat;
    const b = snap();
    const url = urlOf(c, true);
    if (md.heightMap) {
      md.normalBase = url;
      rebuildNormal(md);
    } else md.normalMap = url;
    commit(b, t("m3.bk.normals"));
    changed("scene", "panels");
    toast(others.length ? t("m3.bk.nDoneOther") : t("m3.bk.nDoneOwn"));
  } catch (e) {
    toast(String(e), "error");
  } finally {
    if (!others.length) low.geometry.dispose();
    p.close();
  }
}

/** The node material into pictures (it stops using the nodes; they stay to switch back on). */
function bakeNodesCmd(o: Obj3) {
  const v = E.view;
  const it = v?.build.items.get(o.id);
  if (!v || !it?.mesh || !it.real || !o.mat?.useNodes) return;
  const size = o.mat.nodes ? 2048 : 1024;
  const res = bakeMaterial(v.renderer, it.mesh, it.real, size);
  if (!res) return toast(t("m3.bk.nodesFail"), "error");
  const b = snap();
  const md = o.mat;
  const keep: Partial<MatData> = {};
  for (const [k, val] of Object.entries(res)) if (val !== undefined) (keep as Record<string, unknown>)[k] = val;
  Object.assign(md, keep);
  if (!res.normalMap) delete md.normalMap;
  commit(b, t("m3.bk.nodes"));
  changed("scene", "panels");
  toast(t("m3.bk.done"));
}

/** The bake part of the Texture menu. */
export function bakeMenu(o: Obj3): MenuItem[] {
  return [
    { sep: true },
    { label: t("m3.bk.ao"), disabled: !o.mesh?.uv, run: () => aoDialog(o) },
    { label: t("m3.bk.normals"), disabled: !o.mesh?.uv, run: () => normalDialog(o) },
    { label: t("m3.bk.nodes"), disabled: !o.mat?.useNodes, run: () => bakeNodesCmd(o) },
    { sep: true },
    { label: t("m3.pbr.export"), run: () => void exportPbrDialog(o) },
  ];
}
