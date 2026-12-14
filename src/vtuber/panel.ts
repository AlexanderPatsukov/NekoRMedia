// The VTUBER tab: the avatar's picture, the camera with what the trackers see, and the settings (model, camera,
// microphone, smoothing, low light, framing, background, output size). "Use in the Record tab" adds the avatar as a
// source there (transparent background, its pixels sent while recording).
import { open } from "@tauri-apps/plugin-dialog";
import { fileUrl, isTauri } from "../backend";
import { t, type I18nKey } from "../i18n";
import { askName, field, h, icon, scrub, select, showMenu, toast } from "../ui";
import { vtEngine, type Engine, type VtSettings } from "./engine";
import { EMOS } from "./solve";
import { EMOTES } from "./acts";
import { BUILTIN_PROPS, PROP_BONES, newProp, type PropBone, type PropSpec } from "./props";
import { loadPresets, presetOf, putPreset, savePresets, withPreset, type VtPreset } from "./presets";
import { lipCheckDialog } from "./lipcheck";
import { calibrateDialog } from "./calibrate";
import { POSE_FULL, drawOverlay, haveModels, listDevices, modelsDialog, modelsReady, type BodyModel } from "./tracker";
import { wholeModel } from "./wholebody";

let root: HTMLElement | null = null;
let shown = false;
let E: Engine | null = null;
let viewEl: HTMLElement;
let camCanvas: HTMLCanvasElement;
let statusEl: HTMLElement;
let modelEl: HTMLElement;
let dressEl: HTMLElement;
let dressSec: HTMLElement;
let meters: Record<string, HTMLElement> = {};
let camBtn: HTMLButtonElement;
let side: HTMLElement;
let busy = false;

export function vtuberActive() {
  return shown;
}

const tt = (k: string, p?: Record<string, string | number>) => t(k as I18nKey, p);

function chk(label: string, v: boolean, set: (v: boolean) => void, tip?: string): HTMLElement {
  return h("label", { class: "cap-chk", title: tip }, h("input", { type: "checkbox", class: "chk", checked: v, onchange: (e: Event) => set((e.target as HTMLInputElement).checked) }), label);
}

function setS<K extends keyof VtSettings>(k: K, v: VtSettings[K]) {
  const e = vtEngine();
  e.s[k] = v;
  e.apply();
  e.save();
}

function section(title: string, ...kids: (HTMLElement | null)[]): HTMLElement {
  return h("section", { class: "vt-sec" }, h("h3", {}, title), ...kids.filter((x): x is HTMLElement => !!x));
}

function meter(key: string, label: string): HTMLElement {
  const bar = h("i", {});
  meters[key] = bar;
  return h("div", { class: "vt-meter" }, h("span", {}, label), h("b", {}, bar));
}

// ------------------------------------------------------------ models

/** Pictures that may come with an FBX model (its textures). */
const PIC = /\.(png|jpe?g|bmp|tga|webp)$/i;

/** A file chosen or dropped: its name, its path (Tauri; "" in a browser), its bytes and a URL to it. */
interface Chosen {
  name: string;
  path: string;
  read: () => Promise<Uint8Array>;
  url: () => string;
}

/** Files chosen together: several PNG layers (a 2D model), or a model file (an FBX with its pictures beside it). */
async function loadChosen(list: Chosen[]) {
  const e = vtEngine();
  const model = list.find((x) => !PIC.test(x.name));
  if (!model && list.length > 1 && list.every((x) => /\.png$/i.test(x.name))) {
    const files = await Promise.all(list.map(async (x) => ({ name: x.name, bytes: await x.read() })));
    await e.loadPngs(files, list[0].name.replace(/\.png$/i, ""));
    return;
  }
  const m = model ?? list[0];
  const pics = /\.fbx$/i.test(m.name) ? list.filter((x) => x !== m && PIC.test(x.name)).map((x) => ({ name: x.name, url: x.url() })) : [];
  try {
    await e.loadFile(await m.read(), m.path || m.name, m.path, pics);
  } finally {
    for (const p of pics) if (p.url.startsWith("blob:")) URL.revokeObjectURL(p.url);
  }
}

const MODEL_EXT = ["vrm", "glb", "gltf", "fbx", "psd", "png", "jpg", "jpeg"];

/** A file on disk (Tauri). */
const onDisk = (path: string): Chosen => ({
  name: path.replace(/^.*[\\/]/, ""),
  path,
  read: async () => new Uint8Array(await (await fetch(fileUrl(path))).arrayBuffer()),
  url: () => fileUrl(path),
});

async function pickModel() {
  try {
    let list: Chosen[];
    if (isTauri()) {
      const p = await open({ multiple: true, filters: [{ name: tt("vt.models"), extensions: MODEL_EXT }] });
      list = ((Array.isArray(p) ? p : p ? [p] : []) as string[]).map(onDisk);
    } else {
      const inp = h("input", { type: "file", accept: MODEL_EXT.map((x) => "." + x).join(","), multiple: true }) as HTMLInputElement;
      const files = await new Promise<File[]>((res) => {
        inp.onchange = () => res([...(inp.files ?? [])]);
        inp.click();
      });
      list = files.map((f) => ({ name: f.name, path: "", read: async () => new Uint8Array(await f.arrayBuffer()), url: () => URL.createObjectURL(f) }));
    }
    if (!list.length) return;
    busy = true;
    renderModel(tt("vt.loading"));
    await loadChosen(list);
  } catch (err) {
    toast(`${tt("vt.loadFailed")}: ${String(err)}`, "error");
  } finally {
    busy = false;
    renderModel();
  }
}

/** Model files dropped on the tab (Tauri gives their paths); an FBX may come with its pictures. */
export async function vtuberDrop(paths: string[]) {
  const list = paths.filter((x) => /\.(vrm|glb|gltf|fbx|psd|psb|png|jpe?g|bmp|tga|webp)$/i.test(x));
  if (!list.length) return;
  busy = true;
  renderModel(tt("vt.loading"));
  try {
    await loadChosen(list.map(onDisk));
  } catch (err) {
    toast(`${tt("vt.loadFailed")}: ${String(err)}`, "error");
  } finally {
    busy = false;
    renderModel();
  }
}

async function builtin(which: "nekobot" | "neko") {
  busy = true;
  renderModel(tt("vt.loading"));
  try {
    await vtEngine().loadBuiltin(which);
  } catch (err) {
    toast(String(err), "error");
  } finally {
    busy = false;
    renderModel();
  }
}

/** The last model again (a file by its path, or a built-in one). */
async function restoreModel() {
  const e = vtEngine();
  const ref = e.s.model;
  try {
    if (ref === "builtin:neko") return await e.loadBuiltin("neko");
    if (ref && !ref.startsWith("builtin:") && isTauri()) {
      const res = await fetch(fileUrl(ref));
      if (res.ok) return await e.loadFile(new Uint8Array(await res.arrayBuffer()), ref, ref);
    }
  } catch {
    /* gone or broken: the built-in one */
  }
  await e.loadBuiltin("nekobot");
}

function renderModel(msg = "") {
  const e = vtEngine();
  const a = e.avatar;
  const info = msg
    ? msg
    : a
      ? `${a.dress ? "FBX" : a.kind === "vrm" ? "VRM" : "glTF"} · ${tt("vt.bones", { n: a.driver.found.length })}${a.perfectSync ? ` · ${tt("vt.perfectSync")}` : ""}`
      : e.puppet
        ? `2D · ${tt("vt.layers", { n: e.puppet.p.layers.length })}`
        : "";
  const springs = a && a.springs ? ` · ${tt("vt.springs", { n: a.springs })}` : "";
  modelEl.replaceChildren(h("div", { class: "vt-model-name" }, icon(a ? "box" : e.puppet ? "layers" : "subject", 14), e.modelName || "—"), h("div", { class: "keys-note" }, info + (msg ? "" : springs)));
  renderDress();
  if (propsEl) renderProps();
}

/** An FBX's materials: a picture and a colour for each (what it found by itself marked). */
function renderDress() {
  const e = vtEngine();
  const d = e.avatar?.dress;
  dressSec.hidden = !d;
  if (!d) return void dressEl.replaceChildren();
  const rows = d.parts.map((pt, i) => {
    const mark = (p: number, l: string): [string, string] => [String(p), p === pt.auto ? `${l} · ${tt("vt.autoMark")}` : l];
    const opts = [mark(-1, tt("vt.noPicture")), ...(pt.own ? [mark(-2, tt("vt.ownPicture"))] : []), ...d.pics.map((n, p) => mark(p, n))];
    const pic = select(opts, String(d.picOf(i)), (v) => {
      d.setPic(i, Number(v));
      e.saveDress();
    });
    const col = h("input", {
      type: "color",
      value: d.colorOf(i),
      class: "vt-color",
      oninput: (ev: Event) => {
        d.setColor(i, (ev.target as HTMLInputElement).value);
        e.saveDress();
      },
    });
    return h("div", { class: "vt-dress-row" }, h("span", { class: "vt-dress-name", title: pt.name }, pt.name), pic, col);
  });
  const reset = h("button", {
    class: "btn",
    title: tt("vt.resetDressTip"),
    onclick: () => {
      d.parts.forEach((pt, i) => {
        d.setPic(i, pt.auto);
        d.setColor(i, pt.color0);
      });
      e.saveDress();
      renderDress();
    },
  }, icon("undo", 14), tt("vt.resetDress"));
  dressEl.replaceChildren(h("div", { class: "vt-dress" }, ...rows), h("div", { class: "vt-row" }, reset), h("div", { class: "keys-note" }, tt("vt.materialsHint")));
}

// ------------------------------------------------------------ camera

async function toggleCamera() {
  const e = vtEngine();
  if (e.tracker.active) {
    e.tracker.stop();
    renderStatus();
    camBtn.replaceChildren(icon("videoCam", 14), tt("vt.camStart"));
    return;
  }
  if (!(await modelsReady()) && !(await modelsDialog())) return;
  camBtn.disabled = true;
  statusEl.textContent = tt("vt.starting");
  try {
    await e.tracker.start(e.s.camera);
    camBtn.replaceChildren(icon("x", 14), tt("vt.camStop"));
    // the device names show only once the camera was allowed
    void fillDevices();
  } catch (err) {
    const name = (err as { name?: string })?.name;
    toast(name === "NotAllowedError" ? tt("vt.camDenied") : name === "NotReadableError" ? tt("vt.camBusy") : `${tt("vt.camFailed")}: ${String(err)}`, "error");
  } finally {
    camBtn.disabled = false;
    renderStatus();
  }
}

/** The body's model: the bigger one is downloaded (after asking) when chosen; the tracker reloads with it. */
function bodyModelField(): HTMLElement {
  const e = vtEngine();
  const sel = select(
    [
      ["lite", tt("vt.bodyLite")],
      ["full", tt("vt.bodyFull")],
      ["rtmw-m", tt("vt.bodyRtmwM")],
      ["rtmw-x", tt("vt.bodyRtmwX")],
      ["vitpose-s", tt("vt.bodyVitS")],
    ],
    e.s.bodyModel,
    async (v) => {
      const want = (["full", "rtmw-m", "rtmw-x", "vitpose-s"].includes(v) ? v : "lite") as BodyModel;
      const wm = wholeModel(want);
      const file = want === "full" ? POSE_FULL : wm;
      const text = want === "full" ? tt("vt.bodyFullText") : tt("vt.bodyWholeText", { name: wm?.name ?? want, mb: ((wm?.size ?? 0) / 1048576).toFixed(0) });
      if (file && !(await haveModels([file])) && !(await modelsDialog([file], text))) {
        sel.value = e.s.bodyModel;
        return;
      }
      setS("bodyModel", want);
      if (e.tracker.poseModel && e.tracker.poseModel !== want) {
        statusEl.textContent = tt("vt.starting");
        try {
          await e.tracker.reload(e.s.camera);
        } catch (err) {
          toast(`${tt("vt.camFailed")}: ${String(err)}`, "error");
        }
        renderStatus();
      }
    },
  );
  sel.title = tt("vt.bodyModelTip");
  return field(tt("vt.bodyModel"), sel);
}

async function toggleMic(on: boolean) {
  const e = vtEngine();
  if (!on) return e.mic.stop();
  try {
    await e.mic.start(e.s.mic);
  } catch (err) {
    toast(`${tt("vt.micFailed")}: ${String(err)}`, "error");
  }
}

let camSel: HTMLSelectElement | null = null;
let micSel: HTMLSelectElement | null = null;
async function fillDevices() {
  const e = vtEngine();
  const cams = await listDevices("videoinput");
  const mics = await listDevices("audioinput");
  const fill = (sel: HTMLSelectElement | null, list: { deviceId: string; label: string }[], v: string) => {
    if (!sel) return;
    sel.replaceChildren(h("option", { value: "" }, tt("vt.default")), ...list.filter((d) => d.deviceId && d.deviceId !== "default").map((d) => h("option", { value: d.deviceId }, d.label)));
    sel.value = list.some((d) => d.deviceId === v) ? v : "";
  };
  fill(camSel, cams, e.s.camera);
  fill(micSel, mics, e.s.mic);
}

function renderStatus() {
  const e = vtEngine();
  const tr = e.tracker;
  statusEl.textContent = tr.active
    ? `${tt("vt.tracking")} · ${tr.fps.toFixed(0)} fps · ${tr.ms.toFixed(0)} ms · ${tr.delegate || "…"}${tr.enhancer.gain > 1.15 ? ` · ${tt("vt.boost", { x: tr.enhancer.gain.toFixed(1) })}` : ""}${tr.enhancer.backlit ? ` · ${tt("vt.backlit")}` : ""}${tr.crop ? ` · ${tt("vt.closeUp")}` : ""}${tr.handsOn === "worker" ? ` · ${tt("vt.inWorker")}` : ""}${tr.poseModel === "full" ? ` · ${tt("vt.bodyFullOn")}` : ""}${tr.bodyOn ? ` · ${wholeModel(tr.poseModel)?.name ?? tr.poseModel} ${tr.bodyOn} ${tr.bodyMs.toFixed(0)} ms` : ""} · ${tt("vt.drawMs", { ms: e.drawMs.toFixed(1) })}`
    : tt("vt.camOff");
}

// ------------------------------------------------------------ the record tab

function useInRecord() {
  const e = vtEngine();
  document.dispatchEvent(new CustomEvent("nv:addAvatar", { detail: { width: e.s.width, height: e.s.height } }));
  document.dispatchEvent(new CustomEvent("nv:showWs", { detail: "capture" }));
}

// ------------------------------------------------------------ building

/** The expressions held by a click (or keys 1–5 on this tab, 0 lets go); lit while held, whatever held it. */
function emoRow(): HTMLElement {
  const e = vtEngine();
  const btns = EMOS.map((m, i) =>
    h("button", { class: "btn btn-sm", "data-emo": m, title: `${tt(`vt.emo.${m}`)} (${i + 1})`, "aria-pressed": "false", onclick: () => e.emotion(m) }, tt(`vt.emo.${m}`)),
  ) as HTMLButtonElement[];
  const paint = () => {
    for (const b of btns) {
      const on = e.solver.held === b.dataset.emo;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", String(on));
    }
  };
  e.onEmotion = paint;
  paint();
  return h("div", { class: "vt-row vt-emo", title: tt("vt.emoHoldTip") }, ...btns);
}

/** The emotes, played by a click (or a global hotkey). */
function emoteRow(): HTMLElement {
  const e = vtEngine();
  return h("div", { class: "vt-row vt-emo", title: tt("vt.emotesTip") }, ...EMOTES.map((x) => h("button", { class: "btn btn-sm", onclick: () => e.play(x) }, tt(`vt.emote.${x}`))));
}

// ------------------------------------------------------------ things worn

let propsEl: HTMLElement;
const openProp = new Set<string>();
const PROP_EXT = ["glb", "gltf", "png", "jpg", "jpeg", "webp"];

const propName = (p: PropSpec) => (p.src.startsWith("builtin:") ? tt(`vt.prop.${p.src.slice(8)}`) : p.src.replace(/^.*[\\/]/, ""));

function editProp(id: string, patch: Partial<PropSpec>) {
  setS(
    "props",
    vtEngine().s.props.map((p) => (p.id === id ? { ...p, ...patch } : p)),
  );
}

function renderProps() {
  const e = vtEngine();
  const rows = e.s.props.map((p) => {
    const more = openProp.has(p.id);
    const sc = (k: "x" | "y" | "z" | "turn" | "tilt" | "scale", step: number, dec: number, min: number, max: number, unit = "") =>
      field(tt(`vt.prop_${k}`), scrub({ value: p[k], step, decimals: dec, min, max, unit, onInput: (v) => editProp(p.id, { [k]: v }) }));
    return h(
      "div",
      { class: "vt-prop" },
      h(
        "div",
        { class: "vt-row" },
        h("input", { type: "checkbox", class: "chk", checked: p.on, title: tt("vt.propOn"), onchange: (ev: Event) => editProp(p.id, { on: (ev.target as HTMLInputElement).checked }) }),
        h("span", { class: "vt-prop-name", title: p.src }, propName(p)),
        select(
          PROP_BONES.map((b) => [b, tt(`vt.bone.${b}`)]),
          p.bone,
          (v) => editProp(p.id, { bone: v as PropBone }),
        ),
        h(
          "button",
          {
            class: `btn btn-sm${more ? " on" : ""}`,
            title: tt("vt.propMore"),
            "aria-expanded": String(more),
            onclick: () => {
              if (more) openProp.delete(p.id);
              else openProp.add(p.id);
              renderProps();
            },
          },
          icon("sliders", 14),
        ),
        h(
          "button",
          {
            class: "btn btn-sm",
            title: tt("vt.propRemove"),
            onclick: () => {
              openProp.delete(p.id);
              setS(
                "props",
                e.s.props.filter((q) => q.id !== p.id),
              );
              renderProps();
            },
          },
          icon("trash", 14),
        ),
      ),
      more
        ? h(
            "div",
            { class: "vt-prop-more" },
            sc("x", 0.01, 2, -5, 5),
            sc("y", 0.01, 2, -5, 5),
            sc("z", 0.01, 2, -5, 5),
            sc("turn", 1, 0, -180, 180, "°"),
            sc("tilt", 1, 0, -180, 180, "°"),
            sc("scale", 0.01, 2, 0.05, 10),
            p.src.startsWith("builtin:")
              ? field(tt("vt.propColor"), h("input", { type: "color", class: "vt-color", value: p.color, onchange: (ev: Event) => editProp(p.id, { color: (ev.target as HTMLInputElement).value }) }))
              : null,
          )
        : null,
    );
  });
  const note = e.puppet ? tt("vt.props2d") : rows.length ? "" : tt("vt.propsNone");
  propsEl.replaceChildren(...rows, ...(note ? [h("div", { class: "keys-note" }, note)] : []));
}

function addProp(src: string) {
  const e = vtEngine();
  if (e.s.props.length >= 16) return toast(tt("vt.propsMax"), "error");
  const p = newProp(src);
  openProp.add(p.id);
  setS("props", [...e.s.props, p]);
  renderProps();
}

async function addPropFile() {
  const e = vtEngine();
  try {
    if (isTauri()) {
      const p = await open({ multiple: false, filters: [{ name: tt("vt.propFiles"), extensions: PROP_EXT }] });
      if (typeof p === "string") addProp(p);
      return;
    }
    const inp = h("input", { type: "file", accept: PROP_EXT.map((x) => "." + x).join(",") }) as HTMLInputElement;
    const f = await new Promise<File | undefined>((res) => {
      inp.onchange = () => res(inp.files?.[0]);
      inp.click();
    });
    if (!f) return;
    // a browser has no path to read it by later: its bytes kept for this run
    e.addPropBytes(f.name, new Uint8Array(await f.arrayBuffer()));
    addProp(f.name);
  } catch (err) {
    toast(`${tt("vt.loadFailed")}: ${String(err)}`, "error");
  }
}

function propsSection(): HTMLElement {
  propsEl = h("div", { class: "vt-props" });
  renderProps();
  const kind = select(
    BUILTIN_PROPS.map((k) => [k, tt(`vt.prop.${k}`)]),
    BUILTIN_PROPS[0],
    () => {},
  );
  return section(
    tt("vt.props"),
    propsEl,
    h(
      "div",
      { class: "vt-row" },
      kind,
      h("button", { class: "btn", onclick: () => addProp(`builtin:${kind.value}`) }, icon("plus", 14), tt("vt.propAdd")),
      h("button", { class: "btn", title: tt("vt.propFileTip"), onclick: () => void addPropFile() }, icon("open", 14), tt("vt.propFile")),
    ),
    h("div", { class: "keys-note" }, tt("vt.propsHint")),
  );
}

// ------------------------------------------------------------ presets

let presetsEl: HTMLElement;

function renderPresets() {
  const list = loadPresets();
  const e = vtEngine();
  const btns = list.map((p) =>
    h(
      "button",
      {
        class: "btn btn-sm",
        title: tt("vt.presetTip"),
        onclick: () => void usePreset(p),
        oncontextmenu: (ev: MouseEvent) => {
          ev.preventDefault();
          showMenu(ev.clientX, ev.clientY, [
            { label: tt("vt.presetOverwrite"), run: () => (savePresets(putPreset(loadPresets(), presetOf(p.name, e.s))), renderPresets(), toast(tt("vt.presetSaved", { name: p.name }))) },
            { label: tt("vt.presetDelete"), run: () => (savePresets(loadPresets().filter((x) => x.name !== p.name)), renderPresets()) },
          ]);
        },
      },
      p.name,
    ),
  );
  presetsEl.replaceChildren(
    list.length ? h("div", { class: "vt-row vt-presets" }, ...btns) : h("div", { class: "keys-note" }, tt("vt.presetsNone")),
    h(
      "div",
      { class: "vt-row" },
      h(
        "button",
        {
          class: "btn",
          onclick: async () => {
            const name = await askName(tt("vt.presetName"), tt("vt.presetDefault", { n: list.length + 1 }), tt("vt.presetSave"), tt("dlg.cancel"));
            if (!name) return;
            savePresets(putPreset(loadPresets(), presetOf(name, vtEngine().s)));
            renderPresets();
            toast(tt("vt.presetSaved", { name }));
          },
        },
        icon("save", 14),
        tt("vt.presetSaveAs"),
      ),
    ),
    h("div", { class: "keys-note" }, tt("vt.presetsHint")),
  );
}

/** Puts a preset on: its settings, its model (loaded when another), the panel built again. */
async function usePreset(p: VtPreset) {
  if (busy) return;
  const e = vtEngine();
  const was = { ...e.s };
  Object.assign(e.s, withPreset(e.s, p));
  e.apply();
  e.save();
  busy = true;
  try {
    if (e.s.model !== was.model) {
      renderModel(tt("vt.loading"));
      await restoreModel();
    }
    if (e.tracker.active && e.s.bodyModel !== was.bodyModel) await e.tracker.reload(e.s.camera);
  } catch (err) {
    toast(String(err), "error");
  } finally {
    busy = false;
  }
  rebuildSide();
  toast(tt("vt.presetOn", { name: p.name }));
}

/** The side panel built again from the settings (after a preset). */
function rebuildSide() {
  const top = side.scrollTop;
  side.replaceChildren(buildSide());
  side.scrollTop = top;
  renderModel();
  renderStatus();
  void fillDevices();
}

// ------------------------------------------------------------ chat

let chatStateEl: HTMLElement;
let chatLastEl: HTMLElement;

function paintChat() {
  const st = vtEngine().chat.state;
  chatStateEl.textContent = tt(`vt.chat_${st}`);
  chatStateEl.dataset.state = st;
}

function chatSection(): HTMLElement {
  const e = vtEngine();
  chatStateEl = h("span", { class: "vt-chat-state" });
  chatLastEl = h("div", { class: "keys-note vt-chat-last" });
  e.onChat = paintChat;
  paintChat();
  const inp = h("input", {
    class: "inp",
    value: e.s.chatChannel,
    placeholder: tt("vt.chatChannelPh"),
    spellcheck: false,
    onchange: (ev: Event) => setS("chatChannel", (ev.target as HTMLInputElement).value.trim().slice(0, 64)),
  }) as HTMLInputElement;
  return section(
    tt("vt.chat"),
    h("div", { class: "vt-row" }, chk(tt("vt.chatOn"), e.s.chatOn, (v) => setS("chatOn", v), tt("vt.chatOnTip")), chatStateEl),
    field(tt("vt.chatChannel"), inp),
    chatLastEl,
    h("div", { class: "keys-note" }, tt("vt.chatHint")),
  );
}

/** Something to tell: a lighter tracking step, a chat act, a thing that would not load. */
function notice(what: "perf" | "chat", detail: string) {
  if (what === "chat") {
    if (chatLastEl) chatLastEl.textContent = detail;
    return;
  }
  if (detail === "body" || detail === "crop") {
    toast(tt(detail === "body" ? "vt.perfBody" : "vt.perfCrop"));
    if (shown) rebuildSide();
  } else toast(detail, "error");
}

/** Turns the microphone on (the panel's checkbox with it); whether it could. */
async function micOn(): Promise<boolean> {
  await toggleMic(true);
  if (micBox) micBox.checked = vtEngine().mic.running;
  return vtEngine().mic.running;
}
let micBox: HTMLInputElement | null = null;

function buildSide(): HTMLElement {
  const e = vtEngine();
  const s = e.s;
  camSel = select([["", tt("vt.default")]], s.camera, (v) => {
    setS("camera", v);
    if (e.tracker.active) {
      e.tracker.stop();
      void toggleCamera();
    }
  });
  micSel = select([["", tt("vt.default")]], s.mic, (v) => {
    setS("mic", v);
    if (e.mic.running) void toggleMic(true);
  });
  camBtn = h("button", { class: "btn primary", onclick: () => void toggleCamera() }, icon("videoCam", 14), tt("vt.camStart")) as HTMLButtonElement;
  statusEl = h("div", { class: "keys-note vt-status" }, tt("vt.camOff"));
  modelEl = h("div", { class: "vt-model" });
  const sc = (v: number, step: number, decimals: number, min: number, max: number, set: (v: number) => void, unit = "") => scrub({ value: v, step, decimals, min, max, unit, onInput: set });
  const sizes: [string, string][] = ["1280x720", "1920x1080", "720x720", "1080x1080", "720x1280", "1080x1920", "640x360"].map((x) => [x, x.replace("x", "×")]);
  const sizeNow = `${s.width}x${s.height}`;
  if (!sizes.some(([v]) => v === sizeNow)) sizes.push([sizeNow, sizeNow.replace("x", "×")]);
  const color = h("input", { type: "color", value: s.bgColor, class: "vt-color", oninput: (ev: Event) => setS("bgColor", (ev.target as HTMLInputElement).value) }) as HTMLInputElement;
  const micChk = chk(tt("vt.micOn"), e.mic.running, (v) => void toggleMic(v));
  micBox = micChk.querySelector("input");
  if (e.tracker.active) camBtn.replaceChildren(icon("x", 14), tt("vt.camStop"));
  presetsEl = h("div", {});
  renderPresets();
  return h(
    "aside",
    { class: "vt-side" },
    section(tt("vt.presets"), presetsEl),
    section(
      tt("vt.model"),
      modelEl,
      h(
        "div",
        { class: "vt-row" },
        h("button", { class: "btn", onclick: () => void pickModel() }, icon("open", 14), tt("vt.openModel")),
        h("button", { class: "btn", title: tt("vt.nekobotTip"), onclick: () => void builtin("nekobot") }, icon("box", 14), "NekoBot 3D"),
        h("button", { class: "btn", title: tt("vt.nekoTip"), onclick: () => void builtin("neko") }, icon("layers", 14), "Neko 2D"),
      ),
      h("div", { class: "keys-note" }, tt("vt.modelHint")),
    ),
    (dressSec = section(tt("vt.materials"), (dressEl = h("div", {})))),
    section(
      tt("vt.camera"),
      field(tt("vt.device"), camSel),
      h(
        "div",
        { class: "vt-row" },
        camBtn,
        h("button", { class: "btn", title: tt("vt.calibrateTip"), onclick: () => e.solver.calibrate() }, icon("target", 14), tt("vt.calibrate")),
        h("button", { class: "btn", title: tt("vt.calGuidedTip"), onclick: () => calibrateDialog(e) }, tt("vt.calGuided")),
      ),
      statusEl,
      chk(tt("vt.mirror"), s.mirror, (v) => setS("mirror", v)),
      chk(tt("vt.hands"), s.hands, (v) => setS("hands", v)),
      chk(tt("vt.fingers"), s.fingers, (v) => setS("fingers", v)),
      chk(tt("vt.body"), s.body, (v) => setS("body", v)),
      bodyModelField(),
      field(tt("vt.smooth"), sc(s.smooth * 100, 1, 0, 0, 100, (v) => setS("smooth", v / 100), "%")),
      field(
        tt("vt.lowLight"),
        select(
          [
            ["off", tt("vt.llOff")],
            ["auto", tt("vt.llAuto")],
            ["strong", tt("vt.llStrong")],
          ],
          s.enhance,
          (v) => setS("enhance", v as VtSettings["enhance"]),
        ),
      ),
      chk(tt("vt.exposure"), s.exposure, (v) => setS("exposure", v)),
      chk(tt("vt.faceCrop"), s.faceCrop, (v) => setS("faceCrop", v), tt("vt.faceCropTip")),
      chk(tt("vt.overlay"), s.overlay, (v) => setS("overlay", v)),
      chk(tt("vt.autoPerf"), s.autoPerf, (v) => setS("autoPerf", v), tt("vt.autoPerfTip")),
    ),
    section(
      tt("vt.face"),
      field(
        tt("vt.mouthSrc"),
        select(
          [
            ["auto", tt("vt.mAuto")],
            ["camera", tt("vt.mCamera")],
            ["mic", tt("vt.mMic")],
          ],
          s.mouth,
          (v) => setS("mouth", v as VtSettings["mouth"]),
        ),
      ),
      field(tt("vt.mic"), micSel),
      h("div", { class: "vt-row" }, micChk, h("button", { class: "btn btn-sm", title: tt("vt.lipCheckTip"), onclick: () => lipCheckDialog(e, micOn, (floor, full) => (setS("micFloor", floor), setS("micFull", full))) }, icon("volume", 14), tt("vt.lipCheck"))),
      chk(tt("vt.linkEyes"), s.linkEyes, (v) => setS("linkEyes", v)),
      chk(tt("vt.emotions"), s.emotions, (v) => setS("emotions", v)),
      field(tt("vt.emoHold"), emoRow()),
      chk(tt("vt.gestures"), s.gestures, (v) => setS("gestures", v), tt("vt.gesturesTip")),
      field(tt("vt.emotes"), emoteRow()),
      field(
        tt("vt.away"),
        select(
          [
            ["off", tt("vt.awayOff")],
            ["calm", tt("vt.awayCalm")],
            ["sleep", tt("vt.awaySleep")],
          ],
          s.away,
          (v) => setS("away", v as VtSettings["away"]),
        ),
      ),
      h("div", { class: "vt-meters" }, meter("face", tt("vt.mFace")), meter("blinkL", tt("vt.mBlinkL")), meter("blinkR", tt("vt.mBlinkR")), meter("mouth", tt("vt.mMouth")), meter("handL", tt("vt.mHandL")), meter("handR", tt("vt.mHandR"))),
    ),
    section(
      tt("vt.view"),
      field(
        tt("vt.framing"),
        select(
          [
            ["head", tt("vt.fHead")],
            ["bust", tt("vt.fBust")],
            ["full", tt("vt.fFull")],
          ],
          s.framing,
          (v) => setS("framing", v as VtSettings["framing"]),
        ),
      ),
      field(tt("vt.zoom"), sc(s.zoom * 100, 1, 0, 20, 500, (v) => setS("zoom", v / 100), "%")),
      field(tt("vt.orbit"), sc((s.orbit * 180) / Math.PI, 1, 0, -180, 180, (v) => setS("orbit", (v * Math.PI) / 180), "°")),
      field(tt("vt.light"), sc(s.light * 100, 1, 0, 0, 300, (v) => setS("light", v / 100), "%")),
      field(tt("vt.motion2d"), sc(s.motion * 100, 1, 0, 0, 200, (v) => setS("motion", v / 100), "%")),
      chk(tt("vt.idle"), s.idle, (v) => setS("idle", v)),
      chk(tt("vt.hair"), s.hairPhysics, (v) => setS("hairPhysics", v)),
      field(
        tt("vt.background"),
        h(
          "div",
          { class: "vt-row" },
          select(
            [
              ["transparent", tt("vt.bgNone")],
              ["green", tt("vt.bgGreen")],
              ["color", tt("vt.bgColor")],
            ],
            s.background,
            (v) => setS("background", v as VtSettings["background"]),
          ),
          color,
        ),
      ),
      field(
        tt("vt.size"),
        select(sizes, sizeNow, (v) => {
          const [w, hh] = v.split("x").map(Number);
          setS("width", w);
          setS("height", hh);
        }),
      ),
    ),
    propsSection(),
    chatSection(),
    section(tt("vt.record"), h("button", { class: "btn primary", onclick: useInRecord }, icon("circle", 14), tt("vt.useInRecord")), h("div", { class: "keys-note" }, tt("vt.recordHint"))),
  );
}

function bindView(view: HTMLElement) {
  // drag: turn round the model (3D) or move it; wheel: zoom
  view.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0 && ev.button !== 1) return;
    const e = vtEngine();
    const x0 = ev.clientX,
      y0 = ev.clientY;
    const s0 = { orbit: e.s.orbit, panX: e.s.panX, panY: e.s.panY };
    const pan = ev.button === 1 || ev.shiftKey || !e.avatar;
    view.setPointerCapture(ev.pointerId);
    const r = view.getBoundingClientRect();
    const move = (m: PointerEvent) => {
      const dx = (m.clientX - x0) / r.width,
        dy = (m.clientY - y0) / r.height;
      if (pan) {
        e.s.panX = s0.panX + dx * 2;
        e.s.panY = s0.panY - dy * 2;
      } else e.s.orbit = Math.max(-Math.PI, Math.min(Math.PI, s0.orbit - dx * 3));
    };
    const up = () => {
      view.removeEventListener("pointermove", move);
      view.removeEventListener("pointerup", up);
      e.save();
    };
    view.addEventListener("pointermove", move);
    view.addEventListener("pointerup", up);
  });
  view.addEventListener(
    "wheel",
    (ev) => {
      ev.preventDefault();
      const e = vtEngine();
      e.s.zoom = Math.max(0.2, Math.min(5, e.s.zoom * Math.exp(-ev.deltaY * 0.0012)));
      e.save();
    },
    { passive: false },
  );
  view.addEventListener("dblclick", () => {
    const e = vtEngine();
    Object.assign(e.s, { orbit: 0, panX: 0, panY: 0, zoom: 1 });
    e.save();
  });
}

let statusTick = 0;
function onDraw() {
  const e = vtEngine();
  const st = e.state;
  const set = (k: string, v: number) => meters[k] && (meters[k].style.width = `${Math.round(Math.max(0, Math.min(1, v)) * 100)}%`);
  set("face", st.faceW);
  set("blinkL", st.blinkL);
  set("blinkR", st.blinkR);
  set("mouth", st.mouth.open);
  set("handL", st.handW.L);
  set("handR", st.handW.R);
  // the camera's picture (as the trackers see it) with their points
  const tr = e.tracker;
  if (tr.active && shown) {
    const src = tr.enhancer.canvas;
    if (src.width) {
      if (camCanvas.width !== src.width || camCanvas.height !== src.height) {
        camCanvas.width = src.width;
        camCanvas.height = src.height;
      }
      const c = camCanvas.getContext("2d")!;
      c.save();
      if (e.s.mirror) {
        c.translate(src.width, 0);
        c.scale(-1, 1);
      }
      c.drawImage(src, 0, 0);
      c.restore();
      if (e.s.overlay) {
        const vw = tr.video.videoWidth || 1,
          vh = tr.video.videoHeight || 1;
        const cut = tr.crop && { x: tr.crop.sx / vw, y: tr.crop.sy / vh, w: tr.crop.size / vw, h: tr.crop.size / vh };
        drawOverlay(c, tr.last, src.width, src.height, e.s.mirror, cut, e.solver.bodySeen.body);
      }
    }
  }
  camCanvas.hidden = !tr.active;
  if (++statusTick % 15 === 0) renderStatus();
}

export function buildVtuber(): HTMLElement {
  viewEl = h("div", { class: "vt-view" });
  camCanvas = h("canvas", { class: "vt-cam", hidden: true }) as HTMLCanvasElement;
  side = h("div", { class: "vt-side-wrap" });
  root = h("section", { class: "vt", hidden: true, "aria-label": tt("ws.vtuber") }, h("div", { class: "vt-stage" }, viewEl, camCanvas), side);
  bindView(viewEl);
  return root;
}

/** The engine with its panel and the last model (the Record tab may need it before this tab was ever opened). */
export function ensureVtuber(): Engine {
  // the tab is made only when it is first opened: another tab asking for the engine has it made, not shown
  if (!root) document.dispatchEvent(new CustomEvent("nv:needApp", { detail: "vtuber" }));
  if (!E) {
    E = vtEngine();
    E.onDraw = onDraw;
    E.onNotice = notice;
    E.readFile = async (p) => {
      const res = await fetch(fileUrl(p));
      if (!res.ok) throw new Error(`${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    };
    side.replaceChildren(buildSide());
    E.out.classList.add("vt-out");
    viewEl.replaceChildren(E.out);
    renderModel(tt("vt.loading"));
    void restoreModel().then(() => renderModel());
    void fillDevices();
  }
  return E;
}

export function showVtuber(v: boolean) {
  if (!root || shown === v) return;
  shown = v;
  root.hidden = !v;
  if (v) ensureVtuber().use("tab", true);
  else E?.use("tab", false);
}

/** Keys while the tab is shown: C calibrates, Space starts or stops the camera. */
export function vtuberKey(e: KeyboardEvent) {
  if (busy) return;
  if (e.key === "c" || e.key === "C" || e.key === "с" || e.key === "С") {
    vtEngine().solver.calibrate();
    e.preventDefault();
  } else if (e.key === " ") {
    void toggleCamera();
    e.preventDefault();
  } else if (/^Digit[0-5]$/.test(e.code) && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
    // 1–5 hold an expression (again lets it go), 0 lets go
    const n = Number(e.code.slice(5));
    vtEngine().emotion(n === 0 ? "neutral" : EMOS[n - 1]);
    e.preventDefault();
  }
}
