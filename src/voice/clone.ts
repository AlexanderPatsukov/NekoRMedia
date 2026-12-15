// «Клон по дорожке»: a voice from recordings of someone speaking (sound or video, a piece of each), two ways.
// «Мгновенно»: 10–30 s are cut, optionally split off music, cleaned and kept as the voice's reference; Seed-VC then
// speaks in it with no training. Seed-VC is GPL-3.0, so it is a separate download that runs as its own process
// (voice_seed.rs). «Обучить модель»: 10+ minutes train an RVC model (voice_train.rs); that runs in the background, so
// its progress is a card on the tab (buildTraining), not in this dialog.
import { open } from "@tauri-apps/plugin-dialog";
import { api, onEvent } from "../backend";
import { getLang, t, type I18nKey } from "../i18n";
import { dialog, h, icon, iconButton, toast } from "../ui";
import * as E from "./engine";
import { isMedia } from "./file";

const tt = (k: string, p?: Record<string, string | number>) => t(k as I18nKey, p);
const MEDIA = ["mp3", "wav", "m4a", "aac", "ogg", "opus", "flac", "wma", "mp4", "mkv", "mov", "m4v", "webm", "avi", "flv", "ts", "wmv", "3gp", "mts", "m2ts"];

type Row = { path: string; dur: number; start: number; end: number };

/** Set while the dialog is open: recordings dropped on the tab go into it. */
let addToOpen: ((paths: string[]) => void) | null = null;
export const cloneOpen = () => addToOpen !== null;
export function cloneDrop(paths: string[]) {
  addToOpen?.(paths.filter(isMedia));
}

const clock = (s: number) => {
  const m = Math.floor(s / 60);
  const r = Math.floor(s % 60);
  return `${m}:${String(r).padStart(2, "0")}`;
};
const secs = (n: number) => n.toLocaleString(getLang() === "en" ? "en" : "ru", { maximumFractionDigits: 1 });
const gb = (n: number) => (n / 1e9).toLocaleString(getLang() === "en" ? "en" : "ru", { maximumFractionDigits: 1 });

export function cloneDialog(first: string[] = []) {
  const rows: Row[] = [];
  const training = !!trainNow?.running;
  let seed: E.SeedInfo | null = null;
  let seedFailed = "";
  let seedProgress: E.InstallProgress | null = null;
  let working = false;
  let closed = false;
  const offs: (() => void)[] = [];
  // a listener that arrives after the dialog closed is dropped at once
  const keep = (u: () => void) => (closed ? u() : offs.push(u));

  const name = h("input", { class: "input", placeholder: tt("vc.add.nameHint"), maxlength: 80 }) as HTMLInputElement;
  const list = h("div", { class: "vc-clips", role: "list" });
  const total = h("div", { class: "vc-st" });
  const sep = h("input", { type: "checkbox" }) as HTMLInputElement;
  const seedBox = h("div", { class: "vc-seed" });
  const status = h("div", { class: "vc-st", role: "status" });
  const bar = h("div", { class: "vc-bar busy", hidden: true });
  const pick = h("button", { class: "btn" }, icon("open", 14), h("span", {}, tt("vc.clone.pick"))) as HTMLButtonElement;
  const go = h("button", { class: "btn primary" }, icon("voice", 14), h("span", {}, tt("vc.clone.go"))) as HTMLButtonElement;
  const trainGo = h("button", { class: "btn" }, icon("brush", 14), h("span", {}, tt("vc.train.go"))) as HTMLButtonElement;
  const epochs = h(
    "select",
    { class: "input vc-epochs", "aria-label": tt("vc.train.epochs") },
    ...[100, 200, 400].map((n) => h("option", { value: n, selected: n === 200 }, tt(`vc.train.e${n}`))),
  ) as HTMLSelectElement;
  const keepFiles = h("input", { type: "checkbox" }) as HTMLInputElement;

  const length = (r: Row) => Math.max(0, r.end - r.start);
  const sum = () => rows.reduce((a, r) => a + length(r), 0);

  const sync = () => {
    const s = sum();
    total.className = s ? "vc-st ok" : "vc-st";
    total.textContent = rows.length ? tt("vc.clone.total", { n: clock(s), s: secs(s) }) : tt("vc.clone.empty");
    go.disabled = working || !seed?.installed || s < E.CLONE_MIN;
    trainGo.disabled = working || training || s < E.TRAIN_MIN;
    trainGo.title = training ? tt("vc.train.already") : s < E.TRAIN_MIN ? tt("vc.train.need") : s < E.TRAIN_GOOD ? tt("vc.train.few") : "";
    pick.disabled = working;
    sep.disabled = working;
  };

  const clipRow = (r: Row): HTMLElement => {
    const step = r.dur > 120 ? 0.5 : 0.1;
    const from = h("input", { type: "range", class: "vc-range", min: 0, max: r.dur, step, value: r.start, "aria-label": tt("vc.clone.from") }) as HTMLInputElement;
    const to = h("input", { type: "range", class: "vc-range", min: 0, max: r.dur, step, value: r.end, "aria-label": tt("vc.clone.to") }) as HTMLInputElement;
    const label = h("span", { class: "vc-val vc-clip-t" });
    const show = () => (label.textContent = `${clock(r.start)}–${clock(r.end)} · ${tt("vc.clone.sec", { n: secs(length(r)) })}`);
    // the two ends can't cross: the one moved pushes the other
    from.oninput = () => {
      r.start = Number(from.value);
      if (r.start > r.end) ((r.end = r.start), (to.value = String(r.end)));
      show();
      sync();
    };
    to.oninput = () => {
      r.end = Number(to.value);
      if (r.end < r.start) ((r.start = r.end), (from.value = String(r.start)));
      show();
      sync();
    };
    show();
    const file = r.path.split(/[\\/]/).pop() ?? r.path;
    const drop = iconButton("x", tt("vc.clone.drop"), () => {
      rows.splice(rows.indexOf(r), 1);
      draw();
    }, "ibtn-sm");
    drop.disabled = working;
    return h(
      "div",
      { class: "vc-clip", role: "listitem" },
      h("div", { class: "vc-row" }, h("span", { class: "vc-fname", title: r.path }, file), h("span", { class: "grow" }), label, drop),
      h("div", { class: "vc-clip-r" }, h("span", { class: "vc-l" }, tt("vc.clone.from")), from, h("span", { class: "vc-l" }, tt("vc.clone.to")), to),
    );
  };
  const draw = () => {
    list.replaceChildren(...rows.map(clipRow));
    sync();
  };

  const add = async (paths: string[]) => {
    for (const p of paths) {
      if (working || rows.some((r) => r.path === p)) continue;
      try {
        const m = await api.probe(p);
        if (!m.hasAudio || !(m.duration > 0)) {
          toast(tt("vc.err.noAudio"), "error");
          continue;
        }
        // the whole recording; the instant clone keeps its first 30 s of speech, training takes all of it
        rows.push({ path: p, dur: m.duration, start: 0, end: m.duration });
      } catch (e) {
        toast(E.errMsg(e), "error");
      }
    }
    draw();
  };
  pick.onclick = async () => {
    const f = await open({ multiple: true, filters: [{ name: tt("vc.clone.media"), extensions: MEDIA }] });
    await add(Array.isArray(f) ? f : typeof f === "string" ? [f] : []);
  };

  // ---------------------------------------------------------------- Seed-VC, downloaded on first use
  const drawSeed = () => {
    if (seed?.installed) return void seedBox.replaceChildren();
    const src = seed?.source ?? "https://github.com/Plachtaa/seed-vc";
    const link = h("a", { href: "#", onclick: (e: MouseEvent) => (e.preventDefault(), void api.openUrl(src).catch(() => {})) }, src.replace(/^https:\/\//, ""));
    const parts: (HTMLElement | string)[] = [
      h("div", { class: "vc-p" }, tt("vc.seed.d", { size: gb(seed?.needBytes ?? 4.5e9) })),
      h("div", { class: "vc-hint" }, tt("vc.seed.source"), " ", link, " · ", tt("vc.seed.license", { license: seed?.license ?? "GPL-3.0" })),
    ];
    if (seed?.installing) {
      const pct = seedProgress ? Math.round(seedProgress.p * 100) : 0;
      const b = h("div", { class: `vc-bar${pct > 0 ? "" : " busy"}`, role: "progressbar", "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": pct });
      b.style.setProperty("--p", `${pct}%`);
      const step = seedProgress ? tt(`vc.step.${seedProgress.step}`) : tt("vc.step.code");
      parts.push(h("div", { class: "vc-st", role: "status" }, seedProgress?.detail ? `${step} · ${seedProgress.detail}` : step), b, h("div", { class: "vc-row" }, h("button", { class: "btn btn-sm", onclick: () => void E.installCancel() }, icon("x", 14), h("span", {}, tt("vc.cancel")))));
    } else {
      if (seedFailed) parts.push(h("div", { class: "vc-st bad" }, seedFailed));
      parts.push(h("div", { class: "vc-row" }, h("button", { class: "btn btn-sm primary", onclick: () => void installSeed() }, icon("download", 14), h("span", {}, tt(seedFailed ? "vc.setup.retry" : "vc.seed.go")))));
    }
    seedBox.replaceChildren(...parts);
  };
  const loadSeed = async () => {
    seed = await E.seedInfo().catch(() => null);
    drawSeed();
    sync();
  };
  const installSeed = async () => {
    seedFailed = "";
    seedProgress = null;
    if (seed) seed.installing = true;
    drawSeed();
    try {
      await E.seedInstall();
    } catch (e) {
      seedFailed = E.errMsg(e, "voice-seed");
      if (seed) seed.installing = false;
      drawSeed();
    }
  };

  // ---------------------------------------------------------------- making the voice
  const stageText: Record<string, string> = { cut: "vc.clone.st.cut", start: "vc.clone.st.start", separate: "vc.clone.st.separate", clean: "vc.clone.st.clean" };
  // the stage and how long it has gone on (the engine's first start can take a minute or two)
  let stageKey = "", since = 0, ticker = 0;
  const showStage = () => {
    if (!working || !stageKey) return;
    const s = Math.floor((Date.now() - since) / 1000);
    status.textContent = s >= 3 ? `${tt(stageKey)} · ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : tt(stageKey);
  };
  const setStage = (key: string) => {
    stageKey = key;
    since = Date.now();
    showStage();
  };
  go.onclick = async () => {
    working = true;
    bar.hidden = false;
    status.className = "vc-st";
    setStage("vc.clone.st.cut");
    ticker = window.setInterval(showStage, 1000);
    draw();
    try {
      const v = await E.clone(plan());
      window.clearInterval(ticker);
      working = false;
      dl.close();
      toast(tt("vc.clone.done", { name: v.name }));
    } catch (e) {
      window.clearInterval(ticker);
      working = false;
      bar.hidden = true;
      draw();
      if (/^cancelled/.test(String(e))) return void (status.textContent = "");
      status.className = "vc-st bad";
      status.textContent = E.errMsg(e, "voice-clone");
    }
  };

  const plan = () => ({ name: name.value.trim(), separate: sep.checked, clips: rows.filter((r) => length(r) > 0.2).map((r) => ({ path: r.path, start: r.start, end: r.end >= r.dur - 0.05 ? 0 : r.end })) });
  trainGo.onclick = async () => {
    try {
      await E.trainStart({ ...plan(), epochs: Number(epochs.value), keep: keepFiles.checked });
      dl.close();
      toast(tt("vc.train.started"));
    } catch (e) {
      status.className = "vc-st bad";
      status.textContent = E.errMsg(e, "voice-train");
    }
  };
  const body = h(
    "div",
    { class: "vc-form vc-add vc-clone" },
    h("div", { class: "vc-consent" }, tt("vc.clone.consent")),
    seedBox,
    h("label", { class: "vc-l" }, tt("vc.clone.recs")),
    h("div", { class: "vc-row" }, pick, h("span", { class: "vc-hint" }, tt("vc.clone.recsHint"))),
    list,
    total,
    h("label", { class: "vc-check" }, sep, h("span", {}, tt("vc.clone.separate"))),
    h("label", { class: "vc-l" }, tt("vc.add.name")),
    name,
    h("div", { class: "vc-way" }, h("div", { class: "vc-row" }, go), h("div", { class: "vc-hint" }, tt("vc.clone.goHint"))),
    h(
      "div",
      { class: "vc-way" },
      h("div", { class: "vc-row" }, trainGo, epochs, h("label", { class: "vc-check" }, keepFiles, h("span", {}, tt("vc.train.keep")))),
      h("div", { class: "vc-hint" }, tt("vc.train.hint")),
    ),
    bar,
    status,
  );
  const dl = dialog(tt("vc.clone.t"), body, [h("button", { class: "btn", onclick: () => dl.close() }, t("dlg.close"))], () => {
    if (working) void E.cloneCancel();
    closed = true;
    addToOpen = null;
    offs.forEach((f) => f());
  });
  addToOpen = (p) => void add(p);

  void onEvent<E.InstallProgress>("voice-seed-install", (p) => {
    seedProgress = p;
    if (seed) seed.installing = true;
    drawSeed();
  }).then(keep);
  void onEvent<E.InstallEnd>("voice-seed-install-end", (e) => {
    seedFailed = e.ok || e.code === "cancelled" ? "" : E.errMsg(`${e.code}: ${e.error}`, "voice-seed");
    seedProgress = null;
    void loadSeed();
  }).then(keep);
  void onEvent<{ stage: string }>("voice-clone-progress", (e) => {
    if (working && stageText[e.stage]) setStage(stageText[e.stage]);
  }).then(keep);

  draw();
  void loadSeed();
  if (first.length) void add(first);
}

// ------------------------------------------------------------------ a training, on the tab while it runs
let trainNow: E.TrainState | null = null;
let trainEl: HTMLElement | null = null;
let trainErr = "";

const minutes = (s: number) => Math.max(1, Math.round(s / 60));

/** The card that shows a training in the Voice tab (hidden when none runs); it outlives the clone dialog. */
export function buildTraining(): HTMLElement {
  trainEl = h("section", { class: "vc-card vc-train", hidden: true, "aria-live": "polite" });
  void onEvent<E.TrainState>("voice-train-progress", (s) => {
    trainNow = s;
    trainErr = "";
    drawTraining();
  });
  void onEvent<E.TrainEnd>("voice-train-end", (e) => void trainEnd(e));
  void E.trainState()
    .then((s) => {
      trainNow = s;
      drawTraining();
    })
    .catch(() => undefined);
  return trainEl;
}

async function trainEnd(e: E.TrainEnd) {
  const name = trainNow?.name ?? "";
  trainNow = trainNow ? { ...trainNow, running: false } : null;
  if (e.ok && e.voice) {
    trainErr = "";
    await E.refresh().catch(() => undefined);
    toast(e.early ? tt("vc.train.savedEarly", { name: e.voice.name, n: e.epoch }) : tt("vc.train.done", { name: e.voice.name }));
  } else if (e.code === "cancelled") {
    trainErr = "";
  } else {
    // training's own words for a too-short recording and for a stop before the first save
    trainErr = e.code === "tooShort" || e.code === "tooEarly" ? tt(`vc.train.err.${e.code}`) : E.errMsg(`${e.code}: ${e.error}`, "voice-train");
    toast(tt("vc.train.failed", { name }), "error");
  }
  drawTraining();
}

function drawTraining() {
  const el = trainEl;
  if (!el) return;
  const s = trainNow;
  el.hidden = !(s?.running || trainErr);
  if (el.hidden || !s) return;
  const head = h("div", { class: "vc-head" }, icon("brush", 16), h("h3", {}, tt("vc.train.t", { name: s.name })));
  if (!s.running) {
    el.replaceChildren(head, h("div", { class: "vc-st bad", role: "status" }, trainErr), h("div", { class: "vc-row vc-actions" }, h("button", { class: "btn btn-sm", onclick: () => ((trainErr = ""), drawTraining()) }, tt("dlg.close"))));
    return;
  }
  const pct = Math.round(s.p * 100);
  const bar = h("div", { class: `vc-bar${pct > 0 ? "" : " busy"}`, role: "progressbar", "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": pct });
  bar.style.setProperty("--p", `${pct}%`);
  const stage = s.stopping ? tt("vc.train.st.saving") : tt(`vc.train.st.${s.stage}`);
  const line =
    s.stage === "train" && !s.stopping
      ? tt(s.eta != null ? "vc.train.epochLeft" : "vc.train.epoch", { n: s.epoch, of: s.epochs, m: minutes(s.eta ?? 0) })
      : s.stage === "base" && s.detail
        ? s.detail
        : s.stage === "features" && s.detail
          ? tt("vc.train.speech", { m: s.detail })
          : "";
  // before the epochs there is nothing to save: the button cancels
  const inTrain = s.stage === "train";
  const stop = h("button", { class: "btn btn-sm", disabled: s.stopping || s.stage === "save" || s.stage === "index", onclick: () => void E.trainStop() }, icon("x", 14), h("span", {}, tt(inTrain ? "vc.train.stop" : "vc.cancel")));
  el.replaceChildren(head, h("div", { class: "vc-st", role: "status" }, line ? `${stage} · ${line}` : stage), bar, h("div", { class: "vc-row vc-actions" }, stop, h("span", { class: "vc-hint" }, tt("vc.train.busyHint"))));
}
