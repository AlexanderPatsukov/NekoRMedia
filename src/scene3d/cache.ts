// Animation caches: every frame's finished meshes (bones, shape keys, cloth, modifiers, liquids all applied, in world
// space) written as a USD stage (.usda, points as time samples) or as a glTF with one morph target per frame, and
// USD stages read back as meshes that play their points (a vertex cache).
import * as THREE from "three";
import { GLTFExporter } from "three/addons/exporters/GLTFExporter.js";
import { objWorld } from "./cons";
import { clothAt } from "./cloth";
import { liquidAt } from "./fluid";
import { triangulate, vcount, type MeshData, type V3 } from "./mesh";
import { applyFrame, cameraObj, cloneScene, finalMesh, meshObj, newId, type Obj3, type Scene3 } from "./model";
import { setKey, type Track } from "./anim";
import { deform } from "./rig";
import { mixShapes } from "./shapes";
import type { VertexCache } from "./vcache";

/** An object's mesh as the render shows it at the scene's current frame (object space). */
export function evalMesh(s: Scene3, o: Obj3): MeshData | null {
  if (o.kind !== "mesh" || !o.mesh) return null;
  if (o.fluid?.role === "domain" && o.fluid.type === "liquid") return liquidAt(s, o, s.frame);
  const shaped = o.shapes?.length ? mixShapes(o) : null;
  const base = (o.cloth ? clothAt(s, o, s.frame) : null) ?? (o.skin ? deform(s, o, shaped ?? o.mesh) : shaped);
  return finalMesh(o, true, false, base, s);
}

export interface Baked {
  o: Obj3;
  frames: { f: number; m: MeshData }[];
}

/** Each object's mesh at each frame from `from` to `to`, in world space. */
export async function bakeFrames(s0: Scene3, ids: Set<string> | null, from: number, to: number, progress?: (f: number) => void): Promise<Baked[]> {
  const s = cloneScene(s0);
  const objs = s.objs.filter((o) => o.kind === "mesh" && o.mesh && !o.catcher && (!ids || ids.has(o.id)));
  const out: Baked[] = objs.map((o) => ({ o: s0.objs.find((x) => x.id === o.id)!, frames: [] }));
  for (let f = from; f <= to; f++) {
    applyFrame(s, f);
    s.frame = f;
    objs.forEach((o, k) => {
      const m = evalMesh(s, o);
      if (!m) return;
      const W = objWorld(s, o);
      const v = m.v.slice();
      const p = new THREE.Vector3();
      for (let i = 0; i < vcount(m); i++) {
        p.fromArray(v, i * 3).applyMatrix4(W);
        v[i * 3] = p.x;
        v[i * 3 + 1] = p.y;
        v[i * 3 + 2] = p.z;
      }
      out[k].frames.push({ f, m: { v, f: m.f, uv: m.uv } });
    });
    progress?.((f - from + 1) / (to - from + 1));
    if ((f - from) % 8 === 7) await new Promise((r) => setTimeout(r, 0));
  }
  return out.filter((b) => b.frames.length);
}

// ------------------------------------------------------------ USD text: the parts the reader needs

/** The body of the `{ … }` (or `[ … ]`, `( … )`) that opens at `i`: its end index. */
function closeOf(text: string, i: number): number {
  const open = text[i],
    close = open === "{" ? "}" : open === "[" ? "]" : ")";
  let d = 0;
  let q = false;
  for (let k = i; k < text.length; k++) {
    const ch = text[k];
    if (ch === '"') q = !q;
    if (q) continue;
    if (ch === open) d++;
    else if (ch === close && --d === 0) return k;
  }
  return text.length - 1;
}

interface Prim {
  type: string;
  name: string;
  /** the prim's metadata (`( … )` after its name) */
  meta: string;
  body: string;
  kids: Prim[];
  /** variant sets: each variant's own lines and prims */
  vsets: { name: string; vars: Map<string, Prim> }[];
  cls?: boolean;
}

const PRIM_RE = /\b(def|over|class)\s+(\w*)\s*"([^"]*)"/g;

/** A prim's (or a variant's) contents: its own lines, its child prims and its variant sets cut apart. */
function contents(type: string, name: string, meta: string, inner: string, cls = false): Prim {
  const vsets: Prim["vsets"] = [];
  let own = inner;
  // variant sets: `variantSet "name" = { "a" { … } "b" ( … ) { … } }`
  for (const m of inner.matchAll(/\bvariantSet\s+"([^"]*)"\s*=\s*\{/g)) {
    const open = m.index! + m[0].length - 1;
    const end = closeOf(inner, open);
    const block = inner.slice(open + 1, end);
    const vars = new Map<string, Prim>();
    const vr = /"([^"]*)"\s*/g;
    let k: RegExpExecArray | null;
    while ((k = vr.exec(block))) {
      let i = vr.lastIndex;
      let vmeta = "";
      if (block[i] === "(") {
        const e = closeOf(block, i);
        vmeta = block.slice(i + 1, e);
        i = e + 1;
        while (i < block.length && /\s/.test(block[i])) i++;
      }
      if (block[i] !== "{") continue;
      const e = closeOf(block, i);
      vars.set(k[1], contents("", k[1], vmeta, block.slice(i + 1, e)));
      vr.lastIndex = e + 1;
    }
    vsets.push({ name: m[1], vars });
    own = own.replace(inner.slice(m.index!, end + 1), "");
  }
  const kids = prims(own);
  // the prim's own lines: without its children
  let done = 0;
  for (const k of own.matchAll(/\b(?:def|over|class)\s+\w*\s*"[^"]*"/g)) {
    if (k.index! < done) continue;
    let j = k.index! + k[0].length;
    while (j < own.length && /\s/.test(own[j])) j++;
    if (own[j] === "(") j = closeOf(own, j) + 1;
    while (j < own.length && own[j] !== "{") j++;
    done = closeOf(own, j) + 1;
    own = own.slice(0, k.index!) + " ".repeat(done - k.index!) + own.slice(done);
  }
  return { type, name, meta, body: own, kids, vsets, cls };
}

/** The prims (`def Type "name" (…) { … }`) at this level of the text. */
function prims(text: string): Prim[] {
  const out: Prim[] = [];
  const re = new RegExp(PRIM_RE.source, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    let i = re.lastIndex;
    while (i < text.length && /\s/.test(text[i])) i++;
    let meta = "";
    if (text[i] === "(") {
      const e = closeOf(text, i);
      meta = text.slice(i + 1, e);
      i = e + 1;
    }
    while (i < text.length && text[i] !== "{") i++;
    if (i >= text.length) break;
    const end = closeOf(text, i);
    out.push(contents(m[2], m[3], meta, text.slice(i + 1, end), m[1] === "class"));
    re.lastIndex = end + 1;
  }
  return out;
}

const numbers = (s: string) => (s.match(/-?\d*\.?\d+(?:[eE][-+]?\d+)?/g) ?? []).map(Number);
const esc = (name: string) => name.replace(/[.:\[\]]/g, (c) => `\\${c}`);

/** An attribute's value text (`[…]`, `(…)` or a word), or its time samples. */
function attr(body: string, name: string): { v?: string; samples?: [number, string][]; type: string } | null {
  const re = new RegExp(`([\\w\\[\\]]+)\\s+${esc(name)}(\\.timeSamples)?\\s*=\\s*`);
  const m = re.exec(body);
  if (!m) return null;
  let i = m.index + m[0].length;
  if (m[2]) {
    const end = closeOf(body, i);
    const inner = body.slice(i + 1, end);
    const samples: [number, string][] = [];
    const sr = /(-?[\d.]+)\s*:\s*/g;
    let k: RegExpExecArray | null;
    while ((k = sr.exec(inner))) {
      let j = sr.lastIndex;
      const e = inner[j] === "[" || inner[j] === "(" ? closeOf(inner, j) : inner.indexOf(",", j);
      samples.push([Number(k[1]), inner.slice(j, e + 1)]);
      sr.lastIndex = e + 1;
      j = e;
    }
    return { samples, type: m[1] };
  }
  if (body[i] === "[" || body[i] === "(") return { v: body.slice(i, closeOf(body, i) + 1), type: m[1] };
  const e = body.slice(i).search(/[\r\n]/);
  return { v: body.slice(i, e < 0 ? undefined : i + e).trim(), type: m[1] };
}

/** The paths a statement names (`<…>` or a list of them). */
function targets(body: string, re: RegExp): string[] | undefined {
  const m = re.exec(body);
  if (!m) return undefined;
  let i = m.index + m[0].length;
  const end = body[i] === "[" ? closeOf(body, i) : body.indexOf(">", i);
  return [...body.slice(i, end + 1).matchAll(/<([^>]*)>/g)].map((x) => x[1]);
}

/** References and payloads in a prim's metadata: the files and the prims in them. */
function arcsOf(meta: string): UsdArc[] {
  const out: UsdArc[] = [];
  for (const kind of ["references", "payload"]) {
    const m = new RegExp(`\\b${kind}\\s*=\\s*`).exec(meta);
    if (!m || /\bdelete\s+$/.test(meta.slice(0, m.index))) continue;
    let i = m.index + m[0].length;
    const end = meta[i] === "[" ? closeOf(meta, i) : meta.slice(i).search(/[\r\n]/) + i;
    const list = meta.slice(i, end < i ? undefined : end + 1);
    for (const x of list.matchAll(/@([^@]*)@(?:\s*<([^>]*)>)?|<([^>]*)>/g)) out.push({ asset: x[1] ?? "", prim: x[2] ?? x[3] });
    i = end;
  }
  return out;
}

// ------------------------------------------------------------ a USD stage, from text or binary (usdc.ts)

/** An attribute: numbers (flattened), a token or tokens, or numbers over time; its primvar interpolation. */
export interface UsdAttr {
  v?: number[];
  tok?: string;
  toks?: string[];
  samples?: [number, number[]][];
  interp?: string;
  /** a file path (`tok`; resolved against the layer it was written in once composed) */
  asset?: boolean;
}
/** A reference or payload: a file (empty: this layer) and the prim in it (none: its default prim). */
export interface UsdArc {
  asset: string;
  prim?: string;
}
export interface UsdNode {
  name: string;
  type: string;
  attr(name: string): UsdAttr | undefined;
  kids: UsdNode[];
  /** a relationship's targets (`material:binding`) */
  rel?(name: string): string[] | undefined;
  /** what an attribute is connected to (`inputs:diffuseColor` → `/Mat/Tex.outputs:rgb`) */
  conn?(name: string): string[] | undefined;
  /** references and payloads (followed by usdcomp.ts) */
  arcs?: UsdArc[];
  /** variant sets defined here: each variant's opinions */
  vsets?: { name: string; variant(sel: string): UsdNode | null }[];
  /** the variant selections written here (also for sets defined in what it references) */
  sels?: Record<string, string>;
  /** the prim's path on its stage (once composed) */
  path?: string;
  /** a class (only a source of opinions, not on the stage) */
  cls?: boolean;
}
export interface UsdStage {
  up: "Y" | "Z";
  mpu: number;
  /** time codes per second (0: unknown, the scene's rate) */
  tcps: number;
  roots: UsdNode[];
  defaultPrim?: string;
  /** layers under this one (weaker, in order), as written */
  subLayers?: string[];
}

/** A USD text stage as prims with attributes. */
export function textStage(text: string): UsdStage {
  const head = text.slice(0, Math.max(0, text.search(/\b(?:def|over|class)\s+\w*\s*"/))) || text.slice(0, 2000);
  const node = (p: Prim): UsdNode => {
    const sels: Record<string, string> = {};
    for (const m of p.meta.matchAll(/\bvariants\s*=\s*\{([^}]*)\}/g)) for (const s of m[1].matchAll(/string\s+(\w+)\s*=\s*"([^"]*)"/g)) sels[s[1]] = s[2];
    return {
      name: p.name,
      type: p.type,
      cls: p.cls,
      kids: p.kids.map((k) => node(k)),
      arcs: arcsOf(p.meta),
      sels,
      vsets: p.vsets.map((vs) => ({
        name: vs.name,
        variant: (s: string) => {
          const v = vs.vars.get(s);
          return v ? node(v) : null;
        },
      })),
      rel: (name) => targets(p.body, new RegExp(`\\brel\\s+${esc(name)}\\s*=\\s*`)),
      conn: (name) => targets(p.body, new RegExp(`\\s${esc(name)}\\.connect\\s*=\\s*`)),
      attr: (name) => {
        if (name === "orientation") return /orientation\s*=/.test(p.body) ? { tok: /orientation\s*=\s*"leftHanded"/.test(p.body) ? "leftHanded" : "rightHanded" } : undefined;
        const a = attr(p.body, name);
        if (!a || a.type === "rel") return undefined;
        const out: UsdAttr = {};
        if (a.v !== undefined) {
          if (a.v.startsWith("@")) {
            out.tok = a.v.slice(1, a.v.indexOf("@", 1));
            out.asset = true;
            return out;
          }
          const toks = a.v.match(/"([^"]*)"/g);
          if (toks) toks.length === 1 && !a.v.startsWith("[") ? (out.tok = toks[0].slice(1, -1)) : (out.toks = toks.map((x) => x.slice(1, -1)));
          else if (/^[A-Za-z_]\w*$/.test(a.v) && a.v !== "inf" && a.v !== "nan") out.tok = a.v;
          else out.v = numbers(a.v);
        }
        if (a.samples) out.samples = a.samples.map(([t, x]) => [t, numbers(x)] as [number, number[]]);
        if (name.startsWith("primvars:") || name === "normals") {
          const m = new RegExp(`${esc(name)}\\s*=[^\\n]*\\(\\s*interpolation\\s*=\\s*"(\\w+)"`).exec(p.body);
          out.interp = m?.[1] ?? (name.startsWith("primvars:") && /faceVarying/.test(p.body) ? "faceVarying" : undefined);
        }
        return out;
      },
    };
  };
  return {
    up: /upAxis\s*=\s*"Z"/.test(head) ? "Z" : "Y",
    mpu: Number(/metersPerUnit\s*=\s*([\d.eE+-]+)/.exec(head)?.[1] ?? 1) || 1,
    tcps: Number(/timeCodesPerSecond\s*=\s*([\d.]+)/.exec(head)?.[1] ?? 0) || 0,
    defaultPrim: /defaultPrim\s*=\s*"([^"]*)"/.exec(head)?.[1],
    subLayers: [.../subLayers\s*=\s*\[([^\]]*)\]/.exec(head)?.[1].matchAll(/@([^@]*)@/g) ?? []].map((m) => m[1]),
    roots: prims(text).map((p) => node(p)),
  };
}

const D2R = Math.PI / 180;
const first = (a: UsdAttr | undefined) => a?.v ?? a?.samples?.[0]?.[1];

/** An attribute's value at time code `t`: between its samples (straight), held past the ends; its default without. */
function valueAt(a: UsdAttr | undefined, t?: number): number[] | undefined {
  const S = a?.samples;
  if (!S?.length || t === undefined) return first(a);
  if (S.length === 1 || t <= S[0][0]) return S[0][1];
  if (t >= S[S.length - 1][0]) return S[S.length - 1][1];
  let j = 0;
  while (j + 1 < S.length && S[j + 1][0] <= t) j++;
  const [ta, va] = S[j],
    [tb, vb] = S[Math.min(S.length - 1, j + 1)];
  if (tb <= ta || va.length !== vb.length) return va;
  const k = (t - ta) / (tb - ta);
  return va.map((x, i) => x + (vb[i] - x) * k);
}

const opsOf = (n: UsdNode) => {
  const order = n.attr("xformOpOrder")?.toks;
  return order?.length ? order : ["xformOp:transform", "xformOp:translate", "xformOp:rotateXYZ", "xformOp:scale"].filter((k) => n.attr(k));
};

/** One transform op of a prim as a matrix (USD's matrices hold row vectors: the translation in the last row). */
function opMatrix(n: UsdNode, op: string, t?: number): THREE.Matrix4 {
  const inv = op.startsWith("!invert!");
  const name = inv ? op.slice(8) : op;
  const v = valueAt(n.attr(name), t) ?? [];
  const kind = name.split(":")[1] ?? "";
  const M = new THREE.Matrix4();
  if (kind === "transform" && v.length === 16) M.set(v[0], v[4], v[8], v[12], v[1], v[5], v[9], v[13], v[2], v[6], v[10], v[14], v[3], v[7], v[11], v[15]);
  else if (kind === "translate") M.makeTranslation(v[0] ?? 0, v[1] ?? 0, v[2] ?? 0);
  else if (kind === "scale") M.makeScale(v[0] ?? 1, v[1] ?? v[0] ?? 1, v[2] ?? v[0] ?? 1);
  else if (kind === "orient") M.makeRotationFromQuaternion(new THREE.Quaternion(v[0] ?? 0, v[1] ?? 0, v[2] ?? 0, v[3] ?? 1).normalize());
  else if (kind === "rotateX") M.makeRotationX((v[0] ?? 0) * D2R);
  else if (kind === "rotateY") M.makeRotationY((v[0] ?? 0) * D2R);
  else if (kind === "rotateZ") M.makeRotationZ((v[0] ?? 0) * D2R);
  else if (/^rotate[XYZ]{3}$/.test(kind)) {
    // rotateXYZ: about X first, then Y, then Z (three's Euler order names the other way round)
    const ang: Record<string, number> = { X: v[0] ?? 0, Y: v[1] ?? 0, Z: v[2] ?? 0 };
    for (const c of kind.slice(6)) M.premultiply(new THREE.Matrix4()[c === "X" ? "makeRotationX" : c === "Y" ? "makeRotationY" : "makeRotationZ"](ang[c] * D2R));
  }
  return inv ? M.invert() : M;
}

/** A prim's own transform at time code `t`: its ops in their order (or the usual ones when no order is given). */
function nodeMatrix(n: UsdNode, t?: number): THREE.Matrix4 {
  const M = new THREE.Matrix4();
  for (const op of opsOf(n)) M.multiply(opMatrix(n, op, t));
  return M;
}

/** The time codes the prim's transform is sampled at. */
function xformTimes(n: UsdNode): number[] {
  const out: number[] = [];
  for (const op of opsOf(n)) for (const [tc] of n.attr(op.replace(/^!invert!/, ""))?.samples ?? []) out.push(tc);
  return out;
}

/** A target path without variant selections (`/A{v=x}B` and `/A/{v=x}/B` are both `/A/B`). */
export const cleanPath = (p: string) => p.replace(/\{[^}]*\}/g, "/").replace(/\/{2,}/g, "/").replace(/(.)\/$/, "$1").replace(/\/\./g, ".");
/** The prim of a property path (`/Mat/Tex.outputs:rgb` → `/Mat/Tex`). */
export const primOfPath = (p: string) => {
  const c = cleanPath(p);
  const d = c.indexOf(".", c.lastIndexOf("/"));
  return d < 0 ? c : c.slice(0, d);
};

/** Every prim of a stage by its path. */
export function stageIndex(stage: UsdStage): Map<string, UsdNode> {
  const idx = new Map<string, UsdNode>();
  const walk = (list: UsdNode[], at: string) => {
    for (const n of list) {
      const p = n.path ?? `${at}/${n.name}`;
      idx.set(p, n);
      walk(n.kids, p);
    }
  };
  walk(stage.roots, "");
  return idx;
}

/**
 * How smooth a mesh is from its written normals: per point (smooth: 180), per face (flat: 0), or per corner (the
 * angle between the sharpest edge kept smooth and the softest edge split).
 */
export function smoothFromNormals(v: number[], f: number[][], n: number[], interp: string | undefined, ix?: number[]): number {
  if (interp !== "faceVarying") return interp === "uniform" ? 0 : 180;
  const nAt = (c: number) => {
    const i = ix ? ix[c] : c;
    return new THREE.Vector3(n[i * 3] ?? 0, n[i * 3 + 1] ?? 0, n[i * 3 + 2] ?? 0).normalize();
  };
  const p = (i: number) => new THREE.Vector3(v[i * 3], v[i * 3 + 1], v[i * 3 + 2]);
  const fn = f.map((face) => {
    const s = new THREE.Vector3();
    for (let k = 0; k < face.length; k++) {
      const a = p(face[k]),
        b = p(face[(k + 1) % face.length]);
      s.x += (a.y - b.y) * (a.z + b.z);
      s.y += (a.z - b.z) * (a.x + b.x);
      s.z += (a.x - b.x) * (a.y + b.y);
    }
    return s.normalize();
  });
  // each edge's two sides: the face, and its corners' normals at the edge's ends
  const edges = new Map<string, { fi: number; na: THREE.Vector3; nb: THREE.Vector3 }[]>();
  let c = 0;
  f.forEach((face, fi) => {
    for (let k = 0; k < face.length; k++) {
      const a = face[k],
        b = face[(k + 1) % face.length];
      const na = nAt(c + k),
        nb = nAt(c + ((k + 1) % face.length));
      const key = a < b ? `${a},${b}` : `${b},${a}`;
      const e = edges.get(key) ?? [];
      e.push(a < b ? { fi, na, nb } : { fi, na: nb, nb: na });
      edges.set(key, e);
    }
    c += face.length;
  });
  let smoothMax = 0,
    hardMin = 180,
    hard = 0,
    soft = 0;
  for (const e of edges.values()) {
    if (e.length !== 2) continue;
    const ang = (Math.acos(Math.max(-1, Math.min(1, fn[e[0].fi].dot(fn[e[1].fi])))) * 180) / Math.PI;
    if (ang < 0.5) continue;
    const same = e[0].na.dot(e[1].na) > 0.999 && e[0].nb.dot(e[1].nb) > 0.999;
    if (same) (smoothMax = Math.max(smoothMax, ang)), soft++;
    else (hardMin = Math.min(hardMin, ang)), hard++;
  }
  if (!hard) return 180;
  if (!soft) return 0;
  return Math.round(hardMin > smoothMax ? (hardMin + smoothMax) / 2 : hardMin - 0.5);
}

/** The faces `keep` of a mesh object as an object of their own (only the points they use; UVs, shape keys, cache). */
export function facesObj(o: Obj3, keep: number[], name: string): Obj3 {
  const m = o.mesh!;
  const map = new Map<number, number>();
  const old: number[] = [];
  const f = keep.map((fi) =>
    m.f[fi].map((i) => {
      let j = map.get(i);
      if (j === undefined) map.set(i, (j = old.length)), old.push(i);
      return j;
    }),
  );
  const pick = (a: number[]) => old.flatMap((i) => [a[i * 3], a[i * 3 + 1], a[i * 3 + 2]]);
  const mesh: MeshData = { v: pick(m.v), f };
  if (m.uv) mesh.uv = keep.map((fi) => m.uv![fi].slice());
  if (m.sk) mesh.sk = Object.fromEntries(Object.entries(m.sk).map(([k, d]) => [k, pick(d)]));
  const out: Obj3 = { ...o, id: newId(), name, mesh, mat: o.mat ? { ...o.mat } : o.mat, shapes: o.shapes?.map((k) => ({ ...k })) };
  if (o.cache) out.cache = { start: o.cache.start, pts: o.cache.pts.map(pick) };
  return out;
}

/** A clip of keys (frames from 0) as an imported model's animation. */
export interface UsdClip {
  name: string;
  frames: number;
  tracks: Track[];
}

/** What a stage holds: objects, their animation, and which material each mesh is bound to (by path). */
export interface UsdScene {
  objs: Obj3[];
  clips: UsdClip[];
  mats: { o: Obj3; path: string }[];
  index: Map<string, UsdNode>;
}

const vec = (a: number[] | undefined, i: number) => new THREE.Vector3(a?.[i * 3] ?? 0, a?.[i * 3 + 1] ?? 0, a?.[i * 3 + 2] ?? 0);

/**
 * A stage's meshes and cameras as objects (in the world, metres, Y up). Points sampled over time, or transforms
 * above a mesh that move, become its vertex cache (the scene's frames); a camera's moves become keys. Material
 * subsets split a mesh; blend shapes become shape keys (keyed when a skeleton's animation weighs them).
 */
export function usdScene(stage: UsdStage, fps: number, sceneStart: number): UsdScene {
  const tcps = stage.tcps || fps;
  const fix = new THREE.Matrix4().makeScale(stage.mpu, stage.mpu, stage.mpu);
  if (stage.up === "Z") fix.premultiply(new THREE.Matrix4().makeRotationX(-Math.PI / 2));
  const index = stageIndex(stage);
  const at = (p: string | undefined) => (p ? index.get(primOfPath(p)) : undefined);
  const out: UsdScene = { objs: [], clips: [], mats: [], index };
  const toF = (tc: number) => (tc * fps) / tcps;
  const worldAt = (chain: UsdNode[], t?: number) => {
    const W = fix.clone();
    for (const n of chain) {
      if (n.attr("xformOpOrder")?.toks?.includes("!resetXformStack!")) W.copy(fix);
      W.multiply(nodeMatrix(n, t));
    }
    return W;
  };
  const place = (src: number[], W: THREE.Matrix4) => {
    const v = src.slice();
    const q = new THREE.Vector3();
    for (let i = 0; i + 2 < v.length; i += 3) {
      q.set(v[i], v[i + 1], v[i + 2]).applyMatrix4(W);
      v[i] = q.x;
      v[i + 1] = q.y;
      v[i + 2] = q.z;
    }
    return v;
  };
  const shapeTracks: Track[] = [];
  let shapeEnd = 0;
  const walk = (list: UsdNode[], chain: UsdNode[], parent: UsdNode | null) => {
    for (const p of list) {
      if (p.cls) continue;
      const purpose = p.attr("purpose")?.tok;
      if (purpose === "guide" || purpose === "proxy") continue;
      const here = [...chain, p];
      if (p.type === "Camera") camera(p, here);
      if (p.type === "Mesh") mesh(p, here, chain, parent);
      walk(p.kids, here, p);
    }
  };
  const camera = (p: UsdNode, here: UsdNode[]) => {
    const o = cameraObj(p.name || "Camera");
    const c = o.cam!;
    const fl = first(p.attr("focalLength"))?.[0] ?? 50;
    const va = first(p.attr("verticalAperture"))?.[0] ?? 15.2908;
    c.fov = (2 * Math.atan(va / 2 / fl) * 180) / Math.PI;
    const cr = first(p.attr("clippingRange"));
    if (cr?.length === 2) (c.near = cr[0] * stage.mpu), (c.far = cr[1] * stage.mpu);
    if (p.attr("projection")?.tok === "orthographic") (c.ortho = true), (c.orthoSize = (va / 10) * stage.mpu);
    const fs = first(p.attr("fStop"))?.[0];
    if (fs) c.fstop = fs;
    const fd = first(p.attr("focusDistance"))?.[0];
    if (fd) c.focus = fd * stage.mpu;
    const times = [...new Set(here.flatMap(xformTimes))].sort((a, b) => a - b);
    const set = (t?: number) => {
      const W = worldAt(here, t);
      const pos = new THREE.Vector3(),
        q = new THREE.Quaternion(),
        s = new THREE.Vector3();
      W.decompose(pos, q, s);
      const e = new THREE.Euler().setFromQuaternion(q, "XYZ");
      return { pos: [pos.x, pos.y, pos.z] as V3, rot: [e.x, e.y, e.z].map((x) => (x * 180) / Math.PI) as V3 };
    };
    const s0 = set(times[0]);
    o.pos = s0.pos;
    o.rot = s0.rot;
    if (times.length > 1) {
      const f0 = Math.round(toF(times[0])),
        f1 = Math.round(toF(times[times.length - 1]));
      const tp: Track = { obj: o.id, prop: "pos", keys: [] },
        tr: Track = { obj: o.id, prop: "rot", keys: [] };
      let prev = s0.rot;
      for (let fr = f0; fr <= f1; fr++) {
        const s = set((fr * tcps) / fps);
        // the turn kept continuous from key to key
        s.rot = s.rot.map((x, i) => x + Math.round((prev[i] - x) / 360) * 360) as V3;
        prev = s.rot;
        setKey(tp, fr - f0, s.pos, "linear");
        setKey(tr, fr - f0, s.rot, "linear");
      }
      out.clips.push({ name: o.name, frames: f1 - f0, tracks: [tp, tr] });
    }
    out.objs.push(o);
  };
  const mesh = (p: UsdNode, here: UsdNode[], chain: UsdNode[], parent: UsdNode | null) => {
    const cs = first(p.attr("faceVertexCounts")) ?? [];
    const is = first(p.attr("faceVertexIndices")) ?? [];
    const pt = p.attr("points");
    const f: number[][] = [];
    let k = 0;
    for (const c of cs) f.push(is.slice(k, (k += c)));
    const left = p.attr("orientation")?.tok === "leftHanded";
    // the times anything moves: the points, or a transform on the way down
    const times = [...new Set([...(pt?.samples ?? []).map(([tc]) => tc), ...here.flatMap(xformTimes)])].sort((a, b) => a - b);
    const t0 = times.length ? times[0] : undefined;
    const raw0 = valueAt(pt, t0) ?? [];
    const W0 = worldAt(here, t0);
    const v0 = place(raw0, W0);
    if (!f.length || !v0.length) return;
    // how smooth: from the written normals (in the mesh's own space, before turning faces round)
    const nA = p.attr("normals") ?? p.attr("primvars:normals");
    const nV = first(nA);
    const smooth = nV?.length ? smoothFromNormals(raw0, f, nV, nA!.interp ?? (nV.length / 3 === raw0.length / 3 ? "vertex" : nV.length / 3 === is.length ? "faceVarying" : undefined), first(p.attr("primvars:normals:indices"))) : 180;
    if (left) f.forEach((x) => x.reverse());
    // a mesh alone in a transform below the top (as Blender writes them) goes by the transform's name
    const name = parent && parent.type === "Xform" && parent.kids.filter((x) => x.type !== "GeomSubset").length === 1 && chain.length >= 2 ? parent.name : p.name;
    const o = meshObj(name || "Mesh", { v: v0, f });
    // UVs: per corner (faceVarying) or per point (vertex), maybe through indices
    const stA = ["primvars:st", "primvars:UVMap", "primvars:uv", "primvars:st0", "primvars:map1"].map((n) => [n, p.attr(n)] as const).find(([, a]) => a && first(a)?.length);
    if (stA) {
      const stName = stA[0],
        st = stA[1]!;
      const uvs = first(st)!;
      const ix = first(p.attr(`${stName}:indices`));
      const uvAt = (i: number) => [uvs[i * 2] ?? 0, uvs[i * 2 + 1] ?? 0];
      const perCorner = st.interp === "faceVarying" || (!st.interp && (ix?.length ?? uvs.length / 2) === is.length && uvs.length / 2 !== v0.length / 3);
      let c = 0;
      o.mesh!.uv = f.map((face) => {
        const a: number[] = [];
        const src = left ? face.slice().reverse() : face;
        for (let j = 0; j < face.length; j++) {
          const at = perCorner ? (ix ? ix[c + j] : c + j) : ix ? ix[src[j]] : src[j];
          a.push(...uvAt(at));
        }
        c += face.length;
        if (!left) return a;
        const r: number[] = [];
        for (let i = a.length - 2; i >= 0; i -= 2) r.push(a[i], a[i + 1]);
        return r;
      });
    }
    if (times.length > 1) {
      // at the scene's frames: time codes → frames (the first at the scene's start when they start at 0 or 1)
      const f0 = Math.round(toF(times[0]));
      const f1 = Math.round(toF(times[times.length - 1]));
      const cache: VertexCache = { start: f0 <= 1 ? sceneStart : f0, pts: [] };
      for (let fr = f0; fr <= f1; fr++) {
        const tc = (fr * tcps) / fps;
        const raw = valueAt(pt, tc);
        cache.pts.push(raw && raw.length === raw0.length ? place(raw, worldAt(here, tc)) : v0.slice());
      }
      o.cache = cache;
    }
    // blend shapes: offsets (in the mesh's space) for all its points or the ones listed
    const bsNames = p.attr("skel:blendShapes")?.toks ?? [];
    const bsT = p.rel?.("skel:blendShapeTargets") ?? [];
    if (bsNames.length && bsT.length) {
      const L = W0.clone().setPosition(0, 0, 0);
      const n = v0.length / 3;
      o.mesh!.sk = {};
      o.shapes = [];
      const ids = new Map<string, string>();
      bsNames.forEach((bn, i) => {
        const node = at(bsT[i]);
        const off = first(node?.attr("offsets"));
        if (!off) return;
        const pi = first(node!.attr("pointIndices"));
        const d = new Array(n * 3).fill(0);
        const count = pi?.length ?? Math.min(n, off.length / 3);
        for (let j = 0; j < count; j++) {
          const vi = pi ? pi[j] : j;
          if (vi < 0 || vi >= n) continue;
          const q = vec(off, j).applyMatrix4(L);
          d[vi * 3] = q.x;
          d[vi * 3 + 1] = q.y;
          d[vi * 3 + 2] = q.z;
        }
        const id = newId();
        ids.set(bn, id);
        o.mesh!.sk![id] = d;
        o.shapes!.push({ id, name: node!.name || bn, value: 0, min: 0, max: 1 });
      });
      // the weights: from the skeleton's animation (by blend shape name), over time as keys
      const skel = at(p.rel?.("skel:skeleton")?.[0] ?? here.map((x) => x.rel?.("skel:skeleton")?.[0]).filter(Boolean).pop());
      const anim = at(p.rel?.("skel:animationSource")?.[0] ?? skel?.rel?.("skel:animationSource")?.[0]);
      const names = anim?.attr("blendShapes")?.toks;
      const wA = anim?.attr("blendShapeWeights");
      if (names && wA) {
        const w0 = valueAt(wA, t0) ?? [];
        names.forEach((nm, i) => {
          const id = ids.get(nm);
          const key = o.shapes!.find((x) => x.id === id);
          if (key) key.value = w0[i] ?? 0;
        });
        const S = wA.samples ?? [];
        if (S.length > 1) {
          const f0 = Math.round(toF(S[0][0]));
          for (const [nm, id] of ids) {
            const i = names.indexOf(nm);
            if (i < 0) continue;
            const tr: Track = { obj: o.id, prop: `shape.${id}`, keys: [] };
            for (const [tc, w] of S) setKey(tr, Math.round(toF(tc)) - f0, [w[i] ?? 0], "linear");
            shapeTracks.push(tr);
            shapeEnd = Math.max(shapeEnd, Math.round(toF(S[S.length - 1][0])) - f0);
          }
        }
      }
    }
    const col = first(p.attr("primvars:displayColor")) ?? [];
    if (col.length >= 3 && o.mat) o.mat.color = `#${new THREE.Color(col[0], col[1], col[2]).getHexString()}`;
    o.smooth = smooth;
    // the material: bound here or above
    const bound = (n: UsdNode) => n.rel?.("material:binding")?.[0] ?? n.rel?.("material:binding:full")?.[0] ?? n.rel?.("material:binding:preview")?.[0];
    const matOf = [...here].reverse().map(bound).find(Boolean);
    // material subsets: the faces of each go to an object of their own
    const subsets = p.kids.filter((x) => x.type === "GeomSubset" && (x.attr("familyName")?.tok ?? "materialBind") === "materialBind" && bound(x));
    if (subsets.length) {
      const taken = new Set<number>();
      const parts: { faces: number[]; mat: string; name: string }[] = [];
      for (const ss of subsets) {
        const faces = (first(ss.attr("indices")) ?? []).filter((x) => x >= 0 && x < f.length && !taken.has(x));
        faces.forEach((x) => taken.add(x));
        if (faces.length) parts.push({ faces, mat: bound(ss)!, name: `${o.name}.${ss.name}` });
      }
      const rest = f.map((_, i) => i).filter((i) => !taken.has(i));
      if (rest.length) parts.unshift({ faces: rest, mat: matOf ?? "", name: o.name });
      parts.forEach((pa) => {
        const so = parts.length === 1 ? o : facesObj(o, pa.faces, pa.name);
        out.objs.push(so);
        if (pa.mat) out.mats.push({ o: so, path: primOfPath(pa.mat) });
      });
      return;
    }
    out.objs.push(o);
    if (matOf) out.mats.push({ o, path: primOfPath(matOf) });
  };
  walk(stage.roots, [], null);
  if (shapeTracks.length) out.clips.push({ name: "Shapes", frames: shapeEnd, tracks: shapeTracks });
  return out;
}

/** A stage's meshes as objects (see usdScene). */
export function usdObjs(stage: UsdStage, fps: number, sceneStart: number): Obj3[] {
  return usdScene(stage, fps, sceneStart).objs;
}

/** Reads a USD text stage: a mesh object per Mesh prim; points sampled over time become its vertex cache. */
export function readUsda(text: string, fps: number, sceneStart: number): Obj3[] {
  return usdObjs(textStage(text), fps, sceneStart);
}

// ------------------------------------------------------------ glTF (morph targets)

/**
 * A GLB where each object is one mesh whose morph targets are its frames, keyed on and off frame by frame (the
 * polygons of the first frame; frames with others keep the one before).
 */
export async function cacheGlb(s: Scene3, baked: Baked[]): Promise<Uint8Array> {
  const sc = new THREE.Scene();
  const clips: THREE.KeyframeTrack[] = [];
  for (const b of baked) {
    const first = b.frames[0].m;
    const tr0 = triangulate(first, b.o.smooth ?? 0);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(tr0.pos, 3));
    geo.setAttribute("normal", new THREE.BufferAttribute(tr0.nrm, 3));
    if (first.uv) geo.setAttribute("uv", new THREE.BufferAttribute(tr0.uv, 2));
    const pos: THREE.BufferAttribute[] = [],
      nrm: THREE.BufferAttribute[] = [];
    let last = tr0;
    for (const x of b.frames) {
      const tr = vcount(x.m) === vcount(first) && x.m.f.length === first.f.length ? triangulate({ ...first, v: x.m.v }, b.o.smooth ?? 0) : last;
      last = tr;
      pos.push(new THREE.BufferAttribute(tr.pos.map((p, i) => p - tr0.pos[i]), 3));
      nrm.push(new THREE.BufferAttribute(tr.nrm.map((p, i) => p - tr0.nrm[i]), 3));
    }
    geo.morphAttributes.position = pos;
    geo.morphAttributes.normal = nrm;
    geo.morphTargetsRelative = true;
    const mat = new THREE.MeshStandardMaterial({ color: b.o.mat?.color ?? "#cccccc", roughness: b.o.mat?.rough ?? 0.5, metalness: b.o.mat?.metal ?? 0 });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = b.o.name;
    mesh.morphTargetInfluences = b.frames.map((_, i) => (i === 0 ? 1 : 0));
    mesh.morphTargetDictionary = Object.fromEntries(b.frames.map((x, i) => [`f${x.f}`, i]));
    sc.add(mesh);
    // one weight on at each frame (stepped)
    const n = b.frames.length;
    const times = b.frames.map((x) => (x.f - b.frames[0].f) / s.fps);
    const values: number[] = [];
    for (let i = 0; i < n; i++) for (let k = 0; k < n; k++) values.push(i === k ? 1 : 0);
    clips.push(new THREE.NumberKeyframeTrack(`${mesh.uuid}.morphTargetInfluences`, times, values, THREE.InterpolateDiscrete));
  }
  const clip = new THREE.AnimationClip("cache", -1, clips);
  const res = (await new GLTFExporter().parseAsync(sc, { binary: true, animations: [clip] })) as ArrayBuffer;
  sc.traverse((o) => {
    const m = o as THREE.Mesh;
    if (m.isMesh) m.geometry.dispose(), (m.material as THREE.Material).dispose();
  });
  return new Uint8Array(res);
}
