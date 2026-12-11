// The microphone's part in the mouth: how loud (how open) and, roughly, which vowel, from where the voice's energy
// sits in the spectrum. Used where the camera cannot see the mouth well (dark, a hand in front, turned away) or
// together with it ("auto": the camera's shape, the microphone's opening when it hears more than the camera sees).

export type MouthSource = "camera" | "mic" | "auto";

export interface MicMouth {
  open: number;
  aa: number;
  ih: number;
  ou: number;
  ee: number;
  oh: number;
}

export const SILENT: MicMouth = { open: 0, aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };

/** The loudness of time-domain samples (-1…1) as 0…1, with a noise floor and some headroom. */
export function levelOf(samples: ArrayLike<number>, floor = 0.012, full = 0.18): number {
  let s = 0;
  for (let i = 0; i < samples.length; i++) s += samples[i] * samples[i];
  const rms = Math.sqrt(s / Math.max(1, samples.length));
  return Math.max(0, Math.min(1, (rms - floor) / (full - floor)));
}

/**
 * Vowel shapes from a magnitude spectrum (`bins` linear magnitudes from 0 Hz to `rate / 2`) and the loudness.
 * A crude formant guess: energy low (≈250–700 Hz) with little above means a round mouth (ou/oh), energy in the
 * middle (≈700–1500 Hz) an open one (aa), energy high (≈1800–3500 Hz) a wide one (ee/ih).
 */
export function micVisemes(bins: ArrayLike<number>, rate: number, open: number): MicMouth {
  if (open <= 0) return { ...SILENT };
  const hz = rate / 2 / bins.length;
  const band = (a: number, b: number) => {
    let s = 0;
    const i0 = Math.max(0, Math.floor(a / hz)),
      i1 = Math.min(bins.length - 1, Math.ceil(b / hz));
    for (let i = i0; i <= i1; i++) s += bins[i];
    return s / Math.max(1, i1 - i0 + 1);
  };
  const low = band(250, 700),
    mid = band(700, 1500),
    high = band(1800, 3500);
  const all = low + mid + high || 1;
  const l = low / all,
    m = mid / all,
    h = high / all;
  const sh = (v: number) => Math.max(0, Math.min(1, v));
  const aa = sh((m - 0.25) * 3);
  const ee = sh((h - 0.22) * 3);
  const ih = sh((h - 0.15) * 2) * (1 - ee) * 0.8;
  const round = sh((l - 0.45) * 2.5);
  const ou = round * sh(1 - m * 3);
  const oh = round * (1 - ou);
  const sum = aa + ee + ih + ou + oh;
  // nothing stands out: a plain open mouth
  if (sum < 0.2) return { open, aa: open * 0.8, ih: 0, ou: 0, ee: 0, oh: 0 };
  const k = open / Math.max(1, sum);
  return { open, aa: aa * k, ih: ih * k, ou: ou * k, ee: ee * k, oh: oh * k };
}

/** The camera's mouth and the microphone's, by the chosen source. */
export function mixMouth(cam: MicMouth, mic: MicMouth | null, src: MouthSource, faceW: number): MicMouth {
  if (!mic || src === "camera") return cam;
  if (src === "mic") return mic;
  // auto: the face well seen and the microphone agreeing → the camera's; the microphone hears more → lean on it
  const trust = Math.max(0, Math.min(1, faceW));
  const out = { ...cam };
  const keys = ["aa", "ih", "ou", "ee", "oh"] as const;
  if (mic.open > cam.open + 0.15 || trust < 0.5) {
    const k = trust < 0.5 ? 1 : 0.6;
    out.open = cam.open + (mic.open - cam.open) * k;
    for (const key of keys) out[key] = cam[key] + (mic[key] - cam[key]) * k;
  }
  // silence closes a mouth the camera thinks is half open in the dark
  if (mic.open < 0.02 && trust < 0.8) {
    out.open *= 0.5;
    for (const key of keys) out[key] *= 0.5;
  }
  return out;
}

/** A value at share `p` (0…1) of the sorted values. */
function pct(v: number[], p: number): number {
  if (!v.length) return 0;
  const s = [...v].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.round(p * (s.length - 1))))];
}

/**
 * The silence's and the full voice's loudness (RMS) from what the lip-sync check heard: a while of silence, then the
 * vowels said aloud. Silence is a little above the room's noise (its loud moments: a fan, a click); a full voice is
 * where most of the spoken moments reach, so speaking normally opens the mouth wide. Null when the voice was not
 * clearly louder than the room.
 */
export function micLevels(silent: number[], voiced: number[]): { floor: number; full: number } | null {
  const floor = Math.max(0.002, Math.min(0.2, pct(silent, 0.9) * 1.4));
  // the moments the voice was on (above the room)
  const on = voiced.filter((x) => x > floor * 1.5);
  if (on.length < Math.max(4, voiced.length * 0.15)) return null;
  const full = Math.max(floor * 3, Math.min(0.9, pct(on, 0.7)));
  return { floor, full };
}

/** The microphone, listened to. */
export class Mic {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private an: AnalyserNode | null = null;
  private td = new Float32Array(1024);
  private fd = new Float32Array(512);
  private smooth = 0;
  gain = 1;
  /** the loudness of silence and of a full voice (RMS), set by the lip-sync check */
  floor = 0.012;
  full = 0.18;
  deviceId = "";

  get running() {
    return !!this.an;
  }

  async start(deviceId = "") {
    this.stop();
    this.deviceId = deviceId;
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { deviceId: deviceId ? { exact: deviceId } : undefined, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    this.ctx = new AudioContext();
    const srcNode = this.ctx.createMediaStreamSource(this.stream);
    this.an = this.ctx.createAnalyser();
    this.an.fftSize = 1024;
    this.an.smoothingTimeConstant = 0.4;
    srcNode.connect(this.an);
  }

  stop() {
    this.stream?.getTracks().forEach((t) => t.stop());
    void this.ctx?.close().catch(() => {});
    this.stream = null;
    this.ctx = null;
    this.an = null;
  }

  /** How loud it is now (RMS of the samples, 0…1), or -1 when it is off. */
  rms(): number {
    if (!this.an) return -1;
    this.an.getFloatTimeDomainData(this.td);
    let s = 0;
    for (let i = 0; i < this.td.length; i++) s += this.td[i] * this.td[i];
    return Math.sqrt(s / this.td.length);
  }

  /** The mouth the microphone hears now (null when it is off). */
  read(): MicMouth | null {
    const an = this.an;
    if (!an || !this.ctx) return null;
    an.getFloatTimeDomainData(this.td);
    an.getFloatFrequencyData(this.fd);
    const raw = Math.min(1, levelOf(this.td, this.floor, this.full) * this.gain);
    // quick to open, slower to close (speech stays readable)
    this.smooth += (raw - this.smooth) * (raw > this.smooth ? 0.6 : 0.25);
    const mag = this.fd.map((db) => Math.pow(10, db / 20));
    return micVisemes(mag, this.ctx.sampleRate, this.smooth);
  }
}
