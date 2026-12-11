// "Does the export look like the monitor?": renders the current frame with the exporter and compares it with the
// monitor pixel by pixel. The two renderers are separate implementations (WebGL and Rust), so this is the check to
// run when a look depends on an effect, a LUT or a blend mode.
import { api, fileUrl } from "./backend";
import { exportProject, rasterize, status } from "./dialogs";
import { t } from "./i18n";
import { monitorFrame } from "./monitor";
import { S } from "./store";
import { dialog, h, toast } from "./ui";

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((res, rej) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => res(img);
    img.onerror = () => rej(new Error("could not load the rendered frame"));
    img.src = url;
  });
}

export interface ParityResult {
  mean: number;
  /** share of pixels whose largest channel difference is above 24 (of 255) */
  off: number;
  max: number;
}

export function compare(a: ImageData, b: ImageData, heat: ImageData): ParityResult {
  let sum = 0,
    off = 0,
    max = 0;
  const n = a.width * a.height;
  for (let i = 0; i < n * 4; i += 4) {
    const d = Math.max(Math.abs(a.data[i] - b.data[i]), Math.abs(a.data[i + 1] - b.data[i + 1]), Math.abs(a.data[i + 2] - b.data[i + 2]));
    sum += d;
    if (d > 24) off++;
    if (d > max) max = d;
    const v = Math.min(255, d * 4);
    heat.data[i] = v;
    heat.data[i + 1] = v > 96 ? v - 96 : 0;
    heat.data[i + 2] = 0;
    heat.data[i + 3] = 255;
  }
  return { mean: sum / n, off: off / n, max };
}

export async function parityCheck(): Promise<ParityResult | null> {
  const mon = monitorFrame(480);
  if (!mon || !status?.cacheDir) return null;
  const w = mon.width,
    hh = mon.height;
  const out = `${status.cacheDir}\parity_${Date.now()}.png`;
  try {
    await api.renderStill({ project: exportProject(S.project), time: S.time, output: out, rasters: rasterize(S.project) });
  } catch (e) {
    toast(String(e), "error");
    return null;
  }
  const img = await loadImage(fileUrl(out));
  const exp = document.createElement("canvas");
  exp.width = w;
  exp.height = hh;
  const ectx = exp.getContext("2d", { willReadFrequently: true })!;
  ectx.drawImage(img, 0, 0, w, hh);
  const heat = document.createElement("canvas");
  heat.width = w;
  heat.height = hh;
  const hctx = heat.getContext("2d")!;
  const hd = hctx.createImageData(w, hh);
  const r = compare(mon.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, w, hh), ectx.getImageData(0, 0, w, hh), hd);
  hctx.putImageData(hd, 0, 0);
  api.removeFile(out).catch(() => {});
  const good = r.mean < 4 && r.off < 0.02;
  const fig = (cv: HTMLCanvasElement, label: string) => {
    cv.className = "par-img";
    return h("figure", { class: "par-fig" }, cv, h("figcaption", {}, label));
  };
  const verdict = h("div", { class: good ? "ok-text" : "err-text" }, good ? t("par.ok") : t("par.bad"));
  const stats = h("div", { class: "exp-summary" }, t("par.stats", { mean: r.mean.toFixed(2), off: (r.off * 100).toFixed(1), max: r.max }));
  const d = dialog(t("par.title"), h("div", { class: "form" }, h("p", { class: "keys-note", style: "margin:0" }, t("par.hint")), h("div", { class: "par-row" }, fig(mon, t("par.monitor")), fig(exp, t("par.export")), fig(heat, t("par.diff"))), verdict, stats), [
    h("button", { class: "btn primary", onclick: () => d.close() }, t("dlg.close")),
  ]);
  d.el.classList.add("dlg-wide");
  return r;
}
