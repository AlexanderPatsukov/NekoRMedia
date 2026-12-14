// Excel 97–2003 workbooks (.xls, BIFF8) read into a Book: sheets, values, formulas, styles, column widths, row
// heights, merges, frozen panes. A formula this app can't take keeps the value Excel saved with it.
import { Book, DEF_FONT, DEF_SIZE, key, newSheet, type Border, type BorderStyle, type Cell, type CellStyle, type Sheet } from "./book";
import { readCfb } from "./cfb";
import { colName, E, FErr, FUNCTION_NAMES, shiftFormula, type Val } from "./formula";
import { BUILTIN_FMT } from "./numfmt";

const colPx = (w: number) => Math.round(w * 7 + 5);
const ptPx = (pt: number) => Math.round((pt * 96) / 72);

/** Excel's 56 colours as they are unless the file changes them (indexes 8–63; 0–7 repeat 8–15) */
const PALETTE = (
  "000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF 00FFFF 800000 008000 000080 808000 800080 008080 C0C0C0 808080 " +
  "9999FF 993366 FFFFCC CCFFFF 660066 FF8080 0066CC CCCCFF 000080 FF00FF FFFF00 00FFFF 800080 800000 008080 0000FF " +
  "00CCFF CCFFFF CCFFCC FFFF99 99CCFF FF99CC CC99FF FFCC99 3366FF 33CCCC 99CC00 FFCC00 FF9900 FF6600 666699 969696 " +
  "003366 339966 003300 333300 993300 993366 333399 333333"
).split(" ").map((c) => "#" + c);

const LINE: (BorderStyle | undefined)[] = [undefined, "thin", "medium", "dashed", "dotted", "thick", "double", "hair", "medium", "dashed", "medium", "dotted", "medium", "medium"];

const ERRS: Record<number, FErr> = { 0x00: new FErr("#NULL!"), 0x07: E.div0, 0x0f: E.value, 0x17: E.ref, 0x1d: E.name, 0x24: E.num, 0x2a: E.na };

/** the built-in functions by their number, with their argument count (-1: any, written with its count) */
const FN: Record<number, [string, number]> = {};
(
  "0 COUNT -1|1 IF -1|2 ISNA 1|3 ISERROR 1|4 SUM -1|5 AVERAGE -1|6 MIN -1|7 MAX -1|8 ROW -1|9 COLUMN -1|10 NA 0|11 NPV -1|" +
  "12 STDEV -1|13 DOLLAR -1|14 FIXED -1|15 SIN 1|16 COS 1|17 TAN 1|18 ATAN 1|19 PI 0|20 SQRT 1|21 EXP 1|22 LN 1|23 LOG10 1|" +
  "24 ABS 1|25 INT 1|26 SIGN 1|27 ROUND 2|28 LOOKUP -1|29 INDEX -1|30 REPT 2|31 MID 3|32 LEN 1|33 VALUE 1|34 TRUE 0|35 FALSE 0|" +
  "36 AND -1|37 OR -1|38 NOT 1|39 MOD 2|40 DCOUNT 3|41 DSUM 3|42 DAVERAGE 3|43 DMIN 3|44 DMAX 3|45 DSTDEV 3|46 VAR -1|" +
  "47 DVAR 3|48 TEXT 2|56 PV -1|57 FV -1|58 NPER -1|59 PMT -1|60 RATE -1|61 MIRR 3|62 IRR -1|63 RAND 0|64 MATCH -1|" +
  "65 DATE 3|66 TIME 3|67 DAY 1|68 MONTH 1|69 YEAR 1|70 WEEKDAY -1|71 HOUR 1|72 MINUTE 1|73 SECOND 1|74 NOW 0|75 AREAS 1|" +
  "76 ROWS 1|77 COLUMNS 1|78 OFFSET -1|82 SEARCH -1|83 TRANSPOSE 1|86 TYPE 1|97 ATAN2 2|98 ASIN 1|99 ACOS 1|100 CHOOSE -1|" +
  "101 HLOOKUP -1|102 VLOOKUP -1|105 ISREF 1|109 LOG -1|111 CHAR 1|112 LOWER 1|113 UPPER 1|114 PROPER 1|115 LEFT -1|" +
  "116 RIGHT -1|117 EXACT 2|118 TRIM 1|119 REPLACE 4|120 SUBSTITUTE -1|121 CODE 1|124 FIND -1|125 CELL -1|126 ISERR 1|" +
  "127 ISTEXT 1|128 ISNUMBER 1|129 ISBLANK 1|130 T 1|131 N 1|140 DATEVALUE 1|141 TIMEVALUE 1|142 SLN 3|143 SYD 4|144 DDB -1|" +
  "148 INDIRECT -1|162 CLEAN 1|163 MDETERM 1|164 MINVERSE 1|165 MMULT 2|167 IPMT -1|168 PPMT -1|169 COUNTA -1|183 PRODUCT -1|" +
  "184 FACT 1|189 DPRODUCT 3|190 ISNONTEXT 1|193 STDEVP -1|194 VARP -1|195 DSTDEVP 3|196 DVARP 3|197 TRUNC -1|198 ISLOGICAL 1|" +
  "199 DCOUNTA 3|212 ROUNDUP 2|213 ROUNDDOWN 2|216 RANK -1|219 ADDRESS -1|220 DAYS360 -1|221 TODAY 0|222 VDB -1|227 MEDIAN -1|" +
  "228 SUMPRODUCT -1|229 SINH 1|230 COSH 1|231 TANH 1|232 ASINH 1|233 ACOSH 1|234 ATANH 1|235 DGET 3|247 DB -1|252 FREQUENCY 2|" +
  "261 ERROR.TYPE 1|269 AVEDEV -1|276 COMBIN 2|279 EVEN 1|285 FLOOR 2|288 CEILING 2|298 ODD 1|299 PERMUT 2|307 CORREL 2|" +
  "318 DEVSQ -1|319 GEOMEAN -1|320 HARMEAN -1|321 SUMSQ -1|325 LARGE 2|326 SMALL 2|327 QUARTILE 2|328 PERCENTILE 2|330 MODE -1|" +
  "336 CONCATENATE -1|337 POWER 2|342 RADIANS 1|343 DEGREES 1|344 SUBTOTAL -1|345 SUMIF -1|346 COUNTIF 2|347 COUNTBLANK 1|" +
  "351 DATEDIF 3|354 ROMAN -1|359 HYPERLINK -1|361 AVERAGEA -1|362 MAXA -1|363 MINA -1|255 #ADDIN -1"
)
  .split("|")
  .forEach((s) => {
    const [n, name, a] = s.split(" ");
    FN[+n] = [name, +a];
  });
const KNOWN = new Set(FUNCTION_NAMES.map((n) => n.toUpperCase()));

/** a little-endian reader over one record, or a record and its CONTINUE records */
class Rd {
  chunks: Uint8Array[];
  ci = 0;
  p = 0;
  constructor(chunks: Uint8Array[]) {
    this.chunks = chunks;
  }
  get buf() {
    return this.chunks[this.ci];
  }
  left() {
    return this.buf.length - this.p;
  }
  next() {
    if (this.ci + 1 >= this.chunks.length) throw new Error("record ended");
    this.ci++;
    this.p = 0;
  }
  u8() {
    if (this.left() < 1) this.next();
    return this.buf[this.p++];
  }
  u16() {
    if (this.left() < 2) this.next();
    const b = this.buf;
    const v = b[this.p] | (b[this.p + 1] << 8);
    this.p += 2;
    return v;
  }
  i16() {
    const v = this.u16();
    return v > 0x7fff ? v - 0x10000 : v;
  }
  u32() {
    if (this.left() < 4) this.next();
    const b = this.buf;
    const v = (b[this.p] | (b[this.p + 1] << 8) | (b[this.p + 2] << 16)) + b[this.p + 3] * 0x1000000;
    this.p += 4;
    return v;
  }
  f64() {
    if (this.left() < 8) this.next();
    const v = new DataView(this.buf.buffer, this.buf.byteOffset + this.p, 8).getFloat64(0, true);
    this.p += 8;
    return v;
  }
  skip(n: number) {
    while (n > 0) {
      if (this.left() <= 0) this.next();
      const k = Math.min(n, this.left());
      this.p += k;
      n -= k;
    }
  }
  /** characters that may go on in the next CONTINUE record, which then starts with its own flags byte */
  chars(cch: number, high: boolean) {
    let s = "";
    let wide = high;
    while (cch > 0) {
      if (this.left() <= 0) {
        this.next();
        wide = (this.u8() & 1) === 1;
      }
      const per = wide ? 2 : 1;
      const n = Math.min(cch, Math.floor(this.left() / per));
      if (n <= 0) {
        this.p = this.buf.length;
        continue;
      }
      const b = this.buf;
      for (let i = 0; i < n; i++) s += String.fromCharCode(wide ? b[this.p + i * 2] | (b[this.p + i * 2 + 1] << 8) : b[this.p + i]);
      this.p += n * per;
      cch -= n;
    }
    return s;
  }
  /** XLUnicodeRichExtendedString (and the plain kinds: `short` has an 8-bit count) */
  str(short = false) {
    const cch = short ? this.u8() : this.u16();
    const fl = this.u8();
    const runs = fl & 8 ? this.u16() : 0;
    const ext = fl & 4 ? this.u32() : 0;
    const s = this.chars(cch, (fl & 1) === 1);
    this.skip(runs * 4 + ext);
    return s;
  }
}

interface Rec {
  t: number;
  d: Uint8Array;
  /** the CONTINUE records that follow it */
  more: Uint8Array[];
}
function records(ws: Uint8Array, from: number, to = ws.length): Rec[] {
  const out: Rec[] = [];
  for (let p = from; p + 4 <= to; ) {
    const t = ws[p] | (ws[p + 1] << 8);
    const n = ws[p + 2] | (ws[p + 3] << 8);
    const d = ws.subarray(p + 4, p + 4 + n);
    p += 4 + n;
    if (t === 0x003c && out.length) out[out.length - 1].more.push(d);
    else out.push({ t, d, more: [] });
    if (t === 0x000a) break;
  }
  return out;
}
const rd = (r: Rec) => new Rd([r.d, ...r.more]);

function rk(v: number) {
  let n: number;
  if (v & 2) n = (v | 0) >> 2;
  else {
    const dv = new DataView(new ArrayBuffer(8));
    dv.setUint32(4, (v & 0xfffffffc) >>> 0, true);
    n = dv.getFloat64(0, true);
  }
  return v & 1 ? n / 100 : n;
}

interface Glob {
  sheetNames: string[];
  /** EXTERNSHEET: reference index → the sheet it names (-1: another file) */
  xti: { book: number; first: number; last: number }[];
  /** the defined names, in order */
  names: string[];
  /** EXTERNNAME per SUPBOOK: add-in functions ("_xlfn.IFERROR") among them */
  extNames: string[][];
  internalBook: number;
}

const sheetRef = (g: Glob, ixti: number) => {
  const x = g.xti[ixti];
  if (!x || x.book !== g.internalBook) throw new Error("external reference");
  const n = g.sheetNames[x.first];
  if (n === undefined) throw new Error("no sheet");
  return (/^[A-Za-z_][A-Za-z0-9_.]*$/.test(n) ? n : `'${n.replace(/'/g, "''")}'`) + "!";
};

/** a formula's tokens as text; throws when it holds something this app can't take */
function decodeFormula(r: Rd, cce: number, g: Glob, baseR: number, baseC: number): string {
  const end = r.p + cce;
  const st: string[] = [];
  const ref = (rw: number, cl: number, rel: boolean) => {
    const cr = (cl & 0x4000) !== 0;
    const rr = (cl & 0x8000) !== 0;
    let c = cl & 0x3fff;
    let row = rw;
    if (rel) {
      if (rr) row = baseR + (rw > 0x7fff ? rw - 0x10000 : rw);
      if (cr) c = baseC + ((c & 0xff) > 0x7f ? (c & 0xff) - 0x100 : c & 0xff);
    }
    return `${cr ? "" : "$"}${colName(c)}${rr ? "" : "$"}${row + 1}`;
  };
  const pop = () => {
    const v = st.pop();
    if (v === undefined) throw new Error("bad formula");
    return v;
  };
  const BIN: Record<number, string> = { 3: "+", 4: "-", 5: "*", 6: "/", 7: "^", 8: "&", 9: "<", 10: "<=", 11: "=", 12: ">=", 13: ">", 14: "<>", 15: " ", 16: ",", 17: ":" };
  while (r.p < end) {
    const raw = r.u8();
    const t = raw < 0x20 ? raw : (raw & 0x1f) | 0x20;
    if (BIN[t]) {
      const b = pop();
      const a = pop();
      st.push(a + BIN[t] + b);
    } else if (t === 0x12) st.push("+" + pop());
    else if (t === 0x13) st.push("-" + pop());
    else if (t === 0x14) st.push(pop() + "%");
    else if (t === 0x15) st.push(`(${pop()})`);
    else if (t === 0x16) st.push("");
    else if (t === 0x17) st.push(`"${r.str(true).replace(/"/g, '""')}"`);
    else if (t === 0x19) {
      const f = r.u8();
      if (f & 0x04) {
        const n = r.u16();
        r.skip((n + 1) * 2);
      } else {
        r.skip(2);
        if (f & 0x10) st.push(`SUM(${pop()})`);
      }
    } else if (t === 0x1c) st.push((ERRS[r.u8()] ?? E.value).code);
    else if (t === 0x1d) st.push(r.u8() ? "TRUE" : "FALSE");
    else if (t === 0x1e) st.push(String(r.u16()));
    else if (t === 0x1f) st.push(String(r.f64()));
    else if (t === 0x21 || t === 0x22) {
      let argc: number;
      let id: number;
      if (t === 0x22) {
        argc = r.u8() & 0x7f;
        id = r.u16() & 0x7fff;
      } else {
        id = r.u16();
        argc = FN[id]?.[1] ?? -2;
        if (argc < 0) throw new Error("function " + id);
      }
      const fn = FN[id];
      if (!fn) throw new Error("function " + id);
      const args: string[] = [];
      for (let i = 0; i < argc; i++) args.unshift(pop());
      let name = fn[0];
      if (id === 255) name = (args.shift() ?? "").replace(/^_xlfn\.|^_xlws\./, "");
      if (!KNOWN.has(name.toUpperCase()) && name !== "TRUE" && name !== "FALSE") throw new Error("unknown function " + name);
      st.push(name === "TRUE" || name === "FALSE" ? name : `${name}(${args.join(",")})`);
    } else if (t === 0x23) {
      const n = g.names[r.u32() - 1];
      // Excel 2007's functions are names in an .xls ("_xlfn.IFERROR"); other defined names this app doesn't keep
      if (!n?.startsWith("_xlfn.")) throw new Error("defined name " + n);
      st.push(n);
    } else if (t === 0x24) st.push(ref(r.u16(), r.u16(), false));
    else if (t === 0x25) {
      const r0 = r.u16(), r1 = r.u16(), c0 = r.u16(), c1 = r.u16();
      st.push(`${ref(r0, c0, false)}:${ref(r1, c1, false)}`);
    } else if (t === 0x26 || t === 0x27) r.skip(6);
    else if (t === 0x29) r.skip(2);
    else if (t === 0x2a) {
      r.skip(4);
      st.push("#REF!");
    } else if (t === 0x2b) {
      r.skip(8);
      st.push("#REF!");
    } else if (t === 0x2c) st.push(ref(r.u16(), r.u16(), true));
    else if (t === 0x2d) {
      const r0 = r.u16(), r1 = r.u16(), c0 = r.u16(), c1 = r.u16();
      st.push(`${ref(r0, c0, true)}:${ref(r1, c1, true)}`);
    } else if (t === 0x39) {
      const ixti = r.u16();
      const i = r.u32();
      r.skip(2);
      const x = g.xti[ixti];
      const n = x ? g.extNames[x.book]?.[i - 1] : undefined;
      if (n === undefined) throw new Error("extern name");
      st.push(n);
    } else if (t === 0x3a) {
      const s = sheetRef(g, r.u16());
      st.push(s + ref(r.u16(), r.u16(), false));
    } else if (t === 0x3b) {
      const s = sheetRef(g, r.u16());
      const r0 = r.u16(), r1 = r.u16(), c0 = r.u16(), c1 = r.u16();
      st.push(`${s}${ref(r0, c0, false)}:${ref(r1, c1, false)}`);
    } else if (t === 0x3c) {
      r.skip(6);
      st.push("#REF!");
    } else if (t === 0x3d) {
      r.skip(10);
      st.push("#REF!");
    } else throw new Error("token " + raw.toString(16));
  }
  if (st.length !== 1) throw new Error("bad formula");
  return st[0];
}

export function readXls(data: Uint8Array): Book {
  const streams = readCfb(data);
  const ws = streams.get("Workbook") ?? streams.get("Book");
  if (!ws) throw new Error("not an Excel workbook");
  const glob = records(ws, 0);
  const bof = glob[0];
  if (!bof || bof.t !== 0x0809) throw new Error("not an Excel workbook");
  if ((bof.d[0] | (bof.d[1] << 8)) !== 0x0600) throw new Error("Excel 5.0/95 files are not supported");
  const pal = PALETTE.slice();
  const color = (i: number) => (i < 8 ? pal[i] : i < 64 ? pal[i - 8] : undefined);
  const fonts: { b?: boolean; i?: boolean; u?: boolean; s?: boolean; size: number; font: string; color?: string }[] = [];
  const fontIx: number[] = [];
  const fmts = new Map<number, string>();
  const xfRaw: Uint8Array[] = [];
  const g: Glob = { sheetNames: [], xti: [], names: [], extNames: [], internalBook: -1 };
  const sheets: { name: string; pos: number; hidden: boolean }[] = [];
  let sst: string[] = [];
  let supbooks = 0;
  for (const rec of glob) {
    const r = rd(rec);
    switch (rec.t) {
      case 0x0031: {
        const height = r.u16();
        const grbit = r.u16();
        const icv = r.u16();
        const bls = r.u16();
        r.skip(2);
        const uls = r.u8();
        r.skip(3);
        fontIx.push(fonts.length);
        fonts.push({ size: height / 20, b: bls >= 700, i: (grbit & 2) !== 0, s: (grbit & 8) !== 0, u: uls !== 0, font: r.str(true), color: icv < 64 ? String(icv) : undefined });
        break;
      }
      case 0x041e: {
        const id = r.u16();
        fmts.set(id, r.str());
        break;
      }
      case 0x00e0:
        xfRaw.push(rec.d);
        break;
      case 0x0092: {
        const n = r.u16();
        for (let i = 0; i < n && i < 56; i++) {
          const rr = r.u8(), gg = r.u8(), bb = r.u8();
          r.skip(1);
          pal[i] = "#" + [rr, gg, bb].map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase();
        }
        break;
      }
      case 0x0085: {
        const pos = r.u32();
        const vis = r.u8() & 3;
        const kind = r.u8();
        const name = r.str(true);
        g.sheetNames.push(name);
        if (kind === 0) sheets.push({ name, pos, hidden: vis !== 0 });
        break;
      }
      case 0x00fc: {
        r.u32();
        const n = r.u32();
        sst = [];
        try {
          for (let i = 0; i < n; i++) sst.push(r.str());
        } catch {
          /* a short table: what was read stays */
        }
        break;
      }
      case 0x01ae: {
        // SUPBOOK: the first one with ctab and 0x0401 is this workbook
        const ctab = r.u16();
        const kind = r.u16();
        if (kind === 0x0401 && g.internalBook < 0) g.internalBook = supbooks;
        void ctab;
        g.extNames[supbooks] = [];
        supbooks++;
        break;
      }
      case 0x0023: {
        r.skip(6);
        g.extNames[supbooks - 1]?.push(r.str(true));
        break;
      }
      case 0x0017: {
        const n = r.u16();
        for (let i = 0; i < n; i++) g.xti.push({ book: r.u16(), first: r.u16(), last: r.u16() });
        break;
      }
      case 0x0018: {
        const grbit = r.u16();
        r.skip(1);
        const cch = r.u8();
        r.skip(10);
        const fl = r.u8();
        const n = r.chars(cch, (fl & 1) === 1);
        g.names.push(grbit & 0x20 ? "_builtin" + n.charCodeAt(0) : n);
        break;
      }
    }
  }
  // the fonts' colours once the palette is known; Excel leaves out font number 4
  for (const f of fonts) if (f.color !== undefined) f.color = color(+f.color);
  const fontOf = (i: number) => fonts[i >= 4 ? i - 1 : i] ?? fonts[0];
  const book = new Book([]);
  const def = fonts[0];
  if (def?.font && def.font !== DEF_FONT) book.defaultFont = def.font;
  if (def?.size && def.size !== DEF_SIZE) book.defaultSize = def.size;
  const xfStyle = xfRaw.map((d) => {
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
    const f = fontOf(dv.getUint16(0, true));
    const ifmt = dv.getUint16(2, true);
    const al = d[6];
    const bd = dv.getUint32(10, true);
    const b2 = dv.getUint32(14, true);
    const fillc = dv.getUint16(18, true);
    const side = (dg: number, icv: number): Border | undefined => {
      const style = LINE[dg];
      if (!style) return undefined;
      const c = color(icv);
      return { style, color: c && c !== "#000000" ? c : undefined };
    };
    const hAl = al & 7;
    const vAl = (al >> 4) & 7;
    const fls = (b2 >>> 26) & 0x3f;
    const fmt = ifmt ? (fmts.get(ifmt) ?? BUILTIN_FMT[ifmt]) : undefined;
    const s: CellStyle = {
      b: f?.b,
      i: f?.i,
      u: f?.u,
      s: f?.s,
      font: f?.font && f.font !== book.defaultFont ? f.font : undefined,
      size: f?.size && f.size !== book.defaultSize ? f.size : undefined,
      color: f?.color && f.color !== "#000000" ? f.color : undefined,
      fill: fls ? color(fillc & 0x7f) : undefined,
      h: hAl === 1 ? "left" : hAl === 2 || hAl === 6 ? "center" : hAl === 3 ? "right" : hAl === 5 ? "justify" : undefined,
      v: vAl === 0 ? "top" : vAl === 1 ? "middle" : undefined,
      wrap: (al & 8) !== 0 || undefined,
      indent: d[8] & 0x0f || undefined,
      rot: d[7] || undefined,
      fmt: fmt && fmt !== "General" ? fmt : undefined,
      bl: side(bd & 0xf, (bd >>> 16) & 0x7f),
      br: side((bd >> 4) & 0xf, (bd >>> 23) & 0x7f),
      bt: side((bd >> 8) & 0xf, b2 & 0x7f),
      bb: side((bd >> 12) & 0xf, (b2 >>> 7) & 0x7f),
    };
    return book.styleId(s);
  });
  for (const sh of sheets) {
    const s = readSheet(records(ws, sh.pos), sh.name, sst, xfStyle, g);
    if (sh.hidden) s.hidden = true;
    book.sheets.push(s);
  }
  if (!book.sheets.length) book.sheets.push(newSheet("Аркуш1"));
  book.active = Math.max(0, book.sheets.findIndex((s) => !s.hidden));
  return book;
}

function readSheet(recs: Rec[], name: string, sst: string[], xfStyle: number[], g: Glob): Sheet {
  const s = newSheet(name);
  const put = (r: number, c: number, v: Val, xf: number, f?: string) => {
    const st = xfStyle[xf];
    if (v === null && f === undefined && !st) return;
    const cell: Cell = { v };
    if (f !== undefined) cell.f = f;
    if (st) cell.st = st;
    s.cells.set(key(r, c), cell);
  };
  // shared formulas: the first cell's FORMULA comes before the SHRFMLA it uses
  const shared = new Map<string, { f: string | null; r: number; c: number }>();
  const pendingShared: { r: number; c: number; xf: number; v: Val; at: string }[] = [];
  let frozen = false;
  let pane = { r: 0, c: 0 };
  for (let i = 0; i < recs.length; i++) {
    const rec = recs[i];
    const r = rd(rec);
    switch (rec.t) {
      case 0x00fd: {
        const row = r.u16(), col = r.u16(), xf = r.u16();
        put(row, col, sst[r.u32()] ?? "", xf);
        break;
      }
      case 0x0203: {
        const row = r.u16(), col = r.u16(), xf = r.u16();
        put(row, col, r.f64(), xf);
        break;
      }
      case 0x027e: {
        const row = r.u16(), col = r.u16(), xf = r.u16();
        put(row, col, rk(r.u32()), xf);
        break;
      }
      case 0x00bd: {
        const row = r.u16();
        let col = r.u16();
        const n = (rec.d.length - 6) / 6;
        for (let k = 0; k < n; k++, col++) {
          const xf = r.u16();
          put(row, col, rk(r.u32()), xf);
        }
        break;
      }
      case 0x0201: {
        const row = r.u16(), col = r.u16();
        put(row, col, null, r.u16());
        break;
      }
      case 0x00be: {
        const row = r.u16();
        let col = r.u16();
        const n = (rec.d.length - 6) / 2;
        for (let k = 0; k < n; k++, col++) put(row, col, null, r.u16());
        break;
      }
      case 0x0205: {
        const row = r.u16(), col = r.u16(), xf = r.u16();
        const v = r.u8();
        put(row, col, r.u8() ? (ERRS[v] ?? E.value) : v !== 0, xf);
        break;
      }
      case 0x0204:
      case 0x00d6: {
        const row = r.u16(), col = r.u16(), xf = r.u16();
        put(row, col, r.str(), xf);
        break;
      }
      case 0x0006: {
        const row = r.u16(), col = r.u16(), xf = r.u16();
        const res = rec.d.subarray(6, 14);
        r.skip(8);
        r.u16();
        r.skip(4);
        const cce = r.u16();
        let v: Val;
        if (res[6] === 0xff && res[7] === 0xff) {
          if (res[0] === 0) {
            const next = recs[i + 1];
            v = next?.t === 0x0207 ? rd(next).str() : "";
          } else if (res[0] === 1) v = res[2] !== 0;
          else if (res[0] === 2) v = ERRS[res[2]] ?? E.value;
          else v = "";
        } else v = new DataView(res.buffer, res.byteOffset, 8).getFloat64(0, true);
        // a shared or array formula: its first token points at the cell that holds it
        if (cce === 5 && rec.d[22] === 0x01) {
          const at = `${rec.d[23] | (rec.d[24] << 8)}:${rec.d[25] | (rec.d[26] << 8)}`;
          pendingShared.push({ r: row, c: col, xf, v, at });
          put(row, col, v, xf);
          break;
        }
        let f: string | undefined;
        try {
          f = decodeFormula(r, cce, g, row, col);
        } catch {
          f = undefined;
        }
        put(row, col, v, xf, f);
        break;
      }
      case 0x04bc: {
        const r0 = r.u16();
        r.u16();
        const c0 = r.u8();
        r.u8();
        r.skip(2);
        const cce = r.u16();
        let f: string | null = null;
        try {
          f = decodeFormula(r, cce, g, r0, c0);
        } catch {
          f = null;
        }
        shared.set(`${r0}:${c0}`, { f, r: r0, c: c0 });
        break;
      }
      case 0x0208: {
        const row = r.u16();
        r.skip(4);
        const h = r.u16();
        r.skip(4);
        const fl = r.u32();
        if (fl & 0x20) s.hiddenRows.add(row);
        if (fl & 0x40 && !(h & 0x8000)) s.rowH.set(row, ptPx(h / 20));
        break;
      }
      case 0x0225: {
        r.u16();
        const h = r.u16();
        if (h) s.defRowH = ptPx(h / 20);
        break;
      }
      case 0x0055:
        s.defColW = colPx(r.u16() + 0.71);
        break;
      case 0x007d: {
        const c0 = r.u16(), c1 = r.u16(), w = r.u16();
        r.u16();
        const fl = r.u16();
        for (let c = c0; c <= Math.min(c1, 300); c++) {
          s.colW.set(c, colPx(w / 256));
          if (fl & 1) s.hiddenCols.add(c);
        }
        break;
      }
      case 0x00e5: {
        const n = r.u16();
        for (let k = 0; k < n; k++) s.merges.push({ r0: r.u16(), r1: r.u16(), c0: r.u16(), c1: r.u16() });
        break;
      }
      case 0x023e:
        frozen = ((rec.d[0] | (rec.d[1] << 8)) & 0x0008) !== 0;
        break;
      case 0x0041:
        pane = { c: r.u16(), r: r.u16() };
        break;
      case 0x00a1: {
        r.skip(10);
        const fl = r.u16();
        if (!(fl & 4) && !(fl & 2)) s.landscape = true;
        break;
      }
    }
  }
  for (const p of pendingShared) {
    const sh = shared.get(p.at);
    if (!sh?.f) continue;
    const cell = s.cells.get(key(p.r, p.c));
    if (cell) cell.f = shiftFormula(sh.f, p.r - sh.r, p.c - sh.c);
  }
  for (const [c, w] of s.colW) if (Math.abs(w - s.defColW) <= 1) s.colW.delete(c);
  if (frozen && (pane.r || pane.c)) s.freeze = pane;
  return s;
}
