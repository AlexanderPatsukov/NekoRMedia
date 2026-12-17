// The Assistant's settings, on the right of its tab: the model (shared with the Browser's translator), the access
// mode, the groups of tools, its widget with the two system-wide keys, and the voice (the engine, the models, the microphone). The model's part was the Browser's settings before.
import * as AI from "../browser/ai";
import { t, type I18nKey } from "../i18n";
import { comboLabel, comboOf } from "../capconfig";
import { h, iconButton, toast } from "../ui";
import { fixedTokens } from "./chat";
import { asstPrefs, DEFAULT_BANKS, setAsstPrefs, type GridMode, type SpeakMode, type ToolGroup } from "./prefs";
import { api } from "../backend";
import { applyWake, callWords, cancelModel, fetchModel, modelName, modelToUse, pauseModel, removeModel, restartWake, sizeText, suggestedModel, voiceErr, voiceInfo, type ModelState, type VoiceInfo } from "./voice";
import { applyAssistantKeys, closeAssistantWidget, openAssistantWidget } from "./widget";
import { hush, speak, voices } from "./speech";

const tt = (k: string, p?: Record<string, string | number>) => t(k as I18nKey, p);
const field = (label: string, ...kids: HTMLElement[]) => h("label", { class: "field" }, h("span", {}, label), h("div", { class: "form-row" }, ...kids));

/** the server, its key and the two models */
export function modelSection(): HTMLElement {
  const p = AI.aiPrefs();
  const status = h("small", { class: "as-st" });
  const base = h("input", { class: "inp grow", value: p.base, placeholder: "http://127.0.0.1:8888/v1", spellcheck: false }) as HTMLInputElement;
  // a known server by its address, or "your own"
  const norm = (u: string) => u.trim().replace(/\/+$/, "").toLowerCase();
  const provider = h("select", { class: "sel" }) as HTMLSelectElement;
  const drawProvider = () => {
    const cur = norm(AI.aiPrefs().base);
    const known = AI.PROVIDERS.findIndex((x) => norm(x.base) === cur);
    provider.replaceChildren(...AI.PROVIDERS.map((x, i) => h("option", { value: String(i), selected: i === known }, x.name)), h("option", { value: "", selected: known < 0 }, tt("br.set.ai.own")));
  };
  drawProvider();
  const key = h("input", { class: "inp grow", type: "password", value: p.key, placeholder: tt("br.set.ai.keyPh"), autocomplete: "off" }) as HTMLInputElement;
  const chatSel = h("select", { class: "sel grow" }) as HTMLSelectElement;
  const fastSel = h("select", { class: "sel grow" }) as HTMLSelectElement;
  const load = async () => {
    status.textContent = tt("br.set.ai.checking");
    status.className = "as-st";
    try {
      const list = await AI.models(true);
      const label = (m: AI.ModelInfo) => [AI.modelName(m), m.vision ? tt("br.set.ai.sees") : "", m.loaded ? tt("br.set.ai.loaded") : ""].filter(Boolean).join(" · ");
      const opts = (cur: string) => [h("option", { value: "" }, tt("br.ai.auto")), ...list.map((m) => h("option", { value: m.id }, label(m)))].map((o) => (((o as HTMLOptionElement).selected = (o as HTMLOptionElement).value === cur), o));
      chatSel.replaceChildren(...opts(AI.aiPrefs().model));
      fastSel.replaceChildren(...opts(AI.aiPrefs().fast));
      status.textContent = tt("br.set.ai.ok", { n: list.length });
      status.classList.add("ok");
    } catch (e) {
      chatSel.replaceChildren(h("option", { value: "" }, tt("br.ai.auto")));
      fastSel.replaceChildren(h("option", { value: "" }, tt("br.ai.auto")));
      status.textContent = tt("br.set.ai.bad", { e: String(e) });
      status.classList.add("bad");
    }
  };
  provider.addEventListener("change", () => {
    const x = AI.PROVIDERS[Number(provider.value)];
    if (!provider.value || !x) return void base.focus();
    base.value = x.base;
    // another server: its own model names
    AI.setAiPrefs({ base: x.base, model: "", fast: "" });
    if (x.key && !key.value) key.focus();
    void load();
  });
  base.addEventListener("change", () => {
    AI.setAiPrefs({ base: base.value.trim() });
    drawProvider();
    void load();
  });
  key.addEventListener("change", () => {
    AI.setAiPrefs({ key: key.value.trim() });
    void load();
  });
  chatSel.addEventListener("change", () => AI.setAiPrefs({ model: chatSel.value }));
  fastSel.addEventListener("change", () => AI.setAiPrefs({ fast: fastSel.value }));
  void load();
  return h(
    "div",
    { class: "as-set-sec" },
    h("h3", {}, t("as.set.model")),
    h("p", { class: "as-note" }, t("as.set.modelD")),
    field(tt("br.set.ai.provider"), provider, base),
    status,
    field(tt("br.set.ai.key"), key),
    field(tt("as.set.chat"), chatSel),
    field(tt("as.set.fast"), fastSel),
  );
}

/** when the talk is squeezed into notes by itself, in tokens */
function memorySection(): HTMLElement {
  const inp = h("input", { class: "inp as-num", type: "number", min: "0", step: "1000", value: String(asstPrefs().compactAt) }) as HTMLInputElement;
  inp.addEventListener("change", () => {
    const n = Math.round(Number(inp.value));
    // 0: off; else at least 2000 (less is the instructions alone)
    const v = !Number.isFinite(n) || n < 0 ? asstPrefs().compactAt : n === 0 ? 0 : Math.min(2_000_000, Math.max(2000, n));
    setAsstPrefs({ compactAt: v });
    inp.value = String(v);
  });
  const presets = h(
    "div",
    { class: "as-presets" },
    ...[8000, 16000, 24000, 48000, 100000].map((n) => h("button", { class: "btn btn-sm", onclick: () => ((inp.value = String(n)), inp.dispatchEvent(new Event("change"))) }, `${n / 1000}K`)),
  );
  return h(
    "div",
    { class: "as-set-sec" },
    h("h3", {}, t("as.set.memory")),
    h("p", { class: "as-note" }, t("as.set.memoryD")),
    field(t("as.set.compactAt"), inp),
    presets,
    h("p", { class: "as-note" }, t("as.set.fixed", { n: String(fixedTokens(null)) })),
  );
}

/** Skydive mode: the Assistant works on the computer on its own and fast; off, it works as before */
function skydiveSection(): HTMLElement {
  const p = asstPrefs();
  const grid = h("select", { class: "sel grow", disabled: !p.skydive, onchange: (e: Event) => setAsstPrefs({ grid: (e.target as HTMLSelectElement).value as GridMode }) }) as HTMLSelectElement;
  grid.replaceChildren(...(["auto", "1000", "pixels"] as const).map((v) => h("option", { value: v, selected: p.grid === v }, tt(`as.sky.grid.${v}`))));
  const gridRow = field(t("as.sky.grid"), grid);
  gridRow.classList.toggle("off", !p.skydive);
  // the pointer and the notes over the screen: greyed while Skydive is off
  const sub = (key: "skyCursor" | "skyNotes", label: I18nKey, note: I18nKey) => {
    const b = h("input", { type: "checkbox", class: "chk", checked: p[key], disabled: !p.skydive, onchange: (e: Event) => setAsstPrefs({ [key]: (e.target as HTMLInputElement).checked }) }) as HTMLInputElement;
    const row = h("label", { class: "as-radio" }, b, h("span", {}, h("b", {}, t(label)), h("small", {}, t(note))));
    row.classList.toggle("off", !p.skydive);
    return { row, set: (on: boolean) => ((b.disabled = !on), row.classList.toggle("off", !on)) };
  };
  const subs = [sub("skyCursor", "as.sky.cursor", "as.sky.cursorD"), sub("skyNotes", "as.sky.notes", "as.sky.notesD")];
  const box = h("input", {
    type: "checkbox",
    class: "chk",
    checked: p.skydive,
    onchange: (e: Event) => {
      const on = (e.target as HTMLInputElement).checked;
      setAsstPrefs({ skydive: on });
      grid.disabled = !on;
      gridRow.classList.toggle("off", !on);
      subs.forEach((x) => x.set(on));
    },
  });
  return h(
    "div",
    { class: "as-set-sec" },
    h("h3", {}, t("as.sky.title")),
    h("label", { class: "as-radio" }, box, h("span", {}, h("b", {}, t("as.sky.on")), h("small", {}, t("as.sky.onD")))),
    ...subs.map((x) => x.row),
    gridRow,
    h("p", { class: "as-note" }, t("as.sky.gridD")),
  );
}

/** the whole column: model, access, tools */
export function settingsColumn(): HTMLElement {
  const p = asstPrefs();
  // sending and PowerShell without asking: only in Free mode, so the boxes are off and greyed in the others
  const freeBox = (key: "sendFree" | "shellFree", label: I18nKey, note: I18nKey) => {
    const box = h("input", { type: "checkbox", class: "chk", checked: p[key], disabled: p.mode !== "free", onchange: (e: Event) => setAsstPrefs({ [key]: (e.target as HTMLInputElement).checked }) }) as HTMLInputElement;
    const row = h("label", { class: "as-radio as-sendfree" }, box, h("span", {}, h("b", {}, t(label)), h("small", {}, t(note))));
    row.classList.toggle("off", p.mode !== "free");
    return { row, set: (free: boolean) => ((box.disabled = !free), row.classList.toggle("off", !free)) };
  };
  const frees = [freeBox("sendFree", "as.mode.sendFree", "as.mode.sendFreeD"), freeBox("shellFree", "as.mode.shellFree", "as.mode.shellFreeD")];
  const mode = (v: "read" | "ask" | "free", label: I18nKey, note: I18nKey) =>
    h("label", { class: "as-radio" }, h("input", { type: "radio", name: "as-mode", checked: p.mode === v, onchange: () => (setAsstPrefs({ mode: v }), frees.forEach((f) => f.set(v === "free"))) }), h("span", {}, h("b", {}, t(label)), h("small", {}, t(note))));
  const group = (g: ToolGroup, label: I18nKey, note: I18nKey) =>
    h(
      "label",
      { class: "as-radio" },
      h("input", {
        type: "checkbox",
        class: "chk",
        checked: p.groups[g] !== false,
        onchange: (e: Event) => setAsstPrefs({ groups: { ...asstPrefs().groups, [g]: (e.target as HTMLInputElement).checked } }),
      }),
      h("span", {}, h("b", {}, t(label)), h("small", {}, t(note))),
    );
  return h(
    "div",
    { class: "as-set" },
    modelSection(),
    h(
      "div",
      { class: "as-set-sec" },
      h("h3", {}, t("as.set.access")),
      mode("read", "as.mode.read", "as.mode.readD"),
      mode("ask", "as.mode.ask", "as.mode.askD"),
      mode("free", "as.mode.free", "as.mode.freeD"),
      ...frees.map((f) => f.row),
      h("p", { class: "as-note" }, t("as.set.always")),
    ),
    h(
      "div",
      { class: "as-set-sec" },
      h("h3", {}, t("as.set.tools")),
      group("app", "as.grp.app", "as.grp.appD"),
      group("browser", "as.grp.browser", "as.grp.browserD"),
      group("computer", "as.grp.computer", "as.grp.computerD"),
      h(
        "label",
        { class: "as-radio" },
        h("input", { type: "checkbox", class: "chk", checked: p.shell, onchange: (e: Event) => setAsstPrefs({ shell: (e.target as HTMLInputElement).checked }) }),
        h("span", {}, h("b", {}, t("as.set.shell")), h("small", {}, t("as.set.shellD"))),
      ),
    ),
    skydiveSection(),
    memorySection(),
    widgetSection(),
    voiceSection(),
    banksSection(),
  );
}

/** A field that takes a key combo when pressed (Esc leaves it, the cross clears it). */
function keyField(get: () => string, set: (combo: string) => void): HTMLElement {
  const shown = () => (get() ? comboLabel(get()) : "");
  const inp = h("input", {
    class: "inp grow as-key",
    readonly: true,
    value: shown(),
    placeholder: t("cap.hk.none"),
    onfocus: () => (inp.placeholder = t("cap.hk.press")),
    onblur: () => ((inp.placeholder = t("cap.hk.none")), (inp.value = shown())),
    onkeyup: () => {
      if (document.activeElement === inp) inp.value = shown();
    },
    onkeydown: (e: KeyboardEvent) => {
      const bare = !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey;
      if (e.key === "Tab" && bare) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape" && bare) return void inp.blur();
      const c = comboOf(e);
      if (c === null) {
        inp.value = [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Win"].filter(Boolean).join("+") + "+…";
        return;
      }
      if (!c) return void toast(t("cap.hk.bad"));
      set(c);
      inp.value = shown();
    },
  }) as HTMLInputElement;
  const clear = iconButton("x", t("as.set.keyClear"), () => {
    set("");
    inp.value = shown();
  });
  return h("div", { class: "form-row" }, inp, clear);
}

/** the widget over other programs and its keys */
function widgetSection(): HTMLElement {
  const p = asstPrefs();
  const keys = (k: "hotkey" | "talkKey") => (combo: string) => {
    setAsstPrefs({ [k]: combo });
    void applyAssistantKeys(true);
  };
  return h(
    "div",
    { class: "as-set-sec" },
    h("h3", {}, t("as.set.widget")),
    h(
      "label",
      { class: "as-radio" },
      h("input", {
        type: "checkbox",
        class: "chk",
        checked: p.widget,
        onchange: (e: Event) => {
          const on = (e.target as HTMLInputElement).checked;
          setAsstPrefs({ widget: on });
          void (on ? openAssistantWidget() : closeAssistantWidget());
        },
      }),
      h("span", {}, h("b", {}, t("as.set.widgetOn")), h("small", {}, t("as.set.widgetOnD"))),
    ),
    h("label", { class: "field" }, h("span", {}, t("as.set.hotkey")), keyField(() => asstPrefs().hotkey, keys("hotkey"))),
    h("label", { class: "field" }, h("span", {}, t("as.set.talkKey")), keyField(() => asstPrefs().talkKey, keys("talkKey"))),
    h("p", { class: "as-note" }, t("as.set.keysD")),
  );
}

/** the sites where the Assistant only reads (banks, payments): one per line */
function banksSection(): HTMLElement {
  const box = h("textarea", { class: "input as-banks", rows: 6, spellcheck: false }) as HTMLTextAreaElement;
  box.value = asstPrefs().banks.join("\n");
  const save = () => {
    const list = [...new Set(box.value.split(/[\s,;]+/).map((x) => x.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "")).filter(Boolean))];
    setAsstPrefs({ banks: list });
  };
  box.addEventListener("change", save);
  const reset = h("button", { class: "btn", onclick: () => ((box.value = DEFAULT_BANKS.join("\n")), save()) }, t("as.set.banksReset"));
  return h("div", { class: "as-set-sec" }, h("h3", {}, t("as.set.banks")), h("p", { class: "as-note" }, t("as.set.banksD")), box, h("div", {}, reset));
}

// ------------------------------------------------------------------ the voice
/** one listener for the downloads' progress, for whichever voice section is on screen */
const modelSubs = new Set<(m: ModelState) => void>();
let modelWired = false;
async function wireModels() {
  if (modelWired) return;
  modelWired = true;
  const { listen } = await import("@tauri-apps/api/event");
  await listen("asst-model", (e: { payload: ModelState }) => modelSubs.forEach((f) => f(e.payload)));
}

const LANGS = ["auto", "ru", "uk", "en", "de", "fr", "es", "it", "pl", "pt", "tr", "ja", "zh", "ko"];

/** the speech engine and models (download, pause, cancel, delete; the model to use), the language, the microphone,
 *  the talk key's way, sending by itself, and the call that wakes the Assistant (on or off, and its words) */
function voiceSection(): HTMLElement {
  const body = h("div", { class: "as-vo" }, h("small", { class: "as-st" }, t("br.set.ai.checking")));
  const sec = h("div", { class: "as-set-sec" }, h("h3", {}, t("as.set.voice")), h("p", { class: "as-note" }, t("as.set.voiceD")), body);
  let info: VoiceInfo | null = null;
  const list = h("div", { class: "as-vo-list", role: "radiogroup", "aria-label": t("as.vo.models") });
  const engines = h("div", { class: "as-vo-list", "aria-label": t("as.vo.engine") });

  const act = (label: I18nKey, run: () => unknown, danger = false) =>
    h("button", { class: `btn as-vo-btn${danger ? " danger" : ""}`, type: "button", onclick: () => void Promise.resolve(run()).catch((e) => toast(String(e), "error")) }, t(label));
  const statusOf = (m: ModelState, engine: boolean) => {
    switch (m.state) {
      case "ready":
        return t("as.vo.ready");
      case "getting":
        return t("as.vo.getting", { got: sizeText(m.got), size: sizeText(m.size) });
      case "paused":
        return t("as.vo.paused", { got: sizeText(m.got), size: sizeText(m.size) });
      case "checking":
        return t(engine ? "as.vo.setup" : "as.vo.checking");
      case "error":
        return t("as.vo.err", { e: voiceErr(m.error ?? "") });
      default:
        return sizeText(m.size);
    }
  };
  /** a model (with its radio: the one to use) or an engine (the NVIDIA one is used when it is there) */
  const row = (m: ModelState, engine = false): HTMLElement => {
    const using = info ? modelToUse(info) === m.id : false;
    const rec = info && (engine ? info.gpu === (m.id === "cuda") : suggestedModel(info.gpu) === m.id) ? ` · ${t("as.vo.rec")}` : "";
    const radio = engine
      ? h("span", { class: "as-vo-dot", "aria-hidden": "true" })
      : h("input", {
          type: "radio",
          name: "as-vo-model",
          checked: using,
          disabled: m.state !== "ready",
          onchange: () => {
            setAsstPrefs({ voiceModel: m.id });
            restartWake();
            draw();
          },
        });
    const buttons: HTMLElement[] = [];
    if (m.state === "none" || m.state === "error") buttons.push(act("as.vo.get", () => fetchModel(m.id)));
    if (m.state === "getting") buttons.push(act("as.vo.pause", () => pauseModel(m.id)), act("as.vo.cancel", () => cancelModel(m.id)));
    if (m.state === "paused") buttons.push(act("as.vo.resume", () => fetchModel(m.id)), act("as.vo.cancel", () => cancelModel(m.id)));
    if (m.state === "ready")
      buttons.push(
        act(
          "as.vo.remove",
          async () => {
            const q = engine ? t("as.vo.removeEQ", { name: modelName(m.id) }) : t("as.vo.removeQ", { name: modelName(m.id), size: sizeText(m.size) });
            if (!confirm(q)) return;
            await removeModel(m.id);
          },
          true,
        ),
      );
    const bar = m.state === "getting" || m.state === "paused" ? h("div", { class: "as-vo-bar" }, h("i", { style: `transform: scaleX(${m.size ? Math.min(1, m.got / m.size) : 0})` })) : null;
    return h(
      "div",
      { class: `as-vo-m${m.state === "error" ? " bad" : ""}`, "data-id": m.id },
      h("label", { class: "as-radio" }, radio, h("span", {}, h("b", {}, modelName(m.id)), h("small", {}, `${statusOf(m, engine)}${rec}`))),
      h("div", { class: "as-vo-b" }, ...buttons),
      ...(bar ? [bar] : []),
    );
  };
  const draw = () => {
    if (!info) return;
    list.replaceChildren(...info.models.map((m) => row(m)));
    engines.replaceChildren(...info.engines.map((m) => row(m, true)));
  };

  const p = asstPrefs();
  const lang = h("select", { class: "sel grow", onchange: (e: Event) => (setAsstPrefs({ voiceLang: (e.target as HTMLSelectElement).value }), restartWake()) }, ...LANGS.map((l) => h("option", { value: l, selected: l === p.voiceLang }, l === "auto" ? t("as.vo.auto") : l.toUpperCase())));
  const mic = h("select", { class: "sel grow", onchange: (e: Event) => (setAsstPrefs({ voiceMic: (e.target as HTMLSelectElement).value }), restartWake()) }, h("option", { value: "" }, t("as.vo.micSys")));
  const mode = (v: "hold" | "pause", label: I18nKey, note: I18nKey) =>
    h("label", { class: "as-radio" }, h("input", { type: "radio", name: "as-vo-mode", checked: p.voiceMode === v, onchange: () => setAsstPrefs({ voiceMode: v }) }), h("span", {}, h("b", {}, t(label)), h("small", {}, t(note))));
  const check = (on: boolean, label: I18nKey, note: I18nKey, set: (on: boolean) => void) =>
    h("label", { class: "as-radio" }, h("input", { type: "checkbox", class: "chk", checked: on, onchange: (e: Event) => set((e.target as HTMLInputElement).checked) }), h("span", {}, h("b", {}, t(label)), h("small", {}, t(note))));
  // the call's own words ("" : the language's default); fewer than three letters cannot be told from talk
  const call = h("input", {
    class: "inp grow",
    type: "text",
    maxlength: 60,
    spellcheck: false,
    value: p.voiceCall,
    placeholder: t("as.vo.callDef"),
    "aria-label": t("as.vo.callWords"),
    onchange: (e: Event) => {
      const el = e.target as HTMLInputElement;
      const v = el.value.trim();
      if (v && (v.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < 3) {
        toast(t("as.vo.e.nowake"), "error");
        el.value = asstPrefs().voiceCall;
        return;
      }
      setAsstPrefs({ voiceCall: v });
      restartWake();
    },
    onkeydown: (e: KeyboardEvent) => e.key === "Enter" && (e.target as HTMLInputElement).blur(),
  }) as HTMLInputElement;

  // answers read aloud, by Windows' voices
  const speakMode = (v: SpeakMode, label: I18nKey, note: I18nKey) =>
    h("label", { class: "as-radio" }, h("input", { type: "radio", name: "as-vo-speak", checked: p.speak === v, onchange: () => (setAsstPrefs({ speak: v }), v === "off" && hush()) }), h("span", {}, h("b", {}, t(label)), h("small", {}, t(note))));
  const voiceSel = h("select", { class: "sel grow", onchange: (e: Event) => setAsstPrefs({ speakVoice: (e.target as HTMLSelectElement).value }) }, h("option", { value: "" }, t("as.vo.voiceAuto"))) as HTMLSelectElement;
  const rateSel = h(
    "select",
    { class: "sel", onchange: (e: Event) => setAsstPrefs({ speakRate: Number((e.target as HTMLSelectElement).value) }) },
    ...[0.75, 1, 1.25, 1.5, 1.75, 2].map((r) => h("option", { value: String(r), selected: r === p.speakRate }, `×${r}`)),
  ) as HTMLSelectElement;
  const tryBtn = h("button", { class: "btn", type: "button", onclick: () => void speak(t("as.vo.sample"), { voice: voiceSel.value || undefined, rate: Number(rateSel.value) }) }, t("as.vo.try"));
  void voices().then((all) => {
    const mine = asstPrefs().speakVoice;
    for (const v of all) voiceSel.append(h("option", { value: v.voiceURI, selected: v.voiceURI === mine }, `${v.name} (${v.lang})${v.localService ? "" : ` · ${t("as.vo.online")}`}`));
    if (!all.length) voiceSel.append(h("option", { value: "", disabled: true }, t("as.vo.noVoices")));
  });
  const speech = [
    h("span", { class: "as-vo-h" }, t("as.vo.speak")),
    speakMode("off", "as.vo.speakOff", "as.vo.speakOffD"),
    speakMode("voice", "as.vo.speakVoice", "as.vo.speakVoiceD"),
    speakMode("always", "as.vo.speakAll", "as.vo.speakAllD"),
    field(t("as.vo.voice"), voiceSel),
    field(t("as.vo.rate"), rateSel, tryBtn),
    h("p", { class: "as-note" }, t("as.vo.speakD")),
  ];

  void (async () => {
    try {
      info = await voiceInfo();
    } catch (e) {
      body.replaceChildren(h("small", { class: "as-st bad" }, String(e)), ...speech);
      return;
    }
    draw();
    const onModel = (m: ModelState) => {
      if (!sec.isConnected) return void modelSubs.delete(onModel);
      if (!info) return;
      info.models = info.models.map((x) => (x.id === m.id ? m : x));
      info.engines = info.engines.map((x) => (x.id === m.id ? m : x));
      info.built = info.engines.some((x) => x.state === "ready");
      draw();
      // a model or an engine came or went: the widget's microphone shows or hides, the call starts or stops
      if (m.state === "ready" || m.state === "none") void applyWake();
    };
    modelSubs.add(onModel);
    await wireModels();
    body.replaceChildren(
      h("span", { class: "as-vo-h" }, t("as.vo.engine")),
      h("p", { class: "as-note" }, t("as.vo.engineD")),
      engines,
      h("span", { class: "as-vo-h" }, t("as.vo.models")),
      list,
      h("p", { class: "as-note as-vo-dir" }, t("as.vo.dir", { dir: info.dir })),
      field(t("as.vo.lang"), lang),
      field(t("as.vo.mic"), mic),
      h("span", { class: "as-vo-h" }, t("as.vo.mode")),
      mode("hold", "as.vo.hold", "as.vo.holdD"),
      mode("pause", "as.vo.pauseMode", "as.vo.pauseModeD"),
      check(p.voiceSend, "as.vo.autoSend", "as.vo.autoSendD", (on) => setAsstPrefs({ voiceSend: on })),
      h("span", { class: "as-vo-h" }, t("as.vo.call")),
      check(p.voiceWake, "as.vo.wake", "as.vo.wakeD", (on) => (setAsstPrefs({ voiceWake: on }), void applyWake())),
      field(t("as.vo.callWords"), call),
      h("p", { class: "as-note" }, t("as.vo.callD")),
      ...speech,
      h("p", { class: "as-note" }, t("as.vo.noVoice")),
    );
    const devs = await api.captureDevices().catch(() => null);
    for (const d of devs?.mics ?? []) mic.append(h("option", { value: d.id, selected: d.id === asstPrefs().voiceMic }, d.name));
  })();
  return sec;
}
