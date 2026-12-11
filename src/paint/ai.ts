// Retouching that finds things in the picture (no generated pixels):
// the Remove tool's mask (a rough stroke becomes the whole object it circles), sky detection and
// Edit → Sky Replacement, hair-aware edge refinement, and Filter → Skin Smoothing.
import { t } from "../i18n";
import { h, select } from "../ui";
import { canvas, ctx2d } from "./doc";
import { slider } from "./adjust";
import { workspace } from "./warps";
import { dilate, feather } from "./retouch";

const pix = (c: HTMLCanvasElement) => c.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, c.width, c.height);

// ------------------------------------------------------------ Remove tool

/**
 * The Remove tool's hole: the stroke, everything it encloses (a stroke around an object takes the object),
 * and a margin so the object's edge and shadow go too.
 */
export function removeMask(stroke: HTMLCanvasElement, brush: number): HTMLCanvasElement {
  const w = stroke.width,
    hh = stroke.height;
  const a = pix(stroke).data;
  const inMask = new Uint8Array(w * hh);
  for (let i = 0; i < inMask.length; i++) inMask[i] = a[i * 4 + 3] > 40 ? 1 : 0;
  // flood the outside from the borders: what it cannot reach is enclosed
  const out = new Uint8Array(w * hh);
  const stack: number[] = [];
  const push = (i: number) => {
    if (!out[i] && !inMask[i]) {
      out[i] = 1;
      stack.push(i);
    }
  };
  for (let x = 0; x < w; x++) {
    push(x);
    push((hh - 1) * w + x);
  }
  for (let y = 0; y < hh; y++) {
    push(y * w);
    push(y * w + w - 1);
  }
  while (stack.length) {
    const i = stack.pop()!;
    const x = i % w,
      y = (i / w) | 0;
    if (x > 0) push(i - 1);
    if (x < w - 1) push(i + 1);
    if (y > 0) push(i - w);
    if (y < hh - 1) push(i + w);
  }
  const m = canvas(w, hh);
  const img = ctx2d(m).createImageData(w, hh);
  for (let i = 0; i < inMask.length; i++) if (!out[i]) img.data[i * 4 + 3] = 255;
  ctx2d(m).putImageData(img, 0, 0);
  return dilate(m, Math.max(2, brush * 0.12));
}

// ------------------------------------------------------------ sky

/**
 * The sky as a grey mask (white = sky): grown from the top of the picture over smooth, bright, blue-ish
 * or evenly lit areas whose colour stays close to the sky's, then refined along its edge.
 */
export function skyMask(src: HTMLCanvasElement): HTMLCanvasElement {
  const W = src.width,
    H = src.height;
  const k = Math.min(1, 480 / Math.max(W, H));
  const w = Math.max(8, Math.round(W * k)),
    hh = Math.max(8, Math.round(H * k));
  const sm = canvas(w, hh);
  const sg = ctx2d(sm);
  sg.imageSmoothingQuality = "high";
  sg.drawImage(src, 0, 0, w, hh);
  const px = pix(sm).data;
  const n = w * hh;
  const L = new Float32Array(n),
    A = new Float32Array(n),
    B = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const r = px[i * 4],
      g = px[i * 4 + 1],
      b = px[i * 4 + 2];
    L[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    A[i] = r - g;
    B[i] = b - (r + g) / 2;
  }
  // texture: how much the brightness changes around a pixel
  const tex = new Float32Array(n);
  for (let y = 1; y < hh - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      tex[i] = Math.abs(L[i + 1] - L[i - 1]) + Math.abs(L[i + w] - L[i - w]);
    }
  // the sky's colour: the top rows' smooth pixels in a few colour groups (k-means); the sky is the group
  // with the most pixels, favoured when it is bright and blue
  const samples: number[] = [];
  for (let y = 0; y < Math.max(3, hh * 0.12); y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (tex[i] < 16 && L[i] > 50) samples.push(i);
    }
  if (samples.length < w * 0.05) return canvas(W, H);
  const K = 3;
  const cen = [0, 1, 2].map((k) => {
    const i = samples[Math.floor(((k + 0.5) / K) * samples.length)];
    return [L[i], A[i], B[i]];
  });
  const lab = new Int8Array(samples.length);
  for (let it = 0; it < 8; it++) {
    const acc = cen.map(() => [0, 0, 0, 0]);
    samples.forEach((i, s) => {
      let best = 0,
        bd = Infinity;
      cen.forEach((c, k) => {
        const d = (L[i] - c[0]) ** 2 * 0.5 + (A[i] - c[1]) ** 2 + (B[i] - c[2]) ** 2;
        if (d < bd) {
          bd = d;
          best = k;
        }
      });
      lab[s] = best;
      acc[best][0] += L[i];
      acc[best][1] += A[i];
      acc[best][2] += B[i];
      acc[best][3]++;
    });
    acc.forEach((a, k) => {
      if (a[3]) cen[k] = [a[0] / a[3], a[1] / a[3], a[2] / a[3]];
    });
  }
  const counts = cen.map((_, k) => lab.filter((x) => x === k).length);
  const score = cen.map((c, k) => counts[k] * (1 + Math.max(0, c[2]) / 25) * (0.5 + c[0] / 255));
  const sk = score.indexOf(Math.max(...score));
  const [mL, mA, mB] = cen[sk];
  // seeds: top-row pixels of the sky's group; the sky then grows over smooth, gradual changes
  // (its gradient towards the horizon, soft cloud edges) and stops at edges
  const mask = new Uint8Array(n);
  const q: number[] = [];
  samples.forEach((i, s) => {
    if (lab[s] === sk && Math.hypot(A[i] - mA, B[i] - mB) < 22 && Math.abs(L[i] - mL) < 30) {
      mask[i] = 1;
      q.push(i);
    }
  });
  const floorL = mL * 0.55;
  while (q.length) {
    const i = q.pop()!;
    const x = i % w,
      y = (i / w) | 0;
    for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < hh - 1 ? i + w : -1]) {
      if (j < 0 || mask[j] || tex[j] > 20 || L[j] < floorL) continue;
      const step = Math.abs(L[j] - L[i]) + Math.hypot(A[j] - A[i], B[j] - B[i]);
      if (step > 7) continue;
      mask[j] = 1;
      q.push(j);
    }
  }
  // the sky's colour column by column (what the flood found), for sky seen between branches
  const cl = new Float32Array(w),
    ca = new Float32Array(w),
    cb = new Float32Array(w),
    cc = new Float32Array(w);
  const reach = new Int32Array(w).fill(-1);
  for (let i = 0; i < n; i++)
    if (mask[i]) {
      const x = i % w;
      cl[x] += L[i];
      ca[x] += A[i];
      cb[x] += B[i];
      cc[x]++;
      reach[x] = Math.max(reach[x], (i / w) | 0);
    }
  for (let x = 0; x < w; x++) {
    // a column without sky borrows from its neighbours
    let lx = x,
      rx = x;
    while (!cc[x] && (lx > 0 || rx < w - 1)) {
      if (lx > 0 && cc[--lx]) {
        cl[x] = cl[lx];
        ca[x] = ca[lx];
        cb[x] = cb[lx];
        cc[x] = cc[lx];
      } else if (rx < w - 1 && cc[++rx]) {
        cl[x] = cl[rx];
        ca[x] = ca[rx];
        cb[x] = cb[rx];
        cc[x] = cc[rx];
      }
    }
  }
  for (let i = 0; i < n; i++) {
    if (mask[i]) continue;
    const x = i % w,
      y = (i / w) | 0;
    if (!cc[x]) continue;
    let hz = -1;
    for (let d = -12; d <= 12; d++) if (x + d >= 0 && x + d < w) hz = Math.max(hz, reach[x + d]);
    if (y > hz) continue;
    const dc = Math.hypot(A[i] - ca[x] / cc[x], B[i] - cb[x] / cc[x]);
    const dl = Math.abs(L[i] - cl[x] / cc[x]);
    if (dc < 14 && dl < 28) mask[i] = 1;
    // a cloud: smooth, bright and nearly grey
    else if (tex[i] < 6 && L[i] > Math.max(mL, 150) && Math.hypot(A[i], B[i]) < 25) mask[i] = 1;
    // a cloud's edge: a mix of the sky and the cloud, so at least as bright as the sky and no more coloured
    else if (L[i] >= mL - 5 && L[i] > 120 && Math.hypot(A[i], B[i]) <= Math.hypot(mA, mB) + 8) mask[i] = 1;
  }
  // clouds: smooth, bright islands inside the sky (they do not reach the bottom of the picture)
  {
    const seen = new Uint8Array(n);
    const comp: number[] = [];
    for (let s0 = 0; s0 < n; s0++) {
      if (mask[s0] || seen[s0]) continue;
      comp.length = 0;
      seen[s0] = 1;
      comp.push(s0);
      let ground = false,
        sumL = 0,
        sumT = 0;
      for (let c = 0; c < comp.length; c++) {
        const i = comp[c];
        const x = i % w,
          y = (i / w) | 0;
        if (y >= hh - 1 || y > hh * 0.85) ground = true;
        sumL += L[i];
        sumT += tex[i];
        for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < hh - 1 ? i + w : -1])
          if (j >= 0 && !mask[j] && !seen[j]) {
            seen[j] = 1;
            comp.push(j);
          }
      }
      if (ground || comp.length > n * 0.3) continue;
      // smooth inside (its own edge is not), bright
      if (sumL / comp.length > mL * 0.75 && sumT < comp.length * 40 && comp.filter((i) => tex[i] < 10).length > comp.length * 0.5)
        for (const i of comp) mask[i] = 1;
    }
  }
  const small = canvas(w, hh);
  const img = ctx2d(small).createImageData(w, hh);
  for (let i = 0; i < n; i++) img.data[i * 4 + 3] = mask[i] ? 255 : 0;
  ctx2d(small).putImageData(img, 0, 0);
  const full = canvas(W, H);
  const fg = ctx2d(full);
  fg.imageSmoothingQuality = "high";
  fg.drawImage(small, 0, 0, W, H);
  // sky between fine branches, at full size: above the horizon, close to the sky's colour around it
  {
    // the sky's local colour: its pixels spread out (near, then far for wide gaps), at the small size
    const skyCol = canvas(w, hh);
    {
      const sc = ctx2d(skyCol).createImageData(w, hh);
      for (let i = 0; i < n; i++)
        if (mask[i]) {
          sc.data[i * 4] = px[i * 4];
          sc.data[i * 4 + 1] = px[i * 4 + 1];
          sc.data[i * 4 + 2] = px[i * 4 + 2];
          sc.data[i * 4 + 3] = 255;
        }
      const raw = canvas(w, hh);
      ctx2d(raw).putImageData(sc, 0, 0);
      const g = ctx2d(skyCol);
      g.drawImage(raw, 0, 0);
      g.globalCompositeOperation = "destination-over";
      g.filter = `blur(${Math.max(2, w / 80)}px)`;
      g.drawImage(raw, 0, 0);
      g.filter = `blur(${Math.max(4, w / 20)}px)`;
      g.drawImage(raw, 0, 0);
    }
    const kc = canvas(W, H);
    const kg = ctx2d(kc);
    kg.imageSmoothingQuality = "high";
    kg.drawImage(skyCol, 0, 0, W, H);
    const K = pix(kc).data;
    const fm = fg.getImageData(0, 0, W, H);
    const sp = pix(src).data;
    const md = fm.data;
    const hz = new Float32Array(w);
    for (let x = 0; x < w; x++) {
      let r = -1;
      for (let d = -12; d <= 12; d++) if (x + d >= 0 && x + d < w) r = Math.max(r, reach[x + d]);
      hz[x] = r;
    }
    for (let Y = 0; Y < H; Y++) {
      const y = Y * k;
      for (let X = 0; X < W; X++) {
        const x = Math.min(w - 1, (X * k) | 0);
        const o = (Y * W + X) * 4;
        if (md[o + 3] > 200 || K[o + 3] < 20 || y > hz[x]) continue;
        const dr = sp[o] - K[o],
          dg = sp[o + 1] - K[o + 1],
          db = sp[o + 2] - K[o + 2];
        if (dr * dr + dg * dg + db * db < 18 * 18) md[o + 3] = 255;
      }
    }
    fg.putImageData(fm, 0, 0);
  }
  // the edge at full size: by colour, sky against the foreground near it
  return colourEdge(src, full, Math.max(3, Math.round(4 / k)));
}

/**
 * A mask's edge decided again by colour: in a band around it each pixel gets the share of sky (foreground)
 * colour it holds, from the nearby sure colours. Fine detail (branches, hair) comes out partly covered.
 */
export function colourEdge(src: HTMLCanvasElement, m: HTMLCanvasElement, radius: number): HTMLCanvasElement {
  const w = m.width,
    hh = m.height;
  const mp = pix(m).data;
  const px = pix(src).data;
  const band = canvas(w, hh);
  {
    const g = ctx2d(band);
    g.filter = `blur(${radius}px)`;
    g.drawImage(m, 0, 0);
  }
  const bp = pix(band).data;
  const sure = (inside: boolean) => {
    const c = canvas(w, hh);
    const g = ctx2d(c);
    const img = g.createImageData(w, hh);
    for (let i = 0; i < mp.length; i += 4) {
      const b = bp[i + 3];
      if (inside ? b < 250 : b > 5) continue;
      img.data[i] = px[i];
      img.data[i + 1] = px[i + 1];
      img.data[i + 2] = px[i + 2];
      img.data[i + 3] = 255;
    }
    g.putImageData(img, 0, 0);
    const bl = canvas(w, hh);
    const bg = ctx2d(bl);
    bg.filter = `blur(${radius * 2}px)`;
    bg.drawImage(c, 0, 0);
    bg.filter = "none";
    bg.drawImage(c, 0, 0);
    return pix(bl).data;
  };
  const F = sure(true),
    Bk = sure(false);
  const out = ctx2d(m).createImageData(w, hh);
  const o = out.data;
  for (let i = 0; i < o.length; i += 4) {
    const b = bp[i + 3];
    let a = mp[i + 3];
    if (b > 5 && b < 250 && F[i + 3] && Bk[i + 3]) {
      const f = [F[i], F[i + 1], F[i + 2]]; // getImageData colours are not premultiplied
      const k = [Bk[i], Bk[i + 1], Bk[i + 2]];
      // the share of f in the pixel, along the line from k to f
      const d = [f[0] - k[0], f[1] - k[1], f[2] - k[2]];
      const dd = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
      if (dd > 300) {
        const s = ((px[i] - k[0]) * d[0] + (px[i + 1] - k[1]) * d[1] + (px[i + 2] - k[2]) * d[2]) / dd;
        a = Math.max(0, Math.min(1, s)) * 255;
      }
    }
    o[i + 3] = a;
  }
  const r = canvas(w, hh);
  ctx2d(r).putImageData(out, 0, 0);
  return r;
}

/** Built-in skies, drawn: clear blue, golden hour, sunset, dusk, overcast; or a picture the user picks. */
export const SKIES = ["blue", "golden", "sunset", "dusk", "overcast"] as const;
export type SkyKind = (typeof SKIES)[number];
export function drawSky(kind: SkyKind, w: number, hh: number, seed = 1): HTMLCanvasElement {
  const c = canvas(w, hh);
  const g = ctx2d(c);
  const stops: Record<SkyKind, [number, string][]> = {
    blue: [[0, "#2f6fd6"], [0.6, "#6fa6ee"], [1, "#cfe3f7"]],
    golden: [[0, "#4a7fc9"], [0.55, "#f2c58a"], [1, "#ffdca0"]],
    sunset: [[0, "#2c3e7a"], [0.45, "#c7568a"], [0.8, "#f38a4a"], [1, "#ffcf6e"]],
    dusk: [[0, "#0e1838"], [0.6, "#3a3f7a"], [1, "#a0628a"]],
    overcast: [[0, "#8d96a3"], [1, "#d5d9de"]],
  };
  const gr = g.createLinearGradient(0, 0, 0, hh);
  for (const [p, col] of stops[kind]) gr.addColorStop(p, col);
  g.fillStyle = gr;
  g.fillRect(0, 0, w, hh);
  // clouds: soft blobs of value noise
  if (kind !== "dusk") {
    let s = seed * 9301 + 49297;
    const rnd = () => ((s = (s * 9301 + 49297) % 233280) / 233280);
    const amount = kind === "overcast" ? 60 : kind === "blue" ? 18 : 12;
    g.globalCompositeOperation = kind === "overcast" ? "source-over" : "screen";
    for (let i = 0; i < amount; i++) {
      const cx = rnd() * w,
        cy = rnd() * hh * 0.7,
        r = (0.05 + rnd() * 0.12) * w;
      const rg = g.createRadialGradient(cx, cy, 0, cx, cy, r);
      const tone = kind === "overcast" ? `rgba(${200 + rnd() * 40},${205 + rnd() * 40},${210 + rnd() * 40},0.35)` : kind === "golden" || kind === "sunset" ? "rgba(255,220,190,0.35)" : "rgba(255,255,255,0.45)";
      rg.addColorStop(0, tone);
      rg.addColorStop(1, "rgba(255,255,255,0)");
      g.fillStyle = rg;
      g.beginPath();
      g.ellipse(cx, cy, r * 1.8, r * 0.6, 0, 0, Math.PI * 2);
      g.fill();
    }
  }
  return c;
}

export interface SkySettings {
  kind: SkyKind | "file";
  shift: number; // -100…100: the mask's edge in or out
  fade: number; // 0…100: edge softness
  bright: number; // -100…100
  temp: number; // -100…100
  scale: number; // 50…300 %
  flip: boolean;
  light: number; // 0…100: foreground lighting from the sky
}
export const SKY_DEFAULT: SkySettings = { kind: "blue", shift: 0, fade: 10, bright: 0, temp: 0, scale: 100, flip: false, light: 30 };

/** The new sky and the foreground lighting, as layers' pixels (and the sky's mask). */
export function skyLayers(src: HTMLCanvasElement, base: HTMLCanvasElement, s: SkySettings, file: HTMLCanvasElement | null): { sky: HTMLCanvasElement; mask: HTMLCanvasElement; light: HTMLCanvasElement; lightMask: HTMLCanvasElement; edge: HTMLCanvasElement } {
  const W = src.width,
    H = src.height;
  let m = base;
  if (s.shift > 0) m = dilate(m, (s.shift / 100) * Math.max(W, H) * 0.02);
  if (s.fade > 0) m = feather(m, (s.fade / 100) * Math.max(W, H) * 0.01);
  if (s.shift < 0) {
    // inwards: the inverse grown
    const inv = canvas(W, H);
    const g = ctx2d(inv);
    g.fillRect(0, 0, W, H);
    g.globalCompositeOperation = "destination-out";
    g.drawImage(m, 0, 0);
    const grown = dilate(inv, (-s.shift / 100) * Math.max(W, H) * 0.02);
    m = canvas(W, H);
    const mg = ctx2d(m);
    mg.fillRect(0, 0, W, H);
    mg.globalCompositeOperation = "destination-out";
    mg.drawImage(grown, 0, 0);
  }
  // the sky picture, covering the sky's area (its bounding box), scaled and flipped
  const sky = canvas(W, H);
  const g = ctx2d(sky);
  const pic = s.kind === "file" && file ? file : drawSky(s.kind === "file" ? "blue" : s.kind, Math.round(W), Math.round(H * 0.75));
  const k = Math.max(W / pic.width, (H * 0.75) / pic.height) * (s.scale / 100);
  g.save();
  if (s.flip) {
    g.translate(W, 0);
    g.scale(-1, 1);
  }
  g.drawImage(pic, (W - pic.width * k) / 2, 0, pic.width * k, pic.height * k);
  g.restore();
  // brightness and temperature
  if (s.bright || s.temp) {
    const img = g.getImageData(0, 0, W, H);
    const d = img.data;
    const b = 1 + s.bright / 100;
    const tr = 1 + s.temp / 300,
      tb = 1 - s.temp / 300;
    for (let i = 0; i < d.length; i += 4) {
      d[i] *= b * tr;
      d[i + 1] *= b;
      d[i + 2] *= b * tb;
    }
    g.putImageData(img, 0, 0);
  }
  // lighting: the sky's average colour over the foreground
  const avg = canvas(1, 1);
  const ag = ctx2d(avg);
  ag.imageSmoothingQuality = "high";
  ag.drawImage(sky, 0, 0, 1, 1);
  const [r, gg, bb] = ag.getImageData(0, 0, 1, 1).data;
  const light = canvas(W, H);
  const lg = ctx2d(light);
  lg.fillStyle = `rgb(${r},${gg},${bb})`;
  lg.fillRect(0, 0, W, H);
  const lightMask = canvas(W, H);
  const lm = ctx2d(lightMask);
  lm.fillRect(0, 0, W, H);
  lm.globalCompositeOperation = "destination-out";
  lm.drawImage(m, 0, 0);
  return { sky, mask: m, light, lightMask, edge: decontaminate(src, m, Math.max(4, Math.round(Math.max(W, H) / 200))) };
}

/**
 * The foreground's colour along the sky's edge with the old sky taken out of it: where a pixel is part sky
 * (alpha a), its colour is a·sky + (1−a)·foreground, so the foreground is (pixel − a·sky)/(1−a), the sky
 * being the sure sky's colour nearby. Without this the old sky shows as a halo around the foreground.
 */
export function decontaminate(src: HTMLCanvasElement, m: HTMLCanvasElement, radius: number): HTMLCanvasElement {
  const W = src.width,
    H = src.height;
  const mp = pix(m).data;
  const sp = pix(src).data;
  const sure = canvas(W, H);
  {
    const img = ctx2d(sure).createImageData(W, H);
    for (let i = 0; i < mp.length; i += 4)
      if (mp[i + 3] > 245) {
        img.data[i] = sp[i];
        img.data[i + 1] = sp[i + 1];
        img.data[i + 2] = sp[i + 2];
        img.data[i + 3] = 255;
      }
    ctx2d(sure).putImageData(img, 0, 0);
  }
  const bl = canvas(W, H);
  const bg = ctx2d(bl);
  bg.filter = `blur(${radius}px)`;
  bg.drawImage(sure, 0, 0);
  bg.filter = `blur(${radius * 4}px)`;
  bg.globalCompositeOperation = "destination-over";
  bg.drawImage(sure, 0, 0);
  const K = pix(bl).data;
  const out = canvas(W, H);
  const img = ctx2d(out).createImageData(W, H);
  const o = img.data;
  for (let i = 0; i < o.length; i += 4) {
    const a0 = mp[i + 3] / 255;
    if (a0 < 0.02 || a0 > 0.98 || K[i + 3] < 8) continue;
    const a = Math.min(a0, 0.85);
    for (let c = 0; c < 3; c++) o[i + c] = (sp[i + c] - a * K[i + c]) / (1 - a);
    o[i + 3] = 255;
  }
  ctx2d(out).putImageData(img, 0, 0);
  return out;
}

/** Edit → Sky Replacement: the window. OK hands back the settings and the mask it found. */
export function skyDialog(src: HTMLCanvasElement, pickFile: () => Promise<HTMLCanvasElement | null>, onOk: (s: SkySettings, base: HTMLCanvasElement, file: HTMLCanvasElement | null) => void) {
  const base = skyMask(src);
  const k = Math.min(1, 1200 / Math.max(src.width, src.height));
  const pw = Math.round(src.width * k),
    ph = Math.round(src.height * k);
  const small = (c: HTMLCanvasElement) => {
    const o = canvas(pw, ph);
    const g = ctx2d(o);
    g.imageSmoothingQuality = "high";
    g.drawImage(c, 0, 0, pw, ph);
    return o;
  };
  const srcS = small(src),
    baseS = small(base);
  const s: SkySettings = { ...SKY_DEFAULT };
  let file: HTMLCanvasElement | null = null;
  const view = canvas(pw, ph);
  const render = () => {
    const L = skyLayers(srcS, baseS, s, file);
    const g = ctx2d(view);
    g.clearRect(0, 0, pw, ph);
    g.drawImage(srcS, 0, 0);
    g.drawImage(L.edge, 0, 0);
    // lighting over the foreground (soft light), then the sky through its mask
    const lt = canvas(pw, ph);
    const lg = ctx2d(lt);
    lg.drawImage(L.light, 0, 0);
    lg.globalCompositeOperation = "destination-in";
    lg.drawImage(L.lightMask, 0, 0);
    g.globalAlpha = s.light / 100;
    g.globalCompositeOperation = "soft-light";
    g.drawImage(lt, 0, 0);
    g.globalAlpha = 1;
    g.globalCompositeOperation = "source-over";
    const sk = canvas(pw, ph);
    const sg = ctx2d(sk);
    sg.drawImage(L.sky, 0, 0);
    sg.globalCompositeOperation = "destination-in";
    sg.drawImage(L.mask, 0, 0);
    g.drawImage(sk, 0, 0);
    sp.repaint();
  };
  let raf = 0;
  const upd = () => {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(render);
  };
  const kinds: [string, string][] = [...SKIES.map((x): [string, string] => [x, t(`sky.${x}` as never)]), ["file", t("sky.file")]];
  const panel = h(
    "div",
    { class: "cr-panel" },
    h(
      "label",
      { class: "field" },
      h("span", { class: "flabel" }, t("sky.sky")),
      select(kinds, s.kind, async (v) => {
        if (v === "file") {
          file = await pickFile();
          if (!file) return;
        }
        s.kind = v as SkySettings["kind"];
        upd();
      }),
    ),
    slider(t("sky.shift"), s.shift, -100, 100, (v) => ((s.shift = v), upd())),
    slider(t("sky.fade"), s.fade, 0, 100, (v) => ((s.fade = v), upd())),
    slider(t("sky.bright"), s.bright, -100, 100, (v) => ((s.bright = v), upd())),
    slider(t("sky.temp"), s.temp, -100, 100, (v) => ((s.temp = v), upd())),
    slider(t("sky.scale"), s.scale, 50, 300, (v) => ((s.scale = v), upd())),
    slider(t("sky.light"), s.light, 0, 100, (v) => ((s.light = v), upd())),
    (() => {
      const c = h("input", { type: "checkbox", class: "chk" }) as HTMLInputElement;
      c.addEventListener("change", () => ((s.flip = c.checked), upd()));
      return h("label", { class: "check-line" }, c, h("span", {}, t("sky.flip")));
    })(),
    h("div", { class: "pt-hint" }, t("sky.hint")),
  );
  const sp = workspace(
    t("sky.title"),
    pw,
    ph,
    panel,
    (g, sp) => {
      const [x, y] = sp.toScreen([0, 0]);
      g.drawImage(view, x, y, pw * sp.k(), ph * sp.k());
    },
    (ok) => {
      cancelAnimationFrame(raf);
      if (ok) onOk(s, base, file);
    },
  );
  render();
}

// ------------------------------------------------------------ hair

/**
 * Edges refined by how busy they are: smooth edges stay crisp, busy ones (hair, fur, foliage) get a wide
 * band where coverage is decided by colour.
 */
export function refineHair(src: HTMLCanvasElement, m: HTMLCanvasElement): HTMLCanvasElement {
  const W = m.width,
    H = m.height;
  const r = Math.max(4, Math.round(Math.max(W, H) * 0.012));
  const wide = colourEdge(src, m, r);
  const narrow = colourEdge(src, m, Math.max(2, Math.round(r / 4)));
  // busyness: local variation of the source's brightness, blurred
  const busy = canvas(W, H);
  {
    const g = ctx2d(busy);
    const px = pix(src).data;
    const img = g.createImageData(W, H);
    for (let y = 1; y < H - 1; y++)
      for (let x = 1; x < W - 1; x++) {
        const i = (y * W + x) * 4;
        const l = (o: number) => px[o] * 0.3 + px[o + 1] * 0.59 + px[o + 2] * 0.11;
        const gr = Math.abs(l(i + 4) - l(i - 4)) + Math.abs(l(i + W * 4) - l(i - W * 4));
        img.data[i + 3] = Math.min(255, gr * 3);
      }
    g.putImageData(img, 0, 0);
  }
  const bb = canvas(W, H);
  const bg = ctx2d(bb);
  bg.filter = `blur(${r}px)`;
  bg.drawImage(busy, 0, 0);
  const bp = pix(bb).data,
    wp = pix(wide).data,
    np = pix(narrow).data;
  const out = ctx2d(m).createImageData(W, H);
  for (let i = 3; i < out.data.length; i += 4) {
    const k = Math.min(1, bp[i] / 90);
    out.data[i] = np[i] * (1 - k) + wp[i] * k;
  }
  const c = canvas(W, H);
  ctx2d(c).putImageData(out, 0, 0);
  return c;
}

// ------------------------------------------------------------ skin

/** Where the picture is skin (a soft mask from the colour's chroma, away from strong edges). */
export function skinMap(px: Uint8ClampedArray, w: number, hh: number): Float32Array {
  const m = new Float32Array(w * hh);
  for (let i = 0; i < m.length; i++) {
    const r = px[i * 4],
      g = px[i * 4 + 1],
      b = px[i * 4 + 2];
    const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
    const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
    // the skin cluster in CbCr, with soft edges
    const dcb = (cb - 110) / 18,
      dcr = (cr - 152) / 16;
    const d = dcb * dcb + dcr * dcr;
    m[i] = r > 60 && r > b ? Math.max(0, Math.min(1, 1.6 - d)) : 0;
  }
  return m;
}

export interface SkinSettings {
  smooth: number; // 0…100
  detail: number; // 0…100: fine texture kept
  radius: number; // px at full size
  tone: number; // -100…100: evens out colour blotches
}
export const SKIN_DEFAULT: SkinSettings = { smooth: 50, detail: 40, radius: 8, tone: 30 };

/** Frequency separation on skin: the even tones smoothed edge-aware, the fine texture kept by `detail`. */
export function smoothSkin(src: HTMLCanvasElement, s: SkinSettings, scale = 1): HTMLCanvasElement {
  const W = src.width,
    H = src.height;
  const img = pix(src);
  const px = img.data;
  const skin = skinMap(px, W, H);
  const r = Math.max(1, s.radius * scale);
  // low frequencies: an edge-aware blur (the browser's blur, weighted back by how different each pixel is)
  const bl = canvas(W, H);
  const bg = ctx2d(bl);
  bg.filter = `blur(${r}px)`;
  bg.drawImage(src, 0, 0);
  const low = pix(bl).data;
  const fine = canvas(W, H);
  const fg = ctx2d(fine);
  fg.filter = `blur(${Math.max(0.6, r / 6)}px)`;
  fg.drawImage(src, 0, 0);
  const mid = pix(fine).data;
  const sm = s.smooth / 100,
    det = s.detail / 100,
    tone = s.tone / 100;
  const out = new ImageData(new Uint8ClampedArray(px), W, H);
  const o = out.data;
  for (let i = 0; i < skin.length; i++) {
    const k = skin[i] * sm;
    if (k <= 0.01) continue;
    const j = i * 4;
    for (let c = 0; c < 3; c++) {
      const orig = px[j + c];
      const lo = low[j + c];
      // the edge stop: a big difference from the blur is a feature (eyes, lips), not a blemish
      const diff = Math.abs(orig - lo);
      const keepEdge = Math.min(1, Math.max(0, (diff - 28) / 30));
      const hiFine = orig - mid[j + c]; // pores and fine texture
      let v = lo + hiFine * det;
      // tone evening: the colour pulled towards the blurred colour, the brightness kept
      v = v + (lo - v) * tone * 0.5;
      const kk = k * (1 - keepEdge);
      o[j + c] = orig + (v - orig) * kk;
    }
  }
  const c = canvas(W, H);
  ctx2d(c).putImageData(out, 0, 0);
  return c;
}

/** Filter → Skin Smoothing: the window with a preview. */
export function skinDialog(src: HTMLCanvasElement, onOk: (s: SkinSettings) => void) {
  const k = Math.min(1, 1200 / Math.max(src.width, src.height));
  const pw = Math.round(src.width * k),
    ph = Math.round(src.height * k);
  const small = canvas(pw, ph);
  {
    const g = ctx2d(small);
    g.imageSmoothingQuality = "high";
    g.drawImage(src, 0, 0, pw, ph);
  }
  const s = { ...SKIN_DEFAULT };
  let view = smoothSkin(small, s, k);
  let showMask = false;
  let raf = 0;
  const upd = () => {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => {
      view = smoothSkin(small, s, k);
      sp.repaint();
    });
  };
  const maskView = () => {
    const c = canvas(pw, ph);
    const m = skinMap(pix(small).data, pw, ph);
    const img = ctx2d(c).createImageData(pw, ph);
    for (let i = 0; i < m.length; i++) {
      img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = m[i] * 255;
      img.data[i * 4 + 3] = 255;
    }
    ctx2d(c).putImageData(img, 0, 0);
    return c;
  };
  const mv = maskView();
  const chk = h("input", { type: "checkbox", class: "chk" }) as HTMLInputElement;
  chk.addEventListener("change", () => ((showMask = chk.checked), sp.repaint()));
  const panel = h(
    "div",
    { class: "cr-panel" },
    slider(t("skin.smooth"), s.smooth, 0, 100, (v) => ((s.smooth = v), upd())),
    slider(t("skin.detail"), s.detail, 0, 100, (v) => ((s.detail = v), upd())),
    slider(t("skin.radius"), s.radius, 1, 40, (v) => ((s.radius = v), upd())),
    slider(t("skin.tone"), s.tone, 0, 100, (v) => ((s.tone = v), upd())),
    h("label", { class: "check-line" }, chk, h("span", {}, t("skin.showMask"))),
    h("div", { class: "pt-hint" }, t("skin.hint")),
  );
  const sp = workspace(
    t("skin.title"),
    pw,
    ph,
    panel,
    (g, sp) => {
      const [x, y] = sp.toScreen([0, 0]);
      g.drawImage(showMask ? mv : view, x, y, pw * sp.k(), ph * sp.k());
    },
    (ok) => {
      cancelAnimationFrame(raf);
      if (ok) onOk(s);
    },
  );
}
