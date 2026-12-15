// «Таблиці»: a spreadsheet in the manner of Excel, drawn on a canvas. Opens and saves .xlsx and .csv, works out
// formulas as typed in a Ukrainian Excel (";" and СУМ/СУММ), writes amounts in words, prints.
import { getLang } from "../i18n";
import { closeMenu, dialog, h, icon, showMenu, toast, type IconName, type MenuItem } from "../ui";
import { Book, cloneSheet, key, keyC, keyR, newSheet, type Border, type BorderStyle, type Cell, type CellStyle, type CfLook, type CfRule, type Chart, type ChartKind, type Merge, type Rect } from "./book";
import { cfPrepare, chartData, chartSvg, filterBlock, filterExtent, filterHidden, type CfOut } from "./sheetx";
import { askSave, baseName, extOf, pickFile, printHtml, readPath, saveBytes, savePdf, type Opened } from "./files";
import { cellName, colName, E, FErr, formulaRefs, localFormula, normalizeFormula, parseCell, shiftFormula, toNumber, FUNCTION_NAMES, type Val } from "./formula";
import { tt } from "./l10n";
import { big, bigMenu, ribbon, rows } from "./ribbon";
import { formatValue, isDateFormat, LOC_EN, LOC_RU, fromSerial, toSerial } from "./numfmt";
import { SHEET_TEMPLATES } from "./templates";
import { readCsv, readXlsx, writeCsv, writeXlsx } from "./xlsx";
import { readXls } from "./xls";
import { isCfb } from "./cfb";

// ------------------------------------------------------------------ state
let root: HTMLElement | null = null;
let shown = false;
let book = new Book();
let filePath: string | null = null;
let fileName = "";
let view: HTMLElement, cv: HTMLCanvasElement, g: CanvasRenderingContext2D, scroller: HTMLElement, spacer: HTMLElement;
let kb: HTMLTextAreaElement, editor: HTMLTextAreaElement, nameBox: HTMLInputElement, fxIn: HTMLInputElement;
let tabsEl: HTMLElement, statusEl: HTMLElement, titleEl: HTMLElement, fontSel: HTMLSelectElement, sizeSel: HTMLSelectElement, fmtSel: HTMLSelectElement;
const toolBtns = new Map<string, HTMLButtonElement>();

/** the selection: anchor (ar, ac) is the active cell, (er, ec) the other corner */
const sel = { ar: 0, ac: 0, er: 0, ec: 0 };
let z = 1;
const HEAD_H = 22;
let headW = 44;
let colPos: number[] = [0], rowPos: number[] = [0];
let nCols = 0, nRows = 0;
let editing: { r: number; c: number; orig: string; viaBar: boolean } | null = null;
/** while a formula is typed, the reference a click put in (to grow it by dragging) */
let pointRef: { start: number; end: number; r: number; c: number } | null = null;
let clip: { si: number; r0: number; c0: number; r1: number; c1: number; cells: (Cell | undefined)[][]; text: string; cut: boolean } | null = null;
let raf = 0;
/** what the conditional rules do to a cell of the active sheet, worked out afresh each frame */
let cfAt: (r: number, c: number) => CfOut | null = () => null;
let chartLayer: HTMLElement;
const chartEls = new Map<Chart, { el: HTMLElement; body: HTMLElement; key: string }>();
let selChart: Chart | null = null;

const sheet = () => book.sheets[book.active];
const loc = () => (getLang() === "en" ? LOC_EN : LOC_RU);
const semis = () => getLang() !== "en";
const range = () => ({ r0: Math.min(sel.ar, sel.er), c0: Math.min(sel.ac, sel.ec), r1: Math.max(sel.ar, sel.er), c1: Math.max(sel.ac, sel.ec) });

export function sheetsActive() {
  return shown;
}

// ------------------------------------------------------------------ layout
function relayout() {
  const s = sheet();
  const ext = book.extent(book.active);
  const vw = (view?.clientWidth || 1200) / z, vh = (view?.clientHeight || 800) / z;
  nCols = Math.max(nCols, ext.cols + 10, Math.ceil(vw / 50) + 5, s.freeze.c + 30);
  nRows = Math.max(nRows, ext.rows + 50, Math.ceil(vh / 18) + 10, s.freeze.r + 60);
  nCols = Math.min(nCols, 16384);
  colPos = new Array(nCols + 1);
  colPos[0] = 0;
  for (let c = 0; c < nCols; c++) colPos[c + 1] = colPos[c] + book.colWidth(book.active, c) * z;
  rowPos = new Array(nRows + 1);
  rowPos[0] = 0;
  for (let r = 0; r < nRows; r++) rowPos[r + 1] = rowPos[r] + book.rowHeight(book.active, r) * z;
  g && (g.font = `${11 * z}px ${uiFont}`);
  headW = Math.max(36, Math.ceil(String(nRows).length * 7.5 * z + 14));
  if (spacer) {
    spacer.style.width = `${headW + colPos[nCols] + 40}px`;
    spacer.style.height = `${HEAD_H + rowPos[nRows] + 40}px`;
  }
}
const uiFont = '"Segoe UI", "Inter Variable", system-ui, sans-serif';

function bsearch(pos: number[], v: number): number {
  let lo = 0, hi = pos.length - 2;
  while (lo < hi) {
    const m = (lo + hi + 1) >> 1;
    if (pos[m] <= v) lo = m;
    else hi = m - 1;
  }
  return Math.max(0, lo);
}
const fr = () => sheet().freeze.r, fc = () => sheet().freeze.c;
/** screen x of a column's left edge (frozen columns stay put) */
function sx(c: number): number {
  const f = fc();
  if (c < f) return headW + colPos[c];
  return headW + colPos[f] + colPos[c] - colPos[f] - scroller.scrollLeft;
}
function sy(r: number): number {
  const f = fr();
  if (r < f) return HEAD_H + rowPos[r];
  return HEAD_H + rowPos[f] + rowPos[r] - rowPos[f] - scroller.scrollTop;
}
function colAt(x: number): number {
  const f = fc();
  const fx = headW + colPos[f];
  if (x < fx) return bsearch(colPos, x - headW);
  return bsearch(colPos, x - headW + scroller.scrollLeft);
}
function rowAt(y: number): number {
  const f = fr();
  const fy = HEAD_H + rowPos[f];
  if (y < fy) return bsearch(rowPos, y - HEAD_H);
  return bsearch(rowPos, y - HEAD_H + scroller.scrollTop);
}
/** a cell's rectangle on screen, a merged block's whole area */
function cellRect(r: number, c: number) {
  const m = book.mergeAt(book.active, r, c);
  const r0 = m ? m.r0 : r, c0 = m ? m.c0 : c, r1 = m ? m.r1 : r, c1 = m ? m.c1 : c;
  const x = sx(c0), y = sy(r0);
  return { x, y, w: colPos[c1 + 1] - colPos[c0], h: rowPos[r1 + 1] - rowPos[r0], m };
}

// ------------------------------------------------------------------ drawing
function fontOf(st: CellStyle): string {
  const size = ((st.size ?? book.defaultSize) * 96) / 72;
  return `${st.i ? "italic " : ""}${st.b ? "bold " : ""}${size * z}px "${st.font ?? book.defaultFont}", Calibri, Carlito, Arial, sans-serif`;
}
function display(si: number, r: number, c: number): { text: string; v: Val; st: CellStyle; color?: string } {
  const cell = book.sheets[si].cells.get(key(r, c));
  const st = book.style(cell?.st);
  if (!cell) return { text: "", v: null, st };
  const v = book.value(si, r, c);
  if (v instanceof FErr) return { text: v.code, v, st };
  if (typeof v === "boolean") return { text: v ? (getLang() === "en" ? "TRUE" : "ИСТИНА") : getLang() === "en" ? "FALSE" : "ЛОЖЬ", v, st };
  const f = formatValue(v, st.fmt ?? "General", loc());
  return { text: f.text, v, st, color: f.color };
}

function schedule() {
  if (raf) return;
  raf = requestAnimationFrame(() => {
    raf = 0;
    render();
  });
}

function render() {
  if (!shown || !g) return;
  cfAt = cfPrepare(book, book.active);
  const dpr = devicePixelRatio || 1;
  const W = view.clientWidth, H = view.clientHeight;
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
    cv.width = Math.round(W * dpr);
    cv.height = Math.round(H * dpr);
    cv.style.width = `${W}px`;
    cv.style.height = `${H}px`;
  }
  // more rows and columns as the view nears their end
  if (scroller.scrollTop + H > HEAD_H + rowPos[nRows] - 200 && nRows < 1048576) {
    nRows += 200;
    relayout();
  }
  if (scroller.scrollLeft + W > headW + colPos[nCols] - 200 && nCols < 16384) {
    nCols += 20;
    relayout();
  }
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = "#ffffff";
  g.fillRect(0, 0, W, H);
  const f = { r: fr(), c: fc() };
  const fx = headW + colPos[f.c], fy = HEAD_H + rowPos[f.r];
  const mainR0 = Math.max(f.r, rowAt(Math.max(fy, HEAD_H))), mainR1 = Math.min(nRows - 1, rowAt(H) + 1);
  const mainC0 = Math.max(f.c, colAt(Math.max(fx, headW))), mainC1 = Math.min(nCols - 1, colAt(W) + 1);
  const regions: [number, number, number, number, number, number, number, number][] = [
    [mainR0, mainR1, mainC0, mainC1, fx, fy, W, H],
  ];
  if (f.r) regions.push([0, f.r - 1, mainC0, mainC1, fx, HEAD_H, W, fy]);
  if (f.c) regions.push([mainR0, mainR1, 0, f.c - 1, headW, fy, fx, H]);
  if (f.r && f.c) regions.push([0, f.r - 1, 0, f.c - 1, headW, HEAD_H, fx, fy]);
  for (const [r0, r1, c0, c1, x0, y0, x1, y1] of regions) {
    g.save();
    g.beginPath();
    g.rect(x0, y0, x1 - x0, y1 - y0);
    g.clip();
    drawCells(r0, r1, c0, c1);
    drawSelection();
    g.restore();
  }
  drawHeaders(mainR0, mainR1, mainC0, mainC1);
  if (f.r || f.c) {
    g.strokeStyle = "#9aa0a6";
    g.lineWidth = 1;
    g.beginPath();
    if (f.r) {
      g.moveTo(0, fy + 0.5);
      g.lineTo(W, fy + 0.5);
    }
    if (f.c) {
      g.moveTo(fx + 0.5, 0);
      g.lineTo(fx + 0.5, H);
    }
    g.stroke();
  }
  placeEditor();
  drawCharts();
}

function drawCells(r0: number, r1: number, c0: number, c1: number) {
  const si = book.active;
  const s = sheet();
  // grid lines
  g.strokeStyle = gridOn ? "#e1e3e6" : "transparent";
  g.lineWidth = 1;
  g.beginPath();
  for (let c = c0; c <= c1 + 1; c++) {
    const x = Math.round(sx(c)) + 0.5;
    g.moveTo(x, sy(r0));
    g.lineTo(x, sy(r1 + 1));
  }
  for (let r = r0; r <= r1 + 1; r++) {
    const y = Math.round(sy(r)) + 0.5;
    g.moveTo(sx(c0), y);
    g.lineTo(sx(c1 + 1), y);
  }
  g.stroke();
  const merges = s.merges.filter((m) => m.r1 >= r0 && m.r0 <= r1 && m.c1 >= c0 && m.c0 <= c1);
  const inMerge = (r: number, c: number) => merges.find((m) => r >= m.r0 && r <= m.r1 && c >= m.c0 && c <= m.c1);
  // fills
  for (let r = r0; r <= r1; r++)
    for (let c = c0; c <= c1; c++) {
      if (inMerge(r, c)) continue;
      const cell = s.cells.get(key(r, c));
      if (!cell) continue;
      const cf = cfAt(r, c);
      const fill = cf?.look?.fill ?? cf?.scale ?? book.style(cell.st).fill;
      if (fill) {
        g.fillStyle = fill;
        g.fillRect(sx(c), sy(r), colPos[c + 1] - colPos[c] + 1, rowPos[r + 1] - rowPos[r] + 1);
      }
      if (cf?.bar) dataBar(cf.bar, sx(c), sy(r), colPos[c + 1] - colPos[c], rowPos[r + 1] - rowPos[r]);
    }
  for (const m of merges) {
    const cell = s.cells.get(key(m.r0, m.c0));
    const cf = cell ? cfAt(m.r0, m.c0) : null;
    g.fillStyle = cf?.look?.fill ?? cf?.scale ?? ((cell && book.style(cell.st).fill) || "#ffffff");
    g.fillRect(sx(m.c0) + 1, sy(m.r0) + 1, colPos[m.c1 + 1] - colPos[m.c0] - 1, rowPos[m.r1 + 1] - rowPos[m.r0] - 1);
    if (cf?.bar) dataBar(cf.bar, sx(m.c0), sy(m.r0), colPos[m.c1 + 1] - colPos[m.c0], rowPos[m.r1 + 1] - rowPos[m.r0]);
  }
  // text: a few columns more on the left, whose text may run into view
  const busy = (r: number, c: number) => {
    const cell = s.cells.get(key(r, c));
    return (cell && (cell.v !== null || cell.f !== undefined)) || !!inMerge(r, c) || (editing && editing.r === r && editing.c === c);
  };
  for (let r = r0; r <= r1; r++) {
    const rh = rowPos[r + 1] - rowPos[r];
    if (rh <= 0) continue;
    for (let c = Math.max(0, c0 - 6); c <= c1; c++) {
      if (inMerge(r, c)) continue;
      if (!s.cells.has(key(r, c))) continue;
      drawText(si, r, c, sx(c), sy(r), colPos[c + 1] - colPos[c], rh, (cc) => cc <= c1 + 6 && !busy(r, cc));
    }
  }
  for (const m of merges) drawText(si, m.r0, m.c0, sx(m.c0), sy(m.r0), colPos[m.c1 + 1] - colPos[m.c0], rowPos[m.r1 + 1] - rowPos[m.r0], () => false);
  // borders
  for (let r = r0; r <= r1; r++)
    for (let c = c0; c <= c1; c++) {
      const cell = s.cells.get(key(r, c));
      if (!cell?.st) continue;
      const st = book.style(cell.st);
      if (!st.bl && !st.br && !st.bt && !st.bb) continue;
      const m = inMerge(r, c);
      const x = sx(m ? m.c0 : c), y = sy(m ? m.r0 : r);
      const w = m ? colPos[m.c1 + 1] - colPos[m.c0] : colPos[c + 1] - colPos[c];
      const hh = m ? rowPos[m.r1 + 1] - rowPos[m.r0] : rowPos[r + 1] - rowPos[r];
      edge(st.bt, x, y, x + w, y);
      edge(st.bb, x, y + hh, x + w, y + hh);
      edge(st.bl, x, y, x, y + hh);
      edge(st.br, x + w, y, x + w, y + hh);
    }
  // the autofilter's buttons on its heading row
  const f = s.filter;
  if (f && f.r0 >= r0 && f.r0 <= r1)
    for (let c = Math.max(c0, f.c0); c <= Math.min(c1, f.c1); c++) {
      if (!book.colWidth(si, c)) continue;
      const b = filterBtnRect(f.r0, c);
      const on = f.show.has(c);
      g.fillStyle = on ? "#dbe7f7" : "#ffffff";
      g.fillRect(b.x, b.y, b.s, b.s);
      g.strokeStyle = on ? "#2f6fd0" : "#a6a6a6";
      g.lineWidth = 1;
      g.strokeRect(b.x + 0.5, b.y + 0.5, b.s - 1, b.s - 1);
      g.fillStyle = on ? "#2f6fd0" : "#595959";
      const m = b.x + b.s / 2, t = b.y + b.s * 0.4, k = b.s * 0.22;
      g.beginPath();
      if (on) {
        // a funnel: the column is filtered
        g.moveTo(m - k * 1.3, t - k * 0.4);
        g.lineTo(m + k * 1.3, t - k * 0.4);
        g.lineTo(m + k * 0.3, t + k * 0.8);
        g.lineTo(m + k * 0.3, t + k * 2);
        g.lineTo(m - k * 0.3, t + k * 1.6);
        g.lineTo(m - k * 0.3, t + k * 0.8);
      } else {
        g.moveTo(m - k, t);
        g.lineTo(m + k, t);
        g.lineTo(m, t + k);
      }
      g.closePath();
      g.fill();
    }
}
function filterBtnRect(r: number, c: number) {
  const s = Math.round(16 * z);
  return { x: sx(c + 1) - s - 2, y: sy(r + 1) - s - 2, s };
}
function dataBar(bar: { frac: number; color: string }, x: number, y: number, w: number, hh: number) {
  const bw = Math.max(0, (w - 4) * bar.frac);
  if (bw < 1) return;
  const gr = g.createLinearGradient(x + 2, 0, x + 2 + bw, 0);
  gr.addColorStop(0, bar.color);
  gr.addColorStop(1, bar.color + "33");
  g.fillStyle = gr;
  g.fillRect(x + 2, y + 2, bw, hh - 4);
  g.strokeStyle = bar.color;
  g.lineWidth = 1;
  g.strokeRect(x + 2.5, y + 2.5, bw - 1, hh - 5);
}
function edge(b: Border | undefined, x0: number, y0: number, x1: number, y1: number) {
  if (!b) return;
  g.strokeStyle = b.color ?? "#000000";
  const wd = b.style === "medium" ? 2 : b.style === "thick" ? 3 : 1;
  g.lineWidth = wd;
  g.setLineDash(b.style === "dashed" ? [4, 2] : b.style === "dotted" || b.style === "hair" ? [1, 2] : []);
  const off = wd % 2 ? 0.5 : 0;
  const ax = Math.round(x0) + (x0 === x1 ? off : 0), ay = Math.round(y0) + (y0 === y1 ? off : 0);
  const bx = Math.round(x1) + (x0 === x1 ? off : 0), by = Math.round(y1) + (y0 === y1 ? off : 0);
  g.beginPath();
  if (b.style === "double") {
    const hz = y0 === y1;
    g.moveTo(ax - (hz ? 0 : 1), ay - (hz ? 1 : 0));
    g.lineTo(bx - (hz ? 0 : 1), by - (hz ? 1 : 0));
    g.moveTo(ax + (hz ? 0 : 1), ay + (hz ? 1 : 0));
    g.lineTo(bx + (hz ? 0 : 1), by + (hz ? 1 : 0));
  } else {
    g.moveTo(ax, ay);
    g.lineTo(bx, by);
  }
  g.stroke();
  g.setLineDash([]);
}

function drawText(si: number, r: number, c: number, x: number, y: number, w: number, hh: number, free: (c: number) => boolean) {
  if (editing && editing.r === r && editing.c === c) return;
  const d = display(si, r, c);
  if (!d.text) return;
  const look = si === book.active ? cfAt(r, c)?.look : undefined;
  const st = look?.b ? { ...d.st, b: true } : d.st;
  g.font = fontOf(st);
  g.fillStyle = look?.color ?? d.color ?? st.color ?? "#000000";
  const isNum = typeof d.v === "number";
  const align = st.h ?? (isNum ? "right" : typeof d.v === "boolean" || d.v instanceof FErr ? "center" : "left");
  const pad = 3 * z + (st.indent ?? 0) * 9 * z;
  const fsize = ((st.size ?? book.defaultSize) * 96) / 72 * z;
  if (st.wrap) {
    const lines = wrapLines(d.text, w - 2 * pad);
    const lh = fsize * 1.2;
    const total = lines.length * lh;
    let ty = st.v === "top" ? y + 2 : st.v === "middle" ? y + (hh - total) / 2 : y + hh - total - 2;
    g.save();
    g.beginPath();
    g.rect(x + 1, y + 1, w - 1, hh - 1);
    g.clip();
    g.textBaseline = "top";
    for (const ln of lines) {
      const tw = g.measureText(ln).width;
      const tx = align === "right" ? x + w - pad - tw : align === "center" ? x + (w - tw) / 2 : x + pad;
      g.fillText(ln, tx, ty + (lh - fsize) / 2);
      if (st.u) g.fillRect(tx, ty + lh - 2, tw, 1);
      ty += lh;
    }
    g.restore();
    return;
  }
  let text = d.text;
  let tw = g.measureText(text).width;
  let right = x + w;
  if (isNum && tw > w - 2 * pad) {
    // a number that does not fit shows ####, as in Excel
    const hw = g.measureText("#").width;
    text = "#".repeat(Math.max(1, Math.floor((w - 2 * pad) / hw)));
    tw = g.measureText(text).width;
  } else if (align === "left" && tw > w - 2 * pad) {
    let cc = c + 1;
    while (right - x < tw + 2 * pad && cc < nCols && free(cc)) {
      right += colPos[cc + 1] - colPos[cc];
      cc++;
    }
  }
  const tx = align === "right" ? x + w - pad - tw : align === "center" ? x + (w - tw) / 2 : x + pad;
  const ty = st.v === "top" ? y + 2 + fsize * 0.8 : st.v === "middle" ? y + hh / 2 + fsize * 0.33 : y + hh - 3 * z - fsize * 0.15;
  g.save();
  g.beginPath();
  g.rect(align === "left" ? x + 1 : x + 1, y + 1, (align === "left" ? right : x + w) - x - 1, hh - 1);
  g.clip();
  g.textBaseline = "alphabetic";
  g.fillText(text, tx, ty);
  if (st.u) g.fillRect(tx, ty + 2, tw, Math.max(1, z));
  if (st.s) g.fillRect(tx, ty - fsize * 0.3, tw, Math.max(1, z));
  g.restore();
}
function wrapLines(text: string, w: number): string[] {
  const out: string[] = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (const word of para.split(/(\s+)/)) {
      const t = line + word;
      if (line && g.measureText(t).width > w) {
        out.push(line.trimEnd());
        line = word.trimStart();
      } else line = t;
    }
    out.push(line);
  }
  return out;
}

function drawSelection() {
  const { r0, c0, r1, c1 } = range();
  const a = cellRect(sel.ar, sel.ac);
  const x0 = sx(c0), y0 = sy(r0), x1 = sx(c1) + colPos[c1 + 1] - colPos[c1], y1 = sy(r1) + rowPos[r1 + 1] - rowPos[r1];
  const ex = book.mergeAt(book.active, r1, c1);
  const X1 = ex ? sx(ex.c0) + colPos[ex.c1 + 1] - colPos[ex.c0] : x1, Y1 = ex ? sy(ex.r0) + rowPos[ex.r1 + 1] - rowPos[ex.r0] : y1;
  if (r0 !== r1 || c0 !== c1) {
    g.fillStyle = "rgba(33, 115, 70, 0.12)";
    g.fillRect(x0, y0, X1 - x0, Y1 - y0);
    g.fillStyle = "#ffffff";
    g.fillRect(a.x + 1, a.y + 1, a.w - 1, a.h - 1);
    const d = display(book.active, a.m ? a.m.r0 : sel.ar, a.m ? a.m.c0 : sel.ac);
    if (d.text) drawText(book.active, a.m ? a.m.r0 : sel.ar, a.m ? a.m.c0 : sel.ac, a.x, a.y, a.w, a.h, () => false);
  }
  g.strokeStyle = "#1f8a5b";
  g.lineWidth = 2;
  g.strokeRect(Math.round(x0) + 0.5, Math.round(y0) + 0.5, Math.round(X1 - x0), Math.round(Y1 - y0));
  if (!editing) {
    g.fillStyle = "#1f8a5b";
    g.fillRect(Math.round(X1) - 3, Math.round(Y1) - 3, 6, 6);
    g.fillStyle = "#ffffff";
    g.fillRect(Math.round(X1) - 4, Math.round(Y1) - 4, 1, 8);
  }
  // the references of the formula being typed
  if (editing) {
    const txt = editor.value;
    if (txt.startsWith("=")) {
      const cols = ["#4472c4", "#c0504d", "#9bbb59", "#8064a2", "#f79646", "#4bacc6"];
      formulaRefs(normalizeSafe(txt.slice(1))).forEach((rf, i) => {
        if (rf.sheet && rf.sheet !== sheet().name) return;
        if (rf.r0 < 0 || rf.c0 < 0) return;
        g.strokeStyle = cols[i % cols.length];
        g.lineWidth = 1.5;
        g.setLineDash([4, 2]);
        g.strokeRect(sx(rf.c0) + 1, sy(rf.r0) + 1, colPos[rf.c1 + 1] - colPos[rf.c0] - 2, rowPos[rf.r1 + 1] - rowPos[rf.r0] - 2);
        g.setLineDash([]);
      });
    }
  }
  if (clip && clip.si === book.active) {
    g.strokeStyle = "#1f8a5b";
    g.lineWidth = 1;
    g.setLineDash([5, 3]);
    g.strokeRect(sx(clip.c0) + 1.5, sy(clip.r0) + 1.5, colPos[clip.c1 + 1] - colPos[clip.c0] - 3, rowPos[clip.r1 + 1] - rowPos[clip.r0] - 3);
    g.setLineDash([]);
  }
}
const normalizeSafe = (t: string) => {
  try {
    return normalizeFormula(t);
  } catch {
    return "";
  }
};

function drawHeaders(r0: number, r1: number, c0: number, c1: number) {
  const W = view.clientWidth, H = view.clientHeight;
  const { r0: s0, c0: t0, r1: s1, c1: t1 } = range();
  g.font = `${11 * Math.min(1.4, z)}px ${uiFont}`;
  g.textBaseline = "middle";
  g.textAlign = "center";
  // column letters
  g.fillStyle = "#f3f3f3";
  g.fillRect(0, 0, W, HEAD_H);
  const colsDraw = [...Array.from({ length: fc() }, (_, i) => i), ...Array.from({ length: Math.max(0, c1 - c0 + 1) }, (_, i) => c0 + i)];
  for (const c of colsDraw) {
    const x = sx(c), w = colPos[c + 1] - colPos[c];
    if (w <= 0 || x + w < headW) continue;
    const on = c >= t0 && c <= t1;
    if (on) {
      g.fillStyle = "#d6eee2";
      g.fillRect(x, 0, w, HEAD_H);
      g.fillStyle = "#1f8a5b";
      g.fillRect(x, HEAD_H - 2, w, 2);
    }
    g.fillStyle = on ? "#166b48" : "#444";
    g.fillText(colName(c), x + w / 2, HEAD_H / 2 + 1);
    g.fillStyle = "#d4d4d4";
    g.fillRect(Math.round(x + w), 0, 1, HEAD_H);
  }
  // row numbers
  g.fillStyle = "#f3f3f3";
  g.fillRect(0, HEAD_H, headW, H);
  const rowsDraw = [...Array.from({ length: fr() }, (_, i) => i), ...Array.from({ length: Math.max(0, r1 - r0 + 1) }, (_, i) => r0 + i)];
  for (const r of rowsDraw) {
    const y = sy(r), hh = rowPos[r + 1] - rowPos[r];
    if (hh <= 0 || y + hh < HEAD_H) continue;
    const on = r >= s0 && r <= s1;
    if (on) {
      g.fillStyle = "#d6eee2";
      g.fillRect(0, y, headW, hh);
      g.fillStyle = "#1f8a5b";
      g.fillRect(headW - 2, y, 2, hh);
    }
    g.fillStyle = on ? "#166b48" : "#444";
    g.fillText(String(r + 1), headW / 2, y + hh / 2 + 1);
    g.fillStyle = "#d4d4d4";
    g.fillRect(0, Math.round(y + hh), headW, 1);
  }
  g.fillStyle = "#f3f3f3";
  g.fillRect(0, 0, headW, HEAD_H);
  g.fillStyle = "#c8c8c8";
  g.fillRect(headW - 1, 0, 1, H);
  g.fillRect(0, HEAD_H - 1, W, 1);
  // the corner: a triangle, as in Excel
  g.fillStyle = "#b5b5b5";
  g.beginPath();
  g.moveTo(headW - 4, HEAD_H - 4);
  g.lineTo(headW - 4, 6);
  g.lineTo(headW - 4 - (HEAD_H - 10), HEAD_H - 4);
  g.fill();
  g.textAlign = "start";
}

// ------------------------------------------------------------------ selection and scrolling
function select(r: number, c: number, extend = false) {
  r = Math.max(0, Math.min(1048575, r));
  c = Math.max(0, Math.min(16383, c));
  if (extend) {
    sel.er = r;
    sel.ec = c;
  } else {
    const m = book.mergeAt(book.active, r, c);
    sel.ar = sel.er = m ? m.r0 : r;
    sel.ac = sel.ec = m ? m.c0 : c;
    if (m) {
      sel.er = m.r1;
      sel.ec = m.c1;
    }
  }
  if (r >= nRows - 5 || c >= nCols - 2) {
    nRows = Math.max(nRows, r + 50);
    nCols = Math.max(nCols, c + 10);
    relayout();
  }
  reveal(extend ? r : sel.ar, extend ? c : sel.ac);
  refreshBars();
  schedule();
}
function reveal(r: number, c: number) {
  const W = view.clientWidth, H = view.clientHeight;
  if (c >= fc()) {
    const left = colPos[c] - colPos[fc()], right = colPos[c + 1] - colPos[fc()];
    const avail = W - headW - colPos[fc()] - 16;
    if (left < scroller.scrollLeft) scroller.scrollLeft = left;
    else if (right > scroller.scrollLeft + avail) scroller.scrollLeft = right - avail;
  }
  if (r >= fr()) {
    const top = rowPos[r] - rowPos[fr()], bottom = rowPos[r + 1] - rowPos[fr()];
    const avail = H - HEAD_H - rowPos[fr()] - 16;
    if (top < scroller.scrollTop) scroller.scrollTop = top;
    else if (bottom > scroller.scrollTop + avail) scroller.scrollTop = bottom - avail;
  }
}

function filled(r: number, c: number) {
  const cell = sheet().cells.get(key(r, c));
  return !!cell && (cell.v !== null || cell.f !== undefined);
}
/** Ctrl+arrow: to the edge of the data, as Excel goes */
function jump(r: number, c: number, dr: number, dc: number): [number, number] {
  const ext = book.extent(book.active);
  const lim = (rr: number, cc: number) => rr < 0 || cc < 0 || rr > Math.max(ext.rows, r + 1) || cc > Math.max(ext.cols, c + 1);
  const next = (rr: number, cc: number): [number, number] => [rr + dr, cc + dc];
  let [nr, nc] = next(r, c);
  if (lim(nr, nc)) return [Math.max(0, Math.min(nr, 1048575)), Math.max(0, Math.min(nc, 16383))];
  if (filled(r, c) && filled(nr, nc)) {
    while (!lim(...next(nr, nc)) && filled(...next(nr, nc))) [nr, nc] = next(nr, nc);
    return [nr, nc];
  }
  while (!lim(nr, nc) && !filled(nr, nc)) [nr, nc] = next(nr, nc);
  if (lim(nr, nc)) return dr > 0 ? [Math.max(r, ext.rows - 1), c] : dc > 0 ? [r, Math.max(c, ext.cols - 1)] : [Math.max(0, nr - dr), Math.max(0, nc - dc)];
  return [nr, nc];
}

// ------------------------------------------------------------------ editing
function editText(r: number, c: number): string {
  const cell = sheet().cells.get(key(r, c));
  if (!cell) return "";
  if (cell.f !== undefined) return "=" + localFormula(cell.f, semis());
  const v = cell.v;
  if (v === null) return "";
  if (typeof v === "number") {
    const fmt = book.style(cell.st).fmt;
    if (fmt && isDateFormat(fmt)) {
      const d = fromSerial(v);
      const dd = `${String(d.getUTCDate()).padStart(2, "0")}.${String(d.getUTCMonth() + 1).padStart(2, "0")}.${d.getUTCFullYear()}`;
      const sec = Math.round((v - Math.floor(v)) * 86400);
      return sec ? `${dd} ${Math.floor(sec / 3600)}:${String(Math.floor((sec % 3600) / 60)).padStart(2, "0")}` : dd;
    }
    if (fmt?.includes("%")) return String(+(v * 100).toPrecision(15)).replace(".", loc().dec) + "%";
    return String(+v.toPrecision(15)).replace(".", loc().dec);
  }
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (v instanceof FErr) return v.code;
  return v;
}

function startEdit(text: string | null, viaBar = false) {
  const r = sel.ar, c = sel.ac;
  const orig = editText(r, c);
  editing = { r, c, orig, viaBar };
  pointRef = null;
  editor.value = text ?? orig;
  fxIn.value = editor.value;
  editor.hidden = viaBar;
  placeEditor();
  if (!viaBar) {
    editor.focus();
    editor.setSelectionRange(editor.value.length, editor.value.length);
  }
  schedule();
}
function placeEditor() {
  if (!editing || editor.hidden) return;
  const { x, y, w, h: hh } = cellRect(editing.r, editing.c);
  const st = book.style(sheet().cells.get(key(editing.r, editing.c))?.st);
  Object.assign(editor.style, {
    left: `${x + 1}px`,
    top: `${y + 1}px`,
    minWidth: `${Math.max(w - 1, 30)}px`,
    width: `${Math.max(w - 1, Math.min(600, measureEditor() + 20))}px`,
    height: `${Math.max(hh - 1, editor.scrollHeight)}px`,
    font: fontOf(st),
    textAlign: st.h ?? "left",
  });
}
function measureEditor() {
  g.font = fontOf(book.style(sheet().cells.get(key(editing!.r, editing!.c))?.st));
  return Math.max(...editor.value.split("\n").map((l) => g.measureText(l).width));
}

/** what a typed text becomes: a formula, a number (with a format it implies), a date, or text */
function parseInput(text: string, old: Cell | undefined): Cell | null {
  const st = old?.st;
  if (text === "") return st ? { v: null, st } : null;
  if (text.startsWith("=") && text.length > 1) {
    let f = text.slice(1);
    try {
      f = normalizeFormula(f);
    } catch {}
    return { v: null, f, st };
  }
  if (text.startsWith("'")) return { v: text.slice(1), st };
  const up = text.trim().toUpperCase();
  if (up === "TRUE" || up === "ИСТИНА" || up === "ІСТИНА") return { v: true, st };
  if (up === "FALSE" || up === "ЛОЖЬ" || up === "ХИБНІСТЬ") return { v: false, st };
  const t = text.trim();
  const date = /^(\d{1,2})[./](\d{1,2})(?:[./](\d{2,4}))?(?:\s+(\d{1,2}):(\d{2}))?$/.exec(t);
  if (date && +date[2] >= 1 && +date[2] <= 12 && +date[1] >= 1 && +date[1] <= 31 && (date[3] || !t.includes("."))) {
    let y = date[3] ? +date[3] : new Date().getFullYear();
    if (y < 100) y += y < 30 ? 2000 : 1900;
    let v = toSerial(y, +date[2], +date[1]);
    if (date[4]) v += (+date[4] * 60 + +date[5]) / 1440;
    const cur = book.style(st).fmt;
    return { v, st: cur && isDateFormat(cur) ? st : book.styleId({ ...book.style(st), fmt: date[4] ? "dd.mm.yyyy h:mm" : "dd.mm.yyyy" }) };
  }
  const time = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(t);
  if (time) {
    const v = (+time[1] * 3600 + +time[2] * 60 + +(time[3] ?? 0)) / 86400;
    const cur = book.style(st).fmt;
    return { v, st: cur && isDateFormat(cur) ? st : book.styleId({ ...book.style(st), fmt: time[3] ? "h:mm:ss" : "h:mm" }) };
  }
  // 1 234,50 · 1234.5 · 15% · -3 · 1 200 грн / ₴
  const money = /^(-?[\d\s ]+(?:[.,]\d+)?)\s*(грн\.?|₴|uah)$/i.exec(t);
  const plain = money ? money[1] : t;
  if (/^[-+]?[\d\s ]*[.,]?\d+([eE][-+]?\d+)?%?$/.test(plain) && /\d/.test(plain)) {
    // "1,234" in an English sheet is a thousand; in ours a decimal
    const cleaned = getLang() === "en" ? plain.replace(/,(?=\d{3}\b)/g, "") : plain;
    const n = toNumber(cleaned);
    if (n !== null) {
      const cur = book.style(st).fmt;
      if (plain.endsWith("%") && !cur?.includes("%")) return { v: n, st: book.styleId({ ...book.style(st), fmt: Number.isInteger(n * 100) ? "0%" : "0.00%" }) };
      if (money && !cur) return { v: n, st: book.styleId({ ...book.style(st), fmt: '#,##0.00\\ "грн."' }) };
      return { v: n, st };
    }
  }
  return { v: text, st };
}

function commitEdit(move: [number, number] | null) {
  if (!editing) return;
  const { r, c } = editing;
  const text = editor.hidden ? fxIn.value : editor.value;
  editing = null;
  pointRef = null;
  editor.hidden = true;
  const s = sheet();
  const old = s.cells.get(key(r, c));
  if (text !== editText(r, c)) {
    book.begin();
    let cell = parseInput(text, old);
    // a formula that writes an amount in words: its cell wraps, as the words are long
    if (cell?.f && /SUMWORDS/i.test(cell.f) && !book.style(cell.st).wrap) cell = { ...cell };
    book.setCell(book.active, r, c, cell);
    book.recalc();
    changed();
  }
  kb.focus();
  if (move) {
    const { r0, c0, r1, c1 } = range();
    if ((r1 > r0 || c1 > c0) && (move[0] || move[1])) {
      // Enter inside a selection walks through it
      let nr = sel.ar + move[0], nc = sel.ac + move[1];
      if (nr > r1) {
        nr = r0;
        nc = nc + 1 > c1 ? c0 : nc + 1;
      }
      if (nc > c1) {
        nc = c0;
        nr = nr + 1 > r1 ? r0 : nr + 1;
      }
      sel.ar = nr;
      sel.ac = nc;
      refreshBars();
      schedule();
    } else select(r + move[0], c + move[1]);
  } else schedule();
}
function cancelEdit() {
  if (!editing) return;
  editing = null;
  pointRef = null;
  editor.hidden = true;
  refreshBars();
  kb.focus();
  schedule();
}

/** while a formula is typed: a click puts in the cell's reference */
function pointing(): boolean {
  if (!editing) return false;
  const el = editor.hidden ? fxIn : editor;
  const v = el.value;
  if (!v.startsWith("=")) return false;
  const pos = el.selectionStart ?? v.length;
  if (pointRef && pos === pointRef.end) return true;
  const before = v.slice(0, pos).trimEnd();
  return /[=+\-*/^&(,;:<>]$/.test(before);
}
function insertRef(r: number, c: number, r2?: number, c2?: number) {
  const el = editor.hidden ? fxIn : editor;
  let v = el.value;
  let pos = el.selectionStart ?? v.length;
  if (pointRef) {
    v = v.slice(0, pointRef.start) + v.slice(pointRef.end);
    pos = pointRef.start;
  }
  let ref = cellName(r, c);
  if (r2 !== undefined && c2 !== undefined && (r2 !== r || c2 !== c)) ref = `${cellName(Math.min(r, r2), Math.min(c, c2))}:${cellName(Math.max(r, r2), Math.max(c, c2))}`;
  if (book.active !== editSheet) ref = `${/^[\wЀ-ӿ]+$/.test(sheet().name) ? sheet().name : `'${sheet().name}'`}!${ref}`;
  el.value = v.slice(0, pos) + ref + v.slice(pos);
  pointRef = { start: pos, end: pos + ref.length, r, c };
  el.setSelectionRange(pos + ref.length, pos + ref.length);
  if (el === editor) fxIn.value = editor.value;
  else editor.value = fxIn.value;
  el.focus();
  schedule();
}
let editSheet = 0;

// ------------------------------------------------------------------ changes
function changed() {
  relayout();
  refreshBars();
  refreshTitle();
  schedule();
}
function apply(fn: () => void) {
  book.begin();
  fn();
  book.recalc();
  changed();
}
function setStyle(change: (s: CellStyle) => CellStyle) {
  const { r0, c0, r1, c1 } = range();
  apply(() => book.styleRange(book.active, r0, c0, r1, c1, change));
}
function toggle(k: "b" | "i" | "u" | "s") {
  const cur = book.style(sheet().cells.get(key(sel.ar, sel.ac))?.st);
  const on = !cur[k];
  setStyle((s) => ({ ...s, [k]: on || undefined }));
}
function clearRange(what: "all" | "values" | "formats") {
  const { r0, c0, r1, c1 } = range();
  apply(() => {
    const s = sheet();
    for (let r = r0; r <= r1; r++)
      for (let c = c0; c <= c1; c++) {
        const k = key(r, c);
        const cell = s.cells.get(k);
        if (!cell) continue;
        if (what === "all") s.cells.delete(k);
        else if (what === "values") book.setCell(book.active, r, c, cell.st ? { v: null, st: cell.st } : null);
        else book.setCell(book.active, r, c, { v: cell.v, f: cell.f });
      }
  });
}
function setBorders(kind: "all" | "outer" | "none" | "bottom" | "top" | "thick" | "double") {
  const { r0, c0, r1, c1 } = range();
  const thin: Border = { style: "thin" };
  apply(() => {
    for (let r = r0; r <= r1; r++)
      for (let c = c0; c <= c1; c++) {
        const old = sheet().cells.get(key(r, c));
        const s = { ...book.style(old?.st) };
        if (kind === "none") {
          delete s.bl;
          delete s.br;
          delete s.bt;
          delete s.bb;
        } else if (kind === "all") {
          s.bl = s.br = s.bt = s.bb = thin;
        } else if (kind === "outer" || kind === "thick") {
          const b: Border = kind === "thick" ? { style: "medium" } : thin;
          if (r === r0) s.bt = b;
          if (r === r1) s.bb = b;
          if (c === c0) s.bl = b;
          if (c === c1) s.br = b;
        } else if (kind === "bottom" && r === r1) s.bb = thin;
        else if (kind === "top" && r === r0) s.bt = thin;
        else if (kind === "double" && r === r1) s.bb = { style: "double" as BorderStyle };
        book.setCell(book.active, r, c, { v: old?.v ?? null, f: old?.f, st: book.styleId(s) || undefined });
      }
  });
}
function mergeToggle() {
  const { r0, c0, r1, c1 } = range();
  const s = sheet();
  const hit = s.merges.filter((m) => m.r1 >= r0 && m.r0 <= r1 && m.c1 >= c0 && m.c0 <= c1);
  apply(() => {
    if (hit.length) s.merges = s.merges.filter((m) => !hit.includes(m));
    else if (r1 > r0 || c1 > c0) {
      // the top-left value stays, as Excel keeps it
      for (let r = r0; r <= r1; r++)
        for (let c = c0; c <= c1; c++) if ((r !== r0 || c !== c0) && s.cells.get(key(r, c))) {
          const old = s.cells.get(key(r, c))!;
          book.setCell(book.active, r, c, old.st ? { v: null, st: old.st } : null);
        }
      s.merges.push({ r0, c0, r1, c1 } as Merge);
      const first = s.cells.get(key(r0, c0));
      const st = book.style(first?.st);
      if (!st.h) book.setCell(book.active, r0, c0, { v: first?.v ?? null, f: first?.f, st: book.styleId({ ...st, h: "center" }) });
    }
  });
}
function insertRows(before: boolean) {
  const { r0, r1 } = range();
  apply(() => book.shift(book.active, "r", before ? r0 : r1 + 1, r1 - r0 + 1));
}
function insertCols(before: boolean) {
  const { c0, c1 } = range();
  apply(() => book.shift(book.active, "c", before ? c0 : c1 + 1, c1 - c0 + 1));
}
function deleteRows() {
  const { r0, r1 } = range();
  apply(() => book.shift(book.active, "r", r0, -(r1 - r0 + 1)));
  select(r0, sel.ac);
}
function deleteCols() {
  const { c0, c1 } = range();
  apply(() => book.shift(book.active, "c", c0, -(c1 - c0 + 1)));
  select(sel.ar, c0);
}

/** Σ: a total of the numbers above (or to the left), or under each column of a selection */
function autoSum() {
  const { r0, c0, r1, c1 } = range();
  const s = sheet();
  const isNum = (r: number, c: number) => {
    const cell = s.cells.get(key(r, c));
    return !!cell && (typeof cell.v === "number" || cell.f !== undefined);
  };
  if (r0 === r1 && c0 === c1) {
    let r = r0 - 1;
    while (r >= 0 && isNum(r, c0)) r--;
    if (r < r0 - 1) return startEdit(`=SUM(${cellName(r + 1, c0)}:${cellName(r0 - 1, c0)})`);
    let c = c0 - 1;
    while (c >= 0 && isNum(r0, c)) c--;
    if (c < c0 - 1) return startEdit(`=SUM(${cellName(r0, c + 1)}:${cellName(r0, c0 - 1)})`);
    return startEdit("=SUM()");
  }
  apply(() => {
    for (let c = c0; c <= c1; c++) book.setCell(book.active, r1 + 1, c, { v: null, f: `SUM(${cellName(r0, c)}:${cellName(r1, c)})`, st: s.cells.get(key(r1, c))?.st });
  });
}

/** the amount in words of the active cell's number, put in the cell below */
function amountInWords() {
  const r = sel.ar, c = sel.ac;
  const target = cellName(r, c);
  const s = sheet();
  const st = book.styleId({ wrap: undefined });
  apply(() => book.setCell(book.active, r + 1, c, { v: null, f: `SUMWORDS(${target})`, st: s.cells.get(key(r + 1, c))?.st ?? (st || undefined) }));
  select(r + 1, c);
}

// fill: a drag of the corner square, or Ctrl+D / Ctrl+R
function fill(src: { r0: number; c0: number; r1: number; c1: number }, dst: { r0: number; c0: number; r1: number; c1: number }) {
  const s = sheet();
  const down = dst.r1 > src.r1 || dst.r0 < src.r0;
  apply(() => {
    if (down) {
      for (let c = src.c0; c <= src.c1; c++) {
        const col: (Cell | undefined)[] = [];
        for (let r = src.r0; r <= src.r1; r++) col.push(s.cells.get(key(r, c)));
        const step = series(col);
        const n = src.r1 - src.r0 + 1;
        for (let r = dst.r0; r <= dst.r1; r++) {
          if (r >= src.r0 && r <= src.r1) continue;
          const off = r - src.r0;
          const i = ((off % n) + n) % n;
          const from = col[i];
          book.setCell(book.active, r, c, extendCell(from, r - (src.r0 + i), 0, step, off - (n - 1)));
        }
      }
    } else {
      for (let r = src.r0; r <= src.r1; r++) {
        const row: (Cell | undefined)[] = [];
        for (let c = src.c0; c <= src.c1; c++) row.push(s.cells.get(key(r, c)));
        const step = series(row);
        const n = src.c1 - src.c0 + 1;
        for (let c = dst.c0; c <= dst.c1; c++) {
          if (c >= src.c0 && c <= src.c1) continue;
          const off = c - src.c0;
          const i = ((off % n) + n) % n;
          book.setCell(book.active, r, c, extendCell(row[i], 0, c - (src.c0 + i), step, off - (n - 1)));
        }
      }
    }
  });
}
/** the step of a run of numbers (two or more), or of a text ending in a number */
function series(cells: (Cell | undefined)[]): { last: Cell; step: number } | null {
  const nums = cells.map((x) => (x && x.f === undefined && typeof x.v === "number" ? x.v : null));
  if (nums.length >= 2 && nums.every((x) => x !== null)) {
    const d = (nums[nums.length - 1] as number) - (nums[nums.length - 2] as number);
    return { last: cells[cells.length - 1]!, step: d };
  }
  if (cells.length === 1 && cells[0] && typeof cells[0].v === "string" && cells[0].f === undefined && /\d+$/.test(cells[0].v)) return { last: cells[0], step: 1 };
  return null;
}
function extendCell(from: Cell | undefined, dr: number, dc: number, step: { last: Cell; step: number } | null, k: number): Cell | null {
  if (!from) return null;
  if (from.f !== undefined) return { ...from, f: shiftFormula(from.f, dr, dc) };
  if (step) {
    const lv = step.last.v;
    if (typeof lv === "number") return { ...step.last, v: +(lv + step.step * k).toPrecision(15) };
    if (typeof lv === "string") return { ...step.last, v: lv.replace(/\d+$/, (m) => String(+m + step.step * k).padStart(m.length, "0")) };
  }
  return { ...from };
}

// ------------------------------------------------------------------ clipboard
function copy(cut: boolean, e: ClipboardEvent) {
  const { r0, c0, r1, c1 } = range();
  const s = sheet();
  const cells: (Cell | undefined)[][] = [];
  const lines: string[] = [];
  let html = "<table>";
  for (let r = r0; r <= r1; r++) {
    const row: (Cell | undefined)[] = [];
    const tx: string[] = [];
    html += "<tr>";
    for (let c = c0; c <= c1; c++) {
      row.push(s.cells.get(key(r, c)));
      const d = display(book.active, r, c);
      tx.push(/[\t\n"]/.test(d.text) ? `"${d.text.replace(/"/g, '""')}"` : d.text);
      html += `<td>${d.text.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</td>`;
    }
    html += "</tr>";
    cells.push(row);
    lines.push(tx.join("\t"));
  }
  html += "</table>";
  const text = lines.join("\r\n");
  clip = { si: book.active, r0, c0, r1, c1, cells, text, cut };
  e.clipboardData?.setData("text/plain", text);
  e.clipboardData?.setData("text/html", html);
  e.preventDefault();
  schedule();
}
function paste(e: ClipboardEvent) {
  e.preventDefault();
  const text = e.clipboardData?.getData("text/plain") ?? "";
  const s = sheet();
  if (clip && text.replace(/\r/g, "") === clip.text.replace(/\r/g, "")) {
    const c = clip;
    const { r0, c0, r1, c1 } = range();
    const h = c.r1 - c.r0 + 1, w = c.c1 - c.c0 + 1;
    // a selection a whole number of times the copied block repeats it
    const reps = (r1 - r0 + 1) % h === 0 && (c1 - c0 + 1) % w === 0 ? [(r1 - r0 + 1) / h, (c1 - c0 + 1) / w] : [1, 1];
    apply(() => {
      for (let i = 0; i < reps[0]; i++)
        for (let j = 0; j < reps[1]; j++)
          for (let dr = 0; dr < h; dr++)
            for (let dc = 0; dc < w; dc++) {
              const src = c.cells[dr][dc];
              const r = r0 + i * h + dr, cc = c0 + j * w + dc;
              if (!src) {
                book.setCell(book.active, r, cc, null);
                continue;
              }
              const moved = c.cut ? src : { ...src, f: src.f !== undefined ? shiftFormula(src.f, r - (c.r0 + dr), cc - (c.c0 + dc)) : undefined };
              if (moved.f === undefined) delete moved.f;
              book.setCell(book.active, r, cc, moved);
            }
      if (c.cut) {
        const src = book.sheets[c.si];
        for (let r = c.r0; r <= c.r1; r++)
          for (let cc = c.c0; cc <= c.c1; cc++) {
            const inDst = c.si === book.active && r >= r0 && r < r0 + h && cc >= c0 && cc < c0 + w;
            if (!inDst) src.cells.delete(key(r, cc));
          }
        clip = null;
      }
    });
    sel.er = sel.ar + h * reps[0] - 1;
    sel.ec = sel.ac + w * reps[1] - 1;
    schedule();
    return;
  }
  if (!text) return;
  // text from elsewhere (Excel, a web page): tab-separated rows
  const rows = parseTsv(text);
  apply(() => {
    rows.forEach((row, i) => row.forEach((t, j) => {
      const old = s.cells.get(key(sel.ar + i, sel.ac + j));
      book.setCell(book.active, sel.ar + i, sel.ac + j, parseInput(t, old));
    }));
  });
  sel.er = sel.ar + rows.length - 1;
  sel.ec = sel.ac + Math.max(...rows.map((r) => r.length)) - 1;
  schedule();
}
function parseTsv(text: string): string[][] {
  const rows: string[][] = [[]];
  let cur = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"' && cur === "") q = true;
    else if (ch === "\t") {
      rows[rows.length - 1].push(cur);
      cur = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      rows[rows.length - 1].push(cur);
      cur = "";
      rows.push([]);
    } else cur += ch;
  }
  rows[rows.length - 1].push(cur);
  while (rows.length > 1 && rows[rows.length - 1].every((x) => x === "")) rows.pop();
  return rows;
}

// ------------------------------------------------------------------ keys
function onKey(e: KeyboardEvent) {
  e.stopPropagation();
  if (selChart && (e.key === "Delete" || e.key === "Backspace")) {
    e.preventDefault();
    return removeChart(selChart);
  }
  if (selChart && e.key === "Escape") {
    selChart = null;
    return schedule();
  }
  const ctrl = e.ctrlKey || e.metaKey;
  if (ctrl && !e.altKey) {
    const k = e.code;
    const act: Record<string, () => void> = {
      KeyZ: () => (e.shiftKey ? redo() : undo()),
      KeyY: redo,
      KeyB: () => toggle("b"),
      KeyI: () => toggle("i"),
      KeyU: () => toggle("u"),
      Digit5: () => toggle("s"),
      KeyS: () => void (e.shiftKey ? saveAs() : saveFile()),
      KeyO: () => void openDialog(),
      KeyN: () => void newBook(),
      KeyP: () => print(),
      KeyF: () => openFind(false),
      KeyL: () => void (e.shiftKey && toggleFilter()),
      KeyH: () => openFind(true),
      KeyA: () => {
        const ext = book.extent(book.active);
        sel.ar = 0;
        sel.ac = 0;
        sel.er = Math.max(0, ext.rows - 1);
        sel.ec = Math.max(0, ext.cols - 1);
        refreshBars();
        schedule();
      },
      KeyD: () => {
        const r = range();
        if (r.r1 > r.r0) fill({ ...r, r1: r.r0 }, r);
        else if (r.r0 > 0) fill({ ...r, r0: r.r0 - 1, r1: r.r0 - 1 }, { ...r, r0: r.r0 - 1 });
      },
      KeyR: () => {
        const r = range();
        if (r.c1 > r.c0) fill({ ...r, c1: r.c0 }, r);
        else if (r.c0 > 0) fill({ ...r, c0: r.c0 - 1, c1: r.c0 - 1 }, { ...r, c0: r.c0 - 1 });
      },
      Semicolon: () => {
        const d = new Date();
        apply(() => book.setCell(book.active, sel.ar, sel.ac, parseInput(`${d.getDate()}.${d.getMonth() + 1}.${d.getFullYear()}`, sheet().cells.get(key(sel.ar, sel.ac)))));
      },
      Home: () => select(0, 0, e.shiftKey),
      End: () => {
        const ext = book.extent(book.active);
        select(Math.max(0, ext.rows - 1), Math.max(0, ext.cols - 1), e.shiftKey);
      },
      ArrowDown: () => select(...jump(e.shiftKey ? sel.er : sel.ar, e.shiftKey ? sel.ec : sel.ac, 1, 0), e.shiftKey),
      ArrowUp: () => select(...jump(e.shiftKey ? sel.er : sel.ar, e.shiftKey ? sel.ec : sel.ac, -1, 0), e.shiftKey),
      ArrowRight: () => select(...jump(e.shiftKey ? sel.er : sel.ar, e.shiftKey ? sel.ec : sel.ac, 0, 1), e.shiftKey),
      ArrowLeft: () => select(...jump(e.shiftKey ? sel.er : sel.ar, e.shiftKey ? sel.ec : sel.ac, 0, -1), e.shiftKey),
      Equal: () => (e.shiftKey ? insertRows(true) : zoomBy(1.1)),
      Minus: () => deleteRows(),
      PageDown: () => switchSheet(Math.min(book.sheets.length - 1, book.active + 1)),
      PageUp: () => switchSheet(Math.max(0, book.active - 1)),
    };
    if (act[k]) {
      e.preventDefault();
      act[k]();
    }
    return;
  }
  const move = (dr: number, dc: number) => {
    e.preventDefault();
    if (e.shiftKey) select(sel.er + dr, sel.ec + dc, true);
    else {
      const m = book.mergeAt(book.active, sel.ar, sel.ac);
      select(dr > 0 && m ? m.r1 + 1 : sel.ar + dr, dc > 0 && m ? m.c1 + 1 : sel.ac + dc);
    }
  };
  switch (e.key) {
    case "ArrowDown":
      return move(1, 0);
    case "ArrowUp":
      return move(-1, 0);
    case "ArrowRight":
      return move(0, 1);
    case "ArrowLeft":
      return move(0, -1);
    case "Enter":
      e.preventDefault();
      return commitMove(e.shiftKey ? -1 : 1, 0);
    case "Tab":
      e.preventDefault();
      return commitMove(0, e.shiftKey ? -1 : 1);
    case "PageDown":
      return move(Math.max(1, Math.floor(view.clientHeight / (20 * z)) - 1), 0);
    case "PageUp":
      return move(-Math.max(1, Math.floor(view.clientHeight / (20 * z)) - 1), 0);
    case "Home":
      e.preventDefault();
      return select(sel.ar, 0, e.shiftKey);
    case "Delete":
    case "Backspace":
      e.preventDefault();
      if (e.key === "Backspace") return startEdit("");
      return clearRange("values");
    case "F2":
      e.preventDefault();
      return startEdit(null);
    case "Escape":
      clip = null;
      schedule();
      return;
  }
}
function commitMove(dr: number, dc: number) {
  const { r0, c0, r1, c1 } = range();
  if (r1 > r0 || c1 > c0) {
    let nr = sel.ar + dr, nc = sel.ac + dc;
    if (nr > r1) [nr, nc] = [r0, nc + 1 > c1 ? c0 : nc + 1];
    if (nr < r0) [nr, nc] = [r1, nc - 1 < c0 ? c1 : nc - 1];
    if (nc > c1) [nr, nc] = [nr + 1 > r1 ? r0 : nr + 1, c0];
    if (nc < c0) [nr, nc] = [nr - 1 < r0 ? r1 : nr - 1, c1];
    sel.ar = nr;
    sel.ac = nc;
    refreshBars();
    schedule();
  } else select(sel.ar + dr, sel.ac + dc);
}
function onEditorKey(e: KeyboardEvent) {
  e.stopPropagation();
  if (e.key === "Enter" && !e.altKey) {
    e.preventDefault();
    commitEdit([e.shiftKey ? -1 : 1, 0]);
  } else if (e.key === "Enter" && e.altKey) {
    e.preventDefault();
    const el = e.target as HTMLTextAreaElement | HTMLInputElement;
    if (el === editor) {
      const p = editor.selectionStart;
      editor.value = editor.value.slice(0, p) + "\n" + editor.value.slice(editor.selectionEnd);
      editor.setSelectionRange(p + 1, p + 1);
      fxIn.value = editor.value;
      placeEditor();
    }
  } else if (e.key === "Tab") {
    e.preventDefault();
    commitEdit([0, e.shiftKey ? -1 : 1]);
  } else if (e.key === "Escape") {
    e.preventDefault();
    cancelEdit();
  } else if ((e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "ArrowLeft" || e.key === "ArrowRight") && editing && editing.orig === "" && !editor.hidden && !editor.value.startsWith("=")) {
    // typing over a cell (not F2): arrows leave it, as in Excel
    if (!pointRef) {
      e.preventDefault();
      commitEdit(e.key === "ArrowDown" ? [1, 0] : e.key === "ArrowUp" ? [-1, 0] : e.key === "ArrowLeft" ? [0, -1] : [0, 1]);
    }
  } else if (e.key === "F4") {
    // cycles $A$1 → A$1 → $A1 → A1 for the reference at the caret
    e.preventDefault();
    const el = e.target as HTMLTextAreaElement | HTMLInputElement;
    const v = el.value, p = el.selectionStart ?? v.length;
    const re = /\$?[A-Za-z]{1,3}\$?\d+/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(v))) {
      if (p >= m.index && p <= m.index + m[0].length) {
        const a = /^(\$?)([A-Za-z]+)(\$?)(\d+)$/.exec(m[0])!;
        const state = (a[1] ? 2 : 0) + (a[3] ? 1 : 0);
        const next = [3, 0, 1, 2][state];
        const t = `${next & 2 ? "$" : ""}${a[2]}${next & 1 ? "$" : ""}${a[4]}`;
        el.value = v.slice(0, m.index) + t + v.slice(m.index + m[0].length);
        el.setSelectionRange(m.index + t.length, m.index + t.length);
        if (el === editor) fxIn.value = editor.value;
        else editor.value = fxIn.value;
        break;
      }
    }
  }
}

// ------------------------------------------------------------------ mouse
let drag: { kind: "sel" | "fill" | "colw" | "rowh" | "point" | "cols" | "rows"; i?: number; start?: number; size?: number; r?: number; c?: number } | null = null;
function hitHeader(x: number, y: number): { kind: "colw" | "rowh"; i: number } | null {
  if (y < HEAD_H && x > headW) {
    const c = colAt(x);
    const right = sx(c) + colPos[c + 1] - colPos[c];
    if (Math.abs(x - right) < 4) return { kind: "colw", i: c };
    const left = sx(c);
    if (Math.abs(x - left) < 4 && c > 0) return { kind: "colw", i: c - 1 };
  }
  if (x < headW && y > HEAD_H) {
    const r = rowAt(y);
    const bottom = sy(r) + rowPos[r + 1] - rowPos[r];
    if (Math.abs(y - bottom) < 3) return { kind: "rowh", i: r };
    if (Math.abs(y - sy(r)) < 3 && r > 0) return { kind: "rowh", i: r - 1 };
  }
  return null;
}
function onDown(e: MouseEvent) {
  if (e.target !== scroller && e.target !== spacer) return;
  const b = view.getBoundingClientRect();
  const x = e.clientX - b.left, y = e.clientY - b.top;
  // past the scrollbars
  if (x > scroller.clientWidth || y > scroller.clientHeight) return;
  closeMenu();
  closeFilter();
  if (selChart) {
    selChart = null;
    schedule();
  }
  const fb = filterButtonAt(x, y);
  if (fb !== null && e.button === 0) {
    e.preventDefault();
    commitEdit(null);
    return void openFilter(fb);
  }
  const hh = hitHeader(x, y);
  if (hh && e.button === 0) {
    e.preventDefault();
    if (e.detail === 2) return autoFit(hh.kind, hh.i);
    drag = { kind: hh.kind, i: hh.i, start: hh.kind === "colw" ? x : y, size: hh.kind === "colw" ? book.colWidth(book.active, hh.i) : book.rowHeight(book.active, hh.i) };
    return;
  }
  if (y < HEAD_H && x < headW) {
    commitEdit(null);
    sel.ar = sel.ac = 0;
    const ext = book.extent(book.active);
    sel.er = Math.max(ext.rows, nRows) - 1;
    sel.ec = Math.max(ext.cols, nCols) - 1;
    refreshBars();
    schedule();
    return;
  }
  if (y < HEAD_H) {
    const c = colAt(x);
    if (e.button === 2 && c >= range().c0 && c <= range().c1 && range().r0 === 0) return void colMenu(e);
    commitEdit(null);
    if (e.shiftKey) {
      sel.ec = c;
      sel.er = 1048575;
    } else {
      sel.ar = 0;
      sel.ac = c;
      sel.er = 1048575;
      sel.ec = c;
    }
    sel.er = Math.max(nRows - 1, book.extent(book.active).rows - 1);
    drag = { kind: "cols" };
    refreshBars();
    schedule();
    if (e.button === 2) colMenu(e);
    return;
  }
  if (x < headW) {
    const r = rowAt(y);
    if (e.button === 2 && r >= range().r0 && r <= range().r1 && range().c0 === 0) return void rowMenu(e);
    commitEdit(null);
    if (e.shiftKey) sel.er = r;
    else {
      sel.ar = r;
      sel.er = r;
      sel.ac = 0;
    }
    sel.ec = Math.max(nCols - 1, book.extent(book.active).cols - 1);
    drag = { kind: "rows" };
    refreshBars();
    schedule();
    if (e.button === 2) rowMenu(e);
    return;
  }
  const r = rowAt(y), c = colAt(x);
  if (e.button === 2) {
    const rg = range();
    if (!(r >= rg.r0 && r <= rg.r1 && c >= rg.c0 && c <= rg.c1)) {
      commitEdit(null);
      select(r, c);
    }
    cellMenu(e);
    return;
  }
  // the corner square: fill
  const rg = range();
  const fxp = sx(rg.c1) + colPos[rg.c1 + 1] - colPos[rg.c1], fyp = sy(rg.r1) + rowPos[rg.r1 + 1] - rowPos[rg.r1];
  if (!editing && Math.abs(x - fxp) < 5 && Math.abs(y - fyp) < 5) {
    e.preventDefault();
    drag = { kind: "fill", r: rg.r1, c: rg.c1 };
    return;
  }
  if (editing && pointing()) {
    e.preventDefault();
    insertRef(r, c);
    drag = { kind: "point", r, c };
    return;
  }
  if (editing) commitEdit(null);
  e.preventDefault();
  if (e.detail === 2 && !e.shiftKey) {
    select(r, c);
    startEdit(null);
    return;
  }
  select(r, c, e.shiftKey);
  drag = { kind: "sel" };
  kb.focus();
}
let fillTo: { r: number; c: number } | null = null;
function onMove(e: MouseEvent) {
  const b = view.getBoundingClientRect();
  const x = e.clientX - b.left, y = e.clientY - b.top;
  if (!drag) {
    const hh = x >= 0 && y >= 0 && x < view.clientWidth && y < view.clientHeight ? hitHeader(x, y) : null;
    const rg = range();
    const onFill = !editing && Math.abs(x - (sx(rg.c1) + colPos[rg.c1 + 1] - colPos[rg.c1])) < 5 && Math.abs(y - (sy(rg.r1) + rowPos[rg.r1 + 1] - rowPos[rg.r1])) < 5;
    scroller.style.cursor = hh?.kind === "colw" ? "col-resize" : hh?.kind === "rowh" ? "row-resize" : onFill ? "crosshair" : y < HEAD_H || x < headW ? "default" : "cell";
    return;
  }
  if (drag.kind === "colw") {
    const w = Math.max(0, Math.round(drag.size! + (x - drag.start!) / z));
    sheet().colW.set(drag.i!, w);
    relayout();
    schedule();
    return;
  }
  if (drag.kind === "rowh") {
    const hh = Math.max(0, Math.round(drag.size! + (y - drag.start!) / z));
    sheet().rowH.set(drag.i!, hh);
    relayout();
    schedule();
    return;
  }
  const r = rowAt(Math.max(HEAD_H, Math.min(y, view.clientHeight))), c = colAt(Math.max(headW, Math.min(x, view.clientWidth)));
  if (drag.kind === "sel") {
    if (r !== sel.er || c !== sel.ec) select(r, c, true);
  } else if (drag.kind === "cols") {
    sel.ec = c;
    refreshBars();
    schedule();
  } else if (drag.kind === "rows") {
    sel.er = r;
    refreshBars();
    schedule();
  } else if (drag.kind === "point") insertRef(drag.r!, drag.c!, r, c);
  else if (drag.kind === "fill") {
    const rg = range();
    const dr = r > rg.r1 ? r - rg.r1 : r < rg.r0 ? r - rg.r0 : 0, dc = c > rg.c1 ? c - rg.c1 : c < rg.c0 ? c - rg.c0 : 0;
    fillTo = Math.abs(dr) >= Math.abs(dc) ? { r: dr > 0 ? r : dr < 0 ? r : rg.r1, c: rg.c1 } : { r: rg.r1, c };
    if (Math.abs(dr) < Math.abs(dc)) fillTo = { r: rg.r1, c };
    else fillTo = { r, c: rg.c1 };
    schedule();
    drawFillPreview(rg);
  }
}
function drawFillPreview(rg: ReturnType<typeof range>) {
  if (!fillTo) return;
  requestAnimationFrame(() => {
    if (!fillTo) return;
    const r0 = Math.min(rg.r0, fillTo.r), r1 = Math.max(rg.r1, fillTo.r), c0 = Math.min(rg.c0, fillTo.c), c1 = Math.max(rg.c1, fillTo.c);
    g.strokeStyle = "#555";
    g.setLineDash([3, 3]);
    g.lineWidth = 1;
    g.strokeRect(sx(c0) + 0.5, sy(r0) + 0.5, colPos[c1 + 1] - colPos[c0], rowPos[r1 + 1] - rowPos[r0]);
    g.setLineDash([]);
  });
}
function onUp() {
  if (!drag) return;
  const d = drag;
  drag = null;
  if (d.kind === "colw" || d.kind === "rowh") {
    // the size change, undoable: put back, then made as one step
    const s = sheet();
    const m = d.kind === "colw" ? s.colW : s.rowH;
    const now = m.get(d.i!)!;
    m.set(d.i!, d.size!);
    apply(() => {
      const ids = d.kind === "colw" ? colsSelected(d.i!) : rowsSelected(d.i!);
      for (const i of ids) (d.kind === "colw" ? s.colW : s.rowH).set(i, now);
    });
    return;
  }
  if (d.kind === "fill" && fillTo) {
    const rg = range();
    const dst = { r0: Math.min(rg.r0, fillTo.r), r1: Math.max(rg.r1, fillTo.r), c0: Math.min(rg.c0, fillTo.c), c1: Math.max(rg.c1, fillTo.c) };
    fillTo = null;
    if (dst.r0 !== rg.r0 || dst.r1 !== rg.r1 || dst.c0 !== rg.c0 || dst.c1 !== rg.c1) {
      fill(rg, dst);
      sel.ar = dst.r0;
      sel.ac = dst.c0;
      sel.er = dst.r1;
      sel.ec = dst.c1;
    }
    schedule();
  }
  if (d.kind === "point") {
    const el = editor.hidden ? fxIn : editor;
    el.focus();
  }
}
/** a column resized inside a selection of whole columns resizes them all */
function colsSelected(c: number) {
  const rg = range();
  return rg.r0 === 0 && rg.r1 >= nRows - 1 && c >= rg.c0 && c <= rg.c1 ? Array.from({ length: rg.c1 - rg.c0 + 1 }, (_, i) => rg.c0 + i) : [c];
}
function rowsSelected(r: number) {
  const rg = range();
  return rg.c0 === 0 && rg.c1 >= nCols - 1 && r >= rg.r0 && r <= rg.r1 ? Array.from({ length: rg.r1 - rg.r0 + 1 }, (_, i) => rg.r0 + i) : [r];
}
function autoFit(kind: "colw" | "rowh", i: number) {
  const s = sheet();
  if (kind === "colw") {
    let w = 20;
    for (const [k, cell] of s.cells) {
      if (keyC(k) !== i || !cell) continue;
      const d = display(book.active, keyR(k), i);
      if (!d.text || book.mergeAt(book.active, keyR(k), i)) continue;
      g.font = fontOf(d.st).replace(/[\d.]+px/, (m) => `${parseFloat(m) / z}px`);
      w = Math.max(w, Math.ceil(g.measureText(d.text).width) + 10);
    }
    apply(() => {
      for (const c of colsSelected(i)) s.colW.set(c, c === i ? w : s.colW.get(c) ?? s.defColW);
    });
  } else {
    apply(() => s.rowH.delete(i));
  }
}
function zoomBy(f: number) {
  z = Math.max(0.5, Math.min(3, Math.round(z * f * 100) / 100));
  relayout();
  refreshBars();
  schedule();
}

// ------------------------------------------------------------------ menus
function cellMenu(e: MouseEvent) {
  showMenu(e.clientX, e.clientY, [
    { label: tt("sh.cut"), shortcut: "Ctrl+X", run: () => document.execCommand("cut") },
    { label: tt("sh.copy"), shortcut: "Ctrl+C", run: () => document.execCommand("copy") },
    { label: tt("sh.paste"), shortcut: "Ctrl+V", run: () => toast(tt("sh.pasteHint")) },
    { sep: true },
    { label: tt("sh.insRowAbove"), run: () => insertRows(true) },
    { label: tt("sh.insRowBelow"), run: () => insertRows(false) },
    { label: tt("sh.insColLeft"), run: () => insertCols(true) },
    { label: tt("sh.insColRight"), run: () => insertCols(false) },
    { label: tt("sh.delRows"), run: deleteRows },
    { label: tt("sh.delCols"), run: deleteCols },
    { sep: true },
    { label: tt("sh.clearValues"), shortcut: "Del", run: () => clearRange("values") },
    { label: tt("sh.clearFormats"), run: () => clearRange("formats") },
    { label: tt("sh.clearAll"), run: () => clearRange("all") },
    { sep: true },
    { label: tt("sh.sortAsc"), run: () => sortRange(1) },
    { label: tt("sh.sortDesc"), run: () => sortRange(-1) },
    { sep: true },
    { label: tt("sh.words"), run: amountInWords },
  ]);
}
function colMenu(e: MouseEvent) {
  const rg = range();
  showMenu(e.clientX, e.clientY, [
    { label: tt("sh.insColLeft"), run: () => insertCols(true) },
    { label: tt("sh.delCols"), run: deleteCols },
    { label: tt("sh.colWidth"), run: () => askSize("colw") },
    { label: tt("sh.autoFit"), run: () => autoFit("colw", rg.c0) },
    { label: tt("sh.hide"), run: () => apply(() => { for (let c = rg.c0; c <= rg.c1; c++) sheet().hiddenCols.add(c); }) },
    { label: tt("sh.unhide"), run: () => apply(() => { for (let c = Math.max(0, rg.c0 - 1); c <= rg.c1 + 1; c++) sheet().hiddenCols.delete(c); }) },
  ]);
}
function rowMenu(e: MouseEvent) {
  const rg = range();
  showMenu(e.clientX, e.clientY, [
    { label: tt("sh.insRowAbove"), run: () => insertRows(true) },
    { label: tt("sh.delRows"), run: deleteRows },
    { label: tt("sh.rowHeight"), run: () => askSize("rowh") },
    { label: tt("sh.hide"), run: () => apply(() => { for (let r = rg.r0; r <= rg.r1; r++) sheet().hiddenRows.add(r); }) },
    { label: tt("sh.unhide"), run: () => apply(() => { for (let r = Math.max(0, rg.r0 - 1); r <= rg.r1 + 1; r++) sheet().hiddenRows.delete(r); }) },
  ]);
}
function askSize(kind: "colw" | "rowh") {
  const rg = range();
  const cur = kind === "colw" ? book.colWidth(book.active, rg.c0) : book.rowHeight(book.active, rg.r0);
  // in Excel's own units: characters for a column, points for a row
  const shown = kind === "colw" ? +((cur - 5) / 7).toFixed(2) : +((cur * 72) / 96).toFixed(1);
  const v = prompt(kind === "colw" ? tt("sh.colWidthAsk") : tt("sh.rowHeightAsk"), String(shown).replace(".", loc().dec));
  if (v === null) return;
  const n = parseFloat(v.replace(",", "."));
  if (!isFinite(n) || n < 0) return;
  const px = kind === "colw" ? Math.round(n * 7 + 5) : Math.round((n * 96) / 72);
  apply(() => {
    if (kind === "colw") for (let c = rg.c0; c <= rg.c1; c++) sheet().colW.set(c, px);
    else for (let r = rg.r0; r <= rg.r1; r++) sheet().rowH.set(r, px);
  });
}
function sortRange(dir: 1 | -1, rg = range(), kc = sel.ac) {
  let { r0, c0, r1, c1 } = rg;
  const ext = book.extent(book.active);
  r1 = Math.min(r1, ext.rows - 1);
  c1 = Math.min(c1, ext.cols - 1);
  if (r1 <= r0) return;
  const s = sheet();
  const rows: { cells: (Cell | undefined)[]; v: Val }[] = [];
  for (let r = r0; r <= r1; r++) {
    const cells: (Cell | undefined)[] = [];
    for (let c = c0; c <= c1; c++) cells.push(s.cells.get(key(r, c)));
    rows.push({ cells, v: book.value(book.active, r, kc) });
  }
  const rank = (v: Val) => (v === null || v === "" ? 3 : typeof v === "number" ? 0 : typeof v === "string" ? 1 : 2);
  rows.sort((a, b) => {
    const ra = rank(a.v), rb = rank(b.v);
    if (ra !== rb || ra === 3) return ra - rb;
    if (typeof a.v === "number" && typeof b.v === "number") return (a.v - b.v) * dir;
    return String(a.v).localeCompare(String(b.v), "uk") * dir;
  });
  apply(() => rows.forEach((row, i) => row.cells.forEach((cell, j) => {
    const r = r0 + i, c = c0 + j;
    const src = cell?.f !== undefined ? { ...cell, f: shiftFormula(cell.f, r - (r0 + rows.indexOf(row)), 0) } : cell;
    book.setCell(book.active, r, c, src ?? null);
  })));
}

// ------------------------------------------------------------------ autofilter
let filterPop: HTMLElement | null = null;
function closeFilter() {
  filterPop?.remove();
  filterPop = null;
}
function filterButtonAt(x: number, y: number): number | null {
  const f = sheet().filter;
  if (!f || x < headW || y < HEAD_H) return null;
  const c = colAt(x);
  if (c < f.c0 || c > f.c1 || rowAt(y) !== f.r0) return null;
  const b = filterBtnRect(f.r0, c);
  return x >= b.x && x <= b.x + b.s && y >= b.y && y <= b.y + b.s ? c : null;
}
const cellText = (si: number, r: number, c: number) => display(si, r, c).text;
/** the filter's rows shown or hidden again after its criteria or its data changed */
function refilter() {
  const s = sheet(), f = s.filter;
  if (!f) return;
  f.r1 = filterExtent(book, book.active, f);
  const hide = filterHidden(f, (r, c) => cellText(book.active, r, c));
  for (let r = f.r0 + 1; r <= f.r1; r++) {
    if (hide.has(r)) s.hiddenRows.add(r);
    else s.hiddenRows.delete(r);
  }
}
function toggleFilter() {
  commitEdit(null);
  const s = sheet();
  if (s.filter) {
    const f = s.filter;
    apply(() => {
      for (let r = f.r0 + 1; r <= f.r1; r++) s.hiddenRows.delete(r);
      s.filter = undefined;
    });
    return;
  }
  const b = filterBlock(book, book.active, range());
  if (b.r1 <= b.r0 && !book.value(book.active, b.r0, b.c0)) return toast(tt("sh.filterEmpty"));
  apply(() => {
    s.filter = { ...b, show: new Map() };
    s.filter.r1 = filterExtent(book, book.active, s.filter);
  });
}
function clearFilter() {
  const f = sheet().filter;
  if (!f?.show.size) return;
  apply(() => {
    f.show.clear();
    refilter();
  });
}
function openFilter(c: number) {
  closeFilter();
  const s = sheet(), f = s.filter!;
  f.r1 = filterExtent(book, book.active, f);
  // values of the rows the other columns let through
  const others = { ...f, show: new Map([...f.show].filter(([k]) => k !== c)) };
  const hidden = filterHidden(others, (r, cc) => cellText(book.active, r, cc));
  const vals = new Map<string, Val>();
  for (let r = f.r0 + 1; r <= f.r1; r++) if (!hidden.has(r)) {
    const t = cellText(book.active, r, c);
    if (!vals.has(t)) vals.set(t, book.value(book.active, r, c));
  }
  const list = [...vals].sort(([a, va], [b, vb]) => {
    if (a === "" || b === "") return a === "" ? 1 : -1;
    if (typeof va === "number" && typeof vb === "number") return va - vb;
    return a.localeCompare(b, "uk", { numeric: true });
  }).map(([t]) => t);
  const cur = f.show.get(c);
  const on = new Set(cur ? cur.filter((t) => vals.has(t)) : list);
  const boxes: { t: string; cb: HTMLInputElement; row: HTMLElement }[] = [];
  const all = h("input", { type: "checkbox" }) as HTMLInputElement;
  const syncAll = () => {
    const vis = boxes.filter((b) => !b.row.hidden);
    all.checked = vis.every((b) => b.cb.checked);
    all.indeterminate = !all.checked && vis.some((b) => b.cb.checked);
  };
  all.addEventListener("change", () => {
    for (const b of boxes) if (!b.row.hidden) b.cb.checked = all.checked;
  });
  for (const t of list) {
    const cb = h("input", { type: "checkbox" }) as HTMLInputElement;
    cb.checked = on.has(t);
    cb.addEventListener("change", syncAll);
    const row = h("label", { class: "sh-fitem" }, cb, h("span", {}, t === "" ? tt("sh.blanks") : t));
    boxes.push({ t, cb, row });
  }
  const search = h("input", { class: "inp", type: "search", placeholder: tt("of.findPh") }) as HTMLInputElement;
  search.addEventListener("input", () => {
    const q = search.value.toLowerCase();
    for (const b of boxes) {
      b.row.hidden = !!q && !b.t.toLowerCase().includes(q);
      // a search keeps only what it finds, as Excel does
      if (q) b.cb.checked = !b.row.hidden;
    }
    syncAll();
  });
  const body = { r0: f.r0 + 1, c0: f.c0, r1: f.r1, c1: f.c1 };
  const sortBtn = (dir: 1 | -1, ic: IconName, label: string) =>
    h("button", { class: "sh-fsort", onclick: () => { closeFilter(); sortRange(dir, body, c); apply(refilter); } }, icon(ic, 15), label);
  const ok = () => {
    const keep = boxes.filter((b) => b.cb.checked).map((b) => b.t);
    closeFilter();
    apply(() => {
      if (keep.length === list.length && !search.value) f.show.delete(c);
      else f.show.set(c, keep);
      refilter();
    });
  };
  syncAll();
  filterPop = h(
    "div",
    { class: "sh-fpop", onmousedown: (e: MouseEvent) => e.stopPropagation() },
    sortBtn(1, "sortAz", tt("sh.sortAsc")),
    sortBtn(-1, "sortZa", tt("sh.sortDesc")),
    h("button", { class: "sh-fsort", disabled: !cur, onclick: () => { closeFilter(); apply(() => { f.show.delete(c); refilter(); }); } }, icon("listFilter", 15), tt("sh.filterClearCol")),
    h("div", { class: "sh-fsep" }),
    search,
    h("div", { class: "sh-flist" }, h("label", { class: "sh-fitem sh-fall" }, all, h("span", {}, tt("sh.selectAll"))), ...boxes.map((b) => b.row)),
    h("div", { class: "sh-fbtns" }, h("button", { class: "btn primary", onclick: ok }, "OK"), h("button", { class: "btn", onclick: closeFilter }, tt("of.cancel"))),
  );
  const b = filterBtnRect(f.r0, c);
  const vb = view.getBoundingClientRect();
  filterPop.style.left = `${Math.max(4, Math.min(vb.left + b.x + b.s - 250, innerWidth - 260))}px`;
  filterPop.style.top = `${vb.top + b.y + b.s + 2}px`;
  filterPop.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") closeFilter();
    if (e.key === "Enter") ok();
  });
  document.body.append(filterPop);
  search.focus();
}

// ------------------------------------------------------------------ conditional formatting
const LOOKS: { key: "sh.cfRed" | "sh.cfYellow" | "sh.cfGreen" | "sh.cfRedText" | "sh.cfBold"; look: CfLook }[] = [
  { key: "sh.cfRed", look: { fill: "#ffc7ce", color: "#9c0006" } },
  { key: "sh.cfYellow", look: { fill: "#ffeb9c", color: "#9c5700" } },
  { key: "sh.cfGreen", look: { fill: "#c6efce", color: "#006100" } },
  { key: "sh.cfRedText", look: { color: "#c00000" } },
  { key: "sh.cfBold", look: { b: true } },
];
function addRule(rule: CfRule) {
  const rg = range();
  const ext = book.extent(book.active);
  // a whole column or row selected reaches only as far as the data
  const r1 = rg.r1 - rg.r0 > 5000 ? Math.max(rg.r0, ext.rows - 1) : rg.r1;
  const c1 = rg.c1 - rg.c0 > 500 ? Math.max(rg.c0, ext.cols - 1) : rg.c1;
  apply(() => {
    const s = sheet();
    s.cf = [{ ranges: [{ r0: rg.r0, c0: rg.c0, r1, c1 }], rule }, ...(s.cf ?? [])];
  });
}
/** asks the value (or two) a rule compares with and the look it gives */
function ruleDialog(kind: "gt" | "lt" | "between" | "eq" | "text" | "top" | "bottom" | "dup") {
  const title = { gt: "sh.cfGt", lt: "sh.cfLt", between: "sh.cfBetween", eq: "sh.cfEq", text: "sh.cfText", top: "sh.cfTop", bottom: "sh.cfBottom", dup: "sh.cfDup" }[kind] as "sh.cfGt";
  const v0 = book.value(book.active, sel.ar, sel.ac);
  const inp = (v: string) => h("input", { class: "inp", value: v }) as HTMLInputElement;
  const a = inp(kind === "top" || kind === "bottom" ? "10" : v0 === null || v0 instanceof FErr ? "" : String(v0));
  const b = inp("");
  const lookSel = h("select", { class: "inp" }, ...LOOKS.map((l, i) => h("option", { value: String(i) }, tt(l.key)))) as HTMLSelectElement;
  const row = (label: string, el: HTMLElement) => h("label", { class: "dx-field" }, h("span", {}, label), el);
  const body = h(
    "div",
    { class: "dx-dlg" },
    kind === "dup" ? null : row(kind === "top" || kind === "bottom" ? tt("sh.cfCount") : kind === "between" ? tt("sh.cfFrom") : tt("sh.cfValue"), a),
    kind === "between" ? row(tt("sh.cfTo"), b) : null,
    row(tt("sh.cfLook"), lookSel),
  );
  const parse = (t: string): number | string => {
    const n = toNumber(t.trim().replace(/\s/g, "").replace(",", "."));
    return t.trim() !== "" && typeof n === "number" && isFinite(n) ? n : t.trim();
  };
  const d = dialog(tt(title), body, [
    h("button", { class: "btn", onclick: () => d.close() }, tt("of.cancel")),
    h("button", {
      class: "btn primary",
      onclick: () => {
        const look = LOOKS[+lookSel.value].look;
        let rule: CfRule;
        if (kind === "dup") rule = { type: "dup", look };
        else if (kind === "text") rule = { type: "text", text: a.value, look };
        else if (kind === "top" || kind === "bottom") rule = { type: "top", n: Math.max(1, Math.round(+a.value || 10)), bottom: kind === "bottom" || undefined, look };
        else rule = { type: "cell", op: kind, a: parse(a.value), b: kind === "between" ? parse(b.value) : undefined, look };
        d.close();
        addRule(rule);
      },
    }, "OK"),
  ]);
  setTimeout(() => a.focus(), 0);
}
const BAR_COLORS: [string, "sh.cBlue" | "sh.cGreen" | "sh.cRed" | "sh.cOrange"][] = [["#638ec6", "sh.cBlue"], ["#63be7b", "sh.cGreen"], ["#f8696b", "sh.cRed"], ["#ffb628", "sh.cOrange"]];
const SCALES: [string[], "sh.sGYR" | "sh.sRYG" | "sh.sWG" | "sh.sWR"][] = [
  [["#63be7b", "#ffeb84", "#f8696b"], "sh.sGYR"],
  [["#f8696b", "#ffeb84", "#63be7b"], "sh.sRYG"],
  [["#ffffff", "#63be7b"], "sh.sWG"],
  [["#ffffff", "#f8696b"], "sh.sWR"],
];
function cfItems(): MenuItem[] {
  const rg = range();
  const hit = (x: Rect) => x.r0 <= rg.r1 && x.r1 >= rg.r0 && x.c0 <= rg.c1 && x.c1 >= rg.c0;
  return [
    {
      label: tt("sh.cfHighlight"),
      sub: () => [
        { label: tt("sh.cfGt") + "…", run: () => ruleDialog("gt") },
        { label: tt("sh.cfLt") + "…", run: () => ruleDialog("lt") },
        { label: tt("sh.cfBetween") + "…", run: () => ruleDialog("between") },
        { label: tt("sh.cfEq") + "…", run: () => ruleDialog("eq") },
        { label: tt("sh.cfText") + "…", run: () => ruleDialog("text") },
        { label: tt("sh.cfDup") + "…", run: () => ruleDialog("dup") },
      ],
    },
    { label: tt("sh.cfTopBottom"), sub: () => [{ label: tt("sh.cfTop") + "…", run: () => ruleDialog("top") }, { label: tt("sh.cfBottom") + "…", run: () => ruleDialog("bottom") }] },
    { label: tt("sh.cfBars"), sub: () => BAR_COLORS.map(([c, k]) => ({ label: tt(k), run: () => addRule({ type: "bar", color: c }) })) },
    { label: tt("sh.cfScales"), sub: () => SCALES.map(([cs, k]) => ({ label: tt(k), run: () => addRule({ type: "scale", colors: cs }) })) },
    { sep: true },
    {
      label: tt("sh.cfClearSel"),
      disabled: !sheet().cf?.some((x) => x.ranges.some(hit)),
      run: () => apply(() => {
        const s = sheet();
        s.cf = (s.cf ?? []).filter((x) => !x.ranges.some(hit));
      }),
    },
    { label: tt("sh.cfClearAll"), disabled: !sheet().cf?.length, run: () => apply(() => (sheet().cf = [])) },
  ];
}

// ------------------------------------------------------------------ charts
function insertChart(kind: ChartKind) {
  commitEdit(null);
  let rg = range();
  // one cell picked: the block of data around it
  if (rg.r0 === rg.r1 && rg.c0 === rg.c1) {
    const b = filterBlock(book, book.active, rg);
    rg = { ...b, r1: Math.min(b.r1, book.extent(book.active).rows - 1) };
  }
  const ext = book.extent(book.active);
  rg = { ...rg, r1: Math.min(rg.r1, ext.rows - 1), c1: Math.min(rg.c1, ext.cols - 1) };
  let any = false;
  for (let r = rg.r0; r <= rg.r1 && !any; r++) for (let c = rg.c0; c <= rg.c1; c++) if (typeof book.value(book.active, r, c) === "number") { any = true; break; }
  if (!any) return toast(tt("sh.chartNoData"));
  // beside the data, as Excel puts a new chart
  let x = 0, y = 0;
  for (let c = 0; c <= rg.c1 + 1; c++) x += book.colWidth(book.active, c);
  for (let r = 0; r < rg.r0; r++) y += book.rowHeight(book.active, r);
  const ch: Chart = { kind, ref: rg, x: x + 12, y, w: 480, h: 290 };
  apply(() => {
    const s = sheet();
    s.charts = [...(s.charts ?? []), ch];
  });
  selChart = ch;
  revealChart(ch);
}
function revealChart(ch: Chart) {
  const W = scroller.clientWidth - headW, H = scroller.clientHeight - HEAD_H;
  if (ch.x * z + ch.w * z > scroller.scrollLeft + W) scroller.scrollLeft = ch.x * z + ch.w * z - W + 20;
  if (ch.y * z + ch.h * z > scroller.scrollTop + H) scroller.scrollTop = Math.min(ch.y * z, ch.y * z + ch.h * z - H + 20);
  schedule();
}
function removeChart(ch: Chart) {
  apply(() => {
    const s = sheet();
    s.charts = (s.charts ?? []).filter((x) => x !== ch);
  });
  selChart = null;
  kb.focus();
}
/** the charts of the active sheet as boxes over the grid; a box is rebuilt only when its data or look changed */
function drawCharts() {
  if (!chartLayer) return;
  const list = sheet().charts ?? [];
  chartLayer.style.left = `${headW}px`;
  chartLayer.style.top = `${HEAD_H}px`;
  chartLayer.style.width = `${Math.max(0, scroller.clientWidth - headW)}px`;
  chartLayer.style.height = `${Math.max(0, scroller.clientHeight - HEAD_H)}px`;
  for (const [ch, it] of chartEls) if (!list.includes(ch)) {
    it.el.remove();
    chartEls.delete(ch);
  }
  for (const ch of list) {
    let it = chartEls.get(ch);
    if (!it) {
      const body = h("div", { class: "sh-chbody" });
      const el = h("div", { class: "sh-chart" }, body, h("div", { class: "sh-chgrip" }));
      el.addEventListener("mousedown", (e) => chartDown(e, ch));
      el.addEventListener("dblclick", () => chartTitle(ch));
      el.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        selChart = ch;
        schedule();
        showMenu(e.clientX, e.clientY, chartItems(ch));
      });
      it = { el, body, key: "" };
      chartEls.set(ch, it);
      chartLayer.append(el);
    }
    const w = Math.round(ch.w * z), hh = Math.round(ch.h * z);
    it.el.style.left = `${Math.round(ch.x * z - scroller.scrollLeft)}px`;
    it.el.style.top = `${Math.round(ch.y * z - scroller.scrollTop)}px`;
    it.el.style.width = `${w}px`;
    it.el.style.height = `${hh}px`;
    it.el.classList.toggle("sel", ch === selChart);
    const d = chartData(book, book.active, ch, cellText);
    const k = JSON.stringify([d, ch.kind, ch.title, ch.legend, ch.w, ch.h]);
    if (k !== it.key) {
      it.key = k;
      it.body.innerHTML = chartSvg(ch, d, ch.w, ch.h);
    }
    const svg = it.body.firstElementChild as SVGElement | null;
    if (svg) {
      svg.setAttribute("width", String(w));
      svg.setAttribute("height", String(hh));
    }
  }
}
let chartDrag: { ch: Chart; mode: "move" | "size"; x: number; y: number; ox: number; oy: number; ow: number; oh: number; started: boolean } | null = null;
function chartDown(e: MouseEvent, ch: Chart) {
  if (e.button !== 0) return;
  e.preventDefault();
  e.stopPropagation();
  commitEdit(null);
  closeMenu();
  closeFilter();
  selChart = ch;
  const size = (e.target as HTMLElement).classList.contains("sh-chgrip");
  chartDrag = { ch, mode: size ? "size" : "move", x: e.clientX, y: e.clientY, ox: ch.x, oy: ch.y, ow: ch.w, oh: ch.h, started: false };
  kb.focus();
  schedule();
  const move = (ev: MouseEvent) => {
    const d = chartDrag;
    if (!d) return;
    const dx = (ev.clientX - d.x) / z, dy = (ev.clientY - d.y) / z;
    if (!d.started) {
      if (Math.abs(dx) + Math.abs(dy) < 3) return;
      // the whole drag is one undo step
      book.begin();
      d.started = true;
    }
    if (d.mode === "move") {
      d.ch.x = Math.max(0, Math.round(d.ox + dx));
      d.ch.y = Math.max(0, Math.round(d.oy + dy));
    } else {
      d.ch.w = Math.max(160, Math.round(d.ow + dx));
      d.ch.h = Math.max(110, Math.round(d.oh + dy));
    }
    schedule();
  };
  const up = () => {
    window.removeEventListener("mousemove", move);
    window.removeEventListener("mouseup", up);
    if (chartDrag?.started) changed();
    chartDrag = null;
  };
  window.addEventListener("mousemove", move);
  window.addEventListener("mouseup", up);
}
/** a chart changed in place; the undo step comes first, on the same object the sheet holds after it */
function chartEdit(ch: Chart, fn: (c: Chart) => void) {
  apply(() => fn(ch));
}
function chartTitle(ch: Chart) {
  const t = prompt(tt("sh.chartTitleAsk"), ch.title ?? "");
  if (t === null) return;
  chartEdit(ch, (c) => (c.title = t.trim() || undefined));
}
const CHART_KINDS: [ChartKind, IconName, "sh.chCol" | "sh.chBar" | "sh.chLine" | "sh.chPie"][] = [
  ["col", "chartCol", "sh.chCol"],
  ["bar", "chartBar", "sh.chBar"],
  ["line", "chartLine", "sh.chLine"],
  ["pie", "chartPie", "sh.chPie"],
];
function chartItems(ch: Chart): MenuItem[] {
  return [
    { label: tt("sh.chartType"), sub: () => CHART_KINDS.map(([k, , l]) => ({ label: tt(l), checked: ch.kind === k, run: () => chartEdit(ch, (c) => (c.kind = k)) })) },
    { label: tt("sh.chartTitle") + "…", run: () => chartTitle(ch) },
    { label: tt("sh.chartLegend"), checked: ch.legend !== false, run: () => chartEdit(ch, (c) => (c.legend = c.legend === false ? undefined : false)) },
    { label: tt("sh.chartSwap"), disabled: ch.kind === "pie", run: () => chartEdit(ch, (c) => (c.byRow = !(c.byRow ?? c.ref.c1 - c.ref.c0 > c.ref.r1 - c.ref.r0))) },
    { label: tt("sh.chartData"), run: () => chartEdit(ch, (c) => (c.ref = range())) },
    { sep: true },
    { label: tt("sl.delete"), shortcut: "Delete", run: () => removeChart(ch) },
  ];
}

// ------------------------------------------------------------------ sheets (tabs at the bottom)
function switchSheet(i: number) {
  if (i === book.active) return;
  if (editing && !pointing()) commitEdit(null);
  book.active = i;
  if (!editing) {
    sel.ar = sel.ac = sel.er = sel.ec = 0;
  }
  nRows = nCols = 0;
  scroller.scrollTop = scroller.scrollLeft = 0;
  relayout();
  buildTabs();
  refreshBars();
  schedule();
}
function buildTabs() {
  tabsEl.replaceChildren(
    ...book.sheets.flatMap((s, i) =>
      s.hidden
        ? []
        : h(
            "button",
            {
              class: `sh-tab${i === book.active ? " on" : ""}`,
              onclick: () => switchSheet(i),
              ondblclick: () => renameSheet(i),
              oncontextmenu: (e: MouseEvent) => {
                e.preventDefault();
                switchSheet(i);
                showMenu(e.clientX, e.clientY, [
                  { label: tt("sh.renameSheet"), run: () => renameSheet(i) },
                  { label: tt("sh.dupSheet"), run: () => dupSheet(i) },
                  { label: tt("sh.moveLeft"), disabled: i === 0, run: () => moveSheet(i, -1) },
                  { label: tt("sh.moveRight"), disabled: i === book.sheets.length - 1, run: () => moveSheet(i, 1) },
                  { sep: true },
                  { label: tt("sh.delSheet"), disabled: book.sheets.length < 2, run: () => delSheet(i) },
                  { label: tt("sh.unhideSheets"), disabled: !book.sheets.some((x) => x.hidden), run: () => apply(() => book.sheets.forEach((x) => (x.hidden = false))) },
                ]);
              },
            },
            s.name,
          ),
    ),
    h("button", { class: "sh-tab sh-add", title: tt("sh.addSheet"), onclick: addSheet }, icon("plus", 13)),
  );
}
function uniqueName(base: string) {
  let n = 1;
  while (book.sheetIndex(`${base}${n}`) >= 0) n++;
  return `${base}${n}`;
}
function addSheet() {
  apply(() => {
    book.sheets.push(newSheet(uniqueName(tt("sh.sheetBase"))));
    book.active = book.sheets.length - 1;
  });
  sel.ar = sel.ac = sel.er = sel.ec = 0;
  nRows = nCols = 0;
  relayout();
  buildTabs();
}
function renameSheet(i: number) {
  const name = prompt(tt("sh.renameAsk"), book.sheets[i].name)?.trim();
  if (!name || name === book.sheets[i].name) return;
  if (/[\\/?*[\]:]/.test(name) || name.length > 31) return toast(tt("sh.badName"), "error");
  if (book.sheetIndex(name) >= 0) return toast(tt("sh.nameTaken"), "error");
  apply(() => book.renameSheet(i, name));
  buildTabs();
}
function dupSheet(i: number) {
  apply(() => {
    const s = book.sheets[i];
    const c = { ...cloneSheet(s), name: uniqueName(s.name + " ") };
    book.sheets.splice(i + 1, 0, c);
    book.active = i + 1;
  });
  buildTabs();
}
function moveSheet(i: number, d: number) {
  apply(() => {
    const [s] = book.sheets.splice(i, 1);
    book.sheets.splice(i + d, 0, s);
    book.active = i + d;
  });
  buildTabs();
}
function delSheet(i: number) {
  if (!confirm(tt("sh.delSheetAsk", { name: book.sheets[i].name }))) return;
  apply(() => {
    book.sheets.splice(i, 1);
    book.active = Math.min(i, book.sheets.length - 1);
  });
  nRows = nCols = 0;
  relayout();
  buildTabs();
}

// ------------------------------------------------------------------ bars
const FONTS = ["Calibri", "Arial", "Times New Roman", "Verdana", "Tahoma", "Segoe UI", "Courier New", "Georgia", "Cambria"];
const SIZES = [8, 9, 10, 11, 12, 14, 16, 18, 20, 22, 24, 28, 36];
const FORMATS: [string, string][] = [
  ["", "sh.fmt.general"],
  ["#,##0.00", "sh.fmt.number"],
  ['#,##0.00\\ "грн."', "sh.fmt.money"],
  ['#,##0.00_ ;[Red]\\-#,##0.00\\ ', "sh.fmt.accounting"],
  ["0", "sh.fmt.int"],
  ["0%", "sh.fmt.percent"],
  ["0.00%", "sh.fmt.percent2"],
  ["dd.mm.yyyy", "sh.fmt.date"],
  ['d mmmm yyyy" р."', "sh.fmt.dateLong"],
  ["h:mm", "sh.fmt.time"],
  ["@", "sh.fmt.text"],
];
function refreshBars() {
  if (!root) return;
  const { r0, c0, r1, c1 } = range();
  nameBox.value = r0 === r1 && c0 === c1 ? cellName(sel.ar, sel.ac) : `${cellName(r0, c0)}:${cellName(r1, c1)}`;
  if (!editing) fxIn.value = editText(sel.ar, sel.ac);
  const st = book.style(sheet().cells.get(key(sel.ar, sel.ac))?.st);
  for (const k of ["b", "i", "u", "s"] as const) toolBtns.get(k)?.classList.toggle("on", !!st[k]);
  for (const a of ["left", "center", "right"] as const) toolBtns.get("h" + a)?.classList.toggle("on", st.h === a);
  for (const a of ["top", "middle", "bottom"] as const) toolBtns.get("v" + a)?.classList.toggle("on", st.v === a);
  toolBtns.get("wrap")?.classList.toggle("on", !!st.wrap);
  toolBtns.get("merge")?.classList.toggle("on", !!book.mergeAt(book.active, sel.ar, sel.ac));
  for (const k of ["undo", "undo2"]) toolBtns.get(k) && (toolBtns.get(k)!.disabled = !book.canUndo);
  for (const k of ["redo", "redo2"]) toolBtns.get(k) && (toolBtns.get(k)!.disabled = !book.canRedo);
  fontSel.value = st.font ?? book.defaultFont;
  if (!fontSel.value) {
    fontSel.append(h("option", { value: st.font ?? book.defaultFont }, st.font ?? book.defaultFont));
    fontSel.value = st.font ?? book.defaultFont;
  }
  sizeSel.value = String(st.size ?? book.defaultSize);
  const known = FORMATS.find(([f]) => f === (st.fmt ?? ""));
  fmtSel.value = known ? known[0] : "custom";
  // the status line: sum, average and count of what is selected
  let sum = 0, n = 0, cnt = 0;
  const ext = book.extent(book.active);
  if (r1 > r0 || c1 > c0) {
    for (let r = r0; r <= Math.min(r1, ext.rows - 1); r++)
      for (let c = c0; c <= Math.min(c1, ext.cols - 1); c++) {
        const v = book.value(book.active, r, c);
        if (v !== null && v !== "") cnt++;
        if (typeof v === "number") {
          sum += v;
          n++;
        }
      }
  }
  const nf = (v: number) => formatValue(+v.toPrecision(12), "#,##0.##########", loc()).text.replace(/[.,]$/, "");
  statusEl.replaceChildren(
    ...[
      cnt > 1 ? h("span", {}, `${tt("sh.count")}: ${cnt}`) : null,
      n > 0 && cnt > 1 ? h("span", {}, `${tt("sh.avg")}: ${nf(sum / n)}`) : null,
      n > 0 && cnt > 1 ? h("b", {}, `${tt("sh.sum")}: ${nf(sum)}`) : null,
      h("span", { class: "sh-st-zoom" }, `${Math.round(z * 100)}%`),
    ].filter((x): x is HTMLElement => !!x),
  );
}
function refreshTitle() {
  if (!titleEl) return;
  titleEl.textContent = (fileName || tt("sh.untitled")) + (book.dirty ? " •" : "");
}
function undo() {
  if (editing) return cancelEdit();
  if (book.undo()) {
    relayout();
    buildTabs();
    changed();
  }
}
function redo() {
  if (book.redo()) {
    relayout();
    buildTabs();
    changed();
  }
}

function tb(id: string, ic: IconName, title: string, run: () => void): HTMLButtonElement {
  const b = h("button", { class: "of-btn", title, "aria-label": title, onmousedown: (e: MouseEvent) => e.preventDefault(), onclick: run }, icon(ic, 15)) as HTMLButtonElement;
  toolBtns.set(id, b);
  return b;
}
function colorBtn(ic: IconName, title: string, cur: () => string | undefined, set: (c: string | undefined) => void, def: string) {
  const sw = h("span", { class: "of-sw" });
  const inp = h("input", { type: "color", class: "of-color" }) as HTMLInputElement;
  inp.addEventListener("change", () => {
    set(inp.value);
    sw.style.background = inp.value;
  });
  const b = h(
    "span",
    { class: "of-split" },
    h("button", { class: "of-btn", title, onmousedown: (e: MouseEvent) => e.preventDefault(), onclick: () => set(sw.style.background ? rgbHex(sw.style.background) : def) }, icon(ic, 15), sw),
    h("button", { class: "of-btn of-more", title, onmousedown: (e: MouseEvent) => e.preventDefault(), onclick: (e: MouseEvent) => {
      const presets = ["#000000", "#ffffff", "#c00000", "#ff0000", "#ffc000", "#ffff00", "#92d050", "#00b050", "#00b0f0", "#0070c0", "#002060", "#7030a0", "#d9d9d9", "#fce4d6", "#e2efda", "#ddebf7"];
      showMenu(e.clientX, e.clientY, [
        { swatches: presets.map((c) => ({ color: c, on: cur() === c, run: () => { sw.style.background = c; set(c); } })) },
        { label: tt("sh.noColor"), run: () => set(undefined) },
        { label: tt("sh.moreColors"), run: () => inp.click() },
      ]);
    } }, icon("chevronDown", 11)),
    inp,
  );
  sw.style.background = def;
  return b;
}
const rgbHex = (c: string) => {
  const m = /rgb\((\d+),\s*(\d+),\s*(\d+)\)/.exec(c);
  return m ? "#" + [m[1], m[2], m[3]].map((x) => (+x).toString(16).padStart(2, "0")).join("") : c;
};

// ------------------------------------------------------------------ find and replace
let findBar: HTMLElement, findIn: HTMLInputElement, replIn: HTMLInputElement, findCase: HTMLInputElement, findInfo: HTMLElement;
let gridOn = true;
function findCells(): { r: number; c: number }[] {
  const q = findIn.value;
  if (!q) return [];
  const cs = findCase.checked;
  const nq = cs ? q : q.toLocaleLowerCase();
  const out: { r: number; c: number }[] = [];
  for (const [k, cell] of sheet().cells) {
    if (!cell) continue;
    const r = keyR(k), c = keyC(k);
    const t = display(book.active, r, c).text;
    if ((cs ? t : t.toLocaleLowerCase()).includes(nq)) out.push({ r, c });
  }
  return out.sort((a, b) => a.r - b.r || a.c - b.c);
}
function findGo(dir: 1 | -1) {
  const ms = findCells();
  if (!ms.length) {
    findInfo.textContent = findIn.value ? tt("of.notFound") : "";
    return;
  }
  const after = (m: { r: number; c: number }) => m.r > sel.ar || (m.r === sel.ar && m.c > sel.ac);
  let i = dir > 0 ? ms.findIndex(after) : ms.length - 1 - [...ms].reverse().findIndex((m) => m.r < sel.ar || (m.r === sel.ar && m.c < sel.ac));
  if (i < 0 || i >= ms.length) i = dir > 0 ? 0 : ms.length - 1;
  select(ms[i].r, ms[i].c);
  findInfo.textContent = tt("of.findCount", { i: i + 1, n: ms.length });
}
/** the replaced text of a cell that holds no formula, or null when nothing in it matches */
function replacedText(r: number, c: number): string | null {
  const cell = sheet().cells.get(key(r, c));
  if (!cell || cell.f !== undefined || cell.v === null) return null;
  const q = findIn.value;
  if (!q) return null;
  const t = editText(r, c);
  const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), findCase.checked ? "g" : "gi");
  if (!re.test(t)) return null;
  return t.replace(re, () => replIn.value);
}
function replaceOne() {
  const t = replacedText(sel.ar, sel.ac);
  if (t !== null) {
    const r = sel.ar, c = sel.ac;
    apply(() => book.setCell(book.active, r, c, parseInput(t, sheet().cells.get(key(r, c)))));
  }
  findGo(1);
}
function replaceAll() {
  const todo = findCells().map(({ r, c }) => ({ r, c, t: replacedText(r, c) })).filter((x) => x.t !== null);
  if (!todo.length) {
    findInfo.textContent = tt("of.notFound");
    return;
  }
  apply(() => todo.forEach(({ r, c, t }) => book.setCell(book.active, r, c, parseInput(t!, sheet().cells.get(key(r, c))))));
  findInfo.textContent = tt("of.replaced", { n: todo.length });
  toast(tt("of.replaced", { n: todo.length }));
}
function openFind(replace: boolean) {
  if (editing) commitEdit(null);
  findBar.hidden = false;
  findBar.classList.toggle("dx-repl", replace);
  findIn.focus();
  findIn.select();
}
function closeFind() {
  findBar.hidden = true;
  kb.focus();
}
function buildFind(): HTMLElement {
  findIn = h("input", { class: "inp dx-fin", placeholder: tt("of.findPh"), spellcheck: false }) as HTMLInputElement;
  replIn = h("input", { class: "inp dx-fin", placeholder: tt("of.replacePh"), spellcheck: false }) as HTMLInputElement;
  findCase = h("input", { type: "checkbox", onchange: () => findGo(1) }) as HTMLInputElement;
  findInfo = h("span", { class: "dx-finfo" });
  findIn.addEventListener("input", () => {
    const n = findCells().length;
    findInfo.textContent = findIn.value ? (n ? tt("of.findCount", { i: "–", n }) : tt("of.notFound")) : "";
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
  const tbx = (label: string, run: () => void) => h("button", { class: "of-btn of-wide dx-rbtn", onmousedown: (e: MouseEvent) => e.preventDefault(), onclick: run }, label);
  return h(
    "div",
    { class: "dx-find", hidden: true },
    icon("search", 15),
    findIn,
    fb("arrowUp", tt("of.prev") + " (Shift+Enter)", () => findGo(-1)),
    fb("arrowDown", tt("of.next") + " (Enter)", () => findGo(1)),
    findInfo,
    h("label", { class: "dx-check" }, findCase, tt("of.matchCase")),
    h("span", { class: "dx-rpart" }, h("span", { class: "dx-rsep" }), replIn, tbx(tt("of.replace"), replaceOne), tbx(tt("of.replaceAll"), replaceAll)),
    h("span", { class: "of-sp" }),
    fb("x", tt("of.close") + " (Esc)", closeFind),
  );
}

// ------------------------------------------------------------------ files
async function confirmClose(): Promise<boolean> {
  if (!book.dirty) return true;
  const a = await askSave(fileName || tt("sh.untitled"));
  if (a === "cancel") return false;
  if (a === "save") return saveFile();
  return true;
}
async function newBook(tpl?: (b: Book) => void) {
  if (!(await confirmClose())) return;
  book = new Book();
  book.lang = "uk";
  tpl?.(book);
  book.dirty = false;
  filePath = null;
  fileName = "";
  reset();
}
function reset() {
  if (!root) return;
  sel.ar = sel.ac = sel.er = sel.ec = 0;
  nRows = nCols = 0;
  editing = null;
  editor.hidden = true;
  clip = null;
  scroller.scrollTop = scroller.scrollLeft = 0;
  relayout();
  buildTabs();
  refreshBars();
  refreshTitle();
  schedule();
}
async function openDialog() {
  if (!(await confirmClose())) return;
  try {
    const f = await pickFile(tt("sh.filter"), ["xlsx", "xlsm", "csv", "txt", "xls"]);
    if (f) await load(f);
  } catch (e) {
    toast(String(e), "error");
  }
}
async function load(f: Opened) {
  const ext = extOf(f.name);
  const zipped = f.bytes[0] === 0x50 && f.bytes[1] === 0x4b;
  const old = isCfb(f.bytes);
  try {
    book = old ? readXls(f.bytes) : zipped || (ext !== "csv" && ext !== "txt") ? await readXlsx(f.bytes) : readCsv(new TextDecoder(guessEnc(f.bytes)).decode(f.bytes), baseName(f.name));
  } catch (e) {
    return toast(tt("sh.openFailed", { e: String(e) }), "error");
  }
  book.lang = "uk";
  book.dirty = false;
  filePath = ext === "xlsx" && zipped ? f.path : null;
  fileName = ext === "xlsx" && zipped ? f.name : baseName(f.name) + ".xlsx";
  if (old) toast(tt("sh.fromXls"));
  if (ext === "xlsm") toast(tt("sh.noMacros"));
  reset();
}
/** a CSV from an old program may be in Windows-1251 */
function guessEnc(b: Uint8Array): string {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(b);
    return "utf-8";
  } catch {
    return "windows-1251";
  }
}
async function saveFile(): Promise<boolean> {
  if (editing) commitEdit(null);
  if (!filePath) return saveAs();
  try {
    const p = await saveBytes(await writeXlsx(book), fileName, [{ name: "Excel", ext: "xlsx" }], filePath);
    if (p === null) return false;
    book.dirty = false;
    refreshTitle();
    toast(tt("of.saved", { name: fileName }));
    return true;
  } catch (e) {
    toast(String(e), "error");
    return false;
  }
}
async function saveAs(): Promise<boolean> {
  if (editing) commitEdit(null);
  try {
    const name = fileName || `${tt("sh.untitled")}.xlsx`;
    const p = await saveBytes(await writeXlsx(book), name, [{ name: "Excel", ext: "xlsx" }, { name: "CSV", ext: "csv" }]);
    if (p === null) return false;
    if (p && extOf(p) === "csv") {
      await saveBytes(new TextEncoder().encode(writeCsv(book, book.active, getLang() === "en" ? "," : ";", loc().dec)), p, [], p);
      toast(tt("sh.csvOneSheet"));
      return true;
    }
    if (p) {
      filePath = p;
      fileName = p.split(/[\\/]/).pop()!;
    }
    book.dirty = false;
    refreshTitle();
    toast(tt("of.saved", { name: fileName || name }));
    return true;
  } catch (e) {
    toast(String(e), "error");
    return false;
  }
}

/** the printout and the PDF: the selection if it is more than one cell, else the whole sheet; null if empty */
function printout(): string | null {
  if (editing) commitEdit(null);
  const si = book.active;
  const s = sheet();
  const ext = book.extent(si);
  const { r0, c0, r1, c1 } = range();
  // a selection of more than one cell prints alone
  const whole = !(r1 > r0 || c1 > c0);
  const part = r1 > r0 || c1 > c0 ? { r0, c0, r1: Math.min(r1, ext.rows - 1), c1: Math.min(c1, ext.cols - 1) } : { r0: 0, c0: 0, r1: ext.rows - 1, c1: ext.cols - 1 };
  if (part.r1 < part.r0) {
    toast(tt("sh.nothingToPrint"));
    return null;
  }
  return sheetsHtml([sheetPage(si, part, whole, !!s.landscape)], !!s.landscape, fileName || tt("sh.untitled"));
}
/** one sheet's cells (and its charts when it prints whole) as a table that fits the page's width */
function sheetPage(si: number, part: { r0: number; c0: number; r1: number; c1: number }, whole: boolean, landscape: boolean): string {
  const s = book.sheets[si];
  cfAt = cfPrepare(book, si);
  const bcss = (b?: Border) => (b ? `${b.style === "medium" ? 2 : b.style === "thick" ? 3 : b.style === "double" ? 3 : 1}px ${b.style === "double" ? "double" : b.style === "dashed" ? "dashed" : b.style === "dotted" || b.style === "hair" ? "dotted" : "solid"} ${b.color ?? "#000"}` : "");
  let width = 0;
  const cols: string[] = [];
  for (let c = part.c0; c <= part.c1; c++) {
    const w = book.colWidth(si, c);
    width += w;
    cols.push(`<col style="width:${w}px">`);
  }
  let rows = "";
  for (let r = part.r0; r <= part.r1; r++) {
    const rh = book.rowHeight(si, r);
    if (!rh) continue;
    rows += `<tr style="height:${rh}px">`;
    for (let c = part.c0; c <= part.c1; c++) {
      const m = book.mergeAt(si, r, c);
      if (m && (m.r0 !== r || m.c0 !== c)) continue;
      if (!book.colWidth(si, c)) continue;
      const d = display(si, r, c);
      const cf = cfAt(r, c);
      const st = cf?.look?.b ? { ...d.st, b: true } : d.st;
      const isNum = typeof d.v === "number";
      const fill = cf?.look?.fill ?? cf?.scale ?? st.fill;
      const bar = cf?.bar ? `background-image:linear-gradient(90deg, ${cf.bar.color} ${Math.round(cf.bar.frac * 100)}%, transparent ${Math.round(cf.bar.frac * 100)}%)` : "";
      const css = [
        `text-align:${st.h ?? (isNum ? "right" : "left")}`,
        `vertical-align:${st.v === "middle" ? "middle" : st.v ?? "bottom"}`,
        st.b ? "font-weight:bold" : "",
        st.i ? "font-style:italic" : "",
        st.u || st.s ? `text-decoration:${st.u ? "underline" : ""} ${st.s ? "line-through" : ""}` : "",
        st.size ? `font-size:${st.size}pt` : "",
        st.font ? `font-family:'${st.font}'` : "",
        cf?.look?.color ?? d.color ?? st.color ? `color:${cf?.look?.color ?? d.color ?? st.color}` : "",
        fill ? `background-color:${fill}` : "",
        bar,
        st.wrap ? "white-space:pre-wrap" : "white-space:nowrap",
        st.bt ? `border-top:${bcss(st.bt)}` : "",
        st.bb ? `border-bottom:${bcss(st.bb)}` : "",
        st.bl ? `border-left:${bcss(st.bl)}` : "",
        st.br ? `border-right:${bcss(st.br)}` : "",
      ].filter(Boolean).join(";");
      rows += `<td${m ? ` rowspan="${m.r1 - m.r0 + 1}" colspan="${m.c1 - m.c0 + 1}"` : ""} style="${css}">${esc(d.text)}</td>`;
    }
    rows += "</tr>";
  }
  const pageW = landscape ? 277 : 190; // mm inside the margins
  const pagePx = (pageW / 25.4) * 96;
  const scale = width > pagePx ? pagePx / width : 1;
  return `<table style="width:${width}px;zoom:${scale}">${cols.join("")}${rows}</table>${whole && s.charts?.length ? `<div class="charts" style="zoom:${scale}">${s.charts.map((ch) => chartSvg(ch, chartData(book, si, ch, cellText), ch.w, ch.h)).join("")}</div>` : ""}`;
}
const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;");
/** pages of sheets, each starting on a page of its own */
function sheetsHtml(pages: string[], landscape: boolean, title: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>
@page { size: A4 ${landscape ? "landscape" : "portrait"}; margin: 10mm; }
body { margin: 0; font: ${book.defaultSize}pt '${book.defaultFont}', Calibri, Arial, sans-serif; }
table { border-collapse: collapse; table-layout: fixed; }
td { padding: 1px 3px; overflow: hidden; }
section + section { break-before: page; }
.charts { margin-top: 12px; }
.charts svg { display: block; margin: 0 0 12px; break-inside: avoid; border: 1px solid #d0d3d8; }
* { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
</style></head><body>${pages.map((p) => `<section>${p}</section>`).join("")}</body></html>`;
}
/**
 * For the Converter: every sheet of a workbook that has something in it, as one printout in the first one's page
 * orientation (null: all empty). The open workbook is put aside for the moment it takes and put back.
 */
export function bookPrintout(b: Book, title: string): { html: string; landscape: boolean } | null {
  const keep = { book, editing, active: b.active, cfAt };
  book = b;
  editing = null;
  b.lang = "uk";
  try {
    const used = b.sheets.map((_, si) => si).filter((si) => b.extent(si).rows > 0 && b.extent(si).cols > 0);
    if (!used.length) return null;
    const landscape = !!b.sheets[used[0]].landscape;
    const pages = used.map((si) => {
      const e = b.extent(si);
      return sheetPage(si, { r0: 0, c0: 0, r1: e.rows - 1, c1: e.cols - 1 }, true, landscape);
    });
    return { html: sheetsHtml(pages, landscape, title), landscape };
  } finally {
    b.active = keep.active;
    book = keep.book;
    editing = keep.editing;
    cfAt = keep.cfAt;
  }
}
function print() {
  const html = printout();
  if (html) printHtml(html);
}
async function pdf() {
  const html = printout();
  if (!html) return;
  const port = !sheet().landscape;
  try {
    const p = await savePdf(html, `${baseName(fileName || tt("sh.untitled"))}.pdf`, port ? 595.3 : 841.9, port ? 841.9 : 595.3);
    if (p) toast(tt("of.pdfDone"));
  } catch (e) {
    toast(String(e), "error");
  }
}

// ------------------------------------------------------------------ the program's window
export function buildSheets(): HTMLElement {
  book.lang = "uk";
  book.dirty = false;
  titleEl = h("span", { class: "of-title" });
  fontSel = h("select", { class: "of-sel of-font", title: tt("of.font"), onchange: () => setStyle((s) => ({ ...s, font: fontSel.value === book.defaultFont ? undefined : fontSel.value })) }, ...FONTS.map((f) => h("option", { value: f }, f))) as HTMLSelectElement;
  sizeSel = h("select", { class: "of-sel of-size", title: tt("of.size"), onchange: () => setStyle((s) => ({ ...s, size: +sizeSel.value === book.defaultSize ? undefined : +sizeSel.value })) }, ...SIZES.map((n) => h("option", { value: String(n) }, String(n)))) as HTMLSelectElement;
  fmtSel = h(
    "select",
    {
      class: "of-sel of-fmt",
      title: tt("sh.numFmt"),
      onchange: () => {
        if (fmtSel.value === "custom") {
          const cur = book.style(sheet().cells.get(key(sel.ar, sel.ac))?.st).fmt ?? "General";
          const f = prompt(tt("sh.customFmt"), cur);
          if (f) setStyle((s) => ({ ...s, fmt: f === "General" ? undefined : f }));
          else refreshBars();
          return;
        }
        setStyle((s) => ({ ...s, fmt: fmtSel.value || undefined }));
      },
    },
    ...FORMATS.map(([f, k]) => h("option", { value: f }, tt(k as any))),
    h("option", { value: "custom" }, tt("sh.fmt.custom")),
  ) as HTMLSelectElement;
  const decimals = (d: number) => {
    const st = book.style(sheet().cells.get(key(sel.ar, sel.ac))?.st);
    const cur = st.fmt ?? "";
    const m = /0(\.0*)?/.exec(cur);
    const places = m?.[1] ? m[1].length - 1 : 0;
    const want = Math.max(0, places + d);
    const base = cur && m ? cur : "0";
    const fmt = base.replace(/0(\.0*)?/, want ? "0." + "0".repeat(want) : "0");
    setStyle((s) => ({ ...s, fmt }));
  };
  const borderMenu = (e: MouseEvent) =>
    showMenu(e.clientX, e.clientY, [
      { label: tt("sh.bAll"), run: () => setBorders("all") },
      { label: tt("sh.bOuter"), run: () => setBorders("outer") },
      { label: tt("sh.bThick"), run: () => setBorders("thick") },
      { label: tt("sh.bBottom"), run: () => setBorders("bottom") },
      { label: tt("sh.bTop"), run: () => setBorders("top") },
      { label: tt("sh.bDouble"), run: () => setBorders("double") },
      { label: tt("sh.bNone"), run: () => setBorders("none") },
    ]);
  const nb = (cls: string, title: string, run: () => void, ...kids: (Node | string)[]) => h("button", { class: `of-btn ${cls}`, title, onmousedown: (e: MouseEvent) => e.preventDefault(), onclick: run }, ...kids);
  const menuAt = (items: () => MenuItem[]) => (e: MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    showMenu(r.left, r.bottom + 2, items());
  };
  const hAlign = (a: "left" | "center" | "right") => setStyle((s) => ({ ...s, h: s.h === a ? undefined : a }));
  const vAlign = (a: "top" | "middle" | "bottom") => setStyle((s) => ({ ...s, v: s.v === a ? undefined : a }));
  const fileItems = (): MenuItem[] => [
    { label: tt("of.new"), sub: () => [{ label: tt("sh.newBlank"), run: () => void newBook() }, { sep: true }, ...SHEET_TEMPLATES.map((t) => ({ label: tt(t.key), run: () => void newBook(t.make) }))] },
    { label: tt("of.open"), shortcut: "Ctrl+O", run: () => void openDialog() },
    { sep: true },
    { label: tt("of.save"), shortcut: "Ctrl+S", run: () => void saveFile() },
    { label: tt("of.saveAs"), shortcut: "Ctrl+Shift+S", run: () => void saveAs() },
    { label: tt("of.pdf"), run: () => void pdf() },
    { sep: true },
    { label: tt("of.print"), shortcut: "Ctrl+P", run: print },
  ];
  const freezeItems = (): MenuItem[] => [
    { label: tt("sh.freezeHere"), run: () => apply(() => (sheet().freeze = { r: sel.ar, c: sel.ac })) },
    { label: tt("sh.freezeRow"), run: () => apply(() => (sheet().freeze = { r: 1, c: 0 })) },
    { label: tt("sh.freezeCol"), run: () => apply(() => (sheet().freeze = { r: 0, c: 1 })) },
    { label: tt("sh.unfreeze"), run: () => apply(() => (sheet().freeze = { r: 0, c: 0 })) },
  ];
  const clearItems = (): MenuItem[] => [
    { label: tt("sh.clearValues"), shortcut: "Del", run: () => clearRange("values") },
    { label: tt("sh.clearFormats"), run: () => clearRange("formats") },
    { label: tt("sh.clearAll"), run: () => clearRange("all") },
  ];
  const orient = () => {
    apply(() => (sheet().landscape = !sheet().landscape));
    toast(sheet().landscape ? tt("sh.landscape") : tt("sh.portrait"));
  };
  const quick = h("div", { class: "rb-quick" },
    tb("qsave", "save", tt("of.save") + " (Ctrl+S)", () => void saveFile()),
    tb("undo", "undo", tt("of.undo") + " (Ctrl+Z)", undo),
    tb("redo", "redo", tt("of.redo") + " (Ctrl+Y)", redo),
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
            [tb("cut", "razor", tt("of.cut") + " (Ctrl+X)", () => (kb.focus(), document.execCommand("cut"))), tb("copy", "copy", tt("of.copy") + " (Ctrl+C)", () => (kb.focus(), document.execCommand("copy")))],
            [tb("undo2", "undo", tt("of.undo") + " (Ctrl+Z)", undo), tb("redo2", "redo", tt("of.redo") + " (Ctrl+Y)", redo)],
          )] },
          { label: tt("rb.gFont"), items: [rows(
            [fontSel, sizeSel],
            [
              tb("b", "bold", tt("of.bold") + " (Ctrl+B)", () => toggle("b")),
              tb("i", "italic", tt("of.italic") + " (Ctrl+I)", () => toggle("i")),
              tb("u", "underline", tt("of.underline") + " (Ctrl+U)", () => toggle("u")),
              tb("s", "strike", tt("of.strike"), () => toggle("s")),
              h("button", { class: "of-btn", title: tt("sh.borders"), onmousedown: (e: MouseEvent) => e.preventDefault(), onclick: borderMenu }, icon("grid", 15), icon("chevronDown", 11)),
              colorBtn("bucket", tt("sh.fill"), () => book.style(sheet().cells.get(key(sel.ar, sel.ac))?.st).fill, (c) => setStyle((s) => ({ ...s, fill: c })), "#ffff00"),
              colorBtn("baseline", tt("of.textColor"), () => book.style(sheet().cells.get(key(sel.ar, sel.ac))?.st).color, (c) => setStyle((s) => ({ ...s, color: c })), "#c00000"),
            ],
          )] },
          { label: tt("rb.gAlign"), items: [rows(
            [tb("vtop", "vTop", tt("of.top"), () => vAlign("top")), tb("vmiddle", "vMid", tt("of.middle"), () => vAlign("middle")), tb("vbottom", "vBot", tt("of.bottom"), () => vAlign("bottom")), tb("wrap", "wrap", tt("sh.wrap"), () => setStyle((s) => ({ ...s, wrap: !s.wrap || undefined, v: !s.wrap ? s.v ?? "top" : s.v })))],
            [tb("hleft", "alignLeft", tt("of.alignLeft"), () => hAlign("left")), tb("hcenter", "alignCenter", tt("of.alignCenter"), () => hAlign("center")), tb("hright", "alignRight", tt("of.alignRight"), () => hAlign("right")), tb("merge", "cellMerge", tt("sh.merge"), mergeToggle)],
          )] },
          { label: tt("rb.gNumber"), items: [rows(
            [fmtSel],
            [
              nb("of-txt", tt("sh.currency"), () => setStyle((s) => ({ ...s, fmt: '#,##0.00\\ "грн."' })), "₴"),
              tb("pct", "percent", tt("sh.percent"), () => setStyle((s) => ({ ...s, fmt: "0%" }))),
              nb("of-txt", tt("sh.decMore"), () => decimals(1), ",00+"),
              nb("of-txt", tt("sh.decLess"), () => decimals(-1), ",0−"),
            ],
          )] },
          { label: tt("rb.gStyles"), items: [bigMenu("palette", tt("sh.cf"), tt("sh.cfHint"), cfItems)] },
          { label: tt("rb.gCells"), items: [
            big("insRow", tt("sh.insRow"), tt("sh.insRowAbove"), () => insertRows(true)),
            big("insCol", tt("sh.insCol"), tt("sh.insColLeft"), () => insertCols(true)),
            rows([nb("of-wide", tt("sh.delRows"), deleteRows, icon("trash", 15), tt("sh.delRows"))], [nb("of-wide", tt("sh.delCols"), deleteCols, icon("trash", 15), tt("sh.delCols"))]),
          ] },
          { label: tt("rb.gEdit"), items: [
            big("sigma", tt("sh.sum"), tt("sh.autosum"), autoSum),
            big("filter", tt("sh.filter"), tt("sh.filterHint") + " (Ctrl+Shift+L)", toggleFilter),
            rows(
              [nb("of-wide", tt("sh.sortAsc"), () => sortRange(1), icon("sortAz", 15), "А→Я"), nb("of-wide", tt("of.find") + " (Ctrl+F)", () => openFind(false), icon("search", 15), tt("of.find"))],
              [nb("of-wide", tt("sh.sortDesc"), () => sortRange(-1), icon("sortZa", 15), "Я→А"), h("button", { class: "of-btn of-wide", title: tt("sh.clearAll"), onmousedown: (e: MouseEvent) => e.preventDefault(), onclick: menuAt(clearItems) }, icon("eraser", 15), tt("sh.clearAll"), icon("chevronDown", 11))],
            ),
          ] },
        ],
      },
      {
        id: "insert",
        label: tt("rb.insert"),
        groups: [
          { label: tt("rb.gCells"), items: [
            big("insRow", tt("sh.insRow"), tt("sh.insRowAbove"), () => insertRows(true)),
            big("insCol", tt("sh.insCol"), tt("sh.insColLeft"), () => insertCols(true)),
          ] },
          { label: tt("rb.gCharts"), items: CHART_KINDS.map(([k, ic, l]) => big(ic, tt(l), tt("sh.chartHint"), () => insertChart(k))) },
          { label: tt("rb.gFunc"), items: [
            big("fn", tt("sh.function"), tt("sh.fnHelp"), () => fnHelp()),
            big("sigma", tt("sh.sum"), tt("sh.autosum"), autoSum),
            big("caseSm", tt("sh.wordsShort"), tt("sh.wordsHint"), amountInWords),
          ] },
        ],
      },
      {
        id: "layout",
        label: tt("rb.layout"),
        groups: [
          { label: tt("rb.gPage"), items: [big("rectH", tt("dx.orient"), tt("sh.orient"), orient)] },
          { label: tt("rb.gPrint"), items: [big("printer", tt("of.print"), tt("of.print") + " (Ctrl+P)", print), big("fileDown", "PDF", tt("of.pdf"), () => void pdf())] },
        ],
      },
      {
        id: "data",
        label: tt("rb.data"),
        groups: [
          { label: tt("rb.gSort"), items: [
            big("sortAz", "А → Я", tt("sh.sortAsc"), () => sortRange(1)),
            big("sortZa", "Я → А", tt("sh.sortDesc"), () => sortRange(-1)),
            big("filter", tt("sh.filter"), tt("sh.filterHint") + " (Ctrl+Shift+L)", toggleFilter),
            big("listFilter", tt("sh.filterClear"), tt("sh.filterClear"), clearFilter),
          ] },
          { label: tt("rb.gEdit"), items: [big("search", tt("of.find"), tt("of.find") + " (Ctrl+F)", () => openFind(false)), big("patch", tt("of.replace"), tt("of.replace") + " (Ctrl+H)", () => openFind(true))] },
        ],
      },
      {
        id: "view",
        label: tt("rb.view"),
        groups: [
          { label: tt("rb.gZoom"), items: [
            big("zoomIn", "100%", "100%", () => zoomBy(1 / z)),
            rows([tb("zin", "plus", tt("of.zoomIn") + " (Ctrl+wheel)", () => zoomBy(1.1))], [tb("zout", "line", tt("of.zoomOut") + " (Ctrl+wheel)", () => zoomBy(1 / 1.1))]),
          ] },
          { label: tt("rb.gShowView"), items: [big("grid", tt("sh.gridlines"), tt("sh.gridlines"), () => {
            gridOn = !gridOn;
            toolBtns.get("gridBig")?.classList.toggle("on", gridOn);
            schedule();
          })] },
          { label: tt("rb.gWindow"), items: [bigMenu("freeze", tt("sh.freeze"), tt("sh.freeze"), freezeItems)] },
        ],
      },
    ],
  }).el;
  const gridBig = bar.querySelector<HTMLButtonElement>('.rb-big[title="' + tt("sh.gridlines") + '"]');
  if (gridBig) {
    gridBig.classList.add("on");
    toolBtns.set("gridBig", gridBig);
  }
  findBar = buildFind();
  nameBox = h("input", { class: "inp sh-name", spellcheck: false, title: tt("sh.nameBox") }) as HTMLInputElement;
  nameBox.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") {
      const [a, b] = nameBox.value.trim().split(":").map(parseCell);
      if (a) {
        select(a.r, a.c);
        if (b) select(b.r, b.c, true);
      }
      kb.focus();
    } else if (e.key === "Escape") {
      refreshBars();
      kb.focus();
    }
  });
  fxIn = h("input", { class: "inp sh-fx", spellcheck: false, list: "sh-fns" }) as HTMLInputElement;
  fxIn.addEventListener("focus", () => {
    if (!editing) {
      editSheet = book.active;
      startEdit(null, true);
    }
  });
  fxIn.addEventListener("input", () => {
    pointRef = null;
    if (editing && !editor.hidden) editor.value = fxIn.value;
    schedule();
  });
  fxIn.addEventListener("keydown", onEditorKey);
  const fns = h("datalist", { id: "sh-fns" }, ...FUNCTION_NAMES.map((n) => h("option", { value: `=${n}(` })));
  const fbar = h("div", { class: "sh-fbar" }, nameBox, h("button", { class: "of-btn of-txt sh-fxlbl", title: tt("sh.fnHelp"), onclick: () => fnHelp() }, "fx"), fxIn, fns);
  cv = h("canvas", { class: "sh-cv" }) as HTMLCanvasElement;
  g = cv.getContext("2d")!;
  spacer = h("div", { class: "sh-spacer" });
  scroller = h("div", { class: "sh-scroll" }, spacer);
  editor = h("textarea", { class: "sh-editor", spellcheck: false, hidden: true, rows: 1 }) as HTMLTextAreaElement;
  editor.addEventListener("keydown", onEditorKey);
  editor.addEventListener("input", () => {
    pointRef = null;
    fxIn.value = editor.value;
    placeEditor();
    schedule();
  });
  // keys and the clipboard reach the grid through a hidden field that keeps the focus
  kb = h("textarea", { class: "sh-kb", "aria-label": tt("sh.grid"), spellcheck: false }) as HTMLTextAreaElement;
  kb.addEventListener("keydown", onKey);
  kb.addEventListener("input", () => {
    const t = kb.value;
    kb.value = "";
    if (!t || editing) return;
    editSheet = book.active;
    startEdit(t);
  });
  kb.addEventListener("copy", (e) => copy(false, e));
  kb.addEventListener("cut", (e) => copy(true, e));
  kb.addEventListener("paste", paste);
  chartLayer = h("div", { class: "sh-charts" });
  chartLayer.addEventListener("wheel", (e) => {
    if (e.ctrlKey) return;
    scroller.scrollBy(e.deltaX, e.deltaY);
  }, { passive: true });
  view = h("div", { class: "sh-view" }, cv, scroller, chartLayer, editor, kb);
  scroller.addEventListener("scroll", () => schedule());
  scroller.addEventListener("mousedown", (e) => {
    onDown(e);
    if (!editing) setTimeout(() => kb.focus(), 0);
  });
  scroller.addEventListener("wheel", (e) => {
    if (e.ctrlKey) {
      e.preventDefault();
      zoomBy(e.deltaY < 0 ? 1.1 : 1 / 1.1);
    }
  }, { passive: false });
  scroller.addEventListener("contextmenu", (e) => e.preventDefault());
  window.addEventListener("mousemove", (e) => shown && onMove(e));
  window.addEventListener("mouseup", () => shown && onUp());
  new ResizeObserver(() => {
    if (!shown) return;
    relayout();
    schedule();
  }).observe(view);
  tabsEl = h("div", { class: "sh-tabs" });
  statusEl = h("div", { class: "sh-status" });
  root = h("div", { class: "office sheets", hidden: true, style: "--tint: #20a565" }, bar, findBar, fbar, view, h("div", { class: "sh-foot" }, tabsEl, statusEl));
  relayout();
  buildTabs();
  refreshBars();
  refreshTitle();
  return root;
}
function fnHelp() {
  showMenu(fxIn.getBoundingClientRect().left, fxIn.getBoundingClientRect().bottom, ["SUM", "AVERAGE", "IF", "ROUND", "SUMIF", "VLOOKUP", "COUNTIF", "TODAY", "SUMWORDS"].map((n) => ({
    label: n,
    hint: tt(`sh.fn.${n}` as any),
    run: () => {
      if (!editing) {
        editSheet = book.active;
        startEdit(`=${n}(`);
      } else {
        editor.value += `${n}(`;
        fxIn.value = editor.value;
      }
    },
  })) as MenuItem[]);
}

export function showSheets(v: boolean) {
  if (!root || shown === v) return;
  shown = v;
  root.hidden = !v;
  if (v) {
    relayout();
    refreshBars();
    refreshTitle();
    schedule();
    setTimeout(() => kb.focus(), 0);
  } else if (editing) commitEdit(null);
}

/** files dropped on the program: the first workbook opens */
export async function sheetsDrop(paths: string[]) {
  const p = paths.find((x) => ["xlsx", "xlsm", "csv", "xls"].includes(extOf(x)));
  if (!p || !(await confirmClose())) return;
  try {
    await load(await readPath(p));
  } catch (e) {
    toast(String(e), "error");
  }
}
export function sheetsDirty() {
  return book.dirty;
}
void E;
export const sheetsConfirmClose = () => confirmClose();

// ------------------------------------------------------------------ for a neural network (src/mcp)
const toPathX = (path: string, ext: string) => (new RegExp(`\\.${ext}$`, "i").test(path) ? path : `${path}.${ext}`);
function sheetOf(name?: string): number {
  if (name === undefined || name === "") return book.active;
  const i = book.sheetIndex(name);
  if (i < 0) throw new Error(`no sheet "${name}"; there are ${JSON.stringify(book.sheets.map((x) => x.name))}`);
  return i;
}
function rangeOf(a1: string | undefined, si: number) {
  if (!a1) {
    const e = book.extent(si);
    return { r0: 0, c0: 0, r1: Math.max(0, e.rows - 1), c1: Math.max(0, e.cols - 1) };
  }
  const [a, b] = a1.split(":");
  const p = parseCell(a), q = b ? parseCell(b) : p;
  if (!p || !q) throw new Error(`not a cell or range: ${a1} (like B2 or A1:D20)`);
  return { r0: Math.min(p.r, q.r), c0: Math.min(p.c, q.c), r1: Math.max(p.r, q.r), c1: Math.max(p.c, q.c) };
}
/** what the MCP tools do in Spreadsheets; the program is built and shown before any of it is called */
export const sheetsMcp = {
  info: () => ({
    file: fileName || null,
    path: filePath,
    unsaved: book.dirty,
    sheets: book.sheets.map((x, i) => ({ name: x.name, active: i === book.active, hidden: !!x.hidden, used: (() => { const e = book.extent(i); return e.rows ? `A1:${cellName(e.rows - 1, e.cols - 1)}` : null; })(), charts: x.charts?.length ?? 0 })),
    selection: (() => { const r = range(); return r.r0 === r.r1 && r.c0 === r.c1 ? cellName(r.r0, r.c0) : `${cellName(r.r0, r.c0)}:${cellName(r.r1, r.c1)}`; })(),
    templates: SHEET_TEMPLATES.map((t) => t.key.replace("sh.tpl.", "")),
  }),
  /** rows of cells: what each shows, and its formula where it has one; at most 2000 cells */
  read(a1?: string, sheetName?: string) {
    if (editing) commitEdit(null);
    const si = sheetOf(sheetName);
    const { r0, c0, r1, c1 } = rangeOf(a1, si);
    if ((r1 - r0 + 1) * (c1 - c0 + 1) > 2000) throw new Error("more than 2000 cells: read a smaller range");
    const rowsOut: { row: number; cells: Record<string, { shows: string; value: unknown; formula?: string }> }[] = [];
    for (let r = r0; r <= r1; r++) {
      const cells: Record<string, { shows: string; value: unknown; formula?: string }> = {};
      for (let c = c0; c <= c1; c++) {
        const cell = book.sheets[si].cells.get(key(r, c));
        if (!cell) continue;
        const d = display(si, r, c);
        const v = d.v instanceof FErr ? d.v.code : d.v;
        cells[cellName(r, c)] = cell.f !== undefined ? { shows: d.text, value: v, formula: "=" + cell.f } : { shows: d.text, value: v };
      }
      if (Object.keys(cells).length) rowsOut.push({ row: r + 1, cells });
    }
    return { sheet: book.sheets[si].name, range: `${cellName(r0, c0)}:${cellName(r1, c1)}`, rows: rowsOut };
  },
  /** values from a top-left cell: rows of numbers, true/false, null (empty) or text; text that starts with = is a formula */
  write(at: string, values: unknown[][], sheetName?: string) {
    if (editing) commitEdit(null);
    const si = sheetOf(sheetName);
    const p = parseCell(at);
    if (!p) throw new Error(`not a cell: ${at}`);
    if (!Array.isArray(values) || !values.every(Array.isArray)) throw new Error("values must be rows: [[1, 2], [3, 4]]");
    let n = 0;
    apply(() => {
      values.forEach((row, dr) =>
        row.forEach((v, dc) => {
          const r = p.r + dr, c = p.c + dc;
          const old = book.sheets[si].cells.get(key(r, c));
          let cell: Cell | null;
          if (v === null || v === undefined || v === "") cell = old?.st ? { v: null, st: old.st } : null;
          else if (typeof v === "number" || typeof v === "boolean") cell = { v, st: old?.st };
          else cell = parseInput(String(v), old);
          book.setCell(si, r, c, cell);
          n++;
        }),
      );
    });
    return { sheet: book.sheets[si].name, cells: n, range: `${cellName(p.r, p.c)}:${cellName(p.r + values.length - 1, p.c + Math.max(1, ...values.map((r) => r.length)) - 1)}` };
  },
  select(a1: string, sheetName?: string) {
    const si = sheetOf(sheetName);
    if (si !== book.active) switchSheet(si);
    const { r0, c0, r1, c1 } = rangeOf(a1, si);
    select(r0, c0);
    if (r1 !== r0 || c1 !== c0) select(r1, c1, true);
  },
  addSheet(name?: string) {
    addSheet();
    if (name) apply(() => book.renameSheet(book.active, name));
    buildTabs();
    return book.sheets[book.active].name;
  },
  renameSheet(from: string, to: string) {
    const i = sheetOf(from);
    if (book.sheetIndex(to) >= 0) throw new Error(`there is a sheet "${to}" already`);
    apply(() => book.renameSheet(i, to));
    buildTabs();
  },
  switchSheet: (name: string) => switchSheet(sheetOf(name)),
  newBook: (template?: string) => {
    const t = template ? SHEET_TEMPLATES.find((x) => x.key === `sh.tpl.${template}`) : undefined;
    if (template && !t) throw new Error(`no template "${template}"`);
    return newBook(t?.make);
  },
  async open(path: string): Promise<boolean> {
    if (!(await confirmClose())) return false;
    await load(await readPath(path));
    return true;
  },
  async save(path?: string): Promise<boolean> {
    if (editing) commitEdit(null);
    if (path && /\.csv$/i.test(path)) {
      await saveBytes(new TextEncoder().encode(writeCsv(book, book.active, getLang() === "en" ? "," : ";", loc().dec)), path, [], path);
      return true;
    }
    if (path) {
      filePath = toPathX(path, "xlsx");
      fileName = filePath.split(/[\\/]/).pop()!;
    }
    return filePath ? saveFile() : false;
  },
  async pdf(path: string): Promise<boolean> {
    const html = printout();
    if (!html) throw new Error("the sheet is empty");
    const p = await savePdf(html, "", 595.3, 841.9, toPathX(path, "pdf"));
    return p !== null;
  },
};
