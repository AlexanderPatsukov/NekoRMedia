// The Calendar's tab. On the left: a small month, the calendars, the Inbox (tasks without a date), Today and what was
// missed. In the middle: a day, a week, a month or "What's next" (the coming days as one list), or what a search found.
// On the right: the chosen record's card, where every change is saved at once. Records are dragged between all of them.
import { listen } from "@tauri-apps/api/event";
import { getLang, t, type I18nKey } from "../i18n";
import { comboLabel, comboOf } from "../capconfig";
import { matchCalendar } from "../keymap";
import { askName, dialog, field, h, icon, iconButton, showMenu, toast } from "../ui";
import { cal, calName, clockLeft, dayStr, errText, isDay, minText, readOnly, remText, shownTitle, stamp, timeStr, toDate, type Attach, type Cal, type CalState, type Focus, type Item, type Occ, type OpenReq, type Settings, type Which } from "./api";
import { attachIcon, attachMenu, fromPath, openAttach } from "./attach";
import { dataSection, exportIcs, importIcs, subscribeDialog, subStatus } from "./data";
import { quickBox } from "./quick";
import { addDays, chip, dayStart, miniMonth, monthGrid, rangeTitle, setHour, timeGrid, viewDays, viewRange, HOUR, type Ctx, type Src, type Target, type View } from "./views";

let root: HTMLElement | null = null;
let shown = false;
let st: CalState | null = null;
let occs: Occ[] = [];
/** today's repeats, for the Today list on the left */
let todayOccs: Occ[] = [];
let sel: { id: string; occ?: string } | null = null;
let side: HTMLElement;
let center: HTMLElement;
let card: HTMLElement;
let addBox: HTMLInputElement;
let searchBox: HTMLInputElement;
let titleEl: HTMLElement;
let viewBtns: HTMLElement;
let widgetBtn: HTMLButtonElement | null = null;
/** days "What's next" looks ahead */
const AHEAD = 60;
const VIEWS: View[] = ["day", "week", "month", "agenda"];
let view: View = (() => {
  try {
    const v = localStorage.getItem("nv.cal.view") as View | null;
    if (v && VIEWS.includes(v)) return v;
  } catch {}
  return "week";
})();
/** the day the view is on */
let cursor = dayStart(new Date());
/** the month the small month shows */
let miniAt = new Date(cursor.getFullYear(), cursor.getMonth(), 1);
/** the range the grid was last scrolled for, so a redraw keeps the place and a new range starts in the morning */
let drawnFor = "";
/** the next drawing redraws the card even while something in it has the focus */
let forceCard = false;
/** after the card is drawn again: what gets the focus */
let focusAfter = "";

export const calendarActive = () => shown;
/** the focus timer as Rust has it (on any task) */
let focusNow: Focus | null = null;

const locale = () => (getLang() === "ru" ? "ru-RU" : "en-US");
const p2 = (n: number) => String(n).padStart(2, "0");

function dayTitle(d: Date): string {
  const today = dayStart(new Date());
  const diff = Math.round((dayStart(d).getTime() - today.getTime()) / 86400000);
  const date = d.toLocaleDateString(locale(), { weekday: "short", day: "numeric", month: "long" });
  if (diff === 0) return `${t("cal.today")} · ${date}`;
  if (diff === 1) return `${t("cal.tomorrow")} · ${date}`;
  return date;
}

/** "at the start", "15 min before", "1 day before at 9:00" */

const item = (id: string) => st?.items.find((i) => i.id === id);
const calOf = (it: Item) => st?.calendars.find((c) => c.id === it.calendar) ?? st?.calendars[0];
const hiddenCal = (it: Item) => !!st?.calendars.find((c) => c.id === it.calendar)?.hidden;
const visible = (o: Occ) => {
  const it = item(o.id);
  return !!it && !hiddenCal(it);
};
/** how many days a task has been moving on by itself: 0 when it has not */
function carriedDays(it: Item): number {
  if (!it.carriedFrom) return 0;
  return Math.max(0, Math.round((dayStart(new Date()).getTime() - toDate(it.carriedFrom).getTime()) / 86400000)) + 1;
}
/** a record without a date (a task in the Inbox) as a "repeat" the lists can show */
const bare = (it: Item): Occ => ({ id: it.id, occ: "", start: it.start ?? "", end: it.end, done: it.done, repeats: false });

// ------------------------------------------------------------ loading

async function reload() {
  try {
    st = await cal.state();
    const now = new Date();
    const [from, to] = viewRange(view, cursor, now, AHEAD);
    occs = await cal.list(from, to);
    const d0 = dayStart(now);
    todayOccs = await cal.list(stamp(d0), stamp(new Date(addDays(d0, 1).getTime() - 60000)));
  } catch (e) {
    toast(errText(e), "error");
    return;
  }
  drawAll();
}

function drawAll() {
  widgetBtn?.classList.toggle("on", !!st?.settings.widget.on);
  drawSide();
  drawCenter();
  // the card is left alone while something in it is being typed in
  if (forceCard || !card.contains(document.activeElement) || !sel || !item(sel.id)) {
    forceCard = false;
    drawCard();
  }
}

/** The chosen record shown as chosen everywhere, without drawing anything again. */
function markSel() {
  root?.querySelectorAll<HTMLElement>("[data-key]").forEach((el) => {
    const [id, occ] = el.dataset.key!.split("|");
    el.classList.toggle("on", ctx.isSel(id, occ));
  });
}

function select(id: string, occ?: string) {
  const it = item(id);
  sel = { id, occ: it?.rrule ? occ : undefined };
  markSel();
  drawCard();
}

// ------------------------------------------------------------ what the views do

/** A drop: the record moved there (a copy with Ctrl); a repeat asks which of its repeats. */
async function drop(src: Src, tg: Target, copy: boolean) {
  const it = item(src.id);
  if (!it) return;
  const s = src.start || null;
  const e = src.end;
  const timed = !!s && !isDay(s);
  const lenMs = timed && e && !isDay(e) ? toDate(e).getTime() - toDate(s!).getTime() : null;
  let patch: Partial<Item>;
  if (tg.kind === "time") {
    const len = lenMs ?? (it.estimate ?? 60) * 60000;
    patch = { start: tg.start, end: stamp(new Date(toDate(tg.start).getTime() + len)) };
  } else if (tg.kind === "day") {
    if (tg.whole || !timed) {
      // a whole day, or a task's day without a time; a whole-day event over several days keeps them
      let ne: string | null = null;
      if (s && isDay(s) && e && isDay(e)) ne = dayStr(addDays(toDate(tg.day), Math.round((toDate(e).getTime() - toDate(s).getTime()) / 86400000)));
      patch = { start: tg.day, end: ne };
    } else {
      const ns = `${tg.day}T${s!.slice(11, 16)}`;
      patch = { start: ns, end: lenMs !== null ? stamp(new Date(toDate(ns).getTime() + lenMs)) : null };
    }
  } else if (tg.kind === "inbox") {
    if (it.kind !== "task" || it.rrule || it.afterDone) return;
    patch = { start: null, end: null };
  } else {
    if (it.kind !== "task") return;
    patch = { start: dayStr(new Date()), end: null };
  }
  if (!copy && patch.start === s && (patch.end ?? null) === (e ?? null)) return;
  try {
    if (copy) {
      const r = await cal.add({ ...it, ...patch, id: "", rrule: null, afterDone: it.afterDone, exdates: [], parent: null, recurrenceId: null, doneOcc: [], done: false, doneAt: null, carriedFrom: null });
      sel = { id: r.id };
      return;
    }
    let which: Which | undefined;
    if (it.rrule && src.occ) {
      const w = await askWhich(false);
      if (!w) return;
      which = w;
    }
    const r = await cal.update(it.id, patch, which, src.occ || undefined);
    sel = { id: r.id, occ: r.rrule ? (patch.start ?? undefined) : undefined };
  } catch (x) {
    toast(errText(x), "error");
  }
}

async function resize(src: Src, end: string) {
  const it = item(src.id);
  if (!it || !src.start) return;
  let which: Which | undefined;
  if (it.rrule && src.occ) {
    const w = await askWhich(false);
    if (!w) return drawCenter();
    which = w;
  }
  try {
    const r = await cal.update(it.id, { start: src.start, end }, which, src.occ || undefined);
    sel = { id: r.id, occ: r.rrule ? src.start : undefined };
  } catch (x) {
    toast(errText(x), "error");
    drawCenter();
  }
}

async function newEvent(start: string, end: string, title: string) {
  try {
    const r = await cal.add({ kind: "event", title, start, end, reminders: null });
    sel = { id: r.id };
    if (!title) setTimeout(() => (card.querySelector(".cal-ttl") as HTMLInputElement | null)?.focus(), 80);
  } catch (x) {
    toast(errText(x), "error");
  }
}

const doTick = (it: Item, o: Occ, done: boolean) => void cal.done(it.id, done, it.rrule ? o.occ : undefined).catch((x) => toast(errText(x), "error"));

const ctx: Ctx = {
  item,
  color: (it) => calOf(it)?.color ?? "#4ea1ff",
  isSel: (id, occ) => !!sel && sel.id === id && (sel.occ ?? "") === (item(id)?.rrule ? occ : ""),
  select,
  drop: (s, tg, c) => void drop(s, tg, c),
  resize: (s, e) => void resize(s, e),
  newEvent: (s, e, ti) => void newEvent(s, e, ti),
  tick: doTick,
  openDay: (d) => go("day", toDate(d)),
};

// ------------------------------------------------------------ moving about

function go(v: View, at?: Date) {
  if (v !== view) {
    view = v;
    try {
      localStorage.setItem("nv.cal.view", v);
    } catch {}
  }
  if (at) cursor = dayStart(at);
  miniAt = new Date(cursor.getFullYear(), cursor.getMonth(), 1);
  void reload();
}

/** back or forward by the view's own step */
function step(by: number) {
  if (view === "agenda") return;
  if (view === "day") cursor = addDays(cursor, by);
  else if (view === "week") cursor = addDays(cursor, 7 * by);
  else cursor = new Date(cursor.getFullYear(), cursor.getMonth() + by, 1);
  go(view);
}

async function undo(redo: boolean) {
  try {
    if (!(await cal.undo(redo))) toast(t(redo ? "cal.nothingRedo" : "cal.nothingUndo"));
  } catch (x) {
    toast(errText(x), "error");
  }
}

// ------------------------------------------------------------ the left column

function drawSide() {
  if (!st) return;
  const s = st;
  const now = new Date();
  const mini = miniMonth(miniAt, cursor, view, now, (d) => go(view === "agenda" ? "day" : view, d), (by) => {
    miniAt = new Date(miniAt.getFullYear(), miniAt.getMonth() + by, 1);
    drawSide();
  });
  const cals = h(
    "div",
    { class: "cal-cals" },
    h("h3", {}, t("cal.calendars"), addCalBtn()),
    ...s.calendars.map((c) => {
      const color = h("input", { type: "color", class: "cal-color", value: c.color, title: t("cal.c.color") }) as HTMLInputElement;
      color.addEventListener("change", () => void saveCals(s.calendars.map((x) => (x.id === c.id ? { ...x, color: color.value } : x))));
      const sub = !!c.url;
      return h(
        "div",
        { class: `cal-cal${sub ? " sub" : ""}${c.error ? " failed" : ""}`, title: sub ? `${c.url}\n${subStatus(c)}` : "" },
        h("input", {
          type: "checkbox",
          checked: !c.hidden,
          title: t("cal.c.show"),
          onchange: (e: Event) => void saveCals(s.calendars.map((x) => (x.id === c.id ? { ...x, hidden: !(e.target as HTMLInputElement).checked } : x))),
        }),
        color,
        h("span", { class: "cal-cal-n", title: sub ? "" : t("cal.c.rename"), ondblclick: () => void renameCalendar(c) }, calName(c.id, c.name)),
        sub ? icon(c.error ? "warn" : "link", 12) : "",
        sub ? iconButton("refresh", t("cal.sub.refresh"), () => void cal.subRefresh(c.id).then(() => toast(t("cal.sub.refreshing"))).catch((e) => toast(errText(e), "error")), "ibtn-sm cal-hov") : "",
        iconButton("pencil", sub ? t("cal.sub.edit") : t("cal.c.rename"), () => void renameCalendar(c), "ibtn-sm cal-hov"),
        s.calendars.length > 1 ? iconButton("trash", t("cal.c.delete"), () => void deleteCalendar(c), "ibtn-sm cal-hov") : "",
      );
    }),
  );
  // the Inbox: tasks without a date; a task dropped here loses its date
  const inbox = s.items.filter((i) => i.kind === "task" && !i.start && !i.done && !hiddenCal(i));
  const inboxEl = h(
    "div",
    { class: "cal-sec", "data-drop": "inbox" },
    h("h3", {}, t("cal.inbox"), h("small", {}, inbox.length ? String(inbox.length) : "")),
    ...inbox.map((i) => chip(ctx, i, bare(i))),
    inbox.length ? "" : h("p", { class: "cal-hint" }, t("cal.inboxEmpty")),
  );
  // Today: today's tasks, those moved on by themselves among them
  const today = todayOccs.filter((o) => item(o.id)?.kind === "task" && visible(o)).sort((a, b) => Number(a.done) - Number(b.done) || a.start.localeCompare(b.start));
  const todayEl = h(
    "div",
    { class: "cal-sec", "data-drop": "today" },
    h("h3", {}, t("cal.today"), h("small", {}, today.length ? `${today.filter((o) => o.done).length}/${today.length}` : "")),
    ...today.map((o) => {
      const it = item(o.id)!;
      const row = chip(ctx, it, o);
      const n = carriedDays(it);
      if (n > 1 && !o.done) {
        row.append(h("span", { class: `cal-carry${n >= 3 ? " long" : ""}`, title: t("cal.carried", { n }) }, `${n}`));
        if (n >= 3)
          row.append(
            h("button", { class: "ibtn ibtn-sm", title: t("cal.toInbox"), onpointerdown: (e: PointerEvent) => e.stopPropagation(), onclick: (e: MouseEvent) => (e.stopPropagation(), void drop({ id: it.id, occ: "", start: it.start, end: it.end }, { kind: "inbox" }, false)) }, icon("down", 12)),
          );
      }
      return row;
    }),
    today.length ? "" : h("p", { class: "cal-hint" }, t("cal.todayEmpty")),
  );
  const missed = s.missed.length
    ? h(
        "div",
        { class: "cal-missed" },
        h("h3", {}, t("cal.missed", { n: s.missed.length }), iconButton("x", t("cal.missedClear"), () => void cal.missedClear(), "ibtn-sm")),
        ...s.missed.slice(0, 30).map((f) => {
          const it = item(f.item);
          return h(
            "div",
            { class: "cal-mrow", role: "button", tabindex: 0, onclick: () => jump(f.item, f.occ) },
            h("span", {}, it?.title || t("cal.untitled")),
            h("small", {}, toDate(f.at).toLocaleString(locale(), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })),
          );
        }),
      )
    : "";
  side.replaceChildren(
    h(
      "div",
      { class: "cal-new" },
      h("button", { class: "btn primary", onclick: () => void create("event") }, icon("plus", 14), t("cal.newEvent")),
      h("button", { class: "btn", onclick: () => void create("task") }, icon("check", 14), t("cal.newTask")),
    ),
    mini,
    todayEl,
    inboxEl,
    cals,
    missed,
    h("button", { class: "btn cal-binbtn", onclick: () => void openBin() }, icon("trash", 14), t("cal.bin")),
  );
}

// ------------------------------------------------------------ calendars

const COLORS = ["#4ea1ff", "#f0883e", "#3fb950", "#d2a8ff", "#ff7b72", "#e3b341", "#39c5cf", "#f778ba"];

async function saveCals(list: Cal[]) {
  try {
    await cal.calendars(list);
  } catch (e) {
    toast(errText(e), "error");
  }
}

/** a colour no calendar has yet */
function freeColor(cals: Cal[]): string {
  const used = new Set(cals.map((c) => c.color));
  return COLORS.find((c) => !used.has(c)) ?? COLORS[cals.length % COLORS.length];
}

/** "+": a calendar of one's own, or a subscription by address */
function addCalBtn(): HTMLElement {
  const b = iconButton("plus", t("cal.c.addMenu"), () => {
    if (!st) return;
    const s = st;
    const r = b.getBoundingClientRect();
    showMenu(r.left, r.bottom + 2, [
      { label: t("cal.c.addOwn"), run: () => void addCalendar() },
      { label: t("cal.sub.add"), run: () => subscribeDialog(s, freeColor(s.calendars)) },
    ]);
  }, "ibtn-sm");
  return b;
}

async function addCalendar() {
  if (!st) return;
  const name = await askName(t("cal.c.add"), "", t("cal.c.addOk"), t("cal.cancel"));
  if (!name) return;
  await saveCals([...st.calendars, { id: `c${Date.now().toString(36)}`, name, color: freeColor(st.calendars), hidden: false, url: null, every: 6, fetched: null, error: null }]);
}

async function renameCalendar(c: Cal) {
  if (!st) return;
  if (c.url) return subscribeDialog(st, c.color, c);
  const name = await askName(t("cal.c.rename"), calName(c.id, c.name), t("cal.c.renameOk"), t("cal.cancel"));
  if (!name) return;
  await saveCals(st.calendars.map((x) => (x.id === c.id ? { ...x, name } : x)));
}

function deleteCalendar(c: Cal) {
  if (!st) return;
  const s = st;
  const n = s.items.filter((i) => i.calendar === c.id).length;
  const d = dialog(t("cal.c.delete"), h("p", {}, t(c.url ? "cal.sub.deleteQ" : "cal.c.deleteQ", { name: calName(c.id, c.name), n })), [
    h("button", { class: "btn", onclick: () => d.close() }, t("cal.cancel")),
    h("button", { class: "btn primary", onclick: () => (d.close(), void saveCals(s.calendars.filter((x) => x.id !== c.id))) }, t("cal.c.deleteOk")),
  ]);
}

// ------------------------------------------------------------ the middle

function drawCenter() {
  if (!st) return;
  titleEl.textContent = rangeTitle(view, cursor);
  viewBtns.querySelectorAll<HTMLElement>("[data-view]").forEach((b) => b.classList.toggle("on", b.dataset.view === view));
  const q = searchBox.value.trim();
  if (q) return drawSearch(q);
  const prev = center.querySelector<HTMLElement>(".cal-tg");
  const keep = prev ? prev.scrollTop : null;
  const shownOccs = occs.filter(visible);
  const now = new Date();
  let body: HTMLElement;
  if (view === "agenda") body = agenda();
  else if (view === "month") body = monthGrid(ctx, cursor, shownOccs, now);
  else body = timeGrid(ctx, viewDays(view, cursor), shownOccs, now);
  center.replaceChildren(body);
  const tg = center.querySelector<HTMLElement>(".cal-tg");
  if (tg) {
    const key = `${view}|${dayStr(cursor)}`;
    if (keep !== null && drawnFor === key) tg.scrollTop = keep;
    else {
      // a new range opens in the morning, or an hour before now on today
      const showsToday = !!tg.querySelector(".cal-col.today");
      tg.scrollTop = Math.max(0, (showsToday ? now.getHours() - 1 : 7) * HOUR);
    }
    drawnFor = key;
  } else drawnFor = "";
}

/** "What's next": the late tasks, the coming days, then the Inbox. */
function agenda(): HTMLElement {
  const s = st!;
  const today = dayStr(new Date());
  const groups: HTMLElement[] = [];
  const late = s.items.filter((i) => i.kind === "task" && !i.done && !i.rrule && i.start && i.start.slice(0, 10) < today && !hiddenCal(i));
  if (late.length) groups.push(h("div", { class: "cal-day late" }, h("h4", {}, t("cal.overdue")), ...late.map((i) => row(bare(i), i))));
  const byDay = new Map<string, HTMLElement[]>();
  for (const o of occs) {
    const it = item(o.id);
    if (!it || hiddenCal(it)) continue;
    const d = o.start.slice(0, 10);
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d)!.push(row(o, it));
  }
  for (const [d, rows] of byDay) groups.push(h("div", { class: `cal-day${d === today ? " today" : ""}`, "data-drop": `cell:${d}` }, h("h4", {}, dayTitle(toDate(d))), ...rows));
  const inbox = s.items.filter((i) => i.kind === "task" && !i.start && !i.done && !hiddenCal(i));
  if (inbox.length) groups.push(h("div", { class: "cal-day", "data-drop": "inbox" }, h("h4", {}, t("cal.inbox")), ...inbox.map((i) => row(bare(i), i))));
  return h("div", { class: "cal-list" }, ...(groups.length ? groups : [h("div", { class: "cal-empty" }, icon("calendar", 32), h("p", {}, t("cal.empty")))]));
}

function row(o: Occ, it: Item): HTMLElement {
  const time = o.start && !isDay(o.start) ? timeStr(toDate(o.start)) + (o.end && !isDay(o.end) ? `–${timeStr(toDate(o.end))}` : "") : it.kind === "task" ? "" : t("cal.allDay");
  const el = chip(ctx, it, o, false);
  el.classList.add("cal-row");
  el.insertBefore(h("span", { class: "cal-time" }, time), el.querySelector(".cal-title"));
  const n = carriedDays(it);
  if (n > 1 && !o.done) el.append(h("span", { class: `cal-carry${n >= 3 ? " long" : ""}`, title: t("cal.carried", { n }) }, t("cal.carried", { n })));
  if (it.tags.length) el.append(h("span", { class: "cal-tags" }, ...it.tags.slice(0, 3).map((g) => h("span", {}, `#${g}`))));
  return el;
}

// ------------------------------------------------------------ search

function found(q: string): Item[] {
  const s = q.toLowerCase().replace(/^#/, "");
  return (st?.items ?? [])
    .filter((i) => !hiddenCal(i) && [i.title, i.note, ...i.tags, ...i.checklist.map((c) => c.text)].some((x) => x.toLowerCase().includes(s)))
    .sort((a, b) => (a.start ?? "9999").localeCompare(b.start ?? "9999"));
}

/** What a search found, by date; Enter (or a click) goes to the record. */
function drawSearch(q: string) {
  const list = found(q);
  const byDay = new Map<string, HTMLElement[]>();
  for (const it of list) {
    const k = it.start ? it.start.slice(0, 10) : "";
    if (!byDay.has(k)) byDay.set(k, []);
    const el = row(bare(it), it);
    // a click goes to the record's day instead of only picking it
    el.addEventListener("click", () => jump(it.id), true);
    byDay.get(k)!.push(el);
  }
  center.replaceChildren(
    h(
      "div",
      { class: "cal-list" },
      ...(list.length
        ? [...byDay].map(([d, rows]) => h("div", { class: "cal-day" }, h("h4", {}, d ? dayTitle(toDate(d)) : t("cal.inbox")), ...rows))
        : [h("div", { class: "cal-empty" }, icon("search", 28), h("p", {}, t("cal.notFound")))]),
    ),
  );
}

/** Goes to a record: its day in the view, and its card. */
function jump(id: string, occ?: string) {
  const it = item(id);
  if (!it) return;
  searchBox.value = "";
  sel = { id, occ: it.rrule ? occ || it.start || undefined : undefined };
  const at = occ || it.start;
  if (at && view !== "agenda") cursor = dayStart(toDate(at));
  go(view);
  setTimeout(() => root?.querySelector(".cal-main [data-key].on")?.scrollIntoView({ block: "center" }), 60);
}

// ------------------------------------------------------------ the bin

async function openBin() {
  let items: Item[];
  try {
    items = await cal.bin();
  } catch (e) {
    return toast(errText(e), "error");
  }
  const list = h("div", { class: "cal-bin" });
  const fill = () =>
    list.replaceChildren(
      ...(items.length
        ? items.map((it) =>
            h(
              "div",
              { class: "cal-bin-r" },
              h("span", { class: "cal-dot", style: `background:${calOf(it)?.color ?? "var(--blue)"}` }),
              h("span", { class: "cal-title" }, it.title || t("cal.untitled")),
              h("small", {}, it.deleted ? toDate(it.deleted).toLocaleString(locale(), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : ""),
              h("button", { class: "btn", onclick: () => void cal.restore(it.id).then(() => ((items = items.filter((x) => x.id !== it.id)), fill()), (e) => toast(errText(e), "error")) }, t("cal.restore")),
              iconButton("trash", t("cal.purgeOne"), () => void cal.purge([it.id]).then(() => ((items = items.filter((x) => x.id !== it.id)), fill()), (e) => toast(errText(e), "error")), "ibtn-sm"),
            ),
          )
        : [h("p", { class: "cal-hint" }, t("cal.binEmpty"))]),
    );
  fill();
  const empty = h("button", { class: "btn", onclick: () => askEmpty() }, t("cal.binClear"));
  const askEmpty = () => {
    if (!items.length) return;
    const q = dialog(t("cal.binClear"), h("p", {}, t("cal.binClearQ", { n: items.length })), [
      h("button", { class: "btn", onclick: () => q.close() }, t("cal.cancel")),
      h("button", { class: "btn primary", onclick: () => (q.close(), void cal.purge().then(() => ((items = []), fill()), (e) => toast(errText(e), "error"))) }, t("cal.binClearOk")),
    ]);
  };
  const d = dialog(t("cal.bin"), h("div", {}, h("p", { class: "as-note" }, t("cal.binNote")), list), [empty, h("button", { class: "btn primary", onclick: () => d.close() }, t("cal.close"))]);
}

// ------------------------------------------------------------ keys

/** The Calendar's own keys (see the shortcuts list); false: not one of them. */
export function calendarKey(e: KeyboardEvent): boolean {
  const cmd = matchCalendar(e);
  if (!cmd) return false;
  // Enter and Space keep pressing the button that has the focus
  if ((cmd === "calOpen" || cmd === "calDone") && (e.target as HTMLElement | null)?.closest("button, a")) return false;
  e.preventDefault();
  const it = sel && item(sel.id);
  switch (cmd) {
    case "calToday":
      go(view, new Date());
      break;
    case "calNew":
      addBox.focus();
      break;
    case "calDay":
    case "calWeek":
    case "calMonth":
    case "calAgenda":
      go(({ calDay: "day", calWeek: "week", calMonth: "month", calAgenda: "agenda" } as const)[cmd]);
      break;
    case "calPrev":
      step(-1);
      break;
    case "calNext":
      step(1);
      break;
    case "calUp":
    case "calDown":
      moveSel(cmd === "calDown" ? 1 : -1);
      break;
    case "calOpen":
      if (it) (card.querySelector(".cal-ttl") as HTMLInputElement | null)?.focus();
      break;
    case "calDone":
      if (it?.kind === "task") {
        const done = it.rrule && sel?.occ ? it.doneOcc.includes(sel.occ) : it.done;
        void cal.done(it.id, !done, it.rrule ? sel?.occ : undefined).catch((x) => toast(errText(x), "error"));
      }
      break;
    case "calDelete":
      void removeSel();
      break;
    case "calSearch":
      searchBox.focus();
      searchBox.select();
      break;
    case "undo":
      void undo(false);
      break;
    case "redo":
      void undo(true);
      break;
    default:
      return false;
  }
  return true;
}

/** ↑ ↓: the record before or after the chosen one in the view */
function moveSel(by: number) {
  const els = [...center.querySelectorAll<HTMLElement>("[data-key]")];
  const keys = [...new Set(els.map((e) => e.dataset.key!))];
  if (!keys.length) return;
  const cur = keys.findIndex((k) => {
    const [id, occ] = k.split("|");
    return ctx.isSel(id, occ);
  });
  const next = keys[cur < 0 ? (by > 0 ? 0 : keys.length - 1) : Math.min(keys.length - 1, Math.max(0, cur + by))];
  const [id, occ] = next.split("|");
  select(id, occ || undefined);
  center.querySelector(`[data-key="${CSS.escape(next)}"]`)?.scrollIntoView({ block: "nearest" });
}

// ------------------------------------------------------------ the card

/** "Only this one", "this and the ones after" or "all" for a repeat; null: called off */
function askWhich(del: boolean): Promise<Which | null> {
  return new Promise((resolve) => {
    let done = false;
    const pick = (w: Which | null) => {
      if (done) return;
      done = true;
      d.close();
      resolve(w);
    };
    const d = dialog(
      t(del ? "cal.which.delTitle" : "cal.which.title"),
      h("p", { class: "as-note" }, t("cal.which.note")),
      [
        h("button", { class: "btn", onclick: () => pick(null) }, t("cal.cancel")),
        h("button", { class: "btn", onclick: () => pick("this") }, t("cal.which.this")),
        h("button", { class: "btn", onclick: () => pick("following") }, t("cal.which.following")),
        h("button", { class: "btn primary", onclick: () => pick("all") }, t("cal.which.all")),
      ],
      () => pick(null),
    );
  });
}

/** A change from the card; for a repeat, a change of its time asks which of the repeats it is for. */
async function change(patch: Partial<Item>, times = false) {
  const it = sel && item(sel.id);
  if (!it || !sel) return;
  let which: Which | undefined;
  if (it.rrule && sel.occ) {
    if (times) {
      const w = await askWhich(false);
      if (!w) return drawCard();
      which = w;
    } else which = "all";
  }
  try {
    const r = await cal.update(it.id, patch, which, sel.occ);
    if (which === "this" || which === "following") sel = { id: r.id, occ: r.rrule ? (r.start ?? undefined) : undefined };
    else if (it.rrule && !r.rrule) sel = { id: r.id };
    else if (!it.rrule && r.rrule && r.start) sel = { id: r.id, occ: r.start };
  } catch (e) {
    toast(errText(e), "error");
  }
  // the card shows the change at once (a new tag, a new point of the list), keeping the place being typed in
  forceCard = true;
  await reload();
}

async function removeSel() {
  const it = sel && item(sel.id);
  if (!it || !sel) return;
  let which: Which | undefined;
  if (it.rrule && sel.occ) {
    const w = await askWhich(true);
    if (!w) return;
    which = w;
  }
  try {
    await cal.remove(it.id, which, sel.occ);
    sel = null;
    if (!which || which === "all") toast(t("cal.deleted", { title: it.title || t("cal.untitled") }), "info", { label: t("cal.restore"), run: () => void cal.restore(it.id) });
  } catch (e) {
    toast(errText(e), "error");
  }
}

const REPEATS: [string, I18nKey][] = [
  ["", "cal.rep.none"],
  ["FREQ=DAILY", "cal.rep.daily"],
  ["FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR", "cal.rep.weekdays"],
  ["FREQ=WEEKLY", "cal.rep.weekly"],
  ["FREQ=MONTHLY", "cal.rep.monthly"],
  ["last", "cal.rep.lastWd"],
  ["FREQ=YEARLY", "cal.rep.yearly"],
  ["after", "cal.rep.after"],
  ["custom", "cal.rep.custom"],
];
const WD = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

/** the start and end of what the card shows: this repeat's, or the record's */
function shownTimes(it: Item): { start: string | null; end: string | null } {
  if (!it.start || !sel?.occ || !it.rrule) return { start: it.start, end: it.end };
  const len = it.end ? toDate(it.end).getTime() - toDate(it.start).getTime() : null;
  const s = sel.occ;
  if (len === null) return { start: s, end: null };
  const e = new Date(toDate(s).getTime() + len);
  return { start: s, end: isDay(s) ? dayStr(e) : stamp(e) };
}

function drawCard() {
  const fields = () => [...card.querySelectorAll<HTMLElement>("input, select, textarea, button")];
  const had = fields().indexOf(document.activeElement as HTMLElement);
  fillCard();
  if (focusAfter) {
    card.querySelector<HTMLElement>(focusAfter)?.focus();
    focusAfter = "";
  } else if (had >= 0) fields()[had]?.focus();
}

function fillCard() {
  const it = sel && item(sel.id);
  // nothing picked: the card's column goes, and the days get its room
  root?.classList.toggle("nocard", !it || !st);
  if (!it || !st) {
    card.replaceChildren();
    return;
  }
  const s = st.settings;
  const { start, end } = shownTimes(it);
  const whole = !!start && isDay(start);
  // a subscription's record: read-only, but reminders of one's own can be set
  const ro = readOnly(it, st.calendars);
  const state = st;

  const title = h("input", { class: "inp cal-ttl", value: it.title, placeholder: t("cal.titlePh"), spellcheck: true }) as HTMLInputElement;
  title.addEventListener("change", () => void change({ title: title.value.trim() }));
  title.addEventListener("keydown", (e) => e.key === "Enter" && title.blur());

  const kind = h(
    "select",
    { class: "sel", onchange: () => void change({ kind: kind.value as Item["kind"] }) },
    ...(["event", "task", "birthday"] as const).map((k) => h("option", { value: k }, t(`cal.kind.${k}`))),
  ) as HTMLSelectElement;
  kind.value = it.kind;

  // the date, whole day or a time, the end
  const date = h("input", { class: "inp", type: "date", value: start ? start.slice(0, 10) : "" }) as HTMLInputElement;
  const from = h("input", { class: "inp", type: "time", value: start && !whole ? start.slice(11, 16) : "" }) as HTMLInputElement;
  const to = h("input", { class: "inp", type: "time", value: end && !isDay(end) ? end.slice(11, 16) : "" }) as HTMLInputElement;
  const wholeBox = h("input", { type: "checkbox", checked: whole, disabled: !start }) as HTMLInputElement;
  const lenMs = start && end ? toDate(end).getTime() - toDate(start).getTime() : null;
  const setWhen = (d: string, tm: string | null, keepLen = true) => {
    if (!d) return void change({ start: null, end: null }, true);
    const ns = tm ? `${d}T${tm}` : d;
    let ne: string | null = null;
    if (keepLen && lenMs !== null && end && isDay(end) === !tm) {
      const e = new Date(toDate(ns).getTime() + lenMs);
      ne = tm ? stamp(e) : dayStr(e);
    }
    void change({ start: ns, end: ne }, true);
  };
  date.addEventListener("change", () => setWhen(date.value, whole ? null : from.value || "09:00"));
  from.addEventListener("change", () => from.value && setWhen(date.value, from.value));
  to.addEventListener("change", () => {
    if (!start || whole) return;
    if (!to.value) return void change({ start, end: null }, true);
    let e = toDate(`${start.slice(0, 10)}T${to.value}`);
    if (e <= toDate(start)) e = new Date(e.getTime() + 86400000);
    void change({ start, end: stamp(e) }, true);
  });
  wholeBox.addEventListener("change", () => start && setWhen(start.slice(0, 10), wholeBox.checked ? null : "09:00", false));

  // the repeat
  const rr = it.rrule ?? "";
  const cur = it.afterDone ? "after" : REPEATS.some(([v]) => v === rr) ? rr : /^FREQ=MONTHLY;BYDAY=-1(MO|TU|WE|TH|FR|SA|SU)$/.test(rr) ? "last" : "custom";
  const rep = h("select", { class: "sel" }, ...REPEATS.map(([v, k]) => h("option", { value: v }, t(k)))) as HTMLSelectElement;
  rep.value = cur;
  rep.disabled = !start;
  const custom = h("input", { class: "inp", value: rr, placeholder: "FREQ=WEEKLY;BYDAY=MO,WE", hidden: cur !== "custom", spellcheck: false }) as HTMLInputElement;
  const afterN = h("input", { class: "inp cal-num", type: "number", min: 1, max: 365, value: String(it.afterDone ?? 4), hidden: cur !== "after" }) as HTMLInputElement;
  rep.addEventListener("change", () => {
    custom.hidden = rep.value !== "custom";
    afterN.hidden = rep.value !== "after";
    const wd = start ? WD[toDate(start).getDay()] : "FR";
    if (rep.value === "custom") return custom.focus();
    if (rep.value === "after") return void change({ rrule: null, afterDone: Number(afterN.value) || 4 });
    void change({ rrule: rep.value === "last" ? `FREQ=MONTHLY;BYDAY=-1${wd}` : rep.value || null, afterDone: null });
  });
  custom.addEventListener("change", () => void change({ rrule: custom.value.trim() || null, afterDone: null }));
  afterN.addEventListener("change", () => void change({ afterDone: Math.max(1, Number(afterN.value) || 1), rrule: null }));

  // the reminders: its own, or the defaults shown as such
  const offs = it.reminders ?? (whole ? (it.kind === "birthday" ? [1440 - s.dayAt, -s.dayAt] : [-s.dayAt]) : s.remind);
  const setRem = (v: number[]) => void change({ reminders: [...new Set(v)].sort((a, b) => b - a) });
  const choices: number[] = whole ? [-s.dayAt, 1440 - s.dayAt, 2 * 1440 - s.dayAt, 7 * 1440 - s.dayAt] : [0, 5, 10, 15, 30, 60, 120, 1440];
  const addRem = h(
    "select",
    { class: "sel", onchange: () => (addRem.value !== "" ? setRem([...offs, Number(addRem.value)]) : undefined) },
    h("option", { value: "" }, t("cal.r.add")),
    ...choices.filter((c) => !offs.includes(c)).map((c) => h("option", { value: String(c) }, remText(c, whole))),
  ) as HTMLSelectElement;
  const rems = h(
    "div",
    { class: "cal-rems" },
    ...offs.map((o) => h("span", { class: "cal-chip" }, icon("clock", 12), remText(o, whole), iconButton("x", t("cal.r.remove"), () => setRem(offs.filter((x) => x !== o))))),
    it.reminders === null ? h("small", { class: "as-note" }, t("cal.r.default")) : "",
    addRem,
  );

  const prio = h("select", { class: "sel", onchange: () => void change({ priority: Number(prio.value) }) }, ...[0, 1, 2].map((n) => h("option", { value: String(n) }, t(`cal.prio.${n}` as I18nKey)))) as HTMLSelectElement;
  prio.value = String(it.priority);
  const calSel = h("select", { class: "sel", onchange: () => void change({ calendar: calSel.value }) }, ...st.calendars.filter((c) => !c.url || c.id === it.calendar).map((c) => h("option", { value: c.id }, calName(c.id, c.name)))) as HTMLSelectElement;
  calSel.value = it.calendar;
  const wake = h("label", { class: "cal-check" }, h("input", { type: "checkbox", checked: it.wake, onchange: (e: Event) => void change({ wake: (e.target as HTMLInputElement).checked }) }), t("cal.wake"));
  const note = h("textarea", { class: "inp cal-note", placeholder: t("cal.notePh"), spellcheck: true }, it.note) as HTMLTextAreaElement;
  note.addEventListener("change", () => void change({ note: note.value }));
  const year = h("input", { class: "inp cal-num", type: "number", min: 1900, max: 2100, value: it.birthYear ? String(it.birthYear) : "", placeholder: "1996" }) as HTMLInputElement;
  year.addEventListener("change", () => void change({ birthYear: year.value ? Number(year.value) : null }));

  const done =
    it.kind === "task"
      ? h(
          "label",
          { class: "cal-check" },
          h("input", { type: "checkbox", checked: it.rrule && sel?.occ ? it.doneOcc.includes(sel.occ) : it.done, onchange: (e: Event) => void cal.done(it.id, (e.target as HTMLInputElement).checked, it.rrule ? sel?.occ : undefined).catch((x) => toast(errText(x), "error")) }),
          t("cal.markDone"),
        )
      : "";

  // a task moved on by itself: how long, and from the third day a way to put it aside
  const carried = carriedDays(it);
  const carriedEl =
    it.kind === "task" && carried > 1 && !it.done
      ? h(
          "div",
          { class: `cal-carried${carried >= 3 ? " long" : ""}` },
          icon("history", 13),
          h("span", {}, t("cal.carried", { n: carried })),
          carried >= 3 ? h("button", { class: "btn", onclick: () => void change({ start: null, end: null }) }, t("cal.toInbox")) : "",
        )
      : "";
  const estimate = h("input", { class: "inp cal-num", type: "number", min: 5, max: 1440, step: 5, value: it.estimate ? String(it.estimate) : "", placeholder: "30" }) as HTMLInputElement;
  estimate.addEventListener("change", () => void change({ estimate: estimate.value ? Math.max(1, Math.round(Number(estimate.value))) : null }));

  // tags: Enter or a comma adds one
  const tagIn = h("input", { class: "inp cal-tagin", placeholder: t("cal.tagPh"), spellcheck: false }) as HTMLInputElement;
  const addTag = () => {
    const v = tagIn.value.trim().replace(/^#/, "").replace(/,$/, "").trim();
    tagIn.value = "";
    if (v && !it.tags.includes(v)) {
      focusAfter = ".cal-tagin";
      void change({ tags: [...it.tags, v] });
    }
  };
  tagIn.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === ",") {
      e.preventDefault();
      addTag();
    }
  });
  tagIn.addEventListener("change", addTag);
  const tags = h(
    "div",
    { class: "cal-rems" },
    ...it.tags.map((g) => h("span", { class: "cal-chip" }, `#${g}`, iconButton("x", t("cal.tagRemove"), () => void change({ tags: it.tags.filter((x) => x !== g) })))),
    tagIn,
  );

  // the checklist: points ticked, renamed, taken away, added with Enter
  const setChecks = (c: Item["checklist"]) => void change({ checklist: c });
  const newCk = h("input", { class: "inp cal-ckin", placeholder: t("cal.ckAdd"), spellcheck: true }) as HTMLInputElement;
  newCk.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || !newCk.value.trim()) return;
    focusAfter = ".cal-ckin";
    setChecks([...it.checklist, { text: newCk.value.trim(), done: false }]);
  });
  const checks = h(
    "div",
    { class: "cal-checks" },
    ...it.checklist.map((c, i) => {
      const txt = h("input", { class: "inp", value: c.text, spellcheck: true }) as HTMLInputElement;
      txt.addEventListener("change", () => setChecks(it.checklist.map((x, j) => (j === i ? { ...x, text: txt.value.trim() || x.text } : x))));
      txt.addEventListener("keydown", (e) => e.key === "Enter" && txt.blur());
      return h(
        "div",
        { class: `cal-ck${c.done ? " done" : ""}` },
        h("input", { type: "checkbox", checked: c.done, onchange: (e: Event) => setChecks(it.checklist.map((x, j) => (j === i ? { ...x, done: (e.target as HTMLInputElement).checked } : x))) }),
        txt,
        iconButton("x", t("cal.ckRemove"), () => setChecks(it.checklist.filter((_, j) => j !== i)), "ibtn-sm"),
      );
    }),
    newCk,
  );
  const ckDone = it.checklist.filter((c) => c.done).length;

  // the focus timer on this task: start, or the clock and stop
  const mine = focusNow?.item === it.id ? focusNow : null;
  const focusBtn =
    it.kind !== "task" ? ""
    : mine
      ? h(
          "button",
          { class: `btn cal-fbtn on${mine.rest ? " rest" : ""}`, title: t("cal.f.stop"), onclick: () => void cal.focus(null).catch((x) => toast(errText(x), "error")) },
          icon("square", 12),
          h("span", { class: "cal-fclock", "data-ends": String(mine.ends) }, clockLeft(mine.ends)),
          h("small", {}, t(mine.rest ? "cal.f.resting" : "cal.f.working")),
        )
      : h("button", { class: "btn cal-fbtn", title: t("cal.f.startNote", { n: s.focusWork }), onclick: () => void cal.focus(it.id).catch((x) => toast(errText(x), "error")) }, icon("play", 12), t("cal.f.start"));
  // time spent on it (the focus timer adds to it), against the estimate
  const spent = it.kind === "task" && it.spent > 0 ? h("p", { class: "as-note cal-spent" }, it.estimate ? t("cal.spentOf", { a: minText(it.spent), b: minText(it.estimate) }) : t("cal.spent", { a: minText(it.spent) })) : "";
  const nag = h(
    "label",
    { class: "cal-check", title: t("cal.nagNote", { n: s.nagEvery }) },
    h("input", { type: "checkbox", checked: it.nag, onchange: (e: Event) => void change({ nag: (e.target as HTMLInputElement).checked }) }),
    t("cal.nag"),
  );
  // a birthday with the year known: how old they turn next time
  const turns = it.kind === "birthday" && it.birthYear && start ? h("p", { class: "cal-turns" }, icon("calendar", 13), shownTitle(it, sel?.occ || nextYearly(start))) : "";
  // what the record points to: opened with a click, added from the menu or by dropping files on the card
  const setAtt = (a: Attach[]) => void change({ attachments: a });
  const attBtn = h("button", { class: "btn cal-attbtn" }, icon("paperclip", 13), t("cal.at.add")) as HTMLButtonElement;
  attBtn.addEventListener("click", () => {
    const r = attBtn.getBoundingClientRect();
    showMenu(r.left, r.bottom + 2, attachMenu((a) => addAttach(it, a)));
  });
  const atts = h(
    "div",
    { class: "cal-atts" },
    ...it.attachments.map((a, i) =>
      h(
        "div",
        { class: "cal-att" },
        h("button", { class: "cal-att-open", title: a.target, onclick: () => void openAttach(a) }, attachIcon(a), h("span", {}, a.title || a.target)),
        iconButton("x", t("cal.at.remove"), () => setAtt(it.attachments.filter((_, j) => j !== i)), "ibtn-sm"),
      ),
    ),
    attBtn,
  );

  card.replaceChildren(
    h(
      "div",
      { class: "cal-card-in" },
      h(
        "div",
        { class: "cal-card-h" },
        title,
        ro ? "" : focusBtn,
        iconButton("upload", t("cal.ics.exportOne"), () => void exportIcs(state, { ids: [it.parent ?? it.id], name: it.title || t("cal.untitled") }), "cal-keep"),
        ro ? "" : iconButton("trash", t("cal.delete"), () => void removeSel()),
      ),
      ro ? h("p", { class: "cal-ro" }, icon("link", 13), h("span", {}, t("cal.sub.readOnly"))) : "",
      turns,
      done,
      carriedEl,
      field(t("cal.kind"), kind),
      field(t("cal.date"), h("div", { class: "cal-line" }, date, h("label", { class: "cal-check" }, wholeBox, t(it.kind === "task" ? "cal.noTime" : "cal.allDay")))),
      whole || !start ? "" : field(t("cal.time"), h("div", { class: "cal-line" }, from, h("span", {}, "–"), to)),
      field(t("cal.repeat"), h("div", { class: "cal-line" }, rep, afterN, rep.value === "after" ? h("span", { class: "as-note" }, t("cal.rep.afterDays")) : "")),
      custom,
      start ? field(t("cal.reminders"), rems) : h("p", { class: "as-note" }, t("cal.inboxNote")),
      it.kind === "birthday" ? field(t("cal.birthYear"), year) : "",
      h("div", { class: "cal-line" }, field(t("cal.priority"), prio), field(t("cal.calendar"), calSel), it.kind === "task" ? field(t("cal.estimate"), estimate) : ""),
      spent,
      it.kind === "birthday" ? "" : field(it.checklist.length ? t("cal.checklistN", { d: ckDone, n: it.checklist.length }) : t("cal.checklist"), checks),
      field(t("cal.tags"), tags),
      start ? h("div", { class: "cal-line cal-wrap" }, wake, nag) : "",
      field(t("cal.note"), note),
      field(t("cal.at.title"), atts),
    ),
  );
  if (ro)
    for (const el of card.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | HTMLButtonElement>("input, select, textarea, button"))
      if (!rems.contains(el) && !el.classList.contains("cal-att-open") && !el.classList.contains("cal-keep")) el.disabled = true;
}

/** the coming date of a yearly day ("2027-03-14" for a "1997-03-14" birthday seen in December 2026) */
function nextYearly(start: string): string {
  const now = new Date();
  const md = start.slice(5, 10);
  const y = now.getFullYear() + (md < dayStr(now).slice(5) ? 1 : 0);
  return `${y}-${md}`;
}

function addAttach(it: Item, a: Attach) {
  const fresh = item(it.id) ?? it;
  if (fresh.attachments.some((x) => x.kind === a.kind && x.target === a.target)) return;
  const patch = { attachments: [...fresh.attachments, a] };
  forceCard = true;
  void cal.update(it.id, patch).catch((x) => toast(errText(x), "error"));
}

/** Files dropped on the Calendar: on a record's card they are attached to it. */
export function calendarDrop(paths: string[], x: number, y: number) {
  // an .ics file dropped anywhere is read in
  const ics = paths.find((p) => /\.(ics|ical|icalendar)$/i.test(p));
  if (ics && st) return void importIcs(st, ics);
  const it = sel && item(sel.id);
  const r = card?.getBoundingClientRect();
  if (!it || !r || x < r.left || x > r.right || y < r.top || y > r.bottom) return void toast(t("cal.at.dropHere"));
  const fresh = [...it.attachments];
  for (const p of paths) if (!fresh.some((a) => a.target === p)) fresh.push(fromPath(p));
  forceCard = true;
  void cal.update(it.id, { attachments: fresh }).catch((e) => toast(errText(e), "error"));
}

// ------------------------------------------------------------ new records

/** A new event (the next whole hour, or the view's day) or task (today, or the view's day). */
async function create(kind: "event" | "task", titleText = "") {
  const now = new Date();
  const onDay = view === "day" && dayStr(cursor) !== dayStr(now) ? cursor : now;
  let patch: Partial<Item>;
  if (kind === "event") {
    const s = onDay === now ? new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours() + 1) : new Date(onDay.getFullYear(), onDay.getMonth(), onDay.getDate(), 10);
    patch = { kind, title: titleText, start: stamp(s), end: stamp(new Date(s.getTime() + 3600000)) };
  } else patch = { kind, title: titleText, start: dayStr(onDay) };
  try {
    const it = await cal.add({ ...patch, reminders: null });
    sel = { id: it.id };
    if (!titleText) focusAfter = ".cal-ttl";
    forceCard = true;
    await reload();
  } catch (e) {
    toast(errText(e), "error");
  }
}

// ------------------------------------------------------------ free time

/** "Find time": free stretches inside the working hours; a click puts an event in one. */
function findTime() {
  const name = h("input", { class: "inp", placeholder: t("cal.titlePh"), spellcheck: true }) as HTMLInputElement;
  const len = h("select", { class: "sel" }, ...[15, 30, 45, 60, 90, 120, 180].map((m) => h("option", { value: String(m) }, minText(m)))) as HTMLSelectElement;
  len.value = "60";
  const RANGES = ["today", "tomorrow", "week", "days7"] as const;
  const range = h("select", { class: "sel" }, ...RANGES.map((r) => h("option", { value: r }, t(`cal.find.${r}` as I18nKey)))) as HTMLSelectElement;
  const list = h("div", { class: "cal-gaps" });
  const span = (): [Date, Date] => {
    const d0 = dayStart(new Date());
    switch (range.value) {
      case "tomorrow":
        return [addDays(d0, 1), addDays(d0, 2)];
      case "week": {
        // to the end of Sunday
        const left = (7 - d0.getDay()) % 7;
        return [d0, addDays(d0, left + 1)];
      }
      case "days7":
        return [d0, addDays(d0, 7)];
      default:
        return [d0, addDays(d0, 1)];
    }
  };
  const draw = async () => {
    const [a, b] = span();
    const minutes = Number(len.value);
    let gaps;
    try {
      gaps = await cal.free(minutes, stamp(a), stamp(b));
    } catch (e) {
      return void toast(errText(e), "error");
    }
    if (!gaps.length) return void list.replaceChildren(h("p", { class: "as-note" }, t("cal.find.none")));
    list.replaceChildren(
      ...gaps.map((g) => {
        const s0 = toDate(g.start);
        const day = dayStr(s0) === dayStr(new Date()) ? t("cal.today") : s0.toLocaleDateString(locale(), { weekday: "short", day: "numeric", month: "short" });
        return h(
          "button",
          { class: "cal-gap", onclick: () => void put(g.start, minutes) },
          h("b", {}, day),
          h("span", {}, `${timeStr(s0)}–${timeStr(toDate(g.end))}`),
          h("small", {}, minText(g.minutes)),
        );
      }),
    );
  };
  const put = async (start: string, minutes: number) => {
    try {
      const it = await cal.add({ kind: "event", title: name.value.trim(), start, end: stamp(new Date(toDate(start).getTime() + minutes * 60000)), reminders: null });
      d.close();
      sel = { id: it.id };
      forceCard = true;
      if (!name.value.trim()) focusAfter = ".cal-ttl";
      go(view, toDate(start));
    } catch (e) {
      toast(errText(e), "error");
    }
  };
  len.addEventListener("change", () => void draw());
  range.addEventListener("change", () => void draw());
  const body = h(
    "div",
    { class: "cal-find" },
    field(t("cal.find.what"), name),
    h("div", { class: "cal-line" }, field(t("cal.find.len"), len), field(t("cal.find.when"), range)),
    h("p", { class: "as-note" }, t("cal.find.hours", { a: st?.settings.workFrom ?? "09:00", b: st?.settings.workTo ?? "22:00" })),
    list,
  );
  const d = dialog(t("cal.find"), body, [h("button", { class: "btn", onclick: () => d.close() }, t("cal.close"))]);
  void draw();
}

// ------------------------------------------------------------ settings

function openSettings() {
  if (!st) return;
  const s = st.settings;
  const set = (p: Partial<Settings>) => void cal.settings(p).catch((e) => toast(errText(e), "error"));
  const remind = h(
    "select",
    { class: "sel", onchange: () => set({ remind: remind.value === "" ? [] : [Number(remind.value)] }) },
    h("option", { value: "" }, t("cal.r.none")),
    ...[0, 5, 10, 15, 30, 60].map((m) => h("option", { value: String(m) }, remText(m, false))),
  ) as HTMLSelectElement;
  remind.value = s.remind.length ? String(s.remind[0]) : "";
  const dayAt = h("input", { class: "inp", type: "time", value: `${p2(Math.floor(s.dayAt / 60))}:${p2(s.dayAt % 60)}` }) as HTMLInputElement;
  dayAt.addEventListener("change", () => {
    const [a, b] = dayAt.value.split(":").map(Number);
    if (!isNaN(a)) set({ dayAt: a * 60 + (b || 0) });
  });
  const q = { ...s.quiet };
  const qOn = h("input", { type: "checkbox", checked: q.on, onchange: () => ((q.on = qOn.checked), set({ quiet: { ...q } })) }) as HTMLInputElement;
  const qFrom = h("input", { class: "inp", type: "time", value: q.from, onchange: () => ((q.from = qFrom.value || q.from), set({ quiet: { ...q } })) }) as HTMLInputElement;
  const qTo = h("input", { class: "inp", type: "time", value: q.to, onchange: () => ((q.to = qTo.value || q.to), set({ quiet: { ...q } })) }) as HTMLInputElement;
  const tray = h("input", { type: "checkbox", checked: s.keepInTray, onchange: () => set({ keepInTray: tray.checked }) }) as HTMLInputElement;
  const carry = h("input", { type: "checkbox", checked: s.carry, onchange: () => set({ carry: carry.checked }) }) as HTMLInputElement;
  // the quick-add key: pressed, not typed; Rust says when another program holds it
  let key = s.quickKey;
  const keyShown = () => (key ? comboLabel(key) : "");
  const setKey = (c: string) => {
    const was = key;
    key = c;
    keyIn.value = keyShown();
    void cal.settings({ quickKey: c }).catch((e) => {
      key = was;
      keyIn.value = keyShown();
      toast(String(e).includes("taken") ? t("cal.set.quickTaken", { k: comboLabel(c) }) : String(e), "error");
    });
  };
  const keyIn = h("input", {
    class: "inp grow as-key",
    readonly: true,
    value: keyShown(),
    placeholder: t("cap.hk.none"),
    onfocus: () => (keyIn.placeholder = t("cap.hk.press")),
    onblur: () => ((keyIn.placeholder = t("cap.hk.none")), (keyIn.value = keyShown())),
    onkeydown: (e: KeyboardEvent) => {
      const bare = !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey;
      if (e.key === "Tab" && bare) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape" && bare) return void keyIn.blur();
      const c = comboOf(e);
      if (c === null) return void (keyIn.value = [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Win"].filter(Boolean).join("+") + "+…");
      if (!c) return void toast(t("cap.hk.bad"));
      if (c !== key) setKey(c);
    },
  }) as HTMLInputElement;
  const wFrom = h("input", { class: "inp", type: "time", value: s.workFrom, onchange: () => wFrom.value && set({ workFrom: wFrom.value }) }) as HTMLInputElement;
  const wTo = h("input", { class: "inp", type: "time", value: s.workTo, onchange: () => wTo.value && set({ workTo: wTo.value }) }) as HTMLInputElement;
  const num = (v: number, min: number, max: number, put: (n: number) => void) => {
    const el = h("input", { class: "inp cal-num", type: "number", min, max, value: String(v) }) as HTMLInputElement;
    el.addEventListener("change", () => {
      const n = Math.round(Number(el.value));
      if (n >= min && n <= max) put(n);
      else el.value = String(v);
    });
    return el;
  };
  const nagEvery = num(s.nagEvery, 1, 120, (n) => set({ nagEvery: n }));
  const sum = { ...s.summary };
  const sumOn = h("input", { type: "checkbox", checked: sum.on, onchange: () => ((sum.on = sumOn.checked), set({ summary: { ...sum } })) }) as HTMLInputElement;
  const sumAt = h("input", { class: "inp", type: "time", value: sum.at, onchange: () => sumAt.value && ((sum.at = sumAt.value), set({ summary: { ...sum } })) }) as HTMLInputElement;
  const sumSpeak = h("input", { type: "checkbox", checked: sum.speak, onchange: () => ((sum.speak = sumSpeak.checked), set({ summary: { ...sum } })) }) as HTMLInputElement;
  const fWork = num(s.focusWork, 1, 240, (n) => set({ focusWork: n }));
  const fRest = num(s.focusRest, 1, 120, (n) => set({ focusRest: n }));
  const widget = h("input", { type: "checkbox", checked: s.widget.on, onchange: () => void cal.widget(widget.checked).catch((e) => toast(errText(e), "error")) }) as HTMLInputElement;
  const body = h(
    "div",
    { class: "as-set cal-set" },
    h(
      "section",
      { class: "as-set-sec" },
      h("h3", {}, t("cal.set.reminders")),
      field(t("cal.set.remind"), remind),
      field(t("cal.set.dayAt"), dayAt),
      field(t("cal.set.nagEvery"), h("div", { class: "cal-line" }, nagEvery, h("span", {}, t("cal.set.min")))),
      h("p", { class: "as-note" }, t("cal.set.nagNote")),
    ),
    h(
      "section",
      { class: "as-set-sec" },
      h("h3", {}, t("cal.set.summary")),
      h("div", { class: "cal-line" }, h("label", { class: "cal-check" }, sumOn, t("cal.set.summaryOn")), sumAt),
      h("label", { class: "cal-check" }, sumSpeak, t("cal.set.summarySpeak")),
      h("p", { class: "as-note" }, t("cal.set.summaryNote")),
    ),
    h(
      "section",
      { class: "as-set-sec" },
      h("h3", {}, t("cal.set.quiet")),
      h("label", { class: "cal-check" }, qOn, t("cal.set.quietOn")),
      h("div", { class: "cal-line" }, qFrom, h("span", {}, "–"), qTo),
      h("p", { class: "as-note" }, t("cal.set.quietNote")),
    ),
    h(
      "section",
      { class: "as-set-sec" },
      h("h3", {}, t("cal.set.quick")),
      field(t("cal.set.quickKey"), h("div", { class: "form-row" }, keyIn, iconButton("x", t("cal.set.quickClear"), () => key && setKey("")))),
      h("p", { class: "as-note" }, t("cal.set.quickNote")),
    ),
    h("section", { class: "as-set-sec" }, h("h3", {}, t("cal.set.work")), h("div", { class: "cal-line" }, wFrom, h("span", {}, "–"), wTo), h("p", { class: "as-note" }, t("cal.set.workNote"))),
    h("section", { class: "as-set-sec" }, h("h3", {}, t("cal.set.tasks")), h("label", { class: "cal-check" }, carry, t("cal.set.carry")), h("p", { class: "as-note" }, t("cal.set.carryNote"))),
    h(
      "section",
      { class: "as-set-sec" },
      h("h3", {}, t("cal.set.focus")),
      h("div", { class: "cal-line" }, field(t("cal.set.focusWork"), fWork), field(t("cal.set.focusRest"), fRest)),
      h("p", { class: "as-note" }, t("cal.set.focusNote")),
    ),
    h("section", { class: "as-set-sec" }, h("h3", {}, t("cal.set.widget")), h("label", { class: "cal-check" }, widget, t("cal.set.widgetOn")), h("p", { class: "as-note" }, t("cal.set.widgetNote"))),
    h("section", { class: "as-set-sec" }, h("h3", {}, t("cal.set.tray")), h("label", { class: "cal-check" }, tray, t("cal.set.keepInTray")), h("p", { class: "as-note" }, t("cal.set.trayNote"))),
    dataSection(st),
  );
  const d = dialog(t("cal.settings"), body, [h("button", { class: "btn primary", onclick: () => d.close() }, t("cal.close"))]);
}

// ------------------------------------------------------------ the tab

export function buildCalendar(): HTMLElement {
  side = h("div", { class: "cal-side" });
  center = h("div", { class: "cal-center" });
  card = h("div", { class: "cal-card" });
  const quick = quickBox({
    calendars: () => st?.calendars ?? [],
    // a task said without a day goes on today (or the day the view is on), as the box says
    fill: (it) => (it.kind === "task" && !it.start ? { ...it, start: dayStr(view === "day" ? cursor : new Date()) } : it),
    saved: (it) => {
      sel = { id: it.id, occ: it.rrule ? (it.start ?? undefined) : undefined };
      forceCard = true;
      void reload();
    },
    ask: (text) => void cal.quickAsk(text).catch((e) => toast(errText(e), "error")),
    escape: () => addBox.blur(),
    error: (m) => toast(m, "error"),
    placeholder: t("cal.addPh"),
  });
  addBox = quick.input;
  searchBox = h("input", { class: "inp cal-search", type: "search", placeholder: t("cal.searchPh"), spellcheck: false }) as HTMLInputElement;
  searchBox.addEventListener("input", () => drawCenter());
  searchBox.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      searchBox.value = "";
      drawCenter();
      searchBox.blur();
    } else if (e.key === "Enter") {
      const first = found(searchBox.value.trim())[0];
      if (first) jump(first.id);
    }
  });
  titleEl = h("b", { class: "cal-range" });
  viewBtns = h(
    "div",
    { class: "cal-views" },
    ...VIEWS.map((v) => h("button", { class: "cal-vb", "data-view": v, onclick: () => go(v) }, t(`cal.v.${v}` as I18nKey))),
  );
  center.addEventListener(
    "wheel",
    (e) => {
      // Ctrl and the wheel make the hours taller or lower, the time under the pointer staying under it
      const tg = center.querySelector<HTMLElement>(".cal-tg");
      if (e.ctrlKey && tg) {
        e.preventDefault();
        const body = tg.querySelector<HTMLElement>(".cal-tg-body");
        const y = e.clientY - (body?.getBoundingClientRect().top ?? 0);
        const was = HOUR;
        setHour(HOUR * (e.deltaY < 0 ? 1.15 : 1 / 1.15));
        if (HOUR === was) return;
        drawCenter();
        const now = center.querySelector<HTMLElement>(".cal-tg");
        if (now) now.scrollTop += (y * HOUR) / was - y;
        return;
      }
      // Shift and the wheel go back and forth by days, weeks or months
      if (!e.shiftKey || view === "agenda") return;
      e.preventDefault();
      const d = e.deltaY || e.deltaX;
      if (d) step(d > 0 ? 1 : -1);
    },
    { passive: false },
  );
  root = h(
    "div",
    { class: "cal", hidden: true },
    side,
    h(
      "div",
      { class: "cal-main" },
      h(
        "div",
        { class: "cal-head" },
        h("button", { class: "btn", onclick: () => go(view, new Date()) }, t("cal.today")),
        iconButton("left", t("cal.prev"), () => step(-1)),
        iconButton("right", t("cal.nextP"), () => step(1)),
        titleEl,
        h("span", { class: "grow" }),
        viewBtns,
        searchBox,
        h("button", { class: "btn", title: t("cal.find.note"), onclick: () => findTime() }, icon("clock", 13), t("cal.find")),
        (widgetBtn = iconButton("widget", t("cal.w.toggle"), () => void cal.widget(!st?.settings.widget.on).catch((e) => toast(errText(e), "error")))),
        iconButton("undo", t("cal.undo"), () => void undo(false)),
        iconButton("settings", t("cal.settings"), openSettings),
      ),
      h("div", { class: "cal-head cal-head2" }, quick.el),
      center,
    ),
    card,
  );
  void listen("calendar-changed", () => void reload());
  // the focus timer: started or stopped here, in the widget or by a turn ending; its clock ticks every second
  const setFocus = (f: Focus | null) => {
    focusNow = f;
    if (card) drawCard();
  };
  void listen("calendar-focus", (e: { payload: Focus | null }) => setFocus(e.payload));
  void cal
    .focusState()
    .then(setFocus)
    .catch(() => {});
  setInterval(() => {
    if (!shown) return;
    for (const el of root?.querySelectorAll<HTMLElement>(".cal-fclock[data-ends]") ?? []) el.textContent = clockLeft(Number(el.dataset.ends));
  }, 1000);
  // the time moves on (the line in the grid, today becoming yesterday at midnight); not while a new event is named
  setInterval(() => shown && !document.activeElement?.closest(".cal-newblk") && void reload(), 60000);
  void reload();
  return root;
}

export function showCalendar(v: boolean) {
  shown = v;
  if (root) root.hidden = !v;
  if (v) void reload();
}

/** A notification's or the tray's "open": the record chosen, the list of missed ones, or the box to add to. */
export function calendarOpen(r: OpenReq) {
  if (r.id) {
    const id = r.id;
    void cal.state().then((s) => {
      st = s;
      jump(id, r.occ || undefined);
    });
  } else if (r.add) setTimeout(() => addBox.focus(), 50);
  else if (r.missed) setTimeout(() => side.querySelector(".cal-missed")?.scrollIntoView(), 50);
}
