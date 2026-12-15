// «Презентації»: a slide editor for .pptx. Slides on the left, the slide on a stage, shapes moved and sized with
// the mouse, text typed in place, and a full-screen show. Reading and writing the file is pptx.ts; this is the window.
import { dialog, h, icon, showMenu, toast, type IconName, type MenuItem } from "../ui";
import { askSave, baseName, extOf, pickFile, readPath, saveBytes, savePdf, printHtml, type Opened } from "./files";
import { big, bigMenu, ribbon, rows } from "./ribbon";
import { tt, type I18nOff } from "./l10n";
import { DESIGNS, TRANSITIONS, copyShape, isTable, newPackage, newSlide, newTable, parasHtml, presetPath, readPkg, readPptx, refreshTable, scaleTable, setCellText, solidOf, tableMerged, tableOp, writePptx, type Deck, type Para, type Run, type Shape, type Slide, type TableOp, type Transition } from "./pptx";
import { isCfb } from "./cfb";

let root: HTMLElement | null = null;
let shown = false;
let deck: Deck;
let cur = 0;
let sel: Shape | null = null;
let editing: { shape: Shape; body: HTMLElement; before: Snapshot } | null = null;
let filePath: string | null = null;
let fileName = "";
let dirty = false;
let zoom = 1;
let fit = true;
let panelEl: HTMLElement, stageEl: HTMLElement, statusEl: HTMLElement, titleEl: HTMLElement, slideHost: HTMLElement;
let fontSel: HTMLSelectElement, sizeSel: HTMLSelectElement;
const btns = new Map<string, HTMLButtonElement>();
let clip: Shape[] = [];
/** shapes selected with Shift besides `sel`; they count only while `of` is still the selected one */
let more: { of: Shape | null; list: Shape[] } = { of: null, list: [] };
/** a table whose cells are being typed in */
let tblEdit: { shape: Shape; el: HTMLElement; before: Snapshot } | null = null;
let tblCell = { r: 0, c: 0 };
let notesEl: HTMLTextAreaElement, notesBox: HTMLElement;
let notesBefore: Snapshot | null = null;
/** everything selected, the main shape first */
function selection(): Shape[] {
  if (!sel || !deck || !slide().shapes.includes(sel)) return [];
  return [sel, ...(more.of === sel ? more.list.filter((x) => x !== sel && slide().shapes.includes(x)) : [])];
}

export const slidesActive = () => shown;
export const slidesDirty = () => dirty;
const slide = () => deck.slides[cur];
const PX = 4 / 3; // CSS pixels in a point

// ------------------------------------------------------------------ undo
interface Snapshot {
  slides: Slide[];
  cur: number;
}
const undoStack: Snapshot[] = [];
const redoStack: Snapshot[] = [];
const cloneShape = (s: Shape): Shape => ({ ...s, tbl: s.tbl ? structuredClone(s.tbl) : undefined, paras: s.paras ? structuredClone(s.paras) : null, kids: s.kids?.map(cloneShape), mod: s.mod ? { ...s.mod } : undefined, crop: s.crop ? [...s.crop] as Shape["crop"] : undefined });
const snap = (): Snapshot => ({ slides: deck.slides.map((s) => ({ ...s, shapes: s.shapes.map(cloneShape) })), cur });

function push(s: Snapshot = snap()) {
  undoStack.push(s);
  if (undoStack.length > 80) undoStack.shift();
  redoStack.length = 0;
}
function restore(s: Snapshot) {
  tblEdit = null;
  deck.slides = s.slides;
  cur = Math.min(s.cur, deck.slides.length - 1);
  sel = null;
  changed(true);
}
/** text being typed, in a shape or a table, goes in */
function endEdits() {
  if (editing) commitEdit();
  if (tblEdit) commitTable();
}
function undo() {
  if (editing || tblEdit) return void document.execCommand("undo");
  const s = undoStack.pop();
  if (!s) return;
  redoStack.push(snap());
  restore(s);
}
function redo() {
  if (editing || tblEdit) return void document.execCommand("redo");
  const s = redoStack.pop();
  if (!s) return;
  undoStack.push(snap());
  restore(s);
}
function changed(all = false) {
  dirty = true;
  refreshTitle();
  renderStage();
  if (all) renderPanel();
  else renderThumb(cur);
  refresh();
}

// ------------------------------------------------------------------ drawing a slide
const pt = (v: number) => `${Math.round(v * 100) / 100}pt`;
/** a placeholder's hint while it is empty */
function promptOf(s: Shape): string {
  if (s.prompt && s.prompt.trim()) return s.prompt.trim();
  const k: Record<string, I18nOff> = { title: "sl.pTitle", ctrTitle: "sl.pTitle", subTitle: "sl.pSub", pic: "sl.pPic" };
  return tt(k[s.ph ?? ""] ?? "sl.pText");
}
function geomEl(s: Shape): HTMLElement | SVGElement | null {
  const flip = s.flipH || s.flipV ? `scale(${s.flipH ? -1 : 1},${s.flipV ? -1 : 1})` : "";
  const fill = s.fill;
  const lw = s.line ? Math.max(0.5, s.lineW) : 0;
  if (s.kind === "cxn" || s.geom === "line" || s.geom.includes("Connector")) {
    const id = `m${Math.random().toString(36).slice(2, 8)}`;
    const w = Math.max(s.w, 0.01), hh = Math.max(s.h, 0.01);
    const svg = new DOMParser().parseFromString(`<svg xmlns="http://www.w3.org/2000/svg" class="sl-svg" viewBox="0 0 ${w} ${hh}" preserveAspectRatio="none" style="overflow:visible${flip ? `;transform:${flip}` : ""}"><defs><marker id="${id}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="4" markerHeight="4" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 z" fill="${s.line ?? "#000"}"/></marker></defs><line x1="0" y1="0" x2="${w}" y2="${hh}" stroke="${s.line ?? "#000"}" stroke-width="${Math.max(0.75, s.lineW)}" vector-effect="non-scaling-stroke"${s.dash ? ' stroke-dasharray="6 4"' : ""}${s.headEnd ? ` marker-start="url(#${id})"` : ""}${s.tailEnd ? ` marker-end="url(#${id})"` : ""}/></svg>`, "image/svg+xml").documentElement;
    return document.importNode(svg, true) as unknown as SVGElement;
  }
  if (s.kind === "pic") {
    const wrap = h("div", { class: "sl-geo sl-pic" });
    if (s.img) {
      const im = h("img", { src: s.img, draggable: false }) as HTMLImageElement;
      if (s.crop) {
        const [l, t, r, b] = s.crop;
        const fw = 1 / Math.max(0.01, 1 - l - r), fh = 1 / Math.max(0.01, 1 - t - b);
        Object.assign(im.style, { position: "absolute", width: `${fw * 100}%`, height: `${fh * 100}%`, left: `${-l * fw * 100}%`, top: `${-t * fh * 100}%` });
      }
      if (flip) im.style.transform = flip;
      wrap.append(im);
    } else if (s.html) wrap.innerHTML = s.html;
    if (s.line) wrap.style.outline = `${pt(lw)} solid ${s.line}`;
    if (s.geom === "ellipse") wrap.style.borderRadius = "50%";
    return wrap;
  }
  const d = s.geom === "cust" ? s.svg : presetPath(s.geom, s.w, s.h);
  if (d && (s.fill || s.line)) {
    const [vw, vh] = s.geom === "cust" && s.vb ? s.vb : [s.w, s.h];
    const f = solidOf(fill);
    const svg = new DOMParser().parseFromString(`<svg xmlns="http://www.w3.org/2000/svg" class="sl-svg" viewBox="0 0 ${Math.max(vw, 0.01)} ${Math.max(vh, 0.01)}" preserveAspectRatio="none"${flip ? ` style="transform:${flip}"` : ""}><path d="${d}" fill="${f ?? "none"}" stroke="${s.line ?? "none"}" stroke-width="${lw}" vector-effect="non-scaling-stroke"${s.dash ? ' stroke-dasharray="6 4"' : ""}/></svg>`, "image/svg+xml").documentElement;
    return document.importNode(svg, true) as unknown as SVGElement;
  }
  if (!fill && !s.line) return null;
  const g = h("div", { class: "sl-geo" });
  if (fill) g.style.background = fill;
  if (s.line) g.style.border = `${pt(lw)} ${s.dash ? "dashed" : "solid"} ${s.line}`;
  if (s.geom === "ellipse") g.style.borderRadius = "50%";
  else if (s.geom === "roundRect") g.style.borderRadius = pt(Math.min(s.w, s.h) * 0.1667);
  else if (s.geom === "round2SameRect") g.style.borderRadius = `${pt(Math.min(s.w, s.h) * 0.1667)} ${pt(Math.min(s.w, s.h) * 0.1667)} 0 0`;
  return g;
}
function shapeEl(s: Shape, mode: "edit" | "thumb" | "show", i = -1): HTMLElement {
  const e = h("div", { class: "sl-sh" });
  Object.assign(e.style, { left: pt(s.x), top: pt(s.y), width: pt(s.w), height: pt(s.h) });
  if (s.rot) e.style.transform = `rotate(${s.rot}deg)`;
  if (i >= 0) e.dataset.i = String(i);
  if (s.kind === "grp" && s.kids) {
    for (const k of s.kids) e.append(shapeEl(k, mode));
    return e;
  }
  const g = geomEl(s);
  if (g) e.append(g);
  if (s.kind === "frame" && s.html) {
    const f = h("div", { class: "sl-frame" });
    f.innerHTML = s.html;
    f.querySelectorAll<HTMLElement>(".sl-obj").forEach((o) => (o.textContent = tt(o.dataset.what === "chart" ? "sl.chart" : o.dataset.what === "diagram" ? "sl.diagram" : "sl.object")));
    e.append(f);
  }
  if (s.paras) {
    const tx = h("div", { class: `sl-tx sl-a-${s.anchor}` });
    tx.style.padding = s.inset.map(pt).join(" ").replace(/(\S+) (\S+) (\S+) (\S+)/, "$2 $3 $4 $1");
    if (!s.wrap) tx.classList.add("sl-nowrap");
    const body = h("div", { class: "sl-body" });
    body.innerHTML = parasHtml(s.paras);
    tx.append(body);
    const empty = !s.paras.some((p) => p.runs.some((r) => r.t));
    if (empty && s.prompt !== undefined && mode === "edit") {
      const p0 = s.paras[0];
      const hint = h("div", { class: "sl-prompt" }, promptOf(s));
      if (p0) Object.assign(hint.style, { fontSize: pt(p0.size), fontFamily: `'${p0.font}'`, textAlign: { l: "left", ctr: "center", r: "right", just: "left" }[p0.align] });
      tx.append(hint);
      e.classList.add("sl-empty");
    }
    e.append(tx);
  }
  return e;
}
function slideEl(sl: Slide, mode: "edit" | "thumb" | "show"): HTMLElement {
  const e = h("div", { class: `sl-slide sl-${mode}` });
  Object.assign(e.style, { width: pt(deck.w), height: pt(deck.h), background: sl.bg });
  for (const s of sl.under) e.append(shapeEl(s, mode));
  sl.shapes.forEach((s, i) => {
    if (!s.ghost) e.append(shapeEl(s, mode, i));
  });
  return e;
}

// ------------------------------------------------------------------ the stage
let slideNode: HTMLElement | null = null;
let selBox: HTMLElement | null = null;
function fitZoom() {
  if (!fit || !stageEl) return;
  const w = stageEl.clientWidth - 48, hh = stageEl.clientHeight - 48;
  zoom = Math.max(0.1, Math.min(w / (deck.w * PX), hh / (deck.h * PX)));
}
function renderStage() {
  if (!root || !deck) return;
  if (editing || tblEdit) return; // the slide being typed in stays as it is
  if (notesEl && document.activeElement !== notesEl) notesEl.value = slide().notes ?? "";
  fitZoom();
  const sl = slide();
  slideNode = slideEl(sl, "edit");
  slideNode.style.setProperty("--z", String(zoom));
  slideNode.style.transform = `scale(${zoom})`;
  slideHost.style.width = `${deck.w * PX * zoom}px`;
  slideHost.style.height = `${deck.h * PX * zoom}px`;
  slideHost.replaceChildren(slideNode);
  drawSel();
  renderStatus();
}
function drawSel() {
  selBox?.remove();
  selBox = null;
  slideNode?.querySelectorAll(".sl-more").forEach((x) => x.remove());
  if (!sel || !slideNode || !slide().shapes.includes(sel)) return;
  const s = sel;
  const b = h("div", { class: "sl-sel" });
  Object.assign(b.style, { left: pt(s.x), top: pt(s.y), width: pt(Math.max(s.w, 0.5)), height: pt(Math.max(s.h, 0.5)) });
  if (s.rot) b.style.transform = `rotate(${s.rot}deg)`;
  if (!editing && !tblEdit) {
    for (const [hx, hy] of [[-1, -1], [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0]]) {
      const k = h("div", { class: "sl-hd", "data-hx": hx, "data-hy": hy });
      Object.assign(k.style, { left: `${(hx + 1) * 50}%`, top: `${(hy + 1) * 50}%`, cursor: cursorFor(hx, hy, s.rot) });
      b.append(k);
    }
    if (s.kind !== "cxn") b.append(h("div", { class: "sl-rot", title: tt("sl.rotate") }));
  } else b.classList.add("sl-editing");
  slideNode.append(b);
  selBox = b;
  for (const o of selection().slice(1)) {
    const x = h("div", { class: "sl-sel sl-more" });
    Object.assign(x.style, { left: pt(o.x), top: pt(o.y), width: pt(Math.max(o.w, 0.5)), height: pt(Math.max(o.h, 0.5)) });
    if (o.rot) x.style.transform = `rotate(${o.rot}deg)`;
    b.before(x);
  }
}
function cursorFor(hx: number, hy: number, rot: number) {
  const a = (((Math.atan2(hy, hx) * 180) / Math.PI + rot + 360 + 22.5) % 180) / 45;
  return ["ew-resize", "nwse-resize", "ns-resize", "nesw-resize"][Math.floor(a) % 4];
}
/** a point on the slide, in points, from the mouse */
function slidePt(e: MouseEvent): [number, number] {
  const r = slideHost.getBoundingClientRect();
  return [(e.clientX - r.left) / zoom / PX, (e.clientY - r.top) / zoom / PX];
}
function shapeAt(e: MouseEvent): Shape | null {
  const t = (e.target as Element).closest?.(".sl-sh[data-i]") as HTMLElement | null;
  if (!t || !slideNode?.contains(t)) return null;
  return slide().shapes[+t.dataset.i!] ?? null;
}
function select(s: Shape | null) {
  if (editing && editing.shape !== s) commitEdit();
  if (tblEdit && tblEdit.shape !== s) commitTable();
  sel = s;
  more = { of: null, list: [] };
  drawSel();
  refresh();
}
function onStageDown(e: MouseEvent) {
  if (e.button !== 0) return;
  if (editing && editing.body.contains(e.target as Node)) return;
  if (tblEdit) {
    if (tblEdit.el.contains(e.target as Node)) return;
    // the shape under the mouse is found before the table's edit redraws the slide
    const hit = shapeAt(e);
    commitTable();
    select(hit);
    if (hit) {
      e.preventDefault();
      dragMove(e, hit);
    }
    return;
  }
  const hd = (e.target as HTMLElement).closest?.(".sl-hd, .sl-rot") as HTMLElement | null;
  if (hd && sel) {
    e.preventDefault();
    return hd.classList.contains("sl-rot") ? dragRotate(e, sel) : dragResize(e, sel, +hd.dataset.hx!, +hd.dataset.hy!);
  }
  const s = shapeAt(e);
  endEdits();
  if (e.shiftKey && s && sel && sel !== s) {
    // Shift adds a shape to the selection, or takes it out
    e.preventDefault();
    const list = selection().slice(1);
    more = { of: sel, list: list.includes(s) ? list.filter((x) => x !== s) : [...list, s] };
    drawSel();
    refresh();
    if (more.list.includes(s)) dragMove(e, s);
    return;
  }
  if (!selection().includes(s!)) select(s);
  if (!s) return;
  e.preventDefault();
  stageEl.focus({ preventScroll: true });
  dragMove(e, s);
}
function track(e0: MouseEvent, move: (dx: number, dy: number, e: MouseEvent) => void, done?: (moved: boolean) => void) {
  const [x0, y0] = slidePt(e0);
  let moved = false;
  const before = snap();
  const mm = (e: MouseEvent) => {
    const [x, y] = slidePt(e);
    if (!moved && Math.hypot(e.clientX - e0.clientX, e.clientY - e0.clientY) < 3) return;
    moved = true;
    move(x - x0, y - y0, e);
    renderStage();
  };
  const mu = () => {
    removeEventListener("mousemove", mm);
    removeEventListener("mouseup", mu);
    if (moved) {
      push(before);
      changed();
    }
    done?.(moved);
  };
  addEventListener("mousemove", mm);
  addEventListener("mouseup", mu);
}
/** where the other shapes' edges and the slide's middle are, for snapping */
function guides(s: Shape) {
  const xs = [0, deck.w / 2, deck.w], ys = [0, deck.h / 2, deck.h];
  const moving = selection().includes(s) ? selection() : [s];
  for (const o of slide().shapes) {
    if (moving.includes(o) || o.ghost) continue;
    xs.push(o.x, o.x + o.w / 2, o.x + o.w);
    ys.push(o.y, o.y + o.h / 2, o.y + o.h);
  }
  return { xs, ys };
}
function snapTo(v: number[], lines: number[], tol: number): number {
  let best = 0, bd = tol;
  for (const a of v) for (const l of lines) if (Math.abs(l - a) < bd) {
    bd = Math.abs(l - a);
    best = l - a;
  }
  return best;
}
function dragMove(e0: MouseEvent, s: Shape) {
  const x0 = s.x, y0 = s.y;
  const g = guides(s);
  const others = selection().filter((o) => o !== s).map((o) => ({ o, x: o.x, y: o.y }));
  track(e0, (dx, dy, e) => {
    let x = x0 + dx, y = y0 + dy;
    if (e.shiftKey) Math.abs(dx) > Math.abs(dy) ? (y = y0) : (x = x0);
    if (!e.altKey) {
      const tol = 5 / zoom;
      x += snapTo([x, x + s.w / 2, x + s.w], g.xs, tol);
      y += snapTo([y, y + s.h / 2, y + s.h], g.ys, tol);
    }
    s.x = x;
    s.y = y;
    s.mod = { ...s.mod, xfrm: true };
    for (const k of others) {
      k.o.x = k.x + x - x0;
      k.o.y = k.y + y - y0;
      k.o.mod = { ...k.o.mod, xfrm: true };
    }
  });
}
function dragResize(e0: MouseEvent, s: Shape, hx: number, hy: number) {
  const o = { x: s.x, y: s.y, w: s.w, h: s.h };
  const kids0 = s.kids?.map((k) => ({ x: k.x, y: k.y, w: k.w, h: k.h }));
  const a = (s.rot * Math.PI) / 180, cos = Math.cos(a), sin = Math.sin(a);
  const line = s.kind === "cxn";
  track(e0, (dx, dy, e) => {
    let lx = dx * cos + dy * sin, ly = -dx * sin + dy * cos;
    let w = o.w + hx * lx, hh = o.h + hy * ly;
    if (e.shiftKey && hx && hy && o.w && o.h) {
      const k = Math.max(w / o.w, hh / o.h);
      w = o.w * k;
      hh = o.h * k;
    }
    const min = line ? 0 : 4;
    if (w < min) w = min;
    if (hh < min) hh = min;
    if (!hx) w = o.w;
    if (!hy) hh = o.h;
    lx = (w - o.w) * hx;
    ly = (hh - o.h) * hy;
    // the opposite edge stays put: the centre moves by half the growth, turned with the shape
    const cx = (lx * (hx ? 1 : 0)) / 2 * (hx || 1), cy = (ly * (hy ? 1 : 0)) / 2 * (hy || 1);
    const gx = cx * cos - cy * sin, gy = cx * sin + cy * cos;
    const mx = o.x + o.w / 2 + gx, my = o.y + o.h / 2 + gy;
    s.w = w;
    s.h = hh;
    s.x = mx - w / 2;
    s.y = my - hh / 2;
    if (s.kids && kids0) {
      const fx = o.w ? w / o.w : 1, fy = o.h ? hh / o.h : 1;
      s.kids.forEach((k, i) => Object.assign(k, { x: kids0[i].x * fx, y: kids0[i].y * fy, w: kids0[i].w * fx, h: kids0[i].h * fy }));
    }
    s.mod = { ...s.mod, xfrm: true };
  }, (moved) => {
    if (!moved || !isTable(s) || !o.w || !o.h) return;
    scaleTable(s, s.w / o.w, s.h / o.h);
    refreshTable(deck, slide(), s);
    changed();
  });
}
function dragRotate(e0: MouseEvent, s: Shape) {
  const cx = s.x + s.w / 2, cy = s.y + s.h / 2;
  track(e0, (_dx, _dy, e) => {
    const [x, y] = slidePt(e);
    let a = (Math.atan2(y - cy, x - cx) * 180) / Math.PI + 90;
    if (e.shiftKey) a = Math.round(a / 15) * 15;
    else if (Math.abs(((a % 90) + 90) % 90) < 3 || Math.abs(((a % 90) + 90) % 90) > 87) a = Math.round(a / 90) * 90;
    s.rot = ((a % 360) + 360) % 360;
    s.mod = { ...s.mod, xfrm: true };
  });
}

// ------------------------------------------------------------------ text editing
function startEdit(s: Shape, at?: MouseEvent) {
  if (isTable(s)) return startTableEdit(s, at);
  if (s.kind !== "sp" || !s.paras) return;
  endEdits();
  sel = s;
  renderStage();
  const i = slide().shapes.indexOf(s);
  const el = slideNode!.querySelector<HTMLElement>(`.sl-sh[data-i="${i}"]`);
  const body = el?.querySelector<HTMLElement>(".sl-body");
  if (!el || !body) return;
  el.classList.remove("sl-empty");
  el.querySelector(".sl-prompt")?.remove();
  el.classList.add("sl-editing-sh");
  editing = { shape: s, body, before: snap() };
  body.contentEditable = "true";
  body.spellcheck = true;
  body.lang = "uk";
  body.focus({ preventScroll: true });
  drawSel();
  const r = at ? document.caretRangeFromPoint?.(at.clientX, at.clientY) : null;
  const range = r && body.contains(r.startContainer) ? r : document.createRange();
  if (!(r && body.contains(r.startContainer))) {
    range.selectNodeContents(body);
    if (!at) range.collapse(false);
  }
  getSelection()?.removeAllRanges();
  getSelection()?.addRange(range);
  body.addEventListener("input", () => {
    dirty = true;
    refreshTitle();
    growBox();
  });
  refresh();
}
/** a text box that grows with its text */
function growBox() {
  if (!editing || !editing.shape.grow) return;
  const s = editing.shape;
  const tx = editing.body.parentElement!;
  const need = (editing.body.scrollHeight / PX) + s.inset[1] + s.inset[3];
  if (Math.abs(need - s.h) > 0.5) {
    s.h = need;
    s.mod = { ...s.mod, xfrm: true };
    const el = tx.parentElement!;
    el.style.height = pt(s.h);
    if (selBox) selBox.style.height = pt(s.h);
  }
}
const hexOf = (c: string) => {
  const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(c);
  return m ? "#" + [m[1], m[2], m[3]].map((x) => (+x).toString(16).padStart(2, "0")).join("") : c;
};
/** the edited text back into paragraphs: what the browser shows is what gets saved */
function readParas(body: HTMLElement, old: Para[]): Para[] {
  // stray text typed straight into the box goes into a paragraph
  const loose = [...body.childNodes].filter((n) => n.nodeType === 3 || (n instanceof HTMLElement && !/^(P|DIV|UL|OL|LI)$/.test(n.tagName)));
  if (loose.length) {
    const p = document.createElement("p");
    body.insertBefore(p, loose[0]);
    p.append(...loose);
  }
  const blocks = [...body.querySelectorAll<HTMLElement>(":scope > p, :scope > div, :scope li")];
  const ptOf = (v: string) => (v ? parseFloat(v) * (v.endsWith("px") ? 0.75 : 1) : 0);
  return blocks.map((b, i) => {
    const base = old[Math.min(i, old.length - 1)];
    const cs = getComputedStyle(b);
    const runs: Run[] = [];
    const walk = (n: Node) => {
      if (n.nodeType === 3) {
        const t = (n.textContent ?? "").replace(/ /g, " ").replace(/​/g, "");
        if (!t) return;
        const pe = n.parentElement!;
        const st = getComputedStyle(pe);
        let u = false, s = false;
        for (let a: HTMLElement | null = pe; a && a !== b.parentElement; a = a.parentElement) {
          const d = getComputedStyle(a).textDecorationLine;
          if (d.includes("underline")) u = true;
          if (d.includes("line-through")) s = true;
        }
        const r: Run = { t, size: Math.round(parseFloat(st.fontSize) * 0.75 * 10) / 10, font: st.fontFamily.split(",")[0].replace(/['"]/g, "").trim(), color: hexOf(st.color), b: +st.fontWeight >= 600 || st.fontWeight === "bold" || undefined, i: st.fontStyle === "italic" || undefined, u: u || undefined, s: s || undefined };
        const last = runs[runs.length - 1];
        if (last && !last.br && last.size === r.size && last.font === r.font && last.color === r.color && !!last.b === !!r.b && !!last.i === !!r.i && !!last.u === !!r.u && !!last.s === !!r.s) last.t += t;
        else runs.push(r);
      } else if (n instanceof HTMLBRElement) {
        if (n.nextSibling || n.parentElement !== b) {
          const st = getComputedStyle(n.parentElement!);
          runs.push({ t: "", br: true, size: Math.round(parseFloat(st.fontSize) * 0.75 * 10) / 10, font: base?.font ?? "Calibri", color: hexOf(st.color) });
        }
      } else n.childNodes.forEach(walk);
    };
    b.childNodes.forEach(walk);
    while (runs.length && runs[runs.length - 1].br) runs.pop();
    const lh = b.style.lineHeight;
    const al = cs.textAlign;
    return {
      runs,
      align: al === "center" ? "ctr" : al === "right" || al === "end" ? "r" : al === "justify" ? "just" : "l",
      bu: b.dataset.bu ?? "",
      num: b.dataset.num,
      buColor: base?.buColor,
      lvl: +(b.dataset.lvl ?? 0),
      marL: ptOf(b.style.paddingLeft),
      indent: ptOf(b.style.textIndent),
      line: lh ? (lh.endsWith("pt") ? -parseFloat(lh) : parseFloat(lh) / 1.2) : base?.line ?? 1,
      before: ptOf(b.style.marginTop),
      after: ptOf(b.style.marginBottom),
      size: Math.round(parseFloat(cs.fontSize) * 0.75 * 10) / 10,
      font: cs.fontFamily.split(",")[0].replace(/['"]/g, "").trim(),
      color: hexOf(cs.color),
      b: base?.b,
      i: base?.i,
    } satisfies Para;
  });
}
function renumber(paras: Para[]) {
  const counters: number[] = [];
  for (const p of paras) {
    if (p.num && p.runs.some((r) => r.t)) {
      counters.length = p.lvl + 1;
      counters[p.lvl] = (counters[p.lvl] ?? 0) + 1;
      const n = counters[p.lvl];
      p.bu = p.num.endsWith("ParenR") ? `${n})` : `${n}.`;
    } else if (!p.num) counters.length = p.lvl;
  }
}
function commitEdit() {
  if (!editing) return;
  const { shape: s, body, before } = editing;
  const old = s.paras ?? [];
  const paras = readParas(body, old);
  editing = null;
  renumber(paras);
  if (JSON.stringify(paras) !== JSON.stringify(old)) {
    push(before);
    s.paras = paras.length ? paras : old.slice(0, 1).map((p) => ({ ...p, runs: [] }));
    s.mod = { ...s.mod, text: true };
    changed();
  } else {
    renderStage();
    refresh();
  }
}

// ------------------------------------------------------------------ formatting
/** in the text being typed: the browser's commands; on a selected shape: every run of it */
function exec(cmd: string, value?: string) {
  if (editing) {
    editing.body.focus({ preventScroll: true });
    document.execCommand("styleWithCSS", false, "true");
    document.execCommand(cmd, false, value);
    dirty = true;
    refreshTitle();
    growBox();
    refresh();
  }
}
function eachRun(fn: (r: Run | Para) => void) {
  if (!sel?.paras) return;
  push();
  for (const p of sel.paras) {
    fn(p);
    p.runs.forEach(fn);
  }
  sel.mod = { ...sel.mod, text: true };
  changed();
}
function toggle(key: "b" | "i" | "u" | "s") {
  const cmd = { b: "bold", i: "italic", u: "underline", s: "strikeThrough" }[key];
  if (editing) return exec(cmd);
  if (!sel?.paras) return;
  const on = !sel.paras.every((p) => p.runs.filter((r) => r.t).every((r) => r[key]));
  eachRun((r) => ((r as Run)[key] = on || undefined));
}
function setSize(n: number) {
  if (editing) {
    exec("fontSize", "7");
    editing?.body.querySelectorAll<HTMLElement>('span[style*="xxx-large"], font[size="7"]').forEach((e) => {
      if (e.tagName === "FONT") {
        const s = document.createElement("span");
        s.style.fontSize = pt(n);
        s.append(...e.childNodes);
        e.replaceWith(s);
      } else e.style.fontSize = pt(n);
    });
    growBox();
    return;
  }
  eachRun((r) => (r.size = n));
}
function setFont(f: string) {
  if (editing) return exec("fontName", f);
  eachRun((r) => (r.font = f));
}
function setColor(c: string) {
  if (editing) return exec("foreColor", c);
  eachRun((r) => (r.color = c));
}
function blocks(): HTMLElement[] {
  if (!editing) return [];
  const all = [...editing.body.querySelectorAll<HTMLElement>(":scope > p, :scope > div")];
  const sl = getSelection();
  if (!sl?.rangeCount) return all;
  const r = sl.getRangeAt(0);
  const hit = all.filter((b) => r.intersectsNode(b));
  return hit.length ? hit : all;
}
function setAlign(a: Para["align"]) {
  if (editing) {
    for (const b of blocks()) b.style.textAlign = { l: "left", ctr: "center", r: "right", just: "justify" }[a];
    dirty = true;
    return refresh();
  }
  if (!sel?.paras) return;
  push();
  sel.paras.forEach((p) => (p.align = a));
  sel.mod = { ...sel.mod, text: true };
  changed();
}
function setList(kind: "bu" | "num") {
  if (editing) {
    const bs = blocks();
    const on = !bs.every((b) => (kind === "num" ? !!b.dataset.num : !!b.dataset.bu && !b.dataset.num));
    let n = 0;
    for (const b of bs) {
      if (on) {
        if (kind === "num") {
          b.dataset.num = "arabicPeriod";
          b.dataset.bu = `${++n}.`;
        } else {
          delete b.dataset.num;
          b.dataset.bu = "•";
        }
        if (!parseFloat(b.style.paddingLeft)) {
          b.style.paddingLeft = "27pt";
          b.style.textIndent = "-27pt";
          b.style.setProperty("--hang", "27pt");
        }
      } else {
        delete b.dataset.bu;
        delete b.dataset.num;
        b.style.paddingLeft = "";
        b.style.textIndent = "";
      }
    }
    dirty = true;
    return refresh();
  }
  if (!sel?.paras) return;
  push();
  const on = !sel.paras.every((p) => (kind === "num" ? !!p.num : !!p.bu && !p.num));
  for (const p of sel.paras) {
    if (on) {
      p.num = kind === "num" ? "arabicPeriod" : undefined;
      p.bu = kind === "num" ? "1." : "•";
      if (!p.marL) {
        p.marL = 27;
        p.indent = -27;
      }
    } else {
      p.bu = "";
      p.num = undefined;
      p.marL = 0;
      p.indent = 0;
    }
  }
  renumber(sel.paras);
  sel.mod = { ...sel.mod, text: true };
  changed();
}
function setFill(c: string | null) {
  if (!sel || sel.kind === "cxn" || sel.kind === "grp") return;
  push();
  sel.fill = c;
  sel.mod = { ...sel.mod, fill: true };
  changed();
}
function setLine(c: string | null, w?: number) {
  if (!sel || sel.kind === "grp") return;
  push();
  sel.line = c;
  if (w) sel.lineW = w;
  sel.mod = { ...sel.mod, line: true };
  changed();
}
function setBg(c: string) {
  push();
  slide().bg = c;
  slide().bgMod = true;
  changed();
}
function order(to: "front" | "back" | "up" | "down") {
  if (!sel) return;
  const list = slide().shapes;
  const i = list.indexOf(sel);
  push();
  list.splice(i, 1);
  const j = to === "front" ? list.length : to === "back" ? 0 : to === "up" ? Math.min(list.length, i + 1) : Math.max(0, i - 1);
  list.splice(j, 0, sel);
  slide().changed = true;
  changed();
}

// ------------------------------------------------------------------ shapes and slides
const nextId = () => Math.max(1, ...slide().shapes.map((s) => s.id), ...slide().shapes.flatMap((s) => s.kids?.map((k) => k.id) ?? [])) + 1;
const accent = () => deck.scheme.accent1 ?? "#3b6fd8";
const textColor = () => deck.scheme.tx1 ?? deck.scheme.dk1 ?? "#000000";
function para(text: string, size: number, color: string, align: Para["align"] = "l"): Para {
  return { runs: text ? [{ t: text, size, font: deck.fonts.minor, color }] : [], align, bu: "", lvl: 0, marL: 0, indent: 0, line: 1, before: 0, after: 0, size, font: deck.fonts.minor, color };
}
function addShape(geom: string) {
  endEdits();
  push();
  const line = geom === "line" || geom === "arrow";
  const w = line ? 216 : geom === "textBox" ? 360 : 180, hh = line ? 0 : geom === "textBox" ? 40 : 110;
  const s: Shape = {
    id: nextId(), kind: line ? "cxn" : "sp", name: geom === "textBox" ? "TextBox" : geom,
    geom: line ? "line" : geom === "textBox" ? "rect" : geom,
    x: (deck.w - w) / 2, y: (deck.h - hh) / 2, w, h: hh, rot: 0,
    fill: line || geom === "textBox" ? null : accent(), line: line ? accent() : null, lineW: line ? 2 : 0.75, tailEnd: geom === "arrow" || undefined,
    paras: line ? null : [geom === "textBox" ? para("", 18, textColor()) : para("", 18, "#ffffff", "ctr")],
    anchor: geom === "textBox" ? "t" : "ctr", inset: [7.2, 3.6, 7.2, 3.6], wrap: true, grow: geom === "textBox" || undefined,
  };
  slide().shapes.push(s);
  sel = s;
  changed();
  if (geom === "textBox") startEdit(s);
}
async function addImage(file?: { bytes: Uint8Array; name: string }) {
  endEdits();
  const f = file ?? (await pickFile(tt("sl.images"), ["png", "jpg", "jpeg", "gif", "bmp", "webp", "svg"]));
  if (!f) return;
  let ext = extOf(f.name);
  if (ext === "jpg") ext = "jpeg";
  const mime = ext === "svg" ? "image/svg+xml" : `image/${ext}`;
  const url = URL.createObjectURL(new Blob([f.bytes as BlobPart], { type: mime }));
  const im = new Image();
  im.src = url;
  try {
    await im.decode();
  } catch {
    URL.revokeObjectURL(url);
    return toast(tt("sl.badImage"), "error");
  }
  URL.revokeObjectURL(url);
  let w = im.naturalWidth * 0.75 || 300, hh = im.naturalHeight * 0.75 || 200;
  const k = Math.min(1, (deck.w * 0.7) / w, (deck.h * 0.7) / hh);
  w *= k;
  hh *= k;
  let s64 = "";
  for (let i = 0; i < f.bytes.length; i += 0x8000) s64 += String.fromCharCode(...f.bytes.subarray(i, i + 0x8000));
  push();
  const s: Shape = { id: nextId(), kind: "pic", name: `Picture`, geom: "rect", x: (deck.w - w) / 2, y: (deck.h - hh) / 2, w, h: hh, rot: 0, fill: null, line: null, lineW: 0, paras: null, anchor: "t", inset: [0, 0, 0, 0], wrap: true, img: `data:${mime};base64,${btoa(s64)}`, newImg: { bytes: f.bytes, ext } };
  slide().shapes.push(s);
  sel = s;
  changed();
}
function removeSel() {
  if (!sel) return;
  push();
  const gone = selection();
  slide().shapes = slide().shapes.filter((x) => !gone.includes(x));
  slide().changed = true;
  sel = null;
  changed();
}
function copySel(cut = false) {
  if (!sel) return;
  clip = selection().map(cloneShape);
  if (cut) removeSel();
}
function paste() {
  if (!clip.length) return;
  push();
  const out = clip.map((c) => {
    const s = copyShape(cloneShape(c), nextId());
    if (slide().shapes.some((o) => Math.abs(o.x - s.x) < 1 && Math.abs(o.y - s.y) < 1)) {
      s.x += 14;
      s.y += 14;
    }
    return s;
  });
  slide().shapes.push(...out);
  sel = out[0];
  more = { of: sel, list: out.slice(1) };
  changed();
}
function dupSel() {
  if (!sel) return;
  copySel();
  paste();
}
/** the box around shapes */
function boxOf(list: Shape[]) {
  const x = Math.min(...list.map((s) => s.x)), y = Math.min(...list.map((s) => s.y));
  return { x, y, w: Math.max(...list.map((s) => s.x + s.w)) - x, h: Math.max(...list.map((s) => s.y + s.h)) - y };
}
/** one shape against the slide's edges or middle; several against the box around them; a rotated shape goes by its own box */
function alignToSlide(how: "l" | "c" | "r" | "t" | "m" | "b") {
  const all = selection();
  if (!all.length) return;
  push();
  const b = all.length > 1 ? boxOf(all) : { x: 0, y: 0, w: deck.w, h: deck.h };
  for (const s of all) {
    if (how === "l") s.x = b.x;
    else if (how === "c") s.x = b.x + (b.w - s.w) / 2;
    else if (how === "r") s.x = b.x + b.w - s.w;
    else if (how === "t") s.y = b.y;
    else if (how === "m") s.y = b.y + (b.h - s.h) / 2;
    else s.y = b.y + b.h - s.h;
    s.mod = { ...s.mod, xfrm: true };
  }
  changed();
}
/** three or more shapes spaced evenly between the outer two */
function distribute(dir: "h" | "v") {
  const all = selection();
  if (all.length < 3) return toast(tt("sl.distNeed"));
  push();
  const k = dir === "h" ? (["x", "w"] as const) : (["y", "h"] as const);
  const list = [...all].sort((a, b) => a[k[0]] - b[k[0]]);
  const first = list[0], last = list[list.length - 1];
  const room = last[k[0]] + last[k[1]] - first[k[0]] - list.reduce((a, s) => a + s[k[1]], 0);
  const gap = room / (list.length - 1);
  let at = first[k[0]];
  for (const s of list) {
    s[k[0]] = at;
    at += s[k[1]] + gap;
    s.mod = { ...s.mod, xfrm: true };
  }
  changed();
}
function nudge(dx: number, dy: number) {
  if (!sel) return;
  push();
  for (const s of selection()) {
    s.x += dx;
    s.y += dy;
    s.mod = { ...s.mod, xfrm: true };
  }
  changed();
}
function selectAll() {
  const list = slide().shapes.filter((s) => !s.ghost);
  if (!list.length) return;
  select(list[0]);
  more = { of: sel, list: list.slice(1) };
  drawSel();
  refresh();
}
/** the selected shapes in one group, kept in their place in the drawing order */
function groupSel() {
  const all = selection();
  if (all.length < 2) return toast(tt("sl.groupNeed"));
  if (all.some((s) => s.ph || s.kind === "other")) return toast(tt("sl.noGroupPh"));
  push();
  const list = slide().shapes;
  const ord = [...all].sort((a, b) => list.indexOf(a) - list.indexOf(b));
  const b = boxOf(ord);
  const g: Shape = {
    id: nextId(), kind: "grp", name: `Group ${nextId()}`, geom: "rect", ...b, rot: 0, fill: null, line: null, lineW: 0, paras: null, anchor: "t", inset: [0, 0, 0, 0], wrap: true,
    kids: ord.map((s) => ({ ...s, x: s.x - b.x, y: s.y - b.y, mod: { ...s.mod, xfrm: true } })),
  };
  const at = list.indexOf(ord[ord.length - 1]);
  list.splice(at + 1, 0, g);
  slide().shapes = list.filter((s) => !ord.includes(s));
  slide().changed = true;
  select(g);
  changed();
}
function ungroupSel() {
  const g = sel;
  if (!g || g.kind !== "grp" || !g.kids?.length) return;
  if (g.rot) return toast(tt("sl.ungroupRot"));
  push();
  const list = slide().shapes;
  const out = g.kids.map((k) => ({ ...cloneShape(k), x: g.x + k.x, y: g.y + k.y, mod: { ...k.mod, xfrm: true } }));
  list.splice(list.indexOf(g), 1, ...out);
  slide().changed = true;
  select(out[0]);
  more = { of: sel, list: out.slice(1) };
  changed();
}
// ------------------------------------------------------------------ tables
function startTableEdit(s: Shape, at?: MouseEvent) {
  endEdits();
  if (tblEdit) commitTable();
  sel = s;
  more = { of: null, list: [] };
  renderStage();
  const i = slide().shapes.indexOf(s);
  const el = slideNode!.querySelector<HTMLElement>(`.sl-sh[data-i="${i}"] .sl-frame`);
  if (!el) return;
  tblEdit = { shape: s, el, before: snap() };
  el.closest(".sl-sh")!.classList.add("sl-editing-sh");
  for (const td of el.querySelectorAll<HTMLElement>("td[data-r]")) {
    td.contentEditable = "true";
    td.spellcheck = true;
    td.lang = "uk";
  }
  el.addEventListener("focusin", (e) => {
    const td = (e.target as HTMLElement).closest?.("td[data-r]") as HTMLElement | null;
    if (td) tblCell = { r: +td.dataset.r!, c: +td.dataset.c! };
  });
  el.addEventListener("input", () => {
    dirty = true;
    refreshTitle();
  });
  const hit = at ? (document.elementFromPoint(at.clientX, at.clientY) as HTMLElement | null)?.closest?.("td[data-r]") : null;
  const td = (hit && el.contains(hit) ? hit : el.querySelector(`td[data-r="${tblCell.r}"][data-c="${tblCell.c}"]`) ?? el.querySelector("td[data-r]")) as HTMLElement | null;
  td?.focus({ preventScroll: true });
  if (td) {
    const r = at ? document.caretRangeFromPoint?.(at.clientX, at.clientY) : null;
    const range = r && td.contains(r.startContainer) ? r : document.createRange();
    if (!(r && td.contains(r.startContainer))) {
      range.selectNodeContents(td);
      range.collapse(false);
    }
    getSelection()?.removeAllRanges();
    getSelection()?.addRange(range);
  }
  drawSel();
  refresh();
}
/** what was typed in the cells goes into the table */
function commitTable() {
  if (!tblEdit) return;
  const { shape: s, el, before } = tblEdit;
  tblEdit = null;
  let ch = false;
  for (const td of el.querySelectorAll<HTMLElement>("td[data-r]")) {
    const t = td.innerText.replace(/\u00a0/g, " ").replace(/\n+$/, "");
    if (setCellText(s, +td.dataset.r!, +td.dataset.c!, t)) ch = true;
  }
  if (ch) {
    push(before);
    refreshTable(deck, slide(), s);
    changed();
  } else renderStage();
}
/** Tab and Shift+Tab move between cells */
function tableTab(back: boolean) {
  if (!tblEdit) return;
  const cells = [...tblEdit.el.querySelectorAll<HTMLElement>("td[data-r]")];
  const i = cells.findIndex((c) => c.contains(getSelection()?.anchorNode ?? null));
  const next = cells[(i + (back ? cells.length - 1 : 1)) % cells.length];
  if (!next) return;
  next.focus({ preventScroll: true });
  const r = document.createRange();
  r.selectNodeContents(next);
  getSelection()?.removeAllRanges();
  getSelection()?.addRange(r);
}
function insertTable(rows: number, cols: number) {
  endEdits();
  if (tblEdit) commitTable();
  push();
  const t = newTable(deck, slide(), nextId(), Math.max(1, Math.min(50, rows)), Math.max(1, Math.min(20, cols)));
  slide().shapes.push(t);
  tblCell = { r: 0, c: 0 };
  select(t);
  changed();
  startTableEdit(t);
}
function tableDialog() {
  const inp = (v: string) => h("input", { class: "inp", type: "number", min: "1", max: "50", value: v }) as HTMLInputElement;
  const r = inp("3"), c = inp("4");
  const row = (label: string, el: HTMLElement) => h("label", { class: "dx-field" }, h("span", {}, label), el);
  const d = dialog(tt("sl.tableSize"), h("div", { class: "dx-dlg" }, row(tt("sl.tblRows"), r), row(tt("sl.tblCols"), c)), [
    h("button", { class: "btn", onclick: () => d.close() }, tt("of.cancel")),
    h("button", { class: "btn primary", onclick: () => {
      d.close();
      insertTable(+r.value || 3, +c.value || 4);
    } }, "OK"),
  ]);
  setTimeout(() => r.focus(), 0);
}
function tableItems(): MenuItem[] {
  const sizes: [number, number][] = [[2, 2], [3, 3], [3, 4], [4, 4], [5, 3], [6, 5]];
  return [...sizes.map(([r, c]) => ({ label: `${r} × ${c}`, run: () => insertTable(r, c) })), { sep: true }, { label: tt("sl.tblMore"), run: tableDialog }];
}
const curTable = () => (sel && isTable(sel) ? sel : null);
function tableEditOp(op: TableOp) {
  const t = curTable();
  if (!t) return toast(tt("sl.tblPick"));
  const again = !!tblEdit;
  if (tblEdit) commitTable();
  if (tableMerged(t)) return toast(tt("sl.tblMerged"));
  push();
  const at = tableOp(t, op, tblCell.r, tblCell.c);
  if (!at) {
    undoStack.pop();
    return;
  }
  tblCell = at;
  refreshTable(deck, slide(), t);
  changed();
  if (again) startTableEdit(t);
}

// ------------------------------------------------------------------ transitions
const TRANS_KEYS: Record<Transition, I18nOff> = { fade: "sl.trFade", push: "sl.trPush", wipe: "sl.trWipe", cover: "sl.trCover", split: "sl.trSplit", zoom: "sl.trZoom" };
const TRANS_ICONS: Record<Transition, IconName> = { fade: "eclipse", push: "arrowRight", wipe: "rectH", cover: "layers2", split: "cols3", zoom: "expand" };
function setTransition(t: Transition | undefined, all = false) {
  push();
  for (const sl of all ? deck.slides : [slide()]) {
    sl.transition = t;
    sl.transMod = true;
  }
  dirty = true;
  refreshTitle();
  renderPanel();
  refresh();
  if (t && !all) preview();
}
/** the slide comes in on the stage as it will in the show */
function preview() {
  const t = slide().transition;
  if (!t || !slideHost) return;
  slideHost.classList.remove(...TRANSITIONS.map((x) => `slt-${x}`));
  void slideHost.offsetWidth;
  stageEl.classList.add("sl-previewing");
  slideHost.classList.add(`slt-${t}`);
  slideHost.addEventListener("animationend", () => {
    slideHost.classList.remove(`slt-${t}`);
    stageEl.classList.remove("sl-previewing");
  }, { once: true });
}

const LAYOUT_KEYS: Record<string, I18nOff> = { title: "sl.lTitle", obj: "sl.lObj", secHead: "sl.lSec", twoObj: "sl.lTwo", titleOnly: "sl.lTitleOnly", blank: "sl.lBlank", tx: "sl.lObj", twoTxTwoObj: "sl.lCompare", objTx: "sl.lObjTx", picTx: "sl.lPicTx" };
function layoutName(l: Deck["layouts"][number]) {
  return LAYOUT_KEYS[l.type] ? tt(LAYOUT_KEYS[l.type]) : l.name || l.type;
}
function addSlide(layout?: string) {
  endEdits();
  const lays = deck.layouts;
  const lp = layout ?? (lays.find((l) => l.type === "obj") ?? lays.find((l) => l.type !== "title") ?? lays[0])?.path;
  if (!lp) return;
  push();
  const s = newSlide(deck, lp);
  deck.slides.splice(cur + 1, 0, s);
  cur++;
  sel = null;
  changed(true);
  scrollThumb();
}
function dupSlide(i = cur) {
  endEdits();
  push();
  const o = deck.slides[i];
  const s: Slide = { ...o, path: undefined, changed: true, shapes: o.shapes.map((x) => ({ ...cloneShape(x), mod: x.mod ? { ...x.mod } : undefined })) };
  deck.slides.splice(i + 1, 0, s);
  cur = i + 1;
  sel = null;
  changed(true);
  scrollThumb();
}
function delSlide(i = cur) {
  if (deck.slides.length <= 1) return toast(tt("sl.lastSlide"));
  endEdits();
  push();
  deck.slides.splice(i, 1);
  cur = Math.min(cur, deck.slides.length - 1);
  sel = null;
  changed(true);
}
function moveSlide(from: number, to: number) {
  if (to < 0 || to >= deck.slides.length || from === to) return;
  push();
  const [s] = deck.slides.splice(from, 1);
  deck.slides.splice(to, 0, s);
  cur = to;
  changed(true);
  scrollThumb();
}
function hideSlide(i = cur) {
  push();
  deck.slides[i].hidden = !deck.slides[i].hidden || undefined;
  deck.slides[i].changed = true;
  changed(true);
}
function go(i: number) {
  endEdits();
  if (i < 0 || i >= deck.slides.length) return;
  cur = i;
  sel = null;
  renderStage();
  panelEl.querySelectorAll(".sl-thumb").forEach((t, k) => t.classList.toggle("on", k === cur));
  scrollThumb();
  refresh();
}

// ------------------------------------------------------------------ the slide list
const THUMB_W = 168;
function thumb(i: number): HTMLElement {
  const sl = deck.slides[i];
  const k = THUMB_W / (deck.w * PX);
  const inner = slideEl(sl, "thumb");
  inner.style.transform = `scale(${k})`;
  const frame = h("div", { class: "sl-tframe" }, inner);
  Object.assign(frame.style, { width: `${THUMB_W}px`, height: `${deck.h * PX * k}px` });
  const t = h("div", { class: `sl-thumb${i === cur ? " on" : ""}${sl.hidden ? " hid" : ""}`, draggable: true, "data-i": i }, h("span", { class: "sl-num" }, String(i + 1)), frame);
  t.addEventListener("mousedown", () => go(+t.dataset.i!));
  t.addEventListener("dblclick", () => startShow(+t.dataset.i!));
  t.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    go(+t.dataset.i!);
    showMenu(e.clientX, e.clientY, slideMenu(+t.dataset.i!));
  });
  t.addEventListener("dragstart", (e) => {
    e.dataTransfer!.setData("text/x-slide", t.dataset.i!);
    e.dataTransfer!.effectAllowed = "move";
  });
  t.addEventListener("dragover", (e) => {
    if (!e.dataTransfer?.types.includes("text/x-slide")) return;
    e.preventDefault();
    const r = t.getBoundingClientRect();
    t.classList.toggle("drop-a", e.clientY < r.top + r.height / 2);
    t.classList.toggle("drop-b", e.clientY >= r.top + r.height / 2);
  });
  t.addEventListener("dragleave", () => t.classList.remove("drop-a", "drop-b"));
  t.addEventListener("drop", (e) => {
    e.preventDefault();
    const from = +e.dataTransfer!.getData("text/x-slide");
    const after = t.classList.contains("drop-b");
    t.classList.remove("drop-a", "drop-b");
    let to = +t.dataset.i! + (after ? 1 : 0);
    if (from < to) to--;
    moveSlide(from, to);
  });
  return t;
}
function renderPanel() {
  if (!panelEl) return;
  panelEl.replaceChildren(...deck.slides.map((_, i) => thumb(i)));
}
let thumbTimer = 0;
function renderThumb(i: number) {
  clearTimeout(thumbTimer);
  thumbTimer = window.setTimeout(() => {
    const old = panelEl.children[i];
    if (old) old.replaceWith(thumb(i));
  }, 150);
}
function scrollThumb() {
  (panelEl.children[cur] as HTMLElement | undefined)?.scrollIntoView({ block: "nearest" });
}
function slideMenu(i: number): MenuItem[] {
  return [
    { label: tt("sl.newSlide"), shortcut: "Ctrl+M", run: () => addSlide() },
    { label: tt("sl.layout"), sub: layoutItems },
    { label: tt("sl.dupSlide"), run: () => dupSlide(i) },
    { label: tt("sl.delSlide"), run: () => delSlide(i) },
    { sep: true },
    { label: deck.slides[i].hidden ? tt("sl.unhide") : tt("sl.hide"), run: () => hideSlide(i) },
    { label: tt("sl.up"), disabled: i === 0, run: () => moveSlide(i, i - 1) },
    { label: tt("sl.down"), disabled: i === deck.slides.length - 1, run: () => moveSlide(i, i + 1) },
  ];
}
const TABLE_OPS: [TableOp, I18nOff, IconName][] = [["rowAbove", "sl.rowAbove", "insRow"], ["rowBelow", "sl.rowBelow", "insRow"], ["colLeft", "sl.colLeft", "insCol"], ["colRight", "sl.colRight", "insCol"], ["delRow", "sl.delRow", "trash"], ["delCol", "sl.delCol", "trash"]];
const tableOpItems = (): MenuItem[] => TABLE_OPS.map(([op, key]) => ({ label: tt(key), run: () => tableEditOp(op) }));
const layoutItems = (): MenuItem[] => deck.layouts.map((l) => ({ label: layoutName(l), run: () => addSlide(l.path) }));

// ------------------------------------------------------------------ slide show
let show: { el: HTMLElement; i: number; end: boolean; idle: number } | null = null;
function startShow(from = 0) {
  endEdits();
  const vis = deck.slides.map((s, i) => (s.hidden ? -1 : i)).filter((i) => i >= 0);
  if (!vis.length) return;
  const el = h("div", { class: "sl-show", tabindex: "-1" });
  document.body.append(el);
  show = { el, i: deck.slides[from]?.hidden ? vis.find((i) => i > from) ?? vis[0] : from, end: false, idle: 0 };
  el.addEventListener("click", (e) => (e.button === 0 ? step(1) : undefined));
  el.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    step(-1);
  });
  el.addEventListener("wheel", (e) => step(e.deltaY > 0 ? 1 : -1), { passive: true });
  el.addEventListener("mousemove", () => {
    el.classList.remove("idle");
    clearTimeout(show?.idle);
    if (show) show.idle = window.setTimeout(() => el.classList.add("idle"), 2000);
  });
  el.requestFullscreen?.().catch(() => {});
  el.focus();
  document.addEventListener("fullscreenchange", onFsChange);
  drawShow();
}
function onFsChange() {
  if (show && !document.fullscreenElement) endShow();
}
function drawShow(from = -1) {
  if (!show) return;
  const el = show.el;
  if (show.end) {
    el.replaceChildren(h("div", { class: "sl-showend" }, tt("sl.endShow")));
    return;
  }
  const s = slideEl(deck.slides[show.i], "show");
  const k = Math.min(innerWidth / (deck.w * PX), innerHeight / (deck.h * PX));
  s.style.transform = `scale(${k})`;
  const box = h("div", { class: "sl-showbox" }, s);
  Object.assign(box.style, { width: `${deck.w * PX * k}px`, height: `${deck.h * PX * k}px` });
  const t = from >= 0 && from < show.i ? deck.slides[show.i].transition : undefined;
  const old = el.querySelector<HTMLElement>(".sl-showbox:not(.out)");
  if (t && old) {
    // the slide before stays under the new one while it comes in (a push takes it along)
    el.querySelectorAll(".sl-showbox.out").forEach((x) => x.remove());
    old.classList.add("out");
    if (t === "push") old.classList.add("slt-pushout");
    box.classList.add(`slt-${t}`);
    for (const c of [...el.children]) if (c !== old) c.remove();
    el.append(box);
    box.addEventListener("animationend", () => old.remove(), { once: true });
  } else el.replaceChildren(box);
}
function step(d: number) {
  if (!show) return;
  if (show.end) {
    if (d > 0) return endShow();
    show.end = false;
    return drawShow();
  }
  let i = show.i + d;
  while (i >= 0 && i < deck.slides.length && deck.slides[i].hidden) i += d;
  const from = show.i;
  if (i >= deck.slides.length) show.end = true;
  else if (i >= 0) show.i = i;
  drawShow(from);
}
function endShow() {
  if (!show) return;
  const i = show.i;
  document.removeEventListener("fullscreenchange", onFsChange);
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  show.el.remove();
  show = null;
  go(i);
}
function showKey(e: KeyboardEvent) {
  if (!show) return false;
  const k = e.key;
  if (["ArrowRight", "ArrowDown", "PageDown", " ", "Enter", "n", "N"].includes(k)) step(1);
  else if (["ArrowLeft", "ArrowUp", "PageUp", "Backspace", "p", "P"].includes(k)) step(-1);
  else if (k === "Home") {
    show.end = false;
    show.i = deck.slides.findIndex((s) => !s.hidden);
    drawShow();
  } else if (k === "End") {
    show.end = false;
    for (let i = deck.slides.length - 1; i >= 0; i--) if (!deck.slides[i].hidden) {
      show.i = i;
      break;
    }
    drawShow();
  } else if (k === "Escape") endShow();
  else if (k === "b" || k === "B" || k === ".") show.el.classList.toggle("black");
  else return true;
  e.preventDefault();
  return true;
}

// ------------------------------------------------------------------ keys
function onKey(e: KeyboardEvent) {
  if (!shown) return;
  if (show) {
    showKey(e);
    return;
  }
  const t = e.target as HTMLElement;
  if (t instanceof HTMLInputElement || t instanceof HTMLSelectElement || t instanceof HTMLTextAreaElement) return;
  if (!root?.contains(t) && t !== document.body) return;
  const ctrl = e.ctrlKey || e.metaKey;
  const k = e.key.toLowerCase();
  const run = (f: () => void) => {
    e.preventDefault();
    f();
  };
  if (e.key === "F5") return run(() => startShow(e.shiftKey ? cur : 0));
  if (ctrl && k === "s") return run(() => void (e.shiftKey ? saveAs() : saveFile()));
  if (ctrl && k === "o") return run(() => void openDialog());
  if (ctrl && k === "m") return run(() => addSlide());
  if (ctrl && k === "p") return run(print);
  if (tblEdit) {
    if (e.key === "Escape") return run(() => {
      const s = tblEdit!.shape;
      commitTable();
      select(s);
    });
    if (e.key === "Tab") return run(() => tableTab(e.shiftKey));
    return;
  }
  if (editing) {
    if (e.key === "Escape") return run(() => {
      const s = editing!.shape;
      commitEdit();
      select(s);
    });
    if (ctrl && k === "b") return run(() => toggle("b"));
    if (ctrl && k === "i") return run(() => toggle("i"));
    if (ctrl && k === "u") return run(() => toggle("u"));
    if (ctrl && k === "l") return run(() => setAlign("l"));
    if (ctrl && k === "e") return run(() => setAlign("ctr"));
    if (ctrl && k === "r") return run(() => setAlign("r"));
    if (ctrl && k === "j") return run(() => setAlign("just"));
    if (e.key === "Tab" && editing) {
      // Tab moves the paragraph a level in, Shift+Tab out, as in a slide's list
      const bs = blocks();
      if (bs.some((b) => b.dataset.bu)) return run(() => {
        for (const b of bs) {
          const lvl = Math.max(0, Math.min(8, +(b.dataset.lvl ?? 0) + (e.shiftKey ? -1 : 1)));
          const step = (lvl - +(b.dataset.lvl ?? 0)) * 36;
          b.dataset.lvl = String(lvl);
          b.style.paddingLeft = pt(Math.max(0, (parseFloat(b.style.paddingLeft) || 0) + step));
        }
        dirty = true;
      });
    }
    return;
  }
  if (ctrl && k === "z") return run(e.shiftKey ? redo : undo);
  if (ctrl && k === "y") return run(redo);
  if (ctrl && k === "c") return run(() => copySel());
  if (ctrl && k === "x") return run(() => copySel(true));
  if (ctrl && k === "v" && clip.length) return run(paste);
  if (ctrl && k === "d") return run(() => (sel ? dupSel() : dupSlide()));
  if (ctrl && k === "a") return run(selectAll);
  if (ctrl && k === "g") return run(e.shiftKey ? ungroupSel : groupSel);
  if (ctrl && k === "n") return run(() => void newDeck(0));
  if (ctrl && (k === "b" || k === "i" || k === "u")) return run(() => toggle(k as "b" | "i" | "u"));
  if (ctrl && (k === "=" || k === "+")) return run(() => zoomTo(zoom * 1.15));
  if (ctrl && k === "-") return run(() => zoomTo(zoom / 1.15));
  if (ctrl && k === "0") return run(() => {
    fit = true;
    renderStage();
  });
  if (sel) {
    const d = e.shiftKey ? 10 : 1;
    if (e.key === "Delete" || e.key === "Backspace") return run(removeSel);
    if (e.key === "ArrowLeft") return run(() => nudge(-d, 0));
    if (e.key === "ArrowRight") return run(() => nudge(d, 0));
    if (e.key === "ArrowUp") return run(() => nudge(0, -d));
    if (e.key === "ArrowDown") return run(() => nudge(0, d));
    if (e.key === "Escape") return run(() => select(null));
    if ((e.key === "Enter" || e.key === "F2") && (sel.paras || isTable(sel))) return run(() => startEdit(sel!));
    if (e.key === "Tab") return run(() => {
      const list = slide().shapes.filter((s) => !s.ghost);
      const i = list.indexOf(sel!);
      select(list[(i + (e.shiftKey ? list.length - 1 : 1)) % list.length]);
    });
    // typing on a selected text shape starts typing into it
    if (e.key.length === 1 && !ctrl && !e.altKey && sel.kind === "sp" && sel.paras) {
      const s = sel;
      startEdit(s);
      if (s.paras && s.paras.every((p) => !p.runs.some((r) => r.t))) return;
      const r = document.createRange();
      r.selectNodeContents(editing!.body);
      getSelection()?.removeAllRanges();
      getSelection()?.addRange(r);
      return;
    }
    return;
  }
  if (e.key === "Tab") return run(() => select(slide().shapes.find((s) => !s.ghost) ?? null));
  if (["ArrowDown", "ArrowRight", "PageDown"].includes(e.key)) return run(() => go(cur + 1));
  if (["ArrowUp", "ArrowLeft", "PageUp"].includes(e.key)) return run(() => go(cur - 1));
  if (e.key === "Home") return run(() => go(0));
  if (e.key === "End") return run(() => go(deck.slides.length - 1));
  if (e.key === "Delete" && panelEl.contains(document.activeElement)) return run(() => delSlide());
}
function zoomTo(z: number) {
  fit = false;
  zoom = Math.max(0.15, Math.min(4, z));
  renderStage();
}

// ------------------------------------------------------------------ toolbar state
function refresh() {
  if (!root || !shown || !deck) return;
  let st: CSSStyleDeclaration | null = null;
  if (editing) {
    const sl = getSelection();
    const n = sl?.anchorNode;
    const e = n ? (n instanceof Element ? n : n.parentElement) : null;
    if (e && editing.body.contains(e)) st = getComputedStyle(e);
  }
  const r = !editing && sel?.paras ? sel.paras.flatMap((p) => p.runs).find((x) => x.t) ?? sel.paras[0] : null;
  const font = st ? st.fontFamily.split(",")[0].replace(/['"]/g, "").trim() : r ? r.font : "";
  const size = st ? Math.round(parseFloat(st.fontSize) * 0.75 * 2) / 2 : r ? r.size : 0;
  const setSel = (el: HTMLSelectElement, v: string) => {
    if (!v) return void (el.value = "");
    if (![...el.options].some((o) => o.value === v)) el.append(h("option", { value: v }, v));
    el.value = v;
  };
  setSel(fontSel, font);
  setSel(sizeSel, size ? String(size) : "");
  const hasText = !!editing || !!sel?.paras;
  fontSel.disabled = sizeSel.disabled = !hasText;
  for (const id of ["b", "i", "u", "s", "aleft", "acenter", "aright", "ajustify", "ul", "ol"]) {
    const b = btns.get(id);
    if (b) b.disabled = !hasText;
  }
  const q = (c: string) => {
    try {
      return document.queryCommandState(c);
    } catch {
      return false;
    }
  };
  const runs = r && sel?.paras ? sel.paras.flatMap((p) => p.runs).filter((x) => x.t) : [];
  const all = (k: "b" | "i" | "u" | "s") => runs.length > 0 && runs.every((x) => x[k]);
  btns.get("b")?.classList.toggle("on", editing ? q("bold") : all("b"));
  btns.get("i")?.classList.toggle("on", editing ? q("italic") : all("i"));
  btns.get("u")?.classList.toggle("on", editing ? q("underline") : all("u"));
  btns.get("s")?.classList.toggle("on", editing ? q("strikeThrough") : all("s"));
  let al = "";
  if (editing && st) {
    const blk = getSelection()?.anchorNode;
    const b = blk && (blk instanceof Element ? blk : blk.parentElement)?.closest("p, div");
    al = b ? getComputedStyle(b).textAlign : "";
  } else if (sel?.paras?.[0]) al = { l: "left", ctr: "center", r: "right", just: "justify" }[sel.paras[0].align];
  for (const a of ["left", "center", "right", "justify"]) btns.get("a" + a)?.classList.toggle("on", al === a || (a === "left" && al === "start"));
  const shp = !!sel && !editing;
  for (const id of ["fill", "lineC", "front", "back", "del", "dupShape"]) {
    const b = btns.get(id);
    if (b) b.disabled = !shp;
  }
  const many = selection().length;
  for (const [id, on] of [["grp", many > 1], ["ungrp", sel?.kind === "grp"], ["distH", many > 2], ["distV", many > 2]] as const) {
    const b = btns.get(id);
    if (b) b.disabled = !on;
  }
  const tb = !!(sel && isTable(sel));
  for (const [op] of TABLE_OPS) {
    const b = btns.get("t-" + op);
    if (b) b.disabled = !tb;
  }
  const tr = slide()?.transition;
  for (const t of [undefined, ...TRANSITIONS]) btns.get("tr-" + (t ?? "none"))?.classList.toggle("on", tr === t);
  btns.get("undo")!.disabled = !editing && !undoStack.length;
  btns.get("redo")!.disabled = !editing && !redoStack.length;
  renderStatus();
}
function renderStatus() {
  if (!statusEl || !deck) return;
  const hid = slide()?.hidden;
  statusEl.replaceChildren(
    h("span", {}, tt("sl.slideOf", { n: cur + 1, m: deck.slides.length }) + (hid ? ` · ${tt("sl.hidden")}` : "") + (slide()?.transition ? ` · ${tt(TRANS_KEYS[slide().transition!])}` : "")),
    h("span", {}, `${deck.w / deck.h > 1.5 ? "16:9" : deck.w / deck.h > 1.2 ? "4:3" : ""}`),
    h("span", { class: "dx-zoom" }, `${Math.round(zoom * PX * 75)}%`),
  );
}
function refreshTitle() {
  if (titleEl) titleEl.textContent = (fileName || tt("sl.untitled")) + (dirty ? " •" : "");
}

// ------------------------------------------------------------------ files
async function confirmClose(): Promise<boolean> {
  endEdits();
  if (!dirty) return true;
  const a = await askSave(fileName || tt("sl.untitled"));
  if (a === "cancel") return false;
  if (a === "save") return saveFile();
  return true;
}
function setDeck(d: Deck, name: string, path: string | null) {
  deck = d;
  cur = 0;
  sel = null;
  editing = null;
  fileName = name;
  filePath = path;
  dirty = false;
  undoStack.length = redoStack.length = 0;
  fit = true;
  renderPanel();
  renderStage();
  refreshTitle();
  refresh();
}
async function newDeck(design: number) {
  if (!(await confirmClose())) return;
  setDeck(readPkg(newPackage(DESIGNS[design])), "", null);
}
async function openDialog() {
  if (!(await confirmClose())) return;
  try {
    const f = await pickFile(tt("sl.filter"), ["pptx", "pptm", "ppsx", "potx", "ppt"]);
    if (f) await load(f);
  } catch (e) {
    toast(String(e), "error");
  }
}
async function load(f: Opened) {
  const ext = extOf(f.name);
  if (isCfb(f.bytes) || ext === "ppt") return toast(tt("sl.oldPpt"), "error");
  try {
    const d = await readPptx(f.bytes);
    setDeck(d, ext === "pptx" ? f.name : baseName(f.name) + ".pptx", ext === "pptx" ? f.path : null);
    if (ext === "pptm") toast(tt("dx.noMacros"));
  } catch (e) {
    toast(tt("sl.openFailed", { e: String(e) }), "error");
  }
}
async function saveTo(path: string | null | undefined): Promise<boolean> {
  endEdits();
  try {
    const name = fileName || `${tt("sl.untitled")}.pptx`;
    const bytes = await writePptx(deck);
    const p = await saveBytes(bytes, name, [{ name: "PowerPoint", ext: "pptx" }], path);
    if (p === null) return false;
    if (p) {
      filePath = p;
      fileName = p.split(/[\\/]/).pop()!;
    }
    dirty = false;
    refreshTitle();
    toast(tt("of.saved", { name: fileName || name }));
    return true;
  } catch (e) {
    toast(String(e), "error");
    return false;
  }
}
const saveFile = () => saveTo(filePath ?? undefined);
const saveAs = () => saveTo(undefined);
/** every slide, one to a page of the slide's own size */
function printout(): string {
  endEdits();
  return slidesHtml(deck.slides.filter((s) => !s.hidden).map((s) => slideEl(s, "show").outerHTML), fileName || tt("sl.untitled"));
}
function slidesHtml(slides: string[], title: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title.replace(/</g, "&lt;")}</title><style>
@page { size: ${pt(deck.w)} ${pt(deck.h)}; margin: 0; }
html, body { margin: 0; }
.sl-page { width: ${pt(deck.w)}; height: ${pt(deck.h)}; overflow: hidden; break-after: page; position: relative; }
${SLIDE_CSS}
</style></head><body>${slides.map((x) => `<div class="sl-page">${x}</div>`).join("")}</body></html>`;
}
/**
 * For the Converter: a deck's shown slides as one printout (a page each), and each slide's own markup with the CSS
 * that draws it (for a picture of it), without opening the deck here; the open deck is put back.
 */
export function deckPages(d: Deck, title: string): { html: string; slides: string[]; css: string; w: number; h: number } {
  const keep = deck;
  deck = d;
  try {
    const slides = d.slides.filter((s) => !s.hidden).map((s) => slideEl(s, "show").outerHTML);
    return { html: slidesHtml(slides, title), slides, css: SLIDE_CSS, w: d.w, h: d.h };
  } finally {
    deck = keep;
  }
}
const print = () => printHtml(printout());
async function pdf() {
  try {
    const p = await savePdf(printout(), `${baseName(fileName || tt("sl.untitled"))}.pdf`, deck.w, deck.h);
    if (p) toast(tt("of.pdfDone"));
  } catch (e) {
    toast(String(e), "error");
  }
}
/** how a slide is drawn: shared by the editor, the show and the printout */
const SLIDE_CSS = `
.sl-slide { position: relative; overflow: hidden; transform-origin: 0 0; color: #000; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.sl-sh { position: absolute; box-sizing: border-box; }
.sl-geo { position: absolute; inset: 0; box-sizing: border-box; overflow: hidden; }
.sl-pic img { display: block; width: 100%; height: 100%; }
.sl-svg { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; }
.sl-frame { position: absolute; inset: 0; }
.sl-tbl { width: 100%; border-collapse: collapse; table-layout: fixed; }
.sl-tbl td { overflow: hidden; }
.sl-obj { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; border: 1px dashed #9aa0a6; color: #6b7280; font: 14pt sans-serif; background: rgba(127,127,127,0.06); }
.sl-tx { position: absolute; inset: 0; display: flex; flex-direction: column; box-sizing: border-box; overflow: visible; }
.sl-a-t { justify-content: flex-start; } .sl-a-ctr { justify-content: center; } .sl-a-b { justify-content: flex-end; }
.sl-nowrap .sl-body { white-space: nowrap; }
.sl-body { outline: none; overflow-wrap: break-word; white-space: pre-wrap; }
.sl-body p { margin: 0; }
.sl-body p[data-bu]::before { content: attr(data-bu); display: inline-block; min-width: var(--hang, 0); text-indent: 0; color: var(--bu, inherit); white-space: pre; }
.sl-body p[data-bu]:has(> br:only-child)::before, .sl-body p[data-bu]:empty::before { content: none; }
.sl-missing { position: absolute; inset: 0; background: repeating-linear-gradient(45deg, rgba(127,127,127,0.12) 0 6px, transparent 6px 12px); }`;

// ------------------------------------------------------------------ the window
const FONTS = ["Calibri", "Calibri Light", "Arial", "Segoe UI", "Times New Roman", "Georgia", "Cambria", "Verdana", "Tahoma", "Trebuchet MS", "Courier New"];
const SIZES = [8, 9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 32, 36, 40, 44, 48, 54, 60, 72, 96];
function btn(id: string, ic: IconName, title: string, run: () => void): HTMLButtonElement {
  const b = h("button", { class: "of-btn", title, "aria-label": title, onmousedown: (e: MouseEvent) => e.preventDefault(), onclick: run }, icon(ic, 15)) as HTMLButtonElement;
  btns.set(id, b);
  return b;
}
/** a big ribbon button the toolbar state can find */
function bigId(id: string, ic: IconName, label: string, run: () => void, keys = ""): HTMLButtonElement {
  const b = big(ic, label, label + keys, run);
  btns.set(id, b);
  return b;
}
function menuBtn(id: string, label: string | null, ic: IconName | null, title: string, items: () => MenuItem[]): HTMLButtonElement {
  const b = h("button", {
    class: `of-btn${label ? " of-wide" : ""}`,
    title,
    onmousedown: (e: MouseEvent) => e.preventDefault(),
    onclick: (e: MouseEvent) => {
      const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
      showMenu(r.left, r.bottom + 2, items());
    },
  }, ic ? icon(ic, 15) : null, label, icon("chevronDown", 11)) as HTMLButtonElement;
  btns.set(id, b);
  return b;
}
const PRESETS = ["#000000", "#ffffff", "#7f7f7f", "#d9d9d9", "#c00000", "#ff0000", "#f08c00", "#ffc000", "#ffff00", "#92d050", "#00b050", "#00b0f0", "#0070c0", "#002060", "#7030a0"];
function colorItems(set: (c: string | null) => void, none?: I18nOff): MenuItem[] {
  const theme = ["dk1", "lt1", "dk2", "lt2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6"].map((k) => deck.scheme[k]).filter(Boolean);
  const inp = h("input", { type: "color", class: "of-color" }) as HTMLInputElement;
  inp.addEventListener("change", () => {
    set(inp.value);
    inp.remove();
  });
  return [
    { swatches: theme.map((c) => ({ color: c, on: false, run: () => set(c) })) },
    { swatches: PRESETS.map((c) => ({ color: c, on: false, run: () => set(c) })) },
    ...(none ? [{ label: tt(none), run: () => set(null) }] : []),
    {
      label: tt("sh.moreColors"),
      run: () => {
        document.body.append(inp);
        inp.click();
      },
    },
  ];
}
const SHAPES: [string, I18nOff][] = [["rect", "sl.sRect"], ["roundRect", "sl.sRound"], ["ellipse", "sl.sEllipse"], ["triangle", "sl.sTriangle"], ["diamond", "sl.sDiamond"], ["rightArrow", "sl.sArrowShape"], ["chevron", "sl.sChevron"], ["star5", "sl.sStar"], ["line", "sl.sLine"], ["arrow", "sl.sArrow"]];

export function buildSlides(): HTMLElement {
  titleEl = h("span", { class: "of-title" });
  fontSel = h("select", { class: "of-sel of-font", title: tt("of.font"), onchange: () => setFont(fontSel.value) }, ...FONTS.map((f) => h("option", { value: f }, f))) as HTMLSelectElement;
  sizeSel = h("select", { class: "of-sel of-size", title: tt("of.size"), onchange: () => setSize(+sizeSel.value) }, ...SIZES.map((n) => h("option", { value: String(n) }, String(n)))) as HTMLSelectElement;
  // the selects take focus; keep the text's selection while one is open
  let saved: Range | null = null;
  for (const s of [fontSel, sizeSel]) {
    s.addEventListener("mousedown", () => {
      const sl = getSelection();
      saved = editing && sl?.rangeCount ? sl.getRangeAt(0).cloneRange() : null;
    });
    s.addEventListener("change", () => {
      if (saved && editing) {
        editing.body.focus({ preventScroll: true });
        getSelection()?.removeAllRanges();
        getSelection()?.addRange(saved);
      }
    }, { capture: true });
  }
  const newItems = (): MenuItem[] => DESIGNS.map((d, i) => ({ label: tt(d.key as I18nOff), run: () => void newDeck(i) }));
  const shapeItems = (): MenuItem[] => SHAPES.map(([g, k]) => ({ label: tt(k), run: () => addShape(g) }));
  const lineItems = (): MenuItem[] => [
    ...colorItems((c) => setLine(c), "sl.noLine"),
    { sep: true },
    ...[0.75, 1.5, 2.25, 3, 4.5, 6].map((w) => ({ label: `${String(w).replace(".", ",")} pt`, checked: !!sel?.line && Math.abs((sel?.lineW ?? 0) - w) < 0.01, run: () => setLine(sel?.line ?? textColor(), w) })),
  ];
  const orderItems = (): MenuItem[] => [
    { label: tt("sl.front"), run: () => order("front") },
    { label: tt("sl.forward"), run: () => order("up") },
    { label: tt("sl.backward"), run: () => order("down") },
    { label: tt("sl.back"), run: () => order("back") },
  ];
  const showItems = (): MenuItem[] => [
    { label: tt("sl.fromStart"), shortcut: "F5", run: () => startShow(0) },
    { label: tt("sl.fromHere"), shortcut: "Shift+F5", run: () => startShow(cur) },
  ];
  const slideItems = (): MenuItem[] => [{ label: tt("sl.newSlide"), shortcut: "Ctrl+M", run: () => addSlide() }, { sep: true }, ...layoutItems()];
  const alignItems = (): MenuItem[] => [
    { label: tt("of.alignLeft"), run: () => alignToSlide("l") },
    { label: tt("of.alignCenter"), run: () => alignToSlide("c") },
    { label: tt("of.alignRight"), run: () => alignToSlide("r") },
    { sep: true },
    { label: tt("of.top"), run: () => alignToSlide("t") },
    { label: tt("of.middle"), run: () => alignToSlide("m") },
    { label: tt("of.bottom"), run: () => alignToSlide("b") },
    { sep: true },
    { label: tt("sl.distH"), disabled: selection().length < 3, run: () => distribute("h") },
    { label: tt("sl.distV"), disabled: selection().length < 3, run: () => distribute("v") },
  ];
  const fileItems = (): MenuItem[] => [
    { label: tt("of.new"), sub: newItems },
    { label: tt("of.open"), shortcut: "Ctrl+O", run: () => void openDialog() },
    { sep: true },
    { label: tt("of.save"), shortcut: "Ctrl+S", run: () => void saveFile() },
    { label: tt("of.saveAs"), shortcut: "Ctrl+Shift+S", run: () => void saveAs() },
    { label: tt("of.pdf"), run: () => void pdf() },
    { sep: true },
    { label: tt("dx.print"), shortcut: "Ctrl+P", run: print },
  ];
  const quick = h("div", { class: "rb-quick" },
    btn("qsave", "save", tt("of.save") + " (Ctrl+S)", () => void saveFile()),
    btn("undo", "undo", tt("of.undo") + " (Ctrl+Z)", undo),
    btn("redo", "redo", tt("of.redo") + " (Ctrl+Y)", redo),
    btn("qshow", "showSlides", tt("sl.fromStart") + " (F5)", () => startShow(0)),
  );
  const bar = ribbon({
    fileLabel: tt("rb.file"),
    file: fileItems,
    right: [titleEl, quick],
    tabs: [
      {
        id: "home",
        label: tt("rb.home"),
        groups: [
          { label: tt("rb.gClip"), items: [rows(
            [btn("cut", "razor", tt("sl.cut") + " (Ctrl+X)", () => copySel(true)), btn("copy", "copy", tt("sl.copy") + " (Ctrl+C)", () => copySel())],
            [btn("paste", "clipboard", tt("sl.paste") + " (Ctrl+V)", paste), btn("dup", "copy", tt("sl.dupShape") + " (Ctrl+D)", dupSel)],
          )] },
          { label: tt("rb.gSlides"), items: [
            bigMenu("plus", tt("sl.slideShort"), tt("sl.newSlide") + " (Ctrl+M)", slideItems),
            rows(
              [menuBtn("layout", tt("sl.layout"), "layout", tt("sl.layout"), layoutItems)],
              [h("button", { class: "of-btn of-wide", title: tt("sl.dupSlide"), onmousedown: (e: MouseEvent) => e.preventDefault(), onclick: () => dupSlide() }, icon("copy", 15), tt("sl.dupSlide"))],
            ),
          ] },
          { label: tt("rb.gFont"), items: [rows(
            [fontSel, sizeSel],
            [
              btn("b", "bold", tt("of.bold") + " (Ctrl+B)", () => toggle("b")),
              btn("i", "italic", tt("of.italic") + " (Ctrl+I)", () => toggle("i")),
              btn("u", "underline", tt("of.underline") + " (Ctrl+U)", () => toggle("u")),
              btn("s", "strike", tt("of.strike"), () => toggle("s")),
              menuBtn("color", null, "baseline", tt("of.textColor"), () => colorItems((c) => c && setColor(c))),
            ],
          )] },
          { label: tt("rb.gPara"), items: [rows(
            [btn("ul", "list", tt("dx.bullets"), () => setList("bu")), btn("ol", "queue", tt("dx.numbering"), () => setList("num"))],
            [
              btn("aleft", "alignLeft", tt("of.alignLeft"), () => setAlign("l")),
              btn("acenter", "alignCenter", tt("of.alignCenter"), () => setAlign("ctr")),
              btn("aright", "alignRight", tt("of.alignRight"), () => setAlign("r")),
              btn("ajustify", "alignJustify", tt("dx.justify"), () => setAlign("just")),
            ],
          )] },
          { label: tt("rb.gDraw"), items: [
            big("type", tt("sl.textBox"), tt("sl.textBox"), () => addShape("textBox")),
            bigMenu("shapes", tt("sl.shape"), tt("sl.shape"), shapeItems),
            rows(
              [menuBtn("fill", null, "bucket", tt("sl.fill"), () => colorItems(setFill, "sl.noFill")), menuBtn("lineC", null, "pen", tt("sl.line"), lineItems)],
              [menuBtn("front", null, "layers", tt("sl.order"), orderItems), btn("del", "trash", tt("sl.delete") + " (Delete)", removeSel)],
            ),
          ] },
          { label: tt("rb.gShow"), items: [big("showSlides", tt("sl.show"), tt("sl.fromStart") + " (F5)", () => startShow(0))] },
        ],
      },
      {
        id: "insert",
        label: tt("rb.insert"),
        groups: [
          { label: tt("rb.gSlides"), items: [bigMenu("plus", tt("sl.slideShort"), tt("sl.newSlide") + " (Ctrl+M)", slideItems)] },
          { label: tt("sl.table"), items: [bigMenu("table", tt("sl.table"), tt("sl.table"), tableItems)] },
          { label: tt("rb.gIllus"), items: [big("imagePlus", tt("sl.image"), tt("sl.image"), () => void addImage()), bigMenu("shapes", tt("sl.shape"), tt("sl.shape"), shapeItems)] },
          { label: tt("rb.gText"), items: [big("type", tt("sl.textBox"), tt("sl.textBox"), () => addShape("textBox"))] },
        ],
      },
      {
        id: "design",
        label: tt("rb.gDesigns"),
        groups: [
          { label: tt("rb.gDesigns"), items: DESIGNS.map((d, i) => big("palette", tt(d.key as I18nOff).replace(/^[^:]*:\s*/, ""), tt(d.key as I18nOff), () => void newDeck(i))) },
          { label: tt("sl.bg"), items: [bigMenu("bucket", tt("sl.bg"), tt("sl.bg"), () => colorItems((c) => c && setBg(c)))] },
        ],
      },
      {
        id: "trans",
        label: tt("sl.transitions"),
        groups: [
          { label: tt("sl.gTransition"), items: [
            bigId("tr-none", "off", tt("sl.trNone"), () => setTransition(undefined)),
            ...TRANSITIONS.map((t) => bigId("tr-" + t, TRANS_ICONS[t], tt(TRANS_KEYS[t]), () => setTransition(t))),
          ] },
          { label: tt("rb.gShow"), items: [
            big("copy", tt("sl.trAll"), tt("sl.trAll"), () => setTransition(slide().transition, true)),
            big("playAction", tt("sl.trPreview"), tt("sl.trPreview"), preview),
          ] },
        ],
      },
      {
        id: "table",
        label: tt("sl.table"),
        groups: [
          { label: tt("rb.insert"), items: [bigMenu("table", tt("sl.table"), tt("sl.table"), tableItems)] },
          { label: tt("sl.gRowsCols"), items: [rows(
            TABLE_OPS.slice(0, 2).map(([op, key, ic]) => btn("t-" + op, ic, tt(key), () => tableEditOp(op))),
            TABLE_OPS.slice(2, 4).map(([op, key, ic]) => btn("t-" + op, ic, tt(key), () => tableEditOp(op))),
            TABLE_OPS.slice(4).map(([op, key, ic]) => btn("t-" + op, ic, tt(key), () => tableEditOp(op))),
          )] },
        ],
      },
      {
        id: "arrange",
        label: tt("rb.gArrange"),
        groups: [
          { label: tt("sl.order"), items: [
            big("toFront", tt("sl.front"), tt("sl.front"), () => order("front")),
            big("toBack", tt("sl.back"), tt("sl.back"), () => order("back")),
            rows([btn("fwd", "arrowUp", tt("sl.forward"), () => order("up"))], [btn("bwd", "arrowDown", tt("sl.backward"), () => order("down"))]),
          ] },
          { label: tt("rb.gAlign"), items: [rows(
            [btn("al", "alLeft", tt("of.alignLeft"), () => alignToSlide("l")), btn("ac", "alCenterH", tt("of.alignCenter"), () => alignToSlide("c")), btn("ar", "alRight", tt("of.alignRight"), () => alignToSlide("r"))],
            [btn("at", "alTop", tt("of.top"), () => alignToSlide("t")), btn("am", "alMid", tt("of.middle"), () => alignToSlide("m")), btn("ab", "alBottom", tt("of.bottom"), () => alignToSlide("b"))],
          ), bigMenu("layout", tt("rb.gAlign"), tt("rb.gAlign"), alignItems), rows(
            [btn("distH", "distH", tt("sl.distH"), () => distribute("h"))],
            [btn("distV", "distV", tt("sl.distV"), () => distribute("v"))],
          )] },
          { label: tt("sl.group"), items: [
            bigId("grp", "group", tt("sl.group"), groupSel, " (Ctrl+G)"),
            bigId("ungrp", "ungroup", tt("sl.ungroup"), ungroupSel, " (Ctrl+Shift+G)"),
          ] },
        ],
      },
      {
        id: "show",
        label: tt("sl.show"),
        groups: [
          { label: tt("rb.gShow"), items: [
            big("showSlides", tt("sl.fromStart"), tt("sl.fromStart") + " (F5)", () => startShow(0)),
            big("playAction", tt("sl.fromHere"), tt("sl.fromHere") + " (Shift+F5)", () => startShow(cur)),
          ] },
        ],
      },
      {
        id: "view",
        label: tt("rb.view"),
        groups: [
          { label: tt("rb.gZoom"), items: [
            big("fit", tt("dx.onePage"), tt("dx.onePage"), () => {
              fit = true;
              renderStage();
            }),
            big("zoomIn", "100%", "100%", () => zoomTo(1)),
            rows([btn("zin", "plus", tt("of.zoomIn") + " (Ctrl+wheel)", () => zoomTo(zoom * 1.15))], [btn("zout", "line", tt("of.zoomOut") + " (Ctrl+wheel)", () => zoomTo(zoom / 1.15))]),
          ] },
          { label: tt("sl.notes"), items: [big("notes", tt("sl.notes"), tt("sl.notes"), () => {
            notesBox.hidden = !notesBox.hidden;
            if (!notesBox.hidden) notesEl.focus();
          })] },
        ],
      },
    ],
  }).el;
  panelEl = h("div", { class: "sl-panel", tabindex: "0" });
  slideHost = h("div", { class: "sl-host" });
  stageEl = h("div", { class: "sl-stage", tabindex: "0" }, slideHost);
  stageEl.addEventListener("mousedown", onStageDown);
  stageEl.addEventListener("dblclick", (e) => {
    const s = shapeAt(e);
    if (s && !editing && !tblEdit) startEdit(s, e);
  });
  stageEl.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    if (editing || tblEdit) return;
    const s = shapeAt(e);
    if (!s || !selection().includes(s)) select(s);
    const many = selection().length > 1;
    const items: MenuItem[] = s
      ? [
          { label: tt("sl.cut"), shortcut: "Ctrl+X", run: () => copySel(true) },
          { label: tt("sl.copy"), shortcut: "Ctrl+C", run: () => copySel() },
          { label: tt("sl.paste"), shortcut: "Ctrl+V", disabled: !clip.length, run: paste },
          { label: tt("sl.dupShape"), shortcut: "Ctrl+D", run: dupSel },
          { label: tt("sl.delete"), shortcut: "Delete", run: removeSel },
          { sep: true },
          ...orderItems(),
          { sep: true },
          ...(many ? [{ label: tt("sl.group"), shortcut: "Ctrl+G", run: groupSel }] : []),
          ...(s.kind === "grp" ? [{ label: tt("sl.ungroup"), shortcut: "Ctrl+Shift+G", run: ungroupSel }] : []),
          ...(isTable(s) ? [{ label: tt("sl.editTable"), shortcut: "F2", run: () => startEdit(s) }, ...tableOpItems()] : []),
          ...(s.paras ? [{ label: tt("sl.editText"), shortcut: "F2", run: () => startEdit(s) }] : []),
        ]
      : [{ label: tt("sl.paste"), shortcut: "Ctrl+V", disabled: !clip.length, run: paste }, { sep: true }, ...slideMenu(cur)];
    showMenu(e.clientX, e.clientY, items);
  });
  stageEl.addEventListener("wheel", (e) => {
    if (e.ctrlKey) {
      e.preventDefault();
      zoomTo(zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1));
    }
  }, { passive: false });
  stageEl.addEventListener("dragover", (e) => {
    if ([...(e.dataTransfer?.items ?? [])].some((i) => i.type.startsWith("image/"))) e.preventDefault();
  });
  stageEl.addEventListener("drop", async (e) => {
    const f = [...(e.dataTransfer?.files ?? [])].find((x) => x.type.startsWith("image/"));
    if (!f) return;
    e.preventDefault();
    await addImage({ bytes: new Uint8Array(await f.arrayBuffer()), name: f.name });
  });
  document.addEventListener("paste", async (e) => {
    if (!shown || editing || show) return;
    if (!root?.contains(document.activeElement) && document.activeElement !== document.body) return;
    const f = [...(e.clipboardData?.files ?? [])].find((x) => x.type.startsWith("image/"));
    if (f) {
      e.preventDefault();
      return addImage({ bytes: new Uint8Array(await f.arrayBuffer()), name: f.name || "image.png" });
    }
    const t = e.clipboardData?.getData("text/plain");
    if (t && !clip.length) {
      e.preventDefault();
      addShape("textBox");
      if (editing) {
        commitEdit();
        const s = sel!;
        push();
        s.paras = t.split(/\r?\n/).map((line) => para(line, 18, textColor()));
        s.h = Math.max(40, s.paras.length * 18 * 1.2 + 8);
        s.mod = { ...s.mod, text: true };
        changed();
      }
    }
  });
  document.addEventListener("keydown", onKey);
  document.addEventListener("selectionchange", () => {
    if (shown && editing) refresh();
  });
  statusEl = h("div", { class: "dx-status" });
  notesEl = h("textarea", { class: "sl-notesin", placeholder: tt("sl.notesHint"), spellcheck: "true", lang: "uk" }) as HTMLTextAreaElement;
  notesEl.addEventListener("focus", () => {
    endEdits();
    notesBefore = snap();
  });
  notesEl.addEventListener("input", () => {
    slide().notes = notesEl.value;
    slide().notesMod = true;
    dirty = true;
    refreshTitle();
  });
  notesEl.addEventListener("blur", () => {
    if (notesBefore && (notesBefore.slides[cur]?.notes ?? "") !== (slide().notes ?? "")) push(notesBefore);
    notesBefore = null;
    refresh();
  });
  notesBox = h("div", { class: "sl-notes" }, notesEl);
  root = h("div", { class: "office slides", hidden: true, style: "--tint: #f08c00" }, bar, h("div", { class: "sl-main" }, panelEl, h("div", { class: "sl-center" }, stageEl, notesBox)), statusEl, h("style", {}, SLIDE_CSS));
  new ResizeObserver(() => {
    if (shown && fit && !editing) renderStage();
  }).observe(stageEl);
  addEventListener("resize", () => show && drawShow());
  setDeck(readPkg(newPackage(DESIGNS[0])), "", null);
  return root;
}

export function showSlides(v: boolean) {
  if (!root || shown === v) return;
  shown = v;
  root.hidden = !v;
  if (v) {
    renderStage();
    refresh();
    refreshTitle();
  } else endEdits();
}

/** files dropped on the program: a presentation opens, pictures go onto the slide */
export async function slidesDrop(paths: string[]) {
  const p = paths.find((x) => ["pptx", "pptm", "ppsx", "potx", "ppt"].includes(extOf(x)));
  if (p) {
    if (!(await confirmClose())) return;
    try {
      await load(await readPath(p));
    } catch (e) {
      toast(String(e), "error");
    }
    return;
  }
  for (const q of paths.filter((x) => ["png", "jpg", "jpeg", "gif", "bmp", "webp", "svg"].includes(extOf(x)))) {
    try {
      const f = await readPath(q);
      await addImage({ bytes: f.bytes, name: f.name });
    } catch (e) {
      toast(String(e), "error");
    }
  }
}
export const slidesConfirmClose = () => confirmClose();

// ------------------------------------------------------------------ for a neural network (src/mcp)
const textOfParas = (ps: Para[] | null) => (ps ?? []).map((p) => p.runs.map((r) => (r.br ? "\n" : r.t)).join("")).join("\n");
function slideAt(n?: number): number {
  const i = n === undefined ? cur : n - 1;
  if (!deck.slides[i]) throw new Error(`no slide ${n}; there are ${deck.slides.length}`);
  return i;
}
function shapeOf(sl: Slide, ref: number | string): Shape {
  const all = sl.shapes.flatMap((s) => [s, ...(s.kids ?? [])]);
  const s = typeof ref === "number" ? all.find((x) => x.id === ref) : all.find((x) => x.ph === ref) ?? all.find((x) => x.name === ref);
  if (!s) throw new Error(`no shape ${JSON.stringify(ref)} on this slide; read the slide first (slides_get)`);
  return s;
}
function shapeInfo(s: Shape): Record<string, unknown> {
  const o: Record<string, unknown> = { id: s.id, name: s.name, kind: isTable(s) ? "table" : s.kind === "pic" ? "picture" : s.kind === "grp" ? "group" : s.kind === "cxn" ? "line" : s.html ? "chart or object" : "shape", x: Math.round(s.x), y: Math.round(s.y), w: Math.round(s.w), h: Math.round(s.h) };
  if (s.ph) o.placeholder = s.ph;
  if (s.geom && s.kind === "sp") o.geometry = s.geom;
  if (s.paras) o.text = textOfParas(s.paras);
  else if (s.html) o.text = (new DOMParser().parseFromString(s.html, "text/html").body.textContent ?? "").replace(/\s+/g, " ").trim();
  if (s.paras && !textOfParas(s.paras) && s.prompt) o.emptyPrompt = s.prompt;
  if (s.fill) o.fill = s.fill;
  if (s.kids) o.parts = s.kids.map(shapeInfo);
  return o;
}
/** paragraphs from text, a line to each, in the look of the shape's first paragraph and run */
function parasFrom(text: string, old: Para[]): Para[] {
  const p0 = old[0] ?? para("", 18, textColor());
  const r0: Run = p0.runs.find((r) => !r.br) ?? { t: "", size: p0.size, font: p0.font, color: p0.color, b: p0.b, i: p0.i };
  return text.split(/\r?\n/).map((line, k) => {
    const look = old[k] ?? p0;
    const run = look.runs.find((r) => !r.br) ?? r0;
    return { ...structuredClone(look), runs: line ? [{ ...run, t: line, br: undefined }] : [] };
  });
}
/** what the MCP tools do in Presentations; the program is built and shown before any of it is called */
export const slidesMcp = {
  info: () => ({
    file: fileName || null,
    path: filePath,
    unsaved: dirty,
    current: cur + 1,
    sizePt: [deck.w, deck.h],
    slides: deck.slides.map((s, i) => ({ n: i + 1, title: textOfParas((s.shapes.find((x) => x.ph === "title" || x.ph === "ctrTitle") ?? null)?.paras ?? null) || null, hidden: !!s.hidden, transition: s.transition ?? null })),
    layouts: deck.layouts.map((l) => l.name),
    designs: DESIGNS.map((d) => tt(d.key as I18nOff)),
  }),
  slide(n?: number) {
    endEdits();
    const i = slideAt(n);
    const s = deck.slides[i];
    return { n: i + 1, layout: deck.layouts.find((l) => l.path === s.layout)?.name ?? null, background: s.bg, hidden: !!s.hidden, transition: s.transition ?? null, notes: s.notes ?? "", shapes: s.shapes.filter((x) => !x.ghost).map(shapeInfo) };
  },
  setText(n: number | undefined, shape: number | string, text: string) {
    endEdits();
    const i = slideAt(n);
    const s = shapeOf(deck.slides[i], shape);
    if (!s.paras) throw new Error("that shape holds no text (a picture, a line, a table or a chart)");
    push();
    s.paras = parasFrom(text, s.paras);
    renumber(s.paras);
    s.mod = { ...s.mod, text: true };
    if (i !== cur) go(i);
    changed();
  },
  addText(n: number | undefined, text: string, box?: { x?: number; y?: number; w?: number; h?: number; size?: number }) {
    endEdits();
    const i = slideAt(n);
    if (i !== cur) go(i);
    push();
    const size = box?.size ?? 18;
    const w = box?.w ?? 360, hh = box?.h ?? Math.max(40, size * 1.6 * text.split("\n").length);
    const s: Shape = {
      id: nextId(), kind: "sp", name: "TextBox", geom: "rect", x: box?.x ?? (deck.w - w) / 2, y: box?.y ?? (deck.h - hh) / 2, w, h: hh, rot: 0,
      fill: null, line: null, lineW: 0.75, paras: parasFrom(text, [para("", size, textColor())]), anchor: "t", inset: [7.2, 3.6, 7.2, 3.6], wrap: true, grow: true,
    };
    slide().shapes.push(s);
    sel = s;
    changed();
    return s.id;
  },
  removeShape(n: number | undefined, shape: number | string) {
    endEdits();
    const i = slideAt(n);
    const sl = deck.slides[i];
    const s = shapeOf(sl, shape);
    const k = sl.shapes.indexOf(s);
    if (k < 0) throw new Error("that shape is inside a group: remove the group, or ungroup it first");
    push();
    sl.shapes.splice(k, 1);
    sl.changed = true;
    if (sel === s) sel = null;
    if (i !== cur) go(i);
    changed(true);
  },
  moveShape(n: number | undefined, shape: number | string, box: { x?: number; y?: number; w?: number; h?: number }) {
    endEdits();
    const i = slideAt(n);
    const s = shapeOf(deck.slides[i], shape);
    push();
    if (box.x !== undefined) s.x = box.x;
    if (box.y !== undefined) s.y = box.y;
    if (box.w !== undefined) s.w = Math.max(1, box.w);
    if (box.h !== undefined) s.h = Math.max(0, box.h);
    s.mod = { ...s.mod, xfrm: true };
    if (i !== cur) go(i);
    changed();
  },
  setNotes(n: number | undefined, notes: string) {
    const i = slideAt(n);
    push();
    deck.slides[i].notes = notes;
    deck.slides[i].notesMod = true;
    if (i !== cur) go(i);
    changed();
  },
  setTransition(n: number | undefined | "all", t: Transition | null) {
    if (t && !TRANSITIONS.includes(t)) throw new Error(`transitions: ${TRANSITIONS.join(", ")} or null`);
    if (n !== "all") go(slideAt(n));
    setTransition(t ?? undefined, n === "all");
  },
  addSlide(after?: number, layout?: string) {
    if (after !== undefined) go(slideAt(after));
    const l = layout ? deck.layouts.find((x) => x.name.toLowerCase() === layout.toLowerCase()) : undefined;
    if (layout && !l) throw new Error(`no layout "${layout}"; there are ${JSON.stringify(deck.layouts.map((x) => x.name))}`);
    addSlide(l?.path);
    return cur + 1;
  },
  duplicate(n?: number) {
    dupSlide(slideAt(n));
    return cur + 1;
  },
  remove(n?: number) {
    if (deck.slides.length <= 1) throw new Error("a presentation keeps at least one slide");
    delSlide(slideAt(n));
  },
  move(n: number, to: number) {
    moveSlide(slideAt(n), slideAt(to));
  },
  hide(n: number | undefined, hidden: boolean) {
    const i = slideAt(n);
    if (!!deck.slides[i].hidden !== hidden) hideSlide(i);
  },
  go: (n: number) => go(slideAt(n)),
  newDeck(design = 0) {
    if (!DESIGNS[design]) throw new Error(`design is 1 to ${DESIGNS.length}`);
    return newDeck(design);
  },
  async open(path: string): Promise<boolean> {
    if (!(await confirmClose())) return false;
    await load(await readPath(path));
    return true;
  },
  save: (path?: string) => (path ? saveTo(/\.pptx$/i.test(path) ? path : `${path}.pptx`) : filePath ? saveFile() : Promise.resolve(false)),
  async pdf(path: string): Promise<boolean> {
    return (await savePdf(printout(), "", deck.w, deck.h, /\.pdf$/i.test(path) ? path : `${path}.pdf`)) !== null;
  },
};
