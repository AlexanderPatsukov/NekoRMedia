// The UV editor: a panel beside the 3D view (in edit mode) showing how the selected polygons lie on the texture.
// UV points are picked with a click or a box (Shift adds), moved by dragging or with G / R / S, a whole island
// with L; the buttons unwrap, project and pack. The texture is the material's picture, or a test grid.
// In texture paint mode it shows the picture itself with the UV layout over it, and the brush paints on it.
import { keyName, numberChar } from "../keymap";
import { t, type I18nKey } from "../i18n";
import { h, iconButton, showMenu, toast, type MenuItem } from "../ui";
import { checkerTexture } from "./build";
import { flatPicture, flatStrokeMove, flatStroking, type TexBrush } from "./texpaint";
import { beginFlatStroke, endFlatStroke, TX } from "./texui";
import { pic, slotOf } from "./texlayers";
import type { Viewport } from "./view";
import { edgeFaces, ekey, facesOf, type MeshData, type V3 } from "./mesh";
import type { Obj3 } from "./model";
import { changed, commit, E, nextRev, snap } from "./state";
import { cubeProject, cylinderProject, markSeams, repack, smartProject, sphereProject, unwrap, viewProject } from "./uv";
import { textureMenu } from "./texswap";

/** A UV point: a polygon's corner ("<face>:<corner>"). Corners of one vertex at the same UV move together. */
const sel = new Set<string>();
let hover = false;
let view = { x: 0, y: 0, s: 0 };
let modal: { kind: "grab" | "rotate" | "scale"; x0: number; y0: number; start: Map<string, [number, number]>; c: [number, number]; before: ReturnType<typeof snap>; typed: string } | null = null;
let mouse = { x: 0, y: 0 };

let getObj: () => Obj3 | undefined = () => undefined;
let toView: (o: Obj3) => ((p: V3) => [number, number]) | null = () => null;

export function setUvHooks(obj: () => Obj3 | undefined, viewFn: (o: Obj3) => ((p: V3) => [number, number]) | null) {
  getObj = obj;
  toView = viewFn;
}

/** In texture paint mode: the brush to paint with (null otherwise) and the 3D view that shows the model. */
let paintWith: () => { tb: TexBrush; view: Viewport } | null = () => null;
export function setUvPaint(f: typeof paintWith) {
  paintWith = f;
}
const painting = () => !!paintWith() && !!getObj()?.mat;
const penPressure = (e: PointerEvent) => (e.pointerType === "pen" ? Math.max(0.02, e.pressure || 0) : 1);

export const uvHover = () => hover;

/** The polygons the editor shows: the selected ones (all when none is selected). */
function shownFaces(m: MeshData): number[] {
  const f = painting() ? [] : facesOf(m, E.vsel);
  return f.length ? f : m.f.map((_, i) => i);
}

function ensureUv(m: MeshData) {
  if (!m.uv || m.uv.length !== m.f.length) m.uv = m.f.map((f, i) => (m.uv?.[i]?.length === f.length * 2 ? m.uv[i] : new Array(f.length * 2).fill(0)));
}

const key = (fi: number, c: number) => `${fi}:${c}`;
const parse = (k: string) => k.split(":").map(Number) as [number, number];

export function buildUvEditor(): HTMLElement & { render: () => void } {
  const cv = h("canvas", { class: "s3-uvcv", tabIndex: 0 }) as HTMLCanvasElement;
  const act = (ic: Parameters<typeof iconButton>[0], k: I18nKey, f: () => void) => iconButton(ic, t(k), f, "s3-tlb");
  const run = (label: I18nKey, f: (m: MeshData, faces: number[], o: Obj3) => void) => () => {
    const o = getObj();
    if (!o?.mesh) return;
    const b = snap();
    f(o.mesh, shownFaces(o.mesh), o);
    o.rev = nextRev();
    commit(b, t(label));
    fit();
  };
  const unwrapBtn = h("button", { class: "btn btn-sm", title: "U", onclick: (e: MouseEvent) => showMenu(e.clientX, e.clientY, uvMenu()) }, t("m3.uv.unwrapMenu"));
  const checkBtn = h("button", { class: "s3-segb s3-xr", title: t("m3.uv.checkerTip"), onclick: () => ((E.checker = !E.checker), changed("scene", "panels")) }, t("m3.uv.checker"));
  const texBtn = h("button", { class: "btn btn-sm", title: t("m3.tex.menuTip"), onclick: (e: MouseEvent) => {
    const o = getObj();
    if (o) showMenu(e.clientX, e.clientY, textureMenu(o));
  } }, t("m3.tex.menu"));
  const bar = h(
    "div",
    { class: "s3-uvbar" },
    h("span", { class: "s3-uvtitle" }, "UV"),
    unwrapBtn,
    act("focus", "m3.uv.fit", () => fit()),
    act("layoutGrid", "m3.uv.pack", run("m3.uv.pack", (m, f) => void repack(m, f))),
    texBtn,
    h("span", { class: "s3-sp" }),
    checkBtn,
    act("x", "m3.uv.close", () => ((E.uvOpen = false), changed("head", "scene"))),
  );
  const el = h("div", { class: "s3-uv" }, bar, h("div", { class: "s3-uvwrap" }, cv)) as unknown as HTMLElement & { render: () => void };

  const fit = () => {
    const w = cv.clientWidth,
      hh = cv.clientHeight;
    const s = Math.max(40, Math.min(w, hh) - 36);
    view = { x: (w - s) / 2, y: (hh + s) / 2, s };
    draw();
  };
  // UV (0…1, v up) to canvas pixels and back
  const px = (u: number, v: number): [number, number] => [view.x + u * view.s, view.y - v * view.s];
  const uvAt = (x: number, y: number): [number, number] => [(x - view.x) / view.s, (view.y - y) / view.s];

  const img = () => {
    const live = flatPicture();
    if (live) return live;
    const o = getObj();
    if (painting() && o?.mat && TX.ch !== "color") {
      const s = o.mat[slotOf(TX.ch)];
      const p = s ? pic(s, () => draw()) : null;
      if (p) return p;
    }
    const src = o?.mat?.map;
    const it = o ? E.view?.build.items.get(o.id) : undefined;
    const tex = src ? it?.real?.map : null;
    return (tex?.image as CanvasImageSource | undefined) ?? (checkerTexture().image as CanvasImageSource);
  };

  const draw = () => {
    const dpr = devicePixelRatio || 1;
    const w = cv.clientWidth,
      hh = cv.clientHeight;
    if (!w || !hh) return;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(hh * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(hh * dpr);
    }
    if (!view.s) return fit();
    const g = cv.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = "#2a2b2e";
    g.fillRect(0, 0, w, hh);
    const [x0, y1] = px(0, 0),
      [x1, y0] = px(1, 1);
    const paint = painting();
    g.globalAlpha = paint ? 1 : 0.55;
    try {
      g.drawImage(img(), x0, y0, x1 - x0, y1 - y0);
    } catch {
      // a picture still loading
    }
    g.globalAlpha = 1;
    g.strokeStyle = "rgba(255,255,255,0.25)";
    g.lineWidth = 1;
    g.strokeRect(x0 + 0.5, y0 + 0.5, x1 - x0, y1 - y0);
    const o = getObj();
    const m = o?.mesh;
    if (!m) return;
    const faces = shownFaces(m);
    if (!m.uv) {
      g.fillStyle = "rgba(255,255,255,0.7)";
      g.font = "12px Inter, sans-serif";
      g.textAlign = "center";
      g.fillText(t("m3.uv.none"), w / 2, 24);
      return;
    }
    if (paint) {
      // the layout faintly over the picture, and the brush
      g.strokeStyle = "rgba(255,255,255,0.28)";
      g.lineWidth = 1;
      g.beginPath();
      for (const fi of faces) {
        const u = m.uv[fi];
        if (!u) continue;
        m.f[fi].forEach((_, c) => {
          const [x, y] = px(u[c * 2], u[c * 2 + 1]);
          if (c) g.lineTo(x, y);
          else g.moveTo(x, y);
        });
        g.closePath();
      }
      g.stroke();
      const pw = paintWith();
      if (hover && pw) {
        const rr = Math.max(1, pw.tb.brush.size / 2);
        g.strokeStyle = "rgba(255,255,255,0.9)";
        g.lineWidth = 1.5;
        g.beginPath();
        g.arc(mouse.x, mouse.y, rr, 0, Math.PI * 2);
        g.stroke();
        g.strokeStyle = "rgba(0,0,0,0.45)";
        g.lineWidth = 1;
        g.beginPath();
        g.arc(mouse.x, mouse.y, rr + 1.5, 0, Math.PI * 2);
        g.stroke();
      }
      return;
    }
    // faces: fill the ones whose corners are all picked
    for (const fi of faces) {
      const u = m.uv[fi];
      if (!u) continue;
      const all = m.f[fi].every((_, c) => sel.has(key(fi, c)));
      g.beginPath();
      m.f[fi].forEach((_, c) => {
        const [x, y] = px(u[c * 2], u[c * 2 + 1]);
        if (c) g.lineTo(x, y);
        else g.moveTo(x, y);
      });
      g.closePath();
      if (all) {
        g.fillStyle = "rgba(255,154,31,0.22)";
        g.fill();
      }
      g.strokeStyle = "rgba(20,20,20,0.95)";
      g.lineWidth = 1;
      g.stroke();
    }
    // picked edges and points
    g.strokeStyle = "#ff9a1f";
    g.lineWidth = 1.5;
    for (const fi of faces) {
      const u = m.uv[fi];
      const f = m.f[fi];
      if (!u) continue;
      for (let c = 0; c < f.length; c++) {
        const d = (c + 1) % f.length;
        if (!sel.has(key(fi, c)) || !sel.has(key(fi, d))) continue;
        const [ax, ay] = px(u[c * 2], u[c * 2 + 1]),
          [bx, by] = px(u[d * 2], u[d * 2 + 1]);
        g.beginPath();
        g.moveTo(ax, ay);
        g.lineTo(bx, by);
        g.stroke();
      }
    }
    for (const fi of faces) {
      const u = m.uv[fi];
      if (!u) continue;
      m.f[fi].forEach((_, c) => {
        const [x, y] = px(u[c * 2], u[c * 2 + 1]);
        g.fillStyle = sel.has(key(fi, c)) ? "#ff9a1f" : "#111";
        g.fillRect(x - 2, y - 2, 4, 4);
      });
    }
    if (box) {
      g.strokeStyle = "rgba(255,255,255,0.8)";
      g.setLineDash([4, 3]);
      g.strokeRect(Math.min(box.x0, box.x1) + 0.5, Math.min(box.y0, box.y1) + 0.5, Math.abs(box.x1 - box.x0), Math.abs(box.y1 - box.y0));
      g.setLineDash([]);
    }
  };

  /** All corners of the same vertex sitting at the same UV as corner (fi, c). */
  const twins = (m: MeshData, faces: number[], fi: number, c: number): string[] => {
    const v = m.f[fi][c];
    const u = m.uv![fi][c * 2],
      w = m.uv![fi][c * 2 + 1];
    const out: string[] = [];
    for (const g of faces) {
      const k = m.f[g].indexOf(v);
      if (k >= 0 && Math.abs(m.uv![g][k * 2] - u) < 1e-6 && Math.abs(m.uv![g][k * 2 + 1] - w) < 1e-6) out.push(key(g, k));
    }
    return out;
  };

  const nearest = (x: number, y: number): [number, number] | null => {
    const m = getObj()?.mesh;
    if (!m?.uv) return null;
    let best: [number, number] | null = null,
      bd = 10;
    for (const fi of shownFaces(m))
      m.f[fi].forEach((_, c) => {
        const [px2, py2] = px(m.uv![fi][c * 2], m.uv![fi][c * 2 + 1]);
        const d = Math.hypot(px2 - x, py2 - y);
        if (d < bd) (bd = d), (best = [fi, c]);
      });
    return best;
  };

  /** Picks the island (polygons joined by shared UV edges) of the picked points. */
  const selectLinked = () => {
    const m = getObj()?.mesh;
    if (!m?.uv) return;
    const faces = shownFaces(m);
    const shown = new Set(faces);
    const ef = edgeFaces(m);
    const same = (a: number, b: number, v: number) => {
      const i = m.f[a].indexOf(v),
        j = m.f[b].indexOf(v);
      return Math.abs(m.uv![a][i * 2] - m.uv![b][j * 2]) < 1e-6 && Math.abs(m.uv![a][i * 2 + 1] - m.uv![b][j * 2 + 1]) < 1e-6;
    };
    const start = new Set([...sel].map((k) => parse(k)[0]));
    const seen = new Set(start);
    const q = [...start];
    while (q.length) {
      const fi = q.pop()!;
      const f = m.f[fi];
      for (let i = 0; i < f.length; i++) {
        const a = f[i],
          b = f[(i + 1) % f.length];
        for (const g of ef.get(ekey(a, b)) ?? []) if (!seen.has(g) && shown.has(g) && same(fi, g, a) && same(fi, g, b)) seen.add(g), q.push(g);
      }
    }
    for (const fi of seen) m.f[fi].forEach((_, c) => sel.add(key(fi, c)));
    draw();
  };

  const startModal = (kind: "grab" | "rotate" | "scale") => {
    const o = getObj();
    const m = o?.mesh;
    if (!m?.uv || !sel.size) return toast(t("m3.selectFirst"), "error");
    const start = new Map<string, [number, number]>();
    let cx = 0,
      cy = 0;
    for (const k of sel) {
      const [fi, c] = parse(k);
      if (!m.uv[fi]) continue;
      const p: [number, number] = [m.uv[fi][c * 2], m.uv[fi][c * 2 + 1]];
      start.set(k, p);
      cx += p[0];
      cy += p[1];
    }
    if (!start.size) return;
    modal = { kind, x0: mouse.x, y0: mouse.y, start, c: [cx / start.size, cy / start.size], before: snap(), typed: "" };
  };

  const updateModal = (shift: boolean, ctrl: boolean) => {
    const md = modal;
    const o = getObj();
    const m = o?.mesh;
    if (!md || !m?.uv) return;
    const [ux, uy] = uvAt(mouse.x, mouse.y),
      [sx, sy] = uvAt(md.x0, md.y0);
    const num = md.typed ? parseFloat(md.typed) : NaN;
    const [cx, cy] = md.c;
    for (const [k, p] of md.start) {
      const [fi, c] = parse(k);
      let x = p[0],
        y = p[1];
      if (md.kind === "grab") {
        let dx = ux - sx,
          dy = uy - sy;
        if (shift) (dx *= 0.1), (dy *= 0.1);
        if (ctrl) (dx = Math.round(dx * 32) / 32), (dy = Math.round(dy * 32) / 32);
        x += dx;
        y += dy;
      } else if (md.kind === "rotate") {
        let a = Math.atan2(uy - cy, ux - cx) - Math.atan2(sy - cy, sx - cx);
        if (Number.isFinite(num)) a = (num * Math.PI) / 180;
        if (ctrl) a = Math.round(a / (Math.PI / 36)) * (Math.PI / 36);
        const cs = Math.cos(a),
          sn = Math.sin(a);
        x = cx + (p[0] - cx) * cs - (p[1] - cy) * sn;
        y = cy + (p[0] - cx) * sn + (p[1] - cy) * cs;
      } else {
        let f = Math.hypot(ux - cx, uy - cy) / Math.max(1e-6, Math.hypot(sx - cx, sy - cy));
        if (Number.isFinite(num)) f = num;
        if (ctrl) f = Math.round(f * 10) / 10;
        x = cx + (p[0] - cx) * f;
        y = cy + (p[1] - cy) * f;
      }
      m.uv[fi][c * 2] = x;
      m.uv[fi][c * 2 + 1] = y;
    }
    o!.rev = nextRev();
    changed("scene");
    draw();
  };

  const endModal = (ok: boolean) => {
    const md = modal;
    modal = null;
    const o = getObj();
    if (!md || !o?.mesh?.uv) return;
    if (!ok) {
      for (const [k, p] of md.start) {
        const [fi, c] = parse(k);
        o.mesh.uv[fi][c * 2] = p[0];
        o.mesh.uv[fi][c * 2 + 1] = p[1];
      }
      o.rev = nextRev();
      changed("scene");
    } else commit(md.before, t("m3.uv.move"));
    draw();
  };

  let box: { x0: number; y0: number; x1: number; y1: number } | null = null;
  let pan: { x: number; y: number; vx: number; vy: number } | null = null;
  let drag: { x: number; y: number; add: boolean; moved: boolean } | null = null;
  const local = (e: MouseEvent) => {
    const r = cv.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  let strokeBefore: ReturnType<typeof snap> | null = null;
  cv.addEventListener("pointerenter", () => (hover = true));
  cv.addEventListener("pointerleave", () => ((hover = false), painting() && draw()));
  cv.addEventListener("pointerdown", (e) => {
    const p = local(e);
    mouse = p;
    cv.focus({ preventScroll: true });
    if (modal) return endModal(e.button === 0);
    cv.setPointerCapture(e.pointerId);
    if (e.button === 1 || (e.button === 0 && e.altKey)) {
      pan = { x: p.x, y: p.y, vx: view.x, vy: view.y };
      return;
    }
    if (e.button !== 0) return;
    const pw = paintWith();
    const po = getObj();
    if (pw && po?.mat) {
      const before = snap();
      const at = (x: number, y: number) => {
        const r = cv.getBoundingClientRect();
        return uvAt(x - r.left, y - r.top);
      };
      if (TX.src === "clone" && (e.ctrlKey || e.metaKey)) {
        TX.cloneUv = at(e.clientX, e.clientY);
        toast(t("m3.tl.cloneSet"));
        return;
      }
      if (beginFlatStroke(pw.view, po, at, e.clientX, e.clientY, penPressure(e), 1 / view.s, draw)) strokeBefore = before;
      else if (TX.src !== "clone" || TX.cloneUv) toast(t("m3.tp.notReady"), "error");
      return;
    }
    const hit = nearest(p.x, p.y);
    if (hit && sel.has(key(hit[0], hit[1])) && !e.shiftKey) {
      // dragging a picked point moves the picked points
      drag = { x: p.x, y: p.y, add: false, moved: false };
      return;
    }
    drag = { x: p.x, y: p.y, add: e.shiftKey || e.ctrlKey, moved: false };
  });
  cv.addEventListener("pointermove", (e) => {
    const p = local(e);
    mouse = p;
    if (modal) return updateModal(e.shiftKey, e.ctrlKey);
    if (flatStroking()) return flatStrokeMove(e.clientX, e.clientY, penPressure(e));
    if (painting() && !pan) return draw();
    if (pan) {
      view.x = pan.vx + (p.x - pan.x);
      view.y = pan.vy + (p.y - pan.y);
      return draw();
    }
    if (!drag) return;
    if (!drag.moved && Math.hypot(p.x - drag.x, p.y - drag.y) < 4) return;
    if (!drag.moved) {
      drag.moved = true;
      const hit = nearest(drag.x, drag.y);
      if (!drag.add && hit && sel.has(key(hit[0], hit[1]))) {
        mouse = { x: drag.x, y: drag.y };
        startModal("grab");
        mouse = p;
        drag = null;
        return updateModal(e.shiftKey, e.ctrlKey);
      }
    }
    box = { x0: drag.x, y0: drag.y, x1: p.x, y1: p.y };
    draw();
  });
  cv.addEventListener("pointerup", (e) => {
    if (modal && e.button === 0) return endModal(true);
    pan = null;
    if (flatStroking()) {
      const o = getObj();
      if (endFlatStroke(o) && strokeBefore) commit(strokeBefore, t("m3.tp.stroke"));
      strokeBefore = null;
      changed("scene", "panels");
      return draw();
    }
    const d = drag;
    drag = null;
    const m = getObj()?.mesh;
    if (!d || !m?.uv) return;
    const faces = shownFaces(m);
    if (box) {
      const b = { x0: Math.min(box.x0, box.x1), y0: Math.min(box.y0, box.y1), x1: Math.max(box.x0, box.x1), y1: Math.max(box.y0, box.y1) };
      box = null;
      if (!d.add) sel.clear();
      for (const fi of faces)
        m.f[fi].forEach((_, c) => {
          const [x, y] = px(m.uv![fi][c * 2], m.uv![fi][c * 2 + 1]);
          if (x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1) sel.add(key(fi, c));
        });
      return draw();
    }
    const hit = nearest(d.x, d.y);
    if (!d.add) sel.clear();
    if (hit) {
      const tw = twins(m, faces, hit[0], hit[1]);
      const on = sel.has(key(hit[0], hit[1]));
      for (const k of tw) on && d.add ? sel.delete(k) : sel.add(k);
    }
    draw();
  });
  cv.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    if (modal) return endModal(false);
    showMenu(e.clientX, e.clientY, uvMenu());
  });
  cv.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const p = local(e);
      const k = Math.pow(1.0015, -e.deltaY);
      view.x = p.x - (p.x - view.x) * k;
      view.y = p.y - (p.y - view.y) * k;
      view.s *= k;
      draw();
    },
    { passive: false },
  );

  /** The unwrap menu (U in edit mode, and the button). */
  function uvMenu(): MenuItem[] {
    return [
      { label: t("m3.uv.unwrap"), run: run("m3.uv.unwrap", (m, f) => void unwrap(m, f)) },
      { label: t("m3.uv.smart"), run: run("m3.uv.smart", (m, f) => void smartProject(m, 66, f)) },
      { sep: true },
      { label: t("m3.uv.cube"), run: run("m3.uv.cube", (m, f) => cubeProject(m, f)) },
      { label: t("m3.uv.cylinder"), run: run("m3.uv.cylinder", (m, f) => cylinderProject(m, f)) },
      { label: t("m3.uv.sphere"), run: run("m3.uv.sphere", (m, f) => sphereProject(m, f)) },
      {
        label: t("m3.uv.fromView"),
        run: run("m3.uv.fromView", (m, f, o) => {
          const fn = toView(o);
          if (fn) viewProject(m, fn, f);
        }),
      },
      { sep: true },
      { label: t("m3.uv.markSeam"), shortcut: "Ctrl+E", run: seamCmd(true) },
      { label: t("m3.uv.clearSeam"), run: seamCmd(false) },
      { label: t("m3.uv.pack"), run: run("m3.uv.pack", (m, f) => void repack(m, f)) },
    ];
  }
  uvMenuFn = uvMenu;

  /** Keys while the mouse is over the editor. */
  uvKeyFn = (e: KeyboardEvent) => {
    const k = keyName(e);
    if (modal) {
      if (k === "escape") return endModal(false), true;
      if (k === "enter") return endModal(true), true;
      const ch = numberChar(e);
      if (ch) return (modal.typed += ch), updateModal(e.shiftKey, e.ctrlKey), true;
      if (k === "backspace") return (modal.typed = modal.typed.slice(0, -1)), updateModal(e.shiftKey, e.ctrlKey), true;
      return true;
    }
    if (painting()) {
      if (k === "home" || k === ".") return fit(), true;
      return false;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) {
      if (k === "a" && e.altKey) return sel.clear(), draw(), true;
      return false;
    }
    if (k === "g" || k === "r" || k === "s") return startModal(k === "g" ? "grab" : k === "r" ? "rotate" : "scale"), true;
    if (k === "a") {
      const m = getObj()?.mesh;
      if (!m?.uv) return true;
      const all = shownFaces(m).flatMap((fi) => m.f[fi].map((_, c) => key(fi, c)));
      const every = all.every((x) => sel.has(x));
      sel.clear();
      if (!every) all.forEach((x) => sel.add(x));
      draw();
      return true;
    }
    if (k === "l") return selectLinked(), true;
    if (k === "u") return showMenu(mouse.x + cv.getBoundingClientRect().left, mouse.y + cv.getBoundingClientRect().top, uvMenu()), true;
    if (k === "home" || k === ".") return fit(), true;
    return false;
  };

  el.render = () => {
    checkBtn.classList.toggle("on", !!E.checker);
    checkBtn.hidden = painting();
    texBtn.hidden = !getObj()?.mat;
    // forget picks on polygons that no longer exist
    const m = getObj()?.mesh;
    if (m) for (const k of [...sel]) if (!m.f[parse(k)[0]]) sel.delete(k);
    ensureCanvas();
    draw();
  };
  const ensureCanvas = () => {
    if (!view.s && cv.clientWidth) fit();
  };
  new ResizeObserver(() => draw()).observe(cv);
  return el;
}

function seamCmd(on: boolean) {
  return () => {
    const o = getObj();
    if (!o?.mesh || E.vsel.size < 2) return toast(t("m3.selectFirst"), "error");
    const b = snap();
    markSeams(o.mesh, E.vsel, on);
    o.rev = nextRev();
    commit(b, t(on ? "m3.uv.markSeam" : "m3.uv.clearSeam"));
  };
}

let uvMenuFn: (() => MenuItem[]) | null = null;
let uvKeyFn: ((e: KeyboardEvent) => boolean) | null = null;

/** The unwrap menu at a point (U in the 3D view's edit mode). */
export function showUvMenu(x: number, y: number) {
  if (uvMenuFn) showMenu(x, y, uvMenuFn());
  else {
    // the editor is not built yet: the same commands straight away
    const o = getObj();
    if (!o?.mesh) return;
    const go = (label: I18nKey, f: (m: MeshData, faces: number[]) => void) => () => {
      const b = snap();
      const faces = facesOf(o.mesh!, E.vsel);
      f(o.mesh!, faces.length ? faces : o.mesh!.f.map((_, i) => i));
      o.rev = nextRev();
      commit(b, t(label));
    };
    showMenu(x, y, [
      { label: t("m3.uv.unwrap"), run: go("m3.uv.unwrap", (m, f) => void unwrap(m, f)) },
      { label: t("m3.uv.smart"), run: go("m3.uv.smart", (m, f) => void smartProject(m, 66, f)) },
      { sep: true },
      { label: t("m3.uv.cube"), run: go("m3.uv.cube", (m, f) => cubeProject(m, f)) },
      { label: t("m3.uv.cylinder"), run: go("m3.uv.cylinder", (m, f) => cylinderProject(m, f)) },
      { label: t("m3.uv.sphere"), run: go("m3.uv.sphere", (m, f) => sphereProject(m, f)) },
      { sep: true },
      { label: t("m3.uv.markSeam"), shortcut: "Ctrl+E", run: seamCmd(true) },
      { label: t("m3.uv.clearSeam"), run: seamCmd(false) },
    ]);
  }
}

export const markSeamCmd = (on: boolean) => seamCmd(on)();

/** Keys for the UV editor while the mouse is over it. */
export const uvKey = (e: KeyboardEvent) => (hover && uvKeyFn ? uvKeyFn(e) : false);

export { ensureUv };
