// Builds nv-raw (the camera raw decoder, src-tauri/nv-raw) before the app.
//   node scripts/build-raw.mjs          debug build, next to the dev app (src-tauri/target/debug)
//   node scripts/build-raw.mjs release  release build, copied to src-tauri/binaries/nv-raw-<target>.exe, which
//                                       tauri.bundle.json lists as an external binary for the installer
// The ffmpeg and ffprobe in src-tauri/binaries (ffmpeg-<target>.exe, which the installer takes the same way) are
// copied next to the dev app too, where the app looks for them first.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "src-tauri");
const release = process.argv[2] === "release";
const run = (cmd, args) => execFileSync(cmd, args, { cwd: root, stdio: ["ignore", "inherit", "inherit"] });
run("cargo", ["build", "-p", "nv-raw", ...(release ? ["--release"] : [])]);
if (release) {
  const triple = /host: (\S+)/.exec(execFileSync("rustc", ["-vV"], { cwd: root }).toString())[1];
  const ext = process.platform === "win32" ? ".exe" : "";
  mkdirSync(join(root, "binaries"), { recursive: true });
  copyFileSync(join(root, "target", "release", `nv-raw${ext}`), join(root, "binaries", `nv-raw-${triple}${ext}`));
}
if (!release) {
  const triple = /host: (\S+)/.exec(execFileSync("rustc", ["-vV"], { cwd: root }).toString())[1];
  const ext = process.platform === "win32" ? ".exe" : "";
  for (const name of ["ffmpeg", "ffprobe"]) {
    const from = join(root, "binaries", `${name}-${triple}${ext}`);
    const to = join(root, "target", "debug", `${name}${ext}`);
    if (!existsSync(from)) continue;
    // only when it changed (they are large)
    if (existsSync(to) && statSync(to).size === statSync(from).size && statSync(to).mtimeMs >= statSync(from).mtimeMs) continue;
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
  }
}
