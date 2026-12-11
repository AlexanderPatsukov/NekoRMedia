// Edit → Content-Aware Fill…: Photoshop's content-aware fill workspace. On the left, the picture with the sampling
// area in green (auto, a rectangle, or painted: drag to add, Alt-drag to take away); on the right, a live preview of
// the fill. The panel holds the sampling area, the source (this layer or all layers), the fill's adaptation (colour,
// rotation, scale, mirror) and where the result goes (this layer, a new layer with just the fill, a duplicate layer).
// The fill itself runs in the background (retouch.ts healAsync), so painting and settings stay live.
import { t, type I18nKey } from "../i18n";
import { h, select, toast } from "../ui";
import { slider } from "./adjust";
import { canvas, ctx2d } from "./doc";
import type { HealAdapt } from "./healcore";
import { dilate, healMargin, type HealOpts } from "./retouch";
import { workspace } from "./warps";

type Rect = [number, number, number, number];
export type CafOutput = "current" | "new" | "duplicate";

export interface CafHost {
  /** the active layer (or mask / channel) */
  src: HTMLCanvasElement;
  /** what is visible, the document's size */
  visible: () => HTMLCanvasElement;
  /** false for a mask or channel: they heal from themselves */
  canSampleAll: boolean;
  hole: HTMLCanvasElement;
  bounds: Rect;
  /** the fill in the background */
  run: (o: HealOpts, progress: (f: number) => void, signal: AbortSignal) => Promise<HTMLCanvasElement | null>;
  /** the editor's progress window, for a fill that was not previewed yet */
  progress: <T>(title: string, run: (progress: (f: number) => void, signal: AbortSignal) => Promise<T>) => Promise<T | undefined>;
  onOk: (out: HTMLCanvasElement, to: CafOutput) => void;
}

const COLOR: Record<string, number> = { none: 0, default: 12, high: 30, veryHigh: 60 };
const ROTATE: Record<string, number> = { none: 0, low: 15, medium: 45, high: 90, full: 180 };
/** the settings, kept between openings */
const S = {
  area: "auto" as "auto" | "rect" | "custom",
  overlay: true,
  brush: 60,
  sampleAll: false,
  color: "default",
  rotate: "none",
  scale: false,
  mirror: false,
  out: "new" as CafOutput,
  view: "near" as "near" | "all",
};

const check = (label: I18nKey, on: boolean, set: (v: boolean) => void) => {
  const c = h("input", { type: "checkbox", class: "chk", checked: on }) as HTMLInputElement;
  c.addEventListener("change", () => set(c.checked));
  return h("label", { class: "check-line" }, c, h("span", {}, t(label)));
};
const field = (label: I18nKey, control: HTMLElement) => h("label", { class: "field" }, h("span", { class: "flabel" }, t(label)), control);

export function contentFillWorkspace(o: CafHost) {
  const W = o.src.width,
    H = o.src.height;
  const [bx, by, bw, bh] = o.bounds;
  const M = healMargin(bw, bh);
  const snap = o.visible();

  // ---- sampling areas (alpha > 0 = patches may come from here), the document's size
  const autoArea = (() => {
    // the hole grown by the margin: a band that follows the selection's shape
    const pad = M + 2;
    const tmp = canvas(bw + pad * 2, bh + pad * 2, false);
    ctx2d(tmp).drawImage(o.hole, -(bx - pad), -(by - pad));
    const grown = dilate(tmp, M);
    const c = canvas(W, H, false);
    ctx2d(c).drawImage(grown, bx - pad, by - pad);
    return c;
  })();
  const rectArea = (() => {
    const c = canvas(W, H, false);
    const x = ctx2d(c);
    x.fillStyle = "#fff";
    x.fillRect(bx - M, by - M, bw + 2 * M, bh + 2 * M);
    return c;
  })();
  let custom: HTMLCanvasElement | null = null;
  const area = () => (S.area === "custom" && custom ? custom : S.area === "rect" ? rectArea : autoArea);

  // ---- what the view shows: around the selection, or the whole picture
  const viewRect = (): Rect => {
    if (S.view === "all") return [0, 0, W, H];
    const e = Math.round(Math.max(M * 1.6, Math.max(bw, bh) * 0.6));
    const x0 = Math.max(0, bx - e),
      y0 = Math.max(0, by - e);
    return [x0, y0, Math.min(W, bx + bw + e) - x0, Math.min(H, by + bh + e) - y0];
  };
  // the sampling area and the hole, tinted, cut to the view
  let tint: HTMLCanvasElement | null = null;
  let holeTint: HTMLCanvasElement | null = null;
  const retint = () => {
    const [vx, vy, vw, vh] = viewRect();
    tint = canvas(vw, vh, false);
    const x = ctx2d(tint);
    x.drawImage(area(), -vx, -vy);
    x.globalCompositeOperation = "destination-out";
    x.drawImage(o.hole, -vx, -vy);
    x.globalCompositeOperation = "source-in";
    x.fillStyle = "rgba(40, 210, 90, 0.42)";
    x.fillRect(0, 0, vw, vh);
    holeTint = canvas(vw, vh, false);
    const y = ctx2d(holeTint);
    y.drawImage(o.hole, -vx, -vy);
    y.globalCompositeOperation = "source-in";
    y.fillStyle = "rgba(255, 70, 70, 0.35)";
    y.fillRect(0, 0, vw, vh);
  };
  retint();

  // the workspace's canvas (known from its first paint, which comes before `workspace` returns)
  let viewEl: HTMLCanvasElement | null = null;
  const rectOf = () => viewEl?.getBoundingClientRect() ?? new DOMRect(0, 0, 1, 1);

  // ---- layout: the two pictures side by side or one above the other, whichever shows them bigger
  const layout = () => {
    const r = rectOf();
    const [, , vw, vh] = viewRect();
    const gap = 16,
      top = 22,
      pad = 12;
    const fit = (side: boolean) => {
      const pw = side ? (r.width - gap - pad * 2) / 2 : r.width - pad * 2,
        ph = side ? r.height - top - pad : (r.height - gap - top * 2 - pad) / 2;
      return { pw, ph, k: Math.min(pw / vw, ph / vh) };
    };
    const across = fit(true),
      stacked = fit(false);
    const side = across.k >= stacked.k;
    const { pw, ph } = side ? across : stacked;
    const k = Math.max(0.01, side ? across.k : stacked.k);
    const w = vw * k,
      hh = vh * k;
    const a: [number, number] = side ? [pad + (pw - w) / 2, top + (ph - hh) / 2] : [(r.width - w) / 2, top + (ph - hh) / 2];
    const b: [number, number] = side ? [pad + pw + gap + (pw - w) / 2, a[1]] : [a[0], top * 2 + ph + gap + (ph - hh) / 2];
    return { k, w, hh, a, b };
  };
  /** screen (client) → document point, when over the left picture */
  const toDoc = (cx: number, cy: number): [number, number] | null => {
    const r = rectOf();
    const L = layout();
    const x = cx - r.left - L.a[0],
      y = cy - r.top - L.a[1];
    if (x < -20 || y < -20 || x > L.w + 20 || y > L.hh + 20) return null;
    const [vx, vy] = viewRect();
    return [vx + x / L.k, vy + y / L.k];
  };

  // ---- the preview
  let result: HTMLCanvasElement | null = null;
  /** the result matches the settings */
  let fresh = false;
  let job: AbortController | null = null;
  let timer = 0;
  let pct = -1;
  const statusEl = h("p", { class: "pt-hint caf-status" });
  const setStatus = () => {
    statusEl.textContent = pct >= 0 ? `${t("caf.updating")} ${Math.round(pct * 100)}%` : fresh ? (result ? t("caf.ready") : t("caf.empty")) : "";
  };
  const adapt = (): HealAdapt => ({ color: COLOR[S.color] ?? 0, rotate: ROTATE[S.rotate] ?? 0, scale: S.scale, mirror: S.mirror });
  const opts = (): HealOpts => ({ sample: o.canSampleAll ? () => snap : undefined, sampleAll: S.sampleAll && o.canSampleAll, allow: area(), adapt: adapt() });
  const update = (delay = 250) => {
    clearTimeout(timer);
    fresh = false;
    job?.abort();
    job = null;
    pct = 0;
    setStatus();
    // the old preview shows dimmed until the new one is in
    sp.repaint();
    timer = window.setTimeout(go, delay);
  };
  const go = async () => {
    const my = (job = new AbortController());
    pct = 0;
    setStatus();
    try {
      const r = await o.run(opts(), (f) => {
        if (job !== my) return;
        pct = f;
        setStatus();
      }, my.signal);
      if (job !== my) return;
      result = r;
      fresh = true;
    } catch (e) {
      if (my.signal.aborted) return;
      toast(String(e), "error");
    }
    if (job !== my) return;
    job = null;
    pct = -1;
    setStatus();
    sp.repaint();
  };

  // ---- painting the sampling area
  let hover: [number, number] | null = null;
  let last: [number, number] | null = null;
  let erase = false;
  const paint = (p: [number, number]) => {
    if (!custom) {
      // painting starts from the area shown
      const c = canvas(W, H, false);
      ctx2d(c).drawImage(area(), 0, 0);
      custom = c;
    }
    if (S.area !== "custom") {
      S.area = "custom";
      areaSel.value = "custom";
    }
    const x = ctx2d(custom);
    x.globalCompositeOperation = erase ? "destination-out" : "source-over";
    x.strokeStyle = x.fillStyle = "#fff";
    x.lineCap = "round";
    x.lineWidth = S.brush;
    x.beginPath();
    if (last) {
      x.moveTo(last[0], last[1]);
      x.lineTo(p[0], p[1]);
      x.stroke();
    } else {
      x.arc(p[0], p[1], S.brush / 2, 0, Math.PI * 2);
      x.fill();
    }
    x.globalCompositeOperation = "source-over";
    last = p;
    retint();
    sp.repaint();
  };

  // ---- the panel
  const areaSel = select([["auto", t("caf.auto")], ["rect", t("caf.rect")], ["custom", t("caf.custom")]], S.area, (v) => {
    S.area = v as typeof S.area;
    retint();
    sp.repaint();
    update();
  });
  const panel = h(
    "div",
    { class: "wp-panel caf-panel" },
    h("div", { class: "pt-bsec" }, t("caf.sampling")),
    field("caf.areaMode", areaSel),
    check("caf.overlay", S.overlay, (v) => ((S.overlay = v), sp.repaint())),
    slider(t("caf.brush"), S.brush, 2, 600, (v) => ((S.brush = v), sp.repaint())),
    h("p", { class: "pt-hint" }, t("caf.brushHint")),
    h(
      "button",
      {
        class: "btn btn-sm",
        onclick: () => {
          custom = null;
          S.area = "auto";
          areaSel.value = "auto";
          retint();
          sp.repaint();
          update();
        },
      },
      t("caf.resetArea"),
    ),
    o.canSampleAll ? field("caf.sample", select([["layer", t("caf.sampleLayer")], ["all", t("pt.opt.sampleAll")]], S.sampleAll ? "all" : "layer", (v) => ((S.sampleAll = v === "all"), update()))) : null,
    h("div", { class: "pt-bsec" }, t("caf.fill")),
    field("caf.color", select([["none", t("caf.none")], ["default", t("caf.default")], ["high", t("caf.high")], ["veryHigh", t("caf.veryHigh")]], S.color, (v) => ((S.color = v), update()))),
    field("caf.rotate", select([["none", t("caf.none")], ["low", t("caf.low")], ["medium", t("caf.medium")], ["high", t("caf.high")], ["full", t("caf.full")]], S.rotate, (v) => ((S.rotate = v), update()))),
    check("caf.scale", S.scale, (v) => ((S.scale = v), update())),
    check("caf.mirror", S.mirror, (v) => ((S.mirror = v), update())),
    h("div", { class: "pt-bsec" }, t("caf.output")),
    field("caf.outputTo", select(o.canSampleAll ? [["current", t("caf.outCurrent")], ["new", t("caf.outNew")], ["duplicate", t("caf.outDup")]] : [["current", t("caf.outCurrent")]], o.canSampleAll ? S.out : "current", (v) => (S.out = v as CafOutput))),
    field("caf.view", select([["near", t("caf.viewNear")], ["all", t("caf.viewAll")]], S.view, (v) => ((S.view = v as typeof S.view), retint(), sp.repaint()))),
    statusEl,
  );

  const sp = workspace(t("caf.title"), 1, 1, panel, (g, s) => {
    viewEl = s.view;
    const L = layout();
    const [vx, vy, vw, vh] = viewRect();
    g.font = "12px system-ui, sans-serif";
    g.fillStyle = "#aaa";
    g.fillText(t("caf.sampling"), L.a[0], L.a[1] - 7);
    g.fillText(t("caf.preview"), L.b[0], L.b[1] - 7);
    // left: the picture, the sampling area and the hole
    g.drawImage(snap, vx, vy, vw, vh, L.a[0], L.a[1], L.w, L.hh);
    if (S.overlay && tint) g.drawImage(tint, L.a[0], L.a[1], L.w, L.hh);
    if (holeTint) g.drawImage(holeTint, L.a[0], L.a[1], L.w, L.hh);
    // right: the picture with the fill
    g.drawImage(snap, vx, vy, vw, vh, L.b[0], L.b[1], L.w, L.hh);
    if (result) {
      const only = canvas(vw, vh, false);
      const x = ctx2d(only);
      x.drawImage(result, -vx, -vy);
      x.globalCompositeOperation = "destination-in";
      x.drawImage(o.hole, -vx, -vy);
      if (!fresh) g.globalAlpha = 0.5;
      g.drawImage(only, L.b[0], L.b[1], L.w, L.hh);
      g.globalAlpha = 1;
    }
    g.strokeStyle = "rgba(255,255,255,0.25)";
    g.strokeRect(L.a[0] - 0.5, L.a[1] - 0.5, L.w + 1, L.hh + 1);
    g.strokeRect(L.b[0] - 0.5, L.b[1] - 0.5, L.w + 1, L.hh + 1);
    // the brush
    if (hover) {
      const r = rectOf();
      g.beginPath();
      g.arc(hover[0] - r.left, hover[1] - r.top, Math.max(2, (S.brush / 2) * L.k), 0, Math.PI * 2);
      g.strokeStyle = "#000";
      g.lineWidth = 3;
      g.stroke();
      g.strokeStyle = erase ? "#ff8080" : "#fff";
      g.lineWidth = 1.2;
      g.stroke();
    }
  }, (ok) => {
    clearTimeout(timer);
    const running = job;
    job = null;
    running?.abort();
    if (!ok) return;
    if (fresh) {
      if (result) o.onOk(result, S.out);
      else toast(t("caf.empty"), "error");
      return;
    }
    // not previewed yet: filled now, behind the progress window
    const settings = opts();
    void o.progress(t("pt.filling"), (p, s) => o.run(settings, p, s)).then(
      (r) => {
        if (r === undefined) return;
        if (r) o.onOk(r, S.out);
        else toast(t("caf.empty"), "error");
      },
      (e) => toast(String(e), "error"),
    );
  });

  const v = sp.view;
  v.addEventListener("pointerdown", (e) => {
    const p = toDoc(e.clientX, e.clientY);
    if (!p || e.button !== 0) return;
    erase = e.altKey;
    try {
      v.setPointerCapture(e.pointerId);
    } catch {}
    last = null;
    paint(p);
  });
  v.addEventListener("pointermove", (e) => {
    erase = e.altKey;
    const p = toDoc(e.clientX, e.clientY);
    hover = p ? [e.clientX, e.clientY] : null;
    if (last && p) paint(p);
    else sp.repaint();
  });
  const up = () => {
    if (!last) return;
    last = null;
    update(150);
  };
  v.addEventListener("pointerup", up);
  v.addEventListener("pointercancel", up);
  v.addEventListener("pointerleave", () => ((hover = null), sp.repaint()));

  setStatus();
  update(0);
}
