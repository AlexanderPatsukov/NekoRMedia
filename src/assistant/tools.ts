// The Assistant's tools: one list for the whole Assistant. The app's own come straight from MCP's list (the same code:
// a tool added to MCP is the Assistant's too), called here without HTTP; the browser's are the Assistant's alone (AI
// apps outside never get them: they move between the person's tabs and close them).
import { invoke } from "../applog";
import { t, type I18nKey } from "../i18n";
import { mcpHost } from "../mcp/host";
import { TOOLS as MCP, type Ctx, type ImageResult, type Mode } from "../mcp/tools";
import type { ToolGroup } from "./prefs";

type Json = Record<string, unknown>;
/** what a tool gets besides its arguments */
export interface ToolCtx extends Ctx {
  /** the person asked from a private tab: its tabs are seen */
  priv: boolean;
  signal: AbortSignal;
}
export interface ATool {
  name: string;
  description: string;
  parameters: Json;
  /** changes nothing */
  read?: boolean;
  /** can lose work or reach outside the app */
  destructive?: boolean;
  group: ToolGroup;
  /** the program shown before it runs */
  app?: string;
  run(a: Json, ctx: ToolCtx): Promise<unknown> | unknown;
  /** the line the person sees in the talk once it ran ("Closed 4 tabs") */
  line?(a: Json, out: unknown): string;
}
/** what a call comes to: words for the model, a line for the person, a picture when there is one */
export interface ToolOut {
  text: string;
  line: string;
  ok: boolean;
  image?: string;
}

const tt = (k: string, p?: Record<string, string | number>) => t(k as I18nKey, p);
const str = (description: string, extra: Json = {}) => ({ type: "string", description, ...extra });
const int = (description: string) => ({ type: "integer", description });
const bool = (description: string) => ({ type: "boolean", description });
const obj = (properties: Json, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const optStr = (a: Json, k: string) => (typeof a[k] === "string" && a[k] !== "" ? (a[k] as string) : undefined);
const optNum = (a: Json, k: string) => (typeof a[k] === "number" ? (a[k] as number) : undefined);
const nums = (a: Json, k: string) => (Array.isArray(a[k]) ? (a[k] as unknown[]).map(Number).filter((x) => Number.isInteger(x)) : typeof a[k] === "number" ? [a[k] as number] : []);
const browser = async () => {
  const b = (await import("../browser/panel")).browserAsst;
  await b.ready();
  return b;
};
const hostOf = (u: string) => {
  try {
    return new URL(u).hostname.replace(/^www\./, "");
  } catch {
    return u;
  }
};

// ------------------------------------------------------------------ the browser (the Assistant's own)
const BROWSER: ATool[] = [
  {
    name: "browser_tabs",
    group: "browser",
    description:
      "Every tab in the Browser: id, address, title, the group it is in, pinned, active (shown), audible (playing sound), asleep, loading. Look here first to answer about tabs, to find a tab of a site that is open already, or to decide which tabs to close.",
    parameters: obj({}),
    read: true,
    async run(_a, ctx) {
      return (await browser()).tabs(ctx.priv);
    },
    line: (_a, out) => tt("as.line.tabs", { n: Array.isArray(out) ? out.length : 0 }),
  },
  {
    name: "browser_switch",
    group: "browser",
    description: "Shows a tab (makes it the active one) by its id from browser_tabs.",
    parameters: obj({ tabId: int("the tab's id") }, ["tabId"]),
    async run(a, ctx) {
      return (await browser()).switchTo(optNum(a, "tabId") ?? -1, ctx.priv);
    },
    line: (_a, out) => tt("as.line.switch", { t: (out as { title?: string })?.title || "?" }),
  },
  {
    name: "browser_close",
    group: "browser",
    description:
      "Closes one or more tabs by their ids from browser_tabs. They go to the reopen list (Ctrl+Shift+T brings them back), so no need to ask. When the person names tabs by what they show, read browser_tabs and decide by title and address (read a page with browser_read when unsure); after closing, list what was closed and mention Ctrl+Shift+T.",
    parameters: obj({ tabIds: { type: "array", items: { type: "integer" }, description: "the tabs' ids" } }, ["tabIds"]),
    async run(a, ctx) {
      return (await browser()).close(nums(a, "tabIds"), ctx.priv);
    },
    line: (_a, out) => {
      const c = (out as { closed?: { title: string }[] })?.closed ?? [];
      return tt("as.line.close", { n: c.length, list: c.map((x) => x.title || "?").slice(0, 6).join(", ") });
    },
  },
  {
    name: "browser_open",
    group: "browser",
    description:
      'Opens an address, or searches for words with the browser\'s search engine, and waits for the page to load. where: "existing" (the default) uses a tab already open on that site and goes to the address there instead of opening the site a second time ("find a cat video on YouTube" with YouTube open: open https://www.youtube.com/results?search_query=cat in it); "current" uses the shown tab; "new" a new tab. The tab is shown. front true also brings the Browser in front of the person (default true unless the person is in the Browser already).',
    parameters: obj({ url: str("an address (example.com, https://…) or words to search for"), where: str("existing, current or new", { enum: ["existing", "current", "new"] }), front: bool("bring the Browser to the front") }, ["url"]),
    async run(a, ctx) {
      const b = await browser();
      const where = a.where === "current" || a.where === "new" ? a.where : "existing";
      const r = await b.open(optStr(a, "url") ?? "", where, ctx.priv);
      if (a.front !== false) mcpHost().show("browser");
      return r;
    },
    line: (_a, out) => {
      const r = out as { url?: string; reused?: boolean };
      return tt(r?.reused ? "as.line.openThere" : "as.line.open", { site: hostOf(r?.url ?? "") });
    },
  },
  ...(["back", "forward", "reload"] as const).map(
    (what): ATool => ({
      name: `browser_${what}`,
      group: "browser",
      description: `${what === "reload" ? "Reloads" : `Goes ${what} in`} a tab (the shown one without tabId).`,
      parameters: obj({ tabId: int("a tab's id; leave out for the shown tab") }),
      async run(a, ctx) {
        return (await browser()).nav(optNum(a, "tabId"), what, ctx.priv);
      },
      line: () => tt(`as.line.${what}`),
    }),
  ),
  {
    name: "browser_group",
    group: "browser",
    description:
      "Tab groups. With tabIds: puts those tabs in the group named `group` (when it exists) or in a new group named `name`. Without tabIds: renames the group `group` to `name`. color is one of grey, blue, red, yellow, green, pink, purple, cyan, orange.",
    parameters: obj({ tabIds: { type: "array", items: { type: "integer" } }, group: str("an existing group's name"), name: str("the new group's name, or the new name"), color: str("the group's colour") }),
    async run(a, ctx) {
      return (await browser()).group(nums(a, "tabIds"), optStr(a, "group"), optStr(a, "name"), optStr(a, "color"), ctx.priv);
    },
    line: (_a, out) => tt("as.line.group", { g: (out as { group?: string })?.group || "?" }),
  },
  // the page in sight, as the browser's helper did it
  {
    name: "translate_page",
    group: "browser",
    description: "Translates the page shown in the browser into the person's language, in place (the page keeps its look; nothing is sent to the site).",
    parameters: obj({}),
    read: true,
    async run(_a, ctx) {
      (await browser()).translatePage(ctx.priv);
      return "Translating the page now; the person sees the translation appear in place.";
    },
    line: () => tt("br.ai.tool.translate_page"),
  },
  {
    name: "translate_images",
    group: "browser",
    description: "Translates the text drawn in the shown page's pictures (comics, manga, screenshots), drawing the translation in their bubbles.",
    parameters: obj({}),
    read: true,
    async run(_a, ctx) {
      (await browser()).translateImages(ctx.priv);
      return "Translating the pictures in sight, and the next ones as the person scrolls.";
    },
    line: () => tt("br.ai.tool.translate_images"),
  },
  {
    name: "show_original",
    group: "browser",
    description: "Undoes translations and word changes on the shown page: its own text and pictures back.",
    parameters: obj({}),
    read: true,
    async run(_a, ctx) {
      (await browser()).showOriginal(ctx.priv);
      return "The page's own text is back.";
    },
    line: () => tt("br.ai.tool.show_original"),
  },
  {
    name: "replace_text",
    group: "browser",
    description: "Changes words on the shown page as it shows (not on the site): every place where `find` is written becomes `replace`. For corrections, rewording, adapting text in place.",
    parameters: obj({ find: str("the exact text on the page"), replace: str("what it becomes") }, ["find", "replace"]),
    async run(a, ctx) {
      const n = await (await browser()).replaceText(optStr(a, "find") ?? "", typeof a.replace === "string" ? a.replace : "", ctx.priv);
      if (!n) throw new Error("that text was not found on the page (it must match exactly)");
      return `Changed in ${n} places.`;
    },
    line: () => tt("br.ai.tool.replace_text"),
  },
];

// ------------------------------------------------------------------ the app (MCP's list)
/** MCP tools the Assistant has its own, richer ones for */
const OWN = new Set(BROWSER.map((x) => x.name));
const fromMcp: ATool[] = MCP.filter((x) => !OWN.has(x.name)).map((x) => ({
  name: x.name,
  description: x.description,
  parameters: x.inputSchema,
  read: x.read,
  destructive: x.destructive,
  app: x.app,
  group: x.name.startsWith("browser_") ? "browser" : "app",
  async run(a: Json, ctx: ToolCtx) {
    // the window's picture is taken in Rust (MCP answers it there without the page)
    if (x.name === "screenshot") return { mcpImage: await invoke<string>("mcp_window_shot") } satisfies ImageResult;
    if (!x.run) throw new Error(`no tool ${x.name}`);
    return x.run(a, ctx);
  },
  line: () => {
    const k = `mcp.tool.${x.name}`;
    return tt(k) === k ? x.title : tt(k);
  },
}));

export const ALL: ATool[] = [...fromMcp, ...BROWSER];

/** the tools the model is offered: the groups switched on, and in Look-only mode only the ones that change nothing */
export function toolsFor(mode: Mode, groups: Record<ToolGroup, boolean>): ATool[] {
  return ALL.filter((x) => groups[x.group] !== false && (mode !== "read" || x.read));
}
/** the OpenAI form of the list */
export const schemaOf = (list: ATool[]) => list.map((x) => ({ type: "function", function: { name: x.name, description: x.description, parameters: x.parameters } }));

const text = (v: unknown) => (typeof v === "string" ? v : v === undefined ? "done" : JSON.stringify(v));
const MAX_RESULT = 24_000;

/** Runs one call: the mode is checked again (the model may call a tool it was not offered), the program it works in is
 * shown first, and a failure comes back as words for the model, not as a thrown error. */
export async function runTool(name: string, rawArgs: string, ctx: ToolCtx, offered: ATool[]): Promise<ToolOut> {
  const tool = ALL.find((x) => x.name === name);
  let a: Json = {};
  try {
    a = rawArgs?.trim() ? (JSON.parse(rawArgs) as Json) : {};
  } catch {
    return { text: `The arguments are not JSON: ${rawArgs.slice(0, 200)}`, line: name, ok: false };
  }
  if (!tool) return { text: `There is no tool ${name}.`, line: name, ok: false };
  const line = (out: unknown) => {
    try {
      return tool.line?.(a, out) ?? name;
    } catch {
      return name;
    }
  };
  if (ctx.mode === "read" && !tool.read) return { text: "The person lets the assistant only look right now (Look only mode in the Assistant's settings): this tool changes things, so it was not run. Tell the person what you would do and that they can allow it in the settings.", line: line(undefined), ok: false };
  if (!offered.some((x) => x.name === name)) return { text: `The tool ${name} is switched off in the Assistant's settings.`, line: line(undefined), ok: false };
  try {
    if (tool.app) {
      const cur = mcpHost().current().app;
      if (cur !== tool.app) {
        mcpHost().show(tool.app);
        await new Promise((r) => setTimeout(r, 120));
      }
    }
    const out = await tool.run(a, ctx);
    if (out && typeof out === "object" && typeof (out as ImageResult).mcpImage === "string") {
      const r = out as ImageResult;
      return { text: r.text ?? "The picture is attached below.", line: line(out), ok: true, image: r.mcpImage };
    }
    const s = text(out);
    return { text: s.length > MAX_RESULT ? `${s.slice(0, MAX_RESULT)}\n[…cut]` : s, line: line(out), ok: true };
  } catch (e) {
    return { text: e instanceof Error ? e.message : String(e), line: line(undefined), ok: false };
  }
}
