// Keeping the tracking quick on a busy computer (a game running beside the stream): when the camera's frames come too
// slowly for a while, one step lighter at a time — first a whole-body model back to MediaPipe's light one, then the
// face's close-up (a second face pass) off. Each step is said in the panel; nothing comes back on by itself.

export type PerfStep = "body" | "crop";

export class PerfGuard {
  private since = -1;
  constructor(
    /** fewer frames a second than this is slow */
    public minFps = 18,
    /** for this long (s) before a step */
    public wait = 6,
  ) {}

  /**
   * The tracking's frames a second now (`now` in seconds) and what can still be made lighter; a step to take, or null.
   * After a step it waits a whole while again before the next.
   */
  next(fps: number, now: number, can: Partial<Record<PerfStep, boolean>>): PerfStep | null {
    if (!(fps < this.minFps)) {
      this.since = -1;
      return null;
    }
    if (this.since < 0) this.since = now;
    if (now - this.since < this.wait) return null;
    this.since = now;
    return can.body ? "body" : can.crop ? "crop" : null;
  }

  reset() {
    this.since = -1;
  }
}
