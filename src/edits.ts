// Timeline edit operations (pure mutations on S.project; callers wrap them in undo steps).
import type { Clip, Keyframe, Prop, PropName } from "./model";
import { clipEnd, nestedProject, sequenceDuration, uid } from "./model";
import { S, mediaById, trackById } from "./store";

const EPS = 1e-6;

export function cloneClip(c: Clip): Clip {
  const n: Clip = JSON.parse(JSON.stringify(c));
  n.id = uid("c");
  for (const p of Object.values(n.props) as Prop[]) if (p) p.keys.forEach((k: Keyframe) => (k.id = uid("k")));
  return n;
}

/** Longest the clip may run given its source (Infinity for stills, text and mattes). */
export function sourceLimit(c: Clip): { minIn: number; maxSrc: number } {
  if (c.kind === "video" || c.kind === "audio") {
    const m = mediaById(c.mediaId);
    return { minIn: 0, maxSrc: m ? m.duration : Infinity };
  }
  if (c.kind === "nest") {
    const sub = nestedProject(S.project, c);
    return { minIn: 0, maxSrc: sub ? Math.max(sequenceDuration(sub), c.in + c.dur * c.speed) : Infinity };
  }
  return { minIn: -Infinity, maxSrc: Infinity };
}

/** Splits at timeline time t; returns the right-hand piece or null. */
export function splitClip(c: Clip, t: number): Clip | null {
  const fps = S.project.seq.fps;
  if (t <= c.start + 0.5 / fps || t >= clipEnd(c) - 0.5 / fps) return null;
  const right = cloneClip(c);
  right.start = t;
  right.in = c.in + (t - c.start) * c.speed;
  right.dur = clipEnd(c) - t;
  c.dur = t - c.start;
  S.project.clips.push(right);
  return right;
}

/** Splits a clip and its linked partners; right pieces get their own link. */
export function splitLinked(c: Clip, t: number): Clip[] {
  const group = c.link ? S.project.clips.filter((x) => x.link === c.link) : [c];
  const newLink = c.link ? uid("l") : undefined;
  const out: Clip[] = [];
  for (const g of group) {
    if (trackById(g.trackId)?.locked) continue;
    const r = splitClip(g, t);
    if (r) {
      r.link = newLink;
      out.push(r);
    }
  }
  return out;
}

/** Clears [start, end) on a track, trimming, splitting or deleting clips that overlap. */
export function overwrite(trackId: string, start: number, end: number, exclude: Set<string>) {
  const p = S.project;
  for (const c of [...p.clips]) {
    if (c.trackId !== trackId || exclude.has(c.id)) continue;
    const cs = c.start,
      ce = clipEnd(c);
    if (ce <= start + EPS || cs >= end - EPS) continue;
    if (cs >= start - EPS && ce <= end + EPS) {
      p.clips.splice(p.clips.indexOf(c), 1);
    } else if (cs < start && ce > end) {
      const r = splitClip(c, end);
      if (r) r.link = undefined;
      c.dur = start - cs;
    } else if (cs < start) {
      c.dur = start - cs;
    } else {
      const d = end - cs;
      c.start = end;
      c.in += d * c.speed;
      c.dur -= d;
    }
  }
}

export function deleteClips(ids: Set<string>) {
  S.project.clips = S.project.clips.filter((c) => !ids.has(c.id));
}

/** Removes clips and closes the gaps they leave on their tracks. */
export function rippleDelete(ids: Set<string>) {
  const removed = S.project.clips.filter((c) => ids.has(c.id));
  deleteClips(ids);
  // per track, from the latest gap backwards so shifts do not interfere
  const byTrack = new Map<string, Clip[]>();
  for (const c of removed) {
    if (!byTrack.has(c.trackId)) byTrack.set(c.trackId, []);
    byTrack.get(c.trackId)!.push(c);
  }
  for (const [trackId, list] of byTrack) {
    list.sort((a, b) => b.start - a.start);
    for (const r of list) {
      const end = clipEnd(r);
      const blocked = S.project.clips.some((c) => c.trackId === trackId && c.start < end - EPS && clipEnd(c) > r.start + EPS);
      if (blocked) continue;
      for (const c of S.project.clips) if (c.trackId === trackId && c.start >= end - EPS) c.start -= r.dur;
    }
  }
}

/** Removes the time range [s, e) from every unlocked track and pulls everything after it left. */
export function rippleRemoveRange(s: number, e: number) {
  if (e - s <= EPS) return;
  for (const tr of S.project.tracks) {
    if (tr.locked) continue;
    overwrite(tr.id, s, e, new Set());
    for (const c of S.project.clips) if (c.trackId === tr.id && c.start >= e - EPS) c.start -= e - s;
  }
  // markers follow the material (inside the cut they land on its start)
  for (const m of S.project.markers ?? []) {
    if (m.t >= e - EPS) m.t -= e - s;
    else if (m.t > s) m.t = s;
  }
}

function unlockedEdits(): number[] {
  const pts = new Set<number>();
  for (const c of S.project.clips) {
    if (trackById(c.trackId)?.locked) continue;
    pts.add(c.start);
    pts.add(clipEnd(c));
  }
  return [...pts].sort((a, b) => a - b);
}

/** Q: ripple-trims from the previous edit point to the playhead. */
export function rippleTrimStart(t: number): number | null {
  const prev = unlockedEdits().filter((x) => x < t - EPS).pop();
  if (prev === undefined) return null;
  rippleRemoveRange(prev, t);
  return prev;
}
/** W: ripple-trims from the playhead to the next edit point. */
export function rippleTrimEnd(t: number): boolean {
  const next = unlockedEdits().find((x) => x > t + EPS);
  if (next === undefined) return false;
  rippleRemoveRange(t, next);
  return true;
}

/** Edit points of all clips, for Up/Down navigation and snapping. */
export function editPoints(exclude?: Set<string>): number[] {
  const pts = new Set<number>([0]);
  for (const c of S.project.clips) {
    if (exclude?.has(c.id)) continue;
    pts.add(c.start);
    pts.add(clipEnd(c));
  }
  return [...pts].sort((a, b) => a - b);
}

export function keyframeTimes(c: Clip): number[] {
  const set = new Set<number>();
  for (const [, p] of Object.entries(c.props) as [PropName, Prop][]) if (p?.anim) for (const k of p.keys) set.add(k.t);
  return [...set].sort((a, b) => a - b);
}
