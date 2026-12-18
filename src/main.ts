// first: the settings shared by every build (settings.json) are in the page's storage before anything reads it
import { log } from "./applog";
import "./settingsfile";
import { buildPaint, editImageInPaint, paintActive, paintAutosave, paintDirty, paintDrop, paintKey, restorePaint, showPaint } from "./paint/editor";
import { active3D, autosave3D, build3D, dirty3D, drop3D, key3D, show3D } from "./scene3d/shell";
import { buildMotion, keyMotion, motionActive, showMotion } from "./motion/shell";
import { buildVtuber, showVtuber, vtuberActive, vtuberDrop, vtuberKey } from "./vtuber/panel";
import { buildMusic, musicActive, musicDrop, musicKey, showMusic } from "./music/panel";
import { buildGrab, grabActive, grabDrop, showGrab } from "./grab/panel";
import { browserActive, browserBusy, browserConfirmClose, browserDrop, browserKey, buildBrowser, showBrowser } from "./browser/panel";
import { buildConvert, convertActive, convertBusy, convertConfirmClose, convertDrop, convertPaste, showConvert } from "./convert/panel";
import { buildVoice, showVoice, voiceActive } from "./voice/panel";
import { assistantActive, buildAssistant, showAssistant } from "./assistant/panel";
import { startAssistantWidget } from "./assistant/widget";
import { asst, send as sendToAssistant } from "./assistant/chat";
import { speak as speakAloud } from "./assistant/speech";
import { cal, startCalendar } from "./calendar/api";
import { buildCalendar, calendarActive, calendarDrop, calendarKey, calendarOpen, showCalendar } from "./calendar/panel";
import { voiceHasHotkey } from "./voice/live";
import { buildDocs, docsActive, docsConfirmClose, docsDirty, docsDrop, showDocs } from "./office/docs";
import { buildSheets, sheetsActive, sheetsConfirmClose, sheetsDirty, sheetsDrop, showSheets } from "./office/sheets";
import { buildSlides, showSlides, slidesActive, slidesConfirmClose, slidesDirty, slidesDrop } from "./office/slides";
import { buildCapture, captureActive, captureHasHotkeys, captureCanRedo, captureCanUndo, captureKey, captureTopBadge, captureUndo, showCapture } from "./capture";
import { newTimeline } from "./timelines";
import "@fontsource-variable/inter";
import "./styles.css";
import { open } from "@tauri-apps/plugin-dialog";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { api, isTauri } from "./backend";
import { buildBin } from "./bin";
import { copyClips, paste, placeSequential } from "./clipboard";
import { editFileOutside, savePicture } from "./extedit";
import { exportBusy, exportDialog, loadStatus, sequenceDialog, settingsDialog, shortcutsDialog, status, applySequence } from "./dialogs";
import { deleteSelectedKeys, deleteSelectedTransition, buildEffects, setSelectedInterp } from "./effects";
import { deleteClips, editPoints, rippleDelete, rippleTrimEnd, rippleTrimStart, splitLinked } from "./edits";
import { getLang, t, type I18nKey } from "./i18n";
import { getScheme, keyLabel, match, type Cmd, type EditCmd } from "./keymap";
import { addTransitionAtPlayhead, buildLibrary } from "./library";
import { addMarkerAtPlayhead, chaptersDialog, gotoMarker } from "./markers";
import { duckDialog, silenceDialog } from "./silence";
import { freezeFrame, speedRampDialog } from "./timefx";
import { buildTemplates } from "./templates";
import type { MediaItem } from "./model";
import { clipEnd, sequenceDuration } from "./model";
import { addTrack, importPaths, makeAdjustClip, makeSolidClip, makeTextClip } from "./media";
import { buildMonitor, markIn, markOut, monitorRect, step } from "./monitor";
import { pause, play, rebaseClock, shuttle, startLoop, togglePlay } from "./player";
import { clearRecent, openRecent, projectFiles, recentProjects, refreshProjectFiles, autosaveNow, autosaveOpts, autosaveState, newProjDialog, openProj, restoreSession, saveProj, saveProjTemplate, shortsVersion, startAutosave, confirmDiscard, versionsDialog } from "./project";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { queueDialog, queueRunning, queueSize } from "./exportqueue";
import { rec } from "./recstate";
import { setUpdateHost, startUpdates } from "./update";
import { relinkDialog } from "./relink";
import { parityCheck } from "./parity";
import { logDialog } from "./logview";
import { S, canRedo, canUndo, commit, edit, emit, on, redo, selectedClips, setTime, snapshot, trackById, undo, type Tool } from "./store";
import { buildTimeline, externalDrop, externalLeave, timelineRect, zoomBy, zoomToFit } from "./timeline";
import { nestSelection } from "./nest";
import { closeMenu, h, icon, isTyping, showMenu, toast, type IconName, type MenuItem } from "./ui";
import { installColorInputs } from "./colorpicker";
import { setMcpHost } from "./mcp/host";
import { initMcp } from "./mcp";

// ------------------------------------------------------------ layout

function panel(titleKey: I18nKey, cls: string): { el: HTMLElement; body: HTMLElement; title: HTMLElement } {
  const title = h("span", { class: "panel-tab" }, t(titleKey));
  const body = h("div", { class: "panel-body" });
  const el = h("section", { class: `panel ${cls}`, "aria-label": t(titleKey) }, h("header", { class: "panel-h" }, title), body);
  on("lang", () => (title.textContent = t(titleKey)));
  return { el, body, title };
}

/** A panel with several tabs sharing one frame (Project | Effects | Templates, like Premiere's panel groups). */
function tabbedPanel(tabs: { id: string; key: I18nKey }[], cls: string, store: string) {
  const head = h("header", { class: "panel-h", role: "tablist" });
  const bodies = new Map(tabs.map((tb) => [tb.id, h("div", { class: "panel-body", hidden: true })]));
  const el = h("section", { class: `panel ${cls}` }, head, ...bodies.values());
  let active = tabs[0].id;
  try {
    const v = localStorage.getItem(store);
    if (v && bodies.has(v)) active = v;
  } catch {}
  const render = () => {
    head.replaceChildren(
      ...tabs.map((tb) =>
        h("button", { class: `panel-tab${tb.id === active ? " on" : ""}`, role: "tab", "aria-selected": tb.id === active, onclick: () => show(tb.id) }, t(tb.key)),
      ),
    );
    for (const [id, b] of bodies) b.hidden = id !== active;
  };
  const show = (id: string) => {
    active = id;
    try {
      localStorage.setItem(store, id);
    } catch {}
    render();
  };
  render();
  on("lang", render);
  return { el, body: (id: string) => bodies.get(id)!, show };
}

const app = document.getElementById("app")!;
const menubar = h("nav", { class: "menubar", "aria-label": "Main menu" });
const projName = h("span", { class: "proj-name" });
const autoNote = h("button", { class: "auto-note", hidden: true, onclick: () => settingsDialog() });
const exportBtn = h("button", { class: "btn primary export-btn", onclick: () => exportDialog() }, icon("download", 14), h("span", {}, t("export")));
const settingsBtn = h("button", { class: "ibtn", title: t("file.settings"), "aria-label": t("file.settings"), onclick: () => settingsDialog() }, icon("settings"));
const wsTabs = h("div", { class: "ws-tabs", role: "tablist", "aria-label": "Workspaces" });
const topbar = h(
  "header",
  { class: "topbar" },
  h("div", { class: "brand" }, h("span", { class: "brand-mark" }), "NekoRMedia"),
  menubar,
  wsTabs,
  projName,
  h("div", { class: "top-r" }, captureTopBadge(() => setWorkspace("capture")), autoNote, settingsBtn, exportBtn),
);

const pLeft = tabbedPanel(
  [
    { id: "project", key: "panel.project" },
    { id: "effects", key: "panel.effectsLib" },
    { id: "templates", key: "panel.templates" },
  ],
  "p-bin",
  "nv.leftTab",
);
const pBin = { el: pLeft.el, body: pLeft.body("project") };
const pMon = panel("panel.program", "p-mon");
const pFx = panel("panel.effects", "p-fx");
const pTl = panel("panel.timeline", "p-tl");
const splitV1 = h("div", { class: "split split-v", "data-k": "bin" });
const splitV2 = h("div", { class: "split split-v", "data-k": "fx" });
const splitH = h("div", { class: "split split-h", "data-k": "row" });
const top = h("div", { class: "row-top" }, pBin.el, splitV1, pMon.el, splitV2, pFx.el);
const ws = h("main", { class: "workspace" }, top, splitH, pTl.el);
const dropOverlay = h("div", { class: "drop-overlay", hidden: true });
const homeEl = h("main", { class: "home", hidden: true });
app.append(topbar, ws, homeEl, dropOverlay);

// splitters with remembered sizes
const sizes = (() => {
  try {
    return { bin: 290, fx: 460, row: 0.56, ...JSON.parse(localStorage.getItem("nv.layout") ?? "{}") };
  } catch {
    return { bin: 290, fx: 460, row: 0.56 };
  }
})();
// workspaces: panel-size presets, like Premiere's Editing / Effects / Audio
type WsId = "home" | "edit" | "effects" | "audio" | "paint" | "model3d" | "motion" | "capture" | "vtuber" | "music" | "grab" | "convert" | "voice" | "docs" | "sheets" | "slides" | "browser" | "assistant" | "calendar";
/** tabs that take the whole window in place of the editing panels */
const fullTab = (id: WsId) => id === "home" || id === "paint" || id === "model3d" || id === "motion" || id === "capture" || id === "vtuber" || id === "music" || id === "grab" || id === "convert" || id === "voice" || id === "docs" || id === "sheets" || id === "slides" || id === "browser" || id === "assistant" || id === "calendar";
const WORKSPACES: Record<WsId, { key: I18nKey; bin: number; fx: number; row: number }> = {
  // the programs, opened from here (each gets its tabs at the top)
  home: { key: "ws.home", bin: 290, fx: 460, row: 0.56 },
  edit: { key: "ws.edit", bin: 290, fx: 460, row: 0.56 },
  effects: { key: "ws.effects", bin: 270, fx: 540, row: 0.66 },
  audio: { key: "ws.audio", bin: 260, fx: 400, row: 0.42 },
  // a raster editor in place of the editing panels (paint/editor.ts)
  paint: { key: "ws.paint", bin: 290, fx: 460, row: 0.56 },
  // modelling, animation and rendering (scene3d/editor.ts)
  model3d: { key: "ws.3d", bin: 290, fx: 460, row: 0.56 },
  // compositions of animated layers, masks and effects, as in After Effects (motion/)
  motion: { key: "ws.motion", bin: 290, fx: 460, row: 0.56 },
  // recording and live streaming (capture.ts)
  capture: { key: "ws.capture", bin: 290, fx: 460, row: 0.56 },
  // face, hand and body tracking driving a 3D or 2D avatar (vtuber/)
  vtuber: { key: "ws.vtuber", bin: 290, fx: 460, row: 0.56 },
  // a music player: library folders, playlists, YouTube tracks (music/)
  music: { key: "ws.music", bin: 290, fx: 460, row: 0.56 },
  // a download manager with search: YouTube, GIFs, boorus, files by type (grab/)
  grab: { key: "ws.grab", bin: 290, fx: 460, row: 0.56 },
  // any file to another format: video, sound, pictures, documents (convert/)
  convert: { key: "ws.convert", bin: 290, fx: 460, row: 0.56 },
  // the live voice changer: the microphone through effects (voice/)
  voice: { key: "ws.voice", bin: 290, fx: 460, row: 0.56 },
  // office: documents, spreadsheets with formulas and slides (office/)
  docs: { key: "ws.docs", bin: 290, fx: 460, row: 0.56 },
  sheets: { key: "ws.sheets", bin: 290, fx: 460, row: 0.56 },
  slides: { key: "ws.slides", bin: 290, fx: 460, row: 0.56 },
  // web pages in tabs, each a WebView2 window of its own over the tab (browser/)
  browser: { key: "ws.browser", bin: 290, fx: 460, row: 0.56 },
  // one AI with tools for the whole app and the browser (assistant/)
  assistant: { key: "ws.assistant", bin: 290, fx: 460, row: 0.56 },
  // events, tasks and reminders as Windows notifications (calendar/)
  calendar: { key: "ws.calendar", bin: 290, fx: 460, row: 0.56 },
};
// ------------------------------------------------------------ programs
// The home screen lists the programs; an opened one gets its tabs at the top and is remembered. A program is built
// the first time it is shown (or another one needs it), so the ones not used never load.
type AppId = "video" | "paint" | "model3d" | "motion" | "capture" | "vtuber" | "music" | "grab" | "convert" | "voice" | "docs" | "sheets" | "slides" | "browser" | "assistant" | "calendar";
const APPS: { id: AppId; key: I18nKey; desc: I18nKey; icon: IconName; tint: string; ws: WsId[] }[] = [
  { id: "video", key: "ws.edit", desc: "app.video.d", icon: "clapper", tint: "#4d8df7", ws: ["edit", "effects", "audio"] },
  { id: "paint", key: "ws.paint", desc: "app.paint.d", icon: "paint", tint: "#e5534b", ws: ["paint"] },
  { id: "model3d", key: "ws.3d", desc: "app.3d.d", icon: "box", tint: "#f0883e", ws: ["model3d"] },
  { id: "motion", key: "ws.motion", desc: "app.motion.d", icon: "layers", tint: "#a371f7", ws: ["motion"] },
  { id: "capture", key: "ws.capture", desc: "app.capture.d", icon: "circle", tint: "#f85149", ws: ["capture"] },
  { id: "vtuber", key: "ws.vtuber", desc: "app.vtuber.d", icon: "subject", tint: "#db61a2", ws: ["vtuber"] },
  { id: "music", key: "ws.music", desc: "app.music.d", icon: "headphones", tint: "#3fb950", ws: ["music"] },
  { id: "grab", key: "ws.grab", desc: "app.grab.d", icon: "cloudDown", tint: "#39c5cf", ws: ["grab"] },
  { id: "convert", key: "ws.convert", desc: "app.convert.d", icon: "convert", tint: "#d29922", ws: ["convert"] },
  { id: "voice", key: "ws.voice", desc: "app.voice.d", icon: "voice", tint: "#e0559b", ws: ["voice"] },
  { id: "docs", key: "ws.docs", desc: "app.docs.d", icon: "fileText", tint: "#5c7cfa", ws: ["docs"] },
  { id: "sheets", key: "ws.sheets", desc: "app.sheets.d", icon: "fileSheet", tint: "#20a565", ws: ["sheets"] },
  { id: "slides", key: "ws.slides", desc: "app.slides.d", icon: "presentation", tint: "#f08c00", ws: ["slides"] },
  { id: "browser", key: "ws.browser", desc: "app.browser.d", icon: "globe", tint: "#4ea1ff", ws: ["browser"] },
  { id: "assistant", key: "ws.assistant", desc: "app.assistant.d", icon: "sparkles", tint: "#b07cff", ws: ["assistant"] },
  { id: "calendar", key: "ws.calendar", desc: "app.calendar.d", icon: "calendar", tint: "#f2a93b", ws: ["calendar"] },
];
const appOf = (id: WsId): AppId | null => (id === "home" ? null : fullTab(id) ? (id as AppId) : "video");
const BUILD: Partial<Record<AppId, () => HTMLElement>> = { paint: buildPaint, model3d: build3D, motion: buildMotion, capture: buildCapture, vtuber: buildVtuber, music: buildMusic, grab: buildGrab, convert: buildConvert, voice: buildVoice, docs: buildDocs, sheets: buildSheets, slides: buildSlides, browser: buildBrowser, assistant: buildAssistant, calendar: buildCalendar };
const SHOW: Partial<Record<AppId, (v: boolean) => void>> = { paint: showPaint, model3d: show3D, motion: showMotion, capture: showCapture, vtuber: showVtuber, music: showMusic, grab: showGrab, convert: showConvert, voice: showVoice, docs: showDocs, sheets: showSheets, slides: showSlides, browser: showBrowser, assistant: showAssistant, calendar: showCalendar };
/** the video editor's panels are the app's core (the project, its autosave): always made */
const built = new Set<AppId>(["video"]);
/** set once the launch has restored the project: Paint's unsaved pictures are reopened when Paint is made */
let booted = false;
function ensureBuilt(a: AppId) {
  if (built.has(a)) return;
  built.add(a);
  app.insertBefore(BUILD[a]!(), dropOverlay);
  if (a === "paint" && booted) void restorePaint();
}
const APPS_KEY = "nv.apps";
let openApps: AppId[] = (() => {
  try {
    const v = JSON.parse(localStorage.getItem(APPS_KEY) ?? "[]");
    if (Array.isArray(v)) return APPS.map((x) => x.id).filter((id) => v.includes(id));
  } catch {}
  return [];
})();
function saveApps() {
  try {
    localStorage.setItem(APPS_KEY, JSON.stringify(openApps));
  } catch {}
}
function openApp(a: AppId) {
  if (openApps.includes(a)) return;
  openApps = APPS.map((x) => x.id).filter((id) => id === a || openApps.includes(id));
  saveApps();
}
/** The program's tabs go; what it holds stays in memory until the app closes, so opening it again loses nothing. */
function closeApp(a: AppId) {
  openApps = openApps.filter((x) => x !== a);
  saveApps();
  if (appOf(activeWs) === a) {
    const next = APPS.find((x) => openApps.includes(x.id));
    setWorkspace(next ? (next.id === "video" ? editWs : next.ws[0]) : "home");
  } else buildWsTabs();
}

const LAST_KEY = "nv.ws";
let activeWs: WsId = (() => {
  try {
    const v = localStorage.getItem(LAST_KEY) as WsId | null;
    // "thumb" was the thumbnail editor's tab, gone since: the editing tab instead
    const id = (v as string) === "thumb" ? "edit" : v;
    if (id && id in WORKSPACES && id !== "home" && openApps.includes(appOf(id)!)) return id;
  } catch {}
  return "home";
})();
function wsTab(id: WsId, closable: AppId | null) {
  const b = h(
    "button",
    {
      class: `ws-tab${id === activeWs ? " on" : ""}${id === "home" ? " ws-home" : ""}`,
      role: "tab",
      "aria-selected": id === activeWs,
      title: id === "home" ? t("ws.home") : undefined,
      onclick: () => setWorkspace(id),
      onauxclick: (e: MouseEvent) => {
        if (e.button === 1 && closable) closeApp(closable);
      },
    },
    id === "home" ? icon("layoutGrid", 14) : id === "paint" ? icon("paint", 13) : id === "model3d" ? icon("box", 13) : id === "motion" ? icon("layers", 13) : id === "capture" ? icon("circle", 13) : id === "vtuber" ? icon("subject", 13) : id === "music" ? icon("headphones", 13) : id === "grab" ? icon("cloudDown", 13) : id === "convert" ? icon("convert", 13) : id === "voice" ? icon("voice", 13) : id === "browser" ? icon("globe", 13) : id === "assistant" ? icon("sparkles", 13) : id === "calendar" ? icon("calendar", 13) : null,
    id === "home" ? null : t(WORKSPACES[id].key),
  );
  if (closable) {
    const name = t(APPS.find((x) => x.id === closable)!.key);
    b.append(
      h(
        "span",
        {
          class: "ws-x",
          role: "button",
          title: t("home.close", { name }),
          "aria-label": t("home.close", { name }),
          onclick: (e: MouseEvent) => {
            e.stopPropagation();
            closeApp(closable);
          },
        },
        icon("x", 11),
      ),
    );
  }
  return b;
}
function buildWsTabs() {
  wsTabs.replaceChildren(
    wsTab("home", null),
    // a program's tabs; the cross on its first (the video editor's four layouts close together)
    ...APPS.filter((a) => openApps.includes(a.id)).flatMap((a) => a.ws.map((id, i) => wsTab(id, i === 0 ? a.id : null))),
  );
  // ten tabs can be wider than the bar: keep the open one in sight
  const on = wsTabs.querySelector<HTMLElement>(".ws-tab.on");
  if (on) {
    const l = on.offsetLeft - wsTabs.offsetLeft, r = l + on.offsetWidth;
    if (l < wsTabs.scrollLeft) wsTabs.scrollLeft = l;
    else if (r > wsTabs.scrollLeft + wsTabs.clientWidth) wsTabs.scrollLeft = r - wsTabs.clientWidth;
  }
}
function buildHome() {
  homeEl.replaceChildren(
    h(
      "div",
      { class: "home-in" },
      h("h1", { class: "home-title" }, t("home.title")),
      h("p", { class: "home-hint" }, t("home.hint")),
      h(
        "div",
        { class: "home-grid" },
        ...APPS.map((a) =>
          h(
            "button",
            {
              class: `home-app${openApps.includes(a.id) ? " open" : ""}`,
              style: `--tint:${a.tint}`,
              onclick: () => setWorkspace(a.id === "video" ? editWs : a.ws[0]),
            },
            h("span", { class: "home-ic" }, icon(a.icon, 34)),
            h("span", { class: "home-name" }, t(a.key)),
            h("span", { class: "home-desc" }, t(a.desc)),
            openApps.includes(a.id) ? h("span", { class: "home-on" }, t("home.open")) : null,
          ),
        ),
      ),
    ),
  );
}
let editWs: WsId = activeWs === "effects" || activeWs === "audio" ? activeWs : "edit";
function setWorkspace(id: WsId) {
  if (fullTab(id)) {
    applyWorkspace(id);
    return;
  }
  editWs = id;
  applyWorkspace(id);
}
let loggedTab = "";
function applyWorkspace(id: WsId) {
  if (id !== loggedTab) log("info", "app", `tab ${(loggedTab = id)}`);
  const a = appOf(id);
  if (a) {
    openApp(a);
    ensureBuilt(a);
  }
  activeWs = id;
  // which program is in front, for those who wait for one (the missing-media notice waits for the video editor)
  document.documentElement.dataset.app = a ?? "home";
  window.dispatchEvent(new Event("nv:app"));
  ws.hidden = fullTab(id);
  homeEl.hidden = id !== "home";
  // the home screen: the video stops, as it does under another program's tab
  if (id === "home") {
    if (S.playing) pause();
    buildHome();
  }
  // a whole-window tab is a program of its own: the video project's name, settings and Export are not its business
  topbar.classList.toggle("solo", fullTab(id));
  // …but the home screen keeps the app's settings (language, autosave) at hand
  topbar.classList.toggle("at-home", id === "home");
  for (const [k, show] of Object.entries(SHOW) as [AppId, (v: boolean) => void][]) if (built.has(k)) show(k === a);
  try {
    localStorage.setItem(LAST_KEY, id);
  } catch {}
  if (fullTab(id)) return buildWsTabs();
  const w = WORKSPACES[id];
  Object.assign(sizes, { bin: w.bin, fx: w.fx, row: w.row });
  applySizes();
  try {
    localStorage.setItem("nv.layout", JSON.stringify(sizes));
  } catch {}
  buildWsTabs();
}
// another program needs this one made, without showing it (the Record tab's avatar, its hotkeys)
document.addEventListener("nv:needApp", (e) => {
  const a = (e as CustomEvent<string>).detail as AppId;
  if (a in BUILD) ensureBuilt(a);
});
// the timeline's record button, before the Record tab was ever made: made now, and the press passed on
document.addEventListener("nv:recToggle", () => {
  if (built.has("capture")) return;
  ensureBuilt("capture");
  document.dispatchEvent(new CustomEvent("nv:recToggle"));
});
applyWorkspace(activeWs);
// the Player and Downloader open the Editing tab after placing files on the timeline
window.addEventListener("nv-workspace", (e) => {
  const id = (e as CustomEvent<string>).detail as WsId;
  if (id in WORKSPACES) setWorkspace(id);
});
on("lang", () => {
  buildWsTabs();
  if (activeWs === "home") buildHome();
});

function applySizes() {
  top.style.gridTemplateColumns = `${sizes.bin}px 4px minmax(320px,1fr) 4px ${sizes.fx}px`;
  ws.style.gridTemplateRows = `${Math.round(sizes.row * 1000) / 10}% 4px 1fr`;
}
applySizes();
for (const sp of [splitV1, splitV2, splitH]) {
  sp.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    sp.setPointerCapture(e.pointerId);
    sp.classList.add("active");
    const k = sp.dataset.k!;
    const move = (ev: PointerEvent) => {
      const r = ws.getBoundingClientRect();
      if (k === "bin") sizes.bin = Math.min(560, Math.max(200, ev.clientX - r.left));
      if (k === "fx") sizes.fx = Math.min(720, Math.max(300, r.right - ev.clientX));
      if (k === "row") sizes.row = Math.min(0.78, Math.max(0.3, (ev.clientY - r.top) / r.height));
      applySizes();
    };
    const up = () => {
      sp.removeEventListener("pointermove", move);
      sp.removeEventListener("pointerup", up);
      sp.classList.remove("active");
      try {
        localStorage.setItem("nv.layout", JSON.stringify(sizes));
      } catch {}
    };
    sp.addEventListener("pointermove", move);
    sp.addEventListener("pointerup", up);
  });
}

// ------------------------------------------------------------ commands

async function importDialog() {
  const files = await open({
    multiple: true,
    filters: [
      { name: "Media", extensions: ["mp4", "mov", "mkv", "webm", "avi", "m4v", "ts", "flv", "wmv", "mp3", "wav", "m4a", "aac", "flac", "ogg", "opus", "png", "jpg", "jpeg", "webp", "bmp", "gif", "tif", "tiff"] },
      { name: "All files", extensions: ["*"] },
    ],
  });
  if (!files) return;
  const paths = Array.isArray(files) ? files : [files];
  const items = await importPaths(paths as string[]);
  if (items.length) toast(t("toast.linked", { n: items.length }));
}

function insertAtPlayhead(items: MediaItem[]) {
  const before = snapshot();
  const made = placeSequential(items, S.time);
  S.selClips = new Set(made.map((c) => c.id));
  commit(before);
  emit("selection", "project");
  maybeOfferMatch(items);
}

/** First clip in an empty sequence with different settings: offer to match (non-blocking). */
let offered = false;
function maybeOfferMatch(items: MediaItem[]) {
  if (offered) return;
  const v = items.find((m) => m.kind === "video");
  if (!v || S.project.clips.filter((c) => c.kind === "video").length !== 1) return;
  const seq = S.project.seq;
  const fps = Math.round(v.fps * 1000) / 1000;
  if (v.width === seq.width && v.height === seq.height && Math.abs(fps - seq.fps) < 0.01) return;
  offered = true;
  toast(t("toast.matchSeq", { w: v.width, h: v.height, fps }), "info", {
    label: t("toast.matchSeqAction"),
    run: () => {
      applySequence(v.width - (v.width % 2), v.height - (v.height % 2), fps || seq.fps, seq.background);
      // the first clip should fill the new frame
      edit(() => {
        for (const c of S.project.clips) if (c.mediaId === v.id && c.kind === "video") c.props.scale = { v: [100], anim: false, keys: [] };
      });
    },
  });
}

function removeMedia(m: MediaItem) {
  const n = S.project.clips.filter((c) => c.mediaId === m.id).length;
  if (n && !confirm(t("confirm.removeMedia", { name: m.name, n }))) return;
  edit(() => {
    S.project.clips = S.project.clips.filter((c) => c.mediaId !== m.id);
    S.project.media = S.project.media.filter((x) => x.id !== m.id);
  });
  emit("media");
}

function addText() {
  if (S.playing) pause();
  const before = snapshot();
  const c = makeTextClip("Title", S.time);
  S.selClips = new Set([c.id]);
  commit(before);
  emit("selection", "project");
  setTimeout(() => {
    const ta = document.querySelector<HTMLTextAreaElement>(".fx-text textarea");
    ta?.focus();
    ta?.select();
  }, 50);
}
document.addEventListener("nv:addText", addText);
document.addEventListener("nv:placed", (e) => maybeOfferMatch((e as CustomEvent).detail as MediaItem[]));

function deleteSel(ripple: boolean) {
  if (deleteSelectedKeys()) return;
  if (deleteSelectedTransition()) return;
  const ids = new Set(selectedClips().filter((c) => !trackById(c.trackId)?.locked).map((c) => c.id));
  if (!ids.size) return;
  edit(() => (ripple ? rippleDelete(ids) : deleteClips(ids)));
  S.selClips.clear();
  emit("selection");
}

function splitAtPlayhead() {
  const sel = selectedClips();
  const targets = (sel.length ? sel : S.project.clips).filter((c) => S.time > c.start && S.time < clipEnd(c) && !trackById(c.trackId)?.locked);
  if (!targets.length) return;
  edit(() => {
    const done = new Set<string>();
    for (const c of targets) {
      if (done.has(c.id)) continue;
      done.add(c.id);
      if (c.link) S.project.clips.filter((x) => x.link === c.link).forEach((x) => done.add(x.id));
      splitLinked(c, S.time);
    }
  });
}

function gotoEdit(dir: 1 | -1) {
  const pts = editPoints();
  const next = dir > 0 ? pts.find((p) => p > S.time + 1e-6) : [...pts].reverse().find((p) => p < S.time - 1e-6);
  if (next !== undefined) {
    if (S.playing) pause();
    setTime(next);
  }
}

document.addEventListener("nv:cmd", (e) => {
  const cmd = (e as CustomEvent).detail as string;
  if (cmd === "cut") copyClips(true);
  if (cmd === "copy") copyClips();
  if (cmd === "paste") paste();
  if (cmd === "delete") deleteSel(false);
  if (cmd === "rippleDelete") deleteSel(true);
});
document.addEventListener("nv:chapters", () => chaptersDialog());
document.addEventListener("nv:reveal", (e) => api.reveal((e as CustomEvent).detail));

// ------------------------------------------------------------ menu bar

type MenuDef = { key: I18nKey; items: () => MenuItem[] };
const MENUS: MenuDef[] = [
  {
    key: "menu.file",
    items: () => [
      { label: t("file.newFrom"), shortcut: keyLabel("new"), run: newProjDialog },
      { label: t("file.open"), shortcut: keyLabel("open"), run: () => openProj() },
      { label: t("recent.menu"), sub: recentMenu },
      { label: t("file.save"), shortcut: keyLabel("save"), run: () => saveProj() },
      { label: t("file.saveAs"), shortcut: keyLabel("saveAs"), run: () => saveProj(true) },
      { label: t("proj.saveTpl"), run: saveProjTemplate },
      { label: t("shorts.menu"), run: shortsVersion },
      { sep: true },
      { label: t("file.import"), shortcut: keyLabel("import"), run: importDialog },
      { label: t("file.export"), shortcut: keyLabel("export"), run: exportDialog },
      { label: queueSize() ? `${t("queue.title")} (${queueSize()})` : t("queue.title"), run: queueDialog },
      { sep: true },
      { label: t("relink.menu"), run: relinkDialog },
      { label: t("ver.menu"), run: versionsDialog },
      { sep: true },
      { label: t("file.settings"), run: settingsDialog },
    ],
  },
  {
    key: "menu.edit",
    items: () => [
      captureActive()
        ? { label: t("edit.undo"), shortcut: keyLabel("undo"), disabled: !captureCanUndo(), run: () => captureUndo() }
        : { label: t("edit.undo"), shortcut: keyLabel("undo"), disabled: !canUndo(), run: undo },
      captureActive()
        ? { label: t("edit.redo"), shortcut: keyLabel("redo"), disabled: !captureCanRedo(), run: () => captureUndo(true) }
        : { label: t("edit.redo"), shortcut: keyLabel("redo"), disabled: !canRedo(), run: redo },
      { sep: true },
      { label: t("edit.cut"), shortcut: keyLabel("cut"), disabled: !S.selClips.size, run: () => copyClips(true) },
      { label: t("edit.copy"), shortcut: keyLabel("copy"), disabled: !S.selClips.size, run: () => copyClips() },
      { label: t("edit.paste"), shortcut: keyLabel("paste"), run: paste },
      { label: t("edit.delete"), shortcut: keyLabel("lift"), run: () => deleteSel(false) },
      { label: t("edit.rippleDelete"), shortcut: keyLabel("rippleDelete"), run: () => deleteSel(true) },
      { sep: true },
      { label: t("edit.selectAll"), shortcut: keyLabel("selectAll"), run: selectAll },
    ],
  },
  {
    key: "menu.sequence",
    items: () => [
      { label: t("seq.settings"), run: sequenceDialog },
      { label: t("tls.new"), run: newTimeline },
      { sep: true },
      { label: t("seq.split"), shortcut: keyLabel("split"), run: splitAtPlayhead },
      { label: t("seq.rippleStart"), shortcut: keyLabel("rippleStart"), run: () => edit(() => { const p = rippleTrimStart(S.time); if (p !== null) S.time = p; }) },
      { label: t("seq.rippleEnd"), shortcut: keyLabel("rippleEnd"), run: () => edit(() => rippleTrimEnd(S.time)) },
      { sep: true },
      { label: t("seq.markIn"), shortcut: keyLabel("markIn"), run: markIn },
      { label: t("seq.markOut"), shortcut: keyLabel("markOut"), run: markOut },
      { label: t("seq.clearInOut"), shortcut: keyLabel("clearInOut"), run: clearInOut },
      { label: t("marker.add"), shortcut: keyLabel("addMarker"), run: addMarkerAtPlayhead },
      { label: t("chapters.menu"), run: chaptersDialog },
      { sep: true },
      { label: t("seq.addTransition"), shortcut: keyLabel("addTransition"), run: addTransitionAtPlayhead },
      { label: t("freeze.menu"), shortcut: keyLabel("freeze"), run: () => void freezeFrame() },
      { label: t("ramp.menu"), run: speedRampDialog },
      { label: t("sil.menu"), run: silenceDialog },
      { label: t("duck.menu"), run: duckDialog },
      { sep: true },
      { label: t("seq.addText"), shortcut: keyLabel("addText"), run: addText },
      { label: t("seq.addAdjust"), run: () => edit(() => { const c = makeAdjustClip(S.time); S.selClips = new Set([c.id]); }) },
      { label: t("seq.addSolid"), run: () => edit(() => { const c = makeSolidClip(S.time); S.selClips = new Set([c.id]); }) },
      { label: t("seq.addVideoTrack"), run: () => edit(() => addTrack("video")) },
      { label: t("seq.addAudioTrack"), run: () => edit(() => addTrack("audio")) },
      { sep: true },
      { label: t("nest.menu"), disabled: !S.selClips.size, run: () => void nestSelection() },
    ],
  },
  {
    key: "menu.help",
    items: () => [
      { label: t("help.shortcuts"), shortcut: keyLabel("help"), run: shortcutsDialog },
      { label: t("par.menu"), run: () => parityCheck() },
      { sep: true },
      { label: t("log.menu"), run: logDialog },
    ],
  },
];

/** File → Recent projects: newest first, with the folder as a hint, plus the Projects folder. */
function recentMenu(): MenuItem[] {
  const list = recentProjects();
  const items: MenuItem[] = list.length
    ? list.map((p) => {
        const parts = p.split(/[\\/]/);
        const file = parts.pop()!.replace(/\.nekov$/i, "");
        return { label: file, hint: parts.join("\\"), checked: p === S.path, run: () => void openRecent(p) };
      })
    : [{ label: t("recent.none"), disabled: true }];
  // more projects from the Projects folder that are not in the list
  const seen = new Set(list.map((p) => p.toLowerCase()));
  const more = projectFiles.filter((p) => !seen.has(p.toLowerCase())).slice(0, 10);
  if (more.length) {
    items.push({ sep: true }, { label: t("recent.inFolder"), disabled: true });
    for (const p of more) items.push({ label: p.split(/[\\/]/).pop()!.replace(/\.nekov$/i, ""), checked: p === S.path, run: () => void openRecent(p) });
  }
  items.push({ sep: true });
  if (status?.projectsDir) items.push({ label: t("recent.folder"), run: () => api.reveal(status!.projectsDir) });
  items.push({ label: t("recent.clear"), disabled: !list.length, run: clearRecent });
  return items;
}

function buildMenubar() {
  menubar.replaceChildren();
  for (const m of MENUS) {
    const b = h("button", { class: "mtop", "aria-haspopup": "menu" }, t(m.key));
    const openIt = () => {
      const r = b.getBoundingClientRect();
      showMenu(r.left, r.bottom + 2, m.items());
      b.classList.add("open");
    };
    b.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      if (b.classList.contains("open")) closeMenu();
      else openIt();
    });
    b.addEventListener("pointerenter", () => {
      if (document.querySelector(".mtop.open") && !b.classList.contains("open")) openIt();
    });
    menubar.append(b);
  }
}
on("lang", () => {
  buildMenubar();
  exportBtn.lastElementChild!.textContent = t("export");
});
on("status", () => {
  const name = S.path ? S.path.split(/[\\/]/).pop()!.replace(/\.nekov$/i, "") : t("untitled");
  const seq = S.project.seq;
  projName.textContent = `${S.dirty ? "• " : ""}${name}  ·  ${seq.width}×${seq.height} ${seq.fps} fps`;
  // autosave state: last time, or the error that stopped it
  const o = autosaveOpts();
  autoNote.classList.toggle("err", !!autosaveState.error);
  autoNote.textContent = autosaveState.error ? t("auto.errorShort") : autosaveState.at ? t("auto.at", { time: new Date(autosaveState.at).toLocaleTimeString(getLang() === "ru" ? "ru-RU" : "en-US", { hour: "2-digit", minute: "2-digit" }) }) : "";
  autoNote.title = autosaveState.error || (o.every ? t("auto.hint", { s: o.every }) : t("auto.off"));
  autoNote.hidden = !autoNote.textContent;
});
on("project", () => emit("status"));

function selectAll() {
  S.selClips = new Set(S.project.clips.map((c) => c.id));
  emit("selection");
}
function clearInOut() {
  S.project.inPoint = null;
  S.project.outPoint = null;
  emit("project", "view");
}

// ------------------------------------------------------------ keyboard (physical keys, see keymap.ts)

function setTool(tool: Tool) {
  S.tool = tool;
  emit("tool");
}

const COMMANDS: Record<EditCmd, () => void> = {
  play: togglePlay,
  shuttleFwd: () => shuttle(1),
  shuttleBack: () => shuttle(-1),
  stop: pause,
  stepBack: () => step(-1),
  stepFwd: () => step(1),
  // Resolve steps a second with Shift, Premiere five frames
  stepBackBig: () => step(getScheme() === "resolve" ? -Math.round(S.project.seq.fps) : -5),
  stepFwdBig: () => step(getScheme() === "resolve" ? Math.round(S.project.seq.fps) : 5),
  prevEdit: () => gotoEdit(-1),
  nextEdit: () => gotoEdit(1),
  home: () => setTime(0),
  end: () => setTime(sequenceDuration(S.project)),
  markIn,
  markOut,
  clearInOut,
  toolSelect: () => setTool("select"),
  toolTrim: () => setTool("trim"),
  toolBlade: () => setTool("blade"),
  toolRipple: () => setTool("ripple"),
  toolRoll: () => setTool("roll"),
  toolSlip: () => setTool("slip"),
  toolSlide: () => setTool("slide"),
  toolRate: () => setTool("rate"),
  split: splitAtPlayhead,
  rippleStart: () => edit(() => { const p = rippleTrimStart(S.time); if (p !== null) S.time = p; }),
  rippleEnd: () => edit(() => rippleTrimEnd(S.time)),
  lift: () => deleteSel(false),
  rippleDelete: () => deleteSel(true),
  undo,
  redo,
  copy: () => copyClips(),
  cut: () => copyClips(true),
  paste,
  selectAll,
  deselect: () => {
    S.selClips.clear();
    S.selKeys = [];
    emit("selection");
  },
  save: () => saveProj(),
  saveAs: () => saveProj(true),
  open: () => openProj(),
  new: newProjDialog,
  import: importDialog,
  export: exportDialog,
  snap: () => ((S.snap = !S.snap), emit("tool")),
  linkedSel: () => ((S.linkedSelection = !S.linkedSelection), emit("tool")),
  zoomIn: () => zoomBy(1.25),
  zoomOut: () => zoomBy(0.8),
  zoomFit: zoomToFit,
  ease: () => setSelectedInterp("ease"),
  easeIn: () => setSelectedInterp("easeIn"),
  easeOut: () => setSelectedInterp("easeOut"),
  help: shortcutsDialog,
  addText,
  addTransition: addTransitionAtPlayhead,
  addMarker: addMarkerAtPlayhead,
  prevMarker: () => gotoMarker(-1),
  nextMarker: () => gotoMarker(1),
  freeze: () => void freezeFrame(),
};

/** Text is selected (not just a caret) inside an open dialog. */
function textPickedInDialog(): boolean {
  const s = getSelection();
  if (!s || s.isCollapsed || !s.toString().trim()) return false;
  const at = (n: Node | null) => (n instanceof Element ? n : n?.parentElement)?.closest("dialog[open]");
  return !!at(s.anchorNode) || !!at(s.focusNode);
}

document.addEventListener("keydown", (e) => {
  // the office programs take their keys in their own page and grid
  if (docsActive() || sheetsActive() || slidesActive()) return;
  // the Browser: its own keys (the same ones reach it from inside a page as browser://key)
  if (browserActive()) {
    if (!document.querySelector("dialog[open]")) browserKey(e);
    return;
  }
  // Ctrl+C with text picked out in a dialog copies that text (an address, a key), not the clips or the picture
  if ((e.ctrlKey || e.metaKey) && e.code === "KeyC" && textPickedInDialog()) return;
  // the Paint tab has its own keys (and must not start playback or cut clips)
  if (paintActive()) {
    if (document.querySelector("dialog[open]") || isTyping(e)) return;
    paintKey(e);
    return;
  }
  // the 3D tab too (its own keys; the timeline's would move the video playhead)
  if (active3D()) {
    if (document.querySelector("dialog[open]") || isTyping(e)) return;
    key3D(e);
    return;
  }
  // the Graphics tab: its own keys and its own undo
  if (motionActive()) {
    if (document.querySelector("dialog[open]") || isTyping(e)) return;
    keyMotion(e);
    return;
  }
  // the VTuber tab: C calibrates, Space starts the camera
  if (vtuberActive() && !(e.ctrlKey || e.metaKey || e.altKey)) {
    if (!document.querySelector("dialog[open]") && !isTyping(e)) vtuberKey(e);
    return;
  }
  // the Player and Downloader tabs: their own keys (the timeline's would edit the hidden video project); of the Ctrl
  // shortcuts only the file ones work there, and Ctrl+V in the Downloader takes the copied addresses
  if (musicActive() || grabActive() || convertActive() || voiceActive() || assistantActive() || calendarActive() || activeWs === "home") {
    if (document.querySelector("dialog[open]") || isTyping(e)) return;
    if (calendarActive() && calendarKey(e)) return;
    if (musicActive() && (!(e.ctrlKey || e.metaKey) || e.key === "ArrowLeft" || e.key === "ArrowRight")) return void musicKey(e);
    if (grabActive() && (e.ctrlKey || e.metaKey) && e.code === "KeyV") {
      e.preventDefault();
      void navigator.clipboard.readText().then(grabDrop, () => {});
      return;
    }
    // the Converter: copied files, a copied picture or copied paths
    if (convertActive() && (e.ctrlKey || e.metaKey) && e.code === "KeyV") {
      e.preventDefault();
      void convertPaste();
      return;
    }
    const fileCmd = match(e);
    if (fileCmd === "save" || fileCmd === "saveAs" || fileCmd === "open" || fileCmd === "new") {
      e.preventDefault();
      COMMANDS[fileCmd]();
    }
    return;
  }
  // the Record tab: its own keys move and remove the chosen scene layer; only the app-wide Ctrl shortcuts work there
  if (captureActive() && !(e.ctrlKey || e.metaKey)) {
    if (!document.querySelector("dialog[open]") && !isTyping(e)) captureKey(e);
    return;
  }
  const cmd = match(e);
  if (!cmd) return;
  // the Record tab keeps its own undo (its scenes and sources, not the video project)
  if (captureActive() && (cmd === "undo" || cmd === "redo")) {
    if (document.querySelector("dialog[open]:not(.dlg-float)") || isTyping(e)) return;
    e.preventDefault();
    captureUndo(cmd === "redo");
    return;
  }
  // dialogs keep plain keys for their own fields; app-wide Ctrl shortcuts still work
  if (document.querySelector("dialog[open]") && !(e.ctrlKey || e.metaKey)) return;
  if (isTyping(e) && cmd !== "save" && cmd !== "export") return;
  e.preventDefault();
  COMMANDS[cmd]();
});

// another tab asks to be shown (the 3D tab sending a render to Paint)
document.addEventListener("nv:showWs", (e) => {
  const id = (e as CustomEvent<string>).detail as WsId;
  if (id in WORKSPACES) setWorkspace(id);
});

// an image clip opened in the Paint tab ("Edit in Paint" in the timeline menu)
document.addEventListener("nv:paintEdit", (e) => {
  const c = S.project.clips.find((x) => x.id === (e as CustomEvent<string>).detail);
  const m = c?.mediaId ? S.project.media.find((x) => x.id === c.mediaId) : undefined;
  if (!c || !m) return;
  setWorkspace("paint");
  void editImageInPaint(m.path, c.name || m.name, c.id);
});

// an image clip opened in Photoshop (or whatever Windows opens .psd with): each save there swaps the clip's picture
document.addEventListener("nv:outsideEdit", (e) => {
  const id = (e as CustomEvent<string>).detail;
  const c = S.project.clips.find((x) => x.id === id);
  const m = c?.mediaId ? S.project.media.find((x) => x.id === c.mediaId) : undefined;
  if (!c || !m) return;
  const name = c.name || m.name;
  void editFileOutside(m.path, name, `clip_${id}`, async (flat) => {
    const path = await savePicture(flat, name);
    if (!path) return;
    const before = snapshot();
    const items = await importPaths([path], true);
    const cl = S.project.clips.find((x) => x.id === id && x.kind === "image");
    if (!cl || !items[0]) return;
    cl.mediaId = items[0].id;
    commit(before);
    emit("project", "media");
    toast(t("pt.updatedClip", { name: cl.name || name }));
  });
});

// ------------------------------------------------------------ native file drop: link by path

function within(r: DOMRect, x: number, y: number) {
  return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
}

function zoneAt(x: number, y: number): "timeline" | "monitor" | "bin" | null {
  if (within(timelineRect(), x, y)) return "timeline";
  if (within(monitorRect(), x, y)) return "monitor";
  if (within(pBin.el.getBoundingClientRect(), x, y)) return "bin";
  return null;
}

function showDropZone(zone: ReturnType<typeof zoneAt>) {
  const el = zone === "timeline" ? pTl.el : zone === "monitor" ? pMon.el : zone === "bin" ? pBin.el : null;
  dropOverlay.hidden = !el;
  if (!el) return;
  const r = el.getBoundingClientRect();
  Object.assign(dropOverlay.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
}

async function setupDragDrop() {
  if (!isTauri()) return;
  await getCurrentWebview().onDragDropEvent(async (ev) => {
    const p = ev.payload;
    if (p.type === "leave") {
      showDropZone(null);
      externalLeave();
      return;
    }
    const dpr = devicePixelRatio || 1;
    const x = p.position.x / dpr,
      y = p.position.y / dpr;
    if (p.type === "enter" || p.type === "over") {
      if (activeWs !== "home" && !paintActive() && !active3D() && !motionActive() && !captureActive() && !vtuberActive() && !musicActive() && !grabActive() && !convertActive() && !voiceActive() && !docsActive() && !sheetsActive() && !slidesActive() && !browserActive() && !assistantActive() && !calendarActive()) showDropZone(zoneAt(x, y));
      return;
    }
    // the home screen takes no files
    if (activeWs === "home") return showDropZone(null);
    if (p.type === "drop" && paintActive()) return void paintDrop(p.paths);
    if (p.type === "drop" && active3D()) return void drop3D(p.paths);
    if (p.type === "drop" && vtuberActive()) return void vtuberDrop(p.paths);
    if (p.type === "drop" && musicActive()) return void musicDrop(p.paths);
    if (p.type === "drop" && grabActive()) return;
    if (p.type === "drop" && convertActive()) return void convertDrop(p.paths);
    if (p.type === "drop" && docsActive()) return void docsDrop(p.paths);
    if (p.type === "drop" && sheetsActive()) return void sheetsDrop(p.paths);
    if (p.type === "drop" && slidesActive()) return void slidesDrop(p.paths);
    if (p.type === "drop" && browserActive()) return void browserDrop(p.paths);
    if (p.type === "drop" && assistantActive()) return;
    if (p.type === "drop" && calendarActive()) return void calendarDrop(p.paths, x, y);
    if (p.type === "drop") {
      showDropZone(null);
      const zone = zoneAt(x, y);
      const items = await importPaths(p.paths);
      if (!items.length) return;
      if (zone === "timeline") externalDrop(x, y, items);
      else if (zone === "monitor") insertAtPlayhead(items);
      toast(t("toast.linked", { n: items.length }));
      maybeOfferMatch(items);
    }
  });
}

// stop the webview from navigating to files dropped outside the drop handler
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => e.preventDefault());
window.addEventListener("contextmenu", (e) => {
  if (!(e.target as HTMLElement).closest("input, textarea")) e.preventDefault();
});
window.addEventListener("beforeunload", (e) => {
  if ((S.dirty || paintDirty() || dirty3D() || (built.has("docs") && docsDirty()) || (built.has("sheets") && sheetsDirty()) || (built.has("slides") && slidesDirty())) && !isTauri()) e.preventDefault();
});

// ------------------------------------------------------------ boot

buildMenubar();
buildBin(pBin.body, { importDialog, insertAtPlayhead, reveal: (p) => api.reveal(p), remove: removeMedia });
buildMonitor(pMon.body);
buildLibrary(pLeft.body("effects"));
buildTemplates(pLeft.body("templates"));
buildEffects(pFx.body);
buildTimeline(pTl.body);
startLoop();
installColorInputs();
// AI apps (MCP, src/mcp): what they need from the shell
/** a program's work not yet saved */
const unsavedIn = (id: string) =>
  id === "video" ? S.dirty
  : id === "paint" ? built.has("paint") && paintDirty()
  : id === "model3d" ? built.has("model3d") && dirty3D()
  : id === "docs" ? built.has("docs") && docsDirty()
  : id === "sheets" ? built.has("sheets") && sheetsDirty()
  : id === "slides" ? built.has("slides") && slidesDirty()
  : false;
setMcpHost({
  apps: () =>
    APPS.map((x) => ({
      id: x.id,
      name: t(x.key),
      open: openApps.includes(x.id),
      unsaved: unsavedIn(x.id),
    })),
  current: () => ({ app: appOf(activeWs) ?? "home", tab: activeWs }),
  show(id, tab) {
    if (id === "home") return setWorkspace("home");
    const a = APPS.find((x) => x.id === id);
    if (!a) throw new Error(`no program "${id}"; they are ${APPS.map((x) => x.id).join(", ")}`);
    setWorkspace(a.id === "video" ? (tab && a.ws.includes(tab as WsId) ? (tab as WsId) : editWs) : a.ws[0]);
  },
  commands: COMMANDS,
  place: insertAtPlayhead,
});
emit("project", "selection", "time", "status", "media", "tool");

(async () => {
  if (!isTauri()) return;
  await loadStatus();
  if (!status?.ffmpeg) toast(t("settings.ffmpegMissing"), "error");
  await setupDragDrop();
  await restoreSession();
  await refreshProjectFiles();
  startAutosave();
  // Paint made already (it was the tab in front): its unsaved pictures now; otherwise when it is first opened
  booted = true;
  void initMcp();
  if (built.has("paint")) await restorePaint();
  // hotkeys of the Record tab are heard while another program is in front: it is made for them
  if (captureHasHotkeys()) ensureBuilt("capture");
  // and so is the Voice tab for the live voice's hotkey
  if (voiceHasHotkey()) ensureBuilt("voice");
  // the Assistant's face over other programs and its system-wide keys
  void startAssistantWidget();
  // the Calendar's reminders come from Rust; a notification or the tray opens the Calendar here, "Quit" closes as usual
  let quitting = false;
  void startCalendar(
    (r) => {
      openApp("calendar");
      ensureBuilt("calendar");
      setWorkspace("calendar");
      calendarOpen(r);
    },
    () => {
      quitting = true;
      void getCurrentWindow().close();
    },
    // the quick box's words the parser did not get: the Assistant reads them and adds the record itself
    (text) => {
      openApp("assistant");
      ensureBuilt("assistant");
      setWorkspace("assistant");
      if (asst.busy()) return void toast(t("cal.q.busy"));
      void sendToAssistant(t("cal.q.askText", { text }));
    },
    // the morning summary read aloud, in the voice the Assistant answers in
    (text, aloud) => aloud && void speakAloud(text),
  );
  // pictures follow the project's autosave rhythm (a Paint never made has none, and must not clear the saved ones)
  setInterval(() => {
    if (autosaveOpts().every > 0 && built.has("paint")) void paintAutosave();
    void autosave3D();
  }, 60000);
  // closing the window saves first (at most a few seconds), so the last minute of work is never lost
  let closing = false;
  await getCurrentWindow().onCloseRequested(async (e) => {
    if (closing) return;
    e.preventDefault();
    // with reminders ahead the window only hides in the tray (the Calendar's setting); the work is saved all the same
    if (!quitting && (await cal.toTray().catch(() => false))) {
      void (S.dirty ? autosaveNow() : true);
      if (built.has("paint")) void paintAutosave();
      void autosave3D();
      return;
    }
    quitting = false;
    // an office document with changes: saved, left or the closing called off
    if (built.has("docs") && !(await docsConfirmClose())) return;
    if (built.has("sheets") && !(await sheetsConfirmClose())) return;
    if (built.has("slides") && !(await slidesConfirmClose())) return;
    if (built.has("convert") && !(await convertConfirmClose())) return;
    if (built.has("browser") && !(await browserConfirmClose())) return;
    closing = true;
    await saveForQuit();
    await getCurrentWindow().destroy();
  });
  // updates (src/update.ts): what a restart would cut, and the same saving as closing the window
  setUpdateHost({
    busy: () => {
      const out: string[] = [];
      if (exportBusy() || queueRunning()) out.push(t("upd.busy.export"));
      const cv = built.has("convert") ? convertBusy() : 0;
      if (cv) out.push(t("upd.busy.convert", { n: cv }));
      if (rec.recording) out.push(t("upd.busy.record"));
      if (rec.streaming) out.push(t("upd.busy.stream"));
      if (asst.busy()) out.push(t("upd.busy.assistant"));
      const dl = built.has("browser") ? browserBusy() : 0;
      if (dl) out.push(t("upd.busy.download", { n: dl }));
      const unsaved = APPS.filter((x) => unsavedIn(x.id)).map((x) => t(x.key));
      if (unsaved.length) out.push(t("upd.busy.unsaved", { list: unsaved.join(", ") }));
      return out;
    },
    prepare: async () => {
      if (built.has("docs") && !(await docsConfirmClose())) return false;
      if (built.has("sheets") && !(await sheetsConfirmClose())) return false;
      if (built.has("slides") && !(await slidesConfirmClose())) return false;
      await saveForQuit();
      return true;
    },
  });
  void startUpdates();
})();

/** What closing the window saves (at most a few seconds), so the last minute of work is never lost. */
async function saveForQuit() {
  const work = Promise.all([S.dirty ? autosaveNow() : true, built.has("paint") ? paintAutosave() : true, autosave3D()]);
  await Promise.race([work, new Promise((r) => setTimeout(r, 4000))]).catch(() => {});
}

// keep references used only for side effects
void confirmDiscard;
void play;
void rebaseClock;

// dev-only handle for automated checks
if (import.meta.env.DEV) {
  (window as any).__nv = { S, importPaths, insertAtPlayhead, emit, setWorkspace };
  // `npm run bench` (scripts/bench.mjs) starts the app with this set: the speed measurements in bench/ run
  if (import.meta.env.VITE_NV_BENCH) void import("../bench/run");
}
