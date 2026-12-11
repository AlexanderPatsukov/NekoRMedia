// Preview audio graph (WebAudio). Every audio clip element runs through a fixed chain whose parameters mirror
// the exporter's ffmpeg filters (audio_fx_filters in src-tauri/src/export.rs):
//   source -> highpass -> presence (3 kHz peak) -> compressor -> makeup -> low shelf -> mid peak -> high shelf -> gain -> master
// Neutral parameters make every stage transparent. The master bus feeds the level meters.
import { api, fileUrl } from "./backend";
import { compressorParams } from "./fx";
import type { Clip } from "./model";
import { mediaById } from "./store";

let ctx: AudioContext | null = null;
let master: GainNode;
let analysers: [AnalyserNode, AnalyserNode];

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
  return ctx;
}

/** Browsers start audio suspended until a user gesture: call from play. */
export function resumeAudio() {
  audio().resume().catch(() => {});
}

interface Chain {
  src: MediaElementAudioSourceNode;
  hp: BiquadFilterNode;
  presence: BiquadFilterNode;
  comp: DynamicsCompressorNode;
  makeup: GainNode;
  low: BiquadFilterNode;
  mid: BiquadFilterNode;
  high: BiquadFilterNode;
  gain: GainNode;
}
const chains = new WeakMap<HTMLMediaElement, Chain>();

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
  c = {
    src: a.createMediaElementSource(el),
    hp: biquad("highpass", 10, 0.707),
    // ffmpeg equalizer t=q:w=1.2 -> Q 1.2; w=0.9 -> Q 0.9
    presence: biquad("peaking", 3000, 1.2),
    comp: a.createDynamicsCompressor(),
    makeup: a.createGain(),
    low: biquad("lowshelf", 120),
    mid: biquad("peaking", 1000, 0.9),
    high: biquad("highshelf", 8000),
    gain: a.createGain(),
  };
  c.comp.threshold.value = 0;
  c.comp.ratio.value = 1;
  c.comp.knee.value = 6;
  c.comp.attack.value = 0.005;
  c.comp.release.value = 0.12;
  c.src.connect(c.hp).connect(c.presence).connect(c.comp).connect(c.makeup).connect(c.low).connect(c.mid).connect(c.high).connect(c.gain).connect(master);
  chains.set(el, c);
  return c;
}

const fxv = (clip: Clip, type: string, key: string, d: number) => {
  const e = clip.fx?.find((x) => x.type === type && x.on);
  return e ? e.params[key]?.v[0] ?? d : null;
};
const set = (p: AudioParam, v: number) => {
  if (Math.abs(p.value - v) > 1e-4) p.value = v;
};
const db = (v: number) => Math.pow(10, v / 20);

/** Routes an audio clip's element through the graph and applies its effects and gain (linear). */
export function applyAudio(el: HTMLMediaElement, clip: Clip, gain: number) {
  const c = chainFor(el);
  el.volume = 1;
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
  set(c.low.gain, fxv(clip, "eq", "low", 0) ?? 0);
  set(c.mid.gain, fxv(clip, "eq", "mid", 0) ?? 0);
  set(c.high.gain, fxv(clip, "eq", "high", 0) ?? 0);
  set(c.gain.gain, gain);
}

// ------------------------------------------------------------ noise reduction (cached processed copies)

const denoised = new Map<string, string | "pending" | "error">();
let onReady: () => void = () => {};
export function onDenoiseReady(fn: () => void) {
  onReady = fn;
}

/** Path of the processed source an audio clip should play (and export) from, or null for the original. */
export function processedSource(clip: Clip): string | null {
  const amount = fxv(clip, "denoise", "amount", 12);
  const m = mediaById(clip.mediaId);
  if (amount === null || !m) return null;
  const key = `${m.path}|${Math.round(amount)}`;
  const v = denoised.get(key);
  if (v === "pending" || v === "error") return null;
  if (v) return v;
  denoised.set(key, "pending");
  api
    .denoiseMedia(m.path, Math.round(amount))
    .then((p) => {
      denoised.set(key, p);
      onReady();
    })
    .catch(() => denoised.set(key, "error"));
  return null;
}

/** Whether any noise reduction is still being built (export waits for it). */
export function denoisePending(): boolean {
  return [...denoised.values()].includes("pending");
}

export const processedUrl = (clip: Clip) => {
  const p = processedSource(clip);
  return p ? fileUrl(p) : null;
};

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
