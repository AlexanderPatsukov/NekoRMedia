// Non-linear animation and drivers. An action is a named piece of animation (keys for one object's properties); an
// object's NLA strips play actions on layers (later layers over earlier ones), each moved in time, sped up or slowed,
// repeated, faded in and out and mixed in by its influence, replacing or adding to what is under it. The object's
// own keys (the timeline's) still come on top. Drivers then work a property out from others with a formula.
import { evalTrack, type Key } from "./anim";
import type { Action, Driver, Obj3, PropDef, Scene3, Strip } from "./model";

type PropOf = (name: string) => PropDef | undefined;

/** The first and last key of an action. */
export function actionRange(a: Action): [number, number] {
  let lo = Infinity,
    hi = -Infinity;
  for (const t of a.tracks) for (const k of t.keys) (lo = Math.min(lo, k.f)), (hi = Math.max(hi, k.f));
  return lo <= hi ? [lo, hi] : [0, 0];
}

/** Where a strip ends on the timeline. */
export function stripEnd(st: Strip, a: Action | undefined): number {
  const [lo, hi] = a ? actionRange(a) : [0, 0];
  return st.start + Math.max(1e-6, hi - lo) * st.scale * Math.max(1, st.repeat);
}

/** The action frame a strip plays at scene frame `f`, and how strongly (null: the strip is not playing then). */
export function stripAt(st: Strip, a: Action, f: number): { t: number; w: number } | null {
  const [lo, hi] = actionRange(a);
  const len = Math.max(1e-6, hi - lo);
  const end = stripEnd(st, a);
  if ((f < st.start || f > end) && !st.hold) return null;
  const ff = Math.max(st.start, Math.min(end, f));
  const local = (ff - st.start) / Math.max(1e-6, st.scale);
  let cyc = Math.floor(local / len);
  if (cyc >= Math.max(1, st.repeat)) cyc = Math.max(1, st.repeat) - 1;
  const t = lo + Math.min(len, local - cyc * len);
  let w = st.influence;
  if (f >= st.start && f <= end) {
    if (st.fadeIn > 0) w *= Math.min(1, (f - st.start) / st.fadeIn);
    if (st.fadeOut > 0) w *= Math.min(1, (end - f) / st.fadeOut);
  }
  return { t, w: Math.max(0, Math.min(1, w)) };
}

const multiplies = (prop: string) => prop === "scl" || prop.endsWith(".scl");

/** Puts an object's NLA strips at frame `f` into its properties. */
export function applyNla(s: Scene3, o: Obj3, f: number, propOf: PropOf) {
  const strips = (o.nla ?? []).filter((x) => !x.mute).sort((a, b) => a.layer - b.layer || a.start - b.start);
  if (!strips.length) return;
  const vals = new Map<string, number[]>();
  for (const st of strips) {
    const a = s.actions?.find((x) => x.id === st.action);
    if (!a) continue;
    const at = stripAt(st, a, f);
    if (!at || at.w <= 0) continue;
    for (const tr of a.tracks) {
      const def = propOf(tr.prop);
      if (!def) continue;
      const sv = evalTrack({ obj: o.id, prop: tr.prop, keys: tr.keys }, at.t);
      if (!sv) continue;
      let v = vals.get(tr.prop);
      if (!v) {
        v = def.get(o) ?? sv.map(() => 0);
        vals.set(tr.prop, v);
      }
      for (let i = 0; i < sv.length; i++) {
        if (st.blend === "add") v[i] = multiplies(tr.prop) ? v[i] * (1 + (sv[i] - 1) * at.w) : v[i] + sv[i] * at.w;
        else v[i] = v[i] + (sv[i] - v[i]) * at.w;
      }
    }
  }
  for (const [p, v] of vals) propOf(p)!.set(o, v);
}

/** Moves an object's own keys into a new action played by a strip on a new top layer ("push down"). */
export function pushDown(s: Scene3, o: Obj3, name: string, id: () => string): Strip | null {
  const mine = s.tracks.filter((t) => t.obj === o.id && t.keys.length);
  if (!mine.length) return null;
  const a: Action = { id: id(), name, tracks: mine.map((t) => ({ prop: t.prop, keys: t.keys.map((k) => ({ ...k, v: k.v.slice() })) })) };
  (s.actions ??= []).push(a);
  s.tracks = s.tracks.filter((t) => t.obj !== o.id);
  const top = Math.max(-1, ...(o.nla ?? []).map((x) => x.layer));
  const st = newStrip(a, id(), top + 1);
  (o.nla ??= []).push(st);
  return st;
}

export function newStrip(a: Action, id: string, layer: number, start?: number): Strip {
  return { id, action: a.id, layer, start: start ?? actionRange(a)[0], scale: 1, repeat: 1, blend: "replace", influence: 1, fadeIn: 0, fadeOut: 0, mute: false, hold: true };
}

/** A strip's action back as the object's own keys (placed and timed as the strip played it); the strip goes. */
export function stripToKeys(s: Scene3, o: Obj3, st: Strip) {
  const a = s.actions?.find((x) => x.id === st.action);
  o.nla = (o.nla ?? []).filter((x) => x !== st);
  if (!a) return;
  const [lo] = actionRange(a);
  for (const tr of a.tracks) {
    const keys: Key[] = [];
    for (let r = 0; r < Math.max(1, st.repeat); r++)
      for (const k of tr.keys) keys.push({ ...k, v: k.v.slice(), f: st.start + ((k.f - lo) + r * (actionRange(a)[1] - lo)) * st.scale });
    keys.sort((x, y) => x.f - y.f);
    // repeats meet on the same frame: one key there when they agree; else the next repeat starts there and the
    // one before ends just before it (the jump a strip makes there)
    const out: Key[] = [];
    for (const k of keys) {
      const last = out[out.length - 1];
      if (last && Math.abs(last.f - k.f) <= 1e-6) {
        if (last.v.every((x, i) => Math.abs(x - k.v[i]) < 1e-9)) continue;
        last.f -= 0.01;
        last.e = "linear";
      }
      out.push(k);
    }
    s.tracks = s.tracks.filter((t) => !(t.obj === o.id && t.prop === tr.prop));
    s.tracks.push({ obj: o.id, prop: tr.prop, keys: out });
  }
  // an action nothing plays any more goes too
  if (!s.objs.some((x) => x.nla?.some((y) => y.action === a.id))) s.actions = s.actions!.filter((x) => x !== a);
}

// ------------------------------------------------------------ drivers

/** The value a driver variable reads: another object's property (one channel of it). */
function varValue(s: Scene3, v: Driver["vars"][number], propOf: PropOf): number {
  const o = s.objs.find((x) => x.id === v.obj);
  const val = o ? propOf(v.prop)?.get(o) : null;
  return val?.[v.ch] ?? 0;
}

/** Works out the drivers of every object at frame `f` (twice, so drivers that read driven values settle). */
export function applyDrivers(s: Scene3, f: number, propOf: PropOf) {
  const drv = s.objs.filter((o) => o.drivers?.some((d) => d.on));
  if (!drv.length) return;
  for (let pass = 0; pass < 2; pass++)
    for (const o of drv)
      for (const d of o.drivers!) {
        if (!d.on) continue;
        const fn = compileExpr(d.expr);
        if (typeof fn === "string") continue;
        const env: Record<string, number> = { frame: f, time: f / (s.fps || 30) };
        for (const v of d.vars) if (v.name) env[v.name] = varValue(s, v, propOf);
        const def = propOf(d.prop);
        const cur = def?.get(o);
        if (!def || !cur) continue;
        const x = fn(env);
        if (!Number.isFinite(x)) continue;
        cur[Math.min(cur.length - 1, d.ch)] = x;
        def.set(o, cur);
      }
}

// ------------------------------------------------------------ formulas

type Fn = (env: Record<string, number>) => number;

const FUNCS: Record<string, (...a: number[]) => number> = {
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  asin: Math.asin,
  acos: Math.acos,
  atan: Math.atan,
  atan2: Math.atan2,
  abs: Math.abs,
  sqrt: Math.sqrt,
  pow: Math.pow,
  exp: Math.exp,
  log: Math.log,
  floor: Math.floor,
  ceil: Math.ceil,
  round: Math.round,
  sign: Math.sign,
  min: Math.min,
  max: Math.max,
  fract: (x) => x - Math.floor(x),
  mod: (a, b) => a - b * Math.floor(a / b),
  clamp: (x, a = 0, b = 1) => Math.max(a, Math.min(b, x)),
  lerp: (a, b, t) => a + (b - a) * t,
  smoothstep: (a, b, x) => {
    const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
  },
  rad: (d) => (d * Math.PI) / 180,
  deg: (r) => (r * 180) / Math.PI,
  // smooth noise in −1…1
  noise: (x) => {
    const i = Math.floor(x),
      f = x - i;
    const h = (n: number) => {
      const s = Math.sin(n * 127.1 + 311.7) * 43758.5453;
      return (s - Math.floor(s)) * 2 - 1;
    };
    const u = f * f * (3 - 2 * f);
    return h(i) + (h(i + 1) - h(i)) * u;
  },
};
const CONSTS: Record<string, number> = { pi: Math.PI, tau: Math.PI * 2, e: Math.E };

const compiled = new Map<string, Fn | string>();

/**
 * Turns a formula into a function of its variables: numbers, names, + − × / % ^, comparisons, && || !, a ? b : c,
 * brackets and the functions above. Returns the error text when it cannot be read.
 */
export function compileExpr(src: string): Fn | string {
  const hit = compiled.get(src);
  if (hit) return hit;
  let out: Fn | string;
  try {
    out = parse(src);
  } catch (e) {
    out = e instanceof Error ? e.message : String(e);
  }
  if (compiled.size > 500) compiled.clear();
  compiled.set(src, out);
  return out;
}

/** The names a formula reads (other than the functions and constants). */
export function exprNames(src: string): string[] {
  return [...new Set((src.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []).filter((n) => !(n in FUNCS) && !(n in CONSTS)))];
}

function parse(src: string): Fn {
  const toks = src.match(/\d+\.?\d*(?:e[+-]?\d+)?|\.\d+(?:e[+-]?\d+)?|[A-Za-z_][A-Za-z0-9_]*|\*\*|<=|>=|==|!=|&&|\|\||[-+*/%^(),?:<>!]|\S/g) ?? [];
  let i = 0;
  const peek = () => toks[i];
  const take = (want?: string) => {
    const tk = toks[i++];
    if (want !== undefined && tk !== want) throw new Error(tk === undefined ? `“${want}” missing` : `“${want}” expected, not “${tk}”`);
    return tk;
  };
  const bin = (next: () => Fn, ops: Record<string, (a: number, b: number) => number>): Fn => {
    let a = next();
    while (peek() in ops) {
      const op = ops[take()];
      const l = a,
        r = next();
      a = (e) => op(l(e), r(e));
    }
    return a;
  };
  const ternary = (): Fn => {
    const c = or();
    if (peek() !== "?") return c;
    take();
    const a = ternary();
    take(":");
    const b = ternary();
    return (e) => (c(e) ? a(e) : b(e));
  };
  const or = () => bin(and, { "||": (a, b) => (a || b ? 1 : 0) });
  const and = () => bin(cmp, { "&&": (a, b) => (a && b ? 1 : 0) });
  const cmp = () =>
    bin(add, {
      "<": (a, b) => +(a < b),
      ">": (a, b) => +(a > b),
      "<=": (a, b) => +(a <= b),
      ">=": (a, b) => +(a >= b),
      "==": (a, b) => +(Math.abs(a - b) < 1e-9),
      "!=": (a, b) => +(Math.abs(a - b) >= 1e-9),
    });
  const add = () => bin(mul, { "+": (a, b) => a + b, "-": (a, b) => a - b });
  const mul = () => bin(unary, { "*": (a, b) => a * b, "/": (a, b) => a / b, "%": (a, b) => a % b });
  const unary = (): Fn => {
    if (peek() === "-") {
      take();
      const a = unary();
      return (e) => -a(e);
    }
    if (peek() === "+") {
      take();
      return unary();
    }
    if (peek() === "!") {
      take();
      const a = unary();
      return (e) => +!a(e);
    }
    return power();
  };
  const power = (): Fn => {
    const a = atom();
    if (peek() === "^" || peek() === "**") {
      take();
      const b = unary();
      return (e) => Math.pow(a(e), b(e));
    }
    return a;
  };
  const atom = (): Fn => {
    const tk = take();
    if (tk === undefined) throw new Error("the formula ends too soon");
    if (tk === "(") {
      const a = ternary();
      take(")");
      return a;
    }
    if (/^[\d.]/.test(tk)) {
      const v = Number(tk);
      if (!Number.isFinite(v)) throw new Error(`“${tk}” is not a number`);
      return () => v;
    }
    if (/^[A-Za-z_]/.test(tk)) {
      if (peek() === "(") {
        const f = FUNCS[tk];
        if (!f) throw new Error(`no function “${tk}”`);
        take("(");
        const args: Fn[] = [];
        if (peek() !== ")")
          for (;;) {
            args.push(ternary());
            if (peek() === ",") take();
            else break;
          }
        take(")");
        return (e) => f(...args.map((a) => a(e)));
      }
      if (tk in CONSTS) {
        const v = CONSTS[tk];
        return () => v;
      }
      return (e) => {
        const v = e[tk];
        if (v === undefined) throw new Error(`no variable “${tk}”`);
        return v;
      };
    }
    throw new Error(`“${tk}” unexpected`);
  };
  const f = ternary();
  if (i < toks.length) throw new Error(`“${toks[i]}” unexpected`);
  return (e) => {
    try {
      return f(e);
    } catch {
      return NaN;
    }
  };
}
