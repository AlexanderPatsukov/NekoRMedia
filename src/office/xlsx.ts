// Excel workbooks (.xlsx) in and out, and CSV: values, formulas, the cell look (fonts, fills, borders, number
// formats, alignment), column widths, row heights, merged cells, frozen panes.
import { Book, key, keyC, keyR, newSheet, DEF_FONT, DEF_SIZE, type Border, type BorderStyle, type Cell, type CellStyle, type Sheet } from "./book";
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
  if (stx) {
    const st = parseXml(stx);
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
    const s = readSheet(parseXml(x), sh.a.name, sst, xfStyle);
    if (sh.a.state === "hidden" || sh.a.state === "veryHidden") s.hidden = true;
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
  return s;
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
    sheetXml.push(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
        `<dimension ref="${dim}"/><sheetViews><sheetView workbookViewId="0"${si === book.active ? ' tabSelected="1"' : ""}>${pane}</sheetView></sheetViews>` +
        `<sheetFormatPr defaultRowHeight="${ptOf(s.defRowH)}"${s.defColW !== 64 ? ` defaultColWidth="${wOf(s.defColW)}"` : ""}/>${cols}<sheetData>${rowOut.join("")}</sheetData>` +
        (s.merges.length ? `<mergeCells count="${s.merges.length}">${s.merges.map((m) => `<mergeCell ref="${cellName(m.r0, m.c0)}:${cellName(m.r1, m.c1)}"/>`).join("")}</mergeCells>` : "") +
        `<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/><pageSetup paperSize="9"${s.landscape ? ' orientation="landscape"' : ' orientation="portrait"'}/></worksheet>`,
    );
  });
  const styles =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    (numFmts.length ? `<numFmts count="${numFmts.length}">${numFmts.join("")}</numFmts>` : "") +
    `<fonts count="${fonts.length}">${fonts.join("")}</fonts><fills count="${fills.length}">${fills.join("")}</fills><borders count="${borders.length}">${borders.join("")}</borders>` +
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="${xfs.length}">${xfs.join("")}</cellXfs>` +
    `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
  const n = book.sheets.length;
  const files: [string, string][] = [
    [
      "[Content_Types].xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${book.sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>`,
    ],
    ["_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    [
      "xl/workbook.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView activeTab="${book.active}"/></bookViews><sheets>${book.sheets.map((s, i) => `<sheet name="${xmlEsc(s.name)}" sheetId="${i + 1}"${s.hidden ? ' state="hidden"' : ""} r:id="rId${i + 1}"/>`).join("")}</sheets><calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>`,
    ],
    [
      "xl/_rels/workbook.xml.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${book.sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}<Relationship Id="rId${n + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rId${n + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`,
    ],
    ...sheetXml.map((x, i) => [`xl/worksheets/sheet${i + 1}.xml`, x] as [string, string]),
    ["xl/styles.xml", styles],
    [
      "xl/sharedStrings.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sst.length}" uniqueCount="${sst.length}">${sst.map((s) => `<si><t${/^\s|\s$|\n/.test(s) ? ' xml:space="preserve"' : ""}>${xmlEsc(s)}</t></si>`).join("")}</sst>`,
    ],
  ];
  return zip(files);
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
