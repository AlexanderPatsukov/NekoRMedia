// The page's side of the error log (src-tauri/src/applog.rs): uncaught errors and rejected promises, failed Rust
// commands (the app calls them through `invoke` here), console errors and warnings, error toasts and tab changes
// are sent there in small batches. A message repeated within 10 s is written once, then how many more times it came.
// Help → Error log shows the file.
import { invoke as tauriInvoke, type InvokeArgs, type InvokeOptions } from "@tauri-apps/api/core";

export type LogLevel = "error" | "warn" | "info";
interface Entry {
  level: LogLevel;
  from: string;
  msg: string;
}
type Invoke = (cmd: string, args?: unknown, opts?: unknown) => Promise<unknown>;

const internals = (window as unknown as { __TAURI_INTERNALS__?: { invoke: Invoke } }).__TAURI_INTERNALS__;
/** the real invoke, before failures are watched: the log's own calls go through it */
const send: Invoke | null = internals ? internals.invoke.bind(internals) : null;

const queue: Entry[] = [];
const recent = new Map<string, { e: Entry; t: number; n: number }>();
let minute = 0;
let inMinute = 0;
let skipped = 0;
let timer = 0;

/** Writes a line into the app's log. */
export function log(level: LogLevel, from: string, msg: string) {
  if (!send) return;
  msg = msg.trim().slice(0, 4000);
  if (!msg) return;
  const now = Date.now();
  const key = `${level}|${from}|${msg}`;
  const r = recent.get(key);
  if (r && now - r.t < 10_000) {
    r.n++;
    return;
  }
  recent.set(key, { e: { level, from, msg }, t: now, n: 0 });
  // a storm of errors (one each frame) does not fill the disk: 300 a minute at most
  if (now - minute > 60_000) {
    if (skipped) queue.push({ level: "warn", from: "log", msg: `${skipped} more entries were skipped (too many in a minute)` });
    minute = now;
    inMinute = 0;
    skipped = 0;
  }
  if (++inMinute > 300) {
    skipped++;
    return;
  }
  queue.push({ level, from, msg });
  if (!timer) timer = window.setTimeout(flush, 800);
}

export function flush() {
  timer = 0;
  const now = Date.now();
  for (const [k, r] of recent) {
    if (now - r.t < 10_000) continue;
    if (r.n) queue.push({ ...r.e, msg: `${r.e.msg.split("\n")[0].slice(0, 300)} — and ${r.n} more ${r.n === 1 ? "time" : "times"} within 10 s` });
    recent.delete(k);
  }
  if (recent.size && !timer) timer = window.setTimeout(flush, 10_000);
  if (!queue.length || !send) return;
  const entries = queue.splice(0, 200);
  void send("log_write", { entries }).catch(() => {});
  if (queue.length && !timer) timer = window.setTimeout(flush, 200);
}

/** An error, a rejection's reason or console arguments as text: an Error with the top of its stack. */
export function errText(x: unknown): string {
  if (x instanceof Error) {
    const stack = (x.stack ?? "").split("\n").filter((l) => /^\s*at |@/.test(l)).slice(0, 4).map((l) => l.trim());
    return [`${x.name}: ${x.message}`, ...stack].join("\n");
  }
  if (typeof x === "string") return x;
  try {
    const s = JSON.stringify(x);
    return s === undefined ? String(x) : s.slice(0, 1000);
  } catch {
    return String(x);
  }
}

/** Commands whose failure is an answer, not a fault (a file that is not there yet…) */
const QUIET = new Set(["read_text_file", "files_exist", "download_cancel", "grab_cancel", "export_cancel", "mcp_result"]);

/** Tauri's invoke, with a failed command written into the log (Tauri's own object cannot be changed). */
export function invoke<T>(cmd: string, args?: InvokeArgs, options?: InvokeOptions): Promise<T> {
  return tauriInvoke<T>(cmd, args, options).catch((e: unknown) => {
    if (!QUIET.has(cmd) && !cmd.startsWith("log_")) log("warn", "rust", `${cmd} failed: ${errText(e)}`);
    throw e;
  });
}

function install() {
  if (!internals || !send) return;
  window.addEventListener("error", (e) => {
    // only script errors: a picture or a sound that did not load is not one
    if (!(e instanceof ErrorEvent)) return;
    const where = e.filename ? ` (${e.filename.replace(/^.*\/\/[^/]+/, "")}:${e.lineno}:${e.colno})` : "";
    log("error", "page", e.error ? errText(e.error) : `${e.message}${where}`);
  });
  window.addEventListener("unhandledrejection", (e) => log("error", "page", `unhandled: ${errText(e.reason)}`));
  for (const level of ["error", "warn"] as const) {
    const orig = console[level].bind(console);
    console[level] = (...a: unknown[]) => {
      orig(...a);
      log(level, "console", a.map(errText).join(" "));
    };
  }
  window.addEventListener("pagehide", flush);
}

install();
