// The settings of the stylised looks: a material's toon shading, outline and holdout; a light's linking and group;
// the world's light group; the render's outlines.
import { t } from "../i18n";
import { h, iconButton } from "../ui";
import type { Obj3 } from "./model";
import { P } from "./panels";
import { defaultLines, defaultToon, lightGroups } from "./npr";
import { commit, E, snap } from "./state";

/** The material's stylised settings. */
export function nprMatSection(o: Obj3): HTMLElement {
  const { row, num, check, section, colorInput } = P;
  const m = o.mat!;
  const tn = m.toon;
  const lines = E.s.render.lines;
  return section(
    t("m3.npr.sec"),
    row("", check(!!tn?.on, (v) => (m.toon = { ...defaultToon(), ...m.toon, on: v }), t("m3.npr.toon"))),
    tn?.on ? row(t("m3.npr.bands"), num(tn.bands, (v) => (tn.bands = Math.max(2, Math.min(15, Math.round(v)))), { step: 0.05, dec: 0, min: 2, max: 15 })) : null,
    tn?.on ? row(t("m3.npr.soft"), num(tn.soft, (v) => (tn.soft = Math.max(0, Math.min(1, v))), { step: 0.005, dec: 2, min: 0, max: 1 })) : null,
    tn?.on ? row(t("m3.npr.shade"), num(tn.shade, (v) => (tn.shade = Math.max(0, Math.min(1, v))), { step: 0.005, dec: 2, min: 0, max: 1 })) : null,
    tn?.on ? h("div", { class: "s3-hint" }, t("m3.npr.toonHint")) : null,
    row("", check(!!m.line, (v) => (m.line = v), t("m3.npr.line")), m.line ? colorInput(m.lineColor ?? lines?.color ?? "#111111", (v) => (m.lineColor = v)) : null),
    m.line && lines?.by !== "material" ? h("div", { class: "s3-hint" }, t("m3.npr.lineHint")) : null,
    row("", check(!!m.holdout, (v) => (m.holdout = v), t("m3.npr.holdout"))),
    m.holdout ? h("div", { class: "s3-hint" }, t("m3.npr.holdoutHint")) : null,
  );
}

/** A light's linking (which objects it lights) and its light group. */
export function lightLinkSection(o: Obj3): HTMLElement {
  const { row, choice, section, textIn } = P;
  const l = o.light!;
  const link = l.link;
  const mode = link?.mode ?? "all";
  const nameOf = (id: string) => (id.startsWith("coll:") ? `▦ ${E.s.colls?.find((c) => c.id === id.slice(5))?.name ?? "?"}` : (E.s.objs.find((x) => x.id === id)?.name ?? "?"));
  const opts: [string, string][] = [
    ["", t("m3.npr.addTarget")],
    ...E.s.objs.filter((x) => x.kind === "mesh" && !link?.ids.includes(x.id)).map((x) => [x.id, x.name] as [string, string]),
    ...(E.s.colls ?? []).filter((c) => !link?.ids.includes(`coll:${c.id}`)).map((c) => [`coll:${c.id}`, `▦ ${c.name}`] as [string, string]),
  ];
  const groups = lightGroups(E.s);
  const list = h("datalist", { id: "s3-lgroups" }, ...groups.map((g) => h("option", { value: g })));
  const gin = textIn(l.group ?? "", (v) => (l.group = v.trim() || undefined));
  gin.setAttribute("list", "s3-lgroups");
  return section(
    t("m3.npr.linkSec"),
    row(
      t("m3.npr.lights"),
      choice(mode, [["all", t("m3.npr.lightsAll")], ["only", t("m3.npr.lightsOnly")], ["except", t("m3.npr.lightsExcept")]], (v) => {
        if (v === "all") delete l.link;
        else l.link = { ids: l.link?.ids ?? [], mode: v };
      }),
    ),
    ...(link
      ? [
          ...link.ids.map((id) =>
            h(
              "div",
              { class: "s3-prow" },
              h("span", { class: "s3-plabel" }, ""),
              h(
                "div",
                { class: "s3-pctl" },
                h("span", { class: "s3-texname" }, nameOf(id)),
                iconButton("x", t("m3.remove"), () => {
                  const b = snap();
                  link.ids = link.ids.filter((x) => x !== id);
                  commit(b);
                }, "s3-ib"),
              ),
            ),
          ),
          row("", choice("", opts, (v) => v && link.ids.push(v))),
          h("div", { class: "s3-hint" }, t("m3.npr.linkHint")),
        ]
      : []),
    row(t("m3.npr.group"), gin, list),
    h("div", { class: "s3-hint" }, t("m3.npr.groupHint")),
  );
}

/** The world's light group. */
export function worldGroupRow(): HTMLElement {
  const w = E.s.world;
  const inp = P.textIn(w.group ?? "", (v) => (w.group = v.trim() || undefined));
  return P.row(t("m3.npr.group"), inp);
}

/** The render's outlines. */
export function linesSection(): HTMLElement {
  const { row, num, check, choice, section, colorInput } = P;
  const r = E.s.render;
  const L = r.lines;
  return section(
    t("m3.npr.linesSec"),
    row("", check(!!L?.on, (v) => (r.lines = { ...defaultLines(), ...r.lines, on: v }), t("m3.npr.linesOn"))),
    ...(L?.on
      ? [
          row(t("m3.npr.width"), num(L.width, (v) => (L.width = Math.max(0.5, Math.min(12, v))), { step: 0.01, dec: 1, min: 0.5, max: 12, unit: " px" })),
          row(t("m3.color"), colorInput(L.color, (v) => (L.color = v))),
          row(t("m3.npr.crease"), num(L.crease, (v) => (L.crease = Math.max(1, Math.min(179, v))), { step: 0.5, dec: 0, min: 1, max: 179, unit: "°" })),
          row(t("m3.npr.depth"), num(L.depth, (v) => (L.depth = Math.max(0.001, Math.min(1, v))), { step: 0.002, dec: 3, min: 0.001, max: 1 })),
          row(
            t("m3.npr.by"),
            choice(L.by, [["all", t("m3.npr.byAll")], ["material", t("m3.npr.byMat")], ["coll", t("m3.npr.byColl")]], (v) => (L.by = v)),
          ),
          L.by === "coll" ? row(t("m3.npr.coll"), choice(L.coll ?? "", [["", t("m3.none")], ...(E.s.colls ?? []).map((c) => [c.id, c.name] as [string, string])], (v) => (L.coll = v || undefined))) : null,
          h("div", { class: "s3-hint" }, t("m3.npr.linesHint")),
        ]
      : []),
  );
}
