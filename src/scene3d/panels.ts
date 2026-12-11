// The 3D tab's right side: the outliner (the scene's objects as a tree: select, rename, hide, parent by dragging)
// and the properties (object, modifiers, material, mesh / light / camera / armature data, world, render), each value
// draggable, typeable and, where it can be animated, with a key button beside it.
import { open } from "@tauri-apps/plugin-dialog";
import { t, type I18nKey } from "../i18n";
import { paintPictures } from "../paint/editor";
import { fontFamilies, fontStyles } from "../fonts";
import { h, icon, iconButton, scrub, showMenu, toast, type IconName, type MenuItem } from "../ui";
import { removeKey, trackOf } from "./anim";
import { vcount } from "./mesh";
import { byId, childrenOf, newId, defaultBody, defaultField, defaultParticles, defaultPhysics, isUnder, type FieldType, type Modifier, type Obj3, type ParticleSet, type PoseBone, type TextData, type AimAxis, type Con, type BoneCon } from "./model";
import { childOfInverse } from "./cons";
import { defaultCloth } from "./cloth";
import { addShape, beginShapeEdit, editingShape, endShapeEdit, removeShape } from "./shapes";
import { bakedFrames } from "./sim";
import { aheadOn, setAheadOn } from "./ahead";
import { ensureDenoiseWeights } from "./denoiseui";
import { latticeMesh } from "./mods";
import { isGen, type GenMod } from "./geonodes";
import { animTab } from "./animui";
import { vgroupsSection } from "./vgui";
import { extraModRows, metaTab } from "./modui";
import { lightLinkSection, linesSection, nprMatSection, worldGroupRow } from "./nprui";
import { layersSection, passMatSection, passRenderRows } from "./passui";
import { topoSections } from "./topoui";
import { poseLibSection } from "./poselib";
import { fractureSection, hairDynSection, jointSection, ragdollSection } from "./physui";
import { defaultOcean } from "./ocean";
import { groupKeys, VG } from "./mesh";
import { fluidSection } from "./fluidui";
import { gpTab } from "./gpui";
import { openFolderTextures } from "./texfolder";
import { defaultFx } from "./fastfx";
import { collectionsPanel } from "./assets";
import { lodLevel } from "./build";
import { graphFromMat } from "./nodes";
import type { V3 } from "./mesh";
import { autoWeights, restPose, sortedBones } from "./rig";
import { activeObj, autoKeyAfter, changed, commit, E, hasKeyAt, hasTrack, insertKeys, nextRev, snap } from "./state";
import { rebuildText } from "./text3d";
import { cubeProject, cylinderProject, smartProject, sphereProject, unwrap } from "./uv";
import { S } from "../store";
import { decodeSound, keyMouth, mouthFrames, visemeKeys } from "./lipsync";
import { applyFrame, lightObj, lookAt, meshObj } from "./model";
import { plane } from "./mesh";
import { envFromFrame, fitSceneToPlate, keyFromEnv, plateFrame, plateMedia, plateOf, selectedClip } from "./plate";
import { renderOverClip } from "./output";
import { objWorld } from "./cons";

// ------------------------------------------------------------ outliner

const KIND_ICON: Record<Obj3["kind"], IconName> = { mesh: "box", light: "bulb", camera: "camera", empty: "axis3d", armature: "bone" };
const objIcon = (o: Obj3): IconName => (o.lattice ? "warp" : o.path ? "spline" : KIND_ICON[o.kind]);

export function selectObj(id: string | null, add: boolean) {
  if (!id) {
    if (!add) E.sel = [];
  } else if (add) {
    if (E.sel.includes(id) && E.active === id) E.sel = E.sel.filter((x) => x !== id);
    else E.sel = [...E.sel.filter((x) => x !== id), id];
  } else E.sel = [id];
  E.active = id && E.sel.includes(id) ? id : E.sel[E.sel.length - 1] ?? null;
  changed("sel", "outliner", "panels", "timeline", "head");
}

export function buildOutliner(): HTMLElement {
  const list = h("div", { class: "s3-tree", role: "tree" });
  const collapsed = new Set<string>();
  let dragId: string | null = null;
  const row = (o: Obj3, depth: number): HTMLElement[] => {
    const kids = childrenOf(E.s, o.id);
    const on = E.sel.includes(o.id);
    const caret = kids.length
      ? h("button", { class: "s3-caret", onclick: (e: MouseEvent) => (e.stopPropagation(), collapsed.has(o.id) ? collapsed.delete(o.id) : collapsed.add(o.id), render()) }, icon(collapsed.has(o.id) ? "chevronRight" : "chevronDown", 12))
      : h("span", { class: "s3-caret" });
    const name = h("span", { class: "s3-tname" }, o.name);
    const eye = iconButton(o.visible ? "eye" : "eyeOff", t("m3.visible"), (e) => {
      e.stopPropagation();
      const b = snap();
      o.visible = !o.visible;
      commit(b, t("m3.visible"));
    }, "s3-tbtn");
    const cam = iconButton(o.render ? "camera" : "off", t("m3.inRender"), (e) => {
      e.stopPropagation();
      const b = snap();
      o.render = !o.render;
      commit(b, t("m3.inRender"));
    }, "s3-tbtn");
    const el = h(
      "div",
      {
        class: `s3-trow${on ? " on" : ""}${E.active === o.id ? " act" : ""}${o.visible ? "" : " off"}`,
        role: "treeitem",
        draggable: true,
        style: `padding-left:${6 + depth * 14}px`,
        onclick: (e: MouseEvent) => selectObj(o.id, e.shiftKey || e.ctrlKey),
        ondblclick: () => rename(o, name),
      },
      caret,
      icon(objIcon(o), 13),
      name,
      o.kind === "camera" && E.s.cam === o.id ? h("span", { class: "s3-tag" }, t("m3.activeCam")) : null,
      h("span", { class: "s3-tsp" }),
      eye,
      cam,
    );
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      if (!E.sel.includes(o.id)) selectObj(o.id, false);
      document.dispatchEvent(new CustomEvent("nv:3dMenu", { detail: { x: e.clientX, y: e.clientY } }));
    });
    el.addEventListener("dragstart", (e) => {
      dragId = o.id;
      e.dataTransfer?.setData("text/plain", o.id);
    });
    el.addEventListener("dragover", (e) => {
      if (dragId && dragId !== o.id && !isUnder(E.s, o.id, dragId)) {
        e.preventDefault();
        el.classList.add("drop");
      }
    });
    el.addEventListener("dragleave", () => el.classList.remove("drop"));
    el.addEventListener("drop", (e) => {
      e.preventDefault();
      e.stopPropagation();
      el.classList.remove("drop");
      if (dragId) parentTo(dragId, o.id);
      dragId = null;
    });
    const out: HTMLElement[] = [el];
    if (!collapsed.has(o.id)) for (const k of kids) out.push(...row(k, depth + 1));
    return out;
  };
  const render = () => {
    const roots = E.s.objs.filter((o) => !o.parent || !byId(E.s, o.parent));
    list.replaceChildren(...roots.flatMap((o) => row(o, 0)));
    if (!E.s.objs.length) list.append(h("div", { class: "s3-hint" }, t("m3.emptyScene")));
  };
  // dropping on the empty part of the list: no parent
  list.addEventListener("dragover", (e) => dragId && e.preventDefault());
  list.addEventListener("drop", (e) => {
    e.preventDefault();
    if (dragId) parentTo(dragId, null);
    dragId = null;
  });
  list.addEventListener("click", (e) => {
    if (e.target === list) selectObj(null, false);
  });
  render();
  return Object.assign(list, { render });
}

function rename(o: Obj3, el: HTMLElement) {
  const inp = h("input", { class: "inp s3-rename", value: o.name, spellcheck: false }) as HTMLInputElement;
  el.replaceChildren(inp);
  inp.focus();
  inp.select();
  let done = false;
  const fin = (ok: boolean) => {
    if (done) return;
    done = true;
    const v = inp.value.trim();
    if (ok && v && v !== o.name) {
      const b = snap();
      o.name = v;
      commit(b, t("m3.rename"));
    } else changed("outliner");
  };
  inp.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") fin(true);
    if (e.key === "Escape") fin(false);
  });
  inp.addEventListener("blur", () => fin(true));
}

/** Sets an object's parent and keeps it where it is in the world (the editor provides the world maths). */
export let parentTo: (id: string, parent: string | null) => void = () => {};
export const setParentFn = (f: typeof parentTo) => (parentTo = f);

// ------------------------------------------------------------ properties

type Tab = "object" | "mods" | "cons" | "mat" | "data" | "parts" | "phys" | "anim" | "world" | "render";
let tab: Tab = "object";

function keyBtn(o: Obj3, prop: string): HTMLElement {
  const at = hasKeyAt(o, prop, E.s.frame);
  const has = hasTrack(o, prop);
  return h(
    "button",
    {
      class: `s3-key${at ? " at" : has ? " has" : ""}`,
      title: at ? t("m3.removeKey") : t("m3.insertKey"),
      "aria-label": at ? t("m3.removeKey") : t("m3.insertKey"),
      onclick: () => {
        if (at) {
          const b = snap();
          const tr = trackOf(E.s.tracks, o.id, prop)!;
          removeKey(tr, E.s.frame);
          if (!tr.keys.length) E.s.tracks = E.s.tracks.filter((x) => x !== tr);
          commit(b, t("m3.removeKey"));
        } else insertKeys([prop], [o]);
      },
    },
    icon("diamond", 11),
  );
}

interface NumOpts {
  step?: number;
  dec?: number;
  min?: number;
  max?: number;
  unit?: string;
}

/** A draggable number. `apply` writes it; the scene redraws while dragging and one undo step is recorded. */
function num(value: number, apply: (v: number) => void, o: NumOpts = {}, after?: () => void, cls = ""): HTMLElement {
  let before: ReturnType<typeof snap> | null = null;
  const el = scrub({
    value,
    step: o.step ?? 0.01,
    decimals: o.dec ?? 2,
    min: o.min,
    max: o.max,
    unit: o.unit,
    onStart: () => (before = snap()),
    onInput: (v) => {
      apply(v);
      changed("scene");
    },
    onEnd: () => {
      after?.();
      if (before) commit(before);
      before = null;
    },
  });
  if (cls) el.classList.add(cls);
  return el;
}

const row = (label: string, ...ctl: (HTMLElement | null)[]) => h("div", { class: "s3-prow" }, h("span", { class: "s3-plabel" }, label), h("div", { class: "s3-pctl" }, ...ctl));

function section(title: string, ...rows: (HTMLElement | null)[]) {
  return h("div", { class: "s3-sec" }, h("div", { class: "s3-sech" }, title), ...rows);
}

function vec(o: Obj3, prop: "pos" | "rot" | "scl", label: string, opts: NumOpts) {
  const v = o[prop];
  return row(
    label,
    ...[0, 1, 2].map((i) =>
      num(v[i], (x) => (o[prop][i] = x), opts, () => autoKeyAfter([prop], [o]), `ax${i}`),
    ),
    keyBtn(o, prop),
  );
}

function color(value: string, apply: (v: string) => void): HTMLElement {
  const inp = h("input", { type: "color", class: "s3-color", value }) as HTMLInputElement;
  let before: ReturnType<typeof snap> | null = null;
  inp.addEventListener("input", () => {
    before ??= snap();
    apply(inp.value);
    changed("scene");
  });
  inp.addEventListener("change", () => {
    if (before) commit(before);
    before = null;
  });
  return inp;
}

function check(value: boolean, apply: (v: boolean) => void, label: string): HTMLElement {
  const c = h("input", { type: "checkbox", class: "chk", checked: value }) as HTMLInputElement;
  c.addEventListener("change", () => {
    const b = snap();
    apply(c.checked);
    commit(b);
  });
  return h("label", { class: "s3-chk" }, c, h("span", {}, label));
}

function choice<V extends string | number>(value: V, opts: [V, string][], apply: (v: V) => void): HTMLElement {
  const s = h("select", { class: "sel s3-sel" }, ...opts.map(([v, l]) => h("option", { value: String(v) }, l))) as HTMLSelectElement;
  s.value = String(value);
  s.addEventListener("change", () => {
    const b = snap();
    const raw = s.value;
    apply((typeof value === "number" ? Number(raw) : raw) as V);
    commit(b);
  });
  return s;
}

/** A picture slot of a material: a file, an open Paint picture, or none. */
export function texSlot(label: string, value: string | undefined, apply: (v: string | undefined) => void): HTMLElement {
  const pick = async () => {
    const p = await open({ multiple: false, filters: [{ name: t("m3.images"), extensions: ["png", "jpg", "jpeg", "webp", "bmp"] }] });
    if (typeof p !== "string") return;
    const b = snap();
    apply(p);
    commit(b);
  };
  const fromPaint = (e: MouseEvent) => {
    const pics = paintPictures();
    const items: MenuItem[] = pics.length
      ? pics.map((p) => ({
          label: p.name,
          run: () => {
            const b = snap();
            apply(p.flat().toDataURL("image/png"));
            commit(b);
          },
        }))
      : [{ label: t("m3.noPaintPics"), disabled: true }];
    showMenu(e.clientX, e.clientY, items);
  };
  const name = value ? (value.startsWith("data:") ? t("m3.picture") : value.split(/[\\/]/).pop()!) : t("m3.none");
  return row(
    label,
    h("span", { class: "s3-texname", title: name }, name),
    iconButton("open", t("m3.chooseFile"), () => void pick(), "s3-ib"),
    iconButton("paint", t("m3.fromPaint"), fromPaint, "s3-ib"),
    value
      ? iconButton("x", t("m3.clear"), () => {
          const b = snap();
          apply(undefined);
          commit(b);
        }, "s3-ib")
      : null,
  );
}

function objectTab(o: Obj3): HTMLElement[] {
  const nameIn = h("input", { class: "inp s3-name", value: o.name, spellcheck: false }) as HTMLInputElement;
  nameIn.addEventListener("change", () => {
    const b = snap();
    o.name = nameIn.value.trim() || o.name;
    commit(b, t("m3.rename"));
  });
  nameIn.addEventListener("keydown", (e) => e.stopPropagation());
  const parents: [string, string][] = [["", t("m3.none")], ...E.s.objs.filter((x) => x.id !== o.id && !isUnder(E.s, x.id, o.id)).map((x) => [x.id, x.name] as [string, string])];
  const out: HTMLElement[] = [
    section(
      t("m3.tab.object"),
      row(t("m3.name"), nameIn),
      vec(o, "pos", t("m3.location"), { step: 0.01, dec: 3, unit: " m" }),
      vec(o, "rot", t("m3.rotation"), { step: 0.5, dec: 1, unit: "°" }),
      vec(o, "scl", t("m3.scale"), { step: 0.005, dec: 3 }),
      row(t("m3.parent"), choice(o.parent ?? "", parents, (v) => parentTo(o.id, v || null))),
      row("", check(o.visible, (v) => (o.visible = v), t("m3.visible")), keyBtn(o, "vis")),
      row("", check(o.render, (v) => (o.render = v), t("m3.inRender"))),
    ),
  ];
  if (o.kind === "mesh") {
    const n = o.mesh!;
    out.push(
      section(
        t("m3.shading"),
        row(t("m3.smoothAngle"), num(o.smooth ?? 0, (v) => ((o.smooth = v), (o.rev = nextRev())), { step: 1, dec: 0, min: 0, max: 180, unit: "°" })),
        row("", check(!!o.catcher, (v) => (o.catcher = v || undefined), t("m3.pl.catcher"))),
        o.catcher ? h("div", { class: "s3-hint" }, t("m3.pl.catcherNote")) : null,
        h("div", { class: "s3-stat" }, t("m3.meshStat", { v: n.v.length / 3, f: n.f.length })),
      ),
    );
    out.push(lodSection(o));
    out.push(proxySection(o));
  }
  if (o.mat) out.splice(1, 0, matQuick(o));
  out.push(section(t("m3.co.sec"), ...collectionsPanel(o, row)));
  return out;
}

/** The material at a glance on the object's tab: its colour picture, the way to all its settings and to the
 *  pictures beside the model. */
function matQuick(o: Obj3): HTMLElement {
  const m = o.mat!;
  return section(
    t("m3.tab.material"),
    texSlot(t("m3.colorMap"), m.map, (v) => {
      if (v && !m.map) m.color = "#ffffff";
      m.map = v;
    }),
    h(
      "div",
      { class: "s3-presets" },
      h("button", { class: "btn btn-sm", onclick: () => (showPropsTab("mat"), changed("panels")) }, icon("gem", 13), t("m3.mat.open")),
      h("button", { class: "btn btn-sm", title: t("m3.tf.tip"), onclick: () => void openFolderTextures() }, icon("open", 13), t("m3.tf.open")),
    ),
  );
}

/** A heavy mesh shown lighter in the viewport: its box, or a share of its triangles (the render draws all of it). */
function proxySection(o: Obj3): HTMLElement {
  const px = o.proxy;
  const tris = o.mesh ? o.mesh.f.reduce((a, f) => a + Math.max(0, f.length - 2), 0) : 0;
  return section(
    t("m3.px.sec"),
    row(
      t("m3.px.show"),
      choice(px?.kind ?? "", [["", t("m3.px.full")], ["lite", t("m3.px.lite")], ["box", t("m3.px.box")]] as [string, string][], (v) => {
        if (!v) delete o.proxy;
        else o.proxy = { kind: v as "box" | "lite", ratio: px?.ratio ?? 0.1 };
      }),
    ),
    px?.kind === "lite" ? row(t("m3.px.ratio"), num(px.ratio, (v) => (px.ratio = Math.max(0.001, Math.min(1, v))), { step: 0.002, dec: 3, min: 0.001, max: 1 })) : null,
    h("div", { class: "s3-hint" }, t("m3.px.hint", { n: tris.toLocaleString() })),
  );
}

/** Levels of detail: from each distance (to the scene's camera) on, the mesh keeps only part of its triangles. */
function lodSection(o: Obj3): HTMLElement {
  const bump = () => (o.rev = nextRev());
  const levels = o.lod ?? [];
  const cur = lodLevel(E.s, o);
  return section(
    t("m3.lod.sec"),
    ...levels.map((l, i) =>
      row(
        `${t("m3.lod.level")} ${i + 1}${i === cur ? " ●" : ""}`,
        num(l.dist, (v) => ((l.dist = Math.max(0, v)), bump()), { step: 0.05, dec: 1, min: 0, unit: " m" }),
        num(l.ratio, (v) => ((l.ratio = Math.max(0.01, Math.min(1, v))), bump()), { step: 0.005, dec: 2, min: 0.01, max: 1 }),
        iconButton("x", t("m3.remove"), () => {
          const b = snap();
          levels.splice(i, 1);
          if (!levels.length) delete o.lod;
          bump();
          commit(b);
        }, "s3-ib"),
      ),
    ),
    h("div", { class: "s3-presets" }, h("button", {
      class: "btn btn-sm",
      onclick: () => {
        const b = snap();
        const last = levels[levels.length - 1];
        (o.lod ??= []).push({ dist: last ? last.dist * 2 : 10, ratio: last ? Math.max(0.05, last.ratio / 2) : 0.5 });
        bump();
        commit(b, t("m3.lod.add"));
      },
    }, icon("plus", 13), t("m3.lod.add"))),
    h("div", { class: "s3-hint" }, t(levels.length ? "m3.lod.hint" : "m3.lod.none")),
  );
}

const MOD_NAMES: Record<Modifier["type"], I18nKey> = {
  subsurf: "m3.mod.subsurf",
  mirror: "m3.mod.mirror",
  array: "m3.mod.array",
  solidify: "m3.mod.solidify",
  boolean: "m3.mod.boolean",
  remesh: "m3.mod.remesh",
  decimate: "m3.mod.decimate",
  shrinkwrap: "m3.mod.shrinkwrap",
  displace: "m3.mod.displace",
  lattice: "m3.mod.lattice",
  curve: "m3.mod.curve",
  scatter: "m3.gn.scatter",
  onVerts: "m3.gn.onVerts",
  pathArray: "m3.gn.pathArray",
  ocean: "m3.mod.ocean",
  multires: "m3.mod.multires",
  bevel: "m3.mod.bevel",
  screw: "m3.mod.screw",
  skin: "m3.mod.skin",
  wireframe: "m3.mod.wireframe",
  weld: "m3.mod.weld",
  smooth: "m3.mod.smooth",
  hook: "m3.mod.hook",
  wave: "m3.mod.wave",
  cast: "m3.mod.cast",
};
/** the add menu: making new geometry, then bending what is there */
const MOD_GROUPS: Modifier["type"][][] = [
  ["subsurf", "multires", "mirror", "array", "solidify", "bevel", "boolean", "remesh", "decimate", "weld", "screw", "skin", "wireframe"],
  ["shrinkwrap", "displace", "lattice", "curve", "hook", "smooth", "cast", "wave", "ocean"],
  ["scatter", "onVerts", "pathArray"],
];

export function newModifier(type: Modifier["type"]): Modifier {
  switch (type) {
    case "subsurf":
      return { type, levels: 2, render: 2, on: true };
    case "mirror":
      return { type, axis: 0, on: true };
    case "array":
      return { type, count: 3, offset: [2.2, 0, 0], on: true };
    case "solidify":
      return { type, thick: 0.1, on: true };
    case "boolean":
      return { type, op: "diff", target: null, on: true };
    case "remesh":
      return { type, size: 0.1, smooth: 2, on: true };
    case "decimate":
      return { type, ratio: 0.5, on: true };
    case "shrinkwrap":
      return { type, target: null, mode: "nearest", offset: 0, on: true };
    case "displace":
      return { type, tex: "noise", strength: 0.3, mid: 0.5, scale: 1, detail: 3, seed: 1, dir: "normal", on: true };
    case "lattice":
      return { type, target: null, strength: 1, on: true };
    case "curve":
      return { type, target: null, axis: 0, offset: 0, on: true };
    case "scatter":
      return { type, target: null, count: 200, seed: 1, spacing: 0, slope: 180, scale: [0.8, 1.2], spin: 180, tilt: 0, align: true, keep: true, on: true };
    case "onVerts":
      return { type, target: null, seed: 1, scale: [1, 1], spin: 0, align: true, keep: true, on: true };
    case "pathArray":
      return { type, target: null, count: 10, spacing: 0, axis: 0, align: true, scale: 1, on: true };
    case "ocean":
      return defaultOcean();
    case "multires":
      return { type, levels: 0, sculpt: 0, render: 0, on: true };
    case "bevel":
      return { type, width: 0.05, angle: 30, on: true };
    case "screw":
      return { type, axis: 1, angle: 360, steps: 24, height: 0, on: true };
    case "skin":
      return { type, radius: 0.1, detail: 3, on: true };
    case "wireframe":
      return { type, thick: 0.02, on: true };
    case "weld":
      return { type, dist: 0.001, on: true };
    case "smooth":
      return { type, factor: 0.5, repeat: 2, on: true };
    case "hook":
      return { type, target: null, strength: 1, radius: 0, on: true };
    case "wave":
      return { type, height: 0.2, width: 1.5, speed: 0.5, radial: true, on: true };
    case "cast":
      return { type, shape: "sphere", factor: 0.5, on: true };
  }
}

/** What a generator copies: another mesh object, or the objects of a collection (one of them at random each time). */
function sourceChoice(o: Obj3, md: GenMod, bump: () => void): HTMLElement {
  const objs = E.s.objs.filter((x) => x.id !== o.id && !!x.mesh && !x.lattice && !x.path).map((x) => [x.id, x.name] as [string, string]);
  const colls = (E.s.colls ?? []).map((c) => [`coll:${c.id}`, `▦ ${c.name}`] as [string, string]);
  return choice(md.target ?? "", [["", t("m3.none")], ...colls, ...objs], (v) => {
    md.target = v || null;
    bump();
  });
}

/** A low–high pair of numbers (the random range of the copies' size). */
function range(v: [number, number], bump: () => void): HTMLElement[] {
  return [0, 1].map((k) => num(v[k], (x) => ((v[k] = Math.max(0, x)), bump()), { step: 0.005, dec: 3, min: 0 }));
}

/** The objects a modifier can read: lattices for the lattice, paths for the path, other meshes for the rest. */
function targetChoice(o: Obj3, md: Extract<Modifier, { target: string | null }>, bump: () => void): HTMLElement {
  const fits = (x: Obj3) =>
    x.id !== o.id && !!x.mesh && (md.type === "lattice" ? !!x.lattice : md.type === "curve" ? !!x.path || (!!x.mesh.e?.length && !x.mesh.f.length) : !x.lattice && !x.path);
  const opts: [string, string][] = [["", t("m3.none")], ...E.s.objs.filter(fits).map((x) => [x.id, x.name] as [string, string])];
  return choice(md.target ?? "", opts, (v) => {
    md.target = v || null;
    // a boolean's cutter shows as a wireframe and stays out of the render (as one expects of a cutter)
    const tg = byId(E.s, md.target);
    if (md.type === "boolean" && tg && md.op !== "union") {
      tg.wire = true;
      tg.render = false;
    }
    bump();
  });
}

/** Bakes a modifier (and the ones before it) into the mesh. */
export let applyModifier: (o: Obj3, i: number) => void = () => {};
export const setApplyModifierFn = (f: typeof applyModifier) => (applyModifier = f);

function modsTab(o: Obj3): HTMLElement[] {
  const mods = (o.mods ??= []);
  const add = (e: MouseEvent) =>
    showMenu(
      e.clientX,
      e.clientY,
      MOD_GROUPS.flatMap((grp, gi) => [
        ...(gi ? [{ sep: true }] : []),
        ...grp.map((ty) => ({
          label: t(MOD_NAMES[ty]),
          shortcut: ty === "subsurf" ? "Ctrl+1…5" : undefined,
          run: () => {
            const b = snap();
            const md = newModifier(ty);
            // a lattice or path already in the scene is taken at once
            if (md.type === "lattice" || md.type === "curve") md.target = E.s.objs.find((x) => (md.type === "lattice" ? x.lattice : x.path))?.id ?? null;
            // a generator takes another selected mesh as what it copies
            if (isGen(md)) md.target = E.sel.map((id) => byId(E.s, id)).find((x) => x && x.id !== o.id && x.mesh && !x.path && !x.lattice)?.id ?? null;
            mods.push(md);
            o.rev = nextRev();
            commit(b, t(MOD_NAMES[ty]));
          },
        })),
      ]),
    );
  const bump = () => (o.rev = nextRev());
  const out: HTMLElement[] = [h("button", { class: "btn btn-sm s3-addmod", onclick: add }, icon("plus", 13), t("m3.addModifier"))];
  mods.forEach((md, i) => {
    const head = h(
      "div",
      { class: "s3-modh" },
      check(md.on, (v) => ((md.on = v), bump()), t(MOD_NAMES[md.type])),
      h("span", { class: "s3-tsp" }),
      iconButton("arrowUp", t("m3.up"), () => {
        if (!i) return;
        const b = snap();
        [mods[i - 1], mods[i]] = [mods[i], mods[i - 1]];
        bump();
        commit(b);
      }, "s3-ib"),
      iconButton("check", t("m3.apply"), () => applyModifier(o, i), "s3-ib"),
      iconButton("x", t("m3.remove"), () => {
        const b = snap();
        mods.splice(i, 1);
        bump();
        commit(b);
      }, "s3-ib"),
    );
    const rows: HTMLElement[] = [];
    if (md.type === "subsurf") {
      rows.push(row(t("m3.levelsView"), num(md.levels, (v) => ((md.levels = Math.round(v)), bump()), { step: 0.05, dec: 0, min: 0, max: 5 })));
      rows.push(row(t("m3.levelsRender"), num(md.render, (v) => ((md.render = Math.round(v)), bump()), { step: 0.05, dec: 0, min: 0, max: 5 })));
    } else if (md.type === "mirror") {
      rows.push(row(t("m3.axis"), choice(md.axis, [[0, "X"], [1, "Y"], [2, "Z"]], (v) => ((md.axis = v as 0 | 1 | 2), bump()))));
    } else if (md.type === "array") {
      rows.push(row(t("m3.count"), num(md.count, (v) => ((md.count = Math.max(1, Math.round(v))), bump()), { step: 0.05, dec: 0, min: 1, max: 1000 })));
      rows.push(row(t("m3.offset"), ...[0, 1, 2].map((k) => num(md.offset[k], (v) => ((md.offset[k] = v), bump()), { step: 0.01, dec: 2, unit: " m" }, undefined, `ax${k}`))));
    } else if (md.type === "solidify") {
      rows.push(row(t("m3.thickness"), num(md.thick, (v) => ((md.thick = v), bump()), { step: 0.002, dec: 3, unit: " m" })));
    } else if (md.type === "boolean") {
      rows.push(row(t("m3.mod.op"), choice(md.op, [["diff", t("m3.mod.diff")], ["union", t("m3.mod.union")], ["inter", t("m3.mod.inter")]], (v) => ((md.op = v), bump()))));
      rows.push(row(t("m3.mod.object"), targetChoice(o, md, bump)));
      if (!md.target) rows.push(h("div", { class: "s3-hint" }, t("m3.mod.boolHint")));
    } else if (md.type === "remesh") {
      rows.push(row(t("m3.rm.mode"), choice(md.mode ?? "voxel", [["voxel", t("m3.rm.voxel")], ["quad", t("m3.rm.quad")]], (v) => ((md.mode = v), (md.faces ??= 2000), bump()))));
      if (md.mode === "quad") rows.push(row(t("m3.rm.faces"), num(md.faces ?? 2000, (v) => ((md.faces = Math.max(8, Math.min(200000, Math.round(v)))), bump()), { step: 5, dec: 0, min: 8, max: 200000 })));
      else rows.push(row(t("m3.mod.voxel"), num(md.size, (v) => ((md.size = Math.max(0.002, v)), bump()), { step: 0.002, dec: 3, min: 0.002, unit: " m" })));
      rows.push(row(t("m3.mod.relax"), num(md.smooth, (v) => ((md.smooth = Math.round(v)), bump()), { step: 0.05, dec: 0, min: 0, max: 20 })));
    } else if (md.type === "decimate") {
      rows.push(row(t("m3.mod.ratio"), num(md.ratio, (v) => ((md.ratio = v), bump()), { step: 0.005, dec: 3, min: 0.01, max: 1 })));
    } else if (md.type === "shrinkwrap") {
      rows.push(row(t("m3.mod.object"), targetChoice(o, md, bump)));
      rows.push(row(t("m3.mod.wrapMode"), choice(md.mode, [["nearest", t("m3.mod.nearest")], ["project", t("m3.mod.project")]], (v) => ((md.mode = v), bump()))));
      rows.push(row(t("m3.offset"), num(md.offset, (v) => ((md.offset = v), bump()), { step: 0.002, dec: 3, unit: " m" })));
    } else if (md.type === "displace") {
      rows.push(row(t("m3.mod.texture"), choice(md.tex, [["noise", t("m3.mod.noise")], ["image", t("m3.mod.image")], ["nodes", t("m3.mod.nodes")]], (v) => ((md.tex = v), bump()))));
      if (md.tex === "image") rows.push(texSlot(t("m3.mod.image"), md.image, (v) => ((md.image = v), bump())));
      if (md.tex === "nodes") rows.push(h("div", { class: "s3-hint" }, t(o.mat?.nodes ? "m3.mod.nodesHint" : "m3.mod.nodesNone")));
      rows.push(row(t("m3.mod.strength"), num(md.strength, (v) => ((md.strength = v), bump()), { step: 0.005, dec: 3, unit: " m" })));
      rows.push(row(t("m3.mod.mid"), num(md.mid, (v) => ((md.mid = v), bump()), { step: 0.005, dec: 3, min: 0, max: 1 })));
      if (md.tex !== "nodes") rows.push(row(t(md.tex === "image" ? "m3.mod.tile" : "m3.mod.size"), num(md.scale, (v) => ((md.scale = Math.max(0.001, v)), bump()), { step: 0.01, dec: 3, min: 0.001 })));
      if (md.tex === "noise") {
        rows.push(row(t("m3.mod.detail"), num(md.detail, (v) => ((md.detail = Math.round(v)), bump()), { step: 0.05, dec: 0, min: 1, max: 8 })));
        rows.push(row(t("m3.mod.seed"), num(md.seed, (v) => ((md.seed = Math.round(v)), bump()), { step: 0.1, dec: 0, min: 0 })));
      }
      rows.push(row(t("m3.mod.dir"), choice(md.dir, [["normal", t("m3.mod.normal")], ["x", "X"], ["y", "Y"], ["z", "Z"]], (v) => ((md.dir = v), bump()))));
    } else if (md.type === "lattice") {
      rows.push(row(t("m3.mod.object"), targetChoice(o, md, bump)));
      rows.push(row(t("m3.mod.strength"), num(md.strength, (v) => ((md.strength = v), bump()), { step: 0.005, dec: 3, min: 0, max: 1 })));
      if (!md.target) rows.push(h("div", { class: "s3-hint" }, t("m3.mod.latticeHint")));
    } else if (md.type === "curve") {
      rows.push(row(t("m3.mod.object"), targetChoice(o, md, bump)));
      rows.push(row(t("m3.mod.alongAxis"), choice(md.axis, [[0, "X"], [1, "Y"], [2, "Z"]], (v) => ((md.axis = v as 0 | 1 | 2), bump()))));
      rows.push(row(t("m3.offset"), num(md.offset, (v) => ((md.offset = v), bump()), { step: 0.01, dec: 3, unit: " m" })));
      if (!md.target) rows.push(h("div", { class: "s3-hint" }, t("m3.mod.pathHint")));
    } else if (md.type === "scatter") {
      rows.push(row(t("m3.gn.source"), sourceChoice(o, md, bump)));
      rows.push(row(t("m3.count"), num(md.count, (v) => ((md.count = Math.max(0, Math.round(v))), bump()), { step: 1, dec: 0, min: 0, max: 200000 })));
      rows.push(row(t("m3.mod.seed"), num(md.seed, (v) => ((md.seed = Math.round(v)), bump()), { step: 0.1, dec: 0, min: 0 })));
      rows.push(row(t("m3.gn.spacing"), num(md.spacing, (v) => ((md.spacing = Math.max(0, v)), bump()), { step: 0.005, dec: 3, min: 0, unit: " m" })));
      rows.push(row(t("m3.gn.slope"), num(md.slope, (v) => ((md.slope = Math.max(0, Math.min(180, v))), bump()), { step: 0.5, dec: 0, min: 0, max: 180, unit: "°" })));
      rows.push(row(t("m3.gn.scale"), ...range(md.scale, bump)));
      rows.push(row(t("m3.gn.spin"), num(md.spin, (v) => ((md.spin = Math.max(0, Math.min(180, v))), bump()), { step: 0.5, dec: 0, min: 0, max: 180, unit: "°" })));
      rows.push(row(t("m3.gn.tilt"), num(md.tilt, (v) => ((md.tilt = Math.max(0, Math.min(90, v))), bump()), { step: 0.5, dec: 0, min: 0, max: 90, unit: "°" })));
      rows.push(row("", check(md.align, (v) => ((md.align = v), bump()), t("m3.gn.align"))));
      rows.push(row("", check(md.keep, (v) => ((md.keep = v), bump()), t("m3.gn.keep"))));
      if (!md.target) rows.push(h("div", { class: "s3-hint" }, t("m3.gn.hint")));
    } else if (md.type === "onVerts") {
      rows.push(row(t("m3.gn.source"), sourceChoice(o, md, bump)));
      rows.push(row(t("m3.gn.scale"), ...range(md.scale, bump)));
      rows.push(row(t("m3.gn.spin"), num(md.spin, (v) => ((md.spin = Math.max(0, Math.min(180, v))), bump()), { step: 0.5, dec: 0, min: 0, max: 180, unit: "°" })));
      rows.push(row(t("m3.mod.seed"), num(md.seed, (v) => ((md.seed = Math.round(v)), bump()), { step: 0.1, dec: 0, min: 0 })));
      rows.push(row("", check(md.align, (v) => ((md.align = v), bump()), t("m3.gn.align"))));
      rows.push(row("", check(md.keep, (v) => ((md.keep = v), bump()), t("m3.gn.keep"))));
      if (!md.target) rows.push(h("div", { class: "s3-hint" }, t("m3.gn.hint")));
    } else if (md.type === "pathArray") {
      rows.push(row(t("m3.gn.source"), sourceChoice(o, md, bump)));
      rows.push(row(t("m3.count"), num(md.count, (v) => ((md.count = Math.max(0, Math.round(v))), bump()), { step: 0.05, dec: 0, min: 0, max: 100000 })));
      rows.push(row(t("m3.gn.spacing"), num(md.spacing, (v) => ((md.spacing = Math.max(0, v)), bump()), { step: 0.005, dec: 3, min: 0, unit: " m" })));
      rows.push(row(t("m3.mod.alongAxis"), choice(md.axis, [[0, "X"], [1, "Y"], [2, "Z"]], (v) => ((md.axis = v as 0 | 1 | 2), bump()))));
      rows.push(row(t("m3.gn.size"), num(md.scale, (v) => ((md.scale = Math.max(0, v)), bump()), { step: 0.005, dec: 3, min: 0 })));
      rows.push(row("", check(md.align, (v) => ((md.align = v), bump()), t("m3.gn.alignPath"))));
      rows.push(h("div", { class: "s3-hint" }, t(o.path || (o.mesh?.e?.length && !o.mesh.f.length) ? "m3.gn.spacingHint" : "m3.gn.needPath")));
    } else rows.push(...extraModRows(o, md, bump));
    out.push(h("div", { class: "s3-mod" }, head, ...rows));
  });
  if (!mods.length) out.push(h("div", { class: "s3-hint" }, t("m3.noModifiers")));
  return out;
}

function matTab(o: Obj3): HTMLElement[] {
  const m = o.mat!;
  const presets: [string, Partial<typeof m>][] = [
    [t("m3.mp.plastic"), { metal: 0, rough: 0.35, transmission: 0, clearcoat: 0 }],
    [t("m3.mp.metal"), { metal: 1, rough: 0.25, transmission: 0 }],
    [t("m3.mp.chrome"), { metal: 1, rough: 0.02, color: "#ffffff", transmission: 0 }],
    [t("m3.mp.glass"), { metal: 0, rough: 0, transmission: 1, ior: 1.5, color: "#ffffff" }],
    [t("m3.mp.rubber"), { metal: 0, rough: 0.9, transmission: 0, clearcoat: 0 }],
    [t("m3.mp.carpaint"), { metal: 0.6, rough: 0.35, clearcoat: 1 }],
    [t("m3.mp.light"), { emit: 5, emissive: "#ffffff" }],
  ];
  const nodeSec = section(
    t("m3.nd.title"),
    row("", check(!!m.useNodes, (v) => ((m.nodes ??= graphFromMat(m)), (m.useNodes = v)), t("m3.nd.use"))),
    h("div", { class: "s3-presets" }, h("button", { class: "btn btn-sm", onclick: () => physActions.nodes() }, icon("nodes", 13), t("m3.nd.editor"))),
    h("div", { class: "s3-hint" }, t(m.useNodes ? "m3.nd.onNote" : "m3.nd.offNote")),
  );
  if (m.useNodes) return [nodeSec, nprMatSection(o), passMatSection(o)];
  return [
    nodeSec,
    section(
      t("m3.tab.material"),
      h(
        "div",
        { class: "s3-presets" },
        ...presets.map(([name, p]) =>
          h("button", {
            class: "btn btn-sm",
            onclick: () => {
              const b = snap();
              Object.assign(m, p);
              commit(b, name);
            },
          }, name),
        ),
      ),
      row(t("m3.baseColor"), color(m.color, (v) => (m.color = v)), keyBtn(o, "mat.color")),
      row(t("m3.metallic"), num(m.metal, (v) => (m.metal = v), { step: 0.005, min: 0, max: 1 }, () => autoKeyAfter(["mat.metal"], [o])), keyBtn(o, "mat.metal")),
      row(t("m3.roughness"), num(m.rough, (v) => (m.rough = v), { step: 0.005, min: 0, max: 1 }, () => autoKeyAfter(["mat.rough"], [o])), keyBtn(o, "mat.rough")),
      row(t("m3.transmission"), num(m.transmission, (v) => (m.transmission = v), { step: 0.005, min: 0, max: 1 })),
      row("IOR", num(m.ior, (v) => (m.ior = v), { step: 0.005, min: 1, max: 3 })),
      row(t("m3.clearcoat"), num(m.clearcoat, (v) => (m.clearcoat = v), { step: 0.005, min: 0, max: 1 })),
      row(t("m3.sheen"), num(m.sheen, (v) => (m.sheen = v), { step: 0.005, min: 0, max: 1 })),
      row(t("m3.opacity"), num(m.opacity, (v) => (m.opacity = v), { step: 0.005, min: 0, max: 1 }, () => autoKeyAfter(["mat.opacity"], [o])), keyBtn(o, "mat.opacity")),
      row(t("m3.emission"), color(m.emissive, (v) => (m.emissive = v)), num(m.emit, (v) => (m.emit = v), { step: 0.02, min: 0, max: 1000 }, () => autoKeyAfter(["mat.emit"], [o])), keyBtn(o, "mat.emit")),
      row("", check(!!m.doubleSided, (v) => (m.doubleSided = v), t("m3.doubleSided"))),
    ),
    section(
      t("m3.textures"),
      texSlot(t("m3.colorMap"), m.map, (v) => (m.map = v)),
      texSlot(t("m3.normalMap"), m.normalMap, (v) => (m.normalMap = v)),
      texSlot(t("m3.roughMap"), m.roughMap, (v) => (m.roughMap = v)),
      texSlot(t("m3.metalMap"), m.metalMap, (v) => (m.metalMap = v)),
      row(t("m3.tile"), num(m.tile ?? 1, (v) => (m.tile = v), { step: 0.02, min: 0.01, max: 1000 })),
      h("div", { class: "s3-presets" }, h("button", { class: "btn btn-sm", title: t("m3.tf.tip"), onclick: () => void openFolderTextures() }, icon("open", 13), t("m3.tf.open"))),
    ),
    nprMatSection(o),
    passMatSection(o),
  ];
}

// ------------------------------------------------------------ mesh data: text, UVs, bones

const stop = (el: HTMLElement) => (el.addEventListener("keydown", (e) => e.stopPropagation()), el);

function textSection(o: Obj3): HTMLElement {
  const d = o.text!;
  const area = stop(h("textarea", { class: "inp s3-textin", rows: 2, spellcheck: false }, d.s)) as HTMLTextAreaElement;
  let before: ReturnType<typeof snap> | null = null;
  let timer = 0;
  area.addEventListener("input", () => {
    before ??= snap();
    d.s = area.value;
    clearTimeout(timer);
    timer = window.setTimeout(() => void rebuildText(o), 120);
  });
  area.addEventListener("change", () => {
    if (before) commit(before, t("m3.textEdit"));
    before = null;
  });
  const fontSel = stop(h("select", { class: "sel s3-sel" }, h("option", { value: d.font }, d.font))) as HTMLSelectElement;
  const styleSel = stop(h("select", { class: "sel s3-sel" }, h("option", { value: d.style ?? "Regular" }, d.style ?? "Regular"))) as HTMLSelectElement;
  const fillStyles = async () => {
    const st = await fontStyles(d.font);
    const cur = d.style ?? "Regular";
    styleSel.replaceChildren(...(st.length ? st : [cur]).map((x) => h("option", { value: x, selected: x === cur }, x)));
    if (st.length && !st.includes(cur)) styleSel.value = st[0];
  };
  void fontFamilies().then((fonts) => {
    fontSel.replaceChildren(...fonts.map((f) => h("option", { value: f, selected: f === d.font }, f)));
    if (!fonts.includes(d.font)) fontSel.prepend(h("option", { value: d.font, selected: true }, d.font));
    void fillStyles();
  });
  fontSel.addEventListener("change", () => {
    const b = snap();
    d.font = fontSel.value;
    void fontStyles(d.font).then((st) => {
      if (!st.includes(d.style ?? "Regular")) d.style = st.find((x) => /^(regular|normal|book|roman)$/i.test(x)) ?? st[0];
      commit(b, t("m3.font"));
      void fillStyles();
      void rebuildText(o);
    });
  });
  styleSel.addEventListener("change", () => {
    const b = snap();
    d.style = styleSel.value;
    commit(b, t("m3.fontStyle"));
    void rebuildText(o);
  });
  const tnum = (k: keyof TextData, opts: NumOpts) => num(d[k] as number, (v) => ((d[k] as number) = v), opts, () => void rebuildText(o));
  return section(
    t("m3.textSec"),
    h("div", { class: "s3-prow s3-full" }, area),
    row(t("m3.font"), fontSel),
    row(t("m3.fontStyle"), styleSel),
    row(t("m3.size"), tnum("size", { step: 0.01, dec: 2, min: 0.01, max: 100, unit: " m" })),
    row(t("m3.depth"), tnum("depth", { step: 0.005, dec: 3, min: 0, max: 50, unit: " m" })),
    row(t("m3.bevelSize"), tnum("bevel", { step: 0.002, dec: 3, min: 0, max: 5, unit: " m" })),
    row(t("m3.detail"), tnum("res", { step: 0.1, dec: 0, min: 1, max: 24 })),
    row(t("m3.align"), choice(d.align, [["left", t("m3.alignLeft")], ["center", t("m3.alignCenter")], ["right", t("m3.alignRight")]], (v) => ((d.align = v), void rebuildText(o)))),
    row(t("m3.spacing"), tnum("spacing", { step: 0.005, dec: 3, min: -0.5, max: 2 })),
    row(t("m3.lineHeight"), tnum("line", { step: 0.01, dec: 2, min: 0.5, max: 4 })),
    h("div", { class: "s3-hint" }, t("m3.textNote")),
  );
}

function latticeTab(o: Obj3): HTMLElement[] {
  const L = o.lattice!;
  const setRes = (k: number, v: number) => {
    const n = Math.max(2, Math.min(16, Math.round(v)));
    if (n === L.res[k]) return;
    L.res[k] = n;
    // a new grid (the points start straight again)
    o.mesh = latticeMesh(L.res);
    o.rev = nextRev();
  };
  return [
    section(
      t("m3.obj.lattice"),
      row(t("m3.lat.res"), ...[0, 1, 2].map((k) => num(L.res[k], (v) => setRes(k, v), { step: 0.05, dec: 0, min: 2, max: 16 }, undefined, `ax${k}`))),
      row(t("m3.lat.interp"), choice(L.interp, [["bspline", t("m3.lat.smooth")], ["linear", t("m3.lat.linear")]], (v) => ((L.interp = v), (o.rev = nextRev())))),
      h("div", { class: "s3-hint" }, t("m3.lat.hint")),
    ),
  ];
}

function meshTab(o: Obj3): HTMLElement[] {
  if (o.lattice) return latticeTab(o);
  if (o.meta) return metaTab(o);
  const m = o.mesh!;
  const uvRun = (label: I18nKey, f: () => void) =>
    h(
      "button",
      {
        class: "btn btn-sm",
        onclick: () => {
          const b = snap();
          f();
          o.rev = nextRev();
          commit(b, t(label));
        },
      },
      t(label),
    );
  const out: HTMLElement[] = [];
  if (o.text) out.push(textSection(o));
  out.push(
    section(
      t("m3.meshSec"),
      h("div", { class: "s3-stat" }, t("m3.meshStat", { v: vcount(m), f: m.f.length })),
      h("div", { class: "s3-stat" }, m.uv ? t("m3.uv.has") : t("m3.uv.none")),
    ),
    ...(o.cache
      ? [section(
          t("m3.vc.sec"),
          h("div", { class: "s3-stat" }, t("m3.vc.stat", { n: o.cache.pts.length, f: o.cache.start })),
          row(t("m3.vc.start"), num(o.cache.start, (v) => (o.cache!.start = Math.round(v)), { step: 0.2, dec: 0 })),
          h("div", { class: "s3-presets" }, h("button", { class: "btn btn-sm", onclick: () => { const b = snap(); delete o.cache; o.rev = nextRev(); commit(b, t("m3.vc.remove")); } }, t("m3.vc.remove"))),
          h("div", { class: "s3-hint" }, t("m3.vc.hint")),
        )]
      : []),
    shapesSection(o),
    vgroupsSection(o),
    ...topoSections(o),
    section(
      t("m3.uv.sec"),
      h(
        "div",
        { class: "s3-presets" },
        uvRun("m3.uv.unwrap", () => unwrap(m)),
        uvRun("m3.uv.smart", () => smartProject(m)),
        uvRun("m3.uv.cube", () => cubeProject(m)),
        uvRun("m3.uv.cylinder", () => cylinderProject(m)),
        uvRun("m3.uv.sphere", () => sphereProject(m)),
      ),
      row("", check(E.checker, (v) => ((E.checker = v), changed("scene")), t("m3.uv.checker"))),
      h("div", { class: "s3-hint" }, t("m3.uv.note")),
    ),
  );
  const arm = byId(E.s, o.skin);
  if (arm?.arm) {
    const groups = arm.arm.bones.filter((b) => m.w?.[b.id]?.some((x) => x > 0));
    out.push(
      section(
        t("m3.skinSec"),
        h("div", { class: "s3-stat" }, t("m3.boundTo", { name: arm.name })),
        h(
          "div",
          { class: "s3-glist" },
          ...(groups.length
            ? groups.map((b) =>
                h(
                  "button",
                  {
                    class: `s3-gitem${E.bone === b.id ? " on" : ""}`,
                    onclick: () => {
                      E.bone = b.id;
                      changed("scene", "panels", "head");
                    },
                  },
                  icon("bone", 12),
                  b.name,
                ),
              )
            : [h("div", { class: "s3-hint" }, t("m3.noWeights"))]),
        ),
        h(
          "div",
          { class: "s3-presets" },
          h(
            "button",
            {
              class: "btn btn-sm",
              onclick: () => {
                const b = snap();
                m.w = autoWeights(E.s, o, arm);
                o.rev = nextRev();
                commit(b, t("m3.parentAuto"));
              },
            },
            t("m3.reweight"),
          ),
        ),
      ),
    );
  }
  return out;
}

// ------------------------------------------------------------ shape keys

/** Makes another key the one being edited (in edit and sculpt modes the mesh swaps to it at once). */
function setActiveShape(o: Obj3, id: string | null) {
  const live = (E.mode === "edit" || E.mode === "sculpt") && E.active === o.id;
  if (live && editingShape(o)) endShapeEdit(o);
  o.shapeActive = id;
  if (live && id) beginShapeEdit(o);
  o.rev = nextRev();
}

/**
 * Lip sync: the mouth shapes keyed from the sound of the clip picked on the timeline (or the plate's clip), from
 * this frame on (from where the plate shows it, for the plate's own clip).
 */
async function lipSyncCmd(o: Obj3) {
  const sel = [...S.selClips].map((id) => S.project.clips.find((c) => c.id === id)).find((c) => c?.mediaId && S.project.media.find((m) => m.id === c.mediaId)?.hasAudio);
  const plateClip = E.s.plate?.clipId ? S.project.clips.find((c) => c.id === E.s.plate!.clipId) : undefined;
  const c = sel ?? plateClip;
  const m = c?.mediaId ? S.project.media.find((x) => x.id === c.mediaId) : undefined;
  if (!c || !m?.hasAudio) return toast(t("m3.lip.noClip"), "error");
  if (!Object.keys(visemeKeys(o.shapes ?? [])).length) return toast(t("m3.lip.noKeys"), "error");
  const s = E.s;
  const sp = c.speed || 1;
  const frames = Math.max(1, Math.round(c.dur * s.fps));
  const at = c === plateClip && s.plate ? Math.round(s.start + (c.in - s.plate.start) * s.fps) : s.frame;
  try {
    toast(t("m3.lip.working"));
    const { samples, rate } = await decodeSound(m.path, c.in, c.dur * sp);
    const mouth = mouthFrames(samples, rate, s.fps / sp, frames);
    const b = snap();
    const n = keyMouth(s, o, mouth, at);
    if (at + frames - 1 > s.end) s.end = at + frames - 1;
    commit(b, t("m3.lip.run"));
    changed("scene", "timeline", "panels");
    toast(t("m3.lip.done", { n, f: frames }));
  } catch (e) {
    toast(String((e as Error)?.message ?? e), "error");
  }
}

function shapesSection(o: Obj3): HTMLElement {
  const keys = o.shapes ?? [];
  const pick = (id: string | null) => {
    const b = snap();
    setActiveShape(o, id);
    commit(b);
  };
  const add = (fromMix: boolean) => {
    const b = snap();
    // a key being edited goes back first, so the new one starts from the basis (or the mix)
    if (editingShape(o)) endShapeEdit(o);
    const id = addShape(o, t("m3.sk.keyN", { n: keys.length + 1 }), fromMix);
    setActiveShape(o, id);
    commit(b, t("m3.sk.add"));
  };
  const item = (id: string | null, name: string, ...extra: (HTMLElement | null)[]) =>
    h(
      "div",
      { class: `s3-skrow${(o.shapeActive ?? null) === id ? " on" : ""}` },
      h("button", { class: "s3-skname", onclick: () => pick(id), title: name }, icon(id ? "diamond" : "square", 11), h("span", {}, name)),
      ...extra,
    );
  const rows: HTMLElement[] = [item(null, t("m3.sk.basis"))];
  for (const k of keys) {
    const prop = `shape.${k.id}`;
    rows.push(
      item(
        k.id,
        k.name,
        num(k.value, (v) => (k.value = v), { step: 0.005, dec: 3, min: k.min, max: k.max }, () => autoKeyAfter([prop], [o]), "s3-skval"),
        keyBtn(o, prop),
        iconButton(k.mute ? "eyeOff" : "eye", t("m3.sk.mute"), () => {
          const b = snap();
          k.mute = !k.mute;
          commit(b);
        }, "s3-ib"),
        iconButton("x", t("m3.remove"), () => {
          const b = snap();
          removeShape(o, k.id);
          o.rev = nextRev();
          commit(b);
        }, "s3-ib"),
      ),
    );
  }
  const act = keys.find((k) => k.id === o.shapeActive);
  return section(
    t("m3.sk.sec"),
    h("div", { class: "s3-sklist" }, ...rows),
    h(
      "div",
      { class: "s3-presets" },
      h("button", { class: "btn btn-sm", onclick: () => add(false) }, icon("plus", 12), t("m3.sk.add")),
      keys.length ? h("button", { class: "btn btn-sm", onclick: () => add(true) }, t("m3.sk.fromMix")) : null,
      keys.length ? h("button", { class: "btn btn-sm", title: t("m3.lip.tip"), onclick: () => void lipSyncCmd(o) }, icon("volume", 12), t("m3.lip.run")) : null,
    ),
    act ? row(t("m3.name"), textIn(act.name, (v) => (act.name = v.trim() || act.name))) : null,
    act
      ? row(
          t("m3.sk.range"),
          num(act.min, (v) => (act.min = Math.min(v, act.max)), { step: 0.01, dec: 2 }),
          num(act.max, (v) => (act.max = Math.max(v, act.min)), { step: 0.01, dec: 2 }),
        )
      : null,
    h("div", { class: "s3-hint" }, t(keys.length ? "m3.sk.hint" : "m3.sk.none")),
  );
}

// ------------------------------------------------------------ constraints

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const CON_NAMES: Record<Con["type"] | BoneCon["type"], I18nKey> = {
  track: "m3.con.track",
  copyLoc: "m3.con.copyLoc",
  copyRot: "m3.con.copyRot",
  copyScale: "m3.con.copyScale",
  childOf: "m3.con.childOf",
  follow: "m3.con.follow",
  ik: "m3.con.ik",
};
const AIM: [AimAxis, string][] = [["x", "X"], ["y", "Y"], ["z", "Z"], ["-x", "−X"], ["-y", "−Y"], ["-z", "−Z"]];

function newCon(type: Con["type"]): Con {
  const id = newId();
  switch (type) {
    case "track":
      return { id, type, target: null, axis: "-z", mix: 1, on: true };
    case "copyLoc":
      return { id, type, target: null, axes: [true, true, true], mix: 1, on: true };
    case "copyRot":
    case "copyScale":
      return { id, type, target: null, mix: 1, on: true };
    case "childOf":
      return { id, type, target: null, inv: IDENTITY.slice(), mix: 1, on: true };
    case "follow":
      return { id, type, target: null, offset: 0, follow: true, axis: "y", mix: 1, on: true };
  }
}

function newBoneCon(type: BoneCon["type"]): BoneCon {
  const id = newId();
  if (type === "ik") return { id, type, target: null, chain: 2, poleAngle: 0, mix: 1, on: true };
  return { id, type, target: null, mix: 1, on: true };
}

/** A target object and, when it is an armature, one of its bones. */
function targetRows(
  self: Obj3,
  c: object,
  label: string,
  fits: (x: Obj3) => boolean,
  after: () => void,
  tKey: "target" | "pole" = "target",
  subKey: "sub" | "poleSub" = "sub",
): HTMLElement[] {
  const rec = c as Record<string, string | null | undefined>;
  const cur = rec[tKey] ?? "";
  const opts: [string, string][] = [["", t("m3.none")], ...E.s.objs.filter(fits).map((x) => [x.id, x.name] as [string, string])];
  const out = [
    row(
      label,
      choice(cur, opts, (v) => {
        rec[tKey] = v || null;
        rec[subKey] = null;
        after();
      }),
    ),
  ];
  const tg = byId(E.s, cur);
  if (tg?.arm) {
    const bones: [string, string][] = [
      ["", t("m3.con.wholeObj")],
      ...sortedBones(tg.arm)
        .filter((b) => !(tg.id === self.id && b.id === E.bone))
        .map((b) => [b.id, b.name] as [string, string]),
    ];
    out.push(
      row(
        t("m3.con.bone"),
        choice(rec[subKey] ?? "", bones, (v) => {
          rec[subKey] = v || null;
          after();
        }),
      ),
    );
  }
  return out;
}

/** The header of a constraint: on/off, move up, remove. */
function conHead(list: { on: boolean }[], i: number, name: string, bump: () => void) {
  const c = list[i];
  return h(
    "div",
    { class: "s3-modh" },
    check(c.on, (v) => ((c.on = v), bump()), name),
    h("span", { class: "s3-tsp" }),
    iconButton("arrowUp", t("m3.up"), () => {
      if (!i) return;
      const b = snap();
      [list[i - 1], list[i]] = [list[i], list[i - 1]];
      bump();
      commit(b);
    }, "s3-ib"),
    iconButton("x", t("m3.remove"), () => {
      const b = snap();
      list.splice(i, 1);
      bump();
      commit(b);
    }, "s3-ib"),
  );
}

function mixRow(o: Obj3, c: { mix: number }, prop: string, bump: () => void) {
  return row(t("m3.con.mix"), num(c.mix, (v) => ((c.mix = v), bump()), { step: 0.005, dec: 3, min: 0, max: 1 }, () => autoKeyAfter([prop], [o])), keyBtn(o, prop));
}

function consTab(o: Obj3): HTMLElement[] {
  const cons = (o.cons ??= []);
  // a new revision redraws meshes bent by bones that follow the change
  const bump = () => (o.rev = nextRev());
  const add = (e: MouseEvent) =>
    showMenu(
      e.clientX,
      e.clientY,
      (["track", "copyLoc", "copyRot", "copyScale", "childOf", "follow"] as Con["type"][]).map((ty) => ({
        label: t(CON_NAMES[ty]),
        run: () => {
          const b = snap();
          const c = newCon(ty);
          if (c.type === "follow") c.target = E.s.objs.find((x) => x.path && x.id !== o.id)?.id ?? null;
          cons.push(c);
          bump();
          commit(b, t(CON_NAMES[ty]));
        },
      })),
    );
  const out: HTMLElement[] = [h("button", { class: "btn btn-sm s3-addmod", onclick: add }, icon("plus", 13), t("m3.con.add"))];
  const notSelf = (x: Obj3) => x.id !== o.id;
  cons.forEach((c, i) => {
    const rows: HTMLElement[] = [];
    if (c.type === "follow") {
      rows.push(...targetRows(o, c, t("m3.con.path"), (x) => notSelf(x) && !!x.path, bump));
      const prop = `con.${c.id}.offset`;
      rows.push(row(t("m3.con.offset"), num(c.offset, (v) => ((c.offset = v), bump()), { step: 0.002, dec: 3 }, () => autoKeyAfter([prop], [o])), keyBtn(o, prop)));
      rows.push(row("", check(c.follow, (v) => ((c.follow = v), bump()), t("m3.con.followCurve"))));
      if (c.follow) rows.push(row(t("m3.con.aim"), choice(c.axis, AIM, (v) => ((c.axis = v), bump()))));
      if (!c.target) rows.push(h("div", { class: "s3-hint" }, t("m3.mod.pathHint")));
    } else {
      rows.push(
        ...targetRows(o, c, t("m3.con.target"), notSelf, () => {
          // "child of" keeps the object where it is when the target is picked
          if (c.type === "childOf") childOfInverse(E.s, c);
          bump();
        }),
      );
      if (c.type === "track") rows.push(row(t("m3.con.aim"), choice(c.axis, AIM, (v) => ((c.axis = v), bump()))));
      if (c.type === "copyLoc") rows.push(row(t("m3.con.axes"), ...[0, 1, 2].map((k) => check(c.axes[k], (v) => ((c.axes[k] = v), bump()), "XYZ"[k]))));
      if (c.type === "childOf")
        rows.push(
          h(
            "div",
            { class: "s3-presets" },
            h("button", { class: "btn btn-sm", onclick: () => { const b = snap(); childOfInverse(E.s, c); bump(); commit(b); } }, t("m3.con.setInv")),
            h("button", { class: "btn btn-sm", onclick: () => { const b = snap(); c.inv = IDENTITY.slice(); bump(); commit(b); } }, t("m3.con.clearInv")),
          ),
        );
    }
    rows.push(mixRow(o, c, `con.${c.id}.mix`, bump));
    out.push(h("div", { class: "s3-mod" }, conHead(cons, i, t(CON_NAMES[c.type]), bump), ...rows));
  });
  if (!cons.length) out.push(h("div", { class: "s3-hint" }, t("m3.con.none")));
  return out;
}

/** The active bone's constraints (pose mode): IK, aiming, copying a rotation. */
function boneConsSection(o: Obj3, bone: string): HTMLElement {
  const all = (o.bcons ??= {});
  const list = all[bone] ?? [];
  const bump = () => {
    if (!list.length) delete all[bone];
    o.rev = nextRev();
  };
  const add = (e: MouseEvent) =>
    showMenu(
      e.clientX,
      e.clientY,
      (["ik", "track", "copyRot"] as BoneCon["type"][]).map((ty) => ({
        label: t(CON_NAMES[ty]),
        run: () => {
          const b = snap();
          (all[bone] ??= []).push(newBoneCon(ty));
          o.rev = nextRev();
          commit(b, t(CON_NAMES[ty]));
        },
      })),
    );
  const items: HTMLElement[] = [];
  list.forEach((c, i) => {
    const rows: HTMLElement[] = [...targetRows(o, c, t("m3.con.target"), () => true, bump)];
    if (c.type === "ik") {
      rows.push(row(t("m3.con.chain"), num(c.chain, (v) => ((c.chain = Math.max(0, Math.round(v))), bump()), { step: 0.05, dec: 0, min: 0, max: 64 })));
      rows.push(...targetRows(o, c, t("m3.con.pole"), () => true, bump, "pole", "poleSub"));
      if (c.pole) rows.push(row(t("m3.con.poleAngle"), num(c.poleAngle, (v) => ((c.poleAngle = v), bump()), { step: 0.5, dec: 1, unit: "°" })));
    }
    rows.push(mixRow(o, c, `bcon.${bone}.${c.id}.mix`, bump));
    items.push(h("div", { class: "s3-mod" }, conHead(list, i, t(CON_NAMES[c.type]), bump), ...rows));
  });
  return section(
    t("m3.con.boneSec"),
    h("button", { class: "btn btn-sm s3-addmod", onclick: add }, icon("plus", 13), t("m3.con.add")),
    ...items,
    list.length ? null : h("div", { class: "s3-hint" }, t("m3.con.boneHint")),
  );
}

// ------------------------------------------------------------ armature data

function poseVec(o: Obj3, id: string, k: keyof PoseBone, label: string, opts: NumOpts) {
  const cur = (): PoseBone => ((o.pose ??= {})[id] ??= restPose());
  const prop = `pose.${id}.${k}`;
  return row(label, ...[0, 1, 2].map((i) => num(cur()[k][i], (x) => (cur()[k][i] = x), opts, () => autoKeyAfter([prop], [o]), `ax${i}`)), keyBtn(o, prop));
}

function armTab(o: Obj3): HTMLElement[] {
  const a = o.arm!;
  const editing = E.mode === "edit" && E.active === o.id;
  const depth = (id: string | null): number => {
    let d = 0;
    for (let p = id; p && d < 64; d++) p = a.bones.find((x) => x.id === p)?.parent ?? null;
    return d;
  };
  const list = h(
    "div",
    { class: "s3-glist" },
    ...sortedBones(a).map((b) =>
      h(
        "button",
        {
          class: `s3-gitem${E.bone === b.id ? " on" : ""}`,
          style: `padding-left:${8 + (depth(b.parent) - 0) * 12}px`,
          onclick: () => {
            E.bone = b.id;
            if (E.mode === "pose") E.bsel = new Set([b.id]);
            changed("scene", "panels", "head");
          },
        },
        icon("bone", 12),
        b.name,
      ),
    ),
  );
  const out: HTMLElement[] = [section(t("m3.armSec"), row("", check(a.inFront, (v) => (a.inFront = v), t("m3.inFront"))), list)];
  if (!editing) out.push(poseLibSection(o, E.s));
  const b = a.bones.find((x) => x.id === E.bone);
  if (!b) return out;
  const nameIn = stop(h("input", { class: "inp s3-name", value: b.name, spellcheck: false })) as HTMLInputElement;
  nameIn.addEventListener("change", () => {
    const sn = snap();
    const name = nameIn.value.trim();
    if (name && !a.bones.some((x) => x !== b && x.name === name)) b.name = name;
    commit(sn, t("m3.rename"));
  });
  const parents: [string, string][] = [["", t("m3.none")], ...a.bones.filter((x) => x.id !== b.id).map((x) => [x.id, x.name] as [string, string])];
  const pt = (k: "head" | "tail", label: string) =>
    row(label, ...[0, 1, 2].map((i) => num(b[k][i], (x) => {
      b[k][i] = x;
      if (k === "tail") for (const c of a.bones) if (c.parent === b.id && c.connect) c.head[i] = x;
    }, { step: 0.01, dec: 3, unit: " m" }, undefined, `ax${i}`)));
  out.push(
    section(
      t("m3.boneSec"),
      row(t("m3.name"), nameIn),
      row(
        t("m3.parentBone"),
        choice(b.parent ?? "", parents, (v) => {
          let p: string | null = v || null;
          // no loops
          for (let q = p; q; q = a.bones.find((x) => x.id === q)?.parent ?? null) if (q === b.id) p = b.parent;
          b.parent = p;
          if (!p) b.connect = false;
        }),
      ),
      row("", check(b.connect, (v) => {
        b.connect = v && !!b.parent;
        const par = a.bones.find((x) => x.id === b.parent);
        if (b.connect && par) b.head = [...par.tail];
      }, t("m3.connected"))),
      row("", check(b.deform, (v) => (b.deform = v), t("m3.deform"))),
      editing ? pt("head", t("m3.head")) : null,
      editing ? pt("tail", t("m3.tail")) : null,
      editing ? row(t("m3.roll"), num(b.roll, (v) => (b.roll = v), { step: 0.5, dec: 1, unit: "°" })) : null,
    ),
  );
  if (!editing)
    out.push(
      section(
        t("m3.poseSec"),
        poseVec(o, b.id, "pos", t("m3.location"), { step: 0.01, dec: 3, unit: " m" }),
        poseVec(o, b.id, "rot", t("m3.rotation"), { step: 0.5, dec: 1, unit: "°" }),
        poseVec(o, b.id, "scl", t("m3.scale"), { step: 0.01, dec: 3 }),
        h("div", { class: "s3-hint" }, t("m3.poseNote")),
      ),
      boneConsSection(o, b.id),
    );
  return out;
}

function lightTab(o: Obj3): HTMLElement[] {
  const l = o.light!;
  return [
    section(
      t("m3.tab.light"),
      row(t("m3.type"), choice(l.type, [["point", t("m3.l.point")], ["sun", t("m3.l.sun")], ["spot", t("m3.l.spot")], ["area", t("m3.l.area")]], (v) => (l.type = v))),
      row(t("m3.color"), color(l.color, (v) => (l.color = v)), keyBtn(o, "light.color")),
      row(t("m3.power"), num(l.power, (v) => (l.power = v), { step: l.type === "sun" ? 0.02 : 1, min: 0, max: 1e6 }, () => autoKeyAfter(["light.power"], [o])), keyBtn(o, "light.power")),
      l.type === "spot" ? row(t("m3.coneAngle"), num(l.angle, (v) => (l.angle = v), { step: 0.5, dec: 1, min: 1, max: 179, unit: "°" })) : null,
      l.type === "spot" ? row(t("m3.blend"), num(l.blend, (v) => (l.blend = v), { step: 0.005, min: 0, max: 1 })) : null,
      row(l.type === "area" ? t("m3.size") : t("m3.softness"), num(l.size, (v) => (l.size = v), { step: 0.005, dec: 2, min: 0, max: 100, unit: " m" })),
      row("", check(l.shadow, (v) => (l.shadow = v), t("m3.shadows"))),
      l.type === "area" ? h("div", { class: "s3-hint" }, t("m3.areaNote")) : null,
    ),
    lightLinkSection(o),
  ];
}

function camTab(o: Obj3): HTMLElement[] {
  const c = o.cam!;
  return [
    section(
      t("m3.tab.camera"),
      row(t("m3.type"), choice(c.ortho ? "o" : "p", [["p", t("m3.perspective")], ["o", t("m3.orthographic")]], (v) => (c.ortho = v === "o"))),
      c.ortho
        ? row(t("m3.orthoSize"), num(c.orthoSize, (v) => (c.orthoSize = v), { step: 0.02, min: 0.01, max: 10000, unit: " m" }))
        : row(t("m3.fov"), num(c.fov, (v) => (c.fov = v), { step: 0.2, dec: 1, min: 1, max: 170, unit: "°" }, () => autoKeyAfter(["cam.fov"], [o])), keyBtn(o, "cam.fov")),
      row(t("m3.clipNear"), num(c.near, (v) => (c.near = v), { step: 0.001, dec: 3, min: 0.0001, max: 100, unit: " m" })),
      row(t("m3.clipFar"), num(c.far, (v) => (c.far = v), { step: 1, dec: 0, min: 1, max: 1e6, unit: " m" })),
      row(t("m3.fstop"), num(c.fstop, (v) => (c.fstop = v), { step: 0.02, dec: 1, min: 0, max: 64 })),
      row(t("m3.focus"), num(c.focus, (v) => (c.focus = v), { step: 0.02, dec: 2, min: 0.01, max: 10000, unit: " m" }, () => autoKeyAfter(["cam.focus"], [o])), keyBtn(o, "cam.focus")),
      h("div", { class: "s3-hint" }, t("m3.dofNote")),
      E.s.cam !== o.id
        ? h("button", {
            class: "btn btn-sm",
            onclick: () => {
              const b = snap();
              E.s.cam = o.id;
              commit(b, t("m3.setActiveCam"));
            },
          }, icon("camera", 13), t("m3.setActiveCam"))
        : h("div", { class: "s3-hint" }, t("m3.isActiveCam")),
    ),
  ];
}

function worldTab(): HTMLElement[] {
  const w = E.s.world;
  const pickHdri = async () => {
    const p = await open({ multiple: false, filters: [{ name: t("m3.envFiles"), extensions: ["hdr", "exr", "jpg", "jpeg", "png", "webp"] }] });
    if (typeof p !== "string") return;
    const b = snap();
    w.hdri = p;
    w.hdriName = p.split(/[\\/]/).pop();
    commit(b, t("m3.environment"));
  };
  return [
    section(
      t("m3.tab.world"),
      row(t("m3.bgColor"), color(w.color, (v) => (w.color = v))),
      row(t("m3.strength"), num(w.strength, (v) => (w.strength = v), { step: 0.01, min: 0, max: 100 })),
      row(
        t("m3.environment"),
        h("span", { class: "s3-texname", title: w.hdriName ?? "" }, w.hdriName ?? t("m3.none")),
        iconButton("open", t("m3.chooseFile"), () => void pickHdri(), "s3-ib"),
        w.hdri
          ? iconButton("x", t("m3.clear"), () => {
              const b = snap();
              w.hdri = undefined;
              w.hdriName = undefined;
              commit(b);
            }, "s3-ib")
          : null,
      ),
      w.hdri ? row(t("m3.envRotation"), num(w.hdriRot ?? 0, (v) => (w.hdriRot = v), { step: 0.5, dec: 1, unit: "°" })) : null,
      w.hdri ? row("", check(w.showBg, (v) => (w.showBg = v), t("m3.showEnv"))) : null,
      worldGroupRow(),
      h("div", { class: "s3-hint" }, t("m3.worldNote")),
    ),
    section(
      t("m3.fog.sec"),
      row("", check(!!w.fog?.on, (v) => (w.fog = { color: "#c8ccd4", density: 0.04, ...w.fog, on: v }), t("m3.fog.on"))),
      w.fog?.on ? row(t("m3.fog.color"), color(w.fog.color, (v) => (w.fog!.color = v))) : null,
      w.fog?.on ? row(t("m3.fog.density"), num(w.fog.density, (v) => (w.fog!.density = v), { step: 0.001, dec: 3, min: 0, max: 5 })) : null,
      h("div", { class: "s3-hint" }, t("m3.fog.note")),
    ),
    plateSection(),
  ];
}

/** The video plate: a clip from the timeline behind the scene (for camera tracking and putting 3D into the shot). */
function plateSection(): HTMLElement {
  const p = E.s.plate;
  const fromSelection = () => {
    const sc = selectedClip();
    if (!sc) return toastErr(t("m3.pl.pickClip"));
    const b = snap();
    E.s.plate = plateOf(sc.c, sc.m);
    fitSceneToPlate(E.s, sc.m, sc.c.dur * (sc.c.speed || 1));
    if (E.s.frame < E.s.start || E.s.frame > E.s.end) E.s.frame = E.s.start;
    applyFrame(E.s, E.s.frame);
    commit(b, t("m3.pl.set"));
    changed("scene", "panels", "timeline", "head");
  };
  const fromMedia = (e: MouseEvent) => {
    const items: MenuItem[] = S.project.media
      .filter((m) => m.kind === "video" || m.kind === "image")
      .map((m) => ({
        label: m.name,
        run: () => {
          const b = snap();
          E.s.plate = { mediaId: m.id, name: m.name, start: 0, opacity: 1, show: true, inRender: true };
          fitSceneToPlate(E.s, m, m.kind === "video" ? m.duration : 5);
          commit(b, t("m3.pl.set"));
          changed("scene", "panels", "timeline", "head");
        },
      }));
    showMenu(e.clientX, e.clientY, items.length ? items : [{ label: t("m3.pl.noMedia"), disabled: true }]);
  };
  if (!p)
    return section(
      t("m3.pl.sec"),
      h("div", { class: "s3-btnrow" }, h("button", { class: "btn btn-sm", onclick: fromSelection }, icon("film", 13), t("m3.pl.fromClip")), h("button", { class: "btn btn-sm", onclick: fromMedia }, t("m3.pl.fromMedia"))),
      h("div", { class: "s3-hint" }, t("m3.pl.note")),
    );
  const m = plateMedia(p);
  const act = (label: I18nKey, ic: IconName, f: () => void, tip?: I18nKey) => h("button", { class: "btn btn-sm", title: tip ? t(tip) : "", onclick: f }, icon(ic, 13), t(label));
  return section(
    t("m3.pl.sec"),
    row(
      t("m3.pl.clip"),
      h("span", { class: "s3-texname", title: m?.path ?? "" }, m ? p.name : t("m3.pl.missing")),
      iconButton("x", t("m3.pl.remove"), () => {
        const b = snap();
        E.s.plate = undefined;
        commit(b, t("m3.pl.remove"));
        changed("scene", "panels");
      }, "s3-ib"),
    ),
    row(t("m3.pl.start"), num(p.start, (v) => (p.start = Math.max(0, v)), { step: 1 / Math.max(1, E.s.fps), dec: 2, min: 0, unit: " s" })),
    row("", check(p.show, (v) => (p.show = v), t("m3.pl.show"))),
    p.show ? row(t("m3.pl.opacity"), num(p.opacity, (v) => (p.opacity = v), { step: 0.01, dec: 2, min: 0, max: 1 })) : null,
    row("", check(p.inRender, (v) => (p.inRender = v), t("m3.pl.inRender"))),
    h(
      "div",
      { class: "s3-btnrow" },
      act("m3.pl.fit", "fit", () => {
        if (!m) return;
        const b = snap();
        const c = p.clipId ? S.project.clips.find((x) => x.id === p.clipId) : undefined;
        fitSceneToPlate(E.s, m, c ? c.dur * (c.speed || 1) : m.duration);
        commit(b, t("m3.pl.fit"));
        changed("scene", "panels", "timeline");
      }, "m3.pl.fitTip"),
      act("m3.pl.light", "sun", () => void lightFromPlate(), "m3.pl.lightTip"),
      act("m3.pl.floor", "squareSm", addCatcherFloor, "m3.pl.floorTip"),
      act("m3.trk.title", "crosshair", () => ((E.trackOpen = true), changed("head", "scene"))),
      p.clipId ? act("m3.pl.over", "send", renderOverClip, "m3.pl.overTip") : null,
    ),
  );
}

const toastErr = (msg: string) => toast(msg, "error");

/** The world's light and reflections from the plate's frame here (seen from the active camera). */
async function lightFromPlate() {
  const cam = byId(E.s, E.s.cam);
  if (!cam?.cam) return toastErr(t("m3.noCamera"));
  const pic = await plateFrame(E.s, E.s.frame, 960);
  if (!pic) return toastErr(t("m3.trk.noPlate"));
  const env = envFromFrame(pic, objWorld(E.s, cam), cam.cam.fov);
  const b = snap();
  E.s.world.hdri = env.toDataURL("image/jpeg", 0.92);
  E.s.world.hdriName = "plate.jpg";
  E.s.world.hdriRot = 0;
  E.s.world.showBg = false;
  // a key light where the shot's brightest light comes from, in its colour (when one stands out: not when overcast)
  const k = keyFromEnv(env);
  if (k.contrast > 1.6) {
    let sun = E.s.objs.find((o) => o.light?.type === "sun");
    if (!sun) {
      sun = lightObj(t("m3.pl.keyName"), "sun");
      E.s.objs.push(sun);
    }
    sun.parent = null;
    sun.pos = [k.dir[0] * 20, k.dir[1] * 20, k.dir[2] * 20];
    lookAt(sun, [0, 0, 0]);
    sun.light!.color = k.color;
    sun.light!.power = Math.round(3 * Math.max(0.15, Math.min(1.5, k.contrast / 6)) * 100) / 100;
    sun.light!.shadow = true;
  }
  commit(b, t("m3.pl.light"));
  changed("scene", "panels", "outliner");
}

/** A large floor at y = 0 that only catches shadows. */
function addCatcherFloor() {
  const b = snap();
  const o = meshObj(t("m3.pl.floorName"), plane(20));
  o.catcher = true;
  E.s.objs.push(o);
  E.sel = [o.id];
  E.active = o.id;
  commit(b, t("m3.pl.floor"));
  changed("scene", "sel", "outliner", "panels");
}

/** The fast render's extras (they show in the Rendered view with the fast engine too). */
function fastFxRows(): (HTMLElement | null)[] {
  const fx = (E.s.render.fx ??= defaultFx());
  return [
    h("div", { class: "s3-subh" }, t("m3.fx.title")),
    row("", check(fx.ssr, (v) => (fx.ssr = v), t("m3.fx.ssr"))),
    fx.ssr ? row(t("m3.strength"), num(fx.ssrAmount, (v) => (fx.ssrAmount = Math.max(0, Math.min(1, v))), { step: 0.005, dec: 2, min: 0, max: 1 })) : null,
    row("", check(fx.ao, (v) => (fx.ao = v), t("m3.fx.ao"))),
    fx.ao ? row(t("m3.strength"), num(fx.aoAmount, (v) => (fx.aoAmount = Math.max(0, Math.min(2, v))), { step: 0.005, dec: 2, min: 0, max: 2 })) : null,
    row("", check(fx.contact, (v) => (fx.contact = v), t("m3.fx.contact"))),
    fx.contact ? row(t("m3.fx.reach"), num(fx.contactDist, (v) => (fx.contactDist = Math.max(0.005, v)), { step: 0.002, dec: 3, min: 0.005, max: 10, unit: " m" })) : null,
    row("", check(fx.shafts, (v) => (fx.shafts = v), t("m3.fx.shafts"))),
    fx.shafts ? row(t("m3.strength"), num(fx.shaftAmount, (v) => (fx.shaftAmount = Math.max(0, Math.min(4, v))), { step: 0.005, dec: 2, min: 0, max: 4 })) : null,
    h("div", { class: "s3-hint" }, t("m3.fx.note")),
  ];
}

export let probeActions: { rebake: () => void } = { rebake: () => {} };
export const setProbeActions = (a: typeof probeActions) => (probeActions = a);

/** A light probe's settings. */
function probeTab(o: Obj3): HTMLElement[] {
  const p = o.probe!;
  return [
    section(
      t(p.kind === "reflect" ? "m3.pr.reflect" : "m3.pr.irradiance"),
      row(t("m3.fd.radius"), num(p.radius, (v) => (p.radius = Math.max(0.01, v)), { step: 0.02, dec: 2, min: 0.01, max: 10000, unit: " m" })),
      row(t("m3.strength"), num(p.strength, (v) => (p.strength = Math.max(0, v)), { step: 0.005, dec: 2, min: 0, max: 20 })),
      h("div", { class: "s3-hint" }, t(p.kind === "reflect" ? "m3.pr.reflectNote" : "m3.pr.irradianceNote")),
      h("div", { class: "s3-presets" }, h("button", { class: "btn btn-sm", onclick: () => probeActions.rebake() }, icon("rotateCw", 13), t("m3.pr.rebake"))),
    ),
  ];
}

export let renderActions: { image: () => void; anim: () => void } = { image: () => {}, anim: () => {} };
export const setRenderActions = (r: typeof renderActions) => (renderActions = r);

function renderTab(): HTMLElement[] {
  const r = E.s.render;
  const sizes: [string, number, number][] = [
    ["1920×1080", 1920, 1080],
    ["1080×1920", 1080, 1920],
    ["3840×2160", 3840, 2160],
    ["1280×720", 1280, 720],
    ["1080×1080", 1080, 1080],
  ];
  return [
    section(
      t("m3.tab.render"),
      row(t("m3.engine"), choice(r.engine, [["raster", t("m3.engineRaster")], ["path", t("m3.enginePath")]], (v) => (r.engine = v))),
      h("div", { class: "s3-hint" }, r.engine === "path" ? t("m3.enginePathNote") : t("m3.engineRasterNote")),
      row(
        t("m3.resolution"),
        num(r.w, (v) => (r.w = Math.max(16, Math.round(v))), { step: 1, dec: 0, min: 16, max: 16384, unit: " px" }),
        num(r.h, (v) => (r.h = Math.max(16, Math.round(v))), { step: 1, dec: 0, min: 16, max: 16384, unit: " px" }),
      ),
      h(
        "div",
        { class: "s3-presets" },
        ...sizes.map(([l, w, hh]) =>
          h("button", {
            class: "btn btn-sm",
            onclick: () => {
              const b = snap();
              r.w = w;
              r.h = hh;
              commit(b);
            },
          }, l),
        ),
      ),
      r.engine === "path" ? row(t("m3.samples"), num(r.samples, (v) => (r.samples = Math.max(1, Math.round(v))), { step: 1, dec: 0, min: 1, max: 100000 })) : null,
      r.engine === "path" ? row("", check(!!r.adaptive, (v) => ((r.adaptive = v ? 0.02 : undefined), changed("panels")), t("m3.rn.adaptive"))) : null,
      r.engine === "path" && r.adaptive ? row(t("m3.rn.noiseThr"), num(r.adaptive, (v) => (r.adaptive = Math.max(0.001, v)), { step: 0.0005, dec: 3, min: 0.001, max: 0.5 })) : null,
      r.engine === "path" && r.adaptive
        ? row(t("m3.rn.minSamples"), num(r.minSamples ?? Math.max(8, Math.round(r.samples / 16)), (v) => (r.minSamples = Math.max(1, Math.round(v))), { step: 0.2, dec: 0, min: 1, max: 100000 }))
        : null,
      r.engine === "path" && r.adaptive ? h("div", { class: "s3-hint" }, t("m3.rn.adaptiveHint")) : null,
      r.engine === "path" ? row(t("m3.nd.bakeSize"), choice(r.nodeTex ?? 1024, [[512, "512"], [1024, "1024"], [2048, "2048"], [4096, "4096"]], (v) => (r.nodeTex = v))) : null,
      r.engine === "path" ? row(t("m3.bounces"), num(r.bounces, (v) => (r.bounces = Math.max(1, Math.round(v))), { step: 0.05, dec: 0, min: 1, max: 32 })) : null,
      row(t("m3.tone"), choice(r.tone, [["agx", "AgX"], ["aces", "ACES"], ["neutral", t("m3.toneNeutral")], ["none", t("m3.none")]], (v) => (r.tone = v))),
      row(t("m3.exposure"), num(r.exposure, (v) => (r.exposure = v), { step: 0.01, dec: 2, min: -10, max: 10 })),
      row("", check(r.transparent, (v) => (r.transparent = v), t("m3.transparentBg"))),
    ),
    section(
      t("m3.rn.effects"),
      r.engine === "raster" ? row("", check(!!r.dof, (v) => (r.dof = v), t("m3.rn.dof"))) : null,
      h("div", { class: "s3-hint" }, t(r.engine === "raster" ? "m3.rn.dofRaster" : "m3.rn.dofPath")),
      row("", check(!!r.mblur, (v) => (r.mblur = v), t("m3.rn.mblur"))),
      r.mblur ? row(t("m3.rn.shutter"), num(r.shutter ?? 0.5, (v) => (r.shutter = v), { step: 0.005, dec: 2, min: 0.01, max: 1, unit: " " + t("m3.rn.ofFrame") })) : null,
      r.mblur ? row(t("m3.rn.steps"), num(r.mbSteps ?? 8, (v) => (r.mbSteps = Math.round(v)), { step: 0.05, dec: 0, min: 2, max: 64 })) : null,
      r.mblur ? h("div", { class: "s3-hint" }, t("m3.rn.mblurNote")) : null,
      ...(r.engine === "raster" ? fastFxRows() : []),
      r.engine === "path"
        ? row(
            t("m3.rn.denoiser"),
            choice(
              r.denoiser === "ai" ? "ai" : (r.denoise ?? 0) > 0 ? "smooth" : "none",
              [
                ["none", t("m3.rn.dnNone")],
                ["smooth", t("m3.rn.dnSmooth")],
                ["ai", t("m3.rn.dnAi")],
              ],
              (v) => {
                if (v === "ai") {
                  r.denoiser = "ai";
                  // (its weights, downloaded once)
                  void ensureDenoiseWeights();
                } else {
                  r.denoiser = undefined;
                  r.denoise = v === "smooth" ? r.denoise || 0.5 : 0;
                }
              },
            ),
          )
        : null,
      r.engine === "path" && r.denoiser !== "ai" && (r.denoise ?? 0) > 0 ? row(t("m3.rn.denoise"), num(r.denoise ?? 0, (v) => (r.denoise = v), { step: 0.005, dec: 2, min: 0, max: 1 })) : null,
      r.engine === "path" && r.denoiser === "ai" ? h("div", { class: "s3-hint" }, t("m3.rn.dnAiHint")) : null,
      r.denoiser === "ai" ? row("", check(!!r.viewDenoise, (v) => (r.viewDenoise = v || undefined), t("m3.rn.dnView"))) : null,
      r.engine === "path" ? row(t("m3.rn.temporal"), num(r.temporal ?? 0, (v) => (r.temporal = Math.max(0, Math.min(0.95, v)) || undefined), { step: 0.005, dec: 2, min: 0, max: 0.95 })) : null,
      r.engine === "path" && (r.temporal ?? 0) > 0 ? h("div", { class: "s3-hint" }, t("m3.rn.temporalHint")) : null,
      r.engine === "path" ? row(t("m3.rn.smokePT"), choice(r.smokePT ?? "over", [["over", t("m3.rn.smokeOver")], ["traced", t("m3.rn.smokeTraced")]], (v) => (r.smokePT = v))) : null,
      r.engine === "path" && r.smokePT === "traced" ? h("div", { class: "s3-hint" }, t("m3.rn.smokeTracedHint")) : null,
    ),
    linesSection(),
    section(
      t("m3.rn.passes"),
      row("", check(!!r.passes?.depth, (v) => ((r.passes ??= {}).depth = v), t("m3.rn.pDepth"))),
      row("", check(!!r.passes?.normal, (v) => ((r.passes ??= {}).normal = v), t("m3.rn.pNormal"))),
      row("", check(!!r.passes?.ao, (v) => ((r.passes ??= {}).ao = v), t("m3.rn.pAo"))),
      row("", check(!!r.passes?.albedo, (v) => ((r.passes ??= {}).albedo = v), t("m3.rn.pAlbedo"))),
      row("", check(!!r.passes?.emission, (v) => ((r.passes ??= {}).emission = v), t("m3.rn.pEmission"))),
      row("", check(!!r.passes?.mist, (v) => ((r.passes ??= {}).mist = v), t("m3.rn.pMist"))),
      ...passRenderRows(),
      h("div", { class: "s3-hint" }, t("m3.rn.passesNote")),
    ),
    layersSection(),
    section(
      t("m3.animation"),
      row(
        t("m3.frames"),
        num(E.s.start, (v) => (E.s.start = Math.round(v)), { step: 0.2, dec: 0, min: 0, max: 1e6 }),
        num(E.s.end, (v) => (E.s.end = Math.max(E.s.start, Math.round(v))), { step: 0.2, dec: 0, min: 0, max: 1e6 }),
      ),
      row(t("m3.fps"), choice(E.s.fps, [[24, "24"], [25, "25"], [30, "30"], [50, "50"], [60, "60"]], (v) => (E.s.fps = v))),
    ),
    h(
      "div",
      { class: "s3-renderbtns" },
      h("button", { class: "btn primary", onclick: () => renderActions.image() }, icon("camera", 13), t("m3.renderImage"), h("kbd", {}, "F12")),
      h("button", { class: "btn", onclick: () => renderActions.anim() }, icon("film", 13), t("m3.renderAnim"), h("kbd", {}, "Ctrl+F12")),
    ),
  ];
}

// ------------------------------------------------------------ physics and particles

const PHYS_DIGITS = { step: 0.01, dec: 2, min: 0, max: 1 };

function physicsTab(o: Obj3): HTMLElement[] {
  const out: HTMLElement[] = [];
  const act = (label: I18nKey, f: () => void, ic?: IconName) =>
    h(
      "button",
      {
        class: "btn btn-sm",
        onclick: () => {
          const b = snap();
          f();
          commit(b, t(label));
        },
      },
      ic ? icon(ic, 13) : null,
      t(label),
    );
  if (o.kind === "mesh") {
    const b = o.body;
    out.push(
      b
        ? section(
            t("m3.ph.body"),
            row(t("m3.type"), choice(b.type, [["active", t("m3.ph.active")], ["passive", t("m3.ph.passive")]], (v) => (b.type = v))),
            row(
              t("m3.ph.shape"),
              choice(b.shape, [
                ["box", t("m3.ph.box")],
                ["sphere", t("m3.ph.sphere")],
                ["capsule", t("m3.ph.capsule")],
                ["cylinder", t("m3.ph.cylinder")],
                ["hull", t("m3.ph.hull")],
                ["mesh", t("m3.ph.mesh")],
              ], (v) => (b.shape = v)),
            ),
            b.type === "active" ? row(t("m3.ph.mass"), num(b.mass, (v) => (b.mass = v), { step: 0.01, dec: 2, min: 0.001, max: 1e6, unit: " kg" })) : null,
            row(t("m3.ph.friction"), num(b.friction, (v) => (b.friction = v), { ...PHYS_DIGITS, max: 2 })),
            row(t("m3.ph.bounce"), num(b.bounce, (v) => (b.bounce = v), PHYS_DIGITS)),
            b.type === "active" ? row(t("m3.ph.damp"), num(b.damp, (v) => (b.damp = v), PHYS_DIGITS), num(b.angDamp, (v) => (b.angDamp = v), PHYS_DIGITS)) : null,
            h("div", { class: "s3-hint" }, t(b.type === "active" ? "m3.ph.activeNote" : "m3.ph.passiveNote")),
            h(
              "div",
              { class: "s3-presets" },
              act("m3.ph.removeBody", () => {
                // back to where the simulation started
                if (b.rest && b.type === "active") (o.pos = b.rest.pos.slice() as V3), (o.rot = b.rest.rot.slice() as V3);
                delete o.body;
              }, "x"),
            ),
          )
        : section(
            t("m3.ph.body"),
            h("div", { class: "s3-hint" }, t("m3.ph.bodyNote")),
            h(
              "div",
              { class: "s3-presets" },
              act("m3.ph.addActive", () => (o.body = { ...defaultBody("active"), rest: { pos: o.pos.slice() as V3, rot: o.rot.slice() as V3 } }), "physics"),
              act("m3.ph.addPassive", () => (o.body = { ...defaultBody("passive"), shape: "mesh" }), "boxes"),
            ),
          ),
    );
    const c = o.collision;
    out.push(
      section(
        t("m3.ph.collision"),
        row("", check(!!c, (v) => (v ? (o.collision = { bounce: 0.3, friction: 0.2, kill: false }) : delete o.collision), t("m3.ph.collisionOn"))),
        c ? row(t("m3.ph.bounce"), num(c.bounce, (v) => (c.bounce = v), PHYS_DIGITS)) : null,
        c ? row(t("m3.ph.friction"), num(c.friction, (v) => (c.friction = v), PHYS_DIGITS)) : null,
        c ? row("", check(c.kill, (v) => (c.kill = v), t("m3.ph.kill"))) : null,
      ),
    );
    out.push(clothSection(o, act));
    out.push(fractureSection(o));
  }
  if (o.kind === "empty") {
    const f = o.field;
    const types: [FieldType, string][] = [
      ["wind", t("m3.fd.wind")],
      ["force", t("m3.fd.force")],
      ["vortex", t("m3.fd.vortex")],
      ["turbulence", t("m3.fd.turbulence")],
      ["drag", t("m3.fd.drag")],
    ];
    out.push(
      f
        ? section(
            t("m3.fd.sec"),
            row(t("m3.type"), choice(f.type, types, (v) => (f.type = v))),
            row(t("m3.strength"), num(f.strength, (v) => (f.strength = v), { step: 0.05, dec: 2, min: -1000, max: 1000 })),
            row(t("m3.fd.radius"), num(f.radius, (v) => (f.radius = v), { step: 0.02, dec: 2, min: 0, max: 10000, unit: " m" })),
            f.type === "turbulence" ? row(t("m3.size"), num(f.size, (v) => (f.size = v), { step: 0.01, dec: 2, min: 0.01, max: 1000, unit: " m" })) : null,
            f.type === "turbulence" ? row(t("m3.pt.seed"), num(f.seed, (v) => (f.seed = Math.round(v)), { step: 0.1, dec: 0, min: 0, max: 99999 })) : null,
            h("div", { class: "s3-hint" }, t(`m3.fd.${f.type}Note` as I18nKey)),
            h("div", { class: "s3-presets" }, act("m3.fd.remove", () => delete o.field, "x")),
          )
        : section(t("m3.fd.sec"), h("div", { class: "s3-presets" }, ...types.map(([ty, l]) => h("button", { class: "btn btn-sm", onclick: () => { const b = snap(); o.field = defaultField(ty); commit(b, l); } }, l)))),
    );
    out.push(jointSection(o));
  }
  if (o.kind === "armature") out.push(ragdollSection(o));
  if (o.kind === "mesh") out.push(fluidSection(o));
  out.push(simSection());
  return out;
}

/** Cloth and soft bodies: the settings, and pinning the selected vertices (edit mode). */
function clothSection(o: Obj3, act: (label: I18nKey, f: () => void, ic?: IconName) => HTMLElement): HTMLElement {
  const c = o.cloth;
  if (!c)
    return section(
      t("m3.cl.sec"),
      h("div", { class: "s3-hint" }, t("m3.cl.note")),
      h("div", { class: "s3-presets" }, act("m3.cl.addCloth", () => (o.cloth = defaultCloth("cloth")), "waves"), act("m3.cl.addSoft", () => (o.cloth = defaultCloth("soft")), "circle")),
    );
  const unit = { step: 0.005, dec: 3, min: 0, max: 1 };
  const editing = E.mode === "edit" && E.active === o.id;
  const pins = c.pins ?? [];
  return section(
    t("m3.cl.sec"),
    row(t("m3.type"), choice(c.kind, [["cloth", t("m3.cl.addCloth")], ["soft", t("m3.cl.addSoft")]], (v) => (c.kind = v))),
    row(t("m3.cl.mass"), num(c.mass, (v) => (c.mass = v), { step: 0.001, dec: 3, min: 0.0001, max: 1000, unit: " kg" })),
    row(t("m3.cl.stretch"), num(c.stretch, (v) => (c.stretch = v), unit)),
    row(t("m3.cl.bend"), num(c.bend, (v) => (c.bend = v), unit)),
    c.kind === "soft" ? row(t("m3.cl.volume"), num(c.volume, (v) => (c.volume = v), unit)) : null,
    c.kind === "soft" ? row(t("m3.cl.shape"), num(c.shape, (v) => (c.shape = v), unit)) : null,
    c.kind === "soft" ? row(t("m3.cl.pressure"), num(c.pressure ?? 1, (v) => (c.pressure = v), { step: 0.005, dec: 2, min: 0.05, max: 10 })) : null,
    row(
      t("m3.cl.pinGroup"),
      choice(c.pinGroup ?? "", [["", t("m3.none")], ...groupKeys(o.mesh).map((k) => [k, k.slice(VG.length)] as [string, string])], (v) => (v ? (c.pinGroup = v) : delete c.pinGroup)),
    ),
    row(t("m3.cl.damp"), num(c.damp, (v) => (c.damp = v), { step: 0.01, dec: 2, min: 0, max: 100 })),
    row(t("m3.ph.friction"), num(c.friction, (v) => (c.friction = v), unit)),
    row(t("m3.cl.thick"), num(c.thick, (v) => (c.thick = v), { step: 0.001, dec: 3, min: 0.001, max: 10, unit: " m" })),
    row(t("m3.cl.gravity"), num(c.gravity, (v) => (c.gravity = v), { step: 0.01, dec: 2, min: -10, max: 10 })),
    row(t("m3.cl.quality"), num(c.quality, (v) => (c.quality = Math.round(v)), { step: 0.05, dec: 0, min: 1, max: 50 })),
    row("", check(c.self, (v) => (c.self = v), t("m3.cl.self"))),
    row("", check(!!c.couple, (v) => (c.couple = v), t("m3.cl.couple"))),
    c.couple ? h("div", { class: "s3-hint" }, t("m3.cl.coupleHint")) : null,
    h("div", { class: "s3-stat" }, t("m3.cl.pins", { n: pins.length })),
    editing
      ? h(
          "div",
          { class: "s3-presets" },
          act("m3.cl.pin", () => (c.pins = [...new Set([...pins, ...E.vsel])].sort((a, b) => a - b)), "lock"),
          act("m3.cl.unpin", () => (c.pins = pins.filter((i) => !E.vsel.has(i))), "unlock"),
        )
      : h("div", { class: "s3-hint" }, t("m3.cl.pinHint")),
    h("div", { class: "s3-hint" }, t("m3.cl.collHint")),
    h("div", { class: "s3-presets" }, act("m3.cl.remove", () => delete o.cloth, "x")),
  );
}

function simSection(): HTMLElement {
  const ph = (E.s.physics ??= defaultPhysics());
  const baked = bakedFrames();
  return section(
    t("m3.ph.sim"),
    row(t("m3.ph.gravity"), ...[0, 1, 2].map((i) => num(ph.gravity[i], (v) => (ph.gravity[i] = v), { step: 0.01, dec: 2, min: -1000, max: 1000 }, undefined, `ax${i}`))),
    row(t("m3.ph.substeps"), num(ph.substeps, (v) => (ph.substeps = Math.max(1, Math.round(v))), { step: 0.05, dec: 0, min: 1, max: 64 })),
    h("div", { class: "s3-stat" }, baked && baked[1] > baked[0] ? t("m3.ph.baked", { a: baked[0], b: baked[1] }) : t("m3.ph.notBaked")),
    // (a setting of this computer, not of the scene: no undo step)
    row("", h("label", { class: "s3-chk" }, h("input", { type: "checkbox", class: "chk", checked: aheadOn(), onchange: (e: Event) => setAheadOn((e.target as HTMLInputElement).checked) }), h("span", {}, t("m3.ph.ahead")))),
    h("div", { class: "s3-hint" }, t("m3.ph.aheadHint")),
    check(E.s.simDisk !== false, (v) => (E.s.simDisk = v), t("m3.ph.keepDisk")),
    h("div", { class: "s3-hint" }, t("m3.ph.keepDiskHint")),
    h(
      "div",
      { class: "s3-presets" },
      h("button", { class: "btn btn-sm", onclick: () => void physActions.bake() }, icon("physics", 13), t("m3.ph.bake")),
      h("button", { class: "btn btn-sm", onclick: () => physActions.clear() }, t("m3.ph.clearCache")),
    ),
    h("div", { class: "s3-hint" }, t("m3.ph.simNote")),
  );
}

export let physActions: { bake: () => Promise<void>; clear: () => void; nodes: () => void } = { bake: async () => {}, clear: () => {}, nodes: () => {} };
export const setPhysActions = (a: typeof physActions) => (physActions = a);

let partSel: string | null = null;

function particlesTab(o: Obj3): HTMLElement[] {
  const list = (o.parts ??= []);
  const cur = list.find((p) => p.id === partSel) ?? list[0];
  if (cur) partSel = cur.id;
  const add = (kind: ParticleSet["kind"]) => {
    const b = snap();
    const ps = defaultParticles(t(kind === "hair" ? "m3.pt.hair" : "m3.pt.particles"), kind);
    ps.start = E.s.start;
    ps.end = Math.min(E.s.end, E.s.start + 60);
    list.push(ps);
    partSel = ps.id;
    commit(b, t("m3.pt.add"));
  };
  const head = section(
    t("m3.pt.systems"),
    list.length
      ? h(
          "div",
          { class: "s3-glist" },
          ...list.map((p) =>
            h(
              "div",
              { class: `s3-gitem${p.id === cur?.id ? " on" : ""}`, onclick: () => ((partSel = p.id), changed("panels")) },
              icon(p.kind === "hair" ? "hair" : "particles", 13),
              h("span", { class: "s3-tname" }, p.name),
              h("span", { class: "s3-tsp" }),
              iconButton(p.on ? "eye" : "eyeOff", t("m3.visible"), (e) => {
                e.stopPropagation();
                const b = snap();
                p.on = !p.on;
                commit(b);
              }, "s3-tbtn"),
            ),
          ),
        )
      : h("div", { class: "s3-hint" }, t("m3.pt.none")),
    h(
      "div",
      { class: "s3-presets" },
      h("button", { class: "btn btn-sm", onclick: () => add("emit") }, icon("particles", 13), t("m3.pt.addEmit")),
      h("button", { class: "btn btn-sm", onclick: () => add("hair") }, icon("hair", 13), t("m3.pt.addHair")),
      cur
        ? h("button", {
            class: "btn btn-sm",
            onclick: () => {
              const b = snap();
              o.parts = list.filter((p) => p !== cur);
              partSel = null;
              commit(b, t("m3.pt.remove"));
            },
          }, icon("x", 13), t("m3.pt.remove"))
        : null,
    ),
  );
  if (!cur) return [head];
  const p = cur;
  const n = (k: keyof ParticleSet, opts: NumOpts, round = false) => num(p[k] as number, (v) => ((p[k] as number) = round ? Math.round(v) : v), opts);
  const common = [
    row(t("m3.name"), textIn(p.name, (v) => (p.name = v))),
    row(t("m3.pt.count"), n("count", { step: 1, dec: 0, min: 0, max: 200000 }, true)),
    row(t("m3.pt.seed"), n("seed", { step: 0.1, dec: 0, min: 0, max: 99999 }, true)),
    row(t("m3.pt.from"), choice(p.from, [["faces", t("m3.pt.faces")], ["verts", t("m3.pt.verts")], ...(p.kind === "emit" ? [["volume", t("m3.pt.volume")] as ["volume", string]] : [])], (v) => (p.from = v))),
    row("", check(p.showEmitter, (v) => (p.showEmitter = v), t("m3.pt.showEmitter"))),
  ];
  if (p.kind === "hair")
    return [
      head,
      section(
        t("m3.pt.hair"),
        ...common,
        row(t("m3.pt.length"), n("length", { step: 0.002, dec: 3, min: 0.001, max: 100, unit: " m" })),
        row(t("m3.pt.segs"), n("segs", { step: 0.05, dec: 0, min: 1, max: 32 }, true)),
        row(t("m3.pt.hairRand"), n("hairRand", PHYS_DIGITS)),
        row(t("m3.pt.droop"), n("droop", PHYS_DIGITS)),
        row(t("m3.pt.thick"), n("thick", { step: 0.0002, dec: 4, min: 0.0001, max: 1, unit: " m" })),
        row(t("m3.color"), color(p.color, (v) => (p.color = v))),
      ),
      hairDynSection(p),
    ];
  const meshes = E.s.objs.filter((x) => x.mesh && x.id !== o.id);
  return [
    head,
    section(
      t("m3.pt.emission"),
      ...common,
      row(t("m3.frames"), n("start", { step: 0.2, dec: 0, min: -1e5, max: 1e6 }, true), n("end", { step: 0.2, dec: 0, min: -1e5, max: 1e6 }, true)),
      row(t("m3.pt.life"), n("life", { step: 0.2, dec: 0, min: 1, max: 1e6 }), n("lifeRand", PHYS_DIGITS)),
    ),
    section(
      t("m3.pt.motion"),
      row(t("m3.pt.normal"), n("normal", { step: 0.02, dec: 2, min: -1000, max: 1000, unit: " m/s" })),
      row(t("m3.pt.rand"), n("rand", { step: 0.02, dec: 2, min: 0, max: 1000, unit: " m/s" })),
      row(t("m3.pt.vel"), ...[0, 1, 2].map((i) => num(p.vel[i], (v) => (p.vel[i] = v), { step: 0.02, dec: 2, min: -1000, max: 1000 }, undefined, `ax${i}`))),
      row(t("m3.pt.inherit"), n("inherit", { step: 0.01, dec: 2, min: -10, max: 10 })),
      row(t("m3.ph.gravity"), n("gravity", { step: 0.01, dec: 2, min: -10, max: 10 })),
      row(t("m3.pt.drag"), n("drag", { step: 0.01, dec: 2, min: 0, max: 100 })),
    ),
    section(
      t("m3.pt.look"),
      row(t("m3.pt.shape"), choice(p.look, [["sphere", t("m3.ph.sphere")], ["cube", t("m3.ph.box")], ["object", t("m3.pt.object")]], (v) => (p.look = v))),
      p.look === "object"
        ? row(t("m3.pt.object"), choice(p.inst ?? "", [["", t("m3.none")], ...meshes.map((x) => [x.id, x.name] as [string, string])], (v) => (p.inst = v || undefined)))
        : null,
      row(t("m3.size"), n("size", { step: 0.001, dec: 3, min: 0.0001, max: 100, unit: " m" }), n("sizeRand", PHYS_DIGITS)),
      row(t("m3.pt.spin"), n("spin", { step: 1, dec: 0, min: -100000, max: 100000, unit: "°/s" })),
      row("", check(p.align, (v) => (p.align = v), t("m3.pt.align"))),
      h("div", { class: "s3-hint" }, t("m3.pt.note")),
    ),
  ];
}

function textIn(value: string, apply: (v: string) => void): HTMLElement {
  const inp = stop(h("input", { class: "inp s3-textin1", value, spellcheck: false })) as HTMLInputElement;
  inp.addEventListener("change", () => {
    const b = snap();
    apply(inp.value);
    commit(b);
  });
  return inp;
}

export function buildProps(): HTMLElement & { render: () => void } {
  const tabs = h("div", { class: "s3-ptabs", role: "tablist" });
  const body = h("div", { class: "s3-pbody" });
  const el = h("div", { class: "s3-props" }, tabs, body) as unknown as HTMLElement & { render: () => void };
  let lastActive: string | null = null;
  el.render = () => {
    const o = activeObj();
    // picking another object shows its own settings (the world and render tabs stay while nothing new is picked)
    if (o && o.id !== lastActive && (tab === "world" || tab === "render")) tab = "object";
    // posing or editing bones shows the bones
    if (o?.arm && (E.mode === "pose" || E.mode === "edit") && o.id !== lastActive) tab = "data";
    lastActive = o?.id ?? null;
    const list: [Tab, IconName, I18nKey][] = [];
    if (o) list.push(["object", "square", "m3.tab.object"]);
    if (o) list.push(["cons", "link", "m3.tab.cons"]);
    if (o?.kind === "mesh") list.push(["mods", "wrench", "m3.tab.mods"], ["mat", "gem", "m3.tab.material"], ["data", o.text ? "type" : "grid3", "m3.tab.data"], ["parts", "particles", "m3.tab.particles"], ["phys", "physics", "m3.tab.physics"]);
    if (o?.gp) list.push(["data", "pencil", "m3.gp.title"]);
    if (o?.probe) list.push(["data", "sun", "m3.pr.title"]);
    if (o?.kind === "empty" || o?.kind === "armature") list.push(["phys", "physics", "m3.tab.physics"]);
    if (o?.kind === "armature") list.push(["data", "bone", "m3.tab.armature"]);
    if (o?.kind === "light") list.push(["data", "bulb", "m3.tab.light"]);
    if (o?.kind === "camera") list.push(["data", "camera", "m3.tab.camera"]);
    if (o) list.push(["anim", "clock", "m3.tab.anim"]);
    list.push(["world", "globe", "m3.tab.world"], ["render", "clapper", "m3.tab.render"]);
    if (!list.some(([id]) => id === tab)) tab = list[0][0];
    tabs.replaceChildren(
      ...list.map(([id, ic, label]) =>
        h("button", { class: `s3-ptab${id === tab ? " on" : ""}`, role: "tab", "aria-selected": id === tab, title: t(label), "aria-label": t(label), onclick: () => ((tab = id), el.render()) }, icon(ic, 15)),
      ),
    );
    const parts: HTMLElement[] =
      tab === "object" && o ? objectTab(o)
      : tab === "mods" && o ? modsTab(o)
      : tab === "cons" && o ? consTab(o)
      : tab === "mat" && o?.mat ? matTab(o)
      : tab === "data" && o?.light ? lightTab(o)
      : tab === "data" && o?.cam ? camTab(o)
      : tab === "data" && o?.arm ? armTab(o)
      : tab === "data" && o?.gp ? gpTab(o)
      : tab === "data" && o?.probe ? probeTab(o)
      : tab === "data" && o?.mesh ? meshTab(o)
      : tab === "parts" && o?.mesh ? particlesTab(o)
      : tab === "phys" && o ? physicsTab(o)
      : tab === "anim" && o ? animTab(o)
      : tab === "world" ? worldTab()
      : renderTab();
    const keep = body.scrollTop;
    body.replaceChildren(...parts);
    body.scrollTop = keep;
  };
  return el;
}

export const showPropsTab = (t2: Tab) => (tab = t2);

/** The panel's building blocks, for tabs written elsewhere (animui.ts). */
export const P = { num, row, section, check, choice, keyBtn, stop, colorInput: color, textIn, texSlot };
