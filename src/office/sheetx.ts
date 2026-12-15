// What a sheet draws over its cells: conditional formatting worked out per cell, the autofilter, and charts.
// Plain logic, no DOM: sheets.ts draws, xlsx.ts saves.
import { key, type AutoFilter, type Book, type CfLook, type CfRule, type Chart, type Rect } from "./book";
import { FErr, type Val } from "./formula";

const num = (v: Val): number | null => (typeof v === "number" && isFinite(v) ? v : null);
const inRect = (r: number, c: number, x: Rect) => r >= x.r0 && r <= x.r1 && c >= x.c0 && c <= x.c1;

// ------------------------------------------------------------------ conditional formatting
export interface CfOut {
  look?: CfLook;
  /** a colour scale's fill */
  scale?: string;
  /** a data bar: how far it reaches (0..1) and its colour */
  bar?: { frac: number; color: string };
}

function hex(c: string): [number, number, number] {
  const x = c.replace("#", "").padStart(6, "0");
  return [parseInt(x.slice(0, 2), 16), parseInt(x.slice(2, 4), 16), parseInt(x.slice(4, 6), 16)];
}
function mix(a: string, b: string, t: number): string {
  const p = hex(a), q = hex(b);
  return "#" + p.map((v, i) => Math.round(v + (q[i] - v) * t).toString(16).padStart(2, "0")).join("");
}

/** every number (or every value) in a rule's ranges, for scales, bars, top-N and duplicates */
function cellsOf(book: Book, si: number, ranges: Rect[], cb: (v: Val, r: number, c: number) => void) {
  const s = book.sheets[si];
  for (const k of s.cells.keys()) {
    const r = Math.floor(k / 16384), c = k % 16384;
    if (ranges.some((x) => inRect(r, c, x))) cb(book.value(si, r, c), r, c);
  }
}

const cmpText = (v: Val) => (v === null ? "" : v instanceof FErr ? v.code : String(v)).toLowerCase();

function cellRule(rule: Extract<CfRule, { type: "cell" }>, v: Val): boolean {
  if (v === null || v instanceof FErr) return false;
  const n = num(v);
  const an = typeof rule.a === "number" ? rule.a : null;
  if (an !== null && n !== null) {
    const bn = typeof rule.b === "number" ? rule.b : an;
    switch (rule.op) {
      case "gt": return n > an;
      case "lt": return n < an;
      case "ge": return n >= an;
      case "le": return n <= an;
      case "eq": return n === an;
      case "ne": return n !== an;
      case "between": return n >= Math.min(an, bn) && n <= Math.max(an, bn);
    }
  }
  if (an !== null) return rule.op === "ne";
  const t = cmpText(v), a = String(rule.a).toLowerCase();
  if (rule.op === "eq") return t === a;
  if (rule.op === "ne") return t !== a;
  return false;
}

/** a function that says what the sheet's rules do to one cell; the work over whole ranges is done once */
export function cfPrepare(book: Book, si: number): (r: number, c: number) => CfOut | null {
  const list = book.sheets[si].cf ?? [];
  if (!list.length) return () => null;
  const stats = new Map<number, { min: number; max: number; cut?: number; dups?: Set<string> }>();
  const stat = (i: number) => {
    let st = stats.get(i);
    if (st) return st;
    const { ranges, rule } = list[i];
    const ns: number[] = [];
    const seen = new Map<string, number>();
    cellsOf(book, si, ranges, (v) => {
      const n = num(v);
      if (n !== null) ns.push(n);
      if (v !== null && v !== "") seen.set(cmpText(v), (seen.get(cmpText(v)) ?? 0) + 1);
    });
    st = { min: ns.length ? Math.min(...ns) : 0, max: ns.length ? Math.max(...ns) : 0 };
    if (rule.type === "top" && ns.length) {
      const sorted = ns.sort((a, b) => (rule.bottom ? a - b : b - a));
      st.cut = sorted[Math.min(sorted.length, Math.max(1, rule.n)) - 1];
    }
    if (rule.type === "dup") st.dups = new Set([...seen].filter(([, k]) => k > 1).map(([t]) => t));
    stats.set(i, st);
    return st;
  };
  return (r, c) => {
    let out: CfOut | null = null;
    // the first rule listed wins over later ones, as Excel's priority 1 over 2
    for (let i = list.length - 1; i >= 0; i--) {
      const { ranges, rule } = list[i];
      if (!ranges.some((x) => inRect(r, c, x))) continue;
      const v = book.value(si, r, c);
      if (v === null) continue;
      const n = num(v);
      let look: CfLook | undefined;
      if (rule.type === "cell") {
        if (cellRule(rule, v)) look = rule.look;
      } else if (rule.type === "text") {
        if (rule.text && cmpText(v).includes(rule.text.toLowerCase())) look = rule.look;
      } else if (rule.type === "dup") {
        if (stat(i).dups!.has(cmpText(v))) look = rule.look;
      } else if (rule.type === "top") {
        const st = stat(i);
        if (n !== null && st.cut !== undefined && (rule.bottom ? n <= st.cut : n >= st.cut)) look = rule.look;
      } else if (n !== null) {
        const st = stat(i);
        const t = st.max > st.min ? (n - st.min) / (st.max - st.min) : 0.5;
        out ??= {};
        if (rule.type === "scale") {
          const cs = rule.colors;
          out.scale = cs.length === 3 ? (t < 0.5 ? mix(cs[0], cs[1], t * 2) : mix(cs[1], cs[2], t * 2 - 1)) : mix(cs[0], cs[1], t);
        } else {
          // bars start at zero when the numbers do, so a bar's length reads as its size
          const lo = Math.min(0, st.min), hi = Math.max(st.max, lo + 1e-9);
          out.bar = { frac: Math.max(0, Math.min(1, (n - lo) / (hi - lo))), color: rule.color };
        }
      }
      if (look) {
        out ??= {};
        out.look = { ...out.look, ...look };
      }
    }
    return out;
  };
}

// ------------------------------------------------------------------ autofilter
/** the block an autofilter takes from a selection: a single cell grows to the data around it */
export function filterBlock(book: Book, si: number, sel: Rect): Rect {
  const s = book.sheets[si];
  const has = (r: number, c: number) => {
    const cell = s.cells.get(key(r, c));
    return !!cell && (cell.v !== null || cell.f !== undefined);
  };
  let { r0, c0, r1, c1 } = sel;
  if (r0 === r1 && c0 === c1) {
    // grow while any cell on an edge's outside has something in it
    for (let grew = true, n = 0; grew && n < 2000; n++) {
      grew = false;
      const row = (r: number) => { for (let c = Math.max(0, c0 - 1); c <= c1 + 1; c++) if (has(r, c)) return true; return false; };
      const col = (c: number) => { for (let r = Math.max(0, r0 - 1); r <= r1 + 1; r++) if (has(r, c)) return true; return false; };
      if (r0 > 0 && row(r0 - 1)) { r0--; grew = true; }
      if (row(r1 + 1)) { r1++; grew = true; }
      if (c0 > 0 && col(c0 - 1)) { c0--; grew = true; }
      if (col(c1 + 1)) { c1++; grew = true; }
    }
  }
  return { r0, c0, r1: Math.max(r1, r0 + 1), c1 };
}

/** the filter's block reaches down to the last row that has data in its columns */
export function filterExtent(book: Book, si: number, f: AutoFilter): number {
  const s = book.sheets[si];
  let last = f.r1;
  for (const [k, cell] of s.cells) {
    const r = Math.floor(k / 16384), c = k % 16384;
    if (r > last && c >= f.c0 && c <= f.c1 && (cell.v !== null || cell.f !== undefined)) last = r;
  }
  return last;
}

/** the rows the filter hides, column criteria taken together */
export function filterHidden(f: AutoFilter, text: (r: number, c: number) => string): Set<number> {
  const out = new Set<number>();
  if (!f.show.size) return out;
  const sets = [...f.show].map(([c, vs]) => [c, new Set(vs)] as const);
  for (let r = f.r0 + 1; r <= f.r1; r++) if (sets.some(([c, vs]) => !vs.has(text(r, c)))) out.add(r);
  return out;
}

// ------------------------------------------------------------------ charts
export interface ChartData {
  cats: string[];
  series: { name: string; vals: (number | null)[] }[];
}

/** how a chart reads its block: the data's sheet, the direction series run, and whether a heading row and a category column come first */
export function chartLayout(book: Book, si: number, ch: Chart) {
  const ds = ch.sheet ? book.sheetIndex(ch.sheet) : si;
  const { r0, c0, r1, c1 } = ch.ref;
  // run along rows: swap the axes and the same reading serves
  const byRow = ch.byRow ?? c1 - c0 > r1 - r0;
  const at = (i: number, j: number) => (byRow ? [r0 + j, c0 + i] : [r0 + i, c0 + j]) as [number, number];
  const ni = byRow ? c1 - c0 + 1 : r1 - r0 + 1, nj = byRow ? r1 - r0 + 1 : c1 - c0 + 1;
  let head = 0, catCol = 0;
  if (ds >= 0) {
    const isText = (r: number, c: number) => {
      const v = book.value(ds, r, c);
      return v !== null && num(v) === null;
    };
    for (let j = 0; j < nj; j++) if (isText(...at(0, j))) head = 1;
    for (let i = head; i < ni; i++) if (isText(...at(i, 0))) catCol = 1;
    if (nj === 1) catCol = 0;
  }
  return { ds, byRow, at, ni, nj, head, catCol };
}

/** a chart's block read as categories and series: a text first column (or row) names the categories, a text first row names the series */
export function chartData(book: Book, si: number, ch: Chart, text: (si: number, r: number, c: number) => string): ChartData {
  const { ds, at, ni, nj, head, catCol } = chartLayout(book, si, ch);
  if (ds < 0) return { cats: [], series: [] };
  const cats: string[] = [];
  for (let i = head; i < ni; i++) cats.push(catCol ? text(ds, ...at(i, 0)) : String(i - head + 1));
  const series: ChartData["series"] = [];
  for (let j = catCol; j < nj; j++) {
    const vals: (number | null)[] = [];
    for (let i = head; i < ni; i++) vals.push(num(book.value(ds, ...at(i, j))));
    series.push({ name: head ? text(ds, ...at(0, j)) : `${j - catCol + 1}`, vals });
  }
  return { cats, series };
}

export const CHART_COLORS = ["#4472c4", "#ed7d31", "#a5a5a5", "#ffc000", "#5b9bd5", "#70ad47", "#264478", "#9e480e", "#636363", "#997300"];

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** a round step for an axis: 1, 2 or 5 times a power of ten */
function niceStep(span: number, n: number) {
  const raw = span / Math.max(1, n);
  const p = Math.pow(10, Math.floor(Math.log10(raw || 1)));
  const m = raw / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p;
}
const short = (v: number) => {
  const a = Math.abs(v);
  if (a >= 1e9) return +(v / 1e9).toFixed(1) + "B";
  if (a >= 1e6) return +(v / 1e6).toFixed(1) + "M";
  if (a >= 1e4) return +(v / 1e3).toFixed(1) + "K";
  return String(+v.toFixed(6));
};

/** the chart as SVG, at w × h pixels */
export function chartSvg(ch: Chart, d: ChartData, w: number, h: number): string {
  const font = 'font-family="Segoe UI, Calibri, Arial, sans-serif"';
  const out: string[] = [`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" ${font}>`, `<rect width="${w}" height="${h}" fill="#fff"/>`];
  let top = 10;
  if (ch.title) {
    out.push(`<text x="${w / 2}" y="26" font-size="15" text-anchor="middle" fill="#404040">${esc(ch.title)}</text>`);
    top = 40;
  }
  const legend = ch.legend !== false && (ch.kind === "pie" ? d.cats.length > 0 : d.series.length > 0);
  const names = ch.kind === "pie" ? d.cats : d.series.map((s) => s.name);
  const legH = legend ? 26 : 0;
  const bottom = h - 8 - legH;
  if (legend) {
    // one row under the plot, items as wide as their names
    let x = 0;
    const items = names.map((n, i) => {
      const t = n.length > 18 ? n.slice(0, 17) + "…" : n;
      const iw = 16 + t.length * 6.5 + 14;
      const it = { t, x, i };
      x += iw;
      return it;
    });
    const x0 = Math.max(6, (w - x) / 2);
    for (const it of items) {
      if (x0 + it.x > w - 20) break;
      const c = CHART_COLORS[it.i % CHART_COLORS.length];
      out.push(`<rect x="${x0 + it.x}" y="${h - 22}" width="10" height="10" fill="${c}"/><text x="${x0 + it.x + 14}" y="${h - 13}" font-size="11" fill="#595959">${esc(it.t)}</text>`);
    }
  }
  if (!d.series.length || !d.cats.length) {
    out.push("</svg>");
    return out.join("");
  }
  if (ch.kind === "pie") {
    const vals = d.series[0].vals.map((v) => Math.max(0, v ?? 0));
    const sum = vals.reduce((a, b) => a + b, 0) || 1;
    const cx = w / 2, cy = (top + bottom) / 2, R = Math.max(10, Math.min(w - 20, bottom - top) / 2 - 4);
    let a = -Math.PI / 2;
    vals.forEach((v, i) => {
      const da = (v / sum) * Math.PI * 2;
      if (da <= 0) return;
      const c = CHART_COLORS[i % CHART_COLORS.length];
      if (da >= Math.PI * 2 - 1e-6) out.push(`<circle cx="${cx}" cy="${cy}" r="${R}" fill="${c}" stroke="#fff"/>`);
      else {
        const x1 = cx + R * Math.cos(a), y1 = cy + R * Math.sin(a), x2 = cx + R * Math.cos(a + da), y2 = cy + R * Math.sin(a + da);
        out.push(`<path d="M${cx},${cy}L${x1.toFixed(2)},${y1.toFixed(2)}A${R},${R} 0 ${da > Math.PI ? 1 : 0} 1 ${x2.toFixed(2)},${y2.toFixed(2)}Z" fill="${c}" stroke="#fff" stroke-width="1.5"/>`);
      }
      const pct = Math.round((v / sum) * 100);
      if (pct >= 5) {
        const m = a + da / 2;
        out.push(`<text x="${(cx + R * 0.62 * Math.cos(m)).toFixed(1)}" y="${(cy + R * 0.62 * Math.sin(m) + 4).toFixed(1)}" font-size="11" text-anchor="middle" fill="#fff">${pct}%</text>`);
      }
      a += da;
    });
    out.push("</svg>");
    return out.join("");
  }
  const all = d.series.flatMap((s) => s.vals.filter((v): v is number => v !== null));
  let lo = Math.min(0, ...all), hi = Math.max(0, ...all);
  if (hi === lo) hi = lo + 1;
  const step = niceStep(hi - lo, 5);
  lo = Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;
  const horiz = ch.kind === "bar";
  const labW = horiz ? Math.min(110, 12 + Math.max(...d.cats.map((c) => c.length)) * 6.5) : Math.max(30, 10 + Math.max(short(lo).length, short(hi).length) * 6.5);
  const L = 8 + labW, R = w - 14, T = top, B = bottom - (horiz ? 18 : 22);
  if (R - L < 20 || B - T < 20) {
    out.push("</svg>");
    return out.join("");
  }
  // values along the value axis
  const vpos = (v: number) => (horiz ? L + ((v - lo) / (hi - lo)) * (R - L) : B - ((v - lo) / (hi - lo)) * (B - T));
  for (let v = lo; v <= hi + step / 2; v += step) {
    const p = vpos(v);
    if (horiz) out.push(`<line x1="${p.toFixed(1)}" y1="${T}" x2="${p.toFixed(1)}" y2="${B}" stroke="#d9d9d9"/><text x="${p.toFixed(1)}" y="${B + 14}" font-size="10" text-anchor="middle" fill="#595959">${short(v)}</text>`);
    else out.push(`<line x1="${L}" y1="${p.toFixed(1)}" x2="${R}" y2="${p.toFixed(1)}" stroke="#d9d9d9"/><text x="${L - 5}" y="${(p + 3.5).toFixed(1)}" font-size="10" text-anchor="end" fill="#595959">${short(v)}</text>`);
  }
  const n = d.cats.length;
  const band = ((horiz ? B - T : R - L) / n);
  const zero = vpos(0);
  // categories along the other axis; thinned out when they would overlap
  const every = Math.max(1, Math.ceil((horiz ? 14 : 60) / band));
  d.cats.forEach((c, i) => {
    if (i % every) return;
    const t = c.length > (horiz ? 16 : Math.max(4, Math.floor(band * every / 6.5))) ? c.slice(0, horiz ? 15 : Math.max(3, Math.floor(band * every / 6.5) - 1)) + "…" : c;
    if (horiz) out.push(`<text x="${L - 5}" y="${(T + band * (i + 0.5) + 3.5).toFixed(1)}" font-size="10" text-anchor="end" fill="#595959">${esc(t)}</text>`);
    else out.push(`<text x="${(L + band * (i + 0.5)).toFixed(1)}" y="${B + 15}" font-size="10" text-anchor="middle" fill="#595959">${esc(t)}</text>`);
  });
  const ns = d.series.length;
  if (ch.kind === "line") {
    d.series.forEach((s, j) => {
      const c = CHART_COLORS[j % CHART_COLORS.length];
      let path = "";
      s.vals.forEach((v, i) => {
        if (v === null) return;
        path += `${path && s.vals[i - 1] !== null ? "L" : "M"}${(L + band * (i + 0.5)).toFixed(1)},${vpos(v).toFixed(1)}`;
      });
      out.push(`<path d="${path}" fill="none" stroke="${c}" stroke-width="2.25" stroke-linejoin="round"/>`);
      s.vals.forEach((v, i) => v !== null && out.push(`<circle cx="${(L + band * (i + 0.5)).toFixed(1)}" cy="${vpos(v).toFixed(1)}" r="3" fill="${c}"/>`));
    });
  } else {
    const gap = band * 0.25, bw = (band - gap * 2) / ns;
    d.series.forEach((s, j) => {
      const c = CHART_COLORS[j % CHART_COLORS.length];
      s.vals.forEach((v, i) => {
        if (v === null) return;
        const p = vpos(v);
        const o = (horiz ? T : L) + band * i + gap + bw * j;
        if (horiz) out.push(`<rect x="${Math.min(p, zero).toFixed(1)}" y="${o.toFixed(1)}" width="${Math.abs(p - zero).toFixed(1)}" height="${Math.max(1, bw - 1).toFixed(1)}" fill="${c}"/>`);
        else out.push(`<rect x="${o.toFixed(1)}" y="${Math.min(p, zero).toFixed(1)}" width="${Math.max(1, bw - 1).toFixed(1)}" height="${Math.abs(p - zero).toFixed(1)}" fill="${c}"/>`);
      });
    });
  }
  out.push(horiz ? `<line x1="${zero.toFixed(1)}" y1="${T}" x2="${zero.toFixed(1)}" y2="${B}" stroke="#bfbfbf"/>` : `<line x1="${L}" y1="${zero.toFixed(1)}" x2="${R}" y2="${zero.toFixed(1)}" stroke="#bfbfbf"/>`);
  out.push("</svg>");
  return out.join("");
}
