// «Документи»: a word processor for official papers. Opens .docx as Word shows it (fonts, indents, tabs, lists,
// tables, pictures), saves .docx that Word opens the same way, has ready forms and the user's own presets that lay out
// a whole document in one click. The page is an editable A4 sheet; what the browser's editing does is kept to plain
// HTML that docx.ts turns into WordprocessingML.
import { closeMenu, dialog, h, icon, showMenu, toast, type IconName, type MenuItem } from "../ui";
import { A4, LINE, mm, readDocx, textToHtml, toMm, toPt, writeDocx, type DocxDoc, type HNode, type PageSetup } from "./docx";
import { isCfb } from "./cfb";
import { readDoc } from "./doc";
import { askSave, baseName, extOf, pickFile, printHtml, readPath, saveBytes, savePdf, type Opened } from "./files";
import { tt } from "./l10n";
import { DEFAULT_PAGE, DOC_TEMPLATES } from "./templates";
import { big, bigMenu, ribbon, rows } from "./ribbon";

let root: HTMLElement | null = null;
let shown = false;
let pageEl: HTMLElement, scrollEl: HTMLElement, statusEl: HTMLElement, titleEl: HTMLElement;
/** docEl holds the white sheets (sheetsEl) under the text (pageEl); pagerCss moves blocks off the gaps between sheets */
let docEl: HTMLElement, sheetsEl: HTMLElement, pagerCss: HTMLStyleElement;
let statusInfo: HTMLElement, zoomRange: HTMLInputElement, zoomPct: HTMLElement;
let fontSel: HTMLSelectElement, sizeSel: HTMLSelectElement, styleSel: HTMLSelectElement;
const btns = new Map<string, HTMLButtonElement>();
const doc = {
  page: { ...DEFAULT_PAGE } as PageSetup,
  font: "Times New Roman",
  size: 14,
  pkg: null as Map<string, Uint8Array> | null,
  sect: null as string | null,
  pageNumbers: true,
};
let filePath: string | null = null;
let fileName = "";
let dirty = false;
let zoom = 1;
const pt = (v: number) => `${Math.round(v * 100) / 100}pt`;

export function docsActive() {
  return shown;
}
export function docsDirty() {
  return dirty;
}

// ------------------------------------------------------------------ the page
function applyPage() {
  const p = doc.page;
  Object.assign(pageEl.style, {
    width: pt(p.w),
    padding: `${pt(p.top)} ${pt(p.right)} ${pt(p.bottom)} ${pt(p.left)}`,
    fontFamily: `'${doc.font}', 'Times New Roman', Tinos, serif`,
    fontSize: pt(doc.size),
  });
  docEl.style.width = pt(p.w);
  docEl.style.zoom = String(zoom);
  pageEl.style.setProperty("--dx-page-h", pt(p.h - p.top - p.bottom));
  pageEl.style.setProperty("--dx-top", pt(p.top));
  pageEl.style.setProperty("--dx-tab", pt(35.4));
  layoutAll();
}
function setHtml(html: string) {
  pageEl.innerHTML = html || "<p><br></p>";
  // a picture that is not a data URL (pasted from a page) is not saved: it is dropped here, as it would be lost
  pageEl.querySelectorAll("img").forEach((im) => {
    if (!im.src.startsWith("data:")) im.remove();
  });
  pageEl.querySelectorAll("hr.dx-pb").forEach((x) => x.setAttribute("contenteditable", "false"));
  applyPage();
  refresh();
}

/** Word's tab stops: every tab gets the width that brings the next text to its stop */
function layoutTabs(p: HTMLElement) {
  const tabsEls = p.querySelectorAll<HTMLElement>("span.dx-tab");
  if (!tabsEls.length) return;
  let stops: { pos: number; val: string }[] = [];
  try {
    stops = JSON.parse(p.dataset.tabs || "[]");
  } catch {}
  const pr = pageEl.getBoundingClientRect();
  const cs = getComputedStyle(pageEl);
  // the page's zoom scales the rectangles; tab positions are from the text's left margin
  const z = zoom;
  const left = pr.left + parseFloat(cs.paddingLeft) * z;
  const ptPx = (4 / 3) * z;
  tabsEls.forEach((t) => (t.style.width = "1px"));
  tabsEls.forEach((t, i) => {
    t.style.width = "1px";
    const x = (t.getBoundingClientRect().left - left) / ptPx;
    let stop = stops.find((s) => s.pos > x + 0.5);
    const def = { pos: (Math.floor(x / 35.4) + 1) * 35.4, val: "left" };
    if (!stop) stop = def;
    let w = stop.pos - x;
    if (stop.val === "right" || stop.val === "center") {
      // the text after this tab, up to the next tab or the paragraph's end
      const r = document.createRange();
      r.setStartAfter(t);
      const next = tabsEls[i + 1];
      if (next) r.setEndBefore(next);
      else r.setEnd(p, p.childNodes.length);
      const rects = [...r.getClientRects()].filter((q) => q.width > 0);
      const tw = rects.length ? (Math.max(...rects.map((q) => q.right)) - Math.min(...rects.map((q) => q.left))) / ptPx : 0;
      w -= stop.val === "right" ? tw : tw / 2;
    }
    t.style.width = `${Math.max(1, w * (4 / 3))}px`;
  });
}
function layoutAll() {
  pageEl.querySelectorAll<HTMLElement>("p, li, div, h1, h2, h3, h4, h5, h6").forEach((p) => {
    if (p.querySelector(":scope > span.dx-tab, :scope span.dx-tab")) layoutTabs(p);
  });
  paginate();
}

// ------------------------------------------------------------------ pages
/** the gap between two sheets, in CSS pixels at 100% */
const GAP = 20;
/**
 * The text is one editable box; the sheets are drawn under it. A paragraph, list item or table that would run past
 * the bottom margin, or start in it, is moved down to the next sheet's top margin by a rule in pagerCss, so the
 * document's own markup (and so the saved file) never changes. A block taller than a page stays where it is.
 */
function paginate() {
  const P = doc.page, k = 4 / 3;
  const H = P.h * k, C = (P.h - P.top - P.bottom) * k, S = H + GAP;
  // the box keeps its height while it is measured, so the view does not jump
  docEl.style.minHeight = `${docEl.offsetHeight}px`;
  pagerCss.textContent = "";
  pageEl.style.minHeight = "";
  const pr = pageEl.getBoundingClientRect();
  if (!pr.width) {
    docEl.style.minHeight = "";
    return;
  }
  // rectangles are scaled by the zoom; this brings them back to the page's own pixels
  const f = pr.width / (P.w * k) || 1;
  const y0 = pr.top + P.top * k * f;
  type Unit = { sel: string; el: HTMLElement; brk: boolean };
  const units: Unit[] = [];
  [...pageEl.children].forEach((c, i) => {
    const sel = `.dx-page > :nth-child(${i + 1})`;
    if (c instanceof HTMLElement && (c.tagName === "UL" || c.tagName === "OL")) {
      [...c.children].forEach((li, j) => li instanceof HTMLElement && units.push({ sel: `${sel} > :nth-child(${j + 1})`, el: li, brk: false }));
    } else if (c instanceof HTMLElement) units.push({ sel, el: c, brk: c.matches("hr.dx-pb") });
  });
  const rules: string[] = [];
  let shift = 0, forceNext = false, end = 0;
  for (const u of units) {
    const r = u.el.getBoundingClientRect();
    if (u.brk) {
      forceNext = true;
      continue;
    }
    const top = (r.top - y0) / f + shift, hgt = r.height / f;
    const page = Math.max(0, Math.floor(top / S));
    const pageTop = page * S, pageEnd = pageTop + C;
    let to = -1;
    if (forceNext && top > pageTop + 0.5) to = (page + 1) * S;
    else if (top >= pageEnd - 0.5) to = (page + 1) * S;
    else if (top + hgt > pageEnd + 0.5 && hgt <= C && top > pageTop + 0.5) to = (page + 1) * S;
    forceNext = false;
    if (to > top) {
      const gap = to - top;
      const m = parseFloat(getComputedStyle(u.el).marginTop) || 0;
      rules.push(`${u.sel} { margin-top: ${(m + gap).toFixed(2)}px !important; }`);
      shift += gap;
      end = to + hgt;
    } else end = Math.max(end, top + hgt);
  }
  pagerCss.textContent = rules.join("\n");
  const pages = Math.max(1, Math.floor(Math.max(0, end - 1) / S) + 1);
  pageEl.style.minHeight = `${pages * S - GAP}px`;
  docEl.style.minHeight = "";
  if (pages !== pageCount || sheetsEl.childElementCount !== pages || sheetsEl.dataset.key !== sheetKey()) drawSheets(pages);
  pageCount = pages;
}
const sheetKey = () => `${doc.page.w}x${doc.page.h}/${doc.page.top}/${doc.pageNumbers}/${doc.font}`;
function drawSheets(n: number) {
  const P = doc.page, k = 4 / 3;
  sheetsEl.dataset.key = sheetKey();
  sheetsEl.replaceChildren(
    ...Array.from({ length: n }, (_, i) => {
      const s = h("div", { class: "dx-sheet", style: `top:${i * (P.h * k + GAP)}px;height:${P.h * k}px` });
      // page numbers: the number in the top margin, centred, from the second page on
      if (doc.pageNumbers && i > 0) s.append(h("div", { class: "dx-pnum", style: `top:${Math.max(6, P.top * k / 2 - 9)}px;font-family:'${doc.font}', 'Times New Roman', serif` }, String(i + 1)));
      return s;
    }),
  );
}
let pageCount = 1;
let layoutTimer = 0;
function layoutSoon() {
  clearTimeout(layoutTimer);
  layoutTimer = window.setTimeout(() => {
    layoutAll();
    refresh();
  }, 120);
}

// ------------------------------------------------------------------ selection helpers
const BLOCK = /^(P|LI|H[1-6]|DIV|TD|TH)$/;
function blockOf(n: Node | null): HTMLElement | null {
  while (n && n !== pageEl) {
    if (n instanceof HTMLElement && BLOCK.test(n.tagName) && !(n.tagName === "DIV" && n.querySelector("p, li"))) return n.tagName === "TD" || n.tagName === "TH" ? null : n;
    n = n.parentNode;
  }
  return null;
}
/** the paragraphs the selection touches */
function selectedBlocks(): HTMLElement[] {
  const sel = getSelection();
  if (!sel || !sel.rangeCount) return [];
  const r = sel.getRangeAt(0);
  if (!pageEl.contains(r.commonAncestorContainer)) return [];
  const first = blockOf(r.startContainer), last = blockOf(r.endContainer);
  if (!first) return last ? [last] : [];
  if (first === last || !last) return [first];
  const out: HTMLElement[] = [];
  const all = [...pageEl.querySelectorAll<HTMLElement>("p, li, h1, h2, h3, h4, h5, h6")];
  let on = false;
  for (const b of all) {
    if (b === first) on = true;
    if (on) out.push(b);
    if (b === last) break;
  }
  return out.length ? out : [first];
}
function inPage(): boolean {
  const sel = getSelection();
  return !!sel && sel.rangeCount > 0 && pageEl.contains(sel.getRangeAt(0).commonAncestorContainer);
}
let savedRange: Range | null = null;
function saveRange() {
  const sel = getSelection();
  if (sel && sel.rangeCount && pageEl.contains(sel.getRangeAt(0).commonAncestorContainer)) savedRange = sel.getRangeAt(0).cloneRange();
}
function restoreRange() {
  pageEl.focus({ preventScroll: true });
  if (savedRange) {
    const sel = getSelection()!;
    sel.removeAllRanges();
    sel.addRange(savedRange);
  }
}
function exec(cmd: string, value?: string) {
  restoreRange();
  document.execCommand("styleWithCSS", false, "true");
  document.execCommand(cmd, false, value);
  changed();
}
function changed() {
  dirty = true;
  refreshTitle();
  layoutSoon();
}

/** a font size in points: the browser's own command knows 7 sizes only, so a marked size is set afterwards */
function setFontSize(size: number) {
  exec("fontSize", "7");
  pageEl.querySelectorAll<HTMLElement>('span[style*="xxx-large"], font[size="7"]').forEach((e) => {
    if (e.tagName === "FONT") {
      const s = document.createElement("span");
      s.style.fontSize = pt(size);
      s.append(...e.childNodes);
      e.replaceWith(s);
    } else e.style.fontSize = pt(size);
  });
  changed();
}
function setFont(name: string) {
  exec("fontName", name);
}
function blocksStyle(fn: (b: HTMLElement) => void) {
  restoreRange();
  const bs = selectedBlocks();
  if (!bs.length) return;
  bs.forEach(fn);
  changed();
  refresh();
}
function setAlign(a: string) {
  blocksStyle((b) => (b.style.textAlign = a === "left" ? "" : a));
}
function setLine(v: number) {
  blocksStyle((b) => (b.style.lineHeight = String(Math.round(v * LINE * 100) / 100)));
}
function indent(d: number) {
  restoreRange();
  const bs = selectedBlocks();
  if (bs.some((b) => b.tagName === "LI")) {
    exec(d > 0 ? "indent" : "outdent");
    return;
  }
  blocksStyle((b) => {
    const cur = toPt(b.style.marginLeft) ?? 0;
    const v = Math.max(0, cur + d * mm(10));
    b.style.marginLeft = v ? pt(v) : "";
  });
}
function firstLine(v: number) {
  blocksStyle((b) => (b.style.textIndent = v ? pt(v) : ""));
}

const STYLES: [string, string][] = [
  ["Normal", "dx.st.normal"],
  ["Title", "dx.st.title"],
  ["Heading1", "dx.st.h1"],
  ["Heading2", "dx.st.h2"],
  ["Heading3", "dx.st.h3"],
];
function setParaStyle(id: string) {
  blocksStyle((b) => {
    b.dataset.style = id;
    const spans = (on: (s: HTMLElement) => void) => {
      // the paragraph's text sits in one span that carries the style's look
      if (!b.querySelector(":scope > span") || b.childNodes.length !== 1) {
        const s = document.createElement("span");
        s.append(...b.childNodes);
        b.append(s);
      }
      b.querySelectorAll<HTMLElement>("span:not(.dx-tab)").forEach(on);
    };
    if (id === "Normal") {
      b.querySelectorAll<HTMLElement>("span").forEach((s) => {
        s.style.fontWeight = "";
        s.style.fontSize = "";
        s.style.textTransform = "";
        s.style.letterSpacing = "";
      });
      b.style.textAlign = b.style.textAlign === "center" ? "" : b.style.textAlign;
      b.style.paddingTop = b.style.paddingBottom = "";
    } else if (id === "Title") {
      spans((s) => {
        s.style.fontWeight = "bold";
        s.style.fontSize = "";
        s.style.textTransform = "uppercase";
      });
      b.style.textAlign = "center";
      b.style.textIndent = "";
      b.style.paddingTop = b.style.paddingBottom = "12pt";
    } else {
      const lv = +id.slice(-1);
      spans((s) => {
        s.style.fontWeight = "bold";
        s.style.fontSize = pt([0, 16, 14, 13][lv] ?? 14);
      });
      b.style.textIndent = "";
      b.style.paddingTop = "12pt";
      b.style.paddingBottom = "6pt";
    }
  });
}

// ------------------------------------------------------------------ presets
/** the user's own look for a whole document: page, font, paragraphs, page numbers. Kept in this computer's settings */
export interface DocPreset {
  name: string;
  /** paper in mm, short side first */
  paper: [number, number];
  landscape: boolean;
  /** top, right, bottom, left in mm */
  margins: [number, number, number, number];
  font: string;
  /** pt */
  size: number;
  /** times single spacing */
  line: number;
  /** first line of running text, mm */
  indent: number;
  /** running text with both edges even */
  justify: boolean;
  pageNumbers: boolean;
  /** new documents start with it */
  def?: boolean;
}
const PRESETS_KEY = "nv.docPresets";
const clampN = (v: unknown, lo: number, hi: number, d: number) => (typeof v === "number" && isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);
/** a preset read back from settings, with every field checked; null when it is not one */
function cleanPreset(v: unknown): DocPreset | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const name = typeof o.name === "string" ? o.name.trim().slice(0, 60) : "";
  if (!name) return null;
  const paper = Array.isArray(o.paper) ? o.paper : [];
  const m = Array.isArray(o.margins) ? o.margins : [];
  const w = clampN(paper[0], 50, 1000, 210), hh = clampN(paper[1], 50, 1000, 297);
  return {
    name,
    paper: [Math.min(w, hh), Math.max(w, hh)],
    landscape: o.landscape === true,
    margins: [0, 1, 2, 3].map((i) => clampN(m[i], 0, 100, [20, 10, 20, 30][i])) as DocPreset["margins"],
    font: typeof o.font === "string" && o.font.trim() ? o.font.trim().slice(0, 60) : "Times New Roman",
    size: clampN(o.size, 6, 72, 14),
    line: clampN(o.line, 0.5, 5, 1),
    indent: clampN(o.indent, 0, 50, 0),
    justify: o.justify === true,
    pageNumbers: o.pageNumbers === true,
    def: o.def === true || undefined,
  };
}
export function loadPresets(): DocPreset[] {
  try {
    const v = JSON.parse(localStorage.getItem(PRESETS_KEY) ?? "[]");
    return Array.isArray(v) ? v.map(cleanPreset).filter((p): p is DocPreset => !!p) : [];
  } catch {
    return [];
  }
}
function storePresets(list: DocPreset[]) {
  try {
    localStorage.setItem(PRESETS_KEY, JSON.stringify(list));
  } catch {
    toast(tt("dx.prNoStore"), "error");
  }
}
function pageOf(p: DocPreset): PageSetup {
  const [s, l] = p.paper;
  const [top, right, bottom, left] = p.margins.map(mm);
  return { w: mm(p.landscape ? l : s), h: mm(p.landscape ? s : l), top, right, bottom, left, landscape: p.landscape };
}
/** what new documents start with: the preset marked for them, or A4 with Times New Roman 14 */
function startLook(): { page: PageSetup; font: string; size: number; pageNumbers: boolean; preset: DocPreset | null } {
  const p = loadPresets().find((x) => x.def) ?? null;
  if (p) return { page: pageOf(p), font: p.font, size: p.size, pageNumbers: p.pageNumbers, preset: p };
  return { page: { ...DEFAULT_PAGE }, font: "Times New Roman", size: 14, pageNumbers: true, preset: null };
}
/** the first paragraph of an empty document, so typing starts in the preset's spacing, indent and alignment */
function blankHtml(p: DocPreset | null): string {
  if (!p) return "<p><br></p>";
  const css = [p.line !== 1 ? `line-height:${Math.round(p.line * LINE * 100) / 100}` : "", p.indent ? `text-indent:${pt(mm(p.indent))}` : "", p.justify ? "text-align:justify" : ""].filter(Boolean).join(";");
  return css ? `<p style="${css}"><br></p>` : "<p><br></p>";
}
const r1 = (v: number) => Math.round(v * 10) / 10;
/** the open document's look as a preset: the page as it is, and the spacing and indent most of its running text has */
function presetFromDoc(name: string): DocPreset {
  const pg = doc.page;
  const runs = [...pageEl.querySelectorAll<HTMLElement>("p")].filter((p) => !p.closest("td, th") && (p.textContent ?? "").length > 70);
  const most = <T,>(vals: T[], d: T): T => {
    const n = new Map<T, number>();
    vals.forEach((v) => n.set(v, (n.get(v) ?? 0) + 1));
    return [...n].sort((a, b) => b[1] - a[1])[0]?.[0] ?? d;
  };
  const anyP = runs[0] ?? pageEl.querySelector<HTMLElement>("p");
  const line = most(runs.map((p) => (p.style.lineHeight ? Math.round((+p.style.lineHeight / LINE) * 100) / 100 : 1)), anyP?.style.lineHeight ? Math.round((+anyP.style.lineHeight / LINE) * 100) / 100 : 1);
  return {
    name,
    paper: [r1(toMm(Math.min(pg.w, pg.h))), r1(toMm(Math.max(pg.w, pg.h)))],
    landscape: pg.landscape,
    margins: [pg.top, pg.right, pg.bottom, pg.left].map((v) => r1(toMm(v))) as DocPreset["margins"],
    font: doc.font,
    size: doc.size,
    line,
    indent: most(runs.map((p) => r1(toMm(toPt(p.style.textIndent) ?? 0))), 0),
    justify: runs.length ? most(runs.map((p) => p.style.textAlign === "justify"), false) : false,
    pageNumbers: doc.pageNumbers,
  };
}
/** the whole document laid out by a preset: page, font, paragraphs, page numbers */
function applyPreset(pr: DocPreset) {
  const oldSize = doc.size;
  doc.page = pageOf(pr);
  doc.font = pr.font;
  doc.size = pr.size;
  doc.pageNumbers = pr.pageNumbers;
  const indentPt = mm(pr.indent);
  pageEl.querySelectorAll<HTMLElement>("[style]").forEach((e) => {
    if (e.classList.contains("dx-tab")) return;
    e.style.fontFamily = "";
    const fs = toPt(e.style.fontSize);
    // text at the old body size or smaller than the new one (down to 9 pt) takes the preset's size; headings keep theirs
    if (fs !== undefined && fs >= 9 && (fs <= pr.size + 0.5 || Math.abs(fs - oldSize) < 0.3)) e.style.fontSize = "";
  });
  pageEl.querySelectorAll<HTMLElement>("p, li").forEach((p) => {
    if (p.closest("td, th")) return;
    p.style.lineHeight = pr.line === 1 ? "" : String(Math.round(pr.line * LINE * 100) / 100);
    if ((toPt(p.style.paddingBottom) ?? 0) <= 10) p.style.paddingBottom = "";
    if ((toPt(p.style.paddingTop) ?? 0) <= 10) p.style.paddingTop = "";
    const text = p.textContent ?? "";
    const al = p.style.textAlign;
    // running text (a long line that is not centred or moved right) gets the preset's indent and alignment
    if (p.tagName === "P" && text.length > 70 && al !== "center" && al !== "right" && !p.style.marginLeft && !p.dataset.tabs) {
      p.style.textAlign = pr.justify ? "justify" : "";
      p.style.textIndent = indentPt ? pt(indentPt) : "";
    }
  });
  applyPage();
  changed();
  toast(tt("dx.prApplied", { name: pr.name }));
}
const PAPER_MM: [string, number, number][] = [["A4", 210, 297], ["A5", 148, 210], ["A3", 297, 420], ["Letter", 215.9, 279.4], ["Legal", 215.9, 355.6]];
const fmtN = (v: number) => String(r1(v)).replace(".", ",");
function paperName(p: DocPreset) {
  return PAPER_MM.find(([, w, hh]) => Math.abs(w - p.paper[0]) < 1 && Math.abs(hh - p.paper[1]) < 1)?.[0] ?? `${fmtN(p.paper[0])} × ${fmtN(p.paper[1])}`;
}
/** one line on what a preset sets */
function presetHint(p: DocPreset) {
  return [
    paperName(p) + (p.landscape ? ` ${tt("dx.landscape").toLowerCase()}` : ""),
    tt("dx.prMargins", { m: p.margins.map(fmtN).join("/") }),
    `${p.font} ${fmtN(p.size)}`,
    tt("dx.prLine", { v: fmtN(p.line) }),
    tt("dx.prIndent", { v: fmtN(p.indent) }),
  ].join(" · ");
}
/** makes or changes a preset; at = its place in the list when it is changed */
function presetDialog(at?: number) {
  const list = loadPresets();
  const old = at === undefined ? null : list[at];
  const p: DocPreset = old ? { ...old } : presetFromDoc("");
  const row = (label: string, el: HTMLElement) => h("label", { class: "dx-field" }, h("span", {}, label), el);
  const num = (v: number, step: string, on: (n: number) => void) => {
    const i = h("input", { class: "inp", type: "number", step, min: "0", value: String(r1(v)) }) as HTMLInputElement;
    i.addEventListener("input", () => on(+i.value || 0));
    return i;
  };
  const check = (on: boolean, label: string, set: (v: boolean) => void) => {
    const c = h("input", { type: "checkbox" }) as HTMLInputElement;
    c.checked = on;
    c.addEventListener("change", () => set(c.checked));
    return h("label", { class: "dx-check" }, c, label);
  };
  const name = h("input", { class: "inp", type: "text", maxlength: "60", placeholder: tt("dx.prNameHint"), value: p.name }) as HTMLInputElement;
  const paperSel = h("select", { class: "inp" }, ...PAPER_MM.map(([n]) => h("option", { value: n }, n))) as HTMLSelectElement;
  const own = paperName(p);
  if (!PAPER_MM.some(([n]) => n === own)) paperSel.append(h("option", { value: "own" }, own));
  paperSel.value = PAPER_MM.some(([n]) => n === own) ? own : "own";
  paperSel.addEventListener("change", () => {
    const f = PAPER_MM.find(([n]) => n === paperSel.value);
    if (f) p.paper = [f[1], f[2]];
  });
  const orient = h("select", { class: "inp" }, h("option", { value: "p" }, tt("dx.portrait")), h("option", { value: "l" }, tt("dx.landscape"))) as HTMLSelectElement;
  orient.value = p.landscape ? "l" : "p";
  orient.addEventListener("change", () => (p.landscape = orient.value === "l"));
  const fonts = FONTS.includes(p.font) ? FONTS : [p.font, ...FONTS];
  const fontPick = h("select", { class: "inp" }, ...fonts.map((f) => h("option", { value: f }, f))) as HTMLSelectElement;
  fontPick.value = p.font;
  fontPick.addEventListener("change", () => (p.font = fontPick.value));
  const lines = [1, 1.15, 1.5, 2, 2.5, 3];
  const lineSel = h("select", { class: "inp" }, ...(lines.includes(p.line) ? lines : [...lines, p.line]).map((v) => h("option", { value: String(v) }, fmtN(v)))) as HTMLSelectElement;
  lineSel.value = String(p.line);
  lineSel.addEventListener("change", () => (p.line = +lineSel.value));
  let applyNow = !old;
  const body = h(
    "div",
    { class: "dx-dlg dx-prdlg" },
    row(tt("dx.prName"), name),
    row(tt("dx.sizeBtn"), paperSel),
    row(tt("dx.orient"), orient),
    row(tt("dx.mLeft"), num(p.margins[3], "1", (v) => (p.margins[3] = v))),
    row(tt("dx.mRight"), num(p.margins[1], "1", (v) => (p.margins[1] = v))),
    row(tt("dx.mTop"), num(p.margins[0], "1", (v) => (p.margins[0] = v))),
    row(tt("dx.mBottom"), num(p.margins[2], "1", (v) => (p.margins[2] = v))),
    row(tt("of.font"), fontPick),
    row(tt("dx.prSize"), num(p.size, "0.5", (v) => (p.size = v))),
    row(tt("dx.prLineLabel"), lineSel),
    row(tt("dx.prIndentLabel"), num(p.indent, "0.5", (v) => (p.indent = v))),
    check(p.justify, tt("dx.prJustify"), (v) => (p.justify = v)),
    check(p.pageNumbers, tt("dx.pageNumbers"), (v) => (p.pageNumbers = v)),
    check(!!p.def, tt("dx.prDefault"), (v) => (p.def = v || undefined)),
    check(applyNow, tt("dx.prApplyNow"), (v) => (applyNow = v)),
  );
  const d = dialog(tt(old ? "dx.prEdit" : "dx.prNew"), body, [
    h("button", { class: "btn", onclick: () => d.close() }, tt("of.cancel")),
    h("button", {
      class: "btn primary",
      onclick: () => {
        p.name = name.value.trim();
        if (!p.name) {
          name.focus();
          return toast(tt("dx.prNoName"), "error");
        }
        const clean = cleanPreset(p);
        if (!clean) return;
        const fresh = loadPresets();
        const idx = old ? fresh.findIndex((x) => x.name === old.name) : -1;
        // a new preset with a name that is taken replaces that one
        const same = fresh.findIndex((x, i) => x.name.toLowerCase() === clean.name.toLowerCase() && i !== idx);
        if (same >= 0 && old) return toast(tt("dx.prTaken", { name: clean.name }), "error");
        if (clean.def) fresh.forEach((x) => delete x.def);
        if (idx >= 0) fresh[idx] = clean;
        else if (same >= 0) fresh[same] = clean;
        else fresh.push(clean);
        storePresets(fresh);
        d.close();
        if (applyNow) applyPreset(clean);
        else toast(tt("dx.prSaved", { name: clean.name }));
        onPresetsChanged?.();
      },
    }, tt("of.save")),
  ]);
  setTimeout(() => (old ? name.select() : name.focus()), 0);
}
let onPresetsChanged: (() => void) | null = null;
/** the list of presets: apply, change, make one the start for new documents, delete */
function presetsManager() {
  const listEl = h("div", { class: "dx-presets" });
  const draw = () => {
    const list = loadPresets();
    if (!list.length) {
      listEl.replaceChildren(h("p", { class: "dx-pr-empty" }, tt("dx.prNone")));
      return;
    }
    listEl.replaceChildren(
      ...list.map((p, i) =>
        h(
          "div",
          { class: "dx-pr-row" },
          h("div", { class: "dx-pr-text" }, h("b", {}, p.name, p.def ? h("span", { class: "dx-pr-def" }, tt("dx.prDefShort")) : null), h("small", {}, presetHint(p))),
          h("button", { class: "btn", onclick: () => applyPreset(p) }, tt("dx.prApply")),
          h("button", { class: "of-btn", title: tt("dx.prEdit"), onclick: () => presetDialog(i) }, icon("pencil", 15)),
          h("button", {
            class: `of-btn${p.def ? " on" : ""}`,
            title: tt(p.def ? "dx.prUndefault" : "dx.prDefault"),
            onclick: () => {
              const all = loadPresets();
              const on = !all[i]?.def;
              all.forEach((x, j) => (on && j === i ? (x.def = true) : delete x.def));
              storePresets(all);
              draw();
            },
          }, icon("star", 15)),
          h("button", {
            class: "of-btn",
            title: tt("dx.prDelete"),
            onclick: () => {
              if (!confirm(tt("dx.prDeleteAsk", { name: p.name }))) return;
              storePresets(loadPresets().filter((x) => x.name !== p.name));
              draw();
            },
          }, icon("trash", 15)),
        ),
      ),
    );
  };
  draw();
  const prev = onPresetsChanged;
  onPresetsChanged = draw;
  const d = dialog(tt("dx.prManage"), listEl, [
    h("button", { class: "btn", onclick: () => presetDialog() }, tt("dx.prSaveCur")),
    h("button", { class: "btn primary", onclick: () => d.close() }, tt("of.close")),
  ], () => (onPresetsChanged = prev));
}
/** the presets menu: each preset, then saving and managing them */
function presetItems(): MenuItem[] {
  const list = loadPresets();
  return [
    ...(list.length
      ? list.map((p) => ({ label: p.name + (p.def ? ` (${tt("dx.prDefShort")})` : ""), hint: presetHint(p), run: () => applyPreset(p) }))
      : [{ label: tt("dx.prNone"), disabled: true, run: () => {} }]),
    { sep: true },
    { label: tt("dx.prSaveCur") + "…", run: () => presetDialog() },
    { label: tt("dx.prManage") + "…", disabled: !list.length, run: presetsManager },
    { sep: true },
    { label: tt("dx.pageNumbers"), checked: doc.pageNumbers, run: () => { doc.pageNumbers = !doc.pageNumbers; applyPage(); changed(); } },
    { label: tt("dx.pageSetup") + "…", run: pageDialog },
  ];
}

function pageDialog() {
  const p = { ...doc.page };
  const num = (v: number, on: (n: number) => void) => {
    const i = h("input", { class: "inp", type: "number", step: "1", min: "0", value: String(Math.round(toMm(v) * 10) / 10) }) as HTMLInputElement;
    i.addEventListener("input", () => on(mm(+i.value || 0)));
    return i;
  };
  const orient = h("select", { class: "inp" }, h("option", { value: "p" }, tt("dx.portrait")), h("option", { value: "l" }, tt("dx.landscape"))) as HTMLSelectElement;
  orient.value = p.landscape ? "l" : "p";
  const pn = h("input", { type: "checkbox" }) as HTMLInputElement;
  pn.checked = doc.pageNumbers;
  const row = (label: string, el: HTMLElement) => h("label", { class: "dx-field" }, h("span", {}, label), el);
  const body = h(
    "div",
    { class: "dx-dlg" },
    row(tt("dx.mLeft"), num(p.left, (v) => (p.left = v))),
    row(tt("dx.mRight"), num(p.right, (v) => (p.right = v))),
    row(tt("dx.mTop"), num(p.top, (v) => (p.top = v))),
    row(tt("dx.mBottom"), num(p.bottom, (v) => (p.bottom = v))),
    row(tt("dx.orient"), orient),
    h("label", { class: "dx-check" }, pn, tt("dx.pageNumbers")),
  );
  const d = dialog(tt("dx.pageSetup"), body, [
    h("button", { class: "btn", onclick: () => d.close() }, tt("of.cancel")),
    h("button", {
      class: "btn primary",
      onclick: () => {
        const land = orient.value === "l";
        const short = Math.min(p.w, p.h), long = Math.max(p.w, p.h);
        doc.page = { ...p, landscape: land, w: land ? long : short, h: land ? short : long };
        doc.pageNumbers = pn.checked;
        applyPage();
        changed();
        d.close();
      },
    }, "OK"),
  ]);
}

// ------------------------------------------------------------------ tables
function insertTable(rows: number, cols: number) {
  const textW = doc.page.w - doc.page.left - doc.page.right;
  const w = textW / cols;
  const cell = `<td style="border:0.5pt solid #000000;vertical-align:top"><p><br></p></td>`;
  const html = `<table class="dx-table" style="width:${pt(textW)}"><colgroup>${`<col style="width:${pt(w)}">`.repeat(cols)}</colgroup>${`<tr>${cell.repeat(cols)}</tr>`.repeat(rows)}</table><p><br></p>`;
  exec("insertHTML", html);
}
function tableMenu(e: MouseEvent, td: HTMLTableCellElement) {
  const tr = td.parentElement as HTMLTableRowElement;
  const table = td.closest("table") as HTMLTableElement;
  const ci = [...tr.cells].indexOf(td);
  const newCell = (from: HTMLTableCellElement) => {
    const c = document.createElement("td");
    c.setAttribute("style", from.getAttribute("style") ?? "");
    c.innerHTML = "<p><br></p>";
    return c;
  };
  const cols = () => table.querySelector("colgroup");
  const done = () => {
    changed();
    closeMenu();
  };
  const items: MenuItem[] = [
    { label: tt("dx.rowAbove"), run: () => { const r = document.createElement("tr"); [...tr.cells].forEach((c) => r.append(newCell(c))); tr.before(r); done(); } },
    { label: tt("dx.rowBelow"), run: () => { const r = document.createElement("tr"); [...tr.cells].forEach((c) => r.append(newCell(c))); tr.after(r); done(); } },
    { label: tt("dx.colLeft"), run: () => { [...table.rows].forEach((r) => { const c = r.cells[Math.min(ci, r.cells.length - 1)]; if (c) c.before(newCell(c)); }); cols()?.children[ci]?.before(cols()!.children[ci].cloneNode()); fitCols(table); done(); } },
    { label: tt("dx.colRight"), run: () => { [...table.rows].forEach((r) => { const c = r.cells[Math.min(ci, r.cells.length - 1)]; if (c) c.after(newCell(c)); }); cols()?.children[ci]?.after(cols()!.children[ci].cloneNode()); fitCols(table); done(); } },
    { sep: true },
    { label: tt("dx.delRow"), run: () => { if (table.rows.length > 1) tr.remove(); else table.remove(); done(); } },
    { label: tt("dx.delCol"), run: () => { [...table.rows].forEach((r) => r.cells[Math.min(ci, r.cells.length - 1)]?.remove()); cols()?.children[ci]?.remove(); if (!table.rows[0]?.cells.length) table.remove(); else fitCols(table); done(); } },
    { label: tt("dx.mergeRight"), disabled: !td.nextElementSibling, run: () => { const n = td.nextElementSibling as HTMLTableCellElement; td.colSpan += n.colSpan; td.append(...n.childNodes); n.remove(); done(); } },
    { sep: true },
    { label: tt("dx.bordersAll"), run: () => { table.querySelectorAll<HTMLElement>("td, th").forEach((c) => { c.style.border = "0.5pt solid #000000"; }); done(); } },
    { label: tt("dx.bordersNone"), run: () => { table.querySelectorAll<HTMLElement>("td, th").forEach((c) => { c.style.border = "none"; }); done(); } },
    { label: tt("dx.delTable"), run: () => { table.remove(); done(); } },
  ];
  showMenu(e.clientX, e.clientY, items);
}
/** columns share the table's width again after one is added or taken away */
function fitCols(table: HTMLTableElement) {
  const cg = table.querySelector("colgroup");
  if (!cg) return;
  const total = toPt(table.style.width) ?? doc.page.w - doc.page.left - doc.page.right;
  const n = cg.children.length || 1;
  [...cg.children].forEach((c) => ((c as HTMLElement).style.width = pt(total / n)));
}

// ------------------------------------------------------------------ paste
const KEEP_CSS = ["font-weight", "font-style", "text-decoration", "text-decoration-line", "color", "background-color", "font-size", "font-family", "text-align", "margin-left", "text-indent", "vertical-align", "border", "border-top", "border-bottom", "border-left", "border-right", "width", "text-transform"];
const KEEP_TAGS = /^(P|BR|B|STRONG|I|EM|U|S|STRIKE|SUB|SUP|SPAN|A|TABLE|TBODY|THEAD|TR|TD|TH|COLGROUP|COL|OL|UL|LI|H1|H2|H3|H4|IMG|DIV)$/;
function cleanHtml(html: string): string {
  const d = new DOMParser().parseFromString(html, "text/html");
  const walk = (n: Node): Node[] => {
    if (n.nodeType === 3) return [document.createTextNode((n.textContent ?? "").replace(/\s+/g, " "))];
    if (!(n instanceof HTMLElement)) return [];
    const kids = [...n.childNodes].flatMap(walk);
    if (!KEEP_TAGS.test(n.tagName)) return kids;
    if (n.tagName === "IMG" && !(n as HTMLImageElement).src.startsWith("data:")) return [];
    const e = document.createElement(n.tagName === "DIV" ? "p" : n.tagName.toLowerCase());
    const css: string[] = [];
    for (const k of KEEP_CSS) {
      const v = n.style.getPropertyValue(k);
      if (v && !/mso|windowtext/i.test(v)) css.push(`${k}:${v}`);
    }
    if (css.length) e.setAttribute("style", css.join(";"));
    for (const a of ["href", "colspan", "rowspan", "src", "width", "height"]) {
      const v = n.getAttribute(a);
      if (v && !(a === "href" && /^javascript:/i.test(v))) e.setAttribute(a, v);
    }
    if (e.tagName === "TD" || e.tagName === "TH") {
      if (!e.style.border && !e.style.borderTop) e.style.border = "0.5pt solid #000000";
    }
    e.append(...kids);
    return [e];
  };
  const box = document.createElement("div");
  box.append(...[...d.body.childNodes].flatMap(walk));
  return box.innerHTML;
}
function onPaste(e: ClipboardEvent) {
  const dt = e.clipboardData;
  if (!dt) return;
  const file = [...dt.files].find((f) => f.type.startsWith("image/"));
  if (file) {
    e.preventDefault();
    const fr = new FileReader();
    fr.onload = () => insertImage(String(fr.result));
    fr.readAsDataURL(file);
    return;
  }
  const html = dt.getData("text/html");
  e.preventDefault();
  if (html) document.execCommand("insertHTML", false, cleanHtml(html));
  else {
    const text = dt.getData("text/plain");
    document.execCommand("insertHTML", false, text.includes("\n") ? textToHtml(text) : text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\t/g, '<span class="dx-tab">\t</span>'));
  }
  changed();
}
function insertImage(src: string) {
  const im = new Image();
  im.onload = () => {
    const maxW = (doc.page.w - doc.page.left - doc.page.right) * (4 / 3);
    const w = Math.min(im.naturalWidth, maxW), hh = Math.round((im.naturalHeight * w) / im.naturalWidth);
    exec("insertHTML", `<img src="${src}" width="${Math.round(w)}" height="${hh}">`);
  };
  im.src = src;
}
async function pickImage() {
  saveRange();
  const f = await pickFile(tt("dx.images"), ["png", "jpg", "jpeg", "gif", "bmp", "webp"]);
  if (!f) return;
  const ext = extOf(f.name);
  const mime = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : `image/${ext}`;
  const { b64 } = await import("./docx");
  insertImage(`data:${mime};base64,${b64(f.bytes)}`);
}

// ------------------------------------------------------------------ keys
function onKey(e: KeyboardEvent) {
  e.stopPropagation();
  const ctrl = e.ctrlKey || e.metaKey;
  if (ctrl && !e.altKey) {
    const map: Record<string, () => void> = {
      KeyS: () => void (e.shiftKey ? saveAs() : saveFile()),
      KeyO: () => void openDialog(),
      KeyN: () => void newDoc(),
      KeyP: print,
      KeyE: () => setAlign("center"),
      KeyL: () => setAlign("left"),
      KeyR: () => setAlign("right"),
      KeyJ: () => setAlign("justify"),
      Enter: () => exec("insertHTML", '<hr class="dx-pb" contenteditable="false"><p><br></p>'),
      Equal: () => exec(e.shiftKey ? "superscript" : "subscript"),
      Digit0: () => zoomTo(1),
      KeyF: () => openFind(false),
      KeyH: () => openFind(true),
      KeyK: insertLink,
      BracketRight: () => stepSize(1),
      BracketLeft: () => stepSize(-1),
      Space: () => exec("removeFormat"),
    };
    if (map[e.code]) {
      e.preventDefault();
      saveRange();
      map[e.code]();
    }
    return;
  }
  if (e.key === "Escape" && painter) {
    stopPainter();
    return;
  }
  if (e.key === "Tab") {
    const sel = getSelection();
    const td = sel?.anchorNode && (sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode.parentElement)?.closest("td, th");
    const li = sel?.anchorNode && (sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode.parentElement)?.closest("li");
    e.preventDefault();
    if (td && pageEl.contains(td)) {
      // Tab walks the table's cells
      const cells = [...(td.closest("table") as HTMLTableElement).querySelectorAll("td, th")];
      const next = cells[cells.indexOf(td) + (e.shiftKey ? -1 : 1)];
      if (next) {
        const r = document.createRange();
        r.selectNodeContents(next);
        r.collapse(true);
        sel!.removeAllRanges();
        sel!.addRange(r);
      }
      return;
    }
    if (li) {
      document.execCommand(e.shiftKey ? "outdent" : "indent");
      changed();
      return;
    }
    document.execCommand("insertHTML", false, '<span class="dx-tab">\t</span>');
    changed();
  }
}
function zoomTo(z: number) {
  zoom = Math.max(0.3, Math.min(3, Math.round(z * 10) / 10));
  applyPage();
  refresh();
}

// ------------------------------------------------------------------ toolbar state
function refresh() {
  if (!root || !shown) return;
  const sel = getSelection();
  let el: Element | null = null;
  if (sel && sel.rangeCount && pageEl.contains(sel.anchorNode)) el = sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode!.parentElement;
  if (el) {
    const cs = getComputedStyle(el);
    const fam = cs.fontFamily.split(",")[0].replace(/['"]/g, "").trim();
    if (![...fontSel.options].some((o) => o.value === fam)) fontSel.append(h("option", { value: fam }, fam));
    fontSel.value = fam;
    const size = Math.round(parseFloat(cs.fontSize) * 0.75 * 2) / 2;
    if (![...sizeSel.options].some((o) => o.value === String(size))) sizeSel.append(h("option", { value: String(size) }, String(size)));
    sizeSel.value = String(size);
    const q = (c: string) => {
      try {
        return document.queryCommandState(c);
      } catch {
        return false;
      }
    };
    btns.get("b")?.classList.toggle("on", q("bold"));
    btns.get("i")?.classList.toggle("on", q("italic"));
    btns.get("u")?.classList.toggle("on", q("underline"));
    btns.get("s")?.classList.toggle("on", q("strikeThrough"));
    btns.get("sub")?.classList.toggle("on", q("subscript"));
    btns.get("sup")?.classList.toggle("on", q("superscript"));
    const blk = blockOf(el);
    const al = blk ? getComputedStyle(blk).textAlign : "left";
    for (const a of ["left", "center", "right", "justify"]) btns.get("a" + a)?.classList.toggle("on", al === a || (a === "left" && al === "start"));
    btns.get("ol")?.classList.toggle("on", !!el.closest("ol"));
    btns.get("ul")?.classList.toggle("on", !!el.closest("ul"));
    styleSel.value = blk?.dataset.style && STYLES.some(([k]) => k === blk.dataset.style) ? blk.dataset.style : "Normal";
  }
  const text = pageEl.innerText;
  const words = (text.match(/[\p{L}\p{N}]+/gu) ?? []).length;
  zoomRange.value = String(Math.round(zoom * 100));
  zoomPct.textContent = `${Math.round(zoom * 100)}%`;
  statusInfo.replaceChildren(
    h("span", {}, tt("dx.pages", { n: pageCount })),
    h("span", {}, tt("dx.words", { n: words })),
    h("span", {}, `${Math.round(toMm(doc.page.w))}×${Math.round(toMm(doc.page.h))} ${tt("dx.mm")} · ${tt("dx.margins")} ${[doc.page.left, doc.page.right, doc.page.top, doc.page.bottom].map((v) => Math.round(toMm(v))).join("/")}`),
  );
}
function refreshTitle() {
  if (titleEl) titleEl.textContent = (fileName || tt("dx.untitled")) + (dirty ? " •" : "");
}

// ------------------------------------------------------------------ files
async function confirmClose(): Promise<boolean> {
  if (!dirty) return true;
  const a = await askSave(fileName || tt("dx.untitled"));
  if (a === "cancel") return false;
  if (a === "save") return saveFile();
  return true;
}
async function newDoc(html?: string) {
  if (!(await confirmClose())) return;
  const look = startLook();
  Object.assign(doc, { page: look.page, font: look.font, size: look.size, pkg: null, sect: null, pageNumbers: look.pageNumbers });
  filePath = null;
  fileName = "";
  setHtml(html ?? blankHtml(look.preset));
  dirty = false;
  refreshTitle();
  placeCaret();
}
function placeCaret() {
  pageEl.focus();
  const first = pageEl.querySelector("p, li");
  if (first) {
    const r = document.createRange();
    r.selectNodeContents(first);
    r.collapse(true);
    getSelection()?.removeAllRanges();
    getSelection()?.addRange(r);
  }
}
async function openDialog() {
  if (!(await confirmClose())) return;
  try {
    const f = await pickFile(tt("dx.filter"), ["docx", "docm", "txt", "doc", "rtf", "odt"]);
    if (f) await load(f);
  } catch (e) {
    toast(String(e), "error");
  }
}
async function load(f: Opened) {
  const ext = extOf(f.name);
  const old = isCfb(f.bytes);
  if (!old && (ext === "doc" || ext === "rtf" || ext === "odt")) return toast(tt("dx.oldFormat", { ext: ext.toUpperCase() }), "error");
  try {
    if (old) {
      const d = readDoc(f.bytes);
      Object.assign(doc, { page: d.page, font: d.font, size: d.size, pkg: null, sect: null, pageNumbers: false });
      setHtml(d.html);
      filePath = null;
      fileName = baseName(f.name) + ".docx";
      toast(tt("dx.fromDoc"));
    } else if (ext === "txt") {
      const look = startLook();
      Object.assign(doc, { page: look.page, font: look.font, size: look.size, pkg: null, sect: null, pageNumbers: false });
      setHtml(textToHtml(new TextDecoder().decode(f.bytes)));
      filePath = null;
      fileName = baseName(f.name) + ".docx";
    } else {
      const d = await readDocx(f.bytes);
      Object.assign(doc, { page: d.page, font: d.font, size: d.size, pkg: d.pkg, sect: d.sect, pageNumbers: d.pageNumbers });
      setHtml(d.html);
      filePath = ext === "docx" ? f.path : null;
      fileName = ext === "docx" ? f.name : baseName(f.name) + ".docx";
      if (ext === "docm") toast(tt("dx.noMacros"));
    }
  } catch (e) {
    return toast(tt("dx.openFailed", { e: String(e) }), "error");
  }
  dirty = false;
  refreshTitle();
  scrollEl.scrollTop = 0;
}
/** the edited page as the tree docx.ts writes, with each table's column widths measured */
function tree(): HNode[] {
  pageEl.querySelectorAll("table").forEach((t) => {
    if (t.querySelector("colgroup")) return;
    const row = t.rows[0];
    if (!row) return;
    const cg = document.createElement("colgroup");
    for (const c of row.cells) for (let i = 0; i < c.colSpan; i++) {
      const col = document.createElement("col");
      col.style.width = pt((c.getBoundingClientRect().width / zoom / c.colSpan) * 0.75);
      cg.append(col);
    }
    t.prepend(cg);
  });
  const conv = (n: Node): HNode | null => {
    if (n.nodeType === 3) return n.textContent ?? "";
    if (!(n instanceof Element)) return null;
    const a: Record<string, string> = {};
    for (const at of n.attributes) a[at.name] = at.value;
    return { t: n.tagName.toLowerCase(), a, c: [...n.childNodes].map(conv).filter((x): x is HNode => x !== null) };
  };
  return [...pageEl.childNodes].map(conv).filter((x): x is HNode => x !== null);
}
async function bytes() {
  return writeDocx(tree(), { page: doc.page, font: doc.font, size: doc.size, pageNumbers: doc.pageNumbers, pkg: doc.pkg, sect: doc.sect });
}
async function saveFile(): Promise<boolean> {
  if (!filePath) return saveAs();
  try {
    const p = await saveBytes(await bytes(), fileName, [{ name: "Word", ext: "docx" }], filePath);
    if (p === null) return false;
    dirty = false;
    refreshTitle();
    toast(tt("of.saved", { name: fileName }));
    return true;
  } catch (e) {
    toast(String(e), "error");
    return false;
  }
}
async function saveAs(): Promise<boolean> {
  try {
    const name = fileName || `${tt("dx.untitled")}.docx`;
    const p = await saveBytes(await bytes(), name, [{ name: "Word", ext: "docx" }]);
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
/** the printout and the PDF: the page's own margins, numbers from page 2 */
function printout() {
  return pagesHtml(pageEl.innerHTML, doc, fileName || tt("dx.untitled"));
}
/** a document's body as pages to print or to save as PDF, with its page size, margins, font and page numbers */
function pagesHtml(body: string, d: Pick<DocxDoc, "page" | "font" | "size" | "pageNumbers">, title: string) {
  const p = d.page;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title.replace(/</g, "&lt;")}</title><style>
@page { size: ${toMm(p.w).toFixed(1)}mm ${toMm(p.h).toFixed(1)}mm; margin: ${pt(p.top)} ${pt(p.right)} ${pt(p.bottom)} ${pt(p.left)};
  ${d.pageNumbers ? `@top-center { content: counter(page); font: 12pt '${d.font}', 'Times New Roman', serif; }` : ""} }
@page :first { @top-center { content: none; } }
body { margin: 0; font: ${pt(d.size)} '${d.font}', 'Times New Roman', serif; }
${PAGE_CSS}
</style></head><body>${body}</body></html>`;
}
/** For the Converter: an opened .docx or .doc as the same pages the editor prints, without opening it in the editor. */
export const docPrintout = (d: DocxDoc, title: string) => pagesHtml(d.html, d, title);
const print = () => printHtml(printout());
async function pdf() {
  try {
    const p = await savePdf(printout(), `${baseName(fileName || tt("dx.untitled"))}.pdf`, doc.page.w, doc.page.h);
    if (p) toast(tt("of.pdfDone"));
  } catch (e) {
    toast(String(e), "error");
  }
}
/** what the editor and the printout share */
const PAGE_CSS = `
p, li, h1, h2, h3, h4, h5, h6 { margin: 0; line-height: ${LINE}; orphans: 2; widows: 2; }
ol, ul { margin: 0; }
table { border-collapse: collapse; table-layout: fixed; }
td, th { padding: 0 5.4pt; vertical-align: top; }
td > p, th > p { text-indent: 0; }
span.dx-tab { display: inline-block; white-space: pre; overflow: hidden; vertical-align: baseline; }
hr.dx-pb { break-after: page; border: 0; margin: 0; height: 0; }
ol.dx-paren > li::marker { content: counter(list-item) ") "; }
img { max-width: 100%; }
a { color: #0563c1; }`;

// ------------------------------------------------------------------ more commands
function anchorEl(): Element | null {
  const sel = getSelection();
  if (!sel || !sel.rangeCount || !pageEl.contains(sel.anchorNode)) return null;
  return sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode!.parentElement;
}
function stepSize(d: number) {
  const cur = +sizeSel.value || doc.size;
  const next = d > 0 ? SIZES.find((s) => s > cur) ?? cur + 4 : [...SIZES].reverse().find((s) => s < cur) ?? Math.max(1, cur - 1);
  setFontSize(next);
  refresh();
}

/** format painter: the look under the cursor is remembered, the next selection gets it */
let painter: { font: string; size: number; b: boolean; i: boolean; u: boolean; s: boolean; color: string; bg: string } | null = null;
function pickFormat() {
  if (painter) return stopPainter();
  restoreRange();
  const el = anchorEl();
  if (!el) return;
  const cs = getComputedStyle(el);
  const q = (c: string) => {
    try {
      return document.queryCommandState(c);
    } catch {
      return false;
    }
  };
  let bg = "";
  for (let e: Element | null = el; e && e !== pageEl; e = e.parentElement) {
    const b = getComputedStyle(e).backgroundColor;
    if (b && b !== "transparent" && !/rgba\(.*,\s*0\)$/.test(b)) {
      bg = b;
      break;
    }
    if (blockOf(e) === e) break;
  }
  painter = { font: cs.fontFamily.split(",")[0].replace(/['"]/g, "").trim(), size: Math.round(parseFloat(cs.fontSize) * 0.75 * 2) / 2, b: q("bold"), i: q("italic"), u: q("underline"), s: q("strikeThrough"), color: cs.color, bg };
  btns.get("paint")?.classList.add("on");
  pageEl.classList.add("dx-painting");
}
function stopPainter() {
  painter = null;
  btns.get("paint")?.classList.remove("on");
  pageEl.classList.remove("dx-painting");
}
function applyPainter() {
  const sel = getSelection();
  if (!painter || !sel || sel.isCollapsed || !inPage()) return;
  const f = painter;
  stopPainter();
  saveRange();
  exec("removeFormat");
  exec("fontName", f.font);
  setFontSize(f.size);
  for (const [on, cmd] of [[f.b, "bold"], [f.i, "italic"], [f.u, "underline"], [f.s, "strikeThrough"]] as const) {
    let st = false;
    try {
      st = document.queryCommandState(cmd);
    } catch {}
    if (on !== st) exec(cmd);
  }
  exec("foreColor", f.color);
  if (f.bg) exec("hiliteColor", f.bg);
  refresh();
}

function insertLink() {
  restoreRange();
  const a = anchorEl()?.closest("a");
  const cur = a?.getAttribute("href") ?? "https://";
  const v = prompt(tt("dx.linkAsk"), cur);
  if (v === null) return;
  const t = v.trim();
  if (!t || t === "https://") {
    if (a) {
      restoreRange();
      const r = document.createRange();
      r.selectNodeContents(a);
      getSelection()?.removeAllRanges();
      getSelection()?.addRange(r);
      document.execCommand("unlink");
      changed();
    }
    return;
  }
  const url = /^(https?:|mailto:|#)/i.test(t) ? t : t.includes("@") && !t.includes("/") ? `mailto:${t}` : `https://${t}`;
  restoreRange();
  const sel = getSelection();
  const esc = (x: string) => x.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
  if (!sel || sel.isCollapsed) exec("insertHTML", `<a href="${esc(url)}">${esc(t)}</a>`);
  else exec("createLink", url);
}

const SYMBOLS = ["§", "№", "«»", "„“", "—", "–", "…", "°", "±", "×", "÷", "≈", "≠", "≤", "≥", "²", "³", "½", "₴", "€", "$", "©", "®", "™", "•", "→", "←", "✓"];
function symbolItems(): MenuItem[] {
  return SYMBOLS.map((c) => ({
    label: c,
    run: () => {
      if (c.length === 2 && /[«„]/.test(c[0])) {
        // quotes go round the selected text
        restoreRange();
        const t = getSelection()?.toString() ?? "";
        exec("insertText", c[0] + t + c[1]);
      } else exec("insertText", c);
    },
  }));
}
function insertDate() {
  const d = new Date();
  const p2 = (n: number) => String(n).padStart(2, "0");
  exec("insertText", `${p2(d.getDate())}.${p2(d.getMonth() + 1)}.${d.getFullYear()}`);
}

/** letter case of the selection, keeping its formatting: each text node is changed in place */
function changeCase(kind: "upper" | "lower" | "sentence" | "words") {
  restoreRange();
  const sel = getSelection();
  if (!sel || sel.isCollapsed || !inPage()) return;
  const r = sel.getRangeAt(0);
  const parts: { n: Text; a: number; b: number }[] = [];
  const w = document.createTreeWalker(r.commonAncestorContainer, NodeFilter.SHOW_TEXT);
  for (let n = (r.commonAncestorContainer.nodeType === 3 ? r.commonAncestorContainer : w.nextNode()) as Text | null; n; n = w.nextNode() as Text | null) {
    if (!r.intersectsNode(n)) continue;
    const a = n === r.startContainer ? r.startOffset : 0, b = n === r.endContainer ? r.endOffset : n.data.length;
    if (b > a) parts.push({ n, a, b });
    if (n === r.commonAncestorContainer) break;
  }
  const all = parts.map((p) => p.n.data.slice(p.a, p.b)).join("");
  let out = all.toLocaleLowerCase();
  if (kind === "upper") out = all.toLocaleUpperCase();
  else if (kind === "words") out = out.replace(/(^|[^\p{L}\p{N}'’])(\p{L})/gu, (_, s: string, c: string) => s + c.toLocaleUpperCase());
  else if (kind === "sentence") out = out.replace(/(^\s*|[.!?…]\s+)(\p{L})/gu, (_, s: string, c: string) => s + c.toLocaleUpperCase());
  const same = out.length === all.length;
  let at = 0;
  const ends: number[] = [];
  for (const p of parts) {
    const len = p.b - p.a;
    const piece = same ? out.slice(at, at + len) : kind === "upper" ? p.n.data.slice(p.a, p.b).toLocaleUpperCase() : p.n.data.slice(p.a, p.b).toLocaleLowerCase();
    p.n.data = p.n.data.slice(0, p.a) + piece + p.n.data.slice(p.b);
    ends.push(p.a + piece.length);
    at += len;
  }
  if (parts.length) {
    const nr = document.createRange();
    nr.setStart(parts[0].n, parts[0].a);
    const last = parts[parts.length - 1];
    nr.setEnd(last.n, ends[ends.length - 1]);
    sel.removeAllRanges();
    sel.addRange(nr);
  }
  changed();
}

function paraDialog() {
  restoreRange();
  const bs = selectedBlocks();
  const b = bs[0];
  if (!b) return;
  const cs = getComputedStyle(b);
  const px2pt = (v: string) => (parseFloat(v) || 0) * 0.75;
  const fields = {
    l: toMm(toPt(b.style.marginLeft) ?? 0),
    r: toMm(toPt(b.style.marginRight) ?? 0),
    f: toMm(px2pt(cs.textIndent)),
    before: px2pt(cs.paddingTop),
    after: px2pt(cs.paddingBottom),
    line: b.style.lineHeight ? Math.round((+b.style.lineHeight / LINE) * 100) / 100 : 1,
  };
  const num = (v: number, step: string, on: (n: number) => void) => {
    const i = h("input", { class: "inp", type: "number", step, value: String(Math.round(v * 10) / 10) }) as HTMLInputElement;
    i.addEventListener("input", () => on(+i.value || 0));
    return i;
  };
  const lineSel = h("select", { class: "inp" }, ...[1, 1.15, 1.5, 2, 2.5, 3].map((v) => h("option", { value: String(v) }, String(v).replace(".", ",")))) as HTMLSelectElement;
  if (![...lineSel.options].some((o) => +o.value === fields.line)) lineSel.append(h("option", { value: String(fields.line) }, String(fields.line).replace(".", ",")));
  lineSel.value = String(fields.line);
  const row = (label: string, el: HTMLElement) => h("label", { class: "dx-field" }, h("span", {}, label), el);
  const body = h(
    "div",
    { class: "dx-dlg" },
    row(tt("dx.pIndL"), num(fields.l, "1", (v) => (fields.l = v))),
    row(tt("dx.pIndR"), num(fields.r, "1", (v) => (fields.r = v))),
    row(tt("dx.pFirst"), num(fields.f, "0.5", (v) => (fields.f = v))),
    row(tt("dx.pBefore"), num(fields.before, "1", (v) => (fields.before = v))),
    row(tt("dx.pAfter"), num(fields.after, "1", (v) => (fields.after = v))),
    row(tt("dx.pLine"), lineSel),
  );
  const d = dialog(tt("dx.paragraph"), body, [
    h("button", { class: "btn", onclick: () => d.close() }, tt("of.cancel")),
    h("button", {
      class: "btn primary",
      onclick: () => {
        d.close();
        blocksStyle((x) => {
          x.style.marginLeft = fields.l > 0 ? pt(mm(fields.l)) : "";
          x.style.marginRight = fields.r > 0 ? pt(mm(fields.r)) : "";
          x.style.textIndent = fields.f ? pt(mm(fields.f)) : "";
          if (fields.f < 0 && fields.l < -fields.f) x.style.marginLeft = pt(mm(-fields.f));
          x.style.paddingTop = fields.before > 0 ? pt(fields.before) : "";
          x.style.paddingBottom = fields.after > 0 ? pt(fields.after) : "";
          x.style.lineHeight = String(Math.round(+lineSel.value * LINE * 100) / 100);
        });
      },
    }, "OK"),
  ]);
}

// ------------------------------------------------------------------ page layout
function setMargins(top: number, right: number, bottom: number, left: number) {
  doc.page = { ...doc.page, top: mm(top), right: mm(right), bottom: mm(bottom), left: mm(left) };
  applyPage();
  changed();
}
function setOrientation(land: boolean) {
  const p = doc.page;
  const short = Math.min(p.w, p.h), long = Math.max(p.w, p.h);
  doc.page = { ...p, landscape: land, w: land ? long : short, h: land ? short : long };
  applyPage();
  changed();
}
const PAPER: [string, number, number][] = [["A4", 210, 297], ["A5", 148, 210], ["A3", 297, 420], ["Letter", 215.9, 279.4], ["Legal", 215.9, 355.6]];
function setPaper(w: number, hh: number) {
  const land = doc.page.landscape;
  doc.page = { ...doc.page, w: mm(land ? hh : w), h: mm(land ? w : hh) };
  applyPage();
  changed();
}
function marginItems(): MenuItem[] {
  const m = doc.page;
  const is = (t: number, r: number, b: number, l: number) => [m.top, m.right, m.bottom, m.left].every((v, i) => Math.abs(toMm(v) - [t, r, b, l][i]) < 0.3);
  return [
    { label: tt("dx.mNormal"), checked: is(20, 10, 20, 30), run: () => setMargins(20, 10, 20, 30) },
    { label: tt("dx.mNarrow"), checked: is(12.7, 12.7, 12.7, 12.7), run: () => setMargins(12.7, 12.7, 12.7, 12.7) },
    { label: tt("dx.mModerate"), checked: is(25.4, 19.1, 25.4, 19.1), run: () => setMargins(25.4, 19.1, 25.4, 19.1) },
    { label: tt("dx.mWide"), checked: is(25.4, 50.8, 25.4, 50.8), run: () => setMargins(25.4, 50.8, 25.4, 50.8) },
    { sep: true },
    { label: tt("dx.mCustom"), run: pageDialog },
  ];
}
function sizeItems(): MenuItem[] {
  const short = toMm(Math.min(doc.page.w, doc.page.h)), long = toMm(Math.max(doc.page.w, doc.page.h));
  return PAPER.map(([n, w, hh]) => ({ label: n, hint: `${String(w).replace(".", ",")} × ${String(hh).replace(".", ",")} ${tt("dx.mm")}`, checked: Math.abs(short - w) < 1 && Math.abs(long - hh) < 1, run: () => setPaper(w, hh) }));
}
function zoomFit(whole: boolean) {
  const k = 4 / 3;
  const zw = (scrollEl.clientWidth - 56) / (doc.page.w * k);
  const zh = (scrollEl.clientHeight - 60) / (doc.page.h * k);
  zoom = Math.max(0.3, Math.min(3, whole ? Math.min(zw, zh) : zw));
  applyPage();
  refresh();
}

// ------------------------------------------------------------------ find and replace
let findBar: HTMLElement, findIn: HTMLInputElement, replIn: HTMLInputElement, findCase: HTMLInputElement, findInfo: HTMLElement;
function findMatches(): Range[] {
  const q = findIn?.value ?? "";
  const out: Range[] = [];
  if (!q) return out;
  const cs = findCase.checked;
  let str = "";
  const map: { n: Text; at: number }[] = [];
  let last: Element | null = null;
  const w = document.createTreeWalker(pageEl, NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode() as Text | null; n; n = w.nextNode() as Text | null) {
    const b = n.parentElement?.closest("p, li, h1, h2, h3, h4, h5, h6, td, th, div") ?? null;
    if (b !== last) {
      str += "\n";
      last = b;
    }
    map.push({ n, at: str.length });
    str += n.data;
  }
  const hay = cs ? str : str.toLocaleLowerCase(), nee = cs ? q : q.toLocaleLowerCase();
  const locate = (pos: number, end: boolean) => {
    let lo = 0, hi = map.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (map[mid].at < pos || (!end && map[mid].at === pos)) lo = mid;
      else hi = mid - 1;
    }
    const m = map[lo];
    return { n: m.n, o: Math.min(m.n.data.length, pos - m.at) };
  };
  if (hay.length !== str.length) return out;
  for (let i = hay.indexOf(nee); i >= 0 && out.length < 5000; i = hay.indexOf(nee, i + nee.length)) {
    const a = locate(i, false), b = locate(i + nee.length, true);
    const r = document.createRange();
    r.setStart(a.n, a.o);
    r.setEnd(b.n, b.o);
    out.push(r);
  }
  return out;
}
function markMatches(ms: Range[]) {
  const reg = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
  const HL = (window as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
  if (!reg || !HL) return;
  if (ms.length && findBar && !findBar.hidden) reg.set("dx-find", new HL(...ms));
  else reg.delete("dx-find");
}
function showMatch(r: Range) {
  const sel = getSelection()!;
  pageEl.focus({ preventScroll: true });
  sel.removeAllRanges();
  sel.addRange(r);
  savedRange = r.cloneRange();
  const rr = r.getBoundingClientRect(), sr = scrollEl.getBoundingClientRect();
  if (rr.top < sr.top + 20 || rr.bottom > sr.bottom - 20) scrollEl.scrollTop += rr.top - sr.top - scrollEl.clientHeight / 3;
  if (rr.left < sr.left || rr.right > sr.right) scrollEl.scrollLeft += rr.left - sr.left - 40;
}
function findGo(dir: 1 | -1, keepFocus = true) {
  const ms = findMatches();
  markMatches(ms);
  if (!ms.length) {
    findInfo.textContent = findIn.value ? tt("of.notFound") : "";
    return;
  }
  const sel = getSelection();
  const cur = sel && sel.rangeCount && inPage() ? sel.getRangeAt(0) : null;
  let idx: number;
  if (!cur) idx = dir > 0 ? 0 : ms.length - 1;
  else if (dir > 0) {
    idx = ms.findIndex((m) => m.compareBoundaryPoints(Range.START_TO_START, cur) > 0 || (m.compareBoundaryPoints(Range.START_TO_START, cur) === 0 && cur.collapsed));
    if (idx < 0) idx = 0;
  } else {
    idx = -1;
    ms.forEach((m, i) => m.compareBoundaryPoints(Range.START_TO_START, cur) < 0 && (idx = i));
    if (idx < 0) idx = ms.length - 1;
  }
  showMatch(ms[idx]);
  findInfo.textContent = tt("of.findCount", { i: idx + 1, n: ms.length });
  if (keepFocus) findIn.focus({ preventScroll: true });
}
function replaceOne() {
  const sel = getSelection();
  const q = findIn.value;
  if (sel && sel.rangeCount && inPage()) {
    const t = sel.toString();
    if (t && (findCase.checked ? t === q : t.toLocaleLowerCase() === q.toLocaleLowerCase())) {
      document.execCommand("insertText", false, replIn.value);
      changed();
    }
  }
  findGo(1);
}
function replaceAll() {
  const ms = findMatches();
  if (!ms.length) {
    findInfo.textContent = tt("of.notFound");
    return;
  }
  pageEl.focus({ preventScroll: true });
  const sel = getSelection()!;
  // from the end, so the earlier matches' places stay as they were
  for (const m of ms.reverse()) {
    sel.removeAllRanges();
    sel.addRange(m);
    if (replIn.value) document.execCommand("insertText", false, replIn.value);
    else document.execCommand("delete");
  }
  changed();
  markMatches([]);
  findInfo.textContent = tt("of.replaced", { n: ms.length });
  toast(tt("of.replaced", { n: ms.length }));
}
function openFind(replace: boolean) {
  saveRange();
  findBar.hidden = false;
  findBar.classList.toggle("dx-repl", replace);
  const t = getSelection()?.toString() ?? "";
  if (t && !t.includes("\n") && t.length < 120) findIn.value = t;
  findIn.focus();
  findIn.select();
  markMatches(findMatches());
}
function closeFind() {
  findBar.hidden = true;
  markMatches([]);
  restoreRange();
}
function buildFind(): HTMLElement {
  findIn = h("input", { class: "inp dx-fin", placeholder: tt("of.findPh"), spellcheck: false }) as HTMLInputElement;
  replIn = h("input", { class: "inp dx-fin", placeholder: tt("of.replacePh"), spellcheck: false }) as HTMLInputElement;
  findCase = h("input", { type: "checkbox", onchange: () => findGo(1) }) as HTMLInputElement;
  findInfo = h("span", { class: "dx-finfo" });
  findIn.addEventListener("input", () => {
    const ms = findMatches();
    markMatches(ms);
    findInfo.textContent = findIn.value ? (ms.length ? tt("of.findCount", { i: "–", n: ms.length }) : tt("of.notFound")) : "";
  });
  const keys = (e: KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === "Enter") {
      e.preventDefault();
      if (e.target === replIn) replaceOne();
      else findGo(e.shiftKey ? -1 : 1);
    } else if (e.key === "Escape") closeFind();
  };
  findIn.addEventListener("keydown", keys);
  replIn.addEventListener("keydown", keys);
  const fb = (ic: IconName, title: string, run: () => void) => h("button", { class: "of-btn", title, "aria-label": title, onmousedown: (e: MouseEvent) => e.preventDefault(), onclick: run }, icon(ic, 15));
  const tb = (label: string, run: () => void) => h("button", { class: "of-btn of-wide dx-rbtn", onmousedown: (e: MouseEvent) => e.preventDefault(), onclick: run }, label);
  return h(
    "div",
    { class: "dx-find", hidden: true },
    icon("search", 15),
    findIn,
    fb("arrowUp", tt("of.prev") + " (Shift+Enter)", () => findGo(-1)),
    fb("arrowDown", tt("of.next") + " (Enter)", () => findGo(1)),
    findInfo,
    h("label", { class: "dx-check" }, findCase, tt("of.matchCase")),
    h("span", { class: "dx-rpart" }, h("span", { class: "dx-rsep" }), replIn, tb(tt("of.replace"), replaceOne), tb(tt("of.replaceAll"), replaceAll)),
    h("span", { class: "of-sp" }),
    fb("x", tt("of.close") + " (Esc)", closeFind),
  );
}

// ------------------------------------------------------------------ the program's window
const FONTS = ["Times New Roman", "Arial", "Calibri", "Cambria", "Verdana", "Tahoma", "Georgia", "Courier New", "Segoe UI"];
const SIZES = [8, 9, 10, 10.5, 11, 12, 13, 14, 16, 18, 20, 24, 28, 36, 48];
function btn(id: string, ic: IconName, title: string, run: () => void): HTMLButtonElement {
  const b = h("button", {
    class: "of-btn",
    title,
    "aria-label": title,
    onmousedown: (e: MouseEvent) => {
      e.preventDefault();
      saveRange();
    },
    onclick: run,
  }, icon(ic, 15)) as HTMLButtonElement;
  btns.set(id, b);
  return b;
}
function menuBtn(label: string | null, ic: IconName | null, title: string, items: () => MenuItem[]): HTMLButtonElement {
  return h("button", {
    class: `of-btn${label ? " of-wide" : ""}`,
    title,
    onmousedown: (e: MouseEvent) => {
      e.preventDefault();
      saveRange();
    },
    onclick: (e: MouseEvent) => {
      const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
      showMenu(r.left, r.bottom + 2, items());
    },
  }, ic ? icon(ic, 15) : null, label, icon("chevronDown", 11)) as HTMLButtonElement;
}
function colorMenu(cmd: "foreColor" | "hiliteColor"): MenuItem[] {
  const colors = cmd === "foreColor" ? ["#000000", "#c00000", "#ff0000", "#e36c09", "#00b050", "#0070c0", "#002060", "#7030a0", "#7f7f7f"] : ["#ffff00", "#00ff00", "#00ffff", "#ff00ff", "#ffc000", "#d9d9d9"];
  return [
    { swatches: colors.map((c) => ({ color: c, on: false, run: () => exec(cmd, c) })) },
    { label: cmd === "foreColor" ? tt("dx.autoColor") : tt("dx.noHighlight"), run: () => exec(cmd, cmd === "foreColor" ? "#000000" : "transparent") },
  ];
}

export function buildDocs(): HTMLElement {
  titleEl = h("span", { class: "of-title" });
  const selOpts = (el: HTMLSelectElement) => {
    el.addEventListener("mousedown", saveRange);
    el.addEventListener("focus", saveRange);
    return el;
  };
  styleSel = selOpts(h("select", { class: "of-sel of-style", title: tt("dx.style"), onchange: () => setParaStyle(styleSel.value) }, ...STYLES.map(([k, l]) => h("option", { value: k }, tt(l as any)))) as HTMLSelectElement);
  fontSel = selOpts(h("select", { class: "of-sel of-font", title: tt("of.font"), onchange: () => setFont(fontSel.value) }, ...FONTS.map((f) => h("option", { value: f }, f))) as HTMLSelectElement);
  sizeSel = selOpts(h("select", { class: "of-sel of-size", title: tt("of.size"), onchange: () => setFontSize(+sizeSel.value) }, ...SIZES.map((n) => h("option", { value: String(n) }, String(n)))) as HTMLSelectElement);
  const newItems = (): MenuItem[] => DOC_TEMPLATES.map((t) => ({ label: tt(t.key), run: () => void newDoc(t.key === "dx.tpl.blank" ? undefined : t.html()) }));
  const tableItems = (): MenuItem[] => [
    ...[[2, 2], [3, 3], [4, 3], [5, 4], [6, 5], [8, 6]].map(([c, r]) => ({ label: tt("dx.tableSize", { c, r }), run: () => insertTable(r, c) })),
    {
      label: tt("dx.tableOther"),
      run: () => {
        const v = prompt(tt("dx.tableAsk"), "3×4");
        const m = v && /(\d+)\s*[x×хX*]\s*(\d+)/.exec(v);
        if (m) insertTable(Math.min(100, +m[2]), Math.min(30, +m[1]));
      },
    },
  ];
  const paraItems = (): MenuItem[] => [
    ...[1, 1.15, 1.5, 2].map((v) => ({ label: tt("dx.spacing", { v: String(v).replace(".", ",") }), run: () => setLine(v) })),
    { sep: true },
    { label: tt("dx.indent10"), run: () => firstLine(mm(10)) },
    { label: tt("dx.indent125"), run: () => firstLine(mm(12.5)) },
    { label: tt("dx.noIndent"), run: () => firstLine(0) },
    { sep: true },
    { label: tt("dx.noSpace"), run: () => blocksStyle((b) => (b.style.paddingTop = b.style.paddingBottom = "")) },
    { label: tt("dx.space6"), run: () => blocksStyle((b) => (b.style.paddingBottom = "6pt")) },
  ];
  const keep = saveRange;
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
  const caseItems = (): MenuItem[] => [
    { label: tt("of.caseSentence"), run: () => changeCase("sentence") },
    { label: tt("of.caseLower"), run: () => changeCase("lower") },
    { label: tt("of.caseUpper"), run: () => changeCase("upper") },
    { label: tt("of.caseWords"), run: () => changeCase("words") },
  ];
  const orientItems = (): MenuItem[] => [
    { label: tt("dx.portrait"), checked: !doc.page.landscape, run: () => setOrientation(false) },
    { label: tt("dx.landscape"), checked: doc.page.landscape, run: () => setOrientation(true) },
  ];
  const quick = h("div", { class: "rb-quick" },
    btn("qsave", "save", tt("of.save") + " (Ctrl+S)", () => void saveFile()),
    btn("qundo", "undo", tt("of.undo") + " (Ctrl+Z)", () => exec("undo")),
    btn("qredo", "redo", tt("of.redo") + " (Ctrl+Y)", () => exec("redo")),
  );
  const rb = ribbon({
    fileLabel: tt("rb.file"),
    file: fileItems,
    right: [titleEl, quick],
    tabs: [
      {
        id: "home",
        label: tt("rb.home"),
        groups: [
          { label: tt("rb.gClip"), items: [
            big("undo", tt("of.undo"), tt("of.undo") + " (Ctrl+Z)", () => exec("undo"), keep),
            rows(
              [btn("cut", "razor", tt("of.cut") + " (Ctrl+X)", () => exec("cut")), btn("copy", "copy", tt("of.copy") + " (Ctrl+C)", () => exec("copy"))],
              [btn("redo", "redo", tt("of.redo") + " (Ctrl+Y)", () => exec("redo")), btn("paint", "paint", tt("of.painter") + ": " + tt("of.painterHint"), pickFormat)],
            ),
          ] },
          { label: tt("rb.gFont"), items: [rows(
            [fontSel, sizeSel, btn("grow", "arrowUp", tt("of.grow") + " (Ctrl+])", () => stepSize(1)), btn("shrink", "arrowDown", tt("of.shrink") + " (Ctrl+[)", () => stepSize(-1)), menuBtn(null, "caseSm", tt("of.case"), caseItems)],
            [
              btn("b", "bold", tt("of.bold") + " (Ctrl+B)", () => exec("bold")),
              btn("i", "italic", tt("of.italic") + " (Ctrl+I)", () => exec("italic")),
              btn("u", "underline", tt("of.underline") + " (Ctrl+U)", () => exec("underline")),
              btn("s", "strike", tt("of.strike"), () => exec("strikeThrough")),
              btn("sub", "sub", tt("of.sub") + " (Ctrl+=)", () => exec("subscript")),
              btn("sup", "sup", tt("of.sup") + " (Ctrl+Shift+=)", () => exec("superscript")),
              menuBtn(null, "baseline", tt("of.textColor"), () => colorMenu("foreColor")),
              menuBtn(null, "mixer", tt("dx.highlight"), () => colorMenu("hiliteColor")),
              btn("clear", "clearFmt", tt("of.clear") + " (Ctrl+Space)", () => exec("removeFormat")),
            ],
          )] },
          { label: tt("rb.gPara"), items: [rows(
            [
              btn("ul", "list", tt("dx.bullets"), () => exec("insertUnorderedList")),
              btn("ol", "queue", tt("dx.numbering"), () => exec("insertOrderedList")),
              btn("ind-", "indentLess", tt("dx.indentLess"), () => indent(-1)),
              btn("ind+", "indentMore", tt("dx.indentMore"), () => indent(1)),
              menuBtn(null, "sliders", tt("dx.paragraph"), paraItems),
            ],
            [
              btn("aleft", "alignLeft", tt("of.alignLeft") + " (Ctrl+L)", () => setAlign("left")),
              btn("acenter", "alignCenter", tt("of.alignCenter") + " (Ctrl+E)", () => setAlign("center")),
              btn("aright", "alignRight", tt("of.alignRight") + " (Ctrl+R)", () => setAlign("right")),
              btn("ajustify", "alignJustify", tt("dx.justify") + " (Ctrl+J)", () => setAlign("justify")),
              btn("para", "pilcrow", tt("dx.paraMore"), paraDialog),
            ],
          )] },
          { label: tt("rb.gStyles"), items: [rows([styleSel], [menuBtn(tt("dx.presets"), "saveTemplate", tt("dx.presetsHint"), presetItems)])] },
          { label: tt("rb.gEdit"), items: [
            big("search", tt("of.find"), tt("of.find") + " (Ctrl+F)", () => openFind(false), keep),
            rows(
              [h("button", { class: "of-btn of-wide", title: tt("of.replace") + " (Ctrl+H)", onmousedown: (e: MouseEvent) => (e.preventDefault(), saveRange()), onclick: () => openFind(true) }, icon("patch", 15), tt("of.replace"))],
              [h("button", { class: "of-btn of-wide", title: tt("of.selectAll") + " (Ctrl+A)", onmousedown: (e: MouseEvent) => e.preventDefault(), onclick: () => (pageEl.focus(), exec("selectAll")) }, icon("textSelect", 15), tt("of.selectAll"))],
            ),
          ] },
        ],
      },
      {
        id: "insert",
        label: tt("rb.insert"),
        groups: [
          { label: tt("rb.gPages"), items: [big("pageBreak", tt("dx.pageBreak"), tt("dx.pageBreak") + " (Ctrl+Enter)", () => exec("insertHTML", '<hr class="dx-pb" contenteditable="false"><p><br></p>'), keep)] },
          { label: tt("rb.gTables"), items: [bigMenu("table", tt("dx.table"), tt("dx.table"), tableItems, keep)] },
          { label: tt("rb.gIllus"), items: [big("imagePlus", tt("dx.image"), tt("dx.image"), () => void pickImage(), keep)] },
          { label: tt("rb.gLinks"), items: [big("link", tt("dx.link"), tt("dx.link") + " (Ctrl+K)", insertLink, keep)] },
          { label: tt("rb.gText"), items: [
            big("calendar", tt("dx.date"), tt("dx.date"), insertDate, keep),
            bigMenu("omega", tt("dx.symbol"), tt("dx.symbol"), symbolItems, keep),
          ] },
        ],
      },
      {
        id: "layout",
        label: tt("rb.layout"),
        groups: [
          { label: tt("rb.gPage"), items: [
            bigMenu("frame", tt("dx.marginsBtn"), tt("dx.marginsBtn"), marginItems, keep),
            bigMenu("rectH", tt("dx.orient"), tt("dx.orient"), orientItems, keep),
            bigMenu("scaling", tt("dx.sizeBtn"), tt("dx.sizeBtn"), sizeItems, keep),
            big("hash", tt("dx.pageNumbers"), tt("dx.pageNumbers"), () => { doc.pageNumbers = !doc.pageNumbers; applyPage(); changed(); }, keep),
            big("settings", tt("dx.pageSetup"), tt("dx.pageSetup"), pageDialog, keep),
          ] },
          { label: tt("rb.gPara"), items: [big("pilcrow", tt("dx.paragraph"), tt("dx.paraMore"), paraDialog, keep), rows([menuBtn(null, "sliders", tt("dx.paragraph"), paraItems)])] },
          { label: tt("rb.gPresets"), items: [
            bigMenu("saveTemplate", tt("dx.presets"), tt("dx.presetsHint"), presetItems, keep),
            rows([h("button", { class: "of-btn of-wide", title: tt("dx.prSaveCur"), onmousedown: (e: MouseEvent) => (e.preventDefault(), saveRange()), onclick: () => presetDialog() }, icon("save", 15), tt("dx.prSaveShort"))], [h("button", { class: "of-btn of-wide", title: tt("dx.prManage"), onmousedown: (e: MouseEvent) => (e.preventDefault(), saveRange()), onclick: presetsManager }, icon("sliders", 15), tt("dx.prManageShort"))]),
          ] },
        ],
      },
      {
        id: "view",
        label: tt("rb.view"),
        groups: [
          { label: tt("rb.gZoom"), items: [
            big("zoomIn", "100%", "100% (Ctrl+0)", () => zoomTo(1), keep),
            big("fitWidth", tt("dx.pageWidth"), tt("dx.pageWidth"), () => zoomFit(false), keep),
            big("fileText", tt("dx.onePage"), tt("dx.onePage"), () => zoomFit(true), keep),
            rows([btn("zin", "plus", tt("of.zoomIn") + " (Ctrl+wheel)", () => zoomTo(zoom + 0.1))], [btn("zout", "line", tt("of.zoomOut") + " (Ctrl+wheel)", () => zoomTo(zoom - 0.1))]),
          ] },
        ],
      },
    ],
  });
  const bar = rb.el;
  findBar = buildFind();
  pageEl = h("div", { class: "dx-page", contenteditable: "true", spellcheck: true, lang: "uk" });
  pageEl.addEventListener("keydown", onKey);
  pageEl.addEventListener("input", changed);
  pageEl.addEventListener("paste", onPaste);
  pageEl.addEventListener("keyup", () => {
    saveRange();
    refresh();
  });
  pageEl.addEventListener("mouseup", () => {
    saveRange();
    if (painter) applyPainter();
    refresh();
  });
  pageEl.addEventListener("contextmenu", (e) => {
    const td = (e.target as Element).closest?.("td, th") as HTMLTableCellElement | null;
    if (td && pageEl.contains(td)) {
      e.preventDefault();
      tableMenu(e, td);
    }
  });
  pageEl.addEventListener("drop", (e) => {
    const f = [...(e.dataTransfer?.files ?? [])].find((x) => x.type.startsWith("image/"));
    if (!f) return;
    e.preventDefault();
    const fr = new FileReader();
    fr.onload = () => insertImage(String(fr.result));
    fr.readAsDataURL(f);
  });
  document.addEventListener("selectionchange", () => {
    if (shown && inPage()) refresh();
  });
  pagerCss = h("style", {}) as HTMLStyleElement;
  sheetsEl = h("div", { class: "dx-sheets", "aria-hidden": "true" });
  docEl = h("div", { class: "dx-doc" }, sheetsEl, pageEl);
  scrollEl = h("div", { class: "dx-scroll" }, h("style", {}, `.dx-page ${PAGE_CSS.replace(/\n([^\n{]+)\{/g, (_, sel: string) => "\n" + sel.split(",").map((s) => `.dx-page ${s.trim()}`).join(", ") + " {")}`), pagerCss, docEl);
  scrollEl.addEventListener("wheel", (e) => {
    if (e.ctrlKey) {
      e.preventDefault();
      zoomTo(zoom + (e.deltaY < 0 ? 0.1 : -0.1));
    }
  }, { passive: false });
  statusInfo = h("div", { class: "dx-sinfo" });
  zoomRange = h("input", { type: "range", class: "of-zoom", min: "30", max: "300", step: "10", title: tt("rb.gZoom") }) as HTMLInputElement;
  zoomRange.addEventListener("input", () => zoomTo(+zoomRange.value / 100));
  zoomPct = h("button", { class: "of-zpct", title: "100%", onclick: () => zoomTo(1) });
  const zb = (ic: IconName, title: string, d: number) => h("button", { class: "of-btn of-zb", title, "aria-label": title, onclick: () => zoomTo(zoom + d) }, icon(ic, 13));
  statusEl = h("div", { class: "dx-status" }, statusInfo, h("div", { class: "of-zctl" }, zb("line", tt("of.zoomOut"), -0.1), zoomRange, zb("plus", tt("of.zoomIn"), 0.1), zoomPct));
  root = h("div", { class: "office docs", hidden: true, style: "--tint: #5c7cfa" }, bar, findBar, scrollEl, statusEl);
  document.execCommand("defaultParagraphSeparator", false, "p");
  const look = startLook();
  Object.assign(doc, { page: look.page, font: look.font, size: look.size, pageNumbers: look.pageNumbers });
  setHtml(blankHtml(look.preset));
  refreshTitle();
  new ResizeObserver(() => shown && layoutSoon()).observe(scrollEl);
  return root;
}

export function showDocs(v: boolean) {
  if (!root || shown === v) return;
  shown = v;
  root.hidden = !v;
  if (v) {
    applyPage();
    refresh();
    refreshTitle();
    setTimeout(() => (savedRange ? restoreRange() : placeCaret()), 0);
  }
}

/** files dropped on the program: the first document opens */
export async function docsDrop(paths: string[]) {
  const p = paths.find((x) => ["docx", "docm", "txt", "doc", "rtf", "odt"].includes(extOf(x)));
  if (!p || !(await confirmClose())) return;
  try {
    await load(await readPath(p));
  } catch (e) {
    toast(String(e), "error");
  }
}
void A4;
export const docsConfirmClose = () => confirmClose();

// ------------------------------------------------------------------ for a neural network (src/mcp)
const toPath = (path: string, ext: string) => (new RegExp(`\\.${ext}$`, "i").test(path) ? path : `${path}.${ext}`);
/** what the MCP tools do in Documents; the program is built and shown before any of it is called */
export const docsMcp = {
  info: () => ({
    file: fileName || null,
    path: filePath,
    unsaved: dirty,
    pages: sheetsEl?.childElementCount ?? 0,
    words: (pageEl?.innerText.match(/\S+/g) ?? []).length,
    font: doc.font,
    size: doc.size,
    paperMm: [r1(toMm(doc.page.w)), r1(toMm(doc.page.h))],
    marginsMm: { top: r1(toMm(doc.page.top)), right: r1(toMm(doc.page.right)), bottom: r1(toMm(doc.page.bottom)), left: r1(toMm(doc.page.left)) },
    landscape: doc.page.landscape,
    pageNumbers: doc.pageNumbers,
    templates: DOC_TEMPLATES.map((t) => t.key.replace("dx.tpl.", "")),
    presets: loadPresets().map((p) => p.name),
  }),
  text: (html: boolean) => (html ? pageEl.innerHTML : pageEl.innerText),
  /** puts text or HTML in: in place of everything, at the end, or where the caret is */
  put(content: string, isHtml: boolean, where: "replace" | "append" | "caret") {
    const html = isHtml ? content : textToHtml(content);
    if (where === "replace") setHtml(html);
    else if (where === "append") {
      // the empty paragraph a new document starts with gives way
      const last = pageEl.lastElementChild;
      if (pageEl.childElementCount === 1 && last && !(last.textContent ?? "").trim() && !last.querySelector("img, table")) last.remove();
      pageEl.insertAdjacentHTML("beforeend", html);
      setHtml(pageEl.innerHTML);
    } else {
      pageEl.focus();
      restoreRange();
      document.execCommand("insertHTML", false, html);
    }
    changed();
  },
  /** every match in the text, in place; gives how many */
  replace(find: string, by: string, caseSensitive: boolean): number {
    if (!find) return 0;
    const re = new RegExp(find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), caseSensitive ? "g" : "gi");
    let n = 0;
    const w = document.createTreeWalker(pageEl, NodeFilter.SHOW_TEXT);
    for (let t = w.nextNode(); t; t = w.nextNode()) {
      const v = t.textContent ?? "";
      const m = v.match(re);
      if (m) {
        n += m.length;
        t.textContent = v.replace(re, () => by);
      }
    }
    if (n) changed();
    return n;
  },
  newDoc: (template?: string) => {
    const t = template ? DOC_TEMPLATES.find((x) => x.key === `dx.tpl.${template}`) : undefined;
    if (template && !t) throw new Error(`no template "${template}"`);
    return newDoc(t && t.key !== "dx.tpl.blank" ? t.html() : undefined);
  },
  async open(path: string): Promise<boolean> {
    if (!(await confirmClose())) return false;
    await load(await readPath(path));
    return true;
  },
  /** to its own file, or to the path given (which it then is) */
  async save(path?: string): Promise<boolean> {
    if (path) {
      filePath = toPath(path, "docx");
      fileName = filePath.split(/[\\/]/).pop()!;
    }
    return filePath ? saveFile() : false;
  },
  pdf: async (path: string) => (await savePdf(printout(), "", doc.page.w, doc.page.h, toPath(path, "pdf"))) !== null,
  presets: () => loadPresets().map((p) => ({ ...p, summary: presetHint(p) })),
  applyPreset(name: string) {
    const p = loadPresets().find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (!p) throw new Error(`no preset "${name}"`);
    applyPreset(p);
  },
  savePreset(name: string, forNew: boolean) {
    const p = cleanPreset({ ...presetFromDoc(name), def: forNew || undefined });
    if (!p) throw new Error("a preset needs a name");
    const list = loadPresets().filter((x) => x.name.toLowerCase() !== p.name.toLowerCase());
    if (p.def) list.forEach((x) => delete x.def);
    storePresets([...list, p]);
    return p;
  },
};
