// Small DOM toolkit: element builder, icons, toasts, context menus, dialogs, scrubbable numbers.
import { log } from "./applog";
import {
  createElement,
  type IconNode,
  Play, Pause, SkipBack, SkipForward, StepBack, StepForward, ChevronFirst, ChevronLast,
  Eye, EyeOff, Volume2, VolumeX, Lock, LockOpen, Link2, Magnet, MousePointer2, Scissors, Type,
  Plus, Upload, Download, Settings, Search, Film, Music, Image as ImageIcon, Square, Clock, X,
  ChevronLeft, ChevronRight, Diamond, RotateCcw, ScanLine, Maximize, FolderOpen, Save, Clipboard,
  AlertTriangle, Check, Keyboard, Palette, AlignLeft, AlignCenter, AlignRight, Trash2, FileVideo,
  MoveHorizontal, Unlink, Brackets, FoldHorizontal, Columns2, ArrowLeftRight, ChevronsLeftRight, Gauge,
  Sparkles, Blend, LayoutTemplate, Images, ImagePlus, Camera, Shapes, Star, Circle, BookmarkPlus, Youtube,
  Captions, Layers, ArrowUpToLine, ArrowDownToLine, WandSparkles, Crop, FlipHorizontal2, Pipette, Contrast,
  Droplet, Aperture, Vibrate, Frame, ChevronDown, ChevronRight as ChevronRightIcon, Eye as EyeIcon, Copy,
  History, ListOrdered, FileSearch,
  Brush, Eraser, PaintBucket, Move, SquareDashed, CircleDashed, Lasso, Hand, ZoomIn, Undo2, Redo2, Minus,
  MoveUpRight, Merge, Wand, ArrowUp, ArrowDown, Send, Paintbrush, Spline,
  LassoSelect, Bandage, Stamp, Pencil, Droplets, Focus, Fingerprint, Sun, Flame, Eclipse, SlidersHorizontal, Scaling,
  Squircle, Hexagon, RotateCw, FlipVertical2, Triangle,
  Italic, Bold, Underline, Strikethrough, CaseUpper, PenTool, Pyramid, Grid3x3, Baseline,
  Folder, FolderPlus, CircleDot, Ruler, Compass, Route, Pen, PenLine, MousePointer, MousePointerClick, Package,
  PaintRoller, Highlighter, Wind, ScanFace, SquareDashedMousePointer, Waves, Grid2x2, Target, CornerDownRight, Printer,
  CirclePlay, Repeat, Sparkle, Replace, Rotate3d, Subscript, Superscript, WrapText, TextCursorInput, Component, FileImage,
  CircleOff, Layers2, Zap, ListPlus, Square as SquareIcon,
  Box, Cylinder, Cone, Torus, Lightbulb, Globe, Wrench, Move3d, Axis3d, Scale3d, Orbit, Clapperboard, SunMedium,
  RectangleHorizontal, Earth, Key, Crosshair, Command, Ellipsis, Gem, Combine, BoxSelect, Grid3x3 as Grid3, Shell, Video,
  Bone, LayoutGrid, Shrink, Equal, ChevronsDown, ChartSpline, Grab, Mountain, CircleFadingPlus, PersonStanding,
  Slice, Atom, Workflow, Boxes,
  Shuffle, Repeat1, ListMusic, Library, ExternalLink, Disc3, RefreshCw, Headphones, CloudDownload,
  PictureInPicture2, Pin, PinOff, MonitorUp, Maximize2, LayoutList, EllipsisVertical, GripVertical, ThumbsUp, Heart, MessageSquare,
  House, Cloud, ArrowRight, AudioLines, Paperclip, PanelRight,
  FileText, FileSpreadsheet, FileDown, Presentation, List, IndentIncrease, IndentDecrease, AlignJustify, Table, SeparatorHorizontal,
  ALargeSmall, RemoveFormatting, Pilcrow, TextSelect, CalendarDays, Omega, Hash, ZoomOut, RectangleVertical, ChartColumn, ChartLine, ChartPie, ChartBar,
  Filter, ArrowDownAZ, Sigma, Percent, Snowflake, StickyNote, MonitorPlay, Rows3, Columns3, ListFilter, TableProperties,
  AlignVerticalJustifyStart, AlignVerticalJustifyCenter, AlignVerticalJustifyEnd, ArrowDownZA, SquareFunction, BetweenHorizontalStart,
  BetweenVerticalStart, AlignStartVertical, AlignCenterVertical, AlignEndVertical, AlignStartHorizontal, AlignCenterHorizontal, AlignEndHorizontal,
  AlignHorizontalDistributeCenter, AlignVerticalDistributeCenter, Group, Ungroup, BringToFront, SendToBack, TableCellsMerge, LayoutDashboard, ArrowRightLeft, MicVocal,
  Bot, Squirrel, Footprints, Rocket, RadioTower, Megaphone, Landmark, Ban, Mic, Ear, Shield, ShieldOff,
} from "lucide";

const ICONS = {
  play: Play, pause: Pause, skipBack: SkipBack, skipForward: SkipForward, stepBack: StepBack,
  stepForward: StepForward, toStart: ChevronFirst, toEnd: ChevronLast, eye: Eye, eyeOff: EyeOff,
  volume: Volume2, mute: VolumeX, lock: Lock, unlock: LockOpen, link: Link2, unlink: Unlink, magnet: Magnet,
  pointer: MousePointer2, razor: Scissors, type: Type, plus: Plus, upload: Upload, download: Download,
  settings: Settings, search: Search, film: Film, music: Music, image: ImageIcon, square: Square,
  clock: Clock, x: X, left: ChevronLeft, right: ChevronRight, diamond: Diamond, reset: RotateCcw,
  safe: ScanLine, fit: Maximize, open: FolderOpen, save: Save, clipboard: Clipboard, warn: AlertTriangle,
  check: Check, keyboard: Keyboard, palette: Palette, alignLeft: AlignLeft, alignCenter: AlignCenter,
  alignRight: AlignRight, trash: Trash2, video: FileVideo, fitWidth: MoveHorizontal,
  trim: Brackets, ripple: FoldHorizontal, roll: Columns2, slip: ArrowLeftRight, slide: ChevronsLeftRight, rate: Gauge,
  fx: Sparkles, transition: Blend, template: LayoutTemplate, thumbnail: Images, imagePlus: ImagePlus, camera: Camera,
  shapes: Shapes, star: Star, circle: Circle, saveTemplate: BookmarkPlus, youtube: Youtube, captions: Captions,
  layers: Layers, up: ArrowUpToLine, down: ArrowDownToLine, wand: WandSparkles, crop: Crop, flip: FlipHorizontal2,
  pipette: Pipette, contrast: Contrast, droplet: Droplet, aperture: Aperture, shake: Vibrate, frame: Frame,
  history: History, queue: ListOrdered, relink: FileSearch,
  brush: Brush, eraser: Eraser, bucket: PaintBucket, move: Move, marquee: SquareDashed, marqueeEllipse: CircleDashed,
  lasso: Lasso, hand: Hand, zoomIn: ZoomIn, undo: Undo2, redo: Redo2, line: Minus, arrow: MoveUpRight, merge: Merge,
  magicWand: Wand, arrowUp: ArrowUp, arrowDown: ArrowDown, send: Send, paint: Paintbrush, gradient: Spline,
  chevronDown: ChevronDown, chevronRight: ChevronRightIcon, eyeSm: EyeIcon, copy: Copy,
  lassoPoly: LassoSelect, bandage: Bandage, stamp: Stamp, pencil: Pencil, droplets: Droplets, focus: Focus,
  fingerprint: Fingerprint, sun: Sun, flame: Flame, eclipse: Eclipse, sliders: SlidersHorizontal, scaling: Scaling,
  squircle: Squircle, hexagon: Hexagon, rotateCw: RotateCw, flipV: FlipVertical2, triangle: Triangle,
  skew: Italic, italic: Italic, bold: Bold, underline: Underline, strike: Strikethrough, caps: CaseUpper,
  distort: PenTool, perspective: Pyramid, warp: Grid3x3, baseline: Baseline,
  folder: Folder, folderPlus: FolderPlus, mask: CircleDot, ruler: Ruler, compass: Compass, route: Route, pen: Pen,
  freePen: PenLine, pathSelect: MousePointer, directSelect: MousePointerClick, smart: Package, roller: PaintRoller,
  mixer: Highlighter, liquify: Wind, subject: ScanFace, objectSel: SquareDashedMousePointer, waves: Waves, grid: Grid2x2,
  target: Target, clipArrow: CornerDownRight, printer: Printer, playAction: CirclePlay, repeat: Repeat, sparkle: Sparkle,
  patch: Replace, rotateView: Rotate3d, sub: Subscript, sup: Superscript, wrap: WrapText, onPath: TextCursorInput,
  component: Component, fileImage: FileImage, off: CircleOff, layers2: Layers2, zap: Zap, listPlus: ListPlus, squareSm: SquareIcon,
  box: Box, cylinder: Cylinder, cone: Cone, torus: Torus, bulb: Lightbulb, globe: Globe, wrench: Wrench, move3d: Move3d,
  axis3d: Axis3d, scale3d: Scale3d, orbit: Orbit, clapper: Clapperboard, sunMed: SunMedium, rectH: RectangleHorizontal,
  earth: Earth, key: Key, crosshair: Crosshair, command: Command, ellipsis: Ellipsis, gem: Gem, combine: Combine,
  boxSelect: BoxSelect, grid3: Grid3, shell: Shell, videoCam: Video,
  bone: Bone, layoutGrid: LayoutGrid, pinch: Shrink, flatten: Equal, crease: ChevronsDown, spline: ChartSpline,
  grab: Grab, clay: Mountain, inflate: CircleFadingPlus, pose: PersonStanding,
  knife: Slice, particles: Sparkles, physics: Atom, nodes: Workflow, boxes: Boxes, hair: Wind,
  shuffle: Shuffle, repeatOne: Repeat1, listMusic: ListMusic, library: Library, external: ExternalLink, disc: Disc3,
  refresh: RefreshCw, headphones: Headphones, cloudDown: CloudDownload,
  pip: PictureInPicture2, pin: Pin, pinOff: PinOff, widget: MonitorUp, expand: Maximize2, listView: LayoutList, more: EllipsisVertical, grip: GripVertical,
  thumbsUp: ThumbsUp, heart: Heart, comment: MessageSquare,
  home: House, cloud: Cloud, arrowRight: ArrowRight, audioLines: AudioLines,
  fileText: FileText, fileSheet: FileSpreadsheet, fileDown: FileDown, presentation: Presentation, list: List, indentMore: IndentIncrease, indentLess: IndentDecrease,
  alignJustify: AlignJustify, table: Table, pageBreak: SeparatorHorizontal,
  caseSm: ALargeSmall, clearFmt: RemoveFormatting, pilcrow: Pilcrow, textSelect: TextSelect, calendar: CalendarDays, omega: Omega, hash: Hash,
  zoomOut: ZoomOut, rectV: RectangleVertical, chartCol: ChartColumn, chartLine: ChartLine, chartPie: ChartPie, chartBar: ChartBar,
  filter: Filter, sortAz: ArrowDownAZ, sigma: Sigma, percent: Percent, freeze: Snowflake, notes: StickyNote, showSlides: MonitorPlay,
  rows3: Rows3, cols3: Columns3, listFilter: ListFilter, tableProps: TableProperties,
  vTop: AlignVerticalJustifyStart, vMid: AlignVerticalJustifyCenter, vBot: AlignVerticalJustifyEnd, sortZa: ArrowDownZA, fn: SquareFunction,
  insRow: BetweenHorizontalStart, insCol: BetweenVerticalStart, alLeft: AlignStartVertical, alCenterH: AlignCenterVertical, alRight: AlignEndVertical,
  alTop: AlignStartHorizontal, alMid: AlignCenterHorizontal, alBottom: AlignEndHorizontal, distH: AlignHorizontalDistributeCenter,
  distV: AlignVerticalDistributeCenter, group: Group, ungroup: Ungroup, toFront: BringToFront, toBack: SendToBack, cellMerge: TableCellsMerge, layout: LayoutDashboard, convert: ArrowRightLeft, voice: MicVocal,
  bot: Bot, squirrel: Squirrel, footprints: Footprints, rocket: Rocket, radioTower: RadioTower, megaphone: Megaphone, landmark: Landmark, ban: Ban, mic: Mic, ear: Ear,
  shield: Shield, shieldOff: ShieldOff,
  sparkles: Sparkles, paperclip: Paperclip, panelRight: PanelRight,
} satisfies Record<string, IconNode>;
export type IconName = keyof typeof ICONS;

export function icon(name: IconName, size = 16): SVGElement {
  const el = createElement(ICONS[name]) as SVGElement;
  el.setAttribute("width", String(size));
  el.setAttribute("height", String(size));
  el.setAttribute("stroke-width", "1.75");
  el.setAttribute("aria-hidden", "true");
  el.setAttribute("data-icon", name);
  el.classList.add("ic");
  return el;
}

type Attrs = Record<string, any> & { class?: string; style?: string };
type Child = Node | string | number | null | undefined | false;

/** elements that h() gave a click (or press) handler: what the MCP tools list as controls besides buttons and fields */
export const pressable = new WeakSet<Element>();
const PRESS = new Set(["onclick", "onmousedown", "onpointerdown", "ondblclick"]);
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: (Child | Child[])[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on") && typeof v === "function") {
      el.addEventListener(k.slice(2).toLowerCase(), v);
      if (PRESS.has(k.toLowerCase())) pressable.add(el);
    } else if (k === "class") el.className = v;
    else if (k === "style") el.setAttribute("style", v);
    else if (k in el && typeof v !== "string") (el as any)[k] = v;
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export function iconButton(name: IconName, title: string, onClick: (e: MouseEvent) => void, extra = ""): HTMLButtonElement {
  return h("button", { class: `ibtn ${extra}`, title, "aria-label": title, onclick: onClick }, icon(name));
}

// ------------------------------------------------------------ time formatting

export function timecode(t: number, fps: number): string {
  const f = Math.round(Math.max(0, t) * fps);
  const rfps = Math.round(fps);
  const fr = f % rfps;
  const s = Math.floor(f / rfps);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}:${pad(fr)}`;
}

export function shortDuration(t: number): string {
  const s = Math.max(0, Math.round(t));
  const m = Math.floor(s / 60);
  const hh = Math.floor(m / 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  return hh > 0 ? `${hh}:${pad(m % 60)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

// ------------------------------------------------------------ toasts

let toastHost: HTMLElement | null = null;
export function toast(msg: string, kind: "info" | "error" = "info", action?: { label: string; run: () => void }) {
  if (kind === "error") log("error", "shown", msg);
  if (!toastHost) {
    toastHost = h("div", { class: "toasts", role: "status", "aria-live": "polite" });
    document.body.append(toastHost);
  }
  const el = h(
    "div",
    { class: `toast ${kind}` },
    kind === "error" ? icon("warn", 14) : null,
    h("span", {}, msg),
    action
      ? h("button", { class: "toast-act", onclick: () => { action.run(); el.remove(); } }, action.label)
      : null,
  );
  toastHost.append(el);
  setTimeout(() => el.remove(), kind === "error" ? 7000 : action ? 8000 : 3200);
}

// ------------------------------------------------------------ context menu

export interface MenuItem {
  label?: string;
  shortcut?: string;
  run?: () => void;
  disabled?: boolean;
  checked?: boolean;
  sep?: boolean;
  /** a row of colour chips instead of a text item */
  swatches?: { color: string; on: boolean; run: () => void }[];
  /** a submenu, opened beside the item on hover or click */
  sub?: () => MenuItem[];
  /** greyed hint after the label (a folder for a recent file) */
  hint?: string;
}

let openMenu: HTMLElement | null = null;
let openSub: HTMLElement | null = null;
function closeSub() {
  openSub?.remove();
  openSub = null;
}
export function closeMenu() {
  closeSub();
  openMenu?.remove();
  openMenu = null;
  document.querySelectorAll(".menubar .mtop.open").forEach((e) => e.classList.remove("open"));
}

export function showMenu(x: number, y: number, items: MenuItem[]) {
  closeMenu();
  const el = buildMenu(items, false);
  place(el, x, y);
  openMenu = el;
  (el.querySelector(".mitem:not([disabled])") as HTMLElement | null)?.focus({ preventScroll: true });
}

function place(el: HTMLElement, x: number, y: number, flipFrom?: DOMRect) {
  document.body.append(el);
  const r = el.getBoundingClientRect();
  // a submenu that does not fit on the right opens on the left of its parent
  const left = flipFrom && x + r.width > innerWidth - 4 ? flipFrom.left - r.width + 2 : Math.min(x, innerWidth - r.width - 4);
  el.style.left = `${Math.max(4, left)}px`;
  el.style.top = `${Math.max(4, Math.min(y, innerHeight - r.height - 4))}px`;
}

function buildMenu(items: MenuItem[], isSub: boolean): HTMLElement {
  const el = h("div", { class: `menu${isSub ? " submenu" : ""}`, role: "menu" });
  for (const it of items) {
    if (it.sep) {
      el.append(h("div", { class: "msep" }));
      continue;
    }
    if (it.swatches) {
      el.append(
        h(
          "div",
          { class: "mswatches", "aria-label": it.label },
          ...it.swatches.map((sw) =>
            h("button", {
              class: `mswatch${sw.on ? " on" : ""}`,
              style: `background:${sw.color}`,
              "aria-label": sw.color,
              onclick: (e: MouseEvent) => {
                e.stopPropagation();
                closeMenu();
                sw.run();
              },
            }),
          ),
        ),
      );
      continue;
    }
    const openSubmenu = (b: HTMLElement) => {
      if (!it.sub || openSub?.dataset.owner === it.label) return;
      closeSub();
      const r = b.getBoundingClientRect();
      const sub = buildMenu(it.sub(), true);
      sub.dataset.owner = it.label ?? "";
      place(sub, r.right - 2, r.top - 5, r);
      openSub = sub;
    };
    const b = h(
      "button",
      {
        class: `mitem${it.sub ? " has-sub" : ""}`,
        role: "menuitem",
        disabled: it.disabled,
        "aria-haspopup": it.sub ? "menu" : undefined,
        title: it.hint,
        onclick: (e: MouseEvent) => {
          e.stopPropagation();
          if (it.sub) return openSubmenu(e.currentTarget as HTMLElement);
          closeMenu();
          it.run?.();
        },
      },
      h("span", { class: "mcheck" }, it.checked ? icon("check", 13) : null),
      h("span", { class: "mlabel" }, it.label ?? "", it.hint ? h("span", { class: "mhint" }, it.hint) : null),
      h("span", { class: "mkey" }, it.sub ? icon("right", 12) : (it.shortcut ?? "")),
    );
    b.addEventListener("pointerenter", () => {
      if (it.sub) openSubmenu(b);
      else if (!isSub) closeSub();
    });
    b.addEventListener("keydown", (e) => {
      if (it.sub && e.key === "ArrowRight") {
        openSubmenu(b);
        (openSub?.querySelector(".mitem:not([disabled])") as HTMLElement | null)?.focus();
      }
      if (isSub && e.key === "ArrowLeft") closeSub();
    });
    el.append(b);
  }
  return el;
}

document.addEventListener("pointerdown", (e) => {
  if (openMenu && !openMenu.contains(e.target as Node) && !openSub?.contains(e.target as Node) && !(e.target as HTMLElement).closest?.(".mtop")) closeMenu();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && openMenu) {
    closeMenu();
    e.stopPropagation();
  }
}, true);

// ------------------------------------------------------------ dialogs

export interface DialogOpts {
  /** a panel over the app instead of a modal: moved by its title, resized by its corner, the app usable around it */
  float?: boolean;
  /** where a floating panel's place and size are remembered (per viewer) */
  remember?: string;
  /** more classes for the dialog (set before it is placed, so its size counts) */
  cls?: string;
}

export function dialog(title: string, body: HTMLElement, buttons: HTMLElement[], onClose?: () => void, opts: DialogOpts = {}): { el: HTMLDialogElement; close: () => void } {
  const el = h("dialog", { class: `dlg${opts.float ? " dlg-float" : ""}${opts.cls ? ` ${opts.cls}` : ""}` }) as HTMLDialogElement;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    if (opts.float && opts.remember) {
      const r = el.getBoundingClientRect();
      try {
        localStorage.setItem(`dlg:${opts.remember}`, JSON.stringify({ x: r.left, y: r.top, w: r.width, h: r.height }));
      } catch {
        /* not remembered */
      }
    }
    el.close();
    el.remove();
    onClose?.();
  };
  const header = h("header", {}, h("h2", {}, title), iconButton("x", "Close", close));
  el.append(header, h("div", { class: "dlg-body" }, body), h("footer", {}, ...buttons));
  el.addEventListener("cancel", (e) => {
    e.preventDefault();
    close();
  });
  document.body.append(el);
  if (!opts.float) {
    el.showModal();
    return { el, close };
  }
  // a floating panel: shown without blocking the app, where it was last (kept on screen), moved by its title bar
  el.show();
  const fit = (x: number, y: number) => {
    const r = el.getBoundingClientRect();
    el.style.left = `${Math.round(Math.max(0, Math.min(window.innerWidth - Math.min(r.width, 120), x)))}px`;
    el.style.top = `${Math.round(Math.max(0, Math.min(window.innerHeight - 40, y)))}px`;
  };
  let saved: { x: number; y: number; w: number; h: number } | null = null;
  try {
    saved = opts.remember ? JSON.parse(localStorage.getItem(`dlg:${opts.remember}`) ?? "null") : null;
  } catch {
    saved = null;
  }
  if (saved) {
    el.style.width = `${Math.min(window.innerWidth, Math.max(360, saved.w))}px`;
    el.style.height = `${Math.min(window.innerHeight, Math.max(260, saved.h))}px`;
    fit(saved.x, saved.y);
  } else {
    const r = el.getBoundingClientRect();
    fit((window.innerWidth - r.width) / 2, Math.max(40, (window.innerHeight - r.height) / 2));
  }
  header.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
    e.preventDefault();
    const r = el.getBoundingClientRect();
    const dx = e.clientX - r.left,
      dy = e.clientY - r.top;
    header.setPointerCapture(e.pointerId);
    const mv = (ev: PointerEvent) => fit(ev.clientX - dx, ev.clientY - dy);
    const up = () => {
      header.removeEventListener("pointermove", mv);
      header.removeEventListener("pointerup", up);
      header.removeEventListener("pointercancel", up);
    };
    header.addEventListener("pointermove", mv);
    header.addEventListener("pointerup", up);
    header.addEventListener("pointercancel", up);
  });
  return { el, close };
}

export function field(label: string, control: HTMLElement): HTMLElement {
  return h("label", { class: "field" }, h("span", { class: "flabel" }, label), control);
}

export function select(options: [string, string][], value: string, onChange: (v: string) => void): HTMLSelectElement {
  const s = h("select", { class: "sel", onchange: () => onChange(s.value) }, ...options.map(([v, l]) => h("option", { value: v }, l)));
  s.value = value;
  return s;
}

// ------------------------------------------------------------ scrubbable value (Adobe "hot text")

export interface ScrubOpts {
  value: number;
  step: number;
  decimals: number;
  min?: number;
  max?: number;
  unit?: string;
  onStart?: () => void;
  onInput: (v: number) => void;
  onEnd?: () => void;
}

/**
 * Drag horizontally to change (Shift = x10, Ctrl = x0.1), click to type, Enter to apply.
 * Values update live while dragging.
 */
export function scrub(o: ScrubOpts): HTMLElement & { set: (v: number) => void } {
  const el = h("span", { class: "scrub", tabindex: 0, role: "spinbutton" }) as HTMLElement & { set: (v: number) => void };
  let value = o.value;
  const fmt = (v: number) => `${v.toFixed(o.decimals)}${o.unit ?? ""}`;
  const clamp = (v: number) => Math.min(o.max ?? Infinity, Math.max(o.min ?? -Infinity, v));
  el.set = (v: number) => {
    value = v;
    if (!el.querySelector("input")) el.textContent = fmt(v);
    el.setAttribute("aria-valuenow", String(v));
  };
  el.set(value);
  el.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || el.querySelector("input")) return;
    e.preventDefault();
    const startX = e.clientX;
    const startV = value;
    let moved = false;
    el.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      if (!moved && Math.abs(dx) < 3) return;
      if (!moved) {
        moved = true;
        o.onStart?.();
        document.body.classList.add("scrubbing");
      }
      const mul = ev.shiftKey ? 10 : ev.ctrlKey ? 0.1 : 1;
      const v = clamp(startV + dx * o.step * mul);
      el.set(v);
      o.onInput(v);
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      document.body.classList.remove("scrubbing");
      if (moved) o.onEnd?.();
      else edit();
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  });
  el.addEventListener("keydown", (e) => {
    if (el.querySelector("input")) return;
    if (e.key === "Enter") {
      e.preventDefault();
      edit();
    } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      e.stopPropagation();
      const d = (e.key === "ArrowUp" ? 1 : -1) * o.step * (e.shiftKey ? 10 : 1) * 2;
      o.onStart?.();
      const v = clamp(value + d);
      el.set(v);
      o.onInput(v);
      o.onEnd?.();
    }
  });
  function edit() {
    const input = h("input", { class: "scrub-in", value: value.toFixed(o.decimals), spellcheck: false }) as HTMLInputElement;
    el.textContent = "";
    el.append(input);
    input.focus();
    input.select();
    let done = false;
    const finish = (apply: boolean) => {
      if (done) return;
      done = true;
      const v = parseFloat(input.value.replace(",", "."));
      input.remove();
      if (apply && Number.isFinite(v)) {
        o.onStart?.();
        const c = clamp(v);
        el.set(c);
        o.onInput(c);
        o.onEnd?.();
      } else el.set(value);
    };
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") finish(true);
      if (e.key === "Escape") finish(false);
    });
    input.addEventListener("blur", () => finish(true));
  }
  return el;
}

export function isTyping(e: Event): boolean {
  const el = e.target as HTMLElement | null;
  if (!el) return false;
  return el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable;
}

/** A small modal asking for a name (window.prompt replacement that matches the app). */
export function askName(title: string, initial: string, okLabel: string, cancelLabel: string): Promise<string | null> {
  return new Promise((resolve) => {
    let done = false;
    const input = h("input", { class: "inp", value: initial, spellcheck: false }) as HTMLInputElement;
    const finish = (v: string | null) => {
      if (done) return;
      done = true;
      d.close();
      resolve(v);
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") finish(input.value.trim() || null);
    });
    const d = dialog(title, h("div", { class: "form" }, input), [
      h("button", { class: "btn", onclick: () => finish(null) }, cancelLabel),
      h("button", { class: "btn primary", onclick: () => finish(input.value.trim() || null) }, okLabel),
    ], () => finish(null));
    setTimeout(() => {
      input.focus();
      input.select();
    }, 0);
  });
}
