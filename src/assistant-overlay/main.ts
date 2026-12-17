// The Assistant's layer over the screen (assistant-overlay.html): one see-through window for each monitor, which
// clicks pass through and pictures of the screen leave out (the Rust side is src-tauri/src/assistant/overlay.rs).
// It draws the Assistant's own pointer with a few words of what it does, the rings where it pressed, and the notes it
// put on the screen. Rust lays everything out and sends logical pixels of this monitor; the page only draws.
// Only transform and opacity move, nothing moves with "reduce motion" on, and the page holds nothing while it is empty.
import "@fontsource-variable/inter";
import "./overlay.css";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

type Box4 = [number, number, number, number];
interface Cursor {
  x: number;
  y: number;
  say: string;
  mood: "do" | "think" | "wait" | string;
  ms: number;
}
interface Note {
  id: string;
  kind: "label" | "box" | "highlight" | "marker" | "arrow" | "text";
  tone: "info" | "ok" | "warn";
  text: string;
  target: Box4 | null;
  label: Box4 | null;
  arrow: Box4 | null;
}
interface Scene {
  scale: number;
  reduce: boolean;
  cursor: Cursor | null;
  notes: Note[];
}
interface Mark {
  kind: "click" | "double" | "right" | "drag" | "drop" | "type" | "up" | "down" | string;
  rect: Box4;
  reduce: boolean;
}

const SVG = "http://www.w3.org/2000/svg";
const FADE = 220;
const root = document.getElementById("ov") as HTMLDivElement;
const systemReduce = matchMedia("(prefers-reduced-motion: reduce)");
let reduce = systemReduce.matches;
const still = () => reduce || systemReduce.matches;

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, parent?: Element): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  e.className = cls;
  parent?.appendChild(e);
  return e;
};
const svg = <K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>, parent?: Element): SVGElementTagNameMap[K] => {
  const e = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  parent?.appendChild(e);
  return e;
};
/** fades an element out and then drops it (at once with reduce motion) */
const drop = (e: Element) => {
  if (still()) return e.remove();
  e.classList.add("gone");
  setTimeout(() => e.remove(), FADE);
};

// Rust works in this monitor's logical pixels (physical / the monitor's scale); the page's pixels are physical /
// devicePixelRatio, which is the same number unless the webview disagrees, and then the whole layer is scaled.
const fitScale = (scale: number) => {
  const k = scale > 0 && devicePixelRatio > 0 ? scale / devicePixelRatio : 1;
  root.style.transform = Math.abs(k - 1) > 0.01 ? `scale(${k})` : "";
};

// ------------------------------------------------------------------ the pointer

let pointer: { wrap: HTMLDivElement; bubble: HTMLDivElement; words: HTMLSpanElement; x: number; y: number } | null = null;

const makePointer = (c: Cursor) => {
  const wrap = el("div", "ptr enter");
  const arrow = svg("svg", { class: "ptr-arrow", viewBox: "0 0 24 28", width: 24, height: 28 }, wrap);
  svg("path", { d: "M2 2 L2 22 L7.5 17 L11.5 26 L15 24.5 L11 15.8 L18.5 15.8 Z", class: "ptr-body" }, arrow);
  const bubble = el("div", "ptr-bubble", wrap);
  const words = el("span", "ptr-words", bubble);
  el("span", "ptr-dots", bubble).append(el("i", ""), el("i", ""), el("i", ""));
  root.appendChild(wrap);
  pointer = { wrap, bubble, words, x: c.x, y: c.y };
  wrap.style.transform = `translate(${c.x}px, ${c.y}px)`;
  // shown on the next frame, so the fade in runs
  requestAnimationFrame(() => wrap.classList.remove("enter"));
};

const showPointer = (c: Cursor | null) => {
  if (!c) {
    if (pointer) drop(pointer.wrap);
    pointer = null;
    return;
  }
  if (!pointer) makePointer(c);
  const p = pointer!;
  const ms = still() ? 0 : Math.max(0, Math.min(400, c.ms));
  if (p.x !== c.x || p.y !== c.y) {
    p.wrap.style.transitionDuration = `${ms}ms, ${FADE}ms`;
    p.wrap.style.transform = `translate(${c.x}px, ${c.y}px)`;
    p.x = c.x;
    p.y = c.y;
  }
  p.wrap.dataset.mood = c.mood;
  p.words.textContent = c.say;
  p.bubble.hidden = !c.say;
  // the bubble keeps on the monitor: to the left of the pointer near the right edge, above it near the bottom
  p.wrap.classList.toggle("flip-x", c.x > innerWidth - 300);
  p.wrap.classList.toggle("flip-y", c.y > innerHeight - 70);
};

// ------------------------------------------------------------------ the notes

const notesLayer = el("div", "notes", root);
const dim = svg("svg", { class: "dim" }, notesLayer);
const dimPath = svg("path", { "fill-rule": "evenodd" }, dim);
const lines = svg("svg", { class: "lines" }, notesLayer);
const shown = new Map<string, Element[]>();

const place = (e: HTMLElement, b: Box4) => {
  e.style.left = `${b[0]}px`;
  e.style.top = `${b[1]}px`;
  e.style.width = `${b[2] - b[0]}px`;
  e.style.minHeight = `${b[3] - b[1]}px`;
};

const drawArrow = (a: Box4, tone: string): Element => {
  const g = svg("g", { class: `arrow tone-${tone}` }, lines);
  const [x1, y1, x2, y2] = a;
  const len = Math.hypot(x2 - x1, y2 - y1) || 1;
  const ux = (x2 - x1) / len;
  const uy = (y2 - y1) / len;
  // the line stops short of the tip, which the head covers
  svg("line", { x1, y1, x2: x2 - ux * 8, y2: y2 - uy * 8, class: "arrow-line" }, g);
  const hx = x2 - ux * 12;
  const hy = y2 - uy * 12;
  svg("path", { d: `M${x2} ${y2} L${hx - uy * 6} ${hy + ux * 6} L${hx + uy * 6} ${hy - ux * 6} Z`, class: "arrow-head" }, g);
  return g;
};

const drawNote = (n: Note): Element[] => {
  const parts: Element[] = [];
  const t = n.target;
  if (t && (n.kind === "box" || n.kind === "highlight")) {
    const frame = el("div", `frame tone-${n.tone}${n.kind === "highlight" ? " lit" : ""}`, notesLayer);
    place(frame, [t[0] - 4, t[1] - 4, t[2] + 4, t[3] + 4]);
    frame.style.height = `${t[3] - t[1] + 8}px`;
    parts.push(frame);
  }
  if (t && n.kind === "marker") {
    const dot = el("div", `dot tone-${n.tone}`, notesLayer);
    place(dot, t);
    dot.style.height = `${t[3] - t[1]}px`;
    dot.textContent = n.text;
    parts.push(dot);
  }
  if (n.arrow) parts.push(drawArrow(n.arrow, n.tone));
  if (n.label && n.text) {
    const label = el("div", `label tone-${n.tone}`, notesLayer);
    place(label, n.label);
    label.textContent = n.text;
    parts.push(label);
  }
  for (const p of parts) {
    p.classList.add("enter");
    requestAnimationFrame(() => p.classList.remove("enter"));
  }
  return parts;
};

/** the same note as before, so it is left as it is (no new fade) */
const key = (n: Note) => JSON.stringify([n.kind, n.tone, n.text, n.target, n.label, n.arrow]);
const keys = new Map<string, string>();

const showNotes = (notes: Note[]) => {
  const now = new Set<string>();
  for (const n of notes) {
    const id = n.id;
    now.add(id);
    const k = key(n);
    if (keys.get(id) === k) continue;
    shown.get(id)?.forEach((e) => e.remove());
    shown.set(id, drawNote(n));
    keys.set(id, k);
  }
  for (const [id, parts] of shown) {
    if (now.has(id)) continue;
    parts.forEach(drop);
    shown.delete(id);
    keys.delete(id);
  }
  // highlights: the rest of the monitor is dimmed a little, the places stay bright
  const holes = notes.filter((n) => n.kind === "highlight" && n.target).map((n) => n.target!);
  if (holes.length) {
    const w = innerWidth * 4;
    const h = innerHeight * 4;
    dimPath.setAttribute("d", `M0 0 H${w} V${h} H0 Z ` + holes.map(([l, t, r, b]) => `M${l - 4} ${t - 4} H${r + 4} V${b + 4} H${l - 4} Z`).join(" "));
  }
  dim.classList.toggle("on", holes.length > 0);
};

// ------------------------------------------------------------------ rings, the caret, the scroll arrow

const showMark = (m: Mark) => {
  const [l, t, r, b] = m.rect;
  const cx = (l + r) / 2;
  const cy = (t + b) / 2;
  const box = el("div", `mark mark-${m.kind}${m.reduce || still() ? " still" : ""}`, root);
  if (m.kind === "type") {
    const h = Math.max(14, Math.min(28, (b - t) * 0.6));
    box.style.transform = `translate(${Math.min(l + 8, cx)}px, ${cy - h / 2}px)`;
    box.style.height = `${h}px`;
  } else if (m.kind === "up" || m.kind === "down") {
    box.style.transform = `translate(${cx}px, ${cy}px)`;
    const s = svg("svg", { viewBox: "-16 -16 32 32", width: 32, height: 32, class: "chev" }, box);
    svg("path", { d: m.kind === "up" ? "M-10 4 L0 -6 L10 4" : "M-10 -4 L0 6 L10 -4" }, s);
  } else {
    box.style.transform = `translate(${cx}px, ${cy}px)`;
    el("i", "ring", box);
    if (m.kind === "double") el("i", "ring second", box);
  }
  setTimeout(() => box.remove(), 900);
};

// ------------------------------------------------------------------ wiring

const apply = (s: Scene) => {
  reduce = s.reduce;
  root.classList.toggle("still", still());
  fitScale(s.scale);
  showPointer(s.cursor);
  showNotes(s.notes);
};

void listen<Scene>("assistant-overlay://scene", (e) => apply(e.payload));
void listen<Mark>("assistant-overlay://mark", (e) => showMark(e.payload));
systemReduce.addEventListener("change", () => root.classList.toggle("still", still()));
// Rust shows the window only once it can draw
void invoke("assistant_overlay_ready").catch(() => {});
