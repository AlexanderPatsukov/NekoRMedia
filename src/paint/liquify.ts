// Filter → Liquify: push, twirl, pucker and bloat the picture with a brush, freeze parts of it, and reconstruct.
// A displacement field (where each pixel takes its colour from) is edited by the brush and the picture is
// re-sampled around the brush only, so it stays quick on big pictures.
import { t, type I18nKey } from "../i18n";
import { h, icon, type IconName } from "../ui";
import { canvas, ctx2d, isDeep, readPx, writePx, type Px } from "./doc";
import { slider } from "./adjust";

type LqTool = "warp" | "reconstruct" | "smooth" | "twirlCw" | "twirlCcw" | "pucker" | "bloat" | "pushLeft" | "freeze" | "thaw";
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

export function liquifyDialog(src: HTMLCanvasElement, onOk: (out: HTMLCanvasElement) => void) {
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
  let lt: LqTool = "warp";
  let size = Math.round(Math.max(20, Math.min(W, H) / 8));
  let pressure = 50,
    rate = 50,
    showMask = true;

  const view = h("canvas", { class: "lq-canvas" }) as HTMLCanvasElement;
  const vg = ctx2d(view);
  let k = 1,
    ox = 0,
    oy = 0;
  let mouse: [number, number] | null = null;
  const layout = () => {
    const r = view.getBoundingClientRect();
    const dpr = devicePixelRatio || 1;
    view.width = Math.max(1, Math.round(r.width * dpr));
    view.height = Math.max(1, Math.round(r.height * dpr));
    k = Math.min(r.width / W, r.height / H) * 0.96;
    ox = (r.width - W * k) / 2;
    oy = (r.height - H * k) / 2;
    paint();
  };
  const paint = () => {
    const dpr = devicePixelRatio || 1;
    vg.setTransform(dpr, 0, 0, dpr, 0, 0);
    vg.fillStyle = "#1a1a1a";
    vg.fillRect(0, 0, view.width, view.height);
    vg.imageSmoothingQuality = "high";
    vg.drawImage(outC, ox, oy, W * k, H * k);
    if (showMask) vg.drawImage(maskC, ox, oy, W * k, H * k);
    if (mouse) {
      vg.strokeStyle = "rgba(255,255,255,0.85)";
      vg.lineWidth = 1;
      vg.beginPath();
      vg.arc(mouse[0], mouse[1], (size / 2) * k, 0, Math.PI * 2);
      vg.stroke();
    }
  };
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
  const dab = (cx: number, cy: number, mv: [number, number]) => {
    const r = size / 2;
    const x0 = Math.max(0, Math.floor(cx - r)),
      y0 = Math.max(0, Math.floor(cy - r));
    const x1 = Math.min(W, Math.ceil(cx + r)),
      y1 = Math.min(H, Math.ceil(cy + r));
    const pr = pressure / 100,
      rt = rate / 100;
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
      return;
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
    for (let i = 0; i < DX.length; i++) {
      if (reconstruct && frozen[i]) continue;
      DX[i] = 0;
      DY[i] = 0;
    }
    resample(0, 0, W, H);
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
      c.addEventListener("change", () => ((showMask = c.checked), paint()));
      return c;
    })(), h("span", {}, t("lq.showMask"))),
    h("button", { class: "btn btn-sm", onclick: () => resetAll(true) }, t("lq.reconstructAll")),
    h("button", { class: "btn btn-sm", onclick: () => resetAll(false) }, t("lq.restoreAll")),
    h("button", { class: "btn btn-sm", onclick: () => { frozen.fill(0); maskImg.data.fill(0); mg.putImageData(maskImg, 0, 0); paint(); } }, t("lq.thawAll")),
    h("p", { class: "pt-hint" }, t("lq.hint")),
  );
  const el = h("dialog", { class: "dlg lq-dlg" }) as HTMLDialogElement;
  const close = (ok: boolean) => {
    clearInterval(timer);
    removeEventListener("keydown", keys, true);
    el.close();
    el.remove();
    ro.disconnect();
    if (ok && isDeep(src)) {
      const S16 = readPx(src);
      const o16 = new Float32Array(S16.length);
      sampleInto(S16, o16, 0, 0, W, H);
      const res = canvas(W, H, true);
      writePx(res, o16, W, H);
      onOk(res);
    } else if (ok) onOk(outC);
  };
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
