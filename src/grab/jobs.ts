// Downloads for the Downloader and Player tabs: one queue (grab/queue.ts) whose jobs run in the Rust side
// (src-tauri/src/grab.rs, curl or yt-dlp), their output lines read for progress and finished files. Also yt-dlp
// itself: found, or fetched once the user agrees in a dialog.
import { open } from "@tauri-apps/plugin-dialog";
import { api, isTauri, onEvent, type GrabTools } from "../backend";
import { t, type I18nKey } from "../i18n";
import { dialog, h, toast } from "../ui";
import { DlQueue, type Job, type JobSpec } from "./queue";
import { archiveText, fileNameOf, isPlaylistUrl, mediaIdOfPath, parseCurlMeter, parseYtFile, parseYtProgress, rememberUrl, ytError, ytdlpArgs, type AudioFormat, type Hit, type YtMode } from "./parse";

const tt = (k: string, p?: Record<string, string | number>) => t(k as I18nKey, p);

export const Q = new DlQueue(Number(localStorage.getItem("nv.grab.limit")) || 3);

export function setLimit(n: number) {
  Q.limit = Math.max(1, Math.min(8, Math.round(n)));
  try {
    localStorage.setItem("nv.grab.limit", String(Q.limit));
  } catch {
    /* not kept */
  }
  pump();
}

// ------------------------------------------------------------ settings kept on this computer

const keep = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* not kept */
  }
};

/** The speed limit for every download ("" = none, else "500K", "2M"…). */
let rate = localStorage.getItem("nv.grab.rate") ?? "";
export const getRate = () => rate;
export function setRate(r: string) {
  rate = /^\d{1,6}[KM]?$/.test(r) ? r : "";
  keep("nv.grab.rate", rate);
}

/** Addresses already downloaded (cards show a mark). */
let got: string[] = (() => {
  try {
    return JSON.parse(localStorage.getItem("nv.grab.got") ?? "[]");
  } catch {
    return [];
  }
})();
let gotSet = new Set(got);
export const wasDownloaded = (url: string) => gotSet.has(url);

const subs = new Set<() => void>();
const fileSubs = new Set<(j: Job, path: string) => void>();
const endSubs = new Set<(j: Job) => void>();

/** Called (at most once a frame) when any download changes. */
export function onJobs(fn: () => void): () => void {
  subs.add(fn);
  return () => subs.delete(fn);
}
/** Called for each file a download writes. */
export function onJobFile(fn: (j: Job, path: string) => void): () => void {
  fileSubs.add(fn);
  return () => fileSubs.delete(fn);
}
/** Called when a download ends (done, failed or cancelled). */
export function onJobEnd(fn: (j: Job) => void): () => void {
  endSubs.add(fn);
  return () => endSubs.delete(fn);
}

let frame = 0;
function changed() {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    subs.forEach((f) => f());
  });
}

const tails = new Map<string, string[]>();
/** where a resumed plain download went on from (curl's meter counts from there) */
const offsets = new Map<string, number>();
/** paused while running: their process is still stopping */
const stopping = new Set<string>();
/** resumed before their process had stopped: started once it has */
const resumeLater = new Set<string>();
let listening: Promise<void> | null = null;

function listen(): Promise<void> {
  listening ??= (async () => {
    await onEvent<{ id: string; line: string }>("grab-line", ({ id, line }) => onLine(id, line));
    await onEvent<{ id: string; ok: boolean; cancelled: boolean; paused?: boolean; error: string }>("grab-end", onEnd);
  })();
  return listening;
}

function onLine(id: string, line: string) {
  const j = Q.get(id);
  if (!j) return;
  const tail = tails.get(id) ?? [];
  tail.push(line);
  if (tail.length > 40) tail.shift();
  tails.set(id, tail);
  if (line.startsWith("NVRESUME ")) {
    offsets.set(id, Number(line.slice(9)) || 0);
    return;
  }
  const yt = parseYtProgress(line);
  const p = yt ?? parseCurlMeter(line);
  const off = yt ? 0 : (offsets.get(id) ?? 0);
  if (p && off) {
    p.received += off;
    if (p.total) p.total += off;
  }
  if (p) Q.progress(id, p);
  else if (line.startsWith("NVSIZE ") && !j.total) j.received = Number(line.slice(7)) || j.received;
  const f = parseYtFile(line);
  if (f) {
    Q.file(id, f);
    fileSubs.forEach((fn) => fn(j, f));
  }
  changed();
}

function onEnd(e: { id: string; ok: boolean; cancelled: boolean; paused?: boolean; error: string }) {
  const j = Q.get(e.id);
  const tail = tails.get(e.id) ?? [];
  stopping.delete(e.id);
  offsets.delete(e.id);
  tails.delete(e.id);
  if (j && e.paused) {
    if (resumeLater.delete(e.id)) Q.resume(e.id);
  } else if (j) {
    if (e.ok) {
      Q.finish(e.id);
      // a tool, or a file brought only to copy it, is not a download of the user's
      if (j.group !== "tool" && j.group !== "copy") {
        got = rememberUrl(got, j.url);
        gotSet = new Set(got);
        keep("nv.grab.got", JSON.stringify(got));
      }
    } else if (!e.cancelled) Q.fail(e.id, e.error || ytError(tail) || tt("gb.failed"));
    endSubs.forEach((fn) => fn(j));
  }
  pump();
  changed();
}

const join = (dir: string, name: string) => `${dir.replace(/[\\/]+$/, "")}\\${name}`;
/** The file a plain download is written to (its part file is this plus ".<id>.part"). */
const partBase = (j: Job) => join(j.dir, j.name || "file");

function pump() {
  for (const j of Q.next()) void start(j);
  changed();
}

async function start(j: Job) {
  try {
    if (j.how === "http") await api.grabFetch(j.id, j.url, partBase(j), j.referer ?? "", !!j.overwrite, !!j.resume, j.group === "tool" ? "" : rate);
    else await api.grabYtdlp(j.id, rate && j.group !== "tool" ? ["-r", rate, ...(j.args ?? [])] : (j.args ?? []));
  } catch (err) {
    Q.fail(j.id, String(err));
    endSubs.forEach((fn) => fn(j));
    pump();
  }
}

/** Adds a download to the queue (null when it is there already). */
export function enqueue(spec: JobSpec): Job | null {
  if (!isTauri()) {
    toast(tt("gb.appOnly"), "error");
    return null;
  }
  const j = Q.add(spec);
  if (j) void listen().then(pump);
  changed();
  return j;
}

export function cancelJob(id: string) {
  const j = Q.get(id);
  const wasPaused = j?.state === "paused";
  resumeLater.delete(id);
  if (Q.cancel(id)) void api.grabCancel(id);
  // a paused plain download leaves its part file behind
  if (j && wasPaused && j.how === "http" && !stopping.has(id)) void api.removeFile(`${partBase(j)}.${id}.part`).catch(() => {});
  pump();
}

export function pauseJob(id: string) {
  if (Q.pause(id)) {
    stopping.add(id);
    void api.grabPause(id);
  }
  pump();
}

export function resumeJob(id: string) {
  if (stopping.has(id)) resumeLater.add(id);
  else {
    Q.resume(id);
    void listen().then(pump);
  }
  changed();
}

export function retryJob(id: string) {
  Q.retry(id);
  void listen().then(pump);
}

export function removeJob(id: string) {
  Q.remove(id);
  changed();
}

export function clearFinished() {
  Q.clearFinished();
  changed();
}

export function moveJob(id: string, delta: number) {
  Q.move(id, delta);
  changed();
}

/** Resolves when a job ends. */
export function whenDone(id: string): Promise<Job> {
  return new Promise((res) => {
    const off = onJobEnd((j) => {
      if (j.id !== id) return;
      off();
      res(j);
    });
  });
}

export interface YtChoice {
  mode: YtMode;
  height: number;
  audioFormat: AudioFormat;
  /** H.264 video, for the Player */
  compat?: boolean;
  /** yt-dlp's download archive (writeArchive): what is already on disk is not downloaded again */
  archive?: string;
}

/** The download for a search result: yt-dlp for a video page, a plain download for a file. */
export function hitSpec(hit: Hit, dir: string, yt: YtChoice, extra: Partial<JobSpec> = {}): JobSpec {
  if (hit.viaYtdlp) {
    const playlist = !!hit.entries || isPlaylistUrl(hit.url);
    return {
      title: hit.title,
      kind: yt.mode === "audio" ? "audio" : "video",
      how: "ytdlp",
      url: hit.url,
      dir,
      thumb: hit.thumb,
      args: ytdlpArgs({ url: hit.url, dir, mode: yt.mode, height: yt.height, audioFormat: yt.audioFormat, playlist, compat: yt.compat, archive: yt.archive }),
      ...extra,
    };
  }
  return { title: hit.title, kind: hit.kind, how: "http", url: hit.url, dir, name: fileNameOf(hit), referer: hit.referer, thumb: hit.thumb, ...extra };
}

// ------------------------------------------------------------ what was downloaded before

const MEDIA_EXTS = ["mp3", "m4a", "opus", "ogg", "oga", "flac", "wav", "aac", "webm", "mp4", "mkv", "mov", "m4v"];

/** The downloads in a folder (and the folders in it), by the video id in their names: id -> path. */
export async function downloadedIds(dir: string): Promise<Map<string, string>> {
  const m = new Map<string, string>();
  if (!isTauri() || !dir) return m;
  const files = await api.grabScan([dir], MEDIA_EXTS).catch(() => []);
  for (const f of files) {
    const id = mediaIdOfPath(f.path);
    if (id && !m.has(id)) m.set(id, f.path);
  }
  return m;
}

/** yt-dlp's download archive for a folder, written from what is in it now (so a file deleted since comes again);
 *  yt-dlp skips what it lists and adds what it fetches. Its path, or "" when it could not be written. */
export async function writeArchive(dir: string, ids: Iterable<string>): Promise<string> {
  const path = `${dir}\\.nekor-archive.txt`;
  try {
    await api.writeText(path, archiveText(ids));
    return path;
  } catch {
    return "";
  }
}

// ------------------------------------------------------------ tools

let tools: GrabTools | null = null;
let toolsAsk: Promise<GrabTools | null> | null = null;

/** Where yt-dlp, ffmpeg and the user's Music and Downloads folders are (null outside the app). */
export function getTools(force = false): Promise<GrabTools | null> {
  if (!isTauri()) return Promise.resolve(null);
  if (force || !toolsAsk) {
    toolsAsk = api
      .grabTools()
      .then((x) => (tools = x))
      .catch(() => null);
  }
  return toolsAsk;
}

export const toolsNow = () => tools;

/** yt-dlp's official build (public domain, Unlicense). */
export const YTDLP_URL = "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe";

/** yt-dlp is there, or the user agreed to fetch it and it came. */
export async function ensureYtdlp(): Promise<boolean> {
  if (!isTauri()) {
    toast(tt("gb.appOnly"), "error");
    return false;
  }
  const tl = await getTools();
  if (tl?.ytdlp) return true;
  if (!tl) return false;
  return new Promise<boolean>((resolve) => {
    let done = false;
    const finish = (v: boolean) => {
      if (done) return;
      done = true;
      d.close();
      resolve(v);
    };
    const bar = h("i", {});
    const prog = h("div", { class: "gb-prog", hidden: true }, bar);
    const note = h("p", { class: "gb-note" });
    const getBtn = h("button", { class: "btn primary" }, tt("gb.ytdlpGet")) as HTMLButtonElement;
    getBtn.onclick = async () => {
      getBtn.disabled = true;
      prog.hidden = false;
      const j = enqueue({ title: "yt-dlp.exe", kind: "file", how: "http", url: YTDLP_URL, dir: tl.toolsDir, name: "yt-dlp.exe", overwrite: true, group: "tool" });
      if (!j) {
        getBtn.disabled = false;
        return;
      }
      const off = onJobs(() => {
        bar.style.width = `${Math.round((j.total ? j.received / j.total : 0) * 100)}%`;
      });
      const end = await whenDone(j.id);
      off();
      if (end.state === "done" && (await getTools(true))?.ytdlp) {
        toast(tt("gb.ytdlpReady"));
        finish(true);
      } else {
        note.textContent = `${tt("gb.failed")}: ${end.error ?? ""}`;
        getBtn.disabled = false;
      }
    };
    const body = h(
      "div",
      { class: "form gb-consent" },
      h("p", {}, tt("gb.ytdlpWhy")),
      h(
        "dl",
        { class: "gb-facts" },
        h("dt", {}, tt("gb.file")),
        h("dd", {}, "yt-dlp.exe"),
        h("dt", {}, tt("gb.from")),
        h("dd", {}, "github.com/yt-dlp/yt-dlp (releases/latest)"),
        h("dt", {}, tt("gb.size")),
        h("dd", {}, tt("gb.ytdlpSize")),
        h("dt", {}, tt("gb.license")),
        h("dd", {}, "Unlicense (public domain)"),
        h("dt", {}, tt("gb.saveTo")),
        h("dd", {}, tl.toolsDir),
      ),
      h("p", { class: "gb-note" }, tt("gb.ytdlpOwn")),
      prog,
      note,
    );
    const d = dialog(
      tt("gb.ytdlpTitle"),
      body,
      [
        h("button", { class: "btn", onclick: () => finish(false) }, tt("dlg.cancel")),
        h(
          "button",
          {
            class: "btn",
            onclick: async () => {
              // the user's own copy: put yt-dlp.exe in the tools folder, then check again
              await api.writeText(`${tl.toolsDir}\\README.txt`, "Put yt-dlp.exe here (https://github.com/yt-dlp/yt-dlp).\r\n").catch(() => {});
              await api.openPath(tl.toolsDir).catch(() => {});
              const again = await getTools(true);
              if (again?.ytdlp) finish(true);
            },
          },
          tt("gb.ytdlpFolder"),
        ),
        h(
          "button",
          {
            class: "btn",
            onclick: async () => {
              if (await chooseYtdlp()) finish(true);
            },
          },
          tt("gb.ytdlpPick"),
        ),
        getBtn,
      ],
      () => finish(false),
    );
  });
}

/** The user's own yt-dlp.exe, picked on disk (kept in tools/ytdlp-path.txt); true when it is the one used now. */
export async function chooseYtdlp(): Promise<boolean> {
  if (!isTauri()) return false;
  const p = await open({ multiple: false, directory: false, filters: [{ name: "yt-dlp", extensions: ["exe"] }] });
  if (typeof p !== "string") return false;
  try {
    await api.grabSetYtdlp(p);
  } catch (err) {
    toast(String(err), "error");
    return false;
  }
  const tl = await getTools(true);
  if (tl?.ytdlp) toast(tt("gb.ytdlpSet", { v: tl.ytdlpVersion ?? "" }));
  return !!tl?.ytdlp;
}

/** Updates yt-dlp in place (yt-dlp -U), as a job in the queue. */
export async function updateYtdlp() {
  if (!(await ensureYtdlp())) return;
  const j = enqueue({ title: tt("gb.ytdlpUpdate"), kind: "file", how: "ytdlp", url: `ytdlp-update:${Date.now()}`, dir: "", args: ["-U"], group: "tool" });
  if (j) void whenDone(j.id).then(() => getTools(true));
}
