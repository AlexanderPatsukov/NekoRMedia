// Timeline: DOM toolbar and track headers, canvas lanes (ruler, clips, thumbnails, waveforms, keyframes, playhead).
import { currentTimelineName, timelineMenu } from "./timelines";
import { cloneClip, editPoints, keyframeTimes, overwrite, splitLinked } from "./edits";
import { keyLabel, type Cmd } from "./keymap";
import { beginTrim, neighbor, type TrimMode } from "./tools";
import { transitionWindows, TRANSITIONS } from "./fx";
import { addTransition, applyToClips, cutNear, type LibItem } from "./library";
import type { Tool } from "./store";
import { t, type I18nKey } from "./i18n";
import { silencePreview } from "./silence";
import { rec } from "./recstate";
import { buildMeters } from "./meters";
import { MARKER_COLORS, addMarkerAtPlayhead, deleteMarker, markers, renameMarker, setMarkerColor } from "./markers";
import type { Clip, Marker, MediaItem, Track } from "./model";
import { audible, clipEnd, clipLocal, localToTimeline, sequenceDuration } from "./model";
import { addTrack, placeMedia, rt } from "./media";
import { pause, rebaseClock } from "./player";
import { S, commit, edit, emit, enterNest, exitNest, linkedOf, mediaById, nestTrail, on, selectClip, setTime, snapshot, trackById } from "./store";
import { nestSelection } from "./nest";
import { h, icon, iconButton, showMenu, timecode, type IconName, type MenuItem } from "./ui";

const RULER = 30;
const HEAD_W = 200;
const TRACK_H = { video: 56, audio: 52 } as const;
const COLORS: Record<string, string> = {
  video: "#8e7cc3",
  audio: "#4caf6a",
  image: "#c9a04a",
  text: "#c97a9a",
  solid: "#c97a9a",
  adjust: "#7f9fbf",
  nest: "#5fa8a0",
};

let canvas: HTMLCanvasElement;
let ctx: CanvasRenderingContext2D;
let lanes: HTMLElement;
let recBtn: HTMLButtonElement;
let heads: HTMLElement;
let headsInner: HTMLElement;
let tcEl: HTMLElement;
let emptyHint: HTMLElement;
let toolBtns: Record<string, HTMLButtonElement> = {};

export const TL = {
  pps: 40, // pixels per second
  scrollX: 0, // seconds at left edge
  scrollY: 0,
};

let dirty = true;
let snapLine: number | null = null;
let razorX: number | null = null;
let marquee: { x0: number; y0: number; x1: number; y1: number } | null = null;
let ghost: { trackId: string; start: number; dur: number; kind: string }[] = [];

export function invalidateTimeline() {
  dirty = true;
}

// ------------------------------------------------------------ geometry

interface Row {
  track: Track;
  y: number; // content y (before scroll), lane top
  h: number;
}

function rows(): Row[] {
  let y = 0;
  return S.project.tracks.map((tr) => {
    const r = { track: tr, y, h: TRACK_H[tr.kind] };
    y += r.h;
    return r;
  });
}

const xOf = (time: number) => (time - TL.scrollX) * TL.pps;
const tOf = (x: number) => x / TL.pps + TL.scrollX;
const rowAtY = (y: number): Row | undefined => rows().find((r) => y >= RULER + r.y - TL.scrollY && y < RULER + r.y - TL.scrollY + r.h);

function localXY(e: { clientX: number; clientY: number }): [number, number] {
  const r = canvas.getBoundingClientRect();
  return [e.clientX - r.left, e.clientY - r.top];
}

// ------------------------------------------------------------ build

/** Breadcrumb of open nested sequences: main sequence › nest › nest. Clicking a level closes the ones below it. */
let crumbs: HTMLElement;
let tlName: HTMLElement;
function buildCrumbs() {
  const trail = nestTrail();
  crumbs.hidden = trail.length === 0;
  crumbs.replaceChildren(
    ...trail.flatMap((name, i) => {
      const last = i === trail.length - 1;
      const el = last
        ? h("span", { class: "tl-crumb on", "aria-current": "page" }, name || t("untitled"))
        : h("button", { class: "tl-crumb", title: i === trail.length - 2 ? t("nest.back") : name, onclick: () => leaveNest(i) }, name || t("untitled"));
      return i ? [h("span", { class: "tl-crumb-sep", "aria-hidden": "true" }, "›"), el] : [el];
    }),
  );
}
function leaveNest(depth: number) {
  if (S.playing) pause();
  exitNest(depth);
}

/** Opens a nest clip for editing (double-click in the timeline). */
export function openNest(c: Clip) {
  if (c.kind !== "nest") return;
  if (S.playing) pause();
  enterNest(c);
}

export function buildTimeline(host: HTMLElement) {
  tcEl = h("span", { class: "tc tc-blue tc-big", title: "Playhead" }, "00:00:00:00");
  crumbs = h("nav", { class: "tl-crumbs", "aria-label": "Sequence" });
  tlName = h("span", { class: "tl-switch-name" });
  const tlSwitch = h(
    "button",
    {
      class: "tl-switch",
      title: t("tls.switch"),
      onclick: (e: MouseEvent) => {
        const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
        timelineMenu(r.left, r.bottom + 4);
      },
    },
    icon("film", 13),
    tlName,
    icon("chevronDown", 12),
  );
  const tool = (name: Tool, ic: IconName, labelKey: I18nKey, cmd: Cmd) => {
    const title = () => {
      const key = keyLabel(cmd);
      return key ? `${t(labelKey)} (${key})` : t(labelKey);
    };
    const b = iconButton(ic, title(), () => {
      S.tool = name;
      emit("tool");
    });
    // the keymap or the language can change at any time
    on("lang", () => {
      b.title = title();
      b.setAttribute("aria-label", title());
    });
    toolBtns[name] = b;
    return b;
  };
  const snapBtn = iconButton("magnet", t("tl.snap"), () => {
    S.snap = !S.snap;
    emit("tool");
  });
  const linkBtn = iconButton("link", t("tl.linked"), () => {
    S.linkedSelection = !S.linkedSelection;
    emit("tool");
  });
  toolBtns.snap = snapBtn;
  toolBtns.link = linkBtn;
  // records the screen and sound with the Record tab's settings, straight onto the timeline at the playhead
  recBtn = iconButton("circle", t("tl.rec"), () => document.dispatchEvent(new CustomEvent("nv:recToggle")), "tl-rec");
  const bar = h(
    "div",
    { class: "tl-bar" },
    h("div", { class: "tl-bar-tc", style: `width:${HEAD_W}px` }, tcEl),
    h(
      "div",
      { class: "tl-tools" },
      tool("select", "pointer", "tool.select", "toolSelect"),
      tool("trim", "trim", "tool.trim", "toolTrim"),
      tool("blade", "razor", "tool.blade", "toolBlade"),
      h("span", { class: "vsep" }),
      tool("ripple", "ripple", "tool.ripple", "toolRipple"),
      tool("roll", "roll", "tool.roll", "toolRoll"),
      tool("slip", "slip", "tool.slip", "toolSlip"),
      tool("slide", "slide", "tool.slide", "toolSlide"),
      tool("rate", "rate", "tool.rate", "toolRate"),
      h("span", { class: "vsep" }),
      iconButton("type", t("tl.text"), () => document.dispatchEvent(new CustomEvent("nv:addText"))),
      recBtn,
      h("span", { class: "vsep" }),
      snapBtn,
      linkBtn,
      h("span", { class: "vsep" }),
      iconButton("fitWidth", t("tl.zoomFit"), () => zoomToFit()),
    ),
    tlSwitch,
    crumbs,
  );
  headsInner = h("div", { class: "tl-heads-inner" });
  heads = h("div", { class: "tl-heads", style: `width:${HEAD_W}px` }, h("div", { class: "tl-heads-ruler", style: `height:${RULER}px` }), headsInner);
  canvas = h("canvas", { class: "tl-canvas" });
  ctx = canvas.getContext("2d")!;
  emptyHint = h("div", { class: "tl-empty" }, t("tl.empty"));
  lanes = h("div", { class: "tl-canvas-wrap" }, canvas, emptyHint, buildVBar());
  host.append(bar, h("div", { class: "tl-body" }, heads, h("div", { class: "tl-lanes" }, lanes, buildHBar()), buildMeters()));

  new ResizeObserver(() => (dirty = true)).observe(lanes);
  canvas.addEventListener("pointerdown", onDown);
  canvas.addEventListener("pointermove", onHover);
  canvas.addEventListener("pointerleave", () => {
    razorX = null;
    dirty = true;
  });
  canvas.addEventListener("wheel", onWheel, { passive: false });
  canvas.addEventListener("contextmenu", onContext);
  canvas.addEventListener("dblclick", (e) => {
    const [x, y] = localXY(e);
    const mk = y < RULER ? hitMarker(x, y) : null;
    if (mk) return renameMarker(mk);
    const hit = y > RULER ? hitClip(x, y) : null;
    if (hit?.clip.kind === "nest") openNest(hit.clip);
  });
  headsInner.addEventListener("wheel", onWheel, { passive: false });

  on("project", () => {
    buildHeads();
    buildCrumbs();
    tlName.textContent = `${currentTimelineName()} · ${S.project.seq.width}×${S.project.seq.height} · ${S.project.seq.fps}`;
    emptyHint.hidden = S.project.clips.length > 0;
    dirty = true;
  });
  on("time", () => {
    tcEl.textContent = timecode(S.time, S.project.seq.fps);
    if (S.playing) followPlayhead();
    dirty = true;
  });
  on("selection", () => (dirty = true));
  on("view", () => (dirty = true));
  // the Record tab, while a recording grows on the timeline
  document.addEventListener("nv:recTick", () => (dirty = true));
  on("media", () => (dirty = true));
  on("tool", () => {
    for (const k of ["select", "trim", "blade", "ripple", "roll", "slip", "slide", "rate"]) toolBtns[k]?.classList.toggle("on", S.tool === k);
    toolBtns.snap.classList.toggle("on", S.snap);
    toolBtns.link.classList.toggle("on", S.linkedSelection);
    canvas.style.cursor = S.tool === "blade" ? "crosshair" : "default";
  });
  on("lang", buildHeads);
  emit("tool");
  buildHeads();
  const loop = () => {
    requestAnimationFrame(loop);
    if (dirty) {
      dirty = false;
      draw();
      updateBars();
    }
  };
  loop();
}

function followPlayhead() {
  const w = lanes.clientWidth;
  const x = xOf(S.time);
  if (x > w - 40 || x < 0) {
    TL.scrollX = Math.max(0, S.time - 40 / TL.pps);
  }
}

export function zoomToFit() {
  const d = Math.max(10, sequenceDuration(S.project));
  TL.pps = Math.max(0.5, (lanes.clientWidth - 40) / d);
  TL.scrollX = 0;
  dirty = true;
}

export function zoomBy(f: number, aroundX?: number) {
  const ax = aroundX ?? xOf(S.time);
  const at = tOf(ax);
  TL.pps = Math.min(2000, Math.max(0.2, TL.pps * f));
  TL.scrollX = Math.max(0, at - ax / TL.pps);
  dirty = true;
}

function buildHeads() {
  headsInner.replaceChildren();
  for (const r of rows()) {
    const tr = r.track;
    const vis = tr.kind === "video";
    const label = h("span", { class: "th-label", title: t("tl.rename") }, tr.label ?? "");
    label.addEventListener("dblclick", () => renameTrack(tr, label));
    const row = h(
      "div",
      { class: `th th-${tr.kind}${tr.locked ? " locked" : ""}`, style: `height:${r.h}px` },
      h("div", { class: "th-id" }, h("span", { class: "th-name" }, tr.name), label),
      h(
        "div",
        { class: "th-btns" },
        vis
          ? null
          : h("button", { class: `tbtn${tr.solo ? " on" : ""}`, title: t("tl.solo"), "aria-pressed": !!tr.solo, onclick: () => edit(() => (tr.solo = !tr.solo)) }, "S"),
        iconButton(
          vis ? (tr.hidden ? "eyeOff" : "eye") : tr.muted ? "mute" : "volume",
          vis ? t("tl.hide") : t("tl.mute"),
          () =>
            edit(() => {
              if (vis) tr.hidden = !tr.hidden;
              else tr.muted = !tr.muted;
            }),
          (vis ? tr.hidden : tr.muted) ? "off" : "",
        ),
        iconButton(tr.locked ? "lock" : "unlock", t("tl.lock"), () => edit(() => (tr.locked = !tr.locked)), tr.locked ? "on" : ""),
      ),
    );
    row.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      trackMenu(e.clientX, e.clientY, tr);
    });
    headsInner.append(row);
  }
  headsInner.style.transform = `translateY(${-TL.scrollY}px)`;
}

function renameTrack(tr: Track, el: HTMLElement) {
  const input = h("input", { class: "th-input", value: tr.label ?? "", spellcheck: false }) as HTMLInputElement;
  el.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (apply: boolean) => {
    if (done) return;
    done = true;
    if (apply && input.value.trim() !== (tr.label ?? "")) edit(() => (tr.label = input.value.trim()));
    else buildHeads();
  };
  input.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") finish(true);
    if (e.key === "Escape") finish(false);
  });
  input.addEventListener("blur", () => finish(true));
}

function trackMenu(x: number, y: number, tr: Track) {
  const hasClips = S.project.clips.some((c) => c.trackId === tr.id);
  showMenu(x, y, [
    { label: t("seq.addVideoTrack"), run: () => edit(() => addTrack("video")) },
    { label: t("seq.addAudioTrack"), run: () => edit(() => addTrack("audio")) },
    { sep: true },
    {
      label: t("tl.deleteTrack"),
      disabled: S.project.tracks.filter((x2) => x2.kind === tr.kind).length <= 1,
      run: () =>
        edit(() => {
          if (hasClips) S.project.clips = S.project.clips.filter((c) => c.trackId !== tr.id);
          S.project.tracks = S.project.tracks.filter((x2) => x2.id !== tr.id);
        }),
    },
  ]);
}

// ------------------------------------------------------------ drawing

function mix(hex: string, other: string, a: number) {
  const p = (s: string) => {
    const n = parseInt(s.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  };
  const x = p(hex),
    y = p(other);
  return `rgb(${x.map((v, i) => Math.round(v * a + y[i] * (1 - a))).join(",")})`;
}

function niceStep(): { major: number; minor: number } {
  const fps = S.project.seq.fps;
  const cands = [1 / fps, 2 / fps, 5 / fps, 10 / fps, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200, 1800, 3600];
  const major = cands.find((c) => c * TL.pps >= 90) ?? 3600;
  const minor = major >= 1 ? major / (major % 5 === 0 || major === 10 ? 5 : 4) : major / 2;
  return { major, minor };
}

function rulerLabel(time: number, major: number): string {
  const fps = S.project.seq.fps;
  if (major < 1) return timecode(time, fps);
  const s = Math.round(time);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
}

function draw() {
  const dpr = devicePixelRatio || 1;
  const w = lanes.clientWidth,
    hgt = lanes.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(hgt * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(hgt * dpr);
    canvas.style.width = `${w}px`;
    canvas.style.height = `${hgt}px`;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = "#1b1b1b";
  ctx.fillRect(0, 0, w, hgt);
  const rs = rows();
  const p = S.project;

  // lanes
  for (const r of rs) {
    const y = RULER + r.y - TL.scrollY;
    if (y > hgt || y + r.h < RULER) continue;
    ctx.fillStyle = r.track.kind === "video" ? "#1f1f1f" : "#1d1f1d";
    ctx.fillRect(0, y, w, r.h);
    ctx.fillStyle = "#2a2a2a";
    ctx.fillRect(0, y + r.h - 1, w, 1);
    if (r.track.locked) {
      ctx.fillStyle = "rgba(0,0,0,0.25)";
      ctx.fillRect(0, y, w, r.h - 1);
    }
  }
  // divider between video and audio tracks
  const firstAudio = rs.find((r) => r.track.kind === "audio");
  if (firstAudio) {
    ctx.fillStyle = "#3a3a3a";
    ctx.fillRect(0, RULER + firstAudio.y - TL.scrollY - 1, w, 2);
  }

  // pauses found by Remove silences, before they are cut
  if (silencePreview) {
    ctx.fillStyle = "rgba(229,83,75,0.22)";
    for (const [a, b] of silencePreview) ctx.fillRect(xOf(a), RULER, Math.max(1, (b - a) * TL.pps), hgt - RULER);
    ctx.fillStyle = "rgba(229,83,75,0.8)";
    for (const [a, b] of silencePreview) ctx.fillRect(xOf(a), RULER, Math.max(1, (b - a) * TL.pps), 2);
  }

  // a recording in progress: it lands here when it stops
  recBtn.classList.toggle("on", rec.recording && rec.onTimeline);
  recBtn.title = rec.recording && rec.onTimeline ? t("tl.recStop") : t("tl.rec");
  if (rec.recording && rec.onTimeline) {
    const a = xOf(rec.start),
      b = Math.max(a + 2, xOf(rec.start + rec.elapsed));
    ctx.fillStyle = "rgba(229,83,75,0.14)";
    ctx.fillRect(a, RULER, b - a, hgt - RULER);
    ctx.fillStyle = "rgba(229,83,75,0.9)";
    ctx.fillRect(a, RULER, b - a, 3);
    ctx.fillRect(b - 1, RULER, 2, hgt - RULER);
    const s = Math.floor(rec.elapsed);
    const lab = `REC ${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
    ctx.font = "600 11px Inter Variable, Segoe UI, sans-serif";
    ctx.textBaseline = "top";
    ctx.fillStyle = "#ff8a83";
    if (b - a > ctx.measureText(lab).width + 12) ctx.fillText(lab, a + 6, RULER + 7);
  }

  // in/out
  const inP = p.inPoint,
    outP = p.outPoint;
  if (inP !== null || outP !== null) {
    const a = xOf(inP ?? 0),
      b = outP !== null ? xOf(outP) : w;
    ctx.fillStyle = "rgba(45,140,235,0.07)";
    ctx.fillRect(a, RULER, b - a, hgt - RULER);
  }

  // clips
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, RULER, w, hgt - RULER);
  ctx.clip();
  const t0 = tOf(0),
    t1 = tOf(w);
  for (const r of rs) {
    const y = RULER + r.y - TL.scrollY;
    if (y > hgt || y + r.h < RULER) continue;
    for (const c of p.clips) {
      if (c.trackId !== r.track.id || clipEnd(c) < t0 || c.start > t1) continue;
      drawClip(c, y + 2, r.h - 5, r.track);
    }
  }
  for (const w of transitionWindows(p)) {
    const clip = w.b ?? w.a!;
    const r = rs.find((x) => x.track.id === clip.trackId);
    if (!r) continue;
    const ty = RULER + r.y - TL.scrollY + 2;
    const th = r.h - 5;
    const xa = xOf(w.start),
      xb = Math.max(xa + 8, xOf(w.end));
    const sel = S.selTx === w.tr.id;
    ctx.fillStyle = "rgba(230,230,230,0.28)";
    ctx.fillRect(xa, ty + 15, xb - xa, th - 15);
    ctx.strokeStyle = "rgba(255,255,255,0.55)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(xa, ty + th);
    ctx.lineTo(xb, ty + 15);
    ctx.stroke();
    ctx.strokeStyle = sel ? "#2d8ceb" : "rgba(255,255,255,0.8)";
    ctx.lineWidth = sel ? 2 : 1;
    ctx.strokeRect(xa + 0.5, ty + 15.5, xb - xa - 1, th - 16);
    if (xb - xa > 40) {
      ctx.fillStyle = "#f0f0f0";
      ctx.font = '600 10px "Inter Variable", sans-serif';
      ctx.textBaseline = "top";
      const label = TRANSITIONS.find((x) => x.kind === w.tr.kind)?.label ?? w.tr.kind;
      ctx.fillText(label, xa + 4, ty + 18, xb - xa - 8);
    }
  }
  if (libTarget) {
    const r = rs.find((x) => x.track.id === libTarget!.trackId);
    if (r) {
      const ty = RULER + r.y - TL.scrollY + 2;
      ctx.strokeStyle = "#2d8ceb";
      ctx.lineWidth = 2;
      if (libTarget.cut !== undefined) {
        const cx = xOf(libTarget.cut);
        ctx.fillStyle = "rgba(45,140,235,0.3)";
        ctx.fillRect(cx - 10, ty, 20, r.h - 5);
        ctx.strokeRect(cx - 10, ty, 20, r.h - 5);
      } else if (libTarget.clip) {
        const c = libTarget.clip;
        ctx.fillStyle = "rgba(45,140,235,0.18)";
        ctx.fillRect(xOf(c.start), ty, c.dur * TL.pps, r.h - 5);
        ctx.strokeRect(xOf(c.start) + 1, ty + 1, c.dur * TL.pps - 2, r.h - 7);
      }
    }
  }
  for (const g of ghost) {
    const r = rs.find((x) => x.track.id === g.trackId);
    if (!r) continue;
    const y = RULER + r.y - TL.scrollY + 2;
    ctx.fillStyle = "rgba(255,255,255,0.12)";
    ctx.strokeStyle = COLORS[g.kind] ?? "#fff";
    ctx.lineWidth = 1.5;
    const x = xOf(g.start);
    ctx.fillRect(x, y, g.dur * TL.pps, r.h - 5);
    ctx.strokeRect(x + 0.75, y + 0.75, g.dur * TL.pps - 1.5, r.h - 6.5);
  }
  if (marquee) {
    const x = Math.min(marquee.x0, marquee.x1),
      y = Math.min(marquee.y0, marquee.y1);
    ctx.fillStyle = "rgba(45,140,235,0.12)";
    ctx.strokeStyle = "#2d8ceb";
    ctx.lineWidth = 1;
    ctx.fillRect(x, y, Math.abs(marquee.x1 - marquee.x0), Math.abs(marquee.y1 - marquee.y0));
    ctx.strokeRect(x + 0.5, y + 0.5, Math.abs(marquee.x1 - marquee.x0), Math.abs(marquee.y1 - marquee.y0));
  }
  ctx.restore();

  // ruler
  ctx.fillStyle = "#232323";
  ctx.fillRect(0, 0, w, RULER);
  ctx.fillStyle = "#333";
  ctx.fillRect(0, RULER - 1, w, 1);
  const { major, minor } = niceStep();
  ctx.font = '10px "Inter Variable", sans-serif';
  ctx.textBaseline = "top";
  const startMinor = Math.floor(t0 / minor) * minor;
  for (let tt = startMinor; tt <= t1; tt += minor) {
    const x = Math.round(xOf(tt)) + 0.5;
    const isMajor = Math.abs(tt / major - Math.round(tt / major)) < 1e-6;
    ctx.fillStyle = isMajor ? "#7a7a7a" : "#4a4a4a";
    ctx.fillRect(x - 0.5, isMajor ? RULER - 12 : RULER - 6, 1, isMajor ? 11 : 5);
    if (isMajor) {
      ctx.fillStyle = "#9a9a9a";
      ctx.fillText(rulerLabel(tt, major), x + 4, 5);
    }
  }
  if (inP !== null || outP !== null) {
    const a = xOf(inP ?? 0),
      b = outP !== null ? xOf(outP) : w;
    ctx.fillStyle = "rgba(45,140,235,0.45)";
    ctx.fillRect(a, RULER - 4, b - a, 3);
  }
  drawMarkers(w, hgt);

  // snap line
  if (snapLine !== null) {
    const x = Math.round(xOf(snapLine)) + 0.5;
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, RULER);
    ctx.lineTo(x, hgt);
    ctx.stroke();
  }
  if (razorX !== null && S.tool === "blade") {
    ctx.strokeStyle = "rgba(255,255,255,0.7)";
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(razorX + 0.5, RULER);
    ctx.lineTo(razorX + 0.5, hgt);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  for (const lab of [dragLabel, hoverLabel]) {
    if (!lab) continue;
    ctx.font = '600 11px "Inter Variable", sans-serif';
    const tw = ctx.measureText(lab.text).width + 12;
    const lx = Math.min(lab.x + 12, w - tw - 4);
    const ly = Math.max(RULER + 4, lab.y - 28);
    ctx.fillStyle = "rgba(20,20,20,0.92)";
    ctx.strokeStyle = "#2d8ceb";
    ctx.beginPath();
    ctx.roundRect(lx, ly, tw, 20, 3);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#e8e8e8";
    ctx.textBaseline = "middle";
    ctx.fillText(lab.text, lx + 6, ly + 10.5);
  }

  // playhead
  const px = Math.round(xOf(S.time)) + 0.5;
  ctx.strokeStyle = "#2d8ceb";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(px, RULER - 10);
  ctx.lineTo(px, hgt);
  ctx.stroke();
  ctx.fillStyle = "#2d8ceb";
  ctx.beginPath();
  ctx.moveTo(px - 6, 2);
  ctx.lineTo(px + 6, 2);
  ctx.lineTo(px + 6, RULER - 14);
  ctx.lineTo(px, RULER - 8);
  ctx.lineTo(px - 6, RULER - 14);
  ctx.closePath();
  ctx.fill();
}

function drawClip(c: Clip, y: number, hh: number, tr: Track) {
  const x0 = xOf(c.start);
  const wd = Math.max(1, c.dur * TL.pps);
  const color = COLORS[c.kind] ?? "#888";
  const sel = S.selClips.has(c.id);
  const media = mediaById(c.mediaId);
  const r = media ? rt(media.id) : null;
  const offline = !!r?.offline;
  const off = tr.kind === "video" ? tr.hidden : !audible(S.project, tr);

  ctx.save();
  ctx.beginPath();
  ctx.roundRect(x0, y, wd, hh, 3);
  ctx.clip();
  ctx.fillStyle = offline ? "#5a2020" : mix(color, "#1b1b1b", off ? 0.25 : 0.42);
  ctx.fillRect(x0, y, wd, hh);
  const labelH = 15;

  // thumbnails (video / still)
  if (r && (c.kind === "video" || c.kind === "image") && r.thumbs.length && hh > 30) {
    const img0 = r.thumbs.find((i) => i.complete && i.naturalWidth > 0);
    if (img0) {
      const th = hh - labelH;
      const tw = (img0.naturalWidth / img0.naturalHeight) * th;
      const left = Math.max(x0, 0);
      const right = Math.min(x0 + wd, lanes.clientWidth);
      const first = Math.floor((left - x0) / tw);
      ctx.globalAlpha = off ? 0.35 : 0.85;
      for (let i = first; x0 + i * tw < right; i++) {
        const tx = x0 + i * tw;
        let img = img0;
        if (c.kind === "video" && media && media.duration > 0) {
          const src = c.in + ((tx + tw / 2 - x0) / TL.pps) * c.speed;
          const idx = Math.min(r.thumbs.length - 1, Math.max(0, Math.floor((src / media.duration) * r.thumbs.length)));
          const cand = r.thumbs[idx];
          if (cand.complete && cand.naturalWidth > 0) img = cand;
        }
        ctx.drawImage(img, tx, y + labelH, tw, th);
      }
      ctx.globalAlpha = 1;
    }
  }
  // waveform
  if (r?.peaks && c.kind === "audio" && hh > 20) {
    const peaks = r.peaks;
    const mid = y + labelH + (hh - labelH) / 2;
    const amp = (hh - labelH - 4) / 2;
    ctx.fillStyle = off ? "rgba(180,230,190,0.25)" : "rgba(200,245,210,0.75)";
    const left = Math.max(x0, 0);
    const right = Math.min(x0 + wd, lanes.clientWidth);
    for (let px = Math.floor(left); px < right; px++) {
      const srcA = c.in + ((px - x0) / TL.pps) * c.speed;
      const srcB = c.in + ((px + 1 - x0) / TL.pps) * c.speed;
      const ia = Math.max(0, Math.floor(srcA * 100));
      const ib = Math.min(peaks.length, Math.max(ia + 1, Math.floor(srcB * 100)));
      let m = 0;
      for (let i = ia; i < ib; i++) m = Math.max(m, peaks[i]);
      const v = (m / 255) * amp;
      if (v > 0.3) ctx.fillRect(px, mid - v, 1, v * 2);
    }
  }
  if (c.kind === "solid") {
    ctx.fillStyle = c.color ?? "#fff";
    ctx.fillRect(x0, y + labelH, wd, hh - labelH);
  }
  // label strip
  ctx.fillStyle = offline ? "#a33" : mix(color, "#1b1b1b", off ? 0.45 : 0.9);
  ctx.fillRect(x0, y, wd, labelH);
  if (wd > 24) {
    ctx.fillStyle = "#121212";
    ctx.font = '600 10.5px "Inter Variable", sans-serif';
    ctx.textBaseline = "middle";
    const name = c.speed !== 1 ? `${c.name}  ${Math.round(c.speed * 100)}%` : c.name;
    ctx.fillText(name, Math.max(x0, 0) + 6, y + labelH / 2 + 0.5, Math.max(10, wd - 12));
  }
  // fade ramps (shaded triangles) and the fx badge
  for (const [len, atStart] of [[c.fadeIn ?? 0, true], [c.fadeOut ?? 0, false]] as const) {
    if (len <= 0) continue;
    const fx0 = atStart ? x0 : x0 + wd;
    const fx1 = atStart ? xOf(c.start + len) : xOf(clipEnd(c) - len);
    ctx.fillStyle = "rgba(0,0,0,0.38)";
    ctx.beginPath();
    ctx.moveTo(fx0, y + hh);
    ctx.lineTo(fx1, y);
    ctx.lineTo(fx0, y);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = "rgba(255,255,255,0.7)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(fx0, y + hh);
    ctx.lineTo(fx1, y);
    ctx.stroke();
  }
  if (c.fx?.length && wd > 46) {
    ctx.font = '700 9.5px "Inter Variable", sans-serif';
    const bx = x0 + wd - 22;
    ctx.fillStyle = "rgba(0,0,0,0.55)";
    ctx.fillRect(bx, y + 2, 18, labelH - 4);
    ctx.fillStyle = c.fx.some((e) => e.on) ? "#ffd27a" : "#8c8c8c";
    ctx.textBaseline = "middle";
    ctx.fillText("fx", bx + 4, y + labelH / 2 + 0.5);
  }
  // keyframes along the bottom
  const keys = keyframeTimes(c);
  if (keys.length) {
    const ky = y + hh - 6;
    for (const k of keys) {
      const kx = xOf(localToTimeline(c, k));
      if (kx < x0 - 1 || kx > x0 + wd + 1) continue;
      diamond(kx, ky, 4, "#ffffff");
    }
  }
  ctx.restore();
  // outline
  ctx.strokeStyle = sel ? "#2d8ceb" : "rgba(0,0,0,0.5)";
  ctx.lineWidth = sel ? 2 : 1;
  ctx.beginPath();
  ctx.roundRect(x0 + 0.5, y + 0.5, wd - 1, hh - 1, 3);
  ctx.stroke();
  if ((sel || hoverClip === c.id) && wd > 40) {
    for (const [hx] of fadeHandles(c)) {
      ctx.fillStyle = "#ffffff";
      ctx.strokeStyle = "#111";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(hx, y + 5, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }
}

/** Screen x of the fade-in and fade-out handles. */
function fadeHandles(c: Clip): [number, "in" | "out"][] {
  return [
    [xOf(c.start + (c.fadeIn ?? 0)) + ((c.fadeIn ?? 0) > 0 ? 0 : 6), "in"],
    [xOf(clipEnd(c) - (c.fadeOut ?? 0)) - ((c.fadeOut ?? 0) > 0 ? 0 : 6), "out"],
  ];
}

function diamond(x: number, y: number, r: number, fill: string) {
  ctx.fillStyle = fill;
  ctx.strokeStyle = "#111";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(x, y - r);
  ctx.lineTo(x + r, y);
  ctx.lineTo(x, y + r);
  ctx.lineTo(x - r, y);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
}

// ------------------------------------------------------------ hit testing

interface Hit {
  clip: Clip;
  row: Row;
  zone: "body" | "left" | "right";
}

function hitClip(x: number, y: number): Hit | null {
  const row = rowAtY(y);
  if (!row) return null;
  const time = tOf(x);
  const edgeT = 6 / TL.pps;
  // at a cut both edges are in reach: the clip the pointer is actually over wins, then the nearer edge
  let best: Hit | null = null;
  let bestScore = Infinity;
  for (const c of S.project.clips) {
    if (c.trackId !== row.track.id) continue;
    const s = c.start,
      e = clipEnd(c);
    if (time < s - edgeT || time > e + edgeT) continue;
    const inside = time >= s && time <= e;
    const wpx = c.dur * TL.pps;
    const ds = Math.abs(time - s),
      de = Math.abs(time - e);
    let zone: Hit["zone"] = "body";
    let dist = 0;
    if (wpx > 14 && ds <= edgeT && ds <= de) [zone, dist] = ["left", ds];
    else if (wpx > 14 && de <= edgeT) [zone, dist] = ["right", de];
    else if (!inside) continue;
    const score = (inside ? 0 : 1000) + dist;
    if (score < bestScore) {
      bestScore = score;
      best = { clip: c, row, zone };
    }
  }
  return best;
}

type Action = { kind: "move" } | { kind: "trim"; mode: TrimMode; side: "left" | "right" | "body" };

/** What a press at (x, y) on a clip does with the current tool (Resolve's Trim tool picks by zone). */
function actionFor(hit: Hit, x: number, y: number): Action {
  const edge = hit.zone === "body" ? null : hit.zone;
  const tool = S.tool;
  if (tool === "trim") {
    if (edge) {
      const edgeX = xOf(edge === "left" ? hit.clip.start : clipEnd(hit.clip));
      const n = neighbor(hit.clip, edge);
      return { kind: "trim", mode: n && Math.abs(x - edgeX) <= 3 ? "roll" : "ripple", side: edge };
    }
    const top = RULER + hit.row.y - TL.scrollY + 2;
    return { kind: "trim", mode: y < top + 15 ? "slide" : "slip", side: "body" };
  }
  if (edge) {
    if (tool === "ripple" || tool === "roll" || tool === "rate") return { kind: "trim", mode: tool, side: edge };
    return { kind: "trim", mode: "trim", side: edge };
  }
  if (tool === "slip" || tool === "slide") return { kind: "trim", mode: tool, side: "body" };
  return { kind: "move" };
}

const MODE_CURSOR: Record<TrimMode, string> = { trim: "ew-resize", ripple: "ew-resize", roll: "col-resize", slip: "ew-resize", slide: "move", rate: "ew-resize" };
let hoverLabel: { x: number; y: number; text: string } | null = null;

function onHover(e: PointerEvent) {
  const [x, y] = localXY(e);
  if (S.tool === "blade") {
    razorX = x;
    dirty = true;
    return;
  }
  if (e.buttons) return;
  const hc = y >= RULER ? hitClip(x, y)?.clip.id ?? null : null;
  if (hc !== hoverClip) {
    hoverClip = hc;
    dirty = true;
  }
  if (hitFadeHandle(x, y)) {
    canvas.style.cursor = "ew-resize";
    return;
  }
  const prev = hoverLabel;
  hoverLabel = null;
  if (y < RULER) {
    canvas.style.cursor = "default";
  } else {
    const hit = hitClip(x, y);
    const act = hit ? actionFor(hit, x, y) : null;
    canvas.style.cursor = act?.kind === "trim" ? MODE_CURSOR[act.mode] : "default";
    if (act?.kind === "trim" && act.mode !== "trim") hoverLabel = { x, y, text: t(`tool.${act.mode}` as const) };
  }
  if (prev || hoverLabel) dirty = true;
}

// ------------------------------------------------------------ markers

const MK_TOP = RULER - 14;

function drawMarkers(w: number, hgt: number) {
  const list = markers();
  if (!list.length) return;
  ctx.font = '600 10px "Inter Variable", sans-serif';
  ctx.textBaseline = "middle";
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    const x = Math.round(xOf(m.t)) + 0.5;
    if (x < -200 || x > w + 10) continue;
    // a faint line through the lanes so chapter boundaries read on the clips
    ctx.fillStyle = m.color + "55";
    ctx.fillRect(x - 0.5, RULER, 1, hgt - RULER);
    // flag: pentagon pointing down at the time
    ctx.fillStyle = m.color;
    ctx.beginPath();
    ctx.moveTo(x - 5, MK_TOP);
    ctx.lineTo(x + 5, MK_TOP);
    ctx.lineTo(x + 5, MK_TOP + 8);
    ctx.lineTo(x, MK_TOP + 13);
    ctx.lineTo(x - 5, MK_TOP + 8);
    ctx.closePath();
    ctx.fill();
    // name until the next marker
    const nx = i + 1 < list.length ? xOf(list[i + 1].t) : w;
    const room = nx - x - 12;
    if (room > 24) {
      ctx.fillStyle = "#e6e6e6";
      ctx.fillText(m.name, x + 8, MK_TOP + 5, room);
    }
  }
  ctx.textBaseline = "top";
}

function hitMarker(x: number, y: number): Marker | null {
  if (y < MK_TOP - 2 || y > RULER) return null;
  let best: Marker | null = null;
  let bd = 7;
  for (const m of markers()) {
    const d = Math.abs(xOf(m.t) - x);
    if (d < bd) {
      bd = d;
      best = m;
    }
  }
  return best;
}

function markerDrag(e: PointerEvent, m: Marker) {
  const before = snapshot();
  const [x0] = localXY(e);
  const t0 = m.t;
  let moved = false;
  const live = () => S.project.markers?.find((y) => y.id === m.id);
  const move = (ev: PointerEvent) => {
    const [x] = localXY(ev);
    if (!moved && Math.abs(x - x0) < 3) return;
    moved = true;
    const mk = live();
    if (!mk) return;
    mk.t = Math.max(0, snapTime(t0 + (x - x0) / TL.pps, new Set()));
    dragLabel = { x, y: RULER + 10, text: `${mk.name}  ${timecode(mk.t, S.project.seq.fps)}` };
    dirty = true;
  };
  const up = () => {
    canvas.removeEventListener("pointermove", move);
    canvas.removeEventListener("pointerup", up);
    dragLabel = null;
    snapLine = null;
    if (moved) commit(before);
    else setTime(m.t);
    dirty = true;
    emit("project");
  };
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerup", up);
}

function markerMenu(e: MouseEvent, m: Marker) {
  showMenu(e.clientX, e.clientY, [
    { label: t("marker.rename"), run: () => renameMarker(m) },
    { label: t("marker.color"), swatches: MARKER_COLORS.map((c) => ({ color: c, on: c === m.color, run: () => setMarkerColor(m, c) })) },
    { sep: true },
    { label: t("marker.delete"), run: () => deleteMarker(m) },
  ]);
}

// ------------------------------------------------------------ snapping

function snapTime(time: number, exclude: Set<string>, candidates?: number[]): number {
  snapLine = null;
  if (!S.snap) return Math.round(time * S.project.seq.fps) / S.project.seq.fps;
  const thr = 8 / TL.pps;
  const pts = candidates ?? [...editPoints(exclude), ...markers().map((m) => m.t), S.time, ...(S.project.inPoint !== null ? [S.project.inPoint] : []), ...(S.project.outPoint !== null ? [S.project.outPoint] : [])];
  let best = time,
    bd = thr;
  for (const p of pts) {
    const d = Math.abs(p - time);
    if (d < bd) {
      bd = d;
      best = p;
    }
  }
  if (best !== time) snapLine = best;
  return best === time ? Math.round(time * S.project.seq.fps) / S.project.seq.fps : best;
}

// ------------------------------------------------------------ interaction

function onDown(e: PointerEvent) {
  const [x, y] = localXY(e);
  if (e.button === 1) return startPanDrag(e);
  if (e.button !== 0) return;
  canvas.setPointerCapture(e.pointerId);
  if (y < RULER) {
    const mk = hitMarker(x, y);
    return mk ? markerDrag(e, mk) : scrubDrag(e);
  }
  if (S.tool === "blade") {
    const hit = hitClip(x, y);
    if (hit) {
      const time = snapTime(tOf(x), new Set());
      edit(() => {
        if (e.shiftKey) {
          for (const c of [...S.project.clips]) if (time > c.start && time < clipEnd(c) && !trackById(c.trackId)?.locked) splitLinked(c, time);
        } else splitLinked(hit.clip, time);
      });
      snapLine = null;
    }
    return;
  }
  if (S.tool === "select" || S.tool === "trim") {
    const fh = hitFadeHandle(x, y);
    if (fh) return fadeDrag(e, fh.clip, fh.side);
    // with the Trim tool the cut under a transition is still trimmable; the transition is a Selection-tool target
    const th = S.tool === "select" ? hitTransition(x, y) : null;
    if (th) return transitionPress(e, th);
  }
  const hit = hitClip(x, y);
  if (S.selTx) {
    S.selTx = null;
    emit("selection");
  }
  if (!hit) return marqueeDrag(e);
  if (trackById(hit.clip.trackId)?.locked) return;
  if (e.altKey && hit.zone === "body") {
    // Alt-click selects one side of a linked pair; Alt-drag duplicates
    S.selClips.clear();
    S.selClips.add(hit.clip.id);
    emit("selection");
  } else if (!S.selClips.has(hit.clip.id) || e.shiftKey || e.ctrlKey) {
    selectClip(hit.clip, e.shiftKey || e.ctrlKey);
  }
  const act = actionFor(hit, x, y);
  if (act.kind === "move") moveDrag(e, hit);
  else toolDrag(e, hit, act.mode, act.side);
}

function scrubDrag(e: PointerEvent) {
  const wasPlaying = S.playing;
  if (wasPlaying) pause();
  const at = (ev: PointerEvent) => {
    const [x] = localXY(ev);
    let time = Math.max(0, tOf(x));
    if (ev.shiftKey) time = snapTime(time, new Set(), editPoints());
    setTime(time);
    if (S.playing) rebaseClock();
  };
  at(e);
  const move = (ev: PointerEvent) => at(ev);
  const up = () => {
    canvas.removeEventListener("pointermove", move);
    canvas.removeEventListener("pointerup", up);
    snapLine = null;
    dirty = true;
  };
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerup", up);
}

function marqueeDrag(e: PointerEvent) {
  const [x0, y0] = localXY(e);
  if (!e.shiftKey && !e.ctrlKey) selectClip(null);
  const base = new Set(S.selClips);
  marquee = { x0, y0, x1: x0, y1: y0 };
  const move = (ev: PointerEvent) => {
    const [x1, y1] = localXY(ev);
    marquee = { x0, y0, x1, y1 };
    const ta = tOf(Math.min(x0, x1)),
      tb = tOf(Math.max(x0, x1));
    const ya = Math.min(y0, y1),
      yb = Math.max(y0, y1);
    S.selClips = new Set(base);
    for (const r of rows()) {
      const ry = RULER + r.y - TL.scrollY;
      if (ry + r.h < ya || ry > yb) continue;
      for (const c of S.project.clips) if (c.trackId === r.track.id && clipEnd(c) > ta && c.start < tb) S.selClips.add(c.id);
    }
    emit("selection");
    dirty = true;
  };
  const up = () => {
    canvas.removeEventListener("pointermove", move);
    canvas.removeEventListener("pointerup", up);
    marquee = null;
    dirty = true;
  };
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerup", up);
}

function moveDrag(e: PointerEvent, hit: Hit) {
  const [x0, y0] = localXY(e);
  const before = snapshot();
  const duplicate = e.altKey;
  let moving = S.project.clips.filter((c) => S.selClips.has(c.id) && !trackById(c.trackId)?.locked);
  const orig = new Map(moving.map((c) => [c.id, { start: c.start, trackId: c.trackId }]));
  const ids = new Set(moving.map((c) => c.id));
  const rs = rows();
  const vRows = rs.filter((r) => r.track.kind === "video");
  const aRows = rs.filter((r) => r.track.kind === "audio");
  const anchorRow = hit.row;
  let started = false;
  let copies: Clip[] = [];
  const minStart = Math.min(...moving.map((c) => c.start));
  const move = (ev: PointerEvent) => {
    const [x, y] = localXY(ev);
    if (!started && Math.abs(x - x0) < 3 && Math.abs(y - y0) < 3) return;
    if (!started) {
      started = true;
      if (duplicate) {
        copies = moving.map((c) => cloneClip(c));
        const linkMap = new Map<string, string>();
        for (const cp of copies) if (cp.link) cp.link = linkMap.get(cp.link) ?? (linkMap.set(cp.link, `${cp.link}d${Date.now()}`), linkMap.get(cp.link)!);
        S.project.clips.push(...copies);
        // originals stay; the copies move
        copies.forEach((cp, i) => orig.set(cp.id, { start: moving[i].start, trackId: moving[i].trackId }));
        moving = copies;
        ids.clear();
        copies.forEach((c) => ids.add(c.id));
        S.selClips = new Set(ids);
        emit("selection");
      }
    }
    let dt = (x - x0) / TL.pps;
    // snap the edge of the grabbed clip that is closest to a snap point
    const grabbed = moving.find((c) => orig.get(c.id)!.trackId === hit.clip.trackId && Math.abs(orig.get(c.id)!.start - hit.clip.start) < 1e-9) ?? moving[0];
    const g0 = orig.get(grabbed.id)!.start;
    const sStart = snapTime(g0 + dt, ids);
    const snappedStart = snapLine;
    const sEnd = snapTime(g0 + dt + grabbed.dur, ids);
    const snappedEnd = snapLine;
    if (snappedStart !== null && (snappedEnd === null || Math.abs(sStart - (g0 + dt)) <= Math.abs(sEnd - (g0 + dt + grabbed.dur)))) {
      dt = sStart - g0;
      snapLine = snappedStart;
    } else if (snappedEnd !== null) {
      dt = sEnd - grabbed.dur - g0;
      snapLine = snappedEnd;
    } else {
      snapLine = null;
      dt = Math.round((g0 + dt) * S.project.seq.fps) / S.project.seq.fps - g0;
    }
    if (minStart + dt < 0) dt = -minStart;
    // vertical: move by whole tracks within the same kind
    const overRow = rowAtY(y);
    let dv = 0;
    if (overRow && overRow.track.kind === anchorRow.track.kind) {
      const list = anchorRow.track.kind === "video" ? vRows : aRows;
      dv = list.findIndex((r) => r.track.id === overRow.track.id) - list.findIndex((r) => r.track.id === anchorRow.track.id);
    }
    for (const c of moving) {
      const o = orig.get(c.id)!;
      c.start = o.start + dt;
      const tr = trackById(o.trackId)!;
      if (tr.kind === anchorRow.track.kind && dv !== 0) {
        const list = tr.kind === "video" ? vRows : aRows;
        const i = list.findIndex((r) => r.track.id === o.trackId);
        const ni = Math.min(list.length - 1, Math.max(0, i + dv));
        if (!list[ni].track.locked) c.trackId = list[ni].track.id;
      } else c.trackId = o.trackId;
    }
    dirty = true;
    emit("project");
  };
  const up = () => {
    canvas.removeEventListener("pointermove", move);
    canvas.removeEventListener("pointerup", up);
    snapLine = null;
    if (started) {
      // overwrite whatever the moved clips now cover
      for (const c of moving) overwrite(c.trackId, c.start, clipEnd(c), ids);
      commit(before);
    }
    dirty = true;
    emit("project");
  };
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerup", up);
}

let dragLabel: { x: number; y: number; text: string } | null = null;

function signedTc(d: number) {
  return `${d < 0 ? "−" : "+"}${timecode(Math.abs(d), S.project.seq.fps)}`;
}

function toolDrag(e: PointerEvent, hit: Hit, mode: TrimMode, side: "left" | "right" | "body") {
  const before = snapshot();
  const session = beginTrim(mode, hit.clip, side, !e.altKey);
  const [x0, y0] = localXY(e);
  hoverLabel = null;
  const edge0 = side === "left" ? hit.clip.start : side === "right" ? clipEnd(hit.clip) : hit.clip.start;
  const ids = new Set([hit.clip.id, ...linkedOf(hit.clip).map((c) => c.id)]);
  let moved = false;
  const move = (ev: PointerEvent) => {
    const [x] = localXY(ev);
    if (!moved && Math.abs(x - x0) < 2) return;
    moved = true;
    let d = (x - x0) / TL.pps;
    // edges and slides snap; slip moves content only, so it steps by frames
    if (mode !== "slip") d = snapTime(edge0 + d, ids) - edge0;
    else {
      snapLine = null;
      d = Math.round(d * S.project.seq.fps) / S.project.seq.fps;
    }
    const applied = session.apply(d);
    dragLabel = { x, y: y0, text: `${t(`tool.${session.mode}` as const)}  ${signedTc(applied)}` };
    dirty = true;
    emit("project");
  };
  const up = () => {
    canvas.removeEventListener("pointermove", move);
    canvas.removeEventListener("pointerup", up);
    snapLine = null;
    dragLabel = null;
    if (moved) commit(before);
    dirty = true;
  };
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerup", up);
}

function startPanDrag(e: PointerEvent) {
  e.preventDefault();
  canvas.setPointerCapture(e.pointerId);
  const sx = e.clientX,
    sy = e.clientY,
    ox = TL.scrollX,
    oy = TL.scrollY;
  const move = (ev: PointerEvent) => {
    TL.scrollX = Math.max(0, ox - (ev.clientX - sx) / TL.pps);
    TL.scrollY = clampScrollY(oy - (ev.clientY - sy));
    headsInner.style.transform = `translateY(${-TL.scrollY}px)`;
    dirty = true;
  };
  const up = () => {
    canvas.removeEventListener("pointermove", move);
    canvas.removeEventListener("pointerup", up);
  };
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerup", up);
}

function clampScrollY(v: number) {
  const total = rows().reduce((a, r) => a + r.h, 0);
  return Math.max(0, Math.min(v, Math.max(0, total - (lanes.clientHeight - RULER) + 20)));
}

function onWheel(e: WheelEvent) {
  e.preventDefault();
  if (e.ctrlKey || e.altKey) {
    const [x] = localXY(e);
    zoomBy(e.deltaY < 0 ? 1.2 : 1 / 1.2, x);
  } else if (e.shiftKey || e.currentTarget === headsInner) {
    TL.scrollY = clampScrollY(TL.scrollY + e.deltaY);
    headsInner.style.transform = `translateY(${-TL.scrollY}px)`;
  } else {
    TL.scrollX = Math.max(0, TL.scrollX + (e.deltaY + e.deltaX) / TL.pps);
  }
  dirty = true;
}

function onContext(e: MouseEvent) {
  e.preventDefault();
  const [x, y] = localXY(e);
  if (y < RULER) {
    const mk = hitMarker(x, y);
    if (mk) return markerMenu(e, mk);
    return showMenu(e.clientX, e.clientY, [
      {
        label: t("marker.add"),
        shortcut: "M",
        run: () => {
          setTime(Math.max(0, tOf(x)));
          addMarkerAtPlayhead();
        },
      },
    ]);
  }
  const hit = y > RULER ? hitClip(x, y) : null;
  const items: MenuItem[] = [];
  if (hit) {
    if (!S.selClips.has(hit.clip.id)) selectClip(hit.clip);
    const c = hit.clip;
    items.push(
      { label: t("edit.cut"), shortcut: "Ctrl+X", run: () => document.dispatchEvent(new CustomEvent("nv:cmd", { detail: "cut" })) },
      { label: t("edit.copy"), shortcut: "Ctrl+C", run: () => document.dispatchEvent(new CustomEvent("nv:cmd", { detail: "copy" })) },
      { label: t("edit.delete"), shortcut: "Del", run: () => document.dispatchEvent(new CustomEvent("nv:cmd", { detail: "delete" })) },
      { label: t("edit.rippleDelete"), shortcut: "Shift+Del", run: () => document.dispatchEvent(new CustomEvent("nv:cmd", { detail: "rippleDelete" })) },
      { sep: true },
      { label: t("seq.split"), shortcut: "Ctrl+K", disabled: !(S.time > c.start && S.time < clipEnd(c)), run: () => edit(() => splitLinked(c, S.time)) },
      c.link
        ? { label: "Unlink", run: () => edit(() => linkedOf(c).forEach((x2) => (x2.link = undefined))) }
        : {
            label: "Link",
            disabled: S.selClips.size < 2,
            run: () => edit(() => { const l = `l${Date.now()}`; S.project.clips.filter((x2) => S.selClips.has(x2.id)).forEach((x2) => (x2.link = l)); }),
          },
    );
    items.push({ sep: true }, { label: t("nest.menu"), run: () => void nestSelection() });
    if (c.kind === "nest") items.push({ label: t("nest.open"), run: () => openNest(c) });
    if (c.kind === "image") {
      items.push({ label: t("pt.editInPaint"), run: () => document.dispatchEvent(new CustomEvent("nv:paintEdit", { detail: c.id })) });
      items.push({ label: t("ext.editClip"), run: () => document.dispatchEvent(new CustomEvent("nv:outsideEdit", { detail: c.id })) });
    }
    const m = mediaById(c.mediaId);
    if (m) items.push({ sep: true }, { label: t("bin.reveal"), run: () => document.dispatchEvent(new CustomEvent("nv:reveal", { detail: m.path })) });
  } else {
    const row = rowAtY(y);
    items.push(
      { label: t("edit.paste"), shortcut: "Ctrl+V", run: () => document.dispatchEvent(new CustomEvent("nv:cmd", { detail: "paste" })) },
      { sep: true },
      { label: t("seq.addVideoTrack"), run: () => edit(() => addTrack("video")) },
      { label: t("seq.addAudioTrack"), run: () => edit(() => addTrack("audio")) },
    );
    if (row) items.push({ label: t("tl.deleteTrack"), run: () => trackMenu(e.clientX, e.clientY, row.track) });
  }
  showMenu(e.clientX, e.clientY, items);
}

// ------------------------------------------------------------ external drops (bin drag, Explorer drop)

export function timelineRect(): DOMRect {
  return lanes.getBoundingClientRect();
}

function dropTarget(clientX: number, clientY: number, items: MediaItem[]) {
  const [x, y] = localXY({ clientX, clientY });
  const row = rowAtY(y);
  let start = Math.max(0, tOf(x));
  start = snapTime(start, new Set());
  const res: { trackId: string; start: number; dur: number; kind: string }[] = [];
  let cursor = start;
  const vt = row?.track.kind === "video" ? row.track : undefined;
  const at = row?.track.kind === "audio" ? row.track : undefined;
  const fallbackV = S.project.tracks.filter((tr) => tr.kind === "video").slice(-1)[0];
  const fallbackA = S.project.tracks.find((tr) => tr.kind === "audio");
  for (const m of items) {
    const dur = m.kind === "image" ? 5 : m.duration;
    if (m.kind !== "audio") res.push({ trackId: (vt ?? fallbackV).id, start: cursor, dur, kind: m.kind });
    if (m.kind === "audio" || m.hasAudio) res.push({ trackId: (at ?? fallbackA)?.id ?? "", start: cursor, dur, kind: "audio" });
    cursor += dur;
  }
  return { start, vt, at, res };
}

export function externalHover(clientX: number, clientY: number, items: MediaItem[]) {
  ghost = dropTarget(clientX, clientY, items).res;
  dirty = true;
}
export function externalLeave() {
  ghost = [];
  snapLine = null;
  dirty = true;
}
export function externalDrop(clientX: number, clientY: number, items: MediaItem[]) {
  const { start, vt, at } = dropTarget(clientX, clientY, items);
  ghost = [];
  snapLine = null;
  edit(() => {
    let cursor = start;
    const made: Clip[] = [];
    for (const m of items) {
      const before = new Set(S.project.clips.map((c) => c.id));
      // overwrite on the target tracks first, like dragging into Premiere's timeline
      const dur = m.kind === "image" ? 5 : m.duration;
      if (vt && m.kind !== "audio") overwrite(vt.id, cursor, cursor + dur, new Set());
      if (at && (m.kind === "audio" || m.hasAudio)) overwrite(at.id, cursor, cursor + dur, new Set());
      const clips = placeMedia(m, cursor, vt, at);
      made.push(...clips.filter((c) => !before.has(c.id)));
      cursor += dur;
    }
    S.selClips = new Set(made.map((c) => c.id));
  });
  emit("selection");
}

export { clipLocal };
export function timelineCanvas() {
  return canvas;
}
export function iconFor(kind: string) {
  return icon(kind === "audio" ? "music" : kind === "image" ? "image" : kind === "text" ? "type" : "film", 14);
}

// ------------------------------------------------------------ zoom / scroll bars (Premiere-style)

let hbar: HTMLElement, hthumb: HTMLElement, vbar: HTMLElement, vthumb: HTMLElement;

function totalSpan(): number {
  const visible = lanes.clientWidth / TL.pps;
  return Math.max(sequenceDuration(S.project) + visible * 0.5, TL.scrollX + visible, 10);
}

function buildHBar(): HTMLElement {
  hthumb = h("div", { class: "hthumb" }, h("span", { class: "hgrip l" }), h("span", { class: "hgrip r" }));
  hbar = h("div", { class: "tl-hbar" }, hthumb);
  hbar.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    const r = hbar.getBoundingClientRect();
    const span = totalSpan();
    const target = e.target as HTMLElement;
    const mode = target.classList.contains("l") ? "l" : target.classList.contains("r") ? "r" : target === hthumb ? "move" : "jump";
    const visible = lanes.clientWidth / TL.pps;
    if (mode === "jump") {
      TL.scrollX = Math.max(0, ((e.clientX - r.left) / r.width) * span - visible / 2);
      dirty = true;
      return;
    }
    hbar.setPointerCapture(e.pointerId);
    const x0 = e.clientX,
      s0 = TL.scrollX,
      e0 = TL.scrollX + visible;
    const move = (ev: PointerEvent) => {
      const dt = ((ev.clientX - x0) / r.width) * span;
      if (mode === "move") TL.scrollX = Math.max(0, s0 + dt);
      else {
        // dragging an end zooms, keeping the other end where it is
        const a = mode === "l" ? Math.max(0, Math.min(s0 + dt, e0 - 0.5)) : s0;
        const b = mode === "r" ? Math.max(s0 + 0.5, e0 + dt) : e0;
        TL.pps = Math.min(2000, Math.max(0.2, lanes.clientWidth / (b - a)));
        TL.scrollX = a;
      }
      dirty = true;
    };
    const up = () => {
      hbar.removeEventListener("pointermove", move);
      hbar.removeEventListener("pointerup", up);
    };
    hbar.addEventListener("pointermove", move);
    hbar.addEventListener("pointerup", up);
  });
  return hbar;
}

function buildVBar(): HTMLElement {
  vthumb = h("div", { class: "vthumb" });
  vbar = h("div", { class: "tl-vbar" }, vthumb);
  vthumb.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    vthumb.setPointerCapture(e.pointerId);
    const y0 = e.clientY,
      s0 = TL.scrollY;
    const total = rows().reduce((a, r) => a + r.h, 0);
    const track = vbar.clientHeight;
    const move = (ev: PointerEvent) => {
      TL.scrollY = clampScrollY(s0 + ((ev.clientY - y0) / track) * total);
      headsInner.style.transform = `translateY(${-TL.scrollY}px)`;
      dirty = true;
    };
    const up = () => {
      vthumb.removeEventListener("pointermove", move);
      vthumb.removeEventListener("pointerup", up);
    };
    vthumb.addEventListener("pointermove", move);
    vthumb.addEventListener("pointerup", up);
  });
  return vbar;
}

function updateBars() {
  const span = totalSpan();
  const w = hbar.clientWidth;
  const visible = lanes.clientWidth / TL.pps;
  const width = Math.max(28, Math.min(w, (visible / span) * w));
  const left = Math.min((TL.scrollX / span) * w, w - width);
  hthumb.style.transform = `translateX(${left}px)`;
  hthumb.style.width = `${width}px`;
  const total = rows().reduce((a, r) => a + r.h, 0);
  const view = lanes.clientHeight - RULER;
  vbar.hidden = total <= view;
  if (!vbar.hidden) {
    const th = vbar.clientHeight;
    vthumb.style.height = `${Math.max(20, (view / total) * th)}px`;
    vthumb.style.transform = `translateY(${(TL.scrollY / total) * th}px)`;
  }
}

// ------------------------------------------------------------ fades, transitions and library drops

let hoverClip: string | null = null;
let libTarget: { trackId: string; clip?: Clip; cut?: number; a?: Clip; b?: Clip } | null = null;

function rowTop(c: Clip): number | null {
  const r = rows().find((x) => x.track.id === c.trackId);
  return r ? RULER + r.y - TL.scrollY + 2 : null;
}

function hitFadeHandle(x: number, y: number): { clip: Clip; side: "in" | "out" } | null {
  for (const c of S.project.clips) {
    if (!(S.selClips.has(c.id) || hoverClip === c.id) || c.dur * TL.pps <= 40) continue;
    const top = rowTop(c);
    if (top === null || Math.abs(y - (top + 5)) > 7) continue;
    for (const [hx, side] of fadeHandles(c)) if (Math.abs(x - hx) <= 6) return { clip: c, side };
  }
  return null;
}

function fadeDrag(e: PointerEvent, c: Clip, side: "in" | "out") {
  const before = snapshot();
  const move = (ev: PointerEvent) => {
    const [x] = localXY(ev);
    const time = tOf(x);
    const max = c.dur - (side === "in" ? c.fadeOut ?? 0 : c.fadeIn ?? 0);
    const v = Math.min(max, Math.max(0, side === "in" ? time - c.start : clipEnd(c) - time));
    const snapped = Math.round(v * S.project.seq.fps) / S.project.seq.fps;
    if (side === "in") c.fadeIn = snapped;
    else c.fadeOut = snapped;
    dragLabel = { x, y: rowTop(c) ?? 0, text: `${side === "in" ? t("prop.fadeIn") : t("prop.fadeOut")}  ${snapped.toFixed(2)} s` };
    dirty = true;
    emit("project");
  };
  const up = () => {
    canvas.removeEventListener("pointermove", move);
    canvas.removeEventListener("pointerup", up);
    dragLabel = null;
    commit(before);
    dirty = true;
  };
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerup", up);
}

function hitTransition(x: number, y: number) {
  const row = rowAtY(y);
  if (!row) return null;
  for (const w of transitionWindows(S.project)) {
    const clip = w.b ?? w.a!;
    if (clip.trackId !== row.track.id) continue;
    const top = RULER + row.y - TL.scrollY + 2;
    if (y < top + 15) continue;
    const xa = xOf(w.start),
      xb = Math.max(xa + 8, xOf(w.end));
    if (x >= xa - 3 && x <= xb + 3) return { w, edge: x <= xa + 4 ? "left" : x >= xb - 4 ? "right" : "body" };
  }
  return null;
}

function transitionPress(e: PointerEvent, hit: NonNullable<ReturnType<typeof hitTransition>>) {
  const { w } = hit;
  S.selTx = w.tr.id;
  S.selClips.clear();
  emit("selection");
  dirty = true;
  if (hit.edge === "body") return;
  // edges resize the transition (symmetrically around the cut for paired ones)
  const before = snapshot();
  const frame = 1 / S.project.seq.fps;
  const move = (ev: PointerEvent) => {
    const [x] = localXY(ev);
    const time = tOf(x);
    let dur: number;
    if (w.a && w.b) dur = 2 * Math.abs(time - w.b.start);
    else if (w.b) dur = time - w.b.start;
    else dur = clipEnd(w.a!) - time;
    const limit = Math.min(w.a?.dur ?? Infinity, w.b?.dur ?? Infinity) * (w.a && w.b ? 2 : 1);
    w.tr.dur = Math.round(Math.min(limit, Math.max(frame, dur)) / frame) * frame;
    dragLabel = { x, y: RULER + 10, text: `${t("tx.duration")}  ${w.tr.dur.toFixed(2)} s` };
    dirty = true;
    emit("project");
  };
  const up = () => {
    canvas.removeEventListener("pointermove", move);
    canvas.removeEventListener("pointerup", up);
    dragLabel = null;
    commit(before);
    dirty = true;
  };
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerup", up);
}

function computeLibTarget(clientX: number, clientY: number, it: LibItem) {
  const [x, y] = localXY({ clientX, clientY });
  const hit = y > RULER ? hitClip(x, y) : null;
  if (!hit) return null;
  if (it.kind === "tx") {
    if (hit.clip.kind === "audio") return null;
    const cut = cutNear(hit.clip, tOf(x));
    const at = cut.b ? cut.b.start : clipEnd(cut.a!);
    return { trackId: hit.clip.trackId, cut: at, a: cut.a, b: cut.b };
  }
  // audio effects go on audio clips (or a video clip's linked audio), the rest on visual clips; fades on any
  if (it.kind !== "fade") {
    const hasAudio = hit.clip.kind === "audio" || linkedOf(hit.clip).some((x) => x.kind === "audio");
    if (it.audio ? !hasAudio : hit.clip.kind === "audio") return null;
  }
  return { trackId: hit.clip.trackId, clip: hit.clip };
}

export function libraryHover(clientX: number, clientY: number, it: LibItem) {
  libTarget = computeLibTarget(clientX, clientY, it);
  dirty = true;
}
export function libraryLeave() {
  libTarget = null;
  dirty = true;
}
export function libraryDrop(clientX: number, clientY: number, it: LibItem) {
  const target = computeLibTarget(clientX, clientY, it);
  libTarget = null;
  dirty = true;
  if (!target) return;
  if (it.kind === "tx") addTransition(it.id, target.a, target.b);
  else if (target.clip) {
    selectClip(target.clip);
    applyToClips(it, [target.clip]);
  }
}
