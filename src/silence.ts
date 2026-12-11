// Jump cuts: find pauses in the voice and ripple them out of the whole sequence (all unlocked tracks, so
// picture, music and titles stay in sync; lock the music track to keep it running untouched).
import { api } from "./backend";
import { rippleRemoveRange } from "./edits";
import { t } from "./i18n";
import type { Clip } from "./model";
import { clipEnd, clipLocal, uid } from "./model";
import { S, edit, emit, linkedOf, mediaById, selectedClips, trackById } from "./store";
import { dialog, field, h, scrub, toast } from "./ui";

type Range = [number, number];

/** Pauses found by the last analysis, drawn on the timeline until the dialog closes. */
export let silencePreview: Range[] | null = null;

/** Audio clips the analysis listens to: the selection (and its linked audio), else the first audio track. */
function targets(): Clip[] {
  const sel = selectedClips();
  const set = new Set<Clip>();
  for (const c of sel) {
    if (c.kind === "audio") set.add(c);
    else for (const l of linkedOf(c)) if (l.kind === "audio") set.add(l);
  }
  if (!set.size) {
    const first = S.project.tracks.find((tr) => tr.kind === "audio" && !tr.locked);
    for (const c of S.project.clips) if (first && c.trackId === first.id && c.kind === "audio") set.add(c);
  }
  return [...set].filter((c) => !trackById(c.trackId)?.locked);
}

function union(rs: Range[]): Range[] {
  const out: Range[] = [];
  for (const r of [...rs].sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1] + 1e-6) last[1] = Math.max(last[1], r[1]);
    else out.push([r[0], r[1]]);
  }
  return out;
}

function subtract(a: Range[], b: Range[]): Range[] {
  let out = a.map((r) => [...r] as Range);
  for (const [s, e] of b) {
    const next: Range[] = [];
    for (const [x, y] of out) {
      if (e <= x || s >= y) next.push([x, y]);
      else {
        if (s > x) next.push([x, s]);
        if (e < y) next.push([e, y]);
      }
    }
    out = next;
  }
  return out;
}

/** Timeline ranges where every target clip is quiet, shrunk by `pad` on both sides so words keep their breath. */
export async function findPauses(clips: Clip[], noiseDb: number, minDur: number, pad: number): Promise<Range[]> {
  const coverage: Range[] = [];
  const speech: Range[] = [];
  await Promise.all(
    clips.map(async (c) => {
      const m = mediaById(c.mediaId);
      if (!m) return;
      const from = c.in,
        to = c.in + c.dur * c.speed;
      const quiet = await api.detectSilences(m.path, from, to, noiseDb, minDur);
      const toTl = (s: number) => c.start + (s - c.in) / c.speed;
      const span: Range = [c.start, clipEnd(c)];
      coverage.push(span);
      speech.push(...subtract([span], quiet.map(([a, b]) => [toTl(a), toTl(b)] as Range)));
    }),
  );
  const pauses = subtract(union(coverage), union(speech));
  return pauses.map(([a, b]) => [a + pad, b - pad] as Range).filter(([a, b]) => b - a >= Math.max(0.1, minDur - 2 * pad));
}

export function removePauses(ranges: Range[]) {
  const fps = S.project.seq.fps;
  const q = (v: number) => Math.round(v * fps) / fps;
  edit(() => {
    // last first, so earlier ranges keep their times
    for (const [a, b] of [...ranges].sort((x, y) => y[0] - x[0])) {
      const s = q(a),
        e = q(b);
      if (e - s >= 1 / fps) rippleRemoveRange(s, e);
    }
  });
  S.selClips.clear();
  emit("selection", "view");
}

export function silenceDialog() {
  const clips = targets();
  if (!clips.length) {
    toast(t("sil.noAudio"), "error");
    return;
  }
  let noise = -35,
    minDur = 0.5,
    pad = 0.12;
  let found: Range[] = [];
  const info = h("p", { class: "keys-note", style: "margin:0" }, t("sil.hint"));
  const result = h("div", { class: "exp-summary" });
  const scrubRow = (label: string, get: () => number, set: (v: number) => void, o: { step: number; decimals: number; min: number; max: number; unit: string }) =>
    field(label, scrub({ value: get(), ...o, onInput: (v) => set(v), onEnd: () => analyze() }));
  const removeBtn = h("button", { class: "btn primary", disabled: true }, t("sil.remove"));
  let seq = 0;
  async function analyze() {
    const my = ++seq;
    result.textContent = t("sil.analyzing");
    removeBtn.disabled = true;
    try {
      const r = await findPauses(clips, noise, minDur, pad);
      if (my !== seq) return;
      found = r;
      silencePreview = r;
      const total = r.reduce((s, [a, b]) => s + b - a, 0);
      result.textContent = r.length ? t("sil.found", { n: r.length, s: total.toFixed(1) }) : t("sil.none");
      removeBtn.disabled = !r.length;
    } catch (e) {
      result.textContent = String(e);
    }
    emit("view");
  }
  const body = h(
    "div",
    { class: "form" },
    info,
    h(
      "div",
      { class: "form-grid" },
      scrubRow(t("sil.threshold"), () => noise, (v) => (noise = v), { step: 0.5, decimals: 1, min: -70, max: -10, unit: " dB" }),
      scrubRow(t("sil.minDur"), () => minDur, (v) => (minDur = v), { step: 0.05, decimals: 2, min: 0.1, max: 5, unit: " s" }),
      scrubRow(t("sil.pad"), () => pad, (v) => (pad = v), { step: 0.01, decimals: 2, min: 0, max: 1, unit: " s" }),
    ),
    result,
  );
  const d = dialog(t("sil.title"), body, [h("button", { class: "btn", onclick: () => d.close() }, t("dlg.cancel")), removeBtn], () => {
    silencePreview = null;
    emit("view");
  });
  removeBtn.addEventListener("click", () => {
    removePauses(found);
    toast(t("sil.removed", { n: found.length, s: found.reduce((s, [a, b]) => s + b - a, 0).toFixed(1) }));
    d.close();
  });
  analyze();
}

// ------------------------------------------------------------ ducking

/** Music clips to duck: audio on unlocked tracks other than the voice clips' tracks. */
function musicClips(voice: Clip[]): Clip[] {
  const voiceTracks = new Set(voice.map((c) => c.trackId));
  return S.project.clips.filter((c) => c.kind === "audio" && !voiceTracks.has(c.trackId) && !trackById(c.trackId)?.locked);
}

/**
 * Writes volume keyframes on the music so it dips by `amount` dB while the voice speaks. The keys are ordinary
 * keyframes: visible on the clip, editable in Effect Controls, and exported like any other.
 */
export async function duckMusic(amount: number, attack = 0.25, release = 0.6): Promise<number> {
  const voice = targets();
  const music = musicClips(voice);
  if (!voice.length || !music.length) return 0;
  // speech = where the voice clips are not quiet; short gaps are bridged so the music does not pump
  const pauses = await findPauses(voice, -40, 0.3, 0);
  const coverage = union(voice.map((c) => [c.start, clipEnd(c)] as Range));
  const speech = subtract(coverage, pauses);
  const bridged: Range[] = [];
  for (const r of speech) {
    const last = bridged[bridged.length - 1];
    if (last && r[0] - last[1] < attack + release + 0.3) last[1] = r[1];
    else bridged.push([r[0], r[1]]);
  }
  edit(() => {
    for (const m of music) {
      const base = m.props.volume && !m.props.volume.anim ? m.props.volume.v[0] : 0;
      const keys: { t: number; v: number }[] = [];
      for (const [a, b] of bridged) {
        if (b < m.start || a > clipEnd(m)) continue;
        keys.push({ t: a - attack, v: base }, { t: a, v: base + amount }, { t: b, v: base + amount }, { t: b + release, v: base });
      }
      if (!keys.length) continue;
      m.props.volume = {
        v: [base],
        anim: true,
        keys: keys
          .filter((k) => k.t >= m.start - 1e-6 && k.t <= clipEnd(m) + 1e-6)
          .map((k) => ({ id: uid("k"), t: clipLocal(m, k.t), v: [k.v], interp: "linear" as const })),
      };
      // a clip that starts mid-speech starts ducked
      if (bridged.some(([a, b]) => m.start > a && m.start < b)) m.props.volume.keys.unshift({ id: uid("k"), t: clipLocal(m, m.start), v: [base + amount], interp: "linear" });
    }
  });
  return music.length;
}

export function duckDialog() {
  let amount = -14;
  const body = h(
    "div",
    { class: "form" },
    h("p", { class: "keys-note", style: "margin:0" }, t("duck.hint")),
    field(t("duck.amount"), scrub({ value: amount, step: 0.5, decimals: 1, min: -40, max: -3, unit: " dB", onInput: (v) => (amount = v) })),
  );
  const apply = h("button", { class: "btn primary" }, t("duck.apply"));
  const d = dialog(t("duck.title"), body, [h("button", { class: "btn", onclick: () => d.close() }, t("dlg.cancel")), apply]);
  apply.addEventListener("click", async () => {
    apply.disabled = true;
    apply.textContent = t("sil.analyzing");
    try {
      const n = await duckMusic(amount);
      toast(n ? t("duck.done", { n }) : t("duck.nothing"), n ? "info" : "error");
    } catch (e) {
      toast(String(e), "error");
    }
    d.close();
  });
}
