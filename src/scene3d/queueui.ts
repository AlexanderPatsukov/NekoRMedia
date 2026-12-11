// The render queue in the app: adding the scene (an animation or a picture), its window (the items, their state and
// frames, order, start / stop), and on start the offer to go on with what a crash or closing the app cut short.
import { api } from "../backend";
import { t } from "../i18n";
import { workDir } from "../paint/io";
import { dialog, h, icon, toast } from "../ui";
import { cloneScene } from "./model";
import { pngBytes, renderAnimation, renderStill } from "./render";
import { RenderQueue, type QItem } from "./renderq";
import { E } from "./state";

let Q: RenderQueue | null = null;
let dir: string | null = null;

const safe = (s: string) => (s || "scene").replace(/[\\/:*?"<>|]+/g, "_").slice(0, 60);

async function queue(): Promise<RenderQueue> {
  if (Q) return Q;
  dir = await workDir();
  if (!dir) throw new Error(t("pt.noBackend"));
  Q = new RenderQueue(
    {
      read: (p) => api.readText(p).catch(() => null),
      write: (p, s) => api.writeText(p, s),
      render: async (it, s, job, frame) => {
        if (it.kind === "anim") {
          await renderAnimation(s, it.out, it.video, job, { resume: true, done: frame });
          return;
        }
        const out = await renderStill(s, job);
        await api.writeBinary(it.out, await pngBytes(out.image));
        frame(1);
      },
    },
    `${dir}\\render_queue.json`,
  );
  await Q.load();
  return Q;
}

/** Puts the scene as it is now in the queue. */
export async function queueAdd(kind: QItem["kind"]) {
  try {
    const q = await queue();
    const stamp = Date.now();
    const base = `${dir}\\queue\\${safe(E.s.name)}_${stamp}`;
    const s = cloneScene(E.s);
    const it = await q.add(s, kind, `${base}.nv3d`, kind === "anim" ? base : `${base}.png`, kind === "anim" ? `${base}.webm` : null);
    toast(t("m3.q.added", { name: it.name, n: q.unfinished().length }), "info", { label: t("m3.q.open"), run: queueWindow });
  } catch (e) {
    toast(String((e as Error)?.message ?? e), "error");
  }
}

/** On start: an unfinished queue (cut short by a crash or closing) is offered to go on. */
export async function checkQueue() {
  try {
    const q = await queue();
    const n = q.unfinished().length;
    if (n) toast(t("m3.q.unfinished", { n }), "info", { label: t("m3.q.resume"), run: () => (queueWindow(), void startQueue()) });
  } catch {
    /* no work folder: no queue */
  }
}

let status = "";
let redraw: (() => void) | null = null;

async function startQueue() {
  const q = await queue();
  if (q.running) return;
  await q.run(true, (f, text) => {
    status = `${Math.round(f * 100)}% ${text}`;
    redraw?.();
  });
  status = "";
  redraw?.();
  if (!q.unfinished().length && q.items.some((x) => x.state === "done")) toast(t("m3.q.allDone"));
}

/** The queue's window. */
export function queueWindow() {
  void queue().then((q) => {
    const list = h("div", { class: "s3-queue" });
    const state = (it: QItem) => t(`m3.q.st.${it.state}` as "m3.q.st.done");
    const draw = () => {
      list.replaceChildren(
        ...(q.items.length
          ? q.items.map((it, i) =>
              h(
                "div",
                { class: `s3-qitem ${it.state}` },
                h("span", { class: "s3-qname", title: it.out }, icon(it.kind === "anim" ? "film" : "camera", 12), it.name),
                h("span", { class: "s3-qstate", title: it.error ?? "" }, `${state(it)} · ${it.done}/${it.total}${q.running === it && status ? ` · ${status}` : ""}`),
                h("button", { class: "btn btn-sm", title: t("m3.q.up"), disabled: i === 0, onclick: () => void q.move(it.id, -1) }, "▲"),
                h("button", { class: "btn btn-sm", title: t("m3.q.down"), disabled: i === q.items.length - 1, onclick: () => void q.move(it.id, 1) }, "▼"),
                it.state === "done" && it.kind === "anim" && it.video ? h("button", { class: "btn btn-sm", title: t("m3.showFile"), onclick: () => void api.reveal(it.video!) }, icon("open", 12)) : null,
                h("button", { class: "btn btn-sm", title: t("m3.q.remove"), onclick: () => void q.remove(it.id) }, icon("trash", 12)),
              ),
            )
          : [h("div", { class: "s3-hint" }, t("m3.q.empty"))]),
      );
      start.disabled = !!q.running || !q.unfinished().length;
      stop.disabled = !q.running;
    };
    const start = h("button", { class: "btn primary", onclick: () => void startQueue() }, icon("play", 13), t("m3.q.start")) as HTMLButtonElement;
    const stop = h("button", { class: "btn", onclick: () => q.stop() }, t("m3.q.stop")) as HTMLButtonElement;
    const clear = h("button", { class: "btn", onclick: () => void q.clearDone() }, t("m3.q.clearDone"));
    const add = h("button", { class: "btn", onclick: () => void queueAdd("anim") }, icon("plus", 13), t("m3.q.addAnim"));
    redraw = draw;
    q.onChange = draw;
    draw();
    dialog(t("m3.q.title"), h("div", {}, list, h("div", { class: "s3-hint" }, t("m3.q.hint"))), [add, clear, stop, start], () => {
      if (redraw === draw) redraw = null;
      if (q.onChange === draw) q.onChange = undefined;
    });
  }, (e) => toast(String((e as Error)?.message ?? e), "error"));
}
