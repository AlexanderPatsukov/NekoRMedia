// The 3D tab's timeline: play controls, the frame range, auto-key, and a strip with the selected objects' keys
// (a summary row and one row per animated property of the active object). Keys are selected with a click
// (Shift adds), moved by dragging, and changed or deleted from their right-click menu. The graph view shows the
// active object's curves (each value against time): keys there move in time and in value.
import { keyName } from "../keymap";
import { t, type I18nKey } from "../i18n";
import { h, icon, iconButton, showMenu, toast } from "../ui";
import { evalTrack, keyFrames, moveKeys, type Ease, type Key, type Track } from "./anim";
import { applyFrame, byId, type Strip } from "./model";
import { actionRange, stripEnd, stripToKeys } from "./nla";
import { activeObj, changed, commit, E, insertKeys, setFrame, snap } from "./state";

const PROP_NAMES: Record<string, I18nKey> = {
  pos: "m3.location",
  rot: "m3.rotation",
  scl: "m3.scale",
  vis: "m3.visible",
  instOff: "m3.cr.offset",
  "mat.color": "m3.baseColor",
  "mat.rough": "m3.roughness",
  "mat.metal": "m3.metallic",
  "mat.opacity": "m3.opacity",
  "mat.emit": "m3.emission",
  "light.power": "m3.power",
  "light.color": "m3.color",
  "cam.fov": "m3.fov",
  "cam.focus": "m3.focus",
};
export function propName(p: string, obj?: string): string {
  if (PROP_NAMES[p]) return t(PROP_NAMES[p]);
  const m = /^pose\.(.+)\.(pos|rot|scl)$/.exec(p);
  if (m) {
    const o = byId(E.s, obj);
    const b = o?.arm?.bones.find((x) => x.id === m[1]);
    const what = m[2] === "pos" ? "m3.location" : m[2] === "rot" ? "m3.rotation" : "m3.scale";
    return `${b?.name ?? "?"} · ${t(what)}`;
  }
  return p;
}

const CURVE = ["#e0605a", "#7cc35b", "#6a9be6", "#c9a0e8"];
const GRAPH_H = 230;

const ROW = 20;
const RULER = 22;
const LABEL = 132;

/** Selected keys: "frame" in the summary row means every selected object's keys at that frame. */
const picked = new Set<string>();
const kid = (row: number, f: number) => `${row}:${f}`;

let raf = 0;
let lastT = 0;
let acc = 0;

export function play(on = !E.playing) {
  E.playing = on;
  cancelAnimationFrame(raf);
  if (on) {
    lastT = performance.now();
    acc = 0;
    const step = (now: number) => {
      if (!E.playing) return;
      acc += (now - lastT) / 1000;
      lastT = now;
      const dt = 1 / E.s.fps;
      if (acc >= dt) {
        const n = Math.floor(acc / dt);
        acc -= n * dt;
        let f = E.s.frame + n;
        if (f > E.s.end) f = E.s.start + ((f - E.s.start) % (E.s.end - E.s.start + 1));
        E.s.frame = f;
        applyFrame(E.s, f);
        changed("scene", "timeline");
      }
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
  } else changed("panels", "timeline");
  changed("head", "timeline");
}

export function buildTimeline(): HTMLElement & { render: () => void } {
  const cv = h("canvas", { class: "s3-tlcv" }) as HTMLCanvasElement;
  const frameIn = h("input", { class: "inp s3-frame-in", type: "number" }) as HTMLInputElement;
  const startIn = h("input", { class: "inp s3-frame-in", type: "number", title: t("m3.start") }) as HTMLInputElement;
  const endIn = h("input", { class: "inp s3-frame-in", type: "number", title: t("m3.end") }) as HTMLInputElement;
  for (const i of [frameIn, startIn, endIn]) i.addEventListener("keydown", (e) => e.stopPropagation());
  frameIn.addEventListener("change", () => setFrame(+frameIn.value || 0));
  const range = () => {
    const b = snap();
    E.s.start = Math.max(0, Math.round(+startIn.value || 0));
    E.s.end = Math.max(E.s.start, Math.round(+endIn.value || E.s.start));
    commit(b);
  };
  startIn.addEventListener("change", range);
  endIn.addEventListener("change", range);
  const playBtn = iconButton("play", t("m3.play"), () => play(), "s3-tlb");
  const autoBtn = h("button", { class: "s3-auto", title: t("m3.autoKeyTip"), onclick: () => ((E.autoKey = !E.autoKey), changed("timeline")) }, h("i"), t("m3.autoKey"));
  const keyBtn = h("button", { class: "btn btn-sm", title: "I", onclick: (e: MouseEvent) => keyMenu(e.clientX, e.clientY) }, icon("diamond", 12), t("m3.insertKey"));
  let graph = false;
  const graphBtn = h(
    "button",
    { class: "s3-segb s3-xr", title: t("m3.graphTip"), onclick: () => ((graph = !graph), (vr = null), picks.length = 0, el.render()) },
    icon("spline", 13),
    t("m3.graph"),
  );
  const bar = h(
    "div",
    { class: "s3-tlbar" },
    iconButton("toStart", t("m3.toStart"), () => setFrame(E.s.start), "s3-tlb"),
    iconButton("stepBack", t("m3.prevKey"), () => jumpKey(-1), "s3-tlb"),
    iconButton("left", t("m3.prevFrame"), () => setFrame(E.s.frame - 1), "s3-tlb"),
    playBtn,
    iconButton("right", t("m3.nextFrame"), () => setFrame(E.s.frame + 1), "s3-tlb"),
    iconButton("stepForward", t("m3.nextKey"), () => jumpKey(1), "s3-tlb"),
    iconButton("toEnd", t("m3.toEnd"), () => setFrame(E.s.end), "s3-tlb"),
    frameIn,
    h("span", { class: "s3-tlsep" }),
    h("span", { class: "s3-tllab" }, t("m3.start")),
    startIn,
    h("span", { class: "s3-tllab" }, t("m3.end")),
    endIn,
    h("span", { class: "s3-tlsep" }),
    autoBtn,
    keyBtn,
    h("span", { class: "s3-sp" }),
    graphBtn,
  );
  const el = h("div", { class: "s3-tl" }, bar, h("div", { class: "s3-tlwrap" }, cv)) as unknown as HTMLElement & { render: () => void };

  // the visible frame range: start…end with a margin, zoomed with the wheel
  let view: { a: number; b: number } | null = null;
  const range2 = () => view ?? { a: E.s.start - 2, b: E.s.end + 2 };
  const fx = (f: number) => {
    const r = range2();
    return LABEL + ((f - r.a) / (r.b - r.a)) * (cv.clientWidth - LABEL - 8);
  };
  const xf = (x: number) => {
    const r = range2();
    return r.a + ((x - LABEL) / (cv.clientWidth - LABEL - 8)) * (r.b - r.a);
  };

  /** The active object's NLA layers (top layer first), one row each under the key rows. */
  const nlaRows = (): { layer: number; strips: Strip[] }[] => {
    const a = activeObj();
    if (!a?.nla?.length) return [];
    const layers = [...new Set(a.nla.map((s) => s.layer))].sort((p, q) => q - p);
    return layers.map((l) => ({ layer: l, strips: a.nla!.filter((s) => s.layer === l) }));
  };
  const actionOf = (st: Strip) => E.s.actions?.find((x) => x.id === st.action);
  let selStrip: string | null = null;
  /** The strip under a point: which part (its body moves it, its right end stretches it). */
  const stripHit = (x: number, y: number): { st: Strip; edge: boolean } | null => {
    const top = RULER + rows().length * ROW;
    const i = Math.floor((y - top) / ROW);
    const nr = nlaRows();
    if (y < top || i < 0 || i >= nr.length) return null;
    for (const st of nr[i].strips) {
      const x0 = fx(st.start),
        x1 = fx(stripEnd(st, actionOf(st)));
      if (x >= x0 - 3 && x <= x1 + 4) return { st, edge: x >= x1 - 6 };
    }
    return null;
  };

  const rows = (): { label: string; tracks: Track[] }[] => {
    const ids = new Set(E.sel);
    const sum = E.s.tracks.filter((tr) => ids.has(tr.obj));
    const out = [{ label: t("m3.summary"), tracks: sum }];
    const a = activeObj();
    if (a) for (const tr of E.s.tracks.filter((x) => x.obj === a.id)) out.push({ label: propName(tr.prop, tr.obj), tracks: [tr] });
    return out;
  };

  const draw = () => {
    const dpr = devicePixelRatio || 1;
    const w = cv.clientWidth,
      hh = cv.clientHeight;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(hh * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(hh * dpr);
    }
    const g = cv.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (graph) return drawGraph(g, w, hh);
    const css = getComputedStyle(el);
    const fg = css.getPropertyValue("--text").trim() || "#ddd";
    const dim = css.getPropertyValue("--text-3").trim() || "#888";
    const line = css.getPropertyValue("--line").trim() || "#333";
    g.clearRect(0, 0, w, hh);
    // the frame range shaded, outside it darker
    g.fillStyle = "rgba(255,255,255,0.03)";
    g.fillRect(fx(E.s.start), 0, fx(E.s.end) - fx(E.s.start), hh);
    // ruler
    const r = range2();
    const span = r.b - r.a;
    const px = (w - LABEL) / span;
    const step = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000].find((s) => s * px >= 34) ?? 1000;
    g.font = "10px Inter, sans-serif";
    g.textAlign = "center";
    g.textBaseline = "middle";
    for (let f = Math.ceil(r.a / step) * step; f <= r.b; f += step) {
      const x = fx(f);
      g.fillStyle = line;
      g.fillRect(Math.round(x), RULER - 5, 1, hh);
      g.fillStyle = dim;
      g.fillText(String(f), x, 10);
    }
    // rows
    const rs = rows();
    rs.forEach((rw, i) => {
      const y = RULER + i * ROW;
      g.fillStyle = i % 2 ? "rgba(255,255,255,0.02)" : "rgba(0,0,0,0.08)";
      g.fillRect(0, y, w, ROW);
      g.fillStyle = i === 0 ? fg : dim;
      g.textAlign = "left";
      g.fillText(rw.label, 8, y + ROW / 2);
      g.textAlign = "center";
      for (const f of keyFrames(rw.tracks)) {
        const x = fx(f);
        if (x < LABEL - 4) continue;
        const on = picked.has(kid(i, f));
        g.save();
        g.translate(x, y + ROW / 2);
        g.rotate(Math.PI / 4);
        g.fillStyle = on ? "#ffb347" : i === 0 ? "#d8d8d8" : "#b8b8b8";
        g.strokeStyle = "#111";
        g.lineWidth = 1;
        const s = i === 0 ? 4.5 : 3.8;
        g.fillRect(-s, -s, s * 2, s * 2);
        g.strokeRect(-s, -s, s * 2, s * 2);
        g.restore();
      }
    });
    // NLA strips: one row per layer
    const top = RULER + rs.length * ROW;
    nlaRows().forEach((nr, i) => {
      const y = top + i * ROW;
      g.fillStyle = "rgba(90,127,184,0.07)";
      g.fillRect(0, y, w, ROW);
      g.fillStyle = dim;
      g.textAlign = "left";
      g.fillText(`NLA · ${t("m3.an.layer")} ${nr.layer + 1}`, 8, y + ROW / 2);
      for (const st of nr.strips) {
        const a = actionOf(st);
        const x0 = Math.max(LABEL - 4, fx(st.start)),
          x1 = fx(stripEnd(st, a));
        if (x1 < LABEL - 4) continue;
        const on = st.id === selStrip;
        g.fillStyle = st.mute ? "#4a4a4a" : st.blend === "add" ? "#5d8a4e" : "#4d6fa6";
        g.globalAlpha = st.mute ? 0.6 : 0.55 + 0.45 * Math.max(0, Math.min(1, st.influence));
        g.beginPath();
        g.roundRect(x0, y + 2, Math.max(3, x1 - x0), ROW - 4, 3);
        g.fill();
        g.globalAlpha = 1;
        // the repeats as ticks, the fades as slopes
        const [lo, hi] = a ? actionRange(a) : [0, 0];
        const one = (hi - lo) * st.scale;
        g.fillStyle = "rgba(0,0,0,0.35)";
        for (let k = 1; k < st.repeat; k++) g.fillRect(Math.round(fx(st.start + one * k)), y + 4, 1, ROW - 8);
        g.strokeStyle = "rgba(255,255,255,0.45)";
        g.lineWidth = 1;
        g.beginPath();
        if (st.fadeIn > 0) g.moveTo(fx(st.start), y + ROW - 3), g.lineTo(fx(st.start + st.fadeIn), y + 3);
        if (st.fadeOut > 0) g.moveTo(x1 - (fx(st.start + st.fadeOut) - fx(st.start)), y + 3), g.lineTo(x1, y + ROW - 3);
        g.stroke();
        if (on) {
          g.strokeStyle = "#ffb347";
          g.lineWidth = 1.5;
          g.beginPath();
          g.roundRect(x0, y + 2, Math.max(3, x1 - x0), ROW - 4, 3);
          g.stroke();
        }
        g.save();
        g.beginPath();
        g.rect(x0 + 3, y, Math.max(0, x1 - x0 - 6), ROW);
        g.clip();
        g.fillStyle = "#f2f2f2";
        g.fillText(a?.name ?? "?", x0 + 5, y + ROW / 2);
        g.restore();
        // the handle stretching it
        g.fillStyle = "rgba(255,255,255,0.5)";
        g.fillRect(x1 - 3, y + 5, 2, ROW - 10);
      }
      g.textAlign = "center";
    });
    // labels column edge
    g.fillStyle = line;
    g.fillRect(LABEL - 6, 0, 1, hh);
    // playhead
    const x = fx(E.s.frame);
    g.fillStyle = "#4a9eff";
    g.fillRect(Math.round(x) - 1, 0, 2, hh);
    g.beginPath();
    g.roundRect(x - 13, 1, 26, 17, 4);
    g.fill();
    g.fillStyle = "#fff";
    g.fillText(String(E.s.frame), x, 10);
  };

  const hit = (x: number, y: number): { row: number; f: number } | null => {
    const i = Math.floor((y - RULER) / ROW);
    const rs = rows();
    if (i < 0 || i >= rs.length) return null;
    for (const f of keyFrames(rs[i].tracks)) if (Math.abs(fx(f) - x) <= 6) return { row: i, f };
    return null;
  };

  /** Moves the picked keys by `d` frames (summary keys move every selected object's keys at that frame). */
  const shiftKeys = (d: number) => {
    if (!d) return;
    const rs = rows();
    const moves: { tracks: Track[]; f: number }[] = [];
    for (const k of picked) {
      const [ri, f] = k.split(":").map(Number);
      if (rs[ri]) moves.push({ tracks: rs[ri].tracks, f });
    }
    moves.sort((p, q) => (d > 0 ? q.f - p.f : p.f - q.f));
    const next = new Set<string>();
    for (const m of moves) {
      moveKeys(m.tracks, null, m.f, m.f + d);
      for (const k of picked) if (k.endsWith(`:${m.f}`)) next.add(k.replace(/:.*/, `:${m.f + d}`));
    }
    picked.clear();
    next.forEach((k) => picked.add(k));
  };

  cv.addEventListener("pointerdown", (e) => {
    const r = cv.getBoundingClientRect();
    const x = e.clientX - r.left,
      y = e.clientY - r.top;
    if (e.button === 2) return;
    cv.setPointerCapture(e.pointerId);
    if (graph && (y > RULER || e.button === 1)) return graphDown(e, x, y, r);
    const sh = !graph && y > RULER ? stripHit(x, y) : null;
    if (sh && e.button === 0) {
      // a strip: its body moves it in time, its right end changes its speed
      selStrip = sh.st.id;
      const st = sh.st;
      const a = actionOf(st);
      const [lo, hi] = a ? actionRange(a) : [0, 0];
      const len = Math.max(1e-6, hi - lo) * Math.max(1, st.repeat);
      const s0 = st.start,
        sc0 = st.scale,
        f0 = xf(x);
      const before = snap();
      let moved = false;
      const mv = (ev: PointerEvent) => {
        const f = xf(ev.clientX - r.left);
        if (sh.edge) st.scale = Math.max(0.05, Math.round(Math.max(1, f - st.start)) / len);
        else st.start = Math.round(s0 + f - f0);
        moved = st.start !== s0 || st.scale !== sc0;
        applyFrame(E.s, E.s.frame);
        changed("scene", "timeline");
      };
      const up = () => {
        cv.removeEventListener("pointermove", mv);
        cv.removeEventListener("pointerup", up);
        if (moved) commit(before, t(sh.edge ? "m3.an.speed" : "m3.an.start"));
        changed("panels");
      };
      cv.addEventListener("pointermove", mv);
      cv.addEventListener("pointerup", up);
      draw();
      return;
    }
    const k = y > RULER ? hit(x, y) : null;
    if (k) {
      const id = kid(k.row, k.f);
      if (e.shiftKey) picked.has(id) ? picked.delete(id) : picked.add(id);
      else if (!picked.has(id)) {
        picked.clear();
        picked.add(id);
      }
      // drag the picked keys
      const before = snap();
      let moved = 0;
      const mv = (ev: PointerEvent) => {
        const d = Math.round(xf(ev.clientX - r.left) - k.f) - moved;
        if (!d) return;
        shiftKeys(d);
        moved += d;
        applyFrame(E.s, E.s.frame);
        changed("scene", "timeline");
      };
      const up = () => {
        cv.removeEventListener("pointermove", mv);
        cv.removeEventListener("pointerup", up);
        if (moved) commit(before, t("m3.moveKeys"));
      };
      cv.addEventListener("pointermove", mv);
      cv.addEventListener("pointerup", up);
      draw();
      return;
    }
    if (!e.shiftKey) picked.clear();
    // scrub the playhead
    const go = (cx: number) => setFrame(Math.max(0, Math.round(xf(cx - r.left))));
    go(e.clientX);
    const mv = (ev: PointerEvent) => go(ev.clientX);
    const up = () => {
      cv.removeEventListener("pointermove", mv);
      cv.removeEventListener("pointerup", up);
    };
    cv.addEventListener("pointermove", mv);
    cv.addEventListener("pointerup", up);
  });
  cv.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    const r = cv.getBoundingClientRect();
    if (graph) {
      const gk = graphHit(e.clientX - r.left, e.clientY - r.top);
      if (gk && !picks.some((p) => p.k === gk.k && p.c === gk.c)) {
        picks.length = 0;
        picks.push(gk);
        draw();
      }
      if (!picks.length) return void keyMenu(e.clientX, e.clientY);
      const ease = (v: Ease) => () => {
        const b = snap();
        for (const p of picks) p.k.e = v;
        applyFrame(E.s, E.s.frame);
        commit(b, t("m3.interp"));
      };
      showMenu(e.clientX, e.clientY, [
        { label: t("m3.ease.bezier"), run: ease("bezier") },
        { label: t("m3.ease.linear"), run: ease("linear") },
        { label: t("m3.ease.const"), run: ease("const") },
        { sep: true },
        { label: t("m3.graphFit"), shortcut: "Home", run: () => ((vr = null), (view = null), draw()) },
        { label: t("m3.deleteKeys"), shortcut: "Del", run: () => void deleteGraphKeys() },
      ]);
      return;
    }
    const sh = stripHit(e.clientX - r.left, e.clientY - r.top);
    if (sh) {
      const st = sh.st;
      selStrip = st.id;
      draw();
      const o = activeObj();
      const edit = (label: string, f: () => void) => () => {
        const b = snap();
        f();
        applyFrame(E.s, E.s.frame);
        commit(b, label);
      };
      showMenu(e.clientX, e.clientY, [
        { label: t("m3.an.mute"), checked: st.mute, run: edit(t("m3.an.mute"), () => (st.mute = !st.mute)) },
        { label: t("m3.an.blend"), sub: () => [
          { label: t("m3.an.replace"), checked: st.blend === "replace", run: edit(t("m3.an.blend"), () => (st.blend = "replace")) },
          { label: t("m3.an.add"), checked: st.blend === "add", run: edit(t("m3.an.blend"), () => (st.blend = "add")) },
        ] },
        { label: t("m3.an.hold"), checked: st.hold, run: edit(t("m3.an.hold"), () => (st.hold = !st.hold)) },
        { sep: true },
        { label: t("m3.an.toKeys"), disabled: !o, run: edit(t("m3.an.toKeys"), () => o && stripToKeys(E.s, o, st)) },
        { label: t("m3.an.delStrip"), run: edit(t("m3.an.delStrip"), () => o && (o.nla = (o.nla ?? []).filter((x) => x !== st))) },
      ]);
      return;
    }
    const k = hit(e.clientX - r.left, e.clientY - r.top);
    if (k && !picked.has(kid(k.row, k.f))) {
      picked.clear();
      picked.add(kid(k.row, k.f));
      draw();
    }
    if (!picked.size) return void keyMenu(e.clientX, e.clientY);
    const ease = (v: Ease) => () => setEase(v);
    showMenu(e.clientX, e.clientY, [
      { label: t("m3.ease.bezier"), run: ease("bezier") },
      { label: t("m3.ease.linear"), run: ease("linear") },
      { label: t("m3.ease.const"), run: ease("const") },
      { sep: true },
      { label: t("m3.deleteKeys"), shortcut: "Del", run: deleteKeys },
    ]);
  });
  cv.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const r = cv.getBoundingClientRect();
      if (graph && (e.ctrlKey || e.metaKey)) {
        // values zoom around the mouse
        const vv = vrange();
        const at = yv(e.clientY - r.top);
        const k = Math.pow(1.0015, e.deltaY);
        vr = { a: at - (at - vv.a) * k, b: at + (vv.b - at) * k };
        return draw();
      }
      const c = xf(e.clientX - r.left);
      const v = range2();
      const k = Math.pow(1.0015, e.deltaY);
      view = { a: c - (c - v.a) * k, b: c + (v.b - c) * k };
      if (view.b - view.a < 4) view = null;
      draw();
    },
    { passive: false },
  );
  cv.addEventListener("dblclick", () => ((view = null), (vr = null), draw()));

  const setEase = (v: Ease) => {
    const b = snap();
    const rs = rows();
    for (const k of picked) {
      const [ri, f] = k.split(":").map(Number);
      for (const tr of rs[ri]?.tracks ?? []) for (const key of tr.keys) if (Math.abs(key.f - f) < 1e-6) key.e = v;
    }
    applyFrame(E.s, E.s.frame);
    commit(b, t("m3.interp"));
  };
  const deleteKeys = () => {
    if (!picked.size) return false;
    const b = snap();
    const rs = rows();
    for (const k of picked) {
      const [ri, f] = k.split(":").map(Number);
      for (const tr of rs[ri]?.tracks ?? []) tr.keys = tr.keys.filter((key) => Math.abs(key.f - f) >= 1e-6);
    }
    E.s.tracks = E.s.tracks.filter((tr) => tr.keys.length);
    picked.clear();
    commit(b, t("m3.deleteKeys"));
    return true;
  };
  el.addEventListener("keydown", (e) => {
    if (graph && e.key === "Home") return e.preventDefault(), (vr = null), (view = null), draw();
    if ((e.key === "Delete" || keyName(e) === "x") && (graph ? deleteGraphKeys() : deleteKeys())) e.preventDefault();
  });

  // ------------------------------------------------------------ the graph view

  /** Picked keys in the graph: the key and which of its values. */
  const picks: { tr: Track; k: Key; c: number }[] = [];
  const hiddenProps = new Set<string>();
  let vr: { a: number; b: number } | null = null;
  let gbox: { x0: number; y0: number; x1: number; y1: number } | null = null;
  const gTracks = () => {
    const a = activeObj();
    return a ? E.s.tracks.filter((tr) => tr.obj === a.id && tr.keys.length) : [];
  };
  const shown = () => gTracks().filter((tr) => !hiddenProps.has(tr.prop));
  const vrange = () => {
    if (vr) return vr;
    let lo = Infinity,
      hi = -Infinity;
    const r = range2();
    for (const tr of shown())
      for (let f = r.a; f <= r.b; f += Math.max(0.5, (r.b - r.a) / 200)) {
        const v = evalTrack(tr, f);
        if (v) for (const x of v) (lo = Math.min(lo, x)), (hi = Math.max(hi, x));
      }
    if (!Number.isFinite(lo)) (lo = -1), (hi = 1);
    if (hi - lo < 1e-6) (lo -= 1), (hi += 1);
    const pad = (hi - lo) * 0.12;
    vr = { a: lo - pad, b: hi + pad };
    return vr;
  };
  const vy = (v: number) => {
    const r = vrange();
    return RULER + 6 + (1 - (v - r.a) / (r.b - r.a)) * (cv.clientHeight - RULER - 14);
  };
  const yv = (y: number) => {
    const r = vrange();
    return r.a + (1 - (y - RULER - 6) / (cv.clientHeight - RULER - 14)) * (r.b - r.a);
  };

  const drawGraph = (g: CanvasRenderingContext2D, w: number, hh: number) => {
    const css = getComputedStyle(el);
    const dim = css.getPropertyValue("--text-3").trim() || "#888";
    const fg = css.getPropertyValue("--text").trim() || "#ddd";
    const line = css.getPropertyValue("--line").trim() || "#333";
    g.clearRect(0, 0, w, hh);
    g.fillStyle = "rgba(255,255,255,0.03)";
    g.fillRect(fx(E.s.start), 0, fx(E.s.end) - fx(E.s.start), hh);
    const r = range2();
    const px = (w - LABEL) / (r.b - r.a);
    const step = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000].find((s) => s * px >= 34) ?? 1000;
    g.font = "10px Inter, sans-serif";
    g.textBaseline = "middle";
    g.textAlign = "center";
    for (let f = Math.ceil(r.a / step) * step; f <= r.b; f += step) {
      const x = fx(f);
      g.fillStyle = line;
      g.fillRect(Math.round(x), RULER - 5, 1, hh);
      g.fillStyle = dim;
      g.fillText(String(f), x, 10);
    }
    // value lines
    const vv = vrange();
    const span = vv.b - vv.a;
    const raw = span / Math.max(1, (hh - RULER) / 34);
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const vstep = [1, 2, 5, 10].map((k) => k * mag).find((s) => s >= raw) ?? raw;
    g.textAlign = "right";
    for (let v = Math.ceil(vv.a / vstep) * vstep; v <= vv.b; v += vstep) {
      const y = Math.round(vy(v));
      g.fillStyle = Math.abs(v) < vstep / 2 ? "rgba(255,255,255,0.16)" : "rgba(255,255,255,0.05)";
      g.fillRect(LABEL - 4, y, w, 1);
      g.fillStyle = dim;
      g.fillText(Math.abs(vstep) < 1 ? v.toFixed(2) : String(Math.round(v * 100) / 100), LABEL - 10, y);
    }
    // the channel list
    g.textAlign = "left";
    const list = gTracks();
    list.forEach((tr, i) => {
      const y = RULER + 10 + i * 16;
      const off = hiddenProps.has(tr.prop);
      const n = tr.keys[0].v.length;
      for (let c = 0; c < Math.min(n, 4); c++) {
        g.fillStyle = off ? "#555" : n === 1 ? "#e8c15a" : CURVE[c];
        g.fillRect(8 + c * 6, y - 2, 4, 4);
      }
      g.fillStyle = off ? dim : fg;
      const label = propName(tr.prop, tr.obj);
      g.fillText(label.length > 15 ? `${label.slice(0, 14)}…` : label, 34, y);
    });
    g.fillStyle = line;
    g.fillRect(LABEL - 6, 0, 1, hh);
    // curves
    g.save();
    g.beginPath();
    g.rect(LABEL - 5, RULER, w, hh - RULER);
    g.clip();
    const stepF = Math.max(0.25, 2 / px);
    for (const tr of shown()) {
      const n = tr.keys[0].v.length;
      for (let c = 0; c < n; c++) {
        g.strokeStyle = n === 1 ? "#e8c15a" : CURVE[c % 4];
        g.lineWidth = 1.5;
        g.beginPath();
        let first = true;
        for (let f = r.a; f <= r.b + stepF; f += stepF) {
          const v = evalTrack(tr, f);
          if (!v) break;
          const x = fx(f),
            y = vy(v[c]);
          if (first) g.moveTo(x, y);
          else g.lineTo(x, y);
          first = false;
        }
        g.stroke();
        for (const k of tr.keys) {
          const x = fx(k.f),
            y = vy(k.v[c]);
          const on = picks.some((p) => p.k === k && p.c === c);
          g.fillStyle = on ? "#ffb347" : "#e6e6e6";
          g.strokeStyle = "#111";
          g.lineWidth = 1;
          g.fillRect(x - 3.5, y - 3.5, 7, 7);
          g.strokeRect(x - 3.5, y - 3.5, 7, 7);
        }
      }
    }
    if (gbox) {
      g.strokeStyle = "rgba(255,255,255,0.8)";
      g.setLineDash([4, 3]);
      g.strokeRect(Math.min(gbox.x0, gbox.x1) + 0.5, Math.min(gbox.y0, gbox.y1) + 0.5, Math.abs(gbox.x1 - gbox.x0), Math.abs(gbox.y1 - gbox.y0));
      g.setLineDash([]);
    }
    g.restore();
    // playhead
    const x = fx(E.s.frame);
    g.fillStyle = "#4a9eff";
    g.fillRect(Math.round(x) - 1, 0, 2, hh);
    g.beginPath();
    g.roundRect(x - 13, 1, 26, 17, 4);
    g.fill();
    g.fillStyle = "#fff";
    g.textAlign = "center";
    g.fillText(String(E.s.frame), x, 10);
  };

  const graphHit = (x: number, y: number): { tr: Track; k: Key; c: number } | null => {
    let best: { tr: Track; k: Key; c: number } | null = null,
      bd = 7;
    for (const tr of shown())
      for (const k of tr.keys)
        k.v.forEach((v, c) => {
          const d = Math.hypot(fx(k.f) - x, vy(v) - y);
          if (d < bd) (bd = d), (best = { tr, k, c });
        });
    return best;
  };

  const graphDown = (e: PointerEvent, x: number, y: number, r: DOMRect) => {
    // the channel list: a click shows or hides a curve
    if (x < LABEL - 6 && e.button === 0) {
      const i = Math.floor((y - RULER - 2) / 16);
      const tr = gTracks()[i];
      if (tr) {
        hiddenProps.has(tr.prop) ? hiddenProps.delete(tr.prop) : hiddenProps.add(tr.prop);
        vr = null;
        draw();
      }
      return;
    }
    if (e.button === 1) {
      // pan time and values
      const v0 = range2(),
        w0 = vrange();
      const x0 = e.clientX,
        y0 = e.clientY;
      const fpp = (v0.b - v0.a) / (cv.clientWidth - LABEL - 8);
      const vpp = (w0.b - w0.a) / (cv.clientHeight - RULER - 14);
      const mv = (ev: PointerEvent) => {
        const df = -(ev.clientX - x0) * fpp,
          dv = (ev.clientY - y0) * vpp;
        view = { a: v0.a + df, b: v0.b + df };
        vr = { a: w0.a + dv, b: w0.b + dv };
        draw();
      };
      const up = () => {
        cv.removeEventListener("pointermove", mv);
        cv.removeEventListener("pointerup", up);
      };
      cv.addEventListener("pointermove", mv);
      cv.addEventListener("pointerup", up);
      return;
    }
    const k = graphHit(x, y);
    if (k) {
      const on = picks.some((p) => p.k === k.k && p.c === k.c);
      if (e.shiftKey) {
        if (on) picks.splice(picks.findIndex((p) => p.k === k.k && p.c === k.c), 1);
        else picks.push(k);
      } else if (!on) {
        picks.length = 0;
        picks.push(k);
      }
      // drag: time (whole frames) and value
      const before = snap();
      const start = picks.map((p) => ({ p, f: p.k.f, v: p.k.v[p.c] }));
      const f0 = xf(x),
        v0 = yv(y);
      let moved = false;
      const mv = (ev: PointerEvent) => {
        const cx = ev.clientX - r.left,
          cy = ev.clientY - r.top;
        if (!moved && Math.hypot(cx - x, cy - y) < 3) return;
        moved = true;
        const df = ev.altKey ? 0 : Math.round(xf(cx) - f0);
        const dv = ev.shiftKey && !ev.altKey ? 0 : yv(cy) - v0;
        const doneKeys = new Set<Key>();
        for (const s0 of start) {
          if (!doneKeys.has(s0.p.k)) {
            s0.p.k.f = s0.f + df;
            doneKeys.add(s0.p.k);
          }
          s0.p.k.v[s0.p.c] = s0.v + dv;
        }
        for (const tr of new Set(start.map((s0) => s0.p.tr))) tr.keys.sort((a, b) => a.f - b.f);
        applyFrame(E.s, E.s.frame);
        changed("scene", "panels");
        draw();
      };
      const up = () => {
        cv.removeEventListener("pointermove", mv);
        cv.removeEventListener("pointerup", up);
        if (!moved) return;
        // two keys on one frame: the moved one wins
        for (const tr of new Set(start.map((s0) => s0.p.tr))) {
          const movedKeys = new Set(start.filter((s0) => s0.p.tr === tr).map((s0) => s0.p.k));
          tr.keys = tr.keys.filter((kk) => movedKeys.has(kk) || !tr.keys.some((o) => o !== kk && movedKeys.has(o) && Math.abs(o.f - kk.f) < 1e-6));
        }
        commit(before, t("m3.moveKeys"));
      };
      cv.addEventListener("pointermove", mv);
      cv.addEventListener("pointerup", up);
      draw();
      return;
    }
    // box select
    if (!e.shiftKey) picks.length = 0;
    gbox = { x0: x, y0: y, x1: x, y1: y };
    const mv = (ev: PointerEvent) => {
      gbox = { x0: x, y0: y, x1: ev.clientX - r.left, y1: ev.clientY - r.top };
      draw();
    };
    const up = () => {
      cv.removeEventListener("pointermove", mv);
      cv.removeEventListener("pointerup", up);
      const b = gbox!;
      gbox = null;
      const [ax, bx] = [Math.min(b.x0, b.x1), Math.max(b.x0, b.x1)],
        [ay, by] = [Math.min(b.y0, b.y1), Math.max(b.y0, b.y1)];
      if (bx - ax > 2 || by - ay > 2)
        for (const tr of shown())
          for (const k of tr.keys)
            k.v.forEach((v, c) => {
              const px2 = fx(k.f),
                py2 = vy(v);
              if (px2 >= ax && px2 <= bx && py2 >= ay && py2 <= by && !picks.some((p) => p.k === k && p.c === c)) picks.push({ tr, k, c });
            });
      draw();
    };
    cv.addEventListener("pointermove", mv);
    cv.addEventListener("pointerup", up);
    draw();
  };

  const deleteGraphKeys = () => {
    if (!picks.length) return false;
    const b = snap();
    const gone = new Set(picks.map((p) => p.k));
    for (const tr of E.s.tracks) tr.keys = tr.keys.filter((k) => !gone.has(k));
    E.s.tracks = E.s.tracks.filter((tr) => tr.keys.length);
    picks.length = 0;
    commit(b, t("m3.deleteKeys"));
    return true;
  };
  el.tabIndex = -1;

  el.render = () => {
    frameIn.value = String(E.s.frame);
    startIn.value = String(E.s.start);
    endIn.value = String(E.s.end);
    playBtn.replaceChildren(icon(E.playing ? "pause" : "play", 15));
    autoBtn.classList.toggle("on", E.autoKey);
    graphBtn.classList.toggle("on", graph);
    // keys picked in the graph that an undo replaced are gone
    if (picks.length) {
      const live = new Set(E.s.tracks.flatMap((tr) => tr.keys));
      for (let i = picks.length - 1; i >= 0; i--) if (!live.has(picks[i].k)) picks.splice(i, 1);
    }
    const rc = rows().length + nlaRows().length;
    cv.style.height = graph ? `${GRAPH_H}px` : `${RULER + Math.max(3, rc) * ROW + 4}px`;
    draw();
  };
  new ResizeObserver(() => draw()).observe(cv);
  return el;
}

function jumpKey(dir: 1 | -1) {
  const ids = new Set(E.sel.length ? E.sel : E.s.objs.map((o) => o.id));
  const fs = keyFrames(E.s.tracks.filter((tr) => ids.has(tr.obj)));
  const f = dir > 0 ? fs.find((x) => x > E.s.frame) : [...fs].reverse().find((x) => x < E.s.frame);
  if (f !== undefined) setFrame(f);
}

/** "Insert keyframe": what to key (like I in a 3D package). */
export function keyMenu(x: number, y: number) {
  const o = activeObj();
  if (!o) return toast(t("m3.selectFirst"), "error");
  if (E.mode === "pose" && o.arm) {
    // keys for the selected bones
    const ids = [...E.bsel];
    if (!ids.length) return toast(t("m3.selectFirst"), "error");
    const kp = (ks: string[]) => () => insertKeys(ids.flatMap((id) => ks.map((x) => `pose.${id}.${x}`)), [o]);
    return showMenu(x, y, [
      { label: t("m3.location"), run: kp(["pos"]) },
      { label: t("m3.rotation"), run: kp(["rot"]) },
      { label: t("m3.scale"), run: kp(["scl"]) },
      { label: t("m3.locRotScale"), run: kp(["pos", "rot", "scl"]) },
    ]);
  }
  const k = (props: string[]) => () => insertKeys(props);
  const items = [
    { label: t("m3.location"), run: k(["pos"]) },
    { label: t("m3.rotation"), run: k(["rot"]) },
    { label: t("m3.scale"), run: k(["scl"]) },
    { label: t("m3.locRotScale"), run: k(["pos", "rot", "scl"]) },
    { sep: true },
    ...(o.mat ? [{ label: t("m3.baseColor"), run: k(["mat.color"]) }, { label: t("m3.emission"), run: k(["mat.emit"]) }] : []),
    ...(o.light ? [{ label: t("m3.power"), run: k(["light.power"]) }, { label: t("m3.color"), run: k(["light.color"]) }] : []),
    ...(o.cam ? [{ label: t("m3.fov"), run: k(["cam.fov"]) }, { label: t("m3.focus"), run: k(["cam.focus"]) }] : []),
    { label: t("m3.visible"), run: k(["vis"]) },
  ];
  showMenu(x, y, items);
}

export { jumpKey };
