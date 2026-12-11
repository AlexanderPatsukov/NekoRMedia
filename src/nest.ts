// Nested sequences: "Nest" turns the selected clips into one compound clip whose content is a sub-sequence
// stored in Project.sequences. The monitor (monitor.ts) and the exporter (export.rs) render it recursively.
import { t } from "./i18n";
import type { Clip, NestedSequence, Track } from "./model";
import { clipEnd, uid } from "./model";
import { S, edit, emit, selectedClips, trackById } from "./store";
import { toast } from "./ui";

const EPS = 1e-6;

/**
 * Moves the selected clips into a new sequence and puts a nest clip in their place, on the lowest video track of
 * the selection. The sub-sequence keeps the track layout and the clips keep their tracks, times (shifted so the
 * nest starts at 0), keyframes, effects and the transitions between them, so the picture stays the same.
 */
export function nestSelection(): boolean {
  const p = S.project;
  const sel = selectedClips().filter((c) => !trackById(c.trackId)?.locked);
  if (!sel.some((c) => c.kind !== "audio")) {
    toast(t("nest.needVisual"), "error");
    return false;
  }
  const ids = new Set(sel.map((c) => c.id));
  const start = Math.min(...sel.map((c) => c.start));
  const end = Math.max(...sel.map(clipEnd));
  const vtracks = p.tracks.filter((tr) => tr.kind === "video");
  // display order is top to bottom, so the lowest track has the largest index
  const lowest = Math.max(...sel.filter((c) => c.kind !== "audio").map((c) => vtracks.findIndex((tr) => tr.id === c.trackId)));
  const target = vtracks[lowest];
  if (p.clips.some((c) => !ids.has(c.id) && c.trackId === target.id && c.start < end - EPS && clipEnd(c) > start + EPS)) {
    toast(t("nest.blocked"), "error");
    return false;
  }
  const n = (p.sequences?.length ?? 0) + 1;
  const name = t("nest.name", { n });
  edit(() => {
    const trackMap = new Map<string, string>();
    const tracks: Track[] = p.tracks.map((tr) => {
      const copy = { ...tr, id: uid("t"), locked: false };
      trackMap.set(tr.id, copy.id);
      return copy;
    });
    // keyframes and fades are clip-relative, so shifting `start` keeps every value on its frame
    const clips: Clip[] = sel.map((c) => ({ ...c, trackId: trackMap.get(c.trackId)!, start: c.start - start }));
    const inside = (id?: string) => !id || ids.has(id);
    const touches = (id?: string) => !!id && ids.has(id);
    const all = p.transitions ?? [];
    const moved = all.filter((tr) => (touches(tr.outClip) || touches(tr.inClip)) && inside(tr.outClip) && inside(tr.inClip));
    // a transition between a nested clip and one that stays behind has nothing to join any more
    p.transitions = all.filter((tr) => !touches(tr.outClip) && !touches(tr.inClip));
    const seq: NestedSequence = { id: uid("s"), name, seq: { ...p.seq }, tracks, clips, transitions: moved, markers: [] };
    p.sequences = [...(p.sequences ?? []), seq];
    p.clips = p.clips.filter((c) => !ids.has(c.id));
    const nest: Clip = {
      id: uid("c"),
      trackId: target.id,
      kind: "nest",
      seqId: seq.id,
      name,
      start,
      in: 0,
      dur: end - start,
      speed: 1,
      uniformScale: true,
      props: {},
      fx: [],
    };
    p.clips.push(nest);
    S.selClips = new Set([nest.id]);
    S.selKeys = [];
  });
  emit("selection");
  toast(t("nest.done", { name }));
  return true;
}
