// What a Calendar record can point to: a file or a folder, a page, the Browser's shown tab, the document, sheet or
// presentation open in the office programs, the editing project. A click opens it where it belongs: a page in the
// Browser, a document in Documents (Sheets, Slides), a project in the video editor, any other file or a folder in the
// program Windows opens it with.
import { open } from "@tauri-apps/plugin-dialog";
import { api, isTauri } from "../backend";
import { t, type I18nKey } from "../i18n";
import { mcpHost } from "../mcp/host";
import { S } from "../store";
import { askName, icon, toast, type IconName, type MenuItem } from "../ui";
import type { Attach, AttachKind } from "./api";

const ICON: Record<AttachKind, IconName> = {
  file: "fileText",
  folder: "folder",
  link: "link",
  tab: "globe",
  doc: "fileText",
  sheet: "fileSheet",
  slides: "presentation",
  project: "clapper",
};
export const attachIcon = (a: Attach) => icon(ICON[a.kind] ?? "paperclip", 13);

const nameOf = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;
const extOf = (path: string) => (/\.([a-z0-9]+)$/i.exec(path)?.[1] ?? "").toLowerCase();

/** what a dropped or picked path is: the office programs and the editor take their own files */
export function kindOfPath(path: string, folder = false): AttachKind {
  if (folder) return "folder";
  const e = extOf(path);
  if (["docx", "doc", "rtf", "odt"].includes(e)) return "doc";
  if (["xlsx", "xls", "ods", "csv"].includes(e)) return "sheet";
  if (["pptx", "ppt", "odp"].includes(e)) return "slides";
  if (e === "nekov") return "project";
  // a dropped path with no ending is most likely a folder
  return e ? "file" : "folder";
}
export const fromPath = (path: string, folder = false): Attach => ({ kind: kindOfPath(path, folder), title: nameOf(path), target: path });

/** the program's state, if it was made: its module is loaded only when it is open */
const isOpen = (app: string) => mcpHost().apps().some((a) => a.id === app && a.open);

/** the program shown, and a moment for it to be made (as the MCP tools wait) */
async function showApp(app: string) {
  if (mcpHost().current().app === app) return;
  mcpHost().show(app);
  await new Promise((r) => setTimeout(r, 120));
}

/** Opens what a record points to. */
export async function openAttach(a: Attach) {
  try {
    switch (a.kind) {
      case "link":
      case "tab":
        // a page goes to the Browser tab, whatever its setting for the app's own links
        (await import("../browser/panel")).openInBrowser(a.target);
        return;
      case "doc":
      case "sheet":
      case "slides": {
        const app = a.kind === "doc" ? "docs" : a.kind === "sheet" ? "sheets" : "slides";
        await showApp(app);
        const m =
          a.kind === "doc" ? (await import("../office/docs")).docsMcp
          : a.kind === "sheet" ? (await import("../office/sheets")).sheetsMcp
          : (await import("../office/slides")).slidesMcp;
        // the program asks first when its own work is unsaved
        await m.open(a.target);
        return;
      }
      case "project":
        await showApp("video");
        await (await import("../project")).openProj(a.target);
        return;
      default:
        await api.openPath(a.target);
    }
  } catch (e) {
    toast(t("cal.at.failed", { e: String(e) }), "error");
  }
}

/** The "Attach" menu: each item hands what it found to `add` (nothing when there was nothing to take). */
export function attachMenu(add: (a: Attach) => void): MenuItem[] {
  const none = (key: I18nKey) => toast(t(key));
  return [
    {
      label: t("cal.at.file"),
      run: async () => {
        if (!isTauri()) return;
        const f = await open({ multiple: false });
        if (typeof f === "string") add(fromPath(f));
      },
    },
    {
      label: t("cal.at.folder"),
      run: async () => {
        if (!isTauri()) return;
        const f = await open({ directory: true, multiple: false });
        if (typeof f === "string") add(fromPath(f, true));
      },
    },
    {
      label: t("cal.at.link"),
      run: async () => {
        const v = (await askName(t("cal.at.link"), "https://", t("dlg.ok"), t("dlg.cancel")))?.trim();
        if (!v || v === "https://") return;
        const url = /^[a-z][a-z0-9+.-]*:/i.test(v) ? v : `https://${v}`;
        if (!/^https?:\/\//i.test(url)) return none("cal.at.badLink");
        add({ kind: "link", title: url.replace(/^https?:\/\/(www\.)?/i, "").replace(/\/$/, ""), target: url });
      },
    },
    {
      label: t("cal.at.tab"),
      run: async () => {
        if (!isOpen("browser")) return none("cal.at.noTab");
        const tab = (await import("../browser/panel")).browserMcp.tabs().find((x) => x.active);
        if (!tab || !/^https?:\/\//i.test(tab.url)) return none("cal.at.noTab");
        add({ kind: "tab", title: tab.title || tab.url, target: tab.url });
      },
    },
    {
      label: t("cal.at.doc"),
      run: async () => {
        // the office program in front first, then any of them with a saved file open
        const order = (["docs", "sheets", "slides"] as const).filter(isOpen);
        const cur = mcpHost().current().app;
        order.sort((a, b) => Number(b === cur) - Number(a === cur));
        for (const app of order) {
          const m =
            app === "docs" ? (await import("../office/docs")).docsMcp
            : app === "sheets" ? (await import("../office/sheets")).sheetsMcp
            : (await import("../office/slides")).slidesMcp;
          const path = m.info().path;
          if (path) return add({ kind: app === "docs" ? "doc" : app === "sheets" ? "sheet" : "slides", title: nameOf(path), target: path });
        }
        none("cal.at.noDoc");
      },
    },
    {
      label: t("cal.at.project"),
      run: () => {
        if (!S.path) return none("cal.at.noProject");
        add({ kind: "project", title: nameOf(S.path).replace(/\.nekov$/i, ""), target: S.path });
      },
    },
  ];
}
