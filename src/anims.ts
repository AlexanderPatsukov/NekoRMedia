// One-click animation presets: they write ordinary keyframes, so everything stays editable in Effect Controls.
import { ensureProp, evalProp, sortKeys } from "./keyframes";
import { newEffect } from "./fx";
import type { Clip, Interp, Prop, PropName } from "./model";
import { clipEnd, clipLocal, uid } from "./model";
import { S } from "./store";
import { layerXf } from "./transform";

export interface Anim {
  id: string;
  label: string;
  labelRu: string;
  /** the effect it animates, when not the clip's motion (its presets list it) */
  base?: "mask";
  apply(c: Clip): void;
}

type Key = [number, number[], Interp]; // seconds from clip start (or end when negative), value, interpolation

/** Replaces keys of `name` inside the preset's time span and turns the stopwatch on. */
function put(c: Clip, name: PropName, keys: Key[], def: number[]) {
  putProp(c, ensureProp(c, name, def), keys);
}

/** The same, for a parameter of an effect (added to the clip when missing). */
function putFx(c: Clip, type: string, key: string, keys: Key[], statics: Record<string, number[]> = {}) {
  c.fx ??= [];
  let e = c.fx.find((x) => x.type === type);
  if (!e) c.fx.push((e = newEffect(type)));
  e.on = true;
  for (const [k, v] of Object.entries(statics)) e.params[k] = { v, anim: false, keys: [] };
  putProp(c, e.params[key], keys);
}

function putProp(c: Clip, p: Prop, keys: Key[]) {
  const fps = S.project.seq.fps;
  const toLocal = (s: number) => clipLocal(c, s >= 0 ? c.start + s : clipEnd(c) + s);
  const locals = keys.map(([s]) => toLocal(s));
  const lo = Math.min(...locals) - 0.5 / fps,
    hi = Math.max(...locals) + 0.5 / fps;
  if (!p.anim) {
    p.anim = true;
    p.keys = [];
  }
  p.keys = p.keys.filter((k) => k.t < lo || k.t > hi);
  keys.forEach(([, v, interp], i) => p.keys.push({ id: uid("k"), t: Math.round(locals[i] * fps) / fps, v, interp }));
  sortKeys(p);
}

/** Current static value of a property (the value a preset animates towards). */
function base(c: Clip, name: PropName, def: number[]): number[] {
  const p = c.props[name];
  if (!p) return def;
  return p.anim ? evalProp(p, clipLocal(c, c.start + Math.min(c.dur / 2, 0.6))) : p.v;
}

export const ANIMS: Anim[] = [
  {
    id: "wipeIn",
    base: "mask",
    label: "Wipe reveal (typewriter)",
    labelRu: "Проявление слева (печатная машинка)",
    apply(c) {
      const st = { y: [50], height: [160], feather: [3], ellipse: [0], invert: [0] };
      putFx(c, "mask", "x", [[0, [0], "linear"], [0.9, [50], "easeOut"]], st);
      putFx(c, "mask", "width", [[0, [0], "linear"], [0.9, [100], "easeOut"]]);
    },
  },
  {
    id: "wipeOut",
    base: "mask",
    label: "Wipe away",
    labelRu: "Уход вправо",
    apply(c) {
      const st = { y: [50], height: [160], feather: [3], ellipse: [0], invert: [0] };
      putFx(c, "mask", "x", [[-0.7, [50], "easeIn"], [-1e-3, [100], "linear"]], st);
      putFx(c, "mask", "width", [[-0.7, [100], "easeIn"], [-1e-3, [0], "linear"]]);
    },
  },
  {
    id: "irisIn",
    base: "mask",
    label: "Iris open",
    labelRu: "Круглое раскрытие",
    apply(c) {
      const st = { x: [50], y: [50], feather: [4], ellipse: [1], invert: [0] };
      putFx(c, "mask", "width", [[0, [0], "linear"], [0.7, [160], "easeOut"]], st);
      putFx(c, "mask", "height", [[0, [0], "linear"], [0.7, [160], "easeOut"]]);
    },
  },
  {
    id: "kenBurnsIn",
    label: "Slow zoom in (Ken Burns)",
    labelRu: "Медленный наезд",
    apply(c) {
      const s = base(c, "scale", [100])[0];
      put(c, "scale", [[0, [s], "linear"], [-1e-3, [s * 1.15], "linear"]], [100]);
    },
  },
  {
    id: "kenBurnsOut",
    label: "Slow zoom out",
    labelRu: "Медленный отъезд",
    apply(c) {
      const s = base(c, "scale", [100])[0];
      put(c, "scale", [[0, [s * 1.15], "linear"], [-1e-3, [s], "linear"]], [100]);
    },
  },
  {
    id: "popIn",
    label: "Pop in",
    labelRu: "Выпрыгивание",
    apply(c) {
      const s = base(c, "scale", [100])[0];
      put(c, "scale", [[0, [0], "easeOut"], [0.22, [s * 1.12], "ease"], [0.36, [s], "ease"]], [100]);
      put(c, "opacity", [[0, [0], "linear"], [0.1, [100], "linear"]], [100]);
    },
  },
  {
    id: "popOut",
    label: "Pop out",
    labelRu: "Исчезновение с отскоком",
    apply(c) {
      const s = base(c, "scale", [100])[0];
      put(c, "scale", [[-0.36, [s], "ease"], [-0.22, [s * 1.12], "ease"], [-1e-3, [0], "easeIn"]], [100]);
    },
  },
  ...(["left", "right", "up", "down"] as const).map<Anim>((dir) => ({
    id: `slideIn_${dir}`,
    label: `Slide in from ${dir === "up" ? "bottom" : dir === "down" ? "top" : dir}`,
    labelRu: { left: "Выезд слева", right: "Выезд справа", up: "Выезд снизу", down: "Выезд сверху" }[dir],
    apply(c) {
      const W = S.project.seq.width,
        H = S.project.seq.height;
      const [x, y] = base(c, "position", [W / 2, H / 2]);
      const xf = layerXf(c, c.start);
      const halfW = (xf.w * Math.abs(xf.sx)) / 2,
        halfH = (xf.h * Math.abs(xf.sy)) / 2;
      const from =
        dir === "left" ? [-halfW, y] : dir === "right" ? [W + halfW, y] : dir === "up" ? [x, H + halfH] : [x, -halfH];
      put(c, "position", [[0, from, "easeOut"], [0.45, [x, y], "ease"]], [W / 2, H / 2]);
    },
  })),
  {
    id: "slideOut_left",
    label: "Slide out to the left",
    labelRu: "Уезд влево",
    apply(c) {
      const W = S.project.seq.width,
        H = S.project.seq.height;
      const [x, y] = base(c, "position", [W / 2, H / 2]);
      const xf = layerXf(c, c.start);
      put(c, "position", [[-0.45, [x, y], "ease"], [-1e-3, [-(xf.w * Math.abs(xf.sx)) / 2, y], "easeIn"]], [W / 2, H / 2]);
    },
  },
  {
    id: "spinIn",
    label: "Spin in",
    labelRu: "Влёт с вращением",
    apply(c) {
      const s = base(c, "scale", [100])[0];
      const r = base(c, "rotation", [0])[0];
      put(c, "scale", [[0, [0], "easeOut"], [0.5, [s], "ease"]], [100]);
      put(c, "rotation", [[0, [r - 180], "easeOut"], [0.5, [r], "ease"]], [0]);
    },
  },
  {
    id: "punchIn",
    label: "Punch in (zoom on cut)",
    labelRu: "Резкий зум на склейке",
    apply(c) {
      const s = base(c, "scale", [100])[0];
      put(c, "scale", [[0, [s], "hold"], [0.001, [s * 1.25], "hold"]], [100]);
    },
  },
  {
    id: "wiggle",
    label: "Heartbeat pulse",
    labelRu: "Пульсация",
    apply(c) {
      const s = base(c, "scale", [100])[0];
      const keys: Key[] = [];
      for (let tt = 0; tt < c.dur - 0.05; tt += 0.5) {
        keys.push([tt, [s], "ease"], [tt + 0.12, [s * 1.06], "ease"]);
      }
      keys.push([-1e-3, [s], "ease"]);
      put(c, "scale", keys, [100]);
    },
  },
];
