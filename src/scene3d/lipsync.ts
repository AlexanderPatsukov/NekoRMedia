// Lip sync from a clip's sound: frame by frame, how loud it is (how far the mouth opens), where the voice's
// formants lie (an open "a", a spread "e", a rounded "o"), hiss (an "s"), and short pauses between sounds (lips
// closed: "m", "b", "p"). The mouth shapes go to the face's shape keys by their names (a, e, o, mbp, fv, s and the
// usual viseme names), keyed over the scene's frames.
import { fileUrl } from "../backend";
import { setKey, type Track } from "./anim";
import type { Obj3, Scene3, ShapeKey } from "./model";

export const VISEMES = ["a", "e", "o", "mbp", "fv", "s"] as const;
export type Viseme = (typeof VISEMES)[number];
/** A frame's mouth: how open, and how much of each shape (0…1). */
export type Mouth = { open: number } & Record<Viseme, number>;

/** In-place radix-2 FFT (re, im of length 2^k). */
function fft(re: Float64Array, im: Float64Array) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const a = (-2 * Math.PI) / len;
    const wr = Math.cos(a),
      wi = Math.sin(a);
    for (let i = 0; i < n; i += len) {
      let cr = 1,
        ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const p = i + k,
          q = p + len / 2;
        const tr = re[q] * cr - im[q] * ci,
          ti = re[q] * ci + im[q] * cr;
        re[q] = re[p] - tr;
        im[q] = im[p] - ti;
        re[p] += tr;
        im[p] += ti;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
}

/**
 * The mouth at each of `frames` frames (at `fps`) of a sound (mono samples at `rate`). Loudness is measured against
 * the sound's own loud parts; a pause shorter than ~0.15 s between sounds closes the lips.
 */
export function mouthFrames(samples: Float32Array, rate: number, fps: number, frames: number): Mouth[] {
  const N = rate > 32000 ? 2048 : 1024;
  const hann = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1)));
  const re = new Float64Array(N),
    im = new Float64Array(N);
  const bin = (hz: number) => Math.max(1, Math.min(N / 2 - 1, Math.round((hz * N) / rate)));
  const feats: { db: number; fric: number; f1: number; f2: number }[] = [];
  const pw = new Float64Array(N / 2);
  for (let f = 0; f < frames; f++) {
    const c = Math.round(((f + 0.5) / fps) * rate);
    let e = 0;
    for (let i = 0; i < N; i++) {
      const x = samples[c - N / 2 + i] ?? 0;
      re[i] = x * hann[i];
      im[i] = 0;
      // (through the window: a sound just outside the frame's middle hardly counts)
      e += re[i] * re[i];
    }
    fft(re, im);
    for (let k = 0; k < N / 2; k++) pw[k] = re[k] * re[k] + im[k] * im[k];
    const band = (a: number, b: number) => {
      let s = 0;
      for (let k = bin(a); k < bin(b); k++) s += pw[k];
      return s;
    };
    const voice = band(200, 4500),
      fric = band(4500, Math.min(10000, rate / 2 - 1));
    // the spectrum's envelope (the harmonics smoothed over ~200 Hz): its peaks are the formants
    const half = Math.max(1, bin(100) - bin(0));
    const env = (k: number) => {
      let s = 0;
      for (let j = k - half; j <= k + half; j++) s += pw[j] ?? 0;
      return s;
    };
    const peak = (a: number, b: number) => {
      let best = -1,
        at = a;
      for (let k = bin(a); k <= bin(b); k++) {
        const v = env(k);
        if (v > best) (best = v), (at = (k * rate) / N);
      }
      return at;
    };
    const f1 = peak(250, 1000);
    const f2 = peak(Math.max(900, f1 + 350), 3000);
    feats.push({ db: 10 * Math.log10(e / N + 1e-12), fric: fric / (voice + fric + 1e-12), f1, f2 });
  }
  // loud: the 95th percentile of the frames that have sound
  const sorted = feats.map((x) => x.db).sort((a, b) => a - b);
  const loud = sorted[Math.floor(sorted.length * 0.95)] ?? -20;
  const gate = loud - 30;
  const raw: Mouth[] = feats.map((x) => {
    const m: Mouth = { open: 0, a: 0, e: 0, o: 0, mbp: 0, fv: 0, s: 0 };
    if (x.db < gate) return m;
    const lvl = Math.max(0, Math.min(1, (x.db - gate) / 24));
    if (x.fric > 0.4) {
      // hiss: teeth together (an "s"), or lip on teeth when it is soft ("f")
      m.s = lvl > 0.45 ? lvl : 0;
      m.fv = lvl > 0.45 ? 0 : Math.min(1, lvl * 2);
      m.open = lvl * 0.2;
      return m;
    }
    m.open = lvl;
    // the vowel by its formants: a high first one opens it ("a"); else a high second one spreads it ("e", "i"),
    // a low one rounds it ("o", "u")
    const sig = (x: number) => 1 / (1 + Math.exp(-x));
    const a = sig((x.f1 - 620) / 50),
      front = sig((x.f2 - 1600) / 120);
    const e = (1 - a) * front,
      o = (1 - a) * (1 - front);
    m.a = a * lvl;
    m.e = e * lvl;
    m.o = o * lvl;
    return m;
  });
  // short pauses between sounds: lips closed
  const voiced = raw.map((m) => m.open > 0.05);
  const gap = Math.max(1, Math.round(0.15 * fps));
  for (let i = 0; i < raw.length; ) {
    if (voiced[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j < raw.length && !voiced[j]) j++;
    if (i > 0 && j < raw.length && j - i <= gap) for (let k = i; k < j; k++) raw[k].mbp = 1;
    i = j;
  }
  // smoothed: lips move fast but not in a jump (opening quicker than closing)
  const out: Mouth[] = [];
  let prev: Mouth = { open: 0, a: 0, e: 0, o: 0, mbp: 0, fv: 0, s: 0 };
  for (const m of raw) {
    const n = { ...m };
    for (const k of ["open", ...VISEMES] as (keyof Mouth)[]) n[k] = prev[k] + (m[k] - prev[k]) * (m[k] > prev[k] ? 0.7 : 0.45);
    out.push(n);
    prev = n;
  }
  return out;
}

/** Which shape keys play which mouth shapes, by their names ("viseme_aa", "A", "mouthOpen", "MBP", "ss" …). */
export function visemeKeys(keys: ShapeKey[]): Partial<Record<Viseme | "open", string>> {
  const norm = (s: string) => s.toLowerCase().replace(/^(viseme|vis|mouth|mth|lip|lips)[_ .-]*/, "").replace(/[_ .-]/g, "");
  const names: Record<Viseme | "open", string[]> = {
    a: ["a", "aa", "ah", "ai", "aei"],
    e: ["e", "ee", "eh", "i", "ih", "ey", "ei"],
    o: ["o", "oh", "oo", "u", "uw", "w", "ou", "ow", "ouw", "wq", "uq"],
    mbp: ["mbp", "m", "b", "p", "pp", "bmp", "closed", "close"],
    fv: ["fv", "f", "v", "ff"],
    s: ["s", "ss", "sz", "ch", "sh", "th", "z", "cdgknstxyz", "etc"],
    open: ["open", "jawopen", "jaw", "talk"],
  };
  const out: Partial<Record<Viseme | "open", string>> = {};
  for (const k of keys) {
    const n = norm(k.name);
    for (const [v, list] of Object.entries(names) as [Viseme | "open", string[]][]) if (!out[v] && list.includes(n)) out[v] = k.id;
  }
  return out;
}

/**
 * Keys a face's shape keys from the mouth frames, from scene frame `at`: each shape a frame (keys that would only
 * repeat the line between their neighbours are left out). The shapes the face lacks go to the open mouth (its "a",
 * or an "open" key). Returns how many shape keys were keyed.
 */
export function keyMouth(s: Scene3, o: Obj3, mouth: Mouth[], at: number): number {
  const map = visemeKeys(o.shapes ?? []);
  const sink = map.a ?? map.open;
  const series = new Map<string, number[]>();
  const add = (id: string | undefined, i: number, v: number) => {
    if (!id) return;
    const arr = series.get(id) ?? series.set(id, new Array(mouth.length).fill(0)).get(id)!;
    arr[i] = Math.min(1, arr[i] + v);
  };
  mouth.forEach((m, i) => {
    for (const v of VISEMES) {
      // closed lips and hiss only go to keys of their own
      if (v === "mbp" || v === "fv" || v === "s") add(map[v], i, m[v]);
      else add(map[v] ?? sink, i, m[v]);
    }
    // an open key beside the vowel shapes: the jaw
    if (map.open && map.open !== sink) add(map.open, i, m.open);
  });
  const end = at + mouth.length - 1;
  for (const [id, vals] of series) {
    const k = o.shapes!.find((x) => x.id === id)!;
    const prop = `shape.${id}`;
    let tr = s.tracks.find((x) => x.obj === o.id && x.prop === prop);
    if (!tr) s.tracks.push((tr = { obj: o.id, prop, keys: [] } as Track));
    // the span is keyed afresh
    tr.keys = tr.keys.filter((x) => x.f < at || x.f > end);
    vals.forEach((v, i) => {
      const prev = vals[i - 1],
        next = vals[i + 1];
      if (i > 0 && i < vals.length - 1 && Math.abs((prev + next) / 2 - v) < 0.02) return;
      setKey(tr!, at + i, [k.min + (k.max - k.min) * v], "linear");
    });
  }
  return series.size;
}

/** The sound of a file from `from` seconds for `dur` seconds, mono. */
export async function decodeSound(path: string, from: number, dur: number): Promise<{ samples: Float32Array; rate: number }> {
  const buf = await (await fetch(fileUrl(path))).arrayBuffer();
  const ctx = new OfflineAudioContext(1, 1, 48000);
  const a = await ctx.decodeAudioData(buf);
  const rate = a.sampleRate;
  const s0 = Math.max(0, Math.floor(from * rate)),
    n = Math.max(0, Math.min(a.length - s0, Math.ceil(dur * rate)));
  const out = new Float32Array(n);
  for (let c = 0; c < a.numberOfChannels; c++) {
    const d = a.getChannelData(c);
    for (let i = 0; i < n; i++) out[i] += d[s0 + i] / a.numberOfChannels;
  }
  return { samples: out, rate };
}
