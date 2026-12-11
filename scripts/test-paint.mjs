// Runs Paint's tests (tests/paint) in headless Chrome or Edge: starts its own Vite server, opens the test page through
// the DevTools protocol, prints the results and exits with 1 when any test fails. No extra packages: Node's own
// WebSocket talks to the browser. CHROME_PATH picks the browser; the browser profile lives in node_modules/.cache.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const TIMEOUT = 300_000;

function browserPath() {
  const env = process.env.CHROME_PATH;
  if (env && existsSync(env)) return env;
  const pf = [process.env["ProgramFiles"], process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA].filter(Boolean);
  const list = [
    ...pf.map((p) => join(p, "Google", "Chrome", "Application", "chrome.exe")),
    ...pf.map((p) => join(p, "Microsoft", "Edge", "Application", "msedge.exe")),
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ];
  const hit = list.find((p) => existsSync(p));
  if (!hit) throw new Error("no Chrome or Edge found: set CHROME_PATH");
  return hit;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = await createServer({ root, configFile: join(root, "vite.config.ts"), server: { port: 1431, strictPort: false }, logLevel: "warn", clearScreen: false });
await server.listen();
// TEST_ONLY=<part of a name> runs just the tests whose names have it
const only = process.env.TEST_ONLY ? `?only=${encodeURIComponent(process.env.TEST_ONLY)}` : "";
const page = new URL(`tests/paint/index.html${only}`, server.resolvedUrls.local[0]).href;

const profile = join(root, "node_modules", ".cache", "paint-tests-browser");
rmSync(profile, { recursive: true, force: true });
mkdirSync(profile, { recursive: true });
const browser = spawn(
  browserPath(),
  ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--enable-unsafe-swiftshader", "about:blank"],
  { stdio: "ignore" },
);

let code = 1;
try {
  // the browser writes the port it chose into its profile
  const portFile = join(profile, "DevToolsActivePort");
  let port = 0;
  for (let i = 0; i < 100 && !port; i++) {
    if (existsSync(portFile)) port = Number(readFileSync(portFile, "utf8").split("\n")[0]) || 0;
    if (!port) await sleep(100);
  }
  if (!port) throw new Error("the browser did not open its DevTools port");
  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(page)}`, { method: "PUT" })).json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => ((ws.onopen = res), (ws.onerror = rej)));
  let id = 0;
  const waiting = new Map();
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && waiting.has(msg.id)) {
      waiting.get(msg.id)(msg);
      waiting.delete(msg.id);
    } else if (msg.method === "Runtime.exceptionThrown") console.error("page error:", msg.params.exceptionDetails?.exception?.description ?? msg.params.exceptionDetails?.text);
    // TEST_DUMP=<folder>: files a test hands out (console.info("__dump__", name, base64)) are written there, for
    // other programs to check
    else if (process.env.TEST_DUMP && msg.method === "Runtime.consoleAPICalled" && msg.params.args[0]?.value === "__dump__") {
      mkdirSync(process.env.TEST_DUMP, { recursive: true });
      writeFileSync(join(process.env.TEST_DUMP, msg.params.args[1].value), Buffer.from(msg.params.args[2].value, "base64"));
    }
    // TEST_CONSOLE=1: the page's console errors and warnings too (shader compile logs, …)
    else if (process.env.TEST_CONSOLE && msg.method === "Runtime.consoleAPICalled" && (msg.params.type === "error" || msg.params.type === "warning"))
      console.error(`console ${msg.params.type}:`, msg.params.args.map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 3000));
  };
  const send = (method, params = {}) =>
    new Promise((res) => {
      const n = ++id;
      waiting.set(n, res);
      ws.send(JSON.stringify({ id: n, method, params }));
    });
  await send("Runtime.enable");

  const t0 = Date.now();
  let results = null;
  while (!results && Date.now() - t0 < TIMEOUT) {
    await sleep(500);
    const r = await send("Runtime.evaluate", { expression: "JSON.stringify(window.__results ?? null)", returnByValue: true });
    results = JSON.parse(r.result?.result?.value ?? "null");
  }
  if (!results) throw new Error(`no results after ${TIMEOUT / 1000} s`);
  let failed = 0;
  for (const r of results) {
    console.log(`${r.ok ? "  ok  " : " FAIL "} ${r.name} (${Math.round(r.ms)} ms)`);
    if (!r.ok) {
      failed++;
      console.log(`       ${String(r.error).split("\n").join("\n       ")}`);
    }
  }
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  code = failed ? 1 : 0;
  ws.close();
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
} finally {
  browser.kill();
  await server.close();
  // the profile is only for this run
  await sleep(300);
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.exit(code);
