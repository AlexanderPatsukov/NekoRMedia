// "How will it look on YouTube?": every thumbnail variant rendered by the exporter and shown at the sizes people
// actually see (home grid, search, the suggested-videos column, phone feed) on a light or dark page, with the
// duration badge on top. Several variants side by side make the A/B comparison.
import { api, fileUrl } from "./backend";
import { exportProject, rasterize, status } from "./dialogs";
import { getLang, t } from "./i18n";
import type { Project } from "./model";
import { S, rootProject } from "./store";
import { dialog, h, select, toast } from "./ui";

/** [label key, thumbnail width in css px, layout] */
const SIZES: [string, number, "grid" | "row"][] = [
  ["tp.home", 320, "grid"],
  ["tp.phone", 240, "grid"],
  ["tp.search", 246, "row"],
  ["tp.side", 168, "row"],
];

/** Renders each thumbnail document to a JPEG in the cache dir (exactly what export produces). */
async function renderAll(docs: Project[]): Promise<string[]> {
  const dir = status?.cacheDir;
  if (!dir) throw new Error("cache dir unavailable");
  const stamp = Date.now();
  return Promise.all(
    docs.map(async (d, i) => {
      const out = `${dir}\\thumbprev_${stamp}_${i}.jpg`;
      await api.renderStill({ project: exportProject(d), time: 0, output: out, rasters: rasterize(d) });
      return fileUrl(out);
    }),
  );
}

export async function thumbPreviewDialog() {
  const root = rootProject();
  const docs = (root.thumbs ?? []).map((d, i) => (i === S.thumbIdx && S.mode === "thumb" ? S.project : d));
  if (!docs.length) return;
  const ru = getLang() === "ru";
  let urls: string[];
  try {
    urls = await renderAll(docs);
  } catch (e) {
    toast(String(e), "error");
    return;
  }
  let dark = true;
  let squint = false;
  let title = root.name && root.name !== "Untitled" ? root.name : ru ? "Название вашего видео, которое может быть длинным" : "Your video title that might run a little long";
  const stage = h("div", { class: "tp-stage" });
  const letters = "ABCDEFGH";
  const card = (url: string, i: number, w: number, layout: "grid" | "row") => {
    const img = h("div", { class: "tp-img", style: `width:${w}px;height:${Math.round((w * 9) / 16)}px` }, h("img", { src: url, alt: "" }), h("span", { class: "tp-dur" }, "12:34"));
    const meta = h(
      "div",
      { class: "tp-meta" },
      h("div", { class: "tp-title" }, title),
      h("div", { class: "tp-sub" }, ru ? "Ваш канал" : "Your channel"),
      h("div", { class: "tp-sub" }, ru ? "12 тыс. просмотров · 2 часа назад" : "12K views · 2 hours ago"),
    );
    const tag = docs.length > 1 ? h("span", { class: "tp-tag" }, letters[i] ?? String(i + 1)) : null;
    return layout === "grid"
      ? h("div", { class: "tp-card", style: `width:${w}px` }, img, h("div", { class: "tp-row" }, h("span", { class: "tp-avatar" }), meta), tag)
      : h("div", { class: "tp-card tp-card-row" }, img, meta, tag);
  };
  const draw = () => {
    stage.className = `tp-stage ${dark ? "tp-dark" : "tp-light"}${squint ? " tp-squint" : ""}`;
    stage.replaceChildren(
      ...SIZES.map(([key, w, layout]) =>
        h("section", { class: "tp-sec" }, h("h4", {}, t(key as "tp.home")), h("div", { class: `tp-list tp-${layout}` }, ...urls.map((u, i) => card(u, i, w, layout)))),
      ),
    );
  };
  const titleIn = h("input", { class: "inp", value: title, style: "flex:1" }) as HTMLInputElement;
  titleIn.addEventListener("input", () => {
    title = titleIn.value;
    draw();
  });
  titleIn.addEventListener("keydown", (e) => e.stopPropagation());
  const squintBox = h("input", { type: "checkbox", class: "chk" }) as HTMLInputElement;
  squintBox.addEventListener("change", () => {
    squint = squintBox.checked;
    draw();
  });
  const controls = h(
    "div",
    { class: "tp-controls" },
    select(
      [
        ["dark", t("tp.dark")],
        ["light", t("tp.light")],
      ],
      "dark",
      (v) => {
        dark = v === "dark";
        draw();
      },
    ),
    titleIn,
    h("label", { class: "check-line", title: t("tp.squintHint") }, squintBox, t("tp.squint")),
  );
  const hint = h("p", { class: "keys-note", style: "margin:0" }, docs.length > 1 ? t("tp.abHint") : t("tp.hint"));
  draw();
  const d = dialog(t("tp.title"), h("div", { class: "form tp-form" }, controls, hint, stage), [h("button", { class: "btn primary", onclick: () => d.close() }, t("dlg.ok"))]);
  d.el.classList.add("dlg-wide", "dlg-xwide");
}
