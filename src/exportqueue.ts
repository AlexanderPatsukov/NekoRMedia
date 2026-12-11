// Export queue: requests are captured complete (project snapshot, rasterised titles, denoised audio) when they are
// added, so you can queue the main video, then the Shorts version or another project, and render them in one go.
import { api, type ExportProgress } from "./backend";
import { progressText, runExport } from "./dialogs";
import { t } from "./i18n";
import { dialog, h, icon, iconButton, toast } from "./ui";

type JobState = "waiting" | "running" | "done" | "failed" | "cancelled";
interface Job {
  id: number;
  name: string;
  req: { output: string; rangeStart: number; rangeEnd: number; project: { seq: { width: number; height: number; fps: number } } };
  state: JobState;
  progress: number;
  message: string;
}

const jobs: Job[] = [];
let nextId = 1;
let running = false;
let stopAfterCurrent = false;
let listEl: HTMLElement | null = null;
let startBtn: HTMLButtonElement | null = null;
const listeners = new Set<() => void>();

export const queueRunning = () => running;
export const queueSize = () => jobs.filter((j) => j.state === "waiting" || j.state === "running").length;
/** Called whenever the queue changes (the menu bar badge listens). */
export function onQueueChange(fn: () => void) {
  listeners.add(fn);
}
function changed() {
  for (const fn of [...listeners]) fn();
  renderList();
}

export function addExportJob(req: Job["req"]) {
  const name = req.output.split(/[\\/]/).pop() ?? req.output;
  jobs.push({ id: nextId++, name, req, state: "waiting", progress: 0, message: "" });
  toast(t("queue.added", { name, n: queueSize() }), "info", { label: t("queue.open"), run: () => queueDialog() });
  changed();
}

async function runQueue() {
  if (running) return;
  running = true;
  stopAfterCurrent = false;
  changed();
  let ok = 0,
    failed = 0;
  for (const job of jobs) {
    if (job.state !== "waiting") continue;
    if (stopAfterCurrent) break;
    job.state = "running";
    job.message = "";
    changed();
    try {
      const path = await runExport(job.req, (e: ExportProgress) => {
        job.progress = e.total ? e.frame / e.total : 0;
        job.message = progressText(e);
        renderList();
      });
      job.state = "done";
      job.progress = 1;
      job.message = path;
      ok++;
    } catch (e) {
      const msg = String(e instanceof Error ? e.message : e);
      job.state = /cancel/i.test(msg) ? "cancelled" : "failed";
      job.message = msg;
      if (job.state === "failed") failed++;
      else stopAfterCurrent = true;
    }
    changed();
  }
  running = false;
  changed();
  if (ok || failed) toast(t("queue.finished", { ok, failed }), failed ? "error" : "info");
}

function renderList() {
  if (!listEl) return;
  if (startBtn) {
    startBtn.disabled = running || !jobs.some((j) => j.state === "waiting");
    startBtn.textContent = running ? t("queue.running") : t("queue.start");
  }
  if (!jobs.length) {
    listEl.replaceChildren(h("p", { class: "tpl-empty" }, t("queue.empty")));
    return;
  }
  listEl.replaceChildren(
    ...jobs.map((j) => {
      const { width: w, height: hh, fps } = j.req.project.seq;
      const dur = j.req.rangeEnd - j.req.rangeStart;
      const stateIcon = j.state === "done" ? icon("check", 14) : j.state === "failed" || j.state === "cancelled" ? icon("warn", 14) : icon("download", 14);
      const remove = iconButton(
        j.state === "running" ? "x" : "trash",
        j.state === "running" ? t("exp.cancel") : t("edit.delete"),
        () => {
          if (j.state === "running") {
            stopAfterCurrent = true;
            api.exportCancel();
          } else {
            jobs.splice(jobs.indexOf(j), 1);
            changed();
          }
        },
        "ibtn-sm",
      );
      return h(
        "div",
        { class: `q-job q-${j.state}` },
        stateIcon,
        h(
          "div",
          { class: "q-main" },
          h("div", { class: "q-name" }, j.name, h("span", { class: "q-dim" }, ` · ${w}×${hh} ${fps} fps · ${dur.toFixed(1)} s`)),
          j.state === "running" ? h("div", { class: "pbar" }, h("div", { class: "pbar-fill", style: `width:${(j.progress * 100).toFixed(1)}%` })) : null,
          h("div", { class: "q-msg" }, j.state === "waiting" ? t("queue.waiting") : j.message),
        ),
        j.state === "done" ? iconButton("open", t("exp.reveal"), () => api.reveal(j.message), "ibtn-sm") : null,
        remove,
      );
    }),
  );
}

export function queueDialog() {
  listEl = h("div", { class: "q-list" });
  startBtn = h("button", { class: "btn primary" }, t("queue.start")) as HTMLButtonElement;
  startBtn.addEventListener("click", () => runQueue());
  const clear = h("button", { class: "btn" }, t("queue.clear"));
  clear.addEventListener("click", () => {
    for (let i = jobs.length - 1; i >= 0; i--) if (jobs[i].state !== "waiting" && jobs[i].state !== "running") jobs.splice(i, 1);
    changed();
  });
  const d = dialog(t("queue.title"), h("div", { class: "form" }, h("p", { class: "keys-note", style: "margin:0" }, t("queue.hint")), listEl), [clear, h("button", { class: "btn", onclick: () => d.close() }, t("dlg.close")), startBtn], () => {
    listEl = null;
    startBtn = null;
  });
  d.el.classList.add("dlg-wide");
  renderList();
}
