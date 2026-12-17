// The Calendar's records and the Rust commands that own them (src-tauri/src/calendar). Every change goes through
// Rust, which saves the file and tells every window with `calendar-changed`.
import { listen } from "@tauri-apps/api/event";
import { invoke } from "../applog";
import { t, type I18nKey } from "../i18n";
import { on } from "../store";

export type Kind = "event" | "task" | "birthday";
export interface Check {
  text: string;
  done: boolean;
}
export interface Item {
  id: string;
  kind: Kind;
  title: string;
  note: string;
  /** "2026-12-17T19:00", or "2026-12-17" for a whole day; none: a task in the Inbox */
  start: string | null;
  end: string | null;
  rrule: string | null;
  afterDone: number | null;
  exdates: string[];
  parent: string | null;
  recurrenceId: string | null;
  /** minutes before the start (negative: after it); null: the defaults */
  reminders: number[] | null;
  calendar: string;
  tags: string[];
  /** 0 ordinary, 1 important, 2 urgent */
  priority: number;
  estimate: number | null;
  done: boolean;
  doneAt: string | null;
  doneOcc: string[];
  checklist: Check[];
  wake: boolean;
  birthYear: number | null;
  spent: number;
  created: string;
  updated: string;
  deleted: string | null;
  /** a task not done on its day moves to today by itself: the day it was first planned for */
  carriedFrom: string | null;
  /** the reminder comes back every few minutes until it is answered */
  nag: boolean;
  attachments: Attach[];
  /** the UID it came with from an .ics file or a subscription */
  uid: string | null;
}
export type AttachKind = "file" | "folder" | "link" | "tab" | "doc" | "sheet" | "slides" | "project";
/** something a record points to: a file or folder, a page, a document, an editing project */
export interface Attach {
  kind: AttachKind;
  title: string;
  /** a path, or an address for a link or a tab */
  target: string;
}
/** the focus timer: so many minutes of work on a task, then of rest */
export interface Focus {
  item: string;
  title: string;
  rest: boolean;
  /** when this turn ends, as Date.now() */
  ends: number;
  minutes: number;
  round: number;
}
export interface Cal {
  id: string;
  name: string;
  color: string;
  hidden: boolean;
  /** a subscription: the .ics address it is read from; its records can only be given reminders */
  url: string | null;
  /** hours between two reads (1 to 24) */
  every: number;
  /** when it was last read well */
  fetched: string | null;
  /** why the last read failed */
  error: string | null;
}
/** what reading an .ics file did */
export interface Outcome {
  added: number;
  updated: number;
  same: number;
  removed: number;
}
/** a daily copy of the Calendar's file */
export interface Backup {
  name: string;
  /** "2026-12-17"; null: the copy made before the last restore */
  day: string | null;
  records: number;
}
export interface Settings {
  remind: number[];
  dayAt: number;
  quiet: { on: boolean; from: string; to: string };
  keepInTray: boolean;
  trayHintShown: boolean;
  /** tasks not done on their day move to today by themselves */
  carry: boolean;
  /** the key that opens the quick-add box from anywhere ("Ctrl+Alt+KeyN"); "": none */
  quickKey: string;
  /** free time is looked for between these ("09:00", "22:00") */
  workFrom: string;
  workTo: string;
  /** minutes between the repeats of a reminder that keeps at you */
  nagEvery: number;
  /** the morning summary: on, at "09:00", read aloud */
  summary: { on: boolean; at: string; speak: boolean };
  /** the focus timer's minutes of work and of rest */
  focusWork: number;
  focusRest: number;
  /** the widget over all windows: on, and where it stood */
  widget: { on: boolean; x: number | null; y: number | null; w: number | null; h: number | null };
}
/** what a phrase was understood as */
export interface Parsed {
  item: Item;
  /** words that look like a date or a time but were not understood */
  unsure: string[];
  /** "@name" named a calendar there is none of */
  noCalendar: string | null;
}
/** a stretch of free time */
export interface Gap {
  start: string;
  end: string;
  minutes: number;
}
export interface Fire {
  item: string;
  occ: string;
  at: string;
}
export interface CalState {
  items: Item[];
  calendars: Cal[];
  settings: Settings;
  missed: Fire[];
  now: string;
}
/** one time a record happens */
export interface Occ {
  id: string;
  occ: string;
  start: string;
  end: string | null;
  done: boolean;
  repeats: boolean;
}
export type Which = "this" | "following" | "all";

export const cal = {
  state: () => invoke<CalState>("calendar_state"),
  list: (from: string, to: string) => invoke<Occ[]>("calendar_list", { from, to }),
  add: (item: Partial<Item>) => invoke<Item>("calendar_add", { item }),
  update: (id: string, patch: Partial<Item>, which?: Which, occ?: string) => invoke<Item>("calendar_update", { id, patch, which, occ }),
  done: (id: string, done: boolean, occ?: string) => invoke<Item>("calendar_done", { id, done, occ }),
  remove: (id: string, which?: Which, occ?: string) => invoke<void>("calendar_delete", { id, which, occ }),
  restore: (id: string) => invoke<void>("calendar_restore", { id }),
  settings: (patch: Partial<Settings>) => invoke<Settings>("calendar_settings", { patch }),
  calendars: (calendars: Cal[]) => invoke<void>("calendar_calendars", { calendars }),
  missedClear: () => invoke<void>("calendar_missed_clear"),
  bin: () => invoke<Item[]>("calendar_bin"),
  /** gone for good: the records named, or the whole bin */
  purge: (ids?: string[]) => invoke<void>("calendar_purge", { ids }),
  /** Ctrl+Z (or, with redo, Ctrl+Y); false: nothing to take back */
  undo: (redo: boolean) => invoke<boolean>("calendar_undo", { redo }),
  toTray: () => invoke<boolean>("calendar_to_tray"),
  /** a phrase as a record, not saved */
  parse: (text: string) => invoke<Parsed>("calendar_parse", { text }),
  /** stretches of at least this many minutes with nothing planned, inside the working hours */
  free: (minutes: number, from: string, to: string) => invoke<Gap[]>("calendar_free", { minutes, from, to }),
  quickOpen: () => invoke<void>("calendar_quick_open"),
  /** the quick box hidden; back: the window that was in front before gets the focus again */
  quickClose: (back: boolean) => invoke<void>("calendar_quick_close", { back }),
  /** the quick box's phrase handed to the Assistant in the main window */
  quickAsk: (text: string) => invoke<void>("calendar_quick_ask", { text }),
  /** the focus timer started on a task, or with null stopped */
  focus: (id: string | null) => invoke<Focus | null>("calendar_focus", { id }),
  focusState: () => invoke<Focus | null>("calendar_focus_state"),
  /** the widget over all windows switched on or off */
  widget: (on: boolean) => invoke<void>("calendar_widget", { on }),
  /** where the widget stands, in screen pixels */
  widgetPlace: (x: number, y: number, w: number, hgt: number) => invoke<void>("calendar_widget_place", { x, y, w, h: hgt }),
  /** the main window with the Calendar, showing the record named */
  show: (id?: string, occ?: string) => invoke<void>("calendar_show", { id: id ?? null, occ: occ ?? null }),
  /** records written to an .ics file: those named, or one calendar's, or all; returns how many */
  exportIcs: (path: string, calendar?: string, ids?: string[]) => invoke<number>("calendar_export", { path, calendar: calendar ?? null, ids: ids ?? null }),
  importIcs: (path: string, calendar: string) => invoke<Outcome>("calendar_import", { path, calendar }),
  subscribe: (url: string, name: string, color: string, every: number) => invoke<Cal>("calendar_subscribe", { url, name, color, every }),
  /** a subscription read again now (the page hears of it through calendar-changed) */
  subRefresh: (id: string) => invoke<void>("calendar_sub_refresh", { id }),
  backups: () => invoke<Backup[]>("calendar_backups"),
  /** a copy put back; returns how many records it holds */
  restoreBackup: (name: string) => invoke<number>("calendar_backup_restore", { name }),
  /** starting with Windows into the tray: set (or with null only read) */
  autostart: (on: boolean | null) => invoke<boolean>("calendar_autostart", { on }),
};

/** an error from Rust as the page says it */
export function errText(e: unknown): string {
  const s = String(e);
  if (s.includes("read-only")) return t("cal.sub.readOnly");
  if (s.includes("not an .ics file")) return t("cal.ics.notIcs");
  return s;
}

/** whether a record belongs to a subscription (read-only: only reminders of one's own) */
export function readOnly(it: Item, cals: Cal[]): boolean {
  return cals.some((c) => c.id === it.calendar && !!c.url);
}

/** "1 h 40 min", "25 min" */
export function minText(min: number): string {
  const hh = Math.floor(min / 60),
    mm = min % 60;
  return hh && mm ? t("cal.hMin", { h: hh, m: mm }) : hh ? t("cal.hOnly", { h: hh }) : t("cal.mOnly", { m: mm });
}

/** a record's title as shown: a birthday with the year known says how old they turn ("Sasha turns 30") */
export function shownTitle(it: Item, occ?: string | null): string {
  const title = it.title || t("cal.untitled");
  const day = occ || it.start;
  if (it.kind !== "birthday" || !it.birthYear || !day) return title;
  const n = Number(day.slice(0, 4)) - it.birthYear;
  return n > 0 ? t("cal.n.turns", { title, n }) : title;
}

/** "12:05" left of a turn of the focus timer */
export function clockLeft(ends: number): string {
  const s = Math.max(0, Math.round((ends - Date.now()) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export const calName = (id: string, name: string) => name || (id === "personal" ? t("cal.c.personal") : id === "work" ? t("cal.c.work") : id);

const hmText = (min: number) => `${Math.floor(min / 60)}:${String(min % 60).padStart(2, "0")}`;
/** a reminder as words: minutes before the start, or (whole days) before the day's start */
export function remText(off: number, wholeDay: boolean): string {
  if (wholeDay) {
    const days = Math.max(0, Math.ceil(off / 1440));
    const at = hmText(days * 1440 - off);
    return days === 0 ? t("cal.r.dayAt", { t: at }) : days === 1 ? t("cal.r.dayBefore", { t: at }) : t("cal.r.daysBefore", { n: days, t: at });
  }
  if (off === 0) return t("cal.r.atStart");
  if (off < 0) return t("cal.r.after", { n: -off });
  if (off % 1440 === 0) return t("cal.r.d", { n: off / 1440 });
  if (off % 60 === 0) return t("cal.r.h", { n: off / 60 });
  return t("cal.r.m", { n: off });
}

const WD_CODES = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
/** a repeat as words: "Every day", "Every 2 weeks", "Every Mon, Fri, 10 times" */
export function repText(rrule: string | null, afterDone: number | null, locale: string): string {
  if (afterDone) return t("cal.q.afterDone", { n: afterDone });
  if (!rrule) return t("cal.rep.none");
  const f = Object.fromEntries(rrule.split(";").map((p) => p.split("=") as [string, string]));
  const n = Number(f.INTERVAL ?? 1);
  const freq = (f.FREQ ?? "").toLowerCase();
  const days = (f.BYDAY ?? "").split(",").filter(Boolean);
  const dayName = (code: string) => {
    const i = WD_CODES.indexOf(code);
    // 2023-01-01 was a Sunday
    return i < 0 ? code : new Date(2023, 0, 1 + i).toLocaleDateString(locale, { weekday: "short" });
  };
  let s: string;
  if (days.some((d) => /^-?\d/.test(d))) s = f.FREQ === "MONTHLY" && days.length === 1 && days[0].startsWith("-1") ? t("cal.rep.lastWd") : t("cal.rep.custom");
  else if (f.FREQ === "WEEKLY" && n === 1 && days.join() === "MO,TU,WE,TH,FR") s = t("cal.rep.weekdays");
  else if (f.FREQ === "WEEKLY" && n === 1 && days.join() === "SA,SU") s = t("cal.q.weekends");
  else if (f.FREQ === "WEEKLY" && days.length) s = t(n > 1 ? "cal.q.everyNWeeksOn" : "cal.q.everyOn", { n, d: days.map(dayName).join(", ") });
  else if (n > 1 && ["daily", "weekly", "monthly", "yearly"].includes(freq)) s = t(`cal.q.every.${freq}` as I18nKey, { n });
  else if (["daily", "weekly", "monthly", "yearly"].includes(freq) && !f.BYMONTHDAY && !f.BYMONTH) s = t(`cal.rep.${freq}` as I18nKey);
  else s = t("cal.rep.custom");
  if (f.COUNT) s += `, ${t("cal.q.times", { n: f.COUNT })}`;
  if (f.UNTIL) {
    const u = f.UNTIL;
    s += `, ${t("cal.q.until", { d: new Date(Number(u.slice(0, 4)), Number(u.slice(4, 6)) - 1, Number(u.slice(6, 8))).toLocaleDateString(locale, { day: "numeric", month: "long" }) })}`;
  }
  return s;
}

// ------------------------------------------------------------ times as stored ("2026-12-17T19:00" / "2026-12-17")

const p2 = (n: number) => String(n).padStart(2, "0");
export const dayStr = (d: Date) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
export const timeStr = (d: Date) => `${p2(d.getHours())}:${p2(d.getMinutes())}`;
export const stamp = (d: Date) => `${dayStr(d)}T${timeStr(d)}`;
export const isDay = (s: string) => !s.includes("T");
/** a stored time as a Date in the computer's time */
export function toDate(s: string): Date {
  const [d, tm] = s.split("T");
  const [y, m, dd] = d.split("-").map(Number);
  const [hh, mm] = (tm ?? "00:00").split(":").map(Number);
  return new Date(y, m - 1, dd, hh, mm);
}

// ------------------------------------------------------------ the notifications' and the tray's words

/** the words Rust puts in notifications and the tray menu, in the app's language */
const TEXTS: Record<string, I18nKey> = {
  "cal.n.inMin": "cal.n.inMin",
  "cal.n.inH": "cal.n.inH",
  "cal.n.now": "cal.n.now",
  "cal.n.allDay": "cal.n.allDay",
  "cal.n.today": "cal.n.today",
  "cal.n.tomorrow": "cal.n.tomorrow",
  "cal.n.late": "cal.n.late",
  "cal.n.done": "cal.n.done",
  "cal.n.snooze": "cal.n.snooze",
  "cal.n.s5": "cal.n.s5",
  "cal.n.s10": "cal.n.s10",
  "cal.n.s30": "cal.n.s30",
  "cal.n.s60": "cal.n.s60",
  "cal.n.sTomorrow": "cal.n.sTomorrow",
  "cal.n.show": "cal.n.show",
  "cal.n.missed": "cal.n.missed",
  "cal.n.held": "cal.n.held",
  "cal.n.rem1": "cal.n.rem1",
  "cal.n.rem2": "cal.n.rem2",
  "cal.n.rem5": "cal.n.rem5",
  "cal.n.hint": "cal.n.hint",
  "cal.n.turns": "cal.n.turns",
  "cal.t.open": "cal.t.open",
  "cal.t.add": "cal.t.add",
  "cal.t.next": "cal.t.next",
  "cal.t.none": "cal.t.none",
  "cal.t.quit": "cal.t.quit",
  "cal.t.tip": "cal.t.tip",
  "cal.q.title": "cal.q.title",
  "cal.t.widget": "cal.t.widget",
  "cal.w.title": "cal.w.title",
  "cal.f.rest": "cal.f.rest",
  "cal.f.work": "cal.f.work",
  "cal.n.ev1": "cal.n.ev1",
  "cal.n.ev2": "cal.n.ev2",
  "cal.n.ev5": "cal.n.ev5",
  "cal.n.task1": "cal.n.task1",
  "cal.n.task2": "cal.n.task2",
  "cal.n.task5": "cal.n.task5",
  "cal.n.moved1": "cal.n.moved1",
  "cal.n.moved2": "cal.n.moved2",
  "cal.n.moved5": "cal.n.moved5",
  "cal.n.sum": "cal.n.sum",
  "cal.n.sumNone": "cal.n.sumNone",
  "cal.n.sumBirth": "cal.n.sumBirth",
};
function sendTexts() {
  // Rust fills {n}, {title} and the like itself: the placeholders stay as they are
  const texts = Object.fromEntries(Object.entries(TEXTS).map(([k, v]) => [k, t(v)]));
  void invoke("calendar_texts", { texts }).catch(() => {});
}

export interface OpenReq {
  id?: string;
  occ?: string;
  missed?: boolean;
  add?: boolean;
}

/**
 * At the app's start: the words sent to Rust; a notification's or the tray's "open" shows the Calendar (through
 * `show`), the tray's "Quit" closes the window the usual way (`quit`), the quick box's "Ask the Assistant"
 * brings its phrase here (`ask`) and the morning summary comes to be read aloud (`summary`).
 */
export async function startCalendar(show: (r: OpenReq) => void, quit: () => void, ask: (text: string) => void, summary: (text: string, speak: boolean) => void) {
  sendTexts();
  on("lang", sendTexts);
  await listen("calendar-summary", (e: { payload: { text: string; speak: boolean } }) => summary(e.payload.text, e.payload.speak));
  await listen("calendar-open", (e: { payload: OpenReq }) => show(e.payload));
  await listen("calendar-quit", () => quit());
  await listen("calendar-ask", (e: { payload: string }) => ask(e.payload));
}
