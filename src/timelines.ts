// Several timelines per project, like DaVinci Resolve: the main one plus any number in Project.sequences, each with
// its own frame size and rate (Sequence settings while it is open). A timeline can be placed in another one as a
// nest clip; the timeline switcher in the timeline bar lists them all.
import { t } from "./i18n";
import type { Clip, NestedSequence, Project, Transition } from "./model";
import { clipEnd, newProject, sequenceDuration, uid } from "./model";
import { pause } from "./player";
import { S, edit, emit, openSeqId, openSeqIds, openTimeline, otherClipLists, renameTimeline, rootProject } from "./store";
import { askName, showMenu, toast, type MenuItem } from "./ui";
import { sequenceDialog } from "./dialogs";

const EPS = 1e-6;

export const timelines = (): NestedSequence[] => S.project.sequences ?? [];

/** Display name of the open timeline. */
export function currentTimelineName(): string {
  const id = openSeqId();
  return id ? (timelines().find((s) => s.id === id)?.name ?? "") : t("tls.main");
}

function go(id: string | null) {
  if (S.playing) pause();
  openTimeline(id);
}

/** Every timeline's clip list, the open one included. */
function allLists(): Clip[][] {
  return [S.project.clips, ...otherClipLists()];
}

/** Timeline ids reachable from `id` through nest clips (itself included). */
function contained(id: string, seen = new Set<string>()): Set<string> {
  if (seen.has(id)) return seen;
  seen.add(id);
  const s = timelines().find((x) => x.id === id);
  const open = openSeqId();
  const clips = id === open ? S.project.clips : (s?.clips ?? []);
  for (const c of clips) if (c.kind === "nest" && c.seqId) contained(c.seqId, seen);
  return seen;
}

export async function newTimeline() {
  const name = await askName(t("tls.new"), t("tls.defaultName", { n: timelines().length + 1 }), t("dlg.ok"), t("dlg.cancel"));
  if (!name) return;
  const root = rootProject();
  const fresh = newProject();
  const seq: NestedSequence = { id: uid("s"), name, seq: { ...root.seq }, tracks: fresh.tracks, clips: [], transitions: [], markers: [] };
  edit(() => (S.project.sequences = [...timelines(), seq]));
  go(seq.id);
}

/** A copy of the open timeline with new clip ids (rasters and the player key clips by id). */
export async function duplicateTimeline() {
  const from = S.project;
  const name = await askName(t("tls.duplicate"), t("tls.copyName", { name: currentTimelineName() }), t("dlg.ok"), t("dlg.cancel"));
  if (!name) return;
  const copy = JSON.parse(JSON.stringify({ tracks: from.tracks, clips: from.clips, transitions: from.transitions ?? [], markers: from.markers ?? [] })) as {
    tracks: NestedSequence["tracks"];
    clips: Clip[];
    transitions: Transition[];
    markers: NonNullable<NestedSequence["markers"]>;
  };
  const ids = new Map<string, string>();
  const links = new Map<string, string>();
  for (const c of copy.clips) {
    ids.set(c.id, uid("c"));
    c.id = ids.get(c.id)!;
    if (c.link) {
      if (!links.has(c.link)) links.set(c.link, uid("l"));
      c.link = links.get(c.link);
    }
  }
  for (const tr of copy.transitions) {
    tr.id = uid("x");
    if (tr.outClip) tr.outClip = ids.get(tr.outClip);
    if (tr.inClip) tr.inClip = ids.get(tr.inClip);
  }
  const seq: NestedSequence = { id: uid("s"), name, seq: { ...from.seq }, ...copy };
  edit(() => (S.project.sequences = [...timelines(), seq]));
  go(seq.id);
}

async function rename(id: string) {
  const s = timelines().find((x) => x.id === id);
  if (!s) return;
  const name = await askName(t("tls.rename"), s.name, t("dlg.ok"), t("dlg.cancel"));
  if (name) renameTimeline(id, name);
}

function deleteTimeline(id: string) {
  const s = timelines().find((x) => x.id === id);
  if (!s) return;
  if (allLists().some((l) => l.some((c) => c.kind === "nest" && c.seqId === id))) {
    toast(t("tls.inUse"), "error");
    return;
  }
  if (!confirm(t("tls.confirmDelete", { name: s.name }))) return;
  if (openSeqIds().includes(id)) go(null);
  edit(() => (S.project.sequences = timelines().filter((x) => x.id !== id)));
  toast(t("tls.deleted", { name: s.name }));
}

/** Places timeline `id` in the open one as a nest clip at the playhead, on the lowest free unlocked video track. */
export function insertTimeline(id: string) {
  const s = timelines().find((x) => x.id === id);
  if (!s) return;
  // a timeline cannot show itself, directly or through its nests
  const reach = contained(id);
  if (openSeqIds().some((o) => reach.has(o))) {
    toast(t("tls.cycle"), "error");
    return;
  }
  const sub: Project = { ...S.project, tracks: s.tracks, clips: s.clips };
  const dur = sequenceDuration(sub) || 5;
  const start = S.time;
  const vtracks = S.project.tracks.filter((tr) => tr.kind === "video" && !tr.locked).reverse();
  const track = vtracks.find((tr) => !S.project.clips.some((c) => c.trackId === tr.id && c.start < start + dur - EPS && clipEnd(c) > start + EPS));
  if (!track) {
    toast(t("tls.noRoom"), "error");
    return;
  }
  const clip: Clip = { id: uid("c"), trackId: track.id, kind: "nest", seqId: id, name: s.name, start, in: 0, dur, speed: 1, uniformScale: true, props: {}, fx: [] };
  // a timeline of another size fits the frame
  const own = s.seq ?? S.project.seq;
  const k = Math.min(S.project.seq.width / own.width, S.project.seq.height / own.height);
  if (Math.abs(k - 1) > 1e-6) clip.props.scale = { v: [k * 100], anim: false, keys: [] };
  edit(() => S.project.clips.push(clip));
  S.selClips = new Set([clip.id]);
  emit("selection");
}

/** The timeline switcher menu (button in the timeline bar). */
export function timelineMenu(x: number, y: number) {
  const open = openSeqId();
  const items: MenuItem[] = [
    { label: t("tls.main"), checked: open === null, run: () => go(null) },
    ...timelines().map((s) => ({ label: s.name, checked: s.id === open, run: () => go(s.id) })),
    { sep: true },
    { label: t("tls.new"), run: newTimeline },
    { label: t("tls.duplicate"), run: duplicateTimeline },
    { label: t("tls.settings"), run: sequenceDialog },
  ];
  if (open) {
    items.push({ label: t("tls.rename"), run: () => rename(open) }, { label: t("tls.delete"), run: () => deleteTimeline(open) });
  }
  const others = timelines().filter((s) => s.id !== open);
  if (others.length) {
    items.push({ sep: true });
    for (const s of others) items.push({ label: t("tls.insert", { name: s.name }), run: () => insertTimeline(s.id) });
  }
  showMenu(x, y, items);
}
