// .docx in and out for «Документи». Reading turns the document into the editor's HTML with every paragraph and
// run carrying its final look inline (styles resolved), so it shows as Word shows it. Writing walks the edited
// HTML back into WordprocessingML; a file that was opened keeps its own package (styles, headers, footers,
// pictures, settings) and only document.xml is rewritten. Both sides run in node for tests: writing takes a small
// tree (HNode) that the app builds from the DOM and tests build from the HTML text.
import { kid, kids, onOff, parseXml, path, type XNode } from "./xml";
import { unzip, utf8, xmlEsc, zip } from "./zip";

export interface PageSetup {
  /** all in points */
  w: number;
  h: number;
  top: number;
  right: number;
  bottom: number;
  left: number;
  landscape: boolean;
}
export const A4: PageSetup = { w: 595.3, h: 841.9, top: 56.7, right: 28.35, bottom: 56.7, left: 85.05, landscape: false };
export const mm = (v: number) => (v * 72) / 25.4;
export const toMm = (pt: number) => (pt * 25.4) / 72;

export interface DocxDoc {
  html: string;
  page: PageSetup;
  font: string;
  /** pt */
  size: number;
  /** the opened package, kept so that what the editor does not show survives saving */
  pkg: Map<string, Uint8Array> | null;
  /** the last section's properties as they were (headers, footers, columns) */
  sect: string | null;
  /** page numbers at the top centre from page 2, as ДСТУ 4163 asks */
  pageNumbers: boolean;
}

/** Word's "single" line for the usual fonts is about 1.15 of the font size */
export const LINE = 1.15;
const tw = (v: string | undefined) => (v === undefined ? undefined : +v / 20);
const r2 = (v: number) => Math.round(v * 100) / 100;
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// ------------------------------------------------------------------ reading
interface PP {
  jc?: string;
  indL?: number;
  indR?: number;
  first?: number;
  before?: number;
  after?: number;
  line?: number;
  lineRule?: string;
  pbb?: boolean;
  numId?: string;
  ilvl?: number;
  tabs?: { pos: number; val: string }[];
  shd?: string;
}
interface RP {
  font?: string;
  size?: number;
  b?: boolean;
  i?: boolean;
  u?: boolean;
  s?: boolean;
  caps?: boolean;
  color?: string;
  bg?: string;
  va?: string;
  hidden?: boolean;
}
interface StyleDef {
  type: string;
  basedOn?: string;
  pPr?: XNode;
  rPr?: XNode;
  tblPr?: XNode;
  name: string;
}
const HL: Record<string, string> = {
  yellow: "#ffff00", green: "#00ff00", cyan: "#00ffff", magenta: "#ff00ff", blue: "#0000ff", red: "#ff0000", darkBlue: "#000080", darkCyan: "#008080",
  darkGreen: "#008000", darkMagenta: "#800080", darkRed: "#800000", darkYellow: "#808000", darkGray: "#808080", lightGray: "#c0c0c0", black: "#000000", white: "#ffffff",
};

function readPP(n: XNode | undefined, into: PP) {
  if (!n) return;
  const jc = kid(n, "jc")?.a.val;
  if (jc) into.jc = jc === "both" || jc === "distribute" ? "justify" : jc === "start" ? "left" : jc === "end" ? "right" : jc;
  const ind = kid(n, "ind");
  if (ind) {
    const l = ind.a.left ?? ind.a.start;
    if (l !== undefined) into.indL = +l / 20;
    const r = ind.a.right ?? ind.a.end;
    if (r !== undefined) into.indR = +r / 20;
    if (ind.a.firstLine !== undefined) into.first = +ind.a.firstLine / 20;
    if (ind.a.hanging !== undefined) into.first = -ind.a.hanging / 20;
  }
  const sp = kid(n, "spacing");
  if (sp) {
    if (sp.a.before !== undefined && sp.a.beforeAutospacing !== "1") into.before = +sp.a.before / 20;
    if (sp.a.after !== undefined && sp.a.afterAutospacing !== "1") into.after = +sp.a.after / 20;
    if (sp.a.line !== undefined) {
      into.line = +sp.a.line;
      into.lineRule = sp.a.lineRule ?? "auto";
    }
  }
  const pbb = onOff(kid(n, "pageBreakBefore"));
  if (pbb !== undefined) into.pbb = pbb;
  const np = kid(n, "numPr");
  if (np) {
    const id = kid(np, "numId")?.a.val;
    if (id !== undefined) into.numId = id;
    const lv = kid(np, "ilvl")?.a.val;
    if (lv !== undefined) into.ilvl = +lv;
  }
  const tabs = kid(n, "tabs");
  if (tabs) {
    const list = (into.tabs ?? []).slice();
    for (const t of kids(tabs, "tab")) {
      const pos = +(t.a.pos ?? 0) / 20;
      const i = list.findIndex((x) => Math.abs(x.pos - pos) < 0.5);
      if (i >= 0) list.splice(i, 1);
      if (t.a.val !== "clear") list.push({ pos, val: t.a.val === "end" ? "right" : t.a.val === "start" ? "left" : t.a.val });
    }
    into.tabs = list.sort((a, b) => a.pos - b.pos);
  }
  const shd = kid(n, "shd")?.a.fill;
  if (shd && shd !== "auto") into.shd = "#" + shd;
}

function readRP(n: XNode | undefined, into: RP, theme: { major: string; minor: string }) {
  if (!n) return;
  const f = kid(n, "rFonts");
  if (f) {
    const name = f.a.hAnsi ?? f.a.ascii ?? f.a.cs;
    const th = f.a.hAnsiTheme ?? f.a.asciiTheme;
    if (name) into.font = name;
    else if (th) into.font = th.startsWith("major") ? theme.major : theme.minor;
  }
  const flag = (tag: string, k: "b" | "i" | "s" | "caps" | "hidden") => {
    const v = onOff(kid(n, tag));
    if (v !== undefined) into[k] = v;
  };
  flag("b", "b");
  flag("i", "i");
  flag("strike", "s");
  flag("caps", "caps");
  flag("vanish", "hidden");
  const u = kid(n, "u")?.a.val;
  if (u !== undefined) into.u = u !== "none";
  const sz = kid(n, "sz")?.a.val;
  if (sz) into.size = +sz / 2;
  const c = kid(n, "color")?.a.val;
  if (c) into.color = c === "auto" ? undefined : "#" + c;
  const hl = kid(n, "highlight")?.a.val;
  if (hl && hl !== "none") into.bg = HL[hl];
  const shd = kid(n, "shd")?.a.fill;
  if (shd && shd !== "auto" && !into.bg) into.bg = "#" + shd;
  const va = kid(n, "vertAlign")?.a.val;
  if (va) into.va = va === "superscript" ? "super" : va === "subscript" ? "sub" : undefined;
}

function ppCss(p: PP, inList = false): string {
  const s: string[] = [];
  if (p.jc && p.jc !== "left") s.push(`text-align:${p.jc}`);
  if (!inList) {
    if (p.indL) s.push(`margin-left:${r2(p.indL)}pt`);
    if (p.first) s.push(`text-indent:${r2(p.first)}pt`);
  }
  if (p.indR) s.push(`margin-right:${r2(p.indR)}pt`);
  if (p.before) s.push(`padding-top:${r2(p.before)}pt`);
  if (p.after) s.push(`padding-bottom:${r2(p.after)}pt`);
  if (p.line !== undefined) {
    if (p.lineRule === "auto") s.push(`line-height:${r2((p.line / 240) * LINE)}`);
    else s.push(`line-height:${r2(p.line / 20)}pt`);
  }
  if (p.shd) s.push(`background:${p.shd}`);
  return s.join(";");
}
function rpCss(r: RP, base: { font: string; size: number }): string {
  const s: string[] = [];
  if (r.font && r.font !== base.font) s.push(`font-family:'${r.font}'`);
  if (r.size && r.size !== base.size) s.push(`font-size:${r.size}pt`);
  if (r.b) s.push("font-weight:bold");
  if (r.i) s.push("font-style:italic");
  if (r.u || r.s) s.push(`text-decoration:${[r.u ? "underline" : "", r.s ? "line-through" : ""].filter(Boolean).join(" ")}`);
  if (r.caps) s.push("text-transform:uppercase");
  if (r.color && r.color.toLowerCase() !== "#000000") s.push(`color:${r.color}`);
  if (r.bg) s.push(`background-color:${r.bg}`);
  if (r.va) s.push(`vertical-align:${r.va};font-size:${r2((r.size ?? base.size) * 0.65)}pt`);
  return s.join(";");
}

export async function readDocx(data: Uint8Array | ArrayBuffer): Promise<DocxDoc> {
  const files = await unzip(data);
  const docPart = "word/document.xml";
  const docXml = files.get(docPart);
  if (!docXml) throw new Error("no word/document.xml");
  const relsOf = (part: string) => {
    const dir = part.slice(0, part.lastIndexOf("/") + 1);
    const rp = `${dir}_rels/${part.slice(dir.length)}.rels`;
    const m = new Map<string, { target: string; type: string; external: boolean }>();
    const x = files.get(rp);
    if (!x) return m;
    for (const r of kids(parseXml(utf8(x)), "Relationship")) {
      const ext = r.a.TargetMode === "External";
      let t = r.a.Target ?? "";
      if (!ext) t = t.startsWith("/") ? t.slice(1) : normPath(dir + t);
      m.set(r.a.Id, { target: t, type: r.a.Type ?? "", external: ext });
    }
    return m;
  };
  const rels = relsOf(docPart);
  // theme fonts
  const theme = { major: "Calibri Light", minor: "Calibri" };
  const themeRel = [...rels.values()].find((r) => r.type.endsWith("/theme"));
  if (themeRel && files.get(themeRel.target)) {
    const t = parseXml(utf8(files.get(themeRel.target)));
    const fs = findFirst(t, "fontScheme");
    const maj = path(fs, "majorFont", "latin")?.a.typeface;
    const min = path(fs, "minorFont", "latin")?.a.typeface;
    if (maj) theme.major = maj;
    if (min) theme.minor = min;
  }
  // styles
  const styles = new Map<string, StyleDef>();
  const defPP: PP = {};
  const defRP: RP = { font: theme.minor, size: 10 };
  let defParaStyle = "";
  const stRel = [...rels.values()].find((r) => r.type.endsWith("/styles"));
  const stXml = files.get(stRel?.target ?? "word/styles.xml");
  if (stXml) {
    const root = (parseXml(utf8(stXml)));
    const dd = kid(root, "docDefaults");
    readRP(path(dd, "rPrDefault", "rPr"), defRP, theme);
    readPP(path(dd, "pPrDefault", "pPr"), defPP);
    for (const s of kids(root, "style")) {
      const id = s.a.styleId;
      if (!id) continue;
      styles.set(id, { type: s.a.type ?? "paragraph", basedOn: kid(s, "basedOn")?.a.val, pPr: kid(s, "pPr"), rPr: kid(s, "rPr"), tblPr: kid(s, "tblPr"), name: kid(s, "name")?.a.val ?? id });
      if (s.a.type === "paragraph" && (s.a.default === "1" || s.a.default === "true")) defParaStyle = id;
    }
  }
  const chain = (id: string | undefined): StyleDef[] => {
    const out: StyleDef[] = [];
    const seen = new Set<string>();
    while (id && styles.has(id) && !seen.has(id)) {
      seen.add(id);
      const s = styles.get(id)!;
      out.unshift(s);
      id = s.basedOn;
    }
    return out;
  };
  // numbering
  const nums = new Map<string, { lvls: Map<number, { fmt: string; text: string; start: number; indL?: number; first?: number }>; starts: Map<number, number> }>();
  const numRel = [...rels.values()].find((r) => r.type.endsWith("/numbering"));
  const numXml = numRel && files.get(numRel.target);
  if (numXml) {
    const root = (parseXml(utf8(numXml)));
    const abs = new Map<string, XNode>();
    for (const a of kids(root, "abstractNum")) abs.set(a.a.abstractNumId, a);
    for (const n of kids(root, "num")) {
      let a = abs.get(kid(n, "abstractNumId")?.a.val ?? "");
      // a list that takes its levels from a style's list
      const link = a && kid(a, "numStyleLink")?.a.val;
      if (link) {
        const sid = chain(link).map((s) => path(s.pPr, "numPr", "numId")?.a.val).filter(Boolean).pop();
        const n2 = kids(root, "num").find((x) => x.a.numId === sid);
        a = abs.get(kid(n2, "abstractNumId")?.a.val ?? "") ?? a;
      }
      const lvls = new Map<number, { fmt: string; text: string; start: number; indL?: number; first?: number }>();
      for (const l of kids(a, "lvl")) {
        const pp: PP = {};
        readPP(kid(l, "pPr"), pp);
        lvls.set(+l.a.ilvl, { fmt: kid(l, "numFmt")?.a.val ?? "decimal", text: kid(l, "lvlText")?.a.val ?? "", start: +(kid(l, "start")?.a.val ?? 1), indL: pp.indL, first: pp.first });
      }
      const starts = new Map<number, number>();
      for (const o of kids(n, "lvlOverride")) {
        const s = kid(o, "startOverride")?.a.val;
        if (s !== undefined) starts.set(+o.a.ilvl, +s);
      }
      nums.set(n.a.numId, { lvls, starts });
    }
  }
  // the page
  const body = kid((parseXml(utf8(docXml))), "body");
  const sectNode = kid(body, "sectPr");
  const page = { ...A4 };
  if (sectNode) {
    const sz = kid(sectNode, "pgSz");
    if (sz) {
      page.w = tw(sz.a.w) ?? page.w;
      page.h = tw(sz.a.h) ?? page.h;
      page.landscape = sz.a.orient === "landscape";
    }
    const mg = kid(sectNode, "pgMar");
    if (mg) {
      page.top = Math.abs(tw(mg.a.top) ?? page.top);
      page.bottom = Math.abs(tw(mg.a.bottom) ?? page.bottom);
      page.left = tw(mg.a.left ?? mg.a.start) ?? page.left;
      page.right = tw(mg.a.right ?? mg.a.end) ?? page.right;
    }
  }
  const sectXml = sectNode ? serialize(sectNode) : null;
  // page numbers already in a header
  const hasPageNum = !!sectXml && /headerReference/.test(sectXml);

  const base = { font: defRP.font ?? "Calibri", size: defRP.size ?? 11 };
  const media = (rid: string): string | null => {
    const r = rels.get(rid);
    if (!r || r.external) return null;
    const d = files.get(r.target);
    if (!d) return null;
    const ext = r.target.split(".").pop()!.toLowerCase();
    const mime = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "gif" ? "image/gif" : ext === "bmp" ? "image/bmp" : ext === "svg" ? "image/svg+xml" : ext === "emf" || ext === "wmf" ? "" : "image/png";
    if (!mime) return null;
    return `data:${mime};base64,${b64(d)}`;
  };

  const paraProps = (p: XNode) => {
    const pPr = kid(p, "pPr");
    const sid = kid(pPr, "pStyle")?.a.val ?? defParaStyle;
    const pp: PP = { ...defPP };
    const rp: RP = { ...defRP };
    for (const s of chain(sid)) {
      readPP(s.pPr, pp);
      readRP(s.rPr, rp, theme);
    }
    readPP(pPr, pp);
    return { pp, rp, sid };
  };
  const runHtml = (r: XNode, prp: RP, out: string[]) => {
    const rPr = kid(r, "rPr");
    const rp: RP = { ...prp };
    for (const s of chain(kid(rPr, "rStyle")?.a.val)) readRP(s.rPr, rp, theme);
    readRP(rPr, rp, theme);
    if (rp.hidden) return;
    const css = rpCss(rp, base);
    let inner = "";
    const flush = () => {
      if (!inner) return;
      out.push(css ? `<span style="${css}">${inner}</span>` : inner);
      inner = "";
    };
    for (const x of r.c) {
      if (typeof x === "string") continue;
      switch (x.n) {
        case "t":
          inner += esc(x.c.filter((y) => typeof y === "string").join(""));
          break;
        case "tab":
          flush();
          out.push(`<span class="dx-tab">\t</span>`);
          break;
        case "br":
        case "cr":
          flush();
          if (x.a.type === "page") out.push(`<hr class="dx-pb"/>`);
          else out.push("<br/>");
          break;
        case "noBreakHyphen":
          inner += "‑";
          break;
        case "softHyphen":
          inner += "­";
          break;
        case "sym": {
          const ch = parseInt(x.a.char ?? "", 16);
          if (isFinite(ch)) inner += esc(String.fromCharCode(ch >= 0xf000 ? ch - 0xf000 : ch));
          break;
        }
        case "drawing":
        case "pict":
        case "object": {
          flush();
          const blip = findFirst(x, "blip") ?? findFirst(x, "imagedata");
          const rid = blip?.a.embed ?? blip?.a.id;
          const src = rid ? media(rid) : null;
          if (src) {
            const ext = findFirst(x, "extent");
            const w = ext ? Math.round(+ext.a.cx / 9525) : 0, hh = ext ? Math.round(+ext.a.cy / 9525) : 0;
            out.push(`<img src="${src}" data-rid="${rid}"${w ? ` width="${w}" height="${hh}"` : ""}/>`);
          }
          break;
        }
        case "AlternateContent": {
          const ch = kid(x, "Choice") ?? kid(x, "Fallback");
          if (ch) runHtml({ n: "r", a: {}, c: [rPr ?? { n: "rPr", a: {}, c: [] }, ...ch.c] }, prp, out);
          break;
        }
      }
    }
    flush();
  };
  const inlineHtml = (n: XNode, rp: RP, out: string[]) => {
    for (const x of n.c) {
      if (typeof x === "string") continue;
      switch (x.n) {
        case "r":
          runHtml(x, rp, out);
          break;
        case "hyperlink": {
          const rel = x.a.id ? rels.get(x.a.id) : undefined;
          const href = rel?.external ? rel.target : x.a.anchor ? "#" + x.a.anchor : "";
          const inner: string[] = [];
          inlineHtml(x, rp, inner);
          out.push(href ? `<a href="${esc(href)}">${inner.join("")}</a>` : inner.join(""));
          break;
        }
        case "ins":
        case "smartTag":
        case "fldSimple":
        case "customXml":
        case "dir":
        case "bdo":
          inlineHtml(x, rp, out);
          break;
        case "sdt":
          inlineHtml(kid(x, "sdtContent") ?? x, rp, out);
          break;
        case "oMath":
        case "oMathPara":
          out.push(esc(mathText(x)));
          break;
      }
    }
  };

  const html: string[] = [];
  // open lists: one level per entry
  let lists: { numId: string; tag: string }[] = [];
  const closeLists = (to = 0) => {
    while (lists.length > to) html.push(`</${lists.pop()!.tag}>`);
  };
  const para = (p: XNode, out: string[], inCell: boolean) => {
    const { pp, rp, sid } = paraProps(p);
    const runs: string[] = [];
    inlineHtml(p, rp, runs);
    // the paragraph mark's own font sets the empty line's height
    const markCss = rpCss(rp, base);
    const content = runs.join("") || (markCss ? `<span style="${markCss}"><br/></span>` : "<br/>");
    const attrs = `${sid ? ` data-style="${esc(sid)}"` : ""}${pp.tabs?.length ? ` data-tabs="${esc(JSON.stringify(pp.tabs.map((t) => ({ pos: r2(t.pos), val: t.val }))))}"` : ""}`;
    const pb = pp.pbb ? `<hr class="dx-pb"/>` : "";
    const lvl = pp.numId && pp.numId !== "0" && !inCell ? nums.get(pp.numId)?.lvls.get(pp.ilvl ?? 0) : undefined;
    if (lvl && pp.numId) {
      const depth = (pp.ilvl ?? 0) + 1;
      const tag = lvl.fmt === "bullet" || lvl.fmt === "none" ? "ul" : "ol";
      // a different list at the same depth closes the open one
      while (lists.length >= depth && (lists.length > depth || lists[depth - 1].numId !== pp.numId || lists[depth - 1].tag !== tag)) html.push(`</${lists.pop()!.tag}>`);
      while (lists.length < depth) {
        const lv = lists.length;
        const l = nums.get(pp.numId)!.lvls.get(lv) ?? lvl;
        const prev = lv ? nums.get(pp.numId)!.lvls.get(lv - 1)?.indL ?? 0 : 0;
        const pad = Math.max(0, (l.indL ?? 36 * (lv + 1)) - prev);
        const t = l.fmt === "bullet" || l.fmt === "none" ? "ul" : "ol";
        const lst = t === "ul" ? (l.fmt === "none" ? "none" : l.text === "o" ? "circle" : l.text === "" || l.text === "▪" ? "square" : l.text === "–" || l.text === "-" ? "'– '" : "disc") : LIST_STYLE[l.fmt] ?? "decimal";
        const start = nums.get(pp.numId)!.starts.get(lv) ?? l.start;
        const suffix = t === "ol" && /\)$/.test(l.text) ? " dx-paren" : "";
        html.push(`<${t} data-num-id="${esc(pp.numId)}" class="dx-list${suffix}" style="padding-left:${r2(pad)}pt;list-style-type:${lst}"${t === "ol" && start !== 1 ? ` start="${start}"` : ""}>`);
        lists.push({ numId: pp.numId, tag: t });
      }
      html.push(`${pb}<li${attrs} style="${ppCss(pp, true)}">${content}</li>`);
      return;
    }
    if (!inCell) closeLists();
    out.push(`${pb}<p${attrs} style="${ppCss(pp)}">${content}</p>`);
  };
  const table = (t: XNode, out: string[]) => {
    const tblPr = kid(t, "tblPr");
    const tsid = kid(tblPr, "tblStyle")?.a.val;
    let tb: Record<string, string> = {};
    for (const s of chain(tsid)) tb = { ...tb, ...borders(kid(s.tblPr, "tblBorders")) };
    tb = { ...tb, ...borders(kid(tblPr, "tblBorders")) };
    const grid = kids(kid(t, "tblGrid"), "gridCol").map((g) => +(g.a.w ?? 0) / 20);
    const rows = kids(t, "tr");
    // grid positions of every cell, for vertical merges
    type C = { tc: XNode; col: number; span: number; vm?: string };
    const cellsOf = rows.map((tr) => {
      let col = 0;
      const out: C[] = [];
      const gb = +(path(tr, "trPr", "gridBefore")?.a.val ?? 0);
      col += gb;
      for (const tc of kids(tr, "tc")) {
        const tcPr = kid(tc, "tcPr");
        const span = +(kid(tcPr, "gridSpan")?.a.val ?? 1);
        const vmN = kid(tcPr, "vMerge");
        out.push({ tc, col, span, vm: vmN ? vmN.a.val ?? "continue" : undefined });
        col += span;
      }
      return out;
    });
    const jc = kid(tblPr, "jc")?.a.val;
    const ind = tw(kid(tblPr, "tblInd")?.a.w);
    const total = grid.reduce((a, b) => a + b, 0);
    out.push(`<table class="dx-table" style="width:${r2(total)}pt${jc === "center" ? ";margin-left:auto;margin-right:auto" : jc === "right" || jc === "end" ? ";margin-left:auto" : ind ? `;margin-left:${r2(ind)}pt` : ""}"><colgroup>${grid.map((w) => `<col style="width:${r2(w)}pt"/>`).join("")}</colgroup>`);
    const last = rows.length - 1;
    rows.forEach((tr, ri) => {
      const hh = path(tr, "trPr", "trHeight");
      out.push(`<tr${hh ? ` style="height:${r2(+hh.a.val / 20)}pt"` : ""}>`);
      for (const c of cellsOf[ri]) {
        if (c.vm === "continue") continue;
        let rs = 1;
        if (c.vm === "restart") for (let k = ri + 1; k < rows.length && cellsOf[k].some((x) => x.col === c.col && x.vm === "continue"); k++) rs++;
        const tcPr = kid(c.tc, "tcPr");
        const own = borders(kid(tcPr, "tcBorders"));
        const lastCol = c.col + c.span >= grid.length;
        const edge = (side: string, outer: boolean, inner: string) => own[side] ?? (outer ? tb[side] ?? tb[side === "left" ? "start" : side === "right" ? "end" : side] : tb[inner]) ?? "";
        const css = [
          `border-top:${edge("top", ri === 0, "insideH") || "none"}`,
          `border-bottom:${edge("bottom", ri + rs - 1 === last, "insideH") || "none"}`,
          `border-left:${edge("left", c.col === 0, "insideV") || "none"}`,
          `border-right:${edge("right", lastCol, "insideV") || "none"}`,
        ];
        const fill = kid(tcPr, "shd")?.a.fill;
        if (fill && fill !== "auto") css.push(`background:#${fill}`);
        const va = kid(tcPr, "vAlign")?.a.val;
        if (va === "center" || va === "bottom") css.push(`vertical-align:${va === "center" ? "middle" : "bottom"}`);
        const inner: string[] = [];
        for (const x of c.tc.c) {
          if (typeof x === "string") continue;
          if (x.n === "p") para(x, inner, true);
          else if (x.n === "tbl") table(x, inner);
          else if (x.n === "sdt") for (const y of kids(kid(x, "sdtContent"), "p")) para(y, inner, true);
        }
        out.push(`<td${c.span > 1 ? ` colspan="${c.span}"` : ""}${rs > 1 ? ` rowspan="${rs}"` : ""} style="${css.join(";")}">${inner.join("")}</td>`);
      }
      out.push("</tr>");
    });
    out.push("</table>");
  };
  const block = (nodes: (XNode | string)[]) => {
    for (const x of nodes) {
      if (typeof x === "string") continue;
      if (x.n === "p") para(x, html, false);
      else if (x.n === "tbl") {
        closeLists();
        table(x, html);
      } else if (x.n === "sdt") block(kid(x, "sdtContent")?.c ?? []);
      else if (x.n === "customXml" || x.n === "ins") block(x.c);
    }
  };
  block(body?.c ?? []);
  closeLists();
  return { html: html.join(""), page, font: base.font, size: base.size, pkg: files, sect: sectXml, pageNumbers: hasPageNum };
}
const LIST_STYLE: Record<string, string> = { decimal: "decimal", lowerLetter: "lower-alpha", upperLetter: "upper-alpha", lowerRoman: "lower-roman", upperRoman: "upper-roman", russianLower: "lower-cyrillic", russianUpper: "upper-cyrillic", decimalZero: "decimal-leading-zero" };
function borders(n: XNode | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!n) return out;
  for (const b of kids(n)) {
    const v = b.a.val;
    let css = "none";
    if (v && v !== "nil" && v !== "none") {
      const w = Math.max(0.5, +(b.a.sz ?? 4) / 8);
      const st = v === "double" ? "double" : /dash/.test(v) ? "dashed" : /dot/.test(v) ? "dotted" : "solid";
      const col = !b.a.color || b.a.color === "auto" ? "#000000" : "#" + b.a.color;
      css = `${r2(st === "double" ? Math.max(w, 2) : w)}pt ${st} ${col}`;
    }
    out[b.n] = css;
  }
  return out;
}
function mathText(n: XNode): string {
  let s = "";
  for (const x of n.c) {
    if (typeof x === "string") continue;
    if (x.n === "t") s += x.c.filter((y) => typeof y === "string").join("");
    else s += mathText(x);
  }
  return s;
}
function findFirst(n: XNode, name: string): XNode | undefined {
  for (const x of n.c) {
    if (typeof x === "string") continue;
    if (x.n === name) return x;
    const f = findFirst(x, name);
    if (f) return f;
  }
  return undefined;
}
function normPath(p: string): string {
  const out: string[] = [];
  for (const s of p.split("/")) {
    if (s === "..") out.pop();
    else if (s && s !== ".") out.push(s);
  }
  return out.join("/");
}
/** an element written back as XML, with the prefixes it was read with */
function serialize(n: XNode): string {
  // XNode keeps local names only, so the prefix comes from the attributes' full names: WordprocessingML's own
  // elements are all w:, the ones that matter here (sectPr and its children)
  const attrs = Object.entries(n.a).filter(([k]) => k.includes(":") || k === "xmlns").map(([k, v]) => ` ${k}="${xmlEsc(v)}"`).join("");
  const name = `w:${n.n}`;
  if (!n.c.length) return `<${name}${attrs}/>`;
  return `<${name}${attrs}>${n.c.map((x) => (typeof x === "string" ? xmlEsc(x) : serialize(x))).join("")}</${name}>`;
}
export function b64(d: Uint8Array): string {
  let s = "";
  for (let i = 0; i < d.length; i += 0x8000) s += String.fromCharCode(...d.subarray(i, i + 0x8000));
  return btoa(s);
}
function unb64(s: string): Uint8Array {
  const b = atob(s);
  const out = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
  return out;
}

// ------------------------------------------------------------------ writing
/** a small HTML tree: what the app reads from the editor, and tests from the HTML text */
export type HNode = string | { t: string; a: Record<string, string>; c: HNode[] };

export function hnodeFromXml(n: XNode | string): HNode {
  if (typeof n === "string") return n;
  const a: Record<string, string> = {};
  for (const [k, v] of Object.entries(n.a)) if (!k.includes(":")) a[k] = v;
  return { t: n.n.toLowerCase(), a, c: n.c.map(hnodeFromXml) };
}
export function styleMap(s: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!s) return out;
  for (const part of s.split(";")) {
    const i = part.indexOf(":");
    if (i < 0) continue;
    out[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim();
  }
  return out;
}
/** a CSS length in points; em against the given size */
export function toPt(v: string | undefined, em = 12): number | undefined {
  if (!v) return undefined;
  const m = /^(-?[\d.]+)\s*(pt|px|mm|cm|in|em|rem|%)?$/.exec(v.trim());
  if (!m) {
    const kw: Record<string, number> = { "xx-small": 7, "x-small": 7.5, small: 10, medium: 12, large: 13.5, "x-large": 18, "xx-large": 24, "xxx-large": 36 };
    return kw[v.trim()];
  }
  const n = +m[1];
  switch (m[2]) {
    case "px":
      return n * 0.75;
    case "mm":
      return mm(n);
    case "cm":
      return mm(n * 10);
    case "in":
      return n * 72;
    case "em":
    case "rem":
      return n * em;
    case "%":
      return (n / 100) * em;
    default:
      return n;
  }
}
function cssColor(v: string | undefined): string | undefined {
  if (!v) return undefined;
  v = v.trim().toLowerCase();
  if (v === "transparent" || v === "inherit" || v === "initial" || v === "rgba(0, 0, 0, 0)") return undefined;
  let m = /^#([0-9a-f]{3})$/.exec(v);
  if (m) return m[1].split("").map((c) => c + c).join("").toUpperCase();
  m = /^#([0-9a-f]{6})$/.exec(v);
  if (m) return m[1].toUpperCase();
  m = /^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)$/.exec(v);
  if (m) {
    if (m[4] !== undefined && +m[4] === 0) return undefined;
    return [m[1], m[2], m[3]].map((x) => (+x).toString(16).padStart(2, "0")).join("").toUpperCase();
  }
  const named: Record<string, string> = { black: "000000", white: "FFFFFF", red: "FF0000", blue: "0000FF", green: "008000", yellow: "FFFF00", gray: "808080", grey: "808080" };
  return named[v];
}
const HL_BACK: Record<string, string> = Object.fromEntries(Object.entries(HL).map(([k, v]) => [v.slice(1).toUpperCase(), k]));

interface RF {
  font?: string;
  size?: number;
  b?: boolean;
  i?: boolean;
  u?: boolean;
  s?: boolean;
  caps?: boolean;
  color?: string;
  bg?: string;
  va?: "super" | "sub";
}
function applyInline(t: string, a: Record<string, string>, rf: RF): RF {
  const r = { ...rf };
  if (t === "b" || t === "strong") r.b = true;
  if (t === "i" || t === "em") r.i = true;
  if (t === "u" || t === "ins") r.u = true;
  if (t === "s" || t === "strike" || t === "del") r.s = true;
  if (t === "sup") r.va = "super";
  if (t === "sub") r.va = "sub";
  if (t === "font") {
    if (a.face) r.font = a.face.split(",")[0].replace(/['"]/g, "").trim();
    if (a.color) r.color = cssColor(a.color) ?? r.color;
    if (a.size) r.size = [0, 7.5, 10, 12, 13.5, 18, 24, 36][+a.size] ?? r.size;
  }
  const st = styleMap(a.style);
  if (st["font-family"]) r.font = st["font-family"].split(",")[0].replace(/['"]/g, "").trim();
  if (st["font-size"] && r.va === undefined) {
    const v = toPt(st["font-size"], r.size ?? 12);
    if (v) r.size = Math.round(v * 2) / 2;
  }
  const fw = st["font-weight"];
  if (fw) r.b = fw === "bold" || fw === "bolder" || +fw >= 600;
  const fs = st["font-style"];
  if (fs) r.i = fs === "italic" || fs === "oblique";
  const td = st["text-decoration-line"] ?? st["text-decoration"];
  if (td) {
    if (td.includes("none")) r.u = r.s = false;
    if (td.includes("underline")) r.u = true;
    if (td.includes("line-through")) r.s = true;
  }
  if (st["text-transform"]) r.caps = st["text-transform"] === "uppercase";
  if (st.color) r.color = cssColor(st.color) ?? r.color;
  const bg = st["background-color"] ?? st.background;
  if (bg) r.bg = cssColor(bg) ?? r.bg;
  const va = st["vertical-align"];
  if (va === "super" || va === "sub") r.va = va;
  return r;
}

export interface WriteOptions {
  page: PageSetup;
  font: string;
  size: number;
  pageNumbers: boolean;
  pkg: Map<string, Uint8Array> | null;
  sect: string | null;
}

export async function writeDocx(tree: HNode[], o: WriteOptions): Promise<Uint8Array> {
  const files = new Map<string, Uint8Array | string>(o.pkg ? [...o.pkg] : []);
  const fresh = !o.pkg;
  if (fresh) for (const [k, v] of Object.entries(basePackage(o))) files.set(k, v);
  // the document's relationships, to add pictures, links and a header to
  const relPath = "word/_rels/document.xml.rels";
  let relXml = typeof files.get(relPath) === "string" ? (files.get(relPath) as string) : utf8(files.get(relPath) as Uint8Array);
  if (!relXml) relXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`;
  const usedIds = new Set([...relXml.matchAll(/Id="([^"]+)"/g)].map((m) => m[1]));
  let nextRel = 1;
  const newRel = (type: string, target: string, external = false) => {
    while (usedIds.has(`rId${nextRel}`) || usedIds.has(`rIdN${nextRel}`)) nextRel++;
    const id = `rIdN${nextRel}`;
    usedIds.add(id);
    relXml = relXml.replace("</Relationships>", `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${xmlEsc(target)}"${external ? ' TargetMode="External"' : ""}/></Relationships>`);
    return id;
  };
  let ctXml = typeof files.get("[Content_Types].xml") === "string" ? (files.get("[Content_Types].xml") as string) : utf8(files.get("[Content_Types].xml") as Uint8Array);
  const ensureDefault = (ext: string, type: string) => {
    if (!new RegExp(`Extension="${ext}"`, "i").test(ctXml)) ctXml = ctXml.replace("</Types>", `<Default Extension="${ext}" ContentType="${type}"/></Types>`);
  };
  const ensureOverride = (part: string, type: string) => {
    if (!ctXml.includes(`PartName="/${part}"`)) ctXml = ctXml.replace("</Types>", `<Override PartName="/${part}" ContentType="${type}"/></Types>`);
  };
  // styles that exist, so that a paragraph's style is only named when Word knows it
  const stXml = files.get("word/styles.xml");
  const styleIds = new Set([...(typeof stXml === "string" ? stXml : utf8(stXml as Uint8Array)).matchAll(/w:styleId="([^"]+)"/g)].map((m) => m[1]));
  // numbering: the lists made here get definitions of their own
  let numXml = files.get("word/numbering.xml");
  let numText = numXml ? (typeof numXml === "string" ? numXml : utf8(numXml)) : "";
  const existingNums = new Set([...numText.matchAll(/<w:num\s[^>]*w:numId="(\d+)"/g)].map((m) => m[1]));
  let maxNum = Math.max(0, ...[...existingNums].map(Number));
  let maxAbs = Math.max(-1, ...[...numText.matchAll(/w:abstractNumId="(\d+)"/g)].map((m) => +m[1]));
  const newAbs: string[] = [], newNums: string[] = [];
  const absFor = new Map<string, number>();
  const listNum = (kind: string, start: number): string => {
    let a = absFor.get(kind);
    if (a === undefined) {
      a = ++maxAbs;
      absFor.set(kind, a);
      newAbs.push(abstractNum(a, kind));
    }
    const id = String(++maxNum);
    newNums.push(`<w:num w:numId="${id}"><w:abstractNumId w:val="${a}"/>${start !== 1 ? `<w:lvlOverride w:ilvl="0"><w:startOverride w:val="${start}"/></w:lvlOverride>` : ""}</w:num>`);
    return id;
  };
  let mediaN = 1;
  while ([...files.keys()].some((k) => k.startsWith(`word/media/nimg${mediaN}.`))) mediaN++;
  let docPr = 1000;
  const imageXml = (a: Record<string, string>): string => {
    const st = styleMap(a.style);
    const w = Math.round(toPt(st.width) ? toPt(st.width)! / 0.75 : +(a.width ?? 0)) || 200;
    const hh = Math.round(toPt(st.height) ? toPt(st.height)! / 0.75 : +(a.height ?? 0)) || Math.round(w * 0.75);
    let rid = a["data-rid"];
    if (!rid || fresh || !usedIds.has(rid)) {
      const m = /^data:image\/(png|jpeg|jpg|gif|bmp|svg\+xml|webp);base64,(.*)$/.exec(a.src ?? "");
      if (!m) return "";
      const ext = m[1] === "jpeg" ? "jpg" : m[1] === "svg+xml" ? "svg" : m[1];
      const name = `nimg${mediaN++}.${ext}`;
      files.set(`word/media/${name}`, unb64(m[2]));
      ensureDefault(ext, ext === "jpg" ? "image/jpeg" : ext === "svg" ? "image/svg+xml" : `image/${ext}`);
      rid = newRel("image", `media/${name}`);
    }
    const cx = w * 9525, cy = hh * 9525, id = docPr++;
    return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${id}" name="Picture ${id}"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${id}" name="Picture ${id}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
  };

  const base: RF = { font: o.font, size: o.size };
  const rPrXml = (r: RF): string => {
    const x: string[] = [];
    if (r.font && r.font !== o.font) x.push(`<w:rFonts w:ascii="${xmlEsc(r.font)}" w:hAnsi="${xmlEsc(r.font)}" w:cs="${xmlEsc(r.font)}"/>`);
    if (r.b) x.push("<w:b/><w:bCs/>");
    if (r.i) x.push("<w:i/><w:iCs/>");
    if (r.caps) x.push("<w:caps/>");
    if (r.s) x.push("<w:strike/>");
    if (r.color && r.color !== "000000") x.push(`<w:color w:val="${r.color}"/>`);
    if (r.size && r.size !== o.size) x.push(`<w:sz w:val="${Math.round(r.size * 2)}"/><w:szCs w:val="${Math.round(r.size * 2)}"/>`);
    if (r.bg) x.push(HL_BACK[r.bg] ? `<w:highlight w:val="${HL_BACK[r.bg]}"/>` : "");
    if (r.u) x.push(`<w:u w:val="single"/>`);
    if (r.bg && !HL_BACK[r.bg]) x.push(`<w:shd w:val="clear" w:color="auto" w:fill="${r.bg}"/>`);
    if (r.va) x.push(`<w:vertAlign w:val="${r.va === "super" ? "superscript" : "subscript"}"/>`);
    return x.length ? `<w:rPr>${x.join("")}</w:rPr>` : "";
  };
  const textRun = (t: string, r: RF) => {
    if (!t) return "";
    // a paragraph's text: spaces kept, non-breaking spaces as they are
    return `<w:r>${rPrXml(r)}<w:t xml:space="preserve">${xmlEsc(t)}</w:t></w:r>`;
  };
  /** inline content of a paragraph as runs */
  const inline = (nodes: HNode[], rf: RF, out: string[], ctx: { pageBreakAfter: boolean }) => {
    for (const n of nodes) {
      if (typeof n === "string") {
        out.push(textRun(n.replace(/[\r\n]+/g, " ").replace(/​/g, ""), rf));
        continue;
      }
      if (n.t === "br") {
        out.push(`<w:r>${rPrXml(rf)}<w:br/></w:r>`);
        continue;
      }
      if (n.t === "img") {
        out.push(imageXml(n.a));
        continue;
      }
      if (n.t === "hr") {
        ctx.pageBreakAfter = true;
        continue;
      }
      if (n.a.class?.split(" ").includes("dx-tab")) {
        out.push(`<w:r>${rPrXml(rf)}<w:tab/></w:r>`);
        continue;
      }
      if (n.t === "a" && n.a.href && !n.a.href.startsWith("javascript:")) {
        const inner: string[] = [];
        inline(n.c, applyInline(n.t, n.a, rf), inner, ctx);
        if (n.a.href.startsWith("#")) out.push(`<w:hyperlink w:anchor="${xmlEsc(n.a.href.slice(1))}">${inner.join("")}</w:hyperlink>`);
        else out.push(`<w:hyperlink r:id="${newRel("hyperlink", n.a.href, true)}">${inner.join("")}</w:hyperlink>`);
        continue;
      }
      if (n.t === "script" || n.t === "style") continue;
      inline(n.c, applyInline(n.t, n.a, rf), out, ctx);
    }
  };
  const pPrXml = (a: Record<string, string>, extra: { numId?: string; ilvl?: number; pbb?: boolean; inherit?: Record<string, string> }) => {
    const st = { ...(extra.inherit ?? {}), ...styleMap(a.style) };
    const x: string[] = [];
    const sid = a["data-style"];
    if (sid && styleIds.has(sid)) x.push(`<w:pStyle w:val="${xmlEsc(sid)}"/>`);
    if (extra.pbb) x.push("<w:pageBreakBefore/>");
    if (extra.numId) x.push(`<w:numPr><w:ilvl w:val="${extra.ilvl ?? 0}"/><w:numId w:val="${extra.numId}"/></w:numPr>`);
    if (a["data-tabs"]) {
      try {
        const tabs = JSON.parse(a["data-tabs"]) as { pos: number; val: string }[];
        if (tabs.length) x.push(`<w:tabs>${tabs.map((t) => `<w:tab w:val="${t.val === "right" || t.val === "center" || t.val === "decimal" ? t.val : "left"}" w:pos="${Math.round(t.pos * 20)}"/>`).join("")}</w:tabs>`);
      } catch {}
    }
    const before = toPt(st["padding-top"] ?? st["margin-top"]), after = toPt(st["padding-bottom"] ?? st["margin-bottom"]);
    const lh = st["line-height"];
    let line = "";
    if (lh && lh !== "normal") {
      if (/^[\d.]+$/.test(lh)) line = ` w:line="${Math.round((+lh / LINE) * 240)}" w:lineRule="auto"`;
      else if (lh.endsWith("%")) line = ` w:line="${Math.round((parseFloat(lh) / 100 / LINE) * 240)}" w:lineRule="auto"`;
      else {
        const v = toPt(lh);
        if (v) line = ` w:line="${Math.round(v * 20)}" w:lineRule="exact"`;
      }
    } else line = ` w:line="240" w:lineRule="auto"`;
    x.push(`<w:spacing w:before="${Math.round((before ?? 0) * 20)}" w:after="${Math.round((after ?? 0) * 20)}"${line}/>`);
    if (!extra.numId) {
      const l = toPt(st["margin-left"]) ?? 0, r = toPt(st["margin-right"]) ?? 0, f = toPt(st["text-indent"]) ?? 0;
      if (l || r || f) x.push(`<w:ind w:left="${Math.round(l * 20)}" w:right="${Math.round(r * 20)}"${f >= 0 ? ` w:firstLine="${Math.round(f * 20)}"` : ` w:hanging="${Math.round(-f * 20)}"`}/>`);
      else x.push(`<w:ind w:left="0" w:right="0" w:firstLine="0"/>`);
    }
    const al = st["text-align"];
    x.push(`<w:jc w:val="${al === "center" ? "center" : al === "right" || al === "end" ? "right" : al === "justify" ? "both" : "left"}"/>`);
    return `<w:pPr>${x.join("")}</w:pPr>`;
  };
  const isBlock = (n: HNode) => typeof n !== "string" && /^(p|div|h[1-6]|ol|ul|li|table|blockquote|pre|hr|section|article|header|footer)$/.test(n.t) && !(n.t === "hr" && !n.a.class?.includes("dx-pb"));
  const body: string[] = [];
  let pendingBreak = false;
  /** a paragraph from a block element (or from loose inline content) */
  const paragraph = (a: Record<string, string>, content: HNode[], out: string[], extra: { numId?: string; ilvl?: number; inherit?: Record<string, string>; rf?: RF } = {}) => {
    const ctx = { pageBreakAfter: false };
    const runs: string[] = [];
    content = dropTrailingBr(content);
    inline(content, extra.rf ?? applyInline("p", a, base), runs, ctx);
    out.push(`<w:p>${pPrXml(a, { ...extra, pbb: pendingBreak })}${runs.join("")}</w:p>`);
    pendingBreak = ctx.pageBreakAfter;
  };
  const blocks = (nodes: HNode[], out: string[], inherit: Record<string, string> = {}, rf: RF = base) => {
    let loose: HNode[] = [];
    const flushLoose = () => {
      if (loose.some((n) => typeof n !== "string" || n.trim())) paragraph({}, loose, out, { inherit, rf });
      loose = [];
    };
    for (const n of nodes) {
      if (!isBlock(n)) {
        loose.push(n);
        continue;
      }
      flushLoose();
      const e = n as Exclude<HNode, string>;
      if (e.t === "hr") {
        pendingBreak = true;
        continue;
      }
      if (e.t === "table") {
        out.push(tableXml(e));
        continue;
      }
      if (e.t === "ol" || e.t === "ul") {
        list(e, 0, out, null);
        continue;
      }
      if (/^h[1-6]$/.test(e.t)) {
        const lv = +e.t[1];
        const a = { ...e.a, "data-style": e.a["data-style"] ?? `Heading${lv}` };
        paragraph(a, e.c, out, { rf: applyInline(e.t, e.a, { ...base, b: true, size: [0, 16, 14, 13, 12, 12, 12][lv] }) });
        continue;
      }
      if (e.c.some(isBlock)) {
        blocks(e.c, out, { ...inherit, ...styleMap(e.a.style) }, applyInline(e.t, e.a, rf));
        continue;
      }
      paragraph(e.a, e.c, out, { inherit, rf: applyInline(e.t, e.a, rf) });
    }
    flushLoose();
  };
  const list = (e: Exclude<HNode, string>, depth: number, out: string[], numId: string | null) => {
    const kind = e.t === "ul" ? `bullet:${styleMap(e.a.style)["list-style-type"] ?? "disc"}` : `${styleMap(e.a.style)["list-style-type"] ?? "decimal"}${e.a.class?.includes("dx-paren") ? ")" : "."}`;
    let id = numId;
    if (!id) {
      const own = e.a["data-num-id"];
      id = own && existingNums.has(own) && !fresh ? own : listNum(kind, +(e.a.start ?? 1));
    }
    for (const li of e.c) {
      if (typeof li === "string" || li.t !== "li") {
        if (typeof li !== "string" && (li.t === "ol" || li.t === "ul")) list(li, depth + 1, out, id);
        continue;
      }
      const own: HNode[] = [];
      const after: Exclude<HNode, string>[] = [];
      for (const c of li.c) {
        if (typeof c !== "string" && (c.t === "ol" || c.t === "ul")) after.push(c);
        else if (typeof c !== "string" && (c.t === "p" || c.t === "div")) own.push(...c.c, { t: "br", a: {}, c: [] });
        else own.push(c);
      }
      while (own.length && typeof own[own.length - 1] !== "string" && (own[own.length - 1] as { t: string }).t === "br") own.pop();
      paragraph(li.a, own, out, { numId: id, ilvl: Math.min(depth, 8) });
      for (const s of after) list(s, depth + 1, out, s.a["data-num-id"] === e.a["data-num-id"] ? id : null);
    }
  };
  const tableXml = (t: Exclude<HNode, string>): string => {
    const all = (n: Exclude<HNode, string>, tag: string): Exclude<HNode, string>[] => n.c.flatMap((x) => (typeof x === "string" ? [] : x.t === tag ? [x] : x.t === "tbody" || x.t === "thead" || x.t === "tfoot" ? all(x, tag) : []));
    const rows = all(t, "tr");
    const cols = (t.c.find((x) => typeof x !== "string" && x.t === "colgroup") as Exclude<HNode, string> | undefined)?.c.filter((x) => typeof x !== "string" && x.t === "col") as Exclude<HNode, string>[] | undefined;
    // the grid: columns from the colgroup, or as many as the widest row
    let n = cols?.length ?? 0;
    for (const r of rows) n = Math.max(n, all(r, "td").concat(all(r, "th")).reduce((s, c) => s + +(c.a.colspan ?? 1), 0));
    const textW = o.page.w - o.page.left - o.page.right;
    const widths = Array.from({ length: n }, (_, i) => {
      const c = cols?.[i];
      const w = c ? toPt(styleMap(c.a.style).width) ?? (c.a.width ? +c.a.width * 0.75 : undefined) : undefined;
      return w ?? textW / Math.max(1, n);
    });
    const st = styleMap(t.a.style);
    const jc = st["margin-left"] === "auto" ? (st["margin-right"] === "auto" ? "center" : "right") : undefined;
    const ind = jc ? 0 : toPt(st["margin-left"]) ?? 0;
    const out: string[] = [`<w:tbl><w:tblPr><w:tblW w:w="${Math.round(widths.reduce((a, b) => a + b, 0) * 20)}" w:type="dxa"/>${jc ? `<w:jc w:val="${jc}"/>` : ""}${ind ? `<w:tblInd w:w="${Math.round(ind * 20)}" w:type="dxa"/>` : ""}<w:tblLayout w:type="fixed"/><w:tblCellMar><w:left w:w="108" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar><w:tblLook w:val="0000"/></w:tblPr><w:tblGrid>${widths.map((w) => `<w:gridCol w:w="${Math.round(w * 20)}"/>`).join("")}</w:tblGrid>`];
    // rowspans become a cell that starts the merge and cells that continue it in the rows below
    const pending: { col: number; span: number; left: number; css: Record<string, string> }[] = [];
    for (const r of rows) {
      const rs = styleMap(r.a.style);
      const hh = toPt(rs.height);
      out.push(`<w:tr>${hh ? `<w:trPr><w:trHeight w:val="${Math.round(hh * 20)}" w:hRule="atLeast"/></w:trPr>` : ""}`);
      const cells = r.c.filter((x) => typeof x !== "string" && (x.t === "td" || x.t === "th")) as Exclude<HNode, string>[];
      let col = 0, ci = 0;
      while (col < n) {
        const p = pending.find((x) => x.col === col && x.left > 0);
        if (p) {
          out.push(`<w:tc><w:tcPr><w:tcW w:w="${Math.round(widths.slice(col, col + p.span).reduce((a, b) => a + b, 0) * 20)}" w:type="dxa"/>${p.span > 1 ? `<w:gridSpan w:val="${p.span}"/>` : ""}<w:vMerge/>${tcBorders(p.css)}</w:tcPr><w:p/></w:tc>`);
          p.left--;
          col += p.span;
          continue;
        }
        const c = cells[ci++];
        if (!c) {
          out.push(`<w:tc><w:tcPr><w:tcW w:w="${Math.round(widths[col] * 20)}" w:type="dxa"/></w:tcPr><w:p/></w:tc>`);
          col++;
          continue;
        }
        const span = Math.max(1, Math.min(+(c.a.colspan ?? 1), n - col));
        const rsn = Math.max(1, +(c.a.rowspan ?? 1));
        const css = styleMap(c.a.style);
        if (rsn > 1) pending.push({ col, span, left: rsn - 1, css });
        const fill = cssColor(css.background ?? css["background-color"]);
        const va = css["vertical-align"];
        const inner: string[] = [];
        const saved = pendingBreak;
        pendingBreak = false;
        blocks(c.c, inner, {}, c.t === "th" ? { ...base, b: true } : base);
        pendingBreak = saved;
        out.push(`<w:tc><w:tcPr><w:tcW w:w="${Math.round(widths.slice(col, col + span).reduce((a, b) => a + b, 0) * 20)}" w:type="dxa"/>${span > 1 ? `<w:gridSpan w:val="${span}"/>` : ""}${rsn > 1 ? `<w:vMerge w:val="restart"/>` : ""}${tcBorders(css)}${fill ? `<w:shd w:val="clear" w:color="auto" w:fill="${fill}"/>` : ""}${va === "middle" ? `<w:vAlign w:val="center"/>` : va === "bottom" ? `<w:vAlign w:val="bottom"/>` : ""}</w:tcPr>${inner.join("") || "<w:p/>"}</w:tc>`);
        col += span;
      }
      for (let i = pending.length - 1; i >= 0; i--) if (pending[i].left <= 0) pending.splice(i, 1);
      out.push("</w:tr>");
    }
    out.push("</w:tbl>");
    return out.join("");
  };
  blocks(tree, body);
  // Word wants a paragraph after a table that ends the document
  if (!body.length || body[body.length - 1].endsWith("</w:tbl>")) body.push("<w:p/>");
  if (pendingBreak) body.push(`<w:p><w:r><w:br w:type="page"/></w:r></w:p>`);

  // the page: the old section's properties with the new size and margins
  const pg = o.page;
  const pgSz = `<w:pgSz w:w="${Math.round(pg.w * 20)}" w:h="${Math.round(pg.h * 20)}"${pg.landscape ? ' w:orient="landscape"' : ""}/>`;
  const pgMar = `<w:pgMar w:top="${Math.round(pg.top * 20)}" w:right="${Math.round(pg.right * 20)}" w:bottom="${Math.round(pg.bottom * 20)}" w:left="${Math.round(pg.left * 20)}" w:header="709" w:footer="709" w:gutter="0"/>`;
  let sect = o.sect && !fresh ? o.sect : `<w:sectPr>${pgSz}${pgMar}<w:cols w:space="708"/><w:docGrid w:linePitch="360"/></w:sectPr>`;
  sect = sect.replace(/<w:pgSz\b[^>]*\/>/, pgSz).replace(/<w:pgMar\b[^>]*\/>/, pgMar);
  if (!/<w:pgSz\b/.test(sect)) sect = sect.replace(/^<w:sectPr([^>]*)>/, `<w:sectPr$1>${pgSz}${pgMar}`);
  if (o.pageNumbers && !/headerReference[^>]*w:type="default"/.test(sect)) {
    const hdr = "word/headerPN.xml";
    files.set(hdr, headerXml());
    ensureOverride(hdr, "application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml");
    const id = newRel("header", "headerPN.xml");
    sect = sect.replace(/^<w:sectPr([^>]*)>/, `<w:sectPr$1><w:headerReference w:type="default" r:id="${id}"/>`);
    if (!/<w:titlePg\b/.test(sect)) {
      const m = /<w:(textDirection|bidi|rtlGutter|docGrid|printerSettings)\b/.exec(sect);
      sect = m ? sect.slice(0, m.index) + "<w:titlePg/>" + sect.slice(m.index) : sect.replace("</w:sectPr>", "<w:titlePg/></w:sectPr>");
    }
  }
  const doc = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:wpc="http://schemas.microsoft.com/office/word/2010/wordprocessingCanvas" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:w10="urn:schemas-microsoft-com:office:word" xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" mc:Ignorable="w14"><w:body>${body.join("")}${sect}</w:body></w:document>`;
  files.set("word/document.xml", doc);
  // the list definitions made here
  if (newAbs.length) {
    if (!numText) {
      numText = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"></w:numbering>`;
      newRel("numbering", "numbering.xml");
      ensureOverride("word/numbering.xml", "application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml");
    }
    // all abstract definitions come before the first w:num
    const firstNum = numText.search(/<w:num\s/);
    numText = firstNum >= 0 ? numText.slice(0, firstNum) + newAbs.join("") + numText.slice(firstNum) : numText.replace("</w:numbering>", newAbs.join("") + "</w:numbering>");
    numText = numText.replace("</w:numbering>", newNums.join("") + "</w:numbering>");
    files.set("word/numbering.xml", numText);
  }
  numXml = undefined;
  files.set(relPath, relXml);
  files.set("[Content_Types].xml", ctXml);
  return zip(files);
}
/** a <br> that ends a block draws no line in HTML (the editor puts one in an empty line), so it is not written */
function dropTrailingBr(nodes: HNode[]): HNode[] {
  const out = nodes.slice();
  while (out.length && typeof out[out.length - 1] === "string" && !(out[out.length - 1] as string).trim() && !(out[out.length - 1] as string).includes("\u00a0")) out.pop();
  const last = out[out.length - 1];
  if (last && typeof last !== "string") {
    if (last.t === "br") out.pop();
    else if (last.t !== "img" && last.c.length) out[out.length - 1] = { ...last, c: dropTrailingBr(last.c) };
  }
  return out;
}
function tcBorders(css: Record<string, string>): string {
  const sides: [string, string][] = [["top", "border-top"], ["left", "border-left"], ["bottom", "border-bottom"], ["right", "border-right"]];
  const all = css.border;
  const x = sides.map(([w, c]) => {
    const v = css[c] ?? all;
    if (!v) return `<w:${w} w:val="nil"/>`;
    if (/none|hidden/.test(v) || /^0(px|pt)?(\s|$)/.test(v)) return `<w:${w} w:val="nil"/>`;
    const width = toPt(/([\d.]+(pt|px|mm))/.exec(v)?.[1] ?? "") ?? 0.5;
    const st = /double/.test(v) ? "double" : /dashed/.test(v) ? "dashed" : /dotted/.test(v) ? "dotted" : "single";
    const col = cssColor(/(#[0-9a-fA-F]{3,6}|rgba?\([^)]*\)|black|red|blue|gray|grey)/.exec(v)?.[1]) ?? "000000";
    return `<w:${w} w:val="${st}" w:sz="${Math.max(2, Math.round((st === "double" ? width / 3 : width) * 8))}" w:space="0" w:color="${col}"/>`;
  });
  return `<w:tcBorders>${x.join("")}</w:tcBorders>`;
}
function abstractNum(id: number, kind: string): string {
  const bullet = kind.startsWith("bullet:");
  const fmtOf: Record<string, string> = { decimal: "decimal", "lower-alpha": "lowerLetter", "upper-alpha": "upperLetter", "lower-roman": "lowerRoman", "upper-roman": "upperRoman", "lower-cyrillic": "russianLower", "upper-cyrillic": "russianUpper", "decimal-leading-zero": "decimalZero" };
  const css = kind.replace(/^bullet:/, "").replace(/[.)]$/, "");
  const suf = kind.endsWith(")") ? ")" : ".";
  const lvls = Array.from({ length: 9 }, (_, i) => {
    const ind = `<w:pPr><w:ind w:left="${720 + 360 * i}" w:hanging="360"/></w:pPr>`;
    if (bullet) {
      const ch = css === "circle" || i % 3 === 1 ? "o" : css === "square" || i % 3 === 2 ? "" : css.includes("–") ? "–" : "";
      const font = ch === "o" ? "Courier New" : ch === "–" ? "Times New Roman" : ch === "" ? "Wingdings" : "Symbol";
      return `<w:lvl w:ilvl="${i}"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="${ch}"/><w:lvlJc w:val="left"/>${ind}<w:rPr><w:rFonts w:ascii="${font}" w:hAnsi="${font}" w:hint="default"/></w:rPr></w:lvl>`;
    }
    const f = i === 0 ? fmtOf[css] ?? "decimal" : "decimal";
    const text = i === 0 ? `%1${suf}` : Array.from({ length: i + 1 }, (_, k) => `%${k + 1}`).join(".") + ".";
    return `<w:lvl w:ilvl="${i}"><w:start w:val="1"/><w:numFmt w:val="${f}"/><w:lvlText w:val="${text}"/><w:lvlJc w:val="left"/>${ind}</w:lvl>`;
  });
  return `<w:abstractNum w:abstractNumId="${id}"><w:multiLevelType w:val="hybridMultilevel"/>${lvls.join("")}</w:abstractNum>`;
}
function headerXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>2</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p></w:hdr>`;
}
/** what a new document needs besides its text */
function basePackage(o: WriteOptions): Record<string, string> {
  const f = xmlEsc(o.font), sz = Math.round(o.size * 2);
  const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const heading = (n: number, size: number) =>
    `<w:style w:type="paragraph" w:styleId="Heading${n}"><w:name w:val="heading ${n}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="120"/><w:outlineLvl w:val="${n - 1}"/></w:pPr><w:rPr><w:b/><w:sz w:val="${size}"/></w:rPr></w:style>`;
  return {
    "[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="jpg" ContentType="image/jpeg"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>`,
    "_rels/.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>`,
    "docProps/core.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dcterms:created xsi:type="dcterms:W3CDTF">${new Date().toISOString().slice(0, 19)}Z</dcterms:created></cp:coreProperties>`,
    "docProps/app.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>NekoRMedia</Application></Properties>`,
    "word/_rels/document.xml.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/></Relationships>`,
    "word/settings.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:settings ${W}><w:defaultTabStop w:val="708"/><w:characterSpacingControl w:val="doNotCompress"/><w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>`,
    "word/styles.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="${f}" w:eastAsia="${f}" w:hAnsi="${f}" w:cs="${f}"/><w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/><w:lang w:val="uk-UA" w:eastAsia="en-US" w:bidi="ar-SA"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>${heading(1, 32)}${heading(2, 28)}${heading(3, 26)}<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:jc w:val="center"/></w:pPr><w:rPr><w:b/><w:caps/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:ind w:left="720"/></w:pPr></w:style><w:style w:type="character" w:default="1" w:styleId="DefaultParagraphFont"><w:name w:val="Default Paragraph Font"/><w:uiPriority w:val="1"/><w:semiHidden/></w:style><w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:semiHidden/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style><w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr></w:style></w:styles>`,
  };
}

/** a plain text file as paragraphs */
export function textToHtml(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => `<p>${l ? esc(l).replace(/\t/g, '<span class="dx-tab">\t</span>') : "<br/>"}</p>`)
    .join("");
}
