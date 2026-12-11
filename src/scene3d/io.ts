// The 3D tab's files: scenes (.nv3d, JSON), model import (glTF/GLB, OBJ, FBX, STL, PLY) and export (GLB, OBJ, STL).
import { open, save } from "@tauri-apps/plugin-dialog";
import * as THREE from "three";
import { FBXLoader } from "three/addons/loaders/FBXLoader.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { OBJLoader } from "three/addons/loaders/OBJLoader.js";
import { MTLLoader } from "three/addons/loaders/MTLLoader.js";
import { PLYLoader } from "three/addons/loaders/PLYLoader.js";
import { STLLoader } from "three/addons/loaders/STLLoader.js";
import { GLTFExporter } from "three/addons/exporters/GLTFExporter.js";
import { OBJExporter } from "three/addons/exporters/OBJExporter.js";
import { STLExporter } from "three/addons/exporters/STLExporter.js";
import { api, fileUrl } from "../backend";
import { t } from "../i18n";
import { Builder } from "./build";
import { defaultMat, type MatData, type Scene3 } from "./model";
import { convertModel, type Converted } from "./rigimport";
import { prepareExport } from "./rigexport";
import { fbxShapeValues, writeFbx } from "./fbx";
import { writePbr } from "./pbr";
import { physicsReady } from "./sim";
import { adoptSnaps, packSnaps, takeSnaps, unpackSnaps } from "./simsnap";
import { bakeFrames, cacheGlb } from "./cache";
import { cacheLayer, sceneUsd } from "./usdscene";
import { usdaText, usdcBytes, usdzBytes } from "./usdwrite";
import { abcBytes } from "./abcwrite";
import { importUsd } from "./usdcomp";
import { readAbcScene } from "./abc";
import { baseName, dirName, fillMaterial, gltfRefs, joinPath, matchSet, mtlRefs, pictureRefs, pictureSets, picturesNear, textureLoad, type TexLoad } from "./texfind";

export const MODEL_EXT = ["glb", "gltf", "obj", "fbx", "stl", "ply", "usda", "usd", "usdc", "usdz", "abc"];


// ------------------------------------------------------------ scenes

export async function pickScene(): Promise<string | null> {
  const p = await open({ multiple: false, filters: [{ name: t("m3.sceneFiles"), extensions: ["nv3d"] }] });
  return typeof p === "string" ? p : null;
}

export async function readScene(path: string): Promise<Scene3> {
  const s = JSON.parse(await api.readText(path)) as Scene3;
  if (!s || !Array.isArray(s.objs) || !s.render) throw new Error(t("m3.badFile"));
  s.tracks ??= [];
  return s;
}

export async function writeScene(s: Scene3, path: string | null): Promise<string | null> {
  let p = path;
  if (!p) {
    const r = await save({ defaultPath: `${s.name || "scene"}.nv3d`, filters: [{ name: t("m3.sceneFiles"), extensions: ["nv3d"] }] });
    if (!r) return null;
    p = r;
  }
  await api.writeText(p, JSON.stringify(s));
  return p;
}

// The simulations' caches in a file next to the scene (scene.nv3d.sim): a scene opens with them worked out.

/** Writes what the simulations have so far next to the scene (or takes the file away when there is none); its size. */
export async function writeSimCache(s: Scene3, path: string): Promise<number> {
  const file = `${path}.sim`;
  const snaps = s.simDisk === false ? [] : takeSnaps(s);
  if (!snaps.length) {
    await api.removeFile(file).catch(() => {});
    return 0;
  }
  const b = packSnaps(snaps);
  await api.writeBinary(file, b);
  return b.length;
}

/** Takes the simulations' caches from next to the scene when they are for it as it is; how many were taken. */
export async function readSimCache(s: Scene3, path: string): Promise<number> {
  const file = `${path}.sim`;
  const [ok] = await api.filesExist([file]).catch(() => [false]);
  if (!ok) return 0;
  const snaps = unpackSnaps(new Uint8Array(await (await fetch(fileUrl(file))).arrayBuffer()));
  if (snaps.some((p) => p.kind === "bodies")) await physicsReady();
  return adoptSnaps(s, snaps).took;
}

// ------------------------------------------------------------ import

export async function pickModels(): Promise<string[]> {
  const p = await open({ multiple: true, filters: [{ name: t("m3.modelFiles"), extensions: MODEL_EXT }] });
  return Array.isArray(p) ? p : typeof p === "string" ? [p] : [];
}

/** A picture of a texture as a data URL (undefined when it has no picture). Drawn the way up the scene's textures
 *  load (flipped on upload): a glTF picture, which loads unflipped, is turned over here. */
function texUrl(tex: THREE.Texture | null | undefined): string | undefined {
  const img = tex?.image as (CanvasImageSource & { width: number; height: number; data?: ArrayLike<number> }) | undefined;
  if (!img || !img.width || !img.height) return undefined;
  const c = document.createElement("canvas");
  c.width = img.width;
  c.height = img.height;
  const g = c.getContext("2d")!;
  try {
    if (img.data) {
      // raw pixels (a data texture): only 8-bit RGBA can be shown
      if (img.data.length !== img.width * img.height * 4) return undefined;
      const id = new ImageData(new Uint8ClampedArray(img.data as ArrayLike<number>), img.width, img.height);
      if (tex!.flipY === false) {
        g.putImageData(id, 0, 0);
        const d = document.createElement("canvas");
        d.width = c.width;
        d.height = c.height;
        const dg = d.getContext("2d")!;
        dg.translate(0, d.height);
        dg.scale(1, -1);
        dg.drawImage(c, 0, 0);
        return d.toDataURL("image/png");
      }
      g.putImageData(id, 0, 0);
      return c.toDataURL("image/png");
    }
    if (tex!.flipY === false) {
      g.translate(0, c.height);
      g.scale(1, -1);
    }
    g.drawImage(img, 0, 0);
    return c.toDataURL("image/png");
  } catch {
    return undefined;
  }
}

function matFrom(m: THREE.Material | THREE.Material[] | undefined): MatData {
  const src = Array.isArray(m) ? m[0] : m;
  const out = defaultMat();
  if (!src) return out;
  const a = src as THREE.MeshStandardMaterial & THREE.MeshPhysicalMaterial & THREE.MeshPhongMaterial;
  if (a.color) out.color = "#" + a.color.getHexString();
  if (typeof a.metalness === "number") out.metal = a.metalness;
  if (typeof a.roughness === "number") out.rough = a.roughness;
  else if (typeof a.shininess === "number") out.rough = Math.max(0.05, 1 - Math.min(1, a.shininess / 100));
  if (a.emissive) {
    out.emissive = "#" + a.emissive.getHexString();
    out.emit = a.emissive.getHex() ? (a.emissiveIntensity ?? 1) : 0;
  }
  out.opacity = src.transparent ? src.opacity : 1;
  if (typeof a.transmission === "number") out.transmission = a.transmission;
  if (typeof a.ior === "number") out.ior = a.ior;
  out.doubleSided = src.side === THREE.DoubleSide;
  out.map = texUrl(a.map);
  out.normalMap = texUrl(a.normalMap);
  out.roughMap = texUrl(a.roughnessMap);
  out.metalMap = texUrl(a.metalnessMap);
  // a picture replaces the colour (as in Blender): the importers' grey (FBX, OBJ's Kd 0.8) would only darken it
  if (out.map) out.color = "#ffffff";
  if (out.roughMap && typeof a.roughness !== "number") out.rough = 1;
  const em = texUrl(a.emissiveMap);
  if (em) {
    out.emitPic = em;
    if (out.emissive === "#000000") out.emissive = "#ffffff";
    out.emit = Math.max(out.emit, 1);
  }
  return out;
}

/** A mesh with several materials becomes one mesh a material (the scene's objects have one material each). */
function splitByMaterial(root: THREE.Object3D) {
  const list: THREE.Mesh[] = [];
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (m.isMesh && Array.isArray(m.material) && m.material.length > 1 && m.geometry.groups.length > 1) list.push(m);
  });
  for (const mesh of list) {
    const geo = mesh.geometry;
    const mats = mesh.material as THREE.Material[];
    const byMat = new Map<number, { start: number; count: number }[]>();
    for (const g of geo.groups) {
      const k = g.materialIndex ?? 0;
      (byMat.get(k) ?? byMat.set(k, []).get(k)!).push(g);
    }
    if (byMat.size < 2) {
      mesh.material = mats[[...byMat.keys()][0] ?? 0] ?? mats[0];
      continue;
    }
    const parent = mesh.parent;
    if (!parent) continue;
    let first = true;
    for (const [mi, gs] of byMat) {
      const sub = mesh.clone(false) as THREE.Mesh;
      sub.geometry = subGeometry(geo, gs);
      sub.material = mats[mi] ?? mats[0];
      // named after the mesh and its material (an OBJ's unnamed object: after the material alone)
      const mn = sub.material.name || String(mi + 1);
      sub.name = mesh.name ? (first ? mesh.name : `${mesh.name}.${mn}`) : mn;
      if (first) for (const c of [...mesh.children]) sub.add(c);
      first = false;
      parent.add(sub);
    }
    parent.remove(mesh);
  }
}

/** The triangles of some index ranges as their own geometry (only the vertices they use, every attribute kept). */
function subGeometry(geo: THREE.BufferGeometry, ranges: { start: number; count: number }[]): THREE.BufferGeometry {
  const idx = geo.index;
  const total = idx ? idx.count : geo.attributes.position.count;
  const remap = new Map<number, number>();
  const order: number[] = [];
  const index: number[] = [];
  for (const r of ranges)
    for (let i = r.start, end = Math.min(total, r.start + r.count); i < end; i++) {
      const v = idx ? idx.getX(i) : i;
      let n = remap.get(v);
      if (n === undefined) remap.set(v, (n = order.push(v) - 1));
      index.push(n);
    }
  type Attr = THREE.BufferAttribute | THREE.InterleavedBufferAttribute;
  const pick = (a: Attr) => {
    const s = a.itemSize;
    const Ctor = (a.array as unknown as { constructor: new (n: number) => THREE.TypedArray }).constructor;
    const arr = new Ctor(order.length * s);
    const get = [a.getX, a.getY, a.getZ, a.getW];
    order.forEach((v, i) => {
      for (let c = 0; c < s; c++) arr[i * s + c] = get[c].call(a, v);
    });
    return new THREE.BufferAttribute(arr, s, a.normalized);
  };
  const out = new THREE.BufferGeometry();
  for (const [k, a] of Object.entries(geo.attributes)) out.setAttribute(k, pick(a as Attr));
  for (const [k, list] of Object.entries(geo.morphAttributes)) out.morphAttributes[k] = list.map((a) => pick(a as Attr));
  out.morphTargetsRelative = geo.morphTargetsRelative;
  out.setIndex(index);
  return out;
}

/** The material libraries an OBJ names (mtllib), read from beside it. */
async function readMtls(path: string, objText: string): Promise<string[]> {
  const out: string[] = [];
  const names = [...objText.matchAll(/^\s*mtllib\s+(.+?)\s*$/gim)].map((m) => m[1]);
  // no mtllib line: a library with the model's own name
  if (!names.length) names.push(baseName(path).replace(/\.[^.]+$/, ".mtl"));
  for (const n of names) {
    for (const p of [joinPath(dirName(path), n), joinPath(dirName(path), baseName(n))]) {
      try {
        const r = await fetch(fileUrl(p));
        if (!r.ok) continue;
        out.push(await r.text());
        break;
      } catch {
        /* next */
      }
    }
  }
  return out;
}

export interface Imported extends Converted {
  /** the pictures found beside the model */
  pictures: string[];
  /** meshes that got pictures from the folder by name (their materials named none) */
  matched: number;
}

/** Reads a model file into scene objects, with its armatures and animation clips (sampled at `fps`). The pictures
 *  its materials name are looked for beside it; materials that name none get the folder's pictures by name. */
export async function importModel(path: string, fps = 30): Promise<Imported> {
  const name = baseName(path).replace(/\.[^.]+$/, "");
  const ext = path.split(".").pop()!.toLowerCase();
  const url = fileUrl(path);
  const buf = async () => (await fetch(url)).arrayBuffer();
  // Alembic: meshes, their points (and transforms) over time as a vertex cache; cameras; curves as hair
  if (ext === "abc") {
    const { objs, clips } = readAbcScene(new Uint8Array(await buf()), fps, 1);
    if (!objs.length) throw new Error(t("m3.badFile"));
    for (const o of objs) if (o.kind === "mesh") o.srcFile = path;
    return { objs, clips, pictures: [], matched: 0 };
  }
  // USD (text, binary, .usdz) with the layers it references: meshes, cameras, materials, animation
  if (ext === "usda" || ext === "usd" || ext === "usdc" || ext === "usdz") {
    const { objs, clips, matched } = await importUsd(path, fps);
    if (!objs.length) throw new Error(t("m3.badFile"));
    for (const o of objs) if (o.kind === "mesh") o.srcFile = path;
    return { objs, clips, pictures: [], matched };
  }
  let root: THREE.Object3D;
  let clips: THREE.AnimationClip[] = [];
  let tl: TexLoad | null = null;
  // an FBX's shape keys keep the values it was saved with (three's loader starts them at 0)
  let fbxVals: Map<string, number> | null = null;
  if (ext === "glb" || ext === "gltf") {
    const data = await buf();
    tl = await textureLoad(path, gltfRefs(data, ext));
    const g = await new GLTFLoader(tl.manager).parseAsync(data, "");
    root = g.scene;
    clips = g.animations ?? [];
  } else if (ext === "obj") {
    const text = await (await fetch(url)).text();
    const mtls = await readMtls(path, text);
    tl = await textureLoad(path, mtls.flatMap(mtlRefs));
    const loader = new OBJLoader(tl.manager);
    if (mtls.length) {
      const mc = new MTLLoader(tl.manager).parse(mtls.join("\n"), "");
      mc.preload();
      loader.setMaterials(mc);
    }
    root = loader.parse(text);
  } else if (ext === "fbx") {
    const data = await buf();
    tl = await textureLoad(path, pictureRefs(data));
    root = new FBXLoader(tl.manager).parse(data, "");
    clips = root.animations ?? [];
    fbxVals = fbxShapeValues(new Uint8Array(data));
  } else if (ext === "stl" || ext === "ply") {
    const geo = ext === "stl" ? new STLLoader().parse(await buf()) : new PLYLoader().parse(await buf());
    root = new THREE.Mesh(geo, new THREE.MeshStandardMaterial());
    root.name = name;
  } else throw new Error(t("m3.badFile"));
  // the pictures load after the file is read: their pixels are taken once they are in
  await tl?.settle();
  splitByMaterial(root);
  const matNames = new WeakMap<MatData, string>();
  const res = convertModel(root, clips, name, fps, (m) => {
    const md = matFrom(m);
    matNames.set(md, (Array.isArray(m) ? m[0] : m)?.name ?? "");
    return md;
  });
  tl?.dispose();
  if (!res.objs.length) throw new Error(t("m3.badFile"));
  if (fbxVals?.size) for (const o of res.objs) for (const k of o.shapes ?? []) if (!k.value && fbxVals.has(k.name)) k.value = fbxVals.get(k.name)!;
  const pictures = tl?.pictures ?? (ext === "stl" || ext === "ply" ? await picturesNear(path) : []);
  let matched = 0;
  const sets = pictureSets(pictures);
  // a file that names pictures for some materials meant the others to have none: those only get pictures by name
  const named = res.objs.some((o) => o.mat?.map);
  for (const o of res.objs) {
    if (o.kind === "mesh") o.srcFile = path;
    const md = o.mat;
    if (!md || md.map || !sets.length) continue;
    const set = matchSet(sets, [matNames.get(md) ?? "", o.name], !named);
    if (set && (await fillMaterial(md, set))) matched++;
  }
  return { ...res, pictures, matched };
}

// ------------------------------------------------------------ export

/** Exports the meshes' every frame (start to end) as a cache: USD points over time (text or binary), Alembic, or glTF morph targets. */
export async function exportCache(s: Scene3, only: Set<string> | null, progress?: (f: number) => void): Promise<string | null> {
  const p = await save({
    defaultPath: `${s.name || "scene"}_cache.usdc`,
    filters: [
      { name: "USD (usdc)", extensions: ["usdc"] },
      { name: "USD (usda)", extensions: ["usda"] },
      { name: "Alembic", extensions: ["abc"] },
      { name: "glTF (GLB)", extensions: ["glb"] },
    ],
  });
  if (!p) return null;
  const baked = await bakeFrames(s, only, s.start, s.end, progress);
  if (!baked.length) throw new Error(t("m3.vc.none"));
  const ext = p.split(".").pop()!.toLowerCase();
  if (ext === "glb") await api.writeBinary(p, await cacheGlb(s, baked));
  else if (ext === "abc") await api.writeBinary(p, abcBytes(s, baked, s.start, s.end));
  else if (ext === "usdc" || ext === "usd") await api.writeBinary(p, usdcBytes(cacheLayer(s, baked, s.start, s.end)));
  else await api.writeText(p, usdaText(cacheLayer(s, baked, s.start, s.end)));
  return p;
}

/** The scene as USD: one binary or text layer with its pictures in a folder beside it, or a .usdz with them inside. */
async function exportUsd(s: Scene3, only: Set<string> | null, p: string, ext: string) {
  const stem = baseName(p).replace(/\.[^.]+$/, "");
  const texDir = ext === "usdz" ? "textures" : `${usdSafe(stem)}_textures`;
  const { layer, pictures } = await sceneUsd(s, only, texDir);
  const body = ext === "usda" ? new TextEncoder().encode(usdaText(layer)) : usdcBytes(layer);
  if (ext === "usdz") return api.writeBinary(p, usdzBytes([[`${usdSafe(stem)}.usdc`, body], ...pictures]));
  await api.writeBinary(p, body);
  for (const [rel, b] of pictures) await api.writeBinary(joinPath(dirName(p), rel), b);
}
const usdSafe = (s: string) => s.replace(/[^A-Za-z0-9_.-]+/g, "_") || "scene";

export async function exportModel(s: Scene3, only: Set<string> | null): Promise<string | null> {
  const p = await save({
    defaultPath: `${s.name || "scene"}.glb`,
    filters: [
      { name: "glTF (GLB)", extensions: ["glb"] },
      { name: "FBX", extensions: ["fbx"] },
      { name: "USD (usdz)", extensions: ["usdz"] },
      { name: "USD (usdc)", extensions: ["usdc"] },
      { name: "USD (usda)", extensions: ["usda"] },
      { name: "OBJ", extensions: ["obj"] },
      { name: "STL", extensions: ["stl"] },
    ],
  });
  if (!p) return null;
  const ext = p.split(".").pop()!.toLowerCase();
  // USD: transforms, meshes, materials with their pictures, shape keys, cameras, the timeline's movement
  if (ext === "usdz" || ext === "usdc" || ext === "usda" || ext === "usd") {
    await exportUsd(s, only, p, ext === "usd" ? "usdc" : ext);
    return p;
  }
  // glTF and FBX keep the rig: bones, weights, shape keys and the timeline's animation
  if (ext !== "obj" && ext !== "stl") {
    const prep = prepareExport(s, only);
    const bytes =
      ext === "fbx" ? writeFbx(prep, s.name) : new Uint8Array((await new GLTFExporter().parseAsync(prep.scene, { binary: true, animations: prep.clips })) as ArrayBuffer);
    await api.writeBinary(p, bytes);
    // FBX carries no pictures: the PBR set goes beside it
    if (ext === "fbx") await writePbr(s, only, p.replace(/\.[^.\/]+$/, ""));
    return p;
  }
  const sc = new THREE.Scene();
  const part: Scene3 = only ? { ...s, objs: s.objs.filter((o) => only.has(o.id)).map((o) => (only.has(o.parent ?? "") ? o : { ...o, parent: null })) } : s;
  const b = new Builder(sc);
  b.sync(part, { render: true, shading: "material", aspect: s.render.w / s.render.h });
  sc.updateMatrixWorld(true);
  let bytes: Uint8Array;
  if (ext === "obj") {
    bytes = new TextEncoder().encode(new OBJExporter().parse(sc));
    await writePbr(s, only, p.replace(/\.[^.\/]+$/, ""));
  }
  else if (ext === "stl") {
    const r = new STLExporter().parse(sc, { binary: true }) as unknown as DataView;
    bytes = new Uint8Array(r.buffer, r.byteOffset, r.byteLength);
  } else return null; // (glb and fbx went above)
  await api.writeBinary(p, bytes);
  return p;
}
