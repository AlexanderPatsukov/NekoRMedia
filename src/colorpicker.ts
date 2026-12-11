// A Photoshop-style colour picker that replaces the system one everywhere in the app:
// a big field with a slider for the chosen channel (H, S, B, R, G or B), the new / current colour,
// HSB, RGB, Lab, CMYK and hex fields, a screen eyedropper, recent colours and swatches.
// Every <input type="color"> opens it (installColorInputs), Paint calls openColorPicker directly
// and can feed it colours picked from the canvas (pickerSample).
import { h, icon } from "./ui";
import { t } from "./i18n";

type Mode = "h" | "s" | "v" | "r" | "g" | "b";

export interface PickerOpts {
  value: string;
  title?: string;
  /** The control that opened the picker: the window opens next to it. */
  anchor?: Element | null;
  /** Live, while the colour changes. */
  onInput?: (hex: string) => void;
  /** OK. */
  onDone?: (hex: string) => void;
  /** Cancel or Esc: the colour is back to what it was. */
  onCancel?: () => void;
}

// ------------------------------------------------------------ colour math

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));

function hsv2rgb(hh: number, s: number, v: number): [number, number, number] {
  const k = (n: number) => (n + hh / 60) % 6;
  const f = (n: number) => v - v * s * Math.max(0, Math.min(k(n), 4 - k(n), 1));
  return [f(5) * 255, f(3) * 255, f(1) * 255];
}
function rgb2hsv(r: number, g: number, b: number): [number, number, number] {
  r /= 255;
  g /= 255;
  b /= 255;
  const mx = Math.max(r, g, b),
    mn = Math.min(r, g, b),
    d = mx - mn;
  let hh = 0;
  if (d) {
    if (mx === r) hh = ((g - b) / d) % 6;
    else if (mx === g) hh = (b - r) / d + 2;
    else hh = (r - g) / d + 4;
    hh *= 60;
    if (hh < 0) hh += 360;
  }
  return [hh, mx ? d / mx : 0, mx];
}

// Lab (D50, like Photoshop) through linear sRGB and XYZ adapted to D50
const lin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const gam = (c: number) => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);
const WHITE = [0.96422, 1, 0.82521];
function rgb2lab(r: number, g: number, b: number): [number, number, number] {
  const R = lin(r / 255),
    G = lin(g / 255),
    B = lin(b / 255);
  const xyz = [0.4360747 * R + 0.3850649 * G + 0.1430804 * B, 0.2225045 * R + 0.7168786 * G + 0.0606169 * B, 0.0139322 * R + 0.0971045 * G + 0.7141733 * B];
  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116);
  const [fx, fy, fz] = xyz.map((v, i) => f(v / WHITE[i]));
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}
function lab2rgb(L: number, a: number, bb: number): [number, number, number] {
  const fy = (L + 16) / 116,
    fx = fy + a / 500,
    fz = fy - bb / 200;
  const inv = (f: number) => (f ** 3 > 216 / 24389 ? f ** 3 : (116 * f - 16) / (24389 / 27));
  const [X, Y, Z] = [inv(fx) * WHITE[0], inv(fy) * WHITE[1], inv(fz) * WHITE[2]];
  const R = 3.1338561 * X - 1.6168667 * Y - 0.4906146 * Z;
  const G = -0.9787684 * X + 1.9161415 * Y + 0.033454 * Z;
  const B = 0.0719453 * X - 0.2289914 * Y + 1.4052427 * Z;
  return [R, G, B].map((c) => clamp(gam(clamp(c, 0, 1)) * 255, 0, 255)) as [number, number, number];
}
/** A printing model the CMYK fields use when one is set (Paint sets its proof press); percentages. */
export const cmykModel: { to: ((r: number, g: number, b: number) => [number, number, number, number]) | null; from: ((c: number, m: number, y: number, k: number) => [number, number, number]) | null } = { to: null, from: null };
function rgb2cmyk(r: number, g: number, b: number): [number, number, number, number] {
  if (cmykModel.to) return cmykModel.to(r, g, b);
  const k = 1 - Math.max(r, g, b) / 255;
  if (k >= 1) return [0, 0, 0, 100];
  const c = (x: number) => ((1 - x / 255 - k) / (1 - k)) * 100;
  return [c(r), c(g), c(b), k * 100];
}
function cmyk2rgb(c: number, m: number, y: number, k: number): [number, number, number] {
  if (cmykModel.from) return cmykModel.from(c, m, y, k);
  const f = (x: number) => 255 * (1 - x / 100) * (1 - k / 100);
  return [f(c), f(m), f(y)];
}

export function normHex(s: string): string | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s.trim());
  if (!m) return null;
  const x = m[1].length === 3 ? [...m[1]].map((c) => c + c).join("") : m[1];
  return `#${x.toLowerCase()}`;
}
const hexOf = (r: number, g: number, b: number) => `#${[r, g, b].map((v) => Math.round(clamp(v, 0, 255)).toString(16).padStart(2, "0")).join("")}`;
const rgbOf = (hex: string): [number, number, number] => {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
/** "Only web colours": every channel snapped to 00, 33, 66, 99, CC or FF. */
const web = (v: number) => Math.round(v / 51) * 51;

// ------------------------------------------------------------ saved state

interface Saved {
  mode: Mode;
  webOnly: boolean;
  recent: string[];
  swatches: string[];
  pos?: [number, number];
}
const KEY = "nv.colorpicker";
const DEFAULT_SWATCHES = [
  "#000000", "#333333", "#666666", "#999999", "#cccccc", "#ffffff",
  "#ff0000", "#ff8000", "#ffff00", "#80ff00", "#00ff00", "#00ff80",
  "#00ffff", "#0080ff", "#0000ff", "#8000ff", "#ff00ff", "#ff0080",
  "#7f0000", "#7f3f00", "#7f7f00", "#007f00", "#007f7f", "#00007f",
  "#3f007f", "#7f007f", "#f2c49b", "#c69c6d", "#8c6239", "#603813",
];
const S: Saved = (() => {
  const d: Saved = { mode: "h", webOnly: false, recent: [], swatches: DEFAULT_SWATCHES.slice() };
  try {
    return { ...d, ...JSON.parse(localStorage.getItem(KEY) || "{}") };
  } catch {
    return d;
  }
})();
const save = () => {
  try {
    localStorage.setItem(KEY, JSON.stringify(S));
  } catch {}
};

// ------------------------------------------------------------ the window

const FW = 256; // field size in pixels
let cur: Picker | null = null;

/** Is the picker open (Paint then picks colours from the canvas into it)? */
export const pickerOpen = () => !!cur;
/** Sends a colour picked somewhere else (Paint's canvas) into the open picker. */
export function pickerSample(hex: string): boolean {
  if (!cur) return false;
  cur.setHex(hex);
  return true;
}
export function openColorPicker(o: PickerOpts) {
  cur?.ok();
  cur = new Picker(o);
}

class Picker {
  // hue / saturation / brightness are kept apart from RGB so the hue survives greys and black
  hh = 0;
  s = 0;
  v = 0;
  r = 0;
  g = 0;
  b = 0;
  orig: string;
  root: HTMLDialogElement;
  field: HTMLCanvasElement;
  fctx: CanvasRenderingContext2D;
  fimg: ImageData;
  fkey = "";
  strip: HTMLCanvasElement;
  sctx: CanvasRenderingContext2D;
  simg: ImageData;
  ring: HTMLElement;
  arrows: HTMLElement;
  newSw: HTMLElement;
  curSw: HTMLElement;
  inputs: { el: HTMLInputElement; get: () => string }[] = [];
  hexIn!: HTMLInputElement;
  recentEl: HTMLElement;
  swEl: HTMLElement;
  raf = 0;
  sent = "";

  constructor(public o: PickerOpts) {
    this.orig = normHex(o.value) ?? "#000000";
    this.setRgb(...rgbOf(this.orig));

    this.field = h("canvas", { class: "cp-field", width: FW, height: FW });
    this.fctx = this.field.getContext("2d")!;
    this.fimg = this.fctx.createImageData(FW, FW);
    this.ring = h("div", { class: "cp-ring" });
    this.strip = h("canvas", { class: "cp-strip", width: 1, height: FW });
    this.sctx = this.strip.getContext("2d")!;
    this.simg = this.sctx.createImageData(1, FW);
    this.arrows = h("div", { class: "cp-arrows" });
    this.newSw = h("div", { class: "cp-new", title: t("cp.new") });
    this.curSw = h("button", { class: "cp-cur", title: t("cp.revert"), "aria-label": t("cp.revert"), style: `background:${this.orig}`, onclick: () => this.setHex(this.orig) });
    this.recentEl = h("div", { class: "cp-swatches" });
    this.swEl = h("div", { class: "cp-swatches" });

    const fieldWrap = h("div", { class: "cp-fwrap" }, this.field, this.ring);
    const stripWrap = h("div", { class: "cp-swrap" }, this.strip, this.arrows);
    this.drag(fieldWrap, (x, y) => this.fromField(x, y));
    this.drag(stripWrap, (_x, y) => this.fromStrip(y));

    const eyedrop =
      "EyeDropper" in window
        ? h("button", { class: "btn cp-eye", title: t("cp.eyedropper"), "aria-label": t("cp.eyedropper"), onclick: () => this.eyedropper() }, icon("pipette", 15))
        : null;

    const header = h("header", { class: "cp-head" }, h("span", {}, o.title ?? t("cp.title")), h("button", { class: "ibtn cp-x", title: t("dlg.cancel"), "aria-label": t("dlg.cancel"), onclick: () => this.cancel() }, icon("x", 14)));
    this.moveBy(header);

    const webChk = h("input", { type: "checkbox", checked: S.webOnly }) as HTMLInputElement;
    webChk.addEventListener("change", () => {
      S.webOnly = webChk.checked;
      save();
      this.fkey = "";
      this.update();
    });

    this.root = h(
      "dialog",
      { class: "cp", tabindex: "-1", "aria-label": o.title ?? t("cp.title") },
      header,
      h(
        "div",
        { class: "cp-main" },
        fieldWrap,
        stripWrap,
        h(
          "div",
          { class: "cp-side" },
          h(
            "div",
            { class: "cp-top" },
            h("div", { class: "cp-compare" }, h("span", { class: "cp-cap" }, t("cp.new")), this.newSw, this.curSw, h("span", { class: "cp-cap" }, t("cp.current"))),
            h(
              "div",
              { class: "cp-btns" },
              h("button", { class: "btn primary", onclick: () => this.ok() }, t("dlg.ok")),
              h("button", { class: "btn", onclick: () => this.cancel() }, t("dlg.cancel")),
              h("button", { class: "btn", onclick: () => this.addSwatch() }, t("cp.addSwatch")),
              eyedrop,
            ),
          ),
          this.fields(),
          h("label", { class: "cp-web" }, webChk, t("cp.webOnly")),
        ),
      ),
      h("div", { class: "cp-sec" }, t("cp.recent")),
      this.recentEl,
      h("div", { class: "cp-sec" }, t("cp.swatches"), h("span", { class: "cp-hint" }, t("cp.swatchHint"))),
      this.swEl,
    ) as HTMLDialogElement;

    // keys typed in the picker stay in it (no app shortcuts); Esc / Enter work wherever the focus is
    this.root.addEventListener("keydown", (e) => e.stopPropagation());
    this.root.addEventListener("cancel", (e) => (e.preventDefault(), this.cancel()));
    window.addEventListener("keydown", this.onKey, true);

    document.body.append(this.root);
    // inside a modal dialog the picker has to be modal too, or it would be inert behind it
    if (o.anchor?.closest("dialog:modal")) this.root.showModal();
    else this.root.show();
    document.body.classList.add("cp-open");
    this.renderSwatches();
    this.update(false);
    this.place();
    requestAnimationFrame(() => this.place());
    this.root.focus();
  }

  // -------------------------------------------------- state

  setRgb(r: number, g: number, b: number) {
    [this.r, this.g, this.b] = [r, g, b].map((v) => clamp(v, 0, 255));
    const [hh, s, v] = rgb2hsv(this.r, this.g, this.b);
    if (v > 0 && s > 0) this.hh = hh;
    if (v > 0) this.s = s;
    this.v = v;
  }
  setHsv(hh: number, s: number, v: number) {
    this.hh = clamp(hh, 0, 360);
    this.s = clamp(s, 0, 1);
    this.v = clamp(v, 0, 1);
    [this.r, this.g, this.b] = hsv2rgb(this.hh % 360, this.s, this.v);
  }
  setHex(hex: string) {
    const x = normHex(hex);
    if (!x) return;
    this.setRgb(...rgbOf(x));
    this.update();
  }
  /** The colour as it leaves the picker. */
  hex() {
    const q = S.webOnly ? web : (v: number) => v;
    return hexOf(q(this.r), q(this.g), q(this.b));
  }

  // -------------------------------------------------- field and slider

  /** x, y in 0..1 from the top left of the field. */
  fromField(x: number, y: number) {
    const X = clamp(x, 0, 1),
      Y = 1 - clamp(y, 0, 1);
    switch (S.mode) {
      case "h": this.setHsv(this.hh, X, Y); break;
      case "s": this.setHsv(X * 360, this.s, Y); break;
      case "v": this.setHsv(X * 360, Y, this.v); break;
      case "r": this.setRgb(this.r, Y * 255, X * 255); break;
      case "g": this.setRgb(Y * 255, this.g, X * 255); break;
      case "b": this.setRgb(X * 255, Y * 255, this.b); break;
    }
    this.update();
  }
  fromStrip(y: number) {
    const T = 1 - clamp(y, 0, 1);
    switch (S.mode) {
      case "h": this.setHsv(T * 360, this.s, this.v); break;
      case "s": this.setHsv(this.hh, T, this.v); break;
      case "v": this.setHsv(this.hh, this.s, T); break;
      case "r": this.setRgb(T * 255, this.g, this.b); break;
      case "g": this.setRgb(this.r, T * 255, this.b); break;
      case "b": this.setRgb(this.r, this.g, T * 255); break;
    }
    this.update();
  }
  /** Where the current colour sits: field x, y and the slider position (0..1, top = 0). */
  where(): [number, number, number] {
    const { hh, s, v, r, g, b } = this;
    switch (S.mode) {
      case "h": return [s, 1 - v, 1 - hh / 360];
      case "s": return [hh / 360, 1 - v, 1 - s];
      case "v": return [hh / 360, 1 - s, 1 - v];
      case "r": return [b / 255, 1 - g / 255, 1 - r / 255];
      case "g": return [b / 255, 1 - r / 255, 1 - g / 255];
      case "b": return [r / 255, 1 - g / 255, 1 - b / 255];
    }
  }
  /** The colour at a field point (x, y) or a slider point (y only), for drawing them. */
  colorAt(x: number, y: number, onStrip: boolean): [number, number, number] {
    const X = x,
      Y = 1 - y;
    const { hh, s, v, r, g, b } = this;
    if (onStrip) {
      switch (S.mode) {
        case "h": return hsv2rgb(Y * 359.999, 1, 1);
        case "s": return hsv2rgb(hh, Y, v);
        case "v": return hsv2rgb(hh, s, Y);
        case "r": return [Y * 255, g, b];
        case "g": return [r, Y * 255, b];
        case "b": return [r, g, Y * 255];
      }
    }
    switch (S.mode) {
      case "h": return hsv2rgb(hh % 360, X, Y);
      case "s": return hsv2rgb(X * 359.999, s, Y);
      case "v": return hsv2rgb(X * 359.999, Y, v);
      case "r": return [r, Y * 255, X * 255];
      case "g": return [Y * 255, g, X * 255];
      case "b": return [X * 255, Y * 255, b];
    }
  }
  renderField() {
    const fixed = { h: this.hh % 360, s: this.s, v: this.v, r: this.r, g: this.g, b: this.b }[S.mode];
    const key = `${S.mode}:${fixed.toFixed(3)}:${S.webOnly}`;
    if (key === this.fkey) return;
    this.fkey = key;
    const d = this.fimg.data;
    const q = S.webOnly ? web : Math.round;
    for (let y = 0, i = 0; y < FW; y++)
      for (let x = 0; x < FW; x++, i += 4) {
        const c = this.colorAt(x / (FW - 1), y / (FW - 1), false);
        d[i] = q(c[0]);
        d[i + 1] = q(c[1]);
        d[i + 2] = q(c[2]);
        d[i + 3] = 255;
      }
    this.fctx.putImageData(this.fimg, 0, 0);
  }
  renderStrip() {
    const d = this.simg.data;
    const q = S.webOnly ? web : Math.round;
    for (let y = 0; y < FW; y++) {
      const c = this.colorAt(0, y / (FW - 1), true);
      d[y * 4] = q(c[0]);
      d[y * 4 + 1] = q(c[1]);
      d[y * 4 + 2] = q(c[2]);
      d[y * 4 + 3] = 255;
    }
    this.sctx.putImageData(this.simg, 0, 0);
  }

  /** Redraws everything after a change; `send` passes the colour to the owner (live preview). */
  update(send = true) {
    this.renderField();
    this.renderStrip();
    const [x, y, sy] = this.where();
    this.ring.style.left = `${x * 100}%`;
    this.ring.style.top = `${y * 100}%`;
    // a dark ring on light colours, a light one on dark colours
    const lum = (0.299 * this.r + 0.587 * this.g + 0.114 * this.b) / 255;
    this.ring.classList.toggle("dark", lum > 0.6);
    this.arrows.style.top = `${sy * 100}%`;
    const hex = this.hex();
    this.newSw.style.background = hex;
    const active = document.activeElement;
    for (const f of this.inputs) if (f.el !== active) f.el.value = f.get();
    if (this.hexIn !== active) this.hexIn.value = hex.slice(1);
    if (send && hex !== this.sent) {
      this.sent = hex;
      cancelAnimationFrame(this.raf);
      this.raf = requestAnimationFrame(() => this.o.onInput?.(hex));
    }
  }

  // -------------------------------------------------- number fields

  fields(): HTMLElement {
    const box = h("div", { class: "cp-fields" });
    const name = `cp-mode-${Math.random().toString(36).slice(2)}`;
    const row = (label: string, unit: string, min: number, max: number, get: () => number, set: (v: number) => void, mode?: Mode) => {
      const el = h("input", { type: "number", class: "cp-num", min, max, step: 1, "aria-label": label }) as HTMLInputElement;
      const apply = (v: number) => {
        set(clamp(v, min, max));
        this.update();
      };
      el.addEventListener("input", () => {
        const v = parseFloat(el.value);
        if (Number.isFinite(v)) apply(v);
      });
      el.addEventListener("change", () => (el.value = String(Math.round(get()))));
      el.addEventListener("focus", () => el.select());
      el.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
        e.preventDefault();
        const step = (e.shiftKey ? 10 : 1) * (e.key === "ArrowUp" ? 1 : -1);
        const v = clamp(Math.round(get()) + step, min, max);
        el.value = String(v);
        apply(v);
      });
      this.inputs.push({ el, get: () => String(Math.round(get())) });
      let radio: HTMLElement = h("span", { class: "cp-noradio" });
      if (mode) {
        const r = h("input", { type: "radio", name, checked: S.mode === mode, title: t("cp.modeHint"), "aria-label": `${label}: ${t("cp.modeHint")}` }) as HTMLInputElement;
        r.addEventListener("change", () => {
          if (!r.checked) return;
          S.mode = mode;
          save();
          this.update(false);
        });
        radio = r;
      }
      return h("label", { class: "cp-row" }, radio, h("span", { class: "cp-l" }, label), el, h("span", { class: "cp-u" }, unit));
    };
    const rgbSet = (i: 0 | 1 | 2) => (v: number) => {
      const c: [number, number, number] = [this.r, this.g, this.b];
      c[i] = v;
      this.setRgb(...c);
    };
    const lab = () => rgb2lab(this.r, this.g, this.b);
    const labSet = (i: 0 | 1 | 2) => (v: number) => {
      const c = lab().map(Math.round) as [number, number, number];
      c[i] = v;
      this.setRgb(...lab2rgb(...c));
    };
    const cmyk = () => rgb2cmyk(this.r, this.g, this.b);
    const cmykSet = (i: 0 | 1 | 2 | 3) => (v: number) => {
      const c = cmyk().map(Math.round) as [number, number, number, number];
      c[i] = v;
      this.setRgb(...cmyk2rgb(...c));
    };
    this.hexIn = h("input", { class: "cp-hex", maxlength: 7, spellcheck: false, "aria-label": "Hex" }) as HTMLInputElement;
    this.hexIn.addEventListener("input", () => {
      const x = normHex(this.hexIn.value);
      if (x && this.hexIn.value.replace("#", "").length !== 3) {
        this.setRgb(...rgbOf(x));
        this.update();
      }
    });
    this.hexIn.addEventListener("change", () => {
      const x = normHex(this.hexIn.value);
      if (x) this.setHex(x);
      this.hexIn.value = this.hex().slice(1);
    });
    this.hexIn.addEventListener("focus", () => this.hexIn.select());
    box.append(
      h(
        "div",
        { class: "cp-col" },
        row("H", "°", 0, 360, () => this.hh, (v) => this.setHsv(v, this.s, this.v), "h"),
        row("S", "%", 0, 100, () => this.s * 100, (v) => this.setHsv(this.hh, v / 100, this.v), "s"),
        row("B", "%", 0, 100, () => this.v * 100, (v) => this.setHsv(this.hh, this.s, v / 100), "v"),
        h("div", { class: "cp-gap" }),
        row("R", "", 0, 255, () => this.r, rgbSet(0), "r"),
        row("G", "", 0, 255, () => this.g, rgbSet(1), "g"),
        row("B", "", 0, 255, () => this.b, rgbSet(2), "b"),
        h("div", { class: "cp-gap" }),
        h("label", { class: "cp-row cp-hexrow" }, h("span", { class: "cp-noradio" }), h("span", { class: "cp-l" }, "#"), this.hexIn),
      ),
      h(
        "div",
        { class: "cp-col" },
        row("L", "", 0, 100, () => lab()[0], labSet(0)),
        row("a", "", -128, 127, () => lab()[1], labSet(1)),
        row("b", "", -128, 127, () => lab()[2], labSet(2)),
        h("div", { class: "cp-gap" }),
        row("C", "%", 0, 100, () => cmyk()[0], cmykSet(0)),
        row("M", "%", 0, 100, () => cmyk()[1], cmykSet(1)),
        row("Y", "%", 0, 100, () => cmyk()[2], cmykSet(2)),
        row("K", "%", 0, 100, () => cmyk()[3], cmykSet(3)),
      ),
    );
    return box;
  }

  // -------------------------------------------------- swatches

  renderSwatches() {
    const sw = (c: string, removable: boolean) =>
      h("button", {
        class: "cp-sw",
        style: `background:${c}`,
        title: removable ? `${c} · ${t("cp.swatchHint")}` : c,
        "aria-label": c,
        onclick: () => this.setHex(c),
        oncontextmenu: (e: MouseEvent) => {
          e.preventDefault();
          if (!removable) return;
          S.swatches = S.swatches.filter((x) => x !== c);
          save();
          this.renderSwatches();
        },
      });
    this.recentEl.replaceChildren(...(S.recent.length ? S.recent.map((c) => sw(c, false)) : [h("span", { class: "cp-hint" }, t("cp.noRecent"))]));
    this.swEl.replaceChildren(...S.swatches.map((c) => sw(c, true)));
  }
  addSwatch() {
    const c = this.hex();
    S.swatches = [...S.swatches.filter((x) => x !== c), c];
    save();
    this.renderSwatches();
  }
  async eyedropper() {
    try {
      const r = await new (window as any).EyeDropper().open();
      if (r?.sRGBHex) this.setHex(r.sRGBHex);
    } catch {}
  }

  // -------------------------------------------------- pointer helpers

  drag(el: HTMLElement, fn: (x: number, y: number) => void) {
    el.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      const at = (ev: PointerEvent) => {
        const r = el.getBoundingClientRect();
        fn((ev.clientX - r.left) / r.width, (ev.clientY - r.top) / r.height);
      };
      at(e);
      const move = (ev: PointerEvent) => at(ev);
      const up = () => {
        el.removeEventListener("pointermove", move);
        el.removeEventListener("pointerup", up);
        el.removeEventListener("pointercancel", up);
      };
      el.addEventListener("pointermove", move);
      el.addEventListener("pointerup", up);
      el.addEventListener("pointercancel", up);
    });
  }
  moveBy(handle: HTMLElement) {
    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || (e.target as Element).closest("button")) return;
      e.preventDefault();
      handle.setPointerCapture(e.pointerId);
      const r = this.root.getBoundingClientRect();
      const dx = e.clientX - r.left,
        dy = e.clientY - r.top;
      const move = (ev: PointerEvent) => this.moveTo(ev.clientX - dx, ev.clientY - dy);
      const up = () => {
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", up);
        const b = this.root.getBoundingClientRect();
        S.pos = [Math.round(b.left), Math.round(b.top)];
        save();
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", up);
    });
  }
  moveTo(x: number, y: number) {
    const r = this.root.getBoundingClientRect();
    this.root.style.left = `${Math.max(4, Math.min(x, innerWidth - r.width - 4))}px`;
    this.root.style.top = `${Math.max(4, Math.min(y, innerHeight - r.height - 4))}px`;
  }
  /** Where the user last left it; otherwise next to the control that opened it, or in the middle. */
  place() {
    const r = this.root.getBoundingClientRect();
    if (S.pos) return this.moveTo(S.pos[0], S.pos[1]);
    const a = this.o.anchor?.getBoundingClientRect();
    if (a && a.width) {
      const x = a.right + 8 + r.width < innerWidth ? a.right + 8 : a.left - r.width - 8;
      return this.moveTo(x, a.top - 40);
    }
    this.moveTo((innerWidth - r.width) / 2, (innerHeight - r.height) / 2);
  }

  // -------------------------------------------------- closing

  onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      this.cancel();
    } else if (e.key === "Enter") {
      // Enter in some other text field (outside the picker) is left alone
      const tgt = e.target as HTMLElement;
      if (!this.root.contains(tgt) && (tgt.tagName === "INPUT" || tgt.tagName === "TEXTAREA" || tgt.isContentEditable)) return;
      e.preventDefault();
      e.stopPropagation();
      // a typed but not yet applied number is applied first
      if (this.root.contains(tgt) && tgt.tagName === "INPUT") tgt.dispatchEvent(new Event("change"));
      this.ok();
    }
  };
  close() {
    cancelAnimationFrame(this.raf);
    window.removeEventListener("keydown", this.onKey, true);
    this.root.close();
    this.root.remove();
    document.body.classList.remove("cp-open");
    if (cur === this) cur = null;
  }
  ok() {
    const hex = this.hex();
    this.close();
    S.recent = [hex, ...S.recent.filter((x) => x !== hex)].slice(0, 16);
    save();
    this.o.onDone?.(hex);
  }
  cancel() {
    this.close();
    this.o.onCancel?.();
  }
}

/** Every <input type="color"> in the app opens this picker instead of the system one. */
export function installColorInputs() {
  document.addEventListener(
    "click",
    (e) => {
      const inp = (e.target as Element | null)?.closest?.('input[type="color"]') as HTMLInputElement | null;
      if (!inp || inp.disabled) return;
      e.preventDefault();
      const orig = inp.value;
      const fire = (v: string, type: string) => {
        inp.value = v;
        inp.dispatchEvent(new Event(type, { bubbles: true }));
      };
      // the owners take a snapshot on focus (undo) and commit on change
      inp.dispatchEvent(new FocusEvent("focus"));
      openColorPicker({
        value: orig,
        anchor: inp,
        title: inp.getAttribute("aria-label") || inp.title || undefined,
        onInput: (v) => fire(v, "input"),
        onDone: (v) => {
          if (v !== inp.value) fire(v, "input");
          fire(v, "change");
        },
        onCancel: () => {
          if (inp.value !== orig) fire(orig, "input");
          fire(orig, "change");
        },
      });
    },
    true,
  );
}
