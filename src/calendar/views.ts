// The Calendar's views: a day and a week as a grid of hours, a month as a grid of days. Records move by dragging
// (with Ctrl: a copy), a block of time gets longer or shorter by its lower edge, and dragging over empty hours draws a
// new event. Lists elsewhere (the Inbox, Today) use the same dragging, so a task can be dropped on an hour.
import { getLang, t } from "../i18n";
import { h, icon } from "../ui";
import { dayStr, isDay, shownTitle, stamp, timeStr, toDate, type Item, type Occ } from "./api";

export type View = "day" | "week" | "month" | "agenda";
/** pixels an hour takes in the grid: Ctrl and the wheel change it, and it is kept */
const HOUR_KEY = "nv.cal.hour";
// at the lowest a quarter is 14px: a line-high block covers at most a few pixels of the next one
export const HOUR_MIN = 56;
export const HOUR_MAX = 160;
export let HOUR = Math.min(HOUR_MAX, Math.max(HOUR_MIN, Number(localStorage.getItem(HOUR_KEY)) || 80));
export function setHour(px: number) {
  HOUR = Math.round(Math.min(HOUR_MAX, Math.max(HOUR_MIN, px)));
  localStorage.setItem(HOUR_KEY, String(HOUR));
}
/** a block is never lower than one line of text, however short its time (at the usual 80px an hour, a quarter is just that) */
const BLOCK_MIN = 18;
/** below this a block is one line: its title and when it starts */
const BLOCK_LINE = 38;
/** a block starting this far (px) into another steps in over it; closer, they stand side by side */
const NEST_GAP = 28;
/** how far (px) each step in goes */
const NEST_STEP = 14;

/** what is dragged: a record, and which of its repeats with its times */
export interface Src {
  id: string;
  occ: string;
  start: string | null;
  end: string | null;
}
export type Target = { kind: "time"; start: string } | { kind: "day"; day: string; whole: boolean } | { kind: "inbox" } | { kind: "today" };

/** what the views need from the page */
export interface Ctx {
  item(id: string): Item | undefined;
  color(it: Item): string;
  isSel(id: string, occ: string): boolean;
  select(id: string, occ?: string): void;
  drop(src: Src, to: Target, copy: boolean): void;
  resize(src: Src, end: string): void;
  newEvent(start: string, end: string, title: string): void;
  tick(it: Item, o: Occ, done: boolean): void;
  openDay(day: string): void;
}

const locale = () => (getLang() === "ru" ? "ru-RU" : "en-US");
const p2 = (n: number) => String(n).padStart(2, "0");
const hm = (min: number) => `${p2(Math.floor(min / 60))}:${p2(min % 60)}`;
export const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
export const dayStart = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
/** weeks start on Monday in Russian, on Sunday in English */
export function weekStart(d: Date): Date {
  const first = getLang() === "ru" ? 1 : 0;
  return addDays(d, -((d.getDay() - first + 7) % 7));
}
/** the days the view shows */
export function viewDays(view: View, cursor: Date): Date[] {
  if (view === "day") return [dayStart(cursor)];
  if (view === "week") return Array.from({ length: 7 }, (_, i) => addDays(weekStart(cursor), i));
  const first = weekStart(new Date(cursor.getFullYear(), cursor.getMonth(), 1));
  return Array.from({ length: 42 }, (_, i) => addDays(first, i));
}

// ------------------------------------------------------------ one record in a view

/** the end of a repeat as a Date: a time, the day after a whole day's last day, or half an hour on */
function endOf(o: Occ): Date {
  const s = toDate(o.start);
  if (isDay(o.start)) return addDays(o.end ? toDate(o.end) : s, 1);
  if (o.end && !isDay(o.end)) return toDate(o.end);
  return new Date(s.getTime() + 30 * 60000);
}

function timeText(o: Occ): string {
  if (isDay(o.start)) return "";
  return timeStr(toDate(o.start)) + (o.end && !isDay(o.end) ? `–${timeStr(toDate(o.end))}` : "");
}

function tick(ctx: Ctx, it: Item, o: Occ): HTMLElement {
  return h("input", {
    type: "checkbox",
    class: "cal-tick",
    checked: o.done,
    title: t("cal.markDone"),
    onpointerdown: (e: PointerEvent) => e.stopPropagation(),
    onclick: (e: MouseEvent) => e.stopPropagation(),
    onchange: (e: Event) => ctx.tick(it, o, (e.target as HTMLInputElement).checked),
  });
}

/** A record as one line (the all-day strip, a month's day, the side lists); it can be dragged. */
export function chip(ctx: Ctx, it: Item, o: Occ, withTime = true): HTMLElement {
  const el = h(
    "div",
    {
      class: `cal-chipr${ctx.isSel(it.id, o.occ) ? " on" : ""}${o.done ? " done" : ""}${it.priority >= 2 ? " urgent" : it.priority === 1 ? " important" : ""}`,
      style: `--c:${ctx.color(it)}`,
      "data-key": `${it.id}|${o.occ}`,
      tabindex: -1,
      title: shownTitle(it, o.occ),
    },
    it.kind === "task" ? tick(ctx, it, o) : h("span", { class: "cal-dot" }),
    withTime && timeText(o) ? h("span", { class: "cal-time" }, timeStr(toDate(o.start))) : "",
    h("span", { class: "cal-title" }, shownTitle(it, o.occ)),
    it.rrule || it.afterDone ? h("span", { class: "cal-ic" }, icon("repeat", 11)) : "",
  );
  const len = o.start && !isDay(o.start) && o.end && !isDay(o.end) ? (toDate(o.end).getTime() - toDate(o.start).getTime()) / 60000 : (it.estimate ?? 60);
  draggable(ctx, el, { id: it.id, occ: o.occ, start: o.start || null, end: o.end }, () => 0, len);
  return el;
}

// ------------------------------------------------------------ dragging

/** A press on the views takes no focus, so a field being typed in is left here (and its change saved) first. */
function leaveField() {
  const a = document.activeElement as HTMLElement | null;
  if (a && a !== document.body && a.matches("input, textarea, select")) a.blur();
}

let marked: HTMLElement | null = null;
let preview: HTMLElement | null = null;
function unmark() {
  marked?.classList.remove("drop");
  marked = null;
  preview?.remove();
  preview = null;
}

/** where a drop would go under the pointer (a time in a column is snapped to 15 minutes, 5 with Alt) */
function targetAt(x: number, y: number, alt: boolean, grabMin: number): { tg: Target; el: HTMLElement; min?: number } | null {
  const el = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-drop]");
  if (!el) return null;
  const d = el.dataset.drop!;
  if (d.startsWith("col:")) {
    const r = el.getBoundingClientRect();
    const step = alt ? 5 : 15;
    const m = Math.min(1440 - step, Math.max(0, Math.round(((y - r.top) / HOUR) * 60 / step - grabMin / step) * step));
    return { tg: { kind: "time", start: `${d.slice(4)}T${hm(m)}` }, el, min: m };
  }
  if (d.startsWith("allday:")) return { tg: { kind: "day", day: d.slice(7), whole: true }, el };
  if (d.startsWith("cell:")) return { tg: { kind: "day", day: d.slice(5), whole: false }, el };
  if (d === "inbox" || d === "today") return { tg: { kind: d }, el };
  return null;
}

/**
 * Pressing on a record: a click picks it; moved a little, it is dragged to wherever it is let go. `grabMin`: how far
 * below the record's start it was taken (in minutes), so a block keeps its place under the pointer.
 */
export function draggable(ctx: Ctx, el: HTMLElement, src: Src, grabMin: () => number = () => 0, lenMin = 60) {
  el.addEventListener("pointerdown", (e0) => {
    if (e0.button !== 0) return;
    e0.preventDefault();
    leaveField();
    const x0 = e0.clientX;
    const y0 = e0.clientY;
    const grab = grabMin();
    let ghost: HTMLElement | null = null;
    let last: Target | null = null;
    const move = (e: PointerEvent) => {
      if (!ghost) {
        if (Math.hypot(e.clientX - x0, e.clientY - y0) < 4) return;
        ghost = el.cloneNode(true) as HTMLElement;
        ghost.className = `${el.className} cal-ghost`;
        ghost.style.cssText = `--c:${el.style.getPropertyValue("--c")};width:${Math.min(el.getBoundingClientRect().width, 220)}px`;
        document.body.append(ghost);
        document.body.classList.add("cal-dragging");
      }
      ghost.style.left = `${e.clientX + 10}px`;
      ghost.style.top = `${e.clientY + 6}px`;
      const at = targetAt(e.clientX, e.clientY, e.altKey, grab);
      unmark();
      last = at?.tg ?? null;
      if (!at) return;
      if (at.min !== undefined) {
        preview = h("div", { class: "cal-prev", style: `top:${(at.min / 60) * HOUR}px;height:${Math.max(14, (lenMin / 60) * HOUR - 2)}px` });
        at.el.append(preview);
      } else {
        marked = at.el;
        marked.classList.add("drop");
      }
    };
    const end = (e: PointerEvent | null) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("keydown", key, true);
      unmark();
      document.body.classList.remove("cal-dragging");
      const was = ghost;
      ghost?.remove();
      ghost = null;
      if (!e) return;
      if (!was) return ctx.select(src.id, src.occ || undefined);
      if (last) ctx.drop(src, last, e.ctrlKey || e.metaKey);
    };
    const up = (e: PointerEvent) => end(e);
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      end(null);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("keydown", key, true);
  });
}

/** The lower edge of a block: dragged, the block ends later or sooner (at least one step long). */
function resizable(ctx: Ctx, handle: HTMLElement, block: HTMLElement, col: HTMLElement, src: Src, startMin: number) {
  handle.addEventListener("pointerdown", (e0) => {
    if (e0.button !== 0) return;
    e0.preventDefault();
    e0.stopPropagation();
    leaveField();
    const day = col.dataset.drop!.slice(4);
    let endMin: number | null = null;
    const move = (e: PointerEvent) => {
      const step = e.altKey ? 5 : 15;
      const r = col.getBoundingClientRect();
      const m = Math.round((((e.clientY - r.top) / HOUR) * 60) / step) * step;
      endMin = Math.min(1440, Math.max(startMin + step, m));
      block.style.height = `${((endMin - startMin) / 60) * HOUR - 2}px`;
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      if (endMin === null) return;
      const end = endMin >= 1440 ? `${dayStr(addDays(toDate(day), 1))}T00:00` : `${day}T${hm(endMin)}`;
      ctx.resize(src, end);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  });
}

/** Dragging over empty hours: a new event there, its title typed in place (Enter keeps it, Esc drops it). */
function drawable(ctx: Ctx, col: HTMLElement) {
  col.addEventListener("pointerdown", (e0) => {
    if (e0.button !== 0 || e0.target !== col) return;
    e0.preventDefault();
    leaveField();
    const day = col.dataset.drop!.slice(4);
    const r = col.getBoundingClientRect();
    const at = (y: number, step: number, up: boolean) => {
      const m = (((y - r.top) / HOUR) * 60) / step;
      return Math.min(1440, Math.max(0, (up ? Math.ceil(m) : Math.floor(m)) * step));
    };
    let box: HTMLElement | null = null;
    let a = 0;
    let b = 0;
    const move = (e: PointerEvent) => {
      if (!box && Math.abs(e.clientY - e0.clientY) < 6) return;
      const step = e.altKey ? 5 : 15;
      const m0 = at(e0.clientY, step, false);
      const m1 = at(e.clientY, step, e.clientY > e0.clientY);
      a = Math.min(m0, m1);
      b = Math.max(m0, m1, a + step);
      if (!box) {
        box = h("div", { class: "cal-blk cal-newblk" });
        col.append(box);
      }
      box.style.top = `${(a / 60) * HOUR}px`;
      box.style.height = `${((b - a) / 60) * HOUR - 2}px`;
      box.textContent = `${hm(a)}–${hm(Math.min(b, 1439))}`;
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      if (!box) return;
      const blk = box;
      const start = `${day}T${hm(a)}`;
      const end = b >= 1440 ? `${dayStr(addDays(toDate(day), 1))}T00:00` : `${day}T${hm(b)}`;
      const input = h("input", { class: "inp cal-newin", placeholder: t("cal.titlePh"), spellcheck: true }) as HTMLInputElement;
      let done = false;
      const finish = (keep: boolean) => {
        if (done) return;
        done = true;
        const title = input.value.trim();
        blk.remove();
        if (keep) ctx.newEvent(start, end, title);
      };
      input.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.key === "Enter") finish(true);
        if (e.key === "Escape") finish(false);
      });
      input.addEventListener("blur", () => finish(!!input.value.trim()));
      blk.append(input);
      input.focus();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  });
}

// ------------------------------------------------------------ a day and a week

interface Seg {
  o: Occ;
  it: Item;
  s: number;
  e: number;
  /** steps in: it starts well inside a longer block and is drawn over it, its title clear of that block's */
  nest: number;
  col: number;
  cols: number;
  /** the block ends here (not cut at midnight), so its edge can be dragged */
  ends: boolean;
}

/** A block starting well inside a longer one is drawn over it, a step in (a stand-up in a three-hour edit keeps the
 *  edit's width); blocks starting about together stand side by side, sharing the width of their step. */
function layout(all: Seg[]) {
  const near = (NEST_GAP / HOUR) * 60;
  all.sort((a, b) => a.s - b.s || b.e - a.e);
  for (let i = 0; i < all.length; i++) {
    const sg = all[i];
    const under = all.slice(0, i).filter((a) => a.e > sg.s && sg.s - a.s >= near);
    sg.nest = under.length ? Math.max(...under.map((a) => a.nest)) + 1 : 0;
  }
  for (const n of new Set(all.map((s) => s.nest))) columns(all.filter((s) => s.nest === n));
}

function columns(segs: Seg[]) {
  let group: Seg[] = [];
  let ends: number[] = [];
  let groupEnd = -1;
  const close = () => group.forEach((g) => (g.cols = ends.length));
  for (const sg of segs) {
    if (sg.s >= groupEnd) {
      close();
      group = [];
      ends = [];
    }
    let c = ends.findIndex((e) => e <= sg.s);
    if (c < 0) {
      c = ends.length;
      ends.push(sg.e);
    } else ends[c] = sg.e;
    sg.col = c;
    group.push(sg);
    groupEnd = Math.max(groupEnd, sg.e);
  }
  close();
}

/** The hours of one or more days, with a strip for whole days above them. */
export function timeGrid(ctx: Ctx, days: Date[], occs: Occ[], now: Date): HTMLElement {
  const n = days.length;
  const cols = `52px repeat(${n}, minmax(0, 1fr))`;
  const today = dayStr(now);
  const head = h(
    "div",
    { class: "cal-tg-row cal-tg-dh", style: `grid-template-columns:${cols}` },
    h("div", {}),
    ...days.map((d) => {
      const ds = dayStr(d);
      return h(
        "button",
        { class: `cal-dhead${ds === today ? " today" : ""}`, onclick: () => ctx.openDay(ds) },
        h("span", {}, d.toLocaleDateString(locale(), { weekday: "short" })),
        h("b", {}, String(d.getDate())),
      );
    }),
  );
  const strip = days.map((d) => h("div", { class: "cal-allday", "data-drop": `allday:${dayStr(d)}` }));
  const columns = days.map((d) => {
    const c = h("div", { class: `cal-col${dayStr(d) === today ? " today" : ""}`, "data-drop": `col:${dayStr(d)}`, style: `height:${24 * HOUR}px` });
    drawable(ctx, c);
    return c;
  });
  const segs: Seg[][] = days.map(() => []);
  for (const o of occs) {
    const it = ctx.item(o.id);
    if (!it || !o.start) continue;
    const s = toDate(o.start);
    const e = endOf(o);
    days.forEach((d, i) => {
      const d0 = d.getTime();
      const d1 = addDays(d, 1).getTime();
      if (e.getTime() <= d0 || s.getTime() >= d1) return;
      if (isDay(o.start)) {
        strip[i].append(chip(ctx, it, o, false));
        return;
      }
      const ss = Math.max(s.getTime(), d0);
      const ee = Math.min(e.getTime(), d1);
      segs[i].push({ o, it, s: (ss - d0) / 60000, e: (ee - d0) / 60000, nest: 0, col: 0, cols: 1, ends: e.getTime() <= d1 });
    });
  }
  segs.forEach((list, i) => {
    layout(list);
    for (const sg of list) columns[i].append(block(ctx, sg, columns[i]));
  });
  // the time now, in today's column
  const ti = days.findIndex((d) => dayStr(d) === today);
  if (ti >= 0) columns[ti].append(h("div", { class: "cal-now", style: `top:${((now.getHours() * 60 + now.getMinutes()) / 60) * HOUR}px` }));
  const gutter = h("div", { class: "cal-gut", style: `height:${24 * HOUR}px` }, ...Array.from({ length: 24 }, (_, i) => h("span", { style: `top:${i * HOUR}px` }, i ? `${p2(i)}:00` : "")));
  return h(
    "div",
    { class: `cal-tg${n === 1 ? " one" : ""}`, style: `--hour:${HOUR}px` },
    h("div", { class: "cal-tg-top" }, head, h("div", { class: "cal-tg-row", style: `grid-template-columns:${cols}` }, h("div", { class: "cal-adl" }, t("cal.allDay")), ...strip)),
    h("div", { class: "cal-tg-row cal-tg-body", style: `grid-template-columns:${cols}` }, gutter, ...columns),
  );
}

function block(ctx: Ctx, sg: Seg, col: HTMLElement): HTMLElement {
  const { o, it } = sg;
  const height = Math.max(BLOCK_MIN, ((sg.e - sg.s) / 60) * HOUR - 2);
  const line = height < BLOCK_LINE;
  const el = h(
    "div",
    {
      class: `cal-blk${ctx.isSel(it.id, o.occ) ? " on" : ""}${o.done ? " done" : ""}${line ? " short" : ""}${sg.nest ? " nested" : ""}${it.priority >= 2 ? " urgent" : it.priority === 1 ? " important" : ""}`,
      style: `--c:${ctx.color(it)};z-index:${1 + sg.nest};top:${(sg.s / 60) * HOUR}px;height:${height}px;left:calc((100% - ${sg.nest * NEST_STEP}px) * ${sg.col / sg.cols} + ${sg.nest * NEST_STEP + 1}px);width:calc((100% - ${sg.nest * NEST_STEP}px) / ${sg.cols} - 3px)`,
      "data-key": `${it.id}|${o.occ}`,
      tabindex: -1,
    },
    h("div", { class: "cal-blk-t" }, it.kind === "task" ? tick(ctx, it, o) : "", h("b", {}, shownTitle(it, o.occ)), it.rrule || it.afterDone ? icon("repeat", 11) : ""),
    // one line: only when it starts (the length shows as the block's height)
    h("small", { title: timeText(o) }, line ? timeStr(toDate(o.start)) : timeText(o)),
  );
  const src: Src = { id: it.id, occ: o.occ, start: o.start, end: o.end };
  // taken lower down, a block stays where it was under the pointer
  let grab = 0;
  el.addEventListener("pointerdown", (e) => (grab = ((e.clientY - el.getBoundingClientRect().top) / HOUR) * 60), true);
  draggable(ctx, el, src, () => grab, sg.e - sg.s);
  if (sg.ends) {
    const handle = h("div", { class: "cal-rs" });
    el.append(handle);
    resizable(ctx, handle, el, col, src, sg.s);
  }
  return el;
}

// ------------------------------------------------------------ a month

/** Six weeks of days; each shows a few records and "+N more", which opens the day. */
export function monthGrid(ctx: Ctx, cursor: Date, occs: Occ[], now: Date): HTMLElement {
  const days = viewDays("month", cursor);
  const today = dayStr(now);
  const per = new Map<string, { o: Occ; it: Item }[]>();
  for (const o of occs) {
    const it = ctx.item(o.id);
    if (!it || !o.start) continue;
    const s = dayStart(toDate(o.start));
    const e = endOf(o);
    // a record over several days is shown on each of them
    for (let d = s; d.getTime() < e.getTime() && d.getTime() <= days[41].getTime(); d = addDays(d, 1)) {
      const k = dayStr(d);
      if (!per.has(k)) per.set(k, []);
      per.get(k)!.push({ o, it });
      if (!isDay(o.start)) break;
    }
  }
  const MAX = 3;
  const cells = days.map((d) => {
    const ds = dayStr(d);
    const list = (per.get(ds) ?? []).sort((a, b) => Number(!isDay(a.o.start)) - Number(!isDay(b.o.start)) || a.o.start.localeCompare(b.o.start));
    const shown = list.length > MAX + 1 ? list.slice(0, MAX) : list;
    return h(
      "div",
      { class: `cal-cell${d.getMonth() !== cursor.getMonth() ? " other" : ""}${ds === today ? " today" : ""}`, "data-drop": `cell:${ds}` },
      h("button", { class: "cal-cell-n", onclick: () => ctx.openDay(ds) }, String(d.getDate())),
      ...shown.map(({ o, it }) => chip(ctx, it, o)),
      list.length > shown.length ? h("button", { class: "cal-more", onclick: () => ctx.openDay(ds) }, t("cal.more", { n: list.length - shown.length })) : "",
    );
  });
  const names = days.slice(0, 7).map((d) => h("div", { class: "cal-mh" }, d.toLocaleDateString(locale(), { weekday: "short" })));
  return h("div", { class: "cal-month" }, h("div", { class: "cal-mrow7" }, ...names), h("div", { class: "cal-mgrid" }, ...cells));
}

// ------------------------------------------------------------ the small month on the left

export function miniMonth(month: Date, cursor: Date, view: View, now: Date, pick: (d: Date) => void, page: (by: number) => void): HTMLElement {
  const days = viewDays("month", month);
  const shown = new Set(view === "month" ? [] : viewDays(view === "agenda" ? "day" : view, cursor).map(dayStr));
  const today = dayStr(now);
  const title = month.toLocaleDateString(locale(), { month: "long", year: "numeric" });
  return h(
    "div",
    { class: "cal-mini" },
    h(
      "div",
      { class: "cal-mini-h" },
      h("button", { class: "ibtn ibtn-sm", title: t("cal.prev"), onclick: () => page(-1) }, icon("left", 13)),
      h("b", {}, title),
      h("button", { class: "ibtn ibtn-sm", title: t("cal.nextP"), onclick: () => page(1) }, icon("right", 13)),
    ),
    h("div", { class: "cal-mini-g" }, ...days.slice(0, 7).map((d) => h("span", { class: "cal-mini-wd" }, d.toLocaleDateString(locale(), { weekday: "narrow" }))), ...days.map((d) => {
      const ds = dayStr(d);
      return h(
        "button",
        {
          class: `cal-mini-d${d.getMonth() !== month.getMonth() ? " other" : ""}${ds === today ? " today" : ""}${shown.has(ds) || (view === "month" && d.getMonth() === cursor.getMonth() && d.getFullYear() === cursor.getFullYear()) ? " in" : ""}`,
          onclick: () => pick(d),
        },
        String(d.getDate()),
      );
    })),
  );
}

/** The days a view needs records for: a day before its first, for blocks that go on past midnight. */
export function viewRange(view: View, cursor: Date, now: Date, ahead: number): [string, string] {
  if (view === "agenda") {
    const f = dayStart(now);
    return [stamp(f), stamp(new Date(addDays(f, ahead).getTime() - 60000))];
  }
  const days = viewDays(view, cursor);
  return [stamp(addDays(days[0], -1)), stamp(new Date(addDays(days[days.length - 1], 1).getTime() - 60000))];
}

/** "17 December 2026", "14 – 20 Dec 2026", "December 2026" */
export function rangeTitle(view: View, cursor: Date): string {
  if (view === "day") return cursor.toLocaleDateString(locale(), { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  if (view === "month") {
    const s = cursor.toLocaleDateString(locale(), { month: "long", year: "numeric" });
    return s.charAt(0).toUpperCase() + s.slice(1);
  }
  if (view === "agenda") return t("cal.next");
  const days = viewDays("week", cursor);
  const a = days[0];
  const b = days[6];
  const same = a.getMonth() === b.getMonth();
  const left = a.toLocaleDateString(locale(), same ? { day: "numeric" } : { day: "numeric", month: "short" });
  return `${left} – ${b.toLocaleDateString(locale(), { day: "numeric", month: "short", year: "numeric" })}`;
}
