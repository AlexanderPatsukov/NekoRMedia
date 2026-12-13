// Speed measurements of the editor's preview and of Paint, in the real app (WebView2 and its graphics card):
//   npm run bench            both
//   npm run bench -- paint   Paint only (brush, filters, eyedropper, selections, Liquify on 4000² and 8000²)
//   npm run bench -- video   editing only (formats, missed frames, seeking, monitor against export, memory)
//   npm run bench -- layers  a few minutes: three layers, 1080p60 and 4K60 on the own decoder, monitor against export
// It makes test clips with the bundled ffmpeg (src-tauri/binaries, once, into node_modules/.cache/nv-bench), serves
// the app's dev server itself with a few /__bench routes, starts `tauri dev`, and the page (bench/run.ts) drives the
// app. The report goes to bench-results.md (and .json) and to the terminal. Nothing the bench does is saved: see
// bench/run.ts. Close NekoRMedia first, the measurements share the graphics card with it.
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createServer } from "vite";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const win = process.platform === "win32";
const parts = process.argv.slice(2).filter((a) => a === "paint" || a === "video" || a === "layers");
if (!parts.length) parts.push("paint", "video");
const run = promisify(execFile);

// ------------------------------------------------------------ test clips

const triple = /host: (\S+)/.exec(execFileSync("rustc", ["-vV"]).toString())[1];
const bundled = join(root, "src-tauri", "binaries", `ffmpeg-${triple}${win ? ".exe" : ""}`);
const ffmpeg = existsSync(bundled) ? bundled : "ffmpeg";
const clipDir = join(root, "node_modules", ".cache", "nv-bench", "clips");
mkdirSync(clipDir, { recursive: true });

const encoders = (await run(ffmpeg, ["-hide_banner", "-encoders"], { maxBuffer: 1 << 24 })).stdout;
const has = (e) => new RegExp(`^\\s*V\\S*\\s+${e}\\s`, "m").test(encoders);
const av1 = has("libsvtav1")
  ? ["libsvtav1", ["-c:v", "libsvtav1", "-preset", "12", "-crf", "35"]]
  : has("libaom-av1")
    ? ["libaom-av1", ["-c:v", "libaom-av1", "-cpu-used", "8", "-row-mt", "1", "-crf", "35", "-b:v", "0"]]
    : has("librav1e")
      ? ["librav1e", ["-c:v", "librav1e", "-speed", "10", "-qp", "100"]]
      : ["an AV1 encoder", null];
// other ways to make the AV1 clips, for an encoder whose output smears the frame numbers whatever the quality (the
// screen-content tools of newer SVT-AV1 copy and repaint the flat grey blocks): SVT-AV1 without them, libaom, rav1e
const av1Alts = [
  ["libsvtav1", ["-c:v", "libsvtav1", "-preset", "10", "-crf", "20", "-svtav1-params", "scm=0:enable-tf=0"]],
  ["libaom-av1", ["-c:v", "libaom-av1", "-cpu-used", "8", "-row-mt", "1", "-crf", "20", "-b:v", "0", "-aq-mode", "0"]],
  ["librav1e", ["-c:v", "librav1e", "-speed", "10", "-qp", "40"]],
].filter(([e]) => has(e));
const x264 = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20"];
const x265 = ["-c:v", "libx265", "-preset", "ultrafast", "-crf", "24", "-tag:v", "hvc1", "-x265-params", "log-level=error"];
const vp9 = ["-c:v", "libvpx-vp9", "-b:v", "0", "-crf", "34", "-deadline", "realtime", "-cpu-used", "8", "-row-mt", "1"];
// name, file, codec, width, height, fps, bits, encoder, encoder arguments, pixel format, with sound
const SPECS = [
  ["H.264 1080p30 + AAC", "h264-1080p30.mp4", "h264", 1920, 1080, 30, 8, "libx264", x264, "yuv420p", true],
  ["H.264 1080p60", "h264-1080p60.mp4", "h264", 1920, 1080, 60, 8, "libx264", x264, "yuv420p", false],
  ["H.264 4K60", "h264-2160p60.mp4", "h264", 3840, 2160, 60, 8, "libx264", x264, "yuv420p", false],
  ["H.264 10-bit 1080p30", "h264-10bit-1080p30.mp4", "h264", 1920, 1080, 30, 10, "libx264", [...x264, "-profile:v", "high10"], "yuv420p10le", false],
  ["H.264 1080p30 в MKV", "h264-1080p30.mkv", "h264", 1920, 1080, 30, 8, "libx264", x264, "yuv420p", false],
  ["HEVC 1080p30", "hevc-1080p30.mp4", "hevc", 1920, 1080, 30, 8, "libx265", x265, "yuv420p", false],
  ["HEVC 10-bit 1080p30", "hevc-10bit-1080p30.mp4", "hevc", 1920, 1080, 30, 10, "libx265", x265, "yuv420p10le", false],
  ["HEVC 10-bit 4K60", "hevc-10bit-2160p60.mp4", "hevc", 3840, 2160, 60, 10, "libx265", x265, "yuv420p10le", false],
  ["ProRes 422 HQ 1080p30", "prores-1080p30.mov", "prores", 1920, 1080, 30, 10, "prores_ks", ["-c:v", "prores_ks", "-profile:v", "3"], "yuv422p10le", false],
  ["VP9 1080p30", "vp9-1080p30.webm", "vp9", 1920, 1080, 30, 8, "libvpx-vp9", vp9, "yuv420p", false],
  ["VP9 10-bit 1080p30", "vp9-10bit-1080p30.webm", "vp9", 1920, 1080, 30, 10, "libvpx-vp9", [...vp9, "-profile:v", "2"], "yuv420p10le", false],
  ["AV1 1080p30", "av1-1080p30.mp4", "av1", 1920, 1080, 30, 8, av1[0], av1[1], "yuv420p", false],
  ["AV1 10-bit 1080p30", "av1-10bit-1080p30.mp4", "av1", 1920, 1080, 30, 10, av1[0], av1[1], "yuv420p10le", false],
];
const SECS = 6;
const clips = [];
const missing = new Set();
/** frames whose number (the grey blocks) no longer reads back after compression: decoded here with ffmpeg */
async function badMarks(path, h, frames) {
  const B = Math.round(h / 8);
  const { stdout } = await run(ffmpeg, ["-v", "error", "-i", path, "-vf", `format=rgb24,crop=${3 * B}:${B}:0:0`, "-f", "rawvideo", "-"], {
    encoding: "buffer",
    maxBuffer: 1 << 30,
  });
  const size = 3 * B * B * 3;
  const level = (v) => Math.max(0, Math.min(15, Math.round((v - 8) / 16)));
  let bad = Math.abs(frames - Math.floor(stdout.length / size));
  for (let k = 0; k * size + size <= stdout.length; k++) {
    let n = 0;
    for (let i = 0; i < 3; i++) n += level(stdout[k * size + (Math.floor(B / 2) * 3 * B + Math.floor((i + 0.5) * B)) * 3]) * 16 ** i;
    if (n !== k) bad++;
  }
  return bad;
}
/** the same encoder at a higher quality, for a clip whose frame numbers the first try smeared */
const finer = (args) =>
  args.map((a, i) => (args[i - 1] === "-crf" ? String(Math.min(Number(a), 16)) : args[i - 1] === "-qp" ? String(Math.min(Number(a), 40)) : a));
for (const [name, file, codec, w, h, fps, bits, enc, args, pix, sound] of SPECS) {
  const path = join(clipDir, file);
  if (!args || !has(enc)) {
    missing.add(enc);
    continue;
  }
  const make = async (encArgs) => {
    // the frame's number in three grey blocks at the top left, 4 bits each (16·digit + 8, so compression keeps it)
    const B = Math.round(h / 8);
    const E = `16*mod(floor(N/pow(16,floor(X/${B}))),16)+8`;
    const graph = `[1:v]format=gbrp,geq=r='${E}':g='${E}':b='${E}'[m];[0:v][m]overlay=0:0:shortest=1,format=${pix}[v]`;
    await run(
      ffmpeg,
      [
        "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", `testsrc2=size=${w}x${h}:rate=${fps}:duration=${SECS}`,
        "-f", "lavfi", "-i", `color=c=black:size=${3 * B}x${B}:rate=${fps}:duration=${SECS}`,
        ...(sound ? ["-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${SECS}`] : []),
        "-filter_complex", graph, "-map", "[v]", ...(sound ? ["-map", "2:a", "-c:a", "aac", "-b:a", "160k"] : []),
        ...encArgs, "-g", String(fps * 2), "-r", String(fps), path,
      ],
      { maxBuffer: 1 << 24 },
    );
  };
  // a clip is checked once, when made: `.marks` beside it says its numbers read back
  const checked = `${path}.marks`;
  let bad = 0;
  try {
    if (!existsSync(path) || !existsSync(checked)) {
      if (!existsSync(path)) {
        console.log(`making the test clip ${name}…`);
        await make(args);
      }
      bad = await badMarks(path, h, fps * SECS);
      // again at a higher quality, then (AV1) with the other encoders
      const tries = [[enc, finer(args)], ...(codec === "av1" ? av1Alts : [])];
      for (const [e2, a2] of tries) {
        if (!bad) break;
        console.log(`  ${bad} frame numbers of ${name} do not read back, making it again with ${e2} (${a2.slice(2).join(" ")})…`);
        try {
          await make(a2);
          bad = await badMarks(path, h, fps * SECS);
        } catch (e) {
          console.log(`  could not: ${String(e.stderr || e.message).trim().split("\n").pop()}`);
        }
      }
      if (!bad) writeFileSync(checked, "ok");
    }
  } catch (e) {
    console.log(`  could not: ${String(e.stderr || e.message).trim().split("\n").pop()}`);
    missing.add(`${enc} (${pix})`);
    continue;
  }
  if (bad) console.log(`  ${bad} frame numbers of ${name} still do not read back: its frame checks are left out`);
  clips.push({ name, path, codec, width: w, height: h, fps, bits, marked: !bad });
}

// ------------------------------------------------------------ the app

/** Working set of the dev app and its WebView2 processes (Windows). */
async function mem() {
  if (!win) return null;
  const ps =
    "$p = Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'nekovideo.exe' -or ($_.Name -eq 'msedgewebview2.exe' -and $_.CommandLine -like '*nekovideo.exe*') };" +
    "'{0} {1} {2}' -f ($p | Measure-Object WorkingSetSize -Sum).Sum, ($p | Measure-Object PrivatePageCount -Sum).Sum, @($p).Count";
  try {
    const [ws, priv, n] = (await run("powershell", ["-NoProfile", "-Command", ps])).stdout.trim().split(/\s+/).map(Number);
    return { ws, priv, n };
  } catch {
    return null;
  }
}

let lastActivity = Date.now();
let started = false;
let finish;
const done = new Promise((r) => (finish = r));
const body = (req) =>
  new Promise((r) => {
    let s = "";
    req.on("data", (c) => (s += c));
    req.on("end", () => r(s ? JSON.parse(s) : null));
  });
const send = (res, v) => {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(v));
};
const bench = {
  name: "nv-bench",
  configureServer(s) {
    s.middlewares.use("/__bench", async (req, res) => {
      const route = (req.url ?? "").split("?")[0];
      if (route === "/config") return send(res, { parts, clips, missing: [...missing] });
      if (route === "/mem") return send(res, await mem());
      if (route === "/log") {
        const { line } = await body(req);
        started = true;
        lastActivity = Date.now();
        console.log(`[bench] ${line}`);
        return send(res, true);
      }
      if (route === "/result") {
        finish(await body(req));
        return send(res, true);
      }
      res.statusCode = 404;
      res.end();
    });
  },
};

process.env.VITE_NV_BENCH = "1";
const server = await createServer({
  root,
  configFile: join(root, "vite.config.ts"),
  plugins: [bench],
  define: { "import.meta.env.VITE_NV_BENCH": JSON.stringify("1") },
  logLevel: "warn",
  clearScreen: false,
});
await server.listen();

// the Rust side's helpers, as `npm run app:dev` builds them
execFileSync(process.execPath, [join(root, "scripts", "build-raw.mjs")], { cwd: root, stdio: "inherit" });
const cli = join(root, "node_modules", "@tauri-apps", "cli", "tauri.js");
const app = spawn(process.execPath, [cli, "dev", "--config", JSON.stringify({ build: { beforeDevCommand: "" } })], { cwd: root, stdio: "inherit", detached: !win });
console.log("starting the app (the first build of the dev app can take a few minutes)…");

const stop = () => {
  try {
    if (win) execFileSync("taskkill", ["/pid", String(app.pid), "/T", "/F"], { stdio: "ignore" });
    else process.kill(-app.pid, "SIGTERM");
  } catch {}
};
const watchdog = setInterval(() => {
  const quiet = Date.now() - lastActivity;
  if ((started && quiet > 15 * 60_000) || (!started && quiet > 40 * 60_000)) finish(null);
}, 5000);
app.on("exit", () => finish(null));

const result = await done;
clearInterval(watchdog);
stop();
await server.close();
if (!result) {
  console.error("\nThe bench stopped without a result: the app closed or went quiet (the last [bench] line above is the step it was on).");
  process.exit(1);
}
writeFileSync(join(root, "bench-results.md"), result.md);
writeFileSync(join(root, "bench-results.json"), JSON.stringify(result.json, null, 2));
console.log(`\n${result.md}\n\nSaved to bench-results.md and bench-results.json.`);
process.exit(0);
