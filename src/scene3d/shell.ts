// The 3D tab's place in the window. The editor itself (three.js and the path tracer, about a megabyte) loads the
// first time the tab opens, so starting the app does not wait for it.
import { t } from "../i18n";
import { h } from "../ui";

type Editor = typeof import("./editor");
let mod: Editor | null = null;
let loading: Promise<Editor> | null = null;
let root: HTMLElement;
let on = false;

export function build3D(): HTMLElement {
  root = h("section", { class: "s3", hidden: true, "aria-label": t("ws.3d") });
  return root;
}

export function show3D(v: boolean) {
  on = v;
  root.hidden = !v;
  if (mod) return mod.show3D(v);
  if (!v) return;
  loading ??= import("./editor").then((m) => {
    m.mount(root);
    mod = m;
    return m;
  });
  void loading.then((m) => m.show3D(on));
}

export const active3D = () => on;
export const dirty3D = () => mod?.dirty3D() ?? false;
export const key3D = (e: KeyboardEvent) => mod?.key3D(e) ?? false;
export const drop3D = (paths: string[]) => mod?.drop3D(paths);
export const autosave3D = async () => (mod ? mod.autosave3D() : true);
