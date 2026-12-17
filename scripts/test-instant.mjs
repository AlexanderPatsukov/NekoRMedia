// Checks Skydive's instant commands (src/assistant/instant.ts): which short requests are done at once, and which go
// to the model. No browser and no extra packages: the file is turned into JavaScript with the project's TypeScript.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = readFileSync(join(root, "src/assistant/instant.ts"), "utf8");
const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const dir = mkdtempSync(join(tmpdir(), "instant-"));
const file = join(dir, "instant.mjs");
writeFileSync(file, js);
const { instantOf } = await import(pathToFileURL(file).href);
rmSync(dir, { recursive: true, force: true });

const cases = [
  // the notes and the pointer off the screen
  ["убери заметки", { kind: "clear" }],
  ["Убери все заметки.", { kind: "clear" }],
  ["убери всё с экрана", { kind: "clear" }],
  ["убери с экрана", { kind: "clear" }],
  ["скрой подсказки", { kind: "clear" }],
  ["очисти экран", { kind: "clear" }],
  ["спрячь", { kind: "clear" }],
  ["Спрячь всё, пожалуйста", { kind: "clear" }],
  ["clear the screen", { kind: "clear" }],
  ["hide notes", { kind: "clear" }],
  // ...but not what may mean something else: those go to the model
  ["убери", null],
  ["удали все", null],
  ["очисти", null],
  ["убери все файлы", null],
  ["спрячь окно", null],
  ["очисти корзину", null],
  // the others stay as they were
  ["листай вниз", { kind: "scroll", dy: 5 }],
  ["нажми enter", { kind: "key", keys: "Enter" }],
  ["кликни", { kind: "click" }],
  ["громче", { kind: "volume", delta: 10 }],
];
let failed = 0;
for (const [q, want] of cases) {
  const got = instantOf(q);
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    failed++;
    console.log(`FAIL  ${q}: ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  }
}
console.log(`${cases.length - failed} of ${cases.length} passed`);
process.exit(failed ? 1 : 0);
