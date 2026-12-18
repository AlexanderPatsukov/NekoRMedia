// Releases a new version of NekoRMedia to GitHub Releases, where installed copies and portable folders find it:
//   npm run release -- patch | minor | major | X.Y.Z   [--prerelease] [--draft]
// 1. checks: Windows, the branch is main with nothing uncommitted (.impeccable/hook.cache.json aside) and equal to
//    origin/main, the update key is there and matches tauri.conf.json, gh is signed in, the tag is new
// 2. sets the version in package.json, src-tauri/Cargo.toml, src-tauri/tauri.conf.json and src-tauri/Cargo.lock,
//    commits "Release vX.Y.Z" and tags vX.Y.Z
// 3. builds the signed installer (npm run app:build with the update artifacts on, the key read from
//    F:\HardCoding\nekormedia-updater\ or NEKORMEDIA_UPDATER_DIR, never printed)
// 4. makes the portable zip (the program as NekoRMedia.exe and the files the installer puts beside it) and signs it
// 5. writes latest.json, with the release notes taken from the ROADMAP.md lines added since the last tag
// 6. pushes the commit and the tag and publishes the release with the installer, the zip, their signatures and
//    latest.json; --prerelease marks it so (installed copies do not see it), --draft leaves it a draft
// 7. prints the release's address
// When a step fails it says which, and takes back what it did: the draft release, the tag, the release commit.
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tauriDir = join(root, "src-tauri");
const REPO = "AlexanderPatsukov/NekoRMedia";
const keyDir = process.env.NEKORMEDIA_UPDATER_DIR || "F:\\HardCoding\\nekormedia-updater";
const keyFile = join(keyDir, "nekormedia.key");
const pwFile = join(keyDir, "password.txt");
const win = process.platform === "win32";

const args = process.argv.slice(2);
const bump = args.find((a) => !a.startsWith("--"));
const prerelease = args.includes("--prerelease");
const draftOnly = args.includes("--draft");

let step = "check";
const done = { commit: "", tag: "", pushedMain: false, pushedTag: false, release: false };

function sh(cmd, a) {
  return execFileSync(cmd, a, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
function run(cmd, a, env) {
  const r = spawnSync(cmd, a, { cwd: root, stdio: "inherit", env: { ...process.env, ...env } });
  if (r.status !== 0) throw new Error(`${cmd} ${a[0] ?? ""} ended with ${r.status ?? r.error}`);
}
// npx is a .cmd on Windows, which runs only through the shell: the arguments are ours (paths, versions), quoted
const q = (a) => a.map((x) => (/[\s&|<>^"]/.test(x) ? `"${x.replace(/"/g, "")}"` : x));
function npx(a, env, capture = false) {
  const r = spawnSync(win ? "npx.cmd" : "npx", win ? q(a) : a, { cwd: root, stdio: capture ? "pipe" : "inherit", encoding: "utf8", env: { ...process.env, ...env }, shell: win });
  if (r.status !== 0) throw new Error(`npx ${a.slice(0, 3).join(" ")} ended with ${r.status ?? r.error}`);
  return r.stdout ?? "";
}
function say(s) {
  console.log(`\n== ${s}`);
}

/** Reads a line without showing it (the key's password). */
function secret(prompt) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => {
      if (s.includes(prompt)) rl.output.write(s);
    };
    rl.question(prompt, (v) => {
      rl.close();
      process.stdout.write("\n");
      resolve(v);
    });
  });
}

function nextVersion(cur, b) {
  if (/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(b)) return b;
  const [M, m, p] = cur.split("-")[0].split(".").map(Number);
  if (b === "patch") return `${M}.${m}.${p + 1}`;
  if (b === "minor") return `${M}.${m + 1}.0`;
  if (b === "major") return `${M + 1}.0.0`;
  throw new Error(`what to release: patch, minor, major or X.Y.Z (got "${b ?? ""}")`);
}
function newer(a, b) {
  const p = (s) => s.split("-")[0].split(".").map(Number);
  const x = p(a);
  const y = p(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return y[i] > x[i];
  return a.includes("-") && !b.includes("-");
}

/** Replaces the first match, keeping the file's own line endings. */
function edit(file, re, to) {
  const path = join(root, file);
  const text = readFileSync(path, "utf8");
  if (!re.test(text)) throw new Error(`no version found in ${file}`);
  writeFileSync(path, text.replace(re, to));
}

/** The ROADMAP.md rows added since the last tag, short: the change's first sentence, without the checks column. */
function notes(lastTag) {
  let diff = "";
  try {
    diff = sh("git", ["diff", `${lastTag}..HEAD`, "--", "ROADMAP.md"]);
  } catch {
    return "";
  }
  const out = [];
  for (const line of diff.split(/\r?\n/)) {
    const m = /^\+\| *\d{4}-\d{2}-\d{2} *\| *([^|]+?) *\|/.exec(line);
    if (!m) continue;
    let what = m[1].replace(/`/g, "").trim();
    const end = what.search(/[.!?](\s|$)/);
    if (end > 0) what = what.slice(0, end);
    out.push(`- ${what}`);
  }
  return out.join("\n");
}

async function main() {
  // ------------------------------------------------ 1. checks
  if (!win) throw new Error("releases are built on Windows (the installer and the program are Windows files)");
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const version = nextVersion(pkg.version, bump);
  if (!newer(pkg.version, version)) throw new Error(`${version} is not newer than ${pkg.version}`);
  const tag = `v${version}`;
  const branch = sh("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branch !== "main") throw new Error(`the branch is ${branch}, not main`);
  const dirty = sh("git", ["status", "--porcelain"])
    .split(/\r?\n/)
    .filter((l) => l.trim() && !l.endsWith(".impeccable/hook.cache.json"));
  if (dirty.length) throw new Error(`uncommitted changes:\n${dirty.join("\n")}`);
  sh("git", ["fetch", "--quiet", "origin", "main", "--tags"]);
  if (sh("git", ["rev-parse", "HEAD"]) !== sh("git", ["rev-parse", "origin/main"])) throw new Error("main is not the same as origin/main (pull or push first)");
  if (sh("git", ["tag", "--list", tag])) throw new Error(`the tag ${tag} already exists`);
  if (sh("git", ["ls-remote", "--tags", "origin", tag])) throw new Error(`the tag ${tag} already exists on GitHub`);
  if (!existsSync(keyFile)) throw new Error(`no update key in ${keyDir} (make it once with npm run updater:key)`);
  const conf = JSON.parse(readFileSync(join(tauriDir, "tauri.conf.json"), "utf8"));
  const pub = conf.plugins?.updater?.pubkey ?? "";
  if (!pub) throw new Error("tauri.conf.json has no update public key (npm run updater:key puts it there)");
  if (existsSync(`${keyFile}.pub`) && readFileSync(`${keyFile}.pub`, "utf8").trim() !== pub.trim())
    throw new Error(`the public key in tauri.conf.json is not the one in ${keyDir}`);
  try {
    sh("gh", ["auth", "status"]);
  } catch {
    throw new Error("gh is not installed or not signed in (gh auth login)");
  }
  const lastTag = (() => {
    try {
      return sh("git", ["describe", "--tags", "--abbrev=0", "--match", "v*"]);
    } catch {
      return "";
    }
  })();
  const relNotes = lastTag ? notes(lastTag) : "";
  const password = existsSync(pwFile) ? readFileSync(pwFile, "utf8").replace(/\r?\n$/, "") : await secret("Update key password (Enter: none): ");
  const signEnv = { TAURI_SIGNING_PRIVATE_KEY: readFileSync(keyFile, "utf8").trim(), TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password };
  console.log(`Releasing ${tag}${prerelease ? " (prerelease)" : ""}${draftOnly ? " (draft)" : ""}, after ${lastTag || "no earlier tag"}.`);

  // ------------------------------------------------ 2. version, commit, tag
  step = "version";
  say(`version ${pkg.version} -> ${version}`);
  edit("package.json", /("version"\s*:\s*)"[^"]+"/, `$1"${version}"`);
  edit("src-tauri/tauri.conf.json", /("version"\s*:\s*)"[^"]+"/, `$1"${version}"`);
  edit("src-tauri/Cargo.toml", /(\[package\][\s\S]*?\nversion\s*=\s*)"[^"]+"/, `$1"${version}"`);
  edit("src-tauri/Cargo.lock", /(\[\[package\]\]\r?\nname = "nekovideo"\r?\nversion = )"[^"]+"/, `$1"${version}"`);
  sh("git", ["add", "package.json", "src-tauri/tauri.conf.json", "src-tauri/Cargo.toml", "src-tauri/Cargo.lock"]);
  sh("git", ["commit", "-q", "-m", `Release ${tag}`]);
  done.commit = sh("git", ["rev-parse", "HEAD"]);
  sh("git", ["tag", "-a", tag, "-m", `NekoRMedia ${version}`]);
  done.tag = tag;

  // ------------------------------------------------ 3. build
  step = "build";
  say("build (signed installer)");
  const today = new Date().toISOString().slice(0, 10);
  const merged = JSON.parse(readFileSync(join(tauriDir, "tauri.bundle.json"), "utf8"));
  merged.bundle.createUpdaterArtifacts = true;
  // scratch in the build folder (git-ignored, on the repository's own disk)
  mkdirSync(join(tauriDir, "target"), { recursive: true });
  const work = mkdtempSync(join(tauriDir, "target", "release-work-"));
  const mergedPath = join(work, "tauri.release.json");
  writeFileSync(mergedPath, JSON.stringify(merged, null, 2));
  run("node", ["scripts/build-raw.mjs", "release"]);
  npx(["tauri", "build", "--config", mergedPath], { ...signEnv, NV_BUILD_DATE: today });
  const nsis = join(tauriDir, "target", "release", "bundle", "nsis");
  const setup = `${conf.productName}_${version}_x64-setup.exe`;
  for (const f of [setup, `${setup}.sig`]) if (!existsSync(join(nsis, f))) throw new Error(`the build did not make ${f}`);

  // ------------------------------------------------ 4. portable zip
  step = "zip";
  say("portable zip");
  const stage = join(work, "NekoRMedia");
  mkdirSync(stage);
  const triple = "x86_64-pc-windows-msvc";
  const exe = join(tauriDir, "target", "release", "nekovideo.exe");
  copyFileSync(exe, join(stage, "NekoRMedia.exe"));
  const names = ["NekoRMedia.exe"];
  for (const bin of merged.bundle.externalBin) {
    const name = bin.split("/").pop();
    copyFileSync(join(tauriDir, `${bin}-${triple}.exe`), join(stage, `${name}.exe`));
    names.push(`${name}.exe`);
  }
  for (const [from, to] of Object.entries(merged.bundle.resources)) {
    copyFileSync(join(tauriDir, from), join(stage, to));
    names.push(to);
  }
  const zipName = `${conf.productName}_${version}_x64-portable.zip`;
  const zip = join(nsis, zipName);
  rmSync(zip, { force: true });
  // Windows' own tar (bsdtar) writes a deflate zip when the name ends in .zip
  const tar = join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  execFileSync(tar, ["-a", "-c", "-f", zip, "-C", stage, ...names], { stdio: "inherit" });
  // a signer that can name the version in the signature does (the app then checks it against latest.json)
  const signHelp = npx(["tauri", "signer", "sign", "--help"], {}, true);
  npx(["tauri", "signer", "sign", ...(signHelp.includes("--app-version") ? ["--app-version", version] : []), zip], signEnv);
  if (!existsSync(`${zip}.sig`)) throw new Error(`the signer did not make ${zipName}.sig`);
  console.log(`${zipName}: ${(statSync(zip).size / 1048576).toFixed(1)} MB`);

  // ------------------------------------------------ 5. latest.json
  step = "latest.json";
  const base = `https://github.com/${REPO}/releases/download/${tag}/`;
  const latest = {
    version,
    notes: relNotes,
    pub_date: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    platforms: { "windows-x86_64": { url: base + setup, signature: readFileSync(join(nsis, `${setup}.sig`), "utf8").trim() } },
    portable: { url: base + zipName, signature: readFileSync(`${zip}.sig`, "utf8").trim() },
  };
  const latestPath = join(nsis, "latest.json");
  writeFileSync(latestPath, `${JSON.stringify(latest, null, 2)}\n`);
  const notesPath = join(work, "notes.md");
  writeFileSync(notesPath, relNotes || `NekoRMedia ${version}`);

  // ------------------------------------------------ 6. publish
  step = "push";
  say("push");
  sh("git", ["push", "-q", "origin", "main"]);
  done.pushedMain = true;
  sh("git", ["push", "-q", "origin", tag]);
  done.pushedTag = true;
  step = "release";
  say("GitHub release");
  const files = [join(nsis, setup), join(nsis, `${setup}.sig`), zip, `${zip}.sig`, latestPath];
  sh("gh", ["release", "create", tag, ...files, "--repo", REPO, "--verify-tag", "--draft", "--title", `NekoRMedia ${version}`, "--notes-file", notesPath, ...(prerelease ? ["--prerelease"] : [])]);
  done.release = true;
  if (!draftOnly) sh("gh", ["release", "edit", tag, "--repo", REPO, "--draft=false"]);
  rmSync(work, { recursive: true, force: true });

  // ------------------------------------------------ 7. address
  const url = sh("gh", ["release", "view", tag, "--repo", REPO, "--json", "url", "-q", ".url"]);
  console.log(`\nReleased ${tag}${draftOnly ? " as a draft" : ""}: ${url}`);
}

/** Takes back what the failed run did, newest first. */
function undo() {
  const tryIt = (what, f) => {
    try {
      f();
      console.error(`  undone: ${what}`);
    } catch (e) {
      console.error(`  could not undo ${what}: ${e.message.split("\n")[0]}`);
    }
  };
  const tag = done.tag;
  if (done.release) tryIt(`the draft release ${tag}`, () => sh("gh", ["release", "delete", tag, "--repo", REPO, "--yes"]));
  if (done.pushedTag) tryIt(`the tag ${tag} on GitHub`, () => sh("git", ["push", "-q", "origin", `:refs/tags/${tag}`]));
  if (tag) tryIt(`the tag ${tag}`, () => sh("git", ["tag", "-d", tag]));
  if (done.commit && !done.pushedMain && sh("git", ["rev-parse", "HEAD"]) === done.commit)
    tryIt("the release commit", () => sh("git", ["reset", "-q", "--keep", "HEAD~1"]));
  if (done.pushedMain) console.error(`  the commit "Release ${tag}" is on main already: the next release goes on from it`);
}

main().catch((e) => {
  console.error(`\nrelease: the "${step}" step failed: ${e.message}`);
  undo();
  process.exit(1);
});
