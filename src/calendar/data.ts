// The Calendar's data: .ics files written out and read in, subscriptions (a calendar read from an address every few
// hours, read-only), the daily copies of the file and starting with Windows into the tray. Rust does the work
// (src-tauri/src/calendar/ics.rs, store.rs, tray.rs); this is the page's side of it.
import { open, save } from "@tauri-apps/plugin-dialog";
import { getLang, t } from "../i18n";
import { dialog, field, h, icon, showMenu, toast } from "../ui";
import { cal, calName, errText, toDate, type Backup, type Cal, type CalState } from "./api";

const locale = () => (getLang() === "ru" ? "ru-RU" : "en-US");
/** a name Windows takes as a file name */
const fileName = (s: string) => s.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").trim() || "calendar";

/** records written to an .ics file: one calendar's, the ones named, or all */
export async function exportIcs(st: CalState, what: { calendar?: string; ids?: string[]; name?: string }) {
  const c = what.calendar ? st.calendars.find((x) => x.id === what.calendar) : undefined;
  const base = what.name ?? (c ? calName(c.id, c.name) : t("cal.ics.allName"));
  const path = await save({ defaultPath: `${fileName(base)}.ics`, filters: [{ name: "iCalendar", extensions: ["ics"] }] });
  if (!path) return;
  try {
    const n = await cal.exportIcs(path, what.calendar, what.ids);
    toast(t("cal.ics.exported", { n }));
  } catch (e) {
    toast(errText(e), "error");
  }
}

/** the menu of what to write out: everything, or one calendar */
export function exportMenu(st: CalState, at: HTMLElement) {
  const r = at.getBoundingClientRect();
  showMenu(r.left, r.bottom + 2, [
    { label: t("cal.ics.all"), run: () => void exportIcs(st, {}) },
    { sep: true },
    ...st.calendars.map((c) => ({ label: calName(c.id, c.name), run: () => void exportIcs(st, { calendar: c.id }) })),
  ]);
}

/** an .ics file read into a calendar picked here; a record already here (by its UID) is changed, not doubled */
export async function importIcs(st: CalState, path?: string) {
  const f = path ?? (await open({ multiple: false, filters: [{ name: "iCalendar", extensions: ["ics", "ical", "icalendar"] }] }));
  if (!f || Array.isArray(f)) return;
  const own = st.calendars.filter((c) => !c.url);
  const into = h("select", { class: "sel" }, ...own.map((c) => h("option", { value: c.id }, calName(c.id, c.name)))) as HTMLSelectElement;
  const go = async () => {
    d.close();
    try {
      const o = await cal.importIcs(f, into.value);
      toast(t("cal.ics.imported", { a: o.added, u: o.updated, s: o.same }));
    } catch (e) {
      toast(errText(e), "error");
    }
  };
  const d = dialog(
    t("cal.ics.import"),
    h("div", { class: "cal-form" }, h("p", { class: "cal-file" }, icon("fileText", 14), h("span", {}, f.split(/[\\/]/).pop() ?? f)), field(t("cal.ics.into"), into), h("p", { class: "as-note" }, t("cal.ics.importNote"))),
    [h("button", { class: "btn", onclick: () => d.close() }, t("cal.cancel")), h("button", { class: "btn primary", onclick: () => void go() }, t("cal.ics.importOk"))],
  );
}

const EVERY = [1, 2, 3, 6, 12, 24];

/** what a subscription's last read came to, in a line */
export function subStatus(c: Cal): string {
  if (c.error) return t("cal.sub.failed", { e: errText(c.error) });
  if (!c.fetched) return t("cal.sub.never");
  const at = toDate(c.fetched).toLocaleString(locale(), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  return t("cal.sub.fetched", { at, n: c.every });
}

/** a new subscription by address, or (with `edit`) its name and how often it is read */
export function subscribeDialog(st: CalState, color: string, edit?: Cal) {
  const url = h("input", { class: "inp", type: "url", value: edit?.url ?? "", placeholder: "https://…/calendar.ics", spellcheck: false, disabled: !!edit }) as HTMLInputElement;
  const name = h("input", { class: "inp", value: edit ? calName(edit.id, edit.name) : "", placeholder: t("cal.sub.namePh"), spellcheck: false }) as HTMLInputElement;
  const now = edit?.every ?? 6;
  const every = h("select", { class: "sel" }, ...[...new Set([...EVERY, now])].sort((a, b) => a - b).map((n) => h("option", { value: String(n) }, t("cal.sub.everyN", { n })))) as HTMLSelectElement;
  every.value = String(now);
  const err = h("p", { class: "as-note cal-err", hidden: true });
  const ok = async () => {
    const hours = Number(every.value) || 6;
    try {
      if (edit) {
        await cal.calendars(st.calendars.map((c) => (c.id === edit.id ? { ...c, name: name.value.trim() || c.name, every: hours } : c)));
      } else {
        let host = "";
        try {
          host = new URL(url.value.trim().replace(/^webcals?:\/\//i, "https://")).hostname;
        } catch {
          /* Rust says what is wrong with it */
        }
        await cal.subscribe(url.value.trim(), name.value.trim() || host || t("cal.sub.title"), color, hours);
        toast(t("cal.sub.added"));
      }
      d.close();
    } catch (e) {
      err.hidden = false;
      err.textContent = String(e).includes("web address") ? t("cal.sub.badUrl") : errText(e);
    }
  };
  url.addEventListener("keydown", (e) => e.key === "Enter" && void ok());
  name.addEventListener("keydown", (e) => e.key === "Enter" && void ok());
  const d = dialog(
    edit ? t("cal.sub.edit") : t("cal.sub.title"),
    h(
      "div",
      { class: "cal-form" },
      field(t("cal.sub.url"), url),
      field(t("cal.sub.name"), name),
      field(t("cal.sub.every"), every),
      edit ? h("p", { class: "as-note" }, subStatus(edit)) : h("p", { class: "as-note" }, t("cal.sub.note")),
      err,
    ),
    [h("button", { class: "btn", onclick: () => d.close() }, t("cal.cancel")), h("button", { class: "btn primary", onclick: () => void ok() }, edit ? t("cal.sub.save") : t("cal.sub.ok"))],
  );
  (edit ? name : url).focus();
}

const dayText = (b: Backup) => (b.day ? toDate(b.day).toLocaleDateString(locale(), { weekday: "short", day: "numeric", month: "long", year: "numeric" }) : t("cal.bk.before"));

/** the daily copies, newest first; one put back after a yes */
export async function backupsDialog() {
  let list: Backup[];
  try {
    list = await cal.backups();
  } catch (e) {
    return toast(errText(e), "error");
  }
  const restore = (b: Backup) => {
    const q = dialog(t("cal.bk.restore"), h("p", {}, t("cal.bk.restoreQ", { day: dayText(b), n: b.records })), [
      h("button", { class: "btn", onclick: () => q.close() }, t("cal.cancel")),
      h(
        "button",
        {
          class: "btn primary",
          onclick: async () => {
            q.close();
            d.close();
            try {
              const n = await cal.restoreBackup(b.name);
              toast(t("cal.bk.restored", { n }));
            } catch (e) {
              toast(errText(e), "error");
            }
          },
        },
        t("cal.bk.restoreOk"),
      ),
    ]);
  };
  const d = dialog(
    t("cal.bk.title"),
    h(
      "div",
      { class: "cal-bks" },
      list.length ? "" : h("p", { class: "as-note" }, t("cal.bk.none")),
      ...list.map((b) =>
        h("div", { class: "cal-bk" }, icon("history", 13), h("span", {}, dayText(b)), h("small", {}, t("cal.bk.records", { n: b.records })), h("button", { class: "btn", onclick: () => restore(b) }, t("cal.bk.restore"))),
      ),
      h("p", { class: "as-note" }, t("cal.bk.note")),
    ),
    [h("button", { class: "btn primary", onclick: () => d.close() }, t("cal.close"))],
  );
}

/** the settings' "Data" part: files in and out, the copies, starting with Windows */
export function dataSection(st: CalState): HTMLElement {
  const auto = h("input", { type: "checkbox", disabled: true }) as HTMLInputElement;
  void cal
    .autostart(null)
    .then((v) => {
      auto.checked = v;
      auto.disabled = false;
    })
    .catch(() => {});
  auto.addEventListener("change", () => {
    const want = auto.checked;
    auto.disabled = true;
    cal
      .autostart(want)
      .then((v) => (auto.checked = v))
      .catch((e) => {
        auto.checked = !want;
        toast(errText(e), "error");
      })
      .finally(() => (auto.disabled = false));
  });
  const exp = h("button", { class: "btn" }, icon("upload", 14), t("cal.ics.export")) as HTMLButtonElement;
  exp.addEventListener("click", () => exportMenu(st, exp));
  return h(
    "section",
    { class: "as-set-sec" },
    h("h3", {}, t("cal.set.data")),
    h(
      "div",
      { class: "cal-line cal-wrap" },
      h("button", { class: "btn", onclick: () => void importIcs(st) }, icon("download", 14), t("cal.ics.import")),
      exp,
      h("button", { class: "btn", onclick: () => void backupsDialog() }, icon("history", 14), t("cal.bk.open")),
    ),
    h("p", { class: "as-note" }, t("cal.set.dataNote")),
    h("label", { class: "cal-check" }, auto, t("cal.set.autostart")),
    h("p", { class: "as-note" }, t("cal.set.autostartNote")),
  );
}
