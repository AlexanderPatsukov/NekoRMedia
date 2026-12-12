// The Graphics tab's Tracker panel, in the layer's properties: motion trackers and stabilisers of a footage layer,
// mask tracking, the Roto Brush's hint and Select Subject. The analyses themselves are in tracker.ts.
import { t, type I18nKey as Key } from "../i18n";
import { h, icon, iconButton, showMenu } from "../ui";
import { TRACK_TYPES, newTracker, type Comp, type Layer, type TrackType, type Tracker } from "./model";
import { naturalOf } from "./render";
import { M, edit } from "./state";
import { analyse, applyTracker, job, selectSubject, stopJob, trackMask } from "./tracker";
import type { MaskMethod } from "./track";

const sec = (title: string, ...body: (HTMLElement | null)[]) => h("section", { class: "mo-sec" }, h("h4", {}, title), ...body.filter((x): x is HTMLElement => !!x));
const line = (label: string, ...ctl: HTMLElement[]) => h("div", { class: "mo-line" }, h("span", { class: "mo-lbl" }, label), ...ctl);
const check = (label: string, on: boolean, flip: () => void) =>
  h("label", { class: "mo-check" }, h("input", { type: "checkbox", checked: on, onchange: () => edit(flip) }), label);
const btn = (ic: Parameters<typeof icon>[0], label: string, run: (e: MouseEvent) => void, disabled = false) =>
  h("button", { class: "btn sm", disabled, onclick: run }, icon(ic, 12), label);

/** The running analysis, if it is this one: a line with its progress and Stop. */
function progress(layer: string, id: string): HTMLElement | null {
  if (!job || job.layer !== layer || (id && job.id !== id)) return null;
  return h("div", { class: "mo-line mo-trk-run" }, h("span", { class: "mo-dim" }, t("mo.trk.running", { n: job.done })), btn("x", t("mo.trk.stop"), () => stopJob()));
}

/** Analyse buttons as in After Effects: back all the way, one frame back, one frame forward, forward all the way. */
function analyseRow(go: (dir: 1 | -1, frames?: number) => void): HTMLElement {
  const busy = !!job;
  const b = (ic: Parameters<typeof icon>[0], title: Key, f: () => void) => {
    const x = iconButton(ic, t(title), f);
    x.disabled = busy;
    return x;
  };
  return line(
    t("mo.trk.analyse"),
    b("toStart", "mo.trk.back", () => go(-1)),
    b("stepBack", "mo.trk.backOne", () => go(-1, 1)),
    b("stepForward", "mo.trk.fwdOne", () => go(1, 1)),
    b("toEnd", "mo.trk.fwd", () => go(1)),
  );
}

/** Motion trackers and stabilisers of a footage layer. */
export function trackerSection(c: Comp, l: Layer): HTMLElement {
  const make = (e: MouseEvent, stabilize: boolean) =>
    showMenu(
      e.clientX,
      e.clientY,
      TRACK_TYPES.filter((x) => !stabilize || x !== "perspective").map((type) => ({
        label: t(`mo.trk.type.${type}`),
        run: () =>
          edit(() => {
            const nat = naturalOf(c, l);
            const tr = newTracker(type, [nat[0] / 2, nat[1] / 2], nat, (l.trackers?.length ?? 0) + 1, stabilize);
            tr.name = `${t(stabilize ? "mo.trk.stabilizer" : "mo.trk.tracker")} ${(l.trackers?.length ?? 0) + 1}`;
            // a target to start with: the layer right above
            const i = c.layers.indexOf(l);
            if (!stabilize && i > 0) tr.target = c.layers[i - 1].id;
            (l.trackers ??= []).push(tr);
          }),
      })),
    );
  const head = h(
    "div",
    { class: "mo-line mo-wrap" },
    btn("crosshair", t("mo.trk.trackMotion"), (e) => make(e, false), !!job),
    btn("move", t("mo.trk.stabilize"), (e) => make(e, true), !!job),
  );
  const blocks = (l.trackers ?? []).map((tr) => trackerBlock(c, l, tr));
  return sec(t("mo.trk.title"), head, ...blocks, blocks.length ? null : h("p", { class: "mo-hint" }, t("mo.trk.hint")));
}

function trackerBlock(c: Comp, l: Layer, tr: Tracker): HTMLElement {
  const others = c.layers.filter((q) => q !== l && q.kind !== "camera" && q.kind !== "light" && q.kind !== "adjust");
  const target = h(
    "select",
    { class: "sel", onchange: () => edit(() => (tr.target = target.value || undefined)) },
    h("option", { value: "" }, t("mo.trk.noTargetOpt")),
    ...others.map((q) => h("option", { value: q.id }, q.name)),
  );
  target.value = tr.target && others.some((q) => q.id === tr.target) ? tr.target : "";
  const type = h(
    "select",
    {
      class: "sel",
      onchange: () =>
        edit(() => {
          // a new kind of tracker starts its points afresh
          const nat = naturalOf(c, l);
          const fresh = newTracker(type.value as TrackType, [nat[0] / 2, nat[1] / 2], nat, 1, tr.stabilize);
          tr.type = fresh.type;
          tr.points = fresh.points;
        }),
    },
    ...TRACK_TYPES.filter((x) => !tr.stabilize || x !== "perspective").map((x) => h("option", { value: x }, t(`mo.trk.type.${x}`))),
  );
  type.value = tr.type;
  const keyed = tr.points[0]?.center.keys.length ?? 0;
  const go = (dir: 1 | -1, frames?: number) => void analyse(c, l, tr, dir, frames);
  return h(
    "div",
    { class: "mo-fx mo-trk" },
    h(
      "div",
      { class: "mo-fxhead" },
      h("span", { style: "flex:1" }, tr.name),
      iconButton("trash", t("mo.delete"), () => edit(() => (l.trackers = l.trackers!.filter((x) => x !== tr)))),
    ),
    line(t("mo.trk.type"), type),
    tr.stabilize ? null : line(t("mo.trk.target"), target),
    tr.type === "rotscale" ? h("div", { class: "mo-line mo-wrap" }, check(t("mo.trk.rotation"), !tr.noRot, () => (tr.noRot = !tr.noRot || undefined)), check(t("mo.trk.scale"), !tr.noScale, () => (tr.noScale = !tr.noScale || undefined))) : null,
    h("div", { class: "mo-line" }, check(t("mo.trk.adapt"), !!tr.adapt, () => (tr.adapt = !tr.adapt || undefined))),
    analyseRow(go),
    progress(l.id, tr.id),
    h(
      "div",
      { class: "mo-line mo-wrap" },
      btn("check", t("mo.trk.apply"), () => edit(() => void applyTracker(c, l, tr)), !!job || !keyed),
      btn("reset", t("mo.trk.reset"), () => edit(() => tr.points.forEach((p) => ((p.center.v = p.center.keys[0]?.v ?? p.center.v), (p.center.keys = []), (p.center.anim = false), (p.conf = undefined)))), !!job || !keyed),
    ),
    h("p", { class: "mo-hint" }, t(keyed ? "mo.trk.keyed" : tr.stabilize ? "mo.trk.stabHint" : "mo.trk.pointHint", { n: keyed })),
  );
}

let maskMethod: MaskMethod = "similar";

/** Mask tracking and Select Subject, under the layer's masks. */
export function rotoRows(c: Comp, l: Layer): HTMLElement[] {
  if (l.kind !== "footage") return [];
  const mk = M.part?.layer === l.id && M.part.kind === "mask" ? l.masks?.find((x) => x.id === M.part!.id) : undefined;
  const method = h(
    "select",
    { class: "sel", onchange: () => (maskMethod = method.value as MaskMethod) },
    ...(["position", "similar", "perspective"] as const).map((x) => h("option", { value: x }, t(`mo.trk.mask.${x}`))),
  );
  method.value = maskMethod;
  const rows: HTMLElement[] = [];
  if (mk) {
    rows.push(
      line(t("mo.trk.maskMethod"), method),
      analyseRow((dir, frames) => void trackMask(c, l, mk, dir, maskMethod, frames)),
    );
    const p = progress(l.id, mk.id);
    if (p) rows.push(p);
  } else rows.push(h("p", { class: "mo-hint" }, t("mo.trk.maskPick")));
  const busy = !!job;
  rows.push(
    h(
      "div",
      { class: "mo-line mo-wrap" },
      btn("subject", t("mo.roto.subjectNow"), () => void selectSubject(c, l), busy),
      btn("toEnd", t("mo.roto.subjectFwd"), () => void selectSubject(c, l, 1), busy),
    ),
  );
  if (job?.what === "subject" && job.layer === l.id) rows.push(progress(l.id, "")!);
  rows.push(h("p", { class: "mo-hint" }, t("mo.roto.hint")));
  return rows;
}
