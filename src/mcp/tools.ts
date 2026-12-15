// The MCP tools: what a neural network (Claude Desktop, Claude Code, any MCP client) can do in the app. Two kinds:
// the general ones work every program the way a person does (the controls on screen, keys, a picture of the window),
// so nothing is out of reach; the data ones read and write a program's document directly, which is faster and exact.
import { api, isTauri } from "../backend";
import { getLang, t } from "../i18n";
import { CMD_INFO, type Cmd } from "../keymap";
import { importPaths } from "../media";
import { clipEnd, sequenceDuration } from "../model";
import { S, edit, emit, linkedOf, setTime } from "../store";
import { mcpHost } from "./host";
import { readLog } from "../logview";
import { click, controlsText, drag, elementOf, labelOf, listControls, pressKeys, reachable, screenText, setValue, typeText } from "./ui";

export type Mode = "read" | "ask" | "free";
export interface Ctx {
  mode: Mode;
  /** asks the person in the app; false when they say no or do not answer */
  ask(what: string): Promise<boolean>;
}
type Json = Record<string, unknown>;
export interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: Json;
  /** changes nothing */
  read?: boolean;
  /** can lose work or reach outside the app */
  destructive?: boolean;
  /** the program shown before it runs */
  app?: "video" | "docs" | "sheets" | "slides";
  run?(a: Json, ctx: Ctx): Promise<unknown> | unknown;
}

// ------------------------------------------------------------------ schema helpers
const str = (description: string, extra: Json = {}) => ({ type: "string", description, ...extra });
const num = (description: string, extra: Json = {}) => ({ type: "number", description, ...extra });
const int = (description: string, extra: Json = {}) => ({ type: "integer", description, ...extra });
const bool = (description: string) => ({ type: "boolean", description });
const obj = (properties: Json, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const optStr = (a: Json, k: string) => (typeof a[k] === "string" && a[k] !== "" ? (a[k] as string) : undefined);
const optNum = (a: Json, k: string) => (typeof a[k] === "number" ? (a[k] as number) : undefined);
function need<T>(v: T | undefined, what: string): T {
  if (v === undefined) throw new Error(`${what} is required`);
  return v;
}

// ------------------------------------------------------------------ safety
/** a button whose words say it deletes, quits, throws work away or goes live */
const RISKY = /удал|delete|remove|очист|clear|стрим|stream|эфир|live|трансл|broadcast|выйти|выход|quit|exit|discard|не сохран|don.t save|overwrite|перезап|replace all|заменить вс|сброс|reset/i;
const norm = (p: string) => p.replace(/\//g, "\\").toLowerCase();
/** writing a file that is there already and is not the document's own: the person says yes first */
async function mayWrite(ctx: Ctx, path: string | undefined, own: string | null) {
  if (!path || !isTauri() || ctx.mode === "free") return;
  if (own && norm(own) === norm(path)) return;
  const [there] = await api.filesExist([path]);
  if (there && !(await ctx.ask(t("mcp.q.overwrite", { path })))) throw new Error("the person said no: the file was not overwritten");
}
const withExt = (p: string | undefined, ext: string) => (p === undefined ? undefined : new RegExp(`\\.${ext}$`, "i").test(p) ? p : `${p}.${ext}`);
const ownPath = (info: { path: string | null }) => info.path;

// ------------------------------------------------------------------ the office programs (loaded when first used)
const docs = async () => (await import("../office/docs")).docsMcp;
const sheets = async () => (await import("../office/sheets")).sheetsMcp;
const slides = async () => (await import("../office/slides")).slidesMcp;
/** the Player, made (not shown) and its library read: it plays under any program */
const music = async () => {
  document.dispatchEvent(new CustomEvent("nv:needApp", { detail: "music" }));
  const m = (await import("../music/panel")).musicMcp;
  await m.ready();
  return m;
};
/** the Converter's queue; its tab is made (not shown) so that the person sees the rows if they look */
const convert = async () => {
  document.dispatchEvent(new CustomEvent("nv:needApp", { detail: "convert" }));
  return import("../convert/jobs");
};
/** the Voice tab's calls; its tab is made (not shown) so that the person sees the voices if they look */
const voice = async () => {
  document.dispatchEvent(new CustomEvent("nv:needApp", { detail: "voice" }));
  return import("../voice/engine");
};
const strs = (a: Json, k: string) => (Array.isArray(a[k]) ? (a[k] as unknown[]).filter((x): x is string => typeof x === "string") : undefined);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** after a click, a key or a typed word: a frame for the page to answer */
const settle = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 60)));

/** the app's short messages (toasts) on screen now */
const toastEls = () => [...document.querySelectorAll<HTMLElement>(".toasts .toast")];
/** what the app said with a toast since `before`: a refusal or a "done" the AI would not see otherwise */
function heard(before: HTMLElement[]): string {
  const said = toastEls()
    .filter((e) => !before.includes(e))
    .map((e) => `${e.classList.contains("error") ? "error: " : ""}${e.innerText.replace(/\s+/g, " ").trim()}`)
    .filter((x) => x && x !== "error: ");
  return said.length ? `\nthe app said: ${said.join(" | ")}` : "";
}

// ------------------------------------------------------------------ the video editor
const r3 = (v: number) => Math.round(v * 1000) / 1000;
function project(clipsToo: boolean, limit = 400) {
  const p = S.project;
  const clips = clipsToo
    ? p.clips
        .slice()
        .sort((a, b) => a.start - b.start)
        .slice(0, limit)
        .map((c) => ({ id: c.id, name: c.name, kind: c.kind, track: c.trackId, start: r3(c.start), end: r3(clipEnd(c)), mediaId: c.mediaId, text: c.text?.content, selected: S.selClips.has(c.id) || undefined }))
    : undefined;
  return {
    name: p.name,
    unsaved: S.dirty,
    sequence: p.seq,
    durationSec: r3(sequenceDuration(p)),
    playheadSec: r3(S.time),
    inOut: [p.inPoint, p.outPoint],
    tracks: p.tracks.map((t) => ({ id: t.id, kind: t.kind, name: t.label || t.name, muted: t.muted || undefined, hidden: t.hidden || undefined, locked: t.locked || undefined })),
    media: p.media.map((m) => ({ id: m.id, name: m.name, kind: m.kind, path: m.path, durationSec: r3(m.duration), size: m.kind === "audio" ? undefined : `${m.width}x${m.height}` })),
    markers: p.markers?.map((m) => ({ sec: r3(m.t), name: m.name })),
    clips,
    moreClips: clipsToo && p.clips.length > limit ? p.clips.length - limit : undefined,
  };
}
const CMDS = Object.keys(CMD_INFO) as Cmd[];
const cmdList = CMDS.map((c) => `${c} (${CMD_INFO[c][1]})`).join("; ");

/** the longest a clip can be: what is left of its video or sound after its start in the file */
function room(c: { kind: string; mediaId?: string; in: number; speed: number }) {
  const m = c.mediaId ? S.project.media.find((x) => x.id === c.mediaId) : undefined;
  if (!m || !(m.duration > 0) || (c.kind !== "video" && c.kind !== "audio")) return Infinity;
  return Math.max(0, m.duration - c.in) / (c.speed || 1);
}

// ------------------------------------------------------------------ the tools
export const TOOLS: Tool[] = [
  // ---- the app as a whole
  {
    name: "app_state",
    title: "What is open",
    description: "The programs in NekoRMedia (video editor, paint, 3D, motion, recording/streaming, vtuber, music, downloads, documents, spreadsheets, presentations), which are open, which one is shown, and which hold unsaved work. Start here.",
    inputSchema: obj({}),
    read: true,
    run: () => ({ ...mcpHost().current(), apps: mcpHost().apps() }),
  },
  {
    name: "app_log",
    title: "The error log",
    description: "The end of the app's error log: errors and warnings of the program and its commands, crashes, and landmarks (start, which tab was opened), oldest first. Use it when something did not work or behaves oddly.",
    inputSchema: obj({ lines: int("how many entries (40)"), errors_only: { type: "boolean", description: "only errors and warnings" } }),
    read: true,
    async run(a) {
      const r = await readLog(Math.max(1, Math.min(500, optNum(a, "lines") ?? 40)), a.errors_only === true);
      return { path: r.path, entries: r.lines.map((l) => `${l.time} ${l.level} [${l.from}] ${l.text}`) };
    },
  },
  {
    name: "open_app",
    title: "Show a program",
    description: "Opens a program and brings it to the front. app is one of the ids that app_state lists (video, paint, model3d, motion, capture, vtuber, music, grab, convert, voice, docs, sheets, slides) or home. For the video editor, tab can be edit, effects or audio.",
    inputSchema: obj({ app: str("program id, or home"), tab: str("video editor only: edit, effects or audio") }, ["app"]),
    async run(a) {
      mcpHost().show(need(optStr(a, "app"), "app"), optStr(a, "tab"));
      await settle();
      return mcpHost().current();
    },
  },
  {
    name: "screenshot",
    title: "Picture of the window",
    description: "A PNG of the app's window as it looks now. Use it to see what the controls in ui_list are, a picture, a timeline or a slide; pass x/y from it to ui_click to press a point on a canvas.",
    inputSchema: obj({}),
    read: true,
  },
  {
    name: "ui_list",
    title: "Controls on screen",
    description:
      "Every button, field, list, tab, menu item and canvas on screen now, one per line: #id role \"label\" (state) in place. An open dialog or menu comes first. Use the #id with ui_click, ui_set, ui_type, ui_drag. Ids stay the same while the control is on screen; list again after the screen changes. query keeps only the lines that contain it.",
    inputSchema: obj({ query: str("words a line must contain, any case"), limit: int("most lines (250)") }),
    read: true,
    run: (a) => controlsText(listControls(optStr(a, "query") ?? "", optNum(a, "limit") ?? 250)),
  },
  {
    name: "ui_read",
    title: "Text on screen",
    description: "The text the window shows now, or only what one control (#id from ui_list) holds, such as a panel or a dialog.",
    inputSchema: obj({ id: int("a control from ui_list; none for the whole window"), max: int("most characters (20000)") }),
    read: true,
    run: (a) => screenText(optNum(a, "id") !== undefined ? elementOf(a.id as number) : undefined, optNum(a, "max") ?? 20000) + (optNum(a, "id") === undefined ? heard([]) : ""),
  },
  {
    name: "ui_click",
    title: "Press a control",
    description:
      "Presses a control from ui_list, as a mouse would. On a canvas or a big area, x and y (CSS pixels from its top-left corner, as in the screenshot) say where. right opens its context menu; double for a double click; modifiers like [\"ctrl\",\"shift\"]. Buttons that delete, quit, throw work away or go live ask the person first.",
    inputSchema: obj({ id: int("the control's #id"), x: num("from its left edge"), y: num("from its top edge"), button: str("left or right", { enum: ["left", "right"] }), double: bool("a double click"), modifiers: { type: "array", items: { type: "string", enum: ["ctrl", "shift", "alt", "meta"] } } }, ["id"]),
    destructive: true,
    async run(a, ctx) {
      const el = reachable(elementOf(need(optNum(a, "id"), "id")));
      const label = labelOf(el);
      if (ctx.mode !== "free" && RISKY.test(label) && !(await ctx.ask(t("mcp.q.press", { label })))) throw new Error("the person said no: not pressed");
      const before = toastEls();
      click(el, { x: optNum(a, "x"), y: optNum(a, "y"), button: a.button === "right" ? "right" : "left", double: a.double === true, modifiers: Array.isArray(a.modifiers) ? (a.modifiers as string[]) : [] });
      await settle();
      return `pressed "${label}"${heard(before)}`;
    },
  },
  {
    name: "ui_set",
    title: "Set a field",
    description: "Sets a field, slider, check box, switch or list from ui_list to a value, as if the person typed or picked it (a list takes an option's value or its text; a check box true or false).",
    inputSchema: obj({ id: int("the control's #id"), value: { type: ["string", "number", "boolean"], description: "the new value" } }, ["id", "value"]),
    async run(a) {
      const before = toastEls();
      const v = setValue(reachable(elementOf(need(optNum(a, "id"), "id"))), a.value as string | number | boolean);
      await settle();
      return `now ${JSON.stringify(v)}${heard(before)}`;
    },
  },
  {
    name: "ui_type",
    title: "Type text",
    description: "Types text where the cursor is, or into the control #id (it is focused first): into a field, a document page, a cell being edited, a slide's text.",
    inputSchema: obj({ text: str("what to type"), id: int("a control to type into") }, ["text"]),
    async run(a) {
      const before = toastEls();
      typeText(need(optStr(a, "text"), "text"), optNum(a, "id") !== undefined ? reachable(elementOf(a.id as number)) : undefined);
      await settle();
      return "typed" + heard(before);
    },
  },
  {
    name: "ui_key",
    title: "Press keys",
    description: "Presses a key or a shortcut, like Enter, Escape, Delete, Ctrl+S, Ctrl+Shift+Z, Space, ArrowLeft, F5. It goes to the control #id when given, else to the one with the focus; the app's shortcuts work as they do for a person.",
    inputSchema: obj({ keys: str("the key or combination, keys joined with +"), id: int("a control to send it to"), times: int("how many times (1)") }, ["keys"]),
    destructive: true,
    async run(a, ctx) {
      const keys = need(optStr(a, "keys"), "keys");
      if (ctx.mode !== "free" && /^(alt\+f4|ctrl\+q|ctrl\+w)$/i.test(keys.replace(/\s/g, "")) && !(await ctx.ask(t("mcp.q.keys", { keys })))) throw new Error("the person said no");
      const el = optNum(a, "id") !== undefined ? reachable(elementOf(a.id as number)) : undefined;
      const before = toastEls();
      for (let i = 0; i < Math.min(200, Math.max(1, optNum(a, "times") ?? 1)); i++) pressKeys(keys, el);
      await settle();
      return "pressed" + heard(before);
    },
  },
  {
    name: "ui_drag",
    title: "Drag",
    description: "Drags with the mouse from a control (at x,y inside it, or its middle) onto another control (to), to a point inside it (to_x,to_y), or by dx,dy pixels: moves clips, keyframes, sliders, shapes on a slide, layers, brush strokes on a canvas.",
    inputSchema: obj({ id: int("where the drag starts"), x: num("from its left"), y: num("from its top"), to: int("the control it ends on"), to_x: num("inside that control, from its left"), to_y: num("inside that control, from its top"), dx: num("or: how far right"), dy: num("or: how far down"), modifiers: { type: "array", items: { type: "string" } } }, ["id"]),
    async run(a) {
      const from = reachable(elementOf(need(optNum(a, "id"), "id")));
      const before = toastEls();
      await drag(from, optNum(a, "x"), optNum(a, "y"), { el: optNum(a, "to") !== undefined ? elementOf(a.to as number) : undefined, x: optNum(a, "to_x"), y: optNum(a, "to_y"), dx: optNum(a, "dx"), dy: optNum(a, "dy") }, Array.isArray(a.modifiers) ? (a.modifiers as string[]) : []);
      await settle();
      return "dragged" + heard(before);
    },
  },
  {
    name: "wait",
    title: "Wait",
    description: "Waits a while (ms, at most 60000), or until text shows on screen (until), for an export, a download or a render to get somewhere.",
    inputSchema: obj({ ms: int("how long, or the most to wait for until (10000)"), until: str("text to wait for"), gone: bool("wait for the text to go instead") }),
    read: true,
    async run(a) {
      const ms = Math.min(60000, Math.max(0, optNum(a, "ms") ?? 10000));
      const until = optStr(a, "until");
      if (!until) {
        await sleep(ms);
        return "waited";
      }
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        if (screenText(undefined, 1e6).toLowerCase().includes(until.toLowerCase()) !== (a.gone === true)) return a.gone ? "gone" : "there";
        await sleep(250);
      }
      return "not yet, after waiting";
    },
  },
  {
    name: "files_list",
    title: "Files in a folder",
    description: "The files in a folder (not its subfolders), with size and time, keeping only names that end with ext when given (like .mp4).",
    inputSchema: obj({ dir: str("the folder's full path"), ext: str("an ending to keep, like .docx") }, ["dir"]),
    read: true,
    run: (a) => api.listFiles(need(optStr(a, "dir"), "dir"), optStr(a, "ext") ?? ""),
  },

  // ---- the video editor
  {
    name: "video_project",
    title: "The video project",
    description: "The editing project: sequence size and frame rate, length, playhead, tracks, media in the bin, markers and (clips: true) every clip with its id, track, start and end in seconds.",
    inputSchema: obj({ clips: bool("list the clips too (true)") }),
    read: true,
    app: "video",
    run: (a) => project(a.clips !== false),
  },
  {
    name: "video_command",
    title: "Editing command",
    description: `Runs one of the video editor's commands, as its shortcut does, on the playhead and the selected clips: ${cmdList}. save, open, new, import and export open the app's own dialogs.`,
    inputSchema: obj({ command: str("the command", { enum: CMDS }) }, ["command"]),
    app: "video",
    async run(a, ctx) {
      const c = need(optStr(a, "command"), "command") as Cmd;
      if (!CMDS.includes(c)) throw new Error(`commands: ${CMDS.join(", ")}`);
      if (ctx.mode !== "free" && (c === "new" || c === "open") && S.dirty && !(await ctx.ask(t("mcp.q.dirty", { cmd: CMD_INFO[c][getLang() === "ru" ? 2 : 1] })))) throw new Error("the person said no");
      mcpHost().commands[c]();
      await settle();
      return { playheadSec: r3(S.time), selected: [...S.selClips], unsaved: S.dirty };
    },
  },
  {
    name: "video_import",
    title: "Import media",
    description: "Adds video, audio or picture files (full paths) to the project's bin, and with place: true puts them on the timeline at the playhead, one after another.",
    inputSchema: obj({ paths: { type: "array", items: { type: "string" }, description: "full paths" }, place: bool("put them on the timeline too") }, ["paths"]),
    app: "video",
    async run(a) {
      const paths = Array.isArray(a.paths) ? (a.paths as string[]) : [];
      if (!paths.length) throw new Error("paths is required");
      const items = await importPaths(paths);
      if (a.place === true && items.length) mcpHost().place(items);
      return { added: items.map((m) => ({ id: m.id, name: m.name, kind: m.kind, durationSec: r3(m.duration) })), placed: a.place === true };
    },
  },
  {
    name: "video_place",
    title: "Put media on the timeline",
    description: "Puts media already in the bin (ids from video_project) on the timeline, one after another from atSec (or the playhead).",
    inputSchema: obj({ mediaIds: { type: "array", items: { type: "string" } }, atSec: num("where, in seconds") }, ["mediaIds"]),
    app: "video",
    run(a) {
      const ids = Array.isArray(a.mediaIds) ? (a.mediaIds as string[]) : [];
      const items = ids.map((id) => S.project.media.find((m) => m.id === id) ?? null);
      const miss = ids.filter((_, i) => !items[i]);
      if (miss.length) throw new Error(`not in the bin: ${miss.join(", ")}`);
      if (optNum(a, "atSec") !== undefined) setTime(Math.max(0, a.atSec as number));
      mcpHost().place(items as NonNullable<(typeof items)[number]>[]);
      return { selected: [...S.selClips] };
    },
  },
  {
    name: "video_edit_clip",
    title: "Change clips",
    description: "Moves, trims or retexts clips by id: start (seconds on the timeline), duration (seconds, at most what is left of the file), track (a track id of the same kind), text (a title's words), name. A video and its own sound move and trim together. Leave out what stays. One undo step.",
    inputSchema: obj({ ids: { type: "array", items: { type: "string" } }, start: num("new start, seconds"), shift: num("or: move by seconds"), duration: num("new length, seconds"), track: str("track id"), text: str("a text clip's words"), name: str("its name") }, ["ids"]),
    app: "video",
    run(a) {
      const ids = Array.isArray(a.ids) ? (a.ids as string[]) : [];
      const clips = ids.map((id) => S.project.clips.find((c) => c.id === id));
      if (!ids.length || clips.some((c) => !c)) throw new Error(`no clip ${ids.filter((_, i) => !clips[i]).join(", ")}`);
      const track = optStr(a, "track") ? S.project.tracks.find((t) => t.id === a.track) : undefined;
      if (optStr(a, "track") && !track) throw new Error(`no track ${String(a.track)}`);
      // where every touched clip ends up: a video and its own sound move and trim together, as on the timeline
      const plan = new Map<string, { start: number; dur: number; trackId: string }>();
      for (const c of clips as NonNullable<(typeof clips)[number]>[]) {
        if (plan.has(c.id)) continue;
        const group = linkedOf(c).filter((x) => !plan.has(x.id));
        let to = c.start;
        if (optNum(a, "start") !== undefined) to = a.start as number;
        if (optNum(a, "shift") !== undefined) to = c.start + (a.shift as number);
        const by = Math.max(to - c.start, -Math.min(...group.map((x) => x.start)));
        for (const x of group) {
          const dur = optNum(a, "duration") !== undefined ? Math.min(Math.max(1 / S.project.seq.fps, a.duration as number), room(x)) : x.dur;
          const onTrack = x.id === c.id && track && (track.kind === "audio") === (c.kind === "audio") ? track.id : x.trackId;
          plan.set(x.id, { start: Math.max(0, x.start + by), dur, trackId: onTrack });
        }
      }
      // a clip may not land on another one: the timeline never lets two share a moment on one track
      const at = (c: (typeof S.project.clips)[number]) => plan.get(c.id) ?? c;
      const eps = 1e-6;
      for (const [id, p] of plan) {
        const hit = S.project.clips.find((o) => o.id !== id && at(o).trackId === p.trackId && at(o).start < p.start + p.dur - eps && p.start < at(o).start + at(o).dur - eps);
        if (hit) {
          const h = at(hit);
          const name = S.project.tracks.find((t) => t.id === p.trackId);
          throw new Error(`nothing changed: ${id} would lie over ${hit.id} "${hit.name}" (${r3(h.start)}–${r3(h.start + h.dur)} s) on track ${name?.label || name?.name || p.trackId}; move it elsewhere, onto another track, or trim or move that clip first`);
        }
      }
      edit(() => {
        for (const c of S.project.clips) {
          const p = plan.get(c.id);
          if (p) Object.assign(c, p);
        }
        for (const c of clips as NonNullable<(typeof clips)[number]>[]) {
          if (typeof a.text === "string" && c.text) {
            c.text.content = a.text;
            c.name = a.text.split("\n")[0].slice(0, 40) || c.name;
          }
          if (optStr(a, "name")) c.name = a.name as string;
        }
      });
      emit("selection");
      return project(true).clips?.filter((c) => ids.includes(c.id));
    },
  },
  {
    name: "video_add_text",
    title: "Add a title",
    description: "Adds a text clip (a title) at atSec or the playhead, with the words given and, if wanted, its length in seconds.",
    inputSchema: obj({ text: str("the words; new lines are kept"), atSec: num("where"), duration: num("how long, seconds") }, ["text"]),
    app: "video",
    async run(a) {
      if (optNum(a, "atSec") !== undefined) setTime(Math.max(0, a.atSec as number));
      document.dispatchEvent(new Event("nv:addText"));
      const id = [...S.selClips][0];
      const c = S.project.clips.find((x) => x.id === id && x.kind === "text");
      if (!c) throw new Error("the title was not added");
      edit(() => {
        c.text!.content = String(a.text ?? "");
        c.name = c.text!.content.split("\n")[0].slice(0, 40) || c.name;
        if (optNum(a, "duration") !== undefined) c.dur = Math.max(0.1, a.duration as number);
      });
      (document.activeElement as HTMLElement | null)?.blur();
      return { id: c.id, start: r3(c.start), end: r3(clipEnd(c)), track: c.trackId };
    },
  },
  {
    name: "video_set",
    title: "Playhead and selection",
    description: "Moves the playhead (sec), selects clips (select: ids; an empty list selects none) and sets the in and out points (in, out in seconds; null clears).",
    inputSchema: obj({ sec: num("playhead, seconds"), select: { type: "array", items: { type: "string" } }, in: { type: ["number", "null"] }, out: { type: ["number", "null"] } }),
    app: "video",
    run(a) {
      if (optNum(a, "sec") !== undefined) setTime(Math.max(0, a.sec as number));
      if (Array.isArray(a.select)) {
        S.selClips = new Set((a.select as string[]).filter((id) => S.project.clips.some((c) => c.id === id)));
        emit("selection");
      }
      if ("in" in a || "out" in a)
        edit(() => {
          if ("in" in a) S.project.inPoint = typeof a.in === "number" ? a.in : null;
          if ("out" in a) S.project.outPoint = typeof a.out === "number" ? a.out : null;
        });
      return { playheadSec: r3(S.time), selected: [...S.selClips], inOut: [S.project.inPoint, S.project.outPoint] };
    },
  },

  // ---- documents
  {
    name: "docs_get",
    title: "The document",
    description: "The open document: file, page size and margins, font, word and page count, templates and saved presets, and its text (or its HTML with html: true, which keeps headings, lists, tables and styles).",
    inputSchema: obj({ html: bool("give HTML instead of plain text"), textToo: bool("include the text (true)") }),
    read: true,
    app: "docs",
    async run(a) {
      const d = await docs();
      return { ...d.info(), [a.html === true ? "html" : "text"]: a.textToo === false ? undefined : d.text(a.html === true) };
    },
  },
  {
    name: "docs_write",
    title: "Write in the document",
    description: "Puts text or HTML in the document: replace (the whole document), append (at the end) or caret (where the cursor is). HTML may use h1-h3, p, b, i, u, ul/ol/li, table, br and inline styles. One undo step.",
    inputSchema: obj({ content: str("text or HTML"), html: bool("content is HTML"), where: str("replace, append or caret", { enum: ["replace", "append", "caret"] }) }, ["content"]),
    app: "docs",
    async run(a, ctx) {
      const where = (optStr(a, "where") ?? "append") as "replace" | "append" | "caret";
      const d = await docs();
      if (where === "replace" && ctx.mode !== "free" && d.info().words > 0 && !(await ctx.ask(t("mcp.q.replaceDoc")))) throw new Error("the person said no");
      d.put(String(a.content ?? ""), a.html === true, where);
      return d.info();
    },
  },
  {
    name: "docs_replace",
    title: "Find and replace",
    description: "Replaces every match of find with by in the document; returns how many.",
    inputSchema: obj({ find: str("text to find"), by: str("what to put instead"), caseSensitive: bool("match case") }, ["find", "by"]),
    app: "docs",
    async run(a) {
      return { replaced: (await docs()).replace(need(optStr(a, "find"), "find"), String(a.by ?? ""), a.caseSensitive === true) };
    },
  },
  {
    name: "docs_file",
    title: "Document file",
    description: "new (template optional: one docs_get lists), open (path: .docx, .doc, .rtf, .odt, .txt, .html), save (to its file, or to path as .docx), pdf (to path). Unsaved work makes the app ask the person before new or open.",
    inputSchema: obj({ action: str("new, open, save or pdf", { enum: ["new", "open", "save", "pdf"] }), path: str("full path"), template: str("for new") }, ["action"]),
    destructive: true,
    app: "docs",
    async run(a, ctx) {
      const d = await docs();
      const path = optStr(a, "path");
      switch (a.action) {
        case "new":
          await d.newDoc(optStr(a, "template"));
          break;
        case "open":
          if (!(await d.open(need(path, "path")))) throw new Error("not opened: the person kept the current document");
          break;
        case "save": {
          const p = withExt(path, "docx");
          await mayWrite(ctx, p, ownPath(d.info()));
          if (!(await d.save(p))) throw new Error(path ? "not saved" : "the document has no file yet: give a path");
          break;
        }
        case "pdf": {
          const p = withExt(need(path, "path"), "pdf")!;
          await mayWrite(ctx, p, null);
          if (!(await d.pdf(p))) throw new Error("not saved");
          return { saved: p };
        }
        default:
          throw new Error("action: new, open, save or pdf");
      }
      return d.info();
    },
  },
  {
    name: "docs_preset",
    title: "Document presets",
    description: "The person's saved looks (page, margins, font, spacing, page numbers): list, apply one by name to the open document, or save the open document's look as a new preset (forNew: new documents start with it).",
    inputSchema: obj({ action: str("list, apply or save", { enum: ["list", "apply", "save"] }), name: str("the preset"), forNew: bool("save: use it for new documents") }, ["action"]),
    app: "docs",
    async run(a) {
      const d = await docs();
      if (a.action === "apply") d.applyPreset(need(optStr(a, "name"), "name"));
      else if (a.action === "save") d.savePreset(need(optStr(a, "name"), "name"), a.forNew === true);
      return d.presets();
    },
  },

  // ---- spreadsheets
  {
    name: "sheets_get",
    title: "Spreadsheet cells",
    description: "The open workbook: its sheets and used ranges, the selection and templates; with range (like A1:D20; none for the used range of the sheet) the cells there: what each shows, its value and its formula.",
    inputSchema: obj({ range: str("A1-style range"), sheet: str("sheet name (the shown one)"), cells: bool("read cells (true)") }),
    read: true,
    app: "sheets",
    async run(a) {
      const s = await sheets();
      return { ...s.info(), ...(a.cells === false ? {} : { cells: s.read(optStr(a, "range"), optStr(a, "sheet")) }) };
    },
  },
  {
    name: "sheets_set",
    title: "Write cells",
    description: "Writes rows of values from a top-left cell (at, like B2): numbers, true/false, null to empty a cell, or text; text that starts with = is a formula (=SUM(A1:A9), English or the app's own function names, ; or , between arguments). Text like 12.5, 15% or a date is read as the person typing it would be. One undo step.",
    inputSchema: obj({ at: str("top-left cell"), values: { type: "array", items: { type: "array", items: {} }, description: "rows, e.g. [[\"Name\",\"Sum\"],[\"Rent\",1200]]" }, sheet: str("sheet name") }, ["at", "values"]),
    app: "sheets",
    async run(a) {
      return (await sheets()).write(need(optStr(a, "at"), "at"), a.values as unknown[][], optStr(a, "sheet"));
    },
  },
  {
    name: "sheets_sheet",
    title: "Sheets and selection",
    description: "select (range, on sheet), show (sheet), add (name), rename (sheet to name). To delete a sheet, use the app's own controls.",
    inputSchema: obj({ action: str("select, show, add or rename", { enum: ["select", "show", "add", "rename"] }), sheet: str("the sheet"), name: str("new name"), range: str("for select") }, ["action"]),
    app: "sheets",
    async run(a) {
      const s = await sheets();
      if (a.action === "select") s.select(need(optStr(a, "range"), "range"), optStr(a, "sheet"));
      else if (a.action === "show") s.switchSheet(need(optStr(a, "sheet"), "sheet"));
      else if (a.action === "add") s.addSheet(optStr(a, "name"));
      else if (a.action === "rename") s.renameSheet(need(optStr(a, "sheet"), "sheet"), need(optStr(a, "name"), "name"));
      else throw new Error("action: select, show, add or rename");
      return s.info();
    },
  },
  {
    name: "sheets_file",
    title: "Workbook file",
    description: "new (template optional, from sheets_get), open (path: .xlsx, .xls, .ods, .csv), save (to its file, or to path: .xlsx, or .csv for the shown sheet), pdf (to path).",
    inputSchema: obj({ action: str("new, open, save or pdf", { enum: ["new", "open", "save", "pdf"] }), path: str("full path"), template: str("for new") }, ["action"]),
    destructive: true,
    app: "sheets",
    async run(a, ctx) {
      const s = await sheets();
      const path = optStr(a, "path");
      switch (a.action) {
        case "new":
          await s.newBook(optStr(a, "template"));
          break;
        case "open":
          if (!(await s.open(need(path, "path")))) throw new Error("not opened: the person kept the current workbook");
          break;
        case "save": {
          const p = path && /\.csv$/i.test(path) ? path : withExt(path, "xlsx");
          await mayWrite(ctx, p, ownPath(s.info()));
          if (!(await s.save(p))) throw new Error(path ? "not saved" : "the workbook has no file yet: give a path");
          break;
        }
        case "pdf": {
          const p = withExt(need(path, "path"), "pdf")!;
          await mayWrite(ctx, p, null);
          if (!(await s.pdf(p))) throw new Error("not saved");
          return { saved: p };
        }
        default:
          throw new Error("action: new, open, save or pdf");
      }
      return s.info();
    },
  },

  // ---- presentations
  {
    name: "slides_get",
    title: "The presentation",
    description: "The open presentation: slides with titles, layouts and designs; with slide (a number from 1) that slide's shapes (id, placeholder, kind, position and size in points, text), notes and transition.",
    inputSchema: obj({ slide: int("a slide, from 1") }),
    read: true,
    app: "slides",
    async run(a) {
      const s = await slides();
      return { ...s.info(), ...(optNum(a, "slide") !== undefined ? { slide: s.slide(a.slide as number) } : {}) };
    },
  },
  {
    name: "slides_text",
    title: "Text on a slide",
    description: "Sets the text of a shape (by its id from slides_get, or a placeholder like title, ctrTitle, body, subTitle), a line per paragraph, keeping its look; or with shape left out, adds a text box (x, y, w, h in points, size in pt).",
    inputSchema: obj({ slide: int("from 1; the shown one when left out"), shape: { type: ["integer", "string"], description: "shape id or placeholder" }, text: str("the text, new lines make paragraphs"), x: num("new box"), y: num("new box"), w: num("new box"), h: num("new box"), size: num("new box: font size") }, ["text"]),
    app: "slides",
    async run(a) {
      const s = await slides();
      const text = String(a.text ?? "");
      if (a.shape === undefined || a.shape === null || a.shape === "") return { added: s.addText(optNum(a, "slide"), text, { x: optNum(a, "x"), y: optNum(a, "y"), w: optNum(a, "w"), h: optNum(a, "h"), size: optNum(a, "size") }) };
      s.setText(optNum(a, "slide"), a.shape as number | string, text);
      return "done";
    },
  },
  {
    name: "slides_shape",
    title: "Move or remove a shape",
    description: "Moves or resizes a shape (x, y, w, h in points) or removes it (remove: true).",
    inputSchema: obj({ slide: int("from 1"), shape: { type: ["integer", "string"] }, x: num(""), y: num(""), w: num(""), h: num(""), remove: bool("remove it") }, ["shape"]),
    app: "slides",
    async run(a) {
      const s = await slides();
      if (a.remove === true) s.removeShape(optNum(a, "slide"), a.shape as number | string);
      else s.moveShape(optNum(a, "slide"), a.shape as number | string, { x: optNum(a, "x"), y: optNum(a, "y"), w: optNum(a, "w"), h: optNum(a, "h") });
      return "done";
    },
  },
  {
    name: "slides_slide",
    title: "Slides",
    description: "add (after slide, with a layout name from slides_get), duplicate, remove, move (slide to position to), hide or show (hidden), go (show it), notes (the speaker's notes), transition (fade, push, wipe, cover, split, zoom or none; slide \"all\" for every slide).",
    inputSchema: obj({ action: str("what to do", { enum: ["add", "duplicate", "remove", "move", "hide", "go", "notes", "transition"] }), slide: { type: ["integer", "string"], description: "from 1 (or all, for transition)" }, to: int("move: new position"), layout: str("add: layout name"), hidden: bool("hide: true or false"), notes: str("notes: the text"), transition: str("transition: the kind, or none") }, ["action"]),
    app: "slides",
    async run(a, ctx) {
      const s = await slides();
      const n = typeof a.slide === "number" ? a.slide : undefined;
      switch (a.action) {
        case "add":
          return { slide: s.addSlide(n, optStr(a, "layout")) };
        case "duplicate":
          return { slide: s.duplicate(n) };
        case "remove":
          if (ctx.mode !== "free" && !(await ctx.ask(t("mcp.q.removeSlide", { n: n ?? s.info().current })))) throw new Error("the person said no");
          s.remove(n);
          break;
        case "move":
          s.move(need(n, "slide"), need(optNum(a, "to"), "to"));
          break;
        case "hide":
          s.hide(n, a.hidden !== false);
          break;
        case "go":
          s.go(need(n, "slide"));
          break;
        case "notes":
          s.setNotes(n, String(a.notes ?? ""));
          break;
        case "transition": {
          const t = optStr(a, "transition");
          s.setTransition(a.slide === "all" ? "all" : n, !t || t === "none" ? null : (t as never));
          break;
        }
        default:
          throw new Error("unknown action");
      }
      return s.info();
    },
  },
  {
    name: "slides_file",
    title: "Presentation file",
    description: "new (design: the place, from 1, of one of the designs slides_get lists), open (path: .pptx, .ppsx, .potx), save (to its file, or to path as .pptx), pdf (to path).",
    inputSchema: obj({ action: str("new, open, save or pdf", { enum: ["new", "open", "save", "pdf"] }), path: str("full path"), design: int("for new: 1 is the first design slides_get lists") }, ["action"]),
    destructive: true,
    app: "slides",
    async run(a, ctx) {
      const s = await slides();
      const path = optStr(a, "path");
      switch (a.action) {
        case "new":
          await s.newDeck((optNum(a, "design") ?? 1) - 1);
          break;
        case "open":
          if (!(await s.open(need(path, "path")))) throw new Error("not opened: the person kept the current presentation");
          break;
        case "save": {
          const p = withExt(path, "pptx");
          await mayWrite(ctx, p, ownPath(s.info()));
          if (!(await s.save(p))) throw new Error(path ? "not saved" : "the presentation has no file yet: give a path");
          break;
        }
        case "pdf": {
          const p = withExt(need(path, "path"), "pdf")!;
          await mayWrite(ctx, p, null);
          if (!(await s.pdf(p))) throw new Error("not saved");
          return { saved: p };
        }
        default:
          throw new Error("action: new, open, save or pdf");
      }
      return s.info();
    },
  },
  // ---- the Player (music): works it by its data, wherever the person is in the app
  {
    name: "music_state",
    title: "The Player",
    description: "What plays (track or web video, time, paused), volume, shuffle, repeat, speed, what is queued next, how many tracks the library has, its folders, the playlists, the last web search, and whether the desktop widget and the small player are open.",
    inputSchema: obj({}),
    read: true,
    run: async () => (await music()).state(),
  },
  {
    name: "music_find",
    title: "Find tracks",
    description: "Finds tracks in the whole library, or in one playlist, by words of their title, artist, album or file name (every word must be there; empty query: all). Gives each track's path (for music_play and music_playlist), its length and the playlists it is in. No scrolling needed.",
    inputSchema: obj({ query: str("words to look for; empty for all"), playlist: str("a playlist's name: look only there"), limit: int("most tracks given (30)") }),
    read: true,
    async run(a) {
      return (await music()).find(optStr(a, "query") ?? "", optStr(a, "playlist"), Math.max(1, Math.min(500, optNum(a, "limit") ?? 30)));
    },
  },
  {
    name: "music_play",
    title: "Play music",
    description: "Plays local tracks. when now (default): the queue becomes the playlist named (or the whole library, or the tracks the query finds there) and plays track n of it (its number in music_playlist show), or path, or the first, or a random one with shuffle: true; with the Player on screen it shows that playlist with the track in sight. when next or end: path (or the tracks query finds) go right after what plays, or at the end of the queue. A web video playing stops. To move within what plays use music_queue.",
    inputSchema: obj({
      n: int("a track's number in the playlist (1 is the first)"),
      path: str("a track's path from music_find"),
      query: str("words: the tracks that have them"),
      playlist: str("a playlist's name"),
      shuffle: bool("shuffle on or off"),
      when: str("now, next or end", { enum: ["now", "next", "end"] }),
    }),
    async run(a) {
      return (await music()).play({ n: optNum(a, "n"), path: optStr(a, "path"), query: optStr(a, "query"), playlist: optStr(a, "playlist"), shuffle: typeof a.shuffle === "boolean" ? a.shuffle : undefined, when: optStr(a, "when") as "now" | "next" | "end" | undefined });
    },
  },
  {
    name: "music_control",
    title: "Player controls",
    description: "Works what plays (a track, or the web video on screen): toggle, play, pause, next, prev, seek (value: seconds), volume (value: 0 to 100), mute (on: true or false), shuffle (on), repeat (value: 0 off, 1 all, 2 one), speed (value: 0.5 to 2). widget opens or closes the desktop widget (a small always-on-top window with the controls; on: true or false), mini the small player over every tab. Gives the Player's state after.",
    inputSchema: obj(
      {
        action: str("what to do", { enum: ["toggle", "play", "pause", "next", "prev", "seek", "volume", "mute", "shuffle", "repeat", "speed", "widget", "mini"] }),
        value: num("for seek, volume, repeat, speed"),
        on: bool("for mute, shuffle, widget, mini (left out: switch it)"),
      },
      ["action"],
    ),
    async run(a) {
      return (await music()).control({ action: need(optStr(a, "action"), "action"), value: optNum(a, "value"), on: typeof a.on === "boolean" ? a.on : undefined });
    },
  },
  {
    name: "music_playlist",
    title: "Playlists",
    description: "list (every playlist), show (a playlist's tracks, numbered, 50 at a time from from_n; the playing one marked), create (name; tracks optional), add (tracks to playlist), remove (tracks from playlist), rename (playlist to name), delete (the list only; its files stay). Tracks are paths (from music_find) or a query (in the library, or in the playlist from).",
    inputSchema: obj(
      {
        action: str("what to do", { enum: ["list", "show", "create", "add", "remove", "rename", "delete"] }),
        playlist: str("the playlist's name"),
        name: str("for create and rename"),
        paths: { type: "array", items: { type: "string" }, description: "tracks' paths" },
        query: str("words: the tracks that have them"),
        from: str("a playlist to take the query's tracks from (else the library)"),
        from_n: int("for show: the number to start from (1)"),
        limit: int("for show: how many (50)"),
      },
      ["action"],
    ),
    async run(a, ctx) {
      const m = await music();
      const action = need(optStr(a, "action"), "action");
      if (action === "delete" && ctx.mode !== "free") {
        const p = m.find("", optStr(a, "playlist"), 1);
        if (!(await ctx.ask(t("mcp.q.delPlaylist", { name: p.in })))) throw new Error("the person said no: the playlist stays");
      }
      return m.playlist({ action, playlist: optStr(a, "playlist"), name: optStr(a, "name"), paths: strs(a, "paths"), query: optStr(a, "query"), from: optStr(a, "from"), from_n: optNum(a, "from_n"), limit: optNum(a, "limit") });
    },
  },
  {
    name: "music_show",
    title: "Show in the Player",
    description: "Brings the Player to the front showing a playlist (by its name), or library, queue, recent, albums, home or web, with track n selected and scrolled into sight (else the playing one). Only for the person to see: playing needs no view (music_play, music_queue).",
    inputSchema: obj({ view: str("a playlist's name, or library, queue, recent, albums, home, web"), n: int("a track's number in it to select") }, ["view"]),
    read: true,
    async run(a) {
      const m = await music();
      mcpHost().show("music");
      await sleep(150);
      return m.show(need(optStr(a, "view"), "view"), optNum(a, "n"));
    },
  },
  {
    name: "music_queue",
    title: "The queue",
    description: "What plays in order (a playlist started with music_play, shuffled or not): list gives the tracks numbered (around the playing one, or from from_n; the playing one marked), jump plays track n of it, remove takes track n out. next and prev are in music_control.",
    inputSchema: obj(
      {
        action: str("list, jump or remove", { enum: ["list", "jump", "remove"] }),
        n: int("for jump and remove: a number from list"),
        from_n: int("for list: the number to start from"),
        limit: int("for list: how many (30)"),
      },
      ["action"],
    ),
    async run(a) {
      return (await music()).queue({ action: need(optStr(a, "action"), "action"), n: optNum(a, "n"), from_n: optNum(a, "from_n"), limit: optNum(a, "limit") });
    },
  },
  {
    name: "music_web",
    title: "YouTube and SoundCloud",
    description: "search (query: words or a link; site youtube or soundcloud) gives numbered results; results gives them again; watch plays result n in the Player (YouTube's own player, music_control works it); close stops it; download saves result n into the library, and into playlist when named (in the Player's format, MP3 or MP4). Needs yt-dlp (the app offers to get it).",
    inputSchema: obj(
      {
        action: str("what to do", { enum: ["search", "results", "watch", "close", "download"] }),
        query: str("for search"),
        site: str("youtube or soundcloud", { enum: ["youtube", "soundcloud"] }),
        n: int("a result's number (1 is the first)"),
        playlist: str("for download: a playlist's name"),
      },
      ["action"],
    ),
    async run(a) {
      // a video is to be seen: the Player comes to the front for it
      if (a.action === "watch") mcpHost().show("music");
      return (await music()).web({ action: need(optStr(a, "action"), "action"), query: optStr(a, "query"), site: optStr(a, "site") as "youtube" | "soundcloud" | undefined, n: optNum(a, "n"), playlist: optStr(a, "playlist") });
    },
  },
  // ---------------------------------------------------------------- the Converter (works without coming to the front)
  {
    name: "convert_formats",
    title: "What files can become",
    description:
      "For files and folders (every supported file inside): what each is (video, audio, image, anim, doc, book, csv, deck), its length, size and picture size, the formats it can be converted to, and whether it can be compressed to a size. Files already in the Converter's list also show how their conversion went (state, outputs, error).",
    inputSchema: obj({ paths: { type: "array", items: { type: "string" }, description: "full paths of files or folders" } }, ["paths"]),
    read: true,
    async run(a) {
      const paths = need(strs(a, "paths"), "paths");
      const J = await convert();
      const listed = new Map((await J.rowsFor(paths)).map((r) => [r.path.toLowerCase(), r]));
      return (await J.inspect(paths)).map((r) => {
        const job = listed.get(r.path.toLowerCase());
        return {
          path: r.path,
          kind: r.facts?.kind ?? null,
          error: r.facts ? undefined : r.error,
          durationSec: r.dur > 0 ? r3(r.dur) : undefined,
          sizeBytes: r.size || undefined,
          picture: r.w && r.h ? `${r.w}x${r.h}` : undefined,
          to: J.targets(r),
          compress: J.canCompress(r),
          inConverter: job ? J.report(job) : undefined,
        };
      });
    },
  },
  {
    name: "convert_run",
    title: "Convert files",
    description:
      "Converts files (or every supported file in folders) with the Converter and waits for the result (up to wait seconds, 240 by default; longer ones go on in the app). Either format (one of what convert_formats lists: mp4, webm, mkv, mov, gif, webp, mp3, m4a, ogg, opus, flac, wav, png, jpg, avif, heic, bmp, tiff, ico, pdf, html, txt, csv, xlsx), or action: compress (a video to an MP4 of at most mb megabytes), audio (the sound as format, mp3 by default), gif (a part of a video from start to end seconds; fps 15 and width 480 by default; format webp for an animated WebP). Files are written next to the originals (or into folder) as new files: name (compressed).mp4, name.mp3; nothing is ever overwritten.",
    inputSchema: obj(
      {
        paths: { type: "array", items: { type: "string" }, description: "full paths of files or folders" },
        format: str("the format to make"),
        action: str("compress, audio or gif", { enum: ["compress", "audio", "gif"] }),
        mb: num("for compress: the most megabytes the file may have"),
        start: num("for gif: where the part starts, in seconds"),
        end: num("for gif: where it ends, in seconds"),
        fps: num("for gif: frames a second (15)"),
        width: int("for gif: width in pixels (480)"),
        folder: str("a folder to write into instead of next to the originals"),
        wait: num("seconds to wait for the result (240; at most 600)"),
      },
      ["paths"],
    ),
    async run(a) {
      const paths = need(strs(a, "paths"), "paths");
      if (!optStr(a, "format") && !optStr(a, "action")) throw new Error("give a format or an action");
      const J = await convert();
      return J.runPaths(paths, {
        format: optStr(a, "format"),
        action: optStr(a, "action") as "compress" | "audio" | "gif" | undefined,
        mb: optNum(a, "mb"),
        start: optNum(a, "start"),
        end: optNum(a, "end"),
        fps: optNum(a, "fps"),
        width: optNum(a, "width"),
        dir: optStr(a, "folder"),
        wait: optNum(a, "wait"),
      });
    },
  },
  // ---------------------------------------------------------------- the Voice tab (works without coming to the front)
  {
    name: "voice_list",
    title: "Voices",
    description:
      "The voices in the Voice tab (RVC models the person added, and instant clones made from a recording) and whether the voice engine is downloaded. Each voice has an id for voice_convert, a name, a kind (rvc, instant, trained), its usual pitch in semitones and whether it has an index (without one an RVC voice sounds less like the original). An instant voice runs on Seed-VC, a separate download (instantEngine says whether it is there; the person downloads it in the Voice tab), and has no pitch shift. A trained voice is an RVC model the person trained here; training says what is training now (re-voicing and the live voice wait for it).",
    inputSchema: obj({}),
    read: true,
    async run() {
      const E = await voice();
      const i = await E.info();
      const vs = i.installed ? await E.refresh() : [];
      const seed = i.installed ? await E.seedInfo().catch(() => null) : null;
      const tr = await E.trainState().catch(() => null);
      return {
        training: tr?.running ? { name: tr.name, stage: tr.stage, epoch: tr.epoch, epochs: tr.epochs, minutesLeft: tr.eta != null ? Math.round(tr.eta / 60) : undefined } : null,
        instantEngine: { installed: !!seed?.installed, installing: !!seed?.installing, source: seed?.source, license: seed?.license },
        engine: { installed: i.installed, installing: i.installing, folder: i.root, gpu: i.health?.cuda ? (i.health.gpu ?? i.gpu) : i.installed ? "none (processor)" : i.gpu || "none" },
        voices: vs.map((v) => ({ id: v.id, name: v.name, kind: v.kind, pitch: v.pitch, index: v.index })),
      };
    },
  },
  {
    name: "voice_convert",
    title: "Re-voice a file",
    description:
      "Replaces the voice in a sound or video file with one of the voices (an id from voice_list) and waits for the result (up to wait seconds, 300 by default; longer ones go on in the app). pitch moves it in semitones (-12..12; about +12 for a man's voice into a woman's), similarity is 0..1 (0.75), separate takes the voice out of the music first and mixes the music back (for songs). A video stays a video with the new sound. The result is a new file next to the original (or in folder): name (voice Name).mp4; nothing is overwritten. Needs the voice engine (voice_list says whether it is downloaded; the person downloads it in the Voice tab).",
    inputSchema: obj(
      {
        path: str("full path of the sound or video file"),
        voice: str("voice id from voice_list"),
        pitch: int("semitones, -12..12 (the voice's own pitch by default)"),
        similarity: num("0..1, how much like the voice (0.75)"),
        separate: { type: "boolean", description: "take the voice out of the music first (for songs)" },
        folder: str("a folder to write into instead of next to the original"),
        wait: num("seconds to wait for the result (300; at most 900)"),
      },
      ["path", "voice"],
    ),
    async run(a) {
      const E = await voice();
      if (!(await E.info()).installed) throw new Error("the voice engine is not downloaded: the person downloads it in the Voice tab");
      await E.refresh();
      const id = need(optStr(a, "voice"), "voice");
      const v = E.byId(id) ?? E.list().find((x) => x.name.toLowerCase() === id.toLowerCase());
      if (!v) throw new Error(`no voice ${id}: voice_list lists them`);
      const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
      const { tagFor } = await import("../voice/file");
      const r = await E.fileRun(
        {
          input: need(optStr(a, "path"), "path"),
          voice: v.id,
          pitch: Math.round(clamp(optNum(a, "pitch") ?? v.pitch, -24, 24)),
          indexRate: clamp(optNum(a, "similarity") ?? 0.75, 0, 1),
          protect: 0.33,
          separate: a.separate === true,
          folder: optStr(a, "folder") ?? "",
          tag: tagFor(v.name),
        },
        clamp(optNum(a, "wait") ?? 300, 1, 900),
      );
      if ("stillRunning" in r) return { output: r.output, stillRunning: true, note: "it goes on in the app; the file appears when it is done" };
      if (r.cancelled) throw new Error("cancelled");
      if (!r.ok) throw new Error(`${r.code}: ${r.error}`);
      return { output: r.output, sizeBytes: r.size };
    },
  },
  {
    name: "voice_live",
    title: "Live voice",
    description:
      "The live voice changer: the person's microphone changed into one of the voices while Discord, a game or a call listens to it. on true starts it (with voice, an id from voice_list, or the last one; voice \"none\" uses no voice model, only the effects), on false stops it and the microphone sounds as before; without on it only changes the given settings and reports the state. pitch is in semitones (-12..12), similarity 0..1, volume 0..2. effect is a ready mix with no model, on top of the voice or alone: none, robot, demon, chipmunk, giant, alien, radio, megaphone, cave, hall. The state says off, starting, waiting (no program listens to the microphone yet), on or error, with the latency in ms. Needs the voice engine and the microphone effect, which the person puts on in the Voice tab (it asks for the administrator).",
    inputSchema: obj(
      {
        on: { type: "boolean", description: "start (true) or stop (false); leave out to only change settings or read the state" },
        voice: str("voice id from voice_list"),
        pitch: int("semitones, -12..12"),
        similarity: num("0..1, how much like the voice"),
        volume: num("0..2, the changed voice's loudness"),
        effect: { type: "string", enum: ["none", "robot", "demon", "chipmunk", "giant", "alien", "radio", "megaphone", "cave", "hall"], description: "a ready effect mix (no model)" },
      },
      [],
    ),
    async run(a) {
      const E = await voice();
      const L = await import("../voice/live");
      const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
      const change: Partial<import("../voice/live").LiveOpts> = {};
      const p = optNum(a, "pitch");
      if (p !== undefined) change.pitch = Math.round(clamp(p, -24, 24));
      const sim = optNum(a, "similarity");
      if (sim !== undefined) change.indexRate = clamp(sim, 0, 1);
      const vol = optNum(a, "volume");
      if (vol !== undefined) change.volume = clamp(vol, 0, 2);
      const fxName = optStr(a, "effect");
      if (fxName) {
        if (!(fxName in L.PRESETS)) throw new Error(`no effect ${fxName}`);
        change.fx = L.presetFx(fxName, L.opts.fx.denoise);
      }
      const id = optStr(a, "voice");
      if (id === "none") change.voice = "";
      else if (id) {
        await E.refresh();
        const v = E.byId(id) ?? E.list().find((x) => x.name.toLowerCase() === id.toLowerCase());
        if (!v) throw new Error(`no voice ${id}: voice_list lists them`);
        change.voice = v.id;
        if (p === undefined && v.pitch) change.pitch = v.pitch;
      }
      const why = { unsupported: "the live voice works on Windows only", noEffect: "the microphone effect is not on: the person puts it on in the Voice tab (Live voice)", effectOld: "the microphone effect is an old version: the person updates it in the Voice tab (Live voice)" };
      try {
        if (a.on === true) {
          const model = (change.voice ?? L.opts.voice) !== "";
          if (model && !(await E.info()).installed) throw new Error("the voice engine is not downloaded: the person downloads it in the Voice tab");
          if (model) await E.ensure();
          const fx = await L.effectState();
          if (fx !== "ok") throw new Error(why[fx]);
          await L.liveStart(change);
        } else if (a.on === false) {
          await L.liveStop();
        } else if (Object.keys(change).length) {
          if (change.voice !== undefined && change.voice !== L.opts.voice && (await L.liveState()).meter.state !== "off") await L.liveStart(change);
          else await L.liveSet(change);
        }
      } catch (e) {
        const s = e instanceof Error ? e.message : String(e);
        if (s.startsWith("the ")) throw e;
        throw new Error(`${L.liveErr(e)} (${s})`);
      }
      const { meter, opts } = await L.liveState();
      return {
        state: meter.state,
        voice: opts.voice ? (E.byId(opts.voice)?.name ?? opts.voice) : "none",
        effect: Object.keys(L.PRESETS).find((k) => JSON.stringify(L.presetFx(k, opts.fx.denoise)) === JSON.stringify(opts.fx)) ?? "custom",
        pitch: opts.pitch,
        similarity: opts.indexRate,
        volume: opts.volume,
        latencyMs: meter.state === "on" ? Math.round(meter.latencyMs) : undefined,
        fallingBehind: meter.late || undefined,
        error: meter.error || undefined,
      };
    },
  },
];

/** what the server tells the client the app is and how to work it */
export const INSTRUCTIONS = `NekoRMedia is a desktop media suite on the person's Windows computer: a video editor, paint, 3D, motion graphics, screen recording and streaming, a vtuber avatar, a music player, a downloader, a file converter, a voice changer, and office programs for documents, spreadsheets and presentations.
Start with app_state, then open_app for the program you need. The docs_, sheets_, slides_ and video_ tools read and change a document directly; the music_ tools work the music player (find, play, the queue, playlists, YouTube, the desktop widget) without opening it or scrolling its lists; music_show puts a playlist on screen; convert_formats and convert_run turn files into other formats (video, sound, GIF, pictures, PDF) without bringing the window forward; voice_list and voice_convert replace the voice in a song, a recording or a video with one of the person's voices, and voice_live changes the person's microphone into one of them live (for calls and games). Anything else (every button, menu, dialog, setting and canvas in every program) is reachable with ui_list, then ui_click / ui_set / ui_type / ui_key / ui_drag, and screenshot shows the window. List the controls again after the screen changes.
The person is working in the app too: keep to what they asked. Some steps (overwriting a file, deleting, quitting, going live) ask them in the app first; if they say no, do not try another way.`;

/** the list the server hands to clients */
export function toolList(mode: Mode) {
  return TOOLS.filter((t) => mode !== "read" || t.read).map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: { title: t.title, readOnlyHint: !!t.read, destructiveHint: !t.read && !!t.destructive, openWorldHint: false },
  }));
}
