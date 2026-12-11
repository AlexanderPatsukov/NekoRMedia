// The Player's trim editor: a floating panel with the track's waveform, where its start and end are dragged (or typed)
// and parts in the middle are cut; what is cut is skipped at once while the panel is open, so it can be heard before
// it is saved. "Find" asks for suggestions (silence at the ends, SponsorBlock). The cuts themselves live in trim.ts.
import { t, type I18nKey } from "../i18n";
import { dialog, h, icon, toast } from "../ui";
import { resamplePeaks } from "./lib";
import { fmtCut, joinCuts, keptLength, normCuts, parseCut, splitCuts, type Cut } from "./trim";

const tt = (k: string, p?: Record<string, string | number>) => t(k as I18nKey, p);

export interface TrimHost {
  /** the track's length in seconds (0 when it cannot be known) */
  duration: (path: string) => Promise<number>;
  /** its peaks, one per 10 ms (null without the app) */
  peaks: (path: string) => Promise<Uint8Array | null>;
  /** where playback is in this track, or null when another plays */
  playhead: (path: string) => number | null;
  /** plays this track from a time */
  play: (path: string, at: number) => void;
  /** the cuts to skip while the editor is open (null when it closes) */
  preview: (path: string, cuts: Cut[] | null) => void;
  /** suggestions for the track */
  find: (path: string, dur: number) => Promise<{ cuts: Cut[]; why: string[] }>;
  save: (path: string, cuts: Cut[], dur: number) => void;
  /** the "offer by itself" and "ask SponsorBlock" settings */
  getOpt: (k: "auto" | "sponsor") => boolean;
  setOpt: (k: "auto" | "sponsor", v: boolean) => void;
}

let current: { path: string; close: () => void } | null = null;

/** The track the editor is open for, or null. */
export const trimEditing = () => current?.path ?? null;

/** Opens the editor for a track with its saved cuts, plus `add` (suggestions taken up) when given. */
export async function openTrim(path: string, title: string, saved: Cut[], host: TrimHost, add: Cut[] = [], why: string[] = []) {
  current?.close();
  const dur = await host.duration(path);
  if (!(dur > 0)) {
    toast(tt("mp.trimNoDur"), "error");
    return;
  }
  let { a, b, mid } = splitCuts([...saved, ...add], dur);
  let peaks: Uint8Array | null = null;
  const cur = () => joinCuts(a, b, mid, dur);

  // ---------------------------------------------------------------- the waveform with its handles
  const cv = h("canvas", { class: "mp-trim-wave" }) as HTMLCanvasElement;
  const waveBox = h("div", { class: "mp-trim-box", title: tt("mp.trimWaveTip") }, cv);
  const X = (time: number) => (time / dur) * cv.clientWidth;
  const T = (x: number) => Math.max(0, Math.min(dur, (x / Math.max(1, cv.clientWidth)) * dur));
  const draw = () => {
    const w = cv.clientWidth;
    const hh = cv.clientHeight;
    if (!w || !hh) return;
    const dpr = window.devicePixelRatio || 1;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(hh * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(hh * dpr);
    }
    const g = cv.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, hh);
    const css = getComputedStyle(cv);
    const on = css.getPropertyValue("--wave-on").trim() || "#2d8ceb";
    const off = css.getPropertyValue("--wave-off").trim() || "#555";
    const cutBg = css.getPropertyValue("--cut").trim() || "rgba(230, 70, 70, 0.18)";
    const cuts = cur();
    const inCut = (time: number) => cuts.some(([x, y]) => time >= x && time < y);
    const n = Math.max(1, Math.floor(w / 3));
    if (peaks) {
      const bars = resamplePeaks(peaks, n);
      for (let i = 0; i < n; i++) {
        const v = Math.max(0.05, bars[i]);
        const bh = Math.max(2, v * (hh - 8));
        g.globalAlpha = inCut(((i + 0.5) / n) * dur) ? 0.28 : 1;
        g.fillStyle = on;
        g.fillRect(i * 3, (hh - bh) / 2, 2, bh);
      }
      g.globalAlpha = 1;
    } else {
      g.fillStyle = off;
      g.fillRect(0, hh / 2 - 2, w, 4);
    }
    g.fillStyle = cutBg;
    for (const [x, y] of cuts) g.fillRect(X(x), 0, Math.max(1, X(y) - X(x)), hh);
    // the handles: the kept part's start and end, and the edges of the cuts inside
    g.fillStyle = "#e5e5e5";
    const handle = (time: number) => g.fillRect(Math.round(X(time)) - 1, 0, 3, hh);
    handle(a);
    handle(b);
    g.fillStyle = "#e88";
    for (const [x, y] of mid) {
      g.fillRect(Math.round(X(x)) - 1, 0, 2, hh);
      g.fillRect(Math.round(X(y)) - 1, 0, 2, hh);
    }
    const ph = host.playhead(path);
    if (ph !== null) {
      g.fillStyle = "#fff";
      g.fillRect(Math.round(X(ph)), 0, 1, hh);
    }
  };

  // dragging: the nearest handle within a few pixels; a click elsewhere plays from there
  type Grip = { k: "a" } | { k: "b" } | { k: "m"; i: number; end: 0 | 1 };
  const gripAt = (x: number): Grip | null => {
    const cands: [Grip, number][] = [
      [{ k: "a" }, X(a)],
      [{ k: "b" }, X(b)],
      ...mid.flatMap((c, i): [Grip, number][] => [
        [{ k: "m", i, end: 0 }, X(c[0])],
        [{ k: "m", i, end: 1 }, X(c[1])],
      ]),
    ];
    let best: Grip | null = null;
    let bd = 7;
    for (const [g, gx] of cands) {
      const d = Math.abs(gx - x);
      if (d <= bd) {
        bd = d;
        best = g;
      }
    }
    return best;
  };
  const moveGrip = (g: Grip, time: number) => {
    if (g.k === "a") a = Math.min(time, b - 1);
    else if (g.k === "b") b = Math.max(time, a + 1);
    else {
      const c = mid[g.i];
      if (g.end === 0) c[0] = Math.min(time, c[1] - 0.2);
      else c[1] = Math.max(time, c[0] + 0.2);
    }
    changed(false);
  };
  cv.addEventListener("pointermove", (e) => {
    cv.style.cursor = gripAt(e.offsetX) ? "ew-resize" : "pointer";
  });
  cv.addEventListener("pointerdown", (e) => {
    const g = gripAt(e.offsetX);
    if (!g) {
      host.play(path, T(e.offsetX));
      return;
    }
    e.preventDefault();
    cv.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => moveGrip(g, T(ev.offsetX));
    const up = () => {
      cv.removeEventListener("pointermove", move);
      cv.removeEventListener("pointerup", up);
      cv.removeEventListener("pointercancel", up);
      mid = normCuts(mid, dur).filter(([x, y]) => x > a && y < b);
      changed(true);
    };
    cv.addEventListener("pointermove", move);
    cv.addEventListener("pointerup", up);
    cv.addEventListener("pointercancel", up);
  });

  // ---------------------------------------------------------------- times as text
  const timeIn = (get: () => number, set: (v: number) => void) => {
    const el = h("input", { class: "inp mp-trim-t", spellcheck: false, value: fmtCut(get()) }) as HTMLInputElement;
    el.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") el.blur();
    });
    el.addEventListener("change", () => {
      const v = parseCut(el.value);
      if (Number.isFinite(v)) set(Math.max(0, Math.min(dur, v)));
      changed(true);
    });
    return el;
  };
  const atHead = (set: (v: number) => void) =>
    h(
      "button",
      {
        class: "btn btn-sm",
        title: tt("mp.trimAtHeadTip"),
        onclick: () => {
          const ph = host.playhead(path);
          if (ph === null) return toast(tt("mp.trimPlayFirst"));
          set(ph);
          changed(true);
        },
      },
      tt("mp.trimAtHead"),
    );
  const fields = h("div", { class: "mp-trim-fields" });
  const midEl = h("div", { class: "mp-trim-mid" });
  const keptEl = h("small", { class: "mp-trim-kept" });
  const whyEl = h("small", { class: "mp-trim-why" }, why.join(" · "));
  const renderFields = () => {
    fields.replaceChildren(
      h("label", { class: "field" }, h("span", { class: "flabel" }, tt("mp.trimStart")), timeIn(() => a, (v) => (a = Math.min(v, b - 1))), atHead((v) => (a = Math.min(v, b - 1)))),
      h("label", { class: "field" }, h("span", { class: "flabel" }, tt("mp.trimEnd")), timeIn(() => b, (v) => (b = Math.max(v, a + 1))), atHead((v) => (b = Math.max(v, a + 1)))),
    );
    midEl.replaceChildren(
      ...mid.map((c, i) =>
        h(
          "div",
          { class: "mp-trim-row" },
          icon("razor", 13),
          timeIn(() => c[0], (v) => (c[0] = v)),
          "–",
          timeIn(() => c[1], (v) => (c[1] = v)),
          h("button", { class: "btn btn-sm", title: tt("mp.trimHearTip"), onclick: () => host.play(path, Math.max(a, c[0] - 3)) }, icon("play", 12)),
          h(
            "button",
            {
              class: "btn btn-sm",
              title: tt("mp.trimRemoveCut"),
              onclick: () => {
                mid.splice(i, 1);
                changed(true);
              },
            },
            icon("x", 12),
          ),
        ),
      ),
      h(
        "button",
        {
          class: "btn btn-sm",
          onclick: () => {
            const ph = host.playhead(path);
            const from = ph !== null && ph > a && ph < b - 1 ? ph : a + (b - a) / 2;
            mid.push([from, Math.min(b - 0.1, from + 10)]);
            changed(true);
          },
        },
        icon("plus", 12),
        tt("mp.trimAddCut"),
      ),
    );
  };
  const changed = (all: boolean) => {
    if (all) {
      mid = normCuts(mid, dur).filter(([x, y]) => y > a && x < b);
      renderFields();
    }
    keptEl.textContent = tt("mp.trimKept", { kept: fmtCut(keptLength(cur(), dur)), all: fmtCut(dur) });
    host.preview(path, cur());
    draw();
  };

  const opt = (k: "auto" | "sponsor", label: string, tip: string) =>
    h(
      "label",
      { class: "cap-chk", title: tip },
      h("input", { type: "checkbox", class: "chk", checked: host.getOpt(k), onchange: (e: Event) => host.setOpt(k, (e.target as HTMLInputElement).checked) }),
      label,
    );

  const findBtn = h(
    "button",
    {
      class: "btn",
      title: tt("mp.trimFindTip"),
      onclick: async () => {
        findBtn.disabled = true;
        try {
          const f = await host.find(path, dur);
          if (!f.cuts.length) {
            whyEl.textContent = tt("mp.trimNothing");
            return;
          }
          ({ a, b, mid } = splitCuts([...cur(), ...f.cuts], dur));
          whyEl.textContent = f.why.join(" · ");
          changed(true);
        } finally {
          findBtn.disabled = false;
        }
      },
    },
    icon("search", 13),
    tt("mp.trimFind"),
  ) as HTMLButtonElement;

  const body = h(
    "div",
    { class: "mp-trim" },
    waveBox,
    h(
      "div",
      { class: "mp-trim-hear" },
      h("button", { class: "btn btn-sm", onclick: () => host.play(path, a) }, icon("play", 12), tt("mp.trimHearStart")),
      h("button", { class: "btn btn-sm", onclick: () => host.play(path, Math.max(a, b - 6)) }, icon("play", 12), tt("mp.trimHearEnd")),
      h("span", { class: "grow" }),
      keptEl,
    ),
    fields,
    h("div", { class: "mp-trim-midh" }, tt("mp.trimMid")),
    midEl,
    whyEl,
    h("div", { class: "mp-trim-opts" }, opt("auto", tt("mp.trimAuto"), tt("mp.trimAutoTip")), opt("sponsor", tt("mp.trimSponsor"), tt("mp.trimSponsorTip"))),
  );
  body.addEventListener("keydown", (e) => e.stopPropagation());

  let timer = 0;
  let ro: ResizeObserver | null = null;
  const done = () => {
    clearInterval(timer);
    ro?.disconnect();
    host.preview(path, null);
    if (current?.path === path) current = null;
  };
  const d = dialog(
    tt("mp.trimTitle", { name: title }),
    body,
    [
      findBtn,
      h(
        "button",
        {
          class: "btn",
          onclick: () => {
            a = 0;
            b = dur;
            mid = [];
            whyEl.textContent = "";
            changed(true);
          },
        },
        tt("mp.trimReset"),
      ),
      h("span", { class: "grow" }),
      h("button", { class: "btn", onclick: () => d.close() }, tt("dlg.cancel")),
      h(
        "button",
        {
          class: "btn primary",
          onclick: () => {
            host.save(path, cur(), dur);
            d.close();
          },
        },
        tt("mp.trimSave"),
      ),
    ],
    done,
    { float: true, remember: "mp-trim", cls: "mp-trim-dlg" },
  );
  current = { path, close: d.close };
  renderFields();
  changed(false);
  ro = new ResizeObserver(draw);
  ro.observe(waveBox);
  timer = window.setInterval(draw, 120);
  peaks = await host.peaks(path);
  if (current?.path === path) draw();
}
