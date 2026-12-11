// Copy / cut / paste. Clips copied inside the app paste as clips; anything else on the system clipboard
// (files from Explorer, screenshots, a copied path, text) is pasted onto the timeline at the playhead.
import { api } from "./backend";
import { cloneClip, deleteClips, overwrite } from "./edits";
import { t } from "./i18n";
import type { Clip, MediaItem } from "./model";
import { clipEnd, uid } from "./model";
import { findFreeTrack, importPaths, makeTextClip, placeMedia, STILL_DURATION } from "./media";
import { S, commit, emit, selectedClips, snapshot, trackById } from "./store";
import { timecode, toast } from "./ui";

let internal: { clips: Clip[]; seq: number } | null = null;

export async function copyClips(cut = false) {
  const sel = selectedClips();
  if (!sel.length) return;
  internal = { clips: JSON.parse(JSON.stringify(sel)), seq: -1 };
  try {
    internal.seq = await api.clipboardMark(`NekoRMedia: ${sel.length} clip(s)`);
  } catch {
    internal.seq = -1;
  }
  if (cut) {
    const before = snapshot();
    deleteClips(new Set(sel.map((c) => c.id)));
    S.selClips.clear();
    commit(before);
    emit("selection");
  }
}

export async function paste() {
  let seq = -2;
  try {
    seq = await api.clipboardSeq();
  } catch {}
  if (internal && (internal.seq === seq || internal.seq === -1)) return pasteClips(internal.clips);
  return pasteSystem();
}

function pasteClips(src: Clip[]) {
  const before = snapshot();
  const min = Math.min(...src.map((c) => c.start));
  const offset = S.time - min;
  const links = new Map<string, string>();
  const made: Clip[] = [];
  for (const c of src) {
    const n = cloneClip(c);
    n.start = c.start + offset;
    if (c.link) {
      if (!links.has(c.link)) links.set(c.link, uid("l"));
      n.link = links.get(c.link);
    }
    const tr = trackById(c.trackId);
    if (!tr || tr.locked) n.trackId = findFreeTrack(c.kind === "audio" ? "audio" : "video", n.start, clipEnd(n)).id;
    made.push(n);
  }
  const ids = new Set(made.map((c) => c.id));
  for (const n of made) overwrite(n.trackId, n.start, clipEnd(n), ids);
  S.project.clips.push(...made);
  S.selClips = ids;
  commit(before);
  emit("selection", "project");
  toast(t("toast.pasted", { n: made.length, tc: timecode(S.time, S.project.seq.fps) }));
}

/** Places media one after another starting at `time`, each on the lowest free track (overlays stack up). */
export function placeSequential(items: MediaItem[], time: number): Clip[] {
  let cursor = time;
  const made: Clip[] = [];
  for (const m of items) {
    made.push(...placeMedia(m, cursor));
    cursor += m.kind === "image" ? STILL_DURATION : m.duration;
  }
  return made;
}

async function pasteSystem() {
  let content;
  try {
    content = await api.clipboardRead();
  } catch (e) {
    toast(String(e), "error");
    return;
  }
  const before = snapshot();
  if (content.kind === "files" || content.kind === "image") {
    const items = await importPaths(content.paths, content.kind === "image");
    if (!items.length) return;
    const made = placeSequential(items, S.time);
    S.selClips = new Set(made.map((c) => c.id));
    commit(before);
    emit("selection", "project");
    toast(t("toast.pasted", { n: items.length, tc: timecode(S.time, S.project.seq.fps) }));
    document.dispatchEvent(new CustomEvent("nv:placed", { detail: items }));
  } else if (content.kind === "text" && content.text.trim()) {
    const c = makeTextClip(content.text.trim(), S.time);
    S.selClips = new Set([c.id]);
    commit(before);
    emit("selection", "project");
  } else {
    toast(t("toast.clipboardEmpty"));
  }
}
