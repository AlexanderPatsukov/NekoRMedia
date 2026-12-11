// The DOWNLOADER tab: search, view, pick, download. Sources: everywhere at once (results under a chip per source);
// YouTube and SoundCloud (and any site yt-dlp knows) as video or audio; GIFs (Wikimedia Commons, Gelbooru, Safebooru,
// Danbooru, Openverse, Giphy with the user's key); booru pictures by tags (general rating only unless the user confirms
// 18+); files of one type on a topic (Openverse's openly licensed pictures and sounds, the Internet Archive, Commons,
// links to files found through DuckDuckGo, or every link on a page); and pasted links. Scrolling to the end loads the
// next page. A click opens a result full size (arrows go through them): YouTube and SoundCloud play in their own
// player there, or straight from yt-dlp's address; GIFs and videos play under the pointer; downloaded ones are marked. Results are downloaded together into a folder (a subfolder per search if
// wanted); the queue on the right can pause, resume, stop, retry, limit the speed, and put files into the project.
// The pure part is grab/parse.ts and grab/queue.ts; the downloads run in grab/jobs.ts.
import { open } from "@tauri-apps/plugin-dialog";
import { api, isTauri } from "../backend";
import { t, type I18nKey } from "../i18n";
import { dialog, h, icon, iconButton, select, showMenu, toast, type IconName, type MenuItem } from "../ui";
import { Q, cancelJob, whenDone, chooseYtdlp, clearFinished, downloadedIds, enqueue, ensureYtdlp, getRate, getTools, hitSpec, moveJob, onJobEnd, onJobs, pauseJob, removeJob, resumeJob, retryJob, setLimit, setRate, toolsNow, updateYtdlp, wasDownloaded, writeArchive } from "./jobs";
import { canCopyFile, canCopyPicture, canCopyVideo, copyDir, copyFile, copyPicture } from "./copyimg";
import { addToProject, placeOnTimeline } from "./toproject";
import {
  DANBOORU_FREE_TAGS,
  FILE_TYPES,
  OPENVERSE_TYPES,
  archiveMetaUrl,
  archiveSearchUrl,
  booruSuggestUrl,
  booruUrl,
  commonsUrl,
  danbooruTagLimit,
  ddgBlocked,
  ddgUrl,
  entryIdOf,
  extsOf,
  fmtBytes,
  fmtDur,
  giphyUrl,
  googleUrl,
  hitOrigin,
  hoverSrc,
  isFileExt,
  isUrl,
  linkHit,
  mergeHits,
  openverseUrl,
  pageLinks,
  parseArchiveFiles,
  parseArchiveSearch,
  parseBooru,
  parseCommons,
  parseDdg,
  parseGiphy,
  parseOpenverse,
  parseTagSuggest,
  parseYtJson,
  sanitizeName,
  streamUrlOf,
  viewOf,
  webQuery,
  ytInfoArgs,
  ytSearchTarget,
  ytStreamArgs,
  type AudioFormat,
  type BooruSite,
  type Hit,
  type Kind,
  type OpenverseKind,
  type Rating,
  type YtMode,
  type YtSite,
} from "./parse";
import { jobShare, type Job } from "./queue";

const tt = (k: string, p?: Record<string, string | number>) => t(k as I18nKey, p);

type Mode = "all" | "youtube" | "gif" | "booru" | "files" | "link";
type GifSrc = "commons" | "gelbooru" | "safebooru" | "danbooru" | "openverse" | "giphy";
type FileSrc = "openverse" | "web" | "archive" | "commons" | "page";

/** The Downloader's own look, apart from the Player's: the plain one of the other tabs, YouTube, BetterTube or Anime (manga). */
type GrabLook = "classic" | "yt" | "anime" | "manga";

interface Saved {
  /** its look (see GrabLook) */
  look: GrabLook;
  mode: Mode;
  /** where downloads go ("" = Downloads\NekoVideo) */
  dir: string;
  /** a subfolder named after each search */
  perSearch: boolean;
  /** what the YouTube mode searches: YouTube or SoundCloud */
  ytSite: YtSite;
  ytMode: YtMode;
  ytHeight: number;
  ytFormat: AudioFormat;
  gifSrc: GifSrc;
  rating: Rating;
  /** the user confirmed being 18+ (lets "all ratings" be chosen) */
  adult: boolean;
  site: BooruSite;
  fileType: string;
  fileSrc: FileSrc;
  siteFilter: string;
  gelKey: string;
  gelUser: string;
  /** a Danbooru account (lifts the two-tag limit); optional */
  danUser: string;
  danKey: string;
  giphyKey: string;
  /** finished downloads go into the video project's media */
  toProject: boolean;
  history: Partial<Record<Mode, string[]>>;
}

const KEY = "nv.grab";
/** Pictures are asked for without a Referer (some hosts refuse other sites' pages), but Danbooru's CDN refuses
 *  requests with none. */
const refOf = (x: Hit) => (hitOrigin(x) === "danbooru" ? "strict-origin-when-cross-origin" : "no-referrer");

/** A result's file onto the clipboard, to paste as a file (a chat, Explorer, an editor), without downloading it to a
 *  folder. */
async function copyHitFile(x: Hit) {
  if (!canCopyFile(x) || copying) return;
  copying = true;
  const slow = window.setTimeout(() => toast(tt("gb.copyingFile")), 400);
  try {
    await copyFile(x);
    toast(tt("gb.copiedFile"));
  } catch (err) {
    toast(`${tt("gb.copyFileFail")}: ${errText(err)}`, "error");
  } finally {
    clearTimeout(slow);
    copying = false;
  }
}

/** A video (or sound) page onto the clipboard as a file: yt-dlp downloads it to the cache first, in the downloads
 *  list like any download (H.264 video, which chats and players take), and the file goes onto the clipboard when it
 *  ends. */
async function copyHitVideo(x: Hit) {
  if (!canCopyVideo(x)) return;
  if (!(await ensureYtdlp())) return;
  const dir = copyDir();
  if (!dir) return toast(tt("gb.copyFileFail"), "error");
  const audio = x.kind === "audio";
  const j = enqueue(hitSpec(x, dir, { mode: audio ? "audio" : "video", height: S.ytHeight, audioFormat: S.ytFormat, compat: true }, { group: "copy" }));
  if (!j) return;
  toast(tt("gb.copyVideoWait"));
  const end = await whenDone(j.id);
  if (end.state !== "done") {
    if (end.state === "error") toast(`${tt("gb.copyFileFail")}: ${end.error ?? ""}`, "error");
    return;
  }
  const file = end.files[end.files.length - 1];
  if (!file) return toast(tt("gb.copyFileFail"), "error");
  try {
    await api.clipboardWriteFiles([file]);
    toast(tt("gb.copiedFile"));
  } catch (err) {
    toast(`${tt("gb.copyFileFail")}: ${errText(err)}`, "error");
  }
}

/** Whether a result can go onto the clipboard as a file: a file the site serves, or a video page yt-dlp brings. */
const fileable = (x: Hit) => canCopyFile(x) || canCopyVideo(x);
/** The result as a file onto the clipboard. */
const copyAsFile = (x: Hit) => (canCopyFile(x) ? copyHitFile(x) : copyHitVideo(x));
/** Whether anything but the link can be copied. */
const copyable = (x: Hit) => canCopyPicture(x) || fileable(x);
/** "Copy": a picture as pixels (pastes anywhere), anything else as its file, else the link. */
function copyAny(x: Hit) {
  if (canCopyPicture(x)) return void copyHit(x);
  if (fileable(x)) return void copyAsFile(x);
  copyLink(x);
}
function copyLink(x: Hit) {
  void navigator.clipboard
    .writeText(x.page || x.url)
    .then(() => toast(tt("gb.copiedLink")))
    .catch(() => {});
}

/** What can be copied of a result, for a menu: "Copy" first (the best of the picture, the file and the link), then
 *  each of them. */
const copyItems = (x: Hit) => [
  { label: tt("gb.copyAny"), run: () => copyAny(x) },
  ...(canCopyPicture(x) ? [{ label: tt("gb.copyPic"), run: () => void copyHit(x) }] : []),
  { label: tt("gb.copyFile"), disabled: !fileable(x), run: () => void copyAsFile(x) },
  { label: tt("gb.copyLink"), run: () => copyLink(x) },
];

/** The right-click menu of a result, the same on its card and in the full view (which has no "View" item). */
const hitMenu = (x: Hit, togglePick: () => void, view?: () => void): MenuItem[] => [
  ...copyItems(x),
  { sep: true },
  ...(view ? [{ label: tt("gb.view"), run: view }] : []),
  { label: tt("gb.download"), run: () => void download([x]) },
  { label: picked.has(x.id) ? tt("gb.unpick") : tt("gb.pick"), run: togglePick },
  { sep: true },
  { label: tt("gb.openPage"), disabled: !x.page, run: () => openPage(x) },
];

// ------------------------------------------------------------ the look

function applyLook() {
  if (!root) return;
  const l = S.look;
  // BetterTube is the YouTube layout in its own colours; Anime is a look of its own, on paper
  root.classList.toggle("yt", l === "yt" || l === "anime");
  root.classList.toggle("anime", l === "anime");
  root.classList.toggle("manga", l === "manga");
}

function lookMenu(e: MouseEvent) {
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  const set = (l: GrabLook) => () => {
    S.look = l;
    save();
    applyLook();
  };
  showMenu(r.right - 260, r.bottom + 4, [
    { label: tt("gb.lookClassic"), checked: S.look === "classic", run: set("classic") },
    { sep: true },
    { label: tt("gb.lookYt"), checked: S.look === "yt", run: set("yt") },
    { label: tt("gb.lookAnime"), checked: S.look === "anime", run: set("anime") },
    { label: tt("gb.lookManga"), checked: S.look === "manga", run: set("manga") },
  ]);
}

/** A picture onto the clipboard, to paste anywhere, without downloading it to a folder. */
let copying = false;
async function copyHit(x: Hit) {
  if (!canCopyPicture(x) || copying) return;
  copying = true;
  const slow = window.setTimeout(() => toast(tt("gb.copying")), 400);
  try {
    await copyPicture(x, refOf(x));
    toast(tt("gb.copiedPic"));
  } catch (err) {
    toast(`${tt("gb.copyFail")}: ${errText(err)}`, "error");
  } finally {
    clearTimeout(slow);
    copying = false;
  }
}

function load(): Saved {
  const d: Saved = {
    look: "classic",
    mode: "youtube",
    dir: "",
    perSearch: true,
    ytSite: "youtube",
    ytMode: "video",
    ytHeight: 1080,
    ytFormat: "mp3",
    gifSrc: "commons",
    rating: "safe",
    adult: false,
    site: "gelbooru",
    fileType: "pdf",
    fileSrc: "web",
    siteFilter: "",
    gelKey: "",
    gelUser: "",
    danUser: "",
    danKey: "",
    giphyKey: "",
    toProject: false,
    history: {},
  };
  try {
    const s = { ...d, ...JSON.parse(localStorage.getItem(KEY) ?? "{}") } as Saved;
    if (!["yt", "anime", "manga", "classic"].includes(s.look)) s.look = d.look;
    if (s.rating === "all" && !s.adult) s.rating = "safe";
    // the web search for GIFs found pages, not GIFs: Openverse took its place
    if ((s.gifSrc as string) === "web") s.gifSrc = "openverse";
    if (s.fileSrc === "web" && OPENVERSE_TYPES[s.fileType]) s.fileSrc = "openverse";
    return s;
  } catch {
    return d;
  }
}
let S = load();
function save() {
  try {
    localStorage.setItem(KEY, JSON.stringify(S));
  } catch {
    /* not kept */
  }
}

// ------------------------------------------------------------ state

let root: HTMLElement | null = null;
let shown = false;
let hits: Hit[] = [];
const picked = new Set<string>();
let filter = "";
let lastQuery = "";
/** the current search's next page */
let pager: Pager = { next: null };
/** the source chip chosen in the all-sources search ("" = every source) */
let origin = "";
/** sources of the all-sources search that failed ("Name: why") */
let failures: string[] = [];
let busy = false;
let searchSeq = 0;
/** scrolling to the end loads the next page; an error stops that until the next search */
let autoStop = false;
/** pages loaded by themselves since the user last scrolled (a filter that shows little would load them all) */
let autoRuns = 0;

let modeBar: HTMLElement;
let optsEl: HTMLElement;
let queryIn: HTMLInputElement;
let linkIn: HTMLTextAreaElement;
let histList: HTMLDataListElement;
let suggEl: HTMLElement;
let barEl: HTMLElement;
let chipsEl: HTMLElement;
let gridEl: HTMLElement;
let viewEl: HTMLElement | null = null;
let statusEl: HTMLElement;
let moreBtn: HTMLButtonElement;
let queueEl: HTMLElement;
let queueHead: HTMLElement;
let toolsEl: HTMLElement;
let dirEl: HTMLElement;

export function grabActive() {
  return shown;
}

const MODES: { id: Mode; icon: IconName }[] = [
  { id: "all", icon: "globe" },
  { id: "youtube", icon: "youtube" },
  { id: "gif", icon: "film" },
  { id: "booru", icon: "image" },
  { id: "files", icon: "fileImage" },
  { id: "link", icon: "link" },
];

const KIND_ICON: Record<Kind, IconName> = { video: "video", audio: "music", image: "image", gif: "film", doc: "fileImage", file: "box" };

/** How a source is named on its chip and cards. */
const ORIGIN_NAME: Record<string, string> = {
  danbooru: "Danbooru",
  gelbooru: "Gelbooru",
  safebooru: "Safebooru",
  commons: "Commons",
  youtube: "YouTube",
  soundcloud: "SoundCloud",
  archive: "Archive",
  web: "Web",
  giphy: "Giphy",
  openverse: "Openverse",
};

const errText = (err: unknown) => String(err).replace(/^Error:\s*/, "");

function openPage(x: Hit) {
  if (!x.page) return;
  if (isTauri()) void api.openUrl(x.page);
  else window.open(x.page, "_blank", "noopener");
}

/** A page or an API answer: through the app (other sites cannot be asked from the page), or fetch in a browser. */
async function getText(url: string, referer = ""): Promise<string> {
  if (isTauri()) return api.grabGet(url, referer);
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
  return r.text();
}
const getJson = async (url: string, referer = "") => {
  const text = await getText(url, referer);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(text.trim().startsWith("<") ? tt("gb.notJson") : text.slice(0, 200));
  }
};

async function baseDir(): Promise<string> {
  if (S.dir) return S.dir;
  const tl = await getTools();
  return tl?.downloadsDir ? `${tl.downloadsDir}\\NekoVideo` : "";
}

async function targetDir(): Promise<string> {
  const base = await baseDir();
  if (!base || !S.perSearch) return base;
  const sub = S.mode === "link" ? "" : sanitizeName(lastQuery.replace(/^https?:\/\//i, "").slice(0, 60), 60);
  return sub && sub !== "file" ? `${base}\\${sub}` : base;
}

// ------------------------------------------------------------ searching

function remember(q: string) {
  const list = (S.history[S.mode] ?? []).filter((x) => x !== q);
  list.unshift(q);
  S.history[S.mode] = list.slice(0, 20);
  save();
  fillHistory();
}

function fillHistory() {
  histList.replaceChildren(...(S.history[S.mode] ?? []).map((x) => h("option", { value: x })));
}

/** A search's next page (null when there is none). */
interface Pager {
  next: (() => Promise<Hit[]>) | null;
}

/** Runs a search for the current mode; the pager then fetches the next page. */
async function search() {
  const q = S.mode === "link" ? linkIn.value : queryIn.value.trim();
  if (!q.trim()) return;
  const seq = ++searchSeq;
  closeView();
  hits = [];
  picked.clear();
  const pg: Pager = { next: null };
  pager = pg;
  origin = "";
  failures = [];
  autoStop = false;
  autoRuns = 0;
  lastQuery = S.mode === "link" ? "" : q;
  if (S.mode !== "link") remember(q);
  setBusy(true, tt("gb.searching"));
  render();
  try {
    const first = await firstPage(q, pg);
    if (seq !== searchSeq) return;
    hits = dedupe(first);
    setBusy(false, hits.length ? "" : failures.length ? `${tt("gb.failed")}: ${failures.join(" · ")}` : tt("gb.nothing"));
  } catch (err) {
    if (seq !== searchSeq) return;
    setBusy(false, `${tt("gb.failed")}: ${errText(err)}`);
  }
  render();
}

async function loadMore(auto = false) {
  const next = pager.next;
  if (!next || busy) return;
  if (!auto) autoStop = false;
  const seq = searchSeq;
  const prev = shownHits();
  setBusy(true, tt("gb.searching"));
  try {
    const got = await next();
    if (seq !== searchSeq) return;
    const before = hits.length;
    hits = dedupe([...hits, ...got]);
    if (hits.length === before) pager.next = null;
    setBusy(false, "");
  } catch (err) {
    if (seq !== searchSeq) return;
    autoStop = true;
    setBusy(false, `${tt("gb.failed")}: ${errText(err)}`);
  }
  // new results go under the shown ones (the cards there stay, with their loaded pictures)
  const now = shownHits();
  if (prev.length && now.length >= prev.length && prev.every((x, k) => now[k] === x)) render(now.slice(prev.length));
  else render();
}

/** Whether the results are scrolled (nearly) to their end. */
function nearEnd(): boolean {
  const sc = gridEl.parentElement;
  return !!sc && sc.clientHeight > 0 && sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 900;
}

/** The next page when the results end on screen: after a scroll, and after a render (a short page fills the view). */
function autoMore(scrolled: boolean) {
  if (scrolled) autoRuns = 0;
  if (!shown || !pager.next || busy || autoStop || !hits.length || viewEl || !nearEnd()) return;
  if (!scrolled && ++autoRuns > 4) return;
  void loadMore(true);
}

function dedupe(list: Hit[]): Hit[] {
  const seen = new Set<string>();
  return list.filter((x) => (seen.has(x.id) ? false : (seen.add(x.id), true)));
}

async function firstPage(q: string, pg: Pager): Promise<Hit[]> {
  switch (S.mode) {
    case "all":
      return everywhere(q, pg);
    case "youtube":
      return youtube(q, S.ytSite, pg);
    case "gif":
      return gifs(q, pg);
    case "booru":
      return booru(q, S.site, false, pg);
    case "files":
      return files(q, pg);
    case "link":
      return q
        .split(/\s+/)
        .filter(isUrl)
        .map(linkHit);
  }
}

/** Every source that needs no key, at once (YouTube and SoundCloud when yt-dlp is there); their results in turn. A
 *  source that fails is left out and named under the chips. */
async function everywhere(q: string, pg: Pager): Promise<Hit[]> {
  const tl = isTauri() ? await getTools() : null;
  // booru searches take tags: the words as one tag ("cat girl" → cat_girl)
  const tag = q.trim().toLowerCase().replace(/\s+/g, "_");
  const srcs: [string, (p: Pager) => Promise<Hit[]>][] = [
    ["Danbooru", (p) => booru(tag, "danbooru", false, p)],
    ["Wikimedia Commons", (p) => commons(q, "", p)],
    ["Safebooru", (p) => booru(tag, "safebooru", false, p)],
    ["Openverse", (p) => openverse(q, "images", "", p)],
  ];
  if (tl?.ytdlp) srcs.push(["YouTube", (p) => youtube(q, "youtube", p, 12, false)], ["SoundCloud", (p) => youtube(q, "soundcloud", p, 12, false)]);
  const pagers = srcs.map((): Pager => ({ next: null }));
  const run = async (first: boolean) => {
    const got = await Promise.all(
      srcs.map(async ([name, fn], i) => {
        const p = pagers[i];
        try {
          if (first) return await fn(p);
          return p.next ? await p.next() : [];
        } catch (err) {
          p.next = null;
          if (first) failures.push(`${name}: ${errText(err)}`);
          return [];
        }
      }),
    );
    if (!pagers.some((p) => p.next)) pg.next = null;
    return mergeHits(got);
  };
  pg.next = () => run(false);
  return run(true);
}

/** YouTube or SoundCloud through yt-dlp: a search, or the address of a video or playlist. */
async function youtube(q: string, site: YtSite, pg: Pager, step = 24, ask = true): Promise<Hit[]> {
  if (!(ask ? await ensureYtdlp() : !!(await getTools())?.ytdlp)) throw new Error(tt("gb.noYtdlp"));
  if (isUrl(q)) {
    const r = parseYtJson(JSON.parse(await api.grabYtdlpJson(ytInfoArgs(q))));
    // a playlist's address: the whole list first, then its videos one by one
    return r.playlist ? [{ id: "yt:list", source: site, title: r.title || q, url: q, page: q, kind: site === "soundcloud" ? "audio" : "video", viaYtdlp: true, entries: r.hits.length, thumb: r.hits[0]?.thumb }, ...r.hits] : r.hits;
  }
  let n = step;
  const run = async () => parseYtJson(JSON.parse(await api.grabYtdlpJson(ytInfoArgs(ytSearchTarget(q, n, site))))).hits;
  pg.next = async () => {
    n += step;
    return run();
  };
  return run();
}

async function booru(q: string, site: BooruSite, gif: boolean, pg: Pager): Promise<Hit[]> {
  let page = 0;
  const dan = site === "danbooru";
  const get = async () => {
    const url = booruUrl({ site, tags: q, page, limit: 42, rating: S.rating, gif, apiKey: dan ? S.danKey : S.gelKey, userId: dan ? S.danUser : S.gelUser });
    const json = await getJson(url).catch((err) => {
      const e = String(err);
      // Gelbooru answers 401 to anyone without an API key
      if (site === "gelbooru" && /\b40[13]\b/.test(e)) throw new Error(tt("gb.gelNeedsKey"));
      // Danbooru searches two tags without an account
      if (dan && danbooruTagLimit(e)) throw new Error(tt("gb.danLimit", { n: DANBOORU_FREE_TAGS }));
      throw err;
    });
    const got = parseBooru(json, site, S.rating, gif);
    page++;
    return got;
  };
  pg.next = get;
  return get();
}

async function commons(q: string, type: string, pg: Pager): Promise<Hit[]> {
  let offset: number | null = 0;
  const get = async () => {
    if (offset === null) return [];
    const r = parseCommons(await getJson(commonsUrl(q, type, offset)));
    offset = r.next;
    if (offset === null) pg.next = null;
    return r.hits;
  };
  pg.next = get;
  return get();
}

async function ddg(query: string, exts: string[], pg: Pager): Promise<Hit[]> {
  let offset = 0;
  const get = async () => {
    const html = await getText(ddgUrl(query, offset));
    if (ddgBlocked(html)) throw new Error(tt("gb.ddgBlocked"));
    const all = parseDdg(html);
    offset += Math.max(all.length, 10);
    if (!all.length) pg.next = null;
    // links to files only: a page about the topic is not something to download
    return all.filter((x) => (exts.length ? exts.includes(x.ext ?? "") : isFileExt(x.ext ?? "")));
  };
  pg.next = get;
  return get();
}

/** Openverse: openly licensed pictures or sounds (`type` a file type, "" for any). */
async function openverse(q: string, kind: OpenverseKind, type: string, pg: Pager): Promise<Hit[]> {
  let page = 1;
  const get = async () => {
    const r = parseOpenverse(await getJson(openverseUrl(kind, q, type, page)), kind);
    page++;
    if (page > r.pages || !r.hits.length) pg.next = null;
    return r.hits;
  };
  pg.next = get;
  return get();
}

/** Openverse's pictures and sounds together, in turn. */
async function openverseAll(q: string, pg: Pager): Promise<Hit[]> {
  const parts: [OpenverseKind, Pager][] = [
    ["images", { next: null }],
    ["audio", { next: null }],
  ];
  const run = async (first: boolean) => {
    let error: unknown = null;
    const got = await Promise.all(
      parts.map(async ([kind, p]) => {
        try {
          if (first) return await openverse(q, kind, "", p);
          return p.next ? await p.next() : [];
        } catch (err) {
          p.next = null;
          error ??= err;
          return [];
        }
      }),
    );
    if (first && error && !got.some((g) => g.length)) throw error;
    if (!parts.some(([, p]) => p.next)) pg.next = null;
    return mergeHits(got);
  };
  pg.next = () => run(false);
  return run(true);
}

async function gifs(q: string, pg: Pager): Promise<Hit[]> {
  switch (S.gifSrc) {
    case "commons":
      return commons(q, "gif", pg);
    case "gelbooru":
    case "safebooru":
    case "danbooru":
      return booru(q, S.gifSrc, true, pg);
    case "openverse":
      return openverse(q, "images", "gif", pg);
    case "giphy": {
      if (!S.giphyKey) throw new Error(tt("gb.needGiphyKey"));
      let offset = 0;
      const get = async () => {
        const got = parseGiphy(await getJson(giphyUrl(S.giphyKey, q, S.rating, offset)));
        offset += 40;
        return got;
      };
      pg.next = get;
      return get();
    }
  }
}

async function files(q: string, pg: Pager): Promise<Hit[]> {
  const exts = S.fileType === "any" ? [] : extsOf(S.fileType);
  switch (S.fileSrc) {
    case "openverse": {
      const type = S.fileType === "any" ? "" : S.fileType;
      return type ? openverse(q, OPENVERSE_TYPES[type] ?? "images", type, pg) : openverseAll(q, pg);
    }
    case "web":
      return ddg(webQuery(q, S.fileType === "any" ? "" : S.fileType, S.siteFilter), exts, pg);
    case "commons":
      return commons(q, S.fileType === "any" ? "" : S.fileType, pg);
    case "page": {
      const url = isUrl(q) ? q : `https://${q}`;
      return pageLinks(await getText(url), url, exts);
    }
    case "archive": {
      let page = 1;
      const get = async () => {
        const r = parseArchiveSearch(await getJson(archiveSearchUrl(q, S.fileType === "any" ? "" : S.fileType, page, 12)));
        page++;
        if (!r.items.length) pg.next = null;
        // the files of each item, a few items at a time
        const out: Hit[] = [];
        for (let i = 0; i < r.items.length; i += 4) {
          const part = await Promise.all(r.items.slice(i, i + 4).map(async (it) => parseArchiveFiles(await getJson(archiveMetaUrl(it.id)).catch(() => ({})), it, exts.length ? exts : ["pdf", "mp3", "mp4", "epub", "ogg", "flac", "jpg", "png", "gif"], 25)));
          out.push(...part.flat());
        }
        return out;
      };
      pg.next = get;
      return get();
    }
  }
}

/** The booru whose tags the query box suggests, or null. */
function suggSite(): BooruSite | null {
  if (S.mode === "booru") return S.site;
  if (S.mode === "gif" && (S.gifSrc === "gelbooru" || S.gifSrc === "safebooru" || S.gifSrc === "danbooru")) return S.gifSrc;
  return null;
}

/** Tag suggestions for the last word typed (Danbooru's own list; Gelbooru's for Gelbooru and Safebooru). */
let suggTimer = 0;
function suggest() {
  clearTimeout(suggTimer);
  suggEl.replaceChildren();
  const site = suggSite();
  const word = queryIn.value.split(/\s+/).pop() ?? "";
  if (!site || word.replace(/^-/, "").length < 2) return;
  suggTimer = window.setTimeout(async () => {
    try {
      const list = parseTagSuggest(await getJson(booruSuggestUrl(word.replace(/^-/, ""), site === "danbooru" ? "danbooru" : "gelbooru")));
      if (queryIn.value.split(/\s+/).pop() !== word) return;
      suggEl.replaceChildren(
        ...list.slice(0, 8).map((s) =>
          h(
            "button",
            {
              class: "gb-tag",
              onclick: () => {
                const parts = queryIn.value.split(/\s+/);
                parts[parts.length - 1] = (word.startsWith("-") ? "-" : "") + s.tag;
                queryIn.value = `${parts.join(" ")} `;
                suggEl.replaceChildren();
                queryIn.focus();
              },
            },
            s.tag,
            h("small", {}, s.count >= 1000 ? `${Math.round(s.count / 1000)}k` : String(s.count)),
          ),
        ),
      );
    } catch {
      /* no suggestions */
    }
  }, 250);
}

// ------------------------------------------------------------ downloading

async function download(list: Hit[]) {
  if (!list.length) return;
  if (!isTauri()) return toast(tt("gb.appOnly"), "error");
  if (list.some((x) => x.viaYtdlp) && !(await ensureYtdlp())) return;
  const dir = await targetDir();
  if (!dir) return toast(tt("mp.noDir"), "error");
  // what the folder already has (by the video id in the names) is not downloaded again, in a playlist either
  const have = list.some((x) => x.viaYtdlp) ? await downloadedIds(dir) : new Map<string, string>();
  const archive = have.size ? await writeArchive(dir, have.keys()) : "";
  let n = 0;
  let had = 0;
  for (const hit of list) {
    const id = entryIdOf(hit);
    if (id && have.has(id)) {
      had++;
      continue;
    }
    if (enqueue(hitSpec(hit, dir, { mode: S.ytMode, height: S.ytHeight, audioFormat: S.ytFormat, archive }, { group: "grab" }))) n++;
  }
  const haveNote = had ? tt("gb.have", { n: had }) : "";
  toast(n ? [tt("gb.queued", { n }), haveNote].filter(Boolean).join(" · ") : haveNote || tt("gb.already"));
}

/** A finished download's files onto the clipboard, to paste as files. */
async function copyJobFiles(paths: string[]) {
  try {
    await api.clipboardWriteFiles(paths);
    toast(tt("gb.copiedFile"));
  } catch (err) {
    toast(`${tt("gb.copyFileFail")}: ${errText(err)}`, "error");
  }
}

/** Files of finished downloads into the project (or onto the timeline at the playhead). */
async function filesToProject(paths: string[], timeline: boolean) {
  if (!paths.length) return;
  try {
    const n = timeline ? await placeOnTimeline(paths) : await addToProject(paths);
    toast(n ? tt(timeline ? "gb.onTimeline" : "gb.inProject", { n }) : tt("gb.notMedia"));
  } catch (err) {
    toast(`${tt("gb.failed")}: ${errText(err)}`, "error");
  }
}

function shownHits(): Hit[] {
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  const list = origin ? hits.filter((x) => hitOrigin(x) === origin) : hits;
  if (!words.length) return list;
  return list.filter((x) => {
    const hay = `${x.title} ${x.author ?? ""} ${x.ext ?? ""} ${x.url}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

// ------------------------------------------------------------ rendering

function setBusy(b: boolean, msg: string) {
  busy = b;
  statusEl.textContent = msg;
  statusEl.classList.toggle("busy", b);
}

function seg<T extends string>(items: [T, string][], value: T, set: (v: T) => void): HTMLElement {
  return h(
    "div",
    { class: "gb-seg", role: "radiogroup" },
    ...items.map(([v, l]) => h("button", { class: v === value ? "on" : "", role: "radio", "aria-checked": v === value, onclick: () => set(v) }, l)),
  );
}

function ratingSelect(): HTMLElement {
  const s = select(
    [
      ["safe", tt("gb.rating.safe")],
      ["sensitive", tt("gb.rating.sensitive")],
      ["all", tt("gb.rating.all")],
    ],
    S.rating,
    async (v) => {
      if (v === "all" && !S.adult) {
        const yes = await confirmAdult();
        if (!yes) {
          s.value = S.rating;
          return;
        }
        S.adult = true;
      }
      S.rating = v as Rating;
      save();
    },
  );
  s.classList.add("sel-sm");
  s.title = tt("gb.rating");
  return s;
}

function confirmAdult(): Promise<boolean> {
  return new Promise((res) => {
    let done = false;
    const fin = (v: boolean) => {
      if (done) return;
      done = true;
      d.close();
      res(v);
    };
    const d = dialog(tt("gb.adultTitle"), h("div", { class: "form" }, h("p", {}, tt("gb.adultText"))), [h("button", { class: "btn", onclick: () => fin(false) }, tt("dlg.cancel")), h("button", { class: "btn primary", onclick: () => fin(true) }, tt("gb.adultYes"))], () => fin(false));
  });
}

function sm(el: HTMLSelectElement, tip: string): HTMLSelectElement {
  el.classList.add("sel-sm");
  el.title = tip;
  return el;
}

function renderOpts() {
  const o: (HTMLElement | null)[] = [];
  const rerender = () => {
    save();
    renderOpts();
    suggest();
  };
  if (S.mode === "youtube")
    o.push(
      seg(
        [
          ["youtube", "YouTube"],
          ["soundcloud", "SoundCloud"],
        ],
        S.ytSite,
        (v) => ((S.ytSite = v), rerender()),
      ),
    );
  if (S.mode === "youtube" || S.mode === "link" || S.mode === "all") {
    o.push(
      seg(
        [
          ["video", tt("gb.video")],
          ["audio", tt("gb.audio")],
        ],
        S.ytMode,
        (v) => ((S.ytMode = v), rerender()),
      ),
    );
    o.push(
      S.ytMode === "video"
        ? sm(
            select(
              [
                ["0", tt("gb.best")],
                ["4320", "8K (4320p)"],
                ["2160", "4K (2160p)"],
                ["1440", "2K (1440p)"],
                ["1080", "1080p"],
                ["720", "720p"],
                ["480", "480p"],
                ["360", "360p"],
              ],
              String(S.ytHeight),
              (v) => ((S.ytHeight = Number(v)), save()),
            ),
            tt("gb.quality"),
          )
        : sm(
            select(
              [
                ["mp3", "MP3"],
                ["m4a", "M4A"],
                ["opus", "Opus"],
                ["flac", "FLAC"],
              ],
              S.ytFormat,
              (v) => ((S.ytFormat = v as AudioFormat), save()),
            ),
            tt("mp.format"),
          ),
    );
  }
  if (S.mode === "gif") {
    const srcs: [GifSrc, string][] = [
      ["commons", "Wikimedia Commons"],
      ["gelbooru", "Gelbooru"],
      ["safebooru", "Safebooru"],
      ["danbooru", "Danbooru"],
      ["openverse", "Openverse"],
      ["giphy", S.giphyKey ? "Giphy" : `Giphy (${tt("gb.needKey")})`],
    ];
    o.push(sm(select(srcs, S.gifSrc, (v) => ((S.gifSrc = v as GifSrc), rerender())), tt("gb.source")));
    if (S.gifSrc !== "commons" && S.gifSrc !== "openverse") o.push(ratingSelect());
    if (S.gifSrc === "openverse") o.push(h("small", { class: "gb-note" }, tt("gb.ovNote")));
    if (S.gifSrc === "danbooru" && !S.danKey) o.push(h("small", { class: "gb-note" }, tt("gb.danNote", { n: DANBOORU_FREE_TAGS - 1 })));
  }
  if (S.mode === "all") o.push(ratingSelect());
  if (S.mode === "booru") {
    o.push(
      sm(
        select(
          [
            ["gelbooru", "Gelbooru"],
            ["safebooru", "Safebooru"],
            ["danbooru", "Danbooru"],
          ],
          S.site,
          (v) => ((S.site = v as BooruSite), rerender()),
        ),
        tt("gb.source"),
      ),
      ratingSelect(),
    );
    if (S.site === "danbooru" && !S.danKey) o.push(h("small", { class: "gb-note" }, tt("gb.danNote", { n: DANBOORU_FREE_TAGS })));
  }
  if (S.mode === "files") {
    o.push(
      sm(
        select(
          [
            ["openverse", tt("gb.src.openverse")],
            ["archive", "Internet Archive"],
            ["commons", "Wikimedia Commons"],
            ["web", tt("gb.src.web")],
            ["page", tt("gb.src.page")],
          ],
          S.fileSrc,
          (v) => {
            S.fileSrc = v as FileSrc;
            // Openverse holds pictures and sounds only
            if (S.fileSrc === "openverse" && S.fileType !== "any" && !OPENVERSE_TYPES[S.fileType]) S.fileType = "any";
            rerender();
            queryIn.placeholder = placeholder();
          },
        ),
        tt("gb.source"),
      ),
      sm(
        select(
          [["any", tt("gb.anyType")], ...FILE_TYPES.filter((f) => S.fileSrc !== "openverse" || OPENVERSE_TYPES[f.id]).map((f): [string, string] => [f.id, f.exts.join("/").toUpperCase()])],
          S.fileType,
          (v) => ((S.fileType = v), save()),
        ),
        tt("gb.fileType"),
      ),
    );
    if (S.fileSrc === "openverse") o.push(h("small", { class: "gb-note" }, tt("gb.ovNote")));
    if (S.fileSrc === "web") {
      const siteIn = h("input", { class: "inp gb-site", placeholder: tt("gb.sitePh"), value: S.siteFilter, spellcheck: false, title: tt("gb.siteTip") }) as HTMLInputElement;
      siteIn.addEventListener("input", () => ((S.siteFilter = siteIn.value.trim()), save()));
      siteIn.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.key === "Enter") void search();
      });
      o.push(
        siteIn,
        h(
          "button",
          {
            class: "btn btn-sm",
            title: tt("gb.googleTip"),
            onclick: () => {
              const url = googleUrl(webQuery(queryIn.value, S.fileType === "any" ? "" : S.fileType, S.siteFilter));
              if (isTauri()) void api.openUrl(url);
              else window.open(url, "_blank", "noopener");
            },
          },
          icon("external", 13),
          "Google",
        ),
      );
    }
  }
  optsEl.replaceChildren(...o.filter((x): x is HTMLElement => !!x));
}

function placeholder(): string {
  if (S.mode === "files" && S.fileSrc === "page") return tt("gb.ph.page");
  return tt(`gb.ph.${S.mode}`);
}

function setMode(m: Mode) {
  S.mode = m;
  save();
  closeView();
  hits = [];
  picked.clear();
  pager = { next: null };
  origin = "";
  failures = [];
  searchSeq++;
  setBusy(false, "");
  modeBar.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.m === m));
  queryIn.parentElement!.hidden = m === "link";
  linkIn.hidden = m !== "link";
  queryIn.placeholder = placeholder();
  fillHistory();
  renderOpts();
  render();
  (m === "link" ? linkIn : queryIn).focus();
}

function metaOf(x: Hit): string {
  return [x.entries ? tt("gb.entries", { n: x.entries }) : "", x.ext?.toUpperCase() ?? "", fmtBytes(x.size), x.width && x.height ? `${x.width}×${x.height}` : "", fmtDur(x.duration), x.author ?? "", x.license ?? ""].filter(Boolean).join(" · ");
}

const gotBadge = () => h("span", { class: "gb-got", title: tt("gb.got") }, icon("check", 11));

function card(x: Hit): HTMLElement {
  const on = picked.has(x.id);
  const got = wasDownloaded(x.url);
  const img = x.thumb
    ? (h("img", { src: x.thumb, loading: "lazy", decoding: "async", referrerpolicy: refOf(x), alt: "", draggable: false, onerror: (e: Event) => (e.target as HTMLElement).replaceWith(icon(KIND_ICON[x.kind], 28)) }) as HTMLImageElement)
    : null;
  const thumbEl = h(
    "div",
    { class: "gb-thumb" },
    img ?? icon(KIND_ICON[x.kind], 28),
    x.entries ? h("span", { class: "gb-badge" }, icon("listMusic", 12), String(x.entries)) : null,
    x.duration ? h("span", { class: "gb-dur" }, fmtDur(x.duration)) : null,
    S.mode === "all" ? h("span", { class: "gb-src" }, ORIGIN_NAME[hitOrigin(x)] ?? hitOrigin(x)) : null,
    got ? gotBadge() : null,
  );
  const check = h("button", { class: "gb-check", title: tt("gb.pick"), "aria-label": tt("gb.pick"), "aria-pressed": String(on), tabindex: -1 }, on ? icon("check", 12) : null);
  const el = h(
    "div",
    { class: `gb-card${on ? " on" : ""}${got ? " got" : ""}${x.thumb ? "" : " nothumb"}${x.entries ? " list" : ""}`, title: `${x.title}\n${x.url}`, tabindex: 0, "data-url": x.url },
    thumbEl,
    check,
    h("div", { class: "gb-info" }, h("b", {}, x.title), h("small", {}, metaOf(x))),
    h(
      "div",
      { class: "gb-acts" },
      iconButton("download", tt("gb.download"), (e) => (e.stopPropagation(), void download([x])), "ibtn-sm"),
      x.page ? iconButton("external", tt("gb.openPage"), (e) => (e.stopPropagation(), openPage(x)), "ibtn-sm") : null,
    ),
  );
  const toggle = () => {
    if (picked.has(x.id)) picked.delete(x.id);
    else picked.add(x.id);
    const now = picked.has(x.id);
    el.classList.toggle("on", now);
    check.setAttribute("aria-pressed", String(now));
    check.replaceChildren(...(now ? [icon("check", 12)] : []));
    renderBar();
  };
  check.addEventListener("click", (e) => {
    e.stopPropagation();
    toggle();
  });
  // a click opens the full view; with Ctrl or Shift it picks
  el.addEventListener("click", (e) => (e.ctrlKey || e.metaKey || e.shiftKey ? toggle() : openView(x)));
  el.addEventListener("keydown", (e) => {
    if (e.code === "KeyC" && (e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && fileable(x)) {
      e.preventDefault();
      e.stopPropagation();
      void copyAsFile(x);
      return;
    }
    if (e.code === "KeyC" && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      copyAny(x);
      return;
    }
    if (e.key === " " || e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Enter") openView(x);
      else toggle();
    }
  });
  el.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    showMenu(e.clientX, e.clientY, hitMenu(x, toggle, () => openView(x)));
  });
  // GIFs and video files play while the pointer stays on the card
  const play = hoverSrc(x);
  if (play) {
    let timer = 0;
    let over: HTMLElement | null = null;
    el.addEventListener("mouseenter", () => {
      timer = window.setTimeout(() => {
        if (x.kind === "gif") over = h("img", { class: "gb-hover", src: play, alt: "", referrerpolicy: refOf(x), draggable: false, onerror: () => over?.remove() });
        else {
          const v = h("video", { class: "gb-hover", src: play, preload: "auto", onerror: () => v.remove() }) as HTMLVideoElement;
          v.muted = true;
          v.loop = true;
          v.playsInline = true;
          void v.play().catch(() => {});
          over = v;
        }
        thumbEl.append(over);
      }, 350);
    });
    el.addEventListener("mouseleave", () => {
      clearTimeout(timer);
      if (over instanceof HTMLVideoElement) over.pause();
      over?.remove();
      over = null;
    });
  }
  return el;
}

/** Marks the cards of a finished download as downloaded. */
function markGot(url: string) {
  for (const c of gridEl.querySelectorAll<HTMLElement>(".gb-card")) {
    if (c.dataset.url !== url || c.classList.contains("got")) continue;
    c.classList.add("got");
    c.querySelector(".gb-thumb")?.append(gotBadge());
  }
}

// ------------------------------------------------------------ full view

/** Shows a result full size over the tab: arrows (or ← →) go through the shown results, Space picks, Enter downloads,
 *  Ctrl+C copies the picture. */
function openView(x: Hit) {
  const list = shownHits();
  let i = Math.max(0, list.findIndex((y) => y.id === x.id));
  closeView();
  const stage = h("div", { class: "gb-vstage" });
  const title = h("b", {});
  const meta = h("small", {});
  const count = h("span", { class: "gb-vn" });
  const pickBtn = h("button", { class: "btn btn-sm", onclick: () => togglePick() }) as HTMLButtonElement;
  const pageBtn = iconButton("external", tt("gb.openPage"), () => openPage(list[i]));
  const copyBtn = h("button", { class: "btn btn-sm", title: tt("gb.copyAnyTip"), onclick: () => copyAny(list[i]) }, icon("copy", 13), tt("gb.copy")) as HTMLButtonElement;
  // the file itself (a video, a GIF, a sound, a picture as it is), to paste as a file
  const fileBtn = h("button", { class: "btn btn-sm", title: tt("gb.copyFileTip"), onclick: () => void copyAsFile(list[i]) }, icon("copy", 13), tt("gb.copyFileBtn")) as HTMLButtonElement;
  // a yt-dlp result straight from its file address (when the site's player does not show, or for other sites)
  const streamBtn = h("button", { class: "btn btn-sm", title: tt("gb.streamTip"), onclick: () => void stream() }, icon("play", 13), tt("gb.stream")) as HTMLButtonElement;
  const stream = async () => {
    const y = list[i];
    if (!(await ensureYtdlp())) return;
    streamBtn.disabled = true;
    const label = streamBtn.lastChild!;
    label.textContent = tt("gb.streamWait");
    try {
      const audio = y.kind === "audio";
      const url = streamUrlOf(JSON.parse(await api.grabYtdlpJson(ytStreamArgs(y.url, audio))));
      if (list[i] !== y || !viewEl) return;
      if (!url) throw new Error(tt("gb.noStream"));
      stopMedia(stage);
      stage.replaceChildren(audio ? soundView(y, url) : h("video", { class: "gb-vmedia", src: url, controls: true, autoplay: true, playsinline: true }));
    } catch (err) {
      toast(`${tt("gb.failed")}: ${errText(err)}`, "error");
    } finally {
      streamBtn.disabled = false;
      label.textContent = tt("gb.stream");
    }
  };
  const show = () => {
    const y = list[i];
    const v = viewOf(y);
    stopMedia(stage);
    let media: Element;
    if (v.type === "image") media = h("img", { class: "gb-vmedia", src: v.src, alt: y.title, referrerpolicy: refOf(y), draggable: false });
    else if (v.type === "video") media = h("video", { class: "gb-vmedia", src: v.src, controls: true, autoplay: true, loop: true, playsinline: true });
    else if (v.type === "audio") media = soundView(y, v.src);
    else if (v.type === "embed")
      media = h("iframe", {
        class: `gb-vmedia gb-embed${/soundcloud\.com/.test(v.src) ? " sc" : ""}`,
        src: v.src,
        title: y.title,
        allow: "autoplay; encrypted-media; fullscreen; picture-in-picture",
        allowfullscreen: true,
        referrerpolicy: "strict-origin-when-cross-origin",
      });
    else media = v.src ? h("img", { class: "gb-vmedia small", src: v.src, alt: y.title, referrerpolicy: refOf(y), draggable: false }) : icon(KIND_ICON[y.kind], 64);
    // a big picture comes slowly: its thumbnail shows under it meanwhile
    const low = v.type === "image" && y.thumb && y.thumb !== v.src ? [h("img", { class: "gb-vlow", src: y.thumb, alt: "", referrerpolicy: refOf(y), draggable: false })] : [];
    stage.replaceChildren(...low, media);
    // once the big picture is in, its blurred thumbnail goes, or it shows through and around it
    if (low.length && media instanceof HTMLImageElement) {
      const drop = () => low[0].remove();
      if (media.complete && media.naturalWidth) drop();
      else media.addEventListener("load", drop, { once: true });
    }
    title.textContent = y.title;
    meta.textContent = [ORIGIN_NAME[hitOrigin(y)] ?? "", metaOf(y), wasDownloaded(y.url) ? tt("gb.got") : ""].filter(Boolean).join(" · ");
    count.textContent = `${i + 1} / ${list.length}`;
    pickBtn.textContent = picked.has(y.id) ? tt("gb.unpick") : tt("gb.pick");
    pageBtn.disabled = !y.page;
    // "Copy" for anything; "File" beside it only for a picture, whose "Copy" puts the pixels
    copyBtn.hidden = !copyable(y);
    fileBtn.hidden = !(canCopyPicture(y) && fileable(y));
    streamBtn.hidden = !y.viaYtdlp || !!y.entries || !isTauri() || y.id === "yt:list";
    // the list goes on: its next page comes before the last result is reached
    if (i >= list.length - 3 && pager.next && !busy && !autoStop && list.length === shownHits().length)
      void loadMore(true).then(() => {
        const more = shownHits();
        if (viewEl && more.length > list.length && more.slice(0, list.length).every((z, k) => z === list[k])) {
          list.push(...more.slice(list.length));
          count.textContent = `${i + 1} / ${list.length}`;
        }
      });
  };
  const go = (d: number) => {
    if (list.length < 2) return;
    i = (i + d + list.length) % list.length;
    show();
  };
  const togglePick = () => {
    const y = list[i];
    if (picked.has(y.id)) picked.delete(y.id);
    else picked.add(y.id);
    show();
    render();
  };
  viewEl = h(
    "div",
    { class: "gb-view", role: "dialog", "aria-modal": "true", "aria-label": tt("gb.view"), tabindex: -1 },
    h(
      "div",
      { class: "gb-vbar" },
      h("div", { class: "gb-vtitle" }, title, meta),
      count,
      streamBtn,
      pickBtn,
      copyBtn,
      fileBtn,
      h("button", { class: "btn primary btn-sm", onclick: () => void download([list[i]]) }, icon("download", 13), tt("gb.download")),
      pageBtn,
      iconButton("x", tt("gb.close"), closeView),
    ),
    h("div", { class: "gb-vbody" }, iconButton("left", tt("gb.prev"), () => go(-1), "gb-vnav"), stage, iconButton("right", tt("gb.next"), () => go(1), "gb-vnav")),
  );
  viewEl.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeView();
    else if (e.key === "ArrowLeft") go(-1);
    else if (e.key === "ArrowRight") go(1);
    else if (e.key === " " && !(e.target instanceof HTMLButtonElement)) togglePick();
    else if (e.key === "Enter" && !(e.target instanceof HTMLButtonElement)) void download([list[i]]);
    else if (e.code === "KeyC" && (e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey) void copyAsFile(list[i]);
    // a picture as pixels; anything else as its file
    else if (e.code === "KeyC" && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && !getSelection()?.toString()) copyAny(list[i]);
    else return;
    e.preventDefault();
    e.stopPropagation();
  });
  stage.addEventListener("click", (e) => {
    if (e.target === stage) closeView();
  });
  // what is open: copied or downloaded from its own menu
  stage.addEventListener("contextmenu", (e) => {
    if (e.target instanceof HTMLIFrameElement) return;
    e.preventDefault();
    // after a pick the keys (arrows, Esc, Ctrl+C) still go to the view
    const back = (it: MenuItem): MenuItem => (it.run ? { ...it, run: () => (it.run!(), viewEl?.focus()) } : it);
    showMenu(e.clientX, e.clientY, hitMenu(list[i], togglePick).map(back));
  });
  root!.append(viewEl);
  viewEl.focus();
  show();
}

/** A sound in the full view: its picture (or a note) over the player. */
function soundView(y: Hit, src: string): HTMLElement {
  return h(
    "div",
    { class: "gb-vaudio" },
    y.thumb ? h("img", { src: y.thumb, alt: "", referrerpolicy: refOf(y), draggable: false }) : icon("music", 64),
    h("audio", { src, controls: true, autoplay: true }),
  );
}

/** Stops what plays in an element (an iframe player stops when it is taken out). */
function stopMedia(el: HTMLElement) {
  el.querySelectorAll("video, audio").forEach((m) => (m as HTMLMediaElement).pause());
}

function closeView() {
  if (!viewEl) return;
  stopMedia(viewEl);
  viewEl.remove();
  viewEl = null;
  window.setTimeout(() => autoMore(false), 30);
}

function renderChips() {
  if (S.mode !== "all" || (!hits.length && !failures.length)) {
    chipsEl.hidden = true;
    chipsEl.replaceChildren();
    return;
  }
  chipsEl.hidden = false;
  const counts = new Map<string, number>();
  for (const x of hits) counts.set(hitOrigin(x), (counts.get(hitOrigin(x)) ?? 0) + 1);
  const chip = (id: string, label: string, n: number) =>
    h(
      "button",
      {
        class: `gb-chip${origin === id ? " on" : ""}`,
        role: "tab",
        "aria-selected": String(origin === id),
        onclick: () => {
          origin = id;
          render();
        },
      },
      label,
      h("small", {}, String(n)),
    );
  chipsEl.replaceChildren(
    chip("", tt("gb.allSources"), hits.length),
    ...[...counts].map(([id, n]) => chip(id, ORIGIN_NAME[id] ?? id, n)),
    ...(failures.length ? [h("span", { class: "gb-fail", title: failures.join("\n") }, icon("warn", 12), tt("gb.someFailed", { n: failures.length }))] : []),
  );
}

function renderBar() {
  const list = shownHits();
  const sel = hits.filter((x) => picked.has(x.id));
  barEl.querySelector(".gb-n")!.textContent = hits.length ? tt("gb.results", { n: list.length }) : "";
  const dl = barEl.querySelector(".gb-dl") as HTMLButtonElement;
  dl.disabled = !list.length;
  dl.lastElementChild!.textContent = sel.length ? tt("gb.downloadSel", { n: sel.length }) : tt("gb.downloadAll", { n: list.length });
}

/** Shows the results; `added` (results after the shown ones) only adds their cards. */
function render(added?: Hit[]) {
  if (!gridEl) return;
  const list = shownHits();
  if (added) gridEl.append(...added.map(card));
  else gridEl.replaceChildren(...list.map(card));
  gridEl.classList.toggle("rows", list.length > 0 && list.every((x) => !x.thumb));
  if (!added && !list.length && !busy && !statusEl.textContent)
    gridEl.append(h("div", { class: "gb-empty" }, icon(MODES.find((m) => m.id === S.mode)!.icon, 30), h("p", {}, tt(`gb.hint.${S.mode}`))));
  moreBtn.hidden = !pager.next || !hits.length;
  renderChips();
  renderBar();
  window.setTimeout(() => autoMore(false), 30);
}

function jobRow(j: Job): HTMLElement {
  const share = jobShare(j);
  const sub =
    j.state === "error"
      ? (j.error ?? tt("gb.failed"))
      : j.state === "done"
        ? `${tt("gb.state.done")}${j.files.length > 1 ? ` · ${tt("gb.nFiles", { n: j.files.length })}` : ""}${j.total ? ` · ${fmtBytes(j.total)}` : ""}`
        : j.state === "paused"
          ? [tt("gb.state.paused"), j.received ? (j.total ? `${fmtBytes(j.received)} / ${fmtBytes(j.total)}` : fmtBytes(j.received)) : ""].filter(Boolean).join(" · ")
          : j.state === "running"
          ? [j.items ? `${j.item ?? 0}/${j.items}` : "", j.total ? `${fmtBytes(j.received)} / ${fmtBytes(j.total)}` : fmtBytes(j.received), j.speed ? `${fmtBytes(j.speed)}/s` : "", j.eta ? fmtDur(j.eta) : ""].filter(Boolean).join(" · ") || tt("gb.state.running")
          : tt(`gb.state.${j.state}`);
  const acts: HTMLElement[] = [];
  if (j.state === "queued") acts.push(iconButton("arrowUp", tt("gb.earlier"), () => moveJob(j.id, -1), "ibtn-xs"));
  if ((j.state === "queued" || j.state === "running") && j.group !== "tool") acts.push(iconButton("pause", tt("gb.pause"), () => pauseJob(j.id), "ibtn-xs"));
  if (j.state === "paused") acts.push(iconButton("play", tt("gb.resume"), () => resumeJob(j.id), "ibtn-xs"));
  if (j.state === "queued" || j.state === "running" || j.state === "paused") acts.push(iconButton("x", tt("gb.cancel"), () => cancelJob(j.id), "ibtn-xs"));
  if (j.state === "error" || j.state === "cancelled") acts.push(iconButton("reset", tt("gb.retry"), () => retryJob(j.id), "ibtn-xs"));
  const done = j.state === "done" && j.files.length > 0;
  if (done && j.group !== "tool") acts.push(iconButton("plus", tt("gb.toProject"), () => void filesToProject(j.files, false), "ibtn-xs"));
  if (done) acts.push(iconButton("open", tt("gb.showInFolder"), () => void api.reveal(j.files[j.files.length - 1]).catch(() => {}), "ibtn-xs"));
  if (j.state !== "running" && j.state !== "queued" && j.state !== "paused") acts.push(iconButton("trash", tt("gb.remove"), () => removeJob(j.id), "ibtn-xs"));
  const row = h(
    "div",
    { class: `gb-job ${j.state}`, title: `${j.title}\n${j.url}${j.error ? `\n${j.error}` : ""}` },
    h("span", { class: "gb-job-ic" }, icon(KIND_ICON[j.kind], 14)),
    h("div", { class: "gb-job-m" }, h("b", {}, j.title), h("div", { class: "gb-prog" }, h("i", { style: `width:${Math.round(share * 100)}%` })), h("small", {}, sub)),
    h("div", { class: "gb-job-a" }, ...acts),
  );
  if (done && j.group !== "tool")
    row.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      showMenu(e.clientX, e.clientY, [
        { label: tt("gb.copyJobFile"), disabled: !j.files.length, run: () => void copyJobFiles(j.files) },
        { sep: true },
        { label: tt("gb.toProject"), run: () => void filesToProject(j.files, false) },
        { label: tt("gb.toTimeline"), run: () => void filesToProject(j.files, true) },
        { label: tt("gb.showInFolder"), run: () => void api.reveal(j.files[j.files.length - 1]).catch(() => {}) },
      ]);
    });
  return row;
}

function renderQueue() {
  if (!queueEl) return;
  const s = Q.stats();
  queueHead.textContent = Q.jobs.length ? tt("gb.queueStats", { run: s.running, wait: s.queued, done: s.done, err: s.error }) : tt("gb.queueEmpty");
  // running first, then waiting, then the newest finished
  const order = (j: Job) => (j.state === "running" ? 0 : j.state === "queued" || j.state === "paused" ? 1 : 2);
  const list = [...Q.jobs].map((j, i) => ({ j, i })).sort((a, b) => order(a.j) - order(b.j) || (order(a.j) === 2 ? b.i - a.i : a.i - b.i));
  queueEl.replaceChildren(...list.slice(0, 200).map(({ j }) => jobRow(j)));
}

async function renderDir() {
  const d = await baseDir();
  dirEl.textContent = d || "—";
  dirEl.title = d;
}

async function renderTools() {
  if (!toolsEl) return;
  if (!isTauri()) {
    toolsEl.replaceChildren(h("p", { class: "gb-note" }, tt("gb.appOnly")));
    return;
  }
  const tl = toolsNow() ?? (await getTools());
  toolsEl.replaceChildren(
    h(
      "div",
      { class: "gb-tool" },
      h("span", {}, "yt-dlp"),
      h("small", { title: tl?.ytdlp ?? "" }, tl?.ytdlp ? (tl.ytdlpVersion ?? "✓") : tt("gb.notInstalled")),
      tl?.ytdlp ? h("button", { class: "btn btn-sm", onclick: () => void updateYtdlp().then(() => setTimeout(() => void renderTools(), 500)) }, tt("gb.update")) : h("button", { class: "btn btn-sm", onclick: () => void ensureYtdlp().then(() => renderTools()) }, tt("gb.ytdlpGet")),
      iconButton("open", tt("gb.ytdlpPick"), () => void chooseYtdlp().then(() => renderTools()), "ibtn-sm"),
    ),
    h("div", { class: "gb-tool" }, h("span", {}, "ffmpeg"), h("small", { title: tl?.ffmpeg ?? "" }, tl?.ffmpeg ? "✓" : tt("gb.notInstalled"))),
  );
}

function keysSection(): HTMLElement {
  const inp = (k: "gelKey" | "gelUser" | "danKey" | "danUser" | "giphyKey", ph: string) => {
    const el = h("input", { class: "inp", type: k === "gelUser" || k === "danUser" ? "text" : "password", value: S[k], placeholder: ph, spellcheck: false, autocomplete: "off" }) as HTMLInputElement;
    el.addEventListener("change", () => {
      S[k] = el.value.trim();
      save();
      renderOpts();
    });
    el.addEventListener("keydown", (e) => e.stopPropagation());
    return el;
  };
  return h(
    "details",
    { class: "gb-keys" },
    h("summary", {}, tt("gb.keys")),
    h("p", { class: "gb-note" }, tt("gb.keysNote")),
    h("label", { class: "field" }, h("span", { class: "flabel" }, "Gelbooru API key / user id"), inp("gelKey", "api_key"), inp("gelUser", "user_id")),
    h("label", { class: "field" }, h("span", { class: "flabel" }, "Danbooru login / API key"), inp("danUser", "login"), inp("danKey", "api_key")),
    h("label", { class: "field" }, h("span", { class: "flabel" }, "Giphy API key"), inp("giphyKey", "developers.giphy.com")),
  );
}

export function buildGrab(): HTMLElement {
  modeBar = h(
    "div",
    { class: "gb-modes", role: "tablist" },
    ...MODES.map((m) => h("button", { class: `gb-mode${m.id === S.mode ? " on" : ""}`, role: "tab", "data-m": m.id, onclick: () => setMode(m.id) }, icon(m.icon, 14), tt(`gb.mode.${m.id}`))),
  );
  histList = h("datalist", { id: "gb-hist" }) as HTMLDataListElement;
  queryIn = h("input", { class: "inp gb-q", type: "search", list: "gb-hist", spellcheck: false, autocomplete: "off" }) as HTMLInputElement;
  queryIn.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") {
      suggEl.replaceChildren();
      void search();
    }
  });
  queryIn.addEventListener("input", suggest);
  linkIn = h("textarea", { class: "inp gb-links", rows: 3, spellcheck: false, placeholder: tt("gb.ph.link") }) as HTMLTextAreaElement;
  linkIn.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter" && e.ctrlKey) void search();
  });
  suggEl = h("div", { class: "gb-sugg" });
  optsEl = h("div", { class: "gb-opts" });
  const searchBtn = h("button", { class: "btn primary gb-go", onclick: () => void search() }, icon("search", 14), h("span", {}, tt("gb.search")));
  statusEl = h("span", { class: "gb-status", role: "status" });
  const filterIn = h("input", { class: "inp gb-filter", type: "search", placeholder: tt("gb.filter"), spellcheck: false }) as HTMLInputElement;
  filterIn.addEventListener("input", () => {
    filter = filterIn.value;
    render();
  });
  filterIn.addEventListener("keydown", (e) => e.stopPropagation());
  barEl = h(
    "div",
    { class: "gb-bar" },
    h("span", { class: "gb-n" }),
    statusEl,
    h("span", { class: "grow" }),
    filterIn,
    // the Downloader's own look, apart from the Player's
    h("button", { class: "btn btn-sm gb-look", title: tt("gb.lookTip"), onclick: (e: MouseEvent) => lookMenu(e) }, icon("palette", 14), tt("gb.lookBtn")),
    h(
      "button",
      {
        class: "btn btn-sm",
        onclick: () => {
          const list = shownHits();
          const all = list.every((x) => picked.has(x.id));
          for (const x of list) all ? picked.delete(x.id) : picked.add(x.id);
          render();
        },
      },
      tt("gb.selectAll"),
    ),
    h(
      "button",
      {
        class: "btn primary btn-sm gb-dl",
        onclick: () => {
          const sel = hits.filter((x) => picked.has(x.id));
          void download(sel.length ? sel : shownHits());
        },
      },
      icon("download", 13),
      h("span", {}),
    ),
  );
  chipsEl = h("div", { class: "gb-chips", role: "tablist", hidden: true });
  gridEl = h("div", { class: "gb-grid" });
  moreBtn = h("button", { class: "btn gb-more", hidden: true, onclick: () => void loadMore() }, tt("gb.more")) as HTMLButtonElement;
  const scrollEl = h("div", { class: "gb-scroll" }, gridEl, moreBtn);
  scrollEl.addEventListener("scroll", () => autoMore(true), { passive: true });
  const main = h(
    "div",
    { class: "gb-main" },
    h("div", { class: "gb-top" }, modeBar, h("div", { class: "gb-row" }, h("div", { class: "gb-qwrap" }, queryIn, suggEl), linkIn, searchBtn), optsEl, histList),
    barEl,
    chipsEl,
    scrollEl,
  );

  dirEl = h("span", { class: "gb-dir" });
  queueHead = h("span", { class: "gb-qhead" });
  queueEl = h("div", { class: "gb-queue" });
  toolsEl = h("div", { class: "gb-tools" });
  const perSearch = h("label", { class: "cap-chk" }, h("input", { type: "checkbox", class: "chk", checked: S.perSearch, onchange: (e: Event) => ((S.perSearch = (e.target as HTMLInputElement).checked), save()) }), tt("gb.perSearch"));
  const toProject = h(
    "label",
    { class: "cap-chk", title: tt("gb.toProjectTip") },
    h("input", { type: "checkbox", class: "chk", checked: S.toProject, onchange: (e: Event) => ((S.toProject = (e.target as HTMLInputElement).checked), save()) }),
    tt("gb.toProjectAuto"),
  );
  const rateSel = sm(
    select(
      [
        ["", tt("gb.noLimit")],
        ["256K", "256 KB/s"],
        ["512K", "512 KB/s"],
        ["1M", "1 MB/s"],
        ["2M", "2 MB/s"],
        ["5M", "5 MB/s"],
        ["10M", "10 MB/s"],
      ],
      getRate(),
      (v) => setRate(v),
    ),
    tt("gb.speedTip"),
  );
  const limit = sm(
    select(
      ["1", "2", "3", "4", "6", "8"].map((n): [string, string] => [n, n]),
      String(Q.limit),
      (v) => setLimit(Number(v)),
    ),
    tt("gb.parallel"),
  );
  const side = h(
    "aside",
    { class: "gb-side" },
    h(
      "section",
      { class: "vt-sec" },
      h("h3", {}, tt("gb.dest")),
      h(
        "div",
        { class: "row" },
        icon("folder", 14),
        dirEl,
        iconButton(
          "open",
          tt("gb.choose"),
          async () => {
            if (!isTauri()) return;
            const p = await open({ directory: true, multiple: false, defaultPath: await baseDir() });
            if (typeof p !== "string") return;
            S.dir = p;
            save();
            void renderDir();
          },
          "ibtn-sm",
        ),
        iconButton("external", tt("gb.openFolder"), async () => void api.openPath(await baseDir()).catch(() => toast(tt("gb.noFolderYet"))), "ibtn-sm"),
      ),
      perSearch,
      toProject,
    ),
    h(
      "section",
      { class: "vt-sec gb-qsec" },
      h("h3", {}, tt("gb.queue"), h("span", { class: "grow" }), iconButton("trash", tt("gb.clearDone"), clearFinished, "ibtn-sm")),
      h("div", { class: "row gb-qopts" }, h("span", { class: "flabel" }, tt("gb.parallel")), limit, h("span", { class: "flabel" }, tt("gb.speed")), rateSel),
      queueHead,
      queueEl,
    ),
    h("section", { class: "vt-sec" }, h("h3", {}, tt("gb.tools")), toolsEl, keysSection()),
  );
  root = h("section", { class: "gb", hidden: true, "aria-label": tt("ws.grab") }, main, side);
  applyLook();
  onJobs(() => {
    if (shown) renderQueue();
  });
  onJobEnd((j) => {
    if (j.state !== "done" || j.group !== "grab") return;
    if (gridEl) markGot(j.url);
    if (S.toProject && j.files.length) void addToProject(j.files).catch(() => {});
  });
  setMode(S.mode);
  return root;
}

export function showGrab(v: boolean) {
  if (!root || shown === v) return;
  shown = v;
  root.hidden = !v;
  if (!v) closeView();
  if (v) {
    void renderDir();
    void renderTools();
    renderQueue();
  }
}

/** Addresses dropped or pasted on the tab become a link search. */
export function grabDrop(text: string) {
  const urls = text.split(/\s+/).filter(isUrl);
  if (!urls.length) return;
  setMode("link");
  linkIn.value = urls.join("\n");
  void search();
}
