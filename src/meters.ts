// Stereo peak meters on the master bus (dBFS, -60..0) with a short peak hold, like Premiere's Audio Meters.
import { levels } from "./audiofx";
import { onTick } from "./player";
import { h } from "./ui";

const FLOOR = -60;
const SCALE = [0, -6, -12, -18, -24, -36, -48];

export function buildMeters(): HTMLElement {
  const canvas = h("canvas", { class: "meter-canvas" }) as HTMLCanvasElement;
  const el = h("div", { class: "tl-meter", title: "Audio meters (dBFS)", "aria-label": "Audio meters" }, canvas);
  const ctx = canvas.getContext("2d")!;
  const shown: [number, number] = [FLOOR, FLOOR];
  const hold: [number, number] = [FLOOR, FLOOR];
  const holdAt: [number, number] = [0, 0];
  let last = "";
  const frac = (db: number) => Math.min(1, Math.max(0, (db - FLOOR) / -FLOOR));
  onTick(() => {
    const lv = levels();
    const now = performance.now();
    for (let i = 0; i < 2; i++) {
      const v = Math.max(FLOOR, lv[i]);
      // fast attack, ~20 dB/s fall
      shown[i] = v > shown[i] ? v : Math.max(v, shown[i] - 0.33);
      if (v >= hold[i] || now - holdAt[i] > 1500) {
        hold[i] = v;
        holdAt[i] = now;
      }
    }
    const sig = `${shown[0].toFixed(1)}|${shown[1].toFixed(1)}|${hold[0].toFixed(0)}|${hold[1].toFixed(0)}|${el.clientHeight}`;
    if (sig === last) return;
    last = sig;
    const dpr = devicePixelRatio || 1;
    const w = el.clientWidth,
      hh = el.clientHeight;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(hh * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(hh * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, hh);
    const top = 8,
      bottom = hh - 8,
      span = bottom - top;
    const barW = 6,
      x0 = 6;
    const grad = ctx.createLinearGradient(0, bottom, 0, top);
    grad.addColorStop(0, "#3f9f5f");
    grad.addColorStop(frac(-18), "#5fbf7f");
    grad.addColorStop(frac(-6), "#e8b339");
    grad.addColorStop(frac(-1), "#e5534b");
    grad.addColorStop(1, "#e5534b");
    for (let i = 0; i < 2; i++) {
      const x = x0 + i * (barW + 2);
      ctx.fillStyle = "#141414";
      ctx.fillRect(x, top, barW, span);
      const f = frac(shown[i]);
      ctx.fillStyle = grad;
      ctx.fillRect(x, bottom - f * span, barW, f * span);
      if (hold[i] > FLOOR) {
        ctx.fillStyle = hold[i] > -1 ? "#e5534b" : "#d0d0d0";
        ctx.fillRect(x, bottom - frac(hold[i]) * span - 1, barW, 2);
      }
    }
    ctx.font = '9px "Inter Variable", sans-serif';
    ctx.textBaseline = "middle";
    ctx.fillStyle = "#7a7a7a";
    for (const db of SCALE) {
      const y = bottom - frac(db) * span;
      ctx.fillText(db === 0 ? "0" : `−${-db}`, x0 + 2 * barW + 5, y);
    }
  });
  return el;
}
