// Timeline markers and YouTube chapters. A marker is a named point on the sequence; the chapter list for the
// video description is built from them (YouTube wants 0:00 first, at least three chapters, each 10 s or longer).
import { t } from "./i18n";
import type { Marker, Project } from "./model";
import { sequenceDuration, uid } from "./model";
import { S, edit, emit, setTime } from "./store";
import { askName, dialog, h, toast } from "./ui";

export const MARKER_COLORS = ["#2d8ceb", "#5fbf7f", "#e5534b", "#e8b339", "#b07ce8", "#e87cc0", "#41c7c7", "#d0d0d0"];

export function markers(p: Project = S.project): Marker[] {
  return [...(p.markers ?? [])].sort((a, b) => a.t - b.t);
}

const frame = () => 1 / S.project.seq.fps;
const snapFrame = (v: number) => Math.round(v / frame()) * frame();

/** M: a marker at the playhead (or opens the existing one there for renaming). */
export function addMarkerAtPlayhead() {
  const at = snapFrame(S.time);
  const existing = markers().find((m) => Math.abs(m.t - at) < frame() / 2);
  if (existing) return renameMarker(existing);
  const n = markers().length + 1;
  const m: Marker = { id: uid("m"), t: at, name: `${t("marker.default")} ${n}`, color: MARKER_COLORS[0] };
  edit(() => (S.project.markers = [...(S.project.markers ?? []), m]));
  emit("view");
}

export async function renameMarker(m: Marker) {
  const name = await askName(t("marker.rename"), m.name, t("dlg.ok"), t("dlg.cancel"));
  if (name === null) return;
  edit(() => {
    const x = S.project.markers?.find((y) => y.id === m.id);
    if (x) x.name = name;
  });
}

export function setMarkerColor(m: Marker, color: string) {
  edit(() => {
    const x = S.project.markers?.find((y) => y.id === m.id);
    if (x) x.color = color;
  });
}

export function deleteMarker(m: Marker) {
  edit(() => (S.project.markers = (S.project.markers ?? []).filter((y) => y.id !== m.id)));
}

export function gotoMarker(dir: 1 | -1) {
  const list = markers();
  const next = dir > 0 ? list.find((m) => m.t > S.time + 1e-6) : [...list].reverse().find((m) => m.t < S.time - 1e-6);
  if (next) setTime(next.t);
}

// ------------------------------------------------------------ chapters

function stamp(sec: number, long: boolean) {
  const s = Math.floor(sec + 1e-6);
  const hh = Math.floor(s / 3600),
    mm = Math.floor(s / 60) % 60,
    ss = s % 60;
  const p2 = (n: number) => String(n).padStart(2, "0");
  return long ? `${hh}:${p2(mm)}:${p2(ss)}` : `${Math.floor(s / 60)}:${p2(ss)}`;
}

/** Chapter lines for the description, relative to the exported range (in/out), plus problems YouTube would reject. */
export function chapters(p: Project = S.project): { text: string; warnings: string[] } {
  const a = p.inPoint ?? 0;
  const b = p.outPoint ?? sequenceDuration(p);
  const list = markers(p)
    .filter((m) => m.t >= a - 1e-6 && m.t < b)
    .map((m) => ({ t: Math.max(0, m.t - a), name: m.name.trim() || t("marker.default") }));
  const warnings: string[] = [];
  if (!list.length || list[0].t >= 1) {
    list.unshift({ t: 0, name: t("chapters.intro") });
    warnings.push(t("chapters.warnFirst"));
  }
  if (list.length < 3) warnings.push(t("chapters.warnCount"));
  const total = b - a;
  for (let i = 0; i < list.length; i++) {
    const end = i + 1 < list.length ? list[i + 1].t : total;
    if (end - list[i].t < 10) warnings.push(t("chapters.warnShort", { name: list[i].name }));
  }
  const long = total >= 3600;
  return { text: list.map((c) => `${stamp(c.t, long)} ${c.name}`).join("\n"), warnings };
}

export function chaptersDialog() {
  const { text, warnings } = chapters();
  const area = h("textarea", { class: "fx-textarea chapters-text", rows: 10, spellcheck: false }) as HTMLTextAreaElement;
  area.value = text;
  const body = h(
    "div",
    { class: "form" },
    h("p", { class: "keys-note", style: "margin:0" }, t("chapters.hint")),
    area,
    warnings.length ? h("ul", { class: "chapters-warn" }, ...warnings.map((w) => h("li", {}, w))) : null,
  );
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(area.value);
      toast(t("chapters.copied"));
    } catch (e) {
      toast(String(e), "error");
    }
  };
  const d = dialog(t("chapters.title"), body, [
    h("button", { class: "btn", onclick: () => d.close() }, t("dlg.close")),
    h("button", { class: "btn primary", onclick: () => (copy(), d.close()) }, t("chapters.copy")),
  ]);
}
