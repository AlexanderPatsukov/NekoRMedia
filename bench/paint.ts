// Paint: how long a brush frame, the filters, the eyedropper, selections and Liquify take on big pictures with ten
// layers, and how many pixels go between the graphics card and memory meanwhile (getImageData / putImageData /
// readPixels). Driven through the editor's dev handle (window.__paint) and real pointer events on its canvas.
import { ADJ_KINDS, applyAdj, defaultAdj } from "../src/paint/adjust";
import { rgbOf } from "../src/paint/brush";
import { canvas, ctx2d } from "../src/paint/doc";
import { FILTERS, cpuFilter, type FilterKind } from "../src/paint/filters";
import { gpuAdj, gpuFilter, gpuReadView, gpuState } from "../src/paint/gpu";
import { t } from "../src/i18n";
import { errText, frame, frames, inFrame, log, mb, memory, ms, reads, readsNow, resetReads, sleep, stats, table, type Stats } from "./lib";

const P = () => (window as any).__paint;
const nv = () => (window as any).__nv;

/** Waits for the graphics card to finish what was asked of `c` (by reading one pixel back, not counted). */
function settle(c: CanvasImageSource | null) {
  if (!c) return;
  const on = reads.on;
  reads.on = false;
  const o = document.createElement("canvas");
  o.width = o.height = 1;
  const g = o.getContext("2d", { willReadFrequently: true })!;
  g.drawImage(c, 0, 0, 1, 1, 0, 0, 1, 1);
  g.getImageData(0, 0, 1, 1);
  reads.on = on;
}

/** A document of `w`×`w` with a gradient background and nine layers of shapes (some multiply / screen, some 80%). */
function makeDoc(w: number, depth: 8 | 16) {
  const p = P();
  const d = new p.PaintDoc(`bench ${w}² ${depth}-bit`, w, w, "#ffffff", depth);
  const bg = ctx2d(d.layers[0].canvas);
  const gr = bg.createLinearGradient(0, 0, w, w);
  gr.addColorStop(0, "#3a6ea5");
  gr.addColorStop(1, "#f2c14e");
  bg.fillStyle = gr;
  bg.fillRect(0, 0, w, w);
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 1; i < 10; i++) {
    const l = d.makeLayer(`Layer ${i}`);
    const g = ctx2d(l.canvas);
    for (let k = 0; k < 24; k++) {
      g.fillStyle = `hsla(${Math.floor(rnd() * 360)}, 70%, 55%, ${0.3 + rnd() * 0.6})`;
      g.beginPath();
      g.ellipse(rnd() * w, rnd() * w, (0.03 + rnd() * 0.15) * w, (0.03 + rnd() * 0.15) * w, rnd() * 3, 0, Math.PI * 2);
      g.fill();
    }
    if (i % 3 === 1) l.blend = "multiply";
    if (i % 3 === 2) l.blend = "screen";
    if (i % 4 === 0) l.opacity = 0.8;
    d.layers.push(l);
  }
  d.active = d.layers[d.layers.length - 1].id;
  d.touch();
  return d;
}

const stage = () => document.querySelector(".paint canvas.pt-canvas") as HTMLCanvasElement;
function pointer(el: Element, type: string, x: number, y: number, down: boolean) {
  el.dispatchEvent(
    new PointerEvent(type, { clientX: x, clientY: y, pointerId: 1, pointerType: "mouse", isPrimary: true, button: type === "pointermove" ? -1 : 0, buttons: down ? 1 : 0, pressure: down ? 0.5 : 0, bubbles: true, cancelable: true }),
  );
}
/** Points of a looping drag over the middle of `el`, `n` of them, `step` css pixels apart on average. */
function path(el: Element, n: number, scale = 0.32): [number, number][] {
  const r = el.getBoundingClientRect();
  const cx = r.left + r.width / 2,
    cy = r.top + r.height / 2,
    s = Math.min(r.width, r.height) * scale;
  return Array.from({ length: n }, (_, i) => {
    const a = (i / n) * Math.PI * 2;
    return [cx + Math.sin(a) * s, cy + Math.sin(a * 2) * s * 0.6] as [number, number];
  });
}

interface Drag {
  /** the move handler's own time per event */
  handler: Stats;
  /** the frame's main-thread work before the next event (the redraw the move asked for) */
  redraw: Stats;
  /** handler + redraw: one brush frame */
  frame: Stats;
  /** time between frames (above the display's interval means frames were missed) */
  gap: Stats;
  /** pointer up: the stroke goes into the layer and the history */
  up: number;
  reads: ReturnType<typeof readsNow>;
}
/** A drag of `n` moves, one per frame, timed. */
async function drag(el: Element, pts: [number, number][]): Promise<Drag> {
  const handler: number[] = [],
    redraw: number[] = [],
    gap: number[] = [];
  resetReads();
  reads.on = true;
  let last = await frame();
  pointer(el, "pointerdown", ...pts[0], true);
  for (let i = 1; i < pts.length; i++) {
    const ts = await frame();
    if (i > 1) {
      redraw.push(inFrame());
      gap.push(ts - last);
    }
    last = ts;
    const t0 = performance.now();
    pointer(el, "pointermove", ...pts[i], true);
    handler.push(performance.now() - t0);
  }
  await frame();
  redraw.push(inFrame());
  const t0 = performance.now();
  pointer(el, "pointerup", ...pts[pts.length - 1], false);
  await frame();
  const up = performance.now() - t0 + inFrame();
  await frames(2);
  reads.on = false;
  const fr = handler.slice(0, redraw.length).map((h, i) => h + redraw[i]);
  return { handler: stats(handler), redraw: stats(redraw), frame: stats(fr), gap: stats(gap), up, reads: readsNow() };
}

/** Times `fn` until its result is on the graphics card (or in memory), with readbacks counted. */
function timed<T>(fn: () => T, out?: (r: T) => CanvasImageSource | null): { ms: number; r: T; reads: ReturnType<typeof readsNow> } {
  resetReads();
  reads.on = true;
  const t0 = performance.now();
  const r = fn();
  if (out) settle(out(r));
  const t1 = performance.now() - t0;
  reads.on = false;
  return { ms: t1, r, reads: readsNow() };
}

interface SizeResult {
  size: string;
  make: number;
  memMB: number | null;
  /** all ten layers composed again where the stage composes them (on the card when it can) */
  composite: number;
  /** the composed picture brought up to memory, as saving, copying or a 2D fallback needs it */
  readBack: number;
  strokes: { brush: number; d: Drag }[];
  picks: { all: boolean; s: Stats; reads: number }[];
  sel: { name: string; ms: number; reads: string }[];
  liquify: { open: number; d: Drag | null; err?: string };
  error?: string;
}
interface FilterRow {
  name: string;
  gpu: boolean;
  t4k: number;
  t8k: number | null;
  reads: string;
}

function readsCell(r: ReturnType<typeof readsNow>) {
  const n = r.get + r.gl;
  return n ? `${n} (${mb(r.getMB + r.glMB)} MB)` : "0";
}

async function oneSize(w: number, depth: 8 | 16): Promise<SizeResult> {
  const p = P();
  const res: SizeResult = { size: `${w}² ${depth}-bit`, make: 0, memMB: null, composite: 0, readBack: 0, strokes: [], picks: [], sel: [], liquify: { open: 0, d: null } };
  log(`paint ${res.size}: making the picture`);
  const t0 = performance.now();
  const d = makeDoc(w, depth);
  p.addDoc(d);
  await frames(3);
  res.make = performance.now() - t0;
  const m = await memory();
  res.memMB = m ? m.ws / 1e6 : null;
  // the stage's composition: the document marked changed, composed again, and one pixel read to wait for the card
  res.composite = timed(() => {
    d.rev++;
    p.picture();
    gpuReadView([0, 0, 1, 1]);
  }).ms;
  d.rev++;
  p.picture();
  res.readBack = timed(() => p.composite(), (c) => c).ms;
  const el = stage();
  // brush strokes: a small and a big brush, 120 moves each
  p.setTool("brush");
  for (const frac of [0.01, 0.1]) {
    p.B().size = Math.max(2, Math.round(w * frac));
    log(`paint ${res.size}: brush ${p.B().size} px`);
    res.strokes.push({ brush: p.B().size, d: await drag(el, path(el, 120)) });
  }
  // eyedropper: one layer, and all layers
  p.setTool("eyedropper");
  for (const all of [false, true]) {
    p.O.sampleAll = all;
    const v: number[] = [];
    resetReads();
    reads.on = true;
    for (const [x, y] of path(el, 20)) {
      const t1 = performance.now();
      pointer(el, "pointerdown", x, y, true);
      pointer(el, "pointerup", x, y, false);
      v.push(performance.now() - t1);
      await frame();
    }
    reads.on = false;
    res.picks.push({ all, s: stats(v), reads: reads.get + reads.gl });
  }
  p.O.sampleAll = false;
  // selections: magic wand click, then the Select menu's commands
  p.setTool("wand");
  {
    const [x, y] = path(el, 4)[1];
    const r = timed(() => {
      pointer(el, "pointerdown", x, y, true);
      pointer(el, "pointerup", x, y, false);
    });
    res.sel.push({ name: "magic wand", ms: r.ms, reads: readsCell(r.reads) });
  }
  const menu = (p.menus() as [string, () => any[]][])[4][1];
  for (const [key, name] of [["pt.selectAll", "select all"], ["pt.invertSel", "invert"], ["pt.selectLayerPixels", "layer pixels"], ["pt.grow", "grow"], ["pt.deselect", "deselect"]] as const) {
    const it = menu().find((x) => x.label === t(key));
    if (!it?.run || it.disabled) continue;
    const r = timed(() => it.run());
    await frame();
    res.sel.push({ name, ms: r.ms + inFrame(), reads: readsCell(r.reads) });
  }
  // Liquify: opening it (the whole layer is read), then a warp drag in its window
  try {
    const fm = (p.menus() as [string, () => any[]][])[5][1];
    const it = fm().find((x) => x.label === t("flt.liquify"));
    const r = timed(() => it.run());
    const view = document.querySelector(".lq-canvas") as HTMLCanvasElement | null;
    res.liquify.open = r.ms;
    if (view) {
      await frames(3);
      res.liquify.d = await drag(view, path(view, 60, 0.25));
      const dlg = view.closest("dialog");
      [...(dlg?.querySelectorAll("button") ?? [])].find((b) => b.textContent === t("dlg.cancel"))?.click();
      await frames(2);
    }
  } catch (e) {
    res.liquify.err = errText(e);
  }
  d.dirty = false;
  p.closeDoc(d);
  await sleep(500);
  return res;
}

/** Every filter (and adjustment) on one layer, on the graphics card where the editor has a version for it. */
async function filtersOn(sizes: number[]): Promise<FilterRow[]> {
  const rows: FilterRow[] = [];
  const src: Record<number, HTMLCanvasElement> = {};
  for (const w of sizes) {
    const c = canvas(w, w, false);
    const g = ctx2d(c);
    const gr = g.createRadialGradient(w / 2, w / 2, 0, w / 2, w / 2, w * 0.7);
    gr.addColorStop(0, "#e8d5b7");
    gr.addColorStop(1, "#1f3b57");
    g.fillStyle = gr;
    g.fillRect(0, 0, w, w);
    g.fillStyle = "#c0392b";
    for (let i = 0; i < 40; i++) g.fillRect((i * 97) % w, (i * 53) % w, w / 20, w / 30);
    src[w] = c;
  }
  const cols: [[number, number, number], [number, number, number]] = [rgbOf("#000000"), rgbOf("#ffffff")];
  const fc = { color: "#000000", color2: "#ffffff" };
  for (const kind of Object.keys(FILTERS) as FilterKind[]) {
    const def = FILTERS[kind];
    const v = def.params.map((q) => q[3]);
    const choice = def.choice ? def.choice[1][0][0] : 0;
    const row: FilterRow = { name: t(def.label).replace(/…$/, ""), gpu: false, t4k: NaN, t8k: null, reads: "" };
    for (const w of sizes) {
      log(`paint filters: ${kind} ${w}²`);
      if (w !== sizes[0] && !(row.t4k < 8000)) break;
      try {
        let gpu = false;
        const r = timed(
          () => {
            const fast = gpuFilter(kind, src[w], v, choice, cols);
            gpu = !!fast;
            return fast ?? cpuFilter(kind, src[w], v, choice, fc);
          },
          (c) => c,
        );
        if (w === sizes[0]) {
          row.t4k = r.ms;
          row.gpu = gpu;
          row.reads = readsCell(r.reads);
        } else row.t8k = r.ms;
      } catch (e) {
        row.reads = errText(e);
      }
      await frame();
    }
    rows.push(row);
  }
  for (const kind of ADJ_KINDS) {
    const row: FilterRow = { name: `${t("pt.adjustments")}: ${kind}`, gpu: false, t4k: NaN, t8k: null, reads: "" };
    for (const w of sizes) {
      if (w !== sizes[0] && !(row.t4k < 8000)) break;
      try {
        // as the editor runs it (runAdj): on the card where it can
        let gpu = false;
        const r = timed(
          () => {
            const fast = gpuAdj(src[w], defaultAdj(kind));
            gpu = !!fast;
            return fast ?? applyAdj(src[w], defaultAdj(kind));
          },
          (c) => c,
        );
        if (w === sizes[0]) {
          row.t4k = r.ms;
          row.gpu = gpu;
          row.reads = readsCell(r.reads);
        } else row.t8k = r.ms;
      } catch (e) {
        row.reads = errText(e);
      }
      await frame();
    }
    rows.push(row);
  }
  return rows;
}

export async function benchPaint(): Promise<{ md: string; json: unknown }> {
  nv().setWorkspace("paint");
  await frames(5);
  const sizes: SizeResult[] = [];
  for (const [w, depth] of [[4000, 8], [8000, 8], [4000, 16]] as const) {
    try {
      sizes.push(await oneSize(w, depth));
    } catch (e) {
      sizes.push({ size: `${w}² ${depth}-bit`, make: 0, memMB: null, composite: 0, readBack: 0, strokes: [], picks: [], sel: [], liquify: { open: 0, d: null }, error: errText(e) });
    }
  }
  const filters = await filtersOn([4000, 8000]);
  const md: string[] = ["## Рисовалка", ""];
  md.push(`Видеокарта для рисовалки: ${gpuState.ok ? "есть" : "нет"} (float ${gpuState.float ? "да" : "нет"}, до ${gpuState.maxSize} px${gpuState.error ? `, ${gpuState.error}` : ""}).`, "");
  md.push("### Картинка из 10 слоёв", "");
  md.push(
    table(
      ["Картинка", "Создание, мс", "Память, МБ", "Сведение слоёв, мс", "Вся картинка с карты в память, мс", "Ошибка"],
      sizes.map((s) => [s.size, ms(s.make), s.memMB === null ? "–" : mb(s.memMB), ms(s.composite), ms(s.readBack), s.error ?? ""]),
    ),
    "",
  );
  md.push("### Кисть (120 движений, по одному на кадр)", "");
  md.push(
    table(
      ["Картинка", "Кисть, px", "Кадр p50/p95/max, мс", "Обработчик p95", "Перерисовка p95", "Промежуток кадров p95", "Отпускание, мс", "Чтения с видеокарты", "putImageData"],
      sizes.flatMap((s) =>
        s.strokes.map((k) => [s.size, k.brush, `${ms(k.d.frame.p50)} / ${ms(k.d.frame.p95)} / ${ms(k.d.frame.max)}`, ms(k.d.handler.p95), ms(k.d.redraw.p95), ms(k.d.gap.p95), ms(k.d.up), readsCell(k.d.reads), `${k.d.reads.put} (${mb(k.d.reads.putMB)} MB)`]),
      ),
    ),
    "",
  );
  md.push("### Пипетка (20 щелчков)", "");
  md.push(table(["Картинка", "Слои", "p50 / p95 / max, мс", "Чтений"], sizes.flatMap((s) => s.picks.map((k) => [s.size, k.all ? "все" : "один", `${ms(k.s.p50)} / ${ms(k.s.p95)} / ${ms(k.s.max)}`, k.reads]))), "");
  md.push("### Выделение", "");
  md.push(table(["Картинка", "Команда", "мс", "Чтения"], sizes.flatMap((s) => s.sel.map((k) => [s.size, k.name, ms(k.ms), k.reads]))), "");
  md.push("### Пластика", "");
  md.push(
    table(
      ["Картинка", "Открытие, мс", "Кадр p50/p95, мс", "Чтения при открытии и в движении"],
      sizes.map((s) => [s.size, ms(s.liquify.open), s.liquify.d ? `${ms(s.liquify.d.frame.p50)} / ${ms(s.liquify.d.frame.p95)}` : s.liquify.err ?? "–", s.liquify.d ? readsCell(s.liquify.d.reads) : "–"]),
    ),
    "",
  );
  md.push("### Фильтры и коррекции (один слой)", "");
  md.push(table(["Фильтр", "Где", "4000², мс", "8000², мс", "Чтения на 4000²"], filters.map((f) => [f.name, f.gpu ? "GPU" : "CPU", ms(f.t4k), f.t8k === null ? "–" : ms(f.t8k), f.reads])), "");
  return { md: md.join("\n"), json: { gpu: { ...gpuState }, sizes, filters } };
}
