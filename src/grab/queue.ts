// The download queue: which downloads wait, run, finished or failed, how many run at once, and the progress of all
// of them together. Pure state; grab/jobs.ts starts and stops the real downloads. Tested in tests/paint ("Grab:").
import type { Kind, Progress } from "./parse";

export type JobState = "queued" | "running" | "paused" | "done" | "error" | "cancelled";

export interface JobSpec {
  title: string;
  kind: Kind;
  /** a plain download (curl) or yt-dlp */
  how: "http" | "ytdlp";
  url: string;
  /** the folder it goes to */
  dir: string;
  /** the file name (plain downloads) */
  name?: string;
  /** yt-dlp's arguments */
  args?: string[];
  referer?: string;
  thumb?: string;
  /** who asked: "music" downloads go to the Player's library */
  group?: string;
  /** a playlist name for the files a "music" download brings */
  playlist?: string;
  /** replace a file of the same name (else the download gets a free name) */
  overwrite?: boolean;
}

export interface Job extends JobSpec {
  id: string;
  state: JobState;
  received: number;
  total: number;
  speed: number;
  eta: number;
  item?: number;
  items?: number;
  error?: string;
  /** go on from the part file a pause left (plain downloads; yt-dlp goes on by itself) */
  resume?: boolean;
  /** the files it wrote */
  files: string[];
  added: number;
}

const ACTIVE = (s: JobState) => s === "queued" || s === "running" || s === "paused";

export class DlQueue {
  jobs: Job[] = [];
  private seq = 0;
  constructor(public limit = 3) {}

  get(id: string): Job | undefined {
    return this.jobs.find((j) => j.id === id);
  }

  /** Adds a download; the same address to the same folder that is waiting, running or done is not added twice
   *  (null then). */
  add(spec: JobSpec, now = Date.now()): Job | null {
    const dup = this.jobs.find((j) => j.url === spec.url && j.dir === spec.dir && (ACTIVE(j.state) || j.state === "done"));
    if (dup) return null;
    const job: Job = { ...spec, id: `j${++this.seq}`, state: "queued", received: 0, total: 0, speed: 0, eta: 0, files: [], added: now };
    this.jobs.push(job);
    return job;
  }

  running(): Job[] {
    return this.jobs.filter((j) => j.state === "running");
  }

  /** The downloads to start now (oldest waiting first, up to the limit), marked as running. */
  next(): Job[] {
    const free = Math.max(0, this.limit - this.running().length);
    const start = this.jobs.filter((j) => j.state === "queued").slice(0, free);
    for (const j of start) j.state = "running";
    return start;
  }

  progress(id: string, p: Progress) {
    const j = this.get(id);
    if (!j || j.state !== "running") return;
    // a playlist starts every entry from 0: keep the entry's own numbers
    j.received = p.received;
    j.total = p.total || j.total;
    j.speed = p.speed;
    j.eta = p.eta;
    if (p.item) j.item = p.item;
    if (p.items) j.items = p.items;
  }

  /** A file the download wrote (a playlist writes several). */
  file(id: string, path: string) {
    const j = this.get(id);
    if (j && !j.files.includes(path)) j.files.push(path);
  }

  finish(id: string) {
    const j = this.get(id);
    if (!j || j.state !== "running") return;
    j.state = "done";
    if (j.total) j.received = j.total;
    j.speed = 0;
    j.eta = 0;
  }

  fail(id: string, error: string) {
    const j = this.get(id);
    if (!j || j.state !== "running") return;
    j.state = "error";
    j.error = error;
    j.speed = 0;
  }

  /** Cancels a download (a paused one too); true when it was running (its process has to be stopped). */
  cancel(id: string): boolean {
    const j = this.get(id);
    if (!j || !ACTIVE(j.state)) return false;
    const was = j.state === "running";
    j.state = "cancelled";
    j.speed = 0;
    return was;
  }

  /** Puts a failed or cancelled download back in the queue. */
  retry(id: string) {
    const j = this.get(id);
    if (!j || ACTIVE(j.state) || j.state === "done") return;
    Object.assign(j, { state: "queued", received: 0, total: 0, speed: 0, eta: 0, error: undefined, files: [], resume: false });
  }

  /** Pauses a waiting or running download; true when it was running (its process has to be stopped, its part file
   *  kept). */
  pause(id: string): boolean {
    const j = this.get(id);
    if (!j || (j.state !== "queued" && j.state !== "running")) return false;
    const was = j.state === "running";
    j.state = "paused";
    j.speed = 0;
    j.eta = 0;
    return was;
  }

  /** Puts a paused download back in the queue, to go on where it stopped. */
  resume(id: string) {
    const j = this.get(id);
    if (!j || j.state !== "paused") return;
    j.state = "queued";
    j.resume = j.received > 0;
  }

  /** Moves a waiting download earlier (-1) or later (+1) among the waiting ones. */
  move(id: string, delta: number) {
    const waiting = this.jobs.filter((j) => j.state === "queued");
    const i = waiting.findIndex((j) => j.id === id);
    const k = i + delta;
    if (i < 0 || k < 0 || k >= waiting.length) return;
    const a = this.jobs.indexOf(waiting[i]),
      b = this.jobs.indexOf(waiting[k]);
    [this.jobs[a], this.jobs[b]] = [this.jobs[b], this.jobs[a]];
  }

  remove(id: string) {
    const j = this.get(id);
    if (j && j.state !== "running") this.jobs = this.jobs.filter((x) => x !== j);
  }

  /** Drops the finished, failed and cancelled downloads from the list. */
  clearFinished() {
    this.jobs = this.jobs.filter((j) => ACTIVE(j.state));
  }

  /** Counts, and the share done of what is running or waiting (0..1, by bytes where known). */
  stats() {
    const c = { queued: 0, running: 0, paused: 0, done: 0, error: 0, cancelled: 0 };
    let got = 0,
      all = 0;
    for (const j of this.jobs) {
      c[j.state]++;
      if (ACTIVE(j.state)) {
        got += j.total ? Math.min(j.received, j.total) : 0;
        all += j.total;
      }
    }
    return { ...c, share: all > 0 ? got / all : 0 };
  }
}

/** A job's share done (0..1); a playlist counts its finished entries. */
export function jobShare(j: Pick<Job, "state" | "received" | "total" | "item" | "items">): number {
  if (j.state === "done") return 1;
  const one = j.total > 0 ? Math.min(1, j.received / j.total) : 0;
  if (j.items && j.items > 1 && j.item) return Math.min(1, (j.item - 1 + one) / j.items);
  return one;
}
