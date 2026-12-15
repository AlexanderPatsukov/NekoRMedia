// The Voice tab's live voice: the microphone changed into a voice while Discord, a game or a call listens to it.
// The sound never passes through the page: the microphone effect (nv-micfx) hands it to Rust (voice_live.rs), which
// sends it through the engine and back. Here are its switch, settings, meters and global hotkey. The hotkey is heard
// while another program is in front, so the tab is made at launch when one is set (main.ts).
import { register as registerShortcut, unregister as unregisterShortcut } from "@tauri-apps/plugin-global-shortcut";
import { invoke, log } from "../applog";
import { api, isTauri, onEvent, type MicfxMic, type MicfxStatus, type CapAudioDevice } from "../backend";
import { comboLabel, comboOf, normCombo } from "../capconfig";
import { t, type I18nKey } from "../i18n";
import { h, icon, toast } from "../ui";
import * as E from "./engine";

const tt = (k: string, p?: Record<string, string | number>) => t(k as I18nKey, p);
const KEY = "nv.voice.live";

export interface LiveOpts {
  voice: string;
  pitch: number;
  indexRate: number;
  gateDb: number;
  volume: number;
  blockMs: number;
  monitor: boolean;
  monitorDevice: string;
  monitorVolume: number;
  hotkey: string;
  mic: string;
}
export interface Meter {
  state: "off" | "starting" | "waiting" | "on" | "error";
  voice: string;
  inDb: number;
  outDb: number;
  ms: number;
  blockMs: number;
  latencyMs: number;
  load: number;
  late: boolean;
  error: string;
  device: string;
  monitorError: string;
}

const DEF: LiveOpts = { voice: "", pitch: 0, indexRate: 0.5, gateDb: -50, volume: 1, blockMs: 200, monitor: false, monitorDevice: "", monitorVolume: 0.8, hotkey: "", mic: "" };
export const opts: LiveOpts = { ...DEF, ...(JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<LiveOpts>) };
const save = () => localStorage.setItem(KEY, JSON.stringify(opts));
let meter: Meter = { state: "off", voice: "", inDb: -100, outDb: -100, ms: 0, blockMs: 0, latencyMs: 0, load: 0, late: false, error: "", device: "", monitorError: "" };
let fx: MicfxStatus | null = null;
let mics: MicfxMic[] = [];
let speakers: CapAudioDevice[] = [];
let busy = false;
let ready = () => true;
const isOn = () => meter.state !== "off" && meter.state !== "error";

/** A hotkey is set: the tab is made at launch so that it is heard. */
export const voiceHasHotkey = () => isTauri() && !!normCombo(opts.hotkey);

// ------------------------------------------------------------------ turning it on and off (also for the MCP tool)
const toRust = (o: LiveOpts) => ({
  voice: o.voice,
  pitch: o.pitch,
  indexRate: o.indexRate,
  gateDb: o.gateDb,
  volume: o.volume,
  blockMs: o.blockMs,
  monitor: o.monitor,
  monitorDevice: o.monitorDevice || null,
  monitorVolume: o.monitorVolume,
});

/** The effect is on a microphone and new enough; otherwise a code for the reason. */
export async function effectState(): Promise<"ok" | "unsupported" | "noEffect" | "effectOld"> {
  fx = await api.micfxStatus().catch(() => null);
  if (!fx?.supported) return "unsupported";
  if (!fx.on.length) return "noEffect";
  if (fx.outdated || fx.version === 1) return "effectOld";
  return "ok";
}

export async function liveStart(change: Partial<LiveOpts> = {}): Promise<{ blockMs: number; device: string }> {
  Object.assign(opts, change);
  if (!opts.voice || !E.byId(opts.voice)) opts.voice = E.list()[0]?.id ?? "";
  save();
  if (!opts.voice) throw new Error("noVoice");
  const r = await invoke<{ blockMs: number; device: string }>("voice_live_start", { opts: toRust(opts) });
  return r;
}

export const liveStop = () => invoke<void>("voice_live_stop");

/** Settings that apply while it runs; a new buffer size starts it again. */
export async function liveSet(change: Partial<LiveOpts>) {
  const restart = change.blockMs !== undefined && change.blockMs !== opts.blockMs && isOn();
  Object.assign(opts, change);
  save();
  if (restart) return void (await liveStart());
  await invoke<void>("voice_live_set", { opts: toRust(opts) });
}

export async function liveState(): Promise<{ meter: Meter; opts: LiveOpts }> {
  const r = await invoke<{ meter: Meter }>("voice_live_state").catch(() => ({ meter }));
  meter = r.meter;
  return { meter, opts: { ...opts } };
}

export const liveMeter = () => meter;

export function liveErr(e: unknown): string {
  const s = typeof e === "string" ? e : e instanceof Error ? e.message : String(e);
  const code = /^([a-zA-Z]+)(?::|$)/.exec(s)?.[1] ?? "";
  if (["unsupported", "noEffect", "effectOld", "liveOn", "liveOff"].includes(code)) return tt(`vc.live.err.${code}`);
  return E.errMsg(e, "voice-live");
}

async function toggle(on: boolean) {
  if (busy) return;
  if (on && !ready()) return void toast(tt("vc.err.noEngine"), "error");
  busy = true;
  sync();
  try {
    if (on) await liveStart();
    else await liveStop();
  } catch (e) {
    toast(liveErr(e), "error");
  } finally {
    busy = false;
    sync();
  }
}

// ------------------------------------------------------------------ the hotkey
let hkSet = "";
async function setHotkey(combo: string, report: boolean) {
  if (!isTauri()) return;
  if (hkSet) await unregisterShortcut(hkSet).catch(() => {});
  hkSet = "";
  if (!combo) return;
  try {
    await registerShortcut(combo, (e) => {
      if (e.state === "Pressed") void toggle(!isOn());
    });
    hkSet = combo;
  } catch (e) {
    log("warn", "voice-live", `hotkey ${combo}: ${String(e)}`);
    if (report) toast(tt("vc.live.hkTaken", { keys: comboLabel(combo) }), "error");
  }
}

// ------------------------------------------------------------------ the card
let el: {
  card: HTMLElement;
  fx: HTMLElement;
  fxNote: HTMLElement;
  fxBtn: HTMLButtonElement;
  mic: HTMLSelectElement;
  sw: HTMLButtonElement;
  swText: HTMLElement;
  voice: HTMLSelectElement;
  vals: Record<string, HTMLElement>;
  ranges: Record<string, HTMLInputElement>;
  mon: HTMLInputElement;
  monDev: HTMLSelectElement;
  hk: HTMLInputElement;
  inBar: HTMLElement;
  outBar: HTMLElement;
  stats: HTMLElement;
  st: HTMLElement;
} | null = null;

type Slider = { key: "pitch" | "indexRate" | "gateDb" | "volume" | "blockMs" | "monitorVolume"; min: number; max: number; step: number; label: string; hint: string };
const SLIDERS: Slider[] = [
  { key: "pitch", min: -12, max: 12, step: 1, label: "vc.pitch", hint: "vc.pitchT" },
  { key: "indexRate", min: 0, max: 1, step: 0.05, label: "vc.similar", hint: "vc.similarT" },
  { key: "gateDb", min: -80, max: -20, step: 1, label: "vc.live.gate", hint: "vc.live.gateT" },
  { key: "volume", min: 0, max: 2, step: 0.05, label: "vc.live.volume", hint: "vc.live.volumeT" },
  { key: "blockMs", min: 100, max: 500, step: 10, label: "vc.live.buffer", hint: "vc.live.bufferT" },
];
const show = (k: Slider["key"], v: number) =>
  k === "pitch" ? (v > 0 ? `+${v}` : String(v)) : k === "gateDb" ? tt("vc.live.db", { n: v }) : k === "blockMs" ? tt("vc.live.ms", { n: v }) : `${Math.round(v * 100)}%`;

export function buildLive(engineReady: () => boolean): HTMLElement {
  ready = engineReady;
  const ranges: Record<string, HTMLInputElement> = {};
  const vals: Record<string, HTMLElement> = {};
  const rows: HTMLElement[] = [];
  for (const s of [...SLIDERS, { key: "monitorVolume", min: 0, max: 2, step: 0.05, label: "vc.live.monVolume", hint: "vc.live.monVolume" } as Slider]) {
    const r = h("input", { type: "range", class: "vc-range", min: s.min, max: s.max, step: s.step, value: opts[s.key], "aria-label": tt(s.label) }) as HTMLInputElement;
    vals[s.key] = h("span", { class: "vc-val" });
    // the buffer starts it again, so it is applied when let go; the rest follow the slider
    const apply = () => {
      const v = Number(r.value);
      vals[s.key].textContent = show(s.key, v);
      void liveSet({ [s.key]: v }).catch((e) => toast(liveErr(e), "error"));
    };
    if (s.key === "blockMs") ((r.oninput = () => (vals[s.key].textContent = show(s.key, Number(r.value)))), (r.onchange = apply));
    else r.oninput = apply;
    ranges[s.key] = r;
    if (s.key !== "monitorVolume") rows.push(h("label", { class: "vc-l", title: tt(s.hint) }, tt(s.label)), h("div", { class: "vc-row" }, r, vals[s.key]));
  }
  const e = (el = {
    card: h("section", { class: "vc-card vc-live" }),
    fx: h("div", { class: "vc-live-fx" }),
    fxNote: h("div", { class: "vc-hint" }),
    fxBtn: h("button", { class: "btn btn-sm" }) as HTMLButtonElement,
    mic: h("select", { class: "input", "aria-label": tt("vc.live.mic") }) as HTMLSelectElement,
    sw: h("button", { class: "vc-live-sw", role: "switch", "aria-checked": "false" }) as HTMLButtonElement,
    swText: h("span", {}),
    voice: h("select", { class: "input", "aria-label": tt("vc.voice") }) as HTMLSelectElement,
    vals,
    ranges,
    mon: h("input", { type: "checkbox", checked: opts.monitor }) as HTMLInputElement,
    monDev: h("select", { class: "input", "aria-label": tt("vc.live.monDevice") }) as HTMLSelectElement,
    hk: h("input", { class: "input vc-hk", readonly: true, placeholder: tt("vc.live.hkNone"), "aria-label": tt("vc.live.hk") }) as HTMLInputElement,
    inBar: h("i", {}),
    outBar: h("i", {}),
    stats: h("div", { class: "vc-live-stats" }),
    st: h("div", { class: "vc-st", role: "status" }),
  });
  e.sw.append(h("span", { class: "vc-live-knob" }), e.swText);
  e.sw.onclick = () => void toggle(!isOn());
  e.fxBtn.onclick = () => void putEffect();
  e.mic.onchange = () => {
    opts.mic = e.mic.value;
    save();
    // the effect follows the microphone it was on
    if (fx?.on.length && fx.on[0] !== opts.mic) void putEffect();
  };
  e.voice.onchange = () => {
    const v = E.byId(e.voice.value);
    const change: Partial<LiveOpts> = { voice: e.voice.value };
    if (v?.pitch) change.pitch = v.pitch;
    // another voice is another model: it is loaded again
    if (isOn()) void liveStart(change).catch((x) => toast(liveErr(x), "error"));
    else {
      Object.assign(opts, change);
      save();
    }
    sync();
  };
  e.mon.onchange = () => void liveSet({ monitor: e.mon.checked }).catch((x) => toast(liveErr(x), "error"));
  e.monDev.onchange = () => void liveSet({ monitorDevice: e.monDev.value }).catch((x) => toast(liveErr(x), "error"));
  e.hk.onkeydown = (ev) => {
    ev.preventDefault();
    if (ev.key === "Escape") return e.hk.blur();
    if (ev.key === "Backspace" || ev.key === "Delete") return void setCombo("");
    const c = comboOf(ev);
    if (c) void setCombo(c);
    else if (c === "") toast(tt("vc.live.hkBad"), "error");
  };
  e.card.append(
    h("div", { class: "vc-head" }, icon("voice", 16), h("h3", {}, tt("vc.live.t")), h("span", { class: "grow" }), e.sw),
    h("div", { class: "vc-hint" }, tt("vc.live.d")),
    e.fx,
    h(
      "div",
      { class: "vc-grid2" },
      h("label", { class: "vc-l" }, tt("vc.live.mic")),
      e.mic,
      h("label", { class: "vc-l" }, tt("vc.voice")),
      e.voice,
      ...rows,
      h("span", {}),
      h("div", { class: "vc-row" }, h("label", { class: "vc-check", title: tt("vc.live.monT") }, e.mon, h("span", {}, tt("vc.live.mon"))), e.monDev, ranges.monitorVolume, vals.monitorVolume),
      h("label", { class: "vc-l", title: tt("vc.live.hkT") }, tt("vc.live.hk")),
      h("div", { class: "vc-row" }, e.hk, h("button", { class: "btn btn-sm", onclick: () => void setCombo("") }, tt("vc.live.hkClear"))),
    ),
    h(
      "div",
      { class: "vc-live-meters" },
      h("span", { class: "vc-l" }, tt("vc.live.in")),
      h("div", { class: "vc-meter" }, e.inBar),
      h("span", { class: "vc-l" }, tt("vc.live.out")),
      h("div", { class: "vc-meter" }, e.outBar),
    ),
    e.stats,
    e.st,
  );
  E.onVoices(sync);
  void onEvent<Meter>("voice-live", (m) => ((meter = m), sync(false)));
  void setHotkey(normCombo(opts.hotkey), false);
  void refresh();
  return e.card;
}

async function setCombo(c: string) {
  opts.hotkey = c;
  save();
  await setHotkey(c, true);
  sync();
}

/** The microphones, speakers and the effect's state again (on showing the tab). */
export async function refresh() {
  if (!el) return;
  [mics, speakers] = await Promise.all([api.micfxMics().catch(() => []), api.captureDevices().then((d) => d.speakers).catch(() => [])]);
  await effectState();
  await liveState();
  sync();
}

/** Puts the effect on the chosen microphone (and off the others, as the Player does): asks for the administrator. */
async function putEffect() {
  const id = opts.mic || mics[0]?.id;
  if (!id || busy) return;
  busy = true;
  sync();
  try {
    // turning it on again also puts in this version's effect
    await api.micfxSet(id, true);
    for (const o of fx?.on ?? []) if (o !== id) await api.micfxSet(o, false);
    opts.mic = id;
    save();
  } catch (e) {
    const s = String(e);
    toast(s === "cancelled" ? tt("mp.mic.cancelled") : tt("mp.mic.failed", { e: s }), "error");
  } finally {
    busy = false;
    await refresh();
  }
}

const pct = (db: number) => `${Math.max(0, Math.min(100, ((db + 60) / 60) * 100))}%`;

/** `lists`: the pickers too (not on each meter update, so an open list stays open) */
function sync(lists = true) {
  if (!el) return;
  const e = el;
  const on = isOn();
  // the effect
  const state = !fx?.supported ? "unsupported" : !fx.on.length ? "noEffect" : fx.outdated || fx.version === 1 ? "effectOld" : "ok";
  if (!opts.mic || !mics.some((m) => m.id === opts.mic)) opts.mic = fx?.on[0] ?? mics.find((m) => m.on)?.id ?? mics[0]?.id ?? "";
  if (lists) e.mic.replaceChildren(...(mics.length ? mics.map((m) => h("option", { value: m.id, selected: m.id === opts.mic }, m.name)) : [h("option", { value: "" }, tt("mp.mic.none"))]));
  e.mic.disabled = busy || !mics.length;
  e.fx.hidden = state === "ok";
  e.fx.replaceChildren(e.fxNote, ...(state === "unsupported" ? [] : [e.fxBtn]));
  e.fxNote.textContent = tt(`vc.live.fx.${state}`);
  e.fxBtn.textContent = tt(state === "effectOld" ? "vc.live.fx.update" : "vc.live.fx.put");
  e.fxBtn.disabled = busy || !mics.length;
  // the voices
  const vs = E.list();
  if (!vs.some((v) => v.id === opts.voice)) opts.voice = vs[0]?.id ?? "";
  if (lists) e.voice.replaceChildren(...(vs.length ? vs.map((v) => h("option", { value: v.id, selected: v.id === opts.voice }, v.name)) : [h("option", { value: "" }, tt("vc.file.noVoices"))]));
  for (const s of [...SLIDERS.map((x) => x.key), "monitorVolume" as const]) {
    if (document.activeElement !== e.ranges[s]) e.ranges[s].value = String(opts[s]);
    e.vals[s].textContent = show(s, Number(e.ranges[s].value));
  }
  // an instant clone speaks at its reference's own pitch: Seed-VC has no semitone shift
  const instant = E.byId(opts.voice)?.kind === "instant";
  e.ranges.pitch.disabled = instant;
  e.ranges.pitch.title = instant ? tt("vc.instantPitch") : "";
  if (instant) e.vals.pitch.textContent = "—";
  e.mon.checked = opts.monitor;
  if (lists) e.monDev.replaceChildren(h("option", { value: "" }, tt("vc.live.monDefault")), ...speakers.map((d) => h("option", { value: d.id, selected: d.id === opts.monitorDevice }, d.name)));
  e.monDev.disabled = e.ranges.monitorVolume.disabled = !opts.monitor;
  e.hk.value = opts.hotkey ? comboLabel(opts.hotkey) : "";
  // the switch
  e.sw.classList.toggle("on", on);
  e.sw.setAttribute("aria-checked", String(on));
  e.sw.disabled = busy || meter.state === "starting" || (!on && (state !== "ok" || !opts.voice));
  e.swText.textContent = tt(on ? "vc.live.on" : "vc.live.off");
  // meters
  e.inBar.style.width = on ? pct(meter.inDb) : "0%";
  e.outBar.style.width = on ? pct(meter.outDb) : "0%";
  e.stats.hidden = meter.state !== "on";
  e.stats.textContent = tt("vc.live.stats", { lat: Math.round(meter.latencyMs), ms: Math.round(meter.ms), load: Math.round(meter.load * 100), dev: meter.device === "cpu" ? tt("vc.live.cpu") : tt("vc.live.gpu") });
  e.stats.classList.toggle("bad", meter.late || meter.load > 0.9);
  e.st.className = meter.state === "error" || meter.late ? "vc-st bad" : "vc-st";
  e.st.textContent =
    meter.state === "starting"
      ? tt("vc.live.st.starting")
      : meter.state === "waiting"
        ? tt("vc.live.st.waiting")
        : meter.state === "error"
          ? liveErr(meter.error)
          : meter.state === "on" && meter.late
            ? tt("vc.live.st.late")
            : meter.state === "on" && meter.monitorError
              ? tt("vc.live.st.monErr")
              : meter.state === "on"
                ? tt("vc.live.st.on")
                : "";
}
