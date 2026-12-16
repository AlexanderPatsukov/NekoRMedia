// The Assistant's settings, on the right of its tab: the model (shared with the Browser's translator), the access
// mode and the groups of tools. The model's part was the Browser's settings before.
import * as AI from "../browser/ai";
import { t, type I18nKey } from "../i18n";
import { h } from "../ui";
import { asstPrefs, DEFAULT_BANKS, setAsstPrefs, type ToolGroup } from "./prefs";

const tt = (k: string, p?: Record<string, string | number>) => t(k as I18nKey, p);
const field = (label: string, ...kids: HTMLElement[]) => h("label", { class: "field" }, h("span", {}, label), h("div", { class: "form-row" }, ...kids));

/** the server, its key and the two models */
export function modelSection(): HTMLElement {
  const p = AI.aiPrefs();
  const status = h("small", { class: "as-st" });
  const base = h("input", { class: "inp grow", value: p.base, placeholder: "http://127.0.0.1:8888/v1", spellcheck: false }) as HTMLInputElement;
  // a known server by its address, or "your own"
  const norm = (u: string) => u.trim().replace(/\/+$/, "").toLowerCase();
  const provider = h("select", { class: "sel" }) as HTMLSelectElement;
  const drawProvider = () => {
    const cur = norm(AI.aiPrefs().base);
    const known = AI.PROVIDERS.findIndex((x) => norm(x.base) === cur);
    provider.replaceChildren(...AI.PROVIDERS.map((x, i) => h("option", { value: String(i), selected: i === known }, x.name)), h("option", { value: "", selected: known < 0 }, tt("br.set.ai.own")));
  };
  drawProvider();
  const key = h("input", { class: "inp grow", type: "password", value: p.key, placeholder: tt("br.set.ai.keyPh"), autocomplete: "off" }) as HTMLInputElement;
  const chatSel = h("select", { class: "sel grow" }) as HTMLSelectElement;
  const fastSel = h("select", { class: "sel grow" }) as HTMLSelectElement;
  const load = async () => {
    status.textContent = tt("br.set.ai.checking");
    status.className = "as-st";
    try {
      const list = await AI.models(true);
      const label = (m: AI.ModelInfo) => [AI.modelName(m), m.vision ? tt("br.set.ai.sees") : "", m.loaded ? tt("br.set.ai.loaded") : ""].filter(Boolean).join(" · ");
      const opts = (cur: string) => [h("option", { value: "" }, tt("br.ai.auto")), ...list.map((m) => h("option", { value: m.id }, label(m)))].map((o) => (((o as HTMLOptionElement).selected = (o as HTMLOptionElement).value === cur), o));
      chatSel.replaceChildren(...opts(AI.aiPrefs().model));
      fastSel.replaceChildren(...opts(AI.aiPrefs().fast));
      status.textContent = tt("br.set.ai.ok", { n: list.length });
      status.classList.add("ok");
    } catch (e) {
      chatSel.replaceChildren(h("option", { value: "" }, tt("br.ai.auto")));
      fastSel.replaceChildren(h("option", { value: "" }, tt("br.ai.auto")));
      status.textContent = tt("br.set.ai.bad", { e: String(e) });
      status.classList.add("bad");
    }
  };
  provider.addEventListener("change", () => {
    const x = AI.PROVIDERS[Number(provider.value)];
    if (!provider.value || !x) return void base.focus();
    base.value = x.base;
    // another server: its own model names
    AI.setAiPrefs({ base: x.base, model: "", fast: "" });
    if (x.key && !key.value) key.focus();
    void load();
  });
  base.addEventListener("change", () => {
    AI.setAiPrefs({ base: base.value.trim() });
    drawProvider();
    void load();
  });
  key.addEventListener("change", () => {
    AI.setAiPrefs({ key: key.value.trim() });
    void load();
  });
  chatSel.addEventListener("change", () => AI.setAiPrefs({ model: chatSel.value }));
  fastSel.addEventListener("change", () => AI.setAiPrefs({ fast: fastSel.value }));
  void load();
  return h(
    "div",
    { class: "as-set-sec" },
    h("h3", {}, t("as.set.model")),
    h("p", { class: "as-note" }, t("as.set.modelD")),
    field(tt("br.set.ai.provider"), provider, base),
    status,
    field(tt("br.set.ai.key"), key),
    field(tt("as.set.chat"), chatSel),
    field(tt("as.set.fast"), fastSel),
  );
}

/** the whole column: model, access, tools */
export function settingsColumn(): HTMLElement {
  const p = asstPrefs();
  const mode = (v: "read" | "ask" | "free", label: I18nKey, note: I18nKey) =>
    h("label", { class: "as-radio" }, h("input", { type: "radio", name: "as-mode", checked: p.mode === v, onchange: () => setAsstPrefs({ mode: v }) }), h("span", {}, h("b", {}, t(label)), h("small", {}, t(note))));
  const group = (g: ToolGroup, label: I18nKey, note: I18nKey) =>
    h(
      "label",
      { class: "as-radio" },
      h("input", {
        type: "checkbox",
        class: "chk",
        checked: p.groups[g] !== false,
        onchange: (e: Event) => setAsstPrefs({ groups: { ...asstPrefs().groups, [g]: (e.target as HTMLInputElement).checked } }),
      }),
      h("span", {}, h("b", {}, t(label)), h("small", {}, t(note))),
    );
  return h(
    "div",
    { class: "as-set" },
    modelSection(),
    h(
      "div",
      { class: "as-set-sec" },
      h("h3", {}, t("as.set.access")),
      mode("read", "as.mode.read", "as.mode.readD"),
      mode("ask", "as.mode.ask", "as.mode.askD"),
      mode("free", "as.mode.free", "as.mode.freeD"),
      h("p", { class: "as-note" }, t("as.set.always")),
    ),
    h(
      "div",
      { class: "as-set-sec" },
      h("h3", {}, t("as.set.tools")),
      group("app", "as.grp.app", "as.grp.appD"),
      group("browser", "as.grp.browser", "as.grp.browserD"),
      group("computer", "as.grp.computer", "as.grp.computerD"),
      h(
        "label",
        { class: "as-radio" },
        h("input", { type: "checkbox", class: "chk", checked: p.shell, onchange: (e: Event) => setAsstPrefs({ shell: (e.target as HTMLInputElement).checked }) }),
        h("span", {}, h("b", {}, t("as.set.shell")), h("small", {}, t("as.set.shellD"))),
      ),
    ),
    banksSection(),
  );
}

/** the sites where the Assistant only reads (banks, payments): one per line */
function banksSection(): HTMLElement {
  const box = h("textarea", { class: "input as-banks", rows: 6, spellcheck: false }) as HTMLTextAreaElement;
  box.value = asstPrefs().banks.join("\n");
  const save = () => {
    const list = [...new Set(box.value.split(/[\s,;]+/).map((x) => x.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "")).filter(Boolean))];
    setAsstPrefs({ banks: list });
  };
  box.addEventListener("change", save);
  const reset = h("button", { class: "btn", onclick: () => ((box.value = DEFAULT_BANKS.join("\n")), save()) }, t("as.set.banksReset"));
  return h("div", { class: "as-set-sec" }, h("h3", {}, t("as.set.banks")), h("p", { class: "as-note" }, t("as.set.banksD")), box, h("div", {}, reset));
}
