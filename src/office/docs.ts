// «Документи»: a word processor for official papers. Opens .docx as Word shows it (fonts, indents, tabs, lists,
// tables, pictures), saves .docx that Word opens the same way, has the ДСТУ 4163:2020 forms and one button that
// lays out any document by the standard. The page is an editable A4 sheet; what the browser's editing does is kept
// to plain HTML that docx.ts turns into WordprocessingML.
import { closeMenu, dialog, h, icon, showMenu, toast, type IconName, type MenuItem } from "../ui";
import { A4, LINE, mm, readDocx, textToHtml, toMm, toPt, writeDocx, type HNode, type PageSetup } from "./docx";
import { isCfb } from "./cfb";
import { readDoc } from "./doc";
import { askSave, baseName, extOf, pickFile, printHtml, readPath, saveBytes, savePdf, type Opened } from "./files";
import { tt } from "./l10n";
import { DOC_TEMPLATES, DSTU_PAGE, GOST_PAGE } from "./templates";

let root: HTMLElement | null = null;
let shown = false;
let pageEl: HTMLElement, scrollEl: HTMLElement, statusEl: HTMLElement, titleEl: HTMLElement;
let fontSel: HTMLSelectElement, sizeSel: HTMLSelectElement, styleSel: HTMLSelectElement;
const btns = new Map<string, HTMLButtonElement>();
const doc = {
  page: { ...DSTU_PAGE } as PageSetup,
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
    zoom: String(zoom),
  });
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
  // the sheet grows a page at a time
  const contentH = (doc.page.h - doc.page.top - doc.page.bottom) * (4 / 3);
  pageEl.style.minHeight = "";
  const inner = pageEl.scrollHeight - (doc.page.top + doc.page.bottom) * (4 / 3);
  const pages = Math.max(1, Math.ceil(inner / contentH - 0.02));
  pageEl.style.minHeight = `${pages * doc.page.h * (4 / 3)}px`;
  pageCount = pages;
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

// ------------------------------------------------------------------ standards
/** the whole document laid out by ДСТУ 4163:2020 or ГОСТ Р 7.0.97-2016: page, font, paragraphs, page numbers */
function applyStandard(kind: "dstu" | "gost") {
  doc.page = { ...(kind === "dstu" ? DSTU_PAGE : GOST_PAGE), landscape: false };
  doc.font = "Times New Roman";
  doc.size = 14;
  doc.pageNumbers = true;
  const indentPt = mm(kind === "dstu" ? 10 : 12.5);
  pageEl.querySelectorAll<HTMLElement>("[style]").forEach((e) => {
    if (e.classList.contains("dx-tab")) return;
    e.style.fontFamily = "";
    const fs = toPt(e.style.fontSize);
    // larger headings keep their size; text from 9 to 14 pt becomes the standard's 14
    if (fs !== undefined && fs <= 14.5 && fs >= 9) e.style.fontSize = "";
  });
  pageEl.querySelectorAll<HTMLElement>("p, li").forEach((p) => {
    if (p.closest("td, th")) return;
    p.style.lineHeight = String(LINE);
    if ((toPt(p.style.paddingBottom) ?? 0) <= 10) p.style.paddingBottom = "";
    if ((toPt(p.style.paddingTop) ?? 0) <= 10) p.style.paddingTop = "";
    const text = p.textContent ?? "";
    const al = p.style.textAlign;
    // running text (a long line that is not centred or moved right) gets the paragraph indent and both edges even
    if (p.tagName === "P" && text.length > 70 && al !== "center" && al !== "right" && !p.style.marginLeft && !p.dataset.tabs) {
      p.style.textAlign = "justify";
      p.style.textIndent = pt(indentPt);
    }
  });
  applyPage();
  changed();
  toast(tt(kind === "dstu" ? "dx.dstuDone" : "dx.gostDone"));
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
      Equal: () => zoomTo(zoom + 0.1),
      Minus: () => zoomTo(zoom - 0.1),
    };
    if (map[e.code]) {
      e.preventDefault();
      saveRange();
      map[e.code]();
    }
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
  zoom = Math.max(0.5, Math.min(2.5, Math.round(z * 10) / 10));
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
    const blk = blockOf(el);
    const al = blk ? getComputedStyle(blk).textAlign : "left";
    for (const a of ["left", "center", "right", "justify"]) btns.get("a" + a)?.classList.toggle("on", al === a || (a === "left" && al === "start"));
    btns.get("ol")?.classList.toggle("on", !!el.closest("ol"));
    btns.get("ul")?.classList.toggle("on", !!el.closest("ul"));
    styleSel.value = blk?.dataset.style && STYLES.some(([k]) => k === blk.dataset.style) ? blk.dataset.style : "Normal";
  }
  const text = pageEl.innerText;
  const words = (text.match(/[\p{L}\p{N}]+/gu) ?? []).length;
  statusEl.replaceChildren(
    h("span", {}, tt("dx.pages", { n: pageCount })),
    h("span", {}, tt("dx.words", { n: words })),
    h("span", {}, `${Math.round(toMm(doc.page.w))}×${Math.round(toMm(doc.page.h))} ${tt("dx.mm")} · ${tt("dx.margins")} ${[doc.page.left, doc.page.right, doc.page.top, doc.page.bottom].map((v) => Math.round(toMm(v))).join("/")}`),
    h("span", { class: "dx-zoom" }, `${Math.round(zoom * 100)}%`),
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
  Object.assign(doc, { page: { ...DSTU_PAGE }, font: "Times New Roman", size: 14, pkg: null, sect: null, pageNumbers: true });
  filePath = null;
  fileName = "";
  setHtml(html ?? "<p><br></p>");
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
      Object.assign(doc, { page: { ...DSTU_PAGE }, font: "Times New Roman", size: 14, pkg: null, sect: null, pageNumbers: false });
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
  const p = doc.page;
  const body = pageEl.innerHTML;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${(fileName || tt("dx.untitled")).replace(/</g, "&lt;")}</title><style>
@page { size: ${toMm(p.w).toFixed(1)}mm ${toMm(p.h).toFixed(1)}mm; margin: ${pt(p.top)} ${pt(p.right)} ${pt(p.bottom)} ${pt(p.left)};
  ${doc.pageNumbers ? `@top-center { content: counter(page); font: 12pt '${doc.font}', 'Times New Roman', serif; }` : ""} }
@page :first { @top-center { content: none; } }
body { margin: 0; font: ${pt(doc.size)} '${doc.font}', 'Times New Roman', serif; }
${PAGE_CSS}
</style></head><body>${body}</body></html>`;
}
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
  const newItems = (): MenuItem[] => DOC_TEMPLATES.map((t) => ({ label: tt(t.key), run: () => void newDoc(t.html()) }));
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
  const stdItems = (): MenuItem[] => [
    { label: tt("dx.dstu"), hint: "ДСТУ 4163:2020", run: () => applyStandard("dstu") },
    { label: tt("dx.gost"), hint: "ГОСТ Р 7.0.97-2016", run: () => applyStandard("gost") },
    { sep: true },
    { label: tt("dx.pageNumbers"), checked: doc.pageNumbers, run: () => { doc.pageNumbers = !doc.pageNumbers; changed(); } },
    { label: tt("dx.pageSetup") + "…", run: pageDialog },
  ];
  const bar = h(
    "div",
    { class: "of-bar" },
    h("div", { class: "of-grp" },
      menuBtn(tt("of.newShort"), "plus", tt("of.new"), newItems),
      btn("open", "open", tt("of.open") + " (Ctrl+O)", () => void openDialog()),
      btn("save", "save", tt("of.save") + " (Ctrl+S)", () => void saveFile()),
      btn("saveAs", "download", tt("of.saveAs") + " (Ctrl+Shift+S)", () => void saveAs()),
      btn("print", "printer", tt("dx.print") + " (Ctrl+P)", print),
      btn("pdf", "fileDown", tt("of.pdf"), pdf),
    ),
    h("div", { class: "of-grp" }, btn("undo", "undo", tt("of.undo") + " (Ctrl+Z)", () => exec("undo")), btn("redo", "redo", tt("of.redo") + " (Ctrl+Y)", () => exec("redo"))),
    h("div", { class: "of-grp" }, styleSel, fontSel, sizeSel),
    h("div", { class: "of-grp" },
      btn("b", "bold", tt("of.bold") + " (Ctrl+B)", () => exec("bold")),
      btn("i", "italic", tt("of.italic") + " (Ctrl+I)", () => exec("italic")),
      btn("u", "underline", tt("of.underline") + " (Ctrl+U)", () => exec("underline")),
      btn("s", "strike", tt("of.strike"), () => exec("strikeThrough")),
      menuBtn(null, "baseline", tt("of.textColor"), () => colorMenu("foreColor")),
      menuBtn(null, "mixer", tt("dx.highlight"), () => colorMenu("hiliteColor")),
    ),
    h("div", { class: "of-grp" },
      btn("aleft", "alignLeft", tt("of.alignLeft") + " (Ctrl+L)", () => setAlign("left")),
      btn("acenter", "alignCenter", tt("of.alignCenter") + " (Ctrl+E)", () => setAlign("center")),
      btn("aright", "alignRight", tt("of.alignRight") + " (Ctrl+R)", () => setAlign("right")),
      btn("ajustify", "alignJustify", tt("dx.justify") + " (Ctrl+J)", () => setAlign("justify")),
      menuBtn(null, "sliders", tt("dx.paragraph"), paraItems),
    ),
    h("div", { class: "of-grp" },
      btn("ul", "list", tt("dx.bullets"), () => exec("insertUnorderedList")),
      btn("ol", "queue", tt("dx.numbering"), () => exec("insertOrderedList")),
      btn("ind-", "indentLess", tt("dx.indentLess"), () => indent(-1)),
      btn("ind+", "indentMore", tt("dx.indentMore"), () => indent(1)),
    ),
    h("div", { class: "of-grp" },
      menuBtn(null, "table", tt("dx.table"), tableItems),
      btn("img", "imagePlus", tt("dx.image"), () => void pickImage()),
      btn("pb", "pageBreak", tt("dx.pageBreak") + " (Ctrl+Enter)", () => exec("insertHTML", '<hr class="dx-pb" contenteditable="false"><p><br></p>')),
    ),
    h("div", { class: "of-grp" }, menuBtn(tt("dx.standard"), "check", tt("dx.standardHint"), stdItems)),
    h("div", { class: "of-sp" }),
    titleEl,
  );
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
  scrollEl = h("div", { class: "dx-scroll" }, h("style", {}, `.dx-page ${PAGE_CSS.replace(/\n([^\n{]+)\{/g, (_, sel: string) => "\n" + sel.split(",").map((s) => `.dx-page ${s.trim()}`).join(", ") + " {")}`), pageEl);
  scrollEl.addEventListener("wheel", (e) => {
    if (e.ctrlKey) {
      e.preventDefault();
      zoomTo(zoom + (e.deltaY < 0 ? 0.1 : -0.1));
    }
  }, { passive: false });
  statusEl = h("div", { class: "dx-status" });
  root = h("div", { class: "office docs", hidden: true }, bar, scrollEl, statusEl);
  document.execCommand("defaultParagraphSeparator", false, "p");
  setHtml("<p><br></p>");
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
