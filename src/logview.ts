// Help → Error log (and Settings): the end of the app's log (src-tauri/src/applog.rs), errors marked, with buttons to
// copy it for a bug report, show the file, or empty it.
import { flush, invoke } from "./applog";
import { api } from "./backend";
import { getLang, t } from "./i18n";
import { dialog, h, toast } from "./ui";

export interface LogLine {
  time: string;
  level: string;
  from: string;
  text: string;
}

/** The log's text as entries (a message's next lines, indented, belong to it). */
export function parseLog(s: string): LogLine[] {
  const out: LogLine[] = [];
  for (const line of s.split(/\r?\n/)) {
    const m = /^(\S+ \S+) (\w+)\s+\[([^\]]*)\] ?(.*)$/.exec(line);
    if (m) out.push({ time: m[1], level: m[2].toLowerCase(), from: m[3], text: m[4] });
    else if (line.trim() && out.length) out[out.length - 1].text += `\n${line.replace(/^ {6}/, "")}`;
  }
  return out;
}

export const isBad = (l: LogLine) => l.level === "error" || l.level === "panic";

/** The last `n` entries (only errors and warnings when `bad`), newest last. */
export async function readLog(n = 200, bad = false): Promise<{ path: string; lines: LogLine[] }> {
  flush();
  await new Promise((r) => setTimeout(r, 60));
  const [text, info] = await Promise.all([invoke<string>("log_read", { max: 1 << 20 }), invoke<{ path: string; size: number }>("log_info")]);
  const all = parseLog(text);
  const lines = (bad ? all.filter((l) => l.level !== "info") : all).slice(-n);
  return { path: info.path, lines };
}

const asText = (ls: LogLine[]) => ls.map((l) => `${l.time} ${l.level.toUpperCase().padEnd(5)} [${l.from}] ${l.text.replace(/\n/g, "\n      ")}`).join("\n");

export function logDialog() {
  const onlyBad = h("input", { type: "checkbox" }) as HTMLInputElement;
  const sum = h("p", { class: "log-sum" });
  const box = h("div", { class: "log-box", tabindex: "0" });
  const path = h("div", { class: "mono-path log-path" });
  let shown: LogLine[] = [];
  const fill = async () => {
    const r = await readLog(300, onlyBad.checked).catch(() => null);
    if (!r) {
      box.replaceChildren(h("p", { class: "log-none" }, t("log.unavailable")));
      return;
    }
    shown = r.lines;
    path.textContent = r.path;
    const e = shown.filter(isBad).length;
    const w = shown.filter((l) => l.level === "warn").length;
    sum.textContent = shown.length ? t("log.summary", { e, w, n: shown.length }) : "";
    box.replaceChildren(
      ...(shown.length
        ? shown.map((l) =>
            h(
              "div",
              { class: `log-l ${l.level}` },
              h("span", { class: "log-t" }, l.time.slice(5, 19)),
              h("span", { class: "log-k" }, l.from),
              h("span", { class: "log-m" }, l.text),
            ),
          )
        : [h("p", { class: "log-none" }, t("log.empty"))]),
    );
    box.scrollTop = box.scrollHeight;
  };
  onlyBad.addEventListener("change", () => void fill());
  const copy = async () => {
    const head = [
      `NekoRMedia log, ${new Date().toLocaleString(getLang() === "ru" ? "ru-RU" : "en-GB")}`,
      navigator.userAgent.replace(/^.*?\(([^)]*)\).*?(Edg\/[\d.]+).*$/, "$1, WebView2 $2"),
      `screen ${screen.width}x${screen.height} @${devicePixelRatio}, window ${innerWidth}x${innerHeight}`,
      "",
    ];
    try {
      // through Rust: the page's clipboard needs the window focused, a menu or the MCP may not leave it so
      await api.clipboardMark(head.join("\n") + asText(shown));
      toast(t("log.copied", { n: shown.length }));
    } catch {
      toast(t("log.copyFailed"), "error");
    }
  };
  const body = h(
    "div",
    { class: "log-view" },
    h("p", { class: "keys-note", style: "margin:0" }, t("log.hint")),
    h("div", { class: "form-row log-bar" }, h("label", { class: "check-line" }, onlyBad, h("span", {}, t("log.onlyBad"))), sum),
    box,
    path,
  );
  const d = dialog(t("log.title"), body, [
    h(
      "button",
      {
        class: "btn",
        onclick: async () => {
          await invoke("log_clear").catch(() => {});
          void fill();
        },
      },
      t("log.clear"),
    ),
    h("button", { class: "btn", onclick: () => path.textContent && void api.reveal(path.textContent) }, t("exp.reveal")),
    h("button", { class: "btn", onclick: () => void copy() }, t("log.copy")),
    h("button", { class: "btn primary", onclick: () => d.close() }, t("dlg.close")),
  ], undefined, { cls: "dlg-log" });
  void fill();
}
