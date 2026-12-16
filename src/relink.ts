// Relink missing media. Files are linked by path, so moving footage (or opening a project on another PC) leaves
// clips offline. Locating one file is usually enough: the rest are looked for under the same folder change, then
// by name next to it; "Search folder…" walks a whole drive or folder for the missing names.
import { open } from "@tauri-apps/plugin-dialog";
import { api } from "./backend";
import { t } from "./i18n";
import { RT, activate, rt } from "./media";
import type { MediaItem } from "./model";
import { S, edit, emit, rootProject } from "./store";
import { dialog, h, icon, toast } from "./ui";

const sep = (p: string) => (p.includes("\\") ? "\\" : "/");
const dirOf = (p: string) => p.replace(/[\\/][^\\/]*$/, "");
const nameOf = (p: string) => p.split(/[\\/]/).pop() ?? p;

export function missingMedia(): MediaItem[] {
  return rootProject().media.filter((m) => RT.get(m.id)?.offline);
}

/** Points a media item at a new file and reloads it everywhere it is used (sequence and thumbnails share media). */
export async function relinkTo(m: MediaItem, path: string): Promise<string | null> {
  let warn: string | null = null;
  try {
    const info = await api.probe(path);
    if (m.kind !== "image" && Math.abs(info.duration - m.duration) > 0.5) warn = t("relink.durDiff", { name: nameOf(path) });
  } catch {
    /* activate reports unreadable files */
  }
  const root = rootProject();
  edit(() => {
    for (const p of [root, ...(root.thumbs ?? [])]) for (const x of p.media) if (x.id === m.id || x.path === m.path) x.path = path;
    m.path = path;
  });
  RT.delete(m.id);
  rt(m.id);
  await activate(m);
  emit("media", "view", "project");
  return warn;
}

/** Old folder → new folder, learned from one located file: C:\old\shoot\a.mp4 → D:\new\shoot\a.mp4 gives C:\old → D:\new. */
function folderMap(oldPath: string, newPath: string): [string, string] | null {
  const a = oldPath.split(/[\\/]/),
    b = newPath.split(/[\\/]/);
  if (a[a.length - 1].toLowerCase() !== b[b.length - 1].toLowerCase()) return [dirOf(oldPath), dirOf(newPath)];
  let i = a.length - 1,
    j = b.length - 1;
  while (i > 0 && j > 0 && a[i].toLowerCase() === b[j].toLowerCase()) {
    i--;
    j--;
  }
  return [a.slice(0, i + 1).join(sep(oldPath)), b.slice(0, j + 1).join(sep(newPath))];
}

/** Tries the learned folder change and the located file's folder for every other missing item. */
export async function autoRelink(oldPath: string, newPath: string): Promise<number> {
  const map = folderMap(oldPath, newPath);
  const rest = missingMedia();
  if (!rest.length) return 0;
  const candidates = rest.map((m) => {
    const c: string[] = [];
    if (map && m.path.toLowerCase().startsWith(map[0].toLowerCase())) c.push(map[1] + m.path.slice(map[0].length));
    c.push(dirOf(newPath) + sep(newPath) + nameOf(m.path));
    return c;
  });
  const flat = candidates.flat();
  const exist = await api.filesExist(flat).catch(() => flat.map(() => false));
  let k = 0,
    n = 0;
  for (let i = 0; i < rest.length; i++) {
    const hit = candidates[i].find((_, j) => exist[k + j]);
    k += candidates[i].length;
    if (hit) {
      await relinkTo(rest[i], hit);
      n++;
    }
  }
  return n;
}

export function relinkDialog() {
  const listEl = h("div", { class: "rl-list" });
  const info = h("div", { class: "exp-summary" });
  const render = () => {
    const miss = missingMedia();
    if (!miss.length) {
      listEl.replaceChildren(h("p", { class: "ok-text" }, icon("check", 13), t("relink.allOk")));
      return;
    }
    listEl.replaceChildren(
      ...miss.map((m) => {
        const btn = h("button", { class: "btn btn-sm" }, t("relink.locate"));
        btn.addEventListener("click", async () => {
          const ext = nameOf(m.path).split(".").pop() ?? "*";
          const f = (await open({ defaultPath: nameOf(m.path), filters: [{ name: nameOf(m.path), extensions: [ext, ext.toUpperCase()] }, { name: "*", extensions: ["*"] }] })) as string | null;
          if (!f) return;
          const old = m.path;
          const warn = await relinkTo(m, f);
          const more = await autoRelink(old, f);
          info.textContent = [more ? t("relink.auto", { n: more }) : "", warn ?? ""].filter(Boolean).join(" ");
          render();
        });
        return h(
          "div",
          { class: "rl-item" },
          icon("warn", 14),
          h("div", { class: "q-main" }, h("div", { class: "q-name" }, m.name), h("div", { class: "q-msg", title: m.path }, m.path)),
          btn,
        );
      }),
    );
  };
  const search = h("button", { class: "btn" }, icon("relink", 14), t("relink.search"));
  search.addEventListener("click", async () => {
    const dir = (await open({ directory: true })) as string | null;
    if (!dir) return;
    const miss = missingMedia();
    search.disabled = true;
    info.textContent = t("relink.searching");
    const found = await api.findFiles(dir, [...new Set(miss.map((m) => nameOf(m.path)))]).catch(() => ({}) as Record<string, string>);
    let n = 0;
    for (const m of miss) {
      const hit = found[nameOf(m.path)];
      if (hit) {
        await relinkTo(m, hit);
        n++;
      }
    }
    search.disabled = false;
    info.textContent = t("relink.found", { n, total: miss.length });
    render();
  });
  render();
  const d = dialog(t("relink.title"), h("div", { class: "form" }, h("p", { class: "keys-note", style: "margin:0" }, t("relink.hint")), listEl, info), [search, h("button", { class: "btn primary", onclick: () => d.close() }, t("dlg.close"))]);
  d.el.classList.add("dlg-wide");
}

/** After a project opens: one toast when files are missing, once the video editor is in front (the project opens
 *  at every launch, also when the person works in another program and has no business with its files). */
let waiting = false;
export function reportMissing() {
  if (document.documentElement.dataset.app !== "video") {
    if (waiting) return;
    waiting = true;
    const seen = () => {
      if (document.documentElement.dataset.app !== "video") return;
      window.removeEventListener("nv:app", seen);
      waiting = false;
      reportMissing();
    };
    window.addEventListener("nv:app", seen);
    return;
  }
  const n = missingMedia().length;
  if (n && S.project) toast(t("relink.missing", { n }), "error", { label: t("relink.open"), run: () => relinkDialog() });
}
