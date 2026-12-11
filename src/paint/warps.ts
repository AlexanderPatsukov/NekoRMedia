// Edit → Puppet Warp, Edit → Perspective Warp, Edit → Content-Aware Scale and Image → Perspective Crop.
// Each opens a full-window workspace (like Liquify): the picture in the middle, handles on it, settings on the right.
// Puppet warp moves a mesh by pins (moving least squares, rigid: each part turns and shifts but keeps its shape);
// perspective warp maps planes drawn on the picture through homographies; content-aware scale removes or repeats
// the least noticeable seams of pixels.
import { t, type I18nKey } from "../i18n";
import { h, select } from "../ui";
import { canvas, ctx2d, maskBounds, newPix, pixCanvas, readPx, type Px } from "./doc";
import { slider } from "./adjust";

export type P = [number, number];

// ------------------------------------------------------------ geometry

/** The homography taking the four points `s` to the four points `d` (row-major 3×3, h22 = 1). */
export function homography(s: P[], d: P[]): number[] {
  const A: number[][] = [];
  const b: number[] = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = s[i],
      [u, v] = d[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  }
  // Gaussian elimination with partial pivoting
  const n = 8;
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    [A[c], A[p]] = [A[p], A[c]];
    [b[c], b[p]] = [b[p], b[c]];
    const piv = A[c][c] || 1e-12;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = A[r][c] / piv;
      if (!f) continue;
      for (let k = c; k < n; k++) A[r][k] -= f * A[c][k];
      b[r] -= f * b[c];
    }
  }
  const x = b.map((v, i) => v / (A[i][i] || 1e-12));
  return [...x, 1];
}
export const applyH = (m: number[], x: number, y: number): P => {
  const w = m[6] * x + m[7] * y + m[8];
  return [(m[0] * x + m[1] * y + m[2]) / w, (m[3] * x + m[4] * y + m[5]) / w];
};
function insideQuad(q: P[], x: number, y: number): boolean {
  let s = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i],
      b = q[(i + 1) % 4];
    const c = (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
    if (c !== 0) {
      if (s === 0) s = Math.sign(c);
      else if (Math.sign(c) !== s) return false;
    }
  }
  return true;
}

/** Bilinear sample of premultiplied-looking RGBA (weights by alpha so edges do not darken). */
function sampleInto(S: Px, W: number, H: number, x: number, y: number, O: Px, o: number) {
  x -= 0.5;
  y -= 0.5;
  const xa = Math.floor(x),
    ya = Math.floor(y);
  const fx = x - xa,
    fy = y - ya;
  let r = 0,
    g = 0,
    b = 0,
    a = 0;
  for (let n = 0; n < 4; n++) {
    const xx = xa + (n & 1),
      yy = ya + (n >> 1);
    if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
    const wt = (n & 1 ? fx : 1 - fx) * (n >> 1 ? fy : 1 - fy);
    const j = (yy * W + xx) * 4;
    const al = S[j + 3] * wt;
    r += S[j] * al;
    g += S[j + 1] * al;
    b += S[j + 2] * al;
    a += al;
  }
  O[o] = a ? r / a : 0;
  O[o + 1] = a ? g / a : 0;
  O[o + 2] = a ? b / a : 0;
  O[o + 3] = a;
}

/** `src` drawn through a homography (destination → source given as `inv`), only inside the quad `dq`. */
export function warpQuad(S: Px, W: number, H: number, inv: number[], dq: P[], O: Px, OW: number, OH: number) {
  const x0 = Math.max(0, Math.floor(Math.min(...dq.map((p) => p[0])))),
    x1 = Math.min(OW, Math.ceil(Math.max(...dq.map((p) => p[0]))));
  const y0 = Math.max(0, Math.floor(Math.min(...dq.map((p) => p[1])))),
    y1 = Math.min(OH, Math.ceil(Math.max(...dq.map((p) => p[1]))));
  for (let y = y0; y < y1; y++)
    for (let x = x0; x < x1; x++) {
      if (!insideQuad(dq, x + 0.5, y + 0.5)) continue;
      const [sx, sy] = applyH(inv, x + 0.5, y + 0.5);
      sampleInto(S, W, H, sx, sy, O, (y * OW + x) * 4);
    }
}

/** A mesh of (cols+1)×(rows+1) points: the source grid `sp` drawn where `dp` puts it. */
export function meshWarp(S: Px, W: number, H: number, sp: P[], dp: P[], cols: number, rows: number, O: Px, OW: number, OH: number) {
  const tri = (s0: P, s1: P, s2: P, d0: P, d1: P, d2: P) => {
    const den = (d1[1] - d2[1]) * (d0[0] - d2[0]) + (d2[0] - d1[0]) * (d0[1] - d2[1]);
    if (Math.abs(den) < 1e-9) return;
    const bx0 = Math.max(0, Math.floor(Math.min(d0[0], d1[0], d2[0]))),
      bx1 = Math.min(OW - 1, Math.ceil(Math.max(d0[0], d1[0], d2[0])));
    const by0 = Math.max(0, Math.floor(Math.min(d0[1], d1[1], d2[1]))),
      by1 = Math.min(OH - 1, Math.ceil(Math.max(d0[1], d1[1], d2[1])));
    for (let y = by0; y <= by1; y++) {
      const py = y + 0.5;
      for (let x = bx0; x <= bx1; x++) {
        const px = x + 0.5;
        const l0 = ((d1[1] - d2[1]) * (px - d2[0]) + (d2[0] - d1[0]) * (py - d2[1])) / den;
        const l1 = ((d2[1] - d0[1]) * (px - d2[0]) + (d0[0] - d2[0]) * (py - d2[1])) / den;
        const l2 = 1 - l0 - l1;
        if (l0 < -1e-4 || l1 < -1e-4 || l2 < -1e-4) continue;
        sampleInto(S, W, H, l0 * s0[0] + l1 * s1[0] + l2 * s2[0], l0 * s0[1] + l1 * s1[1] + l2 * s2[1], O, (y * OW + x) * 4);
      }
    }
  };
  for (let i = 0; i < rows; i++)
    for (let j = 0; j < cols; j++) {
      const a = i * (cols + 1) + j,
        b = a + 1,
        c = a + cols + 1,
        d = c + 1;
      tri(sp[a], sp[b], sp[d], dp[a], dp[b], dp[d]);
      tri(sp[a], sp[d], sp[c], dp[a], dp[d], dp[c]);
    }
}

/** Moving least squares, rigid: where `v` goes when the pins `p` move to `q`. */
export function mlsRigid(p: P[], q: P[], v: P): P {
  if (!p.length) return v;
  let sw = 0,
    px = 0,
    py = 0,
    qx = 0,
    qy = 0;
  const w: number[] = [];
  for (let i = 0; i < p.length; i++) {
    const d2 = (p[i][0] - v[0]) ** 2 + (p[i][1] - v[1]) ** 2;
    if (d2 < 1e-8) return q[i];
    const wi = 1 / d2;
    w.push(wi);
    sw += wi;
    px += wi * p[i][0];
    py += wi * p[i][1];
    qx += wi * q[i][0];
    qy += wi * q[i][1];
  }
  px /= sw;
  py /= sw;
  qx /= sw;
  qy /= sw;
  // the best rotation (complex form: sum of w · conj(p̂) · q̂)
  let re = 0,
    im = 0;
  for (let i = 0; i < p.length; i++) {
    const ax = p[i][0] - px,
      ay = p[i][1] - py,
      bx = q[i][0] - qx,
      by = q[i][1] - qy;
    re += w[i] * (ax * bx + ay * by);
    im += w[i] * (ax * by - ay * bx);
  }
  const m = Math.hypot(re, im);
  const c = m ? re / m : 1,
    s = m ? im / m : 0;
  const vx = v[0] - px,
    vy = v[1] - py;
  return [qx + c * vx - s * vy, qy + s * vx + c * vy];
}

// ------------------------------------------------------------ the workspace

export interface Space {
  el: HTMLDialogElement;
  view: HTMLCanvasElement;
  /** picture → screen */
  toScreen: (p: P) => P;
  toPic: (x: number, y: number) => P;
  k: () => number;
  repaint: () => void;
  close: (ok: boolean) => void;
}
export function workspace(title: string, W: number, H: number, panel: HTMLElement, draw: (g: CanvasRenderingContext2D, s: Space) => void, done: (ok: boolean) => void): Space {
  const view = h("canvas", { class: "lq-canvas wp-canvas" }) as HTMLCanvasElement;
  const vg = ctx2d(view);
  let k = 1,
    ox = 0,
    oy = 0;
  const s: Space = {
    el: h("dialog", { class: "dlg lq-dlg" }) as HTMLDialogElement,
    view,
    toScreen: (p) => [ox + p[0] * k, oy + p[1] * k],
    toPic: (x, y) => {
      const r = view.getBoundingClientRect();
      return [(x - r.left - ox) / k, (y - r.top - oy) / k];
    },
    k: () => k,
    repaint: () => {
      const dpr = devicePixelRatio || 1;
      vg.setTransform(dpr, 0, 0, dpr, 0, 0);
      vg.fillStyle = "#1a1a1a";
      vg.fillRect(0, 0, view.width, view.height);
      vg.imageSmoothingQuality = "high";
      draw(vg, s);
    },
    close: (ok) => {
      removeEventListener("keydown", keys, true);
      ro.disconnect();
      s.el.close();
      s.el.remove();
      done(ok);
    },
  };
  const layout = () => {
    const r = view.getBoundingClientRect();
    const dpr = devicePixelRatio || 1;
    view.width = Math.max(1, Math.round(r.width * dpr));
    view.height = Math.max(1, Math.round(r.height * dpr));
    k = Math.min(r.width / W, r.height / H) * 0.92;
    ox = (r.width - W * k) / 2;
    oy = (r.height - H * k) / 2;
    s.repaint();
  };
  const keys = (e: KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      s.close(true);
    }
  };
  addEventListener("keydown", keys, true);
  s.el.append(
    h("header", {}, h("h2", {}, title)),
    h("div", { class: "lq-body" }, view, h("div", { class: "lq-panel" }, panel)),
    h("footer", {}, h("button", { class: "btn", onclick: () => s.close(false) }, t("dlg.cancel")), h("button", { class: "btn primary", onclick: () => s.close(true) }, t("dlg.ok"))),
  );
  s.el.addEventListener("cancel", (e) => {
    e.preventDefault();
    s.close(false);
  });
  document.body.append(s.el);
  s.el.showModal();
  const ro = new ResizeObserver(layout);
  ro.observe(view);
  layout();
  return s;
}
const check = (label: I18nKey, on: boolean, set: (v: boolean) => void) => {
  const c = h("input", { type: "checkbox", class: "chk", checked: on }) as HTMLInputElement;
  c.addEventListener("change", () => set(c.checked));
  return h("label", { class: "check-line" }, c, h("span", {}, t(label)));
};
const handle = (g: CanvasRenderingContext2D, p: P, on = false, r = 5) => {
  g.beginPath();
  g.arc(p[0], p[1], r, 0, Math.PI * 2);
  g.fillStyle = on ? "#2d8cff" : "#ffd400";
  g.fill();
  g.lineWidth = 1.5;
  g.strokeStyle = "#000";
  g.stroke();
};
/** Pointer capture (it fails for a pointer that is already up; the drag still works without it). */
const capture = (el: HTMLElement, e: PointerEvent) => {
  try {
    el.setPointerCapture(e.pointerId);
  } catch {}
};
// `readPx` numbers: 16-bit layers keep their precision
const pixelsOf = (c: HTMLCanvasElement) => readPx(c);

// ------------------------------------------------------------ puppet warp

/** Edit → Puppet Warp: click the layer to pin it, drag pins to bend it; Alt-click a pin to remove it. */
export function puppetWarpDialog(src: HTMLCanvasElement, onOk: (out: HTMLCanvasElement) => void) {
  const W = src.width,
    H = src.height;
  const b = maskBounds(src) ?? [0, 0, W, H];
  // the mesh covers the layer's pixels and a margin around them
  const pad = Math.round(Math.max(b[2], b[3]) * 0.15);
  const mx0 = Math.max(0, b[0] - pad),
    my0 = Math.max(0, b[1] - pad);
  const mw = Math.min(W, b[0] + b[2] + pad) - mx0,
    mh = Math.min(H, b[1] + b[3] + pad) - my0;
  let density = 2; // 1 fewer points, 2 normal, 3 more points
  let showMesh = true;
  const S = pixelsOf(src);
  // a small copy for the live preview
  const pk = Math.min(1, 900 / Math.max(mw, mh));
  const small = canvas(Math.max(1, Math.round(W * pk)), Math.max(1, Math.round(H * pk)));
  ctx2d(small).drawImage(src, 0, 0, small.width, small.height);
  const SS = pixelsOf(small);
  const pins: { p: P; q: P }[] = [];
  let grid: { cols: number; rows: number; sp: P[] } = { cols: 1, rows: 1, sp: [] };
  const makeGrid = () => {
    const step = Math.max(4, Math.max(mw, mh) / [0, 18, 32, 56][density]);
    const cols = Math.max(1, Math.round(mw / step)),
      rows = Math.max(1, Math.round(mh / step));
    const sp: P[] = [];
    for (let i = 0; i <= rows; i++) for (let j = 0; j <= cols; j++) sp.push([mx0 + (j / cols) * mw, my0 + (i / rows) * mh]);
    grid = { cols, rows, sp };
  };
  makeGrid();
  const moved = () => {
    const p = pins.map((x) => x.p),
      q = pins.map((x) => x.q);
    return grid.sp.map((v) => mlsRigid(p, q, v));
  };
  const render = (full: boolean): HTMLCanvasElement => {
    const k = full ? 1 : pk;
    const OW = full ? W : small.width,
      OH = full ? H : small.height;
    const out = newPix(OW, OH);
    const sc = (pts: P[]) => pts.map((v) => [v[0] * k, v[1] * k] as P);
    const dp = moved();
    // outside the mesh the layer stays as it is
    const O = out.data;
    const SR = full ? S : SS;
    const RW = full ? W : small.width;
    for (let y = 0; y < OH; y++)
      for (let x = 0; x < OW; x++) {
        const px = x / k,
          py = y / k;
        if (px >= mx0 && px < mx0 + mw && py >= my0 && py < my0 + mh) continue;
        const i = (y * OW + x) * 4,
          j = (y * RW + x) * 4;
        O[i] = SR[j];
        O[i + 1] = SR[j + 1];
        O[i + 2] = SR[j + 2];
        O[i + 3] = SR[j + 3];
      }
    meshWarp(SR, RW, full ? H : small.height, sc(grid.sp), sc(dp), grid.cols, grid.rows, O, OW, OH);
    return pixCanvas(out);
  };
  let preview = render(false);
  let raf = 0;
  const update = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      preview = render(false);
      sp.repaint();
    });
  };
  const panel = h(
    "div",
    { class: "wp-panel" },
    h("label", { class: "field" }, h("span", { class: "flabel" }, t("wp.density")), select([["1", t("wp.fewer")], ["2", t("wp.normal")], ["3", t("wp.more")]], String(density), (v) => ((density = +v), makeGrid(), update()))),
    check("wp.showMesh", showMesh, (v) => ((showMesh = v), sp.repaint())),
    h("button", { class: "btn btn-sm", onclick: () => ((pins.length = 0), update()) }, t("wp.removePins")),
    h("p", { class: "pt-hint" }, t("wp.puppetHint")),
  );
  let drag = -1;
  const sp = workspace(t("wp.puppet"), W, H, panel, (g, s) => {
    const k = s.k();
    const [ox, oy] = s.toScreen([0, 0]);
    g.drawImage(preview, ox, oy, W * k, H * k);
    if (showMesh) {
      const dp = moved();
      g.strokeStyle = "rgba(255,255,255,0.25)";
      g.lineWidth = 1;
      g.beginPath();
      for (let i = 0; i <= grid.rows; i++)
        for (let j = 0; j <= grid.cols; j++) {
          const a = s.toScreen(dp[i * (grid.cols + 1) + j]);
          if (j < grid.cols) {
            const c = s.toScreen(dp[i * (grid.cols + 1) + j + 1]);
            g.moveTo(a[0], a[1]);
            g.lineTo(c[0], c[1]);
          }
          if (i < grid.rows) {
            const c = s.toScreen(dp[(i + 1) * (grid.cols + 1) + j]);
            g.moveTo(a[0], a[1]);
            g.lineTo(c[0], c[1]);
          }
        }
      g.stroke();
    }
    pins.forEach((pn, i) => handle(g, s.toScreen(pn.q), i === drag));
  }, (ok) => {
    cancelAnimationFrame(raf);
    if (ok) onOk(render(true));
  });
  sp.view.addEventListener("pointerdown", (e) => {
    const p = sp.toPic(e.clientX, e.clientY);
    const tol = 8 / sp.k();
    const hit = pins.findIndex((x) => Math.hypot(x.q[0] - p[0], x.q[1] - p[1]) < tol);
    if (hit >= 0 && e.altKey) {
      pins.splice(hit, 1);
      update();
      return;
    }
    if (hit >= 0) drag = hit;
    else {
      // a new pin sits on the picture where it is now (the inverse of the current warp, found by searching the mesh)
      const src0 = pins.length ? unwarp(p) : p;
      pins.push({ p: src0, q: p });
      drag = pins.length - 1;
    }
    capture(sp.view, e);
    sp.repaint();
  });
  sp.view.addEventListener("pointermove", (e) => {
    if (drag < 0 || !e.buttons) return;
    pins[drag].q = sp.toPic(e.clientX, e.clientY);
    update();
  });
  sp.view.addEventListener("pointerup", () => {
    drag = -1;
    sp.repaint();
  });
  /** The source point that the current warp puts at `p` (a few steps of fixed-point iteration). */
  const unwarp = (p: P): P => {
    const ps = pins.map((x) => x.p),
      qs = pins.map((x) => x.q);
    let s: P = [p[0], p[1]];
    for (let i = 0; i < 20; i++) {
      const f = mlsRigid(ps, qs, s);
      s = [s[0] + (p[0] - f[0]), s[1] + (p[1] - f[1])];
    }
    return s;
  };
}

// ------------------------------------------------------------ perspective warp

/** Edit → Perspective Warp: draw planes over the picture (layout), then move their corners (warp). */
export function perspectiveWarpDialog(src: HTMLCanvasElement, onOk: (out: HTMLCanvasElement) => void) {
  const W = src.width,
    H = src.height;
  const S = pixelsOf(src);
  const pk = Math.min(1, 1000 / Math.max(W, H));
  const small = canvas(Math.max(1, Math.round(W * pk)), Math.max(1, Math.round(H * pk)));
  ctx2d(small).drawImage(src, 0, 0, small.width, small.height);
  const SS = pixelsOf(small);
  let mode: "layout" | "warp" = "layout";
  /** corners: where they were drawn and where they are now; planes: four corner indices each (clockwise) */
  const verts: { a: P; b: P }[] = [];
  const planes: number[][] = [];
  const render = (full: boolean): HTMLCanvasElement => {
    const k = full ? 1 : pk;
    const OW = full ? W : small.width,
      OH = full ? H : small.height;
    const SR = full ? S : SS;
    const out = newPix(OW, OH);
    const O = out.data;
    const sc = (p: P): P => [p[0] * k, p[1] * k];
    // pixels outside the planes stay; inside, each plane draws through its homography
    O.set(SR);
    for (const pl of planes) {
      const q = pl.map((i) => sc(verts[i].a));
      for (let y = Math.max(0, Math.floor(Math.min(...q.map((p) => p[1])))); y < Math.min(OH, Math.ceil(Math.max(...q.map((p) => p[1])))); y++)
        for (let x = Math.max(0, Math.floor(Math.min(...q.map((p) => p[0])))); x < Math.min(OW, Math.ceil(Math.max(...q.map((p) => p[0])))); x++)
          if (insideQuad(q, x + 0.5, y + 0.5)) O[(y * OW + x) * 4 + 3] = 0;
    }
    for (const pl of planes) {
      const a = pl.map((i) => sc(verts[i].a)),
        b = pl.map((i) => sc(verts[i].b));
      warpQuad(SR, OW, OH, homography(b, a), b, O, OW, OH);
    }
    return pixCanvas(out);
  };
  let preview = small;
  let raf = 0;
  const update = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      preview = mode === "warp" ? render(false) : small;
      sp.repaint();
    });
  };
  const modeBtns = h("div", { class: "seg" });
  const setMode = (m: typeof mode) => {
    mode = m;
    modeBtns.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.m === m));
    update();
  };
  modeBtns.append(
    h("button", { class: "btn btn-sm on", "data-m": "layout", onclick: () => setMode("layout") }, t("wp.layout")),
    h("button", { class: "btn btn-sm", "data-m": "warp", onclick: () => setMode("warp") }, t("wp.warp")),
  );
  const straighten = (axis: 0 | 1) => {
    // Shift+H / Shift+V in Photoshop: the planes' edges close to vertical (or horizontal) become exactly so
    for (const pl of planes)
      for (let e = 0; e < 4; e++) {
        const i = pl[e],
          j = pl[(e + 1) % 4];
        const dx = verts[j].b[0] - verts[i].b[0],
          dy = verts[j].b[1] - verts[i].b[1];
        if (axis === 0 && Math.abs(dx) < Math.abs(dy) * 0.4) verts[j].b[0] = verts[i].b[0] = (verts[i].b[0] + verts[j].b[0]) / 2;
        if (axis === 1 && Math.abs(dy) < Math.abs(dx) * 0.4) verts[j].b[1] = verts[i].b[1] = (verts[i].b[1] + verts[j].b[1]) / 2;
      }
    update();
  };
  const panel = h(
    "div",
    { class: "wp-panel" },
    modeBtns,
    h("button", { class: "btn btn-sm", onclick: () => straighten(0) }, t("wp.vertical")),
    h("button", { class: "btn btn-sm", onclick: () => straighten(1) }, t("wp.horizontal")),
    h("button", { class: "btn btn-sm", onclick: () => ((verts.length = 0), (planes.length = 0), setMode("layout")) }, t("wp.clearPlanes")),
    h("p", { class: "pt-hint" }, t("wp.perspHint")),
  );
  let drawing: { a: P; b: P } | null = null;
  let drag = -1;
  const sp = workspace(t("wp.perspective"), W, H, panel, (g, s) => {
    const k = s.k();
    const [ox, oy] = s.toScreen([0, 0]);
    g.drawImage(preview, ox, oy, W * k, H * k);
    for (const pl of planes) {
      const pts = pl.map((i) => s.toScreen(mode === "layout" ? verts[i].a : verts[i].b));
      g.beginPath();
      pts.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])));
      g.closePath();
      g.fillStyle = mode === "layout" ? "rgba(45,140,255,0.15)" : "rgba(0,0,0,0)";
      g.fill();
      g.strokeStyle = "#2d8cff";
      g.lineWidth = 1.5;
      g.stroke();
      if (mode === "layout") {
        // a grid inside each plane shows its perspective
        const hm = homography([[0, 0], [1, 0], [1, 1], [0, 1]], pl.map((i) => verts[i].a));
        g.strokeStyle = "rgba(45,140,255,0.45)";
        g.lineWidth = 1;
        g.beginPath();
        for (let n = 1; n < 4; n++) {
          const a1 = s.toScreen(applyH(hm, n / 4, 0)),
            b1 = s.toScreen(applyH(hm, n / 4, 1));
          const a2 = s.toScreen(applyH(hm, 0, n / 4)),
            b2 = s.toScreen(applyH(hm, 1, n / 4));
          g.moveTo(a1[0], a1[1]);
          g.lineTo(b1[0], b1[1]);
          g.moveTo(a2[0], a2[1]);
          g.lineTo(b2[0], b2[1]);
        }
        g.stroke();
      }
    }
    verts.forEach((v, i) => handle(g, s.toScreen(mode === "layout" ? v.a : v.b), i === drag));
    if (drawing) {
      const a = s.toScreen(drawing.a),
        b = s.toScreen(drawing.b);
      g.strokeStyle = "#fff";
      g.setLineDash([4, 3]);
      g.strokeRect(a[0], a[1], b[0] - a[0], b[1] - a[1]);
      g.setLineDash([]);
    }
  }, (ok) => {
    cancelAnimationFrame(raf);
    if (ok) onOk(planes.length ? render(true) : src);
  });
  sp.view.addEventListener("pointerdown", (e) => {
    const p = sp.toPic(e.clientX, e.clientY);
    const tol = 9 / sp.k();
    const hit = verts.findIndex((v) => Math.hypot((mode === "layout" ? v.a : v.b)[0] - p[0], (mode === "layout" ? v.a : v.b)[1] - p[1]) < tol);
    capture(sp.view, e);
    if (hit >= 0) drag = hit;
    else if (mode === "layout") drawing = { a: p, b: p };
  });
  sp.view.addEventListener("pointermove", (e) => {
    if (!e.buttons) return;
    const p = sp.toPic(e.clientX, e.clientY);
    if (drag >= 0) {
      if (mode === "layout") verts[drag].a = verts[drag].b = p;
      else verts[drag].b = p;
      update();
    } else if (drawing) {
      drawing.b = p;
      sp.repaint();
    }
  });
  sp.view.addEventListener("pointerup", () => {
    if (drawing) {
      const { a, b } = drawing;
      drawing = null;
      if (Math.abs(b[0] - a[0]) > 4 && Math.abs(b[1] - a[1]) > 4) {
        const x0 = Math.min(a[0], b[0]),
          x1 = Math.max(a[0], b[0]),
          y0 = Math.min(a[1], b[1]),
          y1 = Math.max(a[1], b[1]);
        const corners: P[] = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
        // a corner dropped near an existing one joins it (planes share edges and move together)
        const tol = 14 / sp.k();
        planes.push(
          corners.map((c) => {
            const near = verts.findIndex((v) => Math.hypot(v.a[0] - c[0], v.a[1] - c[1]) < tol);
            if (near >= 0) return near;
            verts.push({ a: [...c] as P, b: [...c] as P });
            return verts.length - 1;
          }),
        );
      }
    }
    drag = -1;
    sp.repaint();
  });
}

// ------------------------------------------------------------ perspective crop

/** Image → Perspective Crop: the four corners of a tilted rectangle become a straight picture. */
export function perspectiveCropDialog(flat: HTMLCanvasElement, onOk: (corners: P[], w: number, h: number) => void) {
  const W = flat.width,
    H = flat.height;
  const q: P[] = [[W * 0.1, H * 0.1], [W * 0.9, H * 0.1], [W * 0.9, H * 0.9], [W * 0.1, H * 0.9]];
  const outSize = (): [number, number] => [
    Math.round((Math.hypot(q[1][0] - q[0][0], q[1][1] - q[0][1]) + Math.hypot(q[2][0] - q[3][0], q[2][1] - q[3][1])) / 2),
    Math.round((Math.hypot(q[3][0] - q[0][0], q[3][1] - q[0][1]) + Math.hypot(q[2][0] - q[1][0], q[2][1] - q[1][1])) / 2),
  ];
  const info = h("p", { class: "pt-hint" });
  const panel = h("div", { class: "wp-panel" }, info, h("p", { class: "pt-hint" }, t("wp.cropHint")));
  let drag = -1;
  const sp = workspace(t("wp.perspCrop"), W, H, panel, (g, s) => {
    const k = s.k();
    const [ox, oy] = s.toScreen([0, 0]);
    g.drawImage(flat, ox, oy, W * k, H * k);
    const pts = q.map((p) => s.toScreen(p));
    // darken outside the crop
    g.fillStyle = "rgba(0,0,0,0.5)";
    g.beginPath();
    g.rect(ox, oy, W * k, H * k);
    pts.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])));
    g.closePath();
    g.fill("evenodd");
    const hm = homography([[0, 0], [1, 0], [1, 1], [0, 1]], q);
    g.strokeStyle = "rgba(255,255,255,0.5)";
    g.lineWidth = 1;
    g.beginPath();
    for (let n = 1; n < 3; n++) {
      for (const [a, b] of [[applyH(hm, n / 3, 0), applyH(hm, n / 3, 1)], [applyH(hm, 0, n / 3), applyH(hm, 1, n / 3)]]) {
        const A = s.toScreen(a),
          B = s.toScreen(b);
        g.moveTo(A[0], A[1]);
        g.lineTo(B[0], B[1]);
      }
    }
    g.stroke();
    g.strokeStyle = "#fff";
    g.lineWidth = 1.5;
    g.beginPath();
    pts.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])));
    g.closePath();
    g.stroke();
    pts.forEach((p, i) => handle(g, p, i === drag));
    const [ow, oh] = outSize();
    info.textContent = `${ow} × ${oh} px`;
  }, (ok) => {
    if (ok) onOk(q.map((p) => [...p] as P), ...outSize());
  });
  sp.view.addEventListener("pointerdown", (e) => {
    const p = sp.toPic(e.clientX, e.clientY);
    drag = q.findIndex((c) => Math.hypot(c[0] - p[0], c[1] - p[1]) < 12 / sp.k());
    capture(sp.view, e);
  });
  sp.view.addEventListener("pointermove", (e) => {
    if (drag < 0 || !e.buttons) return;
    const p = sp.toPic(e.clientX, e.clientY);
    q[drag] = [Math.max(0, Math.min(W, p[0])), Math.max(0, Math.min(H, p[1]))];
    sp.repaint();
  });
  sp.view.addEventListener("pointerup", () => ((drag = -1), sp.repaint()));
}

/** A picture's quad `q` straightened into a `w`×`h` picture. */
export function unwarpQuad(src: HTMLCanvasElement, q: P[], w: number, h: number): HTMLCanvasElement {
  const S = pixelsOf(src);
  const out = newPix(w, h);
  const inv = homography([[0, 0], [w, 0], [w, h], [0, h]], q);
  warpQuad(S, src.width, src.height, inv, [[0, 0], [w, 0], [w, h], [0, h]], out.data, w, h);
  return pixCanvas(out);
}

// ------------------------------------------------------------ content-aware scale

/** For every pixel, when it would go if vertical seams were taken out one by one (low = early: least noticeable). */
function seamOrder(D: Px, w: number, h: number, protect: Float32Array | null): Int32Array {
  const order = new Int32Array(w * h).fill(-1);
  // the image as columns of indices still present per row
  const idx: Int32Array[] = [];
  for (let y = 0; y < h; y++) {
    const r = new Int32Array(w);
    for (let x = 0; x < w; x++) r[x] = x;
    idx.push(r);
  }
  const lum = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) lum[i] = (D[i * 4] * 0.299 + D[i * 4 + 1] * 0.587 + D[i * 4 + 2] * 0.114) * (D[i * 4 + 3] / 255);
  let cw = w;
  const M = new Float32Array(w * h);
  const E = new Float32Array(w * h);
  for (let n = 0; n < w; n++) {
    // energy of the current image: gradient magnitude (+ protection)
    for (let y = 0; y < h; y++) {
      const r = idx[y],
        up = idx[Math.max(0, y - 1)],
        dn = idx[Math.min(h - 1, y + 1)];
      for (let x = 0; x < cw; x++) {
        const c = r[x];
        const l = lum[y * w + r[Math.max(0, x - 1)]],
          rr = lum[y * w + r[Math.min(cw - 1, x + 1)]];
        const u = lum[Math.max(0, y - 1) * w + up[x]],
          d = lum[Math.min(h - 1, y + 1) * w + dn[x]];
        let e = Math.abs(rr - l) + Math.abs(d - u);
        if (protect) e += protect[y * w + c] * 1e5;
        E[y * w + x] = e;
      }
    }
    // cheapest path top to bottom
    for (let x = 0; x < cw; x++) M[x] = E[x];
    for (let y = 1; y < h; y++)
      for (let x = 0; x < cw; x++) {
        const a = M[(y - 1) * w + Math.max(0, x - 1)],
          b = M[(y - 1) * w + x],
          c = M[(y - 1) * w + Math.min(cw - 1, x + 1)];
        M[y * w + x] = E[y * w + x] + Math.min(a, b, c);
      }
    let bx = 0;
    for (let x = 1; x < cw; x++) if (M[(h - 1) * w + x] < M[(h - 1) * w + bx]) bx = x;
    for (let y = h - 1; y >= 0; y--) {
      const r = idx[y];
      order[y * w + r[bx]] = n;
      r.copyWithin(bx, bx + 1, cw);
      if (y > 0) {
        let nb = bx;
        for (const dx of [-1, 1]) {
          const x2 = bx + dx;
          if (x2 >= 0 && x2 < cw && M[(y - 1) * w + x2] < M[(y - 1) * w + nb]) nb = x2;
        }
        bx = nb;
      }
    }
    cw--;
  }
  return order;
}

/** Width changed to `nw` by seams: computed on a small copy, applied to every row of the full picture. */
function seamWidth(c: HTMLCanvasElement, nw: number, protect: HTMLCanvasElement | null): HTMLCanvasElement {
  const w = c.width,
    h = c.height;
  if (nw === w) return c;
  const s = Math.min(1, 360 / w, 360 / h);
  const sw = Math.max(2, Math.round(w * s)),
    sh = Math.max(2, Math.round(h * s));
  const sm = canvas(sw, sh);
  ctx2d(sm).drawImage(c, 0, 0, sw, sh);
  let pr: Float32Array | null = null;
  if (protect) {
    const pc = canvas(sw, sh);
    ctx2d(pc).drawImage(protect, 0, 0, sw, sh);
    const pd = pixelsOf(pc);
    pr = new Float32Array(sw * sh);
    for (let i = 0; i < sw * sh; i++) pr[i] = pd[i * 4] / 255;
  }
  const ord = seamOrder(pixelsOf(sm), sw, sh, pr);
  const S = pixelsOf(c);
  const out = newPix(Math.max(1, nw), h);
  const O = out.data;
  const keys = new Float64Array(w);
  const ix = new Int32Array(w);
  for (let y = 0; y < h; y++) {
    const yy = Math.min(sh - 1, Math.floor((y + 0.5) * s));
    for (let x = 0; x < w; x++) {
      // the small copy's order, with the position as a tie-break (so a block goes column by column)
      const xs = Math.min(sw - 1, Math.floor((x + 0.5) * s));
      keys[x] = ord[yy * sw + xs] * w + ((x * 7919) % w) / w;
      ix[x] = x;
    }
    const sorted = Array.from(ix).sort((a, b) => keys[a] - keys[b]);
    if (nw < w) {
      const drop = new Uint8Array(w);
      for (let i = 0; i < w - nw; i++) drop[sorted[i]] = 1;
      let o = 0;
      for (let x = 0; x < w; x++)
        if (!drop[x]) {
          O.set(S.subarray((y * w + x) * 4, (y * w + x) * 4 + 4), (y * nw + o) * 4);
          o++;
        }
    } else {
      // repeating seams: each of the first ones is doubled (the copy is the average with its right neighbour)
      const extra = nw - w;
      const dup = new Uint8Array(w);
      for (let i = 0; i < extra; i++) dup[sorted[i % w]]++;
      let o = 0;
      for (let x = 0; x < w; x++) {
        const j = (y * w + x) * 4;
        O.set(S.subarray(j, j + 4), (y * nw + o++) * 4);
        for (let n = 0; n < dup[x] && o < nw; n++) {
          const k = (y * w + Math.min(w - 1, x + 1)) * 4;
          const t2 = (n + 1) / (dup[x] + 1);
          for (let ch = 0; ch < 4; ch++) O[(y * nw + o) * 4 + ch] = S[j + ch] * (1 - t2) + S[k + ch] * t2;
          o++;
        }
      }
    }
  }
  return pixCanvas(out);
}
const transpose = (c: HTMLCanvasElement) => {
  const r = canvas(c.height, c.width);
  const g = ctx2d(r);
  g.setTransform(0, 1, 1, 0, 0, 0);
  g.drawImage(c, 0, 0);
  return r;
};
/** The picture resized to `nw`×`nh`, keeping what matters (and what `protect` marks white) unscaled. */
export function contentAwareScale(c: HTMLCanvasElement, nw: number, nh: number, protect: HTMLCanvasElement | null): HTMLCanvasElement {
  let r = seamWidth(c, nw, protect);
  if (nh !== c.height) {
    const pt = protect ? transpose(protect) : null;
    // the protection follows the width change roughly (scaled)
    let ptw: HTMLCanvasElement | null = null;
    if (pt) {
      ptw = canvas(pt.width, r.width);
      ctx2d(ptw).drawImage(pt, 0, 0, pt.width, r.width);
    }
    r = transpose(seamWidth(transpose(r), nh, ptw));
  }
  return r;
}
/** Skin tones as a protection mask (white = keep). */
export function skinMask(c: HTMLCanvasElement): HTMLCanvasElement {
  const d = pixelsOf(c);
  const out = newPix(c.width, c.height);
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i],
      g = d[i + 1],
      b = d[i + 2];
    const skin = r > 95 && g > 40 && b > 20 && r > g && r > b && r - Math.min(g, b) > 15 && Math.abs(r - g) > 15;
    out.data[i] = out.data[i + 1] = out.data[i + 2] = skin ? 255 : 0;
    out.data[i + 3] = 255;
  }
  return pixCanvas(out);
}

/** Edit → Content-Aware Scale: width and height (%), protection, live preview. */
export function contentScaleDialog(src: HTMLCanvasElement, channels: { name: string; canvas: HTMLCanvasElement }[], onOk: (out: HTMLCanvasElement, w: number, h: number) => void) {
  const b = maskBounds(src) ?? [0, 0, src.width, src.height];
  const crop = canvas(b[2], b[3]);
  ctx2d(crop).drawImage(src, -b[0], -b[1]);
  let pw = 80,
    ph = 100,
    prot = "none";
  const pk = Math.min(1, 700 / Math.max(b[2], b[3]));
  const small = canvas(Math.max(1, Math.round(b[2] * pk)), Math.max(1, Math.round(b[3] * pk)));
  ctx2d(small).drawImage(crop, 0, 0, small.width, small.height);
  const protOf = (c: HTMLCanvasElement): HTMLCanvasElement | null => {
    if (prot === "skin") return skinMask(c);
    const ch = channels.find((x) => x.name === prot);
    if (!ch) return null;
    const m = canvas(c.width, c.height);
    ctx2d(m).drawImage(ch.canvas, -b[0] * (c.width / b[2]), -b[1] * (c.height / b[3]), ch.canvas.width * (c.width / b[2]), ch.canvas.height * (c.height / b[3]));
    return m;
  };
  let preview = small;
  let timer = 0;
  const update = () => {
    clearTimeout(timer);
    timer = window.setTimeout(() => {
      preview = contentAwareScale(small, Math.max(1, Math.round((small.width * pw) / 100)), Math.max(1, Math.round((small.height * ph) / 100)), protOf(small));
      sp.repaint();
    }, 60);
  };
  const panel = h(
    "div",
    { class: "wp-panel" },
    slider(t("wp.width"), pw, 10, 200, (v) => ((pw = v), update())),
    slider(t("wp.height"), ph, 10, 200, (v) => ((ph = v), update())),
    h("label", { class: "field" }, h("span", { class: "flabel" }, t("wp.protect")), select([["none", t("wp.protectNone")], ["skin", t("wp.protectSkin")], ...channels.map((c) => [c.name, c.name] as [string, string])], prot, (v) => ((prot = v), update()))),
    h("p", { class: "pt-hint" }, t("wp.casHint")),
  );
  const W = Math.round(b[2] * 2),
    H = Math.round(b[3] * 2);
  const sp = workspace(t("wp.cas"), W, H, panel, (g, s) => {
    const k = s.k() / pk;
    const [cx, cy] = s.toScreen([W / 2, H / 2]);
    const w = preview.width * k,
      hh = preview.height * k;
    g.drawImage(preview, cx - w / 2, cy - hh / 2, w, hh);
    g.strokeStyle = "rgba(255,255,255,0.4)";
    g.strokeRect(cx - w / 2, cy - hh / 2, w, hh);
  }, (ok) => {
    clearTimeout(timer);
    if (!ok) return;
    const nw = Math.max(1, Math.round((b[2] * pw) / 100)),
      nh = Math.max(1, Math.round((b[3] * ph) / 100));
    const out = contentAwareScale(crop, nw, nh, protOf(crop));
    // centred where the layer's pixels were
    const full = canvas(src.width, src.height);
    ctx2d(full).drawImage(out, Math.round(b[0] + (b[2] - nw) / 2), Math.round(b[1] + (b[3] - nh) / 2));
    onOk(full, nw, nh);
  });
  update();
}
