// What a neural network sees of the window and does in it, as a person would: the controls on screen with a number
// each, a click, a value typed or picked, a key pressed, a drag. Whatever has no tool of its own is reached this way,
// so nothing in the program is out of reach.
import { pressable } from "../ui";

const ids = new WeakMap<Element, number>();
const byId = new Map<number, WeakRef<Element>>();
let next = 1;
function idOf(el: Element): number {
  let i = ids.get(el);
  if (!i) {
    i = next++;
    ids.set(el, i);
    byId.set(i, new WeakRef(el));
  }
  return i;
}
export function elementOf(id: number): HTMLElement {
  const el = byId.get(id)?.deref();
  if (!el || !el.isConnected) throw new Error(`no control #${id} on screen now: list the controls again (ui_list)`);
  return el as HTMLElement;
}

const CONTROLS = "button, a[href], input, select, textarea, [contenteditable='true'], [contenteditable=''], [role=button], [role=menuitem], [role=tab], [role=checkbox], [role=switch], [role=slider], [role=option], [role=treeitem], [role=listitem], summary, canvas";

export function visible(el: Element): boolean {
  if (!(el instanceof HTMLElement || el instanceof SVGElement)) return false;
  if ((el as HTMLElement).closest("[hidden], [inert]")) return false;
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return false;
  if (r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) return false;
  const cs = getComputedStyle(el);
  return cs.visibility !== "hidden" && cs.display !== "none" && +cs.opacity > 0.02;
}

const clean = (s: string | null | undefined, n = 80) => (s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
export function labelOf(el: HTMLElement): string {
  const own = el.getAttribute("aria-label") || el.getAttribute("title");
  if (own) return clean(own);
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    const lab = el.labels?.[0] ?? el.closest("label");
    const t = lab ? clean(lab.textContent) : "";
    return t || clean(el.placeholder) || clean(el.name);
  }
  if (el instanceof HTMLSelectElement) {
    const lab = el.labels?.[0] ?? el.closest("label");
    return lab ? clean(lab.textContent) : clean(el.title);
  }
  const t = clean(el.textContent);
  if (t) return t;
  // an icon button without words: its icon's name
  const svg = el.querySelector("svg[data-icon]");
  return svg ? `[${svg.getAttribute("data-icon")}]` : "";
}
function roleOf(el: HTMLElement): string {
  const r = el.getAttribute("role");
  if (r) return r;
  if (el instanceof HTMLInputElement) return el.type === "checkbox" || el.type === "radio" || el.type === "range" ? el.type : `input:${el.type}`;
  if (el.isContentEditable) return "text-area";
  if (el instanceof HTMLCanvasElement) return "canvas";
  const t = el.tagName.toLowerCase();
  return t === "a" ? "link" : t === "button" || t === "select" || t === "textarea" ? t : "clickable";
}
function stateOf(el: HTMLElement): string[] {
  const out: string[] = [];
  if ((el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true") out.push("disabled");
  if (el instanceof HTMLInputElement) {
    if (el.type === "checkbox" || el.type === "radio") out.push(el.checked ? "checked" : "unchecked");
    else if (el.type === "password") out.push(el.value ? "filled, hidden" : "empty");
    else if (el.type !== "file") out.push(`value=${JSON.stringify(clean(el.value, 60))}`);
    if (el.type === "range" || el.type === "number") out.push(`min=${el.min || "-"} max=${el.max || "-"}`);
  } else if (el instanceof HTMLTextAreaElement) out.push(`value=${JSON.stringify(clean(el.value, 60))}`);
  else if (el instanceof HTMLSelectElement) out.push(`value=${JSON.stringify(el.value)}`, `options=${JSON.stringify([...el.options].slice(0, 40).map((o) => o.value === o.text ? o.text : `${o.value}:${clean(o.text, 30)}`))}`);
  else if (el instanceof HTMLCanvasElement) {
    const r = el.getBoundingClientRect();
    out.push(`size=${Math.round(r.width)}x${Math.round(r.height)}`);
  }
  const pressed = el.getAttribute("aria-pressed") ?? el.getAttribute("aria-checked") ?? el.getAttribute("aria-selected");
  if (pressed === "true") out.push("on");
  else if (el.classList.contains("on") || el.classList.contains("active")) out.push("on");
  if (el.getAttribute("aria-haspopup")) out.push("opens-menu");
  return out;
}
/** where the control sits: an open dialog's title, a menu, or the nearest named group */
function placeOf(el: HTMLElement): string {
  const dlg = el.closest("dialog");
  if (dlg) {
    const name = clean(dlg.querySelector("h2")?.textContent || dlg.getAttribute("aria-label"), 40);
    return name ? `dialog "${name}"` : "dialog";
  }
  if (el.closest(".menu, [role=menu]")) return "menu";
  const grp = el.closest(".rb-grp");
  if (grp) return `ribbon "${clean(grp.querySelector(".rb-gcap")?.textContent, 30)}"`;
  const named = el.parentElement?.closest("[aria-label], section, header, nav");
  const n = named?.getAttribute("aria-label") || (named?.querySelector(":scope > header, :scope > .panel-h")?.textContent ?? "");
  return clean(n, 30);
}

export interface Control {
  id: number;
  role: string;
  label: string;
  state: string[];
  place: string;
}
/** the controls on screen now: an open dialog or menu first (what the user would deal with first) */
/** what only the person may use: the AI control settings (an AI app giving itself more rights) and the button to them */
const OWN = ".mcp-own";
const ownMsg = "that is the person's own setting for AI apps: an AI app cannot open or change it (it may close them: their Close button, or Escape)";
/** …but it may close them: their close buttons and Escape */
const CLOSE = ".mcp-close";
const openOwn = () => (blockedBy(document.body)?.matches(OWN) ? blockedBy(document.body) : null);
const ownOpenMsg = "the person's settings for AI apps are open over the app: close them first (their Close button in ui_list, or Escape)";

/** keys and typing go where the focus is: never into the AI control settings */
function notOwn(target: Element) {
  if (target.closest(OWN) || openOwn()) throw new Error(ownMsg);
}
/** the modal dialog that covers `el`/** the modal dialog that covers `el` (a person cannot press, type into or drag it while the dialog is open), or null */
export function blockedBy(el: Element): HTMLDialogElement | null {
  const modals = [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")].filter((d) => d.matches(":modal") && !d.classList.contains("mcp-ask"));
  const top = modals[modals.length - 1];
  if (!top || top.contains(el) || el.closest(":popover-open")) return null;
  return top;
}
/** throws when a modal dialog is over the control: the AI answers the dialog first, as a person would have to */
export function reachable(el: HTMLElement): HTMLElement {
  if (el.closest(OWN) && !el.matches(CLOSE)) throw new Error(ownMsg);
  const d = blockedBy(el);
  if (d?.matches(OWN)) throw new Error(ownOpenMsg);
  if (d) {
    const title = d.querySelector("h2, h3")?.textContent?.trim();
    throw new Error(`the dialog${title ? ` "${title}"` : ""} is open over that control: answer or close it first (ui_list shows its buttons)`);
  }
  return el;
}

export function listControls(query = "", limit = 250): { list: Control[]; more: number } {
  const all = [...document.querySelectorAll<HTMLElement>(CONTROLS)];
  // what h() gave a handler to but is not a button or a field (a tab, a card, a swatch)
  for (const el of document.querySelectorAll<HTMLElement>("div, span, li, label, td, svg, img")) if (pressable.has(el) && !el.closest(CONTROLS)) all.push(el);
  const modal = [...document.querySelectorAll<HTMLElement>("dialog[open], .menu, [role=menu]")].filter(visible);
  // behind a modal dialog nothing can be pressed by a person, so it is not listed either
  let els = all.filter((el) => visible(el) && !el.closest(".mcp-ask") && (!el.closest(OWN) || el.matches(CLOSE)) && !blockedBy(el));
  if (modal.length) {
    const top = modal[modal.length - 1];
    const inTop = els.filter((el) => top.contains(el));
    if (inTop.length) els = [...inTop, ...els.filter((el) => !top.contains(el))];
  }
  const q = query.trim().toLowerCase();
  const list: Control[] = [];
  let more = 0;
  for (const el of els) {
    const c = { id: idOf(el), role: roleOf(el), label: labelOf(el), state: stateOf(el), place: placeOf(el) };
    if (q && !`${c.label} ${c.role} ${c.place}`.toLowerCase().includes(q)) continue;
    if (list.length >= limit) {
      more++;
      continue;
    }
    list.push(c);
  }
  return { list, more };
}
export function controlsText(r: { list: Control[]; more: number }): string {
  const lines = r.list.map((c) => `#${c.id} ${c.role} ${JSON.stringify(c.label)}${c.state.length ? ` (${c.state.join(", ")})` : ""}${c.place ? ` in ${c.place}` : ""}`);
  if (r.more) lines.push(`… and ${r.more} more: narrow it with query`);
  return lines.join("\n") || "nothing on screen matches";
}

// ------------------------------------------------------------------ acting
function point(el: HTMLElement, x?: number, y?: number) {
  el.scrollIntoView({ block: "nearest", inline: "nearest" });
  const r = el.getBoundingClientRect();
  return { clientX: r.left + (x ?? r.width / 2), clientY: r.top + (y ?? r.height / 2) };
}
function mouse(el: Element, type: string, at: { clientX: number; clientY: number }, extra: MouseEventInit = {}) {
  const init: MouseEventInit = { bubbles: true, cancelable: true, composed: true, view: window, ...at, ...extra };
  // a mouse with a button down reports half pressure (0.5), as Chromium does: brushes that follow pressure draw as for a person
  if (type.startsWith("pointer")) el.dispatchEvent(new PointerEvent(type, { ...init, pointerId: 1, pointerType: "mouse", isPrimary: true, pressure: init.buttons ? 0.5 : 0 }));
  else el.dispatchEvent(new MouseEvent(type, init));
}
/** a click as the mouse makes it: press, release, click; at x, y inside the control when given (a canvas, a timeline) */
export function click(el: HTMLElement, opts: { x?: number; y?: number; button?: "left" | "right"; double?: boolean; modifiers?: string[] } = {}) {
  const at = point(el, opts.x, opts.y);
  const target = (opts.x !== undefined || opts.y !== undefined ? document.elementFromPoint(at.clientX, at.clientY) : el) ?? el;
  const mods = new Set((opts.modifiers ?? []).map((m) => m.toLowerCase()));
  const extra: MouseEventInit = { ctrlKey: mods.has("ctrl"), shiftKey: mods.has("shift"), altKey: mods.has("alt"), metaKey: mods.has("meta"), button: opts.button === "right" ? 2 : 0, buttons: opts.button === "right" ? 2 : 1 };
  mouse(target, "pointerdown", at, extra);
  mouse(target, "mousedown", at, extra);
  if (target instanceof HTMLElement && target.tabIndex >= 0) target.focus({ preventScroll: true });
  mouse(target, "pointerup", at, { ...extra, buttons: 0 });
  mouse(target, "mouseup", at, { ...extra, buttons: 0 });
  if (opts.button === "right") mouse(target, "contextmenu", at, extra);
  else {
    mouse(target, "click", at, { ...extra, buttons: 0, detail: 1 });
    if (opts.double) {
      mouse(target, "click", at, { ...extra, buttons: 0, detail: 2 });
      mouse(target, "dblclick", at, { ...extra, buttons: 0, detail: 2 });
    }
  }
}
/** a drag from one place to another in steps, so what follows the mouse sees it move */
export async function drag(from: HTMLElement, fx: number | undefined, fy: number | undefined, to: { el?: HTMLElement; x?: number; y?: number; dx?: number; dy?: number }, modifiers: string[] = []) {
  const a = point(from, fx, fy);
  const b = to.el ? point(to.el, to.x, to.y) : { clientX: a.clientX + (to.dx ?? 0), clientY: a.clientY + (to.dy ?? 0) };
  const mods = new Set(modifiers.map((m) => m.toLowerCase()));
  const extra: MouseEventInit = { ctrlKey: mods.has("ctrl"), shiftKey: mods.has("shift"), altKey: mods.has("alt"), button: 0, buttons: 1 };
  const start = document.elementFromPoint(a.clientX, a.clientY) ?? from;
  mouse(start, "pointerdown", a, extra);
  mouse(start, "mousedown", a, extra);
  // a real mouse reports every few pixels: a brush stroke stays smooth, a slider moves through its values
  const steps = Math.min(400, Math.max(12, Math.ceil(Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY) / 4)));
  for (let i = 1; i <= steps; i++) {
    const p = { clientX: a.clientX + ((b.clientX - a.clientX) * i) / steps, clientY: a.clientY + ((b.clientY - a.clientY) * i) / steps };
    const over = document.elementFromPoint(p.clientX, p.clientY) ?? document.body;
    mouse(over, "pointermove", p, extra);
    mouse(over, "mousemove", p, extra);
    // window listeners (most drags here) hear it from any element; give the page a frame now and then
    if (i % 6 === 0 || i === steps) await new Promise((r) => requestAnimationFrame(() => r(null)));
  }
  const end = document.elementFromPoint(b.clientX, b.clientY) ?? document.body;
  mouse(end, "pointerup", b, { ...extra, buttons: 0 });
  mouse(end, "mouseup", b, { ...extra, buttons: 0 });
}

function setNative(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, v: string) {
  const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLSelectElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, v);
}
/** a field's value as typing or picking would set it: input and change follow */
export function setValue(el: HTMLElement, value: string | number | boolean): string {
  if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
    const want = value === true || value === "true" || value === 1 || value === "1" || value === "on";
    if (el.checked !== want) el.click();
    return el.checked ? "checked" : "unchecked";
  }
  if (el instanceof HTMLSelectElement) {
    const v = String(value);
    const opt = [...el.options].find((o) => o.value === v) ?? [...el.options].find((o) => o.text.trim().toLowerCase() === v.toLowerCase());
    if (!opt) throw new Error(`no option ${JSON.stringify(v)}; there are ${JSON.stringify([...el.options].map((o) => o.value))}`);
    setNative(el, opt.value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return opt.value;
  }
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    el.focus({ preventScroll: true });
    setNative(el, String(value));
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return el.value;
  }
  if (el.isContentEditable) {
    el.focus();
    const r = document.createRange();
    r.selectNodeContents(el);
    getSelection()?.removeAllRanges();
    getSelection()?.addRange(r);
    document.execCommand("insertText", false, String(value));
    return clean(el.textContent, 200);
  }
  throw new Error("this control takes no value: click it instead");
}
/** text typed where the caret is (or into a field), as the keyboard would */
export function typeText(text: string, el?: HTMLElement) {
  if (el) {
    el.focus({ preventScroll: true });
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) el.setSelectionRange(el.value.length, el.value.length);
  }
  const t = document.activeElement as HTMLElement | null;
  if (!t || t === document.body) throw new Error("nothing has the caret: give a field's id, or click into the text first");
  notOwn(t);
  if (!document.execCommand("insertText", false, text) && (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement)) {
    setNative(t, t.value + text);
    t.dispatchEvent(new Event("input", { bubbles: true }));
  }
}

const NAMED: Record<string, [string, string]> = {
  enter: ["Enter", "Enter"], return: ["Enter", "Enter"], esc: ["Escape", "Escape"], escape: ["Escape", "Escape"], tab: ["Tab", "Tab"], space: [" ", "Space"],
  backspace: ["Backspace", "Backspace"], delete: ["Delete", "Delete"], del: ["Delete", "Delete"], insert: ["Insert", "Insert"], home: ["Home", "Home"], end: ["End", "End"],
  pageup: ["PageUp", "PageUp"], pagedown: ["PageDown", "PageDown"], left: ["ArrowLeft", "ArrowLeft"], right: ["ArrowRight", "ArrowRight"], up: ["ArrowUp", "ArrowUp"], down: ["ArrowDown", "ArrowDown"],
  arrowleft: ["ArrowLeft", "ArrowLeft"], arrowright: ["ArrowRight", "ArrowRight"], arrowup: ["ArrowUp", "ArrowUp"], arrowdown: ["ArrowDown", "ArrowDown"],
  "=": ["=", "Equal"], plus: ["=", "Equal"], "-": ["-", "Minus"], minus: ["-", "Minus"], ",": [",", "Comma"], ".": [".", "Period"], "/": ["/", "Slash"], ";": [";", "Semicolon"],
  "[": ["[", "BracketLeft"], "]": ["]", "BracketRight"], "\\": ["\\", "Backslash"], "'": ["'", "Quote"], "`": ["`", "Backquote"],
};
/** a key or a shortcut ("Ctrl+S", "Shift+ArrowLeft", "F5", "Space"); the program's shortcuts go by the physical key */
export function pressKeys(combo: string, el?: HTMLElement) {
  const parts = combo.split("+").map((p) => p.trim()).filter(Boolean);
  const k = parts.pop() ?? "";
  const mods = new Set(parts.map((p) => p.toLowerCase()));
  const low = k.toLowerCase();
  let key: string, code: string;
  if (NAMED[low]) [key, code] = NAMED[low];
  else if (/^f\d{1,2}$/.test(low)) [key, code] = [k.toUpperCase(), k.toUpperCase()];
  else if (/^[a-z]$/i.test(k)) [key, code] = [mods.has("shift") ? k.toUpperCase() : k.toLowerCase(), `Key${k.toUpperCase()}`];
  else if (/^\d$/.test(k)) [key, code] = [k, `Digit${k}`];
  else if (/^Key[A-Z]$|^Digit\d$/.test(k)) [key, code] = [k.slice(-1).toLowerCase(), k];
  else [key, code] = [k, k];
  const target = el ?? (document.activeElement as HTMLElement | null) ?? document.body;
  // Escape over the AI control settings closes them, as it would for the person
  const own = openOwn();
  if (own && !el && k.toLowerCase() === "escape" && !parts.length) {
    own.querySelector<HTMLElement>(CLOSE)?.click();
    return;
  }
  notOwn(target);
  if (el) el.focus({ preventScroll: true });
  const init: KeyboardEventInit = { key, code, bubbles: true, cancelable: true, composed: true, ctrlKey: mods.has("ctrl") || mods.has("control"), shiftKey: mods.has("shift"), altKey: mods.has("alt"), metaKey: mods.has("meta") || mods.has("cmd") };
  const down = new KeyboardEvent("keydown", init);
  const went = target.dispatchEvent(down);
  // a key that types (no shortcut took it): the character goes into the field, as it would
  if (went && key.length === 1 && !init.ctrlKey && !init.altKey && !init.metaKey && (target.isContentEditable || target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) document.execCommand("insertText", false, key);
  else if (went && key === "Enter" && target.isContentEditable) document.execCommand("insertParagraph");
  target.dispatchEvent(new KeyboardEvent("keyup", init));
}

/** the words on screen: the given control's, or the open dialog's, or the whole window's */
export function screenText(el?: HTMLElement, max = 20000): string {
  const root = el ?? [...document.querySelectorAll<HTMLElement>("dialog[open]")].pop() ?? document.body;
  if (root.closest(OWN)) return "(the person's settings for AI apps are open: an AI app cannot read or change them, only close them with their Close button from ui_list, or Escape)";
  const out: string[] = [];
  const walk = (n: Node) => {
    if (n.nodeType === Node.TEXT_NODE) {
      const t = n.textContent?.replace(/\s+/g, " ").trim();
      if (t) out.push(t);
      return;
    }
    if (!(n instanceof HTMLElement)) return;
    if (n.hidden || n.tagName === "SCRIPT" || n.tagName === "STYLE" || n.tagName === "svg" || n.matches(OWN)) return;
    if (n !== root && !visible(n) && !(n.childElementCount === 0 && n.textContent)) return;
    if (n instanceof HTMLInputElement || n instanceof HTMLTextAreaElement) {
      if (n.value) out.push(n instanceof HTMLInputElement && n.type === "password" ? "[hidden]" : `[${n.value.slice(0, 200)}]`);
      return;
    }
    if (n instanceof HTMLSelectElement) {
      out.push(`[${n.selectedOptions[0]?.text ?? ""}]`);
      return;
    }
    const block = getComputedStyle(n).display !== "inline";
    if (block) out.push("\n");
    n.childNodes.forEach(walk);
    if (block) out.push("\n");
  };
  walk(root);
  const s = out.join(" ").replace(/ *\n[ \n]*/g, "\n").trim();
  return s.length > max ? s.slice(0, max) + `\n… (${s.length - max} more characters)` : s;
}
