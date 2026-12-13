// A whole-body keypoint model (RTMW or ViTPose, see wholebody.ts), run natively by the app (ml.ts: DirectML on the
// graphics card, else all CPU cores), so the WebView's main thread only shrinks the picture and reads the points.
// It answers like the worker it replaced (init, then a frame whenever the last one is done; never a queue), so the
// tracker drives it the same way. The app's own threads do the work, so no Web Worker is needed for it.
import { NativeModel } from "../ml";
import { WB_N, decodeHeatmap, decodeSimcc, toInput, type WholeKind } from "./wholebody";

export type ToBody =
  /** path: the model file, which the app reads itself */
  { type: "init"; path: string; kind: WholeKind; w: number; h: number } | { type: "frame"; bitmap: ImageBitmap; ts: number };

export type FromBody =
  | { type: "ready"; delegate: string }
  | { type: "error"; message: string }
  /** points: 133 × (x, y in the model's pixels, score) */
  | { type: "result"; ts: number; points: Float32Array; ms: number };

/** The body model, driven by messages as the worker was. */
export class BodyNet {
  onmessage: ((ev: { data: FromBody }) => void) | null = null;
  onerror: ((ev: { message: string }) => void) | null = null;
  private net: NativeModel | null = null;
  private kind: WholeKind = "simcc";
  private W = 192;
  private H = 256;
  private ctx: OffscreenCanvasRenderingContext2D | null = null;
  private gone = false;

  private post(m: FromBody) {
    if (!this.gone) queueMicrotask(() => this.onmessage?.({ data: m }));
  }

  postMessage(m: ToBody) {
    if (m.type === "init") this.init(m).catch((e) => this.post({ type: "error", message: String(e) }));
    else void this.frame(m);
  }

  terminate() {
    this.gone = true;
    this.net?.close();
    this.net = null;
  }

  private async init(m: Extract<ToBody, { type: "init" }>) {
    this.kind = m.kind;
    this.W = m.w;
    this.H = m.h;
    const net = await NativeModel.open({ path: m.path });
    if (this.gone) return net.close();
    this.net = net;
    this.ctx = new OffscreenCanvas(m.w, m.h).getContext("2d", { willReadFrequently: true });
    // the panel's word for it, as before: the graphics card, or the CPU
    this.post({ type: "ready", delegate: net.backend === "CPU" ? "CPU" : net.backend });
  }

  private async frame(m: Extract<ToBody, { type: "frame" }>) {
    const t0 = performance.now();
    try {
      const net = this.net,
        ctx = this.ctx;
      if (!net || !ctx) throw new Error("not ready");
      const { W, H } = this;
      ctx.drawImage(m.bitmap, 0, 0, W, H);
      const px = ctx.getImageData(0, 0, W, H).data;
      const out = await net.run(toInput(px, W, H), [1, 3, H, W]);
      let points: Float32Array;
      if (this.kind === "simcc") {
        const [sx, sy] = out;
        points = decodeSimcc(sx.data, sy.data, WB_N, sx.dims[2] / W);
      } else {
        const hm = out[0];
        points = decodeHeatmap(hm.data, WB_N, hm.dims[3], hm.dims[2], W / hm.dims[3]);
      }
      this.post({ type: "result", ts: m.ts, points, ms: performance.now() - t0 });
    } catch (e) {
      this.post({ type: "error", message: String(e) });
    } finally {
      m.bitmap.close();
    }
  }
}
