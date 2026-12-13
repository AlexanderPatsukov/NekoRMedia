// Playback clock and media element pool. The clock is master; elements follow with drift correction.
import { clipExtension, fadeGain } from "./fx";
import { propAt } from "./keyframes";
import type { Clip, Project } from "./model";
import { MAX_NEST_DEPTH, audible, clipEnd, nestedProject, sequenceDuration } from "./model";
import { rt } from "./media";
import { applyAudio, onDenoiseReady, processedUrl, resumeAudio } from "./audiofx";
import { S, emit, emitNow } from "./store";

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
export function videoFor(key: string): { el: HTMLVideoElement; fresh: boolean } | null {
  const s = pool.get(key);
  if (!s || !(s.el instanceof HTMLVideoElement)) return null;
  if (s.el.readyState >= 2 && !s.el.seeking) {
    s.shown = true;
    return { el: s.el, fresh: true };
  }
  return s.shown ? { el: s.el, fresh: false } : null;
}

/** The media element playing `key` (a clip id, as in slotFor), whatever its state; for the speed measurements (bench/). */
export function elementFor(key: string): HTMLMediaElement | null {
  return pool.get(key)?.el ?? null;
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
    if (!active && !cue && !soon && !pool.has(id)) continue;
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
