// Node graph editors: a panel under the 3D view showing a node graph. The material editor shows the active object's
// material; the compositor (comp.ts) uses the same editor for the scene's after-render graph. Nodes are moved by
// their title (Shift adds to the selection), joined by dragging from an output dot to an input dot (dragging a joined
// input takes its link off), and added from Shift+A or a right click. X deletes, Shift+D duplicates, Home fits
// everything in. The background pans with a drag (left or middle button) and zooms with the wheel.
import { open } from "@tauri-apps/plugin-dialog";
import { keyName } from "../keymap";
import { t, type I18nKey } from "../i18n";
import { h, icon, iconButton, scrub, showMenu, type MenuItem } from "../ui";
import type { Obj3 } from "./model";
import { curveAt, graphFromMat, hexToLin, linToHex, NODE_DEF, newNode, type CurvePts, type GNode, type NodeGraph, type ParamDef, type RampStop, type SockDef, type SockT } from "./nodes";
import { activeObj, changed, commit, snap } from "./state";
import { texSlot } from "./panels";

const SOCK_COLOR: Record<SockT, string> = { float: "#a1a1a1", color: "#c7c729", vec: "#6f6fd8" };

/** What a node editor needs to know about its node types (material nodes and compositor nodes both fit). */
export interface GraphDef {
  type: string;
  cat: string;
  label: I18nKey;
  ins: SockDef[];
  outs: { id: string; label: I18nKey; t: SockT }[];
  params?: ParamDef[];
  width?: number;
}

/** Where an editor's graph lives and how it is made. */
export interface GraphHost {
  defs: Map<string, GraphDef>;
  cats: [string, I18nKey][];
  /** the graph shown (undefined: none yet) */
  graph(): NodeGraph | undefined;
  /** makes the graph when there is none (inside an undo step); null when there is nothing to hold one */
  ensure(): NodeGraph | null;
  /** a new node of a type */
  make(type: string, x: number, y: number): GNode;
  title(): string;
  /** the "use nodes" switch */
  use: { label: I18nKey; get(): boolean; set(on: boolean): void } | null;
  /** shown instead of the graph when there is nothing to show (null: the graph, or the button making one) */
  empty(): string | null;
  /** node types that cannot be deleted or duplicated */
  keep: Set<string>;
  /** colours are display colours (compositor) rather than linear ones (materials) */
  srgb?: boolean;
  /** a change of a value while dragging (the result is drawn again) */
  live(): void;
  /** a key telling when the graph's owner changed (the panel is built again) */
  key(): string;
  /** more on the bar (after the add button) */
  bar?: HTMLElement[];
  /** beside the graph (the compositor's picture) */
  side?: HTMLElement;
  /** the active node changed */
  onActive?(id: string | null): void;
}

let hovered = false;
export const nodesHover = () => hovered;

const hexToSrgb = (s: string) => {
  const n = parseInt(s.replace("#", "").padEnd(6, "0").slice(0, 6), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
};
const srgbToHex = (v: number[]) => "#" + v.slice(0, 3).map((x) => Math.round(Math.max(0, Math.min(1, x)) * 255).toString(16).padStart(2, "0")).join("");

export function buildGraphEditor(host: GraphHost, close: () => void): HTMLElement & { render: () => void; sync: () => void; active: () => string | null } {
  const D = host.defs;
  const toLin = host.srgb ? hexToSrgb : hexToLin;
  const toHex = host.srgb ? srgbToHex : linToHex;
  let view = { x: 40, y: 30, z: 1 };
  const sel = new Set<string>();
  let activeId: string | null = null;
  const setActive = (id: string | null) => {
    if (activeId === id) return;
    activeId = id;
    host.onActive?.(id);
  };
  const links = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  links.classList.add("s3-nlinks");
  const cont = h("div", { class: "s3-ncont" });
  const wrap = h("div", { class: "s3-nwrap", tabIndex: 0 }, links, cont);
  const title = h("span", { class: "s3-uvtitle" });
  const useBox = h("input", { type: "checkbox", class: "chk" }) as HTMLInputElement;
  const bar = h(
    "div",
    { class: "s3-uvbar s3-nbar" },
    icon("nodes", 14),
    title,
    host.use ? h("label", { class: "s3-chk" }, useBox, h("span", {}, t(host.use.label))) : null,
    h("button", { class: "btn btn-sm", onclick: (e: MouseEvent) => addMenu(e.clientX, e.clientY) }, icon("plus", 13), t("m3.add")),
    ...(host.bar ?? []),
    h("span", { class: "s3-sp" }),
    iconButton("focus", `${t("m3.nd.fit")} (Home)`, () => fit(), "s3-tlb"),
    iconButton("x", t("m3.nd.close"), close, "s3-tlb"),
  );
  const body = host.side ? h("div", { class: "s3-nsplit" }, wrap, host.side) : wrap;
  const el = h("div", { class: "s3-nodes" }, bar, body) as unknown as HTMLElement & { render: () => void; sync: () => void; active: () => string | null };
  el.active = () => activeId;
  const sockEls = new Map<string, HTMLElement>();
  let lastSig = "";
  let lastGraph: NodeGraph | null = null;
  let drag: { x: number; y: number; temp?: SVGPathElement; from?: { node: string; out: string } } | null = null;

  useBox.addEventListener("change", () => {
    if (!host.use) return;
    const b = snap();
    if (!host.ensure()) return;
    host.use.set(useBox.checked);
    commit(b, t(host.use.label));
    el.render();
  });

  const graph = () => host.graph();
  const toGraph = (cx: number, cy: number) => {
    const r = wrap.getBoundingClientRect();
    return { x: (cx - r.left - view.x) / view.z, y: (cy - r.top - view.y) / view.z };
  };
  const applyView = () => {
    cont.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.z})`;
    // zoomed out, the sockets grow (and their hit area more) so they stay easy to catch
    const sk = Math.max(1, 0.8 / view.z);
    cont.style.setProperty("--sk", String(sk));
    // about 10 screen pixels around the socket's centre
    cont.style.setProperty("--skhit", `${Math.max(3, 10 / (sk * view.z) - 5)}px`);
    drawLinks();
  };

  const sockPos = (key: string) => {
    const s = sockEls.get(key);
    if (!s) return null;
    const r = s.getBoundingClientRect(),
      w = wrap.getBoundingClientRect();
    return { x: r.left + r.width / 2 - w.left, y: r.top + r.height / 2 - w.top };
  };
  const curve = (a: { x: number; y: number }, b: { x: number; y: number }) => {
    const dx = Math.max(30, Math.abs(b.x - a.x) * 0.5);
    return `M${a.x},${a.y} C${a.x + dx},${a.y} ${b.x - dx},${b.y} ${b.x},${b.y}`;
  };
  function drawLinks() {
    const g = graph();
    links.replaceChildren();
    if (!g) return;
    for (const l of g.links) {
      const a = sockPos(`o:${l.a}:${l.out}`),
        b = sockPos(`i:${l.b}:${l.in}`);
      if (!a || !b) continue;
      const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
      p.setAttribute("d", curve(a, b));
      const src = g.nodes.find((n) => n.id === l.a);
      const t0 = src && D.get(src.type)?.outs.find((o) => o.id === l.out)?.t;
      p.setAttribute("stroke", t0 ? SOCK_COLOR[t0] : "#999");
      links.append(p);
    }
    if (drag?.temp) links.append(drag.temp);
  }

  const commitGraph = (label: I18nKey, f: (g: NodeGraph) => void) => {
    const g = graph();
    if (!g) return;
    const b = snap();
    f(g);
    commit(b, t(label));
    el.render();
  };

  function addMenu(cx: number, cy: number) {
    const at = toGraph(cx, cy);
    const items: MenuItem[] = host.cats.map(([cat, label]) => ({
      label: t(label),
      sub: () =>
        [...D.values()]
          .filter((d) => d.cat === cat)
          .map((d) => ({
            label: t(d.label),
            run: () => {
              const b = snap();
              const g = host.ensure();
              if (!g) return;
              host.use?.set(true);
              const n = host.make(d.type, at.x, at.y);
              g.nodes.push(n);
              sel.clear();
              sel.add(n.id);
              setActive(n.id);
              commit(b, t("m3.nd.addNode"));
              el.render();
            },
          })),
    }));
    showMenu(cx, cy, items);
  }

  /** An inline value for an unlinked input or a setting. */
  const valueCtl = (n: GNode, id: string, kind: SockT | "float", opts: { min?: number; max?: number }) => {
    let before: ReturnType<typeof snap> | null = null;
    const live = () => host.live();
    if (kind === "color") {
      const v = (n.p[id] as number[]) ?? [0.8, 0.8, 0.8];
      const inp = h("input", { type: "color", class: "s3-color", value: toHex(v) }) as HTMLInputElement;
      inp.addEventListener("input", () => {
        before ??= snap();
        n.p[id] = [...toLin(inp.value), v[3] ?? 1];
        live();
      });
      inp.addEventListener("change", () => {
        if (before) commit(before);
        before = null;
      });
      return inp;
    }
    const one = (get: () => number, set: (x: number) => void) =>
      scrub({
        value: get(),
        step: Math.max(0.001, ((opts.max ?? 1) - (opts.min ?? 0)) / 200),
        decimals: 3,
        min: opts.min,
        max: opts.max !== undefined && opts.max > 100 ? undefined : opts.max,
        onStart: () => (before = snap()),
        onInput: (x) => {
          before ??= snap();
          set(x);
          live();
        },
        onEnd: () => {
          if (before) commit(before);
          before = null;
        },
      });
    if (kind === "vec") {
      const v = (n.p[id] as number[]) ?? [0, 0, 0];
      n.p[id] = v;
      return h("div", { class: "s3-nvec" }, ...[0, 1, 2].map((i) => one(() => v[i], (x) => (v[i] = x))));
    }
    return one(
      () => Number(n.p[id] ?? 0),
      (x) => (n.p[id] = x),
    );
  };

  const rampCtl = (n: GNode, id: string) => {
    const stops = n.p[id] as RampStop[];
    let cur = 0;
    const cv = h("canvas", { class: "s3-nramp", width: 170, height: 18 }) as HTMLCanvasElement;
    const col = h("input", { type: "color", class: "s3-color" }) as HTMLInputElement;
    const draw = () => {
      const g = cv.getContext("2d")!;
      const sorted = stops.slice().sort((a, b) => a.t - b.t);
      const gr = g.createLinearGradient(0, 0, cv.width, 0);
      for (const s of sorted) gr.addColorStop(Math.max(0, Math.min(1, s.t)), toHex(s.c));
      g.fillStyle = gr;
      g.fillRect(0, 0, cv.width, cv.height);
      stops.forEach((s, i) => {
        const x = s.t * cv.width;
        g.fillStyle = i === cur ? "#fff" : "#222";
        g.fillRect(x - 2, 0, 4, cv.height);
      });
      col.value = toHex(stops[cur]?.c ?? [0, 0, 0]);
    };
    let before: ReturnType<typeof snap> | null = null;
    cv.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      const r = cv.getBoundingClientRect();
      const x = (e.clientX - r.left) / r.width;
      let best = -1,
        bd = 0.04;
      stops.forEach((s, i) => Math.abs(s.t - x) < bd && ((bd = Math.abs(s.t - x)), (best = i)));
      before = snap();
      if (best < 0) {
        // a new stop with the colour already there
        const sorted = stops.slice().sort((a, b) => a.t - b.t);
        const nb = sorted.find((s) => s.t >= x) ?? sorted[sorted.length - 1];
        stops.push({ t: x, c: nb.c.slice() });
        best = stops.length - 1;
      }
      cur = best;
      cv.setPointerCapture(e.pointerId);
      const move = (ev: PointerEvent) => {
        stops[cur].t = Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width));
        draw();
        host.live();
      };
      const up = () => {
        cv.removeEventListener("pointermove", move);
        if (before) commit(before);
        before = null;
        lastSig = "";
        el.render();
      };
      cv.addEventListener("pointermove", move);
      cv.addEventListener("pointerup", up, { once: true });
      draw();
      host.live();
    });
    col.addEventListener("input", () => {
      before ??= snap();
      if (stops[cur]) stops[cur].c = [...toLin(col.value), stops[cur].c[3] ?? 1];
      draw();
      host.live();
    });
    col.addEventListener("change", () => {
      if (before) commit(before);
      before = null;
    });
    const del = iconButton("x", t("m3.nd.removeStop"), () => {
      if (stops.length <= 1) return;
      const b = snap();
      stops.splice(cur, 1);
      cur = 0;
      commit(b);
      lastSig = "";
      el.render();
    }, "s3-ib");
    requestAnimationFrame(draw);
    return h("div", { class: "s3-nrampw" }, cv, h("div", { class: "s3-nrow" }, col, del));
  };

  /** RGB curves: a combined curve and one per channel; a click adds a point, dragging moves it, off the box removes it. */
  const curveCtl = (n: GNode, id: string) => {
    const cp = n.p[id] as unknown as CurvePts;
    let ch: keyof CurvePts = "c";
    const W = 170,
      H = 120;
    const cv = h("canvas", { class: "s3-ncurve", width: W, height: H }) as HTMLCanvasElement;
    const tabs = h("div", { class: "s3-ncurvet" });
    const COL: Record<keyof CurvePts, string> = { c: "#ddd", r: "#e05050", g: "#50c050", b: "#5080ff" };
    const draw = () => {
      const g = cv.getContext("2d")!;
      g.fillStyle = "#1b1b1b";
      g.fillRect(0, 0, W, H);
      g.strokeStyle = "#333";
      g.lineWidth = 1;
      for (let i = 1; i < 4; i++) {
        g.beginPath();
        g.moveTo((i * W) / 4, 0);
        g.lineTo((i * W) / 4, H);
        g.moveTo(0, (i * H) / 4);
        g.lineTo(W, (i * H) / 4);
        g.stroke();
      }
      for (const k of ["c", "r", "g", "b"] as const) {
        if (k !== ch && cp[k].length === 2 && cp[k][0][1] === 0 && cp[k][1][1] === 1) continue;
        g.strokeStyle = COL[k];
        g.globalAlpha = k === ch ? 1 : 0.35;
        g.lineWidth = k === ch ? 1.5 : 1;
        g.beginPath();
        for (let x = 0; x <= W; x++) {
          const y = curveAt(cp[k], x / W);
          x ? g.lineTo(x, H - y * H) : g.moveTo(x, H - y * H);
        }
        g.stroke();
      }
      g.globalAlpha = 1;
      g.fillStyle = "#fff";
      for (const [x, y] of cp[ch]) g.fillRect(x * W - 3, H - y * H - 3, 6, 6);
    };
    const setTabs = () =>
      tabs.replaceChildren(
        ...(["c", "r", "g", "b"] as const).map((k) =>
          h("button", { class: `s3-ncurveb${k === ch ? " on" : ""}`, style: `color:${COL[k]}`, onclick: () => ((ch = k), setTabs(), draw()) }, k === "c" ? "C" : k.toUpperCase()),
        ),
      );
    setTabs();
    cv.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      const r = cv.getBoundingClientRect();
      const pos = (ev: PointerEvent) => [Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)), Math.max(0, Math.min(1, 1 - (ev.clientY - r.top) / r.height))];
      const [x, y] = pos(e);
      const pts = cp[ch];
      let best = -1,
        bd = 0.06;
      pts.forEach((p, i) => {
        const d = Math.hypot(p[0] - x, p[1] - y);
        if (d < bd) (bd = d), (best = i);
      });
      const b = snap();
      if (best < 0) {
        pts.push([x, y]);
        best = pts.length - 1;
      }
      let gone = false;
      cv.setPointerCapture(e.pointerId);
      const move = (ev: PointerEvent) => {
        const out = ev.clientX < r.left - 12 || ev.clientX > r.right + 12 || ev.clientY < r.top - 12 || ev.clientY > r.bottom + 12;
        if (out && pts.length > 2) {
          if (!gone) pts.splice(best, 1), (gone = true);
        } else {
          if (gone) pts.splice(best, 0, [0, 0]), (gone = false);
          pts[best] = pos(ev);
        }
        draw();
        host.live();
      };
      const up = () => {
        cv.removeEventListener("pointermove", move);
        commit(b, t("m3.nd.setting"));
      };
      cv.addEventListener("pointermove", move);
      cv.addEventListener("pointerup", up, { once: true });
      draw();
      host.live();
    });
    requestAnimationFrame(draw);
    return h("div", { class: "s3-nrampw" }, tabs, cv);
  };

  /** A file (a LUT): its name and a button choosing it. */
  const fileCtl = (n: GNode, q: ParamDef) => {
    const v = String(n.p[q.id] ?? "");
    const name = v ? v.split(/[\\/]/).pop()! : t("m3.none");
    return h(
      "div",
      { class: "s3-nrow" },
      h("span", { class: "s3-texname", title: name }, name),
      iconButton("open", t("m3.chooseFile"), async () => {
        const p = await open({ multiple: false, filters: [{ name: t(q.label), extensions: q.ext ?? ["*"] }] });
        if (typeof p !== "string") return;
        commitGraph("m3.nd.setting", () => (n.p[q.id] = p));
      }, "s3-ib"),
      v ? iconButton("x", t("m3.clear"), () => commitGraph("m3.nd.setting", () => (n.p[q.id] = "")), "s3-ib") : null,
    );
  };

  const nodeEl = (g: NodeGraph, n: GNode) => {
    const d = D.get(n.type);
    if (!d) return h("div");
    const linked = new Set(g.links.filter((l) => l.b === n.id).map((l) => l.in));
    const head = h("div", { class: `s3-nhead cat-${d.cat}` }, t(d.label));
    const box = h("div", { class: `s3-node${sel.has(n.id) ? " on" : ""}`, style: `left:${n.x}px;top:${n.y}px;width:${d.width ?? 160}px` }, head);
    for (const o of d.outs) {
      const dot = h("span", { class: "s3-sock out", style: `background:${SOCK_COLOR[o.t]}` });
      sockEls.set(`o:${n.id}:${o.id}`, dot);
      dot.addEventListener("pointerdown", (e) => {
        e.stopPropagation();
        startLink(e, { node: n.id, out: o.id });
      });
      box.append(h("div", { class: "s3-nrow out" }, h("span", { class: "s3-nlab" }, t(o.label)), dot));
    }
    for (const q of d.params ?? []) {
      if (q.when && !q.when[1].includes(String(n.p[q.when[0]]))) continue;
      if (q.kind === "enum" || q.kind === "pick") {
        const opts: [string, string][] = q.kind === "pick" ? [["", t("m3.none")], ...(q.pick?.(n) ?? [])] : (q.opts ?? []).map(([v, l]) => [v, t(l)]);
        const s = h("select", { class: "sel s3-sel" }, ...opts.map(([v, l]) => h("option", { value: v, selected: n.p[q.id] === v }, l))) as HTMLSelectElement;
        s.addEventListener("pointerdown", (e) => e.stopPropagation());
        s.addEventListener("change", () => commitGraph("m3.nd.setting", () => (n.p[q.id] = s.value)));
        box.append(h("div", { class: "s3-nrow" }, q.kind === "pick" ? h("span", { class: "s3-nlab s3-nlabfix" }, t(q.label)) : null, s));
      } else if (q.kind === "check") {
        const c = h("input", { type: "checkbox", class: "chk", checked: !!n.p[q.id] }) as HTMLInputElement;
        c.addEventListener("change", () => commitGraph("m3.nd.setting", () => (n.p[q.id] = c.checked ? 1 : 0)));
        box.append(h("label", { class: "s3-nrow s3-chk" }, c, h("span", {}, t(q.label))));
      } else if (q.kind === "image") {
        const slot = texSlot("", (n.p[q.id] as string) || undefined, (v) => ((n.p[q.id] = v ?? ""), (lastSig = "")));
        slot.addEventListener("pointerdown", (e) => e.stopPropagation());
        box.append(slot);
      } else if (q.kind === "ramp") box.append(rampCtl(n, q.id));
      else if (q.kind === "curve") box.append(curveCtl(n, q.id));
      else if (q.kind === "file") box.append(fileCtl(n, q));
      else if (q.kind === "text") {
        const inp = h("input", { class: "inp s3-ntext", value: String(n.p[q.id] ?? ""), spellcheck: false, title: t(q.label) }) as HTMLInputElement;
        inp.addEventListener("pointerdown", (e) => e.stopPropagation());
        inp.addEventListener("keydown", (e) => e.stopPropagation());
        inp.addEventListener("change", () => commitGraph("m3.nd.setting", () => (n.p[q.id] = inp.value.trim())));
        box.append(h("div", { class: "s3-nrow" }, h("span", { class: "s3-nlab s3-nlabfix" }, t(q.label)), inp));
      }
      else if (q.kind === "color") box.append(h("div", { class: "s3-nrow" }, h("span", { class: "s3-nlab" }, t(q.label)), valueCtl(n, q.id, "color", {})));
      else if (q.kind === "float")
        box.append(h("div", { class: "s3-nrow" }, h("span", { class: "s3-nlab" }, t(q.label)), h("span", { class: "s3-nval" }, valueCtl(n, q.id, "float", { min: q.min ?? 0, max: q.max ?? (q.id === "ior" ? 3 : 1) }))));
    }
    for (const s of d.ins) {
      const dot = h("span", { class: "s3-sock in", style: `background:${SOCK_COLOR[s.t]}` });
      sockEls.set(`i:${n.id}:${s.id}`, dot);
      dot.addEventListener("pointerdown", (e) => {
        e.stopPropagation();
        // a joined input: take the link off and carry it from its source
        const l = g.links.find((x) => x.b === n.id && x.in === s.id);
        if (!l) return;
        const b = snap();
        g.links = g.links.filter((x) => x !== l);
        pendingUndo = b;
        startLink(e, { node: l.a, out: l.out });
        drawLinks();
      });
      dot.dataset.in = `${n.id}:${s.id}`;
      const showVal = !linked.has(s.id) && !s.coord && !s.hidden;
      box.append(
        h(
          "div",
          { class: "s3-nrow in" },
          dot,
          h("span", { class: "s3-nlab" }, t(s.label)),
          showVal ? h("span", { class: "s3-nval" }, valueCtl(n, s.id, s.t, { min: s.min, max: s.max })) : null,
        ),
      );
    }
    head.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      wrap.focus({ preventScroll: true });
      if (e.shiftKey) sel.has(n.id) ? sel.delete(n.id) : sel.add(n.id);
      else if (!sel.has(n.id)) (sel.clear(), sel.add(n.id));
      setActive(sel.has(n.id) ? n.id : null);
      for (const x of cont.children) x.classList.toggle("on", sel.has((x as HTMLElement).dataset.id ?? ""));
      const start = new Map(g.nodes.filter((x) => sel.has(x.id)).map((x) => [x.id, { x: x.x, y: x.y }]));
      const x0 = e.clientX,
        y0 = e.clientY;
      let b: ReturnType<typeof snap> | null = null;
      head.setPointerCapture(e.pointerId);
      const move = (ev: PointerEvent) => {
        if (!b && Math.hypot(ev.clientX - x0, ev.clientY - y0) > 3) b = snap();
        if (!b) return;
        for (const x of g.nodes) {
          const s0 = start.get(x.id);
          if (!s0) continue;
          x.x = Math.round(s0.x + (ev.clientX - x0) / view.z);
          x.y = Math.round(s0.y + (ev.clientY - y0) / view.z);
          const elx = cont.querySelector<HTMLElement>(`[data-id="${x.id}"]`);
          if (elx) (elx.style.left = `${x.x}px`), (elx.style.top = `${x.y}px`);
        }
        drawLinks();
      };
      const up = () => {
        head.removeEventListener("pointermove", move);
        if (b) commit(b, t("m3.nd.moveNodes"));
      };
      head.addEventListener("pointermove", move);
      head.addEventListener("pointerup", up, { once: true });
    });
    box.dataset.id = n.id;
    // values and pickers inside a node do not pan the view
    box.addEventListener("pointerdown", (e) => e.stopPropagation());
    return box;
  };

  let pendingUndo: ReturnType<typeof snap> | null = null;
  function startLink(e: PointerEvent, from: { node: string; out: string }) {
    const r = wrap.getBoundingClientRect();
    const temp = document.createElementNS("http://www.w3.org/2000/svg", "path");
    temp.classList.add("temp");
    drag = { x: e.clientX, y: e.clientY, temp, from };
    const a = () => sockPos(`o:${from.node}:${from.out}`);
    const move = (ev: PointerEvent) => {
      const p = a();
      if (p) temp.setAttribute("d", curve(p, { x: ev.clientX - r.left, y: ev.clientY - r.top }));
      drawLinks();
    };
    const up = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      const target = (document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null)?.closest<HTMLElement>("[data-in]");
      drag = null;
      const g = graph();
      const b = pendingUndo ?? snap();
      pendingUndo = null;
      if (g && target) {
        const [bn, bi] = target.dataset.in!.split(":");
        if (bn !== from.node) {
          g.links = g.links.filter((l) => !(l.b === bn && l.in === bi));
          g.links.push({ a: from.node, out: from.out, b: bn, in: bi });
        }
      }
      commit(b, t("m3.nd.link"));
      lastSig = "";
      el.render();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up, { once: true });
  }

  function fit() {
    const g = graph();
    if (!g?.nodes.length) return;
    const r = wrap.getBoundingClientRect();
    let x0 = Infinity,
      y0 = Infinity,
      x1 = -Infinity,
      y1 = -Infinity;
    for (const n of g.nodes) {
      x0 = Math.min(x0, n.x);
      y0 = Math.min(y0, n.y);
      x1 = Math.max(x1, n.x + (D.get(n.type)?.width ?? 160));
      y1 = Math.max(y1, n.y + 220);
    }
    const z = Math.min(1.2, Math.max(0.3, Math.min(r.width / (x1 - x0 + 80), r.height / (y1 - y0 + 60))));
    view = { z, x: (r.width - (x1 - x0) * z) / 2 - x0 * z, y: (r.height - (y1 - y0) * z) / 2 - y0 * z };
    applyView();
  }

  // ---- background: pan, zoom, menus, keys
  wrap.addEventListener("pointerenter", () => (hovered = true));
  wrap.addEventListener("pointerleave", () => (hovered = false));
  wrap.addEventListener("pointerdown", (e) => {
    if (e.button === 2) return;
    wrap.focus({ preventScroll: true });
    const x0 = e.clientX,
      y0 = e.clientY,
      v0 = { ...view };
    let moved = false;
    wrap.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      if (Math.hypot(ev.clientX - x0, ev.clientY - y0) > 3) moved = true;
      view.x = v0.x + ev.clientX - x0;
      view.y = v0.y + ev.clientY - y0;
      applyView();
    };
    const up = () => {
      wrap.removeEventListener("pointermove", move);
      if (!moved && e.button === 0) {
        sel.clear();
        setActive(null);
        for (const x of cont.children) x.classList.remove("on");
      }
    };
    wrap.addEventListener("pointermove", move);
    wrap.addEventListener("pointerup", up, { once: true });
  });
  wrap.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const r = wrap.getBoundingClientRect();
      const mx = e.clientX - r.left,
        my = e.clientY - r.top;
      const z = Math.min(2.5, Math.max(0.2, view.z * Math.exp(-e.deltaY * 0.0015)));
      view.x = mx - ((mx - view.x) * z) / view.z;
      view.y = my - ((my - view.y) * z) / view.z;
      view.z = z;
      applyView();
    },
    { passive: false },
  );
  wrap.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    if (host.empty() === null) addMenu(e.clientX, e.clientY);
  });
  wrap.addEventListener("keydown", (e) => {
    if ((e.target as HTMLElement).closest("input, select, textarea, .scrub")) return;
    const k = keyName(e);
    const g = graph();
    if (k === "home") return e.preventDefault(), fit();
    if (k === "a" && e.shiftKey) {
      e.preventDefault();
      const r = wrap.getBoundingClientRect();
      return addMenu(r.left + r.width / 2, r.top + r.height / 2);
    }
    if (!g) return;
    if ((k === "x" || k === "delete") && sel.size) {
      e.preventDefault();
      commitGraph("m3.nd.deleteNodes", (gg) => {
        const del = new Set(gg.nodes.filter((n) => sel.has(n.id) && !host.keep.has(n.type)).map((n) => n.id));
        gg.nodes = gg.nodes.filter((n) => !del.has(n.id));
        gg.links = gg.links.filter((l) => !del.has(l.a) && !del.has(l.b));
        sel.clear();
        setActive(null);
      });
    }
    if (k === "d" && e.shiftKey && sel.size) {
      e.preventDefault();
      commitGraph("m3.nd.duplicate", (gg) => {
        const copies = gg.nodes.filter((n) => sel.has(n.id) && !host.keep.has(n.type)).map((n) => ({ ...structuredClone(n), id: host.make(n.type, 0, 0).id, x: n.x + 30, y: n.y + 30 }));
        sel.clear();
        for (const c of copies) gg.nodes.push(c), sel.add(c.id);
      });
    }
    if (k === "a" && !e.shiftKey && !e.ctrlKey) {
      e.preventDefault();
      for (const n of g.nodes) sel.add(n.id);
      for (const x of cont.children) x.classList.add("on");
    }
    e.stopPropagation();
  });

  el.render = () => {
    sockEls.clear();
    const g = graph();
    lastGraph = g ?? null;
    lastSig = sig();
    title.textContent = host.title();
    const empty = host.empty();
    if (host.use) {
      useBox.checked = host.use.get();
      useBox.disabled = empty !== null;
    }
    if (empty !== null) {
      cont.replaceChildren(h("div", { class: "s3-nempty" }, empty));
      links.replaceChildren();
      return;
    }
    if (!g) {
      cont.replaceChildren(
        h(
          "div",
          { class: "s3-nempty" },
          h("button", {
            class: "btn btn-sm",
            onclick: () => {
              if (host.use) return (useBox.checked = true), useBox.dispatchEvent(new Event("change"));
              const b = snap();
              if (host.ensure()) commit(b);
              el.render();
            },
          }, icon("nodes", 13), t(host.use?.label ?? "m3.nd.use")),
        ),
      );
      links.replaceChildren();
      return;
    }
    if (activeId && !g.nodes.some((n) => n.id === activeId)) setActive(null);
    cont.replaceChildren(...g.nodes.map((n) => nodeEl(g, n)));
    applyView();
    requestAnimationFrame(drawLinks);
  };
  const sig = () => {
    const g = graph();
    return `${host.key()}|${host.use?.get() ?? ""}|${g ? g.nodes.length + ":" + g.links.length : "-"}`;
  };
  /** Rebuilds the panel when the graph was replaced (undo, another object) or its shape changed. */
  el.sync = () => {
    if (el.hidden) return;
    const g = graph() ?? null;
    if (g !== lastGraph || sig() !== lastSig) el.render();
  };
  return el;
}

// ------------------------------------------------------------ the material editor

function owner(): Obj3 | undefined {
  const o = activeObj();
  return o?.mesh && o.mat ? o : undefined;
}

const MAT_CATS: [string, I18nKey][] = [
  ["input", "m3.nd.catInput"],
  ["texture", "m3.nd.catTexture"],
  ["color", "m3.nd.catColor"],
  ["vector", "m3.nd.catVector"],
  ["convert", "m3.nd.catConvert"],
];

export function buildNodeEditor(close: () => void) {
  const host: GraphHost = {
    defs: NODE_DEF,
    cats: MAT_CATS,
    graph: () => owner()?.mat?.nodes,
    ensure: () => {
      const o = owner();
      if (!o) return null;
      return (o.mat!.nodes ??= graphFromMat(o.mat!));
    },
    make: newNode,
    title: () => {
      const o = owner();
      return o ? `${t("m3.nd.title")}: ${o.name}` : t("m3.nd.title");
    },
    use: {
      label: "m3.nd.use",
      get: () => !!owner()?.mat?.useNodes,
      set: (on) => {
        const o = owner();
        if (o?.mat) o.mat.useNodes = on;
      },
    },
    empty: () => (owner() ? null : t("m3.nd.pickMesh")),
    keep: new Set(["output"]),
    live: () => changed("scene"),
    key: () => owner()?.id ?? "",
  };
  return buildGraphEditor(host, close);
}
