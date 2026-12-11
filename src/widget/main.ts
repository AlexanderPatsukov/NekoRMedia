// The desktop widget's page (widget.html): what the Player plays, its buttons and its progress, in a small window of
// its own that stays on top. The main window sends the state (music/widget.ts); this page only shows it and sends
// back what is pressed. With the picture on, the same video file plays here muted, kept in step with the main one
// (for a video watched in "From the web": YouTube's player, muted, kept in step the same way). Where the window is
// left is kept for the next time; the arrow (or a double click on the picture) goes back to the app.
import "@fontsource-variable/inter";
import "./widget.css";
import { emitTo, listen } from "@tauri-apps/api/event";
import { getCurrentWindow, PhysicalPosition, PhysicalSize } from "@tauri-apps/api/window";
import { t, type I18nKey } from "../i18n";
import { h, icon } from "../ui";
import { CMD_EVENT, heightFor, loadBox, saveBox, STATE_EVENT, type WidgetCmd, type WidgetState } from "../music/widget";
import { YtLink } from "../music/ytweb";

const tt = (k: string, p?: Record<string, string | number>) => t(k as I18nKey, p);
const win = getCurrentWindow();
const send = (c: WidgetCmd) => void emitTo("main", CMD_EVENT, c).catch(() => {});

let st: WidgetState | null = null;
let lastVid: boolean | null = null;
/** when the state came (performance.now()), to move the time on between two states */
let gotAt = 0;
let pinned = true;
let videoSrc = "";
let embedSrc = "";
let yt: YtLink | null = null;
let lastSeek = 0;

const fmt = (s: number) => {
  if (!Number.isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60);
  const x = Math.floor(s % 60);
  return m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}:${String(x).padStart(2, "0")}` : `${m}:${String(x).padStart(2, "0")}`;
};

function btn(name: Parameters<typeof icon>[0], title: string, run: () => void, cls = "") {
  return h("button", { class: `wg-btn ${cls}`, title, "aria-label": title, onclick: run }, icon(name, 15));
}

const video = h("video", { class: "wg-video", muted: true, playsInline: true, disablePictureInPicture: true }) as HTMLVideoElement;
video.muted = true;
const pic = h("div", { class: "wg-pic", "data-tauri-drag-region": "", title: tt("mp.wgDblBack") }, video);
const art = h("div", { class: "wg-art", "data-tauri-drag-region": "", title: tt("mp.wgDblBack") });
for (const el of [pic, art]) el.addEventListener("dblclick", () => send({ cmd: "focus" }));
const title = h("b", { "data-tauri-drag-region": "" });
const sub = h("small", { "data-tauri-drag-region": "" });
const playBtn = h("button", { class: "wg-play", onclick: () => send({ cmd: "toggle" }) }) as HTMLButtonElement;
const pinBtn = btn("pin", "", () => {
  pinned = !pinned;
  void win.setAlwaysOnTop(pinned).catch(() => {});
  render();
});
const vidBtn = btn("film", "", () => {
  const on = !st?.showVideo;
  if (st) st.showVideo = on;
  send({ cmd: "video", on });
  wantFit(on && hasPicture(), true);
  render();
});
// the volume: a click mutes, the wheel turns it, the slider comes out under the pointer
const volIn = h("input", { class: "wg-vol-in", type: "range", min: 0, max: 100, step: 1, "aria-label": tt("mp.volume") }) as HTMLInputElement;
/** when the slider or the wheel was last moved here (the state coming back a moment later does not move it back) */
let volAt = 0;
const setVol = (v: number) => {
  v = Math.max(0, Math.min(1, v));
  volAt = performance.now();
  volIn.value = String(Math.round(v * 100));
  volIcon(v, false);
  send({ cmd: "vol", v });
};
volIn.addEventListener("input", () => setVol(Number(volIn.value) / 100));
const volBtn = btn("volume", tt("mp.mute"), () => send({ cmd: "mute", on: !st?.muted }));
const volBox = h("div", { class: "wg-vol" }, volBtn, volIn);
// after a click the slider keeps focus, so it stayed out until a click elsewhere: now it goes back in by itself
// 2 s after the last touch once the pointer is off it (the pointer over it still keeps it out)
let volHide = 0;
const volOpen = () => {
  volBox.classList.add("open");
  clearTimeout(volHide);
  volHide = window.setTimeout(() => {
    volBox.classList.remove("open");
    if (volBox.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
  }, 2000);
};
for (const ev of ["pointerdown", "input", "wheel", "keydown", "focusin", "pointerleave"]) volBox.addEventListener(ev, volOpen);
volBox.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    const now = st ? (st.muted ? 0 : st.vol) : 1;
    const base = performance.now() - volAt < 1500 ? Number(volIn.value) / 100 : now;
    setVol(base + (e.deltaY < 0 ? 0.05 : -0.05));
  },
  { passive: false },
);
function volIcon(v: number, muted: boolean) {
  const off = muted || v <= 0;
  if (volBtn.dataset.off !== String(off)) {
    volBtn.dataset.off = String(off);
    volBtn.replaceChildren(icon(off ? "mute" : "volume", 15));
  }
  volBtn.title = volBtn.ariaLabel = `${tt("mp.volume")}: ${Math.round((muted ? 0 : v) * 100)}%`;
}
const fill = h("i");
const knob = h("b");
const prog = h("div", { class: "wg-prog" }, h("div", { class: "wg-prog-in" }, fill, knob));
const tCur = h("span", { class: "wg-time" }, "0:00");
const tDur = h("span", { class: "wg-time" }, "0:00");
prog.addEventListener("pointerdown", (e) => {
  if (!st?.dur) return;
  const r = prog.getBoundingClientRect();
  send({ cmd: "seek", t: Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * st.dur });
});

const root = h(
  "div",
  { class: "wg" },
  pic,
  h(
    "div",
    { class: "wg-main", "data-tauri-drag-region": "" },
    art,
    h(
      "div",
      { class: "wg-body", "data-tauri-drag-region": "" },
      h("div", { class: "wg-top", "data-tauri-drag-region": "" }, h("div", { class: "wg-t", "data-tauri-drag-region": "" }, title, sub), volBox, pinBtn, vidBtn, btn("expand", tt("mp.wgBack"), () => send({ cmd: "back" }), "wg-back"), btn("x", tt("mp.wgClose"), () => void win.close())),
      h("div", { class: "wg-ctl" }, btn("skipBack", tt("mp.prev"), () => send({ cmd: "prev" })), playBtn, btn("skipForward", tt("mp.next"), () => send({ cmd: "next" })), tCur, prog, tDur),
    ),
  ),
);
document.getElementById("widget")!.append(root);

/** the time now, moved on from the last state by the clock */
const timeNow = () => (st ? Math.min(st.dur || Infinity, st.t + (st.playing ? ((performance.now() - gotAt) / 1000) * st.rate : 0)) : 0);

const hasPicture = () => !!(st?.video || st?.embed);

/** The size wanted (the picture on or off), fitted one at a time: two fits at once read each other's half-done move
 *  (the new height with the old place) and the widget jumped up. Losing the picture waits a moment, so the next
 *  video of a list (no picture for a split second while it loads) does not resize it at all. */
let wantVid = false;
let fitChain: Promise<void> = Promise.resolve();
let shrinkTimer = 0;
function wantFit(video: boolean, now = false) {
  window.clearTimeout(shrinkTimer);
  shrinkTimer = 0;
  wantVid = video;
  if (!video && !now) {
    shrinkTimer = window.setTimeout(() => {
      shrinkTimer = 0;
      wantFit(false, true);
      render();
    }, 1500);
    return;
  }
  fitChain = fitChain.then(() => fitHeight(wantVid));
}

/** The height for the picture on or off, keeping the bottom edge where it is (the window grows upward). */
async function fitHeight(video: boolean) {
  try {
    const [pos, size, k] = await Promise.all([win.outerPosition(), win.outerSize(), win.scaleFactor()]);
    const hh = heightFor(video, size.width, k, loadBox());
    if (Math.abs(hh - size.height) < 2) return;
    const bottom = pos.y + size.height;
    moving = true;
    await win.setSize(new PhysicalSize(size.width, hh));
    await win.setPosition(new PhysicalPosition(pos.x, Math.max(0, bottom - hh))).catch(() => {});
  } catch {
    /* left as it is */
  } finally {
    window.setTimeout(() => (moving = false), 400);
  }
}

// where it is left is kept (its bottom edge, so a taller widget grows upward next time)
let moving = false;
let keepTimer = 0;
function keepBox() {
  window.clearTimeout(keepTimer);
  keepTimer = window.setTimeout(async () => {
    try {
      const [pos, size] = await Promise.all([win.outerPosition(), win.outerSize()]);
      const old = loadBox();
      const vid = root.classList.contains("vid");
      saveBox({ x: pos.x, bottom: pos.y + size.height, w: size.width, hVid: vid && !moving ? size.height : old?.hVid });
    } catch {
      /* not kept */
    }
  }, 300);
}
void win.onMoved(keepBox);
void win.onResized(() => {
  keepBox();
  void unfill();
});
/** The widget filling the screen (maximized or full screen) goes back to its own size. */
async function unfill() {
  try {
    if (await win.isFullscreen()) await win.setFullscreen(false);
    if (await win.isMaximized()) await win.unmaximize();
  } catch {
    /* left as it is */
  }
}
void unfill();
void win.setMaximizable(false).catch(() => {});

function render() {
  const s = st;
  const withVideo = !!s?.showVideo && hasPicture();
  // while a lost picture is waited for, the layout stays the one for the picture (the window is still that tall)
  root.classList.toggle("vid", withVideo || shrinkTimer !== 0);
  title.textContent = s?.has ? s.title : tt("mp.nothing");
  sub.textContent = s?.has ? s.sub : "";
  const a = s?.art ?? "";
  if ((art.dataset.src ?? "") !== a) {
    art.dataset.src = a;
    art.replaceChildren(a ? h("img", { src: a, alt: "", draggable: false, "data-tauri-drag-region": "" }) : icon("disc", 22));
  }
  playBtn.replaceChildren(icon(s?.playing ? "pause" : "play", 16));
  playBtn.title = playBtn.ariaLabel = s?.playing ? tt("mp.pauseKey") : tt("mp.playKey");
  pinBtn.replaceChildren(icon(pinned ? "pin" : "pinOff", 15));
  pinBtn.title = pinBtn.ariaLabel = pinned ? tt("mp.wgUnpin") : tt("mp.wgPin");
  pinBtn.classList.toggle("on", pinned);
  vidBtn.title = vidBtn.ariaLabel = s?.showVideo ? tt("mp.wgNoVideo") : tt("mp.wgVideo");
  vidBtn.classList.toggle("on", !!s?.showVideo);
  vidBtn.hidden = !hasPicture();
  if (s && performance.now() - volAt > 1500) {
    volIn.value = String(Math.round((s.muted ? 0 : s.vol) * 100));
    volIcon(s.vol, s.muted);
  }
  if (s) {
    const de = document.documentElement;
    de.style.setProperty("--acc", s.accent[0]);
    de.style.setProperty("--acc-hi", s.accent[1]);
    de.style.setProperty("--mg-mix", `${s.inkMix || 72}%`);
    // the Player's look: the widget wears the same (widget.css)
    if (de.dataset.look !== s.look) de.dataset.look = s.look || "yt";
  }
  tDur.textContent = fmt(s?.dur ?? 0);
  syncVideo(withVideo);
}

/** the muted copy follows the main one: the same file (or web player), place, speed and pause */
function syncVideo(on: boolean) {
  syncEmbed(on && !st?.video ? (st?.embed ?? "") : "");
  const want = on ? (st?.video ?? "") : "";
  if (want !== videoSrc) {
    videoSrc = want;
    if (want) video.src = want;
    else {
      video.removeAttribute("src");
      video.load();
    }
  }
  if (!want || !st) return;
  video.playbackRate = st.rate || 1;
  const t = timeNow();
  if (video.readyState >= 1 && Math.abs(video.currentTime - t) > 0.4) video.currentTime = t;
  if (st.playing && video.paused) void video.play().catch(() => {});
  if (!st.playing && !video.paused) video.pause();
}

/** YouTube's player, muted: told to go where the main one is when it drifts, and to play or pause with it */
function syncEmbed(want: string) {
  if (want !== embedSrc) {
    embedSrc = want;
    yt?.dispose();
    yt = null;
    pic.querySelector("iframe")?.remove();
    if (want) {
      const fr = h("iframe", { class: "wg-video", src: want, allow: "autoplay; encrypted-media", referrerpolicy: "strict-origin-when-cross-origin", tabindex: -1 }) as HTMLIFrameElement;
      pic.append(fr);
      yt = new YtLink(fr, () => syncEmbed(embedSrc));
    }
    video.hidden = !!want;
  }
  if (!yt || !st || (yt.info.state === -1 && !yt.info.dur)) return;
  const t = timeNow();
  // not again while it is still loading the last place
  if (Math.abs(yt.time() - t) > 1.5 && performance.now() - lastSeek > 3000) {
    lastSeek = performance.now();
    yt.seek(t);
  }
  if (st.playing && !yt.playing) {
    yt.mute();
    yt.play();
  } else if (!st.playing && yt.playing) yt.pause();
}

function tick() {
  const t = timeNow();
  const k = st?.dur ? Math.min(1, t / st.dur) : 0;
  fill.style.width = `${k * 100}%`;
  knob.style.left = `${k * 100}%`;
  tCur.textContent = fmt(t);
  requestAnimationFrame(tick);
}

void listen<WidgetState>(STATE_EVENT, (e) => {
  const first = !st;
  st = e.payload;
  gotAt = performance.now();
  // the window opened at its size for the picture on or off; a later change (another kind of track) fits it again
  const vid = st.showVideo && hasPicture();
  if (!first && vid !== lastVid) wantFit(vid);
  lastVid = vid;
  render();
}).then(() => send({ cmd: "ready" }));

window.addEventListener("keydown", (e) => {
  if (e.key === " ") {
    send({ cmd: "toggle" });
    e.preventDefault();
  } else if (e.key === "Escape") void win.close();
});
window.addEventListener("beforeunload", () => send({ cmd: "closed" }));
render();
requestAnimationFrame(tick);
