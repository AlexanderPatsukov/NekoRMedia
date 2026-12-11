// The Layer Style dialog, laid out like Photoshop's: blending options and the list of effects on the left (tick to
// turn one on, click to set it up), the selected effect's settings on the right, the picture updating as you go.
import { t, type I18nKey } from "../i18n";
import { dialog, h, select } from "../ui";
import { BLENDS, blendIfOn, defaultBlendIf, type Blend, type BlendIf, type PaintDoc, type Range4 } from "./doc";
import { CONTOURS, FX_KEYS, contourAt, fullFx, fxPatterns, hasFx, type Contour, type FxKey, type LayerFx } from "./layerfx";
import { grad2, gradEditor } from "./gradient";

export const BLEND_LABEL: Record<string, I18nKey> = {
  "source-over": "blend.normal",
  multiply: "blend.multiply",
  screen: "blend.screen",
  overlay: "blend.overlay",
  darken: "blend.darken",
  lighten: "blend.lighten",
  "color-dodge": "blend.colorDodge",
  "color-burn": "blend.colorBurn",
  "hard-light": "blend.hardLight",
  "soft-light": "blend.softLight",
  difference: "blend.difference",
  exclusion: "blend.exclusion",
  hue: "blend.hue",
  saturation: "blend.saturation",
  color: "blend.color",
  luminosity: "blend.luminosity",
  dissolve: "blend.dissolve",
  "linear-burn": "blend.linearBurn",
  "darker-color": "blend.darkerColor",
  "linear-dodge": "blend.linearDodge",
  "lighter-color": "blend.lighterColor",
  "vivid-light": "blend.vividLight",
  "linear-light": "blend.linearLight",
  "pin-light": "blend.pinLight",
  "hard-mix": "blend.hardMix",
  subtract: "blend.subtract",
  divide: "blend.divide",
};

export const FX_LABEL: Record<FxKey, I18nKey> = {
  bevel: "ls.bevel",
  stroke: "ls.stroke",
  innerShadow: "ls.innerShadow",
  innerGlow: "ls.innerGlow",
  satin: "ls.satin",
  colorOverlay: "ls.colorOverlay",
  gradientOverlay: "ls.gradientOverlay",
  patternOverlay: "ls.patternOverlay",
  outerGlow: "ls.outerGlow",
  dropShadow: "ls.dropShadow",
};

const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));

/**
 * Opens the dialog for layer `id`. `focus`: the effect to show (turned on), or "blend" for the blending options.
 * `redraw` repaints the picture; `done` runs after OK or Cancel.
 */
/** Saved layer styles (New Style…, or imported from .asl files), kept between sessions. */
export const userStyles: { name: string; fx: LayerFx }[] = (() => {
  try {
    return JSON.parse(localStorage.getItem("nv.paint.styles") ?? "[]");
  } catch {
    return [];
  }
})();
const saveStyles = () => {
  try {
    localStorage.setItem("nv.paint.styles", JSON.stringify(userStyles));
  } catch {}
};
export function addUserStyles(list: { name: string; fx: LayerFx }[]): number {
  userStyles.push(...list.map((x) => ({ name: x.name, fx: fullFx(x.fx) })));
  saveStyles();
  return list.length;
}

export function layerStyleDialog(d: PaintDoc, id: string, focus: FxKey | "blend", redraw: () => void, done: () => void) {
  const l0 = d.layer(id);
  if (!l0) return;
  const orig = { fx: l0.fx, opacity: l0.opacity, blend: l0.blend, blendIf: l0.blendIf, knockout: l0.knockout };
  const cur = clone(fullFx(l0.fx));
  let opacity = l0.opacity;
  let blend = l0.blend;
  const bif: BlendIf = l0.blendIf ? clone(l0.blendIf) : defaultBlendIf();
  let knockout = l0.knockout;
  let bifCh = 0;
  const props = () => ({ opacity, blend, blendIf: blendIfOn(bif) ? clone(bif) : undefined, knockout });
  if (focus !== "blend") cur[focus].on = true;
  let sel: FxKey | "blend" | "styles" = focus;

  let raf = 0;
  const apply = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      d.setProps(id, { fx: clone(cur), ...props() }, false);
      redraw();
    });
  };

  // ---------------------------------------------------------- controls
  const row = (label: string, ...ctl: HTMLElement[]) => h("div", { class: "pt-fxrow" }, h("span", { class: "pt-fxlabel" }, label), h("div", { class: "pt-fxctl" }, ...ctl));
  const slider = (label: I18nKey, value: number, min: number, max: number, unit: string, set: (v: number) => void) => {
    const r = h("input", { type: "range", class: "pt-range", min, max, step: 1, value }) as HTMLInputElement;
    const n = h("input", { type: "number", class: "inp sm pt-num", min, max, value }) as HTMLInputElement;
    const upd = (v: number) => {
      v = Math.min(max, Math.max(min, Math.round(v)));
      r.value = n.value = String(v);
      set(v);
      apply();
    };
    r.addEventListener("input", () => upd(+r.value));
    n.addEventListener("change", () => upd(+n.value || 0));
    n.addEventListener("keydown", (e) => e.stopPropagation());
    return row(t(label), r, n, h("span", { class: "pt-hint" }, unit));
  };
  const color = (label: I18nKey, value: string, set: (c: string) => void) => {
    const c = h("input", { type: "color", class: "pt-fxcolor", value }) as HTMLInputElement;
    c.addEventListener("input", () => {
      set(c.value);
      apply();
    });
    return row(t(label), c);
  };
  const blendSel = (value: Blend, set: (b: Blend) => void) =>
    row(
      t("ls.blendMode"),
      select(BLENDS.map((b) => [b, t(BLEND_LABEL[b])]), value, (v) => {
        set(v as Blend);
        apply();
      }),
    );
  const choice = <T extends string>(label: I18nKey, items: [T, I18nKey][], value: T, set: (v: T) => void) =>
    row(
      t(label),
      select(items.map(([v, k]) => [v, t(k)]), value, (v) => {
        set(v as T);
        apply();
      }),
    );
  /** A contour: a picture of the curve and the presets. */
  const contourSel = (label: I18nKey, value: Contour | undefined, set: (v: Contour) => void) => {
    const pic = h("canvas", { class: "pt-contour", width: 44, height: 44 }) as HTMLCanvasElement;
    const paint = (c: Contour) => {
      const g = pic.getContext("2d")!;
      g.clearRect(0, 0, 44, 44);
      g.fillStyle = "rgba(255,255,255,0.08)";
      g.fillRect(0, 0, 44, 44);
      g.strokeStyle = "#fff";
      g.lineWidth = 1.5;
      g.beginPath();
      for (let i = 0; i <= 40; i++) {
        const y = 42 - contourAt(c, i / 40) * 40;
        if (i) g.lineTo(2 + i, y);
        else g.moveTo(2, y);
      }
      g.stroke();
    };
    paint(value ?? "linear");
    const sel = select(CONTOURS.map((c) => [c, t(`ls.contour.${c}` as I18nKey)]), value ?? "linear", (v) => {
      set(v as Contour);
      paint(v as Contour);
      apply();
    });
    return row(t(label), pic, sel);
  };
  const checkbox = (label: I18nKey, value: boolean, set: (v: boolean) => void) => {
    const c = h("input", { type: "checkbox", class: "chk", checked: value }) as HTMLInputElement;
    c.addEventListener("change", () => {
      set(c.checked);
      apply();
    });
    return row("", h("label", { class: "pt-opt" }, c, h("span", {}, t(label))));
  };
  /** Angle: a dial (drag around it) and a number, as Photoshop has. */
  const angle = (value: number, set: (v: number) => void) => {
    const S = 30;
    const dial = h("canvas", { class: "pt-dial", width: S * 2, height: S * 2 }) as HTMLCanvasElement;
    dial.style.width = dial.style.height = `${S}px`;
    const n = h("input", { type: "number", class: "inp sm pt-num", min: -180, max: 180, value }) as HTMLInputElement;
    const paint = (v: number) => {
      const g = dial.getContext("2d")!;
      g.setTransform(2, 0, 0, 2, 0, 0);
      g.clearRect(0, 0, S, S);
      g.strokeStyle = "rgba(255,255,255,0.6)";
      g.lineWidth = 1;
      g.beginPath();
      g.arc(S / 2, S / 2, S / 2 - 1, 0, Math.PI * 2);
      g.stroke();
      const a = (v * Math.PI) / 180;
      g.strokeStyle = "#fff";
      g.beginPath();
      g.moveTo(S / 2, S / 2);
      g.lineTo(S / 2 + Math.cos(a) * (S / 2 - 3), S / 2 - Math.sin(a) * (S / 2 - 3));
      g.stroke();
    };
    const upd = (v: number) => {
      v = Math.round(((((v + 180) % 360) + 360) % 360) - 180);
      n.value = String(v);
      paint(v);
      set(v);
      apply();
    };
    const fromPointer = (e: PointerEvent) => {
      const r = dial.getBoundingClientRect();
      upd((Math.atan2(-(e.clientY - r.top - r.height / 2), e.clientX - r.left - r.width / 2) * 180) / Math.PI);
    };
    dial.addEventListener("pointerdown", (e) => {
      dial.setPointerCapture(e.pointerId);
      fromPointer(e);
    });
    dial.addEventListener("pointermove", (e) => e.buttons && fromPointer(e));
    n.addEventListener("change", () => upd(+n.value || 0));
    n.addEventListener("keydown", (e) => e.stopPropagation());
    paint(value);
    return row(t("ls.angle"), dial, n, h("span", { class: "pt-hint" }, "°"));
  };

  /** A Blend If bar: four handles (black pair, white pair); Alt-drag splits a pair to fade between its halves. */
  const rangeBar = (label: I18nKey, get: () => Range4, set: (r: Range4) => void) => {
    const W = 256,
      H = 26;
    const cv = h("canvas", { class: "pt-bifbar", width: W + 12, height: H }) as HTMLCanvasElement;
    const num = h("span", { class: "pt-hint pt-bifnum" });
    const ch = bifCh;
    const paint = () => {
      const r = get();
      const g = cv.getContext("2d")!;
      g.clearRect(0, 0, W + 12, H);
      const gr = g.createLinearGradient(6, 0, W + 6, 0);
      gr.addColorStop(0, "#000");
      gr.addColorStop(1, ch === 1 ? "#f00" : ch === 2 ? "#0f0" : ch === 3 ? "#00f" : "#fff");
      g.fillStyle = gr;
      g.fillRect(6, 0, W, 12);
      r.forEach((v, i) => {
        g.fillStyle = i < 2 ? "#111" : "#eee";
        g.strokeStyle = i < 2 ? "#eee" : "#111";
        const x = 6 + v;
        g.beginPath();
        g.moveTo(x, 13);
        g.lineTo(x - 5, 24);
        g.lineTo(x + 5, 24);
        g.closePath();
        g.fill();
        g.stroke();
      });
      num.textContent = `${r[0] === r[1] ? r[0] : `${r[0]}/${r[1]}`}   ${r[2] === r[3] ? r[2] : `${r[2]}/${r[3]}`}`;
    };
    let drag = -1;
    const at = (e: PointerEvent) => {
      const b = cv.getBoundingClientRect();
      return Math.round(Math.max(0, Math.min(255, ((e.clientX - b.left) / b.width) * (W + 12) - 6)));
    };
    cv.addEventListener("pointerdown", (e) => {
      const r = get();
      const v = at(e);
      // the nearest handle; of a joined pair, the one on the side being dragged towards
      let best = 0;
      r.forEach((x, i) => Math.abs(x - v) < Math.abs(r[best] - v) && (best = i));
      if (r[0] === r[1] && best === 1) best = 0;
      if (r[2] === r[3] && best === 2) best = 3;
      drag = best;
      cv.setPointerCapture(e.pointerId);
    });
    cv.addEventListener("pointermove", (e) => {
      if (drag < 0 || !e.buttons) return;
      const r = [...get()] as Range4;
      const v = at(e);
      const pair = drag < 2 ? [0, 1] : [2, 3];
      if (e.altKey || r[pair[0]] !== r[pair[1]]) r[drag] = v;
      else r[pair[0]] = r[pair[1]] = v;
      // keep the order black low ≤ black high ≤ white low ≤ white high
      if (drag < 2) {
        r[0] = Math.min(r[0], r[1]);
        if (r[1] > r[2]) r[1] = r[0] = Math.min(r[1], r[2]);
      } else {
        r[3] = Math.max(r[2], r[3]);
        if (r[2] < r[1]) r[2] = r[3] = Math.max(r[2], r[1]);
      }
      set(r);
      paint();
      apply();
    });
    cv.addEventListener("pointerup", () => (drag = -1));
    paint();
    return row(t(label), cv, num);
  };

  // ---------------------------------------------------------- panes
  const pane = h("div", { class: "pt-fxpane" });
  const title = (k: I18nKey) => h("h3", { class: "pt-fxtitle" }, t(k));
  const sub = (k: I18nKey) => h("h4", { class: "pt-fxsub" }, t(k));
  const showPane = () => {
    const c = cur;
    let kids: HTMLElement[] = [];
    switch (sel) {
      case "styles": {
        const grid = h("div", { class: "pt-stylegrid" });
        userStyles.forEach((st, i) => {
          const b = h("button", { class: "pt-stylebtn", title: st.name }, st.name);
          b.onclick = () => {
            Object.assign(cur, clone(fullFx(st.fx)));
            apply();
            renderList();
          };
          b.oncontextmenu = (e) => {
            e.preventDefault();
            userStyles.splice(i, 1);
            saveStyles();
            showPane();
          };
          grid.append(b);
        });
        kids = [
          title("ls.styles"),
          userStyles.length ? grid : h("p", { class: "pt-hint" }, t("ls.noStyles")),
          h("div", { class: "pt-pop-btns" }, h("button", {
            class: "btn btn-sm",
            onclick: () => {
              const name = prompt(t("ls.newStyle"), t("ls.styleN", { n: userStyles.length + 1 }));
              if (!name) return;
              userStyles.push({ name, fx: clone(cur) });
              saveStyles();
              showPane();
            },
          }, t("ls.newStyle"))),
          h("p", { class: "pt-hint pt-fxnote" }, t("ls.stylesHint")),
        ];
        break;
      }
      case "blend":
        kids = [
          title("ls.blending"),
          row(
            t("ls.blendMode"),
            select(BLENDS.map((b) => [b, t(BLEND_LABEL[b])]), blend, (v) => {
              blend = v as Blend;
              apply();
            }),
          ),
          slider("ls.opacity", Math.round(opacity * 100), 0, 100, "%", (v) => (opacity = v / 100)),
          slider("ls.fill", c.fill, 0, 100, "%", (v) => (c.fill = v)),
          h("p", { class: "pt-hint pt-fxnote" }, t("ls.fillHint")),
          sub("ls.advanced"),
          choice("ls.knockout", [["none", "ls.ko.none"], ["shallow", "ls.ko.shallow"], ["deep", "ls.ko.deep"]], knockout ?? "none", (v) => (knockout = v === "none" ? undefined : v)),
          checkbox("ls.interior", !!c.interior, (v) => (c.interior = v || undefined)),
          sub("ls.blendIf"),
          choice("ls.bifChannel", [["0", "ls.bif.gray"], ["1", "ls.bif.red"], ["2", "ls.bif.green"], ["3", "ls.bif.blue"]], String(bifCh) as "0", (v) => {
            bifCh = +v;
            showPane();
          }),
          rangeBar("ls.bifThis", () => bif.src[bifCh], (r) => (bif.src[bifCh] = r)),
          rangeBar("ls.bifUnder", () => bif.dst[bifCh], (r) => (bif.dst[bifCh] = r)),
          h("p", { class: "pt-hint pt-fxnote" }, t("ls.bifHint")),
        ];
        break;
      case "dropShadow":
      case "innerShadow": {
        const s = c[sel];
        kids = [
          title(FX_LABEL[sel]),
          sub("ls.structure"),
          blendSel(s.blend, (v) => (s.blend = v)),
          color("ls.color", s.color, (v) => (s.color = v)),
          slider("ls.opacity", s.opacity, 0, 100, "%", (v) => (s.opacity = v)),
          angle(s.angle, (v) => (s.angle = v)),
          slider("ls.distance", s.distance, 0, 300, "px", (v) => (s.distance = v)),
          slider(sel === "dropShadow" ? "ls.spread" : "ls.choke", s.spread, 0, 100, "%", (v) => (s.spread = v)),
          slider("ls.size", s.size, 0, 250, "px", (v) => (s.size = v)),
          contourSel("ls.contour", s.contour, (v) => (s.contour = v)),
        ];
        break;
      }
      case "outerGlow":
      case "innerGlow": {
        const s = c[sel];
        kids = [
          title(FX_LABEL[sel]),
          blendSel(s.blend, (v) => (s.blend = v)),
          color("ls.color", s.color, (v) => (s.color = v)),
          slider("ls.opacity", s.opacity, 0, 100, "%", (v) => (s.opacity = v)),
          slider(sel === "outerGlow" ? "ls.spread" : "ls.choke", s.spread, 0, 100, "%", (v) => (s.spread = v)),
          slider("ls.size", s.size, 0, 250, "px", (v) => (s.size = v)),
          contourSel("ls.contour", s.contour, (v) => (s.contour = v)),
        ];
        break;
      }
      case "stroke": {
        const s = c.stroke;
        kids = [
          title("ls.stroke"),
          slider("ls.size", s.size, 1, 250, "px", (v) => (s.size = v)),
          choice("ls.position", [["outside", "pt.strokeOutside"], ["inside", "pt.strokeInside"], ["center", "pt.strokeCenter"]], s.position, (v) => (s.position = v)),
          blendSel(s.blend, (v) => (s.blend = v)),
          slider("ls.opacity", s.opacity, 0, 100, "%", (v) => (s.opacity = v)),
          color("ls.color", s.color, (v) => (s.color = v)),
        ];
        break;
      }
      case "colorOverlay": {
        const s = c.colorOverlay;
        kids = [title("ls.colorOverlay"), blendSel(s.blend, (v) => (s.blend = v)), color("ls.color", s.color, (v) => (s.color = v)), slider("ls.opacity", s.opacity, 0, 100, "%", (v) => (s.opacity = v))];
        break;
      }
      case "gradientOverlay": {
        const s = c.gradientOverlay;
        kids = [
          title("ls.gradientOverlay"),
          blendSel(s.blend, (v) => (s.blend = v)),
          slider("ls.opacity", s.opacity, 0, 100, "%", (v) => (s.opacity = v)),
          row(t("ls.gradient"), gradEditor(s.grad ?? grad2(s.from, s.to), (g) => {
            s.grad = g;
            apply();
          })),
          checkbox("pt.opt.reverse", s.reverse, (v) => (s.reverse = v)),
          choice("ls.style", [["linear", "pt.grad.linear"], ["radial", "pt.grad.radial"]], s.style, (v) => (s.style = v)),
          angle(s.angle, (v) => (s.angle = v)),
          slider("ls.scale", s.scale, 10, 150, "%", (v) => (s.scale = v)),
        ];
        break;
      }
      case "satin": {
        const s = c.satin;
        kids = [
          title("ls.satin"),
          blendSel(s.blend, (v) => (s.blend = v)),
          color("ls.color", s.color, (v) => (s.color = v)),
          slider("ls.opacity", s.opacity, 0, 100, "%", (v) => (s.opacity = v)),
          angle(s.angle, (v) => (s.angle = v)),
          slider("ls.distance", s.distance, 1, 250, "px", (v) => (s.distance = v)),
          slider("ls.size", s.size, 0, 250, "px", (v) => (s.size = v)),
          contourSel("ls.contour", s.contour, (v) => (s.contour = v)),
          checkbox("ls.invert", s.invert, (v) => (s.invert = v)),
        ];
        break;
      }
      case "patternOverlay": {
        const s = c.patternOverlay;
        if (!s.pattern && fxPatterns.size) s.pattern = [...fxPatterns.keys()][0];
        const pats = h(
          "div",
          { class: "pt-pats" },
          ...[...fxPatterns].map(([pid, pc]) => {
            const b = h("button", { class: `pt-pat${pid === s.pattern ? " on" : ""}` });
            b.style.backgroundImage = `url(${pc.toDataURL()})`;
            b.addEventListener("click", () => {
              s.pattern = pid;
              apply();
              showPane();
            });
            return b;
          }),
        );
        kids = [
          title("ls.patternOverlay"),
          blendSel(s.blend, (v) => (s.blend = v)),
          slider("ls.opacity", s.opacity, 0, 100, "%", (v) => (s.opacity = v)),
          row(t("pt.fill.pattern"), fxPatterns.size ? pats : h("span", { class: "pt-hint" }, t("pt.noPatterns"))),
          slider("ls.scale", s.scale, 1, 1000, "%", (v) => (s.scale = v)),
        ];
        break;
      }
      case "bevel": {
        const s = c.bevel;
        kids = [
          title("ls.bevel"),
          sub("ls.structure"),
          choice("ls.style", [["inner", "ls.bevelInner"], ["outer", "ls.bevelOuter"], ["emboss", "ls.emboss"], ["pillow", "ls.pillow"]], s.style, (v) => (s.style = v)),
          slider("ls.depth", s.depth, 1, 1000, "%", (v) => (s.depth = v)),
          choice("ls.direction", [["up", "ls.up"], ["down", "ls.down"]], s.up ? "up" : "down", (v) => (s.up = v === "up")),
          slider("ls.size", s.size, 0, 250, "px", (v) => (s.size = v)),
          contourSel("ls.contour", s.contour, (v) => (s.contour = v)),
          contourSel("ls.gloss", s.gloss, (v) => (s.gloss = v)),
          slider("ls.soften", s.soften, 0, 16, "px", (v) => (s.soften = v)),
          sub("ls.shading"),
          angle(s.angle, (v) => (s.angle = v)),
          slider("ls.altitude", s.altitude, 0, 90, "°", (v) => (s.altitude = v)),
          color("ls.highlight", s.highlight, (v) => (s.highlight = v)),
          slider("ls.opacity", s.highlightOpacity, 0, 100, "%", (v) => (s.highlightOpacity = v)),
          color("ls.shadow", s.shadow, (v) => (s.shadow = v)),
          slider("ls.opacity", s.shadowOpacity, 0, 100, "%", (v) => (s.shadowOpacity = v)),
        ];
        break;
      }
    }
    pane.replaceChildren(...kids);
    renderList();
  };

  // ---------------------------------------------------------- list
  const list = h("div", { class: "pt-fxlist" });
  const renderList = () => {
    list.replaceChildren(
      h("button", { class: `pt-fxitem pt-fxblend${sel === "styles" ? " on" : ""}`, onclick: () => ((sel = "styles"), showPane()) }, t("ls.styles")),
      h("button", { class: `pt-fxitem pt-fxblend${sel === "blend" ? " on" : ""}`, onclick: () => ((sel = "blend"), showPane()) }, t("ls.blending")),
      ...FX_KEYS.map((k) => {
        const c = h("input", { type: "checkbox", class: "chk", checked: cur[k].on, "aria-label": t(FX_LABEL[k]) }) as HTMLInputElement;
        c.addEventListener("click", (e) => e.stopPropagation());
        c.addEventListener("change", () => {
          cur[k].on = c.checked;
          if (c.checked) sel = k;
          apply();
          showPane();
        });
        return h(
          "div",
          {
            class: `pt-fxitem${sel === k ? " on" : ""}`,
            onclick: () => {
              sel = k;
              if (!cur[k].on) {
                cur[k].on = true;
                apply();
              }
              showPane();
            },
          },
          c,
          h("span", {}, t(FX_LABEL[k])),
        );
      }),
    );
  };

  let finished = false;
  const restore = () => d.setProps(id, { ...orig }, false);
  const dl = dialog(t("ls.title"), h("div", { class: "pt-fxdlg" }, list, pane), [
    h(
      "button",
      {
        class: "btn",
        onclick: () => {
          const def = clone(fullFx(undefined));
          for (const k of FX_KEYS) def[k].on = cur[k].on;
          Object.assign(cur, def);
          apply();
          showPane();
        },
      },
      t("ls.resetDefaults"),
    ),
    h("span", { style: "flex:1" }),
    h("button", { class: "btn", onclick: () => dl.close() }, t("dlg.cancel")),
    h(
      "button",
      {
        class: "btn primary",
        onclick: () => {
          finished = true;
          cancelAnimationFrame(raf);
          restore();
          // one undo step for the whole dialog
          d.setProps(id, { fx: hasFx(cur) ? clone(cur) : undefined, ...props() });
          dl.close();
        },
      },
      t("dlg.ok"),
    ),
  ], () => {
    cancelAnimationFrame(raf);
    if (!finished) restore();
    redraw();
    done();
  });
  dl.el.classList.add("pt-fxdialog");
  dragByHeader(dl.el);
  showPane();
  apply();
}

/** The dialog moves when its title bar is dragged (so the picture under it can be seen). */
export function dragByHeader(el: HTMLDialogElement) {
  const head = el.querySelector("header");
  if (!head) return;
  head.style.cursor = "move";
  head.addEventListener("pointerdown", (e) => {
    if ((e.target as HTMLElement).closest("button")) return;
    const r = el.getBoundingClientRect();
    const dx = e.clientX - r.left,
      dy = e.clientY - r.top;
    head.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      el.style.margin = "0";
      el.style.left = `${Math.max(0, Math.min(innerWidth - 80, ev.clientX - dx))}px`;
      el.style.top = `${Math.max(0, Math.min(innerHeight - 40, ev.clientY - dy))}px`;
    };
    const up = () => {
      head.removeEventListener("pointermove", move);
      head.removeEventListener("pointerup", up);
    };
    head.addEventListener("pointermove", move);
    head.addEventListener("pointerup", up);
  });
}
