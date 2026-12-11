// The asset library: objects (with their children, animation and materials) and materials kept across projects,
// each with a small picture, to put into any scene again. It lives in one file in the app's data folder (in the
// browser preview: the browser's own storage). Also the collection commands of the menus.
import * as THREE from "three";
import { api, isTauri } from "../backend";
import { t } from "../i18n";
import { dialog, h, icon, showMenu, toast, type MenuItem } from "../ui";
import type { Track } from "./anim";
import { Builder } from "./build";
import { addTo, collMembers, deleteCollection, newCollection, removeFrom } from "./collections";
import { byId, childrenOf, emptyObj, meshObj, newId, primitiveMesh, uniqueName, type MatData, type Obj3, type Scene3 } from "./model";
import { changed, commit, E, nextRev, selObjs, snap } from "./state";
import { crowdSet, makeCrowd, walkCrowd, walkSet } from "./crowd";
import { P } from "./panels";

export interface Asset {
  id: string;
  name: string;
  kind: "objects" | "material";
  made: number;
  /** a small picture (PNG data URL) */
  thumb: string;
  objs?: Obj3[];
  tracks?: Track[];
  mat?: MatData;
}

const FILE = "asset-library.json";
const LOCAL = "nv.assets";
let cache: Asset[] | null = null;

async function libPath(): Promise<string | null> {
  if (!isTauri()) return null;
  const st = await api.status();
  return `${st.dataDir.replace(/[\\/]+$/, "")}/${FILE}`;
}

export async function loadAssets(): Promise<Asset[]> {
  if (cache) return cache;
  try {
    const p = await libPath();
    const text = p ? await api.readText(p).catch(() => "") : localStorage.getItem(LOCAL) ?? "";
    cache = text ? (JSON.parse(text) as Asset[]) : [];
  } catch {
    cache = [];
  }
  return cache;
}

async function saveAssets(list: Asset[]) {
  cache = list;
  const text = JSON.stringify(list);
  const p = await libPath();
  if (p) await api.writeText(p, text);
  else
    try {
      localStorage.setItem(LOCAL, text);
    } catch {
      throw new Error(t("m3.as.tooBig"));
    }
}

// ------------------------------------------------------------ pictures

let thumbGl: THREE.WebGLRenderer | null = null;

/** A small picture of some objects (or a material on a ball), lit evenly from the front. */
function thumbnail(s: Scene3, objs: Obj3[]): string {
  const size = 160;
  thumbGl ??= new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  const gl = thumbGl;
  gl.setSize(size, size, false);
  gl.toneMapping = THREE.AgXToneMapping;
  const sc = new THREE.Scene();
  const b = new Builder(sc);
  const ids = new Set(objs.map((o) => o.id));
  const part: Scene3 = { ...s, objs: objs.map((o) => (ids.has(o.parent ?? "") ? o : { ...o, parent: null })), plate: undefined };
  b.sync(part, { render: true, shading: "material", aspect: 1 });
  sc.updateMatrixWorld(true);
  const box = new THREE.Box3();
  sc.traverseVisible((o) => (o as THREE.Mesh).isMesh && box.expandByObject(o));
  if (box.isEmpty()) box.setFromCenterAndSize(new THREE.Vector3(), new THREE.Vector3(1, 1, 1));
  const sph = box.getBoundingSphere(new THREE.Sphere());
  const cam = new THREE.PerspectiveCamera(30, 1, 0.01, 1000);
  const dir = new THREE.Vector3(1, 0.7, 1.4).normalize();
  const r = Math.max(1e-3, sph.radius);
  cam.position.copy(sph.center).addScaledVector(dir, r / Math.sin((15 * Math.PI) / 180));
  cam.lookAt(sph.center);
  cam.near = r * 0.05;
  cam.far = r * 20;
  cam.updateProjectionMatrix();
  sc.add(new THREE.HemisphereLight(0xffffff, 0x404040, 1.6));
  const key = new THREE.DirectionalLight(0xffffff, 2.2);
  key.position.copy(sph.center).add(new THREE.Vector3(2, 4, 3).multiplyScalar(r));
  sc.add(key);
  gl.setClearColor(0x000000, 0);
  gl.render(sc, cam);
  const url = gl.domElement.toDataURL("image/png");
  b.sync({ ...part, objs: [] }, { render: true, shading: "material" });
  return url;
}

// ------------------------------------------------------------ keeping and putting back

/** The selected objects with everything under them (what an asset keeps). */
function withChildren(s: Scene3, roots: Obj3[]): Obj3[] {
  const out: Obj3[] = [];
  const seen = new Set<string>();
  const visit = (o: Obj3) => {
    if (seen.has(o.id)) return;
    seen.add(o.id);
    out.push(o);
    for (const c of childrenOf(s, o.id)) visit(c);
  };
  roots.forEach(visit);
  return out;
}

export async function addObjectsAsset(name: string) {
  const sel = selObjs();
  if (!sel.length) return toast(t("m3.as.selectFirst"), "error");
  const objs = withChildren(E.s, sel);
  const ids = new Set(objs.map((o) => o.id));
  const a: Asset = {
    id: newId(),
    name,
    kind: "objects",
    made: Date.now(),
    thumb: thumbnail(E.s, objs),
    objs: structuredClone(objs).map((o) => ({ ...o, colls: undefined, parent: ids.has(o.parent ?? "") ? o.parent : null })),
    tracks: structuredClone(E.s.tracks.filter((tr) => ids.has(tr.obj))),
  };
  const list = await loadAssets();
  await saveAssets([...list, a]);
  toast(t("m3.as.added", { name }));
}

export async function addMaterialAsset(o: Obj3) {
  if (!o.mat) return;
  const ball = meshObj(o.mat ? o.name : "", primitiveMesh("uvsphere"));
  ball.mat = structuredClone(o.mat);
  ball.smooth = 180;
  const a: Asset = { id: newId(), name: o.name, kind: "material", made: Date.now(), thumb: thumbnail(E.s, [ball]), mat: structuredClone(o.mat) };
  const list = await loadAssets();
  await saveAssets([...list, a]);
  toast(t("m3.as.added", { name: a.name }));
}

/** Puts an asset into the scene: its objects (new ids, references kept among them), or its material on the selection. */
export function useAsset(a: Asset) {
  const b = snap();
  if (a.kind === "material" && a.mat) {
    const meshes = selObjs().filter((o) => o.mesh);
    if (!meshes.length) return toast(t("m3.as.selectMesh"), "error");
    for (const o of meshes) {
      o.mat = structuredClone(a.mat);
      o.rev = nextRev();
    }
    commit(b, t("m3.as.use"));
    return;
  }
  const src = a.objs ?? [];
  const map = new Map(src.map((o) => [o.id, newId()]));
  const re = (id: string | null | undefined) => (id ? (map.get(id) ?? (byId(E.s, id) ? id : null)) : null);
  const made: Obj3[] = [];
  for (const o of src) {
    const c: Obj3 = structuredClone(o);
    c.id = map.get(o.id)!;
    c.name = uniqueName(E.s, o.name);
    c.parent = o.parent ? (map.get(o.parent) ?? null) : null;
    c.rev = nextRev();
    if (c.skin) c.skin = re(c.skin) ?? undefined;
    for (const m of c.mods ?? []) if ("target" in m && m.target && !m.target.startsWith("coll:")) m.target = re(m.target);
    for (const k of c.cons ?? []) k.target = re(k.target);
    for (const list of Object.values(c.bcons ?? {})) for (const k of list) k.target = re(k.target);
    for (const p of c.parts ?? []) if (p.inst) p.inst = re(p.inst) ?? undefined;
    for (const d of c.drivers ?? []) for (const v of d.vars) v.obj = re(v.obj);
    delete c.nla;
    E.s.objs.push(c);
    made.push(c);
  }
  for (const tr of a.tracks ?? []) {
    const id = map.get(tr.obj);
    if (id) E.s.tracks.push({ ...structuredClone(tr), obj: id });
  }
  const roots = made.filter((o) => !o.parent);
  E.sel = roots.map((o) => o.id);
  E.active = roots[0]?.id ?? null;
  commit(b, t("m3.as.use"));
}

// ------------------------------------------------------------ the library window

export async function libraryDialog() {
  let list = await loadAssets();
  let kind: Asset["kind"] = "objects";
  const grid = h("div", { class: "s3-as-grid" });
  const tabs = h("div", { class: "s3-seg" });
  const fill = () => {
    tabs.replaceChildren(
      ...(["objects", "material"] as const).map((k) =>
        h("button", { class: `s3-segb${k === kind ? " on" : ""}`, onclick: () => ((kind = k), fill()) }, t(k === "objects" ? "m3.as.objects" : "m3.as.materials")),
      ),
    );
    const mine = list.filter((a) => a.kind === kind).sort((x, y) => x.name.localeCompare(y.name));
    grid.replaceChildren(
      ...(mine.length
        ? mine.map((a) => {
            const card = h(
              "button",
              { class: "s3-as-card", title: t(a.kind === "material" ? "m3.as.useMatTip" : "m3.as.useTip"), onclick: () => (useAsset(a), d.close()) },
              h("img", { src: a.thumb, alt: "", draggable: false }),
              h("span", {}, a.name),
            );
            card.addEventListener("contextmenu", (e) => {
              e.preventDefault();
              const items: MenuItem[] = [
                {
                  label: t("m3.as.rename"),
                  run: () => {
                    const n = prompt(t("m3.as.rename"), a.name)?.trim();
                    if (!n) return;
                    a.name = n;
                    void saveAssets(list).then(fill);
                  },
                },
                {
                  label: t("m3.as.delete"),
                  run: () => {
                    list = list.filter((x) => x !== a);
                    void saveAssets(list).then(fill);
                  },
                },
              ];
              showMenu(e.clientX, e.clientY, items);
            });
            return card;
          })
        : [h("div", { class: "s3-hint" }, t("m3.as.empty"))]),
    );
  };
  const addBtn = h("button", {
    class: "btn",
    onclick: async () => {
      const o = E.s.objs.find((x) => x.id === E.active);
      try {
        if (kind === "material") {
          if (!o?.mat) return toast(t("m3.as.selectMesh"), "error");
          await addMaterialAsset(o);
        } else await addObjectsAsset(o?.name ?? t("m3.as.asset"));
      } catch (e) {
        toast(String(e instanceof Error ? e.message : e), "error");
      }
      list = await loadAssets();
      fill();
    },
  }, icon("plus", 13), t("m3.as.addSel"));
  fill();
  const d = dialog(t("m3.as.title"), h("div", { class: "s3-as" }, h("div", { class: "s3-as-bar" }, tabs, addBtn), grid, h("p", { class: "s3-hint" }, t("m3.as.note"))), [
    h("button", { class: "btn", onclick: () => d.close() }, t("dlg.close")),
  ]);
}

// ------------------------------------------------------------ collection commands

export function collectionMenu(): MenuItem[] {
  const sel = selObjs();
  const colls = E.s.colls ?? [];
  return [
    {
      label: t("m3.co.new"),
      shortcut: "Ctrl+G",
      disabled: !sel.length,
      run: () => newCollectionCmd(),
    },
    {
      label: t("m3.co.addTo"),
      disabled: !sel.length || !colls.length,
      sub: () =>
        colls.map((c) => ({
          label: c.name,
          run: () => {
            const b = snap();
            for (const o of sel) addTo(o, c.id);
            commit(b, t("m3.co.addTo"));
          },
        })),
    },
    {
      label: t("m3.co.removeAll"),
      disabled: !sel.some((o) => o.colls?.length),
      run: () => {
        const b = snap();
        for (const o of sel) delete o.colls;
        commit(b, t("m3.co.removeAll"));
      },
    },
    { sep: true },
    { label: t("m3.as.addSel"), disabled: !sel.length, run: () => void addObjectsAsset(E.s.objs.find((x) => x.id === E.active)?.name ?? t("m3.as.asset")).catch((e) => toast(String(e), "error")) },
  ];
}

export function newCollectionCmd() {
  const sel = selObjs();
  if (!sel.length) return;
  const b = snap();
  const c = newCollection(E.s, t("m3.co.name"), withChildren(E.s, sel));
  // its origin: where the first selected object stands, so instances sit where they are put
  c.origin = sel[0].pos.slice() as [number, number, number];
  commit(b, t("m3.co.new"));
  toast(t("m3.co.made", { name: c.name, n: collMembers(E.s, c.id).length }));
}

/** An empty showing a collection, at `at`. */
export function addInstance(id: string, at: [number, number, number]) {
  const c = E.s.colls?.find((x) => x.id === id);
  if (!c) return;
  const b = snap();
  const e = emptyObj(uniqueName(E.s, c.name));
  e.instOf = id;
  e.pos = at;
  E.s.objs.push(e);
  E.sel = [e.id];
  E.active = e.id;
  commit(b, t("m3.co.instance"));
}

/** An instance's time (a crowd: each at its own), its collection's loop, and filling the place around it with more. */
function crowdRows(o: Obj3): (HTMLElement | null)[] {
  const { row, num, check, choice, colorInput } = P;
  const c = E.s.colls?.find((x) => x.id === o.instOf);
  if (!c) return [];
  const cs = crowdSet;
  const repaint = () => changed("panels");
  const loop = c.loop;
  return [
    row(t("m3.cr.offset"), num(o.instOff ?? 0, (v) => (o.instOff = Math.round(v * 10) / 10 || undefined), { step: 0.1, dec: 1, min: -100000, max: 100000 })),
    row("", check(!!loop, (v) => (v ? (c.loop = [E.s.start, E.s.end]) : delete c.loop), t("m3.cr.loop"))),
    loop
      ? row(
          t("m3.cr.loopRange"),
          num(loop[0], (v) => (loop[0] = Math.round(v)), { step: 0.1, dec: 0, min: -100000, max: 100000 }),
          num(loop[1], (v) => (loop[1] = Math.round(v)), { step: 0.1, dec: 0, min: -100000, max: 100000 }),
        )
      : null,
    row(t("m3.cr.rate"), num(o.instRate ?? 1, (v) => (o.instRate = Math.abs(v - 1) < 1e-6 ? undefined : Math.max(0.05, Math.round(v * 100) / 100)), { step: 0.005, dec: 2, min: 0.05, max: 10 })),
    row(t("m3.cr.tint"), colorInput(o.instTint ?? "#ffffff", (v) => (o.instTint = v.toLowerCase() === "#ffffff" ? undefined : v))),
    h("div", { class: "s3-hint" }, t("m3.cr.note")),
    row(t("m3.cr.count"), num(cs.count, (v) => ((cs.count = Math.max(1, Math.min(10000, Math.round(v)))), repaint()), { step: 0.2, dec: 0, min: 1, max: 10000 })),
    row(t("m3.cr.spread"), num(cs.spread, (v) => ((cs.spread = Math.max(0.1, v)), repaint()), { step: 0.1, dec: 1, min: 0.1, max: 100000, unit: " m" })),
    row(t("m3.cr.offsets"), num(cs.offsets, (v) => ((cs.offsets = Math.max(0, Math.round(v))), repaint()), { step: 0.1, dec: 0, min: 0, max: 100000 })),
    row("", check(cs.turn, (v) => ((cs.turn = v), repaint()), t("m3.cr.turn"))),
    row(t("m3.cr.scaleVar"), num(cs.scaleVar ?? 0, (v) => ((cs.scaleVar = Math.max(0, Math.min(0.5, v))), repaint()), { step: 0.005, dec: 2, min: 0, max: 0.5 })),
    row(t("m3.cr.tintVar"), num(cs.tint ?? 0, (v) => ((cs.tint = Math.max(0, Math.min(1, v))), repaint()), { step: 0.005, dec: 2, min: 0, max: 1 })),
    row(t("m3.cr.rateVar"), num(cs.rateVar ?? 0, (v) => ((cs.rateVar = Math.max(0, Math.min(0.5, v))), repaint()), { step: 0.005, dec: 2, min: 0, max: 0.5 })),
    row(t("m3.pt.seed"), num(cs.seed, (v) => ((cs.seed = Math.round(v)), repaint()), { step: 0.1, dec: 0, min: 0, max: 99999 })),
    h(
      "div",
      { class: "s3-presets" },
      h("button", { class: "btn btn-sm", onclick: () => {
        const b = snap();
        const made = makeCrowd(E.s, o, cs);
        commit(b, t("m3.cr.make"));
        toast(t("m3.cr.made", { n: made.length }));
      } }, icon("boxes", 13), t("m3.cr.make")),
    ),
    ...walkRows(o),
  ];
}

/** Making the crowd walk: to a goal or along a path, round each other and the obstacles. */
function walkRows(o: Obj3): (HTMLElement | null)[] {
  const { row, num, choice } = P;
  const ws = walkSet;
  const repaint = () => changed("panels");
  if (ws.goal && !byId(E.s, ws.goal)) ws.goal = null;
  const goals = E.s.objs.filter((x) => !x.instOf && x.kind !== "camera" && x.id !== o.id);
  return [
    h("div", { class: "s3-subh" }, t("m3.cr.walk")),
    row(t("m3.cr.goal"), choice(ws.goal ?? "", [["", t("m3.none")], ...goals.map((x) => [x.id, x.name] as [string, string])], (v) => ((ws.goal = v || null), repaint()))),
    row(t("m3.cr.speed"), num(ws.speed, (v) => ((ws.speed = Math.max(0.05, v)), repaint()), { step: 0.01, dec: 2, min: 0.05, max: 50, unit: " m/s" })),
    row(t("m3.cr.speedVar"), num(ws.speedVar, (v) => ((ws.speedVar = Math.max(0, Math.min(0.9, v))), repaint()), { step: 0.005, dec: 2, min: 0, max: 0.9 })),
    row(t("m3.cr.space"), num(ws.space, (v) => ((ws.space = Math.max(0.05, v)), repaint()), { step: 0.01, dec: 2, min: 0.05, max: 10, unit: " m" })),
    row(
      t("m3.cr.frames"),
      num(ws.from, (v) => ((ws.from = Math.round(v)), repaint()), { step: 0.1, dec: 0, min: -100000, max: 100000 }),
      num(ws.to, (v) => ((ws.to = Math.round(v)), repaint()), { step: 0.1, dec: 0, min: -100000, max: 100000 }),
    ),
    h("div", { class: "s3-hint" }, t("m3.cr.walkNote")),
    h(
      "div",
      { class: "s3-presets" },
      h("button", { class: "btn btn-sm", disabled: !ws.goal, onclick: () => {
        // the selected copies of this collection, or (one selected) all of them
        const sel = selObjs().filter((x) => x.instOf === o.instOf);
        const crowd = sel.length > 1 ? sel : E.s.objs.filter((x) => x.instOf === o.instOf);
        const b = snap();
        const r = walkCrowd(E.s, crowd, ws);
        commit(b, t("m3.cr.walkGo"));
        toast(r.stride ? t("m3.cr.walked", { n: r.walked, s: (r.stride * E.s.fps).toFixed(2) }) : t("m3.cr.walkedNoStride", { n: r.walked }));
      } }, icon("route", 13), t("m3.cr.walkGo")),
    ),
  ];
}

/** The collections the object is in, all the scene's collections with their switches, and making instances. */
export function collectionsPanel(o: Obj3, row: (label: string, ...c: (HTMLElement | null)[]) => HTMLElement): HTMLElement[] {
  const colls = E.s.colls ?? [];
  const out: HTMLElement[] = [];
  for (const c of colls) {
    const inIt = !!o.colls?.includes(c.id);
    const n = collMembers(E.s, c.id).length;
    const name = h("input", { class: "inp s3-cl-name", value: c.name, spellcheck: false, title: t("m3.co.count", { n }) }) as HTMLInputElement;
    name.addEventListener("keydown", (e) => e.stopPropagation());
    name.addEventListener("change", () => {
      const v = name.value.trim();
      if (!v) return;
      const b = snap();
      c.name = v;
      commit(b, t("m3.rename"));
    });
    const tog = (on: boolean, ic: Parameters<typeof icon>[0], tip: string, set: (v: boolean) => void) =>
      h("button", { class: `s3-ib s3-cl-tog${on ? " on" : ""}`, title: tip, "aria-pressed": on, onclick: () => {
        const b = snap();
        set(!on);
        commit(b, tip);
      } }, icon(ic, 13));
    const member = h("input", { type: "checkbox", class: "chk", checked: inIt, title: t("m3.co.memberTip") }) as HTMLInputElement;
    member.addEventListener("change", () => {
      const b = snap();
      if (member.checked) addTo(o, c.id);
      else removeFrom(o, c.id);
      o.rev = nextRev();
      commit(b, t("m3.co.member"));
    });
    out.push(
      h(
        "div",
        { class: "s3-cl-row" },
        member,
        name,
        tog(c.show, "eye", t("m3.co.show"), (v) => (c.show = v)),
        tog(c.render, "camera", t("m3.co.render"), (v) => (c.render = v)),
        h("button", { class: "s3-ib", title: t("m3.co.instanceTip"), onclick: () => addInstance(c.id, [0, 0, 0]) }, icon("boxes", 13)),
        h("button", { class: "s3-ib", title: t("m3.co.delete"), onclick: () => {
          const b = snap();
          deleteCollection(E.s, c.id);
          commit(b, t("m3.co.delete"));
        } }, icon("x", 13)),
      ),
    );
  }
  if (o.instOf) {
    const opts = colls.map((c) => h("option", { value: c.id, selected: c.id === o.instOf }, c.name));
    const s = h("select", { class: "sel s3-sel" }, ...opts) as HTMLSelectElement;
    s.addEventListener("change", () => {
      const b = snap();
      o.instOf = s.value;
      commit(b, t("m3.co.instance"));
    });
    out.push(row(t("m3.co.shows"), s));
    for (const el of crowdRows(o)) if (el) out.push(el);
  }
  out.push(
    h("div", { class: "s3-presets" }, h("button", { class: "btn btn-sm", onclick: () => newCollectionCmd() }, icon("plus", 13), t("m3.co.new"))),
    h("div", { class: "s3-hint" }, t(colls.length ? "m3.co.hint" : "m3.co.none")),
  );
  return out;
}
