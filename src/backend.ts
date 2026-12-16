// Thin typed wrappers over the Rust commands.
import { convertFileSrc } from "@tauri-apps/api/core";
import { invoke } from "./applog";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export interface MediaInfo {
  path: string;
  name: string;
  kind: "video" | "audio" | "image";
  duration: number;
  width: number;
  height: number;
  fps: number;
  hasVideo: boolean;
  hasAudio: boolean;
  container: string;
  vcodec: string;
  acodec: string;
  size: number;
}

export interface MicfxMic {
  id: string;
  name: string;
  /** the music-to-microphone effect is on it */
  on: boolean;
}

export interface MicfxStatus {
  /** Windows only */
  supported: boolean;
  /** the microphones (ids) it is on */
  on: string[];
  /** the effect ran a moment ago (a program is listening to the microphone) */
  live: boolean;
  /** the shared memory's version: 0 none yet, 1 an old effect (music only), 2 music and the live voice */
  version: number;
  /** the installed effect is not this app's (putting it on again updates it) */
  outdated: boolean;
}

export interface PlayPlan {
  mode: "direct" | "ready" | "remux" | "proxy";
  playPath: string;
}

export interface AppStatus {
  ffmpeg: string | null;
  ffmpegVersion: string | null;
  encoders: string[];
  cacheDir: string;
  pastedDir: string;
  autosavePath: string;
  /** "Projects" next to the program (Autosave inside it) */
  projectsDir: string;
  /** app data: downloaded models and caches */
  dataDir: string;
  templatesPath: string;
  grabsDir: string;
  /** where recordings go by default (Videos\NekoVideo) */
  recordingsDir: string;
}

export interface ClipboardContent {
  kind: "files" | "image" | "text" | "empty";
  paths: string[];
  text: string;
  seq: number;
}

export interface ExportProgress {
  phase: "audio" | "video" | "loudness";
  frame: number;
  total: number;
  fps: number;
  eta: number;
}

/** An installed font face (see src-tauri/src/fonts.rs). */
export interface SysFont {
  family: string;
  style: string;
  path: string;
  index: number;
  weight: number;
  italic: boolean;
}

/** Recording and streaming (src-tauri/src/capture.rs, capaudio.rs). */
export interface CapScreen {
  index: number;
  width: number;
  height: number;
  /** a small JPEG of the display, base64 */
  thumb: string;
}
export interface CapAudioDevice {
  id: string;
  name: string;
  isDefault: boolean;
}
export interface CapDevices {
  screens: CapScreen[];
  cameras: string[];
  mics: CapAudioDevice[];
  speakers: CapAudioDevice[];
}
export interface CamMode {
  width: number;
  height: number;
  fps: number;
  mjpeg: boolean;
}
export interface CapAudioSrc {
  id: string | null;
  gain: number;
  muted: boolean;
}
/** A program's window a window capture can show. */
export interface CapWindow {
  title: string;
  /** the program's file name ("chrome.exe"), "" when unknown */
  exe: string;
  /** the inside of the window, in pixels */
  width: number;
  height: number;
  minimized: boolean;
}
export type CapRect = [number, number, number, number];
/** A video input of the run: a display (Desktop Duplication), a camera (DirectShow) or a window (GDI, by its title;
 * by its program when the title changed). */
export type CapSource =
  | { kind: "screen"; index: number; width: number; height: number; region: CapRect | null; cursor: boolean; gdi: boolean }
  | { kind: "camera"; name: string; size: string | null; fps: number | null; mjpeg: boolean }
  | { kind: "window"; title: string; exe: string | null; cursor: boolean; game: boolean; gdi: boolean }
  /** the VTuber tab's picture: RGBA frames sent by `captureAvatar` while the run goes */
  | { kind: "avatar"; width: number; height: number; fps: number };
/** How a slot shows its source (canvas pixels; a round camera is square, `rect`'s width both ways). */
export interface CapSlotPlace {
  visible: boolean;
  rect: CapRect;
  circle: boolean;
  mirror: boolean;
  /** the part of the source cut off first: left, top, right, bottom (parts of its size) */
  crop: [number, number, number, number];
}
/** What the canvas shows: each slot's place, and which set of HUD pictures (0 or 1). */
export interface CapPlace {
  slots: CapSlotPlace[];
  set: 0 | 1;
}
export interface CapTransition {
  kind: "cut" | "fade";
  ms: number;
}
export interface CaptureConfig {
  sources: CapSource[];
  /** bottom to top: the source each slot shows (a source may have several) */
  slots: number[];
  /** HUD pictures go in: in each of two sets, one under each slot and one on top (captureHud index set * (slots + 1) + j) */
  hud: boolean;
  /** what shows when it starts */
  place: CapPlace;
  audio: boolean;
  width: number;
  height: number;
  fps: number;
  record: string | null;
  streams: { id: string; server: string }[];
  encoder: string;
  /** p1…p7 (NVENC), ultrafast…veryslow (x264, QSV), speed/balanced/quality (AMF); "" a good default */
  preset: string;
  /** constant quality of a recording (lower is better) */
  quality: number;
  /** while streaming too: the recording's own quality (a second encoding); null: the stream's */
  recordQuality: number | null;
  bitrate: number;
  audioBitrate: number;
  previewWidth: number;
  previewQuality: number;
  background: string;
  /** one display filling the canvas straight to a graphics-card encoder (nothing can change while it runs) */
  fast: boolean;
  /** displays grabbed by the app's own Desktop Duplication (Rust) instead of an ffmpeg each; turns the fast path off */
  ownCapture: boolean;
  /** where the scene allows it, the canvas built on the graphics card (else on the processor's cores) */
  gpu: boolean;
  /** the preview's frames a second; null: the canvas's */
  previewFps: number | null;
  /** the page shows the preview the graphics card draws into the window (when the canvas is built there) */
  nativeView: boolean;
}
export interface CapStats {
  frame: number;
  fps: number;
  drops: number;
  dups: number;
  kbps: number;
  size: number;
  outUs: number;
  ended: boolean;
  messages: string[];
  failed: number[];
  /** the streams (by their order) that gave up */
  failedStreams: number[];
  retrying: number[];
  /** the VTuber avatar's frames a second as they reach the run (0: none) */
  avatarFps: number;
  /** the canvas is built on the graphics card (else on the processor) */
  gpu: boolean;
  /** the canvas is built by the app (on the graphics card or the processor's cores), not by ffmpeg */
  ownCanvas: boolean;
  /** the preview is drawn into the window by the graphics card: the page leaves its place clear (see captureView) */
  native: boolean;
  /** the graphics card encodes the picture itself (ffmpeg only writes it and the sound) */
  cardEncodes: boolean;
  /** the run's sources (by index in its config) whose picture stopped (a window closed) or that were not there */
  lost: number[];
}
export interface CapLevels {
  mic: [number, number] | null;
  system: [number, number] | null;
  master: [number, number];
  micError: string | null;
  systemError: string | null;
}
export interface CapPoll {
  running: boolean;
  recording: boolean;
  streaming: boolean;
  elapsed: number;
  frameSeq: number;
  stats: CapStats | null;
  levels: CapLevels | null;
  /** changes reach the run while it goes on */
  liveEdit: boolean;
  /** a scene change is under way */
  switching: boolean;
}
export interface CapStopped {
  file: string | null;
  error: string | null;
  stats: CapStats;
}

/** The Downloader's helpers (src-tauri/src/grab.rs). */
export interface GrabTools {
  ytdlp: string | null;
  ytdlpVersion: string | null;
  ffmpeg: string | null;
  /** where yt-dlp goes when the user agrees to fetch it */
  toolsDir: string;
  musicDir: string;
  downloadsDir: string;
}

export const isTauri = () => typeof (window as any).__TAURI_INTERNALS__ !== "undefined";

/** Where the app's own links go instead of the Windows browser (the Browser tab, when its setting says so); true when
 * it took the link. */
let openUrlHook: ((url: string) => boolean) | null = null;
export function setOpenUrlHook(f: ((url: string) => boolean) | null) {
  openUrlHook = f;
}

export const api = {
  status: () => invoke<AppStatus>("app_status"),
  probe: (path: string) => invoke<MediaInfo>("probe_media", { path }),
  prepare: (id: string, info: MediaInfo) => invoke<PlayPlan>("prepare_media", { id, info }),
  thumbnails: (info: MediaInfo, count: number) => invoke<string[]>("media_thumbnails", { info, count }),
  waveform: (path: string) => invoke<ArrayBuffer>("media_waveform", { path }),
  /**
   * a frame from the monitor's own decoder: a 32-byte header (f64 time, u32 width, height (0: no new picture), YUV
   * matrix, ring, slot) and NV12 pixels. `ring`: the clip's ring of shared memory the page holds (0: none yet); the
   * pixels then lie in its slot (Windows: "sharedbufferreceived"). Null: they follow the header.
   */
  vdecFrame: (key: string, path: string, w: number, h: number, height: number, t: number, have: number | null, waitMs: number, ring: number | null) =>
    invoke<ArrayBuffer>("vdec_frame", { key, path, w, h, height, t, have, waitMs, ring }),
  vdecClose: (key: string) => invoke<void>("vdec_close", { key }),
  /** a camera raw file, demosaiced to linear RGB (see src-tauri/src/raw.rs for the layout) */
  decodeRaw: (path: string) => invoke<ArrayBuffer>("decode_raw", { path }),
  decodeImage: (path: string) => invoke<ArrayBuffer>("decode_image", { path }),
  encodeImage: (pre: string[], src: string, post: string[], dst: string) => invoke<void>("encode_image", { pre, src, post, dst }),
  /** HEIC from an 8-bit PNG (`crf` 0…51, lower is better). */
  encodeSequence: (pattern: string, fps: number, alpha: boolean, dst: string) => invoke<void>("encode_sequence", { pattern, fps, alpha, dst }),
  encodeHeic: (src: string, w: number, h: number, crf: number, dst: string) => invoke<void>("encode_heic", { src, w, h, crf, dst }),
  clipboardRead: () => invoke<ClipboardContent>("clipboard_read"),
  clipboardMark: (text: string) => invoke<number>("clipboard_mark", { text }),
  clipboardSeq: () => invoke<number>("clipboard_seq"),
  /** raw RGBA as the IPC body */
  clipboardWriteFiles: (paths: string[]) => invoke<number>("clipboard_write_files", { paths }),
  clipboardWriteImage: (rgba: Uint8Array, width: number, height: number) =>
    invoke<number>("clipboard_write_image", rgba, { headers: { "x-size": `${width}x${height}` } }),
  writeText: (path: string, contents: string) => invoke<void>("write_text_file", { path, contents }),
  readText: (path: string) => invoke<string>("read_text_file", { path }),
  filesExist: (paths: string[]) => invoke<boolean[]>("files_exist", { paths }),
  listFiles: (dir: string, ext: string) => invoke<{ path: string; name: string; size: number; modified: number }[]>("list_files", { dir, ext }),
  removeFile: (path: string) => invoke<void>("remove_file", { path }),
  replaceFile: (tmp: string, dst: string) => invoke<void>("replace_file", { tmp, dst }),
  findFiles: (root: string, names: string[]) => invoke<Record<string, string>>("find_files", { root, names }),
  /** bytes go as a raw IPC body (no JSON), the path base64-encoded in a header */
  writeBinary: (path: string, bytes: Uint8Array) =>
    invoke<void>("write_binary_file", bytes, { headers: { "x-path": btoa(String.fromCharCode(...new TextEncoder().encode(path))) } }),
  /** music to the microphone (Windows): the microphones, the state, turning it on (asks for the administrator) */
  micfxMics: () => invoke<MicfxMic[]>("micfx_mics"),
  micfxStatus: () => invoke<MicfxStatus>("micfx_status"),
  micfxSet: (id: string, on: boolean) => invoke<void>("micfx_set", { id, on }),
  /** stereo float frames, interleaved, as a raw IPC body */
  micfxPush: (frames: Float32Array, rate: number) =>
    invoke<void>("micfx_push", new Uint8Array(frames.buffer, frames.byteOffset, frames.byteLength), { headers: { "x-rate": String(rate) } }),
  micfxGain: (gain: number) => invoke<void>("micfx_gain", { gain }),
  downloadFile: (url: string, path: string, size: number) => invoke<string>("download_file", { url, path, size }),
  downloadCancel: () => invoke<void>("download_cancel"),
  reveal: (path: string) => invoke<void>("reveal_in_explorer", { path }),
  openPath: (path: string) => invoke<void>("open_path", { path }),
  exportStart: (req: unknown) => invoke<void>("export_start", { req }),
  exportCancel: () => invoke<void>("export_cancel"),
  renderStill: (req: unknown) => invoke<string>("render_still", { req }),
  detectSilences: (path: string, from: number, to: number, noiseDb: number, minDur: number) =>
    invoke<[number, number][]>("detect_silences", { path, from, to, noiseDb, minDur }),
  /** a copy of the source's audio with the clip's repair effects (noise, clicks, clipping, sibilance), cached */
  repairMedia: (path: string, clip: unknown) => invoke<string>("repair_media", { path, clip }),
  extractFrame: (path: string, time: number) => invoke<string>("extract_frame", { path, time }),
  listFonts: () => invoke<SysFont[]>("list_fonts"),
  /** one face as a standalone font file (cut out of a .ttc collection) */
  fontBytes: (path: string, index: number) => invoke<ArrayBuffer>("font_bytes", { path, index }),
  captureDevices: () => invoke<CapDevices>("capture_devices"),
  /** the windows a window capture can show, the topmost first */
  captureWindows: () => invoke<CapWindow[]>("capture_windows"),
  captureCameraModes: (name: string) => invoke<CamMode[]>("capture_camera_modes", { name }),
  /** opens the sound devices (null: that source off); refused ("busy") while a recording with sound runs */
  captureAudio: (mic: CapAudioSrc | null, system: CapAudioSrc | null) => invoke<void>("capture_audio", { mic, system }),
  captureGain: (which: "mic" | "system", gain: number, muted: boolean) => invoke<void>("capture_gain", { which, gain, muted }),
  /** errors "nokey:<id>" when a destination has no saved stream key */
  captureStart: (cfg: CaptureConfig) => invoke<void>("capture_start", { cfg }),
  captureStop: (mp4: boolean) => invoke<CapStopped>("capture_stop", { mp4 }),
  capturePoll: () => invoke<CapPoll>("capture_poll"),
  /** the latest preview picture: its number (8 bytes, little-endian) then the JPEG; empty when nothing newer than `after` */
  captureFrame: (after: number) => invoke<ArrayBuffer>("capture_frame", { after }),
  /** Where the graphics card's preview shows in the window (device pixels of its client area); null: nowhere. */
  captureView: (rect: [number, number, number, number] | null) => invoke<void>("capture_view", { rect }),
  captureIdle: () => invoke<void>("capture_idle"),
  /** a HUD picture (PNG, the canvas's size; kept as QOI) for the running capture and the next ones */
  captureHud: (index: number, png: Uint8Array) => invoke<void>("capture_hud", png, { headers: { "x-index": String(index) } }),
  /** the VTuber avatar's latest picture (RGBA, straight alpha); an empty one clears it */
  captureAvatar: (rgba: Uint8Array, w: number, h: number) => invoke<void>("capture_avatar", rgba, { headers: { "x-size": `${w}x${h}` } }),
  /** where the avatar's pictures go faster than `captureAvatar`: a local WebSocket's port and the key its path needs */
  captureAvatarSocket: () => invoke<[number, string]>("capture_avatar_socket"),
  /** where the running capture shows each slot and which HUD set (at once) */
  capturePlace: (place: CapPlace) => invoke<void>("capture_place", { place }),
  /** a scene change: the new scene's HUD pictures are already in the set `place` names */
  captureSwitch: (place: CapPlace, transition: CapTransition) => invoke<void>("capture_switch", { place, transition }),
  streamKeySet: (id: string, key: string) => invoke<void>("stream_key_set", { id, key }),
  /** destinations with a saved key (the keys never come back) */
  streamKeys: () => invoke<string[]>("stream_keys"),
  openUrl: (url: string) => (openUrlHook?.(url) ? Promise.resolve() : invoke<void>("open_url", { url })),
  // the Player and Downloader tabs (src-tauri/src/grab.rs)
  grabTools: () => invoke<GrabTools>("grab_tools"),
  grabScan: (dirs: string[], exts: string[]) => invoke<{ path: string; size: number; modified: number }[]>("grab_scan", { dirs, exts }),
  grabGet: (url: string, referer = "") => invoke<string>("grab_get", { url, referer }),
  grabFetch: (id: string, url: string, path: string, referer = "", overwrite = false, resume = false, rate = "") =>
    invoke<void>("grab_fetch", { id, url, path, referer, overwrite, resume, rate }),
  grabYtdlp: (id: string, args: string[]) => invoke<void>("grab_ytdlp", { id, args }),
  grabYtdlpJson: (args: string[]) => invoke<string>("grab_ytdlp_json", { args }),
  grabCancel: (id: string) => invoke<void>("grab_cancel", { id }),
  grabPause: (id: string) => invoke<void>("grab_pause", { id }),
  /** up to `len` bytes of a file from `offset` (tags and cover pictures) */
  grabRead: (path: string, offset: number, len: number) => invoke<ArrayBuffer>("grab_read", { path, offset, len }),
  grabSetYtdlp: (path: string) => invoke<void>("grab_set_ytdlp", { path }),
  /** how many files a folder holds (its subfolders too) and their size together */
  grabDirSize: (dir: string) => invoke<{ files: number; bytes: number }>("grab_dir_size", { dir }),
  /** everything in `from` moved into `to` (subfolders kept); "move-progress" events tell how far it is */
  grabMoveDir: (from: string, to: string) => invoke<MoveResult>("grab_move_dir", { from, to }),
  grabMoveStop: () => invoke<void>("grab_move_stop"),
};

/** What a move of a folder came to: the files now elsewhere (old path, new path); those copied whose original could
 *  not be removed (held open), so they are in both places; those not moved. */
export interface MoveResult {
  moved: { from: string; to: string }[];
  kept: string[];
  failed: string[];
  error: string;
  stopped: boolean;
}

/** How far a move is ("move-progress"). */
export interface MoveProgress {
  done: number;
  total: number;
  bytes: number;
  totalBytes: number;
  file: string;
}

export function fileUrl(path: string): string {
  return isTauri() ? convertFileSrc(path) : path;
}

export function onEvent<T>(name: string, fn: (payload: T) => void): Promise<UnlistenFn> {
  if (!isTauri()) return Promise.resolve(() => {});
  return listen<T>(name, (e) => fn(e.payload));
}
