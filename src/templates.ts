// Templates: built-in YouTube titles, user templates (saved clip groups), project templates.
// User templates live in the app data folder (templates.json), so they follow the user across projects.
import { ANIMS } from "./anims";
import { api } from "./backend";
import { status } from "./dialogs";
import { getLang, t } from "./i18n";
import type { Clip, MediaItem, Project } from "./model";
import { clipEnd, defaultText, uid } from "./model";
import { activate, findFreeTrack, makeSolidClip, makeTextClip } from "./media";
import { S, commit, emit, on, selectedClips, snapshot } from "./store";
import { h, icon, iconButton, showMenu, toast } from "./ui";

export interface ClipTemplate {
  id: string;
  name: string;
  clips: Clip[];
  media: MediaItem[];
}
export interface ProjectTemplate {
  id: string;
  name: string;
  project: Project;
}
export interface ThumbLayout {
  id: string;
  name: string;
  doc: Project;
}
interface Store {
  clips: ClipTemplate[];
  projects: ProjectTemplate[];
  thumbs: ThumbLayout[];
}

let store: Store = { clips: [], projects: [], thumbs: [] };
let loaded = false;

export async function loadTemplates(): Promise<Store> {
  if (loaded || !status?.templatesPath) return store;
  try {
    const raw = JSON.parse(await api.readText(status.templatesPath));
    store = { clips: raw.clips ?? [], projects: raw.projects ?? [], thumbs: raw.thumbs ?? [] };
  } catch {}
  loaded = true;
  emit("status");
  return store;
}

async function persist() {
  if (!status?.templatesPath) return;
  await api.writeText(status.templatesPath, JSON.stringify(store, null, 1));
}

export const templateStore = () => store;

export async function addProjectTemplate(name: string, project: Project) {
  await loadTemplates();
  store.projects.push({ id: uid("pt"), name, project: JSON.parse(JSON.stringify(project)) });
  await persist();
  toast(t("tpl.saved", { name }));
}

export async function addThumbLayout(name: string, doc: Project) {
  await loadTemplates();
  store.thumbs.push({ id: uid("tt"), name, doc: JSON.parse(JSON.stringify(doc)) });
  await persist();
  toast(t("tpl.saved", { name }));
}

// ------------------------------------------------------------ built-in titles

const ru = () => getLang() === "ru";
const anim = (c: Clip, id: string) => ANIMS.find((a) => a.id === id)!.apply(c);

interface Builtin {
  id: string;
  label: string;
  labelRu: string;
  make(time: number): Clip[];
}

const BUILTIN: Builtin[] = [
  {
    id: "lowerThird",
    label: "Lower third (name + role)",
    labelRu: "Плашка: имя и подпись",
    make(time) {
      const W = S.project.seq.width,
        H = S.project.seq.height;
      const k = H / 2160;
      const name = makeTextClip(ru() ? "Имя Фамилия" : "Your Name", time);
      Object.assign(name.text!, { size: 120, weight: 800, align: "left", bgColor: "#111111", bgOpacity: 85, bgPad: 40, shadow: false });
      name.props.position = { v: [W * 0.06 + 600 * k, H * 0.78], anim: false, keys: [] };
      name.props.scale = { v: [100 * k], anim: false, keys: [] };
      const role = makeTextClip(ru() ? "Подпись, должность" : "Role, channel", time);
      Object.assign(role.text!, { size: 70, weight: 600, align: "left", color: "#111111", bgColor: "#2d8ceb", bgOpacity: 100, bgPad: 24, shadow: false });
      role.props.position = { v: [W * 0.06 + 420 * k, H * 0.87], anim: false, keys: [] };
      role.props.scale = { v: [100 * k], anim: false, keys: [] };
      for (const c of [name, role]) {
        anim(c, "slideIn_left");
        c.fadeOut = 0.3;
      }
      return [name, role];
    },
  },
  {
    id: "bigTitle",
    label: "Big title",
    labelRu: "Большой заголовок",
    make(time) {
      const H = S.project.seq.height;
      const c = makeTextClip(ru() ? "ЗАГОЛОВОК" : "BIG TITLE", time);
      Object.assign(c.text!, { size: 300, weight: 900, strokeWidth: 10, strokeColor: "#000000" });
      c.props.position = { v: [S.project.seq.width / 2, H / 2], anim: false, keys: [] };
      anim(c, "popIn");
      anim(c, "popOut");
      return [c];
    },
  },
  {
    id: "subscribe",
    label: "Subscribe button",
    labelRu: "Кнопка «Подписаться»",
    make(time) {
      const W = S.project.seq.width,
        H = S.project.seq.height;
      const c = makeTextClip(ru() ? "ПОДПИСАТЬСЯ" : "SUBSCRIBE", time);
      Object.assign(c.text!, { size: 110, weight: 800, color: "#ffffff", bgColor: "#e62117", bgOpacity: 100, bgPad: 44, shadow: true });
      c.props.position = { v: [W * 0.78, H * 0.82], anim: false, keys: [] };
      c.dur = 4;
      anim(c, "wiggle");
      anim(c, "popIn");
      anim(c, "popOut");
      return [c];
    },
  },
  {
    id: "likeSub",
    label: "Like & subscribe",
    labelRu: "Лайк и подписка",
    make(time) {
      const W = S.project.seq.width,
        H = S.project.seq.height;
      const c = makeTextClip(ru() ? "Ставь лайк и подписывайся!" : "Like & subscribe!", time);
      Object.assign(c.text!, { size: 96, weight: 800, bgColor: "#1d1d1d", bgOpacity: 90, bgPad: 36 });
      c.props.position = { v: [W / 2, H * 0.12], anim: false, keys: [] };
      anim(c, "slideIn_down");
      c.fadeOut = 0.4;
      return [c];
    },
  },
  {
    id: "chapter",
    label: "Chapter title",
    labelRu: "Заголовок главы",
    make(time) {
      const W = S.project.seq.width,
        H = S.project.seq.height;
      const k = H / 2160;
      const num = makeTextClip("01", time);
      Object.assign(num.text!, { size: 200, weight: 900, color: "#2d8ceb", align: "left", shadow: false });
      num.props.position = { v: [W * 0.08 + 130 * k, H * 0.2], anim: false, keys: [] };
      num.props.scale = { v: [100 * k], anim: false, keys: [] };
      const title = makeTextClip(ru() ? "Название главы" : "Chapter name", time);
      Object.assign(title.text!, { size: 130, weight: 700, align: "left" });
      title.props.position = { v: [W * 0.08 + 520 * k, H * 0.3], anim: false, keys: [] };
      title.props.scale = { v: [100 * k], anim: false, keys: [] };
      for (const c of [num, title]) {
        anim(c, "slideIn_left");
        c.fadeOut = 0.35;
      }
      return [num, title];
    },
  },
  {
    id: "caption",
    label: "Caption / subtitle",
    labelRu: "Субтитр",
    make(time) {
      const c = makeTextClip(ru() ? "Текст субтитра" : "Caption text", time);
      Object.assign(c.text!, { size: 96, weight: 700, strokeWidth: 8, strokeColor: "#000000", shadow: false });
      c.props.position = { v: [S.project.seq.width / 2, S.project.seq.height * 0.88], anim: false, keys: [] };
      c.dur = 3;
      return [c];
    },
  },
  {
    id: "comingUp",
    label: "Coming up next",
    labelRu: "Дальше будет",
    make(time) {
      const W = S.project.seq.width,
        H = S.project.seq.height;
      const bar = makeSolidClip(time, "#000000");
      bar.size = [W, Math.round(H * 0.16)];
      bar.props.position = { v: [W / 2, H * 0.9], anim: false, keys: [] };
      bar.props.opacity = { v: [70], anim: false, keys: [] };
      bar.fadeIn = 0.3;
      bar.fadeOut = 0.3;
      const c = makeTextClip(ru() ? "ДАЛЬШЕ: …" : "UP NEXT: …", time);
      Object.assign(c.text!, { size: 110, weight: 800, shadow: false });
      c.props.position = { v: [W / 2, H * 0.9], anim: false, keys: [] };
      c.fadeIn = 0.3;
      c.fadeOut = 0.3;
      return [bar, c];
    },
  },
  {
    id: "shortsHook",
    label: "Shorts hook (top text)",
    labelRu: "Хук для Shorts (текст сверху)",
    make(time) {
      const c = makeTextClip(ru() ? "СМОТРИ ДО КОНЦА" : "WAIT FOR IT", time);
      Object.assign(c.text!, { size: 150, weight: 900, color: "#ffe14d", strokeWidth: 10, strokeColor: "#000000" });
      c.props.position = { v: [S.project.seq.width / 2, S.project.seq.height * 0.16], anim: false, keys: [] };
      anim(c, "popIn");
      return [c];
    },
  },
];

function insertBuiltin(b: Builtin) {
  const before = snapshot();
  const made = b.make(S.time);
  S.selClips = new Set(made.map((c) => c.id));
  commit(before);
  emit("selection", "project");
}

// ------------------------------------------------------------ user clip templates

async function saveSelection() {
  const sel = selectedClips();
  if (!sel.length) {
    toast(t("tpl.nothing"));
    return;
  }
  const name = await askName(sel[0].name);
  if (!name) return;
  await loadTemplates();
  const min = Math.min(...sel.map((c) => c.start));
  const clips: Clip[] = JSON.parse(JSON.stringify(sel));
  for (const c of clips) c.start -= min;
  const mediaIds = new Set(clips.map((c) => c.mediaId).filter(Boolean));
  const media = S.project.media.filter((m) => mediaIds.has(m.id));
  store.clips.push({ id: uid("ct"), name, clips, media: JSON.parse(JSON.stringify(media)) });
  await persist();
  toast(t("tpl.saved", { name }));
  render();
}

/** Inserts a template at the playhead. Clips from one original track stay together on a free track. */
export function insertClipTemplate(tpl: ClipTemplate) {
  const before = snapshot();
  // media: reuse by path, add missing references
  const mediaMap = new Map<string, string>();
  for (const m of tpl.media) {
    const existing = S.project.media.find((x) => x.path.toLowerCase() === m.path.toLowerCase());
    if (existing) mediaMap.set(m.id, existing.id);
    else {
      const copy = { ...m, id: uid("m") };
      S.project.media.push(copy);
      activate(copy);
      mediaMap.set(m.id, copy.id);
    }
  }
  const groups = new Map<string, Clip[]>();
  for (const c of tpl.clips) {
    if (!groups.has(c.trackId)) groups.set(c.trackId, []);
    groups.get(c.trackId)!.push(c);
  }
  const links = new Map<string, string>();
  const made: Clip[] = [];
  for (const list of groups.values()) {
    const s0 = S.time + Math.min(...list.map((c) => c.start));
    const s1 = S.time + Math.max(...list.map((c) => clipEnd(c)));
    const tr = findFreeTrack(list[0].kind === "audio" ? "audio" : "video", s0, s1);
    for (const src of list) {
      const c: Clip = JSON.parse(JSON.stringify(src));
      c.id = uid("c");
      c.trackId = tr.id;
      c.start = S.time + src.start;
      if (c.mediaId) c.mediaId = mediaMap.get(c.mediaId) ?? c.mediaId;
      if (c.link) {
        if (!links.has(c.link)) links.set(c.link, uid("l"));
        c.link = links.get(c.link);
      }
      for (const p of Object.values(c.props)) p?.keys.forEach((k) => (k.id = uid("k")));
      for (const e of c.fx ?? []) e.id = uid("e");
      S.project.clips.push(c);
      made.push(c);
    }
  }
  S.selClips = new Set(made.map((c) => c.id));
  commit(before);
  emit("selection", "project", "media");
}

async function deleteTemplate(id: string) {
  store.clips = store.clips.filter((x) => x.id !== id);
  await persist();
  render();
}

function askName(initial: string): Promise<string | null> {
  return new Promise((resolve) => {
    const input = h("input", { class: "inp tpl-name", value: initial, placeholder: t("tpl.namePrompt"), spellcheck: false }) as HTMLInputElement;
    const row = h("div", { class: "tpl-ask" }, input);
    listEl.prepend(row);
    input.focus();
    input.select();
    let done = false;
    const finish = (v: string | null) => {
      if (done) return;
      done = true;
      row.remove();
      resolve(v?.trim() || null);
    };
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") finish(input.value);
      if (e.key === "Escape") finish(null);
    });
    input.addEventListener("blur", () => finish(input.value));
  });
}

// ------------------------------------------------------------ panel

let listEl: HTMLElement;

export function buildTemplates(host: HTMLElement) {
  listEl = h("div", { class: "lib-list" });
  const saveBtn = h("button", { class: "btn btn-sm grow", onclick: () => saveSelection() }, icon("saveTemplate", 14), t("tpl.save"));
  host.append(h("div", { class: "bin-tools" }, saveBtn), listEl);
  on("lang", () => {
    saveBtn.lastChild!.textContent = t("tpl.save");
    render();
  });
  on("status", render);
  loadTemplates().then(render);
}

function render() {
  if (!listEl || listEl.querySelector(".tpl-ask")) return;
  listEl.replaceChildren();
  listEl.append(h("div", { class: "lib-folder static" }, icon("type", 13), h("span", {}, t("tpl.titles"))));
  for (const b of BUILTIN) {
    const el = h("div", { class: "lib-item", tabindex: 0, title: t("tpl.insert") }, icon("captions", 14), h("span", {}, ru() ? b.labelRu : b.label));
    el.addEventListener("dblclick", () => insertBuiltin(b));
    el.addEventListener("keydown", (e) => e.key === "Enter" && insertBuiltin(b));
    el.addEventListener("click", (e) => e.detail === 1 && el.focus());
    listEl.append(el);
  }
  listEl.append(h("div", { class: "lib-folder static" }, icon("saveTemplate", 13), h("span", {}, t("tpl.mine"))));
  if (!store.clips.length) listEl.append(h("p", { class: "tpl-empty" }, t("tpl.empty")));
  for (const tpl of store.clips) {
    const el = h(
      "div",
      { class: "lib-item", tabindex: 0, title: t("tpl.insert") },
      icon("layers", 14),
      h("span", { class: "grow" }, tpl.name),
      iconButton("trash", t("tpl.delete"), (e) => {
        e.stopPropagation();
        deleteTemplate(tpl.id);
      }, "ibtn-sm"),
    );
    el.addEventListener("dblclick", () => insertClipTemplate(tpl));
    el.addEventListener("keydown", (e) => e.key === "Enter" && insertClipTemplate(tpl));
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      showMenu(e.clientX, e.clientY, [
        { label: t("tpl.insert"), run: () => insertClipTemplate(tpl) },
        { label: t("tpl.delete"), run: () => deleteTemplate(tpl.id) },
      ]);
    });
    listEl.append(el);
  }
}

export { defaultText };
