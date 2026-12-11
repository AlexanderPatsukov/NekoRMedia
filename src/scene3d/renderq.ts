// The render queue: scenes put aside to render one after another (each a copy of the scene as it was when added),
// kept in a file in the work folder. The queue file is written as each frame finishes, so after a crash (or the app
// closed) the queue is found unfinished on the next start and goes on from the first frame not yet on disk.
import type { Scene3 } from "./model";
import type { Job } from "./render";

export interface QItem {
  id: string;
  name: string;
  kind: "anim" | "still";
  /** the copy of the scene (an .nv3d file) */
  scene: string;
  /** the frames' folder (an animation), or the picture (a still) */
  out: string;
  /** the WebM the frames are joined into (an animation) */
  video: string | null;
  state: "waiting" | "running" | "done" | "failed" | "stopped";
  /** frames finished (as last written) and how many in all */
  done: number;
  total: number;
  error?: string;
  added: number;
}

/** What the queue works through: the files, and the render itself (render.ts and the backend in the app). */
export interface QDeps {
  read: (path: string) => Promise<string | null>;
  write: (path: string, text: string) => Promise<void>;
  /** renders an item, skipping the frames whose files are there; `frame` after each frame */
  render: (it: QItem, s: Scene3, job: Job, frame: (done: number) => void) => Promise<void>;
}

export class RenderQueue {
  items: QItem[] = [];
  running: QItem | null = null;
  job: Job | null = null;
  /** after any change (for the queue's window) */
  onChange?: () => void;
  constructor(
    private deps: QDeps,
    /** the queue file */
    readonly file: string,
  ) {}

  /** Reads the queue file. Items left running are what a crash interrupted: they go back to waiting. Returns them. */
  async load(): Promise<QItem[]> {
    const txt = await this.deps.read(this.file).catch(() => null);
    let items: QItem[] = [];
    try {
      items = txt ? (JSON.parse(txt) as QItem[]) : [];
    } catch {
      items = [];
    }
    this.items = Array.isArray(items) ? items : [];
    const cut = this.items.filter((it) => it.state === "running");
    cut.forEach((it) => (it.state = "waiting"));
    this.onChange?.();
    return cut;
  }

  /** The items not finished yet (waiting, interrupted, stopped). */
  unfinished(): QItem[] {
    return this.items.filter((it) => it.state === "waiting" || it.state === "running" || it.state === "stopped");
  }

  private save() {
    this.onChange?.();
    return this.deps.write(this.file, JSON.stringify(this.items, null, 1));
  }

  /** Adds a scene (its copy written beside the queue file). */
  async add(s: Scene3, kind: QItem["kind"], scenePath: string, out: string, video: string | null): Promise<QItem> {
    await this.deps.write(scenePath, JSON.stringify(s));
    const it: QItem = {
      id: `q${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      name: s.name || "scene",
      kind,
      scene: scenePath,
      out,
      video,
      state: "waiting",
      done: 0,
      total: kind === "still" ? 1 : s.end - s.start + 1,
      added: Date.now(),
    };
    this.items.push(it);
    await this.save();
    return it;
  }

  async remove(id: string) {
    if (this.running?.id === id) this.stop();
    this.items = this.items.filter((it) => it.id !== id);
    await this.save();
  }

  async clearDone() {
    this.items = this.items.filter((it) => it.state !== "done");
    await this.save();
  }

  /** Moves an item up or down the queue. */
  async move(id: string, by: number) {
    const i = this.items.findIndex((it) => it.id === id);
    const j = Math.max(0, Math.min(this.items.length - 1, i + by));
    if (i < 0 || i === j) return;
    const [it] = this.items.splice(i, 1);
    this.items.splice(j, 0, it);
    await this.save();
  }

  /** Stops the running item (it stays in the queue, to go on later). */
  stop() {
    if (this.job) this.job.cancel = true;
  }

  /**
   * Renders the waiting items in order (the stopped ones too when `all`), each going on from the frames already on
   * disk. Returns when the queue is through or stopped.
   */
  async run(all = true, progress?: Job["progress"]): Promise<void> {
    if (this.running) return;
    for (;;) {
      const it = this.items.find((x) => x.state === "waiting" || (all && x.state === "stopped"));
      if (!it) return;
      const job: Job = { cancel: false, progress };
      this.job = job;
      this.running = it;
      it.state = "running";
      it.error = undefined;
      await this.save();
      try {
        const txt = await this.deps.read(it.scene);
        if (!txt) throw new Error("scene file missing");
        const s = JSON.parse(txt) as Scene3;
        s.tracks ??= [];
        await this.deps.render(it, s, job, (done) => {
          it.done = done;
          void this.save();
        });
        it.state = "done";
        it.done = it.total;
      } catch (e) {
        it.state = job.cancel ? "stopped" : "failed";
        if (!job.cancel) it.error = String((e as Error)?.message ?? e);
      } finally {
        this.running = null;
        this.job = null;
        await this.save();
      }
      if (job.cancel) return;
    }
  }
}
