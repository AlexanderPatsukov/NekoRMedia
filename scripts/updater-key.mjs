// Makes the key that signs NekoRMedia's updates, once, on the computer releases are made from:
//   npm run updater:key
// The secret key goes to F:\HardCoding\nekormedia-updater\nekormedia.key (another folder: NEKORMEDIA_UPDATER_DIR),
// never into the repository. Its public half goes into src-tauri/tauri.conf.json (plugins.updater.pubkey), which is
// what every built copy checks downloads against. Tauri's own signer asks for the key's password (Enter: none).
// With a key already there it only copies the public key into tauri.conf.json again: a key is never replaced,
// because copies built with the old public key would then refuse every later update.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = process.env.NEKORMEDIA_UPDATER_DIR || "F:\\HardCoding\\nekormedia-updater";
const key = join(dir, "nekormedia.key");
const conf = join(root, "src-tauri", "tauri.conf.json");

function fail(msg) {
  console.error(`updater:key: ${msg}`);
  process.exit(1);
}

if (!existsSync(key)) {
  mkdirSync(dir, { recursive: true });
  console.log(`Making the update key in ${dir}`);
  try {
    // no -p: the signer asks for the password itself, so it is never on a command line
    // npx is a .cmd on Windows, run through the shell: the path is quoted
    const w = process.platform === "win32";
    execFileSync(w ? "npx.cmd" : "npx", ["tauri", "signer", "generate", "-w", w ? `"${key}"` : key], { cwd: root, stdio: "inherit", shell: w });
  } catch {
    fail("the signer stopped; nothing was changed in the repository");
  }
  if (!existsSync(key) || !existsSync(`${key}.pub`)) fail(`the signer did not write ${key}`);
} else {
  console.log(`The update key is already in ${dir}; it stays as it is.`);
}

const pub = readFileSync(`${key}.pub`, "utf8").trim();
if (!/^[A-Za-z0-9+/=]+$/.test(pub)) fail(`${key}.pub does not look like a public key`);
const text = readFileSync(conf, "utf8");
const re = /("updater"\s*:\s*\{[\s\S]*?"pubkey"\s*:\s*)"[^"]*"/;
if (!re.test(text)) fail("tauri.conf.json has no plugins.updater.pubkey");
const next = text.replace(re, `$1"${pub}"`);
if (next === text) {
  console.log("tauri.conf.json already has this public key.");
} else {
  writeFileSync(conf, next);
  console.log("The public key is now in src-tauri/tauri.conf.json: commit it, builds made from then on can update.");
}
console.log(`Keep ${dir} safe and backed up: without nekormedia.key no new version can reach installed copies.`);
console.log(`To release without typing the password each time, put it in ${join(dir, "password.txt")}.`);
