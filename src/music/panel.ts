// The PLAYER tab: a music library made of folders (scanned for audio files, their tags and covers read in the
// background), albums, playlists, the play queue, the usual controls (play/pause, previous/next, seek on the track's
// waveform, volume, shuffle, repeat), crossfading between tracks, a ten-band equalizer, lyrics (an .lrc beside the
// file, the file's tags, or LRCLIB), tracks or whole playlists fetched from YouTube or SoundCloud with yt-dlp, and
// tracks sent to the video project or its timeline, and cuts (an intro, silence, an advert at the end) that playback
// skips, offered by itself from the waveform and SponsorBlock. Playback goes on while another tab is open; media keys
// work through the Media Session API. Pure parts: music/lib.ts, music/tags.ts and music/trim.ts; downloads go through
// grab/jobs.ts.
import { open } from "@tauri-apps/plugin-dialog";
import { api, fileUrl, isTauri, onEvent, type MoveProgress } from "../backend";
import { getLang, t, type I18nKey } from "../i18n";
import { askName, closeMenu, dialog, h, icon, iconButton, select, showMenu, toast, type MenuItem } from "../ui";
import {
  PLAY_EXT,
  EQ_BANDS,
  EQ_PRESETS,
  PlayQueue,
  eqPresetOf,
  filterTracks,
  fmtTime,
  groupAlbums,
  isPlayable,
  isVideo,
  lyricAt,
  parseM3u,
  resamplePeaks,
  rng,
  sortTracks,
  toM3u,
  trackFrom,
  type Album,
  type Playlist,
  type Repeat,
  type SortBy,
  type Track,
} from "./lib";
import { applyTags, coverUrl, loadTagStore, onTags, registerFile, rekeyTags, setFrameSource, tagsPending, wantTags } from "./tagstore";
import { findLyrics, type Found } from "./lyrics";
import { eqWired, setEq, tapSound, wakeEq, wireEq, type EqSettings } from "./sound";
import { crossedCut, cutsOf, decline, declined, endWithCuts, fmtCut, hashPrefix, nextCutStart, normCuts, rekeyCuts, setCuts, silentEdges, skipTarget, sponsorCuts, sponsorUrl, startAfterCuts, youtubeIdOfPath, type Cut } from "./trim";
import { openTrim, trimEditing, type TrimHost } from "./trimedit";
import { Q, downloadedIds, enqueue, ensureYtdlp, getTools, hitSpec, onJobEnd, onJobFile, onJobs, writeArchive, type YtChoice } from "../grab/jobs";
import { SEARCH_MAX, embedOf, entryIdOf, fmtBytes, fmtDur, isUrl, orderByEntries, parseYtJson, streamUrlOf, ytInfoArgs, ytSearchTarget, ytStreamArgs, ytPageArgs, ytThumb, type AudioFormat, type Hit, type YtSite } from "../grab/parse";
import { closeWidget, openWidget, pushWidget, widgetOpen, type WidgetCmd } from "./widget";
import { fmtAgo, fmtCount, jsApiUrl, parseYtDetails, splitText, ytDetailArgs, YtLink, type YtDetails, type YtInfo } from "./ytweb";
import { jobShare } from "../grab/queue";
import { addToProject, placeOnTimeline } from "../grab/toproject";
import { buildMixes, dayOf, historyFrom, notePlay, type History, type Mix, type MixKind } from "./mixes";
import { inDir, moveMap, movedTo, pathKey, remapHistory, remapKeys, remapSaved } from "./relocate";
import { RECS_ALL, findQuery, isJunk, isMix, joinRecs, librarySongs, mixArgs, mixEntries, ownId, pickSeeds, rankRecs, recStoreFrom, recsLeave, recsStale, type Rec, type RecStore } from "./recs";
// the Anime look: its display face (Latin and Cyrillic only), and Reimu Hakurei from Danbooru (placeholders, credited
// in the README; to be replaced before the app is sold)
import "@fontsource/dela-gothic-one/latin-400.css";
import "@fontsource/dela-gothic-one/cyrillic-400.css";
import heroArt1 from "./art/reimu-6714582.webp";
import heroArt2 from "./art/reimu-2625660.webp";
import heroArt3 from "./art/reimu-6857799.webp";
import heroArt4 from "./art/reimu-9386452.webp";
import mascotArt from "./art/reimu-3873050.webp";

const tt = (k: string, p?: Record<string, string | number>) => t(k as I18nKey, p);

// ------------------------------------------------------------ saved state

type Look = "yt" | "compact" | "anime" | "manga";
type Accent = "red" | "blue" | "violet" | "green" | "pink" | "amber";

/** the Player's colours: [main, light] */
const ACCENTS: Record<Accent, [string, string]> = {
  red: ["#f0353d", "#ff6369"],
  blue: ["#2d8ceb", "#4ea0f0"],
  violet: ["#8b6cf6", "#a68dff"],
  green: ["#22b46a", "#47d18a"],
  pink: ["#e8478f", "#f774ad"],
  amber: ["#e89a17", "#f6b445"],
};

interface Saved {
  folders: string[];
  playlists: Playlist[];
  volume: number;
  muted: boolean;
  shuffle: boolean;
  repeat: Repeat;
  sort: SortBy;
  /** where YouTube tracks go ("" = Music\NekoVideo) */
  dlDir: string;
  /** what a download goes into besides the library: a playlist's id ("" = the library alone); the last one picked */
  dlTo: string;
  /** an audio format, or "mp4" for the video */
  format: AudioFormat | "mp4";
  /** the centre shows the playing video or cover instead of the list */
  stage: boolean;
  /** open that view by itself when a video starts */
  videoAuto: boolean;
  /** that view fills the whole Player (no side panel): the "full player" */
  full: boolean;
  /** the list of what plays beside that view */
  stageList: boolean;
  /** what "From the web" searches */
  ytSite: YtSite;
  /** seconds two tracks overlap (0 = no crossfade) */
  xfade: number;
  eq: EqSettings;
  /** music to the microphone: the microphone picked (an endpoint id) and the music's loudness there (1 = as played) */
  micId: string;
  micGain: number;
  /** the lyrics column is shown */
  lyricsOn: boolean;
  /** lyrics may be looked up on lrclib.net */
  lyricsOnline: boolean;
  /** cuts are looked for and offered by themselves when a track starts */
  autoCut: boolean;
  /** SponsorBlock is asked for files named with a YouTube id */
  sponsor: boolean;
  /** playback speed (1 = as recorded) */
  rate: number;
  /** a faster or slower track keeps its pitch (off: higher and faster, or lower and slower, like a record) */
  keepPitch: boolean;
  /** a downloaded video's picture: its greatest height (0 = the best there is); up to 1080 it comes as H.264 */
  vq: number;
  /** "yt": rows with pictures under a large header; "anime" (BetterTube): the same, drawn brighter and moving;
   *  "manga" (Anime): ink and violet on paper, with a home page of mixes; "compact": the dense list */
  look: Look;
  /** the Player's colour */
  accent: Accent;
  /** tracks and web results as cards with pictures instead of rows */
  grid: boolean;
  /** a card plays its video, muted, while the pointer is over it */
  hoverPlay: boolean;
  /** the small player is on (it floats over every tab) */
  mini: boolean;
  /** it comes by itself when another tab is opened while a track plays */
  miniAuto: boolean;
  /** it shows the picture (the video, or the cover) */
  miniVideo: boolean;
  /** its place: px from the window's right and bottom edges */
  miniPos: { r: number; b: number };
  /** the desktop widget shows the video */
  widgetVideo: boolean;
  last?: { path: string; time: number };
}

const KEY = "nv.music";
const DUR_KEY = "nv.music.dur";

function load(): Saved {
  const d: Saved = {
    folders: [],
    playlists: [],
    volume: 0.8,
    muted: false,
    shuffle: false,
    repeat: "off",
    sort: "title",
    dlDir: "",
    dlTo: "",
    format: "mp3",
    stage: false,
    videoAuto: true,
    full: false,
    stageList: true,
    ytSite: "youtube",
    xfade: 0,
    eq: { on: false, gains: EQ_PRESETS.flat.slice(), preamp: 0 },
    micId: "",
    micGain: 0.7,
    lyricsOn: false,
    lyricsOnline: false,
    autoCut: true,
    sponsor: true,
    rate: 1,
    keepPitch: true,
    vq: 1080,
    look: "yt",
    accent: "red",
    grid: false,
    hoverPlay: true,
    mini: false,
    miniAuto: true,
    miniVideo: true,
    miniPos: { r: 18, b: 100 },
    widgetVideo: true,
  };
  try {
    const s = { ...d, ...JSON.parse(localStorage.getItem(KEY) ?? "{}") } as Saved;
    if (!Array.isArray(s.eq?.gains) || s.eq.gains.length !== EQ_BANDS.length) s.eq = d.eq;
    if (!(s.accent in ACCENTS)) s.accent = d.accent;
    if (s.look !== "yt" && s.look !== "compact" && s.look !== "anime" && s.look !== "manga") s.look = d.look;
    if (typeof s.miniPos?.r !== "number" || typeof s.miniPos?.b !== "number") s.miniPos = d.miniPos;
    return s;
  } catch {
    return d;
  }
}

let S = load();
let saveTimer = 0;
function save() {
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* not kept */
    }
  }, 300);
}

/** Track lengths learnt from playing them (the library knows only file names). */
const durations: Record<string, number> = (() => {
  try {
    return JSON.parse(localStorage.getItem(DUR_KEY) ?? "{}");
  } catch {
    return {};
  }
})();
function keepDuration(path: string, d: number) {
  if (!Number.isFinite(d) || d <= 0 || durations[path] === d) return;
  durations[path] = d;
  const t = tracks.get(path);
  if (t) t.duration = d;
  try {
    localStorage.setItem(DUR_KEY, JSON.stringify(durations));
  } catch {
    /* not kept */
  }
}

/** What was played, how often and when: the home page's "recently played" and its mixes. */
const HIST_KEY = "nv.music.hist";
const hist: History = (() => {
  try {
    return historyFrom(JSON.parse(localStorage.getItem(HIST_KEY) ?? "null"));
  } catch {
    return historyFrom(null);
  }
})();
function keepPlay(path: string) {
  notePlay(hist, path, Date.now());
  try {
    localStorage.setItem(HIST_KEY, JSON.stringify(hist));
  } catch {
    /* not kept */
  }
}

// ------------------------------------------------------------ state

const tracks = new Map<string, Track>();
/** files picked in a browser (no paths there): their object URLs */
const blobUrls = new Map<string, string>();
/** two elements, so one track can fade out while the next fades in; video elements, which play sound files just the
 *  same, so a music video can be watched */
const els = [document.createElement("video"), document.createElement("video")];
for (const el of els) {
  el.preload = "metadata";
  el.playsInline = true;
  el.disableRemotePlayback = true;
  // the equalizer (Web Audio) hears only files sent with CORS; the app's asset protocol and blob: URLs allow it
  el.crossOrigin = "anonymous";
}
/** the element of the current track */
let audio = els[0];
/** files play without CORS here (so without the equalizer); the track that tried */
let corsOff = false;
let corsTry = "";
const queue = new PlayQueue();
queue.shuffle = S.shuffle;
queue.repeat = S.repeat;

/** "all", "albums", "album:<key>", "queue", "dir:<folder>", "pl:<id>", "web"; the Anime look: "home", "recent", "mix:<id>" */
let view = "all";
let query = "";
let rows: Track[] = [];
let selected = -1;
let scanning = false;
let errorsInRow = 0;
let albumCache: Album[] | null = null;
const albums = () => (albumCache ??= groupAlbums([...tracks.values()]));
let mixCache: Mix[] | null = null;
let mixDay = 0;
/** the home page's mixes: made again on a new day, when the library changes, or when the home page is opened */
function mixes(): Mix[] {
  const now = Date.now();
  if (!mixCache || mixDay !== dayOf(now)) {
    mixCache = buildMixes([...tracks.values()], hist, now);
    mixDay = dayOf(now);
  }
  return mixCache;
}

let root: HTMLElement | null = null;
let shown = false;
let sideEl: HTMLElement;
let listEl: HTMLElement;
let listInner: HTMLElement;
let colsEl: HTMLElement;
let albumsEl: HTMLElement;
let headTitle: HTMLElement;
let headCount: HTMLElement;
let barEl: HTMLElement;
let artEl: HTMLElement;
let nowTitle: HTMLElement;
let nowArtist: HTMLElement;
let playBtn: HTMLButtonElement;
let shufBtn: HTMLButtonElement;
let repBtn: HTMLButtonElement;
let seek: HTMLInputElement;
let seekBox: HTMLElement;
let waveCv: HTMLCanvasElement;
let curTime: HTMLElement;
let durTime: HTMLElement;
let volIn: HTMLInputElement;
let muteBtn: HTMLButtonElement;
let lyrBtn: HTMLButtonElement;
let soundBtn: HTMLButtonElement;
let soundPop: HTMLElement | null = null;
let lyrEl: HTMLElement;
let artPic: HTMLElement;
let stageBtn: HTMLButtonElement;
let trimBtn: HTMLButtonElement;
let rateBtn: HTMLButtonElement;
let hintEl: HTMLElement;
/** the "now playing" view: the video, or the cover large */
let stageEl: HTMLElement;
let stageBody: HTMLElement;
let stageArt: HTMLElement;
let stageTitle: HTMLElement;
let stageSub: HTMLElement;
let fullBtn: HTMLButtonElement;
let sqBtn: HTMLButtonElement;
/** the list beside the stage: what plays, from where */
let sqPanel: HTMLElement;
let sqHead: HTMLElement;
let sqList: HTMLElement;
let sqKey = "";
let sqNow = -1;
/** what the queue was made from (the view's name when a list started) */
let queueSrc = "";
/** holds both media elements; moved between the bar's picture and the stage (a move in one go keeps it playing) */
let vidBox: HTMLElement;
let ytBox: HTMLElement;
let ytJobs: HTMLElement;
/** the tracks as cards (the grid view), and the web results with their player */
let cardsEl: HTMLElement;
let webEl: HTMLElement;
/** the large header's picture and its blurred copy behind it */
let heroArt: HTMLElement;
let heroBg: HTMLElement;
let playAllBtn: HTMLButtonElement;
let shufAllBtn: HTMLButtonElement;
let dlAllBtn: HTMLButtonElement;
let syncBtn: HTMLButtonElement;
let likeBtn: HTMLButtonElement;
let viewBtn: HTMLButtonElement;
let searchEl: HTMLInputElement;
let sortEl: HTMLElement;
let miniBtn: HTMLButtonElement;
let widgetBtn: HTMLButtonElement;
/** the small player over every tab */
let miniEl: HTMLElement | null = null;
let miniPic: HTMLElement;
let miniArt: HTMLElement;
let miniTitle: HTMLElement;
let miniSub: HTMLElement;
let miniPlay: HTMLButtonElement;
let miniVidBtn: HTMLButtonElement;
let miniFill: HTMLElement;
/** shown by itself: another tab was opened while a track played */
let miniAway = false;

/** a row's height: with a picture (the YouTube look) or dense */
const rowH = () => (S.look === "compact" ? 30 : 72);

export function musicActive() {
  return shown;
}

const baseName = (p: string) => p.replace(/[\\/]+$/, "").replace(/^.*[\\/]/, "") || p;
const srcOf = (path: string) => blobUrls.get(path) ?? fileUrl(path);
setFrameSource(srcOf);
function trackOf(path: string): Track {
  const known = tracks.get(path);
  if (known) return known;
  const tr = { ...trackFrom(path), duration: durations[path] };
  applyTags(tr);
  return tr;
}

// ------------------------------------------------------------ library

async function rescan() {
  if (!isTauri() || scanning) return;
  scanning = true;
  renderHead();
  try {
    const [files] = await Promise.all([S.folders.length ? api.grabScan(S.folders, PLAY_EXT) : Promise.resolve([]), loadTagStore()]);
    const keepBlobs = [...tracks.values()].filter((t) => blobUrls.has(t.path));
    tracks.clear();
    for (const t of keepBlobs) tracks.set(t.path, t);
    for (const f of files) {
      const t = trackFrom(f.path, f.size, f.modified);
      t.duration = durations[f.path];
      applyTags(t);
      tracks.set(f.path, t);
    }
    wantTags(tracks.values());
  } catch (err) {
    toast(`${tt("mp.scanFailed")}: ${String(err)}`, "error");
  } finally {
    scanning = false;
    albumCache = null;
    mixCache = null;
    renderSide();
    renderList();
  }
}

/** Tags arrived: onto the tracks, then the lists again (where they were scrolled). */
onTags(() => {
  for (const t of tracks.values()) applyTags(t);
  albumCache = null;
  mixCache = null;
  sqKey = "";
  if (!shown) return;
  renderSide();
  renderList();
  renderBar();
  const cur = queue.current();
  if (cur) mediaMeta(cur);
});

async function addFolder() {
  if (!isTauri()) return pickBrowserFolder();
  const p = await open({ directory: true, multiple: true });
  const list = (Array.isArray(p) ? p : p ? [p] : []) as string[];
  const fresh = list.filter((d) => !S.folders.some((f) => f.toLowerCase() === d.toLowerCase()));
  if (!fresh.length) return;
  S.folders.push(...fresh);
  save();
  await rescan();
  toast(tt("mp.added", { n: [...tracks.values()].filter((t) => fresh.some((d) => t.path.toLowerCase().startsWith(d.toLowerCase()))).length }));
}

/** In a browser: a folder's files through a file input (they last until the page reloads). */
function pickBrowserFolder() {
  const inp = h("input", { type: "file", multiple: true, webkitdirectory: true }) as HTMLInputElement;
  inp.onchange = async () => {
    await loadTagStore();
    let n = 0;
    for (const f of inp.files ?? []) {
      const path = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
      if (!isPlayable(path)) continue;
      blobUrls.set(path, URL.createObjectURL(f));
      registerFile(path, f);
      const tr = trackFrom(path, f.size, f.lastModified);
      applyTags(tr);
      tracks.set(path, tr);
      n++;
    }
    albumCache = null;
    mixCache = null;
    wantTags(tracks.values());
    toast(tt("mp.added", { n }));
    renderSide();
    renderList();
  };
  inp.click();
}

function removeFolder(dir: string) {
  S.folders = S.folders.filter((f) => f !== dir);
  save();
  if (view === `dir:${dir}`) view = "all";
  void rescan();
}

// ------------------------------------------------------------ playlists

const playlist = (id: string) => S.playlists.find((p) => p.id === id);

function newPlaylist(name: string, paths: string[] = []): Playlist {
  const p: Playlist = { id: `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, name, paths };
  S.playlists.push(p);
  save();
  return p;
}

async function askNewPlaylist(paths: string[] = []) {
  const name = await askName(tt("mp.newPlaylist"), tt("mp.playlistN", { n: S.playlists.length + 1 }), tt("dlg.ok"), tt("dlg.cancel"));
  if (!name) return;
  const p = newPlaylist(name, paths);
  view = `pl:${p.id}`;
  renderSide();
  renderList();
}

function addToPlaylist(p: Playlist, paths: string[]) {
  for (const x of paths) if (!p.paths.includes(x)) p.paths.push(x);
  save();
  toast(tt("mp.addedTo", { name: p.name }));
  renderSide();
  if (view === `pl:${p.id}`) renderList();
}

async function importM3u() {
  if (!isTauri()) return;
  const f = await open({ multiple: false, filters: [{ name: "M3U", extensions: ["m3u", "m3u8"] }] });
  if (typeof f !== "string") return;
  try {
    const text = await api.readText(f);
    const dir = f.replace(/[\\/][^\\/]*$/, "");
    const paths = parseM3u(text, dir).filter(isPlayable);
    const p = newPlaylist(baseName(f).replace(/\.m3u8?$/i, ""), paths);
    view = `pl:${p.id}`;
    renderSide();
    renderList();
  } catch (err) {
    toast(String(err), "error");
  }
}

async function exportM3u(p: Playlist) {
  if (!isTauri()) return;
  const { save: saveDlg } = await import("@tauri-apps/plugin-dialog");
  const f = await saveDlg({ defaultPath: `${p.name}.m3u8`, filters: [{ name: "M3U8", extensions: ["m3u8"] }] });
  if (!f) return;
  await api.writeText(f, toM3u(p.paths.map(trackOf)));
  toast(tt("mp.exported"));
}

/** Tracks into the video project (or onto its timeline at the playhead). */
async function toProject(paths: string[], timeline: boolean) {
  const real = paths.filter((p) => !blobUrls.has(p));
  if (!isTauri() || !real.length) return toast(tt("gb.appOnly"), "error");
  try {
    const n = timeline ? await placeOnTimeline(real) : await addToProject(real);
    toast(n ? tt(timeline ? "gb.onTimeline" : "gb.inProject", { n }) : tt("gb.notMedia"));
  } catch (err) {
    toast(`${tt("gb.failed")}: ${String(err)}`, "error");
  }
}

// ------------------------------------------------------------ playback

function rowsOfView(): Track[] {
  if (view === "web" || view === "home") return [];
  if (view === "recent") return filterTracks(recentPaths().map(trackOf), query);
  if (view.startsWith("mix:")) return filterTracks((mixes().find((m) => m.id === view.slice(4))?.paths ?? []).map(trackOf), query);
  if (view === "queue") {
    const cur = queue.current();
    return [...(cur ? [cur] : []), ...queue.upcoming(500)].map(trackOf);
  }
  if (view === "albums") return [];
  if (view.startsWith("album:")) return filterTracks(albums().find((a) => a.key === view.slice(6))?.tracks ?? [], query);
  if (view.startsWith("pl:")) return filterTracks((playlist(view.slice(3))?.paths ?? []).map(trackOf), query);
  let list = [...tracks.values()];
  if (view.startsWith("dir:")) {
    const d = view.slice(4).toLowerCase();
    list = list.filter((t) => t.path.toLowerCase().startsWith(d));
  }
  return sortTracks(filterTracks(list, query), S.sort);
}

/** Plays `list` from `index` (the queue becomes that list; `src` names it, else the view's title does). */
function playList(list: Track[], index: number, src?: string) {
  if (!list.length) return;
  queueSrc = src ?? headTitle?.textContent ?? "";
  queue.set(
    list.map((t) => t.path),
    index,
  );
  void playPath(queue.current());
}

// crossfade: the track before fades out on the other element while this one fades in
let fade: { from: HTMLMediaElement; timer: number } | null = null;

function endFade() {
  if (!fade) return;
  clearInterval(fade.timer);
  fade.from.pause();
  fade.from.removeAttribute("src");
  fade.from.load();
  fade = null;
  audio.volume = S.volume;
}

function startFade(from: HTMLMediaElement, secs: number) {
  const t0 = performance.now();
  audio.volume = 0;
  const step = () => {
    const k = Math.min(1, (performance.now() - t0) / (secs * 1000));
    // equal power: the sum sounds as loud all through
    audio.volume = S.volume * Math.sin((k * Math.PI) / 2);
    from.volume = S.volume * Math.cos((k * Math.PI) / 2);
    if (k >= 1) endFade();
  };
  // a timer, not animation frames: those stop while the window is hidden
  fade = { from, timer: window.setInterval(step, 40) };
}

/** Plays a track from `at` (past the cuts at its start, unless `raw`: the trim editor plays exactly there). */
async function playPath(path: string | null, at = 0, crossfade = false, raw = false) {
  const wasPlaying = !audio.paused;
  endFade();
  clearTimeout(cutTimer);
  if (!path) {
    audio.pause();
    renderBar();
    return;
  }
  if ((S.eq.on || micOnIds.length) && !eqWired() && !corsOff && wireEq(els)) setEq(S.eq);
  wakeEq();
  if (crossfade && wasPlaying && S.xfade > 0) {
    const from = audio;
    audio = from === els[0] ? els[1] : els[0];
    audio.muted = from.muted;
    audio.src = srcOf(path);
    startFade(from, S.xfade);
  } else {
    audio.src = srcOf(path);
    audio.volume = S.volume;
  }
  for (const el of els) el.classList.toggle("on", el === audio);
  // a play from (near) its start counts; carrying on where the app was closed does not
  if (!raw && at < 5) keepPlay(path);
  if (!raw) at = startAfterCuts(cutsFor(path), at);
  audio.currentTime = at;
  lastT = -1;
  S.last = { path, time: at };
  save();
  try {
    await audio.play();
    errorsInRow = 0;
  } catch (err) {
    if ((err as DOMException)?.name !== "AbortError") onPlayError(path);
  }
  renderBar();
  renderList();
  mediaMeta(path);
  void loadWave(path);
  void loadLyrics(path);
  void offerCuts(path);
}

function onPlayError(path: string) {
  errorsInRow++;
  toast(tt("mp.cantPlay", { name: baseName(path) }), "error");
  // skip a file that cannot be played, but do not spin through a whole list of them
  if (errorsInRow < Math.min(5, queue.items.length)) void playPath(queue.next(true));
}

function togglePlay() {
  // a web video on screen: the bar works its player
  if (webPlaying()) return webToggle();
  if (!audio.src) {
    const list = rows.length ? rows : rowsOfView();
    if (S.last && list.some((t) => t.path === S.last!.path)) {
      queueSrc = headTitle?.textContent ?? "";
      queue.set(
        list.map((t) => t.path),
        list.findIndex((t) => t.path === S.last!.path),
      );
      return void playPath(S.last.path, S.last.time);
    }
    return playList(list, Math.max(0, selected));
  }
  if (audio.paused) {
    wakeEq();
    void audio.play().catch(() => {});
  } else {
    endFade();
    audio.pause();
  }
}

function next() {
  if (webPlaying()) return stepWatch(1);
  void playPath(queue.next(false));
}

function prev() {
  if (webPlaying()) return stepWatch(-1);
  // like every player: back to the start first, the track before only near its start
  if (audio.currentTime > 3) {
    audio.currentTime = startAfterCuts(cutsFor(queue.current() ?? ""), 0);
    return;
  }
  void playPath(queue.prev());
}

function setShuffle(on: boolean) {
  S.shuffle = on;
  queue.setShuffle(on);
  save();
  renderBar();
  if (view === "queue") renderList();
}

function cycleRepeat() {
  S.repeat = S.repeat === "off" ? "all" : S.repeat === "all" ? "one" : "off";
  queue.repeat = S.repeat;
  save();
  renderBar();
}

function setVolume(v: number) {
  S.volume = Math.max(0, Math.min(1, v));
  S.muted = false;
  if (!fade) audio.volume = S.volume;
  for (const el of els) el.muted = false;
  webVolume();
  save();
  renderBar();
}

function setMuted(m: boolean) {
  S.muted = m;
  for (const el of els) el.muted = m;
  webVolume();
  save();
  renderBar();
}

// ------------------------------------------------------------ speed

const RATES = [0.5, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 2];
const MIN_RATE = 0.25;
const MAX_RATE = 3;
/** "1×", "0.75×", "1.25×" */
const rateText = (r: number) => `${Number(r.toFixed(2))}×`;

/** Both elements play at the saved speed; a new file keeps it too (loading a file resets the speed to the default one). */
function applyRate() {
  if (!Number.isFinite(S.rate) || S.rate < MIN_RATE || S.rate > MAX_RATE) S.rate = 1;
  for (const el of els) {
    el.defaultPlaybackRate = S.rate;
    el.playbackRate = S.rate;
    el.preservesPitch = S.keepPitch;
  }
}

function setRate(r: number) {
  S.rate = Math.round(Math.max(MIN_RATE, Math.min(MAX_RATE, r)) * 100) / 100;
  applyRate();
  save();
  renderBar();
  // a cut ahead is waited for in real time, which the new speed changes
  clearTimeout(cutTimer);
  skipCuts();
}

function setKeepPitch(on: boolean) {
  S.keepPitch = on;
  applyRate();
  save();
}

/** The speed menu, opened above its button in the bar. */
function rateMenu() {
  const r = rateBtn.getBoundingClientRect();
  showMenu(r.left, 0, [
    ...RATES.map((x) => ({ label: x === 1 ? `${rateText(x)} — ${tt("mp.rateNormal")}` : rateText(x), checked: Math.abs(S.rate - x) < 0.001, run: () => setRate(x) })),
    { sep: true },
    { label: tt("mp.rateSlower"), shortcut: "Shift+,", disabled: S.rate <= MIN_RATE, run: () => setRate(S.rate - 0.05) },
    { label: tt("mp.rateFaster"), shortcut: "Shift+.", disabled: S.rate >= MAX_RATE, run: () => setRate(S.rate + 0.05) },
    { sep: true },
    { label: tt("mp.keepPitch"), checked: S.keepPitch, run: () => setKeepPitch(!S.keepPitch) },
  ]);
  // the bar is at the bottom of the window: the menu goes above the button
  const menus = document.querySelectorAll<HTMLElement>("body > .menu");
  const m = menus[menus.length - 1];
  if (m) m.style.top = `${Math.max(4, r.top - m.offsetHeight - 6)}px`;
}

applyRate();

audio.volume = S.volume;
for (const el of els) {
  el.muted = S.muted;
  // only the current track's element speaks for the player; the one fading out is let be
  el.addEventListener("ended", () => el === audio && void playPath(queue.next(true)));
  el.addEventListener("play", () => el === audio && renderBar());
  el.addEventListener("pause", () => el === audio && renderBar());
  el.addEventListener("loadedmetadata", () => {
    if (el !== audio) return;
    const p = queue.current();
    if (p) keepDuration(p, el.duration);
    // a track with a picture: the stage opens by itself (once per track: closing it keeps it closed);
    // not while the small player is up, which then shows the video
    if (el.videoWidth > 0 && S.videoAuto && !S.stage && !miniShown()) setStage(true);
    renderBar();
  });
  el.addEventListener("error", () => {
    if (el !== audio || !el.getAttribute("src")) return;
    const p = queue.current();
    if (!p) return;
    // a file server that does not allow CORS: once more without it (the equalizer cannot hear such files)
    if (corsTry !== p && !corsOff && !eqWired() && el.crossOrigin) {
      corsTry = p;
      for (const x of els) x.removeAttribute("crossorigin");
      void playPath(p, 0);
      return;
    }
    if (corsTry === p && !corsOff) {
      // it was the file, not CORS
      corsTry = "";
      for (const x of els) x.crossOrigin = "anonymous";
    }
    onPlayError(p);
  });
  el.addEventListener("playing", () => {
    if (el === audio && corsTry && corsTry === queue.current()) corsOff = true;
  });
  el.addEventListener("timeupdate", () => el === audio && onTime());
  // a seek is not playback running into a cut
  el.addEventListener("seeking", () => el === audio && (lastT = -1));
  el.addEventListener("resize", () => el === audio && (renderStage(), renderMini()));
  // one sound at a time: a track that starts closes the web player
  el.addEventListener("play", () => el === audio && webWatch && closeWatch());
}

let lastSave = 0;
/** the time at the last check (-1 after a seek) */
let lastT = -1;
let cutTimer = 0;

/** The cuts of a track: the trim editor's while it is open for it, else the saved ones. */
let editCuts: { path: string; cuts: Cut[] } | null = null;
const cutsFor = (path: string): Cut[] => (editCuts?.path === path ? editCuts.cuts : path ? cutsOf(path) : []);

/** Playback ran into a cut: over it, or on to the next track when it runs to the end. Returns whether it was. */
function skipCuts(): boolean {
  const p = queue.current();
  const cs = p ? cutsFor(p) : [];
  const t = audio.currentTime;
  const from = lastT;
  lastT = t;
  clearTimeout(cutTimer);
  if (!cs.length || !audio.duration || audio.paused) return false;
  const c = crossedCut(cs, from, t);
  if (c) {
    if (c[1] >= audio.duration - 0.25) void playPath(queue.next(true));
    else audio.currentTime = c[1];
    return true;
  }
  // timeupdate comes four times a second: a timer for the cut just ahead
  const wait = (nextCutStart(cs, t) - t) / (audio.playbackRate || 1);
  if (wait < 0.4) cutTimer = window.setTimeout(() => skipCuts(), Math.max(0, wait * 1000) + 5);
  return false;
}

function onTime() {
  if (skipCuts()) return;
  if (!seekDrag && curTime) {
    curTime.textContent = fmtTime(audio.currentTime);
    seek.value = String(audio.duration ? (audio.currentTime / audio.duration) * 1000 : 0);
    drawWave();
  }
  if (miniEl && !miniEl.hidden) miniFill.style.width = `${audio.duration ? (audio.currentTime / audio.duration) * 100 : 0}%`;
  syncLyrics();
  // the next track starts fading in this many seconds before the end (the start of a cut that ends it)
  const end = endWithCuts(cutsFor(queue.current() ?? ""), audio.duration);
  if (S.xfade > 0 && !fade && !audio.paused && S.repeat !== "one" && end > S.xfade * 3 && end - audio.currentTime <= S.xfade) {
    const nx = queue.next(true);
    if (nx) void playPath(nx, 0, true);
  }
  // where it was, so the next start can go on from there
  if (S.last && performance.now() - lastSave > 5000) {
    lastSave = performance.now();
    S.last.time = audio.currentTime;
    save();
  }
}

/** Media keys and the system's media overlay. */
function mediaMeta(path: string) {
  const ms = navigator.mediaSession;
  if (!ms) return;
  const tr = trackOf(path);
  const art = coverUrl(tr.art);
  try {
    ms.metadata = new MediaMetadata({ title: tr.title, artist: tr.artist, album: tr.album || baseName(tr.folder), artwork: art ? [{ src: art, type: "image/jpeg" }] : [] });
  } catch {
    /* no metadata support */
  }
}
(() => {
  const ms = navigator.mediaSession;
  if (!ms) return;
  const set = (a: MediaSessionAction, f: MediaSessionActionHandler) => {
    try {
      ms.setActionHandler(a, f);
    } catch {
      /* not supported */
    }
  };
  set("play", () => void audio.play().catch(() => {}));
  set("pause", () => audio.pause());
  set("previoustrack", prev);
  set("nexttrack", next);
  set("seekto", (d) => {
    if (d.seekTime !== undefined) audio.currentTime = d.seekTime;
  });
})();

// ------------------------------------------------------------ the waveform under the seek bar

let wave: { path: string; peaks: Uint8Array | null; bars: Float32Array | null; n: number } = { path: "", peaks: null, bars: null, n: 0 };

let waveJob: Promise<void> = Promise.resolve();

function loadWave(path: string): Promise<void> {
  if (wave.path === path) return waveJob;
  wave = { path, peaks: null, bars: null, n: 0 };
  drawWave();
  if (!isTauri() || blobUrls.has(path)) return (waveJob = Promise.resolve());
  waveJob = (async () => {
    try {
      const peaks = new Uint8Array(await api.waveform(path));
      if (wave.path !== path || !peaks.length) return;
      wave.peaks = peaks;
      wave.bars = null;
      drawWave();
    } catch {
      /* the plain bar stays */
    }
  })();
  return waveJob;
}

const BAR = 3;
/** the height of every bar while the waveform is not known */
const FLAT = 0.22;
function drawWave() {
  if (!seekBox) return;
  // the same bars before the waveform is known (or where there is none: ffmpeg missing, a browser): even ones
  const web = webPlaying();
  seekBox.classList.toggle("flat", web || !wave.peaks);
  const w = waveCv.clientWidth;
  const hh = waveCv.clientHeight;
  if (!w || !hh) return;
  const dpr = window.devicePixelRatio || 1;
  if (waveCv.width !== Math.round(w * dpr) || waveCv.height !== Math.round(hh * dpr)) {
    waveCv.width = Math.round(w * dpr);
    waveCv.height = Math.round(hh * dpr);
  }
  const n = Math.max(1, Math.floor(w / BAR));
  if (wave.n !== n || !wave.bars) {
    wave.bars = wave.peaks ? resamplePeaks(wave.peaks, n) : new Float32Array(n).fill(FLAT);
    wave.n = n;
  }
  const g = waveCv.getContext("2d")!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, hh);
  const wd = web ? webDur() : 0;
  const frac = seekDrag ? Number(seek.value) / 1000 : web ? (wd ? webT() / wd : 0) : audio.duration ? audio.currentTime / audio.duration : 0;
  const played = frac * n;
  // a web video has no waveform here: even bars
  const bars = web ? new Float32Array(n).fill(FLAT) : wave.bars;
  const css = getComputedStyle(waveCv);
  const on = css.getPropertyValue("--wave-on").trim() || "#2d8ceb";
  const off = css.getPropertyValue("--wave-off").trim() || "#4a4a4a";
  // what is cut shows faint
  const cs = web ? [] : cutsFor(wave.path);
  const dur = audio.duration || 0;
  for (let i = 0; i < n; i++) {
    const v = Math.max(0.06, bars[i]);
    const bh = Math.max(2, v * hh);
    const tm = ((i + 0.5) / n) * dur;
    g.globalAlpha = dur && cs.some(([a, b]) => tm >= a && tm < b) ? 0.25 : 1;
    g.fillStyle = i < played ? on : off;
    g.fillRect(i * BAR, (hh - bh) / 2, BAR - 1, bh);
  }
  g.globalAlpha = 1;
}

// ------------------------------------------------------------ cuts: the editor, and cuts offered by themselves

async function getText(url: string): Promise<string> {
  if (isTauri()) return api.grabGet(url);
  const r = await fetch(url);
  if (!r.ok) throw new Error(String(r.status));
  return r.text();
}

/** A track's length without playing it. */
function probeDuration(path: string): Promise<number> {
  return new Promise((res) => {
    const a = new Audio();
    let done = false;
    const fin = (d: number) => {
      if (done) return;
      done = true;
      a.removeAttribute("src");
      a.load();
      if (d > 0 && Number.isFinite(d)) keepDuration(path, d);
      res(d > 0 && Number.isFinite(d) ? d : 0);
    };
    a.preload = "metadata";
    a.onloadedmetadata = () => fin(a.duration);
    a.onerror = () => fin(0);
    window.setTimeout(() => fin(0), 8000);
    a.src = srcOf(path);
  });
}

const trimHost: TrimHost = {
  duration: async (p) => (queue.current() === p && audio.duration > 0 ? audio.duration : durations[p] || (await probeDuration(p))),
  peaks: async (p) => {
    if (wave.path === p) {
      await waveJob;
      if (wave.path === p) return wave.peaks;
    }
    if (!isTauri() || blobUrls.has(p)) return null;
    try {
      return new Uint8Array(await api.waveform(p));
    } catch {
      return null;
    }
  },
  playhead: (p) => (queue.current() === p && audio.getAttribute("src") ? audio.currentTime : null),
  play: (p, at) => {
    if (queue.current() !== p) {
      const list = rows.some((r) => r.path === p) ? rows.map((r) => r.path) : [p];
      queue.set(list, list.indexOf(p));
    }
    void playPath(p, at, false, true);
  },
  preview: (p, cs) => {
    editCuts = cs ? { path: p, cuts: cs } : null;
    drawWave();
  },
  find: (p, dur) => findCuts(p, dur),
  save: (p, cs, dur) => {
    setCuts(p, cs, dur);
    if (hint?.path === p) {
      hint = null;
      renderHint();
    }
    renderBar();
  },
  getOpt: (k) => (k === "auto" ? S.autoCut : S.sponsor),
  setOpt: (k, v) => {
    if (k === "auto") S.autoCut = v;
    else S.sponsor = v;
    save();
  },
};

function trimTrack(path: string | null, add: Cut[] = [], why: string[] = []) {
  if (!path) return;
  void openTrim(path, trackOf(path).title, cutsOf(path), trimHost, add, why);
}

/** Cuts worth offering: SponsorBlock's skips for a file named with a YouTube id, and silence at either end. */
async function findCuts(path: string, dur: number): Promise<{ cuts: Cut[]; why: string[] }> {
  const cuts: Cut[] = [];
  const why: string[] = [];
  const id = youtubeIdOfPath(path);
  if (id && S.sponsor && globalThis.crypto?.subtle) {
    try {
      const r = sponsorCuts(JSON.parse(await getText(sponsorUrl(await hashPrefix(id)))), id);
      // its times are the video's: they fit a file only as long as the video
      if (r.cuts.length && (!r.dur || !dur || Math.abs(r.dur - dur) < 3)) {
        cuts.push(...r.cuts);
        why.push(`SponsorBlock: ${r.cats.map((c) => tt(`mp.sb.${c}`)).join(", ")}`);
      }
    } catch {
      /* nothing known for it (404), or offline */
    }
  }
  const peaks = await trimHost.peaks(path);
  const quiet = peaks ? silentEdges(peaks) : [];
  if (quiet.length) {
    cuts.push(...quiet);
    why.push(tt("mp.cutSilence"));
  }
  return { cuts: normCuts(cuts, dur), why };
}

/** cuts found for the playing track, offered over the list */
let hint: { path: string; cuts: Cut[]; why: string[]; dur: number } | null = null;

async function offerCuts(path: string) {
  if (hint && hint.path !== path) {
    hint = null;
    renderHint();
  }
  if (!S.autoCut || cutsOf(path).length || declined(path) || hint?.path === path) return;
  const dur = await trimHost.duration(path);
  const f = await findCuts(path, dur);
  if (queue.current() !== path || !f.cuts.length || cutsOf(path).length || trimEditing() === path) return;
  hint = { path, cuts: f.cuts, why: f.why, dur };
  renderHint();
}

function renderHint() {
  if (!hintEl) return;
  hintEl.hidden = !hint;
  if (!hint) return hintEl.replaceChildren();
  const x = hint;
  const close = () => {
    hint = null;
    renderHint();
  };
  hintEl.replaceChildren(
    icon("razor", 15),
    h("div", { class: "mp-hint-t" }, h("b", {}, tt("mp.cutOffer", { list: x.cuts.map(([a, b]) => `${fmtCut(a)}–${fmtCut(b)}`).join(", ") })), h("small", {}, x.why.join(" · "))),
    h(
      "button",
      {
        class: "btn btn-sm primary",
        onclick: () => {
          setCuts(x.path, x.cuts, x.dur);
          close();
          // already inside one of them: out of it now
          if (queue.current() === x.path) {
            const to = skipTarget(cutsOf(x.path), audio.currentTime);
            if (to !== null) {
              if (to >= audio.duration - 0.25) void playPath(queue.next(true));
              else audio.currentTime = to;
            }
          }
          renderBar();
          toast(tt("mp.cutDone"));
        },
      },
      tt("mp.cutYes"),
    ),
    h("button", { class: "btn btn-sm", onclick: () => (close(), trimTrack(x.path, x.cuts, x.why)) }, tt("mp.cutEdit")),
    h("button", { class: "btn btn-sm", title: tt("mp.cutNoTip"), onclick: () => (decline(x.path), close()) }, tt("mp.cutNo")),
  );
}

// ------------------------------------------------------------ lyrics

let lyr: { path: string; found: Found | null; busy: boolean; cur: number } = { path: "", found: null, busy: false, cur: -1 };

async function loadLyrics(path: string, force = false) {
  if (!S.lyricsOn || (!force && lyr.path === path)) return;
  lyr = { path, found: null, busy: true, cur: -1 };
  renderLyrics();
  const found = await findLyrics(trackOf(path), S.lyricsOnline).catch(() => null);
  if (lyr.path !== path) return;
  lyr = { path, found, busy: false, cur: -1 };
  renderLyrics();
  syncLyrics();
}

function renderLyrics() {
  if (!lyrEl) return;
  root?.classList.toggle("lyr", S.lyricsOn);
  lyrBtn?.classList.toggle("on", S.lyricsOn);
  if (!S.lyricsOn) return lyrEl.replaceChildren();
  const online = h(
    "label",
    { class: "cap-chk", title: tt("mp.lyrOnlineTip") },
    h("input", {
      type: "checkbox",
      class: "chk",
      checked: S.lyricsOnline,
      onchange: (e: Event) => {
        S.lyricsOnline = (e.target as HTMLInputElement).checked;
        save();
        if (S.lyricsOnline && lyr.path && !lyr.found) void loadLyrics(lyr.path, true);
      },
    }),
    tt("mp.lyrOnline"),
  );
  const from = lyr.found ? tt(`mp.lyrFrom.${lyr.found.from}`) : "";
  const head = h("div", { class: "mp-lyr-head" }, h("h3", {}, tt("mp.lyrics")), h("small", {}, from), h("span", { class: "grow" }), iconButton("x", tt("gb.close"), () => toggleLyrics(false), "ibtn-sm"));
  let body: HTMLElement;
  if (!lyr.path) body = h("p", { class: "mp-lyr-note" }, tt("mp.lyrNothing"));
  else if (lyr.busy) body = h("p", { class: "mp-lyr-note busy" }, tt("mp.lyrLooking"));
  else if (!lyr.found) body = h("p", { class: "mp-lyr-note" }, S.lyricsOnline ? tt("mp.lyrNone") : tt("mp.lyrNoneLocal"));
  else {
    const synced = lyr.found.lyrics.synced;
    body = h(
      "div",
      { class: `mp-lyr-lines${synced ? " synced" : ""}` },
      ...lyr.found.lyrics.lines.map((l, i) =>
        h(
          "p",
          {
            "data-i": i,
            onclick: synced
              ? () => {
                  audio.currentTime = l.t;
                  syncLyrics();
                }
              : undefined,
          },
          l.text || "♪",
        ),
      ),
    );
  }
  lyrEl.replaceChildren(head, body, h("div", { class: "mp-lyr-foot" }, online));
}

function syncLyrics() {
  if (!S.lyricsOn || !lyr.found?.lyrics.synced || lyr.path !== queue.current()) return;
  const i = lyricAt(lyr.found.lyrics.lines, audio.currentTime + 0.15);
  if (i === lyr.cur) return;
  lyr.cur = i;
  const box = lyrEl.querySelector(".mp-lyr-lines");
  if (!box) return;
  box.querySelector("p.on")?.classList.remove("on");
  const p = box.querySelector<HTMLElement>(`p[data-i="${i}"]`);
  if (!p) return;
  p.classList.add("on");
  // the line sung keeps to the middle
  box.scrollTo({ top: p.offsetTop - box.clientHeight / 2 + p.offsetHeight / 2, behavior: "smooth" });
}

function toggleLyrics(on = !S.lyricsOn) {
  S.lyricsOn = on;
  save();
  renderLyrics();
  const cur = queue.current();
  if (on && cur) void loadLyrics(cur, lyr.path !== cur);
}

// ------------------------------------------------------------ equalizer and crossfade

function eqChanged() {
  if (S.eq.on && !eqWired()) {
    if (corsOff || !wireEq(els)) {
      S.eq.on = false;
      toast(tt("mp.eqUnavailable"), "error");
    }
  }
  setEq(S.eq);
  save();
  soundBtn?.classList.toggle("on", S.eq.on || S.xfade > 0);
}

function closeSound() {
  soundPop?.remove();
  soundPop = null;
  document.removeEventListener("pointerdown", outside, true);
}
function outside(e: PointerEvent) {
  if (soundPop && !soundPop.contains(e.target as Node) && !soundBtn.contains(e.target as Node)) closeSound();
}

function openSound() {
  if (soundPop) return closeSound();
  const presetSel = select([["", tt("mp.eq.custom")], ...Object.keys(EQ_PRESETS).map((k): [string, string] => [k, tt(`mp.eq.${k}`)])], eqPresetOf(S.eq.gains), (v) => {
    if (!v) return;
    S.eq.gains = EQ_PRESETS[v].slice();
    if (!S.eq.on) S.eq.on = true;
    eqChanged();
    fill();
  });
  presetSel.classList.add("sel-sm");
  const onBox = h("input", { type: "checkbox", class: "chk" }) as HTMLInputElement;
  onBox.onchange = () => {
    S.eq.on = onBox.checked;
    eqChanged();
    fill();
  };
  const sliders = EQ_BANDS.map((f, i) => {
    const val = h("small", {});
    const r = h("input", { type: "range", class: "mp-eq-band", min: -12, max: 12, step: 0.5, "aria-label": `${f} Hz` }) as HTMLInputElement;
    r.addEventListener("input", () => {
      S.eq.gains[i] = Number(r.value);
      if (!S.eq.on) S.eq.on = true;
      eqChanged();
      fill();
    });
    r.addEventListener("dblclick", () => {
      S.eq.gains[i] = 0;
      eqChanged();
      fill();
    });
    return { r, val, el: h("div", { class: "mp-eq-col" }, val, r, h("span", {}, f >= 1000 ? `${f / 1000}k` : String(f))) };
  });
  const pre = h("input", { type: "range", class: "mp-eq-pre", min: -12, max: 6, step: 0.5, "aria-label": tt("mp.eq.preamp") }) as HTMLInputElement;
  const preVal = h("small", {});
  pre.addEventListener("input", () => {
    S.eq.preamp = Number(pre.value);
    eqChanged();
    fill();
  });
  const xf = h("input", { type: "range", class: "mp-xf", min: 0, max: 12, step: 1, "aria-label": tt("mp.crossfade") }) as HTMLInputElement;
  const xfVal = h("small", {});
  xf.addEventListener("input", () => {
    S.xfade = Number(xf.value);
    eqChanged();
    fill();
  });
  const db = (v: number) => `${v > 0 ? "+" : ""}${v} dB`;
  function fill() {
    onBox.checked = S.eq.on;
    presetSel.value = eqPresetOf(S.eq.gains);
    sliders.forEach((s, i) => {
      s.r.value = String(S.eq.gains[i]);
      s.val.textContent = S.eq.gains[i] ? String(S.eq.gains[i] > 0 ? `+${S.eq.gains[i]}` : S.eq.gains[i]) : "0";
    });
    pre.value = String(S.eq.preamp);
    preVal.textContent = db(S.eq.preamp);
    xf.value = String(S.xfade);
    xfVal.textContent = S.xfade ? tt("mp.seconds", { n: S.xfade }) : tt("mp.off");
    soundPop?.classList.toggle("off", !S.eq.on);
  }
  soundPop = h(
    "div",
    { class: "mp-pop", role: "dialog", "aria-label": tt("mp.sound") },
    h("div", { class: "mp-pop-row" }, h("label", { class: "cap-chk" }, onBox, h("b", {}, tt("mp.eq"))), h("span", { class: "grow" }), presetSel, h("button", { class: "btn btn-sm", onclick: () => ((S.eq.gains = EQ_PRESETS.flat.slice()), (S.eq.preamp = 0), eqChanged(), fill()) }, tt("mp.eq.reset"))),
    h("div", { class: "mp-eq" }, ...sliders.map((s) => s.el)),
    h("div", { class: "mp-pop-row" }, h("span", { class: "flabel" }, tt("mp.eq.preamp")), pre, preVal),
    h("div", { class: "mp-pop-row sep" }, h("span", { class: "flabel" }, tt("mp.crossfade")), xf, xfVal),
    h("p", { class: "gb-note" }, tt("mp.eqNote")),
    micSection(),
  );
  soundPop.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") closeSound();
  });
  root!.append(soundPop);
  fill();
  document.addEventListener("pointerdown", outside, true);
}

// ------------------------------------------------------------ music to the microphone

// The Player's sound (after the equalizer) goes into a microphone through an effect Windows runs on it (src-tauri
// src/micfx.rs). Turning it on or off asks for the administrator's yes and restarts Windows' sound for a moment.
// Only what the Player itself plays is heard: the YouTube web player is a page of its own.
/** the microphones the effect is on (from Windows' settings) */
let micOnIds: string[] = [];
let micLive = false;
let micBusy = false;
let micTapping = false;

function micPush(frames: Float32Array, rate: number) {
  // silence is not sent: the effect lets the microphone through as it is when nothing comes
  let any = false;
  for (let i = 0; i < frames.length; i += 7) if (frames[i] !== 0) { any = true; break; }
  if (any) void api.micfxPush(frames, rate).catch(() => {});
}

/** starts or stops the tap to match the effect being on */
async function micApply() {
  const want = micOnIds.length > 0;
  if (want === micTapping) return;
  if (!want) {
    micTapping = false;
    await tapSound(null);
    return;
  }
  if (!eqWired()) {
    if (corsOff || !wireEq(els)) {
      toast(tt("mp.mic.noTap"), "error");
      return;
    }
    setEq(S.eq);
  }
  wakeEq();
  micTapping = await tapSound(micPush);
  if (!micTapping) toast(tt("mp.mic.noTap"), "error");
}

async function micRefresh() {
  if (!isTauri()) return;
  try {
    const st = await api.micfxStatus();
    if (!st.supported) return;
    micOnIds = st.on;
    micLive = st.live;
    void api.micfxGain(S.micGain);
    await micApply();
  } catch {
    /* left as it was */
  }
}

/** puts the effect on the microphone `id` (and off the others), or off every one; each change asks for the administrator */
async function micSet(id: string | null) {
  if (micBusy) return;
  micBusy = true;
  try {
    if (id && !micOnIds.includes(id)) await api.micfxSet(id, true);
    for (const o of micOnIds) if (o !== id) await api.micfxSet(o, false);
  } catch (e) {
    const msg = String(e);
    toast(msg === "cancelled" ? tt("mp.mic.cancelled") : tt("mp.mic.failed", { e: msg }), "error");
  } finally {
    micBusy = false;
    await micRefresh();
  }
}

function micSection(): HTMLElement | null {
  if (!isTauri() || !/windows/i.test(navigator.userAgent)) return null;
  const box = h("input", { type: "checkbox", class: "chk" }) as HTMLInputElement;
  const pick = h("select", { class: "sel sel-sm" }) as HTMLSelectElement;
  const gain = h("input", { type: "range", min: 0, max: 150, step: 5, "aria-label": tt("mp.mic.volume") }) as HTMLInputElement;
  const gainVal = h("small", {});
  const note = h("p", { class: "gb-note" });
  let mics: { id: string; name: string }[] = [];
  const chosen = () => (mics.some((m) => m.id === S.micId) ? S.micId : (mics[0]?.id ?? ""));
  function fill() {
    const on = micOnIds.length > 0;
    box.checked = on;
    box.disabled = pick.disabled = micBusy || !mics.length;
    pick.replaceChildren(...mics.map((m) => h("option", { value: m.id }, m.name)));
    pick.value = on ? micOnIds[0] : chosen();
    gain.value = String(Math.round(S.micGain * 100));
    gainVal.textContent = `${Math.round(S.micGain * 100)}%`;
    const name = mics.find((m) => m.id === micOnIds[0])?.name ?? "";
    note.textContent = micBusy
      ? tt("mp.mic.busy")
      : !mics.length
        ? tt("mp.mic.none")
        : on
          ? `${tt(micLive ? "mp.mic.live" : "mp.mic.idle", { name })} ${tt("mp.mic.webNote")}`
          : tt("mp.mic.note");
  }
  box.onchange = () => {
    const id = box.checked ? chosen() : null;
    if (id) S.micId = id;
    save();
    const run = micSet(id);
    fill();
    void run.then(fill);
  };
  pick.onchange = () => {
    S.micId = pick.value;
    save();
    if (micOnIds.length) {
      const run = micSet(pick.value);
      fill();
      void run.then(fill);
    }
  };
  gain.addEventListener("input", () => {
    S.micGain = Number(gain.value) / 100;
    void api.micfxGain(S.micGain).catch(() => {});
    save();
    fill();
  });
  const sec = h(
    "div",
    { class: "mp-mic" },
    h("div", { class: "mp-pop-row sep" }, h("label", { class: "cap-chk" }, box, h("b", {}, tt("mp.mic"))), h("span", { class: "grow" }), pick),
    h("div", { class: "mp-pop-row" }, h("span", { class: "flabel" }, tt("mp.mic.volume")), gain, gainVal),
    note,
  );
  fill();
  void Promise.all([api.micfxMics().catch(() => []), micRefresh()]).then(([list]) => {
    mics = list;
    fill();
  });
  // the "listening now" line follows while the window is open
  const timer = window.setInterval(() => {
    if (!sec.isConnected) return clearInterval(timer);
    if (!micBusy) void micRefresh().then(fill);
  }, 2000);
  return sec;
}

// ------------------------------------------------------------ YouTube and SoundCloud into the library

let ytHits: Hit[] = [];
let ytTitle = "";
let ytBusy = false;
/** what was looked for, and a note on the result ("nothing found", an error) */
let ytQuery = "";
let ytMsg = "";
/** the web result being watched (its site's player), and its plain address once yt-dlp found one */
let webWatch: Hit | null = null;
let webStream = "";
let watchEl: HTMLElement | null = null;
/** the web player at work: YouTube's (worked through its messages) or a plain file from yt-dlp */
let webYt: YtLink | null = null;
let webVid: HTMLVideoElement | null = null;
/** the result whose end already moved on to the next */
let webEnded: Hit | null = null;

/** "MP4 4K", "MP3": what a download makes */
const vqName = (q: number) => (q === 0 ? tt("mp.vqBest") : q === 2160 ? "4K" : `${q}p`);
const fmtLabel = () => (S.format === "mp4" ? `MP4 ${vqName(S.vq)}` : S.format.toUpperCase());

async function musicDir(): Promise<string> {
  if (S.dlDir) return S.dlDir;
  const tl = await getTools();
  const base = tl?.musicDir || tl?.downloadsDir || "";
  return base ? `${base}\\NekoVideo` : "";
}

async function ytFind(text: string) {
  const q = text.trim();
  if (!q || ytBusy) return;
  if (!(await ensureYtdlp())) return;
  ytBusy = true;
  webRecs = false;
  recSrc = null;
  ytHits = [];
  ytQuery = q;
  ytTitle = "";
  webWatch = null;
  webStream = "";
  ytPage = null;
  go("web");
  renderYt("");
  try {
    const json = JSON.parse(await api.grabYtdlpJson(ytInfoArgs(isUrl(q) ? q : ytSearchTarget(q, PAGE, S.ytSite))));
    const r = parseYtJson(json);
    // a search goes on past its first page as the list is scrolled down
    if (!isUrl(q)) {
      const got = Array.isArray(json?.entries) ? json.entries.length : r.hits.length;
      ytPage = { q, site: S.ytSite, next: got + 1, end: got < PAGE, busy: false };
    }
    // an address of a playlist: one row for the whole list, then its tracks
    if (isUrl(q) && r.playlist) ytHits = [{ id: "yt:list", source: S.ytSite, title: r.title || q, url: q, kind: "audio", viaYtdlp: true, entries: r.hits.length }, ...r.hits];
    else ytHits = r.hits;
    ytTitle = r.playlist ? r.title : "";
    renderYt(ytHits.length ? "" : tt("gb.nothing"));
  } catch (err) {
    renderYt(`${tt("gb.failed")}: ${String(err)}`);
  } finally {
    ytBusy = false;
    renderYt(ytMsg);
  }
}

/** results a page brings */
const PAGE = 15;
/** a search's next page: from which result, whether there is none, whether it is coming */
let ytPage: { q: string; site: YtSite; next: number; end: boolean; busy: boolean; err?: string } | null = null;

/** The search's next page, added at the end of the results (what is there already left out: YouTube's order moves
 *  a little between pages). */
async function ytMore() {
  const pg = ytPage;
  if (!pg || pg.busy || pg.end || ytBusy || webRecs || view !== "web") return;
  pg.busy = true;
  pg.err = "";
  showMore();
  const to = Math.min(SEARCH_MAX, pg.next + PAGE - 1);
  try {
    const json = JSON.parse(await api.grabYtdlpJson(ytPageArgs(pg.q, pg.next, to, pg.site)));
    if (ytPage !== pg) return;
    const got = Array.isArray(json?.entries) ? json.entries.length : 0;
    const have = new Set(ytHits.map((x) => x.url));
    const fresh = parseYtJson(json).hits.filter((x) => !have.has(x.url));
    pg.end = got < to - pg.next + 1 || to >= SEARCH_MAX;
    pg.next = to + 1;
    if (fresh.length) ytHits = [...ytHits, ...fresh];
  } catch (err) {
    if (ytPage === pg) pg.err = String(err);
  } finally {
    pg.busy = false;
    if (ytPage === pg) redrawKeep();
  }
}

/** The results drawn again with a page added, where they were scrolled (the list beside a video too). */
function redrawKeep() {
  const top = webEl.scrollTop;
  const side = webSide?.list.scrollTop ?? 0;
  renderHead();
  renderWeb();
  webEl.scrollTop = top;
  if (webSide) webSide.list.scrollTop = side;
}

/** a list's paging: a page coming, none left, the last one failed */
interface Paging {
  busy: boolean;
  end: boolean;
  err?: string;
}

/** the paging of the shown results: the search's, or the suggestions' (none while the whole list is being made) */
const pageNow = (): Paging | null => (webRecs ? (shownBusy() ? null : recPage()) : ytPage);
/** the next page of whichever results show */
const loadMore = () => void (webRecs ? recsMore() : ytMore());

/** The row under the results: the next page coming, an error with a retry, or the end. */
function moreRow(): HTMLElement | null {
  const pg = pageNow();
  if (!pg) return null;
  if (pg.busy) return h("div", { class: "mp-web-more busy", role: "status" }, tt(webRecs ? "rc.moreBusy" : "mp.moreBusy"));
  if (pg.err) return h("div", { class: "mp-web-more", title: pg.err }, h("span", { class: "grow" }, tt("mp.moreFailed")), h("button", { class: "btn btn-sm", onclick: loadMore }, icon("refresh", 13), tt("mp.moreAgain")));
  if (pg.end) return h("div", { class: "mp-web-more end" }, tt("mp.moreEnd"));
  return h("div", { class: "mp-web-more" }, h("button", { class: "btn btn-sm", onclick: loadMore }, tt("mp.more2")));
}

/** That row drawn again (where it is: under the results, or under the list beside a playing video). */
function showMore() {
  for (const old of webEl.querySelectorAll(".mp-web-more")) {
    const row = moreRow();
    if (row) old.replaceWith(row);
  }
}

/** Near the end of the results (or of the list beside a video): the next page. */
function nearEnd(el: HTMLElement) {
  if (el.scrollTop + el.clientHeight > el.scrollHeight - 700) loadMore();
}

// ------------------------------------------------------------ "For you": YouTube's Mixes of what is played (recs.ts)

const RECS_KEY = "nv.recs";
/** the videos turned down ("not interested") */
const RECS_NO_KEY = "nv.recs.no";
/** the video found once for a track with no id of its own (path -> id, "" for none found) */
const RECS_IDS_KEY = "nv.recs.ids";
const readJson = <T,>(k: string, fb: T): T => {
  try {
    return (JSON.parse(localStorage.getItem(k) ?? "null") as T) ?? fb;
  } catch {
    return fb;
  }
};
let recStore: RecStore | null = recStoreFrom(readJson<unknown>(RECS_KEY, null));
let recBusy = false;
let recErr = "";
/** the web results are the "For you" list (not a search) */
let webRecs = false;

/** Where the suggestions in the web view come from: the daily "For you" (null), or tracks asked about (one track, a
 *  playlist, an album, a folder: "like this"). */
interface RecSrc {
  one: boolean;
  paths: string[];
  name: string;
}
let recSrc: RecSrc | null = null;
/** the list made for `recSrc` (not kept: made again when asked) */
let srcStore: RecStore | null = null;
let srcBusy = false;
/** the newest request for `recSrc` (an older one coming back late is dropped) */
let srcTok = 0;

const shownStore = () => (recSrc ? srcStore : recStore);
const shownBusy = () => (recSrc ? srcBusy : recBusy);
const recHits = () => shownStore()?.recs.map((r) => r.hit) ?? [];
const recOf = (hit: Hit) => shownStore()?.recs.find((r) => r.hit.id === hit.id);
const recTitle = () => (recSrc ? tt("rc.like", { name: recSrc.name }) : tt("rc.title"));
/** a new draw for "pick again" */
const newSalt = () => (Date.now() & 0xffffff) | 1;
const seenOf = (st: RecStore | null) => st?.recs.map((r) => entryIdOf(r.hit)).filter(Boolean) ?? [];

/** The video a seed is: its own id, or one found once by a search for "artist - title" (kept). */
async function seedId(t: Track): Promise<string> {
  const own = ownId(t.path);
  if (own) return own;
  const known = readJson<Record<string, string>>(RECS_IDS_KEY, {});
  if (t.path in known) return known[t.path];
  let id = "";
  try {
    const hit = parseYtJson(JSON.parse(await api.grabYtdlpJson(ytInfoArgs(ytSearchTarget(findQuery(t), 1))))).hits[0];
    if (hit && !isJunk(hit)) id = entryIdOf(hit);
  } catch {
    return ""; // not kept: tried again next time
  }
  known[t.path] = id;
  try {
    localStorage.setItem(RECS_IDS_KEY, JSON.stringify(known));
  } catch {
    /* not kept */
  }
  return id;
}

/** A seed's name for the "like…" line. */
const seedLabel = (t: Track) => [t.artist, t.title].filter(Boolean).join(" — ") || baseName(t.path);

/** Suggestions from seeds (YouTube videos): each one's Mix read (`n` of it), pooled and ranked. What is in the library,
 *  what was turned down and the seeds themselves are left out; what was `seen` comes after the rest. null: no Mix came. */
async function mixRecs(seeds: { id: string; label: string }[], o: { n?: number; salt?: number; seen?: string[]; perArtist?: number; skip?: Rec[] } = {}): Promise<RecStore | null> {
  const all = [...tracks.values()];
  const now = Date.now();
  const mixesGot = await Promise.all(
    seeds.map(async ({ id, label }) => {
      if (!id) return null;
      try {
        // YouTube now and then answers with the video alone; asked again, it gives the Mix
        let json = JSON.parse(await api.grabYtdlpJson(mixArgs(id, o.n)));
        if (!isMix(json)) json = JSON.parse(await api.grabYtdlpJson(mixArgs(id, o.n)));
        return isMix(json) ? { seed: label, entries: mixEntries(json) } : null;
      } catch (err) {
        recErr = String(err);
        return null;
      }
    }),
  );
  const got = mixesGot.filter((m): m is NonNullable<typeof m> => !!m);
  if (!got.length) return null;
  const leave = {
    ids: new Set<string>([...readJson<string[]>(RECS_NO_KEY, []), ...seeds.map((x) => x.id).filter(Boolean)]),
    songs: librarySongs(all),
    seen: new Set(o.seen ?? []),
  };
  for (const t of all) {
    const id = ownId(t.path);
    if (id) leave.ids.add(id);
  }
  // a next page: none of what the list has already
  if (o.skip) {
    const sk = recsLeave(o.skip);
    for (const id of sk.ids) leave.ids.add(id);
    for (const k of sk.songs) leave.songs.add(k);
  }
  return { day: dayOf(now), at: now, seeds: got.map((m) => m.seed), recs: rankRecs(got, leave, now, undefined, o.perArtist, o.salt) };
}

/** Library tracks as seeds: the videos they are. */
const trackSeeds = async (ts: Track[]) => {
  const ids = await Promise.all(ts.map(seedId));
  return ts.map((t, i) => ({ id: ids[i], label: seedLabel(t) }));
};

/** The "For you" list made anew: the seeds' Mixes pooled and ranked (what the last list had comes after the rest).
 *  `again` (the "pick again" button): another draw of the seeds. Quiet unless `loud` (a click). */
async function refreshRecs(loud = false, again = false) {
  if (recBusy || !isTauri()) return;
  const all = [...tracks.values()];
  if (!all.length) return;
  if (!(await getTools().catch(() => null))?.ytdlp) return;
  recBusy = true;
  recErr = "";
  showRecs();
  try {
    const salt = again ? newSalt() : 0;
    const got = await mixRecs(await trackSeeds(pickSeeds(all, hist, Date.now(), 5, salt)), { salt, seen: seenOf(recStore) });
    if (!got) {
      if (loud) toast(tt("rc.failed", { err: recErr || tt("rc.empty") }), "error");
      return;
    }
    recStore = got;
    recErr = "";
    try {
      localStorage.setItem(RECS_KEY, JSON.stringify(recStore));
    } catch {
      /* not kept */
    }
  } finally {
    recBusy = false;
    showRecs();
  }
}

/** Suggestions like these tracks (one track, a playlist, an album, a folder) in the web results view. */
async function openLike(src: RecSrc) {
  if (!src.paths.length || !(await ensureYtdlp())) return;
  webRecs = true;
  recSrc = src;
  srcStore = null;
  webWatch = null;
  webStream = "";
  ytQuery = "";
  ytMsg = "";
  ytHits = [];
  ytTitle = recTitle();
  go("web");
  void makeLike(false);
}

/** The "like…" list made (again: another draw, and what it had comes after the rest). One track: its own Mix, longer;
 *  on "again", the Mixes of two of what it brought besides. Many: seeds among them as for "For you". */
async function makeLike(again: boolean) {
  const src = recSrc;
  if (!src) return;
  const tok = ++srcTok;
  srcBusy = true;
  recErr = "";
  showRecs();
  try {
    const salt = again ? newSalt() : 0;
    const ts = src.paths.map(trackOf);
    const seeds = await trackSeeds(src.one ? ts.slice(0, 1) : pickSeeds(ts, hist, Date.now(), 5, salt));
    if (src.one && again && srcStore?.recs.length) {
      const r = rng(salt);
      const pool = srcStore.recs.slice(0, 15);
      for (let k = 0; k < 2 && pool.length; k++) {
        const hit = pool.splice(Math.floor(r() * pool.length), 1)[0].hit;
        seeds.push({ id: entryIdOf(hit), label: hit.title });
      }
    }
    const got = await mixRecs(seeds, { n: src.one ? 50 : 30, salt, seen: again ? seenOf(srcStore) : [], perArtist: src.one ? 4 : 3 });
    if (tok !== srcTok || recSrc !== src) return;
    if (!got) {
      toast(tt("rc.failed", { err: recErr || tt("rc.empty") }), "error");
      if (!srcStore) srcStore = { day: dayOf(Date.now()), at: Date.now(), seeds: [], recs: [] };
      return;
    }
    srcStore = got;
    recErr = "";
  } finally {
    if (tok === srcTok) {
      srcBusy = false;
      showRecs();
    }
  }
}

/** each list's paging: which of its videos were seeds of a page already, which library tracks */
const recPages = new WeakMap<RecStore, Paging & { used: Set<string>; lib: Set<string>; dry: number }>();

function recPage() {
  const st = shownStore();
  if (!st?.recs.length) return null;
  let p = recPages.get(st);
  if (!p) recPages.set(st, (p = { busy: false, end: st.recs.length >= RECS_ALL, used: new Set(), lib: new Set(), dry: 0 }));
  return p;
}

/** The suggestions' next page, put after them: the Mixes of three of what the list brought (deeper), and for "For you"
 *  and a playlist's "like…" two more of its tracks not used yet (wider). Nothing the list has comes again. */
async function recsMore() {
  const st = shownStore();
  const pg = recPage();
  if (!st || !pg || pg.busy || pg.end || shownBusy() || !webRecs || view !== "web") return;
  const src = recSrc;
  pg.busy = true;
  pg.err = "";
  showMore();
  try {
    const salt = newSalt();
    const r = rng(salt);
    const seeds: { id: string; label: string }[] = [];
    const near = st.recs.filter((x) => !pg.used.has(x.hit.id)).slice(0, 24);
    for (let k = 0; k < 3 && near.length; k++) {
      const hit = near.splice(Math.floor(r() * near.length), 1)[0].hit;
      pg.used.add(hit.id);
      seeds.push({ id: entryIdOf(hit), label: hit.title });
    }
    if (!src?.one) {
      const ts = src ? src.paths.map(trackOf) : [...tracks.values()];
      const wide = pickSeeds(ts, hist, Date.now(), 8, salt)
        .filter((t) => !pg.lib.has(t.path) && !st.seeds.includes(seedLabel(t)))
        .slice(0, 2);
      for (const t of wide) pg.lib.add(t.path);
      seeds.push(...(await trackSeeds(wide)));
    }
    if (!seeds.some((x) => x.id)) {
      pg.end = true;
      return;
    }
    const per = src?.one ? 4 : 3;
    const got = await mixRecs(seeds, { n: 30, salt, perArtist: per, skip: st.recs });
    if (shownStore() !== st) return;
    if (!got) {
      pg.err = recErr || tt("rc.empty");
      return;
    }
    const add = joinRecs(st.recs, got.recs, per * 2).slice(0, RECS_ALL - st.recs.length);
    st.recs.push(...add);
    pg.dry = add.length ? 0 : pg.dry + 1;
    pg.end = st.recs.length >= RECS_ALL || pg.dry >= 3 || (!add.length && pg.used.size >= st.recs.length);
    if (st === recStore)
      try {
        localStorage.setItem(RECS_KEY, JSON.stringify(recStore));
      } catch {
        /* not kept */
      }
  } catch (err) {
    pg.err = String(err);
  } finally {
    pg.busy = false;
    if (shownStore() === st && webRecs) {
      ytHits = recHits();
      redrawKeep();
      renderSide();
    }
  }
}

/** "Pick again" for whichever list is shown. */
const recsAgain = () => (recSrc ? void makeLike(true) : void refreshRecs(true, true));

/** The "For you" list drawn again where it shows (its web view, the home page's row, the side panel's count). */
function showRecs() {
  if (webRecs) {
    // a video playing stays in the list it was started from
    if (!webWatch) ytHits = recHits();
    ytTitle = recTitle();
  }
  homeKey = "";
  renderSide();
  if (view === "web" || view === "home") renderList();
}

/** The "For you" list in the web results view (made anew when it is a day old). */
async function openRecs() {
  if (!(await ensureYtdlp())) return;
  webRecs = true;
  recSrc = null;
  srcStore = null;
  webWatch = null;
  webStream = "";
  ytQuery = "";
  ytMsg = "";
  ytHits = recHits();
  ytTitle = tt("rc.title");
  go("web");
  if (recsStale(recStore, Date.now()) || !recStore?.recs.length) void refreshRecs(true);
}

/** "Not interested": never suggested again. */
function recNo(hit: Hit) {
  const id = entryIdOf(hit);
  if (!id) return;
  const no = readJson<string[]>(RECS_NO_KEY, []).filter((x) => x !== id);
  no.unshift(id);
  try {
    localStorage.setItem(RECS_NO_KEY, JSON.stringify(no.slice(0, 1000)));
  } catch {
    /* not kept */
  }
  if (srcStore) srcStore.recs = srcStore.recs.filter((r) => r.hit.id !== hit.id);
  if (recStore) {
    recStore.recs = recStore.recs.filter((r) => r.hit.id !== hit.id);
    try {
      localStorage.setItem(RECS_KEY, JSON.stringify(recStore));
    } catch {
      /* not kept */
    }
  }
  if (webRecs) {
    if (webWatch === hit) closeWatch();
    ytHits = ytHits.filter((x) => x !== hit);
    webSide = null;
  }
  toast(tt("rc.noDone"));
  showRecs();
}

/** Over the "For you" list: what it is like, when it was made, and a button to make it anew. */
function recsLine(): HTMLElement {
  const st = shownStore();
  const busy = shownBusy();
  const seeds = st?.seeds ?? [];
  const bits = [seeds.length ? tt("rc.basedOn", { list: seeds.join(", ") }) : "", st?.at ? fmtAgo(st.at / 1000, getLang()) : ""].filter(Boolean);
  return h(
    "div",
    { class: "mp-recs-line", title: tt("rc.tip") },
    icon("sparkle", 14),
    h("span", { class: "grow" }, busy ? tt("rc.busy") : bits.join(" · ")),
    recSrc ? h("button", { class: "btn btn-sm", onclick: () => void openRecs() }, icon("sparkle", 13), tt("rc.nav")) : null,
    h("button", { class: "btn btn-sm", disabled: busy, title: tt("rc.refreshTip"), onclick: recsAgain }, icon("refresh", 13), tt("rc.refresh")),
  );
}

/** A suggestion played from the home page: the "For you" list becomes the web results, so next and previous walk it. */
function playRec(hit: Hit) {
  webRecs = true;
  recSrc = null;
  srcStore = null;
  ytHits = recHits();
  ytTitle = tt("rc.title");
  ytQuery = "";
  ytMsg = "";
  watch(hit);
}

/** The home page's "For you" row (the Anime look): panels of the suggestions, a click plays one. */
function recsSection(): HTMLElement | null {
  if (!isTauri() || (!tracks.size && !recStore?.recs.length)) return null;
  const list = recStore?.recs ?? [];
  const head = sectionHead(
    tt("rc.title"),
    list.length
      ? h(
          "span",
          { class: "mh-acts" },
          h("button", { class: "mh-more", "data-f": "recs-again", disabled: recBusy, title: tt("rc.refreshTip"), onclick: () => void refreshRecs(true, true) }, icon("refresh", 14), recBusy ? tt("rc.busy") : tt("rc.refresh")),
          h("button", { class: "mh-more", "data-f": "recs", onclick: () => void openRecs() }, tt("mh.showAll"), icon("arrowRight", 14)),
        )
      : null,
    tt("rc.tip"),
  );
  let body: HTMLElement;
  if (list.length)
    body = h(
      "div",
      { class: "mh-yt" },
      ...list.slice(0, 12).map((r) => {
        const hit = r.hit;
        const img = h("img", { src: hit.thumb ?? "", alt: "", draggable: false, loading: "lazy" }) as HTMLImageElement;
        img.onerror = () => img.remove();
        return h(
          "div",
          { class: "mh-ytc" },
          h(
            "button",
            {
              class: "mh-yt-open",
              "data-f": `y:${hit.id}`,
              title: `${hit.title}${hit.author ? ` — ${hit.author}` : ""}\n${tt("rc.basedOn", { list: r.from.join(", ") })}`,
              onclick: () => playRec(hit),
            },
            h(
              "span",
              { class: "mh-yt-pic" },
              img,
              hit.duration ? h("span", { class: "mh-yt-dur" }, fmtDur(hit.duration)) : null,
              r.by > 1 ? h("span", { class: "mh-yt-by", title: tt("rc.byN", { n: r.by }) }, `×${r.by}`) : null,
              h("span", { class: "mh-yt-go", "aria-hidden": "true" }, icon("play", 16)),
            ),
            h("b", {}, hit.title),
            h("small", {}, hit.author ?? ""),
          ),
          h(
            "span",
            { class: "mh-yt-acts" },
            iconButton("download", tt("mp.dlAs", { fmt: fmtLabel() }), (e) => void dlPick(e, (to) => void ytDownload(hit, false, undefined, to)), "ibtn-sm"),
            iconButton("eyeOff", tt("rc.no"), () => recNo(hit), "ibtn-sm"),
          ),
        );
      }),
    );
  else if (recBusy) body = h("p", { class: "mh-note" }, tt("rc.busy"));
  else
    body = h(
      "div",
      { class: "mh-yt-start" },
      h("p", { class: "mh-note" }, recStore ? tt("rc.empty") : tt("rc.startSub")),
      h("button", { class: "mh-go", "data-f": "recs-go", onclick: () => void openRecs() }, icon("sparkle", 16), recStore ? tt("rc.refresh") : tt("rc.start")),
    );
  return h("section", { class: "mh-sec mh-recs" }, head, body);
}

/** The "For you" chip's menu: open it, or make it anew. */
const recsChipMenu = (e: MouseEvent) =>
  showMenu(e.clientX, e.clientY, [
    { label: tt("rc.nav"), run: () => void openRecs() },
    { label: tt("rc.refresh"), disabled: recBusy, run: () => void openRecs().then(() => refreshRecs(true, true)) },
  ]);

/** "Like this": the menu item for tracks (one, or a list of them). */
const likeItem = (paths: string[], name: string, one: boolean): MenuItem => ({
  label: one ? tt("rc.likeTrack") : tt("rc.likeList"),
  disabled: !isTauri() || !paths.length,
  run: () => void openLike({ one, paths, name }),
});

/** What leads to a suggestion, for its tooltip. */
const recWhy = (hit: Hit) => {
  const r = webRecs ? recOf(hit) : undefined;
  return r ? `\n${tt("rc.basedOn", { list: r.from.join(", ") })}` : "";
};

/** What a download came to: in the queue, already on disk (so not downloaded again), or nothing. */
type DlResult = "queued" | "have" | "none";

/** How the Player downloads: up to 1080p H.264 (every player and the editor read it); higher, or the best,
 *  VP9/AV1 as YouTube has it; or the sound alone. */
const dlChoice = (): YtChoice =>
  S.format === "mp4" ? { mode: "video", height: S.vq, audioFormat: "mp3", compat: S.vq > 0 && S.vq <= 1080 } : { mode: "audio", height: 0, audioFormat: S.format };

/** The Player's download folder, kept among the library's folders ("" when there is none). */
async function libDir(): Promise<string> {
  const dir = await musicDir();
  if (!dir) {
    toast(tt("mp.noDir"), "error");
    return "";
  }
  if (!S.folders.some((f) => f.toLowerCase() === dir.toLowerCase())) {
    S.folders.push(dir);
    save();
  }
  return dir;
}

/** A file on disk into the library (a download, or one there before the library was scanned). */
function haveTrack(path: string) {
  if (tracks.has(path)) return;
  const tr = trackFrom(path, 0, Date.now());
  tracks.set(path, tr);
  albumCache = null;
  mixCache = null;
  wantTags([tr]);
}

/** A video or a playlist into the library. A video already downloaded (by its id in the file names, whichever
 *  playlist brought it) is not downloaded again. `pre`: the folder and what it holds, when the caller has them. */
async function ytDownload(hit: Hit, quiet = false, pre?: { dir: string; have: Map<string, string> }, to?: string): Promise<DlResult> {
  if (!(await ensureYtdlp())) return "none";
  const dir = pre?.dir ?? (await libDir());
  if (!dir) return "none";
  const have = pre?.have ?? (await downloadedIds(dir));
  if (hit.entries) return syncList(hit.url, hit.title || ytTitle, undefined, dir, have, quiet);
  const pl = dlTarget(to);
  const id = entryIdOf(hit);
  const there = id ? have.get(id) : undefined;
  if (there) {
    haveTrack(there);
    // here already: it still goes into the playlist picked
    if (pl && !pl.paths.includes(there)) {
      pl.paths.push(there);
      save();
      renderSide();
    }
    if (!quiet) toast(pl ? tt("mp.addedTo", { name: pl.name }) : tt("mp.dlHave"));
    if (shown) renderList();
    return "have";
  }
  const j = enqueue(hitSpec(hit, dir, dlChoice(), { group: "music", ...(pl ? { playlist: pl.name } : {}) }));
  if (j && pl) dlInto.set(j.id, pl.id);
  if (j && !quiet) toast(tt("mp.dlQueuedTo", { n: 1, where: whereShort(pl) }));
  renderSide();
  return j ? "queued" : "none";
}

/** Single downloads going into a playlist too: the job's id -> the playlist's id (the name in the job is the fallback). */
const dlInto = new Map<string, string>();
/** The playlist a download goes into (none: the library alone); `to` as picked, else the last one picked. */
const dlTarget = (to: string = S.dlTo): Playlist | undefined => (to ? playlist(to) : undefined);
const whereShort = (pl?: Playlist) => (pl ? `«${pl.name}»` : tt("mp.library"));

/** Where to download, picked from a menu at the button (the library, a playlist, a new one); the pick is kept. */
async function dlPick(e: MouseEvent, run: (to: string) => void) {
  e.stopPropagation();
  const r = (e.currentTarget as HTMLElement | null)?.getBoundingClientRect();
  const dir = await musicDir().catch(() => "");
  showMenu(r ? r.left : e.clientX, r ? r.bottom + 4 : e.clientY, [...(dir ? [{ label: tt("mp.dlWhere", { dir }), disabled: true }, { sep: true }] : []), ...dlMenuItems(run)]);
}

function dlMenuItems(run: (to: string) => void): MenuItem[] {
  const pick = (to: string) => {
    S.dlTo = to;
    save();
    run(to);
  };
  const cur = dlTarget()?.id ?? "";
  return [
    { label: tt("mp.dlToLib"), checked: cur === "", run: () => pick("") },
    ...(S.playlists.length ? [{ sep: true }] : []),
    ...S.playlists.map((p) => ({ label: tt("mp.dlToPl", { name: p.name }), hint: String(p.paths.length), checked: cur === p.id, run: () => pick(p.id) })),
    { sep: true },
    {
      label: tt("mp.dlToNew"),
      run: async () => {
        const name = await askName(tt("mp.newPlaylist"), tt("mp.playlistN", { n: S.playlists.length + 1 }), tt("dlg.ok"), tt("dlg.cancel"));
        if (!name) return;
        const p = newPlaylist(name);
        renderSide();
        pick(p.id);
      },
    },
  ];
}

/** Playlist downloads under way: the Player playlist and the site's order of its videos, for when they end. */
const syncJobs = new Map<string, { pl: string; ids: string[] }>();

/** A YouTube or SoundCloud playlist into a Player playlist. What is already on disk goes in at once and is not
 *  downloaded again; yt-dlp fetches the rest in one run (it skips the others by the archive), and at the end the
 *  playlist is put in the site's order. Run again ("Update"), it brings only what was added there since; what was
 *  taken off the site stays here. */
async function syncList(url: string, title: string, pl: Playlist | undefined, dir: string, have: Map<string, string>, quiet: boolean): Promise<DlResult> {
  // the list's videos: the ones just found when it is that list, else asked of the site again
  let entries = !pl && ytHits[0]?.id === "yt:list" && ytHits[0].url === url ? ytHits.slice(1) : null;
  if (!entries) {
    try {
      const r = parseYtJson(JSON.parse(await api.grabYtdlpJson(ytInfoArgs(url))));
      entries = r.hits;
      title ||= r.title;
    } catch (err) {
      toast(`${tt("gb.failed")}: ${String(err)}`, "error");
      return "none";
    }
  }
  const ids = entries.map(entryIdOf).filter(Boolean);
  const p = pl ?? S.playlists.find((x) => x.src === url) ?? S.playlists.find((x) => x.name === title) ?? newPlaylist(title || tt("mp.playlistN", { n: S.playlists.length + 1 }));
  p.src = url;
  for (const id of ids) {
    const path = have.get(id);
    if (!path) continue;
    haveTrack(path);
    if (!p.paths.includes(path)) p.paths.push(path);
  }
  p.paths = orderByEntries(p.paths, ids);
  const missing = ids.filter((id) => !have.has(id)).length;
  save();
  renderSide();
  if (view === `pl:${p.id}`) renderList();
  if (!missing) {
    if (!quiet) toast(tt("mp.plUpToDate", { n: ids.length }));
    return "have";
  }
  const archive = await writeArchive(dir, have.keys());
  const list: Hit = { id: "yt:list", source: /soundcloud\.com/i.test(url) ? "soundcloud" : "youtube", title: p.name, url, kind: "audio", viaYtdlp: true, entries: ids.length };
  // its own address in the queue each time, so a playlist downloaded before can be brought up to date
  const j = enqueue(hitSpec(list, dir, { ...dlChoice(), archive }, { group: "music", playlist: p.name, url: `${url}#nv-${Date.now().toString(36)}` }));
  if (!j) return "none";
  syncJobs.set(j.id, { pl: p.id, ids });
  if (!quiet) toast(tt("mp.plSyncing", { n: missing, m: ids.length - missing }));
  renderSide();
  return "queued";
}

/** "Update": what was added to the playlist on the site since is downloaded; what is here stays. */
async function updatePlaylist(p: Playlist) {
  if (!p.src || !(await ensureYtdlp())) return;
  const dir = await libDir();
  if (!dir) return;
  toast(tt("mp.plChecking"));
  await syncList(p.src, p.name, p, dir, await downloadedIds(dir), false);
}

/** "Download all" over the web results: the whole playlist when it is one (into its own playlist), else every result
 *  (not those already here) where it is picked. */
async function downloadAllWeb(e?: MouseEvent) {
  const listHit = ytHits.find((x) => x.id === "yt:list");
  if (listHit) return void ytDownload(listHit);
  if (e) return void dlPick(e, (to) => void downloadAllTo(to));
  await downloadAllTo(S.dlTo);
}

async function downloadAllTo(to: string) {
  if (!(await ensureYtdlp())) return;
  const dir = await libDir();
  if (!dir) return;
  const pre = { dir, have: await downloadedIds(dir) };
  let n = 0;
  let had = 0;
  for (const x of ytHits) {
    const r = await ytDownload(x, true, pre, to);
    if (r === "queued") n++;
    else if (r === "have") had++;
  }
  const note = had ? tt("gb.have", { n: had }) : "";
  if (n || had) toast([n ? tt("mp.dlQueuedTo", { n, where: whereShort(dlTarget(to)) }) : "", note].filter(Boolean).join(" · "));
}

/** A playlist's download ended: its tracks in the site's order. */
onJobEnd((j) => {
  const s = syncJobs.get(j.id);
  if (!s) return;
  if (j.state === "done") syncJobs.delete(j.id);
  const p = playlist(s.pl);
  if (!p) return;
  p.paths = orderByEntries(p.paths, s.ids);
  save();
  if (shown) {
    renderSide();
    if (view === `pl:${p.id}`) renderList();
  }
});

/** A finished music download: into the library, and into its playlist when it came from one. */
onJobFile((j, path) => {
  if (j.group !== "music" || !isPlayable(path)) return;
  const tr = trackFrom(path, 0, Date.now());
  tracks.set(path, tr);
  albumCache = null;
  mixCache = null;
  wantTags([tr]);
  if (j.playlist) {
    const sync = syncJobs.get(j.id);
    const into = dlInto.get(j.id);
    const p = (sync && playlist(sync.pl)) || (into && playlist(into)) || S.playlists.find((x) => x.name === j.playlist) || newPlaylist(j.playlist);
    if (!p.paths.includes(path)) p.paths.push(path);
    save();
  }
  if (shown) {
    renderSide();
    renderList();
  }
});

onJobs(() => {
  if (shown && ytJobs) renderYtJobs();
});

// ------------------------------------------------------------ rendering

function chip(label: string, count: number | string, on: boolean, ic: Parameters<typeof icon>[0], onclick: () => void, oncontext?: (e: MouseEvent) => void, tip?: string, pic?: string): HTMLElement {
  return h(
    "button",
    {
      class: `mp-nav${on ? " on" : ""}`,
      title: tip,
      onclick,
      oncontextmenu: oncontext
        ? (e: MouseEvent) => {
            e.preventDefault();
            oncontext(e);
          }
        : undefined,
    },
    icon(ic, 14),
    // the custom looks show a playlist's first picture (the compact one keeps the icon)
    pic !== undefined ? h("span", { class: "mp-nav-pic" }, pic ? h("img", { src: pic, alt: "", draggable: false, loading: "lazy" }) : icon(ic, 16)) : null,
    h("span", { class: "mp-nav-l" }, label),
    h("span", { class: "mp-nav-n" }, String(count)),
  );
}

function go(v: string) {
  if (S.stage) setStage(false);
  if (v === "home") {
    mixCache = null;
    homeEnter = true;
    query = "";
    if (searchEl) searchEl.value = "";
  }
  view = v;
  selected = -1;
  listEl.scrollTop = 0;
  albumsEl.scrollTop = 0;
  renderSide();
  renderList();
}

/** A playlist's picture in the sidebar: the first of its tracks that has one. */
function plPic(paths: string[]): string {
  for (const pth of paths.slice(0, 30)) {
    const tr = tracks.get(pth);
    const src = tr ? picOf(tr).src : "";
    if (src) return src;
  }
  return "";
}

function renderSide() {
  if (!sideEl) return;
  const folders = S.folders.map((d) => {
    const n = [...tracks.values()].filter((t) => t.path.toLowerCase().startsWith(d.toLowerCase())).length;
    return chip(baseName(d), n, view === `dir:${d}`, "folder", () => go(`dir:${d}`), (e) =>
      showMenu(e.clientX, e.clientY, [
        { label: tt("mp.rescan"), run: () => void rescan() },
        { label: tt("gb.openFolder"), run: () => void api.openPath(d).catch(() => {}) },
        { sep: true },
        { label: tt("mp.removeFolder"), run: () => removeFolder(d) },
      ]), d);
  });
  const lists = S.playlists.map((p) =>
    chip(p.name, p.paths.length, view === `pl:${p.id}`, "listMusic", () => go(`pl:${p.id}`), (e) =>
      showMenu(e.clientX, e.clientY, [
        { label: tt("mp.play"), run: () => playList(p.paths.map(trackOf), 0) },
        likeItem(p.paths, p.name, false),
        {
          label: tt("mp.rename"),
          run: async () => {
            const n = await askName(tt("mp.rename"), p.name, tt("dlg.ok"), tt("dlg.cancel"));
            if (n) {
              p.name = n;
              save();
              renderSide();
              renderHead();
            }
          },
        },
        { label: tt("mp.exportM3u"), run: () => void exportM3u(p), disabled: !isTauri() },
        ...(p.src ? [{ label: tt("mp.plUpdate"), run: () => void updatePlaylist(p), disabled: !isTauri() }] : []),
        { sep: true },
        {
          label: tt("mp.deletePlaylist"),
          run: () => {
            S.playlists = S.playlists.filter((x) => x !== p);
            save();
            if (view === `pl:${p.id}`) view = "all";
            renderSide();
            renderList();
          },
        },
      ]),
      undefined,
      plPic(p.paths),
    ),
  );
  if (S.look === "manga") return renderMangaSide(folders, lists);
  sideEl.replaceChildren(
    h(
      "div",
      { class: "mp-grp" },
      chip(tt("mp.library"), tracks.size, view === "all", "library", () => go("all")),
      chip(tt("mp.queue"), queue.order.length, view === "queue", "queue", () => go("queue")),
      chip(tt("mp.albums"), albums().length, view === "albums" || view.startsWith("album:"), "disc", () => go("albums")),
      isTauri() ? chip(tt("rc.nav"), recBusy ? "…" : recStore?.recs.length || "", view === "web" && webRecs && !recSrc, "sparkle", () => void openRecs(), recsChipMenu) : null,
      isTauri() && recSrc ? chip(recTitle(), srcBusy ? "…" : srcStore?.recs.length || "", view === "web" && webRecs, "sparkle", () => ((webRecs = true), showRecs(), go("web")), undefined, recTitle()) : null,
      !webRecs && (ytHits.length || ytBusy || ytMsg) ? chip(tt("mp.web"), ytBusy ? "…" : ytHits.filter((x) => x.id !== "yt:list").length, view === "web", "youtube", () => go("web")) : null,
    ),
    h(
      "div",
      { class: "mp-grp" },
      h("h3", {}, tt("mp.folders"), h("span", { class: "grow" }), iconButton("refresh", tt("mp.rescan"), () => void rescan(), "ibtn-sm"), iconButton("folderPlus", tt("mp.addFolder"), () => void addFolder(), "ibtn-sm")),
      ...folders,
      folders.length ? null : h("button", { class: "btn btn-sm mp-empty-btn", onclick: () => void addFolder() }, icon("folderPlus", 13), tt("mp.addFolder")),
    ),
    h(
      "div",
      { class: "mp-grp" },
      h("h3", {}, tt("mp.playlists"), h("span", { class: "grow" }), isTauri() ? iconButton("upload", tt("mp.importM3u"), () => void importM3u(), "ibtn-sm") : null, iconButton("plus", tt("mp.newPlaylist"), () => void askNewPlaylist(), "ibtn-sm")),
      ...lists,
    ),
    ytBox,
  );
}

function buildYtBox(): HTMLElement {
  const inp = h("input", { class: "inp grow", placeholder: tt("mp.ytPlaceholder"), spellcheck: false }) as HTMLInputElement;
  ytInp = inp;
  inp.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") void ytFind(inp.value);
  });
  const site = select(
    [
      ["youtube", "YouTube"],
      ["soundcloud", "SoundCloud"],
    ],
    S.ytSite,
    (v) => {
      S.ytSite = v as YtSite;
      save();
    },
  );
  site.classList.add("sel-sm");
  site.title = tt("gb.source");
  ytSiteSel = site;
  const fmt = select(
    [
      ["mp3", "MP3"],
      ["m4a", "M4A"],
      ["opus", "Opus"],
      ["flac", "FLAC"],
      ["mp4", tt("mp.fmtVideo")],
    ],
    S.format,
    (v) => {
      S.format = v as Saved["format"];
      save();
      vq.style.display = S.format === "mp4" ? "" : "none";
    },
  );
  fmt.classList.add("sel-sm");
  fmt.title = tt("mp.format");
  const vq = select(
    [
      ["0", tt("mp.vqBest")],
      ["2160", "4K (2160p)"],
      ["1440", "1440p"],
      ["1080", "1080p"],
      ["720", "720p"],
      ["480", "480p"],
    ],
    String(S.vq),
    (v) => {
      S.vq = Number(v);
      save();
    },
  );
  vq.classList.add("sel-sm");
  vq.title = tt("mp.vqTip");
  vq.style.display = S.format === "mp4" ? "" : "none";
  const dirBtn = h("button", { class: "btn btn-sm mp-dir", title: tt("mp.saveTo") }, icon("folder", 13), h("span", {}, "…"));
  const showDir = async () => {
    const d = await musicDir();
    dirBtn.title = `${tt("mp.saveTo")}: ${d}`;
    dirBtn.lastElementChild!.textContent = d ? baseName(d) : "—";
  };
  dirBtn.onclick = () => void moveDownloads().then(() => void showDir());
  void showDir();
  ytJobs = h("div", { class: "mp-yt-jobs" });
  return h(
    "div",
    { class: "mp-grp mp-yt" },
    h("h3", {}, icon("cloudDown", 13), tt("mp.fromWeb")),
    h("div", { class: "row" }, inp, iconButton("search", tt("gb.search"), () => void ytFind(inp.value), "ibtn-sm")),
    h("div", { class: "row" }, site, fmt),
    // on a row of its own: beside the two lists it was squeezed to a bare icon off its centre
    h("div", { class: "row" }, vq, dirBtn),
    ytJobs,
  );
}

/** The web results are shown in the main area ("From the web"): a note, or the results themselves. */
function renderYt(msg = "") {
  ytMsg = msg;
  renderSide();
  if (view === "web") renderList();
}

function renderYtJobs() {
  const mine = Q.jobs.filter((j) => j.group === "music" && (j.state === "running" || j.state === "queued" || j.state === "paused" || j.state === "error")).slice(-6);
  ytJobs.replaceChildren(
    ...mine.map((j) =>
      h(
        "div",
        { class: `mp-job ${j.state}`, title: j.error ?? j.title },
        h("span", { class: "t" }, j.items ? `${j.title} · ${j.item ?? 0}/${j.items}` : j.title),
        h("div", { class: "gb-prog" }, h("i", { style: `width:${Math.round(jobShare(j) * 100)}%` })),
      ),
    ),
  );
}

function renderHead() {
  if (!headTitle) return;
  const al = view.startsWith("album:") ? albums().find((a) => a.key === view.slice(6)) : undefined;
  const mix = view.startsWith("mix:") ? mixes().find((m) => m.id === view.slice(4)) : undefined;
  const name =
    view === "home"
      ? tt("mh.home")
      : view === "recent"
        ? tt("mh.recent")
        : mix
          ? mixName(mix)
          : view === "all"
      ? tt("mp.library")
      : view === "queue"
        ? tt("mp.queue")
        : view === "albums"
          ? tt("mp.albums")
          : al
            ? al.title
            : view.startsWith("dir:")
              ? baseName(view.slice(4))
              : (playlist(view.slice(3))?.name ?? "");
  const web = view === "web";
  const webList = ytHits.filter((x) => x.id !== "yt:list");
  headTitle.textContent = web ? ytTitle || ytQuery || tt("mp.web") : name;
  // the large header: the view's first picture, and the same picture blurred behind it
  let pic = web ? (webList.find((x) => x.thumb)?.thumb ?? "") : al ? (coverUrl(al.art) ?? "") : "";
  if (!web && !pic) for (let i = 0; i < Math.min(rows.length, 60) && !pic; i++) pic = picOf(rows[i]).src;
  if (heroArt.dataset.src !== pic) {
    heroArt.dataset.src = pic;
    heroArt.replaceChildren(pic ? h("img", { src: pic, alt: "", draggable: false }) : icon(web ? "youtube" : view === "queue" ? "queue" : "listMusic", 44));
    heroBg.style.backgroundImage = pic ? `url("${pic}")` : "";
  }
  playAllBtn.lastChild!.textContent = web ? tt("mp.watch") : tt("mp.playAll");
  playAllBtn.disabled = web && !ytHits.length;
  shufAllBtn.hidden = web;
  dlAllBtn.hidden = !web || !ytHits.length;
  const fromSite = view.startsWith("pl:") ? playlist(view.slice(3)) : undefined;
  syncBtn.hidden = !fromSite?.src;
  likeBtn.hidden = !isTauri() || !likeView() || !rows.length;
  syncBtn.title = fromSite?.src ? `${tt("mp.plUpdateTip")}\n${fromSite.src}` : "";
  dlAllBtn.lastChild!.textContent = dlAllText();
  searchEl.hidden = web;
  sortEl.hidden = web || view === "queue" || view === "recent" || view.startsWith("pl:") || view.startsWith("album:") || view.startsWith("mix:");
  viewBtn.hidden = view === "albums";
  viewBtn.replaceChildren(icon(S.grid ? "listView" : "layoutGrid", 16));
  viewBtn.title = viewBtn.ariaLabel = S.grid ? tt("mp.viewList") : tt("mp.viewGrid");
  if (web) {
    const total = webList.reduce((a, x) => a + (x.duration ?? 0), 0);
    headCount.textContent = ytBusy ? tt("gb.searching") : webRecs && shownBusy() ? tt("rc.busy") : [tt("mp.results", { n: webList.length }), total ? fmtTime(total) : ""].filter(Boolean).join(" · ");
    return;
  }
  const pending = tagsPending();
  const count = view === "albums" ? tt("mp.nAlbums", { n: albums().length }) : tt("mp.tracks", { n: rows.length });
  const extra = al ? [al.artist, al.year ? String(al.year) : ""].filter(Boolean).join(" · ") : "";
  const total = view === "albums" ? 0 : rows.reduce((a, t) => a + (t.duration ?? 0), 0);
  headCount.textContent = scanning
    ? tt("mp.scanning")
    : [extra, count, total > 60 ? fmtTime(total) : "", pending ? tt("mp.readingTags", { n: pending }) : ""].filter(Boolean).join(" · ");
}

/** the tracks show as cards (not in the albums view, nor for the web results, which have their own) */
const cardsOn = () => S.grid && view !== "albums" && view !== "web" && view !== "home";

function emptyState(): HTMLElement {
  return h(
    "div",
    { class: "mp-empty" },
    icon("headphones", 28),
    h("p", {}, view === "all" && !tracks.size ? tt("mp.emptyLib") : tt("mp.emptyView")),
    view === "all" && !tracks.size ? h("button", { class: "btn primary", onclick: () => void addFolder() }, icon("folderPlus", 14), tt("mp.addFolder")) : null,
  );
}

function renderList() {
  if (!listEl) return;
  const grid = view === "albums";
  const web = view === "web";
  const cards = cardsOn();
  const home = view === "home";
  albumsEl.hidden = !grid;
  webEl.hidden = !web;
  cardsEl.hidden = !cards;
  homeEl.hidden = !home;
  root?.classList.toggle("home", home);
  listEl.hidden = grid || web || cards || home;
  colsEl.hidden = grid || web || cards || home || S.look !== "compact";
  root?.classList.toggle("watching", web && !!webWatch);
  rows = rowsOfView();
  renderHead();
  hoverStop();
  if (home) return renderHome();
  if (grid) return renderAlbums();
  if (web) return renderWeb();
  if (cards) return renderCards();
  listInner.style.height = `${rows.length * rowH()}px`;
  listEl.classList.toggle("reorder", canReorder());
  drawRows();
  if (!rows.length) listInner.replaceChildren(emptyState());
}

// ------------------------------------------------------------ a playlist put in order by dragging its rows

/** A playlist shown whole (no search): its rows can be dragged into another order. */
const canReorder = () => view.startsWith("pl:") && !query.trim() && !cardsOn() && !!playlist(view.slice(3));
/** the row held (`from`), where it would go (`to`), and where it is drawn now (`y`, in the list) */
let rowDrag: { from: number; to: number; y: number } | null = null;
/** a drag just ended (the click it ends with is not a click) */
let dragEndAt = 0;

/** Where row `i` is drawn: in its place, or one place up or down to make room for the one dragged. */
function rowTop(i: number): number {
  const H = rowH();
  const d = rowDrag;
  if (!d) return i * H;
  if (i === d.from) return d.y;
  if (d.from < d.to && i > d.from && i <= d.to) return (i - 1) * H;
  if (d.from > d.to && i >= d.to && i < d.from) return (i + 1) * H;
  return i * H;
}

/** A row held: past a few pixels it follows the pointer, the others make room, near the edges the list scrolls; let go,
 *  the playlist takes the new order. Esc puts it back. */
function rowPointerDown(e: PointerEvent) {
  if (e.button !== 0 || !canReorder() || (e.target as HTMLElement).closest("button, a, input")) return;
  const el = (e.target as HTMLElement).closest(".mp-row") as HTMLElement | null;
  if (!el) return;
  const from = Number(el.dataset.i);
  const pl = playlist(view.slice(3));
  if (!pl || !(from >= 0) || from >= rows.length || pl.paths.length !== rows.length) return;
  const H = rowH();
  const grab = e.clientY - el.getBoundingClientRect().top;
  const x0 = e.clientX;
  const y0 = e.clientY;
  let lastY = e.clientY;
  let raf = 0;
  const place = () => {
    const d = rowDrag;
    if (!d) return;
    const top = listInner.getBoundingClientRect().top;
    d.y = Math.max(0, Math.min((rows.length - 1) * H, lastY - top - grab));
    d.to = Math.max(0, Math.min(rows.length - 1, Math.round(d.y / H)));
    for (const r of listInner.querySelectorAll<HTMLElement>(".mp-row")) r.style.top = `${rowTop(Number(r.dataset.i))}px`;
  };
  // near the top or the bottom of the list it scrolls, faster nearer the edge
  const tick = () => {
    raf = 0;
    if (!rowDrag) return;
    const b = listEl.getBoundingClientRect();
    const edge = Math.min(60, b.height / 4);
    const v = lastY < b.top + edge ? -(b.top + edge - lastY) : lastY > b.bottom - edge ? lastY - (b.bottom - edge) : 0;
    if (v) {
      listEl.scrollTop += Math.round(v / 3);
      place();
    }
    raf = requestAnimationFrame(tick);
  };
  const move = (ev: PointerEvent) => {
    lastY = ev.clientY;
    if (!rowDrag) {
      if (Math.abs(ev.clientY - y0) < 5 && Math.abs(ev.clientX - x0) < 5) return;
      rowDrag = { from, to: from, y: from * H };
      listEl.classList.add("dragging");
      drawRows();
      raf = requestAnimationFrame(tick);
    }
    ev.preventDefault();
    place();
  };
  const end = (keep: boolean) => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", cancel);
    window.removeEventListener("keydown", key, true);
    if (raf) cancelAnimationFrame(raf);
    const d = rowDrag;
    if (!d) return;
    rowDrag = null;
    dragEndAt = performance.now();
    listEl.classList.remove("dragging");
    if (keep && d.to !== d.from && pl.paths.length === rows.length) {
      const [path] = pl.paths.splice(d.from, 1);
      pl.paths.splice(d.to, 0, path);
      save();
      selected = d.to;
      renderSide();
      renderList();
    } else drawRows();
  };
  const up = () => end(true);
  const cancel = () => end(false);
  const key = (ev: KeyboardEvent) => {
    if (ev.key !== "Escape" || !rowDrag) return;
    ev.preventDefault();
    ev.stopPropagation();
    end(false);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", cancel);
  window.addEventListener("keydown", key, true);
}

// ------------------------------------------------------------ the Anime look: its home page, mixes and side panel

type IconName = Parameters<typeof icon>[0];

const HERO_ART = [heroArt1, heroArt2, heroArt3, heroArt4];
/** the hero's picture: one a day, the next one on a click */
let heroIx = dayOf(Date.now()) % HERO_ART.length;
/** the next picture is coming in (it is stamped in like the first) */
let heroSwap = false;
let homeEl: HTMLElement;
/** what the home page shows (drawn again only when it changes) */
let homeKey = "";
/** the recommended cards: one row, or all of them */
let homeAll = false;
/** the home page was just opened: its panels come in */
let homeEnter = true;
let ytInp: HTMLInputElement;
let ytSiteSel: HTMLSelectElement;
/** until when the mascot says something (else "…") */
let mascotUntil = 0;

/** the recent tracks that can still be played (files picked in a browser last until it reloads) */
const recentPaths = () => hist.recent.filter((p) => tracks.has(p) || isTauri());

const MIX_TEXT: Record<Exclude<MixKind, "artist">, [string, string]> = {
  day: ["mh.mixDay", "mh.mixDaySub"],
  loved: ["mh.loved", "mh.lovedSub"],
  forgotten: ["mh.forgotten", "mh.forgottenSub"],
  clips: ["mh.clips", "mh.clipsSub"],
  fresh: ["mh.fresh", "mh.freshSub"],
};
const MIX_ICON: Record<MixKind, IconName> = { day: "fx", artist: "music", loved: "heart", forgotten: "history", clips: "film", fresh: "clock" };
const mixName = (m: Mix) => (m.kind === "artist" ? tt("mh.mixArtist", { name: m.artist ?? "" }) : tt(MIX_TEXT[m.kind][0]));
const mixSub = (m: Mix) => (m.kind === "artist" ? tt("mh.mixArtistSub", { name: m.artist ?? "" }) : tt(MIX_TEXT[m.kind][1]));

/** The manga print: a picture's tones mapped to ink, the accent and paper (darks to ink, lights to paper). */
function duoDefs(): HTMLElement {
  const el = h("span", { class: "mh-defs", "aria-hidden": "true" });
  el.innerHTML =
    '<svg width="0" height="0" focusable="false"><filter id="mh-duo" color-interpolation-filters="sRGB">' +
    '<feColorMatrix type="matrix" values="0.3 0.59 0.11 0 0 0.3 0.59 0.11 0 0 0.3 0.59 0.11 0 0 0 0 0 1 0"/>' +
    '<feComponentTransfer><feFuncR type="table"/><feFuncG type="table"/><feFuncB type="table"/></feComponentTransfer></filter></svg>';
  return el;
}

let duoAccent = "";
function syncDuo() {
  const [a] = ACCENTS[S.accent] ?? ACCENTS.violet;
  if (duoAccent === a || !root) return;
  duoAccent = a;
  const n = parseInt(a.slice(1), 16);
  const acc = [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  // the page's ink #17151c and paper #fbfaf7
  const ink = [0.09, 0.082, 0.11];
  const paper = [0.984, 0.98, 0.969];
  const fns = root.querySelectorAll("#mh-duo feComponentTransfer > *");
  fns.forEach((fn, i) => {
    const mid = acc[i] * 0.78 + ink[i] * 0.22;
    fn.setAttribute("tableValues", [ink[i], ink[i], (ink[i] + mid) / 2, mid, paper[i], paper[i]].map((x) => x.toFixed(3)).join(" "));
  });
}

/** Speed lines around the hero's figure (made once). */
const SPEED_LINES = (() => {
  const r = rng(7);
  const pt = (rad: number, ang: number) => `${(300 + Math.cos(ang) * rad).toFixed(1)} ${(300 + Math.sin(ang) * rad).toFixed(1)}`;
  let d = "";
  for (let i = 0; i < 110; i++) {
    const a = r() * Math.PI * 2;
    const w = 0.003 + r() * 0.011;
    d += `M${pt(130 + r() * 110, a)}L${pt(430, a - w)}L${pt(430, a + w)}Z`;
  }
  return `<svg viewBox="0 0 600 600" preserveAspectRatio="xMidYMid slice" focusable="false"><path d="${d}"/></svg>`;
})();

function heroArtBox(): HTMLElement {
  const src = HERO_ART[heroIx];
  const lines = h("span", { class: "mh-lines", "aria-hidden": "true" });
  lines.innerHTML = SPEED_LINES;
  return h(
    "button",
    {
      class: `mh-art${heroSwap ? " swap" : ""}`,
      "data-f": "art",
      title: tt("mh.nextArt"),
      "aria-label": tt("mh.nextArt"),
      onclick: () => {
        heroIx = (heroIx + 1) % HERO_ART.length;
        heroSwap = true;
        renderHome();
        heroSwap = false;
      },
    },
    lines,
    h("img", { class: "mh-fig", src, alt: "", draggable: false }),
    // screentone over the figure only (its own shape is the mask)
    h("span", { class: "mh-tone", "aria-hidden": "true", style: `--fig:url("${src}")` }),
  );
}

interface HomeCard {
  name: string;
  sub: string;
  paths: string[];
  view: string;
  ic: IconName;
  art?: string;
  mix?: boolean;
  /** what is lettered across a panel with no picture (else the name) */
  letter?: string;
}

function homeCard(c: HomeCard, k: number): HTMLElement {
  const pics: string[] = c.art ? [c.art] : [];
  if (!pics.length)
    for (const p of c.paths.slice(0, 40)) {
      const src = picOf(trackOf(p)).src;
      if (src && !pics.includes(src)) pics.push(src);
      if (pics.length >= 4) break;
    }
  const shown = pics.length >= 4 ? pics.slice(0, 4) : pics.slice(0, 1);
  // no picture: the name lettered across the panel, running off its edge; every third panel is inked black
  const lettered = !shown.length;
  const cover = h(
    "span",
    { class: `mh-cover${shown.length === 4 ? " quad" : ""}${c.mix ? " mix" : ""}${lettered ? ` type${k % 3 === 0 ? " ink" : ""}` : ""}` },
    lettered ? h("span", { class: "mh-letter", "aria-hidden": "true" }, c.letter ?? c.name) : null,
    ...shown.map((src) => {
      const img = h("img", { src, alt: "", draggable: false, loading: "lazy" }) as HTMLImageElement;
      img.onerror = () => img.remove();
      return img;
    }),
    // the track count, set like a volume number in the panel's corner
    h("span", { class: "mh-vol", title: tt("mp.tracks", { n: c.paths.length }) }, String(c.paths.length)),
  );
  return h(
    "div",
    { class: `mh-card${k === 0 ? " big" : ""}` },
    h("button", { class: "mh-open", title: c.name, "data-f": `c:${c.view}`, onclick: () => go(c.view) }, cover, h("b", {}, c.name), h("small", {}, c.sub)),
    h(
      "button",
      {
        class: "mh-cplay",
        "data-f": `p:${c.view}`,
        title: tt("mh.playCard", { name: c.name }),
        "aria-label": tt("mh.playCard", { name: c.name }),
        onclick: () => playList(c.paths.map(trackOf), 0, c.name),
      },
      icon("play", 18),
    ),
  );
}

/** A card that does something instead of opening a list: a new playlist, a folder to add. */
function actionCard(ic: IconName, name: string, sub: string, run: () => void): HTMLElement {
  return h(
    "div",
    { class: "mh-card mh-act" },
    h("button", { class: "mh-open", "data-f": `a:${ic}`, onclick: run }, h("span", { class: "mh-cover" }, icon(ic, 30)), h("b", {}, name), h("small", {}, sub)),
  );
}

function sectionHead(title: string, more: HTMLElement | null, tip?: string): HTMLElement {
  return h("header", { class: "mh-sh" }, h("h2", { title: tip }, title), h("span", { class: "grow" }), more);
}

/** A view of some tracks of the library that "like this" can be asked of (not the whole library, not the queue). */
const likeView = () => ["pl:", "album:", "dir:", "mix:"].some((k) => view.startsWith(k));

function renderHome() {
  const all = [...tracks.values()];
  const recent = recentPaths().slice(0, 12);
  const key = [
    getLang(),
    all.length,
    all.filter((t) => t.art).length,
    albums().length,
    S.playlists.map((p) => `${p.id}:${p.name}:${p.paths.length}`).join(","),
    S.folders.join(","),
    recent.join(","),
    homeAll,
    heroIx,
    S.accent,
    scanning,
    recBusy,
    recStore?.at ?? 0,
    recStore?.recs.map((r) => r.hit.id).join(",") ?? "",
  ].join("|");
  // the "For you" row is made once a day, quietly (only with yt-dlp already there)
  if (isTauri() && tracks.size && !scanning && !recBusy && recsStale(recStore, Date.now())) void refreshRecs();
  homeEl.classList.toggle("enter", homeEnter);
  homeEnter = false;
  syncDuo();
  if (key === homeKey) return markHome();
  homeKey = key;
  const keepTop = homeEl.scrollTop;
  // what had the keyboard focus gets it back after the rebuild
  const had = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>("[data-f]");
  const focusKey = had && homeEl.contains(had) ? had.dataset.f : undefined;

  const find = h("input", { class: "mh-find", "data-f": "find", type: "search", placeholder: tt("mh.search"), spellcheck: false, "aria-label": tt("mh.search") }) as HTMLInputElement;
  find.addEventListener("keydown", (e) => e.stopPropagation());
  // typing here carries on in the library, filtered as it goes
  find.addEventListener("input", () => {
    const v = find.value;
    go("all");
    query = v;
    searchEl.value = v;
    renderList();
    searchEl.focus();
  });
  const top = h(
    "header",
    { class: "mh-top" },
    h("label", { class: "mh-findbox" }, icon("search", 16), find),
    iconButton("palette", tt("mp.lookTip"), (e) => lookMenu(e), "mh-look"),
  );

  const dayMix = mixes().find((m) => m.kind === "day");
  const lastOnes = recentPaths().filter((p) => tracks.has(p));
  const hero = h(
    "section",
    { class: "mh-hero" },
    h(
      "div",
      { class: "mh-hero-t" },
      h("h1", {}, tt("mh.title")),
      balloon(dayMix),
      h(
        "div",
        { class: "mh-btns" },
        lastOnes.length
          ? h(
              "button",
              { class: "mh-go primary", "data-f": "go", title: trackOf(lastOnes[0]).title, onclick: () => playList(lastOnes.map(trackOf), 0, tt("mh.recent")) },
              icon("play", 16),
              tt("mh.resume"),
            )
          : h("button", { class: "mh-go primary", "data-f": "go", disabled: !all.length, onclick: () => playList(sortTracks(all, S.sort), 0, tt("mp.library")) }, icon("play", 16), tt("mh.listen")),
        h(
          "button",
          {
            class: "mh-go",
            disabled: !all.length,
            onclick: () => {
              S.shuffle = true;
              queue.shuffle = true;
              save();
              playList(all, Math.floor(Math.random() * all.length), tt("mp.library"));
            },
          },
          icon("shuffle", 16),
          tt("mh.shuffle"),
        ),
      ),
    ),
    heroArtBox(),
  );

  const playsOf = (paths: string[]) => paths.reduce((a, p) => a + (hist.n[p] ?? 0), 0);
  const cards: HTMLElement[] = [];
  if (!all.length) cards.push(actionCard("folderPlus", tt("mp.addFolder"), tt("mh.addFolderSub"), () => void addFolder()));
  mixes().forEach((m) => cards.push(homeCard({ name: mixName(m), sub: mixSub(m), paths: m.paths, view: `mix:${m.id}`, ic: MIX_ICON[m.kind], mix: true, letter: m.artist }, cards.length)));
  for (const p of S.playlists) if (p.paths.length) cards.push(homeCard({ name: p.name, sub: tt("mh.playlist"), paths: p.paths, view: `pl:${p.id}`, ic: "listMusic" }, cards.length));
  albums()
    .slice()
    .sort((a, b) => playsOf(b.tracks.map((t) => t.path)) - playsOf(a.tracks.map((t) => t.path)))
    .slice(0, 12)
    .forEach((a) => cards.push(homeCard({ name: a.title || baseName(a.tracks[0]?.folder ?? "") || tt("mh.album"), sub: a.artist ? `${tt("mh.album")} · ${a.artist}` : tt("mh.album"), paths: a.tracks.map((t) => t.path), view: `album:${a.key}`, ic: "disc", art: coverUrl(a.art) }, cards.length)));
  for (const d of S.folders) {
    const low = d.toLowerCase();
    const paths = all.filter((t) => t.path.toLowerCase().startsWith(low)).map((t) => t.path);
    if (paths.length) cards.push(homeCard({ name: baseName(d), sub: tt("mh.folder"), paths, view: `dir:${d}`, ic: "folder" }, cards.length));
  }
  cards.push(actionCard("plus", tt("mh.createPl"), tt("mh.createPlSub"), () => void askNewPlaylist()));
  const cardRow = h("div", { class: `mh-cards${homeAll ? " all" : ""}` }, ...cards);
  let moreBtn: HTMLElement | null = null;
  const recSec = h(
    "section",
    { class: "mh-sec" },
    sectionHead(
      tt("mh.recommended"),
      (moreBtn = h(
        "button",
        {
          class: "mh-more",
          "data-f": "more",
          "aria-expanded": String(homeAll),
          onclick: () => {
            homeAll = !homeAll;
            renderHome();
          },
        },
        homeAll ? tt("mh.showLess") : tt("mh.showAll"),
        icon("arrowRight", 14),
      )),
      tt("mh.mixesTip"),
    ),
    cardRow,
  );

  const rec = recent.map(trackOf);
  const recentSec = h(
    "section",
    { class: "mh-sec" },
    sectionHead(tt("mh.recent"), rec.length ? h("button", { class: "mh-more", onclick: () => go("recent") }, tt("mh.showAll"), icon("arrowRight", 14)) : null),
    rec.length
      ? h(
          "div",
          { class: "mh-recent" },
          ...rec.map((tr, i) => {
            const p = picOf(tr);
            const when = hist.t[tr.path];
            return h(
              "div",
              {
                class: "mh-ritem",
                role: "button",
                tabindex: 0,
                "data-f": `r:${tr.path}`,
                "data-p": tr.path,
                title: [tr.title, tr.artist].filter(Boolean).join(" — "),
                onclick: () => playList(rec, i, tt("mh.recent")),
                onkeydown: (e: KeyboardEvent) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    playList(rec, i, tt("mh.recent"));
                  }
                },
              },
              h("span", { class: "mh-rpic" }, p.src ? h("img", { src: p.src, alt: "", draggable: false, loading: "lazy" }) : null),
              h("span", { class: "mh-rt" }, h("b", {}, tr.title || baseName(tr.path)), h("small", {}, tr.artist || baseName(tr.folder))),
              h("span", { class: "mh-lead", "aria-hidden": "true" }),
              h("small", { class: "mh-ago" }, when ? fmtAgo(when / 1000, getLang()) : ""),
            );
          }),
        )
      : h("p", { class: "mh-note" }, tt("mh.recentEmpty")),
  );
  homeEl.replaceChildren(...[top, hero, recSec, recsSection(), recentSec].filter((x): x is HTMLElement => !!x));
  homeEl.scrollTop = keepTop;
  markHome();
  foldPanels(cardRow, moreBtn);
  if (focusKey) [...homeEl.querySelectorAll<HTMLElement>("[data-f]")].find((el) => el.dataset.f === focusKey)?.focus({ preventScroll: true });
}

/** The playing track among the recently played: marked, its bars moving while it plays. */
function markHome() {
  const cur = queue.current();
  for (const el of homeEl.querySelectorAll<HTMLElement>(".mh-ritem")) {
    const now = el.dataset.p === cur;
    el.classList.toggle("now", now);
    const pic = el.querySelector(".mh-rpic");
    const bars = pic?.querySelector(".mp-eqbars");
    if (now && pic && !bars) pic.append(eqBars());
    else if (!now) bars?.remove();
    else bars?.classList.toggle("still", audio.paused);
  }
}

/** Folded, Recommended is one page of two rows: the first panel takes four cells where there are four columns or
 *  more; the panels past the page are hidden, and "Show all" only shows when some are. */
let rowWatch: ResizeObserver | null = null;
function foldPanels(row: HTMLElement, more: HTMLElement | null) {
  rowWatch?.disconnect();
  const fit = () => {
    const cols = getComputedStyle(row).gridTemplateColumns.split(" ").filter(Boolean).length || 1;
    const flat = cols < 4;
    row.classList.toggle("flat", flat);
    const room = cols * 2 - (flat ? 0 : 3);
    [...row.children].forEach((c, i) => ((c as HTMLElement).hidden = !homeAll && i >= room));
    if (more) more.hidden = !homeAll && row.children.length <= room;
  };
  fit();
  rowWatch = new ResizeObserver(fit);
  rowWatch.observe(row);
}

/** Reimu's balloon: what today's mix holds (a click plays it), or, with nothing here yet, where to begin. */
function balloon(day: Mix | undefined): HTMLElement {
  if (!day)
    return h(
      "button",
      { class: "mh-say", "data-f": "say", onclick: () => void addFolder() },
      h("span", { class: "mh-say-t" }, tt("mh.emptyStat")),
      h("span", { class: "mh-say-go", "aria-hidden": "true" }, icon("folderPlus", 14)),
    );
  const byArtist = new Map<string, number>();
  for (const p of day.paths) {
    const a = trackOf(p).artist.trim();
    if (a) byArtist.set(a, (byArtist.get(a) ?? 0) + 1);
  }
  const top = [...byArtist.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2);
  const rest = day.paths.length - top.reduce((a, [, n]) => a + n, 0);
  const text = !top.length
    ? [tt("mh.sayPlain")]
    : [tt("mh.sayLead"), " ", h("b", {}, top.map(([a]) => a).join(", ")), rest > 0 ? ` ${tt("mh.sayMore", { n: rest })}` : ""];
  return h(
    "button",
    { class: "mh-say", "data-f": "say", title: mixName(day), onclick: () => playList(day.paths.map(trackOf), 0, mixName(day)) },
    h("span", { class: "mh-say-t" }, ...text),
    h("span", { class: "mh-say-go", "aria-hidden": "true" }, icon("play", 14)),
  );
}

/** The side panel of the Anime look: where to go, the playlists, the sources, and the mascot at its foot. */
function renderMangaSide(folders: HTMLElement[], lists: HTMLElement[]) {
  const webOn = (site: YtSite) => view === "web" && !webRecs && S.ytSite === site;
  const nRecent = recentPaths().length;
  sideEl.replaceChildren(
    h(
      "div",
      { class: "mp-grp" },
      chip(tt("mh.home"), "", view === "home", "home", () => go("home")),
      chip(tt("mp.queue"), queue.order.length, view === "queue", "queue", () => go("queue")),
      chip(tt("mp.library"), tracks.size, view === "all", "library", () => go("all")),
      chip(tt("mp.albums"), albums().length, view === "albums" || view.startsWith("album:"), "disc", () => go("albums")),
      chip(tt("mh.recentNav"), nRecent || "", view === "recent", "history", () => go("recent")),
      isTauri() ? chip(tt("rc.nav"), recBusy ? "…" : recStore?.recs.length || "", view === "web" && webRecs && !recSrc, "sparkle", () => void openRecs(), recsChipMenu) : null,
      isTauri() && recSrc ? chip(recTitle(), srcBusy ? "…" : srcStore?.recs.length || "", view === "web" && webRecs, "sparkle", () => ((webRecs = true), showRecs(), go("web")), undefined, recTitle()) : null,
    ),
    h(
      "div",
      { class: "mp-grp" },
      h("h3", {}, tt("mp.playlists"), h("span", { class: "grow" }), isTauri() ? iconButton("upload", tt("mp.importM3u"), () => void importM3u(), "ibtn-sm") : null, iconButton("plus", tt("mp.newPlaylist"), () => void askNewPlaylist(), "ibtn-sm")),
      ...lists,
    ),
    h(
      "div",
      { class: "mp-grp" },
      h("h3", {}, tt("mh.sources")),
      chip("YouTube", ytBusy && S.ytSite === "youtube" ? "…" : "", webOn("youtube"), "youtube", () => fromSource("youtube")),
      chip("SoundCloud", ytBusy && S.ytSite === "soundcloud" ? "…" : "", webOn("soundcloud"), "cloud", () => fromSource("soundcloud")),
      h("h4", {}, tt("mh.local"), h("span", { class: "grow" }), iconButton("refresh", tt("mp.rescan"), () => void rescan(), "ibtn-sm"), iconButton("folderPlus", tt("mp.addFolder"), () => void addFolder(), "ibtn-sm")),
      ...folders,
      folders.length ? null : h("button", { class: "btn btn-sm mp-empty-btn", onclick: () => void addFolder() }, icon("folderPlus", 13), tt("mp.addFolder")),
    ),
    ytBox,
    mascot(),
  );
}

/** YouTube or SoundCloud in the side panel: that site in the web search, its results if they are there. */
function fromSource(site: YtSite) {
  const same = S.ytSite === site;
  if (!same) {
    S.ytSite = site;
    ytSiteSel.value = site;
    save();
  }
  if (same && !webRecs && (ytHits.length || ytBusy || ytMsg)) go("web");
  else renderSide();
  ytInp.focus();
  ytInp.select();
}

/** The side panel drawn again, the mascot keeping the keyboard focus if it had it. */
function sideKeepingMascot() {
  const had = document.activeElement?.classList.contains("mg-mascot");
  renderSide();
  if (had) sideEl.querySelector<HTMLElement>(".mg-mascot")?.focus({ preventScroll: true });
}

function mascot(): HTMLElement {
  return h(
    "div",
    { class: "mg-foot" },
    h("span", { class: "mg-tate", lang: "ja", "aria-hidden": "true" }, "音楽は永遠に"),
    h(
      "button",
      {
        class: "mg-mascot",
        title: tt("mh.mascotTip"),
        "aria-label": tt("mh.mascotTip"),
        onclick: () => {
          const m = mixes()[0];
          if (!m) return void addFolder();
          playList(m.paths.map(trackOf), 0, mixName(m));
          mascotUntil = Date.now() + 2500;
          sideKeepingMascot();
          window.setTimeout(sideKeepingMascot, 2600);
        },
      },
      h("span", { class: "mg-bubble" }, Date.now() < mascotUntil ? tt("mh.mascotSay") : "…"),
      h("img", { src: mascotArt, alt: "", draggable: false }),
    ),
  );
}

// ------------------------------------------------------------ pictures: rows and cards, the preview under the pointer

/** A track's picture: its own (the cover in its tags, a video's attached picture, or a frame taken from the video),
 *  else its YouTube thumbnail (for a file named with the id; it needs the network). A picture of any shape is shown
 *  whole on a blurred copy of itself ("square"). */
function picOf(tr: Track): { src: string; square: boolean } {
  const c = coverUrl(tr.art);
  if (c) return { src: c, square: true };
  const id = youtubeIdOfPath(tr.path);
  return id ? { src: ytThumb(id), square: false } : { src: "", square: false };
}

/** A 16:9 picture: the thumbnail (a square cover sits on a blurred copy of itself), the length in its corner. */
function picBox(src: string, square: boolean, dur: number | undefined, fallback: Parameters<typeof icon>[0], cls: string): HTMLElement {
  const box = h("span", { class: `mp-pic ${cls}` }, icon(fallback, 22));
  if (src) {
    if (square) box.append(h("img", { class: "bg", src, alt: "", draggable: false }));
    const img = h("img", { class: square ? "sq" : "pic", src, alt: "", draggable: false, loading: "lazy" }) as HTMLImageElement;
    // offline, or a thumbnail that is gone: the icon stays
    img.onerror = () => box.querySelectorAll("img").forEach((x) => x.remove());
    box.append(img);
  }
  if (dur) box.append(h("span", { class: "mp-dur" }, fmtTime(dur)));
  return box;
}

function trackPic(tr: Track, cls: string): HTMLElement {
  const p = picOf(tr);
  return picBox(p.src, p.square, tr.duration, isVideo(tr.path) ? "film" : "music", cls);
}

/** Bars that move while the track plays (still while it is paused). */
const eqBars = () => h("span", { class: `mp-eqbars${audio.paused ? " still" : ""}`, "aria-hidden": "true" }, h("i", {}), h("i", {}), h("i", {}));

const CARD_STEP = 120;
let cardsShown = 0;
/** what the cards show (the view, how many, the order): drawn again for the same, they stay where they were scrolled */
let cardsKey = "";

/** The tracks as cards, made a screenful at a time while the view is scrolled. */
function renderCards(reset = true) {
  let keepTop = 0;
  let keepN = 0;
  if (reset) {
    const key = `${view}|${rows.length}|${S.sort}`;
    const same = key === cardsKey;
    cardsKey = key;
    if (same) {
      keepTop = cardsEl.scrollTop;
      keepN = cardsShown;
    }
    // a new list comes in with a short rise (the anime look); new tags on the same list do not replay it
    cardsEl.classList.toggle("enter", !same);
    cardsShown = 0;
    cardsEl.replaceChildren();
  }
  if (!rows.length) return void cardsEl.replaceChildren(emptyState());
  const from = cardsShown;
  cardsShown = Math.min(rows.length, Math.max(cardsShown + CARD_STEP, keepN));
  cardsEl.append(...rows.slice(from, cardsShown).map((tr, k) => trackCard(tr, from + k, k)));
  if (reset) cardsEl.scrollTop = keepTop;
  markCards();
}

function trackCard(tr: Track, i: number, k = 0): HTMLElement {
  const pic = trackPic(tr, "mp-cardpic");
  pic.append(h("span", { class: "mp-pic-play", "aria-hidden": "true" }, icon("play", 20)));
  const card = h(
    "div",
    { class: "mp-card", "data-i": i, title: tr.path, tabindex: 0, style: `--i:${Math.min(k, 24)}` },
    pic,
    h("div", { class: "mp-card-t" }, h("b", {}, tr.title), h("small", {}, [tr.artist, tr.album].filter(Boolean).join(" · ") || baseName(tr.folder))),
    h("button", { class: "mp-card-more ibtn ibtn-sm", title: tt("mp.more"), "aria-label": tt("mp.more"), "data-more": "1" }, icon("more", 15)),
  );
  card.addEventListener("pointerenter", () => hoverStart(pic, tr));
  card.addEventListener("pointerleave", hoverStop);
  return card;
}

/** The playing card is marked (its bars move while it plays). */
function markCards() {
  const cur = queue.current();
  for (const c of cardsEl.querySelectorAll<HTMLElement>(".mp-card")) {
    const now = rows[Number(c.dataset.i)]?.path === cur;
    c.classList.toggle("now", now);
    const pic = c.querySelector(".mp-pic");
    const bars = pic?.querySelector(".mp-eqbars");
    if (now && pic && !bars) pic.append(eqBars());
    else if (!now) bars?.remove();
    else bars?.classList.toggle("still", audio.paused);
  }
}

/** a video card under the pointer plays its video, muted, from a quarter in */
let hoverVid: HTMLVideoElement | null = null;
let hoverTimer = 0;

function hoverStart(pic: HTMLElement, tr: Track) {
  clearTimeout(hoverTimer);
  if (!S.hoverPlay || !isVideo(tr.path)) return;
  hoverTimer = window.setTimeout(() => {
    hoverStop();
    const v = h("video", { class: "mp-hover-vid", muted: true, playsInline: true, preload: "auto", disableRemotePlayback: true }) as HTMLVideoElement;
    v.muted = true;
    v.addEventListener("loadedmetadata", () => {
      if (v.duration > 20) v.currentTime = v.duration * 0.25;
      void v.play().catch(() => {});
    });
    v.addEventListener("playing", () => v.classList.add("on"));
    v.src = srcOf(tr.path);
    pic.append(v);
    hoverVid = v;
  }, 450);
}

function hoverStop() {
  clearTimeout(hoverTimer);
  if (!hoverVid) return;
  hoverVid.pause();
  hoverVid.removeAttribute("src");
  hoverVid.load();
  hoverVid.remove();
  hoverVid = null;
}

// ------------------------------------------------------------ the web results: rows or cards, and their player

/** while a result plays: its player in a column, the results beside it in a panel of their own (kept while the same
 *  results show, so the panel stays where it was scrolled) */
let webSide: { panel: HTMLElement; list: HTMLElement; hits: Hit[] } | null = null;
let webCol: HTMLElement | null = null;
/** where the results were scrolled before a player opened: back there when it closes */
let webTop = 0;

const dlAllText = () => (ytHits.some((x) => x.id === "yt:list") ? tt("mp.dlPlaylist", { fmt: fmtLabel() }) : tt("mp.dlAll", { fmt: fmtLabel() }));

function renderWeb() {
  const list = ytHits.filter((x) => x.id !== "yt:list");
  const watching = !!webWatch && !ytBusy;
  root?.classList.toggle("watching", watching && view === "web");
  webEl.classList.toggle("watching", watching);
  if (watching) return renderWatching(list);
  webSide = null;
  webCol = null;
  const parts: HTMLElement[] = [];
  if (webRecs) parts.push(recsLine());
  if (ytBusy || (webRecs && shownBusy() && !list.length))
    parts.push(
      S.grid
        ? h("div", { class: "mp-cards in-web" }, ...Array.from({ length: 8 }, () => h("div", { class: "mp-card skel" }, h("span", { class: "mp-pic" }), h("div", { class: "mp-card-t" }, h("b", {}), h("small", {})))))
        : h("div", { class: "mp-web-list" }, ...Array.from({ length: 8 }, () => h("div", { class: "mp-wrow skel" }, h("span", { class: "n" }), h("span", { class: "mp-pic" }), h("span", { class: "ti" }, h("b", {}), h("small", {}))))),
    );
  else if (ytMsg) parts.push(h("p", { class: "mp-web-note" }, ytMsg));
  else if (!list.length && webRecs) parts.push(h("div", { class: "mp-empty" }, icon("sparkle", 28), h("p", {}, tracks.size ? tt("rc.empty") : tt("rc.noLib"))));
  else if (!list.length) parts.push(h("div", { class: "mp-empty" }, icon("youtube", 28), h("p", {}, tt("mp.webEmpty"))));
  if (list.length && !ytBusy) parts.push(S.grid ? h("div", { class: "mp-cards in-web" }, ...list.map(webCard)) : h("div", { class: "mp-web-list" }, ...list.map(webRow)));
  const more = list.length && !ytBusy ? moreRow() : null;
  if (more) parts.push(more);
  webEl.replaceChildren(...parts);
  // a first page that does not fill the view: the next one at once
  const pg = pageNow();
  if (more && pg && !pg.end && !pg.busy && !pg.err) requestAnimationFrame(() => nearEnd(webEl));
}

function renderWatching(list: Hit[]) {
  if (!webSide || webSide.hits !== ytHits || !webEl.contains(webSide.panel)) {
    const more = moreRow();
    const rowsEl = h("div", { class: "mp-wpanel-list" }, ...list.map(webRow), ...(more ? [more] : []));
    rowsEl.addEventListener("scroll", () => nearEnd(rowsEl), { passive: true });
    const total = list.reduce((a, x) => a + (x.duration ?? 0), 0);
    const panel = h(
      "aside",
      { class: "mp-wpanel" },
      h(
        "header",
        { class: "mp-wpanel-head" },
        h("div", { class: "mp-wpanel-t" }, h("b", {}, ytTitle || ytQuery || tt("mp.web")), h("small", {}, [tt("mp.results", { n: list.length }), total ? fmtTime(total) : ""].filter(Boolean).join(" · "))),
        iconButton("download", dlAllText(), (e) => void downloadAllWeb(e), "ibtn-sm"),
      ),
      rowsEl,
    );
    // the player's column stays where it is: an iframe taken out of the page and put back loads again (the video
    // would start over each time more results come, or the recommendations change)
    if (webSide && webEl.contains(webSide.panel) && webCol?.parentElement === webEl) {
      const top = webSide.list.scrollTop;
      webSide.panel.replaceWith(panel);
      rowsEl.scrollTop = top;
    } else {
      webCol = h("div", { class: "mp-watch-col" });
      webEl.replaceChildren(webCol, panel);
    }
    webSide = { panel, list: rowsEl, hits: ytHits };
  }
  const blk = watchBlock(webWatch!);
  const det = detailsBlock(webWatch!);
  // …and the player is not moved when only the details below it change
  if (webCol!.firstElementChild !== blk) webCol!.replaceChildren(...[blk, det].filter((x): x is HTMLElement => !!x));
  else if ((webCol!.children[1] ?? null) !== det) {
    webCol!.children[1]?.remove();
    if (det) webCol!.append(det);
  }
  // the playing one is marked, and brought into sight in the panel when it was out of it
  const L = webSide.list;
  L.querySelectorAll<HTMLElement>(".mp-wrow").forEach((r, i) => {
    const now = list[i] === webWatch;
    r.classList.toggle("now", now);
    r.querySelector(".n")?.replaceChildren(now ? icon("play", 12) : String(i + 1));
    if (now && (r.offsetTop < L.scrollTop || r.offsetTop + r.offsetHeight > L.scrollTop + L.clientHeight)) L.scrollTop = Math.max(0, r.offsetTop - L.clientHeight / 3);
  });
}

/** The result before or after the one playing. */
function stepWatch(d: number) {
  const list = ytHits.filter((x) => x.id !== "yt:list");
  const i = webWatch ? list.indexOf(webWatch) : -1;
  const n = list[i + d];
  if (n) watch(n);
}

function webMenu(e: MouseEvent, hit: Hit) {
  showMenu(e.clientX, e.clientY, [
    { label: tt("mp.watch"), run: () => watch(hit) },
    { label: tt("mp.dlAs", { fmt: fmtLabel() }), sub: () => dlMenuItems((to) => void ytDownload(hit, false, undefined, to)) },
    ...(recOf(hit) ? [{ label: tt("rc.no"), run: () => recNo(hit) }] : []),
    { sep: true },
    { label: tt("mp.copyLink"), run: () => void navigator.clipboard?.writeText(hit.url).catch(() => {}) },
  ]);
}

function webRow(hit: Hit, i: number): HTMLElement {
  const now = webWatch === hit;
  return h(
    "div",
    {
      class: `mp-wrow${now ? " now" : ""}`,
      title: (hit.author ? `${hit.title} — ${hit.author}` : hit.title) + recWhy(hit),
      onclick: () => watch(hit),
      oncontextmenu: (e: MouseEvent) => {
        e.preventDefault();
        webMenu(e, hit);
      },
    },
    h("span", { class: "n" }, now ? icon("play", 12) : String(i + 1)),
    picBox(hit.thumb ?? "", false, hit.duration, "youtube", "mp-rowpic"),
    h("span", { class: "ti" }, h("b", {}, hit.title), h("small", {}, hit.author ?? "")),
    h(
      "span",
      { class: "wa" },
      iconButton("play", tt("mp.watch"), (e) => (e.stopPropagation(), watch(hit)), "ibtn-sm"),
      iconButton("download", tt("mp.dlAs", { fmt: fmtLabel() }), (e) => void dlPick(e, (to) => void ytDownload(hit, false, undefined, to)), "ibtn-sm"),
      webRecs && recOf(hit) ? iconButton("eyeOff", tt("rc.no"), (e) => (e.stopPropagation(), recNo(hit)), "ibtn-sm") : null,
    ),
  );
}

function webCard(hit: Hit): HTMLElement {
  const pic = picBox(hit.thumb ?? "", false, hit.duration, "youtube", "mp-cardpic");
  pic.append(h("span", { class: "mp-pic-play", "aria-hidden": "true" }, icon("play", 20)));
  return h(
    "div",
    {
      class: `mp-card${webWatch === hit ? " now" : ""}`,
      title: (hit.author ? `${hit.title} — ${hit.author}` : hit.title) + recWhy(hit),
      onclick: () => watch(hit),
      oncontextmenu: (e: MouseEvent) => {
        e.preventDefault();
        webMenu(e, hit);
      },
    },
    pic,
    h("div", { class: "mp-card-t" }, h("b", {}, hit.title), h("small", {}, hit.author ?? "")),
    h(
      "button",
      {
        class: "mp-card-more ibtn ibtn-sm",
        title: tt("mp.dlAs", { fmt: fmtLabel() }),
        "aria-label": tt("mp.dlAs", { fmt: fmtLabel() }),
        onclick: (e: MouseEvent) => void dlPick(e, (to) => void ytDownload(hit, false, undefined, to)),
      },
      icon("download", 15),
    ),
  );
}

/** Watches a web result in its site's player at the top of the results (a track playing here stops). */
function watch(hit: Hit) {
  if (!audio.paused) audio.pause();
  if (webWatch !== hit) {
    webEnded = null;
    lastWebState = -2;
  }
  if (!webWatch) webTop = view === "web" ? webEl.scrollTop : 0;
  webWatch = hit;
  webStream = "";
  if (view !== "web") go("web");
  else renderWeb();
  renderBar();
}

function closeWatch() {
  webWatch = null;
  webStream = "";
  dropWebPlayer();
  // out of the page at once: a hidden iframe would go on playing (a track started from another view closes it)
  watchEl?.remove();
  watchEl = null;
  renderBar();
  if (view === "web") {
    renderList();
    webEl.scrollTop = webTop;
  } else root?.classList.remove("watching");
}

/** The player block: kept while the same result plays (made anew, an iframe would start over). */
function watchBlock(hit: Hit): HTMLElement {
  const key = `${hit.id}|${webStream}`;
  if (watchEl?.dataset.key === key) return watchEl;
  dropWebPlayer();
  const emb = embedOf(hit);
  // YouTube's player with its scripting interface on: the widget can show and work it
  const src = isYtEmbed(emb) ? jsApiUrl(emb, location.origin) : emb;
  let player: HTMLElement;
  if (webStream) {
    const v = (webVid = h("video", { src: webStream, controls: true, autoplay: true, playsInline: true }) as HTMLVideoElement);
    for (const ev of ["play", "pause", "seeked", "loadedmetadata"]) v.addEventListener(ev, renderBar);
    v.addEventListener("timeupdate", webTick);
    v.addEventListener("loadedmetadata", webVolume);
    v.addEventListener("ended", () => webEnd(hit));
    player = v;
  } else if (emb) {
    const fr = h("iframe", { src, allow: "autoplay; encrypted-media; fullscreen; picture-in-picture", allowfullscreen: "", referrerpolicy: "strict-origin-when-cross-origin", title: hit.title }) as HTMLIFrameElement;
    if (src !== emb) webYt = new YtLink(fr, (i) => webInfo(hit, i));
    player = fr;
  } else player = h("img", { src: hit.thumb ?? "", alt: "" });
  watchEl = h(
    "section",
    { class: "mp-watch", "data-key": key },
    h("div", { class: "mp-watch-pic" }, player),
    h(
      "div",
      { class: "mp-watch-bar" },
      h("div", { class: "mp-watch-t" }, h("b", {}, hit.title), h("small", {}, [hit.author, fmtDur(hit.duration)].filter(Boolean).join(" · "))),
      iconButton("skipBack", tt("mp.prev"), () => stepWatch(-1), "ibtn-sm"),
      iconButton("skipForward", tt("mp.next"), () => stepWatch(1), "ibtn-sm"),
      isTauri() && !webStream ? h("button", { class: "btn btn-sm", title: tt("gb.streamTip"), onclick: (e: MouseEvent) => void watchVia(hit, e.currentTarget as HTMLButtonElement) }, icon("play", 13), tt("gb.stream")) : null,
      h("button", { class: "btn btn-sm primary", "aria-haspopup": "menu", onclick: (e: MouseEvent) => void dlPick(e, (to) => void ytDownload(hit, false, undefined, to)) }, icon("download", 13), tt("mp.dlAs", { fmt: fmtLabel() }), icon("chevronDown", 13)),
      iconButton("x", tt("mp.watchClose"), closeWatch, "ibtn-sm"),
    ),
  );
  return watchEl;
}

const isYtEmbed = (emb: string) => /^https:\/\/www\.youtube(-nocookie)?\.com\/embed\//.test(emb);

function dropWebPlayer() {
  webYt?.pause();
  webYt?.dispose();
  webYt = null;
  webVid?.pause();
  webVid = null;
}

/** What YouTube's player told: the widget hears of it, and at the end the next result plays (as on YouTube). */
let lastWebState = -2;
function webInfo(hit: Hit, i: YtInfo) {
  if (i.state === 0) webEnd(hit);
  if (i.state !== lastWebState) {
    // the player's first word: it plays at the Player's volume (one volume for all that plays here)
    if (lastWebState === -2) webVolume();
    lastWebState = i.state;
    renderBar();
  } else webTick();
}

/** The web video's place, length and whether it plays (the file's player, or YouTube's). */
const webT = () => (webVid?.isConnected ? webVid.currentTime : (webYt?.time() ?? 0));
const webDur = () => (webVid?.isConnected ? webVid.duration : webYt?.info.dur) || webWatch?.duration || 0;
const webOn = () => (webVid?.isConnected ? !webVid.paused : !!webYt?.playing);

function webToggle() {
  if (webVid) void (webVid.paused ? webVid.play().catch(() => {}) : webVid.pause());
  else webYt?.toggle();
  window.setTimeout(renderBar, 150);
}
/** The web video to a time, as it is (playing or paused). */
function webSeekTo(t: number) {
  if (webVid) webVid.currentTime = t;
  else webYt?.seek(t);
}

/** The bar's time while a web video plays. */
function webTick() {
  if (!webPlaying() || !curTime || seekDrag) return;
  const d = webDur();
  curTime.textContent = fmtTime(webT());
  durTime.textContent = fmtTime(d);
  seek.value = String(d ? (webT() / d) * 1000 : 0);
  drawWave();
}

function webEnd(hit: Hit) {
  if (webWatch !== hit || webEnded === hit) return;
  webEnded = hit;
  stepWatch(1);
}

/** The web player is what plays (a track here would have closed it). */
const webPlaying = () => !!webWatch && audio.paused;

/** YouTube's player for the widget's picture: muted, no controls of its own. */
const widgetEmbed = (hit: Hit) => {
  const emb = embedOf(hit);
  return isYtEmbed(emb) ? jsApiUrl(emb, location.origin, { mute: 1, controls: 0, disablekb: 1, fs: 0, iv_load_policy: 3, autoplay: 1 }) : "";
};

// ------------------------------------------------------------ a web video's details: views, likes, description, comments

interface DetState {
  info: "busy" | "done" | "error" | "ask";
  comments: "busy" | "done" | "error" | "none";
  d?: YtDetails;
  err?: string;
  /** the description shown whole */
  open?: boolean;
}
const detCache = new Map<string, DetState>();
let detEl: HTMLElement | null = null;

/** Details are for one video (not a playlist), and come from yt-dlp (the app). */
const hasDetails = (hit: Hit) => isTauri() && hit.id !== "yt:list" && hit.entries === undefined && !/[?&]list=/.test(hit.url.replace(/[?&]v=[\w-]+/, "")) && !!hit.viaYtdlp;

function detailsBlock(hit: Hit): HTMLElement | null {
  if (!hasDetails(hit)) return null;
  if (detEl?.dataset.key !== hit.url) {
    detEl = h("section", { class: "mp-wdet", "data-key": hit.url });
    if (!detCache.has(hit.url)) void loadDetails(hit, false);
  }
  fillDetails(hit);
  return detEl;
}

async function loadDetails(hit: Hit, asked: boolean) {
  const st: DetState = detCache.get(hit.url) ?? { info: "busy", comments: "none" };
  detCache.set(hit.url, st);
  // asked for nothing yet: no yt-dlp dialog opens by itself
  if (!asked && !(await getTools().catch(() => null))?.ytdlp) {
    st.info = "ask";
    return fillDetails(hit);
  }
  if (asked && !(await ensureYtdlp())) return;
  st.info = "busy";
  st.err = undefined;
  const yt = /youtu\.?be/i.test(hit.url);
  st.comments = yt ? "busy" : "none";
  fillDetails(hit);
  const info = api
    .grabYtdlpJson(ytDetailArgs(hit.url, false))
    .then((j) => {
      // the comments may have come first (with everything else)
      if (st.info !== "done") st.d = { ...parseYtDetails(JSON.parse(j)), comments: st.d?.comments };
      st.info = "done";
    })
    .catch((err) => {
      if (st.info !== "done") {
        st.info = "error";
        st.err = err instanceof Error ? err.message : String(err);
      }
    })
    .finally(() => fillDetails(hit));
  if (yt)
    void api
      .grabYtdlpJson(ytDetailArgs(hit.url, true))
      .then((j) => {
        const d = parseYtDetails(JSON.parse(j));
        st.d = st.d ? { ...st.d, comments: d.comments ?? [], commentCount: st.d.commentCount ?? d.commentCount } : d;
        st.info = "done";
        st.comments = "done";
      })
      .catch(() => (st.comments = "error"))
      .finally(() => fillDetails(hit));
  await info;
}

/** Goes to a time in the web player (a time in the description or a comment). */
function webSeek(t: number) {
  if (webVid) webVid.currentTime = t;
  else if (webYt) {
    webYt.seek(t);
    webYt.play();
  }
  (watchEl ?? webCol)?.scrollIntoView({ block: "start", behavior: "smooth" });
}

/** Text with its times (go there) and web addresses (open in the browser) as links. */
function richText(text: string): Node[] {
  return splitText(text).map((p) =>
    "time" in p
      ? h("a", { class: "mp-tlink", href: "#", onclick: (e: MouseEvent) => (e.preventDefault(), webSeek(p.time)) }, p.text)
      : "url" in p
        ? h("a", { class: "mp-ulink", href: p.url, title: p.url, onclick: (e: MouseEvent) => (e.preventDefault(), void api.openUrl(p.url).catch(() => {})) }, p.text)
        : document.createTextNode(p.text),
  );
}

function fillDetails(hit: Hit) {
  const el = detEl;
  if (!el || el.dataset.key !== hit.url) return;
  const st = detCache.get(hit.url);
  const lang = getLang();
  const n = (v: number | undefined) => (v === undefined ? "" : fmtCount(v, lang));
  if (!st || st.info === "ask") {
    el.replaceChildren(h("button", { class: "btn mp-wdet-ask", onclick: () => void loadDetails(hit, true) }, icon("comment", 14), tt("mp.detShow")));
    return;
  }
  if (st.info === "busy" && !st.d) {
    el.replaceChildren(h("div", { class: "mp-wdet-box skel" }, h("i", {}), h("i", {}), h("i", {})));
    return;
  }
  if (st.info === "error" && !st.d) {
    el.replaceChildren(h("div", { class: "mp-wdet-box err" }, h("p", {}, tt("mp.detFail")), st.err ? h("small", {}, st.err.slice(0, 300)) : null, h("button", { class: "btn btn-sm", onclick: () => void loadDetails(hit, true) }, icon("refresh", 13), tt("mp.detRetry"))));
    return;
  }
  const d = st.d!;
  const stats = [d.views !== undefined ? tt("mp.detViews", { n: n(d.views) }) : "", d.date ? fmtAgo(Date.parse(d.date) / 1000, lang) : ""].filter(Boolean).join(" · ");
  const desc = h("div", { class: `mp-wdet-desc${st.open ? " open" : ""}` }, ...richText(d.description || tt("mp.detNoDesc")));
  const box = h(
    "div",
    {
      class: `mp-wdet-box${st.open ? "" : " shut"}`,
      onclick: (e: MouseEvent) => {
        if (st.open || (e.target as HTMLElement).closest("a")) return;
        st.open = true;
        fillDetails(hit);
      },
    },
    h("div", { class: "mp-wdet-stats" }, h("b", {}, stats), d.likes !== undefined ? h("span", { class: "mp-wdet-like" }, icon("thumbsUp", 14), n(d.likes)) : null),
    desc,
    d.description.length > 160 || d.description.split("\n").length > 3
      ? h("button", { class: "mp-wdet-more", onclick: (e: MouseEvent) => (e.stopPropagation(), (st.open = !st.open), fillDetails(hit)) }, st.open ? tt("mp.detLess") : tt("mp.detMore"))
      : null,
  );
  const chan = d.channel ? h("div", { class: "mp-wdet-chan" }, h("span", { class: "mp-av" }, d.channel.slice(0, 1).toUpperCase()), h("div", {}, h("b", {}, d.channel), d.subs !== undefined ? h("small", {}, tt("mp.detSubs", { n: n(d.subs) })) : null)) : null;
  const parts: (HTMLElement | null)[] = [chan, box];
  if (st.comments !== "none") {
    const count = d.commentCount ?? d.comments?.length;
    parts.push(h("h3", { class: "mp-wdet-h" }, icon("comment", 16), count !== undefined ? tt("mp.detComments", { n: n(count) }) : tt("mp.detCommentsT")));
    if (st.comments === "busy") parts.push(h("div", { class: "mp-cmts" }, ...Array.from({ length: 4 }, () => h("div", { class: "mp-cmt skel" }, h("span", { class: "mp-av" }), h("div", {}, h("i", {}), h("i", {}))))));
    else if (st.comments === "error") parts.push(h("p", { class: "mp-wdet-note" }, tt("mp.detCmtFail")));
    else if (!d.comments?.length) parts.push(h("p", { class: "mp-wdet-note" }, tt("mp.detNoCmt")));
    else
      parts.push(
        h(
          "div",
          { class: "mp-cmts" },
          ...d.comments.map((c) =>
            h(
              "div",
              { class: "mp-cmt" },
              c.avatar ? h("img", { class: "mp-av", src: c.avatar, alt: "", loading: "lazy", referrerpolicy: "no-referrer", onerror: (e: Event) => (e.target as HTMLElement).replaceWith(h("span", { class: "mp-av" }, c.author.replace(/^@/, "").slice(0, 1).toUpperCase())) }) : h("span", { class: "mp-av" }, c.author.replace(/^@/, "").slice(0, 1).toUpperCase()),
              h(
                "div",
                { class: "mp-cmt-b" },
                c.pinned ? h("small", { class: "mp-cmt-pin" }, icon("pin", 11), tt("mp.detPinned")) : null,
                h("div", { class: "mp-cmt-h" }, h("b", { class: c.byOwner ? "own" : "" }, c.author), c.time ? h("small", {}, fmtAgo(c.time, lang)) : null),
                h("p", {}, ...richText(c.text)),
                h("div", { class: "mp-cmt-f" }, h("span", {}, icon("thumbsUp", 13), c.likes ? n(c.likes) : ""), c.hearted ? h("span", { class: "mp-cmt-heart", title: tt("mp.detHearted") }, icon("heart", 13)) : null),
              ),
            ),
          ),
        ),
      );
  }
  el.replaceChildren(...parts.filter((x): x is HTMLElement => !!x));
}

/** The plain address of the file from yt-dlp, played in an ordinary <video> (when the site's player does not show). */
async function watchVia(hit: Hit, b: HTMLButtonElement) {
  if (!(await ensureYtdlp())) return;
  b.disabled = true;
  b.lastChild!.textContent = tt("gb.streamWait");
  try {
    const u = streamUrlOf(JSON.parse(await api.grabYtdlpJson(ytStreamArgs(hit.url))));
    if (!u) throw new Error(tt("gb.noStream"));
    if (webWatch !== hit) return;
    webStream = u;
    renderWeb();
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), "error");
    b.disabled = false;
    b.lastChild!.textContent = tt("gb.stream");
  }
}

function playAllOrWatch() {
  if (view === "web") {
    const first = ytHits.find((x) => x.id === "yt:list") ?? ytHits[0];
    if (first) watch(first);
    return;
  }
  playList(rows.length ? rows : albums().flatMap((a) => a.tracks), 0);
}

// ------------------------------------------------------------ the look: style, colour, cards

function accentVars(el: HTMLElement) {
  const [a, hi] = ACCENTS[S.accent] ?? ACCENTS.red;
  const n = parseInt(a.slice(1), 16);
  el.style.setProperty("--blue", a);
  el.style.setProperty("--blue-hi", hi);
  el.style.setProperty("--blue-dim", `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, 0.18)`);
  // the Anime look's ink-mixed accent (--mg-v)
  el.style.setProperty("--mg-mix", `${inkMix()}%`);
}

/** How much of the accent goes into the Anime look's ink-mixed colour (the light amber and green take less). */
const inkMix = () => (S.accent === "amber" || S.accent === "green" ? 55 : 72);

function applyLook() {
  if (!root) return;
  // the desktop widget changes with it
  pushState();
  root.classList.toggle("yt", S.look !== "compact");
  root.classList.toggle("anime", S.look === "anime");
  root.classList.toggle("manga", S.look === "manga");
  accentVars(root);
  if (miniEl) {
    accentVars(miniEl);
    miniEl.classList.toggle("anime", S.look === "anime");
    miniEl.classList.toggle("manga", S.look === "manga");
  }
  fxSync();
  // the Anime look has a side panel of its own
  renderSide();
}

function lookMenu(e: MouseEvent) {
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  const set = (f: () => void) => () => {
    f();
    // the home page is the Anime look's
    if (S.look !== "manga" && (view === "home" || view === "recent" || view.startsWith("mix:"))) view = "all";
    save();
    applyLook();
    renderList();
    renderBar();
    pushState();
  };
  showMenu(r.right - 250, r.bottom + 4, [
    { label: tt("mp.lookYt"), checked: S.look === "yt", run: set(() => (S.look = "yt")) },
    {
      label: tt("mp.lookAnime"),
      checked: S.look === "anime",
      run: set(() => {
        S.look = "anime";
        // its own colours are pink, violet and cyan: the plain red gives way to pink
        if (S.accent === "red") S.accent = "pink";
      }),
    },
    {
      label: tt("mp.lookManga"),
      checked: S.look === "manga",
      run: set(() => {
        if (S.look !== "manga") {
          view = "home";
          homeEnter = true;
        }
        S.look = "manga";
        // ink and violet: the plain red gives way to violet
        if (S.accent === "red") S.accent = "violet";
      }),
    },
    { label: tt("mp.lookCompact"), checked: S.look === "compact", run: set(() => (S.look = "compact")) },
    { sep: true },
    { label: tt("mp.viewList"), checked: !S.grid, run: set(() => (S.grid = false)) },
    { label: tt("mp.viewGrid"), checked: S.grid, run: set(() => (S.grid = true)) },
    { label: tt("mp.hoverPlay"), checked: S.hoverPlay, run: set(() => (S.hoverPlay = !S.hoverPlay)) },
    { label: tt("mp.videoAuto"), checked: S.videoAuto, run: set(() => (S.videoAuto = !S.videoAuto)) },
    { label: tt("mp.fullOn"), checked: S.full, run: toggleFullPlayer },
    { sep: true },
    { label: tt("mp.accent"), disabled: true },
    { label: tt("mp.accent"), swatches: (Object.keys(ACCENTS) as Accent[]).map((a) => ({ color: ACCENTS[a][0], on: S.accent === a, run: set(() => (S.accent = a)) })) },
    { sep: true },
    { label: tt("mp.miniOn"), shortcut: "I", checked: S.mini, run: toggleMini },
    { label: tt("mp.miniAuto"), checked: S.miniAuto, run: set(() => (S.miniAuto = !S.miniAuto)) },
    { label: widgetOpen() ? tt("mp.widgetClose") : tt("mp.widgetOpen"), disabled: !isTauri(), run: toggleWidget },
    { sep: true },
    { label: tt("mv.menu"), disabled: !isTauri() || moving, run: () => void moveDownloads() },
  ]);
}

// ------------------------------------------------------------ the downloads moved to another folder

/** a move is on */
let moving = false;

/** Asks what to do with the downloads when another folder is picked: move them there, or only send new ones there. */
function askMove(from: string, to: string, n: number, bytes: number): Promise<"move" | "new" | null> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: "move" | "new" | null) => {
      if (done) return;
      done = true;
      d.close();
      resolve(v);
    };
    const body = h(
      "div",
      { class: "form mv-ask" },
      h("p", {}, tt("mv.ask", { n, size: fmtBytes(bytes) })),
      h("p", { class: "mv-path" }, h("small", {}, tt("mv.from")), h("code", {}, from)),
      h("p", { class: "mv-path" }, h("small", {}, tt("mv.to")), h("code", {}, to)),
      h("p", { class: "mv-note" }, tt("mv.note")),
    );
    const d = dialog(tt("mv.title"), body, [
      h("button", { class: "btn", onclick: () => finish(null) }, tt("dlg.cancel")),
      h("button", { class: "btn", title: tt("mv.onlyNewTip"), onclick: () => finish("new") }, tt("mv.onlyNew")),
      h("button", { class: "btn primary", onclick: () => finish("move") }, icon("folder", 14), tt("mv.go")),
    ], () => finish(null));
  });
}

/** The download folder changed: another one picked, and what was downloaded moved there with it (its subfolders
 *  kept), with everything that knows those files by path — playlists, history, durations, cuts, tags. */
async function moveDownloads() {
  if (!isTauri() || moving) return;
  const from = await musicDir();
  const to = await open({ directory: true, multiple: false, title: tt("mv.pick"), defaultPath: from || undefined });
  if (typeof to !== "string" || !to || (from && pathKey(to) === pathKey(from))) return;
  const size = from ? await api.grabDirSize(from).catch(() => ({ files: 0, bytes: 0 })) : { files: 0, bytes: 0 };
  if (!size.files) {
    S.dlDir = to;
    save();
    toast(tt("mv.noFiles", { dir: to }));
    return;
  }
  if (inDir(to, from)) return toast(tt("mv.inside"), "error");
  const how = await askMove(from, to, size.files, size.bytes);
  if (!how) return;
  if (how === "new") {
    S.dlDir = to;
    save();
    toast(tt("mv.newOnly", { dir: to }));
    return;
  }
  // a download still writing there would end in the old folder
  if (Q.jobs.some((j) => (j.state === "queued" || j.state === "running" || j.state === "paused") && inDir(j.dir, from))) return toast(tt("mv.busy"), "error");
  await runMove(from, to, size.files, size.bytes);
}

async function runMove(from: string, to: string, files: number, bytes: number) {
  moving = true;
  // the playing file (and a card's preview) let go of, so it can be moved; it goes on from the same place after
  hoverStop();
  const cur = queue.current();
  const held = cur && inDir(cur, from) ? { path: cur, time: audio.currentTime, playing: !audio.paused } : null;
  if (held)
    for (const el of els) {
      el.pause();
      el.removeAttribute("src");
      el.load();
    }
  const bar = h("progress", { class: "mv-bar", max: 1, value: 0 }) as HTMLProgressElement;
  const line = h("p", { class: "mv-line" }, tt("mv.progress", { done: 0, total: files, bytes: "0", all: fmtBytes(bytes) }));
  const file = h("p", { class: "mv-file" }, "");
  const stop = h("button", { class: "btn", onclick: () => void api.grabMoveStop() }, tt("mv.stop")) as HTMLButtonElement;
  const d = dialog(tt("mv.title"), h("div", { class: "form mv-run" }, h("p", { class: "mv-path" }, h("small", {}, tt("mv.to")), h("code", {}, to)), bar, line, file), [stop], () => void api.grabMoveStop());
  const off = await onEvent<MoveProgress>("move-progress", (p) => {
    bar.value = p.totalBytes ? p.bytes / p.totalBytes : p.total ? p.done / p.total : 0;
    line.textContent = tt("mv.progress", { done: p.done, total: p.total, bytes: fmtBytes(p.bytes) || "0", all: fmtBytes(p.totalBytes) });
    file.textContent = p.file;
  });
  try {
    const res = await api.grabMoveDir(from, to);
    const m = moveMap(res.moved);
    const whole = !res.failed.length && !res.stopped;
    applyMove(m, from, to, whole);
    if (whole && !res.kept.length) toast(tt("mv.done", { n: res.moved.length, size: fmtBytes(bytes), dir: to }));
    else if (res.kept.length) toast(tt("mv.kept", { n: res.kept.length, dir: from }), "error");
    else toast(tt("mv.partial", { n: res.moved.length, total: files, dir: from, err: res.error ? ` (${res.error})` : "" }), "error");
  } catch (e) {
    S.dlDir = S.dlDir || from;
    toast(tt("mv.failed", { err: String(e) }), "error");
  } finally {
    off();
    d.close();
    moving = false;
    // the track that was playing, from its new place
    if (held) {
      const now = queue.current() ?? held.path;
      audio.src = srcOf(now);
      audio.currentTime = held.time;
      if (held.playing) void audio.play().catch(() => {});
      renderBar();
    }
    await rescan();
  }
}

/** Everything kept by path follows the moved files (and goes to settings.json with the rest, for the other builds). */
function applyMove(m: Map<string, string>, from: string, to: string, whole: boolean) {
  const to1 = (p: string) => movedTo(m, p);
  S = remapSaved(S, m, from, to, whole);
  save();
  const dur = remapKeys(durations, m);
  for (const k of Object.keys(durations)) delete durations[k];
  Object.assign(durations, dur);
  const h2 = remapHistory(hist, m);
  hist.n = h2.n;
  hist.t = h2.t;
  hist.recent = h2.recent;
  rekeyCuts(to1);
  void rekeyTags(to1);
  queue.items = queue.items.map(to1);
  try {
    localStorage.setItem(DUR_KEY, JSON.stringify(durations));
    localStorage.setItem(HIST_KEY, JSON.stringify(hist));
    localStorage.setItem(RECS_IDS_KEY, JSON.stringify(remapKeys(readJson<Record<string, string>>(RECS_IDS_KEY, {}), m)));
    // written at once (not 300 ms later): another build reads it when it starts
    localStorage.setItem(KEY, JSON.stringify(S));
  } catch {
    /* not kept */
  }
  if (recSrc) recSrc.paths = recSrc.paths.map(to1);
  for (const [k, v] of [...blobUrls]) if (m.has(pathKey(k))) blobUrls.set(to1(k), v);
}

function albumMenu(e: MouseEvent, a: Album) {
  const paths = a.tracks.map((t) => t.path);
  showMenu(e.clientX, e.clientY, [
    { label: tt("mp.play"), run: () => playList(a.tracks, 0) },
    { label: tt("mp.addQueue"), run: () => (paths.forEach((p) => queue.enqueue(p)), renderSide()) },
    {
      label: tt("mp.addToPlaylist"),
      sub: () => [
        ...S.playlists.map((p) => ({ label: p.name, run: () => addToPlaylist(p, paths) })),
        ...(S.playlists.length ? [{ sep: true }] : []),
        { label: tt("mp.newPlaylist"), run: () => void askNewPlaylist(paths) },
      ],
    },
    likeItem(paths, a.title, false),
    { sep: true },
    { label: tt("gb.toProject"), disabled: !isTauri(), run: () => void toProject(paths, false) },
    { label: tt("gb.toTimeline"), disabled: !isTauri(), run: () => void toProject(paths, true) },
  ]);
}

function renderAlbums() {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const list = albums().filter((a) => words.every((w) => `${a.title} ${a.artist}`.toLowerCase().includes(w)));
  if (!list.length) {
    albumsEl.replaceChildren(h("div", { class: "mp-empty" }, icon("disc", 28), h("p", {}, tracks.size ? tt("mp.emptyView") : tt("mp.emptyLib"))));
    return;
  }
  albumsEl.replaceChildren(
    ...list.map((a) => {
      const art = coverUrl(a.art);
      return h(
        "div",
        {
          class: "mp-album",
          tabindex: 0,
          title: `${a.title}${a.artist ? ` — ${a.artist}` : ""}`,
          onclick: () => go(`album:${a.key}`),
          ondblclick: () => playList(a.tracks, 0),
          onkeydown: (e: KeyboardEvent) => {
            if (e.key === "Enter") {
              e.stopPropagation();
              go(`album:${a.key}`);
            }
          },
          oncontextmenu: (e: MouseEvent) => {
            e.preventDefault();
            albumMenu(e, a);
          },
        },
        h(
          "div",
          { class: "mp-cover" },
          art ? h("img", { src: art, alt: "", draggable: false }) : icon("disc", 34),
          h(
            "button",
            {
              class: "mp-cover-play",
              title: tt("mp.play"),
              "aria-label": tt("mp.play"),
              onclick: (e: MouseEvent) => {
                e.stopPropagation();
                playList(a.tracks, 0);
              },
            },
            icon("play", 16),
          ),
        ),
        h("b", {}, a.title),
        h("small", {}, [a.artist || tt("mp.various"), a.year ? String(a.year) : "", tt("mp.tracks", { n: a.tracks.length })].filter(Boolean).join(" · ")),
      );
    }),
  );
}

/** Only the rows in sight are made (a library can have tens of thousands). */
function drawRows() {
  if (view === "home") return markHome();
  if (cardsOn()) return markCards();
  if (!rows.length || view === "albums" || view === "web") return;
  const top = listEl.scrollTop;
  const first = Math.max(0, Math.floor(top / rowH()) - 8);
  const last = Math.min(rows.length, Math.ceil((top + listEl.clientHeight) / rowH()) + 8);
  const cur = queue.current();
  const inAlbum = view.startsWith("album:");
  const yt = S.look !== "compact";
  const moves = canReorder();
  const out: HTMLElement[] = [];
  const ixs: number[] = [];
  for (let i = first; i < last; i++) ixs.push(i);
  // the row being dragged stays, scrolled out of sight or not
  if (rowDrag && (rowDrag.from < first || rowDrag.from >= last)) ixs.push(rowDrag.from);
  for (const i of ixs) {
    const tr = rows[i];
    const playing = tr.path === cur;
    const num = playing ? eqBars() : String(inAlbum && tr.trackNo ? tr.trackNo : i + 1);
    out.push(
      h(
        "div",
        {
          class: `mp-row${i === selected ? " sel" : ""}${playing ? " now" : ""}${rowDrag?.from === i ? " drag" : ""}`,
          style: `top:${rowTop(i)}px`,
          "data-i": i,
          title: tr.path,
        },
        h("span", { class: "n" }, moves ? h("span", { class: "mp-num" }, num) : num, moves ? h("span", { class: "mp-grip", title: tt("mp.dragTip") }, icon("grip", 15)) : null),
        yt ? trackPic(tr, "mp-rowpic") : null,
        h("span", { class: "ti" }, isVideo(tr.path) ? h("i", { class: "mp-vtag", title: tt("mp.isVideo") }, icon("film", 12)) : null, cutsOf(tr.path).length ? h("i", { class: "mp-vtag", title: tt("mp.hasCuts") }, icon("razor", 12)) : null, h("b", {}, tr.title), tr.artist ? h("small", {}, tr.artist) : null),
        h("span", { class: "fo" }, tr.album || baseName(tr.folder)),
        h("span", { class: "du" }, tr.duration ? fmtTime(tr.duration) : ""),
        h("button", { class: "mp-more ibtn ibtn-sm", title: tt("mp.more"), "aria-label": tt("mp.more"), "data-more": "1" }, icon("more", 15)),
      ),
    );
  }
  listInner.replaceChildren(...out);
}

function rowMenu(e: MouseEvent, i: number) {
  const tr = rows[i];
  const inPl = view.startsWith("pl:") ? playlist(view.slice(3)) : undefined;
  const items: MenuItem[] = [
    { label: tt("mp.play"), run: () => (view === "queue" ? (queue.jump(tr.path), void playPath(tr.path)) : playList(rows, i)) },
    { label: tt("mp.playNext"), run: () => (queue.playNext(tr.path), renderSide()) },
    { label: tt("mp.addQueue"), run: () => (queue.enqueue(tr.path), renderSide()) },
    {
      label: tt("mp.addToPlaylist"),
      sub: () => [
        ...S.playlists.map((p) => ({ label: p.name, run: () => addToPlaylist(p, [tr.path]) })),
        ...(S.playlists.length ? [{ sep: true }] : []),
        { label: tt("mp.newPlaylist"), run: () => void askNewPlaylist([tr.path]) },
      ],
    },
    likeItem([tr.path], tr.title || baseName(tr.path), true),
    { label: tt("mp.trim"), run: () => trimTrack(tr.path) },
  ];
  if (tr.album && !view.startsWith("album:")) {
    const a = albums().find((x) => x.tracks.includes(tr));
    if (a) items.push({ label: tt("mp.goAlbum"), run: () => go(`album:${a.key}`) });
  }
  if (inPl)
    items.push({
      label: tt("mp.removeFromPlaylist"),
      run: () => {
        inPl.paths = inPl.paths.filter((p) => p !== tr.path);
        save();
        renderSide();
        renderList();
      },
    });
  if (view === "queue") items.push({ label: tt("mp.removeFromQueue"), run: () => (queue.remove(tr.path), renderSide(), renderList()) });
  if (isTauri() && !blobUrls.has(tr.path))
    items.push(
      { sep: true },
      { label: tt("gb.toProject"), run: () => void toProject([tr.path], false) },
      { label: tt("gb.toTimeline"), run: () => void toProject([tr.path], true) },
      { label: tt("gb.showInFolder"), run: () => void api.reveal(tr.path).catch(() => {}) },
    );
  showMenu(e.clientX, e.clientY, items);
}

let seekDrag = false;

function renderBar() {
  if (!barEl) return;
  const qn = sideEl?.querySelectorAll(".mp-nav-n")[1];
  if (qn) qn.textContent = String(queue.order.length);
  const web = webPlaying() ? webWatch : null;
  const cur = web ? null : queue.current();
  const tr = cur ? trackOf(cur) : null;
  nowTitle.textContent = web?.title ?? tr?.title ?? tt("mp.nothing");
  nowArtist.textContent = web ? (web.author ?? "") : [tr?.artist, tr?.album].filter(Boolean).join(" — ") || (tr ? baseName(tr.folder) : "");
  const art = web ? (web.thumb ?? "") : coverUrl(tr?.art);
  const shownArt = artPic.querySelector("img")?.getAttribute("src");
  // only the picture's own box: the video box beside it must not leave the page (that would pause it)
  if (art !== shownArt) artPic.replaceChildren(art ? h("img", { src: art, alt: "", draggable: false }) : icon("disc", 22));
  stageBtn.classList.toggle("on", S.stage);
  trimBtn.disabled = !cur;
  trimBtn.classList.toggle("on", !!cur && cutsOf(cur).length > 0);
  rateBtn.textContent = rateText(S.rate);
  rateBtn.classList.toggle("on", S.rate !== 1);
  rateBtn.title = rateBtn.ariaLabel = tt("mp.rateTip", { rate: rateText(S.rate) });
  const paused = web ? !webOn() : audio.paused;
  playBtn.replaceChildren(icon(paused ? "play" : "pause", 18));
  playBtn.title = playBtn.ariaLabel = paused ? tt("mp.playKey") : tt("mp.pauseKey");
  shufBtn.classList.toggle("on", S.shuffle);
  repBtn.classList.toggle("on", S.repeat !== "off");
  repBtn.replaceChildren(icon(S.repeat === "one" ? "repeatOne" : "repeat", 16));
  repBtn.title = tt(`mp.repeat.${S.repeat}`);
  durTime.textContent = fmtTime(web ? webDur() : audio.duration || tr?.duration || 0);
  if (!seekDrag) curTime.textContent = fmtTime(web ? webT() : audio.currentTime);
  if (web && !seekDrag) seek.value = String(webDur() ? (webT() / webDur()) * 1000 : 0);
  volIn.value = String(Math.round((S.muted ? 0 : S.volume) * 100));
  muteBtn.replaceChildren(icon(S.muted || S.volume === 0 ? "mute" : "volume", 16));
  soundBtn.classList.toggle("on", S.eq.on || S.xfade > 0);
  lyrBtn.classList.toggle("on", S.lyricsOn);
  miniBtn.classList.toggle("on", S.mini);
  root?.classList.toggle("playing", !!queue.current() && !audio.paused);
  widgetBtn.classList.toggle("on", widgetOpen());
  widgetBtn.title = widgetBtn.ariaLabel = widgetOpen() ? tt("mp.widgetClose") : tt("mp.widgetTip");
  drawWave();
  drawRows();
  renderStage();
  renderMini();
  pushState();
}

function buildBar(): HTMLElement {
  artPic = h("span", { class: "mp-art-pic" }, icon("disc", 22));
  artEl = h("span", { class: "mp-art", title: tt("mp.stage"), onclick: () => setStage(!S.stage) }, artPic);
  stageBtn = iconButton("film", tt("mp.stage"), () => setStage(!S.stage));
  trimBtn = iconButton("razor", tt("mp.trimKey"), () => trimTrack(queue.current()));
  miniBtn = iconButton("pip", tt("mp.miniTip"), toggleMini);
  widgetBtn = iconButton("widget", tt("mp.widgetTip"), toggleWidget);
  rateBtn = h("button", { class: "mp-rate", onclick: rateMenu, ondblclick: () => (closeMenu(), setRate(1)) }) as HTMLButtonElement;
  rateBtn.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      setRate(S.rate + (e.deltaY < 0 ? 0.05 : -0.05));
    },
    { passive: false },
  );
  nowTitle = h("b", {});
  nowArtist = h("small", {});
  playBtn = h("button", { class: "mp-play", onclick: togglePlay }) as HTMLButtonElement;
  shufBtn = iconButton("shuffle", tt("mp.shuffle"), () => setShuffle(!S.shuffle));
  repBtn = iconButton("repeat", "", cycleRepeat);
  seek = h("input", { type: "range", class: "mp-seek", min: 0, max: 1000, value: 0, "aria-label": tt("mp.seek") }) as HTMLInputElement;
  // dragging over a video, the picture follows (one seek a frame at most), so it shows where the drag is;
  // a track with no picture moves on letting go, so the sound does not stutter
  let scrubFrame = 0;
  seek.addEventListener("input", () => {
    seekDrag = true;
    curTime.textContent = fmtTime((Number(seek.value) / 1000) * ((webPlaying() ? webDur() : audio.duration) || 0));
    drawWave();
    if (!webPlaying() && audio.videoWidth > 0 && audio.duration && !scrubFrame)
      scrubFrame = requestAnimationFrame(() => {
        scrubFrame = 0;
        if (seekDrag) audio.currentTime = (Number(seek.value) / 1000) * audio.duration;
      });
  });
  seek.addEventListener("change", () => {
    if (webPlaying()) {
      const d = webDur();
      if (d) webSeekTo((Number(seek.value) / 1000) * d);
    } else if (audio.duration) audio.currentTime = (Number(seek.value) / 1000) * audio.duration;
    seekDrag = false;
    drawWave();
  });
  waveCv = h("canvas", { class: "mp-wave", "aria-hidden": "true" }) as HTMLCanvasElement;
  seekBox = h("div", { class: "mp-seekbox wave flat" }, waveCv, seek);
  new ResizeObserver(() => drawWave()).observe(seekBox);
  curTime = h("span", { class: "mp-time" }, "0:00");
  durTime = h("span", { class: "mp-time" }, "0:00");
  volIn = h("input", { type: "range", class: "mp-vol", min: 0, max: 100, "aria-label": tt("mp.volume"), oninput: () => setVolume(Number(volIn.value) / 100) }) as HTMLInputElement;
  muteBtn = iconButton("volume", tt("mp.mute"), () => setMuted(!S.muted));
  lyrBtn = iconButton("captions", tt("mp.lyrics"), () => toggleLyrics());
  soundBtn = iconButton("sliders", tt("mp.sound"), openSound);
  barEl = h(
    "footer",
    { class: "mp-bar" },
    h("div", { class: "mp-now" }, artEl, h("div", { class: "mp-now-t" }, nowTitle, nowArtist)),
    h(
      "div",
      { class: "mp-ctl" },
      h("div", { class: "mp-btns" }, shufBtn, iconButton("skipBack", tt("mp.prev"), prev, "ibtn-lg"), playBtn, iconButton("skipForward", tt("mp.next"), next, "ibtn-lg"), repBtn),
      h("div", { class: "mp-seekrow" }, curTime, seekBox, durTime),
    ),
    h(
      "div",
      { class: "mp-volbox" },
      rateBtn,
      h("span", { class: "mp-where", role: "group", "aria-label": tt("mp.whereVideo") }, stageBtn, miniBtn),
      widgetBtn,
      trimBtn,
      lyrBtn,
      soundBtn,
      muteBtn,
      volIn,
    ),
  );
  renderBar();
  return barEl;
}

// ------------------------------------------------------------ the stage: the playing video, or the cover large

function buildStage(): HTMLElement {
  vidBox = h("div", { class: "mp-vid" }, ...els);
  vidBox.addEventListener("click", (e) => {
    // in the bar the click opens the stage (the picture's own handler); on the stage it plays or pauses
    if (vidBox.parentElement !== stageBody) return;
    e.stopPropagation();
    togglePlay();
  });
  vidBox.addEventListener("dblclick", () => vidBox.parentElement === stageBody && toggleFull());
  stageArt = h("div", { class: "mp-stage-art", onclick: togglePlay });
  stageBody = h("div", { class: "mp-stage-body" }, stageArt);
  stageTitle = h("b", {});
  stageSub = h("small", {});
  fullBtn = iconButton("expand", "", toggleFullPlayer, "ibtn-sm");
  sqBtn = iconButton("listView", tt("mp.stageList"), () => {
    S.stageList = !S.stageList;
    save();
    renderStage();
  }, "ibtn-sm");
  sqHead = h("div", { class: "mp-wpanel-t" });
  sqList = h("div", { class: "mp-wpanel-list" });
  sqPanel = h("aside", { class: "mp-wpanel mp-squeue" }, h("header", { class: "mp-wpanel-head" }, sqHead), sqList);
  stageEl = h(
    "div",
    { class: "mp-stage" },
    h(
      "header",
      { class: "mp-stage-head" },
      iconButton("left", tt("mp.toList"), () => setStage(false), "ibtn-sm"),
      h("div", { class: "mp-stage-t" }, stageTitle, stageSub),
      h("span", { class: "grow" }),
      sqBtn,
      fullBtn,
      iconButton("fit", tt("mp.fullscreen"), toggleFull, "ibtn-sm"),
    ),
    h("div", { class: "mp-stage-wrap" }, stageBody, sqPanel),
  );
  return stageEl;
}

/** The full player: the stage over the whole Player, the side panel away (the list of what plays stays beside it). */
function toggleFullPlayer() {
  S.full = !S.full;
  save();
  if (S.full && !S.stage) setStage(true);
  else renderStage();
}

/** The list beside the stage: the queue in play order, the playing one marked and kept in sight. */
function renderStageQueue() {
  if (!S.stage) return;
  const key = `${queue.order.length}|${queue.order.slice(0, 40).join(",")}|${queue.items[0]}|${queue.items[queue.items.length - 1]}|${queueSrc}`;
  if (key !== sqKey) {
    sqKey = key;
    sqNow = -1;
    const paths = queue.order.map((i) => queue.items[i]);
    const list = paths.map(trackOf);
    // the length of it all, once every length is known (a part of it would mislead)
    const total = list.every((t) => t.duration) ? list.reduce((a, t) => a + (t.duration ?? 0), 0) : 0;
    sqHead.replaceChildren(h("b", {}, queueSrc || tt("mp.queue")), h("small", {}, [tt("mp.tracks", { n: paths.length }), total ? fmtTime(total) : ""].filter(Boolean).join(" · ")));
    sqList.replaceChildren(
      ...list.map((tr, k) =>
        h(
          "div",
          {
            class: "mp-wrow",
            title: [tr.title, tr.artist].filter(Boolean).join(" — "),
            onclick: () => {
              queue.pos = k;
              void playPath(queue.current());
            },
          },
          h("span", { class: "n" }, String(k + 1)),
          trackPic(tr, "mp-rowpic"),
          h("span", { class: "ti" }, h("b", {}, tr.title || baseName(tr.path)), h("small", {}, [tr.artist, tr.album].filter(Boolean).join(" — "))),
        ),
      ),
    );
    if (!paths.length) sqList.replaceChildren(h("p", { class: "mp-web-note" }, tt("mp.queueEmpty")));
  }
  if (sqNow === queue.pos) return;
  const L = sqList;
  const old = L.children[sqNow] as HTMLElement | undefined;
  if (old?.classList.contains("now")) {
    old.classList.remove("now");
    old.querySelector(".n")?.replaceChildren(String(sqNow + 1));
  }
  sqNow = queue.pos;
  const r = L.children[sqNow] as HTMLElement | undefined;
  if (!r?.classList.contains("mp-wrow")) return;
  r.classList.add("now");
  r.querySelector(".n")?.replaceChildren(icon("play", 12));
  if (r.offsetTop < L.scrollTop || r.offsetTop + r.offsetHeight > L.scrollTop + L.clientHeight) L.scrollTop = Math.max(0, r.offsetTop - L.clientHeight / 3);
}

function setStage(on: boolean) {
  if (S.stage === on) return;
  S.stage = on;
  // one or the other: the stage closes the small player
  if (on) {
    S.mini = false;
    miniAway = false;
  }
  save();
  if (!on && document.fullscreenElement === stageBody) void document.exitFullscreen().catch(() => {});
  renderBar();
  if (!on) drawRows();
}

function toggleFull() {
  if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
  else void stageBody.requestFullscreen().catch(() => {});
}

function renderStage() {
  if (!root || !vidBox) return;
  const cur = queue.current();
  const tr = cur ? trackOf(cur) : null;
  root.classList.toggle("stage", S.stage);
  root.classList.toggle("full", S.stage && S.full);
  // a picture to show: the element knows once the file's header is read
  root.classList.toggle("vid", !!cur && !!audio.getAttribute("src") && audio.videoWidth > 0);
  // the small player when it is up (with its picture on); else the stage; else the bar's picture
  const at = miniEl && miniShown() && S.miniVideo ? miniPic : S.stage ? stageBody : artEl;
  if (vidBox.parentElement !== at) at.append(vidBox);
  if (!S.stage) return;
  stageTitle.textContent = tr?.title ?? tt("mp.nothing");
  stageSub.textContent = [tr?.artist, tr?.album].filter(Boolean).join(" — ");
  fullBtn.replaceChildren(icon(S.full ? "pinch" : "expand", 16));
  fullBtn.title = fullBtn.ariaLabel = S.full ? tt("mp.fullOff") : tt("mp.fullOn");
  fullBtn.classList.toggle("on", S.full);
  sqBtn.classList.toggle("on", S.stageList);
  sqPanel.hidden = !S.stageList;
  if (S.stageList) renderStageQueue();
  const art = coverUrl(tr?.art) ?? "";
  if (stageArt.dataset.src !== art) {
    stageArt.dataset.src = art;
    stageArt.replaceChildren(
      ...(art
        ? [h("img", { class: "mp-stage-bg", src: art, alt: "", draggable: false }), h("img", { class: "mp-stage-cover", src: art, alt: "", draggable: false })]
        : [h("span", { class: "mp-stage-cover none" }, icon("disc", 72))]),
    );
  }
}

export function buildMusic(): HTMLElement {
  // the Anime look opens on its home page
  if (S.look === "manga") view = "home";
  sideEl = h("nav", { class: "mp-side", "aria-label": tt("mp.library") });
  ytBox = buildYtBox();
  headTitle = h("h2", {});
  headCount = h("span", { class: "mp-count" });
  const search = h("input", { class: "inp mp-search", type: "search", placeholder: tt("mp.search"), spellcheck: false }) as HTMLInputElement;
  searchEl = search;
  search.addEventListener("input", () => {
    query = search.value;
    selected = -1;
    renderList();
  });
  search.addEventListener("keydown", (e) => e.stopPropagation());
  const sort = select(
    [
      ["title", tt("mp.sort.title")],
      ["artist", tt("mp.sort.artist")],
      ["album", tt("mp.sort.album")],
      ["added", tt("mp.sort.added")],
      ["folder", tt("mp.sort.folder")],
    ],
    S.sort,
    (v) => {
      S.sort = v as SortBy;
      save();
      renderList();
    },
  );
  sort.classList.add("sel-sm");
  sortEl = sort;
  heroArt = h("div", { class: "mp-hero-art" });
  heroBg = h("div", { class: "mp-hero-bg", "aria-hidden": "true" });
  playAllBtn = h("button", { class: "btn btn-sm mp-pill primary", onclick: playAllOrWatch }, icon("play", 13), tt("mp.playAll")) as HTMLButtonElement;
  dlAllBtn = h("button", { class: "btn btn-sm mp-pill", hidden: true, "aria-haspopup": "menu", onclick: (e: MouseEvent) => void downloadAllWeb(e) }, icon("download", 13), tt("mp.dlAll", { fmt: "" })) as HTMLButtonElement;
  likeBtn = h(
    "button",
    { class: "btn btn-sm mp-pill", hidden: true, title: tt("rc.likeTip"), onclick: () => void openLike({ one: false, paths: rows.map((t) => t.path), name: headTitle.textContent ?? "" }) },
    icon("sparkle", 13),
    tt("rc.likeList"),
  ) as HTMLButtonElement;
  syncBtn = h(
    "button",
    {
      class: "btn btn-sm mp-pill",
      hidden: true,
      onclick: () => {
        const p = view.startsWith("pl:") ? playlist(view.slice(3)) : undefined;
        if (p) void updatePlaylist(p);
      },
    },
    icon("refresh", 13),
    tt("mp.plSync"),
  ) as HTMLButtonElement;
  viewBtn = iconButton("layoutGrid", tt("mp.viewGrid"), () => {
    S.grid = !S.grid;
    save();
    renderList();
  });
  const lookBtn = iconButton("palette", tt("mp.lookTip"), (e) => lookMenu(e));
  shufAllBtn = h(
      "button",
      {
        class: "btn btn-sm mp-pill",
        onclick: () => {
          const list = rows.length ? rows : albums().flatMap((a) => a.tracks);
          if (!list.length) return;
          S.shuffle = true;
          queue.shuffle = true;
          save();
          playList(list, Math.floor(Math.random() * list.length));
        },
      },
      icon("shuffle", 13),
      tt("mp.shuffleAll"),
    ) as HTMLButtonElement;
  const head = h(
    "header",
    { class: "mp-head" },
    heroBg,
    heroArt,
    h("div", { class: "mp-head-t" }, h("div", { class: "mp-head-tt" }, headTitle, headCount), h("div", { class: "mp-head-btns" }, playAllBtn, shufAllBtn, dlAllBtn, likeBtn, syncBtn)),
    h("span", { class: "grow" }),
    h("div", { class: "mp-tools" }, search, sort, viewBtn, lookBtn),
  );
  listInner = h("div", { class: "mp-list-in" });
  listEl = h("div", { class: "mp-list", tabindex: 0 }, listInner);
  listEl.addEventListener("scroll", () => drawRows(), { passive: true });
  albumsEl = h("div", { class: "mp-albums", hidden: true });
  const rowAt = (e: Event) => {
    const r = (e.target as HTMLElement).closest(".mp-row") as HTMLElement | null;
    return r ? Number(r.dataset.i) : -1;
  };
  listEl.addEventListener("pointerdown", rowPointerDown);
  listEl.addEventListener("click", (e) => {
    const i = rowAt(e);
    if (i < 0 || performance.now() - dragEndAt < 250) return;
    const more = (e.target as HTMLElement).closest("[data-more]");
    if (more) {
      const r = more.getBoundingClientRect();
      selected = i;
      drawRows();
      return rowMenu(new MouseEvent("contextmenu", { clientX: r.left, clientY: r.bottom }), i);
    }
    selected = i;
    // only the class: rows made anew under the pointer would lose the double click
    for (const r of listInner.querySelectorAll<HTMLElement>(".mp-row")) r.classList.toggle("sel", Number(r.dataset.i) === i);
  });
  listEl.addEventListener("dblclick", (e) => {
    const i = rowAt(e);
    if (i < 0) return;
    if (view === "queue") {
      queue.jump(rows[i].path);
      void playPath(rows[i].path);
    } else playList(rows, i);
  });
  listEl.addEventListener("contextmenu", (e) => {
    const i = rowAt(e);
    if (i < 0) return;
    e.preventDefault();
    selected = i;
    drawRows();
    rowMenu(e, i);
  });
  new ResizeObserver(() => drawRows()).observe(listEl);
  colsEl = h("div", { class: "mp-cols" }, h("span", {}, "#"), h("span", {}, tt("mp.col.title")), h("span", {}, tt("mp.col.album")), h("span", {}, tt("mp.col.time")));
  hintEl = h("div", { class: "mp-hint", role: "status", hidden: true });
  cardsEl = h("div", { class: "mp-cards mp-scroll", hidden: true });
  const cardAt = (e: Event) => {
    const c = (e.target as HTMLElement).closest(".mp-card") as HTMLElement | null;
    return c ? Number(c.dataset.i) : -1;
  };
  cardsEl.addEventListener("click", (e) => {
    const i = cardAt(e);
    if (i < 0) return;
    selected = i;
    const more = (e.target as HTMLElement).closest("[data-more]");
    if (more) {
      const r = more.getBoundingClientRect();
      return rowMenu(new MouseEvent("contextmenu", { clientX: r.left, clientY: r.bottom }), i);
    }
    hoverStop();
    if (view === "queue") {
      queue.jump(rows[i].path);
      void playPath(rows[i].path);
    } else playList(rows, i);
  });
  cardsEl.addEventListener("contextmenu", (e) => {
    const i = cardAt(e);
    if (i < 0) return;
    e.preventDefault();
    selected = i;
    rowMenu(e, i);
  });
  cardsEl.addEventListener(
    "scroll",
    () => {
      if (cardsShown < rows.length && cardsEl.scrollTop + cardsEl.clientHeight > cardsEl.scrollHeight - 600) renderCards(false);
    },
    { passive: true },
  );
  webEl = h("div", { class: "mp-web mp-scroll", hidden: true });
  webEl.addEventListener("scroll", () => !webWatch && nearEnd(webEl), { passive: true });
  homeEl = h("div", { class: "mp-home mp-scroll", hidden: true });
  const main = h("div", { class: "mp-main" }, duoDefs(), hintEl, head, colsEl, listEl, cardsEl, albumsEl, webEl, homeEl, buildStage());
  lyrEl = h("aside", { class: "mp-lyr", "aria-label": tt("mp.lyrics") });
  fxEl = h("canvas", { class: "mp-fx", "aria-hidden": "true" }) as HTMLCanvasElement;
  root = h("section", { class: "mp", hidden: true, "aria-label": tt("ws.music") }, fxEl, sideEl, main, lyrEl, buildBar());
  buildMini();
  applyLook();
  renderSide();
  renderList();
  renderLyrics();
  renderStage();
  // music to the microphone left on: the music goes there again
  void micRefresh();
  return root;
}

export function showMusic(v: boolean) {
  if (!root || shown === v) return;
  shown = v;
  root.hidden = !v;
  fxSync();
  // leaving the Player while a track plays: the small player takes over (back in the Player it goes)
  miniAway = !v && S.miniAuto && !!queue.current() && !audio.paused;
  hoverStop();
  if (!v) closeSound();
  if (!v) renderBar();
  if (v) {
    if (!started) {
      started = true;
      void rescan();
    }
    renderSide();
    renderList();
    renderBar();
    renderYtJobs();
  }
}
let started = false;

/** Keys while the tab is shown: Space plays or pauses, ←/→ seek 5 s, Ctrl+←/→ the track before or after,
 *  Enter plays the selected track, ↑/↓ move the selection, L shows the lyrics, T trims the playing track,
 *  Shift+. / Shift+, play faster or slower, I opens or closes the small player, W the desktop widget. */
export function musicKey(e: KeyboardEvent) {
  if (e.key === " ") {
    togglePlay();
    e.preventDefault();
  } else if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
    const d = e.key === "ArrowRight" ? 1 : -1;
    if (e.ctrlKey) {
      if (d > 0) next();
      else prev();
    } else if (audio.duration) audio.currentTime = Math.max(0, Math.min(audio.duration, audio.currentTime + d * 5));
    e.preventDefault();
  } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && rows.length) {
    selected = Math.max(0, Math.min(rows.length - 1, selected + (e.key === "ArrowDown" ? 1 : -1)));
    const y = selected * rowH();
    if (y < listEl.scrollTop) listEl.scrollTop = y;
    else if (y + rowH() > listEl.scrollTop + listEl.clientHeight) listEl.scrollTop = y + rowH() - listEl.clientHeight;
    drawRows();
    e.preventDefault();
  } else if (e.key === "Enter" && selected >= 0) {
    playList(rows, selected);
    e.preventDefault();
  } else if ((e.key === "l" || e.key === "L") && !e.ctrlKey && !e.altKey && !e.metaKey) {
    toggleLyrics();
    e.preventDefault();
  } else if ((e.key === "v" || e.key === "V") && !e.ctrlKey && !e.altKey && !e.metaKey) {
    setStage(!S.stage);
    e.preventDefault();
  } else if ((e.key === "f" || e.key === "F") && S.stage && !e.ctrlKey && !e.altKey && !e.metaKey) {
    toggleFull();
    e.preventDefault();
  } else if ((e.key === "t" || e.key === "T") && !e.ctrlKey && !e.altKey && !e.metaKey) {
    trimTrack(queue.current());
    e.preventDefault();
  } else if (e.code === "KeyI" && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
    toggleMini();
    e.preventDefault();
  } else if (e.code === "KeyW" && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
    toggleWidget();
    e.preventDefault();
  } else if ((e.code === "Period" || e.code === "Comma") && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
    // by the key's place, so it works with any keyboard layout (Shift+Б / Shift+Ю on a Russian one)
    setRate(S.rate + (e.code === "Period" ? 0.05 : -0.05));
    toast(tt("mp.rateNow", { rate: rateText(S.rate) }));
    e.preventDefault();
  }
}

/** Files or folders dropped on the tab: folders join the library, audio files play. */
export async function musicDrop(paths: string[]) {
  const files = paths.filter(isPlayable);
  const dirs = paths.filter((p) => !/\.[a-z0-9]{1,5}$/i.test(p));
  if (dirs.length) {
    for (const d of dirs) if (!S.folders.some((f) => f.toLowerCase() === d.toLowerCase())) S.folders.push(d);
    save();
    await rescan();
  }
  if (files.length) {
    await loadTagStore();
    const fresh: Track[] = [];
    for (const f of files)
      if (!tracks.has(f)) {
        const tr = trackFrom(f);
        applyTags(tr);
        tracks.set(f, tr);
        fresh.push(tr);
      }
    albumCache = null;
    mixCache = null;
    wantTags(fresh);
    playList(files.map(trackOf), 0);
    renderSide();
  }
}

// ------------------------------------------------------------ the small player (over every tab) and the desktop widget


const miniShown = () => !!miniEl && !!queue.current() && (S.mini || miniAway);

function buildMini() {
  miniPic = h("div", { class: "mp-mini-pic", title: tt("mp.miniPicTip"), onclick: () => miniMoved || togglePlay(), ondblclick: expandMini });
  miniArt = h("div", { class: "mp-mini-art" });
  miniTitle = h("b", {});
  miniSub = h("small", {});
  miniPlay = h("button", { class: "mp-play mp-mini-play", onclick: togglePlay }) as HTMLButtonElement;
  miniVidBtn = iconButton(
    "film",
    "",
    () => {
      S.miniVideo = !S.miniVideo;
      save();
      renderStage();
      renderMini();
    },
    "ibtn-sm",
  );
  miniFill = h("i", {});
  const prog = h("div", { class: "mp-mini-prog" }, miniFill);
  prog.addEventListener("pointerdown", (e) => {
    if (!audio.duration) return;
    const r = prog.getBoundingClientRect();
    audio.currentTime = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * audio.duration;
  });
  const head = h("div", { class: "mp-mini-t", title: tt("mp.miniDrag") }, miniTitle, miniSub);
  miniEl = h(
    "div",
    { class: "mp-mini", hidden: true, role: "region", "aria-label": tt("mp.mini") },
    miniPic,
    h(
      "div",
      { class: "mp-mini-row" },
      miniArt,
      head,
      iconButton("expand", tt("mp.miniExpand"), expandMini, "ibtn-sm"),
      iconButton("x", tt("mp.miniClose"), closeMini, "ibtn-sm"),
    ),
    h(
      "div",
      { class: "mp-mini-ctl" },
      iconButton("skipBack", tt("mp.prev"), prev, "ibtn-sm"),
      miniPlay,
      iconButton("skipForward", tt("mp.next"), next, "ibtn-sm"),
      h("span", { class: "grow" }),
      miniVidBtn,
      iconButton("widget", tt("mp.widgetTip"), toggleWidget, "ibtn-sm"),
    ),
    prog,
  );
  dragMini(miniEl);
  document.body.append(miniEl);
  placeMini();
  window.addEventListener("resize", placeMini);
}

function placeMini() {
  if (!miniEl) return;
  miniEl.style.right = `${Math.max(4, Math.min(innerWidth - 140, S.miniPos.r))}px`;
  miniEl.style.bottom = `${Math.max(4, Math.min(innerHeight - 70, S.miniPos.b))}px`;
}

/** The small player moves by any part of it but its buttons and the progress line (a press that travels
 *  4 px is a move, not a click); its place is kept. */
let miniMoved = false;
function dragMini(box: HTMLElement) {
  box.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("button, .mp-mini-prog")) return;
    e.preventDefault();
    const r = box.getBoundingClientRect();
    const sx = e.clientX;
    const sy = e.clientY;
    miniMoved = false;
    const move = (ev: PointerEvent) => {
      if (!miniMoved) {
        if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 4) return;
        miniMoved = true;
        box.classList.add("drag");
      }
      const x = Math.max(4, Math.min(innerWidth - r.width - 4, r.left + ev.clientX - sx));
      const y = Math.max(4, Math.min(innerHeight - r.height - 4, r.top + ev.clientY - sy));
      S.miniPos = { r: Math.round(innerWidth - x - r.width), b: Math.round(innerHeight - y - r.height) };
      placeMini();
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      box.classList.remove("drag");
      if (miniMoved) save();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  });
}

function renderMini() {
  if (!miniEl) return;
  const on = miniShown();
  miniEl.hidden = !on;
  if (!on) return;
  const tr = trackOf(queue.current()!);
  const vid = audio.videoWidth > 0 && vidBox?.parentElement === miniPic;
  const p = picOf(tr);
  // the large picture only when there is one: the video, or a cover
  miniEl.classList.toggle("pic", S.miniVideo && (vid || !!p.src));
  miniEl.classList.toggle("vid", vid);
  miniTitle.textContent = tr.title;
  miniSub.textContent = [tr.artist, tr.album].filter(Boolean).join(" — ") || baseName(tr.folder);
  if (miniArt.dataset.src !== p.src) {
    miniArt.dataset.src = p.src;
    miniArt.replaceChildren(p.src ? h("img", { src: p.src, alt: "", draggable: false }) : icon("disc", 18));
  }
  // the large picture with no video: the cover on a blurred copy of itself
  if (miniPic.dataset.src !== p.src) {
    miniPic.dataset.src = p.src;
    for (const x of miniPic.querySelectorAll(".mp-mini-cover")) x.remove();
    if (p.src) miniPic.prepend(h("img", { class: "mp-mini-cover bg", src: p.src, alt: "", draggable: false }), h("img", { class: `mp-mini-cover${p.square ? " sq" : ""}`, src: p.src, alt: "", draggable: false }));
  }
  miniPlay.replaceChildren(icon(audio.paused ? "play" : "pause", 16));
  miniPlay.title = miniPlay.ariaLabel = audio.paused ? tt("mp.playKey") : tt("mp.pauseKey");
  miniVidBtn.classList.toggle("on", S.miniVideo);
  miniVidBtn.title = miniVidBtn.ariaLabel = S.miniVideo ? tt("mp.miniNoPic") : tt("mp.miniPic");
  miniFill.style.width = `${audio.duration ? (audio.currentTime / audio.duration) * 100 : 0}%`;
}

function toggleMini() {
  S.mini = !S.mini;
  if (!S.mini) miniAway = false;
  // one or the other: the small player takes the video from the stage
  if (S.mini && S.stage) setStage(false);
  save();
  renderBar();
}

function closeMini() {
  S.mini = false;
  miniAway = false;
  save();
  renderBar();
}

/** Back to the Player tab (with the stage for a video). */
function expandMini() {
  S.mini = false;
  miniAway = false;
  save();
  window.dispatchEvent(new CustomEvent("nv-workspace", { detail: "music" }));
  if (audio.videoWidth > 0) setStage(true);
  renderBar();
}

let widgetTimer = 0;

function toggleWidget() {
  if (widgetOpen()) {
    clearInterval(widgetTimer);
    void closeWidget().then(renderBar);
  } else void toWidget();
}

async function toWidget() {
  try {
    await openWidget(S.widgetVideo && (webPlaying() ? !!(webVid || webYt) : audio.videoWidth > 0), widgetCmd);
    clearInterval(widgetTimer);
    widgetTimer = window.setInterval(pushState, 500);
    pushState();
    renderBar();
  } catch (err) {
    toast(err instanceof Error && err.message === "no-tauri" ? tt("mp.widgetNoApp") : `${tt("mp.widgetFail")}: ${String(err)}`, "error");
  }
}

function widgetCmd(c: WidgetCmd) {
  if (webPlaying() && webCmd(c)) return;
  switch (c.cmd) {
    case "ready":
      pushState();
      break;
    case "toggle":
      togglePlay();
      break;
    case "next":
      next();
      break;
    case "prev":
      prev();
      break;
    case "seek":
      if (audio.duration) audio.currentTime = Math.max(0, Math.min(audio.duration, c.t));
      pushState();
      break;
    case "video":
      S.widgetVideo = c.on;
      save();
      pushState();
      break;
    case "vol":
      setVolume(c.v);
      webVolume();
      pushState();
      break;
    case "mute":
      setMuted(c.on);
      webVolume();
      pushState();
      break;
    case "focus":
      void focusApp();
      break;
    case "back":
      void backFromWidget();
      break;
    case "closed":
      clearInterval(widgetTimer);
      renderBar();
      break;
  }
}

/** The widget's buttons while a web video plays: they work its player and step through the results. */
function webCmd(c: WidgetCmd): boolean {
  switch (c.cmd) {
    case "toggle":
      webToggle();
      break;
    case "next":
      stepWatch(1);
      break;
    case "prev":
      stepWatch(-1);
      break;
    case "seek":
      webSeekTo(c.t);
      break;
    default:
      return false;
  }
  window.setTimeout(pushState, 150);
  return true;
}

/** The widget's volume on a web video too (its own player: the file's, or YouTube's). */
function webVolume() {
  if (!webPlaying()) return;
  if (webVid) {
    webVid.volume = S.volume;
    webVid.muted = S.muted;
  } else webYt?.volume(S.muted ? 0 : S.volume);
}

/** Back from the widget: the app in front, on what plays (the web video, or the stage for a video), the widget closed. */
async function backFromWidget() {
  clearInterval(widgetTimer);
  await focusApp();
  if (!webPlaying() && audio.videoWidth > 0) setStage(true);
  await closeWidget();
  renderBar();
}

async function focusApp() {
  window.dispatchEvent(new CustomEvent("nv-workspace", { detail: "music" }));
  if (webPlaying() && view !== "web") go("web");
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const w = getCurrentWindow();
  await w.unminimize().catch(() => {});
  await w.setFocus().catch(() => {});
}

/** What the widget shows: sent twice a second while it is open, and at once on a change. */
function pushState() {
  if (!widgetOpen()) return;
  const accent = ACCENTS[S.accent] ?? ACCENTS.red;
  if (webPlaying()) {
    const hit = webWatch!;
    const v = webVid?.isConnected ? webVid : null;
    void pushWidget({
      has: true,
      title: hit.title,
      sub: hit.author ?? "",
      art: hit.thumb ?? "",
      playing: v ? !v.paused : !!webYt?.playing,
      t: v ? v.currentTime : (webYt?.time() ?? 0),
      dur: (v ? v.duration : webYt?.info.dur) || hit.duration || 0,
      rate: v ? v.playbackRate : 1,
      video: v ? webStream : "",
      embed: !v && webYt ? widgetEmbed(hit) : "",
      accent,
      showVideo: S.widgetVideo,
      web: true,
      look: S.look,
      inkMix: inkMix(),
      vol: S.volume,
      muted: S.muted,
    });
    return;
  }
  const cur = queue.current();
  const tr = cur ? trackOf(cur) : null;
  void pushWidget({
    has: !!tr,
    title: tr?.title ?? "",
    sub: tr ? [tr.artist, tr.album].filter(Boolean).join(" — ") || baseName(tr.folder) : "",
    art: tr ? picOf(tr).src : "",
    playing: !audio.paused,
    t: audio.currentTime || 0,
    dur: audio.duration || tr?.duration || 0,
    rate: S.rate,
    video: cur && audio.videoWidth > 0 && !blobUrls.has(cur) ? srcOf(cur) : "",
    accent,
    showVideo: S.widgetVideo,
    embed: "",
    web: false,
    look: S.look,
    inkMix: inkMix(),
    vol: S.volume,
    muted: S.muted,
  });
}

// ------------------------------------------------------------ the anime look: petals falling, sparkles rising

let fxEl: HTMLCanvasElement | null = null;
let fxRaf = 0;
let fxLast = 0;
interface Mote {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  a: number;
  va: number;
  /** 0 a petal (falls), 1 a sparkle (rises) */
  kind: 0 | 1;
  ph: number;
  tone: number;
}
let motes: Mote[] = [];
const calm = matchMedia("(prefers-reduced-motion: reduce)");

/** They move only while the Player shows with the anime look (and the system does not ask for less motion). */
function fxSync() {
  const on = !!root && shown && S.look === "anime" && !calm.matches;
  if (on && !fxRaf) {
    fxLast = 0;
    fxRaf = requestAnimationFrame(fxFrame);
  } else if (!on && fxRaf) {
    cancelAnimationFrame(fxRaf);
    fxRaf = 0;
    motes = [];
    fxEl?.getContext("2d")?.clearRect(0, 0, fxEl.width, fxEl.height);
  }
}

function mote(w: number, hh: number, top: boolean): Mote {
  const kind: 0 | 1 = Math.random() < 0.6 ? 0 : 1;
  return {
    x: Math.random() * w,
    y: top ? -20 - Math.random() * hh * 0.3 : Math.random() * hh,
    vx: (Math.random() - 0.3) * 0.35,
    vy: kind ? -(0.06 + Math.random() * 0.16) : 0.25 + Math.random() * 0.45,
    r: kind ? 1 + Math.random() * 1.6 : 6 + Math.random() * 6,
    a: Math.random() * Math.PI * 2,
    va: (Math.random() - 0.5) * 0.03,
    kind,
    ph: Math.random() * Math.PI * 2,
    tone: Math.random(),
  };
}

function fxFrame(now: number) {
  fxRaf = requestAnimationFrame(fxFrame);
  if (!fxEl) return;
  const dt = Math.min(3, fxLast ? (now - fxLast) / 16.7 : 1);
  fxLast = now;
  const dpr = Math.min(1.5, devicePixelRatio || 1);
  const w = fxEl.clientWidth;
  const hh = fxEl.clientHeight;
  if (!w || !hh) return;
  if (fxEl.width !== Math.round(w * dpr) || fxEl.height !== Math.round(hh * dpr)) {
    fxEl.width = Math.round(w * dpr);
    fxEl.height = Math.round(hh * dpr);
  }
  const want = Math.min(44, Math.round((w * hh) / 34000));
  while (motes.length < want) motes.push(mote(w, hh, false));
  if (motes.length > want) motes.length = want;
  const g = fxEl.getContext("2d")!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, hh);
  const acc = (ACCENTS[S.accent] ?? ACCENTS.pink)[1];
  for (const m of motes) {
    m.ph += 0.02 * dt;
    m.x += (m.vx + Math.sin(m.ph) * 0.35) * dt;
    m.y += m.vy * dt;
    m.a += m.va * dt;
    if (m.kind === 0 && m.y > hh + 20) Object.assign(m, mote(w, hh, true));
    else if (m.kind === 1 && m.y < -12) Object.assign(m, mote(w, hh, false), { y: hh + 6 });
    if (m.x < -24) m.x = w + 20;
    else if (m.x > w + 24) m.x = -20;
    g.save();
    g.translate(m.x, m.y);
    g.rotate(m.a);
    if (m.kind === 0) {
      // a petal: two curves, pale to the colour, turning over as it falls
      g.scale(1, 0.5 + 0.45 * Math.sin(m.ph * 1.7));
      g.globalAlpha = 0.62;
      const gr = g.createLinearGradient(-m.r, 0, m.r, 0);
      gr.addColorStop(0, "#ffe0ef");
      gr.addColorStop(1, m.tone < 0.55 ? "#ff8fc5" : acc);
      g.fillStyle = gr;
      g.beginPath();
      g.moveTo(-m.r, 0);
      g.quadraticCurveTo(0, -m.r * 0.95, m.r, 0);
      g.quadraticCurveTo(0, m.r * 0.95, -m.r, 0);
      g.fill();
    } else {
      // a sparkle: a four-pointed star that twinkles, with a soft glow
      const tw = 0.3 + 0.7 * Math.abs(Math.sin(m.ph * 2.3));
      const r = m.r * (0.8 + tw);
      const col = m.tone < 0.5 ? "255,255,255" : "168,236,255";
      const glow = g.createRadialGradient(0, 0, 0, 0, 0, r * 3.2);
      glow.addColorStop(0, `rgba(${col},0.5)`);
      glow.addColorStop(0.35, `rgba(${col},0.12)`);
      glow.addColorStop(1, `rgba(${col},0)`);
      g.globalAlpha = tw;
      g.fillStyle = glow;
      g.beginPath();
      g.arc(0, 0, r * 3.2, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = `rgb(${col})`;
      g.globalAlpha = tw * 0.9;
      g.beginPath();
      g.moveTo(0, -r * 2.4);
      g.lineTo(r * 0.45, -r * 0.45);
      g.lineTo(r * 2.4, 0);
      g.lineTo(r * 0.45, r * 0.45);
      g.lineTo(0, r * 2.4);
      g.lineTo(-r * 0.45, r * 0.45);
      g.lineTo(-r * 2.4, 0);
      g.lineTo(-r * 0.45, -r * 0.45);
      g.closePath();
      g.fill();
    }
    g.restore();
  }
}

// ------------------------------------------------------------ AI apps (MCP, src/mcp/tools.ts): the Player by its data

/** a track as an AI app sees it */
const trackInfo = (tr: Track) => ({
  path: tr.path,
  title: tr.title,
  artist: tr.artist || undefined,
  album: tr.album || undefined,
  duration: tr.duration ? Math.round(tr.duration) : undefined,
});
const hitInfo = (x: Hit, i: number) => ({ n: i + 1, title: x.title, author: x.author || undefined, duration: x.duration ? Math.round(x.duration) : undefined, url: x.url });
const webList = () => ytHits.filter((x) => x.id !== "yt:list");

/** A playlist by its id or name (any case; a part of the name when only one has it). */
function playlistBy(key: string): Playlist {
  const k = key.trim().toLowerCase();
  const p =
    S.playlists.find((x) => x.id === key) ??
    S.playlists.find((x) => x.name.toLowerCase() === k) ??
    (() => {
      const some = S.playlists.filter((x) => x.name.toLowerCase().includes(k));
      return some.length === 1 ? some[0] : undefined;
    })();
  if (!p) throw new Error(`no playlist "${key}"; there are: ${S.playlists.map((x) => x.name).join(", ") || "none"}`);
  return p;
}

/** The tracks of a playlist, or of the whole library (in its sort order). */
const listOf = (pl?: Playlist): Track[] => (pl ? pl.paths.map(trackOf) : sortTracks([...tracks.values()], S.sort));

/** Paths named directly, or the tracks a query finds (in a playlist, or the library). */
function pathsFrom(o: { paths?: string[]; query?: string; playlist?: string }, max = 500): string[] {
  if (o.paths?.length) {
    const bad = o.paths.filter((p) => !tracks.has(p) && !S.playlists.some((x) => x.paths.includes(p)));
    if (bad.length) throw new Error(`not in the library: ${bad.slice(0, 3).join(", ")} (music_find gives the paths)`);
    return o.paths;
  }
  if (!o.query?.trim()) throw new Error("name the tracks: paths, or a query");
  const found = filterTracks(listOf(o.playlist ? playlistBy(o.playlist) : undefined), o.query);
  if (!found.length) throw new Error(`no track matches "${o.query}"`);
  return found.slice(0, max).map((t) => t.path);
}

/** A view of the Player by an everyday name, or a playlist's name. */
function viewOf(where: string): string {
  const w = where.trim().toLowerCase();
  const named: Record<string, string> = { home: "home", library: "all", all: "all", "медиатека": "all", queue: "queue", "очередь": "queue", recent: "recent", "недавние": "recent", albums: "albums", "альбомы": "albums", web: "web" };
  if (named[w]) return named[w];
  return `pl:${playlistBy(where).id}`;
}
/** Row `i` of the list selected and brought into sight (in the middle). */
function revealRow(i: number) {
  if (i < 0 || i >= rows.length) return;
  selected = i;
  if (listEl && !listEl.hidden) listEl.scrollTop = Math.max(0, i * rowH() - (listEl.clientHeight - rowH()) / 2);
  drawRows();
}
/** The Player on screen showing the list that plays now: that list, with the playing track in sight. */
function followPlaying(v: string) {
  if (!shown) return;
  if (view !== v) go(v);
  const cur = queue.current();
  revealRow(rows.findIndex((t) => t.path === cur));
}
const numbered = (paths: string[], from: number, cur: string | null, curN = -1) =>
  paths.map((p, i) => ({ n: from + i + 1, ...trackInfo(trackOf(p)), playing: (curN >= 0 ? from + i === curN : p === cur) || undefined }));

export const musicMcp = {
  /** the library read once (it is read when the Player is first opened) */
  async ready() {
    if (started) return;
    started = true;
    await rescan();
  },
  state() {
    const cur = queue.current();
    const web = webWatch;
    return {
      playing: web && webPlaying()
        ? { web: true, title: web.title, author: web.author || undefined, url: web.url, paused: !webOn(), time: Math.round(webT()), duration: Math.round(webDur()) || undefined }
        : cur
          ? { ...trackInfo(trackOf(cur)), paused: audio.paused, time: Math.round(audio.currentTime), duration: Math.round(audio.duration || trackOf(cur).duration || 0) || undefined }
          : null,
      volume: Math.round(S.volume * 100),
      muted: S.muted,
      shuffle: S.shuffle,
      repeat: S.repeat,
      speed: S.rate,
      queue: { from: queueSrc || undefined, position: queue.pos >= 0 ? queue.pos + 1 : undefined, tracks: queue.order.length, next: queue.upcoming(5).map((p) => trackInfo(trackOf(p)).title) },
      shown: shown ? (view === "all" ? "library" : view.startsWith("pl:") ? `playlist ${playlist(view.slice(3))?.name ?? ""}` : view) : undefined,
      library: tracks.size,
      folders: S.folders,
      playlists: S.playlists.map((p) => ({ name: p.name, tracks: p.paths.length })),
      webResults: webList().length ? { query: ytQuery, count: webList().length } : undefined,
      widget: widgetOpen(),
      mini: miniShown(),
      // the stage: the playing video (or the cover) large in the Player; full: over the whole Player
      stage: S.stage,
      full: S.stage && S.full,
      video: !!cur && !!audio.getAttribute("src") && audio.videoWidth > 0,
    };
  },
  /** tracks whose title, artist, album or file name has every word of `query` */
  find(query: string, pl?: string, limit = 30) {
    const p = pl ? playlistBy(pl) : undefined;
    const all = filterTracks(listOf(p), query);
    const inLists = (path: string) => S.playlists.filter((x) => x.paths.includes(path)).map((x) => x.name);
    return {
      in: p ? p.name : "library",
      found: all.length,
      tracks: all.slice(0, limit).map((t) => ({ ...trackInfo(t), playlists: inLists(t.path) })),
      more: Math.max(0, all.length - limit) || undefined,
    };
  },
  /** plays a playlist or the library (from a track, or shuffled), or puts tracks next / at the end of what plays */
  play(o: { path?: string; n?: number; query?: string; playlist?: string; shuffle?: boolean; when?: "now" | "next" | "end" }) {
    const when = o.when ?? "now";
    if (when !== "now") {
      const paths = o.path ? pathsFrom({ paths: [o.path] }) : pathsFrom(o, 200);
      for (const p of when === "next" ? [...paths].reverse() : paths) when === "next" ? queue.playNext(p) : queue.enqueue(p);
      if (!audio.src) void playPath(queue.current());
      renderSide();
      if (view === "queue") renderList();
      return { queued: paths.length, where: when };
    }
    const pl = o.playlist ? playlistBy(o.playlist) : undefined;
    let list = listOf(pl);
    if (o.query?.trim() && !o.path) list = filterTracks(list, o.query);
    if (!list.length) throw new Error(o.query ? `no track matches "${o.query}"` : "nothing to play: the list is empty");
    if (o.shuffle !== undefined) setShuffle(o.shuffle);
    let i = 0;
    if (o.path) {
      i = list.findIndex((t) => t.path === o.path);
      if (i < 0) {
        if (!tracks.has(o.path)) throw new Error(`not in the library: ${o.path}`);
        list = [trackOf(o.path), ...list];
        i = 0;
      }
    } else if (o.n !== undefined) {
      if (o.n < 1 || o.n > list.length) throw new Error(`n is 1 to ${list.length}`);
      i = Math.round(o.n) - 1;
    } else if (S.shuffle) i = Math.floor(Math.random() * list.length);
    playList(list, i, pl ? pl.name : o.query?.trim() ? `«${o.query.trim()}»` : tt("mp.library"));
    if (pl) followPlaying(`pl:${pl.id}`);
    return { playing: { n: i + 1, ...trackInfo(list[i]) }, of: list.length, list: pl ? pl.name : o.query?.trim() ? `found by "${o.query.trim()}"` : "library", shuffle: S.shuffle };
  },
  async control(o: { action: string; value?: number; on?: boolean }) {
    const v = o.value;
    switch (o.action) {
      case "toggle":
        togglePlay();
        break;
      case "play":
        if (webPlaying() ? !webOn() : audio.paused) togglePlay();
        break;
      case "pause":
        if (webPlaying() ? webOn() : !audio.paused) togglePlay();
        break;
      case "next":
        next();
        break;
      case "prev":
        prev();
        break;
      case "seek": {
        if (v === undefined) throw new Error("seek needs value: seconds");
        if (webPlaying()) webSeekTo(Math.max(0, v));
        else if (audio.src) audio.currentTime = Math.max(0, Math.min(audio.duration || v, v));
        else throw new Error("nothing is playing");
        break;
      }
      case "volume":
        if (v === undefined) throw new Error("volume needs value: 0 to 100");
        setVolume(v / 100);
        break;
      case "mute":
        setMuted(o.on ?? true);
        webVolume();
        break;
      case "shuffle":
        setShuffle(o.on ?? !S.shuffle);
        break;
      case "repeat": {
        const want = v === undefined ? null : (["off", "all", "one"] as const)[Math.round(v)];
        if (v !== undefined && !want) throw new Error("repeat value: 0 off, 1 all, 2 one");
        do cycleRepeat();
        while (want && S.repeat !== want);
        break;
      }
      case "speed":
        if (v === undefined) throw new Error("speed needs value: 0.5 to 2");
        setRate(v);
        break;
      case "widget":
        if ((o.on ?? !widgetOpen()) !== widgetOpen()) {
          if (widgetOpen()) toggleWidget();
          else await toWidget();
        }
        break;
      case "mini":
        if ((o.on ?? !S.mini) !== S.mini) toggleMini();
        break;
      case "stage":
        if ((o.on ?? !S.stage) !== S.stage) setStage(!S.stage);
        break;
      case "full":
        if ((o.on ?? !(S.stage && S.full)) !== (S.stage && S.full)) {
          if (S.full && !S.stage) setStage(true);
          else toggleFullPlayer();
        }
        break;
      default:
        throw new Error(`no action "${o.action}"`);
    }
    await new Promise((r) => setTimeout(r, 200));
    return musicMcp.state();
  },
  playlist(o: { action: string; playlist?: string; name?: string; paths?: string[]; query?: string; from?: string; from_n?: number; limit?: number }) {
    switch (o.action) {
      case "list":
        return S.playlists.map((p) => ({ name: p.name, tracks: p.paths.length, from: p.src }));
      case "show": {
        const p = playlistBy(o.playlist ?? "");
        const from = Math.max(0, (o.from_n ?? 1) - 1);
        const lim = Math.max(1, Math.min(500, o.limit ?? 50));
        const playingHere = queueSrc === p.name;
        return {
          name: p.name,
          count: p.paths.length,
          tracks: numbered(p.paths.slice(from, from + lim), from, playingHere ? queue.current() : null),
          more: p.paths.length > from + lim ? `${p.paths.length - from - lim} more: from_n ${from + lim + 1}` : undefined,
        };
      }
      case "create": {
        const name = (o.name ?? o.playlist ?? "").trim();
        if (!name) throw new Error("create needs name");
        if (S.playlists.some((x) => x.name.toLowerCase() === name.toLowerCase())) throw new Error(`there is a playlist "${name}" already`);
        const paths = o.paths?.length || o.query ? pathsFrom({ paths: o.paths, query: o.query, playlist: o.from }) : [];
        const p = newPlaylist(name, paths);
        renderSide();
        return { created: p.name, tracks: p.paths.length };
      }
      case "add": {
        const p = playlistBy(o.playlist ?? "");
        const paths = pathsFrom({ paths: o.paths, query: o.query, playlist: o.from });
        const had = p.paths.length;
        addToPlaylist(p, paths);
        return { playlist: p.name, added: p.paths.length - had, already: paths.length - (p.paths.length - had), tracks: p.paths.length };
      }
      case "remove": {
        const p = playlistBy(o.playlist ?? "");
        const paths = new Set(pathsFrom({ paths: o.paths, query: o.query, playlist: p.id }));
        const had = p.paths.length;
        p.paths = p.paths.filter((x) => !paths.has(x));
        save();
        renderSide();
        if (view === `pl:${p.id}`) renderList();
        return { playlist: p.name, removed: had - p.paths.length, tracks: p.paths.length };
      }
      case "rename": {
        const p = playlistBy(o.playlist ?? "");
        const name = (o.name ?? "").trim();
        if (!name) throw new Error("rename needs name");
        p.name = name;
        save();
        renderSide();
        if (view === `pl:${p.id}`) renderList();
        return { renamed: name };
      }
      case "delete": {
        const p = playlistBy(o.playlist ?? "");
        S.playlists = S.playlists.filter((x) => x !== p);
        if (view === `pl:${p.id}`) view = "all";
        save();
        renderSide();
        renderList();
        return { deleted: p.name, note: "only the list: its files stay where they are" };
      }
      default:
        throw new Error(`no action "${o.action}"`);
    }
  },
  /** a view of the Player on screen (a playlist, the library, the queue…), with track n selected and in sight */
  show(where: string, n?: number) {
    const v = viewOf(where);
    go(v);
    if (n !== undefined) {
      if (n < 1 || n > rows.length) throw new Error(`n is 1 to ${rows.length}`);
      revealRow(Math.round(n) - 1);
    } else {
      const cur = queue.current();
      revealRow(rows.findIndex((t) => t.path === cur));
    }
    return { shown: v === "all" ? "library" : v.startsWith("pl:") ? playlist(v.slice(3))!.name : v, tracks: rows.length, selected: selected >= 0 ? selected + 1 : undefined };
  },
  /** the queue in play order: what played, what plays (playing: true), what comes */
  queue(o: { action: string; n?: number; from_n?: number; limit?: number }) {
    const paths = queue.order.map((i) => queue.items[i]);
    const at = (n?: number) => {
      if (n === undefined || n < 1 || n > paths.length) throw new Error(paths.length ? `n is 1 to ${paths.length}` : "the queue is empty");
      return Math.round(n) - 1;
    };
    switch (o.action) {
      case "list": {
        const from = o.from_n !== undefined ? Math.max(0, o.from_n - 1) : Math.max(0, queue.pos - 2);
        const lim = Math.max(1, Math.min(500, o.limit ?? 30));
        return {
          from: queueSrc || undefined,
          position: queue.pos >= 0 ? queue.pos + 1 : undefined,
          count: paths.length,
          shuffle: S.shuffle,
          tracks: numbered(paths.slice(from, from + lim), from, null, queue.pos),
          more: paths.length > from + lim ? `${paths.length - from - lim} more: from_n ${from + lim + 1}` : undefined,
        };
      }
      case "jump": {
        queue.pos = at(o.n);
        void playPath(queue.current());
        if (shown && view === "queue") renderList();
        return { playing: { n: queue.pos + 1, ...trackInfo(trackOf(queue.current()!)) }, of: paths.length };
      }
      case "remove": {
        const i = at(o.n);
        if (i === queue.pos) throw new Error("that one plays now: jump or next first");
        const path = paths[i];
        queue.remove(path);
        renderSide();
        if (view === "queue") renderList();
        return { removed: trackInfo(trackOf(path)).title, count: queue.order.length };
      }
      default:
        throw new Error(`no action "${o.action}"`);
    }
  },
  /** YouTube or SoundCloud: search, watch a result, download it */
  async web(o: { action: string; query?: string; site?: YtSite; n?: number; playlist?: string }) {
    const pick = () => {
      const list = webList();
      const n = o.n ?? 1;
      const hit = list[n - 1];
      if (!hit) throw new Error(list.length ? `n is 1 to ${list.length}` : "search first (action search)");
      return hit;
    };
    switch (o.action) {
      case "search": {
        if (!o.query?.trim()) throw new Error("search needs query (words, or a link to a video or playlist)");
        if (o.site && o.site !== S.ytSite) {
          S.ytSite = o.site;
          save();
        }
        await ytFind(o.query);
        if (ytMsg && !webList().length) throw new Error(ytMsg);
        return { query: ytQuery, site: S.ytSite, playlist: isUrl(ytQuery) ? ytTitle || undefined : undefined, results: webList().map(hitInfo) };
      }
      case "results":
        return { query: ytQuery, results: webList().map(hitInfo) };
      case "watch": {
        const hit = pick();
        watch(hit);
        return { watching: hit.title, note: "it plays in the Player's web view; music_control works it" };
      }
      case "close":
        closeWatch();
        return { closed: true };
      case "download": {
        const hit = pick();
        const to = o.playlist ? playlistBy(o.playlist).id : "";
        const r = await ytDownload(hit, false, undefined, to);
        return { title: hit.title, result: r === "have" ? "in the library already" : r === "queued" ? `downloading (to ${to ? playlistBy(o.playlist!).name : "the library"}); it shows in the library when done` : "nothing to download" };
      }
      default:
        throw new Error(`no action "${o.action}"`);
    }
  },
};
