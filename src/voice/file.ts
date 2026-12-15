// The Voice tab's "Re-voice a file": a track or a video, a voice and its settings; for songs the voice can be taken
// out of the music first and the music mixed back. A video comes out as a video with the new sound. The output is a
// new file next to the original ("name (voice Megumin).mp4"), never over it (voice.rs reserves the name).
import { open } from "@tauri-apps/plugin-dialog";
import { api, fileUrl } from "../backend";
import { getLang, t, type I18nKey } from "../i18n";
import { h, icon, toast } from "../ui";
import * as E from "./engine";

const tt = (k: string, p?: Record<string, string | number>) => t(k as I18nKey, p);
const KEY = "nv.voice.file";

interface Opts {
  voice: string;
  pitch: number;
  indexRate: number;
  protect: number;
  separate: boolean;
  folder: string;
}
const opts: Opts = { voice: "", pitch: 0, indexRate: 0.75, protect: 0.33, separate: false, folder: "", ...(JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Opts>) };
const save = () => localStorage.setItem(KEY, JSON.stringify(opts));

let input = "";
let job: { id: string; output: string } | null = null;
let ready = () => true;
let el: {
  name: HTMLElement;
  voice: HTMLSelectElement;
  pitch: HTMLInputElement;
  pitchV: HTMLElement;
  index: HTMLInputElement;
  indexV: HTMLElement;
  sep: HTMLInputElement;
  where: HTMLElement;
  go: HTMLButtonElement;
  stop: HTMLButtonElement;
  bar: HTMLElement;
  st: HTMLElement;
  result: HTMLElement;
};

const MEDIA = ["mp3", "wav", "m4a", "aac", "ogg", "opus", "flac", "wma", "mp4", "mkv", "mov", "m4v", "webm", "avi", "flv", "ts", "wmv", "3gp", "mts", "m2ts"];
export const isMedia = (p: string) => MEDIA.includes(E.extOf(p));
export const fileBusy = () => job !== null;

export function buildFile(engineReady: () => boolean): HTMLElement {
  ready = engineReady;
  const range = (min: number, max: number, stepv: number, value: number, label: string) => h("input", { type: "range", class: "vc-range", min, max, step: stepv, value, "aria-label": label }) as HTMLInputElement;
  el = {
    name: h("div", { class: "vc-fname" }, tt("vc.file.none")),
    voice: h("select", { class: "input", "aria-label": tt("vc.voice") }) as HTMLSelectElement,
    pitch: range(-12, 12, 1, opts.pitch, tt("vc.pitch")),
    pitchV: h("span", { class: "vc-val" }),
    index: range(0, 1, 0.05, opts.indexRate, tt("vc.similar")),
    indexV: h("span", { class: "vc-val" }),
    sep: h("input", { type: "checkbox", checked: opts.separate }) as HTMLInputElement,
    where: h("span", { class: "vc-hint" }),
    go: h("button", { class: "btn primary" }, icon("voice", 14), h("span", {}, tt("vc.file.go"))) as HTMLButtonElement,
    stop: h("button", { class: "btn", hidden: true }, icon("x", 14), h("span", {}, tt("vc.cancel"))) as HTMLButtonElement,
    bar: h("div", { class: "vc-bar busy", hidden: true }),
    st: h("div", { class: "vc-st", role: "status" }),
    result: h("div", { class: "vc-result", hidden: true }),
  };
  el.voice.onchange = () => {
    opts.voice = el.voice.value;
    // a voice's own usual pitch (a man's voice into a woman's: +12) is the starting point
    const v = E.byId(opts.voice);
    if (v && v.pitch) ((opts.pitch = v.pitch), (el.pitch.value = String(v.pitch)));
    save();
    sync();
  };
  el.pitch.oninput = () => ((opts.pitch = Number(el.pitch.value)), save(), sync());
  el.index.oninput = () => ((opts.indexRate = Number(el.index.value)), save(), sync());
  el.sep.onchange = () => ((opts.separate = el.sep.checked), save());
  el.go.onclick = () => void start();
  el.stop.onclick = () => job && void E.fileCancel(job.id);
  E.onVoices(fillVoices);
  fillVoices();
  sync();
  return h(
    "section",
    { class: "vc-card" },
    h("div", { class: "vc-head" }, h("h3", {}, tt("vc.file.t"))),
    h("div", { class: "vc-hint" }, tt("vc.file.d")),
    h("div", { class: "vc-row vc-pickrow" }, h("button", { class: "btn", onclick: () => void pick() }, icon("open", 14), h("span", {}, tt("vc.file.pick"))), el.name),
    h(
      "div",
      { class: "vc-grid2" },
      h("label", { class: "vc-l" }, tt("vc.voice")),
      el.voice,
      h("label", { class: "vc-l", title: tt("vc.pitchT") }, tt("vc.pitch")),
      h("div", { class: "vc-row" }, el.pitch, el.pitchV),
      h("label", { class: "vc-l", title: tt("vc.similarT") }, tt("vc.similar")),
      h("div", { class: "vc-row" }, el.index, el.indexV),
      h("span", {}),
      h("label", { class: "vc-check" }, el.sep, h("span", {}, tt("vc.file.separate"))),
      h("label", { class: "vc-l" }, tt("vc.file.where")),
      h("div", { class: "vc-row" }, el.where, h("button", { class: "btn btn-sm", onclick: () => void pickFolder() }, tt("vc.file.change")), h("button", { class: "btn btn-sm", onclick: () => ((opts.folder = ""), save(), sync()) }, tt("vc.file.nextTo"))),
    ),
    h("div", { class: "vc-row vc-actions" }, el.go, el.stop),
    el.bar,
    el.st,
    el.result,
  );
}

function fillVoices() {
  if (!el) return;
  const vs = E.list();
  if (!vs.some((v) => v.id === opts.voice)) opts.voice = vs[0]?.id ?? "";
  el.voice.replaceChildren(...(vs.length ? vs.map((v) => h("option", { value: v.id, selected: v.id === opts.voice }, v.name)) : [h("option", { value: "" }, tt("vc.file.noVoices"))]));
  sync();
}

function sync() {
  if (!el) return;
  // an instant clone speaks at its reference's own pitch: Seed-VC has no semitone shift
  const instant = E.byId(opts.voice)?.kind === "instant";
  el.pitch.disabled = instant;
  el.pitch.title = instant ? tt("vc.instantPitch") : "";
  el.pitchV.textContent = instant ? "—" : opts.pitch > 0 ? `+${opts.pitch}` : String(opts.pitch);
  el.indexV.textContent = `${Math.round(opts.indexRate * 100)}%`;
  el.where.textContent = opts.folder || tt("vc.file.nextToD");
  el.go.disabled = !!job || !input || !opts.voice;
  el.go.hidden = !!job;
  el.stop.hidden = !job;
}

/** A file given to the tab (dropped, picked, or by the MCP tool) */
export function setInput(path: string) {
  input = path;
  el.name.textContent = path.split(/[\\/]/).pop() ?? path;
  el.name.title = path;
  el.result.hidden = true;
  el.st.textContent = "";
  sync();
}

async function pick() {
  const f = await open({ multiple: false, filters: [{ name: tt("vc.file.media"), extensions: MEDIA }] });
  if (typeof f === "string") setInput(f);
}
async function pickFolder() {
  const f = await open({ directory: true });
  if (typeof f === "string") ((opts.folder = f), save(), sync());
}

const STAGE: Record<string, string> = { extract: "vc.st.extract", separate: "vc.st.separate", convert: "vc.st.convert", mix: "vc.st.mix" };
const fmtMb = (n: number) => (n / 1e6).toLocaleString(getLang() === "en" ? "en" : "ru", { maximumFractionDigits: 1 });

export function tagFor(voiceName: string) {
  return tt("vc.file.tag", { name: voiceName });
}

async function start() {
  if (!input || !opts.voice || job) return;
  if (!ready()) return void toast(tt("vc.err.noEngine"), "error");
  const v = E.byId(opts.voice);
  if (!v) return;
  el.result.hidden = true;
  el.st.className = "vc-st";
  el.st.textContent = tt("vc.st.extract");
  el.bar.hidden = false;
  try {
    job = await E.fileStart(
      { input, voice: v.id, pitch: opts.pitch, indexRate: opts.indexRate, protect: opts.protect, separate: opts.separate, folder: opts.folder, tag: tagFor(v.name) },
      {
        stage: (s) => (el.st.textContent = STAGE[s] ? tt(STAGE[s]) : s),
        end: (e) => {
          job = null;
          el.bar.hidden = true;
          sync();
          if (e.ok) {
            el.st.className = "vc-st ok";
            el.st.textContent = tt("vc.file.done", { size: fmtMb(e.size) });
            const name = e.output.split(/[\\/]/).pop() ?? e.output;
            const audio = h("audio", { controls: true, preload: "none", src: fileUrl(e.output), class: "vc-audio" });
            el.result.replaceChildren(h("span", { class: "vc-fname", title: e.output }, name), audio, h("button", { class: "btn btn-sm", onclick: () => void api.reveal(e.output) }, icon("folder", 14), h("span", {}, tt("vc.reveal"))));
            el.result.hidden = false;
          } else if (e.cancelled) {
            el.st.textContent = tt("vc.cancelled");
          } else {
            el.st.className = "vc-st bad";
            el.st.textContent = E.errMsg(`${e.code}: ${e.error}`, "voice-file");
          }
        },
      },
    );
    sync();
  } catch (e) {
    job = null;
    el.bar.hidden = true;
    el.st.className = "vc-st bad";
    el.st.textContent = E.errMsg(e);
    sync();
  }
}
