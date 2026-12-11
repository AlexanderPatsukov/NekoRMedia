// The settings of the ocean, multires and the newer modifiers in the modifier tab (the rest are in panels.ts).
import { t } from "../i18n";
import { h, icon } from "../ui";
import { normalDialog } from "./bakeui";
import type { Modifier, Obj3 } from "./model";
import { addMultiresLevel, applyMultiresBase, beginMultires, dropHigherLevels, endMultires, MAX_MULTIRES, multiresSwapped } from "./multires";
import { P } from "./panels";
import { metaFamily, metaMesh } from "./meta";
import { commit, E, nextRev, snap } from "./state";
import { hookAssign } from "./mods2";
import { groupKeys, VG } from "./mesh";

export function extraModRows(o: Obj3, md: Modifier, bump: () => void): HTMLElement[] {
  const { row, num, choice, check } = P;
  const rows: HTMLElement[] = [];
  const hint = (k: Parameters<typeof t>[0]) => h("div", { class: "s3-hint" }, t(k));
  const m = { step: 0.002, dec: 3, unit: " m" };
  switch (md.type) {
    case "bevel":
      rows.push(row(t("m3.mod.width"), num(md.width, (v) => ((md.width = Math.max(0, v)), bump()), { ...m, min: 0 })));
      rows.push(row(t("m3.mod.angle"), num(md.angle, (v) => ((md.angle = Math.max(0, Math.min(180, v))), bump()), { step: 0.5, dec: 0, min: 0, max: 180, unit: "°" })));
      rows.push(hint("m3.mod.bevelHint"));
      return rows;
    case "screw":
      rows.push(row(t("m3.axis"), choice(md.axis, [[0, "X"], [1, "Y"], [2, "Z"]], (v) => ((md.axis = v as 0 | 1 | 2), bump()))));
      rows.push(row(t("m3.mod.angle"), num(md.angle, (v) => ((md.angle = v), bump()), { step: 1, dec: 0, min: -3600, max: 3600, unit: "°" })));
      rows.push(row(t("m3.mod.steps"), num(md.steps, (v) => ((md.steps = Math.max(1, Math.min(512, Math.round(v)))), bump()), { step: 0.1, dec: 0, min: 1, max: 512 })));
      rows.push(row(t("m3.mod.height"), num(md.height, (v) => ((md.height = v), bump()), { step: 0.01, dec: 2, unit: " m" })));
      rows.push(hint("m3.mod.screwHint"));
      return rows;
    case "skin":
      rows.push(row(t("m3.mod.radius"), num(md.radius, (v) => ((md.radius = Math.max(0.0005, v)), bump()), { ...m, min: 0.0005 })));
      rows.push(row(t("m3.mod.detail"), num(md.detail, (v) => ((md.detail = Math.max(1, Math.min(8, Math.round(v)))), bump()), { step: 0.05, dec: 0, min: 1, max: 8 })));
      rows.push(hint("m3.mod.skinHint"));
      return rows;
    case "wireframe":
      rows.push(row(t("m3.thickness"), num(md.thick, (v) => ((md.thick = Math.max(0.00001, v)), bump()), { ...m, min: 0 })));
      return rows;
    case "weld":
      rows.push(row(t("m3.mod.dist"), num(md.dist, (v) => ((md.dist = Math.max(0, v)), bump()), { step: 0.0005, dec: 4, min: 0, unit: " m" })));
      return rows;
    case "smooth":
      rows.push(row(t("m3.mod.factor"), num(md.factor, (v) => ((md.factor = v), bump()), { step: 0.005, dec: 2, min: -2, max: 2 })));
      rows.push(row(t("m3.mod.repeat"), num(md.repeat, (v) => ((md.repeat = Math.max(0, Math.min(200, Math.round(v)))), bump()), { step: 0.1, dec: 0, min: 0, max: 200 })));
      return rows;
    case "hook": {
      const opts: [string, string][] = [["", t("m3.none")], ...E.s.objs.filter((x) => x.id !== o.id).map((x) => [x.id, x.name] as [string, string])];
      rows.push(row(t("m3.mod.object"), choice(md.target ?? "", opts, (v) => ((md.target = v || null), hookAssign(E.s, o, md), bump()))));
      rows.push(row(t("m3.mod.strength"), num(md.strength, (v) => ((md.strength = Math.max(0, Math.min(1, v))), bump()), { step: 0.005, dec: 2, min: 0, max: 1 })));
      rows.push(row(t("m3.mod.falloff"), num(md.radius, (v) => ((md.radius = Math.max(0, v)), bump()), { step: 0.01, dec: 2, min: 0, unit: " m" })));
      rows.push(row(t("m3.vg.group"), choice(md.group ?? "", [["", t("m3.none")], ...groupKeys(o.mesh).map((k) => [k, k.slice(VG.length)] as [string, string])], (v) => ((md.group = v || undefined), bump()))));
      if (md.target)
        rows.push(
          h("div", { class: "s3-presets" }, h("button", { class: "btn btn-sm", title: t("m3.mod.hookResetTip"), onclick: () => { const b = snap(); hookAssign(E.s, o, md); bump(); commit(b, t("m3.mod.hookReset")); } }, t("m3.mod.hookReset"))),
        );
      rows.push(hint("m3.mod.hookHint"));
      return rows;
    }
    case "wave":
      rows.push(row(t("m3.mod.height"), num(md.height, (v) => ((md.height = v), bump()), { step: 0.005, dec: 3, unit: " m" })));
      rows.push(row(t("m3.mod.width"), num(md.width, (v) => ((md.width = Math.max(0.0001, v)), bump()), { step: 0.01, dec: 2, min: 0.0001, unit: " m" })));
      rows.push(row(t("m3.oc.speed"), num(md.speed, (v) => ((md.speed = v), bump()), { step: 0.005, dec: 2 })));
      rows.push(row("", check(md.radial, (v) => ((md.radial = v), bump()), t("m3.mod.radial"))));
      return rows;
    case "cast":
      rows.push(row(t("m3.mod.shape"), choice(md.shape, [["sphere", t("m3.ph.sphere")], ["cylinder", t("m3.ph.cylinder")], ["cube", t("m3.ph.box")]], (v) => ((md.shape = v), bump()))));
      rows.push(row(t("m3.mod.factor"), num(md.factor, (v) => ((md.factor = v), bump()), { step: 0.005, dec: 2, min: -2, max: 2 })));
      return rows;
  }
  if (md.type === "ocean") {
    rows.push(row(t("m3.oc.geo"), choice(md.geo, [["generate", t("m3.oc.generate")], ["displace", t("m3.oc.displace")]], (v) => ((md.geo = v), bump()))));
    if (md.geo === "generate") {
      rows.push(row(t("m3.oc.size"), num(md.size, (v) => ((md.size = Math.max(0.1, v)), bump()), { step: 0.1, dec: 1, min: 0.1, unit: " m" })));
      rows.push(row(t("m3.oc.res"), num(md.res, (v) => ((md.res = Math.max(2, Math.min(512, Math.round(v)))), bump()), { step: 0.5, dec: 0, min: 2, max: 512 })));
    }
    rows.push(row(t("m3.oc.spectrum"), choice(md.spectrum, [["phillips", "Phillips"], ["jonswap", "JONSWAP"]], (v) => ((md.spectrum = v), bump()))));
    rows.push(row(t("m3.oc.wind"), num(md.wind, (v) => ((md.wind = Math.max(0.5, v)), bump()), { step: 0.05, dec: 1, min: 0.5, max: 60, unit: " m/s" })));
    rows.push(row(t("m3.oc.dir"), num(md.dir, (v) => ((md.dir = v), bump()), { step: 0.5, dec: 0, unit: "°" })));
    rows.push(row(t("m3.oc.align"), num(md.align, (v) => ((md.align = Math.max(0, Math.min(1, v))), bump()), { step: 0.005, dec: 2, min: 0, max: 1 })));
    rows.push(row(t("m3.oc.scale"), num(md.scale, (v) => ((md.scale = Math.max(0, v)), bump()), { step: 0.005, dec: 2, min: 0 })));
    rows.push(row(t("m3.oc.choppy"), num(md.choppy, (v) => ((md.choppy = Math.max(0, v)), bump()), { step: 0.005, dec: 2, min: 0, max: 3 })));
    rows.push(row(t("m3.oc.minWave"), num(md.minWave, (v) => ((md.minWave = Math.max(0.05, v)), bump()), { step: 0.005, dec: 2, min: 0.05, unit: " m" })));
    rows.push(row(t("m3.oc.time"), num(md.time, (v) => ((md.time = v), bump()), { step: 0.01, dec: 2, unit: " s" })));
    rows.push(row(t("m3.oc.speed"), num(md.speed, (v) => ((md.speed = v), bump()), { step: 0.005, dec: 2 })));
    rows.push(row(t("m3.oc.foam"), num(md.foam, (v) => ((md.foam = Math.max(0, Math.min(1, v))), bump()), { step: 0.005, dec: 2, min: 0, max: 1 })));
    rows.push(row(t("m3.mod.seed"), num(md.seed, (v) => ((md.seed = Math.round(v)), bump()), { step: 0.1, dec: 0, min: 0 })));
    rows.push(h("div", { class: "s3-hint" }, t("m3.oc.hint")));
  } else if (md.type === "multires") {
    const busy = multiresSwapped(o);
    const act = (label: string, f: () => void, dis = false) =>
      h("button", {
        class: "btn btn-sm",
        disabled: dis || busy,
        onclick: () => {
          const b = snap();
          f();
          o.rev = nextRev();
          commit(b, label);
        },
      }, label);
    rows.push(h("div", { class: "s3-stat" }, t("m3.mr.stat", { n: md.levels })));
    const setLevel = (v: number) => {
      const lv = Math.max(0, Math.min(md.levels, Math.round(v)));
      if (lv === md.sculpt) return;
      // while sculpting: the old level goes back into its offsets, the new one comes in
      if (busy) {
        endMultires(o);
        md.sculpt = lv;
        beginMultires(o);
      } else md.sculpt = lv;
      bump();
    };
    rows.push(row(t("m3.mr.sculpt"), num(md.sculpt, setLevel, { step: 0.05, dec: 0, min: 0, max: md.levels })));
    rows.push(row(t("m3.levelsRender"), num(md.render, (v) => ((md.render = Math.max(0, Math.min(md.levels, Math.round(v)))), bump()), { step: 0.05, dec: 0, min: 0, max: md.levels })));
    rows.push(
      h(
        "div",
        { class: "s3-presets" },
        act(t("m3.mr.subdivide"), () => addMultiresLevel(md), md.levels >= MAX_MULTIRES),
        act(t("m3.mr.dropHigher"), () => dropHigherLevels(md), md.sculpt >= md.levels),
        act(t("m3.mr.applyBase"), () => applyMultiresBase(o, md), !md.sculpt),
        h("button", { class: "btn btn-sm", disabled: busy || !md.sculpt || !o.mesh?.uv, title: o.mesh?.uv ? "" : t("m3.uv.none"), onclick: () => normalDialog(o) }, icon("image", 12), t("m3.mr.bake")),
      ),
    );
    rows.push(h("div", { class: "s3-hint" }, t(busy ? "m3.mr.busy" : o.mods?.find((x) => x.on) !== md ? "m3.mr.first" : "m3.mr.hint")));
    void E;
  }
  return rows;
}

/** A metaball's settings (the family's grid and threshold on its first member). */
export function metaTab(o: Obj3): HTMLElement[] {
  const { row, num, choice, check, section } = P;
  const d = o.meta!;
  const bump = () => (o.rev = nextRev());
  const fam = metaFamily(E.s, o);
  const baseObj = fam[0];
  const rows: (HTMLElement | null)[] = [
    row(t("m3.type"), choice(d.shape, [["ball", t("m3.mb.ball")], ["capsule", t("m3.mb.capsule")], ["box", t("m3.mb.box")]], (v) => ((d.shape = v), bump()))),
    row(t("m3.mb.radius"), num(d.r, (v) => ((d.r = Math.max(0.01, v)), bump()), { step: 0.005, dec: 3, min: 0.01, unit: " m" })),
    d.shape === "capsule" ? row(t("m3.mb.length"), num(d.size[0], (v) => ((d.size[0] = Math.max(0, v)), bump()), { step: 0.005, dec: 3, min: 0, unit: " m" })) : null,
    d.shape === "box" ? row(t("m3.mb.size"), ...[0, 1, 2].map((k) => num(d.size[k], (v) => ((d.size[k] = Math.max(0, v)), bump()), { step: 0.005, dec: 3, min: 0 }, undefined, `ax${k}`))) : null,
    row(t("m3.mb.stiff"), num(d.stiff, (v) => ((d.stiff = Math.max(0.01, v)), bump()), { step: 0.005, dec: 2, min: 0.01, max: 10 })),
    row("", check(d.neg, (v) => ((d.neg = v), bump()), t("m3.mb.neg"))),
  ];
  const famRows: (HTMLElement | null)[] =
    baseObj?.id === o.id
      ? [
          row(t("m3.mb.res"), num(d.res, (v) => ((d.res = Math.max(0.005, v)), bump()), { step: 0.002, dec: 3, min: 0.005, unit: " m" })),
          row(t("m3.mb.renderRes"), num(d.renderRes, (v) => ((d.renderRes = Math.max(0.005, v)), bump()), { step: 0.002, dec: 3, min: 0.005, unit: " m" })),
          row(t("m3.mb.thresh"), num(d.thresh, (v) => ((d.thresh = Math.max(0.001, v)), bump()), { step: 0.005, dec: 3, min: 0.001, max: 10 })),
          h("div", { class: "s3-stat" }, t("m3.mb.family", { n: fam.length })),
        ]
      : [h("div", { class: "s3-hint" }, t("m3.mb.member", { name: baseObj?.name ?? "" }))];
  return [
    section(t("m3.mb.title"), ...rows),
    section(
      t("m3.mb.familySec"),
      ...famRows,
      h(
        "div",
        { class: "s3-presets" },
        h("button", {
          class: "btn btn-sm",
          onclick: () => {
            const b = snap();
            // the family's surface becomes this object's mesh; the other members go
            const m = metaMesh(E.s, baseObj);
            for (const x of fam) if (x.id !== baseObj.id) E.s.objs = E.s.objs.filter((y) => y.id !== x.id);
            baseObj.mesh = m;
            delete baseObj.meta;
            baseObj.rev = nextRev();
            E.sel = [baseObj.id];
            E.active = baseObj.id;
            commit(b, t("m3.mb.convert"));
          },
        }, t("m3.mb.convert")),
      ),
      h("div", { class: "s3-hint" }, t("m3.mb.hint")),
    ),
  ];
}
