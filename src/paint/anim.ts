// Frame animation (Window → Timeline): frames are states of the layers (visibility, position, opacity and
// style, as a layer comp keeps them) with a delay each. The document's layers are always in the shown frame's
// state; leaving a frame remembers what was changed in it. Tween makes the frames between two, and the
// animation exports as GIF (own LZW encoder, median-cut palette, optional dithering, changed-area frames) or
// APNG (the browser's PNG encoder per frame, its IDAT data turned into fdAT chunks).
import { save } from "@tauri-apps/plugin-dialog";
import { api } from "../backend";
import { t } from "../i18n";
import { uid } from "../model";
import { dialog, h, iconButton, select, toast } from "../ui";
import { canvas, ctx2d, type AnimFrame, type LayerComp, type PaintDoc } from "./doc";
import { canvasBytes } from "./io";
import { crc32 } from "./icc";
import { writeSafely } from "./prefs";

export interface AnimHost {
  doc: () => PaintDoc | null;
  changed: () => void;
  /** redraws the canvas only (playback) */
  draw: () => void;
}

// ------------------------------------------------------------ frames

/** Keeps what the layers look like now in the shown frame. */
export function captureFrame(d: PaintDoc) {
  const f = d.frames[d.frame];
  if (f) f.state = d.compOf("", true, true, true, f.state.id);
}
/** Shows frame `i`: the shown one remembers its state, then the layers take frame i's. */
export function goFrame(d: PaintDoc, i: number, capture = true) {
  if (!d.frames.length) return;
  if (capture) captureFrame(d);
  d.frame = Math.max(0, Math.min(d.frames.length - 1, i));
  d.applyState(d.frames[d.frame].state);
}
function newFrame(d: PaintDoc, delay = 100): AnimFrame {
  return { id: uid("frame"), delay, state: d.compOf("", true, true, true) };
}
/** Starts an animation with the layers as they are (the first frame). */
export function ensureFrames(d: PaintDoc) {
  if (!d.frames.length) {
    d.frames = [newFrame(d)];
    d.frame = 0;
  }
}
/** A copy of the shown frame after it, which is then shown. */
export function duplicateFrame(d: PaintDoc) {
  ensureFrames(d);
  captureFrame(d);
  const f = d.frames[d.frame];
  const n: AnimFrame = { id: uid("frame"), delay: f.delay, state: structuredCloneState(f.state) };
  d.frames.splice(d.frame + 1, 0, n);
  d.frame++;
  d.touch();
}
function structuredCloneState(s: LayerComp): LayerComp {
  const layers: LayerComp["layers"] = {};
  for (const [k, v] of Object.entries(s.layers)) layers[k] = { ...v, at: v.at ? [v.at[0], v.at[1]] : undefined };
  return { ...s, id: uid("comp"), layers };
}
export function deleteFrame(d: PaintDoc) {
  if (d.frames.length <= 1) {
    d.frames = [];
    d.frame = 0;
  } else {
    d.frames.splice(d.frame, 1);
    goFrame(d, Math.min(d.frame, d.frames.length - 1), false);
  }
  d.touch();
}
/**
 * Make Frames From Layers: one frame per layer, showing that layer alone (with the bottom layer under all of
 * them when `keepBottom`).
 */
export function framesFromLayers(d: PaintDoc, keepBottom: boolean) {
  const top = d.layers.filter((l) => !l.parent);
  if (!top.length) return;
  // the layer list is bottom first: the animation runs bottom → top, as Photoshop makes it
  const order = top;
  const bottom = keepBottom ? order[0] : null;
  const frames: AnimFrame[] = [];
  for (const l of keepBottom ? order.slice(1) : order) {
    const st = d.compOf("", true, true, true);
    for (const x of top) st.layers[x.id] = { ...st.layers[x.id], visible: x.id === l.id || x.id === bottom?.id };
    frames.push({ id: uid("frame"), delay: 100, state: st });
  }
  if (!frames.length) return;
  d.push(t("an.fromLayers"));
  d.frames = frames;
  goFrame(d, 0, false);
  d.touch();
}
/**
 * Tween: `n` frames between the shown frame and the next, the layers' position and opacity going in steps
 * (a layer appearing or disappearing fades).
 */
export function tween(d: PaintDoc, n: number) {
  captureFrame(d);
  const a = d.frames[d.frame],
    b = d.frames[(d.frame + 1) % d.frames.length];
  if (!a || !b || a === b || n < 1) return;
  const mid: AnimFrame[] = [];
  for (let k = 1; k <= n; k++) {
    const f = k / (n + 1);
    const st = structuredCloneState(a.state);
    for (const [id, sa] of Object.entries(a.state.layers)) {
      const sb = b.state.layers[id];
      if (!sb) continue;
      const oa = sa.visible ? (sa.opacity ?? 1) : 0,
        ob = sb.visible ? (sb.opacity ?? 1) : 0;
      const o = oa + (ob - oa) * f;
      const at: [number, number] | undefined = sa.at && sb.at ? [Math.round(sa.at[0] + (sb.at[0] - sa.at[0]) * f), Math.round(sa.at[1] + (sb.at[1] - sa.at[1]) * f)] : sa.at;
      st.layers[id] = { ...sa, visible: o > 0.001, opacity: o > 0.001 ? o : (sa.opacity ?? 1), at };
    }
    mid.push({ id: uid("frame"), delay: a.delay, state: st });
  }
  d.push(t("an.tween"));
  d.frames.splice(d.frame + 1, 0, ...mid);
  d.touch();
}

/** Every frame flattened (the shown frame's state is kept and put back). */
export function renderFrames(d: PaintDoc, bg: string | null = null): HTMLCanvasElement[] {
  captureFrame(d);
  const saved = d.layers;
  const out: HTMLCanvasElement[] = [];
  try {
    for (const f of d.frames) {
      d.layers = saved;
      d.applyState(f.state);
      out.push(d.flatten(bg));
    }
  } finally {
    d.layers = saved;
  }
  return out;
}

// ------------------------------------------------------------ GIF

/** Median cut: up to `max` colours for the sampled pixels (r, g, b triples). */
function medianCut(samples: Uint8Array, max: number): Uint8Array {
  type Box = { idx: Uint32Array; lo: number[]; hi: number[] };
  const n = samples.length / 3;
  const mk = (idx: Uint32Array): Box => {
    const lo = [255, 255, 255],
      hi = [0, 0, 0];
    for (const i of idx)
      for (let c = 0; c < 3; c++) {
        const v = samples[i * 3 + c];
        if (v < lo[c]) lo[c] = v;
        if (v > hi[c]) hi[c] = v;
      }
    return { idx, lo, hi };
  };
  const all = new Uint32Array(n);
  for (let i = 0; i < n; i++) all[i] = i;
  const boxes: Box[] = [mk(all)];
  while (boxes.length < max) {
    // the box to split: the widest weighted by how many pixels it holds
    let bi = -1,
      best = 0;
    boxes.forEach((b, i) => {
      const r = Math.max(b.hi[0] - b.lo[0], b.hi[1] - b.lo[1], b.hi[2] - b.lo[2]);
      const s = r * Math.sqrt(b.idx.length);
      if (r > 0 && b.idx.length > 1 && s > best) {
        best = s;
        bi = i;
      }
    });
    if (bi < 0) break;
    const b = boxes[bi];
    const ranges = [0, 1, 2].map((c) => b.hi[c] - b.lo[c]);
    const ch = ranges.indexOf(Math.max(...ranges));
    const sorted = Array.from(b.idx).sort((x, y) => samples[x * 3 + ch] - samples[y * 3 + ch]);
    const mid = sorted.length >> 1;
    boxes.splice(bi, 1, mk(Uint32Array.from(sorted.slice(0, mid))), mk(Uint32Array.from(sorted.slice(mid))));
  }
  const pal = new Uint8Array(boxes.length * 3);
  boxes.forEach((b, k) => {
    const s = [0, 0, 0];
    for (const i of b.idx) for (let c = 0; c < 3; c++) s[c] += samples[i * 3 + c];
    for (let c = 0; c < 3; c++) pal[k * 3 + c] = Math.round(s[c] / b.idx.length);
  });
  return pal;
}

/** Nearest palette entry, cached on 6 bits a channel. */
function nearest(pal: Uint8Array) {
  const n = pal.length / 3;
  const cache = new Int16Array(1 << 18).fill(-1);
  return (r: number, g: number, b: number) => {
    const key = ((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2);
    let c = cache[key];
    if (c >= 0) return c;
    let bd = Infinity;
    for (let k = 0; k < n; k++) {
      const dr = pal[k * 3] - r,
        dg = pal[k * 3 + 1] - g,
        db = pal[k * 3 + 2] - b;
      const d = dr * dr * 2 + dg * dg * 4 + db * db * 3;
      if (d < bd) {
        bd = d;
        c = k;
      }
    }
    cache[key] = c;
    return c;
  };
}

/** GIF's LZW: codes of growing width, packed from the low bit, in sub-blocks of up to 255 bytes. */
function lzw(indices: Uint8Array, minSize: number, out: number[]) {
  out.push(minSize);
  const clear = 1 << minSize,
    eoi = clear + 1;
  let size = minSize + 1,
    next = eoi + 1;
  const dict = new Map<number, number>();
  let acc = 0,
    bits = 0;
  const block: number[] = [];
  const emit = (code: number) => {
    acc |= code << bits;
    bits += size;
    while (bits >= 8) {
      block.push(acc & 255);
      acc >>>= 8;
      bits -= 8;
      if (block.length === 255) {
        out.push(255, ...block);
        block.length = 0;
      }
    }
  };
  emit(clear);
  if (!indices.length) {
    emit(eoi);
  } else {
    let cur = indices[0];
    for (let i = 1; i < indices.length; i++) {
      const k = indices[i];
      const key = cur * 4096 + k;
      const got = dict.get(key);
      if (got !== undefined) {
        cur = got;
        continue;
      }
      emit(cur);
      if (next < 4096) {
        dict.set(key, next++);
        // the width grows once a code of the next width can be emitted
        if (next > 1 << size && size < 12) size++;
      } else {
        emit(clear);
        dict.clear();
        size = minSize + 1;
        next = eoi + 1;
      }
      cur = k;
    }
    emit(cur);
    emit(eoi);
  }
  if (bits > 0) block.push(acc & 255);
  for (let i = 0; i < block.length; i += 255) {
    const part = block.slice(i, i + 255);
    out.push(part.length, ...part);
  }
  out.push(0);
}

export interface GifOpts {
  dither: boolean;
  loops: number;
}

/** An animated GIF of the frames (all the same size); delays in milliseconds. */
export function encodeGif(frames: HTMLCanvasElement[], delays: number[], o: GifOpts): Uint8Array {
  const W = frames[0].width,
    H = frames[0].height;
  const px = frames.map((c) => ctx2d(c).getImageData(0, 0, W, H).data);
  // transparency anywhere: full frames each cleared before the next; otherwise only the changed area is stored
  let alpha = false;
  for (const p of px) {
    for (let i = 3; i < p.length; i += 4)
      if (p[i] < 128) {
        alpha = true;
        break;
      }
    if (alpha) break;
  }
  const diff = !alpha && frames.length > 1;
  const TRANS = 255;
  const useTrans = alpha || diff;
  // the palette, from pixels sampled across every frame
  const per = Math.max(1, Math.floor((W * H * frames.length) / 120000));
  const samp: number[] = [];
  for (const p of px)
    for (let i = 0; i < W * H; i += per)
      if (p[i * 4 + 3] >= 128) samp.push(p[i * 4], p[i * 4 + 1], p[i * 4 + 2]);
  if (!samp.length) samp.push(0, 0, 0);
  const pal = medianCut(Uint8Array.from(samp), useTrans ? 255 : 256);
  const near = nearest(pal);
  const bytes: number[] = [];
  const str = (s: string) => {
    for (let i = 0; i < s.length; i++) bytes.push(s.charCodeAt(i));
  };
  const u16 = (v: number) => bytes.push(v & 255, (v >> 8) & 255);
  str("GIF89a");
  u16(W);
  u16(H);
  bytes.push(0xf7, 0, 0);
  for (let k = 0; k < 256; k++) bytes.push(pal[k * 3] ?? 0, pal[k * 3 + 1] ?? 0, pal[k * 3 + 2] ?? 0);
  if (frames.length > 1) {
    bytes.push(0x21, 0xff, 11);
    str("NETSCAPE2.0");
    bytes.push(3, 1);
    u16(o.loops);
    bytes.push(0);
  }
  let prev: Uint8ClampedArray | null = null;
  const err = o.dither ? new Float32Array((W + 2) * 2 * 3) : null;
  frames.forEach((_, fi) => {
    const p = px[fi];
    // the area that changed since the last frame
    let x0 = 0,
      y0 = 0,
      x1 = W - 1,
      y1 = H - 1;
    if (diff && prev) {
      x0 = W;
      y0 = H;
      x1 = -1;
      y1 = -1;
      for (let y = 0; y < H; y++)
        for (let x = 0; x < W; x++) {
          const i = (y * W + x) * 4;
          if (p[i] !== prev[i] || p[i + 1] !== prev[i + 1] || p[i + 2] !== prev[i + 2]) {
            if (x < x0) x0 = x;
            if (x > x1) x1 = x;
            if (y < y0) y0 = y;
            if (y > y1) y1 = y;
          }
        }
      if (x1 < 0) {
        // nothing changed: one transparent pixel holds the delay
        x0 = y0 = x1 = y1 = 0;
      }
    }
    const fw = x1 - x0 + 1,
      fh = y1 - y0 + 1;
    const idx = new Uint8Array(fw * fh);
    if (err) err.fill(0);
    for (let y = 0; y < fh; y++) {
      const row = (y & 1) * (W + 2) * 3,
        nrow = ((y + 1) & 1) * (W + 2) * 3;
      if (err) err.fill(0, nrow, nrow + (W + 2) * 3);
      for (let x = 0; x < fw; x++) {
        const i = ((y + y0) * W + x + x0) * 4;
        if (p[i + 3] < 128 || (diff && prev && fi > 0 && p[i] === prev[i] && p[i + 1] === prev[i + 1] && p[i + 2] === prev[i + 2])) {
          idx[y * fw + x] = TRANS;
          continue;
        }
        let r = p[i],
          g = p[i + 1],
          b = p[i + 2];
        if (err) {
          const e = row + (x + 1) * 3;
          r = Math.max(0, Math.min(255, r + err[e]));
          g = Math.max(0, Math.min(255, g + err[e + 1]));
          b = Math.max(0, Math.min(255, b + err[e + 2]));
        }
        const c = near(r | 0, g | 0, b | 0);
        idx[y * fw + x] = c;
        if (err) {
          // Floyd–Steinberg: the error goes right and to the row below
          const er = r - pal[c * 3],
            eg = g - pal[c * 3 + 1],
            eb = b - pal[c * 3 + 2];
          const add = (o2: number, k: number) => {
            err[o2] += er * k;
            err[o2 + 1] += eg * k;
            err[o2 + 2] += eb * k;
          };
          add(row + (x + 2) * 3, 7 / 16);
          add(nrow + x * 3, 3 / 16);
          add(nrow + (x + 1) * 3, 5 / 16);
          add(nrow + (x + 2) * 3, 1 / 16);
        }
      }
    }
    // graphic control: disposal (1 keep, 2 clear), transparency, delay in 1/100 s
    bytes.push(0x21, 0xf9, 4, ((diff ? 1 : 2) << 2) | (useTrans ? 1 : 0));
    u16(Math.max(2, Math.round(delays[fi] / 10)));
    bytes.push(useTrans ? TRANS : 0, 0);
    bytes.push(0x2c);
    u16(x0);
    u16(y0);
    u16(fw);
    u16(fh);
    bytes.push(0);
    lzw(idx, 8, bytes);
    prev = p;
  });
  bytes.push(0x3b);
  return Uint8Array.from(bytes);
}

// ------------------------------------------------------------ APNG

function chunk(type: string, data: Uint8Array): Uint8Array {
  const c = new Uint8Array(12 + data.length);
  const dv = new DataView(c.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) c[4 + i] = type.charCodeAt(i);
  c.set(data, 8);
  dv.setUint32(8 + data.length, crc32(c.subarray(4, 8 + data.length)));
  return c;
}
function pngChunks(png: Uint8Array): { type: string; data: Uint8Array }[] {
  const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const out: { type: string; data: Uint8Array }[] = [];
  let o = 8;
  while (o + 8 <= png.length) {
    const len = dv.getUint32(o);
    out.push({ type: String.fromCharCode(...png.subarray(o + 4, o + 8)), data: png.subarray(o + 8, o + 8 + len) });
    o += 12 + len;
  }
  return out;
}
/** An animated PNG of the frames (full frames, each replacing the last); delays in milliseconds. */
export async function encodeApng(frames: HTMLCanvasElement[], delays: number[], loops: number): Promise<Uint8Array> {
  const W = frames[0].width,
    H = frames[0].height;
  const parts: Uint8Array[] = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])];
  let seq = 0;
  const u32 = (dv: DataView, o: number, v: number) => dv.setUint32(o, v);
  for (let fi = 0; fi < frames.length; fi++) {
    const ch = pngChunks(await canvasBytes(frames[fi], "image/png"));
    if (fi === 0) {
      parts.push(chunk("IHDR", ch.find((c) => c.type === "IHDR")!.data));
      const ac = new Uint8Array(8);
      const dv = new DataView(ac.buffer);
      u32(dv, 0, frames.length);
      u32(dv, 4, loops);
      parts.push(chunk("acTL", ac));
    }
    const fc = new Uint8Array(26);
    const dv = new DataView(fc.buffer);
    u32(dv, 0, seq++);
    u32(dv, 4, W);
    u32(dv, 8, H);
    u32(dv, 12, 0);
    u32(dv, 16, 0);
    dv.setUint16(20, Math.min(65535, Math.round(delays[fi])));
    dv.setUint16(22, 1000);
    fc[24] = 0; // dispose: none
    fc[25] = 0; // blend: source (replace)
    parts.push(chunk("fcTL", fc));
    for (const c of ch.filter((x) => x.type === "IDAT")) {
      if (fi === 0) parts.push(chunk("IDAT", c.data));
      else {
        const fd = new Uint8Array(4 + c.data.length);
        new DataView(fd.buffer).setUint32(0, seq++);
        fd.set(c.data, 4);
        parts.push(chunk("fdAT", fd));
      }
    }
  }
  parts.push(chunk("IEND", new Uint8Array(0)));
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

// ------------------------------------------------------------ export

/** File → Export → Animation: GIF or APNG of the frames (the picture alone without frames). */
export function exportAnimation(d: PaintDoc) {
  const fmt = select(
    [
      ["gif", "GIF"],
      ["apng", "APNG (PNG)"],
    ],
    "gif",
    () => (dith.disabled = fmt.value !== "gif"),
  );
  const dith = h("input", { type: "checkbox", class: "chk", checked: true }) as HTMLInputElement;
  const loops = select(
    [
      ["0", t("an.forever")],
      ["1", t("an.once")],
      ["3", "3"],
      ["5", "5"],
    ],
    String(d.loops),
    () => {},
  );
  const count = d.frames.length || 1;
  const dl = dialog(
    t("an.export"),
    h(
      "div",
      { class: "pt-filldlg" },
      h("p", { class: "pt-hint" }, t("an.frames", { n: count })),
      h("label", { class: "field" }, h("span", { class: "flabel" }, t("an.format")), fmt),
      h("label", { class: "pt-opt" }, dith, h("span", {}, t("an.dither"))),
      h("label", { class: "field" }, h("span", { class: "flabel" }, t("an.loops")), loops),
    ),
    [
      h("button", { class: "btn", onclick: () => dl.close() }, t("dlg.cancel")),
      h(
        "button",
        {
          class: "btn primary",
          onclick: async () => {
            dl.close();
            const apng = fmt.value === "apng";
            const f = await save({ defaultPath: `${d.name}.${apng ? "png" : "gif"}`, filters: [apng ? { name: "APNG", extensions: ["png", "apng"] } : { name: "GIF", extensions: ["gif"] }] });
            if (!f) return;
            try {
              const frames = d.frames.length ? renderFrames(d) : [d.flatten()];
              const delays = d.frames.length ? d.frames.map((x) => x.delay) : [100];
              const n = Number(loops.value);
              const bytes = apng ? await encodeApng(frames, delays, n) : encodeGif(frames, delays, { dither: dith.checked, loops: n });
              await writeSafely(f, bytes);
              toast(t("pt.exported", { path: f }), "info", { label: t("exp.reveal"), run: () => api.reveal(f) });
            } catch (e) {
              toast(t("pt.saveFailed", { e: String(e) }), "error");
            }
          },
        },
        t("dlg.ok"),
      ),
    ],
  );
}

// ------------------------------------------------------------ the Timeline panel

const DELAYS = [0, 50, 100, 200, 500, 1000, 2000, 5000];
let panel: (HTMLElement & { refresh?: () => void }) | null = null;
let playing: number | null = null;

export function stopPlayback() {
  if (playing !== null) clearTimeout(playing);
  playing = null;
}
function play(host: AnimHost, render: () => void) {
  const d = host.doc();
  if (!d || d.frames.length < 2) return;
  if (playing !== null) {
    stopPlayback();
    render();
    host.changed();
    return;
  }
  captureFrame(d);
  let played = 0;
  const step = () => {
    const doc = host.doc();
    if (doc !== d || !panel) return stopPlayback();
    const nx = (d.frame + 1) % d.frames.length;
    if (nx === 0) played++;
    if (d.loops && played >= d.loops) {
      stopPlayback();
      render();
      host.changed();
      return;
    }
    goFrame(d, nx, false);
    d.touch();
    host.draw();
    render();
    playing = window.setTimeout(step, Math.max(16, d.frames[d.frame].delay));
  };
  playing = window.setTimeout(step, Math.max(16, d.frames[d.frame].delay));
  render();
}

export const timelineOpen = () => !!panel;
export function toggleTimeline(host: AnimHost) {
  if (panel) {
    stopPlayback();
    panel.remove();
    panel = null;
    return;
  }
  const el = h("div", { class: "pt-float pt-anim" }) as HTMLElement & { refresh?: () => void };
  panel = el;
  const thumbs = new Map<string, { key: string; url: string }>();
  const thumb = (d: PaintDoc, f: AnimFrame, i: number) => {
    // drawn from the frame's state; the shown frame is drawn from the layers
    const key = `${d.rev}:${i === d.frame ? "live" : JSON.stringify(f.state.layers).length}`;
    const got = thumbs.get(f.id);
    if (got && got.key === key) return got.url;
    let c: HTMLCanvasElement;
    if (i === d.frame) c = d.flatten();
    else {
      const saved = d.layers;
      try {
        d.applyState(f.state);
        c = d.flatten();
      } finally {
        d.layers = saved;
      }
    }
    const k = Math.min(1, 72 / Math.max(c.width, c.height));
    const tc = canvas(Math.max(1, Math.round(c.width * k)), Math.max(1, Math.round(c.height * k)));
    const g = ctx2d(tc);
    g.imageSmoothingQuality = "high";
    g.drawImage(c, 0, 0, tc.width, tc.height);
    const url = tc.toDataURL();
    thumbs.set(f.id, { key, url });
    return url;
  };
  const render = () => {
    const d = host.doc();
    const head = h("header", { class: "pt-panel-h" }, t("an.timeline"), h("span", { style: "flex:1" }), iconButton("x", t("dlg.close"), () => toggleTimeline(host)));
    el.replaceChildren(head);
    if (!d) {
      el.append(h("p", { class: "pt-hint" }, t("pt.noDoc")));
      return;
    }
    const strip = h("div", { class: "pt-anim-strip" });
    if (!d.frames.length) {
      strip.append(h("button", { class: "btn btn-sm", onclick: () => (ensureFrames(d), d.touch(), host.changed(), render()) }, t("an.create")));
    }
    d.frames.forEach((f, i) => {
      const delay = select(
        DELAYS.map((ms) => [String(ms), ms === 0 ? t("an.noDelay") : `${ms / 1000} s`] as [string, string]),
        String(f.delay),
        (v) => {
          f.delay = Number(v);
          d.touch();
        },
      );
      if (!DELAYS.includes(f.delay)) delay.append(h("option", { value: String(f.delay) }, `${f.delay / 1000} s`)), (delay.value = String(f.delay));
      delay.addEventListener("click", (e) => e.stopPropagation());
      const cell = h(
        "div",
        {
          class: "pt-anim-frame" + (i === d.frame ? " on" : ""),
          onclick: () => {
            stopPlayback();
            if (i === d.frame) return;
            goFrame(d, i);
            d.touch();
            host.changed();
            render();
          },
        },
        h("span", { class: "pt-anim-no" }, String(i + 1)),
        h("img", { src: thumb(d, f, i), draggable: false }),
        delay,
      );
      strip.append(cell);
    });
    const loops = select(
      [
        ["0", t("an.forever")],
        ["1", t("an.once")],
        ["3", "3"],
      ],
      String(d.loops),
      (v) => {
        d.loops = Number(v);
        d.touch();
      },
    );
    if (![0, 1, 3].includes(d.loops)) loops.append(h("option", { value: String(d.loops) }, String(d.loops))), (loops.value = String(d.loops));
    const has = d.frames.length > 0;
    const go = (i: number) => {
      stopPlayback();
      goFrame(d, (i + d.frames.length) % d.frames.length);
      d.touch();
      host.changed();
      render();
    };
    const bar = h(
      "div",
      { class: "pt-anim-bar" },
      loops,
      iconButton("skipBack", t("an.first"), () => go(0)),
      iconButton("left", t("an.prev"), () => go(d.frame - 1)),
      iconButton(playing !== null ? "pause" : "play", t("an.play"), () => play(host, render)),
      iconButton("right", t("an.next"), () => go(d.frame + 1)),
      h("span", { style: "flex:1" }),
      h(
        "button",
        {
          class: "btn btn-sm",
          title: t("an.tween"),
          disabled: d.frames.length < 2,
          onclick: () => {
            const n = Number(prompt(t("an.tweenN"), "3"));
            if (n > 0) {
              tween(d, Math.min(100, Math.round(n)));
              host.changed();
              render();
            }
          },
        },
        t("an.tween"),
      ),
      iconButton("layers", t("an.fromLayers"), () => {
        framesFromLayers(d, confirm(t("an.keepBottom")));
        host.changed();
        render();
      }),
      iconButton("plus", t("an.dup"), () => {
        duplicateFrame(d);
        host.changed();
        render();
      }),
      iconButton("trash", t("an.delete"), () => {
        if (!has) return;
        deleteFrame(d);
        host.changed();
        render();
      }),
      iconButton("download", t("an.export"), () => exportAnimation(d)),
    );
    el.append(strip, bar);
    (strip.querySelector(".on") as HTMLElement | null)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  };
  el.refresh = render;
  render();
  document.body.append(el);
}
/** Redraws the panel (the document changed). */
export function refreshTimeline() {
  if (panel && playing === null) panel.refresh?.();
}
