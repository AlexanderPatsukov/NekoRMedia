// Preview audio graph (WebAudio). Every audio clip element runs through a fixed chain whose parameters mirror
// the exporter (src-tauri/src/export.rs: audio_fx_filters, then audiodsp.rs):
//   source -> voice (low cut, presence, compressor, makeup) -> hum cuts (8 peaks) -> low cut -> high cut
//   -> compressor -> makeup -> eq (low shelf, mid peak, high shelf) -> worklet (gate … limiter, audiodsp.ts)
//   -> gain -> master
// Neutral parameters make every stage transparent; the worklet is put in only for a clip that uses it. The repair
// effects (noise, clicks, clipping, sibilance) play a processed copy instead (processedSource). The master bus feeds
// the level meters.
import { api, fileUrl } from "./backend";
import { DSP_TYPES, DSP_WORKLET, type DspConfig } from "./audiodsp";
import { REPAIR_FX, compressorParams, fxActive } from "./fx";
import type { Clip } from "./model";
import { clipLocal } from "./model";
import { mediaById } from "./store";

let ctx: AudioContext | null = null;
let master: GainNode;
let analysers: [AnalyserNode, AnalyserNode];
/** the worklet module: loading, loaded, or failed (then the effects it runs are not heard in the preview) */
let dspState: "loading" | "ready" | "error" = "loading";

function audio(): AudioContext {
  if (ctx) return ctx;
  ctx = new AudioContext({ latencyHint: "interactive" });
  master = ctx.createGain();
  const split = ctx.createChannelSplitter(2);
  analysers = [ctx.createAnalyser(), ctx.createAnalyser()];
  for (const a of analysers) {
    a.fftSize = 1024;
    a.smoothingTimeConstant = 0;
  }
  master.connect(ctx.destination);
  master.connect(split);
  split.connect(analysers[0], 0);
  split.connect(analysers[1], 1);
  const url = URL.createObjectURL(new Blob([DSP_WORKLET], { type: "text/javascript" }));
  ctx.audioWorklet
    .addModule(url)
    .then(() => {
      dspState = "ready";
      onReady();
    })
    .catch(() => (dspState = "error"))
    .finally(() => URL.revokeObjectURL(url));
  return ctx;
}

/** Browsers start audio suspended until a user gesture: call from play. */
export function resumeAudio() {
  audio().resume().catch(() => {});
}

/** Web Audio's high- and low-pass Q is in dB: this is a Q of 0.707 (Butterworth), ffmpeg's p=2 default */
const BUTTERWORTH_DB = 20 * Math.log10(Math.SQRT1_2);
/** how deep the hum cuts go (HUM_CUT in export.rs) */
const HUM_CUT = -40;

interface Chain {
  src: MediaElementAudioSourceNode;
  hp: BiquadFilterNode;
  presence: BiquadFilterNode;
  comp: DynamicsCompressorNode;
  makeup: GainNode;
  hum: BiquadFilterNode[];
  lowcut: BiquadFilterNode;
  highcut: BiquadFilterNode;
  comp2: DynamicsCompressorNode;
  makeup2: GainNode;
  low: BiquadFilterNode;
  mid: BiquadFilterNode;
  high: BiquadFilterNode;
  /** the last filter, where the worklet goes in */
  tail: AudioNode;
  dsp: AudioWorkletNode | null;
  dspKey: string;
  /** which worklet stages are inside their range (sent when it changes) */
  dspOn: string;
  gain: GainNode;
}
const chains = new WeakMap<HTMLMediaElement, Chain>();

function compressor(a: AudioContext) {
  const c = a.createDynamicsCompressor();
  c.threshold.value = 0;
  c.ratio.value = 1;
  c.knee.value = 6;
  c.attack.value = 0.005;
  c.release.value = 0.12;
  return c;
}

function chainFor(el: HTMLMediaElement): Chain {
  let c = chains.get(el);
  if (c) return c;
  const a = audio();
  const biquad = (type: BiquadFilterType, f: number, q = 0.7) => {
    const b = a.createBiquadFilter();
    b.type = type;
    b.frequency.value = f;
    b.Q.value = q;
    b.gain.value = 0;
    return b;
  };
  const nyq = a.sampleRate / 2;
  const high = biquad("highshelf", 8000);
  c = {
    src: a.createMediaElementSource(el),
    hp: biquad("highpass", 10, BUTTERWORTH_DB),
    // ffmpeg equalizer t=q:w=1.2 -> Q 1.2; w=0.9 -> Q 0.9
    presence: biquad("peaking", 3000, 1.2),
    comp: compressor(a),
    makeup: a.createGain(),
    hum: Array.from({ length: 8 }, () => biquad("peaking", 50, 30)),
    lowcut: biquad("highpass", 10, BUTTERWORTH_DB),
    highcut: biquad("lowpass", nyq, BUTTERWORTH_DB),
    comp2: compressor(a),
    makeup2: a.createGain(),
    low: biquad("lowshelf", 120),
    mid: biquad("peaking", 1000, 0.9),
    high,
    tail: high,
    dsp: null,
    dspKey: "",
    dspOn: "",
    gain: a.createGain(),
  };
  let node: AudioNode = c.src;
  for (const n of [c.hp, c.presence, c.comp, c.makeup, ...c.hum, c.lowcut, c.highcut, c.comp2, c.makeup2, c.low, c.mid, c.high]) node = node.connect(n);
  c.tail.connect(c.gain).connect(master);
  chains.set(el, c);
  return c;
}

const fxOf = (clip: Clip, type: string) => clip.fx?.find((x) => x.type === type && x.on);
const fxv = (clip: Clip, type: string, key: string, d: number) => {
  const e = fxOf(clip, type);
  return e ? e.params[key]?.v[0] ?? d : null;
};
/** glides to `v` in a few ms: an effect switching on or off at its range's edge would click otherwise */
const set = (p: AudioParam, v: number) => {
  if (Math.abs(p.value - v) > 1e-4) p.setTargetAtTime(v, audio().currentTime, 0.004);
};
const db = (v: number) => Math.pow(10, v / 20);
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));

/** the worklet's settings for a clip: each of its effects' parameters, by type (null: none) */
function dspConfig(clip: Clip): DspConfig | null {
  const cfg: DspConfig = {};
  for (const type of DSP_TYPES) {
    const e = fxOf(clip, type);
    if (!e) continue;
    const p: Record<string, number> = {};
    for (const [k, v] of Object.entries(e.params)) if (typeof v?.v[0] === "number") p[k] = v.v[0];
    cfg[type] = p;
  }
  return Object.keys(cfg).length ? cfg : null;
}

/**
 * Puts the worklet in (or takes it out) and sends it the clip's settings when they changed, and which of its stages
 * are inside their range at clip-local time `local` (a stage with a range is fed the sound only there).
 */
function applyDsp(c: Chain, clip: Clip, local: number) {
  const cfg = dspConfig(clip);
  const key = cfg ? JSON.stringify(cfg) : "";
  const on: Record<string, number> = {};
  for (const type of DSP_TYPES) {
    const e = fxOf(clip, type);
    if (e?.range) on[type] = fxActive(e, local) ? 1 : 0;
  }
  const onKey = JSON.stringify(on);
  if (c.dsp && onKey !== c.dspOn) {
    c.dsp.port.postMessage({ on });
    c.dspOn = onKey;
  }
  if (key === c.dspKey) return;
  if (cfg && !c.dsp) {
    if (dspState !== "ready") return;
    const a = audio();
    c.dsp = new AudioWorkletNode(a, "nv-dsp", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: "explicit" });
    c.tail.disconnect();
    c.tail.connect(c.dsp).connect(c.gain);
  }
  if (c.dsp) {
    c.dsp.port.postMessage({ cfg: cfg ?? {}, on });
    c.dspOn = onKey;
  }
  c.dspKey = key;
}

/**
 * Routes an audio clip's element through the graph and applies its effects and gain (linear) at timeline time `t`:
 * an effect with a range is on only inside it.
 */
export function applyAudio(el: HTMLMediaElement, full: Clip, gain: number, t: number) {
  const c = chainFor(el);
  el.volume = 1;
  const local = clipLocal(full, t);
  const clip: Clip = { ...full, fx: (full.fx ?? []).filter((e) => fxActive(e, local)) };
  const hp = fxv(clip, "voice", "highpass", 80);
  const presence = fxv(clip, "voice", "presence", 3);
  const amount = fxv(clip, "voice", "compress", 50);
  set(c.hp.frequency, hp !== null && hp > 20 ? hp : 10);
  set(c.presence.gain, presence ?? 0);
  if (amount !== null && amount > 0.5) {
    const [thr, ratio, makeup] = compressorParams(amount);
    set(c.comp.threshold, thr);
    set(c.comp.ratio, ratio);
    set(c.makeup.gain, db(makeup));
  } else {
    set(c.comp.threshold, 0);
    set(c.comp.ratio, 1);
    set(c.makeup.gain, 1);
  }
  // mains hum: cuts at the frequency and its harmonics (hum_params in export.rs)
  const hum = fxOf(clip, "hum");
  const humF = (fxv(clip, "hum", "freq", 50) ?? 50) >= 55 ? 60 : 50;
  const humN = clamp(Math.round(fxv(clip, "hum", "harmonics", 4) ?? 4), 1, 8);
  const humQ = clamp(fxv(clip, "hum", "q", 30) ?? 30, 5, 100);
  c.hum.forEach((b, i) => {
    const on = !!hum && i < humN;
    set(b.frequency, humF * (i + 1));
    set(b.Q, humQ);
    set(b.gain, on ? HUM_CUT : 0);
  });
  const nyq = audio().sampleRate / 2;
  const lowcut = fxv(clip, "filter", "lowcut", 20);
  const highcut = fxv(clip, "filter", "highcut", 20000);
  set(c.lowcut.frequency, lowcut !== null && lowcut > 20.5 ? lowcut : 10);
  set(c.highcut.frequency, highcut !== null && highcut < 19999.5 ? Math.min(highcut, nyq) : nyq);
  if (fxOf(clip, "compressor")) {
    set(c.comp2.threshold, clamp(fxv(clip, "compressor", "threshold", -20) ?? -20, -60, 0));
    set(c.comp2.ratio, clamp(fxv(clip, "compressor", "ratio", 4) ?? 4, 1, 20));
    set(c.comp2.attack, clamp(fxv(clip, "compressor", "attack", 10) ?? 10, 0.1, 200) / 1000);
    set(c.comp2.release, clamp(fxv(clip, "compressor", "release", 150) ?? 150, 10, 1000) / 1000);
    set(c.makeup2.gain, db(clamp(fxv(clip, "compressor", "makeup", 0) ?? 0, 0, 24)));
  } else {
    set(c.comp2.threshold, 0);
    set(c.comp2.ratio, 1);
    set(c.makeup2.gain, 1);
  }
  set(c.low.gain, fxv(clip, "eq", "low", 0) ?? 0);
  set(c.mid.gain, fxv(clip, "eq", "mid", 0) ?? 0);
  set(c.high.gain, fxv(clip, "eq", "high", 0) ?? 0);
  applyDsp(c, full, local);
  set(c.gain.gain, gain);
}

// ------------------------------------------------------------ repair (cached processed copies)

const repaired = new Map<string, string | "pending" | "error">();
let onReady: () => void = () => {};
/** called when a processed copy is ready (or the worklet loaded): the player then reloads what it plays */
export function onDenoiseReady(fn: () => void) {
  onReady = fn;
}

/** the clip's repair effects and their settings, as a key ("" when it has none) */
function repairKey(clip: Clip): string {
  const parts = REPAIR_FX.flatMap((type) => {
    const e = fxOf(clip, type);
    // a range is in clip-local time; the copy is in source time, which the speed maps to
    const range = e?.range ? `@${e.range.join(",")}x${clip.speed}` : "";
    return e ? [`${type}:${JSON.stringify(Object.fromEntries(Object.entries(e.params).map(([k, v]) => [k, v.v[0]])))}${range}`] : [];
  });
  return parts.join(";");
}

/** Path of the processed source an audio clip should play (and export) from, or null for the original. */
export function processedSource(clip: Clip): string | null {
  const fx = repairKey(clip);
  const m = mediaById(clip.mediaId);
  if (!fx || !m) return null;
  const key = `${m.path}|${fx}`;
  const v = repaired.get(key);
  if (v === "pending" || v === "error") return null;
  if (v) return v;
  repaired.set(key, "pending");
  // only the repair effects go over (the rest is not needed and would not change the copy)
  const only = { ...clip, fx: (clip.fx ?? []).filter((e) => REPAIR_FX.includes(e.type)) };
  api
    .repairMedia(m.path, only)
    .then((p) => {
      repaired.set(key, p);
      onReady();
    })
    .catch(() => {
      repaired.set(key, "error");
      onReady();
    });
  return null;
}

/** where a clip's repair copy stands: none (no repair effects), working, ready or failed */
export function repairState(clip: Clip): "none" | "pending" | "ready" | "error" {
  const fx = repairKey(clip);
  const m = mediaById(clip.mediaId);
  if (!fx || !m) return "none";
  const v = repaired.get(`${m.path}|${fx}`);
  return v === "pending" || v === "error" ? v : v ? "ready" : "pending";
}

/** Whether any repair copy is still being built (export waits for it). */
export function denoisePending(): boolean {
  return [...repaired.values()].includes("pending");
}

export const processedUrl = (clip: Clip) => {
  const p = processedSource(clip);
  return p ? fileUrl(p) : null;
};

/** whether the preview cannot run the worklet effects (gate … limiter): the export still applies them */
export const dspUnavailable = () => dspState === "error";

// ------------------------------------------------------------ meters

const buf = new Float32Array(1024);
/** Peak level per channel in dBFS since the last call (-Infinity when silent or not started). */
export function levels(): [number, number] {
  if (!ctx || ctx.state !== "running") return [-Infinity, -Infinity];
  return analysers.map((a) => {
    a.getFloatTimeDomainData(buf);
    let pk = 0;
    for (let i = 0; i < buf.length; i++) pk = Math.max(pk, Math.abs(buf[i]));
    return pk > 0 ? 20 * Math.log10(pk) : -Infinity;
  }) as [number, number];
}
