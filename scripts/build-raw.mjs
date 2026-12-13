// Builds nv-raw (the camera raw decoder, src-tauri/nv-raw) before the app, and on Windows nv-micfx (the
// music-to-microphone effect, src-tauri/nv-micfx: nv_micfx.dll, which the app finds next to itself or, in dev, in
// target/debug; a release copies it to src-tauri/binaries, which tauri.bundle.json puts next to the installed app).
//   node scripts/build-raw.mjs          debug build, next to the dev app (src-tauri/target/debug)
//   node scripts/build-raw.mjs release  release build, copied to src-tauri/binaries/nv-raw-<target>.exe, which
//                                       tauri.bundle.json lists as an external binary for the installer
// The ffmpeg and ffprobe in src-tauri/binaries (ffmpeg-<target>.exe, which the installer takes the same way) are
// copied next to the dev app too, where the app looks for them first.
// On Windows it also fetches ONNX Runtime with DirectML (the neural networks, src-tauri/src/ml.rs) from Microsoft's
// NuGet packages, once, checked by their SHA-256: onnxruntime.dll and DirectML.dll go to src-tauri/binaries (the
// installer puts them next to the app, see tauri.bundle.json) and next to the dev app. DirectML comes under
// Microsoft's own licence (in its package, copied beside the DLL), which allows shipping it inside Windows apps.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "src-tauri");
const release = process.argv[2] === "release";
const run = (cmd, args) => execFileSync(cmd, args, { cwd: root, stdio: ["ignore", "inherit", "inherit"] });
const win = process.platform === "win32";
run("cargo", ["build", "-p", "nv-raw", ...(win ? ["-p", "nv-micfx"] : []), ...(release ? ["--release"] : [])]);
// ONNX Runtime 1.24.4 with DirectML, and the DirectML it is built against (the newest of both on NuGet)
const ML = [
  {
    url: "https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime.directml/1.24.4/microsoft.ml.onnxruntime.directml.1.24.4.nupkg",
    sha256: "57e9f11b73437bef7a309496135d4c1f96b1a8e9ddba60013fa27bfc1d788681",
    files: { "runtimes/win-x64/native/onnxruntime.dll": "onnxruntime.dll", LICENSE: "onnxruntime-LICENSE.txt" },
  },
  {
    url: "https://api.nuget.org/v3-flatcontainer/microsoft.ai.directml/1.15.4/microsoft.ai.directml.1.15.4.nupkg",
    sha256: "4e7cb7ddce8cf837a7a75dc029209b520ca0101470fcdf275c1f49736a3615b9",
    files: { "bin/x64-win/DirectML.dll": "DirectML.dll", "LICENSE.txt": "DirectML-LICENSE.txt" },
  },
];
async function fetchMl() {
  const bin = join(root, "binaries");
  mkdirSync(bin, { recursive: true });
  for (const pkg of ML) {
    if (Object.values(pkg.files).every((f) => existsSync(join(bin, f)))) continue;
    console.log(`fetching ${pkg.url}`);
    const res = await fetch(pkg.url);
    if (!res.ok) throw new Error(`${pkg.url}: ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    const got = createHash("sha256").update(bytes).digest("hex");
    if (got !== pkg.sha256) throw new Error(`${pkg.url}: SHA-256 ${got}, not ${pkg.sha256}`);
    // a .nupkg is a zip; Windows' own tar reads zips
    const tmp = mkdtempSync(join(tmpdir(), "nv-ml-"));
    try {
      const file = join(tmp, "pkg.zip");
      writeFileSync(file, bytes);
      execFileSync("tar", ["-xf", file, "-C", tmp, ...Object.keys(pkg.files)], { stdio: "inherit" });
      for (const [from, to] of Object.entries(pkg.files)) copyFileSync(join(tmp, from), join(bin, to));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
}
if (win) await fetchMl();

if (release) {
  const triple = /host: (\S+)/.exec(execFileSync("rustc", ["-vV"], { cwd: root }).toString())[1];
  const ext = process.platform === "win32" ? ".exe" : "";
  mkdirSync(join(root, "binaries"), { recursive: true });
  copyFileSync(join(root, "target", "release", `nv-raw${ext}`), join(root, "binaries", `nv-raw-${triple}${ext}`));
  if (win) copyFileSync(join(root, "target", "release", "nv_micfx.dll"), join(root, "binaries", "nv_micfx.dll"));
}
if (!release) {
  const triple = /host: (\S+)/.exec(execFileSync("rustc", ["-vV"], { cwd: root }).toString())[1];
  const ext = process.platform === "win32" ? ".exe" : "";
  // the neural networks' runtime next to the dev app, where the app loads it from
  if (win)
    for (const name of ["onnxruntime.dll", "DirectML.dll"]) {
      const from = join(root, "binaries", name);
      const to = join(root, "target", "debug", name);
      if (existsSync(from) && !(existsSync(to) && statSync(to).size === statSync(from).size)) {
        mkdirSync(dirname(to), { recursive: true });
        copyFileSync(from, to);
      }
    }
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
