// The VOICE tab: the live voice changer (the microphone through effects while a call or a game listens to it).
// All of it is in live.ts; this only holds the tab.
import { t } from "../i18n";
import { h } from "../ui";
import { buildLive, refresh as refreshLive } from "./live";

let root: HTMLElement | null = null;
let shown = false;

export const voiceActive = () => shown;

export function buildVoice(): HTMLElement {
  root = h("section", { class: "vc", hidden: true, "aria-label": t("ws.voice") }, h("div", { class: "vc-body" }, buildLive()));
  return root;
}

export function showVoice(v: boolean) {
  if (!root || shown === v) return;
  shown = v;
  root.hidden = !v;
  if (v) void refreshLive();
}
