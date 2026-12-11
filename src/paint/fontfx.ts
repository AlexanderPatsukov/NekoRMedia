// OpenType features and variable font axes for canvas text. Canvas has no font-feature-settings, but a
// FontFace can carry featureSettings / variationSettings: each combination gets its own family (an alias of
// the font's faces with those settings), loaded once; text drawn with that family shows the features.
// Also the axes a variable font has (its 'fvar' table, read from the system's copy of the font).

type LocalFont = { family: string; fullName: string; postscriptName: string; style: string; blob: () => Promise<Blob> };
let localFaces: Promise<LocalFont[]> | null = null;
function faces(): Promise<LocalFont[]> {
  return (localFaces ??= (async () => {
    try {
      const q = (window as unknown as { queryLocalFonts?: () => Promise<LocalFont[]> }).queryLocalFonts;
      return q ? await q() : [];
    } catch {
      return [];
    }
  })());
}
/** @font-face rules of the page (bundled fonts such as Inter) for a family. */
function cssFaces(family: string): CSSFontFaceRule[] {
  const out: CSSFontFaceRule[] = [];
  for (const sh of [...document.styleSheets]) {
    let rules: CSSRuleList;
    try {
      rules = sh.cssRules;
    } catch {
      continue;
    }
    for (const r of [...rules]) if (r instanceof CSSFontFaceRule && r.style.getPropertyValue("font-family").replace(/["']/g, "").trim() === family) out.push(r);
  }
  return out;
}
const styleWeight = (s: string) => {
  const t = s.toLowerCase();
  const table: [RegExp, number][] = [[/thin|hairline/, 100], [/extra ?light|ultra ?light/, 200], [/semi ?light|demi ?light/, 350], [/light/, 300], [/medium/, 500], [/semi ?bold|demi ?bold/, 600], [/extra ?bold|ultra ?bold/, 800], [/black|heavy/, 900], [/bold/, 700]];
  for (const [re, w] of table) if (re.test(t)) return w;
  return 400;
};

const ready = new Map<string, "loading" | "ok" | "failed">();
const listeners = new Set<() => void>();
/** Called when an alias finishes loading (text drawn before it showed without the features). */
export const onFontFxReady = (f: () => void) => listeners.add(f);

let n = 0;
const aliasOf = new Map<string, string>();
/**
 * The family to draw `font` with these features and axes: an alias when it has loaded, the font itself
 * until then (the alias loads in the background).
 */
export function fxFamily(font: string, features: string | undefined, axes: string | undefined): string {
  if (!features && !axes) return font;
  const key = `${font}|${features ?? ""}|${axes ?? ""}`;
  let alias = aliasOf.get(key);
  if (!alias) {
    alias = `nvfx${++n}`;
    aliasOf.set(key, alias);
    ready.set(alias, "loading");
    void load(alias, font, features ?? "normal", axes ?? "normal");
  }
  return ready.get(alias) === "ok" ? alias : font;
}
/** FontFace descriptors with variationSettings (in Chromium, not yet in the DOM types) */
type Desc = FontFaceDescriptors & { variationSettings?: string };
async function load(alias: string, font: string, featureSettings: string, variationSettings: string) {
  const made: FontFace[] = [];
  const css = cssFaces(font);
  if (css.length) {
    for (const r of css) {
      const st = r.style;
      made.push(
        new FontFace(alias, st.getPropertyValue("src"), {
          weight: st.getPropertyValue("font-weight") || "normal",
          style: st.getPropertyValue("font-style") || "normal",
          unicodeRange: st.getPropertyValue("unicode-range") || "U+0-10FFFF",
          featureSettings,
          variationSettings,
        } as Desc),
      );
    }
  } else {
    const list = (await faces()).filter((f) => f.family === font);
    if (list.length)
      for (const f of list) {
        const italic = /italic|oblique/i.test(f.style);
        made.push(new FontFace(alias, `local("${f.fullName}"), local("${f.postscriptName}")`, { weight: String(styleWeight(f.style)), style: italic ? "italic" : "normal", featureSettings, variationSettings } as Desc));
      }
    else made.push(new FontFace(alias, `local("${font}")`, { featureSettings, variationSettings } as Desc));
  }
  const ok = await Promise.all(made.map((f) => f.load().then(() => (document.fonts.add(f), true)).catch(() => false)));
  ready.set(alias, ok.some(Boolean) ? "ok" : "failed");
  for (const f of listeners) f();
}

// ------------------------------------------------------------ settings strings

/** `"dlig" 1, "onum" 1` ⇄ { dlig: 1, onum: 1 } */
export function parseTags(s: string | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of (s ?? "").matchAll(/["']([\w ]{4})["']\s*(-?[\d.]+|on|off)?/g)) out[m[1]] = m[2] === undefined || m[2] === "on" ? 1 : m[2] === "off" ? 0 : +m[2];
  return out;
}
export function tagsString(o: Record<string, number>): string | undefined {
  const parts = Object.entries(o).map(([k, v]) => `"${k}" ${Math.round(v * 1000) / 1000}`);
  return parts.length ? parts.join(", ") : undefined;
}

/** The OpenType features the Character panel offers (on/off; liga and calt are on unless turned off). */
export const FEATURES: { tag: string; label: string; on?: boolean }[] = [
  { tag: "liga", label: "ot.liga", on: true },
  { tag: "calt", label: "ot.calt", on: true },
  { tag: "dlig", label: "ot.dlig" },
  { tag: "swsh", label: "ot.swsh" },
  { tag: "salt", label: "ot.salt" },
  { tag: "titl", label: "ot.titl" },
  { tag: "onum", label: "ot.onum" },
  { tag: "lnum", label: "ot.lnum" },
  { tag: "tnum", label: "ot.tnum" },
  { tag: "pnum", label: "ot.pnum" },
  { tag: "frac", label: "ot.frac" },
  { tag: "ordn", label: "ot.ordn" },
  { tag: "zero", label: "ot.zero" },
  { tag: "case", label: "ot.case" },
];

// ------------------------------------------------------------ variable fonts

export interface Axis {
  tag: string;
  min: number;
  def: number;
  max: number;
}
const AXES_GUESS: Record<string, Axis[]> = {
  "Inter Variable": [{ tag: "wght", min: 100, def: 400, max: 900 }],
};
const axesCache = new Map<string, Promise<Axis[]>>();
/** The axes of a variable font ([] for a static one). */
export function fontAxes(font: string): Promise<Axis[]> {
  let p = axesCache.get(font);
  if (!p) {
    p = (async () => {
      if (AXES_GUESS[font]) return AXES_GUESS[font];
      const f = (await faces()).find((x) => x.family === font);
      if (!f) return [];
      try {
        return readFvar(new Uint8Array(await (await f.blob()).arrayBuffer()), f.postscriptName);
      } catch {
        return [];
      }
    })();
    axesCache.set(font, p);
  }
  return p;
}
/** The 'fvar' axes of a TrueType / OpenType font (in a collection: the face named `ps`, or the first). */
export function readFvar(b: Uint8Array, ps?: string): Axis[] {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const tag = (o: number) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
  let offs = [0];
  if (tag(0) === "ttcf") {
    const k = dv.getUint32(8);
    offs = [];
    for (let i = 0; i < k; i++) offs.push(dv.getUint32(12 + i * 4));
  }
  void ps;
  for (const o of offs) {
    const nt = dv.getUint16(o + 4);
    for (let i = 0; i < nt; i++) {
      const r = o + 12 + i * 16;
      if (tag(r) !== "fvar") continue;
      const at = dv.getUint32(r + 8);
      const axesAt = at + dv.getUint16(at + 4);
      const count = dv.getUint16(at + 8);
      const size = dv.getUint16(at + 10);
      const out: Axis[] = [];
      const fx = (p: number) => dv.getInt32(p) / 65536;
      for (let a = 0; a < count; a++) {
        const p = axesAt + a * size;
        out.push({ tag: tag(p), min: fx(p + 4), def: fx(p + 8), max: fx(p + 12) });
      }
      return out;
    }
  }
  return [];
}
