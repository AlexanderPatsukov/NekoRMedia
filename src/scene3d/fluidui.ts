// The fluid part of the physics tab: making a mesh a domain (smoke and fire, or liquid), a flow (what gives off
// smoke, fire or liquid) or an effector (a solid obstacle), with their settings.
import { t } from "../i18n";
import { h, icon } from "../ui";
import type { Obj3 } from "./model";
import { AIR, defaultDomain, defaultFlow, fluidFrames, liquidCount, type DomainData, type FlowData } from "./fluid";
import { P } from "./panels";
import { commit, E, nextRev, snap } from "./state";

// (panels.ts imports this file: its helpers are looked up when used)
const num = (...a: Parameters<typeof P.num>) => P.num(...a);
const row = (...a: Parameters<typeof P.row>) => P.row(...a);
const section = (...a: Parameters<typeof P.section>) => P.section(...a);
const check = (...a: Parameters<typeof P.check>) => P.check(...a);
const choice = <V extends string | number>(value: V, opts: [V, string][], apply: (v: V) => void) => P.choice(value, opts, apply);

function button(label: string, run: () => void, ic?: Parameters<typeof icon>[0]): HTMLElement {
  return h("button", {
    class: "btn btn-sm",
    onclick: () => {
      const b = snap();
      run();
      commit(b, label);
    },
  }, ic ? icon(ic, 13) : null, label);
}

function domainRows(o: Obj3, d: DomainData): (HTMLElement | null)[] {
  const bump = () => (o.rev = nextRev());
  const rows: (HTMLElement | null)[] = [
    // (the density is the air's or the liquid's: back to that kind's own on a change)
    row(t("m3.type"), choice(d.type, [["smoke", t("m3.fl.smoke")], ["liquid", t("m3.fl.liquid")]], (v) => ((d.type = v), (d.density = undefined), bump()))),
    row(t("m3.fl.res"), num(d.res, (v) => ((d.res = Math.max(8, Math.min(160, Math.round(v)))), bump()), { step: 0.2, dec: 0, min: 8, max: 160 })),
  ];
  if (d.type === "smoke")
    rows.push(
      row(t("m3.fl.heat"), num(d.heat, (v) => (d.heat = v), { step: 0.01, dec: 2, min: -10, max: 10 })),
      row(t("m3.fl.weight"), num(d.weight, (v) => (d.weight = v), { step: 0.01, dec: 2, min: -10, max: 10 })),
      row(t("m3.fl.swirl"), num(d.swirl, (v) => (d.swirl = Math.max(0, v)), { step: 0.005, dec: 2, min: 0, max: 5 })),
      row(t("m3.fl.fade"), num(d.fade, (v) => (d.fade = Math.max(0, v)), { step: 0.005, dec: 2, min: 0, max: 10 })),
      row(t("m3.fl.cool"), num(d.cool, (v) => (d.cool = Math.max(0, v)), { step: 0.005, dec: 2, min: 0, max: 10 })),
      row(t("m3.fl.flameLife"), num(d.flameLife, (v) => (d.flameLife = Math.max(0.02, v)), { step: 0.005, dec: 2, min: 0.02, max: 10, unit: " s" })),
      row(t("m3.fl.soot"), num(d.soot, (v) => (d.soot = Math.max(0, v)), { step: 0.005, dec: 2, min: 0, max: 5 })),
      row(t("m3.fl.thick"), num(d.thick, (v) => (d.thick = Math.max(0, v)), { step: 0.01, dec: 2, min: 0, max: 20 })),
      row(t("m3.fl.glow"), num(d.glow ?? 1, (v) => (d.glow = Math.max(0, v)), { step: 0.01, dec: 2, min: 0, max: 50 })),
      row(t("m3.fl.color"), P.colorInput(d.color, (v) => (d.color = v))),
      row(t("m3.fl.airDensity"), num(d.density ?? AIR, (v) => (d.density = Math.max(0, v)), { step: 0.01, dec: 2, min: 0, max: 1000, unit: " kg/m³" })),
    );
  else
    rows.push(
      row(t("m3.fl.flip"), num(d.flip, (v) => (d.flip = Math.max(0, Math.min(1, v))), { step: 0.002, dec: 3, min: 0, max: 1 })),
      row(t("m3.fl.seeds"), choice(d.seeds, [[1, "1"], [2, "8"], [3, "27"]], (v) => ((d.seeds = v), bump()))),
      row(t("m3.fl.smooth"), num(d.smooth, (v) => ((d.smooth = Math.max(0, Math.round(v))), bump()), { step: 0.05, dec: 0, min: 0, max: 10 })),
      row(t("m3.fl.density"), num(d.density ?? 1000, (v) => (d.density = Math.max(1, v)), { step: 1, dec: 0, min: 1, max: 30000, unit: " kg/m³" })),
    );
  const fr = fluidFrames(o);
  rows.push(
    h("div", { class: "s3-stat" }, fr ? t(d.type === "liquid" ? "m3.fl.statLiquid" : "m3.fl.stat", { n: fr, p: liquidCount(o) }) : t("m3.fl.notYet")),
    h("div", { class: "s3-hint" }, t(d.type === "smoke" ? "m3.fl.smokeNote" : "m3.fl.liquidNote")),
  );
  return rows;
}

function flowRows(o: Obj3, f: FlowData): (HTMLElement | null)[] {
  const kinds: [FlowData["kind"], string][] = [["smoke", t("m3.fl.smoke")], ["fire", t("m3.fl.fire")], ["liquid", t("m3.fl.liquid")]];
  const rows: (HTMLElement | null)[] = [row(t("m3.type"), choice(f.kind, kinds, (v) => {
    f.kind = v;
    f.mode = v === "liquid" ? "fill" : "inflow";
  }))];
  if (f.kind === "liquid") rows.push(row(t("m3.fl.mode"), choice(f.mode, [["fill", t("m3.fl.fill")], ["inflow", t("m3.fl.inflow")]], (v) => (f.mode = v))));
  else
    rows.push(
      row(t(f.kind === "fire" ? "m3.fl.fuel" : "m3.fl.amount"), num(f.amount, (v) => (f.amount = Math.max(0, v)), { step: 0.005, dec: 2, min: 0, max: 10 })),
      row(t("m3.fl.temp"), num(f.temp, (v) => (f.temp = v), { step: 0.005, dec: 2, min: -5, max: 10 })),
    );
  rows.push(
    row(t("m3.fl.vel"), ...[0, 1, 2].map((i) => num(f.vel[i], (v) => (f.vel[i] = v), { step: 0.01, dec: 2, min: -100, max: 100 }, undefined, `ax${i}`))),
    row(t("m3.fl.frames"), num(f.from, (v) => (f.from = Math.round(v)), { step: 0.1, dec: 0 }), f.kind === "liquid" && f.mode === "fill" ? null : num(f.to, (v) => (f.to = Math.round(v)), { step: 0.1, dec: 0 })),
    h("div", { class: "s3-hint" }, t(f.kind === "liquid" ? (f.mode === "fill" ? "m3.fl.fillNote" : "m3.fl.inflowNote") : "m3.fl.flowNote")),
  );
  return rows;
}

export function fluidSection(o: Obj3): HTMLElement {
  const fl = o.fluid;
  const remove = h("div", { class: "s3-presets" }, button(t("m3.fl.remove"), () => {
    delete o.fluid;
    o.rev = nextRev();
  }, "x"));
  if (!fl)
    return section(
      t("m3.fl.sec"),
      h("div", { class: "s3-hint" }, t("m3.fl.note")),
      h(
        "div",
        { class: "s3-presets" },
        button(t("m3.fl.addSmoke"), () => {
          o.fluid = defaultDomain("smoke");
          o.rev = nextRev();
        }),
        button(t("m3.fl.addLiquid"), () => {
          o.fluid = defaultDomain("liquid");
          // water: clear, smooth, refracting
          if (o.mat) Object.assign(o.mat, { color: "#ffffff", rough: 0.02, metal: 0, transmission: 1, ior: 1.33 });
          o.rev = nextRev();
        }),
        button(t("m3.fl.addFlow"), () => {
          o.fluid = defaultFlow("smoke", E.s.start, E.s.end);
        }),
        button(t("m3.fl.addEffector"), () => {
          o.fluid = { role: "effector" };
        }),
      ),
    );
  const title = fl.role === "domain" ? t("m3.fl.domain") : fl.role === "flow" ? t("m3.fl.flow") : t("m3.fl.effector");
  const rows = fl.role === "domain" ? domainRows(o, fl) : fl.role === "flow" ? flowRows(o, fl) : [h("div", { class: "s3-hint" }, t("m3.fl.effectorNote")), h("div", { class: "s3-hint" }, t(o.body?.type === "active" ? "m3.fl.bodyIn" : "m3.fl.bodyHint"))];
  if (fl.role !== "domain") rows.push(row("", check(o.visible, (v) => (o.visible = v), t("m3.fl.visible"))));
  return section(`${t("m3.fl.sec")}: ${title}`, ...rows, remove);
}
