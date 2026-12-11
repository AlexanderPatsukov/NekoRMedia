// Video scopes drawn over the program monitor: luma waveform, RGB parade, vectorscope and histogram. They are
// computed from a downscaled copy of the monitor's frame (the GL canvas keeps its drawing buffer), so they show
// exactly what the monitor shows, effects and LUTs included.
import { t } from "./i18n";
import { h, select } from "./ui";

export type ScopeMode = "off" | "wave" | "parade" | "vector" | "hist";
const MODES: ScopeMode[] = ["off", "wave", "parade", "vector", "hist"];

let mode: ScopeMode = "off";
try {
  const v = localStorage.getItem("nv.scope") as ScopeMode | null;
  if (v && MODES.includes(v)) mode = v;
} catch {
  /* storage unavailable */
}

const SW = 256; // analysis width (height follows the frame aspect)
const OUT_W = 256,
  OUT_H = 160;
let box: HTMLDivElement;
let out: HTMLCanvasElement;
let octx: CanvasRenderingContext2D;
let sample: HTMLCanvasElement;
let sctx: CanvasRenderingContext2D;
let last = 0;

/** The scope overlay (goes inside the monitor) and its mode selector (goes in the monitor bar). */
export function buildScopes(onChange: () => void): { overlay: HTMLElement; picker: HTMLSelectElement } {
  out = h("canvas", { class: "scope-cv", width: OUT_W, height: OUT_H }) as HTMLCanvasElement;
  octx = out.getContext("2d")!;
  sample = document.createElement("canvas");
  sctx = sample.getContext("2d", { willReadFrequently: true })!;
  box = h("div", { class: "scope-box" }, out) as HTMLDivElement;
  box.hidden = mode === "off";
  const picker = select(
    MODES.map((m) => [m, t(`scope.${m}`)] as [string, string]),
    mode,
    (v) => {
      mode = v as ScopeMode;
      box.hidden = mode === "off";
      try {
        localStorage.setItem("nv.scope", mode);
      } catch {
        /* storage unavailable */
      }
      last = 0;
      onChange();
    },
  );
  picker.classList.add("sel-sm");
  picker.title = t("scope.title");
  return { overlay: box, picker };
}

/**
 * Recomputes the scope from `src` (canvas pixels of the frame area). Throttled while playing so the readback does
 * not cost frames.
 */
export function updateScopes(src: HTMLCanvasElement, rect: [number, number, number, number], playing: boolean) {
  if (mode === "off" || !out) return;
  const now = performance.now();
  if (playing && now - last < 90) return;
  last = now;
  let [x, y, w, hh] = rect;
  x = Math.max(0, Math.floor(x));
  y = Math.max(0, Math.floor(y));
  w = Math.min(src.width - x, Math.floor(w));
  hh = Math.min(src.height - y, Math.floor(hh));
  if (w < 2 || hh < 2) return;
  const sh = Math.max(2, Math.round((SW * hh) / w));
  if (sample.width !== SW || sample.height !== sh) {
    sample.width = SW;
    sample.height = sh;
  }
  sctx.drawImage(src, x, y, w, hh, 0, 0, SW, sh);
  const px = sctx.getImageData(0, 0, SW, sh).data;
  octx.clearRect(0, 0, OUT_W, OUT_H);
  if (mode === "wave") waveform(px, sh, false);
  else if (mode === "parade") waveform(px, sh, true);
  else if (mode === "vector") vectorscope(px);
  else histogram(px);
}

const luma = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

function graticule(levels: number[], label: boolean) {
  octx.strokeStyle = "rgba(255,255,255,0.14)";
  octx.fillStyle = "rgba(255,255,255,0.45)";
  octx.font = "9px system-ui, sans-serif";
  octx.lineWidth = 1;
  for (const l of levels) {
    const yy = Math.round(OUT_H - 4 - (l / 100) * (OUT_H - 8)) + 0.5;
    octx.beginPath();
    octx.moveTo(0, yy);
    octx.lineTo(OUT_W, yy);
    octx.stroke();
    if (label) octx.fillText(String(l), 2, yy - 2);
  }
}

/** Luma (or R/G/B side by side) per column: brightness = how many pixels sit at that level. */
function waveform(px: Uint8ClampedArray, sh: number, parade: boolean) {
  const H = OUT_H - 8;
  const img = octx.createImageData(OUT_W, OUT_H);
  const acc = new Float32Array(OUT_W * OUT_H * 3);
  const gain = 2400 / sh;
  const plot = (col: number, v: number, ch: number[]) => {
    const yy = Math.round(OUT_H - 4 - (v / 255) * H);
    const i = (yy * OUT_W + col) * 3;
    acc[i] += ch[0] * gain;
    acc[i + 1] += ch[1] * gain;
    acc[i + 2] += ch[2] * gain;
  };
  const third = Math.floor(OUT_W / 3);
  for (let yy = 0; yy < sh; yy++) {
    for (let xx = 0; xx < SW; xx++) {
      const o = (yy * SW + xx) * 4;
      const r = px[o],
        g = px[o + 1],
        b = px[o + 2];
      if (!parade) plot(Math.floor((xx * OUT_W) / SW), luma(r, g, b), [0.55, 0.95, 0.6]);
      else {
        const c = Math.floor((xx * third) / SW);
        plot(c, r, [1, 0.25, 0.25]);
        plot(third + c, g, [0.3, 1, 0.3]);
        plot(2 * third + c, b, [0.35, 0.5, 1]);
      }
    }
  }
  for (let i = 0, j = 0; i < acc.length; i += 3, j += 4) {
    img.data[j] = Math.min(255, acc[i]);
    img.data[j + 1] = Math.min(255, acc[i + 1]);
    img.data[j + 2] = Math.min(255, acc[i + 2]);
    img.data[j + 3] = Math.min(255, (acc[i] + acc[i + 1] + acc[i + 2]) * 1.5);
  }
  octx.putImageData(img, 0, 0);
  graticule([0, 25, 50, 75, 100], true);
  if (parade) {
    octx.strokeStyle = "rgba(255,255,255,0.2)";
    for (const xx of [third, 2 * third]) {
      octx.beginPath();
      octx.moveTo(xx + 0.5, 0);
      octx.lineTo(xx + 0.5, OUT_H);
      octx.stroke();
    }
  }
}

/** BT.709 chroma of an 8-bit colour, each in -0.5..0.5. */
function cbcr(r: number, g: number, b: number): [number, number] {
  const y = luma(r, g, b);
  return [(b - y) / 255 / 1.8556, (r - y) / 255 / 1.5748];
}

function vectorscope(px: Uint8ClampedArray) {
  const cx = OUT_W / 2,
    cy = OUT_H / 2,
    rad = OUT_H / 2 - 6;
  const toXY = (cb: number, cr: number): [number, number] => [cx + cb * 2 * rad, cy - cr * 2 * rad];
  // graticule: circle, cross, 75% targets and the skin-tone line
  octx.strokeStyle = "rgba(255,255,255,0.16)";
  octx.lineWidth = 1;
  octx.beginPath();
  octx.arc(cx, cy, rad, 0, Math.PI * 2);
  octx.moveTo(cx - rad, cy);
  octx.lineTo(cx + rad, cy);
  octx.moveTo(cx, cy - rad);
  octx.lineTo(cx, cy + rad);
  octx.stroke();
  const [sx, sy] = toXY(...cbcr(224, 172, 140));
  const k = rad / Math.hypot(sx - cx, sy - cy);
  octx.strokeStyle = "rgba(255,200,150,0.35)";
  octx.beginPath();
  octx.moveTo(cx, cy);
  octx.lineTo(cx + (sx - cx) * k, cy + (sy - cy) * k);
  octx.stroke();
  octx.font = "9px system-ui, sans-serif";
  const targets: [string, number[]][] = [["R", [191, 0, 0]], ["Y", [191, 191, 0]], ["G", [0, 191, 0]], ["C", [0, 191, 191]], ["B", [0, 0, 191]], ["M", [191, 0, 191]]];
  for (const [name, [r, g, b]] of targets) {
    const [x, y] = toXY(...cbcr(r, g, b));
    octx.strokeStyle = "rgba(255,255,255,0.35)";
    octx.strokeRect(x - 4, y - 4, 8, 8);
    octx.fillStyle = "rgba(255,255,255,0.5)";
    octx.fillText(name, x + 6, y + 3);
  }
  const img = octx.getImageData(0, 0, OUT_W, OUT_H);
  const d = img.data;
  for (let o = 0; o < px.length; o += 4) {
    const r = px[o],
      g = px[o + 1],
      b = px[o + 2];
    const [x, y] = toXY(...cbcr(r, g, b));
    const i = (Math.round(y) * OUT_W + Math.round(x)) * 4;
    if (i < 0 || i >= d.length) continue;
    // dots take the pixel's own hue, brightened so dark colours stay visible
    const m = 255 / Math.max(64, r, g, b);
    d[i] = Math.min(255, d[i] + r * m * 0.35);
    d[i + 1] = Math.min(255, d[i + 1] + g * m * 0.35);
    d[i + 2] = Math.min(255, d[i + 2] + b * m * 0.35);
    d[i + 3] = Math.min(255, d[i + 3] + 90);
  }
  octx.putImageData(img, 0, 0);
}

function histogram(px: Uint8ClampedArray) {
  const bins = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  for (let o = 0; o < px.length; o += 4) {
    bins[0][px[o]]++;
    bins[1][px[o + 1]]++;
    bins[2][px[o + 2]]++;
    bins[3][Math.round(luma(px[o], px[o + 1], px[o + 2]))]++;
  }
  // scale to the 99th percentile bar so one flat colour does not squash the rest
  const all = [...bins[0], ...bins[1], ...bins[2]].sort((a, b) => a - b);
  const top = Math.max(1, all[Math.floor(all.length * 0.99)]);
  const H = OUT_H - 6;
  graticule([], false);
  octx.globalCompositeOperation = "lighter";
  const colors = ["rgba(255,70,70,0.7)", "rgba(70,255,70,0.7)", "rgba(80,120,255,0.75)"];
  for (let ch = 0; ch < 3; ch++) {
    octx.fillStyle = colors[ch];
    octx.beginPath();
    octx.moveTo(0, OUT_H);
    for (let i = 0; i < 256; i++) octx.lineTo((i * OUT_W) / 255, OUT_H - Math.min(1, bins[ch][i] / top) * H);
    octx.lineTo(OUT_W, OUT_H);
    octx.fill();
  }
  octx.globalCompositeOperation = "source-over";
  octx.strokeStyle = "rgba(255,255,255,0.8)";
  octx.lineWidth = 1;
  octx.beginPath();
  for (let i = 0; i < 256; i++) octx.lineTo((i * OUT_W) / 255, OUT_H - Math.min(1, bins[3][i] / top) * H);
  octx.stroke();
  // clipping warnings
  const n = px.length / 4;
  if (bins[3][255] / n > 0.01) {
    octx.fillStyle = "#ff5a5a";
    octx.fillRect(OUT_W - 4, 0, 4, OUT_H);
  }
  if (bins[3][0] / n > 0.01) {
    octx.fillStyle = "#5a8cff";
    octx.fillRect(0, 0, 4, OUT_H);
  }
}
