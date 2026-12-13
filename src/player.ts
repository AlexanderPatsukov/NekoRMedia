// Playback clock and media element pool. The clock is master; elements follow with drift correction.
import { clipExtension, fadeGain } from "./fx";
import { propAt } from "./keyframes";
import type { Clip, Project } from "./model";
import { MAX_NEST_DEPTH, audible, clipEnd, nestedProject, sequenceDuration } from "./model";
import { rt } from "./media";
import { applyAudio, onDenoiseReady, processedUrl, resumeAudio } from "./audiofx";
import { S, emit, emitNow } from "./store";
import { api, isTauri } from "./backend";
import type { YuvFrame } from "./gl";

interface Slot {
  /** a video clip's: a <video>; an audio clip's: an <audio>, which leaves a file's picture undecoded */
  el: HTMLMediaElement;
  url: string;
  /** latest seek target while paused (latest wins) */
  want: number | null;
  seeking: boolean;
  /** it has had a picture to show (while it seeks or waits for data, the monitor keeps showing the last one) */
  shown: boolean;
  /** while playing: the rate factor that pulls it back in step (1: none) */
  fix: number;
}

const pool = new Map<string, Slot>();

/**
 * A video clip shown through the app's own decoder (vdec.rs): ffmpeg reads the original file, any codec, on the
 * graphics card where it can, and hands over frames by their own timestamps. The webview's <video> showed a third of
 * jumps a frame early, missed AV1 jumps by tens of frames and could not play HEVC or ProRes without a proxy.
 */
interface Native {
  path: string;
  /** the file's own height (an untagged HD file is read as BT.709) */
  height: number;
  /** the share of the file's size it decodes at (see decodeShare) and that size */
  share: number;
  w: number;
  h: number;
  /** the frame shown (NV12, on the clip's ring of shared memory or in an answer) */
  img: YuvFrame | null;
  /** the ring of shared memory the decoder writes this clip's frames to (0: none yet) */
  ring: number;
  /** source time of the frame in `img` */
  t: number | null;
  /** a request is on its way */
  busy: boolean;
  /** paused: the time last asked for and answered (asked again only when it changes) */
  done: number | null;
  /** frames received, and as of the last sync: the monitor uploads a frame again only in the tick it arrives */
  seq: number;
  synced: number;
  fresh: boolean;
  /** how long a frame takes to arrive while playing (seconds, smoothed): playback asks that far ahead */
  lag: number;
}

const natives = new Map<string, Native>();
/** media the own decoder failed on: they play through <video> */
const nativeFailed = new Set<string>();

/** Whether video plays through the app's own decoder (Settings: "Video preview"); <video> is the fallback. */
export function nativeDecode(): boolean {
  return isTauri() && localStorage.getItem("nv.decoder") !== "webview";
}

export function setNativeDecode(on: boolean) {
  localStorage.setItem("nv.decoder", on ? "native" : "webview");
  for (const k of [...natives.keys()]) dropNative(k);
  for (const k of [...pool.keys()]) drop(k);
  nativeFailed.clear();
  invalidate();
}

/**
 * Playback resolution of the own decoder (the monitor's bar, as in other editors): the share of the file's own size
 * it decodes at, or "auto": the size the layer takes on screen (a picture-in-picture at half size, or the whole frame
 * in a monitor showing it at 40%, decodes at half: a quarter of the bytes and of the processor's work).
 */
export type PreviewRes = "auto" | "1" | "0.5" | "0.25";
export function previewRes(): PreviewRes {
  const v = localStorage.getItem("nv.previewRes");
  return v === "1" || v === "0.5" || v === "0.25" ? v : "auto";
}
export function setPreviewRes(v: PreviewRes) {
  localStorage.setItem("nv.previewRes", v);
  invalidate();
}
/** shares "auto" picks from: a layer decodes at the smallest one that still has a pixel for each pixel on screen */
const AUTO_STEPS = [0.125, 0.25, 0.5, 1];
/** file pixels to screen pixels of each video layer, as last drawn (by clip key) */
const onScreen = new Map<string, number>();
/** The monitor tells how large it drew a video layer: screen pixels per pixel of the file. */
export function layerOnScreen(key: string, k: number) {
  onScreen.set(key, k);
}
/** screen pixels per sequence pixel (the monitor's zoom): the guess for a layer not drawn yet */
let viewScale = () => 0.5;
export function onViewScale(fn: () => number) {
  viewScale = fn;
}

/** The share of the file's size clip `key` decodes at now; `cur`: the one it decodes at (null: none yet). */
function decodeShare(key: string, mediaW: number, cur: number | null): number {
  const res = previewRes();
  if (res !== "auto") return Number(res);
  const k = onScreen.get(key) ?? viewScale() * (S.project.seq.width / mediaW);
  // a tenth below a step still decodes at it (sharp enough, and a small zoom does not restart the decoder)
  const want = AUTO_STEPS.find((b) => b >= k * 0.9) ?? 1;
  // a smaller size waits for a pause: playback goes on undisturbed when a layer shrinks
  return cur !== null && want < cur && S.playing ? cur : want;
}

function nativeFor(c: Clip, key: string): Native | null {
  if (!nativeDecode() || c.kind !== "video" || !c.mediaId || nativeFailed.has(c.mediaId)) return null;
  const m = S.project.media.find((x) => x.id === c.mediaId);
  if (!m || !m.hasVideo || !m.width || !m.height || rt(m.id).offline) return null;
  let n = natives.get(key);
  if (n && n.path !== m.path) {
    dropNative(key);
    n = undefined;
  }
  const share = decodeShare(key, m.width, n ? n.share : null);
  const w = Math.max(2, Math.round((m.width * share) / 2) * 2);
  const h = Math.max(2, Math.round((m.height * share) / 2) * 2);
  if (!n) {
    n = { path: m.path, height: m.height, share, w, h, img: null, ring: 0, t: null, busy: false, done: null, seq: 0, synced: 0, fresh: false, lag: 0 };
    natives.set(key, n);
  } else if (n.w !== w || n.h !== h) {
    // another size: the frame shown stays until the first one at the new size replaces it
    n.share = share;
    n.w = w;
    n.h = h;
    n.done = null;
  }
  return n;
}

/**
 * WebView2's shared memory (Windows): each clip's decoder writes its frames into a ring of buffers handed to the page
 * once ("sharedbufferreceived" tagged `{vring, slot}`), and an answer names the slot its frame lies in (vshare.rs).
 * Null where the webview has none: frames then come in the answers.
 */
interface WebView2 {
  addEventListener(type: "sharedbufferreceived", fn: (e: { getBuffer(): ArrayBuffer; additionalData?: { vring?: number; slot?: number } }) => void): void;
  releaseBuffer(b: ArrayBuffer): void;
}
const wv2: WebView2 | null = (globalThis as unknown as { chrome?: { webview?: WebView2 } }).chrome?.webview ?? null;
/** the rings' buffers by ring id and slot, and who waits for one */
const rings = new Map<number, ArrayBuffer[]>();
const ringWait = new Map<number, () => void>();
/** shared memory failed once (a ring's buffers never came): frames come in the answers from then on */
let sharedOff = !wv2;
wv2?.addEventListener("sharedbufferreceived", (e) => {
  const { vring, slot } = e.additionalData ?? {};
  if (typeof vring !== "number" || typeof slot !== "number") return;
  let r = rings.get(vring);
  if (!r) rings.set(vring, (r = []));
  r[slot] = e.getBuffer();
  ringWait.get(vring)?.();
});
/** How the own decoder's frames reach the page now (for the bench). */
export function nativeVia(): "shared" | "answer" {
  return sharedOff ? "answer" : "shared";
}
function ringSlot(ring: number, slot: number): Promise<ArrayBuffer | null> {
  const b = rings.get(ring)?.[slot];
  if (b) return Promise.resolve(b);
  return new Promise((done) => {
    const to = setTimeout(() => {
      ringWait.delete(ring);
      done(null);
    }, 1000);
    ringWait.set(ring, () => {
      const b = rings.get(ring)?.[slot];
      if (!b) return;
      clearTimeout(to);
      ringWait.delete(ring);
      done(b);
    });
  });
}
function dropRing(ring: number) {
  for (const b of rings.get(ring) ?? []) {
    try {
      if (b) wv2?.releaseBuffer(b);
    } catch {
      // already given back
    }
  }
  rings.delete(ring);
  ringWait.delete(ring);
}

/** Bytes before the pixels in an answer (vdec.rs HEADER). */
const HEADER = 32;

/**
 * Asks for the frame at source time `t` (one request at a time; the latest time wins on the next tick). `rate`: how
 * fast source time runs while playing, so the frame asked for is the one due when it arrives.
 */
function pull(key: string, n: Native, t: number, mediaId: string, rate = 0) {
  const playing = S.playing && S.playRate !== 0;
  if (n.busy || (!playing && n.done !== null && Math.abs(n.done - t) < 1e-6)) return;
  n.busy = true;
  const ask = playing ? Math.max(0, t + Math.min(0.1, n.lag) * rate) : t;
  const t0 = performance.now();
  api
    // the frame shown is "had" only at the size asked for now: after a size change the same time comes again, sharper
    .vdecFrame(key, n.path, n.w, n.h, n.height, ask, n.img && n.img.w === n.w ? n.t : null, playing ? 30 : 600, sharedOff ? null : n.ring)
    .then(async (buf) => {
      const dv = new DataView(buf);
      const ft = dv.getFloat64(0, true);
      const w = dv.getUint32(8, true);
      const h = dv.getUint32(12, true);
      const matrix = dv.getUint32(16, true);
      const ring = dv.getUint32(20, true);
      const slot = dv.getUint32(24, true);
      const len = (w * h * 3) / 2;
      let mem: ArrayBuffer | null = null;
      let at = HEADER;
      // the decoder made the clip a new ring (a new size): the old one is not written any more, and goes once the
      // frame on it is replaced
      let oldRing = 0;
      if (w > 0 && ring === 0 && buf.byteLength >= HEADER + len) mem = buf;
      else if (w > 0 && ring !== 0) {
        if (natives.get(key) === n && ring !== n.ring) {
          oldRing = n.ring;
          n.ring = ring;
        }
        mem = await ringSlot(ring, slot);
        at = 0;
        if (!mem) {
          console.warn("own decoder: no frame through shared memory, sending them in the answers");
          sharedOff = true;
        } else if (mem.byteLength < len) mem = null;
      }
      n.busy = false;
      if (natives.get(key) !== n) {
        if (ring && ring !== n.ring) dropRing(ring);
        return;
      }
      if (playing) n.lag = n.lag ? n.lag * 0.8 + ((performance.now() - t0) / 1000) * 0.2 : (performance.now() - t0) / 1000;
      if (mem) {
        n.img = { yuv: true, w, h, matrix, y: new Uint8Array(mem, at, w * h), uv: new Uint8Array(mem, at + w * h, len - w * h) };
        n.t = ft;
        n.seq++;
        invalidate();
      }
      // (no frame came through the new ring: shared memory is off now, and the old frame stays on screen with its ring)
      if (oldRing && mem) dropRing(oldRing);
      // a frame (new or the one already shown) answers this time; "not decoded yet" is asked again
      n.done = ft >= 0 && (mem || w === 0) ? t : null;
    })
    .catch((e) => {
      n.busy = false;
      if (natives.get(key) !== n) return;
      // this file plays through <video> from now on
      console.warn("own decoder failed, using <video>:", e);
      nativeFailed.add(mediaId);
      dropNative(key);
      invalidate();
    });
}

function dropNative(key: string) {
  const n = natives.get(key);
  if (!n || !natives.delete(key)) return;
  if (n.ring) dropRing(n.ring);
  n.img = null;
  onScreen.delete(key);
  void api.vdecClose(key).catch(() => {});
}
let playStartWall = 0;
let playStartTime = 0;
let raf = 0;
const listeners: (() => void)[] = [];

/** Called on every tick (playing or not) after elements are synced. */
export function onTick(fn: () => void) {
  listeners.push(fn);
}

export function sourceTime(c: Clip, t: number) {
  return c.in + (t - c.start) * c.speed;
}

onDenoiseReady(() => invalidate());

/** `key` names the element: the clip id, prefixed by the nest clips it sits in ("nestId/clipId"). */
function slotFor(c: Clip, key: string): Slot | null {
  // audio clips with noise reduction play the processed copy once it is built
  const url = (c.kind === "audio" ? processedUrl(c) : null) ?? (c.mediaId ? rt(c.mediaId).playUrl : null);
  if (!url) return null;
  let s = pool.get(key);
  if (s && s.url !== url) {
    drop(key);
    s = undefined;
  }
  if (!s) {
    // an audio clip of a video file (a recording's sound, say) used to play through a <video> too, which decoded the
    // whole picture a second time alongside the video clip's: a 1440p or 4K recording at 120 frames a second was
    // more than the decoder could keep up with, the picture fell behind and was pulled back by seeking, and blinked
    const el = document.createElement(c.kind === "audio" ? "audio" : "video");
    el.preload = "auto";
    // CORS-clean so the WebGL monitor may upload frames (the asset protocol answers with CORS headers)
    el.crossOrigin = "anonymous";
    if (el instanceof HTMLVideoElement) el.playsInline = true;
    el.muted = c.kind !== "audio";
    el.src = url;
    const slot: Slot = { el, url, want: null, seeking: false, shown: false, fix: 1 };
    el.addEventListener("seeked", () => {
      slot.seeking = false;
      if (slot.want !== null && Math.abs(el.currentTime - slot.want) > 1e-3 && el.paused) {
        const w = slot.want;
        slot.want = null;
        seek(slot, w);
      } else slot.want = null;
      invalidate();
    });
    el.addEventListener("loadeddata", invalidate);
    el.addEventListener("error", () => {
      if (c.mediaId) rt(c.mediaId).error = el.error?.message ?? "playback error";
      emit("media");
    });
    pool.set(key, slot);
    s = slot;
  }
  return s;
}

function seek(s: Slot, t: number) {
  if (s.seeking) {
    s.want = t;
    return;
  }
  s.seeking = true;
  s.el.currentTime = Math.max(0, t);
}

function drop(id: string) {
  const s = pool.get(id);
  if (!s) return;
  s.el.pause();
  s.el.removeAttribute("src");
  s.el.load();
  pool.delete(id);
}

/**
 * The element currently showing a video clip (for the monitor to draw; `key` as in slotFor), and whether its picture
 * is current. While it seeks or waits for data it has none: the monitor keeps the last one it drew (it used to draw an
 * empty grey box, which blinked whenever playback pulled the element back in step). None before its first picture.
 */
export function videoFor(key: string): { el: TexImageSource | YuvFrame; fresh: boolean; time: number | null; texKey?: object } | null {
  const n = natives.get(key);
  // the own decoder's picture is a new frame object each time: its textures belong to the clip's decoder (`n`)
  if (n) return n.img ? { el: n.img, fresh: n.fresh, time: n.t, texKey: n } : null;
  const s = pool.get(key);
  if (!s || !(s.el instanceof HTMLVideoElement)) return null;
  if (s.el.readyState >= 2 && !s.el.seeking) {
    s.shown = true;
    return { el: s.el, fresh: true, time: s.el.currentTime };
  }
  return s.shown ? { el: s.el, fresh: false, time: null } : null;
}

/** The media element playing `key` (a clip id, as in slotFor), whatever its state; for the speed measurements (bench/). */
export function elementFor(key: string): HTMLMediaElement | null {
  return pool.get(key)?.el ?? null;
}

/** Frames the own decoder has handed `key` so far (null: it plays through <video>); for the bench. */
export function framesReceived(key: string): number | null {
  return natives.get(key)?.seq ?? null;
}

function dbToGain(db: number) {
  return db <= -59.9 ? 0 : Math.pow(10, db / 20);
}

let dirty = true;
export function invalidate() {
  dirty = true;
}
export function consumeDirty(): boolean {
  const d = dirty;
  dirty = false;
  return d;
}

function playEnd(): number {
  const p = S.project;
  if (p.outPoint !== null && playStartTime < p.outPoint) return p.outPoint;
  return sequenceDuration(p);
}

function sync() {
  const alive = new Set<string>();
  syncClips(S.project, S.time, "", 1, true, true, alive, []);
  for (const id of [...pool.keys()]) if (!alive.has(id)) drop(id);
  for (const [id, n] of [...natives]) {
    if (!alive.has(id)) dropNative(id);
    else {
      // a frame that arrived since the last tick is uploaded in this one
      n.fresh = n.seq !== n.synced;
      n.synced = n.seq;
    }
  }
}

/**
 * Keeps the elements of `p`'s clips in step with time `t` (seconds of `p`). Nest clips recurse with their own
 * time and speed. `onV` / `onA`: whether video / audio of this sequence is showing at all (inside a nest that is
 * not playing yet, elements only cue up on the frame the nest opens with). Nested audio is heard only inside the
 * nest clip itself, like the export mix.
 */
function syncClips(p: Project, t: number, key: string, rate: number, onV: boolean, onA: boolean, alive: Set<string>, chain: string[]) {
  for (const c of p.clips) {
    const id = key + c.id;
    if (c.kind === "nest") {
      if (!c.seqId || chain.includes(c.seqId) || chain.length + 1 >= MAX_NEST_DEPTH) continue;
      const sub = nestedProject(p, c);
      if (!sub) continue;
      const ext = clipExtension(p, c);
      const v = onV && t >= c.start - ext.before && t < clipEnd(c) + ext.after;
      const a = onA && t >= c.start && t < clipEnd(c);
      const next = [...chain, c.seqId];
      if (v || a) syncClips(sub, Math.max(0, sourceTime(c, t)), `${id}/`, rate * c.speed, v, a, alive, next);
      else if ((onV || onA) && S.playing && c.start > t && c.start - t < 2) syncClips(sub, c.in, `${id}/`, rate * c.speed, false, false, alive, next);
      continue;
    }
    if (c.kind !== "video" && c.kind !== "audio") continue;
    const on = c.kind === "audio" ? onA : onV;
    // transitions keep the outgoing clip running past its end and start the incoming one early
    const ext = c.kind === "video" ? clipExtension(p, c) : { before: 0, after: 0 };
    const inRange = t >= c.start - ext.before && t < clipEnd(c) + ext.after;
    const active = on && inRange;
    // inside a nest that is about to start: hold the frame it opens with
    const cue = !on && inRange;
    const soon = on && S.playing && c.start > t && c.start - t < 2;
    const near = c.start - 20 < t && clipEnd(c) + 20 > t;
    if (!near && !inRange) continue;
    if (!active && !cue && !soon && !pool.has(id) && !natives.has(id)) continue;
    const n = nativeFor(c, id);
    if (n) {
      alive.add(id);
      // about to start: the decoder gets ready on the clip's first frame
      const head = active || cue ? Math.max(0, sourceTime(c, t)) : c.in;
      pull(id, n, head, c.mediaId!, active ? c.speed * rate * S.playRate : 0);
      continue;
    }
    const s = slotFor(c, id);
    if (!s) continue;
    alive.add(id);
    const el = s.el;
    if (!active) {
      if (!el.paused) el.pause();
      const head = cue ? Math.max(0, sourceTime(c, t)) : c.in;
      if ((soon || cue) && el.readyState >= 1 && Math.abs(el.currentTime - head) > 0.05 && !s.seeking) seek(s, head);
      continue;
    }
    // a moment past the frame's start: a time right on the boundary (as the frame's own time rounds) can show the
    // frame before it, which a third of paused jumps and frame steps did
    const mfps = (c.mediaId && S.project.media.find((m) => m.id === c.mediaId)?.fps) || S.project.seq.fps;
    const want = Math.max(0, sourceTime(c, t)) + Math.min(1e-3, 0.25 / mfps);
    if (c.kind === "audio") {
      const tr = p.tracks.find((x) => x.id === c.trackId);
      const vol = dbToGain(propAt(c, "volume", t, [0])[0]);
      el.muted = false;
      applyAudio(el, c, audible(p, tr) ? vol * fadeGain(c, t) : 0, t);
    }
    const speed = c.speed * rate;
    if (S.playing && S.playRate > 0) {
      if (el.paused) {
        s.fix = 1;
        setRate(el, speed * S.playRate);
        if (Math.abs(el.currentTime - want) > 0.04) el.currentTime = want;
        el.play().catch(() => {});
      } else {
        const drift = el.currentTime - want;
        if (Math.abs(drift) > 0.3) {
          s.fix = 1;
          el.currentTime = want;
        } else if (Math.abs(drift) > 0.04) s.fix = drift > 0 ? 0.97 : 1.03;
        // pulled until well in step, so the rate does not flip back and forth at the edge
        else if (Math.abs(drift) < 0.01) s.fix = 1;
        setRate(el, speed * S.playRate * s.fix);
      }
    } else {
      if (!el.paused) el.pause();
      if (Math.abs(el.currentTime - want) > 0.5 / S.project.seq.fps || s.want !== null) seek(s, want);
    }
  }
}

/**
 * Sets an element's rate only when it changes. The rate used to be set to the plain value and then to the corrected
 * one on every frame: a file with sound restarts its audio clock on each change, so its picture slipped behind the
 * clock (140 ms typical, up to 300 ms where it was pulled back by a seek) while files without sound kept to 3 ms.
 */
function setRate(el: HTMLMediaElement, r: number) {
  if (Math.abs(el.playbackRate - r) > 1e-6) el.playbackRate = r;
}

function tick() {
  raf = requestAnimationFrame(tick);
  if (S.playing) {
    const now = performance.now();
    let nt = playStartTime + ((now - playStartWall) / 1000) * S.playRate;
    const end = playEnd();
    if (S.playRate > 0 && nt >= end) {
      nt = end;
      pause();
    }
    if (S.playRate < 0 && nt <= 0) {
      nt = 0;
      pause();
    }
    S.time = nt;
    emitNow("time");
    dirty = true;
  }
  sync();
  for (const f of listeners) f();
}

export function startLoop() {
  if (!raf) raf = requestAnimationFrame(tick);
}

export function play(rate = 1) {
  const end = sequenceDuration(S.project);
  if (rate > 0 && S.time >= end - 1e-3) S.time = 0;
  resumeAudio();
  S.playRate = rate;
  S.playing = true;
  playStartWall = performance.now();
  playStartTime = S.time;
  emit("play");
}

export function pause() {
  if (!S.playing) return;
  S.playing = false;
  S.playRate = 1;
  // land on a frame
  const fps = S.project.seq.fps;
  S.time = Math.round(S.time * fps) / fps;
  for (const s of pool.values()) s.el.pause();
  emit("play", "time");
  dirty = true;
}

export function togglePlay() {
  if (S.playing) pause();
  else play(1);
}

/** J/K/L shuttle: L speeds up forward, J goes backward (simulated by seeking), K stops. */
export function shuttle(dir: 1 | -1) {
  if (!S.playing || Math.sign(S.playRate) !== dir) {
    if (S.playing) pause();
    play(dir);
  } else {
    const next = Math.min(8, Math.abs(S.playRate) * 2) * dir;
    pause();
    play(next);
  }
}

/** Called when the user moves the playhead while playing. */
export function rebaseClock() {
  playStartWall = performance.now();
  playStartTime = S.time;
}
