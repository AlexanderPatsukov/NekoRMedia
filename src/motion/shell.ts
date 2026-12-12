// The Graphics tab's place in the window. The editor loads the first time the tab opens.
import { t } from "../i18n";
import { h } from "../ui";

type Editor = typeof import("./editor");
let mod: Editor | null = null;
let loading: Promise<Editor> | null = null;
let root: HTMLElement;
let on = false;

export function buildMotion(): HTMLElement {
  root = h("section", { class: "mo", hidden: true, "aria-label": t("ws.motion") });
  document.addEventListener("keyup", (e) => on && mod?.keyUpMotion(e));
  return root;
}

export function showMotion(v: boolean) {
  on = v;
  root.hidden = !v;
  if (mod) return mod.showMotion(v);
  if (!v) return;
  loading ??= import("./editor").then((m) => {
    m.mount(root);
    mod = m;
    return m;
  });
  void loading.then((m) => m.showMotion(on));
}

export const motionActive = () => on;
export const keyMotion = (e: KeyboardEvent) => mod?.keyMotion(e) ?? false;
