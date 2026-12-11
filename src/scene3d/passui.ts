// The settings of the render's extra passes: a material's name (its matte), subsurface scattering and AOV values;
// the render's Cryptomatte EXR and AOV pass names.
import { t } from "../i18n";
import { h, icon } from "../ui";
import { newLayer } from "./layers";
import type { Obj3, RenderLayer } from "./model";
import { P } from "./panels";
import { aovNames, sceneAovNames } from "./render";
import { lightGroups } from "./npr";
import { defaultSss } from "./sss";
import { changed, commit, E, snap } from "./state";

/** The material's subsurface scattering, name and AOV values. */
export function passMatSection(o: Obj3): HTMLElement {
  const { row, num, section, colorInput, textIn } = P;
  const m = o.mat!;
  const k = m.sss ?? 0;
  const names = sceneAovNames(E.s);
  return section(
    t("m3.ps.sec"),
    row(t("m3.ps.sss"), num(k, (v) => {
      const x = Math.max(0, Math.min(1, v));
      if (x > 0 && !m.sss) Object.assign(m, { ...defaultSss(), sssColor: m.sssColor ?? defaultSss().sssColor, sssRadius: m.sssRadius ?? defaultSss().sssRadius });
      m.sss = x;
    }, { step: 0.005, dec: 2, min: 0, max: 1 })),
    k > 0 ? row(t("m3.ps.sssColor"), colorInput(m.sssColor ?? defaultSss().sssColor, (v) => (m.sssColor = v))) : null,
    k > 0 ? row(t("m3.ps.sssRadius"), num(m.sssRadius ?? defaultSss().sssRadius, (v) => (m.sssRadius = Math.max(0.001, v)), { step: 0.002, dec: 3, min: 0.001, max: 10, unit: " m" })) : null,
    k > 0 ? h("div", { class: "s3-hint" }, t("m3.ps.sssHint")) : null,
    row(t("m3.ps.name"), textIn(m.name ?? "", (v) => (m.name = v.trim() || undefined))),
    h("div", { class: "s3-hint" }, t("m3.ps.nameHint")),
    ...names.map((n) => row(n, colorInput(m.aov?.[n] ?? "#000000", (v) => ((m.aov ??= {})[n] = v)))),
    names.length ? null : h("div", { class: "s3-hint" }, t("m3.ps.aovNone")),
  );
}

/** A change to the layers that changes the panel too. */
function layerEdit(f: () => void) {
  const b = snap();
  f();
  commit(b, t("m3.rl.sec"));
  changed("panels");
}

/** The render layers: each its objects (by collection), what becomes of the rest, shadows only, its own passes. */
export function layersSection(): HTMLElement {
  const { row, check, choice, textIn, section } = P;
  const r = E.s.render;
  const colls = E.s.colls ?? [];
  const passKeys = [
    ["depth", "m3.rn.pDepth"],
    ["normal", "m3.rn.pNormal"],
    ["ao", "m3.rn.pAo"],
    ["albedo", "m3.rn.pAlbedo"],
    ["emission", "m3.rn.pEmission"],
    ["mist", "m3.rn.pMist"],
    ["crypto", "m3.ps.crypto"],
    ["motion", "m3.ps.motion"],
  ] as const;
  const one = (L: RenderLayer) =>
    h(
      "div",
      { class: "s3-rlayer" },
      row(
        t("m3.rl.name"),
        check(L.on, (v) => (L.on = v), ""),
        textIn(L.name, (v) => (L.name = v.trim() || L.name)),
        h("button", { class: "btn btn-sm", title: t("m3.rl.remove"), onclick: () => layerEdit(() => (r.layers = r.layers!.filter((x) => x !== L))) }, icon("trash", 12)),
      ),
      colls.length
        ? row(
            t("m3.rl.colls"),
            h("div", { class: "s3-rlcolls" }, ...colls.map((c) => check(L.colls.includes(c.id), (v) => (L.colls = v ? [...L.colls, c.id] : L.colls.filter((x) => x !== c.id)), c.name))),
          )
        : h("div", { class: "s3-hint" }, t("m3.rl.noColls")),
      row("", check(!!L.shadows, (v) => layerEdit(() => (L.shadows = v || undefined)), t("m3.rl.shadows"))),
      L.shadows
        ? h("div", { class: "s3-hint" }, t("m3.rl.shadowsHint"))
        : row(t("m3.rl.others"), choice(L.others, [["hide", t("m3.rl.oHide")], ["holdout", t("m3.rl.oHoldout")], ["catch", t("m3.rl.oCatch")]], (v) => (L.others = v))),
      row("", check(!!L.passes, (v) => layerEdit(() => (L.passes = v ? { ...(r.passes ?? {}) } : undefined)), t("m3.rl.ownPasses"))),
      L.passes ? h("div", { class: "s3-rlcolls" }, ...passKeys.map(([k, label]) => check(!!L.passes![k], (v) => (L.passes![k] = v), t(label)))) : null,
    );
  return section(
    t("m3.rl.sec"),
    ...(r.layers ?? []).map(one),
    h("button", { class: "btn btn-sm", onclick: () => layerEdit(() => newLayer(E.s, `${t("m3.rl.layer")} ${(r.layers?.length ?? 0) + 1}`)) }, icon("plus", 12), t("m3.rl.add")),
    h("div", { class: "s3-hint" }, t("m3.rl.hint")),
  );
}

/** The render's Cryptomatte and AOV rows (in the passes section). */
export function passRenderRows(): (HTMLElement | null)[] {
  const { row, check, textIn, choice } = P;
  const r = E.s.render;
  return [
    row("", check(!!r.passes?.crypto, (v) => ((r.passes ??= {}).crypto = v), t("m3.ps.crypto"))),
    r.passes?.crypto ? h("div", { class: "s3-hint" }, t("m3.ps.cryptoHint")) : null,
    row("", check(!!r.passes?.motion, (v) => ((r.passes ??= {}).motion = v), t("m3.ps.motion"))),
    r.passes?.motion ? h("div", { class: "s3-hint" }, t("m3.ps.motionHint")) : null,
    lightGroups(E.s).length ? row("", check(!!r.passes?.lightgroups, (v) => ((r.passes ??= {}).lightgroups = v), t("m3.ps.lightgroups"))) : null,
    lightGroups(E.s).length && r.passes?.lightgroups ? h("div", { class: "s3-hint" }, t("m3.ps.lightgroupsHint")) : null,
    row("", check(!!r.passes?.exr, (v) => ((r.passes ??= {}).exr = v), t("m3.ps.exrAll"))),
    r.passes?.exr ? h("div", { class: "s3-hint" }, t("m3.ps.exrAllHint")) : null,
    r.passes?.crypto || r.passes?.exr
      ? row(
          t("m3.ps.exrComp"),
          choice(
            r.exrComp ?? "zip",
            [
              ["zip", "ZIP"],
              ["piz", "PIZ"],
              ["none", t("m3.ps.exrNone")],
            ],
            (v) => (r.exrComp = v),
          ),
        )
      : null,
    row(t("m3.ps.aovs"), textIn(aovNames(E.s).join(", "), (v) => (r.aovs = v.split(",").map((x) => x.trim()).filter(Boolean)))),
    h("div", { class: "s3-hint" }, t("m3.ps.aovsHint")),
  ];
}
