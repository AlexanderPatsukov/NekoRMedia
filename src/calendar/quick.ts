// The box that turns a phrase into a record, in the Calendar's tab and in the small window the hotkey opens.
// "завтра в 15 созвон с Петей #работа" is read in Rust (calendar_parse) while it is typed, and what was understood
// shows under the box as chips. A chip can be changed (the date by a click, the kind, the importance, the calendar)
// or taken off (a tag, a repeat, a reminder); Enter saves what the chips show. Words that look like a date or a
// time but were not understood bring up "Ask the Assistant": the phrase goes to the Assistant only on that click.
import { getLang, t, type I18nKey } from "../i18n";
import { h, icon, type IconName } from "../ui";
import { cal, calName, dayStr, isDay, remText, repText, stamp, toDate, type Cal, type Item, type Parsed } from "./api";

export interface QuickBox {
  el: HTMLElement;
  input: HTMLInputElement;
  /** empty again, the chips gone */
  clear: () => void;
}

interface Opts {
  calendars: () => Cal[];
  saved: (it: Item) => void;
  /** "Ask the Assistant": the phrase as typed */
  ask: (text: string) => void;
  escape: () => void;
  /** what the record gets when the words leave it open (the Calendar's box: today for a task with no day) */
  fill?: (it: Item) => Item;
  /** saving failed */
  error: (msg: string) => void;
  placeholder?: string;
}

const locale = () => (getLang() === "ru" ? "ru-RU" : "en-US");
const KIND_ICON: Record<Item["kind"], IconName> = { event: "calendar", task: "check", birthday: "heart" };

/** a start (and end) as short words: "Fri 18 Dec, 15:00–16:00", "Tomorrow", "Today, 9:30" */
export function whenText(start: string, end: string | null): string {
  const d = toDate(start);
  const today = dayStr(new Date());
  const tomorrow = dayStr(new Date(Date.now() + 86400000));
  const day = start.slice(0, 10);
  const dayWords =
    day === today ? t("cal.today") : day === tomorrow ? t("cal.tomorrow") : d.toLocaleDateString(locale(), { weekday: "short", day: "numeric", month: "short", year: d.getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
  if (isDay(start)) return end && end.slice(0, 10) !== day ? `${dayWords} – ${toDate(end).toLocaleDateString(locale(), { day: "numeric", month: "short" })}` : dayWords;
  const tm = (s: string) => toDate(s).toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit" });
  if (!end) return `${dayWords}, ${tm(start)}`;
  return end.slice(0, 10) === day ? `${dayWords}, ${tm(start)}–${tm(end)}` : `${dayWords}, ${tm(start)} – ${whenText(end, null)}`;
}

export function quickBox(o: Opts): QuickBox {
  const input = h("input", { class: "inp cal-q-in", placeholder: o.placeholder ?? t("cal.q.ph"), spellcheck: true }) as HTMLInputElement;
  const chips = h("div", { class: "cal-q-chips" });
  const el = h("div", { class: "cal-q" }, input, chips);

  let parsed: Parsed | null = null;
  let parsedFor = "";
  /** what the person changed on the chips: wins over what the words say */
  let over: Partial<Item> = {};
  let seq = 0;
  let timer = 0;
  let busy = false;

  const item = (): Item | null => {
    if (!parsed) return null;
    const it = { ...parsed.item, ...over };
    return o.fill && !("start" in over) ? o.fill(it) : it;
  };

  async function parseNow(): Promise<void> {
    const text = input.value;
    const n = ++seq;
    if (!text.trim()) {
      parsed = null;
      parsedFor = text;
      over = {};
      return draw();
    }
    try {
      const p = await cal.parse(text);
      if (n !== seq) return;
      parsed = p;
      parsedFor = text;
      draw();
    } catch {
      // the chips stay as they were; Enter still saves what the words say once Rust answers
    }
  }

  function chip(ic: IconName, text: string, title: string, click?: () => void, drop?: () => void, cls = ""): HTMLElement {
    const c = h(click ? "button" : "span", { class: `cal-q-chip${cls ? ` ${cls}` : ""}`, title, type: click ? "button" : undefined, onclick: click }, icon(ic, 12), h("span", {}, text));
    if (!drop) return c;
    return h(
      "span",
      { class: "cal-q-pair" },
      c,
      h("button", { class: "cal-q-x", type: "button", title: t("cal.q.drop"), "aria-label": t("cal.q.drop"), onclick: () => (drop(), draw(), input.focus()) }, icon("x", 11)),
    );
  }

  function editWhen(it: Item) {
    const whole = !it.start || isDay(it.start);
    const pick = h("input", { class: "inp cal-q-date", type: whole ? "date" : "datetime-local", value: it.start ?? "" }) as HTMLInputElement;
    const done = () => {
      if (pick.value) {
        const start = whole ? pick.value.slice(0, 10) : stamp(new Date(pick.value));
        let end = it.end;
        // the end moves with the start, keeping the length
        if (it.start && it.end) end = whole ? dayStr(new Date(toDate(start).getTime() + (toDate(it.end).getTime() - toDate(it.start).getTime()))) : stamp(new Date(toDate(start).getTime() + (toDate(it.end).getTime() - toDate(it.start).getTime())));
        over = { ...over, start, end };
      }
      draw();
      input.focus();
    };
    pick.addEventListener("change", done);
    pick.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        done();
      }
    });
    pick.addEventListener("blur", () => setTimeout(() => pick.isConnected && done(), 0));
    return pick;
  }

  function draw() {
    chips.replaceChildren();
    const it = item();
    if (!it) return;
    const cals = o.calendars();
    if (it.title) chips.append(h("b", { class: "cal-q-title", title: it.title }, it.title));

    // the kind: an event and a task trade places on a click
    const flip = it.kind === "birthday" ? undefined : () => {
      if (it.kind === "event") over = { ...over, kind: "task", end: null };
      else {
        const end = it.start && !isDay(it.start) && !it.end ? stamp(new Date(toDate(it.start).getTime() + 3600000)) : it.end;
        over = { ...over, kind: "event", end };
      }
      draw();
      input.focus();
    };
    chips.append(chip(KIND_ICON[it.kind], t(`cal.kind.${it.kind}` as I18nKey), flip ? t("cal.q.flip") : "", flip));

    // when: a click opens a date (or date and time) to pick
    const whenChip = chip("clock", it.start ? whenText(it.start, it.end) : t("cal.q.inbox"), t("cal.q.date"), () => whenChip.replaceWith(editWhen(it)));
    chips.append(whenChip);

    if (it.rrule || it.afterDone) chips.append(chip("repeat", repText(it.rrule, it.afterDone, locale()), "", undefined, () => (over = { ...over, rrule: null, afterDone: null })));
    if (it.reminders) {
      const whole = !!it.start && isDay(it.start);
      const words = it.reminders.length ? it.reminders.map((r) => remText(r, whole)).join(", ") : t("cal.q.noRem");
      chips.append(chip("megaphone", words, "", undefined, () => (over = { ...over, reminders: null })));
    }
    for (const tag of it.tags) chips.append(chip("hash", tag, "", undefined, () => (over = { ...over, tags: item()!.tags.filter((x) => x !== tag) })));
    if (it.priority > 0)
      chips.append(
        chip("flame", t(`cal.prio.${it.priority}` as I18nKey), t("cal.q.prio"), () => ((over = { ...over, priority: (it.priority + 1) % 3 }), draw(), input.focus()), undefined, it.priority >= 2 ? "urgent" : "important"),
      );

    // the calendar: a list to pick from, shown only when there is more than one
    if (cals.length > 1) {
      const sel = h(
        "select",
        { class: "cal-q-cal", title: t("cal.q.cal"), onchange: () => ((over = { ...over, calendar: sel.value }), input.focus()) },
        ...cals.map((c) => h("option", { value: c.id }, calName(c.id, c.name))),
      ) as HTMLSelectElement;
      sel.value = it.calendar || cals[0].id;
      const c = cals.find((x) => x.id === sel.value);
      chips.append(h("label", { class: "cal-q-chip cal-q-calw", style: c ? `--c:${c.color}` : "" }, h("span", { class: "cal-dot" }), sel));
    }

    if (parsed?.noCalendar) chips.append(chip("warn", t("cal.q.noCal", { c: parsed.noCalendar }), "", undefined, undefined, "warn"));
    if (parsed?.unsure.length) {
      chips.append(
        h("span", { class: "cal-q-unsure" }, icon("warn", 12), t("cal.q.unsure", { w: parsed.unsure.join(", ") })),
        h("button", { class: "btn btn-sm cal-q-ask", type: "button", onclick: () => o.ask(input.value.trim()) }, icon("sparkles", 12), t("cal.q.ask")),
      );
    }
  }

  async function save() {
    if (busy || !input.value.trim()) return;
    busy = true;
    try {
      window.clearTimeout(timer);
      if (parsedFor !== input.value || !parsed) await parseNow();
      const it = item();
      if (!it) return;
      const saved = await cal.add({ ...it, id: "" });
      clear();
      o.saved(saved);
    } finally {
      busy = false;
    }
  }

  function clear() {
    seq++;
    input.value = "";
    parsed = null;
    parsedFor = "";
    over = {};
    draw();
  }

  input.addEventListener("input", () => {
    window.clearTimeout(timer);
    if (!input.value.trim()) return void parseNow();
    timer = window.setTimeout(() => void parseNow(), 120);
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      o.escape();
    } else if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      void save().catch((x) => o.error(String(x)));
    }
  });
  return { el, input, clear };
}
