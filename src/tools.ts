// Trim-style edit tools (DaVinci Resolve / Premiere): ripple, roll, slip, slide, rate stretch.
// A session captures the clips it touches at drag start; apply(d) re-derives everything from that
// snapshot, so dragging back and forth never accumulates error.
import { sourceLimit } from "./edits";
import type { Clip } from "./model";
import { clipEnd } from "./model";
import { S, linkedOf, trackById } from "./store";

export type EditTool = "select" | "trim" | "blade" | "ripple" | "roll" | "slip" | "slide" | "rate";
export type TrimMode = "trim" | "ripple" | "roll" | "slip" | "slide" | "rate";

const EPS = 1e-4;

interface Snap {
  c: Clip;
  start: number;
  in: number;
  dur: number;
  speed: number;
}
const snap = (c: Clip): Snap => ({ c, start: c.start, in: c.in, dur: c.dur, speed: c.speed });
const restore = (s: Snap) => {
  s.c.start = s.start;
  s.c.in = s.in;
  s.c.dur = s.dur;
  s.c.speed = s.speed;
};

export function neighbor(c: Clip, side: "left" | "right"): Clip | undefined {
  return S.project.clips.find(
    (x) => x !== c && x.trackId === c.trackId && (side === "right" ? Math.abs(x.start - clipEnd(c)) < EPS : Math.abs(clipEnd(x) - c.start) < EPS),
  );
}

function group(c: Clip, linked: boolean): Clip[] {
  return (linked && S.linkedSelection ? linkedOf(c) : [c]).filter((x) => !trackById(x.trackId)?.locked);
}

export interface TrimSession {
  mode: TrimMode;
  /** applies a timeline delta in seconds; returns the delta actually applied after limits */
  apply(d: number): number;
  /** label for the on-timeline readout */
  label: string;
}

/** Room a clip has before its source runs out. */
function headRoom(s: Snap) {
  const lim = sourceLimit(s.c);
  return lim.minIn === -Infinity ? Infinity : (s.in - lim.minIn) / s.speed;
}
function tailRoom(s: Snap) {
  const lim = sourceLimit(s.c);
  return lim.maxSrc === Infinity ? Infinity : (lim.maxSrc - (s.in + s.dur * s.speed)) / s.speed;
}

export function beginTrim(mode: TrimMode, clip: Clip, side: "left" | "right" | "body", linked = true): TrimSession {
  const frame = 1 / S.project.seq.fps;
  const members = group(clip, linked).map(snap);
  const all = new Set(members.map((m) => m.c.id));
  let lo = -Infinity,
    hi = Infinity;
  const clampSet = (a: number, b: number) => {
    lo = Math.max(lo, a);
    hi = Math.min(hi, b);
  };
  const extra: Snap[] = [];

  if (mode === "ripple") {
    // downstream clips on the tracks being trimmed follow the edit
    const tracks = new Set(members.map((m) => m.c.trackId));
    for (const m of members) {
      const edge = side === "right" ? m.start + m.dur : m.start + m.dur;
      for (const x of S.project.clips) if (!all.has(x.id) && tracks.has(x.trackId) && x.start >= edge - EPS && !extra.some((e) => e.c === x)) extra.push(snap(x));
      if (side === "right") clampSet(frame - m.dur, tailRoom(m));
      else clampSet(-headRoom(m), m.dur - frame);
    }
    return {
      mode,
      label: "Ripple",
      apply(d) {
        d = Math.min(hi, Math.max(lo, d));
        members.forEach(restore);
        extra.forEach(restore);
        for (const m of members) {
          if (side === "right") m.c.dur = m.dur + d;
          else {
            m.c.in = m.in + d * m.speed;
            m.c.dur = m.dur - d;
          }
        }
        const shift = side === "right" ? d : -d;
        for (const x of extra) x.c.start = x.start + shift;
        return d;
      },
    };
  }

  if (mode === "roll") {
    const pairs: { a: Snap; b: Snap }[] = [];
    for (const m of members) {
      const other = neighbor(m.c, side === "right" ? "right" : "left");
      if (!other || trackById(other.trackId)?.locked) continue;
      const a = side === "right" ? m : snap(other);
      const b = side === "right" ? snap(other) : m;
      pairs.push({ a, b });
      clampSet(Math.max(frame - a.dur, -headRoom(b)), Math.min(b.dur - frame, tailRoom(a)));
    }
    return {
      mode,
      label: "Roll",
      apply(d) {
        if (!pairs.length) return 0;
        d = Math.min(hi, Math.max(lo, d));
        for (const { a, b } of pairs) {
          restore(a);
          restore(b);
          a.c.dur = a.dur + d;
          b.c.start = b.start + d;
          b.c.in = b.in + d * b.speed;
          b.c.dur = b.dur - d;
        }
        return d;
      },
    };
  }

  if (mode === "slip") {
    // content follows the mouse: dragging right reveals earlier frames
    for (const m of members) clampSet(-tailRoom(m), headRoom(m));
    return {
      mode,
      label: "Slip",
      apply(d) {
        d = Math.min(hi, Math.max(lo, d));
        for (const m of members) {
          restore(m);
          m.c.in = m.in - d * m.speed;
        }
        return d;
      },
    };
  }

  if (mode === "slide") {
    const parts: { m: Snap; prev?: Snap; next?: Snap }[] = [];
    for (const m of members) {
      const p = neighbor(m.c, "left");
      const n = neighbor(m.c, "right");
      const prev = p && !all.has(p.id) ? snap(p) : undefined;
      const next = n && !all.has(n.id) ? snap(n) : undefined;
      parts.push({ m, prev, next });
      // gaps on either side also limit the slide
      const before = S.project.clips.filter((x) => x.trackId === m.c.trackId && !all.has(x.id) && clipEnd(x) <= m.start + EPS);
      const after = S.project.clips.filter((x) => x.trackId === m.c.trackId && !all.has(x.id) && x.start >= m.start + m.dur - EPS);
      const gapL = prev ? Infinity : m.start - Math.max(0, ...before.map(clipEnd));
      const gapR = next ? Infinity : Math.min(Infinity, ...after.map((x) => x.start)) - (m.start + m.dur);
      clampSet(prev ? frame - prev.dur : -gapL, next ? next.dur - frame : gapR);
      if (prev) clampSet(-Infinity, tailRoom(prev));
      if (next) clampSet(-headRoom(next), Infinity);
    }
    return {
      mode,
      label: "Slide",
      apply(d) {
        d = Math.min(hi, Math.max(lo, d));
        for (const { m, prev, next } of parts) {
          restore(m);
          m.c.start = m.start + d;
          if (prev) {
            restore(prev);
            prev.c.dur = prev.dur + d;
          }
          if (next) {
            restore(next);
            next.c.start = next.start + d;
            next.c.in = next.in + d * next.speed;
            next.c.dur = next.dur - d;
          }
        }
        return d;
      },
    };
  }

  if (mode === "rate") {
    for (const m of members) {
      const src = m.dur * m.speed;
      // speed limits 5%..1600%
      const minDur = Math.max(frame, src / 16);
      const maxDur = src / 0.05;
      const others = S.project.clips.filter((x) => x.trackId === m.c.trackId && !all.has(x.id));
      if (side === "right") {
        const nextStart = Math.min(Infinity, ...others.filter((x) => x.start >= m.start + m.dur - EPS).map((x) => x.start));
        clampSet(minDur - m.dur, Math.min(maxDur, nextStart - m.start) - m.dur);
      } else {
        const prevEnd = Math.max(0, ...others.filter((x) => clipEnd(x) <= m.start + EPS).map(clipEnd));
        clampSet(prevEnd - m.start, m.dur - minDur);
        clampSet(m.dur - maxDur, Infinity);
      }
    }
    return {
      mode,
      label: "Rate",
      apply(d) {
        d = Math.min(hi, Math.max(lo, d));
        for (const m of members) {
          restore(m);
          const src = m.dur * m.speed;
          if (side === "right") m.c.dur = m.dur + d;
          else {
            m.c.start = m.start + d;
            m.c.dur = m.dur - d;
          }
          m.c.speed = src / m.c.dur;
        }
        return d;
      },
    };
  }

  // plain trim (selection tool): limited by neighbours, no ripple
  for (const m of members) {
    const others = S.project.clips.filter((x) => x.trackId === m.c.trackId && !all.has(x.id));
    if (side === "left") {
      const prevEnd = Math.max(0, ...others.filter((x) => clipEnd(x) <= m.start + EPS).map(clipEnd));
      clampSet(Math.max(prevEnd - m.start, -headRoom(m)), m.dur - frame);
    } else {
      const nextStart = Math.min(Infinity, ...others.filter((x) => x.start >= m.start + m.dur - EPS).map((x) => x.start));
      clampSet(frame - m.dur, Math.min(nextStart - (m.start + m.dur), tailRoom(m)));
    }
  }
  return {
    mode: "trim",
    label: "Trim",
    apply(d) {
      d = Math.min(hi, Math.max(lo, d));
      for (const m of members) {
        restore(m);
        if (side === "left") {
          m.c.start = m.start + d;
          m.c.in = m.in + d * m.speed;
          m.c.dur = m.dur - d;
        } else m.c.dur = m.dur + d;
      }
      return d;
    },
  };
}
