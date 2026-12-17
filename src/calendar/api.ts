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
}
export interface Cal {
  id: string;
  name: string;
  color: string;
  hidden: boolean;
}
export interface Settings {
  remind: number[];
  dayAt: number;
  quiet: { on: boolean; from: string; to: string };
  keepInTray: boolean;
  trayHintShown: boolean;
  /** tasks not done on their day move to today by themselves */
  carry: boolean;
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
};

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
 * `show`), the tray's "Quit" closes the window the usual way (`quit`).
 */
export async function startCalendar(show: (r: OpenReq) => void, quit: () => void) {
  sendTexts();
  on("lang", sendTexts);
  await listen("calendar-open", (e: { payload: OpenReq }) => show(e.payload));
  await listen("calendar-quit", () => quit());
}
