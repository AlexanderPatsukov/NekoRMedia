// Keyboard maps. Bindings use physical keys (KeyboardEvent.code), so shortcuts work in any layout
// (Ctrl+Z is still Ctrl+Z with the Russian layout active, where e.key would be "я").

export type Scheme = "resolve" | "premiere";

export type Cmd =
  | "play" | "shuttleFwd" | "shuttleBack" | "stop" | "stepBack" | "stepFwd" | "stepBackBig" | "stepFwdBig"
  | "prevEdit" | "nextEdit" | "home" | "end" | "markIn" | "markOut" | "clearInOut"
  | "toolSelect" | "toolTrim" | "toolBlade" | "toolRipple" | "toolRoll" | "toolSlip" | "toolSlide" | "toolRate"
  | "split" | "rippleStart" | "rippleEnd" | "lift" | "rippleDelete"
  | "undo" | "redo" | "copy" | "cut" | "paste" | "selectAll" | "deselect"
  | "save" | "saveAs" | "open" | "new" | "import" | "export"
  | "snap" | "linkedSel" | "zoomIn" | "zoomOut" | "zoomFit"
  | "ease" | "easeIn" | "easeOut" | "help" | "addText" | "addTransition"
  | "addMarker" | "prevMarker" | "nextMarker" | "freeze"
  | CalCmd;

/** the Calendar tab's commands */
export type CalCmd =
  | "calToday" | "calNew" | "calDay" | "calWeek" | "calMonth" | "calAgenda" | "calPrev" | "calNext" | "calUp" | "calDown"
  | "calOpen" | "calDone" | "calDelete" | "calSearch";
/** the video editor's commands (and the app's file ones) */
export type EditCmd = Exclude<Cmd, CalCmd>;

interface Bind {
  code: string;
  ctrl?: boolean;
  shift?: boolean;
  alt?: boolean;
}

const b = (spec: string): Bind => {
  const parts = spec.split("+");
  const key = parts.pop()!;
  return { code: key, ctrl: parts.includes("Ctrl"), shift: parts.includes("Shift"), alt: parts.includes("Alt") };
};

const COMMON: [Cmd, string][] = [
  ["play", "Space"],
  ["shuttleFwd", "KeyL"],
  ["shuttleBack", "KeyJ"],
  ["stop", "KeyK"],
  ["stepBack", "ArrowLeft"],
  ["stepFwd", "ArrowRight"],
  ["stepBackBig", "Shift+ArrowLeft"],
  ["stepFwdBig", "Shift+ArrowRight"],
  ["prevEdit", "ArrowUp"],
  ["nextEdit", "ArrowDown"],
  ["home", "Home"],
  ["end", "End"],
  ["markIn", "KeyI"],
  ["markOut", "KeyO"],
  ["undo", "Ctrl+KeyZ"],
  ["redo", "Ctrl+Shift+KeyZ"],
  ["redo", "Ctrl+KeyY"],
  ["copy", "Ctrl+KeyC"],
  ["cut", "Ctrl+KeyX"],
  ["paste", "Ctrl+KeyV"],
  ["selectAll", "Ctrl+KeyA"],
  ["deselect", "Escape"],
  ["save", "Ctrl+KeyS"],
  ["saveAs", "Ctrl+Shift+KeyS"],
  ["open", "Ctrl+KeyO"],
  ["new", "Ctrl+KeyN"],
  ["import", "Ctrl+KeyI"],
  ["export", "Ctrl+KeyM"],
  ["zoomIn", "Ctrl+Equal"],
  ["zoomOut", "Ctrl+Minus"],
  ["zoomIn", "Equal"],
  ["zoomOut", "Minus"],
  ["ease", "F9"],
  ["easeIn", "Shift+F9"],
  ["easeOut", "Ctrl+Shift+F9"],
  ["help", "F1"],
  ["addMarker", "KeyM"],
  ["prevMarker", "Shift+ArrowUp"],
  ["nextMarker", "Shift+ArrowDown"],
  ["freeze", "Shift+KeyF"],
];

/** The Calendar's own keys: they work only on its tab, where Ctrl+Z / Ctrl+Y come from the common ones. */
const CALENDAR: [CalCmd, string][] = [
  ["calToday", "KeyT"],
  ["calNew", "KeyN"],
  ["calDay", "KeyD"],
  ["calWeek", "KeyW"],
  ["calMonth", "KeyM"],
  ["calAgenda", "KeyA"],
  ["calPrev", "ArrowLeft"],
  ["calNext", "ArrowRight"],
  ["calUp", "ArrowUp"],
  ["calDown", "ArrowDown"],
  ["calOpen", "Enter"],
  ["calDone", "Space"],
  ["calDelete", "Delete"],
  ["calSearch", "Slash"],
];
/** The commands of the Calendar's tab: its keys can be the same as the editor's, they never meet. */
const CAL_CMDS = new Set<Cmd>(CALENDAR.map(([c]) => c));
export const isCalCmd = (c: Cmd): c is CalCmd => CAL_CMDS.has(c);
const sameTab = (a: Cmd, b: Cmd) => CAL_CMDS.has(a) === CAL_CMDS.has(b);

const SCHEMES: Record<Scheme, [Cmd, string][]> = {
  resolve: [
    ["toolSelect", "KeyA"],
    ["toolTrim", "KeyT"],
    ["toolBlade", "KeyB"],
    ["split", "Ctrl+KeyB"],
    ["split", "Ctrl+Backslash"],
    ["rippleStart", "Ctrl+Shift+BracketLeft"],
    ["rippleEnd", "Ctrl+Shift+BracketRight"],
    ["lift", "Backspace"],
    ["rippleDelete", "Delete"],
    ["rippleDelete", "Shift+Backspace"],
    ["clearInOut", "Alt+KeyX"],
    ["snap", "KeyN"],
    ["linkedSel", "Ctrl+Shift+KeyL"],
    ["zoomFit", "Shift+KeyZ"],
    ["addTransition", "Ctrl+KeyT"],
    ["addText", "Ctrl+Alt+KeyT"],
  ],
  premiere: [
    ["toolSelect", "KeyV"],
    ["toolBlade", "KeyC"],
    ["toolRipple", "KeyB"],
    ["toolRoll", "KeyN"],
    ["toolSlip", "KeyY"],
    ["toolSlide", "KeyU"],
    ["toolRate", "KeyR"],
    ["split", "Ctrl+KeyK"],
    ["rippleStart", "KeyQ"],
    ["rippleEnd", "KeyW"],
    ["lift", "Delete"],
    ["lift", "Backspace"],
    ["rippleDelete", "Shift+Delete"],
    ["rippleDelete", "Shift+Backspace"],
    ["clearInOut", "Ctrl+Shift+KeyX"],
    ["snap", "KeyS"],
    ["zoomFit", "Backslash"],
    ["addTransition", "Ctrl+KeyD"],
    ["addText", "KeyT"],
  ],
};

function load(): Scheme {
  try {
    const v = localStorage.getItem("nv.keymap");
    if (v === "resolve" || v === "premiere") return v;
  } catch {}
  return "resolve";
}
let scheme: Scheme = load();
export const getScheme = () => scheme;
export function setScheme(s: Scheme) {
  scheme = s;
  try {
    localStorage.setItem("nv.keymap", s);
  } catch {}
}

// ------------------------------------------------------------ custom bindings (on top of either scheme)

type Custom = Partial<Record<Cmd, string[]>>;
function loadCustom(): Custom {
  try {
    return JSON.parse(localStorage.getItem("nv.keys.custom") ?? "{}") as Custom;
  } catch {
    return {};
  }
}
let custom: Custom = loadCustom();
function saveCustom() {
  try {
    localStorage.setItem("nv.keys.custom", JSON.stringify(custom));
  } catch {}
}
export const isCustom = (cmd: Cmd) => custom[cmd] !== undefined;
/** Replaces a command's keys (an empty list leaves it unbound). */
export function setBinding(cmd: Cmd, specs: string[]) {
  custom[cmd] = specs;
  saveCustom();
}
export function resetBinding(cmd: Cmd) {
  delete custom[cmd];
  saveCustom();
}
export function resetAllBindings() {
  custom = {};
  saveCustom();
}
const KEY_CODES: Record<string, string> = {
  BracketLeft: "[", BracketRight: "]", Equal: "=", Minus: "-", NumpadAdd: "+", NumpadSubtract: "-", NumpadDecimal: ".", Space: " ",
  Slash: "/", Period: ".", Comma: ",", Backquote: "`", Semicolon: ";", Quote: "'", Backslash: "\\",
};
/**
 * The key pressed as a lower-case name by where it sits ("z" for the key marked Z / Я, "1" for the 1 key even with Shift),
 * so single-key shortcuts work in any layout; other keys by name ("escape", "enter", "arrowup", "delete").
 */
export function keyName(e: KeyboardEvent): string {
  if (/^Key[A-Z]$/.test(e.code)) return e.code.slice(3).toLowerCase();
  if (/^Digit\d$/.test(e.code)) return e.code.slice(5);
  return KEY_CODES[e.code] ?? e.key.toLowerCase();
}
/** A digit, point or minus typed into a number (by the character, or by the key's place in another layout). */
export function numberChar(e: KeyboardEvent): string {
  if (/^[0-9.\-]$/.test(e.key)) return e.key;
  if (e.key === ",") return ".";
  const k = keyName(e);
  return /^[0-9.\-]$/.test(k) ? k : "";
}

/** "Ctrl+Shift+KeyK" for a key event, or null for a bare modifier. */
export function specOf(e: KeyboardEvent): string | null {
  if (/^(Control|Shift|Alt|Meta|OS)(Left|Right)?$/.test(e.code) || !e.code) return null;
  return [(e.ctrlKey || e.metaKey) && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", e.code].filter(Boolean).join("+");
}
/** Specs bound to a command right now. */
export function specsOf(cmd: Cmd): string[] {
  return table()
    .filter(([c]) => c === cmd)
    .map(([, bd]) => [bd.ctrl && "Ctrl", bd.alt && "Alt", bd.shift && "Shift", bd.code].filter(Boolean).join("+"));
}
/** The command a spec would trigger now (other than `except`; with it, only commands of the same tab). */
export function commandFor(spec: string, except?: Cmd): Cmd | null {
  const want = b(spec);
  for (const [cmd, bd] of table()) {
    if (cmd === except || (except && !sameTab(cmd, except))) continue;
    if (bd.code === want.code && !!bd.ctrl === !!want.ctrl && !!bd.shift === !!want.shift && !!bd.alt === !!want.alt) return cmd;
  }
  return null;
}
export function specLabel(spec: string): string {
  const bd = b(spec);
  const key = PRETTY[bd.code] ?? bd.code.replace(/^Key|^Digit/, "");
  return [bd.ctrl && "Ctrl", bd.alt && "Alt", bd.shift && "Shift", key].filter(Boolean).join("+");
}

function table(): [Cmd, Bind][] {
  const base = [...SCHEMES[scheme], ...COMMON, ...CALENDAR].filter(([c]) => custom[c] === undefined);
  const mine = (Object.entries(custom) as [Cmd, string[]][]).flatMap(([c, specs]) => specs.map((sp) => [c, sp] as [Cmd, string]));
  // custom bindings come first, so they win over a default that uses the same keys
  return [...mine, ...base].map(([c, s]) => [c, b(s)]);
}

/** Command for a key event, or null. Scheme-specific bindings win over common ones. The Calendar's are left out. */
export function match(e: KeyboardEvent): EditCmd | null {
  return matchIn(e, (c) => !CAL_CMDS.has(c)) as EditCmd | null;
}

/** On the Calendar's tab: its own commands, and undo / redo. */
export function matchCalendar(e: KeyboardEvent): Cmd | null {
  return matchIn(e, (c) => CAL_CMDS.has(c) || c === "undo" || c === "redo");
}

function matchIn(e: KeyboardEvent, want: (c: Cmd) => boolean): Cmd | null {
  const ctrl = e.ctrlKey || e.metaKey;
  for (const [cmd, bind] of table()) {
    if (!want(cmd)) continue;
    if (bind.code !== e.code) continue;
    if (!!bind.ctrl !== ctrl || !!bind.shift !== e.shiftKey || !!bind.alt !== e.altKey) continue;
    return cmd;
  }
  return null;
}

const PRETTY: Record<string, string> = {
  Space: "Space", ArrowLeft: "←", ArrowRight: "→", ArrowUp: "↑", ArrowDown: "↓", Equal: "=", Minus: "−",
  Backslash: "\\", BracketLeft: "[", BracketRight: "]", Backspace: "Backspace", Delete: "Del", Escape: "Esc",
  Slash: "/", Enter: "Enter",
};

export function keyLabel(cmd: Cmd): string {
  const hit = table().find(([c]) => c === cmd);
  if (!hit) return "";
  const bd = hit[1];
  const key = PRETTY[bd.code] ?? bd.code.replace(/^Key|^Digit/, "");
  return [bd.ctrl && "Ctrl", bd.alt && "Alt", bd.shift && "Shift", key].filter(Boolean).join("+");
}

export function allBindings(): { cmd: Cmd; keys: string[] }[] {
  const out = new Map<Cmd, string[]>();
  // unbound commands are listed too, so they can be given keys
  for (const cmd of Object.keys(CMD_INFO) as Cmd[]) out.set(cmd, []);
  for (const [cmd, bd] of table()) {
    const key = PRETTY[bd.code] ?? bd.code.replace(/^Key|^Digit/, "");
    const label = [bd.ctrl && "Ctrl", bd.alt && "Alt", bd.shift && "Shift", key].filter(Boolean).join("+");
    if (!out.has(cmd)) out.set(cmd, []);
    out.get(cmd)!.push(label);
  }
  return [...out].map(([cmd, keys]) => ({ cmd, keys }));
}

export type CmdGroup = "playback" | "tools" | "edit" | "file" | "view" | "calendar";

/** Group and English / Russian description of every command, for the shortcuts reference. */
export const CMD_INFO: Record<Cmd, [CmdGroup, string, string]> = {
  play: ["playback", "Play / pause", "Воспроизведение / пауза"],
  shuttleFwd: ["playback", "Shuttle forward (press again to speed up)", "Вперёд (повтор — быстрее)"],
  shuttleBack: ["playback", "Shuttle back (press again to speed up)", "Назад (повтор — быстрее)"],
  stop: ["playback", "Stop", "Стоп"],
  stepBack: ["playback", "Previous frame", "Кадр назад"],
  stepFwd: ["playback", "Next frame", "Кадр вперёд"],
  stepBackBig: ["playback", "Jump back", "Прыжок назад"],
  stepFwdBig: ["playback", "Jump forward", "Прыжок вперёд"],
  prevEdit: ["playback", "Previous edit point", "Предыдущая склейка"],
  nextEdit: ["playback", "Next edit point", "Следующая склейка"],
  home: ["playback", "Go to start", "В начало"],
  end: ["playback", "Go to end", "В конец"],
  markIn: ["playback", "Mark in", "Точка входа"],
  markOut: ["playback", "Mark out", "Точка выхода"],
  clearInOut: ["playback", "Clear in and out", "Сбросить вход и выход"],
  addMarker: ["playback", "Add marker (chapter) at playhead", "Маркер (глава) на плейхеде"],
  prevMarker: ["playback", "Previous marker", "Предыдущий маркер"],
  nextMarker: ["playback", "Next marker", "Следующий маркер"],
  toolSelect: ["tools", "Selection tool", "Выделение"],
  toolTrim: ["tools", "Trim edit tool", "Подрезка"],
  toolBlade: ["tools", "Blade tool", "Лезвие"],
  toolRipple: ["tools", "Ripple edit tool", "Ripple (со сдвигом)"],
  toolRoll: ["tools", "Roll edit tool", "Roll (смещение склейки)"],
  toolSlip: ["tools", "Slip tool", "Slip (сдвиг содержимого)"],
  toolSlide: ["tools", "Slide tool", "Slide (сдвиг клипа)"],
  toolRate: ["tools", "Rate stretch tool", "Растяжение скорости"],
  split: ["edit", "Split at playhead", "Разрезать на плейхеде"],
  rippleStart: ["edit", "Ripple trim start to playhead", "Подрезать начало до плейхеда со сдвигом"],
  rippleEnd: ["edit", "Ripple trim end to playhead", "Подрезать конец до плейхеда со сдвигом"],
  lift: ["edit", "Delete (leave gap)", "Удалить (оставить пустоту)"],
  rippleDelete: ["edit", "Ripple delete", "Удалить со сдвигом"],
  undo: ["edit", "Undo", "Отменить"],
  redo: ["edit", "Redo", "Повторить"],
  copy: ["edit", "Copy", "Копировать"],
  cut: ["edit", "Cut", "Вырезать"],
  paste: ["edit", "Paste (clips, or files and images from the clipboard)", "Вставить (клипы, файлы и картинки из буфера)"],
  selectAll: ["edit", "Select all", "Выделить всё"],
  deselect: ["edit", "Deselect", "Снять выделение"],
  freeze: ["edit", "Freeze frame at playhead (2 s)", "Стоп-кадр на плейхеде (2 с)"],
  addText: ["edit", "New text at playhead", "Текст на плейхеде"],
  addTransition: ["edit", "Add default transition at the nearest cut", "Переход на ближайшей склейке"],
  ease: ["edit", "Easy ease on selected keyframes", "Плавность у выбранных ключей"],
  easeIn: ["edit", "Ease in", "Плавный вход"],
  easeOut: ["edit", "Ease out", "Плавный выход"],
  save: ["file", "Save", "Сохранить"],
  saveAs: ["file", "Save as", "Сохранить как"],
  open: ["file", "Open", "Открыть"],
  new: ["file", "New project", "Новый проект"],
  import: ["file", "Import (linked by path)", "Импорт (ссылкой на файл)"],
  export: ["file", "Export", "Экспорт"],
  snap: ["view", "Snapping", "Привязка"],
  linkedSel: ["view", "Linked selection", "Связанное выделение"],
  zoomIn: ["view", "Zoom timeline in", "Приблизить таймлайн"],
  zoomOut: ["view", "Zoom timeline out", "Отдалить таймлайн"],
  zoomFit: ["view", "Zoom to sequence", "Весь таймлайн"],
  help: ["view", "Keyboard shortcuts", "Горячие клавиши"],
  calToday: ["calendar", "Go to today", "К сегодняшнему дню"],
  calNew: ["calendar", "New record (the quick add box)", "Новая запись (поле быстрого добавления)"],
  calDay: ["calendar", "Day view", "Вид «День»"],
  calWeek: ["calendar", "Week view", "Вид «Неделя»"],
  calMonth: ["calendar", "Month view", "Вид «Месяц»"],
  calAgenda: ["calendar", "What's next (the list)", "Список «Что дальше»"],
  calPrev: ["calendar", "Back a day, week or month", "Назад на день, неделю или месяц"],
  calNext: ["calendar", "Forward a day, week or month", "Вперёд на день, неделю или месяц"],
  calUp: ["calendar", "Previous record", "Предыдущая запись"],
  calDown: ["calendar", "Next record", "Следующая запись"],
  calOpen: ["calendar", "Open the record", "Открыть запись"],
  calDone: ["calendar", "Mark the task done", "Отметить задачу сделанной"],
  calDelete: ["calendar", "Delete the record", "Удалить запись"],
  calSearch: ["calendar", "Search", "Поиск"],
};
