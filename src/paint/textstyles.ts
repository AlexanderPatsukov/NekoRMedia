// Window → Paragraph Styles / Character Styles: named sets of text settings kept with the document.
// A character style applies to the selected characters while typing (or to the whole text layer);
// a paragraph style sets the layer's paragraph settings. Styles are made from the current settings.
import { t } from "../i18n";
import { askName, h, icon, iconButton, toast } from "../ui";
import type { PaintDoc, TextPreset } from "./doc";
import type { TextStyle } from "./text";

export interface TextHost {
  doc: () => PaintDoc | null;
  changed: () => void;
  /** the options bar's text settings */
  now: () => TextStyle;
  /** sets these settings (as the options bar would: on the selection while typing, else on the text layer) */
  apply: (st: Partial<TextStyle>) => void;
}

export const CHAR_STYLE_KEYS: (keyof TextStyle)[] = ["font", "size", "weight", "italic", "underline", "strike", "caps", "color", "tracking", "smallCaps", "baseline", "script", "outline", "outlineColor", "features", "axes"];
export const PARA_STYLE_KEYS: (keyof TextStyle)[] = ["align", "leading", "indentLeft", "indentRight", "spaceBefore", "spaceAfter", "hyphenate", "vertical", "hscale", "vscale"];

let panel: HTMLElement | null = null;
let host: TextHost | null = null;

const pick = (s: TextStyle, keys: (keyof TextStyle)[]): Partial<TextStyle> => Object.fromEntries(keys.map((k) => [k, s[k]])) as Partial<TextStyle>;

export function textStylesPanel(hst: TextHost) {
  host = hst;
  if (panel) {
    panel.remove();
    panel = null;
    return;
  }
  panel = h("div", { class: "pt-comps pt-tstyles" });
  document.body.append(panel);
  refreshTextStyles();
}

export function refreshTextStyles() {
  if (!panel || !host) return;
  const d = host.doc();
  const list = d?.textStyles ?? [];
  const section = (kind: "char" | "para") => {
    const items = list.filter((x) => x.kind === kind);
    const add = () => {
      if (!d) return;
      void askName(t(kind === "char" ? "ts.newChar" : "ts.newPara"), t(kind === "char" ? "ts.charN" : "ts.paraN", { n: items.length + 1 }), t("dlg.ok"), t("dlg.cancel")).then((name) => {
        if (!name) return;
        d.push(t(kind === "char" ? "ts.newChar" : "ts.newPara"));
        d.textStyles = [...d.textStyles, { id: `ts${Date.now().toString(36)}`, name, kind, st: pick(host!.now(), kind === "char" ? CHAR_STYLE_KEYS : PARA_STYLE_KEYS) }];
        d.touch();
        refreshTextStyles();
      });
    };
    return h(
      "div",
      {},
      h("div", { class: "pt-pop-h pt-tshead" }, h("span", {}, t(kind === "char" ? "ts.char" : "ts.para")), iconButton("plus", t(kind === "char" ? "ts.newChar" : "ts.newPara"), add)),
      h(
        "div",
        { class: "pt-complist" },
        ...(items.length
          ? items.map((x) =>
              h(
                "div",
                {
                  class: "pt-comprow pt-tsrow",
                  title: t("ts.applyTip"),
                  onclick: () => {
                    host!.apply(x.st);
                    toast(t("ts.applied", { name: x.name }));
                  },
                },
                h("span", { class: "pt-compname", style: kind === "char" && x.st.font ? `font-family:"${x.st.font}"` : "" }, x.name),
                iconButton("redo", t("ts.redefine"), (e: MouseEvent) => {
                  e.stopPropagation();
                  d!.push(t("ts.redefine"));
                  d!.textStyles = d!.textStyles.map((y) => (y.id === x.id ? { ...y, st: pick(host!.now(), kind === "char" ? CHAR_STYLE_KEYS : PARA_STYLE_KEYS) } : y));
                  d!.touch();
                  refreshTextStyles();
                }),
                iconButton("trash", t("ts.delete"), (e: MouseEvent) => {
                  e.stopPropagation();
                  d!.push(t("ts.delete"));
                  d!.textStyles = d!.textStyles.filter((y) => y.id !== x.id);
                  d!.touch();
                  refreshTextStyles();
                }),
              ),
            )
          : [h("div", { class: "pt-hint" }, t("ts.empty"))]),
      ),
    );
  };
  panel.replaceChildren(
    h("header", { class: "pt-pop-h pt-tshead" }, h("span", {}, t("ts.title")), iconButton("x", t("dlg.close"), () => textStylesPanel(host!))),
    ...(d ? [section("para"), section("char")] : [h("div", { class: "pt-hint" }, t("ts.noDoc"))]),
  );
  void icon;
}

export type { TextPreset };
