// Colour management in Paint: Edit → Assign / Convert to Profile, Image → Mode (RGB, CMYK, Lab),
// View → Proof Setup, Proof Colours and Gamut Warning, and what the stage shows for them.
import { t } from "../i18n";
import { cmykModel } from "../colorpicker";
import { dialog, h, select, toast } from "../ui";
import { canvas, ctx2d, isDeep, isPixel, readPx, writePx, type PaintDoc } from "./doc";
import { D50_WHITE, PROFILES, SRGB, applyMat, convertPixels, decode, encode, inv, isSrgb, labToXyz, profileById, toLab, xyzToLab, type Intent, type Profile } from "./icc";
import { PRESSES, cmykOf, inkPlanes, outOfGamut, pressById, printedRgb, proofPixels, proofTable } from "./cmyk";

export interface ProofOpts {
  proof: boolean;
  /** a press id (CMYK) or an RGB profile id */
  kind: string;
  paper: boolean;
  gamut: boolean;
  /** one channel of a CMYK (0…3) or Lab (0…2) document shown alone, or -1 */
  ink: number;
}
export const isPress = (kind: string) => PRESSES.some((p) => p.id === kind);
/** The proof conditions for View → Proof Setup: the presses, then RGB spaces. */
export const proofKinds = (): [string, string][] => [...PRESSES.map((p): [string, string] => [p.id, p.name]), ...PROFILES.map((p): [string, string] => [p.id, p.name])];

/** Whether the stage needs `colorView` (anything but sRGB pixels shown as they are). */
export const needsColorView = (d: PaintDoc, o: ProofOpts) => o.proof || o.gamut || !isSrgb(d.profile) || (d.mode !== "rgb" && o.ink >= 0);

/** RGBA pixels of the document (in its profile) as the monitor (sRGB) should show them. */
export function colorView(d: PaintDoc, px: Uint8ClampedArray, o: ProofOpts) {
  const src = profileById(d.profile);
  if (o.ink >= 0 && d.mode === "cmyk") {
    // one ink: how much of it, dark where there is more
    const plane = inkPlanes(px, proofTable(src, pressById(d.press), false))[Math.min(3, o.ink)];
    for (let i = 0; i < plane.length; i++) px[i * 4] = px[i * 4 + 1] = px[i * 4 + 2] = 255 - plane[i];
    return;
  }
  if (o.ink >= 0 && d.mode === "lab") {
    const c = Math.min(2, o.ink);
    for (let i = 0; i < px.length; i += 4) {
      const lab = toLab(src, px[i], px[i + 1], px[i + 2]);
      const v = c === 0 ? (lab[0] / 100) * 255 : lab[c] + 128;
      px[i] = px[i + 1] = px[i + 2] = v;
    }
    return;
  }
  if ((o.proof || o.gamut) && isPress(o.kind)) {
    const tab = proofTable(src, pressById(o.kind), o.paper);
    if (o.proof) return proofPixels(px, tab, o.gamut);
    for (let i = 0; i < px.length; i += 4) if (outOfGamut(tab, px[i], px[i + 1], px[i + 2])) px[i] = px[i + 1] = px[i + 2] = 128;
    if (!isSrgb(d.profile)) convertPixels(px, src, SRGB);
    return;
  }
  if (o.proof || o.gamut) {
    const target = profileById(o.kind);
    const out: number[] = [];
    if (o.proof) {
      convertPixels(px, src, target, "relative", o.gamut ? (i) => out.push(i) : undefined);
      convertPixels(px, target, SRGB);
    } else {
      const probe = px.slice();
      convertPixels(probe, src, target, "relative", (i) => out.push(i));
      if (!isSrgb(d.profile)) convertPixels(px, src, SRGB);
    }
    for (const i of out) px[i] = px[i + 1] = px[i + 2] = 128;
    return;
  }
  if (!isSrgb(d.profile)) convertPixels(px, src, SRGB);
}

/** The colour picker's CMYK fields follow the document's press (or the proof press). */
export function syncPicker(d: PaintDoc | null, kind: string) {
  const press = pressById(d?.mode === "cmyk" ? d.press : isPress(kind) ? kind : "coated");
  const src = profileById(d?.profile);
  cmykModel.to = (r, g, b) => cmykOf(proofTable(src, press, false), r, g, b);
  cmykModel.from = (c, m, y, k) => printedRgb(press, c, m, y, k);
}

// ------------------------------------------------------------ profiles

/** Every layer's pixels (and pixel-like layers' pictures) through `f`. */
function eachPixels(d: PaintDoc, f: (px: Uint8ClampedArray) => void) {
  d.layers = d.layers.map((l) => {
    if (!isPixel(l) && l.kind !== "fill") return l;
    const c = canvas(l.canvas.width, l.canvas.height);
    const g = ctx2d(c);
    g.drawImage(l.canvas, 0, 0);
    const img = g.getImageData(0, 0, c.width, c.height);
    f(img.data);
    g.putImageData(img, 0, 0);
    // live text and shapes become pixels: their colours are now the converted ones
    return { ...l, canvas: c, textFor: undefined, vecFor: undefined };
  });
}

/** Edit → Assign Profile / Convert to Profile. */
export function profileDialog(d: PaintDoc, convert: boolean, done: () => void) {
  const cur = profileById(d.profile);
  const list: Profile[] = PROFILES.includes(cur) ? PROFILES : [...PROFILES, cur];
  let id = cur.id;
  let intent: Intent = "relative";
  const body = h(
    "div",
    { class: "pt-filldlg" },
    h("div", { class: "cr-meta" }, `${t("cm.current")}: ${cur.name}`),
    h("label", { class: "field" }, h("span", { class: "flabel" }, t("cm.profile")), select(list.map((p): [string, string] => [p.id, p.name]), id, (v) => (id = v))),
    ...(convert
      ? [
          h(
            "label",
            { class: "field" },
            h("span", { class: "flabel" }, t("cm.intent")),
            select(
              [
                ["relative", t("cm.relative")],
                ["perceptual", t("cm.perceptual")],
              ],
              intent,
              (v) => (intent = v as Intent),
            ),
          ),
        ]
      : [h("div", { class: "cr-meta" }, t("cm.assignNote"))]),
  );
  const dl = dialog(t(convert ? "cm.convert" : "cm.assign").replace(/…$/, ""), body, [
    h("button", { class: "btn", onclick: () => dl.close() }, t("dlg.cancel")),
    h(
      "button",
      {
        class: "btn primary",
        onclick: () => {
          dl.close();
          const to = profileById(id);
          if (to.id === cur.id) return;
          d.push(t(convert ? "cm.convert" : "cm.assign").replace(/…$/, ""));
          if (convert) {
            let out = 0;
            eachPixels(d, (px) => (out += convertPixels(px, cur, to, intent)));
            if (out) toast(t("cm.clipped", { n: out.toLocaleString() }));
          }
          d.profile = to.id;
          d.touch();
          done();
        },
      },
      t("dlg.ok"),
    ),
  ]);
}

// ------------------------------------------------------------ modes

/** Image → Mode → CMYK: every colour brought inside what the press prints. */
export function toCmyk(d: PaintDoc, pressId: string) {
  if (d.mode === "cmyk") return;
  const press = pressById(pressId);
  d.push(t("cm.modeCmyk"));
  // the tables work from the document's profile; the printable colours come back as sRGB
  const tab = proofTable(profileById(d.profile), press, false);
  eachPixels(d, (px) => proofPixels(px, tab, false));
  d.profile = SRGB.id;
  d.mode = "cmyk";
  d.press = press.id;
  d.touch();
  toast(t("cm.toCmyk", { press: press.name }));
}
export function toLabMode(d: PaintDoc) {
  if (d.mode === "lab") return;
  d.push(t("cm.modeLab"));
  d.mode = "lab";
  d.touch();
}
export function toRgbMode(d: PaintDoc) {
  if (d.mode === "rgb") return;
  d.push(t("cm.modeRgb"));
  d.mode = "rgb";
  d.touch();
}

/** The channel rows of a CMYK or Lab document: [label, shortcut]. */
export function modeChannels(d: PaintDoc): string[] {
  return d.mode === "cmyk" ? ["CMYK", t("cm.cyan"), t("cm.magenta"), t("cm.yellow"), t("cm.black")] : ["Lab", t("cm.lightness"), "a", "b"];
}

// ------------------------------------------------------------ editing one Lab channel

/** Fast curves of a profile (both ways, for whole pictures): 0…1 in, 0…1 out, interpolated. */
const curveCache = new Map<string, { dec: Float32Array; enc: Float32Array }>();
const CN = 4096;
function curvesOf(p: Profile) {
  let c = curveCache.get(p.id);
  if (!c) {
    const dec = new Float32Array(CN + 1),
      enc = new Float32Array(CN + 1);
    for (let i = 0; i <= CN; i++) {
      dec[i] = decode(p.trc, i / CN);
      // the encoding table is spaced by the square root (steep near black)
      enc[i] = encode(p.trc, (i / CN) ** 2);
    }
    c = { dec, enc };
    curveCache.set(p.id, c);
  }
  return c;
}
const at = (t: Float32Array, f: number) => {
  const x = Math.max(0, Math.min(CN, f)),
    i = Math.min(CN - 1, x | 0);
  return t[i] + (t[i + 1] - t[i]) * (x - i);
};
/** Lab channel values as grey 0…255, the way the Channels panel shows them (L: 0…100; a, b: −128…127). */
const toGrey = (ch: number, v: number) => (ch === 0 ? (v / 100) * 255 : v + 128);
const fromGrey = (ch: number, g: number) => (ch === 0 ? (g / 255) * 100 : g - 128);

/** One Lab channel (0 L, 1 a, 2 b) of a layer's pixels as a grey canvas (16-bit for a 16-bit layer). */
export function labPlane(d: PaintDoc, c: HTMLCanvasElement, ch: number): HTMLCanvasElement {
  const p = profileById(d.profile);
  const { dec } = curvesOf(p);
  const px = readPx(c);
  const D = D50_WHITE;
  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : ((24389 / 27) * t + 16) / 116);
  for (let i = 0; i < px.length; i += 4) {
    const [X, Y, Z] = applyMat(p.toXYZ, at(dec, (px[i] / 255) * CN), at(dec, (px[i + 1] / 255) * CN), at(dec, (px[i + 2] / 255) * CN));
    const fy = f(Y);
    const v = ch === 0 ? 116 * fy - 16 : ch === 1 ? 500 * (f(X / D[0]) - fy) : 200 * (fy - f(Z / D[2]));
    px[i] = px[i + 1] = px[i + 2] = toGrey(ch, v);
    px[i + 3] = 255;
  }
  const out = canvas(c.width, c.height, isDeep(c));
  writePx(out, px, c.width, c.height);
  return out;
}

/**
 * The layer's pixels with one Lab channel taken from the grey canvas `plane` (the other two and alpha kept). Only
 * pixels where `plane` differs from `before` (the channel as `labPlane` gave it) change: going to Lab and back is not
 * exact near the edge of the gamut, so untouched pixels stay as they were.
 */
export function labMerge(d: PaintDoc, c: HTMLCanvasElement, plane: HTMLCanvasElement, ch: number, before?: HTMLCanvasElement): HTMLCanvasElement {
  const p = profileById(d.profile);
  const { dec, enc } = curvesOf(p);
  const M = inv(p.toXYZ);
  const px = readPx(c),
    g = readPx(plane),
    g0 = before ? readPx(before) : null;
  for (let i = 0; i < px.length; i += 4) {
    if (g0 && Math.abs(g[i] - g0[i]) < 1e-3 && Math.abs(g[i + 1] - g0[i + 1]) < 1e-3 && Math.abs(g[i + 2] - g0[i + 2]) < 1e-3) continue;
    const [X, Y, Z] = applyMat(p.toXYZ, at(dec, (px[i] / 255) * CN), at(dec, (px[i + 1] / 255) * CN), at(dec, (px[i + 2] / 255) * CN));
    const lab = xyzToLab(X, Y, Z);
    lab[ch] = fromGrey(ch, (g[i] + g[i + 1] + g[i + 2]) / 3);
    const [r, gg, b] = applyMat(M, ...labToXyz(lab[0], lab[1], lab[2]));
    const e = (v: number) => at(enc, Math.sqrt(Math.max(0, Math.min(1, v))) * CN) * 255;
    px[i] = e(r);
    px[i + 1] = e(gg);
    px[i + 2] = e(b);
  }
  const out = canvas(c.width, c.height, isDeep(c));
  writePx(out, px, c.width, c.height);
  return out;
}
