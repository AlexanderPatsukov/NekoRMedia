// Editing: which formats the preview plays without a remux or a proxy, how long those take, missed frames while
// playing (4K60, three 1080p layers with effects), how fast and how exactly a paused frame is found, the monitor
// against the export (blend modes and effects), sound against picture, and whether memory grows.
import { api, fileUrl } from "../src/backend";
import { exportProject, rasterize, status } from "../src/dialogs";
import { FX, newEffect } from "../src/fx";
import { BLEND_MODES, type YuvFrame } from "../src/gl";
import { RT, importPaths, placeMedia, rt } from "../src/media";
import { newProject, type Clip as PClip } from "../src/model";
import { monitorFrame, step } from "../src/monitor";
import { compare } from "../src/parity";
import { elementFor, framesReceived, nativeVia, onTick, pause, play, setNativeDecode, setPreviewRes, sourceTime, videoFor } from "../src/player";
import { S, emit, setTime } from "../src/store";
import { errText, frame, frames, inFrame, log, mb, memory, ms, sleep, stats, table, until, type BenchConfig, type Clip, type Stats } from "./lib";

/** The api's own functions (bench/run.ts makes the ones that write files do nothing while measuring). */
export const realApi = { ...api };

function fresh(w: number, h: number, fps: number) {
  const p = newProject();
  p.seq = { width: w, height: h, fps, background: "#000000" };
  S.project = p;
  S.time = 0;
  S.selClips = new Set();
  emit("project", "media", "time", "selection", "view");
}

/** The frame number drawn into a bench clip (three grey blocks of 4 bits at the top left); null when unreadable. */
const probe = (() => {
  const c = document.createElement("canvas");
  c.width = 48;
  c.height = 16;
  return { c, g: c.getContext("2d", { willReadFrequently: true })! };
})();
function frameNo(el: TexImageSource | YuvFrame): number | null {
  const level = (v: number) => Math.max(0, Math.min(15, Math.round((v - 8) / 16)));
  // the own decoder's frame: read the blocks' middles straight from its luma (limited range)
  if ("yuv" in el) {
    const B = el.h / 8;
    if (!B) return null;
    let n = 0;
    for (let i = 0; i < 3; i++) n += level(((el.y[Math.floor(B / 2) * el.w + Math.floor((i + 0.5) * B)] - 16) * 255) / 219) * 16 ** i;
    return n;
  }
  if (!(el instanceof HTMLVideoElement)) return null;
  const vh = el.videoHeight;
  if (!vh) return null;
  const B = Math.round(vh / 8);
  probe.g.drawImage(el, 0, 0, 3 * B, B, 0, 0, 48, 16);
  const px = probe.g.getImageData(0, 0, 48, 16).data;
  let n = 0;
  for (let i = 0; i < 3; i++) n += level(px[(8 * 48 + 8 + 16 * i) * 4]) * 16 ** i;
  return n;
}

/** The decoder the monitor uses while measuring: the app's own (ffmpeg) or the webview's <video>. */
type Decoder = "native" | "webview";
let decoder: Decoder = "native";
function useDecoder(d: Decoder) {
  decoder = d;
  setNativeDecode(d === "native");
}
const decoderName = (d: Decoder) => (d === "native" ? "свой (ffmpeg)" : "<video>");

/** Whether `c` shows its picture of source time `t` (within half a frame); the own decoder's time is the frame's start. */
function showing(c: PClip, t: number, fps: number): boolean {
  const v = videoFor(c.id);
  if (!v || v.time === null || (v.el instanceof HTMLVideoElement && !v.fresh)) return false;
  return Math.abs(v.time - t) < 0.5 / fps;
}

async function load(clip: Clip) {
  const before = new Set(RT.keys());
  const t0 = performance.now();
  const [m] = await importPaths([clip.path]);
  if (!m) throw new Error("import failed");
  let built = false;
  const r = rt(m.id);
  // the own decoder reads the original file: no preview file to wait for
  if (decoder === "native") return { m, mode: "оригинал", built: false, prepMs: performance.now() - t0 };
  const waited = await until(() => {
    if (r.progress !== null) built = true;
    return !!r.playUrl || !!r.error;
  }, 15 * 60_000);
  if (r.error) throw new Error(r.error);
  if (waited === null) throw new Error("the preview file was not ready after 15 minutes");
  const url = r.playUrl!;
  const mode = /\.proxy\.mp4/.test(decodeURIComponent(url)) ? "proxy" : /\.remux\./.test(decodeURIComponent(url)) ? "remux" : "direct";
  void before;
  return { m, mode, built, prepMs: performance.now() - t0 };
}

/** Whether WebView2 itself decodes the original file: opened in a bare <video>, frame 30 must show frame 30. */
async function directDecode(clip: Clip): Promise<{ ok: boolean; ms: number; note: string }> {
  const el = document.createElement("video");
  el.crossOrigin = "anonymous";
  el.muted = true;
  el.preload = "auto";
  const t0 = performance.now();
  const res = await new Promise<string>((done) => {
    const to = setTimeout(() => done("no picture in 15 s"), 15000);
    el.onloadeddata = () => (clearTimeout(to), done(""));
    el.onerror = () => (clearTimeout(to), done(el.error?.message || `error ${el.error?.code}`));
    el.src = fileUrl(clip.path);
  });
  const open = performance.now() - t0;
  let note = res;
  let ok = !res;
  if (ok) {
    el.currentTime = 30 / clip.fps;
    const seeked = await new Promise<boolean>((done) => {
      const to = setTimeout(() => done(false), 10000);
      el.onseeked = () => (clearTimeout(to), done(true));
    });
    const n = seeked ? frameNo(el) : null;
    ok = seeked && n !== null && Math.abs(n - 30) <= 1;
    note = !seeked ? "seek did not finish" : ok ? "" : `frame ${n} shown for 30`;
  }
  el.removeAttribute("src");
  el.load();
  return { ok, ms: open, note };
}

interface Play {
  /** frames the decoder dropped / decoded (getVideoPlaybackQuality, all video elements; the own decoder: frames
   * handed over, and none counted as dropped: its misses show in "shown") */
  dropped: number;
  decoded: number;
  /** new frames shown per expected source frame, per element (requestVideoFrameCallback); NaN when it never fired */
  shown: number;
  /** display frames later than 1.5 intervals */
  late: number;
  gaps: Stats;
  /** main-thread time per frame up to and including the monitor's drawing */
  work: Stats;
  /** source time of each element against the playback clock (ms), absolute */
  drift: Stats;
  audioDrift: Stats | null;
}
/** Plays the sequence from `from` for `secs` and watches every element of `clips`. */
async function playFor(clips: PClip[], from: number, secs: number, refresh: number): Promise<Play> {
  setTime(from);
  await until(() => clips.every((c) => c.kind !== "video" || videoFor(c.id)?.time != null), 20000);
  await frames(5);
  const vids = clips.filter((c) => c.kind === "video");
  const els = () => vids.map((c) => videoFor(c.id)?.el).filter((e): e is HTMLVideoElement => e instanceof HTMLVideoElement);
  const fpsOf = (c: PClip) => (c.mediaId && S.project.media.find((m) => m.id === c.mediaId)?.fps) || S.project.seq.fps;
  // the own decoder: frames handed over per clip
  const got = () => vids.map((c) => framesReceived(c.id));
  const q0 = els().map((e) => e.getVideoPlaybackQuality());
  const counts = new Map<HTMLVideoElement, number>();
  let watching = true;
  for (const e of els()) {
    counts.set(e, 0);
    const cb = (_: number, meta: VideoFrameCallbackMetadata) => {
      if (!watching) return;
      counts.set(e, meta.presentedFrames);
      e.requestVideoFrameCallback(cb);
    };
    e.requestVideoFrameCallback(cb);
  }
  const p0 = new Map<HTMLVideoElement, number>();
  const work: number[] = [],
    gaps: number[] = [],
    drift: number[] = [],
    adrift: number[] = [];
  let sampling = false;
  const audio = clips.filter((c) => c.kind === "audio");
  onTick(() => {
    if (!sampling || !S.playing) return;
    work.push(inFrame());
    for (const c of vids) {
      const v = videoFor(c.id);
      const st = sourceTime(c, S.time);
      if (v?.el instanceof HTMLVideoElement) {
        if (v.fresh && !v.el.paused) drift.push(Math.abs(v.el.currentTime - st) * 1000);
      } else if (v && v.time !== null) {
        // a frame shows from its start for one frame: off only outside that
        const end = v.time + 1 / fpsOf(c);
        drift.push((st < v.time ? v.time - st : st > end ? st - end : 0) * 1000);
      }
    }
    for (const c of audio) {
      const el = elementFor(c.id);
      if (el && !el.paused) adrift.push(Math.abs(el.currentTime - sourceTime(c, S.time)) * 1000);
    }
  });
  play(1);
  // the first half second settles (elements start, rates adjust)
  await sleep(500);
  for (const e of els()) p0.set(e, counts.get(e) ?? 0);
  const qs = els().map((e) => e.getVideoPlaybackQuality());
  const g0 = got();
  sampling = true;
  const tStart = performance.now();
  let last = await frame();
  while (performance.now() - tStart < secs * 1000 && S.playing) {
    const ts = await frame();
    gaps.push(ts - last);
    last = ts;
  }
  sampling = false;
  const elapsed = (performance.now() - tStart) / 1000;
  const qe = els().map((e) => e.getVideoPlaybackQuality());
  const g1 = got();
  const shown = vids.flatMap((c, i) => {
    const expected = elapsed * fpsOf(c) * c.speed;
    if (g1[i] !== null && g0[i] !== null) return [(g1[i]! - g0[i]!) / expected];
    const e = videoFor(c.id)?.el;
    if (!(e instanceof HTMLVideoElement)) return [];
    const n = (counts.get(e) ?? 0) - (p0.get(e) ?? 0);
    return [n > 0 ? n / expected : NaN];
  });
  const received = g1.reduce<number>((a, v, i) => a + (v ?? 0) - (g0[i] ?? 0), 0);
  watching = false;
  pause();
  await frames(3);
  void q0;
  return {
    dropped: qe.reduce((a, q, i) => a + q.droppedVideoFrames - qs[i].droppedVideoFrames, 0),
    decoded: qe.reduce((a, q, i) => a + q.totalVideoFrames - qs[i].totalVideoFrames, 0) + received,
    shown: shown.length ? Math.min(...shown) : NaN,
    late: gaps.filter((g) => g > refresh * 1.5).length / Math.max(1, gaps.length),
    gaps: stats(gaps),
    work: stats(work),
    drift: stats(drift),
    audioDrift: audio.length ? stats(adrift) : null,
  };
}

interface Seek {
  latency: Stats;
  exact: number;
  n: number;
  stepLatency: Stats;
  stepExact: number;
  wrong: string[];
}
/** Paused jumps to random frames, then single frame steps: time until the right element shows a picture, and its number. */
async function seeks(c: PClip, fps: number, total: number): Promise<Seek> {
  const lat: number[] = [],
    slat: number[] = [];
  let exact = 0,
    sexact = 0,
    n = 0,
    sn = 0;
  const wrong: string[] = [];
  let seed = 11;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const landed = (k: number) => async () => {
    const t = k / fps;
    const took = await until(() => showing(c, t, fps), 10000);
    await frame();
    const v = videoFor(c.id);
    return { took, got: v ? frameNo(v.el) : null };
  };
  for (let i = 0; i < 16; i++) {
    const k = 6 + Math.floor(rnd() * (total - 12));
    const t0 = performance.now();
    setTime(k / fps);
    const r = await landed(k)();
    n++;
    if (r.took !== null) lat.push(performance.now() - t0);
    if (r.got === k) exact++;
    else if (wrong.length < 4) wrong.push(`${k}→${r.got ?? "?"}`);
  }
  let k = 20;
  setTime(k / fps);
  await landed(k)();
  for (let i = 0; i < 15; i++) {
    k++;
    const t0 = performance.now();
    step(1);
    const r = await landed(k)();
    sn++;
    if (r.took !== null) slat.push(performance.now() - t0);
    if (r.got === k) sexact++;
    else if (wrong.length < 6) wrong.push(`шаг ${k}→${r.got ?? "?"}`);
  }
  return { latency: stats(lat), exact: exact / n, n, stepLatency: stats(slat), stepExact: sexact / sn, wrong };
}

interface FormatRow {
  clip: Clip;
  decoder: Decoder;
  mode: string;
  prep: string;
  direct: { ok: boolean; ms: number; note: string };
  play: Play | null;
  seek: Seek | null;
  error?: string;
}

async function oneFormat(clip: Clip, refresh: number): Promise<FormatRow> {
  log(`video ${clip.name}: opening`);
  const row: FormatRow = { clip, decoder, mode: "?", prep: "", direct: { ok: false, ms: 0, note: "" }, play: null, seek: null };
  try {
    row.direct = await directDecode(clip);
    fresh(clip.width, clip.height, clip.fps);
    const l = await load(clip);
    row.mode = l.mode;
    row.prep = l.mode === "direct" || l.mode === "оригинал" ? "–" : l.built ? `${ms(l.prepMs)} мс` : "из кэша";
    const placed = placeMedia(l.m, 0, S.project.tracks[2]);
    emit("project", "media");
    log(`video ${clip.name}: playing`);
    row.play = await playFor(placed, 0.5, 4, refresh);
    log(`video ${clip.name}: seeking`);
    const v = placed.find((c) => c.kind === "video")!;
    row.seek = await seeks(v, clip.fps, Math.floor(l.m.duration * clip.fps));
  } catch (e) {
    row.error = errText(e);
  }
  return row;
}

/** Three 1080p60 layers: the bottom one whole, two at half size with effects and a blend mode. */
async function layers3(clip: Clip, refresh: number): Promise<Play | string> {
  try {
    fresh(1920, 1080, 60);
    const { m } = await load(clip);
    const [v1] = placeMedia(m, 0, S.project.tracks[2]);
    const [v2] = placeMedia(m, 0, S.project.tracks[1]);
    const [v3] = placeMedia(m, 0, S.project.tracks[0]);
    for (const [c, x, y] of [[v2, 480, 270], [v3, 1440, 810]] as const) {
      c.props.scale = { v: [50], anim: false, keys: [] };
      c.props.position = { v: [x, y], anim: false, keys: [] };
      c.props.rotation = { v: [8], anim: false, keys: [] };
    }
    v2.fx = [newEffect("color", { exposure: [0.4], contrast: [20], saturation: [140] }), newEffect("blur", { radius: [12] })];
    v3.fx = [newEffect("vignette"), newEffect("glow")];
    v3.blend = "screen";
    emit("project", "media");
    log("video: three 1080p60 layers with effects");
    return await playFor([v1, v2, v3].filter(Boolean), 0.5, 5, refresh);
  } catch (e) {
    return errText(e);
  }
}

/**
 * The quick run (npm run bench -- layers, a few minutes): three layers with both decoders, 1080p60 and 4K60 on the own
 * decoder (playing and seeking), and the monitor against the export on the plain case.
 */
export async function benchLayers(cfg: BenchConfig, refresh: number): Promise<{ md: string; json: unknown }> {
  (window as any).__nv.setWorkspace("edit");
  await frames(5);
  const c60 = cfg.clips.find((c) => c.codec === "h264" && c.width === 1920 && c.fps === 60 && c.bits === 8);
  const picks = [c60, cfg.clips.find((c) => c.codec === "h264" && c.width === 3840), cfg.clips.find((c) => c.codec === "hevc" && c.width === 3840)];
  const rows: FormatRow[] = [];
  const three: [string, Play | string][] = [];
  // the own decoder at its playback resolution "auto" (the default) and at 100%, then <video>
  for (const [d, res, name] of [["native", "auto", "свой, Авто"], ["native", "1", "свой, 100%"], ["webview", "auto", "<video>"]] as const) {
    useDecoder(d);
    setPreviewRes(res);
    three.push([name, c60 ? await layers3(c60, refresh) : "нет клипа 1080p60"]);
  }
  setPreviewRes("1");
  useDecoder("native");
  for (const c of picks) if (c) rows.push(await oneFormat(c, refresh));
  const c30 = cfg.clips.find((c) => c.codec === "h264" && c.width === 1920 && c.fps === 30);
  const par = c30 ? await parity(c30, 1) : [];
  setPreviewRes("auto");
  fresh(1920, 1080, 30);
  const md: string[] = ["## Монтаж, быстрый прогон", ""];
  md.push(`Кадры своего декодера идут в окно: ${nativeVia() === "shared" ? "через общую память" : "в ответе команды (общей памяти нет)"}.`, "");
  md.push("### Три слоя 1080p60 с эффектами", "");
  md.push(
    table(
      ["Декодер", "Выпало кадров декодера", "Показано кадров", "Поздние кадры экрана", "Промежуток p95 / max, мс", "Работа кадра p50 / p95, мс"],
      three.map(([d, t]) =>
        typeof t === "string"
          ? [d, t, "", "", "", ""]
          : [d, `${t.dropped} из ${t.decoded}`, pct(t.shown), pct(t.late), `${ms(t.gaps.p95)} / ${ms(t.gaps.max)}`, `${ms(t.work.p50)} / ${ms(t.work.p95)}`],
      ),
    ),
    "",
  );
  md.push("### Один слой, свой декодер, 100%", "");
  md.push(
    table(
      ["Клип", "Показано кадров", "Поздние кадры экрана", "Работа кадра p95, мс", "Прыжок p50 / p95, мс", "Точно", "Шаг p50 / p95, мс", "Точно", "Ошибка"],
      rows.map((r) => [
        r.clip.name,
        r.play ? pct(r.play.shown) : "–",
        r.play ? pct(r.play.late) : "–",
        r.play ? ms(r.play.work.p95) : "–",
        r.seek ? `${ms(r.seek.latency.p50)} / ${ms(r.seek.latency.p95)}` : "–",
        r.seek ? pct(r.seek.exact) : "–",
        r.seek ? `${ms(r.seek.stepLatency.p50)} / ${ms(r.seek.stepLatency.p95)}` : "–",
        r.seek ? pct(r.seek.stepExact) : "–",
        r.error ?? "",
      ]),
    ),
    "",
  );
  md.push("### Монитор против экспорта (свой декодер)", "");
  md.push(
    table(
      ["Что", "Средняя разница", "Пикселей с разницей > 24", "Макс", "Замечание"],
      par.map((p) => [p.name, Number.isFinite(p.mean) ? p.mean.toFixed(2) : "–", pct(p.off), Number.isFinite(p.max) ? p.max : "–", p.error ?? p.frame]),
    ),
    "",
  );
  return { md: md.join("\n"), json: { rows, three, parity: par } };
}

/** A value away from the neutral default, so the effect does something. */
function lively(type: string): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  for (const p of FX.find((f) => f.type === type)?.params ?? []) {
    if (p.kind && p.kind !== "num") continue;
    if (p.max === undefined) continue;
    out[p.key] = [p.def[0] + 0.35 * (p.max - p.def[0])];
  }
  return out;
}

interface Par {
  name: string;
  mean: number;
  off: number;
  max: number;
  frame: string;
  error?: string;
}
/** The monitor against a frame rendered by the exporter, for each blend mode and each effect. */
async function parity(clip: Clip, only?: number): Promise<Par[]> {
  const out: Par[] = [];
  fresh(1920, 1080, clip.fps);
  const { m } = await load(clip);
  const [bot] = placeMedia(m, 0, S.project.tracks[2]);
  const [top] = placeMedia(m, 0, S.project.tracks[1]);
  for (const c of S.project.clips) if (c.kind === "audio") c.props.volume = { v: [-60], anim: false, keys: [] };
  top.props.scale = { v: [60], anim: false, keys: [] };
  top.props.rotation = { v: [12], anim: false, keys: [] };
  top.props.position = { v: [1100, 500], anim: false, keys: [] };
  top.props.opacity = { v: [85], anim: false, keys: [] };
  const cases: [string, () => void][] = [
    ...BLEND_MODES.map((b) => [`наложение ${b}`, () => ((top.blend = b === "normal" ? undefined : b), (top.fx = []))] as [string, () => void]),
    ...FX.filter((f) => f.type !== "lut").map((f) => [`эффект ${f.type}`, () => ((top.blend = undefined), (top.fx = [newEffect(f.type, lively(f.type))]))] as [string, () => void]),
  ];
  const k = 30;
  for (const [name, set] of cases.slice(0, only ?? cases.length)) {
    log(`video parity: ${name}`);
    try {
      set();
      emit("project");
      setTime(0);
      await frames(2);
      setTime(k / clip.fps);
      await until(() => [bot, top].every((c) => showing(c, k / clip.fps, clip.fps)), 10000);
      await frames(4);
      const shown = videoFor(bot.id);
      const fno = shown ? frameNo(shown.el) : null;
      const mon = monitorFrame(960);
      if (!mon || !status?.cacheDir) throw new Error("no monitor picture");
      const file = `${status.cacheDir}\\bench_parity_${Date.now()}.png`;
      await realApi.renderStill({ project: exportProject(S.project), time: k / clip.fps, output: file, rasters: rasterize(S.project) });
      const img = new Image();
      img.crossOrigin = "anonymous";
      await new Promise((res, rej) => ((img.onload = res), (img.onerror = () => rej(new Error("rendered frame did not load"))), (img.src = fileUrl(file))));
      const e = document.createElement("canvas");
      e.width = mon.width;
      e.height = mon.height;
      const eg = e.getContext("2d", { willReadFrequently: true })!;
      eg.drawImage(img, 0, 0, e.width, e.height);
      const heat = new ImageData(mon.width, mon.height);
      const r = compare(mon.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, mon.width, mon.height), eg.getImageData(0, 0, e.width, e.height), heat);
      out.push({ name: `${name}, ${decoderName(decoder)}`, mean: r.mean, off: r.off, max: r.max, frame: fno === k ? "" : `монитор показал кадр ${fno ?? "?"} вместо ${k}` });
      void realApi.removeFile(file).catch(() => {});
    } catch (e) {
      out.push({ name, mean: NaN, off: NaN, max: NaN, frame: "", error: errText(e) });
    }
  }
  return out;
}

const pct = (v: number) => (Number.isFinite(v) ? `${(v * 100).toFixed(v < 0.01 && v > 0 ? 2 : 1)}%` : "–");

export async function benchVideo(cfg: BenchConfig, refresh: number): Promise<{ md: string; json: unknown }> {
  (window as any).__nv.setWorkspace("edit");
  await frames(5);
  const mem: [string, number | null][] = [];
  const memAt = async (what: string) => {
    const m = await memory();
    mem.push([what, m ? m.ws / 1e6 : null]);
  };
  await memAt("перед монтажом");
  const rows: FormatRow[] = [];
  const c60 = cfg.clips.find((c) => c.codec === "h264" && c.width === 1920 && c.fps === 60 && c.bits === 8);
  const three: [Decoder, Play | string][] = [];
  // the app's own decoder (the default), then the webview's <video> it falls back to
  for (const d of ["native", "webview"] as const) {
    useDecoder(d);
    for (const c of cfg.clips) rows.push(await oneFormat(c, refresh));
    await memAt(`после всех форматов, ${decoderName(d)}`);
    three.push([d, c60 ? await layers3(c60, refresh) : "нет клипа 1080p60"]);
    await memAt(`после трёх слоёв, ${decoderName(d)}`);
  }
  useDecoder("native");
  // memory: the 4K60 clip played and sought ten times over
  const big = cfg.clips.find((c) => c.codec === "h264" && c.width === 3840 && c.fps === 60);
  if (big) {
    fresh(big.width, big.height, big.fps);
    const { m } = await load(big);
    const placed = placeMedia(m, 0, S.project.tracks[2]);
    emit("project", "media");
    await memAt("4K60 открыт");
    for (let i = 0; i < 10; i++) {
      log(`video memory: round ${i + 1} of 10`);
      await playFor(placed, 0.3, 2, refresh);
      for (let k = 0; k < 10; k++) {
        setTime(((k * 37) % 300) / big.fps);
        await frames(4);
      }
      if (i === 0 || i === 4 || i === 9) await memAt(`4K60 после ${i + 1} кругов игры и перемотки`);
    }
  }
  const c30 = cfg.clips.find((c) => c.codec === "h264" && c.width === 1920 && c.fps === 30);
  const par = c30 ? await parity(c30) : [];
  // <video>: the plain case only, for its colours
  if (c30) {
    useDecoder("webview");
    par.push(...(await parity(c30, 1)));
    useDecoder("native");
  }
  fresh(1920, 1080, 30);
  await memAt("пустой проект в конце");

  const md: string[] = ["## Монтаж", ""];
  if (cfg.missing.length) md.push(`Встроенный ffmpeg не умеет кодировать: ${cfg.missing.join(", ")}, этих клипов в замере нет.`, "");
  const unmarked = cfg.clips.filter((c) => !c.marked).map((c) => c.name);
  if (unmarked.length) md.push(`Номера кадров не читаются после сжатия: ${unmarked.join(", ")}; их «Точно» и промахи не в счёт.`, "");
  md.push(`Кадры своего декодера идут в окно: ${nativeVia() === "shared" ? "через общую память" : "в ответе команды (общей памяти нет)"}.`, "");
  md.push("### Форматы", "");
  md.push(
    table(
      ["Клип", "Декодер", "Путь превью", "Подготовка", "WebView2 сам", "Выпало кадров декодера", "Показано кадров", "Поздние кадры экрана", "Работа кадра p95, мс", "Расхождение с часами p95, мс", "Ошибка"],
      rows.map((r) => [
        r.clip.name,
        decoderName(r.decoder),
        r.mode,
        r.prep,
        r.direct.ok ? `да, ${ms(r.direct.ms)} мс` : `нет${r.direct.note ? ` (${r.direct.note})` : ""}`,
        r.play ? `${r.play.dropped} из ${r.play.decoded}` : "–",
        r.play ? pct(r.play.shown) : "–",
        r.play ? pct(r.play.late) : "–",
        r.play ? ms(r.play.work.p95) : "–",
        r.play ? ms(r.play.drift.p95) : "–",
        r.error ?? "",
      ]),
    ),
    "",
  );
  md.push("### Перемотка на паузе", "");
  md.push(
    table(
      ["Клип", "Декодер", "Прыжок p50 / p95, мс", "Точно", "Шаг кадра p50 / p95, мс", "Точно", "Промахи"],
      rows.filter((r) => r.seek).map((r) => [r.clip.name, decoderName(r.decoder), `${ms(r.seek!.latency.p50)} / ${ms(r.seek!.latency.p95)}`, pct(r.seek!.exact), `${ms(r.seek!.stepLatency.p50)} / ${ms(r.seek!.stepLatency.p95)}`, pct(r.seek!.stepExact), r.seek!.wrong.join(", ")]),
    ),
    "",
  );
  md.push("### Три слоя 1080p60 с эффектами", "");
  md.push(
    table(
      ["Декодер", "Выпало кадров декодера", "Показано кадров", "Поздние кадры экрана", "Промежуток p95 / max, мс", "Работа кадра p50 / p95, мс"],
      three.map(([d, t]) =>
        typeof t === "string"
          ? [decoderName(d), t, "", "", "", ""]
          : [decoderName(d), `${t.dropped} из ${t.decoded}`, pct(t.shown), pct(t.late), `${ms(t.gaps.p95)} / ${ms(t.gaps.max)}`, `${ms(t.work.p50)} / ${ms(t.work.p95)}`],
      ),
    ),
    "",
  );
  const av = rows.find((r) => r.play?.audioDrift);
  if (av) md.push(`Звук против часов на ${av.clip.name} (${decoderName(av.decoder)}): p50 ${ms(av.play!.audioDrift!.p50)} мс, p95 ${ms(av.play!.audioDrift!.p95)} мс, max ${ms(av.play!.audioDrift!.max)} мс; картинка p95 ${ms(av.play!.drift.p95)} мс.`, "");
  md.push("У своего декодера «расхождение с часами» считается от кадра, который должен быть на экране: кадр показывается от своего начала до следующего, и это не расхождение.", "");
  md.push("### Память (приложение и его WebView2)", "");
  md.push(table(["Когда", "МБ"], mem.map(([w, v]) => [w, v === null ? "–" : mb(v)])), "");
  md.push("### Монитор против экспорта (кадр 30, второй слой 60%, поворот, прозрачность 85%)", "");
  md.push(
    table(
      ["Что", "Средняя разница", "Пикселей с разницей > 24", "Макс", "Замечание"],
      par.map((p) => [p.name, Number.isFinite(p.mean) ? p.mean.toFixed(2) : "–", pct(p.off), Number.isFinite(p.max) ? p.max : "–", p.error ?? p.frame]),
    ),
    "",
  );
  return { md: md.join("\n"), json: { rows, three, mem, parity: par } };
}
