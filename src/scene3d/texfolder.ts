// "Textures from folder": the pictures beside an imported model as thumbnails, put on the meshes picked in a list
// with a click. For models whose file says nothing about its pictures (a Mixamo FBX, an OBJ without its .mtl), and
// matching by names (body_BaseColor.png → the mesh "body") where the names do say.
import { open } from "@tauri-apps/plugin-dialog";
import { t } from "../i18n";
import { dialog, h, toast } from "../ui";
import { srcUrl } from "./build";
import type { MatData, Obj3 } from "./model";
import { changed, commit, E, offChange, onChange, selObjs, snap } from "./state";
import { baseName, dirName, fillMaterial, matchSet, pictureForSlot, pictureSets, picturesIn, picturesNear, pictureUrl, WEB_IMG } from "./texfind";

type Ch = "color" | "normal" | "rough" | "metal" | "emit";
const CHS: [Ch, Parameters<typeof t>[0]][] = [
  ["color", "m3.colorMap"],
  ["normal", "m3.normalMap"],
  ["rough", "m3.roughMap"],
  ["metal", "m3.metalMap"],
  ["emit", "m3.tf.emit"],
];

/** Puts a picture (already made loadable: a path or a data URL) into a material's slot. */
function putPicture(md: MatData, ch: Ch, v: string | undefined) {
  if (ch === "color") {
    if (v && !md.map) md.color = "#ffffff";
    md.map = v;
  } else if (ch === "normal") md.normalMap = v;
  else if (ch === "rough") {
    md.roughMap = v;
    if (v) md.rough = 1;
  } else if (ch === "metal") {
    md.metalMap = v;
    if (v) md.metal = 1;
  } else {
    md.emitPic = v;
    if (v && md.emit <= 0) md.emit = 1;
    if (v && md.emissive === "#000000") md.emissive = "#ffffff";
  }
}
const slotOf = (md: MatData, ch: Ch) => (ch === "color" ? md.map : ch === "normal" ? md.normalMap : ch === "rough" ? md.roughMap : ch === "metal" ? md.metalMap : md.emitPic);

/** The meshes the dialog works on: every mesh of the model the selection came from, or the selected meshes. */
function meshesFor(objs: Obj3[]): Obj3[] {
  const files = new Set(objs.map((o) => o.srcFile).filter((f): f is string => !!f));
  const all = E.s.objs.filter((o) => o.kind === "mesh" && o.mat && (files.has(o.srcFile ?? "") || objs.includes(o)));
  return all.length ? all : E.s.objs.filter((o) => o.kind === "mesh" && o.mat);
}

/** Opens the dialog for the selected objects (or every mesh of the scene). */
export async function openFolderTextures(objs: Obj3[] = selObjs()) {
  const meshes = meshesFor(objs);
  if (!meshes.length) return toast(t("m3.tf.noMeshes"), "error");
  const file = objs.find((o) => o.srcFile)?.srcFile ?? meshes.find((o) => o.srcFile)?.srcFile;
  let folder = file ? dirName(file) : "";
  let pics = file ? await picturesNear(file) : [];
  if (!pics.length) {
    const d = await open({ directory: true, multiple: false, defaultPath: folder || undefined });
    if (typeof d !== "string") return;
    folder = d;
    pics = await picturesIn(d);
  }
  let picked = new Set(objs.filter((o) => meshes.includes(o)).map((o) => o.id));
  let last: string | null = null;
  let ch: Ch = "color";
  // the panel floats over the viewport: a mesh clicked there is picked here (and the other way round)
  let mine = false;
  const fromView = () => {
    if (mine) return void (mine = false);
    const ids = new Set(meshes.map((o) => o.id));
    const sel = E.sel.filter((id) => ids.has(id));
    if (!sel.length) return;
    picked = new Set(sel);
    last = sel[sel.length - 1];
    drawList();
    list.querySelector(".s3-tf-row.on")?.scrollIntoView({ block: "nearest" });
  };

  const list = h("div", { class: "s3-tf-list" });
  const grid = h("div", { class: "s3-tf-grid" });
  const where = h("div", { class: "s3-hint s3-tf-where" });
  const showSel = () => {
    mine = true;
    E.sel = [...picked];
    E.active = last && picked.has(last) ? last : (E.sel[E.sel.length - 1] ?? null);
    changed("sel", "outliner", "panels", "scene");
  };
  const thumbOf = (v: string | undefined) => (v ? h("img", { class: "s3-tf-cur", src: srcUrl(v), alt: "" }) : h("span", { class: "s3-tf-cur s3-tf-empty" }));
  const drawList = () => {
    list.replaceChildren(
      ...meshes.map((o, i) =>
        h(
          "div",
          {
            class: `s3-tf-row${picked.has(o.id) ? " on" : ""}`,
            title: o.name,
            onclick: (e: MouseEvent) => {
              if (e.shiftKey && last) {
                const a = meshes.findIndex((m) => m.id === last);
                const [lo, hi] = a < i ? [a, i] : [i, a];
                for (let k = lo; k <= hi; k++) picked.add(meshes[k].id);
              } else if (e.ctrlKey || e.metaKey) {
                if (picked.has(o.id)) picked.delete(o.id);
                else picked.add(o.id);
              } else picked = new Set([o.id]);
              last = o.id;
              drawList();
              showSel();
            },
          },
          thumbOf(slotOf(o.mat!, ch)),
          h("span", { class: "s3-tf-name" }, o.name),
        ),
      ),
    );
  };
  const put = async (path: string) => {
    const targets = meshes.filter((o) => picked.has(o.id));
    if (!targets.length) return toast(t("m3.tf.pickFirst"));
    const v = await pictureForSlot(path);
    if (!v) return toast(t("m3.tf.cantRead", { file: baseName(path) }), "error");
    const b = snap();
    for (const o of targets) putPicture(o.mat!, ch, v);
    commit(b, t("m3.tf.title"));
    drawList();
  };
  const drawGrid = () => {
    where.textContent = folder;
    if (!pics.length) {
      grid.replaceChildren(h("div", { class: "s3-hint" }, t("m3.tf.none")));
      return;
    }
    grid.replaceChildren(
      ...pics.map((p) => {
        const img = h("img", { alt: "", loading: "lazy" }) as HTMLImageElement;
        const ext = (p.split(".").pop() ?? "").toLowerCase();
        if (WEB_IMG.includes(ext)) img.src = srcUrl(p);
        // TGA, TIFF, PSD…: a PNG made from it
        else void pictureUrl(p).then((u) => u && (img.src = u));
        return h("button", { class: "s3-tf-pic", title: p, onclick: () => void put(p) }, img, h("span", {}, baseName(p)));
      }),
    );
  };
  const chSel = h(
    "div",
    { class: "s3-tf-chs" },
    ...CHS.map(([c, key]) =>
      h("button", {
        class: `btn btn-sm${c === ch ? " btn-primary" : ""}`,
        onclick: (e: MouseEvent) => {
          ch = c;
          for (const b of chSel.children) b.classList.remove("btn-primary");
          (e.currentTarget as HTMLElement).classList.add("btn-primary");
          drawList();
        },
      }, t(key)),
    ),
  );
  const other = async () => {
    const d = await open({ directory: true, multiple: false, defaultPath: folder || undefined });
    if (typeof d !== "string") return;
    folder = d;
    pics = await picturesIn(d);
    drawGrid();
  };
  const byNames = async () => {
    const sets = pictureSets(pics);
    const b = snap();
    let n = 0;
    for (const o of meshes) {
      const set = matchSet(sets, [o.name]);
      if (set && (await fillMaterial(o.mat!, set))) n++;
    }
    if (n) commit(b, t("m3.tf.auto"));
    toast(n ? t("m3.tf.autoDone", { n }) : t("m3.tf.autoNone"));
    drawList();
  };
  const clear = () => {
    const targets = meshes.filter((o) => picked.has(o.id) && slotOf(o.mat!, ch));
    if (!targets.length) return;
    const b = snap();
    for (const o of targets) putPicture(o.mat!, ch, undefined);
    commit(b, t("m3.tf.clear"));
    drawList();
  };
  drawList();
  drawGrid();
  const body = h(
    "div",
    { class: "s3-tf" },
    h("div", { class: "s3-hint" }, t("m3.tf.hint")),
    h("div", { class: "s3-tf-bar" }, h("span", { class: "flabel" }, t("m3.tf.as")), chSel),
    h("div", { class: "s3-tf-main" }, list, h("div", { class: "s3-tf-right" }, where, grid)),
  );
  onChange("sel", fromView);
  const d = dialog(t("m3.tf.title"), body, [
    h("button", { class: "btn", onclick: () => void other() }, t("m3.tf.other")),
    h("button", { class: "btn", onclick: () => void byNames() }, t("m3.tf.auto")),
    h("button", { class: "btn", onclick: clear }, t("m3.tf.clear")),
    h("button", { class: "btn btn-primary", onclick: () => d.close() }, t("m3.close")),
  ], () => offChange("sel", fromView), { float: true, remember: "tex-folder", cls: "s3-tf-dlg" });
  if (picked.size) showSel();
}
