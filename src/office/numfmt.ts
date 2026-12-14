// Excel number formats ("#,##0.00", "dd.mm.yyyy", "0%", "#,##0.00\ "грн."" …) shown the way Excel shows them.

export interface Locale {
  dec: string;
  thou: string;
  months: string[];
  monthsShort: string[];
  days: string[];
  daysShort: string[];
}
export const LOC_RU: Locale = {
  dec: ",",
  thou: " ",
  months: ["январь", "февраль", "март", "апрель", "май", "июнь", "июль", "август", "сентябрь", "октябрь", "ноябрь", "декабрь"],
  monthsShort: ["янв", "фев", "мар", "апр", "май", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"],
  days: ["воскресенье", "понедельник", "вторник", "среда", "четверг", "пятница", "суббота"],
  daysShort: ["Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"],
};
export const LOC_EN: Locale = {
  dec: ".",
  thou: ",",
  months: ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"],
  monthsShort: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
  days: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
  daysShort: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
};

/** formats Excel knows by number alone (styles.xml leaves them out) */
export const BUILTIN_FMT: Record<number, string> = {
  0: "General",
  1: "0",
  2: "0.00",
  3: "#,##0",
  4: "#,##0.00",
  9: "0%",
  10: "0.00%",
  11: "0.00E+00",
  12: "General",
  13: "General",
  14: "dd.mm.yyyy",
  15: "d-mmm-yy",
  16: "d-mmm",
  17: "mmm-yy",
  18: "h:mm AM/PM",
  19: "h:mm:ss AM/PM",
  20: "h:mm",
  21: "h:mm:ss",
  22: "dd.mm.yyyy h:mm",
  37: "#,##0 ;(#,##0)",
  38: "#,##0 ;[Red](#,##0)",
  39: "#,##0.00;(#,##0.00)",
  40: "#,##0.00;[Red](#,##0.00)",
  45: "mm:ss",
  46: "[h]:mm:ss",
  47: "mm:ss.0",
  48: "##0.0E+0",
  49: "@",
};

const DAY = 86400000;
const EPOCH = Date.UTC(1899, 11, 30);
/** Excel's day number of a date (1900 system) */
export const toSerial = (y: number, m: number, d: number) => (Date.UTC(y, m - 1, d) - EPOCH) / DAY;
export function fromSerial(n: number): Date {
  return new Date(EPOCH + Math.round(n * DAY));
}

interface Section {
  color?: string;
  cond?: [string, number];
  parts: string; // the format with brackets other than [h]/[m]/[s] taken out
}
const cache = new Map<string, Section[]>();
function sections(fmt: string): Section[] {
  let s = cache.get(fmt);
  if (s) return s;
  s = [];
  let cur = "", q = false;
  const raw: string[] = [];
  for (let i = 0; i < fmt.length; i++) {
    const ch = fmt[i];
    if (ch === '"') q = !q;
    if (ch === "\\" && !q) {
      cur += ch + (fmt[i + 1] ?? "");
      i++;
      continue;
    }
    if (ch === ";" && !q) {
      raw.push(cur);
      cur = "";
    } else cur += ch;
  }
  raw.push(cur);
  for (const r of raw) {
    const sec: Section = { parts: "" };
    sec.parts = r.replace(/\[([^\]]*)\]/g, (m, inner: string) => {
      if (/^(h+|m+|s+)$/i.test(inner)) return m;
      const c = /^(Red|Black|Blue|Green|White|Yellow|Cyan|Magenta|Красный|Синий|Зеленый)$/i.exec(inner);
      if (c) {
        sec.color = { красный: "red", синий: "blue", зеленый: "green" }[c[1].toLowerCase()] ?? c[1].toLowerCase();
        return "";
      }
      const k = /^(<=|>=|<>|<|>|=)(-?[\d.]+)$/.exec(inner);
      if (k) {
        sec.cond = [k[1], +k[2]];
        return "";
      }
      // [$грн.-422] → the text before the dash; [$-419] → nothing
      const cur = /^\$([^-]*)/.exec(inner);
      if (cur) return cur[1] ? `"${cur[1]}"` : "";
      return "";
    });
    s.push(sec);
  }
  cache.set(fmt, s);
  return s;
}

const isDateFmt = (p: string) => /[dmyhs]/i.test(p.replace(/"[^"]*"|\\./g, "")) && !/[0#?]/.test(p.replace(/"[^"]*"|\\./g, "").replace(/\.0+/, ""));
/** whether a format shows a date or a time (its values are day numbers) */
export function isDateFormat(fmt: string): boolean {
  if (!fmt || fmt === "General" || fmt === "@") return false;
  return isDateFmt(sections(fmt)[0].parts);
}

function groupInt(s: string, thou: string) {
  return s.replace(/\B(?=(\d{3})+(?!\d))/g, thou);
}

function fmtNumber(v: number, p: string, L: Locale): string {
  // literals out, placeholders counted
  let pct = 0;
  const lits: string[] = [];
  let pat = "";
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === '"') {
      const j = p.indexOf('"', i + 1);
      lits.push(p.slice(i + 1, j < 0 ? p.length : j));
      pat += "\u0001";
      i = j < 0 ? p.length : j;
    } else if (ch === "\\") {
      lits.push(p[i + 1] ?? "");
      pat += "\u0001";
      i++;
    } else if (ch === "_") {
      lits.push(" ");
      pat += "\u0001";
      i++;
    } else if (ch === "*") i++;
    else {
      if (ch === "%") pct++;
      pat += ch;
    }
  }
  v *= 100 ** pct;
  const sci = /E[+-]/i.exec(pat);
  const first = pat.search(/[0#?]/);
  if (first < 0) return pat.replace(/\u0001/g, () => lits.shift() ?? "");
  let last = first;
  for (let i = first; i < pat.length; i++) if (/[0#?.,]/.test(pat[i]) || (sci && i >= sci.index && i < sci.index + 2) || (sci && /[0#?]/.test(pat[i]))) last = i;
  const pre = pat.slice(0, first), num = pat.slice(first, last + 1), post = pat.slice(last + 1);
  let out: string;
  if (sci) {
    const mant = num.slice(0, num.search(/E/i));
    const dp = mant.includes(".") ? mant.split(".")[1].replace(/[^0#?]/g, "").length : 0;
    const [m, e] = Math.abs(v).toExponential(dp).split("e");
    out = m.replace(".", L.dec) + "E" + (+e < 0 ? "-" : "+") + String(Math.abs(+e)).padStart(2, "0");
  } else {
    const dot = num.indexOf(".");
    const ip = dot < 0 ? num : num.slice(0, dot);
    const fp = dot < 0 ? "" : num.slice(dot + 1);
    const thousands = ip.includes(",");
    // trailing commas scale by a thousand
    let scale = 0;
    const ipCore = ip.replace(/,+$/, (m) => ((scale = m.length), ""));
    v /= 1000 ** scale;
    const fmin = (fp.match(/0/g) ?? []).length, fmax = (fp.match(/[0#?]/g) ?? []).length;
    let s = Math.abs(v).toFixed(fmax);
    let [i, f = ""] = s.split(".");
    while (f.length > fmin && f.endsWith("0")) f = f.slice(0, -1);
    const imin = (ipCore.match(/0/g) ?? []).length;
    if (i === "0" && imin === 0) i = "";
    i = i.padStart(imin, "0");
    if (thousands) i = groupInt(i, L.thou);
    out = i + (fmax > 0 && (f.length || dot >= 0) ? (f.length || fp.includes("0") ? L.dec + f : "") : "");
    if (dot >= 0 && fmin === 0 && !f.length) out = i;
  }
  const res = (pre + "\u0002" + post).replace(/\u0001/g, () => lits.shift() ?? "");
  return res.replace("\u0002", out);
}

function fmtDate(v: number, p: string, L: Locale): string {
  const d = fromSerial(v);
  const Y = d.getUTCFullYear(), M = d.getUTCMonth(), D = d.getUTCDate(), wd = d.getUTCDay();
  const totalSec = Math.round((v - Math.floor(v)) * 86400);
  const H = Math.floor(totalSec / 3600), Mi = Math.floor((totalSec % 3600) / 60);
  const S = totalSec % 60;
  const ampm = /AM\/PM|A\/P/i.test(p);
  let out = "";
  const toks = p.match(/"[^"]*"|\\.|\[h+\]|\[m+\]|\[s+\]|AM\/PM|A\/P|y+|m+|d+|h+|s+|\.0+|./gi) ?? [];
  // "m" after an hour or before seconds is minutes
  const kinds = toks.map((t) => t.toLowerCase());
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i], k = kinds[i];
    if (t.startsWith('"')) out += t.slice(1, -1);
    else if (t.startsWith("\\")) out += t[1];
    else if (/^\[h+\]$/.test(k)) out += String(Math.floor(v * 24));
    else if (/^\[m+\]$/.test(k)) out += String(Math.floor(v * 1440));
    else if (/^\[s+\]$/.test(k)) out += String(Math.round(v * 86400));
    else if (k === "am/pm") out += H >= 12 ? "PM" : "AM";
    else if (k === "a/p") out += H >= 12 ? "P" : "A";
    else if (k[0] === "y") out += k.length <= 2 ? String(Y % 100).padStart(2, "0") : String(Y);
    else if (k[0] === "d") out += k.length === 1 ? D : k.length === 2 ? String(D).padStart(2, "0") : k.length === 3 ? L.daysShort[wd] : L.days[wd];
    else if (k[0] === "h") {
      const hh = ampm ? H % 12 || 12 : H;
      out += k.length >= 2 ? String(hh).padStart(2, "0") : hh;
    } else if (k[0] === "m") {
      let prev = "", next = "";
      for (let j = i - 1; j >= 0; j--) if (/^[hdys]|^\[/.test(kinds[j])) { prev = kinds[j]; break; }
      for (let j = i + 1; j < toks.length; j++) if (/^[hdys]|^\[/.test(kinds[j])) { next = kinds[j]; break; }
      const minutes = (prev[0] === "h" || prev.startsWith("[h")) || next[0] === "s";
      if (minutes) out += k.length >= 2 ? String(Mi).padStart(2, "0") : Mi;
      else out += k.length === 1 ? M + 1 : k.length === 2 ? String(M + 1).padStart(2, "0") : k.length === 3 ? L.monthsShort[M] : k.length === 5 ? L.months[M][0] : L.months[M];
    } else if (k[0] === "s") out += k.length >= 2 ? String(S).padStart(2, "0") : S;
    else if (k.startsWith(".0")) out += L.dec + String(Math.round((v * 86400 % 1) * 10 ** (k.length - 1))).padStart(k.length - 1, "0");
    else out += t;
  }
  return out;
}

export function fmtGeneral(v: number, L: Locale): string {
  if (!isFinite(v)) return "#NUM!";
  if (v === 0) return "0";
  const a = Math.abs(v);
  let s: string;
  if (a >= 1e11 || a < 1e-9) s = v.toExponential(5).replace(/\.?0+e/, "e").replace("e", "E").replace(/E\+?(-?)(\d)$/, "E$1+0$2".replace("+-", "-"));
  else s = String(+v.toPrecision(11));
  return s.replace(".", L.dec);
}

/** A value as text in a format, with the colour the format gives it (if any). */
export function formatValue(v: number | string | boolean | null, fmt: string, L: Locale): { text: string; color?: string } {
  if (v === null || v === "") return { text: "" };
  if (typeof v === "boolean") return { text: v ? "TRUE" : "FALSE" };
  const secs = fmt && fmt !== "General" ? sections(fmt) : null;
  if (typeof v === "string") {
    const t = secs?.[3] ?? (secs && secs.length === 1 && secs[0].parts.includes("@") ? secs[0] : null);
    if (!t) return { text: v };
    return { text: t.parts.replace(/"([^"]*)"/g, "$1").replace(/@/g, v), color: t.color };
  }
  if (!secs || (secs.length === 1 && secs[0].parts.trim().toLowerCase() === "general")) return { text: fmtGeneral(v, L) };
  if (secs[0].parts === "@") return { text: fmtGeneral(v, L) };
  let sec = secs[0], val = v;
  if (secs.some((s) => s.cond)) {
    const pass = (s: Section) => {
      const [op, n] = s.cond!;
      return op === "<" ? v < n : op === "<=" ? v <= n : op === ">" ? v > n : op === ">=" ? v >= n : op === "=" ? v === n : v !== n;
    };
    sec = secs.find((s) => s.cond && pass(s)) ?? secs.find((s) => !s.cond) ?? secs[0];
    if (sec !== secs[0] && v < 0) val = Math.abs(v);
  } else if (v < 0 && secs.length >= 2) {
    sec = secs[1];
    val = -v;
  } else if (v === 0 && secs.length >= 3) sec = secs[2];
  const p = sec.parts;
  if (p.trim().toLowerCase() === "general") return { text: (val < 0 ? "-" : "") + fmtGeneral(Math.abs(val), L), color: sec.color };
  if (isDateFmt(p)) return { text: v < 0 ? "########" : fmtDate(val, p, L), color: sec.color };
  let text = fmtNumber(val, p, L);
  if (val < 0 && sec === secs[0]) text = "-" + text;
  return { text, color: sec.color };
}
