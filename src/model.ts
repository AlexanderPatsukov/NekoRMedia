// Project model. Serialised as-is to .nekov files and sent to the Rust exporter
// (see src-tauri/src/model.rs, which must stay in sync).
import type { Comp } from "./motion/model";

export type Interp = "linear" | "ease" | "easeIn" | "easeOut" | "hold";

export interface Keyframe {
  id: string;
  /** seconds of clip content (see clipLocal) */
  t: number;
  v: number[];
  interp: Interp;
  /** Graphics tab only: the speed curve leaving this key, [influence 0..1 of the segment, slope (1: steady)] */
  eo?: [number, number];
  /** Graphics tab only: the speed curve arriving at this key */
  ei?: [number, number];
  /** Graphics tab only, positions: the motion path's handles out of and into this key, relative to its value
   * (absent: smooth, worked out from the neighbours; [0, 0]: a corner) */
  so?: number[];
  si?: number[];
}

export interface Prop {
  v: number[];
  anim: boolean;
  keys: Keyframe[];
  /** Graphics tab only: an expression that works out the value from the keyed one (see motion/expr.ts) */
  expr?: string;
  /** the expression is used (off: kept but ignored) */
  exprOn?: boolean;
}

export type PropName = "position" | "scale" | "scaleWidth" | "rotation" | "anchor" | "opacity" | "volume";

/** "nest": a compound clip showing a sub-sequence from `Project.sequences` (see nest.ts) */
export type ClipKind = "video" | "audio" | "image" | "text" | "solid" | "adjust" | "nest";
export type TrackKind = "video" | "audio";

export interface TextStyle {
  content: string;
  font: string;
  size: number;
  weight: number;
  italic: boolean;
  color: string;
  align: "left" | "center" | "right";
  lineHeight: number;
  strokeColor: string;
  strokeWidth: number;
  bgColor: string;
  bgOpacity: number;
  bgPad: number;
  shadow: boolean;
  /** shadow look, % of the font size (defaults 12 / 4) and colour */
  shadowBlur?: number;
  shadowDist?: number;
  shadowColor?: string;
  /** second fill colour: vertical gradient from `color` (top) to `color2` (bottom); empty = solid */
  color2?: string;
  /** outer outline drawn around the first one */
  stroke2Color?: string;
  stroke2Width?: number;
  /** soft glow behind the letters, radius in px */
  glow?: number;
  glowColor?: string;
}

export interface Clip {
  id: string;
  trackId: string;
  kind: ClipKind;
  mediaId?: string;
  name: string;
  /** timeline seconds */
  start: number;
  /** source seconds at clip head (stills / text: virtual offset) */
  in: number;
  /** timeline seconds */
  dur: number;
  speed: number;
  /** clips sharing a link id move, trim and delete together (video + its audio) */
  link?: string;
  props: Partial<Record<PropName, Prop>>;
  text?: TextStyle;
  color?: string;
  /** solids: natural size in pixels (defaults to the frame) */
  size?: [number, number];
  uniformScale?: boolean;
  /** stacked video effects, applied top to bottom (see fx.ts) */
  fx?: Effect[];
  /** seconds; opacity for visual clips, gain for audio clips */
  fadeIn?: number;
  fadeOut?: number;
  /** layer blend mode (see BLEND_MODES in gl.ts); absent = normal */
  blend?: string;
  /** nest clips: id of the sub-sequence in Project.sequences; `in` is in sub-sequence seconds */
  seqId?: string;
  /** a rendered composition of the Graphics tab (Project.comps); its picture is updated when the composition is */
  compId?: string;
}

export interface Effect {
  id: string;
  type: string;
  on: boolean;
  params: Record<string, Prop>;
  /** non-numeric settings, e.g. { path } of a LUT file */
  data?: Record<string, string>;
  /** works only on this part of the clip: [from, to) in clip-local seconds (clipLocal); absent = the whole clip */
  range?: [number, number];
}

export interface Transition {
  id: string;
  kind: string;
  /** seconds */
  dur: number;
  /** clip that ends at the cut (absent: the incoming clip fades in) */
  outClip?: string;
  /** clip that starts at the cut (absent: the outgoing clip fades out) */
  inClip?: string;
}

export interface Marker {
  id: string;
  /** sequence seconds */
  t: number;
  name: string;
  color: string;
}

export interface Track {
  id: string;
  kind: TrackKind;
  name: string;
  muted: boolean;
  hidden: boolean;
  locked: boolean;
  /** audio only: when any audio track is soloed, only soloed tracks are heard */
  solo?: boolean;
  /** user-facing track name next to the V1/A1 pill */
  label?: string;
}

export interface MediaItem {
  id: string;
  path: string;
  name: string;
  kind: "video" | "audio" | "image";
  duration: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  hasVideo: boolean;
  size: number;
  vcodec?: string;
  acodec?: string;
  container?: string;
  /** pasted from clipboard (stored in the app's pasted folder) */
  pasted?: boolean;
}

export interface Sequence {
  width: number;
  height: number;
  fps: number;
  background: string;
}

/**
 * A timeline besides the main one: its own tracks, clips and frame settings, sharing the project's media.
 * It is opened from the timeline switcher or placed in another timeline as a nest clip (kind "nest", by id);
 * all of them live in the root project's flat list.
 */
export interface NestedSequence {
  id: string;
  name: string;
  /** the timeline's own frame size, rate and background (old projects: absent, the parent's; see migrateSequences) */
  seq?: Sequence;
  tracks: Track[];
  clips: Clip[];
  transitions?: Transition[];
  markers?: Marker[];
}

export interface Project {
  version: 1;
  name: string;
  seq: Sequence;
  media: MediaItem[];
  /** display order, top to bottom: V3, V2, V1, A1, A2 */
  tracks: Track[];
  clips: Clip[];
  inPoint: number | null;
  outPoint: number | null;
  transitions?: Transition[];
  /** timeline markers; they also make the YouTube chapter list */
  markers?: Marker[];
  /** YouTube thumbnails: each is a one-frame document edited in the Thumbnail workspace */
  thumbs?: Project[];
  /** nested sequences referenced by nest clips (flat: nests inside nests are listed here too) */
  sequences?: NestedSequence[];
  /** the Graphics tab's compositions (motion/model.ts); kept out of the timeline's undo history, which they have
   * their own of */
  comps?: Comp[];
}

/** Nesting deeper than this is not rendered (also stops a sequence that contains itself). */
export const MAX_NEST_DEPTH = 8;

/**
 * The project as seen from inside nest clip `c`: the sub-sequence's tracks and clips with the parent's
 * frame, media and sequence list. Null when the sequence is missing.
 */
export function nestedProject(p: Project, c: Clip): Project | null {
  const s = c.seqId ? p.sequences?.find((x) => x.id === c.seqId) : undefined;
  if (!s) return null;
  return { ...p, seq: s.seq ?? p.seq, tracks: s.tracks, clips: s.clips, transitions: s.transitions ?? [], markers: s.markers ?? [], inPoint: null, outPoint: null };
}

/** Gives every timeline of an old project its own frame settings (they used to share the main one's). */
export function migrateSequences(p: Project) {
  for (const s of p.sequences ?? []) s.seq ??= { ...p.seq };
}

/**
 * Every clip of the project including the ones inside nested sequences (for rasters and audio prep). The first
 * copy of an id wins: while a nest is open, its own (older) entry is still in the sequence list.
 */
export function allClips(p: Project): Clip[] {
  const seen = new Set<string>();
  return [...p.clips, ...(p.sequences ?? []).flatMap((s) => s.clips)].filter((c) => !seen.has(c.id) && !!seen.add(c.id));
}

let counter = 0;
export function uid(prefix = "x"): string {
  counter = (counter + 1) % 1e6;
  return `${prefix}${Date.now().toString(36)}${counter.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export function newTrack(kind: TrackKind, name: string, label = ""): Track {
  return { id: uid("t"), kind, name, label, muted: false, hidden: false, locked: false };
}

/** Whether an audio track is heard (mute and solo). */
export function audible(p: Project, tr: Track | undefined): boolean {
  if (!tr || tr.muted) return false;
  const anySolo = p.tracks.some((x) => x.kind === "audio" && x.solo);
  return !anySolo || !!tr.solo;
}

export function newProject(): Project {
  return {
    version: 1,
    name: "Untitled",
    seq: { width: 3840, height: 2160, fps: 30, background: "#000000" },
    media: [],
    tracks: [
      newTrack("video", "V3", "Titles"),
      newTrack("video", "V2", "Overlays"),
      newTrack("video", "V1", "Main"),
      newTrack("audio", "A1", "Main audio"),
      newTrack("audio", "A2", "Music"),
    ],
    clips: [],
    inPoint: null,
    outPoint: null,
    transitions: [],
    thumbs: [],
  };
}

export function defaultText(content: string): TextStyle {
  return {
    content,
    font: "Inter Variable",
    size: 140,
    weight: 800,
    italic: false,
    color: "#ffffff",
    align: "center",
    lineHeight: 1.12,
    strokeColor: "#000000",
    strokeWidth: 0,
    bgColor: "#000000",
    bgOpacity: 0,
    bgPad: 32,
    shadow: true,
  };
}

export function clipEnd(c: Clip): number {
  return c.start + c.dur;
}

/** Keyframe time base: seconds of clip content, so keys stay on their frame when the head is trimmed. */
export function clipLocal(c: Clip, t: number): number {
  return t - c.start + c.in / (c.speed || 1);
}
export function localToTimeline(c: Clip, local: number): number {
  return local + c.start - c.in / (c.speed || 1);
}

export function isVisual(c: Clip): boolean {
  return c.kind !== "audio";
}

export function sequenceDuration(p: Project): number {
  let d = 0;
  for (const c of p.clips) d = Math.max(d, clipEnd(c));
  return d;
}

export function snapToFrame(t: number, fps: number): number {
  return Math.round(t * fps) / fps;
}
