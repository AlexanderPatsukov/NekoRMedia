// The Calendar's tab, first version: the calendars and what was missed on the left, "What's next" (the coming days as
// one list) in the middle, the chosen record's card on the right. Every change in the card is saved at once.
// Days, weeks, months, dragging and the keys come in the next part.
import { listen } from "@tauri-apps/api/event";
import { getLang, t, type I18nKey } from "../i18n";
import { dialog, field, h, icon, iconButton, toast } from "../ui";
import { cal, dayStr, isDay, stamp, timeStr, toDate, type CalState, type Item, type Occ, type OpenReq, type Settings, type Which } from "./api";

let root: HTMLElement | null = null;
let shown = false;
let st: CalState | null = null;
let occs: Occ[] = [];
let sel: { id: string; occ?: string } | null = null;
let side: HTMLElement;
let list: HTMLElement;
let card: HTMLElement;
let addBox: HTMLInputElement;
/** days "What's next" looks ahead */
const AHEAD = 60;

export const calendarActive = () => shown;

const locale = () => (getLang() === "ru" ? "ru-RU" : "en-US");
const p2 = (n: number) => String(n).padStart(2, "0");
const hmText = (min: number) => `${Math.floor(min / 60)}:${p2(min % 60)}`;

function dayTitle(d: Date): string {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const diff = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - today.getTime()) / 86400000);
  const date = d.toLocaleDateString(locale(), { weekday: "short", day: "numeric", month: "long" });
  if (diff === 0) return `${t("cal.today")} · ${date}`;
  if (diff === 1) return `${t("cal.tomorrow")} · ${date}`;
  return date;
}

/** "at the start", "15 min before", "1 day before at 9:00" */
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

const item = (id: string) => st?.items.find((i) => i.id === id);
const calOf = (it: Item) => st?.calendars.find((c) => c.id === it.calendar) ?? st?.calendars[0];
const calName = (id: string, name: string) => name || (id === "personal" ? t("cal.c.personal") : id === "work" ? t("cal.c.work") : id);
const hiddenCal = (it: Item) => !!st?.calendars.find((c) => c.id === it.calendar)?.hidden;

// ------------------------------------------------------------ loading

async function reload() {
  try {
    st = await cal.state();
    const now = new Date();
    const from = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const to = new Date(from.getTime() + AHEAD * 86400000);
    occs = await cal.list(stamp(from), stamp(to));
  } catch (e) {
    toast(String(e), "error");
    return;
  }
  drawSide();
  drawList();
  // the card is left alone while something in it is being typed in
  if (!card.contains(document.activeElement) || !sel || !item(sel.id)) drawCard();
}

// ------------------------------------------------------------ the left column

function drawSide() {
  if (!st) return;
  const s = st;
  const cals = h(
    "div",
    { class: "cal-cals" },
    h("h3", {}, t("cal.calendars")),
    ...s.calendars.map((c) =>
      h(
        "label",
        { class: "cal-cal" },
        h("input", {
          type: "checkbox",
          checked: !c.hidden,
          onchange: (e: Event) => void cal.calendars(s.calendars.map((x) => (x.id === c.id ? { ...x, hidden: !(e.target as HTMLInputElement).checked } : x))),
        }),
        h("span", { class: "cal-dot", style: `background:${c.color}` }),
        calName(c.id, c.name),
      ),
    ),
  );
  const missed = s.missed.length
    ? h(
        "div",
        { class: "cal-missed" },
        h("h3", {}, t("cal.missed", { n: s.missed.length }), iconButton("x", t("cal.missedClear"), () => void cal.missedClear())),
        ...s.missed.slice(0, 30).map((f) => {
          const it = item(f.item);
          return h(
            "div",
            { class: "cal-mrow", role: "button", tabindex: 0, onclick: () => select(f.item, f.occ) },
            h("span", {}, it?.title || t("cal.untitled")),
            h("small", {}, toDate(f.at).toLocaleString(locale(), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })),
          );
        }),
      )
    : null;
  side.replaceChildren(
    h(
      "div",
      { class: "cal-new" },
      h("button", { class: "btn primary", onclick: () => void create("event") }, icon("plus", 14), t("cal.newEvent")),
      h("button", { class: "btn", onclick: () => void create("task") }, icon("check", 14), t("cal.newTask")),
    ),
    cals,
    missed ?? "",
  );
}

// ------------------------------------------------------------ "What's next"

function row(o: Occ, it: Item): HTMLElement {
  const c = calOf(it);
  const time = o.start && !isDay(o.start) ? timeStr(toDate(o.start)) + (o.end && !isDay(o.end) ? `–${timeStr(toDate(o.end))}` : "") : it.kind === "task" ? "" : t("cal.allDay");
  const on = sel?.id === it.id && (sel.occ ?? null) === (o.occ || null);
  return h(
    "div",
    {
      class: `cal-row${on ? " on" : ""}${o.done ? " done" : ""}${it.priority >= 2 ? " urgent" : it.priority === 1 ? " important" : ""}`,
      role: "button",
      tabindex: 0,
      "data-key": `${it.id}|${o.occ}`,
      onclick: () => select(it.id, o.occ || undefined),
      onkeydown: (e: KeyboardEvent) => e.key === "Enter" && select(it.id, o.occ || undefined),
    },
    h("span", { class: "cal-bar", style: `background:${c?.color ?? "var(--blue)"}` }),
    it.kind === "task"
      ? h("input", {
          type: "checkbox",
          class: "cal-tick",
          checked: o.done,
          title: t("cal.markDone"),
          onclick: (e: MouseEvent) => e.stopPropagation(),
          onchange: (e: Event) => void cal.done(it.id, (e.target as HTMLInputElement).checked, it.rrule ? o.occ : undefined).catch((x) => toast(String(x), "error")),
        })
      : h("span", { class: "cal-kind" }, icon(it.kind === "birthday" ? "star" : "calendar", 13)),
    h("span", { class: "cal-time" }, time),
    h("span", { class: "cal-title" }, it.title || t("cal.untitled")),
    it.rrule || it.afterDone ? h("span", { class: "cal-ic", title: t("cal.repeats") }, icon("repeat", 12)) : "",
  );
}

function drawList() {
  if (!st) return;
  const today = dayStr(new Date());
  const groups: HTMLElement[] = [];
  // tasks whose day has passed without a tick
  const late = st.items.filter((i) => i.kind === "task" && !i.done && !i.rrule && i.start && i.start.slice(0, 10) < today && !hiddenCal(i));
  if (late.length) groups.push(h("div", { class: "cal-day late" }, h("h4", {}, t("cal.overdue")), ...late.map((i) => row({ id: i.id, occ: "", start: i.start!, end: i.end, done: false, repeats: false }, i))));
  const byDay = new Map<string, HTMLElement[]>();
  for (const o of occs) {
    const it = item(o.id);
    if (!it || hiddenCal(it)) continue;
    const d = o.start.slice(0, 10);
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d)!.push(row(o, it));
  }
  for (const [d, rows] of byDay) groups.push(h("div", { class: `cal-day${d === today ? " today" : ""}` }, h("h4", {}, dayTitle(toDate(d))), ...rows));
  const inbox = st.items.filter((i) => i.kind === "task" && !i.start && !i.done && !hiddenCal(i));
  if (inbox.length) groups.push(h("div", { class: "cal-day" }, h("h4", {}, t("cal.inbox")), ...inbox.map((i) => row({ id: i.id, occ: "", start: "", end: null, done: false, repeats: false }, i))));
  list.replaceChildren(...(groups.length ? groups : [h("div", { class: "cal-empty" }, icon("calendar", 32), h("p", {}, t("cal.empty")))]));
}

function select(id: string, occ?: string) {
  sel = { id, occ };
  drawList();
  drawCard();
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
    toast(String(e), "error");
  }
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
    toast(String(e), "error");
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
  const it = sel && item(sel.id);
  if (!it || !st) {
    card.replaceChildren(h("div", { class: "cal-empty" }, h("p", {}, t("cal.pick"))));
    return;
  }
  const s = st.settings;
  const { start, end } = shownTimes(it);
  const whole = !!start && isDay(start);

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
  const calSel = h("select", { class: "sel", onchange: () => void change({ calendar: calSel.value }) }, ...st.calendars.map((c) => h("option", { value: c.id }, calName(c.id, c.name)))) as HTMLSelectElement;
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
          h("input", { type: "checkbox", checked: it.rrule && sel?.occ ? it.doneOcc.includes(sel.occ) : it.done, onchange: (e: Event) => void cal.done(it.id, (e.target as HTMLInputElement).checked, it.rrule ? sel?.occ : undefined).catch((x) => toast(String(x), "error")) }),
          t("cal.markDone"),
        )
      : "";

  card.replaceChildren(
    h(
      "div",
      { class: "cal-card-in" },
      h("div", { class: "cal-card-h" }, title, iconButton("trash", t("cal.delete"), () => void removeSel())),
      done,
      field(t("cal.kind"), kind),
      field(t("cal.date"), h("div", { class: "cal-line" }, date, h("label", { class: "cal-check" }, wholeBox, t(it.kind === "task" ? "cal.noTime" : "cal.allDay")))),
      whole || !start ? "" : field(t("cal.time"), h("div", { class: "cal-line" }, from, h("span", {}, "–"), to)),
      field(t("cal.repeat"), h("div", { class: "cal-line" }, rep, afterN, rep.value === "after" ? h("span", { class: "as-note" }, t("cal.rep.afterDays")) : "")),
      custom,
      start ? field(t("cal.reminders"), rems) : h("p", { class: "as-note" }, t("cal.inboxNote")),
      it.kind === "birthday" ? field(t("cal.birthYear"), year) : "",
      h("div", { class: "cal-line" }, field(t("cal.priority"), prio), field(t("cal.calendar"), calSel)),
      start ? wake : "",
      field(t("cal.note"), note),
    ),
  );
}

// ------------------------------------------------------------ new records

async function create(kind: "event" | "task", titleText = "") {
  const now = new Date();
  let patch: Partial<Item>;
  if (kind === "event") {
    const s = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours() + 1);
    patch = { kind, title: titleText, start: stamp(s), end: stamp(new Date(s.getTime() + 3600000)) };
  } else patch = { kind, title: titleText, start: dayStr(now) };
  try {
    const it = await cal.add({ ...patch, reminders: null });
    sel = { id: it.id };
    await reload();
    drawCard();
    if (!titleText) (card.querySelector(".cal-ttl") as HTMLInputElement | null)?.focus();
  } catch (e) {
    toast(String(e), "error");
  }
}

// ------------------------------------------------------------ settings

function openSettings() {
  if (!st) return;
  const s = st.settings;
  const set = (p: Partial<Settings>) => void cal.settings(p).catch((e) => toast(String(e), "error"));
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
  const body = h(
    "div",
    { class: "as-set cal-set" },
    h("section", { class: "as-set-sec" }, h("h3", {}, t("cal.set.reminders")), field(t("cal.set.remind"), remind), field(t("cal.set.dayAt"), dayAt)),
    h(
      "section",
      { class: "as-set-sec" },
      h("h3", {}, t("cal.set.quiet")),
      h("label", { class: "cal-check" }, qOn, t("cal.set.quietOn")),
      h("div", { class: "cal-line" }, qFrom, h("span", {}, "–"), qTo),
      h("p", { class: "as-note" }, t("cal.set.quietNote")),
    ),
    h("section", { class: "as-set-sec" }, h("h3", {}, t("cal.set.tray")), h("label", { class: "cal-check" }, tray, t("cal.set.keepInTray")), h("p", { class: "as-note" }, t("cal.set.trayNote"))),
  );
  const d = dialog(t("cal.settings"), body, [h("button", { class: "btn primary", onclick: () => d.close() }, t("cal.close"))]);
}

// ------------------------------------------------------------ the tab

export function buildCalendar(): HTMLElement {
  side = h("div", { class: "cal-side" });
  list = h("div", { class: "cal-list" });
  card = h("div", { class: "cal-card" });
  addBox = h("input", { class: "inp grow", placeholder: t("cal.addPh"), spellcheck: true }) as HTMLInputElement;
  addBox.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || !addBox.value.trim()) return;
    void create("task", addBox.value.trim());
    addBox.value = "";
  });
  root = h(
    "div",
    { class: "cal", hidden: true },
    side,
    h(
      "div",
      { class: "cal-main" },
      h("div", { class: "cal-head" }, h("b", {}, t("cal.next")), addBox, iconButton("settings", t("cal.settings"), openSettings)),
      list,
    ),
    card,
  );
  void listen("calendar-changed", () => void reload());
  // the time in "What's next" moves on (today becomes yesterday at midnight)
  setInterval(() => shown && void reload(), 60000);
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
    sel = { id: r.id, occ: r.occ || undefined };
    void reload().then(() => {
      if (item(r.id!)?.rrule === null) sel = { id: r.id! };
      drawCard();
      list.querySelector(".cal-row.on")?.scrollIntoView({ block: "center" });
    });
  } else if (r.add) setTimeout(() => addBox.focus(), 50);
  else if (r.missed) setTimeout(() => side.querySelector(".cal-missed")?.scrollIntoView(), 50);
}
