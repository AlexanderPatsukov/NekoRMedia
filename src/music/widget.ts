// The Player's desktop widget: a small window of its own (always on top, no frame) that shows what plays and
// works it. The sound stays in the main window: the widget is sent the state twice a second and sends back what
// was pressed. With the picture on, it plays the same video file muted, kept in step with the main one.
// A video watched in "From the web" shows there too (its player is worked through YouTube's postMessage interface).
// It opens where it was left (kept by its bottom edge, so it grows upward), the first time in the screen's bottom
// right corner. The page itself is src/widget/main.ts (widget.html).
import { isTauri } from "../backend";

/** The main window's WebView2 arguments (see `additionalBrowserArgs` in tauri.conf.json): timers keep their pace
 * while the window is hidden behind a game, so the avatar keeps drawing for a recording. */
const BROWSER_ARGS = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows";

export const WIDGET_LABEL = "music-widget";
export const STATE_EVENT = "nv-widget-state";
export const CMD_EVENT = "nv-widget-cmd";

export interface WidgetState {
  /** a track is loaded */
  has: boolean;
  title: string;
  sub: string;
  /** the cover (a data: or https: address) or "" */
  art: string;
  playing: boolean;
  /** seconds */
  t: number;
  dur: number;
  rate: number;
  /** the video file's address (the asset protocol) when the track has a picture, else "" */
  video: string;
  /** the Player's colour: [main, light] */
  accent: [string, string];
  /** the widget shows the picture */
  showVideo: boolean;
  /** a video watched in "From the web": its player muted, for the picture ("" when none or a plain file plays) */
  embed: string;
  /** what plays is from the web (no queue: next and previous step through the results) */
  web: boolean;
  /** the Player's look ("yt", "compact", "anime" = BetterTube, "manga" = Anime): the widget wears the same */
  look: string;
  /** the Anime look: how much of the accent (%) goes into its ink-mixed colour */
  inkMix: number;
  /** the Player's volume (0..1) and whether it is muted */
  vol: number;
  muted: boolean;
}

export type WidgetCmd =
  | { cmd: "ready" | "toggle" | "next" | "prev" | "focus" | "back" | "closed" }
  | { cmd: "seek"; t: number }
  | { cmd: "video"; on: boolean }
  | { cmd: "vol"; v: number }
  | { cmd: "mute"; on: boolean };

/** The window's size: with the picture (16:9 over the controls) or the controls alone. */
export const widgetSize = (video: boolean) => (video ? { width: 360, height: 300 } : { width: 360, height: 92 });

/** Where the widget was left, in screen pixels: its left edge, its bottom edge, its width, and its height with the picture. */
export interface WidgetBox {
  x: number;
  bottom: number;
  w: number;
  hVid?: number;
}
const BOX_KEY = "nv.widget.box";

export function loadBox(): WidgetBox | null {
  try {
    const b = JSON.parse(localStorage.getItem(BOX_KEY) ?? "null");
    return b && [b.x, b.bottom, b.w].every((v) => Number.isFinite(v)) && b.w > 100 ? b : null;
  } catch {
    return null;
  }
}
export const saveBox = (b: WidgetBox) => localStorage.setItem(BOX_KEY, JSON.stringify(b));

/** The height (screen pixels) at a width for the controls alone or with the picture (`k`: the screen's scale). */
export const heightFor = (video: boolean, w: number, k: number, box: WidgetBox | null) =>
  Math.round(video ? (box?.hVid ?? w * (9 / 16) + 88 * k) : widgetSize(false).height * k);

interface Area {
  x: number;
  y: number;
  w: number;
  h: number;
  k: number;
}

/** Where to open (in the window options' logical pixels): where it was left when that is still on a screen, else
 *  in the bottom right corner of the screen the app is on. */
async function placeFor(video: boolean): Promise<{ x: number; y: number; width: number; height: number }> {
  const { availableMonitors, currentMonitor, primaryMonitor } = await import("@tauri-apps/api/window");
  const area = (m: Awaited<ReturnType<typeof primaryMonitor>>): Area | null => {
    if (!m) return null;
    const wa = m.workArea ?? { position: m.position, size: m.size };
    return { x: wa.position.x, y: wa.position.y, w: wa.size.width, h: wa.size.height, k: m.scaleFactor || 1 };
  };
  const box = loadBox();
  if (box) {
    const mons = (await availableMonitors().catch(() => [])).map(area).filter((a): a is Area => !!a);
    const cx = box.x + box.w / 2;
    const on = mons.find((a) => cx >= a.x && cx < a.x + a.w && box.bottom > a.y + 40 && box.bottom <= a.y + a.h + 8);
    if (on) {
      const hh = heightFor(video, box.w, on.k, box);
      const top = Math.max(on.y, box.bottom - hh);
      return { x: box.x / on.k, y: top / on.k, width: box.w / on.k, height: hh / on.k };
    }
  }
  const a = area(await currentMonitor().catch(() => null)) ?? area(await primaryMonitor().catch(() => null));
  const size = widgetSize(video);
  if (!a) return { x: 40, y: 40, ...size };
  const m = 16;
  return { x: (a.x + a.w) / a.k - size.width - m, y: (a.y + a.h) / a.k - size.height - m, ...size };
}

let isOpen = false;
let wired = false;

export const widgetOpen = () => isOpen;

/** Opens the widget (or brings it forward); `onCmd` gets what is pressed in it. */
export async function openWidget(video: boolean, onCmd: (c: WidgetCmd) => void): Promise<void> {
  if (!isTauri()) throw new Error("no-tauri");
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  if (!wired) {
    wired = true;
    const { listen } = await import("@tauri-apps/api/event");
    await listen<WidgetCmd>(CMD_EVENT, (e) => {
      if (e.payload.cmd === "closed") isOpen = false;
      else isOpen = true;
      onCmd(e.payload);
    });
  }
  const old = await WebviewWindow.getByLabel(WIDGET_LABEL);
  if (old) {
    isOpen = true;
    await old.setFocus().catch(() => {});
    return;
  }
  const place = await placeFor(video).catch(() => widgetSize(video));
  const w = new WebviewWindow(WIDGET_LABEL, {
    url: "widget.html",
    title: "NekoRMedia",
    ...place,
    minWidth: 260,
    minHeight: 84,
    alwaysOnTop: true,
    decorations: false,
    resizable: true,
    // a double click on its drag regions (most of it) would fill the screen, with no frame to undo it
    maximizable: false,
    skipTaskbar: true,
    focus: true,
    // the same as the main window's (tauri.conf.json): WebView2 windows sharing a profile must start with the same ones
    ...({ additionalBrowserArgs: BROWSER_ARGS } as object),
  });
  await new Promise<void>((res, rej) => {
    void w.once("tauri://created", () => res());
    void w.once("tauri://error", (e) => rej(new Error(String(e.payload))));
  });
  isOpen = true;
  void w.once("tauri://destroyed", () => {
    isOpen = false;
    onCmd({ cmd: "closed" });
  });
}

export async function closeWidget(): Promise<void> {
  if (!isTauri()) return;
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const w = await WebviewWindow.getByLabel(WIDGET_LABEL);
  isOpen = false;
  await w?.close().catch(() => {});
}

/** Sends the state to the widget (only while it is open). */
export async function pushWidget(s: WidgetState): Promise<void> {
  if (!isOpen || !isTauri()) return;
  const { emitTo } = await import("@tauri-apps/api/event");
  await emitTo(WIDGET_LABEL, STATE_EVENT, s).catch(() => {});
}
