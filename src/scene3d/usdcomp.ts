// USD composition and materials: a stage put together from its layers (sublayers, references, payloads and the
// selected variants, the stronger opinion winning), then its meshes read with their UsdPreviewSurface materials
// and the pictures those name (beside the file, or inside the .usdz).
import * as THREE from "three";
import { fileUrl } from "../backend";
import { cleanPath, primOfPath, textStage, usdScene, type UsdArc, type UsdAttr, type UsdClip, type UsdNode, type UsdStage } from "./cache";
import { defaultMat, type MatData, type Obj3 } from "./model";
import { readUsdcStage, zipEntries } from "./usdc";

// ------------------------------------------------------------ layers and the files they name

/** Reads files for the composer: bytes by key (a path, or `package#entry` inside a .usdz). */
export interface UsdFiles {
  bytes(key: string): Promise<Uint8Array | null>;
}

const isAbs = (p: string) => /^([a-z]:[\\/]|[\\/])/i.test(p);

/** `rel` from the folder of `from` (a key), with `.` and `..` worked out; inside a package when `from` is. */
export function resolveAsset(from: string, rel: string): string {
  const hash = from.indexOf("#");
  if (hash >= 0) {
    if (isAbs(rel)) return rel;
    return `${from.slice(0, hash)}#${normPath(joinRel(from.slice(hash + 1), rel), "/")}`;
  }
  if (isAbs(rel)) return rel;
  const sep = from.includes("\\") && !from.includes("/") ? "\\" : "/";
  return normPath(joinRel(from, rel), sep);
}
const joinRel = (from: string, rel: string) => {
  const d = from.replace(/[\\/][^\\/]*$/, "");
  return d === from ? rel : `${d}/${rel}`;
};
function normPath(p: string, sep: string): string {
  const parts: string[] = [];
  const lead = /^[\\/]/.test(p) ? sep : "";
  for (const x of p.split(/[\\/]+/)) {
    if (!x || x === ".") continue;
    if (x === ".." && parts.length && parts[parts.length - 1] !== "..") parts.pop();
    else parts.push(x);
  }
  return lead + parts.join(sep);
}

/** Files from disk (or the dev server), with .usdz packages opened once and their entries kept. */
export function diskFiles(): UsdFiles {
  const zips = new Map<string, Promise<Map<string, Uint8Array> | null>>();
  const raw = async (path: string) => {
    try {
      const r = await fetch(fileUrl(path));
      return r.ok ? new Uint8Array(await r.arrayBuffer()) : null;
    } catch {
      return null;
    }
  };
  return {
    async bytes(key) {
      const hash = key.indexOf("#");
      if (hash < 0) return raw(key);
      const zip = key.slice(0, hash);
      let z = zips.get(zip);
      if (!z) zips.set(zip, (z = raw(zip).then((b) => (b ? zipEntries(b) : null))));
      const entries = await z;
      const name = key.slice(hash + 1);
      return entries?.get(name) ?? [...(entries ?? [])].find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1] ?? null;
    },
  };
}

/** A layer's stage from its bytes (binary, text, or a package: its first layer). Returns the stage and its key. */
async function openLayer(files: UsdFiles, key: string): Promise<{ stage: UsdStage; key: string } | null> {
  let data = await files.bytes(key);
  if (!data) return null;
  if (data[0] === 0x50 && data[1] === 0x4b) {
    const entries = zipEntries(data);
    const first = [...entries.keys()].find((k) => /\.usd[ac]?$/i.test(k));
    if (!first) return null;
    key = `${key}#${first}`;
    data = entries.get(first)!;
  }
  const binary = data[0] === 0x50 && data[1] === 0x58 && data[2] === 0x52;
  return { stage: binary ? readUsdcStage(data) : textStage(new TextDecoder().decode(data)), key };
}

// ------------------------------------------------------------ composition

interface Ctx {
  key: string;
  stage: UsdStage;
  /** a path written in this layer → its path on the composed stage */
  map: (p: string) => string;
}
interface Op {
  n: UsdNode;
  ctx: Ctx;
}

const findPrim = (stage: UsdStage, path: string): UsdNode | null => {
  let list = stage.roots;
  let n: UsdNode | null = null;
  for (const part of cleanPath(path).split("/").filter(Boolean)) {
    n = list.find((x) => x.name === part) ?? null;
    if (!n) return null;
    list = n.kids;
  }
  return n;
};

/**
 * Composes a stage from its root layer: sublayers, references and payloads read and merged (the root layer's
 * opinions strongest, then the selected variants, then what is referenced), variant selections applied.
 */
export async function composeStage(files: UsdFiles, rootKey: string): Promise<UsdStage | null> {
  const layers = new Map<string, Promise<{ stage: UsdStage; key: string } | null>>();
  const layer = (key: string) => {
    let l = layers.get(key);
    if (!l) layers.set(key, (l = openLayer(files, key)));
    return l;
  };
  const root = await layer(rootKey);
  if (!root) return null;
  const same: (p: string) => string = (p) => cleanPath(p);

  /** The opinions on a prim: these, the variants they select, then the prims they reference (each expanded so). */
  const expand = async (ops: Op[], at: string, depth: number, outer: Map<string, string> = new Map()): Promise<Op[]> => {
    if (depth > 24) return ops;
    const sel = new Map(outer);
    for (const o of ops) for (const [k, v] of Object.entries(o.n.sels ?? {})) if (!sel.has(k)) sel.set(k, v);
    const vars: Op[] = [];
    for (const o of ops)
      for (const vs of o.n.vsets ?? []) {
        const s = sel.get(vs.name);
        const v = s ? vs.variant(s) : null;
        if (v) vars.push({ n: v, ctx: o.ctx });
      }
    const varsX = vars.length ? await expand(vars, at, depth + 1, sel) : [];
    const refs: Op[] = [];
    for (const o of [...ops, ...varsX])
      for (const a of o.n.arcs ?? []) {
        const t = await target(a, o.ctx, at);
        if (t) refs.push(...(await expand([t], at, depth + 1, sel)));
      }
    return [...ops, ...varsX, ...refs];
  };

  /** The prim an arc points at, with paths in its layer mapped onto the stage under `at`. */
  const target = async (a: UsdArc, from: Ctx, at: string): Promise<Op | null> => {
    const l = a.asset ? await layer(resolveAsset(from.key, a.asset)) : { stage: from.stage, key: from.key };
    if (!l) return null;
    const src = cleanPath(a.prim ?? `/${l.stage.defaultPrim ?? l.stage.roots.find((r) => !r.cls)?.name ?? ""}`);
    const n = findPrim(l.stage, src);
    if (!n) return null;
    const map = (p: string) => {
      const c = cleanPath(p);
      return c === src || c.startsWith(`${src}/`) || c.startsWith(`${src}.`) ? at + c.slice(src.length) : c;
    };
    return { n, ctx: { key: l.key, stage: l.stage, map } };
  };

  /** A composed prim from its opinions (strongest first), at `path`. */
  const build = async (ops0: Op[], path: string, depth: number): Promise<UsdNode> => {
    const ops = await expand(ops0, path, depth);
    const names: string[] = [];
    const by = new Map<string, Op[]>();
    for (const o of ops)
      for (const k of o.n.kids) {
        let l = by.get(k.name);
        if (!l) by.set(k.name, (l = [])), names.push(k.name);
        l.push({ n: k, ctx: o.ctx });
      }
    const kids = await Promise.all(names.map((nm) => build(by.get(nm)!, `${path}/${nm}`, depth + 1)));
    const memo = new Map<string, UsdAttr | undefined>();
    return {
      name: path.slice(path.lastIndexOf("/") + 1),
      type: ops.find((o) => o.n.type)?.n.type ?? "",
      path,
      cls: ops[0]?.n.cls,
      kids,
      attr: (an) => {
        if (memo.has(an)) return memo.get(an);
        let r: UsdAttr | undefined;
        for (const o of ops) {
          const a = o.n.attr(an);
          if (!a) continue;
          r = a.asset && a.tok ? { ...a, tok: resolveAsset(o.ctx.key, a.tok) } : a;
          break;
        }
        memo.set(an, r);
        return r;
      },
      rel: (rn) => {
        for (const o of ops) {
          const r = o.n.rel?.(rn);
          if (r) return r.map(o.ctx.map);
        }
        return undefined;
      },
      conn: (cn) => {
        for (const o of ops) {
          const r = o.n.conn?.(cn);
          if (r) return r.map(o.ctx.map);
        }
        return undefined;
      },
    };
  };

  // the root layer and its sublayers (stronger first), prim by prim
  const stack: Ctx[] = [];
  const addStack = async (l: { stage: UsdStage; key: string }, depth: number) => {
    stack.push({ key: l.key, stage: l.stage, map: same });
    if (depth > 16) return;
    for (const sub of l.stage.subLayers ?? []) {
      const s = await layer(resolveAsset(l.key, sub));
      if (s) await addStack(s, depth + 1);
    }
  };
  await addStack(root, 0);
  const names: string[] = [];
  const by = new Map<string, Op[]>();
  for (const ctx of stack)
    for (const n of ctx.stage.roots) {
      let l = by.get(n.name);
      if (!l) by.set(n.name, (l = [])), names.push(n.name);
      l.push({ n, ctx });
    }
  const roots = await Promise.all(names.map((nm) => build(by.get(nm)!, `/${nm}`, 0)));
  const rs = root.stage;
  const up = stack.find((c) => c.stage.up === "Z") && rs.up !== "Y" ? "Z" : rs.up;
  return { up, mpu: rs.mpu, tcps: rs.tcps || stack.find((c) => c.stage.tcps)?.stage.tcps || 0, defaultPrim: rs.defaultPrim, roots };
}

// ------------------------------------------------------------ materials (UsdPreviewSurface)

const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", bmp: "image/bmp", gif: "image/gif" };

async function dataUrl(bytes: Uint8Array, name: string): Promise<string | null> {
  const mime = MIME[name.split(".").pop()!.toLowerCase()];
  if (!mime) return null;
  const blob = new Blob([bytes as BlobPart], { type: mime });
  return await new Promise<string>((res) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result));
    r.readAsDataURL(blob);
  });
}

/** A picture with one channel (0 red … 3 alpha) copied into `to` (and the others grey of it). */
async function channelPic(url: string, ch: number, to: number): Promise<string> {
  const img = new Image();
  img.src = url;
  await img.decode();
  const c = document.createElement("canvas");
  c.width = img.naturalWidth;
  c.height = img.naturalHeight;
  const g = c.getContext("2d", { willReadFrequently: true })!;
  g.drawImage(img, 0, 0);
  const d = g.getImageData(0, 0, c.width, c.height);
  for (let i = 0; i < d.data.length; i += 4) {
    const v = d.data[i + ch];
    d.data[i] = d.data[i + 1] = d.data[i + 2] = v;
    d.data[i + to] = v;
    d.data[i + 3] = 255;
  }
  g.putImageData(d, 0, 0);
  return c.toDataURL("image/png");
}

const hexOf = (v: number[] | undefined, dflt: string) => (v && v.length >= 3 ? `#${new THREE.Color(v[0], v[1], v[2]).getHexString()}` : dflt);
const one = (a: UsdAttr | undefined) => a?.v?.[0] ?? a?.samples?.[0]?.[1]?.[0];

/**
 * A UsdPreviewSurface material as ours: its values, or the pictures its inputs are connected to (a channel of a
 * picture goes where our maps keep it: roughness in green, metalness in blue).
 */
export async function readPreviewMaterial(index: Map<string, UsdNode>, path: string, files: UsdFiles): Promise<MatData | null> {
  const mat = index.get(path);
  if (!mat) return null;
  const surf = mat.conn?.("outputs:surface")?.[0] ?? mat.conn?.("outputs:usdPreview:surface")?.[0];
  let sh = surf ? index.get(primOfPath(surf)) : undefined;
  const isPreview = (n: UsdNode | undefined) => n?.attr("info:id")?.tok === "UsdPreviewSurface";
  if (!isPreview(sh)) {
    const all: UsdNode[] = [];
    const walk = (n: UsdNode) => (all.push(n), n.kids.forEach(walk));
    walk(mat);
    sh = all.find(isPreview);
  }
  const md = defaultMat();
  md.name = mat.name;
  if (!sh) return md;
  const pics = new Map<string, Promise<string | null>>();
  const pic = (key: string) => {
    let p = pics.get(key);
    if (!p) pics.set(key, (p = files.bytes(key).then((b) => (b ? dataUrl(b, key) : null))));
    return p;
  };
  /** an input: its value, or the picture (and channel) it is connected to */
  const input = async (name: string): Promise<{ v?: number[]; pic?: string; ch?: string }> => {
    const c = sh!.conn?.(`inputs:${name}`)?.[0];
    if (c) {
      const tex = index.get(primOfPath(c));
      if (tex?.attr("info:id")?.tok === "UsdUVTexture") {
        const file = tex.attr("inputs:file")?.tok;
        const url = file ? await pic(file) : null;
        const ch = c.slice(c.lastIndexOf(":") + 1);
        if (url) return { pic: url, ch };
        const fb = tex.attr("inputs:fallback");
        if (fb?.v) return { v: fb.v };
      }
      // a value set on what it is connected to (a material's own inputs)
      const src = index.get(primOfPath(c));
      const a = src?.attr(c.slice(c.lastIndexOf(".") + 1));
      if (a?.v) return { v: a.v };
    }
    const a = sh!.attr(`inputs:${name}`);
    return a?.v ? { v: a.v } : a?.samples ? { v: a.samples[0][1] } : {};
  };
  const chIdx = (ch: string | undefined) => (ch === "g" ? 1 : ch === "b" ? 2 : ch === "a" ? 3 : 0);
  const dif = await input("diffuseColor");
  if (dif.pic) (md.map = dif.pic), (md.color = "#ffffff");
  else md.color = hexOf(dif.v, md.color);
  const rough = await input("roughness");
  if (rough.pic) (md.roughMap = rough.ch === "g" ? rough.pic : await channelPic(rough.pic, chIdx(rough.ch), 1)), (md.rough = 1);
  else if (rough.v) md.rough = rough.v[0];
  const metal = await input("metallic");
  if (metal.pic) (md.metalMap = metal.ch === "b" ? metal.pic : await channelPic(metal.pic, chIdx(metal.ch), 2)), (md.metal = 1);
  else if (metal.v) md.metal = metal.v[0];
  const em = await input("emissiveColor");
  if (em.pic) (md.emitPic = em.pic), (md.emissive = "#ffffff"), (md.emit = 1);
  else if (em.v && em.v.some((x) => x > 0)) {
    const m = Math.max(...em.v.slice(0, 3));
    md.emissive = hexOf(em.v.slice(0, 3).map((x) => x / m), "#000000");
    md.emit = m;
  }
  const op = await input("opacity");
  if (op.v && !op.pic) md.opacity = op.v[0];
  const ior = await input("ior");
  if (ior.v) md.ior = ior.v[0];
  const cc = await input("clearcoat");
  if (cc.v) md.clearcoat = cc.v[0];
  const nrm = await input("normal");
  if (nrm.pic) md.normalMap = nrm.pic;
  const occ = await input("occlusion");
  if (occ.pic) md.aoPic = occ.ch === "r" || !occ.ch ? occ.pic : await channelPic(occ.pic, chIdx(occ.ch), 0);
  if (sh.attr("inputs:useSpecularWorkflow") && one(sh.attr("inputs:useSpecularWorkflow"))) md.metal = 0;
  return md;
}

// ------------------------------------------------------------ the import

/** Reads a USD file (text, binary or .usdz) with what it references: meshes, cameras, materials, animation. */
export async function importUsd(path: string, fps: number, files: UsdFiles = diskFiles()): Promise<{ objs: Obj3[]; clips: UsdClip[]; matched: number }> {
  const stage = await composeStage(files, path);
  if (!stage) return { objs: [], clips: [], matched: 0 };
  const sc = usdScene(stage, fps, 1);
  const mats = new Map<string, Promise<MatData | null>>();
  let matched = 0;
  for (const { o, path: mp } of sc.mats) {
    let m = mats.get(mp);
    if (!m) mats.set(mp, (m = readPreviewMaterial(sc.index, mp, files)));
    const md = await m;
    if (!md) continue;
    o.mat = { ...md };
    if (md.map) matched++;
  }
  return { objs: sc.objs, clips: sc.clips, matched };
}
