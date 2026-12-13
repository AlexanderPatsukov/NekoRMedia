// Filter → Liquify: push, twirl, pucker and bloat the picture with a brush, freeze parts of it, and reconstruct.
// A displacement field (where each pixel takes its colour from) is edited by the brush. On the graphics card the field,
// the frozen mask and the picture stay there: a dab is one small shader pass, and the view is drawn at screen size
// straight from the field, so big pictures stay smooth. Without the card, the CPU edits the field and re-samples the
// picture around the brush only.
import { t, type I18nKey } from "../i18n";
import { h, icon, type IconName } from "../ui";
import { canvas, ctx2d, isDeep, readPx, writePx, type Px } from "./doc";
import { slider } from "./adjust";
import { gpuLiquify } from "./gpu";
import { toast } from "../ui";

export type LqTool = "warp" | "reconstruct" | "smooth" | "twirlCw" | "twirlCcw" | "pucker" | "bloat" | "pushLeft" | "freeze" | "thaw";
const LQ_TOOLS: [LqTool, IconName, I18nKey, string][] = [
  ["warp", "fingerprint", "lq.warp", "W"],
  ["reconstruct", "reset", "lq.reconstruct", "R"],
  ["smooth", "droplets", "lq.smooth", "E"],
  ["twirlCw", "rotateCw", "lq.twirlCw", "C"],
  ["twirlCcw", "reset", "lq.twirlCcw", "X"],
  ["pucker", "scaling", "lq.pucker", "S"],
  ["bloat", "circle", "lq.bloat", "B"],
  ["pushLeft", "arrowUp", "lq.pushLeft", "O"],
  ["freeze", "lock", "lq.freeze", "F"],
  ["thaw", "unlock", "lq.thaw", "D"],
];

/** Where the field lives: on the graphics card, or in memory with the CPU doing the work. */
export interface Engine {
  /** One dab; false when the graphics card was lost and the work with it. */
  dab(lt: LqTool, cx: number, cy: number, r: number, pr: number, rt: number, mv: [number, number]): boolean;
  /** Restore all (`reconstruct` keeps frozen parts). */
  reset(reconstruct: boolean): boolean;
  thawAll(): boolean;
  /** Draws the moved picture (and the frozen mask) at `ox`, `oy`, `k` CSS pixels a picture pixel. */
  draw(g: CanvasRenderingContext2D, ox: number, oy: number, k: number, dpr: number, mask: boolean): void;
  /** The finished picture, or null when the graphics card was lost. */
  result(): HTMLCanvasElement | null;
  free(): void;
}

/** The graphics card's or the CPU's Liquify for `src` (the card's is null when it cannot); the tests compare the two. */
export const liquifyEngine = (src: HTMLCanvasElement, gpu: boolean): Engine | null => (gpu ? gpuEngine(src) : cpuEngine(src));

function gpuEngine(src: HTMLCanvasElement): Engine | null {
  const W = src.width,
    H = src.height;
  const lq = gpuLiquify(src);
  if (!lq) return null;
  const KIND: Partial<Record<LqTool, number>> = { warp: 0, pushLeft: 1, twirlCw: 2, twirlCcw: 2, pucker: 3, bloat: 3, reconstruct: 4, smooth: 5 };
  return {
    dab: (lt, cx, cy, r, pr, rt, mv) => {
      if (lt === "freeze" || lt === "thaw") return lq.freeze(lt === "freeze" ? 1 : -1, cx, cy, r, pr);
      const amt = lt === "twirlCw" ? -0.06 * rt : lt === "twirlCcw" ? 0.06 * rt : lt === "pucker" ? 0.05 * rt : lt === "bloat" ? -0.05 * rt : 0;
      return lq.dab(KIND[lt]!, cx, cy, r, pr, rt, amt, mv);
    },
    reset: (reconstruct) => lq.reset(reconstruct),
    thawAll: () => lq.thawAll(),
    draw: (g, ox, oy, k, dpr, mask) => {
      const c = lq.view(Math.max(1, Math.round(W * k * dpr)), Math.max(1, Math.round(H * k * dpr)), mask);
      if (c) g.drawImage(c, ox, oy, W * k, H * k);
    },
    result: () => lq.result(),
    free: () => lq.free(),
  };
}

function cpuEngine(src: HTMLCanvasElement): Engine {
  const W = src.width,
    H = src.height;
  const S = src.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, W, H).data;
  const DX = new Float32Array(W * H),
    DY = new Float32Array(W * H);
  const frozen = new Float32Array(W * H);
  // the preview is 8-bit; a 16-bit layer is re-sampled once more from its own pixels on OK
  const outC = canvas(W, H, false);
  const og = ctx2d(outC);
  const out = og.createImageData(W, H);
  out.data.set(S);
  og.putImageData(out, 0, 0);
  const maskC = canvas(W, H, false);
  const mg = ctx2d(maskC);
  const maskImg = mg.createImageData(W, H);

  /** Re-samples the picture in a rectangle from the displacement field. */
  const resample = (x0: number, y0: number, x1: number, y1: number) => {
    x0 = Math.max(0, Math.floor(x0));
    y0 = Math.max(0, Math.floor(y0));
    x1 = Math.min(W, Math.ceil(x1));
    y1 = Math.min(H, Math.ceil(y1));
    if (x1 <= x0 || y1 <= y0) return;
    sampleInto(S, out.data, x0, y0, x1, y1);
    og.putImageData(out, 0, 0, x0, y0, x1 - x0, y1 - y0);
  };
  /** Pixels of `S` moved by the displacement field, into `o`, in a rectangle. */
  const sampleInto = (S: Px, o: Px, x0: number, y0: number, x1: number, y1: number) => {
    for (let y = y0; y < y1; y++)
      for (let x = x0; x < x1; x++) {
        const i = y * W + x;
        const sx = x + DX[i],
          sy = y + DY[i];
        const xa = Math.floor(sx),
          ya = Math.floor(sy);
        const fx = sx - xa,
          fy = sy - ya;
        const q = i * 4;
        let r = 0,
          g = 0,
          b = 0,
          a = 0;
        for (let n = 0; n < 4; n++) {
          const xx = Math.min(W - 1, Math.max(0, xa + (n & 1))),
            yy = Math.min(H - 1, Math.max(0, ya + (n >> 1)));
          const wt = (n & 1 ? fx : 1 - fx) * (n >> 1 ? fy : 1 - fy);
          const j = (yy * W + xx) * 4;
          const al = S[j + 3] * wt;
          r += S[j] * al;
          g += S[j + 1] * al;
          b += S[j + 2] * al;
          a += al;
        }
        o[q] = a ? r / a : 0;
        o[q + 1] = a ? g / a : 0;
        o[q + 2] = a ? b / a : 0;
        o[q + 3] = a;
      }
  };
  const sampleD = (A: Float32Array, x: number, y: number) => {
    const xa = Math.min(W - 2, Math.max(0, Math.floor(x))),
      ya = Math.min(H - 2, Math.max(0, Math.floor(y)));
    const fx = Math.min(1, Math.max(0, x - xa)),
      fy = Math.min(1, Math.max(0, y - ya));
    const i = ya * W + xa;
    return A[i] * (1 - fx) * (1 - fy) + A[i + 1] * fx * (1 - fy) + A[i + W] * (1 - fx) * fy + A[i + W + 1] * fx * fy;
  };

  /** One brush dab at (cx, cy) in picture pixels; `mv` is the pointer's move since the last dab. */
  const dab = (lt: LqTool, cx: number, cy: number, r: number, pr: number, rt: number, mv: [number, number]) => {
    const x0 = Math.max(0, Math.floor(cx - r)),
      y0 = Math.max(0, Math.floor(cy - r));
    const x1 = Math.min(W, Math.ceil(cx + r)),
      y1 = Math.min(H, Math.ceil(cy + r));
    if (lt === "freeze" || lt === "thaw") {
      for (let y = y0; y < y1; y++)
        for (let x = x0; x < x1; x++) {
          const d = Math.hypot(x - cx, y - cy) / r;
          if (d >= 1) continue;
          const i = y * W + x;
          const w = (1 - d * d) * pr;
          frozen[i] = lt === "freeze" ? Math.min(1, frozen[i] + w) : Math.max(0, frozen[i] - w);
          maskImg.data[i * 4] = 255;
          maskImg.data[i * 4 + 1] = 40;
          maskImg.data[i * 4 + 2] = 40;
          maskImg.data[i * 4 + 3] = frozen[i] * 120;
        }
      mg.putImageData(maskImg, 0, 0, x0, y0, x1 - x0, y1 - y0);
      return true;
    }
    const ndx = new Float32Array((x1 - x0) * (y1 - y0)),
      ndy = new Float32Array((x1 - x0) * (y1 - y0));
    for (let y = y0; y < y1; y++)
      for (let x = x0; x < x1; x++) {
        const d = Math.hypot(x - cx, y - cy) / r;
        const li = (y - y0) * (x1 - x0) + (x - x0);
        const i = y * W + x;
        ndx[li] = DX[i];
        ndy[li] = DY[i];
        if (d >= 1) continue;
        const w = (1 - d * d) ** 2 * pr * (1 - frozen[i]);
        if (w <= 0) continue;
        let ex = 0,
          ey = 0;
        switch (lt) {
          case "warp":
            ex = -mv[0] * w;
            ey = -mv[1] * w;
            break;
          case "pushLeft": {
            // content slides to the left of the stroke's direction
            ex = mv[1] * w;
            ey = -mv[0] * w;
            break;
          }
          case "twirlCw":
          case "twirlCcw": {
            const a = (lt === "twirlCw" ? -1 : 1) * 0.06 * rt * w;
            const qx = x - cx,
              qy = y - cy;
            ex = Math.cos(a) * qx - Math.sin(a) * qy - qx;
            ey = Math.sin(a) * qx + Math.cos(a) * qy - qy;
            break;
          }
          case "pucker":
          case "bloat": {
            const s = (lt === "pucker" ? 1 : -1) * 0.05 * rt * w;
            ex = (x - cx) * s;
            ey = (y - cy) * s;
            break;
          }
          case "reconstruct":
            ndx[li] = DX[i] * (1 - w * rt * 0.5);
            ndy[li] = DY[i] * (1 - w * rt * 0.5);
            continue;
          case "smooth": {
            const avg = (A: Float32Array) => (sampleD(A, x - 3, y) + sampleD(A, x + 3, y) + sampleD(A, x, y - 3) + sampleD(A, x, y + 3)) / 4;
            ndx[li] = DX[i] + (avg(DX) - DX[i]) * w * rt;
            ndy[li] = DY[i] + (avg(DY) - DY[i]) * w * rt;
            continue;
          }
        }
        // compose: take the field where this pixel now samples from, then add the step
        ndx[li] = sampleD(DX, x + ex, y + ey) + ex;
        ndy[li] = sampleD(DY, x + ex, y + ey) + ey;
      }
    for (let y = y0; y < y1; y++)
      for (let x = x0; x < x1; x++) {
        const li = (y - y0) * (x1 - x0) + (x - x0);
        DX[y * W + x] = ndx[li];
        DY[y * W + x] = ndy[li];
      }
    resample(x0, y0, x1, y1);
    return true;
  };

  return {
    dab,
    reset: (reconstruct) => {
      for (let i = 0; i < DX.length; i++) {
        if (reconstruct && frozen[i]) continue;
        DX[i] = 0;
        DY[i] = 0;
      }
      resample(0, 0, W, H);
      return true;
    },
    thawAll: () => {
      frozen.fill(0);
      maskImg.data.fill(0);
      mg.putImageData(maskImg, 0, 0);
      return true;
    },
    draw: (g, ox, oy, k, _dpr, mask) => {
      g.imageSmoothingQuality = "high";
      g.drawImage(outC, ox, oy, W * k, H * k);
      if (mask) g.drawImage(maskC, ox, oy, W * k, H * k);
    },
    result: () => {
      if (!isDeep(src)) return outC;
      const S16 = readPx(src);
      const o16 = new Float32Array(S16.length);
      sampleInto(S16, o16, 0, 0, W, H);
      const res = canvas(W, H, true);
      writePx(res, o16, W, H);
      return res;
    },
    free: () => {},
  };
}

export function liquifyDialog(src: HTMLCanvasElement, onOk: (out: HTMLCanvasElement) => void) {
  const W = src.width,
    H = src.height;
  const eng = gpuEngine(src) ?? cpuEngine(src);
  let lt: LqTool = "warp";
  let size = Math.round(Math.max(20, Math.min(W, H) / 8));
  let pressure = 50,
    rate = 50,
    showMask = true;

  const view = h("canvas", { class: "lq-canvas" }) as HTMLCanvasElement;
  const vg = ctx2d(view);
  // the moved picture at screen size, drawn again only when it changed (the brush circle alone does not)
  const pic = document.createElement("canvas");
  const pg = ctx2d(pic);
  let stale = true;
  let k = 1,
    ox = 0,
    oy = 0;
  let mouse: [number, number] | null = null;
  const layout = () => {
    const r = view.getBoundingClientRect();
    const dpr = devicePixelRatio || 1;
    view.width = pic.width = Math.max(1, Math.round(r.width * dpr));
    view.height = pic.height = Math.max(1, Math.round(r.height * dpr));
    k = Math.min(r.width / W, r.height / H) * 0.96;
    ox = (r.width - W * k) / 2;
    oy = (r.height - H * k) / 2;
    stale = true;
    paint();
  };
  const paint = () => {
    const dpr = devicePixelRatio || 1;
    if (stale) {
      stale = false;
      pg.setTransform(dpr, 0, 0, dpr, 0, 0);
      pg.fillStyle = "#1a1a1a";
      pg.fillRect(0, 0, pic.width, pic.height);
      eng.draw(pg, ox, oy, k, dpr, showMask);
    }
    vg.setTransform(1, 0, 0, 1, 0, 0);
    vg.drawImage(pic, 0, 0);
    vg.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (mouse) {
      vg.strokeStyle = "rgba(255,255,255,0.85)";
      vg.lineWidth = 1;
      vg.beginPath();
      vg.arc(mouse[0], mouse[1], (size / 2) * k, 0, Math.PI * 2);
      vg.stroke();
    }
  };
  let gone = false;
  /** One dab with the dialog's settings; the picture is drawn again on the next paint. */
  const dab = (cx: number, cy: number, mv: [number, number]) => {
    if (gone) return;
    stale = true;
    if (!eng.dab(lt, cx, cy, size / 2, pressure / 100, rate / 100, mv)) lostCard();
  };
  const lostCard = () => {
    gone = true;
    toast(t("lq.gpuLost"), "error");
    close(false);
  };

  const toPic = (e: PointerEvent): [number, number] => {
    const r = view.getBoundingClientRect();
    return [(e.clientX - r.left - ox) / k, (e.clientY - r.top - oy) / k];
  };
  let timer = 0;
  view.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    view.setPointerCapture(e.pointerId);
    let last = toPic(e);
    dab(last[0], last[1], [0, 0]);
    paint();
    // twirl, pucker, bloat and reconstruct keep working while the button is held
    timer = window.setInterval(() => {
      if (lt !== "warp" && lt !== "pushLeft") {
        dab(last[0], last[1], [0, 0]);
        paint();
      }
    }, 40);
    const move = (ev: PointerEvent) => {
      const p = toPic(ev);
      const step = Math.max(1, size / 8);
      const dist = Math.hypot(p[0] - last[0], p[1] - last[1]);
      const n = Math.max(1, Math.ceil(dist / step));
      for (let s = 1; s <= n; s++) {
        const q: [number, number] = [last[0] + ((p[0] - last[0]) * s) / n, last[1] + ((p[1] - last[1]) * s) / n];
        dab(q[0], q[1], [(p[0] - last[0]) / n, (p[1] - last[1]) / n]);
      }
      last = p;
      paint();
    };
    const up = () => {
      clearInterval(timer);
      view.removeEventListener("pointermove", move);
      view.removeEventListener("pointerup", up);
    };
    view.addEventListener("pointermove", move);
    view.addEventListener("pointerup", up);
  });
  view.addEventListener("pointermove", (e) => {
    const r = view.getBoundingClientRect();
    mouse = [e.clientX - r.left, e.clientY - r.top];
    paint();
  });
  view.addEventListener("pointerleave", () => ((mouse = null), paint()));
  view.addEventListener("wheel", (e) => {
    e.preventDefault();
    size = Math.round(Math.min(1500, Math.max(2, size * (e.deltaY < 0 ? 1.1 : 0.9))));
    sizeRow.replaceWith((sizeRow = sizeSlider()));
    paint();
  }, { passive: false });

  const btns = new Map<LqTool, HTMLButtonElement>();
  const toolsEl = h(
    "div",
    { class: "lq-tools" },
    ...LQ_TOOLS.map(([id, ic, label, key]) => {
      const b = h("button", { class: `pt-toolbtn${id === lt ? " on" : ""}`, title: `${t(label)} (${key})`, onclick: () => pickTool(id) }, icon(ic, 18)) as HTMLButtonElement;
      btns.set(id, b);
      return b;
    }),
  );
  const pickTool = (id: LqTool) => {
    lt = id;
    for (const [k2, b] of btns) b.classList.toggle("on", k2 === id);
  };
  const sizeSlider = () => slider(t("lq.size"), size, 2, 1500, (v) => (size = v));
  let sizeRow = sizeSlider();
  const resetAll = (reconstruct: boolean) => {
    if (!eng.reset(reconstruct)) return lostCard();
    stale = true;
    paint();
  };
  const panel = h(
    "div",
    { class: "lq-panel" },
    sizeRow,
    slider(t("lq.pressure"), pressure, 1, 100, (v) => (pressure = v)),
    slider(t("lq.rate"), rate, 1, 100, (v) => (rate = v)),
    h("label", { class: "check-line" }, (() => {
      const c = h("input", { type: "checkbox", class: "chk", checked: showMask }) as HTMLInputElement;
      c.addEventListener("change", () => ((showMask = c.checked), (stale = true), paint()));
      return c;
    })(), h("span", {}, t("lq.showMask"))),
    h("button", { class: "btn btn-sm", onclick: () => resetAll(true) }, t("lq.reconstructAll")),
    h("button", { class: "btn btn-sm", onclick: () => resetAll(false) }, t("lq.restoreAll")),
    h("button", { class: "btn btn-sm", onclick: () => { if (!eng.thawAll()) return lostCard(); stale = true; paint(); } }, t("lq.thawAll")),
    h("p", { class: "pt-hint" }, t("lq.hint")),
  );
  const el = h("dialog", { class: "dlg lq-dlg" }) as HTMLDialogElement;
  let closed = false;
  function close(ok: boolean) {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    removeEventListener("keydown", keys, true);
    el.close();
    el.remove();
    ro.disconnect();
    const res = ok ? eng.result() : null;
    eng.free();
    if (ok && !res) toast(t("lq.gpuLost"), "error");
    else if (res) onOk(res);
  }
  const keys = (e: KeyboardEvent) => {
    const k2 = e.key.toUpperCase();
    const hit = LQ_TOOLS.find((x) => x[3] === k2);
    if (hit && !e.ctrlKey) {
      e.preventDefault();
      e.stopPropagation();
      pickTool(hit[0]);
    } else if (e.key === "[" || e.key === "]") {
      e.preventDefault();
      e.stopPropagation();
      size = Math.round(Math.min(1500, Math.max(2, size * (e.key === "]" ? 1.15 : 1 / 1.15))));
      sizeRow.replaceWith((sizeRow = sizeSlider()));
      paint();
    } else if (e.key === "Enter") {
      e.preventDefault();
      close(true);
    }
  };
  addEventListener("keydown", keys, true);
  el.append(
    h("header", {}, h("h2", {}, t("flt.liquify").replace(/…$/, ""))),
    h("div", { class: "lq-body" }, toolsEl, view, panel),
    h("footer", {}, h("button", { class: "btn", onclick: () => close(false) }, t("dlg.cancel")), h("button", { class: "btn primary", onclick: () => close(true) }, t("dlg.ok"))),
  );
  el.addEventListener("cancel", (e) => {
    e.preventDefault();
    close(false);
  });
  document.body.append(el);
  el.showModal();
  const ro = new ResizeObserver(layout);
  ro.observe(view);
  layout();
}
