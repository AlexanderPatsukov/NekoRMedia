// Spreadsheet formulas: parsed, evaluated, moved when copied, and taken in as typed in a Ukrainian or Russian Excel
// (";" between arguments, a decimal comma, СУММ/СУМ for SUM).
import { amountWords } from "./words";
import { formatValue, fromSerial, LOC_EN, LOC_RU, toSerial } from "./numfmt";

export class FErr {
  code: string;
  constructor(code: string) {
    this.code = code;
  }
  toString() {
    return this.code;
  }
}
export const E = {
  div0: new FErr("#DIV/0!"),
  value: new FErr("#VALUE!"),
  ref: new FErr("#REF!"),
  name: new FErr("#NAME?"),
  na: new FErr("#N/A"),
  num: new FErr("#NUM!"),
  circ: new FErr("#CIRC!"),
};
export type Val = number | string | boolean | null | FErr;
export type Grid = Val[][];

export interface Ref {
  r: number; // -1: a whole column
  c: number; // -1: a whole row
  ar: boolean;
  ac: boolean;
}
type Node =
  | { k: "num"; v: number }
  | { k: "str"; v: string }
  | { k: "bool"; v: boolean }
  | { k: "err"; v: FErr }
  | { k: "ref"; sheet?: string; a: Ref; b?: Ref }
  | { k: "un"; op: string; x: Node }
  | { k: "pct"; x: Node }
  | { k: "bin"; op: string; a: Node; b: Node }
  | { k: "fn"; name: string; args: Node[] }
  | { k: "name"; name: string };

export const colName = (c: number) => {
  let s = "";
  c++;
  while (c > 0) {
    const m = (c - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    c = Math.floor((c - 1) / 26);
  }
  return s;
};
export const colIndex = (s: string) => {
  let n = 0;
  for (const ch of s.toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64;
  return n - 1;
};
export const cellName = (r: number, c: number) => colName(c) + (r + 1);
export function parseCell(s: string): { r: number; c: number } | null {
  const m = /^\$?([A-Za-z]{1,3})\$?(\d+)$/.exec(s.trim());
  return m ? { r: +m[2] - 1, c: colIndex(m[1]) } : null;
}

// ------------------------------------------------------------------ tokens
type Tok =
  | { t: "num"; v: number; s: string }
  | { t: "str"; v: string; s: string }
  | { t: "err"; v: string; s: string }
  | { t: "ref"; s: string; sheet?: string; a: Ref; b?: Ref }
  | { t: "name"; v: string; s: string }
  | { t: "op"; v: string; s: string }
  | { t: "lp" | "rp" | "sep"; s: string }
  | { t: "ws"; s: string };

const SHEET_RE = /(?:'((?:[^']|'')+)'|([A-Za-z_\u0400-\u04FF][\w.\u0400-\u04FF]*))!/y;
const CELL_RE = /(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7})/y;
const COL_RE = /(\$?)([A-Za-z]{1,3}):(\$?)([A-Za-z]{1,3})/y;
const ROW_RE = /(\$?)(\d{1,7}):(\$?)(\d{1,7})/y;
const WORDCH = /[\w.\u0400-\u04FF]/;

function scanRef(s: string, i: number): { end: number; sheet?: string; a: Ref; b?: Ref } | null {
  let p = i, sheet: string | undefined;
  SHEET_RE.lastIndex = p;
  const sm = SHEET_RE.exec(s);
  if (sm) {
    sheet = sm[1] !== undefined ? sm[1].replace(/''/g, "'") : sm[2];
    p = SHEET_RE.lastIndex;
  }
  const after = (e: number) => e >= s.length || !(WORDCH.test(s[e]) || s[e] === "(" || s[e] === "!");
  CELL_RE.lastIndex = p;
  const cm = CELL_RE.exec(s);
  if (cm && after(CELL_RE.lastIndex) || (cm && s[CELL_RE.lastIndex] === ":")) {
    const a: Ref = { ac: !!cm[1], c: colIndex(cm[2]), ar: !!cm[3], r: +cm[4] - 1 };
    let end = CELL_RE.lastIndex;
    if (s[end] === ":") {
      CELL_RE.lastIndex = end + 1;
      const cm2 = CELL_RE.exec(s);
      if (cm2 && after(CELL_RE.lastIndex)) return { end: CELL_RE.lastIndex, sheet, a, b: { ac: !!cm2[1], c: colIndex(cm2[2]), ar: !!cm2[3], r: +cm2[4] - 1 } };
      if (!after(end)) return null;
    }
    if (after(end)) return { end, sheet, a };
  }
  COL_RE.lastIndex = p;
  const col = COL_RE.exec(s);
  if (col && after(COL_RE.lastIndex)) return { end: COL_RE.lastIndex, sheet, a: { r: -1, c: colIndex(col[2]), ar: false, ac: !!col[1] }, b: { r: -1, c: colIndex(col[4]), ar: false, ac: !!col[3] } };
  ROW_RE.lastIndex = p;
  const row = ROW_RE.exec(s);
  if (row && after(ROW_RE.lastIndex)) return { end: ROW_RE.lastIndex, sheet, a: { r: +row[2] - 1, c: -1, ar: !!row[1], ac: false }, b: { r: +row[4] - 1, c: -1, ar: !!row[3], ac: false } };
  return null;
}

/** `sep`: the argument separator as typed; with ";" a comma is the decimal point */
function tokenize(src: string, sep = ","): Tok[] {
  const out: Tok[] = [];
  const dec = sep === ";" ? "," : ".";
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      let j = i;
      while (j < src.length && /\s/.test(src[j])) j++;
      out.push({ t: "ws", s: src.slice(i, j) });
      i = j;
      continue;
    }
    if (ch === '"') {
      let j = i + 1, v = "";
      for (; j < src.length; j++) {
        if (src[j] === '"') {
          if (src[j + 1] === '"') {
            v += '"';
            j++;
          } else break;
        } else v += src[j];
      }
      out.push({ t: "str", v, s: src.slice(i, j + 1) });
      i = j + 1;
      continue;
    }
    if (ch === "#") {
      const m = /^#(DIV\/0!|VALUE!|REF!|NAME\?|N\/A|NUM!|NULL!|CIRC!)/i.exec(src.slice(i));
      if (m) {
        out.push({ t: "err", v: m[0].toUpperCase(), s: m[0] });
        i += m[0].length;
        continue;
      }
    }
    const num = new RegExp(`^(\\d+(?:\\${dec}\\d*)?|\\${dec}\\d+)(?:[eE][+-]?\\d+)?`).exec(src.slice(i));
    if (num && !(/[A-Za-z]/.test(src[i + num[0].length] ?? "") && /^\d+$/.test(num[0])) && src[i + num[0].length] !== ":") {
      out.push({ t: "num", v: parseFloat(num[0].replace(dec, ".")), s: num[0] });
      i += num[0].length;
      continue;
    }
    const ref = scanRef(src, i);
    if (ref) {
      out.push({ t: "ref", s: src.slice(i, ref.end), sheet: ref.sheet, a: ref.a, b: ref.b });
      i = ref.end;
      continue;
    }
    const nm = /^[A-Za-z_\u0400-\u04FF][\w.\u0400-\u04FF]*/.exec(src.slice(i));
    if (nm) {
      out.push({ t: "name", v: nm[0], s: nm[0] });
      i += nm[0].length;
      continue;
    }
    if (ch === "(") out.push({ t: "lp", s: ch });
    else if (ch === ")") out.push({ t: "rp", s: ch });
    else if (ch === sep) out.push({ t: "sep", s: ch });
    else {
      const op = /^(<=|>=|<>|[-+*/^&=<>%])/.exec(src.slice(i));
      if (!op) throw E.name;
      out.push({ t: "op", v: op[0], s: op[0] });
      i += op[0].length;
      continue;
    }
    i++;
  }
  return out;
}

// ------------------------------------------------------------------ names typed in another language
const ALIAS: Record<string, string> = {
  СУММ: "SUM", СУМ: "SUM", СРЗНАЧ: "AVERAGE", СЕРЗНАЧ: "AVERAGE", МИН: "MIN", МАКС: "MAX", МІН: "MIN",
  СЧЁТ: "COUNT", СЧЕТ: "COUNT", РАХУНОК: "COUNT", СЧЁТЗ: "COUNTA", СЧЕТЗ: "COUNTA", РАХУНОКЗ: "COUNTA",
  ЕСЛИ: "IF", ЯКЩО: "IF", ЕСЛИОШИБКА: "IFERROR", ЯКЩОПОМИЛКА: "IFERROR", И: "AND", ІІ: "AND", ИЛИ: "OR", АБО: "OR", НЕ: "NOT",
  ОКРУГЛ: "ROUND", ОКРУГЛВВЕРХ: "ROUNDUP", ОКРУГЛВНИЗ: "ROUNDDOWN", ОКРУГЛИТИ: "ROUND", ЦЕЛОЕ: "INT", ЦІЛЕ: "INT",
  ABS: "ABS", ОСТАТ: "MOD", ЗАЛИШОК: "MOD", СТЕПЕНЬ: "POWER", КОРЕНЬ: "SQRT", КОРІНЬ: "SQRT", ПРОИЗВЕД: "PRODUCT", ДОБУТОК: "PRODUCT",
  СУММЕСЛИ: "SUMIF", СУМЯКЩО: "SUMIF", СУММЕСЛИМН: "SUMIFS", СУМЯКЩОМН: "SUMIFS", СЧЁТЕСЛИ: "COUNTIF", СЧЕТЕСЛИ: "COUNTIF", РАХУНОКЯКЩО: "COUNTIF",
  СЧЁТЕСЛИМН: "COUNTIFS", СЧЕТЕСЛИМН: "COUNTIFS", СРЗНАЧЕСЛИ: "AVERAGEIF",
  ВПР: "VLOOKUP", ГПР: "HLOOKUP", ИНДЕКС: "INDEX", ІНДЕКС: "INDEX", ПОИСКПОЗ: "MATCH", ПОШУКПОЗ: "MATCH",
  СЦЕПИТЬ: "CONCATENATE", ЗЧЕПИТИ: "CONCATENATE", СЦЕП: "CONCAT", ЛЕВСИМВ: "LEFT", ЛІВБ: "LEFT", ПРАВСИМВ: "RIGHT", ПРАВБ: "RIGHT",
  ПСТР: "MID", ДЛСТР: "LEN", ДОВЖСТР: "LEN", ПРОПИСН: "UPPER", СТРОЧН: "LOWER", СЖПРОБЕЛЫ: "TRIM", ПОДСТАВИТЬ: "SUBSTITUTE",
  ТЕКСТ: "TEXT", ЗНАЧЕН: "VALUE", СЕГОДНЯ: "TODAY", СЬОГОДНІ: "TODAY", ТДАТА: "NOW", ДАТА: "DATE", ГОД: "YEAR", РІК: "YEAR",
  МЕСЯЦ: "MONTH", МІСЯЦЬ: "MONTH", ДЕНЬ: "DAY", КОНМЕСЯЦА: "EOMONTH", ДАТАМЕС: "EDATE", ДНИ: "DAYS",
  СУММПРОИЗВ: "SUMPRODUCT", СУМДОБ: "SUMPRODUCT", ЕПУСТО: "ISBLANK", ЕЧИСЛО: "ISNUMBER", ЕТЕКСТ: "ISTEXT", ЕОШИБКА: "ISERROR",
  ЗНАК: "SIGN", ОКРВВЕРХ: "CEILING", ОКРВНИЗ: "FLOOR", НАИБОЛЬШИЙ: "LARGE", НАИМЕНЬШИЙ: "SMALL", ПИ: "PI",
  ПРОПИСЬ: "SUMWORDS", ПРОПИСОМ: "SUMWORDS", СУММАПРОПИСЬЮ: "SUMWORDS", СУМАПРОПИСОМ: "SUMWORDS",
  ИСТИНА: "TRUE", ЛОЖЬ: "FALSE", ІСТИНА: "TRUE", ХИБНІСТЬ: "FALSE",
};

const join = (toks: Tok[]) => toks.map((x) => x.s).join("");

/**
 * A formula as the user typed it, made into the stored form (English names, "," between arguments, "." decimals).
 * The text has its leading "=" taken off. Typed with ";" the comma is a decimal point, as in a Ukrainian Excel.
 */
export function normalizeFormula(text: string): string {
  const semi = hasOutsideStrings(text, ";");
  const toks = tokenize(text, semi ? ";" : ",");
  for (let i = 0; i < toks.length; i++) {
    const tk = toks[i];
    if (tk.t === "sep") tk.s = ",";
    else if (tk.t === "num" && semi) tk.s = tk.s.replace(",", ".");
    else if (tk.t === "ref") tk.s = tokText(tk, false);
    else if (tk.t === "name") {
      const up = tk.v.toUpperCase();
      const en = ALIAS[up];
      tk.s = en ?? up;
    }
  }
  return join(toks);
}
function hasOutsideStrings(s: string, ch: string) {
  let q = false;
  for (const c of s) {
    if (c === '"') q = !q;
    else if (c === ch && !q) return true;
  }
  return false;
}
/** the stored form shown the way a Ukrainian or Russian Excel shows it (";" and a decimal comma) */
export function localFormula(f: string, semicolons: boolean): string {
  if (!semicolons) return f;
  try {
    const toks = tokenize(f, ",");
    for (const tk of toks) {
      if (tk.t === "sep") tk.s = ";";
      else if (tk.t === "num") tk.s = tk.s.replace(".", ",");
    }
    return join(toks);
  } catch {
    return f;
  }
}

// ------------------------------------------------------------------ moving references
const quoteSheet = (s: string) => (/^[A-Za-z_\u0400-\u04FF][\w.\u0400-\u04FF]*$/.test(s) && !/^[A-Za-z]{1,3}\d+$/.test(s) ? s : `'${s.replace(/'/g, "''")}'`);
function refText(a: Ref): string {
  if (a.r < 0) return `${a.ac ? "$" : ""}${colName(a.c)}`;
  if (a.c < 0) return `${a.ar ? "$" : ""}${a.r + 1}`;
  return `${a.ac ? "$" : ""}${colName(a.c)}${a.ar ? "$" : ""}${a.r + 1}`;
}
function tokText(tk: Extract<Tok, { t: "ref" }>, bad: boolean): string {
  if (bad) return "#REF!";
  return (tk.sheet !== undefined ? quoteSheet(tk.sheet) + "!" : "") + refText(tk.a) + (tk.b ? ":" + refText(tk.b) : "");
}

/** A formula copied `dr` rows down and `dc` columns right: its relative references move with it. */
export function shiftFormula(f: string, dr: number, dc: number): string {
  try {
    const toks = tokenize(f);
    for (const tk of toks) {
      if (tk.t !== "ref") continue;
      let bad = false;
      for (const x of [tk.a, tk.b]) {
        if (!x) continue;
        if (!x.ar && x.r >= 0) x.r += dr;
        if (!x.ac && x.c >= 0) x.c += dc;
        if ((x.r < 0 && x.c < 0) || x.r < -1 || x.c < -1 || (x.r === -1 && tk.a.r !== -1) ) bad = true;
      }
      tk.s = tokText(tk, bad);
    }
    return join(toks);
  } catch {
    return f;
  }
}

/**
 * References after rows (axis "r") or columns ("c") were put in at `at` (n > 0) or taken out (n < 0) on sheet
 * `sheet`; `own` is the sheet the formula is on. A reference to a removed cell becomes #REF!.
 */
export function adjustFormula(f: string, own: string, sheet: string, axis: "r" | "c", at: number, n: number): string {
  try {
    const toks = tokenize(f);
    let changed = false;
    for (const tk of toks) {
      if (tk.t !== "ref") continue;
      if ((tk.sheet ?? own) !== sheet) continue;
      let bad = false;
      const one = (x: Ref, end: boolean) => {
        const v = x[axis];
        if (v < 0) return;
        if (n > 0) {
          if (v >= at) x[axis] = v + n;
        } else {
          const del0 = at, del1 = at - n - 1;
          if (v > del1) x[axis] = v + n;
          else if (v >= del0) {
            if (!tk.b) bad = true;
            else x[axis] = end ? del0 - 1 : del0;
          }
        }
      };
      one(tk.a, false);
      if (tk.b) {
        one(tk.b, true);
        if (tk.b[axis] >= 0 && tk.b[axis] < tk.a[axis]) bad = true;
      }
      tk.s = tokText(tk, bad);
      changed = true;
    }
    return changed ? join(toks) : f;
  } catch {
    return f;
  }
}

/** a sheet renamed: references by name follow it */
export function renameSheetInFormula(f: string, from: string, to: string): string {
  try {
    const toks = tokenize(f);
    for (const tk of toks) if (tk.t === "ref" && tk.sheet === from) {
      tk.sheet = to;
      tk.s = tokText(tk, false);
    }
    return join(toks);
  } catch {
    return f;
  }
}

/** the cells a formula's references cover, for highlighting while editing */
export function formulaRefs(f: string): { sheet?: string; r0: number; c0: number; r1: number; c1: number }[] {
  try {
    return tokenize(f)
      .filter((x): x is Extract<Tok, { t: "ref" }> => x.t === "ref")
      .map((x) => {
        const b = x.b ?? x.a;
        return { sheet: x.sheet, r0: Math.min(x.a.r, b.r), c0: Math.min(x.a.c, b.c), r1: Math.max(x.a.r, b.r), c1: Math.max(x.a.c, b.c) };
      });
  } catch {
    return [];
  }
}

// ------------------------------------------------------------------ parsing
const PREC: Record<string, number> = { "=": 1, "<>": 1, "<": 1, ">": 1, "<=": 1, ">=": 1, "&": 2, "+": 3, "-": 3, "*": 4, "/": 4, "^": 5 };
const parsed = new Map<string, Node | FErr>();
export function parse(f: string): Node | FErr {
  let n = parsed.get(f);
  if (n) return n;
  try {
    const toks = tokenize(f).filter((x) => x.t !== "ws");
    let i = 0;
    const peek = () => toks[i];
    const expr = (min: number): Node => {
      let a = unary();
      for (;;) {
        const tk = peek();
        if (!tk || tk.t !== "op" || !(tk.v in PREC) || PREC[tk.v] < min) break;
        i++;
        const p = PREC[tk.v];
        const b = expr(tk.v === "^" ? p + 1 : p + 1);
        a = { k: "bin", op: tk.v, a, b };
      }
      return a;
    };
    const unary = (): Node => {
      const tk = peek();
      if (tk && tk.t === "op" && (tk.v === "-" || tk.v === "+")) {
        i++;
        return { k: "un", op: tk.v, x: unary() };
      }
      let x = primary();
      while (peek()?.t === "op" && (peek() as any).v === "%") {
        i++;
        x = { k: "pct", x };
      }
      return x;
    };
    const primary = (): Node => {
      const tk = toks[i++];
      if (!tk) throw E.value;
      switch (tk.t) {
        case "num":
          return { k: "num", v: tk.v };
        case "str":
          return { k: "str", v: tk.v };
        case "err":
          return { k: "err", v: new FErr(tk.v) };
        case "ref":
          return { k: "ref", sheet: tk.sheet, a: tk.a, b: tk.b };
        case "lp": {
          const x = expr(0);
          if (toks[i++]?.t !== "rp") throw E.value;
          return x;
        }
        case "name": {
          const up = tk.v.toUpperCase();
          if (peek()?.t === "lp") {
            i++;
            const args: Node[] = [];
            if (peek()?.t === "rp") i++;
            else
              for (;;) {
                if (peek()?.t === "sep" || peek()?.t === "rp") args.push({ k: "str", v: "\u0000" });
                else args.push(expr(0));
                const s = toks[i++];
                if (s?.t === "rp") break;
                if (s?.t !== "sep") throw E.value;
              }
            return { k: "fn", name: ALIAS[up] ?? up, args };
          }
          if (up === "TRUE" || ALIAS[up] === "TRUE") return { k: "bool", v: true };
          if (up === "FALSE" || ALIAS[up] === "FALSE") return { k: "bool", v: false };
          return { k: "name", name: up };
        }
      }
      throw E.value;
    };
    n = expr(0);
    if (i < toks.length) throw E.value;
  } catch (e) {
    n = e instanceof FErr ? e : E.value;
  }
  parsed.set(f, n);
  return n;
}

// ------------------------------------------------------------------ evaluating
export interface Ctx {
  sheet: string;
  /** a cell's value (formulas worked out); undefined sheet: the formula's own */
  get(sheet: string, r: number, c: number): Val;
  /** rows and columns in use, for whole-column references */
  extent(sheet: string): { rows: number; cols: number } | null;
  lang: "uk" | "ru" | "en";
}

type V = Val | Grid;
const isGrid = (v: V): v is Grid => Array.isArray(v);
const isErr = (v: unknown): v is FErr => v instanceof FErr;

function scalar(v: V): Val {
  return isGrid(v) ? (v[0]?.[0] ?? null) : v;
}
function num(v: V): number | FErr {
  const s = scalar(v);
  if (isErr(s)) return s;
  if (s === null || s === "") return 0;
  if (typeof s === "number") return s;
  if (typeof s === "boolean") return s ? 1 : 0;
  const n = toNumber(s);
  return n === null ? E.value : n;
}
/** text that reads as a number: "1 234,5", "12%", "14.12.2026" */
export function toNumber(s: string): number | null {
  const t = s.trim().replace(/[\u00a0 ]/g, "");
  if (!t) return null;
  if (/^[-+]?(\d+([.,]\d*)?|[.,]\d+)([eE][-+]?\d+)?%?$/.test(t)) {
    const pct = t.endsWith("%");
    const v = parseFloat(t.replace("%", "").replace(",", "."));
    return pct ? v / 100 : v;
  }
  const d = /^(\d{1,2})[./](\d{1,2})[./](\d{2,4})$/.exec(t);
  if (d) {
    let y = +d[3];
    if (y < 100) y += y < 30 ? 2000 : 1900;
    const m = +d[2], day = +d[1];
    if (m >= 1 && m <= 12 && day >= 1 && day <= 31) return toSerial(y, m, day);
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
  if (iso) return toSerial(+iso[1], +iso[2], +iso[3]);
  return null;
}
function str(v: V, ctx: Ctx): string | FErr {
  const s = scalar(v);
  if (isErr(s)) return s;
  if (s === null) return "";
  if (typeof s === "boolean") return s ? "TRUE" : "FALSE";
  if (typeof s === "number") return formatValue(s, "General", ctx.lang === "en" ? LOC_EN : LOC_RU).text;
  return s;
}
function bool(v: V): boolean | FErr {
  const s = scalar(v);
  if (isErr(s)) return s;
  if (typeof s === "boolean") return s;
  if (typeof s === "number") return s !== 0;
  if (s === null || s === "") return false;
  const u = s.toUpperCase();
  if (u === "TRUE") return true;
  if (u === "FALSE") return false;
  return E.value;
}
function flat(vs: V[]): Val[] {
  const out: Val[] = [];
  for (const v of vs) {
    if (isGrid(v)) for (const row of v) out.push(...row);
    else out.push(v);
  }
  return out;
}

function getRange(n: Extract<Node, { k: "ref" }>, ctx: Ctx): V {
  const sh = n.sheet ?? ctx.sheet;
  const ext = ctx.extent(sh);
  if (!ext) return E.ref;
  const b = n.b ?? n.a;
  let r0 = Math.min(n.a.r, b.r), r1 = Math.max(n.a.r, b.r), c0 = Math.min(n.a.c, b.c), c1 = Math.max(n.a.c, b.c);
  if (n.a.r < 0) {
    r0 = 0;
    r1 = ext.rows - 1;
  }
  if (n.a.c < 0) {
    c0 = 0;
    c1 = ext.cols - 1;
  }
  if (!n.b) return ctx.get(sh, n.a.r, n.a.c);
  const g: Grid = [];
  for (let r = r0; r <= r1; r++) {
    const row: Val[] = [];
    for (let c = c0; c <= c1; c++) row.push(ctx.get(sh, r, c));
    g.push(row);
  }
  return g;
}

function cmp(a: Val, b: Val): number {
  const rank = (x: Val) => (typeof x === "number" || x === null ? 0 : typeof x === "string" ? 1 : 2);
  if (a === null && typeof b === "string") a = "";
  if (b === null && typeof a === "string") b = "";
  if (a === null) a = 0;
  if (b === null) b = 0;
  const ra = rank(a), rb = rank(b);
  if (ra !== rb) return ra - rb;
  if (typeof a === "string" && typeof b === "string") return a.toLowerCase().localeCompare(b.toLowerCase());
  return (a as number) < (b as number) ? -1 : (a as number) > (b as number) ? 1 : 0;
}

function evalNode(n: Node, ctx: Ctx): V {
  switch (n.k) {
    case "num":
      return n.v;
    case "str":
      return n.v;
    case "bool":
      return n.v;
    case "err":
      return n.v;
    case "name":
      return E.name;
    case "ref":
      if (n.a.r < -1 || n.a.c < -1) return E.ref;
      return getRange(n, ctx);
    case "un": {
      const v = num(evalNode(n.x, ctx));
      return isErr(v) ? v : n.op === "-" ? -v : v;
    }
    case "pct": {
      const v = num(evalNode(n.x, ctx));
      return isErr(v) ? v : v / 100;
    }
    case "bin": {
      const a = evalNode(n.a, ctx), b = evalNode(n.b, ctx);
      if (n.op === "&") {
        const x = str(a, ctx), y = str(b, ctx);
        return isErr(x) ? x : isErr(y) ? y : x + y;
      }
      if (["=", "<>", "<", ">", "<=", ">="].includes(n.op)) {
        const x = scalar(a), y = scalar(b);
        if (isErr(x)) return x;
        if (isErr(y)) return y;
        const c = cmp(x, y);
        return n.op === "=" ? c === 0 : n.op === "<>" ? c !== 0 : n.op === "<" ? c < 0 : n.op === ">" ? c > 0 : n.op === "<=" ? c <= 0 : c >= 0;
      }
      const x = num(a), y = num(b);
      if (isErr(x)) return x;
      if (isErr(y)) return y;
      switch (n.op) {
        case "+":
          return round15(x + y);
        case "-":
          return round15(x - y);
        case "*":
          return x * y;
        case "/":
          return y === 0 ? E.div0 : x / y;
        case "^":
          return Math.pow(x, y);
      }
      return E.value;
    }
    case "fn": {
      const f = FN[n.name];
      if (!f) return E.name;
      try {
        return f(n.args, ctx);
      } catch (e) {
        return e instanceof FErr ? e : E.value;
      }
    }
  }
}
/** 0.1+0.2 shows 0.3, as in Excel */
const round15 = (v: number) => (Math.abs(v) < 1e15 ? +v.toPrecision(15) : v);

export function evaluate(f: string, ctx: Ctx): Val {
  const n = parse(f);
  if (isErr(n)) return n;
  const v = evalNode(n, ctx);
  const s = isGrid(v) ? (v.length === 1 && v[0].length === 1 ? v[0][0] : (v[0]?.[0] ?? null)) : v;
  return s === null ? 0 : s;
}

// ------------------------------------------------------------------ functions
type Fn = (args: Node[], ctx: Ctx) => V;
const ev = (a: Node | undefined, ctx: Ctx): V => (a ? (a.k === "str" && a.v === "\u0000" ? null : evalNode(a, ctx)) : null);
const omitted = (a: Node | undefined) => !a || (a.k === "str" && a.v === "\u0000");
function nums(args: Node[], ctx: Ctx, countText = false): number[] {
  const out: number[] = [];
  for (const a of args) {
    const v = ev(a, ctx);
    if (isGrid(v)) {
      for (const row of v) for (const x of row) {
        if (isErr(x)) throw x;
        if (typeof x === "number") out.push(x);
      }
    } else {
      if (isErr(v)) throw v;
      if (typeof v === "number") out.push(v);
      else if (typeof v === "boolean") out.push(v ? 1 : 0);
      else if (typeof v === "string") {
        const n = toNumber(v);
        if (n === null) {
          if (!countText) throw E.value;
        } else out.push(n);
      }
    }
  }
  return out;
}
const N1 = (args: Node[], ctx: Ctx, i: number): number => {
  const v = num(ev(args[i], ctx));
  if (isErr(v)) throw v;
  return v;
};
const S1 = (args: Node[], ctx: Ctx, i: number): string => {
  const v = str(ev(args[i], ctx), ctx);
  if (isErr(v)) throw v;
  return v;
};
const grid = (v: V): Grid => (isGrid(v) ? v : [[v]]);

/** a criterion of SUMIF/COUNTIF: ">100", "<>", "Київ*", 5 */
function criterion(c: Val): (x: Val) => boolean {
  if (typeof c === "number" || typeof c === "boolean") return (x) => cmp(x, c) === 0 && typeof x === typeof c;
  if (isErr(c)) return (x) => isErr(x) && x.code === c.code;
  const s = String(c ?? "");
  const m = /^(<=|>=|<>|<|>|=)?(.*)$/s.exec(s)!;
  const op = m[1] ?? "=", rest = m[2];
  const n = toNumber(rest);
  if (n !== null && rest.trim() !== "") {
    return (x) => {
      if (typeof x !== "number") return op === "<>";
      return op === "=" ? x === n : op === "<>" ? x !== n : op === "<" ? x < n : op === ">" ? x > n : op === "<=" ? x <= n : x >= n;
    };
  }
  if (op === "=" || op === "<>") {
    if (rest === "") return op === "=" ? (x) => x === null || x === "" : (x) => !(x === null || x === "");
    const re = new RegExp("^" + rest.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/~\*/g, "\u0001").replace(/~\?/g, "\u0002").replace(/\*/g, ".*").replace(/\?/g, ".").replace(/\u0001/g, "\\*").replace(/\u0002/g, "\\?") + "$", "is");
    return op === "=" ? (x) => re.test(x === null ? "" : String(x)) : (x) => !re.test(x === null ? "" : String(x));
  }
  return (x) => {
    if (typeof x !== "string") return false;
    const c2 = x.toLowerCase().localeCompare(rest.toLowerCase());
    return op === "<" ? c2 < 0 : op === ">" ? c2 > 0 : op === "<=" ? c2 <= 0 : c2 >= 0;
  };
}

function ifs(args: Node[], ctx: Ctx, start: number): boolean[][] | null {
  let mask: boolean[][] | null = null;
  for (let i = start; i + 1 < args.length; i += 2) {
    const g = grid(ev(args[i], ctx));
    const crit = criterion(scalar(ev(args[i + 1], ctx)));
    const m = g.map((row) => row.map((x) => crit(x)));
    mask = mask ? mask.map((row, r) => row.map((b, c) => b && !!m[r]?.[c])) : m;
  }
  return mask;
}

function roundTo(v: number, d: number, mode: "half" | "up" | "down") {
  const f = Math.pow(10, d);
  const x = +(Math.abs(v) * f).toPrecision(15);
  const r = mode === "half" ? Math.round(x) : mode === "up" ? Math.ceil(x) : Math.floor(x);
  return (Math.sign(v) * r) / f;
}

function lookupIn(vals: Val[], key: Val, exact: boolean): number {
  if (exact) {
    const crit = typeof key === "string" ? criterion(key) : (x: Val) => cmp(x, key) === 0;
    return vals.findIndex((x) => x !== null && crit(x));
  }
  let found = -1;
  for (let i = 0; i < vals.length; i++) {
    if (vals[i] === null) continue;
    if (cmp(vals[i], key) <= 0) found = i;
    else break;
  }
  return found;
}

const dateParts = (v: number) => {
  const d = fromSerial(Math.floor(v));
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
};
function dateOf(y: number, m: number, d: number) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return toSerial(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

const FN: Record<string, Fn> = {
  SUM: (a, c) => round15(nums(a, c, true).reduce((s, x) => s + x, 0)),
  AVERAGE: (a, c) => {
    const n = nums(a, c, true);
    return n.length ? n.reduce((s, x) => s + x, 0) / n.length : E.div0;
  },
  MIN: (a, c) => {
    const n = nums(a, c, true);
    return n.length ? Math.min(...n) : 0;
  },
  MAX: (a, c) => {
    const n = nums(a, c, true);
    return n.length ? Math.max(...n) : 0;
  },
  PRODUCT: (a, c) => nums(a, c, true).reduce((s, x) => s * x, 1),
  COUNT: (a, c) => flat(a.map((x) => ev(x, c))).filter((x) => typeof x === "number").length,
  COUNTA: (a, c) => flat(a.map((x) => ev(x, c))).filter((x) => x !== null && x !== "").length,
  COUNTBLANK: (a, c) => flat(a.map((x) => ev(x, c))).filter((x) => x === null || x === "").length,
  ROUND: (a, c) => roundTo(N1(a, c, 0), omitted(a[1]) ? 0 : N1(a, c, 1), "half"),
  ROUNDUP: (a, c) => roundTo(N1(a, c, 0), omitted(a[1]) ? 0 : N1(a, c, 1), "up"),
  ROUNDDOWN: (a, c) => roundTo(N1(a, c, 0), omitted(a[1]) ? 0 : N1(a, c, 1), "down"),
  TRUNC: (a, c) => roundTo(N1(a, c, 0), omitted(a[1]) ? 0 : N1(a, c, 1), "down"),
  INT: (a, c) => Math.floor(N1(a, c, 0)),
  ABS: (a, c) => Math.abs(N1(a, c, 0)),
  SIGN: (a, c) => Math.sign(N1(a, c, 0)),
  MOD: (a, c) => {
    const x = N1(a, c, 0), y = N1(a, c, 1);
    if (y === 0) return E.div0;
    return x - y * Math.floor(x / y);
  },
  POWER: (a, c) => Math.pow(N1(a, c, 0), N1(a, c, 1)),
  SQRT: (a, c) => {
    const x = N1(a, c, 0);
    return x < 0 ? E.num : Math.sqrt(x);
  },
  PI: () => Math.PI,
  CEILING: (a, c) => {
    const x = N1(a, c, 0), s = omitted(a[1]) ? 1 : N1(a, c, 1);
    return s === 0 ? 0 : Math.ceil(+(x / s).toPrecision(15)) * s;
  },
  FLOOR: (a, c) => {
    const x = N1(a, c, 0), s = omitted(a[1]) ? 1 : N1(a, c, 1);
    return s === 0 ? E.div0 : Math.floor(+(x / s).toPrecision(15)) * s;
  },
  LARGE: (a, c) => {
    const n = nums([a[0]], c, true).sort((x, y) => y - x), k = N1(a, c, 1);
    return n[k - 1] ?? E.num;
  },
  SMALL: (a, c) => {
    const n = nums([a[0]], c, true).sort((x, y) => x - y), k = N1(a, c, 1);
    return n[k - 1] ?? E.num;
  },
  IF: (a, c) => {
    const t = bool(ev(a[0], c));
    if (isErr(t)) return t;
    return t ? (a.length > 1 ? ev(a[1], c) ?? 0 : true) : a.length > 2 ? ev(a[2], c) ?? 0 : false;
  },
  IFERROR: (a, c) => {
    const v = ev(a[0], c);
    return isErr(scalar(v)) ? ev(a[1], c) ?? "" : v;
  },
  AND: (a, c) => flat(a.map((x) => ev(x, c))).filter((x) => x !== null && x !== "").every((x) => {
    const b = bool(x);
    if (isErr(b)) throw b;
    return b;
  }),
  OR: (a, c) => flat(a.map((x) => ev(x, c))).filter((x) => x !== null && x !== "").some((x) => {
    const b = bool(x);
    if (isErr(b)) throw b;
    return b;
  }),
  NOT: (a, c) => {
    const b = bool(ev(a[0], c));
    return isErr(b) ? b : !b;
  },
  SUMIF: (a, c) => {
    const rng = grid(ev(a[0], c)), crit = criterion(scalar(ev(a[1], c)));
    const sum = a.length > 2 ? grid(ev(a[2], c)) : rng;
    let s = 0;
    rng.forEach((row, r) => row.forEach((x, k) => {
      const y = sum[r]?.[k];
      if (crit(x) && typeof y === "number") s += y;
    }));
    return round15(s);
  },
  SUMIFS: (a, c) => {
    const sum = grid(ev(a[0], c)), m = ifs(a, c, 1);
    let s = 0;
    sum.forEach((row, r) => row.forEach((y, k) => {
      if (m?.[r]?.[k] && typeof y === "number") s += y;
    }));
    return round15(s);
  },
  COUNTIF: (a, c) => {
    const crit = criterion(scalar(ev(a[1], c)));
    return flat([ev(a[0], c)]).filter(crit).length;
  },
  COUNTIFS: (a, c) => (ifs(a, c, 0) ?? []).flat().filter(Boolean).length,
  AVERAGEIF: (a, c) => {
    const rng = grid(ev(a[0], c)), crit = criterion(scalar(ev(a[1], c)));
    const avg = a.length > 2 ? grid(ev(a[2], c)) : rng;
    const xs: number[] = [];
    rng.forEach((row, r) => row.forEach((x, k) => {
      const y = avg[r]?.[k];
      if (crit(x) && typeof y === "number") xs.push(y);
    }));
    return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : E.div0;
  },
  SUMPRODUCT: (a, c) => {
    const gs = a.map((x) => grid(ev(x, c)));
    let s = 0;
    gs[0].forEach((row, r) => row.forEach((_, k) => {
      let p = 1;
      for (const g of gs) {
        const v = g[r]?.[k];
        p *= typeof v === "number" ? v : 0;
      }
      s += p;
    }));
    return round15(s);
  },
  VLOOKUP: (a, c) => {
    const key = scalar(ev(a[0], c)), tbl = grid(ev(a[1], c)), col = N1(a, c, 2);
    const exact = a.length > 3 && !omitted(a[3]) ? !bool(ev(a[3], c)) : false;
    if (col < 1 || col > (tbl[0]?.length ?? 0)) return E.ref;
    const i = lookupIn(tbl.map((r) => r[0]), key, exact);
    return i < 0 ? E.na : tbl[i][col - 1] ?? 0;
  },
  HLOOKUP: (a, c) => {
    const key = scalar(ev(a[0], c)), tbl = grid(ev(a[1], c)), row = N1(a, c, 2);
    const exact = a.length > 3 && !omitted(a[3]) ? !bool(ev(a[3], c)) : false;
    if (row < 1 || row > tbl.length) return E.ref;
    const i = lookupIn(tbl[0], key, exact);
    return i < 0 ? E.na : tbl[row - 1][i] ?? 0;
  },
  INDEX: (a, c) => {
    const g = grid(ev(a[0], c));
    let r = N1(a, c, 1), k = a.length > 2 ? N1(a, c, 2) : 1;
    if (g.length === 1 && a.length === 2) {
      k = r;
      r = 1;
    }
    return g[r - 1]?.[k - 1] ?? E.ref;
  },
  MATCH: (a, c) => {
    const key = scalar(ev(a[0], c)), g = grid(ev(a[1], c));
    const vals = g.length === 1 ? g[0] : g.map((r) => r[0]);
    const type = a.length > 2 ? N1(a, c, 2) : 1;
    const i = type === 0 ? lookupIn(vals, key, true) : lookupIn(vals, key, false);
    return i < 0 ? E.na : i + 1;
  },
  CONCATENATE: (a, c) => a.map((_, i) => S1(a, c, i)).join(""),
  CONCAT: (a, c) => flat(a.map((x) => ev(x, c))).map((x) => {
    const s = str(x, c);
    if (isErr(s)) throw s;
    return s;
  }).join(""),
  TEXTJOIN: (a, c) => {
    const d = S1(a, c, 0), skip = bool(ev(a[1], c)) === true;
    return flat(a.slice(2).map((x) => ev(x, c))).filter((x) => !skip || (x !== null && x !== "")).map((x) => String(str(x, c))).join(d);
  },
  LEFT: (a, c) => S1(a, c, 0).slice(0, omitted(a[1]) ? 1 : N1(a, c, 1)),
  RIGHT: (a, c) => {
    const s = S1(a, c, 0), n = omitted(a[1]) ? 1 : N1(a, c, 1);
    return n <= 0 ? "" : s.slice(-n);
  },
  MID: (a, c) => S1(a, c, 0).substr(N1(a, c, 1) - 1, N1(a, c, 2)),
  LEN: (a, c) => S1(a, c, 0).length,
  UPPER: (a, c) => S1(a, c, 0).toUpperCase(),
  LOWER: (a, c) => S1(a, c, 0).toLowerCase(),
  PROPER: (a, c) => S1(a, c, 0).toLowerCase().replace(/(^|[^\p{L}])(\p{L})/gu, (_, p, l) => p + l.toUpperCase()),
  TRIM: (a, c) => S1(a, c, 0).trim().replace(/ +/g, " "),
  SUBSTITUTE: (a, c) => {
    const s = S1(a, c, 0), from = S1(a, c, 1), to = S1(a, c, 2);
    if (!from) return s;
    if (a.length > 3) {
      const nth = N1(a, c, 3);
      let i = -1;
      for (let k = 0; k < nth; k++) {
        i = s.indexOf(from, i + 1);
        if (i < 0) return s;
      }
      return s.slice(0, i) + to + s.slice(i + from.length);
    }
    return s.split(from).join(to);
  },
  REPT: (a, c) => S1(a, c, 0).repeat(Math.max(0, N1(a, c, 1))),
  TEXT: (a, c) => {
    const v = scalar(ev(a[0], c)), f = S1(a, c, 1);
    if (isErr(v)) return v;
    const n = typeof v === "number" ? v : typeof v === "string" ? toNumber(v) ?? v : v;
    return formatValue(n as number | string, f, c.lang === "en" ? LOC_EN : LOC_RU).text;
  },
  VALUE: (a, c) => {
    const v = scalar(ev(a[0], c));
    if (typeof v === "number") return v;
    const n = toNumber(String(v ?? ""));
    return n === null ? E.value : n;
  },
  N: (a, c) => {
    const v = scalar(ev(a[0], c));
    return typeof v === "number" ? v : typeof v === "boolean" ? +v : 0;
  },
  TODAY: () => {
    const d = new Date();
    return toSerial(d.getFullYear(), d.getMonth() + 1, d.getDate());
  },
  NOW: () => {
    const d = new Date();
    return toSerial(d.getFullYear(), d.getMonth() + 1, d.getDate()) + (d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds()) / 86400;
  },
  DATE: (a, c) => dateOf(N1(a, c, 0), N1(a, c, 1), N1(a, c, 2)),
  YEAR: (a, c) => dateParts(N1(a, c, 0)).y,
  MONTH: (a, c) => dateParts(N1(a, c, 0)).m,
  DAY: (a, c) => dateParts(N1(a, c, 0)).d,
  WEEKDAY: (a, c) => {
    const wd = fromSerial(Math.floor(N1(a, c, 0))).getUTCDay();
    const t = omitted(a[1]) ? 1 : N1(a, c, 1);
    return t === 2 ? ((wd + 6) % 7) + 1 : t === 3 ? (wd + 6) % 7 : wd + 1;
  },
  EOMONTH: (a, c) => {
    const p = dateParts(N1(a, c, 0));
    return dateOf(p.y, p.m + N1(a, c, 1) + 1, 0);
  },
  EDATE: (a, c) => {
    const p = dateParts(N1(a, c, 0)), m = N1(a, c, 1);
    const last = dateParts(dateOf(p.y, p.m + m + 1, 0)).d;
    return dateOf(p.y, p.m + m, Math.min(p.d, last));
  },
  DAYS: (a, c) => Math.floor(N1(a, c, 0)) - Math.floor(N1(a, c, 1)),
  NETWORKDAYS: (a, c) => {
    let s = Math.floor(N1(a, c, 0)), e = Math.floor(N1(a, c, 1)), sign = 1;
    if (e < s) {
      [s, e] = [e, s];
      sign = -1;
    }
    const hol = new Set(a.length > 2 ? nums([a[2]], c, true).map(Math.floor) : []);
    let n = 0;
    for (let d = s; d <= e; d++) {
      const wd = fromSerial(d).getUTCDay();
      if (wd !== 0 && wd !== 6 && !hol.has(d)) n++;
    }
    return n * sign;
  },
  ISBLANK: (a, c) => {
    const v = scalar(ev(a[0], c));
    return v === null;
  },
  ISNUMBER: (a, c) => typeof scalar(ev(a[0], c)) === "number",
  ISTEXT: (a, c) => typeof scalar(ev(a[0], c)) === "string",
  ISERROR: (a, c) => isErr(scalar(ev(a[0], c))),
  ISNA: (a, c) => {
    const v = scalar(ev(a[0], c));
    return isErr(v) && v.code === "#N/A";
  },
  NA: () => E.na,
  /** the amount in words: SUMWORDS(A1; "uk"|"ru"; "UAH"|"USD"|"EUR"|"RUB"|"") */
  SUMWORDS: (a, c) => {
    const v = N1(a, c, 0);
    const lang = omitted(a[1]) ? (c.lang === "ru" ? "ru" : "uk") : S1(a, c, 1).toLowerCase() === "ru" ? "ru" : "uk";
    const cur = omitted(a[2]) ? "UAH" : S1(a, c, 2);
    return amountWords(v, lang, cur);
  },
};

/** function names for the formula hint list */
export const FUNCTION_NAMES = Object.keys(FN).sort();
