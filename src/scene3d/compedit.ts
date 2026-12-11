// The compositor's panel: the node graph (the same editor as the material nodes) and beside it the picture the Viewer
// node gets, over a small quick render of the current frame (or the last full render). A click on the picture while an
// ID mask node is active picks the object under the pointer for it.
import { t } from "../i18n";
import { h, icon } from "../ui";
import { COMP_CATS, COMP_DEF, composite, compNeeds, defaultComp, idAt, newCompNode, type CompInputs } from "./comp";
import { buildGraphEditor, type GraphDef, type GraphHost } from "./nodeedit";
import { lastCompInputs, renderCompPreview, sceneAovNames } from "./render";
import { commit, E, snap } from "./state";
import { lightGroups } from "./npr";
import { assetOf, matKey } from "./crypto";

// the ID mask's choice: the scene's meshes or its collections
const target = COMP_DEF.get("idmask")!.params!.find((q) => q.id === "target")!;
target.pick = (n) => {
  const opts: [string, string][] =
    n.p.mode === "coll"
      ? (E.s.colls ?? []).map((c) => [c.id, c.name] as [string, string])
      : E.s.objs.filter((o) => o.kind === "mesh").map((o) => [o.id, n.p.mode === "material" ? `${o.name} · ${matKey(o)}` : n.p.mode === "asset" ? `${o.name} · ${assetOf(E.s, o).name}` : o.name] as [string, string]);
  // several picked (Shift+click on the picture): one choice for them all
  const cur = String(n.p.target ?? "");
  if (cur.includes(",")) {
    const names = cur.split(",").map((id) => opts.find((x) => x[0] === id)?.[1].split(" · ")[0] ?? "?");
    opts.unshift([cur, names.join(" + ")]);
  }
  return opts;
};

// the light group node's choice: the groups the lights (and the world) are in
COMP_DEF.get("lightgroup")!.params![0].pick = () => lightGroups(E.s).map((g) => [g, g] as [string, string]);
// the AOV node's choice: the names the materials give values for
COMP_DEF.get("aov")!.params![0].pick = () => sceneAovNames(E.s).map((g) => [g, g] as [string, string]);

export function buildCompEditor(close: () => void) {
  const cv = h("canvas", { class: "s3-cpcv" }) as HTMLCanvasElement;
  const note = h("div", { class: "s3-cpnote" });
  const busy = h("div", { class: "s3-cpbusy", hidden: true });
  const side = h("div", { class: "s3-cpside" }, h("div", { class: "s3-cppic" }, cv, busy), note);
  let inputs: CompInputs | null = null;
  let inputsKey = -1;
  let lastGraph = "";
  let running = false,
    again = false;
  let rendering = false;

  const graph = () => E.s.comp?.graph;
  /** The passes the graph wants that the inputs do not have. */
  const missing = () => {
    const g = graph();
    if (!g || !inputs) return true;
    const need = compNeeds(g);
    const has = (k: string) => (k === "ids" ? !!inputs!.ids : k.startsWith("lg:") ? !!inputs!.groups?.[k.slice(3)] : k === "plate" ? inputs!.plate !== undefined : !!(inputs as unknown as Record<string, unknown>)[k]);
    return [...need].some((k) => !has(k));
  };

  async function refresh() {
    if (rendering) return;
    rendering = true;
    busy.hidden = false;
    busy.textContent = t("m3.cp.rendering");
    try {
      const box = side.getBoundingClientRect();
      const job = { cancel: false, progress: (f: number) => (busy.textContent = `${t("m3.cp.rendering")} ${Math.round(f * 100)}%`) };
      inputs = await renderCompPreview(E.s, Math.max(320, Math.min(960, Math.round(Math.max(box.width, 320) * devicePixelRatio))), job);
      inputsKey = lastCompInputs()?.key ?? -1;
    } catch (e) {
      note.textContent = String((e as Error)?.message ?? e);
    } finally {
      rendering = false;
      busy.hidden = true;
    }
    redraw();
  }

  /** The viewer's picture again (once more after this one if something changed while it ran). */
  async function redraw() {
    if (running) return void (again = true);
    const g = graph();
    if (!g || !inputs) {
      const c = cv.getContext("2d")!;
      c.clearRect(0, 0, cv.width, cv.height);
      note.textContent = t(g ? "m3.cp.noFrame" : "m3.cp.off");
      return;
    }
    running = true;
    try {
      const pic = await composite(E.s, g, inputs, "viewer");
      cv.width = pic.width;
      cv.height = pic.height;
      const c = cv.getContext("2d")!;
      c.clearRect(0, 0, cv.width, cv.height);
      c.drawImage(pic, 0, 0);
      note.textContent = `${inputs.w}×${inputs.h} · ${t("m3.frame")} ${inputs.frame}${E.s.comp?.use ? "" : " · " + t("m3.cp.notUsed")}`;
    } catch (e) {
      note.textContent = String((e as Error)?.message ?? e);
    } finally {
      running = false;
    }
    if (again) {
      again = false;
      redraw();
    }
  }

  let queued = false;
  const live = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      redraw();
    });
  };

  cv.addEventListener("pointerdown", (e) => {
    const g = graph();
    const id = el.active();
    const n = g?.nodes.find((x) => x.id === id);
    if (!g || !n || n.type !== "idmask" || !inputs) return;
    const r = cv.getBoundingClientRect();
    // the picture is fitted inside the box (contain)
    const k = Math.min(r.width / cv.width, r.height / cv.height);
    const w = cv.width * k,
      hh = cv.height * k;
    const x = (e.clientX - r.left - (r.width - w) / 2) / w,
      y = (e.clientY - r.top - (r.height - hh) / 2) / hh;
    if (x < 0 || y < 0 || x > 1 || y > 1) return;
    const hit = idAt(inputs, x, y);
    if (!hit) return;
    let tgt = hit;
    if (n.p.mode === "coll") {
      const o = E.s.objs.find((x) => x.id === hit);
      tgt = o?.colls?.[0] ?? "";
      if (!tgt) return;
    }
    const b = snap();
    // Shift: added to the ones picked (or taken off again)
    if (e.shiftKey) {
      const list = String(n.p.target ?? "").split(",").filter(Boolean);
      const at = list.indexOf(tgt);
      if (at >= 0) list.splice(at, 1);
      else list.push(tgt);
      n.p.target = list.join(",");
    } else n.p.target = tgt;
    commit(b, t("m3.cp.pickTarget"));
    el.render();
    live();
  });

  const host: GraphHost = {
    defs: COMP_DEF as unknown as Map<string, GraphDef>,
    cats: COMP_CATS,
    graph,
    ensure: () => (E.s.comp ??= { use: true, graph: defaultComp() }).graph,
    make: newCompNode,
    title: () => t("m3.cp.title"),
    use: {
      label: "m3.cp.use",
      get: () => !!E.s.comp?.use,
      set: (on) => {
        if (E.s.comp) E.s.comp.use = on;
      },
    },
    empty: () => null,
    keep: new Set(["composite"]),
    srgb: true,
    live,
    key: () => "comp",
    bar: [
      h("button", { class: "btn btn-sm", title: t("m3.cp.refreshTip"), onclick: () => refresh() }, icon("rotateCw", 13), t("m3.cp.refresh")),
      (() => {
        const c = h("input", { type: "checkbox", class: "chk", checked: !!E.s.comp?.linear }) as HTMLInputElement;
        c.addEventListener("change", () => {
          const b = snap();
          (E.s.comp ??= { use: true, graph: defaultComp() }).linear = c.checked;
          commit(b, t("m3.cp.linear"));
          void refresh();
        });
        return h("label", { class: "s3-chk", title: t("m3.cp.linearTip") }, c, h("span", {}, t("m3.cp.linear")));
      })(),
    ],
    side,
    onActive: (id) => {
      const n = graph()?.nodes.find((x) => x.id === id);
      cv.classList.toggle("pick", n?.type === "idmask");
      cv.title = n?.type === "idmask" ? t("m3.cp.pickMany") : "";
    },
  };
  const el = buildGraphEditor(host, close);
  el.classList.add("s3-comp");
  const sync0 = el.sync;
  el.sync = () => {
    sync0();
    if (el.hidden) return;
    // a full render (F12) brought new inputs
    const li = lastCompInputs();
    if (li && li.key !== inputsKey && !rendering) {
      inputs = li.inputs;
      inputsKey = li.key;
      lastGraph = "";
    }
    const g = graph();
    const sig = g ? JSON.stringify(g) + (E.s.comp?.use ? 1 : 0) : "";
    if (sig === lastGraph) return;
    lastGraph = sig;
    if (g && (!inputs || missing())) void refresh();
    else live();
  };
  const render0 = el.render;
  el.render = () => {
    render0();
    lastGraph = "";
    el.sync();
  };
  return el;
}
