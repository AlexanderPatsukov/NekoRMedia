// Word 97–2003 documents (.doc) read into the editor's HTML: the text, paragraphs (style, alignment, indents,
// spacing, tab stops), character formatting, lists, tables (widths, merged cells, borders, shading) and the page.
// Pictures, headers and footers, footnotes and text boxes are not taken; a field shows its result.
import { readCfb } from "./cfb";
import { LINE, mm, type DocxDoc, type PageSetup } from "./docx";

const r2 = (v: number) => Math.round(v * 100) / 100;
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const ICO = [undefined, "#000000", "#0000ff", "#00ffff", "#00ff00", "#ff00ff", "#ff0000", "#ffff00", "#ffffff", "#000080", "#008080", "#008000", "#800080", "#800000", "#808000", "#808080", "#c0c0c0"];
const NFC: Record<number, string> = { 0: "decimal", 1: "upper-roman", 2: "lower-roman", 3: "upper-alpha", 4: "lower-alpha", 22: "decimal-leading-zero", 23: "disc" };

interface RP {
  b?: boolean;
  i?: boolean;
  u?: boolean;
  s?: boolean;
  caps?: boolean;
  hidden?: boolean;
  del?: boolean;
  spec?: boolean;
  font?: string;
  size?: number;
  color?: string;
  bg?: string;
  va?: "super" | "sub";
}
interface Tab {
  pos: number; // twips
  val: string;
}
interface PP {
  istd?: number;
  jc?: string;
  indL?: number;
  indR?: number;
  first?: number;
  before?: number;
  after?: number;
  line?: number;
  lineRule?: "auto" | "exact" | "atLeast";
  inTable?: boolean;
  ttp?: boolean;
  itap?: number;
  ilfo?: number;
  ilvl?: number;
  pbb?: boolean;
  tabs?: Tab[];
}
interface Brc {
  w: number; // pt
  type: number;
  color?: string;
}
interface TC {
  hMerge: number;
  vMerge: number;
  vAlign: number;
  shd?: string;
  brc: (Brc | undefined)[]; // top, left, bottom, right
}
interface TAP {
  centers: number[];
  tcs: TC[];
  borders: (Brc | undefined)[]; // top, left, bottom, right, insideH, insideV
}

/** the operands of a property list ("grpprl"), one callback per property */
function sprms(g: Uint8Array, fn: (sprm: number, at: number, len: number) => void) {
  const dv = new DataView(g.buffer, g.byteOffset, g.byteLength);
  let p = 0;
  while (p + 2 <= g.length) {
    const sprm = dv.getUint16(p, true);
    p += 2;
    const spra = sprm >> 13;
    let len: number;
    if (spra === 6) {
      if (sprm === 0xd608 || sprm === 0xd606) {
        if (p + 2 > g.length) return;
        len = dv.getUint16(p, true) - 1;
        p += 2;
      } else {
        if (p + 1 > g.length) return;
        len = g[p];
        p += 1;
      }
    } else len = [1, 1, 2, 4, 2, 2, 0, 3][spra];
    if (p + len > g.length) len = g.length - p;
    fn(sprm, p, len);
    p += len;
  }
}

export function readDoc(data: Uint8Array): DocxDoc {
  const streams = readCfb(data);
  const wd = streams.get("WordDocument");
  if (!wd || wd.length < 64) throw new Error("not a Word document");
  const W = new DataView(wd.buffer, wd.byteOffset, wd.byteLength);
  if (W.getUint16(0, true) !== 0xa5ec) throw new Error("not a Word 97–2003 document");
  const flags = W.getUint16(0x0a, true);
  if (flags & 0x0100) throw new Error("the document is password protected");
  const tbl = streams.get(flags & 0x0200 ? "1Table" : "0Table");
  if (!tbl) throw new Error("the document's table stream is missing");
  const T = new DataView(tbl.buffer, tbl.byteOffset, tbl.byteLength);
  const csw = W.getUint16(32, true);
  const lw = 34 + csw * 2;
  const cslw = W.getUint16(lw, true);
  const ccpText = W.getUint32(lw + 2 + 12, true);
  const fcl = lw + 2 + cslw * 4 + 2;
  const fc = (i: number) => W.getUint32(fcl + i * 8, true);
  const lcb = (i: number) => W.getUint32(fcl + i * 8 + 4, true);

  // ---------------------------------------------------------------- the text and where each character lies
  let p = fc(33);
  const clxEnd = p + lcb(33);
  while (p < clxEnd && tbl[p] === 1) p += 3 + T.getUint16(p + 1, true);
  if (tbl[p] !== 2) throw new Error("the document's text table is missing");
  const plcLen = T.getUint32(p + 1, true);
  const plc = p + 5;
  const nPcd = (plcLen - 4) / 12;
  const cp1252 = new TextDecoder("windows-1252");
  let text = "";
  const fcs: number[] = [];
  for (let i = 0; i < nPcd && text.length < ccpText; i++) {
    const cp0 = T.getUint32(plc + i * 4, true);
    const cp1 = Math.min(T.getUint32(plc + (i + 1) * 4, true), ccpText);
    if (cp1 <= cp0) continue;
    const pcd = plc + (nPcd + 1) * 4 + i * 8;
    let f = T.getUint32(pcd + 2, true);
    const comp = (f & 0x40000000) !== 0;
    f &= 0x3fffffff;
    const n = cp1 - cp0;
    if (comp) {
      const at = f / 2;
      text += cp1252.decode(wd.subarray(at, at + n));
      for (let k = 0; k < n; k++) fcs.push(at + k);
    } else {
      for (let k = 0; k < n; k++) {
        text += String.fromCharCode(W.getUint16(f + k * 2, true));
        fcs.push(f + k * 2);
      }
    }
  }

  // ---------------------------------------------------------------- fonts
  const fonts: string[] = [];
  {
    let q = fc(15);
    const end = q + lcb(15);
    const n = lcb(15) ? T.getUint16(q, true) : 0;
    q += 4;
    for (let i = 0; i < n && q < end; i++) {
      const size = tbl[q] + 1;
      let s = "";
      for (let k = q + 1 + 39; k + 1 < q + size; k += 2) {
        const c = T.getUint16(k, true);
        if (!c) break;
        s += String.fromCharCode(c);
      }
      fonts.push(s);
      q += size;
    }
  }

  // ---------------------------------------------------------------- property readers
  const brc80 = (at: Uint8Array, o: number): Brc | undefined => {
    const type = at[o + 1];
    if (!type || type === 0xff) return undefined;
    return { w: Math.max(0.5, at[o] / 8), type, color: ICO[at[o + 2]] };
  };
  const brc = (at: Uint8Array, o: number): Brc | undefined => {
    const type = at[o + 5];
    if (!type || type === 0xff) return undefined;
    const auto = at[o + 3] === 0xff;
    return { w: Math.max(0.5, at[o + 4] / 8), type, color: auto ? undefined : "#" + [at[o], at[o + 1], at[o + 2]].map((v) => v.toString(16).padStart(2, "0")).join("") };
  };
  const cv = (g: Uint8Array, o: number) => (g[o + 3] === 0xff ? undefined : "#" + [g[o], g[o + 1], g[o + 2]].map((v) => v.toString(16).padStart(2, "0")).join(""));
  const applyChp = (g: Uint8Array, rp: RP, style: RP) => {
    const dv = new DataView(g.buffer, g.byteOffset, g.byteLength);
    const toggle = (v: number, cur: boolean | undefined) => (v === 0 ? false : v === 1 ? true : v === 0x80 ? cur : v === 0x81 ? !cur : !!v);
    sprms(g, (s, o) => {
      switch (s) {
        case 0x0835: rp.b = toggle(g[o], style.b); break;
        case 0x0836: rp.i = toggle(g[o], style.i); break;
        case 0x0837: case 0x2a53: rp.s = toggle(g[o], style.s); break;
        case 0x083b: case 0x083a: rp.caps = toggle(g[o], style.caps); break;
        case 0x083c: rp.hidden = toggle(g[o], style.hidden); break;
        case 0x0800: rp.del = !!g[o]; break;
        case 0x0855: rp.spec = !!g[o]; break;
        case 0x2a3e: rp.u = g[o] !== 0; break;
        case 0x4a43: rp.size = dv.getUint16(o, true) / 2; break;
        case 0x4a4f: rp.font = fonts[dv.getUint16(o, true)] ?? rp.font; break;
        case 0x2a42: rp.color = ICO[g[o]]; break;
        case 0x6870: rp.color = cv(g, o); break;
        case 0x2a0c: rp.bg = g[o] ? ICO[g[o]] : undefined; break;
        case 0x2a48: rp.va = g[o] === 1 ? "super" : g[o] === 2 ? "sub" : undefined; break;
      }
    });
  };
  const applyPap = (g: Uint8Array, pp: PP) => {
    const dv = new DataView(g.buffer, g.byteOffset, g.byteLength);
    sprms(g, (s, o, len) => {
      switch (s) {
        case 0x4600: pp.istd = dv.getUint16(o, true); break;
        case 0x2403: case 0x2461: pp.jc = ["left", "center", "right", "justify", "justify"][g[o]] ?? "left"; break;
        case 0x840f: case 0x845e: pp.indL = dv.getInt16(o, true); break;
        case 0x840e: case 0x845d: pp.indR = dv.getInt16(o, true); break;
        case 0x8411: case 0x8460: pp.first = dv.getInt16(o, true); break;
        case 0xa413: pp.before = dv.getUint16(o, true); break;
        case 0xa414: pp.after = dv.getUint16(o, true); break;
        case 0x6412: {
          const line = dv.getInt16(o, true);
          const mult = dv.getInt16(o + 2, true);
          if (mult) {
            pp.line = line;
            pp.lineRule = "auto";
          } else {
            pp.line = Math.abs(line);
            pp.lineRule = line < 0 ? "exact" : "atLeast";
          }
          break;
        }
        case 0x2416: pp.inTable = !!g[o]; break;
        case 0x2417: pp.ttp = !!g[o]; break;
        case 0x6649: pp.itap = dv.getUint32(o, true); break;
        case 0x460b: pp.ilfo = dv.getUint16(o, true); break;
        case 0x260a: pp.ilvl = g[o]; break;
        case 0x2407: pp.pbb = !!g[o]; break;
        case 0xc60d:
        case 0xc615: {
          // the tab stops deleted and added
          let q = o;
          const end = o + len;
          const nDel = g[q++];
          const del: number[] = [];
          for (let k = 0; k < nDel && q + 2 <= end; k++, q += 2) del.push(dv.getInt16(q, true));
          if (s === 0xc615) q += nDel * 2;
          const nAdd = g[q++] ?? 0;
          const add: Tab[] = [];
          for (let k = 0; k < nAdd && q + 2 <= end; k++, q += 2) add.push({ pos: dv.getInt16(q, true), val: "left" });
          for (let k = 0; k < add.length && q < end; k++, q++) add[k].val = ["left", "center", "right", "decimal", "bar"][g[q] & 7] ?? "left";
          const tabs = (pp.tabs ?? []).filter((t) => !del.some((d) => Math.abs(d - t.pos) < 3) && !add.some((a) => a.pos === t.pos));
          pp.tabs = [...tabs, ...add.filter((t) => t.val !== "bar")].sort((a, b) => a.pos - b.pos);
          break;
        }
      }
    });
  };
  const readTap = (g: Uint8Array): TAP => {
    const dv = new DataView(g.buffer, g.byteOffset, g.byteLength);
    const tap: TAP = { centers: [], tcs: [], borders: [] };
    sprms(g, (s, o, len) => {
      switch (s) {
        case 0xd608: case 0xd606: {
          const n = g[o];
          let q = o + 1;
          tap.centers = [];
          for (let k = 0; k <= n; k++, q += 2) tap.centers.push(dv.getInt16(q, true));
          tap.tcs = [];
          for (let k = 0; k < n; k++) {
            const has = q + 20 <= o + len;
            const grf = has ? dv.getUint16(q, true) : 0;
            tap.tcs.push({ hMerge: grf & 3, vMerge: (grf >> 5) & 3, vAlign: (grf >> 7) & 3, brc: has ? [brc80(g, q + 4), brc80(g, q + 8), brc80(g, q + 12), brc80(g, q + 16)] : [] });
            q += 20;
          }
          break;
        }
        case 0xd605:
          for (let k = 0; k < 6; k++) tap.borders[k] = brc80(g, o + 1 + k * 4);
          break;
        case 0xd613:
          for (let k = 0; k < 6; k++) tap.borders[k] = brc(g, o + 1 + k * 8);
          break;
        case 0xd620:
        case 0xd62f: {
          const a = g[o + 1], b = g[o + 2], which = g[o + 3];
          const v = s === 0xd620 ? brc80(g, o + 4) : brc(g, o + 4);
          for (let k = a; k < b && k < tap.tcs.length; k++) for (let side = 0; side < 4; side++) if (which & (1 << side)) tap.tcs[k].brc[side] = v;
          break;
        }
        case 0xd62b:
          if (tap.tcs[g[o]]) tap.tcs[g[o]].vMerge = g[o + 1];
          break;
        case 0xd62c:
          for (let k = g[o]; k < g[o + 1] && k < tap.tcs.length; k++) tap.tcs[k].vAlign = g[o + 2];
          break;
        case 0xd609:
          for (let k = 0; k * 2 + 1 < len && k < tap.tcs.length; k++) {
            const v = dv.getUint16(o + k * 2, true);
            const fore = ICO[v & 0x1f], back = ICO[(v >> 5) & 0x1f], pat = v >> 10;
            const c = pat === 1 ? fore : back;
            if (c && c !== "#ffffff") tap.tcs[k].shd = c;
          }
          break;
      }
    });
    return tap;
  };

  // ---------------------------------------------------------------- styles
  interface Style {
    base: number;
    kind: number;
    sti: number;
    papx?: Uint8Array;
    chpx?: Uint8Array;
  }
  const styles: (Style | undefined)[] = [];
  let defFont = "Times New Roman";
  if (lcb(1)) {
    const s0 = fc(1);
    const cbStshi = T.getUint16(s0, true);
    const cstd = T.getUint16(s0 + 2, true);
    const cbBase = T.getUint16(s0 + 4, true);
    defFont = fonts[T.getUint16(s0 + 14, true)] ?? defFont;
    let q = s0 + 2 + cbStshi;
    for (let i = 0; i < cstd && q + 2 <= tbl.length; i++) {
      const cb = T.getUint16(q, true);
      const st = q + 2;
      q = st + cb;
      if (!cb) continue;
      const sti = T.getUint16(st, true) & 0x0fff;
      const w1 = T.getUint16(st + 2, true);
      const kind = w1 & 0x0f;
      const base = w1 >> 4;
      const cupx = T.getUint16(st + 4, true) & 0x0f;
      let o = st + cbBase;
      const cch = T.getUint16(o, true);
      o += 2 + cch * 2 + 2;
      const style: Style = { base, kind, sti };
      const upx: Uint8Array[] = [];
      for (let k = 0; k < cupx && o < q; k++) {
        if ((o - st) & 1) o++;
        const n = T.getUint16(o, true);
        upx.push(tbl.subarray(o + 2, o + 2 + n));
        o += 2 + n;
      }
      if (kind === 1) {
        style.papx = upx[0]?.subarray(2);
        style.chpx = upx[1];
      } else if (kind === 2) style.chpx = upx[0];
      styles[i] = style;
    }
  }
  const paraStyle = new Map<number, { pp: PP; rp: RP }>();
  const resolveStyle = (istd: number, depth = 0): { pp: PP; rp: RP } => {
    const got = paraStyle.get(istd);
    if (got) return got;
    const st = styles[istd];
    const res = st && st.base !== 0xfff && st.base !== istd && depth < 10 ? resolveStyle(st.base, depth + 1) : { pp: {}, rp: { font: defFont, size: 10 } };
    const pp: PP = { ...res.pp, tabs: res.pp.tabs ? [...res.pp.tabs] : undefined };
    const rp: RP = { ...res.rp };
    if (st?.papx) applyPap(st.papx, pp);
    if (st?.chpx) applyChp(st.chpx, rp, res.rp);
    const out = { pp, rp };
    paraStyle.set(istd, out);
    return out;
  };
  const normal = resolveStyle(0).rp;
  const base = { font: normal.font ?? defFont, size: normal.size ?? 10 };
  const STYLE_NAME: Record<number, string> = { 0: "Normal", 1: "Heading1", 2: "Heading2", 3: "Heading3", 62: "Title" };

  // ---------------------------------------------------------------- formatting runs, by where they lie in the file
  const fkps = (i: number, para: boolean) => {
    const out: { f0: number; f1: number; istd: number; g: Uint8Array }[] = [];
    const n = (lcb(i) - 4) / 8;
    const at = fc(i);
    for (let k = 0; k < n; k++) {
      const pn = T.getUint32(at + (n + 1) * 4 + k * 4, true) & 0x3fffff;
      const page = wd.subarray(pn * 512, pn * 512 + 512);
      if (page.length < 512) continue;
      const pv = new DataView(page.buffer, page.byteOffset, 512);
      const cnt = page[511];
      for (let e = 0; e < cnt; e++) {
        const f0 = pv.getUint32(e * 4, true), f1 = pv.getUint32(e * 4 + 4, true);
        if (para) {
          const bo = page[(cnt + 1) * 4 + e * 13] * 2;
          if (!bo) {
            out.push({ f0, f1, istd: 0, g: new Uint8Array() });
            continue;
          }
          let cb = page[bo];
          let st = bo + 1;
          let len: number;
          if (!cb) {
            cb = page[bo + 1];
            st = bo + 2;
            len = cb * 2;
          } else len = cb * 2 - 1;
          out.push({ f0, f1, istd: pv.getUint16(st, true), g: page.subarray(st + 2, st + len) });
        } else {
          const bo = page[(cnt + 1) * 4 + e] * 2;
          out.push({ f0, f1, istd: 0, g: bo ? page.subarray(bo + 1, bo + 1 + page[bo]) : new Uint8Array() });
        }
      }
    }
    return out.sort((a, b) => a.f0 - b.f0);
  };
  const chpx = fkps(12, false);
  const papx = fkps(13, true);
  const find = <X extends { f0: number; f1: number }>(list: X[], f: number): X | undefined => {
    let lo = 0, hi = list.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const x = list[mid];
      if (f < x.f0) hi = mid - 1;
      else if (f >= x.f1) lo = mid + 1;
      else return x;
    }
    return undefined;
  };

  // ---------------------------------------------------------------- lists
  const lists = new Map<number, { nfc: number; start: number; indL?: number; text: string }[]>();
  const lfos: number[] = [];
  if (lcb(73)) {
    let q = fc(73);
    const n = T.getInt16(q, true);
    q += 2;
    const ids: { id: number; simple: boolean }[] = [];
    for (let k = 0; k < n; k++, q += 28) ids.push({ id: T.getInt32(q, true), simple: (tbl[q + 26] & 1) === 1 });
    for (const l of ids) {
      const lvls: { nfc: number; start: number; indL?: number; text: string }[] = [];
      for (let k = 0; k < (l.simple ? 1 : 9); k++) {
        const start = T.getInt32(q, true);
        const nfc = tbl[q + 4];
        const cbChpx = tbl[q + 24], cbPapx = tbl[q + 25];
        q += 28;
        const pp: PP = {};
        applyPap(tbl.subarray(q, q + cbPapx), pp);
        q += cbPapx + cbChpx;
        const cch = T.getUint16(q, true);
        let t = "";
        for (let c = 0; c < cch; c++) t += String.fromCharCode(T.getUint16(q + 2 + c * 2, true));
        q += 2 + cch * 2;
        lvls.push({ nfc, start, indL: pp.indL, text: t });
      }
      lists.set(l.id, lvls);
    }
  }
  if (lcb(74)) {
    const q = fc(74);
    const n = T.getInt32(q, true);
    for (let k = 0; k < n; k++) lfos.push(T.getInt32(q + 4 + k * 16, true));
  }

  // ---------------------------------------------------------------- the page (the first section)
  const page: PageSetup = { w: 612, h: 792, top: 72, right: 90, bottom: 72, left: 90, landscape: false };
  if (lcb(6) >= 16) {
    const n = (lcb(6) - 4) / 16;
    const fcSepx = T.getInt32(fc(6) + (n + 1) * 4 + 2, true);
    if (fcSepx >= 0 && fcSepx + 2 < wd.length) {
      const g = wd.subarray(fcSepx + 2, fcSepx + 2 + W.getUint16(fcSepx, true));
      const dv = new DataView(g.buffer, g.byteOffset, g.byteLength);
      sprms(g, (s, o) => {
        const tw = () => dv.getUint16(o, true) / 20;
        if (s === 0xb01f) page.w = tw();
        else if (s === 0xb020) page.h = tw();
        else if (s === 0xb021) page.left = tw();
        else if (s === 0xb022) page.right = tw();
        else if (s === 0x9023) page.top = Math.abs(dv.getInt16(o, true)) / 20;
        else if (s === 0x9024) page.bottom = Math.abs(dv.getInt16(o, true)) / 20;
        else if (s === 0x301d) page.landscape = g[o] === 2;
      });
    }
  }
  if (Math.abs(page.w - mm(210)) < 3 && Math.abs(page.h - mm(297)) < 3) Object.assign(page, { w: mm(210), h: mm(297) });

  // ---------------------------------------------------------------- the HTML
  const css = (r: RP) => {
    const s: string[] = [];
    if (r.font && r.font !== base.font) s.push(`font-family:'${r.font.replace(/'/g, "")}'`);
    if (r.size && r.size !== base.size) s.push(`font-size:${r.size}pt`);
    if (r.b) s.push("font-weight:bold");
    if (r.i) s.push("font-style:italic");
    if (r.u || r.s) s.push(`text-decoration:${[r.u ? "underline" : "", r.s ? "line-through" : ""].filter(Boolean).join(" ")}`);
    if (r.caps) s.push("text-transform:uppercase");
    if (r.color && r.color !== "#000000") s.push(`color:${r.color}`);
    if (r.bg) s.push(`background-color:${r.bg}`);
    if (r.va) s.push(`vertical-align:${r.va};font-size:${r2((r.size ?? base.size) * 0.65)}pt`);
    return s.join(";");
  };
  const ppCss = (p: PP, inList: boolean) => {
    const s: string[] = [];
    if (p.jc && p.jc !== "left") s.push(`text-align:${p.jc}`);
    if (!inList) {
      if (p.indL) s.push(`margin-left:${r2(p.indL / 20)}pt`);
      if (p.first) s.push(`text-indent:${r2(p.first / 20)}pt`);
    }
    if (p.indR) s.push(`margin-right:${r2(p.indR / 20)}pt`);
    if (p.before) s.push(`padding-top:${r2(p.before / 20)}pt`);
    if (p.after) s.push(`padding-bottom:${r2(p.after / 20)}pt`);
    if (p.line !== undefined) s.push(p.lineRule === "auto" ? `line-height:${r2((p.line / 240) * LINE)}` : `line-height:${r2(p.line / 20)}pt`);
    return s.join(";");
  };
  // a field shows its result: what lies between its start (0x13) and its separator (0x14) is its code
  const fieldDepth: boolean[] = [];
  const runsOf = (c0: number, c1: number, styleRp: RP) => {
    let out = "";
    let cur: { css: string; text: string } | null = null;
    const flush = () => {
      if (cur && cur.text) out += cur.css ? `<span style="${cur.css}">${cur.text}</span>` : cur.text;
      cur = null;
    };
    let lastRun: (typeof chpx)[number] | undefined;
    let rp: RP = styleRp;
    for (let cp = c0; cp < c1; cp++) {
      const ch = text.charCodeAt(cp);
      const run = find(chpx, fcs[cp]);
      if (run !== lastRun) {
        lastRun = run;
        rp = { ...styleRp, spec: false, del: false };
        if (run) {
          // a character style first, then the run's own properties
          let cs: number | undefined;
          sprms(run.g, (s, o) => {
            if (s === 0x4a30) cs = run.g[o] | (run.g[o + 1] << 8);
          });
          if (cs !== undefined && styles[cs]?.chpx) applyChp(styles[cs]!.chpx!, rp, styleRp);
          applyChp(run.g, rp, styleRp);
        }
      }
      if (ch === 0x13) {
        fieldDepth.push(true);
        continue;
      }
      if (ch === 0x14) {
        if (fieldDepth.length) fieldDepth[fieldDepth.length - 1] = false;
        continue;
      }
      if (ch === 0x15) {
        fieldDepth.pop();
        continue;
      }
      if (fieldDepth.some((x) => x) || rp.hidden || rp.del) continue;
      let piece: string;
      if (ch === 0x09) piece = '<span class="dx-tab">\t</span>';
      else if (ch === 0x0b || ch === 0x0e) piece = "<br/>";
      else if (ch === 0x0c) piece = "\f";
      else if (ch === 0x1e) piece = "‑";
      else if (ch === 0x1f) piece = "";
      else if (ch < 0x20) piece = "";
      else piece = esc(text[cp]);
      if (!piece) continue;
      const c = css(rp);
      if (!cur || cur.css !== c) {
        flush();
        cur = { css: c, text: "" };
      }
      (cur as { css: string; text: string }).text += piece;
    }
    flush();
    return out;
  };

  const html: string[] = [];
  let open: { ilfo: number; tag: string }[] = [];
  const closeLists = () => {
    while (open.length) html.push(`</${open.pop()!.tag}>`);
  };
  /** a paragraph's HTML; page breaks inside it become breaks before what follows */
  const paraHtml = (pp: PP, rp: RP, body: string, tag = "p", inList = false) => {
    const sid = STYLE_NAME[styles[pp.istd ?? 0]?.sti ?? -1];
    const attrs = `${sid ? ` data-style="${sid}"` : ""}${pp.tabs?.length ? ` data-tabs="${esc(JSON.stringify(pp.tabs.map((t) => ({ pos: r2(t.pos / 20), val: t.val }))))}"` : ""}`;
    const parts = body.split("\f");
    const markCss = css(rp);
    return parts
      .map((b, k) => {
        const content = b || (markCss ? `<span style="${markCss}"><br/></span>` : "<br/>");
        const pb = k > 0 || (k === 0 && pp.pbb) ? `<hr class="dx-pb"/>` : "";
        if (k > 0 && !b && k === parts.length - 1) return pb;
        return `${pb}<${tag}${attrs} style="${ppCss(pp, inList)}">${content}</${tag}>`;
      })
      .join("");
  };

  // table state: the rows met so far, each a list of cells (their paragraphs' HTML)
  let rows: { cells: string[]; tap: TAP }[] = [];
  let cells: string[] = [];
  let cell: string[] = [];
  const flushTable = () => {
    if (!rows.length) return;
    // the grid: every cell edge of every row
    const edges = [...new Set(rows.flatMap((r) => r.tap.centers))].sort((a, b) => a - b);
    const col = (x: number) => edges.findIndex((e) => Math.abs(e - x) < 4);
    const grid = edges.slice(1).map((e, k) => (e - edges[k]) / 20);
    const left = edges[0] ?? 0;
    const tb = rows[0].tap.borders;
    const side = (b: Brc | undefined) => (b ? `${b.w}pt ${b.type === 3 ? "double" : b.type === 6 ? "dotted" : b.type === 7 || b.type === 8 ? "dashed" : "solid"} ${b.color ?? "#000000"}` : "none");
    const out: string[] = [];
    out.push(`<table class="dx-table" style="width:${r2(grid.reduce((a, b) => a + b, 0))}pt${left > 10 ? `;margin-left:${r2(left / 20)}pt` : ""}"><colgroup>${grid.map((w) => `<col style="width:${r2(w)}pt"/>`).join("")}</colgroup>`);
    const placed = rows.map((r) => {
      const res: { c0: number; span: number; tc: TC; html: string; vm: number }[] = [];
      for (let k = 0; k < r.tap.tcs.length; k++) {
        const tc = r.tap.tcs[k];
        const htmlK = r.cells[k] ?? "";
        if (tc.hMerge >= 2 && res.length) {
          const last = res[res.length - 1];
          last.span = Math.max(1, col(r.tap.centers[k + 1]) - last.c0);
          continue;
        }
        const c0 = Math.max(0, col(r.tap.centers[k]));
        const c1 = Math.max(c0 + 1, col(r.tap.centers[k + 1]));
        res.push({ c0, span: c1 - c0, tc, html: htmlK, vm: tc.vMerge });
      }
      return res;
    });
    const lastRow = placed.length - 1;
    placed.forEach((row, ri) => {
      out.push("<tr>");
      for (const c of row) {
        if (c.vm === 1) continue;
        let rs = 1;
        if (c.vm === 3) for (let k = ri + 1; k < placed.length && placed[k].some((x) => x.c0 === c.c0 && x.vm === 1); k++) rs++;
        const own = c.tc.brc;
        const lastCol = c.c0 + c.span >= grid.length;
        const st = [
          `border-top:${side(own[0] ?? (ri === 0 ? tb[0] : tb[4]))}`,
          `border-left:${side(own[1] ?? (c.c0 === 0 ? tb[1] : tb[5]))}`,
          `border-bottom:${side(own[2] ?? (ri + rs - 1 === lastRow ? tb[2] : tb[4]))}`,
          `border-right:${side(own[3] ?? (lastCol ? tb[3] : tb[5]))}`,
        ];
        if (c.tc.shd) st.push(`background:${c.tc.shd}`);
        if (c.tc.vAlign === 1 || c.tc.vAlign === 2) st.push(`vertical-align:${c.tc.vAlign === 1 ? "middle" : "bottom"}`);
        out.push(`<td${c.span > 1 ? ` colspan="${c.span}"` : ""}${rs > 1 ? ` rowspan="${rs}"` : ""} style="${st.join(";")}">${c.html || "<p><br/></p>"}</td>`);
      }
      out.push("</tr>");
    });
    out.push("</table>");
    html.push(out.join(""));
    rows = [];
  };

  let start = 0;
  for (let cp = 0; cp < text.length; cp++) {
    const ch = text.charCodeAt(cp);
    if (ch !== 0x0d && ch !== 0x07) continue;
    const pr = find(papx, fcs[cp]);
    const sty = resolveStyle(pr?.istd ?? 0);
    const pp: PP = { ...sty.pp, istd: pr?.istd ?? 0, tabs: sty.pp.tabs ? [...sty.pp.tabs] : undefined, ilfo: undefined, ilvl: undefined };
    if (pr) applyPap(pr.g, pp);
    const body = runsOf(start, cp, sty.rp);
    const markRp: RP = { ...sty.rp };
    const run = find(chpx, fcs[cp]);
    if (run) applyChp(run.g, markRp, sty.rp);
    start = cp + 1;
    if (pp.inTable && (pp.itap ?? 1) >= 1) {
      closeLists();
      if (pp.ttp) {
        if (cell.length) cells.push(cell.join(""));
        rows.push({ cells, tap: pr ? readTap(pr.g) : { centers: [], tcs: [], borders: [] } });
        cells = [];
        cell = [];
        continue;
      }
      cell.push(paraHtml(pp, markRp, body));
      if (ch === 0x07) {
        cells.push(cell.join(""));
        cell = [];
      }
      continue;
    }
    if (rows.length || cells.length) {
      if (cells.length) rows.push({ cells, tap: { centers: [], tcs: cells.map(() => ({ hMerge: 0, vMerge: 0, vAlign: 0, brc: [] })), borders: [] } });
      cells = [];
      flushTable();
    }
    const lsid = pp.ilfo ? lfos[pp.ilfo - 1] : undefined;
    const lvl = lsid !== undefined ? lists.get(lsid)?.[pp.ilvl ?? 0] : undefined;
    if (lvl && pp.ilfo) {
      const depth = (pp.ilvl ?? 0) + 1;
      const tag = lvl.nfc === 23 || lvl.nfc === 255 ? "ul" : "ol";
      while (open.length >= depth && (open.length > depth || open[depth - 1].ilfo !== pp.ilfo || open[depth - 1].tag !== tag)) html.push(`</${open.pop()!.tag}>`);
      while (open.length < depth) {
        const lv = open.length;
        const l = lists.get(lsid!)?.[lv] ?? lvl;
        const prev = lv ? lists.get(lsid!)?.[lv - 1]?.indL ?? 0 : 0;
        const pad = Math.max(0, ((l.indL ?? 720 * (lv + 1)) - prev) / 20);
        const t = l.nfc === 23 || l.nfc === 255 ? "ul" : "ol";
        const lst = t === "ul" ? (l.nfc === 255 ? "none" : l.text === "o" ? "circle" : "disc") : NFC[l.nfc] ?? "decimal";
        html.push(`<${t} class="dx-list${t === "ol" && /\)$/.test(l.text) ? " dx-paren" : ""}" style="padding-left:${r2(pad)}pt;list-style-type:${lst}"${t === "ol" && l.start > 1 ? ` start="${l.start}"` : ""}>`);
        open.push({ ilfo: pp.ilfo, tag: t });
      }
      html.push(paraHtml(pp, markRp, body, "li", true));
      continue;
    }
    closeLists();
    html.push(paraHtml(pp, markRp, body));
  }
  if (cell.length) cells.push(cell.join(""));
  if (cells.length) rows.push({ cells, tap: { centers: [], tcs: cells.map(() => ({ hMerge: 0, vMerge: 0, vAlign: 0, brc: [] })), borders: [] } });
  flushTable();
  closeLists();
  return { html: html.join("") || "<p><br/></p>", page, font: base.font, size: base.size, pkg: null, sect: null, pageNumbers: false };
}
