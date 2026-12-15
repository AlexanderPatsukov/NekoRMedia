// Excel workbooks (.xlsx) in and out, and CSV: values, formulas, the cell look (fonts, fills, borders, number
// formats, alignment), column widths, row heights, merged cells, frozen panes.
import { Book, key, keyC, keyR, newSheet, DEF_FONT, DEF_SIZE, type Border, type BorderStyle, type Cell, type CellStyle, type CfLook, type CfRule, type Chart, type ChartKind, type CondFmt, type Rect, type Sheet } from "./book";
import { CHART_COLORS, chartData, chartLayout } from "./sheetx";
import { cellName, colName, E, FErr, parseCell, shiftFormula, toNumber, type Val } from "./formula";
import { BUILTIN_FMT, isDateFormat } from "./numfmt";
import { findAll, kid, kids, onOff, parseXml, path, textOf, type XNode } from "./xml";
import { unzip, utf8, xmlEsc, zip } from "./zip";

// ------------------------------------------------------------------ colours
const INDEXED = [
  "000000", "FFFFFF", "FF0000", "00FF00", "0000FF", "FFFF00", "FF00FF", "00FFFF", "000000", "FFFFFF", "FF0000", "00FF00", "0000FF", "FFFF00", "FF00FF", "00FFFF",
  "800000", "008000", "000080", "808000", "800080", "008080", "C0C0C0", "808080", "9999FF", "993366", "FFFFCC", "CCFFFF", "660066", "FF8080", "0066CC", "CCCCFF",
  "000080", "FF00FF", "FFFF00", "00FFFF", "800080", "800000", "008080", "0000FF", "00CCFF", "CCFFFF", "CCFFCC", "FFFF99", "99CCFF", "FF99CC", "CC99FF", "FFCC99",
  "3366FF", "33CCCC", "99CC00", "FFCC00", "FF9900", "FF6600", "666699", "969696", "003366", "339966", "003300", "333300", "993300", "993366", "333399", "333333",
];
function tint(hex: string, t: number): string {
  if (!t) return hex;
  const r = parseInt(hex.slice(0, 2), 16) / 255, g = parseInt(hex.slice(2, 4), 16) / 255, b = parseInt(hex.slice(4, 6), 16) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  let h = 0, s = 0, l = (mx + mn) / 2;
  if (mx !== mn) {
    const d = mx - mn;
    s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
    h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h /= 6;
  }
  l = t < 0 ? l * (1 + t) : l * (1 - t) + t;
  const hue = (p: number, q: number, x: number) => {
    if (x < 0) x += 1;
    if (x > 1) x -= 1;
    if (x < 1 / 6) return p + (q - p) * 6 * x;
    if (x < 1 / 2) return q;
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
    return p;
  };
  let R = l, G = l, B = l;
  if (s) {
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
    R = hue(p, q, h + 1 / 3);
    G = hue(p, q, h);
    B = hue(p, q, h - 1 / 3);
  }
  const x = (v: number) => Math.round(v * 255).toString(16).padStart(2, "0").toUpperCase();
  return x(R) + x(G) + x(B);
}
function color(n: XNode | undefined, theme: string[]): string | undefined {
  if (!n) return undefined;
  let hex: string | undefined;
  if (n.a.rgb) hex = n.a.rgb.slice(-6);
  else if (n.a.theme !== undefined) hex = theme[+n.a.theme];
  else if (n.a.indexed !== undefined) {
    const i = +n.a.indexed;
    if (i === 64 || i === 65) return undefined;
    hex = INDEXED[i];
  }
  if (!hex) return undefined;
  return "#" + tint(hex.toUpperCase(), n.a.tint ? +n.a.tint : 0);
}
function themeColors(x: string): string[] {
  const out: string[] = [];
  if (!x) return ["FFFFFF", "000000", "E7E6E6", "44546A", "4472C4", "ED7D31", "A5A5A5", "FFC000", "5B9BD5", "70AD47", "0563C1", "954F72"];
  const scheme = findAll(parseXml(x), "clrScheme")[0];
  const get = (nm: string) => {
    const el = kid(scheme, nm);
    const c = el && (kid(el, "srgbClr")?.a.val ?? kid(el, "sysClr")?.a.lastClr);
    return c ?? "000000";
  };
  // Excel's order puts the light colour first
  for (const nm of ["lt1", "dk1", "lt2", "dk2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6", "hlink", "folHlink"]) out.push(get(nm));
  return out;
}

// ------------------------------------------------------------------ reading
const BORDER_STYLES: Record<string, BorderStyle> = {
  thin: "thin", medium: "medium", thick: "thick", double: "double", dashed: "dashed", dotted: "dotted", hair: "hair",
  mediumDashed: "dashed", dashDot: "dashed", mediumDashDot: "dashed", dashDotDot: "dotted", mediumDashDotDot: "dotted", slantDashDot: "dashed",
};
const resolve = (base: string, target: string) => {
  if (target.startsWith("/")) return target.slice(1);
  const parts = (base + target).split("/");
  const out: string[] = [];
  for (const p of parts) {
    if (p === "..") out.pop();
    else if (p !== ".") out.push(p);
  }
  return out.join("/");
};
export function rels(files: Map<string, Uint8Array>, part: string): Map<string, { target: string; type: string; mode?: string }> {
  const dir = part.slice(0, part.lastIndexOf("/") + 1);
  const relPath = `${dir}_rels/${part.slice(dir.length)}.rels`;
  const m = new Map<string, { target: string; type: string; mode?: string }>();
  const x = utf8(files.get(relPath));
  if (!x) return m;
  for (const r of kids(parseXml(x), "Relationship")) m.set(r.a.Id, { target: r.a.TargetMode === "External" ? r.a.Target : resolve(dir, r.a.Target), type: r.a.Type, mode: r.a.TargetMode });
  return m;
}

const colPx = (w: number) => Math.round(w * 7 + 5);
const ptPx = (pt: number) => Math.round((pt * 96) / 72);

export async function readXlsx(data: ArrayBuffer | Uint8Array): Promise<Book> {
  const files = await unzip(data);
  const wbPath = "xl/workbook.xml";
  const wb = parseXml(utf8(files.get(wbPath)));
  if (!files.has(wbPath)) throw new Error("not an Excel workbook");
  const wrels = rels(files, wbPath);
  const theme = themeColors(utf8(files.get([...wrels.values()].find((r) => r.type.endsWith("/theme"))?.target ?? "xl/theme/theme1.xml")));
  // shared strings
  const sst: string[] = [];
  const sstPath = [...wrels.values()].find((r) => r.type.endsWith("/sharedStrings"))?.target ?? "xl/sharedStrings.xml";
  const sx = utf8(files.get(sstPath));
  if (sx) for (const si of kids(parseXml(sx), "si")) {
    // phonetic runs (rPh) are not part of the text
    let s = "";
    for (const ch of kids(si)) if (ch.n === "t") s += textOf(ch);
    else if (ch.n === "r") s += textOf(kid(ch, "t"));
    sst.push(s);
  }
  const book = new Book([]);
  // styles
  const stx = utf8(files.get([...wrels.values()].find((r) => r.type.endsWith("/styles"))?.target ?? "xl/styles.xml"));
  const xfStyle: number[] = [];
  let dxfs: CfLook[] = [];
  if (stx) {
    const st = parseXml(stx);
    dxfs = kids(kid(st, "dxfs"), "dxf").map((d) => {
      const pf = path(d, "fill", "patternFill");
      return { fill: color(kid(pf, "bgColor"), theme) ?? color(kid(pf, "fgColor"), theme), color: color(path(d, "font", "color"), theme), b: onOff(path(d, "font", "b")) || undefined };
    });
    const fmts = new Map<number, string>();
    for (const f of kids(kid(st, "numFmts"), "numFmt")) fmts.set(+f.a.numFmtId, f.a.formatCode);
    const fonts = kids(kid(st, "fonts"), "font").map((f) => ({
      b: onOff(kid(f, "b")),
      i: onOff(kid(f, "i")),
      u: kid(f, "u") ? kid(f, "u")!.a.val !== "none" : undefined,
      s: onOff(kid(f, "strike")),
      size: kid(f, "sz") ? +kid(f, "sz")!.a.val : undefined,
      font: kid(f, "name")?.a.val,
      color: color(kid(f, "color"), theme),
    }));
    const fills = kids(kid(st, "fills"), "fill").map((f) => {
      const p = kid(f, "patternFill");
      if (p && p.a.patternType && p.a.patternType !== "none") return color(kid(p, "fgColor"), theme) ?? color(kid(p, "bgColor"), theme);
      const g = kid(f, "gradientFill");
      if (g) return color(kid(kid(g, "stop"), "color"), theme);
      return undefined;
    });
    const borders = kids(kid(st, "borders"), "border").map((b) => {
      const side = (nm: string): Border | undefined => {
        const s = kid(b, nm);
        const style = s?.a.style;
        if (!style || style === "none") return undefined;
        return { style: BORDER_STYLES[style] ?? "thin", color: color(kid(s, "color"), theme) };
      };
      return { bl: side("left") ?? side("start"), br: side("right") ?? side("end"), bt: side("top"), bb: side("bottom") };
    });
    const defFont = fonts[0];
    for (const xf of kids(kid(st, "cellXfs"), "xf")) {
      const f = fonts[+(xf.a.fontId ?? 0)] ?? {};
      const al = kid(xf, "alignment");
      const fmtId = +(xf.a.numFmtId ?? 0);
      const s: CellStyle = {
        ...f,
        font: f.font && f.font !== (defFont?.font ?? DEF_FONT) ? f.font : undefined,
        size: f.size && f.size !== (defFont?.size ?? DEF_SIZE) ? f.size : undefined,
        color: f.color && f.color !== "#000000" ? f.color : undefined,
        fill: fills[+(xf.a.fillId ?? 0)],
        ...borders[+(xf.a.borderId ?? 0)],
        fmt: fmtId ? (fmts.get(fmtId) ?? BUILTIN_FMT[fmtId]) : undefined,
        h: (["left", "center", "right", "justify"] as const).find((x) => x === al?.a.horizontal) ?? (al?.a.horizontal === "centerContinuous" ? "center" : undefined),
        v: al?.a.vertical === "center" ? "middle" : al?.a.vertical === "top" ? "top" : undefined,
        wrap: al?.a.wrapText === "1" || al?.a.wrapText === "true" || undefined,
        indent: al?.a.indent ? +al.a.indent : undefined,
        rot: al?.a.textRotation ? +al.a.textRotation : undefined,
      };
      if (s.fmt === "General") s.fmt = undefined;
      xfStyle.push(book.styleId(s));
    }
    // the workbook's own default font, when it is not Calibri 11
    if (defFont?.font && defFont.font !== DEF_FONT) book.defaultFont = defFont.font;
    if (defFont?.size && defFont.size !== DEF_SIZE) book.defaultSize = defFont.size;
  }
  for (const sh of kids(kid(wb, "sheets"), "sheet")) {
    const rel = wrels.get(sh.a["r:id"] ?? sh.a.id);
    if (!rel || !rel.type.endsWith("/worksheet")) continue;
    const x = utf8(files.get(rel.target));
    if (!x) continue;
    const sx = parseXml(x);
    const s = readSheet(sx, sh.a.name, sst, xfStyle);
    if (sh.a.state === "hidden" || sh.a.state === "veryHidden") s.hidden = true;
    readCf(sx, s, dxfs, theme);
    try {
      readCharts(files, rel.target, sx, s);
    } catch {
      // a chart we cannot read is left out; the cells still open
    }
    book.sheets.push(s);
  }
  if (!book.sheets.length) book.sheets.push(newSheet("Аркуш1"));
  const view = path(wb, "bookViews", "workbookView");
  book.active = Math.min(+(view?.a.activeTab ?? 0), book.sheets.length - 1);
  return book;
}

function readSheet(x: XNode, name: string, sst: string[], xfStyle: number[]): Sheet {
  const s = newSheet(name);
  const fp = kid(x, "sheetFormatPr");
  if (fp?.a.defaultColWidth) s.defColW = colPx(+fp.a.defaultColWidth);
  else if (fp?.a.baseColWidth) s.defColW = colPx(+fp.a.baseColWidth + 0.71);
  if (fp?.a.defaultRowHeight) s.defRowH = ptPx(+fp.a.defaultRowHeight);
  for (const c of kids(kid(x, "cols"), "col")) {
    const w = c.a.width ? colPx(+c.a.width) : undefined;
    for (let i = +c.a.min - 1; i <= Math.min(+c.a.max - 1, 16383); i++) {
      if (w !== undefined && (c.a.customWidth === "1" || Math.abs(w - s.defColW) > 1)) s.colW.set(i, w);
      if (c.a.hidden === "1" || c.a.hidden === "true") s.hiddenCols.add(i);
      if (+c.a.max > 300 && i > 300) break;
    }
  }
  const shared = new Map<string, { f: string; r: number; c: number }>();
  let rowIdx = 0;
  for (const row of kids(kid(x, "sheetData"), "row")) {
    const r = row.a.r ? +row.a.r - 1 : rowIdx;
    rowIdx = r + 1;
    if (row.a.ht && (row.a.customHeight === "1" || row.a.customHeight === "true")) s.rowH.set(r, ptPx(+row.a.ht));
    if (row.a.hidden === "1" || row.a.hidden === "true") s.hiddenRows.add(r);
    const rowSt = row.a.customFormat === "1" && row.a.s ? xfStyle[+row.a.s] : undefined;
    let colIdx = 0;
    for (const c of kids(row, "c")) {
      const pos = c.a.r ? parseCell(c.a.r) : { r, c: colIdx };
      if (!pos) continue;
      colIdx = pos.c + 1;
      const t = c.a.t ?? "n";
      const vEl = kid(c, "v");
      const raw = vEl ? textOf(vEl) : undefined;
      let v: Val = null;
      if (t === "s") v = raw !== undefined ? (sst[+raw] ?? "") : null;
      else if (t === "inlineStr") v = textOf(kid(c, "is"));
      else if (t === "str") v = raw ?? "";
      else if (t === "b") v = raw === "1" || raw === "true";
      else if (t === "e") v = raw ? new FErr(raw) : E.value;
      else if (raw !== undefined && raw !== "") v = +raw;
      let f: string | undefined;
      const fEl = kid(c, "f");
      if (fEl) {
        const ft = textOf(fEl);
        if (fEl.a.t === "shared") {
          const si = fEl.a.si;
          if (ft) {
            shared.set(si, { f: ft, r: pos.r, c: pos.c });
            f = ft;
          } else {
            const m = shared.get(si);
            if (m) f = shiftFormula(m.f, pos.r - m.r, pos.c - m.c);
          }
        } else if (ft) f = ft;
      }
      const st = c.a.s ? xfStyle[+c.a.s] : rowSt;
      if (v === null && f === undefined && !st) continue;
      const cell: Cell = { v };
      if (f !== undefined) cell.f = f.replace(/_xlfn\.|_xlws\./g, "");
      if (st) cell.st = st;
      s.cells.set(key(pos.r, pos.c), cell);
    }
  }
  for (const m of kids(kid(x, "mergeCells"), "mergeCell")) {
    const [a, b] = (m.a.ref ?? "").split(":").map(parseCell);
    if (a && b) s.merges.push({ r0: a.r, c0: a.c, r1: b.r, c1: b.c });
  }
  const pane = path(x, "sheetViews", "sheetView", "pane");
  if (pane && (pane.a.state === "frozen" || pane.a.state === "frozenSplit")) s.freeze = { r: +(pane.a.ySplit ?? 0), c: +(pane.a.xSplit ?? 0) };
  if (kid(x, "pageSetup")?.a.orientation === "landscape") s.landscape = true;
  const af = kid(x, "autoFilter");
  const afr = af && parseRect(af.a.ref ?? "");
  if (af && afr) {
    const show = new Map<number, string[]>();
    for (const fc of kids(af, "filterColumn")) {
      const fl = kid(fc, "filters");
      if (!fl) continue;
      const vals = kids(fl, "filter").map((f) => f.a.val ?? "");
      if (fl.a.blank === "1" || fl.a.blank === "true") vals.push("");
      show.set(afr.c0 + +(fc.a.colId ?? 0), vals);
    }
    s.filter = { ...afr, show };
  }
  return s;
}

/** "B2", "B2:D9" or "$B$2:$D$9" as a block */
function parseRect(ref: string): Rect | null {
  const [a, b] = ref.replace(/\$/g, "").split(":");
  const p = parseCell(a ?? ""), q = b ? parseCell(b) : p;
  if (!p || !q) return null;
  return { r0: Math.min(p.r, q.r), c0: Math.min(p.c, q.c), r1: Math.max(p.r, q.r), c1: Math.max(p.c, q.c) };
}
const rectRef = (x: Rect) => (x.r0 === x.r1 && x.c0 === x.c1 ? cellName(x.r0, x.c0) : `${cellName(x.r0, x.c0)}:${cellName(x.r1, x.c1)}`);
const absRef = (x: Rect) => `$${colName(x.c0)}$${x.r0 + 1}` + (x.r0 === x.r1 && x.c0 === x.c1 ? "" : `:$${colName(x.c1)}$${x.r1 + 1}`);
const sheetRef = (name: string, x: Rect) => `'${name.replace(/'/g, "''")}'!${absRef(x)}`;

const CF_OPS: Record<string, Extract<CfRule, { type: "cell" }>["op"]> = { greaterThan: "gt", lessThan: "lt", greaterThanOrEqual: "ge", lessThanOrEqual: "le", equal: "eq", notEqual: "ne", between: "between" };
const CF_OPS_OUT = Object.fromEntries(Object.entries(CF_OPS).map(([k, v]) => [v, k])) as Record<string, string>;
/** a rule's formula when it is a plain number or quoted text; a reference or a calculation is not kept */
function cfOperand(f: string | undefined): number | string | undefined {
  if (f === undefined) return undefined;
  const t = f.trim();
  if (/^-?\d+(\.\d+)?(E[+-]?\d+)?$/i.test(t)) return +t;
  const m = /^"((?:[^"]|"")*)"$/.exec(t);
  return m ? m[1].replace(/""/g, '"') : undefined;
}
function readCf(x: XNode, s: Sheet, dxfs: CfLook[], theme: string[]) {
  const found: { p: number; cf: CondFmt }[] = [];
  for (const cfx of kids(x, "conditionalFormatting")) {
    const ranges = (cfx.a.sqref ?? "").split(/\s+/).map(parseRect).filter((r): r is Rect => !!r);
    if (!ranges.length) continue;
    for (const r of kids(cfx, "cfRule")) {
      const look = dxfs[+(r.a.dxfId ?? -1)] ?? {};
      let rule: CfRule | null = null;
      const fs = kids(r, "formula").map(textOf);
      if (r.a.type === "cellIs") {
        const op = CF_OPS[r.a.operator ?? ""];
        const a = cfOperand(fs[0]), b = cfOperand(fs[1]);
        if (op && a !== undefined && (op !== "between" || b !== undefined)) rule = { type: "cell", op, a, b, look };
      } else if (r.a.type === "containsText" && r.a.text !== undefined) rule = { type: "text", text: r.a.text, look };
      else if (r.a.type === "duplicateValues") rule = { type: "dup", look };
      else if (r.a.type === "top10" && r.a.percent !== "1") rule = { type: "top", n: +(r.a.rank ?? 10), bottom: r.a.bottom === "1" || undefined, look };
      else if (r.a.type === "colorScale") {
        const cs = kids(kid(r, "colorScale"), "color").map((c) => color(c, theme)).filter((c): c is string => !!c);
        if (cs.length >= 2) rule = { type: "scale", colors: cs.slice(0, 3) };
      } else if (r.a.type === "dataBar") {
        const c = color(kid(kid(r, "dataBar"), "color"), theme);
        if (c) rule = { type: "bar", color: c };
      }
      if (rule) found.push({ p: +(r.a.priority ?? 999), cf: { ranges, rule } });
    }
  }
  if (found.length) s.cf = found.sort((a, b) => a.p - b.p).map((f) => f.cf);
}

const EMU = 9525;
const colSize = (s: Sheet, c: number) => (s.hiddenCols.has(c) ? 0 : (s.colW.get(c) ?? s.defColW));
const rowSize = (s: Sheet, r: number) => (s.hiddenRows.has(r) ? 0 : (s.rowH.get(r) ?? s.defRowH));
function cellToPx(n: number, off: number, size: (i: number) => number) {
  let px = 0;
  for (let i = 0; i < n; i++) px += size(i);
  return px + off / EMU;
}
function pxToCell(px: number, size: (i: number) => number): [number, number] {
  let i = 0;
  while (i < 16383 && px >= size(i) && (size(i) > 0 || i < 1048575)) {
    px -= size(i);
    i++;
    if (i > 100000) break;
  }
  return [i, Math.round(px * EMU)];
}
/** a series' reference: the sheet's name and the block */
function parseSheetRef(f: string): { sheet: string; rect: Rect } | null {
  const m = /^(?:'((?:[^']|'')+)'|([^'!]+))!(\$?[A-Z]+\$?\d+(?::\$?[A-Z]+\$?\d+)?)$/.exec(f.trim());
  if (!m) return null;
  const rect = parseRect(m[3]);
  return rect ? { sheet: m[1] !== undefined ? m[1].replace(/''/g, "'") : m[2], rect } : null;
}
function readCharts(files: Map<string, Uint8Array>, part: string, x: XNode, s: Sheet) {
  const dr = kid(x, "drawing");
  if (!dr) return;
  const srels = rels(files, part);
  const dpath = srels.get(dr.a["r:id"] ?? dr.a.id)?.target;
  const dx = dpath && utf8(files.get(dpath));
  if (!dpath || !dx) return;
  const drels = rels(files, dpath);
  for (const an of kids(parseXml(dx))) {
    const frame = kid(an, "graphicFrame");
    const cref = frame && findAll(frame, "chart")[0];
    const cpath = cref && drels.get(cref.a["r:id"] ?? cref.a.id)?.target;
    const cx = cpath && utf8(files.get(cpath));
    if (!cx) continue;
    const from = kid(an, "from"), to = kid(an, "to");
    const pos = (p: XNode | undefined, isRow: boolean) =>
      p ? cellToPx(+textOf(kid(p, isRow ? "row" : "col")), +textOf(kid(p, isRow ? "rowOff" : "colOff")), (i) => (isRow ? rowSize(s, i) : colSize(s, i))) : 0;
    let X = 0, Y = 0, W = 480, H = 290;
    if (an.n === "absoluteAnchor") {
      const p = kid(an, "pos"), e = kid(an, "ext");
      X = +(p?.a.x ?? 0) / EMU;
      Y = +(p?.a.y ?? 0) / EMU;
      W = +(e?.a.cx ?? W * EMU) / EMU;
      H = +(e?.a.cy ?? H * EMU) / EMU;
    } else {
      X = pos(from, false);
      Y = pos(from, true);
      if (to) {
        W = pos(to, false) - X;
        H = pos(to, true) - Y;
      } else {
        const e = kid(an, "ext");
        if (e) {
          W = +e.a.cx / EMU;
          H = +e.a.cy / EMU;
        }
      }
    }
    const cs = parseXml(cx);
    const chart = kid(cs, "chart");
    const plot = kid(chart, "plotArea");
    const KINDS: Record<string, ChartKind> = { barChart: "col", bar3DChart: "col", lineChart: "line", line3DChart: "line", areaChart: "line", area3DChart: "line", pieChart: "pie", pie3DChart: "pie", doughnutChart: "pie", ofPieChart: "pie" };
    const body = kids(plot).find((k) => KINDS[k.n]);
    if (!body) continue;
    let kind = KINDS[body.n];
    if (kind === "col" && kid(body, "barDir")?.a.val === "bar") kind = "bar";
    const refs: { sheet: string; rect: Rect }[] = [];
    let byRow: boolean | undefined;
    for (const ser of kids(body, "ser")) {
      const val = parseSheetRef(textOf(findAll(kid(ser, "val") ?? ser, "f")[0]));
      if (val) {
        refs.push(val);
        if (byRow === undefined && (val.rect.r1 > val.rect.r0 || val.rect.c1 > val.rect.c0)) byRow = val.rect.r0 === val.rect.r1;
      }
      for (const k of ["cat", "tx"]) {
        const f = kid(ser, k) && findAll(kid(ser, k)!, "f")[0];
        const r = f && parseSheetRef(textOf(f));
        if (r) refs.push(r);
      }
    }
    if (!refs.length) continue;
    const sheet = refs[0].sheet;
    const same = refs.filter((r) => r.sheet === sheet).map((r) => r.rect);
    const ref = { r0: Math.min(...same.map((r) => r.r0)), c0: Math.min(...same.map((r) => r.c0)), r1: Math.max(...same.map((r) => r.r1)), c1: Math.max(...same.map((r) => r.c1)) };
    const title = kid(chart, "title");
    const ch: Chart = {
      kind,
      ref,
      byRow,
      title: title ? findAll(title, "t").map(textOf).join("") || undefined : undefined,
      legend: kid(chart, "legend") ? undefined : false,
      sheet: sheet === s.name ? undefined : sheet,
      x: Math.round(X),
      y: Math.round(Y),
      w: Math.max(80, Math.round(W)),
      h: Math.max(60, Math.round(H)),
    };
    (s.charts ??= []).push(ch);
  }
}

// ------------------------------------------------------------------ writing
const BORDER_OUT: Record<BorderStyle, string> = { thin: "thin", medium: "medium", thick: "thick", double: "double", dashed: "dashed", dotted: "dotted", hair: "hair" };
const argb = (c?: string) => (c ? "FF" + c.replace("#", "").toUpperCase().padStart(6, "0") : undefined);
const bool01 = (b: boolean | undefined, tag: string) => (b ? `<${tag}/>` : "");

/** a function of this app Excel does not have: its result goes in as text */
const OWN_FN = /\bSUMWORDS\s*\(/i;

export async function writeXlsx(book: Book): Promise<Uint8Array> {
  // the look of each style in use, deduplicated into Excel's tables
  const fonts: string[] = [], fills: string[] = ['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>'], borders: string[] = [];
  const numFmts: string[] = [];
  const fmtIds = new Map<string, number>();
  const idx = (arr: string[], x: string) => {
    let i = arr.indexOf(x);
    if (i < 0) {
      i = arr.length;
      arr.push(x);
    }
    return i;
  };
  const fontXml = (s: CellStyle) =>
    `<font>${bool01(s.b, "b")}${bool01(s.i, "i")}${bool01(s.s, "strike")}${s.u ? "<u/>" : ""}<sz val="${s.size ?? book.defaultSize}"/>${s.color ? `<color rgb="${argb(s.color)}"/>` : '<color theme="1"/>'}<name val="${xmlEsc(s.font ?? book.defaultFont)}"/><family val="2"/><charset val="204"/></font>`;
  idx(fonts, fontXml({}));
  const borderXml = (s: CellStyle) => {
    const side = (tag: string, b?: Border) => (b ? `<${tag} style="${BORDER_OUT[b.style]}"><color ${b.color ? `rgb="${argb(b.color)}"` : 'indexed="64"'}/></${tag}>` : `<${tag}/>`);
    return `<border>${side("left", s.bl)}${side("right", s.br)}${side("top", s.bt)}${side("bottom", s.bb)}<diagonal/></border>`;
  };
  idx(borders, borderXml({}));
  const builtinByFmt = new Map(Object.entries(BUILTIN_FMT).map(([k, v]) => [v, +k] as [string, number]));
  const xfs: string[] = [];
  const styleXf = new Map<number, number>();
  const xfFor = (st: number | undefined): number => {
    st ??= 0;
    const have = styleXf.get(st);
    if (have !== undefined) return have;
    const s = book.style(st);
    const fontId = idx(fonts, fontXml(s));
    const fillId = s.fill ? idx(fills, `<fill><patternFill patternType="solid"><fgColor rgb="${argb(s.fill)}"/><bgColor indexed="64"/></patternFill></fill>`) : 0;
    const borderId = idx(borders, borderXml(s));
    let numFmtId = 0;
    if (s.fmt) {
      const b = builtinByFmt.get(s.fmt);
      if (b !== undefined && b !== 14 && b !== 22) numFmtId = b;
      else {
        numFmtId = fmtIds.get(s.fmt) ?? 164 + fmtIds.size;
        if (!fmtIds.has(s.fmt)) {
          fmtIds.set(s.fmt, numFmtId);
          numFmts.push(`<numFmt numFmtId="${numFmtId}" formatCode="${xmlEsc(s.fmt)}"/>`);
        }
      }
    }
    const al =
      s.h || s.v || s.wrap || s.indent || s.rot
        ? `<alignment${s.h ? ` horizontal="${s.h}"` : ""}${s.v ? ` vertical="${s.v === "middle" ? "center" : s.v}"` : ""}${s.wrap ? ' wrapText="1"' : ""}${s.indent ? ` indent="${s.indent}"` : ""}${s.rot ? ` textRotation="${s.rot}"` : ""}/>`
        : "";
    const xf = `<xf numFmtId="${numFmtId}" fontId="${fontId}" fillId="${fillId}" borderId="${borderId}" xfId="0"${numFmtId ? ' applyNumberFormat="1"' : ""}${fontId ? ' applyFont="1"' : ""}${fillId ? ' applyFill="1"' : ""}${borderId ? ' applyBorder="1"' : ""}${al ? ' applyAlignment="1">' + al + "</xf>" : "/>"}`;
    const i = idx(xfs, xf);
    styleXf.set(st, i);
    return i;
  };
  xfFor(0);

  const sst: string[] = [];
  const sstIdx = new Map<string, number>();
  const sIdx = (s: string) => {
    let i = sstIdx.get(s);
    if (i === undefined) {
      i = sst.length;
      sst.push(s);
      sstIdx.set(s, i);
    }
    return i;
  };
  const dxfs: string[] = [];
  const dxfFor = (l: CfLook) =>
    idx(dxfs, `<dxf>${l.b || l.color ? `<font>${l.b ? "<b/>" : ""}${l.color ? `<color rgb="${argb(l.color)}"/>` : ""}</font>` : ""}${l.fill ? `<fill><patternFill><bgColor rgb="${argb(l.fill)}"/></patternFill></fill>` : ""}</dxf>`);
  // drawings (one per sheet that has charts) and charts, numbered across the workbook
  const extra: [string, string][] = [];
  const ctypes: string[] = [];
  const defNames: string[] = [];
  let nDrawing = 0, nChart = 0;
  const ptOf = (px: number) => +((px * 72) / 96).toFixed(2);
  const wOf = (px: number) => +((px - 5) / 7).toFixed(2);
  const sheetXml: string[] = [];
  book.recalc();
  book.sheets.forEach((s, si) => {
    const ext = book.extent(si);
    const rows = new Map<number, number[]>();
    for (const k of s.cells.keys()) {
      const r = keyR(k);
      let a = rows.get(r);
      if (!a) rows.set(r, (a = []));
      a.push(keyC(k));
    }
    for (const r of [...s.rowH.keys(), ...s.hiddenRows]) if (!rows.has(r)) rows.set(r, []);
    const rowOut: string[] = [];
    for (const r of [...rows.keys()].sort((a, b) => a - b)) {
      const cs = rows.get(r)!.sort((a, b) => a - b);
      const cells: string[] = [];
      for (const c of cs) {
        const cell = s.cells.get(key(r, c))!;
        const xf = xfFor(cell.st);
        const ref = cellName(r, c);
        const sAttr = xf ? ` s="${xf}"` : "";
        let v: Val = cell.v;
        let f = cell.f;
        if (f !== undefined) {
          v = book.value(si, r, c);
          if (OWN_FN.test(f)) f = undefined;
        }
        const fx = f !== undefined ? `<f>${xmlEsc(f)}</f>` : "";
        if (v === null || v === undefined) cells.push(fx ? `<c r="${ref}"${sAttr}>${fx}</c>` : `<c r="${ref}"${sAttr}/>`);
        else if (typeof v === "number") cells.push(`<c r="${ref}"${sAttr}>${fx}<v>${isFinite(v) ? v : 0}</v></c>`);
        else if (typeof v === "boolean") cells.push(`<c r="${ref}"${sAttr} t="b">${fx}<v>${v ? 1 : 0}</v></c>`);
        else if (v instanceof FErr) cells.push(`<c r="${ref}"${sAttr} t="e">${fx}<v>${xmlEsc(v.code === "#CIRC!" ? "#REF!" : v.code)}</v></c>`);
        else if (fx) cells.push(`<c r="${ref}"${sAttr} t="str">${fx}<v>${xmlEsc(v)}</v></c>`);
        else cells.push(`<c r="${ref}"${sAttr} t="s"><v>${sIdx(v)}</v></c>`);
      }
      const ht = s.rowH.get(r);
      rowOut.push(`<row r="${r + 1}"${ht !== undefined ? ` ht="${ptOf(ht)}" customHeight="1"` : ""}${s.hiddenRows.has(r) ? ' hidden="1"' : ""}>${cells.join("")}</row>`);
    }
    const colsIdx = [...new Set([...s.colW.keys(), ...s.hiddenCols])].sort((a, b) => a - b);
    const cols = colsIdx.length
      ? `<cols>${colsIdx.map((c) => `<col min="${c + 1}" max="${c + 1}" width="${wOf(s.colW.get(c) ?? s.defColW)}" customWidth="1"${s.hiddenCols.has(c) ? ' hidden="1"' : ""}/>`).join("")}</cols>`
      : "";
    const fz = s.freeze.r || s.freeze.c;
    const pane = fz
      ? `<pane${s.freeze.c ? ` xSplit="${s.freeze.c}"` : ""}${s.freeze.r ? ` ySplit="${s.freeze.r}"` : ""} topLeftCell="${cellName(s.freeze.r, s.freeze.c)}" activePane="${s.freeze.r && s.freeze.c ? "bottomRight" : s.freeze.r ? "bottomLeft" : "topRight"}" state="frozen"/>`
      : "";
    const dim = ext.rows ? `A1:${cellName(ext.rows - 1, Math.max(0, ext.cols - 1))}` : "A1";
    let filterXml = "";
    if (s.filter) {
      const f = s.filter;
      filterXml = `<autoFilter ref="${rectRef(f)}">${[...f.show]
        .filter(([c]) => c >= f.c0 && c <= f.c1)
        .sort((a, b) => a[0] - b[0])
        .map(([c, vs]) => `<filterColumn colId="${c - f.c0}"><filters${vs.includes("") ? ' blank="1"' : ""}>${vs.filter((v) => v !== "").map((v) => `<filter val="${xmlEsc(v)}"/>`).join("")}</filters></filterColumn>`)
        .join("")}</autoFilter>`;
      defNames.push(`<definedName name="_xlnm._FilterDatabase" localSheetId="${si}" hidden="1">${xmlEsc(sheetRef(s.name, f))}</definedName>`);
    }
    const quote = (v: number | string) => (typeof v === "number" ? String(v) : `"${v.replace(/"/g, '""')}"`);
    const cfXml = (s.cf ?? [])
      .map(({ ranges, rule }, i) => {
        const pr = ` priority="${i + 1}"`;
        let r = "";
        if (rule.type === "cell") r = `<cfRule type="cellIs" dxfId="${dxfFor(rule.look)}"${pr} operator="${CF_OPS_OUT[rule.op]}"><formula>${xmlEsc(quote(rule.a))}</formula>${rule.op === "between" ? `<formula>${xmlEsc(quote(rule.b ?? rule.a))}</formula>` : ""}</cfRule>`;
        else if (rule.type === "text") r = `<cfRule type="containsText" dxfId="${dxfFor(rule.look)}"${pr} operator="containsText" text="${xmlEsc(rule.text)}"><formula>${xmlEsc(`NOT(ISERROR(SEARCH(${quote(rule.text)},${cellName(ranges[0].r0, ranges[0].c0)})))`)}</formula></cfRule>`;
        else if (rule.type === "dup") r = `<cfRule type="duplicateValues" dxfId="${dxfFor(rule.look)}"${pr}/>`;
        else if (rule.type === "top") r = `<cfRule type="top10" dxfId="${dxfFor(rule.look)}"${pr} rank="${rule.n}"${rule.bottom ? ' bottom="1"' : ""}/>`;
        else if (rule.type === "scale") r = `<cfRule type="colorScale"${pr}><colorScale><cfvo type="min"/>${rule.colors.length > 2 ? '<cfvo type="percentile" val="50"/>' : ""}<cfvo type="max"/>${rule.colors.map((c) => `<color rgb="${argb(c)}"/>`).join("")}</colorScale></cfRule>`;
        else r = `<cfRule type="dataBar"${pr}><dataBar><cfvo type="min"/><cfvo type="max"/><color rgb="${argb(rule.color)}"/></dataBar></cfRule>`;
        return `<conditionalFormatting sqref="${ranges.map(rectRef).join(" ")}">${r}</conditionalFormatting>`;
      })
      .join("");
    let drawingXml = "";
    if (s.charts?.length) {
      const d = ++nDrawing;
      const anchors: string[] = [], drels: string[] = [];
      s.charts.forEach((ch, j) => {
        const k = ++nChart;
        const cs = (i: number) => book.colWidth(si, i), rs = (i: number) => book.rowHeight(si, i);
        const [fc, fco] = pxToCell(ch.x, cs), [fr, fro] = pxToCell(ch.y, rs), [tc, tco] = pxToCell(ch.x + ch.w, cs), [tr, tro] = pxToCell(ch.y + ch.h, rs);
        anchors.push(
          `<xdr:twoCellAnchor editAs="oneCell"><xdr:from><xdr:col>${fc}</xdr:col><xdr:colOff>${fco}</xdr:colOff><xdr:row>${fr}</xdr:row><xdr:rowOff>${fro}</xdr:rowOff></xdr:from><xdr:to><xdr:col>${tc}</xdr:col><xdr:colOff>${tco}</xdr:colOff><xdr:row>${tr}</xdr:row><xdr:rowOff>${tro}</xdr:rowOff></xdr:to>` +
            `<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${j + 2}" name="${xmlEsc(`Chart ${j + 1}`)}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="rId${j + 1}"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>`,
        );
        drels.push(`<Relationship Id="rId${j + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart${k}.xml"/>`);
        extra.push([`xl/charts/chart${k}.xml`, chartXml(book, si, ch)]);
        ctypes.push(`<Override PartName="/xl/charts/chart${k}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`);
      });
      extra.push([
        `xl/drawings/drawing${d}.xml`,
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${anchors.join("")}</xdr:wsDr>`,
      ]);
      extra.push([`xl/drawings/_rels/drawing${d}.xml.rels`, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${drels.join("")}</Relationships>`]);
      extra.push([`xl/worksheets/_rels/sheet${si + 1}.xml.rels`, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing${d}.xml"/></Relationships>`]);
      ctypes.push(`<Override PartName="/xl/drawings/drawing${d}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>`);
      drawingXml = '<drawing r:id="rId1"/>';
    }
    sheetXml.push(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
        `<dimension ref="${dim}"/><sheetViews><sheetView workbookViewId="0"${si === book.active ? ' tabSelected="1"' : ""}>${pane}</sheetView></sheetViews>` +
        `<sheetFormatPr defaultRowHeight="${ptOf(s.defRowH)}"${s.defColW !== 64 ? ` defaultColWidth="${wOf(s.defColW)}"` : ""}/>${cols}<sheetData>${rowOut.join("")}</sheetData>${filterXml}` +
        (s.merges.length ? `<mergeCells count="${s.merges.length}">${s.merges.map((m) => `<mergeCell ref="${cellName(m.r0, m.c0)}:${cellName(m.r1, m.c1)}"/>`).join("")}</mergeCells>` : "") +
        cfXml +
        `<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/><pageSetup paperSize="9"${s.landscape ? ' orientation="landscape"' : ' orientation="portrait"'}/>${drawingXml}</worksheet>`,
    );
  });
  const styles =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    (numFmts.length ? `<numFmts count="${numFmts.length}">${numFmts.join("")}</numFmts>` : "") +
    `<fonts count="${fonts.length}">${fonts.join("")}</fonts><fills count="${fills.length}">${fills.join("")}</fills><borders count="${borders.length}">${borders.join("")}</borders>` +
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="${xfs.length}">${xfs.join("")}</cellXfs>` +
    `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>` +
    (dxfs.length ? `<dxfs count="${dxfs.length}">${dxfs.join("")}</dxfs>` : "") +
    `</styleSheet>`;
  const n = book.sheets.length;
  const files: [string, string][] = [
    [
      "[Content_Types].xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${book.sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}${ctypes.join("")}<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>`,
    ],
    ["_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    [
      "xl/workbook.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView activeTab="${book.active}"/></bookViews><sheets>${book.sheets.map((s, i) => `<sheet name="${xmlEsc(s.name)}" sheetId="${i + 1}"${s.hidden ? ' state="hidden"' : ""} r:id="rId${i + 1}"/>`).join("")}</sheets>${defNames.length ? `<definedNames>${defNames.join("")}</definedNames>` : ""}<calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>`,
    ],
    [
      "xl/_rels/workbook.xml.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${book.sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}<Relationship Id="rId${n + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rId${n + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`,
    ],
    ...sheetXml.map((x, i) => [`xl/worksheets/sheet${i + 1}.xml`, x] as [string, string]),
    ["xl/styles.xml", styles],
    ...extra,
    [
      "xl/sharedStrings.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sst.length}" uniqueCount="${sst.length}">${sst.map((s) => `<si><t${/^\s|\s$|\n/.test(s) ? ' xml:space="preserve"' : ""}>${xmlEsc(s)}</t></si>`).join("")}</sst>`,
    ],
  ];
  return zip(files);
}

/** a chart part: the series point at the sheet's cells and carry their current values, as Excel writes them */
function chartXml(book: Book, si: number, ch: Chart): string {
  const L = chartLayout(book, si, ch);
  const dname = book.sheets[L.ds >= 0 ? L.ds : si].name;
  const blk = (i0: number, j0: number, i1: number, j1: number): Rect => {
    const [a, b] = L.at(i0, j0), [c, d] = L.at(i1, j1);
    return { r0: Math.min(a, c), c0: Math.min(b, d), r1: Math.max(a, c), c1: Math.max(b, d) };
  };
  const text = (s: number, r: number, c: number) => {
    const v = book.value(s, r, c);
    return v === null ? "" : v instanceof FErr ? v.code : String(v);
  };
  const data = chartData(book, si, ch, text);
  const pts = (vs: string[]) => `<c:ptCount val="${vs.length}"/>${vs.map((v, i) => `<c:pt idx="${i}"><c:v>${xmlEsc(v)}</c:v></c:pt>`).join("")}`;
  const n = L.ni - L.head;
  const cat =
    L.catCol && n > 0
      ? `<c:cat><c:strRef><c:f>${xmlEsc(sheetRef(dname, blk(L.head, 0, L.ni - 1, 0)))}</c:f><c:strCache>${pts(data.cats)}</c:strCache></c:strRef></c:cat>`
      : "";
  const series = data.series
    .map((s, k) => {
      const j = L.catCol + k;
      const col = CHART_COLORS[k % CHART_COLORS.length].slice(1).toUpperCase();
      const tx = L.head ? `<c:tx><c:strRef><c:f>${xmlEsc(sheetRef(dname, blk(0, j, 0, j)))}</c:f><c:strCache>${pts([s.name])}</c:strCache></c:strRef></c:tx>` : "";
      const sp =
        ch.kind === "pie"
          ? s.vals.map((_, i) => `<c:dPt><c:idx val="${i}"/><c:bubble3D val="0"/><c:spPr><a:solidFill><a:srgbClr val="${CHART_COLORS[i % CHART_COLORS.length].slice(1).toUpperCase()}"/></a:solidFill><a:ln w="19050"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:ln></c:spPr></c:dPt>`).join("")
          : ch.kind === "line" ? `<c:spPr><a:ln w="28575" cap="rnd"><a:solidFill><a:srgbClr val="${col}"/></a:solidFill><a:round/></a:ln></c:spPr><c:marker><c:symbol val="circle"/><c:size val="5"/></c:marker>` : `<c:spPr><a:solidFill><a:srgbClr val="${col}"/></a:solidFill></c:spPr><c:invertIfNegative val="0"/>`;
      const val = `<c:val><c:numRef><c:f>${xmlEsc(sheetRef(dname, blk(L.head, j, L.ni - 1, j)))}</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="${s.vals.length}"/>${s.vals
        .map((v, i) => (v === null ? "" : `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`))
        .join("")}</c:numCache></c:numRef></c:val>`;
      return `<c:ser><c:idx val="${k}"/><c:order val="${k}"/>${tx}${sp}${cat}${val}${ch.kind === "line" ? '<c:smooth val="0"/>' : ""}</c:ser>`;
    })
    .slice(0, ch.kind === "pie" ? 1 : undefined)
    .join("");
  const ax = (catPos: string, valPos: string) =>
    `<c:catAx><c:axId val="500000001"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="${catPos}"/><c:numFmt formatCode="General" sourceLinked="1"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:crossAx val="500000002"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/><c:noMultiLvlLbl val="0"/></c:catAx>` +
    `<c:valAx><c:axId val="500000002"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="${valPos}"/><c:majorGridlines/><c:numFmt formatCode="General" sourceLinked="1"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:crossAx val="500000001"/><c:crosses val="autoZero"/><c:crossBetween val="between"/></c:valAx>`;
  const axIds = '<c:axId val="500000001"/><c:axId val="500000002"/>';
  const plot =
    ch.kind === "pie"
      ? `<c:pieChart><c:varyColors val="1"/>${series}<c:firstSliceAng val="0"/></c:pieChart>`
      : ch.kind === "line"
        ? `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${series}<c:marker val="1"/>${axIds}</c:lineChart>${ax("b", "l")}`
        : `<c:barChart><c:barDir val="${ch.kind === "bar" ? "bar" : "col"}"/><c:grouping val="clustered"/><c:varyColors val="0"/>${series}<c:gapWidth val="150"/>${axIds}</c:barChart>${ch.kind === "bar" ? ax("l", "b") : ax("b", "l")}`;
  const title = ch.title
    ? `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1400" b="0"/></a:pPr><a:r><a:rPr lang="uk-UA" sz="1400" b="0"/><a:t>${xmlEsc(ch.title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title><c:autoTitleDeleted val="0"/>`
    : '<c:autoTitleDeleted val="1"/>';
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><c:roundedCorners val="0"/>` +
    `<c:chart>${title}<c:plotArea><c:layout/>${plot}</c:plotArea>${ch.legend === false ? "" : '<c:legend><c:legendPos val="b"/><c:overlay val="0"/></c:legend>'}<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart></c:chartSpace>`
  );
}

// ------------------------------------------------------------------ CSV
export function readCsv(text: string, name: string): Book {
  text = text.replace(/^﻿/, "");
  const first = text.split(/\r?\n/, 1)[0] ?? "";
  const count = (ch: string) => first.split(ch).length;
  const delim = ["\t", ";", ","].reduce((a, b) => (count(b) > count(a) ? b : a), ",");
  const book = new Book([newSheet(name.slice(0, 31) || "Аркуш1")]);
  const s = book.sheets[0];
  const dateSt = book.styleId({ fmt: "dd.mm.yyyy" });
  let r = 0, c = 0, cur = "", q = false;
  const put = () => {
    const raw = cur;
    cur = "";
    if (raw !== "") {
      const isDate = /^\d{1,2}[./]\d{1,2}[./]\d{2,4}$|^\d{4}-\d{2}-\d{2}$/.test(raw.trim());
      const n = /^\s*[-+]?[\d\s ]*[.,]?\d+([eE][-+]?\d+)?%?\s*$/.test(raw) || isDate ? toNumber(raw) : null;
      s.cells.set(key(r, c), n !== null ? (isDate ? { v: n, st: dateSt } : { v: n }) : { v: raw });
    }
    c++;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cur += '"';
          i++;
        } else q = false;
      } else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === delim) put();
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      put();
      r++;
      c = 0;
    } else cur += ch;
  }
  if (cur !== "" || c > 0) put();
  return book;
}
export function writeCsv(book: Book, si: number, delim: string, dec: string): string {
  const ext = book.extent(si);
  const lines: string[] = [];
  book.recalc();
  for (let r = 0; r < ext.rows; r++) {
    const row: string[] = [];
    for (let c = 0; c < ext.cols; c++) {
      const v = book.value(si, r, c);
      let s = v === null ? "" : typeof v === "number" ? String(v).replace(".", dec) : String(v);
      if (s.includes(delim) || s.includes('"') || s.includes("\n")) s = `"${s.replace(/"/g, '""')}"`;
      row.push(s);
    }
    lines.push(row.join(delim));
  }
  return "﻿" + lines.join("\r\n");
}

export { colName, isDateFormat };
