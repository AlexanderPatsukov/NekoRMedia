// Skydive mode's instant commands: short requests done at once, without the model ("листай вниз", "ещё", "следующая
// вкладка", "нажми enter", "кликни", "громче", "открой Telegram"). A request that is the whole command and nothing
// more; anything else goes to the model as before. They go through the same rules as the model's steps.
// "убери заметки", "очисти экран", "спрячь" take the Assistant's pointer and notes off the screen.

export type Instant =
  | { kind: "scroll"; dy: number }
  | { kind: "click" | "double" | "right" }
  | { kind: "key"; keys: string }
  | { kind: "type"; text: string }
  | { kind: "open"; name: string }
  | { kind: "volume"; level?: number; delta?: number; mute?: boolean }
  | { kind: "clear" };

/** a scroll is "again" for this long */
const AGAIN_MS = 15_000;
let lastScroll: { dy: number; at: number } | null = null;
/** an instant scroll was done (for "ещё") */
export function scrolled(dy: number) {
  lastScroll = { dy, at: Date.now() };
}

const KEY_NAMES: Record<string, string> = {
  энтер: "Enter", ввод: "Enter", enter: "Enter", return: "Enter",
  пробел: "Space", space: "Space",
  эскейп: "Escape", escape: "Escape", esc: "Escape", эск: "Escape",
  таб: "Tab", tab: "Tab",
  бэкспейс: "Backspace", backspace: "Backspace",
  делит: "Delete", delete: "Delete", del: "Delete",
  вверх: "Up", up: "Up", вниз: "Down", down: "Down", влево: "Left", left: "Left", вправо: "Right", right: "Right",
  home: "Home", хоум: "Home", end: "End", энд: "End",
  pageup: "PageUp", pagedown: "PageDown",
  ctrl: "Ctrl", control: "Ctrl", контрол: "Ctrl", контр: "Ctrl", ктрл: "Ctrl",
  shift: "Shift", шифт: "Shift",
  alt: "Alt", альт: "Alt",
  win: "Win", вин: "Win",
};
const MODS = new Set(["Ctrl", "Shift", "Alt", "Win"]);

/** "ctrl+t", "контрол шифт т", "энтер": keys as parse_keys spells them; null when it is not keys alone */
export function keysOf(s: string): string | null {
  const parts = s
    .toLowerCase()
    .replace(/\s*\+\s*/g, "+")
    .split(/[\s+]+/)
    .filter(Boolean);
  if (!parts.length || parts.length > 4) return null;
  const out: string[] = [];
  for (const p of parts) {
    const named = KEY_NAMES[p];
    if (named) out.push(named);
    else if (/^f([1-9]|1[0-2])$/.test(p)) out.push(p.toUpperCase());
    // one Latin letter or digit, after a modifier only ("ctrl+t", not a word)
    else if (/^[a-z0-9]$/.test(p) && out.length && MODS.has(out[out.length - 1])) out.push(p.toUpperCase());
    else return null;
  }
  // modifiers alone, or a modifier in the middle of plain keys, are not a press
  const last = out[out.length - 1];
  if (MODS.has(last)) return null;
  if (out.slice(0, -1).some((k) => !MODS.has(k))) return null;
  return out.join("+");
}

/** The request as an instant command, or null for the model. `raw` keeps the person's case for typed text. */
export function instantOf(raw: string): Instant | null {
  const s = raw
    .trim()
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[.!?,…]+$/g, "")
    .replace(/^(пожалуйста|плиз|please)\s+|\s+(пожалуйста|плиз|please)$/g, "")
    .replace(/[\s.!?,…]+$/g, "")
    .trim();
  if (!s || s.length > 80) return null;
  let m: RegExpExecArray | null;

  // scrolling: "листай вниз", "прокрути вверх 3", "немного вниз", "scroll down"
  const scroll = (dir: string | undefined, amt: string | undefined): Instant => {
    const n = !amt ? 5 : /^\d+$/.test(amt) ? Math.min(30, Math.max(1, Number(amt))) : 2;
    return { kind: "scroll", dy: /вверх|выше|up/.test(dir ?? "") ? -n : n };
  };
  m = /^(?:(?:про|по)?листай|листни|пролистни|(?:про)?крути|скроль|скролл|скрольни|scroll)(?:\s+(вниз|вверх|ниже|выше|down|up))?(?:\s+(немного|чуть|чуть-чуть|a bit|a little|\d{1,2}))?$/.exec(s);
  if (m) return scroll(m[1], m[2]);
  m = /^(?:(немного|чуть|чуть-чуть)\s+)?(ниже|выше)$/.exec(s);
  if (m) return scroll(m[2], m[1]);
  // "ещё", "ещё немного", "again", "a little more": the last scroll again (or half of it), shortly after
  m = /^(?:еще|ещe|дальше|again|more)(\s+(?:немного|чуть|чуть-чуть|a bit|a little))?$|^(a little more)$/.exec(s);
  if (m && lastScroll && Date.now() - lastScroll.at < AGAIN_MS) {
    const half = !!(m[1] || m[2]);
    const dy = half ? Math.sign(lastScroll.dy) * Math.max(1, Math.round(Math.abs(lastScroll.dy) / 2)) : lastScroll.dy;
    return { kind: "scroll", dy };
  }

  // the Assistant's notes and pointer off the screen (it changes nothing on the computer)
  const NOTES = "(?:заметки|подсказки|пометки|метки|отметки|надписи|подписи)";
  const clearRu = new RegExp(`^(?:(?:убери|сотри|удали|скрой|спрячь|очисти)(?:\\s+все)?\\s+(?:${NOTES}(?:\\s+со?\\s+экрана)?|со?\\s+экрана)|(?:очисти|почисти)\\s+экран|(?:спрячь|скрой)(?:\\s+все)?)$`);
  if (clearRu.test(s) || /^(?:clear|hide)(?:\s+(?:the|all|my))?\s+(?:notes|labels|screen)$/.test(s)) return { kind: "clear" };

  // the mouse where the pointer is
  if (/^(?:кликни|клик|кликай|тыкни|тапни|click)(?:\s+(?:сюда|тут|здесь|here))?$|^нажми\s+(?:сюда|тут|здесь)$/.test(s)) return { kind: "click" };
  if (/^(?:двойной клик|дабл ?клик|кликни дважды|двойным кликом|double ?click)(?:\s+(?:сюда|тут|здесь|here))?$/.test(s)) return { kind: "double" };
  if (/^(?:правый клик|правой кнопкой|кликни правой(?: кнопкой)?|right ?click)(?:\s+(?:сюда|тут|здесь|here))?$/.test(s)) return { kind: "right" };

  // tabs and pages, in the program in front
  if (/^(?:следующая вкладка|вкладка вперед|next tab)$/.test(s)) return { kind: "key", keys: "Ctrl+Tab" };
  if (/^(?:предыдущая вкладка|прошлая вкладка|вкладка назад|previous tab|prev tab)$/.test(s)) return { kind: "key", keys: "Ctrl+Shift+Tab" };
  if (/^(?:новая вкладка|открой новую вкладку|new tab)$/.test(s)) return { kind: "key", keys: "Ctrl+T" };
  if (/^(?:назад|go back|back)$/.test(s)) return { kind: "key", keys: "Alt+Left" };
  if (/^(?:вперед|go forward|forward)$/.test(s)) return { kind: "key", keys: "Alt+Right" };
  if (/^(?:обнови|перезагрузи|обнови страницу|перезагрузи страницу|refresh|reload)$/.test(s)) return { kind: "key", keys: "F5" };
  if (/^(?:в начало|наверх|в самый верх|to the top)$/.test(s)) return { kind: "key", keys: "Home" };
  if (/^(?:в конец|вниз до конца|в самый низ|to the bottom)$/.test(s)) return { kind: "key", keys: "End" };
  // "нажми enter", "жми ctrl+t", "press escape"
  m = /^(?:нажми|жми|нажать|press)\s+(.+)$/.exec(s);
  if (m) {
    const keys = keysOf(m[1]);
    if (keys) return { kind: "key", keys };
  }

  // typing: only words in quotes ("напиши «привет»"): "напиши маме, что…" is a task for the model
  m = /^\s*(?:напиши|напечатай|введи|впиши|type)\s+["«“'](.+)["»”']\s*[.!]?\s*$/i.exec(raw.trim());
  if (m && m[1].trim()) return { kind: "type", text: m[1] };

  // the sound
  if (/^(?:громче|погромче|сделай громче|louder|volume up)$/.test(s)) return { kind: "volume", delta: 10 };
  if (/^(?:тише|потише|сделай тише|quieter|volume down)$/.test(s)) return { kind: "volume", delta: -10 };
  if (/^(?:без звука|выключи звук|замьють|заглуши звук|mute)$/.test(s)) return { kind: "volume", mute: true };
  if (/^(?:включи звук|верни звук|unmute)$/.test(s)) return { kind: "volume", mute: false };
  m = /^(?:громкость|звук|volume)(?: на)?\s+(\d{1,3})(?:\s*%|\s*процент\w*)?$/.exec(s);
  if (m) return { kind: "volume", level: Math.min(100, Number(m[1])) };

  // a program by its name: "открой Telegram", "запусти steam" (a few words, not a file, folder, site or task)
  m = /^(?:открой|запусти|open|launch)\s+(.{2,40})$/.exec(s);
  if (m && m[1].split(/\s+/).length <= 3 && !/файл|папк|сайт|страниц|вкладк|ссылк|видео|трек|песн|музык|фильм|документ|почт|письм|\.|\/|:|http|www|file|folder|site|page|video|song|music/.test(m[1])) {
    const name = raw.trim().replace(/[.!?,…]+$/g, "").split(/\s+/).slice(1).join(" ");
    return { kind: "open", name };
  }
  return null;
}
