// The lip-sync check: a couple of seconds of silence (the room's noise), then the vowels said aloud one by one (А, О,
// У, Э, И), with the microphone's vowel guesses shown live. The silence and the voice set where the mouth begins to
// open and where it is open wide (the settings' micFloor / micFull), so a quiet voice still moves the mouth and a fan
// does not. The microphone is started for it if it was off.
import { t, type I18nKey } from "../i18n";
import { dialog, h, icon, toast } from "../ui";
import type { Engine } from "./engine";
import { micLevels, type MicMouth } from "./mic";

const tt = (k: string, p?: Record<string, string | number>) => t(k as I18nKey, p);

const SILENCE = 2200;
const VOWEL = 1500;
const VOWELS: (keyof MicMouth)[] = ["aa", "oh", "ou", "ee", "ih"];

/** Opens the check (`startMic` turns the panel's microphone on and says whether it could). */
export function lipCheckDialog(e: Engine, startMic: () => Promise<boolean>, saved: (floor: number, full: number) => void) {
  let aborted = false;
  let running = false;
  const say = h("div", { class: "vt-cal-say" }, tt("vt.lipIntro"));
  const bar = h("div", { class: "pbar-fill" });
  const level = h("div", { class: "pbar-fill" });
  const bars: Record<string, HTMLElement> = {};
  const meters = VOWELS.map((v) => {
    const b = h("i", {});
    bars[v] = b;
    return h("div", { class: "vt-meter" }, h("span", {}, tt(`vt.lip.${v}`)), h("b", {}, b));
  });
  const result = h("div", { class: "keys-note" }, tt("vt.lipNow", { floor: e.s.micFloor.toFixed(3), full: e.s.micFull.toFixed(3) }));
  const go = h("button", { class: "btn primary" }, icon("volume", 14), tt("vt.lipStart")) as HTMLButtonElement;
  const reset = h("button", { class: "btn" }, tt("vt.lipReset")) as HTMLButtonElement;
  const cancel = h("button", { class: "btn" }, tt("dlg.cancel")) as HTMLButtonElement;
  // the live meters, whether the check runs or not
  let raf = 0;
  const live = () => {
    const m = e.mic.read();
    const r = e.mic.rms();
    level.style.width = `${Math.round(Math.max(0, Math.min(1, r / Math.max(0.05, e.s.micFull * 1.3))) * 100)}%`;
    for (const v of VOWELS) bars[v].style.width = `${Math.round(Math.max(0, Math.min(1, m ? (m[v] as number) / Math.max(0.05, m.open) : 0)) * 100)}%`;
    raf = requestAnimationFrame(live);
  };
  const d = dialog(
    tt("vt.lipTitle"),
    h("div", { class: "form vt-cal" }, say, h("div", { class: "pbar" }, bar), h("div", { class: "vt-meter" }, h("span", {}, tt("vt.lipLevel")), h("b", { class: "pbar" }, level)), h("div", { class: "vt-meters" }, ...meters), result, h("div", { class: "keys-note" }, tt("vt.lipNote"))),
    [reset, cancel, go],
    () => {
      aborted = true;
      cancelAnimationFrame(raf);
    },
    { float: true, remember: "vt-lipcheck" },
  );
  cancel.addEventListener("click", () => d.close());
  reset.addEventListener("click", () => {
    saved(0.012, 0.18);
    result.textContent = tt("vt.lipNow", { floor: "0.012", full: "0.180" });
  });
  void (async () => {
    if (!e.mic.running && !(await startMic())) {
      say.textContent = tt("vt.lipNoMic");
      go.disabled = true;
      return;
    }
    live();
  })();

  /** The loudness every 50 ms for `ms`, the bar filling. */
  const listen = (ms: number, into: number[]) =>
    new Promise<void>((resolve) => {
      const t0 = performance.now();
      const step = () => {
        const k = Math.min(1, (performance.now() - t0) / ms);
        bar.style.width = `${(k * 100).toFixed(0)}%`;
        const r = e.mic.rms();
        if (r >= 0) into.push(r);
        if (k >= 1 || aborted) resolve();
        else setTimeout(step, 50);
      };
      step();
    });

  go.addEventListener("click", async () => {
    if (running || !e.mic.running) return;
    running = true;
    go.disabled = reset.disabled = true;
    const silent: number[] = [];
    const voiced: number[] = [];
    say.textContent = tt("vt.lipQuiet");
    await new Promise((r) => setTimeout(r, 600));
    await listen(SILENCE, silent);
    for (const v of VOWELS) {
      if (aborted) return;
      say.textContent = tt("vt.lipSay", { v: tt(`vt.lip.${v}`) });
      await new Promise((r) => setTimeout(r, 350));
      await listen(VOWEL, voiced);
    }
    running = false;
    if (aborted) return;
    go.disabled = reset.disabled = false;
    go.replaceChildren(icon("volume", 14), tt("vt.lipAgain"));
    const got = micLevels(silent, voiced);
    if (!got) {
      say.textContent = tt("vt.lipTooQuiet");
      toast(tt("vt.lipTooQuiet"), "error");
      return;
    }
    saved(got.floor, got.full);
    say.textContent = tt("vt.lipDone");
    result.textContent = tt("vt.lipNow", { floor: got.floor.toFixed(3), full: got.full.toFixed(3) });
    cancel.textContent = tt("vt.calClose");
  });
}
