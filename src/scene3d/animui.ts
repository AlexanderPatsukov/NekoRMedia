// The Animation tab of the properties: the object's NLA strips (actions laid out in time, on layers), its drivers
// (properties worked out by a formula), and for armatures, taking over another armature's motion (retargeting).
import { t } from "../i18n";
import { h, icon, iconButton, showMenu, toast, type MenuItem } from "../ui";
import { byId, newId, propDef, type Action, type Driver, type Obj3, type Strip } from "./model";
import { actionRange, compileExpr, exprNames, newStrip, pushDown, stripEnd, stripToKeys } from "./nla";
import { P } from "./panels";
import { boneMap, keyedRange, retarget } from "./retarget";
import { commit, E, nextRev, snap } from "./state";
import { defaultViz } from "./animtools";

// (panels.ts imports this file too: its helpers are looked up when used, not when this loads)
const num = (...a: Parameters<typeof P.num>) => P.num(...a);
const row = (...a: Parameters<typeof P.row>) => P.row(...a);
const section = (...a: Parameters<typeof P.section>) => P.section(...a);
const check = (...a: Parameters<typeof P.check>) => P.check(...a);
const choice = <V extends string | number>(value: V, opts: [V, string][], apply: (v: V) => void) => P.choice(value, opts, apply);
const keyBtn = (...a: Parameters<typeof P.keyBtn>) => P.keyBtn(...a);
const stop = (...a: Parameters<typeof P.stop>) => P.stop(...a);

/** The properties of an object a driver can set or read, with their numbers' names. */
export function propChoices(o: Obj3): [string, string, string[]][] {
  const xyz = ["X", "Y", "Z"],
    rgb = ["R", "G", "B"];
  const out: [string, string, string[]][] = [
    ["pos", t("m3.location"), xyz],
    ["rot", t("m3.rotation"), xyz],
    ["scl", t("m3.scale"), xyz],
  ];
  if (o.mat) out.push(["mat.color", t("m3.baseColor"), rgb], ["mat.rough", t("m3.roughness"), [""]], ["mat.metal", t("m3.metallic"), [""]], ["mat.opacity", t("m3.opacity"), [""]], ["mat.emit", t("m3.emission"), [""]]);
  if (o.light) out.push(["light.power", t("m3.an.power"), [""]], ["light.color", t("m3.an.lightColor"), rgb]);
  if (o.cam) out.push(["cam.fov", t("m3.an.fov"), [""]], ["cam.focus", t("m3.an.focus"), [""]]);
  for (const k of o.shapes ?? []) out.push([`shape.${k.id}`, `${t("m3.an.shape")}: ${k.name}`, [""]]);
  for (const b of o.arm?.bones ?? []) {
    out.push([`pose.${b.id}.rot`, `${b.name} · ${t("m3.rotation")}`, xyz]);
    out.push([`pose.${b.id}.pos`, `${b.name} · ${t("m3.location")}`, xyz]);
  }
  return out;
}

const chans = (o: Obj3, prop: string) => propChoices(o).find((p) => p[0] === prop)?.[2] ?? [""];

// ------------------------------------------------------------ NLA

function stripRow(o: Obj3, st: Strip, bump: () => void): HTMLElement {
  const acts = E.s.actions ?? [];
  const a = acts.find((x) => x.id === st.action);
  const end = stripEnd(st, a);
  const head = h(
    "div",
    { class: "s3-modh" },
    check(!st.mute, (v) => ((st.mute = !v), bump()), a?.name ?? "?"),
    h("span", { class: "s3-tsp" }),
    iconButton("arrowUp", t("m3.an.layerUp"), () => {
      const b = snap();
      st.layer++;
      bump();
      commit(b);
    }, "s3-ib"),
    iconButton("check", t("m3.an.toKeys"), () => {
      const b = snap();
      stripToKeys(E.s, o, st);
      bump();
      commit(b, t("m3.an.toKeys"));
    }, "s3-ib"),
    iconButton("x", t("m3.remove"), () => {
      const b = snap();
      o.nla = (o.nla ?? []).filter((x) => x !== st);
      bump();
      commit(b);
    }, "s3-ib"),
  );
  return h(
    "div",
    { class: "s3-mod" },
    head,
    row(t("m3.an.action"), choice(st.action, acts.map((x) => [x.id, x.name] as [string, string]), (v) => ((st.action = v), bump()))),
    row(t("m3.an.layer"), num(st.layer, (v) => ((st.layer = Math.max(0, Math.round(v))), bump()), { step: 0.05, dec: 0, min: 0 })),
    row(t("m3.an.start"), num(st.start, (v) => ((st.start = v), bump()), { step: 0.1, dec: 1 }), h("span", { class: "s3-hint s3-an-range", title: t("m3.an.endTip") }, `→ ${Math.round(end)}`)),
    row(t("m3.an.speed"), num(1 / st.scale, (v) => ((st.scale = 1 / Math.max(0.01, v)), bump()), { step: 0.005, dec: 3, min: 0.01, max: 100 })),
    row(t("m3.an.repeat"), num(st.repeat, (v) => ((st.repeat = Math.max(0.01, v)), bump()), { step: 0.01, dec: 2, min: 0.01, max: 1000 })),
    row(t("m3.an.blend"), choice(st.blend, [["replace", t("m3.an.replace")], ["add", t("m3.an.add")]], (v) => ((st.blend = v), bump()))),
    row(t("m3.an.influence"), num(st.influence, (v) => ((st.influence = v), bump()), { step: 0.005, dec: 3, min: 0, max: 1 }), keyBtn(o, `nla.${st.id}.influence`)),
    row(t("m3.an.fade"), num(st.fadeIn, (v) => ((st.fadeIn = Math.max(0, v)), bump()), { step: 0.1, dec: 1, min: 0 }), num(st.fadeOut, (v) => ((st.fadeOut = Math.max(0, v)), bump()), { step: 0.1, dec: 1, min: 0 })),
    row("", check(st.hold, (v) => ((st.hold = v), bump()), t("m3.an.hold"))),
  );
}

function nlaSection(o: Obj3): HTMLElement {
  const bump = () => (o.rev = nextRev());
  const mine = E.s.tracks.some((tr) => tr.obj === o.id && tr.keys.length && !tr.prop.startsWith("nla."));
  const acts = E.s.actions ?? [];
  const add = (e: MouseEvent) => {
    const items: MenuItem[] = acts.length
      ? acts.map((a) => ({
          label: a.name,
          run: () => {
            const b = snap();
            const top = Math.max(-1, ...(o.nla ?? []).map((x) => x.layer));
            const st = newStrip(a, newId(), top + 1, E.s.frame);
            (o.nla ??= []).push(st);
            bump();
            commit(b, t("m3.an.addStrip"));
          },
        }))
      : [{ label: t("m3.an.noActions"), disabled: true }];
    showMenu(e.clientX, e.clientY, items);
  };
  const strips = [...(o.nla ?? [])].sort((a, b) => b.layer - a.layer || a.start - b.start);
  return section(
    t("m3.an.nla"),
    h(
      "div",
      { class: "s3-presets" },
      h("button", {
        class: "btn btn-sm",
        disabled: !mine,
        title: t("m3.an.pushTip"),
        onclick: () => {
          const b = snap();
          const st = pushDown(E.s, o, actionName(o), newId);
          if (!st) return;
          bump();
          commit(b, t("m3.an.push"));
        },
      }, icon("layers", 13), t("m3.an.push")),
      h("button", { class: "btn btn-sm", onclick: add }, icon("plus", 13), t("m3.an.addStrip")),
    ),
    ...strips.map((st) => stripRow(o, st, bump)),
    strips.length ? null : h("div", { class: "s3-hint" }, t("m3.an.nlaHint")),
    acts.length ? actionsList() : null,
  );
}

function actionName(o: Obj3): string {
  const used = new Set((E.s.actions ?? []).map((a) => a.name));
  const stem = `${o.name}Action`;
  if (!used.has(stem)) return stem;
  for (let i = 1; ; i++) if (!used.has(`${stem}.${String(i).padStart(3, "0")}`)) return `${stem}.${String(i).padStart(3, "0")}`;
}

/** The scene's actions: renamed, or removed when nothing plays them. */
function actionsList(): HTMLElement {
  const acts = E.s.actions ?? [];
  const used = (a: Action) => E.s.objs.some((o) => o.nla?.some((s) => s.action === a.id));
  return h(
    "div",
    { class: "s3-an-acts" },
    h("div", { class: "s3-plabel" }, t("m3.an.actions")),
    ...acts.map((a) => {
      const inp = stop(h("input", { class: "inp s3-an-name", value: a.name, spellcheck: false })) as HTMLInputElement;
      inp.addEventListener("change", () => {
        const v = inp.value.trim();
        if (!v || v === a.name) return;
        const b = snap();
        a.name = v;
        commit(b, t("m3.rename"));
      });
      const [lo, hi] = actionRange(a);
      return h(
        "div",
        { class: "s3-prow" },
        inp,
        h("span", { class: "s3-hint" }, `${Math.round(lo)}–${Math.round(hi)}`),
        iconButton("x", used(a) ? t("m3.an.actionUsed") : t("m3.remove"), () => {
          if (used(a)) return toast(t("m3.an.actionUsed"), "error");
          const b = snap();
          E.s.actions = acts.filter((x) => x !== a);
          commit(b);
        }, "s3-ib"),
      );
    }),
  );
}

// ------------------------------------------------------------ drivers

function driverBox(o: Obj3, d: Driver, bump: () => void): HTMLElement {
  const props = propChoices(o);
  const fn = compileExpr(d.expr);
  const err = typeof fn === "string" ? fn : null;
  const missing = exprNames(d.expr).filter((n) => n !== "frame" && n !== "time" && !d.vars.some((v) => v.name === n));
  const expr = stop(h("input", { class: `inp s3-an-expr${err || missing.length ? " bad" : ""}`, value: d.expr, spellcheck: false, placeholder: "sin(frame / 10) * 2" })) as HTMLInputElement;
  expr.addEventListener("change", () => {
    const b = snap();
    d.expr = expr.value;
    bump();
    commit(b, t("m3.an.driver"));
  });
  const ch = chans(o, d.prop);
  const head = h(
    "div",
    { class: "s3-modh" },
    check(d.on, (v) => ((d.on = v), bump()), props.find((p) => p[0] === d.prop)?.[1] ?? d.prop),
    h("span", { class: "s3-tsp" }),
    iconButton("x", t("m3.remove"), () => {
      const b = snap();
      o.drivers = (o.drivers ?? []).filter((x) => x !== d);
      bump();
      commit(b);
    }, "s3-ib"),
  );
  const varRow = (v: Driver["vars"][number], i: number) => {
    const name = stop(h("input", { class: "inp s3-an-var", value: v.name, spellcheck: false })) as HTMLInputElement;
    name.addEventListener("change", () => {
      const b = snap();
      v.name = name.value.trim().replace(/[^A-Za-z0-9_]/g, "_").replace(/^(?=\d)/, "_");
      bump();
      commit(b);
    });
    const src = byId(E.s, v.obj);
    const sp = src ? propChoices(src) : [];
    const sch = src ? chans(src, v.prop) : [""];
    return h(
      "div",
      { class: "s3-an-varrow" },
      name,
      choice(v.obj ?? "", [["", t("m3.none")], ...E.s.objs.map((x) => [x.id, x.name] as [string, string])], (x) => ((v.obj = x || null), bump())),
      src ? choice(v.prop, sp.map((p) => [p[0], p[1]] as [string, string]), (x) => ((v.prop = x), (v.ch = 0), bump())) : null,
      src && sch.length > 1 ? choice(v.ch, sch.map((c, k) => [k, c] as [number, string]), (x) => ((v.ch = x), bump())) : null,
      iconButton("x", t("m3.remove"), () => {
        const b = snap();
        d.vars.splice(i, 1);
        bump();
        commit(b);
      }, "s3-ib"),
    );
  };
  return h(
    "div",
    { class: "s3-mod" },
    head,
    row(t("m3.an.prop"), choice(d.prop, props.map((p) => [p[0], p[1]] as [string, string]), (v) => ((d.prop = v), (d.ch = 0), bump())), ch.length > 1 ? choice(d.ch, ch.map((c, k) => [k, c] as [number, string]), (v) => ((d.ch = v), bump())) : null),
    row(t("m3.an.expr"), expr),
    err ? h("div", { class: "s3-hint s3-an-err" }, err) : missing.length ? h("div", { class: "s3-hint s3-an-err" }, t("m3.an.noVar", { names: missing.join(", ") })) : null,
    ...d.vars.map(varRow),
    h("div", { class: "s3-presets" }, h("button", {
      class: "btn btn-sm",
      onclick: () => {
        const b = snap();
        const taken = new Set(d.vars.map((v) => v.name));
        let n = "var";
        for (let i = 1; taken.has(n); i++) n = `var${i}`;
        const other = E.s.objs.find((x) => x.id !== o.id) ?? o;
        d.vars.push({ name: missing.find((m) => !taken.has(m)) ?? n, obj: other.id, prop: "pos", ch: 0 });
        bump();
        commit(b);
      },
    }, icon("plus", 13), t("m3.an.addVar"))),
  );
}

function driversSection(o: Obj3): HTMLElement {
  const bump = () => (o.rev = nextRev());
  return section(
    t("m3.an.drivers"),
    ...(o.drivers ?? []).map((d) => driverBox(o, d, bump)),
    h("div", { class: "s3-presets" }, h("button", {
      class: "btn btn-sm",
      onclick: () => {
        const b = snap();
        const cur = propDef("rot")?.get(o)?.[2] ?? 0;
        (o.drivers ??= []).push({ id: newId(), prop: "rot", ch: 2, expr: `${Math.round(cur)} + frame * 3`, vars: [], on: true });
        bump();
        commit(b, t("m3.an.driver"));
      },
    }, icon("plus", 13), t("m3.an.addDriver"))),
    o.drivers?.length ? h("div", { class: "s3-hint" }, t("m3.an.exprHelp")) : h("div", { class: "s3-hint" }, t("m3.an.driversHint")),
  );
}

// ------------------------------------------------------------ retargeting

function retargetSection(o: Obj3): HTMLElement {
  const others = E.s.objs.filter((x) => x.id !== o.id && x.arm);
  let src: Obj3 | undefined = others.find((x) => E.sel.includes(x.id)) ?? others.find((x) => keyedRange(E.s, x)) ?? others[0];
  const range = src ? keyedRange(E.s, src) ?? [E.s.start, E.s.end] : [E.s.start, E.s.end];
  let from = range[0],
    to = range[1];
  let asAction = true;
  const info = h("div", { class: "s3-hint" });
  const showMap = () => {
    if (!src?.arm || !o.arm) return info.replaceChildren(t("m3.an.rtNone"));
    const m = boneMap(src.arm, o.arm);
    info.replaceChildren(t("m3.an.rtMatched", { n: m.size, of: o.arm.bones.length }));
  };
  showMap();
  const pick = choice(src?.id ?? "", others.map((x) => [x.id, x.name] as [string, string]), (v) => {
    src = byId(E.s, v);
    const r = src ? keyedRange(E.s, src) : null;
    if (r) [from, to] = r;
    showMap();
  });
  return section(
    t("m3.an.retarget"),
    row(t("m3.an.rtFrom"), others.length ? pick : h("span", { class: "s3-hint" }, t("m3.an.rtNoArm"))),
    row(t("m3.an.frames"), num(from, (v) => (from = Math.round(v)), { step: 0.1, dec: 0 }), num(to, (v) => (to = Math.round(v)), { step: 0.1, dec: 0 })),
    row("", check(asAction, (v) => (asAction = v), t("m3.an.rtAction"))),
    info,
    h("div", { class: "s3-presets" }, h("button", {
      class: "btn btn-sm",
      disabled: !others.length,
      onclick: () => {
        if (!src?.arm || !o.arm) return;
        const b = snap();
        const res = retarget(E.s, src, o, Math.min(from, to), Math.max(from, to));
        if (!res.mapped) return toast(t("m3.an.rtNone"), "error");
        if (asAction) {
          const a: Action = { id: newId(), name: `${src.name}→${o.name}`, tracks: res.tracks.map((tr) => ({ prop: tr.prop, keys: tr.keys })) };
          (E.s.actions ??= []).push(a);
          const top = Math.max(-1, ...(o.nla ?? []).map((x) => x.layer));
          (o.nla ??= []).push(newStrip(a, newId(), top + 1));
        } else {
          const props = new Set(res.tracks.map((tr) => tr.prop));
          E.s.tracks = E.s.tracks.filter((tr) => !(tr.obj === o.id && props.has(tr.prop))).concat(res.tracks);
        }
        o.rev = nextRev();
        commit(b, t("m3.an.retarget"));
        toast(res.missing.length ? t("m3.an.rtDoneMissing", { n: res.mapped, names: res.missing.slice(0, 6).join(", ") + (res.missing.length > 6 ? "…" : "") }) : t("m3.an.rtDone", { n: res.mapped }));
      },
    }, icon("bone", 13), t("m3.an.rtRun"))),
  );
}

export function animTab(o: Obj3): HTMLElement[] {
  return [vizSection(), nlaSection(o), driversSection(o), ...(o.arm ? [retargetSection(o)] : [])];
}

/** Motion paths and onion skin in the viewport (for the selected objects, or the selected bones in pose mode). */
function vizSection(): HTMLElement {
  const { section, row, num, check } = P;
  const v = (E.s.viz ??= defaultViz());
  return section(
    t("m3.av.sec"),
    row("", check(v.paths, (x) => (v.paths = x), t("m3.av.paths"))),
    row("", check(v.onion, (x) => (v.onion = x), t("m3.av.onion"))),
    v.onion
      ? row(
          t("m3.av.range"),
          num(v.before, (x) => (v.before = Math.max(0, Math.min(10, Math.round(x)))), { step: 0.05, dec: 0, min: 0, max: 10 }),
          num(v.after, (x) => (v.after = Math.max(0, Math.min(10, Math.round(x)))), { step: 0.05, dec: 0, min: 0, max: 10 }),
        )
      : null,
    v.onion ? row(t("m3.av.step"), num(v.step, (x) => (v.step = Math.max(1, Math.min(50, Math.round(x)))), { step: 0.05, dec: 0, min: 1, max: 50 })) : null,
    h("div", { class: "s3-hint" }, t("m3.av.note")),
  );
}
