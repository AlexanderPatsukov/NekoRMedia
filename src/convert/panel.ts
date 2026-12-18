// The CONVERTER tab: files and folders dropped, picked or pasted become a list; each row shows what the file is and
// offers only the formats it can become. Quick actions (compress to a size, sound to MP3, a GIF of a part, to MP4 /
// PNG / JPG) act on the selected rows, or on all of them, and start at once; the format picked by hand starts with
// Convert. Where files go and at what quality sits under "Output". The queue is convert/jobs.ts, the table of formats
// convert/formats.ts.
import { open } from "@tauri-apps/plugin-dialog";
import { api, fileUrl, isTauri } from "../backend";
import { invoke } from "../applog";
import { getLang, t, type I18nKey } from "../i18n";
import { dialog, h, icon, iconButton, showMenu, toast, type IconName } from "../ui";
import * as F from "./formats";
import * as J from "./jobs";

const tt = (k: string, p?: Record<string, string | number>) => t(k as I18nKey, p);
const ru = () => getLang() !== "en";

let root: HTMLElement | null = null;
let shown = false;
let listEl: HTMLElement;
let emptyEl: HTMLElement;
let countEl: HTMLElement;
let startBtn: HTMLButtonElement;
let stopBtn: HTMLButtonElement;
let clearBtn: HTMLButtonElement;
let outEl: HTMLDetailsElement;
const selected = new Set<string>();
/** each row's element, kept between redraws so that a select keeps its focus */
const rowEls = new Map<string, { el: HTMLElement; key: string }>();
const thumbs = new Map<string, string>();

export const convertActive = () => shown;
/** Closing the window while files are converting: asks first; the unfinished files are deleted (convert.rs). */
/** conversions running or waiting (an update waits for them, src/update.ts) */
export function convertBusy(): number {
  return J.rows().filter((r) => r.state === "running" || r.state === "waiting").length;
}

export function convertConfirmClose(): Promise<boolean> {
  const n = J.rows().filter((r) => r.state === "running" || r.state === "waiting").length;
  if (!n) return Promise.resolve(true);
  return new Promise((done) => {
    let yes = false;
    const dl = dialog(
      tt("cv.closeT"),
      h("p", { class: "cv-closep" }, tt("cv.closeD", { n })),
      [
        h("button", { class: "btn", onclick: () => dl.close() }, tt("cv.closeWait")),
        h("button", { class: "btn primary", onclick: () => ((yes = true), J.cancelAll(), dl.close()) }, tt("cv.closeStop")),
      ],
      () => done(yes),
    );
  });
}

const KIND_ICON: Record<F.Kind, IconName> = { video: "film", audio: "music", image: "image", anim: "film", doc: "fileText", book: "fileSheet", csv: "fileSheet", deck: "presentation" };

// ------------------------------------------------------------------ adding files
export async function convertDrop(paths: string[]) {
  if (!paths.length) return;
  const added = await J.addPaths(paths);
  if (!added.length) toast(tt("cv.nothingAdded"));
}
/** Ctrl+V: copied files, a pasted picture, or paths as text */
export async function convertPaste() {
  if (!isTauri()) return;
  try {
    const c = await api.clipboardRead();
    if (c.kind === "files" || c.kind === "image") return void (await convertDrop(c.paths));
    const lines = c.text
      .split(/\r?\n/)
      .map((s) => s.trim().replace(/^"(.*)"$/, "$1"))
      .filter((s) => /^([a-z]:[\\/]|\\\\|\/)/i.test(s));
    if (!lines.length) return void toast(tt("cv.pasteNothing"));
    const there = await api.filesExist(lines);
    await convertDrop(lines.filter((_, i) => there[i]));
  } catch (e) {
    toast(String(e), "error");
  }
}
async function pickFiles() {
  if (!isTauri()) return;
  const r = await open({ multiple: true, filters: [{ name: tt("cv.filter"), extensions: F.ALL_EXT }] });
  if (r) await convertDrop(Array.isArray(r) ? r : [r]);
}
async function pickFolder() {
  if (!isTauri()) return;
  const r = await open({ directory: true, multiple: false });
  if (typeof r === "string") await convertDrop([r]);
}

// ------------------------------------------------------------------ quick actions
/** the rows a button acts on: the selected ones, else all */
const scope = () => {
  const ids = J.rows()
    .filter((r) => selected.has(r.id))
    .map((r) => r.id);
  return ids.length ? ids : undefined;
};
function quick(a: F.Action, mb?: number) {
  const ids = scope();
  const { done, skipped } = J.applyAction(a, ids, mb);
  if (!done.length) return void toast(tt("cv.noneFit"));
  if (skipped) toast(tt("cv.skipped", { n: skipped }));
  J.start(done);
}
function compressMenu(e: MouseEvent) {
  const b = (e.currentTarget as HTMLElement).getBoundingClientRect();
  const sizes = [10, 25, 50, 100];
  showMenu(b.left, b.bottom + 2, [
    ...sizes.map((mb) => ({ label: tt("cv.toMb", { mb }), run: () => quick("compress", mb) })),
    { label: tt("cv.toMbOwn"), run: () => askMb((mb) => quick("compress", mb)) },
  ]);
}
function askMb(then: (mb: number) => void, cancelled?: () => void) {
  let done = false;
  const inp = h("input", { class: "inp", type: "number", min: "1", max: "100000", step: "1", value: String(J.settings.mb) }) as HTMLInputElement;
  inp.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") ok();
  });
  const ok = () => {
    const mb = Number(inp.value.replace(",", "."));
    if (!(mb >= 1)) return inp.focus();
    J.saveSettings({ mb });
    done = true;
    dl.close();
    then(mb);
  };
  const dl = dialog(tt("cv.toMbOwn"), h("label", { class: "field" }, h("span", { class: "flabel" }, tt("cv.mb")), inp), [
    h("button", { class: "btn", onclick: () => dl.close() }, t("dlg.cancel")),
    h("button", { class: "btn primary", onclick: ok }, t("dlg.ok")),
  ], () => !done && cancelled?.());
  setTimeout(() => inp.select(), 0);
}
function gifAction() {
  const ids = scope();
  const fit = J.rows().filter((r) => (!ids || ids.includes(r.id)) && r.facts && F.actionFits("gif", r.path, r.facts) && r.state !== "running" && r.state !== "waiting");
  if (!fit.length) return void toast(tt("cv.noneFit"));
  if (fit.length === 1 && fit[0].dur > 0) return gifDialog(fit[0], true);
  quick("gif");
}

/** A GIF of a part of a video: the part on two sliders with the frame at its start, the rate and the width. */
function gifDialog(r: J.Row, startNow: boolean) {
  const dur = Math.max(0.1, r.dur);
  const g = r.gif ?? J.gifDefaults(r);
  if (!(g.end > g.start)) g.end = dur;
  const pic = h("img", { class: "cv-gifpic", alt: "" }) as HTMLImageElement;
  const slider = (v: number) => {
    const s = h("input", { type: "range", class: "cv-range", min: "0", max: String(dur), step: "0.1", value: String(v) }) as HTMLInputElement;
    s.addEventListener("keydown", (e) => e.stopPropagation());
    return s;
  };
  const a = slider(g.start),
    b = slider(g.end);
  const times = h("div", { class: "cv-giftimes" });
  const warn = h("div", { class: "cv-warn", hidden: true });
  const fpsSel = h("select", { class: "inp" }, ...[8, 10, 12, 15, 20, 25, 30].map((f) => h("option", { value: String(f), selected: f === g.fps }, `${f}`))) as HTMLSelectElement;
  const widths = [240, 320, 400, 480, 640, 800, 1080].filter((w) => !r.w || w <= r.w);
  if (r.w && !widths.includes(r.w)) widths.push(r.w);
  if (!widths.includes(g.width)) widths.push(g.width);
  widths.sort((x, y) => x - y);
  const wSel = h("select", { class: "inp" }, ...widths.map((w) => h("option", { value: String(w), selected: w === g.width }, w === r.w ? tt("cv.gif.orig", { w }) : `${w}`))) as HTMLSelectElement;
  let url = "";
  let seq = 0;
  let timer = 0;
  const frame = (sec: number) => {
    clearTimeout(timer);
    timer = window.setTimeout(async () => {
      const my = ++seq;
      try {
        const bytes = await invoke<ArrayBuffer>("convert_frame", { path: r.path, sec, width: 480 });
        if (my !== seq) return;
        if (url) URL.revokeObjectURL(url);
        url = URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" }));
        pic.src = url;
      } catch {}
    }, 120);
  };
  const update = (moved: HTMLInputElement) => {
    let s = Number(a.value),
      e = Number(b.value);
    if (e <= s) {
      if (moved === a) e = Math.min(dur, s + 0.1);
      else s = Math.max(0, e - 0.1);
      a.value = String(s);
      b.value = String(e);
    }
    times.textContent = tt("cv.gif.part", { a: F.fmtDur(s) || "0:00", b: F.fmtDur(e) || "0:00", n: (e - s).toFixed(1).replace(".", ru() ? "," : ".") });
    // a rough size: GIF frames of this size run near 0.1 byte a pixel
    const w = Number(wSel.value),
      hh = r.w && r.h ? (w * r.h) / r.w : (w * 9) / 16;
    const est = (e - s) * Number(fpsSel.value) * w * hh * 0.1;
    warn.hidden = est < 20 * 1024 * 1024;
    warn.textContent = tt("cv.gif.big");
    frame(moved === b ? e : s);
  };
  a.addEventListener("input", () => update(a));
  b.addEventListener("input", () => update(b));
  fpsSel.addEventListener("change", () => update(a));
  wSel.addEventListener("change", () => update(a));
  const dl = dialog(
    tt("cv.gif.title", { name: r.name }),
    h(
      "div",
      { class: "cv-gifdlg" },
      h("div", { class: "cv-gifview" }, pic),
      h("label", { class: "field" }, h("span", { class: "flabel" }, tt("cv.gif.from")), a),
      h("label", { class: "field" }, h("span", { class: "flabel" }, tt("cv.gif.to")), b),
      times,
      h("div", { class: "cv-gifopts" }, h("label", { class: "field" }, h("span", { class: "flabel" }, tt("cv.gif.fps")), fpsSel), h("label", { class: "field" }, h("span", { class: "flabel" }, tt("cv.gif.width")), wSel)),
      warn,
    ),
    [
      h("button", { class: "btn", onclick: () => dl.close() }, t("dlg.cancel")),
      h(
        "button",
        {
          class: "btn primary",
          onclick: () => {
            const opts = { start: Number(a.value), end: Number(b.value), fps: Number(fpsSel.value), width: Number(wSel.value) };
            J.saveSettings({ gifFps: opts.fps, gifWidth: opts.width });
            J.setGif(r, opts);
            dl.close();
            if (startNow) J.start([r.id]);
          },
        },
        startNow ? tt("cv.gif.make") : t("dlg.ok"),
      ),
    ],
    () => {
      clearTimeout(timer);
      if (url) URL.revokeObjectURL(url);
    },
  );
  update(a);
}

// ------------------------------------------------------------------ the list
const fmtName = (f: string) => (f === "jpg" ? "JPG" : f === "webp" ? "WebP" : f.toUpperCase());
function optionLabel(r: J.Row, f: string) {
  if (f === "webp" && r.facts?.kind !== "image") return tt("cv.fmt.webpAnim");
  if (f === "png" || f === "jpg") if (r.facts?.kind === "video" || r.facts?.kind === "anim") return tt("cv.fmt.frame", { f: fmtName(f) });
  if (f === "png" && r.facts?.kind === "deck") return tt("cv.fmt.slides");
  if (r.facts?.kind === "video" && ["mp3", "m4a", "ogg", "opus", "flac", "wav"].includes(f)) return tt("cv.fmt.sound", { f: fmtName(f) });
  return fmtName(f);
}
function meta(r: J.Row): string {
  const parts = [F.extOf(r.path).toUpperCase(), r.size ? F.fmtSize(r.size, ru()) : ""];
  if (r.dur > 0 && r.facts?.kind !== "image") parts.push(F.fmtDur(r.dur));
  if (r.w && r.h && r.facts?.kind !== "audio") parts.push(`${r.w}×${r.h}`);
  return parts.filter(Boolean).join(" · ");
}
/** what the row says about where it stands */
function stateText(r: J.Row): { text: string; cls: string } {
  switch (r.state) {
    case "reading":
      return { text: tt("cv.st.reading"), cls: "" };
    case "waiting":
      return { text: tt("cv.st.waiting"), cls: "" };
    case "running":
      return { text: r.progress >= 0 ? `${Math.round(r.progress * 100)}%` : tt("cv.st.running"), cls: "" };
    case "cancelled":
      return { text: tt("cv.st.cancelled"), cls: "" };
    case "failed":
      return { text: r.error || tt("cv.err.failed"), cls: "bad" };
    case "done":
      if (r.note === "already") return { text: tt("cv.st.already", { mb: r.compressMb ?? "" }), cls: "ok" };
      if (r.compressMb) return { text: tt("cv.st.was", { a: F.fmtSize(r.size, ru()), b: F.fmtSize(r.outSize, ru()) }), cls: "ok" };
      if (r.note === "bigGif") return { text: tt("cv.st.bigGif", { b: F.fmtSize(r.outSize, ru()) }), cls: "warn" };
      return { text: r.outputs.length > 1 ? tt("cv.st.files", { n: r.outputs.length, b: F.fmtSize(r.outSize, ru()) }) : tt("cv.st.done", { b: F.fmtSize(r.outSize, ru()) }), cls: "ok" };
    default:
      return { text: "", cls: "" };
  }
}

async function loadThumb(r: J.Row, box: HTMLElement) {
  if (thumbs.has(r.id)) return;
  thumbs.set(r.id, "");
  const k = r.facts?.kind;
  const e = F.extOf(r.path);
  let src = "";
  if (k === "image" && ["png", "jpg", "jpeg", "jfif", "webp", "gif", "bmp", "avif", "ico"].includes(e)) src = fileUrl(r.path);
  else if ((k === "video" || (k === "anim" && !r.animWebp)) && r.dur >= 0 && isTauri()) {
    try {
      const bytes = await invoke<ArrayBuffer>("convert_frame", { path: r.path, sec: Math.min(1, r.dur / 3), width: 160 });
      src = URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" }));
    } catch {}
  } else if (k === "anim" && r.animWebp) src = fileUrl(r.path);
  if (!src) return;
  thumbs.set(r.id, src);
  box.replaceChildren(h("img", { src, alt: "", loading: "lazy", draggable: false }));
}

function rowKey(r: J.Row) {
  return [r.state, r.target, r.compressMb ?? "", r.gif ? `${r.gif.start}-${r.gif.end}-${r.gif.fps}-${r.gif.width}` : "", r.error, r.note, r.outSize, r.facts?.kind ?? "", selected.has(r.id), getLang()].join("|");
}
function buildRow(r: J.Row): HTMLElement {
  const st = stateText(r);
  const box = h("div", { class: "cv-thumb" }, icon(r.facts ? KIND_ICON[r.facts.kind] : "box", 18));
  if (r.facts) {
    const src = thumbs.get(r.id);
    if (src) box.replaceChildren(h("img", { src, alt: "", draggable: false }));
    else void loadThumb(r, box);
  }
  const editable = r.facts && r.state !== "running" && r.state !== "waiting" && r.state !== "reading";
  let to: HTMLElement;
  if (r.facts && r.state !== "reading") {
    const opts: HTMLOptionElement[] = [];
    if (F.actionFits("compress", r.path, r.facts)) opts.push(h("option", { value: "compress", selected: !!r.compressMb }, tt("cv.fmt.compress", { mb: r.compressMb ?? J.settings.mb })) as HTMLOptionElement);
    for (const f of J.targets(r)) opts.push(h("option", { value: f, selected: !r.compressMb && f === r.target }, optionLabel(r, f)) as HTMLOptionElement);
    const sel = h("select", { class: "inp cv-sel", disabled: !editable, title: tt("cv.to"), "aria-label": tt("cv.to") }, ...opts) as HTMLSelectElement;
    sel.addEventListener("keydown", (e) => e.stopPropagation());
    sel.addEventListener("change", () => {
      const v = sel.value;
      // called off: the select shows the row's target again
      if (v === "compress") return askMb((mb) => J.setTarget(r, "compress", mb), () => (rowEls.delete(r.id), render()));
      J.setTarget(r, v);
      if ((v === "gif" || (v === "webp" && r.facts?.kind === "video")) && r.dur > 0) gifDialog(r, false);
    });
    to = h("div", { class: "cv-to" }, icon("arrowRight", 13), sel, (r.target === "gif" || (r.target === "webp" && r.facts.kind === "video")) && r.gif && r.dur > 0 && editable ? iconButton("crop", tt("cv.gif.edit"), () => gifDialog(r, false), "ibtn-sm") : null);
  } else to = h("div", { class: "cv-to" });
  const bar = r.state === "running" ? h("div", { class: `cv-bar${r.progress < 0 ? " busy" : ""}` }, h("i", { style: r.progress >= 0 ? `width:${Math.round(r.progress * 100)}%` : "" })) : null;
  const acts = h("div", { class: "cv-acts" });
  if (r.state === "done" && r.outputs.length) acts.append(iconButton("open", tt("cv.reveal"), () => void api.reveal(r.outputs[0]).catch((e) => toast(String(e), "error")), "ibtn-sm"));
  if (r.state === "failed" || r.state === "cancelled") acts.append(iconButton("reset", tt("cv.retry"), () => J.start([r.id]), "ibtn-sm"));
  if (r.state === "ready") acts.append(iconButton("play", tt("cv.startOne"), () => J.start([r.id]), "ibtn-sm"));
  acts.append(
    r.state === "running" || r.state === "waiting"
      ? iconButton("x", tt("cv.cancel"), () => J.cancel(r.id), "ibtn-sm")
      : iconButton("trash", tt("cv.remove"), () => {
          selected.delete(r.id);
          const src = thumbs.get(r.id);
          if (src?.startsWith("blob:")) URL.revokeObjectURL(src);
          thumbs.delete(r.id);
          J.remove(r.id);
        }, "ibtn-sm"),
  );
  const el = h(
    "div",
    {
      class: `cv-row s-${r.state}${selected.has(r.id) ? " sel" : ""}`,
      role: "listitem",
      title: r.path,
      onclick: (e: MouseEvent) => {
        if ((e.target as HTMLElement).closest("select, button, input")) return;
        if (selected.has(r.id)) selected.delete(r.id);
        else selected.add(r.id);
        render();
      },
    },
    box,
    h("div", { class: "cv-info" }, h("div", { class: "cv-name" }, r.name), h("div", { class: "cv-meta" }, meta(r))),
    to,
    h("div", { class: "cv-state" }, h("span", { class: `cv-st ${st.cls}`, title: st.text }, st.text), bar),
    acts,
  );
  return el;
}

function render() {
  if (!root || !shown) return;
  const all = J.rows();
  for (const id of [...selected]) if (!all.some((r) => r.id === id)) selected.delete(id);
  emptyEl.hidden = all.length > 0;
  listEl.hidden = all.length === 0;
  const kids: HTMLElement[] = [];
  for (const r of all) {
    const key = rowKey(r);
    let it = rowEls.get(r.id);
    if (!it || it.key !== key) {
      it = { el: buildRow(r), key };
      rowEls.set(r.id, it);
    } else if (r.state === "running") {
      // progress only: the bar and the percentage, not the whole row
      const st = stateText(r);
      const s = it.el.querySelector(".cv-st");
      if (s) s.textContent = st.text;
      const i = it.el.querySelector<HTMLElement>(".cv-bar i");
      it.el.querySelector(".cv-bar")?.classList.toggle("busy", r.progress < 0);
      if (i) i.style.width = r.progress >= 0 ? `${Math.round(r.progress * 100)}%` : "";
    }
    kids.push(it.el);
  }
  for (const id of [...rowEls.keys()]) if (!all.some((r) => r.id === id)) rowEls.delete(id);
  // only when the order or the rows changed: replacing would drop an open select
  if (kids.length !== listEl.children.length || kids.some((k, i) => listEl.children[i] !== k)) listEl.replaceChildren(...kids);
  const ready = all.filter((r) => r.state === "ready").length;
  const running = all.filter((r) => r.state === "running" || r.state === "waiting").length;
  const finished = all.filter((r) => r.state === "done" || r.state === "failed" || r.state === "cancelled").length;
  startBtn.disabled = ready === 0;
  startBtn.lastElementChild!.textContent = ready > 1 ? tt("cv.startN", { n: ready }) : tt("cv.start");
  stopBtn.hidden = running === 0;
  clearBtn.disabled = finished === 0;
  countEl.textContent = all.length ? tt("cv.count", { n: all.length, s: selected.size }) : "";
}

// ------------------------------------------------------------------ output settings
function outSection(): HTMLDetailsElement {
  const s = J.settings;
  const dirLabel = h("span", { class: "cv-dir", title: s.dir }, s.dir || tt("cv.out.noDir"));
  const radio = (v: "next" | "dir", label: string) => {
    const r = h("input", { type: "radio", name: "cv-where", class: "chk", checked: s.where === v }) as HTMLInputElement;
    r.addEventListener("change", () => r.checked && J.saveSettings({ where: v }));
    return h("label", { class: "cv-opt" }, r, h("span", {}, label));
  };
  const choose = h(
    "button",
    {
      class: "btn btn-sm",
      onclick: async () => {
        if (!isTauri()) return;
        const p = await open({ directory: true, multiple: false, defaultPath: s.dir || undefined });
        if (typeof p !== "string") return;
        J.saveSettings({ dir: p, where: "dir" });
        dirLabel.textContent = p;
        dirLabel.title = p;
        outEl.querySelectorAll<HTMLInputElement>('input[name="cv-where"]').forEach((x, i) => (x.checked = i === 1));
      },
    },
    icon("folder", 13),
    tt("cv.out.choose"),
  );
  const qSel = h("select", { class: "inp" }, ...(["fast", "balance", "quality"] as const).map((q) => h("option", { value: q, selected: s.quality === q }, tt(`cv.q.${q}`)))) as HTMLSelectElement;
  qSel.addEventListener("change", () => J.saveSettings({ quality: qSel.value as F.Quality }));
  const gpu = h("input", { type: "checkbox", class: "chk", checked: s.gpu }) as HTMLInputElement;
  gpu.addEventListener("change", () => J.saveSettings({ gpu: gpu.checked }));
  const gpuNote = h("span", { class: "cv-hint" });
  if (isTauri())
    void api
      .status()
      .then((st) => {
        const g = st.encoders.find((e) => /h264_(nvenc|qsv|amf)/.test(e));
        gpuNote.textContent = g ? tt("cv.out.gpuHas", { e: g.replace("h264_", "").toUpperCase() }) : tt("cv.out.gpuNone");
      })
      .catch(() => {});
  return h(
    "details",
    { class: "cv-out" },
    h("summary", {}, icon("settings", 13), tt("cv.out.title")),
    h(
      "div",
      { class: "cv-outgrid" },
      h("div", { class: "field" }, h("span", { class: "flabel" }, tt("cv.out.where")), radio("next", tt("cv.out.next")), h("div", { class: "cv-row2" }, radio("dir", tt("cv.out.dir")), choose), dirLabel),
      h("div", { class: "field" }, h("span", { class: "flabel" }, tt("cv.out.names")), h("span", { class: "cv-hint" }, tt("cv.out.namesHint"))),
      h("label", { class: "field" }, h("span", { class: "flabel" }, tt("cv.out.quality")), qSel),
      h("div", { class: "field" }, h("span", { class: "flabel" }, tt("cv.out.gpu")), h("label", { class: "cv-opt" }, gpu, h("span", {}, tt("cv.out.gpuUse"))), gpuNote),
    ),
  ) as HTMLDetailsElement;
}

// ------------------------------------------------------------------ the tab
export function buildConvert(): HTMLElement {
  const act = (ic: IconName, label: string, run: (e: MouseEvent) => void, title?: string) => h("button", { class: "btn btn-sm", title: title ?? label, onclick: run }, icon(ic, 14), h("span", {}, label));
  startBtn = h("button", { class: "btn btn-sm primary", onclick: () => J.start() }, icon("play", 14), h("span", {}, tt("cv.start"))) as HTMLButtonElement;
  stopBtn = h("button", { class: "btn btn-sm", hidden: true, onclick: () => J.cancelAll() }, icon("x", 14), h("span", {}, tt("cv.cancelAll"))) as HTMLButtonElement;
  clearBtn = h("button", { class: "btn btn-sm", onclick: () => J.clearFinished() }, icon("trash", 14), h("span", {}, tt("cv.clear"))) as HTMLButtonElement;
  countEl = h("span", { class: "cv-count" });
  const top = h(
    "div",
    { class: "cv-top" },
    h(
      "div",
      { class: "cv-bar1" },
      act("plus", tt("cv.addFiles"), () => void pickFiles()),
      act("folderPlus", tt("cv.addFolder"), () => void pickFolder()),
      h("span", { class: "cv-sep" }),
      h("button", { class: "btn btn-sm", title: tt("cv.q.compressT"), onclick: compressMenu }, icon("pinch", 14), h("span", {}, tt("cv.q.compress")), icon("chevronDown", 12)),
      act("music", tt("cv.q.mp3"), () => quick("mp3")),
      act("film", tt("cv.q.gif"), gifAction),
      act("video", tt("cv.q.mp4"), () => quick("mp4")),
      act("image", "PNG", () => quick("png"), tt("cv.q.to", { f: "PNG" })),
      act("image", "JPG", () => quick("jpg"), tt("cv.q.to", { f: "JPG" })),
      h("span", { class: "grow" }),
      countEl,
      clearBtn,
      stopBtn,
      startBtn,
    ),
    h("div", { class: "cv-hint" }, tt("cv.scopeHint")),
  );
  emptyEl = h(
    "div",
    { class: "cv-empty" },
    h(
      "div",
      { class: "cv-drop" },
      icon("convert", 40),
      h("div", { class: "cv-drop-t" }, tt("cv.empty.t")),
      h("div", { class: "cv-drop-d" }, tt("cv.empty.d")),
      h("div", { class: "cv-drop-b" }, h("button", { class: "btn primary", onclick: () => void pickFiles() }, tt("cv.pick")), h("button", { class: "btn", onclick: () => void pickFolder() }, tt("cv.addFolder"))),
      h("div", { class: "cv-hint" }, tt("cv.empty.paste")),
    ),
  );
  listEl = h("div", { class: "cv-list", role: "list", hidden: true });
  outEl = outSection();
  root = h("section", { class: "cv", hidden: true, "aria-label": tt("ws.convert") }, top, h("div", { class: "cv-body" }, emptyEl, listEl), outEl);
  J.onChange(render);
  return root;
}

export function showConvert(v: boolean) {
  if (!root || shown === v) return;
  shown = v;
  root.hidden = !v;
  if (v) render();
}
