// The office programs' command ribbon: a «Файл» button with its menu, a row of tabs, and under them the chosen tab's
// groups of commands, each group with its caption. Documents, Spreadsheets and Presentations share it, so the three
// look and work the same; each program only says what its tabs hold.
import { h, icon, showMenu, type IconName, type MenuItem } from "../ui";

export interface RGroup {
  label: string;
  items: (Node | null | false)[];
}
export interface RTab {
  id: string;
  label: string;
  groups: RGroup[];
}
export interface Ribbon {
  el: HTMLElement;
  select(id: string): void;
  current(): string;
}

/** big button: an icon over its label, for the commands people look for first */
export function big(ic: IconName, label: string, title: string, run: (e: MouseEvent) => void, keep?: () => void): HTMLButtonElement {
  return h("button", {
    class: "rb-big",
    title,
    "aria-label": title,
    onmousedown: (e: MouseEvent) => {
      e.preventDefault();
      keep?.();
    },
    onclick: run,
  }, icon(ic, 22), h("span", {}, label)) as HTMLButtonElement;
}
/** big button that opens a menu under itself */
export function bigMenu(ic: IconName, label: string, title: string, items: () => MenuItem[], keep?: () => void): HTMLButtonElement {
  const b = big(ic, label, title, (e) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    showMenu(r.left, r.bottom + 2, items());
  }, keep);
  b.querySelector("span")!.append(icon("chevronDown", 10));
  return b;
}
/** small commands stacked in rows inside a group */
export function rows(...rs: (Node | null | false)[][]): HTMLElement {
  return h("div", { class: "rb-col" }, ...rs.map((r) => h("div", { class: "rb-row" }, ...r.filter((x): x is Node => !!x))));
}

export function ribbon(o: { fileLabel: string; file: () => MenuItem[]; tabs: RTab[]; right?: Node[]; start?: string }): Ribbon {
  let cur = o.start ?? o.tabs[0].id;
  const tabBtns = new Map<string, HTMLButtonElement>();
  const bodies = new Map<string, HTMLElement>();
  const fileBtn = h("button", {
    class: "rb-file",
    onclick: (e: MouseEvent) => {
      const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
      showMenu(r.left, r.bottom + 2, o.file());
    },
  }, o.fileLabel) as HTMLButtonElement;
  const tabsRow = h("div", { class: "rb-tabs", role: "tablist" }, fileBtn);
  const bodyWrap = h("div", { class: "rb-bodies" });
  for (const t of o.tabs) {
    const b = h("button", { class: "rb-tab", role: "tab", onclick: () => select(t.id) }, t.label) as HTMLButtonElement;
    tabBtns.set(t.id, b);
    tabsRow.append(b);
    const body = h(
      "div",
      { class: "rb-body", role: "tabpanel" },
      ...t.groups.map((g) =>
        h("div", { class: "rb-grp" },
          h("div", { class: "rb-gbody" }, ...g.items.filter((x): x is Node => !!x)),
          h("div", { class: "rb-gcap" }, g.label),
        ),
      ),
    );
    // the wheel scrolls a narrow ribbon sideways
    body.addEventListener("wheel", (e) => {
      if (body.scrollWidth > body.clientWidth && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        body.scrollLeft += e.deltaY;
        e.preventDefault();
      }
    }, { passive: false });
    bodies.set(t.id, body);
    bodyWrap.append(body);
  }
  tabsRow.append(h("div", { class: "rb-sp" }), ...(o.right ?? []));
  function select(id: string) {
    if (!bodies.has(id)) return;
    cur = id;
    for (const [k, b] of tabBtns) {
      b.classList.toggle("on", k === id);
      b.setAttribute("aria-selected", String(k === id));
    }
    for (const [k, b] of bodies) b.hidden = k !== id;
  }
  select(cur);
  return { el: h("div", { class: "rb" }, tabsRow, bodyWrap), select, current: () => cur };
}
