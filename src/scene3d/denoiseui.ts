// The AI denoiser's weights in the app: kept in the models folder of the app's data, downloaded once when asked
// (after saying what and from where), checked against their SHA-256.
import { api, fileUrl, onEvent } from "../backend";
import { status } from "../dialogs";
import { t } from "../i18n";
import { dialog, h, icon, toast } from "../ui";
import { OIDN_WEIGHTS, setWeightsSource, sha256 } from "./denoise";

function weightsPath(): string | null {
  return status?.dataDir ? `${status.dataDir}\\models\\${OIDN_WEIGHTS.file}` : null;
}

async function readWeights(): Promise<Uint8Array | null> {
  const p = weightsPath();
  if (!p) return null;
  const [ok] = await api.filesExist([p]).catch(() => [false]);
  if (!ok) return null;
  const r = await fetch(fileUrl(p));
  return r.ok ? new Uint8Array(await r.arrayBuffer()) : null;
}

setWeightsSource(readWeights);

/** True once the weights are in place (asks to download them first when they are not). */
export async function ensureDenoiseWeights(): Promise<boolean> {
  const have = await readWeights().catch(() => null);
  if (have && (await sha256(have)) === OIDN_WEIGHTS.sha256) return true;
  const path = weightsPath();
  if (!path) return false;
  return new Promise((resolve) => {
    let busy = false;
    let done = false;
    const bar = h("div", { class: "pbar-fill" });
    const line = h("div", { class: "q-msg" }, "");
    const prog = h("div", { class: "cut-dl", hidden: true }, h("div", { class: "pbar" }, bar), line);
    const kb = (b: number) => (b / 1024).toFixed(0);
    const go = h("button", { class: "btn primary" }, icon("download", 14), t("m3.dn.download", { kb: kb(OIDN_WEIGHTS.size) })) as HTMLButtonElement;
    const cancel = h("button", { class: "btn" }, t("dlg.cancel"));
    let unlisten: (() => void) | null = null;
    const d = dialog(
      t("m3.dn.title"),
      h("div", { class: "form" }, h("p", { style: "margin:0" }, t("m3.dn.text")), h("p", { class: "keys-note", style: "margin:0" }, t("m3.dn.source"), " ", h("code", {}, OIDN_WEIGHTS.url)), prog),
      [cancel, go],
      () => {
        unlisten?.();
        if (busy) api.downloadCancel();
        resolve(done);
      },
    );
    cancel.addEventListener("click", () => d.close());
    go.addEventListener("click", async () => {
      busy = true;
      go.disabled = true;
      prog.hidden = false;
      unlisten = await onEvent<{ received: number; total: number }>("download-progress", (e) => {
        bar.style.width = `${((e.received / (e.total || OIDN_WEIGHTS.size)) * 100).toFixed(1)}%`;
        line.textContent = `${kb(e.received)} / ${kb(e.total || OIDN_WEIGHTS.size)} KB`;
      });
      try {
        await api.downloadFile(OIDN_WEIGHTS.url, path, OIDN_WEIGHTS.size);
        const got = await readWeights();
        if (!got || (await sha256(got)) !== OIDN_WEIGHTS.sha256) {
          await api.removeFile(path).catch(() => {});
          throw new Error(t("m3.dn.bad"));
        }
        busy = false;
        done = true;
        // (the renders look for them again)
        setWeightsSource(readWeights);
        toast(t("m3.dn.ready"));
        d.close();
      } catch (e) {
        busy = false;
        go.disabled = false;
        line.textContent = String((e as Error)?.message ?? e);
      }
    });
  });
}
