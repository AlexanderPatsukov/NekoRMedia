// Customising Paint: Edit → Preferences (history size, graphics card, safety), Edit → Keyboard Shortcuts (any
// menu command or tool on any key, kept between sessions, exported and imported as a file), and
// Window → Workspace (the side panels and floating panels as named layouts).
import { open, save } from "@tauri-apps/plugin-dialog";
import { api, fileUrl } from "../backend";
import { t } from "../i18n";
import { dialog, h, toast, type MenuItem } from "../ui";
import { historyLimits, scratch } from "./doc";
import { loadStatus, status } from "../dialogs";

// ------------------------------------------------------------ storage

const load = <T>(key: string, def: T): T => {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? "null");
    return v ?? def;
  } catch {
    return def;
  }
};
const store = (key: string, v: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {}
};

// ------------------------------------------------------------ preferences

export interface Prefs {
  /** undo steps kept a document */
  historyStates: number;
  /** memory the undo steps may take, MB */
  historyMb: number;
  /** autosave open pictures when something goes wrong */
  saveOnError: boolean;
  /** write files to a temporary name first, then put them in place (no half-written files) */
  safeWrite: boolean;
  /** history pixels over the memory limit go to the scratch folder (instead of the oldest steps being forgotten) */
  scratchOn: boolean;
  /** the scratch folder ("" = Projects\Scratch) */
  scratchDir: string;
  /** what the scratch files may take, GB */
  scratchGb: number;
}
export const PREFS_DEFAULT: Prefs = { historyStates: 80, historyMb: 1600, saveOnError: true, safeWrite: true, scratchOn: true, scratchDir: "", scratchGb: 50 };
export const prefs: Prefs = { ...PREFS_DEFAULT, ...load<Partial<Prefs>>("nv.paint.prefs", {}) };
const applyPrefs = () => {
  historyLimits.states = Math.max(5, Math.min(1000, prefs.historyStates));
  historyLimits.bytes = Math.max(64, prefs.historyMb) * 1e6;
  scratch.limit = Math.max(1, prefs.scratchGb) * 1e9;
  // later: the app's folders are known once its status has loaded
  setTimeout(() => void scratchFolder().then((d) => (scratch.dir = prefs.scratchOn ? d ?? "" : ""), () => {}), 0);
};
applyPrefs();

/** The scratch folder (made when missing), or null without the app's backend. */
export async function scratchFolder(): Promise<string | null> {
  if (prefs.scratchDir) return prefs.scratchDir;
  const st = status ?? (await loadStatus().catch(() => null));
  return st?.projectsDir ? `${st.projectsDir}\Scratch` : null;
}
scratch.write = (path, bytes) => api.writeBinary(path, bytes);
scratch.read = async (path) => new Uint8Array(await (await fetch(fileUrl(path))).arrayBuffer());
scratch.remove = (path) => api.removeFile(path);
/** Scratch files a previous session left behind (it closed or crashed with history on disk). */
export async function clearScratch() {
  const dir = await scratchFolder();
  if (!dir) return;
  for (const f of await api.listFiles(dir, ".raw").catch(() => [])) await api.removeFile(f.path).catch(() => {});
}

export interface PrefsHost {
  gpu: () => boolean;
  setGpu: (on: boolean) => void;
  purge: () => void;
}

export function preferencesDialog(host: PrefsHost) {
  const num = (v: number, min: number, max: number) => {
    const i = h("input", { class: "inp", type: "number", value: String(v), min: String(min), max: String(max) }) as HTMLInputElement;
    i.addEventListener("keydown", (e) => e.stopPropagation());
    return i;
  };
  const chk = (on: boolean) => h("input", { type: "checkbox", class: "chk", checked: on }) as HTMLInputElement;
  const states = num(prefs.historyStates, 5, 1000);
  const mb = num(prefs.historyMb, 64, 16000);
  const gpu = chk(host.gpu());
  const onErr = chk(prefs.saveOnError);
  const scrOn = chk(prefs.scratchOn);
  const scrGb = num(prefs.scratchGb, 1, 2000);
  const scrDir = h("input", { class: "inp", value: prefs.scratchDir, placeholder: t("pf.scratchDefault") }) as HTMLInputElement;
  scrDir.addEventListener("keydown", (e) => e.stopPropagation());
  const used = h("span", { class: "pt-hint" }, t("pf.scratchUsed", { gb: (scratch.used / 1e9).toFixed(1) }));
  const safe = chk(prefs.safeWrite);
  const field = (el: HTMLElement, label: string) => h("label", { class: "field" }, h("span", { class: "flabel" }, label), el);
  const row = (el: HTMLElement, label: string) => h("label", { class: "pt-opt" }, el, h("span", {}, label));
  const dl = dialog(
    t("pf.title"),
    h(
      "div",
      { class: "pt-filldlg" },
      h("div", { class: "cr-ghead" }, t("pf.performance")),
      field(states, t("pf.states")),
      field(mb, t("pf.memory")),
      row(gpu, t("pf.gpu")),
      h("button", { class: "btn btn-sm", onclick: () => (host.purge(), toast(t("pf.purged"))) }, t("pf.purge")),
      h("div", { class: "cr-ghead" }, t("pf.scratch")),
      row(scrOn, t("pf.scratchOn")),
      field(
        h(
          "div",
          { class: "form-row" },
          scrDir,
          h(
            "button",
            {
              class: "btn btn-sm",
              onclick: async () => {
                const r = await open({ directory: true });
                if (typeof r === "string") scrDir.value = r;
              },
            },
            t("pf.browse"),
          ),
        ),
        t("pf.scratchDir"),
      ),
      field(scrGb, t("pf.scratchGb")),
      used,
      h("div", { class: "cr-ghead" }, t("pf.safety")),
      row(onErr, t("pf.saveOnError")),
      row(safe, t("pf.safeWrite")),
    ),
    [
      h("button", { class: "btn", onclick: () => dl.close() }, t("dlg.cancel")),
      h(
        "button",
        {
          class: "btn primary",
          onclick: () => {
            prefs.historyStates = Number(states.value) || PREFS_DEFAULT.historyStates;
            prefs.historyMb = Number(mb.value) || PREFS_DEFAULT.historyMb;
            prefs.saveOnError = onErr.checked;
            prefs.safeWrite = safe.checked;
            prefs.scratchOn = scrOn.checked;
            prefs.scratchDir = scrDir.value.trim();
            prefs.scratchGb = Number(scrGb.value) || PREFS_DEFAULT.scratchGb;
            store("nv.paint.prefs", prefs);
            applyPrefs();
            if (gpu.checked !== host.gpu()) host.setGpu(gpu.checked);
            dl.close();
          },
        },
        t("dlg.ok"),
      ),
    ],
  );
}

/** A file written whole or not at all: to a temporary name next to it, then moved over the old one. */
export async function writeSafely(path: string, bytes: Uint8Array) {
  if (!prefs.safeWrite) return api.writeBinary(path, bytes);
  const tmp = `${path}.nvtmp`;
  await api.writeBinary(tmp, bytes);
  await api.replaceFile(tmp, path);
}

// ------------------------------------------------------------ keyboard shortcuts

/** command → shortcut ("" = none). Commands are menu paths joined with " › ", or "tool:<id>". */
let keymap: Record<string, string> = load("nv.paint.keys", {});
export const customKeys = () => keymap;

/** "Ctrl+Shift+K" from the modifiers and a key name ("k", "f5", "[", "delete"). */
export function comboName(ctrl: boolean, alt: boolean, shift: boolean, key: string): string {
  const k = key.length === 1 ? key.toUpperCase() : key.charAt(0).toUpperCase() + key.slice(1);
  return [ctrl ? "Ctrl" : "", alt ? "Alt" : "", shift ? "Shift" : "", k].filter(Boolean).join("+");
}
/** A shortcut written any way, in one form (for comparing). */
export function normCombo(s: string): string {
  const parts = s.toLowerCase().split("+").map((p) => p.trim());
  const key = parts.pop() ?? "";
  return [...parts.filter(Boolean).sort(), key].join("+");
}
/** The command a custom shortcut runs. */
export function commandFor(combo: string): string | null {
  const n = normCombo(combo);
  for (const [cmd, sc] of Object.entries(keymap)) if (sc && normCombo(sc) === n) return cmd;
  return null;
}
let freed: { map: Record<string, string>; lang: string; set: Set<string> } | null = null;
/**
 * Whether a built-in shortcut was taken off its command (moved to another key or cleared in Edit → Keyboard
 * Shortcuts) and no command keeps it, so pressing it should do nothing.
 */
export function isFreed(combo: string, host: KeysHost): boolean {
  if (!Object.keys(keymap).length) return false;
  const lang = t("ks.tools");
  if (freed?.map !== keymap || freed.lang !== lang) {
    const moved = new Set<string>(),
      kept = new Set<string>();
    for (const c of commands(host)) {
      if (!c.def) continue;
      const now = keymap[c.id];
      (now !== undefined && normCombo(now) !== normCombo(c.def) ? moved : kept).add(normCombo(c.def));
    }
    // a key the user gave to a command is that command's (handled before this)
    for (const sc of Object.values(keymap)) if (sc) kept.add(normCombo(sc));
    freed = { map: keymap, lang, set: new Set([...moved].filter((k) => !kept.has(k))) };
  }
  return freed.set.has(normCombo(combo));
}
/** Menu items with the user's shortcuts shown (`path`: the menu's labels so far). */
export function withKeys(items: MenuItem[], path: string[]): MenuItem[] {
  return items.map((it) => {
    if (!it.label) return it;
    const p = [...path, it.label].join(" › ");
    const sc = keymap[p];
    return { ...it, shortcut: sc !== undefined ? sc || undefined : it.shortcut, sub: it.sub && (() => withKeys(it.sub!(), [...path, it.label!])) };
  });
}

export interface KeysHost {
  menus: () => [string, () => MenuItem[]][];
  tools: () => { id: string; label: string; key?: string }[];
}

interface Cmd {
  id: string;
  label: string;
  group: string;
  def: string;
}
function commands(host: KeysHost): Cmd[] {
  const out: Cmd[] = [];
  const walk = (items: MenuItem[], path: string[], group: string) => {
    for (const it of items) {
      if (!it.label || it.sep || it.swatches) continue;
      const p = [...path, it.label];
      if (it.sub) {
        try {
          walk(it.sub(), p, group);
        } catch {}
      } else if (it.run) out.push({ id: p.join(" › "), label: p.slice(1).join(" › ").replace(/…/g, ""), group, def: it.shortcut ?? "" });
    }
  };
  for (const [label, items] of host.menus()) walk(items(), [label], label);
  for (const tl of host.tools()) out.push({ id: `tool:${tl.id}`, label: tl.label, group: t("ks.tools"), def: tl.key ?? "" });
  return out;
}

/** Edit → Keyboard Shortcuts: every command, its shortcut; click one and press keys to change it. */
export function shortcutsDialog(host: KeysHost) {
  const all = commands(host);
  const draft: Record<string, string> = { ...keymap };
  const current = (c: Cmd) => (draft[c.id] !== undefined ? draft[c.id] : c.def);
  const q = h("input", { class: "inp", placeholder: t("ks.search") }) as HTMLInputElement;
  q.addEventListener("keydown", (e) => e.stopPropagation());
  const list = h("div", { class: "pt-keys" });
  const status = h("p", { class: "pt-hint" });
  let capturing: { c: Cmd; btn: HTMLButtonElement } | null = null;
  const render = () => {
    const s = q.value.trim().toLowerCase();
    list.replaceChildren();
    let group = "";
    for (const c of all) {
      const sc = current(c);
      if (s && !c.label.toLowerCase().includes(s) && !sc.toLowerCase().includes(s)) continue;
      if (c.group !== group) {
        group = c.group;
        list.append(h("div", { class: "pt-keys-group" }, group));
      }
      const btn = h("button", { class: "btn btn-sm pt-keys-sc" + (draft[c.id] !== undefined ? " custom" : "") }, sc || "—") as HTMLButtonElement;
      btn.onclick = () => {
        capturing?.btn.classList.remove("on");
        capturing = { c, btn };
        btn.classList.add("on");
        btn.textContent = t("ks.press");
        status.textContent = t("ks.pressHint");
      };
      const clear = h("button", { class: "btn btn-sm", title: t("ks.clear"), onclick: () => ((draft[c.id] = ""), render()) }, "×");
      const reset = h("button", { class: "btn btn-sm", title: t("ks.reset"), disabled: draft[c.id] === undefined, onclick: () => (delete draft[c.id], render()) }, "↺");
      list.append(h("div", { class: "pt-keys-row" }, h("span", { class: "pt-keys-label" }, c.label), btn, clear, reset));
    }
  };
  q.addEventListener("input", render);
  const onKey = (e: KeyboardEvent) => {
    if (!capturing) return;
    if (["Control", "Shift", "Alt", "Meta"].includes(e.key)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Escape") {
      capturing.btn.classList.remove("on");
      capturing = null;
      status.textContent = "";
      render();
      return;
    }
    const code = e.code;
    const key = /^Key[A-Z]$/.test(code) ? code.slice(3).toLowerCase() : /^Digit\d$/.test(code) ? code.slice(5) : e.key.toLowerCase();
    const combo = comboName(e.ctrlKey || e.metaKey, e.altKey, e.shiftKey, key);
    // the shortcut leaves whatever had it
    const n = normCombo(combo);
    const was = all.find((c) => c !== capturing!.c && current(c) && normCombo(current(c)) === n);
    if (was) {
      draft[was.id] = "";
      status.textContent = t("ks.moved", { sc: combo, from: was.label });
    } else status.textContent = "";
    draft[capturing.c.id] = combo;
    capturing = null;
    render();
  };
  window.addEventListener("keydown", onKey, true);
  render();
  const dl = dialog(
    t("ks.title"),
    h("div", { class: "pt-filldlg pt-keysdlg" }, q, list, status),
    [
      h(
        "button",
        {
          class: "btn",
          onclick: async () => {
            const p = await save({ defaultPath: "shortcuts.nvkeys", filters: [{ name: t("ks.file"), extensions: ["nvkeys"] }] });
            if (p) await api.writeBinary(p, new TextEncoder().encode(JSON.stringify(draft, null, 1)));
          },
        },
        t("ks.export"),
      ),
      h(
        "button",
        {
          class: "btn",
          onclick: async () => {
            const p = await open({ filters: [{ name: t("ks.file"), extensions: ["nvkeys", "json"] }] });
            if (!p || Array.isArray(p)) return;
            try {
              const m = JSON.parse(await (await fetch(fileUrl(p))).text()) as Record<string, string>;
              for (const k of Object.keys(draft)) delete draft[k];
              Object.assign(draft, m);
              render();
            } catch (e) {
              toast(String(e), "error");
            }
          },
        },
        t("ks.import"),
      ),
      h("button", { class: "btn", onclick: () => (Object.keys(draft).forEach((k) => delete draft[k]), render()) }, t("ks.defaults")),
      h("button", { class: "btn", onclick: () => dl.close() }, t("dlg.cancel")),
      h(
        "button",
        {
          class: "btn primary",
          onclick: () => {
            keymap = { ...draft };
            store("nv.paint.keys", keymap);
            dl.close();
          },
        },
        t("dlg.ok"),
      ),
    ],
    () => window.removeEventListener("keydown", onKey, true),
  );
  setTimeout(() => q.focus());
}

// ------------------------------------------------------------ workspaces

export interface Layout {
  sideTop: string;
  sideBottom: string;
  /** floating panels that are open */
  panels: string[];
}
export interface Workspace extends Layout {
  name: string;
}
let workspaces: Workspace[] = load("nv.paint.workspaces", []);
export const ESSENTIALS: Layout = { sideTop: "navigator", sideBottom: "layers", panels: [] };

export interface LayoutHost {
  get: () => Layout;
  set: (l: Layout) => void;
}

/** Window → Workspace: the saved layouts, then New / Delete / Reset. */
export function workspaceMenu(host: LayoutHost): MenuItem[] {
  const cur = host.get();
  const same = (w: Layout) => w.sideTop === cur.sideTop && w.sideBottom === cur.sideBottom && [...w.panels].sort().join() === [...cur.panels].sort().join();
  return [
    { label: t("ws.essentials"), checked: same(ESSENTIALS), run: () => host.set(ESSENTIALS) },
    ...workspaces.map((w) => ({ label: w.name, checked: same(w), run: () => host.set(w) })),
    { sep: true },
    {
      label: t("ws.new") + "…",
      run: () => {
        const name = prompt(t("ws.name"), t("ws.n", { n: workspaces.length + 1 }));
        if (!name) return;
        workspaces = [...workspaces.filter((w) => w.name !== name), { name, ...host.get() }];
        store("nv.paint.workspaces", workspaces);
        toast(t("ws.saved", { name }));
      },
    },
    {
      label: t("ws.delete"),
      disabled: !workspaces.length,
      sub: () => workspaces.map((w) => ({ label: w.name, run: () => ((workspaces = workspaces.filter((x) => x !== w)), store("nv.paint.workspaces", workspaces)) })),
    },
  ];
}
