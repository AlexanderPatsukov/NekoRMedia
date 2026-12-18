// Export, sequence settings, app settings and shortcut reference.
import { save } from "@tauri-apps/plugin-dialog";
import { api, onEvent, type AppStatus, type ExportProgress } from "./backend";
import { getLang, setLang, t, type I18nKey, type Lang } from "./i18n";
import { denoisePending, processedSource } from "./audiofx";
import { addExportJob, queueRunning } from "./exportqueue";
import { CMD_INFO, allBindings, commandFor, getScheme, isCustom, resetAllBindings, resetBinding, setBinding, setScheme, specLabel, specOf, specsOf, type Cmd, type CmdGroup, type Scheme } from "./keymap";
import type { Project } from "./model";
import { allClips, sequenceDuration } from "./model";
import { S, edit, emit, nestTrail, openSeqId, otherClipLists } from "./store";
import { refitNests, rescaleProject, type FitMode } from "./rescale";
import { autosaveOpts, setAutosaveOpts } from "./project";
import { nativeDecode, setNativeDecode } from "./player";
import { rasterRatio, renderText } from "./text";
import { dialog, field, h, icon, iconButton, select, shortDuration, toast } from "./ui";
import { mcpDialog } from "./mcp";
import { logDialog } from "./logview";
import { updatesSettings } from "./update";

export let status: AppStatus | null = null;
export async function loadStatus() {
  // the backend can still be starting (or restarting in dev): retry for a few seconds before giving up
  for (let i = 0; i < 8; i++) {
    try {
      status = await api.status();
      break;
    } catch {
      status = null;
      await new Promise((r) => setTimeout(r, 750));
    }
  }
  emit("status");
  return status;
}

// ------------------------------------------------------------ sequence settings

export const SIZES: { group: string; items: [number, number, string][] }[] = [
  { group: "seqdlg.landscape", items: [[1920, 1080, "1080p"], [2560, 1440, "1440p (2K)"], [3840, 2160, "2160p (4K)"], [7680, 4320, "4320p (8K)"]] },
  { group: "seqdlg.vertical", items: [[1080, 1920, "1080×1920"], [1440, 2560, "1440×2560"], [2160, 3840, "2160×3840 (4K)"]] },
  { group: "seqdlg.square", items: [[1080, 1080, "1080×1080 (1:1)"], [1080, 1350, "1080×1350 (4:5)"], [2160, 2160, "2160×2160"]] },
];
export const RATES = [23.976, 24, 25, 29.97, 30, 50, 59.94, 60, 120];

export function sequenceDialog() {
  const seq = { ...S.project.seq };
  const preset = h("select", { class: "sel" }) as HTMLSelectElement;
  for (const g of SIZES) {
    const og = h("optgroup", { label: t(g.group as any) });
    for (const [w, hh, label] of g.items) og.append(h("option", { value: `${w}x${hh}` }, label));
    preset.append(og);
  }
  preset.append(h("option", { value: "custom" }, t("seqdlg.custom")));
  const key = `${seq.width}x${seq.height}`;
  preset.value = [...preset.options].some((o) => o.value === key) ? key : "custom";
  const wIn = h("input", { class: "inp", type: "number", min: 16, max: 16384, step: 2, value: seq.width }) as HTMLInputElement;
  const hIn = h("input", { class: "inp", type: "number", min: 16, max: 16384, step: 2, value: seq.height }) as HTMLInputElement;
  preset.addEventListener("change", () => {
    if (preset.value === "custom") return;
    const [w, hh] = preset.value.split("x").map(Number);
    wIn.value = String(w);
    hIn.value = String(hh);
  });
  const sync = () => {
    const k = `${wIn.value}x${hIn.value}`;
    preset.value = [...preset.options].some((o) => o.value === k) ? k : "custom";
  };
  wIn.addEventListener("input", sync);
  hIn.addEventListener("input", sync);
  const fps = select(RATES.map((r) => [String(r), `${r} fps`]), String(seq.fps), () => {});
  const bg = h("input", { type: "color", class: "color", value: seq.background }) as HTMLInputElement;
  const fit = select(FIT_MODES.map(([v, k]) => [v, t(k)]), "fit", () => {});
  const fitRow = field(t("seqdlg.scaling"), fit);
  // display, not `hidden`: the field class sets its own display
  const showFit = () => (fitRow.style.display = +wIn.value === seq.width && +hIn.value === seq.height ? "none" : "");
  showFit();
  for (const el of [wIn, hIn, preset]) el.addEventListener("input", showFit);
  preset.addEventListener("change", showFit);
  const body = h(
    "div",
    { class: "form" },
    field(t("seqdlg.preset"), preset),
    h("div", { class: "form-row" }, field(t("seqdlg.width"), wIn), h("span", { class: "times" }, "×"), field(t("seqdlg.height"), hIn)),
    fitRow,
    field(t("seqdlg.fps"), fps),
    field(t("seqdlg.bg"), bg),
    h("p", { class: "keys-note", style: "margin:0" }, t("seqdlg.hint")),
  );
  const trail = nestTrail();
  const d = dialog(trail.length ? `${t("seqdlg.title")} · ${trail[trail.length - 1]}` : t("seqdlg.title"), body, [
    h("button", { class: "btn", onclick: () => d.close() }, t("dlg.cancel")),
    h(
      "button",
      {
        class: "btn primary",
        onclick: () => {
          const w = Math.max(16, Math.round(+wIn.value / 2) * 2);
          const hh = Math.max(16, Math.round(+hIn.value / 2) * 2);
          applySequence(w, hh, parseFloat(fps.value), bg.value, fit.value as FitMode);
          d.close();
        },
      },
      t("dlg.ok"),
    ),
  ]);
}

/**
 * Changes the open timeline's frame. A new size scales the whole picture (`mode`, see rescale.ts), so nothing
 * moves or changes size relative to the frame; nest clips showing this timeline elsewhere are refitted too.
 */
export function applySequence(w: number, hh: number, fps: number, background: string, mode: FitMode = "fit") {
  edit(() => {
    const p = S.project;
    const m = rescaleProject(p, w, hh, mode);
    p.seq = { width: w, height: hh, fps, background };
    const id = openSeqId();
    if (id && (m.k !== 1 || m.ox || m.oy)) for (const list of otherClipLists()) refitNests(list, id, m);
  });
  emit("view");
}

export const FIT_MODES: [FitMode, I18nKey][] = [
  ["fit", "fit.fit"],
  ["fill", "fit.fill"],
  ["none", "fit.none"],
];

// ------------------------------------------------------------ settings

export function settingsDialog() {
  const lang = select([["en", "English"], ["ru", "Русский"]], getLang(), (v) => setLang(v as Lang));
  const st = status;
  const ao = autosaveOpts();
  const autoEvery = select(
    [["0", t("auto.offShort")], ["30", "30 s"], ["60", "1 min"], ["120", "2 min"], ["300", "5 min"], ["600", "10 min"]],
    String(ao.every),
    (v) => setAutosaveOpts({ ...autosaveOpts(), every: +v }),
  );
  const autoFile = h("input", { type: "checkbox", class: "chk", checked: ao.file }) as HTMLInputElement;
  autoFile.addEventListener("change", () => setAutosaveOpts({ ...autosaveOpts(), file: autoFile.checked }));
  const body = h(
    "div",
    { class: "form" },
    field(t("settings.language"), lang),
    field(
      t("keys.scheme"),
      select([["resolve", t("keys.resolve")], ["premiere", t("keys.premiere")]], getScheme(), (v) => {
        setScheme(v as Scheme);
        emit("lang");
      }),
    ),
    field(
      t("settings.ffmpeg"),
      st?.ffmpeg ? h("div", { class: "mono-path" }, st.ffmpegVersion ?? st.ffmpeg, h("br"), st.ffmpeg) : h("div", { class: "warnline" }, icon("warn", 13), t("settings.ffmpegMissing")),
    ),
    field(
      t("settings.decoder"),
      select([["native", t("settings.decoderNative")], ["webview", t("settings.decoderWebview")]], nativeDecode() ? "native" : "webview", (v) => setNativeDecode(v === "native")),
    ),
    h("p", { class: "keys-note", style: "margin:0" }, t("settings.decoderNote")),
    st ? field(t("exp.encoder"), h("div", { class: "mono-path" }, st.encoders.join(", "))) : null,
    st ? field(t("settings.cache"), h("div", { class: "mono-path" }, st.cacheDir)) : null,
    st ? field(t("settings.pasted"), h("div", { class: "mono-path" }, st.pastedDir)) : null,
    st ? field(t("auto.projects"), h("div", { class: "form-row" }, h("div", { class: "mono-path grow" }, st.projectsDir), h("button", { class: "btn btn-sm", onclick: () => api.reveal(st.projectsDir) }, t("exp.reveal")))) : null,
    field(t("auto.every"), autoEvery),
    h("label", { class: "check-line" }, autoFile, h("span", {}, t("auto.file"))),
    h("p", { class: "keys-note", style: "margin:0" }, t("auto.explain")),
    field(t("mcp.setting"), h("div", { class: "form-row" }, h("button", { class: "btn btn-sm mcp-own", onclick: () => void mcpDialog() }, icon("sparkle", 13), t("mcp.open")))),
    field(t("log.title"), h("div", { class: "form-row" }, h("button", { class: "btn btn-sm", onclick: () => logDialog() }, t("log.open")))),
    ...updatesSettings(),
  );
  const d = dialog(t("settings.title"), body, [h("button", { class: "btn primary", onclick: () => d.close() }, t("dlg.close"))]);
}

// ------------------------------------------------------------ shortcuts

export function shortcutsDialog() {
  const ru = getLang() === "ru";
  const groups: CmdGroup[] = ["playback", "tools", "edit", "file", "view", "calendar"];
  const mouse: [string, string, string][] = [
    ["Alt+drag", "Duplicate clip; Alt+click selects one side of a linked pair", "Дублировать клип; Alt+щелчок выделяет одну половину связанной пары"],
    ["Shift (monitor)", "Free scale on corners, constrain move, snap rotation to 15°", "Свободный масштаб за углы, движение по оси, поворот с шагом 15°"],
    ["Alt (monitor)", "Disable snapping while moving", "Без привязки при перемещении"],
    ["Ctrl+drag anchor", "Move the anchor point without moving the layer", "Сдвинуть опорную точку, не двигая слой"],
    ["Ctrl+wheel / middle drag", "Zoom / pan the monitor", "Масштаб / панорама монитора"],
    ["Trim tool", "Edges ripple, the cut rolls, the body slips, the name bar slides", "Края — ripple, склейка — roll, тело — slip, полоса имени — slide"],
  ];
  const sel = select([["resolve", t("keys.resolve")], ["premiere", t("keys.premiere")]], getScheme(), (v) => {
    setScheme(v as Scheme);
    emit("lang");
    fill();
  });
  const table = h("div", { class: "keys-cols" });
  const fill = () => {
    const order = Object.keys(CMD_INFO);
    const now = allBindings().sort((a, b) => order.indexOf(a.cmd) - order.indexOf(b.cmd));
    table.replaceChildren(
      ...groups.map((g) =>
        h(
          "section",
          { class: "keys-sec" },
          h("h3", {}, t(`keys.g.${g}` as I18nKey)),
          h(
            "table",
            { class: "keys" },
            ...now
              .filter((b) => CMD_INFO[b.cmd][0] === g)
              .map((b) => {
                const keysCell = h("td", { class: "keys-edit", title: t("keys.editHint") }, ...(b.keys.length ? b.keys.map((k) => h("kbd", {}, k)) : [h("span", { class: "q-dim" }, "—")]));
                keysCell.addEventListener("click", () => capture(b.cmd, keysCell));
                const reset = isCustom(b.cmd)
                  ? iconButton("reset", t("keys.reset"), () => {
                      resetBinding(b.cmd);
                      changed();
                    }, "ibtn-sm")
                  : null;
                return h("tr", { class: isCustom(b.cmd) ? "custom" : "" }, keysCell, h("td", {}, CMD_INFO[b.cmd][ru ? 2 : 1], reset));
              }),
          ),
        ),
      ),
      h(
        "section",
        { class: "keys-sec" },
        h("h3", {}, t("keys.g.mouse")),
        h("table", { class: "keys" }, ...mouse.map(([k, en, r]) => h("tr", {}, h("td", {}, h("kbd", {}, k)), h("td", {}, ru ? r : en)))),
      ),
    );
  };
  const changed = () => {
    emit("lang");
    fill();
  };
  /** Click a shortcut, press the new keys: Esc cancels, Backspace unbinds. A key taken from another command moves. */
  let stopCapture: (() => void) | null = null;
  function capture(cmd: Cmd, cell: HTMLElement) {
    stopCapture?.();
    cell.replaceChildren(h("span", { class: "keys-wait" }, t("keys.press")));
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.code === "Escape") return done();
      if (e.code === "Backspace" && !e.ctrlKey && !e.shiftKey && !e.altKey) {
        setBinding(cmd, []);
        return done();
      }
      const spec = specOf(e);
      if (!spec) return;
      const other = commandFor(spec, cmd);
      if (other) {
        setBinding(other, specsOf(other).filter((x) => x !== spec));
        toast(t("keys.moved", { keys: specLabel(spec), from: CMD_INFO[other][ru ? 2 : 1] }));
      }
      setBinding(cmd, [spec]);
      done();
    };
    const done = () => {
      window.removeEventListener("keydown", onKey, true);
      stopCapture = null;
      changed();
    };
    stopCapture = () => {
      window.removeEventListener("keydown", onKey, true);
      stopCapture = null;
    };
    window.addEventListener("keydown", onKey, true);
  }
  fill();
  const resetAll = h("button", { class: "btn" }, t("keys.resetAll"));
  resetAll.addEventListener("click", () => {
    resetAllBindings();
    changed();
  });
  const body = h("div", { class: "form" }, h("div", { class: "form-row keys-head" }, field(t("keys.scheme"), sel), h("p", { class: "keys-note" }, t("keys.schemeNote"))), h("p", { class: "keys-note", style: "margin:0" }, t("keys.editNote")), table);
  const d = dialog(t("keys.title"), body, [resetAll, h("button", { class: "btn primary", onclick: () => d.close() }, t("dlg.close"))], () => stopCapture?.());
  d.el.classList.add("dlg-wide");
}

// ------------------------------------------------------------ export

interface Preset {
  id: string;
  label: string;
  vcodec: (enc: string[]) => string;
  rateMode: "crf" | "bitrate";
  crf: number;
  kbps: (w: number, h: number, fps: number) => number;
  preset: string;
}

function youtubeKbps(w: number, hh: number, fps: number) {
  // YouTube's recommended upload bitrates (SDR), scaled for high frame rate
  const px = w * hh;
  const base = px >= 7680 * 4320 * 0.9 ? 160000 : px >= 3840 * 2160 * 0.9 ? 45000 : px >= 2560 * 1440 * 0.9 ? 16000 : px >= 1920 * 1080 * 0.9 ? 8000 : 5000;
  return Math.round(fps > 31 ? base * 1.5 : base);
}

const hwH264 = (enc: string[]) => enc.find((e) => e === "h264_nvenc") ?? enc.find((e) => e === "h264_qsv") ?? enc.find((e) => e === "h264_amf") ?? "libx264";
const hwHevc = (enc: string[]) => enc.find((e) => e === "hevc_nvenc") ?? enc.find((e) => e === "hevc_qsv") ?? enc.find((e) => e === "hevc_amf") ?? "libx265";

const PRESETS: Preset[] = [
  { id: "yt", label: "YouTube · H.264 (recommended bitrate)", vcodec: () => "libx264", rateMode: "bitrate", crf: 18, kbps: youtubeKbps, preset: "medium" },
  { id: "ythq", label: "YouTube · H.264 high quality (CRF 16)", vcodec: () => "libx264", rateMode: "crf", crf: 16, kbps: youtubeKbps, preset: "slow" },
  { id: "fast", label: "Fast · GPU H.264", vcodec: hwH264, rateMode: "bitrate", crf: 20, kbps: (w, hh, f) => Math.round(youtubeKbps(w, hh, f) * 1.3), preset: "fast" },
  { id: "hevc", label: "HEVC (H.265) · smaller files", vcodec: (e) => (e.includes("hevc_nvenc") ? "hevc_nvenc" : hwHevc(e)), rateMode: "crf", crf: 22, kbps: youtubeKbps, preset: "medium" },
  { id: "prores", label: "ProRes 422 HQ (.mov, for re-editing)", vcodec: () => "prores_ks", rateMode: "crf", crf: 0, kbps: () => 0, preset: "" },
];

let exporting = false;
/** an export from the export window runs (an update waits for it, src/update.ts) */
export const exportBusy = () => exporting;

export async function exportDialog() {
  const p = S.project;
  const dur = sequenceDuration(p);
  if (dur <= 0) {
    toast(t("exp.nothing"), "error");
    return;
  }
  const st = status ?? (await loadStatus());
  const enc = st?.encoders ?? ["libx264"];
  const base = (S.path?.split(/[\\/]/).pop()?.replace(/\.nekov$/i, "") ?? p.name) || "export";
  const dir = localStorage.getItem("nv.exportDir");
  let output = dir ? `${dir}\\${base}.mp4` : "";
  // the suggested name is never one of the files the project plays from (Downloads\Untitled.mp4 for "Untitled")
  for (let n = 2; output && sourceOf(p, output); n++) output = `${dir}\\${base} (${n}).mp4`;
  const outEl = h("input", { class: "inp grow", value: output, placeholder: "C:\\Videos\\my-video.mp4", spellcheck: false }) as HTMLInputElement;
  const browse = h("button", { class: "btn" }, t("exp.browse"));
  const presetSel = select(PRESETS.map((x) => [x.id, x.label]), localStorage.getItem("nv.exportPreset") ?? "yt", () => applyPreset());
  const encSel = select(enc.map((e) => [e, e]), "libx264", () => updateSummary());
  const modeSel = select([["bitrate", t("exp.bitrate")], ["crf", "CRF"]], "bitrate", () => updateSummary());
  const crfIn = h("input", { class: "inp sm", type: "number", min: 0, max: 51, value: 18 }) as HTMLInputElement;
  const kbpsIn = h("input", { class: "inp sm", type: "number", min: 500, max: 400000, step: 500, value: 45000 }) as HTMLInputElement;
  const speedSel = select([["veryfast", "Very fast"], ["fast", "Fast"], ["medium", "Medium"], ["slow", "Slow"]], "medium", () => {});
  const audioSel = select([["192", "192 kbps"], ["320", "320 kbps"], ["384", "384 kbps"]], "320", () => {});
  const hasInOut = p.inPoint !== null || p.outPoint !== null;
  const rangeSel = select([["all", t("exp.rangeAll")], ["inout", t("exp.rangeInOut")]], hasInOut ? "inout" : "all", () => updateSummary());
  rangeSel.disabled = !hasInOut;
  let normOn = true;
  try {
    normOn = localStorage.getItem("nv.normalize") !== "0";
  } catch {}
  const normChk = h("input", { type: "checkbox", class: "chk", checked: normOn }) as HTMLInputElement;
  const normRow = h("label", { class: "check-line" }, normChk, h("span", {}, t("exp.normalize")));
  // output frame: the timeline's own or another size (the picture is scaled, see rescale.ts) and rate
  const sizeSel = h("select", { class: "sel" }) as HTMLSelectElement;
  sizeSel.append(h("option", { value: "seq" }, t("exp.sizeTimeline", { w: p.seq.width, h: p.seq.height })));
  for (const g of SIZES) {
    const og = h("optgroup", { label: t(g.group as I18nKey) });
    for (const [w, hh, label] of g.items) og.append(h("option", { value: `${w}x${hh}` }, label));
    sizeSel.append(og);
  }
  sizeSel.append(h("option", { value: "custom" }, t("seqdlg.custom")));
  const owIn = h("input", { class: "inp sm", type: "number", min: 16, max: 16384, step: 2, value: p.seq.width }) as HTMLInputElement;
  const ohIn = h("input", { class: "inp sm", type: "number", min: 16, max: 16384, step: 2, value: p.seq.height }) as HTMLInputElement;
  const customRow = h("div", { class: "form-row" }, owIn, h("span", { class: "times" }, "×"), ohIn);
  const fitSel = select(FIT_MODES.map(([v, k]) => [v, t(k)]), "fit", () => updateSummary());
  const fitField = field(t("seqdlg.scaling"), fitSel);
  const fpsSel = select([["seq", t("exp.fpsTimeline", { fps: p.seq.fps })], ...RATES.map((r): [string, string] => [String(r), `${r} fps`])], "seq", () => {
    updateSummary();
    updateKbps();
  });
  function outSize(): [number, number] {
    if (sizeSel.value === "seq") return [p.seq.width, p.seq.height];
    if (sizeSel.value === "custom") return [Math.max(16, Math.round(+owIn.value / 2) * 2), Math.max(16, Math.round(+ohIn.value / 2) * 2)];
    return sizeSel.value.split("x").map(Number) as [number, number];
  }
  const outFps = () => (fpsSel.value === "seq" ? p.seq.fps : parseFloat(fpsSel.value));
  function updateKbps() {
    const pr = PRESETS.find((x) => x.id === presetSel.value) ?? PRESETS[0];
    const [w, hh] = outSize();
    kbpsIn.value = String(pr.kbps(w, hh, outFps()));
  }
  const onSize = () => {
    customRow.style.display = sizeSel.value === "custom" ? "" : "none";
    const [w, hh] = outSize();
    // scaling only matters when the aspect changes
    fitField.style.display = Math.abs(w / hh - p.seq.width / p.seq.height) < 1e-3 ? "none" : "";
    updateSummary();
    updateKbps();
  };
  sizeSel.addEventListener("change", onSize);
  owIn.addEventListener("input", onSize);
  ohIn.addEventListener("input", onSize);
  const summary = h("div", { class: "exp-summary" });
  const bar = h("div", { class: "pbar" }, h("div", { class: "pbar-fill" }));
  const progText = h("div", { class: "exp-prog-text" });
  const prog = h("div", { class: "exp-prog", hidden: true }, bar, progText);

  function range(): [number, number] {
    if (rangeSel.value === "inout") return [p.inPoint ?? 0, p.outPoint ?? dur];
    return [0, dur];
  }
  function updateSummary() {
    const [a, b] = range();
    crfIn.disabled = modeSel.value !== "crf";
    kbpsIn.disabled = modeSel.value !== "bitrate";
    const [w, hh] = outSize();
    summary.textContent = `${t("exp.summary", { w, h: hh, fps: outFps(), dur: shortDuration(b - a) })} · ${encSel.value}`;
  }
  function applyPreset() {
    const pr = PRESETS.find((x) => x.id === presetSel.value) ?? PRESETS[0];
    const v = pr.vcodec(enc);
    encSel.value = enc.includes(v) ? v : "libx264";
    modeSel.value = pr.rateMode;
    crfIn.value = String(pr.crf);
    updateKbps();
    if (pr.preset) speedSel.value = pr.preset;
    const ext = pr.id === "prores" ? ".mov" : ".mp4";
    if (outEl.value) outEl.value = outEl.value.replace(/\.(mp4|mov|mkv)$/i, ext);
    updateSummary();
  }
  applyPreset();
  onSize();

  browse.addEventListener("click", async () => {
    const ext = presetSel.value === "prores" ? "mov" : "mp4";
    const f = await save({ defaultPath: outEl.value || `${base}.${ext}`, filters: [{ name: "Video", extensions: [ext] }] });
    if (f) outEl.value = f;
  });

  const startBtn = h("button", { class: "btn primary" }, icon("download", 14), t("exp.start"));
  const queueBtn = h("button", { class: "btn", title: t("queue.addHint") }, icon("plus", 14), t("queue.add"));
  const cancelBtn = h("button", { class: "btn" }, t("dlg.close"));
  const body = h(
    "div",
    { class: "form exp" },
    field(t("exp.file"), h("div", { class: "form-row" }, outEl, browse)),
    field(t("exp.preset"), presetSel),
    h("div", { class: "form-grid" }, field(t("exp.size"), sizeSel), fitField, field(t("seqdlg.fps"), fpsSel)),
    customRow,
    h("div", { class: "form-grid" }, field(t("exp.encoder"), encSel), field(t("exp.speed"), speedSel), field(t("exp.quality"), modeSel), field("CRF", crfIn), field(`${t("exp.bitrate")} (kbps)`, kbpsIn), field(t("exp.audio"), audioSel)),
    field(t("exp.range"), rangeSel),
    normRow,
    summary,
    prog,
  );
  const unl: (() => void)[] = [];
  const d = dialog(t("exp.title"), body, [cancelBtn, queueBtn, startBtn], () => unl.forEach((u) => u()));
  cancelBtn.addEventListener("click", () => {
    if (exporting) api.exportCancel();
    else d.close();
  });

  /** The request for the dialog's settings, or null when no output file is chosen yet. */
  function settings() {
    let out = outEl.value.trim();
    if (!out) {
      browse.click();
      return null;
    }
    const ext = presetSel.value === "prores" ? ".mov" : ".mp4";
    if (!/\.(mp4|mov|mkv)$/i.test(out)) out += ext;
    outEl.value = out;
    try {
      localStorage.setItem("nv.exportDir", out.replace(/[\\/][^\\/]*$/, ""));
      localStorage.setItem("nv.exportPreset", presetSel.value);
      localStorage.setItem("nv.normalize", normChk.checked ? "1" : "0");
    } catch {}
    const [a, b] = range();
    const project = exportProject(p);
    const [ow, oh] = outSize();
    if (ow !== p.seq.width || oh !== p.seq.height) rescaleProject(project, ow, oh, fitSel.value as FitMode);
    project.seq.fps = outFps();
    const req = {
      project,
      output: out,
      rangeStart: a,
      rangeEnd: b,
      vcodec: encSel.value,
      rateMode: modeSel.value,
      crf: parseInt(crfIn.value) || 18,
      bitrateKbps: parseInt(kbpsIn.value) || 20000,
      preset: speedSel.value,
      audioKbps: parseInt(audioSel.value) || 320,
      rasters: rasterize(project),
      normalizeLufs: normChk.checked ? -14 : null,
      audioSources: {} as Record<string, string>,
    };
    return req;
  }

  queueBtn.addEventListener("click", async () => {
    const req = settings();
    if (!req || !(await mayWriteTo(req.output, p))) return;
    queueBtn.disabled = true;
    await prepareRequest(req, p);
    queueBtn.disabled = false;
    addExportJob(req);
    d.close();
  });

  startBtn.addEventListener("click", async () => {
    if (exporting || queueRunning()) return;
    const req = settings();
    if (!req || !(await mayWriteTo(req.output, p))) return;
    exporting = true;
    prog.hidden = false;
    startBtn.disabled = true;
    cancelBtn.textContent = t("exp.cancel");
    progText.textContent = t("exp.audioPhase");
    (bar.firstChild as HTMLElement).style.width = "0%";
    progText.textContent = t("exp.denoisePhase");
    await prepareRequest(req, p);
    try {
      const path = await runExport(req, (e) => {
        const f = e.total ? e.frame / e.total : 0;
        (bar.firstChild as HTMLElement).style.width = `${(f * 100).toFixed(1)}%`;
        progText.textContent = progressText(e);
      });
      (bar.firstChild as HTMLElement).style.width = "100%";
      progText.replaceChildren(
        h("span", { class: "ok-text" }, icon("check", 13), t("exp.done", { path })),
        h("button", { class: "linkbtn", onclick: () => api.reveal(path) }, t("exp.reveal")),
      );
      if (p.markers?.length) progText.append(h("button", { class: "linkbtn", onclick: () => document.dispatchEvent(new CustomEvent("nv:chapters")) }, t("chapters.menu")));
    } catch (err) {
      progText.replaceChildren(h("span", { class: "err-text" }, icon("warn", 13), t("exp.failed", { e: String(err) })));
    }
    exporting = false;
    startBtn.disabled = false;
    cancelBtn.textContent = t("dlg.close");
  });
}

/** a Windows path as the file system sees it: one separator between names, no "." steps, any case */
const pathKey = (p: string) =>
  p
    .trim()
    .replace(/[\\/]+/g, "\\")
    .replace(/\\(\.\\)+/g, "\\")
    .replace(/\\$/, "")
    .toLowerCase();
const samePath = (a: string, b: string) => pathKey(a) === pathKey(b);
/** the project plays from this file (a clip's video or sound, a picture) */
function sourceOf(p: Project, path: string): boolean {
  return p.media.some((m) => m.path && samePath(m.path, path));
}
/** Export may write here: never over a file the project plays from, and over another file only when the person says so. */
async function mayWriteTo(path: string, p: Project): Promise<boolean> {
  if (sourceOf(p, path)) {
    toast(t("exp.ownFile"), "error");
    return false;
  }
  const [there] = await api.filesExist([path]).catch(() => [false]);
  if (!there) return true;
  return new Promise((done) => {
    let answered = false;
    const end = (yes: boolean) => {
      if (answered) return;
      answered = true;
      d.close();
      done(yes);
    };
    const d = dialog(t("exp.existsTitle"), h("p", { style: "margin:0;max-width:52ch;word-break:break-all" }, t("exp.exists", { path })), [h("button", { class: "btn", onclick: () => end(false) }, t("dlg.cancel")), h("button", { class: "btn primary", onclick: () => end(true) }, t("exp.overwrite"))], () => end(false));
  });
}

export function progressText(e: ExportProgress): string {
  return e.phase === "audio" ? t("exp.audioPhase") : e.phase === "loudness" ? t("exp.loudnessPhase") : t("exp.progress", { f: e.frame, t: e.total, fps: e.fps.toFixed(1), eta: shortDuration(e.eta) });
}

/** Noise-reduced copies must exist before the mix reads them: waits for them and fills req.audioSources. */
export async function prepareRequest(req: { audioSources: Record<string, string> }, p: Project) {
  for (const c of allClips(p)) if (c.kind === "audio") processedSource(c);
  while (denoisePending()) await new Promise((r) => setTimeout(r, 300));
  for (const c of allClips(p)) {
    const src = c.kind === "audio" ? processedSource(c) : null;
    if (src) req.audioSources[c.id] = src;
  }
}

/** Runs one export to the end: resolves with the output path, rejects with the error (or on cancel). */
export async function runExport(req: unknown, onProgress: (e: ExportProgress) => void): Promise<string> {
  const unl: (() => void)[] = [];
  try {
    return await new Promise<string>(async (resolve, reject) => {
      unl.push(
        await onEvent<ExportProgress>("export-progress", onProgress),
        await onEvent<string>("export-done", resolve),
        await onEvent<string>("export-error", (e) => reject(new Error(e))),
      );
      api.exportStart(req).catch(reject);
    });
  } finally {
    unl.forEach((u) => u());
  }
}

/** Project as the exporter expects it: uniform scale means no scaleWidth. */
export function exportProject(p: Project): Project {
  const copy: Project = JSON.parse(JSON.stringify(p));
  for (const c of [...copy.clips, ...(copy.sequences ?? []).flatMap((s) => s.clips)]) if (c.uniformScale !== false) delete c.props.scaleWidth;
  return copy;
}

export function rasterize(p: Project) {
  const out: Record<string, { width: number; height: number; pixelRatio: number; rgba: string }> = {};
  for (const c of allClips(p)) {
    if (c.kind !== "text" || !c.text) continue;
    const r = renderText(c.text, rasterRatio(c));
    const data = r.canvas.getContext("2d")!.getImageData(0, 0, r.canvas.width, r.canvas.height).data;
    out[c.id] = { width: r.canvas.width, height: r.canvas.height, pixelRatio: r.ratio, rgba: b64(data) };
  }
  return out;
}

function b64(bytes: Uint8ClampedArray): string {
  let s = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) s += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)));
  return btoa(s);
}
