// Media import (linked by path), runtime caches (preview file, thumbnails, waveforms)
// and placing media on the timeline.
import { api, fileUrl, onEvent, type MediaInfo } from "./backend";
import { t } from "./i18n";
import type { Clip, MediaItem, Project, Track, TrackKind } from "./model";
import { clipEnd, defaultText, newTrack, uid } from "./model";
import { S, emit, mediaById } from "./store";
import { toast } from "./ui";

export interface MediaRuntime {
  playUrl: string | null;
  /** 0..1 while a remux / proxy is built */
  progress: number | null;
  error: string | null;
  offline: boolean;
  thumbs: HTMLImageElement[];
  peaks: Uint8Array | null;
  image: HTMLImageElement | null;
}

export const RT = new Map<string, MediaRuntime>();

export function rt(id: string): MediaRuntime {
  let r = RT.get(id);
  if (!r) {
    r = { playUrl: null, progress: null, error: null, offline: false, thumbs: [], peaks: null, image: null };
    RT.set(id, r);
  }
  return r;
}

const byProxyId = new Map<string, string>();

onEvent<{ id: string; progress: number }>("proxy-progress", (e) => {
  const r = RT.get(e.id);
  if (r) {
    r.progress = e.progress;
    emit("media");
  }
});
onEvent<{ id: string; playPath: string; error: string | null }>("proxy-done", (e) => {
  const r = RT.get(e.id);
  if (!r) return;
  r.progress = null;
  if (e.error) {
    r.error = e.error;
  } else {
    r.playUrl = fileUrl(e.playPath);
  }
  emit("media", "view");
  byProxyId.delete(e.id);
});

function infoOf(m: MediaItem): MediaInfo {
  return {
    path: m.path,
    name: m.name,
    kind: m.kind,
    duration: m.duration,
    width: m.width,
    height: m.height,
    fps: m.fps,
    hasVideo: m.hasVideo,
    hasAudio: m.hasAudio,
    container: m.container ?? "",
    vcodec: m.vcodec ?? "",
    acodec: m.acodec ?? "",
    size: m.size,
  };
}

/** Prepares preview playback, thumbnails and waveform for an item already in the project. */
export async function activate(m: MediaItem) {
  const r = rt(m.id);
  const info = infoOf(m);
  if (m.kind === "image") {
    r.playUrl = fileUrl(m.path);
    const img = new Image();
    img.decoding = "async";
    // CORS-clean so WebGL may upload it as a texture
    img.crossOrigin = "anonymous";
    img.src = r.playUrl;
    img.onload = () => emit("view");
    r.image = img;
  } else {
    try {
      const plan = await api.prepare(m.id, info);
      if (plan.mode === "direct" || plan.mode === "ready") r.playUrl = fileUrl(plan.playPath);
      else {
        r.progress = 0;
        byProxyId.set(m.id, plan.playPath);
      }
    } catch (e) {
      r.error = String(e);
    }
  }
  emit("media");
  api
    .thumbnails(info, m.kind === "video" ? 24 : 1)
    .then((paths) => {
      r.thumbs = paths.map((p) => {
        const img = new Image();
        if (p) img.src = fileUrl(p);
        img.onload = () => emit("media", "view");
        return img;
      });
    })
    .catch(() => {});
  if (m.hasAudio) {
    api
      .waveform(m.path)
      .then((buf) => {
        r.peaks = new Uint8Array(buf);
        emit("view");
      })
      .catch(() => {});
  }
}

/** Probes files and adds them to the project, referenced by path. Duplicates return the existing item. */
export async function importPaths(paths: string[], pasted = false): Promise<MediaItem[]> {
  const out: MediaItem[] = [];
  for (const path of paths) {
    const existing = S.project.media.find((m) => m.path.toLowerCase() === path.toLowerCase());
    if (existing) {
      out.push(existing);
      continue;
    }
    try {
      const info = await api.probe(path);
      const m: MediaItem = {
        id: uid("m"),
        path: info.path,
        name: info.name,
        kind: info.kind,
        duration: info.duration,
        width: info.width,
        height: info.height,
        fps: info.fps,
        hasAudio: info.hasAudio,
        hasVideo: info.hasVideo,
        size: info.size,
        vcodec: info.vcodec,
        acodec: info.acodec,
        container: info.container,
        pasted,
      };
      S.project.media.push(m);
      out.push(m);
      activate(m);
    } catch (e) {
      const name = path.split(/[\\/]/).pop() ?? path;
      toast(t("toast.importFailed", { name, e: String(e) }), "error");
    }
  }
  emit("media", "project");
  return out;
}

/** After loading a project: re-link runtime state and flag missing files. */
export async function activateAll(p: Project) {
  RT.clear();
  const exist = await api.filesExist(p.media.map((m) => m.path)).catch(() => p.media.map(() => true));
  p.media.forEach((m, i) => {
    if (!exist[i]) {
      rt(m.id).offline = true;
      return;
    }
    activate(m);
  });
  emit("media", "view");
  if (exist.some((e) => !e)) import("./relink").then((r) => r.reportMissing());
}

// ------------------------------------------------------------ placing on the timeline

export function naturalSize(c: Clip): [number, number] {
  const m = mediaById(c.mediaId);
  if (m && m.width > 0) return [m.width, m.height];
  return [S.project.seq.width, S.project.seq.height];
}

/** Scale that fits a source into the sequence (only ever shrinks), like Premiere's "set to frame size". */
export function fitScale(w: number, h: number): number {
  const { width, height } = S.project.seq;
  if (w <= 0 || h <= 0) return 100;
  const s = Math.min(width / w, height / h, 1) * 100;
  return Math.round(s * 100) / 100;
}

export function trackFree(track: Track, start: number, end: number, ignore: Set<string> = new Set()): boolean {
  return !S.project.clips.some(
    (c) => c.trackId === track.id && !ignore.has(c.id) && c.start < end - 1e-6 && clipEnd(c) > start + 1e-6,
  );
}

/** Lowest unlocked track of a kind that is free over [start, end); creates a new one when all are busy. */
export function findFreeTrack(kind: TrackKind, start: number, end: number): Track {
  const tracks = S.project.tracks.filter((t) => t.kind === kind && !t.locked);
  // video: V1 is the lowest (last in display order); audio: A1 is the first
  const ordered = kind === "video" ? [...tracks].reverse() : tracks;
  for (const tr of ordered) if (trackFree(tr, start, end)) return tr;
  return addTrack(kind);
}

export function addTrack(kind: TrackKind): Track {
  const n = S.project.tracks.filter((t) => t.kind === kind).length + 1;
  const tr = newTrack(kind, `${kind === "video" ? "V" : "A"}${n}`);
  if (kind === "video") S.project.tracks.unshift(tr);
  else S.project.tracks.push(tr);
  return tr;
}

export const STILL_DURATION = 5;

/** Creates clips for a media item at `time`. Returns the created clips (video + linked audio). */
export function placeMedia(m: MediaItem, time: number, videoTrack?: Track, audioTrack?: Track): Clip[] {
  const p = S.project;
  const dur = m.kind === "image" ? STILL_DURATION : Math.max(1 / p.seq.fps, m.duration);
  const end = time + dur;
  const made: Clip[] = [];
  const link = m.kind === "video" && m.hasAudio ? uid("l") : undefined;
  if (m.kind === "video" || m.kind === "image") {
    const vt = videoTrack && trackFree(videoTrack, time, end) ? videoTrack : findFreeTrack("video", time, end);
    const scale = fitScale(m.width, m.height);
    const c: Clip = {
      id: uid("c"),
      trackId: vt.id,
      kind: m.kind === "image" ? "image" : "video",
      mediaId: m.id,
      name: m.name,
      start: time,
      in: 0,
      dur,
      speed: 1,
      link,
      uniformScale: true,
      props: {
        position: { v: [p.seq.width / 2, p.seq.height / 2], anim: false, keys: [] },
        scale: { v: [scale], anim: false, keys: [] },
        rotation: { v: [0], anim: false, keys: [] },
        opacity: { v: [100], anim: false, keys: [] },
      },
    };
    p.clips.push(c);
    made.push(c);
  }
  if (m.kind === "audio" || (m.kind === "video" && m.hasAudio)) {
    const at = audioTrack && trackFree(audioTrack, time, end) ? audioTrack : findFreeTrack("audio", time, end);
    const a: Clip = {
      id: uid("c"),
      trackId: at.id,
      kind: "audio",
      mediaId: m.id,
      name: m.name,
      start: time,
      in: 0,
      dur,
      speed: 1,
      link,
      props: { volume: { v: [0], anim: false, keys: [] } },
    };
    p.clips.push(a);
    made.push(a);
  }
  return made;
}

export function makeTextClip(content: string, time: number): Clip {
  const p = S.project;
  const end = time + STILL_DURATION;
  const tr = findFreeTrack("video", time, end);
  const c: Clip = {
    id: uid("c"),
    trackId: tr.id,
    kind: "text",
    name: content.split("\n")[0].slice(0, 40) || "Text",
    start: time,
    in: 0,
    dur: STILL_DURATION,
    speed: 1,
    uniformScale: true,
    text: defaultText(content),
    props: {
      position: { v: [p.seq.width / 2, p.seq.height * 0.8], anim: false, keys: [] },
      scale: { v: [Math.round((p.seq.height / 2160) * 1000) / 10], anim: false, keys: [] },
      rotation: { v: [0], anim: false, keys: [] },
      opacity: { v: [100], anim: false, keys: [] },
    },
  };
  p.clips.push(c);
  return c;
}

export function makeSolidClip(time: number, color = "#2d8ceb"): Clip {
  const p = S.project;
  const tr = findFreeTrack("video", time, time + STILL_DURATION);
  const c: Clip = {
    id: uid("c"),
    trackId: tr.id,
    kind: "solid",
    name: "Color matte",
    start: time,
    in: 0,
    dur: STILL_DURATION,
    speed: 1,
    color,
    uniformScale: true,
    props: {
      position: { v: [p.seq.width / 2, p.seq.height / 2], anim: false, keys: [] },
      scale: { v: [100], anim: false, keys: [] },
      rotation: { v: [0], anim: false, keys: [] },
      opacity: { v: [100], anim: false, keys: [] },
    },
  };
  p.clips.push(c);
  return c;
}

/** An adjustment layer: its effects, transform and opacity apply to everything below it. */
export function makeAdjustClip(time: number): Clip {
  const tr = findFreeTrack("video", time, time + STILL_DURATION);
  const c: Clip = { id: uid("c"), trackId: tr.id, kind: "adjust", name: "Adjustment layer", start: time, in: 0, dur: STILL_DURATION, speed: 1, uniformScale: true, props: {}, fx: [] };
  S.project.clips.push(c);
  return c;
}
