// The audio clip effects with no Web Audio node matching the export: noise gate, distortion, chorus, flanger, phaser,
// echo, reverb (Freeverb), stereo width and a limiter. They run in an AudioWorklet on each clip's sound, after its
// filters and before its volume. Twin of src-tauri/src/audiodsp.rs, line for line: the export runs the same code on
// the same samples, so what is heard here is what gets exported. Keep the two in step.
// Stages always run in this order: gate, distortion, chorus, flanger, phaser, echo, reverb, width, limiter.
// A stage whose effect has a range is fed the sound only inside it (faded over 10 ms, RANGE_RAMP) and the rest passes
// by it, so an echo rings out after the range: the export does this to the sample, the preview when the player tells
// the worklet (each frame) that the clip went in or out of the range.

/** the effect types this worklet runs */
export const DSP_TYPES = ["gate", "distortion", "chorus", "flanger", "phaser", "echo", "reverb", "width", "limiter"];

/** each effect's parameters, by type: what the worklet is sent */
export type DspConfig = Record<string, Record<string, number>>;

export const DSP_WORKLET = `
const PI = Math.PI;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const ms = (sr, v) => v * 0.001 * sr;
const db = (v) => Math.pow(10, v / 20);
const coef = (sr, t) => 1 - Math.exp(-1 / ms(sr, Math.max(0.01, t)));

class Line {
  constructor(len) { this.buf = new Float32Array(Math.max(2, len | 0)); this.at = 0; }
  push(v) { this.at = (this.at + 1) % this.buf.length; this.buf[this.at] = v; }
  read(d) {
    const n = this.buf.length;
    d = clamp(d, 0, n - 2);
    const i = Math.floor(d), t = d - i;
    const a = this.buf[(this.at + n - i) % n], b = this.buf[(this.at + n - i - 1) % n];
    return a + (b - a) * t;
  }
}

class Gate {
  constructor(sr, p) {
    this.thr = db(p.threshold ?? -45); this.floor = db(Math.min(0, p.range ?? -40));
    this.att = coef(sr, p.attack ?? 5); this.rel = coef(sr, p.release ?? 150); this.env = 0; this.g = 1;
  }
  run(f) {
    const x = Math.max(Math.abs(f[0]), Math.abs(f[1]));
    this.env = x > this.env ? x : this.env + (x - this.env) * this.rel;
    const target = this.env >= this.thr ? 1 : this.floor;
    this.g += (target - this.g) * (target > this.g ? this.att : this.rel);
    f[0] *= this.g; f[1] *= this.g;
  }
}

class Drive {
  constructor(sr, p) { this.pre = 1 + clamp(p.drive ?? 40, 0, 100) * 0.29; this.norm = Math.tanh(this.pre); this.mix = clamp(p.mix ?? 100, 0, 100) / 100; }
  run(f) { for (let c = 0; c < 2; c++) { const y = Math.tanh(f[c] * this.pre) / this.norm; f[c] += (y - f[c]) * this.mix; } }
}

class Mod {
  constructor(sr, base, depth, rate, fb, mix) {
    const len = (ms(sr, base + depth) | 0) + 4;
    this.lines = [new Line(len), new Line(len)];
    this.base = ms(sr, base); this.depth = ms(sr, depth); this.step = 2 * PI * rate / sr; this.phase = 0;
    this.fb = fb; this.mix = mix; this.last = [0, 0];
  }
  run(f) {
    for (let c = 0; c < 2; c++) {
      const lfo = Math.sin(this.phase + c * PI * 0.5);
      const d = this.base + this.depth * 0.5 * (1 + lfo);
      this.lines[c].push(f[c] + this.last[c] * this.fb);
      const w = this.lines[c].read(d);
      this.last[c] = w;
      f[c] += (w - f[c]) * this.mix;
    }
    this.phase += this.step;
    if (this.phase > 2 * PI) this.phase -= 2 * PI;
  }
}

class Phaser {
  constructor(sr, p) {
    const depth = clamp(p.depth ?? 70, 0, 100) / 100;
    this.z = [new Float32Array(4), new Float32Array(4)]; this.a = [0, 0];
    this.lo = 200; this.hi = Math.max(this.lo + 1, Math.min(this.lo + depth * 6000, sr * 0.45)); this.sr = sr;
    this.step = 2 * PI * clamp(p.rate ?? 0.5, 0.01, 10) / sr; this.phase = 0;
    this.fb = clamp(p.feedback ?? 40, -95, 95) / 100; this.mix = clamp(p.mix ?? 50, 0, 100) / 100; this.last = [0, 0]; this.n = 0;
  }
  run(f) {
    if (this.n % 32 === 0) {
      for (let c = 0; c < 2; c++) {
        const lfo = 0.5 * (1 + Math.sin(this.phase + c * PI * 0.5));
        const fr = this.lo * Math.pow(this.hi / this.lo, lfo);
        const t = Math.tan(PI * fr / this.sr);
        this.a[c] = (t - 1) / (t + 1);
      }
    }
    this.n = (this.n + 1) >>> 0;
    for (let c = 0; c < 2; c++) {
      let x = f[c] + this.last[c] * this.fb;
      const z = this.z[c];
      for (let k = 0; k < 4; k++) { const y = this.a[c] * x + z[k]; z[k] = x - this.a[c] * y; x = y; }
      this.last[c] = x;
      f[c] += (x - f[c]) * this.mix;
    }
    this.phase += this.step;
    if (this.phase > 2 * PI) this.phase -= 2 * PI;
  }
}

class Echo {
  constructor(sr, p) {
    const time = clamp(p.time ?? 350, 10, 2000);
    const len = (ms(sr, time) | 0) + 4;
    this.lines = [new Line(len), new Line(len)]; this.d = ms(sr, time);
    this.fb = clamp(p.feedback ?? 35, 0, 95) / 100; this.mix = clamp(p.mix ?? 35, 0, 100) / 100;
    this.damp = 1 - Math.exp(-2 * PI * 5000 / sr); this.lp = [0, 0];
  }
  run(f) {
    for (let c = 0; c < 2; c++) {
      const w = this.lines[c].read(this.d);
      this.lp[c] += (w - this.lp[c]) * this.damp;
      this.lines[c].push(f[c] + this.lp[c] * this.fb);
      f[c] += this.lp[c] * this.mix;
    }
  }
}

const COMBS = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617];
const ALLS = [556, 441, 341, 225];
const SPREAD = 23;

class Reverb {
  constructor(sr, p) {
    const k = sr / 44100;
    const len = (n, side) => Math.max(1, Math.round((n + side * SPREAD) * k));
    this.combs = [0, 1].map((s) => COMBS.map((n) => ({ buf: new Float32Array(len(n, s)), at: 0, store: 0 })));
    this.alls = [0, 1].map((s) => ALLS.map((n) => ({ buf: new Float32Array(len(n, s)), at: 0 })));
    const pre = clamp(p.predelay ?? 10, 0, 200);
    const preLen = (ms(sr, pre) | 0) + 4;
    this.pre = [new Line(preLen), new Line(preLen)]; this.preD = ms(sr, pre);
    const width = clamp(p.width ?? 100, 0, 100) / 100;
    this.fb = clamp(p.size ?? 50, 0, 100) / 100 * 0.28 + 0.7;
    this.damp = clamp(p.damping ?? 50, 0, 100) / 100 * 0.4;
    this.wet1 = width * 0.5 + 0.5; this.wet2 = (1 - width) * 0.5;
    this.mix = clamp(p.mix ?? 30, 0, 100) / 100;
    this.out = [0, 0];
  }
  run(f) {
    this.pre[0].push(f[0]); this.pre[1].push(f[1]);
    const x = (this.pre[0].read(this.preD) + this.pre[1].read(this.preD)) * 0.015;
    for (let s = 0; s < 2; s++) {
      let acc = 0;
      for (const c of this.combs[s]) {
        const y = c.buf[c.at];
        c.store = y * (1 - this.damp) + c.store * this.damp;
        c.buf[c.at] = x + c.store * this.fb;
        c.at = (c.at + 1) % c.buf.length;
        acc += y;
      }
      for (const a of this.alls[s]) {
        const b = a.buf[a.at];
        const y = b - acc;
        a.buf[a.at] = acc + b * 0.5;
        a.at = (a.at + 1) % a.buf.length;
        acc = y;
      }
      this.out[s] = acc;
    }
    const wl = (this.out[0] * this.wet1 + this.out[1] * this.wet2) * 3;
    const wr = (this.out[1] * this.wet1 + this.out[0] * this.wet2) * 3;
    f[0] = f[0] * (1 - this.mix) + wl * this.mix;
    f[1] = f[1] * (1 - this.mix) + wr * this.mix;
  }
}

class Width {
  constructor(sr, p) { this.w = clamp(p.width ?? 150, 0, 300) / 100; }
  run(f) { const m = (f[0] + f[1]) * 0.5, s = (f[0] - f[1]) * 0.5 * this.w; f[0] = m + s; f[1] = m - s; }
}

class Limiter {
  constructor(sr, p) { this.ceil = db(Math.min(0, p.ceiling ?? -1)); this.rel = coef(sr, p.release ?? 80); this.g = 1; }
  run(f) {
    const pk = Math.max(Math.abs(f[0]), Math.abs(f[1]));
    const target = pk > this.ceil ? this.ceil / pk : 1;
    this.g = target < this.g ? target : this.g + (target - this.g) * this.rel;
    f[0] *= this.g; f[1] *= this.g;
  }
}

const MAKE = {
  gate: (sr, p) => new Gate(sr, p),
  distortion: (sr, p) => new Drive(sr, p),
  chorus: (sr, p) => new Mod(sr, 15, clamp(p.depth ?? 6, 0, 30), clamp(p.rate ?? 0.8, 0.01, 10), 0, clamp(p.mix ?? 50, 0, 100) / 100),
  flanger: (sr, p) => new Mod(sr, 0.5, clamp(p.depth ?? 3, 0, 10), clamp(p.rate ?? 0.25, 0.01, 10), clamp(p.feedback ?? 50, -95, 95) / 100, clamp(p.mix ?? 50, 0, 100) / 100),
  phaser: (sr, p) => new Phaser(sr, p),
  echo: (sr, p) => new Echo(sr, p),
  reverb: (sr, p) => new Reverb(sr, p),
  width: (sr, p) => new Width(sr, p),
  limiter: (sr, p) => new Limiter(sr, p),
};
const ORDER = ${JSON.stringify(DSP_TYPES)};

class NvDsp extends AudioWorkletProcessor {
  constructor() {
    super();
    this.stages = [];
    this.keys = {};
    this.f = [0, 0];
    this.on = {};
    // the share of a stage's input that goes through it moves this much per sample (10 ms from none to all)
    this.ramp = 1 / (0.01 * sampleRate);
    // a stage keeps its state (an echo's tail) unless its own settings changed
    this.port.onmessage = (e) => {
      const msg = e.data || {};
      if (msg.on) this.on = msg.on;
      if (msg.cfg) {
        const cfg = msg.cfg;
        const old = {};
        for (const s of this.stages) old[s.type] = s;
        this.stages = [];
        const keys = {};
        for (const type of ORDER) {
          const p = cfg[type];
          if (!p) continue;
          const key = JSON.stringify(p);
          keys[type] = key;
          const want = this.on[type] ?? 1;
          this.stages.push(old[type] && this.keys[type] === key ? old[type] : { type, fx: MAKE[type](sampleRate, p), m: want });
        }
        this.keys = keys;
      }
    };
  }
  process(inputs, outputs) {
    const inp = inputs[0], out = outputs[0];
    if (!out || !out.length) return true;
    const n = out[0].length;
    const l = inp && inp[0], r = inp && (inp[1] || inp[0]);
    const f = this.f;
    for (let i = 0; i < n; i++) {
      f[0] = l ? l[i] : 0;
      f[1] = r ? r[i] : 0;
      for (const s of this.stages) {
        const want = this.on[s.type] ?? 1;
        if (s.m !== want) s.m = want > s.m ? Math.min(want, s.m + this.ramp) : Math.max(want, s.m - this.ramp);
        if (s.m >= 1) {
          s.fx.run(f);
          continue;
        }
        // part of the sound through the stage, the rest past it
        const dl = f[0] * (1 - s.m), dr = f[1] * (1 - s.m);
        f[0] *= s.m;
        f[1] *= s.m;
        s.fx.run(f);
        f[0] += dl;
        f[1] += dr;
      }
      out[0][i] = f[0];
      if (out[1]) out[1][i] = f[1];
    }
    return true;
  }
}
registerProcessor("nv-dsp", NvDsp);
`;
