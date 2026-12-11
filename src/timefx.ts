// Time effects: freeze frame and speed ramps. Both are built from ordinary clips (a still, or constant-speed
// pieces), so playback, the monitor and the exporter need nothing special.
import { api } from "./backend";
import { cloneClip, splitClip } from "./edits";
import { resolveFx } from "./fx";
import { getLang, t } from "./i18n";
import { propAt } from "./keyframes";
import type { Clip, Effect, PropName } from "./model";
import { clipEnd, uid } from "./model";
import { importPaths } from "./media";
import { sourceTime } from "./player";
import { S, edit, emit, linkedOf, mediaById, selectedClips, trackById } from "./store";
import { dialog, field, h, scrub, select, toast } from "./ui";

const EPS = 1e-6;

/** The video clip a time effect works on: selected and under the playhead, else the top one under the playhead. */
function videoAtPlayhead(): Clip | null {
  const under = (c: Clip) => c.kind === "video" && S.time > c.start + EPS && S.time < clipEnd(c) - EPS && !trackById(c.trackId)?.locked;
  const sel = selectedClips().find(under);
  if (sel) return sel;
  for (const tr of S.project.tracks) {
    if (tr.kind !== "video" || tr.hidden) continue;
    const c = S.project.clips.find((x) => x.trackId === tr.id && under(x));
    if (c) return c;
  }
  return null;
}

/** Opens a gap of `d` seconds at `time` on every unlocked track (clips crossing it are split). */
export function insertTime(time: number, d: number) {
  for (const tr of S.project.tracks) {
    if (tr.locked) continue;
    for (const c of [...S.project.clips]) if (c.trackId === tr.id && time > c.start + EPS && time < clipEnd(c) - EPS) splitClip(c, time);
    for (const c of S.project.clips) if (c.trackId === tr.id && c.start >= time - EPS) c.start += d;
  }
  for (const m of S.project.markers ?? []) if (m.t >= time - EPS) m.t += d;
}

// ------------------------------------------------------------ freeze frame

const STATIC_PROPS: PropName[] = ["position", "scale", "scaleWidth", "rotation", "anchor", "opacity"];

/** Holds the frame under the playhead for `dur` seconds: the clip is split and a still is inserted (ripple). */
export async function freezeFrame(dur = 2) {
  const c = videoAtPlayhead();
  const m = c ? mediaById(c.mediaId) : undefined;
  if (!c || !m) {
    toast(t("freeze.none"), "error");
    return;
  }
  const at = Math.round(S.time * S.project.seq.fps) / S.project.seq.fps;
  let png: string;
  try {
    png = await api.extractFrame(m.path, sourceTime(c, at));
  } catch (e) {
    toast(String(e), "error");
    return;
  }
  const [still] = await importPaths([png], true);
  if (!still) return;
  edit(() => {
    insertTime(at, dur);
    // the still looks exactly like the clip did at that moment: transform and effects frozen to their values
    const props: Clip["props"] = {};
    for (const name of STATIC_PROPS) if (c.props[name]) props[name] = { v: propAt(c, name, at, c.props[name]!.v), anim: false, keys: [] };
    const fx: Effect[] = resolveFx(c, at).map((r) => ({
      id: uid("e"),
      type: r.type,
      on: true,
      params: Object.fromEntries(Object.entries(r.v).map(([k, v]) => [k, { v, anim: false, keys: [] }])),
    }));
    const freeze: Clip = {
      id: uid("c"),
      trackId: c.trackId,
      kind: "image",
      mediaId: still.id,
      name: `${t("freeze.name")} ${c.name}`,
      start: at,
      in: 0,
      dur,
      speed: 1,
      props,
      uniformScale: c.uniformScale,
      fx,
    };
    S.project.clips.push(freeze);
    S.selClips = new Set([freeze.id]);
  });
  emit("selection");
}

// ------------------------------------------------------------ speed ramps

export type RampKind = "up" | "down" | "burst" | "dip";
const STEPS = 10;

/** Weight 0..1 of the peak speed at position u (0..1) along the clip; smooth (cosine) curves. */
function weight(kind: RampKind, u: number): number {
  const ease = (x: number) => 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, Math.max(0, x)));
  if (kind === "up") return ease(u);
  if (kind === "down") return 1 - ease(u);
  // burst / dip: in, hold, out
  return u < 0.35 ? ease(u / 0.35) : u > 0.65 ? 1 - ease((u - 0.65) / 0.35) : 1;
}

/**
 * Replaces the clip (and its linked audio) with STEPS constant-speed pieces whose speeds follow the curve from the
 * clip's speed to `peak` (a multiplier: 3 = 300%, 0.25 = 25%). Later material on every unlocked track moves with it.
 */
export function speedRamp(c: Clip, kind: RampKind, peak: number) {
  const group = [c, ...linkedOf(c).filter((x) => x.id !== c.id && Math.abs(x.start - c.start) < EPS && Math.abs(x.dur - c.dur) < EPS)];
  const base = c.speed;
  const srcLen = c.dur * c.speed;
  const oldEnd = clipEnd(c);
  const pieceSrc = srcLen / STEPS;
  const speeds = Array.from({ length: STEPS }, (_, i) => base + (peak - base) * weight(kind, (i + 0.5) / STEPS));
  const durs = speeds.map((s) => pieceSrc / s);
  const total = durs.reduce((a, b) => a + b, 0);
  const delta = total - c.dur;
  edit(() => {
    const ids = new Set(group.map((g) => g.id));
    // later material moves first, so the pieces are not shifted
    for (const tr of S.project.tracks) {
      if (tr.locked) continue;
      for (const x of S.project.clips) if (x.trackId === tr.id && !ids.has(x.id) && x.start >= oldEnd - EPS) x.start += delta;
    }
    for (const m of S.project.markers ?? []) if (m.t >= oldEnd - EPS) m.t += delta;
    const firstOf = new Map<string, string>(),
      lastOf = new Map<string, string>();
    const links = Array.from({ length: STEPS }, () => (group.length > 1 ? uid("l") : undefined));
    for (const g of group) {
      let start = g.start;
      for (let i = 0; i < STEPS; i++) {
        const p = cloneClip(g);
        p.start = start;
        p.in = g.in + i * pieceSrc;
        p.speed = speeds[i];
        p.dur = durs[i];
        p.link = links[i];
        if (i > 0) p.fadeIn = 0;
        if (i < STEPS - 1) p.fadeOut = 0;
        start += durs[i];
        S.project.clips.push(p);
        if (i === 0) firstOf.set(g.id, p.id);
        if (i === STEPS - 1) lastOf.set(g.id, p.id);
      }
    }
    S.project.clips = S.project.clips.filter((x) => !ids.has(x.id));
    for (const tr of S.project.transitions ?? []) {
      if (tr.inClip && firstOf.has(tr.inClip)) tr.inClip = firstOf.get(tr.inClip);
      if (tr.outClip && lastOf.has(tr.outClip)) tr.outClip = lastOf.get(tr.outClip);
    }
    S.selClips.clear();
  });
  emit("selection");
}

export function speedRampDialog() {
  const c = selectedClips().find((x) => x.kind === "video" || x.kind === "audio") ?? videoAtPlayhead();
  if (!c) {
    toast(t("ramp.none"), "error");
    return;
  }
  const ru = getLang() === "ru";
  let kind: RampKind = "burst";
  let peak = 300;
  const peakScrub = scrub({ value: peak, step: 5, decimals: 0, min: 10, max: 1000, unit: "%", onInput: (v) => (peak = v) });
  const kindSel = select(
    [
      ["burst", ru ? "Разгон и возврат (velocity)" : "Speed burst (velocity edit)"],
      ["up", ru ? "Плавно ускорить" : "Ramp up"],
      ["down", ru ? "Плавно замедлить к норме" : "Ramp down to normal"],
      ["dip", ru ? "Замедление в середине (slow-mo)" : "Slow-motion dip"],
    ],
    kind,
    (v) => {
      kind = v as RampKind;
      if (kind === "dip" && peak > 100) peakScrub.set((peak = 30));
      if (kind !== "dip" && peak < 100) peakScrub.set((peak = 300));
    },
  );
  const body = h(
    "div",
    { class: "form" },
    h("p", { class: "keys-note", style: "margin:0" }, t("ramp.hint")),
    field(t("ramp.kind"), kindSel),
    field(t("ramp.peak"), peakScrub),
  );
  const ok = h("button", { class: "btn primary" }, t("ramp.apply"));
  const d = dialog(t("ramp.title"), body, [h("button", { class: "btn", onclick: () => d.close() }, t("dlg.cancel")), ok]);
  ok.addEventListener("click", () => {
    speedRamp(c, kind, peak / 100);
    d.close();
  });
}
