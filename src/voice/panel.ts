// The VOICE tab: on first use it offers to download the engine (Python, PyTorch, the RVC code; ~3.8 GB, all inside
// the voice\ folder next to the app), then shows the library of voices and re-voicing a file. Where the folder is and
// how big it got sits under "Settings". The live voice (the microphone changed while a call listens) is in live.ts;
// the instant clone and training come in later parts.
import { open } from "@tauri-apps/plugin-dialog";
import { api, onEvent } from "../backend";
import { getLang, t, type I18nKey } from "../i18n";
import { dialog, h, icon, toast } from "../ui";
import * as E from "./engine";
import { buildFile, fileBusy, isMedia, setInput } from "./file";
import { buildTraining, cloneDrop, cloneOpen } from "./clone";
import { addFromPaths, buildLibrary } from "./library";
import { buildLive, refresh as refreshLive } from "./live";

const tt = (k: string, p?: Record<string, string | number>) => t(k as I18nKey, p);

let root: HTMLElement | null = null;
let shown = false;
let info: E.Info | null = null;
let seed: E.SeedInfo | null = null;
let setupEl: HTMLElement;
let mainEl: HTMLElement;
let setEl: HTMLDetailsElement;
let fileSec: HTMLElement;
let liveEl: HTMLElement;
let installing = false;
let failed = "";
let progress: E.InstallProgress | null = null;

export const voiceActive = () => shown;
const ready = () => !!info?.installed;

const gb = (n: number) => (n / 1e9).toLocaleString(getLang() === "en" ? "en" : "ru", { maximumFractionDigits: n >= 1e10 ? 0 : 1 });
const mb = (n: number) => (n / 1e6).toLocaleString(getLang() === "en" ? "en" : "ru", { maximumFractionDigits: 0 });
const size = (n: number) => (n >= 1e9 ? tt("vc.gb", { n: gb(n) }) : tt("vc.mb", { n: mb(n) }));

// ------------------------------------------------------------------ the tab
export function buildVoice(): HTMLElement {
  setupEl = h("section", { class: "vc-card vc-setup" });
  fileSec = buildFile(ready);
  liveEl = buildLive(ready);
  mainEl = h("div", { class: "vc-main", hidden: true }, buildTraining(), buildLibrary(ready), liveEl, fileSec);
  setEl = h("details", { class: "vc-card vc-set" }) as HTMLDetailsElement;
  setEl.ontoggle = () => setEl.open && void refreshInfo();
  root = h("section", { class: "vc", hidden: true, "aria-label": tt("ws.voice") }, h("div", { class: "vc-body" }, setupEl, mainEl, setEl));
  void onEvent<E.InstallProgress>("voice-install", (p) => ((progress = p), (installing = true), renderSetup()));
  void onEvent<E.InstallEnd>("voice-install-end", (e) => void installEnd(e));
  void onEvent<E.InstallEnd>("voice-seed-install-end", () => void refreshInfo());
  return root;
}

export function showVoice(v: boolean) {
  if (!root || shown === v) return;
  shown = v;
  root.hidden = !v;
  if (v)
    void refreshInfo().then(async () => {
      if (ready()) await E.refresh().catch((e) => toast(E.errMsg(e), "error"));
      void refreshLive();
    });
}

async function refreshInfo() {
  try {
    info = await E.info();
    installing = info.installing;
    seed = info.installed ? await E.seedInfo().catch(() => null) : null;
  } catch (e) {
    toast(E.errMsg(e), "error");
  }
  render();
}

function render() {
  if (!root) return;
  const ok = ready();
  setupEl.hidden = ok;
  mainEl.hidden = !ok;
  // the live voice's effects need no engine: before it is downloaded the card stands under the download
  if (ok && liveEl.parentElement !== mainEl) mainEl.insertBefore(liveEl, fileSec);
  else if (!ok && liveEl.previousElementSibling !== setupEl) setupEl.after(liveEl);
  renderSetup();
  renderSettings();
}

/** Files dropped on the tab: voice models go to the library, sound or video to re-voicing. */
export function voiceDrop(paths: string[]) {
  if (!ready()) return void toast(tt("vc.err.noEngine"), "error");
  const models = paths.filter((p) => E.MODEL_EXT.includes(E.extOf(p)));
  const media = paths.filter(isMedia);
  // with the clone dialog open, a recording is for the clone
  if (cloneOpen() && media.length) return void cloneDrop(media);
  if (models.length) void addFromPaths(models);
  else if (media.length) {
    if (fileBusy()) return void toast(tt("vc.file.busy"));
    setInput(media[0]);
    fileSec.scrollIntoView({ behavior: "smooth", block: "nearest" });
  } else if (paths.length) {
    // a folder can hold a voice (model + index)
    void addFromPaths(paths);
  }
}

// ------------------------------------------------------------------ first use: the engine download
function renderSetup() {
  if (!setupEl || ready()) return;
  const i = info;
  const gpuLine = i?.gpu ? h("div", { class: "vc-st ok" }, tt("vc.setup.gpu", { gpu: i.gpu })) : h("div", { class: "vc-st bad" }, tt("vc.setup.noGpu"));
  const body: (HTMLElement | null)[] = [
    h("div", { class: "vc-head" }, icon("voice", 22), h("h3", {}, tt("vc.setup.t"))),
    h("p", { class: "vc-p" }, tt("vc.setup.d", { size: gb(i?.needBytes ?? 3.8e9) })),
    gpuLine,
    h("div", { class: "vc-hint" }, tt("vc.setup.where", { path: i ? `${i.root}\\engine` : "voice\\engine" })),
  ];
  if (installing) {
    const step = progress ? tt(`vc.step.${progress.step}`) : tt("vc.step.uv");
    const pct = progress ? Math.round(progress.p * 100) : 0;
    const bar = h("div", { class: `vc-bar${progress && progress.p > 0 ? "" : " busy"}`, role: "progressbar", "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": pct });
    bar.style.setProperty("--p", `${pct}%`);
    body.push(
      h("div", { class: "vc-st", role: "status" }, progress?.detail ? `${step} · ${progress.detail}` : step),
      bar,
      h("div", { class: "vc-row vc-actions" }, h("button", { class: "btn", onclick: () => void E.installCancel() }, icon("x", 14), h("span", {}, tt("vc.cancel")))),
    );
  } else {
    if (failed) body.push(h("div", { class: "vc-st bad", role: "alert" }, failed));
    body.push(
      h(
        "div",
        { class: "vc-row vc-actions" },
        h("button", { class: "btn primary", onclick: () => void install() }, icon("download", 14), h("span", {}, failed ? tt("vc.setup.retry") : tt("vc.setup.go"))),
        h("button", { class: "btn", onclick: () => void changeRoot() }, icon("open", 14), h("span", {}, tt("vc.set.change"))),
      ),
    );
  }
  body.push(
    h(
      "details",
      { class: "vc-src" },
      h("summary", {}, tt("vc.setup.src")),
      h(
        "ul",
        {},
        h("li", {}, tt("vc.src.applio")),
        h("li", {}, tt("vc.src.sep")),
        h("li", {}, tt("vc.src.torch")),
        h("li", {}, tt("vc.src.models")),
      ),
    ),
  );
  setupEl.replaceChildren(...body.filter((x): x is HTMLElement => !!x));
}

async function install() {
  failed = "";
  progress = null;
  installing = true;
  renderSetup();
  try {
    await E.install();
  } catch (e) {
    installing = false;
    failed = E.errMsg(e);
    renderSetup();
  }
}

async function installEnd(e: E.InstallEnd) {
  installing = false;
  progress = null;
  failed = e.ok || e.code === "cancelled" ? "" : E.errMsg(`${e.code}: ${e.error}`, "voice-install");
  if (e.ok) {
    toast(tt("vc.setup.done"));
    if (e.health && e.health.cuda === false && info?.gpu) toast(tt("vc.setup.noCuda"), "error");
  }
  await refreshInfo();
  if (ready()) await E.refresh().catch(() => undefined);
}

// ------------------------------------------------------------------ settings: the folder, sizes, the engine
function renderSettings() {
  if (!setEl) return;
  const i = info;
  const h0 = i?.health;
  const rows: HTMLElement[] = [h("summary", {}, icon("settings", 14), h("span", {}, tt("vc.set.t")))];
  if (i) {
    rows.push(
      h("div", { class: "vc-grid2" }, h("span", { class: "vc-l" }, tt("vc.set.path")), h("span", { class: "vc-path", title: i.root }, i.root)),
      i.fallback ? h("div", { class: "vc-hint" }, tt("vc.set.fallback")) : h("span", {}),
      h(
        "div",
        { class: "vc-grid2" },
        h("span", { class: "vc-l" }, tt("vc.set.engine")),
        h("span", {}, i.installed ? size(i.engineBytes) : tt("vc.set.none")),
        h("span", { class: "vc-l" }, tt("vc.set.voices")),
        h("span", {}, size(i.voicesBytes)),
        h("span", { class: "vc-l", title: seed ? `${seed.source} · ${seed.license}` : "" }, tt("vc.set.seed")),
        h("span", { class: "vc-row" }, h("span", {}, seed?.installed ? size(seed.bytes) : tt("vc.set.none")), seed?.installed ? h("button", { class: "btn btn-sm vc-danger", onclick: () => removeSeed() }, tt("vc.set.remove")) : null),
        h("span", { class: "vc-l" }, tt("vc.set.device")),
        h("span", {}, h0?.cuda ? `${h0.gpu ?? i.gpu}${h0.arch ? ` (${h0.arch})` : ""}` : i.installed ? tt("vc.set.cpu") : i.gpu || tt("vc.set.cpu")),
      ),
      h(
        "div",
        { class: "vc-row vc-actions" },
        h("button", { class: "btn btn-sm", onclick: () => void api.openPath(i.root) }, icon("folder", 14), h("span", {}, tt("vc.set.open"))),
        h("button", { class: "btn btn-sm", onclick: () => void changeRoot() }, icon("open", 14), h("span", {}, tt("vc.set.change"))),
        i.custom ? h("button", { class: "btn btn-sm", onclick: () => void moveRoot("") }, tt("vc.set.default")) : h("span", {}),
        i.installed ? h("button", { class: "btn btn-sm vc-danger", onclick: () => removeEngine() }, icon("trash", 14), h("span", {}, tt("vc.set.remove"))) : h("span", {}),
      ),
    );
  }
  setEl.replaceChildren(...rows);
}

async function changeRoot() {
  const f = await open({ directory: true, title: tt("vc.set.pick") });
  if (typeof f === "string") await moveRoot(f);
}

async function moveRoot(to: string) {
  if (installing || fileBusy()) return void toast(tt("vc.err.busy"), "error");
  try {
    const p = await E.setRoot(to);
    toast(tt("vc.set.moved", { path: p }));
  } catch (e) {
    toast(E.errMsg(e), "error");
  }
  await refreshInfo();
  if (ready()) await E.refresh().catch(() => undefined);
}

function removeEngine() {
  const dl = dialog(tt("vc.set.removeT"), h("p", { class: "vc-p" }, tt("vc.set.removeD", { size: info ? size(info.engineBytes) : "" })), [
    h("button", { class: "btn", onclick: () => dl.close() }, tt("vc.cancel")),
    h(
      "button",
      {
        class: "btn vc-danger",
        onclick: async () => {
          dl.close();
          try {
            await E.removeEngine();
          } catch (e) {
            toast(E.errMsg(e), "error");
          }
          await refreshInfo();
        },
      },
      tt("vc.set.remove"),
    ),
  ]);
}

function removeSeed() {
  const dl = dialog(tt("vc.set.seedRemoveT"), h("p", { class: "vc-p" }, tt("vc.set.seedRemoveD", { size: seed ? size(seed.bytes) : "" })), [
    h("button", { class: "btn", onclick: () => dl.close() }, tt("vc.cancel")),
    h(
      "button",
      {
        class: "btn vc-danger",
        onclick: async () => {
          dl.close();
          try {
            await E.seedRemove();
          } catch (e) {
            toast(E.errMsg(e), "error");
          }
          await refreshInfo();
        },
      },
      tt("vc.set.remove"),
    ),
  ]);
}
