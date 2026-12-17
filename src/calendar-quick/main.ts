// The quick-add window (calendar-quick.html; Rust makes it in src-tauri/src/calendar/quick.rs and shows it on the
// hotkey or the tray's "Add"). One box over every window: Enter saves what the chips show and gives the focus back
// to the window that had it, Esc closes the same way, a click elsewhere just hides it. "Ask the Assistant" hands
// the phrase to the main window.
import "@fontsource-variable/inter";
import "../styles.css";
import "./quick.css";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow, LogicalSize } from "@tauri-apps/api/window";
import { cal, type Cal } from "../calendar/api";
import { quickBox } from "../calendar/quick";
import { getLang, setLang, t } from "../i18n";
import { h } from "../ui";

const win = getCurrentWindow();
const WIDTH = 620;
let cals: Cal[] = [];
let open = true;

const err = h("span", { class: "cq-err" });
const hint = h("span", {});
const box = quickBox({
  calendars: () => cals,
  saved: () => close(true),
  ask: (text) => {
    open = false;
    box.clear();
    void cal.quickAsk(text).catch((e) => (err.textContent = String(e)));
  },
  escape: () => close(true),
  error: (m) => (err.textContent = m),
});
const panel = h("div", { class: "cqw" }, box.el, h("div", { class: "cq-foot" }, err, h("span", { class: "grow" }), hint));
document.getElementById("cq")!.append(panel);

/** the words in the app's language, which the main window may have changed since */
function words() {
  try {
    const l = localStorage.getItem("nv.lang");
    if ((l === "ru" || l === "en") && l !== getLang()) setLang(l);
  } catch {}
  box.input.placeholder = t("cal.q.ph");
  hint.textContent = t("cal.q.hint");
}

function ready() {
  open = true;
  err.textContent = "";
  words();
  void cal
    .state()
    .then((s) => (cals = s.calendars))
    .catch(() => {});
  box.clear();
  box.input.focus();
}

function close(back: boolean) {
  if (!open) return;
  open = false;
  box.clear();
  void cal.quickClose(back).catch(() => {});
}

// the window is as tall as what it shows (chips can take a second line)
new ResizeObserver(() => {
  const hgt = Math.ceil(document.getElementById("cq")!.getBoundingClientRect().height);
  if (hgt > 0) void win.setSize(new LogicalSize(WIDTH, hgt)).catch(() => {});
}).observe(panel);

// a click into another window hides the box; a date or calendar list being picked opens a popup of its own
void win.onFocusChanged(({ payload: focused }) => {
  if (focused || !open) return;
  if (document.activeElement?.matches("input[type=date], input[type=datetime-local], select")) return;
  close(false);
});
void listen("calendar-quick-open", ready);
ready();
