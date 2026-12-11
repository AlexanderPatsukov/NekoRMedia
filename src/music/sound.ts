// The Player's sound path through Web Audio: each audio element → its source node → the equalizer (a gain for
// headroom, then ten filters: a low shelf, eight peaks, a high shelf) → the speakers. It is made only when the
// equalizer is first turned on; until then the elements play straight out. Once an element goes through it, it
// always does (Web Audio cannot let go of it): "off" then means every band at 0 dB.
import { EQ_BANDS, eqHeadroom } from "./lib";

export interface EqSettings {
  on: boolean;
  /** dB per band of EQ_BANDS */
  gains: number[];
  /** dB on top of the automatic headroom */
  preamp: number;
}

let ctx: AudioContext | null = null;
let input: GainNode | null = null;
let bands: BiquadFilterNode[] = [];
/** the last node before the speakers (what the microphone tap listens to) */
let out: AudioNode | null = null;
const wired = new WeakSet<HTMLMediaElement>();

function build(): AudioContext {
  if (ctx) return ctx;
  const c = new AudioContext();
  input = c.createGain();
  let node: AudioNode = input;
  bands = EQ_BANDS.map((f, i) => {
    const b = c.createBiquadFilter();
    b.type = i === 0 ? "lowshelf" : i === EQ_BANDS.length - 1 ? "highshelf" : "peaking";
    b.frequency.value = f;
    b.Q.value = 1.1;
    b.gain.value = 0;
    node.connect(b);
    node = b;
    return b;
  });
  node.connect(c.destination);
  out = node;
  ctx = c;
  return c;
}

/** Sends the elements through the equalizer (each once). False when the browser will not. */
export function wireEq(els: HTMLMediaElement[]): boolean {
  try {
    const c = build();
    for (const el of els) {
      if (wired.has(el)) continue;
      c.createMediaElementSource(el).connect(input!);
      wired.add(el);
    }
    if (c.state === "suspended") void c.resume();
    return true;
  } catch {
    return false;
  }
}

export const eqWired = () => !!ctx;

/** The audio context sleeps until a user's action; called before playing. */
export function wakeEq() {
  if (ctx?.state === "suspended") void ctx.resume();
}

export function setEq(s: EqSettings) {
  if (!ctx || !input) return;
  const t = ctx.currentTime;
  bands.forEach((b, i) => b.gain.setTargetAtTime(s.on ? (s.gains[i] ?? 0) : 0, t, 0.03));
  input.gain.setTargetAtTime(s.on ? 10 ** (eqHeadroom(s.gains, s.preamp) / 20) : 1, t, 0.03);
}

// ------------------------------------------------------------ a tap for the microphone

// The worklet gathers the sound after the equalizer into stereo batches (~20 ms) and posts them; it is loaded from a
// Blob, so no extra file has to be served.
const TAP_CODE = `
class Tap extends AudioWorkletProcessor {
  constructor() { super(); this.n = 1024; this.buf = new Float32Array(this.n * 2); this.at = 0; this.on = true;
    this.port.onmessage = (e) => { if (e.data === "stop") this.on = false; }; }
  process(inputs) {
    const ch = inputs[0];
    if (ch && ch.length) {
      const l = ch[0], r = ch[1] || ch[0];
      for (let i = 0; i < l.length; i++) {
        this.buf[this.at * 2] = l[i]; this.buf[this.at * 2 + 1] = r[i];
        if (++this.at === this.n) { this.port.postMessage(this.buf, [this.buf.buffer]); this.buf = new Float32Array(this.n * 2); this.at = 0; }
      }
    }
    return this.on;
  }
}
registerProcessor("nv-mic-tap", Tap);
`;

let tapNode: AudioWorkletNode | null = null;
let tapSink: GainNode | null = null;
let tapLoaded = false;

/** Starts (or stops, with null) sending the Player's sound, after the equalizer, to `onData`. The elements have to
 *  go through the graph already (wireEq). False when the browser will not. */
export async function tapSound(onData: ((frames: Float32Array, rate: number) => void) | null): Promise<boolean> {
  if (!onData) {
    if (tapNode) {
      tapNode.port.postMessage("stop");
      tapNode.disconnect();
      tapSink?.disconnect();
    }
    tapNode = tapSink = null;
    return true;
  }
  if (!ctx || !out) return false;
  try {
    if (!tapLoaded) {
      const url = URL.createObjectURL(new Blob([TAP_CODE], { type: "text/javascript" }));
      try {
        await ctx.audioWorklet.addModule(url);
      } finally {
        URL.revokeObjectURL(url);
      }
      tapLoaded = true;
    }
    if (tapNode) return true;
    const c = ctx;
    const node = new AudioWorkletNode(c, "nv-mic-tap", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: "explicit" });
    node.port.onmessage = (e) => onData(e.data as Float32Array, c.sampleRate);
    // pulled by the graph through a silent gain, so it runs; the speakers hear nothing extra
    const sink = c.createGain();
    sink.gain.value = 0;
    out.connect(node);
    node.connect(sink);
    sink.connect(c.destination);
    tapNode = node;
    tapSink = sink;
    return true;
  } catch {
    return false;
  }
}
