// A live timeline clip: the scene linked to a clip of the video timeline, rendered again by itself a moment after
// each change (with the fast engine unless asked otherwise), the new render put into the same clip. An edit during
// a render cancels it and starts over once the edits settle.
import type { Scene3 } from "./model";
import type { Job } from "./render";

export type LiveState = "off" | "idle" | "waiting" | "rendering";

export interface LiveDeps {
  /** renders a copy of the scene to a file (a video for an animation, a picture for one frame) */
  render(s: Scene3, job: Job): Promise<string>;
  /** puts the file on the timeline: into clip `clipId` while it is there, else as a new clip; returns the clip's id */
  place(path: string, clipId: string | null): Promise<string | null>;
}

export class Live {
  state: LiveState = "off";
  private timer: ReturnType<typeof setTimeout> | null = null;
  private job: Job | null = null;
  onState?: (s: LiveState) => void;
  onError?: (e: unknown) => void;

  constructor(
    private deps: LiveDeps,
    private scene: () => Scene3,
    public delay = 1500,
  ) {}

  private set(st: LiveState) {
    if (this.state === st) return;
    this.state = st;
    this.onState?.(st);
  }

  /** After an edit: a render a moment later (the one running now is dropped). */
  changed() {
    if (!this.scene().live?.on) return this.stop();
    if (this.timer) clearTimeout(this.timer);
    if (this.job) this.job.cancel = true;
    this.set("waiting");
    this.timer = setTimeout(() => void this.run(), this.delay);
  }

  /** Turned off (or the scene changed): nothing more is rendered. */
  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.job) this.job.cancel = true;
    this.set(this.scene().live?.on ? "idle" : "off");
  }

  /** Renders now. */
  async run(): Promise<void> {
    this.timer = null;
    const s0 = this.scene();
    const live = s0.live;
    if (!live?.on) return this.set("off");
    if (this.job) this.job.cancel = true;
    const job: Job = { cancel: false };
    this.job = job;
    this.set("rendering");
    try {
      const s = structuredClone(s0);
      if (live.fast !== false) {
        s.render.engine = "raster";
        // the plate stays out of it: the clip goes over the video on the timeline
        if (s.plate) s.plate.inRender = false;
      }
      const path = await this.deps.render(s, job);
      if (job.cancel) return;
      const id = await this.deps.place(path, live.clipId);
      // (the scene may have been replaced meanwhile: the clip is this scene's)
      if (this.scene() === s0 && s0.live) s0.live.clipId = id;
      if (!job.cancel) this.set("idle");
    } catch (e) {
      if (job.cancel) return;
      this.set("idle");
      this.onError?.(e);
    } finally {
      if (this.job === job) this.job = null;
    }
  }
}
