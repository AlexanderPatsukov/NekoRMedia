// The pose library: poses of an armature's bones saved in the scene (by bone name, so a rig with the same names takes
// them too) and laid back on, blended with the pose it has, or mirrored (left and right swapped).
import * as THREE from "three";
import { t } from "../i18n";
import { h, iconButton } from "../ui";
import { newId, type Obj3, type PoseBone, type Scene3 } from "./model";
import { P } from "./panels";
import { restPose } from "./rig";
import { autoKeyAfter, changed, commit, E, nextRev, snap } from "./state";

export interface SavedPose {
  id: string;
  name: string;
  /** by bone name */
  bones: Record<string, PoseBone>;
}

const clonePose = (p: PoseBone): PoseBone => ({ pos: [...p.pos], rot: [...p.rot], scl: [...p.scl] });

/** The pose of these bones (all when null) as a library entry. */
export function capturePose(o: Obj3, name: string, only: Set<string> | null): SavedPose {
  const bones: Record<string, PoseBone> = {};
  for (const b of o.arm?.bones ?? []) if (!only || only.has(b.id)) bones[b.name] = clonePose(o.pose?.[b.id] ?? restPose());
  return { id: newId(), name, bones };
}

/** The other side's name: .L ↔ .R, _l ↔ _r, Left ↔ Right. */
export function mirrorName(n: string): string {
  const swaps: [RegExp, (m: string) => string][] = [
    [/([._\- ])([LlRr])$/, (m) => m[0] + ({ L: "R", R: "L", l: "r", r: "l" } as Record<string, string>)[m[1]]],
    [/^([LlRr])([._\- ])/, (m) => ({ L: "R", R: "L", l: "r", r: "l" } as Record<string, string>)[m[0]] + m[1]],
    [/Left|Right|left|right|LEFT|RIGHT/, (m) => ({ Left: "Right", Right: "Left", left: "right", right: "left", LEFT: "RIGHT", RIGHT: "LEFT" } as Record<string, string>)[m]],
  ];
  for (const [re, f] of swaps) if (re.test(n)) return n.replace(re, f);
  return n;
}

/** A bone pose mirrored across X (in the bone's own frame, as a symmetric rig mirrors it). */
const flipped = (p: PoseBone): PoseBone => ({ pos: [-p.pos[0], p.pos[1], p.pos[2]], rot: [p.rot[0], -p.rot[1], -p.rot[2]], scl: [...p.scl] });

const D = Math.PI / 180;
/** Between two bone poses: moves and scales in a line, turns along the shortest way. */
export function blendPose(a: PoseBone, b: PoseBone, k: number): PoseBone {
  const qa = new THREE.Quaternion().setFromEuler(new THREE.Euler(a.rot[0] * D, a.rot[1] * D, a.rot[2] * D, "XYZ"));
  const qb = new THREE.Quaternion().setFromEuler(new THREE.Euler(b.rot[0] * D, b.rot[1] * D, b.rot[2] * D, "XYZ"));
  const e = new THREE.Euler().setFromQuaternion(qa.slerp(qb, k), "XYZ");
  const L = (x: number[], y: number[]) => x.map((v, i) => v + (y[i] - v) * k) as [number, number, number];
  return { pos: L(a.pos, b.pos), rot: [e.x / D, e.y / D, e.z / D], scl: L(a.scl, b.scl) };
}

/** Lays a saved pose on the armature (on `only`'s bones, all when null), `k` of the way from the pose it has. */
export function applyPose(o: Obj3, p: SavedPose, k: number, flip: boolean, only: Set<string> | null): string[] {
  const done: string[] = [];
  for (const b of o.arm?.bones ?? []) {
    if (only && !only.has(b.id)) continue;
    const src = p.bones[flip ? mirrorName(b.name) : b.name];
    if (!src) continue;
    const want = flip ? flipped(src) : src;
    const cur = o.pose?.[b.id] ?? restPose();
    (o.pose ??= {})[b.id] = k >= 1 ? clonePose(want) : blendPose(cur, want, Math.max(0, k));
    done.push(b.id);
  }
  return done;
}

const keysOf = (ids: string[]) => ids.flatMap((id) => ["pos", "rot", "scl"].map((x) => `pose.${id}.${x}`));

let blend = 1;
let chosen: string | null = null;
/** while the blend is dragged: the pose before it */
let before: Record<string, PoseBone> | null = null;
/** the name the next saved pose gets */
let poseName: string | null = null;

/** The pose library's section in an armature's tab. */
export function poseLibSection(o: Obj3, s: Scene3): HTMLElement {
  const { row, num, section, textIn } = P;
  const lib = (s.poses ??= []);
  const only = () => (E.mode === "pose" && E.active === o.id && E.bsel.size ? new Set(E.bsel) : null);
  const put = (p: SavedPose, flip: boolean) => {
    const b = snap();
    chosen = p.id;
    const ids = applyPose(o, p, blend, flip, only());
    o.rev = nextRev();
    autoKeyAfter(keysOf(ids), [o]);
    commit(b, t("m3.pl.apply"));
  };
  const name = (poseName ??= `${t("m3.pl.pose")} ${lib.length + 1}`);
  const items = lib.map((p) =>
    h(
      "div",
      { class: `s3-prow${chosen === p.id ? " on" : ""}` },
      h("button", { class: `s3-gitem${chosen === p.id ? " on" : ""}`, title: t("m3.pl.applyTip"), onclick: () => put(p, false) }, p.name, h("span", { class: "s3-dim" }, ` · ${Object.keys(p.bones).length}`)),
      iconButton("flip", t("m3.pl.flip"), () => put(p, true), "s3-ib"),
      iconButton("x", t("m3.remove"), () => {
        const b = snap();
        s.poses = lib.filter((x) => x !== p);
        commit(b, t("m3.remove"));
      }, "s3-ib"),
    ),
  );
  const cur = lib.find((p) => p.id === chosen);
  return section(
    t("m3.pl.sec"),
    ...(items.length ? items : [h("div", { class: "s3-hint" }, t("m3.pl.empty"))]),
    row(
      t("m3.pl.blend"),
      num(
        blend,
        (v) => {
          blend = Math.max(0, Math.min(1, v));
          // dragged with a pose chosen: the pose follows the blend live
          if (!cur) return;
          before ??= JSON.parse(JSON.stringify(o.pose ?? {}));
          o.pose = JSON.parse(JSON.stringify(before));
          applyPose(o, cur, blend, false, only());
          o.rev = nextRev();
        },
        { step: 0.005, dec: 2, min: 0, max: 1 },
        () => {
          if (before && cur) autoKeyAfter(keysOf(Object.keys(o.pose ?? {})), [o]);
          before = null;
          changed("scene", "panels");
        },
      ),
    ),
    row(t("m3.name"), textIn(name, (v) => (poseName = v.trim() || name))),
    h(
      "div",
      { class: "s3-presets" },
      h("button", {
        class: "btn btn-sm",
        onclick: () => {
          const b = snap();
          const p = capturePose(o, name, only());
          lib.push(p);
          s.poses = lib;
          chosen = p.id;
          poseName = null;
          commit(b, t("m3.pl.save"));
        },
      }, t("m3.pl.save")),
    ),
    h("div", { class: "s3-hint" }, t("m3.pl.hint")),
  );
}
