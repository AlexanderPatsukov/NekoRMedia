// The scene as a USD layer (usdwrite.ts writes it out): objects as transforms (sampled per frame when they move),
// meshes with UVs, corner normals that keep the auto-smooth angle, points over time where they bend, shape keys as
// blend shapes weighed by a skeleton's animation, UsdPreviewSurface materials with their pictures, and cameras.
// Also the baked vertex cache (every frame's world points) as a layer.
import * as THREE from "three";
import { objWorld } from "./cons";
import { evalMesh, type Baked } from "./cache";
import { vcount, type MeshData } from "./mesh";
import { applyFrame, cloneScene, type MatData, type Obj3, type Scene3 } from "./model";
import { pbrPng, pbrSet } from "./pbr";
import { uprim, usdaText, usdMatrix, usdName, type UAttr, type ULayer, type UPrim, type UVal } from "./usdwrite";

/** Each polygon corner's normal: the faces round its point that meet within the smoothing angle, averaged. */
export function cornerNormals(m: MeshData, smooth: number): number[][] {
  const P = (i: number) => new THREE.Vector3(m.v[i * 3], m.v[i * 3 + 1], m.v[i * 3 + 2]);
  const fn = m.f.map((face) => {
    const s = new THREE.Vector3();
    for (let k = 0; k < face.length; k++) {
      const a = P(face[k]),
        b = P(face[(k + 1) % face.length]);
      s.x += (a.y - b.y) * (a.z + b.z);
      s.y += (a.z - b.z) * (a.x + b.x);
      s.z += (a.x - b.x) * (a.y + b.y);
    }
    return s.lengthSq() ? s.normalize() : s.set(0, 1, 0);
  });
  const around: number[][] = Array.from({ length: vcount(m) }, () => []);
  m.f.forEach((face, fi) => face.forEach((v) => around[v]?.push(fi)));
  const cos = Math.cos((Math.min(180, Math.max(0, smooth)) * Math.PI) / 180) - 1e-6;
  return m.f.map((face, fi) =>
    face.flatMap((v) => {
      if (smooth <= 0) return [fn[fi].x, fn[fi].y, fn[fi].z];
      const s = new THREE.Vector3();
      for (const g of around[v]) if (smooth >= 180 || fn[g].dot(fn[fi]) >= cos) s.add(fn[g]);
      s.normalize();
      return [s.x, s.y, s.z];
    }),
  );
}

const attr = (name: string, type: string, v?: UVal, more: Partial<UAttr> = {}): UAttr => ({ name, type, v, ...more });
const lin = (hex: string) => {
  const c = new THREE.Color(hex);
  return [c.r, c.g, c.b];
};

/** A mesh's topology, UVs and normals on a Mesh prim (its points go on separately). */
function meshPrim(name: string, m: MeshData, smooth: number): UPrim {
  const p = uprim(name, "Mesh");
  p.attrs.push(attr("faceVertexCounts", "int[]", m.f.map((f) => f.length)), attr("faceVertexIndices", "int[]", m.f.flat()));
  if (m.uv && m.uv.length === m.f.length) p.attrs.push(attr("primvars:st", "texCoord2f[]", m.uv.flatMap((u, i) => (u.length >= m.f[i].length * 2 ? u.slice(0, m.f[i].length * 2) : new Array(m.f[i].length * 2).fill(0))), { interp: "faceVarying" }));
  p.attrs.push(attr("normals", "normal3f[]", cornerNormals(m, smooth).flat(), { interp: "faceVarying" }));
  p.attrs.push(attr("subdivisionScheme", "token", "none", { uniform: true }));
  return p;
}

const extentOf = (v: number[]) => {
  const lo = [Infinity, Infinity, Infinity],
    hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < v.length; i++) (lo[i % 3] = Math.min(lo[i % 3], v[i])), (hi[i % 3] = Math.max(hi[i % 3], v[i]));
  return v.length ? [...lo, ...hi] : [0, 0, 0, 0, 0, 0];
};

export interface UsdExport {
  layer: ULayer;
  /** the pictures the materials name: their path (relative to the layer) and bytes */
  pictures: [string, Uint8Array][];
}

/**
 * The scene (or the objects `only`) as a USD layer. With `anim`, transforms that move and points that bend are
 * sampled at every frame from start to end; pictures are named `${texDir}/…png`.
 */
export async function sceneUsd(s0: Scene3, only: Set<string> | null, texDir: string, anim = true): Promise<UsdExport> {
  const s = cloneScene(s0);
  const objs = s.objs.filter((o) => (!only || only.has(o.id)) && (o.kind !== "mesh" || !!o.mesh) && o.kind !== "light");
  const ids = new Set(objs.map((o) => o.id));
  const parentOf = (o: Obj3) => (o.parent && ids.has(o.parent) ? s.objs.find((x) => x.id === o.parent)! : null);
  const local = (o: Obj3) => {
    const p = parentOf(o);
    const W = objWorld(s, o);
    return p ? objWorld(s, p).invert().multiply(W) : W;
  };
  // shape keys go as blend shapes when nothing else bends the mesh (otherwise its points are baked)
  const asShapes = (o: Obj3) => !!o.shapes?.length && !o.skin && !o.cloth && !o.fluid && !(o.mods ?? []).some((m) => m.on);
  const frames = anim && s.end > s.start ? Array.from({ length: s.end - s.start + 1 }, (_, i) => s.start + i) : [s0.frame];
  const xf = new Map<string, number[][]>(),
    pts = new Map<string, number[][]>(),
    shp = new Map<string, number[][]>();
  const first = new Map<string, MeshData>();
  for (const f of frames) {
    applyFrame(s, f);
    s.frame = f;
    for (const o of objs) {
      xf.set(o.id, [...(xf.get(o.id) ?? []), usdMatrix(local(o))]);
      if (o.kind !== "mesh") continue;
      if (asShapes(o)) {
        shp.set(o.id, [...(shp.get(o.id) ?? []), o.shapes!.map((k) => (k.mute ? 0 : k.value))]);
        if (!first.has(o.id)) first.set(o.id, o.mesh!);
        continue;
      }
      const m = evalMesh(s, o);
      if (!m) continue;
      if (!first.has(o.id)) first.set(o.id, m);
      const m0 = first.get(o.id)!;
      if (vcount(m) === vcount(m0) && m.f.length === m0.f.length) pts.set(o.id, [...(pts.get(o.id) ?? []), m.v.slice()]);
    }
  }
  const same = (a: number[][] | undefined) => !a || a.every((x) => x.every((y, i) => Math.abs(y - a[0][i]) < 1e-7));
  const timed = (name: string, type: string, list: number[][], more: Partial<UAttr> = {}): UAttr =>
    same(list) || list.length !== frames.length ? attr(name, type, list[0], more) : attr(name, type, undefined, { ...more, samples: frames.map((f, i) => [f, list[i]]) });

  const used = new Set<string>();
  const root = uprim("Scene", "Xform");
  const looks = uprim("Looks", "Scope");
  const pictures: [string, Uint8Array][] = [];
  const matPaths = new Map<MatData, string>();
  const picNames = new Set<string>();
  const material = async (md: MatData, owner: string): Promise<string> => {
    const have = matPaths.get(md);
    if (have) return have;
    const name = usdName(md.name || owner, new Set(looks.kids.map((k) => k.name)));
    const path = `/Scene/Looks/${name}`;
    matPaths.set(md, path);
    const M = uprim(name, "Material");
    const sh = uprim("Surface", "Shader");
    M.kids.push(sh);
    M.attrs.push(attr("outputs:surface", "token", undefined, { conn: `${path}/Surface.outputs:surface` }));
    sh.attrs.push(attr("info:id", "token", "UsdPreviewSurface", { uniform: true }), attr("outputs:surface", "token"));
    const set = new Map(await pbrSet(md));
    let st = false;
    const tex = async (suffix: string, input: string, type: string, out: string, raw: boolean, more: UAttr[] = []) => {
      const c = set.get(suffix);
      if (!c) return false;
      const file = usdName(`${name}_${suffix}`, picNames);
      const rel = `${texDir}/${file}.png`;
      pictures.push([rel, await pbrPng(c)]);
      const t = uprim(`${suffix[0].toUpperCase()}${suffix.slice(1)}Tex`, "Shader");
      t.attrs.push(attr("info:id", "token", "UsdUVTexture", { uniform: true }), attr("inputs:file", "asset", { asset: `./${rel}` }), attr("inputs:st", "float2", undefined, { conn: `${path}/St.outputs:result` }));
      if (raw) t.attrs.push(attr("inputs:sourceColorSpace", "token", "raw"));
      t.attrs.push(attr("inputs:wrapS", "token", "repeat"), attr("inputs:wrapT", "token", "repeat"), ...more, attr(`outputs:${out}`, out === "rgb" ? "float3" : "float"));
      M.kids.push(t);
      sh.attrs.push(attr(`inputs:${input}`, type, undefined, { conn: `${path}/${t.name}.outputs:${out}` }));
      st = true;
      return true;
    };
    if (!(await tex("basecolor", "diffuseColor", "color3f", "rgb", false))) sh.attrs.push(attr("inputs:diffuseColor", "color3f", lin(md.color)));
    if (!(await tex("roughness", "roughness", "float", "r", true))) sh.attrs.push(attr("inputs:roughness", "float", md.rough));
    if (!(await tex("metallic", "metallic", "float", "r", true))) sh.attrs.push(attr("inputs:metallic", "float", md.metal));
    await tex("normal", "normal", "normal3f", "rgb", true, [attr("inputs:scale", "float4", [2, 2, 2, 1]), attr("inputs:bias", "float4", [-1, -1, -1, 0])]);
    await tex("ao", "occlusion", "float", "r", true);
    if (!(await tex("emission", "emissiveColor", "color3f", "rgb", false)) && md.emit > 0) sh.attrs.push(attr("inputs:emissiveColor", "color3f", lin(md.emissive).map((x) => x * md.emit)));
    if (md.opacity < 1) sh.attrs.push(attr("inputs:opacity", "float", md.opacity));
    sh.attrs.push(attr("inputs:ior", "float", md.ior));
    if (md.clearcoat) sh.attrs.push(attr("inputs:clearcoat", "float", md.clearcoat));
    if (st) {
      const r = uprim("St", "Shader");
      r.attrs.push(attr("info:id", "token", "UsdPrimvarReader_float2", { uniform: true }), attr("inputs:varname", "token", "st"), attr("outputs:result", "float2"));
      M.kids.unshift(r);
    }
    looks.kids.push(M);
    return path;
  };

  // shape weights: a skeleton (no joints) and its animation for each mesh with shape keys
  const skels: UPrim[] = [];
  const place = async (o: Obj3, parent: UPrim, at: string) => {
    const xname = usdName(o.name || o.kind, used);
    const me = `${at}/${xname}`;
    const isCam = o.kind === "camera" && !!o.cam;
    const x = uprim(xname, isCam ? "Camera" : "Xform");
    x.attrs.push(timed("xformOp:transform", "matrix4d", xf.get(o.id)!), attr("xformOpOrder", "token[]", ["xformOp:transform"], { uniform: true }));
    if (o.visible === false || o.render === false) x.attrs.push(attr("visibility", "token", "invisible"));
    if (isCam) {
      const c = o.cam!;
      const aspect = s.render.w / s.render.h;
      const va = 24;
      x.attrs.push(
        attr("projection", "token", c.ortho ? "orthographic" : "perspective"),
        attr("focalLength", "float", va / 2 / Math.tan((c.fov * Math.PI) / 360)),
        attr("verticalAperture", "float", c.ortho ? c.orthoSize * 10 : va),
        attr("horizontalAperture", "float", (c.ortho ? c.orthoSize * 10 : va) * aspect),
        attr("clippingRange", "float2", [c.near, c.far]),
      );
      if (c.fstop > 0) x.attrs.push(attr("fStop", "float", c.fstop), attr("focusDistance", "float", c.focus));
    }
    if (o.kind === "mesh") {
      const m0 = first.get(o.id);
      if (m0) {
        const mp = meshPrim(xname, m0, o.smooth ?? 0);
        const list = pts.get(o.id) ?? [m0.v];
        mp.attrs.unshift(timed("points", "point3f[]", list), attr("extent", "float3[]", extentOf(list[0])));
        if (o.mat?.doubleSided) mp.attrs.push(attr("doubleSided", "bool", true, { uniform: true }));
        if (o.mat) {
          mp.rels.push({ name: "material:binding", targets: [await material(o.mat, o.name)] });
          mp.api = ["MaterialBindingAPI"];
        }
        if (asShapes(o) && m0.sk) {
          const toks: string[] = [];
          const targets: string[] = [];
          const vals: number[][] = [];
          o.shapes!.forEach((k, i) => {
            const d = m0.sk![k.id];
            if (!d) return;
            const idx: number[] = [],
              off: number[] = [];
            for (let j = 0; j < d.length / 3; j++)
              if (d[j * 3] || d[j * 3 + 1] || d[j * 3 + 2]) idx.push(j), off.push(d[j * 3], d[j * 3 + 1], d[j * 3 + 2]);
            const bn = usdName(k.name, new Set(toks));
            const b = uprim(bn, "BlendShape");
            b.attrs.push(attr("offsets", "vector3f[]", off), attr("pointIndices", "int[]", idx, { uniform: true }));
            mp.kids.push(b);
            toks.push(bn);
            targets.push(`${me}/${mp.name}/${bn}`);
            vals.push((shp.get(o.id) ?? [[k.value]]).map((w) => w[i] ?? 0));
          });
          const sn = usdName(`${xname}_Skel`, used);
          mp.attrs.push(attr("skel:blendShapes", "token[]", toks, { uniform: true }));
          mp.rels.push({ name: "skel:blendShapeTargets", targets }, { name: "skel:skeleton", targets: [`/Scene/${sn}`] });
          mp.api = [...(mp.api ?? []), "SkelBindingAPI"];
          const sk = uprim(sn, "Skeleton");
          sk.api = ["SkelBindingAPI"];
          sk.rels.push({ name: "skel:animationSource", targets: [`/Scene/${sn}/Anim`] });
          const an = uprim("Anim", "SkelAnimation");
          an.attrs.push(attr("blendShapes", "token[]", toks, { uniform: true }), timed("blendShapeWeights", "float[]", frames.map((_, fi) => vals.map((v) => v[fi] ?? v[0]))));
          sk.kids.push(an);
          skels.push(sk);
        }
        x.kids.push(mp);
      }
    }
    parent.kids.push(x);
    for (const k of objs.filter((c) => parentOf(c)?.id === o.id)) await place(k, x, me);
  };
  for (const o of objs.filter((o) => !parentOf(o))) await place(o, root, "/Scene");
  if (looks.kids.length) root.kids.push(looks);
  // (skeletons are what blend shapes need to be seen in USD; they live under a SkelRoot)
  if (skels.length) (root.type = "SkelRoot"), root.kids.push(...skels);
  return { layer: { defaultPrim: "Scene", up: "Y", mpu: 1, tcps: s0.fps, start: frames[0], end: frames[frames.length - 1], roots: [root] }, pictures };
}

/** The baked vertex cache (every frame's world points; polygons over time where they change) as a layer. */
export function cacheLayer(s: Scene3, baked: Baked[], from: number, to: number): ULayer {
  const used = new Set<string>();
  const root = uprim("Scene", "Xform");
  const topo = (m: MeshData) => m.f.map((f) => f.length).join(",") + "|" + m.f.map((f) => f.join(",")).join(";");
  for (const b of baked) {
    const m0 = b.frames[0].m;
    const same = b.frames.every((x) => x.m.f === m0.f || topo(x.m) === topo(m0));
    const p = uprim(usdName(b.o.name, used), "Mesh");
    if (same) p.attrs.push(attr("faceVertexCounts", "int[]", m0.f.map((f) => f.length)), attr("faceVertexIndices", "int[]", m0.f.flat()));
    else
      p.attrs.push(
        attr("faceVertexCounts", "int[]", undefined, { samples: b.frames.map((x) => [x.f, x.m.f.map((f) => f.length)]) }),
        attr("faceVertexIndices", "int[]", undefined, { samples: b.frames.map((x) => [x.f, x.m.f.flat()]) }),
      );
    p.attrs.push(b.frames.length > 1 ? attr("points", "point3f[]", undefined, { samples: b.frames.map((x) => [x.f, x.m.v]) }) : attr("points", "point3f[]", m0.v));
    // the UVs, when the polygons stay the same (one pair per corner)
    if (same && m0.uv && m0.uv.length === m0.f.length) p.attrs.push(attr("primvars:st", "texCoord2f[]", m0.f.flatMap((f, fi) => f.flatMap((_, k) => [m0.uv![fi][k * 2] ?? 0, m0.uv![fi][k * 2 + 1] ?? 0])), { interp: "faceVarying" }));
    if (same) p.attrs.push(attr("normals", "normal3f[]", undefined, { interp: "faceVarying", samples: b.frames.map((x) => [x.f, cornerNormals({ ...m0, v: x.m.v }, b.o.smooth ?? 0).flat()]) }));
    p.attrs.push(attr("primvars:displayColor", "color3f[]", lin(b.o.mat?.color ?? "#cccccc")));
    p.attrs.push(attr("subdivisionScheme", "token", "none", { uniform: true }));
    root.kids.push(p);
  }
  return { defaultPrim: "Scene", up: "Y", mpu: 1, tcps: s.fps, start: from, end: to, roots: [root] };
}

/** The baked vertex cache as USD text. */
export const writeUsda = (s: Scene3, baked: Baked[], from: number, to: number) => usdaText(cacheLayer(s, baked, from, to));
