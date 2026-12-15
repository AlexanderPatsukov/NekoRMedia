// A spreadsheet workbook in memory: sheets of cells, the cell styles, formulas worked out, and undo.
import { adjustFormula, E, evaluate, FErr, renameSheetInFormula, type Ctx, type Val } from "./formula";

export type BorderStyle = "thin" | "medium" | "thick" | "double" | "dashed" | "dotted" | "hair";
export interface Border {
  style: BorderStyle;
  color?: string;
}
export interface CellStyle {
  b?: boolean;
  i?: boolean;
  u?: boolean;
  s?: boolean;
  font?: string;
  size?: number;
  color?: string;
  fill?: string;
  h?: "left" | "center" | "right" | "justify";
  v?: "top" | "middle" | "bottom";
  wrap?: boolean;
  indent?: number;
  rot?: number;
  fmt?: string;
  bl?: Border;
  br?: Border;
  bt?: Border;
  bb?: Border;
}
export interface Cell {
  /** a constant, or what the formula came to when the file was saved */
  v: Val;
  f?: string;
  st?: number;
}
export interface Merge {
  r0: number;
  c0: number;
  r1: number;
  c1: number;
}
export interface Rect {
  r0: number;
  c0: number;
  r1: number;
  c1: number;
}
/** an autofilter: its block (the first row holds the headings) and, for each filtered column, the texts it shows */
export interface AutoFilter extends Rect {
  show: Map<number, string[]>;
}
/** the look a conditional rule gives a cell */
export interface CfLook {
  fill?: string;
  color?: string;
  b?: boolean;
}
export type CfRule =
  | { type: "cell"; op: "gt" | "lt" | "ge" | "le" | "eq" | "ne" | "between"; a: number | string; b?: number | string; look: CfLook }
  | { type: "text"; text: string; look: CfLook }
  | { type: "dup"; look: CfLook }
  | { type: "top"; n: number; bottom?: boolean; look: CfLook }
  | { type: "scale"; colors: string[] }
  | { type: "bar"; color: string };
export interface CondFmt {
  ranges: Rect[];
  rule: CfRule;
}
export type ChartKind = "col" | "bar" | "line" | "pie";
/** a chart floating over the sheet: where it sits (pixels at 100% from A1's corner) and the block of data it draws */
export interface Chart {
  kind: ChartKind;
  title?: string;
  /** the data's sheet when it is not this one */
  sheet?: string;
  ref: Rect;
  /** series run along rows rather than down columns */
  byRow?: boolean;
  legend?: boolean;
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface Sheet {
  name: string;
  cells: Map<number, Cell>;
  colW: Map<number, number>;
  rowH: Map<number, number>;
  hiddenCols: Set<number>;
  hiddenRows: Set<number>;
  merges: Merge[];
  freeze: { r: number; c: number };
  defColW: number;
  defRowH: number;
  landscape: boolean;
  hidden?: boolean;
  filter?: AutoFilter;
  cf?: CondFmt[];
  charts?: Chart[];
}

export const MAXC = 16384;
export const key = (r: number, c: number) => r * MAXC + c;
export const keyR = (k: number) => Math.floor(k / MAXC);
export const keyC = (k: number) => k % MAXC;
export const DEF_FONT = "Calibri";
export const DEF_SIZE = 11;

export function newSheet(name: string): Sheet {
  return { name, cells: new Map(), colW: new Map(), rowH: new Map(), hiddenCols: new Set(), hiddenRows: new Set(), merges: [], freeze: { r: 0, c: 0 }, defColW: 64, defRowH: 20, landscape: false };
}
export function cloneSheet(s: Sheet): Sheet {
  return { ...s, cells: new Map(s.cells), colW: new Map(s.colW), rowH: new Map(s.rowH), hiddenCols: new Set(s.hiddenCols), hiddenRows: new Set(s.hiddenRows), merges: s.merges.map((m) => ({ ...m })), freeze: { ...s.freeze },
    filter: s.filter && { ...s.filter, show: new Map(s.filter.show) },
    cf: s.cf?.map((x) => ({ ranges: x.ranges.map((r) => ({ ...r })), rule: x.rule })),
    charts: s.charts?.map((ch) => ({ ...ch, ref: { ...ch.ref } })),
  };
}

const styleKey = (s: CellStyle) => JSON.stringify(Object.keys(s).sort().filter((k) => (s as any)[k] !== undefined && (s as any)[k] !== false).map((k) => [k, (s as any)[k]]));

export class Book {
  sheets: Sheet[] = [];
  styles: CellStyle[] = [{}];
  private styleIds = new Map<string, number>([[styleKey({}), 0]]);
  lang: "uk" | "ru" | "en" = "uk";
  defaultFont = DEF_FONT;
  defaultSize = DEF_SIZE;
  private vals: Map<number, Val>[] = [];
  private busy: Set<number>[] = [];
  private undoStack: { sheets: Sheet[]; active: number }[] = [];
  private redoStack: { sheets: Sheet[]; active: number }[] = [];
  active = 0;
  dirty = false;

  constructor(sheets?: Sheet[]) {
    this.sheets = sheets ?? [newSheet("Аркуш1")];
  }

  styleId(s: CellStyle): number {
    const clean: CellStyle = {};
    for (const [k, v] of Object.entries(s)) if (v !== undefined && v !== false && v !== "" && v !== null) (clean as any)[k] = v;
    const k = styleKey(clean);
    let id = this.styleIds.get(k);
    if (id === undefined) {
      id = this.styles.length;
      this.styles.push(clean);
      this.styleIds.set(k, id);
    }
    return id;
  }
  style(st: number | undefined): CellStyle {
    return this.styles[st ?? 0] ?? {};
  }

  // ------------------------------------------------------------ values
  sheetIndex(name: string) {
    const n = name.toLowerCase();
    return this.sheets.findIndex((s) => s.name.toLowerCase() === n);
  }
  extent(si: number) {
    const s = this.sheets[si];
    let rows = 0, cols = 0;
    for (const k of s.cells.keys()) {
      rows = Math.max(rows, keyR(k) + 1);
      cols = Math.max(cols, keyC(k) + 1);
    }
    return { rows, cols };
  }
  private ctx(si: number): Ctx {
    return {
      sheet: this.sheets[si].name,
      lang: this.lang,
      get: (sheet, r, c) => {
        const i = sheet === this.sheets[si].name ? si : this.sheetIndex(sheet);
        if (i < 0) return E.ref;
        return this.value(i, r, c);
      },
      extent: (sheet) => {
        const i = sheet === this.sheets[si].name ? si : this.sheetIndex(sheet);
        return i < 0 ? null : this.extent(i);
      },
    };
  }
  /** a cell's value, its formula worked out */
  value(si: number, r: number, c: number): Val {
    const cell = this.sheets[si]?.cells.get(key(r, c));
    if (!cell) return null;
    if (cell.f === undefined) return cell.v;
    const k = key(r, c);
    const memo = (this.vals[si] ??= new Map());
    if (memo.has(k)) return memo.get(k)!;
    const busy = (this.busy[si] ??= new Set());
    if (busy.has(k)) return E.circ;
    busy.add(k);
    let v: Val;
    try {
      v = evaluate(cell.f, this.ctx(si));
    } catch {
      v = E.value;
    }
    busy.delete(k);
    memo.set(k, v);
    return v;
  }
  /** formulas worked out again (after any change) */
  recalc() {
    this.vals = [];
    this.busy = [];
  }
  isErr(v: Val): v is FErr {
    return v instanceof FErr;
  }

  // ------------------------------------------------------------ changes (each one undoable)
  /** call before a change: the state it can go back to */
  begin() {
    this.undoStack.push({ sheets: this.sheets.map(cloneSheet), active: this.active });
    if (this.undoStack.length > 200) this.undoStack.shift();
    this.redoStack = [];
    this.dirty = true;
  }
  undo(): boolean {
    const s = this.undoStack.pop();
    if (!s) return false;
    this.redoStack.push({ sheets: this.sheets.map(cloneSheet), active: this.active });
    this.sheets = s.sheets;
    this.active = Math.min(s.active, this.sheets.length - 1);
    this.recalc();
    this.dirty = true;
    return true;
  }
  redo(): boolean {
    const s = this.redoStack.pop();
    if (!s) return false;
    this.undoStack.push({ sheets: this.sheets.map(cloneSheet), active: this.active });
    this.sheets = s.sheets;
    this.active = Math.min(s.active, this.sheets.length - 1);
    this.recalc();
    this.dirty = true;
    return true;
  }
  get canUndo() {
    return this.undoStack.length > 0;
  }
  get canRedo() {
    return this.redoStack.length > 0;
  }

  setCell(si: number, r: number, c: number, cell: Cell | null) {
    const s = this.sheets[si];
    const k = key(r, c);
    if (!cell || (cell.v === null && cell.f === undefined && !cell.st)) s.cells.delete(k);
    else s.cells.set(k, cell);
  }
  /** style changes on every cell of a block (empty cells get a styled blank) */
  styleRange(si: number, r0: number, c0: number, r1: number, c1: number, change: (s: CellStyle) => CellStyle) {
    const s = this.sheets[si];
    for (let r = r0; r <= r1; r++)
      for (let c = c0; c <= c1; c++) {
        const old = s.cells.get(key(r, c));
        const st = this.styleId(change({ ...this.style(old?.st) }));
        this.setCell(si, r, c, { v: old?.v ?? null, f: old?.f, st: st || undefined });
      }
  }

  /** rows (axis "r") or columns put in at `at` (n > 0) or taken out (n < 0), references everywhere following */
  shift(si: number, axis: "r" | "c", at: number, n: number) {
    const s = this.sheets[si];
    const moved = new Map<number, Cell>();
    for (const [k, cell] of s.cells) {
      let r = keyR(k), c = keyC(k);
      const v = axis === "r" ? r : c;
      if (n < 0 && v >= at && v < at - n) continue;
      if (v >= at) {
        if (axis === "r") r += n;
        else c += n;
      }
      moved.set(key(r, c), cell);
    }
    s.cells = moved;
    const shiftMap = (m: Map<number, number>) => {
      const out = new Map<number, number>();
      for (const [i, w] of m) {
        if (n < 0 && i >= at && i < at - n) continue;
        out.set(i >= at ? i + n : i, w);
      }
      return out;
    };
    const shiftSet = (m: Set<number>) => new Set([...m].filter((i) => !(n < 0 && i >= at && i < at - n)).map((i) => (i >= at ? i + n : i)));
    if (axis === "r") {
      s.rowH = shiftMap(s.rowH);
      s.hiddenRows = shiftSet(s.hiddenRows);
    } else {
      s.colW = shiftMap(s.colW);
      s.hiddenCols = shiftSet(s.hiddenCols);
    }
    const moveRect = <T extends Rect>(m: T): T => {
      const a0 = axis === "r" ? m.r0 : m.c0, a1 = axis === "r" ? m.r1 : m.c1;
      let b0 = a0, b1 = a1;
      if (n > 0) {
        if (a0 >= at) b0 += n;
        if (a1 >= at) b1 += n;
      } else {
        const d0 = at, d1 = at - n - 1;
        const cut = (x: number, end: boolean) => (x > d1 ? x + n : x >= d0 ? (end ? d0 - 1 : d0) : x);
        b0 = cut(a0, false);
        b1 = cut(a1, true);
      }
      return axis === "r" ? { ...m, r0: b0, r1: b1 } : { ...m, c0: b0, c1: b1 };
    };
    const live = (m: Rect) => m.r1 >= m.r0 && m.c1 >= m.c0;
    s.merges = s.merges.map(moveRect).filter((m) => live(m) && (m.r1 > m.r0 || m.c1 > m.c0));
    if (s.filter) {
      const f = moveRect(s.filter);
      if (axis === "c") {
        // the filtered columns follow their column
        const show = new Map<number, string[]>();
        for (const [c, v] of f.show) if (!(n < 0 && c >= at && c < at - n)) show.set(c >= at ? c + n : c, v);
        f.show = show;
      }
      s.filter = live(f) ? f : undefined;
    }
    if (s.cf) s.cf = s.cf.map((x) => ({ ...x, ranges: x.ranges.map(moveRect).filter(live) })).filter((x) => x.ranges.length);
    for (const sh of this.sheets)
      if (sh.charts) sh.charts = sh.charts.map((ch) => ((ch.sheet ?? sh.name) === s.name ? { ...ch, ref: moveRect(ch.ref) } : ch)).filter((ch) => live(ch.ref));
    for (const sh of this.sheets)
      for (const [k, cell] of sh.cells) if (cell.f !== undefined) {
        const f = adjustFormula(cell.f, sh.name, s.name, axis, at, n);
        if (f !== cell.f) sh.cells.set(k, { ...cell, f });
      }
  }

  renameSheet(si: number, name: string) {
    const old = this.sheets[si].name;
    this.sheets[si].name = name;
    for (const sh of this.sheets)
      for (const [k, cell] of sh.cells) if (cell.f !== undefined && cell.f.includes(old)) sh.cells.set(k, { ...cell, f: renameSheetInFormula(cell.f, old, name) });
    for (const sh of this.sheets) for (const ch of sh.charts ?? []) if (ch.sheet === old) ch.sheet = name;
  }

  mergeAt(si: number, r: number, c: number): Merge | undefined {
    return this.sheets[si].merges.find((m) => r >= m.r0 && r <= m.r1 && c >= m.c0 && c <= m.c1);
  }
  colWidth(si: number, c: number) {
    const s = this.sheets[si];
    return s.hiddenCols.has(c) ? 0 : (s.colW.get(c) ?? s.defColW);
  }
  rowHeight(si: number, r: number) {
    const s = this.sheets[si];
    return s.hiddenRows.has(r) ? 0 : (s.rowH.get(r) ?? s.defRowH);
  }
}
