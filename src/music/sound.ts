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
