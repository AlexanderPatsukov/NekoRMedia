// The MCP server's switch, its settings and the person's say: the server itself runs in Rust (src-tauri/src/mcp.rs)
// and hands every tool call here as an "mcp-call" event; the answer goes back with the mcp_result command.
import { invoke } from "../applog";
import { listen } from "@tauri-apps/api/event";
import { isTauri } from "../backend";
import { t, type I18nKey } from "../i18n";
import { dialog, field, h, icon, select, toast } from "../ui";
import { mcpHost } from "./host";
import { INSTRUCTIONS, TOOLS, toolList, type Ctx, type ImageResult, type Mode } from "./tools";

interface Settings {
  on: boolean;
  port: number;
  mode: Mode;
}
interface Info {
  running: boolean;
  port: number;
  token: string;
  url: string;
  exe: string;
  configPath: string;
  error: string | null;
}
const KEY = "nv.mcp";
const DEFAULT_PORT = 47821;
function settings(): Settings {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Settings>;
    return {
      on: v.on === true,
      port: Number.isInteger(v.port) && v.port! > 1023 && v.port! < 65536 ? v.port! : DEFAULT_PORT,
      mode: v.mode === "read" || v.mode === "free" ? v.mode : "ask",
    };
  } catch {
    return { on: false, port: DEFAULT_PORT, mode: "ask" };
  }
}
function store(s: Settings) {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* kept for this run only */
  }
}

let info: Info | null = null;
let listening = false;
async function start(): Promise<Info> {
  const s = settings();
  const i = await invoke<Info>("mcp_start", { port: s.port, tools: toolList(s.mode), instructions: INSTRUCTIONS });
  info = i;
  if (!listening) {
    listening = true;
    await listen<{ id: number; name: string; args: Record<string, unknown> }>("mcp-call", (e) => void answer(e.payload.id, e.payload.name, e.payload.args ?? {}));
  }
  return i;
}
async function stop() {
  await invoke("mcp_stop");
  info = info ? { ...info, running: false } : null;
}

// ------------------------------------------------------------------ one call
let busy: Promise<unknown> = Promise.resolve();
/** calls run one after another: two tools pressing the same screen at once would trip over each other */
function answer(id: number, name: string, args: Record<string, unknown>) {
  busy = busy.then(() => run(name, args).then((result) => invoke("mcp_result", { id, result }).catch(() => {})));
  return busy;
}
const text = (v: unknown) => (typeof v === "string" ? v : v === undefined ? "done" : JSON.stringify(v, null, 1));
async function run(name: string, args: Record<string, unknown>) {
  const mode = settings().mode;
  const tool = TOOLS.find((x) => x.name === name);
  try {
    if (!tool?.run) throw new Error(`no tool ${name}`);
    if (mode === "read" && !tool.read) throw new Error("NekoRMedia lets AI apps only look right now (Settings → AI control)");
    if (tool.app) {
      const cur = mcpHost().current().app;
      if (cur !== tool.app) {
        mcpHost().show(tool.app);
        await new Promise((r) => setTimeout(r, 120));
      }
    }
    activity(t(`mcp.tool.${tool.name}` as I18nKey) === `mcp.tool.${tool.name}` ? tool.title : t(`mcp.tool.${tool.name}` as I18nKey));
    const ctx: Ctx = { mode, ask };
    const out = await tool.run(args, ctx);
    // a picture goes as an image, with its words after it
    if (out && typeof out === "object" && typeof (out as ImageResult).mcpImage === "string") {
      const r = out as ImageResult;
      return { content: [{ type: "image", data: r.mcpImage, mimeType: "image/png" }, ...(r.text ? [{ type: "text", text: r.text }] : [])], isError: false };
    }
    return { content: [{ type: "text", text: text(out) }], isError: false };
  } catch (e) {
    return { content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true };
  }
}

// ------------------------------------------------------------------ the person's say
const ASK_TIMEOUT = 120_000;
/** a dialog in the app: yes or no, and no after two minutes with no answer */
function ask(what: string): Promise<boolean> {
  return new Promise((done) => {
    let answered = false;
    const end = (yes: boolean) => {
      if (answered) return;
      answered = true;
      clearTimeout(timer);
      d.close();
      done(yes);
    };
    const body = h("div", { class: "mcp-askbody" }, h("p", {}, t("mcp.askWhy")), h("p", { class: "mcp-askwhat" }, what));
    const d = dialog(t("mcp.ask"), body, [h("button", { class: "btn", onclick: () => end(false) }, t("mcp.deny")), h("button", { class: "btn primary", onclick: () => end(true) }, t("mcp.allow"))], () => end(false), { cls: "mcp-ask" });
    const timer = setTimeout(() => end(false), ASK_TIMEOUT);
  });
}
/** a small note in the corner while an AI app works, so the person knows the clicks are not theirs */
let badge: HTMLElement | null = null;
let badgeTimer = 0;
function activity(what: string) {
  if (!badge) {
    badge = h("div", { class: "mcp-badge", "aria-live": "polite" });
    document.body.append(badge);
  }
  badge.replaceChildren(icon("sparkle", 13), h("span", {}, `${t("mcp.working")}: ${what}`));
  badge.hidden = false;
  clearTimeout(badgeTimer);
  badgeTimer = window.setTimeout(() => badge && (badge.hidden = true), 4000);
}

// ------------------------------------------------------------------ launch
/** at the app's start: the server comes on when the person left it on */
export async function initMcp() {
  if (!isTauri() || !settings().on) return;
  try {
    const i = await start();
    if (!i.running) toast(t("mcp.failed", { e: i.error ?? "?" }), "error");
  } catch (e) {
    console.warn("mcp", e);
  }
}

// ------------------------------------------------------------------ settings
async function copy(s: string) {
  try {
    await navigator.clipboard.writeText(s);
  } catch {
    const ta = h("textarea", {}, s) as HTMLTextAreaElement;
    document.body.append(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
  toast(t("mcp.copied"));
}
const codeBox = (s: string) => h("div", { class: "mcp-code" }, h("pre", {}, s), h("button", { class: "btn btn-sm", onclick: () => void copy(s) }, t("mcp.copy")));

export async function mcpDialog() {
  if (!isTauri()) return toast(t("mcp.desktopOnly"));
  let s = settings();
  info = info?.running ? info : await invoke<Info>("mcp_info", {});
  const on = h("input", { type: "checkbox", class: "chk", checked: s.on }) as HTMLInputElement;
  const port = h("input", { type: "number", class: "inp", min: "1024", max: "65535", value: String(s.port), style: "width:90px" }) as HTMLInputElement;
  const mode = select([["ask", t("mcp.modeAsk")], ["read", t("mcp.modeRead")], ["free", t("mcp.modeFree")]], s.mode, (v) => void apply({ mode: v as Mode }));
  const state = h("div", { class: "mcp-state" });
  const details = h("div", { class: "mcp-details" });
  const draw = () => {
    const i = info!;
    state.replaceChildren(i.running ? h("span", { class: "mcp-on" }, icon("check", 13), t("mcp.running", { url: i.url })) : i.error ? h("span", { class: "warnline" }, icon("warn", 13), t("mcp.failed", { e: i.error })) : h("span", {}, t("mcp.off")));
    const cmd = `claude mcp add --transport http nekormedia ${i.url} --header "Authorization: Bearer ${i.token}"`;
    const desktop = JSON.stringify({ mcpServers: { nekormedia: { command: i.exe, args: ["--mcp"] } } }, null, 2);
    details.replaceChildren(
      field(t("mcp.key"), h("div", { class: "form-row" }, h("code", { class: "mono-path grow" }, i.token), h("button", { class: "btn btn-sm", onclick: () => void copy(i.token) }, t("mcp.copy")), h("button", { class: "btn btn-sm", onclick: () => void renew() }, t("mcp.newKey")))),
      h("p", { class: "keys-note", style: "margin:0" }, t("mcp.keyNote")),
      h("div", { class: "flabel" }, t("mcp.desktop")),
      codeBox(desktop),
      h("p", { class: "keys-note", style: "margin:0" }, t("mcp.desktopNote")),
      h("div", { class: "flabel" }, t("mcp.code")),
      codeBox(cmd),
      h("p", { class: "keys-note", style: "margin:0" }, t("mcp.otherNote", { url: i.url })),
    );
  };
  async function apply(change: Partial<Settings>) {
    s = { ...s, ...change };
    store(s);
    try {
      if (s.on) await start();
      else await stop();
    } catch (e) {
      info = { ...info!, running: false, error: String(e) };
    }
    draw();
  }
  async function renew() {
    info = await invoke<Info>("mcp_info", { renew: true });
    if (s.on) await start();
    draw();
    toast(t("mcp.newKeyDone"));
  }
  on.addEventListener("change", () => void apply({ on: on.checked }));
  port.addEventListener("change", () => {
    const p = Math.round(+port.value);
    if (p > 1023 && p < 65536) void apply({ port: p });
    else port.value = String(s.port);
  });
  draw();
  const body = h(
    "div",
    { class: "form mcp-form" },
    h("p", { class: "keys-note", style: "margin:0;max-width:60ch" }, t("mcp.explain")),
    h("label", { class: "check-line" }, on, h("span", {}, t("mcp.on"))),
    state,
    field(t("mcp.mode"), mode),
    field(t("mcp.port"), port),
    details,
  );
  // the person's own say over AI apps: MCP can neither see nor touch this dialog (see mcp/ui.ts, OWN)
  const d = dialog(t("mcp.title"), body, [h("button", { class: "btn primary mcp-close", onclick: () => d.close() }, t("dlg.close"))], undefined, { cls: "mcp-own" });
  // closing it is harmless: an AI app may do that much (its close buttons are the only part of it MCP sees)
  d.el.querySelector("header button")?.classList.add("mcp-close");
}
