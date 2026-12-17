// The Calendar's widget (calendar-widget.html; Rust makes it in src-tauri/src/calendar/widget.rs). A small window over
// all windows: the focus timer when one runs, the next event with how long until it, and today's tasks with ticks
// and a start for the focus timer. "+" opens the quick-add box; a click on a record opens it in the Calendar. It is
// dragged by its head and resized by its corner, and Rust keeps where it stood for the next start.
import "@fontsource-variable/inter";
import "../styles.css";
import "./widget.css";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { cal, clockLeft, dayStr, isDay, minText, shownTitle, stamp, timeStr, toDate, type Focus, type Item, type Occ } from "../calendar/api";
import { getLang, setLang, t } from "../i18n";
import { h, icon } from "../ui";

const win = getCurrentWindow();
let items = new Map<string, Item>();
let today: Occ[] = [];
let next: { occ: Occ; it: Item } | null = null;
let focus: Focus | null = null;

const ibtn = (name: Parameters<typeof icon>[0], label: string, run: () => void) => h("button", { class: "cw-ib", type: "button", title: label, "aria-label": label, onclick: run }, icon(name, 14));
const title = h("b", { class: "cw-title", "data-tauri-drag-region": "" });
const addBtn = ibtn("plus", "", () => void cal.quickOpen().catch(() => {}));
const openBtn = ibtn("external", "", () => void cal.show().catch(() => {}));
const closeBtn = ibtn("x", "", () => void cal.widget(false).catch(() => {}));
const head = h("header", { class: "cw-head", "data-tauri-drag-region": "" }, icon("calendar", 14), title, addBtn, openBtn, closeBtn);
const focusEl = h("div", { class: "cw-focus", hidden: true });
const nextEl = h("div", { class: "cw-next" });
const tasksEl = h("div", { class: "cw-tasks" });
const grip = h("div", { class: "cw-grip", title: "" });
grip.addEventListener("pointerdown", (e) => {
  if (e.button === 0) void win.startResizeDragging("SouthEast").catch(() => {});
});
const panel = h("div", { class: "cw" }, head, focusEl, nextEl, tasksEl, grip);
document.getElementById("cw")!.append(panel);

/** the words in the app's language, which the main window may have changed since */
function words() {
  try {
    const l = localStorage.getItem("nv.lang");
    if ((l === "ru" || l === "en") && l !== getLang()) setLang(l);
  } catch {}
  title.textContent = t("cal.w.title");
  addBtn.title = t("cal.w.add");
  openBtn.title = t("cal.w.open");
  closeBtn.title = t("cal.w.hide");
  grip.title = t("cal.w.resize");
}

/** "in 25 min", "in 2 h 10 min", "on now, 20 min left" */
function countdown(o: Occ): string {
  const now = Date.now();
  const s = toDate(o.start).getTime();
  if (s > now) return t("cal.w.in", { t: minText(Math.ceil((s - now) / 60000)) });
  const e = o.end ? toDate(o.end).getTime() : s;
  return t("cal.w.left", { t: minText(Math.max(1, Math.ceil((e - now) / 60000))) });
}

async function load() {
  words();
  try {
    const st = await cal.state();
    items = new Map(st.items.map((i) => [i.id, i]));
    const d0 = new Date();
    d0.setHours(0, 0, 0, 0);
    const d1 = new Date(d0.getTime() + 86400000 - 60000);
    today = await cal.list(stamp(d0), stamp(d1));
    // the next event with a time (or the one going on), within a week
    const ahead = await cal.list(stamp(new Date(Date.now() - 12 * 3600000)), stamp(new Date(d0.getTime() + 8 * 86400000)));
    const now = Date.now();
    const hidden = new Set(st.calendars.filter((c) => c.hidden).map((c) => c.id));
    next = null;
    for (const o of ahead) {
      const it = items.get(o.id);
      if (!it || it.kind === "task" || hidden.has(it.calendar) || !o.start || isDay(o.start)) continue;
      const end = toDate(o.end ?? o.start).getTime();
      if (end > now || toDate(o.start).getTime() > now) {
        next = { occ: o, it };
        break;
      }
    }
    today = today.filter((o) => {
      const it = items.get(o.id);
      return !!it && it.kind === "task" && !hidden.has(it.calendar);
    });
  } catch {
    return;
  }
  draw();
}

function draw() {
  // the focus timer
  focusEl.hidden = !focus;
  if (focus) {
    const f = focus;
    focusEl.className = `cw-focus${f.rest ? " rest" : ""}`;
    focusEl.replaceChildren(
      h("span", { class: "cw-fclock" }, clockLeft(f.ends)),
      h("span", { class: "cw-ftext" }, h("b", {}, f.title), h("small", {}, f.rest ? t("cal.f.resting") : t("cal.f.round", { n: f.round }))),
      h("button", { class: "cw-ib", type: "button", title: t("cal.f.stop"), "aria-label": t("cal.f.stop"), onclick: () => void cal.focus(null).catch(() => {}) }, icon("square", 13)),
    );
  }
  // the next event
  if (next) {
    const { occ, it } = next;
    const at = toDate(occ.start);
    const day = dayStr(at) === dayStr(new Date()) ? "" : `${at.toLocaleDateString(getLang() === "ru" ? "ru-RU" : "en-US", { weekday: "short", day: "numeric" })}, `;
    nextEl.replaceChildren(
      h("small", { class: "cw-label" }, t("cal.w.next")),
      h(
        "button",
        { class: "cw-ev", type: "button", onclick: () => void cal.show(it.id, it.rrule ? occ.occ : undefined).catch(() => {}) },
        h("b", {}, shownTitle(it, occ.occ)),
        h("span", { class: "cw-when" }, `${day}${timeStr(at)}${occ.end && !isDay(occ.end) ? `–${timeStr(toDate(occ.end))}` : ""}`),
        h("span", { class: "cw-count" }, countdown(occ)),
      ),
    );
  } else nextEl.replaceChildren(h("small", { class: "cw-label" }, t("cal.w.next")), h("p", { class: "cw-none" }, t("cal.w.noNext")));
  // today's tasks, those not done first
  const rows = [...today].sort((a, b) => Number(a.done) - Number(b.done));
  tasksEl.replaceChildren(
    h("small", { class: "cw-label" }, today.length ? t("cal.w.tasksN", { d: today.filter((o) => o.done).length, n: today.length }) : t("cal.w.tasks")),
    ...(rows.length
      ? rows.map((o) => {
          const it = items.get(o.id)!;
          const tick = h("input", { type: "checkbox", checked: o.done, onchange: () => void cal.done(it.id, tick.checked, it.rrule ? o.occ : undefined).catch(() => {}) }) as HTMLInputElement;
          const time = o.start && !isDay(o.start) ? h("small", {}, timeStr(toDate(o.start))) : "";
          const on = focus?.item === it.id;
          return h(
            "div",
            { class: `cw-task${o.done ? " done" : ""}${it.priority >= 2 ? " urgent" : ""}` },
            tick,
            h("button", { class: "cw-tt", type: "button", title: it.title, onclick: () => void cal.show(it.id, it.rrule ? o.occ : undefined).catch(() => {}) }, it.title || t("cal.untitled")),
            time,
            o.done ? "" : h("button", { class: `cw-ib cw-play${on ? " on" : ""}`, type: "button", title: on ? t("cal.f.stop") : t("cal.f.start"), "aria-label": on ? t("cal.f.stop") : t("cal.f.start"), onclick: () => void cal.focus(on ? null : it.id).catch(() => {}) }, icon(on ? "square" : "play", 12)),
          );
        })
      : [h("p", { class: "cw-none" }, t("cal.w.noTasks"))]),
  );
}

// the clocks tick every second; what is next is looked at again every minute
setInterval(() => {
  if (focus) {
    const c = focusEl.querySelector(".cw-fclock");
    if (c) c.textContent = clockLeft(focus.ends);
  }
  if (next) {
    const c = nextEl.querySelector(".cw-count");
    if (c) c.textContent = countdown(next.occ);
  }
}, 1000);
setInterval(() => void load(), 60000);

// where it stands and how big it is, kept a moment after it stops moving
let placeTimer = 0;
const keepPlace = () => {
  window.clearTimeout(placeTimer);
  placeTimer = window.setTimeout(async () => {
    try {
      const [p, s] = await Promise.all([win.outerPosition(), win.outerSize()]);
      await cal.widgetPlace(p.x, p.y, s.width, s.height);
    } catch {
      /* not kept */
    }
  }, 500);
};
void win.onMoved(keepPlace);
void win.onResized(keepPlace);

void listen("calendar-changed", () => void load());
void listen("calendar-focus", (e: { payload: Focus | null }) => {
  focus = e.payload;
  draw();
});
void cal
  .focusState()
  .then((f) => {
    focus = f;
    draw();
  })
  .catch(() => {});
void load();
