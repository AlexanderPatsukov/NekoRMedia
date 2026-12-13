// The speed measurements' entry (see scripts/bench.mjs): loaded by src/main.ts only in a dev server started by the
// bench script. Nothing it does is saved: the file-writing calls and localStorage do nothing while it runs, so the
// pictures and projects it makes never replace the autosaved session or the settings.
import { api } from "../src/backend";
import { gpuState } from "../src/paint/gpu";
import { config, errText, frames, hookReads, log, post, refreshInterval, sleep } from "./lib";
import { benchPaint } from "./paint";
import { benchLayers, benchVideo, realApi } from "./video";

void realApi;
for (const k of ["writeText", "writeBinary", "removeFile", "replaceFile"] as const) (api as any)[k] = async () => {};
// settings changed while measuring stay in memory: read back as set, never written
const kept = new Map<string, string | null>();
const getItem = Storage.prototype.getItem;
Storage.prototype.setItem = function (k: string, v: string) {
  kept.set(k, String(v));
};
Storage.prototype.removeItem = function (k: string) {
  kept.set(k, null);
};
Storage.prototype.getItem = function (this: Storage, k: string) {
  return kept.has(k) ? kept.get(k)! : getItem.call(this, k);
};

function gpuName(): string {
  const g = document.createElement("canvas").getContext("webgl2");
  if (!g) return "no WebGL2";
  const ext = g.getExtension("WEBGL_debug_renderer_info");
  return ext ? String(g.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : String(g.getParameter(g.RENDERER));
}

async function main() {
  // the session the app restores comes first
  await sleep(4000);
  await frames(10);
  hookReads();
  const cfg = await config();
  const refresh = await refreshInterval();
  const env = {
    userAgent: navigator.userAgent,
    gpu: gpuName(),
    cores: navigator.hardwareConcurrency,
    dpr: devicePixelRatio,
    screen: `${screen.width}×${screen.height}`,
    refreshMs: refresh,
  };
  log(`started: ${env.gpu}, ${Math.round(1000 / refresh)} Hz`);
  const md: string[] = [
    "# Замеры NekoRMedia",
    "",
    `- Дата: ${new Date().toISOString()}`,
    `- WebView2: ${/Edg\/([\d.]+)/.exec(env.userAgent)?.[1] ?? env.userAgent}`,
    `- Видеокарта: ${env.gpu}`,
    `- Ядер: ${env.cores}, экран ${env.screen} при ${env.dpr}×, ${Math.round(1000 / refresh)} Гц`,
    "",
  ];
  const json: Record<string, unknown> = { env };
  if (cfg.parts.includes("paint")) {
    try {
      const r = await benchPaint();
      md.push(r.md, "");
      json.paint = r.json;
    } catch (e) {
      md.push("## Рисовалка", "", `Замер прервался: ${errText(e)}`, "");
    }
  }
  if (cfg.parts.includes("video")) {
    try {
      const r = await benchVideo(cfg, refresh);
      md.push(r.md, "");
      json.video = r.json;
    } catch (e) {
      md.push("## Монтаж", "", `Замер прервался: ${errText(e)}`, "");
    }
  }
  if (cfg.parts.includes("layers")) {
    try {
      const r = await benchLayers(cfg, refresh);
      md.push(r.md, "");
      json.video = r.json;
    } catch (e) {
      md.push("## Монтаж", "", `Замер прервался: ${errText(e)}`, "");
    }
  }
  void gpuState;
  await post("result", { md: md.join("\n"), json });
}

main().catch((e) => post("result", { md: `Замер прервался: ${errText(e)}`, json: { error: errText(e) } }));
