// The physics panel's newer parts: rigid body joints (on empties), breaking a mesh into pieces, hair dynamics,
// ragdolls (on armatures).
import { t } from "../i18n";
import { h, icon, toast } from "../ui";
import { fractureObj, type FractureOpts } from "./fracture";
import { defaultJoint, defaultRagdoll, emptyObj, finalMesh, uniqueName, type JointData, type Obj3, type ParticleSet, type Scene3 } from "./model";
import { P } from "./panels";
import type { V3 } from "./mesh";
import { defaultRope, makeRope, type RopeOpts } from "./ropes";
import { brokenJoints, jointLoad, worldAt } from "./sim";
import { changed, commit, E, snap } from "./state";

const JOINTS: [JointData["type"], string][] = [
  ["fixed", "m3.jt.fixed"],
  ["hinge", "m3.jt.hinge"],
  ["slider", "m3.jt.slider"],
  ["point", "m3.jt.point"],
  ["spring", "m3.jt.spring"],
  ["rope", "m3.jt.rope"],
];

const jointLabel = (ty: JointData["type"]) => t(JOINTS.find((x) => x[0] === ty)![1] as Parameters<typeof t>[0]);

/** A joint on an empty: what it holds, how it moves and when it breaks; or the buttons that make one. */
export function jointSection(o: Obj3): HTMLElement {
  const { section, row, choice, num, check } = P;
  const j = o.joint;
  if (!j)
    return section(
      t("m3.jt.sec"),
      h("div", { class: "s3-hint" }, t("m3.jt.note")),
      h(
        "div",
        { class: "s3-presets" },
        ...JOINTS.map(([ty]) =>
          h("button", { class: "btn btn-sm", onclick: () => { const b = snap(); o.joint = defaultJoint(ty); commit(b, jointLabel(ty)); } }, jointLabel(ty)),
        ),
      ),
    );
  const bodies: [string, string][] = E.s.objs.filter((x) => x.body && x.mesh).map((x) => [x.id, x.name]);
  const broken = brokenJoints(E.s.frame).has(o.id);
  const load = broken ? null : jointLoad(o.id, E.s.frame);
  return section(
    t("m3.jt.sec"),
    row(t("m3.type"), choice(j.type, JOINTS.map(([k, l]) => [k, t(l as Parameters<typeof t>[0])] as [JointData["type"], string]), (v) => {
      j.type = v;
      if (v === "slider" && Math.abs(j.lo) > 10) (j.lo = -1), (j.hi = 1);
    })),
    row(t("m3.jt.a"), choice(j.a ?? "", [["", t("m3.none")], ...bodies], (v) => (j.a = v || null))),
    row(t("m3.jt.b"), choice(j.b ?? "", [["", t("m3.jt.world")], ...bodies], (v) => (j.b = v || null))),
    j.type === "hinge" || j.type === "slider" ? row("", check(j.limit, (v) => (j.limit = v), t("m3.jt.limit"))) : null,
    j.limit && (j.type === "hinge" || j.type === "slider")
      ? row(
          t("m3.jt.range"),
          num(j.lo, (v) => (j.lo = v), j.type === "hinge" ? { step: 0.5, dec: 1, min: -180, max: 180, unit: "°" } : { step: 0.01, dec: 2, min: -1000, max: 1000, unit: " m" }),
          num(j.hi, (v) => (j.hi = v), j.type === "hinge" ? { step: 0.5, dec: 1, min: -180, max: 180, unit: "°" } : { step: 0.01, dec: 2, min: -1000, max: 1000, unit: " m" }),
        )
      : null,
    j.type === "spring" ? row(t("m3.jt.stiff"), num(j.stiff, (v) => (j.stiff = Math.max(0, v)), { step: 0.5, dec: 1, min: 0, max: 1e6, unit: " N/m" })) : null,
    j.type === "spring" ? row(t("m3.jt.damp"), num(j.damp, (v) => (j.damp = Math.max(0, v)), { step: 0.01, dec: 2, min: 0, max: 1000 })) : null,
    j.type === "rope" ? row(t("m3.jt.length"), num(j.length ?? 0, (v) => (j.length = Math.max(0, v)), { step: 0.01, dec: 2, min: 0, max: 1e4, unit: " m" })) : null,
    j.type === "rope" ? h("div", { class: "s3-hint" }, t("m3.jt.ropeNote")) : null,
    row(t("m3.jt.breakAt"), num(j.breakAt, (v) => (j.breakAt = Math.max(0, v)), { step: 0.5, dec: 1, min: 0, max: 1e7, unit: " N" })),
    row(t("m3.jt.loadAt"), num(j.loadAt ?? 0, (v) => (j.loadAt = Math.max(0, v)), { step: 0.5, dec: 1, min: 0, max: 1e7, unit: " N" })),
    load !== null ? h("div", { class: "s3-hint" }, t("m3.jt.load", { n: load.toFixed(1) })) : null,
    row("", check(j.collide, (v) => (j.collide = v), t("m3.jt.collide"))),
    h("div", { class: "s3-hint" }, t(broken ? "m3.jt.broken" : j.type === "hinge" || j.type === "slider" ? "m3.jt.axisNote" : "m3.jt.breakNote")),
    h("div", { class: "s3-presets" }, h("button", { class: "btn btn-sm", onclick: () => { const b = snap(); delete o.joint; commit(b, t("m3.jt.remove")); } }, icon("x", 13), t("m3.jt.remove"))),
  );
}

/**
 * Joins rigid bodies: two or more selected bodies get a joint between each one and the next (halfway between them);
 * a single one is held to the world where it is.
 */
export function connectBodies(s: Scene3, sel: Obj3[], type: JointData["type"] = "fixed"): Obj3[] {
  const bodies = sel.filter((o) => o.body && o.mesh);
  const out: Obj3[] = [];
  const at = (o: Obj3) => {
    const e = worldAt(s, o, s.frame).elements;
    return [e[12], e[13], e[14]];
  };
  const pairs: [Obj3, Obj3 | null][] = bodies.length === 1 ? [[bodies[0], null]] : bodies.slice(1).map((b, i) => [bodies[i], b]);
  for (const [a, b] of pairs) {
    const e = emptyObj(uniqueName(s, t("m3.jt.name")));
    const pa = at(a),
      pb = b ? at(b) : pa;
    e.pos = [(pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2, (pa[2] + pb[2]) / 2];
    e.joint = { ...defaultJoint(type), a: a.id, b: b?.id ?? null };
    s.objs.push(e);
    out.push(e);
  }
  return out;
}

/**
 * A rope or a chain from the first selected object: to the second (held to the bodies there, or to the world), or
 * hanging two metres down with a free end.
 */
export function ropeCmd(kind: RopeOpts["kind"], sel: Obj3[]) {
  if (!sel.length) return;
  const b = snap();
  const at = (x: Obj3): V3 => {
    const e = worldAt(E.s, x, E.s.frame).elements;
    return [e[12], e[13], e[14]];
  };
  const g = makeRope(E.s, { at: at(sel[0]), obj: sel[0] }, sel[1] ? { at: at(sel[1]), obj: sel[1] } : null, defaultRope(kind));
  E.sel = [g.id];
  E.active = g.id;
  const label = t(kind === "rope" ? "m3.rp.rope" : "m3.rp.chain");
  commit(b, label);
  toast(t("m3.rp.done", { n: E.s.objs.filter((x) => x.parent === g.id && x.body).length }));
}

/** Settings of the next fracture (kept between uses). */
export const fractureSet: FractureOpts = { count: 12, seed: 1, glue: true, breakAt: 40 };

export function fractureCmd(o: Obj3 | undefined) {
  if (!o?.mesh) return;
  const m = finalMesh(o, true, false, null, E.s);
  if (!m?.f.length) return;
  const b = snap();
  const pieces = fractureObj(E.s, o, m, fractureSet);
  if (!pieces.length) {
    toast(t("m3.fr.none"));
    return;
  }
  E.sel = pieces.map((p) => p.id);
  E.active = pieces[0].id;
  commit(b, t("m3.fr.do"));
  toast(t("m3.fr.done", { n: pieces.length }));
}

export function fractureSection(o: Obj3): HTMLElement {
  const { section, row, num, check } = P;
  const f = fractureSet;
  const repaint = () => changed("panels");
  return section(
    t("m3.fr.sec"),
    row(t("m3.fr.count"), num(f.count, (v) => ((f.count = Math.max(2, Math.min(250, Math.round(v)))), repaint()), { step: 0.1, dec: 0, min: 2, max: 250 })),
    row(t("m3.pt.seed"), num(f.seed, (v) => ((f.seed = Math.round(v)), repaint()), { step: 0.1, dec: 0, min: 0, max: 99999 })),
    row("", check(f.glue, (v) => ((f.glue = v), repaint()), t("m3.fr.glue"))),
    f.glue ? row(t("m3.jt.breakAt"), num(f.breakAt, (v) => ((f.breakAt = Math.max(0, v)), repaint()), { step: 0.5, dec: 1, min: 0, max: 1e7, unit: " N" })) : null,
    h("div", { class: "s3-hint" }, t("m3.fr.note")),
    h("div", { class: "s3-presets" }, h("button", { class: "btn btn-sm", onclick: () => fractureCmd(o) }, icon("boxes", 13), t("m3.fr.do"))),
  );
}

/** A ragdoll on an armature: from which frame the physics has its bones, and their bodies. */
export function ragdollSection(o: Obj3): HTMLElement {
  const { section, row, num, check } = P;
  const r = o.rag;
  const on = !!r?.on;
  return section(
    t("m3.rg.sec"),
    row("", check(on, (v) => (v ? (o.rag = { ...(r ?? defaultRagdoll(E.s.frame)), on: true }) : r && (r.on = false)), t("m3.rg.on"))),
    on ? row(t("m3.rg.from"), num(r!.from, (v) => (r!.from = Math.round(v)), { step: 0.1, dec: 0, min: -100000, max: 100000 })) : null,
    on ? row(t("m3.rg.blend"), num(r!.blend, (v) => (r!.blend = Math.max(0, v)), { step: 0.1, dec: 1, min: 0, max: 1000 })) : null,
    on ? row(t("m3.ph.mass"), num(r!.mass, (v) => (r!.mass = Math.max(0.01, v)), { step: 0.5, dec: 1, min: 0.01, max: 1e5, unit: " kg" })) : null,
    on ? row(t("m3.rg.thick"), num(r!.thick, (v) => (r!.thick = Math.max(0.01, Math.min(2, v))), { step: 0.005, dec: 2, min: 0.01, max: 2 })) : null,
    on ? row(t("m3.rg.stiff"), num(r!.stiff, (v) => (r!.stiff = Math.max(0, Math.min(1, v))), { step: 0.005, dec: 2, min: 0, max: 1 })) : null,
    on ? row(t("m3.ph.friction"), num(r!.friction, (v) => (r!.friction = Math.max(0, v)), { step: 0.01, dec: 2, min: 0, max: 10 })) : null,
    on ? row(t("m3.ph.bounce"), num(r!.bounce, (v) => (r!.bounce = Math.max(0, Math.min(1, v))), { step: 0.01, dec: 2, min: 0, max: 1 })) : null,
    on ? row(t("m3.rg.swing"), num(r!.swing ?? 180, (v) => (r!.swing = Math.max(0, Math.min(180, v))), { step: 0.2, dec: 0, min: 0, max: 180 })) : null,
    on ? row(t("m3.rg.twist"), num(r!.twist ?? 180, (v) => (r!.twist = Math.max(0, Math.min(180, v))), { step: 0.2, dec: 0, min: 0, max: 180 })) : null,
    on ? row("", check(r!.self !== false, (v) => (r!.self = v), t("m3.rg.self"))) : null,
    h("div", { class: "s3-hint" }, t("m3.rg.note")),
    on ? row(t("m3.rg.muscle"), num(r!.muscle ?? 0, (v) => (r!.muscle = Math.max(0, Math.min(1, v))), { step: 0.005, dec: 2, min: 0, max: 1 })) : null,
    on ? row(t("m3.rg.hold"), num(r!.hold ?? 0, (v) => (r!.hold = Math.max(0, Math.min(1, v))), { step: 0.005, dec: 2, min: 0, max: 1 })) : null,
    on ? h("div", { class: "s3-hint" }, t("m3.rg.active")) : null,
  );
}

/** Hair dynamics of a hair system. */
export function hairDynSection(p: ParticleSet): HTMLElement {
  const { section, row, num, check } = P;
  const d = p.dyn;
  return section(
    t("m3.hd.sec"),
    row("", check(!!d?.on, (v) => (v ? (p.dyn = { ...(d ?? { stiff: 0.3, damp: 0.05, collide: true }), on: true }) : d && (d.on = false)), t("m3.hd.on"))),
    d?.on ? row(t("m3.hd.stiff"), num(d.stiff, (v) => (d.stiff = Math.max(0, Math.min(1, v))), { step: 0.005, dec: 2, min: 0, max: 1 })) : null,
    d?.on ? row(t("m3.hd.damp"), num(d.damp, (v) => (d.damp = Math.max(0, Math.min(1, v))), { step: 0.005, dec: 2, min: 0, max: 1 })) : null,
    d?.on ? row("", check(d.collide, (v) => (d.collide = v), t("m3.hd.collide"))) : null,
    h("div", { class: "s3-hint" }, t("m3.hd.note")),
  );
}
