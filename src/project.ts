// New / open / save / autosave.
import { open, save } from "@tauri-apps/plugin-dialog";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api, isTauri } from "./backend";
import { status } from "./dialogs";
import { getLang, t } from "./i18n";
import type { Project } from "./model";
import { migrateSequences, newProject } from "./model";
import { activateAll } from "./media";
import { pause } from "./player";
import { S, emit, exitThumb, on, resetHistory, rootProject } from "./store";
import { natural } from "./transform";
import { askName, dialog, field, h, select, toast } from "./ui";
import { addProjectTemplate, loadTemplates, templateStore } from "./templates";

function title() {
  const name = S.path ? S.path.split(/[\\/]/).pop()! : t("untitled");
  const text = `${S.dirty ? "• " : ""}${name} — NekoRMedia`;
  document.title = text;
  if (isTauri()) getCurrentWindow().setTitle(text).catch(() => {});
}
on("status", title);
on("lang", title);

function load(p: Project, path: string | null) {
  pause();
  exitThumb();
  // forward-compatible defaults
  p.inPoint ??= null;
  p.outPoint ??= null;
  p.seq.background ??= "#000000";
  migrateSequences(p);
  for (const c of p.clips) {
    c.speed ??= 1;
    c.props ??= {};
  }
  S.project = p;
  S.path = path;
  S.dirty = false;
  S.time = 0;
  S.selClips.clear();
  S.selKeys = [];
  S.selMedia.clear();
  resetHistory();
  activateAll(p);
  emit("project", "selection", "media", "time", "view", "status");
}

export function confirmDiscard(): boolean {
  return !S.dirty || confirm(t("confirm.unsaved"));
}

export function newProj() {
  if (!confirmDiscard()) return;
  load(newProject(), null);
}

/** Formats for a new YouTube project: [id, label, width, height, fps]. */
const FORMATS: [string, string, number, number, number][] = [
  ["yt4k30", "YouTube · 4K 2160p · 30 fps", 3840, 2160, 30],
  ["yt4k60", "YouTube · 4K 2160p · 60 fps", 3840, 2160, 60],
  ["yt2k60", "YouTube · 2K 1440p · 60 fps", 2560, 1440, 60],
  ["yt1080_30", "YouTube · 1080p · 30 fps", 1920, 1080, 30],
  ["yt1080_60", "YouTube · 1080p · 60 fps", 1920, 1080, 60],
  ["yt1080_24", "YouTube · 1080p · 24 fps (cinematic)", 1920, 1080, 24],
  ["shorts30", "Shorts / Reels / TikTok · 1080×1920 · 30 fps", 1080, 1920, 30],
  ["shorts60", "Shorts / Reels / TikTok · 1080×1920 · 60 fps", 1080, 1920, 60],
  ["shorts4k", "Shorts · 4K 2160×3840 · 30 fps", 2160, 3840, 30],
  ["square", "Square · 1080×1080 · 30 fps", 1080, 1080, 30],
];

/** New project dialog: pick a format, or start from a saved project template. */
export async function newProjDialog() {
  if (!confirmDiscard()) return;
  await loadTemplates();
  const tpls = templateStore().projects;
  let last = "yt4k30";
  try {
    last = localStorage.getItem("nv.newFormat") ?? last;
  } catch {}
  const fmt = select(FORMATS.map(([id, label]) => [id, label]), FORMATS.some((f) => f[0] === last) ? last : "yt4k30", () => {});
  const tpl = select([["", t("newproj.none")], ...tpls.map((p) => [p.id, p.name] as [string, string])], "", (v) => (fmt.disabled = !!v));
  const body = h("div", { class: "form" }, field(t("newproj.preset"), fmt), tpls.length ? field(t("newproj.fromTpl"), tpl) : null);
  const d = dialog(t("newproj.title"), body, [
    h("button", { class: "btn", onclick: () => d.close() }, t("dlg.cancel")),
    h(
      "button",
      {
        class: "btn primary",
        onclick: () => {
          const chosen = tpls.find((p) => p.id === tpl.value);
          let p: Project;
          if (chosen) {
            p = JSON.parse(JSON.stringify(chosen.project));
            p.name = "Untitled";
          } else {
            const f = FORMATS.find((x) => x[0] === fmt.value)!;
            p = newProject();
            p.seq = { ...p.seq, width: f[2], height: f[3], fps: f[4] };
            try {
              localStorage.setItem("nv.newFormat", f[0]);
            } catch {}
          }
          d.close();
          load(p, null);
        },
      },
      t("newproj.create"),
    ),
  ]);
}

/** Saves the whole project (tracks, clips, effects, thumbnails, linked media) as a reusable starting point. */
export async function saveProjTemplate() {
  const root = rootProject();
  const name = await askName(t("proj.saveTpl").replace(/…$/, ""), root.name === "Untitled" ? "" : root.name, t("dlg.ok"), t("dlg.cancel"));
  if (!name) return;
  await addProjectTemplate(name, root);
}

export async function openProj(path?: string) {
  if (!confirmDiscard()) return;
  const f = path ?? ((await open({ defaultPath: status?.projectsDir, filters: [{ name: "NekoRMedia project", extensions: ["nekov"] }] })) as string | null);
  if (!f) return;
  try {
    const p = JSON.parse(await api.readText(f)) as Project;
    load(p, f);
    remember(f);
  } catch (e) {
    toast(String(e), "error");
  }
}

export async function saveProj(as = false): Promise<boolean> {
  let path = S.path;
  if (!path || as) {
    const dir = status?.projectsDir;
    const name = `${rootProject().name}.nekov`;
    path = await save({ defaultPath: path ?? (dir ? `${dir}\\${name}` : name), filters: [{ name: "NekoRMedia project", extensions: ["nekov"] }] });
    if (!path) return false;
  }
  try {
    await writeProject(path);
    saveVersion();
    toast(t("toast.saved", { name: S.project.name }));
    return true;
  } catch (e) {
    toast(String(e), "error");
    return false;
  }
}

/** Writes `text` and reads it back: a full disk or a file another program locked fails here, not on reopening. */
async function writeChecked(path: string, text: string) {
  await api.writeText(path, text);
  if ((await api.readText(path)) !== text) throw new Error(t("auto.verifyFailed", { path }));
}

/**
 * Saves the main project to `path` (checked). Edits made while the file was being written keep the project
 * marked unsaved.
 */
async function writeProject(path: string) {
  const root = rootProject();
  root.name = path.split(/[\\/]/).pop()!.replace(/\.nekov$/i, "");
  const compact = JSON.stringify(root);
  await writeChecked(path, JSON.stringify(root, null, 1));
  S.path = path;
  S.dirty = JSON.stringify(rootProject()) !== compact;
  remember(path);
  void refreshProjectFiles();
  lastAutosave = Date.now();
  // the recovery copy only exists to rescue unsaved work
  if (!S.dirty && status?.autosavePath) api.writeText(status.autosavePath, "{}").catch(() => {});
  emit("status", "project");
}

function remember(path: string) {
  try {
    localStorage.setItem("nv.lastProject", path);
  } catch {}
  setRecent([path, ...recentProjects().filter((p) => p.toLowerCase() !== path.toLowerCase())]);
}

const RECENT_MAX = 12;
/** Projects opened or saved lately, newest first (File → Recent projects). */
export function recentProjects(): string[] {
  try {
    const list = JSON.parse(localStorage.getItem("nv.recent") ?? "null") as string[] | null;
    if (list) return list;
    // first run with this list: start from the last project
    const last = localStorage.getItem("nv.lastProject");
    return last ? [last] : [];
  } catch {
    return [];
  }
}
function setRecent(list: string[]) {
  try {
    localStorage.setItem("nv.recent", JSON.stringify(list.slice(0, RECENT_MAX)));
  } catch {}
}
export const clearRecent = () => setRecent([]);

/** .nekov files in the Projects folder, newest first (refreshed at start and after every save). */
export let projectFiles: string[] = [];
export async function refreshProjectFiles() {
  const dir = status?.projectsDir;
  if (!dir) return;
  try {
    const files = await api.listFiles(dir, ".nekov");
    projectFiles = files.sort((a, b) => b.modified - a.modified).map((f) => f.path);
    // forget recent projects whose file is gone
    const list = recentProjects();
    const ok = await api.filesExist(list);
    if (ok.some((x) => !x)) setRecent(list.filter((_, i) => ok[i]));
  } catch {}
}

/** Opens a recent project; a file that is gone is dropped from the list. */
export async function openRecent(path: string) {
  const [exists] = await api.filesExist([path]).catch(() => [true]);
  if (!exists) {
    setRecent(recentProjects().filter((p) => p !== path));
    toast(t("recent.missing", { path }), "error");
    return;
  }
  await openProj(path);
}

// ------------------------------------------------------------ autosave

export interface AutosaveOpts {
  /** seconds between autosaves of a changed project; 0 = off */
  every: number;
  /** also save the project file itself (a project without a file gets one in the Projects folder) */
  file: boolean;
}
export function autosaveOpts(): AutosaveOpts {
  try {
    return { every: 60, file: true, ...JSON.parse(localStorage.getItem("nv.autosave") ?? "{}") };
  } catch {
    return { every: 60, file: true };
  }
}
export function setAutosaveOpts(o: AutosaveOpts) {
  try {
    localStorage.setItem("nv.autosave", JSON.stringify(o));
  } catch {}
  emit("status");
}

/** Last autosave: when it happened and the error, if it failed (shown in the top bar). */
export const autosaveState = { at: 0, error: "" };
let lastAutosave = Date.now();
let autosaving = false;
let warned = false;

/** A new file in the Projects folder for a project that was never saved. */
async function freshProjectPath(): Promise<string | null> {
  const dir = status?.projectsDir;
  if (!dir) return null;
  const root = rootProject();
  const base = (root.name && root.name !== "Untitled" ? root.name : t("auto.untitled")).replace(/[<>:"/\\|?*]+/g, "_").trim() || "Project";
  const d = new Date();
  const p2 = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}-${p2(d.getMinutes())}`;
  let path = `${dir}\\${base} ${stamp}.nekov`;
  for (let i = 2; (await api.filesExist([path]).catch(() => [false]))[0]; i++) path = `${dir}\\${base} ${stamp} (${i}).nekov`;
  return path;
}

/**
 * One autosave: the recovery copy (always) and, when enabled, the project file itself. Every write is read back
 * to check it. A failure is shown once as a toast and stays visible in the top bar.
 */
export async function autosaveNow(): Promise<boolean> {
  if (autosaving || !S.dirty || !status?.autosavePath) return false;
  autosaving = true;
  try {
    await writeChecked(status.autosavePath, JSON.stringify({ path: S.path, project: rootProject(), at: Date.now() }));
    const o = autosaveOpts();
    if (o.file) {
      let path = S.path;
      const fresh = !path && rootProject().clips.length > 0;
      if (fresh) path = await freshProjectPath();
      if (path) {
        await writeProject(path);
        if (fresh) toast(t("auto.created", { path }), "info", { label: t("exp.reveal"), run: () => api.reveal(path!) });
      }
    }
    lastAutosave = Date.now();
    autosaveState.at = lastAutosave;
    autosaveState.error = "";
    warned = false;
    return true;
  } catch (e) {
    autosaveState.error = String(e);
    if (!warned) toast(t("auto.failed", { e: String(e) }), "error");
    warned = true;
    return false;
  } finally {
    autosaving = false;
    emit("status");
  }
}

/** Autosave of the project, plus the version history: a snapshot every few minutes of editing and one per save. */
export function startAutosave() {
  setInterval(() => {
    const o = autosaveOpts();
    if (S.dirty && o.every > 0 && Date.now() - lastAutosave >= o.every * 1000) void autosaveNow();
  }, 3000);
  on("project", () => (changedSinceVersion = true));
  setInterval(() => {
    if (changedSinceVersion && rootProject().clips.length) saveVersion();
  }, VERSION_EVERY_MS);
}

// ------------------------------------------------------------ version history

const VERSION_EVERY_MS = 5 * 60 * 1000;
const KEEP_VERSIONS = 30;
let changedSinceVersion = false;

function versionsDir(): string | null {
  return status?.autosavePath ? status.autosavePath.replace(/[\\/][^\\/]*$/, "") + "\\versions" : null;
}
/** Versions are grouped per project by file name (unsaved projects share "untitled"). */
function versionKey(): string {
  const name = S.path ? S.path.split(/[\\/]/).pop()!.replace(/\.nekov$/i, "") : "untitled";
  return name.replace(/[^\p{L}\p{N}_ -]+/gu, "_").slice(0, 60) || "project";
}

export async function saveVersion() {
  const dir = versionsDir();
  if (!dir) return;
  changedSinceVersion = false;
  const key = versionKey();
  const d = new Date();
  const p2 = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
  try {
    await api.writeText(`${dir}\\${key}__${stamp}.nekov`, JSON.stringify({ path: S.path, project: rootProject() }));
    const mine = (await api.listFiles(dir, ".nekov")).filter((f) => f.name.startsWith(`${key}__`));
    for (const old of mine.slice(KEEP_VERSIONS)) await api.removeFile(old.path).catch(() => {});
  } catch {}
}

export async function versionsDialog() {
  const dir = versionsDir();
  if (!dir) return;
  const key = versionKey();
  let all = false;
  const listEl = h("div", { class: "q-list" });
  const render = async () => {
    const files = (await api.listFiles(dir, ".nekov").catch(() => [])).filter((f) => all || f.name.startsWith(`${key}__`));
    if (!files.length) {
      listEl.replaceChildren(h("p", { class: "tpl-empty" }, t("ver.none")));
      return;
    }
    listEl.replaceChildren(
      ...files.map((f) => {
        const when = new Date(f.modified).toLocaleString(getLang() === "ru" ? "ru-RU" : "en-US", { dateStyle: "medium", timeStyle: "medium" });
        const proj = f.name.split("__")[0];
        const btn = h("button", { class: "btn btn-sm" }, t("ver.restore"));
        btn.addEventListener("click", async () => {
          if (!confirmDiscard()) return;
          try {
            const raw = JSON.parse(await api.readText(f.path)) as { path: string | null; project: Project };
            load(raw.project, raw.path);
            // restored work is unsaved until you save it (over the project file or elsewhere)
            S.dirty = true;
            emit("status");
            toast(t("ver.restored", { when }));
            d.close();
          } catch (e) {
            toast(String(e), "error");
          }
        });
        return h(
          "div",
          { class: "q-job" },
          h("div", { class: "q-main" }, h("div", { class: "q-name" }, when, all ? h("span", { class: "q-dim" }, ` · ${proj}`) : null), h("div", { class: "q-msg" }, `${(f.size / 1024).toFixed(0)} KB`)),
          btn,
        );
      }),
    );
  };
  const allBox = h("input", { type: "checkbox", class: "chk" }) as HTMLInputElement;
  allBox.addEventListener("change", () => {
    all = allBox.checked;
    render();
  });
  const now = h("button", { class: "btn" }, t("ver.now"));
  now.addEventListener("click", async () => {
    await saveVersion();
    render();
  });
  const d = dialog(
    t("ver.title"),
    h("div", { class: "form" }, h("p", { class: "keys-note", style: "margin:0" }, t("ver.hint", { n: KEEP_VERSIONS })), h("label", { class: "check-line" }, allBox, t("ver.all")), listEl),
    [now, h("button", { class: "btn primary", onclick: () => d.close() }, t("dlg.close"))],
  );
  d.el.classList.add("dlg-wide");
  render();
}

/** On launch: rescue unsaved work from the autosave, else reopen the last project. */
export async function restoreSession(): Promise<boolean> {
  if (await restoreAutosave()) return true;
  let last: string | null = null;
  try {
    last = localStorage.getItem("nv.lastProject");
  } catch {}
  if (!last) return false;
  const [exists] = await api.filesExist([last]).catch(() => [false]);
  if (!exists) return false;
  await openProj(last);
  return true;
}

async function restoreAutosave(): Promise<boolean> {
  if (!status?.autosavePath) return false;
  try {
    const raw = JSON.parse(await api.readText(status.autosavePath)) as { path: string | null; project: Project };
    if (!raw.project?.clips?.length && !raw.project?.media?.length) return false;
    load(raw.project, raw.path);
    S.dirty = true;
    emit("status");
    toast(t("toast.restored"));
    return true;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------ Shorts version

/**
 * A vertical copy of the project for Shorts / Reels / TikTok. Full-frame footage is scaled to cover the
 * 9:16 frame (centre crop); overlays, titles and facecams keep their relative place and area but never get
 * wider than the new frame. Position and scale keyframes are mapped too. The copy opens as a new, unsaved project.
 */
export function shortsVersion() {
  if (!confirmDiscard()) return;
  const src = rootProject();
  const W = src.seq.width,
    H = src.seq.height;
  const tall = H >= 2000 ? [2160, 3840] : [1080, 1920];
  const [W2, H2] = tall;
  const p: Project = JSON.parse(JSON.stringify(src));
  p.name = `${src.name || "Untitled"} Shorts`;
  p.seq = { ...p.seq, width: W2, height: H2 };
  p.thumbs = [];
  const areaK = Math.sqrt((W2 * H2) / (W * H));
  for (const c of p.clips) {
    if (c.kind === "audio") continue;
    const orig = src.clips.find((x) => x.id === c.id)!;
    const [nw, nh] = natural(orig);
    const sc = (c.props.scale?.v[0] ?? 100) / 100;
    const full = nw * sc >= W * 0.95 && nh * sc >= H * 0.95;
    // factor applied to scale values
    const k = full ? Math.max(W2 / (nw * sc), H2 / (nh * sc)) : Math.min(areaK, (W2 * 0.9) / Math.max(1, nw * sc));
    const mapPos = (v: number[]) => (full ? [W2 / 2 + (v[0] - W / 2) * k, H2 / 2 + (v[1] - H / 2) * k] : [W2 / 2 + (v[0] - W / 2) * (W2 / W), H2 / 2 + (v[1] - H / 2) * (H2 / H)]);
    const pos = c.props.position;
    if (pos) {
      pos.v = mapPos(pos.v);
      for (const key of pos.keys) key.v = mapPos(key.v);
    } else c.props.position = { v: [W2 / 2, H2 / 2], anim: false, keys: [] };
    for (const name of ["scale", "scaleWidth"] as const) {
      const pr = c.props[name];
      if (pr) {
        pr.v = pr.v.map((x) => x * k);
        for (const key of pr.keys) key.v = key.v.map((x) => x * k);
      } else if (name === "scale") c.props.scale = { v: [100 * k], anim: false, keys: [] };
    }
    // solids sized to the old frame (backgrounds) become the new frame
    if (c.kind === "solid" && !c.size) c.size = [W, H];
  }
  load(p, null);
  S.dirty = true;
  emit("status");
  toast(t("shorts.done", { w: W2, h: H2 }));
}
