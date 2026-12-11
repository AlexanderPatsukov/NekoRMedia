// Project panel: linked media list with thumbnails, status, search, drag to timeline.
import { t } from "./i18n";
import type { MediaItem } from "./model";
import { rt } from "./media";
import { S, emit, on } from "./store";
import { externalDrop, externalHover, externalLeave, timelineRect } from "./timeline";
import { h, icon, iconButton, shortDuration, showMenu } from "./ui";

let listEl: HTMLElement;
let countEl: HTMLElement;
let query = "";

export interface BinActions {
  importDialog: () => void;
  insertAtPlayhead: (m: MediaItem[]) => void;
  reveal: (path: string) => void;
  remove: (m: MediaItem) => void;
}
let actions: BinActions;

export function buildBin(host: HTMLElement, a: BinActions) {
  actions = a;
  countEl = h("span", { class: "bin-count" });
  const search = h("input", { class: "bin-search", type: "search", placeholder: t("bin.search"), "aria-label": t("bin.search") }) as HTMLInputElement;
  search.addEventListener("input", () => {
    query = search.value.toLowerCase();
    render();
  });
  search.addEventListener("keydown", (e) => e.stopPropagation());
  const tools = h(
    "div",
    { class: "bin-tools" },
    h("div", { class: "bin-search-wrap" }, icon("search", 13), search),
    iconButton("upload", t("bin.import"), () => actions.importDialog()),
  );
  listEl = h("div", { class: "bin-list", role: "listbox", "aria-label": t("panel.project") });
  host.append(tools, listEl, h("div", { class: "bin-foot" }, countEl));
  on("media", render);
  on("project", render);
  on("lang", () => {
    search.placeholder = t("bin.search");
    lastSig = "";
    render();
  });
  render();
}

function kindIcon(m: MediaItem) {
  return icon(m.kind === "audio" ? "music" : m.kind === "image" ? "image" : "film", 13);
}

let lastSig = "";
function render() {
  const items = S.project.media.filter((m) => !query || m.name.toLowerCase().includes(query));
  // the project event fires on every drag step; only rebuild when the list itself changed
  const sig =
    query + "|" + [...S.selMedia].join(",") + "|" +
    S.project.media
      .map((m) => {
        const r = rt(m.id);
        return `${m.id}:${r.offline}:${r.progress === null ? "" : Math.round(r.progress * 100)}:${!!r.error}:${r.thumbs.filter((i) => i.complete).length}`;
      })
      .join(";");
  if (sig === lastSig && listEl.childElementCount > 0) return;
  lastSig = sig;
  countEl.textContent = t("bin.items", { n: S.project.media.length });
  listEl.replaceChildren();
  if (S.project.media.length === 0) {
    listEl.append(
      h(
        "div",
        { class: "bin-empty" },
        icon("upload", 22),
        h("strong", {}, t("bin.empty.title")),
        h("p", {}, t("bin.empty.body")),
        h("button", { class: "btn", onclick: () => actions.importDialog() }, t("file.import")),
      ),
    );
    return;
  }
  for (const m of items) listEl.append(row(m));
}

function row(m: MediaItem): HTMLElement {
  const r = rt(m.id);
  const thumb = h("div", { class: `bin-thumb bt-${m.kind}` });
  const img = r.thumbs.find((i) => i.complete && i.naturalWidth > 0) ?? r.thumbs[Math.floor(r.thumbs.length / 3)];
  if (img?.src) thumb.append(h("img", { src: img.src, alt: "", draggable: false }));
  else thumb.append(kindIcon(m));
  let status: HTMLElement;
  if (r.offline) status = h("span", { class: "badge bad" }, icon("warn", 11), t("bin.offline"));
  else if (r.progress !== null) status = h("span", { class: "badge" }, t("bin.proxy", { p: Math.round(r.progress * 100) }));
  else if (r.error) status = h("span", { class: "badge bad", title: r.error }, icon("warn", 11));
  else
    status = h(
      "span",
      { class: "badge ok", title: `${m.pasted ? t("bin.pasted") : t("bin.linked")}: ${m.path}`, "aria-label": `${t("bin.linked")}: ${m.path}` },
      icon("link", 12),
    );
  // duration first: it is what people scan for
  const meta =
    m.kind === "image" ? `${m.width}×${m.height}` : m.kind === "audio" ? shortDuration(m.duration) : `${shortDuration(m.duration)} · ${m.width}×${m.height} · ${Math.round(m.fps * 100) / 100} fps`;
  const el = h(
    "div",
    { class: `bin-item${S.selMedia.has(m.id) ? " sel" : ""}`, role: "option", "aria-selected": S.selMedia.has(m.id), title: m.path, tabindex: 0 },
    thumb,
    h("div", { class: "bin-info" }, h("div", { class: "bin-name" }, m.name), h("div", { class: "bin-meta" }, h("span", {}, meta), status)),
  );
  el.addEventListener("pointerdown", (e) => onItemDown(e, m));
  el.addEventListener("dblclick", () => actions.insertAtPlayhead([m]));
  el.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    if (!S.selMedia.has(m.id)) {
      S.selMedia = new Set([m.id]);
      render();
    }
    showMenu(e.clientX, e.clientY, [
      { label: t("bin.insert"), run: () => actions.insertAtPlayhead(S.project.media.filter((x) => S.selMedia.has(x.id))) },
      { label: t("bin.reveal"), run: () => actions.reveal(m.path) },
      { sep: true },
      { label: t("bin.remove"), run: () => actions.remove(m) },
    ]);
  });
  return el;
}

/** Pointer-driven drag (HTML5 DnD is taken by the native file drop). */
function onItemDown(e: PointerEvent, m: MediaItem) {
  if (e.button !== 0) return;
  if (e.ctrlKey || e.shiftKey) {
    if (S.selMedia.has(m.id)) S.selMedia.delete(m.id);
    else S.selMedia.add(m.id);
  } else if (!S.selMedia.has(m.id)) S.selMedia = new Set([m.id]);
  render();
  emit("selection");
  const sx = e.clientX,
    sy = e.clientY;
  let dragging = false;
  let chip: HTMLElement | null = null;
  const items = () => S.project.media.filter((x) => S.selMedia.has(x.id));
  const inside = (ev: PointerEvent) => {
    const r = timelineRect();
    return ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom;
  };
  const move = (ev: PointerEvent) => {
    if (!dragging && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 5) return;
    if (!dragging) {
      dragging = true;
      chip = h("div", { class: "drag-chip" }, kindIcon(m), h("span", {}, items().length > 1 ? `${items().length} items` : m.name));
      document.body.append(chip);
      document.body.classList.add("dragging");
    }
    chip!.style.transform = `translate(${ev.clientX + 12}px, ${ev.clientY + 8}px)`;
    if (inside(ev)) externalHover(ev.clientX, ev.clientY, items());
    else externalLeave();
  };
  const up = (ev: PointerEvent) => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    document.body.classList.remove("dragging");
    chip?.remove();
    if (dragging) {
      if (inside(ev)) externalDrop(ev.clientX, ev.clientY, items());
      else externalLeave();
    }
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}
