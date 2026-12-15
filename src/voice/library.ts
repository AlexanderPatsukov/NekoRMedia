// The Voice tab's library: a grid of voices (picture or letter, name, type, Listen, a menu) and adding a voice by a
// link (Hugging Face or a direct .zip / .pth / .index / .onnx) or from files. Which voices exist is voices\ on disk;
// engine.ts keeps the list.
import { open } from "@tauri-apps/plugin-dialog";
import { api, fileUrl, onEvent } from "../backend";
import { t, type I18nKey } from "../i18n";
import { dialog, h, icon, iconButton, showMenu, toast, type MenuItem } from "../ui";
import { cloneDialog } from "./clone";
import * as E from "./engine";

const tt = (k: string, p?: Record<string, string | number>) => t(k as I18nKey, p);
const HF_SEARCH = "https://huggingface.co/models?search=rvc";

let gridEl: HTMLElement;
let emptyEl: HTMLElement;
let playing: { id: string; audio: HTMLAudioElement } | null = null;
const busy = new Set<string>();
let ready = () => true;

export function buildLibrary(engineReady: () => boolean): HTMLElement {
  ready = engineReady;
  gridEl = h("div", { class: "vc-grid", role: "list" });
  emptyEl = h("div", { class: "vc-empty" }, tt("vc.lib.empty"));
  E.onVoices(render);
  return h(
    "section",
    { class: "vc-card" },
    h("div", { class: "vc-head" }, h("h3", {}, tt("vc.lib.t")), h("span", { class: "grow" }), h("button", { class: "btn btn-sm primary", onclick: () => addDialog() }, icon("plus", 14), h("span", {}, tt("vc.add")))),
    emptyEl,
    gridEl,
  );
}

const KIND: Record<string, string> = { rvc: "RVC", instant: "vc.kind.instant", trained: "vc.kind.trained" };
const kindText = (k: string) => (KIND[k]?.startsWith("vc.") ? tt(KIND[k]) : (KIND[k] ?? k));

function render() {
  if (!gridEl) return;
  const vs = E.list();
  emptyEl.hidden = vs.length > 0;
  gridEl.replaceChildren(...vs.map(card));
}

function card(v: E.Voice): HTMLElement {
  const pic = v.cover ? h("img", { class: "vc-pic", src: `${fileUrl(v.cover)}?${v.size}`, alt: "" }) : h("div", { class: "vc-pic vc-letter", "aria-hidden": "true" }, (v.name.trim()[0] ?? "?").toUpperCase());
  const isPlaying = playing?.id === v.id;
  const play = iconButton(isPlaying ? "pause" : "play", isPlaying ? tt("vc.stopListen") : tt("vc.listen"), () => void listen(v), "ibtn-sm");
  if (busy.has(v.id)) play.classList.add("vc-spin");
  const more = iconButton("more", tt("vc.more"), (e) => menu(v, e), "ibtn-sm");
  return h(
    "div",
    { class: "vc-voice", role: "listitem", title: v.name, oncontextmenu: (e: MouseEvent) => (e.preventDefault(), menu(v, e)) },
    pic,
    h("div", { class: "vc-vname" }, v.name),
    h("div", { class: "vc-vrow" }, h("span", { class: "vc-kind" }, kindText(v.kind)), v.index || v.kind === "instant" ? null : h("span", { class: "vc-kind vc-warn", title: tt("vc.noIndexT") }, tt("vc.noIndex")), h("span", { class: "grow" }), play, more),
  );
}

async function listen(v: E.Voice) {
  if (playing) {
    const was = playing.id;
    playing.audio.pause();
    playing = null;
    render();
    if (was === v.id) return;
  }
  if (!v.sample && !ready()) return void toast(tt("vc.err.noEngine"), "error");
  busy.add(v.id);
  render();
  try {
    // without a sample of its own, Windows reads a phrase and the voice says it (made once, kept as sample.wav)
    const path = v.sample || (await E.sample(v.id, tt("vc.sampleText")));
    const audio = new Audio(fileUrl(path));
    playing = { id: v.id, audio };
    audio.onended = () => ((playing = null), render());
    await audio.play();
    if (!v.sample) void E.refresh();
  } catch (e) {
    playing = null;
    toast(E.errMsg(e), "error");
  } finally {
    busy.delete(v.id);
    render();
  }
}

function menu(v: E.Voice, e: MouseEvent) {
  const items: MenuItem[] = [{ label: tt("vc.rename"), run: () => rename(v) }, { label: tt("vc.setPicture"), run: () => void picture(v) }];
  if (v.cover) items.push({ label: tt("vc.dropPicture"), run: () => void E.update(v.id, { cover: "" }).catch((x) => toast(E.errMsg(x), "error")) });
  items.push({ label: tt("vc.reveal"), run: () => void api.reveal(v.model || v.dir) }, { sep: true }, { label: tt("vc.delete"), run: () => confirmDelete(v) });
  showMenu(e.clientX, e.clientY, items);
}

function rename(v: E.Voice) {
  const inp = h("input", { class: "input", value: v.name, maxlength: 80 }) as HTMLInputElement;
  const ok = () => {
    const n = inp.value.trim();
    dl.close();
    if (n && n !== v.name) void E.update(v.id, { name: n }).catch((x) => toast(E.errMsg(x), "error"));
  };
  inp.onkeydown = (e) => e.key === "Enter" && ok();
  const dl = dialog(tt("vc.rename"), h("div", { class: "vc-form" }, inp), [h("button", { class: "btn", onclick: () => dl.close() }, t("dlg.cancel")), h("button", { class: "btn primary", onclick: ok }, t("dlg.ok"))]);
  setTimeout(() => inp.select(), 0);
}

async function picture(v: E.Voice) {
  const f = await open({ multiple: false, filters: [{ name: tt("vc.pictures"), extensions: ["png", "jpg", "jpeg", "webp"] }] });
  if (typeof f === "string") await E.update(v.id, { cover: f }).catch((x) => toast(E.errMsg(x), "error"));
}

function confirmDelete(v: E.Voice) {
  const dl = dialog(tt("vc.deleteT"), h("p", { class: "vc-p" }, tt("vc.deleteD", { name: v.name })), [
    h("button", { class: "btn", onclick: () => dl.close() }, t("dlg.cancel")),
    h(
      "button",
      {
        class: "btn vc-danger",
        onclick: () => {
          dl.close();
          if (playing?.id === v.id) (playing.audio.pause(), (playing = null));
          void E.remove(v.id).catch((x) => toast(E.errMsg(x), "error"));
        },
      },
      tt("vc.delete"),
    ),
  ]);
}

// ------------------------------------------------------------------ adding
/** Files dropped on the tab that make a voice (.zip, .pth, .index, .onnx or a folder holding them) */
export async function addFromPaths(paths: string[]) {
  toast(tt("vc.adding"));
  try {
    const v = await E.addFiles(paths);
    toast(tt("vc.added", { name: v.name }));
  } catch (e) {
    toast(E.errMsg(e), "error");
  }
}

export function addDialog() {
  const url = h("input", { class: "input vc-url", type: "url", placeholder: "https://huggingface.co/…", spellcheck: false }) as HTMLInputElement;
  const name = h("input", { class: "input", placeholder: tt("vc.add.nameHint"), maxlength: 80 }) as HTMLInputElement;
  const status = h("div", { class: "vc-st", role: "status" });
  const bar = h("div", { class: "vc-bar busy", hidden: true });
  let working = false;
  let unlisten: (() => void) | null = null;
  const go = h("button", { class: "btn primary" }, icon("download", 14), h("span", {}, tt("vc.add.byLink"))) as HTMLButtonElement;
  const files = h("button", { class: "btn" }, icon("open", 14), h("span", {}, tt("vc.add.fromFile"))) as HTMLButtonElement;
  const folder = h("button", { class: "btn" }, icon("folder", 14), h("span", {}, tt("vc.add.fromFolder"))) as HTMLButtonElement;
  // the third way: a voice from a recording of someone speaking (its own dialog)
  const clone = h("button", { class: "btn", onclick: () => (dl.close(), cloneDialog()) }, icon("voice", 14), h("span", {}, tt("vc.add.cloneGo"))) as HTMLButtonElement;
  const setBusy = (b: boolean, text = "") => {
    working = b;
    go.disabled = files.disabled = folder.disabled = clone.disabled = b;
    bar.hidden = !b;
    status.className = "vc-st";
    status.textContent = text;
  };
  const done = (v: E.Voice) => {
    setBusy(false);
    dl.close();
    toast(tt("vc.added", { name: v.name }));
  };
  const failed = (e: unknown) => {
    setBusy(false);
    if (/^cancelled/.test(String(e))) return;
    status.className = "vc-st bad";
    status.textContent = E.errMsg(e);
  };
  go.onclick = async () => {
    const u = url.value.trim();
    if (!/^https?:\/\/\S+$/i.test(u)) return void ((status.className = "vc-st bad"), (status.textContent = tt("vc.err.badLink")));
    setBusy(true, tt("vc.add.downloading"));
    unlisten = await onEvent<{ file: string; received: number }>("voice-add-progress", (e) => {
      if (working) status.textContent = `${tt("vc.add.downloading")} ${e.file}: ${tt("vc.mb", { n: (e.received / 1e6).toFixed(1) })}`;
    });
    try {
      done(await E.addUrl(u, name.value.trim() || undefined));
    } catch (e) {
      failed(e);
    } finally {
      unlisten?.();
      unlisten = null;
    }
  };
  url.onkeydown = (e) => e.key === "Enter" && go.click();
  const fromPicked = async (paths: string[]) => {
    if (!paths.length) return;
    setBusy(true, tt("vc.adding"));
    try {
      done(await E.addFiles(paths, name.value.trim() || undefined));
    } catch (e) {
      failed(e);
    }
  };
  files.onclick = async () => {
    const f = await open({ multiple: true, filters: [{ name: tt("vc.add.models"), extensions: E.MODEL_EXT }] });
    await fromPicked(Array.isArray(f) ? f : typeof f === "string" ? [f] : []);
  };
  folder.onclick = async () => {
    const f = await open({ directory: true });
    if (typeof f === "string") await fromPicked([f]);
  };
  const body = h(
    "div",
    { class: "vc-form vc-add" },
    h("label", { class: "vc-l" }, tt("vc.add.link")),
    h("div", { class: "vc-row" }, url, go),
    h("div", { class: "vc-hint" }, tt("vc.add.linkHint"), " ", h("a", { href: "#", title: tt("vc.add.search"), onclick: (e: MouseEvent) => (e.preventDefault(), void api.openUrl(HF_SEARCH).catch(() => {})) }, "huggingface.co/models?search=rvc")),
    h("label", { class: "vc-l" }, tt("vc.add.or")),
    h("div", { class: "vc-row" }, files, folder),
    h("div", { class: "vc-hint" }, tt("vc.add.fileHint")),
    h("label", { class: "vc-l" }, tt("vc.add.clone")),
    h("div", { class: "vc-row" }, clone),
    h("div", { class: "vc-hint" }, tt("vc.add.cloneHint")),
    h("label", { class: "vc-l" }, tt("vc.add.name")),
    name,
    bar,
    status,
  );
  const dl = dialog(tt("vc.add.t"), body, [h("button", { class: "btn", onclick: () => dl.close() }, t("dlg.close"))], () => {
    if (working) void E.addCancel();
    unlisten?.();
  });
  setTimeout(() => url.focus(), 0);
}
