// The guided calibration: a few seconds each of a relaxed face, shut eyes, a wide-open mouth, a smile and raised brows.
// The solver's raw values in each give the person's own ranges (where a blink is full, how far their mouth opens),
// so the avatar reaches its full expressions without the person overdoing them, from the first minute. A beep starts
// and ends each step (the eyes are shut for one of them). Kept for next time; "Forget" goes back to learning alone.
import { t, type I18nKey } from "../i18n";
import { dialog, h, icon, toast } from "../ui";
import type { Engine } from "./engine";
import { CALIB_STEPS, calibFrom, type CalibStep } from "./solve";

const tt = (k: string, p?: Record<string, string | number>) => t(k as I18nKey, p);

/** time to get into each pose, then the time it is measured (ms) */
const PREP = 1100;
const HOLD = 1800;

let ac: AudioContext | null = null;
function beep(times = 1, hz = 880) {
  try {
    ac ??= new AudioContext();
    const now = ac.currentTime;
    for (let i = 0; i < times; i++) {
      const o = ac.createOscillator(),
        g = ac.createGain();
      o.frequency.value = hz;
      const t0 = now + i * 0.18;
      g.gain.setValueAtTime(0, t0);
      g.gain.linearRampToValueAtTime(0.18, t0 + 0.01);
      g.gain.linearRampToValueAtTime(0, t0 + 0.12);
      o.connect(g).connect(ac.destination);
      o.start(t0);
      o.stop(t0 + 0.13);
    }
  } catch {
    /* no sound: the words still show */
  }
}

const wait = (ms: number, tick?: (k: number) => void, stop?: () => boolean) =>
  new Promise<void>((resolve) => {
    const t0 = performance.now();
    const step = () => {
      const k = Math.min(1, (performance.now() - t0) / ms);
      tick?.(k);
      if (k >= 1 || stop?.()) resolve();
      else setTimeout(step, 50);
    };
    step();
  });

/** Opens the calibration; the camera must be on. */
export function calibrateDialog(e: Engine) {
  if (!e.tracker.active) {
    toast(tt("vt.calNeedCam"), "error");
    return;
  }
  let running = false;
  let aborted = false;
  const items = CALIB_STEPS.map((s) => h("li", { class: "vt-cal-step" }, tt(`vt.cal.${s}`)));
  const say = h("div", { class: "vt-cal-say" }, tt("vt.calIntro"));
  const bar = h("div", { class: "pbar-fill" });
  const note = h("div", { class: "keys-note" }, tt("vt.calNote"));
  const go = h("button", { class: "btn primary" }, icon("target", 14), tt("vt.calStart")) as HTMLButtonElement;
  const forget = h("button", { class: "btn vt-cal-forget", hidden: !e.calibrated }, tt("vt.calForget")) as HTMLButtonElement;
  const cancel = h("button", { class: "btn" }, tt("dlg.cancel")) as HTMLButtonElement;
  const d = dialog(
    tt("vt.calTitle"),
    h("div", { class: "form vt-cal" }, h("ol", {}, ...items), say, h("div", { class: "pbar" }, bar), note),
    [forget, cancel, go],
    () => {
      aborted = true;
      if (running) e.solver.takeSamples();
    },
    { float: true, remember: "vt-calib" },
  );
  cancel.addEventListener("click", () => d.close());
  forget.addEventListener("click", () => {
    e.forgetCalibration();
    forget.hidden = true;
    say.textContent = tt("vt.calForgotten");
  });
  go.addEventListener("click", async () => {
    if (running) return;
    running = true;
    go.disabled = forget.disabled = true;
    const got: Partial<Record<CalibStep, Record<string, number[]>>> = {};
    const missed: CalibStep[] = [];
    for (let i = 0; i < CALIB_STEPS.length && !aborted; i++) {
      const step = CALIB_STEPS[i];
      items.forEach((li, j) => li.classList.toggle("now", j === i));
      say.textContent = tt(`vt.cal.${step}`);
      beep(1, 880);
      // into the pose (the bar fills while it is measured)
      bar.style.width = "0%";
      await wait(PREP, undefined, () => aborted);
      if (aborted) break;
      // straight ahead is the relaxed look's
      if (step === "neutral") e.solver.calibrate();
      e.solver.startSamples();
      await wait(HOLD, (k) => (bar.style.width = `${(k * 100).toFixed(0)}%`), () => aborted);
      const s = e.solver.takeSamples();
      if (aborted) break;
      got[step] = s;
      if ((s.jaw?.length ?? 0) < 8) missed.push(step);
      items[i].classList.remove("now");
      items[i].classList.add(missed.includes(step) ? "miss" : "done");
      // the eyes may open now
      beep(step === "eyesShut" ? 2 : 1, 660);
    }
    running = false;
    if (aborted) return;
    const c = calibFrom(got);
    c.neutral = e.solver.neutralRot();
    e.saveCalibration(c);
    const n = Object.keys(c.ranges).length;
    say.textContent = missed.length ? tt("vt.calMissed", { n }) : tt("vt.calDone", { n });
    bar.style.width = "100%";
    go.disabled = false;
    go.replaceChildren(icon("target", 14), tt("vt.calAgain"));
    forget.disabled = false;
    forget.hidden = false;
    cancel.textContent = tt("vt.calClose");
  });
}
