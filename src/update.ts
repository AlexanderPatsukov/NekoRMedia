// Updates from GitHub Releases (src-tauri/src/update.rs): the check at start and every 6 hours, the notice in the
// corner when a newer version is out, its download with progress, and the restart, which waits for work that must
// not be cut (an export, a conversion, a recording, the Assistant) unless the person says otherwise. Settings →
// Updates shows the version and the two options. With nothing new it stays silent.
import { invoke, log } from "./applog";
import { isTauri, onEvent } from "./backend";
import { t } from "./i18n";
import { dialog, field, h, icon, toast } from "./ui";

/** What the shell reports for the update to wait on and to save (main.ts). */
export interface UpdateHost {
  /** the work running now that a restart would cut, as words for the person (empty: none) */
  busy(): string[];
  /** saves as a normal close does; false: the person called it off (an office document's question) */
  prepare(): Promise<boolean>;
}

interface Info {
  version: string;
  built: string | null;
  kind: "installed" | "portable" | "dev";
  off: "dev" | "no-key" | null;
}
interface Offer {
  version: string;
  notes: string;
  date: string | null;
}

const K_AUTO = "nv.update.auto";
const K_AHEAD = "nv.update.ahead";
const K_SKIP = "nv.update.skip";
const K_RAN = "nv.update.ranVersion";
const K_NOTES = "nv.update.notes";

const FIRST_CHECK = 20_000;
const EVERY = 6 * 3600_000;

const get = (k: string) => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const set = (k: string, v: string | null) => {
  try {
    if (v === null) localStorage.removeItem(k);
    else localStorage.setItem(k, v);
  } catch {
    /* not remembered */
  }
};
export const autoCheck = () => get(K_AUTO) !== "0";
export const downloadAhead = () => get(K_AHEAD) === "1";

let host: UpdateHost | null = null;
let info: Info | null = null;
let offer: Offer | null = null;
type Phase = "idle" | "downloading" | "ready" | "waiting";
let phase: Phase = "idle";
let got = 0;
let total: number | null = null;
/** recent (time, bytes) points for the speed */
let speedPts: [number, number][] = [];
let waitTimer = 0;
let timer = 0;
/** the version whose notice the person put away for now ("Later") */
let hidden = "";

export function setUpdateHost(x: UpdateHost) {
  host = x;
}

/** Semver order for "a.b.c[-pre]": whether `b` is newer than `a`. */
export function newer(a: string, b: string): boolean {
  const p = (s: string) => {
    const [core, pre] = s.trim().replace(/^v/, "").split("-", 2);
    return { n: core.split(".").map((x) => parseInt(x, 10) || 0), pre: pre ?? "" };
  };
  const x = p(a);
  const y = p(b);
  for (let i = 0; i < 3; i++) if ((y.n[i] ?? 0) !== (x.n[i] ?? 0)) return (y.n[i] ?? 0) > (x.n[i] ?? 0);
  if (!x.pre || !y.pre) return !y.pre && !!x.pre;
  return y.pre.localeCompare(x.pre, "en", { numeric: true }) > 0;
}

/** At start (main.ts): says "updated to" after an update, then checks in 20 s and every 6 hours. */
export async function startUpdates() {
  if (!isTauri()) return;
  info = await invoke<Info>("update_info").catch(() => null);
  if (!info) return;
  const ran = get(K_RAN);
  if (ran && newer(ran, info.version)) {
    const notes = get(K_NOTES) ?? "";
    const v = info.version;
    toast(t("upd.updated", { v }), "info", notes ? { label: t("upd.whatsNew"), run: () => notesDialog(v, notes) } : undefined);
    log("info", "update", `updated from ${ran} to ${v}`);
  }
  set(K_RAN, info.version);
  set(K_NOTES, null);
  void onEvent<{ got: number; total: number | null }>("update://progress", (p) => {
    got = p.got;
    total = p.total;
    const now = performance.now();
    speedPts.push([now, got]);
    while (speedPts.length > 2 && now - speedPts[0][0] > 3000) speedPts.shift();
    paint();
  });
  void onEvent<string>("update://downloaded", (v) => {
    if (!offer || offer.version !== v) return;
    phase = "ready";
    paint();
  });
  void onEvent<string>("update://failed", (e) => {
    if (phase !== "downloading") return;
    phase = "idle";
    paint();
    toast(failText(e), "error");
  });
  schedule();
}

function schedule() {
  clearTimeout(timer);
  if (!info || info.off || !autoCheck()) return;
  timer = window.setTimeout(async function tick() {
    if (autoCheck() && phase === "idle") await check(false).catch(() => {});
    // a downloaded update put away with "Later" comes back at the next check
    else if (phase === "ready" && hidden) {
      hidden = "";
      paint();
    }
    timer = window.setTimeout(tick, EVERY);
  }, FIRST_CHECK);
}

/** One check. `asked`: from the Settings button (a skipped version still shows). The result as a line for Settings. */
async function check(asked: boolean): Promise<string> {
  if (!info) return t("upd.failed", { why: "" });
  if (info.off === "dev") return t("upd.offDev");
  if (info.off === "no-key") return t("upd.offKey");
  try {
    const o = await invoke<Offer | null>("update_check");
    if (!o) return t("upd.latest");
    if (!asked && get(K_SKIP) === o.version) return t("upd.available", { v: o.version });
    if (!offer || offer.version !== o.version) {
      offer = o;
      phase = "idle";
    }
    if (asked) hidden = "";
    paint();
    if (downloadAhead() && phase === "idle") void startDownload();
    return t("upd.available", { v: o.version });
  } catch (e) {
    const why = String(e);
    if (!asked) return "";
    return why === "offline" ? t("upd.offline") : t("upd.failed", { why: t("upd.seeLog") });
  }
}

function failText(e: string): string {
  if (e === "offline") return t("upd.dlOffline");
  if (e === "signature") return t("upd.badSig");
  if (e.startsWith("not-writable")) return t("upd.notWritable");
  return t("upd.dlFailed");
}

async function startDownload() {
  if (!offer || phase === "downloading" || phase === "ready") return;
  phase = "downloading";
  got = 0;
  total = null;
  speedPts = [];
  paint();
  try {
    await invoke("update_download");
  } catch (e) {
    phase = "idle";
    paint();
    toast(failText(String(e)), "error");
  }
}

function cancelDownload() {
  void invoke("update_cancel").catch(() => {});
  phase = "idle";
  clearInterval(waitTimer);
  paint();
}

/** "Restart now": straight away when nothing would be cut, otherwise the person picks. */
function restart() {
  const busy = host?.busy() ?? [];
  if (!busy.length) return void install();
  const body = h(
    "div",
    { class: "upd-busy" },
    h("p", {}, t("upd.busyLead")),
    h("ul", {}, ...busy.map((b) => h("li", {}, b))),
    h("p", { class: "keys-note" }, t("upd.busyNote")),
  );
  const d = dialog(t("upd.busyTitle"), body, [
    h("button", { class: "btn", onclick: () => d.close() }, t("dlg.cancel")),
    h("button", { class: "btn", onclick: () => (d.close(), void install()) }, t("upd.anyway")),
    h("button", { class: "btn primary", onclick: () => (d.close(), waitThenInstall()) }, t("upd.afterWork")),
  ]);
}

function waitThenInstall() {
  phase = "waiting";
  paint();
  clearInterval(waitTimer);
  waitTimer = window.setInterval(() => {
    if (phase !== "waiting") return clearInterval(waitTimer);
    if ((host?.busy() ?? []).length) return;
    clearInterval(waitTimer);
    void install();
  }, 3000);
}

async function install() {
  if (!offer) return;
  if (host && !(await host.prepare())) {
    phase = "ready";
    return paint();
  }
  set(K_NOTES, offer.notes);
  log("info", "update", `restarting into ${offer.version}`);
  try {
    await invoke("update_install");
  } catch (e) {
    set(K_NOTES, null);
    phase = "idle";
    paint();
    const why = String(e);
    log("error", "update", `install: ${why}`);
    toast(why.startsWith("replace") || why.startsWith("start") ? t("upd.replaceFailed") : t("upd.installFailed"), "error");
  }
}

// ------------------------------------------------------------ the notice in the corner

let card: HTMLElement | null = null;

const mb = (n: number) => (n / 1048576).toFixed(n < 10 * 1048576 ? 1 : 0);

function speed(): number {
  if (speedPts.length < 2) return 0;
  const [t0, b0] = speedPts[0];
  const [t1, b1] = speedPts[speedPts.length - 1];
  return t1 > t0 ? ((b1 - b0) * 1000) / (t1 - t0) : 0;
}

function paint() {
  if (!offer || (hidden === offer.version && (phase === "idle" || phase === "ready"))) {
    card?.remove();
    card = null;
    document.body.classList.remove("upd-on");
    return;
  }
  const o = offer;
  // while it downloads only the bar and the numbers change (the Cancel button stays the same element)
  if (phase === "downloading" && card?.dataset.phase === "downloading") return progressText(card);
  card ??= document.body.appendChild(h("div", { class: "upd-card", role: "status", "aria-live": "polite" }));
  // toasts move up above the notice
  document.body.classList.add("upd-on");
  card.replaceChildren();
  card.dataset.phase = phase;
  const title = h("div", { class: "upd-title" }, icon("cloudDown", 14), h("span", {}, t("upd.available.title", { v: o.version })));
  const later = h("button", { class: "btn btn-sm", onclick: () => ((hidden = o.version), paint()) }, t("upd.later"));
  const notes = h("button", { class: "btn btn-sm", onclick: () => notesDialog(o.version, o.notes) }, t("upd.whatsNew"));
  if (phase === "idle") {
    card.append(
      title,
      h("div", { class: "upd-row" }, notes, later, h("button", { class: "btn btn-sm primary", onclick: () => void startDownload() }, t("upd.update"))),
      h("button", { class: "upd-skip", onclick: () => (set(K_SKIP, o.version), (hidden = o.version), paint()) }, t("upd.skip")),
    );
  } else if (phase === "downloading") {
    card.append(
      title,
      h("div", { class: "pbar" }, h("div", { class: "pbar-fill" })),
      h("div", { class: "upd-row" }, h("span", { class: "upd-meta" }), h("button", { class: "btn btn-sm", onclick: cancelDownload }, t("dlg.cancel"))),
    );
    progressText(card);
  } else if (phase === "ready") {
    card.append(
      h("div", { class: "upd-title" }, icon("cloudDown", 14), h("span", {}, t("upd.ready", { v: o.version }))),
      h("div", { class: "upd-row" }, notes, later, h("button", { class: "btn btn-sm primary", onclick: restart }, t("upd.restart"))),
    );
  } else {
    card.append(
      h("div", { class: "upd-title" }, icon("cloudDown", 14), h("span", {}, t("upd.waiting", { v: o.version }))),
      h("div", { class: "upd-row" }, h("button", { class: "btn btn-sm", onclick: () => ((phase = "ready"), clearInterval(waitTimer), paint()) }, t("dlg.cancel")), h("button", { class: "btn btn-sm", onclick: () => void install() }, t("upd.anyway"))),
    );
  }
}

function progressText(el: HTMLElement) {
  const fill = el.querySelector<HTMLElement>(".pbar-fill");
  const meta = el.querySelector<HTMLElement>(".upd-meta");
  if (fill) fill.style.width = `${total ? Math.min(100, (got / total) * 100).toFixed(1) : 0}%`;
  const sp = speed();
  const size = total ? t("upd.ofMb", { got: mb(got), total: mb(total) }) : t("upd.mb", { got: mb(got) });
  if (meta) meta.textContent = sp > 0 ? `${size} · ${t("upd.speed", { s: mb(sp) })}` : size;
}

/** Release notes as plain text: Markdown's marks dropped, its lists kept as lines with bullets. */
export function plainNotes(md: string): string {
  return md
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) =>
      l
        .replace(/^\s{0,3}#{1,6}\s+/, "")
        .replace(/^(\s*)[-*+]\s+/, "$1• ")
        .replace(/\*\*(.+?)\*\*/g, "$1")
        .replace(/__(.+?)__/g, "$1")
        .replace(/`([^`]+)`/g, "$1")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1"),
    )
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function notesDialog(v: string, notes: string) {
  const body = h("div", { class: "upd-notes" }, plainNotes(notes) || t("upd.noNotes"));
  const d = dialog(t("upd.notesTitle", { v }), body, [h("button", { class: "btn primary", onclick: () => d.close() }, t("dlg.close"))]);
}

// ------------------------------------------------------------ Settings → Updates

/** The Updates part of Settings. */
export function updatesSettings(): HTMLElement[] {
  const i = info;
  const ver = i ? (i.built ? t("upd.versionBuilt", { v: i.version, d: i.built }) : i.version) : "…";
  const kind = i ? t(i.kind === "installed" ? "upd.kindInstalled" : i.kind === "portable" ? "upd.kindPortable" : "upd.kindDev") : "";
  const line = h("span", { class: "upd-line" });
  const btn = h("button", { class: "btn btn-sm" }, icon("refresh", 13), t("upd.check")) as HTMLButtonElement;
  btn.onclick = async () => {
    btn.disabled = true;
    line.textContent = t("upd.checking");
    line.textContent = await check(true);
    btn.disabled = false;
  };
  if (i?.off) {
    btn.disabled = true;
    line.textContent = i.off === "dev" ? t("upd.offDev") : t("upd.offKey");
  }
  const chk = (key: string, on: boolean, label: string, after?: () => void) => {
    const c = h("input", { type: "checkbox", class: "chk", checked: on }) as HTMLInputElement;
    c.addEventListener("change", () => {
      set(key, c.checked ? "1" : "0");
      after?.();
    });
    return h("label", { class: "check-line" }, c, h("span", {}, label));
  };
  return [
    field(t("upd.title"), h("div", { class: "mono-path" }, ver, kind ? ` · ${kind}` : "")),
    field("", h("div", { class: "form-row" }, btn, line)),
    chk(K_AUTO, autoCheck(), t("upd.auto"), schedule),
    chk(K_AHEAD, downloadAhead(), t("upd.ahead")),
  ];
}
