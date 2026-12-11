// Pictures beside an imported model: finding the files its materials name (often a path on its author's computer,
// or a picture a browser can't show, such as TGA or TIFF), and matching the folder's pictures to materials by name
// (body_BaseColor.png, body_Normal.png… for the material or mesh "body").
import * as THREE from "three";
import { api, fileUrl, isTauri } from "../backend";
import type { MatData } from "./model";

export const WEB_IMG = ["png", "jpg", "jpeg", "webp", "bmp", "gif", "avif"];
export const IMG = [...WEB_IMG, "tga", "tif", "tiff", "psd", "dds", "exr", "hdr"];
const extOf = (p: string) => (p.split(".").pop() ?? "").toLowerCase();
export const baseName = (p: string) => p.split(/[\\/]/).pop() ?? p;
export const dirName = (p: string) => p.replace(/[\\/][^\\/]*$/, "");
const sepOf = (d: string) => (d.includes("\\") || !d.includes("/") ? "\\" : "/");
export const joinPath = (d: string, n: string) => `${d}${sepOf(d)}${n.replace(/[\\/]/g, sepOf(d))}`;
const stemOf = (n: string) => baseName(n).replace(/\.[^.]+$/, "");
const isAbs = (p: string) => /^([a-z]:[\\/]|[\\/])/i.test(p);

/** Folders where models keep their pictures (looked for beside the model and one and two folders up). */
const SUBS = ["textures", "texture", "tex", "maps", "images", "materials"];

/** The pictures in a folder (none outside the app). */
export async function picturesIn(dir: string): Promise<string[]> {
  if (!isTauri()) return [];
  try {
    return (await api.listFiles(dir, "")).filter((f) => IMG.includes(extOf(f.name))).map((f) => f.path).sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

/** The pictures beside a model file: its folder, the usual texture subfolders there and one and two folders up
 *  (closest first; a name found twice keeps the closest). */
export async function picturesNear(file: string): Promise<string[]> {
  const d0 = dirName(file),
    d1 = dirName(d0),
    d2 = dirName(d1);
  // (no folder above: a drive's root or the top of the path)
  const up = (d: string, a: string) => (d && d !== a ? SUBS.map((s) => joinPath(d, s)) : []);
  const dirs = [d0, ...SUBS.map((s) => joinPath(d0, s)), ...up(d1, d0), ...up(d2, d1)];
  const seenDir = new Set<string>();
  const names = new Set<string>();
  const out: string[] = [];
  for (const d of dirs) {
    if (seenDir.has(d.toLowerCase())) continue;
    seenDir.add(d.toLowerCase());
    for (const p of await picturesIn(d)) {
      const n = baseName(p).toLowerCase();
      if (names.has(n)) continue;
      names.add(n);
      out.push(p);
    }
  }
  return out;
}

/** A picture as something an <img> or a texture can load: the file itself, or (TGA, TIFF, PSD…) a PNG made from it. */
export async function pictureUrl(path: string): Promise<string | null> {
  if (WEB_IMG.includes(extOf(path))) return fileUrl(path);
  try {
    const bytes = new Uint8Array(await api.decodeImage(path));
    // float pictures (EXR, HDR) come back as raw floats: not a colour map
    if (bytes[0] === 0x4e && bytes[1] === 0x56 && bytes[2] === 0x46 && bytes[3] === 0x4c) return null;
    return URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
  } catch {
    return null;
  }
}

/** A picture for a material slot: a file path when the app can show the file, otherwise a PNG data URL of it. */
export async function pictureForSlot(path: string): Promise<string | null> {
  if (WEB_IMG.includes(extOf(path))) return path;
  const u = await pictureUrl(path);
  if (!u) return null;
  try {
    const b = await (await fetch(u)).blob();
    return await new Promise<string>((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(String(r.result));
      r.onerror = () => rej(r.error);
      r.readAsDataURL(b);
    });
  } finally {
    URL.revokeObjectURL(u);
  }
}

// ------------------------------------------------------------ the names a model file asks for

/** Picture names in a file's bytes (FBX keeps them as plain strings, in both its binary and text forms). */
export function pictureRefs(bytes: ArrayBuffer): string[] {
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  const re = /[^\x00-\x1f"*<>|?�]{1,260}?\.(png|jpe?g|webp|bmp|gif|tga|tiff?|psd|dds|exr|hdr)(?![a-z0-9])/gi;
  const out = new Set<string>();
  for (const m of text.matchAll(re)) out.add(m[0]);
  return [...out];
}

/** The pictures an OBJ material library names (map_Kd, map_Bump, norm…; options such as `-bm 1` dropped). */
export function mtlRefs(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(map_\w+|bump|disp|decal|refl|norm)\s+(.+)$/i.exec(line);
    if (!m) continue;
    const items = m[2].trim().split(/\s+/);
    while (items.length > 1 && items[0].startsWith("-")) {
      items.shift();
      while (items.length > 1 && /^(-?[\d.]+|on|off|[rgbmlz])$/i.test(items[0])) items.shift();
    }
    out.push(items.join(" "));
  }
  return out;
}

/** The pictures a glTF names outside itself (a .gltf's JSON, or a .glb's JSON chunk). */
export function gltfRefs(bytes: ArrayBuffer, ext: string): string[] {
  try {
    let json: string;
    if (ext === "glb") {
      const dv = new DataView(bytes);
      json = new TextDecoder().decode(new Uint8Array(bytes, 20, dv.getUint32(12, true)));
    } else json = new TextDecoder().decode(bytes);
    const g = JSON.parse(json) as { images?: { uri?: string }[] };
    return (g.images ?? []).map((i) => i.uri ?? "").filter((u) => u && !u.startsWith("data:")).map((u) => decodeURIComponent(u));
  } catch {
    return [];
  }
}

// ------------------------------------------------------------ loading a model with its pictures found

export interface TexLoad {
  manager: THREE.LoadingManager;
  /** the pictures beside the model */
  pictures: string[];
  /** waits for the pictures being loaded */
  settle: () => Promise<void>;
  /** frees the PNGs made for pictures a browser can't show */
  dispose: () => void;
}

/** A loading manager that finds the pictures a model asks for (`refs`, as the file names them) beside the model:
 *  by name, then by name with another extension; then anywhere under the model's folder. */
export async function textureLoad(file: string, refs: string[]): Promise<TexLoad> {
  const d0 = dirName(file);
  const pictures = await picturesNear(file);
  const byName = new Map<string, string>();
  const byStem = new Map<string, string>();
  for (const p of pictures) {
    byName.set(baseName(p).toLowerCase(), p);
    const s = stemOf(p).toLowerCase();
    // a picture the app can show wins over one it has to convert
    if (!byStem.has(s) || (WEB_IMG.includes(extOf(p)) && !WEB_IMG.includes(extOf(byStem.get(s)!)))) byStem.set(s, p);
  }
  const want = [...new Set(refs.map((r) => baseName(r)).filter(Boolean))];
  const resolved = new Map<string, string>();
  const missing: string[] = [];
  for (const n of want) {
    const p = byName.get(n.toLowerCase()) ?? byStem.get(stemOf(n).toLowerCase());
    if (p) resolved.set(n.toLowerCase(), p);
    else missing.push(n);
  }
  if (missing.length && isTauri()) {
    try {
      const found = await api.findFiles(d0, missing);
      for (const [n, p] of Object.entries(found)) resolved.set(n.toLowerCase(), p);
    } catch {
      /* no search: those stay missing */
    }
  }
  // the URLs the loaders get
  const urls = new Map<string, string>();
  const blobs: string[] = [];
  for (const p of pictures) if (WEB_IMG.includes(extOf(p))) urls.set(baseName(p).toLowerCase(), fileUrl(p));
  for (const [n, p] of resolved) {
    if (WEB_IMG.includes(extOf(p))) urls.set(n, fileUrl(p));
    else {
      const u = await pictureUrl(p);
      if (u) {
        urls.set(n, u);
        blobs.push(u);
      }
    }
  }
  const manager = new THREE.LoadingManager();
  manager.setURLModifier((u) => {
    if (/^(data|blob):/i.test(u)) return u;
    let n = u;
    try {
      n = decodeURIComponent(u);
    } catch {
      /* as it is */
    }
    const hit = urls.get(baseName(n).toLowerCase());
    if (hit) return hit;
    if (/^[a-z][a-z0-9+.-]+:\/\//i.test(u)) return u;
    return fileUrl(isAbs(n) ? n : joinPath(d0, n));
  });
  // pictures a browser can't show arrive as PNGs: any texture loader reads them
  manager.addHandler(/\.(tga|tiff?|exr|dds|hdr|psd)$/i, new THREE.TextureLoader(manager));
  let pending = 0;
  let waiters: (() => void)[] = [];
  const start = manager.itemStart.bind(manager),
    end = manager.itemEnd.bind(manager);
  manager.itemStart = (u: string) => {
    pending++;
    start(u);
  };
  manager.itemEnd = (u: string) => {
    pending = Math.max(0, pending - 1);
    end(u);
    if (!pending) {
      const w = waiters;
      waiters = [];
      w.forEach((f) => f());
    }
  };
  // (a picture that never answers gives up after half a minute)
  const settle = () =>
    pending
      ? new Promise<void>((res) => {
          waiters.push(res);
          setTimeout(res, 30000);
        })
      : Promise.resolve();
  return { manager, pictures, settle, dispose: () => blobs.forEach((u) => URL.revokeObjectURL(u)) };
}

// ------------------------------------------------------------ matching a folder's pictures to materials

export type Slot = "color" | "normal" | "normalDx" | "rough" | "gloss" | "metal" | "orm" | "emit";

/** Words in picture names that say what a picture is (single letters only as the last word: tex_N.png). */
const WORDS: [Slot | "skip", string[], string[]][] = [
  ["skip", ["height", "displacement", "disp", "bump", "opacity", "alpha", "mask", "transmission", "specular", "spec", "preview", "thumbnail", "thumb", "render", "screenshot", "icon", "cavity", "curvature", "sss", "subsurface", "ao", "occlusion", "ambientocclusion", "id", "matid"], []],
  ["orm", ["orm", "arm", "occlusionroughnessmetallic", "occlusionroughnessmetalness"], []],
  ["normalDx", ["normaldx", "nrmdx", "directx", "dx"], []],
  ["normal", ["normal", "normals", "normalgl", "normalmap", "nrm", "nor", "nrml", "nml", "nm"], ["n"]],
  ["gloss", ["gloss", "glossiness", "smoothness"], []],
  ["rough", ["roughness", "rough", "rgh"], ["r"]],
  ["metal", ["metallic", "metalness", "metal", "met", "mtl"], ["m"]],
  ["emit", ["emissive", "emission", "emit", "glow", "illumination", "illum"], []],
  ["color", ["basecolor", "basecolour", "albedo", "diffuse", "diff", "color", "colour", "col", "bc", "alb", "dif"], ["d", "c"]],
];
const NOISE = /^(\d+k|\d{3,4}|tex|texture|textures|map|mat|material|t|png|jpg)$/;

const tokens = (s: string) =>
  s
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9а-яё]+/)
    .filter(Boolean);
/** A name made comparable: its words joined. */
export const nameKey = (s: string) => tokens(s).filter((w) => !NOISE.test(w)).join("_");

/** What a picture is by its name, and the name of the set it belongs to (its name without those words). */
export function classify(path: string): { slot: Slot | "skip" | null; key: string } {
  const ws = tokens(stemOf(path));
  // "base color" written as two words
  for (let i = 0; i + 1 < ws.length; i++)
    if (ws[i] === "base" && (ws[i + 1] === "color" || ws[i + 1] === "colour")) ws.splice(i, 2, "basecolor");
    else if (ws[i] === "normal" && (ws[i + 1] === "gl" || ws[i + 1] === "dx" || ws[i + 1] === "opengl" || ws[i + 1] === "directx")) ws.splice(i, 2, ws[i + 1] === "gl" || ws[i + 1] === "opengl" ? "normalgl" : "normaldx");
  // glTF's packed picture (metallicRoughness): roughness in green, metalness in blue, as in ORM
  const ri = ws.findIndex((w) => w === "roughness" || w === "rough"),
    mi = ws.findIndex((w) => w === "metallic" || w === "metalness" || w === "metal");
  if (ri >= 0 && mi >= 0) return { slot: "orm", key: ws.filter((w, k) => k !== ri && k !== mi && !NOISE.test(w) && w !== "occlusion" && w !== "ao").join("_") };
  for (const [slot, long, last] of WORDS) {
    const i = ws.findIndex((w, k) => long.includes(w) || (k === ws.length - 1 && ws.length > 1 && last.includes(w)));
    if (i < 0) continue;
    const rest = ws.filter((_, k) => k !== i);
    return { slot, key: rest.filter((w) => !NOISE.test(w)).join("_") };
  }
  return { slot: null, key: ws.filter((w) => !NOISE.test(w)).join("_") };
}

export interface PicSet {
  key: string;
  /** a lone picture with no word saying what it is (used as a colour map) */
  guess: boolean;
  maps: Partial<Record<Slot, string>>;
}

/** The folder's pictures grouped into sets (body_BaseColor + body_Normal + body_Roughness → "body"). */
export function pictureSets(paths: string[]): PicSet[] {
  const sets = new Map<string, PicSet>();
  for (const p of paths) {
    const { slot, key } = classify(p);
    if (slot === "skip") continue;
    const k = slot ? key : `?${key}`;
    const s = sets.get(k) ?? sets.set(k, { key, guess: !slot, maps: {} }).get(k)!;
    const sl: Slot = slot ?? "color";
    s.maps[sl] ??= p;
  }
  return [...sets.values()];
}

/** The set made for a material, by the material's or mesh's names; with one set in the folder (and `lone`), that one. */
export function matchSet(sets: PicSet[], names: string[], lone = true): PicSet | null {
  const keys = names.map(nameKey).filter((k) => k.length > 0);
  let best: PicSet | null = null,
    score = 0,
    tie = false;
  for (const s of sets) {
    let sc = 0;
    for (const k of keys) {
      if (!s.key) continue;
      if (s.key === k) sc = Math.max(sc, 3);
      else if (Math.min(s.key.length, k.length) >= 3 && (s.key.includes(k) || k.includes(s.key))) sc = Math.max(sc, 2);
      else if (s.key.split("_").some((w) => w.length >= 3 && k.split("_").includes(w))) sc = Math.max(sc, 1);
    }
    if (sc > score) (best = s), (score = sc), (tie = false);
    else if (sc === score && sc > 0) tie = true;
  }
  if (best && !tie) return best;
  if (!lone) return null;
  const real = sets.filter((s) => !s.guess);
  if (real.length === 1 && (real[0].maps.color || real[0].maps.normal)) return real[0];
  if (sets.length === 1) return sets[0];
  return null;
}

/** A picture changed pixel by pixel (gloss into roughness, a DirectX normal map into the OpenGL kind). */
async function remap(path: string, f: (d: Uint8ClampedArray) => void): Promise<string | null> {
  const u = await pictureUrl(path);
  if (!u) return null;
  try {
    const img = new Image();
    img.src = u;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const g = c.getContext("2d")!;
    g.drawImage(img, 0, 0);
    const id = g.getImageData(0, 0, c.width, c.height);
    f(id.data);
    g.putImageData(id, 0, 0);
    return c.toDataURL("image/png");
  } catch {
    return null;
  } finally {
    if (u.startsWith("blob:")) URL.revokeObjectURL(u);
  }
}

/** Puts a set's pictures into a material's empty slots (all slots with `replace`). Returns how many it set. */
export async function fillMaterial(md: MatData, set: PicSet, replace = false): Promise<number> {
  let n = 0;
  const m = set.maps;
  const put = async (has: boolean, path: string | undefined, f: (v: string) => void, make: (p: string) => Promise<string | null> = pictureForSlot) => {
    if (!path || (has && !replace)) return;
    const v = await make(path);
    if (!v) return;
    f(v);
    n++;
  };
  await put(!!md.map, m.color, (v) => {
    md.map = v;
    // a picture replaces the colour (as in Blender): the importers' grey would only darken it
    md.color = "#ffffff";
  });
  if (m.normal) await put(!!md.normalMap, m.normal, (v) => (md.normalMap = v));
  else await put(!!md.normalMap, m.normalDx, (v) => (md.normalMap = v), (p) => remap(p, (d) => { for (let i = 1; i < d.length; i += 4) d[i] = 255 - d[i]; }));
  // roughness and metalness read the green and blue channels: a packed occlusion-roughness-metal picture fits both
  const rough = m.rough ?? m.orm;
  if (rough) await put(!!md.roughMap, rough, (v) => ((md.roughMap = v), (md.rough = 1)));
  else await put(!!md.roughMap, m.gloss, (v) => ((md.roughMap = v), (md.rough = 1)), (p) => remap(p, (d) => { for (let i = 0; i < d.length; i += 4) d[i] = d[i + 1] = d[i + 2] = 255 - d[i + 1]; }));
  await put(!!md.metalMap, m.metal ?? m.orm, (v) => ((md.metalMap = v), (md.metal = 1)));
  await put(!!md.emitPic, m.emit, (v) => {
    md.emitPic = v;
    if (md.emit <= 0) md.emit = 1;
    if (md.emissive === "#000000") md.emissive = "#ffffff";
  });
  return n;
}
